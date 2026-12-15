// @vitest-environment jsdom
/**
 * F4 独立按钮：只靠 props 工作、复制脱敏文本、可选预览、密码库整条禁止外发。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { ShareForModelButton, type ShareForModelResultInfo } from '../ShareForModelButton';

function setClipboard(writeText: (t: string) => Promise<void>) {
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ShareForModelButton', () => {
  it('粘贴文本：点击复制的是脱敏结果，不是原文；状态行显示摘要；回调带 copied=true', async () => {
    const writeText = vi.fn(async (_t: string) => {});
    setClipboard(writeText);
    const onResult = vi.fn<(info: ShareForModelResultInfo) => void>();
    const curl = "curl 'https://api.example.com/login' -H 'Authorization: Bearer abcdef123456'";
    const { container } = render(<ShareForModelButton source={{ kind: 'paste', text: curl }} onResult={onResult} />);

    const btn = container.querySelector('[data-share-action="copy"]') as HTMLButtonElement;
    expect(btn).toBeTruthy();
    fireEvent.click(btn);

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = writeText.mock.calls[0][0];
    expect(copied).toContain('https://host-1/login');
    expect(copied).toContain('Authorization: ***');
    expect(copied).not.toContain('api.example.com');
    expect(copied).not.toContain('abcdef123456');
    await waitFor(() => expect(container.querySelector('[data-share-status="copied"]')?.textContent).toContain('已复制'));
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult.mock.calls[0][0].copied).toBe(true);
    expect(onResult.mock.calls[0][0].hits.length).toBeGreaterThan(0);
  });

  it('previewable：默认不显示预览；点开后用只读 textarea 展示脱敏结果', () => {
    const { container } = render(
      <ShareForModelButton source={{ kind: 'paste', text: 'phone 13800138000' }} previewable />,
    );
    expect(container.querySelector('[data-share-action="preview-box"]')).toBeNull();
    fireEvent.click(container.querySelector('[data-share-action="preview"]') as HTMLElement);
    const ta = container.querySelector('[data-share-action="preview-box"]') as HTMLTextAreaElement;
    expect(ta).toBeTruthy();
    expect(ta.readOnly).toBe(true);
    expect(ta.value).toBe('phone 138****8000');
  });

  it('密码库 entries：按钮禁用为「禁止外发」、显示原因、不碰剪贴板', () => {
    const writeText = vi.fn(async () => {});
    setClipboard(writeText);
    const { container } = render(
      <ShareForModelButton
        source={{ kind: 'record', collection: 'entries', data: { name: '生产', password: 'p@ss' } }}
        previewable
      />,
    );
    const btn = container.querySelector('[data-share-action="copy"]') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toContain('禁止外发');
    expect(container.querySelector('[data-share-status="blocked"]')?.textContent).toContain('密码库');
    expect(container.querySelector('[data-share-action="preview"]')).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
  });

  it('接口记录：复制 JSON 脱敏文本（密码字段 ***）', async () => {
    const writeText = vi.fn(async (_t: string) => {});
    setClipboard(writeText);
    const { container } = render(
      <ShareForModelButton
        source={{
          kind: 'record',
          collection: 'apiRequests',
          data: { name: '登录', method: 'POST', url: 'https://api.example.com/login', body: { password: 'p@ss' } },
        }}
      />,
    );
    fireEvent.click(container.querySelector('[data-share-action="copy"]') as HTMLElement);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = writeText.mock.calls[0][0];
    const parsed = JSON.parse(copied) as { url: string; body: { password: string }; name: string };
    expect(parsed.url).toBe('https://host-1/login');
    expect(parsed.body.password).toBe('***');
    expect(parsed.name).toBe('登录');
  });

  it('聚合摘要：只复制白名单字段', async () => {
    const writeText = vi.fn(async (_t: string) => {});
    setClipboard(writeText);
    const { container } = render(
      <ShareForModelButton
        source={{ kind: 'digest', payload: { total: 3, hidden: 'secret', contact: '13800138000' }, fields: ['total'] }}
      />,
    );
    fireEvent.click(container.querySelector('[data-share-action="copy"]') as HTMLElement);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(JSON.parse(writeText.mock.calls[0][0])).toEqual({ total: 3 });
  });
});
