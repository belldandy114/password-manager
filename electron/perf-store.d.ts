/** 声明文件：electron/perf-store.js（纯 Node，运行记录存储 / 序号分配 / 运行记录查询） */

export const SCHEMA: number;
export const SEQ_MAX_RETRY: number;
export const RUN_STATUSES: string[];

export function pad3(n: number): string;
export function safeBase(jmxPath: string): string;
export function pathHash(jmxPath: string): string;
export function scriptKeyOf(jmxPath: string): string;
export function scriptRootOf(outRoot: string, scriptKey: string): string;

/** index.json（每脚本一份）：缓存 + 锁定偏好，事实来源是 run.json 与目录名 */
export interface IndexDoc {
  schema: number;
  scriptKey: string;
  lastSeq: number;
  updatedAt: string;
  lockedBaselineRunId: string | null;
  lockedBaselineSeq: number | null;
  lockedBaselineLockedAt: string | null;
}

/** 读 index.json：缺失 / 损坏 / 字段非法一律回落默认（lastSeq 0、锁定 null），不抛 */
export function readIndex(scriptRoot: string): IndexDoc;
/** 合并写 index.json：读盘上现有 → 合并 patch（undefined 不覆盖）→ lastSeq 取 max → 原子写；写失败抛出 */
export function writeIndex(scriptRoot: string, patch: Partial<IndexDoc>): IndexDoc;
export function maxExistingSeq(scriptRoot: string): number;
export function allocateSeq(outRoot: string, scriptKey: string): { seq: number; dir: string; scriptRoot: string };
export function runLayout(outRoot: string, scriptKey: string, seq: number): {
  dir: string; runJson: string; jtl: string; log: string; engineLog: string; reportDir: string;
};

/** run.json 里的 error 对象（字符串入参由 buildRunRecord 归一成 { stage:'run', code:'', message }） */
export interface RunError {
  stage: string;
  code: string;
  message: string;
}

export interface RunArtifacts {
  dir: string;
  jtl: string;
  log: string;
  engineLog: string;
  report: string;
  summary: string;
  compareMd: string;
  metricsCsv: string;
}

export interface RunParamsInput {
  threads?: number; loops?: number; rampUpSec?: number | null; durationSec?: number | null;
  syncTimer?: boolean; mode?: 'log' | 'report'; jmeterVersion?: string; javaMajor?: number;
  threadsEffective?: boolean; loopsEffective?: boolean; extraArgsHash?: string;
}

export interface RunParams {
  threads: number; loops: number; rampUpSec: number | null; durationSec: number | null;
  syncTimer: boolean; mode: 'log' | 'report'; jmeterVersion: string; javaMajor: number;
  threadsEffective: boolean; loopsEffective: boolean; extraArgsHash: string;
}

export interface RunScript {
  key: string; name: string; path: string; libRel: string; hash: string;
}

export interface RunMetrics {
  samples?: number | null; errors?: number | null; errorPct?: number | null;
  avg?: number | null; min?: number | null; max?: number | null;
  p50?: number | null; p90?: number | null; p95?: number | null; p99?: number | null;
  spanMs?: number | null; tps?: number | null;
  byLabel?: unknown[]; truncated?: boolean; omitted?: boolean; omittedReason?: string;
  [key: string]: unknown;
}

export interface RunSecurity {
  engineLogRedacted: boolean;
}

/** run.json schema v1（字段见 docs/契约-压力测试改造-v2.md §2.1） */
export interface RunRecord {
  schema: number;
  runId: string;
  seq: number;
  script: RunScript;
  params: RunParams;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  status: string;
  exitCode: number | null;
  saved: boolean;
  artifacts: RunArtifacts;
  metrics: RunMetrics | null;
  metricsSource: string;
  compare: unknown | null;
  appVersion: string;
  error: RunError | null;
  ownerPid: number;
  migratedFrom: string;
  security: RunSecurity;
  [key: string]: any;
}

/** 旧 JmeterHistoryRecord 形状（与 src/types.ts 同名接口字段一致） */
export interface HistoryRecord {
  id: string;
  at: string;
  jmx: string;
  jmxName: string;
  mode: string;
  threads: number;
  loops: number;
  ok: boolean;
  code: number | null;
  samples: number;
  errors: number;
  errorPct: number;
  avg: number;
  max: number;
  tps: number;
  jtlPath: string;
  reportDir: string;
  logPath: string;
}

export function writeRunJson(runDir: string, record: unknown): string;
export function readRunJson(runDir: string): RunRecord | null;

export function buildRunRecord(opts: {
  runId?: string; seq?: number; jmxPath?: string; scriptKey?: string; name?: string; scriptHash?: string;
  libRel?: string;
  params?: RunParamsInput; startedAt?: string; endedAt?: string | null; durationMs?: number | null;
  status?: 'running' | 'success' | 'failed' | 'aborted' | 'interrupted' | 'invalid';
  exitCode?: number | null; saved?: boolean; artifacts?: Partial<RunArtifacts>; metrics?: unknown; metricsSource?: string;
  compare?: unknown; appVersion?: string; error?: string | RunError | null;
  ownerPid?: number; migratedFrom?: string; security?: Partial<RunSecurity>;
}): RunRecord;

/** 新 runId（UTC）：r-<YYYYMMDD>-<HHmmss>-<4hex>；rand 注入做单测 */
export function newRunId(now?: Date, rand?: () => string): string;
/** ^r-\d{8}-\d{6}-[0-9a-f]{4}$ 或 ^r-legacy-.+$ */
export function isValidRunId(s: unknown): boolean;
/** 文件内容 sha256（分块读，失败 '' 不抛） */
export function sha256File(filePath: string): string;

/** 扫 scriptRoot 下纯数字目录（数值升序）逐个 readRunJson；跳过损坏 / 无 run.json / schema>1；seq 以目录名为准；不读 jtl */
export function listRunRecords(outRoot: string, scriptKey: string): RunRecord[];
/** 读 → 浅合并顶层（artifacts/metrics/compare 整体替换）→ 原子写；run.json 不存在返回 null */
export function updateRunJson(runDir: string, patch: Record<string, unknown>): RunRecord | null;
/** runId=null 解除锁定；否则写 lockedBaselineRunId/Seq/LockedAt（合并写）；seq 缺省时按 runId 在 run 目录反查 */
export function lockBaseline(scriptRoot: string, runId: string | null, seq?: number | null): IndexDoc;
/** run.json → 旧 JmeterHistoryRecord 形状（18 字段；metrics 缺失归 0） */
export function toHistoryRecord(rec: RunRecord): HistoryRecord;
/**
 * 对账：status==='running' 且（ownerPid<=0 或 !isAlive(ownerPid)）且 runId!==exceptRunId →
 * status:'interrupted' + error{stage:'reconcile',code:'PROCESS_GONE',message:'上次运行未正常结束（进程已退出）'} + endedAt=now；
 * 返回被改的 runId 列表。isAlive 缺省 process.kill(pid, 0)（EPERM 视为存活）。
 */
export function reconcileRunning(
  outRoot: string,
  scriptKey: string,
  isAlive?: (pid: number) => boolean,
  exceptRunId?: string,
): string[];
/** 遍历 outRoot 下每个脚本目录的数字子目录，按 runId 定位运行记录；runId 非法直接 null */
export function findRunById(outRoot: string, runId: string): { runDir: string; record: RunRecord } | null;

/** 旧 jmeter-history.json 里的记录（JmeterHistoryRecord 形状；只读用，字段可缺） */
export interface LegacyHistoryRecord {
  id?: string;
  at?: string;
  jmx?: string;
  jmxName?: string;
  mode?: string;
  threads?: number;
  loops?: number;
  ok?: boolean;
  code?: number | null;
  samples?: number;
  errors?: number;
  errorPct?: number;
  avg?: number;
  max?: number;
  tps?: number;
  jtlPath?: string;
  reportDir?: string;
  logPath?: string;
  [key: string]: any;
}

export interface LegacyMigrationReport {
  at: string;
  backupPath: string;
  created: Array<{ runDir: string; runId: string; seq: number }>;
  skipped: Array<{ id: string; reason: string }>;
  /** 迁移前各 <scriptRoot>/index.json 原文（回滚用；迁移前不存在的不记） */
  indexBackup: Record<string, string>;
  outRoots: string[];
}

export interface MigrateLegacyResult {
  /** 本次新迁移写入的记录数（部分失败重试时已迁记录不重复计） */
  migrated: number;
  skipped: Array<{ id: string; reason: string }>;
  /** 迁移报告路径（<dataDir>/jmeter-history.migrated.json）；无历史/损坏时 '' */
  reportPath: string;
  /** 旧历史备份路径（<dataDir>/jmeter-history.json.bak） */
  backupPath: string;
}

/**
 * 旧 jmeter-history.json → 终态 run.json（契约 §4.3 / M2-C）。同步、不抛（失败记 skipped / 返回 0 迁移）。
 * - 旧记录每脚本按 at 升序 allocateSeq 占序号（裁定 A：迁移后新运行从 k+1 起）；
 * - 缺 jmx → skipped no-script；缺 outRoot（三路径与 settingsOutDir 皆空）→ skipped no-outdir；
 * - 幂等：report 与 .bak 都在时二次调用 no-op；部分失败后重试按 runId 去重续迁并保留首次 indexBackup；
 * - 全部成功后才把 jmeter-history.json 改名为 .bak，并写迁移报告（created/skipped/indexBackup/outRoots）。
 */
export function migrateLegacyHistory(input: {
  dataDir: string;
  settingsOutDir?: string;
  records?: LegacyHistoryRecord[];
  now?: Date;
}): MigrateLegacyResult;

/* ---- M4-B：删除 / 制品清理 / prune（AC-48） ---- */

export interface DeleteRunResult {
  deleted: boolean;
  /** 删掉的制品项（白名单内实际存在的名字：result.jtl / jmeter.log / jmeter-engine.log / report / summary.md / compare.md / metrics.csv）；不存在时 [] */
  artifactsRemoved: string[];
}

/**
 * 删除某次运行的整目录（§3.2 perf:run-delete / §6.4 M4-B）。
 * - outRoot 非空绝对路径、scriptKey 匹配 SCRIPT_KEY_RE、seq 为 ≥1 整数，目标必须在 outRoot/scriptKey 下，否则 throw（err.code='E_USAGE'）；
 * - 目录不存在 → { deleted:false, artifactsRemoved:[] }（幂等）；
 * - 目录存在但 run.json 缺失/损坏/schema!==1 → throw E_USAGE 且不删；
 * - 不动 index.json（lastSeq 不回退，序号不回收）。fs.rmSync(dir,{recursive:true,force:true})。
 */
export function deleteRun(outRoot: string, scriptKey: string, seq: number): DeleteRunResult;

/**
 * 清空某次运行的制品（§6.4 M4-B / AC-48）：只删 runDir 内白名单制品 → artifacts 8 键全 ''、saved:false；
 * 保留 metrics / status / compare / error 等其它字段与 run.json。幂等；目录/记录无效或 schema>1 → null（不删任何东西）。
 * 不跟随 artifacts 记录里的外部路径。
 */
export function clearRunArtifacts(runDir: string): RunRecord | null;

export interface PruneRunsOptions {
  /** 每脚本保留最近 N 次制品（按 seq 降序）；默认 20，clamp 1..1000；非数字按 20 */
  keep?: number;
  /** 可选 ≥1（天）：再保护「距 endedAt/startedAt 不足 days 天」的运行；非法（<1 / 非数字）→ throw E_USAGE；null/undefined 视为未给 */
  days?: number;
  /** true：不删文件、不改 run.json，只报告将清项与预计 freedBytes（默认 false） */
  dryRun?: boolean;
}

export interface PruneRunsResult {
  /** 本次清掉制品的运行（seq 升序；dryRun 时为将清项）；已无制品的旧运行不列入（幂等：重复调用 []） */
  deleted: Array<{ seq: number; freedBytes: number }>;
  /** 本次未被清理的有效运行记录数 = 有效记录总数 − deleted.length */
  kept: number;
  dryRun: boolean;
}

/**
 * 制品清理（§6.4 M4-B / §3.2 perf:prune / AC-48）：保留全部 run.json；超出最近 keep 个（且满足 days 过滤）的旧运行清制品
 * （只留 run.json、artifacts 全空、saved:false、metrics/status 保留）。幂等；不改 index.json；不写审计（IPC 层写）。
 * 非法 scriptKey / 相对 outRoot / days 非法 → throw E_USAGE；无该脚本目录 → { deleted:[], kept:0, dryRun }。
 */
export function pruneRuns(outRoot: string, scriptKey: string, opts?: PruneRunsOptions): PruneRunsResult;
