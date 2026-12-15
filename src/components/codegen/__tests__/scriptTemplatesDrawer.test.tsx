// @vitest-environment jsdom
/**
 * 脚本模板抽屉：目标下拉按用途分组；选目标 → 列模板 → 看骨架 → 填入配置回传 onApply；
 * 搜索过滤；复制 / 关闭不触发 onApply。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ScriptTemplatesDrawer } from '../ScriptTemplatesDrawer';

afterEach(() => cleanup());

describe('ScriptTemplatesDrawer', () => {
  it('目标下拉按用途分组（接口测试 / 页面对象 / 数据模型）', () => {
    render(<ScriptTemplatesDrawer open onClose={vi.fn()} onApply={vi.fn()} />);
    // 用 data-el 精确取（Modal 用 portal，查询落到 document.body）
    const target = document.querySelector('[data-el="tpl-target"]') as HTMLSelectElement;
    expect(target).toBeTruthy();
    expect(Array.from(target.querySelectorAll('optgroup')).map((g) => g.label)).toEqual([
      '接口测试', '页面对象', '数据模型',
    ]);
    expect(Array.from(target.options).map((o) => o.value)).toEqual([
      'java-restassured', 'java-playwright-pom', 'java-pojo',
    ]);
  });

  it('切到 POM 目标后只列 POM 模板，选中后填入回传该模板并关闭', () => {
    const onApply = vi.fn();
    const onClose = vi.fn();
    render(<ScriptTemplatesDrawer open onClose={onClose} onApply={onApply} />);
    const target = document.querySelector('[data-el="tpl-target"]') as HTMLSelectElement;
    fireEvent.change(target, { target: { value: 'java-playwright-pom' } });
    const items = document.querySelectorAll('[data-el="tpl-item"]');
    expect(items.length).toBe(1);
    expect(items[0].textContent).toContain('Playwright POM');
    fireEvent.click(items[0]);
    const apply = document.querySelector('[data-el="tpl-apply"]') as HTMLButtonElement;
    fireEvent.click(apply);
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply.mock.calls[0][0].id).toBe('playwright-pom');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('搜索过滤模板；复制与关闭不触发 onApply', () => {
    const onApply = vi.fn();
    const onClose = vi.fn();
    render(<ScriptTemplatesDrawer open onClose={onClose} onApply={onApply} />);
    const search = document.querySelector('[data-el="tpl-search"]') as HTMLInputElement;
    fireEvent.change(search, { target: { value: '片段' } });
    const items = document.querySelectorAll('[data-el="tpl-item"]');
    expect(items.length).toBe(1);
    expect(items[0].textContent).toContain('断言片段');
    const copy = document.querySelector('[data-el="tpl-copy"]') as HTMLButtonElement;
    fireEvent.click(copy);
    expect(onApply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('关闭'));
    expect(onClose).toHaveBeenCalled();
    expect(onApply).not.toHaveBeenCalled();
  });
});
