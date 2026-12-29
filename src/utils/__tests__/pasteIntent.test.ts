import { describe, it, expect } from 'vitest';
import { detectPaste, convertTimestampText, normalizeUrlForMatch } from '../pasteIntent';

const LOG = [
  '2026-11-13 14:20:31 INFO  应用启动完成',
  '2026-11-13 14:20:32 ERROR java.lang.NullPointerException: user is null',
  '\tat com.foo.UserService.load(UserService.java:42)',
].join('\n');

describe('detectPaste / url', () => {
  it('带协议的地址', () => {
    expect(detectPaste('https://zentao.example.com/bug-browse-58.html').kind).toBe('url');
  });

  it('裸域名加端口与路径', () => {
    expect(detectPaste('192.0.2.10:8080/health').kind).toBe('url');
    expect(detectPaste('demo.example.com').kind).toBe('url');
  });

  it('一句话里夹着地址不算', () => {
    expect(detectPaste('看这个 https://example.com 有问题').kind).toBe('unknown');
  });
});

describe('detectPaste / json', () => {
  it('对象与数组', () => {
    expect(detectPaste('{"a":1,"b":[2,3]}').kind).toBe('json');
    expect(detectPaste('[{"id":1},{"id":2}]').kind).toBe('json');
  });

  it('看起来像但解析失败的不算', () => {
    expect(detectPaste('{a:1, b:2}').kind).toBe('unknown');
  });

  it('普通数字不当作 JSON', () => {
    expect(detectPaste('12345').kind).toBe('unknown');
  });
});

describe('detectPaste / sql', () => {
  it('常见语句', () => {
    expect(detectPaste('select id, name from student where id = 1').kind).toBe('sql');
    expect(detectPaste('INSERT INTO t (a) VALUES (1)').kind).toBe('sql');
    expect(detectPaste('WITH x AS (SELECT 1) SELECT * FROM x').kind).toBe('sql');
  });

  it('带前导注释也能识别', () => {
    expect(detectPaste('-- 查学生\nselect * from student').kind).toBe('sql');
  });

  it('以 select 开头的英文句子不算（单词边界）', () => {
    expect(detectPaste('selected files are ready').kind).toBe('unknown');
  });
});

describe('detectPaste / log', () => {
  it('多行带时间戳与级别', () => {
    expect(detectPaste(LOG).kind).toBe('log');
  });

  it('多行带异常与堆栈（没有时间戳）', () => {
    const t = ['TypeError: x is not a function', '    at foo (a.js:1:1)', '    at bar (b.js:2:2)'].join('\n');
    expect(detectPaste(t).kind).toBe('log');
  });

  it('只有一行 ERROR 不算日志', () => {
    expect(detectPaste('ERROR 数据库连接失败').kind).toBe('unknown');
  });

  it('普通多行文本不算', () => {
    expect(detectPaste('第一行\n第二行\n第三行').kind).toBe('unknown');
  });
});

describe('detectPaste / 其它', () => {
  it('JWT', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abc123DEF';
    expect(detectPaste(jwt).kind).toBe('jwt');
  });

  it('空内容', () => {
    const r = detectPaste('   ');
    expect(r.kind).toBe('unknown');
    expect(r.chars).toBe(0);
  });

  it('给出摘要与行数', () => {
    const r = detectPaste(LOG);
    expect(r.lines).toBe(3);
    expect(r.chars).toBeGreaterThan(50);
    expect(r.preview).toContain('NullPointerException');
  });
});

describe('detectPaste / 智能类型识别与时间戳转换', () => {
  it('10 位秒级 / 13 位毫秒级时间戳自动识别并展开转换', () => {
    expect(detectPaste('1700000000').kind).toBe('timestamp');
    expect(detectPaste('1700000000000').kind).toBe('timestamp');
    const conv = convertTimestampText('1700000000');
    expect(conv.find(c => c.label === '秒级时间戳')?.value).toBe('1700000000');
    expect(conv.find(c => c.label === '毫秒级时间戳')?.value).toBe('1700000000000');
    expect(conv.find(c => c.label === 'UTC / ISO 8601')?.value).toBe('2023-11-14T22:13:20.000Z');
    expect(conv.find(c => c.label === '本地时间')?.value).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it('日期时间字符串也能识别并转成时间戳', () => {
    expect(detectPaste('2026-12-28 16:30:00').kind).toBe('datetime');
    const conv = convertTimestampText('2026-12-28 16:30:00');
    expect(conv.find(c => c.label === '秒级时间戳')?.value).toMatch(/^\d{10}$/);
    expect(conv.find(c => c.label === '毫秒级时间戳')?.value).toMatch(/^\d{13}$/);
  });

  it('手机号 / 身份证 / 邮箱 / IP / MAC / UUID / 银行卡号', () => {
    expect(detectPaste('13800138000').kind).toBe('phone');
    expect(detectPaste('11010519491231002X').kind).toBe('idcard');
    expect(detectPaste('tester@example.com').kind).toBe('email');
    expect(detectPaste('192.0.2.10').kind).toBe('ip');
    expect(detectPaste('00:1A:2B:3C:4D:5E').kind).toBe('mac');
    expect(detectPaste('550e8400-e29b-41d4-a716-446655440000').kind).toBe('uuid');
    expect(detectPaste('4111111111111111').kind).toBe('bankcard');
    expect(detectPaste('13800138000').hint).toContain('手机号');
  });

  it('网址比对归一化：大小写 / 尾斜杠 / 协议差异不影响匹配', () => {
    expect(normalizeUrlForMatch('https://Example.com/path/')).toBe('https://example.com/path');
    expect(normalizeUrlForMatch('example.com/path')).toBe('http://example.com/path');
    expect(normalizeUrlForMatch('https://example.com/path?x=1')).toBe('https://example.com/path?x=1');
  });
});
