import React from 'react';
import { Icons } from './ui';

/**
 * 表单里的可折叠区块（网址新增/编辑弹窗用）。
 * 标题栏本身是按钮，右侧动作按钮独立于折叠按钮，避免嵌套 button。
 */
export function FormFold({
  title, meta, open, onToggle, action, children,
}: {
  title: string;
  meta?: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className={`form-group form-fold${open ? ' is-open' : ''}`}>
      <div className="form-fold-head">
        <button
          type="button"
          className="form-fold-toggle"
          aria-expanded={open}
          onClick={onToggle}
        >
          <span className="form-fold-chev" aria-hidden="true"><Icons.chevron size={13} /></span>
          <span className="form-fold-title">{title}</span>
          {meta !== undefined && meta !== null && <span className="form-fold-meta">{meta}</span>}
        </button>
        {action && <div className="form-fold-action">{action}</div>}
      </div>
      {open && <div className="form-fold-body">{children}</div>}
    </div>
  );
}
