/**
 * 运行结果 / 运行记录页签的纯展示映射（M2-F）。
 *
 * 只做「快照枚举 → 中文文案 / 格式化」的展示层映射，不改写任何快照数字：
 *  - 结论横幅 8 态 + 「无对比数据」：tone / glyph / 词；首次运行映射按队长裁定 G-UI-03
 *    （仅 verdict === 'no-baseline' 且 baselineRunId === null 显示「首次运行」，其余用 verdictLabel）。
 *  - `reasons[]` / `warnings[]` → chips 文案；`deltas[]` → 逐指标表单元格文案。
 *  - 不依赖 React、不碰 IPC、不取当前时间（纯函数，便于单测与复用）。
 */
import type { CompareSnapshot, JmeterDone, RunRecord } from '../../types';

export type VerdictTone = 'is-ok' | 'is-bad' | 'is-warn' | 'is-muted';

export interface VerdictView {
  word: string;
  tone: VerdictTone;
  glyph: string;
  reason: string;
  /** 结论条下方的补充提示（首次运行 / 不可比时给下一步指引） */
  note: string;
}

const VERDICT_META: Record<string, { word: string; tone: VerdictTone; glyph: string }> = {
  improved: { word: '提升', tone: 'is-ok', glyph: '↑' },
  degraded: { word: '下降', tone: 'is-bad', glyph: '↓' },
  flat: { word: '基本持平', tone: 'is-warn', glyph: '→' },
  mixed: { word: '有升有降', tone: 'is-warn', glyph: '↕' },
  'not-comparable': { word: '不可比', tone: 'is-muted', glyph: '!' },
  invalid: { word: '无效', tone: 'is-muted', glyph: '!' },
  'no-baseline': { word: '无基线', tone: 'is-muted', glyph: '•' },
};

export const FIRST_RUN_REASON = '该脚本还没有可对比的历史运行，本次作为起点；下一次运行会自动与本条比较';
export const NO_COMPARE_WORD = '无对比数据';
export const FIRST_RUN_NOTE = '再跑一次（保持线程数 / 循环 / Ramp-Up 不变）就会自动出现对比；想固定与某次比较，可在运行记录里把它设为基线。';
export const NOT_COMPARABLE_NOTE = '前提不成立，本次与基线数值仅并列展示，不判升降';

/** 快照 → 结论条展示（G-UI-03：首次运行只在 no-baseline 且 baselineRunId===null 时出现） */
export function verdictView(snap: CompareSnapshot | null | undefined): VerdictView {
  if (!snap) {
    return { word: NO_COMPARE_WORD, tone: 'is-muted', glyph: '•', reason: FIRST_RUN_REASON, note: FIRST_RUN_NOTE };
  }
  const code = String(snap.verdict || '');
  const meta = VERDICT_META[code] || { word: String(snap.verdictLabel || NO_COMPARE_WORD), tone: 'is-muted' as VerdictTone, glyph: '•' };
  const firstRun = code === 'no-baseline' && snap.baselineRunId === null;
  const word = firstRun ? '首次运行' : (snap.verdictLabel || meta.word);
  let reason = String(snap.verdictReason || '').trim();
  if (firstRun) reason = FIRST_RUN_REASON;
  if (!reason) reason = firstRun ? FIRST_RUN_REASON : word;
  let note = '';
  if (firstRun) note = FIRST_RUN_NOTE;
  else if (snap.comparable !== true) note = NOT_COMPARABLE_NOTE;
  return { word, tone: meta.tone, glyph: meta.glyph, reason, note };
}

export interface ChipView { key: string; text: string; warn: boolean }

const SUBCAUSE: Record<string, string> = {
  'status-not-success': '运行未成功',
  'samples-below-min': '样本数不足下限',
  'metrics-omitted': '指标被省略',
  'metrics-missing': '缺少指标数据',
};

function subcauseText(field: string): string {
  if (field.startsWith('baseline-')) {
    const rest = field.slice('baseline-'.length);
    return '基线：' + (SUBCAUSE[rest] || rest);
  }
  return SUBCAUSE[field] || field;
}

/** 快照的 reasons[] / warnings[] → chips（阻断原因在前，非阻断告警 is-warn 在后） */
export function reasonChips(snap: CompareSnapshot): ChipView[] {
  const out: ChipView[] = [];
  const reasons = Array.isArray(snap.reasons) ? snap.reasons : [];
  for (const r of reasons) {
    const code = String(r.code || '');
    let text = '';
    if (code === 'no-baseline') text = '没有可比的历史运行';
    else if (code === 'script-changed') text = '脚本内容已改（hash 不同），仅并列展示';
    else if (code === 'params-changed') {
      const diff = Array.isArray(snap.paramsDiff) ? snap.paramsDiff : [];
      const parts = diff.map(d => `${String(d.field)} ${String(d.baseline)}→${String(d.current)}`);
      const fields = Array.isArray(r.fields) ? r.fields : [];
      text = `负载参数不同：${parts.length ? parts.join('；') : fields.join('、')}`;
    } else if (code === 'override-ineffective') text = '线程/循环覆盖未生效（脚本没有 __P(threads,…) / __P(loops,…)）';
    else if (code === 'invalid-run') {
      const fields = Array.isArray(r.fields) ? r.fields : [];
      text = `本次运行无效：${fields.length ? fields.map(subcauseText).join('；') : '运行未成功'}`;
    } else if (code === 'metrics-missing') text = '缺少指标数据';
    else if (code === 'metrics-source') text = '指标来自控制台汇总（非 result.jtl），不参与升降判定';
    else text = code || '原因未知';
    out.push({ key: `r${out.length}-${code}`, text, warn: false });
  }
  const warnings = Array.isArray(snap.warnings) ? snap.warnings : [];
  for (const w of warnings) {
    const code = String(w.code || '');
    let text = '';
    if (code === 'env-changed') text = '环境已变（JMeter/Java 版本不同），结论仅供参考';
    else if (code === 'sample-gap') text = '样本量相差超过 20%，结论仅供参考';
    else text = code || '告警';
    if (w.detail) text += `（${w.detail}）`;
    out.push({ key: `w${out.length}-${code}`, text, warn: true });
  }
  return out;
}

export const METRIC_NAMES: Record<string, string> = {
  tps: 'TPS',
  samples: '样本数',
  spanMs: '时间跨度',
  avg: '平均响应',
  p50: 'P50',
  p90: 'P90',
  p95: 'P95',
  p99: 'P99',
  max: '最大响应',
  errors: '错误数',
  errorPct: '错误率',
};

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const withThousands = (v: number): string => String(Math.round(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** 单侧指标值文案（null / 非数值 → 「—」；不补 0） */
export function metricValueText(metric: string, v: number | null | undefined): string {
  if (!isNum(v)) return '—';
  switch (metric) {
    case 'tps': return v.toFixed(2);
    case 'samples':
    case 'errors': return withThousands(v);
    case 'spanMs': return v >= 10000 ? `${(v / 1000).toFixed(1)} s` : `${withThousands(v)} ms`;
    case 'errorPct': return `${v.toFixed(2)}%`;
    default: return `${Math.round(v)} ms`;
  }
}

/** 变化列文案：默认百分比；errorPct 用百分点（deltaPp）；基线 0 而本次 > 0 → 「—（基线为 0）」 */
export function deltaText(d: { metric: string; deltaPct: number | null; deltaPp?: number | null; verdict: string }): string {
  if (d.metric === 'errorPct') {
    const pp = isNum(d.deltaPp) ? d.deltaPp : null;
    if (pp === null) return '—';
    if (pp > 0) return `+${pp.toFixed(2)} pp`;
    if (pp < 0) return `−${Math.abs(pp).toFixed(2)} pp`;
    return '0.00 pp';
  }
  const p = d.deltaPct;
  if (!isNum(p)) return d.verdict === 'worse' ? '—（基线为 0）' : '—';
  if (p > 0) return `+${p.toFixed(2)}%`;
  if (p < 0) return `−${Math.abs(p).toFixed(2)}%`;
  return '0.00%';
}

/** 逐指标判定 → 文案 + 类（.perf-judge.is-ok/.is-bad/.is-warn，圆点装饰；文字仍 --text-1） */
export function metricJudge(verdict: string): { text: string; cls: string } {
  switch (verdict) {
    case 'better': return { text: '改善', cls: 'is-ok' };
    case 'worse': return { text: '恶化', cls: 'is-bad' };
    case 'flat': return { text: '持平', cls: 'is-warn' };
    default: return { text: '—', cls: '' };
  }
}

export interface StatusMeta { word: string; tone: 'is-ok' | 'is-bad' | 'is-warn' | 'is-muted' }

export function statusMeta(status: string | null | undefined): StatusMeta {
  switch (String(status || '')) {
    case 'success': return { word: '成功', tone: 'is-ok' };
    case 'failed': return { word: '失败', tone: 'is-bad' };
    case 'aborted': return { word: '已中止', tone: 'is-warn' };
    case 'interrupted': return { word: '已中断', tone: 'is-warn' };
    case 'invalid': return { word: '无效', tone: 'is-bad' };
    case 'running': return { word: '运行中', tone: 'is-muted' };
    default: return { word: '未知', tone: 'is-muted' };
  }
}

/** 运行记录行的「结论」列：compare === null → —；no-baseline → 首次；其余用 verdictLabel */
export function recordVerdict(rec: { status?: string; compare?: CompareSnapshot | null }): { text: string; cls: string; title: string } {
  if (rec.status === 'running') return { text: '运行中', cls: 'is-warn', title: '运行进行中，尚无对比结论' };
  const snap = rec.compare;
  if (!snap) return { text: '—', cls: '', title: '无对比快照' };
  const code = String(snap.verdict || '');
  const title = String(snap.verdictReason || snap.verdictLabel || '');
  if (code === 'no-baseline') return { text: '首次', cls: 'is-warn', title };
  const meta = VERDICT_META[code];
  if (code === 'improved') return { text: snap.verdictLabel || '提升', cls: 'is-ok', title };
  if (code === 'degraded') return { text: snap.verdictLabel || '下降', cls: 'is-bad', title };
  if (code === 'flat' || code === 'mixed') return { text: snap.verdictLabel || meta?.word || code, cls: 'is-warn', title };
  return { text: snap.verdictLabel || meta?.word || code || '—', cls: '', title };
}

/** done.stats → 与 record.metrics 同形的指标对象（record 未取到时的降级数据源） */
export function statsToMetrics(stats: JmeterDone['stats']): RunRecord['metrics'] {
  if (!stats) return null;
  return {
    samples: stats.samples,
    errors: stats.errors,
    errorPct: stats.errorPct,
    avg: stats.avg,
    min: stats.min,
    max: stats.max,
    p90: isNum(stats.p90) ? stats.p90 : null,
    p95: isNum(stats.p95) ? stats.p95 : null,
    p99: isNum(stats.p99) ? stats.p99 : null,
    tps: stats.tps,
  };
}

/** 运行中目录 → outRoot（去掉 <scriptKey>/<seq> 两段）；无法匹配时原样返回 */
export function outRootOfRunDir(dir: string): string {
  return String(dir || '').replace(/[\\/]+$/, '').replace(/[\\/][^\\/]+[\\/][^\\/]+$/, '');
}

export function formatClock(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

export function formatDateTime(iso: string): { text: string; title: string } {
  if (!iso) return { text: '—', title: '' };
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { text: iso, title: iso };
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    text: `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
    title: iso,
  };
}

export function formatDuration(ms: number | null | undefined): string {
  if (!isNum(ms) || ms < 0) return '';
  if (ms >= 60000) return `${(ms / 60000).toFixed(1)} min`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms)} ms`;
}

export function pad3(n: number | null | undefined): string {
  const v = Number(n);
  return String(Number.isFinite(v) ? v : 0).padStart(3, '0');
}

export function shortenPath(p: string, max = 64): string {
  const s = String(p || '');
  if (s.length <= max) return s;
  return `…${s.slice(s.length - (max - 1))}`;
}

export function baseName(p: string): string {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

export function msText(v: number | null | undefined): string {
  if (!isNum(v)) return '—';
  return `${Math.round(v)} ms`;
}

/** 非负整数 → 千分位字符串（「已省略 1,234 行」/ 解析行数用；非数值按 0） */
export function formatInt(v: number | null | undefined): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '0';
  return withThousands(Math.max(0, Math.round(n)));
}

/** UTF-8 字节数 → 可读文本（B / KB / MB / GB，1 位小数；0 / 非数值 → 0 B） */
export function formatBytes(v: number | null | undefined): string {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  const kb = n / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}
