/** 声明文件：electron/perf-runner.js（纯 Node，压力测试运行内核：一次运行的完整生命周期） */

import type { detectJava, detectJmeter, JavaProbe } from './perf-env';
import type { CompareSnapshot } from './perf-compare';

export interface PerfRunOptions {
  jmxPath: string;
  outDir: string;
  mode?: 'log' | 'report';
  jmeterPath?: string;
  javaHome?: string;
  threads?: number;
  loops?: number;
  rampUpSec?: number;
  extraArgs?: string[];
  libRel?: string;
  /** 保存结果开关（M4-A）：缺省取 settings.jmeterSaveResult（再缺省 true）；false → 结束后删 result.jtl 与 report/、artifacts.jtl/report='' */
  saveResult?: boolean;
  /** 保存日志开关（M4-A）：缺省取 settings.jmeterSaveLog（再缺省 true）；false → 不写 jmeter.log，结束后删 jmeter.log 与 jmeter-engine.log、artifacts.log/engineLog='' */
  saveLog?: boolean;
  /** 试跑（M4-A）：强制 threads=1 / loops=1 / mode=log / saveResult=false / saveLog=false；临时目录运行，不占序号、不建 run 目录、不写 run.json；onDone 带 trial:true 与 firstFailure */
  trial?: boolean;
  settings?: Record<string, any>;
}

export interface PerfRunHooks {
  onLine?: (stream: 'out' | 'err' | 'cmd' | 'warn', line: string) => void;
  onDone?: (done: PerfDone) => void;
  onProgress?: (p: { phase: 'parse' | 'write'; lines?: number; bytes?: number; percent?: number }) => void;
}

export interface PerfRunStarted {
  runId: string;
  seq: number;
  runDir: string;
  runJsonPath: string;
  jtlPath: string;
  reportDir: string;
  args: string[];
  /** M4-A：试跑为 true（此时 seq:0、runDir:''、runJsonPath:''；jtlPath 指向临时目录里的 result.jtl，结束即删） */
  trial: boolean;
}

export interface PerfRunStatus {
  runId: string;
  seq: number;
  runDir: string;
  jtlPath: string;
  reportDir: string;
  startedAt: string;
  /** M4-A：试跑中为 true */
  trial: boolean;
}

export interface PerfDone {
  runId: string;
  code: number | null;
  ok: boolean;
  /** jtl 口径 12 字段（parseJtl）或控制台 summary + fromConsole:true；无则 null */
  stats: any | null;
  statsFrom: 'jtl' | 'console' | '';
  jtlPath: string;
  reportDir: string;
  logPath: string;
  seq: number;
  runDir: string;
  runJsonPath: string;
  status: 'success' | 'failed' | 'aborted' | 'interrupted' | 'invalid';
  saved: boolean;
  /** M2 起：终态且有基线时为 compareRuns 快照（同时写入 run.json.compare）；无基线/比对失败为 null */
  compare?: CompareSnapshot | null;
  metricsSource?: string;
  /** M3 起：jtl 超闸门（bytes/rows）时为 {reason}，其余为 null（来自 metrics.omitted） */
  omitted?: { reason: 'bytes' | 'rows' | 'unparsable' } | null;
  /** M4-A：试跑 done（seq:0、runDir:''、runJsonPath:''、saved:false、compare:null；失败时临时目录保留并 warn） */
  trial?: true;
  /** M3 起：jtl 解析成功时的首个失败样本 {label, code}（R-20 试跑用；无失败/未解析为 null） */
  firstFailure?: { label: string; code: string } | null;
}

export interface PerfRunnerDeps {
  loadSettings?: () => Record<string, any>;
  appVersion?: string;
  /** M2：对比阈值从 <dataDir>/perf-compare.json 读取（缺失/损坏回落默认）；不传用默认阈值 */
  dataDir?: string;
  now?: () => Date;
  rand?: () => string;
  /** 单测注入：缺省用 perf-env 的真实 detectJava / detectJmeter */
  env?: { detectJava: typeof detectJava; detectJmeter: typeof detectJmeter };
  /** 单测注入：缺省 child_process.spawn（用于模拟 spawn 抛错 / code=null 等分支） */
  spawn?: (...args: any[]) => any;
  /** 可选：日志 sink 字节上限（缺省 MAX_LOG_FILE_BYTES=100MB；单测注入小值以覆盖截断行） */
  logMaxBytes?: number;
  /** 可选：jtl 聚合闸门覆盖（缺省 MAX_JTL_BYTES=256MB / MAX_JTL_ROWS=2000000；单测注入小值） */
  jtlMaxBytes?: number;
  jtlMaxRows?: number;
}

export interface PerfRunner {
  run(opts: PerfRunOptions, hooks?: PerfRunHooks): Promise<PerfRunStarted>;
  stop(): { ok: boolean; error?: string };
  status(): PerfRunStatus | null;
}

export function createPerfRunner(deps?: PerfRunnerDeps): PerfRunner;

export interface LoadParams {
  threadsDefault: number | null;
  loopsDefault: number | null;
  rampUpSec: number | null;
  durationSec: number | null;
  syncTimer: boolean;
  syncGroupSize: number | null;
  supportsThreads: boolean;
  supportsLoops: boolean;
  hasSetUp: boolean;
  hasTearDown: boolean;
}

/** 从 .jmx 文本抽负载参数（与 src/utils/perf/jmxScene.ts extractJmxScene 同源规则）；不做业务校验 */
export function readLoadParams(jmxText: string): LoadParams;

export interface InspectScriptResult {
  supportsThreads: boolean;
  supportsLoops: boolean;
  ok: boolean;
  error: string;
  datasets: Array<{ file: string; absolute: string; relative: boolean; exists: boolean }>;
  datasetWarning: string;
}

/** 读 .jmx（前 4MB）判断 -J 覆盖是否生效 + 数据文件检查（从 ipc-jmeter 迁入，字段不变） */
export function inspectScript(jmxPath: string): InspectScriptResult;

export interface PreflightItem {
  level: 'error' | 'warn' | 'ok';
  code: string;
  message: string;
  fix?: string;
}

export interface PreflightResult {
  ok: boolean;
  items: PreflightItem[];
}

export interface PreflightIo {
  fs?: any;
  env?: Record<string, string | undefined>;
  loadSettings?: () => any;
  scanJavaHomes?: string[];
  jmeterScanRoots?: string[];
  /** 注入探测（与 PerfRunnerDeps.env 同口径；run() 内部传入自身 deps 的探测函数；缺省 perf-env 真实探测） */
  detectJava?: any;
  detectJmeter?: any;
}

/**
 * 预检（一次列全）：jmeter / java / jmx / datasets / outDir / override / sync-timer；ok = 无 error 项。
 * jmeterPath 缺省时走 detectJmeter 兜底；items 每项 {level, code, message, fix?}。
 */
export function preflight(opts: PerfRunOptions, io?: PreflightIo): Promise<PreflightResult>;

/** 供 reconcileRunning 注入的默认探活：process.kill(pid, 0)，EPERM 视为存活；pid<=0 判死 */
export function isAlivePid(pid: number): boolean;
