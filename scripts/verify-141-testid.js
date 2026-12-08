/**
 * 1.41.0 · 真机闭环：testid 的两种写法在「试跑」里都必须命中。
 *
 * 为什么必须真机跑：这条缺陷的判据是「`page.getByTestId(...)` 在真实浏览器里能不能找到元素」。
 * 单测只能证明**字符串**变成了 `getByTestId("captcha")`，证明不了 Playwright 真的命中 ——
 * 1.40 的 B-01/B-02 就是「单测全绿、真机通道恒失败」的实例。
 *
 * 跑法：
 *   PLAYWRIGHT_BROWSERS_PATH=<浏览器目录> PM_PW_DIR=<含 node_modules/playwright 的工作目录> \
 *     node scripts/verify-141-testid.js
 *   （PM_PW_DIR 必须显式给：仓库是公开的，脚本里不留任何本机绝对路径）
 *
 * 退出码：0 = 全绿；1 = 任一断言失败（打印实测值）。
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const PORT = Number(process.env.PM_UI_PORT || 9851);
const PW = 'Probe#2026';
const PW_DIR = (process.env.PM_PW_DIR || '').trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { pass += 1; console.log(`✓ ${name}${extra ? `  → ${extra}` : ''}`); }
  else { fail += 1; console.log(`✗ ${name}${extra ? `  → ${extra}` : ''}`); }
};

/** 桩页面：一个 data-testid="captcha" 的元素 + 一个干扰项（同 attr 不同值） */
const HTML = `<!doctype html><html><head><meta charset="utf-8"><title>testid 桩页</title></head>
<body>
  <h1>验证码页</h1>
  <div data-testid="captcha">请输入下方验证码</div>
  <div data-testid="captcha-other">干扰项</div>
  <input id="code" />
</body></html>`;

function startStub() {
  return new Promise((resolve) => {
    const state = { reqs: 0 };
    const server = http.createServer((req, res) => {
      state.reqs += 1;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(HTML);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, state }));
  });
}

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
  const waitFor = async (expr, ms = 12000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (await ev(expr)) return true; await sleep(200); }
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

(async () => {
  if (!fs.existsSync(EXE)) { console.log('✗ 找不到 electron'); process.exit(1); }
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) { console.log('✗ 没有 dist，先 npm run build:renderer'); process.exit(1); }
  if (!PW_DIR) {
    console.log('✗ 需要设置 PM_PW_DIR=<含 node_modules/playwright 的工作目录>（仓库里不留本机路径）');
    process.exit(1);
  }
  if (!fs.existsSync(path.join(PW_DIR, 'node_modules', 'playwright', 'cli.js'))) {
    console.log(`✗ ${PW_DIR} 下没有 node_modules/playwright/cli.js —— 试跑找不到 Playwright，本脚本无法取证`);
    process.exit(1);
  }
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
    console.log('⚠ 没设 PLAYWRIGHT_BROWSERS_PATH：子进程可能找不到 chromium（1.40 契约 §6 已实测）');
  }

  const stub = await startStub();
  const TARGET = `http://127.0.0.1:${stub.port}`;
  console.log(`桩站点：${TARGET}\nPlaywright 工作目录：${PW_DIR}\n`);

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-141-testid-'));
  // 1.41.1（评审 SEC-02）：**数据目录必须显式隔离**。
  // 只设 --user-data-dir 是 Chromium 开关，lectron/main.js 的 resolveDataDir() 明写它管不到
  // app.getPath('userData') —— 不设 PM_DATA_DIR 就会读写用户真实密码库（既有脚本 scripts/lib/app.js 一律设）。
  const dataDir = path.join(ud, 'pm-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const env = { ...process.env, PM_DATA_DIR: dataDir };
  delete env.ELECTRON_RUN_AS_NODE;
  env.PM_USE_DIST = '1';
  const app = spawn(EXE, ['.', '--no-sandbox', `--remote-debugging-port=${PORT}`, `--user-data-dir=${ud}`], { env, cwd: ROOT, windowsHide: true });
  const kill = () => { try { app.kill(); } catch { /* ignore */ } };

  let target = null;
  for (let i = 0; i < 90; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && !String(t.url || '').startsWith('devtools://'));
      if (target) break;
    } catch { /* not ready */ }
    await sleep(400);
  }
  if (!target) { console.log('✗ 应用没起来'); kill(); stub.server.close(); process.exit(1); }

  const M = await attach(target.webSocketDebuggerUrl);
  try {
    await sleep(1500);
    // 解锁（首次 = 设置主密码）
    if (await M.waitFor(`[...document.querySelectorAll('button')].some(b => /设置主密码并开始使用/.test(b.textContent))`, 15000)) {
      await M.ev(`(() => { const set=${setNativeValue}; document.querySelectorAll('input[type=password]').forEach(i=>set(i,${JSON.stringify(PW)})); const h=document.querySelector('input[placeholder*="提示"]'); if(h) set(h,'probe'); [...document.querySelectorAll('button')].find(b=>/设置主密码并开始使用/.test(b.textContent)).click(); })()`);
      await sleep(3000);
    }
    const unlocked = await M.waitFor(`!!document.querySelector('.nav-item')`, 15000);
    check('① 解锁进入主界面', unlocked === true);
    /*
     * 1.41.1（评审 SEC-02）：证明数据**真的**写在隔离目录里。
     * 只看 PM_DATA_DIR 有没有传是不够的（传错路径、被 main.js 的绝对路径校验丢掉都静默通过）；
     * 这里用文件系统事实：解锁会创建/写入 vault.enc —— 它出现在 dataDir 才说明隔离生效。
     * 这条断言的意义是「防止下次有人改回只用 --user-data-dir 而不自知」。
     */
    check('①b 数据目录已隔离（vault 落在临时目录，未触碰真实库）', fs.existsSync(path.join(dataDir, 'vault.enc')));
    if (await M.waitFor(`(() => [...document.querySelectorAll('.modal button')].some(b => (b.textContent||'').trim() === '稍后再说'))()`, 5000)) {
      await M.ev(`(() => { const b=[...document.querySelectorAll('.modal button')].find(x=>(x.textContent||'').trim()==='稍后再说'); if(b) b.click(); })()`);
      await sleep(400);
    }

    // 把工作目录写进 localStorage（试跑用它找 Playwright）
    await M.ev(`(() => { try { localStorage.setItem('pm.el.workDir', ${JSON.stringify(PW_DIR)}); } catch (e) {} return true; })()`);

    const deps = await M.ev(`(async () => await window.electronAPI.elDeps({ dir: ${JSON.stringify(PW_DIR)} }))()`);
    check('② 依赖探测：Playwright 可用', !!(deps && deps.success && deps.data && deps.data.ready), JSON.stringify(deps && deps.data).slice(0, 200));

    /* ---------------- 核心：两种写法各跑一次试跑 ---------------- */
    const run = async (locator, label) => {
      const r = await M.ev(`(async () => await window.electronAPI.elTrialRun({
        dir: ${JSON.stringify(PW_DIR)},
        url: ${JSON.stringify(TARGET)},
        accountAlias: '',
        items: [{ kind: 'testid', locator: ${JSON.stringify(locator)}, name: ${JSON.stringify(label)} }],
        timeoutMs: 60000,
      }))()`);
      const row = r && r.data && Array.isArray(r.data.results) ? r.data.results[0] : null;
      return { ok: !!(r && r.success), row, raw: JSON.stringify(r).slice(0, 300) };
    };

    const byValue = await run('captcha', '值写法');
    check('③ 填值 `captcha` → 试跑命中 1 个',
      !!(byValue.ok && byValue.row && byValue.row.hit === 1),
      byValue.row ? `hit=${byValue.row.hit} trial=${byValue.row.trial}` : byValue.raw);

    const bySelector = await run('[data-testid="captcha"]', '选择器写法');
    check('④ 填选择器 `[data-testid="captcha"]` → 试跑命中 1 个（1.41.0 归一后）',
      !!(bySelector.ok && bySelector.row && bySelector.row.hit === 1),
      bySelector.row ? `hit=${bySelector.row.hit} trial=${bySelector.row.trial}` : bySelector.raw);

    check('⑤ 两种写法的命中数一致（归一生效的直接证据）',
      !!(byValue.row && bySelector.row && byValue.row.hit === bySelector.row.hit),
      `值=${byValue.row && byValue.row.hit} 选择器=${bySelector.row && bySelector.row.hit}`);

    // 反证：故意填一个不存在的值 → 必须 0 命中（证明不是"恒命中"）
    const byMiss = await run('captcha-nope', '不存在的值');
    check('⑥ 反证：填不存在的值 → 0 命中（不是恒命中）',
      !!(byMiss.ok && byMiss.row && byMiss.row.hit === 0),
      byMiss.row ? `hit=${byMiss.row.hit}` : byMiss.raw);
  } finally {
    M.close();
    kill();
    stub.server.close();
    await sleep(300);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
})();
