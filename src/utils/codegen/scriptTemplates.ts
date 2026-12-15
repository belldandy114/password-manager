/**
 * 内置 Java 测试骨架模板（纯数据 + 纯函数，可单测；不引任何依赖）。
 *
 * 参考上游 test-tool `shared/scriptTemplates.js` + `ScriptTemplatesDrawer`：那边是 JMeter
 * Groovy 片段 + antd 抽屉，本项目契约只出 Java、不引新依赖，所以只保留「按目标选模板 →
 * 看骨架 → 点一下填入配置」这条交互，模板数据单独成模块、界面层薄薄一层。
 *
 * 模板只提供**骨架代码与默认配置**：点「填入配置并打开」把 defaults 灌进对应页签的输入框，
 * 真正生成仍走既有纯函数（restassured / pageobject / pojo），不改生成契约。
 */

import type { CodeTargetKey } from './targets';

export interface TemplateDefaults {
  className?: string;
  packageName?: string;
  baseUrl?: string;
}

export interface ScriptTemplate {
  id: string;
  title: string;
  desc: string;
  /** 归属目标（决定填进哪个页签） */
  targetKey: CodeTargetKey;
  category: string;
  /** Java 骨架预览（只读展示 / 复制，不自动写盘） */
  code: string;
  /** 点「填入配置」时灌进目标页签的默认值 */
  defaults: TemplateDefaults;
}

export interface TemplateCategory {
  key: string;
  label: string;
}

export const TEMPLATE_CATEGORIES: readonly TemplateCategory[] = [
  { key: 'api', label: '接口测试' },
  { key: 'page', label: '页面对象' },
  { key: 'model', label: '数据模型' },
  { key: 'assert', label: '断言片段' },
];

/** RestAssured CRUD 骨架 */
const CRUD_CODE = [
  'package api;',
  '',
  'import io.restassured.RestAssured;',
  'import io.restassured.http.ContentType;',
  'import org.junit.jupiter.api.BeforeEach;',
  'import org.junit.jupiter.api.Test;',
  '',
  'import static io.restassured.RestAssured.given;',
  'import static org.hamcrest.Matchers.*;',
  '',
  'public class CrudApiTest {',
  '    @BeforeEach',
  '    void setUp() {',
  '        RestAssured.baseURI = System.getProperty("baseUrl", "https://api.example.com");',
  '    }',
  '',
  '    @Test',
  '    void listItems() {',
  '        given().accept(ContentType.JSON)',
  '            .when().get("/items")',
  '            .then().statusCode(200).body("size()", greaterThan(0));',
  '    }',
  '',
  '    @Test',
  '    void createItem() {',
  '        given().contentType(ContentType.JSON).body("{\\"name\\":\\"demo\\"}")',
  '            .when().post("/items")',
  '            .then().statusCode(201);',
  '    }',
  '}',
].join('\n');

/** Playwright POM 骨架 */
const POM_CODE = [
  '// Playwright Page Object 骨架',
  'package pages;',
  '',
  'import com.microsoft.playwright.Page;',
  'import com.microsoft.playwright.Locator;',
  '',
  'public class LoginPage {',
  '    private final Page page;',
  '    private final Locator userInput;',
  '    private final Locator loginBtn;',
  '',
  '    public LoginPage(Page page) {',
  '        this.page = page;',
  '        this.userInput = page.locator("#username");',
  '        this.loginBtn = page.getByRole("button", new Page.GetByRoleOptions().setName("登录"));',
  '    }',
  '',
  '    public void login(String user, String pwd) {',
  '        page.navigate("/login");',
  '        userInput.fill(user);',
  '        page.locator("#password").fill(pwd);',
  '        loginBtn.click();',
  '    }',
  '}',
].join('\n');

/** Lombok POJO 骨架 */
const POJO_CODE = [
  'package model;',
  '',
  'import lombok.Data;',
  '',
  '@Data',
  'public class ApiResponse {',
  '    private int code;',
  '    private String message;',
  '    private Object data;',
  '}',
].join('\n');

/** 常用断言片段（只留积木覆盖不到的手写片段示例） */
const ASSERT_CODE = [
  '// 接口返回值断言示例（粘进 @Test 的请求 then() 之后）',
  '.then()',
  '    .statusCode(200)',
  '    .body("code", equalTo(0))',
  '    .body("list.size()", greaterThan(0));',
  '',
  '// 页面元素断言示例',
  ' assertThat(page.locator(".toast").isVisible()).isTrue();',
].join('\n');

/** 内置模板集合（数组顺序 = 抽屉展示顺序） */
export const TEMPLATES: readonly ScriptTemplate[] = [
  {
    id: 'restassured-crud',
    title: 'REST Assured CRUD',
    desc: '一套 GET / POST 的 @Test 骨架，含 baseUrl 归一化与 JSON 断言',
    targetKey: 'java-restassured',
    category: 'api',
    code: CRUD_CODE,
    defaults: { className: 'CrudApiTest', packageName: 'api', baseUrl: 'https://api.example.com' },
  },
  {
    id: 'restassured-assert',
    title: '接口 + 页面断言片段',
    desc: '状态码 / 字段值 / 元素可见的常用断言示例',
    targetKey: 'java-restassured',
    category: 'assert',
    code: ASSERT_CODE,
    defaults: { className: 'AssertionExamples', packageName: 'api' },
  },
  {
    id: 'playwright-pom',
    title: 'Playwright POM',
    desc: '一个带构造器与 login() 的 Page Object 骨架',
    targetKey: 'java-playwright-pom',
    category: 'page',
    code: POM_CODE,
    defaults: { className: 'LoginPage', packageName: 'pages', baseUrl: 'https://example.com/login' },
  },
  {
    id: 'lombok-pojo',
    title: 'Lombok POJO',
    desc: '@Data 标注的数据类骨架（code / message / data）',
    targetKey: 'java-pojo',
    category: 'model',
    code: POJO_CODE,
    defaults: { className: 'ApiResponse', packageName: 'model' },
  },
];

/** 按目标过滤模板（纯函数；脏入参返回空数组，不抛） */
export function templatesForTarget(targetKey: string, list: readonly ScriptTemplate[] = TEMPLATES): ScriptTemplate[] {
  if (!Array.isArray(list)) return [];
  return list.filter((t) => !!t && t.targetKey === targetKey);
}

/**
 * 组合过滤：按目标 + 关键词（标题/描述/分类）筛选。
 * 关键词 trim 后为空 = 不过滤；大小写不敏感。
 */
export function filterTemplates(
  list: readonly ScriptTemplate[],
  opts: { targetKey?: string; query?: string } = {},
): ScriptTemplate[] {
  if (!Array.isArray(list)) return [];
  const q = String(opts.query ?? '').trim().toLowerCase();
  return list.filter((t) => {
    if (!t) return false;
    if (opts.targetKey && t.targetKey !== opts.targetKey) return false;
    if (!q) return true;
    return [t.title, t.desc, t.category, t.id].some((s) => String(s || '').toLowerCase().includes(q));
  });
}

/** 分类 key → 中文名（未知分类回退到 key 本身） */
export function categoryLabelOf(key: string): string {
  return TEMPLATE_CATEGORIES.find((c) => c.key === key)?.label || key;
}
