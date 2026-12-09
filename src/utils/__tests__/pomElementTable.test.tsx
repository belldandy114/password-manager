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
import { GenWarningsList, pomElementsOf } from '../../components/codegen/ElementLibTab';
import { generatePageObject } from '../../utils/codegen/pageobject';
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
    // 1.42.0（版式统一 v2）：列宽由「固定 px 合计 996」改为「百分比合计 100%」。
    // 断言口径随之改成「百分比之和 = 100」，它守的仍是不变量：七列恰好铺满表宽、
    // 不溢出（写死 px 的那版在 822px 的右栏里溢出 174px，右三列被裁）。
    const sum = [...ths].reduce((acc, th) => {
      const w = (th as HTMLElement).style.width;
      expect(w.endsWith('%')).toBe(true);
      return acc + Number(w.replace('%', ''));
    }, 0);
    expect(Math.round(sum)).toBe(100);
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
    /*
     * 取「来源列」那条规则体。1.41.2（R2-11）：选择器**必须带页面作用域**
     * `#codetools-panel-pom`，不再是一条全站级规则 ——
     * 全站级的话，后续任何带 `<select>` 的表格复用 `data-col="source"` 都会莫名 nowrap。
     * 前缀与既有 td[data-col] 规则同源，靠属性选择器 + ID 提高特异性。
     */
    const m = /#codetools-panel-pom\s+\.dev-scroll\s*>\s*\.tbl\s+tbody\s+tr:has\(select\)\s*>\s*td\[data-col='source'\]\s*\{([^}]+)\}/.exec(css);
    expect(m, '找不到 #codetools-panel-pom 作用域下的 td[data-col="source"] 规则体').not.toBeNull();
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

/* ================================================================
   1.41.2（A-03）：生产调用点的 id 透传 + 排列不变性
   ----------------------------------------------------------------
   为什么放在这里：`pomElementsOf` 是 `ElementLibTab.generate()` 里那段 map 的
   **原样抽取**（同一个函数被生产调用点使用），所以这条断言走的是**生产路径**，
   不是测试自造 id —— 元素 id 全部来自页面草稿本身（`cleanPageForWrite` 保证每条都有）。
   ================================================================ */

describe('A-03：生产调用点透传 el.id（插入重名元素不再整体漂移）', () => {
  const mk = (els: PomElementRow[]): PomPage => ({
    id: 'pom-a03',
    name: '登录页',
    baseUrl: 'https://e.com/login',
    className: 'A03Page',
    elements: els,
    updatedAt: '2026-12-01T00:00:00.000Z',
  });

  const namesOf = (page: PomPage): string[] => {
    const r = generatePageObject({
      className: page.className || page.name,
      baseUrl: page.baseUrl,
      pageName: page.name,
      elements: pomElementsOf(page),
    });
    if (!r.ok) throw new Error(r.error);
    return [...r.files[0].content.matchAll(/public Locator (\w+)\(\)/g)].map((m) => m[1]);
  };

  it('pomElementsOf 把 id 传下去（不是靠 name|locator 派生 key）', () => {
    const page = mk([row('el-1', '按钮', '#b')]);
    expect(pomElementsOf(page)[0].id).toBe('el-1');
  });

  it('末尾追加一条同名元素（locator 码元序更靠前）→ 已有两条方法名逐字不变', () => {
    /*
     * 造法要点：新元素的 **locator**（`#a`）在码元序上排最前，而它的 **id**（`el-z`）排最后。
     * - 有 id（现状）：分配序 el-a → el-c → el-z，已有两条仍是 button / button2 ✅
     * - 无 id（旧行为）：key 退化成 `name|locator`，#a 抢走 button，#b/#c 整体后移 ❌
     * 所以这条断言同时证明「id 传下去了」与「它真的在起作用」。
     */
    const before = mk([row('el-a', '按钮', '#b'), row('el-c', '按钮', '#c')]);
    const after = mk([row('el-a', '按钮', '#b'), row('el-c', '按钮', '#c'), row('el-z', '按钮', '#a')]);

    const n1 = namesOf(before);
    const n2 = namesOf(after);
    expect(n1).toEqual(['button', 'button2']);
    expect(n2).toHaveLength(3);
    expect(n2.slice(0, 2)).toEqual(n1); // 原两条一个字都没变
    expect(new Set(n2).size).toBe(3); // 三条互不相同

    // 证伪半边：把 id 抹掉（模拟 A-03 的旧生产路径）→ 原两条名字必变
    const stripped = mk(after.elements.map(({ id: _drop, ...rest }) => rest as PomElementRow));
    expect(namesOf(stripped).slice(0, 2)).not.toEqual(n1);
  });
});

/* ================================================================
   1.41.2（SEC-R3-03）：生成告警面板 —— 正文可见、可关闭
   ----------------------------------------------------------------
   以前渲染层只有 `addToast('已生成，但有 N 条告警')`，**正文从不到界面**，
   于是 SEC-03 的敏感提示 / 截断告警 / 保留名冲突对用户等于没实现。
   ================================================================ */

describe('SEC-R3-03：GenWarningsList（生成告警正文）', () => {
  it('≥1 条时逐条渲染正文（不是只报条数）', () => {
    const onDismiss = vi.fn();
    const ws = [
      '元素里疑似含敏感信息（IP 地址）：第 1 个元素的 locator；生成物会原样包含这些片段…',
      '2 个元素推断不出语义，方法名退化成定位类型名（text / title / css 等）…',
    ];
    const { container } = render(<GenWarningsList warnings={ws} onDismiss={onDismiss} />);
    expect(container.querySelectorAll('[data-el="pom-gen-warning-item"]')).toHaveLength(2);
    expect(container.textContent).toContain('2 条');
    expect(container.textContent).toContain('疑似含敏感信息'); // 正文真的在
    expect(container.textContent).toContain('退化成定位类型名');
  });

  it('点「收起」触发 onDismiss（关掉只是不再显示，不影响生成结果）', () => {
    const onDismiss = vi.fn();
    const { container } = render(<GenWarningsList warnings={['一条告警']} onDismiss={onDismiss} />);
    fireEvent.click(container.querySelector('[data-el="pom-gen-warnings-close"]') as HTMLElement);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('0 条时不渲染（无告警不占位、不显示空列表）', () => {
    const { container } = render(<GenWarningsList warnings={[]} onDismiss={vi.fn()} />);
    expect(container.querySelector('[data-el="pom-gen-warnings"]')).toBeNull();
  });
});
