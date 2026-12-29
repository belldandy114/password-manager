'use strict';

/**
 * 压力测试「运行对比」规则纯函数层（M2-A，契约 §1.7 / §2.5）。
 *
 * 纯函数约定：compareRuns / pickBaseline / 渲染函数不碰 fs / 时钟 / 随机；
 * 时间（computedAt）与阈值由调用方传入。唯一允许读盘的是 loadCompareThresholds(<dataDir>/perf-compare.json)，
 * 读失败/损坏一律回落默认阈值，不抛。
 *
 * 判定顺序（R-07 / §2.5）：先判「能不能比」→ 再判逐指标「好不好」→ 最后给综合结论。
 * verdict 存 ASCII 枚举（improved/degraded/flat/mixed/not-comparable/invalid/no-baseline，裁定 B），
 * verdictLabel 给中文展示（提升/下降/基本持平/有升有降/不可比/无效/无基线）。
 * metrics.csv 列头按队长裁定 U-01：`指标名,本次,基线,Δ%` + UTF-8 BOM。
 */

const fs = require('fs');
const path = require('path');

const COMPARE_RULE_VERSION = 1;

const DEFAULT_THRESHOLDS = Object.freeze({
  noiseBandPct: 5,
  minSamples: 30,
  maxErrorPct: 1,
  sampleGapPct: 20,
  errorPpBand: 1,
});

/** 逐指标固定顺序（§2.5 deltas[].metric 顺序） */
const METRIC_ORDER = Object.freeze(['tps', 'samples', 'spanMs', 'avg', 'p50', 'p90', 'p95', 'p99', 'max', 'errors', 'errorPct']);

/** 指标方向：tps/samples/spanMs 越高越好；延迟与错误类越低越好 */
const METRIC_DIRECTIONS = Object.freeze({
  tps: 'higher', samples: 'higher', spanMs: 'higher',
  avg: 'lower', p50: 'lower', p90: 'lower', p95: 'lower', p99: 'lower', max: 'lower',
  errors: 'lower', errorPct: 'lower',
});

/** 负载参数一致性比较的字段顺序（threadsEffective/loopsEffective 走 override-ineffective 单独判） */
const PARAM_COMPARE_FIELDS = Object.freeze(['threads', 'loops', 'rampUpSec', 'durationSec', 'syncTimer', 'mode', 'extraArgsHash']);

const VERDICT_LABELS = Object.freeze({
  improved: '提升',
  degraded: '下降',
  flat: '基本持平',
  mixed: '有升有降',
  'not-comparable': '不可比',
  invalid: '无效',
  'no-baseline': '无基线',
});

const METRIC_LABELS = Object.freeze({
  tps: 'TPS', samples: '样本数', spanMs: '持续时间(ms)', avg: '平均(ms)',
  p50: 'P50(ms)', p90: 'P90(ms)', p95: 'P95(ms)', p99: 'P99(ms)', max: '最大(ms)',
  errors: '错误数', errorPct: '错误率(%)',
});

const STATUS_LABELS = Object.freeze({
  running: '运行中', success: '成功', failed: '失败', aborted: '中止', interrupted: '已中断', invalid: '无效',
});

// ---------------------------------------------------------------- 小工具

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function toFiniteNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** 保留两位小数（-0 归一为 0；非有限 → null） */
function round2(n) {
  const x = typeof n === 'number' ? n : Number(n);
  if (!Number.isFinite(x)) return null;
  const r = Math.round((x + (x >= 0 ? 1 : -1) * Number.EPSILON) * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

function pad3(n) {
  const num = Number(n);
  return String(Number.isFinite(num) ? num : 0).padStart(3, '0');
}

function clampNumber(v, def, min, max) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return def;
  return Math.min(max, Math.max(min, v));
}

/** 阈值归一：缺省/非法用默认值，clamp 到合理范围（loadCompareThresholds / opts.thresholds 共用） */
function normalizeThresholds(raw) {
  const r = isObj(raw) ? raw : {};
  return {
    noiseBandPct: clampNumber(r.noiseBandPct, DEFAULT_THRESHOLDS.noiseBandPct, 0, 100),
    minSamples: clampNumber(r.minSamples, DEFAULT_THRESHOLDS.minSamples, 1, Number.MAX_SAFE_INTEGER),
    maxErrorPct: clampNumber(r.maxErrorPct, DEFAULT_THRESHOLDS.maxErrorPct, 0, 100),
    sampleGapPct: clampNumber(r.sampleGapPct, DEFAULT_THRESHOLDS.sampleGapPct, 0, 100),
    errorPpBand: clampNumber(r.errorPpBand, DEFAULT_THRESHOLDS.errorPpBand, 0, 100),
  };
}

/** 读 <dataDir>/perf-compare.json；缺失/损坏/非对象回落默认。source：file（读到了有效对象）| default */
function loadCompareThresholds(dataDir) {
  let raw = null;
  try {
    const p = path.join(String(dataDir || ''), 'perf-compare.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (isObj(j)) {
      raw = isObj(j.thresholds) ? j.thresholds : j;
    }
  } catch {
    raw = null;
  }
  if (!raw) return { thresholds: normalizeThresholds(null), source: 'default' };
  return { thresholds: normalizeThresholds(raw), source: 'file' };
}

/** 取指标值：只认有限数字（容忍数字字符串）；缺/非法 → null */
function metricValue(rec, metric) {
  if (!isObj(rec) || !isObj(rec.metrics)) return null;
  return toFiniteNumber(rec.metrics[metric]);
}

/** 负载参数归一取值（按字段类型） */
function paramValue(rec, field) {
  const p = isObj(rec) && isObj(rec.params) ? rec.params : {};
  const v = p[field];
  if (field === 'rampUpSec' || field === 'durationSec') return v == null ? null : toFiniteNumber(v);
  if (field === 'syncTimer') return !!v;
  if (field === 'threads' || field === 'loops') { const n = toFiniteNumber(v); return n == null ? 0 : n; }
  if (field === 'mode' || field === 'extraArgsHash') return v == null ? '' : String(v);
  return v === undefined ? null : v;
}

/** 逐指标 delta（含 verdict better/worse/flat/na；errorPct 用百分点带） */
function buildDelta(metric, curVal, baseVal, thresholds) {
  const cur = curVal == null ? null : curVal;
  const base = baseVal == null ? null : baseVal;
  const hasBoth = cur !== null && base !== null;
  let deltaPct = null;
  let deltaPp = null;
  let verdict = 'na';
  if (hasBoth) {
    if (metric === 'errorPct') {
      deltaPp = round2(cur - base);
      deltaPct = base !== 0 ? round2(((cur - base) / base) * 100) : (cur === 0 ? 0 : null);
      if (deltaPp === null) verdict = 'na';
      else if (Math.abs(deltaPp) <= thresholds.errorPpBand) verdict = 'flat';
      else verdict = deltaPp > 0 ? 'worse' : 'better';
    } else {
      deltaPct = base !== 0 ? round2(((cur - base) / base) * 100) : (cur === 0 ? 0 : null);
      if (deltaPct === null) {
        // 基线 0 本次 > 0：不除零，按契约判 worse
        verdict = 'worse';
      } else if (Math.abs(deltaPct) <= thresholds.noiseBandPct) {
        verdict = 'flat';
      } else {
        const higherBetter = METRIC_DIRECTIONS[metric] === 'higher';
        if (deltaPct > 0) verdict = higherBetter ? 'better' : 'worse';
        else verdict = higherBetter ? 'worse' : 'better';
      }
    }
  }
  /** @type {any} */
  const d = { metric, baseline: base, current: cur, deltaPct };
  if (metric === 'errorPct') d.deltaPp = hasBoth ? (deltaPp == null ? null : deltaPp) : null;
  d.verdict = hasBoth ? verdict : 'na';
  return d;
}

/** metrics 完整性检查（返回子因：metrics-missing / metrics-omitted；完整则 []） */
function metricsSubcauses(rec) {
  const m = isObj(rec) ? rec.metrics : null;
  if (!isObj(m)) return ['metrics-missing'];
  if (m.omitted === true) return ['metrics-omitted'];
  for (const k of ['samples', 'errors', 'errorPct', 'avg', 'min', 'max', 'p50', 'p90', 'p95', 'p99', 'spanMs', 'tps']) {
    if (toFiniteNumber(m[k]) === null) return ['metrics-missing'];
  }
  return [];
}

function subcauseText(code, thresholds) {
  switch (code) {
    case 'status-not-success': return '本次运行状态非 success';
    case 'metrics-missing': return '本次指标缺失或不完整';
    case 'metrics-omitted': return '本次指标因超限被省略';
    case 'samples-below-min': return `本次样本数不足（<${thresholds.minSamples}）`;
    case 'baseline-status-not-success': return '基线运行状态非 success';
    case 'baseline-metrics-missing': return '基线指标缺失或不完整';
    case 'baseline-metrics-omitted': return '基线指标因超限被省略';
    case 'baseline-samples-below-min': return `基线样本数不足（<${thresholds.minSamples}）`;
    case 'baseline-metrics-source': return '基线指标来源不是 jtl';
    default: return code;
  }
}

function fmtPctText(name, d) {
  if (!d || d.deltaPct === null || d.deltaPct === undefined) return `${name} —`;
  const n = Number(d.deltaPct);
  if (!Number.isFinite(n)) return `${name} —`;
  if (n === 0) return `${name} 持平`;
  return `${name} ${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function fmtErrText(d, errDegraded, maxErrorPct) {
  if (!d) return '错误率 —';
  if (d.deltaPp === null || d.deltaPp === undefined) return '错误率 —';
  const pp = Number(d.deltaPp);
  if (!Number.isFinite(pp)) return '错误率 —';
  const from = d.baseline == null ? '—' : String(d.baseline);
  const to = d.current == null ? '—' : String(d.current);
  const ppTxt = `${pp > 0 ? '+' : ''}${pp.toFixed(2)}pp`;
  if (errDegraded && d.verdict === 'flat' && d.current != null && Number(d.current) > maxErrorPct) {
    return `错误率 ${from}% → ${to}%（${ppTxt}，超过上限 ${maxErrorPct}%）`;
  }
  if (pp === 0 || d.verdict === 'flat') return '错误率持平';
  return `错误率 ${from}% → ${to}%（${ppTxt}）`;
}

function buildComparableReason(verdict, baseline, by, errDegraded, thresholds) {
  const ref = baseline && baseline.seq != null ? ` #${pad3(baseline.seq)}` : '';
  const tpsText = fmtPctText('TPS', by.tps);
  const p95Text = fmtPctText('P95', by.p95);
  const errText = fmtErrText(by.errorPct, errDegraded, thresholds.maxErrorPct);
  if (verdict === 'degraded' && errDegraded) {
    return `较基线${ref}：${errText}，${tpsText}，${p95Text}`;
  }
  return `较基线${ref}：${tpsText}，${p95Text}，${errText}`;
}

function buildIncomparableReason(verdict, baseline, reasons, paramsDiff, thresholds) {
  if (verdict === 'no-baseline') return '无基线：没有可比较的历史运行';
  const ref = baseline && baseline.seq != null ? `（基线 #${pad3(baseline.seq)}）` : '';
  const parts = [];
  for (const r of reasons) {
    if (!r || !r.code) continue;
    if (r.code === 'script-changed') {
      parts.push('脚本已变更（script-changed）');
    } else if (r.code === 'params-changed') {
      const diffs = Array.isArray(paramsDiff) ? paramsDiff : [];
      const txt = diffs.map((d) => `${d.field} ${String(d.baseline)}→${String(d.current)}`).join('，');
      parts.push(`负载参数不一致：${txt}（params-changed）`);
    } else if (r.code === 'override-ineffective') {
      parts.push('覆盖参数未生效（override-ineffective）');
    } else if (r.code === 'invalid-run') {
      for (const f of Array.isArray(r.fields) ? r.fields : []) {
        const txt = subcauseText(f, thresholds);
        if (txt && !parts.includes(txt)) parts.push(txt);
      }
    } else if (r.code === 'metrics-source') {
      parts.push('指标来源不是 jtl（metrics-source）');
    } else {
      parts.push(String(r.code));
    }
  }
  const head = verdict === 'invalid' ? '本次运行无效' : '不可比';
  return `${head}${ref}：${parts.join('；')}`;
}

/**
 * 对比两次运行（纯函数，同输入同输出）。
 * @param {any} current 本次 RunRecord
 * @param {any} baseline 基线 RunRecord | null
 * @param {{ thresholds?: any, baselineLocked?: boolean, baselineFallback?: boolean, computedAt?: string }} [opts]
 */
function compareRuns(current, baseline, opts) {
  const cur = isObj(current) ? current : {};
  const base = isObj(baseline) ? baseline : null;
  const o = isObj(opts) ? opts : {};
  const thresholds = normalizeThresholds(o.thresholds);
  const computedAt = o.computedAt != null ? String(o.computedAt) : String(cur.endedAt || '');

  const deltas = METRIC_ORDER.map((m) => buildDelta(m, metricValue(cur, m), metricValue(base, m), thresholds));
  const by = {};
  for (const d of deltas) by[d.metric] = d;

  const reasons = [];
  const warnings = [];
  /** @type {Array<{field:string,baseline:any,current:any}> | null} */
  let paramsDiff = null;
  let curFields = [];
  let baseFields = [];
  let baseSourceBad = false;

  if (!base) {
    reasons.push({ code: 'no-baseline' });
  } else {
    // 2) 同一脚本（hash 任一为空视为不等）
    const curHash = String((isObj(cur.script) && cur.script.hash) || '');
    const baseHash = String((isObj(base.script) && base.script.hash) || '');
    if (!curHash || !baseHash || curHash !== baseHash) reasons.push({ code: 'script-changed' });

    // 3) 负载参数逐项比较
    const fields = [];
    const diffs = [];
    for (const f of PARAM_COMPARE_FIELDS) {
      const bv = paramValue(base, f);
      const cv = paramValue(cur, f);
      if (bv !== cv) {
        fields.push(f);
        diffs.push({ field: f, baseline: bv, current: cv });
      }
    }
    if (fields.length) {
      reasons.push({ code: 'params-changed', fields });
      paramsDiff = diffs;
    }

    // 4) 覆盖是否生效（只看本次）
    const cp = isObj(cur.params) ? cur.params : {};
    if (cp.threadsEffective === false || cp.loopsEffective === false) {
      reasons.push({ code: 'override-ineffective' });
    }

    // 5) 本次有效性
    if (cur.status !== 'success') curFields.push('status-not-success');
    for (const c of metricsSubcauses(cur)) if (!curFields.includes(c)) curFields.push(c);
    const curMetricsOk = isObj(cur.metrics) && cur.metrics.omitted !== true;
    const curSamples = metricValue(cur, 'samples');
    if (curMetricsOk && curSamples !== null && curSamples < thresholds.minSamples) curFields.push('samples-below-min');
    if (curFields.length) reasons.push({ code: 'invalid-run', fields: curFields });

    // 6) 基线侧同样要求（子因带 baseline- 前缀）
    if (base.status !== 'success') baseFields.push('baseline-status-not-success');
    for (const c of metricsSubcauses(base)) {
      const code = 'baseline-' + c;
      if (!baseFields.includes(code)) baseFields.push(code);
    }
    const baseMetricsOk = isObj(base.metrics) && base.metrics.omitted !== true;
    const baseSamples = metricValue(base, 'samples');
    if (baseMetricsOk && baseSamples !== null && baseSamples < thresholds.minSamples) baseFields.push('baseline-samples-below-min');
    if (baseFields.length) reasons.push({ code: 'invalid-run', fields: baseFields });

    // metricsSource：console / legacy / '' 都不是 jtl（不可比；不伪造指标）
    const curSource = String(cur.metricsSource || '');
    const baseSource = String(base.metricsSource || '');
    baseSourceBad = baseSource !== 'jtl';
    if (curSource !== 'jtl' || baseSourceBad) reasons.push({ code: 'metrics-source' });
  }

  const comparable = reasons.length === 0;

  // 非阻断 warnings（只在有基线时评估）
  if (base) {
    const cp = isObj(cur.params) ? cur.params : {};
    const bp = isObj(base.params) ? base.params : {};
    const curJm = String(cp.jmeterVersion || '');
    const baseJm = String(bp.jmeterVersion || '');
    const curJava = toFiniteNumber(cp.javaMajor) || 0;
    const baseJava = toFiniteNumber(bp.javaMajor) || 0;
    const envParts = [];
    if (curJm !== baseJm) envParts.push(`JMeter ${baseJm || '未知'}→${curJm || '未知'}`);
    if (curJava !== baseJava) envParts.push(`Java ${baseJava || '未知'}→${curJava || '未知'}`);
    if (envParts.length) warnings.push({ code: 'env-changed', detail: envParts.join('；') });

    const cs = metricValue(cur, 'samples');
    const bs = metricValue(base, 'samples');
    if (cs !== null && bs !== null && bs > 0) {
      const gap = round2((Math.abs(cs - bs) / bs) * 100);
      if (gap !== null && gap > thresholds.sampleGapPct) {
        warnings.push({ code: 'sample-gap', detail: `样本量差异 ${gap}%（>${thresholds.sampleGapPct}%）` });
      }
    }
  }

  let verdict = 'not-comparable';
  let verdictReason = '';

  if (comparable) {
    const tps = by.tps;
    const p90 = by.p90;
    const p95 = by.p95;
    const err = by.errorPct;
    const curErr = metricValue(cur, 'errorPct');
    const baseErr = metricValue(base, 'errorPct');
    const errDegraded = err.verdict === 'worse'
      || (curErr !== null && curErr > thresholds.maxErrorPct && (baseErr === null || curErr > baseErr));
    const okLatency = (d) => d.verdict === 'better' || d.verdict === 'flat';
    if (errDegraded) {
      verdict = 'degraded';
    } else if ((err.verdict === 'better' || err.verdict === 'flat') && tps.verdict === 'better' && okLatency(p90) && okLatency(p95)) {
      verdict = 'improved';
    } else if (tps.verdict === 'worse' || p90.verdict === 'worse' || p95.verdict === 'worse') {
      verdict = 'degraded';
    } else if (tps.verdict === 'flat' && p95.verdict === 'flat' && err.verdict === 'flat') {
      verdict = 'flat';
    } else {
      verdict = 'mixed';
    }
    verdictReason = buildComparableReason(verdict, base, by, errDegraded, thresholds);
  } else {
    const hasNoBaseline = reasons.some((r) => r.code === 'no-baseline');
    if (hasNoBaseline) {
      verdict = 'no-baseline';
    } else {
      const scriptChanged = reasons.some((r) => r.code === 'script-changed');
      const paramsChanged = reasons.some((r) => r.code === 'params-changed');
      const overrideBad = reasons.some((r) => r.code === 'override-ineffective');
      if (curFields.length > 0 && baseFields.length === 0 && !scriptChanged && !paramsChanged && !overrideBad && !baseSourceBad) {
        verdict = 'invalid';
      } else {
        verdict = 'not-comparable';
      }
    }
    verdictReason = buildIncomparableReason(verdict, base, reasons, paramsDiff, thresholds);
  }

  /** @type {any} */
  const snap = {
    ruleVersion: COMPARE_RULE_VERSION,
    computedAt,
    thresholds,
    baselineRunId: base ? (base.runId != null ? String(base.runId) : null) : null,
    baselineSeq: base && base.seq != null && Number.isFinite(Number(base.seq)) ? Number(base.seq) : null,
    baselineLocked: !!o.baselineLocked,
    baselineFallback: !!o.baselineFallback,
    comparable,
    reasons,
    warnings,
    verdict,
    verdictLabel: VERDICT_LABELS[verdict] || verdict,
    verdictReason,
    deltas,
  };
  if (paramsDiff) snap.paramsDiff = paramsDiff;
  return snap;
}

function primaryReasonCode(snap) {
  if (!snap || !Array.isArray(snap.reasons) || !snap.reasons.length) return 'no-baseline';
  return snap.reasons[0].code || 'not-comparable';
}

/**
 * 基线选择（D10）：锁定基线优先且不回退；否则从 seq 小于 current 的最近终态候选开始，
 * 不可比就继续向更早的找第一个可比的（fallback:true），并把跳过的候选及原因写进 skipped；
 * 都不可比时保留上一跑（fallback:false），由调用方用 compareRuns 给出 not-comparable/invalid。
 * @param {any} current
 * @param {any[]} candidates
 * @param {{ lockedRunId?: string | null, thresholds?: any, computedAt?: string }} [opts]
 */
function pickBaseline(current, candidates, opts) {
  const o = isObj(opts) ? opts : {};
  const thresholds = normalizeThresholds(o.thresholds);
  const cur = isObj(current) ? current : {};
  const curSeq = toFiniteNumber(cur.seq);
  const curKey = isObj(cur.script) && cur.script.key ? String(cur.script.key) : '';
  const lockedRunId = o.lockedRunId == null ? '' : String(o.lockedRunId);

  const list = (Array.isArray(candidates) ? candidates : [])
    .filter((c) => isObj(c))
    .filter((c) => String(c.runId || '') !== String(cur.runId || ''))
    .filter((c) => c.status !== 'running')
    .filter((c) => {
      const k = isObj(c.script) && c.script.key ? String(c.script.key) : '';
      return !(curKey && k && k !== curKey);
    })
    .filter((c) => {
      const s = toFiniteNumber(c.seq);
      if (curSeq !== null && curSeq >= 1 && s !== null) return s < curSeq;
      return true;
    })
    .slice()
    .sort((a, b) => (toFiniteNumber(b.seq) || 0) - (toFiniteNumber(a.seq) || 0)
      || String(a.runId || '').localeCompare(String(b.runId || '')));

  if (!list.length) return { baseline: null, fallback: false, locked: false, skipped: [] };

  if (lockedRunId) {
    const locked = list.find((c) => String(c.runId || '') === lockedRunId);
    if (locked) return { baseline: locked, fallback: false, locked: true, skipped: [] };
  }

  const first = list[0];
  const firstSnap = compareRuns(cur, first, { thresholds, computedAt: o.computedAt });
  if (firstSnap.comparable) return { baseline: first, fallback: false, locked: false, skipped: [] };

  const skipped = [{ runId: String(first.runId || ''), code: primaryReasonCode(firstSnap) }];
  for (let i = 1; i < list.length; i++) {
    const cand = list[i];
    const snap = compareRuns(cur, cand, { thresholds, computedAt: o.computedAt });
    if (snap.comparable) return { baseline: cand, fallback: true, locked: false, skipped };
    skipped.push({ runId: String(cand.runId || ''), code: primaryReasonCode(snap) });
  }
  // 找不到任何可比候选：保留上一跑（结论 not-comparable/invalid，并注明基线序号）
  return { baseline: first, fallback: false, locked: false, skipped: [] };
}

// ---------------------------------------------------------------- 文本渲染

function fmtNum(v) {
  if (v === null || v === undefined) return '—';
  const n = toFiniteNumber(v);
  if (n === null) return '—';
  const r = round2(n);
  return r === null ? '—' : String(r);
}

function fmtDeltaPct(v) {
  if (v === null || v === undefined) return '—';
  const n = toFiniteNumber(v);
  if (n === null) return '—';
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function fmtSignedPp(v) {
  if (v === null || v === undefined) return '—';
  const n = toFiniteNumber(v);
  if (n === null) return '—';
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}pp`;
}

function fmtDeltaCell(d) {
  if (!d) return '—';
  const pct = fmtDeltaPct(d.deltaPct);
  if (d.metric === 'errorPct' && d.deltaPp !== null && d.deltaPp !== undefined) {
    const pp = fmtSignedPp(d.deltaPp);
    return d.deltaPct === null || d.deltaPct === undefined ? pp : `${pct}（${pp}）`;
  }
  return pct;
}

function metricVerdictLabel(v) {
  switch (v) {
    case 'better': return '提升';
    case 'worse': return '下降';
    case 'flat': return '持平';
    default: return '—';
  }
}

function paramLine(params) {
  const p = isObj(params) ? params : {};
  const show = (v) => (v === null || v === undefined || v === '' ? '—' : String(v));
  return `threads ${show(p.threads)} / loops ${show(p.loops)} / rampUpSec ${show(p.rampUpSec)} / durationSec ${show(p.durationSec)} / syncTimer ${p.syncTimer ? '开' : '关'} / mode ${show(p.mode)}`;
}

/**
 * compare.md 正文（纯函数返回文本，落盘由调用方）。
 * 顶部：脚本名、序号、时间、线程参数、可比性 warn；表格：指标 | 基线 | 本次 | Δ | 判定；综合结论一行。
 */
function renderCompareMarkdown(current, baseline, snapshot) {
  const cur = isObj(current) ? current : {};
  const base = isObj(baseline) ? baseline : null;
  const snap = isObj(snapshot) ? snapshot : {};
  const script = isObj(cur.script) ? cur.script : {};
  const thresholds = isObj(snap.thresholds) ? normalizeThresholds(snap.thresholds) : DEFAULT_THRESHOLDS;
  const lines = [];
  lines.push('# 运行对比报告');
  lines.push('');
  lines.push(`- 脚本：${String(script.name || script.path || '—')}`);
  lines.push(`- 本次：第 ${pad3(cur.seq)} 次（${String(cur.runId || '—')}）`);
  lines.push(base
    ? `- 基线：第 ${pad3(base.seq)} 次（${String(base.runId || '—')}）`
    : '- 基线：无');
  lines.push(`- 本次开始：${String(cur.startedAt || '—')}${cur.endedAt ? `　结束：${String(cur.endedAt)}` : ''}`);
  lines.push(`- 本次参数：${paramLine(cur.params)}`);
  if (base) lines.push(`- 基线参数：${paramLine(base.params)}`);
  lines.push(`- 阈值：噪声带 ±${thresholds.noiseBandPct}%，错误率百分点带 ±${thresholds.errorPpBand}pp，最小样本 ${thresholds.minSamples}`);
  lines.push(`- 可比性：${snap.comparable ? '可比' : '不可比'}${snap.baselineLocked ? '（锁定基线）' : ''}${snap.baselineFallback ? '（基线已回退）' : ''}`);
  if (Array.isArray(snap.paramsDiff) && snap.paramsDiff.length) {
    lines.push(`- 参数差异：${snap.paramsDiff.map((d) => `${d.field} ${String(d.baseline)}→${String(d.current)}`).join('，')}`);
  }
  if (Array.isArray(snap.reasons) && snap.reasons.length) {
    lines.push(`- 不可比原因：${snap.reasons.map((r) => {
      const f = Array.isArray(r.fields) && r.fields.length ? `（${r.fields.join(', ')}）` : '';
      return `${r.code}${f}`;
    }).join('；')}`);
  }
  if (Array.isArray(snap.warnings) && snap.warnings.length) {
    lines.push(`- 警告：${snap.warnings.map((w) => `⚠ ${w.code}${w.detail ? `（${w.detail}）` : ''}`).join('；')}`);
  }
  lines.push('');
  lines.push(`**结论：${String(snap.verdictLabel || VERDICT_LABELS[snap.verdict] || '—')}** — ${String(snap.verdictReason || '—')}`);
  lines.push('');
  lines.push('| 指标 | 基线 | 本次 | Δ | 判定 |');
  lines.push('|---|---|---|---|---|');
  const deltas = Array.isArray(snap.deltas) ? snap.deltas : [];
  for (const d of deltas) {
    const label = METRIC_LABELS[d.metric] || String(d.metric || '—');
    lines.push(`| ${label} | ${fmtNum(d.baseline)} | ${fmtNum(d.current)} | ${fmtDeltaCell(d)} | ${metricVerdictLabel(d.verdict)} |`);
  }
  lines.push('');
  return lines.join('\n');
}

/** summary.md 正文（纯函数）：元信息 + 指标表 + byLabel 表；metrics 缺失/omitted 也给出可读说明 */
function renderSummaryMarkdown(record) {
  const r = isObj(record) ? record : {};
  const script = isObj(r.script) ? r.script : {};
  const params = isObj(r.params) ? r.params : {};
  const metrics = isObj(r.metrics) ? r.metrics : null;
  const status = String(r.status || '');
  const lines = [];
  lines.push('# 运行摘要');
  lines.push('');
  lines.push(`- 脚本：${String(script.name || script.path || '—')}`);
  lines.push(`- runId：${String(r.runId || '—')}`);
  lines.push(`- 序号：第 ${pad3(r.seq)} 次`);
  lines.push(`- 状态：${STATUS_LABELS[status] ? `${STATUS_LABELS[status]}（${status || '—'}）` : String(status || '—')}`);
  lines.push(`- 运行时间：${String(r.startedAt || '—')} → ${String(r.endedAt || '—')}（${r.durationMs == null ? '—' : `${String(r.durationMs)} ms`}）`);
  lines.push(`- 线程参数：${paramLine(params)}`);
  lines.push(`- 环境：JMeter ${String(params.jmeterVersion || '未知')} / Java ${params.javaMajor == null ? '未知' : String(params.javaMajor)}`);
  lines.push(`- 退出码：${r.exitCode == null ? '—' : String(r.exitCode)}　制品保留：${r.saved ? '是' : '否'}`);
  if (isObj(r.error)) {
    lines.push(`- 错误：${String(r.error.stage || '—')}/${String(r.error.code || '—')} ${String(r.error.message || '')}`.trimEnd());
  }
  lines.push('');
  lines.push('## 指标');
  lines.push('');
  if (!metrics) {
    lines.push('指标未解析（无可用 metrics）');
  } else if (metrics.omitted === true) {
    lines.push(`指标未解析（超限：${String(metrics.omittedReason || '未知')}），请改用 JMeter HTML 报告`);
  } else {
    lines.push('| 指标 | 值 |');
    lines.push('|---|---|');
    for (const m of METRIC_ORDER) {
      lines.push(`| ${METRIC_LABELS[m]} | ${fmtNum(metricValue(r, m))} |`);
    }
    if (metrics.truncated === true) {
      lines.push('');
      lines.push(`> 注：byLabel 已截断（${String(metrics.truncatedReason || 'labels')}）`);
    }
    const labels = Array.isArray(metrics.byLabel) ? metrics.byLabel : [];
    if (labels.length) {
      lines.push('');
      lines.push('## 按接口');
      lines.push('');
      lines.push('| 接口 | 样本数 | 错误数 | 错误率(%) | P90(ms) |');
      lines.push('|---|---|---|---|---|');
      for (const g of labels) {
        if (!isObj(g)) continue;
        lines.push(`| ${String(g.label == null ? '' : g.label).replace(/\|/g, '\\|')} | ${fmtNum(g.samples)} | ${fmtNum(g.errors)} | ${fmtNum(g.errorPct)} | ${fmtNum(g.p90)} |`);
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

/**
 * metrics.csv：UTF-8 BOM + 固定列头「指标名,本次,基线,Δ%」（裁定 U-01）。
 * 本次取 record.metrics，基线/Δ% 取 snapshot.deltas；null/缺失写空串（不出现 NaN/undefined）。
 */
function buildMetricsCsv(record, snapshot) {
  const rec = isObj(record) ? record : {};
  const snap = isObj(snapshot) ? snapshot : null;
  const deltaBy = {};
  if (snap && Array.isArray(snap.deltas)) {
    for (const d of snap.deltas) if (isObj(d) && d.metric) deltaBy[d.metric] = d;
  }
  const rows = [['指标名', '本次', '基线', 'Δ%']];
  for (const m of METRIC_ORDER) {
    const d = deltaBy[m] || null;
    const cur = metricValue(rec, m);
    const baseVal = d ? toFiniteNumber(d.baseline) : null;
    const deltaPct = d ? toFiniteNumber(d.deltaPct) : null;
    rows.push([
      METRIC_LABELS[m] || m,
      cur === null ? '' : String(cur),
      baseVal === null ? '' : String(baseVal),
      deltaPct === null ? '' : String(deltaPct),
    ]);
  }
  return '\uFEFF' + rows.map((cols) => cols.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

module.exports = {
  COMPARE_RULE_VERSION,
  DEFAULT_THRESHOLDS,
  METRIC_ORDER,
  METRIC_DIRECTIONS,
  loadCompareThresholds,
  compareRuns,
  pickBaseline,
  renderCompareMarkdown,
  renderSummaryMarkdown,
  buildMetricsCsv,
};
