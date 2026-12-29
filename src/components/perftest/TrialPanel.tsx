/**
 * 试跑结果面板（M4-E，docs/方案-压力测试运行页-UI-v2.md §2.10）。
 *
 * 试跑（jmeter:run trial:true）强制 1 线程 × 1 循环、log 模式、不保存制品、不占序号、不写运行记录；
 * `jmeter:done` 带 trial:true / firstFailure。这里只展示本次试跑结果横幅：
 *   - ok && errors===0 → is-ok「试跑通过」；
 *   - ok && errors>0 → is-bad「试跑失败」+「N 个样本失败」+ 首个失败（label · 错误码 code）；
 *   - status==='interrupted' → is-muted「试跑已停止」；
 *   - 其它失败 → is-bad「试跑无法通过」+ 退出码 / 错误文案。
 * 不提供设为基线 / 导出 / 产物（试跑没有 run 记录）。
 */
import type { JmeterDone } from '../../types';

export function TrialPanel({ done }: { done: JmeterDone }) {
  const status = done.status || (done.ok ? 'success' : 'failed');
  const stats = done.stats || null;
  const errors = stats && typeof stats.errors === 'number' && Number.isFinite(stats.errors) ? stats.errors : 0;
  const samples = stats && typeof stats.samples === 'number' && Number.isFinite(stats.samples) ? stats.samples : 0;
  const ff = done.firstFailure && typeof done.firstFailure === 'object' ? done.firstFailure : null;

  let tone: 'is-ok' | 'is-bad' | 'is-muted' = 'is-muted';
  let glyph = '•';
  let word = '试跑已停止';
  let reason = '已停止，未产生制品与记录';
  if (status === 'interrupted') {
    tone = 'is-muted'; glyph = '•'; word = '试跑已停止'; reason = '已停止，未产生制品与记录';
  } else if (done.ok === true && errors === 0) {
    tone = 'is-ok'; glyph = '✓'; word = '试跑通过';
    reason = `1 线程 × 1 循环 · ${samples} 个样本 · 断言全部通过 · 不保存制品 · 不占序号`;
  } else if (done.ok === true && errors > 0) {
    tone = 'is-bad'; glyph = '!'; word = '试跑失败';
    reason = `${errors} 个样本失败${ff ? ` · 首个失败：${ff.label || '—'} · 错误码 ${ff.code || '—'}` : ''}`;
  } else {
    tone = 'is-bad'; glyph = '!'; word = '试跑无法通过';
    reason = done.code != null
      ? `退出码 ${done.code}${errors > 0 ? ` · ${errors} 个样本失败` : ''}${ff ? ` · 首个失败：${ff.label || '—'} · 错误码 ${ff.code || '—'}` : ''}`
      : '未解析到可用指标';
  }

  return (
    <section className="pnl perf-result" data-el="perf-trial-result">
      <header className="pnl-head">
        <div className="pnl-title">试跑结果</div>
        <span className="pnl-meta">试跑 1×1 · 不写入运行记录</span>
      </header>
      <div className="pnl-body">
        <div className={`perf-verdict ${tone}`} role="status" aria-live="polite" aria-atomic="true">
          <span className="perf-verdict-glyph" aria-hidden="true">{glyph}</span>
          <div className="perf-verdict-main">
            <strong className="perf-verdict-word">{word}</strong>
            <p className="perf-verdict-reason">{reason}</p>
          </div>
        </div>
        <p className="perf-note">试跑强制 1 线程 × 1 循环，不保存制品、不占序号、不写入运行记录</p>
      </div>
    </section>
  );
}
