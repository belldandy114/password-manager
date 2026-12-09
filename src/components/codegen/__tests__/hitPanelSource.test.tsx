// @vitest-environment jsdom
/**
 * 1.43.0：点验面板的**来源选择**按「每条元素」判，不再只看页面级的 `pageSaved`。
 *
 * 守的是一个用户实际踩到的缺陷（原话：「只会检验第一个，后面都不行」）：
 * 页面存过之后又改了元素（或新加了几条），面板一直按 `pageId + elementId` 去取**库里的旧值**，
 * 于是
 *   · 新加的条目 → 主进程回「这条元素在元素库中不存在（可能已被删除）」→ 批量校验当场中断；
 *   · 改过的条目 → 验的是旧定位器 → 明明改对了也报「没命中」。
 *
 * 现在的口径（本文件逐条锁住）：
 *   · 库里有 + 与草稿逐字段一致 → 库来源（`pageId + elementId`，库是真值）；
 *   · 库里有但改过 / 库里没有 → 草稿来源（`locator + kind`，验屏幕上你正在改的那条）；
 *   · 调用方**没传** `savedElements` → 保持 1.42 的旧行为（页面存过就一律走库），
 *     因为「一致/不一致」无从判断时，瞎猜比沿用旧行为更危险。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';

import { HitTestPanel } from '../HitTestPanel';
import type { PomElementRow } from '../pomModel';
import type { ElHitTestInput } from '../../../types';

const SESSION_EMPTY = {
  open: false, sessionId: '', browserId: '', port: 0, url: '', startedAt: '', lastHitAt: '', idleStopInMs: 0,
};

const HIT_OK = {
  found: true, total: 1, truncated: false, visible: true, inIframe: false, iframes: 0,
  reason: 'ok', label: '账号', approx: false, kind: 'css', locator: '#account', source: 'draft', ms: 8,
};

/** 库里那一版：账号 + 密码 */
const SAVED: PomElementRow[] = [
  { id: 'e1', name: '账号', locator: '#account', kind: 'css' },
  { id: 'e2', name: '密码', locator: '#pwd', kind: 'css' },
];

/** 草稿：e1 没动、e2 改过定位器、e3 是新加的（库里没有） */
const DRAFT: PomElementRow[] = [
  { id: 'e1', name: '账号', locator: '#account', kind: 'css' },
  { id: 'e2', name: '密码', locator: '#password-new', kind: 'css' },
  { id: 'e3', name: '登录按钮', locator: 'button', kind: 'role', role: '登录' },
];

function install(): ElHitTestInput[] {
  const calls: ElHitTestInput[] = [];
  (window as any).electronAPI = {
    elHitTest: vi.fn(async (input: ElHitTestInput) => {
      calls.push(input);
      if (input.op === 'status') return { success: true, data: { op: 'status', session: SESSION_EMPTY } };
      return { success: true, data: { op: 'verify', hit: HIT_OK, session: SESSION_EMPTY, highlighted: 1 } };
    }),
    logTail: vi.fn(async () => ({ success: true, data: { path: '', text: '' } })),
    logOpen: vi.fn(async () => ({ success: true })),
  };
  return calls;
}

const verifyCalls = (calls: ElHitTestInput[]) => calls.filter((c) => (c.op || 'verify') === 'verify');

/** 选中下拉里的第 n 条（1 基），再点 ▶ */
function pickAndRun(n: number) {
  const select = document.querySelector('select.el-hit-pick') as HTMLSelectElement;
  fireEvent.change(select, { target: { value: DRAFT[n - 1].id } });
  fireEvent.click(document.querySelector('[data-el-hit="run"]') as HTMLElement);
}

beforeEach(() => { install(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('1.43.0：点验来源按每条元素判', () => {
  it('库里那条没改动 → 走 pageId + elementId（库是真值）', async () => {
    const calls = install();
    render(
      <HitTestPanel pageId="p1" baseUrl="https://example.com/login" elements={DRAFT} savedElements={SAVED} pageSaved />,
    );
    pickAndRun(1);
    await waitFor(() => expect(verifyCalls(calls).length).toBe(1));
    const sent = verifyCalls(calls)[0];
    expect(sent.pageId).toBe('p1');
    expect(sent.elementId).toBe('e1');
    expect(sent.locator).toBeUndefined();
  });

  it('库里有但**改过定位器** → 走草稿来源（验当前输入，不是库里的旧值）', async () => {
    const calls = install();
    render(
      <HitTestPanel pageId="p1" baseUrl="https://example.com/login" elements={DRAFT} savedElements={SAVED} pageSaved />,
    );
    pickAndRun(2);
    await waitFor(() => expect(verifyCalls(calls).length).toBe(1));
    const sent = verifyCalls(calls)[0];
    expect(sent.pageId).toBeUndefined();
    expect(sent.elementId).toBeUndefined();
    expect(sent.locator).toBe('#password-new');
    expect(sent.kind).toBe('css');
  });

  it('库里**没有**这条（新加未保存）→ 走草稿来源，不再撞「元素在元素库中不存在」', async () => {
    const calls = install();
    render(
      <HitTestPanel pageId="p1" baseUrl="https://example.com/login" elements={DRAFT} savedElements={SAVED} pageSaved />,
    );
    pickAndRun(3);
    await waitFor(() => expect(verifyCalls(calls).length).toBe(1));
    const sent = verifyCalls(calls)[0];
    expect(sent.locator).toBe('button');
    expect(sent.kind).toBe('role');
    expect(sent.roleName).toBe('登录');
  });

  it('没传 savedElements（老调用方）→ 保持 1.42 行为：页面存过就一律走库来源', async () => {
    const calls = install();
    render(<HitTestPanel pageId="p1" baseUrl="https://example.com/login" elements={DRAFT} pageSaved />);
    pickAndRun(3);
    await waitFor(() => expect(verifyCalls(calls).length).toBe(1));
    expect(verifyCalls(calls)[0].pageId).toBe('p1');
    expect(verifyCalls(calls)[0].elementId).toBe('e3');
  });

  it('「依次校验全部」：三条各按自己的来源发，第 2 条不会中断整批', async () => {
    const calls = install();
    const { getByText } = render(
      <HitTestPanel pageId="p1" baseUrl="https://example.com/login" elements={DRAFT} savedElements={SAVED} pageSaved />,
    );
    fireEvent.click(getByText('依次校验全部'));
    await waitFor(() => expect(verifyCalls(calls).length).toBe(3));

    const [a, b, c] = verifyCalls(calls);
    expect(a.elementId).toBe('e1'); // 未改 → 库
    expect(b.locator).toBe('#password-new'); // 改过 → 草稿
    expect(c.locator).toBe('button'); // 新加 → 草稿
    expect(c.roleName).toBe('登录');
  });
});
