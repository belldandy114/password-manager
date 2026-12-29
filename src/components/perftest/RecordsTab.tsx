/**
 * 运行记录页签（M2-F + M4-E，docs/方案-压力测试运行页-UI-v2.md §3）。
 *
 * 按脚本归组：当前 jmxPath + outDir 定义一个脚本，数据来自 perf:runs（seq 降序，只读 run.json）。
 * 行操作：设为基线 / 取消锁定 · 导出（compare.md）· 导出摘要（summary.md）· 导出指标（metrics.csv）· 报告 · 目录 · 删除。
 * M4-E：行内「删除」与顶部「清理（保留最近 20 次）」都走二次确认 Modal（复用 .modal）；
 *      清理先 perf:prune dryRun 预览（列出将被清的 seq 与释放空间），确认后再实际清理（只清制品、保留 run.json）。
 * 本页签只在 rightTab === 'records' 时挂载（父组件条件渲染），请求/状态都随挂载进行。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunRecord, PerfPruneData } from '../../types';
import { Modal } from '../Modal';
import {
  pad3, formatDateTime, recordVerdict, baseName, shortenPath, msText, formatDuration, formatBytes,
} from './resultFormat';

export interface LockedBaseline {
  runId: string | null;
  seq: number | null;
}

export interface RecordsTabProps {
  jmxPath: string;
  outDir: string;
  running: boolean;
  /** 变化即重新请求（运行完成 / 设为基线 / 导出后由父组件 +1） */
  refreshKey: number;
  addToast: (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
  onOpenPath: (p: string) => void;
  locked: LockedBaseline;
  onLockedChange: (v: LockedBaseline) => void;
}

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const PRUNE_KEEP = 20;

type ModalState =
  | { kind: 'delete'; rec: RunRecord }
  | { kind: 'prune'; preview: PerfPruneData }
  | null;

export function RecordsTab({
  jmxPath, outDir, running, refreshKey, addToast, onOpenPath, locked, onLockedChange,
}: RecordsTabProps) {
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [scriptKey, setScriptKey] = useState('');
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [err, setErr] = useState('');
  /** 行内异步操作锁：`${runId}:lock` / `:exp` / `:sum` / `:met`，防重复点击 */
  const [busy, setBusy] = useState('');
  /** M4-E：删除确认 / 清理预览（dryRun）与确认 */
  const [modal, setModal] = useState<ModalState>(null);
  const [modalBusy, setModalBusy] = useState(false);
  const [pruneBusy, setPruneBusy] = useState(false);
  const reqSeqRef = useRef(0);

  const hasTarget = !!(jmxPath && outDir);

  const load = useCallback(async () => {
    const my = ++reqSeqRef.current;
    if (!jmxPath || !outDir) {
      setRuns([]);
      setScriptKey('');
      setLoaded(false);
      setErr('');
      setLoading(false);
      return;
    }
    setLoading(true);
    setErr('');
    try {
      const r = await window.electronAPI.perfRuns({ jmxPath, outDir });
      if (my !== reqSeqRef.current) return;
      if (!r.success || !r.data) {
        setErr(r.error || '读取运行记录失败');
        return;
      }
      setRuns(Array.isArray(r.data.runs) ? r.data.runs : []);
      setScriptKey(String(r.data.scriptKey || ''));
      setLoaded(true);
      onLockedChange({
        runId: r.data.lockedBaselineRunId ?? null,
        seq: r.data.lockedBaselineSeq ?? null,
      });
    } catch (e) {
      if (my === reqSeqRef.current) setErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (my === reqSeqRef.current) setLoading(false);
    }
  }, [jmxPath, outDir, onLockedChange]);

  useEffect(() => {
    void load();
    return () => { reqSeqRef.current += 1; };
  }, [load, refreshKey]);

  const scriptName = (runs[0]?.script?.name) || (jmxPath ? baseName(jmxPath) : '');
  const metaText = !hasTarget
    ? '未选择脚本'
    : loaded
      ? `${scriptName || '未命名脚本'} · 共 ${runs.length} 次`
      : (loading ? '读取中…' : (scriptName || '未选择脚本'));

  const setBaseline = async (rec: RunRecord, unlock: boolean) => {
    if (busy) return;
    setBusy(`${rec.runId}:lock`);
    try {
      const r = await window.electronAPI.perfBaselineSet({ jmxPath, outDir, runId: unlock ? null : rec.runId });
      if (!r.success || !r.data) {
        addToast(r.error || '设置基线失败', 'error');
        return; // 失败不改锁定态（界面保持原值 = 回滚语义）
      }
      onLockedChange({
        runId: r.data.lockedBaselineRunId ?? null,
        seq: r.data.lockedBaselineSeq ?? null,
      });
      addToast(
        unlock
          ? '已取消锁定，后续运行自动与上一跑比较（不可比时回退到最近一次可比运行）'
          : `已把第 ${pad3(rec.seq)} 次设为锁定基线，后续运行都以它为准（历史已记录的结论不重算）`,
        'success',
      );
      await load();
    } catch (e) {
      addToast(`设置基线失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setBusy('');
    }
  };

  /** M4-E：三种导出共用一条（compare.md / summary.md / metrics.csv）；成功后 load() 刷新记录（回填 artifacts） */
  const exportFile = async (rec: RunRecord, what: 'compare' | 'metrics' | 'summary') => {
    if (busy) return;
    const tag = what === 'compare' ? 'exp' : what === 'summary' ? 'sum' : 'met';
    setBusy(`${rec.runId}:${tag}`);
    try {
      const r = await window.electronAPI.perfExport({ jmxPath, outDir, seq: rec.seq, what });
      if (!r.success || !r.data) {
        addToast(`导出失败：${r.error || '未知错误'}`, 'error');
        return;
      }
      const name = r.data.path.split(/[\\/]/).pop() || r.data.path;
      addToast(`已导出 ${name}：${shortenPath(r.data.path, 60)}`, 'success');
      await load();
    } catch (e) {
      addToast(`导出失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setBusy('');
    }
  };

  /** M4-E：点「清理」先 dryRun 预览（列出将清理的 seq 与释放空间），确认后再实际执行 */
  const openPrune = async () => {
    if (pruneBusy || !hasTarget || !scriptKey || running) return;
    setPruneBusy(true);
    try {
      const r = await window.electronAPI.perfPrune({ outDir, scriptKey, keep: PRUNE_KEEP, dryRun: true });
      if (!r.success || !r.data) { addToast(`清理预览失败：${r.error || '未知错误'}`, 'error'); return; }
      setModal({ kind: 'prune', preview: r.data });
    } catch (e) {
      addToast(`清理预览失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setPruneBusy(false);
    }
  };

  const closeModal = () => {
    if (modalBusy) return;
    const kind = modal ? modal.kind : '';
    setModal(null);
    if (kind === 'delete') addToast('已取消删除', 'info');
    else if (kind === 'prune') addToast('已取消清理', 'info');
  };

  const confirmDelete = async () => {
    if (!modal || modal.kind !== 'delete' || modalBusy || !scriptKey) return;
    const rec = modal.rec;
    setModalBusy(true);
    try {
      const r = await window.electronAPI.perfRunDelete({ outDir, scriptKey, seq: rec.seq });
      if (!r.success || !r.data) { addToast(`删除失败：${r.error || '未知错误'}`, 'error'); return; }
      const removed = Array.isArray(r.data.artifactsRemoved) && r.data.artifactsRemoved.length
        ? `（含 ${r.data.artifactsRemoved.join('、')}）` : '';
      addToast(r.data.deleted ? `已删除第 ${pad3(rec.seq)} 次运行${removed}` : `第 ${pad3(rec.seq)} 次运行已不存在`, 'success');
      setModal(null);
      await load();
    } catch (e) {
      addToast(`删除失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setModalBusy(false);
    }
  };

  const confirmPrune = async () => {
    if (!modal || modal.kind !== 'prune' || modalBusy || !scriptKey) return;
    setModalBusy(true);
    try {
      const r = await window.electronAPI.perfPrune({ outDir, scriptKey, keep: PRUNE_KEEP, dryRun: false });
      if (!r.success || !r.data) { addToast(`清理失败：${r.error || '未知错误'}`, 'error'); return; }
      const n = Array.isArray(r.data.deleted) ? r.data.deleted.length : 0;
      const total = (r.data.deleted || []).reduce((s, x) => s + (Number(x && x.freedBytes) || 0), 0);
      addToast(n > 0 ? `已清理 ${n} 次运行的制品，释放 ${formatBytes(total)}` : '没有需要清理的旧制品', 'success');
      setModal(null);
      await load();
    } catch (e) {
      addToast(`清理失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setModalBusy(false);
    }
  };

  const prunePreview = modal && modal.kind === 'prune' ? modal.preview : null;
  const pruneItems = prunePreview && Array.isArray(prunePreview.deleted) ? prunePreview.deleted : [];
  const pruneTotal = pruneItems.reduce((s, x) => s + (Number(x && x.freedBytes) || 0), 0);

  return (
    <>
      <section className="pnl perf-records">
        <header className="pnl-head">
          <div className="pnl-title">运行记录</div>
          <span className="pnl-meta">{metaText}</span>
          <div className="pnl-tools">
            <button
              className="btn btn-ghost btn-sm"
              disabled={!hasTarget || loading || running || !scriptKey || pruneBusy}
              aria-busy={pruneBusy}
              title={running ? '运行中不能清理旧运行制品' : `只清理旧运行的制品（result.jtl / 报告 / 日志），保留 run.json 摘要；保留最近 ${PRUNE_KEEP} 次`}
              onClick={() => void openPrune()}
            >清理（保留最近 {PRUNE_KEEP} 次）</button>
            <button
              className="btn btn-ghost btn-sm"
              disabled={!hasTarget || loading}
              aria-busy={loading}
              title="重新读取该脚本的运行记录（只读 run.json）"
              onClick={() => void load()}
            >刷新</button>
          </div>
        </header>
        <div className="pnl-body" aria-busy={loading}>
          {!hasTarget ? (
            <p className="perf-note">先在左侧选择 JMX 脚本与输出目录；运行记录按脚本归组</p>
          ) : (
            <>
              <div className="perf-records-ctx">
                <span>脚本 <code title={jmxPath}>{baseName(jmxPath)}</code></span>
                <span>输出目录 <code title={outDir}>{shortenPath(outDir, 48)}</code></span>
                <span>{locked.runId ? `基线 #${pad3(locked.seq)}（已锁定）` : '基线 自动（上一跑）'}</span>
              </div>

              {err && (
                <div className="dev-banner is-error" role="alert">
                  <div className="text-sm">运行记录读取失败：{err}</div>
                  <button className="dev-banner-act btn btn-ghost btn-sm" onClick={() => void load()}>重试</button>
                </div>
              )}

              {loading && !loaded && !err && (
                <p className="perf-note">正在读取运行记录…</p>
              )}

              {loaded && runs.length === 0 && !err && (
                <p className="perf-note">还没有运行记录；完成一次运行（开启保存或仅保留 run.json）后会在这里出现</p>
              )}

              {runs.length > 0 && (
                <div className="perf-tbl-wrap" role="region" aria-label="运行记录表" tabIndex={0}>
                  <table className="tbl perf-hist-tbl perf-records-tbl">
                    <caption className="sr-only">脚本 {scriptName || '当前脚本'} 的运行记录，按序号从新到旧</caption>
                    <thead>
                      <tr>
                        <th>序号</th>
                        <th className="perf-col-md">开始时间</th>
                        <th className="perf-col-md">负载</th>
                        <th className="num">样本数</th>
                        <th className="num">错误率</th>
                        <th className="num perf-col-md">P90</th>
                        <th className="num">TPS</th>
                        <th>结论</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {runs.map(rec => {
                        const m = rec.metrics || null;
                        const samples = m && isFiniteNum(m.samples) ? m.samples : null;
                        const errorPct = m && isFiniteNum(m.errorPct) ? m.errorPct : null;
                        const p90 = m && isFiniteNum(m.p90) ? m.p90 : null;
                        const tps = m && isFiniteNum(m.tps) ? m.tps : null;
                        const th = Number(rec.params?.threads) || 0;
                        const lp = Number(rec.params?.loops) || 0;
                        const loadText = th > 0 || lp > 0 ? `${th > 0 ? th : '默认'} × ${lp > 0 ? lp : '默认'}` : '默认';
                        const overrideBad = rec.params && (rec.params.threadsEffective === false || rec.params.loopsEffective === false);
                        const isLockedRow = !!locked.runId && locked.runId === rec.runId;
                        const canLock = rec.status === 'success' && rec.metricsSource === 'jtl'
                          && !!m && m.omitted !== true;
                        const canExport = !!(rec.compare && rec.compare.baselineRunId);
                        const lockBusy = busy === `${rec.runId}:lock`;
                        const expBusy = busy === `${rec.runId}:exp`;
                        const sumBusy = busy === `${rec.runId}:sum`;
                        const metBusy = busy === `${rec.runId}:met`;
                        const isRunningRow = running || rec.status === 'running';
                        const v = recordVerdict(rec);
                        const dt = formatDateTime(rec.startedAt || '');
                        const dur = formatDuration(rec.durationMs);
                        return (
                          <tr key={rec.runId || `${rec.seq}`} className={isLockedRow ? 'is-baseline' : undefined}>
                            <td><span className="perf-seq-badge">#{pad3(rec.seq)}</span></td>
                            <td className="perf-hist-time perf-col-md" title={rec.startedAt || ''}>
                              {dt.text}{dur ? <span className="perf-hist-time-sub"> · {dur}</span> : null}
                            </td>
                            <td className="perf-col-md">
                              {loadText}
                              {overrideBad && (
                                <span className="perf-override-warn" title="覆盖未生效：脚本缺少 __P(threads,…) / __P(loops,…)" aria-hidden="true"> ⚠</span>
                              )}
                            </td>
                            <td className="num">{samples != null ? String(samples) : <span className="perf-na">—</span>}</td>
                            <td className="num">
                              {errorPct != null && errorPct > 0 && <span className="perf-harm" aria-hidden="true" />}
                              {errorPct != null ? `${errorPct.toFixed(2)}%` : <span className="perf-na">—</span>}
                            </td>
                            <td className="num perf-col-md">
                              {p90 != null ? msText(p90) : <span className="perf-na">—</span>}
                            </td>
                            <td className="num">{tps != null ? tps.toFixed(2) : <span className="perf-na">—</span>}</td>
                            <td>
                              {v.text === '—'
                                ? <span className="perf-na" title={v.title}>—</span>
                                : <span className={`perf-judge${v.cls ? ` ${v.cls}` : ''}`} title={v.title}>{v.text}</span>}
                            </td>
                            <td>
                              <span className="perf-hist-actions">
                                {isLockedRow ? (
                                  <button
                                    className="btn btn-ghost btn-sm"
                                    disabled={!!busy}
                                    aria-busy={lockBusy}
                                    title="取消锁定后，后续运行自动与上一跑比较（不可比时回退到最近一次可比运行）"
                                    onClick={() => void setBaseline(rec, true)}
                                  >取消锁定</button>
                                ) : (
                                  <button
                                    className="btn btn-ghost btn-sm"
                                    disabled={!!busy || !canLock || running}
                                    aria-busy={lockBusy}
                                    title={canLock && !running
                                      ? '把这次运行设为锁定基线，后续运行都以它为准'
                                      : '仅成功且指标完整（来自 result.jtl）的运行可设为基线'}
                                    onClick={() => void setBaseline(rec, false)}
                                  >设为基线</button>
                                )}
                                <button
                                  className="btn btn-ghost btn-sm"
                                  disabled={!!busy || !canExport}
                                  aria-busy={expBusy}
                                  title={canExport ? '导出 compare.md 到该次运行目录' : '本次没有对比快照'}
                                  onClick={() => void exportFile(rec, 'compare')}
                                >导出</button>
                                <button
                                  className="btn btn-ghost btn-sm"
                                  disabled={!!busy}
                                  aria-busy={sumBusy}
                                  title="导出 summary.md 到该次运行目录（M4）"
                                  onClick={() => void exportFile(rec, 'summary')}
                                >导出摘要</button>
                                <button
                                  className="btn btn-ghost btn-sm"
                                  disabled={!!busy}
                                  aria-busy={metBusy}
                                  title="导出 metrics.csv 到该次运行目录"
                                  onClick={() => void exportFile(rec, 'metrics')}
                                >导出指标</button>
                                {rec.artifacts?.report ? (
                                  <button className="btn btn-ghost btn-sm" onClick={() => onOpenPath(rec.artifacts.report)}>报告</button>
                                ) : null}
                                {rec.artifacts?.dir ? (
                                  <button className="btn btn-ghost btn-sm" onClick={() => onOpenPath(rec.artifacts.dir)}>目录</button>
                                ) : null}
                                <button
                                  className="btn btn-ghost btn-sm"
                                  disabled={!!busy || isRunningRow}
                                  title={isRunningRow ? '运行中不能删除运行目录' : `删除第 ${pad3(rec.seq)} 次运行的整个目录（不可恢复）`}
                                  onClick={() => setModal({ kind: 'delete', rec })}
                                >删除</button>
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      </section>

      {/* M4-E：删除确认 / 清理预览（dryRun）与确认 —— 复用既有 Modal（.modal，玻璃自动 --glass-modal） */}
      <Modal
        open={modal !== null}
        onClose={closeModal}
        title={modal && modal.kind === 'delete'
          ? `删除运行记录 · #${pad3(modal.rec.seq)}`
          : `清理旧运行制品（保留最近 ${PRUNE_KEEP} 次）`}
        size="md"
        footer={modal && modal.kind === 'delete' ? (
          <>
            <button className="btn btn-secondary" disabled={modalBusy} onClick={closeModal}>取消</button>
            <button className="btn btn-danger" disabled={modalBusy} aria-busy={modalBusy} onClick={() => void confirmDelete()}>
              {modalBusy ? '删除中…' : '确认删除'}
            </button>
          </>
        ) : (
          <>
            <button className="btn btn-secondary" disabled={modalBusy} onClick={closeModal}>取消</button>
            <button className="btn btn-danger" disabled={modalBusy || pruneItems.length === 0} aria-busy={modalBusy} onClick={() => void confirmPrune()}>
              {modalBusy ? '清理中…' : '确认清理'}
            </button>
          </>
        )}
      >
        {modal && modal.kind === 'delete' ? (
          <>
            <p className="text-sm perf-modal-warn">
              将删除第 {pad3(modal.rec.seq)} 次运行的整个目录（含 result.jtl / 报告 / 日志 / run.json），不可恢复。
            </p>
            <p className="text-sm perf-modal-path" title={modal.rec.artifacts?.dir || ''}>{modal.rec.artifacts?.dir || '（运行目录）'}</p>
          </>
        ) : prunePreview ? (
          <>
            <p className="text-sm perf-modal-warn">
              {pruneItems.length > 0
                ? `将清理以下 ${pruneItems.length} 次运行的制品（只清 result.jtl / 报告 / 日志 / 导出文件，保留 run.json 摘要）；其余 ${prunePreview.kept} 次保留。预计释放 ${formatBytes(pruneTotal)}。`
                : `没有需要清理的旧运行制品（保留最近 ${PRUNE_KEEP} 次，当前 ${prunePreview.kept} 次）。`}
            </p>
            {pruneItems.length > 0 && (
              <ul className="text-sm perf-modal-list">
                {pruneItems.map(it => (
                  <li key={it.seq}>#{pad3(it.seq)} · 预计释放 {formatBytes(it.freedBytes)}</li>
                ))}
              </ul>
            )}
          </>
        ) : null}
      </Modal>
    </>
  );
}
