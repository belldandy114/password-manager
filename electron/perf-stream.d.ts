/** 声明文件：electron/perf-stream.js（M3-A 流式 I/O 原语 + jtl 聚合；纯 Node，不依赖 electron / perf-* 模块） */

export const MAX_LOG_LINES: number;
export const MAX_IPC_BATCH: number;
export const IPC_BATCH_MS: number;
export const MAX_LINE_BYTES: number;
export const MAX_LOG_FILE_BYTES: number;
export const MAX_JTL_BYTES: number;
export const MAX_JTL_ROWS: number;
export const TRUNC_SUFFIX: string;
export const MAX_LABEL_TRACK: number;

/** 按 0x0a 切字节行；单行 > 8192 字节保留前 8192（UTF-8 字符边界）+ TRUNC_SUFFIX，剩余字节丢弃到下一个换行 */
export function createLineSplitter(
  decode?: (bytes: Uint8Array) => string,
): {
  push(chunk: Buffer | Uint8Array | string): string[];
  end(): string[];
};

/** 按行 append 写日志；到 maxBytes 写一行截断提示后停止追加；写失败不抛（不阻断压测） */
export function createLogSink(
  filePath: string,
  opts?: { maxBytes?: number; redact?: (s: string) => string },
): {
  write(line: string): void;
  end(): Promise<void>;
  bytesWritten(): number;
  truncated(): boolean;
};

export interface LogEntry {
  stream: 'out' | 'err' | 'cmd' | 'warn';
  line: string;
}

export interface LogBatch {
  lines: LogEntry[];
  omitted: number;
}

export interface LogBatcher {
  push(e: LogEntry): void;
  /** 同步吐出剩余（onDone 之前必须先 flush） */
  flush(): void;
  /** 取消计时器并丢弃缓冲 */
  stop(): void;
}

/**
 * 日志批量节流：每 batchMs(150ms) 或累计达 maxLines(200) 触发 emit（全局限速 ≤1 批/batchMs）；
 * 同一窗口超过 maxLines 的行丢弃并累加到 omitted；flush 同步吐出剩余。
 */
export function createLogBatcher(opts: {
  emit: (batch: LogBatch) => void;
  batchMs?: number;
  maxLines?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}): LogBatcher;

/** 环形缓冲（默认 4000 行）；omitted 累计被挤出的行数；lines() 返回副本；clear 重置 */
export function createRingBuffer(max?: number): {
  push(line: string): void;
  lines(): string[];
  omitted(): number;
  clear(): void;
};

/** 逐行喂 parseSummary，记住最近一次非空结果 */
export function createSummaryCollector(): {
  push(line: string): any | null;
  latest(): any | null;
};

export interface JtlAggregateOk {
  ok: true;
  rows: number;
  stats: any;
  metrics: any;
  firstFailure: { label: string; code: string } | null;
  labelsCapped: boolean;
}

export interface JtlAggregateOmitted {
  ok: false;
  omitted: { reason: 'bytes' | 'rows' | 'unparsable' };
  message: string;
}

export type JtlAggregateResult = JtlAggregateOk | JtlAggregateOmitted;

export interface JtlAggregateOptions {
  /** 默认 MAX_JTL_BYTES(256MB)；文件 stat.size > maxBytes → omitted bytes */
  maxBytes?: number;
  /** 默认 MAX_JTL_ROWS(2,000,000)；有效样本行 > maxRows → omitted rows */
  maxRows?: number;
  /** false 时跳过 pass 2 / byLabel（byLabel=[]、truncated=false） */
  labels?: boolean;
  /** 每 100ms 节流一次（now 可注入做确定性单测） */
  onProgress?: (p: { lines: number; bytes: number }) => void;
  /** 仅 aggregateJtlFile：中止检查；中止返回 omitted unparsable（message='解析已取消'） */
  signal?: AbortSignal;
  /** 仅测试注入 */
  now?: () => number;
}

/**
 * 流式聚合 .jtl 文件：stat 大小闸门 → readline 单遍累加（durations Float64Array / tsMin·tsMax / errorCodeCounts /
 * label 计数 ≤1000 / firstFailure / rows 闸门）→ pass 2 只为 top ≤100 label 再读一遍算 p90/errorPct。
 * labelsCapped===false 时 stats 与 parseJtl、metrics 与 computeMetrics 逐字段相等；
 * labelsCapped===true 时 byLabel 候选集是「前 1000 个被见到的 label + (其他)」，truncated=true/truncatedReason='labels'。
 */
export function aggregateJtlFile(filePath: string, opts?: JtlAggregateOptions): Promise<JtlAggregateResult>;

/** 同口径内存版（小文件 / 单测） */
export function aggregateJtlText(text: string, opts?: JtlAggregateOptions): JtlAggregateResult;
