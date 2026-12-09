/**
 * 1.39 · ④ 登录态 cookie 落盘/回放 的三级自检 + 反证（t9 验收用，可重复执行）
 *
 * 为什么要有这个脚本：
 * `docs/契约-代码工具-1.39.md` v1.2 的 **④-10 要求「应用外探测」**（Q6 判决否决了 `cookieProbe` 出参），
 * 而 `docs/契约-元素库-1.37.md` 又要求「登录 → 关应用 → 重开 → 体检 = logged-in」可复现（④-11）。
 * 本脚本把这两条合成一条命令：起本地桩站点（**会话 cookie**，无 `Expires`/`Max-Age`）→ 真体检 → 读文件判 L1/L2
 * → 关应用重开再体检判 L3 → 最后**清桶反证**（必须抓不到登录态，证明不是「永远绿」）。
 *
 * 判据（L1/L2/L3 与反证，逐条打印 ✓/✗）：
 *   L1 文件级：`<桶>\Default\Network\Cookies`（旧版回落 `Default\Cookies`）存在、`Length > 0`、`LastWriteTime >= 登录时刻`
 *   L2 存档级：`<桶>\.pm-state.json` 的 `cookies.length > 0`，且至少一条 `domain` 命中目标主机
 *   L3 端到端：关闭应用 → 重开 → 再体检 = `logged-in` / `criterion-hit`
 *   反证 A：清桶后 `createBucket:false` → 必须 `logged-out` / `bucket-missing`（不是 logged-in）
 *   反证 B：清桶 + 桩站点关掉自动登录 + `timeoutMs:30000` → 必须 `unknown` + `truncated:true`（AC-CK-06：超时≠没登录）
 *
 * 跑法（先 `npm run build:renderer`；本脚本不写仓库文件，工作目录与桶全部落系统临时目录）：
 *   node scripts/verify-139-cookie.js
 *   PM_UI_PORT=9851 PM_STUB_PORT=0 node scripts/verify-139-cookie.js     # 可选：改端口（0 = 随机）
 *
 * ## 前置
 * 1. `npm ci` + `npm run build:renderer`（脚本强制加载 dist 产物）；
 * 2. 本机有 **node + playwright（`el:deps` 两盏灯绿）+ Chrome/Edge**：体检/试跑要在子进程里真起浏览器；
 * 3. 不联网、不读 vault、不写仓库；桩站点与桶都在系统临时目录。
 *
 * ## 退出码（**SKIP ≠ 失败**）
 * - `0` 五条判据全 ✓，**或**前置缺项时**明确 SKIP**（打印 `SKIP（原因）—— 不计失败`）；
 * - `1` 跑了但判据 ✗（打印原因与原始回执）；
 * - `2` 仅在 `--strict` 下、前置缺项时使用（CI 想把它当硬门时加 `--strict`）。
 *
 * 什么时候会 SKIP：没有 electron.exe / 没有 dist/index.html / `el:deps` 有灯不绿（没装 node 或 playwright）/
 * 显式 `PM_FORCE_SKIP=1`。设计意图是：**没环境就说没验，不许假失败，也不许当成通过**。
 *
 * ## 想接进 `npm run check`？
 * 本卡 inScope 不含 `package.json`，所以**没有**改 `check`；接法是下一张卡的一行改动：
 * `"check:cookie": "node scripts/verify-139-cookie.js"`（不带 `--strict`，缺环境时 exit 0 + SKIP）。
 * 门要硬起来时再用 `--strict`（缺环境 exit 2）。
 */
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const CDP_PORT = Number(process.env.PM_UI_PORT || 9851);
const STUB_PORT = Number(process.env.PM_STUB_PORT || 0);
/** SKIP：前置缺项时**明确跳过**（不是失败）。--strict 时才 exit 2。 */
const STRICT = process.argv.includes('--strict');
const skip = (reason) => {
  console.log('SKIP（' + reason + '）—— 不计失败；本脚本未做任何断言');
  console.log('  想让它成为硬门：加 --strict（缺环境时 exit 2）');
  process.exit(STRICT ? 2 : 0);
};
/**
 * 测试口令（契约 D4-8 / SEC-R3-06）：**仓库里不留任何口令字面量**。
 * 取值与 `scripts/lib/probe-app.js` 的 `PW_INFO` 是同一份实现：`PM_PROBE_PW` → 缺省则本次运行
 * 随机生成（只用于临时 profile，跑完随目录一起删），stdout 只打脱敏提示、不打印明文。
 */
const { PW, PW_INFO } = require('./lib/probe-app');

console.log(PW_INFO.note);
const SESSION_COOKIE = 'pm139session';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { pass += 1; console.log(`✓ ${name}${extra ? `  → ${extra}` : ''}`); }
  else { fail += 1; console.log(`✗ ${name}${extra ? `  → ${extra}` : ''}`); }
};

/* ------------------------------------------------------------------ 桩站点 */
/**
 * 行为：
 *  - `GET /`：无 `SESSION_COOKIE` → 登录页（含 `input[type=password]`，自动登录开关打开时由页面内脚本自动提交，
 *    用来**确定性地**模拟「用户登录完成」；开关关闭时停在这里，用于超时/未登录路径）。
 *  - `POST /login`：下发**会话 cookie**（`Set-Cookie` 不带 Expires/Max-Age，正是 R2 那条根因的形状）→ 302 `/home`。
 *  - `GET /home`：带 `SESSION_COOKIE` → 已登录页（含 `#logged-in-flag` 作为体检的 `criterion`）。
 */
function startStub() {
  const state = { autoLogin: true, logins: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const hasCookie = String(req.headers.cookie || '').includes(`${SESSION_COOKIE}=`);

    if (url.pathname === '/auto-login') {
      state.autoLogin = url.searchParams.get('on') === '1';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ autoLogin: state.autoLogin, logins: state.logins }));
      return;
    }
    if (url.pathname === '/stats') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ autoLogin: state.autoLogin, logins: state.logins }));
      return;
    }
    if (url.pathname === '/login' && req.method === 'POST') {
      state.logins += 1;
      res.writeHead(302, {
        // 会话 cookie：故意不带 Expires / Max-Age（Chrome 关窗即丢，1.39 的 P0-② 负责跨进程带过来）
        'Set-Cookie': `${SESSION_COOKIE}=stub-${Date.now()}; Path=/; HttpOnly; SameSite=Lax`,
        Location: '/home',
      });
      res.end();
      return;
    }
    if (url.pathname === '/home' || (url.pathname === '/' && hasCookie)) {
      if (!hasCookie) { res.writeHead(302, { Location: '/' }); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><meta charset="utf-8"><title>已登录</title></head><body>'
        + '<h1>桩站点 · 已登录</h1><div id="logged-in-flag">已登录</div></body></html>');
      return;
    }
    /* 登录页 */
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><meta charset="utf-8"><title>桩站点 · 登录</title></head><body>'
      + '<h1>桩站点登录</h1>'
      + '<form id="f" method="post" action="/login">'
      + '<label>账号 <input name="u" value="probe"></label>'
      + '<label>口令 <input type="password" name="p" value="probe"></label>'
      + '<button type="submit">登录</button>'
      + '</form>'
      + (state.autoLogin
        ? '<script>document.getElementById("f").submit();</script>'
        : '<p id="manual">（自动登录已关闭：此页面停在登录页）</p>')
      + '</body></html>');
  });
  return new Promise((resolve) => {
    server.listen(STUB_PORT, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
  });
}

/* ------------------------------------------------------------------ CDP */
async function attach(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();
  const send = (method, params = {}) => new Promise((res) => {
    const id = ++seq;
    pending.set(id, res);
    ws.send(JSON.stringify({ id, method, params }));
  });
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg.result); pending.delete(msg.id); }
  };
  await new Promise((r) => { ws.onopen = r; });
  await send('Runtime.enable');
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r && r.exceptionDetails) console.log('EX', String(r.exceptionDetails.exception?.description || '').slice(0, 300));
    return r && r.result ? r.result.value : undefined;
  };
  const waitFor = async (expr, ms = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (await ev(expr)) return true; await sleep(250); }
    return false;
  };
  return { ev, waitFor, close: () => ws.close() };
}

const setNativeValue = `(el, v) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el.constructor.prototype;
  const d = Object.getOwnPropertyDescriptor(proto, 'value');
  d.set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}`;

/* ------------------------------------------------------------------ 起停应用 */
async function startApp(userDataDir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.PM_USE_DIST = '1';
  const app = spawn(EXE, ['.', '--no-sandbox', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${userDataDir}`], {
    env, cwd: ROOT, windowsHide: true,
  });
  let target = null;
  for (let i = 0; i < 90; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && !String(t.url || '').startsWith('devtools://'));
      if (target) break;
    } catch { /* not ready */ }
    await sleep(400);
  }
  if (!target) { try { app.kill(); } catch { /* ignore */ } throw new Error('应用没起来（CDP 无 page target）'); }
  const M = await attach(target.webSocketDebuggerUrl);
  await sleep(1000);

  /* 首次 = 设置主密码；再次启动 = 用同一个主密码登录 */
  const setup = await M.waitFor(`[...document.querySelectorAll('button')].some(b => /设置主密码并开始使用/.test(b.textContent))`, 20000);
  if (setup) {
    await M.ev(`(() => {
      const set = ${setNativeValue};
      [...document.querySelectorAll('input[type=password]')].forEach((i) => set(i, ${JSON.stringify(PW)}));
      const hint = document.querySelector('input[placeholder*="提示"]');
      if (hint) set(hint, 'probe');
      const b = [...document.querySelectorAll('button')].find(x => /设置主密码并开始使用/.test(x.textContent));
      if (b) b.click();
      return true;
    })()`);
    await sleep(3200);
  } else {
    // 重开应用的登录：**容错**（按钮文案/渲染时机在不同构建里会变，早先版本用精确正则偶发点不到按钮）
    const loginReady = await M.waitFor(`!!document.querySelector('input[type=password]')`, 20000);
    if (loginReady) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await M.ev(`(() => {
          const set = ${setNativeValue};
          const p = document.querySelector('input[type=password]');
          if (p) { set(p, ${JSON.stringify(PW)}); p.focus(); }
          const cands = [...document.querySelectorAll('button')].filter((x) => /解锁|登录|进入/.test(x.textContent || '') && !x.disabled);
          if (cands.length) cands[0].click();
          if (p) p.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          return cands.length;
        })()`);
        const ok = await M.waitFor(`!!document.querySelector('.nav-item')`, 8000);
        if (ok) break;
      }
    }
  }
  const unlocked = await M.waitFor(`!!document.querySelector('.nav-item')`, 25000);
  if (!unlocked) { M.close(); try { app.kill(); } catch { /* ignore */ } throw new Error('解锁/登录失败（主密码或首次设置流程变了）'); }
  return { app, M, kill: () => { try { M.close(); } catch { /* ignore */ } try { app.kill(); } catch { /* ignore */ } } };
}

const runAuthCheck = (M, input) => M.ev(`(async () => {
  const r = await window.electronAPI.elAuthCheck(${JSON.stringify(input)});
  return r;
})()`);

(async () => {
  if (process.env.PM_FORCE_SKIP === '1') skip('PM_FORCE_SKIP=1（人工强制跳过，用于验证 skip 语义）');
  if (!fs.existsSync(EXE)) skip('找不到 node_modules/electron/dist/electron.exe，先 npm ci');
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) skip('没有 dist/index.html，先 npm run build:renderer');

  const stub = await startStub();
  const TARGET = `http://127.0.0.1:${stub.port}/`;
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-139-cookie-'));
  const workDir = path.join(ud, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  console.log(`桩站点：${TARGET}（会话 cookie = ${SESSION_COOKIE}，无 Expires/Max-Age）`);
  console.log(`临时数据目录：${ud}\n`);

  let app1 = null;
  let app2 = null;
  try {
    /* ---------------- 第一段：登录 ---------------- */
    app1 = await startApp(ud);
    const deps = await app1.M.ev('(async () => await window.electronAPI.elDeps({ dir: ' + JSON.stringify(workDir) + ' }))()');
    const lamps = (deps && deps.data && Array.isArray(deps.data.lamps)) ? deps.data.lamps : [];
    const depsOk = !!(deps && deps.success && deps.data && deps.data.ready === true
      && lamps.every((l) => l.state === 'green'));
    if (!depsOk) {
      app1.kill(); stub.server.close();
      skip('el:deps 有灯不绿（需要 node + playwright 才能真起浏览器）：' + String(JSON.stringify(deps && deps.data)).slice(0, 160));
    }
    check('⓪ 环境就绪（el:deps 两盏灯绿）', depsOk, JSON.stringify(deps.data).slice(0, 200));

    const ensured = await app1.M.ev(`(async () => await window.electronAPI.elProfileBucket({ op: 'ensure', dir: ${JSON.stringify(workDir)}, url: ${JSON.stringify(TARGET)} }))()`);
    const bucketHash = ensured && ensured.success && ensured.data && ensured.data.bucket && ensured.data.bucket.hash;
    check('① 桶已建立（op:ensure）', !!bucketHash, String(bucketHash));
    if (!bucketHash) throw new Error('ensure 失败：' + JSON.stringify(ensured));
    const bucketDir = path.join(workDir, '.pm-profile', `p-${bucketHash}`);

    const loginAt = new Date();
    console.log(`\n—— 第一次体检（空桶 → 桩站点自动登录 → 判 logged-in），startedAt=${loginAt.toISOString()}`);
    const r1 = await runAuthCheck(app1.M, {
      dir: workDir, url: TARGET, criterion: { kind: 'css', locator: '#logged-in-flag' }, timeoutMs: 180000,
    });
    const d1 = (r1 && r1.data) || {};
    check('② 首次体检 = logged-in / criterion-hit',
      d1.verdict === 'logged-in' && d1.reason === 'criterion-hit',
      `verdict=${d1.verdict} reason=${d1.reason} ms=${d1.ms} truncated=${d1.truncated}`);
    check('②b 桶 hash 与 ensure 一致（同桶同源）',
      !!(d1.bucket && d1.bucket.hash === bucketHash),
      `回执 bucket.hash=${d1.bucket && d1.bucket.hash}`);

    /* ---------------- L1 / L2（应用外探测，契约 ④-10） ---------------- */
    const cookieCandidates = [
      path.join(bucketDir, 'Default', 'Network', 'Cookies'),
      path.join(bucketDir, 'Default', 'Cookies'),
    ];
    const cookieFile = cookieCandidates.find((p) => fs.existsSync(p));
    const st = cookieFile ? fs.statSync(cookieFile) : null;
    console.log(`\n—— L1 文件级探测`);
    console.log(`  ${cookieFile || '(两个候选路径都不存在)'}`);
    if (st) console.log(`  Length=${st.size}  LastWriteTime=${st.mtime.toISOString()}`);
    check('L1 cookie 库存在 且 Length>0 且 mtime ≥ 登录时刻',
      !!st && st.size > 0 && st.mtime.getTime() >= loginAt.getTime() - 2000,
      st ? `size=${st.size} mtime=${st.mtime.toISOString()}` : '文件不存在');

    const statePath = path.join(bucketDir, '.pm-state.json');
    let stateJson = null;
    try { stateJson = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { stateJson = null; }
    const cookies = (stateJson && Array.isArray(stateJson.cookies)) ? stateJson.cookies : [];
    const hostHit = cookies.some((c) => String(c && c.domain || '').includes('127.0.0.1'));
    console.log(`\n—— L2 存档级探测：${statePath}`);
    console.log(`  exists=${fs.existsSync(statePath)}  cookies.length=${cookies.length}  domain 命中 127.0.0.1=${hostHit}`);
    if (cookies.length) console.log(`  首条：${JSON.stringify({ name: cookies[0].name, domain: cookies[0].domain, expires: cookies[0].expires })}`);
    check('L2 .pm-state.json 存在 且 cookies.length>0 且 domain 命中目标主机',
      cookies.length > 0 && hostHit, `length=${cookies.length} hostHit=${hostHit}`);

    /* ---------------- 关应用 → 重开 → L3 ---------------- */
    console.log('\n—— 关闭应用（模拟用户退出）');
    app1.kill();
    app1 = null;
    await sleep(2500);

    app2 = await startApp(ud);
    console.log('—— 重开应用（同一个 userData，主密码重新解锁）');
    const r2 = await runAuthCheck(app2.M, {
      dir: workDir, url: TARGET, criterion: { kind: 'css', locator: '#logged-in-flag' }, timeoutMs: 180000,
    });
    const d2 = (r2 && r2.data) || {};
    const stats1 = await (await fetch(`${TARGET}stats`)).json();
    check('L3 重开应用后再体检 = logged-in / criterion-hit（跨进程回放生效）',
      d2.verdict === 'logged-in' && d2.reason === 'criterion-hit',
      `verdict=${d2.verdict} reason=${d2.reason} ms=${d2.ms} 桩站点累计登录次数=${stats1.logins}`);
    console.log(`  · 若 L3 靠「重新登录一次」通过，桩站点登录次数会 +1；首次登录后应为 1，当前 ${stats1.logins}`);

    /* ---------------- 反证 A：清桶 → bucket-missing / logged-out ---------------- */
    console.log('\n—— 反证 A：清桶后体检必须抓不到登录态（证明不是「永远绿」）');
    const cleared = await app2.M.ev(`(async () => await window.electronAPI.elProfileClear({ dir: ${JSON.stringify(workDir)}, scope: 'bucket', bucket: { hash: ${JSON.stringify(bucketHash)} } }))()`);
    check('反证 A-0 清桶成功', !!(cleared && cleared.success), String(JSON.stringify(cleared && (cleared.data || cleared))).slice(0, 180));
    const r3 = await runAuthCheck(app2.M, {
      dir: workDir, url: TARGET, criterion: { kind: 'css', locator: '#logged-in-flag' }, createBucket: false, timeoutMs: 60000,
    });
    const d3 = (r3 && r3.data) || {};
    check('反证 A-1 清桶后 = logged-out / bucket-missing（不是 logged-in）',
      d3.verdict === 'logged-out' && d3.reason === 'bucket-missing',
      `verdict=${d3.verdict} reason=${d3.reason}`);

    /* ---------------- 反证 B：看得见登录页 → logged-out / login-form（不许「未命中」） ----------------
     * 口径订正（本脚本第一版判错过，留档）：契约 ④-05 的「`timedOut===true` → unknown」指的是**进程被杀**那条路径
     * （纯函数 `verdictFromProbe(null,{timedOut:true})`，由 `elAuthCheck.test.ts` 锁）。本场景进程没被杀、
     * 而且看得见登录页（第 3 层证据齐全）→ 给 `logged-out / login-form` 是**有证据的结论**，不是 fail-closed。
     */
    console.log('\n—— 反证 B：桩站点关掉自动登录 + 30s 预算 → 必须 logged-out/login-form（不是 unknown、不是「未命中」）');
    await fetch(`${TARGET}auto-login?on=0`);
    const r4 = await runAuthCheck(app2.M, {
      dir: workDir, url: TARGET, criterion: { kind: 'css', locator: '#logged-in-flag' }, timeoutMs: 30000,
    });
    const d4 = (r4 && r4.data) || {};
    const msg = String(d4.message || '');
    check('反证 B-1 未登录 = logged-out / login-form（看得见登录页时的正确定性，不是 unknown、不是「未命中」）',
      d4.verdict === 'logged-out' && d4.reason === 'login-form' && d4.truncated !== true,
      `verdict=${d4.verdict} reason=${d4.reason} truncated=${d4.truncated} ms=${d4.ms}`);
    check('反证 B-2 文案不得出现「未命中 / 没登录」式表述',
      !/未命中|选择器未命中/.test(msg),
      `message=${msg.slice(0, 90)}`);

    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
    app2.kill();
    stub.server.close();
    process.exit(fail ? 1 : 0);
  } catch (e) {
    console.error('✗ 脚本异常：', e && e.stack ? e.stack : e);
    try { if (app1) app1.kill(); } catch { /* ignore */ }
    try { if (app2) app2.kill(); } catch { /* ignore */ }
    try { stub.server.close(); } catch { /* ignore */ }
    process.exit(1);
  }
})();
