/**
 * @vitest-environment jsdom
 *
 * `ElGroup` 折叠组（1.39.0 / 契约 §2.4、§2.5）—— 机械判据，对应 AC-POM-01/02/05/09/10/11 与 ②-08。
 *
 * 每条断言都在守一个**已经被翻过车**的点：
 * - 折叠加 `hidden` 而**不卸载**（②-08）：玻璃扫描只扫 DOM 里已有的元素，卸载 = 门禁对该区永久失效；
 *   而且组内组件（体检结论 / 点验会话）的状态在组件内部，卸载即丢；
 * - 组头是**单个原生 `<button>`**：`role=button` 里再嵌业务按钮属 ARIA 违规
 *   （`ElementLibTab.tsx:884-888` 为同一件事改过一次代码），AC-POM-10 也要求「组头内 button 计数 = 1」；
 * - 键盘 Enter / Space 都要切（②-13 / AC-POM-11）：原生 `button` 的 Space 走 keyup 后的合成 click，
 *   jsdom 与 CDP 的 keydown 探针都测不到，所以必须显式处理；
 * - 状态**立刻**回写 localStorage（②-10），脏值回默认、写失败不崩（②-05）—— 后者在 `panelState.test.ts`。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';

import { ElGroup, PanelNote } from '../elGroup';
import { panelKey } from '../panelState';

beforeEach(() => {
  cleanup();
  localStorage.clear();
});

const body = () => <div data-testid="inner">组内容</div>;

describe('DOM / 钩子契约（契约 ②-11 / ②-12 / ②-12a）', () => {
  it('四个钩子齐全：data-pg-group / data-pg-storage-key / data-pg-collapsed / data-pg-body', () => {
    const { container } = render(
      <ElGroup groupId="el-hit" title="点验"><div data-testid="inner">x</div></ElGroup>,
    );
    const grp = container.querySelector('[data-pg-group="el-hit"]')!;
    expect(grp).toBeTruthy();
    expect(grp.getAttribute('data-pg-storage-key')).toBe(panelKey('el-hit'));
    expect(grp.getAttribute('data-pg-collapsed')).toBe('0');
    const b = container.querySelector('[data-pg-body="el-hit"]')!;
    expect(b).toBeTruthy();
    expect(b.id).toBe('pg-body-el-hit');
  });

  it('复用既有视觉件：容器带 .pnl，组头带 .pnl-head.is-clickable，caret 带 .pnl-caret', () => {
    const { container } = render(
      <ElGroup groupId="el-auth" title="登录态体检"><div /></ElGroup>,
    );
    const grp = container.querySelector('[data-pg-group="el-auth"]')!;
    expect(grp.classList.contains('pnl')).toBe(true);
    expect(grp.classList.contains('el-grp')).toBe(true);
    expect(grp.querySelector('.pnl-head')!.classList.contains('is-clickable')).toBe(true);
    expect(grp.querySelector('.pnl-caret')).toBeTruthy();
    expect(grp.querySelector('.pnl-title')!.textContent).toBe('登录态体检');
  });

  it('摘要行：有 meta 才渲染，带 data-pg-summary（默认 = groupId，可显式覆盖为 auth）', () => {
    const { container, rerender } = render(
      <ElGroup groupId="el-auth" title="登录态体检" summaryKey="auth" meta="未体检"><div /></ElGroup>,
    );
    const meta = container.querySelector('[data-pg-summary="auth"]')!;
    expect(meta.textContent).toBe('未体检');
    rerender(<ElGroup groupId="el-auth" title="登录态体检" summaryKey="auth"><div /></ElGroup>);
    expect(container.querySelector('[data-pg-summary="auth"]')).toBeNull();
  });

  it('el-auth 组内 .pnl-title 只有一个（②-12a：不许双层标题行）', () => {
    const { container } = render(
      <ElGroup groupId="el-auth" title="登录态体检"><div data-testid="inner">正文</div></ElGroup>,
    );
    expect(container.querySelectorAll('[data-pg-group="el-auth"] .pnl-title')).toHaveLength(1);
    // 正文里若再出现一个 .pnl（内层卡片）= 「两层 .pnl 嵌套」，本组不允许（②-03a 的结构性成因）
    expect(container.querySelectorAll('[data-pg-body="el-auth"] .pnl')).toHaveLength(0);
  });
});

describe('折叠 MUST NOT 卸载内容（契约 ②-08 / AC-POM-09）', () => {
  it('收起后：body 仍在 DOM 里、带 hidden、子节点还在；展开后 hidden 消失', () => {
    const { container } = render(
      <ElGroup groupId="el-hit" title="点验">{body()}</ElGroup>,
    );
    const head = container.querySelector('[data-pg-group="el-hit"] .pnl-head') as HTMLElement;
    const b = container.querySelector('[data-pg-body="el-hit"]') as HTMLElement;

    fireEvent.click(head);
    expect(b.hidden).toBe(true);
    expect(b.isConnected).toBe(true);                    // 没有卸载
    expect(b.querySelector('[data-testid="inner"]')).toBeTruthy();
    expect(container.querySelector('[data-pg-group="el-hit"]')!.getAttribute('data-pg-collapsed')).toBe('1');
    expect(container.querySelector('[data-pg-group="el-hit"]')!.classList.contains('is-collapsed')).toBe(true);

    fireEvent.click(head);
    expect(b.hidden).toBe(false);
    expect(container.querySelector('[data-pg-group="el-hit"]')!.getAttribute('data-pg-collapsed')).toBe('0');
  });

  it('折叠 10 次后内容仍完整（不因反复切换掉子树）', () => {
    const { container } = render(
      <ElGroup groupId="el-trial" title="试跑结果"><div data-testid="inner">x</div></ElGroup>,
    );
    const head = container.querySelector('[data-pg-group="el-trial"] .pnl-head') as HTMLElement;
    for (let i = 0; i < 10; i += 1) fireEvent.click(head);
    expect(container.querySelectorAll('[data-pg-group="el-trial"] [data-testid="inner"]')).toHaveLength(1);
  });
});

describe('键盘与 ARIA（契约 ②-13 / AC-POM-10 / AC-POM-11）', () => {
  it('组头是**单个**原生 button，里面没有第二个控件（避免 role=button 嵌套交互）', () => {
    const { container } = render(
      <ElGroup groupId="el-auth" title="登录态体检" meta="未体检"><div /></ElGroup>,
    );
    const head = container.querySelector('[data-pg-group="el-auth"] .pnl-head') as HTMLElement;
    expect(head.tagName).toBe('BUTTON');
    expect(head.querySelectorAll('button, input, select, textarea')).toHaveLength(0);
    expect(container.querySelectorAll('[data-pg-group="el-auth"] .pnl-head button')).toHaveLength(0);
  });

  it('aria-expanded 与 aria-controls 同步；body 是 region 且 aria-labelledby 指回组头', () => {
    const { container } = render(
      <ElGroup groupId="el-auth" title="登录态体检"><div /></ElGroup>,
    );
    const head = container.querySelector('[data-pg-group="el-auth"] .pnl-head') as HTMLElement;
    const b = container.querySelector('[data-pg-body="el-auth"]') as HTMLElement;
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect(head.getAttribute('aria-controls')).toBe(b.id);
    expect(b.getAttribute('role')).toBe('region');
    expect(b.getAttribute('aria-labelledby')).toBe(head.id);
    fireEvent.click(head);
    expect(head.getAttribute('aria-expanded')).toBe('false');
  });

  it('Space 与 Enter 都能切换（preventDefault 掉原生合成 click，一次按键只切一次）', () => {
    const { container } = render(
      <ElGroup groupId="el-hit" title="点验"><div /></ElGroup>,
    );
    const head = container.querySelector('[data-pg-group="el-hit"] .pnl-head') as HTMLElement;
    fireEvent.keyDown(head, { key: ' ' });
    expect(head.getAttribute('aria-expanded')).toBe('false');
    fireEvent.keyDown(head, { key: 'Enter' });
    expect(head.getAttribute('aria-expanded')).toBe('true');
  });

  it('非 Enter/Space 的按键不改变折叠态', () => {
    const { container } = render(<ElGroup groupId="el-hit" title="点验"><div /></ElGroup>);
    const head = container.querySelector('[data-pg-group="el-hit"] .pnl-head') as HTMLElement;
    fireEvent.keyDown(head, { key: 'a' });
    fireEvent.keyDown(head, { key: 'Tab' });
    expect(head.getAttribute('aria-expanded')).toBe('true');
  });
});

describe('持久化（契约 ②-04 / ②-10）', () => {
  it('切换立刻写 pm.codeTool.panel.<groupId>（逐组一条，值是 open/closed）', () => {
    const { container } = render(<ElGroup groupId="el-auth" title="登录态体检"><div /></ElGroup>);
    fireEvent.click(container.querySelector('[data-pg-group="el-auth"] .pnl-head') as HTMLElement);
    expect(localStorage.getItem(panelKey('el-auth'))).toBe('closed');
    fireEvent.click(container.querySelector('[data-pg-group="el-auth"] .pnl-head') as HTMLElement);
    expect(localStorage.getItem(panelKey('el-auth'))).toBe('open');
  });

  it('初值读 localStorage：已存 closed 的组装载即收起；默认 open 的组不受别的组影响', () => {
    localStorage.setItem(panelKey('el-auth'), 'closed');
    const { container } = render(
      <>
        <ElGroup groupId="el-auth" title="登录态体检"><div /></ElGroup>
        <ElGroup groupId="el-hit" title="点验"><div /></ElGroup>
      </>,
    );
    const auth = container.querySelector('[data-pg-group="el-auth"]')!;
    const hit = container.querySelector('[data-pg-group="el-hit"]')!;
    expect(auth.getAttribute('data-pg-collapsed')).toBe('1');
    expect(hit.getAttribute('data-pg-collapsed')).toBe('0');
  });

  it('写 localStorage 抛错时不崩（隐私模式）', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    const { container } = render(<ElGroup groupId="el-hit" title="点验"><div /></ElGroup>);
    expect(() => fireEvent.click(container.querySelector('[data-pg-group="el-hit"] .pnl-head') as HTMLElement)).not.toThrow();
    expect(container.querySelector('[data-pg-group="el-hit"]')!.getAttribute('data-pg-collapsed')).toBe('1');
    spy.mockRestore();
  });
});

describe('主体组 collapsible={false}（契约 ②-02：el-table 不折叠）', () => {
  it('没有折叠控件（组头不是 button），body 常显，collapsed 恒 0', () => {
    const { container } = render(
      <ElGroup groupId="el-table" title="元素表" collapsible={false} meta="6/200">
        <div data-testid="inner">x</div>
      </ElGroup>,
    );
    const grp = container.querySelector('[data-pg-group="el-table"]')!;
    expect(grp.getAttribute('data-pg-collapsed')).toBe('0');
    expect(grp.querySelectorAll('.pnl-head button')).toHaveLength(0);
    const b = container.querySelector('[data-pg-body="el-table"]') as HTMLElement;
    expect(b.hidden).toBe(false);
    expect(b.querySelector('[data-testid="inner"]')).toBeTruthy();
  });
});

describe('PanelNote（口径小字，1.39 新增）', () => {
  it('默认收起、aria-expanded=false、正文在 DOM 里；点一下展开', () => {
    const { container } = render(<PanelNote>口径正文</PanelNote>);
    const btn = container.querySelector('.el-note-toggle') as HTMLElement;
    const b = container.querySelector('.el-note-body') as HTMLElement;
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(b.hidden).toBe(true);
    expect(b.textContent).toContain('口径正文');       // 事实没删，只是视觉隐藏
    fireEvent.click(btn);
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    expect(b.hidden).toBe(false);
  });
});

/* ================================================================
   1.40 · 组头摘要胶囊的**结构约束**（`meta` 只许纯文本 + 可选 `metaTitle`）
   ----------------------------------------------------------------
   为什么单独锁这一条：`.pnl-meta` 是带 `padding: 1px 8px` + 底色 + 边框的胶囊
   （`pages.css`）。设计门的 `ui-detect` 有一条 `[cramped-padding]`：**只要胶囊里有元素子节点**
   且子元素顶/底贴边，就判「children flush against border+bg on top/bottom (no inset)」。
   1.40 的 `el-hit` 摘要一度被写成「胶囊里再套一层 <span title>」，布局没变、单测全绿，
   但门里直接冒红 —— 属于「单测测不到、只能靠门发现」的那一类。把它固化成单测更便宜：
   门要重建 dist + 起 Electron 才能跑，这里 <1 秒。
   所以规矩落成两条：① `meta` 只传字符串；② 需要 title/钩子就挂到 `.pnl-meta` 自己（`metaTitle`）。
   ================================================================ */
describe('1.40 · 组头摘要胶囊：meta 纯文本 + metaTitle 挂在胶囊自身', () => {
  it('meta 传字符串 → .pnl-meta 只有文本节点，没有元素子节点', () => {
    const { container } = render(
      <ElGroup groupId="el-hit" title="点验" meta="验证类 · 未点验"><div /></ElGroup>,
    );
    const sum = container.querySelector('[data-pg-summary="el-hit"]') as HTMLElement;
    expect(sum).toBeTruthy();
    expect(sum.textContent).toBe('验证类 · 未点验');
    // 元素子节点必须为 0（门的判据）；文本节点必须恰好 1（文字确实在胶囊里）
    expect(sum.children.length).toBe(0);
    expect(sum.childNodes.length).toBe(1);
    expect(sum.childNodes[0].nodeType).toBe(3); // Node.TEXT_NODE
  });

  it('metaTitle → 渲染到 .pnl-meta 自身（不新增内层元素）', () => {
    const { container } = render(
      <ElGroup
        groupId="el-hit"
        title="点验"
        meta="验证类 · 未点验"
        metaTitle="点验不写库、不改元素库"
      >
        <div />
      </ElGroup>,
    );
    const sum = container.querySelector('[data-pg-summary="el-hit"]') as HTMLElement;
    expect(sum.getAttribute('title')).toBe('点验不写库、不改元素库');
    // title 不能靠内层 span 实现：胶囊仍然只有文本节点
    expect(sum.children.length).toBe(0);
  });

  it('不传 metaTitle → .pnl-meta 没有 title（其余四组与 OpenAPI 页零变化）', () => {
    const { container } = render(
      <ElGroup groupId="el-auth" title="登录态体检" meta="验证类 · 未体检"><div /></ElGroup>,
    );
    const sum = container.querySelector('[data-pg-summary="el-auth"]') as HTMLElement;
    expect(sum.textContent).toBe('验证类 · 未体检');
    expect(sum.hasAttribute('title')).toBe(false);
    expect(sum.children.length).toBe(0);
  });

  it('不可折叠组（el-table）同样受约束：title 也挂在 .pnl-meta 自身', () => {
    // el-table 走另一个渲染分支（`<div className="pnl-head el-grp-head">`，elGroup.tsx:118-124），
    // 两个分支都渲染 .pnl-meta，所以 metaTitle 两处都要生效 —— 只改一处会出现「主组没 title」的静默差异。
    const { container } = render(
      <ElGroup groupId="el-table" title="元素" collapsible={false} meta="编辑类 · 6/200 个元素" metaTitle="编辑类说明">
        <div />
      </ElGroup>,
    );
    const sum = container.querySelector('[data-pg-summary="el-table"]') as HTMLElement;
    expect(sum.getAttribute('title')).toBe('编辑类说明');
    expect(sum.children.length).toBe(0);
  });
});
