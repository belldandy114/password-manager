'use strict';

/**
 * 运行记录存储（纯 Node，不依赖 Electron）。
 *
 * 职责：脚本 key → 序号分配（mkdir 原子占位 + index.json 高水位）→ run 目录布局 → run.json 原子读写，
 *      以及运行记录查询（listRunRecords / findRunById / toHistoryRecord）、对账（reconcileRunning）、
 *      基线锁定（lockBaseline，写 index.json 的 lockedBaseline*）。
 * 依据：docs/契约-压力测试改造-v2.md §1.3 / §2 / §2.6 / §6.1 T2b（Δ1–Δ4）。
 *
 * 为什么序号用 mkdir 而不是计数文件：同一脚本被 GUI 与 CLI 同时跑时，
 * 计数文件的「读-改-写」会撞号；mkdir 是非递归的原子操作，目录存在即 EEXIST，可重试。
 *
 * index.json 是「缓存 + 锁定偏好」，不是事实来源：写 index.json 一律走「合并写」
 * （读盘上现有 → 合并 patch → lastSeq 取 max → 原子写），否则 allocateSeq 的整对象覆盖
 * 会把 lockedBaseline* 抹掉。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SCHEMA = 1;
const SEQ_MAX_RETRY = 10;
const RUN_STATUSES = ['running', 'success', 'failed', 'aborted', 'interrupted', 'invalid'];

const pad3 = (n) => String(n).padStart(3, '0');

/** 脚本基名：去扩展名、非法字符换 _、最多 40 字符 */
function safeBase(jmxPath) {
  const base = path.basename(String(jmxPath || ''), path.extname(String(jmxPath || '')));
  const safe = base.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
  return safe || 'jmeter';
}

/** 路径短哈希：规范化绝对路径（小写，Windows 大小写不敏感）→ sha1 前 8 位 */
function pathHash(jmxPath) {
  const abs = path.resolve(String(jmxPath || ''));
  return crypto.createHash('sha1').update(abs.toLowerCase(), 'utf8').digest('hex').slice(0, 8);
}

/**
 * 脚本 key = 基名 + '-' + 路径短哈希。
 * 同一脚本稳定；不同目录同名脚本不撞（统一带哈希，避免「先到不带、后来才带」的不确定）。
 */
function scriptKeyOf(jmxPath) {
  return `${safeBase(jmxPath)}-${pathHash(jmxPath)}`;
}

function scriptRootOf(outRoot, scriptKey) {
  return path.join(String(outRoot || ''), String(scriptKey || ''));
}

function indexFileOf(scriptRoot) {
  return path.join(scriptRoot, 'index.json');
}

/** IndexDoc 默认值（缺失 / 损坏 / 字段非法时的回落） */
function defaultIndex() {
  return {
    schema: SCHEMA,
    scriptKey: '',
    lastSeq: 0,
    updatedAt: '',
    lockedBaselineRunId: null,
    lockedBaselineSeq: null,
    lockedBaselineLockedAt: null,
  };
}

/**
 * 读 index.json（Δ2）：返回完整 IndexDoc；缺失 / 损坏 / 字段非法一律回落默认，不抛。
 * @param {string} scriptRoot
 * @returns {{ schema: number, scriptKey: string, lastSeq: number, updatedAt: string,
 *   lockedBaselineRunId: string | null, lockedBaselineSeq: number | null, lockedBaselineLockedAt: string | null }}
 */
function readIndex(scriptRoot) {
  const def = defaultIndex();
  let j;
  try {
    j = JSON.parse(fs.readFileSync(indexFileOf(scriptRoot), 'utf8'));
  } catch {
    return def;
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return def;
  const schema = Number(j.schema);
  const lastSeq = Number(j.lastSeq);
  // lockedBaselineSeq 只认「真正的数字 + 整数 ≥0」：null / 缺失 / 其它类型一律 null。
  // 不能先 Number() 再判整数——Number(null)===0 会通过「整数≥0」，把解除锁定后的 null 读成第 0 次（M2-D 反馈）。
  const lockedSeqRaw = j.lockedBaselineSeq;
  const lockedSeq = typeof lockedSeqRaw === 'number' && Number.isInteger(lockedSeqRaw) && lockedSeqRaw >= 0
    ? lockedSeqRaw
    : null;
  return {
    schema: Number.isInteger(schema) && schema >= 1 ? schema : SCHEMA,
    scriptKey: typeof j.scriptKey === 'string' ? j.scriptKey : '',
    lastSeq: Number.isInteger(lastSeq) && lastSeq >= 0 ? lastSeq : 0,
    updatedAt: typeof j.updatedAt === 'string' ? j.updatedAt : '',
    lockedBaselineRunId: typeof j.lockedBaselineRunId === 'string' && j.lockedBaselineRunId ? j.lockedBaselineRunId : null,
    lockedBaselineSeq: lockedSeq,
    lockedBaselineLockedAt: typeof j.lockedBaselineLockedAt === 'string' && j.lockedBaselineLockedAt ? j.lockedBaselineLockedAt : null,
  };
}

/**
 * 写 index.json（Δ3 合并写）：读盘上现有 → 合并 patch（undefined 不覆盖）→ lastSeq 取 max → 临时文件 + rename 原子写。
 * 未在 patch 里出现的字段（尤其 lockedBaseline*）保留盘上值；显式给 null 才能清空锁定字段。
 * 写失败抛出（临时文件尽量清理），由调用方决定是否吞。
 * @param {string} scriptRoot
 * @param {Record<string, any>} patch
 * @returns {{ schema: number, scriptKey: string, lastSeq: number, updatedAt: string,
 *   lockedBaselineRunId: string | null, lockedBaselineSeq: number | null, lockedBaselineLockedAt: string | null }}
 */
function writeIndex(scriptRoot, patch) {
  const disk = readIndex(scriptRoot);
  const p = patch && typeof patch === 'object' ? patch : {};
  /** @type {any} */
  const merged = { ...disk };
  for (const k of Object.keys(p)) {
    if (k === 'lastSeq' || k === 'schema') continue;
    if (p[k] !== undefined) merged[k] = p[k];
  }
  const patchSeq = Number(p.lastSeq);
  const pSeq = Number.isInteger(patchSeq) && patchSeq >= 0 ? patchSeq : 0;
  merged.lastSeq = Math.max(disk.lastSeq, pSeq);
  merged.schema = SCHEMA;

  const target = indexFileOf(scriptRoot);
  const tmp = path.join(
    scriptRoot,
    `.index.json.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 1), 'utf8');
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 临时文件可能还没创建：忽略 */ }
    throw e;
  }
  return merged;
}

/** 扫描已存在的纯数字子目录，取最大序号（0 = 没有） */
function maxExistingSeq(scriptRoot) {
  let max = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(scriptRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (!/^\d+$/.test(e.name)) continue;
    const n = Number(e.name);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max;
}

/**
 * 分配序号并创建 run 目录。
 * 规则：seq = max(index.lastSeq, 目录里最大数字目录) + 1；mkdir 原子占位，EEXIST 则 +1 重试（≤10 次）；
 *      删除不回收、不回退（高水位写在 index.json）；写 index 走合并写，不丢 lockedBaseline*。
 * @returns {{ seq: number, dir: string, scriptRoot: string }}
 */
function allocateSeq(outRoot, scriptKey) {
  const root = String(outRoot || '').trim();
  if (!root) {
    throw Object.assign(new Error('缺少输出根目录'), { code: 'NO_OUT_ROOT' });
  }
  const scriptRoot = scriptRootOf(root, scriptKey);
  fs.mkdirSync(scriptRoot, { recursive: true });
  let seq = Math.max(readIndex(scriptRoot).lastSeq, maxExistingSeq(scriptRoot)) + 1;

  for (let i = 0; i < SEQ_MAX_RETRY; i++) {
    const dir = path.join(scriptRoot, pad3(seq));
    try {
      fs.mkdirSync(dir); // 非递归：原子占位；已存在抛 EEXIST
      try {
        writeIndex(scriptRoot, { lastSeq: seq, scriptKey: String(scriptKey || ''), updatedAt: new Date().toISOString() });
      } catch {
        /* index 写失败不影响本次（目录已占位，下次扫描 max 也能推进） */
      }
      return { seq, dir, scriptRoot };
    } catch (e) {
      if (e && e.code === 'EEXIST') { seq += 1; continue; }
      throw e;
    }
  }
  throw Object.assign(new Error(`序号分配失败：连续 ${SEQ_MAX_RETRY} 个候选目录已存在`), { code: 'SEQ_EXHAUSTED' });
}

/** run 目录里的固定文件名（序号在目录名，文件名固定） */
function runLayout(outRoot, scriptKey, seq) {
  const dir = path.join(scriptRootOf(outRoot, scriptKey), pad3(seq));
  return {
    dir,
    runJson: path.join(dir, 'run.json'),
    jtl: path.join(dir, 'result.jtl'),
    log: path.join(dir, 'jmeter.log'),
    engineLog: path.join(dir, 'jmeter-engine.log'),
    reportDir: path.join(dir, 'report'),
  };
}

/** 原子写 run.json（同目录临时文件 → rename） */
function writeRunJson(runDir, record) {
  const dir = String(runDir || '').trim();
  if (!dir) throw new Error('缺少 run 目录');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, 'run.json');
  const tmp = path.join(dir, `.run.json.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(record == null ? null : record, null, 1), 'utf8');
  fs.renameSync(tmp, target);
  return target;
}

/** 容错读 run.json（不存在 / 损坏 → null） */
function readRunJson(runDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(String(runDir || ''), 'run.json'), 'utf8'));
  } catch {
    return null;
  }
}

function strArr(o) {
  const s = o && typeof o === 'object' ? o : {};
  return {
    dir: String(s.dir || ''),
    jtl: String(s.jtl || ''),
    log: String(s.log || ''),
    engineLog: String(s.engineLog || ''),
    report: String(s.report || ''),
    summary: String(s.summary || ''),
    compareMd: String(s.compareMd || ''),
    metricsCsv: String(s.metricsCsv || ''),
  };
}

/** error 归一（Δ1）：null | { stage, code, message }；字符串兼容为 { stage:'run', code:'', message } */
function normalizeError(e) {
  if (e == null || e === '') return null;
  if (typeof e === 'string') return { stage: 'run', code: '', message: e };
  if (typeof e === 'object' && !Array.isArray(e)) {
    return {
      stage: String(e.stage || 'run'),
      code: String(e.code || ''),
      message: String(e.message || ''),
    };
  }
  return { stage: 'run', code: '', message: String(e) };
}

function normalizeSecurity(s) {
  const o = s && typeof s === 'object' ? s : {};
  return { engineLogRedacted: !!o.engineLogRedacted };
}

/**
 * 运行记录（schema 1）。只做字段归一，不做业务判定。
 * 字段集见 docs/契约-压力测试改造-v2.md §2.1 / Δ1。
 */
function buildRunRecord(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const jmxPath = String(o.jmxPath || '');
  const p = o.params && typeof o.params === 'object' ? o.params : {};
  const status = RUN_STATUSES.includes(o.status) ? o.status : 'success';
  return {
    schema: SCHEMA,
    runId: String(o.runId || ''),
    seq: Math.max(0, Math.floor(Number(o.seq) || 0)),
    script: {
      key: String(o.scriptKey || ''),
      name: String(o.name || path.basename(jmxPath)),
      path: jmxPath,
      libRel: String(o.libRel || ''),
      hash: String(o.scriptHash || ''),
    },
    params: {
      threads: Math.max(0, Number(p.threads) || 0),
      loops: Math.max(0, Number(p.loops) || 0),
      rampUpSec: p.rampUpSec == null ? null : Number(p.rampUpSec),
      durationSec: p.durationSec == null ? null : Number(p.durationSec),
      syncTimer: !!p.syncTimer,
      mode: p.mode === 'report' ? 'report' : 'log',
      jmeterVersion: String(p.jmeterVersion || ''),
      javaMajor: Number(p.javaMajor) || 0,
      threadsEffective: p.threadsEffective == null ? true : !!p.threadsEffective,
      loopsEffective: p.loopsEffective == null ? true : !!p.loopsEffective,
      extraArgsHash: String(p.extraArgsHash || ''),
    },
    startedAt: String(o.startedAt || ''),
    endedAt: o.endedAt ? String(o.endedAt) : null,
    durationMs: o.durationMs == null ? null : Math.max(0, Number(o.durationMs) || 0),
    status,
    exitCode: o.exitCode == null ? null : Number(o.exitCode),
    saved: !!o.saved,
    artifacts: strArr(o.artifacts),
    metrics: o.metrics && typeof o.metrics === 'object' ? o.metrics : null,
    metricsSource: String(o.metricsSource || ''),
    compare: o.compare === undefined ? null : o.compare,
    appVersion: String(o.appVersion || ''),
    error: normalizeError(o.error),
    ownerPid: Math.max(0, Math.floor(Number(o.ownerPid) || 0)),
    migratedFrom: String(o.migratedFrom || ''),
    security: normalizeSecurity(o.security),
  };
}

/**
 * 新 runId（UTC）：r-<YYYYMMDD>-<HHmmss>-<4hex>。rand 可注入做单测。
 * @param {Date} [now]
 * @param {() => string} [rand]
 * @returns {string}
 */
function newRunId(now, rand) {
  const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const iso = d.toISOString();
  const stamp = iso.slice(0, 4) + iso.slice(5, 7) + iso.slice(8, 10);
  const time = iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19);
  let r = '';
  try {
    r = String(rand ? rand() : crypto.randomBytes(2).toString('hex'));
  } catch {
    r = '';
  }
  r = r.toLowerCase().replace(/[^0-9a-f]/g, '').padEnd(4, '0').slice(0, 4);
  return `r-${stamp}-${time}-${r}`;
}

/**
 * runId 是否合法：新格式 r-YYYYMMDD-HHmmss-4hex，或迁移记录 r-legacy-…
 * @param {unknown} s
 * @returns {boolean}
 */
function isValidRunId(s) {
  if (typeof s !== 'string') return false;
  if (/^r-\d{8}-\d{6}-[0-9a-f]{4}$/.test(s)) return true;
  return /^r-legacy-.+$/.test(s);
}

/**
 * 文件内容 sha256（分块读，避免整文件入内存）；失败返回 '' 不抛。
 * @param {string} filePath
 * @returns {string}
 */
function sha256File(filePath) {
  const p = String(filePath || '').trim();
  if (!p) return '';
  let fd = -1;
  try {
    const hash = crypto.createHash('sha256');
    fd = fs.openSync(p, 'r');
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n = 0;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
    return hash.digest('hex');
  } catch {
    return '';
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * 扫 scriptRoot 下的纯数字目录（数值升序），逐个容错读取 run.json。
 * @param {string} scriptRoot
 * @returns {Array<{ dir: string, seq: number, record: any }>}
 */
function scanRunDirs(scriptRoot) {
  let entries = [];
  try {
    entries = fs.readdirSync(scriptRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  /** @type {Array<{ dir: string, seq: number, record: any }>} */
  const dirs = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (!/^\d+$/.test(e.name)) continue;
    const n = Number(e.name);
    if (!Number.isFinite(n)) continue;
    dirs.push({ dir: path.join(scriptRoot, e.name), seq: n, record: null });
  }
  dirs.sort((a, b) => a.seq - b.seq);
  for (const d of dirs) d.record = readRunJson(d.dir);
  return dirs;
}

/**
 * 列出某脚本的运行记录：只读 run.json（不读 jtl），跳过损坏 / 无 run.json / schema>1 的目录；
 * seq 以目录名为准。按 seq 升序返回。
 * @param {string} outRoot
 * @param {string} scriptKey
 * @returns {any[]}
 */
function listRunRecords(outRoot, scriptKey) {
  const scriptRoot = scriptRootOf(outRoot, scriptKey);
  const out = [];
  for (const d of scanRunDirs(scriptRoot)) {
    const rec = d.record;
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
    const schema = Number(rec.schema);
    if (Number.isFinite(schema) && schema > SCHEMA) {
      try { console.warn(`[perf-store] 跳过未知版本(schema=${String(rec.schema)})的运行记录：${d.dir}`); } catch { /* ignore */ }
      continue;
    }
    out.push({ ...rec, seq: d.seq });
  }
  return out;
}

/**
 * 更新 run.json：读 → 浅合并顶层（artifacts/metrics/compare 等对象整体替换）→ 原子写。
 * run.json 不存在（或损坏）返回 null；patch 里的 undefined 不覆盖旧值。
 * @param {string} runDir
 * @param {Record<string, any>} patch
 * @returns {any | null}
 */
function updateRunJson(runDir, patch) {
  const dir = String(runDir || '').trim();
  if (!dir) return null;
  const cur = readRunJson(dir);
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return null;
  const p = patch && typeof patch === 'object' ? patch : {};
  /** @type {any} */
  const merged = { ...cur };
  for (const k of Object.keys(p)) {
    if (p[k] !== undefined) merged[k] = p[k];
  }
  writeRunJson(dir, merged);
  return merged;
}

/**
 * 设定 / 解除基线锁（只写 index.json，合并写；不动任何 run.json）。
 * runId=null 解除锁定；否则写 lockedBaselineRunId/Seq/LockedAt。
 * seq 缺省时按 runId 在该脚本的 run 目录反查（目录名为准）；查不到记 null。
 * @param {string} scriptRoot
 * @param {string | null} runId
 * @param {number | null} [seq]
 * @returns {any}
 */
function lockBaseline(scriptRoot, runId, seq) {
  const now = new Date().toISOString();
  if (runId == null || runId === '') {
    return writeIndex(scriptRoot, {
      lockedBaselineRunId: null,
      lockedBaselineSeq: null,
      lockedBaselineLockedAt: null,
      updatedAt: now,
    });
  }
  const rid = String(runId);
  let seqNum = null;
  if (seq != null) {
    const s = Number(seq);
    if (Number.isInteger(s) && s >= 0) seqNum = s;
  }
  if (seqNum == null) {
    for (const d of scanRunDirs(scriptRoot)) {
      const rec = d.record;
      if (rec && typeof rec === 'object' && !Array.isArray(rec) && String(rec.runId || '') === rid) {
        seqNum = d.seq;
        break;
      }
    }
  }
  return writeIndex(scriptRoot, {
    lockedBaselineRunId: rid,
    lockedBaselineSeq: seqNum,
    lockedBaselineLockedAt: now,
    updatedAt: now,
  });
}

function numOr0(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * run.json → 旧 JmeterHistoryRecord 形状（PerfTest 历史表零改动可渲染）。
 * 不写 compare / seq（旧表不展示）。
 * @param {any} rec
 * @returns {any}
 */
function toHistoryRecord(rec) {
  const r = rec && typeof rec === 'object' ? rec : {};
  const script = r.script && typeof r.script === 'object' ? r.script : {};
  const params = r.params && typeof r.params === 'object' ? r.params : {};
  const metrics = r.metrics && typeof r.metrics === 'object' ? r.metrics : {};
  const art = r.artifacts && typeof r.artifacts === 'object' ? r.artifacts : {};
  let code = null;
  if (r.exitCode != null) {
    const n = Number(r.exitCode);
    code = Number.isFinite(n) ? n : null;
  }
  return {
    id: String(r.runId || ''),
    at: String(r.startedAt || ''),
    jmx: String(script.path || ''),
    jmxName: String(script.name || ''),
    mode: String(params.mode || ''),
    threads: numOr0(params.threads),
    loops: numOr0(params.loops),
    ok: r.status === 'success',
    code,
    samples: numOr0(metrics.samples),
    errors: numOr0(metrics.errors),
    errorPct: numOr0(metrics.errorPct),
    avg: numOr0(metrics.avg),
    max: numOr0(metrics.max),
    tps: numOr0(metrics.tps),
    jtlPath: String(art.jtl || ''),
    reportDir: String(art.report || ''),
    logPath: String(art.log || ''),
  };
}

/** 默认探活：process.kill(pid, 0)；EPERM 视为存活（进程存在但无权限发信号） */
function defaultIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

/**
 * 对账：把「status==='running' 且 ownerPid 不存活（或 ownerPid<=0）」的记录改成 interrupted。
 * runId === exceptRunId 的跳过（当前进程正在跑的那条）。返回被改的 runId 列表。
 * @param {string} outRoot
 * @param {string} scriptKey
 * @param {(pid: number) => boolean} [isAlive]
 * @param {string} [exceptRunId]
 * @returns {string[]}
 */
function reconcileRunning(outRoot, scriptKey, isAlive, exceptRunId) {
  const scriptRoot = scriptRootOf(outRoot, scriptKey);
  const alive = typeof isAlive === 'function' ? isAlive : defaultIsAlive;
  const changed = [];
  for (const d of scanRunDirs(scriptRoot)) {
    const rec = d.record;
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
    if (rec.status !== 'running') continue;
    const runId = String(rec.runId || '');
    if (exceptRunId != null && runId === String(exceptRunId)) continue;
    const pid = Math.floor(Number(rec.ownerPid) || 0);
    let live = false;
    if (pid > 0) {
      try { live = !!alive(pid); } catch { live = false; }
    }
    if (live) continue;
    const updated = updateRunJson(d.dir, {
      status: 'interrupted',
      error: { stage: 'reconcile', code: 'PROCESS_GONE', message: '上次运行未正常结束（进程已退出）' },
      endedAt: new Date().toISOString(),
    });
    if (updated) changed.push(runId);
  }
  return changed;
}

/**
 * 按 runId 跨脚本目录定位运行记录（遍历 outRoot 下每个脚本目录的数字子目录；无全局索引）。
 * runId 非法 → null；找不到 → null。
 * @param {string} outRoot
 * @param {string} runId
 * @returns {{ runDir: string, record: any } | null}
 */
function findRunById(outRoot, runId) {
  if (!isValidRunId(runId)) return null;
  const root = String(outRoot || '').trim();
  if (!root) return null;
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const scriptRoot = path.join(root, e.name);
    for (const d of scanRunDirs(scriptRoot)) {
      const rec = d.record;
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
      const schema = Number(rec.schema);
      if (Number.isFinite(schema) && schema > SCHEMA) continue;
      if (rec.runId === runId) return { runDir: d.dir, record: { ...rec, seq: d.seq } };
    }
  }
  return null;
}

// ---------------------------------------------------------------- 旧 jmeter-history.json 迁移（§4.3 / M2-C）

const LEGACY_EPOCH = new Date(0).toISOString();

/** 旧 id → runId 片段：去掉文件名非法字符与空白；空则回落 unknown（保证 r-legacy- 后非空） */
function sanitizeLegacyId(id) {
  const s = String(id == null ? '' : id).replace(/[\\/:*?"<>|\s]+/g, '');
  return s || 'unknown';
}

/** ok/code → status/exitCode 映射（§4.3） */
function legacyStatusOf(rec) {
  const ok = rec && rec.ok === true;
  const rawCode = rec ? rec.code : null;
  let exitCode = null;
  if (rawCode !== null && rawCode !== undefined && rawCode !== '') {
    const n = Number(rawCode);
    if (Number.isFinite(n)) exitCode = n;
  }
  let status;
  if (ok) status = 'success';
  else if (exitCode !== null && exitCode !== 0) status = 'failed';
  else status = 'invalid';
  return { status, exitCode };
}

/** 旧统计字段 → legacy metrics（samples<=0 → null）；字段集见 §2.4 / §4.3 */
function legacyMetricsOf(rec) {
  const samples = Math.max(0, Math.floor(Number(rec.samples) || 0));
  if (samples <= 0) return { metrics: null, metricsSource: '' };
  const n = (v) => Number(v) || 0;
  return {
    metrics: {
      samples,
      errors: Math.max(0, Math.floor(n(rec.errors))),
      errorPct: n(rec.errorPct),
      avg: n(rec.avg),
      max: n(rec.max),
      tps: n(rec.tps),
      min: null,
      p50: null,
      p90: null,
      p95: null,
      p99: null,
      spanMs: null,
      byLabel: [],
      truncated: false,
      omitted: false,
    },
    metricsSource: 'legacy',
  };
}

/** 旧三路径 → artifacts（不探存在性）；artifacts.dir 依次取 jtl / report / log 的目录 */
function legacyArtifactsOf(rec) {
  const jtl = String(rec.jtlPath || '');
  const report = String(rec.reportDir || '');
  const log = String(rec.logPath || '');
  let dir = '';
  if (jtl.trim()) dir = path.dirname(jtl);
  else if (report.trim()) dir = path.dirname(report);
  else if (log.trim()) dir = path.dirname(log);
  return {
    dir,
    jtl,
    log,
    engineLog: '',
    report,
    summary: '',
    compareMd: '',
    metricsCsv: '',
    saved: !!(jtl || report || log),
  };
}

/** 旧记录落点 outRoot：jtlPath 的目录 → reportDir 的目录 → logPath 的目录 → settingsOutDir；都没有 '' */
function legacyOutRootOf(rec, settingsOutDir) {
  const jtl = String(rec.jtlPath || '').trim();
  if (jtl) return path.dirname(String(rec.jtlPath));
  const report = String(rec.reportDir || '').trim();
  if (report) return path.dirname(String(rec.reportDir));
  const log = String(rec.logPath || '').trim();
  if (log) return path.dirname(String(rec.logPath));
  const so = String(settingsOutDir || '').trim();
  return so || '';
}

/**
 * 旧 jmeter-history.json → 终态 run.json（§4.3 / M2-C）。同步、不抛（失败记 skipped / 返回 0 迁移）。
 * - 每条可迁记录：outRoot = dirname(jtlPath) || dirname(reportDir) || dirname(logPath) || settingsOutDir；
 *   缺 jmx → skipped{reason:'no-script'}；缺 outRoot → skipped{reason:'no-outdir'}；
 * - 按 (outRoot, scriptKey) 分组，组内按 at 升序 allocateSeq 占序号（裁定 A：迁移后新运行从 k+1 起）；
 * - 幂等：二次调用（report + .bak 都在）no-op；部分失败后重试按 runId 去重续迁，保留首次的 indexBackup 原始快照；
 * - 全部成功后才把 jmeter-history.json 改名为 .bak；报告始终写 <dataDir>/jmeter-history.migrated.json；
 * - indexBackup 记录迁移前各 <scriptRoot>/index.json 原文（回滚用；迁移前不存在的不记）。
 *
 * @param {{ dataDir: string, settingsOutDir?: string, records?: any[], now?: Date }} input
 * @returns {{ migrated: number, skipped: Array<{ id: string, reason: string }>, reportPath: string, backupPath: string }}
 */
function migrateLegacyHistory(input) {
  const i = input && typeof input === 'object' ? input : {};
  const dataDir = String(i.dataDir || '').trim();
  const nowDate = i.now instanceof Date && !Number.isNaN(i.now.getTime()) ? i.now : new Date();
  const settingsOutDir = String(i.settingsOutDir || '').trim();
  const empty = { migrated: 0, skipped: [], reportPath: '', backupPath: '' };
  if (!dataDir) return empty;

  const historyPath = path.join(dataDir, 'jmeter-history.json');
  const bakPath = historyPath + '.bak';
  const reportPath = path.join(dataDir, 'jmeter-history.migrated.json');

  try {
    const hasBak = fs.existsSync(bakPath);
    const hasReport = fs.existsSync(reportPath);
    if (hasReport && hasBak) {
      return { migrated: 0, skipped: [], reportPath, backupPath: bakPath };
    }

    /** @type {any[] | null} */
    let records = null;
    if (Array.isArray(i.records)) {
      records = i.records;
    } else {
      if (!fs.existsSync(historyPath)) return empty;
      try {
        const parsed = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
        records = Array.isArray(parsed) ? parsed : null;
      } catch {
        records = null;
      }
      if (!records) {
        return { migrated: 0, skipped: [{ id: '', reason: 'bad-history' }], reportPath: '', backupPath: '' };
      }
    }

    // 部分失败后的重试：保留上次报告里的 indexBackup 原始快照与已建记录（回滚完整）
    let prevReport = null;
    if (hasReport) {
      try {
        const pj = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
        if (pj && typeof pj === 'object' && !Array.isArray(pj)) prevReport = pj;
      } catch { prevReport = null; }
    }
    /** @type {Record<string, string>} */
    const indexBackup = (prevReport && prevReport.indexBackup && typeof prevReport.indexBackup === 'object' && !Array.isArray(prevReport.indexBackup))
      ? { ...prevReport.indexBackup }
      : {};

    const skipped = [];
    const created = [];
    const usedRunIds = new Set();
    let newly = 0;
    let hadFailure = false;

    /** @type {Map<string, { outRoot: string, scriptKey: string, scriptRoot: string, items: any[] }>} */
    const groups = new Map();
    records.forEach((rec, idx) => {
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
        skipped.push({ id: '', reason: 'bad-record' });
        return;
      }
      const idStr = String(rec.id == null ? '' : rec.id);
      const jmx = String(rec.jmx || '').trim() ? String(rec.jmx) : '';
      if (!jmx) {
        skipped.push({ id: idStr, reason: 'no-script' });
        return;
      }
      const outRoot = legacyOutRootOf(rec, settingsOutDir);
      if (!outRoot) {
        skipped.push({ id: idStr, reason: 'no-outdir' });
        return;
      }
      const scriptKey = scriptKeyOf(jmx);
      const gkey = outRoot + '\u0000' + scriptKey;
      let g = groups.get(gkey);
      if (!g) {
        g = { outRoot, scriptKey, scriptRoot: scriptRootOf(outRoot, scriptKey), items: [] };
        groups.set(gkey, g);
      }
      g.items.push({ rec, idx, idStr, jmx });
    });

    const outRoots = [];
    const atOf = (it) => (typeof it.rec.at === 'string' && it.rec.at
      ? it.rec.at
      : (it.rec.at ? String(it.rec.at) : LEGACY_EPOCH));

    for (const g of groups.values()) {
      if (!outRoots.includes(g.outRoot)) outRoots.push(g.outRoot);
      const indexFile = path.join(g.scriptRoot, 'index.json');
      if (!Object.prototype.hasOwnProperty.call(indexBackup, indexFile)) {
        try {
          if (fs.existsSync(indexFile)) indexBackup[indexFile] = fs.readFileSync(indexFile, 'utf8');
        } catch { /* 快照失败：回滚时该项无原文可恢复 */ }
      }
      g.items.sort((a, b) => {
        const A = atOf(a);
        const B = atOf(b);
        if (A < B) return -1;
        if (A > B) return 1;
        return a.idx - b.idx;
      });
      let existingDirs = [];
      try { existingDirs = scanRunDirs(g.scriptRoot); } catch { existingDirs = []; }

      for (const it of g.items) {
        const base = 'r-legacy-' + sanitizeLegacyId(it.idStr);
        let runId = base;
        let n = 2;
        while (usedRunIds.has(runId)) {
          runId = `${base}-${n}`;
          n += 1;
        }
        usedRunIds.add(runId);

        // 幂等重试去重：同 runId + migratedFrom=jmeter-history + script.hash==='' → 已迁，不再建新目录
        const existing = existingDirs.find((d) => d.record && typeof d.record === 'object' && !Array.isArray(d.record)
          && String(d.record.runId || '') === runId
          && d.record.migratedFrom === 'jmeter-history'
          && d.record.script && typeof d.record.script === 'object' && d.record.script.hash === '');
        if (existing) {
          created.push({ runDir: existing.dir, runId, seq: existing.seq });
          continue;
        }

        try {
          const alloc = allocateSeq(g.outRoot, g.scriptKey);
          const seq = alloc.seq;
          const st = legacyStatusOf(it.rec);
          const lm = legacyMetricsOf(it.rec);
          const art = legacyArtifactsOf(it.rec);
          const jmxName = String(it.rec.jmxName || path.basename(it.jmx));
          const record = buildRunRecord({
            runId,
            seq,
            jmxPath: it.jmx,
            scriptKey: g.scriptKey,
            name: jmxName,
            scriptHash: '',
            libRel: '',
            params: {
              threads: Number(it.rec.threads) || 0,
              loops: Number(it.rec.loops) || 0,
              rampUpSec: null,
              durationSec: null,
              syncTimer: false,
              mode: it.rec.mode === 'report' ? 'report' : 'log',
              jmeterVersion: '',
              javaMajor: 0,
              threadsEffective: true,
              loopsEffective: true,
              extraArgsHash: '',
            },
            startedAt: atOf(it),
            endedAt: null,
            durationMs: null,
            status: st.status,
            exitCode: st.exitCode,
            saved: art.saved,
            artifacts: {
              dir: art.dir, jtl: art.jtl, log: art.log, engineLog: art.engineLog,
              report: art.report, summary: '', compareMd: '', metricsCsv: '',
            },
            metrics: lm.metrics,
            metricsSource: lm.metricsSource,
            compare: null,
            appVersion: '',
            error: st.status === 'success' ? null : { stage: 'run', code: 'LEGACY', message: '' },
            ownerPid: 0,
            migratedFrom: 'jmeter-history',
            security: { engineLogRedacted: false },
          });
          writeRunJson(alloc.dir, record);
          newly += 1;
          created.push({ runDir: alloc.dir, runId, seq });
        } catch (e) {
          hadFailure = true;
          skipped.push({ id: it.idStr, reason: 'write-failed' });
        }
      }
    }

    // 上次部分失败已建、但本次没扫到的记录也保留进 created（回滚不遗漏）
    if (prevReport && Array.isArray(prevReport.created)) {
      const seen = new Set(created.map((c) => c.runId));
      for (const c of prevReport.created) {
        if (c && c.runId && !seen.has(c.runId)) {
          created.push({ runDir: c.runDir, runId: c.runId, seq: c.seq });
          seen.add(c.runId);
        }
      }
    }

    const report = {
      at: nowDate.toISOString(),
      backupPath: bakPath,
      created,
      skipped,
      indexBackup,
      outRoots,
    };
    try {
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 1), 'utf8');
    } catch {
      hadFailure = true;
    }
    if (!hadFailure) {
      try {
        if (fs.existsSync(historyPath)) fs.renameSync(historyPath, bakPath);
        else if (Array.isArray(i.records)) fs.writeFileSync(bakPath, JSON.stringify(i.records, null, 1), 'utf8');
      } catch {
        hadFailure = true;
      }
    }
    return { migrated: newly, skipped, reportPath, backupPath: bakPath };
  } catch {
    // 不抛：意外失败按 0 迁移返回
    return { migrated: 0, skipped: [{ id: '', reason: 'migrate-failed' }], reportPath: '', backupPath: '' };
  }
}

// ---------------------------------------------------------------- M4-B：删除 / 制品清理 / prune（AC-48）

/** scriptKey 形态（与 scriptKeyOf 产物一致；禁止路径分隔符与非法字符） */
const SCRIPT_KEY_RE = /^[^\\/:*?"<>|]+-[0-9a-f]{8}$/;

/** run 目录内由应用/引擎写出的固定制品名（清理白名单；只碰 runDir 内这些名字，不跟随 artifacts 里记录的外部路径） */
const RUN_ARTIFACT_NAMES = ['result.jtl', 'jmeter.log', 'jmeter-engine.log', 'report', 'summary.md', 'compare.md', 'metrics.csv'];

/** run.json.artifacts 的 8 个键（判断「记录里还有没有制品」用） */
const ARTIFACT_KEYS = ['dir', 'jtl', 'log', 'engineLog', 'report', 'summary', 'compareMd', 'metricsCsv'];

/** 参数非法 / 越界：统一 Error 带 code='E_USAGE'（IPC 适配器据此回 E_USAGE） */
function usageError(message) {
  return Object.assign(new Error(String(message || '参数非法')), { code: 'E_USAGE' });
}

/** 路径占用字节（文件取 size；目录递归求和；不存在/读不了按 0） */
function bytesOfPath(p) {
  let st;
  try { st = fs.lstatSync(p); } catch { return 0; }
  if (st.isDirectory()) {
    let total = 0;
    let names = [];
    try { names = fs.readdirSync(p); } catch { return 0; }
    for (const n of names) total += bytesOfPath(path.join(p, n));
    return total;
  }
  return Number(st.size) || 0;
}

/** 统计 runDir 下白名单制品占用字节（不删）——dryRun 用 */
function artifactBytesIn(runDir) {
  let total = 0;
  for (const name of RUN_ARTIFACT_NAMES) total += bytesOfPath(path.join(runDir, name));
  return total;
}

/** 删除 runDir 内白名单制品（文件 force、目录 rm -rf）；单个删不掉只跳过（不抛）；返回实际腾出的字节数 */
function removeArtifactsIn(runDir) {
  let freed = 0;
  for (const name of RUN_ARTIFACT_NAMES) {
    const p = path.join(runDir, name);
    let st = null;
    try { st = fs.lstatSync(p); } catch { st = null; }
    if (!st) continue;
    const size = st.isDirectory() ? bytesOfPath(p) : (Number(st.size) || 0);
    try {
      if (st.isDirectory()) fs.rmSync(p, { recursive: true, force: true });
      else fs.rmSync(p, { force: true });
      freed += size;
    } catch { /* 个别制品删不掉不阻断其余（记账只算删成功的） */ }
  }
  return freed;
}

/**
 * 清理一个 runDir 的制品并回填 artifacts 全空 / saved:false（保留 metrics/status/compare 等）；无效/未知版本 → {record:null,freedBytes:0}。
 * @param {string} dir
 */
function clearArtifactsCore(dir) {
  const rec = readRunJson(dir);
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return { record: null, freedBytes: 0 };
  const schema = Number(rec.schema);
  if (Number.isFinite(schema) && schema > SCHEMA) return { record: null, freedBytes: 0 };
  const freedBytes = removeArtifactsIn(dir);
  const record = updateRunJson(dir, { artifacts: strArr({}), saved: false });
  return { record, freedBytes };
}

/**
 * 清空某次运行的制品（契约 §6.4 M4-B / AC-48）：只删 runDir 内白名单制品 → run.json 的 artifacts 8 键全 '' / saved:false；
 * 保留 metrics / status / compare / error 等其它字段；run.json 本身始终保留。
 * 幂等：已清过再调仍返回记录（字段仍空）。目录不存在 / 无合法 run.json / schema>1 → 返回 null（不删任何东西）。
 * 不跟随 rec.artifacts 里记录的外部路径（避免旧绝对路径/被移动的副本误删目录外文件）。
 * @param {string} runDir
 * @returns {any | null}
 */
function clearRunArtifacts(runDir) {
  const dir = String(runDir || '').trim();
  if (!dir) return null;
  return clearArtifactsCore(dir).record;
}

/**
 * 删除某次运行的整目录（契约 §6.4 M4-B / §3.2 perf:run-delete）：
 * - outRoot 必须是非空绝对路径；scriptKey 必须匹配 SCRIPT_KEY_RE；seq 必须是 ≥1 的整数；否则抛 E_USAGE；
 * - 目标 = path.resolve(outRoot, scriptKey, pad3(seq))，必须在 path.resolve(outRoot, scriptKey) + sep 之下（双保险防穿越）；
 * - 目录不存在 → { deleted:false, artifactsRemoved:[] }（幂等）；目录存在但 run.json 非法（缺失/损坏/schema!==1）→ 抛 E_USAGE 且不删；
 * - 不动 index.json（高水位 lastSeq 不回退、序号不回收），只删整个 run 目录（fs.rmSync recursive）。
 * @param {string} outRoot
 * @param {string} scriptKey
 * @param {number} seq
 * @returns {{ deleted: boolean, artifactsRemoved: string[] }}
 */
function deleteRun(outRoot, scriptKey, seq) {
  const root = String(outRoot == null ? '' : outRoot).trim();
  if (!root || !path.isAbsolute(root)) throw usageError('输出根目录必须是非空绝对路径');
  const key = String(scriptKey == null ? '' : scriptKey);
  if (!SCRIPT_KEY_RE.test(key)) throw usageError('scriptKey 非法');
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) throw usageError('seq 必须是 ≥1 的整数');
  const scriptRoot = path.resolve(root, key);
  const base = scriptRoot + path.sep;
  const dir = path.resolve(scriptRoot, pad3(seq));
  if (!dir.startsWith(base)) throw usageError('目标不在输出根目录内');
  let st = null;
  try { st = fs.lstatSync(dir); } catch { st = null; }
  if (!st) return { deleted: false, artifactsRemoved: [] };
  if (!st.isDirectory()) throw usageError('目标不是运行目录');
  const rec = readRunJson(dir);
  if (!rec || typeof rec !== 'object' || Array.isArray(rec) || Number(rec.schema) !== SCHEMA) {
    throw usageError('运行记录不存在或非法（run.json）');
  }
  /** @type {string[]} */
  const artifactsRemoved = [];
  for (const name of RUN_ARTIFACT_NAMES) {
    let exists = false;
    try { fs.lstatSync(path.join(dir, name)); exists = true; } catch { exists = false; }
    if (exists) artifactsRemoved.push(name);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return { deleted: true, artifactsRemoved };
}

/**
 * 制品清理（契约 §6.4 M4-B / §3.2 perf:prune / AC-48）：
 * - 只动 (outRoot, scriptKey) 下的 run 目录；保留全部 run.json（清制品后目录只剩 run.json，metrics/status 等摘要不动）；
 * - 保护：最近 keep 个（按 seq 降序取前 keep；默认 20，clamp 1..1000）；给了 days(≥1) 时再保护「距结束/开始不足 days 天」的运行；
 * - 候选 = 既不在最近 keep 个内、又（未给 days 或 距结束/开始 ≥ days 天）的旧运行；仅对仍有制品（saved=true / artifacts 字段非空 / 目录内白名单文件存在）的清制品；
 *   已清过的（只剩 run.json）不再列入 deleted（幂等：重复调用 deleted:[]）；
 * - dryRun=true：不删文件、不改 run.json，只按同样候选报告将清项与预计 freedBytes；
 * - 返回 { deleted: [{seq, freedBytes}], kept, dryRun }（deleted 按 seq 升序）；kept = 有效运行记录数 − deleted.length（本次未被清理的记录数，含已无制品的旧记录）；
 * - 不写审计（app-log 由 IPC 层写）；不改 index.json。
 * 非法 scriptKey / 相对 outRoot / days 非法 → 抛 E_USAGE；无该脚本目录 → { deleted:[], kept:0, dryRun }。
 * @param {string} outRoot
 * @param {string} scriptKey
 * @param {{ keep?: number, days?: number, dryRun?: boolean }} [opts]
 * @returns {{ deleted: Array<{ seq: number, freedBytes: number }>, kept: number, dryRun: boolean }}
 */
function pruneRuns(outRoot, scriptKey, opts) {
  const root = String(outRoot == null ? '' : outRoot).trim();
  if (!root || !path.isAbsolute(root)) throw usageError('输出根目录必须是非空绝对路径');
  const key = String(scriptKey == null ? '' : scriptKey);
  if (!SCRIPT_KEY_RE.test(key)) throw usageError('scriptKey 非法');
  const o = opts && typeof opts === 'object' ? opts : {};
  const dryRun = o.dryRun === true;
  let keep = 20;
  if (o.keep !== undefined && o.keep !== null) {
    const raw = Number(o.keep);
    if (Number.isFinite(raw)) keep = Math.min(1000, Math.max(1, Math.floor(raw)));
  }
  let days = null;
  if (o.days !== undefined && o.days !== null) {
    if (typeof o.days !== 'number' || !Number.isFinite(o.days) || o.days < 1) throw usageError('days 必须是 ≥1 的数字');
    days = o.days;
  }
  const scriptRoot = path.resolve(root, key);
  const base = scriptRoot + path.sep;
  // 有效记录：run.json 可读、是对象、schema 不高于当前版本、目录位于 scriptRoot 下
  const valid = scanRunDirs(scriptRoot).filter((d) => d && d.record && typeof d.record === 'object' && !Array.isArray(d.record)
    && !(Number.isFinite(Number(d.record.schema)) && Number(d.record.schema) > SCHEMA)
    && d.dir.startsWith(base));
  // 最近 keep 个受保护（按 seq 降序，稳定）
  const ordered = valid.slice().sort((a, b) => b.seq - a.seq);
  const keepSet = new Set(ordered.slice(0, keep).map((d) => d.seq));
  const nowMs = Date.now();
  const DAY_MS = 24 * 60 * 60 * 1000;
  /** @type {Array<{ seq: number, freedBytes: number }>} */
  const deleted = [];
  for (const d of ordered) {
    if (keepSet.has(d.seq)) continue;
    if (days != null) {
      const ts = Date.parse(String(d.record.endedAt || d.record.startedAt || ''));
      const ageMs = Number.isFinite(ts) ? (nowMs - ts) : Infinity; // 时间缺失/非法视为很旧
      if (ageMs < days * DAY_MS) continue; // 未满 days 天：保留
    }
    const art = d.record.artifacts && typeof d.record.artifacts === 'object' ? d.record.artifacts : {};
    const recorded = d.record.saved === true || ARTIFACT_KEYS.some((k) => String(art[k] == null ? '' : art[k]).trim() !== '');
    const bytes = artifactBytesIn(d.dir);
    if (!recorded && bytes === 0) continue; // 已无制品（已清过 / 本来就没存）→ 不重复列入，幂等
    if (dryRun) {
      deleted.push({ seq: d.seq, freedBytes: bytes });
      continue;
    }
    const res = clearArtifactsCore(d.dir);
    if (res && res.record) deleted.push({ seq: d.seq, freedBytes: res.freedBytes });
  }
  deleted.sort((a, b) => a.seq - b.seq);
  return { deleted, kept: valid.length - deleted.length, dryRun };
}

module.exports = {
  SCHEMA,
  SEQ_MAX_RETRY,
  RUN_STATUSES,
  pad3,
  safeBase,
  pathHash,
  scriptKeyOf,
  scriptRootOf,
  readIndex,
  writeIndex,
  maxExistingSeq,
  allocateSeq,
  runLayout,
  writeRunJson,
  readRunJson,
  buildRunRecord,
  newRunId,
  isValidRunId,
  sha256File,
  listRunRecords,
  updateRunJson,
  lockBaseline,
  toHistoryRecord,
  reconcileRunning,
  findRunById,
  migrateLegacyHistory,
  deleteRun,
  clearRunArtifacts,
  pruneRuns,
};
