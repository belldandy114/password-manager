/**
 * 元素库 → POM 生成真机探针：点「生成 POM」，把界面真实产出抓回来。
 * 跑法：node scripts/probe-el-pom.js
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const PORT = Number(process.env.PM_UI_PORT || 9848);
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
    if (r && r.exceptionDetails) console.log('EX', String(r.exceptionDetails.exception?.description || '').slice(0, 500));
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
  return { ev, waitFor, send, shot, close: () => ws.close() };
}

const setNativeValue = `(el, v) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el.constructor.prototype;
  const d = Object.getOwnPropertyDescriptor(proto, 'value');
  d.set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}`;

const PAGE = {
  id: 'probe-login',
  name: '登录页',
  baseUrl: 'https://example.com/login',
  className: 'LoginPage',
  note: '',
  updatedAt: '2026-12-07T02:00:00.000Z',
  elements: [
    { id: 'e1', name: '账号输入框', locator: '#account', kind: 'css', source: 'manual' },
    { id: 'e2', name: '密码输入框', locator: '#password', kind: 'css', source: 'manual' },
    { id: 'e3', name: '登录按钮', locator: 'button', role: '登录', kind: 'role', source: 'paste' },
    { id: 'e4', name: '记住我', locator: '记住登录状态', kind: 'text', source: 'paste' },
    { id: 'e5', name: '邮箱占位', locator: '请输入企业邮箱', kind: 'placeholder', source: 'paste' },
    { id: 'e6', name: '忘记密码链接', locator: '忘记密码', kind: 'label', source: 'manual' },
    { id: 'e7', name: '验证码图片', locator: '[data-testid="captcha"]', kind: 'testid', source: 'manual' },
    { id: 'e8', name: '提示文案', locator: '请先阅读协议', kind: 'title', source: 'manual' },
    { id: 'e9', name: '带过滤链', locator: "page.getByRole('listitem').filter({ hasText: '人事档案' })", kind: 'pw', source: 'paste' },
  ],
};

(async () => {
  if (!fs.existsSync(EXE)) { console.error('no electron'); process.exit(1); }
  fs.mkdirSync(OUT, { recursive: true });
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-pom-'));
  // 1.41.1（评审 SEC-02）：**数据目录必须显式隔离**。
  // 只设 --user-data-dir 是 Chromium 开关，lectron/main.js 的 resolveDataDir() 明写它管不到
  // app.getPath('userData') —— 不设 PM_DATA_DIR 就会读写用户真实密码库（既有脚本 scripts/lib/app.js 一律设）。
  const dataDir = path.join(ud, 'pm-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const env = { ...process.env, PM_DATA_DIR: dataDir };
  delete env.ELECTRON_RUN_AS_NODE;
  env.PM_USE_DIST = '1';
  const app = spawn(EXE, ['.', '--no-sandbox', `--remote-debugging-port=${PORT}`, `--user-data-dir=${ud}`], { env, cwd: ROOT, windowsHide: true });
  const killApp = () => { try { app.kill(); } catch { /* ignore */ } };
  let target = null;
  for (let i = 0; i < 80; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && !String(t.url || '').startsWith('devtools://'));
      if (target) break;
    } catch { /* wait */ }
    await sleep(400);
  }
  if (!target) { console.log('app not started'); killApp(); process.exit(1); }
  const M = await attach(target.webSocketDebuggerUrl);
  const { ev, waitFor } = M;
  await sleep(1500);

  if (await waitFor(`[...document.querySelectorAll('button')].some(b => /设置主密码并开始使用/.test(b.textContent))`, 15000)) {
    await ev(`(() => { const set=${setNativeValue}; document.querySelectorAll('input[type=password]').forEach(i=>set(i,${JSON.stringify(PW)})); const h=document.querySelector('input[placeholder*="提示"]'); if(h) set(h,'probe'); [...document.querySelectorAll('button')].find(b=>/设置主密码并开始使用/.test(b.textContent)).click(); })()`);
    await sleep(3000);
  }
  await waitFor(`!!document.querySelector('.nav-item')`, 15000);
  if (await waitFor(`(() => [...document.querySelectorAll('.modal button')].some(b => (b.textContent||'').trim() === '稍后再说'))()`, 6000)) {
    await ev(`(() => { const b=[...document.querySelectorAll('.modal button')].find(x=>(x.textContent||'').trim()==='稍后再说'); if(b) b.click(); })()`);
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
  }  await ev(`(async () => { await window.electronAPI.wsSet('pomPages', ${JSON.stringify([PAGE])}); })()`);
  await ev(`(() => { const n=[...document.querySelectorAll('.nav-item')].find(x=>x.textContent.includes('代码工具')); if(n) n.click(); })()`);
  await sleep(1200);
  await ev(`(() => { const t=[...document.querySelectorAll('button[role=tab]')].find(x=>x.textContent.includes('元素库')); if(t) t.click(); })()`);
  await waitFor(`!!document.querySelector('[data-el-trial="run"]')`, 12000);
  await sleep(1200);

  // 点「生成 POM」
  const clicked = await ev(`(() => { const b=document.querySelector('[data-el="generate-pom"]'); if(b) b.click(); return !!b; })()`);
  console.log('点击生成 POM:', clicked);
  const got = await waitFor(`!!document.querySelector('[data-el="generated"], .gen-files, pre, .code-block')`, 10000);
  await sleep(1500);
  await M.shot(path.join(OUT, '10-pom-generated.png'));

  const dump = await ev(`(() => {
    // 生成结果面板：优先找「GeneratedFiles」渲染出的 Java 文本
    const texts = [];
    document.querySelectorAll('pre, code, textarea').forEach(el => {
      const t = (el.value || el.textContent || '');
      if (t && t.length > 40) texts.push({ tag: el.tagName.toLowerCase(), cls: String(el.className||'').slice(0,40), len: t.length, head: t.slice(0, 200) });
    });
    const genErr = document.querySelector('[data-el="gen-error"], .dev-banner.is-error');
    const bodyText = document.body.innerText;
    const idx = bodyText.indexOf('package pages');
    return {
      genErr: genErr ? genErr.innerText.slice(0, 300) : null,
      preBlocks: texts,
      javaText: idx >= 0 ? bodyText.slice(idx, idx + 4000) : null,
      // 元素表里 role 元素的可访问名列是否渲染
      roleCell: [...document.querySelectorAll('tbody tr')].map(tr => tr.innerText.replace(/\\s+/g, ' ').slice(0, 90)),
    };
  })()`);

  const rep = [];
  rep.push('# 元素库 → POM 生成真机产出');
  rep.push('');
  rep.push('## 生成错误横幅');
  rep.push(dump.genErr ? dump.genErr : '（无）');
  rep.push('');
  rep.push('## 元素表行（innerText）');
  (dump.roleCell || []).forEach(r => rep.push('- ' + r));
  rep.push('');
  rep.push('## 生成物文本块');
  (dump.preBlocks || []).forEach(p => rep.push(`- <${p.tag} class="${p.cls}"> len=${p.len}: ${p.head}`));
  rep.push('');
  rep.push('## 抓到的 Java 正文');
  rep.push('```java');
  rep.push(dump.javaText || '（没抓到 package pages，可能生成结果不在 innerText 里）');
  rep.push('```');
  const txt = rep.join('\n');
  fs.writeFileSync(path.join(OUT, 'pom-output.md'), txt, 'utf8');
  console.log(txt);

  M.close(); killApp(); await sleep(300); process.exit(0);
})();
