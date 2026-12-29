/**
 * 界面侧日志环形缓冲（纯函数，与 electron/perf-stream.js 的 createRingBuffer 同口径）。
 *
 * 为什么渲染层也要一份：M3 起 jmeter:output 是批次信封，PerfTest 逐行 append 时只保留最近 4000 行，
 * 被挤掉的行数要累计成 omitted 显示「已省略 N 行」。渲染层不能 require electron/*.js，
 * 所以这份同名纯函数放这里（口径与主进程 MAX_LOG_LINES=4000 一致，单测对拍）。
 */

export const MAX_LOG_LINES = 4000;

export interface LogRingBuffer {
  /** 追加一行；超过上限挤掉最旧一行并让 omitted 计数 +1 */
  push(line: string): void;
  /** 返回当前内容的副本（按从旧到新的顺序），不暴露内部数组 */
  lines(): string[];
  /** 累计被挤出的行数 */
  omitted(): number;
  /** 清空内容与 omitted 计数（新一次运行开始时调用） */
  clear(): void;
}

export function createRingBuffer(max: number = MAX_LOG_LINES): LogRingBuffer {
  const cap = typeof max === 'number' && Number.isFinite(max) && max >= 1 ? Math.floor(max) : MAX_LOG_LINES;
  const slot: string[] = new Array(cap);
  let head = 0;
  let size = 0;
  let dropped = 0;
  return {
    push(line: string) {
      const s = String(line == null ? '' : line);
      if (size < cap) {
        slot[(head + size) % cap] = s;
        size += 1;
      } else {
        slot[head] = s;
        head = (head + 1) % cap;
        dropped += 1;
      }
    },
    lines(): string[] {
      const out: string[] = [];
      for (let i = 0; i < size; i++) out.push(slot[(head + i) % cap]);
      return out;
    },
    omitted(): number {
      return dropped;
    },
    clear(): void {
      head = 0;
      size = 0;
      dropped = 0;
    },
  };
}
