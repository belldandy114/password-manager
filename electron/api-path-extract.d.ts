/**
 * 接口覆盖取数（借鉴清单 A5）。纯函数：本模块不 require fs / electron。
 *
 * 只出**事实**（代码里出现过哪些接口路径），不出结论（hit / 严重度）——
 * 结论归 `scan-rules.js`，两者不要混。
 */

/** 抽不到路径时的固定原因（调用方按枚举分支，别自己拼字符串） */
export type ExtractReason = 'no-path' | 'ext' | 'too-large' | 'bad-text';

/** 五类取数规则 id（与上游 test-tool 的 `cov-*` 口径一致） */
export type ExtractRuleId = 'spring' | 'restassured' | 'python' | 'doturl' | 'literal';

export interface ExtractedPath {
  /** 规范化后的接口路径：已削协议+域名、去查询串、去掉动态拼接的后半截 */
  path: string;
  /** 命中行号（1 起） */
  line: number;
  rule: ExtractRuleId;
  /** 是否来自动态拼接（`"/api/user/" + id` / `"/api/user/${id}"`） */
  dynamic: boolean;
}

export interface ExtractResult {
  paths: ExtractedPath[];
  /** 只有 `paths` 为空时才给 */
  reason?: ExtractReason;
}

export interface SummarizeInput {
  /** 相对路径（POSIX 分隔符），用来判扩展名与回填来源 */
  rel: string;
  /** 文件内容；`size` 超上限时可不传 */
  text?: string;
  /** 文件字节数（超 `maxBytes` 记 `too-large`，不读内容） */
  size?: number;
}

export interface SummarizedPath {
  path: string;
  /** 出现次数（同一文件内同路径只算一次/次，跨文件累加） */
  hits: number;
  /** 来源文件（去重，最多若干个） */
  files: string[];
}

export interface SummarizeResult {
  paths: SummarizedPath[];
  skipped: Array<{ file: string; reason: ExtractReason }>;
  /** 真正抽到过路径的文件数 */
  files: number;
}

export const REASONS: {
  NO_PATH: 'no-path';
  EXT: 'ext';
  TOO_LARGE: 'too-large';
  BAD_TEXT: 'bad-text';
};
/** 参与取数的扩展名（只认源码，`.md` / `.json` 不取） */
export const SRC_EXTS: RegExp;
export const MAX_PATHS_PER_FILE: number;
export const MIN_PATH_LEN: number;
export const EXTRACTORS: Array<{ id: ExtractRuleId; re: RegExp }>;

/** 抹注释（注释部分替换成等长空格，保证行号不歪；字符串里的 `//` 不截断） */
export function blankComments(text: string, hashComment?: boolean): string;
/** 规范化一条抽到的路径；`path` 为空串表示这条不可用 */
export function normalizePath(raw: string): { path: string; dynamic: boolean };
/** 抽一个文件里的接口路径（不读盘） */
export function extractApiPaths(text: string, relPath?: string): ExtractResult;
/** 汇总多文件：按 path 去重计数，并给出 skipped 清单 */
export function summarizeApiPaths(files: SummarizeInput[], opts?: { maxBytes?: number }): SummarizeResult;
