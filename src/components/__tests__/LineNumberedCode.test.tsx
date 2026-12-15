// @vitest-environment jsdom
// U4 回归：LineNumberedCode 行号与空行、scrollTop 单向同步、受控输入。
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/react';
import { LineNumberedCode } from '../LineNumberedCode';

afterEach(cleanup);

describe('LineNumberedCode', () => {
  it('行号与行数一致（含空行 / 尾部换行），行号栏不进读屏', () => {
    const { container } = render(
      <LineNumberedCode value={'a\n\nc\n'} aria-label="代码" />,
    );
    const gutter = container.querySelector('.line-code-gutter') as HTMLElement;
    expect(gutter.getAttribute('aria-hidden')).toBe('true');
    // 'a\n\nc\n' => 4 行（第 2 行空、第 4 行尾部空行）
    expect(gutter.querySelector('.line-code-gutter-inner')?.textContent).toBe('1\n2\n3\n4');
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(ta.getAttribute('wrap')).toBe('off');
    expect(ta.value).toBe('a\n\nc\n');
  });

  it('空内容也显示第 1 行行号', () => {
    const { container } = render(<LineNumberedCode value="" />);
    expect(container.querySelector('.line-code-gutter-inner')?.textContent).toBe('1');
  });

  it('textarea 滚动时把 scrollTop 单向同步给行号栏', () => {
    const { container } = render(<LineNumberedCode value={'1\n2\n3\n4\n5'} />);
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    const gutter = container.querySelector('.line-code-gutter') as HTMLElement;
    ta.scrollTop = 120;
    fireEvent.scroll(ta);
    expect(gutter.scrollTop).toBe(120);
  });

  it('受控输入变化回调最新文本，并保留传入的 textarea 类名', () => {
    const onValueChange = vi.fn();
    const { getByLabelText } = render(
      <LineNumberedCode
        value="x"
        onValueChange={onValueChange}
        textareaClassName="code-input"
        aria-label="SQL 正文"
      />,
    );
    const ta = getByLabelText('SQL 正文') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: 'select 1\nfrom dual' } });
    expect(onValueChange).toHaveBeenCalledWith('select 1\nfrom dual');
    expect(ta.className).toContain('line-code-area');
    expect(ta.className).toContain('code-input');
  });
});
