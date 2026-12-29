import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COMPARE_RULE_VERSION, DEFAULT_THRESHOLDS, METRIC_ORDER, METRIC_DIRECTIONS,
  loadCompareThresholds, compareRuns, pickBaseline,
  renderCompareMarkdown, renderSummaryMarkdown, buildMetricsCsv,
} from '../../../electron/perf-compare.js';

const dirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-perfcompare-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function baseParams(over: Record<string, any> = {}) {
  return {
    threads: 50, loops: 10, rampUpSec: 5, durationSec: null, syncTimer: false, mode: 'report',
    jmeterVersion: '5.4.3', javaMajor: 17,
    threadsEffective: true, loopsEffective: true, extraArgsHash: '',
    ...over,
  };
}

function makeMetrics(over: Record<string, any> = {}) {
  return {
    samples: 100, errors: 0, errorPct: 0, avg: 200, min: 100, max: 500,
    p50: 200, p90: 200, p95: 200, p99: 300, spanMs: 10000, tps: 10,
    byLabel: [], truncated: false, omitted: false,
    ...over,
  };
}

/** 造一条 RunRecord（完整 schema v1 形状，可按需覆盖） */
function mk(o: Record<string, any> = {}): any {
  const metrics = o.rawMetrics !== undefined
    ? o.rawMetrics
    : (o.metrics === null ? null : makeMetrics(o.metrics || {}));
  return {
    schema: 1,
    runId: o.runId || 'r-1',
    seq: o.seq === undefined ? 1 : o.seq,
    script: { key: 'k-1', name: 'plan.jmx', path: 'C:/p/plan.jmx', libRel: '', hash: 'H1', ...(o.script || {}) },
    params: baseParams(o.params || {}),
    startedAt: o.startedAt || '2026-12-29T10:00:00.000Z',
    endedAt: o.endedAt === undefined ? '2026-12-29T10:00:42.000Z' : o.endedAt,
    durationMs: 42000,
    status: o.status || 'success',
    exitCode: o.exitCode === undefined ? 0 : o.exitCode,
    saved: true,
    artifacts: { dir: '', jtl: '', log: '', engineLog: '', report: '', summary: '', compareMd: '', metricsCsv: '' },
    metrics,
    metricsSource: o.metricsSource === undefined ? 'jtl' : o.metricsSource,
    compare: null,
    appVersion: '1.51.1',
    error: o.error === undefined ? null : o.error,
    ownerPid: 0,
    migratedFrom: '',
    security: { engineLogRedacted: false },
  };
}

function deltaOf(snap: any, metric: string): any {
  return snap.deltas.find((d: any) => d.metric === metric);
}

describe('perf-compare · 常量', () => {
  it('COMPARE_RULE_VERSION=1；DEFAULT_THRESHOLDS 五项默认值', () => {
    expect(COMPARE_RULE_VERSION).toBe(1);
    expect(DEFAULT_THRESHOLDS).toEqual({ noiseBandPct: 5, minSamples: 30, maxErrorPct: 1, sampleGapPct: 20, errorPpBand: 1 });
  });

  it('METRIC_ORDER 固定 11 项顺序；METRIC_DIRECTIONS 方向正确', () => {
    expect(METRIC_ORDER).toEqual(['tps', 'samples', 'spanMs', 'avg', 'p50', 'p90', 'p95', 'p99', 'max', 'errors', 'errorPct']);
    expect(METRIC_DIRECTIONS.tps).toBe('higher');
    expect(METRIC_DIRECTIONS.samples).toBe('higher');
    expect(METRIC_DIRECTIONS.spanMs).toBe('higher');
    for (const m of ['avg', 'p50', 'p90', 'p95', 'p99', 'max', 'errors', 'errorPct']) {
      expect(METRIC_DIRECTIONS[m]).toBe('lower');
    }
  });
});

describe('perf-compare · compareRuns 七种情形（AC-14～AC-20）', () => {
  it('AC-14 TPS +10%、P95 持平、错误率持平 → improved/提升', () => {
    const base = mk({ runId: 'r-1', seq: 1, metrics: { tps: 10, p90: 200, p95: 200, errorPct: 0, errors: 0, samples: 100 } });
    const cur = mk({ runId: 'r-2', seq: 2, metrics: { tps: 11, p90: 200, p95: 201, errorPct: 0, errors: 0, samples: 100 } });
    const snap: any = compareRuns(cur, base, { computedAt: '2026-12-29T10:00:43.000Z' });
    expect(snap.ruleVersion).toBe(1);
    expect(snap.computedAt).toBe('2026-12-29T10:00:43.000Z');
    expect(snap.thresholds).toEqual(DEFAULT_THRESHOLDS);
    expect(snap.baselineRunId).toBe('r-1');
    expect(snap.baselineSeq).toBe(1);
    expect(snap.baselineLocked).toBe(false);
    expect(snap.baselineFallback).toBe(false);
    expect(snap.comparable).toBe(true);
    expect(snap.reasons).toEqual([]);
    expect(snap.warnings).toEqual([]);
    expect(snap.verdict).toBe('improved');
    expect(snap.verdictLabel).toBe('提升');
    expect(snap.verdictReason).toContain('TPS +10.00%');
    expect(snap.verdictReason).toContain('#001');
    expect(snap.verdictReason).toContain('错误率持平');
    expect(snap.deltas.map((d: any) => d.metric)).toEqual(METRIC_ORDER);
    expect(deltaOf(snap, 'tps')).toEqual({ metric: 'tps', baseline: 10, current: 11, deltaPct: 10, verdict: 'better' });
    expect(deltaOf(snap, 'p95')).toMatchObject({ baseline: 200, current: 201, deltaPct: 0.5, verdict: 'flat' });
    expect(deltaOf(snap, 'errorPct')).toMatchObject({ baseline: 0, current: 0, deltaPct: 0, deltaPp: 0, verdict: 'flat' });
  });

  it('AC-15 TPS 持平、P95 +30% → degraded/下降，reason 含 P95', () => {
    const base = mk({ runId: 'r-1', seq: 1, metrics: { tps: 10, p90: 200, p95: 200, errorPct: 0, samples: 100 } });
    const cur = mk({ runId: 'r-2', seq: 2, metrics: { tps: 10, p90: 205, p95: 260, errorPct: 0, samples: 100 } });
    const snap: any = compareRuns(cur, base, { computedAt: 't' });
    expect(snap.comparable).toBe(true);
    expect(snap.verdict).toBe('degraded');
    expect(snap.verdictLabel).toBe('下降');
    expect(deltaOf(snap, 'p95')).toMatchObject({ baseline: 200, current: 260, deltaPct: 30, verdict: 'worse' });
    expect(deltaOf(snap, 'tps').verdict).toBe('flat');
    expect(deltaOf(snap, 'p90')).toMatchObject({ deltaPct: 2.5, verdict: 'flat' });
    expect(snap.verdictReason).toContain('P95');
    expect(snap.verdictReason).toContain('+30.00%');
  });

  it('AC-16 全部指标 ±3% 内 → flat/基本持平，所有 deltas ∈ {flat, na}', () => {
    const base = mk({ runId: 'r-1', seq: 1, metrics: { tps: 10, p90: 200, p95: 200, errorPct: 0.2, errors: 0, samples: 100 } });
    const cur = mk({ runId: 'r-2', seq: 2, metrics: { tps: 10.3, p90: 206, p95: 206, errorPct: 0.3, errors: 0, samples: 100 } });
    const snap: any = compareRuns(cur, base, { computedAt: 't' });
    expect(snap.comparable).toBe(true);
    for (const d of snap.deltas) expect(['flat', 'na']).toContain(d.verdict);
    expect(deltaOf(snap, 'tps')).toMatchObject({ deltaPct: 3, verdict: 'flat' });
    expect(deltaOf(snap, 'errorPct')).toMatchObject({ deltaPct: 50, deltaPp: 0.1, verdict: 'flat' });
    expect(snap.verdict).toBe('flat');
    expect(snap.verdictLabel).toBe('基本持平');
  });

  it('AC-17 threads 50→100 → params-changed（fields/paramsDiff/不可比/展示 threads 50→100）', () => {
    const base = mk({ runId: 'r-1', seq: 1, params: baseParams() });
    const cur = mk({ runId: 'r-2', seq: 2, params: { threads: 100 } });
    const snap: any = compareRuns(cur, base, { computedAt: 't' });
    expect(snap.comparable).toBe(false);
    expect(snap.reasons).toEqual([{ code: 'params-changed', fields: ['threads'] }]);
    expect(snap.paramsDiff).toEqual([{ field: 'threads', baseline: 50, current: 100 }]);
    expect(snap.verdict).toBe('not-comparable');
    expect(snap.verdictLabel).toBe('不可比');
    expect(snap.verdictReason).toContain('threads 50→100');
    const md = renderCompareMarkdown(cur, base, snap);
    expect(md).toContain('threads 50→100');
    expect(md).toContain('不可比');
  });

  it('AC-18 错误率 3%、TPS +20% → → degraded/下降（原因：错误率），errorPct 用 pp', () => {
    const base = mk({ runId: 'r-1', seq: 1, metrics: { tps: 10, p95: 200, errorPct: 0, errors: 0, samples: 100 } });
    const cur = mk({ runId: 'r-2', seq: 2, metrics: { tps: 12, p95: 200, errorPct: 3, errors: 3, samples: 100 } });
    const snap: any = compareRuns(cur, base, { computedAt: 't' });
    expect(snap.comparable).toBe(true);
    expect(deltaOf(snap, 'errorPct')).toMatchObject({ baseline: 0, current: 3, deltaPp: 3, deltaPct: null, verdict: 'worse' });
    expect(deltaOf(snap, 'tps')).toMatchObject({ deltaPct: 20, verdict: 'better' });
    expect(snap.verdict).toBe('degraded');
    expect(snap.verdictLabel).toBe('下降');
    expect(snap.verdictReason).toContain('错误率');
    expect(snap.verdictReason).not.toContain('提升');
  });

  it('AC-19 脚本 hash 变 → script-changed/不可比', () => {
    const base = mk({ runId: 'r-1', seq: 1, script: { hash: 'H1' } });
    const cur = mk({ runId: 'r-2', seq: 2, script: { hash: 'H2' } });
    const snap: any = compareRuns(cur, base, { computedAt: 't' });
    expect(snap.comparable).toBe(false);
    expect(snap.reasons).toEqual([{ code: 'script-changed' }]);
    expect(snap.verdict).toBe('not-comparable');
    expect(snap.verdictLabel).toBe('不可比');
    expect(snap.verdictReason).toContain('脚本已变更');
    // 任一侧 hash 为空也视为不等
    const emptyHash = compareRuns(mk({ runId: 'r-3', seq: 3, script: { hash: '' } }), base, { computedAt: 't' });
    expect(emptyHash.comparable).toBe(false);
    expect(emptyHash.reasons.some((r: any) => r.code === 'script-changed')).toBe(true);
  });

  it('AC-20 pickBaseline 回退到最近可比 + compareRuns(baselineFallback) 注明基线序号', () => {
    const r1 = mk({ runId: 'r-1', seq: 1, metrics: { tps: 10, samples: 100 } });
    const r2 = mk({
      runId: 'r-2', seq: 2, status: 'failed', exitCode: 1, metrics: null, metricsSource: '',
      error: { stage: 'run', code: 'JMETER_EXIT_NONZERO', message: 'JMeter 退出码 1' },
    });
    const r3 = mk({ runId: 'r-3', seq: 3, metrics: { tps: 11, samples: 100 } });
    const pick = pickBaseline(r3, [r2, r1], {}) as any;
    expect(pick.baseline.runId).toBe('r-1');
    expect(pick.fallback).toBe(true);
    expect(pick.locked).toBe(false);
    expect(pick.skipped).toEqual([{ runId: 'r-2', code: 'invalid-run' }]);
    const snap: any = compareRuns(r3, pick.baseline, { baselineFallback: pick.fallback, computedAt: 't' });
    expect(snap.comparable).toBe(true);
    expect(snap.baselineFallback).toBe(true);
    expect(snap.baselineLocked).toBe(false);
    expect(snap.baselineRunId).toBe('r-1');
    expect(snap.baselineSeq).toBe(1);
    expect(snap.verdict).toBe('improved');
    expect(snap.verdictReason).toContain('#001');
  });

  it('AC-20 变体：候选 #002 为 metrics.omitted 或 samples=0 → skipped invalid-run，回退到 #001', () => {
    const cur = mk({ runId: 'r-3', seq: 3, metrics: { tps: 11, samples: 100 } });
    const r1ok = mk({ runId: 'r-1', seq: 1, metrics: { tps: 10, samples: 100 } });
    const r2omitted = mk({ runId: 'r-2', seq: 2, metricsSource: '', rawMetrics: { omitted: true, omittedReason: 'rows' } });
    const p1: any = pickBaseline(cur, [r2omitted, r1ok], {});
    expect(p1.baseline.runId).toBe('r-1');
    expect(p1.fallback).toBe(true);
    expect(p1.skipped).toEqual([{ runId: 'r-2', code: 'invalid-run' }]);
    const snap1: any = compareRuns(cur, r2omitted, { computedAt: 't' });
    expect(snap1.comparable).toBe(false);
    expect(snap1.reasons.some((r: any) => r.code === 'invalid-run' && r.fields.includes('baseline-metrics-omitted'))).toBe(true);

    const r2zero = mk({ runId: 'r-2', seq: 2, metrics: { samples: 0 } });
    const p2: any = pickBaseline(cur, [r2zero, mk({ runId: 'r-1', seq: 1, metrics: { tps: 10, samples: 100 } })], {});
    expect(p2.baseline.runId).toBe('r-1');
    expect(p2.fallback).toBe(true);
    expect(p2.skipped).toEqual([{ runId: 'r-2', code: 'invalid-run' }]);
    const snap2: any = compareRuns(cur, r2zero, { computedAt: 't' });
    expect(snap2.reasons.some((r: any) => r.code === 'invalid-run' && r.fields.includes('baseline-samples-below-min'))).toBe(true);
  });

  it('AC-20 无可比候选：保留上一跑（#002）→ not-comparable 且注明基线序号', () => {
    const r2 = mk({ runId: 'r-2', seq: 2, status: 'failed', exitCode: 1, metrics: null, metricsSource: '' });
    const r3 = mk({ runId: 'r-3', seq: 3, metrics: { tps: 11, samples: 100 } });
    const pick = pickBaseline(r3, [r2], {}) as any;
    expect(pick.baseline.runId).toBe('r-2');
    expect(pick.fallback).toBe(false);
    expect(pick.locked).toBe(false);
    const snap: any = compareRuns(r3, pick.baseline, { computedAt: 't' });
    expect(snap.comparable).toBe(false);
    expect(['not-comparable', 'invalid']).toContain(snap.verdict);
    expect(snap.verdict).toBe('not-comparable');
    expect(snap.verdictReason).toContain('#002');
    const invalidReason = snap.reasons.find((r: any) => r.code === 'invalid-run');
    expect(invalidReason).toBeTruthy();
    expect(invalidReason.fields).toContain('baseline-status-not-success');
  });
});

describe('perf-compare · 边界：基线 0 不除零 / 噪声带 / pp 带 / 最大错误率', () => {
  it('基线 0：本次 0 → deltaPct 0 flat；本次 >0 → deltaPct null、verdict worse，不出现 NaN/Infinity', () => {
    const base = mk({ runId: 'r-1', seq: 1, metrics: { tps: 0, errorPct: 0, errors: 0, p90: 200, p95: 200, samples: 100 } });
    const cur = mk({ runId: 'r-2', seq: 2, metrics: { tps: 5, errorPct: 0, errors: 0, p90: 200, p95: 200, samples: 100 } });
    const snap: any = compareRuns(cur, base, { computedAt: 't' });
    const tps = deltaOf(snap, 'tps');
    expect(tps.baseline).toBe(0);
    expect(tps.current).toBe(5);
    expect(tps.deltaPct).toBeNull();
    expect(tps.verdict).toBe('worse');
    expect(deltaOf(snap, 'errors')).toMatchObject({ baseline: 0, current: 0, deltaPct: 0, verdict: 'flat' });
    expect(deltaOf(snap, 'errorPct')).toMatchObject({ baseline: 0, current: 0, deltaPct: 0, deltaPp: 0, verdict: 'flat' });
    const json = JSON.stringify(snap);
    expect(json).not.toContain('NaN');
    expect(json).not.toContain('Infinity');
  });

  it('噪声带边界：Δ=5.00% → flat；Δ=5.01% → better（tps）', () => {
    const base = mk({ runId: 'r-1', seq: 1, metrics: { tps: 100, samples: 100 } });
    const flat = compareRuns(mk({ runId: 'r-2', seq: 2, metrics: { tps: 105, samples: 100 } }), base, { computedAt: 't' }) as any;
    expect(deltaOf(flat, 'tps')).toMatchObject({ deltaPct: 5, verdict: 'flat' });
    expect(flat.verdict).toBe('flat');
    const better = compareRuns(mk({ runId: 'r-3', seq: 3, metrics: { tps: 105.01, samples: 100 } }), base, { computedAt: 't' }) as any;
    expect(deltaOf(better, 'tps')).toMatchObject({ deltaPct: 5.01, verdict: 'better' });
    expect(better.verdict).toBe('improved');
  });

  it('错误率 pp 带：0.1→0.2 判 flat（相对 +100% 不算恶化）；1.0→2.0 判 flat；1.0→2.01 判 worse；1.0→0.0 flat；2.0→0.5 better', () => {
    const d1: any = deltaOf(compareRuns(mk({ runId: 'c1', metrics: { errorPct: 0.2, errors: 0, samples: 100 } }), mk({ runId: 'b1', metrics: { errorPct: 0.1, errors: 0, samples: 100 } }), { computedAt: 't' }), 'errorPct');
    expect(d1).toMatchObject({ baseline: 0.1, current: 0.2, deltaPp: 0.1, verdict: 'flat' });
    expect(d1.deltaPct).toBe(100);

    const base = mk({ runId: 'b2', metrics: { errorPct: 1.0, errors: 1, samples: 100 } });
    const dFlat: any = deltaOf(compareRuns(mk({ runId: 'c2', metrics: { errorPct: 2.0, errors: 2, samples: 100 } }), base, { computedAt: 't' }), 'errorPct');
    expect(dFlat).toMatchObject({ deltaPp: 1, verdict: 'flat' });

    const dWorse: any = deltaOf(compareRuns(mk({ runId: 'c3', metrics: { errorPct: 2.01, errors: 2, samples: 100 } }), base, { computedAt: 't' }), 'errorPct');
    expect(dWorse).toMatchObject({ deltaPp: 1.01, verdict: 'worse' });

    const dZero: any = deltaOf(compareRuns(mk({ runId: 'c4', metrics: { errorPct: 0, errors: 0, samples: 100 } }), base, { computedAt: 't' }), 'errorPct');
    expect(dZero).toMatchObject({ deltaPp: -1, verdict: 'flat' });

    const dBetter: any = deltaOf(compareRuns(mk({ runId: 'c5', metrics: { errorPct: 0.5, errors: 0, samples: 100 } }), mk({ runId: 'b3', metrics: { errorPct: 2.0, errors: 2, samples: 100 } }), { computedAt: 't' }), 'errorPct');
    expect(dBetter).toMatchObject({ deltaPp: -1.5, verdict: 'better' });
  });

  it('错误率绝对上限 maxErrorPct：当前 1.2% > 1% 且高于基线 0.8% → 综合 degraded（即使 pp 带内）', () => {
    const base = mk({ runId: 'r-1', seq: 1, metrics: { tps: 10, p95: 200, p90: 200, errorPct: 0.8, errors: 1, samples: 100 } });
    const cur = mk({ runId: 'r-2', seq: 2, metrics: { tps: 10, p95: 200, p90: 200, errorPct: 1.2, errors: 1, samples: 100 } });
    const snap: any = compareRuns(cur, base, { computedAt: 't' });
    expect(snap.comparable).toBe(true);
    expect(deltaOf(snap, 'errorPct')).toMatchObject({ deltaPp: 0.4, verdict: 'flat' });
    expect(snap.verdict).toBe('degraded');
    expect(snap.verdictLabel).toBe('下降');
    expect(snap.verdictReason).toContain('错误率');
  });

  it('mixed：仅 P95 改善（TPS 持平、错误率持平）→ mixed/有升有降', () => {
    const base = mk({ runId: 'r-1', seq: 1, metrics: { tps: 10, p95: 200, p90: 200, errorPct: 0 } });
    const cur = mk({ runId: 'r-2', seq: 2, metrics: { tps: 10, p95: 150, p90: 150, errorPct: 0 } });
    const snap: any = compareRuns(cur, base, { computedAt: 't' });
    expect(snap.comparable).toBe(true);
    expect(snap.verdict).toBe('mixed');
    expect(snap.verdictLabel).toBe('有升有降');
  });
});

describe('perf-compare · 不可比 / 无效分支', () => {
  it('current 样本不足（29 < 30）→ invalid-run fields:samples-below-min，verdict invalid/无效；30 分为可比', () => {
    const base = mk({ runId: 'r-1', seq: 1, metrics: { samples: 100, tps: 10 } });
    const cur29 = mk({ runId: 'r-2', seq: 2, metrics: { samples: 29, tps: 11 } });
    const snap: any = compareRuns(cur29, base, { computedAt: 't' });
    expect(snap.comparable).toBe(false);
    expect(snap.reasons).toEqual([{ code: 'invalid-run', fields: ['samples-below-min'] }]);
    expect(snap.verdict).toBe('invalid');
    expect(snap.verdictLabel).toBe('无效');
    const cur30 = mk({ runId: 'r-3', seq: 3, metrics: { samples: 30, tps: 11 } });
    const ok: any = compareRuns(cur30, base, { computedAt: 't' });
    expect(ok.comparable).toBe(true);
  });

  it('阈值 minSamples 可配置（thresholds:{minSamples:10}）→ 29 样本可比', () => {
    const base = mk({ runId: 'r-1', seq: 1, metrics: { samples: 100, tps: 10 } });
    const cur = mk({ runId: 'r-2', seq: 2, metrics: { samples: 29, tps: 11 } });
    const snap: any = compareRuns(cur, base, { computedAt: 't', thresholds: { minSamples: 10 } });
    expect(snap.comparable).toBe(true);
    expect(snap.thresholds).toEqual({ ...DEFAULT_THRESHOLDS, minSamples: 10 });
  });

  it('基线样本不足（29）→ invalid-run fields:baseline-samples-below-min，verdict not-comparable', () => {
    const base = mk({ runId: 'r-1', seq: 1, metrics: { samples: 29, tps: 10 } });
    const cur = mk({ runId: 'r-2', seq: 2, metrics: { samples: 100, tps: 11 } });
    const snap: any = compareRuns(cur, base, { computedAt: 't' });
    expect(snap.comparable).toBe(false);
    const inv = snap.reasons.find((r: any) => r.code === 'invalid-run');
    expect(inv.fields).toEqual(['baseline-samples-below-min']);
    expect(snap.verdict).toBe('not-comparable');
  });

  it('current metrics.omitted → invalid-run fields:metrics-omitted + metrics-source，verdict invalid', () => {
    const base = mk({ runId: 'r-1', seq: 1 });
    const cur = mk({ runId: 'r-2', seq: 2, status: 'success', metricsSource: '', rawMetrics: { omitted: true, omittedReason: 'bytes' } });
    const snap: any = compareRuns(cur, base, { computedAt: 't' });
    expect(snap.comparable).toBe(false);
    expect(snap.reasons).toContainEqual({ code: 'invalid-run', fields: ['metrics-omitted'] });
    expect(snap.reasons.some((r: any) => r.code === 'metrics-source')).toBe(true);
    expect(snap.verdict).toBe('invalid');
    expect(snap.verdictLabel).toBe('无效');
  });

  it('current metricsSource=console（ConsolePartial 不完整）→ 不可比/无效；完整指标但来源 console → metrics-source 不可比', () => {
    const base = mk({ runId: 'r-1', seq: 1 });
    const consolePartial = mk({
      runId: 'r-2', seq: 2, metricsSource: 'console',
      rawMetrics: {
        samples: 100, errors: 0, errorPct: 0, avg: 200, min: 100, max: 500, tps: 10,
        spanMs: null, p50: null, p90: null, p95: null, p99: null,
        byLabel: [], truncated: false, omitted: false,
      },
    });
    const snap1: any = compareRuns(consolePartial, base, { computedAt: 't' });
    expect(snap1.comparable).toBe(false);
    expect(['not-comparable', 'invalid']).toContain(snap1.verdict);
    expect(snap1.reasons.some((r: any) => r.code === 'metrics-source')).toBe(true);
    expect(snap1.reasons.some((r: any) => r.code === 'invalid-run')).toBe(true);

    const consoleComplete = mk({ runId: 'r-3', seq: 3, metricsSource: 'console' });
    const snap2: any = compareRuns(consoleComplete, base, { computedAt: 't' });
    expect(snap2.comparable).toBe(false);
    expect(snap2.reasons).toEqual([{ code: 'metrics-source' }]);
    expect(snap2.verdict).toBe('not-comparable');
    expect(snap2.verdictLabel).toBe('不可比');
  });

  it('legacy 基线记录（metricsSource=legacy，部分字段 null）→ 不可比', () => {
    const cur = mk({ runId: 'r-2', seq: 2 });
    const legacyBase = mk({
      runId: 'r-1', seq: 1, metricsSource: 'legacy',
      rawMetrics: {
        samples: 100, errors: 0, errorPct: 0, avg: 200, max: 500, tps: 10,
        min: null, p50: null, p90: null, p95: null, p99: null, spanMs: null,
        byLabel: [], truncated: false, omitted: false,
      },
    });
    const snap: any = compareRuns(cur, legacyBase, { computedAt: 't' });
    expect(snap.comparable).toBe(false);
    expect(snap.verdict).toBe('not-comparable');
    expect(snap.reasons.some((r: any) => r.code === 'metrics-source')).toBe(true);
    const inv = snap.reasons.find((r: any) => r.code === 'invalid-run');
    expect(inv).toBeTruthy();
    expect(inv.fields).toContain('baseline-metrics-missing');
  });

  it('override-ineffective：本次 threadsEffective=false → 不可比', () => {
    const base = mk({ runId: 'r-1', seq: 1 });
    const cur = mk({ runId: 'r-2', seq: 2, params: { threadsEffective: false } });
    const snap: any = compareRuns(cur, base, { computedAt: 't' });
    expect(snap.comparable).toBe(false);
    expect(snap.reasons).toEqual([{ code: 'override-ineffective' }]);
    expect(snap.verdict).toBe('not-comparable');
    const cur2 = mk({ runId: 'r-3', seq: 3, params: { loopsEffective: false } });
    expect(compareRuns(cur2, base, { computedAt: 't' }).reasons).toEqual([{ code: 'override-ineffective' }]);
  });

  it('无基线（baseline=null）→ no-baseline/无基线，deltas 全部 na，不抛', () => {
    const cur = mk({ runId: 'r-1', seq: 1 });
    const snap: any = compareRuns(cur, null, { computedAt: 't' });
    expect(snap.comparable).toBe(false);
    expect(snap.reasons).toEqual([{ code: 'no-baseline' }]);
    expect(snap.verdict).toBe('no-baseline');
    expect(snap.verdictLabel).toBe('无基线');
    expect(snap.baselineRunId).toBeNull();
    expect(snap.baselineSeq).toBeNull();
    expect(snap.deltas.length).toBe(11);
    for (const d of snap.deltas) {
      expect(d.verdict).toBe('na');
      expect(d.baseline).toBeNull();
      expect(d.deltaPct).toBeNull();
    }
    expect(deltaOf(snap, 'tps').current).toBe(10);
  });

  it('参数变更字段完整覆盖：loops/rampUpSec/durationSec/syncTimer/mode/extraArgsHash 差异都进 fields 与 paramsDiff', () => {
    const base = mk({ runId: 'r-1', seq: 1 });
    const cur = mk({
      runId: 'r-2', seq: 2,
      params: { loops: 20, rampUpSec: 9, durationSec: 60, syncTimer: true, mode: 'log', extraArgsHash: 'abc' },
    });
    const snap: any = compareRuns(cur, base, { computedAt: 't' });
    expect(snap.comparable).toBe(false);
    expect(snap.reasons).toEqual([{ code: 'params-changed', fields: ['loops', 'rampUpSec', 'durationSec', 'syncTimer', 'mode', 'extraArgsHash'] }]);
    expect(snap.paramsDiff.map((d: any) => d.field)).toEqual(['loops', 'rampUpSec', 'durationSec', 'syncTimer', 'mode', 'extraArgsHash']);
    // 未改的 threads 不在 fields
    expect(snap.reasons[0].fields).not.toContain('threads');
  });
});

describe('perf-compare · warnings 与非阻断', () => {
  it('环境变更（JMeter 版本 / Java 主版本）只给 env-changed warning，不阻断比较', () => {
    const base = mk({ runId: 'r-1', seq: 1, params: { jmeterVersion: '5.4.3', javaMajor: 17 }, metrics: { tps: 10 } });
    const cur = mk({ runId: 'r-2', seq: 2, params: { jmeterVersion: '5.6.3', javaMajor: 11 }, metrics: { tps: 11 } });
    const snap: any = compareRuns(cur, base, { computedAt: 't' });
    expect(snap.comparable).toBe(true);
    expect(snap.verdict).toBe('improved');
    const env = snap.warnings.find((w: any) => w.code === 'env-changed');
    expect(env).toBeTruthy();
    expect(env.detail).toContain('5.4.3→5.6.3');
    expect(env.detail).toContain('17→11');
  });

  it('样本量差 > 20% 只给 sample-gap warning，不阻断比较', () => {
    const base = mk({ runId: 'r-1', seq: 1, metrics: { samples: 100, tps: 10 } });
    const cur = mk({ runId: 'r-2', seq: 2, metrics: { samples: 130, tps: 10 } });
    const snap: any = compareRuns(cur, base, { computedAt: 't' });
    expect(snap.comparable).toBe(true);
    expect(snap.verdict).toBe('flat');
    const gap = snap.warnings.find((w: any) => w.code === 'sample-gap');
    expect(gap).toBeTruthy();
    expect(gap.detail).toContain('30');
    // 差异正好 20% 不算（严格大于）
    const cur20 = mk({ runId: 'r-3', seq: 3, metrics: { samples: 120, tps: 10 } });
    const snap20: any = compareRuns(cur20, base, { computedAt: 't' });
    expect(snap20.warnings.some((w: any) => w.code === 'sample-gap')).toBe(false);
  });
});

describe('perf-compare · 纯度与确定性', () => {
  it('同输入两次深等（computedAt 注入）；不修改入参；阈值可覆盖并进快照', () => {
    const base = mk({ runId: 'r-1', seq: 1, metrics: { tps: 10, p90: 200, p95: 200, errorPct: 0, samples: 100 } });
    const cur = mk({ runId: 'r-2', seq: 2, metrics: { tps: 11, p90: 200, p95: 201, errorPct: 0, samples: 100 } });
    const before = JSON.stringify([cur, base]);
    const opts = { computedAt: '2026-12-29T10:00:43.000Z' };
    const a: any = compareRuns(cur, base, opts);
    const b: any = compareRuns(cur, base, opts);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify([cur, base])).toBe(before);
    expect(a.computedAt).toBe('2026-12-29T10:00:43.000Z');

    const wide: any = compareRuns(cur, base, { ...opts, thresholds: { noiseBandPct: 10 } });
    expect(wide.thresholds).toEqual({ ...DEFAULT_THRESHOLDS, noiseBandPct: 10 });
    expect(deltaOf(wide, 'tps')).toMatchObject({ deltaPct: 10, verdict: 'flat' });
    expect(wide.verdict).toBe('flat');
  });
});

describe('perf-compare · pickBaseline（D10）', () => {
  const r1 = () => mk({ runId: 'r-1', seq: 1, metrics: { tps: 10, samples: 100 } });
  const r2bad = () => mk({ runId: 'r-2', seq: 2, status: 'failed', metrics: null, metricsSource: '', exitCode: 1 });
  const r3 = () => mk({ runId: 'r-3', seq: 3, metrics: { tps: 11, samples: 100 } });

  it('锁定基线：baselineLocked=true / locked=true / 不回退（即使锁定基线不可比）', () => {
    const cur = r3();
    const pickLockedBad = pickBaseline(cur, [r1(), r2bad()], { lockedRunId: 'r-2' }) as any;
    expect(pickLockedBad.locked).toBe(true);
    expect(pickLockedBad.fallback).toBe(false);
    expect(pickLockedBad.baseline.runId).toBe('r-2');
    expect(pickLockedBad.skipped).toEqual([]);
    const snap: any = compareRuns(cur, pickLockedBad.baseline, { baselineLocked: pickLockedBad.locked, computedAt: 't' });
    expect(snap.baselineLocked).toBe(true);
    expect(snap.baselineFallback).toBe(false);
    expect(snap.comparable).toBe(false);
    expect(snap.baselineRunId).toBe('r-2');

    const pickLockedOk = pickBaseline(cur, [r1(), r2bad()], { lockedRunId: 'r-1' }) as any;
    expect(pickLockedOk.locked).toBe(true);
    expect(pickLockedOk.baseline.runId).toBe('r-1');
    expect(pickLockedOk.fallback).toBe(false);
  });

  it('锁定 runId 不在候选里 → 按自动规则选（最近可比/回退）；无候选 → baseline null', () => {
    const cur = r3();
    const auto: any = pickBaseline(cur, [r1(), r2bad()], { lockedRunId: 'r-999' });
    expect(auto.locked).toBe(false);
    expect(auto.baseline.runId).toBe('r-1');
    expect(auto.fallback).toBe(true);
    const empty: any = pickBaseline(cur, [], {});
    expect(empty).toEqual({ baseline: null, fallback: false, locked: false, skipped: [] });
  });

  it('候选乱序 / 含 running / 含本次自身 / 跨 scriptKey：过滤后按 seq 降序选', () => {
    const cur = r3();
    const running = mk({ runId: 'r-run', seq: 99, status: 'running' });
    const self = mk({ runId: 'r-3', seq: 3 });
    const otherScript = mk({ runId: 'r-other', seq: 4, script: { key: 'k-other' } });
    const pick: any = pickBaseline(cur, [running, self, otherScript, r1(), r2bad()], {});
    expect(pick.baseline.runId).toBe('r-1');
    expect(pick.fallback).toBe(true);
    expect(pick.skipped).toEqual([{ runId: 'r-2', code: 'invalid-run' }]);
  });

  it('最近上一跑本身可比 → fallback=false、locked=false、skipped=[]；比较不通过的候选不写入 skipped', () => {
    const cur = r3();
    const r2ok = mk({ runId: 'r-2', seq: 2, metrics: { tps: 10, samples: 100 } });
    const pick: any = pickBaseline(cur, [r1(), r2ok], {});
    expect(pick.baseline.runId).toBe('r-2');
    expect(pick.fallback).toBe(false);
    expect(pick.locked).toBe(false);
    expect(pick.skipped).toEqual([]);
  });

  it('多级回退：最近两跑都不可比 → skipped 依次列出各自原因，回退到更早的可比基线', () => {
    const cur = r3();
    const s2 = mk({ runId: 'r-2', seq: 2, script: { hash: 'H2' } }); // script-changed
    const s1 = mk({ runId: 'r-1', seq: 1, metrics: { tps: 10, samples: 100 } });
    const s25 = mk({ runId: 'r-25', seq: 2.5, status: 'failed', metrics: null, metricsSource: '' });
    const pick: any = pickBaseline(cur, [s1, s2, s25], {});
    expect(pick.baseline.runId).toBe('r-1');
    expect(pick.fallback).toBe(true);
    expect(pick.skipped.length).toBe(2);
    expect(pick.skipped[0].runId).toBe('r-25');
    expect(pick.skipped[0].code).toBe('invalid-run');
    expect(pick.skipped[1]).toMatchObject({ runId: 'r-2', code: 'script-changed' });
  });
});

describe('perf-compare · renderCompareMarkdown', () => {
  it('AC-14 可比：顶部脚本/序号/基线、表头 指标|基线|本次|Δ|判定、逐指标行、数字与 snapshot 一致、无 NaN/undefined/Infinity', () => {
    const base = mk({ runId: 'r-1', seq: 1, metrics: { tps: 10, p90: 200, p95: 200, errorPct: 0, samples: 100 } });
    const cur = mk({ runId: 'r-2', seq: 2, metrics: { tps: 11, p90: 200, p95: 201, errorPct: 0, samples: 100 } });
    const snap: any = compareRuns(cur, base, { computedAt: '2026-12-29T10:00:43.000Z' });
    const md = renderCompareMarkdown(cur, base, snap);
    expect(md).toContain('# 运行对比报告');
    expect(md).toContain('plan.jmx');
    expect(md).toContain('第 002 次');
    expect(md).toContain('第 001 次');
    expect(md).toContain('| 指标 | 基线 | 本次 | Δ | 判定 |');
    expect(md).toContain('| TPS | 10 | 11 | +10.00% | 提升 |');
    expect(md).toContain('| P95(ms) | 200 | 201 | +0.50% | 持平 |');
    expect(md).toMatch(/\| 错误率\(%\) \| 0 \| 0 \| .* \| 持平 \|/);
    expect(md).toContain('提升');
    expect(md).toContain(snap.verdictReason);
    // 11 个指标各一行
    for (const label of ['TPS', '样本数', 'P50(ms)', 'P90(ms)', 'P95(ms)', 'P99(ms)', '最大(ms)', '错误数', '错误率(%)']) {
      expect(md).toContain('| ' + label + ' |');
    }
    expect(md).not.toContain('NaN');
    expect(md).not.toContain('undefined');
    expect(md).not.toContain('Infinity');
  });

  it('错误率行带百分点；不可比时展示原因与 paramsDiff；无基线不抛且显示「无基线」', () => {
    const b1 = mk({ runId: 'r-1', seq: 1, metrics: { tps: 10, p95: 200, errorPct: 0, errors: 0, samples: 100 } });
    const c1 = mk({ runId: 'r-2', seq: 2, metrics: { tps: 12, p95: 200, errorPct: 3, errors: 3, samples: 100 } });
    const s1: any = compareRuns(c1, b1, { computedAt: 't' });
    const md1 = renderCompareMarkdown(c1, b1, s1);
    expect(md1).toContain('错误率(%)');
    expect(md1).toContain('+3.00pp');
    expect(md1).toContain('下降');

    const b2 = mk({ runId: 'r-1', seq: 1 });
    const c2 = mk({ runId: 'r-2', seq: 2, params: { threads: 100 } });
    const s2: any = compareRuns(c2, b2, { computedAt: 't' });
    const md2 = renderCompareMarkdown(c2, b2, s2);
    expect(md2).toContain('threads 50→100');
    expect(md2).toContain('不可比');

    const s3: any = compareRuns(c2, null, { computedAt: 't' });
    const md3 = renderCompareMarkdown(c2, null, s3);
    expect(md3).toContain('无基线');
    expect(md3).toContain('—');
    expect(md3).not.toContain('NaN');
    expect(md3).not.toContain('undefined');
    expect(md3).not.toContain('Infinity');
  });

  it('lock/fallback 标注进入文本', () => {
    const b = mk({ runId: 'r-1', seq: 1 });
    const c = mk({ runId: 'r-2', seq: 2, metrics: { tps: 11 } });
    const snap: any = compareRuns(c, b, { computedAt: 't', baselineLocked: true, baselineFallback: true });
    const md = renderCompareMarkdown(c, b, snap);
    expect(md).toContain('锁定基线');
    expect(md).toContain('回退');
  });
});

describe('perf-compare · renderSummaryMarkdown', () => {
  it('完整记录：脚本/runId/序号/状态/参数/指标表/byLabel；无 NaN/undefined/Infinity', () => {
    const rec = mk({
      runId: 'r-9', seq: 3,
      metrics: {
        tps: 11.9, samples: 500, errors: 1, errorPct: 0.2, avg: 120, p95: 210,
        byLabel: [{ label: 'POST /api/login', samples: 500, errors: 1, errorPct: 0.2, p90: 180 }],
      },
    });
    const md = renderSummaryMarkdown(rec);
    expect(md).toContain('# 运行摘要');
    expect(md).toContain('plan.jmx');
    expect(md).toContain('r-9');
    expect(md).toContain('第 003 次');
    expect(md).toContain('成功');
    expect(md).toContain('样本数');
    expect(md).toContain('500');
    expect(md).toContain('TPS');
    expect(md).toContain('210');
    expect(md).toContain('POST /api/login');
    expect(md).toContain('5.4.3');
    expect(md).toContain('Java 17');
    expect(md).not.toContain('NaN');
    expect(md).not.toContain('undefined');
    expect(md).not.toContain('Infinity');
  });

  it('metrics omitted / null（含 error）都能渲染，不抛且不出现 undefined/NaN', () => {
    const omitted = mk({ runId: 'r-10', seq: 4, metricsSource: '', rawMetrics: { omitted: true, omittedReason: 'bytes' } });
    const md1 = renderSummaryMarkdown(omitted);
    expect(md1).toContain('未解析');
    expect(md1).toContain('bytes');
    expect(md1).toContain('HTML');
    expect(md1).not.toContain('undefined');

    const failed = mk({
      runId: 'r-11', seq: 5, status: 'failed', exitCode: 1, metrics: null, metricsSource: '',
      error: { stage: 'run', code: 'JMETER_EXIT_NONZERO', message: 'JMeter 退出码 1' },
    });
    const md2 = renderSummaryMarkdown(failed);
    expect(md2).toContain('失败');
    expect(md2).toContain('JMETER_EXIT_NONZERO');
    expect(md2).toContain('JMeter 退出码 1');
    expect(md2).not.toContain('undefined');
    expect(md2).not.toContain('NaN');
    expect(md2).not.toContain('Infinity');
  });
});

describe('perf-compare · buildMetricsCsv', () => {
  it('UTF-8 BOM 首字节 EF BB BF；列头「指标名,本次,基线,Δ%」；每指标一行 4 列；值与 metrics/deltas 一致', () => {
    const base = mk({ runId: 'r-1', seq: 1, metrics: { tps: 10, p90: 200, p95: 200, errorPct: 0, errors: 0, samples: 100 } });
    const cur = mk({ runId: 'r-2', seq: 2, metrics: { tps: 11, p90: 200, p95: 201, errorPct: 0, errors: 0, samples: 100 } });
    const snap: any = compareRuns(cur, base, { computedAt: 't' });
    const csv = buildMetricsCsv(cur, snap);
    expect(csv.charCodeAt(0)).toBe(0xFEFF);
    const bytes = new TextEncoder().encode(csv);
    expect([bytes[0], bytes[1], bytes[2]]).toEqual([0xEF, 0xBB, 0xBF]);
    const lines = csv.split(/\r?\n/).filter((l) => l.length > 0);
    expect(lines[0]).toBe('\uFEFF指标名,本次,基线,Δ%');
    expect(lines.length).toBe(12); // header + 11 metrics
    const tps = lines.find((l) => l.startsWith('TPS,'))!.split(',');
    expect(tps).toEqual(['TPS', '11', '10', '10']);
    const p95 = lines.find((l) => l.startsWith('P95(ms),'))!.split(',');
    expect(p95).toEqual(['P95(ms)', '201', '200', '0.5']);
    const err = lines.find((l) => l.startsWith('错误率(%),'))!.split(',');
    expect(err).toEqual(['错误率(%)', '0', '0', '0']);
    for (const line of lines) {
      expect(line.split(',').length).toBe(4);
    }
    expect(csv).not.toContain('NaN');
    expect(csv).not.toContain('undefined');
    expect(csv).not.toContain('Infinity');
  });

  it('snapshot=null：仍输出列头与 11 行，本次取 metrics，基线/Δ% 留空；metrics 缺失也不抛', () => {
    const rec = mk({ runId: 'r-2', seq: 2, metrics: { tps: 11, samples: 100 } });
    const csv1 = buildMetricsCsv(rec, null);
    const lines1 = csv1.split(/\r?\n/).filter((l) => l.length > 0);
    expect(lines1.length).toBe(12);
    expect(lines1[0]).toBe('\uFEFF指标名,本次,基线,Δ%');
    expect(lines1.find((l) => l.startsWith('TPS,'))!.split(',')).toEqual(['TPS', '11', '', '']);
    expect(csv1).not.toContain('NaN');
    expect(csv1).not.toContain('undefined');

    const empty = mk({ runId: 'r-3', seq: 3, metrics: null, metricsSource: '' });
    const csv2 = buildMetricsCsv(empty, null);
    expect(csv2.charCodeAt(0)).toBe(0xFEFF);
    expect(csv2.split(/\r?\n/).filter((l) => l.length > 0).length).toBe(12);
    expect(csv2).not.toContain('NaN');
    expect(csv2).not.toContain('undefined');
    expect(csv2).not.toContain('Infinity');
  });
});

describe('perf-compare · loadCompareThresholds', () => {
  it('缺失 → source:default + 默认阈值（新对象，不共享引用）', () => {
    const d = tmpDir();
    const r: any = loadCompareThresholds(d);
    expect(r.source).toBe('default');
    expect(r.thresholds).toEqual(DEFAULT_THRESHOLDS);
    expect(r.thresholds).not.toBe(DEFAULT_THRESHOLDS);
    const r2: any = loadCompareThresholds(path.join(d, 'not-exist'));
    expect(r2.source).toBe('default');
  });

  it('有效文件 → source:file，读取五项；部分字段缺失用默认补齐', () => {
    const d = tmpDir();
    fs.writeFileSync(path.join(d, 'perf-compare.json'), JSON.stringify({ noiseBandPct: 3, minSamples: 10, maxErrorPct: 2, sampleGapPct: 15, errorPpBand: 0.5 }), 'utf8');
    const r: any = loadCompareThresholds(d);
    expect(r.source).toBe('file');
    expect(r.thresholds).toEqual({ noiseBandPct: 3, minSamples: 10, maxErrorPct: 2, sampleGapPct: 15, errorPpBand: 0.5 });
    fs.writeFileSync(path.join(d, 'perf-compare.json'), JSON.stringify({ noiseBandPct: 7 }), 'utf8');
    const r2: any = loadCompareThresholds(d);
    expect(r2.source).toBe('file');
    expect(r2.thresholds).toEqual({ ...DEFAULT_THRESHOLDS, noiseBandPct: 7 });
  });

  it('clamp：noiseBandPct 0..100、minSamples ≥1、maxErrorPct 0..100、sampleGapPct 0..100、errorPpBand 0..100', () => {
    const d = tmpDir();
    fs.writeFileSync(path.join(d, 'perf-compare.json'), JSON.stringify({ noiseBandPct: -5, minSamples: 0, maxErrorPct: 999, sampleGapPct: 500, errorPpBand: -1 }), 'utf8');
    const low: any = loadCompareThresholds(d);
    expect(low.source).toBe('file');
    expect(low.thresholds).toEqual({ noiseBandPct: 0, minSamples: 1, maxErrorPct: 100, sampleGapPct: 100, errorPpBand: 0 });
    fs.writeFileSync(path.join(d, 'perf-compare.json'), JSON.stringify({ noiseBandPct: 200, minSamples: -3, maxErrorPct: -2, sampleGapPct: -1, errorPpBand: 500 }), 'utf8');
    const high: any = loadCompareThresholds(d);
    expect(high.thresholds).toEqual({ noiseBandPct: 100, minSamples: 1, maxErrorPct: 0, sampleGapPct: 0, errorPpBand: 100 });
  });

  it('损坏 JSON / 非对象 JSON / 非法字段 → 回落默认，不抛', () => {
    const d = tmpDir();
    fs.writeFileSync(path.join(d, 'perf-compare.json'), '{broken', 'utf8');
    const r1: any = loadCompareThresholds(d);
    expect(r1).toEqual({ thresholds: DEFAULT_THRESHOLDS, source: 'default' });
    expect(r1.thresholds).not.toBe(DEFAULT_THRESHOLDS);
    fs.writeFileSync(path.join(d, 'perf-compare.json'), '[1,2,3]', 'utf8');
    const r2: any = loadCompareThresholds(d);
    expect(r2).toEqual({ thresholds: DEFAULT_THRESHOLDS, source: 'default' });
    fs.writeFileSync(path.join(d, 'perf-compare.json'), JSON.stringify({ noiseBandPct: 'abc', minSamples: null, maxErrorPct: {}, sampleGapPct: true, errorPpBand: [] }), 'utf8');
    const r3: any = loadCompareThresholds(d);
    expect(r3.source).toBe('file');
    expect(r3.thresholds).toEqual(DEFAULT_THRESHOLDS);
  });
});
