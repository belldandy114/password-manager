'use strict';

/**
 * 压力测试运行内核（纯 Node，不依赖 Electron，不做 webContents 推送）。
 *
 * 职责：一次运行的完整生命周期 —— 校验 → 分配序号 → 写 run.json 初版（running）→ 探测 Java →
 *      拼参 → spawn JMeter → 逐行解码/脱敏/回调/环形缓冲/落盘日志 → 退出解析 → 写 run.json 终版 → onDone。
 * 依据：docs/契约-压力测试改造-v2.md §1.6（T4）、§2（run.json schema v1 / 状态机 / metrics 四态）。
 *
 * 安全边界（secure-coding）：
 *  - 子进程参数用数组传递（不拼 shell 字符串）；Windows 的 .bat/.cmd 经 cmd.exe /c；
 *  - 所有日志行在进入 onLine / 环形缓冲 / 落盘 jmeter.log 之前统一过 redactLine（单一卡口）；
 *  - run.json 只记 extraArgs 的 sha256（不存原文，防 -Jpassword= 落盘）；人写字段（error.message、script.name、
 *    script.libRel）落盘前过 redactText（M4-F / AC-45）；script.path 与路径类字段原样（按契约 §1.4 范围）；
 *  - jmeter-engine.log 由 JMeter `-j` 直写、应用不经手（未脱敏；run.json.security.engineLogRedacted:false 诚实标注，裁定 C）；
 *  - 调用方给的 jmxPath / jmeterPath / outDir 只作为路径使用，经 validate* 检查后 spawn，不做动态 require/eval。
 *
 * 进度：M1 生命周期 → M2-B 终版 compare → M3-B 流式日志/aggregateJtlFile →
 * M4-A（本文件当前）：preflight 接入 run() 阻断（一次列全；错误码见 run 内注释 / 队长裁定 B）、
 * trial 试跑（1×1、临时目录、不占序号、不写 run.json、firstFailure）、saveResult/saveLog 删除语义。
 * 仍提供契约 §1.6 的全部导出（readLoadParams / inspectScript / preflight / isAlivePid），供 T5/T6 使用。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const {
  buildJmeterArgs,
  validateJmxPath,
  validateOutDir,
  validateJmeterPath,
  decodeOutputLine,
  canWriteDir,
} = require('./jmeter-args');
const { datasetRefsOf, checkDatasets, datasetWarningOf } = require('./jmx-dataset');
const {
  scriptKeyOf,
  allocateSeq,
  runLayout,
  sha256File,
  newRunId,
  pad3,
  buildRunRecord,
  writeRunJson,
  updateRunJson,
  listRunRecords,
  readIndex,
  scriptRootOf,
} = require('./perf-store');
const { detectJava, detectJmeter } = require('./perf-env');
const { redactLine, redactText } = require('./perf-redact');
const { pickBaseline, compareRuns, loadCompareThresholds } = require('./perf-compare');
const {
  createLineSplitter,
  createLogSink,
  createRingBuffer,
  createSummaryCollector,
  aggregateJtlFile,
} = require('./perf-stream');

const IS_WIN = process.platform === 'win32';
/** 读 .jmx 只取前 4 MB（与 inspectScript 一致） */
const MAX_JMX_READ_BYTES = 4 * 1024 * 1024;

/** 带机器码 / 退出码的错误（CLI 与 IPC 适配器按 err.code → exitCode 映射） */
function perfError(code, message, exitCode) {
  const err = new Error(String(message == null ? '' : message));
  /** @type {any} */ (err).code = code;
  /** @type {any} */ (err).exitCode = exitCode;
  return err;
}

function toPositiveInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function toOptionalPositiveInt(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function normalizeExtraArgs(v) {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x == null ? '' : x).trim()).filter(Boolean);
}

function existsFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

// ---------------------------------------------------------------- 负载参数抽取

/** 把 ${__P(name,默认值)} 还原成默认值；还有别的变量占位就当没有（与 src/utils/perf/jmxScene.ts 同口径） */
function unwrapProperty(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  const m = /^\$\{__P\(\s*[^,)]+\s*,\s*([^)]*)\)\}$/.exec(s);
  const value = String(m ? m[1] : s).trim();
  return value.indexOf('${') >= 0 ? '' : value;
}

function numOfRaw(raw) {
  const value = unwrapProperty(raw);
  if (!value) return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function propText(xml, name) {
  const re = new RegExp(`<stringProp\\s+name="${name}"\\s*>([\\s\\S]*?)<\\/stringProp>`);
  const m = re.exec(xml);
  return m ? m[1].trim() : null;
}

function boolPropTrue(xml, name) {
  const re = new RegExp(`<boolProp\\s+name="${name}"\\s*>([\\s\\S]*?)<\\/boolProp>`);
  const m = re.exec(xml);
  return m ? m[1].trim().toLowerCase() === 'true' : false;
}

/**
 * 从 .jmx 文本抽负载参数（只读文本，不碰盘）。
 * 规则与 src/utils/perf/jmxScene.ts 的 extractJmxScene 同源（同一组样本有 parity 单测）：
 * 先剥 XML 注释；线程数/ramp_time/loops 取 <stringProp> 首处；${__P(name,默认)} 还原默认值。
 * durationSec 只在 ThreadGroup.scheduler=true 时给；syncGroupSize 取第一个 SyncTimer 的 groupSize。
 * @param {string} jmxText
 */
function readLoadParams(jmxText) {
  const raw = String(jmxText == null ? '' : jmxText);
  const src = raw.replace(/<!--[\s\S]*?-->/g, '');
  const scheduler = boolPropTrue(src, 'ThreadGroup.scheduler');
  const syncMatch = /<SyncTimer\b[\s\S]*?<\/SyncTimer>/.exec(src);
  let syncGroupSize = null;
  if (syncMatch) {
    const gm = /<intProp\s+name="groupSize"\s*>([\s\S]*?)<\/intProp>/.exec(syncMatch[0]);
    if (gm) {
      const n = Number(String(gm[1]).trim());
      if (Number.isFinite(n)) syncGroupSize = Math.trunc(n);
    }
  }
  return {
    threadsDefault: numOfRaw(propText(src, 'ThreadGroup.num_threads')),
    loopsDefault: numOfRaw(propText(src, 'LoopController.loops')),
    rampUpSec: numOfRaw(propText(src, 'ThreadGroup.ramp_time')),
    durationSec: scheduler ? numOfRaw(propText(src, 'ThreadGroup.duration')) : null,
    syncTimer: /<SyncTimer\b/.test(src),
    syncGroupSize,
    supportsThreads: /__P\(\s*threads\b/i.test(src) || /\$\{__threads\b/i.test(src),
    supportsLoops: /__P\(\s*loops\b/i.test(src) || /\$\{__loops\b/i.test(src),
    hasSetUp: /<SetupThreadGroup\b/.test(src),
    hasTearDown: /<PostThreadGroup\b/.test(src),
  };
}

/** 只读 .jmx 前 4 MB（避免极大文件拖慢/撑爆内存） */
function readJmxHead(jmxPath) {
  let fd = -1;
  try {
    const st = fs.statSync(jmxPath);
    const len = Math.min(st.size, MAX_JMX_READ_BYTES);
    fd = fs.openSync(jmxPath, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * 读 .jmx 判断它是否支持用 -J 覆盖线程数/循环次数，并检查引用的数据文件在不在。
 * 从 electron/ipc-jmeter.js 迁入（契约 §1.6 / §1.9），返回字段与旧 inspectScript 一字不差。
 * @param {string} jmxPath
 */
function inspectScript(jmxPath) {
  const out = {
    supportsThreads: false, supportsLoops: false, ok: false, error: '',
    datasets: [], datasetWarning: '',
  };
  try {
    const st = fs.statSync(jmxPath);
    const fd = fs.openSync(jmxPath, 'r');
    const len = Math.min(st.size, MAX_JMX_READ_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    fs.closeSync(fd);
    const text = buf.toString('utf8');
    out.supportsThreads = /__P\(\s*threads\b/i.test(text) || /\$\{__threads\b/i.test(text);
    out.supportsLoops = /__P\(\s*loops\b/i.test(text) || /\$\{__loops\b/i.test(text);
    const ds = checkDatasets(jmxPath, datasetRefsOf(text));
    out.datasets = ds.items;
    out.datasetWarning = datasetWarningOf(ds.items);
    out.ok = true;
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  return out;
}

/** 默认探活（供 reconcileRunning 注入）：process.kill(pid, 0)，EPERM 视为存活 */
function isAlivePid(pid) {
  const p = Number(pid);
  if (!Number.isFinite(p) || p <= 0) return false;
  try {
    process.kill(p, 0);
    return true;
  } catch (e) {
    return !!(e && /** @type {any} */ (e).code === 'EPERM');
  }
}

// ---------------------------------------------------------------- 预检（M4-A 接入 run() 阻断）

/**
 * 预检内核（一次列全，不抛）：jmeter / java / jmx / datasets / outDir / override / sync-timer。
 * ok = 没有 error 项。jmeterPath 缺省时走 detectJmeter 兜底（与 run() 同口径）。
 * io 可注入 detectJava / detectJmeter（run() 传入自身 deps 的探测函数，单测用假探测）；
 * 导出的 preflight() 缺省用 perf-env 的真实探测。
 * @param {any} opts PerfRunOptions
 * @param {{ fs?: any, env?: Record<string, string | undefined>, loadSettings?: () => any,
 *   scanJavaHomes?: string[], jmeterScanRoots?: string[], detectJava?: any, detectJmeter?: any }} [io]
 * @returns {Promise<{ result: { ok: boolean, items: Array<{ level: string, code: string, message: string, fix?: string }> },
 *   resolved: { jmeterPath: string, jmeterProbe: any, java: any } }>}
 */
async function preflightCore(opts, io) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const i = io && typeof io === 'object' ? io : {};
  const settings = o.settings && typeof o.settings === 'object'
    ? o.settings
    : (typeof i.loadSettings === 'function' ? (i.loadSettings() || {}) : {});
  const detectJavaFn = typeof i.detectJava === 'function' ? i.detectJava : detectJava;
  const detectJmeterFn = typeof i.detectJmeter === 'function' ? i.detectJmeter : detectJmeter;
  /** 入参给没给 jmeterPath（决定单因报错码：显式路径无效 E_VALIDATE / 缺省探测不到 E_ENV_NO_JMETER） */
  const jmeterPathGiven = String(o.jmeterPath || settings.jmeterPath || '').trim();
  const javaHome = String(o.javaHome || settings.javaHome || '').trim();
  const jmxPath = String(o.jmxPath || '').trim();
  const outDir = String(o.outDir || '').trim();
  const items = [];
  /** @type {any} */
  let jmeterProbe = null;

  // jmeter：显式路径 → validateJmeterPath；缺省 → detectJmeter 兜底（找不到即 error，与 run() 旧口径同文案）
  let jmeterPath = jmeterPathGiven;
  if (!jmeterPath) {
    try { jmeterProbe = await detectJmeterFn({ settingsJmeterPath: '', settingsJavaHome: javaHome }); } catch { jmeterProbe = null; }
    if (jmeterProbe && jmeterProbe.ok && jmeterProbe.path) {
      jmeterPath = String(jmeterProbe.path);
    } else {
      items.push({ level: 'error', code: 'jmeter', message: '没有找到 JMeter：请选择 jmeter.bat（或把它加入 PATH）', fix: '在设置里选择 jmeter.bat / jmeter 可执行文件，或把 jmeter.bat 所在目录加入 PATH' });
    }
  }
  if (jmeterPath) {
    const jmCheck = validateJmeterPath(jmeterPath);
    if (!jmCheck.ok) {
      items.push({ level: 'error', code: 'jmeter', message: String(/** @type {any} */ (jmCheck).error), fix: '在设置里选择 jmeter.bat / jmeter 可执行文件' });
    }
  }

  const jmxCheck = validateJmxPath(jmxPath);
  if (!jmxCheck.ok) {
    items.push({ level: 'error', code: 'jmx', message: String(/** @type {any} */ (jmxCheck).error), fix: '选择存在的 .jmx 脚本' });
  }

  const javaIo = {};
  if (i.env) javaIo.env = i.env;
  if (Array.isArray(i.scanJavaHomes)) javaIo.scanJavaHomes = i.scanJavaHomes;
  let java = null;
  try {
    java = await detectJavaFn(javaHome, Object.keys(javaIo).length ? javaIo : undefined);
  } catch { java = null; }
  if (!java || !java.ok) {
    const envNote = java && java.envHome ? `；环境变量 JAVA_HOME=${java.envHome} 也无效（已忽略）` : '';
    items.push({ level: 'error', code: 'java', message: `没有找到能用的 Java（JMeter 需要 JDK/JRE）${envNote}`, fix: '选择 JDK 目录（内含 bin\\java.exe）或设置 JAVA_HOME' });
  }

  if (!outDir) {
    items.push({ level: 'error', code: 'outDir', message: '请选择输出目录', fix: '选择可写的输出目录' });
  } else {
    const outCheck = validateOutDir(outDir);
    if (!outCheck.ok) {
      items.push({ level: 'error', code: 'outDir', message: String(/** @type {any} */ (outCheck).error), fix: '创建或选择可写的输出目录' });
    } else {
      const fsImpl = i.fs || fs;
      let writable = false;
      try {
        fsImpl.accessSync(outDir, fsImpl.constants.W_OK);
        writable = true;
      } catch {
        writable = false;
      }
      if (!writable) {
        items.push({ level: 'error', code: 'outDir', message: `输出目录不可写：${outDir}`, fix: '换一个可写目录或调整权限' });
      } else {
        items.push({ level: 'ok', code: 'outDir', message: '输出目录可写' });
      }
    }
  }

  if (jmxCheck.ok) {
    const text = readJmxHead(jmxPath);
    const scene = readLoadParams(text);
    const ds = checkDatasets(jmxPath, datasetRefsOf(text));
    for (const it of ds.items) {
      if (!it.exists) {
        items.push({ level: 'error', code: 'datasets', message: `脚本引用的数据文件不存在：${it.file}`, fix: '把数据文件放到脚本同目录或修正引用' });
      } else {
        items.push({ level: 'ok', code: 'datasets', message: `数据文件就位：${it.file}` });
      }
    }
    const threads = toPositiveInt(o.threads);
    const loops = toPositiveInt(o.loops);
    if (threads > 0 && !scene.supportsThreads) {
      items.push({ level: 'warn', code: 'override', message: '脚本里没有 ${__P(threads,默认值)}，线程数覆盖不会生效（脚本里线程组是写死的）', fix: '把线程数改成 ${__P(threads,默认值)}' });
    }
    if (loops > 0 && !scene.supportsLoops) {
      items.push({ level: 'warn', code: 'override', message: '脚本里没有 ${__P(loops,默认值)}，循环次数覆盖不会生效（脚本里循环是写死的）', fix: '把循环次数改成 ${__P(loops,默认值)}' });
    }
    if (scene.syncTimer && threads > 0 && scene.syncGroupSize !== threads) {
      items.push({ level: 'warn', code: 'sync-timer', message: `集合点 groupSize=${scene.syncGroupSize == null ? '未知' : scene.syncGroupSize} 与线程数 ${threads} 不一致，可能一直等不齐`, fix: '把集合点 groupSize 调成线程数，或改线程数' });
    }
  }

  return {
    result: { ok: !items.some((it) => it.level === 'error'), items },
    resolved: { jmeterPath, jmeterProbe, java },
  };
}

/**
 * 预检（导出给 CLI/UI/单测；契约 §1.6）：一次列全，不抛；返回 { ok, items }。
 * @param {any} opts PerfRunOptions
 * @param {{ fs?: any, env?: Record<string, string | undefined>, loadSettings?: () => any,
 *   scanJavaHomes?: string[], jmeterScanRoots?: string[], detectJava?: any, detectJmeter?: any }} [io]
 */
async function preflight(opts, io) {
  const r = await preflightCore(opts, io);
  return r.result;
}

// ---------------------------------------------------------------- createPerfRunner

/**
 * 创建一个 runner 实例（同一实例同一时间只允许 1 个运行）。
 * @param {{
 *   loadSettings?: () => Record<string, any>,
 *   appVersion?: string,
 *   dataDir?: string,
 *   now?: () => Date,
 *   rand?: () => string,
 *   env?: { detectJava?: any, detectJmeter?: any },
 *   spawn?: any,
 *   logMaxBytes?: number,
 *   jtlMaxBytes?: number,
 *   jtlMaxRows?: number,
 * }} [deps]
 */
function createPerfRunner(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const loadSettings = typeof d.loadSettings === 'function' ? d.loadSettings : () => ({});
  const appVersion = String(d.appVersion || '');
  const dataDir = typeof d.dataDir === 'string' ? d.dataDir : '';
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date();
  const randFn = typeof d.rand === 'function' ? d.rand : undefined;
  const spawnFn = typeof d.spawn === 'function' ? d.spawn : spawn;
  const logMaxBytes = typeof d.logMaxBytes === 'number' && Number.isFinite(d.logMaxBytes) && d.logMaxBytes >= 0 ? d.logMaxBytes : undefined;
  const jtlMaxBytes = typeof d.jtlMaxBytes === 'number' && Number.isFinite(d.jtlMaxBytes) && d.jtlMaxBytes >= 0 ? d.jtlMaxBytes : undefined;
  const jtlMaxRows = typeof d.jtlMaxRows === 'number' && Number.isFinite(d.jtlMaxRows) && d.jtlMaxRows >= 1 ? Math.floor(d.jtlMaxRows) : undefined;
  const envDetect = d.env && typeof d.env === 'object' ? d.env : {};
  const detectJavaFn = typeof envDetect.detectJava === 'function' ? envDetect.detectJava : detectJava;
  const detectJmeterFn = typeof envDetect.detectJmeter === 'function' ? envDetect.detectJmeter : detectJmeter;

  /** 当前运行（空闲 null）。status() 与 IPC 的 jmeter:status 语义都基于它 */
  let current = null;

  function killTree(child) {
    if (!child) return;
    try {
      const pid = child.pid;
      if (!pid) return;
      if (IS_WIN) {
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        try { process.kill(-pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
      }
    } catch { /* 进程可能已退出 */ }
  }

  /**
   * 发起一次运行：校验/环境失败 reject（err.code / err.exitCode）；spawn 成功后 resolve PerfRunStarted。
   * @param {any} opts PerfRunOptions
   * @param {any} [hooks] PerfRunHooks
   */
  async function run(opts, hooks) {
    if (current) throw perfError('E_BUSY', '已有一个 JMeter 任务在运行，先停止它', 4);
    const o = opts && typeof opts === 'object' ? opts : {};
    const h = hooks && typeof hooks === 'object' ? hooks : {};
    const settings = o.settings && typeof o.settings === 'object' ? o.settings : (loadSettings() || {});

    const jmxPathIn = String(o.jmxPath || '').trim();
    const outDir = String(o.outDir || '').trim();
    const trial = o.trial === true;
    // M4-A 试跑强制：threads=1 / loops=1 / mode=log / saveResult=false / saveLog=false（契约 §1.6 第 4 步）
    const mode = trial ? 'log' : (o.mode === 'report' ? 'report' : 'log');
    const jmeterPathIn = String(o.jmeterPath || settings.jmeterPath || '').trim();
    const javaHome = String(o.javaHome || settings.javaHome || '').trim();
    const threads = trial ? 1 : toPositiveInt(o.threads);
    const loops = trial ? 1 : toPositiveInt(o.loops);
    const rampUpOverride = toOptionalPositiveInt(o.rampUpSec);
    const extraArgs = normalizeExtraArgs(o.extraArgs);
    const libRel = String(o.libRel || '');
    const saveResult = trial ? false : (o.saveResult === undefined
      ? (settings.jmeterSaveResult === undefined ? true : !!settings.jmeterSaveResult)
      : !!o.saveResult);
    const saveLog = trial ? false : (o.saveLog === undefined
      ? (settings.jmeterSaveLog === undefined ? true : !!settings.jmeterSaveLog)
      : !!o.saveLog);

    // 1) 预检（M4-A；契约 §1.6：run() 内部先跑同一函数，一次列全；err.items 带全部 items）
    // 错误码（队长裁定 B，保旧码）：仅 1 个 error 且属既有单因时保留原码与原退出码——
    //   java 不可用 → E_ENV_NO_JAVA(3)；jmeterPath 缺省且探测不到 → E_ENV_NO_JMETER(3)；
    //   显式 jmeter 路径无效 / jmx 无效 / outDir 无效 → E_VALIDATE(4)；
    // ≥2 个 error（AC-46 三缺陷夹具）或出现新类 error（datasets 等）→ E_PREFLIGHT(4)，message 汇总全部 error 项。
    const pf = await preflightCore({
      jmxPath: jmxPathIn, outDir, jmeterPath: jmeterPathIn, javaHome,
      threads: threads || undefined, loops: loops || undefined, mode, settings,
    }, { fs, detectJava: detectJavaFn, detectJmeter: detectJmeterFn });
    const pfRes = pf.result;
    if (!pfRes.ok) {
      /** @type {Array<{ level: string, code: string, message: string, fix?: string }>} */
      const errs = pfRes.items.filter((it) => it && it.level === 'error');
      const detail = errs.map((it) => `${it.code}：${it.message}${it.fix ? `（修复：${it.fix}）` : ''}`).join('；');
      const only = errs.length === 1 ? errs[0] : null;
      let code = 'E_PREFLIGHT';
      let exitCode = 4;
      let message = `预检未通过（${errs.length} 项）：${detail}`;
      if (only && only.code === 'java') {
        code = 'E_ENV_NO_JAVA'; exitCode = 3; message = only.message;
      } else if (only && only.code === 'jmeter') {
        if (jmeterPathIn) { code = 'E_VALIDATE'; exitCode = 4; message = only.message; }
        else { code = 'E_ENV_NO_JMETER'; exitCode = 3; message = only.message; }
      } else if (only && (only.code === 'jmx' || only.code === 'outDir')) {
        code = 'E_VALIDATE'; exitCode = 4; message = only.message;
      }
      const e = perfError(code, message, exitCode);
      /** @type {any} */ (e).items = pfRes.items;
      throw e;
    }
    let jmeterPath = pf.resolved.jmeterPath;
    let jmeterVersion = pf.resolved.jmeterProbe && pf.resolved.jmeterProbe.version ? String(pf.resolved.jmeterProbe.version) : '';
    const java = pf.resolved.java;
    if (!jmeterVersion) {
      try {
        const jm = await detectJmeterFn({ settingsJmeterPath: jmeterPath, settingsJavaHome: javaHome });
        if (jm && jm.ok) jmeterVersion = String(jm.version || '');
      } catch { /* 版本探测失败不阻断运行 */ }
    }

    // 2) 脚本负载参数 + 布局：trial 走 os.tmpdir()/pm-perf-trial-<runId>（不占序号、不建 run 目录、不写 run.json）；
    //    常态：分配序号 → run 目录 → 初版 run.json（status: running）
    const absJmx = path.resolve(jmxPathIn);
    const jmxText = readJmxHead(absJmx);
    const scene = readLoadParams(jmxText);
    const startDate = nowFn();
    const startedAt = startDate.toISOString();
    const runId = newRunId(startDate, randFn);
    const scriptKey = scriptKeyOf(absJmx);

    let seq = 0;
    let layout;
    let trialDir = '';
    /** @type {any} */
    let initial = null;
    if (trial) {
      trialDir = path.join(os.tmpdir(), `pm-perf-trial-${runId}`);
      try {
        fs.mkdirSync(trialDir, { recursive: true });
      } catch (e) {
        throw perfError('E_PERSIST', `无法创建试跑临时目录：${String((e && /** @type {any} */ (e).message) || e)}`, 8);
      }
      layout = {
        dir: trialDir,
        runJson: '',
        jtl: path.join(trialDir, 'result.jtl'),
        log: path.join(trialDir, 'jmeter.log'),
        engineLog: path.join(trialDir, 'jmeter-engine.log'),
        reportDir: '',
      };
    } else {
      let allocated;
      try {
        allocated = allocateSeq(outDir, scriptKey);
      } catch (e) {
        throw perfError('E_SEQ', `序号分配失败：${String((e && /** @type {any} */ (e).message) || e)}`, 8);
      }
      layout = runLayout(outDir, scriptKey, allocated.seq);
      seq = allocated.seq;

      const threadsEffective = !(threads > 0) || scene.supportsThreads;
      const loopsEffective = !(loops > 0) || scene.supportsLoops;
      const extraArgsHash = extraArgs.length
        ? crypto.createHash('sha256').update(JSON.stringify(extraArgs), 'utf8').digest('hex')
        : '';
      initial = buildRunRecord({
        runId,
        seq,
        jmxPath: absJmx,
        scriptKey,
        // M4-F（AC-45）：run.json 人写字段落盘前过 redactText（脚本名 / 库相对路径里若带 token=… 不落明文；script.path 原样）
        name: redactText(path.basename(absJmx)),
        scriptHash: sha256File(absJmx),
        libRel: redactText(libRel),
        params: {
          threads,
          loops,
          rampUpSec: rampUpOverride != null ? rampUpOverride : scene.rampUpSec,
          durationSec: scene.durationSec,
          syncTimer: scene.syncTimer,
          mode,
          jmeterVersion,
          javaMajor: Number(java.javaMajor) || 0,
          threadsEffective,
          loopsEffective,
          extraArgsHash,
        },
        startedAt,
        status: 'running',
        exitCode: null,
        saved: false,
        artifacts: {},
        metrics: null,
        metricsSource: '',
        compare: null,
        appVersion,
        error: null,
        ownerPid: process.pid,
        migratedFrom: '',
      });
      try {
        writeRunJson(layout.dir, initial);
      } catch (e) {
        throw perfError('E_PERSIST', `写 run.json 失败：${String((e && /** @type {any} */ (e).message) || e)}`, 8);
      }
    }

    // 5) 拼参（-l result.jtl / -j jmeter-engine.log / -e -o report 全在 run 目录内）
    const engineLogPath = canWriteDir(layout.dir) ? layout.engineLog : '';
    let args;
    try {
      args = buildJmeterArgs({
        jmxPath: absJmx,
        jtlPath: layout.jtl,
        mode,
        reportDir: mode === 'report' ? layout.reportDir : '',
        threads: threads || undefined,
        loops: loops || undefined,
        extraArgs,
        logPath: engineLogPath,
      });
    } catch (e) {
      const msg = String((e && /** @type {any} */ (e).message) || e);
      if (trial) {
        try { if (trialDir) fs.rmSync(trialDir, { recursive: true, force: true }); } catch { /* ignore */ }
      } else {
        try {
          updateRunJson(layout.dir, {
            status: 'aborted',
            error: { stage: 'validate', code: 'E_VALIDATE', message: redactText(msg) },
            endedAt: nowFn().toISOString(), ownerPid: 0,
          });
        } catch { /* ignore */ }
      }
      throw perfError('E_VALIDATE', msg, 4);
    }
    if (mode === 'report') {
      try {
        fs.mkdirSync(layout.reportDir);
      } catch (e) {
        const msg = `无法创建报告目录：${String((e && /** @type {any} */ (e).message) || e)}`;
        try {
          updateRunJson(layout.dir, {
            status: 'aborted',
            error: { stage: 'persist', code: 'E_PERSIST', message: redactText(msg) },
            endedAt: nowFn().toISOString(), ownerPid: 0,
          });
        } catch { /* ignore */ }
        throw perfError('E_PERSIST', msg, 8);
      }
    }

    // 6) spawn：Windows 的 .bat/.cmd 经 cmd.exe /c；cwd = JMX 所在目录；JAVA_HOME/JRE_HOME 指向实测可用的 JDK
    const isScript = IS_WIN && /\.(bat|cmd)$/i.test(jmeterPath);
    const childEnvObj = Object.assign({}, process.env, { JAVA_HOME: java.home, JRE_HOME: java.home });
    const runCwd = path.dirname(absJmx);
    let child;
    try {
      const file = isScript ? 'cmd.exe' : jmeterPath;
      const argv = isScript ? ['/c', jmeterPath, ...args] : args;
      child = spawnFn(file, argv, {
        windowsHide: true,
        cwd: runCwd,
        env: childEnvObj,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !IS_WIN,
      });
      if (!child || typeof child.on !== 'function') throw new Error('spawn 返回值无效');
    } catch (e) {
      const msg = `启动 JMeter 失败：${String((e && /** @type {any} */ (e).message) || e)}`;
      if (trial) {
        try { if (trialDir) fs.rmSync(trialDir, { recursive: true, force: true }); } catch { /* ignore */ }
      } else {
        try {
          updateRunJson(layout.dir, {
            status: 'aborted',
            error: { stage: 'spawn', code: 'SPAWN_FAILED', message: redactText(msg) },
            endedAt: nowFn().toISOString(), ownerPid: 0,
          });
        } catch { /* ignore */ }
      }
      throw perfError('E_SPAWN', msg, 3);
    }

    // 7) 运行态 + 流式行处理（redactLine 单一卡口）
    const state = {
      runId, seq, trial,
      runDir: trial ? '' : layout.dir,
      runJsonPath: trial ? '' : layout.runJson,
      jtlPath: layout.jtl,
      reportDir: mode === 'report' && !trial ? layout.reportDir : '',
      trialDir,
      startedAt, child,
      stoppedByUser: false, finished: false,
      /** 界面侧环形缓冲（最近 4000 行；只影响内存，不影响落盘） */
      ring: createRingBuffer(),
      /** 逐行喂 parseSummary，替代「把 4000 行 join 起来再 parse」 */
      summary: createSummaryCollector(),
      /** 流式 append 的 jmeter.log（saveLog=false 时不建） */
      logSink: saveLog ? createLogSink(layout.log, logMaxBytes !== undefined ? { maxBytes: logMaxBytes } : undefined) : null,
    };
    current = state;

    const safeCall = (fn, ...a) => {
      try { if (typeof fn === 'function') fn(...a); } catch { /* 回调异常不影响压测 */ }
    };

    const emitLine = (stream, rawLine) => {
      const safe = redactLine(String(rawLine == null ? '' : rawLine));
      if (!safe.trim()) return;
      state.ring.push(safe);
      state.summary.push(safe);
      if (state.logSink) state.logSink.write(safe);
      safeCall(h.onLine, stream, safe);
    };

    const wire = (stream, readable) => {
      if (!readable || typeof readable.on !== 'function') return;
      const splitter = createLineSplitter(decodeOutputLine);
      const flushLines = (lines) => {
        for (const line of lines) {
          if (line.trim()) emitLine(stream, line);
        }
      };
      readable.on('data', (chunk) => {
        try {
          const c = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
          flushLines(splitter.push(c));
        } catch { /* 单块解码异常不影响运行 */ }
      });
      readable.on('end', () => {
        try { flushLines(splitter.end()); } catch { /* ignore */ }
      });
    };
    wire('out', child.stdout);
    wire('err', child.stderr);

    // 8) 自定义行（沿用旧文案与顺序：覆盖告警 → 命令行回显 → [env] → [perf] 第 N 次运行）
    const caps = inspectScript(absJmx);
    if (threads > 0 && !caps.supportsThreads) {
      emitLine('warn', '[警告] 脚本里没有 ${__P(threads,默认值)}，线程数覆盖不会生效（脚本里线程组是写死的）');
    }
    if (loops > 0 && !caps.supportsLoops) {
      emitLine('warn', '[警告] 脚本里没有 ${__P(loops,默认值)}，循环次数覆盖不会生效（脚本里循环是写死的）');
    }
    emitLine('cmd', `${jmeterPath} ${args.join(' ')}`);
    if (String(process.env.JAVA_HOME || '').trim() !== java.home) {
      emitLine('cmd', `[env] JAVA_HOME=${java.home}（覆盖${process.env.JAVA_HOME ? `无效的 ${process.env.JAVA_HOME}` : '未设置'}）`);
    }
    emitLine('out', trial
      ? `[perf] 试跑（1 线程 × 1 循环，不保存制品、不占序号）→ ${layout.dir}`
      : `[perf] 第 ${pad3(seq)} 次运行 → ${layout.dir}`);

    // 9) 结束收尾（async：退出后用 aggregateJtlFile 流式聚合；onDone 之前先 await 日志 sink end）
    const finalize = async (evt) => {
      if (state.finished) return;
      state.finished = true;
      const spawnError = evt && evt.spawnError;
      const code = evt && typeof evt.code === 'number' ? evt.code : null;
      const endDate = nowFn();
      const endedAt = endDate.toISOString();
      const durationMs = Math.max(0, endDate.getTime() - startDate.getTime());

      let status = 'aborted';
      let error = null;
      let stats = null;
      let statsFrom = '';
      let metrics = null;
      let metricsSource = '';
      /** @type {{ reason: 'bytes' | 'rows' | 'unparsable' } | null} */
      let omitted = null;
      /** @type {{ label: string, code: string } | null} */
      let firstFailure = null;

      if (spawnError) {
        status = 'aborted';
        error = { stage: 'spawn', code: 'SPAWN_FAILED', message: `进程启动失败：${String((spawnError && spawnError.message) || spawnError)}` };
        emitLine('err', error.message);
      } else if (state.stoppedByUser) {
        status = 'interrupted';
        error = { stage: 'run', code: 'INTERRUPTED', message: '被用户停止' };
      } else if (code === null) {
        status = 'aborted';
        error = { stage: 'run', code: 'ABORTED', message: 'JMeter 进程被外部终止（未拿到退出码）' };
      } else if (code !== 0) {
        status = 'failed';
        error = { stage: 'run', code: 'JMETER_EXIT_NONZERO', message: `JMeter 退出码 ${code}` };
      } else {
        status = 'success';
        let agg = null;
        if (existsFile(layout.jtl)) {
          try {
            /** @type {any} */
            const aggOpts = {};
            if (jtlMaxBytes !== undefined) aggOpts.maxBytes = jtlMaxBytes;
            if (jtlMaxRows !== undefined) aggOpts.maxRows = jtlMaxRows;
            if (typeof h.onProgress === 'function') {
              aggOpts.onProgress = (p) => safeCall(h.onProgress, { phase: 'parse', lines: p.lines, bytes: p.bytes });
            }
            agg = await aggregateJtlFile(layout.jtl, aggOpts);
          } catch { agg = null; }
        }
        const aggOmitted = agg && !agg.ok ? /** @type {any} */ (agg).omitted : null;
        if (agg && agg.ok) {
          stats = agg.stats;
          statsFrom = 'jtl';
          metrics = Object.assign({}, agg.metrics, { omitted: false });
          metricsSource = 'jtl';
          firstFailure = agg.firstFailure || null;
        } else if (aggOmitted && (aggOmitted.reason === 'bytes' || aggOmitted.reason === 'rows')) {
          // 超闸门：不解析、不 OOM；run.json 仍写（metrics 恰为 {omitted:true, omittedReason}，status success，error null）
          omitted = { reason: aggOmitted.reason };
          stats = null;
          statsFrom = '';
          metrics = { omitted: true, omittedReason: aggOmitted.reason };
          metricsSource = '';
          error = null;
        } else {
          // 无 jtl / 流式解析失败（表头不合格/零有效行 → unparsable）/ 聚合异常 → 回退控制台 summary collector
          const sum = state.summary.latest();
          if (sum) {
            stats = Object.assign({}, sum, { fromConsole: true });
            statsFrom = 'console';
            metricsSource = 'console';
            metrics = {
              samples: sum.samples, errors: sum.errors, errorPct: sum.errorPct,
              avg: sum.avg, min: sum.min, max: sum.max, tps: sum.tps,
              spanMs: null, p50: null, p90: null, p95: null, p99: null,
              byLabel: [], truncated: false, omitted: false,
            };
            error = null;
          } else {
            status = 'invalid';
            stats = null; statsFrom = ''; metrics = null; metricsSource = '';
            error = { stage: 'parse', code: 'NO_METRICS', message: 'JMeter 已退出（exit 0），但 jtl 与控制台汇总都无法解析' };
          }
        }
      }

      // 结束摘要行（进入 onLine；saveLog 时也进入 jmeter.log；必须在日志 flush/close 之前）
      emitLine('out', `[perf] 运行结束：status=${status} exitCode=${code === null ? 'null' : code}${stats ? ` samples=${stats.samples}` : ''}`);

      // M4-F（AC-45）：终态 error.message 落盘前过 redactText（spawn 错误等可能带外部文案；run.json 与 done 同一对象）
      if (error && typeof error === 'object') {
        error = { ...error, message: redactText(String(error.message || '')) };
      }

      // onDone 之前先 flush/close 日志 sink（流式 append 已逐行写入，这里只等收尾落盘）
      if (state.logSink) {
        try { await state.logSink.end(); } catch { /* 写日志失败不阻断压测 */ }
      }

      // trial 分支（M4-A；契约 §1.6 第 4 步）：不写 run.json / 不算 compare；退出解析后删临时目录（失败留目录并 warn）
      if (trial) {
        let kept = false;
        if (status !== 'success') kept = true;
        if (!kept) {
          try {
            fs.rmSync(trialDir, { recursive: true, force: true });
          } catch (e) {
            kept = true;
            try { console.warn(`[perf] 清理试跑临时目录失败（已保留）：${trialDir} ${String((e && /** @type {any} */ (e).message) || e)}`); } catch { /* ignore */ }
          }
        }
        if (kept && status !== 'success') {
          try { console.warn(`[perf] 试跑未成功（status=${status}），临时目录保留供排查：${trialDir}`); } catch { /* ignore */ }
        }
        const doneTrial = {
          runId, code, ok: status === 'success', stats, statsFrom,
          jtlPath: '', reportDir: '', logPath: '',
          seq: 0, runDir: '', runJsonPath: '',
          status, saved: false, compare: null, metricsSource,
          omitted: omitted || null,
          trial: true,
          firstFailure: firstFailure || null,
        };
        // 先清 current，再调 onDone（jmeter:status 轮询以 null 作为结束信号）
        current = null;
        safeCall(h.onDone, doneTrial);
        return;
      }

      // 终态制品（M4-A：saveResult / saveLog 删除语义——saveResult=false 删 result.jtl 与 report/，
      // saveLog=false 删 jmeter.log 与 jmeter-engine.log；run.json 始终保留；saved 按实际剩余计算）
      if (!saveResult) {
        try { fs.rmSync(layout.jtl, { force: true }); } catch { /* 删不掉按实际剩余记录 */ }
        try { fs.rmSync(layout.reportDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      if (!saveLog) {
        try { fs.rmSync(layout.log, { force: true }); } catch { /* ignore */ }
        try { fs.rmSync(layout.engineLog, { force: true }); } catch { /* ignore */ }
      }
      let logPath = '';
      if (saveLog) {
        try { if (existsFile(layout.log)) logPath = layout.log; } catch { logPath = ''; }
      }
      const jtlPath = existsFile(layout.jtl) ? layout.jtl : '';
      const reportDir = mode === 'report' && existsFile(path.join(layout.reportDir, 'index.html')) ? layout.reportDir : '';
      const engineLog = existsFile(layout.engineLog) ? layout.engineLog : '';
      const saved = !!(jtlPath || reportDir || logPath || engineLog);
      const artifacts = {
        dir: layout.dir, jtl: jtlPath, log: logPath, engineLog,
        report: reportDir, summary: '', compareMd: '', metricsCsv: '',
      };

      // 终态记录（与终版 run.json 同形；供自动比对当 current）
      const currentRec = {
        ...initial,
        status, exitCode: code, endedAt, durationMs, saved, artifacts,
        metrics, metricsSource, compare: null, error, ownerPid: 0,
      };

      // M2-B 自动比对：同 scriptKey 的其他终态记录 + index.lockedBaselineRunId → pickBaseline → compareRuns。
      // 无候选（首次运行 / 换了脚本）时 pick.baseline 为 null → compare 保持 null（AC-13：无基线不计算）；
      // 任何比对异常（坏记录等）都不阻断本次运行结果落盘（compare 置 null）。
      let compareSnap = null;
      try {
        const candidates = listRunRecords(outDir, scriptKey).filter((r) => r && r.runId !== runId);
        const indexDoc = readIndex(scriptRootOf(outDir, scriptKey));
        const lockedRunId = indexDoc && indexDoc.lockedBaselineRunId ? String(indexDoc.lockedBaselineRunId) : null;
        const thRes = dataDir ? loadCompareThresholds(dataDir) : null;
        const thresholds = thRes ? thRes.thresholds : undefined;
        const pick = pickBaseline(
          currentRec,
          candidates,
          thresholds ? { lockedRunId, thresholds } : { lockedRunId },
        );
        if (pick && pick.baseline) {
          compareSnap = compareRuns(currentRec, pick.baseline, {
            ...(thresholds ? { thresholds } : {}),
            baselineLocked: !!pick.locked,
            baselineFallback: !!pick.fallback,
            computedAt: endedAt,
          });
        }
      } catch (e) {
        compareSnap = null;
        try { console.warn(`[perf] 自动比对失败（不影响运行结果）：${String((e && /** @type {any} */ (e).message) || e)}`); } catch { /* ignore */ }
      }

      // 终版 run.json（原子覆盖；ownerPid 归 0）
      try {
        updateRunJson(layout.dir, {
          status, exitCode: code, endedAt, durationMs, saved, artifacts,
          metrics, metricsSource, compare: compareSnap, error, ownerPid: 0,
        });
      } catch (e) {
        try { console.error(`[perf] 写 run.json 终版失败：${String((e && /** @type {any} */ (e).message) || e)}`); } catch { /* ignore */ }
      }

      const doneObj = {
        runId, code, ok: status === 'success', stats, statsFrom,
        jtlPath, reportDir, logPath,
        seq, runDir: layout.dir, runJsonPath: layout.runJson,
        status, saved, compare: compareSnap, metricsSource,
        omitted: omitted || null,
        firstFailure: firstFailure || null,
      };
      // 先清 current，再调 onDone（jmeter:status 轮询以 null 作为结束信号）
      current = null;
      safeCall(h.onDone, doneObj);
    };

    child.on('error', (err) => { finalize({ spawnError: err }).catch(() => {}); });
    child.on('close', (code, signal) => { finalize({ code, signal }).catch(() => {}); });

    return {
      runId, seq,
      runDir: trial ? '' : layout.dir, runJsonPath: trial ? '' : layout.runJson,
      jtlPath: layout.jtl,
      reportDir: mode === 'report' && !trial ? layout.reportDir : '',
      args, trial,
    };
  }

  /** 停止当前运行（杀进程树）：成功后进程 close 时按 interrupted 收尾 */
  function stop() {
    if (!current) return { ok: false, error: '当前没有正在运行的任务' };
    current.stoppedByUser = true;
    killTree(current.child);
    return { ok: true };
  }

  /** 运行中状态（空闲 null）；字段兼容旧 {runId, jtlPath, reportDir} 并追加 seq/runDir/startedAt/trial */
  function status() {
    if (!current) return null;
    const c = current;
    return {
      runId: c.runId, seq: c.seq, runDir: c.runDir,
      jtlPath: c.jtlPath, reportDir: c.reportDir,
      startedAt: c.startedAt, trial: !!c.trial,
    };
  }

  return { run, stop, status };
}

module.exports = {
  createPerfRunner,
  readLoadParams,
  inspectScript,
  preflight,
  isAlivePid,
};
