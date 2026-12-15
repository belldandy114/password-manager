import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../store/useStore';
import { computeFilterCounts } from '../utils/filterEntries';

/**
 * 网址管理筛选浮层（2026-12-15 U2）。
 *
 * 取代工具栏里原来那个平铺的 `<select> 全部环境`：
 *   · 浮层绝对定位盖在列表上方，不推动列表高度；点空白 / Esc 收起；
 *   · 环境、标签两个维度内多选取「或」，维度之间「且」，关键词与已选维度「且」；
 *   · 触发器显示生效维度数，有筛选时高亮；
 *   · 每个选项（含「全部」）都显示计数胶囊，计数与真实筛选共用 utils/filterEntries 的谓词；
 *     计数口径 = 关键词 + 除本维之外其它已选维度（0 也显示）。
 */
export const ENV_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'production', label: '正式' },
  { value: 'testing', label: '测试' },
  { value: 'development', label: '开发' },
  { value: 'staging', label: '预发布' },
];

function effectiveSet(set: Set<string> | undefined, legacy: string): Set<string> {
  if (set && set.size > 0) return set;
  return legacy && legacy !== 'all' ? new Set([legacy]) : new Set<string>();
}

export function EntryFilterPopover() {
  const store = useStore();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const envSet = useMemo(
    () => effectiveSet(store.filterEnvs, store.filterEnv),
    [store.filterEnvs, store.filterEnv],
  );
  const tagSet = useMemo(
    () => effectiveSet(store.filterTags, store.filterTag),
    [store.filterTags, store.filterTag],
  );
  const activeDims = (envSet.size > 0 ? 1 : 0) + (tagSet.size > 0 ? 1 : 0);
  const activeCount = envSet.size + tagSet.size;

  const counts = useMemo(() => computeFilterCounts(
    store.entries,
    {
      searchQuery: store.searchQuery,
      searchField: store.searchField,
      envs: envSet,
      tags: tagSet,
    },
    ENV_OPTIONS.map(o => o.value),
    store.tags,
  ), [store.entries, store.searchQuery, store.searchField, envSet, tagSet, store.tags]);

  // 点空白收起；Esc 收起并把焦点还给触发器
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const toggleEnv = (value: string) => {
    const next = new Set(envSet);
    if (next.has(value)) next.delete(value); else next.add(value);
    store.setFilterEnvs(next);
  };
  const toggleTag = (tag: string) => {
    const next = new Set(tagSet);
    if (next.has(tag)) next.delete(tag); else next.add(tag);
    store.setFilterTags(next);
  };
  const clearDims = () => {
    store.setFilterEnvs(new Set());
    store.setFilterTags(new Set());
    store.setFilterTag('all');
    store.setFilterEnv('all');
  };

  const ariaLabel = activeDims > 0
    ? `筛选：已启用 ${activeDims} 个维度，${activeCount} 项条件`
    : '筛选：未启用';

  return (
    <div className="filter-popover-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`filter-trigger${activeDims > 0 ? ' is-active' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="entry-filter-panel"
        aria-label={ariaLabel}
        title={ariaLabel}
        onClick={() => setOpen(v => !v)}
      >
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
        </svg>
        <span>筛选</span>
        {activeDims > 0 && <span className="filter-trigger-badge">{activeDims}</span>}
      </button>

      {open && (
        <div
          id="entry-filter-panel"
          className="filter-panel"
          role="dialog"
          aria-label="筛选条件"
        >
          <div className="filter-group">
            <div className="filter-group-head">
              <span className="filter-group-title">环境</span>
              <span className="filter-group-hint">同维多选取「或」</span>
            </div>
            <div className="filter-options" role="group" aria-label="按环境筛选">
              <button
                type="button"
                className={`filter-option${envSet.size === 0 ? ' is-on' : ''}`}
                aria-pressed={envSet.size === 0}
                onClick={() => store.setFilterEnvs(new Set())}
              >
                <span className="filter-option-check" aria-hidden="true">{envSet.size === 0 ? '✓' : ''}</span>
                <span className="filter-option-label">全部环境</span>
                <span className="filter-option-count">{counts.envAll}</span>
              </button>
              {ENV_OPTIONS.map(opt => {
                const on = envSet.has(opt.value);
                return (
                  <button
                    key={opt.value}
                    type="button"
                    className={`filter-option${on ? ' is-on' : ''}`}
                    role="checkbox"
                    aria-checked={on}
                    onClick={() => toggleEnv(opt.value)}
                  >
                    <span className="filter-option-check" aria-hidden="true">{on ? '✓' : ''}</span>
                    <span className="filter-option-label">{opt.label}</span>
                    <span className="filter-option-count">{counts.envs[opt.value] ?? 0}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="filter-group">
            <div className="filter-group-head">
              <span className="filter-group-title">标签</span>
              <span className="filter-group-hint">同维多选取「或」</span>
            </div>
            <div className="filter-options" role="group" aria-label="按标签筛选">
              <button
                type="button"
                className={`filter-option${tagSet.size === 0 ? ' is-on' : ''}`}
                aria-pressed={tagSet.size === 0}
                onClick={() => store.setFilterTags(new Set())}
              >
                <span className="filter-option-check" aria-hidden="true">{tagSet.size === 0 ? '✓' : ''}</span>
                <span className="filter-option-label">全部标签</span>
                <span className="filter-option-count">{counts.tagAll}</span>
              </button>
              {store.tags.length === 0 ? (
                <div className="filter-empty">暂无标签</div>
              ) : store.tags.map(tag => {
                const on = tagSet.has(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    className={`filter-option${on ? ' is-on' : ''}`}
                    role="checkbox"
                    aria-checked={on}
                    onClick={() => toggleTag(tag)}
                  >
                    <span className="filter-option-check" aria-hidden="true">{on ? '✓' : ''}</span>
                    <span className="filter-option-label" title={tag}>{tag}</span>
                    <span className="filter-option-count">{counts.tags[tag] ?? 0}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="filter-panel-foot">
            <span className="filter-summary">{activeCount > 0 ? `已选 ${activeCount} 项` : '未选择筛选条件'}</span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={clearDims}
              disabled={activeCount === 0}
            >
              清空筛选
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default EntryFilterPopover;
