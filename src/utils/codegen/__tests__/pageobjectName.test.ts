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
import fs from 'node:fs';
import path from 'node:path';

import { generatePageObject, effectiveAccessibleName, type PomElement } from '../pageobject';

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

/** 生成物 + 告警（既有 `methodNames` 只取名字，本批断言大量依赖 warnings） */
function genOf(elements: PomElement[], over: Record<string, unknown> = {}): {
  names: string[]; warnings: string[]; content: string;
} {
  const r = generatePageObject({
    className: 'ProbePage',
    baseUrl: 'https://x.example.com',
    pageName: '探针页',
    elements,
    ...over,
  });
  if (!r.ok) throw new Error(r.error);
  return {
    names: [...r.files[0].content.matchAll(/public Locator (\w+)\(\)/g)].map((m) => m[1]),
    warnings: r.warnings,
    content: r.files[0].content,
  };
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

/* ================================================================
   1.41.2（F1）· 本批 11 条命名链路条目
   ================================================================ */

describe('A-02：空元素名不再被字面量 element 劫持，落到 kind 名', () => {
  it("空名 + kind:'text' 且文本 locator 取不到词 → text（不是 element / element2）", () => {
    // locator 是纯符号：asciiTokens 取不到任何 token → 必须落 kind 名
    const { names, warnings, content } = genOf([
      { name: '', locator: '—', kind: 'text' },
    ]);
    expect(names).toEqual(['text']);
    // 注释里的展示名用占位，不再写空串
    expect(content).toContain('元素：(未命名)');
    // 退化是真退化，必须告警
    expect(warnings.join('\n')).toContain('推断不出语义');
  });

  it("空名 + kind:'text' 但文本本身有语义 → 走 kindTokens（证明不是「空名一律 kind 名」）", () => {
    expect(methodNames([{ name: '', locator: '确定', kind: 'text' }])).toEqual(['ok']);
    expect(methodNames([{ name: '', locator: 'div > div', kind: 'text' }])).toEqual(['divDiv']);
  });

  it("空名 + kind:'css' 且无 #id/.class/[attr=v] → css", () => {
    expect(methodNames([{ name: '', locator: 'div > div', kind: 'css' }])).toEqual(['css']);
  });

  it("空名但 css 有 #id → 走 kindTokens 得 x（证明不是「空名一律 kind 名」）", () => {
    expect(methodNames([{ name: '', locator: '#x', kind: 'css' }])).toEqual(['x']);
  });

  it('两条空名同类元素：kind 名 + 序号，且不谎报唯一（真连号就写连号）', () => {
    const { names, warnings } = genOf([
      { id: 'a', name: '', locator: '—', kind: 'text' },
      { id: 'b', name: '', locator: '–', kind: 'text' },
    ]);
    // 真连号：text / text2 —— 判据要求「输出与注释口径一致」，不是强行不连号；
    // 序号按 id 升序（a < b），输出仍按数组原序
    expect(names).toEqual(['text', 'text2']);
    expect(warnings.join('\n')).toContain('元素名重复');
  });
});

describe('A-04 / K-07：显式名先预占，后缀不跟表内位置走', () => {
  it('三条 [按钮, 按钮, 显式 button2] → button / button3 / button2（不出现 button22）', () => {
    const { names, warnings } = genOf([
      { name: '按钮', locator: '#a', kind: 'css' },
      { name: '按钮', locator: '#b', kind: 'css' },
      { name: '按钮', locator: '#c', kind: 'css', methodName: 'button2' },
    ]);
    expect(names).toEqual(['button', 'button3', 'button2']);
    expect(names).not.toContain('button22');
    // 只有被挤开的那一条产生重复告警（推断名之间撞名 → 「元素名重复」，与保留名无关）
    expect(warnings.filter((w) => w.includes('元素名重复'))).toHaveLength(1);
  });

  it('反序 [显式 button2, 按钮, 按钮] → button2 / button / button3', () => {
    expect(methodNames([
      { name: '按钮', locator: '#a', kind: 'css', methodName: 'button2' },
      { name: '按钮', locator: '#b', kind: 'css' },
      { name: '按钮', locator: '#c', kind: 'css' },
    ])).toEqual(['button2', 'button', 'button3']);
  });

  it('显式与推断撞名时显式赢', () => {
    expect(methodNames([
      { name: '按钮', locator: '#a', kind: 'css' },
      { name: 'x', locator: '#b', kind: 'css', methodName: 'button' },
    ])).toEqual(['button2', 'button']);
  });

  it('排列不变性：同一组元素任意排列，逐元素方法名完全相同（按 id 索引）', () => {
    const els: PomElement[] = [
      { id: 'e1', name: '按钮', locator: '#a', kind: 'css' },
      { id: 'e2', name: '按钮', locator: '#b', kind: 'css' },
      { id: 'e3', name: '按钮', locator: '#c', kind: 'css' },
    ];
    const idOf = (order: PomElement[]) => {
      const { names } = genOf(order);
      // names 按输出顺序（= 数组原序），映射回 id
      return order.map((el, i) => [el.id, names[i]] as const).sort();
    };
    const a = idOf(els);
    const b = idOf([els[2], els[0], els[1]]);
    const c = idOf([els[1], els[2], els[0]]);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });

  it('在数组中间插入一条 key 更大的重名元素 → 已有的逐字不变', () => {
    const base: PomElement[] = [
      { id: 'a', name: '按钮', locator: '#a', kind: 'css' },
      { id: 'b', name: '按钮', locator: '#b', kind: 'css' },
    ];
    expect(methodNames(base)).toEqual(['button', 'button2']);
    // 插到中间，id 'z' 码元最大 → 排在同组最后
    const after = methodNames([base[0], { id: 'z', name: '按钮', locator: '#z', kind: 'css' }, base[1]]);
    expect(after[0]).toBe('button');
    expect(after[1]).toBe('button3');
    expect(after[2]).toBe('button2');
  });

  it('插入 key 最小的同名元素 → 该组整体 +1（已知行为，锁住防顺手优化）', () => {
    const names = methodNames([
      { id: 'a', name: '按钮', locator: '#a', kind: 'css' },
      { id: '0', name: '按钮', locator: '#0', kind: 'css' },
      { id: 'b', name: '按钮', locator: '#b', kind: 'css' },
    ]);
    // '0' < 'a' < 'b' → 0 拿 button，a 拿 button2，b 拿 button3
    expect(names).toEqual(['button2', 'button', 'button3']);
  });

  it('缺 id 时按 name|locator 派生 key（同名同定位器用下标兜底，结果确定）', () => {
    const els: PomElement[] = [
      { name: '按钮', locator: '#a', kind: 'css' },
      { name: '按钮', locator: '#a', kind: 'css' },
    ];
    const forward = methodNames(els);
    const reversed = methodNames([els[1], els[0]]);
    expect(forward).toEqual(['button', 'button2']);
    expect(new Set(reversed)).toEqual(new Set(['button', 'button2']));
    expect(reversed).toEqual(['button', 'button2']);
  });

  it('显式 methodName 重复：第二个起加序号 + 一条显式重复告警', () => {
    const { names, warnings } = genOf([
      { id: 'a', name: '甲', locator: '#a', kind: 'css', methodName: 'dup' },
      { id: 'b', name: '乙', locator: '#b', kind: 'css', methodName: 'dup' },
    ]);
    // 按 id 升序：a 先占 dup、b 得 dup2；输出仍按数组原序
    expect(names).toEqual(['dup', 'dup2']);
    expect(warnings.join('\n')).toContain('显式方法名重复');
  });

  it('显式写保留名 open → open2 + 告警，生成物仍只有一个 public void open()', () => {
    const { names, warnings, content } = genOf([
      { name: 'x', locator: '#a', kind: 'css', methodName: 'open' },
    ]);
    expect(names).toEqual(['open2']);
    // R2-05 / A-10：撞保留名 ≠ 显式重复，已拆成独立文案（语义不能混）
    expect(warnings.join('\n')).toContain('保留名');
    expect((content.match(/public void open\(\)/g) || [])).toHaveLength(1);
  });

  it('输出方法体顺序 = 数组原序（只有名字受 key 影响）', () => {
    const { content } = genOf([
      { id: 'zz', name: '甲', locator: '#a', kind: 'css' },
      { id: 'aa', name: '乙', locator: '#b', kind: 'css' },
    ]);
    expect(content.indexOf('元素：甲')).toBeLessThan(content.indexOf('元素：乙'));
  });
});

describe('A-05：url 不再被当冲突名预占', () => {
  it("元素名 'url' → 方法名 url，warnings 里没有「元素名重复」", () => {
    const { names, warnings } = genOf([{ name: 'url', locator: '#u', kind: 'css' }]);
    expect(names).toEqual(['url']);
    expect(warnings.join('\n')).not.toContain('元素名重复');
    expect(warnings).toHaveLength(0);
  });

  it("同页另有元素名 'open' → open2 + 1 条告警（保留名仍生效）", () => {
    const { names, warnings } = genOf([
      { name: 'url', locator: '#u', kind: 'css' },
      { name: 'open', locator: '#o', kind: 'css' },
    ]);
    expect(names).toEqual(['url', 'open2']);
    // R2-05 / A-10：推断名撞保留名走「保留名」文案，不再报成「元素名重复」
    expect(warnings.filter((w) => w.includes('保留名'))).toHaveLength(1);
  });
});

describe('A-07 / K-09：单字词「行」「列」命中后原串仍有残余就丢弃该词', () => {
  it('「行为日志」不再得到 row* 系列', () => {
    const name = one({ name: '行为日志', locator: 'div.log', kind: 'css' });
    expect(name).not.toMatch(/^row/);
    expect(name).not.toBe('row');
  });

  it('「执行记录」「银行账号」同样不吃 row / col', () => {
    for (const n of ['执行记录', '银行账号']) {
      expect(one({ name: n, locator: 'div.x', kind: 'css' })).not.toMatch(/^(row|col)/);
    }
  });

  it('「表格行」仍得到 tableRow 系（正文命中不误伤）', () => {
    expect(one({ name: '表格行', locator: 'div.tr', kind: 'css' })).toBe('tableRow');
  });

  it('「行」单独出现仍得到 row（整串就是那个词）', () => {
    expect(one({ name: '行', locator: 'div.tr', kind: 'css' })).toBe('row');
  });

  it('「列」单独 / 「列」在末尾（首行首列）仍可用', () => {
    expect(one({ name: '列', locator: 'div.td', kind: 'css' })).toBe('col');
    expect(one({ name: '首列', locator: 'div.td', kind: 'css' })).toContain('col');
  });
});

describe('K-06：同类兜底元素的输出与注释口径一致（不谎报唯一）', () => {
  it('两条无词可推的 text 元素 → text / text2，注释如实说退化而非唯一', () => {
    const { names, warnings, content } = genOf([
      { id: 'a', name: '𠮷', locator: '𠮷', kind: 'text' },
      { id: 'b', name: '𠮷𠮷', locator: '𠮷𠮷', kind: 'text' },
    ]);
    expect(names).toEqual(['text', 'text2']);
    const deg = warnings.find((w) => w.includes('推断不出语义'));
    expect(deg).toBeDefined();
    // 判据：注释与本文件的告警都不出现「唯一 / 不会连号」这类谎报
    expect(deg as string).not.toContain('唯一');
    expect(content).not.toContain('不会连号');
    expect(content).not.toContain('天然唯一');
  });

  it('源码注释里不再声称「三者在同一份文件里天然唯一，不会连号」', () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src', 'utils', 'codegen', 'pageobject.ts'), 'utf8',
    );
    expect(src).not.toContain('天然唯一，不会连号');
  });
});

describe('K-08：超长名截断压 warning，4 字节字符不多吃预算', () => {
  it('>200 码元的名字截断时压一条 warning（不静默）', () => {
    const long = 'a'.repeat(240);
    const { warnings } = genOf([{ name: long, locator: '#a', kind: 'css' }]);
    expect(warnings.some((w) => w.includes('截断') || w.includes('过长'))).toBe(true);
  });

  it('恰好 200 码元不告警（边界不过敏）', () => {
    const { warnings } = genOf([{ name: 'a'.repeat(200), locator: '#b', kind: 'css' }]);
    expect(warnings.some((w) => w.includes('截断') || w.includes('过长'))).toBe(false);
  });

  it('4 字节字符（𠮷）按码元计数，不吃额外预算', () => {
    // 𠮷 是 1 个码元（surrogate pair 算 2 个 UTF-16 单元），这里用「嵌在 ASCII 词表串里」的形态
    const name = '登录' + '\u{20BB7}'.repeat(50) + '按钮';
    const { warnings } = genOf([{ name, locator: '#c', kind: 'css' }]);
    // 102 码元 < 200：不截断、不告警
    expect(warnings.some((w) => w.includes('截断') || w.includes('过长'))).toBe(false);
  });

  it('超长名的生成物仍合法（能拿到方法名）', () => {
    const { names } = genOf([{ name: 'a'.repeat(240), locator: '#a', kind: 'css' }]);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^[A-Za-z_$][A-Za-z0-9_$]*$/);
    // 不许生成 240 字符的巨型方法名
    expect(names[0].length).toBeLessThanOrEqual(200);
  });
});

describe('A-11：有效可访问名三处同源（roleName || displayName）', () => {
  it('effectiveAccessibleName：roleName 优先，trim 后为空退 displayName', () => {
    expect(effectiveAccessibleName({ name: '登录按钮', locator: 'button', kind: 'role', roleName: '登录' })).toBe('登录');
    expect(effectiveAccessibleName({ name: '登录按钮', locator: 'button', kind: 'role', roleName: '' })).toBe('登录按钮');
    expect(effectiveAccessibleName({ name: '登录按钮', locator: 'button', kind: 'role', roleName: '   ' })).toBe('登录按钮');
    expect(effectiveAccessibleName({ name: '登录按钮', locator: 'button', kind: 'role' })).toBe('登录按钮');
  });

  it('role 且 roleName 为空 → 取名按 displayName（loginButton，不是 role/button）', () => {
    expect(one({ name: '登录按钮', locator: 'button', kind: 'role', roleName: '' })).toBe('loginButton');
  });

  it('三处同源：setName / 注释 name= / 方法名来自同一个有效可访问名', () => {
    const { names, content } = genOf([
      { name: '登录按钮', locator: 'button', kind: 'role', roleName: '' },
    ]);
    expect(names).toEqual(['loginButton']);
    expect(content).toContain('setName("登录按钮")');
    expect(content).toContain('name=登录按钮');
  });

  it('roleName 非空时三处都取 roleName（不被 displayName 抢）', () => {
    const { names, content } = genOf([
      { name: '登录按钮', locator: 'button', kind: 'role', roleName: '登录' },
    ]);
    expect(names).toEqual(['loginButton']);
    expect(content).toContain('setName("登录")');
    expect(content).toContain('name=登录');
  });
});

describe('A-13：xpath 带谓词也能抽末段语义', () => {
  it('//div[@id="login"] → login', () => {
    expect(one({ name: '控件', locator: '//div[@id="login"]', kind: 'xpath' })).toBe('login');
  });

  it("//section[@class='panel'] → panel", () => {
    expect(one({ name: '控件', locator: "//section[@class='panel']", kind: 'xpath' })).toBe('panel');
  });

  it('//button[.//span] 这类无末段名 → 退回 kind 名 xpath', () => {
    expect(one({ name: '𠮷', locator: '//button[.//span]', kind: 'xpath' })).toBe('xpath');
  });

  it('既有形态不变：//table/tbody/tr → tr', () => {
    expect(one({ name: '控件', locator: '//table/tbody/tr', kind: 'xpath' })).toBe('tr');
  });
});

describe('K-10：pw 链取名（纯数字 / 转义引号 / 正则字面量）', () => {
  it("hasText: '共 20 条' 不产出纯数字方法名", () => {
    const name = one({
      name: '控件',
      locator: "page.getByRole('listitem').filter({ hasText: '共 20 条' })",
      kind: 'pw',
    });
    expect(name).not.toMatch(/^_?\d+$/);
    expect(name).toMatch(/[A-Za-z]/);
  });

  it("name: \"O'Reilly\" 能得到 oreilly", () => {
    expect(one({
      name: '控件',
      locator: "page.getByRole('heading', { name: \"O'Reilly\" })",
      kind: 'pw',
    })).toBe('oreilly');
  });

  it('hasText: /^全部$/ 参与取名（正则字面量也能取到值）', () => {
    expect(one({
      name: '控件',
      locator: 'page.getByRole(\'row\').filter({ hasText: /^全部$/ })',
      kind: 'pw',
    })).toBe('all');
  });

  it('链尾 last-match 优先（多个 hasText 时取最后一个）', () => {
    expect(one({
      name: '控件',
      locator: "page.getByRole('row').filter({ hasText: '甲' }).filter({ hasText: '保存' })",
      kind: 'pw',
    })).toBe('save');
  });
});

describe('SEC-03：敏感片段压 warning 且不改写生成物原串', () => {
  /*
   * ⚠️ 夹具取值一律用 **RFC 5737 文档保留段**（192.0.2.0/24 / 198.51.100.0/24 / 203.0.113.0/24），
   * 不用 RFC 1918 的私有网段（10/8、172.16/12、192.168/16）：
   * ① 它们是合成夹具，不该长得和真实内网地址一样（`scripts/check-privacy.js` 的门分不出两者）；
   * ② AGENTS.md 要求示例一律用保留地址。
   * SEC-03 的判据是「**任意 IPv4 形状**就压告警」（`IPV4_RE` 不区分网段），所以换段不影响用例意图。
   */
  it('元素名含 IPv4 → 压一条 warning，方法名/注释仍是原串派生', () => {
    const { names, warnings, content } = genOf([
      { name: '192.0.2.44 入口', locator: '#a', kind: 'css' },
    ]);
    expect(warnings.join('\n')).toContain('敏感');
    // 不改写：注释里仍是用户原串
    expect(content).toContain('元素：192.0.2.44 入口');
    expect(names).toHaveLength(1);
  });

  it('定位器含 token= → 压 warning，定位器原样进生成物', () => {
    const { warnings, content } = genOf([
      { name: '接口', locator: 'a[href="/x?token=abc123"]', kind: 'css' },
    ]);
    expect(warnings.join('\n')).toContain('敏感');
    expect(content).toContain('a[href="/x?token=abc123"]');
  });

  it('长十六进制片段 → 压 warning', () => {
    const { warnings } = genOf([
      { name: '卡片', locator: '#c', kind: 'css' },
      { name: 'a3f5c9d1b7e24680', locator: '#d', kind: 'css' },
    ]);
    expect(warnings.join('\n')).toContain('敏感');
  });

  it('正常元素名不误报', () => {
    const { warnings } = genOf([{ name: '登录按钮', locator: '#login', kind: 'css' }]);
    expect(warnings.join('\n')).not.toContain('敏感');
  });

  it('SEC-03 只提示、不改写：定位器字面量逐字保留', () => {
    const loc = 'https://198.51.100.5/api?token=deadbeef';
    const { content } = genOf([{ name: '接口', locator: loc, kind: 'css' }]);
    expect(content).toContain(`page.locator("${loc}")`);
  });
});


/* ================================================================
   1.41.2 补修（队长复核后新增）：R2-01 / R2-02 / R2-05 / R2-06 / R2-07 / SEC-R3-04 / SEC-R3-05
   ================================================================ */

describe('R2-02：显式 methodName 也走 finishBase（hasLetter 闸门 + 200 截断 + 截断告警）', () => {
  it('无字母的显式名「###」不静默变成 element / value，且必须压一条告警', () => {
    const { names, warnings } = genOf([
      { name: '账号', locator: '#account', kind: 'css', methodName: '###' },
    ]);
    // 回落元素名推断（account），不是无信息量且无告警的 element / value
    expect(names[0]).toBe('account');
    expect(names[0]).not.toMatch(/^(element|value)$/);
    expect(warnings.join('\n')).toContain('不含字母');
  });

  it('超长显式名（260 码元）→ 截断到 200 码元 + 一条截断告警', () => {
    const { names, warnings } = genOf([
      { name: '账号', locator: '#account', kind: 'css', methodName: 'a'.repeat(260) },
    ]);
    expect(names[0].length).toBe(200);
    expect(warnings.join('\n')).toContain('已截断');
  });
});

describe('R2-05 / A-10：撞保留名与「显式方法名重复」是两条不同文案', () => {
  it('显式写保留名 open → 文案说「与生成器保留名冲突」，不说「重复」', () => {
    const { names, warnings } = genOf([
      { name: 'x', locator: '#a', kind: 'css', methodName: 'open' },
    ]);
    expect(names).toEqual(['open2']);
    const line = warnings.find((w) => w.includes('open2')) || '';
    expect(line).toContain('保留名');
    expect(line).not.toContain('重复');
  });

  it('两条都显式写 dup → 才是「显式方法名重复」', () => {
    const { warnings } = genOf([
      { id: 'a', name: '甲', locator: '#a', kind: 'css', methodName: 'dup' },
      { id: 'b', name: '乙', locator: '#b', kind: 'css', methodName: 'dup' },
    ]);
    const line = warnings.find((w) => w.includes('dup2')) || '';
    expect(line).toContain('显式方法名重复');
    expect(line).not.toContain('保留名');
  });

  it('推断名撞保留名 → 也说「保留名」，不说「元素名重复」', () => {
    const { names, warnings } = genOf([{ name: 'open', locator: '#o', kind: 'css' }]);
    expect(names).toEqual(['open2']);
    const line = warnings.find((w) => w.includes('open2')) || '';
    expect(line).toContain('保留名');
    expect(line).not.toContain('元素名重复');
  });
});

describe('R2-06：token 扫描预算不再静默丢尾部（499 字符 locator）', () => {
  it('499 字符 locator（494 个不可识别符号 + login）→ 尾部 token 仍被取到', () => {
    const locator = '·'.repeat(494) + 'login';
    expect(locator.length).toBe(499); // 未超过 500 的既有上限
    expect(one({ name: '', locator, kind: 'text' })).toBe('login');
  });
});

describe('R2-07：单字词残余判据统一为「后续不是 ASCII/数字且不是串尾」', () => {
  it('「行（」不得得到 row（后续是标点 → 单字不成词）', () => {
    const { names } = genOf([{ name: '行（', locator: 'div', kind: 'css' }]);
    expect(names[0]).not.toMatch(/^row/);
  });

  it('「行号」落 kind 名（已接受的退化：宁可退化也不误吃 row）', () => {
    expect(one({ name: '行号', locator: 'div', kind: 'css' })).toBe('css');
  });

  it('回归：「表格行」仍是 tableRow、「行」单独仍是 row', () => {
    expect(one({ name: '表格行', locator: 'div.x', kind: 'css' })).toBe('tableRow');
    expect(one({ name: '行', locator: 'div.x', kind: 'css' })).toBe('row');
  });
});

describe('R2-01：role 元素「元素名与 roleName 都为空」不得生成 setName("")', () => {
  it('{name:"", roleName:"", kind:"role"} → 无 setName("")，仍产出 getByRole(...)', () => {
    const { content } = genOf([{ name: '', locator: 'button', kind: 'role', roleName: '' }]);
    expect(content).not.toContain('setName("")');
    expect(content).toContain('page.getByRole(');
  });

  it('对照组：roleName 非空时照旧 setName(...)', () => {
    const { content } = genOf([{ name: '登录按钮', locator: 'button', kind: 'role', roleName: '登录' }]);
    expect(content).toContain('setName("登录")');
  });
});

describe('SEC-R3-04 / SEC-R3-05：warnSensitive 扩字段 + 文案脱敏（不带出原文）', () => {
  it('baseUrl 带 userinfo（https://us3r:pw@host/x）→ 压一条敏感告警，且文案不含原文片段', () => {
    const { warnings } = genOf(
      [{ name: '账号', locator: '#a', kind: 'css' }],
      { baseUrl: 'https://us3r:pw@host.example.com/x' },
    );
    const line = warnings.find((w) => w.includes('敏感')) || '';
    expect(line, 'baseUrl 的 userinfo 必须告警').toBeTruthy();
    expect(line).toContain('baseUrl');
    // SEC-R3-05：文案不得带出原文敏感片段
    expect(line).not.toContain('us3r');
    expect(line).not.toContain('pw@');
  });

  it('note / roleName 里的 IP 也压告警，且文案不带出地址原文', () => {
    const { warnings } = genOf([
      { name: '账号', locator: '#a', kind: 'css', roleName: 'r', note: '入口 192.0.2.44' },
    ]);
    const line = warnings.find((w) => w.includes('敏感')) || '';
    expect(line).toBeTruthy();
    expect(line).toContain('note');
    expect(line).not.toContain('192.0.2.44');
  });

  it('干净输入不误报', () => {
    const { warnings } = genOf([{ name: '登录按钮', locator: '#login', kind: 'css', note: '正常备注' }]);
    expect(warnings.join('\n')).not.toContain('敏感');
  });
});
