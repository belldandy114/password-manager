package pages;

import com.microsoft.playwright.Locator;
import com.microsoft.playwright.Page;
import com.microsoft.playwright.options.AriaRole;

// 注意：role 定位按 Playwright 默认（子串、忽略大小写）匹配，可能多命中；需要精确匹配请改用 css 或 pw 链

/**
 * RoleNamePage：角色样例页 的 Page Object（由「测试中台」从元素库生成）。
 *
 * <p>用法：
 * <pre>
 * RoleNamePage page = new RoleNamePage(playwrightPage);
 * page.open();
 * page.loginButton().click();
 * </pre>
 */
public class RoleNamePage {
    private static final String DEFAULT_BASE_URL = "https://role.example.com/login";
    private final Page page;

    public RoleNamePage(Page page) {
        this.page = page;
    }

    /** 打开页面（baseUrl 由生成时填写，改地址只改这一处） */
    public void open() {
        page.navigate(DEFAULT_BASE_URL);
    }
    public void open(String url) {
        page.navigate(url);
    }

    /** 元素：登录按钮（role=button name=登录） */
    public Locator loginButton() {
        return page.getByRole(AriaRole.BUTTON, new Page.GetByRoleOptions().setName("登录"));
    }
}
