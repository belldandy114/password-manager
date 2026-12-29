import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectJava, detectJmeter, parseJmeterVersion, parseJavaMajor, jmeterCompat, resolveDataDir,
} from '../../../electron/perf-env.js';

const IS_WIN = process.platform === 'win32';
/** 只有系统目录的 PATH：不包含任何 java / jmeter，保证负例确定 */
const SYS32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');

const dirs: string[] = [];
function tmpRoot(): string {
  // 取长效路径：where 会把 PATH 里的 8.3 短路径（ADMINI~1）规范成长路径，断言前先统一
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pm-perfenv-')));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

/** 造一个假 JDK 目录（<home>/bin/java.cmd|java）；broken=真跑 -version 退出码非 0 */
function makeFakeJdk(root: string, name: string, opts: { version?: string; broken?: boolean } = {}): string {
  const home = path.join(root, name);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const ver = opts.version || '17.0.12';
  if (IS_WIN) {
    const lines = ['@echo off'];
    if (opts.broken) {
      lines.push('echo Error: could not open `jvm.cfg\' 1>&2', 'exit /b 1');
    } else {
      lines.push(`echo java version "${ver}" 2024-07-16 LTS 1>&2`);
      lines.push('echo OpenJDK Runtime Environment (build test) 1>&2');
      lines.push('exit /b 0');
    }
    fs.writeFileSync(path.join(bin, 'java.cmd'), lines.join('\r\n') + '\r\n', 'utf8');
  } else {
    const lines = ['#!/bin/sh'];
    if (opts.broken) lines.push('echo "Error: could not open jvm.cfg" >&2', 'exit 1');
    else {
      lines.push(`echo 'java version "${ver}" 2024-07-16 LTS' >&2`);
      lines.push("echo 'OpenJDK Runtime Environment (build test)' >&2", 'exit 0');
    }
    const f = path.join(bin, 'java');
    fs.writeFileSync(f, lines.join('\n') + '\n', 'utf8');
    fs.chmodSync(f, 0o755);
  }
  return home;
}

/** 造一个假 JMeter（<root>/<dirName>/bin/jmeter.bat|jmeter），返回可执行文件路径 */
function makeFakeJmeter(
  root: string, dirName: string,
  opts: { version?: string; mode?: 'ok' | 'fail' | 'garbage' } = {},
): string {
  const bin = path.join(root, dirName, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const mode = opts.mode || 'ok';
  const ver = opts.version || '5.4.3';
  if (IS_WIN) {
    const lines = ['@echo off'];
    if (mode === 'fail') {
      lines.push('echo JMeter failed to start 1>&2', 'exit /b 1');
    } else if (mode === 'garbage') {
      lines.push('echo not a banner at all', 'exit /b 0');
    } else {
      lines.push('echo openjdk version "17.0.12" is not the jmeter version');
      lines.push('echo Apache JMeter banner below');
      lines.push(`echo                          ${ver}`);
      lines.push('exit /b 0');
    }
    const f = path.join(bin, 'jmeter.bat');
    fs.writeFileSync(f, lines.join('\r\n') + '\r\n', 'utf8');
    return f;
  }
  const lines = ['#!/bin/sh'];
  if (mode === 'fail') lines.push('echo "JMeter failed to start" >&2', 'exit 1');
  else if (mode === 'garbage') lines.push('echo "not a banner at all"', 'exit 0');
  else lines.push('echo "Apache JMeter banner below"', `echo "                         ${ver}"`, 'exit 0');
  const f = path.join(bin, 'jmeter');
  fs.writeFileSync(f, lines.join('\n') + '\n', 'utf8');
  fs.chmodSync(f, 0o755);
  return f;
}

/** JMeter 5.x ASCII banner（末行不含版本，版本单独居中一行） */
const BANNER_ART = String.raw`
    _    ____   _    ____ _   _ _____       _ __  __ _____ _____ _____
   / \  |  _ \ / \  / ___| | | | ____|     | |  \/  | ____|_   _| ____|
  / _ \ | |_) / _ \| |   | |_| |  _|    _  | | |\/| |  _|   | | |  _|
 / ___ \|  __/ ___ \ |___|  _  | |___  | |_| | | |  | |___  | | | |___
/_/   \_\_| /_/   \_\____|_| |_|_____|  \___/|_| |_|_____| |_| |_____|
`;

describe('perf-env · parseJmeterVersion', () => {
  it('5.4.3 banner：版本号跟在 ASCII 末行末尾（M0 实测形态）→ 5.4.3', () => {
    const lines = BANNER_ART.split('\n').filter(l => l.length > 0);
    lines[lines.length - 1] = lines[lines.length - 1] + ' 5.4.3';
    const text = lines.join('\r\n') + '\r\n\r\n';
    expect(parseJmeterVersion(text)).toBe('5.4.3');
  });

  it('5.6.3 banner：版本单独居中一行，前面有 Java 版本 / javadoc 版本号干扰 → 5.6.3', () => {
    const text = [
      'WARNING: package com.sun.java.swing.plaf.gtk not in java.desktop',
      'openjdk version "17.0.12" 2024-07-16 LTS',
      'See javadoc for org.apache.jmeter.util.JMeterUtils (since 2.6) and api 1.2.3',
      BANNER_ART,
      '                                                                  5.6.3',
      '',
    ].join('\n');
    expect(parseJmeterVersion(text)).toBe('5.6.3');
  });

  it('banner 之后还有其它输出（含别的版本号行）：仍取 banner 段版本', () => {
    const text = [BANNER_ART, '5.6.3', 'WARNING: java version "21.0.1" arrived late'].join('\n');
    expect(parseJmeterVersion(text)).toBe('5.6.3');
  });

  it('垃圾输入不抛，返回空串', () => {
    for (const garbage of [
      '', '   \n  ', 'not a banner', 'Apache JMeter', 'no version here at all',
      'release 1.2.3 notes', 'java version "17.0.12" 2024-07-16 LTS', 'v1',
    ]) {
      expect(parseJmeterVersion(garbage)).toBe('');
    }
    expect(parseJmeterVersion(null as unknown as string)).toBe('');
    expect(parseJmeterVersion(undefined as unknown as string)).toBe('');
  });

  it('最后一行是「Apache JMeter 5.4.3」形态时取末行版本号（fallback）', () => {
    expect(parseJmeterVersion('Apache JMeter 5.4.3')).toBe('5.4.3');
  });
});

describe('perf-env · parseJavaMajor', () => {
  it('17 / 1.8→8 / 11 / 9 / 22 / 1.7→7', () => {
    expect(parseJavaMajor('openjdk version "17.0.9" 2023-10-17')).toBe(17);
    expect(parseJavaMajor('java version "17.0.12" 2024-07-16 LTS')).toBe(17);
    expect(parseJavaMajor('java version "1.8.0_301"')).toBe(8);
    expect(parseJavaMajor('openjdk version "11.0.2" 2019-01-15')).toBe(11);
    expect(parseJavaMajor('openjdk version "9.0.4"')).toBe(9);
    expect(parseJavaMajor('openjdk version "22" 2024-03-19')).toBe(22);
    expect(parseJavaMajor('java version "1.7.0_80"')).toBe(7);
  });

  it('未知 / 空 / 非字符串 → 0，不抛', () => {
    expect(parseJavaMajor('')).toBe(0);
    expect(parseJavaMajor('not a java version')).toBe(0);
    expect(parseJavaMajor('2024-07-16')).toBe(0);
    expect(parseJavaMajor(null as unknown as string)).toBe(0);
    expect(parseJavaMajor(undefined as unknown as string)).toBe(0);
  });
});

describe('perf-env · jmeterCompat', () => {
  it('JMeter 5.x + Java 8/17 → ok', () => {
    const r17 = jmeterCompat('5.4.3', 17);
    expect(r17.status).toBe('ok');
    expect(r17.reason).toContain('5.4.3');
    expect(r17.reason).toContain('17');
    expect(jmeterCompat('5.6.3', 8).status).toBe('ok');
  });

  it('JMeter 5.x + Java 7 → incompatible', () => {
    const r = jmeterCompat('5.6.3', 7);
    expect(r.status).toBe('incompatible');
    expect(r.reason).toContain('Java 8');
  });

  it('版本为空 / 无法解析 / Java 主版本未知 → unknown（只提示不阻断）', () => {
    expect(jmeterCompat('', 17).status).toBe('unknown');
    expect(jmeterCompat('not-a-version', 17).status).toBe('unknown');
    expect(jmeterCompat('5.4.3', 0).status).toBe('unknown');
    expect(jmeterCompat(null as unknown as string, 17).status).toBe('unknown');
    expect(jmeterCompat('4.0', 17).status).toBe('unknown');
    expect(typeof jmeterCompat('', 0).reason).toBe('string');
  });
});

describe('perf-env · resolveDataDir（与 main.js:100-113 同逻辑 parity）', () => {
  it('绝对 PM_DATA_DIR 优先（即使指针文件有效）', () => {
    const root = tmpRoot();
    const ud = path.join(root, 'userData');
    const ptr = path.join(root, 'pointer-dir');
    const override = path.join(root, 'override-dir');
    fs.mkdirSync(ud, { recursive: true });
    fs.mkdirSync(ptr, { recursive: true });
    fs.writeFileSync(path.join(ud, 'data-location.json'), JSON.stringify({ dir: ptr }), 'utf8');
    expect(resolveDataDir({ userDataDir: ud, env: { PM_DATA_DIR: override } })).toBe(override);
  });

  it('相对 PM_DATA_DIR 被忽略 → 走指针目录', () => {
    const root = tmpRoot();
    const ud = path.join(root, 'userData');
    const ptr = path.join(root, 'pointer-dir');
    fs.mkdirSync(ud, { recursive: true });
    fs.mkdirSync(ptr, { recursive: true });
    fs.writeFileSync(path.join(ud, 'data-location.json'), JSON.stringify({ dir: ptr }), 'utf8');
    expect(resolveDataDir({ userDataDir: ud, env: { PM_DATA_DIR: 'relative\\dir' } })).toBe(ptr);
    expect(resolveDataDir({ userDataDir: ud, env: { PM_DATA_DIR: './rel' } })).toBe(ptr);
  });

  it('指针目录不存在 → 回落 userDataDir', () => {
    const root = tmpRoot();
    const ud = path.join(root, 'userData');
    fs.mkdirSync(ud, { recursive: true });
    fs.writeFileSync(path.join(ud, 'data-location.json'), JSON.stringify({ dir: path.join(root, 'gone') }), 'utf8');
    expect(resolveDataDir({ userDataDir: ud, env: {} })).toBe(ud);
  });

  it('指针有效命中 → 返回指针目录', () => {
    const root = tmpRoot();
    const ud = path.join(root, 'userData');
    const ptr = path.join(root, 'pointer-dir');
    fs.mkdirSync(ud, { recursive: true });
    fs.mkdirSync(ptr, { recursive: true });
    fs.writeFileSync(path.join(ud, 'data-location.json'), JSON.stringify({ dir: ptr }), 'utf8');
    expect(resolveDataDir({ userDataDir: ud, env: { PM_DATA_DIR: '' } })).toBe(ptr);
  });

  it('指针文件缺失 / 损坏 / 无 dir → 回落 userDataDir（不抛）', () => {
    const root = tmpRoot();
    const ud = path.join(root, 'userData');
    fs.mkdirSync(ud, { recursive: true });
    expect(resolveDataDir({ userDataDir: ud, env: {} })).toBe(ud);
    fs.writeFileSync(path.join(ud, 'data-location.json'), '{broken', 'utf8');
    expect(resolveDataDir({ userDataDir: ud, env: {} })).toBe(ud);
    fs.writeFileSync(path.join(ud, 'data-location.json'), JSON.stringify({ dir: '' }), 'utf8');
    expect(resolveDataDir({ userDataDir: ud, env: {} })).toBe(ud);
  });

  it('依赖可注入：exists / readFile 全注入时纯内存可测', () => {
    const ud = path.join(os.tmpdir(), 'pm-ud-pure');
    const ptr = path.join(os.tmpdir(), 'pm-ptr-pure');
    const loc = path.join(ud, 'data-location.json');
    let readPath = '';
    const got = resolveDataDir({
      userDataDir: ud,
      env: {},
      exists: (p: string) => p === loc || p === ptr,
      readFile: (p: string) => { readPath = p; return JSON.stringify({ dir: ptr }); },
    });
    expect(got).toBe(ptr);
    expect(readPath).toBe(loc);
  });
});

const describeWin = IS_WIN ? describe : describe.skip;

describeWin('perf-env · detectJava（真实子进程 + 假 java.cmd）', () => {
  it('settings 来源：假 java.cmd 正向通过（version / versionText / javaMajor / candidates）', async () => {
    const root = tmpRoot();
    const jdk = makeFakeJdk(root, 'jdk-17');
    const probe = await detectJava(jdk, { env: { JAVA_HOME: '', PATH: SYS32 }, scanJavaHomes: [] });
    expect(probe.ok).toBe(true);
    expect(probe.source).toBe('settings');
    expect(probe.home).toBe(jdk);
    expect(probe.exe).toMatch(/java\.cmd$/i);
    expect(probe.version).toContain('17.0.12');
    expect(probe.versionText).toContain('17.0.12');
    expect(probe.javaMajor).toBe(17);
    expect(probe.envHome).toBe('');
    expect(probe.envHomeOk).toBe(false);
    expect(probe.candidates.length).toBe(1);
    expect(probe.candidates[0]).toMatchObject({ home: jdk, source: 'settings' });
    expect(probe.candidates[0].version).toContain('17.0.12');
    expect(probe.candidates[0].error).toBeUndefined();
  });

  it('env 来源：settings 目录无效（无 bin/java）被拒后走 JAVA_HOME，envHomeOk=true', async () => {
    const root = tmpRoot();
    const badSettings = path.join(root, 'empty-home');
    fs.mkdirSync(badSettings, { recursive: true });
    const envJdk = makeFakeJdk(root, 'jdk-env', { version: '17.0.9' });
    const probe = await detectJava(badSettings, { env: { JAVA_HOME: envJdk, PATH: SYS32 }, scanJavaHomes: [] });
    expect(probe.ok).toBe(true);
    expect(probe.source).toBe('env');
    expect(probe.home).toBe(envJdk);
    expect(probe.javaMajor).toBe(17);
    expect(probe.envHome).toBe(envJdk);
    expect(probe.envHomeOk).toBe(true);
    expect(probe.candidates.length).toBe(2);
    expect(probe.candidates[0]).toMatchObject({ home: badSettings, source: 'settings' });
    expect(probe.candidates[0].error).toContain('bin/java');
    expect(probe.candidates[1]).toMatchObject({ home: envJdk, source: 'env' });
    expect(probe.candidates[1].version).toContain('17.0.9');
  });

  it('损坏候选被拒：bin/java.cmd 存在但 -version 退出码非 0 → 换下一个候选', async () => {
    const root = tmpRoot();
    const broken = makeFakeJdk(root, 'jdk-broken', { broken: true });
    const good = makeFakeJdk(root, 'jdk-good', { version: '17.0.9' });
    const probe = await detectJava(broken, { env: { JAVA_HOME: good, PATH: SYS32 }, scanJavaHomes: [] });
    expect(probe.ok).toBe(true);
    expect(probe.source).toBe('env');
    expect(probe.home).toBe(good);
    expect(probe.javaMajor).toBe(17);
    expect(probe.candidates[0]).toMatchObject({ home: broken, source: 'settings' });
    expect(probe.candidates[0].error).toBe('执行 java -version 失败（可能已卸载/损坏）');
  });

  it('scan 来源：常见目录候选（注入 scanJavaHomes）命中', async () => {
    const root = tmpRoot();
    const scanJdk = makeFakeJdk(root, 'jdk-scan', { version: '17.0.9' });
    const probe = await detectJava(undefined, { env: { JAVA_HOME: '', PATH: SYS32 }, scanJavaHomes: [scanJdk] });
    expect(probe.ok).toBe(true);
    expect(probe.source).toBe('scan');
    expect(probe.home).toBe(scanJdk);
    expect(probe.javaMajor).toBe(17);
  });

  it('envHome 无效时提示：坏 JAVA_HOME 记入 candidates（error），不阻断 scan 命中', async () => {
    const root = tmpRoot();
    const brokenEnv = makeFakeJdk(root, 'jdk-env-broken', { broken: true });
    const scanJdk = makeFakeJdk(root, 'jdk-scan', { version: '17.0.9' });
    const probe = await detectJava(undefined, { env: { JAVA_HOME: brokenEnv, PATH: SYS32 }, scanJavaHomes: [scanJdk] });
    expect(probe.ok).toBe(true);
    expect(probe.source).toBe('scan');
    expect(probe.home).toBe(scanJdk);
    expect(probe.envHome).toBe(brokenEnv);
    expect(probe.envHomeOk).toBe(false);
    expect(probe.candidates[0]).toMatchObject({ home: brokenEnv, source: 'env' });
    expect(probe.candidates[0].error).toContain('java -version 失败');
  });

  it('AC-22：PATH 上坏 shim（exit 1）被拒，PATH 后面的合法假 JDK 通过，坏 shim 记入 candidates(path)', async () => {
    const root = tmpRoot();
    const shimHome = makeFakeJdk(root, 'javapath-shim', { broken: true });
    const fakeJdk = makeFakeJdk(root, 'jdk-path', { version: '17.0.9' });
    const env = {
      JAVA_HOME: '',
      PATH: [path.join(shimHome, 'bin'), path.join(fakeJdk, 'bin'), SYS32].join(path.delimiter),
    };
    const probe = await detectJava(undefined, { env, scanJavaHomes: [] });
    expect(probe.ok).toBe(true);
    expect(probe.source).toBe('path');
    expect(probe.home).toBe(fakeJdk);
    expect(probe.javaMajor).toBe(17);
    expect(probe.exe).toContain(path.join(fakeJdk, 'bin'));
    const bad = probe.candidates.find(c => c.source === 'path' && c.error);
    expect(bad).toBeTruthy();
    expect(bad!.home).toBe(shimHome);
    expect(bad!.error).toContain('PATH 上的 java 跑不起来');
    const good = probe.candidates.find(c => c.source === 'path' && !c.error);
    expect(good).toBeTruthy();
    expect(good!.home).toBe(fakeJdk);
    expect(good!.version).toContain('17.0.9');
  });

  it('PATH 上只有坏 shim → ok:false，candidates 带 path 错误「PATH 上的 java 跑不起来」（javapath shim 判不可用）', async () => {
    const root = tmpRoot();
    const shimHome = makeFakeJdk(root, 'javapath-shim', { broken: true });
    const env = { JAVA_HOME: '', PATH: [path.join(shimHome, 'bin'), SYS32].join(path.delimiter) };
    const probe = await detectJava(undefined, { env, scanJavaHomes: [] });
    expect(probe.ok).toBe(false);
    expect(probe.home).toBe('');
    expect(probe.exe).toBe('');
    expect(probe.source).toBe('');
    expect(probe.javaMajor).toBe(0);
    expect(probe.candidates.length).toBe(1);
    expect(probe.candidates[0]).toMatchObject({ home: shimHome, source: 'path' });
    expect(probe.candidates[0].error).toBe('PATH 上的 java 跑不起来（多为卸载后残留的 javapath shim）');
  });

  it('全部候选失败（无 settings/env/scan，PATH 无 java）→ ok:false 且各字段回落', async () => {
    const probe = await detectJava(undefined, { env: { JAVA_HOME: '', PATH: SYS32 }, scanJavaHomes: [] });
    expect(probe.ok).toBe(false);
    expect(probe.home).toBe('');
    expect(probe.exe).toBe('');
    expect(probe.version).toBe('');
    expect(probe.versionText).toBe('');
    expect(probe.source).toBe('');
    expect(probe.envHome).toBe('');
    expect(probe.envHomeOk).toBe(false);
    expect(probe.javaMajor).toBe(0);
    expect(probe.candidates).toEqual([]);
  });
});

describeWin('perf-env · detectJmeter（真实子进程 + 假 jmeter.bat）', () => {
  it('设置路径有效：ok:true/source settings，--version 解析版本，javaCompat ok', async () => {
    const root = tmpRoot();
    const jdk = makeFakeJdk(root, 'jdk-17');
    const jm = makeFakeJmeter(root, 'apache-jmeter-5.4.3', { version: '5.4.3' });
    const probe = await detectJmeter(
      { settingsJmeterPath: jm, settingsJavaHome: jdk },
      { env: { JAVA_HOME: '', PATH: SYS32 }, scanJavaHomes: [] },
    );
    expect(probe.ok).toBe(true);
    expect(probe.source).toBe('settings');
    expect(probe.path).toBe(jm);
    expect(probe.version).toBe('5.4.3');
    expect(probe.error).toBe('');
    expect(probe.candidates.length).toBe(1);
    expect(probe.candidates[0]).toMatchObject({ path: jm, source: 'settings', version: '5.4.3' });
    expect(probe.candidates[0].error).toBeUndefined();
    expect(probe.java.ok).toBe(true);
    expect(probe.java.javaMajor).toBe(17);
    expect(probe.javaCompat).toBeTruthy();
    expect(probe.javaCompat!.status).toBe('ok');
  });

  it('AC-23：设置路径不存在 → ok:false / source:"settings" / error 含「路径不存在」+ 路径，不回退 PATH / 扫描', async () => {
    const root = tmpRoot();
    const jdk = makeFakeJdk(root, 'jdk-17');
    const fakeJm = makeFakeJmeter(root, 'jm-on-path', { version: '5.6.3' });
    // 扫描根目录下也放一个可用的 apache-jmeter-*（若错误回退就会被找到）
    makeFakeJmeter(root, 'apache-jmeter-5.6.3', { version: '5.6.3' });
    const missing = path.join(root, 'nope', 'jmeter.bat');
    const env = { JAVA_HOME: '', PATH: [path.dirname(fakeJm), SYS32].join(path.delimiter) };
    const probe = await detectJmeter(
      { settingsJmeterPath: missing, settingsJavaHome: jdk },
      { env, scanJavaHomes: [], jmeterScanRoots: [root] },
    );
    expect(probe.ok).toBe(false);
    expect(probe.source).toBe('settings');
    expect(probe.path).toBe('');
    expect(probe.version).toBe('');
    expect(probe.error).toContain('路径不存在');
    expect(probe.error).toContain(missing);
    expect(probe.candidates.length).toBe(1);
    expect(probe.candidates[0]).toMatchObject({ path: missing, source: 'settings' });
    expect(probe.candidates[0].error).toContain('路径不存在');
    expect(probe.java.ok).toBe(true); // java 探测不受 jmeter 设置无效影响
  });

  it('设置给了目录而非文件 → ok:false / source settings，不回退', async () => {
    const root = tmpRoot();
    const jdk = makeFakeJdk(root, 'jdk-17');
    const dir = path.join(root, 'not-a-file');
    fs.mkdirSync(dir, { recursive: true });
    const probe = await detectJmeter(
      { settingsJmeterPath: dir, settingsJavaHome: jdk },
      { env: { JAVA_HOME: '', PATH: SYS32 }, scanJavaHomes: [], jmeterScanRoots: [] },
    );
    expect(probe.ok).toBe(false);
    expect(probe.source).toBe('settings');
    expect(probe.error).toContain('不是文件');
    expect(probe.candidates.length).toBe(1);
  });

  it('PATH 来源：where jmeter.bat 命中，版本探测解析出版本', async () => {
    const root = tmpRoot();
    const jdk = makeFakeJdk(root, 'jdk-17');
    const jm = makeFakeJmeter(root, 'jm-on-path', { version: '5.6.3' });
    const env = { JAVA_HOME: '', PATH: [path.dirname(jm), SYS32].join(path.delimiter) };
    const probe = await detectJmeter(
      { settingsJmeterPath: '', settingsJavaHome: jdk },
      { env, scanJavaHomes: [], jmeterScanRoots: [] },
    );
    expect(probe.ok).toBe(true);
    expect(probe.source).toBe('path');
    expect(probe.path).toBe(jm);
    expect(probe.version).toBe('5.6.3');
    expect(probe.candidates[0]).toMatchObject({ path: jm, source: 'path', version: '5.6.3' });
  });

  it('常见目录扫描来源：<root>/apache-jmeter-*/bin/jmeter.bat，版本解析并汇总 candidates', async () => {
    const root = tmpRoot();
    const jdk = makeFakeJdk(root, 'jdk-17');
    makeFakeJmeter(root, 'apache-jmeter-5.6.3', { version: '5.6.3' });
    const probe = await detectJmeter(
      { settingsJmeterPath: '', settingsJavaHome: jdk },
      { env: { JAVA_HOME: '', PATH: SYS32 }, scanJavaHomes: [], jmeterScanRoots: [root] },
    );
    expect(probe.ok).toBe(true);
    expect(probe.source).toBe('scan');
    expect(probe.version).toBe('5.6.3');
    expect(probe.candidates.length).toBe(1);
    expect(probe.candidates[0].source).toBe('scan');
    expect(probe.candidates[0].version).toBe('5.6.3');
    expect(path.basename(path.dirname(path.dirname(probe.candidates[0].path)))).toBe('apache-jmeter-5.6.3');
  });

  it('版本探测失败（--version 退出码非 0）不阻断：ok:true / version ""，candidate 带 error，javaCompat unknown', async () => {
    const root = tmpRoot();
    const jdk = makeFakeJdk(root, 'jdk-17');
    const jm = makeFakeJmeter(root, 'apache-jmeter-badver', { mode: 'fail' });
    const probe = await detectJmeter(
      { settingsJmeterPath: jm, settingsJavaHome: jdk },
      { env: { JAVA_HOME: '', PATH: SYS32 }, scanJavaHomes: [] },
    );
    expect(probe.ok).toBe(true);
    expect(probe.source).toBe('settings');
    expect(probe.path).toBe(jm);
    expect(probe.version).toBe('');
    expect(probe.error).toBe('');
    expect(probe.candidates[0].version).toBe('');
    expect(probe.candidates[0].error).toBeTruthy();
    expect(probe.javaCompat!.status).toBe('unknown');
  });

  it('版本输出无法解析（退出码 0 但无 banner）不阻断：ok:true / version ""', async () => {
    const root = tmpRoot();
    const jdk = makeFakeJdk(root, 'jdk-17');
    const jm = makeFakeJmeter(root, 'apache-jmeter-garbage', { mode: 'garbage' });
    const probe = await detectJmeter(
      { settingsJmeterPath: jm, settingsJavaHome: jdk },
      { env: { JAVA_HOME: '', PATH: SYS32 }, scanJavaHomes: [] },
    );
    expect(probe.ok).toBe(true);
    expect(probe.path).toBe(jm);
    expect(probe.version).toBe('');
    expect(probe.candidates[0].error).toBeTruthy();
  });

  it('未配置且 PATH/扫描都找不到 → ok:false、source ""、error 提示未找到、candidates 空', async () => {
    const root = tmpRoot();
    const jdk = makeFakeJdk(root, 'jdk-17');
    const probe = await detectJmeter(
      { settingsJmeterPath: '', settingsJavaHome: jdk },
      { env: { JAVA_HOME: '', PATH: SYS32 }, scanJavaHomes: [], jmeterScanRoots: [] },
    );
    expect(probe.ok).toBe(false);
    expect(probe.path).toBe('');
    expect(probe.version).toBe('');
    expect(probe.source).toBe('');
    expect(probe.candidates).toEqual([]);
    expect(probe.error).toContain('未找到 JMeter');
    expect(probe.java.ok).toBe(true);
    expect(probe.javaCompat!.status).toBe('unknown');
  });

  it('java 不可用不影响 jmeter 探测本身（ok 只看 JMeter 是否找到）', async () => {
    const root = tmpRoot();
    const jm = makeFakeJmeter(root, 'apache-jmeter-5.4.3', { version: '5.4.3' });
    const probe = await detectJmeter(
      { settingsJmeterPath: jm },
      { env: { JAVA_HOME: '', PATH: SYS32 }, scanJavaHomes: [] },
    );
    expect(probe.ok).toBe(true);
    expect(probe.version).toBe('5.4.3');
    expect(probe.java.ok).toBe(false);
    expect(probe.java.javaMajor).toBe(0);
    expect(probe.javaCompat!.status).toBe('unknown');
  });
});

describe('perf-env · 纯 Node 约束', () => {
  it('源码不含 require(\'electron\') / require(\'./ipc-*\') / require(\'./main\')', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'electron', 'perf-env.js'), 'utf8');
    expect(/require\s*\(\s*['"]electron['"]\s*\)/.test(src)).toBe(false);
    expect(/require\s*\(\s*['"]\.\/(?:ipc-|main\b)/.test(src)).toBe(false);
  });
});
