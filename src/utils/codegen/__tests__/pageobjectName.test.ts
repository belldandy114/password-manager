/**
 * 1.41.0（F2 / F3）· 元素名 → 方法名：中文名不再掉成 `element` / `element2` / `element3`。
 *
 * 真机缺陷原文（docs/证据-元素库-probe/pom-output.md，8 元素登录页）：
 *   element() / element2() / element3() / element4() / pageGetByRoleListitemFilterHasText()
 * —— 一份 POM 里半数是这种名字，等于没命名；用户的原话是「POM 不符合要求」。
 *
 * 这条链的优先级是契约，不是实现细节，所以逐级都有断言：
 *   `methodName` → 元素名（ASCII 或中文词表）→ 按 kind 从定位器 / 可访问名取 → `element`
 */
import { describe, it, expect } from 'vitest';

import { generatePageObject, type PomElement } from '../pageobject';

/** 生成物里所有 `public Locator xxx()` 的方法名，按出现顺序 */
function methodNames(elements: PomElement[], over: Record<string, unknown> = {}): string[] {
  const r = generatePageObject({
    className: 'ProbePage',
    baseUrl: 'https://x.example.com',
    pageName: '探针页',
    elements,
    ...over,
  });
  if (!r.ok) throw new Error(r.error);
  return [...r.files[0].content.matchAll(/public Locator (\w+)\(\)/g)].map((m) => m[1]);
}

function one(el: PomElement): string {
  const names = methodNames([el]);
  expect(names).toHaveLength(1);
  return names[0];
}

describe('中文元素名 → 词表方法名', () => {
  const cases: Array<[string, PomElement]> = [
    ['登录按钮', { name: '登录按钮', locator: 'button', kind: 'role', roleName: '登录' }],
    ['账号输入框', { name: '账号输入框', locator: '#account', kind: 'css' }],
    ['密码输入框', { name: '密码输入框', locator: '#password', kind: 'css' }],
    ['记住我', { name: '记住我', locator: '记住登录状态', kind: 'text' }],
    ['邮箱占位', { name: '邮箱占位', locator: '请输入邮箱', kind: 'placeholder' }],
    ['忘记密码链接', { name: '忘记密码链接', locator: '忘记密码？', kind: 'label' }],
    ['验证码图片', { name: '验证码图片', locator: 'captcha', kind: 'testid' }],
    ['搜索框', { name: '搜索框', locator: '#q', kind: 'css' }],
    ['保存按钮', { name: '保存按钮', locator: '保存', kind: 'text' }],
    ['用户列表', { name: '用户列表', locator: 'table', kind: 'role', roleName: '用户列表' }],
  ];

  for (const [label, el] of cases) {
    it(`「${label}」→ 可读标识符（不是 element）`, () => {
      const name = one(el);
      expect(name).not.toMatch(/^element\d*$/);
      // 必须是合法 Java 标识符：ASCII、非数字开头、非关键字
      expect(name).toMatch(/^[A-Za-z_$][A-Za-z0-9_$]*$/);
    });
  }

  it('逐条锁死具体取值（顺序即语义，改词表必须先改这里）', () => {
    expect(one({ name: '登录按钮', locator: 'button', kind: 'role', roleName: '登录' })).toBe('loginButton');
    expect(one({ name: '账号输入框', locator: '#account', kind: 'css' })).toBe('accountInput');
    expect(one({ name: '密码输入框', locator: '#password', kind: 'css' })).toBe('passwordInput');
    expect(one({ name: '记住我', locator: '记住登录状态', kind: 'text' })).toBe('rememberMe');
    expect(one({ name: '忘记密码链接', locator: '忘记密码？', kind: 'label' })).toBe('forgotPasswordLink');
    expect(one({ name: '验证码图片', locator: 'captcha', kind: 'testid' })).toBe('captchaImage');
    // 元素名已给足语义 → 不再把 role 的类型名（table）拼进来
    expect(one({ name: '用户列表', locator: 'table', kind: 'role', roleName: '用户列表' })).toBe('userList');
  });
});

describe('显式 methodName 永远优先（推断只补空位）', () => {
  it('给了 methodName 就用它，哪怕元素名是中文且词表能推', () => {
    expect(one({ name: '登录按钮', methodName: 'submitBtn', locator: 'button', kind: 'role', roleName: '登录' }))
      .toBe('submitBtn');
  });

  it('methodName 里的分隔符按 camelCase 归一', () => {
    expect(one({ name: 'x', methodName: 'submit_btn', locator: '#a', kind: 'css' })).toBe('submitBtn');
  });
});

describe('元素名给不出语义时按 kind 从结构位置取', () => {
  it('css：取 #id', () => {
    expect(one({ name: '控件', locator: '#user-name', kind: 'css' })).toBe('userName');
  });

  it('css：没有 id 就取 .class', () => {
    expect(one({ name: '控件', locator: '.btn-submit', kind: 'css' })).toBe('btnSubmit');
  });

  it('testid：取归一后的值（两种填法同一个名字）', () => {
    expect(one({ name: '控件', locator: 'captcha', kind: 'testid' })).toBe('captcha');
    expect(one({ name: '控件', locator: '[data-testid="captcha"]', kind: 'testid' })).toBe('captcha');
  });

  it('xpath：取末段', () => {
    expect(one({ name: '控件', locator: '//table/tbody/tr', kind: 'xpath' })).toBe('tr');
  });

  it('role：可访问名优先，其次角色', () => {
    expect(one({ name: '控件', locator: 'button', kind: 'role', roleName: '登录' })).toBe('loginButton');
  });
});

describe('pw 链不再生成「整条链名」', () => {
  /*
   * F3 的真机缺陷：`page.getByRole('listitem').filter({ hasText: '人事档案' })`
   * 曾是 `pageGetByRoleListitemFilterHasText()` —— 长到没法读，也不含用户语言。
   * 现在的取法是「链尾最像用户意图的那一段」。
   */
  it('hasText 里的值是中文词表未覆盖 → 退到角色名', () => {
    const name = one({
      name: '控件',
      locator: "page.getByRole('listitem').filter({ hasText: '人事档案' })",
      kind: 'pw',
    });
    expect(name).toBe('listitem');
    expect(name).not.toMatch(/^pageGetByRole/);
    expect(name.length).toBeLessThan(24);
  });

  it('hasText 的值能进词表 → 用值（「人事档案列表」里只有「列表」进表）', () => {
    expect(one({
      name: '控件',
      locator: "page.getByRole('row').filter({ hasText: '人事档案列表' })",
      kind: 'pw',
    })).toBe('list');
  });

  it('pw 链给不出语义 → 按 kind 命名（1.41.1：不再退成 element）', () => {
    expect(one({ name: '𠮷', locator: 'page.locator("𠮷")', kind: 'pw' })).toBe('pw');
  });
});

describe('1.41.1 · 含数字 / 夹杂 ASCII 的中文名（评审 K-01 / A-01 回归）', () => {
  /*
   * 这两个形态是**最常见的真实命名**（「登录2」「账号输入框1」），而 1.41.0 在两个独立角色那里
   * 被同时抓到：`hasAscii` 的字符集含 0-9 → 判成「有 ASCII」→ 走 camelCase →
   * 而 camelCase 的切词是 `[^A-Za-z0-9$]+`，中文被整段丢掉，只剩数字 → 方法名 `_2` / `_1`。
   *
   * 修法是删掉那一级闸门，统一走 asciiTokens（它本来就同时吃 ASCII 与中文词表）。
   */
  it('「登录2」→ login2（不再是 _2）', () => {
    expect(one({ name: '登录2', locator: '#a', kind: 'css' })).toBe('login2');
  });

  it('「账号输入框1」→ accountInput1', () => {
    expect(one({ name: '账号输入框1', locator: '#b', kind: 'css' })).toBe('accountInput1');
  });

  it('「登录button」→ loginButton（中文不再被整段丢掉）', () => {
    expect(one({ name: '登录button', locator: '#c', kind: 'css' })).toBe('loginButton');
  });

  it('元素名只有一个数字时，不产出 `_2` 这种纯数字标识符', () => {
    const n = one({ name: '2', locator: '#d', kind: 'css' });
    expect(n).not.toMatch(/^_?\d+$/);
    expect(n).toMatch(/[A-Za-z]/);
  });

  it('英文名结果不变（删掉那一级不影响既有用例）', () => {
    expect(one({ name: 'Username', locator: '#user', kind: 'css' })).toBe('username');
    expect(one({ name: 'SearchBox', locator: '#search', kind: 'css' })).toBe('searchBox');
  });
});

describe('重名与回归', () => {
  it('同名元素自动加序号（既有行为不变）', () => {
    const names = methodNames([
      { name: '按钮', locator: '#a', kind: 'css' },
      { name: '按钮', locator: '#b', kind: 'css' },
    ]);
    expect(names).toEqual(['button', 'button2']);
  });

  it('英文元素名行为不变（不许因为词表而改老用例）', () => {
    expect(one({ name: 'Username', locator: '#user', kind: 'css' })).toBe('username');
    expect(one({ name: 'SearchBox', locator: '#search', kind: 'css' })).toBe('searchBox');
  });

  it('与 page 冲突的名字仍被占位（既有约束不变）', () => {
    expect(one({ name: 'page', locator: '#a', kind: 'css' })).toBe('page2');
  });
});
