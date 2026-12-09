/**
 * C3（借鉴清单 P1）·「命中多个 → 收窄到第 n 个」的建议生成。
 *
 * 守的是两件事：
 *   ① 拼出来的链**必须是 Playwright 原生语法**（不引入上游的 `|nth=0` 私有后缀，见借鉴清单 D3）；
 *   ② 拼不出来时**返回 null**（面板不显示建议），绝不吐一句连自己都解析不了的链。
 */
import { describe, it, expect } from 'vitest';

import { narrowOptions, pwChainOf, suggestionForNth } from '../../components/codegen/hitSuggestion';
// 用主进程**真正的**解析器做交叉验证：建议必须能被点验/试跑解析，否则就是「点了也没用」
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { pwPlanOf } = require('../../../electron/hit-args.js');

describe('pwChainOf · 每种 kind 都能改写成 Playwright 链', () => {
  const cases: Array<[string, any, string]> = [
    ['css', { kind: 'css', locator: '#account' }, "page.locator('#account')"],
    ['xpath', { kind: 'xpath', locator: '//div[@id="x"]' }, 'page.locator(\'xpath=//div[@id="x"]\')'],
    ['text', { kind: 'text', locator: '忘记密码' }, "page.getByText('忘记密码')"],
    ['label', { kind: 'label', locator: '账号' }, "page.getByLabel('账号')"],
    ['placeholder', { kind: 'placeholder', locator: '请输入账号' }, "page.getByPlaceholder('请输入账号')"],
    ['testid', { kind: 'testid', locator: 'captcha' }, "page.getByTestId('captcha')"],
    ['alttext', { kind: 'alttext', locator: '验证码' }, "page.getByAltText('验证码')"],
    ['title', { kind: 'title', locator: '提示' }, "page.getByTitle('提示')"],
    ['role', { kind: 'role', locator: 'button', role: '登录' }, "page.getByRole('button', { name: '登录' })"],
    // 已经是 pw 就原样返回（不要包一层 page.locator(...) 把它废掉）
    ['pw', { kind: 'pw', locator: "page.getByRole('listitem').filter({ hasText: '人事' })" }, "page.getByRole('listitem').filter({ hasText: '人事' })"],
  ];

  it.each(cases)('%s', (_label, el, want) => {
    expect(pwChainOf(el)).toBe(want);
  });

  it('拼出来的链**都能被点验解析**（不是一句看着像的话）', () => {
    for (const [, el] of cases) {
      const chain = pwChainOf(el);
      expect(chain, JSON.stringify(el)).not.toBe('');
      expect(pwPlanOf(chain).ok, chain).toBe(true);
    }
  });

  it('定位器为空 / 未知 kind / 两个引号都有 → 空串（面板据此不显示建议）', () => {
    expect(pwChainOf({ kind: 'css', locator: '   ' })).toBe('');
    expect(pwChainOf({ kind: 'shadow', locator: '#a' } as never)).toBe('');
    expect(pwChainOf({ kind: 'css', locator: `[data-x="a'b"]` })).toBe('');
    // role 缺可访问名 → 生成不出（getByRole 必须有名字，否则语义变了）
    expect(pwChainOf({ kind: 'role', locator: 'button', role: '  ' })).toBe('');
  });

  it('值里有单引号时改用双引号（仍然是合法链）', () => {
    const chain = pwChainOf({ kind: 'text', locator: "don't save" });
    expect(chain).toBe('page.getByText("don\'t save")');
    expect(pwPlanOf(chain).ok).toBe(true);
  });
});

describe('suggestionForNth · 收窄到第 n 个', () => {
  it('css → pw + .nth(n)，且能被解析', () => {
    const s = suggestionForNth({ kind: 'css', locator: '.row' }, 2);
    expect(s).toEqual({ kind: 'pw', locator: "page.locator('.row').nth(2)" });
    expect(pwPlanOf(s!.locator).ok).toBe(true);
  });

  it('重复点建议不会叠成 .nth(0).nth(2)', () => {
    const first = suggestionForNth({ kind: 'css', locator: '.row' }, 0)!;
    const second = suggestionForNth({ kind: first.kind, locator: first.locator }, 2)!;
    expect(second.locator).toBe("page.locator('.row').nth(2)");
  });

  it('原链尾巴是 first()/last() 时先摘掉再补 nth', () => {
    expect(suggestionForNth({ kind: 'pw', locator: "page.locator('.row').first()" }, 1)!.locator)
      .toBe("page.locator('.row').nth(1)");
  });

  it('非法序号 / 生成不出链 → null', () => {
    expect(suggestionForNth({ kind: 'css', locator: '.row' }, -1)).toBe(null);
    expect(suggestionForNth({ kind: 'css', locator: '.row' }, Number.NaN)).toBe(null);
    expect(suggestionForNth({ kind: 'shadow', locator: '.row' } as never, 0)).toBe(null);
  });
});

describe('narrowOptions · 一排按钮的序号', () => {
  it('命中 3 个 → 0/1/2；命中 30 个 → 只给前 5 个', () => {
    expect(narrowOptions(3)).toEqual([0, 1, 2]);
    expect(narrowOptions(30)).toEqual([0, 1, 2, 3, 4]);
    expect(narrowOptions(0)).toEqual([]);
    expect(narrowOptions(1)).toEqual([0]);
  });
});
