// @vitest-environment jsdom
/**
 * t30 / R10：`doImport` 必须接住 `finalizeSteps` 的抛错。
 *
 * 为什么单独一个文件：要用 `vi.mock` 把 `finalizeSteps` 换成「必抛」的桩，而 `vi.mock` 是
 * **文件级提升**的 —— 放进 `recorderImport.test.tsx` 会把那一整个文件的正常路径一起改掉。
 *
 * 这条缺陷的现场：`finalizeSteps` 是**会抛**的纯函数（契约 §5.2 不变量 4：`valueMeta.length`
 * 不是非负整数就抛「步骤值长度不合法」）。旧实现的 `doImport` 裸调它 → 异常冲进 React 事件循环，
 * 用户看到「点了没反应」、弹窗还杵着、控制台一条红字。修好后要求三条：
 * 1. 弹窗内出现**可见**错误（`data-paste="error"`），文案带上原因；
 * 2. 弹窗**不关**（用户可以改一下再试）、`onImport` **一次都不调**（不写库）；
 * 3. 不抛出到事件循环（`fireEvent.click` 不抛就算过了这一条）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';

// 把 finalizeSteps 换成必抛的桩（其余导出保持原样）
vi.mock('../../../utils/codegen/recorderSteps', async (orig) => {
  const real = await orig() as Record<string, unknown>;
  return {
    ...real,
    finalizeSteps: () => { throw new Error('步骤值长度不合法：只接受非负整数'); },
  };
});

import { ElementLibTab, EL_WORK_DIR_KEY } from '../ElementLibTab';
import type { PomPage } from '../pomModel';

const PAGE: PomPage = {
  id: 'page-1',
  name: '登录页',
  baseUrl: 'https://example.com/login',
  elements: [{ id: 'el-old', name: '老的提交', locator: '#old', kind: 'css' }],
  updatedAt: '2026-11-29T10:00:00.000Z',
};

const RECORDER = JSON.stringify({
  steps: [
    { type: 'click', selectors: [['#account']], title: '账号框' },
    { type: 'change', selectors: [['#password']], title: 'Password', value: 'Pw_AC5_9x!QZ' },
  ],
});

const dialog = () => document.querySelector('.modal') as HTMLElement | null;
const btn = (root: ParentNode, text: string) =>
  [...root.querySelectorAll('button')].find((b) => (b.textContent || '').includes(text)) as HTMLButtonElement | undefined;

beforeEach(() => {
  cleanup();
  delete (window as any).electronAPI;
  try { localStorage.clear(); } catch { /* ignore */ }
});
afterEach(() => cleanup());

describe('t30 / R10：finalizeSteps 抛错时界面不崩、不写库、给可见错误', () => {
  it('点「导入」→ 弹窗内出现错误横幅、弹窗不关、onImport 未被调用（ws:set 无 uiRecordings 写）', async () => {
    const writes: Array<{ key: string }> = [];
    (window as any).electronAPI = {
      wsGet: vi.fn(async (key: string) => ({ success: true, data: key === 'pomPages' ? [PAGE] : [] })),
      wsSet: vi.fn(async (key: string) => { writes.push({ key }); return { success: true }; }),
      clipboardCopy: vi.fn(async () => ({ success: true })),
    };
    localStorage.setItem(EL_WORK_DIR_KEY, 'D:\\pm-el');

    const { container } = render(<ElementLibTab addToast={() => {}} ask={() => {}} />);
    await waitFor(() => expect(container.querySelector('[data-el-trial="run"]')).toBeTruthy());

    // 打开弹窗 → 粘 JSON → 识别
    fireEvent.click(btn(container, '粘贴导入')!);
    await waitFor(() => expect(dialog()).toBeTruthy());
    const ta = dialog()!.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: RECORDER } });
    fireEvent.click(btn(dialog()!, '识别')!);
    await waitFor(() => expect(dialog()!.querySelectorAll('tbody tr').length).toBe(2));

    // 点导入：finalizeSteps 抛错
    expect(() => fireEvent.click(btn(dialog()!, '导入')!)).not.toThrow();

    // ① 可见错误（带原因）
    await waitFor(() => expect(dialog()!.querySelector('[data-paste="error"]')).toBeTruthy());
    const banner = dialog()!.querySelector('[data-paste="error"]') as HTMLElement;
    expect(banner.textContent).toContain('导入失败');
    expect(banner.textContent).toContain('步骤值长度不合法：只接受非负整数');
    expect(banner.textContent).toContain('没有写库');

    // ② 弹窗没关（还能改），且一条都没写进库
    expect(dialog()).toBeTruthy();
    expect(writes.some((w) => w.key === 'uiRecordings')).toBe(false);
    expect(writes.some((w) => w.key === 'pomPages')).toBe(false);
  });
});
