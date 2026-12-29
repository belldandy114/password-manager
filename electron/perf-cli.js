#!/usr/bin/env node
'use strict';

/**
 * 压力测试 CLI 入口：`detect` / `run`（M1，T5）+ `runs list` / `compare` / `export`（M2-E，契约 §1.8）。
 *
 * 形态（契约 §1.8 / M0 验证）：纯 Node，不 require('electron')；开发期 `node electron/perf-cli.js <cmd> …`，
 * 打包后 `ELECTRON_RUN_AS_NODE=1 "<产品 exe>" "<resources>/app.asar/electron/perf-cli.js" <cmd> …`。
 * 不放 scripts/（打包 files 只含 electron/**）；不碰 Electron 单实例锁 / 托盘 / 窗口。
 *
 * 约定：
 *  - 设置与数据目录：与 main.js 的 resolveDataDir 同逻辑（perf-env.resolveDataDir）：
 *      PM_DATA_DIR（绝对路径，非绝对忽略）→ <userDataDir>/data-location.json 的 dir（存在才用）→ userDataDir；
 *      <userDataDir> = %APPDATA%/<产品名>（产品名取 package.json 的 productName，Electron 同口径）。
 *    读 <DATA_DIR>/settings.json（缺失/损坏按 {}）。--jmeter / --java-home 只覆盖本次，绝不写设置。
 *  - 默认输出根：--out > settings.jmeterOutDir > <DATA_DIR>/perf-runs（后者由本命令自动创建）。
 *  - stdout 只放「流式日志行 + 最终摘要」；--json 时日志改走 stderr，stdout 只留最终单行 JSON。
 *    失败时（--json）stdout 仍输出单行 { ok:false, error:{ code, message, exitCode } }。
 *  - 退出码：0 成功 / 2 用法 / 3 环境 / 4 校验 / 5 JMeter 非 0 / 6 解析失败 / 7 中断 / 8 序号或写入失败。
 *  - --extra-args：按空白分割、支持双引号成组；其原文不进入任何 CLI 输出（日志行里按 token 打码），
 *    run.json 只记 params.extraArgsHash。
 *  - 信号：SIGINT / SIGTERM → runner.stop()，等 onDone 后按 E_INTERRUPTED 退 7；第二个信号立即退 7。
 *
 * M2-E 读类子命令（契约 §1.8 / §6.2；只读 run.json，不读 jtl；不建目录）：
 *  - runs list --script <a.jmx> [--out DIR] [--limit N] [--json]：{ scriptKey, runs }（seq 降序）；
 *  - compare <baselineRunId> <currentRunId> [--out DIR] [--json]：CompareSnapshot（A=基线、B=本次）；
 *  - export <runId> [--which compare|metrics|summary|json] [--out DIR] [--json]：写 compare.md / metrics.csv / summary.md
 *    （落盘前 redactText）；--which json 不落新文件、打印 run.json 内容（--json 时单行）。
 *    --out 是落盘目录（默认该 run 目录）；定位 runId 先在默认输出根（settings.jmeterOutDir > <DATA_DIR>/perf-runs），
 *    找不到且给了 --out 时再到 --out 下找。M4-C：写到该 run 目录（未给 --out）时回填 run.json.artifacts 对应字段
 *    （compare→compareMd / metrics→metricsCsv / summary→summary，与 IPC perf:export 对齐）；--out 指向别处不回填。
 *  失败：--json → stdout 单行 { ok:false, error:{ code, message, exitCode } }；stderr 恒有可读错误。
 *    用法/参数语法错 → E_USAGE / 2；找不到运行记录/脚本/目录 → E_USAGE / 4（契约 §1.8 compare 行「找不到 → 4」）；
 *    export compare 无快照 → COMPARE_UNAVAILABLE / 4；写盘失败 → E_PERSIST / 8。
 *
 * M4-C（契约 §1.8 / §6.4）：run 增 --no-save（不保存制品）/ --save-log / --no-save-log（日志开关）/ --trial（试跑 1×1）：
 *  - 保存开关映射 runner.saveResult/saveLog：显式旗标优先，否则按 settings.jmeterSaveResult/jmeterSaveLog（缺省 true）；
 *    --save 与 --no-save 互斥、--save-log 与 --no-save-log 互斥（同时给 → 用法错误 2）。
 *  - --trial 委托 runner trial（强制 1×1 / log / 不保存；临时目录；不占序号、不建 run 目录、不写 run.json、无 compare）；
 *    跑通（status success）→ 退出 0（即使有失败样本：passed:false、errors:N、firstFailure）；摘要含「通过」或「N 个样本失败」
 *    与首个失败 label/code；--json 时该摘要为 stdout 单行 JSON 的 message 字段。试跑未跑通（failed/invalid/interrupted/aborted）
 *    按与 run 相同的失败码映射（5/6/7 …）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { detectJmeter, resolveDataDir } = require('./perf-env');
const { createPerfRunner } = require('./perf-runner');
const {
  readRunJson,
  scriptKeyOf,
  scriptRootOf,
  listRunRecords,
  findRunById,
  updateRunJson,
} = require('./perf-store');
const {
  compareRuns,
  loadCompareThresholds,
  renderCompareMarkdown,
  renderSummaryMarkdown,
  buildMetricsCsv,
} = require('./perf-compare');
const { redactText } = require('./perf-redact');

const USAGE = [
  '用法：',
  '  perf-cli detect [--jmeter PATH] [--java-home DIR] [--json]',
  '  perf-cli run --script <a.jmx> [--threads N] [--loops N] [--ramp-up SEC]',
  '               [--mode log|report] [--save|--no-save] [--save-log|--no-save-log] [--trial]',
  '               [--out DIR] [--jmeter PATH] [--java-home DIR] [--extra-args "..."] [--json]',
  '  perf-cli runs list --script <a.jmx> [--out DIR] [--limit N] [--json]',
  '  perf-cli compare <baselineRunId> <currentRunId> [--out DIR] [--json]',
  '  perf-cli export <runId> [--which compare|metrics|summary|json] [--out DIR] [--json]',
  '  perf-cli --help',
  '',
  '退出码：0 成功 / 2 用法错误 / 3 环境不可用 / 4 校验失败（含找不到运行记录、无对比快照） / 5 JMeter 退出码非 0 /',
  '        6 结果解析失败 / 7 被中断 / 8 序号分配或写盘失败',
  '',
].join('\n');

const EXIT_BY_CODE = {
  E_USAGE: 2, E_ENV_NO_JAVA: 3, E_ENV_NO_JMETER: 3, E_ENV_PROBE: 3, E_SPAWN: 3,
  E_VALIDATE: 4, E_PREFLIGHT: 4, E_BUSY: 4,
  COMPARE_UNAVAILABLE: 4,
  E_EXIT_NONZERO: 5, E_PARSE: 6, E_INTERRUPTED: 7, E_SEQ: 8, E_PERSIST: 8,
};

let cachedPkg = null;
/** 产品名（Electron userData 目录名）与版本号：取 <repo|asar>/package.json 的 productName（缺省 name）与 version */
function packageInfo() {
  if (cachedPkg) return cachedPkg;
  let info = { name: 'password-manager', version: '' };
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    info = {
      name: String(pkg.productName || pkg.name || info.name),
      version: String(pkg.version || ''),
    };
  } catch { /* 读不到就用回落值 */ }
  cachedPkg = info;
  return info;
}

/** 默认 userDataDir（不依赖 Electron）：Windows %APPDATA%/<产品名>；其它平台按 Electron 默认规则 */
function resolveUserDataDir(env) {
  const e = env || process.env;
  let base = '';
  if (process.platform === 'win32') {
    base = String(e.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'));
  } else if (process.platform === 'darwin') {
    base = path.join(os.homedir(), 'Library', 'Application Support');
  } else {
    base = String(e.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'));
  }
  return path.join(base, packageInfo().name);
}

/** 读 <DATA_DIR>/settings.json：缺失 / 损坏 / 非对象按 {}（不抛） */
function readSettings(dataDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
    if (j && typeof j === 'object' && !Array.isArray(j)) return j;
  } catch { /* 缺失/损坏按 {} */ }
  return {};
}

/**
 * --extra-args 分词：按空白分割、支持双引号成组（组内可含空格与 \" 转义）。
 * 与 PerfTest 的 extraArgs.trim().split(/\s+/) 不同：CLI 必须支持带空格值。
 * @param {string} input
 */
function splitExtraArgs(input) {
  const s = String(input == null ? '' : input);
  /** @type {string[]} */
  const out = [];
  let cur = '';
  let inQuote = false;
  let has = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuote) {
      if (ch === '\\' && i + 1 < s.length && (s[i + 1] === '"' || s[i + 1] === '\\')) {
        cur += s[i + 1];
        has = true;
        i += 1;
        continue;
      }
      if (ch === '"') { inQuote = false; continue; }
      cur += ch;
      has = true;
    } else if (ch === '"') {
      inQuote = true;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has) { out.push(cur); cur = ''; has = false; }
    } else {
      cur += ch;
      has = true;
    }
  }
  if (inQuote) return { ok: false, error: '--extra-args 双引号未闭合' };
  if (has) out.push(cur);
  return { ok: true, args: out.filter((x) => x.length > 0) };
}

/** 通用标志解析：值参数表 / 布尔参数表；--help 由调用方处理 */
function parseFlags(args, valueMap, boolMap) {
  /** @type {Record<string, any>} */
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (Object.prototype.hasOwnProperty.call(boolMap, a)) { opts[boolMap[a]] = true; continue; }
    if (Object.prototype.hasOwnProperty.call(valueMap, a)) {
      const v = args[i + 1];
      if (v === undefined) return { error: `参数 ${a} 缺少值` };
      opts[valueMap[a]] = v;
      i += 1;
      continue;
    }
    if (a.startsWith('-')) return { error: `未知参数：${a}` };
    return { error: `多余的参数：${a}` };
  }
  return { opts };
}

function parseDetectArgs(args) {
  const r = parseFlags(args, { '--jmeter': 'jmeter', '--java-home': 'javaHome' }, { '--json': 'json' });
  if (r.error) return r;
  const o = r.opts || {};
  return {
    opts: {
      help: !!o.help,
      json: !!o.json,
      jmeter: String(o.jmeter || '').trim(),
      javaHome: String(o.javaHome || '').trim(),
    },
  };
}

function parseRunArgs(args) {
  const valueMap = {
    '--script': 'script', '--threads': 'threads', '--loops': 'loops', '--ramp-up': 'rampUp',
    '--extra-args': 'extraArgs', '--mode': 'mode', '--out': 'out',
    '--jmeter': 'jmeter', '--java-home': 'javaHome',
  };
  const r = parseFlags(args, valueMap, {
    '--json': 'json', '--save': 'save', '--no-save': 'noSave', '--save-log': 'saveLog', '--no-save-log': 'noSaveLog', '--trial': 'trial',
  });
  if (r.error) return r;
  const o = r.opts || {};
  if (o.help) return { opts: { help: true } };
  const script = String(o.script || '').trim();
  if (!script) return { error: '缺少 --script <a.jmx>' };
  if (o.save && o.noSave) return { error: '--save 与 --no-save 不能同时使用' };
  if (o.saveLog && o.noSaveLog) return { error: '--save-log 与 --no-save-log 不能同时使用' };

  const positive = (name, v) => {
    if (v === undefined) return { ok: true, value: undefined };
    const s = String(v).trim();
    if (!/^\d+$/.test(s) || Number(s) <= 0) return { ok: false, error: `参数 ${name} 需要正整数` };
    return { ok: true, value: Number(s) };
  };
  const th = positive('--threads', o.threads);
  if (!th.ok) return { error: th.error };
  const lp = positive('--loops', o.loops);
  if (!lp.ok) return { error: lp.error };
  const ru = positive('--ramp-up', o.rampUp);
  if (!ru.ok) return { error: ru.error };

  const modeRaw = o.mode === undefined ? undefined : String(o.mode).trim();
  if (modeRaw !== undefined && modeRaw !== 'log' && modeRaw !== 'report') {
    return { error: '参数 --mode 只能是 log 或 report' };
  }
  let extraArgs = [];
  if (o.extraArgs !== undefined) {
    const sp = splitExtraArgs(o.extraArgs);
    if (!sp.ok) return { error: sp.error };
    extraArgs = sp.args;
  }
  const outRaw = o.out === undefined ? '' : String(o.out).trim();
  if (o.out !== undefined && !outRaw) return { error: '参数 --out 不能为空' };

  return {
    opts: {
      help: false,
      json: !!o.json,
      save: !!o.save,
      noSave: !!o.noSave,
      saveLog: !!o.saveLog,
      noSaveLog: !!o.noSaveLog,
      trial: !!o.trial,
      script,
      out: outRaw,
      mode: modeRaw,
      threads: th.value,
      loops: lp.value,
      rampUp: ru.value,
      extraArgs,
      jmeter: String(o.jmeter || '').trim(),
      javaHome: String(o.javaHome || '').trim(),
    },
  };
}

/**
 * 位置参数 + 标志混合解析（compare / export 用）：`-` 开头的是标志，其余按顺序进 positional。
 * 未知标志 / 缺少值 / 多余位置参数由调用方判定并报用法错误（2）。
 */
function parseMixed(args, valueMap, boolMap) {
  /** @type {Record<string, any>} */
  const opts = {};
  /** @type {string[]} */
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (Object.prototype.hasOwnProperty.call(boolMap, a)) { opts[boolMap[a]] = true; continue; }
    if (Object.prototype.hasOwnProperty.call(valueMap, a)) {
      const v = args[i + 1];
      if (v === undefined) return { error: `参数 ${a} 缺少值` };
      opts[valueMap[a]] = v;
      i += 1;
      continue;
    }
    if (a.startsWith('-')) return { error: `未知参数：${a}` };
    positional.push(a);
  }
  return { positional, opts };
}

/** runs list --script <a.jmx> [--out DIR] [--limit N] [--json] */
function parseRunsListArgs(args) {
  const r = parseFlags(args, { '--script': 'script', '--out': 'out', '--limit': 'limit' }, { '--json': 'json' });
  if (r.error) return r;
  const o = r.opts || {};
  if (o.help) return { opts: { help: true } };
  const script = String(o.script || '').trim();
  if (!script) return { error: '缺少 --script <a.jmx>' };
  const outRaw = o.out === undefined ? '' : String(o.out).trim();
  if (o.out !== undefined && !outRaw) return { error: '参数 --out 不能为空' };
  let limit = 0; // 0 = 不限制
  if (o.limit !== undefined) {
    const s = String(o.limit).trim();
    if (!/^\d+$/.test(s) || Number(s) <= 0) return { error: '参数 --limit 需要正整数' };
    limit = Number(s);
  }
  return { opts: { help: false, json: !!o.json, script, out: outRaw, limit } };
}

/** compare <baselineRunId> <currentRunId> [--out DIR] [--json]（A=基线、B=本次） */
function parseCompareArgs(args) {
  const r = parseMixed(args, { '--out': 'out' }, { '--json': 'json' });
  if (r.error) return r;
  const o = r.opts || {};
  if (o.help) return { opts: { help: true } };
  const pos = r.positional || [];
  if (pos.length < 2 || !pos[0].trim() || !pos[1].trim()) {
    return { error: 'compare 需要两个 runId：compare <baselineRunId> <currentRunId>' };
  }
  if (pos.length > 2) return { error: `多余的参数：${pos[2]}` };
  const outRaw = o.out === undefined ? '' : String(o.out).trim();
  if (o.out !== undefined && !outRaw) return { error: '参数 --out 不能为空' };
  return { opts: { help: false, json: !!o.json, baselineRunId: pos[0].trim(), currentRunId: pos[1].trim(), out: outRaw } };
}

/** export <runId> [--which compare|metrics|summary|json] [--out DIR] [--json]（默认 --which compare；json 不落文件只打印 run.json） */
function parseExportArgs(args) {
  const r = parseMixed(args, { '--which': 'which', '--out': 'out' }, { '--json': 'json' });
  if (r.error) return r;
  const o = r.opts || {};
  if (o.help) return { opts: { help: true } };
  const pos = r.positional || [];
  if (pos.length < 1 || !pos[0].trim()) {
    return { error: 'export 需要一个 runId：export <runId> [--which compare|metrics|summary|json] [--out DIR] [--json]' };
  }
  if (pos.length > 1) return { error: `多余的参数：${pos[1]}` };
  const which = o.which === undefined ? 'compare' : String(o.which).trim();
  if (which !== 'compare' && which !== 'metrics' && which !== 'summary' && which !== 'json') {
    return { error: '参数 --which 只能是 compare、metrics、summary 或 json' };
  }
  const outRaw = o.out === undefined ? '' : String(o.out).trim();
  if (o.out !== undefined && !outRaw) return { error: '参数 --out 不能为空' };
  return { opts: { help: false, json: !!o.json, runId: pos[0].trim(), which, out: outRaw } };
}

/** 默认输出根（未给 --out 时）：settings.jmeterOutDir > <DATA_DIR>/perf-runs（读类命令不创建） */
function defaultOutRoot(ctx) {
  const s = String((ctx && ctx.settings && ctx.settings.jmeterOutDir) || '').trim();
  if (s) return s;
  return path.join(ctx.dataDir, 'perf-runs');
}

/** 读类命令的输出根：--out > settings.jmeterOutDir > <DATA_DIR>/perf-runs */
function readOutRoot(ctx, outOpt) {
  const o = String(outOpt || '').trim();
  if (o) return o;
  return defaultOutRoot(ctx);
}

/**
 * 读类子命令的失败输出：--json → stdout 单行 { ok:false, error:{ code, message, exitCode } }；stderr 总有可读错误。
 * @returns {number} exitCode（原样返回，便于 `return emitDomainFailure(...)`）
 */
function emitDomainFailure(w, json, code, message, exitCode) {
  if (json) w.writeOut(JSON.stringify({ ok: false, error: { code, message, exitCode } }) + '\n');
  w.writeErr(`错误[${code}]：${message}\n`);
  return exitCode;
}

/** 终端显示宽度（CJK 记 2 列，仅用于表格对齐） */
function dispWidth(s) {
  let w = 0;
  for (const ch of String(s == null ? '' : s)) {
    const cp = ch.codePointAt(0) || 0;
    const wide = cp >= 0x1100 && (
      cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3)
      || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f)
      || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6)
    );
    w += wide ? 2 : 1;
  }
  return w;
}

function padDisp(s, w) {
  const str = String(s == null ? '' : s);
  return str + ' '.repeat(Math.max(0, w - dispWidth(str)));
}

/**
 * runs list 的人类可读表格（契约 §1.8 列：seq/status/startedAt/threads×loops/samples/errorPct/p95/tps/verdict/saved）。
 * 纯展示：值全部取自 run.json（缺失写 '—'）；verdict 取 compare.verdictLabel（无 compare 写 '—'）。
 */
function renderRunsList(scriptKey, runs) {
  const lines = [];
  lines.push(`scriptKey：${scriptKey}（共 ${runs.length} 次；seq 降序）`);
  if (!runs.length) {
    lines.push('（没有运行记录）');
    return lines.join('\n') + '\n';
  }
  const header = ['seq', 'status', 'startedAt', 'threads×loops', 'samples', 'errorPct', 'p95', 'tps', 'verdict', 'saved'];
  const show = (v) => (v === null || v === undefined || v === '' ? '—' : String(v));
  const rows = runs.map((rec) => {
    const params = rec && rec.params && typeof rec.params === 'object' ? rec.params : {};
    const m = rec && rec.metrics && typeof rec.metrics === 'object' ? rec.metrics : {};
    const cmp = rec && rec.compare && typeof rec.compare === 'object' && !Array.isArray(rec.compare) ? rec.compare : null;
    const seqNum = Number(rec && rec.seq);
    return [
      Number.isFinite(seqNum) && seqNum >= 0 ? String(seqNum).padStart(3, '0') : '—',
      show(rec && rec.status),
      show(rec && rec.startedAt),
      `${show(params.threads)}×${show(params.loops)}`,
      show(m.samples),
      show(m.errorPct),
      show(m.p95),
      show(m.tps),
      cmp ? show(cmp.verdictLabel || cmp.verdict) : '—',
      rec && rec.saved ? '是' : '否',
    ];
  });
  const widths = header.map((h, i) => rows.reduce((w, row) => Math.max(w, dispWidth(row[i])), dispWidth(h)));
  const fmtRow = (cells) => cells.map((c, i) => padDisp(c, widths[i])).join('  ').replace(/\s+$/, '');
  lines.push(fmtRow(header));
  for (const row of rows) lines.push(fmtRow(row));
  return lines.join('\n') + '\n';
}

function buildContext(env, opts) {
  const e = env || process.env;
  const pkg = packageInfo();
  const dataDir = resolveDataDir({
    env: e,
    userDataDir: resolveUserDataDir(e),
    exists: (p) => fs.existsSync(p),
    readFile: (p) => fs.readFileSync(p, 'utf8'),
  });
  const settings = readSettings(dataDir);
  const jmeterPath = String((opts && opts.jmeter) || settings.jmeterPath || '').trim();
  const javaHome = String((opts && opts.javaHome) || settings.javaHome || '').trim();
  return { env: e, dataDir, settings, jmeterPath, javaHome, appVersion: pkg.version };
}

/** detect 子命令：输出 { ok, jmeter, java, exitCode }；任一不可用 → 3 + stderr 可操作提示 */
async function cmdDetect(opts, ctx, w) {
  const probe = (await detectJmeter({ settingsJmeterPath: ctx.jmeterPath, settingsJavaHome: ctx.javaHome })) || /** @type {any} */ ({});
  const j = probe.java && typeof probe.java === 'object' ? probe.java : {};
  const jmeter = {
    path: String(probe.path || ''),
    version: String(probe.version || ''),
    source: String(probe.source || ''),
    ok: !!probe.ok,
    error: String(probe.error || ''),
    candidates: Array.isArray(probe.candidates) ? probe.candidates : [],
  };
  const java = {
    ok: !!j.ok,
    home: String(j.home || ''),
    exe: String(j.exe || ''),
    version: String(j.version || ''),
    source: String(j.source || ''),
    javaMajor: Number(j.javaMajor) || 0,
    envHome: String(j.envHome || ''),
    envHomeOk: !!j.envHomeOk,
    candidates: Array.isArray(j.candidates) ? j.candidates : [],
  };
  const exitCode = jmeter.ok && java.ok ? 0 : 3;
  const result = { ok: exitCode === 0, jmeter, java, exitCode };
  if (opts.json) {
    w.writeOut(JSON.stringify(result) + '\n');
  } else {
    w.writeOut(`JMeter：${jmeter.ok ? '可用' : '不可用'}${jmeter.path ? ` ${jmeter.path}` : ''}${jmeter.version ? ` (${jmeter.version})` : ''}${jmeter.source ? ` [来源 ${jmeter.source}]` : ''}\n`);
    if (!jmeter.ok && jmeter.error) w.writeOut(`  原因：${jmeter.error}\n`);
    w.writeOut(`Java：${java.ok ? '可用' : '不可用'}${java.home ? ` ${java.home}` : ''}${java.version ? ` (${java.version})` : ''}${java.source ? ` [来源 ${java.source}]` : ''}\n`);
  }
  if (!jmeter.ok) {
    w.writeErr(`提示：${jmeter.error || '未找到 JMeter'} —— 用 --jmeter <jmeter.bat 路径> 指定，或在设置里配置 jmeterPath；也可把 jmeter.bat 所在目录加入 PATH。\n`);
  }
  if (!java.ok) {
    w.writeErr('提示：未找到可用的 Java（JMeter 需要 JDK/JRE）—— 用 --java-home <JDK 目录（含 bin\\java.exe）> 指定，或设置环境变量 JAVA_HOME。\n');
  }
  return exitCode;
}

/** run 子命令：跑一次 → 流式日志 + 最终摘要；退出码映射见文件头 */
async function cmdRun(opts, ctx, w) {
  const json = !!opts.json;
  const writeOut = w.writeOut;
  const writeErr = w.writeErr;
  // M4-C 保存开关：显式旗标优先；否则 undefined → runner 按 settings.jmeterSaveResult / jmeterSaveLog（再缺省 true）
  const saveResultOpt = opts.noSave ? false : (opts.save ? true : undefined);
  const saveLogOpt = opts.noSaveLog ? false : (opts.saveLog ? true : undefined);
  const wantTrial = !!opts.trial;

  const emitFailure = (code, message, exitCode) => {
    if (json) writeOut(JSON.stringify({ ok: false, error: { code, message, exitCode } }) + '\n');
    writeErr(`错误[${code}]：${message}\n`);
    return exitCode;
  };

  // 输出根：--out > settings.jmeterOutDir > <DATA_DIR>/perf-runs（后者自动创建）
  let outDir = String(opts.out || '').trim();
  if (!outDir) {
    const settingOut = String(ctx.settings.jmeterOutDir || '').trim();
    if (settingOut) {
      outDir = settingOut;
    } else {
      outDir = path.join(ctx.dataDir, 'perf-runs');
      try {
        fs.mkdirSync(outDir, { recursive: true });
      } catch (e) {
        return emitFailure('E_PERSIST', `无法创建默认输出目录：${String((e && /** @type {any} */ (e).message) || e)}`, 8);
      }
    }
  }

  // --extra-args 原文不进入任何 CLI 输出：日志行里按 token 打码（run.json 只存 hash，由 runner 负责）
  const tokens = Array.isArray(opts.extraArgs)
    ? opts.extraArgs.slice().sort((a, b) => b.length - a.length).filter(Boolean)
    : [];
  const mask = (line) => {
    let s = String(line == null ? '' : line);
    for (const t of tokens) s = s.split(t).join('***');
    return s;
  };

  const runner = createPerfRunner({ loadSettings: () => ctx.settings, appVersion: ctx.appVersion });
  const signals = w.signals || process;
  let interruptAsked = false;
  const onSignal = () => {
    if (interruptAsked) {
      // 第二个信号：立即退出 7
      try { process.exit(7); } catch { /* ignore */ }
      return;
    }
    interruptAsked = true;
    try { runner.stop(); } catch { /* ignore */ }
  };
  signals.on('SIGINT', onSignal);
  signals.on('SIGTERM', onSignal);
  const cleanup = () => {
    try {
      signals.removeListener('SIGINT', onSignal);
      signals.removeListener('SIGTERM', onSignal);
    } catch { /* ignore */ }
  };

  let resolveDone = null;
  let doneSettled = false;
  const donePromise = new Promise((res) => {
    resolveDone = (d) => { if (!doneSettled) { doneSettled = true; res(d); } };
  });
  const hooks = {
    onLine: (_stream, line) => {
      const s = mask(line);
      if (json) writeErr(s + '\n');
      else writeOut(s + '\n');
    },
    onDone: (d) => { try { if (resolveDone) resolveDone(d); } catch { /* ignore */ } },
  };

  const runOpts = {
    jmxPath: opts.script,
    outDir,
    mode: opts.mode,
    jmeterPath: ctx.jmeterPath || undefined,
    javaHome: ctx.javaHome || undefined,
    threads: opts.threads,
    loops: opts.loops,
    rampUpSec: opts.rampUp,
    extraArgs: opts.extraArgs,
    settings: ctx.settings,
    saveResult: saveResultOpt,
    saveLog: saveLogOpt,
    trial: wantTrial,
  };

  let started;
  try {
    started = await runner.run(runOpts, hooks);
  } catch (e) {
    cleanup();
    const code = String((e && /** @type {any} */ (e).code) || 'E_USAGE');
    let exitCode = Number(e && /** @type {any} */ (e).exitCode);
    if (!Number.isFinite(exitCode) || exitCode <= 0) exitCode = EXIT_BY_CODE[code] || 4;
    return emitFailure(code, String((e && /** @type {any} */ (e).message) || e), exitCode);
  }

  const done = await donePromise;
  cleanup();

  const isTrial = started.trial === true || !!(done && done.trial);
  let finalRec = null;
  if (!isTrial && started.runDir) {
    try { finalRec = readRunJson(started.runDir); } catch { finalRec = null; }
  }

  // M4-C --trial（AC-49 / §6.4 M4-C）：试跑跑通（status success）→ 退出 0（即便有失败样本：passed:false + errors:N + firstFailure）；
  // 摘要含「通过」或「N 个样本失败」与首个失败 label/code（--json 时在 message 字段）。试跑未跑通 → 落到下方失败码映射。
  if (isTrial && done && done.status === 'success') {
    const tStats = done.stats && typeof done.stats === 'object' ? done.stats : null;
    const samples = tStats ? Math.max(0, Number(tStats.samples) || 0) : 0;
    const errors = tStats ? Math.max(0, Number(tStats.errors) || 0) : 0;
    const passed = errors === 0;
    const ff = done.firstFailure && typeof done.firstFailure === 'object' ? done.firstFailure : null;
    const message = passed
      ? `试跑通过：全部 ${samples} 个样本断言通过`
      : `试跑失败：${errors} 个样本失败（共 ${samples} 个样本）${ff ? `；首个失败：${String(ff.label)} · 错误码 ${String(ff.code)}` : ''}`;
    const trialSummary = {
      ok: true,
      trial: true,
      passed,
      message,
      runId: started.runId,
      seq: 0,
      runDir: '',
      runJsonPath: '',
      status: done.status,
      exitCode: done.code == null ? null : done.code,
      saved: false,
      samples,
      errors,
      firstFailure: ff,
      stats: done.stats == null ? null : done.stats,
      metrics: null,
      compare: null,
      artifacts: null,
      jtlPath: '',
      reportDir: '',
      logPath: '',
    };
    if (json) {
      writeOut(JSON.stringify(trialSummary) + '\n');
    } else {
      writeOut(message + '\n');
      if (tStats) writeOut(`样本数=${samples} 错误数=${errors} TPS=${tStats.tps}\n`);
    }
    return 0;
  }

  if (done && done.status === 'success') {
    const summary = {
      ok: true,
      runId: started.runId,
      seq: started.seq,
      runDir: started.runDir,
      runJsonPath: started.runJsonPath,
      status: done.status,
      exitCode: done.code,
      saved: !!done.saved,
      artifacts: finalRec && finalRec.artifacts ? finalRec.artifacts : null,
      metrics: finalRec && finalRec.metrics !== undefined ? finalRec.metrics : null,
      stats: done.stats == null ? null : done.stats,
      compare: finalRec && finalRec.compare !== undefined ? finalRec.compare : (done.compare == null ? null : done.compare),
      jtlPath: done.jtlPath || '',
      reportDir: done.reportDir || '',
      logPath: done.logPath || '',
    };
    if (json) {
      writeOut(JSON.stringify(summary) + '\n');
    } else {
      writeOut(`运行完成：seq=${done.seq} status=${done.status} exitCode=${done.code} runDir=${started.runDir}\n`);
      if (done.stats) writeOut(`样本数=${done.stats.samples} 错误数=${done.stats.errors} TPS=${done.stats.tps}\n`);
    }
    return 0;
  }

  // 终态失败分支 → 退出码 / 错误码映射
  const st = done && done.status;
  const recError = finalRec && finalRec.error && typeof finalRec.error === 'object' ? finalRec.error : null;
  let code = 'E_EXIT_NONZERO';
  let exitCode = 5;
  let message = `JMeter 退出码 ${done ? done.code : '未知'}`;
  if (st === 'invalid') {
    code = 'E_PARSE'; exitCode = 6; message = 'JMeter 已退出但 jtl 与控制台汇总都无法解析';
  } else if (st === 'interrupted') {
    code = 'E_INTERRUPTED'; exitCode = 7; message = interruptAsked ? '被用户中断（已停止 JMeter）' : '被用户停止';
  } else if (st === 'aborted') {
    if (recError && recError.stage === 'spawn') {
      code = 'E_SPAWN'; exitCode = 3; message = String(recError.message || '进程启动失败');
    } else {
      code = 'E_INTERRUPTED'; exitCode = 7; message = 'JMeter 进程被外部终止';
    }
  } else if (st === 'failed') {
    code = 'E_EXIT_NONZERO'; exitCode = 5;
    message = recError && recError.message ? String(recError.message) : `JMeter 退出码 ${done.code}`;
  }
  return emitFailure(code, message, exitCode);
}

/* ---------------- M2-E 读类子命令：runs list / compare / export（只读 run.json，不读 jtl） ---------------- */

/**
 * runs list --script <a.jmx> [--out DIR] [--limit N] [--json]
 * 按 scriptKey 列记录：seq 降序；只读 <outRoot>/<scriptKey>/<seq>/run.json（listRunRecords，不读 jtl）。
 * --json：单行 { scriptKey, runs }；非 --json：表格（seq/status/startedAt/threads×loops/samples/errorPct/p95/tps/verdict/saved）。
 * 错误：--script 非 .jmx → E_USAGE/2；脚本不存在 / 输出目录不存在 / 没有该脚本的记录目录 → E_USAGE/4。
 */
async function cmdRunsList(opts, ctx, w) {
  const json = !!opts.json;
  const script = String(opts.script || '').trim();
  if (!/\.jmx$/i.test(script)) {
    return emitDomainFailure(w, json, 'E_USAGE', '--script 需要 .jmx 文件', 2);
  }
  let scriptAbs = script;
  try { scriptAbs = path.resolve(script); } catch { scriptAbs = script; }
  let scriptStat = null;
  try { scriptStat = fs.statSync(scriptAbs); } catch { scriptStat = null; }
  if (!scriptStat || !scriptStat.isFile()) {
    return emitDomainFailure(w, json, 'E_USAGE', `脚本不存在：${script}`, 4);
  }
  const outRoot = readOutRoot(ctx, opts.out);
  let outStat = null;
  try { outStat = fs.statSync(outRoot); } catch { outStat = null; }
  if (!outStat || !outStat.isDirectory()) {
    return emitDomainFailure(w, json, 'E_USAGE', `输出目录不存在：${outRoot}`, 4);
  }
  const scriptKey = scriptKeyOf(scriptAbs);
  const scriptRoot = scriptRootOf(outRoot, scriptKey);
  let srStat = null;
  try { srStat = fs.statSync(scriptRoot); } catch { srStat = null; }
  if (!srStat || !srStat.isDirectory()) {
    return emitDomainFailure(w, json, 'E_USAGE', `没有找到该脚本的运行记录：${scriptRoot}（scriptKey=${scriptKey}）`, 4);
  }
  let runs = [];
  try {
    runs = listRunRecords(outRoot, scriptKey);
  } catch (e) {
    return emitDomainFailure(w, json, 'E_PERSIST', `读取运行记录失败：${String((e && /** @type {any} */ (e).message) || e)}`, 8);
  }
  runs.sort((a, b) => (Number(b && b.seq) || 0) - (Number(a && a.seq) || 0));
  if (opts.limit > 0) runs = runs.slice(0, opts.limit);
  if (json) {
    w.writeOut(JSON.stringify({ scriptKey, runs }) + '\n');
    return 0;
  }
  w.writeOut(renderRunsList(scriptKey, runs));
  return 0;
}

/**
 * compare <baselineRunId> <currentRunId> [--out DIR] [--json]
 * A=基线、B=本次：findRunById 定位 → compareRuns(本次, 基线, { thresholds: <DATA_DIR>/perf-compare.json }) → CompareSnapshot。
 * --json：单行快照（与 run.json.compare 同构）；非 --json：compare.md 同源正文（renderCompareMarkdown 过 redactText）。只读不落盘。
 * 找不到 runId → E_USAGE/4（契约 §1.8「找不到 → 4」）。
 */
async function cmdCompare(opts, ctx, w) {
  const json = !!opts.json;
  const outRoot = readOutRoot(ctx, opts.out);
  const baseHit = findRunById(outRoot, opts.baselineRunId);
  if (!baseHit) {
    return emitDomainFailure(w, json, 'E_USAGE', `找不到运行记录：${opts.baselineRunId}（输出根目录：${outRoot}）`, 4);
  }
  const curHit = findRunById(outRoot, opts.currentRunId);
  if (!curHit) {
    return emitDomainFailure(w, json, 'E_USAGE', `找不到运行记录：${opts.currentRunId}（输出根目录：${outRoot}）`, 4);
  }
  const baseRec = baseHit.record;
  const curRec = curHit.record;
  const thresholds = loadCompareThresholds(ctx.dataDir).thresholds;
  const snapshot = compareRuns(curRec, baseRec, { thresholds });
  if (json) {
    w.writeOut(JSON.stringify(snapshot) + '\n');
    return 0;
  }
  w.writeOut(redactText(renderCompareMarkdown(curRec, baseRec, snapshot)));
  return 0;
}

/**
 * export <runId> [--which compare|metrics] [--out DIR] [--json]（默认 --which compare）
 * - compare：rec.compare 非空才导；正文 = redactText(renderCompareMarkdown(rec, 基线记录, 快照)) → compare.md；
 *   无快照 → COMPARE_UNAVAILABLE / 4（不落任何文件）。
 * - metrics：正文 = redactText(buildMetricsCsv(rec, 快照|null)) → metrics.csv（无快照允许，基线/Δ% 列留空）。
 * - summary（M4-C）：正文 = redactText(renderSummaryMarkdown(rec)) → summary.md（无 compare 快照也能导）。
 * - json（M4-C）：不落新文件、不改 run.json；非 --json 打印 run.json 原文（磁盘文本），--json 输出单行 run.json 记录
 *   （含 compare 快照）；--out 被忽略。
 * 落盘目录：--out DIR（不存在则创建）或该 run 目录；覆盖写幂等。
 * 回填（M4-C，与 IPC perf:export 对齐）：落盘目标就是该 run 目录（未给 --out）时 updateRunJson 回填 artifacts 对应字段
 *   （compare→compareMd、metrics→metricsCsv、summary→summary），其余 artifacts 保留；--out 指向别处不回填。
 * 定位 runId：先在默认输出根（settings.jmeterOutDir > <DATA_DIR>/perf-runs），找不到且给了 --out 时再到 --out 下找。
 * --json 成功：stdout 单行 { ok:true, path, which }（--which json 时改为单行 run.json 记录）。
 */
async function cmdExport(opts, ctx, w) {
  const json = !!opts.json;
  const whichRaw = String(opts.which || '').trim();
  const which = (whichRaw === 'metrics' || whichRaw === 'summary' || whichRaw === 'json') ? whichRaw : 'compare';
  const explicitOut = String(opts.out || '').trim();
  const primaryRoot = defaultOutRoot(ctx);
  let hit = findRunById(primaryRoot, opts.runId);
  if (!hit && explicitOut) hit = findRunById(explicitOut, opts.runId);
  if (!hit) {
    return emitDomainFailure(w, json, 'E_USAGE', `找不到运行记录：${opts.runId}（输出根目录：${primaryRoot}）`, 4);
  }
  const rec = hit.record;
  const runDir = hit.runDir;

  // --which json：不落新文件（--out 亦忽略）、不改 run.json；打印 run.json 内容（--json 时单行记录）
  if (which === 'json') {
    let rawText = '';
    try {
      rawText = fs.readFileSync(path.join(runDir, 'run.json'), 'utf8');
    } catch (e) {
      return emitDomainFailure(w, json, 'E_USAGE', `读取运行记录失败：${String((e && /** @type {any} */ (e).message) || e)}`, 4);
    }
    if (json) {
      let compact = '';
      try { compact = JSON.stringify(JSON.parse(rawText)); } catch { compact = JSON.stringify(rec); }
      w.writeOut(compact + '\n');
    } else {
      w.writeOut(rawText + (rawText.endsWith('\n') ? '' : '\n'));
    }
    return 0;
  }

  const snap = rec.compare && typeof rec.compare === 'object' && !Array.isArray(rec.compare) ? /** @type {any} */ (rec.compare) : null;
  let text = '';
  let fileName = '';
  let artKey = '';
  if (which === 'compare') {
    if (!snap) {
      return emitDomainFailure(
        w, json, 'COMPARE_UNAVAILABLE',
        '没有可用的对比快照（COMPARE_UNAVAILABLE）：该次运行没有基线或未计算对比；先跑一次可比运行或设为基线', 4,
      );
    }
    let baselineRec = null;
    try {
      const bid = String(snap.baselineRunId || '');
      if (bid) {
        const b = findRunById(primaryRoot, bid) || (explicitOut ? findRunById(explicitOut, bid) : null);
        baselineRec = b ? b.record : null;
      }
    } catch { baselineRec = null; }
    try {
      text = redactText(renderCompareMarkdown(rec, baselineRec, snap));
    } catch (e) {
      return emitDomainFailure(w, json, 'E_USAGE', `生成对比报告失败：${String((e && /** @type {any} */ (e).message) || e)}`, 4);
    }
    fileName = 'compare.md';
    artKey = 'compareMd';
  } else if (which === 'metrics') {
    try {
      text = redactText(buildMetricsCsv(rec, snap));
    } catch (e) {
      return emitDomainFailure(w, json, 'E_USAGE', `生成指标表失败：${String((e && /** @type {any} */ (e).message) || e)}`, 4);
    }
    fileName = 'metrics.csv';
    artKey = 'metricsCsv';
  } else {
    try {
      text = redactText(renderSummaryMarkdown(rec));
    } catch (e) {
      return emitDomainFailure(w, json, 'E_USAGE', `生成运行摘要失败：${String((e && /** @type {any} */ (e).message) || e)}`, 4);
    }
    fileName = 'summary.md';
    artKey = 'summary';
  }
  const destDir = explicitOut || runDir;
  const target = path.join(destDir, fileName);
  try {
    if (explicitOut) fs.mkdirSync(destDir, { recursive: true });
    fs.writeFileSync(target, text, 'utf8');
  } catch (e) {
    return emitDomainFailure(w, json, 'E_PERSIST', `写入导出文件失败：${String((e && /** @type {any} */ (e).message) || e)}`, 8);
  }
  // M4-C 回填：只有落盘目标就是该 run 目录（未给 --out）时回填 run.json.artifacts 对应字段；--out 指向别处不回填
  if (!explicitOut) {
    try {
      const curArt = rec.artifacts && typeof rec.artifacts === 'object' && !Array.isArray(rec.artifacts) ? rec.artifacts : {};
      /** @type {Record<string, any>} */
      const nextArt = { ...curArt };
      nextArt[artKey] = target;
      const updated = updateRunJson(runDir, { artifacts: nextArt });
      if (!updated) {
        return emitDomainFailure(w, json, 'E_PERSIST', '导出文件已写入，但回填 run.json 失败（运行记录已不存在）', 8);
      }
    } catch (e) {
      return emitDomainFailure(w, json, 'E_PERSIST', `导出文件已写入，但回填 run.json 失败：${String((e && /** @type {any} */ (e).message) || e)}`, 8);
    }
  }
  if (json) {
    w.writeOut(JSON.stringify({ ok: true, path: target, which }) + '\n');
    return 0;
  }
  w.writeOut(`已导出 ${which}：${target}（${Buffer.byteLength(text, 'utf8')} 字节）\n`);
  return 0;
}

/**
 * CLI 主入口（返回退出码，不直接 process.exit；便于测试注入 io）。
 * @param {string[]} argv
 * @param {{ env?: any, stdout?: any, stderr?: any, signals?: any }} [io]
 * @returns {Promise<number>}
 */
async function main(argv, io) {
  const a = Array.isArray(argv) ? argv.map((x) => String(x)) : [];
  const i = io && typeof io === 'object' ? io : {};
  const env = i.env || process.env;
  const jsonHint = a.includes('--json');
  const writeOut = (s) => { try { (i.stdout || process.stdout).write(String(s)); } catch { /* ignore */ } };
  const writeErr = (s) => { try { (i.stderr || process.stderr).write(String(s)); } catch { /* ignore */ } };

  const emitUsageError = (message) => {
    if (jsonHint) writeOut(JSON.stringify({ ok: false, error: { code: 'E_USAGE', message, exitCode: 2 } }) + '\n');
    writeErr(`用法错误：${message}\n${USAGE}`);
    return 2;
  };

  if (a.length === 0 || a[0] === '--help' || a[0] === '-h') {
    writeOut(USAGE);
    return 0;
  }
  if (a.includes('--help') || a.includes('-h')) {
    writeOut(USAGE);
    return 0;
  }
  const cmd = a[0];
  if (cmd === 'runs') {
    const sub = a[1];
    if (sub !== 'list') {
      const msg = sub && !sub.startsWith('-') ? `未知子命令：runs ${sub}` : 'runs 缺少子命令（runs list --script <a.jmx> …）';
      return emitUsageError(msg);
    }
    const parsedRuns = parseRunsListArgs(a.slice(2));
    if (parsedRuns.error) return emitUsageError(parsedRuns.error);
    if (parsedRuns.opts && parsedRuns.opts.help) {
      writeOut(USAGE);
      return 0;
    }
    const ctxRuns = buildContext(env, parsedRuns.opts);
    return cmdRunsList(parsedRuns.opts, ctxRuns, { writeOut, writeErr });
  }
  if (cmd === 'compare' || cmd === 'export') {
    const restMixed = a.slice(1);
    const parsedMixed = cmd === 'compare' ? parseCompareArgs(restMixed) : parseExportArgs(restMixed);
    if (parsedMixed.error) return emitUsageError(parsedMixed.error);
    if (parsedMixed.opts && parsedMixed.opts.help) {
      writeOut(USAGE);
      return 0;
    }
    const ctxMixed = buildContext(env, parsedMixed.opts);
    if (cmd === 'compare') return cmdCompare(parsedMixed.opts, ctxMixed, { writeOut, writeErr });
    return cmdExport(parsedMixed.opts, ctxMixed, { writeOut, writeErr });
  }
  if (cmd !== 'detect' && cmd !== 'run') {
    const msg = `未知子命令：${cmd}`;
    if (jsonHint) writeOut(JSON.stringify({ ok: false, error: { code: 'E_USAGE', message: msg, exitCode: 2 } }) + '\n');
    writeErr(`用法错误：${msg}\n${USAGE}`);
    return 2;
  }
  const rest = a.slice(1);
  const parsed = cmd === 'detect' ? parseDetectArgs(rest) : parseRunArgs(rest);
  if (parsed.error) return emitUsageError(parsed.error);
  if (parsed.opts && parsed.opts.help) {
    writeOut(USAGE);
    return 0;
  }
  const ctx = buildContext(env, parsed.opts);
  if (cmd === 'detect') return cmdDetect(parsed.opts, ctx, { writeOut, writeErr });
  return cmdRun(parsed.opts, ctx, { writeOut, writeErr, signals: i.signals || process });
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      try { process.stderr.write(`[perf-cli] 未预期错误：${String((e && e.stack) || e)}\n`); } catch { /* ignore */ }
      process.exitCode = 8;
    },
  );
}

module.exports = {
  main,
  splitExtraArgs,
  parseDetectArgs,
  parseRunArgs,
  parseRunsListArgs,
  parseCompareArgs,
  parseExportArgs,
  renderRunsList,
  USAGE,
};
