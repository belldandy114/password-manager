// @vitest-environment jsdom
// U3b 回归：CodeBlock 的 collapseAt（默认 400 / 0 与负数回落 / 下限 4）、
// 底部提示文案、按钮「展开全部（共 X 行）」，以及 JSON 自动美化。
import { describe, it, expect, afterEach } from 'vitest';
import { render, fireEvent, cleanup, screen } from '@testing-library/react';
import { CodeBlock } from '../ui';

afterEach(cleanup);

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');

describe('CodeBlock collapseAt', () => {
  it('传 30 时只渲染前 30 行，并提示「只显示前 30 行（复制仍是完整代码）」', () => {
    const { container } = render(<CodeBlock code={lines(60)} lang="java" collapseAt={30} />);
    expect(container.querySelectorAll('.dev-code-line')).toHaveLength(30);
    const banner = container.querySelector('.dev-banner.is-info') as HTMLElement;
    expect(banner.textContent).toContain('只显示前 30 行（复制仍是完整代码）');
    const btn = screen.getByRole('button', { name: '展开全部' });
    expect(btn.textContent).toBe('展开全部（共 60 行）');
    fireEvent.click(btn);
    expect(container.querySelectorAll('.dev-code-line')).toHaveLength(60);
    expect(screen.getByRole('button', { name: '收起' }).textContent).toBe('收起');
  });

  it('collapseAt=0 / 负数 / 非数字回落 400', () => {
    for (const v of [0, -1, 'abc' as unknown as number]) {
      const { container, unmount } = render(<CodeBlock code={lines(401)} lang="java" collapseAt={v} />);
      expect(container.querySelectorAll('.dev-code-line')).toHaveLength(400);
      unmount();
    }
  });

  it('collapseAt 小于 4 抬到下限 4', () => {
    const { container } = render(<CodeBlock code={lines(10)} lang="java" collapseAt={2} />);
    expect(container.querySelectorAll('.dev-code-line')).toHaveLength(4);
    expect(container.textContent).toContain('只显示前 4 行');
  });

  it('未超过阈值时不显示折叠提示', () => {
    const { container } = render(<CodeBlock code={lines(5)} lang="java" collapseAt={30} />);
    expect(container.querySelectorAll('.dev-code-line')).toHaveLength(5);
    expect(container.querySelector('.dev-banner')).toBeNull();
  });
});

describe('CodeBlock JSON 自动美化', () => {
  it('lang="json" 时把单行 JSON 按 2 空格展开显示', () => {
    const { container } = render(<CodeBlock code={'{"a":1,"b":2}'} lang="json" />);
    expect(container.querySelectorAll('.dev-code-line')).toHaveLength(4);
    expect(container.textContent).toContain('"a": 1');
  });

  it('解析失败 / 标量 json 保持原文行数', () => {
    const { container } = render(<CodeBlock code={'not json'} lang="json" />);
    expect(container.querySelectorAll('.dev-code-line')).toHaveLength(1);
    expect(container.textContent).toContain('not json');
    cleanup();
    const r2 = render(<CodeBlock code={'123'} lang="json" />);
    expect(r2.container.querySelectorAll('.dev-code-line')).toHaveLength(1);
    expect(r2.container.textContent).toContain('123');
  });

  it('非 json 语言即使内容长得像 JSON 也不改写', () => {
    const { container } = render(<CodeBlock code={'{"a":1}'} lang="java" />);
    expect(container.querySelectorAll('.dev-code-line')).toHaveLength(1);
  });
});
