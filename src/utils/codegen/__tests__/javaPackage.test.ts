/**
 * Java 包名校验（纯函数）单测：正例 / 反例 / 尾点 / 脏入参。
 * 判定口径对齐 test-tool `checkJavaPackageInput`（非法值不发生成请求）。
 */
import { describe, expect, it } from 'vitest';
import { checkJavaPackageInput, isSafeJavaPackage, JAVA_KEYWORDS } from '../javaPackage';

describe('checkJavaPackageInput · 正例', () => {
  it.each([
    ['', ''],
    ['   ', ''],
    ['api', 'api'],
    ['com.test.api', 'com.test.api'],
    ['com.acme.pages', 'com.acme.pages'],
    ['com.acme.', 'com.acme'], // 末尾多点：削掉后合法
    ['com.acme...', 'com.acme'], // 连续多点也算尾点，削掉
    ['com.中文.test', 'com.中文.test'], // Unicode 标识符（Java 认中文）
    ['com.$x._y', 'com.$x._y'],
    ['com.a1.b2', 'com.a1.b2'],
  ])('输入 %j → ok，base=%j', (raw, base) => {
    const r = checkJavaPackageInput(raw);
    expect(r.ok).toBe(true);
    expect(r.base).toBe(base);
    expect(r.message).toBe('');
  });
});

describe('checkJavaPackageInput · 反例（ok=false，非法值到不了生成器）', () => {
  it.each([
    ['com..test'], // 空段
    ['.com.test'], // 开头点
    ['com test'], // 空格
    ['com/test'], // 路径分隔符
    ['com:test'], // 冒号
    ['com.new.test'], // 保留字
    ['com.class'], // 保留字
    ['com.1abc'], // 段以数字开头
    ['com.test#'], // 非法字符
    ['com.test;'], // 分号
    ['com.true'], // 字面量关键字
  ])('输入 %j → 不合法且给出中文提示', (raw) => {
    const r = checkJavaPackageInput(raw);
    expect(r.ok).toBe(false);
    expect(r.base).toBe('');
    expect(r.message).toContain('不合法');
    expect(r.message).toContain(raw);
  });
});

describe('checkJavaPackageInput · 脏入参不抛', () => {
  it.each([undefined, null, 42, {}, []])('脏值 %j 退化成不合法或空', (raw) => {
    expect(() => checkJavaPackageInput(raw)).not.toThrow();
    const r = checkJavaPackageInput(raw);
    expect(typeof r.ok).toBe('boolean');
    expect(typeof r.base).toBe('string');
    expect(typeof r.message).toBe('string');
  });
});

describe('isSafeJavaPackage · 与 check 的分工', () => {
  it('尾点在严格判定里算 false（削尾点是 check 那层的职责）', () => {
    expect(isSafeJavaPackage('com.acme.')).toBe(false);
    expect(checkJavaPackageInput('com.acme.').ok).toBe(true);
  });
  it('关键字集合覆盖保留字与字面量', () => {
    expect(JAVA_KEYWORDS.has('new')).toBe(true);
    expect(JAVA_KEYWORDS.has('class')).toBe(true);
    expect(JAVA_KEYWORDS.has('true')).toBe(true);
    expect(JAVA_KEYWORDS.has('acme')).toBe(false);
  });
});
