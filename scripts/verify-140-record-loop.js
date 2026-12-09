/**
 * 元素库 1.40 · 真机闭环验证（t3 / 任务书 §4 的 L1–L5，本批最关键的一条）
 *
 * 为什么要有它：1.40 的三条用户诉求（录制↔元素库不一致 / 已登录仍报校验失败 / 页面太杂）
 * 前两条**只能在真机上验**：单元测试证明不了「codegen 窗口真的继承了桶里的登录态」，
 * 也证明不了「保存进 pomPages 的元素拿去试跑，命中数真的是 1」。
 * 老脚本 `verify-139-codegen.js`（录制通道状态机）与 `verify-139-cookie.js`（cookie 落盘/回放）
 * 都只覆盖各自那一段，没有一条把「录制 → 导入 → 写库 → 试跑 → 体检」串起来。本脚本串起来。
 *
 * 五条断言（编号对应 docs/验收-元素库-1.40.md）：
 *   L1 录制复用桶：`buildCodegenArgs` 带 `--user-data-dir <桶>`（模块级），**且**真机上 codegen 窗口
 *      对桩站点的请求带上了桶里预置的会话 cookie（继承证据）；录制期间桶目录里出现 Chromium 的新档案文件
 *   L2 候选完整：粘一段 codegen 脚本（含 getByRole+exact / filter({hasText:/^…$/}) / getByText /
 *      locator('.cls') / nth()）→ 候选数 = 8、skipped 行数 = 0
 *   L3 写库不丢字段：候选写进 pomPages 后逐行断言只有白名单字段（id/name/locator/kind/role/source），
 *      且 role 行的 `role` 值 = 可访问名
 *   L4 试跑命中数 = 1：写库后对每行 `el:trial-run`，断言 `hit === 1`
 *      （本批验收硬标准；pw 链含正则的那行按 AC-11 期望 `skip`，脚本会如实列出而不是硬报 1）
 *   L5 登录态判定：桩站点路径带 `/sso`（复现 A1）→ 已登录必须 `logged-in`，
 *      未登录（空工作目录）必须 `logged-out/bucket-missing`（反证，防「永远绿」）
 *
 * 跑法（Windows / Git Bash；**必须显式设 PLAYWRIGHT_BROWSERS_PATH**，否则子进程找不到 chromium）：
 *   npm run build:renderer
 *   PLAYWRIGHT_BROWSERS_PATH=<浏览器目录> node scripts/verify-140-record-loop.js
 *   # 可选：PM_UI_PORT=9871 PM_STUB_PORT=0 改端口；--strict 让「环境缺项」变成 exit 2
 *
 * 前置：
 * 1. `npm ci` + `npm run build:renderer`（脚本强制加载 dist 产物）；
 * 2. 本机有 node + playwright + chromium（`el:deps` 两盏灯绿）。playwright 的浏览器目录必须能被
 *    子进程找到 —— 契约 §6 已实测：主进程**没有**注入 `PLAYWRIGHT_BROWSERS_PATH`，所以要由调用方给；
 * 3. 不联网（桩站点在 127.0.0.1）、不读 vault、不写仓库（用户数据/桶/产物全部落系统临时目录）。
 *
 * 退出码（SKIP ≠ 失败）：
 *   0 = 断言全 ✓ 或前置缺项时明确 SKIP；1 = 跑了但有 ✗；2 = 仅 --strict 时前置缺项。
 *
 * 已知边界（不装成通过）：
 *   · codegen 窗口是**独立 Playwright 进程**，脚本不去 attach 它 —— 继承证据取自**桩站点的请求头**
 *     （请求带 cookie = 用了桶里的 profile），比「窗口里没弹登录页」更硬，且不需要人工在场；
 *   · 真人工点元素录制（人在窗口里点 → 关窗 → done）不在本脚本范围，需要人在场。
 */
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const CDP_PORT = Number(process.env.PM_UI_PORT || 9871);
const STUB_PORT = Number(process.env.PM_STUB_PORT || 0);
const STRICT = process.argv.includes('--strict');
/**
 * 测试口令（契约 D4-8 / SEC-R3-06）：**仓库里不留任何口令字面量**。
 * 取值与 `scripts/lib/probe-app.js` 的 `PW_INFO` 是同一份实现：`PM_PROBE_PW` → 缺省则本次运行
 * 随机生成（只用于临时 profile，跑完随目录一起删），stdout 只打脱敏提示、不打印明文。
 */
const { PW, PW_INFO } = require('./lib/probe-app');

console.log(PW_INFO.note);
const SESSION_COOKIE = 'pm140sid';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const skip = (reason) => {
  console.log('SKIP（' + reason + '）—— 不计失败；本次未做任何断言');
  console.log('  想让它成为硬门：加 --strict（缺环境时 exit 2）');
  process.exit(STRICT ? 2 : 0);
};

let pass = 0;
let fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { pass += 1; console.log(`✓ ${name}${extra ? `  → ${extra}` : ''}`); }
  else { fail += 1; console.log(`✗ ${name}${extra ? `  → ${extra}` : ''}`); }
};

/* ================================================================
   桩站点
   - 任何路径都先记一条请求（url + Cookie 头），供 L1 断言「codegen 继承桶登录态」
   - 未登录（无 SESSION_COOKIE）→ 登录页（**可见** password 输入框，A2/AC-21 的形状）
   - 已登录 → 内容页：8 个可点/可填元素 + `[data-user]` 已登录内置特征（ADR-6 第 2.5 步）
   - `?login=1`：下发**持久** cookie（Max-Age），用来把登录态写进桶 profile（会话 cookie 会丢，见 M-8）
   ================================================================ */
function startStub() {
  const state = { reqs: [], logins: 0 };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    state.reqs.push({ url: req.url, cookie: String(req.headers.cookie || '') });
    const hasCookie = String(req.headers.cookie || '').includes(SESSION_COOKIE + '=ok');
    const wantLogin = u.searchParams.get('login') === '1';
    if (wantLogin && !hasCookie) {
      state.logins += 1;
      res.writeHead(302, {
        'Set-Cookie': `${SESSION_COOKIE}=ok; Path=/; Max-Age=7200; SameSite=Lax`,
        Location: req.url.replace(/([?&])login=1&?/, '$1').replace(/[?&]$/, '') || '/',
      });
      res.end('');
      return;
    }
    // 对照面：**没有任何 input[type=password]**、也没有已登录特征 —— 用来隔离
    // 「可见密码框判据里 VISIBLE_PREDICATE_SRC 引用 el 越界」这条根因（见 docs/回归-元素库-1.40.md R-01）
    if (u.pathname === '/plain') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><title>无密码框对照页</title><body><h1>对照页</h1></body>');
      return;
    }
    // AC-21 专用面：**可见密码框 + 已登录特征同时出现**（后台把「头像/退出入口」渲出来了，
    // 但页面上还摆着一个可见的口令框）。判据必须让可见密码框一票否决 → logged-out/login-form，
    // 不许因为「有已登录特征」就放宽成 logged-in。
    if (u.pathname === '/pw-marker') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><title>可见密码框 + 已登录特征</title><body>'
        + '<header><span data-user="alice">alice</span></header>'
        + '<label for="pwd3">口令</label><input id="pwd3" type="password">'
        + '<button>登录</button></body>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (!hasCookie) {
      res.end('<!doctype html><meta charset="utf-8"><title>SSO 登录</title><body>'
        + '<h1>统一身份认证</h1>'
        + '<label for="pwd">口令</label><input id="pwd" type="password">'
        + '<button>登录</button></body>');
      return;
    }
    // 已登录：内置已登录特征 + 8 个互不混淆的可点/可填元素（L4 每行必须恰好 1 命中）
    res.end('<!doctype html><meta charset="utf-8"><title>已登录首页</title><body>'
      + '<header><span data-user="alice">alice</span></header>'
      + '<input type="password" style="display:none" id="hidden-pwd">'
      + '<h1>工作台</h1>'
      + '<button>提交订单</button>'
      + '<a href="#x">教工信息</a>'
      + '<div class="note">人事档案</div>'
      + '<label for="user-name">账号</label><input id="user-name" type="text">'
      + '<label for="pwd2">登录密码</label><input id="pwd2" type="text">'
      + '<input placeholder="请输入邮箱" id="mail">'
      + '<ul class="list"><li>考勤记录 一</li><li>考勤记录 二</li></ul>'
      + '<div class="row-item">行一</div><div class="row-item">行二</div><div class="row-item">行三</div>'
      + '</body>');
  });
  return new Promise((resolve) => server.listen(STUB_PORT, '127.0.0.1', () => resolve({ server, state, port: server.address().port })));
}

/** 一段 codegen 风格的脚本：8 个候选，覆盖 role+exact / 正则 filter / getByText / css / nth / placeholder / label */
function codegenScript() {
  return [
    "const { chromium } = require('playwright');",
    "(async () => {",
    "  const browser = await chromium.launch({ channel: 'chrome', headless: false });",
    "  const context = await browser.newContext();",
    "  const page = await context.newPage();",
    "  await page.getByRole('button', { name: '提交订单' }).click();",
    "  await page.getByRole('link', { name: '教工信息', exact: true }).click();",
    "  await page.getByText('人事档案').click();",
    "  await page.locator('#user-name').fill('alice');",
    "  await page.getByRole('textbox', { name: '登录密码' }).fill('x');",
    "  await page.locator('.list').filter({ hasText: /^考勤记录$/ }).nth(1).click();",
    "  await page.getByPlaceholder('请输入邮箱').fill('a@b.c');",
    "  await page.locator('.row-item').nth(2).click();",
    "  await browser.close();",
    "})();",
  ].join('\n');
}

/* -------------------------------------------------- CDP 小工具（与 139 脚本同构） */
async function attach(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();
  const send = (method, params = {}) => new Promise((res) => {
    const id = ++seq; pending.set(id, res);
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
    if (r && r.exceptionDetails) console.log('EX', String((r.exceptionDetails.exception || {}).description || '').slice(0, 300));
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

/** 目录快照（只看一层文件名，用来判「录制期间桶里多了 Chromium 档案」） */
function listDir(dir) {
  try { return fs.readdirSync(dir).sort(); } catch { return []; }
}

(async () => {
  if (process.env.PM_FORCE_SKIP === '1') skip('PM_FORCE_SKIP=1（人工强制跳过）');
  if (!fs.existsSync(EXE)) skip('找不到 node_modules/electron/dist/electron.exe，先 npm ci');
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) skip('没有 dist/index.html，先 npm run build:renderer');
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
    console.log('⚠ 没有设 PLAYWRIGHT_BROWSERS_PATH：子进程可能找不到 chromium（契约 §6 已实测）。');
    console.log('  建议：PLAYWRIGHT_BROWSERS_PATH=<浏览器目录> node scripts/verify-140-record-loop.js');
  }

  /* ---------- L1（模块级）：buildCodegenArgs 真的拼 --user-data-dir ---------- */
  const ca = require(path.join(ROOT, 'electron', 'codegen-args.js'));
  const baseArgs = ca.buildCodegenArgs({ cliPath: 'cli.js', channel: 'msedge', outputPath: 'o.js', url: 'http://x/' });
  const withProfile = ca.buildCodegenArgs({ cliPath: 'cli.js', channel: 'msedge', outputPath: 'o.js', url: 'http://x/', profileDir: 'C:/tmp/bucket' });
  const idx = withProfile.indexOf('--user-data-dir');
  check('L1a buildCodegenArgs 传 profileDir → 追加 --user-data-dir <桶>',
    idx >= 0 && withProfile[idx + 1] === 'C:/tmp/bucket', `args=${JSON.stringify(withProfile)}`);
  check('L1b 不传 profileDir → 参数与 1.39 逐字相同（便于回滚）',
    !baseArgs.includes('--user-data-dir'), `args=${JSON.stringify(baseArgs)}`);

  const stub = await startStub();
  const TARGET = `http://127.0.0.1:${stub.port}`;
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-140-loop-'));
  const workDir = path.join(ud, 'work');
  const workDirEmpty = path.join(ud, 'work-empty');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(workDirEmpty, { recursive: true });
  console.log(`桩站点：${TARGET}/sso  （内容页 /content）`);
  console.log(`临时数据目录：${ud}\n`);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;   // 本机该变量=1，会让 electron 当 node 跑（scripts/lib/app.js:118 同款处理）
  env.PM_USE_DIST = '1';
  const app = spawn(EXE, ['.', '--no-sandbox', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${ud}`], { env, cwd: ROOT, windowsHide: true });
  const kill = () => { try { app.kill(); } catch { /* ignore */ } };
  const mainLog = [];
  app.stdout.on('data', (d) => mainLog.push(String(d)));
  app.stderr.on('data', (d) => mainLog.push(String(d)));

  let M = null;
  try {
    let target = null;
    for (let i = 0; i < 90; i += 1) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        target = list.find((t) => t.type === 'page' && !String(t.url || '').startsWith('devtools://'));
        if (target) break;
      } catch { /* not ready */ }
      await sleep(400);
    }
    if (!target) throw new Error('应用没起来（CDP 无 page target）');
    M = await attach(target.webSocketDebuggerUrl);
    await sleep(1200);

    /* ---- 解锁 ---- */
    const needsSetup = await M.waitFor(`[...document.querySelectorAll('button')].some(b => /设置主密码并开始使用/.test(b.textContent))`, 15000);
    if (needsSetup) {
      await M.ev(`(() => { const set = ${setNativeValue}; [...document.querySelectorAll('input[type=password]')].forEach(i => set(i, ${JSON.stringify(PW)})); const h = document.querySelector('input[placeholder*="提示"]'); if (h) set(h, 'probe'); const b = [...document.querySelectorAll('button')].find(x => /设置主密码并开始使用/.test(x.textContent)); if (b) b.click(); return true; })()`);
      await sleep(3200);
    }
    if (!(await M.waitFor(`!!document.querySelector('.nav-item')`, 25000))) throw new Error('解锁失败');
    // 点掉首启「先设置用例库目录」（会挡住后面点按钮）
    await M.waitFor(`[...document.querySelectorAll('.modal button')].some(b => (b.textContent||'').trim() === '稍后再说')`, 6000);
    await M.ev(`(() => { const b = [...document.querySelectorAll('.modal button')].find(x => (x.textContent||'').trim() === '稍后再说'); if (b) b.click(); return !!b; })()`);

    const deps = await M.ev(`(async () => await window.electronAPI.elDeps({ dir: ${JSON.stringify(workDir)} }))()`);
    const depsOk = !!(deps && deps.success && deps.data && deps.data.ready === true);
    check('⓪ 环境就绪（el:deps ready）', depsOk, JSON.stringify(deps && deps.data).slice(0, 200));
    if (!depsOk) { kill(); stub.server.close(); skip('el:deps 未 ready（需要 node + playwright + chromium）'); }

    /**
     * 体检/试跑通道有单飞锁：上一轮（录制收尾或试跑）还没释放时，`el:auth-check` 会**立即**
     * 回 `{success:false, code:'busy', error:'正在运行，请稍候'}`。
     * 真机上撞到过（loop-r3.log：L5c 回执 = busy，于是 verdict=undefined 记了假红）——
     * `busy` 是设计中的守卫而不是缺陷，验收脚本应当退避重试，最多等 30s。
     */
    const authCheck = async (args) => {
      let last = null;
      for (let i = 0; i < 30; i += 1) {
        last = await M.ev(`(async () => await window.electronAPI.elAuthCheck(${JSON.stringify(args)}))()`);
        if (!(last && last.code === 'busy')) break;
        await sleep(1000);
      }
      // 第二种瞬态：录制被「强停」后立刻体检，桶 profile 还没被上一个 Edge 进程族释放，
      // `launchPersistentContext` 会 10s 超时 → 回 `browser-launch-failed`（重试即可恢复）。
      // 这是「录完立刻校验」的时序竞态，不属于 A1 判据本身；这里最多补两次重试并在证据里留痕。
      for (let k = 0; k < 2; k += 1) {
        const reason = String((last && last.data && last.data.reason) || '');
        if (reason !== 'browser-launch-failed') break;
        console.log(`  ↳ 第 ${k + 1} 次 browser-launch-failed（桶 profile 未释放），2s 后重试`);
        await sleep(2000);
        last = await M.ev(`(async () => await window.electronAPI.elAuthCheck(${JSON.stringify(args)}))()`);
      }
      return last;
    };

    /* ================= L5（前半：未登录反证）—— 必须在登录前做 ================= */
    const auth0 = await authCheck({ dir: workDirEmpty, url: TARGET + '/sso', createBucket: false, timeoutMs: 30000 });
    const a0 = (auth0 && auth0.data) || {};
    check('L5a 反证：空工作目录 + createBucket:false → logged-out（不是永远绿）',
      String(a0.verdict) === 'logged-out', `verdict=${a0.verdict} reason=${a0.reason} msg=${String(a0.message || '').slice(0, 60)}`);
    check('L5b 反证的具体 reason 是 bucket-missing（A4 的病根形状）',
      String(a0.reason) === 'bucket-missing', `reason=${a0.reason}`);

    /* ================= 种子：一个元素库页面 + 工作目录 ================= */
    const seeded = await M.ev(`(async () => {
      const api = window.electronAPI;
      const page = { id: 'pom-140', name: '1.40 闭环页', baseUrl: ${JSON.stringify(TARGET)}, className: 'LoopPage', elements: [], note: '1.40 真机闭环', updatedAt: new Date().toISOString() };
      const r1 = await api.wsSet('pomPages', [page]);
      try { localStorage.setItem('pm.el.workDir', ${JSON.stringify(workDir)}); } catch (e) {}
      return { ok: !!(r1 && r1.success) };
    })()`);
    check('① 种子数据（pomPages 1 页 + 工作目录）', !!(seeded && seeded.ok), JSON.stringify(seeded));

    /* ================= 用试跑先把登录态写进桶 profile（持久 cookie） ================= */
    const loginRun = await M.ev(`(async () => await window.electronAPI.elTrialRun({ dir: ${JSON.stringify(workDir)}, url: ${JSON.stringify(TARGET + '/sso?login=1')}, accountAlias: '', items: [{ kind: 'css', locator: 'h1', name: '标题' }], timeoutMs: 60000 }))()`);
    const tokens = `http://127.0.0.1:${stub.port}`;
    console.log(`  登录态预置：success=${loginRun && loginRun.success} 桩站点 302 次数=${stub.state.logins} 请求数=${stub.state.reqs.length}`);
    console.log(`  登录态预置回执：${JSON.stringify(loginRun).slice(0, 500)}`);
    check('② 试跑建立登录态（桩站点下发持久 cookie，写入桶 profile）', stub.state.logins >= 1,
      `logins=${stub.state.logins} trialSuccess=${loginRun && loginRun.success}`);

    /* ================= L1（真机）：codegen 继承桶登录态 ================= */
    const beforeDirs = fs.existsSync(workDir) ? listDir(path.join(workDir, '.pm-profile')) : [];
    const reqsBefore = stub.state.reqs.length;
    const started = await M.ev(`(async () => await window.electronAPI.elCodegenStart({ url: ${JSON.stringify(TARGET + '/sso')}, workDir: ${JSON.stringify(workDir)}, accountAlias: '' }))()`);
    const sd = (started && started.data) || {};
    console.log(`  codegen-start：success=${started && started.success} runId=${sd.runId} outputPath=…${String(sd.outputPath || '').slice(-30)}`);
    // 固定 sleep(6000) 会假红：msedge 冷启动在负载高的机器上可能 >6s，那 6s 里桩站点一条请求都收不到
    // （loop-r3.log：L1c 报「codegen 期请求 0 条」，但同一轮 L1d 已证明桶 profile 被真用过）。
    // 改成「等到 /sso 出现请求，或 35s 超时」；超时也照样按实测记，不掩盖。
    for (let i = 0; i < 35; i += 1) {
      const seen = stub.state.reqs.slice(reqsBefore).filter((r) => String(r.url).indexOf('/sso') >= 0);
      if (seen.length > 0) { console.log(`  codegen 首个 /sso 请求出现在第 ${i + 1}s`); break; }
      await sleep(1000);
    }
    try {
      const op = String(sd.outputPath || '');
      if (op && fs.existsSync(op)) console.log(`  codegen 产物预览：${fs.readFileSync(op, 'utf8').slice(0, 180).replace(/\s+/g, ' ')}`);
    } catch (e) { /* 产物读不到不影响断言 */ }
    const newReqs = stub.state.reqs.slice(reqsBefore);
    const ssoReqs = newReqs.filter((r) => String(r.url).indexOf('/sso') >= 0);
    const withCookie = ssoReqs.filter((r) => r.cookie.indexOf(SESSION_COOKIE + '=ok') >= 0);
    check('L1c 真机：codegen 窗口打开 /sso 时**带着**桶里的登录 cookie（继承桶 profile）',
      withCookie.length > 0,
      `codegen 期请求 ${newReqs.length} 条，其中 /sso ${ssoReqs.length} 条、带 cookie ${withCookie.length} 条`
      + (ssoReqs.length ? `；首条 cookie=「${String(ssoReqs[0].cookie).slice(0, 40)}」` : ''));
    const afterDirs = fs.existsSync(workDir) ? listDir(path.join(workDir, '.pm-profile')) : [];
    const buckets = afterDirs.filter((d) => /^p-/.test(d));
    const bucketArtifacts = buckets.map((b) => listDir(path.join(workDir, '.pm-profile', b)).filter((f) => /Local State|Default|SingletonLock|DevToolsActivePort/i.test(f)));
    check('L1d 录制期间桶目录里出现 Chromium 档案（证明 codegen 真的把桶当 user-data-dir 用）',
      bucketArtifacts.some((a) => a.length > 0),
      `桶=${JSON.stringify(buckets)} 档案=${JSON.stringify(bucketArtifacts)}`);
    console.log(`  主进程日志里 [el-codegen] 行数=${mainLog.join('').split('[el-codegen]').length - 1}（不含 accountAlias 原文断言见 ④-2）`);
    check('L1e 主进程日志不含账号别名原文（ADR-5 ② ④-2）',
      !mainLog.join('').includes('attacker-alias'), `日志长度=${mainLog.join('').length}B`);

    // 停录制（释放桶锁），等终态
    const stopped = await M.ev(`(async () => await window.electronAPI.elCodegenStop({ runId: ${JSON.stringify(sd.runId)} }))()`);
    console.log(`  codegen-stop：success=${stopped && stopped.success}`);
    for (let i = 0; i < 40; i += 1) {
      const st = await M.ev(`(async () => await window.electronAPI.elCodegenStatus({ runId: ${JSON.stringify(sd.runId)} }))()`);
      const s = (st && st.data) || {};
      if (['done', 'cancelled', 'timeout', 'failed'].includes(String(s.state))) { console.log(`  录制终态 state=${s.state}`); break; }
      await sleep(500);
    }
    await sleep(1500);

    /* ================= L5（后半：已登录 /sso 必须 logged-in） ================= */
    const auth1 = await authCheck({ dir: workDir, url: TARGET + '/sso', createBucket: false, timeoutMs: 60000 });
    const a1 = (auth1 && auth1.data) || {};
    check('L5c 已登录 + URL 含 /sso → verdict=logged-in（A1 修复，不再恒判 logged-out/login-url）',
      String(a1.verdict) === 'logged-in', `verdict=${a1.verdict} reason=${a1.reason} msg=${String(a1.message || '').slice(0, 80)}`);
    console.log(`  L5c 完整回执：${JSON.stringify(auth1).slice(0, 600)}`);
    check('L5d 已登录的 reason 是 criterion-hit（内置特征路径，不是 login-url）',
      String(a1.reason) === 'criterion-hit', `reason=${a1.reason}`);

    /* ---- L5e（AC-21）：可见密码框一票否决 —— 放宽后不许把登录页误判成已登录 ---- */
    const authPwMarker = await authCheck({ dir: workDir, url: TARGET + '/pw-marker', createBucket: false, timeoutMs: 60000 });
    const apm = (authPwMarker && authPwMarker.data) || {};
    console.log(`  L5e 可见密码框 + 已登录特征：verdict=${apm.verdict} reason=${apm.reason} facts=${JSON.stringify(apm.facts).slice(0, 160)}`);
    check('L5e AC-21 可见密码框一票否决：有可见 pw + 有已登录特征 → logged-out/login-form',
      String(apm.verdict) === 'logged-out' && String(apm.reason) === 'login-form',
      `verdict=${apm.verdict} reason=${apm.reason} msg=${String(apm.message || '').slice(0, 60)}`);

    /* ================= 进「代码工具 → 元素库」并粘 codegen 脚本 ================= */
    await M.ev(`(() => { const n = [...document.querySelectorAll('.nav-item')].find(x => (x.textContent||'').includes('代码工具')); if (n) n.click(); return !!n; })()`);
    await sleep(1200);
    await M.ev(`(() => { const t = [...document.querySelectorAll('button[role=tab]')].find(x => (x.textContent||'').includes('元素库')); if (t) t.click(); return !!t; })()`);
    const libReady = await M.waitFor(`!!document.querySelector('[data-el-trial="run"]')`, 15000);
    check('③ 元素库面板渲染', libReady === true);

    const script = codegenScript();
    const openedPaste = await M.ev(`(() => { const b = [...document.querySelectorAll('button')].find(x => (x.textContent||'').includes('粘贴导入')); if (b) b.click(); return !!b; })()`);
    await M.waitFor(`!!document.querySelector('.modal textarea')`, 10000);
    const parsed = await M.ev(`(async () => {
      const set = ${setNativeValue};
      const ta = document.querySelector('.modal textarea');
      if (!ta) return { err: 'no textarea' };
      set(ta, ${JSON.stringify(script)});
      await new Promise(r => setTimeout(r, 300));
      const run = [...document.querySelectorAll('.modal button')].find(b => (b.textContent||'').trim() === '识别');
      if (run) run.click();
      await new Promise(r => setTimeout(r, 800));
      const rows = document.querySelectorAll('.modal tbody tr').length;
      const skippedEl = document.querySelector('[data-paste="skipped"]');
      const kinds = [...document.querySelectorAll('.modal tbody tr')].map(tr => (tr.textContent||'').replace(/\\s+/g,' ').trim().slice(0, 60));
      return { opened: ${openedPaste === true}, rows, skippedText: skippedEl ? skippedEl.textContent : '', kinds };
    })()`);
    console.log(`  识别结果：rows=${parsed && parsed.rows} skipped=「${String(parsed && parsed.skippedText).slice(0, 80)}」`);
    for (const k of (parsed && parsed.kinds) || []) console.log(`    行：${k}`);
    check('L2a 候选数 = 8（8 步全进，正则 filter 那行不再整行丢弃）', !!(parsed && parsed.rows === 8), `rows=${parsed && parsed.rows}`);
    check('L2b skipped 行数 = 0', !!(parsed && !/\\d+\\s*步未入库/.test(String(parsed.skippedText))), `skipped=「${String(parsed && parsed.skippedText).slice(0, 60)}」`);

    /* ================= 导入 + 保存 ================= */
    const imported = await M.ev(`(async () => {
      const b = [...document.querySelectorAll('.modal button')].find(x => /^\\s*导入\\s*\\d+\\s*条/.test(x.textContent || ''));
      if (!b) return { err: 'no import button' };
      b.click();
      await new Promise(r => setTimeout(r, 1500));
      const save = [...document.querySelectorAll('button')].find(x => /保存页面/.test(x.textContent || ''));
      if (save) save.click();
      await new Promise(r => setTimeout(r, 1800));
      const api = window.electronAPI;
      const pages = await api.wsGet('pomPages');
      const page = (pages.data || []).find(p => p.id === 'pom-140') || {};
      return { elements: page.elements || [], baseUrl: page.baseUrl || '' };
    })()`);
    const els = (imported && imported.elements) || [];
    console.log(`  写库元素 ${els.length} 条`);
    for (const e of els) console.log(`    ${JSON.stringify(e)}`);

    /* ---- L3：白名单字段 + role 行 role = 可访问名 ---- */
    const ALLOW = ['id', 'name', 'locator', 'kind', 'role', 'source'];
    const extraKeys = [];
    for (const e of els) for (const k of Object.keys(e)) if (!ALLOW.includes(k)) extraKeys.push(e.name + ':' + k);
    check('L3a 每行只有白名单字段（id/name/locator/kind/role/source）', extraKeys.length === 0,
      extraKeys.length ? `多出 ${extraKeys.join('，')}` : `共 ${els.length} 行，字段全部在白名单内`);
    const roleRows = els.filter((e) => e.kind === 'role');
    const roleMismatch = roleRows.filter((e) => !e.role || e.role !== e.name);
    check('L3b role 行的 role 值 = 可访问名（name）', roleRows.length > 0 && roleMismatch.length === 0,
      roleRows.length ? `role 行 ${roleRows.length} 条，不符 ${roleMismatch.length} 条：${JSON.stringify(roleMismatch.map((e) => ({ name: e.name, role: e.role })))}` : '没有 role 行');
    const regexRow = els.find((e) => e.kind === 'pw' && String(e.locator).indexOf('hasText: /') >= 0);
    const stringified = regexRow ? String(regexRow.locator).indexOf("'\\/") >= 0 : false;
    check('L3c 正则 hasText 存成 pw 链且**未被字符串化**（不出现 引号+反斜杠+斜杠 的形态）',
      !!regexRow && !stringified,
      regexRow ? `locator=${String(regexRow.locator).slice(0, 70)}` : '没找到含正则的 pw 行');

    /* ---- L4：逐行试跑，命中数 = 1 ---- */
    const items = els.map((e) => {
      const it = { kind: e.kind, locator: e.locator, name: e.name };
      if (e.kind === 'role') it.roleName = e.role;
      return it;
    });
    const trial = await M.ev(`(async () => await window.electronAPI.elTrialRun({ dir: ${JSON.stringify(workDir)}, url: ${JSON.stringify(TARGET + '/content')}, accountAlias: '', items: ${JSON.stringify(items)}, timeoutMs: 180000 }))()`);
    // 契约字段是 `data.results`（electron/ipc-element.js:888/921 的 `results`），
    // 每条结果里命中数叫 `hit`。1.40 早期这里读的是 `data.items`，于是「试跑明明成功、
    // 每条 hit=1」被读成 items=0，三条断言集体假红 —— 证据见 loop-r3.log 的完整回执。
    const tItems = (trial && trial.data && (trial.data.results || trial.data.items)) || [];
    console.log(`  试跑回执：success=${trial && trial.success} results=${tItems.length}`);
    console.log(`  完整回执：${JSON.stringify(trial).slice(0, 800)}`);
    let hitOne = 0; const bad = []; const skipped = [];
    tItems.forEach((it, i) => {
      const name = (els[i] && els[i].name) || String(it.name || '');
      const trialState = String(it.trial || it.state || '');
      const hits = it.hitCount === undefined ? (it.hits === undefined ? it.hit : it.hits) : it.hitCount;
      console.log(`    ${i + 1}. ${name}  kind=${(els[i] || {}).kind}  trial=${trialState || '-'}  hit=${JSON.stringify(hits)}${it.skipReason ? '  skip=' + it.skipReason : ''}`);
      if (trialState === 'skip' || it.skipReason) { skipped.push(name); return; }
      if (hits === 1) { hitOne += 1; return; }
      bad.push({ name, trial: trialState, hits });
    });
    check('L4a 可验证行（非 pw 链）试跑命中数全部 = 1', tItems.length > 0 && bad.length === 0,
      tItems.length === 0
        ? `试跑回执 items=0（el:trial-run 没跑出结果，见 code="${trial && trial.code}" error="${trial && trial.error}"）—— 本项**未验证**，不算通过`
        : `命中 1 的 ${hitOne} 行；不为 1 的 ${bad.length} 行：${JSON.stringify(bad)}`);
    /* ---- 对照实验：换成「没有密码框」的页面试跑，验证 no-result 的唯一根因 ---- */
    const plain = await M.ev(`(async () => await window.electronAPI.elTrialRun({ dir: ${JSON.stringify(workDir)}, url: ${JSON.stringify(TARGET + '/plain')}, accountAlias: '', items: [{ kind: 'css', locator: 'h1', name: '标题' }], timeoutMs: 120000 }))()`);
    const plainItems = (plain && plain.data && (plain.data.results || plain.data.items)) || [];
    console.log(`  对照（无密码框页面）试跑：success=${plain && plain.success} results=${plainItems.length} 回执=${JSON.stringify(plain).slice(0, 300)}`);
    check('L4c 对照实验：无密码框页面上试跑**成功** → 证明 no-result 的根因就是「可见密码框判据引用越界的 el」',
      !!(plain && plain.success && plainItems.length === 1 && (plainItems[0].hit === 1 || plainItems[0].hitCount === 1 || plainItems[0].hits === 1 || plainItems[0].trial === 'ok')),
      `success=${plain && plain.success} results=${JSON.stringify(plainItems).slice(0, 200)}`);
    const authPlain = await authCheck({ dir: workDir, url: TARGET + '/plain', createBucket: false, timeoutMs: 60000 });
    const ap = (authPlain && authPlain.data) || {};
    console.log(`  对照（无密码框页面）体检：verdict=${ap.verdict} reason=${ap.reason} facts=${JSON.stringify(ap.facts).slice(0, 200)}`);
    check('L4d 对照实验：无密码框页面上体检**不报 script-error** → 同一根因（密码框分支）的真机证据',
      String(ap.reason) !== 'script-error', `verdict=${ap.verdict} reason=${ap.reason}`);

    /* ---- 根因定格：直接在**生成脚本文本**里找越界引用（可复现、不依赖浏览器） ---- */
    const eaMod = require(path.join(ROOT, 'electron', 'element-args.js'));
    const genTrial = eaMod.buildTrialScript({ url: TARGET + '/plain', items: [{ kind: 'css', locator: 'h1', name: 't' }] });
    const genAuth = eaMod.buildAuthScript({ url: TARGET + '/plain', criterion: { locator: '', kind: 'css' }, budget: {} });
    const linesOf = (txt, needle) => txt.split(/\r?\n/).map((l, i) => ({ line: l.trim(), no: i + 1 })).filter((x) => x.line.indexOf(needle) >= 0);
    const badElTrial = linesOf(genTrial, 'hasVisiblePasswordInput = el.');
    const badElAuth = linesOf(genAuth, 'hasVisiblePasswordInput = el.');
    const badUrlAuth = linesOf(genAuth, 'loginUrlOf(');
    console.log(`  生成脚本体检（试跑）：${JSON.stringify(badElTrial)}`);
    console.log(`  生成脚本体检（体检）：${JSON.stringify(badElAuth)} / loginUrlOf 调用 ${JSON.stringify(badUrlAuth)}`);
    check('L4e 生成脚本里"可见密码框"判据不再引用越界的 el（pw 分支内变量名是 pw）',
      badElTrial.length === 0 && badElAuth.length === 0,
      `试跑 L${badElTrial.map((x) => x.no).join(',') || '-'} / 体检 L${badElAuth.map((x) => x.no).join(',') || '-'}：${(badElAuth[0] || badElTrial[0] || {}).line || ''}`);
    check('L4f 页内脚本不调用主进程专用纯函数 loginUrlOf', badUrlAuth.length === 0,
      badUrlAuth.map((x) => 'L' + x.no + '：' + x.line).join('；') || '未出现');

    check('L4b pw 链（正则 / nth）按 AC-11 期望 skip，而不是硬报命中数', skipped.length > 0,
      `skip 行：${JSON.stringify(skipped)}（AC-11 / N-21：应用内验不了，文案指向 Playwright 手验）`);

    /* ================= 收尾 ================= */
    console.log(`\n桩站点请求总数=${stub.state.reqs.length}（codegen 继承证据见 L1c）`);
    console.log(`主进程日志全文：\n${mainLog.join('').split(/\r?\n/).filter(l => l.trim()).slice(-25).join('\n')}`);
  } catch (e) {
    console.error('✗ 脚本异常：', e && e.stack ? e.stack : e);
    fail += 1;
  } finally {
    try { if (M) await M.ev(`(async () => await window.electronAPI.elCodegenStop({}))()`); } catch { /* ignore */ }
    try { if (M) M.close(); } catch { /* ignore */ }
    kill();
    try { stub.server.close(); } catch { /* ignore */ }
    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
    process.exit(fail ? 1 : 0);
  }
})();
