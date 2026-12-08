'use strict';

/**
 * probe-app.js —— 元素库真机取证脚本的**公共动作层**（1.41.2 评审 Q1 / 契约 D4-1…D4-8）
 *
 * 抽取动机（契约 D4-1 的 A/B 对比，结论取 A）：SEC-02 的「数据目录隔离」上次只修进 2 份脚本，
 * 另 3 份仍是旧写法 —— 五份各自一份的实现已经**实际漂移过一次**。这里维护一份：
 *   - launch()                启动 Electron（`--remote-debugging-port=0` + 隔离数据目录）→ 拿 target
 *   - waitForDevToolsPort()   端口给 0 时，从 `<user-data-dir>/DevToolsActivePort` 读回真实端口
 *   - assertChromiumEndpoint() `/json/version` 200 + `Browser` 非空 = 「这确实是调试端点」的判据
 *   - waitForPageTarget()     `/json/list` 里取 type=page 且非 devtools:// 的目标
 *   - attach()                连 CDP，`send()` **有 reject 与显式超时**（D4-2）
 *   - assertOwnership()       attach 后第一条断言：这个页面**是我的**（dataInfo().dataDir 相等）
 *   - killApp()               `taskkill /PID <pid> /T /F` + 等 exit + `tasklist` 复查（D4-3）
 *   - cleanup()               固定顺序收尾 + 删临时目录（3 次重试，失败返回 ok:false，D4-4）
 *   - unlock() / openElementLib() / seedPomPages()  五份脚本重复的 UI 动作
 *
 * ⚠️ 边界（契约 D4-1）：本文件**只导出动作，不导出业务断言** —— 每个脚本的 `check()` 与
 * 「通过/失败条数」仍留在各自文件里，避免"共享断言"把五份脚本之间的真实差异掩盖掉。
 *
 * ⚠️ 口令与路径（契约 D4-8 / SEC-06 / SEC-07）：
 *   - 测试口令只在这里生成/读取一次（五份脚本都从这里取，可用 `PM_PROBE_PW` 固定；缺省随机），
 *     且 stdout 只打**脱敏提示**，不打明文；
 *   - stdout **不打印盘符绝对路径**：临时目录与工作目录一律只打 `basename`（`shortPath`）。
 *
 * @module scripts/lib/probe-app
 */

const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

/** 仓库根目录 */
const ROOT = path.resolve(__dirname, '..', '..');
/** 开发目录启动用的 Electron 运行时 */
const EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
/** 渲染层构建产物（PM_USE_DIST=1 时主窗口加载它） */
const DIST_INDEX = path.join(ROOT, 'dist', 'index.html');

/**
 * 临时 profile 的测试口令（契约 D4-8 / SEC-07，验收 8）。
 *
 * 取值顺序：`PM_PROBE_PW` → 缺省时**本次运行随机生成**一个满足强度规则的口令（≥8 位、含大小写数字符号）。
 * 为什么随机安全：每个脚本都用全新的临时根（`--user-data-dir` 与 `PM_DATA_DIR` 都在里面），
 * 口令只在**同一次运行内**用一次（首次「设置主密码并开始使用」），跑完随临时目录一起删掉；
 * 随机值还顺带满足「仓库里不留任何真实口令字面量」的仓库卫生要求。
 * 需要复现某次失败时用 `PM_PROBE_PW` 固定它。
 *
 * 打印**只打脱敏提示**（前 3 位 + 掩码），不打明文（SEC-07：这份 stdout 会进交付文档）。
 */
const PW_INFO = (() => {
  const fromEnv = String(process.env.PM_PROBE_PW || '').trim();
  if (fromEnv) return { pw: fromEnv, note: '口令：来自 PM_PROBE_PW（已脱敏，不打印明文）' };
  // 仓库里不留口令字面量：每次运行随机（大小写 + 数字 + 符号，满足登录页强度规则）
  const gen = `Pm#${crypto.randomBytes(6).toString('hex')}A1`;
  const masked = `${gen.slice(0, 3)}${'*'.repeat(Math.max(4, gen.length - 3))}`;
  return { pw: gen, note: `口令：PM_PROBE_PW 未设 → 本次运行随机生成（${masked}，仅用于临时 profile，跑完即删）` };
})();

/** 本次运行使用的测试口令（不要打印明文） */
const PW = PW_INFO.pw;

/**
 * 单次 CDP 调用（`send`）的显式超时（契约 D4-2，**不允许改小**）。
 *
 * 90s 的算术理由：本批脚本里最慢的一次 `Runtime.evaluate` 是 `elAuthCheck` ——
 * 脚本传 `timeoutMs: 60000`，主进程 `computeAuthBudget` 把它压成 60000（硬墙），
 * 因此 90s = 60s × 1.5，给进程冷启动与 CDP 往返留余量，同时短于"用户以为卡死"的 2 分钟。
 * 不能改小到 15s：一条合法的慢试跑（`computeBudget` 总墙 50000ms）会被误判成挂死。
 *
 * `PM_PROBE_SEND_TIMEOUT_MS` 只用于**自检与取证**（例如故意设 500ms 验证超时路径真的会 reject），
 * 正常运行不要设它。
 */
const SEND_TIMEOUT_MS = (() => {
  const raw = Number(String(process.env.PM_PROBE_SEND_TIMEOUT_MS || '').trim());
  return Number.isFinite(raw) && raw > 0 ? raw : 90000;
})();

/** ws 建连超时（不是 CDP 调用超时） */
const WS_OPEN_TIMEOUT_MS = 15000;
/** 等 DevToolsActivePort / /json/list 的总预算（与既有 90×400ms 一致） */
const PORT_BUDGET_MS = 36000;
/** 杀进程后等 exit 的上限（契约 D4-3） */
const KILL_WAIT_MS = 5000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 路径脱敏：只回目录名（不含盘符 / 上级目录）。
 * stdout 是要进交付文档的引用格式，不允许出现 `E:\...` 这种本机绝对路径（SEC-07）。
 * @param {string} p 任意路径
 * @returns {string} 目录名或占位
 */
function shortPath(p) {
  const s = String(p || '');
  if (!s) return '(空)';
  const base = path.basename(s.replace(/[\\/]+$/, ''));
  return base ? `<${base}>` : '(根)';
}

/**
 * 把一段文本里的盘符绝对路径抹成 `<path>`（用于 `href` 这类会被原样打印的诊断字段）。
 * `file:///E:/repo/dist/index.html` → `file:///<path>`；`C:\data\x` → `<path>`。
 * @param {string} s 任意文本
 * @returns {string} 脱敏后的文本
 */
function maskAbsPaths(s) {
  return String(s == null ? '' : s)
    // ① 先整段吃掉 file:///… 形式（否则下面的盘符规则会把 `file://` 里的 `e:/` 也咬掉一半）
    .replace(/file:\/\/\/[^\s"'()]*/gi, 'file:///<path>')
    // ② 再处理裸盘符路径：要求前面是行首/空白/括号/引号/=，避免误伤 `file://` 里的字母
    .replace(/(^|[\s("'=])([A-Za-z]):[\\/][^\s"'()]*/g, '$1<path>');
}

/* ================================================================
   临时目录与残留自检（契约 D4-4）
   ================================================================ */

/**
 * 建一个临时根目录。`PM_DATA_DIR`（数据目录）与 `--user-data-dir`（Chromium profile）
 * **都挂在这个根下**，清理时 `rmSync` 一次全清（契约 D4-7）。
 * @param {string} prefix 前缀（pm-141-testid- / pm-probe- / …）
 * @returns {string} 绝对路径
 */
function mkTempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * 统计 `os.tmpdir()` 下本批脚本留下的临时目录数（脚本自检打印用，契约 D4-4 判据）。
 * @param {string[]} prefixes 例如 ['pm-141-testid-', 'pm-pom-']
 * @returns {Array<{prefix: string, count: number}>}
 */
function residueOf(prefixes) {
  const list = Array.isArray(prefixes) ? prefixes : [];
  let entries = [];
  try { entries = fs.readdirSync(os.tmpdir(), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); }
  catch { entries = []; }
  return list.map((p) => ({ prefix: p, count: entries.filter((n) => n.startsWith(p)).length }));
}

/* ================================================================
   启动 + 端口 + 目标（契约 D4-5）
   ================================================================ */

/**
 * 等 `<user-data-dir>/DevToolsActivePort` 出现并读出真实端口。
 *
 * 为什么必须有这一跳：端口给 `0` 时**没有任何固定端点可以先问 `/json/version`** ——
 * 端口只由 Chromium 写进这个文件。少了它，实现者只能退回固定端口（正是 SEC-08 的病根）。
 * @param {string} profileDir `--user-data-dir` 指向的目录
 * @param {{budgetMs?: number}} [opts]
 * @returns {Promise<number>} 真实调试端口
 */
async function waitForDevToolsPort(profileDir, opts = {}) {
  const budget = opts.budgetMs || PORT_BUDGET_MS;
  const file = path.join(profileDir, 'DevToolsActivePort');
  const t0 = Date.now();
  while (Date.now() - t0 < budget) {
    if (fs.existsSync(file)) {
      let first = '';
      try { first = String(fs.readFileSync(file, 'utf8')).split(/\r?\n/)[0].trim(); } catch { first = ''; }
      const port = Number(first);
      if (Number.isFinite(port) && port > 0) return port;
    }
    await sleep(400);
  }
  throw new Error(`等不到 DevToolsActivePort（${shortPath(profileDir)}，${budget}ms）：应用可能没起来，`
    + '或 --user-data-dir / --remote-debugging-port=0 没传到位');
}

/**
 * `/json/version` 必须 200 且 `Browser` 非空 —— 作为「这确实是 Chromium 调试端点」的判据。
 * @param {number} port 端口
 * @returns {Promise<{status: number, browser: string}>}
 */
async function assertChromiumEndpoint(port) {
  const url = `http://127.0.0.1:${port}/json/version`;
  let r = null;
  let body = null;
  try {
    r = await fetch(url);
    body = await r.json();
  } catch (e) {
    throw new Error(`/json/version 不可用（port=${port}）：${(e && e.message) || e}`);
  }
  const browser = String((body && body.Browser) || '');
  if (!r || r.status !== 200 || !browser) {
    throw new Error(`/json/version 不像 Chromium 调试端点（port=${port} status=${r && r.status} Browser=${browser || '(空)'}）`);
  }
  return { status: r.status, browser };
}

/**
 * 取第一个真实页面目标（排除 devtools://）。
 * @param {number} port 端口
 * @param {{budgetMs?: number}} [opts]
 * @returns {Promise<{id: string, type: string, url: string, webSocketDebuggerUrl: string}>}
 */
async function waitForPageTarget(port, opts = {}) {
  const budget = opts.budgetMs || PORT_BUDGET_MS;
  const t0 = Date.now();
  while (Date.now() - t0 < budget) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const hit = list.find((t) => t.type === 'page' && !String(t.url || '').startsWith('devtools://'));
      if (hit) return hit;
    } catch { /* 还没起来 */ }
    await sleep(400);
  }
  throw new Error(`等不到应用窗口（port=${port}，${budget}ms）：进程没起来或端口上不是本应用`);
}

/**
 * 启动被测应用并拿到可 attach 的目标。
 *
 * 目录布局（契约 D4-7）：`ud` 是唯一临时根
 *   - `PM_DATA_DIR = ud`               → `dataInfo().dataDir === ud`，`vault.enc` 落在 `ud` 下
 *   - `--user-data-dir = ud/chromium`  → `app.getPath('userData') !== DATA_DIR` ⇒ `isCustom === true`
 * 两个开关指向**同一个临时根**，清理一次全清；且 `isCustom` 才能作为「PM_DATA_DIR 没被丢掉」的反证
 * （若把两者写成同一路径，`isCustom` 恒为 false，那条反证就失效了）。
 *
 * @param {{prefix?: string, exe?: string, env?: Record<string,string>}} [opts]
 * @returns {Promise<{child: import('child_process').ChildProcess, ud: string, dataDir: string,
 *          profileDir: string, port: number, target: object, wsUrl: string, browser: string}>}
 */
async function launch(opts = {}) {
  const exe = opts.exe || EXE;
  if (!fs.existsSync(exe)) throw new Error('找不到 Electron 运行时 node_modules/electron/dist/electron.exe（先跑 npm ci）');
  if (!fs.existsSync(DIST_INDEX)) throw new Error('没有 dist，先 npm run build:renderer');

  const ud = mkTempRoot(opts.prefix || 'pm-probe-');
  const profileDir = path.join(ud, 'chromium');
  const env = { ...process.env, ...(opts.env || {}), PM_DATA_DIR: ud };
  delete env.ELECTRON_RUN_AS_NODE;
  if (env.PM_USE_DIST === undefined) env.PM_USE_DIST = '1';

  const args = ['.', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`];
  const child = spawn(exe, args, { env, cwd: ROOT, windowsHide: true });
  // 不排空管道会把子进程的 stdout 缓冲塞满（Windows 上 spawn 默认 pipe）
  child.stdout.on('data', () => { /* 丢弃 */ });
  child.stderr.on('data', () => { /* GPU/线程噪声 */ });

  const handle = { child, exe, args, ud, dataDir: ud, profileDir, port: 0, target: null, wsUrl: '', browser: '' };
  try {
    handle.port = await waitForDevToolsPort(profileDir);
    const ver = await assertChromiumEndpoint(handle.port);
    handle.browser = ver.browser;
    handle.target = await waitForPageTarget(handle.port);
    handle.wsUrl = handle.target.webSocketDebuggerUrl;
  } catch (e) {
    await killApp(child);
    try { fs.rmSync(ud, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* 尽力 */ }
    throw e;
  }
  console.log(`调试端口：${handle.port}（来自 DevToolsActivePort）· ${handle.browser}`);
  console.log(`临时根：${shortPath(ud)}（PM_DATA_DIR=<根> · --user-data-dir=<根>/chromium）`);
  console.log(PW_INFO.note);
  return handle;
}

/* ================================================================
   CDP：send 有 reject 与显式超时（契约 D4-2）
   ================================================================ */

/** 每个 socket 的序号与在途请求表 */
const SOCKETS = new WeakMap();

/**
 * 取（并初始化）某个 socket 的状态；首次调用时挂 message/close/error 三个处理器。
 * @param {WebSocket} ws socket
 * @returns {{seq: number, pending: Map<number, {resolve: Function, reject: Function, timer: any}>, closed: Error|null}}
 */
function socketState(ws) {
  const exists = SOCKETS.get(ws);
  if (exists) return exists;
  const st = { seq: 0, pending: new Map(), closed: null };
  SOCKETS.set(ws, st);

  /** pending 全量 reject（ws 断开时既有请求不能永远挂着 —— K-14 的原症状） */
  const failAll = (why) => {
    if (st.closed) return;
    st.closed = new Error(`ws closed（${why}）`);
    for (const [, p] of st.pending) { clearTimeout(p.timer); p.reject(st.closed); }
    st.pending.clear();
  };

  ws.addEventListener('message', (e) => {
    let msg = null;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg && msg.id && st.pending.has(msg.id)) {
      const p = st.pending.get(msg.id);
      st.pending.delete(msg.id);
      clearTimeout(p.timer);
      // CDP 的 error 也 resolve 成 {error} 交给调用方判（与既有行为一致）；连接层故障才 reject
      p.resolve(msg.result === undefined ? { error: msg.error || null } : msg.result);
    }
  });
  ws.addEventListener('close', () => failAll('CDP 连接已断开'));
  ws.addEventListener('error', () => failAll('CDP 连接错误'));
  return st;
}

/**
 * 发一条 CDP 命令。
 *
 * 三种结局：正常 `resolve(result)`；`SEND_TIMEOUT_MS` 内没回 → `reject(CDP timeout …)`；
 * ws 关闭/出错 → 在途请求**立即** `reject(ws closed …)`（不然半开 TCP 会让脚本永久挂死）。
 *
 * @param {WebSocket} ws socket
 * @param {string} method CDP 方法名
 * @param {object} [params] 参数
 * @returns {Promise<any>} CDP result
 */
function send(ws, method, params = {}) {
  const st = socketState(ws);
  if (st.closed) return Promise.reject(st.closed);
  return new Promise((resolve, reject) => {
    const id = (st.seq += 1);
    const timer = setTimeout(() => {
      st.pending.delete(id);
      reject(new Error(`CDP timeout ${SEND_TIMEOUT_MS}ms: ${method}`));
    }, SEND_TIMEOUT_MS);
    st.pending.set(id, { resolve, reject, timer });
    try {
      ws.send(JSON.stringify({ id, method, params }));
    } catch (e) {
      clearTimeout(timer);
      st.pending.delete(id);
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

/** 等 ws open（带超时，避免连不上时永久挂） */
function waitOpen(ws, timeoutMs = WS_OPEN_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (ws.readyState === 1) { resolve(); return; }
    const timer = setTimeout(() => reject(new Error(`ws open timeout ${timeoutMs}ms`)), timeoutMs);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('ws closed（建连失败）')); }, { once: true });
  });
}

/**
 * 连上页面的 CDP 会话。
 * @param {string} wsUrl `webSocketDebuggerUrl`
 * @param {{page?: boolean, viewport?: {w?: number, h?: number}}} [opts] page: 额外 enable Page 域（截图/布局用）
 * @returns {Promise<{ws: WebSocket, send: Function, ev: Function, waitFor: Function, shot: Function, close: Function}>}
 */
async function attach(wsUrl, opts = {}) {
  const ws = new WebSocket(wsUrl);
  await waitOpen(ws);
  const st = socketState(ws);
  const call = (method, params) => send(ws, method, params);
  await call('Runtime.enable');
  if (opts.page) await call('Page.enable');

  /** 求值（带诊断打印：EX / NORESULT / NOVALUE 是排障时唯一的线索） */
  const ev = async (expr, extra = {}) => {
    const r = await call('Runtime.evaluate', {
      expression: expr, awaitPromise: true, returnByValue: true, ...extra,
    });
    if (r && r.exceptionDetails) {
      console.log('EX', String((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || JSON.stringify(r.exceptionDetails)).slice(0, 500));
    }
    return r && r.result ? r.result.value : undefined;
  };
  const waitFor = async (expr, ms = 12000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await ev(expr)) return true;
      await sleep(200);
    }
    return false;
  };
  /** 截图（默认视口；fullPage=true 时按整页高度截） */
  const shot = async (file, fullPage = false, vp = {}) => {
    let params = { format: 'png' };
    if (fullPage) {
      const maxW = vp.w || 1400;
      const maxH = vp.h || 6000;
      const m = await call('Page.getLayoutMetrics');
      const cs = m && m.cssContentSize ? m.cssContentSize : null;
      if (cs && cs.height > 0) {
        params = {
          format: 'png',
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: Math.min(cs.width, maxW), height: Math.min(cs.height, maxH), scale: 1 },
        };
      }
    }
    const r = await call('Page.captureScreenshot', params);
    if (r && r.data) fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  };
  return { ws, send: call, ev, waitFor, shot, close: () => { try { ws.close(); } catch { /* ignore */ } }, state: st };
}

/* ================================================================
   归属断言（契约 D4-6 / D4-7）
   ================================================================ */

/**
 * attach 之后的**第一条**断言：这个页面是我的那一份。
 *
 * 硬证据是 `dataInfo().data.dataDir` 与本轮临时根**相等** —— 只看 `location.href` 证明不了归属
 * （本应用任何一份实例都满足）。不等 / `hasApi` 假 / `isCustom` 假 → 抛错（带实测值），
 * 调用方 catch 后以非 0 退出，**不进入任何功能断言**（否则会像 K-14 那样把"attach 到别人的目标"
 * 报成"① 解锁失败"）。
 *
 * ⚠️ 接口名按仓库实际写：`data:info`（`electron/ipc-data.js`）/ `window.electronAPI.dataInfo()`；
 * 仓库里**没有** `data:dir` 这个 IPC。
 *
 * @param {object} client attach() 的返回值
 * @param {string} expectedDataDir 本轮期望的数据目录（= launch() 的 ud）
 * @returns {Promise<{ok: true, dataDir: string, isCustom: boolean, hasApi: boolean, href: string, summary: string}>}
 * @throws {Error} 归属不成立时
 */
async function assertOwnership(client, expectedDataDir) {
  const facts = await client.ev(`(async () => {
    let info = null;
    let err = '';
    try { info = await window.electronAPI.dataInfo(); } catch (e) { err = String((e && e.message) || e); }
    return {
      href: String(location.href),
      hasApi: !!window.electronAPI,
      dataDir: info && info.data ? String(info.data.dataDir || '') : '',
      isCustom: !!(info && info.data && info.data.isCustom),
      infoErr: err,
    };
  })()`);
  const got = facts || {};
  const want = path.resolve(String(expectedDataDir || ''));
  const actual = String(got.dataDir || '');
  const same = !!actual && path.resolve(actual) === want;
  if (!same || got.hasApi !== true || got.isCustom !== true) {
    throw new Error(
      `页面归属断言失败：期望 dataDir=${shortPath(expectedDataDir)} 实测 ${actual ? shortPath(actual) : '(空)'}`
      + ` / hasApi=${got.hasApi} / isCustom=${got.isCustom}${got.infoErr ? ` / dataInfo 错：${got.infoErr}` : ''}`
      + `（href=${maskAbsPaths(got.href).slice(0, 60)}）`,
    );
  }
  return {
    ok: true,
    dataDir: actual,
    isCustom: got.isCustom,
    hasApi: got.hasApi,
    href: got.href,
    summary: `dataDir=${shortPath(actual)} isCustom=true hasApi=true`,
  };
}

/** 数据目录隔离的第二道证据（文件系统事实，保留既有口径）：vault 落在临时根下 */
function vaultInTempRoot(ud) {
  try { return fs.existsSync(path.join(String(ud || ''), 'vault.enc')); } catch { return false; }
}

/* ================================================================
   收尾：杀进程树（D4-3）+ 清临时目录（D4-4）
   ================================================================ */

/**
 * `tasklist /FI "PID eq <pid>" /NH` 的原始输出行（进程还在就返回那一行，已消失返回空串）。
 * @param {number} pid 进程号
 * @returns {string} 命中行（trim）或空
 */
function tasklistLine(pid) {
  const id = Number(pid);
  if (!Number.isFinite(id) || id <= 0) return '';
  try {
    const r = spawnSync('tasklist', ['/FI', `PID eq ${id}`, '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const out = String((r && r.stdout) || '').trim();
    if (!out) return '';
    if (/没有运行的任务|No tasks are running/i.test(out)) return '';
    const line = out.split(/\r?\n/).find((l) => l.split(/\s+/).includes(String(id)));
    return line ? line.trim() : '';
  } catch (e) {
    return `tasklist 调用失败：${(e && e.message) || e}`;
  }
}

/**
 * 杀进程树：`taskkill /PID <pid> /T /F` → 等 `exit`（≤5s）→ `tasklist` 复查。
 *
 * 为什么不能只用 `child.kill()`：Windows 上它只终止主进程，渲染/GPU 子进程存活会占住 profile
 * 目录与端口（AGENTS.md 两处都明写要 `/T`）。
 *
 * @param {import('child_process').ChildProcess|null} child 子进程
 * @param {{waitMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, pid: number, line?: string}>} ok=false 表示 tasklist 里还能看到它
 */
async function killApp(child, opts = {}) {
  const waitMs = opts.waitMs || KILL_WAIT_MS;
  if (!child || !child.pid) return { ok: true, pid: 0 };
  const pid = child.pid;
  if (child.exitCode !== null || child.signalCode !== null) return { ok: true, pid };

  const exited = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(true); return; }
    const timer = setTimeout(() => resolve(false), waitMs);
    child.once('exit', () => { clearTimeout(timer); resolve(true); });
  });

  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 20000 }); }
    catch { /* 进程可能已退出 */ }
  } else {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }

  const gone = await exited;
  if (!gone) { try { child.kill(); } catch { /* ignore */ } }

  const line = tasklistLine(pid);
  if (line) {
    console.log(`✗ 进程未消失（taskkill /PID ${pid} /T /F 之后）：${line}`);
    return { ok: false, pid, line };
  }
  return { ok: true, pid };
}

/**
 * 固定顺序收尾：`ws.close()` → `killApp()` → `server.close()` → `rmSync(ud)`。
 *
 * `rmSync` 用 `maxRetries: 3 + retryDelay: 200` 吸收 Windows 上偶发的 EBUSY（profile 锁释放慢半拍）；
 * **3 次之后仍在 → 返回 ok:false**（调用方计 fail 并非 0 退出，契约 D4-4）。
 *
 * @param {{client?: object, child?: object, server?: object, ud?: string}} opts 收尾对象
 * @returns {Promise<{ok: boolean, error?: string, notes: string[]}>}
 */
async function cleanup(opts = {}) {
  const notes = [];
  let ok = true;
  if (opts.client && typeof opts.client.close === 'function') {
    try { opts.client.close(); } catch { /* ignore */ }
  }
  const kill = await killApp(opts.child);
  if (!kill.ok) { ok = false; notes.push(`进程未消失 pid=${kill.pid}`); }
  if (opts.server && typeof opts.server.close === 'function') {
    try { opts.server.close(); } catch { /* ignore */ }
  }
  if (opts.ud) {
    try {
      fs.rmSync(opts.ud, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      if (fs.existsSync(opts.ud)) throw new Error('rmSync 返回后目录仍存在');
    } catch (e) {
      ok = false;
      const msg = `⚠ 临时目录未清理：${shortPath(opts.ud)}（${(e && e.code) ? `${e.code}: ` : ''}${(e && e.message) || e}）`;
      console.log(msg);
      notes.push(`临时目录未清理（${(e && e.message) || e}）`);
    }
  }
  return { ok, error: ok ? undefined : notes.join('；'), notes };
}

/* ================================================================
   UI 动作（五份脚本重复的部分）
   ================================================================ */

/** 原生 setter 写值（React 受控输入框必须走 value descriptor，否则 onChange 不触发） */
const SET_NATIVE_VALUE = `(el, v) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el.constructor.prototype;
  const d = Object.getOwnPropertyDescriptor(proto, 'value');
  d.set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}`;

/**
 * 过登录闸门：首次「设置主密码并开始使用」或已有库解锁，然后关掉首启引导弹窗。
 * @param {object} client attach() 的返回值
 * @param {{password?: string, hint?: string, timeout?: number, dismissOnboarding?: boolean}} [opts]
 * @returns {Promise<{isSetup: boolean, unlocked: boolean}>}
 */
async function unlock(client, opts = {}) {
  const pw = opts.password || PW;
  const hint = opts.hint === undefined ? 'probe' : opts.hint;
  const timeout = opts.timeout || 15000;

  const isSetup = await client.waitFor(
    `[...document.querySelectorAll('button')].some(b => /设置主密码并开始使用/.test(b.textContent))`, timeout,
  );
  if (isSetup) {
    await client.ev(`(() => {
      const set = ${SET_NATIVE_VALUE};
      document.querySelectorAll('input[type=password]').forEach((i) => set(i, ${JSON.stringify(pw)}));
      const h = document.querySelector('input[placeholder*="提示"]');
      if (h) set(h, ${JSON.stringify(hint)});
      const b = [...document.querySelectorAll('button')].find((x) => /设置主密码并开始使用/.test(x.textContent));
      if (b) b.click();
      return true;
    })()`);
    await sleep(3000);
  }
  const unlocked = await client.waitFor(`!!document.querySelector('.nav-item')`, timeout);
  if (opts.dismissOnboarding !== false) {
    const hasPrompt = await client.waitFor(
      `(() => [...document.querySelectorAll('.modal button')].some(b => (b.textContent||'').trim() === '稍后再说'))()`, 6000,
    );
    if (hasPrompt) {
      await client.ev(`(() => { const b=[...document.querySelectorAll('.modal button')].find(x=>(x.textContent||'').trim()==='稍后再说'); if(b) b.click(); return true; })()`);
      await sleep(400);
    }
  }
  return { isSetup, unlocked };
}

/**
 * 进「代码工具 → 元素库」页签，等元素表渲染完。
 * @param {object} client attach() 的返回值
 * @param {{timeout?: number}} [opts]
 * @returns {Promise<boolean>} 元素表出现返回 true
 */
async function openElementLib(client, opts = {}) {
  await client.ev(`(() => { const n=[...document.querySelectorAll('.nav-item')].find(x=>x.textContent.includes('代码工具')); if(n) n.click(); return !!n; })()`);
  await sleep(1200);
  await client.ev(`(() => { const t=[...document.querySelectorAll('button[role=tab]')].find(x=>x.textContent.includes('元素库')); if(t) t.click(); return !!t; })()`);
  const ready = await client.waitFor(`!!document.querySelector('[data-el-trial="run"]')`, opts.timeout || 12000);
  await sleep(1200);
  return ready;
}

/**
 * 整表覆盖 `pomPages`（**只能在归属断言通过之后调用**：这是破坏性写入）。
 * @param {object} client attach() 的返回值
 * @param {any[]} pages 页面数组
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
async function seedPomPages(client, pages) {
  const r = await client.ev(`(async () => {
    const res = await window.electronAPI.wsSet('pomPages', ${JSON.stringify(pages)});
    return { ok: !!(res && res.success), error: res && res.error };
  })()`);
  return r || { ok: false, error: 'wsSet 无回执' };
}

module.exports = {
  ROOT,
  EXE,
  DIST_INDEX,
  PW,
  PW_INFO,
  SEND_TIMEOUT_MS,
  WS_OPEN_TIMEOUT_MS,
  PORT_BUDGET_MS,
  KILL_WAIT_MS,
  SET_NATIVE_VALUE,
  sleep,
  shortPath,
  maskAbsPaths,
  mkTempRoot,
  residueOf,
  waitForDevToolsPort,
  assertChromiumEndpoint,
  waitForPageTarget,
  launch,
  send,
  attach,
  assertOwnership,
  vaultInTempRoot,
  tasklistLine,
  killApp,
  cleanup,
  unlock,
  openElementLib,
  seedPomPages,
};
