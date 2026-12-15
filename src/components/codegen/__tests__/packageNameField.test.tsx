// @vitest-environment jsdom
/**
 * 包名输入即时校验：合法不显示红字；非法输入立即出现中文原因 + aria-invalid；
 * 留空合法（走默认包，不显示错误）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PackageNameField, packageBlockReason } from '../PackageNameField';

afterEach(() => cleanup());

describe('PackageNameField · 即时提示', () => {
  it('初始合法值不显示错误', () => {
    const { container } = render(<PackageNameField value="api" onChange={vi.fn()} />);
    expect(container.querySelector('[data-el="pkg-error"]')).toBeNull();
    const input = container.querySelector('[data-el="pkg-input"]') as HTMLInputElement;
    expect(input.getAttribute('aria-invalid')).toBe('false');
  });

  it('输入非法值立即出现中文原因，aria-invalid=true，且不拦 onChange（值照常上抛）', () => {
    const onChange = vi.fn();
    const { container, rerender } = render(<PackageNameField value="api" onChange={onChange} />);
    const input = container.querySelector('[data-el="pkg-input"]') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'com.new.test' } });
    expect(onChange).toHaveBeenCalledWith('com.new.test');
    rerender(<PackageNameField value="com.new.test" onChange={onChange} />);
    const err = container.querySelector('[data-el="pkg-error"]') as HTMLElement;
    expect(err).toBeTruthy();
    expect(err.textContent).toContain('不合法');
    expect(err.textContent).toContain('com.new.test');
    expect((container.querySelector('[data-el="pkg-input"]') as HTMLInputElement).getAttribute('aria-invalid')).toBe('true');
  });

  it('留空合法，不显示错误', () => {
    const { container } = render(<PackageNameField value="" onChange={vi.fn()} />);
    expect(container.querySelector('[data-el="pkg-error"]')).toBeNull();
  });
});

describe('packageBlockReason · 生成前拦截文案', () => {
  it('合法返回空串，非法返回可提示的中文', () => {
    expect(packageBlockReason('com.test.api')).toBe('');
    expect(packageBlockReason('')).toBe('');
    expect(packageBlockReason('com..test')).toContain('不合法');
  });
});
