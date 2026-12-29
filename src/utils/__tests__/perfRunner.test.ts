import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import {
  createPerfRunner, readLoadParams, inspectScript, preflight, isAlivePid,
} from '../../../electron/perf-runner.js';
import { parseJtl, parseSummary, parseJtlRows, computeMetrics } from '../../../electron/jmeter-args.js';
import { scriptKeyOf, lockBaseline, scriptRootOf } from '../../../electron/perf-store.js';
import { DEFAULT_THRESHOLDS } from '../../../electron/perf-compare.js';
import { TRUNC_SUFFIX } from '../../../electron/perf-stream.js';
import { extractJmxScene } from '../perf/jmxScene';
import { redactText } from '../../../electron/perf-redact.js';

const IS_WIN = process.platform === 'win32';
const SYS32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const describeWin = IS_WIN ? describe : describe.skip;

const dirs: string[] = [];
function tmpRoot(): string {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pm-perfrun-')));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function withTimeout<T>(p: Promise<T>, ms = 12000): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

async function waitFor(fn: () => boolean, ms = 8000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function rejectOf(p: Promise<unknown>): Promise<any> {
  let rejected = false;
  let err: any = null;
  try { await p; } catch (e) { rejected = true; err = e; }
  if (!rejected) throw new Error('expected promise to reject');
  return err;
}

const FAKE_JMETER_JS = [
  "'use strict';",
  "const fs = require('fs');",
  "const path = require('path');",
  'const args = process.argv.slice(2);',
  'const sc = JSON.parse(fs.readFileSync(path.join(__dirname, "scenario.json"), "utf8"));',
  'function val(flag) { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ""; }',
  'if (sc.pidFile) fs.writeFileSync(path.join(__dirname, sc.pidFile), String(process.pid), "utf8");',
  'if (sc.argvFile) fs.writeFileSync(path.join(__dirname, sc.argvFile), JSON.stringify(args), "utf8");',
  'for (const line of (Array.isArray(sc.lines) ? sc.lines : [])) process.stdout.write(line + "\\n");',
  'for (const line of (Array.isArray(sc.errLines) ? sc.errLines : [])) process.stderr.write(line + "\\n");',
  'if (sc.manyLines) { for (let i = 1; i <= sc.manyLines; i++) process.stdout.write("FLOOD-" + String(i).padStart(6, "0") + "\\n"); }',
  'if (sc.writeJtl) { const j = val("-l"); if (j) fs.writeFileSync(j, sc.jtl || "", "utf8"); }',
  'if (sc.writeReport) { const r = val("-o"); if (r) { fs.mkdirSync(r, { recursive: true }); fs.writeFileSync(path.join(r, "index.html"), sc.reportHtml || "<html>fake report</html>", "utf8"); } }',
  'if (sc.engineLog) { const e = val("-j"); if (e) fs.writeFileSync(e, sc.engineLog, "utf8"); }',
  'if (sc.sleepMs) { setTimeout(() => process.exit(typeof sc.exitCode === "number" ? sc.exitCode : 0), sc.sleepMs); }',
  'else process.exit(typeof sc.exitCode === "number" ? sc.exitCode : 0);',
].join('\n');

function makeFakeJmeter(root: string, scenario: Record<string, any>): string {
  const dir = path.join(root, 'fake-jmeter');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify(scenario), 'utf8');
  fs.writeFileSync(path.join(dir, 'fake-jmeter.js'), FAKE_JMETER_JS, 'utf8');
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

function makeFakeJdk(root: string, name = 'jdk'): string {
  const home = path.join(root, name);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  if (IS_WIN) {
    fs.writeFileSync(path.join(bin, 'java.cmd'), '@echo off\r\necho java version "17.0.12" 2024-07-16 LTS 1>&2\r\nexit /b 0\r\n', 'utf8');
  } else {
    const f = path.join(bin, 'java');
    fs.writeFileSync(f, '#!/bin/sh\necho \'java version "17.0.12" 2024-07-16 LTS\' >&2\nexit 0\n', 'utf8');
    fs.chmodSync(f, 0o755);
  }
  return home;
}

const JMX_DEFAULT = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.4.3">',
  '  <hashTree>',
  '    <TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="t" enabled="true"/>',
  '    <hashTree>',
  '      <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="tg" enabled="true">',
  '        <stringProp name="ThreadGroup.num_threads">${__P(threads,1)}</stringProp>',
  '        <stringProp name="ThreadGroup.ramp_time">1</stringProp>',
  '        <boolProp name="ThreadGroup.scheduler">false</boolProp>',
  '        <stringProp name="LoopController.loops">${__P(loops,1)}</stringProp>',
  '      </ThreadGroup>',
  '      <hashTree/>',
  '    </hashTree>',
  '  </hashTree>',
  '</jmeterTestPlan>',
].join('\n');

function writeJmx(root: string, name = 'plan.jmx', body?: string): string {
  const p = path.join(root, name);
  fs.writeFileSync(p, body === undefined ? JMX_DEFAULT : body, 'utf8');
  return p;
}

const JTL_OK = [
  'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect',
  '1000,100,POST /api/login,200,OK,Thread Group 1-1,text,true,,0,0,1,1,http://x,0,0,0',
  '2000,200,POST /api/login,200,OK,Thread Group 1-1,text,true,,0,0,1,1,http://x,0,0,0',
  '3000,300,POST /api/login,200,OK,Thread Group 1-1,text,true,,0,0,1,1,http://x,0,0,0',
  '4000,150,POST /api/login,200,OK,Thread Group 1-1,text,true,,0,0,1,1,http://x,0,0,0',
  '4400,250,POST /api/login,500,Fail,Thread Group 1-1,text,false,,0,0,1,1,http://x,0,0,0',
].join('\n') + '\n';

/** 覆盖假 JMeter 的 scenario.json（同一 fake 目录可连续换场景） */
function setScenario(bat: string, scenario: Record<string, any>) {
  fs.writeFileSync(path.join(path.dirname(bat), 'scenario.json'), JSON.stringify(scenario), 'utf8');
}

/** 40 样本合成 jtl（≥30，按 F-QA-06；2 个失败样本 code 500 → errorPct 5%） */
function makeJtl40(tsStep: number, elapsedBase: number): string {
  const header = 'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect';
  const out = [header];
  for (let i = 0; i < 40; i++) {
    const ts = 1000 + i * tsStep;
    const elapsed = elapsedBase + (i % 10);
    const fail = i >= 38;
    const label = fail ? 'API-1' : 'API-0';
    const code = fail ? '500' : '200';
    const msg = fail ? 'ERR' : 'OK';
    out.push(`${ts},${elapsed},${label},${code},${msg},TG 1-1,text,${fail ? 'false' : 'true'},,1,0,1,1,http://h/api,0,0,0`);
  }
  return out.join('\n') + '\n';
}

function fakeJavaProbe(over: Record<string, any> = {}): any {
  return {
    ok: true,
    home: path.join(os.tmpdir(), 'pm-fake-jdk-home'),
    exe: 'java.exe',
    version: 'java version "17.0.12" 2024-07-16 LTS',
    versionText: 'java version "17.0.12" 2024-07-16 LTS',
    source: 'settings', envHome: '', envHomeOk: false, javaMajor: 17, candidates: [],
    ...over,
  };
}

function fakeJmeterProbe(over: Record<string, any> = {}): any {
  return {
    ok: true, path: 'fake-jmeter', version: '5.4.3', source: 'settings', error: '',
    candidates: [], java: fakeJavaProbe(), javaCompat: { status: 'ok', reason: 'ok' },
    ...over,
  };
}

function makeRunner(over: Record<string, any> = {}) {
  return createPerfRunner({
    loadSettings: () => ({}),
    appVersion: '1.51.1',
    env: {
      detectJava: async () => fakeJavaProbe(),
      detectJmeter: async () => fakeJmeterProbe(),
    },
    ...over,
  });
}

function collectDone(getStatus?: () => any) {
  const lines: Array<{ stream: string; line: string }> = [];
  let doneCount = 0;
  let statusAtDone: any = 'unset';
  let resolveDone!: (d: any) => void;
  const donePromise = new Promise<any>((res) => { resolveDone = res; });
  const hooks = {
    onLine: (stream: string, line: string) => { lines.push({ stream, line }); },
    onDone: (d: any) => {
      doneCount += 1;
      statusAtDone = typeof getStatus === 'function' ? getStatus() : null;
      resolveDone(d);
    },
  };
  return { lines, hooks, done: donePromise, doneCount: () => doneCount, statusAtDone: () => statusAtDone };
}

function firstRunDir(outDir: string): string {
  const scripts = fs.readdirSync(outDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  expect(scripts.length).toBeGreaterThan(0);
  const seqDirs = fs.readdirSync(path.join(outDir, scripts[0].name), { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\d+$/.test(e.name));
  expect(seqDirs.length).toBeGreaterThan(0);
  return path.join(outDir, scripts[0].name, seqDirs[0].name);
}

describeWin('perf-runner · report 模式成功运行（假 JMeter 集成）', () => {
  it('run 目录产物齐全、run.json 先 running 后 success、onDone/stats 与 parseJtl 一致、onLine 脱敏', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root, 'plan.jmx');
    const bat = makeFakeJmeter(root, {
      writeJtl: true, jtl: JTL_OK, writeReport: true, engineLog: 'engine-line-1\nengine-line-2\n',
      lines: [
        'Starting standalone test @ 2026-12-29',
        'Authorization: Bearer abc123secret',
        'password=hunter2',
        'call 13800138000 now',
      ],
      exitCode: 0,
    });
    const runner = makeRunner();
    const c = collectDone(() => runner.status());
    const started = await runner.run({ jmxPath, outDir, mode: 'report', jmeterPath: bat, threads: 50, loops: 10, extraArgs: ['-Jfoo=bar'] }, c.hooks) as any;

    expect(started.trial).toBe(false);
    expect(started.seq).toBe(1);
    expect(started.runId).toMatch(/^r-\d{8}-\d{6}-[0-9a-f]{4}$/);
    expect(path.resolve(started.runDir)).toBe(path.join(outDir, path.basename(path.dirname(started.runDir)), '001'));
    expect(started.jtlPath).toBe(path.join(started.runDir, 'result.jtl'));
    expect(started.reportDir).toBe(path.join(started.runDir, 'report'));
    expect(started.runJsonPath).toBe(path.join(started.runDir, 'run.json'));
    expect(started.args).toEqual(expect.arrayContaining([
      '-n', '-t', jmxPath, '-l', started.jtlPath, '-j', path.join(started.runDir, 'jmeter-engine.log'),
      '-Jthreads=50', '-Jloops=10', '-e', '-o', started.reportDir, '-Jfoo=bar',
    ]));

    const done = await withTimeout(c.done);
    expect(done.runId).toBe(started.runId);
    expect(done.seq).toBe(1);
    expect(done.code).toBe(0);
    expect(done.ok).toBe(true);
    expect(done.status).toBe('success');
    expect(done.stats).toEqual(parseJtl(JTL_OK));
    expect(done.statsFrom).toBe('jtl');
    expect(done.metricsSource).toBe('jtl');
    expect(done.saved).toBe(true);
    expect(done.jtlPath).toBe(started.jtlPath);
    expect(done.reportDir).toBe(started.reportDir);
    expect(done.logPath).toBe(path.join(started.runDir, 'jmeter.log'));
    expect(done.runDir).toBe(started.runDir);
    expect(done.runJsonPath).toBe(started.runJsonPath);
    expect(done.compare).toBeNull();

    // 产物文件
    expect(fs.existsSync(path.join(started.runDir, 'run.json'))).toBe(true);
    expect(fs.existsSync(started.jtlPath)).toBe(true);
    expect(fs.existsSync(path.join(started.runDir, 'jmeter.log'))).toBe(true);
    expect(fs.existsSync(path.join(started.runDir, 'jmeter-engine.log'))).toBe(true);
    expect(fs.existsSync(path.join(started.reportDir, 'index.html'))).toBe(true);
    expect(fs.readFileSync(path.join(started.runDir, 'jmeter-engine.log'), 'utf8')).toContain('engine-line-1');

    // 终版 run.json（schema v1）
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.schema).toBe(1);
    expect(rj.runId).toBe(started.runId);
    expect(rj.seq).toBe(1);
    expect(rj.status).toBe('success');
    expect(rj.exitCode).toBe(0);
    expect(rj.ownerPid).toBe(0);
    expect(rj.error).toBeNull();
    expect(rj.saved).toBe(true);
    expect(rj.metricsSource).toBe('jtl');
    expect(rj.compare).toBeNull();
    expect(rj.appVersion).toBe('1.51.1');
    expect(rj.migratedFrom).toBe('');
    expect(rj.security).toEqual({ engineLogRedacted: false });
    expect(rj.startedAt).toBe(new Date(rj.startedAt).toISOString());
    expect(rj.endedAt).toBe(new Date(rj.endedAt).toISOString());
    expect(typeof rj.durationMs).toBe('number');
    expect(rj.durationMs).toBeGreaterThanOrEqual(0);
    expect(rj.script.name).toBe('plan.jmx');
    expect(rj.script.path).toBe(jmxPath);
    expect(rj.script.libRel).toBe('');
    expect(rj.script.key).toMatch(/^plan-[0-9a-f]{8}$/);
    expect(rj.script.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rj.params).toEqual({
      threads: 50, loops: 10, rampUpSec: 1, durationSec: null, syncTimer: false, mode: 'report',
      jmeterVersion: '5.4.3', javaMajor: 17, threadsEffective: true, loopsEffective: true,
      extraArgsHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(rj.metrics).toEqual({
      samples: 5, errors: 1, errorPct: 20, avg: 200, min: 100, max: 300,
      p50: 200, p90: 300, p95: 300, p99: 300, spanMs: 3400, tps: 1.47,
      byLabel: [{ label: 'POST /api/login', samples: 5, errors: 1, errorPct: 20, p90: 300 }],
      truncated: false, omitted: false,
    });
    expect(rj.artifacts).toEqual({
      dir: started.runDir, jtl: started.jtlPath, log: done.logPath,
      engineLog: path.join(started.runDir, 'jmeter-engine.log'),
      report: started.reportDir, summary: '', compareMd: '', metricsCsv: '',
    });

    // onLine：流式行 + 自定义行 + 脱敏卡口
    expect(c.lines.some((x) => x.stream === 'cmd' && x.line.includes('-Jthreads=50') && x.line.includes('-e'))).toBe(true);
    expect(c.lines.some((x) => x.stream === 'cmd' && x.line.startsWith('[env] JAVA_HOME='))).toBe(true);
    expect(c.lines.some((x) => x.stream === 'out' && x.line === 'Starting standalone test @ 2026-12-29')).toBe(true);
    expect(c.lines.some((x) => x.stream === 'out' && x.line.includes('[perf] 第 001 次运行 → '))).toBe(true);
    expect(c.lines.some((x) => x.stream === 'out' && x.line.includes('[perf] 运行结束'))).toBe(true);
    expect(c.lines.some((x) => x.line === 'Authorization: Bearer ***')).toBe(true);
    expect(c.lines.some((x) => x.line === 'password=***')).toBe(true);
    expect(c.lines.some((x) => x.line.includes('138****8000'))).toBe(true);
    const allShown = c.lines.map((x) => x.line).join('\n');
    expect(allShown).not.toContain('abc123secret');
    expect(allShown).not.toContain('hunter2');
    expect(allShown).not.toContain('13800138000');

    // jmeter.log：完整日志且已脱敏
    const log = fs.readFileSync(path.join(started.runDir, 'jmeter.log'), 'utf8');
    expect(log).toContain('Starting standalone test');
    expect(log).toContain('-Jthreads=50');
    expect(log).toContain('Authorization: Bearer ***');
    expect(log).toContain('password=***');
    expect(log).not.toContain('abc123secret');
    expect(log).not.toContain('hunter2');
    expect(log).not.toContain('13800138000');

    expect(runner.status()).toBeNull();
    expect(c.doneCount()).toBe(1);
    expect(c.statusAtDone()).toBeNull(); // current=null 先于 onDone
  });

  it('log 模式连续两次 run：seq 001/002，各自 run.json，index 推进', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: JTL_OK, exitCode: 0, lines: ['ok'] });
    const runner = makeRunner();

    const c1 = collectDone();
    const s1: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c1.hooks);
    const d1 = await withTimeout(c1.done);
    expect(s1.seq).toBe(1);
    expect(s1.reportDir).toBe('');
    expect(s1.args).not.toContain('-e');
    expect(d1.status).toBe('success');
    expect(d1.reportDir).toBe('');

    const c2 = collectDone();
    const s2: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c2.hooks);
    const d2 = await withTimeout(c2.done);
    expect(s2.seq).toBe(2);
    expect(s1.runDir).not.toBe(s2.runDir);
    expect(path.basename(s1.runDir)).toBe('001');
    expect(path.basename(s2.runDir)).toBe('002');
    expect(s2.jtlPath).toBe(path.join(s2.runDir, 'result.jtl'));
    expect(d2.status).toBe('success');
    expect((JSON.parse(fs.readFileSync(s1.runJsonPath, 'utf8')) as any).seq).toBe(1);
    expect((JSON.parse(fs.readFileSync(s2.runJsonPath, 'utf8')) as any).seq).toBe(2);
    expect(s1.runId).not.toBe(s2.runId);
    const scriptRoot = path.dirname(s1.runDir);
    const idx: any = JSON.parse(fs.readFileSync(path.join(scriptRoot, 'index.json'), 'utf8'));
    expect(idx.lastSeq).toBe(2);
    expect(fs.existsSync(s1.runDir)).toBe(true);
  });

  it('jtl 缺失但控制台有 summary：success + metricsSource console + ConsolePartial', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const summaryLine = 'summary = 12 in 00:00:03 = 4.00/s Avg: 120 Min: 80 Max: 400 Err: 1 (8.33%)';
    const bat = makeFakeJmeter(root, { lines: ['Starting standalone test', summaryLine], exitCode: 0 });
    const runner = makeRunner();
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c.hooks);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('success');
    expect(done.ok).toBe(true);
    expect(done.statsFrom).toBe('console');
    expect(done.stats).toEqual({ ...parseSummary(summaryLine), fromConsole: true });
    expect(done.metricsSource).toBe('console');
    expect(done.jtlPath).toBe('');
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.status).toBe('success');
    expect(rj.error).toBeNull();
    expect(rj.metricsSource).toBe('console');
    expect(rj.artifacts.jtl).toBe('');
    expect(rj.artifacts.log).toBe(done.logPath);
    expect(rj.metrics).toEqual({
      samples: 12, errors: 1, errorPct: 8.33, avg: 120, min: 80, max: 400, tps: 4,
      spanMs: null, p50: null, p90: null, p95: null, p99: null,
      byLabel: [], truncated: false, omitted: false,
    });
  });

  it('invalid：exit 0 但无 jtl 且无 summary → status invalid + error{stage:parse,code:NO_METRICS}', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { lines: ['nothing useful here'], exitCode: 0 });
    const runner = makeRunner();
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c.hooks);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('invalid');
    expect(done.ok).toBe(false);
    expect(done.code).toBe(0);
    expect(done.stats).toBeNull();
    expect(done.statsFrom).toBe('');
    expect(done.metricsSource).toBe('');
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.status).toBe('invalid');
    expect(rj.exitCode).toBe(0);
    expect(rj.metrics).toBeNull();
    expect(rj.metricsSource).toBe('');
    expect(rj.error).toMatchObject({ stage: 'parse', code: 'NO_METRICS' });
    expect(typeof rj.error.message).toBe('string');
  });

  it('failed：JMeter 退出码非 0 → status failed + error{stage:run,code:JMETER_EXIT_NONZERO}，metrics 不解析', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: JTL_OK, exitCode: 1, lines: ['boom'] });
    const runner = makeRunner();
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c.hooks);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('failed');
    expect(done.ok).toBe(false);
    expect(done.code).toBe(1);
    expect(done.stats).toBeNull();
    expect(done.statsFrom).toBe('');
    expect(done.metricsSource).toBe('');
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.status).toBe('failed');
    expect(rj.exitCode).toBe(1);
    expect(rj.metrics).toBeNull();
    expect(rj.metricsSource).toBe('');
    expect(rj.error).toMatchObject({ stage: 'run', code: 'JMETER_EXIT_NONZERO' });
    expect(rj.error.message).toContain('1');
    expect(rj.artifacts.jtl).toBe(started.jtlPath);
    expect(runner.status()).toBeNull();
  });

  it('超过 4000 行：jmeter.log 仍完整落盘（不被环形缓冲截断）', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: JTL_OK, manyLines: 4100, exitCode: 0 });
    const runner = makeRunner();
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c.hooks);
    const done = await withTimeout(c.done, 20000);
    expect(done.status).toBe('success');
    const log = fs.readFileSync(path.join(started.runDir, 'jmeter.log'), 'utf8');
    const flood = log.split(/\r?\n/).filter((l) => l.startsWith('FLOOD-'));
    expect(flood.length).toBe(4100);
    expect(log).toContain('FLOOD-000001');
    expect(log).toContain('FLOOD-004100');
  }, 30000);
});

describeWin('perf-runner · stop 杀进程树 / 忙碌 / 错误分支', () => {
  it('stop：杀进程树并记 interrupted；status 运行中可见、结束后 null；空跑 stop 返回 ok:false', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { sleepMs: 30000, lines: ['READY-TO-STOP'], pidFile: 'sleep-pid.txt' });
    const runner = makeRunner();
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c.hooks);
    await waitFor(() => c.lines.some((x) => x.line === 'READY-TO-STOP'));

    // 运行中：run.json 初版是 running（ownerPid=写者 pid、endedAt/exitCode null、saved false、artifacts 全空）
    const running: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(running.status).toBe('running');
    expect(running.ownerPid).toBe(process.pid);
    expect(running.exitCode).toBeNull();
    expect(running.endedAt).toBeNull();
    expect(running.durationMs).toBeNull();
    expect(running.metrics).toBeNull();
    expect(running.metricsSource).toBe('');
    expect(running.saved).toBe(false);
    expect(running.error).toBeNull();
    expect(running.artifacts).toEqual({
      dir: '', jtl: '', log: '', engineLog: '', report: '', summary: '', compareMd: '', metricsCsv: '',
    });

    const st = runner.status() as any;
    expect(st).toMatchObject({
      runId: started.runId, seq: 1, runDir: started.runDir,
      jtlPath: started.jtlPath, reportDir: '', trial: false,
    });
    expect(typeof st.startedAt).toBe('string');

    expect(runner.stop()).toEqual({ ok: true });
    const done = await withTimeout(c.done, 10000);
    expect(done.status).toBe('interrupted');
    expect(done.ok).toBe(false);
    expect(runner.status()).toBeNull();
    expect(runner.stop()).toEqual({ ok: false, error: '当前没有正在运行的任务' });

    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.status).toBe('interrupted');
    expect(rj.error).toEqual({ stage: 'run', code: 'INTERRUPTED', message: '被用户停止' });
    expect(rj.endedAt).toBe(new Date(rj.endedAt).toISOString());
    expect(rj.ownerPid).toBe(0);

    // 杀的是进程树：假 JMeter 的 node 子进程不再存活
    const pidFile = path.join(path.dirname(bat), 'sleep-pid.txt');
    const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(childPid).toBeGreaterThan(0);
    await waitFor(() => !isAlivePid(childPid), 4000);
    expect(isAlivePid(childPid)).toBe(false);
  }, 30000);

  it('busy：已有运行中再 run → reject E_BUSY（exitCode 4）', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { sleepMs: 30000, lines: ['READY-TO-STOP'] });
    const runner = makeRunner();
    const c = collectDone();
    await runner.run({ jmxPath, outDir, jmeterPath: bat }, c.hooks);
    await waitFor(() => c.lines.some((x) => x.line === 'READY-TO-STOP'));
    const err = await rejectOf(runner.run({ jmxPath, outDir, jmeterPath: bat }));
    expect(err.code).toBe('E_BUSY');
    expect(err.exitCode).toBe(4);
    expect(runner.stop()).toEqual({ ok: true });
    const done = await withTimeout(c.done, 10000);
    expect(done.status).toBe('interrupted');
  }, 30000);

  it('缺环境（无可用 Java）→ E_ENV_NO_JAVA（exitCode 3），不分配序号/不建 run 目录', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { exitCode: 0 });
    const runner = makeRunner({
      env: {
        detectJava: async () => fakeJavaProbe({
          ok: false, home: '', exe: '', version: '', versionText: '', source: '', envHome: 'E:\\dead-jdk', envHomeOk: false, javaMajor: 0,
          candidates: [{ home: 'E:\\dead-jdk', source: 'env', error: '执行 java -version 失败（可能已卸载/损坏）' }],
        }),
        detectJmeter: async () => fakeJmeterProbe(),
      },
    });
    const err = await rejectOf(runner.run({ jmxPath, outDir, jmeterPath: bat }));
    expect(err.code).toBe('E_ENV_NO_JAVA');
    expect(err.exitCode).toBe(3);
    expect(err.message).toContain('没有找到能用的 Java');
    expect(err.message).toContain('JAVA_HOME=E:\\dead-jdk');
    expect(fs.readdirSync(outDir)).toEqual([]);
    expect(runner.status()).toBeNull();
  });

  it('校验失败：脚本不存在 / 非 .jmx / JMeter 不存在 / 输出目录不存在 → E_VALIDATE（exitCode 4），不建 run 目录', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const txtPath = path.join(root, 'note.txt');
    fs.writeFileSync(txtPath, 'x', 'utf8');
    const bat = makeFakeJmeter(root, { exitCode: 0 });
    const runner = makeRunner();

    const e1 = await rejectOf(runner.run({ jmxPath: path.join(root, 'nope.jmx'), outDir, jmeterPath: bat }));
    expect(e1.code).toBe('E_VALIDATE');
    expect(e1.exitCode).toBe(4);
    expect(e1.message).toContain('脚本不存在');

    const e2 = await rejectOf(runner.run({ jmxPath: txtPath, outDir, jmeterPath: bat }));
    expect(e2.code).toBe('E_VALIDATE');
    expect(e2.exitCode).toBe(4);
    expect(e2.message).toContain('.jmx');

    const e3 = await rejectOf(runner.run({ jmxPath, outDir, jmeterPath: path.join(root, 'no-jmeter.bat') }));
    expect(e3.code).toBe('E_VALIDATE');
    expect(e3.exitCode).toBe(4);
    expect(e3.message).toContain('JMeter 不存在');

    const e4 = await rejectOf(runner.run({ jmxPath, outDir: path.join(root, 'no-such-out'), jmeterPath: bat }));
    expect(e4.code).toBe('E_VALIDATE');
    expect(e4.exitCode).toBe(4);
    expect(e4.message).toContain('输出目录不存在');

    expect(fs.readdirSync(outDir)).toEqual([]);
  });

  it('jmeterPath 缺省且环境兜底探测不到 → E_ENV_NO_JMETER（exitCode 3），不建 run 目录', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const runner = makeRunner({
      env: {
        detectJava: async () => fakeJavaProbe(),
        detectJmeter: async () => fakeJmeterProbe({ ok: false, path: '', version: '', source: '', error: '未找到 JMeter' }),
      },
    });
    const err = await rejectOf(runner.run({ jmxPath, outDir }));
    expect(err.code).toBe('E_ENV_NO_JMETER');
    expect(err.exitCode).toBe(3);
    expect(fs.readdirSync(outDir)).toEqual([]);
  });

  it('序号分配失败（脚本目录被同名文件占位）→ E_SEQ（exitCode 8），不 spawn', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { exitCode: 0 });
    // 让 <outDir>/<scriptKey> 位置是一个普通文件 → allocateSeq 的 mkdir 失败
    fs.writeFileSync(path.join(outDir, scriptKeyOf(path.resolve(jmxPath))), 'blocker', 'utf8');
    const runner = makeRunner();
    const err = await rejectOf(runner.run({ jmxPath, outDir, jmeterPath: bat }));
    expect(err.code).toBe('E_SEQ');
    expect(err.exitCode).toBe(8);
    expect(err.message).toContain('序号分配失败');
    expect(runner.status()).toBeNull();
    expect(fs.readdirSync(outDir)).toEqual([scriptKeyOf(path.resolve(jmxPath))]);
  });

  it('spawn 同步抛错 → reject E_SPAWN（exitCode 3），run.json 回写 aborted + error{stage:spawn}，不调 onDone', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { exitCode: 0 });
    const runner = makeRunner({
      spawn: () => { throw new Error('boom-spawn'); },
      env: { detectJava: async () => fakeJavaProbe(), detectJmeter: async () => fakeJmeterProbe() },
    });
    const c = collectDone();
    const err = await rejectOf(runner.run({ jmxPath, outDir, jmeterPath: bat }, c.hooks));
    expect(err.code).toBe('E_SPAWN');
    expect(err.exitCode).toBe(3);
    expect(err.message).toContain('boom-spawn');
    expect(runner.status()).toBeNull();
    const runDir = firstRunDir(outDir);
    const rj: any = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
    expect(rj.status).toBe('aborted');
    expect(rj.exitCode).toBeNull();
    expect(rj.ownerPid).toBe(0);
    expect(rj.error).toMatchObject({ stage: 'spawn' });
    expect(rj.error.message).toContain('boom-spawn');
    expect(c.doneCount()).toBe(0);
  });

  it('spawn 异步 error → status aborted + error{stage:spawn}，onDone 只调一次', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { exitCode: 0 });
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = 4242;
    child.kill = () => true;
    const runner = makeRunner({
      spawn: () => child,
      env: { detectJava: async () => fakeJavaProbe(), detectJmeter: async () => fakeJmeterProbe() },
    });
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c.hooks);
    child.emit('error', new Error('spawn EACCES'));
    child.emit('close', 1, null);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('aborted');
    expect(done.ok).toBe(false);
    expect(done.code).toBeNull();
    expect(done.stats).toBeNull();
    expect(c.doneCount()).toBe(1);
    expect(runner.status()).toBeNull();
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.status).toBe('aborted');
    expect(rj.exitCode).toBeNull();
    expect(rj.error).toMatchObject({ stage: 'spawn' });
    expect(rj.error.message).toContain('spawn EACCES');
    expect(rj.ownerPid).toBe(0);
  });

  it('code===null（进程被外部终止）→ status aborted + error{stage:run,code:ABORTED}', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { exitCode: 0 });
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = 4243;
    child.kill = () => true;
    const runner = makeRunner({
      spawn: () => child,
      env: { detectJava: async () => fakeJavaProbe(), detectJmeter: async () => fakeJmeterProbe() },
    });
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c.hooks);
    child.emit('close', null, 'SIGKILL');
    const done = await withTimeout(c.done);
    expect(done.status).toBe('aborted');
    expect(done.ok).toBe(false);
    expect(done.code).toBeNull();
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.status).toBe('aborted');
    expect(rj.exitCode).toBeNull();
    expect(rj.error).toMatchObject({ stage: 'run', code: 'ABORTED' });
  });
});

describe('perf-runner · readLoadParams', () => {
  const SAMPLE = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.4.3">',
    '  <hashTree>',
    '    <TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="t" enabled="true"/>',
    '    <hashTree>',
    '      <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="tg" enabled="true">',
    '        <stringProp name="ThreadGroup.num_threads">${__P(threads,200)}</stringProp>',
    '        <stringProp name="ThreadGroup.ramp_time">5</stringProp>',
    '        <boolProp name="ThreadGroup.scheduler">true</boolProp>',
    '        <stringProp name="ThreadGroup.duration">60</stringProp>',
    '        <stringProp name="LoopController.loops">${__P(loops,10)}</stringProp>',
    '      </ThreadGroup>',
    '      <hashTree>',
    '        <SyncTimer guiclass="TestBeanGUI" testclass="SyncTimer" testname="集合点" enabled="true">',
    '          <intProp name="groupSize">50</intProp>',
    '          <longProp name="timeoutInMs">0</longProp>',
    '        </SyncTimer>',
    '        <hashTree/>',
    '      </hashTree>',
    '      <SetupThreadGroup guiclass="SetupThreadGroupGui" testclass="SetupThreadGroup" testname="setup" enabled="true">',
    '        <stringProp name="ThreadGroup.num_threads">1</stringProp>',
    '      </SetupThreadGroup>',
    '      <hashTree/>',
    '      <PostThreadGroup guiclass="PostThreadGroupGui" testclass="PostThreadGroup" testname="teardown" enabled="true">',
    '        <stringProp name="ThreadGroup.num_threads">1</stringProp>',
    '      </PostThreadGroup>',
    '      <hashTree/>',
    '    </hashTree>',
    '  </hashTree>',
    '</jmeterTestPlan>',
  ].join('\n');

  it('完整样本：__P 默认值 / ramp_time / scheduler+duration / SyncTimer groupSize / Setup·TearDown', () => {
    const p = readLoadParams(SAMPLE);
    expect(p).toEqual({
      threadsDefault: 200, loopsDefault: 10, rampUpSec: 5, durationSec: 60,
      syncTimer: true, syncGroupSize: 50, supportsThreads: true, supportsLoops: true,
      hasSetUp: true, hasTearDown: true,
    });
  });

  it('与 jmxScene.extractJmxScene 同源对拍（threads / loops / rampUpSec / syncTimer）', () => {
    const p = readLoadParams(SAMPLE);
    const sc = extractJmxScene(SAMPLE);
    expect(p.threadsDefault).toBe(sc.threads);
    expect(p.loopsDefault).toBe(sc.loops);
    expect(p.rampUpSec).toBe(sc.rampUpSec);
    expect(p.syncTimer).toBe(sc.syncTimer);
  });

  it('scheduler=false → durationSec null；注释里的属性与 __P 不计；loops=-1 保留', () => {
    const xml = [
      '<jmeterTestPlan><hashTree><ThreadGroup>',
      '<stringProp name="ThreadGroup.num_threads">20</stringProp>',
      '<stringProp name="ThreadGroup.ramp_time">0</stringProp>',
      '<boolProp name="ThreadGroup.scheduler">false</boolProp>',
      '<stringProp name="ThreadGroup.duration">30</stringProp>',
      '<stringProp name="LoopController.loops">-1</stringProp>',
      '</ThreadGroup>',
      '<!-- <stringProp name="ThreadGroup.num_threads">999</stringProp> <SyncTimer/> -->',
      '<hashTree/></hashTree></jmeterTestPlan>',
    ].join('\n');
    const p = readLoadParams(xml);
    expect(p).toEqual({
      threadsDefault: 20, loopsDefault: -1, rampUpSec: 0, durationSec: null,
      syncTimer: false, syncGroupSize: null, supportsThreads: false, supportsLoops: false,
      hasSetUp: false, hasTearDown: false,
    });
    const p2 = readLoadParams('<jmeterTestPlan><!-- ${__P(threads,1)} ${__P(loops,1)} --><hashTree/></jmeterTestPlan>');
    expect(p2.supportsThreads).toBe(false);
    expect(p2.supportsLoops).toBe(false);
  });

  it('空 / 垃圾输入 → 全 null / false，不抛', () => {
    for (const bad of ['', '   ', 'not xml at all', null, undefined]) {
      const p = readLoadParams(bad as any);
      expect(p).toEqual({
        threadsDefault: null, loopsDefault: null, rampUpSec: null, durationSec: null,
        syncTimer: false, syncGroupSize: null, supportsThreads: false, supportsLoops: false,
        hasSetUp: false, hasTearDown: false,
      });
    }
  });
});

describe('perf-runner · inspectScript', () => {
  it('读前 4MB 抽 supportsThreads/supportsLoops 与数据文件检查（缺失→warning，就位→空串）', () => {
    const root = tmpRoot();
    const jmx = path.join(root, 's.jmx');
    fs.writeFileSync(jmx, [
      '<jmeterTestPlan><hashTree><ThreadGroup>',
      '<stringProp name="ThreadGroup.num_threads">${__P(threads,5)}</stringProp>',
      '<stringProp name="LoopController.loops">${__P(loops,2)}</stringProp>',
      '<stringProp name="filename">missing-data.csv</stringProp>',
      '</ThreadGroup><hashTree/></hashTree></jmeterTestPlan>',
    ].join('\n'), 'utf8');
    const r = inspectScript(jmx) as any;
    expect(r.ok).toBe(true);
    expect(r.supportsThreads).toBe(true);
    expect(r.supportsLoops).toBe(true);
    expect(r.error).toBe('');
    expect(r.datasets.length).toBe(1);
    expect(r.datasets[0]).toMatchObject({ file: 'missing-data.csv', exists: false });
    expect(r.datasetWarning).toContain('missing-data.csv');

    fs.writeFileSync(path.join(root, 'missing-data.csv'), 'a,b\n1,2\n', 'utf8');
    const okRes = inspectScript(jmx) as any;
    expect(okRes.datasets[0].exists).toBe(true);
    expect(okRes.datasetWarning).toBe('');
  });

  it('脚本不存在：ok:false + error，不抛', () => {
    const r = inspectScript(path.join(tmpRoot(), 'nope.jmx')) as any;
    expect(r.ok).toBe(false);
    expect(typeof r.error).toBe('string');
    expect(r.error.length).toBeGreaterThan(0);
    expect(r.datasets).toEqual([]);
  });
});

describeWin('perf-runner · preflight', () => {
  it('一次列全：缺 JDK + 缺 jmx + 缺 jmeter + outDir 为空 → ok:false，错误项各有 code', async () => {
    const root = tmpRoot();
    const missing = path.join(root, 'nope.jmx');
    const res = await preflight(
      { jmxPath: missing, outDir: '', jmeterPath: path.join(root, 'no-jmeter.bat') },
      { env: { JAVA_HOME: '', PATH: SYS32 }, scanJavaHomes: [] },
    );
    expect(res.ok).toBe(false);
    const errCodes = res.items.filter((x: any) => x.level === 'error').map((x: any) => x.code);
    expect(errCodes).toEqual(expect.arrayContaining(['jmeter', 'jmx', 'java', 'outDir']));
    for (const it of res.items) {
      if (it.level === 'error') {
        expect(typeof it.message).toBe('string');
        expect(it.message.length).toBeGreaterThan(0);
      }
    }
  });

  it('环境齐全 + 脚本支持覆盖 + 数据文件就位：ok:true；集合点 groupSize 与线程数不一致 → sync-timer warn', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jdk = makeFakeJdk(root);
    const bat = makeFakeJmeter(root, { exitCode: 0 });
    const jmx = path.join(root, 'good.jmx');
    fs.writeFileSync(jmx, [
      '<jmeterTestPlan><hashTree><ThreadGroup>',
      '<stringProp name="ThreadGroup.num_threads">${__P(threads,5)}</stringProp>',
      '<stringProp name="LoopController.loops">${__P(loops,2)}</stringProp>',
      '<stringProp name="filename">data.csv</stringProp>',
      '</ThreadGroup>',
      '<hashTree><SyncTimer guiclass="TestBeanGUI" testclass="SyncTimer" testname="集合点" enabled="true">',
      '<intProp name="groupSize">4</intProp><longProp name="timeoutInMs">0</longProp></SyncTimer><hashTree/></hashTree>',
      '</hashTree></jmeterTestPlan>',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(root, 'data.csv'), 'a,b\n1,2\n', 'utf8');
    const res = await preflight(
      { jmxPath: jmx, outDir, jmeterPath: bat, javaHome: jdk, threads: 50, loops: 10 },
      { env: { JAVA_HOME: '', PATH: SYS32 }, scanJavaHomes: [] },
    );
    expect(res.ok).toBe(true);
    expect(res.items.filter((x: any) => x.level === 'error')).toEqual([]);
    expect(res.items.some((x: any) => x.code === 'sync-timer' && x.level === 'warn')).toBe(true);
    expect(res.items.some((x: any) => x.code === 'override')).toBe(false);
  });

  it('缺数据文件 → datasets error；线程数覆盖不生效 → override warn', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jdk = makeFakeJdk(root);
    const bat = makeFakeJmeter(root, { exitCode: 0 });
    const jmx = path.join(root, 'bad.jmx');
    fs.writeFileSync(jmx, [
      '<jmeterTestPlan><hashTree><ThreadGroup>',
      '<stringProp name="ThreadGroup.num_threads">10</stringProp>',
      '<stringProp name="LoopController.loops">2</stringProp>',
      '<stringProp name="filename">missing.csv</stringProp>',
      '</ThreadGroup><hashTree/></hashTree></jmeterTestPlan>',
    ].join('\n'), 'utf8');
    const res = await preflight(
      { jmxPath: jmx, outDir, jmeterPath: bat, javaHome: jdk, threads: 50 },
      { env: { JAVA_HOME: '', PATH: SYS32 }, scanJavaHomes: [] },
    );
    expect(res.ok).toBe(false);
    expect(res.items.some((x: any) => x.level === 'error' && x.code === 'datasets' && x.message.includes('missing.csv'))).toBe(true);
    expect(res.items.some((x: any) => x.level === 'warn' && x.code === 'override' && x.message.includes('threads'))).toBe(true);
  });
});

describe('perf-runner · 纯 Node 约束与工具', () => {
  it('源码不含 require(\'electron\') / require(\'./ipc-*\') / require(\'./main\') / webContents', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'electron', 'perf-runner.js'), 'utf8');
    expect(/require\s*\(\s*['"]electron['"]\s*\)/.test(src)).toBe(false);
    expect(/require\s*\(\s*['"]\.\/(?:ipc-|main\b)/.test(src)).toBe(false);
    expect(/\.webContents\b/.test(src)).toBe(false);
    expect(/\.send\s*\(/.test(src)).toBe(false);
  });

  it('isAlivePid：当前进程存活；0 / 负数 / 不存在的 pid 判死', () => {
    expect(isAlivePid(process.pid)).toBe(true);
    expect(isAlivePid(0)).toBe(false);
    expect(isAlivePid(-1)).toBe(false);
    expect(isAlivePid(2147483646)).toBe(false);
  });
});

describeWin('perf-runner · 自动比对（M2-B：退出后 pickBaseline → compareRuns → 终版 compare）', () => {
  it('AC-12 连续两次 run（40 样本 jtl ≥30）：第二次 compare.baselineRunId 指第一次、verdict=improved/提升，快照字段齐全；首次无基线 compare=null', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: makeJtl40(10, 100), exitCode: 0, lines: ['Starting standalone test'] });
    const runner = makeRunner();

    const c1 = collectDone();
    const s1: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c1.hooks);
    const d1: any = await withTimeout(c1.done);
    expect(d1.status).toBe('success');
    expect(d1.seq).toBe(1);
    expect(d1.compare).toBeNull(); // 首次无基线：不计算（compare 为 null）
    const rj1: any = JSON.parse(fs.readFileSync(s1.runJsonPath, 'utf8'));
    expect(rj1.compare).toBeNull();

    // 第二次：更短的 span（tps 提升）+ 更低的耗时（p95 改善），错误率不变（2/40=5%）
    setScenario(bat, { writeJtl: true, jtl: makeJtl40(5, 90), exitCode: 0, lines: ['Starting standalone test'] });
    const c2 = collectDone();
    const s2: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c2.hooks);
    const d2: any = await withTimeout(c2.done);
    expect(d2.status).toBe('success');
    expect(d2.seq).toBe(2);
    const rj2: any = JSON.parse(fs.readFileSync(s2.runJsonPath, 'utf8'));

    expect(d2.compare).toBeTruthy();
    expect(d2.compare).toEqual(rj2.compare);
    const cmp = rj2.compare;
    expect(cmp.ruleVersion).toBe(1);
    expect(cmp.baselineRunId).toBe(d1.runId);
    expect(cmp.baselineSeq).toBe(1);
    expect(cmp.baselineLocked).toBe(false);
    expect(cmp.baselineFallback).toBe(false);
    expect(cmp.comparable).toBe(true);
    expect(cmp.reasons).toEqual([]);
    expect(cmp.verdict).toBe('improved');
    expect(cmp.verdictLabel).toBe('提升');
    expect(typeof cmp.verdictReason).toBe('string');
    expect(cmp.verdictReason).toContain('#001');
    expect(cmp.thresholds).toEqual(DEFAULT_THRESHOLDS);
    expect(Array.isArray(cmp.deltas)).toBe(true);
    expect(cmp.deltas.length).toBe(11);
    expect(cmp.deltas.find((d: any) => d.metric === 'tps').verdict).toBe('better');
    expect(cmp.deltas.find((d: any) => d.metric === 'p95').verdict).toBe('better');
    expect(cmp.deltas.find((d: any) => d.metric === 'errorPct')).toMatchObject({ deltaPp: 0, verdict: 'flat' });
    expect(cmp.computedAt).toBe(rj2.endedAt);
    expect(cmp.baselineRunId).not.toBe(d2.runId);
    // 首次运行的 run.json 不因为后来出现新记录而被改写
    expect((JSON.parse(fs.readFileSync(s1.runJsonPath, 'utf8')) as any).compare).toBeNull();
  }, 30000);

  it('AC-13 换脚本不跨脚本比：同一 outDir 先跑 a.jmx 再跑 b.jmx → b 的 compare 为 null、baselineRunId 不指向 a', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxA = writeJmx(root, 'a.jmx');
    const jmxB = writeJmx(root, 'b.jmx');
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: makeJtl40(10, 100), exitCode: 0, lines: ['ok'] });
    const runner = makeRunner();

    const cA = collectDone();
    const sA: any = await runner.run({ jmxPath: jmxA, outDir, jmeterPath: bat }, cA.hooks);
    const dA: any = await withTimeout(cA.done);
    expect(dA.status).toBe('success');
    expect(dA.compare).toBeNull();

    const cB = collectDone();
    const sB: any = await runner.run({ jmxPath: jmxB, outDir, jmeterPath: bat }, cB.hooks);
    const dB: any = await withTimeout(cB.done);
    expect(dB.status).toBe('success');
    expect(dB.compare).toBeNull();
    const rjB: any = JSON.parse(fs.readFileSync(sB.runJsonPath, 'utf8'));
    expect(rjB.compare).toBeNull();
    // 两个脚本各自独立的 <outDir>/<scriptKey>/001
    expect(path.basename(sB.runDir)).toBe('001');
    expect(path.basename(sA.runDir)).toBe('001');
    expect(path.resolve(path.dirname(sB.runDir))).toBe(path.resolve(outDir, scriptKeyOf(path.resolve(jmxB))));
    expect(path.resolve(path.dirname(sA.runDir))).toBe(path.resolve(outDir, scriptKeyOf(path.resolve(jmxA))));
    expect(sB.runDir).not.toBe(sA.runDir);
    expect(rjB.compare == null || rjB.compare.baselineRunId !== dA.runId).toBe(true);
  }, 30000);

  it('锁定基线生效：lockBaseline(run1) 后第三次 run 以 run1 为基线（baselineLocked=true，不被 run2 顶替）', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: makeJtl40(10, 100), exitCode: 0, lines: ['ok'] });
    const runner = makeRunner();

    const c1 = collectDone();
    const s1: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c1.hooks);
    const d1: any = await withTimeout(c1.done);
    expect(d1.status).toBe('success');

    setScenario(bat, { writeJtl: true, jtl: makeJtl40(5, 90), exitCode: 0, lines: ['ok'] });
    const c2 = collectDone();
    const s2: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c2.hooks);
    const d2: any = await withTimeout(c2.done);
    expect(d2.status).toBe('success');
    const rj2: any = JSON.parse(fs.readFileSync(s2.runJsonPath, 'utf8'));
    expect(rj2.compare.baselineRunId).toBe(d1.runId);
    expect(rj2.compare.baselineLocked).toBe(false);

    // 锁定 run1 为基线（同 scriptKey 的 index.json）
    const sr = scriptRootOf(outDir, scriptKeyOf(path.resolve(jmxPath)));
    lockBaseline(sr, d1.runId, 1);

    // 第三次与 run1 相同的 jtl：若被 run2 顶替会得到 degraded；锁定后应对比 run1 → flat
    setScenario(bat, { writeJtl: true, jtl: makeJtl40(10, 100), exitCode: 0, lines: ['ok'] });
    const c3 = collectDone();
    const s3: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c3.hooks);
    const d3: any = await withTimeout(c3.done);
    expect(d3.status).toBe('success');
    expect(d3.seq).toBe(3);
    const rj3: any = JSON.parse(fs.readFileSync(s3.runJsonPath, 'utf8'));
    expect(d3.compare).toEqual(rj3.compare);
    const cmp = rj3.compare;
    expect(cmp.baselineRunId).toBe(d1.runId);
    expect(cmp.baselineSeq).toBe(1);
    expect(cmp.baselineLocked).toBe(true);
    expect(cmp.baselineFallback).toBe(false);
    expect(cmp.comparable).toBe(true);
    expect(cmp.verdict).toBe('flat');
    expect(cmp.verdictLabel).toBe('基本持平');
    expect(cmp.baselineRunId).not.toBe(d2.runId);
  }, 30000);

  it('坏记录不阻断：corrupt run.json 被跳过、畸形记录不可比被回退，仍完成 compare 并指向有效基线', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: makeJtl40(10, 100), exitCode: 0, lines: ['ok'] });
    const runner = makeRunner();

    const c1 = collectDone();
    const s1: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c1.hooks);
    const d1: any = await withTimeout(c1.done);
    expect(d1.status).toBe('success');

    // 坏记录 1：损坏的 run.json（JSON 解析失败 → listRunRecords 跳过）
    const sr = scriptRootOf(outDir, scriptKeyOf(path.resolve(jmxPath)));
    fs.mkdirSync(path.join(sr, '002'), { recursive: true });
    fs.writeFileSync(path.join(sr, '002', 'run.json'), '{broken', 'utf8');
    // 坏记录 2：可解析但字段缺失的畸形记录（compareRuns 判不可比 → pickBaseline 回退）
    fs.mkdirSync(path.join(sr, '003'), { recursive: true });
    fs.writeFileSync(path.join(sr, '003', 'run.json'), JSON.stringify({ schema: 1, runId: 'r-bad', seq: 3, status: 'success' }), 'utf8');

    setScenario(bat, { writeJtl: true, jtl: makeJtl40(5, 90), exitCode: 0, lines: ['ok'] });
    const c2 = collectDone();
    const s2: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c2.hooks);
    const d2: any = await withTimeout(c2.done);
    expect(d2.status).toBe('success');
    expect(d2.ok).toBe(true);
    expect(d2.seq).toBe(4); // 002/003 已被占位，本次落 004
    const rj2: any = JSON.parse(fs.readFileSync(s2.runJsonPath, 'utf8'));
    expect(rj2.error).toBeNull();
    expect(d2.compare).toEqual(rj2.compare);
    const cmp = rj2.compare;
    expect(cmp).toBeTruthy();
    expect(cmp.baselineRunId).toBe(d1.runId);
    expect(cmp.baselineSeq).toBe(1);
    expect(cmp.baselineFallback).toBe(true);
    expect(cmp.comparable).toBe(true);
    expect(cmp.verdict).toBe('improved');
  }, 30000);
});

describeWin('perf-runner · 流式日志与 jtl 聚合（M3-B）', () => {
  it('日志流式链路：100 KB 单行经 splitter 截断成 8192 字节 + TRUNC_SUFFIX 进 onLine / jmeter.log，下一行 AFTER-OK 完整', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const big = 'A'.repeat(100 * 1024);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: JTL_OK, lines: [big, 'AFTER-OK'], exitCode: 0 });
    const runner = makeRunner();
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c.hooks);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('success');
    const expectedTrunc = 'A'.repeat(8192) + TRUNC_SUFFIX;
    expect(c.lines.some((x) => x.line === expectedTrunc)).toBe(true);
    expect(c.lines.some((x) => x.line === 'AFTER-OK')).toBe(true);
    expect(c.lines.some((x) => x.line === big)).toBe(false);
    expect(c.lines.some((x) => x.line.includes('\uFFFD'))).toBe(false);
    const log = fs.readFileSync(path.join(started.runDir, 'jmeter.log'), 'utf8');
    expect(log).toContain(expectedTrunc);
    expect(log).toContain('AFTER-OK');
    expect(log).not.toContain('A'.repeat(8193));
    expect(log).not.toContain('\uFFFD');
    expect(Buffer.byteLength(log, 'utf8')).toBeLessThan(30 * 1024); // 100KB 原行没有整行落盘
  }, 30000);

  it('saveLog=false：不写 jmeter.log，done.logPath/artifacts.log 为空，onLine 仍收到流式行；saved 由 jtl 决定', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: JTL_OK, lines: ['Starting standalone test', 'hello'], exitCode: 0 });
    const runner = makeRunner();
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat, saveLog: false }, c.hooks);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('success');
    expect(done.logPath).toBe('');
    expect(done.saved).toBe(true);
    expect(c.lines.some((x) => x.line === 'Starting standalone test')).toBe(true);
    expect(fs.existsSync(path.join(started.runDir, 'jmeter.log'))).toBe(false);
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.artifacts.log).toBe('');
    expect(rj.artifacts.jtl).toBe(started.jtlPath);
    expect(rj.saved).toBe(true);
  }, 30000);

  it('日志达上限（注入 logMaxBytes）：写截断提示后停止追加，onLine 不受影响仍收到全部流式行', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: JTL_OK, manyLines: 200, exitCode: 0 });
    const runner = makeRunner({ logMaxBytes: 400 });
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c.hooks);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('success');
    expect(done.logPath).toBe(path.join(started.runDir, 'jmeter.log'));
    const log = fs.readFileSync(path.join(started.runDir, 'jmeter.log'), 'utf8');
    expect(log).toContain('[perf] 日志已截断（达到 100 MB 上限）');
    expect(log).not.toContain('FLOOD-000200');
    expect(Buffer.byteLength(log, 'utf8')).toBeLessThan(1500);
    // onLine 不经过日志文件上限：仍收到最后一行
    expect(c.lines.some((x) => x.line === 'FLOOD-000200')).toBe(true);
  }, 30000);

  it('aggregateJtlFile 成功路径 + onProgress：40 样本 stats/metrics 与 parseJtl/computeMetrics 口径一致，onProgress 收到 phase:parse', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const jtl = makeJtl40(10, 100);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl, lines: ['Starting standalone test'], exitCode: 0 });
    const runner = makeRunner();
    const lines: any[] = [];
    const progress: any[] = [];
    let resolveDone!: (d: any) => void;
    const doneP = new Promise<any>((r) => { resolveDone = r; });
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, {
      onLine: (stream, line) => lines.push({ stream, line }),
      onProgress: (p) => progress.push(p),
      onDone: (d) => resolveDone(d),
    });
    const done = await withTimeout(doneP);
    expect(done.status).toBe('success');
    expect(done.statsFrom).toBe('jtl');
    expect(done.stats).toEqual(parseJtl(jtl));
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.metrics).toEqual({ ...computeMetrics(parseJtlRows(jtl)!.rows), omitted: false });
    expect(rj.metricsSource).toBe('jtl');
    expect(rj.metrics.samples).toBe(40);
    expect(rj.metrics.errors).toBe(2);
    expect(rj.metrics.omitted).toBe(false);
    expect(progress.length).toBeGreaterThanOrEqual(1);
    expect(progress.every((p) => p.phase === 'parse')).toBe(true);
    expect(progress.some((p) => typeof p.lines === 'number' && p.lines > 0 && typeof p.bytes === 'number' && p.bytes > 0)).toBe(true);
    expect(progress[progress.length - 1].lines).toBeGreaterThanOrEqual(41); // 表头 + 40 行
    expect(progress[progress.length - 1].bytes).toBeGreaterThan(1000);
    expect(lines.some((x) => x.line === 'Starting standalone test')).toBe(true);
  }, 30000);

  it('jtl 超 bytes 闸门（注入 jtlMaxBytes）：status success / error null / metrics 恰为 {omitted:true,omittedReason:bytes} / metricsSource "" / done.omitted={reason:bytes}', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: JTL_OK, lines: ['Starting standalone test'], exitCode: 0 });
    const runner = makeRunner({ jtlMaxBytes: 256 });
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c.hooks);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('success');
    expect(done.ok).toBe(true);
    expect(done.code).toBe(0);
    expect(done.stats).toBeNull();
    expect(done.statsFrom).toBe('');
    expect(done.metricsSource).toBe('');
    expect(done.omitted).toEqual({ reason: 'bytes' });
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.status).toBe('success');
    expect(rj.error).toBeNull();
    expect(rj.metrics).toEqual({ omitted: true, omittedReason: 'bytes' });
    expect(Object.keys(rj.metrics).sort()).toEqual(['omitted', 'omittedReason']);
    expect(rj.metricsSource).toBe('');
    expect(rj.saved).toBe(true);
    expect(fs.existsSync(started.jtlPath)).toBe(true);
    expect(fs.existsSync(done.logPath)).toBe(true);
  }, 30000);

  it('jtl 超 rows 闸门（注入 jtlMaxRows:4，JTL_OK 共 5 行）：status success / error null / metrics {omitted:true,omittedReason:rows} / done.omitted={reason:rows}', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: JTL_OK, lines: ['Starting standalone test'], exitCode: 0 });
    const runner = makeRunner({ jtlMaxRows: 4 });
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c.hooks);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('success');
    expect(done.ok).toBe(true);
    expect(done.stats).toBeNull();
    expect(done.metricsSource).toBe('');
    expect(done.omitted).toEqual({ reason: 'rows' });
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.status).toBe('success');
    expect(rj.error).toBeNull();
    expect(rj.metrics).toEqual({ omitted: true, omittedReason: 'rows' });
    expect(rj.metricsSource).toBe('');
  }, 30000);

  it('jtl 存在但流式解析失败（unparsable）+ 控制台有 summary → 回退 summary collector：success/console/ConsolePartial，omitted null', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const summaryLine = 'summary = 12 in 00:00:03 = 4.00/s Avg: 120 Min: 80 Max: 400 Err: 1 (8.33%)';
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: 'not a jtl at all\n', lines: ['Starting standalone test', summaryLine], exitCode: 0 });
    const runner = makeRunner();
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c.hooks);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('success');
    expect(done.statsFrom).toBe('console');
    expect(done.metricsSource).toBe('console');
    expect(done.omitted).toBeNull();
    expect(done.stats).toEqual({ ...parseSummary(summaryLine), fromConsole: true });
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.status).toBe('success');
    expect(rj.error).toBeNull();
    expect(rj.metricsSource).toBe('console');
    expect(rj.metrics).toMatchObject({ samples: 12, errors: 1, errorPct: 8.33, avg: 120, min: 80, max: 400, tps: 4, spanMs: null, byLabel: [], omitted: false });
    expect(rj.artifacts.jtl).toBe(started.jtlPath); // jtl 文件存在（只是不可解析）
  }, 30000);

  it('jtl 存在但不可解析且无控制台 summary → invalid（不走 omitted 态）：metrics null / metricsSource "" / error{stage:parse,code:NO_METRICS} / done.omitted null', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: 'garbage-not-jtl\n', lines: ['nothing useful here'], exitCode: 0 });
    const runner = makeRunner();
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat }, c.hooks);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('invalid');
    expect(done.ok).toBe(false);
    expect(done.stats).toBeNull();
    expect(done.statsFrom).toBe('');
    expect(done.metricsSource).toBe('');
    expect(done.omitted).toBeNull();
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.status).toBe('invalid');
    expect(rj.metrics).toBeNull();
    expect(rj.metricsSource).toBe('');
    expect(rj.error).toMatchObject({ stage: 'parse', code: 'NO_METRICS' });
  }, 30000);
});

/* ======================= M4-A：preflight 阻断 / trial 试跑 / saveResult·saveLog（AC-46 / AC-49 / AC-05 / AC-06） ======================= */

/** 5 行样本（label=查询）：fail=true → 第 5 行 responseCode 500 失败；false → 全成功 */
function jtl5Rows(fail: boolean): string {
  const header = 'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect';
  const rows = [
    '1000,100,查询,200,OK,TG 1-1,text,true,,0,0,1,1,http://x,0,0,0',
    '1100,110,查询,200,OK,TG 1-1,text,true,,0,0,1,1,http://x,0,0,0',
    '1200,120,查询,200,OK,TG 1-1,text,true,,0,0,1,1,http://x,0,0,0',
    '1300,130,查询,200,OK,TG 1-1,text,true,,0,0,1,1,http://x,0,0,0',
    '1400,300,查询,200,OK,TG 1-1,text,true,,0,0,1,1,http://x,0,0,0',
  ];
  if (fail) rows[4] = '1400,300,查询,500,Fail,TG 1-1,text,false,,0,0,1,1,http://x,0,0,0';
  return [header, ...rows].join('\n') + '\n';
}

function writeJmxWith(root: string, name: string, lines: string[]): string {
  const p = path.join(root, name);
  fs.writeFileSync(p, lines.join('\n'), 'utf8');
  return p;
}

/** 带 SyncTimer(groupSize=4) 的脚本：覆盖 threads=2 时集合点不齐 → 预检只 warn 不阻断 */
function jmxWithSyncTimer(root: string): string {
  return writeJmxWith(root, 'sync.jmx', [
    '<jmeterTestPlan><hashTree><ThreadGroup>',
    '<stringProp name="ThreadGroup.num_threads">${__P(threads,5)}</stringProp>',
    '<stringProp name="LoopController.loops">${__P(loops,2)}</stringProp>',
    '</ThreadGroup>',
    '<hashTree><SyncTimer guiclass="TestBeanGUI" testclass="SyncTimer" testname="集合点" enabled="true">',
    '<intProp name="groupSize">4</intProp></SyncTimer><hashTree/></hashTree>',
    '</hashTree></jmeterTestPlan>',
  ]);
}

/** 引用 missing.csv 的脚本（AC-46 缺 CSV 夹具） */
function jmxWithMissingCsv(root: string, name = 'badcsv.jmx'): string {
  return writeJmxWith(root, name, [
    '<jmeterTestPlan><hashTree><ThreadGroup>',
    '<stringProp name="ThreadGroup.num_threads">${__P(threads,5)}</stringProp>',
    '<stringProp name="LoopController.loops">${__P(loops,2)}</stringProp>',
    '<stringProp name="filename">missing.csv</stringProp>',
    '</ThreadGroup><hashTree/></hashTree></jmeterTestPlan>',
  ]);
}

describeWin('perf-runner · M4-A preflight 阻断（AC-46；错误码按队长裁定 B）', () => {
  it('preflight 一次列全三缺陷（缺 CSV + 无可用 JDK + outDir 不可写）→ ok:false、恰 3 个 error 项各有 code/message/fix；修复后只剩 datasets', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const emptyJdk = path.join(root, 'empty-jdk');
    fs.mkdirSync(emptyJdk, { recursive: true });
    const bat = makeFakeJmeter(root, { exitCode: 0 });
    const jmx = jmxWithMissingCsv(root);
    const denyFs = { constants: fs.constants, accessSync: () => { throw Object.assign(new Error('EACCES: denied'), { code: 'EACCES' }); } };
    const ioBase = { env: { JAVA_HOME: '', PATH: SYS32 }, scanJavaHomes: [], jmeterScanRoots: [] };

    const res: any = await preflight(
      { jmxPath: jmx, outDir, jmeterPath: bat, javaHome: emptyJdk, threads: 2, loops: 1 },
      { ...ioBase, fs: denyFs },
    );
    expect(res.ok).toBe(false);
    const errs = res.items.filter((x: any) => x.level === 'error');
    expect(errs.map((x: any) => x.code).sort()).toEqual(['datasets', 'java', 'outDir']);
    for (const it of errs) {
      expect(typeof it.message).toBe('string');
      expect(it.message.length).toBeGreaterThan(0);
      expect(typeof it.fix).toBe('string');
      expect(it.fix.length).toBeGreaterThan(0);
    }
    expect(errs.find((x: any) => x.code === 'datasets').message).toContain('missing.csv');
    expect(errs.find((x: any) => x.code === 'java').message).toContain('没有找到能用的 Java');
    expect(errs.find((x: any) => x.code === 'outDir').message).toContain('输出目录不可写');

    // 修复 outDir（真实可写）与 JDK（真实假 JDK）→ 只剩 datasets 一项 error
    const jdk = makeFakeJdk(root, 'jdk2');
    const res2: any = await preflight(
      { jmxPath: jmx, outDir, jmeterPath: bat, javaHome: jdk, threads: 2, loops: 1 },
      ioBase,
    );
    expect(res2.ok).toBe(false);
    const errs2 = res2.items.filter((x: any) => x.level === 'error');
    expect(errs2.map((x: any) => x.code)).toEqual(['datasets']);
    expect(errs2[0].message).toContain('missing.csv');
    expect(typeof errs2[0].fix).toBe('string');
  });

  it('AC-46 run()：缺 CSV + 无 JDK + outDir 不可用（父路径是文件）→ reject E_PREFLIGHT/4，err.items 一次列全三项（各有 fix），不分配序号、不 spawn', async () => {
    const root = tmpRoot();
    const bat = makeFakeJmeter(root, { exitCode: 0 });
    const jmx = jmxWithMissingCsv(root);
    const blocker = path.join(root, 'blocker-file');
    fs.writeFileSync(blocker, 'x', 'utf8');
    const outDir = path.join(blocker, 'out'); // 父路径是文件 → outDir 不可用
    let spawnCalls = 0;
    const runner = createPerfRunner({
      loadSettings: () => ({}),
      appVersion: '1.51.1',
      spawn: () => { spawnCalls += 1; throw new Error('should-not-spawn'); },
      env: {
        detectJava: async () => fakeJavaProbe({
          ok: false, home: '', exe: '', version: '', versionText: '', source: '', envHome: 'E:\\dead-jdk', envHomeOk: false, javaMajor: 0, candidates: [],
        }),
        detectJmeter: async () => fakeJmeterProbe(),
      },
    });
    const err = await rejectOf(runner.run({ jmxPath: jmx, outDir, jmeterPath: bat, threads: 2, loops: 1 }));
    expect(err.code).toBe('E_PREFLIGHT');
    expect(err.exitCode).toBe(4);
    expect(err.message).toContain('预检未通过（3 项）');
    expect(Array.isArray(err.items)).toBe(true);
    const errs = err.items.filter((x: any) => x.level === 'error');
    expect(errs.map((x: any) => x.code).sort()).toEqual(['datasets', 'java', 'outDir']);
    for (const it of errs) {
      expect(typeof it.message).toBe('string');
      expect(it.message.length).toBeGreaterThan(0);
      expect(typeof it.fix).toBe('string');
      expect(it.fix.length).toBeGreaterThan(0);
      expect(err.message).toContain(it.message);
      expect(err.message).toContain(it.fix);
    }
    expect(errs.find((x: any) => x.code === 'java').message).toContain('JAVA_HOME=E:\\dead-jdk');
    expect(errs.find((x: any) => x.code === 'datasets').message).toContain('missing.csv');
    expect(errs.find((x: any) => x.code === 'outDir').message).toContain('输出目录');
    // 预检失败发生在分配序号之前：不 spawn、无当前运行、不留任何目录/index
    expect(spawnCalls).toBe(0);
    expect(runner.status()).toBeNull();
    expect(fs.existsSync(outDir)).toBe(false);
    expect(fs.readdirSync(root).sort()).toEqual(['badcsv.jmx', 'blocker-file', 'fake-jmeter'].sort());
  });

  it('单因保留原码且仍带 err.items：缺 Java → E_ENV_NO_JAVA/3；缺省 jmeter 探测不到 → E_ENV_NO_JMETER/3；缺 CSV（新类）→ E_PREFLIGHT/4 且不分配序号', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const bat = makeFakeJmeter(root, { exitCode: 0 });
    const jmxOk = writeJmx(root);

    const rJava = makeRunner({
      env: {
        detectJava: async () => fakeJavaProbe({ ok: false, home: '', exe: '', version: '', versionText: '', source: '', envHome: '', envHomeOk: false, javaMajor: 0, candidates: [] }),
        detectJmeter: async () => fakeJmeterProbe(),
      },
    });
    const eJ = await rejectOf(rJava.run({ jmxPath: jmxOk, outDir, jmeterPath: bat }));
    expect(eJ.code).toBe('E_ENV_NO_JAVA');
    expect(eJ.exitCode).toBe(3);
    expect(Array.isArray(eJ.items)).toBe(true);
    expect(eJ.items.filter((x: any) => x.level === 'error').map((x: any) => x.code)).toEqual(['java']);
    expect(typeof eJ.items.find((x: any) => x.code === 'java').fix).toBe('string');

    const rJm = makeRunner({
      env: {
        detectJava: async () => fakeJavaProbe(),
        detectJmeter: async () => fakeJmeterProbe({ ok: false, path: '', version: '', source: '', error: '未找到 JMeter' }),
      },
    });
    const eM = await rejectOf(rJm.run({ jmxPath: jmxOk, outDir }));
    expect(eM.code).toBe('E_ENV_NO_JMETER');
    expect(eM.exitCode).toBe(3);
    expect(eM.items.filter((x: any) => x.level === 'error').map((x: any) => x.code)).toEqual(['jmeter']);
    expect(eM.message).toContain('没有找到 JMeter');
    expect(typeof eM.items.find((x: any) => x.code === 'jmeter').fix).toBe('string');

    // 缺 CSV（datasets 属新类 error）：即便只有 1 项也走 E_PREFLIGHT/4
    const jmxBad = jmxWithMissingCsv(root, 'only-csv.jmx');
    const rCsv = makeRunner();
    const eC = await rejectOf(rCsv.run({ jmxPath: jmxBad, outDir, jmeterPath: bat }));
    expect(eC.code).toBe('E_PREFLIGHT');
    expect(eC.exitCode).toBe(4);
    expect(eC.message).toContain('预检未通过（1 项）');
    expect(eC.message).toContain('missing.csv');
    expect(eC.items.filter((x: any) => x.level === 'error').map((x: any) => x.code)).toEqual(['datasets']);
    expect(fs.readdirSync(outDir)).toEqual([]);
    expect(rCsv.status()).toBeNull();
  });

  it('sync-timer 不一致只 warn 不阻断：preflight 给 sync-timer warn（无 error），run() 正常 success 并写 run.json', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: JTL_OK, lines: ['ok'], exitCode: 0 });
    const jmx = jmxWithSyncTimer(root);
    const jdk = makeFakeJdk(root);
    const res: any = await preflight(
      { jmxPath: jmx, outDir, jmeterPath: bat, javaHome: jdk, threads: 2, loops: 1 },
      { env: { JAVA_HOME: '', PATH: SYS32 }, scanJavaHomes: [] },
    );
    expect(res.ok).toBe(true);
    expect(res.items.filter((x: any) => x.level === 'error')).toEqual([]);
    const warn = res.items.find((x: any) => x.code === 'sync-timer');
    expect(warn && warn.level).toBe('warn');
    expect(warn.message).toContain('groupSize=4');
    expect(warn.message).toContain('2');
    expect(typeof warn.fix).toBe('string');

    const runner = makeRunner();
    const c = collectDone();
    const started: any = await runner.run({ jmxPath: jmx, outDir, jmeterPath: bat, javaHome: jdk, threads: 2, loops: 1 }, c.hooks);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('success');
    expect(done.ok).toBe(true);
    expect(started.seq).toBe(1);
    expect(fs.existsSync(started.runJsonPath)).toBe(true);
  }, 30000);
});

describeWin('perf-runner · M4-A trial 试跑（AC-49）', () => {
  it('AC-49 trial（5 样本 1 失败）：强制 1×1/log/不保存、临时目录、不占序号不建 run 目录不写 run.json；onDone.trial=true + firstFailure{查询,500} + stats 供「N 个样本失败」；解析成功后删临时目录', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, {
      writeJtl: true, jtl: jtl5Rows(true), engineLog: 'trial-engine\n', argvFile: 'trial-argv.json',
      lines: ['trial-line-1'], sleepMs: 400, exitCode: 0,
    });
    const runner = makeRunner();
    const c = collectDone(() => runner.status());
    const started: any = await runner.run({
      jmxPath, outDir, jmeterPath: bat, trial: true,
      threads: 50, loops: 10, mode: 'report', saveResult: true, saveLog: true, extraArgs: ['-Jfoo=bar'],
    }, c.hooks);
    expect(started.trial).toBe(true);
    expect(started.seq).toBe(0);
    expect(started.runDir).toBe('');
    expect(started.runJsonPath).toBe('');
    expect(started.reportDir).toBe('');
    expect(Array.isArray(started.args)).toBe(true);

    // 强制 1×1 / log：-Jthreads=1 -Jloops=1，无 -e/-o；extraArgs 原样透传
    const argvPath = path.join(path.dirname(bat), 'trial-argv.json');
    await waitFor(() => fs.existsSync(argvPath));
    const argv: string[] = JSON.parse(fs.readFileSync(argvPath, 'utf8'));
    expect(argv).toContain('-Jthreads=1');
    expect(argv).toContain('-Jloops=1');
    expect(argv).not.toContain('-Jthreads=50');
    expect(argv).not.toContain('-e');
    expect(argv).not.toContain('-o');
    expect(argv).toContain('-Jfoo=bar');

    // 临时目录运行：<os.tmpdir()>/pm-perf-trial-<runId>/result.jtl 与 jmeter-engine.log
    const jtlArg = started.args[started.args.indexOf('-l') + 1];
    const engArg = started.args[started.args.indexOf('-j') + 1];
    expect(jtlArg).toBe(started.jtlPath);
    expect(jtlArg.startsWith(path.join(os.tmpdir(), 'pm-perf-trial-'))).toBe(true);
    expect(path.basename(jtlArg)).toBe('result.jtl');
    expect(engArg).toBe(path.join(path.dirname(jtlArg), 'jmeter-engine.log'));
    const trialDir = path.dirname(jtlArg);

    // 运行中 status 可见 trial / seq 0
    const st: any = runner.status();
    expect(st && st.trial).toBe(true);
    expect(st && st.seq).toBe(0);

    const done = await withTimeout(c.done);
    expect(done.trial).toBe(true);
    expect(done.ok).toBe(true);
    expect(done.status).toBe('success');
    expect(done.code).toBe(0);
    expect(done.statsFrom).toBe('jtl');
    expect(done.stats.samples).toBe(5);
    expect(done.stats.errors).toBe(1);
    expect(done.stats.errorPct).toBe(20);
    expect(done.firstFailure).toEqual({ label: '查询', code: '500' });
    expect(done.seq).toBe(0);
    expect(done.runDir).toBe('');
    expect(done.runJsonPath).toBe('');
    expect(done.jtlPath).toBe('');
    expect(done.reportDir).toBe('');
    expect(done.logPath).toBe('');
    expect(done.saved).toBe(false);
    expect(done.compare).toBeNull();
    expect(c.statusAtDone()).toBeNull();
    expect(c.doneCount()).toBe(1);
    expect(c.lines.some((x) => x.line === 'trial-line-1')).toBe(true);
    expect(c.lines.some((x) => x.line.includes('[perf] 试跑（1 线程 × 1 循环'))).toBe(true);

    // 解析成功后临时目录已删；outDir 完全没动（无 scriptKey 目录 / 无 index.json / 无 run.json）
    expect(fs.existsSync(trialDir)).toBe(false);
    expect(fs.readdirSync(outDir)).toEqual([]);

    // 之后正常跑一次：序号从 001 起（trial 没占号、没写记录）
    setScenario(bat, { writeJtl: true, jtl: JTL_OK, lines: ['normal'], exitCode: 0 });
    const c2 = collectDone();
    const s2: any = await runner.run({ jmxPath, outDir, jmeterPath: bat, threads: 1, loops: 1 }, c2.hooks);
    const d2 = await withTimeout(c2.done);
    expect(s2.trial).toBe(false);
    expect(s2.seq).toBe(1);
    expect(path.basename(s2.runDir)).toBe('001');
    expect(d2.status).toBe('success');
    expect(d2.trial).toBeUndefined();
    const rj2: any = JSON.parse(fs.readFileSync(s2.runJsonPath, 'utf8'));
    expect(rj2.seq).toBe(1);
    expect(rj2.runId).toBe(d2.runId);
    expect(rj2.runId).not.toBe(started.runId);
  }, 40000);

  it('trial 全成功（0 失败）：stats.errors===0、firstFailure null、trial true（供「通过」）；不写 run.json、不占序号', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root, 'ok.jmx');
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: jtl5Rows(false), argvFile: 'trial-argv-ok.json', lines: ['ok'], exitCode: 0 });
    const runner = makeRunner();
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat, trial: true }, c.hooks);
    const done = await withTimeout(c.done);
    expect(started.trial).toBe(true);
    expect(started.seq).toBe(0);
    expect(done.trial).toBe(true);
    expect(done.ok).toBe(true);
    expect(done.status).toBe('success');
    expect(done.stats.samples).toBe(5);
    expect(done.stats.errors).toBe(0);
    expect(done.firstFailure).toBeNull();
    expect(done.saved).toBe(false);
    expect(fs.readdirSync(outDir)).toEqual([]);
    const jtlArg = started.args[started.args.indexOf('-l') + 1];
    expect(fs.existsSync(path.dirname(jtlArg))).toBe(false);
  }, 30000);

  it('trial 失败（exit 1）：done.trial=true / ok=false / status failed / code 1 / firstFailure null；临时目录保留并 warn；outDir 仍无任何记录', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root, 'fail.jmx');
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: jtl5Rows(true), argvFile: 'trial-argv-fail.json', lines: ['boom'], exitCode: 1 });
    const runner = makeRunner();
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const c = collectDone();
      const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat, trial: true }, c.hooks);
      const done = await withTimeout(c.done);
      expect(done.trial).toBe(true);
      expect(done.ok).toBe(false);
      expect(done.status).toBe('failed');
      expect(done.code).toBe(1);
      expect(done.firstFailure).toBeNull();
      expect(started.seq).toBe(0);
      const jtlArg = started.args[started.args.indexOf('-l') + 1];
      const trialDir = path.dirname(jtlArg);
      expect(fs.existsSync(trialDir)).toBe(true); // 失败留目录供排查
      expect(fs.existsSync(path.join(trialDir, 'result.jtl'))).toBe(true);
      expect(spy.mock.calls.some((a: any[]) => String(a[0]).includes('临时目录保留'))).toBe(true);
      expect(fs.readdirSync(outDir)).toEqual([]);
      try { fs.rmSync(trialDir, { recursive: true, force: true }); } catch { /* ignore */ }
    } finally {
      spy.mockRestore();
    }
  }, 30000);
});

describeWin('perf-runner · M4-A saveResult / saveLog 删除语义（AC-05 / AC-06）', () => {
  it('AC-05 saveResult=false + saveLog=false（report 模式）：run 目录只留 run.json；artifacts jtl/log/report/engineLog 全为 ""、saved false；metrics 完整、序号仍消耗、日志流不受影响', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: JTL_OK, writeReport: true, engineLog: 'engine-line-1\n', lines: ['Starting standalone test', 'hello'], exitCode: 0 });
    const runner = makeRunner();
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat, mode: 'report', saveResult: false, saveLog: false }, c.hooks);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('success');
    expect(done.ok).toBe(true);
    expect(done.saved).toBe(false);
    expect(done.jtlPath).toBe('');
    expect(done.logPath).toBe('');
    expect(done.reportDir).toBe('');
    expect(done.stats).toEqual(parseJtl(JTL_OK));
    expect(done.metricsSource).toBe('jtl');
    // 目录只剩 run.json（jtl / report/ / jmeter.log / jmeter-engine.log 均不存在）
    expect(fs.readdirSync(started.runDir)).toEqual(['run.json']);
    for (const f of ['result.jtl', 'jmeter.log', 'jmeter-engine.log', 'report']) {
      expect(fs.existsSync(path.join(started.runDir, f))).toBe(false);
    }
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.artifacts).toEqual({ dir: started.runDir, jtl: '', log: '', engineLog: '', report: '', summary: '', compareMd: '', metricsCsv: '' });
    expect(rj.saved).toBe(false);
    expect(rj.status).toBe('success');
    expect(rj.exitCode).toBe(0);
    expect(rj.metrics).toEqual({ ...computeMetrics(parseJtlRows(JTL_OK)!.rows), omitted: false });
    expect(rj.metricsSource).toBe('jtl');
    expect(rj.seq).toBe(1);
    // 序号仍被消耗（001 与 scriptKey 目录存在）；界面日志流照常（关保存不关流）
    expect(path.basename(started.runDir)).toBe('001');
    expect(path.basename(path.dirname(started.runDir))).toBe(scriptKeyOf(path.resolve(jmxPath)));
    expect(c.lines.some((x) => x.line === 'Starting standalone test')).toBe(true);
    expect(c.lines.some((x) => x.line.includes('[perf] 运行结束'))).toBe(true);
  }, 30000);

  it('saveResult=false 且 saveLog 缺省（true）：删 jtl 与 report/，保留 jmeter.log + jmeter-engine.log；artifacts.jtl/report=""、log/engineLog 指向实际文件、saved true', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: JTL_OK, writeReport: true, engineLog: 'eng\n', lines: ['x'], exitCode: 0 });
    const runner = makeRunner();
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat, mode: 'report', saveResult: false }, c.hooks);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('success');
    expect(done.saved).toBe(true);
    expect(done.jtlPath).toBe('');
    expect(done.reportDir).toBe('');
    expect(done.logPath).toBe(path.join(started.runDir, 'jmeter.log'));
    expect(fs.readdirSync(started.runDir).sort()).toEqual(['jmeter-engine.log', 'jmeter.log', 'run.json']);
    expect(fs.existsSync(path.join(started.runDir, 'result.jtl'))).toBe(false);
    expect(fs.existsSync(path.join(started.runDir, 'report'))).toBe(false);
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.artifacts.jtl).toBe('');
    expect(rj.artifacts.report).toBe('');
    expect(rj.artifacts.log).toBe(path.join(started.runDir, 'jmeter.log'));
    expect(rj.artifacts.engineLog).toBe(path.join(started.runDir, 'jmeter-engine.log'));
    expect(fs.existsSync(rj.artifacts.log)).toBe(true);
    expect(fs.existsSync(rj.artifacts.engineLog)).toBe(true);
    expect(rj.saved).toBe(true);
  }, 30000);

  it('saveLog=false 且 saveResult 缺省（true，report 模式）：删 jmeter.log 与 jmeter-engine.log；jtl + report 保留；artifacts.log/engineLog=""、jtl/report 指向实际文件、saved true', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: JTL_OK, writeReport: true, engineLog: 'eng\n', lines: ['x'], exitCode: 0 });
    const runner = makeRunner();
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat, mode: 'report', saveLog: false }, c.hooks);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('success');
    expect(done.saved).toBe(true);
    expect(done.logPath).toBe('');
    expect(done.jtlPath).toBe(path.join(started.runDir, 'result.jtl'));
    expect(done.reportDir).toBe(path.join(started.runDir, 'report'));
    expect(fs.readdirSync(started.runDir).sort()).toEqual(['report', 'result.jtl', 'run.json']);
    expect(fs.existsSync(path.join(started.runDir, 'jmeter.log'))).toBe(false);
    expect(fs.existsSync(path.join(started.runDir, 'jmeter-engine.log'))).toBe(false);
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.artifacts.log).toBe('');
    expect(rj.artifacts.engineLog).toBe('');
    expect(rj.artifacts.jtl).toBe(done.jtlPath);
    expect(rj.artifacts.report).toBe(done.reportDir);
    expect(fs.existsSync(rj.artifacts.jtl)).toBe(true);
    expect(fs.existsSync(path.join(rj.artifacts.report, 'index.html'))).toBe(true);
    expect(rj.saved).toBe(true);
  }, 30000);

  it('AC-06 默认（settings 空 → saveResult/saveLog 均 true，report 模式写全）：result.jtl / jmeter.log / jmeter-engine.log / report/index.html / run.json 齐全，artifacts 四项指向真实文件、saved true', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: JTL_OK, writeReport: true, engineLog: 'engine-line-1\n', lines: ['Starting standalone test'], exitCode: 0 });
    const runner = makeRunner();
    const c = collectDone();
    const started: any = await runner.run({ jmxPath, outDir, jmeterPath: bat, mode: 'report' }, c.hooks);
    const done = await withTimeout(c.done);
    expect(done.status).toBe('success');
    expect(done.saved).toBe(true);
    for (const f of ['result.jtl', 'jmeter.log', 'jmeter-engine.log', 'run.json', path.join('report', 'index.html')]) {
      expect(fs.existsSync(path.join(started.runDir, f))).toBe(true);
    }
    const rj: any = JSON.parse(fs.readFileSync(started.runJsonPath, 'utf8'));
    expect(rj.saved).toBe(true);
    for (const k of ['jtl', 'log', 'engineLog', 'report']) {
      expect(typeof rj.artifacts[k]).toBe('string');
      expect(rj.artifacts[k].length).toBeGreaterThan(0);
      expect(fs.existsSync(rj.artifacts[k])).toBe(true);
    }
    expect(rj.artifacts.jtl).toBe(done.jtlPath);
    expect(rj.artifacts.log).toBe(done.logPath);
    expect(rj.artifacts.report).toBe(done.reportDir);
    expect(done.jtlPath).toBe(path.join(started.runDir, 'result.jtl'));
    expect(done.reportDir).toBe(path.join(started.runDir, 'report'));
  }, 30000);

  it('保存开关缺省取 settings（jmeterSaveResult / jmeterSaveLog，缺省 true），显式入参优先', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jmxPath = writeJmx(root);
    const bat = makeFakeJmeter(root, { writeJtl: true, jtl: JTL_OK, writeReport: true, engineLog: 'eng\n', lines: ['x'], exitCode: 0 });
    const r1 = makeRunner({ loadSettings: () => ({ jmeterSaveResult: false, jmeterSaveLog: true }) });

    // 不传 opts：按 settings（saveResult=false, saveLog=true）
    const c1 = collectDone();
    const s1: any = await r1.run({ jmxPath, outDir, jmeterPath: bat, mode: 'report' }, c1.hooks);
    const d1 = await withTimeout(c1.done);
    expect(d1.status).toBe('success');
    expect(d1.saved).toBe(true);
    expect(d1.jtlPath).toBe('');
    expect(d1.reportDir).toBe('');
    expect(d1.logPath).toBe(path.join(s1.runDir, 'jmeter.log'));
    expect(fs.existsSync(path.join(s1.runDir, 'result.jtl'))).toBe(false);
    expect(fs.existsSync(path.join(s1.runDir, 'report'))).toBe(false);
    expect(fs.existsSync(path.join(s1.runDir, 'jmeter-engine.log'))).toBe(true);

    // 显式 saveResult=true / saveLog=false 覆盖 settings
    const c2 = collectDone();
    const s2: any = await r1.run({ jmxPath, outDir, jmeterPath: bat, mode: 'report', saveResult: true, saveLog: false }, c2.hooks);
    const d2 = await withTimeout(c2.done);
    expect(d2.status).toBe('success');
    expect(d2.saved).toBe(true);
    expect(d2.jtlPath).toBe(path.join(s2.runDir, 'result.jtl'));
    expect(d2.reportDir).toBe(path.join(s2.runDir, 'report'));
    expect(d2.logPath).toBe('');
    expect(fs.existsSync(path.join(s2.runDir, 'result.jtl'))).toBe(true);
    expect(fs.existsSync(path.join(s2.runDir, 'report', 'index.html'))).toBe(true);
    expect(fs.existsSync(path.join(s2.runDir, 'jmeter.log'))).toBe(false);
    expect(fs.existsSync(path.join(s2.runDir, 'jmeter-engine.log'))).toBe(false);
    const rj2: any = JSON.parse(fs.readFileSync(s2.runJsonPath, 'utf8'));
    expect(rj2.artifacts.jtl).toBe(d2.jtlPath);
    expect(rj2.artifacts.report).toBe(d2.reportDir);
    expect(rj2.artifacts.log).toBe('');
    expect(rj2.artifacts.engineLog).toBe('');
  }, 40000);
});

/* ======================= M4-F：AC-45 脱敏落盘扫描（假 JMeter 敏感 stdout 行 + CLI 导出 summary/compare/metrics） ======================= */

describeWin('perf-runner · M4-F AC-45 脱敏落盘扫描（jmeter.log / run.json / summary.md / compare.md / metrics.csv）', () => {
  it('AC-45：写敏感日志行（Authorization Bearer abc123 / password=hunter2 / token: abc123 / Cookie / 手机号 / 邮箱 + ${token} 变量 + 正常业务行）→ 5 个应用写入文件均搜不到明文；jmeter.log 打码形态正确且 ${token} 保留；engine 日志例外 + security.engineLogRedacted:false；run.json 不存请求/响应体与 extraArgs 原文；CLI 导出前 redactText 生效（含未脱敏外来源记录的对照）', async () => {
    const root = tmpRoot();
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    // perf-cli export 的默认输出根取 settings.jmeterOutDir
    fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ jmeterOutDir: outDir }), 'utf8');
    const jmxPath = writeJmx(root, 'ac45.jmx');
    const jtl = makeJtl40(100, 100);
    const sensitiveOut = [
      'Authorization: Bearer abc123',
      'password=hunter2',
      'token: abc123',
      'Cookie: sid=abc123',
      'Set-Cookie: sid=abc123; Path=/',
      'Authorization: Bearer ${token}',
      'token=${token}',
      'normal business line: GET /api/orders 200',
      'phone 13812340001 email zhangsan@example.com',
    ];
    const bat = makeFakeJmeter(root, {
      writeJtl: true, jtl, writeReport: true,
      engineLog: 'engine Authorization: Bearer abc123\n', // 例外：JMeter -j 直写，应用不经手（裁定 C）
      lines: sensitiveOut, exitCode: 0,
    });
    const runner = makeRunner();
    const runOpts = {
      jmxPath, outDir, jmeterPath: bat, mode: 'report' as const, threads: 5, loops: 2,
      libRel: 'lib/token=libSecret7',
      extraArgs: ['-Jpassword=abc123', '-Dsecret=hunter2', '--token=abc123'],
    };

    // 第 1 次：基线（同脚本同参数）；第 2 次：有基线 → 自动 compare 快照非空（compare.md 可导出）
    const c1 = collectDone();
    await runner.run(runOpts, c1.hooks);
    const d1 = await withTimeout(c1.done);
    expect(d1.status).toBe('success');
    expect(d1.seq).toBe(1);
    const c2 = collectDone();
    const started2: any = await runner.run(runOpts, c2.hooks);
    const d2 = await withTimeout(c2.done);
    expect(d2.status).toBe('success');
    expect(d2.seq).toBe(2);
    expect(d2.compare && typeof d2.compare === 'object').toBe(true);
    const runDir = started2.runDir;
    const runId2 = started2.runId;
    for (const f of ['jmeter.log', 'run.json', 'jmeter-engine.log', 'result.jtl', 'report/index.html']) {
      expect(fs.existsSync(path.join(runDir, f)), `应存在 ${f}`).toBe(true);
    }

    // 经真实 CLI 导出 summary / compare / metrics 到该 run 目录（与 IPC perf:export 同一套 redactText 口径）
    const env: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(process.env)) {
      const lk = k.toLowerCase();
      if (lk === 'path' || lk === 'java_home' || lk === 'pm_data_dir' || lk === 'appdata') continue;
      env[k] = v;
    }
    env.PATH = [path.dirname(process.execPath), SYS32].join(path.delimiter);
    env.JAVA_HOME = '';
    env.PM_DATA_DIR = dataDir;
    env.APPDATA = '';
    const cli = path.join(process.cwd(), 'electron', 'perf-cli.js');
    const runCli = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, timeout: 30000, windowsHide: true });
    for (const [which, file] of [['summary', 'summary.md'], ['compare', 'compare.md'], ['metrics', 'metrics.csv']] as const) {
      const r = runCli(['export', runId2, '--which', which, '--json']);
      expect(r.status, `CLI export ${which} 失败：${String(r.stderr || r.stdout)}`).toBe(0);
      const line = String(r.stdout || '').split(/\r?\n/).filter((l) => l.trim())[0];
      const j = JSON.parse(line);
      expect(j).toEqual({ ok: true, path: path.join(runDir, file), which });
      expect(fs.existsSync(path.join(runDir, file))).toBe(true);
    }

    // ---- 落盘扫描：5 个应用写入文件全部搜不到明文（jmeter-engine.log 按裁定 C 例外，不在此列）
    const scanFiles = ['jmeter.log', 'run.json', 'summary.md', 'compare.md', 'metrics.csv'];
    const secrets = ['abc123', 'hunter2', '13812340001', 'zhangsan@example.com', 'libSecret7'];
    for (const f of scanFiles) {
      const text = fs.readFileSync(path.join(runDir, f), 'utf8');
      for (const secret of secrets) {
        expect(text, `${f} 不应含明文 ${secret}`).not.toContain(secret);
      }
      // 已落盘文本再过一遍脱敏结果不变（再次导出 / 再次展示不二次变形）
      expect(redactText(text), `${f} 已落盘文本应脱敏幂等`).toBe(text);
    }

    // jmeter.log：打码形态 + 变量引用 / 正常业务行 / 正常参数保留（含 extraArgs 回显的命令行形态）
    const log = fs.readFileSync(path.join(runDir, 'jmeter.log'), 'utf8');
    expect(log).toContain('Authorization: Bearer ***');
    expect(log).toContain('password=***');
    expect(log).toContain('token: ***');
    expect(log).toContain('Cookie: ***');
    expect(log).toContain('Set-Cookie: ***');
    expect(log).toContain('Authorization: Bearer ${token}');
    expect(log).toContain('token=${token}');
    expect(log).toContain('normal business line: GET /api/orders 200');
    expect(log).toContain('138****0001');
    expect(log).toContain('z***@example.com');
    expect(log).toContain('-Jthreads=5');
    expect(log).toContain('-Jloops=2');
    expect(log).toContain('-Jpassword=***');
    expect(log).toContain('-Dsecret=***');
    expect(log).toContain('--token=***');

    // run.json：人写字段已脱敏、路径类原样、不存请求/响应体、extraArgs 只存 hash、security 诚实标注
    const rj: any = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
    expect(rj.security.engineLogRedacted).toBe(false);
    expect(rj.script.libRel).toBe('lib/token=***');
    expect(rj.script.name).toBe('ac45.jmx');
    expect(rj.script.path).toBe(jmxPath);
    expect(rj.params.extraArgsHash).toMatch(/^[0-9a-f]{64}$/);
    expect(rj.error).toBe(null);
    const rjStr = JSON.stringify(rj);
    expect(rjStr).not.toContain('-Jpassword');
    expect(rjStr).not.toContain('-Dsecret');
    expect(rjStr).not.toContain('extraArgs"');
    expect(rjStr).not.toContain('requestBody');
    expect(rjStr).not.toContain('responseBody');
    expect(rjStr).not.toMatch(/"(request|response)(Body|Headers)?"\s*:/i);
    expect(rj.artifacts.summary).toBe(path.join(runDir, 'summary.md'));
    expect(rj.artifacts.compareMd).toBe(path.join(runDir, 'compare.md'));
    expect(rj.artifacts.metricsCsv).toBe(path.join(runDir, 'metrics.csv'));
    expect(rj.artifacts.log).toBe(path.join(runDir, 'jmeter.log'));
    expect(rj.artifacts.engineLog).toBe(path.join(runDir, 'jmeter-engine.log'));

    // 例外按裁定 C：jmeter-engine.log 由 JMeter -j 直写、应用不经手 → 原样（确实含明文，证明夹具非空转）
    const engineLog = fs.readFileSync(path.join(runDir, 'jmeter-engine.log'), 'utf8');
    expect(engineLog).toContain('engine Authorization: Bearer abc123');

    // 导出前 redactText 非空转：模拟一条外来源 / 历史的未脱敏记录（script.name 带 token=expSecret5）→ 再导出必须打码
    const mutated = { ...rj, script: { ...rj.script, name: 'ac45 token=expSecret5.jmx' } };
    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify(mutated, null, 1), 'utf8');
    for (const which of ['summary', 'compare']) {
      const r = runCli(['export', runId2, '--which', which, '--json']);
      expect(r.status, `再导出 ${which} 失败：${String(r.stderr || r.stdout)}`).toBe(0);
    }
    for (const f of ['summary.md', 'compare.md']) {
      const text = fs.readFileSync(path.join(runDir, f), 'utf8');
      expect(text, `${f} 导出前应过 redactText`).not.toContain('expSecret5');
      expect(text).toContain('token=***');
    }
  }, 90000);
});
