/**
 * 声明文件：让主进程 / 渲染层单测可以用正常具名 `import` 引用
 * `electron/el-profile-store.js`（登录态 profile 的桶键纯函数区 + 磁盘编排层，
 * 契约 v2 §2.2 / §2.3-2a/2b，裁决 M2 / Q8）。
 *
 * 该模块**不加载 Electron**、`fsLike` / `hashOf` / `now` 都可注入，所以能被 vitest 直接 require。
 *
 * ⚠️ 本声明的唯一真源是 `electron/el-profile-store.js` 的 `module.exports` 与
 * `createProfileStore()` 的返回对象；改 .js 的导出必须同步这里（两处一起改，否则类型面撒谎）。
 */

/** 桶索引里的一条（`__buckets.json` 的 `buckets[]`，契约 §3.3） */
export interface BucketIndexEntry {
  /** sha256(`origin|账号别名`) 的前 16 个小写 hex */
  hash: string;
  /** 索引明文：`origin|账号别名`（用于碰撞判定，不是给界面显示的） */
  key: string;
  origin: string;
  accountAlias: string;
  createdAt: string;
  lastUsedAt: string;
  /** 从 legacy 旧单 profile 迁移来的标记 */
  migratedFrom?: string;
  /** S-14：别名疑似 PII，已不存明文（`accountAlias` 为空串） */
  accountAliasRedacted?: boolean;
}

/** 索引整体（v1 形状） */
export interface BucketIndex {
  v: number;
  buckets: BucketIndexEntry[];
}

/**
 * `listBuckets()` 的一行：索引条目 + 磁盘对账结果 + 体积。
 *
 * `exists: false` = 索引里有、磁盘上没有（用户手删了目录）；
 * `orphan: true` = 磁盘上有、索引里没有（索引损坏或被人改过）——**绝不自动删**。
 */
export interface BucketListRow {
  hash: string;
  origin: string;
  accountAlias: string;
  createdAt: string;
  lastUsedAt: string;
  migratedFrom?: string;
  orphan?: boolean;
  exists: boolean;
  /** S-14：别名疑似 PII，索引里没有明文 */
  accountAliasRedacted?: boolean;
  /**
   * 桶体积（字节；裁决 Q8）。
   *
   * `null` = **算不出来**（权限不足 / 文件数 > `SIZE_LIMITS.files` / 单桶耗时 > `SIZE_LIMITS.ms` /
   * 目录已不存在），**不是 0**：界面必须显示「未知」，不许渲染成「0 B」。
   */
  sizeBytes: number | null;
}

/** `ensureBucket()` 成功：注意「自动迁移失败」也是成功（Q3：不抛错、不中断业务） */
export interface EnsureBucketOk {
  ok: true;
  hash: string;
  /** 本次是否新建了桶目录（迁移建出的也算 true；同 key 第二次必为 false） */
  created: boolean;
  migratedLegacy: boolean;
  /** 旧登录态目录还在 → 界面必须提示「如需沿用，请勾选『迁移旧登录态』」 */
  legacyAvailable: boolean;
  /** 提示文案的**唯一载体**（M14）：`MSG.migratedLegacy` / `MSG.legacyAvailable` / `ERR.legacyMoveFailed` */
  message: string;
  /** 索引当时是损坏状态（已按磁盘反推，未删任何文件） */
  indexCorrupt: boolean;
  /** A-09：索引损坏时把原文件另存的文件名（`__buckets.corrupt-<ts>.json`） */
  indexBackup?: string;
  /** S-04：本次迁移搬了多少个顶层条目（审计用；未迁移则没有该字段） */
  migratedEntries?: number;
}

/** `ensureBucket()`：`hash-collision` / `legacy-*` / `index-write-failed` 等走失败分支 */
export type EnsureBucketResult = EnsureBucketOk | { ok: false; code: string; error: string };

/** `clearBuckets()` 成功（`path` 已脱敏成 `<工作目录>/.pm-profile[/p-<16hex>]`） */
export interface ClearBucketsOk {
  ok: true;
  scope: 'all' | 'bucket';
  removedBuckets: number;
  path: string;
}

/** `clearBuckets()`：越界 / 桶键算不出 → 拒绝且不删任何东西 */
export type ClearBucketsResult = ClearBucketsOk | { ok: false; code: string; error: string };

/** 登录态载体探针（只读；E1-08 的**辅助**证据，真结论要真实 Chrome 实跑） */
export interface LoginArtifactProbe {
  present: boolean;
  artifacts: Array<{ rel: string; bytes: number; sha256: string }>;
  fingerprint: string;
}

/** `decideLegacyMigration()` 的三种判定 */
export type LegacyMigrationDecision =
  | { action: 'migrate'; auto: boolean }
  | { action: 'none' }
  | { action: 'refuse'; code: string; error: string };

/**
 * 可注入的最小 fs 面（`fsLike`）——只声明这个模块真正用到的成员，
 * 不写 `any`：桩替换时漏实现一个方法，类型检查就会报出来。
 */
export interface ProfileStoreFsLike {
  existsSync(p: string): boolean;
  readFileSync(p: string, encoding?: string): Uint8Array | string;
  writeFileSync(p: string, data: string, encoding?: string): void;
  mkdirSync(p: string, opts?: { recursive?: boolean }): void;
  readdirSync(p: string): string[];
  renameSync(from: string, to: string): void;
  rmSync(p: string, opts?: { recursive?: boolean; force?: boolean }): void;
  statSync(p: string): { size?: number; isDirectory?: (() => boolean) | boolean };
}

/** `createProfileStore()` 的注入面（三个都可缺省） */
export interface ProfileStoreDeps {
  /** 替换真 fs（E1-11 的 EPERM 桩 / E1-05 的调用序列桩） */
  fsLike?: ProfileStoreFsLike;
  /** 替换哈希（E1-12 的碰撞桩：固定返回值让两个 key 撞同一 hash） */
  hashOf?: (key: string) => string;
  /** 替换时钟（Q8 的 300ms 预算要能确定性单测，不许真等） */
  now?: () => number;
}

/** `createProfileStore()` 返回的 store（生产单例 `profileStore` 同型） */
export interface ProfileStoreApi {
  /** 只读总览（`el:profile-bucket op:'list'`：不改索引、不建目录、不删东西） */
  /**
   * 只读总览。**R8**：`budgetMs` 是整表体积预算（缺省 `LIST_BUDGET_MS`），超预算时
   * 剩余桶的 `sizeBytes` 回 `null` 并置 `truncated: true`，绝不把主进程卡住。
   */
  listBuckets(workDir: string, opts?: { budgetMs?: number }): {
    root: string;
    indexCorrupt: boolean;
    legacyPresent: boolean;
    buckets: BucketListRow[];
    truncated?: boolean;
  };
  /** 唯一的建桶入口（ensure / 迁移 / 碰撞判定 / 索引刷新都在这）；调用方必须已持桶锁 */
  ensureBucket(opts: { workDir: string; origin: string; accountAlias?: string; hash: string; migrateLegacy?: boolean }): EnsureBucketResult;
  /** 删桶 / 删整根（§3.8 红线 ①②③ 在这里判）；调用方必须已持根锁 */
  clearBuckets(opts: { workDir: string; scope?: 'all' | 'bucket'; bucket?: { hash?: string; origin?: string; accountAlias?: string } }): ClearBucketsResult;
  /** 读索引（损坏时 `corrupt: true` + 空索引，调用方按磁盘反推） */
  readIndex(root: string): { index: BucketIndex; corrupt: boolean; missing: boolean };
  /** 原子写索引：写 `.tmp` 再 rename 覆盖（不许直写正式文件） */
  writeIndexAtomic(root: string, index: BucketIndex): boolean;
  /** 单桶体积（Q8）：超上限 / 不可读 / 不存在 → `null`（不是 0） */
  /** R8：`maxMs` 可传「本桶剩余预算」（不传用 `SIZE_LIMITS.ms`） */
  dirSizeBytes(dir: string, hash: string, lastUsedAt: string, maxMs?: number): number | null;
  /** 磁盘上现有的桶 hash 列表（`p-<16hex>` 目录名反推） */
  listDiskBucketHashes(root: string): string[];
  /** legacy 旧单 profile 是否还在（`<root>/Default` 是目录） */
  legacyPresentAt(root: string): boolean;
  /** 把旧单 profile 搬进目标桶（逐顶层条目 rename；失败整体回滚，不抛） */
  /**
   * 把旧单 profile 搬进目标桶（逐顶层条目 rename）。
   *
   * 失败即回滚；**R1（review-code high）**：只要有一条搬不回根，它就留在桶里且
   * **绝不删桶目录**（宁可留一个非空桶让用户捞回来），失败形态会带 `residual` 说明是哪几条。
   */
  migrateLegacyIntoBucket(root: string, bucketDir: string):
    | { ok: true; moved: number }
    | { ok: false; error: string; residual?: string[] };
  /** A-09：从损坏的索引文本里打捞还能认出的条目（保住 key/origin/alias） */
  salvageBucketEntries(text: string): Partial<BucketIndexEntry>[];
  /** 登录态载体探针（只读） */
  probeLoginArtifact(dir: string): LoginArtifactProbe;
  /** 进货 hashOf 的那一版（IPC 层用它，保证与索引同源） */
  bucketHashOf(origin: string, alias?: unknown): string;
  bucketKeyOf(origin: string, alias?: unknown): string;
  bucketDirOf(workDir: string, hash: string): string;
  isDirectBucketOf(workDir: string, target: string): boolean;
}

export declare const ALIAS_MAX_LEN: number;
export declare const BUCKET_PREFIX: string;
export declare const BUCKET_HASH_LEN: number;
export declare const BUCKET_DIR_RE: RegExp;
export declare const BUCKET_INDEX_NAME: string;
export declare const BUCKET_INDEX_TMP: string;
export declare const BUCKET_INDEX_VERSION: number;
/** 索引条目允许出现的键（§3.10-2 判据：多一个键就不通过） */
export declare const BUCKET_INDEX_KEYS: readonly string[];
export declare const LEGACY_ANCHOR: string;
/** Chrome 放 cookie 的相对路径清单（探针用；只读） */
export declare const COOKIE_STORE_RELS: readonly string[];
/** 桶体积统计上限（Q8）：单桶文件数 / 单桶毫秒数 / 缓存条数 */
export declare const SIZE_LIMITS: { files: number; ms: number; cacheEntries: number };
/** A-09：索引损坏时另存的前缀（`__buckets.corrupt-<ts>.json`） */
export declare const BUCKET_CORRUPT_PREFIX: string;
/** R8：`listBuckets` 的整表体积预算（毫秒） */
export declare const LIST_BUDGET_MS: number;

/** 站点 origin（非 http(s) / 解析不出 → 空串） */
export declare function originOf(url: unknown): string;
/** 账号别名归一（只折叠空白，不做大小写归一） */
export declare function aliasOf(alias: unknown): string;
/** 桶键 `` `${origin}|${alias}` ``（origin 先过 originOf 归一） */
export declare function bucketKeyOf(origin: string, alias?: unknown): string;
/** 桶 hash（默认 sha256 前 16 小写 hex；`hashOf` 可注入造碰撞） */
export declare function bucketHashOf(origin: string, alias?: unknown, hashOf?: (key: string) => string): string;
/** 桶目录名 `p-<16hex>`（非法 hash → 空串） */
export declare function bucketDirNameOf(hash: unknown): string;
/** 桶目录 `<工作目录>/.pm-profile/p-<16hex>`（非法入参 → 空串） */
export declare function bucketDirOf(workDir: string, hash: unknown): string;
export declare function isBucketDirName(name: unknown): boolean;
/** 清理红线③：目标必须是 root 的**直接子目录**且名字合形态（恰好一层） */
export declare function isDirectBucketOf(workDir: string, target: string): boolean;
export declare function emptyBucketIndex(): BucketIndex;
export declare function parseBucketIndex(text: string | null | undefined): { ok: boolean; index: BucketIndex; corrupt: boolean; missing: boolean };
export declare function serializeBucketIndex(index: BucketIndex | unknown): string;
export declare function mergeDiskBuckets(index: BucketIndex | unknown, diskHashes: string[]): BucketListRow[];
export declare function findBucketOf(index: BucketIndex | unknown, hash: string): BucketIndexEntry | null;
export declare function upsertBucketOf(index: BucketIndex | unknown, entry: Partial<BucketIndexEntry>): BucketIndex;
export declare function removeBucketOf(index: BucketIndex | unknown, hash: string): BucketIndex;
export declare function decideLegacyMigration(input: {
  migrateLegacy?: boolean;
  indexEmpty?: boolean;
  legacyPresent?: boolean;
  bucketExists?: boolean;
}): LegacyMigrationDecision;

/** 造一个 store（fsLike / hashOf / now 都可注入；不加载 Electron） */
export declare function createProfileStore(deps?: ProfileStoreDeps): ProfileStoreApi;

/** 生产单例（真 fs + 默认 sha256 前 16 hex + 真时钟） */
export declare const profileStore: ProfileStoreApi;
