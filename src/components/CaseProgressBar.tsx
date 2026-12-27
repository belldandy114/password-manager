import React from 'react';
import type { CaseProgress } from '../types';

/**
 * 用例执行进度条：通过（绿）/ 不通过（红）/ 受阻（琥珀）/ 未执行（中性）。
 * 只负责画条；具体数字由调用方决定显示成短文本还是徽章。
 */
export function CaseProgressBar({ progress }: { progress: CaseProgress }) {
  const total = Math.max(0, progress.total || 0);
  const pct = (n: number) => (total > 0 ? `${(Math.max(0, n) / total) * 100}%` : '0%');
  const label = `共${total}条：通过${progress.passed}，不通过${progress.failed}，受阻${progress.blocked}，未执行${progress.untested}`;
  return (
    <span className="cases-prog-bar" role="img" aria-label={label} title={label}>
      {progress.passed > 0 && <i className="is-passed" style={{ width: pct(progress.passed) }} />}
      {progress.failed > 0 && <i className="is-failed" style={{ width: pct(progress.failed) }} />}
      {progress.blocked > 0 && <i className="is-blocked" style={{ width: pct(progress.blocked) }} />}
      {progress.untested > 0 && <i className="is-untested" style={{ width: pct(progress.untested) }} />}
    </span>
  );
}

/** 通过/不通过/受阻/未执行的文字摘要，列表行与执行弹窗共用 */
export function progressText(progress: CaseProgress): string {
  return `通过 ${progress.passed} · 不通过 ${progress.failed} · 受阻 ${progress.blocked} · 未执行 ${progress.untested}`;
}
