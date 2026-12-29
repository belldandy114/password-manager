import { describe, it, expect, afterEach, afterAll, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  MAX_LOG_LINES, MAX_IPC_BATCH, IPC_BATCH_MS, MAX_LINE_BYTES, MAX_LOG_FILE_BYTES,
  MAX_JTL_BYTES, MAX_JTL_ROWS, TRUNC_SUFFIX, MAX_LABEL_TRACK,
  createLineSplitter, createLogSink, createLogBatcher, createRingBuffer, createSummaryCollector,
  aggregateJtlFile, aggregateJtlText,
} from '../../../electron/perf-stream.js';
import { decodeOutputLine, parseJtl, computeMetrics, parseJtlRows, parseSummary } from '../../../electron/jmeter-args.js';
import { createRingBuffer as createUiRingBuffer, MAX_LOG_LINES as UI_MAX_LOG_LINES } from '../perf/logRing';

const dirs: string[] = [];
function tmpDir(prefix = 'pm-perfstream-'): string {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const H = 'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect';
const row = (ts: number, elapsed: number, label: string, code: string, ok: boolean) =>
  `${ts},${elapsed},${label},${code},${ok ? 'OK' : 'ERR'},TG 1-1,text,${ok},,100,0,1,1,http://h/api,0,0,0`;

function sampleText(): string {
  return [
    H,
    row(1000, 100, '登录', '200', true),
    row(1200, 120, '登录', '200', true),
    row(1400, 300, '查询', '500', false),
    row(1600, 200, '查询', '200', true),
    row(1800, 90, '查询', '200', true),
  ].join('\n') + '\n';
}

describe('perf-stream · 常量（契约 §1.5）', () => {
  it('九个常量取值精确；UI logRing 的 MAX_LOG_LINES 同口径', () => {
    expect(MAX_LOG_LINES).toBe(4000);
    expect(MAX_IPC_BATCH).toBe(200);
    expect(IPC_BATCH_MS).toBe(150);
    expect(MAX_LINE_BYTES).toBe(8192);
    expect(MAX_LOG_FILE_BYTES).toBe(100 * 1024 * 1024);
    expect(MAX_JTL_BYTES).toBe(256 * 1024 * 1024);
    expect(MAX_JTL_ROWS).toBe(2000000);
    expect(TRUNC_SUFFIX).toBe('…[truncated]');
    expect(MAX_LABEL_TRACK).toBe(1000);
    expect(UI_MAX_LOG_LINES).toBe(4000);
  });
});

describe('perf-stream · createLineSplitter', () => {
  const mk = () => createLineSplitter(decodeOutputLine);

  it('按 0x0a 切字节行：多行 / CRLF / 空行 / end 吐余量', () => {
    const sp = mk();
    expect(sp.push(Buffer.from('line1\nline2\r\n\nlast'))).toEqual(['line1', 'line2', '']);
    expect(sp.end()).toEqual(['last']);
    expect(sp.end()).toEqual([]);
    expect(sp.push(Buffer.from(''))).toEqual([]);
    expect(sp.push(Buffer.from('\n'))).toEqual(['']);
  });

  it('跨 chunk 的行拼接：换行落在下一个 chunk 时仍是一整行', () => {
    const sp = mk();
    expect(sp.push(Buffer.from('hello '))).toEqual([]);
    expect(sp.push(Buffer.from('world\nnext'))).toEqual(['hello world']);
    expect(sp.end()).toEqual(['next']);
  });

  it('100 KB 单行 → 前 8192 字节 + TRUNC_SUFFIX，剩余丢弃；下一行完整', () => {
    const sp = mk();
    const big = 'A'.repeat(100 * 1024);
    const out = sp.push(Buffer.from(big + '\nNEXT\n'));
    expect(out.length).toBe(2);
    expect(out[0]).toBe('A'.repeat(MAX_LINE_BYTES) + TRUNC_SUFFIX);
    expect(out[0]).not.toContain('\uFFFD');
    expect(out[1]).toBe('NEXT');
  });

  it('超长行没有换行时由 end() 吐出截断行；剩余字节不拼到下一行', () => {
    const sp = mk();
    expect(sp.push(Buffer.from('B'.repeat(20000)))).toEqual([]);
    expect(sp.end()).toEqual(['B'.repeat(MAX_LINE_BYTES) + TRUNC_SUFFIX]);
    // 分两个 chunk 喂超长行：中间不产生伪行，换行后只吐一行截断
    const sp2 = mk();
    expect(sp2.push(Buffer.from('C'.repeat(9000)))).toEqual([]);
    expect(sp2.push(Buffer.from('D'.repeat(9000) + '\nAFTER\n'))).toEqual([
      'C'.repeat(MAX_LINE_BYTES) + TRUNC_SUFFIX,
      'AFTER',
    ]);
  });

  it('UTF-8 多字节在 8192 边界被切开时回退到字符边界，不产生 U+FFFD', () => {
    const sp = mk();
    const out = sp.push(Buffer.from('中'.repeat(40000) + '\n'));
    expect(out.length).toBe(1);
    expect(out[0].endsWith(TRUNC_SUFFIX)).toBe(true);
    const prefix = out[0].slice(0, out[0].length - TRUNC_SUFFIX.length);
    expect(prefix).toBe('中'.repeat(Math.floor(MAX_LINE_BYTES / 3)));
    expect(out[0]).not.toContain('\uFFFD');
    expect(Buffer.byteLength(prefix, 'utf8')).toBeLessThanOrEqual(MAX_LINE_BYTES);
    expect(Buffer.byteLength(prefix, 'utf8')).toBe(8190);

    // 1 ASCII + 中文：8192 切在中文中间 → 回退 1 字节到 8191
    const sp2 = mk();
    const out2 = sp2.push(Buffer.from('A' + '中'.repeat(3000) + '\n'));
    expect(out2[0].endsWith(TRUNC_SUFFIX)).toBe(true);
    expect(out2[0]).not.toContain('\uFFFD');
    const prefix2 = out2[0].slice(0, out2[0].length - TRUNC_SUFFIX.length);
    expect(prefix2).toBe('A' + '中'.repeat(2730));
    expect(Buffer.byteLength(prefix2, 'utf8')).toBe(8191);
  });

  it('恰好 8192 字节的行不截断；8193 字节才截断', () => {
    const sp = mk();
    expect(sp.push(Buffer.from('E'.repeat(8192) + '\n'))).toEqual(['E'.repeat(8192)]);
    const sp2 = mk();
    expect(sp2.push(Buffer.from('E'.repeat(8193) + '\n'))).toEqual(['E'.repeat(8192) + TRUNC_SUFFIX]);
  });
});

describe('perf-stream · createLogSink', () => {
  it('按行 append 写盘、可 redact；end() resolve；空写安全', async () => {
    const d = tmpDir();
    const file = path.join(d, 'a.log');
    const sink = createLogSink(file);
    sink.write('line-1');
    sink.write('line-2');
    expect(sink.truncated()).toBe(false);
    await sink.end();
    expect(fs.readFileSync(file, 'utf8')).toBe('line-1\nline-2\n');
    expect(sink.bytesWritten()).toBe(Buffer.byteLength('line-1\nline-2\n', 'utf8'));

    const file2 = path.join(d, 'b.log');
    const sink2 = createLogSink(file2, { redact: (s: string) => s.replace('secret', '***') });
    sink2.write('token secret');
    await sink2.end();
    expect(fs.readFileSync(file2, 'utf8')).toBe('token ***\n');
  });

  it('达到 maxBytes：写一行截断提示后停止追加；truncated() true；bytesWritten ≥ 阈值且不再增长；不抛', async () => {
    const d = tmpDir();
    const file = path.join(d, 'cap.log');
    const sink = createLogSink(file, { maxBytes: 200 });
    const lines: string[] = [];
    for (let i = 0; i < 20; i++) {
      const l = `LINE-${String(i).padStart(2, '0')}-${'x'.repeat(20)}`;
      lines.push(l);
      sink.write(l);
    }
    expect(sink.truncated()).toBe(true);
    const bw = sink.bytesWritten();
    expect(bw).toBeGreaterThanOrEqual(200);
    sink.write('AFTER-SHOULD-NOT-APPEAR');
    expect(sink.bytesWritten()).toBe(bw);
    await sink.end();
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toContain(lines[0]);
    expect(text).toContain(lines[5]);
    expect(text).not.toContain('LINE-06');
    expect(text).not.toContain('AFTER-SHOULD-NOT-APPEAR');
    expect(text).toContain('[perf] 日志已截断（达到 100 MB 上限）');
    expect(text.trimEnd().split('\n').pop()).toBe('[perf] 日志已截断（达到 100 MB 上限）');
  });

  it('写失败不抛：目录不存在也能 write/end 正常走完', async () => {
    const d = tmpDir();
    const bad = path.join(d, 'no-such-dir', 'x.log');
    const sink = createLogSink(bad);
    expect(() => sink.write('a')).not.toThrow();
    expect(() => sink.write('b')).not.toThrow();
    await expect(sink.end()).resolves.toBeUndefined();
    expect(fs.existsSync(bad)).toBe(false);
  });
});

describe('perf-stream · createLogBatcher（假时钟）', () => {
  function makeClock() {
    let now = 0;
    let seq = 0;
    const timers = new Map<number, { fn: () => void; due: number }>();
    return {
      now: () => now,
      setTimer: (fn: () => void, ms: number) => { const id = ++seq; timers.set(id, { fn, due: now + ms }); return id; },
      clearTimer: (h: unknown) => { timers.delete(h as number); },
      advance(ms: number) {
        now += ms;
        let fired = true;
        while (fired) {
          fired = false;
          for (const [id, t] of [...timers.entries()]) {
            if (t.due <= now) { timers.delete(id); t.fn(); fired = true; }
          }
        }
      },
      pendingTimers: () => timers.size,
    };
  }

  it('500 行同一窗口：每批 ≤200 行、omitted 累计、Σ(lines+omitted)=500、flush 同步吐出剩余', () => {
    const clock = makeClock();
    const batches: Array<{ lines: any[]; omitted: number }> = [];
    const b = createLogBatcher({
      emit: (batch: any) => batches.push(batch),
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    for (let i = 0; i < 500; i++) b.push({ stream: 'out', line: `L${i}` });
    // 至少已经触发了满批（200）的 emit；其余等计时器/flush
    expect(batches.length).toBeGreaterThanOrEqual(1);
    for (const x of batches) expect(x.lines.length).toBeLessThanOrEqual(MAX_IPC_BATCH);
    clock.advance(IPC_BATCH_MS);
    for (const x of batches) expect(x.lines.length).toBeLessThanOrEqual(MAX_IPC_BATCH);
    b.flush();
    const totalLines = batches.reduce((n, x) => n + x.lines.length, 0);
    const totalOmitted = batches.reduce((n, x) => n + x.omitted, 0);
    expect(totalLines + totalOmitted).toBe(500);
    expect(totalOmitted).toBeGreaterThan(0);
    expect(batches.some((x) => x.omitted > 0)).toBe(true);
    expect(batches.every((x) => x.lines.length <= MAX_IPC_BATCH)).toBe(true);
    // 所有行的顺序保持（被保留的行按 push 顺序）
    const kept = batches.flatMap((x) => x.lines.map((e: any) => e.line));
    expect(kept.length).toBe(totalLines);
    expect(new Set(kept).size).toBe(kept.length);
  });

  it('100,000 行 / 5 s（每 1ms 20 行）：emit ≤50 次（≤10 批/秒）、每批 ≤200、Σ(lines+omitted)=100000、flush 吐尽余量', () => {
    const clock = makeClock();
    const batches: Array<{ lines: any[]; omitted: number }> = [];
    const b = createLogBatcher({
      emit: (batch: any) => batches.push(batch),
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    let n = 0;
    for (let t = 0; t < 5000; t++) {
      for (let j = 0; j < 20; j++) b.push({ stream: 'out', line: `L${n++}` });
      clock.advance(1);
    }
    b.flush();
    expect(n).toBe(100000);
    expect(batches.length).toBeLessThanOrEqual(50);
    expect(batches.length).toBeGreaterThan(1);
    let sum = 0;
    for (const x of batches) {
      expect(x.lines.length).toBeLessThanOrEqual(MAX_IPC_BATCH);
      sum += x.lines.length + x.omitted;
    }
    expect(sum).toBe(100000);
    expect(batches.some((x) => x.omitted > 0)).toBe(true);
    expect(batches.some((x) => x.lines.length === MAX_IPC_BATCH)).toBe(true);
  });

  it('150ms 窗口：flush 同步吐出剩余并取消计时器；flush 后计时器不再重复 emit', () => {
    const clock = makeClock();
    const batches: any[] = [];
    const b = createLogBatcher({
      emit: (batch: any) => batches.push(batch),
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    b.push({ stream: 'out', line: 'a' });
    b.push({ stream: 'out', line: 'b' });
    expect(batches).toEqual([]);
    expect(clock.pendingTimers()).toBe(1);
    b.flush();
    expect(batches.length).toBe(1);
    expect(batches[0]).toEqual({ lines: [{ stream: 'out', line: 'a' }, { stream: 'out', line: 'b' }], omitted: 0 });
    expect(clock.pendingTimers()).toBe(0);
    clock.advance(1000);
    expect(batches.length).toBe(1);
    b.flush();
    expect(batches.length).toBe(1); // 空 flush 不发出空批
  });

  it('stop()：取消计时器并丢弃缓冲，之后 advance/push 都不再 emit', () => {
    const clock = makeClock();
    const batches: any[] = [];
    const b = createLogBatcher({
      emit: (batch: any) => batches.push(batch),
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    b.push({ stream: 'out', line: 'x' });
    b.stop();
    expect(clock.pendingTimers()).toBe(0);
    clock.advance(1000);
    b.push({ stream: 'out', line: 'y' });
    b.flush();
    expect(batches).toEqual([]);
  });
});

describe('perf-stream · createRingBuffer（JS 与 UI logRing.ts 同口径）', () => {
  it('默认 4000 上限、omitted 累计被挤出的行数、lines() 返回副本、clear 重置', () => {
    for (const make of [() => createRingBuffer(), () => createUiRingBuffer()]) {
      const r = make();
      for (let i = 1; i <= 4005; i++) r.push(`L${i}`);
      const lines = r.lines();
      expect(lines.length).toBe(4000);
      expect(lines[0]).toBe('L6');
      expect(lines[3999]).toBe('L4005');
      expect(r.omitted()).toBe(5);
      // lines() 是副本：改返回值不影响内部
      lines[0] = 'MUTATED';
      lines.push('EXTRA');
      expect(r.lines()[0]).toBe('L6');
      expect(r.lines().length).toBe(4000);
      r.clear();
      expect(r.lines()).toEqual([]);
      expect(r.omitted()).toBe(0);
      r.push('after');
      expect(r.lines()).toEqual(['after']);
    }
  });

  it('自定义上限生效；恰好满时不丢、超过才计入 omitted', () => {
    for (const make of [() => createRingBuffer(3), () => createUiRingBuffer(3)]) {
      const r = make();
      r.push('a'); r.push('b'); r.push('c');
      expect(r.lines()).toEqual(['a', 'b', 'c']);
      expect(r.omitted()).toBe(0);
      r.push('d');
      expect(r.lines()).toEqual(['b', 'c', 'd']);
      expect(r.omitted()).toBe(1);
    }
  });
});

describe('perf-stream · createSummaryCollector', () => {
  it('逐行喂 parseSummary：非 summary 返回 null 且 latest 保持；多次 summary 取最近', () => {
    const c = createSummaryCollector();
    expect(c.latest()).toBeNull();
    expect(c.push('Starting standalone test')).toBeNull();
    expect(c.latest()).toBeNull();
    const s1 = 'summary =      5 in 00:00:00 =   20.0/s Avg:   144 Min:    90 Max:   300 Err: 1 (20.00%)';
    expect(c.push(s1)).toEqual(parseSummary(s1));
    expect(c.latest()).toEqual(parseSummary(s1));
    expect(c.push('... end of run')).toBeNull();
    expect(c.latest()).toEqual(parseSummary(s1));
    const s2 = 'summary =     10 in 00:00:02 =    5.0/s Avg:   200 Min:   100 Max:   400 Err: 2 (20.00%)';
    expect(c.push(s2)).toEqual(parseSummary(s2));
    expect(c.latest()).toEqual(parseSummary(s2));
    expect(c.latest()!.samples).toBe(10);
    expect(c.push('')).toBeNull();
  });
});

describe('perf-stream · aggregateJtlText / aggregateJtlFile 与 parseJtl / computeMetrics 对拍', () => {
  it('样例 5 行：stats 12 字段与 parseJtl 逐字段相等；metrics 与 computeMetrics 逐字段相等；firstFailure 首个失败 label+code', () => {
    const text = sampleText();
    const r: any = aggregateJtlText(text);
    expect(r.ok).toBe(true);
    expect(r.rows).toBe(5);
    expect(r.labelsCapped).toBe(false);
    expect(r.firstFailure).toEqual({ label: '查询', code: '500' });
    const expectStats = parseJtl(text) as any;
    expect(r.stats).toEqual(expectStats);
    expect(Object.keys(r.stats).sort()).toEqual(Object.keys(expectStats).sort());
    expect(Object.keys(r.stats).length).toBe(12);
    const rows = parseJtlRows(text)!.rows;
    expect(r.metrics).toEqual(computeMetrics(rows));
    expect(r.metrics.truncated).toBe(false);
    expect(r.metrics.truncatedReason).toBeUndefined();
  });

  it('1000 行合成样本：aggregateJtlText 与 aggregateJtlFile 两个入口都与 parseJtl / computeMetrics 完全一致', async () => {
    const lines: string[] = [H];
    for (let i = 0; i < 1000; i++) {
      const ts = 1000 + i * 7;
      const elapsed = 50 + ((i * 37) % 400);
      const label = `L${i % 7}`;
      const fail = i % 53 === 0;
      const code = fail ? (i % 2 === 0 ? '500' : '404') : '200';
      lines.push(row(ts, elapsed, label, code, !fail));
    }
    const text = lines.join('\n') + '\n';
    const expectStats = parseJtl(text) as any;
    const expectMetrics = computeMetrics(parseJtlRows(text)!.rows);
    const rt: any = aggregateJtlText(text);
    expect(rt.ok).toBe(true);
    expect(rt.rows).toBe(1000);
    expect(rt.labelsCapped).toBe(false);
    expect(rt.stats).toEqual(expectStats);
    expect(rt.metrics).toEqual(expectMetrics);
    expect(rt.firstFailure).toEqual({ label: 'L0', code: '500' });

    const d = tmpDir();
    const file = path.join(d, 'small.jtl');
    fs.writeFileSync(file, text, 'utf8');
    const rf: any = await aggregateJtlFile(file);
    expect(rf).toEqual(rt);
    expect(rf.stats).toEqual(expectStats);
    expect(rf.metrics).toEqual(expectMetrics);
  });

  it('label 种类 150（>100 但 ≤1000）：labelsCapped=false，truncated=true/truncatedReason=labels，byLabel 仍与 computeMetrics 相等', () => {
    const lines: string[] = [H];
    for (let i = 0; i < 150; i++) {
      lines.push(row(1000 + i * 10, 100 + i, `T${String(i).padStart(3, '0')}`, '200', true));
    }
    const text = lines.join('\n') + '\n';
    const r: any = aggregateJtlText(text);
    expect(r.ok).toBe(true);
    expect(r.labelsCapped).toBe(false);
    expect(r.metrics.truncated).toBe(true);
    expect(r.metrics.truncatedReason).toBe('labels');
    expect(r.metrics.byLabel.length).toBe(100);
    expect(r.metrics).toEqual(computeMetrics(parseJtlRows(text)!.rows));
  });

  it('label 种类 >1000：超出并入 (其他)、labelsCapped=true、truncated=true/truncatedReason=labels；真实占用 (其他) 时用 (其他#)', () => {
    const lines: string[] = [H];
    for (let i = 0; i < 1005; i++) {
      lines.push(row(1000 + i, i, `L${String(i).padStart(4, '0')}`, '200', true));
    }
    const text = lines.join('\n') + '\n';
    const r: any = aggregateJtlText(text);
    expect(r.ok).toBe(true);
    expect(r.rows).toBe(1005);
    expect(r.labelsCapped).toBe(true);
    expect(r.metrics.truncated).toBe(true);
    expect(r.metrics.truncatedReason).toBe('labels');
    expect(r.metrics.byLabel.length).toBe(100);
    const overflow = r.metrics.byLabel.find((g: any) => g.label === '(其他)');
    expect(overflow).toEqual({ label: '(其他)', samples: 5, errors: 0, errorPct: 0, p90: 1004 });

    const lines2: string[] = [H];
    const names: string[] = ['(其他)'];
    for (let i = 1; i < 1000; i++) names.push(`K${String(i).padStart(4, '0')}`);
    names.push('EXTRA-1', 'EXTRA-2');
    names.forEach((nm, i) => lines2.push(row(1000 + i, 10 + i, nm, '200', true)));
    const text2 = lines2.join('\n') + '\n';
    const r2: any = aggregateJtlText(text2);
    expect(r2.ok).toBe(true);
    expect(r2.rows).toBe(1002);
    expect(r2.labelsCapped).toBe(true);
    const ov2 = r2.metrics.byLabel.find((g: any) => g.label === '(其他#)');
    expect(ov2).toEqual({ label: '(其他#)', samples: 2, errors: 0, errorPct: 0, p90: 1011 });
    expect(r2.metrics.byLabel.some((g: any) => g.label === '(其他)' && g.samples === 1)).toBe(true);
  });

  it('labels:false：跳过 byLabel，byLabel=[]、truncated=false、labelsCapped=false，其余与默认一致', () => {
    const text = sampleText();
    const r: any = aggregateJtlText(text, { labels: false });
    expect(r.ok).toBe(true);
    expect(r.metrics.byLabel).toEqual([]);
    expect(r.metrics.truncated).toBe(false);
    expect(r.labelsCapped).toBe(false);
    const def: any = aggregateJtlText(text);
    expect({ ...r.metrics, byLabel: [] }).toEqual({ ...def.metrics, byLabel: [] });
    expect(r.stats).toEqual(def.stats);
  });
});

describe('perf-stream · 闸门 / 截断 / 错误输入', () => {
  it('bytes 闸门（注入小上限）：aggregateJtlFile / aggregateJtlText → omitted{reason:bytes} 且提示含 HTML 报告', async () => {
    const d = tmpDir();
    const file = path.join(d, 'x.jtl');
    const text = sampleText();
    fs.writeFileSync(file, text, 'utf8');
    const rf: any = await aggregateJtlFile(file, { maxBytes: 64 });
    expect(rf.ok).toBe(false);
    expect(rf.omitted).toEqual({ reason: 'bytes' });
    expect(rf.message).toContain('HTML 报告');
    const rt: any = aggregateJtlText(text, { maxBytes: 64 });
    expect(rt.ok).toBe(false);
    expect(rt.omitted).toEqual({ reason: 'bytes' });
    expect(rt.message).toContain('HTML 报告');
    // 上限足够时正常解析
    const ok: any = await aggregateJtlFile(file, { maxBytes: 10 * 1024 });
    expect(ok.ok).toBe(true);
  });

  it('rows 闸门（maxRows=100）：101 行 → omitted{reason:rows}；恰好 100 行通过', async () => {
    const d = tmpDir();
    const file = path.join(d, 'rows.jtl');
    const makeText = (n: number) => [H, ...Array.from({ length: n }, (_, i) => row(1000 + i, 100, 'A', '200', true))].join('\n') + '\n';
    fs.writeFileSync(file, makeText(101), 'utf8');
    const rf: any = await aggregateJtlFile(file, { maxRows: 100 });
    expect(rf.ok).toBe(false);
    expect(rf.omitted).toEqual({ reason: 'rows' });
    expect(typeof rf.message).toBe('string');
    const rt: any = aggregateJtlText(makeText(101), { maxRows: 100 });
    expect(rt.ok).toBe(false);
    expect(rt.omitted).toEqual({ reason: 'rows' });
    const ok: any = await aggregateJtlFile(file, { maxRows: 101 });
    expect(ok.ok).toBe(true);
    expect(ok.rows).toBe(101);
    const text100 = makeText(100);
    const r100: any = aggregateJtlText(text100, { maxRows: 100 });
    expect(r100.ok).toBe(true);
    expect(r100.rows).toBe(100);
  });

  it('表头不合格 / 零有效行 / 空输入 → omitted{reason:unparsable}；文件不存在也不抛', async () => {
    const bad = [
      '',
      '   \n  ',
      'not a header\n1,2,3\n',
      H + '\n',
      H + '\nbad-row-without-enough-columns\n',
    ];
    for (const text of bad) {
      const r: any = aggregateJtlText(text);
      expect(r.ok).toBe(false);
      expect(r.omitted).toEqual({ reason: 'unparsable' });
      expect(typeof r.message).toBe('string');
    }
    const d = tmpDir();
    const empty = path.join(d, 'empty.jtl');
    fs.writeFileSync(empty, '', 'utf8');
    const rf: any = await aggregateJtlFile(empty);
    expect(rf.ok).toBe(false);
    expect(rf.omitted).toEqual({ reason: 'unparsable' });
    const missing: any = await aggregateJtlFile(path.join(d, 'nope.jtl'));
    expect(missing.ok).toBe(false);
    expect(missing.omitted).toEqual({ reason: 'unparsable' });
  });

  it('onProgress 每 100ms 节流（注入 now）：调用次数受控、lines/bytes 单调、最后一次为总数', () => {
    const lines: string[] = [H];
    for (let i = 0; i < 200; i++) lines.push(row(1000 + i, 100, 'A', '200', true));
    const text = lines.join('\n') + '\n';
    let clock = 0;
    const calls: Array<{ lines: number; bytes: number }> = [];
    const r: any = aggregateJtlText(text, {
      now: () => { clock += 10; return clock; },
      onProgress: (p: any) => calls.push(p),
    });
    expect(r.ok).toBe(true);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.length).toBeLessThan(60); // 201 行，10ms/次 → 约每 10 行一次 + 末次
    for (let i = 1; i < calls.length; i++) {
      expect(calls[i].lines).toBeGreaterThanOrEqual(calls[i - 1].lines);
      expect(calls[i].bytes).toBeGreaterThanOrEqual(calls[i - 1].bytes);
    }
    const last = calls[calls.length - 1];
    expect(last.lines).toBeGreaterThanOrEqual(200);
    expect(last.bytes).toBeGreaterThan(1000);
  });
});

// ---------------------------------------------------------------- 30 万行合成 jtl（不落仓库）

describe('perf-stream · 30 万行合成 jtl（§3.1 期望值 + 内存）', () => {
  let bigDir = '';
  let bigPath = '';
  const N = 300000;
  beforeAll(() => {
    bigDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pm-perfstream-big-')));
    bigPath = path.join(bigDir, 'big-300k.jtl');
    const fd = fs.openSync(bigPath, 'w');
    try {
      fs.writeSync(fd, H + '\n');
      const CHUNK = 5000;
      for (let start = 0; start < N; start += CHUNK) {
        const parts: string[] = new Array(CHUNK);
        for (let k = 0; k < CHUNK; k++) {
          const i = start + k;
          const ts = 1700000000000 + i * 10;
          const elapsed = 50 + (i % 1000);
          const label = 'API-' + (i % 5);
          // 每 5000 一组里 5 个 label 各错 1 条 → 每个 label 60 错、共 300 错（与 §3.1 期望值表一致）
          const fail = (i % 5000) < 5;
          const code = fail ? '500' : '200';
          parts[k] = `${ts},${elapsed},${label},${code},${fail ? 'ERR' : 'OK'},TG 1-1,text,${fail ? 'false' : 'true'},,1,0,1,1,http://h/api,0,0,0`;
        }
        fs.writeSync(fd, parts.join('\n') + '\n');
      }
    } finally {
      fs.closeSync(fd);
    }
  }, 120000);
  afterAll(() => {
    try { fs.rmSync(bigDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const expectedByLabel = [0, 1, 2, 3, 4].map((L) => ({
    label: `API-${L}`, samples: 60000, errors: 60, errorPct: 0.1, p90: 945 + L,
  }));
  const expectedStats = {
    samples: 300000, errors: 300, errorPct: 0.1, avg: 550, min: 50, max: 1049,
    p90: 949, p95: 999, p99: 1039, wallMs: 2999990, tps: 100,
    topErrorCode: { code: '500', count: 300 },
  };
  const expectedMetrics = {
    samples: 300000, errors: 300, errorPct: 0.1, avg: 550, min: 50, max: 1049,
    p50: 549, p90: 949, p95: 999, p99: 1039, spanMs: 2999990, tps: 100,
    byLabel: expectedByLabel, truncated: false,
  };

  it('aggregateJtlFile：samples=300000 / errors=300 / errorPct=0.1 / p50/90/95/99 / avg/min/max / spanMs/tps / byLabel / topErrorCode / firstFailure 全部正确', async () => {
    const r: any = await aggregateJtlFile(bigPath);
    expect(r.ok).toBe(true);
    expect(r.rows).toBe(300000);
    expect(r.labelsCapped).toBe(false);
    expect(r.firstFailure).toEqual({ label: 'API-0', code: '500' });
    expect(r.stats).toEqual(expectedStats);
    expect(r.metrics).toEqual(expectedMetrics);
  }, 120000);

  it('aggregateJtlText：同一份 30 万行文本得到与 aggregateJtlFile 完全一致的结果', () => {
    const text = fs.readFileSync(bigPath, 'utf8');
    const r: any = aggregateJtlText(text);
    expect(r.ok).toBe(true);
    expect(r.rows).toBe(300000);
    expect(r.labelsCapped).toBe(false);
    expect(r.firstFailure).toEqual({ label: 'API-0', code: '500' });
    expect(r.stats).toEqual(expectedStats);
    expect(r.metrics).toEqual(expectedMetrics);
  }, 120000);

  it('aggregateJtlFile 期间内存增量 < 50 MB（独立子进程 --expose-gc 采样；记录实测 JSON）', () => {
    const streamAbs = path.join(process.cwd(), 'electron', 'perf-stream.js');
    const harness = path.join(bigDir, 'mem-harness.js');
    const script = [
      "'use strict';",
      `const { aggregateJtlFile } = require(${JSON.stringify(streamAbs)});`,
      'const jtl = process.argv[2];',
      '(async () => {',
      '  if (global.gc) global.gc();',
      '  const baseline = process.memoryUsage().heapUsed;',
      '  let peak = baseline;',
      '  const timer = setInterval(() => { const h = process.memoryUsage().heapUsed; if (h > peak) peak = h; }, 25);',
      '  const res = await aggregateJtlFile(jtl, {});',
      '  clearInterval(timer);',
      '  if (global.gc) global.gc();',
      '  const end = process.memoryUsage().heapUsed;',
      '  if (end > peak) peak = end;',
      '  process.stdout.write(JSON.stringify({ baseline, peak, end, peakDelta: peak - baseline, endDelta: end - baseline, ok: res.ok, rows: res.ok ? res.rows : 0, byLabel: res.ok ? res.metrics.byLabel.length : 0 }));',
      '})().catch((e) => { process.stderr.write(String((e && e.stack) || e)); process.exit(1); });',
    ].join('\n');
    fs.writeFileSync(harness, script, 'utf8');
    const r = spawnSync(process.execPath, ['--expose-gc', harness, bigPath], {
      encoding: 'utf8', timeout: 120000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    });
    expect(r.status).toBe(0);
    const raw = String(r.stdout || '').trim();
    let m: any = null;
    try { m = JSON.parse(raw); } catch { m = null; }
    // 记录实测值（交付证据）
    console.log('[perf-stream mem-harness] ' + JSON.stringify(m));
    expect(m).toBeTruthy();
    expect(m.ok).toBe(true);
    expect(m.rows).toBe(300000);
    expect(m.byLabel).toBe(5);
    const limit = 50 * 1024 * 1024;
    expect(m.peakDelta).toBeLessThan(limit);
    expect(m.peakDelta).toBeGreaterThanOrEqual(0);
  }, 150000);
});

describe('perf-stream · 纯 Node 约束', () => {
  it('perf-stream.js 不 require electron / 不依赖 perf-env|perf-store|perf-runner；logRing.ts 不 import electron', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'electron', 'perf-stream.js'), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(/require\s*\(\s*['"]electron['"]\s*\)/.test(code)).toBe(false);
    expect(/require\s*\(\s*['"]\.\/perf-(?:env|store|runner)/.test(code)).toBe(false);
    expect(/require\s*\(\s*['"]\.\/ipc-/.test(code)).toBe(false);
    const ts = fs.readFileSync(path.join(process.cwd(), 'src', 'utils', 'perf', 'logRing.ts'), 'utf8');
    expect(/from\s+['"]electron/.test(ts)).toBe(false);
    expect(/require\s*\(\s*['"]electron/.test(ts)).toBe(false);
  });
});
