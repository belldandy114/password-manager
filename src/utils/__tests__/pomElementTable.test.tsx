// @vitest-environment jsdom
/**
 * Task #4 / ②：元素表搜索 / kind 过滤 / 跨页重复定位器提示。
 *
 * 不改 PomElementRow / PomPage 数据结构；过滤只改显示，回调仍拿原始下标。
 */
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { render, fireEvent } from '@testing-library/react';
import { ElementTable, shortSourceLabel } from '../../components/codegen/ElementTable';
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

/* ================================================================
   1.41.2（F2 / 台账 14 = K-05）：dupKey 按 kind 归一 locator
   ================================================================ */

describe('1.41.2 K-05：dupKey 归一 testid（值写法与选择器写法判为同一把定位器）', () => {
  const pagesK5: PomPage[] = [
    {
      id: 'p1', name: '当前页', baseUrl: 'https://e.com/a', updatedAt: '',
      elements: [row('e1', '验证码', 'captcha', 'testid')],
    },
    {
      id: 'p2', name: '另一页', baseUrl: 'https://e.com/b', updatedAt: '',
      elements: [row('e2', '验证码2', '[data-testid="captcha"]', 'testid')],
    },
  ];

  it('captcha 与 [data-testid="captcha"] 判为重复（生成物同一个方法体）', () => {
    const { container } = render(
      <ElementTable
        elements={pagesK5[0].elements}
        onPatch={vi.fn()}
        onRemove={vi.fn()}
        allPages={pagesK5}
        currentPageId="p1"
        currentPageName="当前页"
      />,
    );
    const hint = container.querySelector('[data-el="element-dup-hint"]') as HTMLElement;
    expect(hint).toBeTruthy();
    expect(hint.textContent).toContain('另一页 第 1 行');
  });

  it('非 testid 的 kind 不归一 locator（css 的 #a 与 text 的 #a 仍是两条不同定位器）', () => {
    const mixed: PomPage[] = [
      {
        id: 'p1', name: '当前页', baseUrl: 'https://e.com/a', updatedAt: '',
        elements: [row('e1', '甲', '#a', 'css')],
      },
      {
        id: 'p2', name: '另一页', baseUrl: 'https://e.com/b', updatedAt: '',
        elements: [row('e2', '乙', '#a', 'text')],
      },
    ];
    const { container } = render(
      <ElementTable
        elements={mixed[0].elements}
        onPatch={vi.fn()}
        onRemove={vi.fn()}
        allPages={mixed}
        currentPageId="p1"
        currentPageName="当前页"
      />,
    );
    expect(container.querySelector('[data-el="element-dup-hint"]')).toBeNull();
  });

  it('testid 的两种写法都归一后相同的值 → 只有一条告警（不重复报两次）', () => {
    const same: PomPage[] = [
      {
        id: 'p1', name: '当前页', baseUrl: 'https://e.com/a', updatedAt: '',
        elements: [row('e1', '甲', 'captcha', 'testid'), row('e2', '乙', '[data-testid=captcha]', 'testid')],
      },
    ];
    const { container } = render(
      <ElementTable
        elements={same[0].elements}
        onPatch={vi.fn()}
        onRemove={vi.fn()}
        allPages={same}
        currentPageId="p1"
        currentPageName="当前页"
      />,
    );
    expect(container.querySelectorAll('tr[data-dup-locator="1"]')).toHaveLength(2);
  });
});

/* ================================================================
   1.41.2（F2 / 台账 12 的 UI 半边）：方法名行内入口
   ================================================================ */

describe('1.41.2 A-03：行内「方法名」按钮 + 单字段弹层（不加列）', () => {
  it('每行有方法名按钮，且列数仍是 7（不加列）', () => {
    const { container } = render(
      <ElementTable elements={pages[0].elements} onPatch={vi.fn()} onRemove={vi.fn()} />,
    );
    const ths = container.querySelectorAll('table.tbl thead th');
    expect(ths).toHaveLength(7);
    // 列宽合计仍 996
    const sum = [...ths].reduce((acc, th) => acc + (Number((th as HTMLElement).style.width.replace('px', '')) || 0), 0);
    expect(sum).toBe(996);
    expect(container.querySelectorAll('[data-el="element-methodname-btn"]').length).toBe(2);
  });

  it('点击按钮打开弹层，提交后 onPatch 拿到 methodName（不改其它字段）', () => {
    const onPatch = vi.fn();
    const { container } = render(
      <ElementTable elements={pages[0].elements} onPatch={onPatch} onRemove={vi.fn()} />,
    );
    const btn = container.querySelector('[data-el="element-methodname-btn"]') as HTMLElement;
    fireEvent.click(btn);
    const input = document.querySelector('[data-el="element-methodname-input"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    fireEvent.change(input, { target: { value: 'userName' } });
    const ok = document.querySelector('[data-el="element-methodname-ok"]') as HTMLElement;
    fireEvent.click(ok);
    expect(onPatch).toHaveBeenCalledWith(0, { methodName: 'userName' });
  });

  it('弹层挂在 .split 之外（portal 到 body），不被面板 overflow 裁掉', () => {
    const { container } = render(
      <div className="split">
        <ElementTable elements={pages[0].elements} onPatch={vi.fn()} onRemove={vi.fn()} />
      </div>,
    );
    const btn = container.querySelector('[data-el="element-methodname-btn"]') as HTMLElement;
    fireEvent.click(btn);
    const input = document.querySelector('[data-el="element-methodname-input"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    // 弹层不在 .split 子树里
    const split = container.querySelector('.split') as HTMLElement;
    expect(split.contains(input)).toBe(false);
  });

  it('已有 methodName 时按钮显示「已命名」标记（能看出这条被显式命名过）', () => {
    const named: PomElementRow[] = [
      { id: 'n1', name: '账号', locator: '#a', kind: 'css', methodName: 'userName' },
    ];
    const { container } = render(
      <ElementTable elements={named} onPatch={vi.fn()} onRemove={vi.fn()} />,
    );
    const btn = container.querySelector('[data-el="element-methodname-btn"]') as HTMLElement;
    expect(btn.getAttribute('data-named')).toBe('1');
    expect(btn.getAttribute('title')).toContain('userName');
  });
});

/* ================================================================
   1.41.2（F2 / 台账 13 = K-11）：「来源」列派生文案截断成短标签
   ================================================================ */

describe('1.41.2 K-11：来源列短标签 + title 全文', () => {
  it('派生文案过长时截断（不让 96px 的列折行破行高），title 保留全文', () => {
    const long = '登录流程回归用例 第 12 步';
    const meta = () => ({ source: long, sourceTitle: long, lastCheck: '未校验' });
    const els: PomElementRow[] = [{ id: 'x1', name: '甲', locator: '#a', kind: 'css' }];
    const { container } = render(
      <ElementTable elements={els} onPatch={vi.fn()} onRemove={vi.fn()} metaOf={meta} />,
    );
    const cell = container.querySelector('td[data-col="source"]') as HTMLElement;
    expect(cell).toBeTruthy();
    // 可见文本被截断成短标签
    expect(cell.textContent!.length).toBeLessThanOrEqual(12);
    expect(cell.textContent).toContain('…');
    // 全文仍在 title 里（关键信息不靠 hover 才能读全，但完整清单可 hover）
    expect(cell.getAttribute('title')).toContain('登录流程回归用例 第 12 步');
  });

  it('短文案不截断（「粘贴导入」四条字原样显示）', () => {
    const els: PomElementRow[] = [
      { id: 'x1', name: '甲', locator: '#a', kind: 'css', source: 'paste' },
    ];
    const { container } = render(
      <ElementTable elements={els} onPatch={vi.fn()} onRemove={vi.fn()} />,
    );
    const cell = container.querySelector('td[data-col="source"]') as HTMLElement;
    expect(cell.textContent).toBe('粘贴导入');
    expect(cell.textContent).not.toContain('…');
  });

  it('空白/缺失时显示 —', () => {
    const els: PomElementRow[] = [{ id: 'x1', name: '甲', locator: '#a', kind: 'css' }];
    const { container } = render(
      <ElementTable elements={els} onPatch={vi.fn()} onRemove={vi.fn()} />,
    );
    const cell = container.querySelector('td[data-col="source"]') as HTMLElement;
    expect(cell.textContent).toBe('—');
  });

  /*
   * 契约第 10 条要求来源列 `nowrap + ellipsis`（不只是 JS 截断）：
   * JS 截断负责「文案变短」，CSS 负责「即便将来放宽截断也不会折行破行高」。
   * 两者都在才算落实 —— 只做 JS 那半边的话，下次有人调大 SOURCE_LABEL_MAX 就会回归。
   */
  it('redesign.css 里有来源列的 nowrap + ellipsis 规则（几何前置条件，非本任务实测）', () => {
    const css = fs.readFileSync(
      path.join(process.cwd(), 'src', 'styles', 'redesign.css'), 'utf8',
    );
    // 取「来源列」那条规则体（前缀与既有 td[data-col] 规则同源，靠属性选择器提高特异性）
    const m = /\.dev-scroll\s*>\s*\.tbl\s+tbody\s+tr:has\(select\)\s*>\s*td\[data-col='source'\]\s*\{([^}]+)\}/.exec(css);
    expect(m, '找不到 td[data-col="source"] 的规则体').not.toBeNull();
    const body = m![1];
    expect(body).toContain('white-space: nowrap');
    expect(body).toContain('overflow: hidden');
    expect(body).toContain('text-overflow: ellipsis');
  });

  it('来源列短标签按码元截断到 6 + …（不靠 CSS 兜底也能收敛）', () => {
    expect(shortSourceLabel('粘贴导入')).toBe('粘贴导入');
    expect(shortSourceLabel('')).toBe('—');
    expect(shortSourceLabel('   ')).toBe('—');
    const long = shortSourceLabel('登录流程回归用例 第 12 步');
    expect(long).toBe('登录流程回归…');
    expect(long.length).toBe(7); // 6 码元 + 省略号
  });
});
