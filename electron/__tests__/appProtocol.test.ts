import { describe, expect, it, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const appProtocol = require('../app-protocol');
const {
  resolveAssetPath,
  createHandler,
  registerAppScheme,
  registerAppProtocol,
  entryUrl,
  entryUrlWithSearch,
  APP_HOST,
} = appProtocol;

const DIST = path.resolve('C:/app/resources/app.asar/dist');
const tmpDirs: string[] = [];

function makeTmpDist() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-appproto-'));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>t</title>', 'utf8');
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log(1)', 'utf8');
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

describe('E5 · resolveAssetPath 正常路径与 MIME', () => {
  it('app://bundle/index.html → dist/index.html，text/html，status 200', () => {
    const r = resolveAssetPath(DIST, 'app://bundle/index.html');
    expect(r.ok).toBe(true);
    expect(r.status).toBe(200);
    expect(r.file).toBe(path.join(DIST, 'index.html'));
    expect(r.mime).toContain('text/html');
  });

  it('根路径 / 空路径 / 目录路径都映射到 index.html', () => {
    for (const url of ['app://bundle/', 'app://bundle', 'app://bundle/assets/']) {
      const r = resolveAssetPath(DIST, url);
      expect(r.ok, url).toBe(true);
      const expectName = url.includes('/assets/') ? path.join('assets', 'index.html') : 'index.html';
      expect(r.file).toBe(path.join(DIST, expectName));
    }
  });

  it('查询串 / hash 不影响解析（?window=palette 等小窗参数保留给渲染层）', () => {
    for (const url of [
      'app://bundle/index.html?window=palette',
      'app://bundle/index.html?window=pin&kind=note&id=a%20b',
      'app://bundle/index.html#/settings',
      'app://bundle/?window=quicknote',
    ]) {
      const r = resolveAssetPath(DIST, url);
      expect(r.ok, url).toBe(true);
      expect(r.file).toBe(path.join(DIST, 'index.html'));
    }
  });

  it('嵌套资源与 MIME 表（js/css/json/svg/png/woff2/未知扩展）', () => {
    const cases: Array<[string, string]> = [
      ['app://bundle/assets/app.js', 'text/javascript'],
      ['app://bundle/assets/app.mjs', 'text/javascript'],
      ['app://bundle/assets/style.css', 'text/css'],
      ['app://bundle/assets/a.json', 'application/json'],
      ['app://bundle/assets/logo.svg', 'image/svg+xml'],
      ['app://bundle/assets/a.png', 'image/png'],
      ['app://bundle/assets/f.woff2', 'font/woff2'],
      ['app://bundle/icon.ico', 'image/x-icon'],
      ['app://bundle/assets/a.map', 'application/json'],
      ['app://bundle/assets/blob.bin', 'application/octet-stream'],
    ];
    for (const [url, mime] of cases) {
      const r = resolveAssetPath(DIST, url);
      expect(r.ok, url).toBe(true);
      expect(r.mime, url).toContain(mime);
      expect(r.file).toBe(path.join(DIST, ...url.replace('app://bundle/', '').split('/')));
    }
  });

  it('大写 scheme / host / 扩展名：大小写不敏感', () => {
    const r1 = resolveAssetPath(DIST, 'APP://BUNDLE/index.html');
    expect(r1.ok).toBe(true);
    expect(r1.file).toBe(path.join(DIST, 'index.html'));
    const r2 = resolveAssetPath(DIST, 'app://bundle/INDEX.HTML');
    expect(r2.ok).toBe(true);
    expect(r2.mime).toContain('text/html');
  });
});

describe('E5 · resolveAssetPath 拒绝非法输入', () => {
  it('坏 URL / 空字符串 / 非字符串 → 400', () => {
    for (const raw of ['', 'not a url', '://', 'http://[bad', null, undefined]) {
      const r = resolveAssetPath(DIST, raw as any);
      expect(r.ok, String(raw)).toBe(false);
      expect(r.status, String(raw)).toBe(400);
    }
  });

  it('协议不对（http/file/javascript/data）→ 400', () => {
    for (const url of ['http://bundle/index.html', 'file:///C:/app/dist/index.html', 'javascript:alert(1)', 'data:text/html,x']) {
      const r = resolveAssetPath(DIST, url);
      expect(r.ok, url).toBe(false);
      expect(r.status, url).toBe(400);
    }
  });

  it('非 bundle host → 404（app://anything/ 不被当成合法）', () => {
    for (const url of ['app://evil/index.html', 'app://bundle.evil/index.html', 'app://localhost/index.html', 'app:///index.html']) {
      const r = resolveAssetPath(DIST, url);
      expect(r.ok, url).toBe(false);
      expect(r.status, url).toBe(404);
    }
  });

  it('明文 .. 越界 → 403（app://bundle/../../etc/passwd、../secret.txt）', () => {
    for (const url of [
      'app://bundle/../../etc/passwd',
      'app://bundle/../secret.txt',
      'app://bundle/assets/../../outside.txt',
      'app://bundle/a/../../../../Windows/win.ini?x=1',
    ]) {
      const r = resolveAssetPath(DIST, url);
      expect(r.ok, url).toBe(false);
      expect(r.status, url).toBe(403);
    }
  });

  it('百分号编码穿越（%2e%2e%2f、%2e%2e/、..%2f）→ 403', () => {
    for (const url of [
      'app://bundle/%2e%2e%2fsecret.txt',
      'app://bundle/%2E%2E/secret.txt',
      'app://bundle/a%2f..%2f..%2fsecret.txt',
      'app://bundle/%2e%2e%5csecret.txt',
      'app://bundle/..%5c..%5csecret.txt',
    ]) {
      const r = resolveAssetPath(DIST, url);
      expect(r.ok, url).toBe(false);
      expect(r.status, url).toBe(403);
    }
  });

  it('反斜杠穿越（Windows 分隔符）→ 403', () => {
    for (const url of [
      'app://bundle/..\\..\\secret.txt',
      'app://bundle/assets\\..\\..\\secret.txt',
      'app://bundle/%5c..%5c..%5csecret.txt',
    ]) {
      const r = resolveAssetPath(DIST, url);
      expect(r.ok, url).toBe(false);
      expect(r.status, url).toBe(403);
    }
  });

  it('编码不合法 / NUL 字节 → 400', () => {
    const bad = resolveAssetPath(DIST, 'app://bundle/%E0%A4%A');
    expect(bad.ok).toBe(false);
    expect(bad.status).toBe(400);
    const nul = resolveAssetPath(DIST, 'app://bundle/index.html%00.txt');
    expect(nul.ok).toBe(false);
    expect(nul.status).toBe(400);
  });

  it('Windows 盘符绝对路径尝试 → 403（落在 distDir 外）', () => {
    if (process.platform === 'win32') {
      for (const url of ['app://bundle//C:/Windows/win.ini', 'app://bundle/C:/Windows/win.ini']) {
        const r = resolveAssetPath(DIST, url);
        expect(r.ok, url).toBe(false);
        expect(r.status, url).toBe(403);
      }
    }
  });

  it('同前缀目录不算 dist 子路径（dist-evil）', () => {
    // 构造：distDir=.../dist，目标解析到 .../dist-evil/x —— 用反斜杠 + 编码尽量模拟；
    // 这里直接验证 .. 越界到兄弟目录（解码后 ../dist-evil/x）被 403。
    const r = resolveAssetPath(DIST, 'app://bundle/%2e%2e%2fdist-evil/x.js');
    expect(r.ok).toBe(false);
    expect(r.status).toBe(403);
  });

  it('distDir 缺失 → 500', () => {
    const r = resolveAssetPath('', 'app://bundle/index.html');
    expect(r.ok).toBe(false);
    expect(r.status).toBe(500);
  });
});

describe('E5 · createHandler（net.fetch 优先 + fs 兜底）', () => {
  it('fs 兜底路径：读到文件 200 + MIME；缺失 404；越界 403', async () => {
    const dir = makeTmpDist();
    const handler = createHandler({ distDir: dir });
    const ok = await handler({ url: 'app://bundle/index.html' });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toContain('text/html');
    expect(await ok.text()).toContain('<title>t</title>');

    const js = await handler({ url: 'app://bundle/assets/app.js' });
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toContain('text/javascript');
    expect(await js.text()).toContain('console.log');

    const missing = await handler({ url: 'app://bundle/nope.html' });
    expect(missing.status).toBe(404);

    const forbidden = await handler({ url: 'app://bundle/%2e%2e%2fsecret' });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.text()).toContain('Not allowed');
  });

  it('优先 net.fetch(pathToFileURL)，返回非 ok 或抛错时自动回落 fs 读', async () => {
    const dir = makeTmpDist();
    const calls: string[] = [];
    const netOk = {
      fetch: async (url: string) => {
        calls.push(url);
        return new Response('<h1>from-net</h1>', { status: 200, headers: { 'content-type': 'text/html' } });
      },
    };
    const h1 = createHandler({ distDir: dir, net: netOk });
    const r1 = await h1({ url: 'app://bundle/index.html' });
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain('from-net');
    expect(calls[0]).toMatch(/^file:\/\/\//);

    const logs: string[] = [];
    const netFail = {
      fetch: async (url: string) => {
        expect(url).toMatch(/^file:\/\/\//);
        throw new Error('boom');
      },
    };
    const h2 = createHandler({ distDir: dir, net: netFail, logger: (m: string) => logs.push(m) });
    const r2 = await h2({ url: 'app://bundle/index.html' });
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain('<title>t</title>');
    expect(logs.some((l) => l.includes('fs 兜底'))).toBe(true);
  });

  it('createHandler 缺 distDir 抛错', () => {
    expect(() => createHandler({})).toThrow(/distDir/);
  });
});

describe('E5 · 协议注册（Electron 37 API）', () => {
  it('registerAppScheme 调 protocol.registerSchemesAsPrivileged，app 为 standard/secure/fetch/cors', () => {
    const calls: any[] = [];
    registerAppScheme({ registerSchemesAsPrivileged: (x: any[]) => calls.push(x) });
    expect(calls.length).toBe(1);
    expect(calls[0][0].scheme).toBe('app');
    expect(calls[0][0].privileges).toMatchObject({
      standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true,
    });
    expect(() => registerAppScheme({})).toThrow(/registerSchemesAsPrivileged/);
  });

  it('registerAppProtocol 调 protocol.handle("app", handler)', async () => {
    const dir = makeTmpDist();
    const handled: Record<string, any> = {};
    const proto = { handle: (scheme: string, fn: any) => { handled[scheme] = fn; } };
    registerAppProtocol(dir, { protocol: proto, net: null });
    expect(typeof handled.app).toBe('function');
    const res = await handled.app({ url: 'app://bundle/index.html' });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<title>t</title>');
    expect(() => registerAppProtocol('', { protocol: proto })).toThrow(/distDir/);
    expect(() => registerAppProtocol(dir, { protocol: {} })).toThrow(/protocol.handle/);
  });

  it('entryUrl / entryUrlWithSearch 保持 window 查询参数', () => {
    expect(APP_HOST).toBe('bundle');
    expect(entryUrl()).toBe('app://bundle/index.html');
    expect(entryUrlWithSearch('window=palette')).toBe('app://bundle/index.html?window=palette');
    expect(entryUrlWithSearch('?window=pin&kind=note&id=x')).toBe('app://bundle/index.html?window=pin&kind=note&id=x');
    expect(entryUrlWithSearch('')).toBe('app://bundle/index.html');
  });
});
