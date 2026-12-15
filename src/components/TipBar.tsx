import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { dismissTip, getTips, subscribeTips } from '../tip';
import type { TipType } from '../tip';

/**
 * 全局提示条宿主（App 根部只挂一次）。
 *
 * 数据来自 src/tip.ts 的模块级 store；任何页面调 `useToast().addToast` / `showTip` 都往栈里塞，
 * 这里用 useSyncExternalStore 订阅并渲染。
 *
 * 位置：右下角固定，不挡顶部工具栏；容器 pointer-events:none，只有卡片接事件。
 * 层级：var(--z-toast)（tokens.css 的全局 toast 层，见 tokens 层级表）。
 * 进度条：按 Tip.createdAt + durationMs 每 100ms 重算宽度，走 CSS transition 补平滑。
 */
const TYPE_ICON: Record<TipType, string> = {
  success: '✓',
  error: '✗',
  info: 'i',
  warning: '!',
};

function progressOf(createdAt: number, durationMs: number, now: number): number {
  if (!(durationMs > 0)) return 100;
  const elapsed = now - createdAt;
  return Math.max(0, Math.min(100, 100 * (1 - elapsed / durationMs)));
}

export function TipBar() {
  const list = useSyncExternalStore(subscribeTips, getTips, getTips);
  const [now, setNow] = useState(() => Date.now());

  const ticking = list.some(t => t.durationMs > 0);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, [ticking]);

  if (list.length === 0) return null;

  return (
    <div className="tip-stack" role="status" aria-live="polite" aria-atomic="false">
      {list.map(t => (
        <div key={t.id} className={`tip-card tip-card--${t.type}`}>
          <span className="tip-icon" aria-hidden="true">{TYPE_ICON[t.type]}</span>
          <div className="tip-body">
            <div className="tip-text">{t.message}</div>
          </div>
          <button
            type="button"
            className="tip-close"
            aria-label="关闭提示"
            onClick={() => dismissTip(t.id)}
          >
            ×
          </button>
          <div
            className="tip-progress"
            aria-hidden="true"
            style={{ width: `${progressOf(t.createdAt, t.durationMs, now)}%` }}
          />
        </div>
      ))}
    </div>
  );
}

export default TipBar;
