/**
 * 日志错误抽取（2026-12-30）：从 JMeter 实时输出里抓出真正的错误行，
 * 让运行页面不必在一屏滚动日志里自己找异常。
 *
 * 口径（宁可少报，不制造噪音）：
 *   1. stderr 流优先全收（Java/JMeter 进程把异常打到 stderr）；
 *   2. stdout 只认明确错误形态：ERROR / FATAL / Exception / ... failed / HTTP 4xx·5xx /
 *      Non-HTTP response code: 4xx·5xx / Connection refused / Timed out；
 *   3. 命令回显行（stream==='cmd'）与纯进度行不算错误；
 *   4. 去重、保序、最多 20 条，绝不改原行文本。
 */

export interface JmeterLogLineLike {
  stream?: string;
  line: string;
}

export interface LogErrorItem {
  line: string;
  stream: string;
}

const ERROR_PATTERN = /\b(?:ERROR|FATAL|SEVERE|Exception|AssertionError|OutOfMemoryError)\b|(?:\bfailed\b|\berror\b)\s*[:=]|HTTP\s+[45]\d{2}\b|Non-HTTP response code:\s*[45]\d{2}|Connection refused|Timed out|拒绝连接|连接超时/i;

/** 抽取错误行：去重保序，最多 20 条 */
export function extractLogErrors(lines: readonly JmeterLogLineLike[], limit = 20): LogErrorItem[] {
  const out: LogErrorItem[] = [];
  const seen = new Set<string>();
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 20;
  for (const item of lines) {
    if (!item || typeof item.line !== 'string') continue;
    const line = item.line.trim();
    if (!line || item.stream === 'cmd') continue;
    const isErrStream = item.stream === 'err';
    if (!isErrStream && !ERROR_PATTERN.test(line)) continue;
    const key = line;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ line, stream: item.stream || 'out' });
    if (out.length >= cap) break;
  }
  return out;
}
