/**
 * 运行结果页签的「本次结果」面板（M2-F）。
 *
 * 结构（docs/方案-压力测试运行页-UI-v2.md §2.1）：
 *   运行头（序号 / 状态 / 时间参数 / 打开报告·目录 / 导出）
 *   → 结论条（8 态 + 无对比数据，G-UI-03 首次运行映射）
 *   → 可比性 chips
 *   → 本次指标（.perf-stats，样本数恒为第一个 <b> —— r10 红线）
 *   → 逐指标对比表（仅 comparable === true 渲染）
 *   → 分接口（本次，只取 metrics.byLabel）
 *   → 产物区 / 未保存说明
 *
 * 数据来源：优先 perf:runs 取到的完整 RunRecord；未取到/失败时降级用 jmeter:done + stats 渲染。
 * 不复用 <Panel>（它不接受 className），手写同样的 .pnl / .pnl-head / .pnl-title / .pnl-meta / .pnl-body。
 */
import { useState } from 'react';
import type { JmeterDone, RunRecord, CompareSnapshot } from '../../types';
import {
  pad3, verdictView, reasonChips, metricValueText, deltaText, metricJudge, METRIC_NAMES,
  statusMeta, statsToMetrics, outRootOfRunDir, formatClock, formatDuration, shortenPath, msText,
} from './resultFormat';

export interface ResultPanelProps {
  done: JmeterDone;
  record: RunRecord | null;
  recordState: 'idle' | 'loading' | 'ok' | 'error';
  jtlRows: number | null;
  /** 当前页面选中值（record 缺失时的导出兜底目标） */
  jmxPath: string;
  outDir: string;
  onOpenPath: (p: string) => void;
  onRetryRecord: () => void;
  onRefreshRecord: () => void;
  addToast: (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

interface LabelRow {
  label?: unknown;
  samples?: unknown;
  errors?: unknown;
  errorPct?: unknown;
  p90?: unknown;
}

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function omittedReasonText(reason: string): string {
  if (reason === 'bytes') return '结果文件超过 256 MB';
  if (reason === 'rows') return '结果行数超过 200 万行';
  if (reason === 'unparsable') return '结果文件无法解析或没有有效数据行';
  return reason || '结果文件超限或无法解析';
}

function statusNoMetricsText(status: string): string {
  switch (status) {
    case 'failed': return '运行失败，未解析到可用指标。请查看控制台日志或 jmeter.log 定位退出原因。';
    case 'interrupted': return '运行已中断，未解析到可用指标。';
    case 'aborted': return '运行已中止，未解析到可用指标。';
    case 'invalid': return '运行无效，未解析到可用指标。';
    default: return '没解析到统计（脚本可能没有 Sampler，或结果文件为空）。完整输出见左侧控制台。';
  }
}

export function ResultPanel({
  done, record, recordState, jtlRows, jmxPath, outDir, onOpenPath, onRetryRecord, onRefreshRecord, addToast,
}: ResultPanelProps) {
  const [exporting, setExporting] = useState<'' | 'compare' | 'metrics' | 'summary'>('');

  const snap: CompareSnapshot | null = record ? record.compare : (done.compare ?? null);
  const seq = Math.max(0, Number(record?.seq ?? done.seq ?? 0) || 0);
  const status = record?.status || done.status || (done.ok ? 'success' : 'failed');
  const st = statusMeta(status);
  const artifacts = record?.artifacts ?? {
    dir: done.runDir || '',
    jtl: done.jtlPath || '',
    log: done.logPath || '',
    engineLog: '',
    report: done.reportDir || '',
    summary: '',
    compareMd: '',
    metricsCsv: '',
  };
  const saved = record ? !!record.saved : (done.saved !== undefined ? !!done.saved : true);
  const metrics = record?.metrics ?? statsToMetrics(done.stats);
  const metricsSource = record?.metricsSource || done.metricsSource || '';
  // M3-D：metrics.omitted（run.json / 回读记录）或 jmeter:done.omitted（{reason}）任一命中都按「指标未解析（超限）」展示
  const doneOmitted = done.omitted && typeof done.omitted === 'object' ? done.omitted : null;
  const omitted = !!(metrics && metrics.omitted === true) || !!doneOmitted;
  const omittedReason = String(metrics?.omittedReason || doneOmitted?.reason || '');
  const omittedDetail = omittedReason ? omittedReasonText(omittedReason) : '';
  const isConsole = metricsSource === 'console';
  const isLegacy = metricsSource === 'legacy';
  const labelRows: LabelRow[] = metrics && !omitted && Array.isArray(metrics.byLabel)
    ? (metrics.byLabel as LabelRow[])
    : [];
  const truncated = !!(metrics && metrics.truncated === true);
  const topErr = done.stats?.topErrorCode || null;
  const errObj = record ? record.error : null;
  const errorMsg = errObj ? String(errObj.message || '') : '';

  // ---- 运行头副行 ----
  const subParts: string[] = [];
  if (record) {
    if (record.startedAt) subParts.push(formatClock(record.startedAt));
    const dm = record.durationMs != null
      ? formatDuration(record.durationMs)
      : (record.endedAt && record.startedAt ? formatDuration(Date.parse(record.endedAt) - Date.parse(record.startedAt)) : '');
    if (dm) subParts.push(`耗时 ${dm}`);
    if (record.exitCode != null) subParts.push(`退出码 ${record.exitCode}`);
    const th = Number(record.params?.threads) || 0;
    const lp = Number(record.params?.loops) || 0;
    subParts.push(`${th > 0 ? th : '默认'} 线程 × ${lp > 0 ? lp : '默认'} 循环`);
    const jv = record.params?.jmeterVersion || '';
    const jmaj = Number(record.params?.javaMajor) || 0;
    if (jv || jmaj) subParts.push(`JMeter ${jv || '未知'} / Java ${jmaj || '未知'}`);
  } else {
    if (done.code != null) subParts.push(`退出码 ${done.code}`);
    const th = done.stats ? '完成' : '';
    if (th) subParts.push(th);
  }
  const runSub = subParts.join(' · ');
  const metaLine = `#${pad3(seq)} · ${st.word}`;

  // ---- 结论条 ----
  const v = verdictView(snap);
  const chips = snap ? reasonChips(snap) : [];
  const snapThresholds = snap?.thresholds || null;
  const ruleText = snapThresholds
    ? `判定规则：同脚本 + 同参数 + 有效且样本 ≥ ${snapThresholds.minSamples} · 噪声带 ±${snapThresholds.noiseBandPct}% · 错误率按百分点带 ±${snapThresholds.errorPpBand} pp 且优先`
    : '判定规则：同脚本 + 同参数 + 有效且样本 ≥ 30 · 噪声带 ±5% · 错误率按百分点带 ±1 pp 且优先';

  const baselineText = (() => {
    if (!snap || !snap.baselineRunId) return '';
    const num = snap.baselineSeq != null ? `#${pad3(snap.baselineSeq)}` : '';
    const suffix = snap.baselineLocked ? '（已锁定）' : snap.baselineFallback ? '（上一跑不可比，已回退）' : '（自动）';
    return `基线 ${num}${suffix}`.replace(/\s+/g, ' ').trim();
  })();

  // ---- 导出 ----
  const exportJmx = record?.script?.path || jmxPath;
  const exportOutRoot = record?.artifacts?.dir ? outRootOfRunDir(record.artifacts.dir) : outDir;
  const canTarget = !!(exportJmx && exportOutRoot && seq >= 1);
  const canExportCompare = canTarget && !!(snap && snap.baselineRunId);
  const canExportMetrics = canTarget && !!metrics && !omitted && metricsSource !== '';
  const canExportSummary = canTarget;
  const doExport = async (what: 'compare' | 'metrics' | 'summary') => {
    if (exporting || !canTarget) return;
    setExporting(what);
    try {
      const r = await window.electronAPI.perfExport({ jmxPath: exportJmx, outDir: exportOutRoot, seq, what });
      if (!r.success || !r.data) {
        addToast(`导出失败：${r.error || '未知错误'}`, 'error');
        return;
      }
      const name = r.data.path.split(/[\\/]/).pop() || r.data.path;
      addToast(`已导出 ${name}：${shortenPath(r.data.path)}`, 'success');
      onRefreshRecord();
    } catch (e) {
      addToast(`导出失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setExporting('');
    }
  };

  const hasAnyArtifact = !!(
    artifacts.report || artifacts.jtl || artifacts.log || artifacts.engineLog || artifacts.dir
    || artifacts.compareMd || artifacts.metricsCsv || artifacts.summary
  );

  const fmtCell = (text: string) => (text === '—' ? <span className="perf-na">—</span> : <>{text}</>);

  // ---- 指标卡（样本数永远第一个 <b>） ----
  const statCards: Array<{ label: string; value: string }> = [];
  if (metrics && !omitted) {
    statCards.push({ label: '样本数', value: isFiniteNum(metrics.samples) ? String(metrics.samples) : '—' });
    if (jtlRows != null) statCards.push({ label: 'jtl 行数', value: String(jtlRows) });
    statCards.push({ label: '平均', value: isFiniteNum(metrics.avg) ? `${metrics.avg} ms` : '—' });
    statCards.push({
      label: '最小 / 最大',
      value: isFiniteNum(metrics.min) && isFiniteNum(metrics.max) ? `${metrics.min} / ${metrics.max} ms` : '—',
    });
    const p90 = isFiniteNum(metrics.p90) ? metrics.p90 : null;
    const p95 = isFiniteNum(metrics.p95) ? metrics.p95 : null;
    statCards.push({ label: 'P90 / P95', value: p90 != null && p95 != null ? `${p90} / ${p95} ms` : '—' });
    statCards.push({ label: 'TPS', value: isFiniteNum(metrics.tps) ? String(metrics.tps) : '—' });
    const errCount = isFiniteNum(metrics.errors) ? metrics.errors : null;
    statCards.push({
      label: '错误数',
      value: errCount == null ? '—' : `${errCount}${topErr ? `（${topErr.code}×${topErr.count}）` : ''}`,
    });
  }

  const deltas = snap && snap.comparable === true && Array.isArray(snap.deltas) ? snap.deltas : [];
  const baseSeqLabel = snap && snap.baselineSeq != null ? `#${pad3(snap.baselineSeq)}` : '基线';
  const curSeqLabel = `#${pad3(seq)}`;

  return (
    <section className="pnl perf-result">
      <header className="pnl-head">
        <div className="pnl-title">本次结果</div>
        <span className="pnl-meta">{metaLine}</span>
      </header>
      <div className="pnl-body">
        {/* 运行头 */}
        <div className="perf-runhead">
          <div className="perf-runhead-main">
            <div className="perf-runhead-title">
              <span className="perf-seq-badge">#{pad3(seq)}</span>
              <span>第 {seq} 次运行</span>
              <span className={`perf-status ${st.tone}`}>{st.word}</span>
            </div>
            {runSub && <div className="perf-runhead-sub">{runSub}</div>}
          </div>
          <div className="perf-runhead-actions">
            {artifacts.report && (
              <button className="btn btn-primary btn-sm" onClick={() => onOpenPath(artifacts.report)}>打开 HTML 报告</button>
            )}
            {artifacts.dir && (
              <button className="btn btn-ghost btn-sm" onClick={() => onOpenPath(artifacts.dir)}>打开目录</button>
            )}
            <button
              className="btn btn-ghost btn-sm"
              disabled={!canExportCompare || exporting !== ''}
              aria-busy={exporting === 'compare'}
              title={canExportCompare ? '导出 compare.md 到该次运行目录' : '本次没有对比快照，无法导出 compare.md'}
              onClick={() => void doExport('compare')}
            >导出 compare.md</button>
            <button
              className="btn btn-ghost btn-sm"
              disabled={!canExportSummary || exporting !== ''}
              aria-busy={exporting === 'summary'}
              title={canExportSummary ? '导出 summary.md 到该次运行目录' : '本次没有可导出的运行记录'}
              onClick={() => void doExport('summary')}
            >导出 summary.md</button>
            <button
              className="btn btn-ghost btn-sm"
              disabled={!canExportMetrics || exporting !== ''}
              aria-busy={exporting === 'metrics'}
              title={canExportMetrics ? '导出 metrics.csv 到该次运行目录' : '本次没有可导出的指标（指标未解析或来源为空）'}
              onClick={() => void doExport('metrics')}
            >导出 metrics.csv</button>
          </div>
        </div>

        {recordState === 'error' && (
          <p className="perf-note">
            运行记录读取失败，产物列表可能不完整。
            <button className="btn btn-ghost btn-sm" onClick={onRetryRecord}>重试</button>
          </p>
        )}

        {/* 结论条 */}
        <div className={`perf-verdict ${v.tone}`} role="status" aria-live="polite" aria-atomic="true">
          <span className="perf-verdict-glyph" aria-hidden="true">{v.glyph}</span>
          <div className="perf-verdict-main">
            <strong className="perf-verdict-word">{v.word}</strong>
            <p className="perf-verdict-reason">{v.reason}</p>
          </div>
          {baselineText && (
            <div className="perf-verdict-side">
              <span className="perf-verdict-base">{baselineText}</span>
            </div>
          )}
        </div>

        {chips.length > 0 && (
          <div className="perf-chips">
            {chips.map(c => (
              <span key={c.key} className={`perf-chip${c.warn ? ' is-warn' : ''}`}>{c.text}</span>
            ))}
          </div>
        )}

        {v.note && <p className="perf-note">{v.note}</p>}

        {/* 本次指标 */}
        <div className="perf-sec">本次指标</div>
        {omitted ? (
          <div className="dev-banner is-warn" role="status">
            <div className="text-sm">
              指标未解析（超限）：请改用 HTML 报告{omittedDetail ? `（${omittedDetail}）` : ''}。
            </div>
            {artifacts.report && (
              <button className="dev-banner-act btn btn-ghost btn-sm" onClick={() => onOpenPath(artifacts.report)}>打开 HTML 报告</button>
            )}
          </div>
        ) : metrics ? (
          <>
            {isConsole && <p className="perf-note">指标来自控制台 summary，分位数与分接口不可用</p>}
            {isLegacy && <p className="perf-note">旧记录迁移，仅保留部分指标</p>}
            <div className="perf-stats">
              {statCards.map(c => (
                <div key={c.label} className="perf-stat"><span>{c.label}</span><b>{c.value}</b></div>
              ))}
            </div>
          </>
        ) : (
          <p className="perf-note">{errorMsg || statusNoMetricsText(status)}</p>
        )}

        {/* 逐指标对比：仅 comparable === true 才渲染 */}
        {deltas.length > 0 && (
          <>
            <div className="perf-sec">
              逐指标对比 <span className="perf-sec-note">基线 {baseSeqLabel} → 本次 {curSeqLabel}</span>
            </div>
            <div className="perf-tbl-wrap" role="region" aria-label="逐指标对比表" tabIndex={0}>
              <table className="tbl perf-metric-tbl perf-compare-tbl">
                <thead>
                  <tr>
                    <th>指标</th>
                    <th className="num">基线 {baseSeqLabel}</th>
                    <th className="num">本次 {curSeqLabel}</th>
                    <th className="num">变化</th>
                    <th>判定</th>
                  </tr>
                </thead>
                <tbody>
                  {deltas.map(d => {
                    const judge = metricJudge(d.verdict);
                    return (
                      <tr key={d.metric}>
                        <td>{METRIC_NAMES[d.metric] || d.metric}</td>
                        <td className="num">{fmtCell(metricValueText(d.metric, d.baseline))}</td>
                        <td className="num">{fmtCell(metricValueText(d.metric, d.current))}</td>
                        <td className="num">{fmtCell(deltaText(d))}</td>
                        <td>
                          {judge.text === '—'
                            ? <span className="perf-na">—</span>
                            : <span className={`perf-judge ${judge.cls}`}>{judge.text}</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}

        {/* 分接口（本次） */}
        {metrics && !omitted && (
          <>
            <div className="perf-sec">
              分接口（本次）
              {labelRows.length > 0 && (
                <span className="perf-sec-note">按错误数降序 → 样本数降序 → label 升序 · 最多 100 个</span>
              )}
            </div>
            {labelRows.length === 0 ? (
              <p className="perf-note">本次没有分接口数据（指标来自控制台汇总或旧记录迁移）</p>
            ) : (
              <>
                <div className="perf-tbl-wrap" role="region" aria-label="分接口指标表（本次）" tabIndex={0}>
                  <table className="tbl perf-label-tbl">
                    <thead>
                      <tr>
                        <th>接口</th>
                        <th className="num">样本</th>
                        <th className="num">错误数</th>
                        <th className="num">错误率</th>
                        <th className="num">P90</th>
                      </tr>
                    </thead>
                    <tbody>
                      {labelRows.map((g, i) => {
                        const label = String(g.label == null ? '' : g.label);
                        const errs = isFiniteNum(g.errors) ? g.errors : null;
                        return (
                          <tr key={`${label}-${i}`}>
                            <td>{label || '—'}</td>
                            <td className="num">{isFiniteNum(g.samples) ? String(g.samples) : <span className="perf-na">—</span>}</td>
                            <td className="num">
                              {errs != null && errs > 0 && <span className="perf-harm" aria-hidden="true" />}
                              {errs != null ? String(errs) : <span className="perf-na">—</span>}
                            </td>
                            <td className="num">
                              {isFiniteNum(g.errorPct) ? `${g.errorPct.toFixed(2)}%` : <span className="perf-na">—</span>}
                            </td>
                            <td className="num">{fmtCell(msText(isFiniteNum(g.p90) ? g.p90 : null))}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {truncated && <p className="perf-note">仅显示前 100 个接口（按错误数、样本数排序）</p>}
              </>
            )}
          </>
        )}

        {/* 产物区 */}
        <div className="perf-sec">产物</div>
        {hasAnyArtifact ? (
          <div className="perf-artifacts">
            {artifacts.report && (
              <button className="btn btn-primary btn-sm" onClick={() => onOpenPath(artifacts.report)}>打开 HTML 报告</button>
            )}
            {artifacts.jtl && (
              <button className="btn btn-ghost btn-sm" onClick={() => onOpenPath(artifacts.jtl)}>打开 result.jtl</button>
            )}
            {artifacts.log && (
              <button className="btn btn-ghost btn-sm" onClick={() => onOpenPath(artifacts.log)}>打开 jmeter.log</button>
            )}
            {artifacts.engineLog && (
              <button className="btn btn-ghost btn-sm" onClick={() => onOpenPath(artifacts.engineLog)}>打开引擎日志</button>
            )}
            {artifacts.dir && (
              <button className="btn btn-ghost btn-sm" onClick={() => onOpenPath(artifacts.dir)}>打开运行目录</button>
            )}
            {artifacts.compareMd && (
              <button className="btn btn-ghost btn-sm" onClick={() => onOpenPath(artifacts.compareMd)}>打开 compare.md</button>
            )}
            {artifacts.metricsCsv && (
              <button className="btn btn-ghost btn-sm" onClick={() => onOpenPath(artifacts.metricsCsv)}>打开 metrics.csv</button>
            )}
            {artifacts.summary && (
              <button className="btn btn-ghost btn-sm" onClick={() => onOpenPath(artifacts.summary)}>打开 summary.md</button>
            )}
          </div>
        ) : (
          <p className="perf-note">
            {saved
              ? '本次制品已清理，仅保留 run.json 摘要与对比结论。'
              : '本次未保存制品：结果与日志在运行结束后已清理，仅保留 run.json 摘要与对比结论。'}
          </p>
        )}

        {snap && <p className="perf-note">{ruleText}</p>}
      </div>
    </section>
  );
}
