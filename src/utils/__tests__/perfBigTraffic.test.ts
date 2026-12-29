/**
 * M3-E · R-21 大流量回归（AC-50 ~ AC-54 的可自动化部分 / 端到端集成级）。
 *
 * 覆盖（不跑真实压测、不联网；全部用假 JMeter / 合成 jtl / 合成 stdout）：
 *   1) AC-51 端到端：假 JMeter 向 stdout 打 20 万行 FLOOD-000001..FLOOD-200000 →
 *      · 落盘 jmeter.log 的 FLOOD- 行数 === 200,000（完整，不被界面 4000 行缓冲截断）；
 *      · 界面侧环形缓冲（src/utils/perf/logRing.ts 的 createRingBuffer）只保留 ≤4000 行，
 *        且 omitted 计数 = 推入行数 − 保留行数（与主进程 createRingBuffer 同口径）；
 *      · onLine 里 200,000 行一行不少（含首末哨兵）。
 *   2) AC-51 IPC 批次节流：真实计时器下持续 1.5s 喂日志 → 实测批次数 / 耗时 ≤ 10 批/秒、
 *      每批 ≤ MAX_IPC_BATCH(200) 行、Σ(批内行数 + 批 omitted) === 喂入行数（守恒）；
 *      另断言常量 IPC_BATCH_MS=150（理论上限 1000/150≈6.67 批/秒 ≤ 10）。
 *   3) AC-54 无头内存观测（50 样本 vs 30 万样本，heapUsed 两轮，实测值打到测试输出）：
 *      · 第 1 轮：50 样本（aggregateJtlText 50 行 + 界面 ring 50 行）→ ring 50 行 / omitted 0；
 *      · 第 2 轮：30 万样本（aggregateJtlFile 30 万行 jtl + 界面 ring 推 20 万行）→
 *        ring 恰 4000 行 / omitted 196,000；aggregate 峰值堆增量 < 50 MB（AC-50 硬线）、
 *        界面 ring 推 20 万行的峰值堆增量 < 50 MB。两轮都以 50 MB 为同一量级上界并记录实测。
 *
 * 说明：AC-51 的 DOM 级断言（.perf-console-hint 含「已省略 N 行」、.perf-line ≤4000）在
 * scripts/ui-round10-test.js 的 M3-E 段（真机 Electron）；AC-52 的 UI 提示（「指标未解析（超限）」）
 * 也在 r10（稀疏 256 MB+ jtl 假 JMeter）。本文件只做无头（Node）可验证部分。
 */
import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createPerfRunner } from '../../../electron/perf-runner.js';
import {
  MAX_LOG_LINES, MAX_IPC_BATCH, IPC_BATCH_MS, MAX_LINE_BYTES,
  createRingBuffer, createLogBatcher, aggregateJtlFile, aggregateJtlText,
} from '../../../electron/perf-stream.js';
import { createRingBuffer as createUiRingBuffer, MAX_LOG_LINES as UI_MAX_LOG_LINES } from '../perf/logRing';

const IS_WIN = process.platform === 'win32';
const dirs: string[] = [];
function tmpRoot(): string {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pm-perfbig-')));
  dirs.push(d);
  return d;
}
afterEach(() => {
  // 大文件目录（30 万 jtl / 200k 日志）在用例 afterAll 里单独清理，避免每条用例都删大目录
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const H = 'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect';
const JTL_5 = [
  H,
  '1000,100,POST /api/login,200,OK,Thread Group 1-1,text,true,,0,0,1,1,http://x,0,0,0',
  '2000,200,POST /api/login,200,OK,Thread Group 1-1,text,true,,0,0,1,1,http://x,0,0,0',
  '3000,300,POST /api/login,200,OK,Thread Group 1-1,text,true,,0,0,1,1,http://x,0,0,0',
  '4000,150,POST /api/login,200,OK,Thread Group 1-1,text,true,,0,0,1,1,http://x,0,0,0',
  '4400,250,POST /api/login,500,Fail,Thread Group 1-1,text,false,,0,0,1,1,http://x,0,0,0',
].join('\n') + '\n';

const JMX_DEFAULT = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.4.3">',
  '  <hashTree>',
  '    <TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="t" enabled="true"/>',
  '    <hashTree>',
  '      <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="tg" enabled="true">',
  '        <stringProp name="ThreadGroup.num_threads">1</stringProp>',
  '      </ThreadGroup>',
  '      <hashTree/>',
  '    </hashTree>',
  '  </hashTree>',
  '</jmeterTestPlan>',
].join('\n');

function fakeJavaProbe(): any {
  const v = 'java version "17.0.12" 2024-07-16 LTS';
  return {
    ok: true, home: path.join(os.tmpdir(), 'pm-perfbig-fake-jdk'), exe: 'java.exe',
    version: v, versionText: v, source: 'settings', envHome: '', envHomeOk: false,
    javaMajor: 17, candidates: [],
  };
}
function fakeJmeterProbe(): any {
  return {
    ok: true, path: 'fake-jmeter', version: '5.4.3', source: 'settings', error: '',
    candidates: [], java: fakeJavaProbe(), javaCompat: { status: 'ok', reason: 'ok' },
  };
}
function makeRunner() {
  return createPerfRunner({
    loadSettings: () => ({}),
    appVersion: '1.51.1',
    env: {
      detectJava: async () => fakeJavaProbe(),
      detectJmeter: async () => fakeJmeterProbe(),
    },
  } as any) as any;
}

/** 假 JMeter（跨平台）：向 stdout 打 N 行 FLOOD-xxxxxx（只打这些，不打别的 stdout 行），写 5 样本 jtl 后 exit 0 */
function makeFloodJmeter(root: string, total: number): string {
  const dir = path.join(root, 'flood-jmeter');
  fs.mkdirSync(dir, { recursive: true });
  const js = [
    "'use strict';",
    "const fs = require('fs');",
    "const path = require('path');",
    'const args = process.argv.slice(2);',
    'function val(flag) { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ""; }',
    `const TOTAL = ${total};`,
    `const JTL = ${JSON.stringify(JTL_5)};`,
    'const j = val("-l");',
    'if (j) { fs.mkdirSync(path.dirname(j), { recursive: true }); fs.writeFileSync(j, JTL, "utf8"); }',
    'let buf = [];',
    'for (let i = 1; i <= TOTAL; i++) {',
    '  buf.push("FLOOD-" + String(i).padStart(6, "0"));',
    '  if (buf.length >= 2000) { process.stdout.write(buf.join("\\n") + "\\n"); buf = []; }',
    '}',
    'if (buf.length) process.stdout.write(buf.join("\\n") + "\\n");',
    'process.exit(0);',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'fake-jmeter.js'), js, 'utf8');
  if (IS_WIN) {
    const bat = path.join(dir, 'jmeter.bat');
    fs.writeFileSync(bat, '@echo off\r\nnode "%~dp0fake-jmeter.js" %*\r\nexit /b %ERRORLEVEL%\r\n', 'utf8');
    return bat;
  }
  const sh = path.join(dir, 'jmeter');
  fs.writeFileSync(sh, '#!/bin/sh\nexec node "$(dirname "$0")/fake-jmeter.js" "$@"\n', 'utf8');
  fs.chmodSync(sh, 0o755);
  return sh;
}

function withTimeout<T>(p: Promise<T>, ms = 90000): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

// ---------------------------------------------------------------- 1) 20 万行 stdout 端到端（假 JMeter）

describe('perf big-traffic · AC-51 端到端：假 JMeter 20 万行 stdout', () => {
  it('落盘 jmeter.log 的 FLOOD- 行数 === 200,000（完整不被 4000 截断）；界面侧 logRing ≤4000 行且 omitted 计数正确；onLine 一行不少',
    async () => {
      const root = tmpRoot();
      const outDir = path.join(root, 'out');
      fs.mkdirSync(outDir, { recursive: true });
      const jmxPath = path.join(root, 'plan.jmx');
      fs.writeFileSync(jmxPath, JMX_DEFAULT, 'utf8');
      const TOTAL = 200000;
      const bat = makeFloodJmeter(root, TOTAL);
      const runner = makeRunner();

      // 界面侧环形缓冲（渲染层同口径纯函数；PerfTest.tsx 用它保留最近 4000 行）
      const uiRing = createUiRingBuffer(); // 默认 MAX_LOG_LINES=4000
      expect(UI_MAX_LOG_LINES).toBe(MAX_LOG_LINES);
      let linesSeen = 0;
      let floodSeen = 0;
      let firstFlood = '';
      let lastFlood = '';
      let resolveDone!: (d: any) => void;
      const donePromise = new Promise<any>((res) => { resolveDone = res; });
      const hooks = {
        onLine: (stream: string, line: string) => {
          linesSeen += 1;
          if (line.startsWith('FLOOD-')) {
            floodSeen += 1;
            if (!firstFlood) firstFlood = line;
            lastFlood = line;
          }
          uiRing.push(line);
        },
        onDone: (d: any) => resolveDone(d),
      };

      const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat, mode: 'log' }, hooks);
      const done = await withTimeout(donePromise, 90000);

      // 1) 落盘 jmeter.log：只含假 JMeter 的 20 万行 stdout（应用自定义行只走 onLine，不进 jmeter.log）
      const logPath = path.join(started.runDir, 'jmeter.log');
      const logText = fs.readFileSync(logPath, 'utf8');
      const logLines = logText.split('\n').filter((l) => l.length > 0);
      const logFlood = logLines.filter((l) => l.startsWith('FLOOD-'));
      const logCustom = logLines.filter((l) => !l.startsWith('FLOOD-'));
      // jmeter.log = 假 JMeter 的 200,000 行 stdout（FLOOD-*）+ 应用自身只记的少量 bookkeeping 行
      // （命令行回显 / [env] JAVA_HOME / [perf] 第 N 次运行 / [perf] 运行结束 —— 4 行，按环境可能少 [env] 行）。
      // 关键：20 万行 FLOOD 一行不少，且未被界面 4000 行环形缓冲截断。
      expect(logFlood.length).toBe(TOTAL);
      expect(logLines.length - logFlood.length).toBeLessThanOrEqual(8);
      expect(logCustom.length).toBe(logLines.length - logFlood.length);
      expect(logFlood[0]).toBe('FLOOD-000001');
      expect(logFlood[logFlood.length - 1]).toBe('FLOOD-200000');
      expect(done.status).toBe('success');
      expect(done.metricsSource).toBe('jtl');

      // 2) onLine：20 万行一行不少（证明不是「只在结束时写最后 4000 行」）
      expect(floodSeen).toBe(TOTAL);
      expect(firstFlood).toBe('FLOOD-000001');
      expect(lastFlood).toBe('FLOOD-200000');
      expect(linesSeen).toBeGreaterThanOrEqual(TOTAL);

      // 3) 界面侧环形缓冲：≤4000 行（实际恰 4000）；omitted = 推入行数 − 保留行数
      const kept = uiRing.lines();
      expect(kept.length).toBe(MAX_LOG_LINES);
      expect(kept.length).toBeLessThanOrEqual(4000);
      expect(uiRing.omitted()).toBe(linesSeen - kept.length);
      expect(uiRing.omitted()).toBeGreaterThan(0);
      // 首行已挤出，末行哨兵仍在最近 4000 行内（后面还有 runner 的 [perf] 收尾行）
      expect(kept.includes('FLOOD-000001')).toBe(false);
      expect(kept.some((l) => l === 'FLOOD-200000')).toBe(true);

      // 主进程侧 createRingBuffer 同口径对拍（200,000 行 → 4000 保留 / 196,000 挤出）
      const nodeRing = createRingBuffer();
      for (let i = 1; i <= TOTAL; i++) nodeRing.push('FLOOD-' + String(i).padStart(6, '0'));
      expect(nodeRing.lines().length).toBe(4000);
      expect(nodeRing.omitted()).toBe(TOTAL - 4000);

      console.log('[AC-51 e2e] ' + JSON.stringify({
        jmeterLogLines: logLines.length, floodInLog: logFlood.length, customInLog: logCustom.length,
        onLineSeen: linesSeen, floodSeen, uiRingKept: kept.length, uiRingOmitted: uiRing.omitted(),
        nodeRingOmitted: nodeRing.omitted(),
      }));
    }, 150000);

  it('UI logRing 纯函数：推 200,000 行 → 恰保留最后 4,000 行（FLOOD-196001..FLOOD-200000）、omitted=196,000；clear 归零', () => {
    const ring = createUiRingBuffer();
    for (let i = 1; i <= 200000; i++) ring.push('FLOOD-' + String(i).padStart(6, '0'));
    const kept = ring.lines();
    expect(kept.length).toBe(4000);
    expect(kept[0]).toBe('FLOOD-196001');
    expect(kept[kept.length - 1]).toBe('FLOOD-200000');
    expect(ring.omitted()).toBe(196000);
    // 返回的是副本：改外部数组不影响内部
    kept.push('X');
    expect(ring.lines().length).toBe(4000);
    ring.clear();
    expect(ring.lines().length).toBe(0);
    expect(ring.omitted()).toBe(0);
  });
});

// ---------------------------------------------------------------- 2) IPC 批次频率

describe('perf big-traffic · AC-51 IPC 批次节流（真实计时器实测）', () => {
  it('持续喂 1.5s（每 50ms 200 行，共 6,000 行）→ 批次数/耗时 ≤ 10 批/秒；每批 ≤200 行；Σ(批内 + omitted) === 6,000；相邻两批间隔 ≥ 100ms',
    async () => {
      // 常量口径：150ms 窗口 ⇒ 理论上限 1000/150 ≈ 6.67 批/秒 ≤ 10
      expect(IPC_BATCH_MS).toBe(150);
      expect(MAX_IPC_BATCH).toBe(200);
      expect(1000 / IPC_BATCH_MS).toBeLessThanOrEqual(10);

      const batches: Array<{ at: number; lines: number; omitted: number }> = [];
      const b = createLogBatcher({
        emit: (x: any) => batches.push({ at: Date.now(), lines: x.lines.length, omitted: x.omitted }),
      }) as any;
      const t0 = Date.now();
      let pushed = 0;
      const PER_TICK = 200;
      const TICKS = 30; // 30 × 50ms = 1.5s；共 6,000 行
      await new Promise<void>((resolve) => {
        let tick = 0;
        const iv = setInterval(() => {
          for (let k = 0; k < PER_TICK; k++) {
            pushed += 1;
            b.push({ stream: 'out', line: 'FLOOD-' + String(pushed).padStart(6, '0') });
          }
          tick += 1;
          if (tick >= TICKS) { clearInterval(iv); resolve(); }
        }, 50);
      });
      // 等最后一个 150ms 窗口的计时器把余量吐出，再 flush 收尾
      await new Promise((r) => setTimeout(r, 450));
      b.flush();
      const elapsedMs = Date.now() - t0;

      const emittedLines = batches.reduce((s, x) => s + x.lines, 0);
      const emittedOmitted = batches.reduce((s, x) => s + x.omitted, 0);
      const rate = batches.length / (elapsedMs / 1000);
      const gaps: number[] = [];
      for (let i = 1; i < batches.length; i++) gaps.push(batches[i].at - batches[i - 1].at);
      const minGap = gaps.length ? Math.min(...gaps) : Infinity;

      // 行数守恒：推入的每一行要么进了某批，要么被判为批内 omitted
      expect(pushed).toBe(TICKS * PER_TICK); // 6000
      expect(emittedLines + emittedOmitted).toBe(pushed);
      expect(batches.length).toBeGreaterThan(0);
      expect(batches.every((x) => x.lines <= MAX_IPC_BATCH)).toBe(true);
      expect(batches.some((x) => x.omitted > 0)).toBe(true);
      // 相邻两批（首批发完后）间隔 ≥ 100ms（批节流窗口 150ms，给计时器抖动留 50ms 容差）
      expect(minGap).toBeGreaterThanOrEqual(100);
      // 实测频率 ≤ 10 批/秒（要求 AC-51；理论上限 6.67）
      expect(rate).toBeLessThanOrEqual(10);

      console.log('[AC-51 ipc-rate] ' + JSON.stringify({
        pushed, batches: batches.length, elapsedMs, ratePerSec: Number(rate.toFixed(2)),
        emittedLines, emittedOmitted, minGapMs: minGap === Infinity ? null : minGap,
        maxLinesPerBatch: Math.max(...batches.map((x) => x.lines)),
      }));
    }, 20000);
});

// ---------------------------------------------------------------- 3) AC-54 无头内存观测

describe('perf big-traffic · AC-54 无头内存观测（50 样本 vs 30 万样本 heapUsed 两轮）', () => {
  const N = 300000;
  const bigDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pm-perfbig-ac54-')));
  const bigPath = path.join(bigDir, 'big-300k.jtl');
  const smallPath = path.join(bigDir, 'small-50.jtl');
  // 注意：不放进全局 dirs（afterEach 会清空 dirs → 会把还没用到的 bigDir 删掉）；只在本 describe 的 afterAll 清。

  beforeAll(() => {
    // 50 样本 jtl（第 1 轮）
    const smallRows: string[] = [H];
    for (let i = 0; i < 50; i++) {
      smallRows.push(`${1000 + i * 10},${50 + (i % 40)},API-${i % 2},200,OK,TG 1-1,text,true,,1,0,1,1,http://h/api,0,0,0`);
    }
    fs.writeFileSync(smallPath, smallRows.join('\n') + '\n', 'utf8');
    // 30 万行确定性 jtl（与验收方案 §3.1 同构：elapsed=50+(i%1000)、label=API-(i%5)、i%1000===0 为 500 失败）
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
          const fail = i % 1000 === 0;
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

  it('两轮 heapUsed 观测（50 样本 / 30 万样本）：ring 50→4000（omitted 0→196,000）；aggregate 峰值增量 < 50 MB；实测 JSON 打到输出',
    () => {
      const streamAbs = path.join(process.cwd(), 'electron', 'perf-stream.js');
      const harness = path.join(bigDir, 'mem-harness.cjs');
      const script = [
        "'use strict';",
        `const { aggregateJtlFile, aggregateJtlText, createRingBuffer } = require(${JSON.stringify(streamAbs)});`,
        'const fs = require("fs");',
        'const bigPath = process.argv[2];',
        'const smallPath = process.argv[3];',
        'const MB = 1024 * 1024;',
        '(async () => {',
        '  // ---- 第 1 轮：50 样本（aggregateJtlText 50 行 + 界面 ring 50 行） ----',
        '  if (global.gc) global.gc();',
        '  const base1 = process.memoryUsage().heapUsed;',
        '  const r1 = aggregateJtlText(fs.readFileSync(smallPath, "utf8"));',
        '  const ring1 = createRingBuffer();',
        '  for (let i = 1; i <= 50; i++) ring1.push("FLOOD-" + String(i).padStart(6, "0"));',
        '  if (global.gc) global.gc();',
        '  const end1 = process.memoryUsage().heapUsed;',
        '  const small = { samples: r1.ok ? r1.rows : 0, heapDelta: end1 - base1, ringLines: ring1.lines().length, ringOmitted: ring1.omitted() };',
        '',
        '  // ---- 第 2 轮 a：界面 ring 推 200,000 行（模拟界面侧日志；应固定保留 4000 / omitted 196,000） ----',
        '  if (global.gc) global.gc();',
        '  const baseA = process.memoryUsage().heapUsed;',
        '  let peakA = baseA;',
        '  const sampleA = () => { const h = process.memoryUsage().heapUsed; if (h > peakA) peakA = h; };',
        '  const ring2 = createRingBuffer();',
        '  for (let i = 1; i <= 200000; i++) {',
        '    ring2.push("FLOOD-" + String(i).padStart(6, "0"));',
        '    if (i % 10000 === 0) { sampleA(); await new Promise((r) => setImmediate(r)); }',
        '  }',
        '  sampleA();',
        '  if (global.gc) global.gc();',
        '  const afterRing = process.memoryUsage().heapUsed;',
        '',
        '  // ---- 第 2 轮 b：30 万行 jtl 流式聚合（AC-50 内存硬线 < 50MB） ----',
        '  const base2 = process.memoryUsage().heapUsed;',
        '  let peak2 = base2;',
        '  const timer = setInterval(() => { const h = process.memoryUsage().heapUsed; if (h > peak2) peak2 = h; }, 25);',
        '  const r2 = await aggregateJtlFile(bigPath, {});',
        '  clearInterval(timer);',
        '  if (global.gc) global.gc();',
        '  const end2 = process.memoryUsage().heapUsed;',
        '  if (end2 > peak2) peak2 = end2;',
        '  const large = { samples: r2.ok ? r2.rows : 0, ringLines: ring2.lines().length, ringOmitted: ring2.omitted(), ringPeakDelta: peakA - baseA, ringEndDelta: afterRing - baseA, aggPeakDelta: peak2 - base2, aggEndDelta: end2 - base2 };',
        '  process.stdout.write(JSON.stringify({ small, large }));',
        '})().catch((e) => { process.stderr.write(String((e && e.stack) || e)); process.exit(1); });',
      ].join('\n');
      fs.writeFileSync(harness, script, 'utf8');
      const r = spawnSync(process.execPath, ['--expose-gc', harness, bigPath, smallPath], {
        encoding: 'utf8', timeout: 150000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
      });
      expect(r.status).toBe(0);
      const raw = String(r.stdout || '').trim();
      let m: any = null;
      try { m = JSON.parse(raw); } catch { m = null; }
      // 实测值打到测试输出（交付证据）
      console.log('[AC-54 headless heap] ' + JSON.stringify(m));
      expect(m).toBeTruthy();

      // 第 1 轮：50 样本
      expect(m.small.samples).toBe(50);
      expect(m.small.ringLines).toBe(50);
      expect(m.small.ringOmitted).toBe(0);
      // 第 2 轮：30 万样本
      expect(m.large.samples).toBe(300000);
      expect(m.large.ringLines).toBe(4000);
      expect(m.large.ringOmitted).toBe(196000);

      // 内存：两轮都以 50MB 为同一量级上界（AC-50 硬线：aggregate 峰值堆增量 < 50MB）
      const LIMIT = 50 * 1024 * 1024;
      expect(Math.abs(m.small.heapDelta)).toBeLessThan(LIMIT);
      expect(m.large.aggPeakDelta).toBeLessThan(LIMIT);
      expect(m.large.aggEndDelta).toBeLessThan(LIMIT);
      expect(m.large.ringPeakDelta).toBeLessThan(LIMIT);
      expect(m.large.ringEndDelta).toBeLessThan(LIMIT);
      expect(m.large.aggPeakDelta).toBeGreaterThanOrEqual(0);
      expect(m.large.ringPeakDelta).toBeGreaterThanOrEqual(0);
    }, 180000);
});
