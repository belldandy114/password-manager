/**
 * 外发统一出口（F4）守卫测试。
 *
 * 三个出口语义不同，混用就是漏洞：
 *   forRecord 会放行（allowed:true）但要先问策略、再脱敏；
 *   forPaste 没有集合上下文 → 强制脱敏、没有放行档；
 *   forDigest 是字段白名单 → 写错成「原样返回」等于全发。
 * 另钉死：密码库 entries 一律拦截、幂等（第二次 hits 空 / 值不变）、不改入参、
 * 安全侧失败兜底 blocked。
 */
import { describe, it, expect } from 'vitest';
import {
  MASK,
  SHARE_POLICIES,
  DEFAULT_SHARE_POLICY,
  forRecord,
  getRecord,
  forPaste,
  forDigest,
  policyOf,
  isShareBlocked,
  isPasswordVaultCollection,
  summarizeShareHits,
  type ShareHit,
} from '../shareForModel';

const deepEq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const hasPath = (hits: ShareHit[], p: string) => hits.some((h) => h.path === p);
const countPath = (hits: ShareHit[], p: string) => hits.filter((h) => h.path === p).length;

const makeRecord = () => ({
  sharePolicy: 'masked',
  name: '退款接口',
  url: 'https://api.example.com/api/refund?token=abc123&page=1',
  method: 'POST',
  headers: [
    { name: 'Authorization', value: 'Bearer abcdef123456' },
    { name: 'Content-Type', value: 'application/json' },
  ],
  cookies: 'sid=abc; theme=dark',
  body: { token: 'abc123', amount: 100, password: 'p@ss' },
  note: '联系人 13800138000，邮箱 zhangsan@example.com',
  accounts: [{ account: 'admin', password: 'p@ss' }],
  path: 'D:\\workspace\\clientA\\src\\Order.java',
});

describe('外发策略 policyOf / isShareBlocked', () => {
  it('默认档是 masked，非法值回落 masked（绝不变成 open）', () => {
    expect(DEFAULT_SHARE_POLICY).toBe('masked');
    expect(policyOf({})).toBe('masked');
    expect(policyOf(null)).toBe('masked');
    expect(policyOf({ sharePolicy: '' })).toBe('masked');
    expect(policyOf({ sharePolicy: '   ' })).toBe('masked');
    expect(policyOf({ sharePolicy: 'public' })).toBe('masked');
    expect(policyOf({ sharePolicy: ' NEVER ' })).toBe('never');
    expect(policyOf({ sharePolicy: 'OPEN' })).toBe('open');
    expect(policyOf({ sharePolicy: 1 })).toBe('masked');
    expect(policyOf({ sharePolicy: { v: 'open' } })).toBe('masked');
  });

  it('三档文案与判定', () => {
    expect(SHARE_POLICIES.map((p) => p.value)).toEqual(['open', 'masked', 'never']);
    expect(SHARE_POLICIES.map((p) => p.label)).toEqual(['可外发', '脱敏后可外发', '禁止外发']);
    expect(isShareBlocked({ sharePolicy: 'never' })).toBe(true);
    expect(isShareBlocked({ sharePolicy: 'open' })).toBe(false);
    expect(isShareBlocked({})).toBe(false);
    expect(isShareBlocked({ sharePolicy: { never: true } })).toBe(true);
    expect(isShareBlocked({ blocked: true })).toBe(true);
    expect(isShareBlocked({ collection: 'entries', name: 'x' })).toBe(true);
    expect(isShareBlocked('plain')).toBe(false);
    expect(isPasswordVaultCollection('entries')).toBe(true);
    expect(isPasswordVaultCollection(' ENTRIES ')).toBe(true);
    expect(isPasswordVaultCollection('apiRequests')).toBe(false);
    expect(isPasswordVaultCollection(null)).toBe(false);
  });
});

describe('forRecord：正常记录脱敏 + 幂等 + 不改入参', () => {
  it('集合敏感字段 / 按名打码 / 头部 name 判定 / 值形状 / URL 主机 / 路径折叠', () => {
    const rec = makeRecord();
    const snap = deepEq(rec, makeRecord());
    const r = forRecord('apiRequests', rec);

    expect(r.allowed).toBe(true);
    expect(r.blocked).toBe(false);
    expect(r.warnings).toEqual([]);
    const d = r.data as typeof rec;

    // 密码类字段
    expect(d.accounts[0].password).toBe(MASK);
    expect(d.accounts[0].account).toBe('admin');
    expect(d.body.password).toBe(MASK);
    expect(d.body.token).toBe(MASK);
    expect(d.body.amount).toBe(100);
    expect(d.cookies).toBe(MASK);
    // 集合敏感字段账号密码 / 字段值
    // header：按 name 判，只打 value，name 保留
    expect(d.headers[0].value).toBe(MASK);
    expect(d.headers[0].name).toBe('Authorization');
    expect(d.headers[1].value).toBe('application/json');
    // URL：主机换 host-N、查询串 token=***、路径保留
    expect(d.url).toBe('https://host-1/api/refund?token=***&page=1');
    // 正文值形状：手机号 / 邮箱按项目既有星号口径
    expect(d.note).toBe('联系人 138****8000，邮箱 z*******@example.com');
    // 路径折叠中间段
    expect(d.path).toBe('D:\\…\\…\\src\\Order.java');
    // 非敏感字段不变
    expect(d.name).toBe('退款接口');
    expect(d.method).toBe('POST');

    // hits：位置具体、来源齐全
    expect(hasPath(r.hits, 'accounts[0].password')).toBe(true);
    expect(hasPath(r.hits, 'headers[0].value')).toBe(true);
    expect(hasPath(r.hits, 'body.token')).toBe(true);
    expect(hasPath(r.hits, 'cookies')).toBe(true);
    expect(hasPath(r.hits, 'note')).toBe(true);
    expect(hasPath(r.hits, 'path')).toBe(true);
    expect(countPath(r.hits, 'url')).toBe(2); // host + token=***
    expect(summarizeShareHits(r.hits)).toContain('已脱敏');
    // hits 不带原文（不把命中的手机号/密码抄进日志）
    expect(JSON.stringify(r.hits)).not.toContain('13800138000');
    expect(JSON.stringify(r.hits)).not.toContain('p@ss');

    // 不改入参 / 返回新对象
    expect(deepEq(rec, makeRecord())).toBe(true);
    expect(r.data).not.toBe(rec);
    expect(d.body).not.toBe(rec.body);
    expect(d.accounts).not.toBe(rec.accounts);
    expect(d.headers).not.toBe(rec.headers);

    // 幂等：再跑一次值不变、hits 为空
    const second = forRecord('apiRequests', r.data);
    expect(second.data).toEqual(r.data);
    expect(second.hits).toEqual([]);
    expect(snap).toBe(true);
  });

  it('URL 主机编号按首次出现顺序、同一主机同号；重复主机不再分配新号', () => {
    const r = forRecord('apiRequests', {
      a: 'https://api.example.com/a',
      b: 'https://other.example.com/b',
      c: 'https://api.example.com/c',
      d: 'https://user:pass@api.example.com:8443/x?k=1#frag',
    });
    const d = r.data as Record<string, string>;
    expect(d.a).toBe('https://host-1/a');
    expect(d.b).toBe('https://host-2/b');
    expect(d.c).toBe('https://host-1/c');
    expect(d.d).toBe('https://***@host-1:8443/x?k=1#frag');
    // 第二次跑：不再分配新号、不再计 host 命中
    const second = forRecord('apiRequests', r.data);
    expect(second.data).toEqual(r.data);
    expect(second.hits).toEqual([]);
  });

  it('接口请求记录（字符串 headers / cookies / JSON body / variables）也能脱敏', () => {
    const api = {
      id: 'api-1',
      name: '登录',
      method: 'POST',
      url: 'https://api.example.com/v1/login',
      headers: 'Authorization: Bearer abcdef123456\nContent-Type: application/json',
      cookies: 'sid=abc',
      body: '{"username":"admin","password":"p@ss","phone":"13800138000"}',
      variables: 'token=abc123\npage=1',
    };
    const r = forRecord('apiRequests', api);
    const d = r.data as typeof api;
    expect(d.url).toBe('https://host-1/v1/login');
    expect(d.headers).toBe('Authorization: ***\nContent-Type: application/json');
    expect(d.cookies).toBe(MASK);
    expect(d.body).toBe('{"username":"admin","password":"***","phone":"138****8000"}');
    expect(d.variables).toBe('token=***\npage=1');
    expect(d.name).toBe('登录');
    expect(d.method).toBe('POST');
    // 幂等
    const second = forRecord('apiRequests', r.data);
    expect(second.data).toEqual(r.data);
    expect(second.hits).toEqual([]);
  });

  it('open 只免拦截，不免打码；默认 / 非法策略同样脱敏', () => {
    for (const pol of ['open', 'masked', undefined, '随便写的值']) {
      const rec: Record<string, unknown> = { accounts: [{ password: 'p' }], note: '13800138000' };
      if (pol !== undefined) rec.sharePolicy = pol;
      const r = forRecord('apiRequests', rec);
      expect(r.allowed).toBe(true);
      expect(r.blocked).toBe(false);
      const d = r.data as { accounts: Array<{ password: string }>; note: string };
      expect(d.accounts[0].password).toBe(MASK);
      expect(d.note).toBe('138****8000');
    }
  });

  it('never 策略整条拦截：data 恒为 null、hits 恒为空', () => {
    const never = forRecord('apiRequests', { sharePolicy: 'never', name: '生产接口', password: 'p' });
    expect(never.allowed).toBe(false);
    expect(never.blocked).toBe(true);
    expect(never.data).toBeNull();
    expect(never.hits).toEqual([]);
    expect(never.warnings.join('')).toContain('禁止外发');
  });
});

describe('密码库 entries：最高敏感，一律禁止外发', () => {
  const entry = {
    id: 'e1',
    name: '生产后台',
    envType: 'production',
    url: 'https://admin.example.com',
    username: 'admin',
    password: 'p@ss',
    notes: '',
    tags: [],
    totpSecret: 'JBSWY3DPEHPK3PXP',
    accounts: [{ username: 'ops', password: 'o@ss' }],
    sharePolicy: 'open',
  };

  it('forRecord("entries", entry) 即使写了 open 也整条拦截', () => {
    const r = forRecord('entries', entry);
    expect(r.allowed).toBe(false);
    expect(r.blocked).toBe(true);
    expect(r.data).toBeNull();
    expect(r.hits).toEqual([]);
    expect(r.warnings.join('')).toContain('密码库');
    expect(r.warnings.join('')).toContain('entries');
  });

  it('vault / trash 等集合别名同样拦截；getRecord 是同一口径别名', () => {
    for (const c of ['entries', 'ENTRIES', 'vault', 'trash', 'entry', 'passwords']) {
      expect(forRecord(c, entry).blocked).toBe(true);
      expect(getRecord(c, entry).blocked).toBe(true);
    }
    expect(getRecord('apiRequests', { name: 'x' }).allowed).toBe(true);
  });

  it('记录自称来自密码库（collection/kind 或带 password 的 entries 数组）也拦截', () => {
    expect(forRecord('apiRequests', { collection: 'entries', name: 'x' }).blocked).toBe(true);
    expect(forDigest({ kind: 'vault', total: 1 }, ['total']).blocked).toBe(true);
    const d = forDigest({ entries: [entry], total: 1 }, ['total']);
    expect(d.blocked).toBe(true);
    expect(d.data).toEqual({});
    expect(d.warnings.join('')).toContain('密码库');
  });
});

describe('forPaste：强制脱敏（没有放行档）', () => {
  it('curl 片段：URL 主机 / 查询 token / Authorization 头 / JSON password', () => {
    const curl =
      "curl 'https://api.example.com/v1/login?token=abc123' -H 'Authorization: Bearer abcdef123456' " +
      "--data '{\"username\":\"admin\",\"password\":\"p@ss\"}'";
    const r = forPaste(curl);
    expect(r.blocked).toBe(false);
    expect(r.data).toContain('https://host-1/v1/login?token=***');
    expect(r.data).toContain("Authorization: ***");
    expect(r.data).toContain('"password":"***"');
    expect(r.data).not.toContain('api.example.com');
    expect(r.data).not.toContain('abcdef123456');
    expect(r.data).not.toContain('p@ss');
    expect(r.hits.length).toBeGreaterThan(0);

    // 幂等
    const second = forPaste(r.data);
    expect(second.data).toBe(r.data);
    expect(second.hits).toEqual([]);
  });

  it('HTML 片段：密码框 value 打码，普通输入框不动；手机号/邮箱按值形状打码', () => {
    const html =
      '<form><input type="text" name="username" value="admin">' +
      '<input type="password" name="pwd" value="p@ss">' +
      '<input name="token" value="abc123">' +
      '<p>联系 13800138000 / zhangsan@example.com</p></form>';
    const r = forPaste(html);
    expect(r.data).toContain('name="username" value="admin"');
    expect(r.data).toContain('type="password" name="pwd" value="***"');
    expect(r.data).toContain('name="token" value="***"');
    expect(r.data).toContain('138****8000');
    expect(r.data).toContain('z*******@example.com');
    expect(r.data).not.toContain('p@ss');
    const second = forPaste(r.data);
    expect(second.data).toBe(r.data);
    expect(second.hits).toEqual([]);
  });

  it('令牌 / 密钥 / 路径 / IP 各种值形状', () => {
    const hex64 = 'a'.repeat(64);
    const src = [
      'Authorization: Bearer abcdef123456',
      'Cookie: sid=abc; theme=dark',
      'phone 13800138000 email zhangsan@example.com ip 192.0.2.24',
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123',
      'key sk-aaaaaaaaaaaaaaaa1234',
      `hash ${hex64}`,
      'path D:\\workspace\\clientA\\src\\Order.java',
      'url https://api.example.com:8443/x',
    ].join('\n');
    const r = forPaste(src);
    expect(r.data).toContain('Authorization: ***');
    expect(r.data).toContain('Cookie: ***');
    expect(r.data).toContain('138****8000');
    expect(r.data).toContain('z*******@example.com');
    expect(r.data).toContain('192.0.*.*');
    expect(r.data).toContain('jwt ***');
    expect(r.data).toContain('key ***');
    expect(r.data).toContain('hash ***');
    expect(r.data).toContain('D:\\…\\…\\src\\Order.java');
    expect(r.data).toContain('https://host-1:8443/x');
    expect(r.data).not.toContain(hex64);
    expect(r.data).not.toContain('192.0.2.24');
    const kinds = new Set(r.hits.map((h) => h.kind));
    for (const k of ['secret', 'jwt', 'token', 'phone', 'email', 'ip', 'host', 'path']) {
      expect(kinds.has(k as never)).toBe(true);
    }
    // 幂等
    const second = forPaste(r.data);
    expect(second.data).toBe(r.data);
    expect(second.hits).toEqual([]);
  });

  it('非字符串 / 空串原样返回且 hits 空（不抛不偷换类型）', () => {
    expect(forPaste('')).toEqual({ data: '', hits: [], blocked: false });
    expect(forPaste(null)).toEqual({ data: null, hits: [], blocked: false });
    expect(forPaste(123 as unknown as string)).toEqual({ data: 123, hits: [], blocked: false });
  });
});

describe('forDigest：字段白名单 + 按名/值脱敏', () => {
  const payload = {
    sharePolicy: 'masked',
    total: 10,
    passed: 8,
    failed: 2,
    contact: '13800138000',
    host: 'https://api.example.com/report',
    hidden: '不应外发',
    token: 'abc123',
    nested: { password: 'p' },
  };

  it('只挑白名单字段，挑出来的值脱敏；未选字段不出现', () => {
    const snap = JSON.stringify(payload);
    const r = forDigest(payload, ['total', 'passed', 'contact', 'host']);
    expect(r.blocked).toBe(false);
    expect(Object.keys(r.data).sort()).toEqual(['contact', 'host', 'passed', 'total']);
    expect(r.data.total).toBe(10);
    expect(r.data.passed).toBe(8);
    expect(r.data.contact).toBe('138****8000');
    expect(r.data.host).toBe('https://host-1/report');
    expect(JSON.stringify(r.data)).not.toContain('hidden');
    expect(JSON.stringify(r.data)).not.toContain('abc123');
    expect(hasPath(r.hits, 'contact')).toBe(true);
    expect(hasPath(r.hits, 'host')).toBe(true);
    // 不改入参
    expect(JSON.stringify(payload)).toBe(snap);

    // 幂等
    const second = forDigest(r.data, ['total', 'passed', 'contact', 'host']);
    expect(second.data).toEqual(r.data);
    expect(second.hits).toEqual([]);
  });

  it('白名单挑中了密钥名 / 嵌套凭据：按名整段打码', () => {
    const r = forDigest(payload, ['token', 'nested', 'total']);
    expect(r.data.token).toBe(MASK);
    expect(r.data.total).toBe(10);
    expect((r.data.nested as { password: string }).password).toBe(MASK);
    expect(hasPath(r.hits, 'token')).toBe(true);
    expect(hasPath(r.hits, 'nested.password')).toBe(true);
    // 按名命中的值也幂等
    const second = forDigest(r.data, ['token', 'nested', 'total']);
    expect(second.data).toEqual(r.data);
    expect(second.hits).toEqual([]);
  });

  it('白名单为空 / 非数组 / payload 非对象 → data 恒为 {}（绝不原样返回）', () => {
    expect(forDigest(payload, [])).toEqual({ data: {}, hits: [], blocked: false, warnings: [] });
    expect(forDigest(payload, 'total' as unknown as string[]).data).toEqual({});
    expect(forDigest(null, ['total']).data).toEqual({});
    expect(forDigest([1, 2], ['0']).data).toEqual({});
    expect(forDigest('x', ['length']).data).toEqual({});
    // 不存在的字段 / 脏字段名忽略
    const r = forDigest(payload, ['notThere', 123, '', null]);
    expect(r.data).toEqual({});
    expect(r.hits).toEqual([]);
  });

  it('never 策略 / 密码库来源 → blocked:true 且 data 为 {}', () => {
    const never = forDigest({ ...payload, sharePolicy: 'never' }, ['total']);
    expect(never.blocked).toBe(true);
    expect(never.data).toEqual({});
    expect(never.hits).toEqual([]);
    expect(never.warnings.join('')).toContain('禁止外发');
  });
});

describe('未知失败兜底 blocked（安全侧宁可错杀）', () => {
  it('循环引用打穿递归 → forRecord 整条拦截、forDigest 返回空对象并 blocked', () => {
    const cyc: Record<string, unknown> = { name: '循环', total: 1 };
    cyc.self = cyc;

    const rec = forRecord('apiRequests', cyc);
    expect(rec.allowed).toBe(false);
    expect(rec.blocked).toBe(true);
    expect(rec.data).toBeNull();
    expect(rec.hits).toEqual([]);
    expect(rec.warnings.length).toBeGreaterThan(0);

    const dg = forDigest({ total: 1, self: cyc }, ['self']);
    expect(dg.blocked).toBe(true);
    expect(dg.data).toEqual({});
    expect(dg.hits).toEqual([]);
    expect(dg.warnings.length).toBeGreaterThan(0);
  });

  it('summarizeShareHits：空命中 / 多类型固定顺序', () => {
    expect(summarizeShareHits([])).toBe('未发现需要脱敏的内容');
    expect(summarizeShareHits([{ path: '', kind: 'phone' }, { path: '', kind: 'secret' }, { path: '', kind: 'phone' }])).toBe(
      '已脱敏 3 处（密钥 1、手机号 2）',
    );
  });
});
