/**
 * 1.40 · R4 / R5：正则 `hasText` 不再丢行、不再被字符串化（契约 §1.4 ADR-4）。
 *
 * 锁四件事：
 * 1. `regexLiteralOf` 只认正则字面量（`/…/flags`），字符串 / 变量 / `re.compile(...)` 一律 `null`；
 * 2. JS 的 `filter({ hasText: /^人事档案$/ })` **不再整行丢弃**（R4：8 步进 8 条）；
 * 3. 渲染出来的 `pw` 链里是**正则原文**，不是 `'\/^人事档案$\/'` 这种字符串字面量（R5）；
 * 4. Python / Java 的正则不是字面量语法 → 仍按「认不出」计数（行为不变，契约 §1.4 第 1 条末句）。
 *
 * 写测试的顺序说明（TDD）：本文件先于实现写成，首跑 9 条红。
 */
import { describe, it, expect } from 'vitest';

import {
  parsePlaywright, parsePlaywrightReport, renderPlaywrightJs, regexLiteralOf,
} from '../elementPaste';

/* ================================================================
   ① 正则字面量的识别（三语法共用一把尺）
   ================================================================ */

describe('regexLiteralOf：只认正则字面量，不认字符串 / 变量 / 编译调用', () => {
  it('`/^人事档案$/` → 原样返回（含定界符与锚点）', () => {
    expect(regexLiteralOf('/^人事档案$/')).toBe('/^人事档案$/');
  });

  it('带 flags：`/abc/i` → 原样返回', () => {
    expect(regexLiteralOf('/abc/i')).toBe('/abc/i');
  });

  it('转义斜杠：`/a\\/b/` → 原样返回（不切在转义斜杠上）', () => {
    expect(regexLiteralOf('/a\\/b/')).toBe('/a\\/b/');
  });

  it('字符串字面量 / 变量 / 编译调用 / 空串 → null', () => {
    for (const raw of [
      "'审核结果'", '"审核结果"', 'hasText', '', '   ',
      're.compile("^人事档案$")', 'Pattern.compile("^人事档案$")',
    ]) {
      expect(regexLiteralOf(raw), raw).toBeNull();
    }
  });
});

/* ================================================================
   ② JS：正则 hasText 转 pw 链原样存
   ================================================================ */

const REGEX_LINE = "await page.locator('div').filter({ hasText: /^人事档案$/ }).click();";

describe('JS：正则 hasText 不再丢行（R4）', () => {
  it('8 步（含 1 条正则 filter）→ 进 8 条，skippedLines 为空', () => {
    // 8 条**定位行**（`goto` 是 navigate，不产候选，不计入这 8 步）
    const script = [
      "await page.getByRole('button', { name: '登录' }).click();",
      "await page.getByText('全部').click();",
      "await page.getByLabel('用户名').click();",
      "await page.getByPlaceholder('请输入账号').fill('x');",
      "await page.getByAltText('头像').click();",
      "await page.getByTitle('提示').click();",
      "await page.getByTestId('submit').click();",
      REGEX_LINE,
    ].join('\n');
    const report = parsePlaywrightReport(script);
    expect(report.candidates).toHaveLength(8);
    expect(report.skippedLines).toHaveLength(0);
  });
});

describe('JS：正则不被字符串化（R5）', () => {
  it('locator 里是正则原文，不是 `\'\\/^人事档案$\\/\'`', () => {
    const rows = parsePlaywright(REGEX_LINE);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('pw');
    expect(rows[0].locator).toContain('filter({ hasText: /^人事档案$/ })');
    expect(rows[0].locator).not.toContain("'\\/^人事档案$\\/'");
  });

  it('confidence=guess + reason 逐字含「含正则过滤…请在 Playwright 里手验」', () => {
    const row = parsePlaywright(REGEX_LINE)[0];
    expect(row.confidence).toBe('guess');
    expect(row.reason).toContain('含正则过滤（hasText 是正则），应用内验不了，请在 Playwright 里手验');
  });

  it('名字建议从正则取（去定界符与锚点）', () => {
    expect(parsePlaywright(REGEX_LINE)[0].name).toContain('人事档案');
  });

  it('字符串 hasText 行为不变（仍走 jsString，且不带正则文案）', () => {
    const row = parsePlaywright("await page.locator('#row').filter({ hasText: '审核结果' }).click();")[0];
    expect(row.locator).toBe("page.locator('#row').filter({ hasText: '审核结果' })");
    expect(row.reason).not.toContain('含正则过滤');
  });
});

/* ================================================================
   ③ renderPlaywrightJs：regexArg 原样输出
   ================================================================ */

describe('renderPlaywrightJs：regexArg 原样输出，不加引号', () => {
  it('filter 段带 regexArg → `filter({ hasText: /x/ })`', () => {
    expect(renderPlaywrightJs([
      { method: 'locator', locatorArg: '#a' },
      { method: 'filter', regexArg: '/^x$/' },
    ])).toBe("page.locator('#a').filter({ hasText: /^x$/ })");
  });

  it('filter 段既无 locatorArg 也无 regexArg → null（行为不变）', () => {
    expect(renderPlaywrightJs([
      { method: 'locator', locatorArg: '#a' },
      { method: 'filter' },
    ])).toBeNull();
  });
});

/* ================================================================
   ④ Python / Java：正则不是字面量 → 仍按「认不出」计数
   ================================================================ */

describe('Python / Java：正则不是字面量语法 → 行为不变（仍进 skippedLines）', () => {
  it('Python `re.compile(...)` → 0 条候选 + 1 行未识别', () => {
    const report = parsePlaywrightReport(
      'page.locator("div").filter(has_text=re.compile("^人事档案$")).click()',
    );
    expect(report.candidates).toHaveLength(0);
    expect(report.skippedLines).toHaveLength(1);
  });

  it('Java `Pattern.compile(...)` → 0 条候选 + 1 行未识别', () => {
    const report = parsePlaywrightReport(
      'page.locator("div").filter(new Locator.FilterOptions().setHasText(Pattern.compile("^人事档案$"))).click();',
    );
    expect(report.candidates).toHaveLength(0);
    expect(report.skippedLines).toHaveLength(1);
  });
});
