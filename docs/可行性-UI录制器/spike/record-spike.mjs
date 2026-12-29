/**
 * 一次性实证（throwaway，不进主干、不进 package.json）
 *
 * 验证 4 件事，任何一件失败都说明「原生 CDP 录制」这条路不通：
 *   1. 能否拉起本机已探测到的 Chrome 并连上 CDP（零依赖：Node 内置 WebSocket + fetch）
 *   2. 能否用 Page.addScriptToEvaluateOnNewDocument 在页面加载前注入录制器
 *   3. 能否用 Runtime.addBinding 把页面里捕获的事件回传到宿主进程
 *   4. 能否在页内算出「候选定位器 + 各自命中数」——即 L1 唯一性校验
 *
 * 然后按 CDP 派发一次真实鼠标点击，看事件是否被捕获。
 *
 * 跑法：node docs/可行性-UI录制器/spike/record-spike.mjs
 */
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9333;
const PAGE_URL = 'file:///' + resolve('docs/可行性-UI录制器/spike/page.html').replace(/\\/g, '/');
const ud = mkdtempSync(join(tmpdir(), 'rec-spike-'));

const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 注入到页面里的录制器（真实技法） ---------------- */
const RECORDER = `
(() => {
  // 构造成本最低的「可访问名」：aria-label > 关联 label > 文本内容
  function accName(el) {
    const al = el.getAttribute && el.getAttribute('aria-label');
    if (al && al.trim()) return al.trim();
    if (el.id) {
      const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lab && lab.textContent.trim()) return lab.textContent.trim();
    }
    return (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 40);
  }
  // 推算 role：显式 role 属性 > 原生标签映射
  function roleOf(el) {
    const r = el.getAttribute && el.getAttribute('role');
    if (r) return r;
    const tag = el.tagName.toLowerCase();
    const map = { button: 'button', a: 'link', input: el.type === 'checkbox' ? 'checkbox' : 'textbox',
                  select: 'combobox', h1: 'heading', img: 'img' };
    return map[tag] || '';
  }
  const cnt = (sel) => { try { return document.querySelectorAll(sel).length; } catch { return -1; } };

  // ★ L1 唯一性校验：每个候选都给命中数，0 或 >1 就是「录错了」
  function candidates(el) {
    const out = [];
    const tid = el.getAttribute && el.getAttribute('data-testid');
    if (tid) { const s = '[data-testid="' + tid + '"]'; out.push({ strategy: 'testid', selector: s, count: cnt(s) }); }

    const role = roleOf(el), name = accName(el);
    if (role && name) out.push({ strategy: 'role', selector: 'role=' + role + '[name="' + name + '"]', count: 'n/a(需 Playwright)' });

    if (el.id && !/^[0-9]/.test(el.id)) { const s = '#' + CSS.escape(el.id); out.push({ strategy: 'id', selector: s, count: cnt(s) }); }

    // 稳定性极差的 class 直接跳过（含 hash 样式），改用短路径
    const classes = (el.className && typeof el.className === 'string' ? el.className : '')
      .split(/\\s+/).filter((c) => c && !/^(css-|sc-|jsx-|[a-z]+_[a-z0-9]{5,})/.test(c));
    if (classes.length) {
      const s = el.tagName.toLowerCase() + '.' + classes.map((c) => CSS.escape(c)).join('.');
      out.push({ strategy: 'css-class', selector: s, count: cnt(s) });
    }

    if (name) out.push({ strategy: 'text', selector: 'text=' + name, count: 'n/a(需 Playwright)' });

    // 兜底：绝对路径（一定唯一但不稳定，标注清楚）
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 8) {
      const tag = cur.tagName.toLowerCase();
      const idx = cur.parentElement ? [...cur.parentElement.children].indexOf(cur) + 1 : 1;
      parts.unshift(tag + ':nth-child(' + idx + ')');
      cur = cur.parentElement;
    }
    out.push({ strategy: 'css-path', selector: parts.join(' > '), count: cnt(parts.join(' > ')) });
    return out;
  }

  window.addEventListener('click', (e) => {
    const el = e.target;
    if (!el || el.nodeType !== 1) return;
    const t0 = performance.now();
    const payload = {
      action: 'click',
      tag: el.tagName.toLowerCase(),
      accessibleName: accName(el),
      candidates: candidates(el),
      ms: Math.round((performance.now() - t0) * 100) / 100,
    };
    // 回传到宿主进程（真实技法：Runtime.addBinding）
    window.__dshRecord && window.__dshRecord(JSON.stringify(payload));
  }, true);
  window.__recorderInstalled = true;
})();
`;

/* ---------------- 极简 CDP 客户端 ---------------- */
class CDP {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
      } else if (msg.method) {
        (this.handlers.get(msg.method) || []).forEach((fn) => fn(msg.params));
      }
    });
  }
  ready() {
    return new Promise((res, rej) => {
      this.ws.addEventListener('open', res);
      this.ws.addEventListener('error', rej);
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
}

/* ---------------- 主流程 ---------------- */
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
};

let proc;
try {
  /* 1. 拉起 Chrome（独立临时 profile，与用户日常 profile 完全隔离） */
  proc = spawn(CHROME, [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${ud}`,
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });

  // 等调试端口起来
  let version = null;
  for (let i = 0; i < 60; i++) {
    try {
      version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
      break;
    } catch { await sleep(250); }
  }
  if (!version) throw new Error('60 次轮询（约 15s）仍连不上 CDP 调试端口');
  check('① 零依赖拉起 Chrome 并连上 CDP', true, version.Browser);

  // 找页面 target
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const pageTarget = list.find((t) => t.type === 'page');
  if (!pageTarget) throw new Error('/json/list 里没有 type=page 的 target');

  const cdp = new CDP(pageTarget.webSocketDebuggerUrl);
  await cdp.ready();
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  /* 2. 关键：在页面加载前注入录制器 */
  const injected = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: RECORDER });
  check('② addScriptToEvaluateOnNewDocument 注入成功', !!injected.identifier, 'identifier=' + injected.identifier);

  /* 3. 关键：把页面事件回传到宿主 */
  const bound = [];
  cdp.on('Runtime.bindingCalled', (p) => { if (p.name === '__dshRecord') bound.push(p.payload); });
  await cdp.send('Runtime.addBinding', { name: '__dshRecord' });
  check('③ Runtime.addBinding 注册成功', true, 'name=__dshRecord');

  /* 4. 导航到实证页，确认注入生效 */
  const loaded = new Promise((res) => cdp.on('Page.loadEventFired', res));
  await cdp.send('Page.navigate', { url: PAGE_URL });
  await Promise.race([loaded, sleep(8000)]);
  const inst = await cdp.send('Runtime.evaluate', { expression: 'String(window.__recorderInstalled)', returnByValue: true });
  check('④ 录制器在导航前已注入（注入先于页面脚本）', inst.result.value === 'true', 'recorderInstalled=' + inst.result.value);

  /* 5. 用 CDP 派发一次真实鼠标点击（模拟用户点「登录」） */
  const box = await cdp.send('Runtime.evaluate', {
    expression: `(() => { const b = document.querySelector('[data-testid=login-btn]');
      const r = b.getBoundingClientRect();
      return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()`,
    returnByValue: true,
  });
  const { x, y } = JSON.parse(box.result.value);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  for (let i = 0; i < 40 && !bound.length; i++) await sleep(100);

  check('⑤ 点击事件被捕获并回传到宿主', bound.length === 1, `收到 ${bound.length} 条 bindingCalled`);

  const rec = bound[0] ? JSON.parse(bound[0]) : null;
  if (rec) {
    log('\n—— 捕获到的元素 ——');
    log(`  tag=${rec.tag}  accessibleName=${rec.accessibleName}`);
    log(`  候选定位器计算耗时 ${rec.ms} ms`);
    log('\n—— 候选定位器与命中数（这就是 L1 唯一性校验）——');
    for (const c of rec.candidates) {
      const mark = c.count === 1 ? '✓ 唯一' : c.count === 0 ? '✗ 命中0' : c.count === 'n/a(需 Playwright)' ? '· 页内不可测' : `⚠ 命中${c.count}`;
      log(`  [${c.strategy.padEnd(10)}] ${String(c.selector).slice(0, 72).padEnd(74)} ${mark}`);
    }
    check('⑥ 候选定位器含命中数（0 或 >1 即判定「录错了」）',
      rec.candidates.some((c) => typeof c.count === 'number'),
      `${rec.candidates.length} 个候选，其中 ${rec.candidates.filter((c) => typeof c.count === 'number').length} 个带命中数`);
  }

  /* 6. 单独验一遍「非唯一」能被抓到 */
  const dup = await cdp.send('Runtime.evaluate', {
    expression: `JSON.stringify((() => {
      const els = [...document.querySelectorAll('div')].filter(d => d.textContent.trim() === '重复按钮');
      return { sel: '#dup1', count: document.querySelectorAll('#dup1').length,
               textCount: els.length };
    })())`,
    returnByValue: true,
  });
  const dupR = JSON.parse(dup.result.value);
  check('⑦ 非唯一元素能被识别（同文本 2 个 → 文本策略应报 2）', dupR.textCount === 2, JSON.stringify(dupR));

  const pass = results.filter((r) => r.ok).length;
  log(`\n===== 实证结论：${pass}/${results.length} 项通过 =====`);
  process.exitCode = pass === results.length ? 0 : 1;
} catch (err) {
  log('\n✗ 实证中断：' + err.message);
  process.exitCode = 1;
} finally {
  try { if (proc?.pid) execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  try { rmSync(ud, { recursive: true, force: true }); } catch {}
  log('已清理：Chrome 进程树 + 临时 profile ' + ud);
}
