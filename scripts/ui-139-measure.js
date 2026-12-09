/**
 * 1.39 几何/密度复量 + OpenAPI 面快照导出（t9 验收用，可重复执行）
 *
 * 目的（对应 `docs/验收-代码工具-1.39.md`、任务书 t9 第 2/4 条）：
 *  - AC-POM-13：② 元素库**三组**状态 —— ① 首帧默认（不点任何表头，验默认态）② 手动收起 `el-auth` ③ 四组全手动展开；
 *  - AC-API-03：⑤ OpenAPI —— 空态 / 解析后 / 生成后 的内容区 `scrollHeight`、各组高度、**`openapi-params` 展开后的 body 高**
 *    （阈值按队长 t9 口径：`239 ≤ body ≤ 336`）；
 *  - AC-API-08：把 OpenAPI 页导成「真实 DOM + 真实样式表」快照，交给 `ui-geometry` / `ui-detect` 同口径跑一遍
 *    （既有 `scripts/ui-el-steps-panels.js` 只覆盖元素库三面板，不覆盖 OpenAPI 页）；
 *  - 顺带量**真机**的点击目标（元素表行内 input/select、`.el-note-toggle`）：
 *    界面门的 `small-tap` 是在**快照**里量的，本脚本在同一台机器量**真机 DOM**，用来区分「真缺陷」与「快照重绘工件」。
 *
 * 跑法（先 `npm run build:renderer`，脚本强制加载 dist 产物）：
 *   node scripts/ui-139-measure.js                     # 打印 JSON（含所有量测）
 *   node scripts/ui-139-measure.js --snapshot          # 额外导出 dist/ui-139-openapi-1200x800.html 供两道门
 *   PM_UI_OUT=dist/ui139 node scripts/ui-139-measure.js --snapshot   # 改快照前缀
 *
 * 口径：
 *  - 视口 1200×800（Emulation 锁死；与 `scripts/ui-el-steps-panels.js:53` 的门禁尺寸一致）；
 *  - 一律 `getBoundingClientRect()` / `scrollHeight`，不截图、不目测；
 *  - 打开/收起一律**点表头**（以 `aria-expanded` 为准），不直接改 `localStorage`（那会绕过组件状态）。
 *  - 快照剔除瞬态层（`[hidden]` 页签 / toast / 遮罩），与 `ui-el-steps-panels.js` 的 `dumpHtml` 同口径。
 *
 * 与既有 `scripts/ui-*.js` 同构：spawn Electron → CDP attach → `Runtime.evaluate` → 打印 JSON。零新增依赖。
 *
 * ## 前置
 * 1. `npm ci`（要有 `node_modules/electron/dist/electron.exe`）；
 * 2. `npm run build:renderer`（脚本强制加载 dist 产物；**dist 比 src 旧会直接 exit 4**，见下方陈旧构建守卫）；
 * 3. 无需登录态、无需网络、不写 vault；工作目录与 userData 全落系统临时目录。
 *
 * ## 退出码
 * - `0` 正常跑完（打印 JSON；量到的数字**不判红**，判定交给 `docs/门与基线-代码工具-1.39.md`）；
 * - `1` 脚本异常（应用没起来 / 元素库或 OpenAPI 页没渲染出来）；
 * - `2` 前置缺项（没有 electron.exe 或没有 dist/index.html）；
 * - `4` **陈旧构建**：`dist/index.html` 比 `src`/`electron` 最新源码旧（量到的是上一版界面）。
 *       确需对旧产物取证时设 `PM_ALLOW_STALE_DIST=1`（脚本会打印「结论只对这份产物有效」）。
 *
 * ## ⚠️ OpenAPI 面**没有 1.38 基线**（显式声明，不留隐式基线）
 * 1.38 从未对 OpenAPI 页跑过 `ui-geometry` / `ui-detect`（`ui-el-steps-panels.js` 只走到元素库三面板），
 * 所以本脚本量出的 OpenAPI 数字**只能做绝对判据**：
 * `239 ≤ params body ≤ 336`、生成后 `scrollHeight ≤ 1700`、三组全展开 `≤ 1872`、`openapi-files` 独立组默认 open 可收起。
 * **不许**写成「比 1.38 好了多少 / 有没有回归」—— 要可比基线，必须在同一份 1.38 产物上用**同一造态**拍一次快照（另开卡）。
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const PORT = Number(process.env.PM_UI_PORT || 9841);
/**
 * 测试口令（契约 D4-8 / SEC-R3-06）：**仓库里不留任何口令字面量**。
 * 取值与 `scripts/lib/probe-app.js` 的 `PW_INFO` 是同一份实现：`PM_PROBE_PW` → 缺省则本次运行
 * 随机生成（只用于临时 profile，跑完随目录一起删），stdout 只打脱敏提示、不打印明文。
 */
const { PW, PW_INFO } = require('./lib/probe-app');

console.log(PW_INFO.note);
const OUT_BASE = process.env.PM_UI_OUT || path.join('dist', 'ui-139-openapi');
const WANT_SNAPSHOT = process.argv.includes('--snapshot');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SPEC = JSON.stringify({
  openapi: '3.0.3',
  info: { title: 'Probe API', version: '1.0.0' },
  paths: {
    '/pets': {
      get: {
        operationId: 'listPets',
        tags: ['pet'],
        responses: { '200': { description: 'OK' } },
      },
      post: {
        operationId: 'createPet',
        tags: ['pet'],
        requestBody: { content: { 'multipart/form-data': { schema: { type: 'object' } } } },
        responses: { '200': { description: 'OK' } },
      },
    },
    '/store/order': {
      get: {
        operationId: 'getOrder',
        tags: ['store'],
        parameters: [{ name: 'id', in: 'query', schema: { type: 'string' } }],
        responses: { '200': { description: 'OK' } },
      },
    },
  },
}, null, 2);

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
  return { ev, waitFor, send, close: () => ws.close() };
}

const setNativeValue = `(el, v) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el.constructor.prototype;
  const d = Object.getOwnPropertyDescriptor(proto, 'value');
  d.set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}`;

/** 量当前页：组态（含每组的 h / body 高 / 摘要）+ 内容区滚动高 + 表格行内控件与 el-note 的真机矩形 */
const MEASURE = `(() => {
  const rect = (el) => { const b = el.getBoundingClientRect(); return [Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height)]; };
  const groups = [...document.querySelectorAll('[data-pg-group]')].map((el) => {
    const head = el.querySelector('.pnl-head');
    const body = el.querySelector('.pnl-body');
    return {
      id: el.getAttribute('data-pg-group'),
      collapsed: el.getAttribute('data-pg-collapsed'),
      ariaExpanded: head ? head.getAttribute('aria-expanded') : null,
      clickable: !!(head && head.classList.contains('is-clickable')),
      h: Math.round(el.getBoundingClientRect().height),
      bodyH: body ? Math.round(body.getBoundingClientRect().height) : null,
      summary: (el.querySelector('[data-pg-summary]') || {}).textContent || null,
      visible: el.getBoundingClientRect().height > 0,
    };
  });
  const area = document.querySelector('.content-area');
  const cells = [...document.querySelectorAll('#pg-body-el-table tbody tr td input, #pg-body-el-table tbody tr td select')].map((el) => {
    const cs = getComputedStyle(el);
    return { tag: el.tagName.toLowerCase(), rect: rect(el), height: cs.height, minHeight: cs.minHeight, fontSize: cs.fontSize };
  });
  const note = document.querySelector('.el-note-toggle');
  const heads = [...document.querySelectorAll('[data-pg-group] .pnl-head.is-clickable')].map((el) => {
    const b = el.getBoundingClientRect();
    return { group: el.closest('[data-pg-group]').getAttribute('data-pg-group'), rect: [Math.round(b.width), Math.round(b.height)] };
  });
  return {
    viewport: [window.innerWidth, window.innerHeight],
    contentScrollHeight: area ? area.scrollHeight : null,
    groups,
    tableCells: cells,
    noteToggle: note ? { rect: rect(note) } : null,
    headers: heads,
  };
})()`;

(async () => {
  if (!fs.existsSync(EXE)) { console.error('✗ 找不到 electron.exe，先 npm ci'); process.exit(1); }
/* 1.39.0（t15）：**陈旧构建守卫**。
   * 界面门量的是 dist 产物；若 dist 比 src/electron 旧，量到的是上一版界面 —— 这类"幽灵红"最容易被
   * 当成实现缺陷（t9 就踩过一次：同一份 src、两次跑出 11px / 34px 两种结论）。
   * 默认拒绝跑（exit 4）；确需对旧产物取证时设 PM_ALLOW_STALE_DIST=1。 */
  const newestSrc = (() => {
    let newest = 0; let newestFile = '';
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) { walk(full); continue; }
        if (!/\.(tsx?|jsx?|css)$/.test(ent.name)) continue;
        const m = fs.statSync(full).mtimeMs;
        if (m > newest) { newest = m; newestFile = full; }
      }
    };
    walk(path.join(ROOT, 'src'));
    walk(path.join(ROOT, 'electron'));
    return { newest, newestFile };
  })();
  const distAt = fs.statSync(path.join(ROOT, 'dist', 'index.html')).mtimeMs;
  if (newestSrc.newest > distAt && process.env.PM_ALLOW_STALE_DIST !== '1') {
    console.error('✗ dist 比源码旧：量到的会是上一版界面（幽灵红的主要来源之一）');
    console.error('  dist/index.html      ' + new Date(distAt).toISOString());
    console.error('  最新源码             ' + new Date(newestSrc.newest).toISOString() + '  ' + path.relative(ROOT, newestSrc.newestFile));
    console.error('  处理：先 npm run build:renderer；确需对旧产物取证时设 PM_ALLOW_STALE_DIST=1');
    process.exit(4);
  }
  if (newestSrc.newest > distAt) console.log('⚠ PM_ALLOW_STALE_DIST=1：正用旧 dist 取证（结论只对这份产物有效）');

  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) { console.error('✗ 没有 dist/index.html，先 npm run build:renderer'); process.exit(1); }

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-139-measure-'));
  const workDir = path.join(ud, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.PM_USE_DIST = '1';

  const app = spawn(EXE, ['.', '--no-sandbox', `--remote-debugging-port=${PORT}`, `--user-data-dir=${ud}`], {
    env, cwd: ROOT, windowsHide: true,
  });
  const killApp = () => { try { app.kill(); } catch { /* ignore */ } };

  let target = null;
  for (let i = 0; i < 80; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && !String(t.url || '').startsWith('devtools://'));
      if (target) break;
    } catch { /* not ready */ }
    await sleep(400);
  }
  if (!target) { console.error('✗ 应用没起来（CDP 无 page target）'); killApp(); process.exit(1); }

  const M = await attach(target.webSocketDebuggerUrl);
  const { ev, waitFor, send } = M;
  await sleep(1000);
  await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
  await sleep(500);

  const out = {
    meta: {
      viewport: '1200x800',
      distBuiltAt: fs.statSync(path.join(ROOT, 'dist', 'index.html')).mtime.toISOString(),
      startedAt: new Date().toISOString(),
      userDataDir: ud,
    },
    pom: {},
    openapi: {},
    snapshot: null,
  };

  /* ① 解锁（首次 = 设置主密码） */
  const needsSetup = await waitFor(`[...document.querySelectorAll('button')].some(b => /设置主密码并开始使用/.test(b.textContent))`, 20000);
  if (needsSetup) {
    await ev(`(() => {
      const set = ${setNativeValue};
      [...document.querySelectorAll('input[type=password]')].forEach((i) => set(i, ${JSON.stringify(PW)}));
      const hint = document.querySelector('input[placeholder*="提示"]');
      if (hint) set(hint, 'probe');
      const btn = [...document.querySelectorAll('button')].find(b => /设置主密码并开始使用/.test(b.textContent));
      if (btn) btn.click();
      return true;
    })()`);
    await sleep(3000);
  }
  if (!(await waitFor(`!!document.querySelector('.nav-item')`, 20000))) { console.error('✗ 解锁失败'); killApp(); process.exit(1); }

  /* ② 种子：1 页 6 元素 + 1 条录制（让 el-recordings 出现）+ workDir */
  const seeded = await ev(`(async () => {
    const now = new Date().toISOString();
    const els = [
      { id: 'e1', name: '账号框', locator: '#account', kind: 'css', source: 'manual' },
      { id: 'e2', name: '密码框', locator: '#password', kind: 'css', source: 'manual' },
      { id: 'e3', name: '登录按钮', locator: 'button', kind: 'role', roleName: '登录', source: 'manual' },
      { id: 'e4', name: '忘记密码', locator: '忘记密码？', kind: 'text', source: 'manual' },
      { id: 'e5', name: '标题', locator: 'h1', kind: 'css', source: 'manual' },
      { id: 'e6', name: '提示条', locator: '.hint', kind: 'css', source: 'manual' },
    ];
    const page = { id: 'p1', name: '登录页', baseUrl: 'https://example.com/login', className: 'LoginPage', elements: els, note: 'measure', updatedAt: now };
    const rec = [{ id: 'r1', pageId: 'p1', at: now, steps: [{ id: 's1', index: 0, action: 'navigate', locator: { kind: 'url', value: 'https://example.com/login' }, elementId: null }] }];
    const a = await window.electronAPI.wsSet('pomPages', [page]);
    const b = await window.electronAPI.wsSet('uiRecordings', rec);
    try { localStorage.setItem('pm.el.workDir', ${JSON.stringify(workDir)}); } catch (e) {}
    return { ok: !!(a && a.success) && !!(b && b.success) };
  })()`);
  if (!seeded || !seeded.ok) { console.error('✗ 种子写入失败', seeded); killApp(); process.exit(1); }

  /* ③ 进「代码工具 → 元素库」 */
  await ev(`(() => { const n = [...document.querySelectorAll('.nav-item')].find(x => x.textContent.includes('代码工具')); if (n) n.click(); return !!n; })()`);
  await sleep(1000);
  await ev(`(() => { const t = [...document.querySelectorAll('button[role=tab]')].find(x => x.textContent.includes('元素库')); if (t) t.click(); return !!t; })()`);
  if (!(await waitFor(`!!document.querySelector('[data-pg-group="el-table"]')`, 15000))) { console.error('✗ 元素库未渲染'); killApp(); process.exit(1); }
  await sleep(900);

  /* ④ 首帧默认态（不点任何表头） */
  out.pom.initial = await ev(MEASURE);

  /** 只点「可折叠」表头，把指定组设成目标状态；其余组保持不动 */
  const setGroups = async (targets) => {
    const heads = await ev(`[...document.querySelectorAll('[data-pg-group] .pnl-head.is-clickable')].map((el) => ({
      id: el.closest('[data-pg-group]').getAttribute('data-pg-group'),
      expanded: el.getAttribute('aria-expanded'),
    }))`);
    for (const h of heads) {
      if (!(h.id in targets)) continue;
      const want = targets[h.id];
      if ((h.expanded === 'true') !== want) {
        await ev(`(() => { const el = document.querySelector('[data-pg-group="${h.id}"] .pnl-head.is-clickable'); if (el) el.click(); return true; })()`);
        await sleep(320);
      }
    }
    await sleep(350);
  };

  /* ⑤ 手动收起 el-auth */
  await setGroups({ 'el-auth': false });
  out.pom.authClosed = await ev(MEASURE);

  /* ⑥ 四组全展开（el-hit / el-auth / el-trial / el-recordings 里存在的都展开） */
  const present = await ev(`[...document.querySelectorAll('[data-pg-group] .pnl-head.is-clickable')].map((el) => el.closest('[data-pg-group]').getAttribute('data-pg-group'))`);
  const allOpen = {};
  present.forEach((id) => { allOpen[id] = true; });
  await setGroups(allOpen);
  out.pom.allOpen = await ev(MEASURE);

  /* ⑦ OpenAPI 页：空态 → 解析 → 生成；并各量一次（params 展开前后都量） */
  await ev(`(() => { const t = [...document.querySelectorAll('button[role=tab]')].find(x => x.textContent.includes('OpenAPI')); if (t) t.click(); return !!t; })()`);
  if (!(await waitFor(`!!document.querySelector('[data-pg-group="openapi-input"]')`, 15000))) { console.error('✗ OpenAPI 页未渲染'); killApp(); process.exit(1); }
  await sleep(700);
  out.openapi.empty = await ev(MEASURE);

  const parsed = await ev(`(async () => {
    const set = ${setNativeValue};
    const ta = document.querySelector('[data-pg-group="openapi-input"] textarea');
    if (!ta) return { err: 'no textarea' };
    set(ta, ${JSON.stringify(SPEC)});
    await new Promise(r => setTimeout(r, 300));
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '解析文本');
    if (btn) btn.click();
    await new Promise(r => setTimeout(r, 1000));
    return { parsed: !!document.querySelector('[data-pg-group="openapi-parsed"]') };
  })()`);
  out.openapi.parseAction = parsed;
  out.openapi.parsedDefault = await ev(MEASURE);           // params 默认收起
  await setGroups({ 'openapi-params': true });
  out.openapi.parsedParamsOpen = await ev(MEASURE);        // params 展开：量 body 高

  const generated = await ev(`(async () => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '生成代码');
    if (!btn) return { err: 'no generate button' };
    btn.click();
    await new Promise(r => setTimeout(r, 1600));
    return {
      files: !!document.querySelector('[data-pg-group="openapi-files"]'),
      filesSummary: (document.querySelector('[data-pg-summary="openapi-files"]') || {}).textContent || null,
    };
  })()`);
  out.openapi.generateAction = generated;
  out.openapi.generated = await ev(MEASURE);               // params 仍展开、files 默认展开

  /* 收起 openapi-parsed，验「收起后摘要仍带告警数」（AC-API-04） */
  await setGroups({ 'openapi-parsed': false });
  out.openapi.parsedCollapsed = await ev(MEASURE);

  /* ⑧ 可选：把 OpenAPI 页导成快照（供 ui-geometry / ui-detect 同口径跑） */
  if (WANT_SNAPSHOT) {
    const cssFiles = fs.existsSync(path.join(ROOT, 'dist', 'assets'))
      ? fs.readdirSync(path.join(ROOT, 'dist', 'assets')).filter((f) => f.endsWith('.css'))
      : [];
    const cssText = cssFiles.map((f) => fs.readFileSync(path.join(ROOT, 'dist', 'assets', f), 'utf8')).join('\n');
    const dumpedRaw = await ev(`(() => {
      // 1.39.0（t13 / 同 t15 口径）：导出快照时标注「裁剪伪红」——
    // 门的 small-tap 用可见矩形判（被 overflow:hidden|clip 祖先裁掉的部分不算），
    // 于是「控件自身 ≥24px、只是跨在容器裁切边界（含页面底部）上」会被判成点击目标过小。
    // 只标「自身 ≥24px 且 0<可见<24px」，raw<24 的一律不标（真小目标仍会红）。
    const TAP = 24;
    const clipper = (v) => v === 'hidden' || v === 'clip';
    const marked = [];
    const interactive = document.querySelectorAll('a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[tabindex]:not([tabindex="-1"])');
    for (const el of interactive) {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) continue;
      let vis = { x: r.x, y: r.y, w: r.width, h: r.height };
      for (let par = el.parentElement; par && par !== document.documentElement; par = par.parentElement) {
        const pcs = getComputedStyle(par);
        const ox = pcs.overflowX, oy = pcs.overflowY;
        if (!clipper(ox) && !clipper(oy)) continue;
        const a = par.getBoundingClientRect();
        if (a.height < 24 || a.width < 24) continue;
        if (clipper(ox)) { const left = Math.max(vis.x, a.x), right = Math.min(vis.x + vis.w, a.x + a.width); vis = { x: left, y: vis.y, w: Math.max(0, right - left), h: vis.h }; }
        if (clipper(oy)) { const top = Math.max(vis.y, a.y), bottom = Math.min(vis.y + vis.h, a.y + a.height); vis = { x: vis.x, y: top, w: vis.w, h: Math.max(0, bottom - top) }; }
      }
      const rawMin = Math.min(r.width, r.height);
      const visMin = Math.min(vis.w, vis.h);
      if (rawMin >= TAP && visMin > 0 && visMin < TAP) {
        const why = 'clip-artifact raw=' + Math.round(r.width) + 'x' + Math.round(r.height) + ' visible=' + Math.round(vis.w) + 'x' + Math.round(vis.h);
        el.setAttribute('data-ui-geometry-ignore', why);
        marked.push((el.id ? '#' + el.id : el.tagName.toLowerCase()) + ' ' + why);
      }
    }
    const clone = document.documentElement.cloneNode(true);
      clone.querySelectorAll('script').forEach(n => n.remove());
      clone.querySelectorAll('[hidden]').forEach(n => n.remove());
      clone.querySelectorAll('[class*="toast"]').forEach(n => n.remove());
      clone.querySelectorAll('.modal-overlay, .modal').forEach(n => n.remove());
      return JSON.stringify({ html: '<!doctype html>' + clone.outerHTML, marked });
    })()`);
    const dumped = JSON.parse(dumpedRaw);
    const html = dumped.html;
    (dumped.marked || []).forEach((m) => console.log('  · 裁剪伪红已标注（自身≥24px，可见<24px）：' + m));
    fs.mkdirSync(path.dirname(path.join(ROOT, OUT_BASE)), { recursive: true });
    const file = path.join(ROOT, `${OUT_BASE}-1200x800.html`);
    fs.writeFileSync(file, String(html).replace(/<head([^>]*)>/i, `<head$1><style data-proof="dist-assets">\n${cssText}\n</style>`), 'utf8');
    out.snapshot = { file: path.relative(ROOT, file), bytes: fs.statSync(file).size, cssBytes: cssText.length };
  }

  M.close();
  killApp();
  await sleep(300);
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
})().catch((e) => { console.error('✗ 脚本异常：', e && e.stack ? e.stack : e); process.exit(1); });
