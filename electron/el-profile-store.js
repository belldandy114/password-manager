'use strict';

/**
 * el-profile-store.js —— 登录态 profile 的**唯一磁盘编排层 + 桶键纯函数区**
 * （契约 v2 §2.2 / §2.3-2a/2b / §3.2 / §3.3 / §3.4 / §3.10）。
 *
 * 为什么这些逻辑**不在** `electron/element-args.js`（契约 v2 §2.3-2b 的红线）：
 * （该文件顶部只允许一行 require，见 §9.1 的计数判据）
 * 那层的顶部 `require` 计数是既有红线（只有一行 `path`，`electron/element-args.js:18`），
 * 把 `crypto` 引进去会让计数判据红。所以桶键哈希在这里算，`element-args.js` 收 hash 字符串。
 *
 * 为什么单独一层（M2 裁决 + qa 验收）：
 * `ensure` / legacy 迁移 / 桶键碰撞 / 索引损坏反推这四条是**搬走或删掉用户登录态**的高危动作，
 * 原先写在 `ipc-element.js` 里，而那个文件顶层就要加载 Electron → vitest 直接 require 不了，
 * 契约 §3.10 的十条单测里有六条只能端到端黑盒，失败定位只到「端到端不对」。因此：
 *
 *   - 本模块**不碰 Electron 与任何 ipc-* 模块**（`node -e` require 它即 exit 0，单测不需要 Electron）；
 *   - **fs 与哈希都从参数注入**：`createProfileStore({ fsLike, hashOf })`，默认 Node 内置 fs +
 *     sha256 前 16 hex。桩替换得进去，`renameSync` 抛 `EPERM`、固定 `hashOf` 造碰撞才测得了
 *     （契约 §3.10-5 / -8 / -11）；
 *   - 单向 `require('./element-args')` 取 `PROFILE_DIR_NAME` / `profileDirOf` / `maskPath` / 逐字文案。
 *
 * 依赖方向：`ipc-element.js → el-profile-store.js → element-args.js`（全部单向，无环）。
 */

const nodePath = require('path');
const nodeFs = require('fs');
const crypto = require('crypto');
const {
  ERR,
  MSG,
  looksLikePiiAlias,
  PROFILE_DIR_NAME,
  profileDirOf,
  maskPath,
} = require('./element-args');

/* ================================================================== *
 * 纯函数区（契约 v2 §2.2：`originOf` / `aliasOf` / `bucketKeyOf` / `bucketHashOf` /
 * `bucketDirOf` / `parseBucketIndex` / `serializeBucketIndex` / `isBucketDirName`）
 * ================================================================== */

/** 账号别名字符上限（契约 §3.6 入参校验第 ⑤ 步） */
const ALIAS_MAX_LEN = 40;
/** 桶目录前缀 */
const BUCKET_PREFIX = 'p-';
/** 桶 hash 取 sha256 的前几个 hex */
const BUCKET_HASH_LEN = 16;
/** 桶目录名形态（**唯一的目录名白名单**，清理动作靠它兜底） */
const BUCKET_DIR_RE = /^p-[0-9a-f]{16}$/;
/** 桶索引文件名（不是 Chrome 数据，Chrome 不读它；不进 vault / 备份 / 导出） */
const BUCKET_INDEX_NAME = '__buckets.json';
/** 索引原子写盘的临时文件名（写 tmp → rename 覆盖，同仓 writeFileAtomic 的手法） */
const BUCKET_INDEX_TMP = '__buckets.json.tmp';
/** 索引结构版本 */
const BUCKET_INDEX_VERSION = 1;
/** legacy 旧单 profile 的识别锚点：`<profileRoot>/Default` 是目录（Chrome 自己建的） */
const LEGACY_ANCHOR = 'Default';
/** 索引损坏时的另存前缀（A-09：先备份再写，绝不覆盖掉元数据） */
const BUCKET_CORRUPT_PREFIX = '__buckets.corrupt-';
/** `listBuckets` 的整表体积预算（R8：10 桶最坏 3s，会把主进程卡住） */
const LIST_BUDGET_MS = 1500;
/** 索引条目允许出现的键（§3.10-2 的判据：多一个键就不通过） */
const BUCKET_INDEX_KEYS = Object.freeze(['hash', 'key', 'origin', 'accountAlias', 'accountAliasRedacted', 'createdAt', 'lastUsedAt', 'migratedFrom']);

/**
 * 桶体积统计的上限（裁决 Q8；阈值属**项目自定**，来源写在下面）。
 *
 * 为什么必须有上限：Chrome profile 几十 MB、上千个文件，硬扫会把列表拖住几百毫秒 ——
 * 而这一列只是「让用户按体积手动清理」的参考值。所以**超预算就回 `null`（算不出来）**，
 * 不许为了算准体积把列表卡住；`null` 也**不许**降级成 `0`（前端会显示「未知」）。
 *
 * 阈值来源：单桶 2000 文件（典型 profile 的候选文件量级）+ 300 ms（一次列表刷新里
 * 单桶可接受的同步耗时上限，与人眼可感知的「卡顿」门限同量级）。
 */
const SIZE_LIMITS = Object.freeze({
  /** 单桶最多统计多少个文件，超出 → `null` */
  files: 2000,
  /** 单桶最多花多少毫秒，超出 → `null` */
  ms: 300,
  /** `(hash,lastUsedAt)` 体积缓存最多留多少条（超过就整体清空，避免长跑会话内存缓慢增长） */
  cacheEntries: 256,
});

/**
 * Chrome 真正放 cookie 的位置（相对 profile 目录）。
 *
 * 用途：E1-08（M1）要求「迁移后登录态仍可用」，分母 3 的第二条在单测层只能看到
 * 「cookie 存储文件被原样搬走了」。这里提供**只读探针**（`probeLoginArtifact`），
 * 指纹一致 = rename 没重写内容。**真实可用性必须由 QA 按 §3.4.1 五步实跑** ——
 * 契约明文：「只跑 fsLike 桩单测不算通过」，桩看不见 cookie 解不开。
 */
const COOKIE_STORE_RELS = Object.freeze([
  'Default/Network/Cookies',
  'Default/Cookies',
  'Local State',
]);

/**
 * 站点 origin（`scheme + host`，非默认端口保留；http 与 https 视为不同站点）。
 * 解析不出 / 非 http(s) → 空串（调用方据此回 `ERR.badUrl`）。
 * @param {unknown} url
 * @returns {string}
 */
function originOf(url) {
  try {
    const u = new URL(String(url == null ? '' : url).trim());
    if (!/^https?:$/i.test(u.protocol)) return '';
    return u.origin;
  } catch {
    return '';
  }
}

/**
 * 账号别名归一：**只折叠空白，不做大小写归一**（契约 §3.2，取严一侧）。
 * 把 `Test` 与 `test` 并成一个桶的代价是**串号**；分成两个桶只多登录一次。
 * @param {unknown} alias
 * @returns {string}
 */
function aliasOf(alias) {
  return String(alias == null ? '' : alias).trim().replace(/\s+/g, ' ');
}

/**
 * 桶键：`` `${origin}|${alias}` ``。origin 先过 `originOf` 归一，
 * 于是 `https://a.com` 与 `https://a.com:443` 同桶（§3.10-1）。
 * @param {string} origin
 * @param {unknown} alias
 * @returns {string}
 */
function bucketKeyOf(origin, alias) {
  const raw = String(origin == null ? '' : origin);
  const normalized = originOf(raw) || raw;
  return `${normalized}|${aliasOf(alias)}`;
}

/** 缺省哈希：`sha256(key,'utf8')` 的前 16 个小写 hex（契约 §3.2） */
function defaultHashOf(key) {
  return crypto.createHash('sha256').update(String(key), 'utf8').digest('hex').slice(0, BUCKET_HASH_LEN);
}

/**
 * 桶 hash。`hashOf` 可注入（E1-12 的碰撞用例靠它造「两个 key 同 hash」）。
 * @param {string} origin
 * @param {unknown} alias
 * @param {(key: string) => string} [hashOf]
 * @returns {string}
 */
function bucketHashOf(origin, alias, hashOf) {
  const fn = typeof hashOf === 'function' ? hashOf : defaultHashOf;
  const hash = String(fn(bucketKeyOf(origin, alias)) || '').trim().toLowerCase();
  return hash.slice(0, BUCKET_HASH_LEN);
}

/**
 * 桶目录名：`p-` + 16 个小写 hex（非法 hash → 空串，调用方必须据此拒绝，
 * 否则 `path.join(root, '')` 会等于根目录，等于「删整个 profile」）。
 * @param {unknown} hash
 * @returns {string}
 */
function bucketDirNameOf(hash) {
  const h = String(hash == null ? '' : hash).trim().toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(h)) return '';
  return `${BUCKET_PREFIX}${h}`;
}

/**
 * 桶目录：`<工作目录>/.pm-profile/p-<16hex>`（hash 非法或工作目录为空 → 空串）。
 * @param {string} workDir
 * @param {unknown} hash
 * @returns {string}
 */
function bucketDirOf(workDir, hash) {
  const name = bucketDirNameOf(hash);
  const root = profileDirOf(workDir);
  if (!name || !root) return '';
  return nodePath.join(root, name);
}

/**
 * 目录名是否是合法桶目录名（`^p-[0-9a-f]{16}$`）。
 * @param {unknown} name
 * @returns {boolean}
 */
function isBucketDirName(name) {
  return BUCKET_DIR_RE.test(String(name == null ? '' : name));
}

/**
 * 清理红线之二（契约 §3.8 第 ③ 条）：`scope:'bucket'` 时目标必须是 root 的**直接子目录**，
 * 且目录名命中 `^p-[0-9a-f]{16}$`。
 *
 * 为什么不复用 `isInsidePath`：它允许任意深度（`<root>/p-x/../../x` 归一后仍可能落在 root 内），
 * 而「删一个桶」只允许**恰好一层**。
 *
 * @param {string} workDir
 * @param {string} target
 * @returns {boolean}
 */
function isDirectBucketOf(workDir, target) {
  const root = profileDirOf(workDir);
  const t = String(target == null ? '' : target).trim();
  if (!root || !t) return false;
  let resolved;
  let resolvedRoot;
  try {
    resolved = nodePath.resolve(t);
    resolvedRoot = nodePath.resolve(root);
  } catch {
    return false;
  }
  if (nodePath.dirname(resolved) !== resolvedRoot) return false;
  return BUCKET_DIR_RE.test(nodePath.basename(resolved));
}

/** 空索引（v1，写死形状） */
function emptyBucketIndex() {
  return { v: BUCKET_INDEX_VERSION, buckets: [] };
}

/**
 * 解析索引文本（**不碰磁盘**）。
 *
 * `text == null` / 空白 = 文件不存在（首跑状态，允许自动迁移），不是损坏；
 * 坏 JSON / 结构不合 → `corrupt:true` + 空索引，调用方据此回 `indexCorrupt` 并**从磁盘反推**。
 * **绝不**因为索引坏了就删目录（那是「静默丢弃登录态」的最坏形态，契约 §3.3）。
 *
 * @param {string|null|undefined} text
 * @returns {{ ok: boolean, index: { v: number, buckets: any[] }, corrupt: boolean, missing: boolean }}
 */
function parseBucketIndex(text) {
  if (text == null) return { ok: true, index: emptyBucketIndex(), corrupt: false, missing: true };
  const raw = String(text);
  if (!raw.trim()) return { ok: true, index: emptyBucketIndex(), corrupt: false, missing: true };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, index: emptyBucketIndex(), corrupt: true, missing: false };
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.buckets)) {
    return { ok: false, index: emptyBucketIndex(), corrupt: true, missing: false };
  }
  const buckets = [];
  for (const b of parsed.buckets) {
    if (!b || typeof b !== 'object') continue;
    const hash = String(b.hash == null ? '' : b.hash).toLowerCase();
    if (!bucketDirNameOf(hash)) continue; // 脏 hash 直接丢（留着只会让「删哪个目录」变模糊）
    buckets.push({
      hash,
      key: String(b.key == null ? '' : b.key),
      origin: String(b.origin == null ? '' : b.origin),
      accountAlias: String(b.accountAlias == null ? '' : b.accountAlias),
      ...(b.accountAliasRedacted === true ? { accountAliasRedacted: true } : {}),
      createdAt: String(b.createdAt == null ? '' : b.createdAt),
      lastUsedAt: String(b.lastUsedAt == null ? '' : b.lastUsedAt),
      ...(b.migratedFrom ? { migratedFrom: String(b.migratedFrom) } : {}),
    });
  }
  return { ok: true, index: { v: Number(parsed.v) || BUCKET_INDEX_VERSION, buckets }, corrupt: false, missing: false };
}

/**
 * 序列化索引（§3.10-2 要求与 `parseBucketIndex` round-trip 深相等）。
 * 只写 §3.3 形状里的键，**不含任何 cookie / token / 密码字样**。
 *
 * @param {{ v?: number, buckets?: any[] }} index
 * @returns {string}
 */
function serializeBucketIndex(index) {
  const idx = index && typeof index === 'object' ? index : emptyBucketIndex();
  const buckets = (Array.isArray(idx.buckets) ? idx.buckets : []).map((b) => {
    /** @type {{ hash: string, key: string, origin: string, accountAlias: string, accountAliasRedacted?: boolean, createdAt: string, lastUsedAt: string, migratedFrom?: string }} */
    const row = {
      hash: String((b && b.hash) || '').toLowerCase(),
      key: String((b && b.key) || ''),
      origin: String((b && b.origin) || ''),
      accountAlias: String((b && b.accountAlias) || ''),
      ...(b && b.accountAliasRedacted === true ? { accountAliasRedacted: true } : {}),
      createdAt: String((b && b.createdAt) || ''),
      lastUsedAt: String((b && b.lastUsedAt) || ''),
    };
    if (b && b.migratedFrom) row.migratedFrom = String(b.migratedFrom);
    return row;
  });
  return JSON.stringify({ v: Number(idx.v) || BUCKET_INDEX_VERSION, buckets }, null, 2);
}

/**
 * 索引 ↔ 磁盘对账（`list` 的出参来源）：两边都要报，**一个目录都不删**。
 * @param {{ buckets: any[] }} index
 * @param {string[]} diskHashes
 */
function mergeDiskBuckets(index, diskHashes) {
  const idx = index && Array.isArray(index.buckets) ? index : emptyBucketIndex();
  const disk = [];
  for (const h of Array.isArray(diskHashes) ? diskHashes : []) {
    const name = String(h == null ? '' : h).trim().toLowerCase();
    if (!BUCKET_DIR_RE.test(`${BUCKET_PREFIX}${name}`)) continue;
    if (!disk.includes(name)) disk.push(name);
  }
  const out = [];
  const seen = new Set();
  for (const b of idx.buckets) {
    out.push({
      hash: b.hash,
      origin: b.origin || '',
      accountAlias: b.accountAlias || '',
      createdAt: b.createdAt || '',
      lastUsedAt: b.lastUsedAt || '',
      ...(b.migratedFrom ? { migratedFrom: b.migratedFrom } : {}),
      exists: disk.includes(b.hash),
    });
    seen.add(b.hash);
  }
  for (const hash of disk) {
    if (seen.has(hash)) continue;
    out.push({ hash, origin: '', accountAlias: '', createdAt: '', lastUsedAt: '', orphan: true, exists: true });
  }
  return out;
}

/** 按 hash 找索引条目 */
function findBucketOf(index, hash) {
  const idx = index && Array.isArray(index.buckets) ? index : emptyBucketIndex();
  const h = String(hash == null ? '' : hash).toLowerCase();
  return idx.buckets.find((b) => b && b.hash === h) || null;
}

/** 索引 upsert（同 hash 覆盖，其余保持原顺序） */
function upsertBucketOf(index, entry) {
  const idx = index && Array.isArray(index.buckets) ? index : emptyBucketIndex();
  const hash = String((entry && entry.hash) || '').toLowerCase();
  const buckets = idx.buckets.filter((b) => b && b.hash !== hash);
  buckets.push({
    hash,
    key: String((entry && entry.key) || ''),
    origin: String((entry && entry.origin) || ''),
    accountAlias: String((entry && entry.accountAlias) || ''),
    ...(entry && entry.accountAliasRedacted === true ? { accountAliasRedacted: true } : {}),
    createdAt: String((entry && entry.createdAt) || ''),
    lastUsedAt: String((entry && entry.lastUsedAt) || ''),
    ...(entry && entry.migratedFrom ? { migratedFrom: String(entry.migratedFrom) } : {}),
  });
  return { v: BUCKET_INDEX_VERSION, buckets };
}

/** 索引删除一条（删单桶时同步索引；找不到就原样返回） */
function removeBucketOf(index, hash) {
  const idx = index && Array.isArray(index.buckets) ? index : emptyBucketIndex();
  const h = String(hash == null ? '' : hash).toLowerCase();
  return { v: BUCKET_INDEX_VERSION, buckets: idx.buckets.filter((b) => b && b.hash !== h) };
}

/**
 * 旧单 profile 的迁移判定（契约 §3.4 三条一起读）。
 * @param {{ migrateLegacy?: boolean, indexEmpty?: boolean, legacyPresent?: boolean, bucketExists?: boolean }} input
 */
function decideLegacyMigration(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const legacyPresent = raw.legacyPresent === true;
  const bucketExists = raw.bucketExists === true;
  if (raw.migrateLegacy === true) {
    // 显式入口（§3.4-3）
    if (bucketExists) return { action: 'refuse', code: 'bucket-exists', error: ERR.bucketExists };
    if (!legacyPresent) return { action: 'refuse', code: 'legacy-missing', error: ERR.legacyMissing };
    return { action: 'migrate', auto: false };
  }
  // 首跑自动迁移（§3.4-1）：三条同时成立才搬
  if (raw.indexEmpty === true && legacyPresent && !bucketExists) return { action: 'migrate', auto: true };
  // 其余情况默认空桶（§3.4-2）
  return { action: 'none' };
}

/* ================================================================== *
 * 工厂：注入 fsLike / hashOf（契约 v2 §2.3-2a）
 * ================================================================== */

/**
 * @param {{ fsLike?: any, hashOf?: (key: string) => string, now?: () => number }} [deps]
 * @returns {{
 *   listBuckets: (workDir: string, opts?: any) => any,
 *   ensureBucket: (opts: any) => any,
 *   clearBuckets: (opts: any) => any,
 *   readIndex: (root: string) => { index: any, corrupt: boolean, missing: boolean },
 *   writeIndexAtomic: (root: string, index: any) => boolean,
 *   listDiskBucketHashes: (root: string) => string[],
 *   legacyPresentAt: (root: string) => boolean,
 *   migrateLegacyIntoBucket: (root: string, bucketDir: string) => any,
 *   dirSizeBytes: (dir: string, hash: string, lastUsedAt?: string, maxMs?: number) => number,
 *   salvageBucketEntries: (root: string, opts?: any) => any,
 *   probeLoginArtifact: (dir: string) => any,
 *   bucketHashOf: (origin: string, alias: unknown) => string,
 *   bucketKeyOf: typeof bucketKeyOf,
 *   bucketDirOf: typeof bucketDirOf,
 *   isDirectBucketOf: (...args: any[]) => any,
 * }}
 */
function createProfileStore(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const fsx = d.fsLike && typeof d.fsLike === 'object' ? d.fsLike : nodeFs;
  const hashOf = typeof d.hashOf === 'function' ? d.hashOf : defaultHashOf;
  // Q8：体积统计的 300ms 预算要能确定性单测 → 时钟可注入（默认 Date.now）
  const now = typeof d.now === 'function' ? d.now : () => Date.now();
  /** `(hash,lastUsedAt)` → sizeBytes（含 null）：未变更的桶不重复扫盘 */
  const sizeCache = new Map();

  const exists = (p) => {
    try { return !!p && fsx.existsSync(p); } catch { return false; }
  };
  const hashOfAlias = (origin, alias) => bucketHashOf(origin, alias, hashOf);

  /**
   * 读索引。**任何异常都不许删目录**（§3.3）：损坏时回 `corrupt:true`，由调用方按磁盘反推。
   * @param {string} root
   */
  function readIndex(root) {
    if (!root) return { index: emptyBucketIndex(), corrupt: false, missing: true };
    const file = nodePath.join(root, BUCKET_INDEX_NAME);
    let text = null;
    try {
      if (exists(file)) text = fsx.readFileSync(file, 'utf8');
    } catch {
      return { index: emptyBucketIndex(), corrupt: true, missing: false };
    }
    const parsed = parseBucketIndex(text);
    return { index: parsed.index, corrupt: parsed.corrupt === true, missing: parsed.missing === true, rawText: text };
  }

  /**
   * 原子写索引：`writeFileSync(__buckets.json.tmp)` → `renameSync(tmp, __buckets.json)`。
   * **不许**直写正式文件（§3.10-3 的判据：桩里必须看到 tmp 再 rename）。
   * @param {string} root
   * @param {any} index
   */
  function writeIndexAtomic(root, index) {
    if (!root) return false;
    try {
      fsx.mkdirSync(root, { recursive: true });
      const tmp = nodePath.join(root, BUCKET_INDEX_TMP);
      fsx.writeFileSync(tmp, serializeBucketIndex(index), 'utf8');
      fsx.renameSync(tmp, nodePath.join(root, BUCKET_INDEX_NAME));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * A-09：索引损坏时**先把坏文件另存**，再允许写新索引。
   *
   * 原来的行为是「读坏 → 拿空索引 → upsert → 原子写」，等于**用一份新文件覆盖掉旧文件**，
   * 其它桶的 key/origin/accountAlias 永久丢失（只剩 orphan）。改成先 rename 成
   * `__buckets.corrupt-<时间戳>.json`：即使写新索引也要留一份可人工恢复的原始现场。
   *
   * @param {string} root
   * @returns {string} 备份文件名（失败回空串；失败时不阻断写入，但会打日志）
   */
  function backupCorruptIndex(root) {
    if (!root) return '';
    const src = nodePath.join(root, BUCKET_INDEX_NAME);
    if (!exists(src)) return '';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = BUCKET_CORRUPT_PREFIX + stamp + '.json';
    try {
      fsx.renameSync(src, nodePath.join(root, name));
      return name;
    } catch {
      return '';
    }
  }

  /**
   * S-13：删除前判「重解析点」（符号链接 / junction）。
   *
   * 之前只判 `basename` 与「恰好一层」，若 `p-<hash>` 或 `.pm-profile` 本身是个链接，
   * 删除是否安全就**依赖 rmSync 对 symlink 走 unlink 的实现细节** —— 没有一行代码表达这个前提。
   * 这里用 `lstat`（不跟随）+ `isSymbolicLink()` 显式拒绝。
   *
   * @param {string} p
   * @returns {boolean} true = 是链接，必须拒绝删除
   */
  function isReparsePoint(p) {
    if (!p || !exists(p)) return false;
    const lstat = typeof fsx.lstatSync === 'function' ? fsx.lstatSync : null;
    if (!lstat) return false; // 桩没提供 lstat 时退回旧行为（真实 fs 一定有）
    try {
      const st = lstat(p);
      return !!(st && typeof st.isSymbolicLink === 'function' && st.isSymbolicLink());
    } catch {
      return true; // 连 lstat 都失败 → 保守拒绝删除
    }
  }

  /**
   * A-09 第二道保险：从**损坏的索引文本**里打捞还能认出来的条目。
   *
   * 典型损坏是「写到一半」（截断）或尾巴多了垃圾 —— 前面的条目对象本身仍完整。
   * 用「对象里含 16 位 hex 的 hash」这个弱但稳定的形状去捞，保住 key / origin / accountAlias，
   * 用户就不会因为一次断电在列表里看到一堆 origin 为空的 orphan。
   *
   * @param {string} text 原始损坏文本
   * @returns {Array<object>} 打捞出的条目（拿不准的字段留空串）
   */
  function salvageBucketEntries(text) {
    const raw = String(text == null ? '' : text);
    if (!raw) return [];
    const out = [];
    const objRe = /\{[^{}]*"hash"\s*:\s*"([0-9a-f]{16})"[^{}]*\}/gi;
    let m;
    while ((m = objRe.exec(raw)) !== null) {
      const seg = m[0];
      const pick = (k) => {
        const r = new RegExp('"' + k + '"\\s*:\\s*"([^"]*)"').exec(seg);
        return r ? r[1] : '';
      };
      const entry = {
        hash: m[1].toLowerCase(),
        key: pick('key'),
        origin: pick('origin'),
        accountAlias: pick('accountAlias'),
        createdAt: pick('createdAt'),
        lastUsedAt: pick('lastUsedAt'),
      };
      if (pick('migratedFrom')) entry.migratedFrom = pick('migratedFrom');
      if (/"accountAliasRedacted"\s*:\s*true/.test(seg)) entry.accountAliasRedacted = true;
      out.push(entry);
    }
    return out;
  }

  /** 磁盘上现有的桶 hash 列表（`p-<16hex>` 目录名反推） */
  function listDiskBucketHashes(root) {
    if (!root || !exists(root)) return [];
    let names = [];
    try { names = fsx.readdirSync(root); } catch { return []; }
    const out = [];
    for (const name of names) {
      if (!isBucketDirName(name)) continue;
      out.push(String(name).slice(2));
    }
    return out;
  }

  /** legacy 旧单 profile 是否还在：`<profileRoot>/Default` 必须是**目录** */
  function legacyPresentAt(root) {
    if (!root) return false;
    try {
      const anchor = nodePath.join(root, LEGACY_ANCHOR);
      if (!exists(anchor)) return false;
      const stat = typeof fsx.statSync === 'function' ? fsx.statSync(anchor) : null;
      return !stat || stat.isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * 把旧单 profile 搬进目标桶（§3.4 方案 B：整目录 rename 的语义）。
   *
   * ⚠️ 与契约字面的一处差异（已登记）：契约写 `fs.renameSync(legacyRoot, bucketDir)`，
   * 但 §3.3 的布局把桶放在 **legacy 自己的父目录里**（`<root>/p-<hash>`），
   * rename 一个目录到自己内部在 Windows / POSIX 都会失败。因此逐个**顶层条目** rename
   * （同卷原子、**零复制**、不调用 `copyFile`/`writeFile`），等价于整目录搬运，
   * 且满足 §3.10-6 的证伪条件（legacy 的 `Default` 消失、桶里的 `Default` 出现）。
   *
   * 失败处理（Q3）：**失败即整体回滚**（搬回去 + 删掉本次建的空桶目录），legacy 原样，
   * 绝不出现「复制一半 / 删一半」的中间态，也**不抛**。
   *
   * @param {string} root
   * @param {string} bucketDir
   * @returns {{ ok: true, moved: number }|{ ok: false, error: string }}
   */
  function migrateLegacyIntoBucket(root, bucketDir) {
    if (!root || !bucketDir) return { ok: false, error: ERR.legacyMoveFailed };
    if (exists(bucketDir)) return { ok: false, error: ERR.bucketExists };
    let entries = [];
    try {
      entries = fsx.readdirSync(root).filter((name) => (
        name !== BUCKET_INDEX_NAME && name !== BUCKET_INDEX_TMP && !isBucketDirName(name)
      ));
    } catch {
      return { ok: false, error: ERR.legacyMoveFailed };
    }
    if (!entries.length) return { ok: false, error: ERR.legacyMoveFailed };
    const moved = [];
    try {
      fsx.mkdirSync(bucketDir, { recursive: true });
      for (const name of entries) {
        fsx.renameSync(nodePath.join(root, name), nodePath.join(bucketDir, name));
        moved.push(name);
      }
      return { ok: true, moved: moved.length };
    } catch {
      // ── 回滚（review-code R1：这里曾经「搬回失败被吞 + 随后递归删桶」= 静默丢登录态）──
      // 原则：**只有在确认所有条目都搬回根之后**，才允许删掉本次建的空桶目录。
      // 只要有一条搬不回去，它此刻正躺在桶里 —— 那是用户的登录态，宁可留一个「非空桶目录」
      // 让用户/后续版本还能捞回来，也绝不能连目录一起删（Q3「不许静默丢 / 不许删一半」）。
      const residual = [];
      for (const name of moved.reverse()) {
        try {
          fsx.renameSync(nodePath.join(bucketDir, name), nodePath.join(root, name));
        } catch {
          residual.push(name); // 搬不回去：留在桶里，绝不删
        }
      }
      if (residual.length === 0) {
        // 全部归位 → 桶目录此时应为空，可以安全删掉（回到「从未迁移」的状态）
        try { fsx.rmSync(bucketDir, { recursive: true, force: true }); } catch { /* 空目录删不掉也不带半份数据 */ }
      }
      return {
        ok: false,
        error: ERR.legacyMoveFailed,
        // 把「哪些条目没搬回去」如实交出去（IPC 层只用于日志；界面文案仍是逐字那句）
        ...(residual.length ? { residual } : {}),
      };
    }
  }

  /**
   * ensure 一个桶：读索引 → 碰撞判定 → 迁移判定（可能真搬）→ 建目录 → 刷新索引。
   *
   * 这是**唯一**建桶的地方（`el:trial-run` / `el:auth-check` / `el:profile-bucket op:ensure`
   * 都走它），保证「桶状态判断只有一处」（§3.6 的理由）。
   * 调用方**必须**已持有该桶的锁（迁移与索引写不可并发，§3.5）。
   *
   * 出参形状按 §3.4 / §3.9：自动迁移失败回 `ok:true` + `migratedLegacy:false` +
   * `legacyAvailable:true` + 逐字 `message`（**不带错误码**）；只有显式 `migrateLegacy:true`
   * 失败才回 `ok:false, code:'legacy-move-failed'`。
   *
   * @param {{ workDir: string, origin: string, accountAlias?: string, hash: string, migrateLegacy?: boolean }} opts
   */
  function ensureBucket(opts) {
    const workDir = String((opts && opts.workDir) || '');
    const origin = String((opts && opts.origin) || '');
    const accountAlias = aliasOf(opts && opts.accountAlias);
    const hash = String((opts && opts.hash) || '').toLowerCase();
    const migrateLegacy = !!(opts && opts.migrateLegacy);
    const root = profileDirOf(workDir);
    const bucketDir = bucketDirOf(workDir, hash);
    if (!root || !bucketDir) return { ok: false, code: 'internal', error: ERR.internal };

    const readState = readIndex(root);
    // A-09：损坏时先另存，再**从坏文本里打捞**条目 —— 绝不拿空索引覆盖掉别的桶的元数据
    let index = readState.index;
    const corrupt = readState.corrupt;
    const indexBackup = corrupt ? backupCorruptIndex(root) : '';
    if (corrupt) {
      const salvaged = salvageBucketEntries(readState.rawText);
      for (const entry of salvaged) {
        if (!findBucketOf(index, entry.hash)) index = upsertBucketOf(index, entry);
      }
      try {
        console.error('[el-profile] 索引损坏：已另存 ' + (indexBackup || '(备份失败)') + '，打捞回 ' + salvaged.length + ' 条条目（未删除任何桶目录）');
      } catch { /* ignore */ }
    }
    // S-14：疑似 PII 的别名不写明文 —— key 改用摘要（碰撞判定仍确定），accountAlias 置空 + 标记
    const aliasIsPii = looksLikePiiAlias(accountAlias);
    const aliasDigest = aliasIsPii ? crypto.createHash('sha256').update(accountAlias, 'utf8').digest('hex').slice(0, 16) : '';
    const key = aliasIsPii ? `${origin}|${aliasDigest}` : bucketKeyOf(origin, accountAlias);
    const existing = findBucketOf(index, hash);

    // 碰撞（安全红线）：同 hash 不同 key → 拒绝，磁盘上一个字节都不动（§3.2）
    // 兼容历史明文 key：老版本写的是 origin|alias，新版本对 PII 改写 origin|digest
    const keyMatches = existing && (existing.key === key || existing.key === bucketKeyOf(origin, accountAlias));
    if (existing && existing.key && !keyMatches) {
      return { ok: false, code: 'hash-collision', error: ERR.hashCollision };
    }

    const bucketExists = exists(bucketDir);
    const decision = decideLegacyMigration({
      migrateLegacy,
      indexEmpty: index.buckets.length === 0,
      legacyPresent: legacyPresentAt(root),
      bucketExists,
    });
    if (decision.action === 'refuse') return { ok: false, code: decision.code, error: decision.error };

    // 迁移会把桶目录建出来，所以「本次是否新建」必须在迁移**之前**取快照
    const created = !bucketExists;
    let migratedLegacy = false;
    let migratedEntries = 0;
    let notice = '';
    if (decision.action === 'migrate') {
      const mv = migrateLegacyIntoBucket(root, bucketDir);
      if (mv.ok) {
        migratedLegacy = true;
        migratedEntries = Number(mv.moved) || 0;
        notice = MSG.migratedLegacy;
      } else if (migrateLegacy) {
        return { ok: false, code: 'legacy-move-failed', error: ERR.legacyMoveFailed };
      } else {
        // Q3：自动迁移失败**不抛错、不中断**，用新空桶跑，明确告知（§3.9 末段）
        notice = ERR.legacyMoveFailed;
      }
    }

    if (!exists(bucketDir)) {
      try {
        fsx.mkdirSync(bucketDir, { recursive: true });
      } catch {
        return { ok: false, code: 'internal', error: ERR.internal };
      }
    }

    const now = new Date().toISOString();
    const persisted = writeIndexAtomic(root, upsertBucketOf(index, {
      hash,
      key,
      origin,
      accountAlias: aliasIsPii ? '' : accountAlias,
      ...(aliasIsPii ? { accountAliasRedacted: true } : {}),
      createdAt: (existing && existing.createdAt) || now,
      lastUsedAt: now,
      ...(migratedLegacy ? { migratedFrom: 'legacy' } : {}),
    }));
    // R4：写盘失败**必须上报**（原来返回值被吞，ensure 照样回 ok:true）
    if (!persisted) {
      console.error('[el-profile] 索引写盘失败：hash=' + hash + '（桶目录已就绪，但索引没更新，列表里会显示为未知条目）');
      return { ok: false, code: 'index-write-failed', error: ERR.indexWriteFailed };
    }

    const stillLegacy = legacyPresentAt(root);
    return {
      ok: true,
      hash,
      created,
      migratedLegacy,
      legacyAvailable: !migratedLegacy && stillLegacy,
      message: notice || (stillLegacy ? MSG.legacyAvailable : ''),
      indexCorrupt: corrupt === true,
      ...(indexBackup ? { indexBackup } : {}),
      ...(migratedEntries ? { migratedEntries } : {}),
    };
  }

  /**
   * 单桶体积（裁决 Q8）：`number` = 字节数；`null` = **算不出来**（权限不足 / 文件数超上限 /
   * 耗时超预算 / 目录不存在）。**绝不**用 0 冒充「算不出来」—— 界面据此显示「未知」。
   *
   * 三重保险，任一条触发就整体放弃、回 null（不许为了算准把列表拖住）：
   *   ① 单桶文件数 ≤ `SIZE_LIMITS.files`（2000）；
   *   ② 单桶耗时 ≤ `SIZE_LIMITS.ms`（300 ms，时钟可注入以便单测）；
   *   ③ 任一目录不可读（权限）→ 直接放弃。
   * 单条 `statSync` 失败只跳过那一条（一个坏条目不该让整个桶变「未知」）。
   *
   * 结果按 `(hash, lastUsedAt)` 缓存：未变更的桶第二次列表不重复扫盘。
   *
   * @param {string} dir 桶目录
   * @param {string} hash 桶 hash（缓存键的一半）
   * @param {string} lastUsedAt 桶的 lastUsedAt（缓存键的另一半）
   * @returns {number|null}
   */
  function dirSizeBytes(dir, hash, lastUsedAt, maxMs) {
    const cacheKey = String(hash) + '|' + String(lastUsedAt == null ? '' : lastUsedAt);
    if (sizeCache.has(cacheKey)) return sizeCache.get(cacheKey);
    const remember = (value) => {
      if (sizeCache.size >= SIZE_LIMITS.cacheEntries) sizeCache.clear();
      sizeCache.set(cacheKey, value);
      return value;
    };
    if (!dir || !exists(dir)) return remember(null);

    const budgetMs = Number.isFinite(Number(maxMs)) && Number(maxMs) > 0 ? Math.min(SIZE_LIMITS.ms, Number(maxMs)) : SIZE_LIMITS.ms;
    const startedAt = now();
    let total = 0;
    let files = 0;
    let over = false;
    const stack = [dir];
    try {
      while (stack.length && !over) {
        if (now() - startedAt > budgetMs) { over = true; break; }
        const cur = stack.pop();
        let names = [];
        try {
          names = fsx.readdirSync(cur);
        } catch {
          over = true; // 目录不可读（权限不足）→ 算不出来
          break;
        }
        for (const name of names) {
          if (now() - startedAt > budgetMs) { over = true; break; }
          const full = nodePath.join(cur, name);
          let st;
          try {
            st = fsx.statSync(full);
          } catch {
            continue; // 单条失败跳过
          }
          const isDir = st && (typeof st.isDirectory === 'function' ? st.isDirectory() : st.isDirectory === true);
          if (isDir) { stack.push(full); continue; }
          files += 1;
          if (files > SIZE_LIMITS.files) { over = true; break; }
          total += Number(st && st.size) || 0;
        }
      }
    } catch {
      over = true;
    }
    return remember(over ? null : total);
  }

  /**
   * 只读的桶总览（`el:profile-bucket op:'list'`）。
   *
   * `sizeBytes`（Q8）只对**磁盘上还在**的桶算；索引里有但目录已删 → `null`
   * （「算不出来」与「0 字节」必须能分，前端据此显示「未知」）。
   *
   * @param {string} workDir
   */
  function listBuckets(workDir, opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const totalBudget = Number.isFinite(Number(o.budgetMs)) && Number(o.budgetMs) > 0 ? Number(o.budgetMs) : LIST_BUDGET_MS;
    const deadline = now() + totalBudget;
    const root = profileDirOf(workDir);
    const { index, corrupt } = readIndex(root);
    const rows = mergeDiskBuckets(index, listDiskBucketHashes(root));
    let truncated = false;
    const buckets = rows.map((row) => {
      if (!row.exists) return Object.assign({}, row, { sizeBytes: null });
      // R8：整表预算用尽就不再算体积（返回部分结果 + truncated），宁可显示「未知」也不阻塞主进程
      const remaining = deadline - now();
      if (remaining <= 0) {
        truncated = true;
        return Object.assign({}, row, { sizeBytes: null });
      }
      const sizeBytes = dirSizeBytes(bucketDirOf(workDir, row.hash), row.hash, row.lastUsedAt, remaining);
      const after = now();
      if (after > deadline) truncated = true;
      return Object.assign({}, row, { sizeBytes });
    });
    return {
      root,
      indexCorrupt: corrupt,
      legacyPresent: legacyPresentAt(root),
      buckets,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  /**
   * 删桶 / 删整根（§3.8 四条红线全过才删）。
   *
   * ①②③ 在这里判：删除目标**永远由本函数自己算**（`profileDirOf` / `bucketDirOf`）；
   * 整根要求 `basename === PROFILE_DIR_NAME`；单桶要求**恰好一层** + 目录名合形态。
   * ④（调用方传了 `target` 必须过 `isInsideProfile`）在 IPC 层判，因为那属于「入参校验」。
   *
   * @param {{ workDir: string, scope?: 'all'|'bucket', bucket?: { hash?: string, origin?: string, accountAlias?: string } }} opts
   */
  function clearBuckets(opts) {
    const workDir = String((opts && opts.workDir) || '');
    const scope = opts && opts.scope === 'bucket' ? 'bucket' : 'all';
    const root = profileDirOf(workDir);
    if (!root || nodePath.basename(root) !== PROFILE_DIR_NAME) {
      return { ok: false, code: 'outside', error: ERR.profileOutside };
    }
    if (scope === 'bucket') {
      const b = (opts && opts.bucket && typeof opts.bucket === 'object') ? opts.bucket : {};
      let hash = String(b.hash || '').trim().toLowerCase();
      if (!hash) {
        const origin = originOf(String(b.origin || '').trim());
        if (!origin) return { ok: false, code: 'bad-url', error: ERR.badUrl };
        hash = hashOfAlias(origin, b.accountAlias);
      }
      const target = bucketDirOf(workDir, hash);
      if (!target || !isDirectBucketOf(workDir, target)) {
        return { ok: false, code: 'outside', error: ERR.profileOutside };
      }
      // S-13：目标若是符号链接 / junction，直接拒绝（不靠 rmSync 的实现细节）
      if (isReparsePoint(target)) {
        return { ok: false, code: 'symlink', error: ERR.symlinkRefused };
      }
      try {
        const existed = exists(target);
        fsx.rmSync(target, { recursive: true, force: true });
        const { index } = readIndex(root);
        writeIndexAtomic(root, removeBucketOf(index, hash));
        return { ok: true, scope, removedBuckets: existed ? 1 : 0, path: maskPath(workDir, target) };
      } catch (e) {
        return { ok: false, code: 'internal', error: `清理失败：${e && e.message ? e.message : e}` };
      }
    }
    // S-13：整根本身若是链接，同样拒绝（否则会删到链接指向的外部目录）
    if (isReparsePoint(root)) {
      return { ok: false, code: 'symlink', error: ERR.symlinkRefused };
    }
    const removedBuckets = listDiskBucketHashes(root).length;
    try {
      fsx.rmSync(root, { recursive: true, force: true });
      return { ok: true, scope: 'all', removedBuckets, path: maskPath(workDir, root) };
    } catch (e) {
      return { ok: false, code: 'internal', error: `清理失败：${e && e.message ? e.message : e}` };
    }
  }

  /**
   * 诊断探针：看某个目录里**还剩不剩登录态载体**（cookie 库 / Local State）。只读。
   *
   * 用途：E1-08 分母②在本层的**辅助**证据 —— 指纹前后一致 = rename 没重写 cookie 库内容。
   * 契约明文：「只跑 fsLike 桩单测不算通过」，所以这只是辅助，真结论由 QA 五步实跑给。
   *
   * @param {string} dir
   */
  function probeLoginArtifact(dir) {
    const artifacts = [];
    if (!dir || !exists(dir)) return { present: false, artifacts, fingerprint: '' };
    for (const rel of COOKIE_STORE_RELS) {
      const file = nodePath.join(dir, ...rel.split('/'));
      if (!exists(file)) continue;
      try {
        const buf = fsx.readFileSync(file);
        const bytes = buf && typeof buf.length === 'number' ? buf.length : -1;
        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        artifacts.push({ rel, bytes, sha256 });
      } catch {
        artifacts.push({ rel, bytes: -1, sha256: '' });
      }
    }
    const fingerprint = crypto
      .createHash('sha256')
      .update(artifacts.map((a) => `${a.rel}:${a.sha256}:${a.bytes}`).sort().join('|'), 'utf8')
      .digest('hex');
    return { present: artifacts.length > 0, artifacts, fingerprint };
  }

  return {
    // 生产接口（§2.2 写死的五个）
    listBuckets,
    ensureBucket,
    clearBuckets,
    readIndex,
    writeIndexAtomic,
    // 辅助（IPC 层与单测都要）
    dirSizeBytes,
    salvageBucketEntries,
    listDiskBucketHashes,
    legacyPresentAt,
    migrateLegacyIntoBucket,
    probeLoginArtifact,
    // 注入了 hashOf 的那一版（IPC 层用这个，保证与索引同源）
    bucketHashOf: hashOfAlias,
    bucketKeyOf,
    bucketDirOf,
    isDirectBucketOf,
  };
}

/** 生产单例（真 fs + 默认 sha256；`ipc-element.js` 只 require 这一份） */
const profileStore = createProfileStore();

module.exports = {
  // 纯函数区
  ALIAS_MAX_LEN,
  BUCKET_PREFIX,
  BUCKET_HASH_LEN,
  BUCKET_DIR_RE,
  BUCKET_INDEX_NAME,
  BUCKET_INDEX_TMP,
  BUCKET_INDEX_VERSION,
  BUCKET_INDEX_KEYS,
  BUCKET_CORRUPT_PREFIX,
  LIST_BUDGET_MS,
  LEGACY_ANCHOR,
  COOKIE_STORE_RELS,
  SIZE_LIMITS,
  originOf,
  aliasOf,
  bucketKeyOf,
  bucketHashOf,
  bucketDirNameOf,
  bucketDirOf,
  isBucketDirName,
  isDirectBucketOf,
  emptyBucketIndex,
  parseBucketIndex,
  serializeBucketIndex,
  mergeDiskBuckets,
  findBucketOf,
  upsertBucketOf,
  removeBucketOf,
  decideLegacyMigration,
  // 工厂 + 生产单例
  createProfileStore,
  profileStore,
};
