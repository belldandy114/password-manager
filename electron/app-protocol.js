'use strict';

/**
 * app:// 协议加载页面（E5）。
 *
 * 为什么要它：之前用 `win.loadFile()`，页面跑在 `file://` 下。file:// 有两个硬限制：
 *   1. `import()` / `<script type="module">` 会被 CORS 挡（"Cross origin requests are only
 *      supported for protocol schemes"）—— 将来做 ESM 拆包必须先过这一关；
 *   2. file:// 的 origin 是 opaque/null，CSP 的 `'self'` 语义很别扭。
 *
 * app:// 是标准协议（standard + secure + corsEnabled + supportFetchAPI），页面有正常 origin
 * （`app://bundle`），`'self'` 就真的是自己，模块加载也合规。
 *
 * 这一版**只换加载方式，不动产物形态**（仍是单个 IIFE app.js）——
 * 功能零变化，风险隔离在"加载链路"这一层；失败时 main.js / pin-window.js 回退 file://。
 *
 * Electron 37 实测 API：
 *   - `protocol.registerSchemesAsPrivileged(...)`（必须在 app ready 之前）
 *   - `protocol.handle('app', handler)`（ready 之后；handler 收 Request 返回 Response）
 *   - `net.fetch(file://…)`（可选主路径；不可用时退回 fs.readFileSync）
 *
 * 路径守卫：`app://bundle/../../etc/passwd` 这类必须挡住。解析后必须落在 distDir 内，
 * 越界返回 403。这一层是本文件最该被测的部分，所以拆成纯函数 resolveAssetPath()。
 */
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

/** 唯一允许的 host（大小写不敏感比较；写死避免 app://anything/ 都被当成合法） */
const APP_HOST = 'bundle';

/** 扩展名 → MIME。只在走 fs 兜底路径时用；优先让 net.fetch 自己判。 */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
};

/**
 * 把 app:// URL 解析成磁盘路径。**纯函数，不碰 Electron**，方便单测。
 *
 * @param {string} distDir dist 目录的绝对路径
 * @param {string} rawUrl  形如 app://bundle/index.html
 * @returns {{ ok: boolean, file?: string, mime?: string, status?: number, reason?: string }}
 */
function resolveAssetPath(distDir, rawUrl) {
  if (!distDir || typeof distDir !== 'string') {
    return { ok: false, status: 500, reason: 'distDir 未配置' };
  }
  const raw = String(rawUrl == null ? '' : rawUrl);
  let u;
  try {
    u = new URL(raw);
  } catch (e) {
    return { ok: false, status: 400, reason: 'URL 解析失败' };
  }

  if (u.protocol !== 'app:') return { ok: false, status: 400, reason: '协议不对：' + u.protocol };
  // WHATWG 对非特殊协议不会自动小写 host（APP://BUNDLE/x 的 host 仍是 BUNDLE），这里显式不敏感
  if (String(u.host || '').toLowerCase() !== APP_HOST) {
    return { ok: false, status: 404, reason: '未知 host：' + u.host };
  }

  /* 1) URL 解析阶段会把明文 `/../` 折叠掉（app://bundle/../../etc/passwd → /etc/passwd），
   *    为了「越界必须拒绝」的语义更直白，先在原始 URL 的路径段里显式挡一次 `..`。 */
  const rawPath = raw.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, '').split(/[?#]/)[0] || '';
  let rawDecoded = rawPath;
  try {
    rawDecoded = decodeURIComponent(rawPath);
  } catch (e) {
    return { ok: false, status: 400, reason: '路径编码不合法' };
  }
  const rawNorm = rawDecoded.replace(/\\/g, '/');
  if (/(^|\/)\.\.(\/|$)/.test(rawNorm)) {
    return { ok: false, status: 403, reason: '越界：' + rawNorm.replace(/^\/+/, '') };
  }

  /* decodeURIComponent 会把 %2e%2e%2f 还原成 ../，所以必须先解码再判穿越 */
  let pathname;
  try {
    pathname = decodeURIComponent(u.pathname || '/');
  } catch (e) {
    return { ok: false, status: 400, reason: '路径编码不合法' };
  }

  // 空路径 / 目录 → index.html（app://bundle/ 或 app://bundle/assets/ 这种）
  if (!pathname || pathname === '/') pathname = '/index.html';
  else if (/\/$/.test(pathname)) pathname += 'index.html';

  /* Windows 上反斜杠也是分隔符，先归一成正斜杠再处理 */
  const normalized = pathname.replace(/\\/g, '/');

  /* 显式挡掉 NUL 字节（有些老 FS 会把它当截断符） */
  if (normalized.indexOf('\0') >= 0) return { ok: false, status: 400, reason: '路径含 NUL' };

  const distAbs = path.resolve(distDir);
  // 去掉开头的 /，否则 path.join 会把它当绝对路径、直接跳出 distDir
  const rel = normalized.replace(/^\/+/, '');
  const target = path.resolve(distAbs, rel);

  /**
   * 穿越判定用「解析后的绝对路径是否还在 distDir 内」，
   * 而不是看字符串里有没有 `..` —— 后者能被各种编码绕过。
   * 加 path.sep 是为了避免 /dist-evil 被当成 /dist 的子路径。
   */
  const distWithSep = distAbs.endsWith(path.sep) ? distAbs : distAbs + path.sep;
  if (target !== distAbs && !target.startsWith(distWithSep)) {
    return { ok: false, status: 403, reason: '越界：' + rel };
  }

  const ext = path.extname(target).toLowerCase();
  return { ok: true, status: 200, file: target, mime: MIME[ext] || 'application/octet-stream' };
}

/**
 * 造一个 protocol.handle 用的处理器。
 *
 * 优先 `net.fetch(file://…)`（Electron 官方推荐，MIME 由它判）；
 * 不可用时退回 fs 读 + 自带 MIME 表 —— 兜底路径也必须能跑，否则一个环境差异就是白屏。
 *
 * @param {{ distDir: string, net?: any, logger?: (msg: string) => void }} deps
 * @returns {(req: any) => Promise<Response>}
 */
function createHandler(deps) {
  const d = /** @type {{ distDir?: string, net?: any, logger?: (msg: string) => void }} */ (deps || {});
  const distDir = d.distDir;
  const net = d.net;
  const logger = typeof d.logger === 'function' ? d.logger : null;
  const log = (msg) => { if (logger) { try { logger(msg); } catch (e) { /* 日志失败不影响响应 */ } } };
  if (!distDir) throw new Error('createHandler 需要 distDir');

  return async function handle(req) {
    const resolved = resolveAssetPath(distDir, req && req.url);
    if (!resolved.ok) {
      log('[app://] 拒绝 ' + String(req && req.url) + ' -> ' + resolved.status + ' ' + resolved.reason);
      return new Response('Not allowed: ' + resolved.reason, {
        status: resolved.status || 403,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }

    /* 主路径：交给 net.fetch，MIME / range / 缓存头 / asar 读取它都处理 */
    if (net && typeof net.fetch === 'function') {
      try {
        const url = pathToFileURL(resolved.file).toString();
        const res = await net.fetch(url);
        if (res && res.ok) return res;
        log('[app://] net.fetch 返回 ' + (res && res.status) + '，改用 fs 兜底：' + resolved.file);
      } catch (e) {
        log('[app://] net.fetch 失败，改用 fs 兜底：' + ((e && e.message) || e));
      }
    }

    /* 兜底：自己读。打包进 asar 时 fs 也能读（Electron 的 asar 补丁） */
    try {
      const buf = fs.readFileSync(resolved.file);
      return new Response(buf, {
        status: 200,
        headers: { 'content-type': resolved.mime, 'cache-control': 'no-cache' },
      });
    } catch (e) {
      log('[app://] 读文件失败 ' + resolved.file + ' -> ' + ((e && e.message) || e));
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
  };
}

/**
 * 注册协议特权。**必须在 app ready 之前调用**，晚了 Electron 会忽略。
 *
 * Electron 37：`protocol.registerSchemesAsPrivileged` 是正确入口
 * （app.registerSchemesAsPrivileged 在部分版本已移除/不推荐，统一走 protocol）。
 *
 * @param {any} [protocolApi] electron 的 protocol 对象（测试里可传桩）
 */
function registerAppScheme(protocolApi) {
  const proto = protocolApi || require('electron').protocol;
  if (!proto || typeof proto.registerSchemesAsPrivileged !== 'function') {
    throw new Error('registerAppScheme 需要 protocol.registerSchemesAsPrivileged');
  }
  proto.registerSchemesAsPrivileged([
    {
      scheme: 'app',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);
}

/**
 * 把协议挂到 Electron 上（app ready 之后调用）。
 *
 * @param {string} distDir dist 目录绝对路径
 * @param {{ protocol?: any, net?: any, logger?: (msg: string) => void }} [deps]
 */
function registerAppProtocol(distDir, deps) {
  const d = deps || {};
  let electron = null;
  const getElectron = () => {
    if (!electron) electron = require('electron');
    return electron;
  };
  const proto = d.protocol || getElectron().protocol;
  const netApi = d.net || getElectron().net;
  if (!proto || typeof proto.handle !== 'function') {
    throw new Error('registerAppProtocol 需要 protocol.handle');
  }
  if (!distDir) throw new Error('registerAppProtocol 需要 distDir');
  proto.handle('app', createHandler({ distDir, net: netApi, logger: d.logger }));
}

/** 页面入口 URL（主窗口 / 小窗都从这里加载，查询串由调用方拼） */
function entryUrl() {
  return 'app://' + APP_HOST + '/index.html';
}

/** 拼带查询串的入口地址（search 形如 'window=palette'，不带 ?） */
function entryUrlWithSearch(search) {
  const q = String(search || '').replace(/^\?/, '');
  return q ? entryUrl() + '?' + q : entryUrl();
}

module.exports = {
  APP_HOST,
  MIME,
  resolveAssetPath,
  createHandler,
  registerAppScheme,
  registerAppProtocol,
  // 兼容上游命名（v0.97.0）：特权登记 / 安装
  registerPrivileged: registerAppScheme,
  entryUrl,
  entryUrlWithSearch,
};
