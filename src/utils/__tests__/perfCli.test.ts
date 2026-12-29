import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { scriptKeyOf } from '../../../electron/perf-store.js';
import { parseJtl } from '../../../electron/jmeter-args.js';
import { renderCompareMarkdown, renderSummaryMarkdown, buildMetricsCsv, DEFAULT_THRESHOLDS } from '../../../electron/perf-compare.js';
import { redactText } from '../../../electron/perf-redact.js';

const IS_WIN = process.platform === 'win32';
const SYS32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const PATH_WITH_NODE = [path.dirname(process.execPath), SYS32].join(path.delimiter);
const CLI = path.join(process.cwd(), 'electron', 'perf-cli.js');

const dirs: string[] = [];
function tmpRoot(): string {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pm-perfcli-')));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function cleanEnv(over: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    const lk = k.toLowerCase();
    if (lk === 'path' || lk === 'java_home' || lk === 'pm_data_dir' || lk === 'appdata') continue;
    env[k] = v;
  }
  return { ...env, PATH: PATH_WITH_NODE, JAVA_HOME: '', PM_DATA_DIR: '', APPDATA: '', ...over };
}

function runCli(args: string[], envOver: Record<string, string | undefined> = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8', env: cleanEnv(envOver), timeout: 30000, windowsHide: true,
  });
  return { status: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), error: r.error };
}

function parseSingleJson(stdout: string): any {
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
  expect(lines.length).toBe(1);
  return JSON.parse(lines[0]);
}

const FAKE_JMETER_JS = [
  "'use strict';",
  "const fs = require('fs');",
  "const path = require('path');",
  'const args = process.argv.slice(2);',
  'if (args.includes("--version")) { process.stdout.write("Apache JMeter\\n                    5.4.3\\n"); process.exit(0); }',
  'const sc = JSON.parse(fs.readFileSync(path.join(__dirname, "scenario.json"), "utf8"));',
  'function val(flag) { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ""; }',
  'if (sc.pidFile) fs.writeFileSync(path.join(__dirname, sc.pidFile), String(process.pid), "utf8");',
  'if (sc.argvFile) fs.writeFileSync(path.join(__dirname, sc.argvFile), JSON.stringify(args), "utf8");',
  'for (const line of (Array.isArray(sc.lines) ? sc.lines : [])) process.stdout.write(line + "\\n");',
  'if (sc.writeJtl) { const j = val("-l"); if (j) fs.writeFileSync(j, sc.jtl || "", "utf8"); }',
  'if (sc.writeReport) { const r = val("-o"); if (r) { fs.mkdirSync(r, { recursive: true }); fs.writeFileSync(path.join(r, "index.html"), "<html>fake</html>", "utf8"); } }',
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

function makeFakeJdk(root: string): string {
  const home = path.join(root, 'jdk');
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

const JMX = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.4.3">',
  '  <hashTree>',
  '    <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="tg" enabled="true">',
  '      <stringProp name="ThreadGroup.num_threads">${__P(threads,1)}</stringProp>',
  '      <stringProp name="ThreadGroup.ramp_time">1</stringProp>',
  '      <stringProp name="LoopController.loops">${__P(loops,1)}</stringProp>',
  '    </ThreadGroup>',
  '    <hashTree/>',
  '  </hashTree>',
  '</jmeterTestPlan>',
].join('\n');

function writeJmx(root: string, name = 'plan.jmx'): string {
  const p = path.join(root, name);
  fs.writeFileSync(p, JMX, 'utf8');
  return p;
}

const JTL_1 = [
  'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect',
  '1000,100,GET /api/ping,200,OK,Thread Group 1-1,text,true,,0,0,1,1,http://x,0,0,0',
].join('\n') + '\n';

function baseScenario(over: Record<string, any> = {}) {
  return {
    writeJtl: true, jtl: JTL_1, writeReport: true, engineLog: 'engine-log-line\n',
    lines: ['Starting standalone test @ 2026-12-29', 'Authorization: Bearer abc123secret', 'password=hunter2'],
    exitCode: 0, ...over,
  };
}

function makeOut(root: string, name = 'out'): string {
  const d = path.join(root, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function findRunDirs(outRoot: string): string[] {
  const res: string[] = [];
  for (const s of fs.readdirSync(outRoot, { withFileTypes: true })) {
    if (!s.isDirectory()) continue;
    const sr = path.join(outRoot, s.name);
    for (const d of fs.readdirSync(sr, { withFileTypes: true })) {
      if (d.isDirectory() && /^\d+$/.test(d.name)) res.push(path.join(sr, d.name));
    }
  }
  return res;
}

describe('perf-cli · 用法与退出码 2 / 0（help）', () => {
  it('无子命令 / --help → 用法文本到 stdout，退出 0', () => {
    const root = tmpRoot();
    const env = { PM_DATA_DIR: path.join(root, 'data') };
    const r0 = runCli([], env);
    expect(r0.status).toBe(0);
    expect(r0.stdout).toContain('用法');
    expect(r0.stdout).toContain('detect');
    expect(r0.stdout).toContain('run');
    const r1 = runCli(['--help'], env);
    expect(r1.status).toBe(0);
    expect(r1.stdout).toContain('用法');
  });

  it('未知子命令 → 2；run 缺少 --script / 未知参数 / --threads 非正整数 / --mode 非法 / 引号未闭合 → 2', () => {
    const root = tmpRoot();
    const env = { PM_DATA_DIR: path.join(root, 'data') };
    const unknown = runCli(['bogus'], env);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('未知子命令');

    const noScript = runCli(['run', '--out', makeOut(root)], env);
    expect(noScript.status).toBe(2);
    expect(noScript.stderr).toContain('--script');

    const badOpt = runCli(['run', '--script', 'a.jmx', '--bogus'], env);
    expect(badOpt.status).toBe(2);
    expect(badOpt.stderr).toContain('未知参数');

    const badThreads = runCli(['run', '--script', 'a.jmx', '--threads', 'abc'], env);
    expect(badThreads.status).toBe(2);
    expect(badThreads.stderr).toContain('--threads');

    const badMode = runCli(['run', '--script', 'a.jmx', '--mode', 'nope'], env);
    expect(badMode.status).toBe(2);
    expect(badMode.stderr).toContain('--mode');

    const badQuote = runCli(['run', '--script', 'a.jmx', '--extra-args', '-Jfoo="unclosed'], env);
    expect(badQuote.status).toBe(2);
    expect(badQuote.stderr).toContain('引号');

    const missingVal = runCli(['run', '--script'], env);
    expect(missingVal.status).toBe(2);
    expect(missingVal.stderr).toContain('缺少值');
  });

  it("--json 下的用法错误：stdout 仍输出单行 { ok:false, error:{code:'E_USAGE',exitCode:2} }", () => {
    const root = tmpRoot();
    const r = runCli(['run', '--json', '--out', makeOut(root)], { PM_DATA_DIR: path.join(root, 'data') });
    expect(r.status).toBe(2);
    const j = parseSingleJson(r.stdout);
    expect(j.ok).toBe(false);
    expect(j.error.code).toBe('E_USAGE');
    expect(j.error.exitCode).toBe(2);
    expect(typeof j.error.message).toBe('string');
  });
});

describe('perf-cli · detect（退出码 0 / 3 + --json 单行 + 可操作提示）', () => {
  it('detect --json 成功：单行 JSON { ok:true, jmeter, java, exitCode:0 }，stderr 无提示', () => {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const bat = makeFakeJmeter(root, baseScenario());
    const jdk = makeFakeJdk(root);
    const r = runCli(['detect', '--json', '--jmeter', bat, '--java-home', jdk], { PM_DATA_DIR: data });
    expect(r.status).toBe(0);
    const j = parseSingleJson(r.stdout);
    expect(j.ok).toBe(true);
    expect(j.exitCode).toBe(0);
    expect(j.jmeter).toMatchObject({ ok: true, path: bat, version: '5.4.3', source: 'settings', error: '' });
    expect(Array.isArray(j.jmeter.candidates)).toBe(true);
    expect(j.java).toMatchObject({ ok: true, home: jdk, source: 'settings', javaMajor: 17, envHomeOk: false });
    expect(j.java.version).toContain('17.0.12');
    expect(Array.isArray(j.java.candidates)).toBe(true);
    expect(r.stderr.trim()).toBe('');
  });

  it('detect --json 失败（设置路径不存在）：退出码 3、JSON 给出原因与 exitCode 3、stderr 给可操作提示', () => {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const jdk = makeFakeJdk(root);
    const missing = path.join(root, 'nope', 'jmeter.bat');
    const r = runCli(['detect', '--json', '--jmeter', missing, '--java-home', jdk], { PM_DATA_DIR: data });
    expect(r.status).toBe(3);
    const j = parseSingleJson(r.stdout);
    expect(j.ok).toBe(false);
    expect(j.exitCode).toBe(3);
    expect(j.jmeter.ok).toBe(false);
    expect(j.jmeter.source).toBe('settings');
    expect(j.jmeter.error).toContain('路径不存在');
    expect(j.jmeter.error).toContain(missing);
    expect(j.java.ok).toBe(true);
    expect(r.stderr).toContain('提示');
    expect(r.stderr).toContain('--jmeter');
    expect(r.stderr).toContain('jmeter.bat');
  });

  it('detect 非 --json：人类可读输出到 stdout，成功退出 0', () => {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const bat = makeFakeJmeter(root, baseScenario());
    const jdk = makeFakeJdk(root);
    const r = runCli(['detect', '--jmeter', bat, '--java-home', jdk], { PM_DATA_DIR: data });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('JMeter');
    expect(r.stdout).toContain('Java');
    expect(r.stdout).toContain('可用');
    expect(r.stdout).toContain('5.4.3');
  });

  it('--jmeter / --java-home 仅覆盖本次：不写 settings.json（内容逐字节不变）', () => {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const settingsPath = path.join(data, 'settings.json');
    const original = JSON.stringify({ jmeterPath: 'C:\\nope\\jmeter.bat', javaHome: 'C:\\nope\\jdk', jmeterOutDir: path.join(root, 'nope-out'), custom: 'keep-me' });
    fs.writeFileSync(settingsPath, original, 'utf8');
    const bat = makeFakeJmeter(root, baseScenario());
    const jdk = makeFakeJdk(root);
    const r = runCli(['detect', '--json', '--jmeter', bat, '--java-home', jdk], { PM_DATA_DIR: data });
    expect(r.status).toBe(0);
    const j = parseSingleJson(r.stdout);
    expect(j.jmeter.ok).toBe(true);
    expect(j.jmeter.source).toBe('settings');
    expect(j.java.ok).toBe(true);
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(original);
  });
});

describe('perf-cli · run 全链路（假 JMeter；退出码 0）', () => {
  it('run --script … --threads 1 --loops 1 --save --json：exit 0、stdout 单行 JSON、stderr 有日志、run 目录与 run.json 正确、seq 与目录名一致', () => {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const outDir = makeOut(root);
    const jmx = writeJmx(root);
    const bat = makeFakeJmeter(root, baseScenario());
    const jdk = makeFakeJdk(root);
    const r = runCli([
      'run', '--script', jmx, '--threads', '1', '--loops', '1', '--ramp-up', '3', '--save', '--mode', 'report',
      '--out', outDir, '--jmeter', bat, '--java-home', jdk, '--json',
    ], { PM_DATA_DIR: data });
    expect(r.status).toBe(0);
    const j = parseSingleJson(r.stdout);
    expect(j.ok).toBe(true);
    expect(j.exitCode).toBe(0);
    expect(j.status).toBe('success');
    expect(j.seq).toBe(1);
    expect(j.runId).toMatch(/^r-\d{8}-\d{6}-[0-9a-f]{4}$/);
    expect(j.saved).toBe(true);
    expect(j.compare).toBeNull();
    expect(path.basename(j.runDir)).toBe('001');
    expect(path.basename(path.dirname(j.runDir))).toMatch(/^plan-[0-9a-f]{8}$/);
    expect(fs.existsSync(j.runDir)).toBe(true);
    const runDir = j.runDir as string;
    expect(j.runJsonPath).toBe(path.join(runDir, 'run.json'));
    expect(j.jtlPath).toBe(path.join(runDir, 'result.jtl'));
    expect(j.reportDir).toBe(path.join(runDir, 'report'));
    expect(j.logPath).toBe(path.join(runDir, 'jmeter.log'));
    expect(j.artifacts).toMatchObject({
      dir: runDir, jtl: j.jtlPath, log: j.logPath,
      engineLog: path.join(runDir, 'jmeter-engine.log'), report: j.reportDir,
      summary: '', compareMd: '', metricsCsv: '',
    });
    expect(j.stats).toEqual(parseJtl(JTL_1));
    expect(j.metrics).toEqual({
      samples: 1, errors: 0, errorPct: 0, avg: 100, min: 100, max: 100,
      p50: 100, p90: 100, p95: 100, p99: 100, spanMs: 0, tps: 0,
      byLabel: [{ label: 'GET /api/ping', samples: 1, errors: 0, errorPct: 0, p90: 100 }],
      truncated: false, omitted: false,
    });

    // 日志走 stderr（--json），且已脱敏；stdout 只有单行 JSON
    expect(r.stderr).toContain('Starting standalone test @ 2026-12-29');
    expect(r.stderr).toContain('[perf] 第 001 次运行');
    expect(r.stderr).toContain('[perf] 运行结束');
    expect(r.stderr).toContain('Authorization: Bearer ***');
    expect(r.stderr).not.toContain('abc123secret');
    expect(r.stderr).not.toContain('hunter2');
    expect(r.stdout).not.toContain('Starting standalone test');

    // 产物文件 + run.json
    expect(fs.existsSync(path.join(runDir, 'run.json'))).toBe(true);
    expect(fs.existsSync(path.join(runDir, 'result.jtl'))).toBe(true);
    expect(fs.existsSync(path.join(runDir, 'jmeter.log'))).toBe(true);
    expect(fs.existsSync(path.join(runDir, 'jmeter-engine.log'))).toBe(true);
    expect(fs.existsSync(path.join(runDir, 'report', 'index.html'))).toBe(true);
    const rj: any = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
    expect(rj.schema).toBe(1);
    expect(rj.seq).toBe(1);
    expect(rj.status).toBe('success');
    expect(rj.exitCode).toBe(0);
    expect(rj.ownerPid).toBe(0);
    expect(rj.error).toBeNull();
    expect(rj.saved).toBe(true);
    expect(rj.params).toMatchObject({ threads: 1, loops: 1, rampUpSec: 3, mode: 'report', jmeterVersion: '5.4.3', javaMajor: 17 });
    expect(rj.metrics.samples).toBe(1);
    expect(rj.metrics.omitted).toBe(false);
    expect(rj.metricsSource).toBe('jtl');
    const idx: any = JSON.parse(fs.readFileSync(path.join(path.dirname(runDir), 'index.json'), 'utf8'));
    expect(idx.lastSeq).toBe(1);
    const logText = fs.readFileSync(path.join(runDir, 'jmeter.log'), 'utf8');
    expect(logText).not.toContain('abc123secret');
    expect(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')).not.toContain('abc123secret');
  });

  it('非 --json：stdout 逐行流式输出（含日志 + 最终摘要），退出 0', () => {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const outDir = makeOut(root);
    const jmx = writeJmx(root);
    const bat = makeFakeJmeter(root, baseScenario({ writeReport: false }));
    const jdk = makeFakeJdk(root);
    const r = runCli([
      'run', '--script', jmx, '--out', outDir, '--jmeter', bat, '--java-home', jdk,
    ], { PM_DATA_DIR: data });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Starting standalone test @ 2026-12-29');
    expect(r.stdout).toContain('[perf] 运行结束');
    expect(r.stdout).toContain('运行完成');
    expect(r.stdout).not.toContain('abc123secret');
  });

  it('默认输出根：--out > settings.jmeterOutDir > <DATA_DIR>/perf-runs（后者自动创建）', () => {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const jmx = writeJmx(root);
    const bat = makeFakeJmeter(root, baseScenario({ writeReport: false }));
    const jdk = makeFakeJdk(root);

    // 1) 无 --out 无 settings.jmeterOutDir → <DATA_DIR>/perf-runs
    const r1 = runCli(['run', '--script', jmx, '--jmeter', bat, '--java-home', jdk, '--json'], { PM_DATA_DIR: data });
    expect(r1.status).toBe(0);
    const j1 = parseSingleJson(r1.stdout);
    expect(path.resolve(j1.runDir).startsWith(path.resolve(data, 'perf-runs') + path.sep)).toBe(true);
    expect(fs.existsSync(path.join(data, 'perf-runs'))).toBe(true);

    // 2) settings.jmeterOutDir 生效
    const outSetting = makeOut(root, 'out-setting');
    fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ jmeterOutDir: outSetting }), 'utf8');
    const r2 = runCli(['run', '--script', jmx, '--jmeter', bat, '--java-home', jdk, '--json'], { PM_DATA_DIR: data });
    expect(r2.status).toBe(0);
    const j2 = parseSingleJson(r2.stdout);
    expect(path.resolve(j2.runDir).startsWith(path.resolve(outSetting) + path.sep)).toBe(true);

    // 3) --out 覆盖 settings.jmeterOutDir
    const outExplicit = makeOut(root, 'out-explicit');
    const r3 = runCli(['run', '--script', jmx, '--out', outExplicit, '--jmeter', bat, '--java-home', jdk, '--json'], { PM_DATA_DIR: data });
    expect(r3.status).toBe(0);
    const j3 = parseSingleJson(r3.stdout);
    expect(path.resolve(j3.runDir).startsWith(path.resolve(outExplicit) + path.sep)).toBe(true);
    expect(path.resolve(j3.runDir).startsWith(path.resolve(outSetting) + path.sep)).toBe(false);
  });

  it('settings.json 损坏按 {} 处理，不阻断运行', () => {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, 'settings.json'), '{broken', 'utf8');
    const jmx = writeJmx(root);
    const bat = makeFakeJmeter(root, baseScenario({ writeReport: false }));
    const jdk = makeFakeJdk(root);
    const r = runCli(['run', '--script', jmx, '--jmeter', bat, '--java-home', jdk, '--json'], { PM_DATA_DIR: data });
    expect(r.status).toBe(0);
    const j = parseSingleJson(r.stdout);
    expect(j.ok).toBe(true);
    expect(path.resolve(j.runDir).startsWith(path.resolve(data, 'perf-runs') + path.sep)).toBe(true);
  });

  it('--extra-args 带引号参数成组传给子进程；--json 输出（stdout/stderr）与 run.json 均不含原文（只进 extraArgsHash）', () => {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const outDir = makeOut(root);
    const jmx = writeJmx(root);
    const bat = makeFakeJmeter(root, baseScenario({ argvFile: 'argv.json', writeReport: false }));
    const jdk = makeFakeJdk(root);
    const extraRaw = '-Jfoo="hello world" -Jbar=1';
    const r = runCli([
      'run', '--script', jmx, '--out', outDir, '--jmeter', bat, '--java-home', jdk,
      '--extra-args', extraRaw, '--json',
    ], { PM_DATA_DIR: data });
    expect(r.status).toBe(0);
    const j = parseSingleJson(r.stdout);
    expect(j.ok).toBe(true);

    // 子进程收到的 argv：带空格的参数成组（一个 argv 元素）
    const argvPath = path.join(path.dirname(bat), 'argv.json');
    const argv: string[] = JSON.parse(fs.readFileSync(argvPath, 'utf8'));
    expect(argv).toContain('-Jfoo=hello world');
    expect(argv).toContain('-Jbar=1');
    expect(argv).not.toContain('-Jfoo=hello');
    expect(argv).not.toContain('world"');
    expect(argv).toContain('-Jbar=1');

    // 原文不入 CLI 输出（stdout/stderr）
    expect(r.stdout).not.toContain('hello world');
    expect(r.stderr).not.toContain('hello world');
    expect(r.stdout).not.toContain('-Jbar=1');
    expect(r.stderr).not.toContain('-Jbar=1');

    // run.json 只记 hash
    const rjText = fs.readFileSync(j.runJsonPath, 'utf8');
    expect(rjText).not.toContain('hello world');
    expect(rjText).not.toContain('-Jbar=1');
    const rj: any = JSON.parse(rjText);
    expect(rj.params.extraArgsHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('perf-cli · 退出码 3 / 4 / 5 / 6 / 8（假 JMeter 错误分支）', () => {
  it('退出码 3：run 缺省 jmeterPath 且环境探测不到 JMeter → E_ENV_NO_JMETER，不留 run 目录', () => {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const outDir = makeOut(root);
    const jmx = writeJmx(root);
    // JDK 用夹具提供：cleanEnv 已剥离 JAVA_HOME/PATH，Java 探测会去扫宿主常见安装目录，
    // CI（GitHub windows-latest 的 JDK 在 hostedtoolcache）扫不到 → java+jmeter 两条 error → E_PREFLIGHT/4，
    // 与宿主环境耦合。显式 --java-home 后只剩「缺省 jmeterPath 且探测不到 JMeter」这一条，才测的是单因保留旧码。
    const jdk = makeFakeJdk(root);
    const r = runCli(['run', '--script', jmx, '--out', outDir, '--java-home', jdk, '--json'], { PM_DATA_DIR: data });
    expect(r.status).toBe(3);
    const j = parseSingleJson(r.stdout);
    expect(j.ok).toBe(false);
    expect(j.error.code).toBe('E_ENV_NO_JMETER');
    expect(j.error.exitCode).toBe(3);
    expect(fs.readdirSync(outDir)).toEqual([]);
  });

  it('退出码 4：脚本不存在 / JMeter 不存在 → E_VALIDATE（exitCode 4），不留 run 目录', () => {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const outDir = makeOut(root);
    const jmx = writeJmx(root);
    const bat = makeFakeJmeter(root, baseScenario());
    const jdk = makeFakeJdk(root);

    const r1 = runCli([
      'run', '--script', path.join(root, 'nope.jmx'), '--out', outDir, '--jmeter', bat, '--java-home', jdk, '--json',
    ], { PM_DATA_DIR: data });
    expect(r1.status).toBe(4);
    const j1 = parseSingleJson(r1.stdout);
    expect(j1.ok).toBe(false);
    expect(j1.error.code).toBe('E_VALIDATE');
    expect(j1.error.exitCode).toBe(4);
    expect(j1.error.message).toContain('脚本不存在');

    const r2 = runCli([
      'run', '--script', jmx, '--out', outDir, '--jmeter', path.join(root, 'no-jmeter.bat'), '--java-home', jdk, '--json',
    ], { PM_DATA_DIR: data });
    expect(r2.status).toBe(4);
    const j2 = parseSingleJson(r2.stdout);
    expect(j2.error.code).toBe('E_VALIDATE');
    expect(j2.error.message).toContain('JMeter 不存在');
    expect(fs.readdirSync(outDir)).toEqual([]);
  });

  it('退出码 5：JMeter 退出码非 0 → E_EXIT_NONZERO（exitCode 5），run.json status failed', () => {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const outDir = makeOut(root);
    const jmx = writeJmx(root);
    const bat = makeFakeJmeter(root, baseScenario({ exitCode: 1, lines: ['boom'], writeReport: false }));
    const jdk = makeFakeJdk(root);
    const r = runCli([
      'run', '--script', jmx, '--out', outDir, '--jmeter', bat, '--java-home', jdk, '--json',
    ], { PM_DATA_DIR: data });
    expect(r.status).toBe(5);
    const j = parseSingleJson(r.stdout);
    expect(j.ok).toBe(false);
    expect(j.error.code).toBe('E_EXIT_NONZERO');
    expect(j.error.exitCode).toBe(5);
    expect(j.error.message).toContain('1');
    const runDirs = findRunDirs(outDir);
    expect(runDirs.length).toBe(1);
    const rj: any = JSON.parse(fs.readFileSync(path.join(runDirs[0], 'run.json'), 'utf8'));
    expect(rj.status).toBe('failed');
    expect(rj.exitCode).toBe(1);
    expect(rj.error).toMatchObject({ stage: 'run', code: 'JMETER_EXIT_NONZERO' });
  });

  it('退出码 6：exit 0 但无 jtl 且无控制台汇总 → E_PARSE（exitCode 6），run.json status invalid', () => {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const outDir = makeOut(root);
    const jmx = writeJmx(root);
    const bat = makeFakeJmeter(root, { lines: ['nothing useful'], exitCode: 0 });
    const jdk = makeFakeJdk(root);
    const r = runCli([
      'run', '--script', jmx, '--out', outDir, '--jmeter', bat, '--java-home', jdk, '--json',
    ], { PM_DATA_DIR: data });
    expect(r.status).toBe(6);
    const j = parseSingleJson(r.stdout);
    expect(j.ok).toBe(false);
    expect(j.error.code).toBe('E_PARSE');
    expect(j.error.exitCode).toBe(6);
    const runDirs = findRunDirs(outDir);
    expect(runDirs.length).toBe(1);
    const rj: any = JSON.parse(fs.readFileSync(path.join(runDirs[0], 'run.json'), 'utf8'));
    expect(rj.status).toBe('invalid');
    expect(rj.error).toMatchObject({ stage: 'parse', code: 'NO_METRICS' });
  });

  it('退出码 8：序号分配失败（<outDir>/<scriptKey> 被文件占位）→ E_SEQ（exitCode 8）', () => {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const outDir = makeOut(root);
    const jmx = writeJmx(root);
    const bat = makeFakeJmeter(root, baseScenario());
    const jdk = makeFakeJdk(root);
    fs.writeFileSync(path.join(outDir, scriptKeyOf(path.resolve(jmx))), 'blocker', 'utf8');
    const r = runCli([
      'run', '--script', jmx, '--out', outDir, '--jmeter', bat, '--java-home', jdk, '--json',
    ], { PM_DATA_DIR: data });
    expect(r.status).toBe(8);
    const j = parseSingleJson(r.stdout);
    expect(j.ok).toBe(false);
    expect(j.error.code).toBe('E_SEQ');
    expect(j.error.exitCode).toBe(8);
  });
});

describe('perf-cli · 退出码 7（SIGINT → runner.stop → interrupted）', () => {
  it('注入信号发射器触发 SIGINT：CLI 调 stop，等 onDone 后按 E_INTERRUPTED 退 7，run.json interrupted', async () => {
    const perfCli = require('../../../electron/perf-cli.js');
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const outDir = makeOut(root);
    const jmx = writeJmx(root);
    const bat = makeFakeJmeter(root, { sleepMs: 30000, lines: ['READY-TO-STOP'], pidFile: 'sleep-pid.txt' });
    const jdk = makeFakeJdk(root);
    const signals = new EventEmitter();
    let outBuf = '';
    let errBuf = '';
    const io = {
      env: cleanEnv({ PM_DATA_DIR: data, APPDATA: path.join(root, 'appdata') }),
      stdout: { write: (s: string) => { outBuf += String(s); return true; } },
      stderr: { write: (s: string) => { errBuf += String(s); return true; } },
      signals,
    };
    const p = perfCli.main([
      'run', '--script', jmx, '--out', outDir, '--jmeter', bat, '--java-home', jdk, '--json',
    ], io);
    // 等假 JMeter 打出 READY-TO-STOP
    const t0 = Date.now();
    while (!errBuf.includes('READY-TO-STOP')) {
      if (Date.now() - t0 > 10000) throw new Error(`CLI did not start in time; stderr=${errBuf}`);
      await new Promise((r) => setTimeout(r, 25));
    }
    signals.emit('SIGINT');
    const code = await Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(new Error('CLI did not exit after SIGINT')), 12000)),
    ]);
    expect(code).toBe(7);
    const j = parseSingleJson(outBuf);
    expect(j.ok).toBe(false);
    expect(j.error.code).toBe('E_INTERRUPTED');
    expect(j.error.exitCode).toBe(7);
    expect(errBuf).toContain('READY-TO-STOP');
    const runDirs = findRunDirs(outDir);
    expect(runDirs.length).toBe(1);
    const rj: any = JSON.parse(fs.readFileSync(path.join(runDirs[0], 'run.json'), 'utf8'));
    expect(rj.status).toBe('interrupted');
    expect(rj.error).toMatchObject({ stage: 'run', code: 'INTERRUPTED' });
  }, 30000);
});

describe('perf-cli · 纯 Node 约束', () => {
  it('源码不含 require(\'electron\') / require(\'./ipc-*\') / require(\'./main\')，并复用 perf-env / perf-runner 内核', () => {
    const src = fs.readFileSync(CLI, 'utf8');
    // 去掉注释后再查（文件头说明里会提到「不 require('electron')」）
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(/require\s*\(\s*['"]electron['"]\s*\)/.test(code)).toBe(false);
    expect(/require\s*\(\s*['"]\.\/(?:ipc-|main\b)/.test(code)).toBe(false);
    expect(code).toContain("require('./perf-env')");
    expect(code).toContain("require('./perf-runner')");
  });
});

/* ======================= M2-E：runs list / compare / export（§1.8 / §6.2） ======================= */

/** 40 样本合成 jtl（≥30，按 F-QA-06；2 个失败样本 code 500 → errorPct 5%）：两次不同节拍/耗时 → 可比且可判定 */
function makeJtl40(tsStep: number, elapsedBase: number): string {
  const header = 'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect';
  const out = [header];
  for (let i = 0; i < 40; i++) {
    const ts = 1000 + i * tsStep;
    const elapsed = elapsedBase + (i % 10);
    const fail = i >= 38;
    out.push(`${ts},${elapsed},${fail ? 'API-1' : 'API-0'},${fail ? '500' : '200'},${fail ? 'ERR' : 'OK'},TG 1-1,text,${fail ? 'false' : 'true'},,1,0,1,1,http://h/api,0,0,0`);
  }
  return out.join('\n') + '\n';
}

/** 覆盖假 JMeter 的 scenario.json（同一 fake 目录连续换场景） */
function setScenario(bat: string, scenario: Record<string, any>) {
  fs.writeFileSync(path.join(path.dirname(bat), 'scenario.json'), JSON.stringify(scenario), 'utf8');
}

/** 进程内调 CLI main（注入 stdout/stderr/env；读类子命令不碰信号） */
async function runMain(args: string[], envOver: Record<string, string | undefined> = {}) {
  const perfCli = require('../../../electron/perf-cli.js');
  let out = '';
  let err = '';
  const io = {
    env: cleanEnv({ APPDATA: '', ...envOver }),
    stdout: { write: (s: string) => { out += String(s); return true; } },
    stderr: { write: (s: string) => { err += String(s); return true; } },
  };
  const code = await perfCli.main(args, io);
  return { code: code as number, stdout: out, stderr: err };
}

interface TwoRunFixture {
  root: string; data: string; outDir: string; jmx: string; bat: string; jdk: string; key: string;
  r1: any; r2: any; dir1: string; dir2: string;
}

/**
 * 夹具：用假 JMeter 经 CLI `run` 真跑两次可比运行（settings.jmeterOutDir = outDir；#001 基线 → #002 提升）。
 * #001：tsStep 10 / elapsed 100 → tps 102.56、p95 109；#002：tsStep 5 / elapsed 90 → tps 205.13、p95 99；错误率均 5%。
 */
function makeTwoRuns(): TwoRunFixture {
  const root = tmpRoot();
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  const outDir = makeOut(root);
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ jmeterOutDir: outDir }), 'utf8');
  const jmx = writeJmx(root);
  const bat = makeFakeJmeter(root, baseScenario({ jtl: makeJtl40(10, 100), writeReport: false }));
  const jdk = makeFakeJdk(root);
  const env = { PM_DATA_DIR: data };
  const r1 = runCli(['run', '--script', jmx, '--threads', '10', '--loops', '4', '--jmeter', bat, '--java-home', jdk, '--json'], env);
  expect(r1.status).toBe(0);
  const j1 = parseSingleJson(r1.stdout);
  setScenario(bat, baseScenario({ jtl: makeJtl40(5, 90), writeReport: false }));
  const r2 = runCli(['run', '--script', jmx, '--threads', '10', '--loops', '4', '--jmeter', bat, '--java-home', jdk, '--json'], env);
  expect(r2.status).toBe(0);
  const j2 = parseSingleJson(r2.stdout);
  expect(j2.compare && j2.compare.verdict).toBe('improved');
  const key = scriptKeyOf(path.resolve(jmx));
  return { root, data, outDir, jmx, bat, jdk, key, r1: j1, r2: j2, dir1: path.join(outDir, key, '001'), dir2: path.join(outDir, key, '002') };
}

describe('perf-cli · M2-E runs list（只读 run.json、seq 降序、--limit、--json 单行）', () => {
  it('runs list --script … --out … --json：单行 { scriptKey, runs }，seq 降序 [2,1]，记录=run.json 全文；删掉 jtl 仍能列出（不读 jtl）', async () => {
    const fx = makeTwoRuns();
    // 删掉两次运行的 result.jtl：若 list 依赖 jtl 就会失败/丢指标
    for (const d of [fx.dir1, fx.dir2]) fs.rmSync(path.join(d, 'result.jtl'), { force: true });
    expect(fs.existsSync(path.join(fx.dir1, 'result.jtl'))).toBe(false);
    const r = await runMain(['runs', 'list', '--script', fx.jmx, '--out', fx.outDir, '--json'], { PM_DATA_DIR: fx.data });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout.trimEnd().split('\n').length).toBe(1);
    const j = parseSingleJson(r.stdout);
    expect(Object.keys(j).sort()).toEqual(['runs', 'scriptKey']);
    expect(j.scriptKey).toBe(fx.key);
    expect(j.scriptKey).toMatch(/^plan-[0-9a-f]{8}$/);
    expect(j.runs.map((x: any) => x.seq)).toEqual([2, 1]);

    const rj2: any = JSON.parse(fs.readFileSync(path.join(fx.dir2, 'run.json'), 'utf8'));
    const rj1: any = JSON.parse(fs.readFileSync(path.join(fx.dir1, 'run.json'), 'utf8'));
    // 每条 = 对应 run.json 原样（只多了 seq 以目录名为准，这里一致）
    expect(j.runs[0]).toEqual(rj2);
    expect(j.runs[1]).toEqual(rj1);
    expect(j.runs[0]).toMatchObject({ runId: fx.r2.runId, seq: 2, status: 'success', saved: true, metricsSource: 'jtl' });
    expect(j.runs[0].metrics).toMatchObject({ samples: 40, errors: 2, errorPct: 5, omitted: false });
    expect(j.runs[0].params).toMatchObject({ threads: 10, loops: 4 });
    expect(j.runs[0].compare).toEqual(rj2.compare);
    expect(j.runs[0].compare).toMatchObject({ verdict: 'improved', verdictLabel: '提升', baselineRunId: fx.r1.runId, baselineSeq: 1 });
    expect(j.runs[0].artifacts.jtl).toBe(path.join(fx.dir2, 'result.jtl')); // 记录原样返回，不校验文件存在
    expect(j.runs[1]).toMatchObject({ runId: fx.r1.runId, seq: 1, status: 'success' });
    expect(j.runs[1].compare).toBeNull();
    expect(j.runs[1].metrics.samples).toBe(40);
  });

  it('不给 --out 走默认输出根（settings.jmeterOutDir > <DATA_DIR>/perf-runs）；人类可读表格列齐全；--limit 生效', async () => {
    const fx = makeTwoRuns();
    const env = { PM_DATA_DIR: fx.data };
    const rj2: any = JSON.parse(fs.readFileSync(path.join(fx.dir2, 'run.json'), 'utf8'));

    // 1) settings.jmeterOutDir 生效（fixture 已写）→ 不给 --out 也能列出；非 --json → 表格
    const r1 = await runMain(['runs', 'list', '--script', fx.jmx], env);
    expect(r1.code).toBe(0);
    expect(r1.stderr).toBe('');
    const lines = r1.stdout.trimEnd().split(/\r?\n/);
    expect(lines.length).toBe(4); // 标题 + 表头 + 2 行
    expect(lines[0]).toContain('scriptKey');
    expect(lines[0]).toContain(fx.key);
    const header = lines[1];
    for (const col of ['seq', 'status', 'startedAt', 'threads×loops', 'samples', 'errorPct', 'p95', 'tps', 'verdict', 'saved']) {
      expect(header).toContain(col);
    }
    const row2 = lines[2];
    const row1 = lines[3];
    expect(row2).toContain('002');
    expect(row2).toContain('success');
    expect(row2).toContain(String(rj2.startedAt));
    expect(row2).toContain('10×4');
    expect(row2).toContain('40');
    expect(row2).toContain('5');
    expect(row2).toContain('99');
    expect(row2).toContain('205.13');
    expect(row2).toContain('提升');
    expect(row2).toContain('是');
    expect(row1).toContain('001');
    expect(row1).toContain('102.56');
    expect(row1).toContain('—'); // 首次无 compare → verdict —

    // 2) --limit 1 → 只剩 seq 2（JSON 单行 + 人类表格都只 1 行数据）
    const r2 = await runMain(['runs', 'list', '--script', fx.jmx, '--json', '--limit', '1'], env);
    expect(r2.code).toBe(0);
    const j2 = parseSingleJson(r2.stdout);
    expect(j2.runs.map((x: any) => x.seq)).toEqual([2]);
    expect(j2.runs[0].runId).toBe(fx.r2.runId);
    const r2h = await runMain(['runs', 'list', '--script', fx.jmx, '--limit', '1'], env);
    expect(r2h.code).toBe(0);
    expect(r2h.stdout.trimEnd().split(/\r?\n/).length).toBe(3);

    // 3) 既无 --out 又无 settings.jmeterOutDir → <DATA_DIR>/perf-runs（run 子命令的默认落点）
    const data3 = path.join(fx.root, 'data3');
    fs.mkdirSync(data3, { recursive: true });
    const r3run = runCli(['run', '--script', fx.jmx, '--threads', '10', '--loops', '4', '--jmeter', fx.bat, '--java-home', fx.jdk, '--json'], { PM_DATA_DIR: data3 });
    expect(r3run.status).toBe(0);
    const j3run = parseSingleJson(r3run.stdout);
    expect(path.resolve(j3run.runDir).startsWith(path.resolve(data3, 'perf-runs') + path.sep)).toBe(true);
    const r3 = await runMain(['runs', 'list', '--script', fx.jmx, '--json'], { PM_DATA_DIR: data3 });
    expect(r3.code).toBe(0);
    const j3 = parseSingleJson(r3.stdout);
    expect(j3.runs.length).toBe(1);
    expect(j3.runs[0].runId).toBe(j3run.runId);
  });

  it('runs list 错误：缺 --script / 未知参数 / --limit 非法 / runs 非 list → 2；脚本不存在 / 输出目录不存在 / 无该脚本记录目录 → 4（--json 失败外壳）', async () => {
    const fx = makeTwoRuns();
    const env = { PM_DATA_DIR: fx.data };
    const u1 = await runMain(['runs', 'list', '--out', fx.outDir], env);
    expect(u1.code).toBe(2);
    expect(u1.stderr).toContain('--script');

    const u2 = await runMain(['runs', 'list', '--script', fx.jmx, '--bogus', '--json'], env);
    expect(u2.code).toBe(2);
    const ju2 = parseSingleJson(u2.stdout);
    expect(ju2.ok).toBe(false);
    expect(ju2.error.code).toBe('E_USAGE');
    expect(ju2.error.exitCode).toBe(2);
    expect(u2.stderr).toContain('未知参数');

    const u3 = await runMain(['runs', 'list', '--script', fx.jmx, '--limit', '0'], env);
    expect(u3.code).toBe(2);
    expect(u3.stderr).toContain('--limit');
    const u4 = await runMain(['runs', 'list', '--script', fx.jmx, '--limit', 'abc'], env);
    expect(u4.code).toBe(2);
    expect(u4.stderr).toContain('--limit');
    const u5 = await runMain(['runs'], env);
    expect(u5.code).toBe(2);
    expect(u5.stderr).toContain('runs');
    const u6 = await runMain(['runs', 'bogus', '--script', fx.jmx], env);
    expect(u6.code).toBe(2);
    expect(u6.stderr).toContain('未知子命令');

    const u7 = await runMain(['runs', 'list', '--script', path.join(fx.root, 'nope.jmx'), '--json'], env);
    expect(u7.code).toBe(4);
    const ju7 = parseSingleJson(u7.stdout);
    expect(ju7.ok).toBe(false);
    expect(ju7.error.code).toBe('E_USAGE');
    expect(ju7.error.exitCode).toBe(4);
    expect(ju7.error.message).toContain('脚本不存在');
    expect(u7.stderr).toContain('脚本不存在');

    const u8 = await runMain(['runs', 'list', '--script', fx.jmx, '--out', path.join(fx.root, 'no-such-out'), '--json'], env);
    expect(u8.code).toBe(4);
    const ju8 = parseSingleJson(u8.stdout);
    expect(ju8.ok).toBe(false);
    expect(ju8.error.code).toBe('E_USAGE');
    expect(ju8.error.exitCode).toBe(4);
    expect(ju8.error.message).toContain('输出目录不存在');

    const freshOut = makeOut(fx.root, 'fresh-out');
    const u9 = await runMain(['runs', 'list', '--script', fx.jmx, '--out', freshOut, '--json'], env);
    expect(u9.code).toBe(4);
    const ju9 = parseSingleJson(u9.stdout);
    expect(ju9.ok).toBe(false);
    expect(ju9.error.code).toBe('E_USAGE');
    expect(ju9.error.exitCode).toBe(4);
    expect(ju9.error.message).toContain('没有找到该脚本的运行记录');
    expect(ju9.error.message).toContain(fx.key);
    expect(fs.readdirSync(freshOut)).toEqual([]); // 只读：不建目录

    const u10 = await runMain(['runs', 'list', '--script', path.join(fx.root, 'a.txt')], env);
    expect(u10.code).toBe(2);
    expect(u10.stderr).toContain('.jmx');
  });
});

describe('perf-cli · M2-E compare（A=基线、B=本次；输出与 run.json.compare 同构）', () => {
  it('compare <A> <B> --json（不给 --out 走 settings.jmeterOutDir）：单行快照与 #002 的 run.json.compare 深等；交换 A/B → 以 #002 为基线、结论下降；只读不落盘', async () => {
    const fx = makeTwoRuns();
    const env = { PM_DATA_DIR: fx.data };
    const rj2: any = JSON.parse(fs.readFileSync(path.join(fx.dir2, 'run.json'), 'utf8'));
    const before1 = fs.readdirSync(fx.dir1).sort();
    const before2 = fs.readdirSync(fx.dir2).sort();

    const r = await runMain(['compare', fx.r1.runId, fx.r2.runId, '--json'], env);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout.trimEnd().split('\n').length).toBe(1);
    const snap = parseSingleJson(r.stdout);
    expect(snap).toEqual(rj2.compare);
    expect(snap.ruleVersion).toBe(1);
    expect(snap.computedAt).toBe(rj2.endedAt);
    expect(snap.baselineRunId).toBe(fx.r1.runId);
    expect(snap.baselineSeq).toBe(1);
    expect(snap.baselineLocked).toBe(false);
    expect(snap.baselineFallback).toBe(false);
    expect(snap.comparable).toBe(true);
    expect(snap.reasons).toEqual([]);
    expect(snap.warnings).toEqual([]);
    expect(snap.verdict).toBe('improved');
    expect(snap.verdictLabel).toBe('提升');
    expect(snap.thresholds).toEqual(DEFAULT_THRESHOLDS);
    expect(snap.deltas.map((d: any) => d.metric)).toEqual(['tps', 'samples', 'spanMs', 'avg', 'p50', 'p90', 'p95', 'p99', 'max', 'errors', 'errorPct']);
    const tps = snap.deltas.find((d: any) => d.metric === 'tps');
    expect(tps).toMatchObject({ baseline: 102.56, current: 205.13, verdict: 'better' });
    expect(tps.deltaPct).toBeGreaterThan(90);
    expect(snap.deltas.find((d: any) => d.metric === 'p95')).toMatchObject({ baseline: 109, current: 99, deltaPct: -9.17, verdict: 'better' });
    expect(snap.deltas.find((d: any) => d.metric === 'errorPct')).toMatchObject({ baseline: 5, current: 5, deltaPp: 0, verdict: 'flat' });

    // 只读：两个 run 目录都没多出文件
    expect(fs.readdirSync(fx.dir1).sort()).toEqual(before1);
    expect(fs.readdirSync(fx.dir2).sort()).toEqual(before2);

    // 方向：交换 A/B → A=#002 为基线、B=#001 为本次 → 下降
    const rev = await runMain(['compare', fx.r2.runId, fx.r1.runId, '--json'], env);
    expect(rev.code).toBe(0);
    const snapRev = parseSingleJson(rev.stdout);
    expect(snapRev.baselineRunId).toBe(fx.r2.runId);
    expect(snapRev.baselineSeq).toBe(2);
    expect(snapRev.comparable).toBe(true);
    expect(snapRev.verdict).toBe('degraded');
    expect(snapRev.verdictLabel).toBe('下降');
    expect(snapRev.deltas.find((d: any) => d.metric === 'tps')).toMatchObject({ baseline: 205.13, current: 102.56 });
    expect(snapRev.deltas.find((d: any) => d.metric === 'tps').verdict).toBe('worse');
    expect(snapRev.deltas.find((d: any) => d.metric === 'p95').verdict).toBe('worse');
  });

  it('compare 非 --json：stdout 即 compare.md 同源正文（renderCompareMarkdown 过 redactText）；<DATA_DIR>/perf-compare.json 阈值生效', async () => {
    const fx = makeTwoRuns();
    const env = { PM_DATA_DIR: fx.data };
    const rj2: any = JSON.parse(fs.readFileSync(path.join(fx.dir2, 'run.json'), 'utf8'));
    const rj1: any = JSON.parse(fs.readFileSync(path.join(fx.dir1, 'run.json'), 'utf8'));
    const r = await runMain(['compare', fx.r1.runId, fx.r2.runId, '--out', fx.outDir], env);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toBe(redactText(renderCompareMarkdown(rj2, rj1, rj2.compare)));
    expect(r.stdout).toContain('# 运行对比报告');
    expect(r.stdout).toContain('**结论：提升**');
    expect(r.stdout).toContain('| 指标 | 基线 | 本次 | Δ | 判定 |');
    expect(r.stdout).toContain('| TPS | 102.56 | 205.13 |');
    expect(r.stdout).not.toMatch(/NaN|undefined|Infinity/);

    // 阈值可配：<DATA_DIR>/perf-compare.json（noiseBandPct 上限 clamp 100）→ 反向比较（当前 #001、基线 #002）全落噪声带 → flat
    fs.writeFileSync(path.join(fx.data, 'perf-compare.json'), JSON.stringify({ noiseBandPct: 100 }), 'utf8');
    const r2 = await runMain(['compare', fx.r2.runId, fx.r1.runId, '--json', '--out', fx.outDir], env);
    expect(r2.code).toBe(0);
    const snap2 = parseSingleJson(r2.stdout);
    expect(snap2.thresholds.noiseBandPct).toBe(100);
    expect(snap2.baselineRunId).toBe(fx.r2.runId);
    expect(snap2.verdict).toBe('flat');
    expect(snap2.verdictLabel).toBe('基本持平');
    // 不给 --out 时同样读 <DATA_DIR>/perf-compare.json（走 settings.jmeterOutDir 定位）
    const r3 = await runMain(['compare', fx.r2.runId, fx.r1.runId, '--json'], env);
    expect(r3.code).toBe(0);
    expect(parseSingleJson(r3.stdout)).toEqual(snap2);
  });

  it('compare 错误：缺位置参数 / 多给 / 未知参数 → 2；runId 找不到（含格式非法、默认根下无记录）→ 4（--json 失败外壳）', async () => {
    const fx = makeTwoRuns();
    const env = { PM_DATA_DIR: fx.data };
    const u1 = await runMain(['compare', fx.r1.runId], env);
    expect(u1.code).toBe(2);
    expect(u1.stderr).toContain('compare');
    const u2 = await runMain(['compare', fx.r1.runId, fx.r2.runId, fx.r1.runId], env);
    expect(u2.code).toBe(2);
    expect(u2.stderr).toContain('多余');
    const u3 = await runMain(['compare', fx.r1.runId, fx.r2.runId, '--bogus'], env);
    expect(u3.code).toBe(2);
    expect(u3.stderr).toContain('未知参数');

    const u4 = await runMain(['compare', '/not/a/runid', fx.r2.runId, '--json'], env);
    expect(u4.code).toBe(4);
    const ju4 = parseSingleJson(u4.stdout);
    expect(ju4.ok).toBe(false);
    expect(ju4.error.code).toBe('E_USAGE');
    expect(ju4.error.exitCode).toBe(4);
    expect(ju4.error.message).toContain('找不到运行记录');
    expect(ju4.error.message).toContain('/not/a/runid');
    expect(u4.stderr).toContain('找不到运行记录');

    const u5 = await runMain(['compare', fx.r1.runId, 'r-20990101-000000-ffff', '--json'], env);
    expect(u5.code).toBe(4);
    const ju5 = parseSingleJson(u5.stdout);
    expect(ju5.ok).toBe(false);
    expect(ju5.error.code).toBe('E_USAGE');
    expect(ju5.error.exitCode).toBe(4);
    expect(ju5.error.message).toContain('r-20990101-000000-ffff');

    // 默认输出根下没有任何记录（无 settings、无 perf-runs）→ 找不到 → 4，且不建目录
    const dataEmpty = path.join(fx.root, 'data-empty');
    fs.mkdirSync(dataEmpty, { recursive: true });
    const u6 = await runMain(['compare', fx.r1.runId, fx.r2.runId, '--json'], { PM_DATA_DIR: dataEmpty });
    expect(u6.code).toBe(4);
    expect(parseSingleJson(u6.stdout).error.exitCode).toBe(4);
    expect(fs.existsSync(path.join(dataEmpty, 'perf-runs'))).toBe(false);
  });
});

describe('perf-cli · M2-E export --which compare|metrics（落 run 目录或 --out；redactText；覆盖写幂等）', () => {
  it('export <run2> --which compare --json：写 <runDir>/compare.md，单行 { ok:true, path, which }，正文与 renderCompareMarkdown 同源，重复导出覆盖幂等', async () => {
    const fx = makeTwoRuns();
    const env = { PM_DATA_DIR: fx.data };
    const rj2: any = JSON.parse(fs.readFileSync(path.join(fx.dir2, 'run.json'), 'utf8'));
    const rj1: any = JSON.parse(fs.readFileSync(path.join(fx.dir1, 'run.json'), 'utf8'));
    const expected = redactText(renderCompareMarkdown(rj2, rj1, rj2.compare));

    const r = await runMain(['export', fx.r2.runId, '--which', 'compare', '--json'], env);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout.trimEnd().split('\n').length).toBe(1);
    const j = parseSingleJson(r.stdout);
    expect(Object.keys(j).sort()).toEqual(['ok', 'path', 'which']);
    expect(j).toEqual({ ok: true, path: path.join(fx.dir2, 'compare.md'), which: 'compare' });
    expect(fs.existsSync(j.path)).toBe(true);
    expect(fs.existsSync(path.join(fx.dir1, 'compare.md'))).toBe(false); // 只写该 run 目录
    const text = fs.readFileSync(j.path, 'utf8');
    expect(text).toBe(expected);
    expect(text).toContain('# 运行对比报告');
    expect(text).toContain('**结论：提升**');
    expect(text).toContain('| 指标 | 基线 | 本次 | Δ | 判定 |');
    expect(text).toContain('| TPS | 102.56 | 205.13 |');
    expect(text).toContain('| P95(ms) | 109 | 99 |');
    expect(text).not.toMatch(/NaN|undefined|Infinity/);
    expect(text.length).toBeGreaterThan(0);

    // 默认 --which 就是 compare；覆盖写幂等（同 path / 同内容）
    const r2 = await runMain(['export', fx.r2.runId, '--json'], env);
    expect(r2.code).toBe(0);
    expect(parseSingleJson(r2.stdout)).toEqual({ ok: true, path: path.join(fx.dir2, 'compare.md'), which: 'compare' });
    expect(fs.readFileSync(path.join(fx.dir2, 'compare.md'), 'utf8')).toBe(text);
    // M4-C：写 run 目录时回填 artifacts.compareMd（与 IPC perf:export 对齐），其余 artifacts 保留
    const rj2After: any = JSON.parse(fs.readFileSync(path.join(fx.dir2, 'run.json'), 'utf8'));
    expect(rj2After.artifacts.jtl).toBe(rj2.artifacts.jtl);
    expect(rj2After.artifacts.compareMd).toBe(path.join(fx.dir2, 'compare.md'));
  });

  it('export <run2> --which metrics --json：<runDir>/metrics.csv，UTF-8 BOM + 列头「指标名,本次,基线,Δ%」+ 11 指标行（值=snapshot.deltas），与 buildMetricsCsv 同源、幂等', async () => {
    const fx = makeTwoRuns();
    const env = { PM_DATA_DIR: fx.data };
    const rj2: any = JSON.parse(fs.readFileSync(path.join(fx.dir2, 'run.json'), 'utf8'));
    const snap = rj2.compare;
    const r = await runMain(['export', fx.r2.runId, '--which', 'metrics', '--json'], env);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    const j = parseSingleJson(r.stdout);
    expect(j).toEqual({ ok: true, path: path.join(fx.dir2, 'metrics.csv'), which: 'metrics' });
    const text = fs.readFileSync(j.path, 'utf8');
    expect(text.charCodeAt(0)).toBe(0xFEFF); // UTF-8 BOM（Excel 打开不乱码）
    const lines = text.slice(1).split('\r\n').filter((l) => l.length > 0);
    expect(lines[0]).toBe('指标名,本次,基线,Δ%');
    expect(lines.length).toBe(12); // 列头 + 11 指标
    const d = (metric: string) => snap.deltas.find((x: any) => x.metric === metric);
    const expectRow = (metric: string, label: string) => {
      const row = lines.find((l) => l.startsWith(label + ','));
      const dd = d(metric);
      expect(row).toBe(`${label},${dd.current},${dd.baseline},${dd.deltaPct}`);
    };
    expectRow('tps', 'TPS');
    expectRow('samples', '样本数');
    expectRow('p95', 'P95(ms)');
    expectRow('errorPct', '错误率(%)');
    expect(text).toContain('TPS,205.13,102.56,');
    expect(text).not.toMatch(/NaN|undefined|Infinity/);
    expect(text).toBe(buildMetricsCsv(rj2, snap));

    // 幂等覆盖：再导一次同 path / 同内容
    const r2 = await runMain(['export', fx.r2.runId, '--which', 'metrics', '--json'], env);
    expect(r2.code).toBe(0);
    expect(parseSingleJson(r2.stdout)).toEqual({ ok: true, path: j.path, which: 'metrics' });
    expect(fs.readFileSync(j.path, 'utf8')).toBe(text);
  });

  it('export --out DIR：落到 DIR/compare.md 与 DIR/metrics.csv（不写 run 目录）；无快照 → compare 报 COMPARE_UNAVAILABLE/4 且不落文件；metrics 无快照仍可导出（基线/Δ% 留空）', async () => {
    const fx = makeTwoRuns();
    const env = { PM_DATA_DIR: fx.data };
    const dest = path.join(fx.root, 'export-dest'); // 尚不存在 → CLI 负责创建
    const rc = await runMain(['export', fx.r2.runId, '--which', 'compare', '--out', dest, '--json'], env);
    expect(rc.code).toBe(0);
    expect(parseSingleJson(rc.stdout)).toEqual({ ok: true, path: path.join(dest, 'compare.md'), which: 'compare' });
    expect(fs.existsSync(path.join(dest, 'compare.md'))).toBe(true);
    expect(fs.existsSync(path.join(fx.dir2, 'compare.md'))).toBe(false);
    expect(fs.readFileSync(path.join(dest, 'compare.md'), 'utf8')).toContain('**结论：提升**');

    const rm = await runMain(['export', fx.r2.runId, '--which', 'metrics', '--out', dest, '--json'], env);
    expect(rm.code).toBe(0);
    expect(parseSingleJson(rm.stdout)).toEqual({ ok: true, path: path.join(dest, 'metrics.csv'), which: 'metrics' });
    expect(fs.existsSync(path.join(dest, 'metrics.csv'))).toBe(true);
    expect(fs.existsSync(path.join(fx.dir2, 'metrics.csv'))).toBe(false);

    // 无 compare 快照的 #001：compare → COMPARE_UNAVAILABLE / 4（明确错误），不落任何文件
    const rbad = await runMain(['export', fx.r1.runId, '--which', 'compare', '--json'], env);
    expect(rbad.code).toBe(4);
    const jbad = parseSingleJson(rbad.stdout);
    expect(jbad.ok).toBe(false);
    expect(jbad.error.code).toBe('COMPARE_UNAVAILABLE');
    expect(jbad.error.exitCode).toBe(4);
    expect(jbad.error.message).toContain('COMPARE_UNAVAILABLE');
    expect(rbad.stderr).toContain('COMPARE_UNAVAILABLE');
    expect(fs.existsSync(path.join(fx.dir1, 'compare.md'))).toBe(false);

    // 无快照也可导出 metrics：列头 + BOM 仍在，基线/Δ% 列为空、无 NaN/undefined
    const r1m = await runMain(['export', fx.r1.runId, '--which', 'metrics', '--json'], env);
    expect(r1m.code).toBe(0);
    const j1m = parseSingleJson(r1m.stdout);
    expect(j1m).toEqual({ ok: true, path: path.join(fx.dir1, 'metrics.csv'), which: 'metrics' });
    const t1 = fs.readFileSync(j1m.path, 'utf8');
    expect(t1.charCodeAt(0)).toBe(0xFEFF);
    expect(t1).toContain('指标名,本次,基线,Δ%');
    expect(t1).toContain('TPS,102.56,,');
    expect(t1).not.toMatch(/NaN|undefined/);
    expect(fs.existsSync(path.join(fx.dir2, 'metrics.csv'))).toBe(false); // 上一轮 --out 导出没写 run 目录
  });

  it('export compare 落盘前过 redactText：脚本名里的 token=… 被打码、原文不出现', async () => {
    const fx = makeTwoRuns();
    const env = { PM_DATA_DIR: fx.data };
    const rjPath = path.join(fx.dir2, 'run.json');
    const rj2: any = JSON.parse(fs.readFileSync(rjPath, 'utf8'));
    rj2.script = { ...rj2.script, name: 'plan.jmx?token=abc12345secret' };
    fs.writeFileSync(rjPath, JSON.stringify(rj2, null, 1), 'utf8');
    const r = await runMain(['export', fx.r2.runId, '--which', 'compare', '--json'], env);
    expect(r.code).toBe(0);
    const j = parseSingleJson(r.stdout);
    const text = fs.readFileSync(j.path, 'utf8');
    expect(text).toContain('token=***');
    expect(text).not.toContain('abc12345secret');
    expect(text.split('\n')[0]).toBe('# 运行对比报告');
    expect(text).toContain('**结论：提升**');
  });

  it('export 错误：缺 runId / 多给位置参数 / 未知参数 / --which 非法（bogus、html）→ 2；runId 找不到 → 4；写盘失败 → E_PERSIST/8', async () => {
    const fx = makeTwoRuns();
    const env = { PM_DATA_DIR: fx.data };
    const u1 = await runMain(['export'], env);
    expect(u1.code).toBe(2);
    expect(u1.stderr).toContain('export');
    const u2 = await runMain(['export', fx.r2.runId, fx.r1.runId], env);
    expect(u2.code).toBe(2);
    expect(u2.stderr).toContain('多余');
    const u3 = await runMain(['export', fx.r2.runId, '--bogus'], env);
    expect(u3.code).toBe(2);
    expect(u3.stderr).toContain('未知参数');

    const u4 = await runMain(['export', fx.r2.runId, '--which', 'bogus', '--json'], env);
    expect(u4.code).toBe(2);
    const ju4 = parseSingleJson(u4.stdout);
    expect(ju4.ok).toBe(false);
    expect(ju4.error.code).toBe('E_USAGE');
    expect(ju4.error.exitCode).toBe(2);
    expect(u4.stderr).toContain('--which');

    // M4-C 起 summary / json 已支持（见下方 M4-C 用例）；未知 which 仍为用法错误 2
    const uu = await runMain(['export', fx.r2.runId, '--which', 'html'], env);
    expect(uu.code).toBe(2);
    expect(uu.stderr).toContain('--which');
    expect(fs.existsSync(path.join(fx.dir2, 'summary.md'))).toBe(false);

    const u5 = await runMain(['export', 'r-20990101-000000-ffff', '--which', 'metrics', '--json'], env);
    expect(u5.code).toBe(4);
    const ju5 = parseSingleJson(u5.stdout);
    expect(ju5.ok).toBe(false);
    expect(ju5.error.code).toBe('E_USAGE');
    expect(ju5.error.exitCode).toBe(4);
    expect(ju5.error.message).toContain('找不到运行记录');
    expect(ju5.error.message).toContain('r-20990101-000000-ffff');

    // 写盘失败：--out 指向一个已存在的文件（不是目录）→ E_PERSIST / 8
    const blocker = path.join(fx.root, 'blocker-file');
    fs.writeFileSync(blocker, 'x', 'utf8');
    const u6 = await runMain(['export', fx.r2.runId, '--which', 'compare', '--out', blocker, '--json'], env);
    expect(u6.code).toBe(8);
    const ju6 = parseSingleJson(u6.stdout);
    expect(ju6.ok).toBe(false);
    expect(ju6.error.code).toBe('E_PERSIST');
    expect(ju6.error.exitCode).toBe(8);
    expect(u6.stderr).toContain('E_PERSIST');
  });
});

describe('perf-cli · M2-E 纯 Node 约束（复用 perf-compare / perf-redact / perf-store）', () => {
  it('源码不 require electron / ./ipc-* / ./main；新增子命令只复用 perf-compare（渲染）/ perf-redact（脱敏）/ perf-store（读记录）', () => {
    const src = fs.readFileSync(CLI, 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(/require\s*\(\s*['"]electron['"]\s*\)/.test(code)).toBe(false);
    expect(/require\s*\(\s*['"]\.\/(?:ipc-|main\b)/.test(code)).toBe(false);
    expect(code).toContain("require('./perf-compare')");
    expect(code).toContain("require('./perf-redact')");
    expect(code).toContain("require('./perf-store')");
    expect(code).toContain('renderCompareMarkdown');
    expect(code).toContain('buildMetricsCsv');
    expect(code).toContain('redactText');
    expect(code).toContain('findRunById');
    expect(code).toContain('listRunRecords');
  });
});

/* ======================= M4-C：run 保存开关 / --trial / export summary|json（§1.8 / §6.4 M4-C；AC-05/06/49/21） ======================= */

/** 5 行样本（label=查询）：fail=true → 第 5 行 responseCode 500 失败；false → 全成功 */
function cliJtl5(fail: boolean): string {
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

describe('perf-cli · M4-C run 保存开关（--no-save / --save-log / --no-save-log；映射 runner saveResult/saveLog）', () => {
  function saveFixture() {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const outDir = makeOut(root);
    const jmx = writeJmx(root);
    const bat = makeFakeJmeter(root, baseScenario({ writeReport: true, engineLog: 'engine-line\n' }));
    const jdk = makeFakeJdk(root);
    return { root, data, outDir, jmx, bat, jdk, env: { PM_DATA_DIR: data } };
  }
  const ART_EMPTY = { dir: '', jtl: '', log: '', engineLog: '', report: '', summary: '', compareMd: '', metricsCsv: '' };

  it('run --no-save --json（report 模式，日志默认保存）：run.json 保留、result.jtl 与 report/ 已删（artifacts.jtl/report === ""）；jmeter.log 与 jmeter-engine.log 保留；saved true；退出 0', () => {
    const f = saveFixture();
    const r = runCli(['run', '--script', f.jmx, '--no-save', '--mode', 'report', '--out', f.outDir, '--jmeter', f.bat, '--java-home', f.jdk, '--json'], f.env);
    expect(r.status).toBe(0);
    const j = parseSingleJson(r.stdout);
    const runDir = j.runDir as string;
    expect(j.ok).toBe(true);
    expect(j.saved).toBe(true);
    expect(j.artifacts.jtl).toBe('');
    expect(j.artifacts.report).toBe('');
    expect(j.artifacts.log).toBe(path.join(runDir, 'jmeter.log'));
    expect(j.artifacts.engineLog).toBe(path.join(runDir, 'jmeter-engine.log'));
    expect(fs.existsSync(path.join(runDir, 'result.jtl'))).toBe(false);
    expect(fs.existsSync(path.join(runDir, 'report'))).toBe(false);
    expect(fs.existsSync(path.join(runDir, 'jmeter.log'))).toBe(true);
    expect(fs.existsSync(path.join(runDir, 'jmeter-engine.log'))).toBe(true);
    expect(fs.readdirSync(runDir).sort()).toEqual(['jmeter-engine.log', 'jmeter.log', 'run.json']);
    const rj: any = JSON.parse(fs.readFileSync(j.runJsonPath, 'utf8'));
    expect(rj.artifacts).toEqual(j.artifacts);
    expect(rj.saved).toBe(true);
    expect(rj.status).toBe('success');
    expect(rj.metrics.samples).toBe(1);
    expect(rj.metrics.omitted).toBe(false);
    expect(rj.metricsSource).toBe('jtl');
    expect(j.metrics.samples).toBe(1);
    expect(j.jtlPath).toBe('');
    expect(j.reportDir).toBe('');
  });

  it('run --no-save --no-save-log --json（report 模式，假 JMeter 写了 jtl/report/引擎日志）：run 目录只留 run.json；artifacts 全空、saved false；metrics 仍完整；退出 0', () => {
    const f = saveFixture();
    const r = runCli(['run', '--script', f.jmx, '--no-save', '--no-save-log', '--mode', 'report', '--out', f.outDir, '--jmeter', f.bat, '--java-home', f.jdk, '--json'], f.env);
    expect(r.status).toBe(0);
    const j = parseSingleJson(r.stdout);
    expect(j.ok).toBe(true);
    expect(j.saved).toBe(false);
    expect(j.artifacts).toEqual({ ...ART_EMPTY, dir: j.runDir }); // artifacts.dir 仍指向 run 目录（AC-05 只要求 jtl/log/report/engineLog 为空）
    expect(j.metrics.samples).toBe(1);
    expect(j.metrics.errorPct).toBe(0);
    expect(j.logPath).toBe('');
    expect(j.jtlPath).toBe('');
    expect(j.reportDir).toBe('');
    expect(fs.readdirSync(j.runDir)).toEqual(['run.json']);
    const rj: any = JSON.parse(fs.readFileSync(j.runJsonPath, 'utf8'));
    expect(rj.artifacts).toEqual({ ...ART_EMPTY, dir: j.runDir });
    expect(rj.saved).toBe(false);
    expect(rj.status).toBe('success');
    expect(rj.metrics).toEqual(j.metrics);
    expect(rj.metrics.samples).toBe(1);
    expect(rj.metricsSource).toBe('jtl');
  });

  it('run --no-save-log --json（report 模式，结果默认保存）：删 jmeter.log 与 jmeter-engine.log；result.jtl + report/ 保留、artifacts.jtl/report 指向真实文件、log/engineLog ""、saved true；退出 0', () => {
    const f = saveFixture();
    const r = runCli(['run', '--script', f.jmx, '--no-save-log', '--mode', 'report', '--out', f.outDir, '--jmeter', f.bat, '--java-home', f.jdk, '--json'], f.env);
    expect(r.status).toBe(0);
    const j = parseSingleJson(r.stdout);
    const runDir = j.runDir as string;
    expect(j.ok).toBe(true);
    expect(j.saved).toBe(true);
    expect(j.artifacts.jtl).toBe(path.join(runDir, 'result.jtl'));
    expect(j.artifacts.report).toBe(path.join(runDir, 'report'));
    expect(j.artifacts.log).toBe('');
    expect(j.artifacts.engineLog).toBe('');
    expect(fs.existsSync(path.join(runDir, 'result.jtl'))).toBe(true);
    expect(fs.existsSync(path.join(runDir, 'report', 'index.html'))).toBe(true);
    expect(fs.existsSync(path.join(runDir, 'jmeter.log'))).toBe(false);
    expect(fs.existsSync(path.join(runDir, 'jmeter-engine.log'))).toBe(false);
    expect(fs.readdirSync(runDir).sort()).toEqual(['report', 'result.jtl', 'run.json']);
    const rj: any = JSON.parse(fs.readFileSync(j.runJsonPath, 'utf8'));
    expect(rj.artifacts).toEqual(j.artifacts);
    expect(rj.saved).toBe(true);
  });

  it('保存开关默认取 settings（jmeterSaveResult/jmeterSaveLog）：settings 关保存 → 不传旗标即按 settings（全删）；显式 --save --save-log 覆盖 settings（落全）', () => {
    const f = saveFixture();
    fs.writeFileSync(path.join(f.data, 'settings.json'), JSON.stringify({ jmeterOutDir: f.outDir, jmeterSaveResult: false, jmeterSaveLog: false }), 'utf8');
    const r1 = runCli(['run', '--script', f.jmx, '--mode', 'report', '--jmeter', f.bat, '--java-home', f.jdk, '--json'], f.env);
    expect(r1.status).toBe(0);
    const j1 = parseSingleJson(r1.stdout);
    expect(j1.saved).toBe(false);
    expect(j1.seq).toBe(1);
    expect(fs.readdirSync(j1.runDir)).toEqual(['run.json']);
    expect(j1.artifacts).toEqual({ ...ART_EMPTY, dir: j1.runDir });

    const r2 = runCli(['run', '--script', f.jmx, '--mode', 'report', '--save', '--save-log', '--jmeter', f.bat, '--java-home', f.jdk, '--json'], f.env);
    expect(r2.status).toBe(0);
    const j2 = parseSingleJson(r2.stdout);
    expect(j2.saved).toBe(true);
    expect(j2.seq).toBe(2);
    for (const rel of ['result.jtl', 'jmeter.log', 'jmeter-engine.log', 'run.json', path.join('report', 'index.html')]) {
      expect(fs.existsSync(path.join(j2.runDir, rel))).toBe(true);
    }
    expect(j2.artifacts.jtl).toBe(path.join(j2.runDir, 'result.jtl'));
    expect(j2.artifacts.log).toBe(path.join(j2.runDir, 'jmeter.log'));
    expect(j2.artifacts.engineLog).toBe(path.join(j2.runDir, 'jmeter-engine.log'));
    expect(j2.artifacts.report).toBe(path.join(j2.runDir, 'report'));
  });

  it('互斥旗标：--save 与 --no-save 同时给 / --save-log 与 --no-save-log 同时给 → 用法错误 2（--json 信封 E_USAGE/2），不启动运行', () => {
    const root = tmpRoot();
    const env = { PM_DATA_DIR: path.join(root, 'data') };
    const a = runCli(['run', '--script', 'a.jmx', '--save', '--no-save', '--json'], env);
    expect(a.status).toBe(2);
    expect(a.stderr).toContain('--no-save');
    const ja = parseSingleJson(a.stdout);
    expect(ja.ok).toBe(false);
    expect(ja.error.code).toBe('E_USAGE');
    expect(ja.error.exitCode).toBe(2);
    const b = runCli(['run', '--script', 'a.jmx', '--save-log', '--no-save-log'], env);
    expect(b.status).toBe(2);
    expect(b.stderr).toContain('--no-save-log');
  });
});

describe('perf-cli · M4-C --trial 试跑（AC-49：1×1、临时目录、不占序号、不产生 run 目录）', () => {
  function trialFixture(scenario: Record<string, any>) {
    const root = tmpRoot();
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    const outDir = makeOut(root);
    const jmx = writeJmx(root);
    const bat = makeFakeJmeter(root, scenario);
    const jdk = makeFakeJdk(root);
    return { root, data, outDir, jmx, bat, jdk, env: { PM_DATA_DIR: data } };
  }

  it('--trial --json（5 样本 1 失败）：退出 0、stdout 单行 JSON（trial:true / passed:false / errors:1 / firstFailure{查询,500} / message 含「1 个样本失败」与 label+code）；强制 1×1、临时目录运行、不占序号、不产生 run 目录；成功后临时目录已删', () => {
    const f = trialFixture(baseScenario({ jtl: cliJtl5(true), argvFile: 'trial-argv.json', writeReport: true }));
    const r = runCli([
      'run', '--script', f.jmx, '--trial', '--threads', '50', '--loops', '10', '--mode', 'report',
      '--out', f.outDir, '--jmeter', f.bat, '--java-home', f.jdk, '--json',
    ], f.env);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('Starting standalone test'); // --json：日志走 stderr
    const j = parseSingleJson(r.stdout);
    expect(j.ok).toBe(true);
    expect(j.trial).toBe(true);
    expect(j.passed).toBe(false);
    expect(j.seq).toBe(0);
    expect(j.saved).toBe(false);
    expect(j.status).toBe('success');
    expect(j.exitCode).toBe(0);
    expect(j.samples).toBe(5);
    expect(j.errors).toBe(1);
    expect(j.stats).toMatchObject({ samples: 5, errors: 1, errorPct: 20 });
    expect(j.firstFailure).toEqual({ label: '查询', code: '500' });
    expect(typeof j.message).toBe('string');
    expect(j.message).toContain('1 个样本失败');
    expect(j.message).toContain('查询');
    expect(j.message).toContain('500');
    expect(j.message).not.toContain('通过');
    expect(j.runDir).toBe('');
    expect(j.runJsonPath).toBe('');
    expect(j.compare).toBeNull();

    // 子进程 argv：强制 1×1、无 -e/-o；-l/-j 在 <os.tmpdir>/pm-perf-trial-* 临时目录（完成后已删）
    const argv: string[] = JSON.parse(fs.readFileSync(path.join(path.dirname(f.bat), 'trial-argv.json'), 'utf8'));
    expect(argv).toContain('-Jthreads=1');
    expect(argv).toContain('-Jloops=1');
    expect(argv).not.toContain('-Jthreads=50');
    expect(argv).not.toContain('-Jloops=10');
    expect(argv).not.toContain('-e');
    expect(argv).not.toContain('-o');
    const jtlArg = argv[argv.indexOf('-l') + 1];
    expect(jtlArg.startsWith(path.join(os.tmpdir(), 'pm-perf-trial-'))).toBe(true);
    expect(path.basename(jtlArg)).toBe('result.jtl');
    expect(argv[argv.indexOf('-j') + 1]).toBe(path.join(path.dirname(jtlArg), 'jmeter-engine.log'));
    expect(fs.existsSync(path.dirname(jtlArg))).toBe(false);
    // outDir 完全没动：无 seq 目录 / index.json / run.json
    expect(fs.readdirSync(f.outDir)).toEqual([]);
  });

  it('--trial 非 --json：stdout 摘要含「1 个样本失败（共 5 个样本）」与首个失败「查询」「500」；退出 0', () => {
    const f = trialFixture(baseScenario({ jtl: cliJtl5(true), argvFile: 'trial-argv-plain.json' }));
    const r = runCli(['run', '--script', f.jmx, '--trial', '--out', f.outDir, '--jmeter', f.bat, '--java-home', f.jdk], f.env);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Starting standalone test'); // 非 --json：日志在 stdout
    expect(r.stdout).toContain('试跑失败');
    expect(r.stdout).toContain('1 个样本失败（共 5 个样本）');
    expect(r.stdout).toContain('首个失败：查询');
    expect(r.stdout).toContain('错误码 500');
    expect(fs.readdirSync(f.outDir)).toEqual([]);
  });

  it('--trial --json 全成功（0 失败）：passed:true、errors:0、firstFailure:null、message 含「通过」且不含「失败」、退出 0；outDir 仍无记录', () => {
    const f = trialFixture(baseScenario({ jtl: cliJtl5(false), argvFile: 'trial-argv-ok.json' }));
    const r = runCli(['run', '--script', f.jmx, '--trial', '--out', f.outDir, '--jmeter', f.bat, '--java-home', f.jdk, '--json'], f.env);
    expect(r.status).toBe(0);
    const j = parseSingleJson(r.stdout);
    expect(j.ok).toBe(true);
    expect(j.trial).toBe(true);
    expect(j.passed).toBe(true);
    expect(j.samples).toBe(5);
    expect(j.errors).toBe(0);
    expect(j.firstFailure).toBeNull();
    expect(j.message).toContain('通过');
    expect(j.message).not.toContain('失败');
    expect(j.seq).toBe(0);
    expect(fs.readdirSync(f.outDir)).toEqual([]);
    const argv: string[] = JSON.parse(fs.readFileSync(path.join(path.dirname(f.bat), 'trial-argv-ok.json'), 'utf8'));
    expect(fs.existsSync(path.dirname(argv[argv.indexOf('-l') + 1]))).toBe(false);
  });

  it('--trial 但 JMeter 非 0 退出：按契约失败码 E_EXIT_NONZERO / 5（--json 信封），不产生 run 目录/记录（失败时临时目录保留，测后清理）', () => {
    const f = trialFixture(baseScenario({ jtl: cliJtl5(true), lines: ['boom'], exitCode: 1, argvFile: 'trial-argv-exit1.json' }));
    const r = runCli(['run', '--script', f.jmx, '--trial', '--out', f.outDir, '--jmeter', f.bat, '--java-home', f.jdk, '--json'], f.env);
    expect(r.status).toBe(5);
    const j = parseSingleJson(r.stdout);
    expect(j.ok).toBe(false);
    expect(j.error.code).toBe('E_EXIT_NONZERO');
    expect(j.error.exitCode).toBe(5);
    expect(j.error.message).toContain('1');
    expect(fs.readdirSync(f.outDir)).toEqual([]);
    let argv: string[] = [];
    try { argv = JSON.parse(fs.readFileSync(path.join(path.dirname(f.bat), 'trial-argv-exit1.json'), 'utf8')); } catch { argv = []; }
    const jtlArg = argv.length ? argv[argv.indexOf('-l') + 1] : '';
    if (jtlArg) {
      const trialDir = path.dirname(jtlArg);
      expect(fs.existsSync(trialDir)).toBe(true); // 试跑失败留临时目录供排查
      try { fs.rmSync(trialDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
});

describe('perf-cli · M4-C export --which summary|json + 回填对齐 IPC（写 run 目录才回填）', () => {
  it('export <run2> --which summary --json：写 <runDir>/summary.md（renderSummaryMarkdown + redactText），回填 artifacts.summary（其余 artifacts 保留）；幂等；无快照的 #001 也能导 summary', async () => {
    const fx = makeTwoRuns();
    const env = { PM_DATA_DIR: fx.data };
    const rj2: any = JSON.parse(fs.readFileSync(path.join(fx.dir2, 'run.json'), 'utf8'));
    const expected = redactText(renderSummaryMarkdown(rj2));
    const r = await runMain(['export', fx.r2.runId, '--which', 'summary', '--json'], env);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout.trimEnd().split('\n').length).toBe(1);
    const j = parseSingleJson(r.stdout);
    expect(Object.keys(j).sort()).toEqual(['ok', 'path', 'which']);
    expect(j).toEqual({ ok: true, path: path.join(fx.dir2, 'summary.md'), which: 'summary' });
    const text = fs.readFileSync(j.path, 'utf8');
    expect(text).toBe(expected);
    expect(text).toContain('# 运行摘要');
    expect(text).toContain('## 指标');
    expect(text).toContain('状态：成功（success）');
    expect(text).toContain('制品保留：是');
    expect(text).toContain('| TPS |');
    expect(text).not.toMatch(/NaN|undefined|Infinity/);
    const after: any = JSON.parse(fs.readFileSync(path.join(fx.dir2, 'run.json'), 'utf8'));
    expect(after.artifacts.summary).toBe(j.path);
    expect(after.artifacts.jtl).toBe(rj2.artifacts.jtl);
    expect(after.artifacts.log).toBe(rj2.artifacts.log);
    expect(after.artifacts.engineLog).toBe(rj2.artifacts.engineLog);
    expect(after.artifacts.compareMd).toBe('');
    expect(after.saved).toBe(true);
    expect(after.metrics).toEqual(rj2.metrics);
    // 幂等
    const r2 = await runMain(['export', fx.r2.runId, '--which', 'summary', '--json'], env);
    expect(r2.code).toBe(0);
    expect(parseSingleJson(r2.stdout)).toEqual(j);
    expect(fs.readFileSync(j.path, 'utf8')).toBe(text);
    // 无 compare 快照的 #001 也能导 summary（不报 COMPARE_UNAVAILABLE）
    const r1 = await runMain(['export', fx.r1.runId, '--which', 'summary', '--json'], env);
    expect(r1.code).toBe(0);
    const j1 = parseSingleJson(r1.stdout);
    expect(j1).toEqual({ ok: true, path: path.join(fx.dir1, 'summary.md'), which: 'summary' });
    expect(fs.readFileSync(j1.path, 'utf8')).toContain('# 运行摘要');
    const rj1After: any = JSON.parse(fs.readFileSync(path.join(fx.dir1, 'run.json'), 'utf8'));
    expect(rj1After.artifacts.summary).toBe(j1.path);
  });

  it('export <run2> --which json：不落新文件；非 --json 打印 run.json 原文（可 parse、含 compare 快照）；--json 输出单行 run.json 记录；--out 被忽略不落盘；run.json 字节与目录均不变', async () => {
    const fx = makeTwoRuns();
    const env = { PM_DATA_DIR: fx.data };
    const rjPath = path.join(fx.dir2, 'run.json');
    const beforeText = fs.readFileSync(rjPath, 'utf8');
    const beforeList = fs.readdirSync(fx.dir2).sort();
    const r = await runMain(['export', fx.r2.runId, '--which', 'json'], env);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout.trimEnd()).toBe(beforeText.trimEnd()); // 与盘上 run.json 原文一致
    const rec = JSON.parse(r.stdout);
    expect(rec.runId).toBe(fx.r2.runId);
    expect(rec.compare).toMatchObject({ baselineRunId: fx.r1.runId, verdict: 'improved' });
    expect(fs.readFileSync(rjPath, 'utf8')).toBe(beforeText);
    expect(fs.readdirSync(fx.dir2).sort()).toEqual(beforeList);

    const rj = await runMain(['export', fx.r2.runId, '--which', 'json', '--json'], env);
    expect(rj.code).toBe(0);
    expect(rj.stdout.trimEnd().split('\n').length).toBe(1);
    const rec2 = parseSingleJson(rj.stdout);
    expect(rec2).toEqual(rec);
    expect(rec2.compare.verdict).toBe('improved');
    expect(fs.existsSync(path.join(fx.dir2, 'summary.md'))).toBe(false);
    expect(fs.existsSync(path.join(fx.dir2, 'compare.md'))).toBe(false);
    expect(fs.existsSync(path.join(fx.dir2, 'metrics.csv'))).toBe(false);
    expect(fs.readFileSync(rjPath, 'utf8')).toBe(beforeText);

    // --out 被忽略：不创建目录、不写文件
    const dest = path.join(fx.root, 'json-dest-not-created');
    const ro = await runMain(['export', fx.r2.runId, '--which', 'json', '--out', dest], env);
    expect(ro.code).toBe(0);
    expect(fs.existsSync(dest)).toBe(false);
    expect(JSON.parse(ro.stdout).runId).toBe(fx.r2.runId);
  });

  it('回填对齐 IPC：写 run 目录时 metrics→artifacts.metricsCsv、compare→artifacts.compareMd、summary→artifacts.summary（互不覆盖其余 artifacts）；--out 指向别处时三份都不回填（run.json 字节不变）', async () => {
    const fx = makeTwoRuns();
    const env = { PM_DATA_DIR: fx.data };
    const rj2Path = path.join(fx.dir2, 'run.json');
    const orig: any = JSON.parse(fs.readFileSync(rj2Path, 'utf8'));
    const rm = await runMain(['export', fx.r2.runId, '--which', 'metrics', '--json'], env);
    expect(rm.code).toBe(0);
    let cur: any = JSON.parse(fs.readFileSync(rj2Path, 'utf8'));
    expect(cur.artifacts.metricsCsv).toBe(path.join(fx.dir2, 'metrics.csv'));
    expect(fs.existsSync(cur.artifacts.metricsCsv)).toBe(true);
    expect(cur.artifacts.compareMd).toBe('');
    expect(cur.artifacts.summary).toBe('');
    expect(cur.artifacts.jtl).toBe(orig.artifacts.jtl);
    const rc = await runMain(['export', fx.r2.runId, '--which', 'compare', '--json'], env);
    expect(rc.code).toBe(0);
    cur = JSON.parse(fs.readFileSync(rj2Path, 'utf8'));
    expect(cur.artifacts.compareMd).toBe(path.join(fx.dir2, 'compare.md'));
    expect(cur.artifacts.metricsCsv).toBe(path.join(fx.dir2, 'metrics.csv'));
    expect(cur.artifacts.summary).toBe('');
    expect(fs.existsSync(cur.artifacts.compareMd)).toBe(true);
    const rs = await runMain(['export', fx.r2.runId, '--which', 'summary', '--json'], env);
    expect(rs.code).toBe(0);
    cur = JSON.parse(fs.readFileSync(rj2Path, 'utf8'));
    expect(cur.artifacts.summary).toBe(path.join(fx.dir2, 'summary.md'));
    expect(cur.artifacts.compareMd).toBe(path.join(fx.dir2, 'compare.md'));
    expect(cur.artifacts.metricsCsv).toBe(path.join(fx.dir2, 'metrics.csv'));
    expect(cur.artifacts.jtl).toBe(orig.artifacts.jtl);
    expect(cur.artifacts.log).toBe(orig.artifacts.log);
    expect(cur.artifacts.engineLog).toBe(orig.artifacts.engineLog);
    expect(cur.artifacts.dir).toBe(orig.artifacts.dir);
    expect(fs.existsSync(cur.artifacts.summary)).toBe(true);
    expect(cur.metrics).toEqual(orig.metrics);
    expect(cur.compare).toEqual(orig.compare);

    // 新夹具：全部 --out 到外部目录 → 三份都不回填，run.json 逐字节不变
    const fx2 = makeTwoRuns();
    const env2 = { PM_DATA_DIR: fx2.data };
    const dest = path.join(fx2.root, 'out-elsewhere');
    const rj2b = path.join(fx2.dir2, 'run.json');
    const beforeB = fs.readFileSync(rj2b, 'utf8');
    for (const w of ['compare', 'metrics', 'summary']) {
      const rr = await runMain(['export', fx2.r2.runId, '--which', w, '--out', dest, '--json'], env2);
      expect(rr.code).toBe(0);
      const want = w === 'compare' ? 'compare.md' : w === 'metrics' ? 'metrics.csv' : 'summary.md';
      expect(parseSingleJson(rr.stdout)).toEqual({ ok: true, path: path.join(dest, want), which: w });
    }
    expect(fs.readFileSync(rj2b, 'utf8')).toBe(beforeB);
    for (const rel of ['summary.md', 'compare.md', 'metrics.csv']) expect(fs.existsSync(path.join(fx2.dir2, rel))).toBe(false);
    const rjB: any = JSON.parse(beforeB);
    expect(rjB.artifacts.compareMd).toBe('');
    expect(rjB.artifacts.metricsCsv).toBe('');
    expect(rjB.artifacts.summary).toBe('');
    for (const rel of ['compare.md', 'metrics.csv', 'summary.md']) expect(fs.existsSync(path.join(dest, rel))).toBe(true);
  });

  it('export summary 落盘前过 redactText：脚本名里的 token=… 打码、原文不出现；--json 下 stdout 仍单行', async () => {
    const fx = makeTwoRuns();
    const env = { PM_DATA_DIR: fx.data };
    const rjPath = path.join(fx.dir2, 'run.json');
    const rj2: any = JSON.parse(fs.readFileSync(rjPath, 'utf8'));
    rj2.script = { ...rj2.script, name: 'plan.jmx?token=abc12345secret' };
    fs.writeFileSync(rjPath, JSON.stringify(rj2, null, 1), 'utf8');
    const r = await runMain(['export', fx.r2.runId, '--which', 'summary', '--json'], env);
    expect(r.code).toBe(0);
    expect(r.stdout.trimEnd().split('\n').length).toBe(1);
    const j = parseSingleJson(r.stdout);
    const text = fs.readFileSync(j.path, 'utf8');
    expect(text).toContain('token=***');
    expect(text).not.toContain('abc12345secret');
    expect(text).toContain('# 运行摘要');
  });
});

describe('perf-cli · M4-C 纯 Node 约束（renderSummaryMarkdown / updateRunJson）', () => {
  it('源码不 require electron / ./ipc-* / ./main；导出回填只复用 perf-compare.renderSummaryMarkdown / perf-store.updateRunJson / perf-redact', () => {
    const src = fs.readFileSync(CLI, 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(/require\s*\(\s*['"]electron['"]\s*\)/.test(code)).toBe(false);
    expect(/require\s*\(\s*['"]\.\/(?:ipc-|main\b)/.test(code)).toBe(false);
    expect(code).toContain('renderSummaryMarkdown');
    expect(code).toContain('updateRunJson');
    expect(code).toContain('redactText');
  });
});
