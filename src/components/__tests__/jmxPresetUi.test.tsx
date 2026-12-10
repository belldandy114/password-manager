/**
 * @vitest-environment jsdom
 *
 * A2（借鉴清单 P0）· 新建脚本弹窗里的「场景预设」：切到瞬时冲击后，
 * 界面上必须**同时**看到 Ramp-Up 归 0、集合点打开，以及一句「覆盖了哪些字段」的提示。
 *
 * 为什么 UI 也要测：XML 层已经有 golden 断言，但用户看到的是这个弹窗。
 * 上游那条坑是「提示不说覆盖了什么，用户以为预设没生效」—— 这里锁的就是那句提示。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';

import { JmxLibrary } from '../JmxLibrary';

function install() {
  const api: Record<string, unknown> = {
    jmxlibList: vi.fn(async () => ({
      success: true,
      data: { root: 'D:\\perf-lib', configured: true, dirs: [], files: [] },
    })),
    jmxlibCreateTemplate: vi.fn(async () => ({ success: true, data: { name: 'x', rel: 'x.jmx' } })),
  };
  (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = api;
  return api;
}

beforeEach(() => { cleanup(); });

describe('A2 · 场景预设的界面行为', () => {
  it('切到「瞬时冲击」→ Ramp-Up=0、集合点勾上、提示写明覆盖项', async () => {
    install();
    const { container, getByText } = render(<JmxLibrary onPick={() => {}} />);

    // 等脚本库加载完（「新建脚本」入口出现）
    await waitFor(() => expect(getByText('新建脚本')).toBeTruthy());
    fireEvent.click(getByText('新建脚本'));

    const preset = await waitFor(() => {
      const el = document.querySelector('select[aria-label="场景预设"]') as HTMLSelectElement;
      expect(el).toBeTruthy();
      return el;
    });
    // 先把 Ramp-Up 改成 5（模拟「固定并发之后想换方案」）
    const ramp = document.querySelector('input[aria-label="Ramp-Up（秒）"]') as HTMLInputElement;
    fireEvent.change(ramp, { target: { value: '5' } });
    expect(ramp.value).toBe('5');

    fireEvent.change(preset, { target: { value: 'instant' } });

    await waitFor(() => {
      const r = document.querySelector('input[aria-label="Ramp-Up（秒）"]') as HTMLInputElement;
      expect(r.value).toBe('0');
    });
    const sync = document.querySelector('input[aria-label="集合点"]') as HTMLInputElement;
    expect(sync.checked).toBe(true);

    // 提示必须说清「Ramp-Up 5 秒 → 0」这件事，而不是只写「已应用预设」
    await waitFor(() => expect(document.body.textContent).toContain('Ramp-Up 5 秒 → 0'));
  });

  it('手改 Ramp-Up 会离开预设（否则界面显示「瞬时冲击」但值是 5 秒）', async () => {
    install();
    const { container, getByText } = render(<JmxLibrary onPick={() => {}} />);
    await waitFor(() => expect(getByText('新建脚本')).toBeTruthy());
    fireEvent.click(getByText('新建脚本'));

    const preset = await waitFor(() => {
      const el = document.querySelector('select[aria-label="场景预设"]') as HTMLSelectElement;
      expect(el).toBeTruthy();
      return el;
    });
    fireEvent.change(preset, { target: { value: 'instant' } });
    await waitFor(() => expect((document.querySelector('select[aria-label="场景预设"]') as HTMLSelectElement).value).toBe('instant'));

    const ramp = document.querySelector('input[aria-label="Ramp-Up（秒）"]') as HTMLInputElement;
    fireEvent.change(ramp, { target: { value: '9' } });
    await waitFor(() => expect((document.querySelector('select[aria-label="场景预设"]') as HTMLSelectElement).value).toBe('custom'));
  });
});
