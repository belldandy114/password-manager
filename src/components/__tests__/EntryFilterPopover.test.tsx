// @vitest-environment jsdom
// U2 回归：筛选浮层（触发器 aria / 展开收起 / 同维多选 OR / 计数胶囊 / 清空）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, cleanup, within } from '@testing-library/react';
import { EntryFilterPopover } from '../EntryFilterPopover';
import { useStore } from '../../store/useStore';
import type { PasswordEntry } from '../../types';

const mk = (id: string, envType: string, tags: string[]): PasswordEntry => ({
  id, name: id, envType, tags, url: '', username: '', password: '', notes: '',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
});

const ENTRIES = [
  mk('a', 'production', ['电商']),
  mk('b', 'production', ['支付']),
  mk('c', 'testing', ['电商']),
];

beforeEach(() => {
  useStore.setState({
    entries: ENTRIES,
    tags: ['电商', '支付'],
    searchQuery: '',
    searchField: 'all',
    filterEnv: 'all',
    filterTag: 'all',
    filterEnvs: new Set<string>(),
    filterTags: new Set<string>(),
  });
});
afterEach(() => cleanup());

describe('EntryFilterPopover', () => {
  it('trigger 带 aria-haspopup/expanded/controls，点开显示面板，点空白与 Esc 收起', () => {
    const { container } = render(<EntryFilterPopover />);
    const trigger = container.querySelector('.filter-trigger') as HTMLButtonElement;
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-controls')).toBe('entry-filter-panel');

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const panel = container.querySelector('#entry-filter-panel') as HTMLElement;
    expect(panel).toBeTruthy();
    expect(panel.getAttribute('role')).toBe('dialog');

    fireEvent.mouseDown(document.body);
    expect(container.querySelector('#entry-filter-panel')).toBeNull();

    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(container.querySelector('#entry-filter-panel')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('同维多选取 OR，维度之间 AND；计数胶囊按「关键词 + 除本维」口径显示（含 0）', () => {
    const { container } = render(<EntryFilterPopover />);
    fireEvent.click(container.querySelector('.filter-trigger') as HTMLButtonElement);
    const panel = container.querySelector('#entry-filter-panel') as HTMLElement;

    const envGroup = within(panel).getByRole('group', { name: '按环境筛选' });
    const opt = (group: HTMLElement, label: string) =>
      [...group.querySelectorAll('.filter-option')].find(b => b.textContent?.includes(label)) as HTMLButtonElement;

    // 初始计数：全部环境 3；正式 2 / 测试 1 / 开发 0（生产）
    expect(opt(envGroup, '全部环境').textContent).toContain('3');
    expect(opt(envGroup, '正式').textContent).toContain('2');
    expect(opt(envGroup, '测试').textContent).toContain('1');
    expect(opt(envGroup, '预发布').textContent).toContain('0');

    // 环境选两个（同维 OR）→ 命中 3 条：a,b,c
    fireEvent.click(opt(envGroup, '正式'));
    fireEvent.click(opt(envGroup, '测试'));
    expect(useStore.getState().filterEnvs.has('production')).toBe(true);
    expect(useStore.getState().filterEnvs.has('testing')).toBe(true);
    expect(useStore.getState().getFilteredEntries().map(e => e.id).sort()).toEqual(['a', 'b', 'c']);

    // 标签维度选「支付」→ 维度间 AND：只剩 b
    const tagGroup = within(panel).getByRole('group', { name: '按标签筛选' });
    fireEvent.click(opt(tagGroup, '支付'));
    expect(useStore.getState().getFilteredEntries().map(e => e.id)).toEqual(['b']);
    // 触发器高亮并显示生效维度数 2
    const trigger = container.querySelector('.filter-trigger') as HTMLButtonElement;
    expect(trigger.className).toContain('is-active');
    expect(trigger.querySelector('.filter-trigger-badge')?.textContent).toBe('2');

    // 标签计数口径：已选环境 production+testing 下，电商 2 / 支付 1；未选标签不压低计数
    expect(opt(tagGroup, '电商').textContent).toContain('2');
    expect(opt(tagGroup, '支付').textContent).toContain('1');
    // 环境计数口径：受已选标签「支付」约束，但不受已选环境影响 → 正式 1 / 测试 0 / 开发 0
    expect(opt(envGroup, '全部环境').textContent).toContain('1');
    expect(opt(envGroup, '正式').textContent).toContain('1');
    expect(opt(envGroup, '测试').textContent).toContain('0');

    // 清空筛选
    fireEvent.click(within(panel).getByRole('button', { name: '清空筛选' }));
    expect(useStore.getState().filterEnvs.size).toBe(0);
    expect(useStore.getState().filterTags.size).toBe(0);
    expect(useStore.getState().getFilteredEntries()).toHaveLength(3);
  });
});
