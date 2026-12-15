/**
 * 生成代码静态体检（F3）守卫测试。
 *
 * 体检模块只有一个失败方向是致命：**误报**。所以每条规则都配「正例 + 反例」，
 * 反例专门挑容易误报的场景：注释/字符串里的假代码、`getByText("中文")`、合法的 `div span`、
 * 正常使用 frame、短 sleep 不超阈值、嵌套块里的遮蔽声明……
 * 另外钉死契约：永远返回数组、不改入参、排序稳定、对真实生成器产物零误报。
 */
import { describe, it, expect } from 'vitest';
import {
  lintGeneratedCode,
  RULE_IDS,
  RULE_LABELS,
  type LintFile,
} from '../codegen/codeLint';
import { generatePageObject } from '../codegen/pageobject';
import { generateRestAssured } from '../codegen/restassured';
import { generatePojo } from '../codegen/pojo';

const lines = (...ls: string[]) => ls.join('\n');
const ids = (r: Array<{ ruleId: string }>) => r.map((f) => f.ruleId);

/** 造一条合法的 ImportedRequest（字段与 collectionImport.ts 一致，避免测试里漏字段） */
function req(name: string, method: string, url: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    group: '',
    method,
    url,
    headers: '',
    body: '',
    bodyType: 'none' as const,
    rawContentType: '',
    ...extra,
  };
}

function wrapTest(body: string): string {
  return lines(
    'package com.test;',
    '',
    'public class T {',
    '    @Test',
    '    public void testX() {',
    body,
    '    }',
    '}',
  );
}

describe('契约：返回结构 / 容错 / 确定性', () => {
  it('规则清单含上游 Java 规则，并带中文展示名', () => {
    for (const id of [
      'selector-shape',
      'frame-unused',
      'assert-tautology',
      'empty-body',
      'sleep-abuse',
      'step-count-mismatch',
      'dup-var',
      'assert-before-request',
    ]) {
      expect(RULE_IDS).toContain(id);
      expect((RULE_LABELS as Record<string, string>)[id]).toBeTruthy();
    }
    expect(RULE_IDS).toContain('testid-shape');
    // 明确下线的规则不出现
    expect(RULE_IDS as readonly string[]).not.toContain('pom-frame-mix');
    expect(RULE_IDS as readonly string[]).not.toContain('undefined-var');
  });

  it('脏入参一律退化成 [] 且不抛', () => {
    expect(lintGeneratedCode(null as unknown as LintFile[])).toEqual([]);
    expect(lintGeneratedCode(undefined as unknown as LintFile[])).toEqual([]);
    expect(lintGeneratedCode('oops' as unknown as LintFile[])).toEqual([]);
    expect(lintGeneratedCode([])).toEqual([]);
    expect(lintGeneratedCode([{ name: 'A.java', content: '' }])).toEqual([]);
    expect(lintGeneratedCode([{ name: 'A.java', content: '   \n\t\n' }])).toEqual([]);
    expect(lintGeneratedCode([{ name: 'A.java', content: null }])).toEqual([]);
    expect(lintGeneratedCode([{ name: 'A.java', content: 123 }])).toEqual([]);
    expect(lintGeneratedCode([null as unknown as LintFile])).toEqual([]);
    expect(lintGeneratedCode([{ name: 'A.java', content: wrapTest('        page.locator("2444");') }], 'oops' as never)).toHaveLength(1);
  });

  it('结果字段完整、line 非负整数、message/hint 是中文', () => {
    const r = lintGeneratedCode([{ name: 'src/T.java', content: wrapTest('        page.locator("2444");') }]);
    expect(r).toHaveLength(1);
    const f = r[0];
    expect(Object.keys(f).sort()).toEqual(['file', 'hint', 'line', 'message', 'ruleId', 'severity']);
    expect(f.file).toBe('src/T.java');
    expect(f.ruleId).toBe('selector-shape');
    expect(f.severity).toBe('high');
    expect(Number.isInteger(f.line) && f.line >= 0).toBe(true);
    expect(f.message.length).toBeGreaterThan(8);
    expect(/[\u4e00-\u9fff]/.test(f.message)).toBe(true);
    expect(/[\u4e00-\u9fff]/.test(f.hint)).toBe(true);
  });

  it('按 file → line → ruleId 排序，且不改入参', () => {
    const files: LintFile[] = [
      { name: 'B.java', content: wrapTest('        Thread.sleep(5000);\n        page.locator("2444");') },
      { name: 'A.java', content: wrapTest('        page.locator("登录按钮");') },
    ];
    const snap = JSON.stringify(files);
    const r = lintGeneratedCode(files);
    expect(JSON.stringify(files)).toBe(snap);
    expect(r.map((f) => f.file)).toEqual(['A.java', 'B.java', 'B.java']);
    expect(r[1].line <= r[2].line).toBe(true);
    expect(lintGeneratedCode(files)).toEqual(r);
    // 兼容 GeneratedFile 的 path 字段
    expect(lintGeneratedCode([{ path: 'X.java', content: wrapTest('        page.locator("2444");') }])[0].file).toBe('X.java');
  });
});

describe('真实生成器产物：零误报', () => {
  it('Page Object（含中文文本定位 / xpath / role / testid / pw 链）→ 0 条', () => {
    const r = generatePageObject({
      className: 'LoginPage',
      baseUrl: 'https://example.com/login',
      pageName: '登录页',
      elements: [
        { name: '登录按钮', locator: '#login', kind: 'css' },
        { name: '账号框', locator: '//input[@name="user"]', kind: 'xpath' },
        { name: '提示文案', locator: '登录成功', kind: 'text' },
        { name: '提交', locator: 'button', kind: 'role', roleName: '提交' },
        { name: '标题', locator: 'Welcome', kind: 'title' },
        { name: '验证码', locator: '[data-testid="captcha"]', kind: 'testid' },
        { name: '搜索', locator: 'page.getByPlaceholder("搜索").filter({ hasText: "全部" })', kind: 'pw' },
      ],
      waitPolicy: 'load',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const files = r.files.map((f) => ({ name: f.path, content: f.content }));
    expect(lintGeneratedCode(files)).toEqual([]);
  });

  it('RestAssured（多接口 + 请求体 + 后置）→ 0 条', () => {
    const r = generateRestAssured({
      className: 'PetTest',
      baseUrl: 'https://example.com',
      requests: [
        req('新建宠物', 'POST', 'https://example.com/api/pet', { body: '{"name":"dog"}', bodyType: 'json' }),
        req('查宠物', 'GET', 'https://example.com/api/pet/1', { headers: 'Accept: application/json' }),
        req('清理', 'DELETE', 'https://example.com/api/pet/1'),
      ],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const files = r.files.map((f) => ({ name: f.path, content: f.content }));
    expect(lintGeneratedCode(files)).toEqual([]);
  });

  it('POJO（含嵌套类 / 注解 / getter）→ 0 条', () => {
    const r = generatePojo({
      rootName: 'Order',
      json: JSON.stringify({
        id: 1,
        order_no: 'A-1',
        amount: 12.5,
        ok: true,
        tags: ['a'],
        user: { id: 2, name: 'x' },
      }),
      lombok: false,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const files = r.files.map((f) => ({ name: f.path, content: f.content }));
    expect(lintGeneratedCode(files)).toEqual([]);
  });

  it('项目真实坑：多个带请求体的 @BeforeEach 前置会拼出重复 String body，dup-var 抓住', () => {
    const r = generateRestAssured({
      className: 'FlowTest',
      baseUrl: 'https://example.com',
      requests: [
        req('登录', 'POST', 'https://example.com/api/login', { body: '{"u":"a"}', bodyType: 'json', stage: 'before' }),
        req('建单', 'POST', 'https://example.com/api/order', { body: '{"x":1}', bodyType: 'json', stage: 'before' }),
        req('查询', 'GET', 'https://example.com/api/order/1'),
      ],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const main = r.files.find((f) => f.path.endsWith('FlowTest.java'))!;
    const found = lintGeneratedCode([{ name: main.path, content: main.content }]);
    expect(found.some((f) => f.ruleId === 'dup-var' && f.message.includes('body'))).toBe(true);
  });
});

describe('selector-shape', () => {
  it('纯数字定位器：少写 # 的典型 bug 被抓到', () => {
    const r = lintGeneratedCode([{ name: 'T.java', content: wrapTest('        page.locator("2444");') }]);
    expect(ids(r)).toEqual(['selector-shape']);
    expect(r[0].severity).toBe('high');
    expect(r[0].line).toBe(6);
    expect(r[0].hint).toContain('#2444');
  });

  it('frameLocator 里填中文名称（不带任何选择器记号）被抓到', () => {
    const code = lines(
      'class T {',
      '    void x(Page page) {',
      '        FrameLocator frame = page.frameLocator("支付框");',
      '        frame.locator("#ok").click();',
      '    }',
      '}',
    );
    const r = lintGeneratedCode([{ name: 'T.java', content: code }]);
    expect(r.some((f) => f.ruleId === 'selector-shape' && f.line === 3)).toBe(true);
    expect(r.find((f) => f.ruleId === 'selector-shape')!.hint).toContain('getByText');
  });

  it('反例：合法选择器 / getByText 中文 / 带拼接 / 注释 / 字符串里的假代码都不报', () => {
    const code = lines(
      'class T {',
      '    void x(Page page) {',
      '        page.locator("div span");',
      '        page.locator("#login");',
      '        page.locator(".btn-primary");',
      '        page.locator("xpath=//div[@id=\'x\']");',
      '        page.locator("text=登录");',
      '        page.getByText("登录按钮");',
      '        page.locator("2444" + id);',
      '        // page.locator("2444") 注释里的示例不算',
      '        /* page.frameLocator("中文") */',
      '        String demo = "page.locator(\\"2444\\")";',
      '    }',
      '}',
    );
    expect(lintGeneratedCode([{ name: 'T.java', content: code }])).toEqual([]);
  });
});

describe('testid-shape（本项目新增）', () => {
  it('getByTestId 里填 [data-testid="..."] 选择器 → 报', () => {
    const code = wrapTest('        page.getByTestId("[data-testid=\\"captcha\\"]");');
    const r = lintGeneratedCode([{ name: 'T.java', content: code }]);
    expect(ids(r)).toEqual(['testid-shape']);
    expect(r[0].severity).toBe('high');
    expect(r[0].message).toContain('data-testid');
  });

  it('反例：只填属性值 / # 前缀 / 普通字符串 / 注释与字符串内不报', () => {
    const code = wrapTest(
      lines(
        '        page.getByTestId("captcha");',
        '        page.getByTestId("login-btn");',
        '        page.getByTestId("#captcha");',
        '        // page.getByTestId("[data-testid=\\"x\\"]")',
        '        String s = "page.getByTestId(\\"[data-testid=x]\\")";',
      ),
    );
    expect(lintGeneratedCode([{ name: 'T.java', content: code }])).toEqual([]);
  });
});

describe('frame-unused', () => {
  it('声明了 FrameLocator 但后面没有任何 frame. 用法 → 报', () => {
    const code = lines(
      'class T {',
      '    void x(Page page) {',
      '        FrameLocator frame = page.frameLocator("iframe#pay");',
      '        page.locator("#ok").click();',
      '    }',
      '}',
    );
    const r = lintGeneratedCode([{ name: 'T.java', content: code }]);
    expect(ids(r)).toEqual(['frame-unused']);
    expect(r[0].line).toBe(3);
    expect(r[0].message).toContain('frame');
  });

  it('正常用法不报；注释/字符串里出现 frame. 不算使用', () => {
    const ok = lines(
      'class T {',
      '    void x(Page page) {',
      '        FrameLocator frame = page.frameLocator("iframe#pay");',
      '        frame.locator("#user").fill("admin");',
      '    }',
      '}',
    );
    expect(lintGeneratedCode([{ name: 'T.java', content: ok }])).toEqual([]);

    const fakeUse = lines(
      'class T {',
      '    void x(Page page) {',
      '        FrameLocator frame = page.frameLocator("iframe#pay");',
      '        // frame.locator("#user").fill("admin");',
      '        String s = "frame.locator(\\"#user\\")";',
      '    }',
      '}',
    );
    const r = lintGeneratedCode([{ name: 'T.java', content: fakeUse }]);
    expect(ids(r)).toEqual(['frame-unused']);
  });
});

describe('assert-tautology', () => {
  it('assertEquals(x, x) / assertTrue(true) / assertFalse(false) / assertNotNull(new X()) 都报', () => {
    const code = wrapTest(
      lines(
        '        assertEquals(resp.code, resp.code);',
        '        assertTrue(true);',
        '        assertFalse(false);',
        '        assertNotNull(new User());',
        '        assertNotNull(new java.util.ArrayList<String>());',
      ),
    );
    const r = lintGeneratedCode([{ name: 'T.java', content: code }]);
    expect(r.filter((f) => f.ruleId === 'assert-tautology')).toHaveLength(5);
    expect(r.every((f) => f.severity === 'high')).toBe(true);
  });

  it('assertEquals("a", "a") 字面量自比也报', () => {
    const code = wrapTest('        assertEquals("登录成功", "登录成功");');
    expect(ids(lintGeneratedCode([{ name: 'T.java', content: code }]))).toEqual(['assert-tautology']);
  });

  it('反例：正常断言 / 注释 / 字符串里的假断言不报', () => {
    const code = wrapTest(
      lines(
        '        assertEquals(resp.code, 200);',
        '        assertEquals(resp.body, expected);',
        '        assertTrue(resp.ok());',
        '        assertFalse(list.isEmpty());',
        '        assertNotNull(resp);',
        '        // assertTrue(true);',
        '        String demo = "assertTrue(true) assertEquals(x, x)";',
      ),
    );
    expect(lintGeneratedCode([{ name: 'T.java', content: code }])).toEqual([]);
  });
});

describe('empty-body', () => {
  it('@Test 方法体只有注释 → 报，行号指向方法声明行', () => {
    const code = lines(
      'public class T {',
      '',
      '    @Test',
      '    public void testNothing() {',
      '        // TODO 补步骤',
      '    }',
      '}',
    );
    const r = lintGeneratedCode([{ name: 'T.java', content: code }]);
    expect(ids(r)).toEqual(['empty-body']);
    expect(r[0].line).toBe(4);
    expect(r[0].severity).toBe('mid');
  });

  it('JUnit 5 @BeforeEach / @AfterEach 空方法体同样报', () => {
    const code = lines(
      'class T {',
      '    @BeforeEach',
      '    void setUp() {',
      '    }',
      '    @AfterEach',
      '    void tearDown() { }',
      '}',
    );
    const r = lintGeneratedCode([{ name: 'T.java', content: code }]);
    expect(r.filter((f) => f.ruleId === 'empty-body')).toHaveLength(2);
  });

  it('反例：有代码不报；普通（无注解）方法不报；注释里的 @Test 不报', () => {
    const code = lines(
      'class T {',
      '    @Test',
      '    public void ok() {',
      '        page.locator("#a");',
      '    }',
      '    public void helper() {',
      '    }',
      '    // @Test',
      '    // public void commented() {',
      '    // }',
      '    /* @BeforeEach void x() {} */',
      '}',
    );
    expect(lintGeneratedCode([{ name: 'T.java', content: code }])).toEqual([]);
  });
});

describe('sleep-abuse', () => {
  it('单次 ≥3000ms 报 mid；带 L 后缀也能识别', () => {
    const r = lintGeneratedCode([{ name: 'T.java', content: wrapTest('        Thread.sleep(5000);\n        Thread.sleep(3000L);') }]);
    expect(r.filter((f) => f.ruleId === 'sleep-abuse')).toHaveLength(2);
    expect(r.every((f) => f.severity === 'mid')).toBe(true);
  });

  it('超过 2 处短等待报 low；≤2 处不报', () => {
    const many = wrapTest(
      lines('        Thread.sleep(500);', '        page.waitForTimeout(800);', '        Thread.sleep(100);'),
    );
    const r = lintGeneratedCode([{ name: 'T.java', content: many }]);
    expect(r.filter((f) => f.ruleId === 'sleep-abuse')).toHaveLength(3);
    expect(r.every((f) => f.severity === 'low')).toBe(true);

    const two = wrapTest('        Thread.sleep(500);\n        page.waitForTimeout(800);');
    expect(lintGeneratedCode([{ name: 'T.java', content: two }])).toEqual([]);
  });

  it('反例：条件等待 / 注释 / 字符串里的 sleep 不报', () => {
    const code = wrapTest(
      lines(
        '        page.waitForLoadState();',
        '        // Thread.sleep(9000);',
        '        String demo = "Thread.sleep(9000)";',
      ),
    );
    expect(lintGeneratedCode([{ name: 'T.java', content: code }])).toEqual([]);
  });
});

describe('step-count-mismatch', () => {
  const withSteps = lines(
    'class T {',
    '    @Test',
    '    public void t() {',
    '        // 1. 打开页面',
    '        page.navigate("/a");',
    '        // 2. 点按钮',
    '        page.locator("#b").click();',
    '    }',
    '}',
  );

  it('勾了 3 步、代码里只有 2 个步骤注释 → 报，行号指向 @Test', () => {
    const r = lintGeneratedCode([{ name: 'T.java', content: withSteps }], { steps: [1, 2, 3], pageName: '登录页' });
    expect(ids(r)).toEqual(['step-count-mismatch']);
    expect(r[0].line).toBe(2);
    expect(r[0].message).toContain('3');
    expect(r[0].message).toContain('2');
    expect(r[0].message).toContain('登录页');
  });

  it('未传 steps / steps 非数组 / 代码里没有步骤注释 → 不跑（不猜）', () => {
    expect(lintGeneratedCode([{ name: 'T.java', content: withSteps }])).toEqual([]);
    expect(lintGeneratedCode([{ name: 'T.java', content: withSteps }], { steps: 'oops' })).toEqual([]);
    expect(lintGeneratedCode([{ name: 'T.java', content: withSteps }], { steps: [1, 2] })).toEqual([]);
    expect(lintGeneratedCode([{ name: 'T.java', content: wrapTest('        page.navigate("/a");') }], { steps: [1, 2] })).toEqual([]);
  });
});

describe('dup-var', () => {
  it('同一方法顶层重复声明同名变量 → 报第二次声明', () => {
    const code = wrapTest('        String body = "a";\n        int n = 1;\n        String body = "b";');
    const r = lintGeneratedCode([{ name: 'T.java', content: code }]);
    expect(ids(r)).toEqual(['dup-var']);
    expect(r[0].line).toBe(8);
    expect(r[0].message).toContain('body');
  });

  it('反例：嵌套块里的同名变量（合法遮蔽）不报', () => {
    const code = wrapTest(
      lines(
        '        String x = "a";',
        '        if (ok) {',
        '            String x = "b";',
        '        }',
        '        for (int i = 0; i < 2; i++) {',
        '            int i = 3;',
        '        }',
      ),
    );
    expect(lintGeneratedCode([{ name: 'T.java', content: code }])).toEqual([]);
  });

  it('反例：不同名 / 类字段 / 非注解方法不报', () => {
    const code = lines(
      'class T {',
      '    private String body;',
      '    @Test',
      '    public void a() {',
      '        String body = "x";',
      '    }',
      '    public void helper() {',
      '        String body = "y";',
      '        String body = "z";',
      '    }',
      '}',
    );
    expect(lintGeneratedCode([{ name: 'T.java', content: code }])).toEqual([]);
  });
});

describe('assert-before-request', () => {
  it('断言写在 navigate / given 之前 → 报在断言行', () => {
    const code = wrapTest('        assertEquals(1, 1);\n        page.navigate("/a");');
    const r = lintGeneratedCode([{ name: 'T.java', content: code }]);
    expect(r.some((f) => f.ruleId === 'assert-before-request')).toBe(true);
    const hit = r.find((f) => f.ruleId === 'assert-before-request')!;
    expect(hit.line).toBe(6);
    expect(hit.message).toContain('第 7 行');
  });

  it('反例：先请求后断言不报；import 里的 given 不算动作', () => {
    const ok = wrapTest(
      lines(
        '        given().when().get("/a").then().statusCode(200);',
        '        assertEquals(resp.code, 200);',
      ),
    );
    expect(lintGeneratedCode([{ name: 'T.java', content: ok }])).toEqual([]);

    const imports = lines(
      'import static io.restassured.RestAssured.given;',
      'class T {',
      '    @Test',
      '    public void t() {',
      '        assertEquals(resp.code, 200);',
      '        given().when().get("/a");',
      '    }',
      '}',
    );
    const r = lintGeneratedCode([{ name: 'T.java', content: imports }]);
    expect(r.filter((f) => f.ruleId === 'assert-before-request')).toHaveLength(1);
    // import 行（第 1 行）里的 given 不能被当成动作，动作行应是第 6 行
    expect(r.find((f) => f.ruleId === 'assert-before-request')!.message).toContain('第 6 行');

    // 只有 import 里的 given、正文没有动作 → 不报
    const onlyImport = lines(
      'import static io.restassured.RestAssured.given;',
      'class T {',
      '    @Test',
      '    public void t() {',
      '        assertEquals(resp.code, 200);',
      '    }',
      '}',
    );
    expect(lintGeneratedCode([{ name: 'T.java', content: onlyImport }])).toEqual([]);
  });
});
