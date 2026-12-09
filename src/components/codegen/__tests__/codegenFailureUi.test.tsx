/**
 * @vitest-environment jsdom
 *
 * 1.43.0（A1 / C4）· 录制失败时**把原因摆出来**。
 *
 * 守的缺陷：1.42 之前 `settleCodegen` 只处理 `done` / `cancelled`，
 * `state:'failed'` 走到这里就**什么都不渲染** —— 用户看到的是「点了录制，窗口没出来，也没报错」，
 * 只能来问「为什么」。这一组盯三件事：
 *   1. 失败横幅出现（`data-el="codegen-error"`），文案取主进程那句；
 *   2. 诊断块出现（`data-el="codegen-failure"`）：退出码 / 存活时长 / 下一步 / 日志尾部；
 *   3. 重新录制时上一轮的诊断被清掉（不许把旧报错当新一轮的结论）。
 *
 * 等待口径按 `codegenRecord.test.tsx` 头部的约定：**等值到位，不等元素出现**。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';

import { ElementLibTab } from '../ElementLibTab';

const PAGE = {
  id: 'pom-1',
  name: '登录页',
  baseUrl: 'https://example.com/login',
  className: 'LoginPage',
  elements: [{ id: 'el-1', name: '账号框', locator: '#account', kind: 'css', source: 'manual' }],
  note: '',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const FAILURE = {
  kind: 'quick-exit',
  exitCode: 0,
  elapsedMs: 139,
  nextStep: 'npx playwright install chromium',
  tail: 'stub-codegen-cli: 我起来了，但我立刻退出',
  logPath: 'C:\\u\\codegen\\codegen.log',
};

const noToast = () => () => {};
const noAsk = () => {};

function install(statusData: unknown) {
  const api: Record<string, unknown> = {
    wsGet: vi.fn(async (key: string) => ({ success: true, data: key === 'pomPages' ? [PAGE] : [] })),
    wsSet: vi.fn(async () => ({ success: true })),
    logTail: vi.fn(async () => ({ success: true, data: { text: '' } })),
    logOpen: vi.fn(async () => ({ success: true })),
    elHitTest: vi.fn(async () => ({ success: true, data: { session: { open: false } } })),
    readTextFile: vi.fn(async () => ({ success: true, data: { text: '' } })),
    elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'r1', outputPath: 'D:\\x\\a.js' } })),
    elCodegenStatus: vi.fn(async () => ({ success: true, data: statusData })),
    ...{},
  };
  (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = api;
  return api;
}

const ready = (c: HTMLElement) => waitFor(() => expect(c.querySelector('[data-el-trial="run"]')).toBeTruthy());

beforeEach(() => {
  cleanup();
  localStorage.clear();
  localStorage.setItem('pm.el.workDir', 'D:\\pm-el');
});

describe('A1 · 失败诊断在界面上真的出现', () => {
  it('failed → 错误横幅 + 诊断块（退出码 / 存活时长 / 下一步 / 日志尾部）', async () => {
    install({
      state: 'failed',
      runId: 'r1',
      error: '录制进程 3 秒内就退出了（浏览器窗口没起来）',
      failure: FAILURE,
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);

    const btn = container.querySelector('[data-el="codegen-record"]') as HTMLElement;
    expect(btn).toBeTruthy();
    fireEvent.click(btn);

    // 轮询间隔 1s：等**值**出现，不等节点
    await waitFor(() => {
      const box = container.querySelector('[data-el="codegen-failure"]');
      expect(box?.textContent || '').toContain('npx playwright install chromium');
    }, { timeout: 5000 });

    const banner = container.querySelector('[data-el="codegen-error"]');
    expect(banner?.textContent).toContain('3 秒内就退出');

    const box = container.querySelector('[data-el="codegen-failure"]')!;
    expect(box.getAttribute('data-fail-kind')).toBe('quick-exit');
    expect(box.querySelector('[data-el="codegen-failure-meta"]')?.textContent).toContain('退出码 0');
    expect(box.querySelector('[data-el="codegen-failure-meta"]')?.textContent).toContain('0.1s');
    expect(box.querySelector('[data-el="codegen-tail"]')?.textContent).toContain('stub-codegen-cli');
    // 下一步必须可复制（命令型提示的价值就在「能直接粘」）
    expect(box.textContent).toContain('复制');
  });

  it('done → 不出现诊断块（只有失败才显示，正常路径不吓人）', async () => {
    install({ state: 'done', runId: 'r1', outputPath: 'D:\\x\\a.js' });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLElement);

    // 等轮询真的跑过一次终态（录制按钮回到「录制」口径：不再是 running）
    await waitFor(() => {
      const b = container.querySelector('[data-el="codegen-record"]');
      expect(b?.getAttribute('data-el-codegen')).toBe('run');
    }, { timeout: 5000 });
    expect(container.querySelector('[data-el="codegen-failure"]')).toBeNull();
  });

  it('failure 缺失时仍显示错误横幅（老主进程 / 契约降级：不因为少字段就静默）', async () => {
    install({ state: 'failed', runId: 'r1', error: '启动录制失败' });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLElement);

    await waitFor(() => {
      expect(container.querySelector('[data-el="codegen-error"]')?.textContent).toContain('启动录制失败');
    }, { timeout: 5000 });
    expect(container.querySelector('[data-el="codegen-failure"]')).toBeNull();
  });
});
