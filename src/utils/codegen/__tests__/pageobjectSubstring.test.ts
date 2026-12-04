/**
 * 1.40 · `exact` 不进数据模型 → 生成物文件头显式标注（契约 §1.3 ADR-3 决策 3）。
 *
 * 锁两件事：
 * 1. `SUBSTRING_KINDS` 恰好 6 种（方案 §3.4 的表：text / role / label / placeholder / alttext / title），
 *    且**不含** css / xpath / pw / testid（这四种不是子串匹配）；
 * 2. 生成物文件头带**逐字**注释，且只出现一次（不按元素逐条标注 —— 契约 ADR-3 明确否掉逐条）。
 *
 * 写测试的顺序说明（TDD）：本文件先于实现写成，首跑 3 条红。
 */
import { describe, it, expect } from 'vitest';

import { generatePageObject, SUBSTRING_KINDS } from '../pageobject';

/** 契约 ADR-3 决策 3 的逐字文案（改一个字就是改契约） */
const HEADER_NOTE = '// 注意：role 定位按 Playwright 默认（子串、忽略大小写）匹配，可能多命中；需要精确匹配请改用 css 或 pw 链';

describe('SUBSTRING_KINDS：6 种子串匹配 kind（方案 §3.4）', () => {
  it('恰好 6 种，逐项与方案的表一致', () => {
    expect([...SUBSTRING_KINDS].sort()).toEqual(
      ['alttext', 'label', 'placeholder', 'role', 'text', 'title'],
    );
  });

  it('不含 css / xpath / pw / testid（这四种不是子串匹配）', () => {
    for (const kind of ['css', 'xpath', 'pw', 'testid']) {
      expect(SUBSTRING_KINDS as readonly string[]).not.toContain(kind);
    }
  });
});

describe('生成物文件头注释（契约 ADR-3 决策 3，逐字）', () => {
  it('任何页面都带这一行，且只出现一次', () => {
    const r = generatePageObject({
      className: 'NotePage',
      baseUrl: 'https://example.com',
      pageName: '注释页',
      elements: [{ name: '按钮', locator: 'button', kind: 'role', roleName: '登录' }],
    });
    if (!r.ok) throw new Error(r.error);
    const content = r.files[0].content;
    expect(content).toContain(HEADER_NOTE);
    // 只出现一次：split 后恰好两段
    expect(content.split(HEADER_NOTE)).toHaveLength(2);
  });

  it('没有元素的页面也带（文件头是页面级的，不依赖元素）', () => {
    const r = generatePageObject({
      className: 'EmptyPage',
      baseUrl: 'https://example.com',
      pageName: '空页',
      elements: [],
    });
    if (!r.ok) throw new Error(r.error);
    expect(r.files[0].content).toContain(HEADER_NOTE);
  });
});
