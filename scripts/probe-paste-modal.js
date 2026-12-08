/**
 * 取证：左栏 `position: sticky` 之后，粘贴导入弹窗在**真实浏览器**里会不会被左栏盖住。
 *
 * 背景：`ui-geometry` 的 [fixed-covers-text] 判据把 `position: sticky` 也归成 fixed 类元素，
 * 于是报了 `section.pnl 覆盖 <span>"粘贴导入元素"` 1 条新红（paste-dialog 面 71 → 72）。
 * 快照是静态 DOM + 样式重算，不跑真实层叠；所以这里用真机点击 + 截图取一次原始事实，
 * 再决定「改实现」还是「登记豁免（附真机截图作证）」。
 *
 * 跑法：node scripts/probe-paste-modal.js
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const PORT = Number(process.env.PM_UI_PORT || 9853);
const PW = 'Probe#2026';
const OUT = path.join(ROOT, 'docs', '证据-元素库-probe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  await send('Page.enable');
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
  const shot = async (file) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    if (r && r.data) fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  };
  return { ev, waitFor, shot, close: () => ws.close() };
}

const setNativeValue = `(el, v) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el.constructor.prototype;
  const d = Object.getOwnPropertyDescriptor(proto, 'value');
  d.set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}`;

const PAGE = { id: 'p1', name: '登录页', baseUrl: 'https://example.com/login', className: 'LoginPage', note: '', updatedAt: '2026-12-07T02:00:00.000Z', elements: [{ id: 'e1', name: '账号', locator: '#a', kind: 'css', source: 'manual' }] };

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-modal-'));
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
  for (let i = 0; i < 80; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && !String(t.url || '').startsWith('devtools://'));
      if (target) break;
    } catch { /* wait */ }
    await sleep(400);
  }
  if (!target) { console.log('app not started'); kill(); process.exit(1); }
  const M = await attach(target.webSocketDebuggerUrl);
  try {
    await sleep(1500);
    if (await M.waitFor(`[...document.querySelectorAll('button')].some(b => /设置主密码并开始使用/.test(b.textContent))`, 15000)) {
      await M.ev(`(() => { const set=${setNativeValue}; document.querySelectorAll('input[type=password]').forEach(i=>set(i,${JSON.stringify(PW)})); const h=document.querySelector('input[placeholder*="提示"]'); if(h) set(h,'probe'); [...document.querySelectorAll('button')].find(b=>/设置主密码并开始使用/.test(b.textContent)).click(); })()`);
      await sleep(3000);
    }
    await M.waitFor(`!!document.querySelector('.nav-item')`, 15000);
    if (await M.waitFor(`(() => [...document.querySelectorAll('.modal button')].some(b => (b.textContent||'').trim() === '稍后再说'))()`, 5000)) {
      await M.ev(`(() => { const b=[...document.querySelectorAll('.modal button')].find(x=>(x.textContent||'').trim()==='稍后再说'); if(b) b.click(); })()`);
      await sleep(400);
    }
  /*
   * 1.41.1（评审 SEC-02）硬闸：**写库之前**确认数据目录已隔离。
   * 下面这行 wsSet 是整表覆盖，打错地方就会清掉用户真实元素库；
   * 只信「我传了 PM_DATA_DIR」不够，要看文件系统事实（解锁已建出 vault.enc）。
   */
  if (!fs.existsSync(path.join(dataDir, 'vault.enc'))) {
    console.log('✗ PM_DATA_DIR 未生效（vault 不在临时目录）：为避免整表覆盖真实元素库，本脚本中止。');
    killApp();
    process.exit(1);
  }    await M.ev(`(async () => { await window.electronAPI.wsSet('pomPages', ${JSON.stringify([PAGE])}); })()`);
    await M.ev(`(() => { const n=[...document.querySelectorAll('.nav-item')].find(x=>x.textContent.includes('代码工具')); if(n) n.click(); })()`);
    await sleep(1200);
    await M.ev(`(() => { const t=[...document.querySelectorAll('button[role=tab]')].find(x=>x.textContent.includes('元素库')); if(t) t.click(); })()`);
    await M.waitFor(`!!document.querySelector('[data-el-trial="run"]')`, 12000);
    await sleep(1000);

    // 打开粘贴导入弹窗
    await M.ev(`(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('粘贴导入')); if(b) b.click(); return !!b; })()`);
    await M.waitFor(`!!document.querySelector('.modal textarea')`, 8000);
    await sleep(600);
    await M.shot(path.join(OUT, '04-paste-modal-over-sticky.png'));

    // 取像素级事实：弹窗与左栏的矩形 + 谁在上（用 elementFromPoint 采样弹窗文字所在点）
    const facts = await M.ev(`(() => {
      const px = (r) => [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
      const left = document.querySelector('#codetools-panel-pom .split > .pnl');
      const overlay = document.querySelector('.modal-overlay');
      const span = [...document.querySelectorAll('.modal span')].find(s => String(s.textContent || '').indexOf('粘贴导入元素') >= 0)
        || [...document.querySelectorAll('.modal *')].find(s => String(s.textContent || '').indexOf('粘贴导入元素') >= 0);
      let topAtSpan = null;
      if (span) {
        const r = span.getBoundingClientRect();
        const el = document.elementFromPoint(Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2));
        topAtSpan = el ? (el.tagName.toLowerCase() + '.' + String(el.className || '').split(' ')[0]) : 'null';
      }
      return {
        left: left ? { rect: px(left.getBoundingClientRect()), pos: getComputedStyle(left).position, z: getComputedStyle(left).zIndex } : null,
        overlay: overlay ? { rect: px(overlay.getBoundingClientRect()), z: getComputedStyle(overlay).zIndex } : null,
        span: span ? px(span.getBoundingClientRect()) : null,
        topAtSpan,
      };
    })()`);
    console.log(JSON.stringify(facts, null, 2));
    const notCovered = facts && facts.topAtSpan && !String(facts.topAtSpan).startsWith('section');
    console.log(notCovered
      ? '✓ 真机：弹窗文字位置的最顶层元素不是左栏 section → 不被盖住'
      : '✗ 真机：左栏确实盖住了弹窗文字');

    await M.ev(`(() => { const b=[...document.querySelectorAll('.modal button')].find(x=>/关闭|取消|×/.test(x.textContent)); if(b) b.click(); })()`);
    await sleep(300);
  } finally {
    M.close();
    kill();
    await sleep(300);
  }
  process.exit(0);
})();
