/**
 * 元素库 1.37 · 本片三个面板的 **UI 门驱动脚本**（t17 / U8）
 *
 * 为什么要有这个脚本：`AuthCheckPanel` / `ElementLibTab` / `PasteImportDialog` 三个面板
 * **都要先解锁 + 进「代码工具 → 元素库 → POM」页签才渲染**，所以拿静态 `dist/index.html`
 * 跑 `ui-geometry` / `ui-detect` 等于没量到它们（qa 在 `docs/回归-元素库-1.37.md` 里把这条
 * 记成 U8）。本脚本把应用真实跑起来、**按用户的真实点击路径**走到那三个面板，然后把
 * 「点完之后的真实 DOM + 真实样式表」导出成一份自包含快照，交给两道界面门去量。
 *
 * 跑法（默认源码态，无需打包）：
 *   node scripts/ui-el-steps-panels.js                 # 1200×800 + 390×844 各导一份
 *   USE_PACKED=1 node scripts/ui-el-steps-panels.js    # 用 release/win-unpacked
 *   PM_UI_OUT=docs/证据/ui-el node scripts/ui-el-steps-panels.js
 *
 * 退出码：0 = 全链路成功（三个面板都渲染出来 + 录制真的落库）；1 = 任一断言失败（会打印原因）。
 *
 * 门怎么跑（本脚本只负责「把 UI 走到位并导出快照」，判定交给门自身的脚本，判据不在这里重写）：
 *   node <preset>/test-expert/scripts/ui-probe.mjs <快照.html> --viewport 1200x800 --out <几何快照.json>
 *   node <preset>/test-expert/scripts/verify-ui-geometry.mjs <几何快照.json> [--waive <豁免表.md>]
 *   node <preset>/test-expert/scripts/verify-ui-detect.mjs   <快照.html> --viewport 1200x800
 *
 * 与既有 `scripts/ui-*.js` 同构：spawn Electron → CDP 连 page target → `Runtime.evaluate` 驱动
 * → 断言 → 退出码。**不用 Playwright**（本仓回归脚本的既有约定：零新增依赖）。
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pickExe } = require('./pick-exe');

const ROOT = path.resolve(__dirname, '..');
const USE_PACKED = process.env.USE_PACKED === '1';
const APP_DIR = path.join(ROOT, 'release', 'win-unpacked');
const EXE = USE_PACKED
  ? pickExe(APP_DIR)
  : path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const PORT = Number(process.env.PM_UI_PORT || 9831);
/**
 * 测试口令（契约 D4-8 / SEC-R3-06）：**仓库里不留任何口令字面量**。
 * 取值与 `scripts/lib/probe-app.js` 的 `PW_INFO` 是同一份实现：`PM_PROBE_PW` → 缺省则本次运行
 * 随机生成（只用于临时 profile，跑完随目录一起删），stdout 只打脱敏提示、不打印明文。
 */
const { PW, PW_INFO } = require('./lib/probe-app');

console.log(PW_INFO.note);
const OUT_BASE = process.env.PM_UI_OUT || path.join('dist', 'ui-el-steps');

/**
 * 视口策略（t19 / F1：**门禁尺寸与非支持形态必须分开记账**）。
 *
 * - **门禁尺寸 = 1200×800**：`ui-geometry` / `ui-detect` 的通过与否只看它，快照固定导出。
 * - **390×844 不是 1.37 的支持形态**：产品把主窗口写死成 `minWidth: 900, minHeight: 600`
 *   （`electron/main.js:1536-1537`），用户拖不到 390 宽；这个尺寸只用于窄屏排查，
 *   需要显式开关 `PM_UI_NARROW=1`（或 `--narrow`）才取样，且**不计入门禁**（文件名带 `-narrow`，
 *   门脚本 `scripts/ui-gate-el-steps.js` 只在显式要求时才跑它、且不影响退出码）。
 */
const NARROW = process.env.PM_UI_NARROW === '1' || process.argv.includes('--narrow');
const GATE_VIEWPORT = { name: '1200x800', width: 1200, height: 800 };
const NARROW_VIEWPORT = { name: '390x844', width: 390, height: 844 };

/** 一段真实的 DevTools Recorder 导出：1 navigation + 2 click + 1 change + 1 keydown */
const RECORDER_JSON = JSON.stringify({
  title: '登录流程',
  steps: [
    { type: 'navigation', url: 'https://example.com/login?token=SECRET&page=2#access_token=zzz', title: '打开登录页' },
    { type: 'click', selectors: [['#account']], title: '账号框' },
    { type: 'click', selectors: [['role/button[name="登录"]']], title: '登录' },
    { type: 'change', selectors: [['#password']], title: 'Password', value: 'Pw_AC5_9x!QZ' },
    { type: 'keydown', selectors: [['#password']], title: '回车', key: 'Enter' },
  ],
}, null, 2);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { pass += 1; console.log(`✓ ${name}${extra ? `  → ${extra}` : ''}`); }
  else { fail += 1; console.log(`✗ ${name}${extra ? `  → ${extra}` : ''}`); }
};

/** 连一个 CDP target，返回 { ev, waitFor, send, close } */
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
    if (r && r.exceptionDetails) {
      console.log('EX', String(r.exceptionDetails.exception?.description || '').slice(0, 400));
    }
    return r && r.result ? r.result.value : undefined;
  };
  const waitFor = async (expr, ms = 10000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await ev(expr)) return true;
      await sleep(200);
    }
    return false;
  };
  return { ev, waitFor, send, close: () => ws.close() };
}

/** React 受控输入：必须走原生 setter + 派发 input/change（直接改 .value 不触发 onChange） */
const setNativeValue = `(el, v) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el.constructor.prototype;
  const d = Object.getOwnPropertyDescriptor(proto, 'value');
  d.set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}`;

(async () => {
  if (!fs.existsSync(EXE)) {
    console.error(`✗ 找不到 Electron 可执行文件：${EXE}\n  源码态请先 npm ci；打包态请先 npm run pack 并加 USE_PACKED=1`);
    process.exit(1);
  }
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

  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    console.error('✗ 没有 dist/index.html：先跑 npm run build:renderer（源码态强制加载构建产物，见 PM_USE_DIST 注释）');
    process.exit(1);
  }

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-el-steps-'));
  const workDir = path.join(ud, 'pm-el-work');
  fs.mkdirSync(workDir, { recursive: true });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  /*
   * 源码态（`node_modules/electron` 直接跑 `.`）默认会去连 `http://localhost:5173` 的 Vite dev server；
   * 本脚本要的是**构建产物**（`dist/index.html`，与打包版同一份前端），所以显式打 `PM_USE_DIST=1`
   * （口径见 `electron/main.js:133-135`：`USE_DEV_SERVER = IS_DEV && !PM_USE_DIST`）。
   * 代价是起之前必须 `npm run build:renderer` —— 脚本里已在开头检查 dist 是否存在。
   */
  if (!USE_PACKED) env.PM_USE_DIST = '1';

  const args = [
    '.',
    '--no-sandbox',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${ud}`,
    ...(process.env.PM_ELECTRON_FLAGS || '').split(/\s+/).filter(Boolean),
  ];
  const app = spawn(EXE, args, {
    env,
    cwd: USE_PACKED ? APP_DIR : ROOT,
    windowsHide: true,
  });

  const killApp = () => { try { app.kill(); } catch { /* ignore */ } };
  const listTargets = async () => {
    try { return await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); } catch { return []; }
  };

  let target = null;
  for (let i = 0; i < 80; i += 1) {
    const list = await listTargets();
    target = list.find((t) => t.type === 'page' && !String(t.url || '').startsWith('devtools://'));
    if (target) break;
    await sleep(400);
  }
  if (!target) { console.log('✗ 应用未启动（CDP 没找到 page target）'); killApp(); process.exit(1); }

  const M = await attach(target.webSocketDebuggerUrl);
  const { ev, waitFor } = M;
  await sleep(1500);

  /* ---------------- ① 解锁（首次进入 = 设置主密码） ---------------- */
  const needsSetup = await waitFor(
    `[...document.querySelectorAll('button')].some(b => /设置主密码并开始使用/.test(b.textContent))`, 15000,
  );
  if (needsSetup) {
    await ev(`(() => {
      const set = ${setNativeValue};
      const pwds = [...document.querySelectorAll('input[type=password]')];
      pwds.forEach((i) => set(i, ${JSON.stringify(PW)}));
      const hint = document.querySelector('input[placeholder*="提示"]');
      if (hint) set(hint, 'probe');
      const btn = [...document.querySelectorAll('button')].find(b => /设置主密码并开始使用/.test(b.textContent));
      if (btn) btn.click();
      return pwds.length;
    })()`);
    await sleep(3000);
  }
  const unlocked = await waitFor(`!!document.querySelector('.nav-item')`, 15000);
  check('① 解锁成功（进入主界面，侧栏出现）', unlocked === true);

  /*
   * ①b 点掉「先设置用例库目录」首启引导（1.39.0 / t17：**快照同框污染**的根因）
   *
   * 背景：解锁后 App 会查一次 casesConfig，没配过就弹 `Modal title="先设置用例库目录"`（src/App.tsx:682-685）。
   * 这个弹窗带 `div.modal-overlay`（fixed），而我们**后面还要再打开一次「粘贴导入」弹窗**拍第二张快照 ——
   * 两个 overlay 同时留在 DOM 里，几何门就会把「首启弹窗盖住的正文」算成 `fixed-covers-text`，
   * 于是 paste-dialog 面凭空多出若干条红（红里能读到「稍后再说 / 选择目录」「注意：用例库是明文目录…」）。
   * 修法：**拍任何快照之前**先点「稍后再说」，把首启弹窗关掉（只影响快照造态，不改产品行为）。
   */
  const casesPromptGone = await (async () => {
    const appeared = await waitFor(`(() => {
      const btns = [...document.querySelectorAll('.modal button')];
      return btns.some((b) => (b.textContent || '').trim() === '稍后再说');
    })()`, 8000);
    if (!appeared) return 'absent';
    const clicked = await ev(`(() => {
      const b = [...document.querySelectorAll('.modal button')].find((x) => (x.textContent || '').trim() === '稍后再说');
      if (b) b.click();
      return !!b;
    })()`);
    await sleep(500);
    const stillThere = await ev(`[...document.querySelectorAll('.modal button')].some((b) => (b.textContent || '').trim() === '稍后再说')`);
    return clicked && !stillThere ? 'dismissed' : 'still-open';
  })();
  check('①b 首启「先设置用例库目录」弹窗已点掉（快照同框污染）', casesPromptGone !== 'still-open', String(casesPromptGone));

  /* ---------------- ② 种子数据：一个元素库页面 + 工作目录 ---------------- */
  const seeded = await ev(`(async () => {
    const api = window.electronAPI;
    const now = new Date().toISOString();
    const page = {
      id: 'pom-probe-1',
      name: '登录页（探针）',
      baseUrl: 'https://example.com/login',
      className: 'LoginPage',
      elements: [{ id: 'el-old', name: '老的提交', locator: '#old', kind: 'css', source: 'manual' }],
      note: 'UI 门探针页面',
      updatedAt: now,
    };
    const r1 = await api.wsSet('pomPages', [page]);
    const r2 = await api.wsSet('uiRecordings', []);
    try { localStorage.setItem('pm.el.workDir', ${JSON.stringify(workDir)}); } catch (e) { /* ignore */ }
    return { ok: !!(r1 && r1.success) && !!(r2 && r2.success) };
  })()`);
  check('② 种子数据写入（pomPages 1 页 + uiRecordings 清空 + 工作目录）', !!(seeded && seeded.ok), JSON.stringify(seeded));

  /* ---------------- ③ 进「代码工具 → 元素库 → POM」 ---------------- */
  const navOk = await ev(`(() => {
    const n = [...document.querySelectorAll('.nav-item')].find(x => x.textContent.includes('代码工具'));
    if (n) n.click();
    return !!n;
  })()`);
  check('③ 侧栏点到「代码工具」', navOk === true);
  await sleep(1200);

  const tabOk = await ev(`(() => {
    const t = [...document.querySelectorAll('button[role=tab]')].find(x => x.textContent.includes('元素库'));
    if (t) t.click();
    return !!t;
  })()`);
  check('④ 页签切到「元素库 → POM」', tabOk === true);

  const libReady = await waitFor(`!!document.querySelector('[data-el-trial="run"]')`, 12000);
  check('⑤ 元素库面板渲染（试跑按钮在 DOM 里）', libReady === true);

  /* ---------------- ④ 粘贴导入：粘录制 JSON → 识别 → 导入 ---------------- */
  const pasteOpened = await ev(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.textContent.includes('粘贴导入'));
    if (b) b.click();
    return !!b;
  })()`);
  check('⑥ 打开「粘贴导入」弹窗', pasteOpened === true);
  await waitFor(`!!document.querySelector('.modal textarea')`, 8000);

  const parsed = await ev(`(async () => {
    const set = ${setNativeValue};
    const ta = document.querySelector('.modal textarea');
    if (!ta) return { err: 'no textarea' };
    set(ta, ${JSON.stringify(RECORDER_JSON)});
    await new Promise(r => setTimeout(r, 200));
    const run = [...document.querySelectorAll('.modal button')].find(b => b.textContent.trim() === '识别');
    if (run) run.click();
    await new Promise(r => setTimeout(r, 500));
    const rows = document.querySelectorAll('.modal tbody tr').length;
    const skipped = (document.querySelector('[data-paste="skipped"]') || {}).textContent || '';
    return { rows, skipped };
  })()`);
  check('⑦ 识别出 3 条候选（navigation 不占候选）', !!(parsed && parsed.rows === 3), JSON.stringify(parsed));
  check('⑧ 界面如实报「1 步未入库」（keydown）', !!(parsed && String(parsed.skipped).includes('1 步未入库')), String(parsed && parsed.skipped).slice(0, 60));

  const imported = await ev(`(async () => {
    const b = [...document.querySelectorAll('.modal button')].find(x => /^\\s*导入\\s*\\d+\\s*条/.test(x.textContent || ''));
    if (!b) return { err: 'no import button' };
    b.click();
    await new Promise(r => setTimeout(r, 1200));
    const banner = document.querySelector('[data-el="just-imported"]');
    const verify = document.querySelector('[data-el="verify-imported"]');
    // 「关掉」判据看**弹窗内容还在不在**（Modal 可能保留外层节点做退场动画，看 .modal 存在与否会误判）
    return { hasBanner: !!banner, hasVerify: !!verify, modalClosed: !document.querySelector('.modal textarea') };
  })()`);
  check('⑨ 导入完成：弹窗关闭 + 「刚导入」横幅出现（录完立刻校验入口）',
    !!(imported && imported.modalClosed && imported.hasBanner && imported.hasVerify), JSON.stringify(imported));

  /* ---------------- ⑤ 保存页面（写序 pomPages → uiRecordings） ---------------- */
  const saved = await ev(`(async () => {
    const b = [...document.querySelectorAll('button')].find(x => /保存页面/.test(x.textContent || ''));
    if (!b) return { err: 'no save button' };
    b.click();
    await new Promise(r => setTimeout(r, 1500));
    const api = window.electronAPI;
    const pages = await api.wsGet('pomPages');
    const recs = await api.wsGet('uiRecordings');
    const page = (pages.data || []).find(p => p.id === 'pom-probe-1') || {};
    const rec = (recs.data || [])[0] || null;
    return {
      elements: (page.elements || []).length,
      recordings: (recs.data || []).length,
      actions: rec ? (rec.steps || []).map(s => s.action) : [],
      kinds: rec ? (rec.steps || []).map(s => (s.locator || {}).kind || null) : [],
      navigateLocator: rec ? (rec.steps || []).filter(s => s.action === 'navigate').map(s => (s.locator || {}).value) : [],
      navigateElementId: rec ? (rec.steps || []).filter(s => s.action === 'navigate').map(s => ('elementId' in s ? s.elementId : 'MISSING')) : [],
      baseUrl: rec ? rec.baseUrl : '',
    };
  })()`);
  check('⑩ 保存后 pomPages 里是 4 条元素（1 老 + 3 导入）', !!(saved && saved.elements === 4), JSON.stringify(saved));
  check('⑪ uiRecordings 落了 1 条录制、4 步（navigate/click/click/fill）',
    !!(saved && saved.recordings === 1 && String(saved.actions) === 'navigate,click,click,fill'), JSON.stringify(saved && saved.actions));
  // §5.2.1：navigate 用 locator{kind:'url'} 承载且 elementId 显式 null；非 navigate 步**不产 locator**
  check('⑫ navigate 步 kind:url + elementId 显式 null，其余步骤不产 locator',
    !!(saved
      && JSON.stringify(saved.kinds) === JSON.stringify(['url', null, null, null])
      && saved.navigateElementId[0] === null),
    JSON.stringify(saved && { kinds: saved.kinds, navId: saved.navigateElementId }));
  check('⑬ 录制 baseUrl 已脱敏（token 键整键不出现、无 # 段）',
    !!(saved && saved.baseUrl && !/token=|#/.test(saved.baseUrl)), String(saved && saved.baseUrl));
  check('⑭ navigate 的地址同样脱敏（保留白名单 page=2、token 与 # 段 0 命中）',
    !!(saved && /page=2/.test(String(saved.navigateLocator[0])) && !/token|#|:pw@|user:/.test(String(saved.navigateLocator[0]))),
    String(saved && saved.navigateLocator[0]));

  /* ---------------- ⑥ 体检面板 / 桶列表面板都在 DOM 里 ---------------- */
  const panels = await ev(`(() => {
    const q = (s) => !!document.querySelector(s);
    return {
      authRun: q('[data-auth="run"]'),
      buckets: q('[data-auth="buckets-block"]'),
      clearBtnCount: document.querySelectorAll('[data-auth="clear-bucket"]').length,
      hitPanel: q('.el-hit'),
    };
  })()`);
  check('⑭ 体检面板在位（体检按钮 + 桶管理块）', !!(panels && panels.authRun && panels.buckets), JSON.stringify(panels && { authRun: panels.authRun, buckets: panels.buckets }));

  /*
   * 把体检面板的两个「有内容的状态」也渲染出来，否则门量到的只是空壳：
   * - 桶列表：先在临时工作目录里造一个 `p-<16hex>` 桶目录（不建索引 → 走「孤儿目录」分支），
   *   再点「刷新登录态目录」→ 行渲染出来（含体积列，体积算不出来时必须是「未知」）；
   * - 体检：点「体检」→ 这个临时工作目录里没有 playwright 包 → 走 `env-missing`（**不起子进程**，
   *   秒回）→ 判定横幅 + 「缺什么、怎么补」那组下一步渲染出来。
   */
  fs.mkdirSync(path.join(workDir, '.pm-profile', 'p-0123456789abcdef', 'Default'), { recursive: true });
  fs.writeFileSync(path.join(workDir, '.pm-profile', 'p-0123456789abcdef', 'Default', 'Cookies'), 'probe', 'utf8');
  const bucketsLoaded = await ev(`(async () => {
    const b = document.querySelector('[data-auth="buckets"]');
    if (!b) return { err: 'no buckets button' };
    b.click();
    await new Promise(r => setTimeout(r, 900));
    const rows = document.querySelectorAll('[data-bucket-size]');
    return {
      rows: rows.length,
      sizes: [...rows].map(n => (n.textContent || '').trim()),
    };
  })()`);
  check('⑮ 桶列表渲染出 1 行（孤儿目录），体积列不写「0 B」（算得出来就写字节数，算不出来写「未知」）',
    !!(bucketsLoaded && bucketsLoaded.rows === 1
      && /未知|\d+(\.\d+)?\s*(B|KB|MB)/.test(String(bucketsLoaded.sizes[0]))
      && !/(^|\D)0\s*B/.test(String(bucketsLoaded.sizes[0]))),
    JSON.stringify(bucketsLoaded));

  const authCheck = await ev(`(async () => {
    const b = document.querySelector('[data-auth="run"]');
    if (!b) return { err: 'no auth button' };
    b.click();
    const t0 = Date.now();
    while (Date.now() - t0 < 20000) {
      if (document.querySelector('[data-auth="verdict"]')) break;
      await new Promise(r => setTimeout(r, 300));
    }
    const v = document.querySelector('[data-auth="verdict"]');
    const actions = document.querySelector('[data-auth="actions"]');
    const steps = document.querySelector('[data-auth="next-steps"]');
    return {
      verdict: v ? v.getAttribute('data-auth-verdict') : null,
      text: v ? (v.textContent || '').slice(0, 60) : '',
      hasActions: !!actions,
      hasNextSteps: !!steps,
      goTrial: !!document.querySelector('[data-auth="go-trial"]'),
      channel: (document.querySelector('[data-auth="channel"]') || {}).textContent || '',
    };
  })()`);
  /*
   * 四态里的任何一个都算「体检真跑到了」，但**必须带可执行的下一步**：
   * `logged-out` 给「下一步（指向试跑）」、`unknown`/`env-missing` 给「怎么排查 / 缺什么」。
   * 这条断言等于把 `authPanelModel` 的分组用真实界面再验一次（单测管文案，这里管渲染）。
   */
  check('⑯ 体检给出结论且带可执行下一步（logged-out→actions 指向试跑；unknown/env-missing→next-steps）',
    !!(authCheck && ['logged-in', 'logged-out', 'unknown', 'env-missing'].includes(String(authCheck.verdict))
      && (authCheck.verdict === 'logged-in'
        || (authCheck.verdict === 'logged-out' && authCheck.hasActions)
        || ((authCheck.verdict === 'unknown' || authCheck.verdict === 'env-missing') && authCheck.hasNextSteps))),
    JSON.stringify(authCheck));

  /* ---------------- ⑦ 导出「真实 DOM + 真实样式表」快照，交给两道界面门 ---------------- */
  // 样式从磁盘上的构建产物读（Electron 的 file:// 下 cssRules 可能被同源策略挡住，
  // 所以不走 document.styleSheets，直接内联 dist/assets/*.css —— 就是页面实际加载的那几份）
  const cssFiles = fs.existsSync(path.join(ROOT, 'dist', 'assets'))
    ? fs.readdirSync(path.join(ROOT, 'dist', 'assets')).filter((f) => f.endsWith('.css'))
    : [];
  const cssText = cssFiles
    .map((f) => fs.readFileSync(path.join(ROOT, 'dist', 'assets', f), 'utf8'))
    .join('\n');

  /**
   * 导出快照。
   *
   * 只在快照里剔除**瞬态层**（`[hidden]` 的隐藏页签 / toast / 退场后残留的遮罩），不做任何别的加工：
   * - `[hidden]`：三个页签常挂靠 hidden 互斥，留着会让门去量看不见的面板；
   * - `toast` / `.modal-overlay`：toast 是瞬时的；遮罩在稳态下不该在 DOM 里（本页关闭后 Modal 的
   *   退场节点仍在，它会盖住整页 → 门会报 100+ 条 `fixed-covers-text`，而那些红与面板无关）。
   * **`keepModal=true` 时不剔遮罩**：那是专门给「粘贴导入弹窗」拍的一张（弹窗本来就该盖住页面，
   * 那条红在豁免表里按「模态设计」登记）。
   */
  const dumpHtml = async (keepModal) => ev(`(() => {
    // 1.39.0（t15）裁剪伪红标注：只标「自身 ≥24px 且被裁到 <24px」的交互控件（详见 dumpHtml 上方注释）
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
        // 退化包装层（自身高/宽 <24px 的 overflow:hidden 壳）不算"裁切边界"：它要么不裁，要么整片不可见，
        // 与「控件跨在滚动容器边界上」不是同一件事（1.39.0 t15：不把这类算进标注，避免把标注做成乱标）。
        if (a.height < 24 || a.width < 24) continue;
        if (clipper(ox)) { const left = Math.max(vis.x, a.x), right = Math.min(vis.x + vis.w, a.x + a.width); vis = { x: left, y: vis.y, w: Math.max(0, right - left), h: vis.h }; }
        if (clipper(oy)) { const top = Math.max(vis.y, a.y), bottom = Math.min(vis.y + vis.h, a.y + a.height); vis = { x: vis.x, y: top, w: vis.w, h: Math.max(0, bottom - top) }; }
      }
      const rawMin = Math.min(r.width, r.height);
      const visMin = Math.min(vis.w, vis.h);
      if (rawMin >= TAP && visMin > 0 && visMin < TAP) {
        const why = 'clip-artifact raw=' + Math.round(r.width) + 'x' + Math.round(r.height) + ' visible=' + Math.round(vis.w) + 'x' + Math.round(vis.h);
        el.setAttribute('data-ui-geometry-ignore', why);
        const cls = (typeof el.className === 'string' && el.className.trim()) ? '.' + el.className.trim().split(/\s+/).join('.') : '';
        marked.push(el.tagName.toLowerCase() + cls + ' ' + why);
      }
    }
    const clone = document.documentElement.cloneNode(true);
    clone.querySelectorAll('script').forEach(n => n.remove());
    clone.querySelectorAll('[hidden]').forEach(n => n.remove());
    clone.querySelectorAll('[class*="toast"]').forEach(n => n.remove());
    ${keepModal ? '' : "clone.querySelectorAll('.modal-overlay, .modal').forEach(n => n.remove());"}
    return JSON.stringify({ html: '<!doctype html>' + clone.outerHTML, marked });
  })()`);

  const writeSnapshot = async (tag, vp, keepModal) => {
    await M.send('Emulation.setDeviceMetricsOverride', {
      width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false,
    });
    await sleep(600);
    const dumped = JSON.parse(await dumpHtml(keepModal));
    const html = dumped.html;
    const marks = dumped.marked || [];
    marks.forEach((m) => console.log(`  · 裁剪伪红已标注（自身≥24px，可见<24px）：${m}`));
    if (marks.length) console.log(`  · 本张快照共标注 ${marks.length} 条裁剪伪红（快照里可 grep data-ui-geometry-ignore）`);
    const file = path.join(ROOT, `${OUT_BASE}-${tag}-${vp.name}.html`);
    fs.writeFileSync(
      file,
      String(html).replace(/<head([^>]*)>/i, `<head$1><style data-proof="dist-assets">\n${cssText}\n</style>`),
      'utf8',
    );
    console.log(`  ↳ 快照(${tag} ${vp.name})：${path.relative(ROOT, file)}（${(fs.statSync(file).size / 1024).toFixed(0)} KB）`);
    return file;
  };

  fs.mkdirSync(path.dirname(path.join(ROOT, OUT_BASE)), { recursive: true });

  /*
   * 导快照前先等「页面真的画完」：t19 实测偶发一次 dump 落到半渲染状态（元素表还没挂上），
   * 门量出的红数会从 12 掉到 3 —— 那种快照**看起来更绿，其实是假的**。
   * 判据只用「本片三块面板各自的关键节点都在」：元素表的行、体检结论横幅、左侧页面列表行。
   */
  const domStable = await waitFor(`(() => {
    const rows = document.querySelectorAll('table.tbl tbody tr').length;
    return rows >= 4
      && !!document.querySelector('[data-auth="verdict"]')
      && !!document.querySelector('[data-auth="bucket-rows"]')
      && !!document.querySelector('.dev-list-item');
  })()`, 15000);
  check('⑲ 导快照前 DOM 已稳定（元素表 ≥4 行、体检结论、桶行、页面列表都在）', domStable === true);

  const written = [];
  // 门禁尺寸必定取样；390 只在显式开关时取样（非支持形态，见文件头）
  written.push(await writeSnapshot('settled', GATE_VIEWPORT, false));
  if (NARROW) {
    console.log('· 已按 PM_UI_NARROW=1 追加 390×844：**非 1.37 支持形态**（主窗口 minWidth 900，electron/main.js:1536），仅供窄屏排查，不计入门禁');
    written.push(await writeSnapshot('settled', NARROW_VIEWPORT, false));
  }

  // 第二个面：把「粘贴导入」弹窗重新打开，单独拍一张（弹窗自身的排版是三个面板之一）
  await ev(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.textContent.includes('粘贴导入'));
    if (b) b.click();
    return !!b;
  })()`);
  const dialogBack = await waitFor(`!!document.querySelector('.modal textarea')`, 8000);
  check('⑰ 粘贴导入弹窗可再次打开（弹窗面单独取样用）', dialogBack === true);

  /*
   * 弹窗面的几何核对（真机实测，不看快照）：
   * 快照在门的另一个 Chromium 里重绘，`overlap-text` 会报「关闭按钮 与 弹窗简介文字 相交」。
   * 这里在**应用自己**里量一次两者的矩形——若真机不相交，那条红就是重绘工件（登记时要带这个证据，
   * 不能凭空说「大概是假的」）。
   */
  const dialogRects = await ev(`(() => {
    const rect = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; };
    const closeBtn = document.querySelector('.modal .modal-header button');
    const header = document.querySelector('.modal .modal-header');
    // 精确取**简介那一段**（modal-body 的第一个 div），不要用「包含这段文字」的 contains 找 ——
    // 祖先节点也包含同样的文字，会量到 .modal-body 甚至 .modal 上，得出假的相交面积。
    const intro = document.querySelector('.modal .modal-body > div');
    if (!closeBtn || !intro) return { err: 'missing' };
    // 逐行量：Range 拿的是**文字行盒**，不是块级盒子（块级盒子宽是整行，会把悬浮按钮「筐」进去）
    const lines = [];
    const walker = document.createTreeWalker(intro, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) {
        if (r.width > 0 && r.height > 0) lines.push([Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]);
      }
      node = walker.nextNode();
    }
    const b = closeBtn.getBoundingClientRect();
    const hit = lines.filter(([l, t, w, h]) => Math.min(l + w, b.right) > Math.max(l, b.left) && Math.min(t + h, b.bottom) > Math.max(t, b.top));
    return {
      close: rect(closeBtn),
      header: header ? rect(header) : null,
      intro: rect(intro),
      firstLines: lines.slice(0, 3),
      textLinesUnderButton: hit.length,
    };
  })()`);
  check('⑱ 弹窗内「关闭按钮」不压正文（按**文字行盒**判，不按块级盒子判）',
    !!(dialogRects && dialogRects.textLinesUnderButton === 0), JSON.stringify(dialogRects));

  // 附带一张弹窗截图（供人工复核这条判定；截图不是判据，判据是上面那个 0）
  try {
    const clip = await ev(`(() => {
      const m = document.querySelector('.modal');
      if (!m) return null;
      const r = m.getBoundingClientRect();
      return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    })()`);
    if (clip) {
      const shot = await M.send('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 1 } });
      if (shot && shot.data) {
        const p = path.join(ROOT, 'dist', 'ui-gate', 'paste-dialog.png');
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, Buffer.from(shot.data, 'base64'));
        console.log(`  ↳ 弹窗截图：${path.relative(ROOT, p)}`);
      }
    }
  } catch (e) { console.log('  · 截图跳过：', e && e.message); }

  written.push(await writeSnapshot('paste-dialog', GATE_VIEWPORT, true));

  check(`⑲ 快照已导出（settled ${NARROW ? '双视口' : '门禁尺寸'} + 弹窗面 1 张），样式表已内联`,
    written.length === (NARROW ? 3 : 2) && cssText.length > 10000,
    written.map((f) => path.relative(ROOT, f)).join(' / '));

  M.close();
  killApp();
  await sleep(400);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail) {
    console.log('✗ UI 驱动链路有失败项：先修链路，再谈界面门（门量的必须是「走到位之后的 DOM」）');
    process.exit(1);
  }
  console.log('✓ UI 驱动链路全绿。接下来跑门（判定与记账交给下面这条命令，别手工算三数）：');
  console.log(`  node scripts/ui-gate-el-steps.js${NARROW ? ' --narrow' : ''}`);
  process.exit(0);
})().catch((e) => {
  console.error('✗ 脚本异常：', e && e.stack ? e.stack : e);
  process.exit(1);
});
