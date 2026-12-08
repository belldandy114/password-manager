# 元素库 → POM 生成真机产出

## 生成错误横幅
（无）

## 元素表行（innerText）
-  css 选择器 xpath 可见文本 角色（role） Playwright 链（原样存） label 文本 placeholder 文本 alt 文本 title 属性 dat
-  css 选择器 xpath 可见文本 角色（role） Playwright 链（原样存） label 文本 placeholder 文本 alt 文本 title 属性 dat
-  css 选择器 xpath 可见文本 角色（role） Playwright 链（原样存） label 文本 placeholder 文本 alt 文本 title 属性 dat
-  css 选择器 xpath 可见文本 角色（role） Playwright 链（原样存） label 文本 placeholder 文本 alt 文本 title 属性 dat
-  css 选择器 xpath 可见文本 角色（role） Playwright 链（原样存） label 文本 placeholder 文本 alt 文本 title 属性 dat
-  css 选择器 xpath 可见文本 角色（role） Playwright 链（原样存） label 文本 placeholder 文本 alt 文本 title 属性 dat
-  css 选择器 xpath 可见文本 角色（role） Playwright 链（原样存） label 文本 placeholder 文本 alt 文本 title 属性 dat
-  css 选择器 xpath 可见文本 角色（role） Playwright 链（原样存） label 文本 placeholder 文本 alt 文本 title 属性 dat
-  css 选择器 xpath 可见文本 角色（role） Playwright 链（原样存） label 文本 placeholder 文本 alt 文本 title 属性 dat

## 生成物文本块
- <pre class="tb-pre dev-code"> len=2106: 1package pages;23import com.microsoft.playwright.Locator;4import com.microsoft.playwright.Page;5import com.microsoft.playwright.options.AriaRole;67// 注意：role 定位按 Playwright 默认（子串、忽略大小写）匹配，可能多命中；需要精确匹配

## 抓到的 Java 正文
```java
package pages;
2
3
import com.microsoft.playwright.Locator;
4
import com.microsoft.playwright.Page;
5
import com.microsoft.playwright.options.AriaRole;
6
7
// 注意：role 定位按 Playwright 默认（子串、忽略大小写）匹配，可能多命中；需要精确匹配请改用 css 或 pw 链
8
9
/**
10
 * LoginPage：登录页 的 Page Object（由「测试中台」从元素库生成）。
11
 *
12
 * <p>用法：
13
 * <pre>
14
 * LoginPage page = new LoginPage(playwrightPage);
15
 * page.open();
16
 * page.accountInput().click();
17
 * </pre>
18
 */
19
public class LoginPage {
20
    private static final String DEFAULT_BASE_URL = "https://example.com/login";
21
    private final Page page;
22
23
    public LoginPage(Page page) {
24
        this.page = page;
25
    }
26
27
    /** 打开页面（baseUrl 由生成时填写，改地址只改这一处） */
28
    public void open() {
29
        page.navigate(DEFAULT_BASE_URL);
30
    }
31
    public void open(String url) {
32
        page.navigate(url);
33
    }
34
35
    /** 元素：账号输入框（css=#account） */
36
    public Locator accountInput() {
37
        return page.locator("#account");
38
    }
39
40
    /** 元素：密码输入框（css=#password） */
41
    public Locator passwordInput() {
42
        return page.locator("#password");
43
    }
44
45
    /** 元素：登录按钮（role=button name=登录） */
46
    public Locator loginButton() {
47
        return page.getByRole(AriaRole.BUTTON, new Page.GetByRoleOptions().setName("登录"));
48
    }
49
50
    /** 元素：记住我（text=记住登录状态） */
51
    public Locator rememberMe() {
52
        return page.getByText("记住登录状态");
53
    }
54
55
    /** 元素：邮箱占位（placeholder=请输入企业邮箱） */
56
    public Locator email() {
57
        return page.getByPlaceholder("请输入企业邮箱");
58
    }
59
60
    /** 元素：忘记密码链接（label=忘记密码） */
61
    public Locator forgotPasswordLink() {
62
        return page.getByLabel("忘记密码");
63
    }
64
65
    /** 元素：验证码图片（testid=[data-testid="captcha"]） */
66
    public Locator captchaImage() {
67
        return page.getByTestId("captcha");
68
    }
69
70
    /** 元素：提示文案（title=请先阅读协议） */
71
    public Locator hintText() {
72
        return page.getByTitle("请先阅读协议");
73
    }
74
75
    /** 元素：带过滤链（pw=page.getByRole('listitem').filter({ hasText: '人事档案' })） */
76
    public Locator listitem() {
77
        return page.getByRole(AriaRole.LISTITEM).filter(new Locator.FilterOptions().setHasText("人事档案"));
78
    }
79
}
80
未编译验证
生成物没有走本机 javac，能打开不等于能编译（golden 通过 ≠ 编译通过，[C-106]）。
复制此文件
保存此文件
src/test/java/pages/LoginPage.java
```