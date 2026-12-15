// @vitest-environment jsdom
/**
 * F3 接入：GeneratedFilesView 展示静态体检摘要与逐条明细；0 条时只留极淡一行、不显示提示条。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { GeneratedFilesView } from '../GeneratedFiles';
import type { GeneratedFile } from '../../../utils/codegen/escape';

afterEach(() => cleanup());

const onSave = vi.fn();

function renderFiles(files: GeneratedFile[]) {
  return render(
    <GeneratedFilesView files={files} defaultSaveName="T.java" onSave={onSave} />,
  );
}

describe('GeneratedFilesView · 静态体检（F3）', () => {
  it('有提示时显示摘要与明细（文件名:行号 · 规则 · 说明），不改代码内容', () => {
    const content = [
      'package com.test;',
      'public class T {',
      '    @Test',
      '    public void t() {',
      '        page.locator("2444");',
      '    }',
      '}',
    ].join('\n');
    const { container } = renderFiles([{ path: 'src/test/java/pages/T.java', content }]);
    const box = container.querySelector('[data-el="codegen-lint"]') as HTMLElement;
    expect(box).toBeTruthy();
    expect(box.textContent).toContain('1 条');
    expect(box.textContent).toContain('T.java:5');
    expect(box.textContent).toContain('selector-shape');
    expect(box.textContent).toContain('纯数字');
    // 代码块原文仍包含该行（只提示，不改生成内容）
    expect(container.textContent).toContain('page.locator("2444")');
  });

  it('命中行在预览行号列打 severity 色标（只提示，不改一个字符）', () => {
    const content = [
      'package com.test;',
      'public class T {',
      '    @Test',
      '    public void t() {',
      '        page.locator("2444");',
      '    }',
      '}',
    ].join('\n');
    const { container } = renderFiles([{ path: 'src/test/java/pages/T.java', content }]);
    // 第 5 行行号列有色标；severity=high → var(--danger)；行号文本带 ●
    const marked = container.querySelectorAll('[data-lint-mark]');
    expect(marked.length).toBeGreaterThanOrEqual(1);
    const line5 = Array.from(marked).find((el) => el.getAttribute('data-lint-line') === '5'
      || (el.parentElement?.getAttribute('data-lint-line') === '5'));
    expect(line5).toBeTruthy();
    expect(line5?.getAttribute('data-lint-mark')).toBe('high');
    expect(line5?.textContent).toContain('5');
    expect((line5 as HTMLElement).style.color).toContain('var(--danger)');
    // 摘要条目也带 severity 档位
    expect(container.querySelector('[data-el="codegen-lint"] li[data-severity="high"]')).toBeTruthy();
  });

  it('0 条时预览行号列没有任何色标', () => {
    const content = [
      'package com.test;',
      'public class T {',
      '    @Test',
      '    public void t() {',
      '        page.navigate("/a");',
      '    }',
      '}',
    ].join('\n');
    const { container } = renderFiles([{ path: 'T.java', content }]);
    expect(container.querySelectorAll('[data-lint-mark]').length).toBe(0);
    expect(container.querySelector('[data-lint-severity]')).toBeNull();
  });

  it('0 条时只显示极淡一行，不出现提示条', () => {
    const content = [
      'package com.test;',
      'public class T {',
      '    @Test',
      '    public void t() {',
      '        page.navigate("/a");',
      '    }',
      '}',
    ].join('\n');
    const { container } = renderFiles([{ path: 'src/test/java/pages/T.java', content }]);
    expect(container.querySelector('[data-el="codegen-lint"]')).toBeNull();
    expect(container.querySelector('[data-el="codegen-lint-ok"]')?.textContent).toContain('0 条');
  });
});
