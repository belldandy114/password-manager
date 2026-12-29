/** 声明文件：electron/perf-compare.js（M2-A 运行对比纯函数：判定口径 / 基线选择 / 对比渲染 / 阈值读取） */

export const COMPARE_RULE_VERSION: number;

export interface CompareThresholds {
  /** 噪声带（%）：|Δ%| ≤ noiseBandPct 判 flat（默认 5） */
  noiseBandPct: number;
  /** 本次/基线样本下限（默认 30） */
  minSamples: number;
  /** 错误率绝对上限（%，默认 1）：超过时综合结论不能是提升 */
  maxErrorPct: number;
  /** 样本量差异警告阈值（%，默认 20；严格大于才 warn） */
  sampleGapPct: number;
  /** 错误率百分点带（pp，默认 1）：errorPct 用百分点判 flat/worse/better */
  errorPpBand: number;
}

export const DEFAULT_THRESHOLDS: Readonly<CompareThresholds>;

/** 逐指标固定顺序（11 项） */
export const METRIC_ORDER: ReadonlyArray<
  'tps' | 'samples' | 'spanMs' | 'avg' | 'p50' | 'p90' | 'p95' | 'p99' | 'max' | 'errors' | 'errorPct'
>;

/** 指标方向：tps/samples/spanMs = higher；其余 = lower */
export const METRIC_DIRECTIONS: Readonly<Record<string, 'higher' | 'lower'>>;

export type CompareReasonCode =
  | 'no-baseline' | 'script-changed' | 'params-changed' | 'override-ineffective'
  | 'invalid-run' | 'metrics-missing' | 'metrics-source';

export type CompareWarningCode = 'env-changed' | 'sample-gap';

export type CompareVerdict =
  | 'improved' | 'degraded' | 'flat' | 'mixed' | 'not-comparable' | 'invalid' | 'no-baseline';

export type MetricVerdict = 'better' | 'worse' | 'flat' | 'na';

export interface CompareReason {
  code: CompareReasonCode;
  fields?: string[];
}

export interface CompareWarning {
  code: CompareWarningCode;
  detail?: string;
}

export interface CompareDelta {
  metric: string;
  baseline: number | null;
  current: number | null;
  deltaPct: number | null;
  /** 仅 errorPct：百分点差 = round2(current - baseline) */
  deltaPp?: number | null;
  verdict: MetricVerdict;
}

export interface ParamsDiffEntry {
  field: string;
  baseline: unknown;
  current: unknown;
}

export interface CompareSnapshot {
  ruleVersion: number;
  computedAt: string;
  thresholds: CompareThresholds;
  baselineRunId: string | null;
  baselineSeq: number | null;
  baselineLocked: boolean;
  baselineFallback: boolean;
  comparable: boolean;
  reasons: CompareReason[];
  warnings: CompareWarning[];
  verdict: CompareVerdict;
  verdictLabel: string;
  verdictReason: string;
  deltas: CompareDelta[];
  /** 仅当 reasons 含 params-changed 时出现 */
  paramsDiff?: ParamsDiffEntry[];
}

export interface CompareOptions {
  thresholds?: Partial<CompareThresholds>;
  baselineLocked?: boolean;
  baselineFallback?: boolean;
  /** 纯函数不取时钟：由调用方注入（缺省取 current.endedAt || ''） */
  computedAt?: string;
}

/** 读 <dataDir>/perf-compare.json；缺失/损坏回落默认，clamp 到合理范围，不抛 */
export function loadCompareThresholds(dataDir: string): { thresholds: CompareThresholds; source: 'default' | 'file' };

/** 对比两次运行（纯函数，同输入同输出） */
export function compareRuns(current: any, baseline: any | null, opts?: CompareOptions): CompareSnapshot;

/**
 * 基线选择（D10）：锁定基线优先且不回退（locked:true）；否则从 seq < current 的最近终态候选开始，
 * 不可比就继续向更早的找第一个可比的（fallback:true，skipped 列出被跳过的候选及原因）；
 * 都不可比时保留上一跑（fallback:false）；无候选 → baseline:null。
 */
export function pickBaseline(
  current: any,
  candidates: any[],
  opts?: { lockedRunId?: string | null; thresholds?: Partial<CompareThresholds>; computedAt?: string },
): {
  baseline: any | null;
  fallback: boolean;
  locked: boolean;
  skipped: Array<{ runId: string; code: CompareReasonCode }>;
};

/** compare.md 正文（顶部脚本/序号/时间/线程参数/可比性 warn；表格 指标|基线|本次|Δ|判定；综合结论一行） */
export function renderCompareMarkdown(current: any, baseline: any | null, snapshot: CompareSnapshot): string;
/** summary.md 正文（元信息 + 指标表 + byLabel 表；metrics 缺失/omitted 给出可读说明） */
export function renderSummaryMarkdown(record: any): string;
/** metrics.csv：UTF-8 BOM + 列头「指标名,本次,基线,Δ%」+ 每指标一行 4 列（裁定 U-01） */
export function buildMetricsCsv(record: any, snapshot: CompareSnapshot | null): string;
