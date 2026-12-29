// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { PaletteApp } from '../PaletteApp';

function atom<T>(value: T) {
  return { success: true, data: value };
}

let runCalls: unknown[] = [];
let clipboardCalls: unknown[] = [];
let epoch = 0;
let paletteFocusCb: (() => void) | null = null;

beforeEach(() => {
  runCalls = [];
  clipboardCalls = [];
  paletteFocusCb = null;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  // jsdom 没有布局实现，PaletteApp 选中项滚动时用到
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }
  const api: Record<string, unknown> = {
    settingsGet: vi.fn(async () => ({ theme: 'dark', accent: 'teal', density: 'compact' })),
    paletteEpoch: vi.fn(async () => ({ epoch: ++epoch, unlocked: true })),
    paletteResize: vi.fn(async () => ({ success: true })),
    paletteRun: vi.fn(async (x: unknown) => { runCalls.push(x); return { success: true }; }),
    paletteHide: vi.fn(async () => ({ success: true })),
    paletteUnlock: vi.fn(async () => ({ success: true })),
    clipboardCopy: vi.fn(async (x: unknown) => { clipboardCalls.push(x); return { success: true }; }),
    entriesGetAll: vi.fn(async () => atom({ entries: [
      { id: 'e1', name: '示例系统', url: 'https://example.com', username: 'demo', envType: 'testing', tags: [] },
    ] })),
    wsGet: vi.fn(async () => atom([])),
    onPaletteRefresh: () => () => {},
    onPaletteFocus: (cb: () => void) => {
      paletteFocusCb = cb;
      return () => { paletteFocusCb = null; };
    },
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = api;
});

afterEach(() => cleanup());

async function renderReady() {
  const r = render(<PaletteApp />);
  const input = r.container.querySelector('.cmdk-search input') as HTMLInputElement;
  expect(input).toBeTruthy();
  await waitFor(() => expect((window as any).electronAPI.entriesGetAll).toHaveBeenCalled());
  return { ...r, input };
}

describe('快速搜索小窗：智能贴贴与测试数据速生成', () => {
  it('输入 xm / 姓名 回车生成一条随机姓名并显示结果', async () => {
    const { container, input } = await renderReady();
    fireEvent.change(input, { target: { value: 'xm' } });
    expect(container.textContent).toContain('生成随机姓名');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(container.querySelector('.cmdk-item')?.textContent || '').toMatch(/姓名：/));
    expect(container.textContent).toContain('已生成随机姓名');
    // 第二次回车把生成值复制走，并直接收起小窗
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(clipboardCalls.length).toBe(1));
    await waitFor(() => expect((window as any).electronAPI.paletteHide).toHaveBeenCalled());
  });

  it('调出小窗 / 窗口重新激活时，光标回到搜索框', async () => {
    const { input } = await renderReady();
    input.blur();
    expect(document.activeElement).not.toBe(input);
    window.dispatchEvent(new Event('focus'));
    expect(document.activeElement).toBe(input);
    input.blur();
    expect(document.activeElement).not.toBe(input);
    paletteFocusCb?.();
    expect(document.activeElement).toBe(input);
  });

  it('设置里的自定义缩写与缩写前缀都会实时匹配置顶', async () => {
    (window as any).electronAPI.settingsGet = vi.fn(async () => ({
      theme: 'dark', accent: 'teal', density: 'compact',
      quickGenAliases: { phone: ['shouji2'] },
    }));
    const { container, input } = await renderReady();
    fireEvent.change(input, { target: { value: 'shouji2' } });
    await waitFor(() => expect(container.textContent).toContain('生成随机手机号'));
    expect(container.textContent).not.toContain('生成随机姓名');

    fireEvent.change(input, { target: { value: 'sf' } });
    await waitFor(() => expect(container.textContent).toContain('生成随机身份证'));
    expect(container.textContent).toContain('匹配缩写「sfz」');
  });

  it('粘贴时间戳自动展开时间换算结果', async () => {
    const { container, input } = await renderReady();
    fireEvent.paste(input, { clipboardData: { getData: () => '1700000000' } });
    await waitFor(() => expect(container.textContent).toContain('秒级时间戳：1700000000'));
    expect(container.textContent).toContain('UTC / ISO 8601：2023-11-14T22:13:20.000Z');
    expect(container.textContent).toContain('已识别为 时间戳');
  });

  it('粘贴已存在网址显示匹配项，不存在则显示新增', async () => {
    const { container, input } = await renderReady();
    fireEvent.paste(input, { clipboardData: { getData: () => 'https://example.com/' } });
    await waitFor(() => expect(container.textContent).toContain('示例系统'));
    expect(container.textContent).toContain('已匹配网址');
    expect(container.textContent).not.toContain('存进网址管理');

    fireEvent.change(input, { target: { value: '' } });
    fireEvent.paste(input, { clipboardData: { getData: () => 'https://new.example.com/x' } });
    await waitFor(() => expect(container.textContent).toContain('存进网址管理'));
    expect(container.textContent).toContain('未在网址库中找到');
  });
});
