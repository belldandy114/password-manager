// @vitest-environment jsdom
/**
 * Markdown 渲染（F5）：保留项目原有周报语法与类名，补齐安全的能力
 * （围栏代码块 / 表格 / 链接白名单 / 斜体删除线 / 分隔线），并锁死 XSS 反例。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { renderMarkdown, isSafeLinkUrl, dateFromName, weekdayOf, weekNoOf } from '../markdown';

afterEach(() => cleanup());

function renderMd(md: string): HTMLElement {
  const { container } = render(<div>{renderMarkdown(md)}</div>);
  return container;
}

describe('周报原有语法与类名保持不变', () => {
  it('标题 / 整行加粗小节标题 / 列表 / 中文子编号 / 引用 / 段落', () => {
    const c = renderMd(
      [
        '# 本周概览',
        '## 二级标题',
        '### 三级标题',
        '**一、本周完成**',
        '',
        '正文一段',
        '1. 第一项',
        '2. 第二项',
        '- 无序项',
        '（1）子项',
        '> 引用内容',
      ].join('\n'),
    );
    const hs = Array.from(c.querySelectorAll('.md-h')) as HTMLElement[];
    expect(hs.map((h) => h.tagName)).toEqual(['H3', 'H3', 'H4', 'H4']);
    expect(hs[3].textContent).toBe('一、本周完成');
    expect(c.querySelector('.md-p')?.textContent).toBe('正文一段');
    // 原有行为：连续列表项归入同一个列表（首项为有序 → ol），中文子编号带 .sub
    expect(c.querySelectorAll('ol.md-list li.md-li')).toHaveLength(4);
    expect(c.querySelector('ol.md-list li.md-li.sub')?.textContent).toBe('子项');
    expect(c.querySelector('blockquote.md-quote')?.textContent).toBe('引用内容');

    // 空行隔开的无序列表独立成 ul
    const c2 = renderMd('- 甲\n- 乙');
    expect(c2.querySelectorAll('ul.md-list li.md-li')).toHaveLength(2);
  });

  it('行内加粗与行内代码（原有行为）', () => {
    const c = renderMd('这是 **重点** 和 `code()` 内容');
    const p = c.querySelector('.md-p') as HTMLElement;
    expect(p.querySelector('strong')?.textContent).toBe('重点');
    expect(p.querySelector('code')?.textContent).toBe('code()');
    expect(p.textContent).toBe('这是 重点 和 code() 内容');
  });

  it('pm-att 图片附件占位：保留 .md-img / data-att / alt，且不给 src', () => {
    const c = renderMd('![截图](pm-att:abc-123)');
    const img = c.querySelector('img.md-img') as HTMLImageElement;
    expect(img).toBeTruthy();
    expect(img.getAttribute('data-att')).toBe('abc-123');
    expect(img.getAttribute('alt')).toBe('截图');
    expect(img.getAttribute('src')).toBeNull();
  });

  it('行内支持的强调语法：斜体 / 删除线 / 转义，snake_case 不被误吃', () => {
    const c = renderMd('*斜体* ~~删除~~ \\*不是斜体\\* snake_case_name __粗__');
    const p = c.querySelector('.md-p') as HTMLElement;
    expect(p.querySelector('em')?.textContent).toBe('斜体');
    expect(p.querySelector('del')?.textContent).toBe('删除');
    expect(p.querySelector('strong')?.textContent).toBe('粗');
    expect(p.querySelectorAll('em')).toHaveLength(1); // snake_case_name 不产生 em
    expect(p.textContent).toContain('*不是斜体*');
    expect(p.textContent).toContain('snake_case_name');
  });
});

describe('围栏代码块', () => {
  it('```lang 渲染为 pre/code + language-xxx / data-lang，内部不解析 markdown', () => {
    const md = [
      '前面',
      '```java',
      '# 不是标题',
      '**不是粗体**',
      'page.locator("#a");',
      '```',
      '后面',
    ].join('\n');
    const c = renderMd(md);
    const pre = c.querySelector('pre.md-code') as HTMLElement;
    expect(pre).toBeTruthy();
    expect(pre.getAttribute('data-lang')).toBe('java');
    const code = pre.querySelector('code') as HTMLElement;
    expect(code.className).toBe('language-java');
    expect(code.textContent).toBe('# 不是标题\n**不是粗体**\npage.locator("#a");');
    expect(c.querySelectorAll('.md-h')).toHaveLength(0);
    expect(c.querySelectorAll('strong')).toHaveLength(0);
  });

  it('~~~ 围栏与未闭合围栏：未闭合时收下剩余全部内容，不丢字不抛错', () => {
    const c1 = renderMd('~~~sql\nselect 1;\n~~~');
    expect(c1.querySelector('pre.md-code code')?.textContent).toBe('select 1;');
    expect(c1.querySelector('pre.md-code')?.getAttribute('data-lang')).toBe('sql');

    const c2 = renderMd('```\n第一行\n第二行');
    expect(c2.querySelector('pre.md-code code')?.textContent).toBe('第一行\n第二行');
    expect(c2.querySelector('pre.md-code')?.getAttribute('data-lang')).toBeNull();
  });

  it('围栏语言标识做白名单清洗（不合法则不带 class）；代码块里的 pm-att 不当图片', () => {
    const c = renderMd('```java"onmouseover=1\nx\n```\n```\n![图](pm-att:abc)\n```');
    const pres = Array.from(c.querySelectorAll('pre.md-code')) as HTMLElement[];
    expect(pres[0].querySelector('code')?.className).toBe('');
    expect(pres[1].querySelector('img')).toBeNull();
    expect(pres[1].textContent).toContain('![图](pm-att:abc)');
  });
});

describe('表格', () => {
  it('GFM 管道表格：表头 / 行 / 对齐 / 转义竖线 / 列数对齐 / 行内语法', () => {
    const md = [
      '| 名称 | 数量 | 备注 |',
      '| :--- | ---: | :---: |',
      '| **甲** | 1 | a \\| b |',
      '| 乙 | 2 |',
      '| 丙 | 3 | 多 | 截掉 |',
    ].join('\n');
    const c = renderMd(md);
    const table = c.querySelector('table.md-table') as HTMLElement;
    expect(table).toBeTruthy();
    const ths = Array.from(table.querySelectorAll('th')) as HTMLElement[];
    expect(ths.map((x) => x.textContent)).toEqual(['名称', '数量', '备注']);
    expect(ths[0].style.textAlign).toBe('left');
    expect(ths[1].style.textAlign).toBe('right');
    expect(ths[2].style.textAlign).toBe('center');
    const rows = Array.from(table.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(3);
    expect(rows[0].querySelector('strong')?.textContent).toBe('甲');
    expect(rows[0].querySelectorAll('td')[2].textContent).toBe('a | b');
    // 缺列补空、多列截掉，列数始终等于表头
    expect(rows[1].querySelectorAll('td')).toHaveLength(3);
    expect(rows[1].querySelectorAll('td')[2].textContent).toBe('');
    expect(rows[2].querySelectorAll('td')).toHaveLength(3);
    expect(rows[2].textContent).not.toContain('截掉');
  });

  it('不是表格的行保持普通段落（列数与分隔行不一致 / 没有分隔行）', () => {
    const c1 = renderMd('a | b\n---');
    expect(c1.querySelector('table')).toBeNull();
    const c2 = renderMd('a | b\n普通行');
    expect(c2.querySelector('table')).toBeNull();
    expect(c2.querySelectorAll('.md-p')).toHaveLength(2);
  });
});

describe('分隔线 / 链接安全 / XSS', () => {
  it('--- / *** / ___ 渲染为 hr.md-hr；列表项不受影响', () => {
    const c = renderMd('---\n***\n___\n- 列表项');
    expect(c.querySelectorAll('hr.md-hr')).toHaveLength(3);
    expect(c.querySelector('li.md-li')?.textContent).toBe('列表项');
  });

  it('安全链接：http/https/mailto 生成 a，带 target=_blank 与 rel=noopener noreferrer', () => {
    const c = renderMd('[文档](https://example.com/a?b=1) [邮](mailto:a@example.com) [大写](HTTPS://example.com/x)');
    const as = Array.from(c.querySelectorAll('a')) as HTMLAnchorElement[];
    expect(as).toHaveLength(3);
    expect(as[0].getAttribute('href')).toBe('https://example.com/a?b=1');
    expect(as[1].getAttribute('href')).toBe('mailto:a@example.com');
    for (const a of as) {
      expect(a.getAttribute('target')).toBe('_blank');
      expect(a.getAttribute('rel')).toBe('noopener noreferrer');
    }
    expect(isSafeLinkUrl('https://example.com')).toBe(true);
    expect(isSafeLinkUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeLinkUrl('java\nscript:alert(1)')).toBe(false);
    expect(isSafeLinkUrl('/relative/path')).toBe(false);
  });

  it('危险协议 / 相对路径不生成 <a>，整段按纯文字显示', () => {
    const md = [
      '[js](javascript:alert(1))',
      '[data](data:text/html,<script>alert(1)</script>)',
      '[rel](/etc/passwd)',
      '[cap](JaVaScRiPt:alert(1))',
    ].join('\n');
    const c = renderMd(md);
    expect(c.querySelectorAll('a')).toHaveLength(0);
    expect(c.textContent).toContain('[js](javascript:alert(1))');
    expect(c.textContent).toContain('[rel](/etc/passwd)');
  });

  it('raw HTML 一律转义成文字，绝不生成脚本/元素（无 dangerouslySetInnerHTML）', () => {
    const md = [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(2)>',
      '**<b>粗体里的标签</b>**',
      '[x](https://example.com/"><script>alert(3)</script>)',
      '| <script>alert(4)</script> |',
      '| --- |',
      '| <iframe src=x> |',
    ].join('\n');
    const c = renderMd(md);
    expect(c.querySelector('script')).toBeNull();
    expect(c.querySelector('iframe')).toBeNull();
    expect(c.querySelector('b')).toBeNull();
    // 唯一允许的 img 是 markdown 图片附件（这里没有），raw img 只能是文字
    expect(c.querySelector('img')).toBeNull();
    expect(c.textContent).toContain('<script>alert(1)</script>');
    expect(c.textContent).toContain('<img src=x onerror=alert(2)>');
    expect(c.textContent).toContain('<b>粗体里的标签</b>');
  });

  it('任务列表按上游口径不做复选框，保持原样文字', () => {
    const c = renderMd('- [ ] 待办\n- [x] 已完成');
    expect(c.querySelector('input')).toBeNull();
    expect(c.textContent).toContain('[ ] 待办');
    expect(c.textContent).toContain('[x] 已完成');
  });
});

describe('既有工具函数（回归）', () => {
  it('dateFromName / weekdayOf / weekNoOf 保持可用', () => {
    expect(dateFromName('2026-06-18.md')).toBe('2026-06-18');
    expect(weekdayOf('2026-06-18')).toBe('周四');
    expect(weekNoOf('2026-01-01')).toBe(1);
    expect(weekNoOf('bad')).toBe(0);
  });
});
