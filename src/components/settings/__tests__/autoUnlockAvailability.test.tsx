/**
 * @vitest-environment jsdom
 *
 * `AutoUnlockCard` → gate 的**接线**测试（1.39.0 / 需求①，契约 ①-02、①-04、AC-AL-03）。
 *
 * 为什么要有它：`utils/autoLockGate.test.ts` 只证明「判定式对不对」，
 * 但 gate 的输入来自两处 IPC 刷新（启动时序 + 开关变更后）。如果开关关了而共享态没更新，
 * 判定式再对也还是「关不掉自动锁定」—— 那正是本轮要修的现象。所以这里从**组件**出发，
 * 断言「关开关 → 共享态变 → 同一个判定式立刻不再抑制」，不需要重启、不需要重新登录。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';

import { AutoUnlockCard } from '../AutoUnlockCard';
import { decideAutoLockGate } from '../../../utils/autoLockGate';
import { __resetAutoLockStateForTest, getAutoLockSnapshot } from '../../../utils/autoLockState';

function installApi(status: { enabled: boolean; available: boolean }) {
  const api = {
    authAutoUnlockStatus: vi.fn(async () => ({ success: true, data: status })),
    authDisableAutoUnlock: vi.fn(async () => ({ success: true, data: { enabled: false } })),
    authEnableAutoUnlock: vi.fn(async () => ({ success: true, data: { enabled: true, updatedAt: new Date().toISOString() } })),
  };
  (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = api as unknown as Record<string, unknown>;
  return api;
}

const gateOf = () => decideAutoLockGate({
  available: getAutoLockSnapshot().available,
  enabled: getAutoLockSnapshot().enabled,
  sessionOrigin: getAutoLockSnapshot().sessionOrigin,
});

beforeEach(() => {
  cleanup();
  __resetAutoLockStateForTest();
  localStorage.clear();
});

describe('AutoUnlockCard → 共享态 → gate（AC-AL-03：关免密立即恢复自动锁定）', () => {
  it('挂载读到 enabled+available → 共享态同步（免密会话下 gate 可抑制）', async () => {
    installApi({ enabled: true, available: true });
    render(<AutoUnlockCard />);
    await waitFor(() => expect(getAutoLockSnapshot().enabled).toBe(true));
    expect(getAutoLockSnapshot().available).toBe(true);
    // 会话来源由 App 写入；这里补上 'autologin' 后三条件齐备
    expect(decideAutoLockGate({ ...getAutoLockSnapshot(), sessionOrigin: 'autologin' }).suppress).toBe(true);
  });

  it('关掉开关（不重启）→ 共享态 enabled=false → 判定式立刻不再抑制', async () => {
    const api = installApi({ enabled: true, available: true });
    const { container } = render(<AutoUnlockCard />);
    await waitFor(() => expect(getAutoLockSnapshot().enabled).toBe(true));

    // 关掉后 status 的下一拍回到 enabled:false（桩按调用次数切换）
    api.authAutoUnlockStatus.mockImplementation(async () => ({ success: true, data: { enabled: false, available: true } }));
    fireEvent.click(container.querySelector('[data-au-switch="1"]') as HTMLInputElement);

    await waitFor(() => expect(api.authDisableAutoUnlock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getAutoLockSnapshot().enabled).toBe(false));
    expect(gateOf().suppress).toBe(false);
    expect(gateOf().gate).toBe('idle');
  });

  it('available=false 时即使 enabled=true，判定式也不抑制（AC-AL-07 的输入侧）', async () => {
    installApi({ enabled: true, available: false });
    render(<AutoUnlockCard />);
    await waitFor(() => expect(getAutoLockSnapshot().enabled).toBe(true));
    expect(getAutoLockSnapshot().available).toBe(false);
    expect(decideAutoLockGate({ ...getAutoLockSnapshot(), sessionOrigin: 'autologin' }).suppress).toBe(false);
  });

  it('共享态不落盘：sessionOrigin / available / enabled 都不写 localStorage（AC-AL-15）', async () => {
    installApi({ enabled: true, available: true });
    render(<AutoUnlockCard />);
    await waitFor(() => expect(getAutoLockSnapshot().enabled).toBe(true));
    const keys = Object.keys(localStorage);
    expect(keys.filter((k) => /autologin|sessionOrigin|autoLock/i.test(k))).toEqual([]);
  });
});
