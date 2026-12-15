import { describe, it, expect } from 'vitest';
import { DIALOG_W, dialogWidthOf } from '../../dialogWidth';

describe('dialogWidth：四档宽度与回落', () => {
  it('四档常量递增且就是这四个值', () => {
    expect(DIALOG_W).toEqual({ sm: 480, md: 640, lg: 720, xl: 860 });
  });

  it('dialogWidthOf 按档位返回数值', () => {
    expect(dialogWidthOf('sm')).toBe(480);
    expect(dialogWidthOf('md')).toBe(640);
    expect(dialogWidthOf('lg')).toBe(720);
    expect(dialogWidthOf('xl')).toBe(860);
  });

  it('未知 / 缺省 / 脏值回落到 fallback（默认 md）', () => {
    expect(dialogWidthOf(undefined)).toBe(640);
    expect(dialogWidthOf('mdd')).toBe(640);
    expect(dialogWidthOf(123)).toBe(640);
    expect(dialogWidthOf('unknown', 'xl')).toBe(860);
    expect(dialogWidthOf(undefined, 'sm')).toBe(480);
  });
});
