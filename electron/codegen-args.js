'use strict';

/**
 * 元素库 · 「录制」通道（`el:codegen-start` / `el:codegen-status` / `el:codegen-stop`）的**纯函数层**。
 *
 * 契约真源：`docs/契约-代码工具-1.39.md` §3（③-01 … ③-16）。
 *
 * 为什么单独一个模块（而不是塞进 ipc-element.js）：
 *   ① ipc-element.js `require('electron')`，vitest 加载不了它 —— 参数校验/路径推导/CLI 解析
 *      这些**必须能被单测锁住**的规则，放在这里才能直测；
 *   ② 与 `element-args.js` / `el-profile-store.js` 的分层一致：主进程只留 handler 与进程编排。
 *
 * 本模块**不 require electron、不碰网络、不 spawn 任何进程**，只做纯计算（`resolvePlaywrightCli`
 * 的 fs/require 能力是注入的，所以也能在纯内存的单测里跑）。
 */

const nodePath = require('path');
const crypto = require('crypto');

/** 1.39-③-04（D2）：工作目录下的产物子目录 */
const CODEGEN_DIR_NAME = '.pm-codegen';
/** 1.39-③-04（D2）：没有合法工作目录时的回落目录名（挂在 `app.getPath('userData')` 下） */
const CODEGEN_FALLBACK_DIR_NAME = 'codegen';
/** `url` 上限（与 `MAX_LOCATOR_LEN` 无关；这是「页面地址」的合理上限） */
const CODEGEN_MAX_URL_LEN = 500;
/** 1.39-③-13：预算到点即走「优雅四步」，`state` 落 `timeout`（**不是** code） */
const CODEGEN_BUDGET = Object.freeze({ total: 600000 });
/** 1.39-③-13 硬约束①：优雅窗口总等待 ≤5s（到点无条件 `/F`） */
const CODEGEN_GRACE_STOP_MS = 5000;
/** 1.39-③-13 硬约束①：`stop` 必须在 5s + 2s 内返回 */
const CODEGEN_STOP_BUDGET_MS = 7000;
/** 1.39-③-03：`state` 封闭五值，语义互斥 */
const CODEGEN_STATES = Object.freeze(['running', 'done', 'cancelled', 'timeout', 'failed']);
/** 1.39-③-13 第 ① 步：请求 codegen 自行结束（关闭浏览器窗口 / 发送停止信号） */
const CODEGEN_CLOSE_SCRIPT = 'return 1;';

/**
 * 1.39-③-03 / ③-08：错误码**封闭集 8 码**（不许自造）。
 *
 * - 不含 `empty-dir` / `dir-missing`：D2 之后 `workDir` 是可选入参，没有它不报错；
 * - 不含 `timeout`：超时只走 `el:codegen-status` 的 `state:'timeout'`（③-08a 分工）；
 * - `no-result` 只可能由 `stop` 回（结束但产物缺失/空）。
 */
const CODEGEN_ERR = Object.freeze({
  badUrl: 'bad-url',
  noNode: 'no-node',
  noPlaywright: 'no-playwright',
  busy: 'busy',
  unknownRun: 'unknown-run',
  spawnFailed: 'spawn-failed',
  noResult: 'no-result',
  internal: 'internal',
});

/** 逐码的用户可见文案（要点；单测按「含什么」断言，不锁整句排版） */
const CODEGEN_ERR_TEXT = Object.freeze({
  'bad-url': '页面地址必须以 http:// 或 https:// 开头',
  'no-node': '没找到 node（录制需要本机 Node.js）',
  'no-playwright': '没有找到 playwright，先在工作目录装依赖',
  busy: '正在录制或校验中，先停止再试',
  'unknown-run': '录制会话已结束',
  'spawn-failed': '启动录制失败（原因见应用日志）',
  'no-result': '录制结束但没有生成脚本',
  internal: '内部错误（详情见应用日志）',
});

/**
 * 只认这三个入参（1.40 ADR-5 ②：白名单 2 → 3 项；其余字段一律忽略，既不报错也不透传）。
 *
 * `accountAlias` 自 1.40 起是**合法入参**，但它**只用于算桶键**
 * （`profileStore.bucketHashOf(origin, accountAlias)`）—— 落地边界见下：
 *   · 不进任何 spawn 参数（`buildCodegenArgs` 的入参里没有它）；
 *   · 不进日志（只打 hash 与 runId 前 8 位）；
 *   · 不进产物、不进 vault、不进 IPC 回执。
 */
const CODEGEN_INPUT_KEYS = Object.freeze(['url', 'workDir', 'accountAlias']);

/** 账号别名的字符上限（与 `element-args.js` 的 `ALIAS_MAX_LEN` 同值；这里不 require 它以免多一层依赖） */
const CODEGEN_ALIAS_MAX_LEN = 40;

/**
 * 校验 `el:codegen-start` 的入参（白名单拷贝）。
 *
 * MUST NOT 接受渲染层传来的 `profileDir` / `hash` / `origin` / `bucket` / `channel` /
 * `headless` / `args` / `env` / `nodeExe` / `scriptPath` / `timeoutMs`
 * （③-01 显式拒绝清单）。这一条是**安全边界**：接受命令行或 profile 目录等于把
 * 「拉起任意进程」的能力交给了渲染层。
 *
 * `accountAlias` 是 1.40 唯一的例外，且**只用于算桶键** —— 它不参与任何进程参数。
 *
 * @param {any} input
 * @returns {{ ok: true, url: string, workDir: string, accountAlias?: string }
 *          | { ok: false, code: string, error: string }}
 */
function validateCodegenStart(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const url = typeof raw.url === 'string' ? raw.url.trim() : '';
  if (!/^https?:\/\/\S+$/i.test(url)) {
    return { ok: false, code: CODEGEN_ERR.badUrl, error: CODEGEN_ERR_TEXT[CODEGEN_ERR.badUrl] };
  }
  if (url.length > CODEGEN_MAX_URL_LEN) {
    return { ok: false, code: CODEGEN_ERR.badUrl, error: CODEGEN_ERR_TEXT[CODEGEN_ERR.badUrl] };
  }
  const workDir = typeof raw.workDir === 'string' ? raw.workDir.trim() : '';
  // 1.40 ADR-5 ②：别名归一与 `el-profile-store.js` 的 `aliasOf` 逐字一致
  // （trim + 折叠空白，**不做大小写归一**：把 Test/test 并桶的代价是串号）。
  const accountAlias = typeof raw.accountAlias === 'string'
    ? raw.accountAlias.trim().replace(/\s+/g, ' ')
    : '';
  if (accountAlias.length > CODEGEN_ALIAS_MAX_LEN) {
    // 8 码封闭集里没有 long-alias，也不许自造第 9 个 → 语义上「这次调用没办成」就是 busy
    return { ok: false, code: CODEGEN_ERR.busy, error: `账号别名最多 ${CODEGEN_ALIAS_MAX_LEN} 个字符` };
  }
  // 只回白名单里的键：**物证**（别的键进不来，也就不会被后面误用）。
  // 无别名时**不出现该键** —— 形状与 1.39 逐字相同，便于回滚。
  const out = { ok: true, url, workDir };
  if (accountAlias) out.accountAlias = accountAlias;
  return out;
}

/**
 * 1.39-③-04：产物目录（两档回落）。
 *
 *  ① 合法 `workDir`（存在且是目录）→ `<workDir>/.pm-codegen`；
 *  ② 其它一切情况 → `<userData>/codegen`。
 *
 * MUST NOT 拼 `%TEMP%` / `os.tmpdir()`：临时目录里的脚本易被杀软隔离、也会被系统清理，
 * 产物会「丢得无声无息」（与应用内下载同一条禁令）。
 *
 * @param {{ workDir?: string, fallbackRoot: string, isDir?: (p: string) => boolean }} p
 * @returns {string}
 */
function codegenOutDirOf(p) {
  const opt = p && typeof p === 'object' ? p : {};
  const workDir = typeof opt.workDir === 'string' ? opt.workDir.trim() : '';
  const isDir = typeof opt.isDir === 'function' ? opt.isDir : () => false;
  if (workDir) {
    let ok = false;
    try { ok = isDir(workDir) === true; } catch { ok = false; }
    if (ok) return nodePath.join(workDir, CODEGEN_DIR_NAME);
  }
  const root = typeof opt.fallbackRoot === 'string' ? opt.fallbackRoot.trim() : '';
  if (!root) return '';
  return nodePath.join(root, CODEGEN_FALLBACK_DIR_NAME);
}

/** `YYYYMMDD-HHmmss`（本地时区；文件名只用于排序，不做唯一性来源） */
function stampOf(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
}

/**
 * 1.39-③-04：产物文件名 `<YYYYMMDD-HHmmss>-<6hex>.js`。
 *
 * 随机源 MUST 用 `crypto.randomBytes`（与 `ipc-element.js` 的 `writeScript` 同口径），
 * **MUST NOT** 用 `Math.random`（可预测的文件名 = 预置同名文件的入口）。
 *
 * @param {{ now?: Date, rand?: () => string }} [p] 两者可注入，便于单测
 * @returns {string}
 */
function codegenFileName(p) {
  const opt = p && typeof p === 'object' ? p : {};
  const rand = typeof opt.rand === 'function' ? opt.rand : () => crypto.randomBytes(3).toString('hex');
  const hex = String(rand() || '').toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 6).padEnd(6, '0');
  return `${stampOf(opt.now)}-${hex}.js`;
}

/**
 * 1.39-③-01 / 三条硬约束 + 1.40 ADR-5 ①：`playwright codegen` 的命令行。
 *
 * 三条都来自本机实测（`docs/方案-代码工具-1.39-主进程.md` §3.2），一条都不能省：
 *   ① `--channel <chrome|msedge>`：本机没装 Playwright 自带 chromium，默认 `-b chromium`
 *      **立刻 exit 1**（`Executable doesn't exist … chromium-1255`）；给了 channel 才起得来。
 *   ② `--target javascript`：默认是 `playwright-test`，会产出
 *      `import { test } from '@playwright/test'`，与 POM 生成物（裸 Playwright）**不同源**。
 *   ③ 由 `node <cli.js>` 启动（见 `resolvePlaywrightCli`）：PATH 上的 `playwright` 是 `.ps1`/`.cmd`
 *      包装，`spawn(..., {shell:false})` 直接失败（实测「不是有效的 Win32 应用程序」）。
 *
 * 1.40 ADR-5 ①：`profileDir` 非空时加 `--user-data-dir <桶目录>` —— 录制与试跑/体检
 * **共用同一个登录态桶**（R1 的修法）。为空时**整条省略**，输出与 1.39 逐字相同（便于回滚）。
 *
 * ⚠️ 只加 `--user-data-dir` 修不干净 R1：会话 cookie（`expires:-1`）在优雅 close() 后
 * 从磁盘消失（实测 M-8），所以录制结束还要落一份 storageState 快照
 * （`element-args.js` 的 `buildStateSnapshotScript`）。
 *
 * @param {{ cliPath: string, channel?: string, outputPath: string, url: string, profileDir?: string }} p
 * @returns {string[]} argv（可执行文件由调用方给 `node`，这里只回参数）
 */
function buildCodegenArgs(p) {
  const opt = p && typeof p === 'object' ? p : {};
  const cli = String(opt.cliPath || '');
  const out = String(opt.outputPath || '');
  const url = String(opt.url || '');
  const channel = String(opt.channel || '').trim();
  const profileDir = String(opt.profileDir || '').trim();
  const args = [cli, 'codegen'];
  // ① channel 可能为空（本机两个浏览器都没探到）→ **整条省略**，退化成 Playwright 自带 chromium；
  //    此时起不起得来由退出码说话（`state:'failed'`），不在这里编一个第 9 个错误码。
  if (channel) args.push('--channel', channel);
  // ② 生成物必须与 POM 生成器同源
  args.push('--target', 'javascript');
  // 1.40 ADR-5 ①：复用桶 profile（登录态打通）。空 → 整条省略（1.39 行为，便于回滚）
  if (profileDir) args.push('--user-data-dir', profileDir);
  args.push('-o', out, url);
  return args;
}

/**
 * 1.39-③-13 收尾事件 → `state` 五值。
 *
 * 分工铁律（③-08a）：`code` 只表示「这次调用没办成」，`state` 只表示「会话怎么样了」。
 * 所以这里只产 `state`，且**终态不回落**（调用方据此实现 ③-09 的「终态后再查仍回终态」）。
 *
 * @param {{ cancelled?: boolean, timedOut?: boolean, exitCode?: number|null, hasOutput?: boolean }} ev
 * @returns {'done'|'cancelled'|'timeout'|'failed'}
 */
function codegenStateOf(ev) {
  const e = ev && typeof ev === 'object' ? ev : {};
  if (e.timedOut === true) return 'timeout';
  if (e.cancelled === true) return 'cancelled';
  if (e.exitCode === 0) return e.hasOutput === false ? 'failed' : 'done';
  return 'failed';
}

/**
 * `<工作目录>/node_modules` 里 playwright 的 CLI 候选（①/② 两级）。
 * @param {string} workDir
 * @returns {string[]}
 */
function cliCandidates(workDir) {
  const wd = typeof workDir === 'string' ? workDir.trim() : '';
  if (!wd) return [];
  return [
    nodePath.join(wd, 'node_modules', 'playwright', 'cli.js'),
    nodePath.join(wd, 'node_modules', 'playwright-core', 'cli.js'),
  ];
}

/**
 * 由 `require.resolve('playwright', { paths })` 的结果推出 CLI 路径。
 *
 * 为什么不是 `require.resolve('playwright/cli.js')`：实测**会抛**（包的 `exports`
 * 没有导出这个子路径），而 `require.resolve('playwright')` 能拿到 `index.js`，
 * 其同目录下 `cli.js` 存在（实测 `hasCli=true`）。
 *
 * @param {string} mainPath `playwright/index.js` 的绝对路径
 * @returns {string}
 */
function cliFromMain(mainPath) {
  const main = String(mainPath || '');
  if (!main) return '';
  return nodePath.join(nodePath.dirname(main), 'cli.js');
}

/**
 * 三条解析路径，按序取第一个**真实存在**的（③-08：解析不到 → `no-playwright`，**一次子进程都不起**）。
 *
 *   ① `<workDir>/node_modules/playwright/cli.js`
 *   ② `<workDir>/node_modules/playwright-core/cli.js`
 *   ③ 全局：`resolve('playwright', { paths: [workDir, globalRoot] })` → `dirname/cli.js`
 *
 * @param {{ workDir?: string, globalRoot?: string,
 *           resolve?: (id: string, opts: any) => string,
 *           exists?: (p: string) => boolean }} p
 * @returns {string} 命中返回绝对路径；全失败返回空串
 */
function resolvePlaywrightCli(p) {
  const opt = p && typeof p === 'object' ? p : {};
  const exists = typeof opt.exists === 'function' ? opt.exists : () => false;
  const resolve = typeof opt.resolve === 'function' ? opt.resolve : null;
  const workDir = typeof opt.workDir === 'string' ? opt.workDir.trim() : '';

  for (const file of cliCandidates(workDir)) {
    let ok = false;
    try { ok = exists(file) === true; } catch { ok = false; }
    if (ok) return file;
  }

  if (resolve) {
    const globalRoot = typeof opt.globalRoot === 'string' ? opt.globalRoot.trim() : '';
    const paths = [workDir, globalRoot].filter(Boolean);
    try {
      const main = resolve('playwright', paths.length ? { paths } : {});
      const cli = cliFromMain(main);
      if (cli && exists(cli) === true) return cli;
    } catch { /* 解析不到 → 走 no-playwright */ }
  }
  return '';
}

/**
 * 1.39.0（评审 S-01）：读录制产物的**唯一实现**（主进程 handler 与真机验证脚本共用）。
 *
 * 为什么单独抽出来：
 *   ① handler 里那段要能被**真机脚本**照样跑一遍（不含 Electron 也能验证「真的读得到」）；
 *   ② 读法必须只有一份 —— 换个地方再写一遍 `readFileSync` 就等于又开了一条读面。
 *
 * 判据（与 8 码封闭集对齐）：
 *   - 文件不存在 / 不是文件 / 空文件 → `no-result`（不是内部错误：这是「录制没产出」的**事实**）
 *   - 超过 `cap` → `internal`（正常产物只有几 KB，超了说明拿错了文件）
 *   - 其它 IO 失败 → `internal`
 *
 * @param {{ file: string, cap: number,
 *           stat?: (p: string) => { isFile: () => boolean, size: number },
 *           read?: (p: string, enc: string) => string }} p
 * @returns {{ ok: true, text: string, bytes: number } | { ok: false, code: 'no-result'|'internal' }}
 */
function readCodegenArtifact(p) {
  const opt = p && typeof p === 'object' ? p : {};
  const file = String(opt.file || '');
  const cap = Number(opt.cap) > 0 ? Number(opt.cap) : 2 * 1024 * 1024;
  const stat = typeof opt.stat === 'function' ? opt.stat : null;
  const read = typeof opt.read === 'function' ? opt.read : null;
  if (!file || !stat || !read) return { ok: false, code: 'internal' };
  try {
    const st = stat(file);
    if (!st || st.isFile() !== true || !(st.size > 0)) return { ok: false, code: 'no-result' };
    if (st.size > cap) return { ok: false, code: 'internal' };
    const text = String(read(file, 'utf8') || '');
    if (!text) return { ok: false, code: 'no-result' };
    return { ok: true, text, bytes: text.length };
  } catch (e) {
    const code = String((e && e.code) || '');
    // ENOENT = 产物还没生成/已被清掉，属 no-result；其它才是内部错误
    return { ok: false, code: code === 'ENOENT' ? 'no-result' : 'internal' };
  }
}

/**
 * 1.39.0（评审 AR2-01）：`el:codegen-status` 的 `data` 整形 —— **唯一实现**（handler 调它，单测也调它）。
 *
 * 为什么必须回 `runId`：`el:codegen-read` 的唯一入参就是 `runId`。渲染层「录制中离开页面再回来」
 * 时只有空参 `status` 能拿回会话状态；如果 `data` 不带 `runId`，done 之后**根本没法读产物** →
 * 只能回退 `readTextFile` → `TEXT_EXTS` 不含 `.js` 恒拒 → ③-16 的自动预填与 S-02 的键入值提示
 * 对「恢复会话」这条路永不生效。
 *
 * 字段封闭（③-01a：`data` 内只有一个成功位）：`state` / `runId` / `outputPath` [+ `error` 仅 failed]。
 *
 * @param {{ runId?: string, state: CodegenState, outputPath?: string, error?: string }} session
 * @returns {{ state: CodegenState, runId?: string, outputPath?: string, error?: string }}
 */
function codegenStatusDataOf(session) {
  const s = session && typeof session === 'object' ? session : {};
  const data = { state: s.state, runId: s.runId, outputPath: s.outputPath };
  const out = {};
  // 固定键序：state → runId → outputPath（便于快照/回归比对）
  if (data.state !== undefined) out.state = data.state;
  if (typeof data.runId === 'string' && data.runId) out.runId = data.runId;
  if (typeof data.outputPath === 'string' && data.outputPath) out.outputPath = data.outputPath;
  // error 只在 failed 时给（③-03：一句话，不含明文与绝对路径）
  if (data.state === 'failed' && typeof s.error === 'string' && s.error) out.error = s.error;
  return out;
}

/**
 * 1.39.0（评审 N2）：子进程日志的**白名单前缀**。
 *
 * 为什么要有白名单：`runTrialScript` 把子进程 stderr 全量收进内存串，但**从不转发**到 app.log，
 * 于是 `[el-state] save failed` 这类「④ 复发第一现场」的标记永远到不了排障的人。
 * 反过来整段转发也不行 —— Playwright 的原文里带页面地址与 `fill()` 的值（SSO 的 `?code=`、
 * 真实键入的口令），直接进 `app.log` 等于把敏感输入落盘。
 *
 * 所以只放行我们自己打的、**只含计数与阶段**的两类行。
 */
const CHILD_LOG_ALLOW = Object.freeze(['[el-state]', '[el-kill]']);

/**
 * 1.39.0（评审 N2）：按行切分 + 白名单过滤（纯函数，带半截行缓冲）。
 *
 * @param {string} prev 上一轮遗留的半截行
 * @param {string} chunk 本轮新到的 stderr 片段
 * @returns {{ lines: string[], rest: string }} `lines` = 放行的整行（已 trim）；`rest` = 未成行的尾巴
 */
function splitChildLog(prev, chunk) {
  const buf = String(prev || '') + String(chunk || '');
  if (!buf) return { lines: [], rest: '' };
  const parts = buf.split(/\r?\n/);
  const rest = parts.pop() || '';
  const lines = [];
  for (const raw of parts) {
    const line = raw.trim();
    if (!line) continue;
    if (CHILD_LOG_ALLOW.some((p) => line.startsWith(p))) lines.push(line);
  }
  return { lines, rest };
}

/**
 * 1.39.0（评审 AR2-01 补充）：`el:codegen-start` 的**解锁门槛**。
 *
 * 为什么必须有：录制会拉起一个**外部浏览器进程**（不受主窗口控制），并且它的产物里带
 * 录制期间的真实键入值。锁定态起录制 = 在「库已经锁了」的前提下仍然把带登录态的浏览器
 * 放出去，与「锁定即断开一切带登录态的东西」（R3 / 点验同一口径）相矛盾。
 *
 * 为什么 fail-closed：拿不到 vault 状态时（形参缺失 / 不是函数 / 抛错）一律**拒绝**。
 * 宁可让用户看到「先解锁」，也不要在状态未知时起一个外部进程。
 *
 * 错误码沿用 8 码封闭集（③-03）：没有 `locked` 这一码，也不许自造第 9 个；
 * 语义上「这次调用没办成、稍后重试」就是 `busy`，用文案把「先解锁」说清楚。
 *
 * @param {{ isUnlocked?: () => boolean }} deps
 * @returns {{ ok: true } | { ok: false, code: 'busy', error: string }}
 */
function codegenStartGate(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  let unlocked = false;
  try {
    unlocked = typeof d.isUnlocked === 'function' ? d.isUnlocked() === true : false;
  } catch {
    unlocked = false;
  }
  if (unlocked) return { ok: true };
  return { ok: false, code: CODEGEN_ERR.busy, error: '应用已锁定：先解锁再录制' };
}

module.exports = {
  CODEGEN_DIR_NAME,
  CODEGEN_FALLBACK_DIR_NAME,
  CODEGEN_MAX_URL_LEN,
  CODEGEN_BUDGET,
  CODEGEN_GRACE_STOP_MS,
  CODEGEN_STOP_BUDGET_MS,
  CODEGEN_STATES,
  CODEGEN_CLOSE_SCRIPT,
  CODEGEN_ERR,
  CODEGEN_ERR_TEXT,
  CODEGEN_INPUT_KEYS,
  CODEGEN_ALIAS_MAX_LEN,
  validateCodegenStart,
  codegenOutDirOf,
  codegenFileName,
  stampOf,
  buildCodegenArgs,
  codegenStateOf,
  cliCandidates,
  cliFromMain,
  resolvePlaywrightCli,
  readCodegenArtifact,
  codegenStatusDataOf,
  codegenStartGate,
  CHILD_LOG_ALLOW,
  splitChildLog,
};
