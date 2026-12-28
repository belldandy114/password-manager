// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, waitFor, cleanup } from '@testing-library/react';
import { BackgroundLayer } from '../BackgroundLayer';

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('data-bg');
  document.documentElement.removeAttribute('data-accent');
});

describe('BackgroundLayer：无自定义背景图时也保持常驻玻璃模式', () => {
  it('渲染氛围渐变层，并设置 data-bg=image 让全站 --glass-* 规则生效', async () => {
    const { container } = render(<BackgroundLayer />);
    expect(container.querySelector('.app-bg-ambient')).toBeTruthy();
    expect(container.querySelector('.app-bg-img')).toBeNull();
    await waitFor(() => expect(document.documentElement.getAttribute('data-bg')).toBe('image'));
  });
});
