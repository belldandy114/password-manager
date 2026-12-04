package pages;

import com.microsoft.playwright.Locator;
import com.microsoft.playwright.Page;

// 注意：role 定位按 Playwright 默认（子串、忽略大小写）匹配，可能多命中；需要精确匹配请改用 css 或 pw 链

/**
 * TestIdPage：testid 样例页 的 Page Object（由「测试中台」从元素库生成）。
 *
 * <p>用法：
 * <pre>
 * TestIdPage page = new TestIdPage(playwrightPage);
 * page.open();
 * page.submitBtn().click();
 * </pre>
 */
public class TestIdPage {
    private static final String DEFAULT_BASE_URL = "https://testid.example.com/form";
    private final Page page;

    public TestIdPage(Page page) {
        this.page = page;
    }

    /** 打开页面（baseUrl 由生成时填写，改地址只改这一处） */
    public void open() {
        page.navigate(DEFAULT_BASE_URL);
    }
    public void open(String url) {
        page.navigate(url);
    }

    /** 元素：提交按钮（testid=submit） */
    public Locator submitBtn() {
        return page.getByTestId("submit");
    }
}
