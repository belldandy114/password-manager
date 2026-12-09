/**
 * 1.41.1（评审安全 SEC-01）· `javaComment` 的注入面。
 *
 * 缺陷原文：原实现只拦字面「星号 + 斜杠」这一对：
 *   `s.replace(/\r\n|\r|\n/g,' ').split(<星号斜杠>).join('* /')`
 *
 * 但 JLS 3.3 规定 unicode escape（`\uXXXX`）在**任何其它词法处理之前**被翻译。
 * 也就是说 javac 读到的 `\u002a\u002f` 就是「星号斜杠」那一对 —— 只拦字面的完全挡不住：
 * 元素名里写 `\u002a\u002f public class Evil { ... }` 就能提前闭合块注释、
 * 让后面的内容变成代码；`\u000a` 同理能伪造换行。
 *
 * 修法：先 `\` → `\\` 再处理真实换行与「星号斜杠」。
 *
 * 本文件的关键是**模拟 javac 的预处理**来断言，而不是只断言字符串长相 ——
 * 后者会把「转义了一个但没转义另一个」的情况放过。
 */
import { describe, it, expect } from 'vitest';

import { javaComment } from '../javaComment';

/**
 * 模拟 JLS 3.3 的 unicode 预处理。
 *
 * 规则要点：**未被转义**的 `\uXXXX` 会被翻译；`\\uXXXX`（两个反斜杠）不会被翻译。
 * 做法：先把成对的 `\\` 换成占位符 → 翻译剩下的 `\uXXXX` → 还原占位符。
 */
function javacUnicodePreprocess(s: string): string {
  const PH = '\u0000';
  const withPh = s.replace(/\\\\/g, PH);
  const translated = withPh.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return translated.split(PH).join('\\');
}

/** 把一段注释体塞进 `/** ... *\/` 后，javac 视角的整段源码 */
const asComment = (body: string) => `/** ${body} */\npublic class X {}`;

describe('javaComment · unicode 转义不能闭合块注释', () => {
  it('`\\u002a\\u002f` 经 javac 预处理后不会产生 `*/`', () => {
    const out = javaComment('\\u002a\\u002f public class Evil { } /*');
    const src = asComment(out);
    // 关键断言：javac 视角里，注释仍在第一段 `/**` 与第一个 `*/` 之间闭合，
    // 后面那句 public class Evil 必须**还在注释里**（也就是说源码里只有我们加的那一个 `*/`）
    const preprocessed = javacUnicodePreprocess(src);
    const firstClose = preprocessed.indexOf('*/');
    expect(firstClose).toBeGreaterThan(-1);
    expect(preprocessed.slice(firstClose + 2)).not.toContain('class Evil');
  });

  it('`\\u000a`（转义换行）不会真的换行', () => {
    const out = javaComment('第一行\\u000a第二行');
    expect(javacUnicodePreprocess(out)).not.toContain('\n');
  });

  it('大小写都能挡：`\\u002A\\u002F`', () => {
    const out = javaComment('\\u002A\\u002F evil');
    const preprocessed = javacUnicodePreprocess(asComment(out));
    expect(preprocessed.split('*/').length).toBe(2); // 只有我们自己补的那一个
  });

  it('反斜杠被转义（`\\` → `\\\\`）', () => {
    expect(javaComment('C:\\temp\\logs')).toBe('C:\\\\temp\\\\logs');
  });
});

describe('javaComment · 既有行为不能被破坏', () => {
  it('字面 `*/` 仍然被拆开（1.39 的既有判据）', () => {
    expect(javaComment('a */ b')).toBe('a * / b');
  });

  it('真实换行仍变成空格', () => {
    expect(javaComment('a\nb\r\nc')).toBe('a b c');
  });

  it('普通输入原样返回（不改正常内容）—— golden 不会因此变红', () => {
    expect(javaComment('登录按钮')).toBe('登录按钮');
    expect(javaComment('Username')).toBe('Username');
    expect(javaComment('')).toBe('');
    expect(javaComment(undefined)).toBe('');
    expect(javaComment(null)).toBe('');
  });

  it('超长仍按 max 截断', () => {
    expect(javaComment('x'.repeat(300)).length).toBe(200);
    expect(javaComment('x'.repeat(300), 10).length).toBe(10);
  });

  it('截断点落在反斜杠上也不会造出可闭合序列', () => {
    // 前 9 个字符先铺满，第 10 个位置正好在转义后的反斜杠中间
    const out = javaComment('aaaaaaaaa\\u002a\\u002f', 10);
    const preprocessed = javacUnicodePreprocess(asComment(out));
    expect(preprocessed.split('*/').length).toBe(2);
  });
});

/* ================================================================
   1.41.2（SEC-R3-11）：截断不得留下「半个转义」
   ================================================================ */

describe('SEC-R3-11：截断点落在转义序列中间时回退到安全边界', () => {
  /** 「半个 unicode 转义」的形态：未被转义的反斜杠 + `u` + 0..3 位十六进制结尾 */
  const HALF_ESCAPE = /(?<!\\)\\u[0-9a-fA-F]{0,3}$/;
  /** 落单的反斜杠结尾（偶数个 `\` 是完整转义对，安全，必须保留） */
  const LONE_TAIL = /(?<!\\)\\$/;

  it('199 个 a + \\u002a\\u002f（评审给的样本）→ 尾部不是半个转义，也不是孤立反斜杠', () => {
    const raw = 'a'.repeat(199) + '\\u002a\\u002f';
    const out = javaComment(raw);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(HALF_ESCAPE.test(out), `tail=${JSON.stringify(out.slice(-8))}`).toBe(false);
    // 可达的那半边：转义把每个 `\` 变成 `\\`，截断可能切出**一个落单的反斜杠**
    expect(LONE_TAIL.test(out), `tail=${JSON.stringify(out.slice(-8))}`).toBe(false);
  });

  it('任意 max 下都不产生半个转义（尾部落点扫一遍）', () => {
    const raw = 'a'.repeat(6) + '\\u002a' + '\\u002f';
    for (let max = 6; max <= raw.length + 4; max += 1) {
      const out = javaComment(raw, max);
      expect(HALF_ESCAPE.test(out), `max=${max} tail=${JSON.stringify(out.slice(-8))}`).toBe(false);
      expect(LONE_TAIL.test(out), `max=${max} tail=${JSON.stringify(out.slice(-8))}`).toBe(false);
    }
  });

  it('既有防护不回退：截断后仍不会拼出可闭合块注释的序列', () => {
    const out = javaComment('aaaaaaaaa\\u002a\\u002f', 10);
    expect(out.split('*/')).toHaveLength(1);
  });
});
