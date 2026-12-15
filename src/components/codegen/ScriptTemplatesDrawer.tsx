/**
 * 脚本模板入口（轻量抽屉，参考 test-tool `ScriptTemplatesDrawer`）。
 *
 * 上游是 antd Drawer + Groovy/JMX 片段；本项目只出 Java、不引新依赖，所以用既有 `Modal`
 * 做壳，模板数据来自纯模块 `utils/codegen/scriptTemplates`。交互：选目标（分组下拉）→ 选
 * 模板 → 看骨架预览 / 复制 → 点「填入配置并打开」把 defaults 灌进对应页签的输入框。
 * 不自动写盘、不改生成契约、不加 IPC。
 */
import React, { useMemo, useState } from 'react';
import { Modal } from '../Modal';
import { Icons, CodeBlock } from '../ui';
import { copyPlain } from '../../utils/clipboard';
import { langFromPath } from '../../utils/codeHighlight';
import { JAVA_TARGETS, groupTargets, type CodeTargetKey } from '../../utils/codegen/targets';
import {
  TEMPLATES,
  TEMPLATE_CATEGORIES,
  categoryLabelOf,
  filterTemplates,
  type ScriptTemplate,
} from '../../utils/codegen/scriptTemplates';

export interface ScriptTemplatesDrawerProps {
  open: boolean;
  onClose: () => void;
  /** 点「填入配置并打开」时回传模板；由 CodeTools 决定切到哪个页签 */
  onApply: (template: ScriptTemplate) => void;
  initialTarget?: CodeTargetKey;
}

export function ScriptTemplatesDrawer({
  open,
  onClose,
  onApply,
  initialTarget = 'java-restassured',
}: ScriptTemplatesDrawerProps) {
  const [target, setTarget] = useState<CodeTargetKey>(initialTarget);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string>('');

  const groups = useMemo(() => groupTargets(JAVA_TARGETS), []);
  const list = useMemo(() => filterTemplates(TEMPLATES, { targetKey: target, query }), [target, query]);
  const selected = list.find((t) => t.id === selectedId) || list[0] || null;

  const apply = () => {
    if (!selected) return;
    onApply(selected);
    onClose();
  };

  const footer = (
    <div className="tool-inline" style={{ justifyContent: 'flex-end' }}>
      <button className="btn btn-ghost btn-sm" onClick={onClose}>关闭</button>
      <button
        className="btn btn-primary btn-sm"
        onClick={apply}
        disabled={!selected}
        data-el="tpl-apply"
      >
        <Icons.check size={13} /> 填入配置并打开
      </button>
    </div>
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="脚本模板（Java 骨架）"
      size="lg"
      footer={footer}
      ariaLabel="脚本模板"
    >
      <div className="dev-banner is-info">
        <Icons.note size={14} />
        <div className="text-sm">
          选一个目标与模板，复制骨架或点「填入配置」把默认值灌进对应页签。模板只是起点，真正生成仍走既有生成器。
        </div>
      </div>

      <div className="grid2 mt-8" style={{ gridTemplateColumns: 'minmax(220px, 0.8fr) minmax(0, 1.2fr)' }}>
        {/* 左：目标分组 + 模板列表 */}
        <div>
          <div className="field">
            <span className="field-label">生成目标（按用途分组）</span>
            <select
              value={target}
              onChange={(e) => {
                setTarget(e.target.value as CodeTargetKey);
                setSelectedId('');
              }}
              data-el="tpl-target"
              style={{ width: '100%' }}
            >
              {groups.map((g) => (
                <optgroup key={g.label} label={g.label}>
                  {g.options.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>

          <div className="field">
            <span className="field-label">搜索模板</span>
            <div className="search">
              <span className="search-ico"><Icons.search size={14} /></span>
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="标题 / 描述 / 分类"
                aria-label="搜索模板"
                data-el="tpl-search"
              />
            </div>
          </div>

          <div style={{ display: 'grid', gap: 6 }} data-el="tpl-list">
            {list.length === 0 && <div className="text-sm text-muted">没有匹配的模板</div>}
            {list.map((t) => {
              const active = selected?.id === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  aria-pressed={active}
                  data-el="tpl-item"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setSelectedId(t.id)}
                  style={{
                    width: '100%',
                    textAlign: 'left',
                    whiteSpace: 'normal',
                    background: active ? 'var(--accent-soft)' : undefined,
                  }}
                >
                  <div style={{ fontWeight: 600 }}>{t.title}</div>
                  <div className="text-sm text-muted">{t.desc}</div>
                  <span className="dev-tag is-unknown">{categoryLabelOf(t.category)}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* 右：骨架预览 */}
        <div>
          {selected ? (
            <>
              <div className="tool-inline" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
                <span className="field-label" style={{ margin: 0 }}>{selected.title} · 骨架预览</span>
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => void copyPlain(selected.code)}
                  data-el="tpl-copy"
                >
                  <Icons.copy size={13} /> 复制骨架
                </button>
              </div>
              <CodeBlock code={selected.code} lang={langFromPath('Template.java')} collapseAt={80} />
              <div className="text-sm text-muted mt-8">
                {TEMPLATE_CATEGORIES.length} 类模板 · 填入后仍可继续编辑配置再生成
              </div>
            </>
          ) : (
            <div className="text-sm text-muted">请从左侧选一个模板</div>
          )}
        </div>
      </div>
    </Modal>
  );
}

export default ScriptTemplatesDrawer;
