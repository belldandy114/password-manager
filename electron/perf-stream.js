'use strict';

/**
 * 流式 I/O 原语 + jtl 聚合（M3-A，契约 §1.5）。
 *
 * 纯 Node：不 require electron，不依赖 perf-env / perf-store / perf-runner（只复用 jmeter-args 的
 * 行级解析 parseJtlHeader / parseJtlRow / parseSummary 与表格约定的口径，保证与 parseJtl / computeMetrics 对拍）。
 * 允许碰 fs 的只有 createLogSink 与 aggregateJtlFile；其余是纯内存原语。
 *
 * 聚合口径（§1.5.1）：
 *  - pass 1（单遍、内存有界）：readline 逐行 → parseJtlRow → 累加 samples/errors/Σelapsed、durations（Float64Array 2× 扩容）、
 *    tsMin/tsMax、errorCodeCounts、按 label 计数（最多跟踪 MAX_LABEL_TRACK=1000 个不同 label，超出并入 (其他) / (其他#) 并置
 *    labelsCapped）、firstFailure、rows 闸门；
 *  - pass 2（仅 labels!==false 且 pass 1 成功）：只为 top ≤100 个 label 再读一遍文件收集 elapsed → 算各 label p90/errorPct。
 *  - 与 computeMetrics 的 parity 在 labelsCapped===false 时逐字段相等；labelsCapped===true 时按契约唯一偏差：
 *    byLabel 的候选集是「前 1000 个被见到的 label + (其他)」, truncated=true, truncatedReason='labels'。
 */

const fs = require('fs');
const readline = require('readline');
const { parseJtlHeader, parseJtlRow, parseSummary } = require('./jmeter-args');

const MAX_LOG_LINES = 4000;
const MAX_IPC_BATCH = 200;
const IPC_BATCH_MS = 150;
const MAX_LINE_BYTES = 8192;
const MAX_LOG_FILE_BYTES = 100 * 1024 * 1024;
const MAX_JTL_BYTES = 256 * 1024 * 1024;
const MAX_JTL_ROWS = 2000000;
const TRUNC_SUFFIX = '…[truncated]';
const MAX_LABEL_TRACK = 1000;

/** byLabel 最多返回多少个接口（与 computeMetrics 的 MAX_BY_LABEL 一致） */
const MAX_BY_LABEL = 100;

// ---------------------------------------------------------------- 行切分

/**
 * 若 UTF-8 字节序列在尾部被切断（末尾是未完成的 lead byte + continuation），回退到字符边界。
 * @param {Buffer} buf
 * @returns {Buffer}
 */
function trimUtf8Tail(buf) {
  const end = buf.length;
  if (!end) return buf;
  let cont = 0;
  let i = end - 1;
  while (i >= 0 && cont < 3 && (buf[i] & 0xc0) === 0x80) { cont += 1; i -= 1; }
  if (i < 0) return buf;
  const lead = buf[i];
  let need = 0;
  if ((lead & 0x80) === 0) need = 1;
  else if ((lead & 0xe0) === 0xc0) need = 2;
  else if ((lead & 0xf0) === 0xe0) need = 3;
  else if ((lead & 0xf8) === 0xf0) need = 4;
  else return buf;
  const have = cont + 1;
  if (have < need) return buf.subarray(0, i);
  return buf;
}

/**
 * 按 0x0a 切字节行；单行超过 MAX_LINE_BYTES(8192) 字节时保留前 8192 字节（在 UTF-8 字符边界处截），
 * 解码后追加 TRUNC_SUFFIX，该行剩余字节丢弃到下一个 0x0a。换行前的 CR 会被去掉（CRLF / decodeOutputLine 口径）。
 * @param {(bytes: Uint8Array) => string} [decode]
 */
function createLineSplitter(decode) {
  const dec = typeof decode === 'function' ? decode : (b) => Buffer.from(b).toString('utf8');
  let pending = Buffer.alloc(0);
  let truncated = false;
  let discarding = false;

  const reset = () => { pending = Buffer.alloc(0); truncated = false; discarding = false; };
  const decodeSafe = (bytes) => { try { return String(dec(bytes)); } catch { return ''; } };
  const append = (seg) => {
    if (!seg || !seg.length) return;
    if (truncated || discarding) return;
    if (pending.length + seg.length <= MAX_LINE_BYTES) {
      pending = Buffer.concat([pending, seg]);
      return;
    }
    const need = MAX_LINE_BYTES - pending.length;
    if (need > 0) pending = Buffer.concat([pending, seg.subarray(0, need)]);
    truncated = true;
    discarding = true;
  };
  const emitTruncated = () => {
    const prefix = trimUtf8Tail(pending);
    const text = decodeSafe(prefix) + TRUNC_SUFFIX;
    reset();
    return text;
  };

  /** @param {Buffer | Uint8Array | string} chunk */
  const push = (chunk) => {
    /** @type {string[]} */
    const out = [];
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk == null ? '' : chunk);
    let pos = 0;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      if (nl === -1) {
        append(buf.subarray(pos));
        break;
      }
      const seg = buf.subarray(pos, nl);
      if (!discarding && !truncated) append(seg);
      if (truncated) {
        out.push(emitTruncated());
      } else {
        let lineBytes = pending;
        reset();
        if (lineBytes.length > 0 && lineBytes[lineBytes.length - 1] === 0x0d) {
          lineBytes = lineBytes.subarray(0, lineBytes.length - 1);
        }
        out.push(decodeSafe(lineBytes));
      }
      pos = nl + 1;
    }
    return out;
  };

  const end = () => {
    /** @type {string[]} */
    const out = [];
    if (truncated) {
      out.push(emitTruncated());
    } else if (pending.length > 0) {
      let b = pending;
      reset();
      if (b.length > 0 && b[b.length - 1] === 0x0d) b = b.subarray(0, b.length - 1);
      out.push(decodeSafe(b));
    } else {
      reset();
    }
    return out;
  };

  return { push, end };
}

// ---------------------------------------------------------------- 日志落盘

/**
 * 日志落盘（append、按行）：总字节达 maxBytes 时写一行截断提示后停止追加；写失败只记录不抛。
 * @param {string} filePath
 * @param {{ maxBytes?: number, redact?: (s: string) => string }} [opts]
 */
function createLogSink(filePath, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const maxBytes = typeof o.maxBytes === 'number' && Number.isFinite(o.maxBytes) && o.maxBytes >= 0
    ? o.maxBytes
    : MAX_LOG_FILE_BYTES;
  const redact = typeof o.redact === 'function' ? o.redact : null;
  const NOTICE = '[perf] 日志已截断（达到 100 MB 上限）';

  let stream = null;
  try {
    stream = fs.createWriteStream(String(filePath || ''), { flags: 'a' });
    stream.on('error', () => { /* 写失败只记录不抛（不让日志把压测弄失败） */ });
  } catch {
    stream = null;
  }
  let written = 0;
  let truncatedFlag = false;
  let stopped = false;
  /** @type {Promise<void> | null} */
  let ended = null;

  const rawWrite = (text) => {
    if (!stream || stopped) return false;
    try {
      stream.write(text);
      return true;
    } catch {
      stopped = true;
      return false;
    }
  };

  /** @param {string} line */
  const write = (line) => {
    if (truncatedFlag || ended || stopped) return;
    let s = String(line == null ? '' : line);
    if (redact) {
      try { s = String(redact(s)); } catch { /* 脱敏失败保留原行 */ }
    }
    const text = s + '\n';
    const bytes = Buffer.byteLength(text, 'utf8');
    if (written + bytes <= maxBytes) {
      if (rawWrite(text)) written += bytes;
      return;
    }
    const noticeText = NOTICE + '\n';
    if (rawWrite(noticeText)) written += Buffer.byteLength(noticeText, 'utf8');
    truncatedFlag = true;
  };

  const end = () => {
    if (ended) return ended;
    ended = new Promise((resolve) => {
      if (!stream) { resolve(); return; }
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      try {
        stream.once('finish', fin);
        stream.once('close', fin);
        stream.once('error', fin);
        stream.end(() => fin());
      } catch {
        fin();
      }
    });
    return ended;
  };

  return { write, end, bytesWritten: () => written, truncated: () => truncatedFlag };
}

// ---------------------------------------------------------------- IPC 日志批

/**
 * 日志批量节流：每 batchMs(150ms) 或累计达 maxLines(200) 触发 emit（全局限速 ≤ 1 批 / batchMs，
 * 150ms → 6.67 批/秒 < 10）；同一窗口超过 maxLines 的行丢弃并累加到 omitted；flush() 同步吐尽；stop() 取消计时器。
 * @param {{ emit: (batch: { lines: any[], omitted: number }) => void, batchMs?: number, maxLines?: number,
 *   now?: () => number, setTimer?: (fn: () => void, ms: number) => any, clearTimer?: (h: any) => void }} opts
 */
function createLogBatcher(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const emit = typeof o.emit === 'function' ? o.emit : () => {};
  const batchMs = typeof o.batchMs === 'number' && o.batchMs > 0 ? o.batchMs : IPC_BATCH_MS;
  const maxLines = typeof o.maxLines === 'number' && o.maxLines >= 1 ? Math.floor(o.maxLines) : MAX_IPC_BATCH;
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const setTimer = typeof o.setTimer === 'function' ? o.setTimer : (fn, ms) => setTimeout(fn, ms);
  const clearTimer = typeof o.clearTimer === 'function' ? o.clearTimer : (h) => clearTimeout(h);

  /** @type {any[]} */
  let pending = [];
  let omitted = 0;
  /** @type {any} */
  let timer = null;
  let lastEmitAt = -Infinity;
  let stopped = false;

  const cancelTimer = () => {
    if (timer !== null) {
      try { clearTimer(timer); } catch { /* ignore */ }
      timer = null;
    }
  };
  const doEmit = () => {
    cancelTimer();
    if (!pending.length && !omitted) return;
    const lines = pending;
    const om = omitted;
    pending = [];
    omitted = 0;
    lastEmitAt = now();
    emit({ lines, omitted: om });
  };
  const armTimer = () => {
    if (timer !== null || stopped) return;
    timer = setTimer(() => { timer = null; doEmit(); }, batchMs);
  };

  /** @param {any} entry */
  const push = (entry) => {
    if (stopped) return;
    if (pending.length >= maxLines) {
      omitted += 1;
      armTimer();
      return;
    }
    pending.push(entry);
    armTimer();
    if (pending.length >= maxLines) {
      // 达到满批：若距上次 emit 已满一个 batchMs 则立即吐出（全局限速 ≤ 1 批 / batchMs）；
      // 否则保持满批、后续多出的行记 omitted，等计时器/flush 一起吐出。
      if (now() - lastEmitAt >= batchMs) doEmit();
    }
  };
  const flush = () => { if (!stopped) doEmit(); };
  const stop = () => { stopped = true; cancelTimer(); pending = []; omitted = 0; };

  return { push, flush, stop };
}

// ---------------------------------------------------------------- 环形缓冲（Node 侧）

/**
 * 环形缓冲：保留最近 max(默认 MAX_LOG_LINES=4000) 行；omitted 累计被挤出的行数；lines() 返回副本。
 * @param {number} [max]
 */
function createRingBuffer(max) {
  const cap = typeof max === 'number' && Number.isFinite(max) && max >= 1 ? Math.floor(max) : MAX_LOG_LINES;
  const slot = new Array(cap);
  let head = 0;
  let size = 0;
  let dropped = 0;
  return {
    /** @param {string} line */
    push(line) {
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
    lines() {
      const out = [];
      for (let i = 0; i < size; i++) out.push(slot[(head + i) % cap]);
      return out;
    },
    omitted() { return dropped; },
    clear() { head = 0; size = 0; dropped = 0; },
  };
}

// ---------------------------------------------------------------- summary 收集

/** 逐行喂 parseSummary，记住最近一次非空结果（替代「把 4000 行 join 起来再 parse」） */
function createSummaryCollector() {
  /** @type {any} */
  let last = null;
  return {
    /** @param {string} line */
    push(line) {
      let s = null;
      try { s = parseSummary(String(line == null ? '' : line)); } catch { s = null; }
      if (s) last = s;
      return s || null;
    },
    latest() { return last; },
  };
}

// ---------------------------------------------------------------- jtl 聚合

function rankOf(sorted, p) {
  const n = sorted.length;
  if (!n) return 0;
  return sorted[Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1))];
}

function bytesOmitted(maxBytes) {
  const msg = maxBytes === MAX_JTL_BYTES
    ? '文件太大（> 256 MB），请改用 JMeter HTML 报告'
    : `文件太大（> ${maxBytes} 字节），请改用 JMeter HTML 报告`;
  return { ok: false, omitted: { reason: 'bytes' }, message: msg };
}

function rowsOmitted(maxRows) {
  return {
    ok: false,
    omitted: { reason: 'rows' },
    message: `样本行数超过上限（> ${maxRows} 行），请改用 JMeter HTML 报告`,
  };
}

function unparsable(message) {
  return { ok: false, omitted: { reason: 'unparsable' }, message };
}

function newAggState(labelsEnabled) {
  return {
    labelsEnabled,
    header: null,
    rows: 0,
    errors: 0,
    sumElapsed: 0,
    /** @type {Float64Array | null} */
    durations: new Float64Array(1024),
    durLen: 0,
    tsMin: Infinity,
    tsMax: -Infinity,
    tsCount: 0,
    /** @type {Map<string, number>} */
    errorCodes: new Map(),
    /** @type {Map<string, { samples: number, errors: number }>} */
    labelMap: new Map(),
    overflowKey: '',
    /** @type {{ samples: number, errors: number } | null} */
    overflow: null,
    labelsCapped: false,
    /** @type {{ label: string, code: string } | null} */
    firstFailure: null,
  };
}

function labelEntryOf(state, label) {
  const key = String(label == null ? '' : label);
  const existing = state.labelMap.get(key);
  if (existing) return existing;
  if (state.labelMap.size < MAX_LABEL_TRACK) {
    const e = { samples: 0, errors: 0 };
    state.labelMap.set(key, e);
    return e;
  }
  state.labelsCapped = true;
  if (!state.overflowKey) {
    let k = '(其他)';
    let n = 1;
    while (state.labelMap.has(k)) { k = `(其他${'#'.repeat(n)})`; n += 1; }
    state.overflowKey = k;
  }
  if (!state.overflow) state.overflow = { samples: 0, errors: 0 };
  return state.overflow;
}

/** 累加一行；返回 false 表示 rows 闸门命中（下一行将超过 maxRows） */
function accumulateRow(state, row, maxRows) {
  if (state.rows >= maxRows) return false;
  state.rows += 1;
  const elapsed = row.elapsed;
  state.sumElapsed += elapsed;
  let arr = state.durations;
  if (!arr) { arr = new Float64Array(1024); state.durations = arr; }
  if (state.durLen >= arr.length) {
    const next = new Float64Array(arr.length * 2);
    next.set(arr);
    state.durations = next;
    arr = next;
  }
  arr[state.durLen] = elapsed;
  state.durLen += 1;
  if (!row.ok) {
    state.errors += 1;
    const code = row.code || 'ERR';
    state.errorCodes.set(code, (state.errorCodes.get(code) || 0) + 1);
    if (!state.firstFailure) state.firstFailure = { label: row.label, code: row.code };
  }
  if (row.ts) {
    state.tsCount += 1;
    if (row.ts < state.tsMin) state.tsMin = row.ts;
    if (row.ts > state.tsMax) state.tsMax = row.ts;
  }
  if (state.labelsEnabled) {
    const entry = labelEntryOf(state, row.label);
    entry.samples += 1;
    if (!row.ok) entry.errors += 1;
  }
  return true;
}

/** 单遍累加 → 统计与分位（就地排序 Float64Array 视图，不复制整份）；调用后释放 durations 缓冲 */
function computePass1Summary(state) {
  const samples = state.rows;
  const errors = state.errors;
  const arr = state.durations || new Float64Array(0);
  const sorted = arr.subarray(0, state.durLen);
  sorted.sort();
  const sum = state.sumElapsed;
  const errorPct = Number(((errors / samples) * 100).toFixed(2));
  const avg = Math.round(sum / samples);
  const min = sorted[0];
  const max = sorted[samples - 1];
  const p50 = rankOf(sorted, 50);
  const p90 = rankOf(sorted, 90);
  const p95 = rankOf(sorted, 95);
  const p99 = rankOf(sorted, 99);
  const spanMs = state.tsCount > 1 ? state.tsMax - state.tsMin : 0;
  const tps = spanMs > 0 ? Number((samples / (spanMs / 1000)).toFixed(2)) : 0;
  let topErrorCode = null;
  if (state.errorCodes.size) {
    const entries = [...state.errorCodes.entries()].sort((a, b) => b[1] - a[1]);
    topErrorCode = { code: entries[0][0], count: entries[0][1] };
  }
  return { samples, errors, errorPct, avg, min, max, p50, p90, p95, p99, spanMs, tps, topErrorCode };
}

/** 选出 byLabel 的候选 top ≤100（排序口径与 computeMetrics 一致：errors desc → samples desc → label asc） */
function chooseTopGroups(state) {
  const all = [];
  if (state.labelsEnabled) {
    for (const [label, e] of state.labelMap) all.push({ label, samples: e.samples, errors: e.errors });
    if (state.overflow && state.overflowKey) {
      all.push({ label: state.overflowKey, samples: state.overflow.samples, errors: state.overflow.errors });
    }
  }
  all.sort((a, b) => (b.errors - a.errors) || (b.samples - a.samples) || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  const chosen = all.slice(0, MAX_BY_LABEL).map((g) => ({ label: g.label, samples: g.samples, errors: g.errors, elapsed: [] }));
  return { allCount: all.length, chosen };
}

/** pass 2 的行访问器：只为 top 候选 label 收集 elapsed（超出追踪集的 label 归到 overflow） */
function makeRowCollector(state, chosen) {
  const byLabel = new Map();
  for (const g of chosen) byLabel.set(g.label, g);
  const overflowKey = state.overflowKey;
  const labelsCapped = state.labelsCapped;
  const labelMap = state.labelMap;
  /** @param {any} row */
  return (row) => {
    let g = byLabel.get(row.label);
    if (!g) {
      if (labelsCapped && overflowKey && !labelMap.has(row.label)) g = byLabel.get(overflowKey);
    }
    if (g) g.elapsed.push(row.elapsed);
  };
}

function buildResult(state, summary, allCount, chosen) {
  const byLabel = chosen.map((g) => {
    const arr = g.elapsed;
    arr.sort((a, b) => a - b);
    const samples = g.samples;
    const errors = g.errors;
    return {
      label: g.label,
      samples,
      errors,
      errorPct: samples ? Number(((errors / samples) * 100).toFixed(2)) : 0,
      p90: rankOf(arr, 90),
    };
  });
  const truncated = state.labelsCapped ? true : allCount > byLabel.length;
  const metrics = {
    samples: summary.samples,
    errors: summary.errors,
    errorPct: summary.errorPct,
    avg: summary.avg,
    min: summary.min,
    max: summary.max,
    p50: summary.p50,
    p90: summary.p90,
    p95: summary.p95,
    p99: summary.p99,
    spanMs: summary.spanMs,
    tps: summary.tps,
    byLabel,
    truncated,
    ...(truncated ? { truncatedReason: 'labels' } : {}),
  };
  const stats = {
    samples: summary.samples,
    errors: summary.errors,
    errorPct: summary.errorPct,
    avg: summary.avg,
    min: summary.min,
    max: summary.max,
    p90: summary.p90,
    p95: summary.p95,
    p99: summary.p99,
    wallMs: summary.spanMs,
    tps: summary.tps,
    topErrorCode: summary.topErrorCode,
  };
  return { ok: true, rows: summary.samples, stats, metrics, firstFailure: state.firstFailure, labelsCapped: !!state.labelsCapped };
}

function makeProgressReporter(onProgress, now) {
  let lastAt = -Infinity;
  let linesSeen = 0;
  let bytesSeen = 0;
  return {
    tick(line) {
      linesSeen += 1;
      bytesSeen += Buffer.byteLength(line, 'utf8') + 1;
      if (!onProgress) return;
      const t = now();
      if (t - lastAt < 100) return;
      lastAt = t;
      try { onProgress({ lines: linesSeen, bytes: bytesSeen }); } catch { /* ignore */ }
    },
    finish() {
      if (!onProgress) return;
      try { onProgress({ lines: linesSeen, bytes: bytesSeen }); } catch { /* ignore */ }
    },
  };
}

/**
 * 流式聚合一个 .jtl 文件（stat 大小闸门 → readline 单遍累加 → pass 2 只为 top≤100 label 再读一遍算 p90/errorPct）。
 * @param {string} filePath
 * @param {{ maxBytes?: number, maxRows?: number, labels?: boolean, onProgress?: (p: { lines: number, bytes: number }) => void,
 *   signal?: AbortSignal, now?: () => number }} [opts]
 */
async function aggregateJtlFile(filePath, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const maxBytes = typeof o.maxBytes === 'number' && Number.isFinite(o.maxBytes) && o.maxBytes >= 0 ? o.maxBytes : MAX_JTL_BYTES;
  const maxRows = typeof o.maxRows === 'number' && Number.isFinite(o.maxRows) && o.maxRows >= 1 ? Math.floor(o.maxRows) : MAX_JTL_ROWS;
  const labelsEnabled = o.labels !== false;
  const onProgress = typeof o.onProgress === 'function' ? o.onProgress : null;
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const signal = o.signal || null;
  const fpath = String(filePath || '');

  let stat;
  try {
    stat = await fs.promises.stat(fpath);
  } catch (e) {
    return unparsable(`无法读取 jtl：${String((e && /** @type {any} */ (e).message) || e)}`);
  }
  if (!stat.isFile()) return unparsable('不是 JMeter .jtl（路径不是文件）');
  if (stat.size > maxBytes) return bytesOmitted(maxBytes);

  const state = newAggState(labelsEnabled);
  const prog = makeProgressReporter(onProgress, now);
  let badHeader = false;
  let rowsGate = false;
  let aborted = false;

  const input = fs.createReadStream(fpath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      if (signal && signal.aborted) { aborted = true; break; }
      const line = String(rawLine);
      prog.tick(line);
      if (!line.trim()) continue;
      if (!state.header) {
        const h = parseJtlHeader(line);
        if (!h) { badHeader = true; break; }
        state.header = h;
        continue;
      }
      const parsed = parseJtlRow(line, state.header);
      if (!parsed) continue;
      if (!accumulateRow(state, parsed, maxRows)) { rowsGate = true; break; }
    }
  } catch (e) {
    try { rl.close(); } catch { /* ignore */ }
    try { input.destroy(); } catch { /* ignore */ }
    return unparsable(`读取 jtl 失败：${String((e && /** @type {any} */ (e).message) || e)}`);
  } finally {
    try { rl.close(); } catch { /* ignore */ }
    try { input.destroy(); } catch { /* ignore */ }
  }
  if (aborted) return unparsable('解析已取消');
  if (badHeader) return unparsable('不是 JMeter .jtl（表头缺少 elapsed/success 列）');
  if (rowsGate) return rowsOmitted(maxRows);
  if (state.rows === 0) return unparsable('不是 JMeter .jtl（没有有效样本行）');

  const summary = computePass1Summary(state);
  state.durations = null; // 释放 pass1 的排序缓冲，降低 pass2 的堆峰值
  const { allCount, chosen } = chooseTopGroups(state);
  prog.finish();

  if (chosen.length > 0) {
    const visit = makeRowCollector(state, chosen);
    const input2 = fs.createReadStream(fpath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
    const rl2 = readline.createInterface({ input: input2, crlfDelay: Infinity });
    let header2 = null;
    try {
      for await (const rawLine of rl2) {
        if (signal && signal.aborted) break;
        const line = String(rawLine);
        if (!line.trim()) continue;
        if (!header2) {
          header2 = parseJtlHeader(line);
          if (!header2) break;
          continue;
        }
        const parsed = parseJtlRow(line, header2);
        if (parsed) visit(parsed);
      }
    } catch { /* pass2 失败不影响主统计；对应 label 的 p90 用已收集部分 */ }
    finally {
      try { rl2.close(); } catch { /* ignore */ }
      try { input2.destroy(); } catch { /* ignore */ }
    }
  }

  return buildResult(state, summary, allCount, chosen);
}

/**
 * 同口径的内存版聚合（给 jmeter:analyze-jtl 与单测；小文件用）。
 * @param {string} text
 * @param {{ maxBytes?: number, maxRows?: number, labels?: boolean, onProgress?: (p: { lines: number, bytes: number }) => void,
 *   now?: () => number }} [opts]
 */
function aggregateJtlText(text, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const maxBytes = typeof o.maxBytes === 'number' && Number.isFinite(o.maxBytes) && o.maxBytes >= 0 ? o.maxBytes : MAX_JTL_BYTES;
  const maxRows = typeof o.maxRows === 'number' && Number.isFinite(o.maxRows) && o.maxRows >= 1 ? Math.floor(o.maxRows) : MAX_JTL_ROWS;
  const labelsEnabled = o.labels !== false;
  const onProgress = typeof o.onProgress === 'function' ? o.onProgress : null;
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const str = String(text == null ? '' : text);
  if (Buffer.byteLength(str, 'utf8') > maxBytes) return bytesOmitted(maxBytes);

  const lines = str.split(/\r?\n/);
  const state = newAggState(labelsEnabled);
  const prog = makeProgressReporter(onProgress, now);
  let badHeader = false;
  let rowsGate = false;
  for (const line of lines) {
    prog.tick(line);
    if (!line.trim()) continue;
    if (!state.header) {
      const h = parseJtlHeader(line);
      if (!h) { badHeader = true; break; }
      state.header = h;
      continue;
    }
    const parsed = parseJtlRow(line, state.header);
    if (!parsed) continue;
    if (!accumulateRow(state, parsed, maxRows)) { rowsGate = true; break; }
  }
  if (badHeader) return unparsable('不是 JMeter .jtl（表头缺少 elapsed/success 列）');
  if (rowsGate) return rowsOmitted(maxRows);
  if (state.rows === 0) return unparsable('不是 JMeter .jtl（没有有效样本行）');

  const summary = computePass1Summary(state);
  state.durations = null;
  const { allCount, chosen } = chooseTopGroups(state);
  prog.finish();

  if (chosen.length > 0) {
    const visit = makeRowCollector(state, chosen);
    let header2 = null;
    for (const line of lines) {
      if (!line.trim()) continue;
      if (!header2) {
        header2 = parseJtlHeader(line);
        if (!header2) break;
        continue;
      }
      const parsed = parseJtlRow(line, header2);
      if (parsed) visit(parsed);
    }
  }
  return buildResult(state, summary, allCount, chosen);
}

module.exports = {
  MAX_LOG_LINES,
  MAX_IPC_BATCH,
  IPC_BATCH_MS,
  MAX_LINE_BYTES,
  MAX_LOG_FILE_BYTES,
  MAX_JTL_BYTES,
  MAX_JTL_ROWS,
  TRUNC_SUFFIX,
  MAX_LABEL_TRACK,
  createLineSplitter,
  createLogSink,
  createLogBatcher,
  createRingBuffer,
  createSummaryCollector,
  aggregateJtlFile,
  aggregateJtlText,
};
