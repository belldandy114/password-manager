// @vitest-environment jsdom
// U3a 回归：Modal 的 size 档位写进宽度（sm/md/lg/xl），不传保持既有默认宽度。
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { Modal } from '../Modal';

afterEach(() => cleanup());

describe('Modal size 档位', () => {
  it('传 size 时宽度来自 dialogWidthOf 四档并带 data-size', () => {
    const sm = render(<Modal open onClose={() => {}} title="t" size="sm">x</Modal>);
    const el = document.querySelector('.modal') as HTMLElement;
    expect(el.style.width).toBe('480px');
    expect(el.getAttribute('data-size')).toBe('sm');
    cleanup();

    render(<Modal open onClose={() => {}} title="t" size="xl">x</Modal>);
    const el2 = document.querySelector('.modal') as HTMLElement;
    expect(el2.style.width).toBe('860px');
    expect(el2.getAttribute('data-size')).toBe('xl');
  });

  it('不传 size 不写内联宽度（保持 .modal 既有默认宽度）', () => {
    render(<Modal open onClose={() => {}} title="t">x</Modal>);
    const el = document.querySelector('.modal') as HTMLElement;
    expect(el.style.width).toBe('');
    expect(el.getAttribute('data-size')).toBeNull();
  });
});
