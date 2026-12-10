/**
 * B1（借鉴清单 P0）· 更新链路探针的判定层。
 *
 * 为什么单独测这些纯函数：探针本体要起 curl、要读真实代理，做不到稳定断言；
 * 但「该走哪个代理 / 这次算不算通过 / 断网场景失败是不是对的」这些判断错了，
 * 探针本身就成了假信号源（1.44.0 第一版就把断网场景的「按预期失败」判成了失败）。
 */
import { describe, it, expect } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const lib = require('../../../scripts/lib/update-chain.js');
const { proxyFromEnv, parseCurlReport, classifyProbe, summarize, CURL_FORMAT } = lib;

describe('B1 · 代理来源：https 优先于 http，优先于 all', () => {
  it('同时配置时取 https（curl 的优先级）', () => {
    expect(proxyFromEnv({ HTTPS_PROXY: 'http://p1:1', HTTP_PROXY: 'http://p2:2' })).toEqual({ proxy: 'http://p1:1', source: 'HTTPS_PROXY' });
  });

  it('小写变量也认（Linux 习惯）', () => {
    expect(proxyFromEnv({ https_proxy: 'http://p3:3' }).source).toBe('https_proxy');
  });

  it('都没配 → none，且不编造地址', () => {
    expect(proxyFromEnv({})).toEqual({ proxy: '', source: 'none' });
    expect(proxyFromEnv({ HTTPS_PROXY: '   ' })).toEqual({ proxy: '', source: 'none' });
    expect(proxyFromEnv(undefined)).toEqual({ proxy: '', source: 'none' });
  });
});

describe('B1 · curl -w 输出解析', () => {
  const line = (o: Record<string, string>) => CURL_FORMAT.replace(/%\{(\w+)\}/g, (_m: string, k: string) => o[k] ?? '0');

  it('正常一行：8 个字段都读出来', () => {
    const out = line({ http_code: '200', time_namelookup: '0.008', time_connect: '0.110', time_appconnect: '0.292', time_starttransfer: '0.642', time_total: '0.643', num_redirects: '1', url_effective: 'https://x/y' });
    const r = parseCurlReport(out);
    expect(r.ok).toBe(true);
    expect(r.code).toBe(200);
    expect(r.dns).toBeCloseTo(0.008, 3);
    expect(r.tls).toBeCloseTo(0.292, 3);
    expect(r.redirects).toBe(1);
    expect(r.url).toBe('https://x/y');
  });

  it('url 里带 | 也不切坏（url 永远是最后一个字段）', () => {
    const out = line({ http_code: '302', time_total: '0.5', num_redirects: '2', url_effective: 'https://x/a|b|c' });
    expect(parseCurlReport(out).url).toBe('https://x/a|b|c');
  });

  it('空输出 / 字段不足 / 没有响应码 → ok:false（不猜）', () => {
    expect(parseCurlReport('').ok).toBe(false);
    expect(parseCurlReport('code=200|dns=0').ok).toBe(false);
    expect(parseCurlReport(line({ http_code: 'abc' })).ok).toBe(false);
  });
});

describe('B1 · 判定：kind 说事实，pass 说「这个场景下算不算通过」', () => {
  const ok200 = { exitCode: 0, report: { ok: true, code: 200, total: 0.4 } };

  it('普通场景 200 → ok / pass', () => {
    const v = classifyProbe(ok200);
    expect(v.kind).toBe('ok');
    expect(v.pass).toBe(true);
  });

  it('普通场景 404 → http / 不通过（是服务端问题，不是网络）', () => {
    const v = classifyProbe({ exitCode: 0, report: { ok: true, code: 404, total: 0.2 } });
    expect(v.kind).toBe('http');
    expect(v.pass).toBe(false);
    expect(v.text).toContain('404');
  });

  it('连不上 → net，并说清是 DNS 还是超时', () => {
    expect(classifyProbe({ exitCode: 6, report: { ok: false } }).text).toContain('域名解析');
    expect(classifyProbe({ exitCode: 28, report: { ok: false } }).text).toContain('超时');
    expect(classifyProbe({ exitCode: 7, report: { ok: false } }).text).toContain('连不上');
  });

  it('断网模拟：失败才算通过（这是本条的第二次修正）', () => {
    const v = classifyProbe({ exitCode: 6, report: { ok: false }, expectFail: true });
    expect(v.kind).toBe('net');
    expect(v.pass).toBe(true);
    expect(v.expectFail).toBe(true);
  });

  it('断网模拟却成功了 → 不通过（说明代理没被绕过，模拟没生效）', () => {
    const v = classifyProbe({ ...ok200, expectFail: true });
    expect(v.pass).toBe(false);
    expect(v.text).toContain('预期失败但请求成功了');
  });

  it('没有 exitCode（null）→ 也按 net 处理，不抛', () => {
    const v = classifyProbe({ exitCode: null, report: { ok: false } });
    expect(v.kind).toBe('net');
    expect(v.pass).toBe(false);
  });
});

describe('B1 · 汇总：有一条不通过就整体红', () => {
  it('全通过', () => {
    expect(summarize([{ pass: true }, { pass: true }])).toEqual({ ok: true, failed: 0 });
  });

  it('有失败 → 计数准确', () => {
    expect(summarize([{ pass: true }, { pass: false }, { pass: false }])).toEqual({ ok: false, failed: 2 });
  });

  it('空数组 / 脏输入不抛', () => {
    expect(summarize([]).ok).toBe(true);
    expect(summarize(null).ok).toBe(true);
    expect(summarize([null]).failed).toBe(1);
  });
});
