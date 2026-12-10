'use strict';

/**
 * update-chain.js —— 更新链路探针的**纯函数层**（借鉴清单 B1）。
 *
 * 为什么把判定抽出来：探针本体要起 curl 子进程、要读真实代理配置，这些没法稳定单测；
 * 而「该走哪个代理」「这次算成功还是失败」「耗时怎么读」这些**判断**必须可断言，
 * 否则探针自己错了也没人知道（参考 B3 的教训：门禁脚本本身没有测试）。
 */

/** curl 的 `-w` 输出格式：字段顺序即输出顺序，解析函数按同一顺序取值 */
const CURL_FORMAT = [
  'code=%{http_code}',
  'dns=%{time_namelookup}',
  'conn=%{time_connect}',
  'tls=%{time_appconnect}',
  'ttfb=%{time_starttransfer}',
  'total=%{time_total}',
  'redirects=%{num_redirects}',
  'url=%{url_effective}',
].join('|');

/** 环境变量里找代理，优先级与 curl 自身一致：https → http → all */
const PROXY_ENV_KEYS = Object.freeze(['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']);

/**
 * 从环境变量判断「本次该走哪个代理」。
 *
 * @param {Record<string, string|undefined>} env
 * @returns {{proxy: string, source: string}} `source` 是命中的变量名，没有则是 `none`
 */
function proxyFromEnv(env) {
  const e = env || {};
  for (const key of PROXY_ENV_KEYS) {
    const v = String(e[key] || '').trim();
    if (v) return { proxy: v, source: key };
  }
  return { proxy: '', source: 'none' };
}

/**
 * 解析 curl `-w` 的一行输出。
 *
 * 注意：`url=%{url_effective}` 放最后，因为它本身可能含 `|`；解析时按「前 N-1 个字段切分，
 * 剩下的全部归 url」处理。
 *
 * @param {string} stdout
 * @returns {{ok: boolean, code?: number, dns?: number, conn?: number, tls?: number, ttfb?: number, total?: number, redirects?: number, url?: string}}
 */
function parseCurlReport(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return { ok: false };
  const parts = raw.split('|');
  if (parts.length < 8) return { ok: false };
  // url 段可能是 `url=https://...`，也可能因为 curl 版本差异直接是裸地址：两种都收
  const rawUrl = parts.slice(7).join('|');
  const url = rawUrl.startsWith('url=') ? rawUrl.slice(4) : rawUrl;
  const num = (s) => {
    const v = Number(String(s || '').split('=')[1]);
    return Number.isFinite(v) ? v : null;
  };
  const code = num(parts[0]);
  const dns = num(parts[1]);
  const conn = num(parts[2]);
  const tls = num(parts[3]);
  const ttfb = num(parts[4]);
  const total = num(parts[5]);
  const redirects = num(parts[6]);
  if (code === null || total === null) return { ok: false };
  return { ok: true, code, dns, conn, tls, ttfb, total, redirects: redirects === null ? 0 : redirects, url };
}

/** curl 的退出码 → 人话（只列探针真会遇到的几个，其余给「curl 退出码 N」） */
const CURL_EXIT_TEXT = Object.freeze({
  5: '代理地址解析失败',
  6: '域名解析不了（断网 / DNS）',
  7: '连不上目标（端口不通 / 被墙 / 代理拒绝）',
  28: '超时',
  35: 'TLS 握手失败',
  56: '收数据被中断',
  60: '证书校验失败',
});

/**
 * 判定一次探测的结果。
 *
 * `kind` 只描述**发生了什么**（三档）：
 *   · `ok`   —— 拿到了 2xx/3xx；
 *   · `http` —— 连上了但服务端回错误码（4xx/5xx），是服务端问题，不是网络；
 *   · `net`  —— 根本没连上（curl 非 0 退出 / 没有响应码）。
 *
 * `pass` 才是**这次探测算不算通过**，它取决于场景预期：
 *   · 普通场景：pass = kind === 'ok'；
 *   · 断网模拟（expectFail）：pass = kind === 'net' —— 「断网时确实连不上」才是通过；
 *     反过来，断网场景居然通了，说明模拟没生效（代理没被忽略），必须红。
 *
 * 这两件事必须分开：1.44.0 第一版把 `expected` 当通过标记，结果断网场景「按预期失败」
 * 也被算成失败，探针自己报假红。
 *
 * @param {{exitCode?: number, report?: {ok: boolean, code?: number, total?: number}, expectFail?: boolean}} input
 * @returns {{kind: 'ok'|'http'|'net', code: number|null, text: string, pass: boolean, expectFail: boolean}}
 */
function classifyProbe(input) {
  const i = input || {};
  const exitCode = typeof i.exitCode === 'number' ? i.exitCode : null;
  const rep = i.report && i.report.ok ? i.report : null;
  const expectFail = i.expectFail === true;

  if (exitCode !== 0 || !rep) {
    const why = CURL_EXIT_TEXT[exitCode] || `curl 退出码 ${exitCode === null ? '未知' : exitCode}`;
    return { kind: 'net', code: null, text: why, pass: expectFail, expectFail };
  }
  if (rep.code >= 400) {
    return { kind: 'http', code: rep.code, text: `服务端回了 HTTP ${rep.code}`, pass: false, expectFail };
  }
  if (expectFail) {
    return { kind: 'ok', code: rep.code, text: '预期失败但请求成功了（断网模拟未生效）', pass: false, expectFail };
  }
  return { kind: 'ok', code: rep.code, text: '正常', pass: true, expectFail };
}

/**
 * 探针整体是否通过：每一条 `pass` 都为真。
 *
 * @param {Array<{pass: boolean}>} results
 * @returns {{ok: boolean, failed: number}}
 */
function summarize(results) {
  const list = Array.isArray(results) ? results : [];
  let failed = 0;
  for (const r of list) {
    if (!r || r.pass !== true) failed += 1;
  }
  return { ok: failed === 0, failed };
}

module.exports = {
  CURL_FORMAT,
  PROXY_ENV_KEYS,
  CURL_EXIT_TEXT,
  proxyFromEnv,
  parseCurlReport,
  classifyProbe,
  summarize,
};
