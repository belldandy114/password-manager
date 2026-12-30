'use strict';

/**
 * JMeter 压力测试的 IPC 适配器（M1，契约 §1.9 / §3.1）。
 *
 * 这里只做「参数搬运 + 返回形状适配 + 事件转发」：
 *  - 环境探测  → perf-env（detectJmeter / detectJava）
 *  - 运行生命周期 → perf-runner（createPerfRunner / inspectScript）
 *  - 运行目录/run.json → perf-store（由 perf-runner 调用；新布局 <outDir>/<scriptKey>/<seq>/…）
 * 业务规则（校验、序号、解析、脱敏、落盘）一律不在本文件里重写。
 *
 * 兼容红线（PerfTest.tsx 零改动即可工作）：
 *  - 既有 channel 名、{ success, data?, error? } 外壳、既有字段名/类型/含义不变，只新增可选字段；
 *  - jmeter:detect 的 data.candidates 仍是 string[]（对象版候选放 data.jmeter.candidates[]）；
 *  - jmeter:run 成功仍返回 { runId, jtlPath, reportDir, args }，新增可选 seq/runDir/runJsonPath/trial；
 *  - jmeter:done 仍发 { runId, code, ok, stats, statsFrom, jtlPath, reportDir, logPath }，新增可选 seq/runDir/runJsonPath/status/saved，
 *    M2 起再增可选 compare（快照）/ metricsSource；
 *  - jmeter:status 空闲 data:null，运行中 data.{runId,jtlPath,reportDir} + 可选 seq/runDir/startedAt/trial；
 *  - jmeter:history M2 起：先 migrateLegacyHistory（幂等）→ 从各 scriptKey 的 run.json 派生 JmeterHistoryRecord[]（toHistoryRecord，
 *    startedAt 倒序，附可选 seq）；旧文件已在 .bak；onDone 不再写旧 jmeter-history.json；
 *  - jmeter:history-clear M2 起只清 legacy 文件（若还在），恒 {success:true}，不删任何 run 记录；
 *  - jmeter:analyze-jtl 行为与返回字段不变（M3-C 起内部走 perf-stream.aggregateJtlFile 流式聚合）。
 *
 * M2-D 新增通道（契约 §3.2，失败外壳 { success:false, error, code? }，code ∈ E_USAGE / COMPARE_UNAVAILABLE / E_PERSIST）：
 *  - perf:runs         { jmxPath, outDir } → { scriptKey, runs（seq 降序）, lockedBaselineRunId/Seq/LockedAt（G-UI-01） }
 *  - perf:baseline-set { jmxPath, outDir, runId|null } → { lockedBaselineRunId, lockedBaselineSeq }
 *  - perf:export       { jmxPath, outDir, seq, what:'compare'|'metrics' } → { path, bytes }
 *
 * M3-C（契约 §3.3 / §6.3；唯一受控破坏 = jmeter:output 由逐行改为批次信封，消费方 PerfTest.tsx 同批适配）：
 *  - jmeter:output  : { runId, seq（本次运行序号）, lines:[{stream,line}], omitted }；createLogBatcher（150ms 窗口 / ≤200 行/批，
 *                     全局限速 ≤1 批/150ms ≈ 6.67 批/秒）；onDone 之前先同步 flush 剩余行，再发 jmeter:done；
 *  - jmeter:progress: { runId, phase:'parse', lines, bytes }（来自 hooks.onProgress；jtl 流式解析期间，perf-stream 100ms 节流 + 收尾一次）；
 *  - jmeter:done    : 新增可选 omitted（{reason:'bytes'|'rows'|'unparsable'} | null，来自 metrics.omitted；M3-D 用它提示改用 HTML 报告）；
 *  - jmeter:analyze-jtl: 内部改 aggregateJtlFile（流式，不整读文件）；data 字段与 M1 完全一致；超限文案见该 handler 注释。
 *
 * M4-D（契约 §3.1 / §3.2 / §3.3 / §3.5；全部为可选新增，旧字段一个不动）：
 *  - jmeter:run     : 透传 saveResult / saveLog / trial 给 perf-runner（缺省按 settings / true）；data 已有的 trial:true 仅试跑时带；
 *  - jmeter:done    : 新增可选 trial:true（仅试跑）、firstFailure（{label,code}|null，无失败为 null）、skippedSave:true（非试跑且关闭保存开关）；
 *  - jmeter:defaults: saveResult / saveLog（读 settings.jmeterSaveResult/jmeterSaveLog，缺省 true）；jmeter:remember 接受 saveResult/saveLog；
 *  - perf:export    : what 扩为 compare | metrics | summary | json（summary → summary.md 并回填 artifacts.summary；
 *                     json → 不落新文件、data = { path: run.json, json: run.json 内容 }；compare / metrics 行为不变）；
 *  - perf:preflight : 直接调 perf-runner.preflight（入参同 JmeterRunOptions；缺 jmxPath/outDir → success:false / E_USAGE）；
 *  - perf:run-delete: 入参底线（outDir 绝对、scriptKey 正则、seq ≥1 整数、目标在 outDir/scriptKey 下）→ perf-store.deleteRun；
 *                     不存在 → success:true, deleted:false；成功后写审计 [perf] 删除运行记录 seq=… dir=… by=user；
 *  - perf:prune     : 同上入参底线 → perf-store.pruneRuns（keep clamp 1..1000 缺省 20、days 可选 ≥1、dryRun 默认 false）；
 *                     dryRun 不写审计；非 dryRun 且确有删除时写审计 [perf] prune …；重复调用删 0（幂等）；
 *  - 审计写 app-log：app-log.installFileLogging 已劫持 console.log 落 <DATA_DIR>/logs/app.log，这里只 console.log('[perf] …')，
 *    不直接 fs 写 app.log、不新建日志文件；未安装时该行只进 stdout。审计失败吞掉，不影响业务结果。
 */

const fs = require('fs');
const path = require('path');
const { ipcMain, dialog, shell, app } = require('electron');
const {
  validateJmxPath,
  validateOutDir,
  validateJmeterPath,
  validateJavaHome,
  buildJmeterArgs,
  stamp,
  pickJmeterLogPath,
  canWriteDir,
} = require('./jmeter-args');
const { detectJava, detectJmeter } = require('./perf-env');
const { createPerfRunner, inspectScript, preflight } = require('./perf-runner');
const {
  createLogBatcher,
  aggregateJtlFile,
  MAX_JTL_BYTES,
  MAX_JTL_ROWS,
} = require('./perf-stream');
const { historyFile, saveHistory } = require('./jmeter-history');
const {
  scriptKeyOf,
  scriptRootOf,
  runLayout,
  readIndex,
  readRunJson,
  listRunRecords,
  updateRunJson,
  lockBaseline,
  reconcileRunning,
  toHistoryRecord,
  migrateLegacyHistory,
  deleteRun,
  pruneRuns,
} = require('./perf-store');
const { renderCompareMarkdown, renderSummaryMarkdown, buildMetricsCsv } = require('./perf-compare');
const { redactText } = require('./perf-redact');

const IS_WIN = process.platform === 'win32';
// MAX_JTL_BYTES(256MB) / MAX_JTL_ROWS(2000000) 单一定义在 perf-stream（契约 §1.5），这里直接复用，不再本地另立常量

/** JavaProbe → 旧 data.java 形状（保留旧字段，新增 javaMajor 与候选上的 version） */
function toLegacyJava(jp) {
  const j = jp && typeof jp === 'object' ? jp : {};
  return {
    ok: !!j.ok,
    home: String(j.home || ''),
    exe: String(j.exe || ''),
    version: String(j.version || ''),
    source: String(j.source || ''),
    envHome: String(j.envHome || ''),
    envHomeOk: !!j.envHomeOk,
    candidates: Array.isArray(j.candidates) ? j.candidates : [],
    javaMajor: Number(j.javaMajor) || 0,
  };
}

/* ---------------- M2-D：perf:* 通道的纯辅助（入参底线校验 / 历史派生 / 迁移缓存） ---------------- */

/** 脚本目录名（scriptKey）形态：<safeBase>-<8位hex>，与 perf-store.scriptKeyOf 产物一致 */
const SCRIPT_KEY_DIR_RE = /^[^\\/:*?"<>|]+-[0-9a-f]{8}$/;

/**
 * 旧 jmeter-history.json 迁移只跑一次：模块级 Promise 缓存（契约 §3.5）。
 * 键含 dataDir 与「设置里的输出根」——设置变了允许再试一次（函数本身幂等：报告+.bak 都在时 no-op）。
 */
const legacyMigrateCache = new Map();

function ensureLegacyHistoryMigrated(dataDir, settingsOutDir) {
  const key = `${String(dataDir || '')}\u0000${String(settingsOutDir || '')}`;
  if (!legacyMigrateCache.has(key)) {
    legacyMigrateCache.set(key, Promise.resolve().then(() => {
      try {
        return migrateLegacyHistory({ dataDir, settingsOutDir });
      } catch {
        return null;
      }
    }));
  }
  return legacyMigrateCache.get(key);
}

/**
 * 从 <outRoot>/<scriptKey>/<seq>/run.json 派生旧 JmeterHistoryRecord[]（toHistoryRecord，附可选 seq）。
 * 只读 run.json（不读 jtl）；按 startedAt 倒序（同刻按 seq 倒序）；目录不存在/无记录 → []。
 */
function deriveHistoryRecords(outRoot) {
  const root = String(outRoot || '').trim();
  if (!root) return [];
  let stat = null;
  try { stat = fs.statSync(root); } catch { return []; }
  if (!stat || !stat.isDirectory()) return [];
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const rows = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (!SCRIPT_KEY_DIR_RE.test(e.name)) continue;
    let recs = [];
    try { recs = listRunRecords(root, e.name); } catch { recs = []; }
    for (const rec of recs) {
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
      const h = toHistoryRecord(rec);
      rows.push({ ...h, seq: rec.seq });
    }
  }
  rows.sort((a, b) => {
    const A = String(a.at || '');
    const B = String(b.at || '');
    if (A !== B) return A < B ? 1 : -1;
    return (Number(b.seq) || 0) - (Number(a.seq) || 0);
  });
  return rows;
}

/**
 * perf:* 新通道的公共入参校验（契约 §3.2 / §3.5 底线）：
 *  - jmxPath：非空、.jmx 结尾的字符串；outDir：非空绝对路径；都不许含 NUL；
 *  - scriptKey 只由 scriptKeyOf(jmxPath) 派生（safeBase 已把路径分隔符等非法字符换成 _），渲染层无法借 jmxPath 做目录穿越；
 *  - 本函数只做校验，不碰盘。
 * @param {any} payload
 * @returns {{ ok: boolean, code: string, error: string, jmxPath: string, outRoot: string, scriptKey: string }}
 */
function parsePerfTarget(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const jmxPath = typeof p.jmxPath === 'string' ? p.jmxPath.trim() : '';
  const outRoot = typeof p.outDir === 'string' ? p.outDir.trim() : '';
  /** @param {string} code @param {string} error */
  const fail = (code, error) => ({ ok: false, code, error, jmxPath: '', outRoot: '', scriptKey: '' });
  if (!jmxPath || !outRoot) return fail('E_USAGE', '缺少脚本或输出目录');
  if (jmxPath.includes('\u0000') || outRoot.includes('\u0000')) return fail('E_USAGE', '路径非法');
  if (!/\.jmx$/i.test(jmxPath)) return fail('E_USAGE', '脚本路径必须是 .jmx 文件');
  if (!path.isAbsolute(outRoot)) return fail('E_USAGE', '输出目录必须是绝对路径');
  return { ok: true, code: '', error: '', jmxPath, outRoot, scriptKey: scriptKeyOf(jmxPath) };
}

/**
 * child 是否严格位于 parent 之下（路径已 resolve；parent 为盘符根等带尾分隔符时也成立）。
 * @param {string} parent
 * @param {string} child
 */
function isUnder(parent, child) {
  const base = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child !== parent && child.startsWith(base);
}

/**
 * perf:run-delete / perf:prune 的公共入参底线（契约 §3.2 / §3.5）：
 *  - outDir 非空绝对路径（不许含 NUL）；scriptKey 匹配 scriptKeyOf 产物 ^[^\\/:*?"<>|]+-[0-9a-f]{8}$（不含分隔符/..）；
 *  - scriptRoot = path.resolve(outDir, scriptKey) 必须仍以 path.resolve(outDir) + 分隔符 开头（防目录穿越）；
 * 只做校验，不碰盘（是否合法 run.json 由 perf-store 判）。
 * @param {any} payload
 * @returns {{ ok: boolean, code: string, error: string, outRoot: string, scriptKey: string, scriptRoot: string }}
 */
function parseRunKeyTarget(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const outRoot = typeof p.outDir === 'string' ? p.outDir.trim() : '';
  const scriptKey = typeof p.scriptKey === 'string' ? p.scriptKey.trim() : '';
  /** @param {string} error */
  const fail = (error) => ({ ok: false, code: 'E_USAGE', error, outRoot: '', scriptKey: '', scriptRoot: '' });
  if (!outRoot) return fail('缺少输出目录（outDir）');
  if (outRoot.includes('\u0000')) return fail('路径非法');
  if (!path.isAbsolute(outRoot)) return fail('输出目录必须是绝对路径');
  if (!scriptKey || !SCRIPT_KEY_DIR_RE.test(scriptKey)) return fail('scriptKey 非法（须为 scriptKeyOf 产物：<名称>-<8位hex>）');
  const rootAbs = path.resolve(outRoot);
  const scriptRoot = path.resolve(rootAbs, scriptKey);
  if (!isUnder(rootAbs, scriptRoot)) return fail('目标不在输出根目录内');
  return { ok: true, code: '', error: '', outRoot, scriptKey, scriptRoot };
}

/**
 * 审计行写 app-log（契约 §3.2 / §3.5）：main.js 启动时已 installFileLogging（劫持 console.log 落 <DATA_DIR>/logs/app.log），
 * 这里只 console.log('[perf] …')，不直接 fs 写 app.log、不新建日志文件；未安装时只进 stdout。写失败吞掉，不影响业务结果。
 * @param {string} line 完整审计行（含 [perf] 前缀）
 */
function perfAudit(line) {
  try { console.log(String(line)); } catch { /* 日志失败不影响业务 */ }
}

/** CMD 单参数引用（含空白或 cmd 元字符时加双引号，内部双引号翻倍） */
function quoteCmdArg(s) {
  const str = String(s == null ? '' : s);
  return /[\s&|^<>()"]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

/** 拼系统 cmd 命令行：.bat/.cmd 用 call 前缀，避免批处理后关闭 /K 会话 */
function buildCmdRunCommand({ jmeterPath, args = [], isScript = false }) {
  const exe = String(jmeterPath || '').trim();
  if (!exe) throw new Error('缺少 JMeter 路径');
  const parts = (Array.isArray(args) ? args : []).map(quoteCmdArg);
  return `${isScript ? 'call ' : ''}${quoteCmdArg(exe)}${parts.length ? ' ' + parts.join(' ') : ''}`;
}

function registerJmeterIpc({ loadSettings, saveSettings, getWindow, dataDir }) {
  const histDir = dataDir || app.getPath('userData');
  const runner = createPerfRunner({ loadSettings, appVersion: app.getVersion(), dataDir: histDir });
  /** 2026-12-30：环境探测结果缓存（按 settings 里的 JMeter/JDK 路径指纹失效；仅 force 才重扫） */
  let detectCache = { key: '', data: null };

  /**
   * 探测：委托 perf-env.detectJmeter（设置 → PATH → 常见目录）。
   * 设置给了但无效 → 不回退（AC-23）：jmeterPath:''、from:'settings'、data.warning 非空，
   * 同时 data.jmeter 给出对象版完整结果（含 JmeterCandidate[]）。
   * opts.force=true（手动「重新探测」）才绕过缓存重扫；首次进入页面走静默命中。
   */
  ipcMain.handle('jmeter:detect', async (_event, opts = {}) => {
    const s = loadSettings() || {};
    const configured = String(s.jmeterPath || '').trim();
    const javaHome = String(s.javaHome || '').trim();
    const cacheKey = `${configured}\0${javaHome}`;
    const force = !!(opts && opts.force === true);
    if (!force && detectCache.key === cacheKey && detectCache.data) {
      return { success: true, data: { ...detectCache.data } };
    }
    let probe = null;
    try {
      probe = await detectJmeter({ settingsJmeterPath: configured, settingsJavaHome: javaHome });
    } catch (e) {
      probe = null;
    }
    const p = probe && typeof probe === 'object' ? probe : {};
    const jmeter = {
      ok: !!p.ok,
      path: String(p.path || ''),
      version: String(p.version || ''),
      source: String(p.source || ''),
      error: String(p.error || ''),
      candidates: Array.isArray(p.candidates) ? p.candidates : [],
    };
    const java = toLegacyJava(p.java);

    let jmeterPath = '';
    let from = '';
    let warning = '';
    if (configured) {
      // 设置优先；无效时不回退，只提示（AC-23）
      from = 'settings';
      if (jmeter.ok) {
        jmeterPath = jmeter.path || configured;
      } else {
        jmeterPath = '';
        warning = jmeter.error || `设置里的 JMeter 路径无效：${configured}`;
      }
    } else if (jmeter.ok) {
      jmeterPath = jmeter.path;
      from = jmeter.source || '';
    }
    // data.candidates 保持旧语义 string[]（只有 scan 来源会有多个候选；对象版在 data.jmeter.candidates）
    const candidates = from === 'scan'
      ? jmeter.candidates.filter((c) => c && c.source === 'scan').map((c) => String(c.path || '')).filter(Boolean)
      : [];

    const data = { jmeterPath, from, java, candidates, jmeter };
    if (warning) data.warning = warning;
    detectCache = { key: cacheKey, data };
    return { success: true, data: { ...data } };
  });

  /** 选 jmeter.bat（选完顺手存进设置） */
  ipcMain.handle('jmeter:pick-exe', async () => {
    const r = await dialog.showOpenDialog(getWindow(), {
      title: '选择 jmeter.bat（Windows）或 jmeter（macOS/Linux）',
      properties: ['openFile'],
      filters: IS_WIN ? [{ name: 'JMeter 启动脚本', extensions: ['bat', 'cmd'] }] : [],
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { success: false, canceled: true };
    const exe = r.filePaths[0];
    const check = validateJmeterPath(exe);
    if (!check.ok) return { success: false, error: /** @type {any} */ (check).error };
    saveSettings({ ...(loadSettings() || {}), jmeterPath: exe });
    return { success: true, data: { jmeterPath: exe } };
  });

  /** 选 JDK 目录（JAVA_HOME 那种目录，里面有 bin\\java.exe）：探测改用 perf-env.detectJava */
  ipcMain.handle('jmeter:pick-java-home', async () => {
    const r = await dialog.showOpenDialog(getWindow(), {
      title: '选择 JDK 目录（内含 bin\\java.exe）',
      properties: ['openDirectory'],
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { success: false, canceled: true };
    const home = r.filePaths[0];
    const check = validateJavaHome(home);
    if (!check.ok) return { success: false, error: /** @type {any} */ (check).error };
    const probe = await detectJava(home);
    if (!probe.ok) {
      const first = Array.isArray(probe.candidates) ? probe.candidates[0] : null;
      return { success: false, error: `这个目录里的 java 跑不起来：${(first && first.error) || '未知原因'}` };
    }
    saveSettings({ ...(loadSettings() || {}), javaHome: home });
    return { success: true, data: { javaHome: home, version: probe.version || '' } };
  });

  /**
   * 2026-12-30：手动输入 JMeter / Java 路径（环境弹窗里自由填写）。
   * 与 pick-exe / pick-java-home 走同一套校验与保存口径，返回 detect 结果供界面刷新状态圆点。
   */
  ipcMain.handle('jmeter:set-path', async (_e, payload = {}) => {
    const kind = payload.kind === 'java' ? 'java' : 'jmeter';
    const raw = String(payload.path || '').trim();
    if (!raw) return { success: false, error: '路径不能为空' };
    const check = kind === 'java' ? validateJavaHome(raw) : validateJmeterPath(raw);
    if (!check.ok) return { success: false, error: /** @type {any} */ (check).error };
    const s = loadSettings() || {};
    if (kind === 'java') {
      const probe = await detectJava(raw);
      if (!probe.ok) {
        const first = Array.isArray(probe.candidates) ? probe.candidates[0] : null;
        return { success: false, error: `这个目录里的 java 跑不起来：${(first && first.error) || '未知原因'}` };
      }
      s.javaHome = raw;
    } else {
      s.jmeterPath = raw;
    }
    saveSettings(s);
    return { success: true, data: { kind, path: raw } };
  });

  /**
   * 2026-12-30：一键启动 JMeter GUI（不带 -n，单独进程，不接管输出）。
   * 必须先有可用 jmeterPath；只从已保存的设置读取，不接受渲染层任意路径。
   */
  ipcMain.handle('jmeter:open-gui', async () => {
    const s = loadSettings() || {};
    const exe = String(s.jmeterPath || '').trim();
    if (!exe) return { success: false, error: '尚未配置 JMeter 路径，请先在「环境」里选择或填写' };
    const check = validateJmeterPath(exe);
    if (!check.ok) return { success: false, error: /** @type {any} */ (check).error };
    try {
      const { spawn } = require('child_process');
      const child = spawn(exe, [], {
        cwd: path.dirname(exe),
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.on('error', () => { /* 启动失败由用户直接看桌面反馈，不污染主进程 */ });
      child.unref();
      console.log('[perf] 启动 JMeter GUI：' + exe);
      return { success: true, data: { path: exe } };
    } catch (e) {
      return { success: false, error: '启动 JMeter GUI 失败：' + (e && e.message || String(e)) };
    }
  });

  /**
   * 2026-12-30：以系统 CMD 运行脚本。复用 buildJmeterArgs 自动填全参数，
   * 打开独立 cmd 窗口执行（/K 保留窗口方便看输出），不占用应用运行序号与 run.json。
   */
  ipcMain.handle('jmeter:run-cmd', async (_event, opts = {}) => {
    if (process.platform !== 'win32') return { success: false, error: '「系统 CMD 运行」仅支持 Windows' };
    const o = opts && typeof opts === 'object' ? opts : {};
    const s = loadSettings() || {};
    const jmeterPath = String(o.jmeterPath || s.jmeterPath || '').trim();
    const jmxPath = String(o.jmxPath || '').trim();
    const outDir = String(o.outDir || '').trim();
    const mode = o.mode === 'report' ? 'report' : 'log';
    const vJm = validateJmeterPath(jmeterPath);
    if (!vJm.ok) return { success: false, error: String(vJm.error || 'JMeter 路径无效') };
    const vJmx = validateJmxPath(jmxPath);
    if (!vJmx.ok) return { success: false, error: String(vJmx.error || 'JMX 脚本无效') };
    const vOut = validateOutDir(outDir);
    if (!vOut.ok) return { success: false, error: String(vOut.error || '输出目录无效') };

    const st = stamp();
    const absJmx = path.resolve(jmxPath);
    const runDir = path.join(path.resolve(outDir), `cmd-${st}`);
    try {
      fs.mkdirSync(runDir, { recursive: true });
    } catch (e) {
      return { success: false, error: `无法创建 CMD 运行目录：${String((e && e.message) || e)}` };
    }
    const jtlPath = path.join(runDir, 'result.jtl');
    const reportDir = mode === 'report' ? path.join(runDir, 'report') : '';
    const lp = canWriteDir(runDir) ? pickJmeterLogPath(runDir, st) : { ok: false, path: '' };
    let args;
    try {
      args = buildJmeterArgs({
        jmxPath: absJmx,
        jtlPath,
        mode,
        reportDir,
        threads: o.threads || undefined,
        loops: o.loops || undefined,
        extraArgs: Array.isArray(o.extraArgs) ? o.extraArgs : undefined,
        logPath: lp.ok ? lp.path : '',
      });
    } catch (e) {
      return { success: false, error: `拼装 JMeter 参数失败：${String((e && e.message) || e)}` };
    }
    const isScript = /\.(bat|cmd)$/i.test(jmeterPath);
    let cmdLine;
    try {
      cmdLine = buildCmdRunCommand({ jmeterPath, args, isScript });
    } catch (e) {
      return { success: false, error: String((e && e.message) || e) };
    }
    const env = Object.assign({}, process.env);
    const javaHome = String(o.javaHome || s.javaHome || '').trim();
    if (javaHome) {
      const vJava = validateJavaHome(javaHome);
      if (vJava.ok) { env.JAVA_HOME = vJava.home; env.JRE_HOME = vJava.home; }
    }
    try {
      const { spawn } = require('child_process');
      const child = spawn('cmd.exe', ['/K', cmdLine], {
        cwd: path.dirname(absJmx),
        env,
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.on('error', () => { /* 窗口内直接可见 */ });
      child.unref();
      perfAudit(`[perf] 系统 CMD 运行脚本 jmx=${path.basename(absJmx)} dir=${runDir}`);
      return { success: true, data: { command: cmdLine, cwd: path.dirname(absJmx), runDir, jtlPath, reportDir } };
    } catch (e) {
      return { success: false, error: `启动系统 CMD 失败：${String((e && e.message) || e)}` };
    }
  });

  /**
   * 预检脚本是否支持 -J 覆盖线程/循环（inspectScript 已迁入 perf-runner，输出字段不变）。
   * 数据文件检查只有一份实现（perf-runner.inspectScript），原先在本文件里的：
   *   checkDatasets(jmxPath, datasetRefsOf(text))
   *   out.datasetWarning = datasetWarningOf(ds.items)
   * 随 inspectScript 一并迁走，这里不再重复。
   */
  ipcMain.handle('jmeter:inspect-script', async (_e, jmxPath) => {
    const check = validateJmxPath(jmxPath);
    if (!check.ok) return { success: false, error: /** @type {any} */ (check).error };
    return { success: true, data: inspectScript(jmxPath) };
  });

  /** 选 .jmx */
  ipcMain.handle('jmeter:pick-script', async () => {
    const r = await dialog.showOpenDialog(getWindow(), {
      title: '选择 JMeter 脚本',
      properties: ['openFile'],
      filters: [{ name: 'JMeter 脚本', extensions: ['jmx'] }],
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { success: false, canceled: true };
    const jmx = r.filePaths[0];
    const check = validateJmxPath(jmx);
    if (!check.ok) return { success: false, error: /** @type {any} */ (check).error };
    return { success: true, data: { jmxPath: jmx, name: path.basename(jmx) } };
  });

  /** 选输出目录 */
  ipcMain.handle('jmeter:pick-out-dir', async () => {
    const r = await dialog.showOpenDialog(getWindow(), {
      title: '选择结果输出目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { success: false, canceled: true };
    const dir = r.filePaths[0];
    const check = validateOutDir(dir);
    if (!check.ok) return { success: false, error: /** @type {any} */ (check).error };
    return { success: true, data: { outDir: dir } };
  });

  /**
   * 开始运行：委托 perf-runner（新布局 <outDir>/<scriptKey>/<seq>/…）。
   * M3-C（契约 §3.3）：日志不再逐行发 jmeter:output，而是经 perf-stream.createLogBatcher（150ms 窗口 / ≤200 行/批、
   * 全局限速 ≤1 批/150ms ≈ 6.67 批/秒）聚成批次信封 { runId, seq, lines:[{stream,line}], omitted }；
   * onDone 时先同步 flush 剩余行再发 jmeter:done（保证 done 之前日志批次已到）；
   * hooks.onProgress（jtl 流式解析进度，perf-stream 100ms 节流）→ jmeter:progress { runId, phase:'parse', lines, bytes }。
   */
  ipcMain.handle('jmeter:run', async (_event, opts = {}) => {
    const o = opts && typeof opts === 'object' ? opts : {};
    const s = loadSettings() || {};
    const mode = o.mode === 'report' ? 'report' : 'log';
    // M4-D：保存/试跑开关（与 perf-runner 同口径：显式布尔入参优先；saveResult/saveLog 缺省取 settings，再缺省 true；trial 仅 === true）
    const saveResultOpt = typeof o.saveResult === 'boolean' ? o.saveResult : undefined;
    const saveLogOpt = typeof o.saveLog === 'boolean' ? o.saveLog : undefined;
    const trialOpt = o.trial === true;
    const effSaveResult = saveResultOpt === undefined
      ? (s.jmeterSaveResult === undefined ? true : !!s.jmeterSaveResult)
      : saveResultOpt;
    const effSaveLog = saveLogOpt === undefined
      ? (s.jmeterSaveLog === undefined ? true : !!s.jmeterSaveLog)
      : saveLogOpt;

    // 运行前还不知道 runId / seq（由容器生成）：先把行排队；run() 返回 PerfRunStarted 后再建 batcher 并灌入队列
    let runId = '';
    let runSeq = 0;
    let startedReady = false;
    /** @type {Array<{ stream: 'out' | 'err' | 'cmd' | 'warn', line: string }>} */
    const pendingLines = [];
    let pendingDone = null;
    /** @type {ReturnType<typeof createLogBatcher> | null} */
    let batcher = null;
    /** 行来源只认 perf-runner 产出的四种（未知值按 out 处理） @param {any} s @returns {'out' | 'err' | 'cmd' | 'warn'} */
    const normStream = (s) => (s === 'err' ? 'err' : s === 'cmd' ? 'cmd' : s === 'warn' ? 'warn' : 'out');

    const winSend = (channel, payload) => {
      const win = getWindow();
      if (win && !win.isDestroyed()) {
        try { win.webContents.send(channel, payload); } catch { /* 窗口已关 */ }
      }
    };

    /** 批次信封（契约 §3.3）：seq 是本次运行的序号（= jmeter:done.seq），不是批次号 */
    const sendBatch = (batch) => {
      const b = batch && typeof batch === 'object' ? batch : {};
      const lines = (Array.isArray(b.lines) ? b.lines : []).map((l) => ({
        stream: String((l && l.stream) || 'out'),
        line: String(l && l.line != null ? l.line : ''),
      }));
      const omitted = Math.max(0, Math.floor(Number(b.omitted) || 0));
      winSend('jmeter:output', { runId, seq: runSeq, lines, omitted });
    };

    const ensureBatcher = () => {
      if (!batcher) {
        batcher = createLogBatcher({
          emit: (batch) => {
            try { sendBatch(batch); } catch { /* 渲染层异常不影响压测 */ }
          },
        });
      }
      return batcher;
    };

    const handleDone = (done) => {
      const d = done && typeof done === 'object' ? done : {};
      const id = d.runId || runId;
      // M2 起：历史由 run.json 派生（jmeter:history），终版 run.json 已由 runner 落盘，这里不再写旧 jmeter-history.json
      const payload = {
        runId: id,
        code: d.code == null ? null : d.code,
        ok: !!d.ok,
        stats: d.stats == null ? null : d.stats,
        statsFrom: d.statsFrom || '',
        jtlPath: d.jtlPath || '',
        reportDir: d.reportDir || '',
        logPath: d.logPath || '',
        seq: d.seq,
        runDir: d.runDir || '',
        runJsonPath: d.runJsonPath || '',
        status: d.status || '',
        saved: !!d.saved,
        // M2 新增可选：自动比对快照（无基线/比对失败为 null）与指标来源
        compare: d.compare == null ? null : d.compare,
        metricsSource: typeof d.metricsSource === 'string' ? d.metricsSource : '',
        // M3 新增可选：jtl 超闸门（bytes/rows）时为 { reason }，否则 null（来自 metrics.omitted；M3-D 用它提示改用 HTML 报告）
        omitted: d.omitted == null ? null : d.omitted,
        // M4 新增可选（契约 §3.3）：试跑标记（仅 trial 时带 true）、首个失败样本（无失败为 null）、关闭保存导致制品被清
        ...(d.trial === true ? { trial: true } : {}),
        firstFailure: d.firstFailure == null ? null : d.firstFailure,
        ...(d.trial !== true && !(effSaveResult && effSaveLog) ? { skippedSave: true } : {}),
      };
      winSend('jmeter:done', payload);
    };

    /** 结束收尾：先把 batcher 里剩余的行同步 flush 成批次（"jmeter:output" 必先于 "jmeter:done" 到达），再发 done */
    const finishRun = (done) => {
      try {
        if (batcher) { batcher.flush(); batcher.stop(); }
      } catch { /* flush/stop 异常不阻断 done */ }
      handleDone(done);
    };

    const hooks = {
      onLine: (stream, line) => {
        const entry = { stream: normStream(stream), line: String(line) };
        if (!startedReady || !batcher) { pendingLines.push(entry); return; }
        batcher.push(entry);
      },
      onProgress: (p) => {
        // jtl 流式解析进度（只在退出码 0 且 jtl 可解析时由 runner 回调；perf-stream 已做 100ms 节流 + 收尾一次）
        if (!startedReady || !runId) return;
        const pr = p && typeof p === 'object' ? p : {};
        winSend('jmeter:progress', {
          runId,
          phase: 'parse',
          lines: Math.max(0, Math.floor(Number(pr.lines) || 0)),
          bytes: Math.max(0, Math.floor(Number(pr.bytes) || 0)),
        });
      },
      onDone: (done) => {
        if (!startedReady || !batcher) { pendingDone = done; return; }
        finishRun(done);
      },
    };

    let started;
    try {
      started = await runner.run({
        jmxPath: o.jmxPath,
        outDir: o.outDir,
        mode,
        jmeterPath: o.jmeterPath,
        javaHome: o.javaHome,
        threads: o.threads,
        loops: o.loops,
        rampUpSec: o.rampUpSec,
        libRel: o.libRel,
        extraArgs: o.extraArgs,
        saveResult: saveResultOpt,
        saveLog: saveLogOpt,
        trial: trialOpt,
        settings: s,
      }, hooks);
    } catch (e) {
      const code = e && /** @type {any} */ (e).code;
      const msg = code === 'E_BUSY'
        ? '已有一个 JMeter 任务在运行，先停止它'
        : String((e && /** @type {any} */ (e).message) || e);
      return code ? { success: false, error: msg, code: String(code) } : { success: false, error: msg };
    }

    runId = started.runId;
    runSeq = Number(started.seq) || 0;
    const b = ensureBatcher();
    startedReady = true;
    for (const p of pendingLines.splice(0)) b.push(p);
    if (pendingDone) {
      const d = pendingDone;
      pendingDone = null;
      finishRun(d);
    }

    return {
      success: true,
      data: {
        runId: started.runId,
        jtlPath: started.jtlPath,
        reportDir: started.reportDir,
        args: started.args,
        seq: started.seq,
        runDir: started.runDir,
        runJsonPath: started.runJsonPath,
        ...(started.trial ? { trial: true } : {}),
      },
    };
  });

  /** 停止（委托 runner.stop：Windows 杀进程树） */
  ipcMain.handle('jmeter:stop', async () => {
    const r = runner.stop();
    if (!r || !r.ok) return { success: false, error: (r && r.error) || '当前没有正在运行的任务' };
    return { success: true };
  });

  /**
   * 运行历史（M2）：首次调用先迁移旧 jmeter-history.json（幂等，模块级 Promise 缓存）→
   * 从各 scriptKey 的 run.json 派生 JmeterHistoryRecord[]（形状同旧表，附可选 seq，startedAt 倒序）。
   * 设置里没配输出目录 / 目录不存在 → data: []（恒 success:true，旧 PerfTest 表零改动可渲染）。
   */
  ipcMain.handle('jmeter:history', async () => {
    try {
      const s = loadSettings() || {};
      const outRoot = String(s.jmeterOutDir || '').trim();
      await ensureLegacyHistoryMigrated(histDir, outRoot);
      return { success: true, data: deriveHistoryRecords(outRoot) };
    } catch (e) {
      try { console.warn('[jmeter] 读取运行历史失败：' + String((e && /** @type {any} */ (e).message) || e)); } catch { /* ignore */ }
      return { success: true, data: [] };
    }
  });

  /**
   * 清空旧历史文件（若还在）；M2 起只清 legacy，不再删除任何 run 记录
   * （新 UI 的删除/清理走 perf:run-delete / perf:prune，带二次确认与审计）。恒 {success:true}。
   */
  ipcMain.handle('jmeter:history-clear', async () => {
    try {
      if (fs.existsSync(historyFile(histDir))) saveHistory(histDir, []);
    } catch { /* 恒 success */ }
    return { success: true };
  });

  /** 是否正在运行（页面切回来时恢复状态）：空闲 data:null，运行中 {runId,jtlPath,reportDir,…} */
  ipcMain.handle('jmeter:status', async () => {
    const st = runner.status();
    if (!st) return { success: true, data: null };
    return {
      success: true,
      data: {
        runId: st.runId,
        jtlPath: st.jtlPath,
        reportDir: st.reportDir,
        seq: st.seq,
        runDir: st.runDir,
        startedAt: st.startedAt,
        ...(st.trial ? { trial: true } : {}),
      },
    };
  });

  /* ---------------- M2-D：运行记录 / 基线锁定 / 导出（契约 §3.2，全部挂在 registerJmeterIpc 内） ---------------- */

  /**
   * 某脚本的运行记录：先对账（死 pid 的 running → interrupted）→ listRunRecords → seq 降序。
   * 只读 run.json（不读 jtl）；目录不存在 → runs: [] 仍 success:true。
   * data.lockedBaseline* 读自 <scriptKey>/index.json（G-UI-01：当前锁定基线，未锁为 null）。
   */
  ipcMain.handle('perf:runs', async (_event, payload = {}) => {
    const t = parsePerfTarget(payload);
    if (!t.ok) return { success: false, error: t.error, code: t.code };
    try {
      try {
        reconcileRunning(t.outRoot, t.scriptKey);
      } catch (e) {
        // 对账写盘失败（只读目录等）不阻断只读列表；记录留待下次
        try { console.warn('[perf] 对账失败：' + String((e && /** @type {any} */ (e).message) || e)); } catch { /* ignore */ }
      }
      const runs = listRunRecords(t.outRoot, t.scriptKey)
        .slice()
        .sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0));
      const idx = readIndex(scriptRootOf(t.outRoot, t.scriptKey));
      // 未锁定（lockedBaselineRunId 为空）时 Seq/LockedAt 一律给 null：
      // perf-store.readIndex 把盘上的 lockedBaselineSeq:null 读成 0（Number(null)===0），这里按 runId 归一，保证 G-UI-01 的「未锁=null」语义
      const locked = idx.lockedBaselineRunId ? idx : null;
      return {
        success: true,
        data: {
          scriptKey: t.scriptKey,
          runs,
          lockedBaselineRunId: locked ? locked.lockedBaselineRunId : null,
          lockedBaselineSeq: locked ? locked.lockedBaselineSeq : null,
          lockedBaselineLockedAt: locked ? locked.lockedBaselineLockedAt : null,
        },
      };
    } catch (e) {
      return { success: false, error: `读取运行记录失败：${String((e && /** @type {any} */ (e).message) || e)}`, code: 'E_USAGE' };
    }
  });

  /**
   * 设定 / 解除锁定基线：只写 <scriptKey>/index.json（perf-store.lockBaseline 合并写），不改任何 run.json。
   * runId=null 解除；runId 不在该脚本记录里 → success:false（E_USAGE）。同入参重复调用结果相同（幂等）。
   */
  ipcMain.handle('perf:baseline-set', async (_event, payload = {}) => {
    const t = parsePerfTarget(payload);
    if (!t.ok) return { success: false, error: t.error, code: t.code };
    const p = payload && typeof payload === 'object' ? payload : {};
    const raw = p.runId;
    const scriptRoot = scriptRootOf(t.outRoot, t.scriptKey);
    if (raw === null) {
      try {
        const doc = lockBaseline(scriptRoot, null);
        return { success: true, data: { lockedBaselineRunId: doc.lockedBaselineRunId, lockedBaselineSeq: doc.lockedBaselineSeq } };
      } catch (e) {
        // 脚本目录 / index.json 本来就不存在 = 本来就没锁（幂等解除）；其它写盘错误如实报 E_PERSIST
        if (e && /** @type {any} */ (e).code === 'ENOENT') {
          return { success: true, data: { lockedBaselineRunId: null, lockedBaselineSeq: null } };
        }
        return { success: false, error: `写入基线锁定失败：${String((e && /** @type {any} */ (e).message) || e)}`, code: 'E_PERSIST' };
      }
    }
    if (typeof raw !== 'string' || !raw.trim()) {
      return { success: false, error: '缺少 runId（解除锁定请传 null）', code: 'E_USAGE' };
    }
    const runId = raw.trim();
    let target = null;
    try {
      target = listRunRecords(t.outRoot, t.scriptKey).find((r) => r && r.runId === runId) || null;
    } catch { target = null; }
    if (!target) return { success: false, error: `运行记录不存在：${runId}`, code: 'E_USAGE' };
    try {
      const seq = Number.isInteger(Number(target.seq)) && Number(target.seq) >= 0 ? Number(target.seq) : null;
      const doc = lockBaseline(scriptRoot, runId, seq);
      return { success: true, data: { lockedBaselineRunId: doc.lockedBaselineRunId, lockedBaselineSeq: doc.lockedBaselineSeq } };
    } catch (e) {
      return { success: false, error: `写入基线锁定失败：${String((e && /** @type {any} */ (e).message) || e)}`, code: 'E_PERSIST' };
    }
  });

  /**
   * 导出到该 run 目录（覆盖写，幂等）：what='compare' → compare.md（renderCompareMarkdown）；
   * what='metrics' → metrics.csv（buildMetricsCsv，无快照也允许，基线列留空）；
   * what='summary'（M4-D）→ summary.md（renderSummaryMarkdown，无快照也允许）；
   * what='json'（M4-D）→ 不落新文件、不改 run.json，data = { path: run.json, json: run.json 内容（含 compare 快照） }。
   * 落盘前 redactText；写成功后只回填 artifacts.compareMd / metricsCsv / summary（其余 artifacts 原样保留）。
   * 失败：run 不存在 / seq・what 非法 → E_USAGE；compare 无快照 → COMPARE_UNAVAILABLE；写盘失败 → E_PERSIST。
   */
  ipcMain.handle('perf:export', async (_event, payload = {}) => {
    const t = parsePerfTarget(payload);
    if (!t.ok) return { success: false, error: t.error, code: t.code };
    const p = payload && typeof payload === 'object' ? payload : {};
    const what = typeof p.what === 'string' ? p.what : '';
    if (what !== 'compare' && what !== 'metrics' && what !== 'summary' && what !== 'json') {
      return { success: false, error: `不支持的导出类型：${what || '(空)'}（支持 compare / metrics / summary / json）`, code: 'E_USAGE' };
    }
    const seqNum = Number(p.seq);
    if (!Number.isInteger(seqNum) || seqNum < 1) {
      return { success: false, error: '缺少或非法的序号（seq 须为 ≥1 的整数）', code: 'E_USAGE' };
    }
    const layout = runLayout(t.outRoot, t.scriptKey, seqNum);
    let rec = null;
    try { rec = readRunJson(layout.dir); } catch { rec = null; }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      return { success: false, error: `运行记录不存在：第 ${seqNum} 次`, code: 'E_USAGE' };
    }
    const schema = Number(rec.schema);
    if (Number.isFinite(schema) && schema > 1) {
      return { success: false, error: `运行记录版本过高（schema=${String(rec.schema)}），无法导出`, code: 'E_USAGE' };
    }
    // M4-D：what='json' 不落新文件、不回填；path = run.json，json = 盘上 run.json 内容（含 compare 快照，供界面复制/下载）
    if (what === 'json') {
      return { success: true, data: { path: layout.runJson, json: rec } };
    }
    /** @type {any} */
    const snap = rec.compare && typeof rec.compare === 'object' && !Array.isArray(rec.compare) ? rec.compare : null;
    let target = '';
    let text = '';
    let artKey = '';
    if (what === 'compare') {
      if (!snap) {
        return { success: false, error: '没有可用的对比快照（COMPARE_UNAVAILABLE）：该次运行没有基线或未计算对比，请先跑一次可比运行或设为基线', code: 'COMPARE_UNAVAILABLE' };
      }
      let baseline = null;
      try {
        const rid = String(snap.baselineRunId || '');
        if (rid) baseline = listRunRecords(t.outRoot, t.scriptKey).find((r) => r && r.runId === rid) || null;
      } catch { baseline = null; }
      try {
        text = redactText(renderCompareMarkdown(rec, baseline, snap));
      } catch (e) {
        return { success: false, error: `生成对比报告失败：${String((e && /** @type {any} */ (e).message) || e)}`, code: 'E_USAGE' };
      }
      target = path.join(layout.dir, 'compare.md');
      artKey = 'compareMd';
    } else if (what === 'summary') {
      try {
        text = redactText(renderSummaryMarkdown(rec));
      } catch (e) {
        return { success: false, error: `生成运行摘要失败：${String((e && /** @type {any} */ (e).message) || e)}`, code: 'E_USAGE' };
      }
      target = path.join(layout.dir, 'summary.md');
      artKey = 'summary';
    } else {
      try {
        text = redactText(buildMetricsCsv(rec, snap));
      } catch (e) {
        return { success: false, error: `生成指标表失败：${String((e && /** @type {any} */ (e).message) || e)}`, code: 'E_USAGE' };
      }
      target = path.join(layout.dir, 'metrics.csv');
      artKey = 'metricsCsv';
    }
    const bytes = Buffer.byteLength(text, 'utf8');
    try {
      fs.writeFileSync(target, text, 'utf8');
    } catch (e) {
      return { success: false, error: `写入导出文件失败：${String((e && /** @type {any} */ (e).message) || e)}`, code: 'E_PERSIST' };
    }
    try {
      const curArt = rec.artifacts && typeof rec.artifacts === 'object' && !Array.isArray(rec.artifacts) ? rec.artifacts : {};
      /** @type {Record<string, any>} */
      const nextArt = { ...curArt };
      nextArt[artKey] = target;
      const updated = updateRunJson(layout.dir, { artifacts: nextArt });
      if (!updated) {
        return { success: false, error: '导出文件已写入，但回填 run.json 失败（运行记录已不存在）', code: 'E_PERSIST' };
      }
    } catch (e) {
      return { success: false, error: `导出文件已写入，但回填 run.json 失败：${String((e && /** @type {any} */ (e).message) || e)}`, code: 'E_PERSIST' };
    }
    return { success: true, data: { path: target, bytes } };
  });

  /**
   * 预检（M4-D，契约 §3.2 / §1.6；只读、幂等）：入参同 JmeterRunOptions（jmxPath/outDir 必填；jmeterPath/javaHome 可缺省→读设置）。
   * 直接委托 perf-runner.preflight（探测/校验规则只在 runner 一处）；data = { ok, items:[{level,code,message,fix?}] }。
   * ok:false 仍是 success:true（预检跑完了，items 一次列全全部 error/warn/ok 项）；只有入参缺 jmxPath/outDir → success:false / E_USAGE。
   */
  ipcMain.handle('perf:preflight', async (_event, payload = {}) => {
    const o = payload && typeof payload === 'object' ? payload : {};
    const jmxPath = typeof o.jmxPath === 'string' ? o.jmxPath.trim() : '';
    const outDir = typeof o.outDir === 'string' ? o.outDir.trim() : '';
    if (!jmxPath || !outDir) {
      return { success: false, error: '缺少脚本或输出目录（jmxPath / outDir）', code: 'E_USAGE' };
    }
    const s = loadSettings() || {};
    try {
      const res = await preflight({
        jmxPath,
        outDir,
        mode: o.mode === 'report' ? 'report' : 'log',
        jmeterPath: typeof o.jmeterPath === 'string' ? o.jmeterPath : '',
        javaHome: typeof o.javaHome === 'string' ? o.javaHome : '',
        threads: o.threads,
        loops: o.loops,
        rampUpSec: o.rampUpSec,
        libRel: typeof o.libRel === 'string' ? o.libRel : '',
        extraArgs: o.extraArgs,
        saveResult: typeof o.saveResult === 'boolean' ? o.saveResult : undefined,
        saveLog: typeof o.saveLog === 'boolean' ? o.saveLog : undefined,
        trial: o.trial === true,
        settings: s,
      });
      return { success: true, data: res };
    } catch (e) {
      return { success: false, error: `预检失败：${String((e && /** @type {any} */ (e).message) || e)}` };
    }
  });

  /**
   * 删除整次运行（M4-D，契约 §3.2 / §3.5；幂等）：入参 { outDir, scriptKey, seq }。
   * 路径底线：outDir 绝对路径、scriptKey 匹配 scriptKeyOf 产物、seq 为 ≥1 整数、目标必须在 outDir/scriptKey 下；
   * 合法 run.json（schema===1）由 perf-store.deleteRun 校验（不合法 → E_USAGE 且不删）。
   * 不存在 → success:true, data:{ deleted:false, artifactsRemoved:[] }；成功删除才写审计（重复删不再写）。
   * 失败：E_USAGE（越界/非法/记录非法） / E_PERSIST（写盘失败）。
   */
  ipcMain.handle('perf:run-delete', async (_event, payload = {}) => {
    const t = parseRunKeyTarget(payload);
    if (!t.ok) return { success: false, error: t.error, code: t.code };
    const p = payload && typeof payload === 'object' ? payload : {};
    const seqNum = p.seq;
    if (typeof seqNum !== 'number' || !Number.isInteger(seqNum) || seqNum < 1) {
      return { success: false, error: '缺少或非法的序号（seq 须为 ≥1 的整数）', code: 'E_USAGE' };
    }
    const target = path.resolve(runLayout(t.outRoot, t.scriptKey, seqNum).dir);
    if (!isUnder(t.scriptRoot, target)) {
      return { success: false, error: '目标目录不在输出根目录内', code: 'E_USAGE' };
    }
    try {
      const r = deleteRun(t.outRoot, t.scriptKey, seqNum);
      const deleted = !!(r && r.deleted);
      const artifactsRemoved = r && Array.isArray(r.artifactsRemoved) ? r.artifactsRemoved.map((x) => String(x)) : [];
      if (deleted) perfAudit(`[perf] 删除运行记录 seq=${seqNum} dir=${target} by=user`);
      return { success: true, data: { deleted, artifactsRemoved } };
    } catch (e) {
      const code = e && /** @type {any} */ (e).code === 'E_USAGE' ? 'E_USAGE' : 'E_PERSIST';
      return { success: false, error: String((e && /** @type {any} */ (e).message) || e), code };
    }
  });

  /**
   * 制品清理（M4-D，契约 §3.2 / §3.5；幂等）：入参 { outDir, scriptKey, keep?, days?, dryRun? }。
   * 入参底线同 perf:run-delete；委托 perf-store.pruneRuns（keep 缺省 20、clamp 1..1000；days 可选 ≥1，非法 → E_USAGE；dryRun 默认 false）。
   * data = { deleted:[{seq,freedBytes}], kept, dryRun }（run.json 全部保留，只清旧运行制品；无内容可清 → deleted:[], kept:n）。
   * 审计：dryRun:true 不删不写审计；非 dryRun 且确有删除时写 app-log（每条 [perf] prune 删除运行记录 seq=… dir=… by=user + 一条汇总
   * [perf] prune scriptKey=… deleted=… kept=… freedBytes=… by=user）；重复调用删 0（不再写审计）。
   * 失败：E_USAGE / E_PERSIST。
   */
  ipcMain.handle('perf:prune', async (_event, payload = {}) => {
    const t = parseRunKeyTarget(payload);
    if (!t.ok) return { success: false, error: t.error, code: t.code };
    const p = payload && typeof payload === 'object' ? payload : {};
    /** @type {{ keep?: any, days?: any, dryRun?: any }} */
    const opts = {};
    if (p.keep !== undefined) opts.keep = p.keep;
    if (p.days !== undefined) opts.days = p.days;
    if (p.dryRun !== undefined) opts.dryRun = p.dryRun;
    try {
      const r = pruneRuns(t.outRoot, t.scriptKey, opts);
      const dryRun = !!(r && r.dryRun);
      const kept = Math.max(0, Math.floor(Number(r && r.kept) || 0));
      const deleted = (r && Array.isArray(r.deleted) ? r.deleted : []).map((x) => ({
        seq: Number(x && x.seq) || 0,
        freedBytes: Math.max(0, Math.floor(Number(x && x.freedBytes) || 0)),
      }));
      if (!dryRun && deleted.length > 0) {
        let total = 0;
        for (const it of deleted) {
          total += it.freedBytes;
          perfAudit(`[perf] prune 删除运行记录 seq=${it.seq} dir=${path.resolve(runLayout(t.outRoot, t.scriptKey, it.seq).dir)} by=user`);
        }
        perfAudit(`[perf] prune scriptKey=${t.scriptKey} deleted=${deleted.length} kept=${kept} freedBytes=${total} dryRun=false by=user`);
      }
      return { success: true, data: { deleted, kept, dryRun } };
    } catch (e) {
      const code = e && /** @type {any} */ (e).code === 'E_USAGE' ? 'E_USAGE' : 'E_PERSIST';
      return { success: false, error: String((e && /** @type {any} */ (e).message) || e), code };
    }
  });

  /** 打开文件/目录（jtl、报告目录、日志） */
  ipcMain.handle('jmeter:open-path', async (_event, target) => {
    const p = String(target || '').trim();
    if (!p) return { success: false, error: '路径为空' };
    if (!fs.existsSync(p)) return { success: false, error: `路径不存在：${p}` };
    const err = await shell.openPath(p);
    return err ? { success: false, error: err } : { success: true };
  });

  /** 选中的默认输出目录（记住上次用的） */
  ipcMain.handle('jmeter:defaults', async () => {
    const s = loadSettings() || {};
    return {
      success: true,
      data: {
        jmeterPath: String(s.jmeterPath || ''),
        javaHome: String(s.javaHome || ''),
        outDir: String(s.jmeterOutDir || ''),
        jmxPath: String(s.jmeterLastJmx || ''),
        appVersion: app.getVersion(),
        saveResult: s.jmeterSaveResult === undefined ? true : !!s.jmeterSaveResult,
        saveLog: s.jmeterSaveLog === undefined ? true : !!s.jmeterSaveLog,
      },
    };
  });

  /** 记住上次的选择（脚本/输出目录，及可选的保存开关），下次进来直接带出来 */
  ipcMain.handle('jmeter:remember', async (_event, patch = {}) => {
    const s = loadSettings() || {};
    if (patch.jmxPath !== undefined) s.jmeterLastJmx = String(patch.jmxPath || '');
    if (patch.outDir !== undefined) s.jmeterOutDir = String(patch.outDir || '');
    if (patch.saveResult !== undefined) s.jmeterSaveResult = !!patch.saveResult;
    if (patch.saveLog !== undefined) s.jmeterSaveLog = !!patch.saveLog;
    saveSettings(s);
    return { success: true };
  });

  /**
   * 5.2 `.jtl` 指标扩展（契约 §2.6 / C-70–C-73 / §3.1）：只读，分析**一个** `.jtl` 结果文件。
   * M3-C：内部改 perf-stream.aggregateJtlFile（流式：stat 闸门 → readline 单遍 → pass2 只为 top label），不再整读文件。
   *  - 成功 data 字段与 M1 完全一致：samples, errors, errorPct, avg, min, max, p50, p90, p95, p99, tps, spanMs, rows（=samples）,
   *    byLabel, truncated[, truncatedReason]（>1000 种 label 时 truncated=true / truncatedReason='labels'，与 computeMetrics 同口径）；
   *  - 失败 error 文案：`文件不存在：<path>`（空路径/stat 失败/不是文件）；`文件太大（> 256 MB），请改用 JMeter HTML 报告`
   *    （stat.size 预检 + 聚合器 bytes 闸门，与原文案逐字一致）；表头不合格仍回旧文案 `不是 JMeter .jtl（缺少 elapsed/success 列）`；
   *    行数闸门（> 2000000 行）由聚合器返回 omitted rows → `{success:false, error:'样本行数超过上限（> 2000000 行），请改用 JMeter HTML 报告'}`
   *    （契约 §3.1：超限按 {success:false, error} 文案）；其余不可解析（无有效样本行/读取失败）用聚合器的具体原因；异常 → `解析失败：<msg>`。
   *  - 不产生进度事件（契约 §3.3：analyze-jtl 进度不变；解析进度只走运行期的 jmeter:progress）。
   */
  ipcMain.handle('jmeter:analyze-jtl', async (_event, payload = {}) => {
    try {
      const filePath = String((payload && payload.path) || '').trim();
      if (!filePath) return { success: false, error: `文件不存在：${filePath}` };
      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch {
        return { success: false, error: `文件不存在：${filePath}` };
      }
      if (!stat.isFile()) return { success: false, error: `文件不存在：${filePath}` };
      if (stat.size > MAX_JTL_BYTES) return { success: false, error: '文件太大（> 256 MB），请改用 JMeter HTML 报告' };

      /** @type {any} */
      const agg = await aggregateJtlFile(filePath, { maxBytes: MAX_JTL_BYTES, maxRows: MAX_JTL_ROWS });
      if (!agg || agg.ok !== true) {
        const a = agg && typeof agg === 'object' ? agg : {};
        const reason = a.omitted && typeof a.omitted === 'object' ? String(a.omitted.reason || '') : '';
        if (reason === 'bytes') return { success: false, error: '文件太大（> 256 MB），请改用 JMeter HTML 报告' };
        const msg = String(a.message || '');
        // 表头不合格：保持 C-72 旧文案（JtlTab 直接展示 error）；其余用聚合器的具体原因
        if (reason === 'unparsable' && /elapsed\/success/.test(msg)) return { success: false, error: '不是 JMeter .jtl（缺少 elapsed/success 列）' };
        return { success: false, error: msg || '不是 JMeter .jtl（缺少 elapsed/success 列）' };
      }
      const m = agg.metrics && typeof agg.metrics === 'object' ? agg.metrics : {};
      const truncated = m.truncated === true;
      const reason = truncated ? String(m.truncatedReason || '') : '';
      return {
        success: true,
        data: {
          samples: m.samples,
          errors: m.errors,
          errorPct: m.errorPct,
          avg: m.avg,
          min: m.min,
          max: m.max,
          p50: m.p50,
          p90: m.p90,
          p95: m.p95,
          p99: m.p99,
          tps: m.tps,
          spanMs: m.spanMs,
          rows: m.samples,
          byLabel: Array.isArray(m.byLabel) ? m.byLabel : [],
          truncated,
          ...(truncated && reason ? { truncatedReason: reason } : {}),
        },
      };
    } catch (e) {
      return { success: false, error: `解析失败：${String((e && /** @type {any} */ (e).message) || e)}` };
    }
  });
}

module.exports = { registerJmeterIpc, buildCmdRunCommand, quoteCmdArg };
