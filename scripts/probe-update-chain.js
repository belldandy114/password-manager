/**
 * 更新链路探针（借鉴清单 B1，P0）—— 跑 `npm run probe:update`。
 *
 * 为什么不能只测「接口能通」：真实升级链路上有三个容易骗人的环节 ——
 *   ① 走不走代理：应用用 Chromium 的 `net.request`（跟系统代理），而 Node 的 fetch 不跟；
 *      只测后者会在「公司配了系统代理」的机器上给出假绿；
 *   ② 重定向：API 给的是 `browser_download_url`，实际下载会 302 到 `objects.githubusercontent.com`，
 *      代理规则只放行前一段时，「能查版本」但「下载 0 字节」；
 *   ③ 断网：错误必须**快**且能说清是 DNS 还是超时，否则应用里表现成「检查更新转圈 10 秒」。
 *
 * 所以这里按三种场景各跑一遍（直连 / 环境代理 / 断网模拟），每跳打印 DNS、连接、TLS、
 * 首字节、总耗时与重定向次数，并明确写出「本次走了哪个代理」。
 *
 * 用法：
 *   npm run probe:update                # 三场景全跑
 *   npm run probe:update -- --only=proxy
 *   npm run probe:update -- --api=<url> # 换地址（默认取公开 Release API）
 *
 * 退出码：0 = 预期内的都通过；1 = 有预期内的失败（或断网场景居然成功了）。
 * 依赖：本机 `curl`（Win10+ 自带）。没有 curl 时只打印诊断，不跑真请求。
 */
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  CURL_FORMAT,
  proxyFromEnv,
  parseCurlReport,
  classifyProbe,
  summarize,
} = require('./lib/update-chain');

const DEFAULT_API = 'https://api.github.com/repos/belldandy114/password-manager/releases/latest';
const argOf = (name) => {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
};
const API = argOf('api') || DEFAULT_API;
const ONLY = argOf('only');
/**
 * 直连场景下「安装包这一跳」默认算**信息项**（不影响退出码）：
 * GitHub 的 release 资产会 302 到 objects.githubusercontent.com，国内直连常被挡，
 * 而应用内更新本来就走系统代理 —— 把它算红只会让探针在正常机器上永远红。
 * 想严格检查直连下载能力时加 `--strict-asset`。
 */
const STRICT_ASSET = process.argv.slice(2).includes('--strict-asset');

/**
 * 探测 curl 是否可用。
 *
 * ⚠️ 为什么不能只 try/catch 返回布尔：本机实测同一条命令**间歇性**起不来
 * （安全策略拦截子进程时抛 EPERM/EACCES，和「没装」抛 ENOENT 是两回事）。
 * 返回具体原因，才不会把「被拦」误报成「没装 curl」。
 *
 * @returns {{ok: boolean, code: 'ok'|'missing'|'unusable', detail: string}}
 */
function detectCurl() {
  for (let i = 0; i < 2; i += 1) {
    try {
      const out = execFileSync('curl', ['--version'], { encoding: 'utf8', timeout: 15000 });
      return { ok: true, code: 'ok', detail: String(out).split('\n')[0].trim() };
    } catch (e) {
      const code = String((e && e.code) || '');
      if (code === 'ENOENT') return { ok: false, code: 'missing', detail: 'PATH 里找不到 curl' };
      if (i === 1) return { ok: false, code: 'unusable', detail: `${code || 'unknown'}：${String((e && e.message) || e).split('\n')[0].slice(0, 120)}` };
    }
  }
  return { ok: false, code: 'unusable', detail: '未知原因' };
}

/**
 * 没有 curl 时的兜底：Node 的 https 直连（**不读系统代理**，只验「直连能不能通」）。
 * 计时只有总耗时 —— 够判断「通不通」，不够看分跳，够用就行。
 */
function httpsProbe(url, timeoutMs = 12000) {
  const https = require('https');
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const fin = (v) => { if (!settled) { settled = true; resolve(v); } };
    let req;
    try {
      req = https.request(url, { method: 'HEAD', headers: { 'user-agent': 'password-manager-probe' } }, (res) => {
        const total = (Date.now() - started) / 1000;
        res.resume();
        fin({ exitCode: 0, report: { ok: true, code: res.statusCode, dns: 0, conn: 0, tls: 0, ttfb: total, total, redirects: 0, url }, stderr: '' });
      });
    } catch (e) {
      fin({ exitCode: 7, report: { ok: false }, stderr: String((e && e.message) || e) });
      return;
    }
    req.setTimeout(timeoutMs, () => { try { req.destroy(); } catch { /* ignore */ } fin({ exitCode: 28, report: { ok: false }, stderr: 'timeout' }); });
    req.on('error', (e) => fin({ exitCode: 7, report: { ok: false }, stderr: String((e && e.message) || e) }));
    req.end();
  });
}

/**
 * 跑一次 curl，返回 { exitCode, report, stderr }。
 * `--noproxy '*'` 用于「直连」场景：显式忽略环境里的 http(s)_proxy。
 */
function curlCmd(url, { proxy = '', noproxy = false, timeoutSec = 10, head = false } = {}) {
  const args = [
    '-sS',
    '-o', process.platform === 'win32' ? 'NUL' : '/dev/null',
    '-L',
    '--connect-timeout', '5',
    '--max-time', String(timeoutSec),
    '-w', CURL_FORMAT,
  ];
  if (head) args.push('-I');
  if (noproxy) args.push('--noproxy', '*');
  if (proxy) args.push('-x', proxy);
  args.push(url);
  try {
    const out = execFileSync('curl', args, { encoding: 'utf8', timeout: (timeoutSec + 5) * 1000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { exitCode: 0, report: parseCurlReport(out), stderr: '' };
  } catch (e) {
    // curl 失败时 -w 的输出仍可能落在 stdout（我们已重定向到 NUL，所以这里拿不到报告）
    return { exitCode: typeof e.status === 'number' ? e.status : null, report: { ok: false }, stderr: String(e.stderr || '') };
  }
}

const fmt = (s) => `${(Number(s || 0) * 1000).toFixed(0)}ms`;

function printRow(label, r, optional = false) {
  const v = classifyProbe({ exitCode: r.exitCode, report: r.report, expectFail: r.expectFail });
  // 断网模拟 / 信息项都用「·」标：它们失败不该和真红混在一起
  const mark = v.pass ? '✓' : (v.expectFail || optional ? '·' : '✗');
  if (!r.report || !r.report.ok) {
    console.log(`  ${mark} ${label.padEnd(10)} ${v.kind.padEnd(4)} ${v.text}`);
    return v;
  }
  const rep = r.report;
  console.log(
    `  ${mark} ${label.padEnd(10)} HTTP ${String(rep.code).padEnd(3)} ` +
    `dns ${fmt(rep.dns)} · conn ${fmt(rep.conn)} · tls ${fmt(rep.tls)} · ttfb ${fmt(rep.ttfb)} · ` +
    `总 ${fmt(rep.total)} · 重定向 ${rep.redirects}`
  );
  return v;
}

/** 从 Release API 的 JSON 里取第一个 .exe 的下载地址（与主进程 fetchLatestRelease 同口径） */
function readAssetUrl(proxy, noproxy) {
  const tmp = path.join(os.tmpdir(), `pm-update-probe-${process.pid}.json`);
  const args = ['-sS', '-L', '--connect-timeout', '5', '--max-time', '15', '-o', tmp];
  if (noproxy) args.push('--noproxy', '*');
  if (proxy) args.push('-x', proxy);
  args.push(API);
  try {
    execFileSync('curl', args, { timeout: 25000, stdio: 'ignore' });
    const json = JSON.parse(fs.readFileSync(tmp, 'utf8'));
    const asset = Array.isArray(json.assets) ? json.assets.find((a) => /\.exe$/i.test(a.name || '')) : null;
    return asset && asset.browser_download_url ? String(asset.browser_download_url) : '';
  } catch {
    return '';
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* 临时文件删不掉不影响结论 */ }
  }
}

async function run() {
  const envProxy = proxyFromEnv(process.env);
  console.log('更新链路探针');
  console.log(`  目标 API：${API}`);
  console.log(`  环境代理：${envProxy.proxy ? `${envProxy.proxy}（来自 ${envProxy.source}）` : '未配置（HTTPS_PROXY / HTTP_PROXY / ALL_PROXY 都没有）'}`);
  console.log('  说明：应用实际走 Chromium 的 net.request（跟随系统代理）；本探针用 curl 显式指定代理来复现同一跳\n');

  const curl = detectCurl();
  if (!curl.ok) {
    if (curl.code === 'missing') {
      console.log('✗ 本机没有 curl：只打印配置，不做真请求。装 curl（Win10+ 自带）后重跑。');
      return 2;
    }
    console.log(`⚠ curl 起不来（${curl.detail}）—— 多半是安全策略拦了子进程。`);
    console.log('  改用 Node 直连兜底：只能验「直连通不通」，验不了代理与分跳耗时，装好 curl 后重跑可看全貌。');
  } else {
    console.log(`  curl：${curl.detail}\n`);
  }

  const results = [];
  const scenarios = [
    {
      id: 'direct',
      label: '直连',
      // --noproxy '*' + 清掉代理：模拟「没有代理」的机器
      opts: { noproxy: true, assetOptional: true },
    },
    {
      id: 'proxy',
      label: '经代理',
      opts: envProxy.proxy ? { proxy: envProxy.proxy } : null,
    },
    {
      id: 'offline',
      label: '断网模拟',
      // .invalid 是保留域名（RFC 2606），保证解析不到；预期失败，且要快
      opts: { noproxy: true, url: 'https://no-such-host-for-probe.invalid/latest', expectFail: true, timeoutSec: 6 },
    },
  ];

  for (const sc of scenarios) {
    if (ONLY && ONLY !== sc.id) continue;
    console.log(`── 场景：${sc.label}（${sc.id}）`);
    if (!sc.opts) {
      console.log('  · 跳过：没有配代理，这一档无从复现（设 HTTPS_PROXY=... 后重跑）\n');
      continue;
    }
    if (!curl.ok && sc.id !== 'direct') {
      console.log('  · 跳过：需要 curl（代理/断网场景靠 curl 的 -x / --noproxy 复现）\n');
      continue;
    }
    const url = sc.opts.url || API;
    const apiRow = curl.ok ? curlCmd(url, sc.opts) : await httpsProbe(url);
    apiRow.expectFail = sc.opts.expectFail === true;
    const v1 = printRow('API', apiRow);
    results.push(v1);
    if (!sc.opts.expectFail && v1.kind === 'ok' && v1.pass) {
      const assetUrl = readAssetUrl(sc.opts.proxy, sc.opts.noproxy);
      if (assetUrl) {
        const assetRow = curlCmd(assetUrl, { ...sc.opts, head: true });
        assetRow.expectFail = false;
        const optional = sc.opts.assetOptional === true && !STRICT_ASSET;
        const av = printRow('安装包', assetRow, optional);
        if (optional && !av.pass) {
          // 不翻成绿，也不报红：如实说明「这一段不通，所以更新必须走代理」
          console.log('  · 直连下载不可用（GitHub 资源域名常被挡）：这正是应用内更新要走代理/系统代理的原因');
          av.pass = true;
        }
        results.push(av);
        console.log(`  · 安装包地址：${assetUrl.replace(/^https:\/\//, '').slice(0, 80)}…`);
      } else {
        console.log('  · 安装包：API 里没取到 .exe 直链（跳过这一跳）');
      }
    }
    console.log('');
  }

  const sum = summarize(results);
  console.log(sum.ok ? '✓ 链路符合预期' : `✗ 有 ${sum.failed} 条预期内的探测失败（见上面的 ✗）`);
  return sum.ok ? 0 : 1;
}

run().then((code) => process.exit(code));
