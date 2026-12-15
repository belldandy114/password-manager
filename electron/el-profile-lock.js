'use strict';

const nodePath = require('path');

/**
 * el-profile-lock.js —— 登录态 profile 的**唯一锁源**（契约 [E1] §3.5 + §9.1）。
 *
 * 为什么必须是独立模块、且是**唯一**一份：
 * 1.36 的 `el:trial-run` 用 `ipc-element.js` 里的模块级 `Set inflight` 按 profile 目录去重；
 * 1.37 又多了「桶管理」`el:profile-bucket` 与「登录态体检」`el:auth-check` 两个同样会碰
 * `<工作目录>/.pm-profile/p-<hash>` 的入口。三处各写一份 `Set` 必然漂移（实践里表现为
 * 「体检在跑、试跑也起来了」→ 同一个 Chrome user-data-dir 被两个进程打开 → 互相踢人 /
 * profile 损坏）。所以锁收敛到这里，`ipc-element.js` 原来的 `inflight` **删除**。
 *
 * 语义写死（契约 §3.5）：
 * - **不排队**：忙时**立即**返回 `{ ok:false, code:'busy', error:'正在运行，请稍候' }`。
 *   排队会让渲染层以为按钮没反应，也会留下悬挂 Promise（1.36 已定稿的口径）。
 * - **根锁与桶锁互斥**：`scope:'all'` 的清理 / 索引重建持根锁，它与该根下**所有**桶锁互斥
 *   （不许「边跑边删」）；同桶的一切操作（试跑 / 体检 / 迁移 / 删桶）互斥。
 * - **不覆盖 A₂ 点验**：`el:hit-test` 用的是 `<数据目录>/el-hit-profile`
 *   （`electron/hit-args.js:38`），与试跑登录态不是同一份 profile，两域可并行。
 * - **释放时机**：只有 fn 结束（子进程 close / 超时 kill 之后）才释放，即 1.36
 *   `ipc-element.js` 的 `finally` 语义保持不变，只是锁源换成这里。
 * - **跨进程**：进程内锁 + 应用单实例锁共同兜底；契约声明「多开应用不在本批支持范围」，
 *   因此**不引入文件锁**（引入它会带来僵尸锁/权限两类新故障，收益为 0）。
 *
 * ⚠️ 本模块**不得** require `electron` / `ipc-*` / `element-args`（契约 §2.4 单向依赖）：
 * 它要被 vitest 直接 require，也不许反向依赖纯函数层。因此忙文案在这里**字面量**写一份，
 * 由 `src/utils/__tests__/elProfileLock.test.ts` 的同源性断言锁死它与
 * `element-args.js` 的 `ERR.busy` **逐字相等**（改一处而另一处没改 → 测试红）。
 */

/** 忙文案（与 `electron/element-args.js` 的 `ERR.busy` 逐字相同，同源单测锁死） */
const BUSY_TEXT = '正在运行，请稍候';

/**
 * 允许的占用类型。
 *
 * 1.39.0（契约 ③-11a / 裁决 C2）：**additive 扩展**为四值。
 * `auth`（体检）是 1.37 已交付的既有值，删它属破坏性变更；`hit`（点验）本轮只进枚举、
 * **不产生该 kind 的会话**（点验仍用独立 profile、不受桶锁约束，C4 有意的隔离）。
 */
const LOCK_KINDS = ['trial', 'auth', 'hit', 'codegen'];

/**
 * 锁键分隔符：**NUL**（`\u0000`）。
 *
 * 原来用的是 `'#'`，而根路径里可能含 `#`（`C:/a#b`）—— 于是
 * 「`C:/a#b` 下某个桶在跑」（键 `C:/a#b#<hash>`）会被 `C:/a` 的 `startsWith('C:/a#')`
 * 误判成「整根被占」，把不相关的目录锁死（review-code R3 的第二半）。
 * NUL 在 Windows 路径里非法、在 POSIX 路径里实际不会出现，因此可以当安全分隔符。
 */
const KEY_SEP = '\u0000';

/**
 * 锁键的**路径归一**（review-code R3 的主修）：Windows 上 `C:\Data\x`、`c:\data\x`、
 * `C:\Data\x\` 指向**同一个目录**，但字符串不同 —— 不归一就会拿到两把锁，
 * 两个 Chrome 用同一个 user-data-dir 并行，直接抵消「el-profile-lock 是唯一锁源」的设计。
 *
 * 规则：
 *   - `path.resolve` 收敛 `..`、重复分隔符、尾分隔符，并统一分隔符方向；
 *   - **仅在 win32** 上转小写（Windows 文件系统大小写不敏感）；
 *     POSIX 必须保持大小写敏感 —— `/data` 与 `/Data` 是两个真不同的目录，合并会是新 bug。
 *
 * @param {string} root
 * @param {string} [platform] 缺省 `process.platform`（单测可注入以做跨平台断言）
 * @returns {string}
 */
function normalizeLockRoot(root, platform) {
  const plat = platform || process.platform;
  const raw = String(root == null ? '' : root).trim();
  if (!raw) return '';
  const p = plat === 'win32' ? nodePath.win32 : nodePath.posix;
  let out = raw;
  try {
    out = p.resolve(raw);
  } catch {
    out = raw;
  }
  return plat === 'win32' ? out.toLowerCase() : out;
}

/**
 * 造一把锁（工厂形态：两处需要**独立**的锁时不用建第二个模块）。
 *
 * @returns {{
 *   withBucket: (root: string, hash: string, fn: () => any, kind?: 'trial'|'auth') => Promise<{ ok: true, value: any }|{ ok: false, code: 'busy', error: string }>,
 *   withRoot: (root: string, fn: () => any) => Promise<{ ok: true, value: any }|{ ok: false, code: 'busy', error: string }>,
 *   isBusy: (root: string, hash?: string|null) => boolean,
 *   busyText: () => string,
 *   openSessions: (root: string) => Array<{ hash: string, since: string, kind: 'trial'|'auth' }>,
 *   clear: () => void
 * }}
 */
function createProfileLock(opts) {
  const platform = (opts && typeof opts.platform === 'string' && opts.platform) || process.platform;
  /** 根锁：归一后的 root → { since } */
  const roots = new Map();
  /** 桶锁：`<归一 root> NUL <小写 hash>` → { hash, since, kind } */
  const buckets = new Map();

  // 锁键一律「路径归一 + NUL 分隔」（R3）：同一目录的大小写 / 尾分隔符 / 分隔符方向差异必须同键
  const rootOf = (root) => normalizeLockRoot(root, platform);
  const keyOf = (root, hash) => `${rootOf(root)}${KEY_SEP}${String(hash == null ? '' : hash).trim().toLowerCase()}`;
  /** @returns {{ ok: false, code: 'busy', error: string }} */
  const busy = () => ({ ok: false, code: 'busy', error: BUSY_TEXT });
  const kindOf = (kind) => (LOCK_KINDS.includes(kind) ? kind : 'trial');

  /** 该根下有没有任何占用（根锁或任一桶锁） */
  const rootHeld = (root) => {
    const r = rootOf(root);
    if (roots.has(r)) return true;
    for (const k of buckets.keys()) {
      if (k.startsWith(`${r}${KEY_SEP}`)) return true;
    }
    return false;
  };

  /**
   * 只查不占（给 `el:profile-bucket op:list` 的 `openSession` 与「界面提前提示」用）。
   * @param {string} root
   * @param {string} [hash] 不给 = 问整根
   */
  function isBusy(root, hash) {
    if (hash == null || String(hash).trim() === '') return rootHeld(root);
    return roots.has(rootOf(root)) || buckets.has(keyOf(root, hash));
  }

  /**
   * 持**根锁**跑 fn（清理整根 / 索引重建）。忙 → 立即 busy，**不排队**。
   * @param {string} root
   * @param {() => any} fn
   * @returns {Promise<{ ok: true, value: any } | { ok: false, code: 'busy', error: string }>}
   */
  async function withRoot(root, fn) {
    const r = rootOf(root);
    if (rootHeld(r)) return busy();
    roots.set(r, { since: new Date().toISOString() });
    try {
      return { ok: true, value: await Promise.resolve().then(fn) };
    } finally {
      roots.delete(r);
    }
  }

  /**
   * 持**该桶锁**跑 fn（试跑 / 体检 / 迁移 / 删单桶）。忙 → 立即 busy，**不排队**。
   *
   * @param {string} root
   * @param {string} hash 桶 hash（16 hex）
   * @param {() => any} fn
   * @param {'trial'|'auth'} [kind] 只用于 `openSession` 回显用途分类
   * @returns {Promise<{ ok: true, value: any } | { ok: false, code: 'busy', error: string }>}
   */
  async function withBucket(root, hash, fn, kind) {
    const r = rootOf(root);
    const key = keyOf(root, hash);
    if (roots.has(r) || buckets.has(key)) return busy();
    buckets.set(key, { hash: String(hash == null ? '' : hash).trim(), since: new Date().toISOString(), kind: kindOf(kind) });
    try {
      return { ok: true, value: await Promise.resolve().then(fn) };
    } finally {
      buckets.delete(key);
    }
  }

  /**
   * 该根下正在跑的桶（`el:profile-bucket op:list` 的出参，界面据此把按钮置灰）。
   * @param {string} root
   */
  function openSessions(root) {
    const r = rootOf(root);
    const out = [];
    for (const [key, held] of buckets.entries()) {
      if (!key.startsWith(`${r}${KEY_SEP}`)) continue;
      out.push({ hash: held.hash, since: held.since, kind: held.kind });
    }
    return out;
  }

  /** 只给测试用：清空占用（生产不该出现「锁泄漏」以外的调用点） */
  function clear() {
    roots.clear();
    buckets.clear();
  }

  return { withBucket, withRoot, isBusy, busyText: () => BUSY_TEXT, openSessions, clear };
}

/** 生产单例：`ipc-element.js` 只 require 这一份（契约 §9.1「唯一锁源」） */
const profileLock = createProfileLock();

module.exports = {
  BUSY_TEXT,
  LOCK_KINDS,
  KEY_SEP,
  normalizeLockRoot,
  createProfileLock,
  profileLock,
};
