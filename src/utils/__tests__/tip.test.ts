import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  showTip, dismissTip, subscribeTips, getTips, __resetTipsForTests,
  MAX_TIPS, DEFAULT_DURATION_MS, ERROR_DURATION_MS,
} from '../../tip';

beforeEach(() => {
  vi.useFakeTimers();
  __resetTipsForTests();
});
afterEach(() => {
  __resetTipsForTests();
  vi.useRealTimers();
});

describe('tip store：入栈 / 上限 / 顺序', () => {
  it('showTip 返回 id，新提示排在最前', () => {
    const id1 = showTip('第一条', 'success');
    const id2 = showTip('第二条', 'info');
    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy();
    expect(id1).not.toBe(id2);
    expect(getTips().map(t => t.message)).toEqual(['第二条', '第一条']);
  });

  it('超过 MAX_TIPS 挤掉最老一条（并清掉它的定时器）', () => {
    showTip('a', 'info');
    showTip('b', 'info');
    showTip('c', 'info');
    showTip('d', 'info');
    expect(getTips()).toHaveLength(MAX_TIPS);
    expect(getTips().map(t => t.message)).toEqual(['d', 'c', 'b']);
    // 被挤掉的 a 到点不会误伤现存条目
    vi.advanceTimersByTime(DEFAULT_DURATION_MS);
    expect(getTips()).toHaveLength(0);
  });

  it('subscribeTips 在变化时收到快照，取消订阅后不再收到', () => {
    const seen: number[] = [];
    const off = subscribeTips(list => seen.push(list.length));
    showTip('x');
    showTip('y');
    off();
    showTip('z');
    expect(seen).toEqual([1, 2]);
  });

  it('同 id 原地更新，不改变栈内顺序', () => {
    showTip('older', 'info');
    showTip({ id: 'fixed', message: '先', type: 'info' });
    showTip({ id: 'fixed', message: '改', type: 'success' });
    expect(getTips().map(t => t.message)).toEqual(['改', 'older']);
    expect(getTips()[0].type).toBe('success');
  });
});

describe('tip store：自动消退与时长', () => {
  it('默认时长：普通 3s，错误 5s（错误稍长）', () => {
    showTip('ok', 'success');
    showTip('bad', 'error');
    expect(getTips()[0].durationMs).toBe(ERROR_DURATION_MS);
    expect(getTips()[1].durationMs).toBe(DEFAULT_DURATION_MS);
    expect(ERROR_DURATION_MS).toBeGreaterThan(DEFAULT_DURATION_MS);
  });

  it('自定义 durationMs 生效', () => {
    showTip('custom', 'info', 1000);
    expect(getTips()[0].durationMs).toBe(1000);
    vi.advanceTimersByTime(999);
    expect(getTips()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(getTips()).toHaveLength(0);
  });

  it('错误默认稍长：3s 时还在，5s 时消失', () => {
    showTip('err', 'error');
    vi.advanceTimersByTime(DEFAULT_DURATION_MS);
    expect(getTips()).toHaveLength(1);
    vi.advanceTimersByTime(ERROR_DURATION_MS - DEFAULT_DURATION_MS);
    expect(getTips()).toHaveLength(0);
  });

  it('durationMs=0 不自动消退', () => {
    showTip('sticky', 'info', 0);
    vi.advanceTimersByTime(60000);
    expect(getTips()).toHaveLength(1);
  });

  it('dismissTip 单条关闭 / 不传 id 清空全部', () => {
    const id = showTip('a', 'info');
    showTip('b', 'info');
    dismissTip(id);
    expect(getTips().map(t => t.message)).toEqual(['b']);
    dismissTip();
    expect(getTips()).toHaveLength(0);
    vi.advanceTimersByTime(DEFAULT_DURATION_MS);
    expect(getTips()).toHaveLength(0);
  });

  it('dismissTip 不存在的 id 静默忽略', () => {
    showTip('a', 'info');
    expect(() => dismissTip('nope')).not.toThrow();
    expect(getTips()).toHaveLength(1);
  });

  it('对象参数可识别 message / content 与 type', () => {
    showTip({ content: '来自 content', type: 'error' });
    expect(getTips()[0].message).toBe('来自 content');
    expect(getTips()[0].type).toBe('error');
  });
});
