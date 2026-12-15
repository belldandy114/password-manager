import { describe, it, expect } from 'vitest';
import { prettyRaw } from '../prettyRaw';
import { normalizeCollapseAt, COLLAPSE_AT_DEFAULT, COLLAPSE_AT_MIN } from '../codeBlockFormat';

describe('prettyRaw：JSON 自动美化', () => {
  it('对象 / 数组按 2 空格美化', () => {
    expect(prettyRaw('{"a":1,"b":[1,2]}')).toBe('{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ]\n}');
    expect(prettyRaw('[1,{"x":true}]')).toBe('[\n  1,\n  {\n    "x": true\n  }\n]');
  });

  it('已经美化过的内容幂等', () => {
    const once = prettyRaw('{"a":1}');
    expect(prettyRaw(once)).toBe(once);
  });

  it('解析失败 / 半截 JSON 保持原文', () => {
    expect(prettyRaw('{bad json')).toBe('{bad json');
    expect(prettyRaw('hello world')).toBe('hello world');
  });

  it('标量（数字 / 字符串 / 布尔 / null）保持原文不动', () => {
    expect(prettyRaw('123')).toBe('123');
    expect(prettyRaw('"text"')).toBe('"text"');
    expect(prettyRaw('true')).toBe('true');
    expect(prettyRaw('null')).toBe('null');
  });

  it('空值 / 空白原样返回', () => {
    expect(prettyRaw('')).toBe('');
    expect(prettyRaw('   ')).toBe('   ');
    expect(prettyRaw(null)).toBe('');
    expect(prettyRaw(undefined)).toBe('');
  });
});

describe('normalizeCollapseAt：折叠阈值规范化', () => {
  it('默认 400', () => {
    expect(COLLAPSE_AT_DEFAULT).toBe(400);
    expect(normalizeCollapseAt(undefined)).toBe(400);
  });

  it('0 / 负数 / 非数字回落 400', () => {
    expect(normalizeCollapseAt(0)).toBe(400);
    expect(normalizeCollapseAt(-5)).toBe(400);
    expect(normalizeCollapseAt('abc')).toBe(400);
    expect(normalizeCollapseAt(NaN)).toBe(400);
    expect(normalizeCollapseAt(Infinity)).toBe(400);
  });

  it('下限 4 行；正常值向下取整', () => {
    expect(COLLAPSE_AT_MIN).toBe(4);
    expect(normalizeCollapseAt(1)).toBe(4);
    expect(normalizeCollapseAt(3)).toBe(4);
    expect(normalizeCollapseAt(4)).toBe(4);
    expect(normalizeCollapseAt(30)).toBe(30);
    expect(normalizeCollapseAt(30.9)).toBe(30);
  });
});
