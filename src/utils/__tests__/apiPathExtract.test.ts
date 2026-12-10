import { describe, it, expect } from 'vitest';
import {
  REASONS,
  EXTRACTORS,
  extractApiPaths,
  normalizePath,
  summarizeApiPaths,
  MAX_PATHS_PER_FILE,
} from '../../../electron/api-path-extract.js';

/**
 * 接口覆盖取数（借鉴清单 A5）。
 *
 * 这批断言的重点是**误报控制**：取数一旦把 `application/json`、日志文案、注释掉的旧接口
 * 都当成接口路径，覆盖率数字就是编的，比没有这个功能更糟。
 * 所以每条规则都配正例 + 反例，反例覆盖「上游五类样本各自的坑」。
 */

const JAVA = 'src/main/java/demo/UserController.java';
const PY = 'tests/test_user.py';
const TS = 'src/api/user.ts';

/** 只取路径字符串 */
const paths = (text: string, file = JAVA): string[] =>
  extractApiPaths(text, file).paths.map((p) => p.path);

describe('A5 取数：五类规则', () => {
  it('spring：@*Mapping 里的路径，挡掉 produces/method 这类非路径字符串', () => {
    const src = [
      '@RestController',
      '@RequestMapping("/api/user")',
      'public class UserController {',
      '  @GetMapping("/api/user/list")',
      '  @PostMapping(value = "/api/user", produces = "application/json")',
      '  @PutMapping(path = "/api/user/{id}")',
      '}',
    ].join('\n');
    expect(paths(src)).toEqual(['/api/user', '/api/user/list', '/api/user', '/api/user/{id}']);
  });

  it('restassured：.get/.post 链式调用里的路径', () => {
    const src = [
      'given().when().get("/api/order/list").then().statusCode(200);',
      'given().body(b).when().post("/api/order").then();',
      'given().when().delete("/api/order/1");',
    ].join('\n');
    expect(paths(src)).toEqual(['/api/order/list', '/api/order', '/api/order/1']);
  });

  it('python：requests/session 的 .get 与 request("METHOD", url)', () => {
    const src = [
      'import requests',
      'requests.get("https://h/api/user/1")',
      'session.post("https://h/api/login")',
      'requests.request("GET", "https://h/api/report/daily")',
    ].join('\n');
    // 绝对 URL 削成路径：覆盖率比的是「哪个接口」，留域名会让同一接口算成两条
    expect(paths(src, PY)).toEqual(['/api/user/1', '/api/login', '/api/report/daily']);
  });

  it('doturl：.url("/x")', () => {
    expect(paths('spec.url("/api/item/list")')).toEqual(['/api/item/list']);
    // `.url(` 之外的写法（如 WebClient 的 `.uri(`）由 literal 兜底，不重复建规则
    expect(paths('webClient.get().uri("/api/x").retrieve()')).toEqual(['/api/x']);
  });

  it('literal：裸路径字面量兜底，但要求 ≥2 段', () => {
    const src = 'const a = "/api/health"; const b = "/x"; const c = "/";';
    expect(paths(src, TS)).toEqual(['/api/health']);
  });
});

describe('A5 取数：误报控制', () => {
  it('注释里的接口不算（// 与 /* */）', () => {
    const src = [
      '// 旧接口已下线：.get("/api/legacy/a")',
      '/* .get("/api/legacy/b") */',
      '.get("/api/keep")',
    ].join('\n');
    expect(paths(src)).toEqual(['/api/keep']);
  });

  it('python 的 # 注释也算注释', () => {
    expect(paths('# requests.get("https://h/api/old")\nrequests.get("https://h/api/new")', PY))
      .toEqual(['/api/new']);
  });

  it('字符串里的 // 不被当注释截断（URL 不被腰斩）', () => {
    expect(paths('requests.get("https://h/api/a")', PY)).toEqual(['/api/a']);
  });

  it('produces/consumes 的 MIME 串不进结果', () => {
    expect(paths('@PostMapping(value = "/api/x", consumes = "application/json")'))
      .toEqual(['/api/x']);
  });

  it('文档与配置不取数（.md/.json 等不在源码白名单里）', () => {
    expect(extractApiPaths('.get("/api/a")', 'README.md')).toEqual({ paths: [], reason: REASONS.EXT });
    expect(extractApiPaths('{"url": "/api/a"}', 'cfg.json')).toEqual({ paths: [], reason: REASONS.EXT });
  });

  it('压缩过的超长行不扫', () => {
    const long = '.get("/api/a")' + 'x'.repeat(2100);
    expect(extractApiPaths(long, TS)).toEqual({ paths: [], reason: REASONS.NO_PATH });
  });
});

describe('A5 取数：路径规范化', () => {
  it('查询串 / 片段 / 尾斜杠被去掉', () => {
    expect(normalizePath('/api/user/?page=1')).toEqual({ path: '/api/user', dynamic: false });
    expect(normalizePath('/api/user#top').path).toBe('/api/user');
  });

  it('动态拼接保留静态前缀并标 dynamic', () => {
    expect(normalizePath('/api/user/" + id')).toEqual({ path: '/api/user', dynamic: true });
    expect(normalizePath('/api/user/${id}')).toEqual({ path: '/api/user', dynamic: true });
  });

  it('相对路径不是接口（没有前导 /）', () => {
    expect(normalizePath('api/user').path).toBe('');
  });
});

describe('A5 取数：抽不到必须给原因', () => {
  it('no-path：读了但没有接口', () => {
    expect(extractApiPaths('const x = 1;', TS)).toEqual({ paths: [], reason: REASONS.NO_PATH });
  });

  it('bad-text：二进制/乱码不硬扫', () => {
    const bin = '\u0000\u0001\u0002\u0003\u0000\u0001\u0002\u0003'.repeat(20);
    expect(extractApiPaths(bin, TS).reason).toBe(REASONS.BAD_TEXT);
  });

  it('空文件也算 no-path，不抛错', () => {
    expect(extractApiPaths('', TS)).toEqual({ paths: [], reason: REASONS.NO_PATH });
  });
});

describe('A5 汇总：去重 + skipped', () => {
  const files = [
    { rel: 'a/UserTest.java', text: '.get("/api/user/list")' },
    { rel: 'a/OrderTest.java', text: '.get("/api/user/list")' },
    { rel: 'a/Empty.java', text: 'class A {}' },
    { rel: 'README.md', text: '.get("/api/x")' },
    { rel: 'a/Big.java', size: 2 * 1024 * 1024, text: '.get("/api/big")' },
  ];

  it('同一路径合并计数，files 记录来源', () => {
    const r = summarizeApiPaths(files, { maxBytes: 1024 * 1024 });
    expect(r.paths).toEqual([{ path: '/api/user/list', hits: 2, files: ['a/UserTest.java', 'a/OrderTest.java'] }]);
    expect(r.files).toBe(2);
  });

  it('skipped 逐条给原因，且四种原因可区分', () => {
    const r = summarizeApiPaths(files, { maxBytes: 1024 * 1024 });
    expect(r.skipped).toEqual([
      { file: 'a/Empty.java', reason: REASONS.NO_PATH },
      { file: 'README.md', reason: REASONS.EXT },
      { file: 'a/Big.java', reason: REASONS.TOO_LARGE },
    ]);
  });

  it('上限：单文件最多 MAX_PATHS_PER_FILE 条', () => {
    const many = Array.from({ length: MAX_PATHS_PER_FILE + 20 }, (_, i) => `"/api/p${i}/x"`).join('\n');
    expect(extractApiPaths(many, TS).paths.length).toBe(MAX_PATHS_PER_FILE);
  });

  it('五类规则 id 与上游一致（改 id 要同步借鉴清单 A5）', () => {
    expect(EXTRACTORS.map((e) => e.id)).toEqual(['spring', 'restassured', 'python', 'doturl', 'literal']);
  });
});
