// @vitest-environment jsdom
// U1 回归：TipBar 从模块级 store 订阅并渲染 / 点关闭 / 进度条存在。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, cleanup, act } from '@testing-library/react';
import { TipBar } from '../TipBar';
import { showTip, dismissTip, __resetTipsForTests, getTips } from '../../tip';

beforeEach(() => {
  __resetTipsForTests();
});
afterEach(() => {
  cleanup();
  __resetTipsForTests();
});

describe('TipBar', () => {
  it('无提示时不渲染容器；showTip 后渲染消息、类型类与关闭按钮', () => {
    const { container } = render(<TipBar />);
    expect(container.querySelector('.tip-stack')).toBeNull();
    act(() => {
      showTip('保存成功', 'success');
    });
    const stack = container.querySelector('.tip-stack');
    expect(stack).toBeTruthy();
    expect(stack?.getAttribute('role')).toBe('status');
    expect(container.querySelector('.tip-card--success')).toBeTruthy();
    expect(container.textContent).toContain('保存成功');
    expect(container.querySelector('.tip-progress')).toBeTruthy();
    expect(container.querySelector('button[aria-label="关闭提示"]')).toBeTruthy();
  });

  it('点关闭按钮只移除对应提示', () => {
    const { container } = render(<TipBar />);
    act(() => {
      showTip('第一条', 'info');
      showTip('第二条', 'error');
    });
    const closeButtons = container.querySelectorAll('button[aria-label="关闭提示"]');
    expect(closeButtons).toHaveLength(2);
    fireEvent.click(closeButtons[0]);
    expect(getTips()).toHaveLength(1);
    expect(container.textContent).not.toContain('第二条');
    expect(container.textContent).toContain('第一条');
  });

  it('dismissTip 清空全部后容器消失', () => {
    const { container } = render(<TipBar />);
    act(() => { showTip('x', 'success'); });
    act(() => { dismissTip(); });
    expect(container.querySelector('.tip-stack')).toBeNull();
  });
});
