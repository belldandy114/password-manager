// @vitest-environment jsdom
/**
 * Task #4 / ②：元素表搜索 / kind 过滤 / 跨页重复定位器提示。
 *
 * 不改 PomElementRow / PomPage 数据结构；过滤只改显示，回调仍拿原始下标。
 */
import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import { ElementTable } from '../../components/codegen/ElementTable';
import type { PomElementRow, PomPage } from '../../components/codegen/pomModel';

const row = (id: string, name: string, locator: string, kind: PomElementRow['kind'] = 'css'): PomElementRow => ({
  id, name, locator, kind,
});

const pages: PomPage[] = [
  {
    id: 'p1', name: '登录页', baseUrl: 'https://e.com/login', updatedAt: '',
    elements: [row('e1', '用户名', '#user'), row('e2', '登录按钮', 'button', 'role')],
  },
  {
    id: 'p2', name: '列表页', baseUrl: 'https://e.com/list', updatedAt: '',
    elements: [row('e3', '查询', '#user')],
  },
];

describe('ElementTable 检索 / 过滤 / 重复提示', () => {
  it('搜索框按名称 / 定位器过滤，patch 仍拿原始下标', () => {
    const onPatch = vi.fn();
    const { container } = render(
      <ElementTable elements={pages[0].elements} onPatch={onPatch} onRemove={vi.fn()} />,
    );
    const input = container.querySelector('[data-el="element-search"]') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '用户名' } });
    const rows = container.querySelectorAll('table.tbl tbody tr');
    expect(rows).toHaveLength(1);
    expect(container.querySelector('[data-el="element-visible-count"]')!.textContent).toContain('1 / 2');

    fireEvent.change(rows[0].querySelector('input') as HTMLInputElement, { target: { value: '账号' } });
    expect(onPatch).toHaveBeenCalledWith(0, { name: '账号' });
  });

  it('kind 过滤复用归一函数：CSS 与 css 视为同一类', () => {
    const elements = [row('a', 'A', '#a', 'CSS' as PomElementRow['kind']), row('b', 'B', '//b', 'xpath')];
    const { container } = render(
      <ElementTable elements={elements} onPatch={vi.fn()} onRemove={vi.fn()} />,
    );
    const select = container.querySelector('[data-el="element-kind-filter"]') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'css' } });
    expect(container.querySelectorAll('table.tbl tbody tr')).toHaveLength(1);
    expect(container.querySelector('[data-el="element-visible-count"]')!.textContent).toContain('1 / 2');
  });

  it('跨页重复定位器标出所在页与行号（不改数据结构）', () => {
    const { container } = render(
      <ElementTable
        elements={pages[0].elements}
        onPatch={vi.fn()}
        onRemove={vi.fn()}
        allPages={pages}
        currentPageId="p1"
        currentPageName="登录页"
      />,
    );
    const hint = container.querySelector('[data-el="element-dup-hint"]') as HTMLElement;
    expect(hint).toBeTruthy();
    expect(hint.textContent).toContain('列表页 第 1 行');
    expect(hint.getAttribute('title')).toContain('列表页 第 1 行');
    expect(container.querySelectorAll('tr[data-dup-locator="1"]')).toHaveLength(1);
  });
});
