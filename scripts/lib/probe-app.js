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
 * ════════════════════════════════════════════════════════════════════════
 * A-07（1.41.2 评审）：**为什么本仓库同时存在两套 launch**
 * ════════════════════════════════════════════════════════════════════════
 *
 * 两套各是什么：
 *   - `scripts/lib/app.js`（旧，1.7 ~ 1.24）：给 `scripts/ui-*.js` 用。`launch()` + `waitForWindow()` +
 *     `ensureUnlocked()` + `prepareDataDir()`，走**固定调试端口**（`--remote-debugging-port=<PORT>`），
 *     口令读 `PM_TEST_PASSWORD`，并且要处理「打包版 / 开发目录」两条启动路径（`USE_PACKED`）。
 *   - `scripts/lib/probe-app.js`（本文件，1.41）：给元素库**真机取证**用。`launch()` 走
 *     `--remote-debugging-port=0` + 从 `DevToolsActivePort` 读回真实端口，`attach()` 带显式超时，
 *     并且在 attach 之后**第一条**就做归属断言（`dataInfo().dataDir` 必须等于本轮 `mkdtemp` 的根）。
 *
 * A/B 对比（结论：本轮**不复用** app.js，各自保留）
 *   | 维度 | 复用 app.js（A） | 独立 probe-app.js（B，实际选择） |
 *   |---|---|---|
 *   | 端口 | 固定端口 → 与用户已在跑的实例/别的脚本撞端口，且撞了以后 attach 到**别人的**目标 | 端口 0 + DevToolsActivePort，物理上不会撞 |
 *   | 归属 | 没有「这个页面是不是我的」断言的落点 | `assertOwnership()`：attach 后第一条就是硬证据 |
 *   | 超时 | 等窗口是固定轮询，无单次 CDP 调用超时 | `send()` 每次调用 90s 显式超时 + ws 断开即 reject |
 *   | 数据目录 | `prepareDataDir()` 允许调用方自带目录（可能指向真实库） | `mkTempRoot()` 强制 `mkdtemp`，`cleanup` 只删本次产物 |
 *   | 沙箱 | 恒带 `--no-sandbox`（写死在 args 里） | 默认不带，`PM_PROBE_NO_SANDBOX=1` 才带（SEC-R3-07） |
 *   | 影响面 | 一改就动 20+ 份 ui-*.js 的既有行为与回归基线 | 只影响 5 份元素库取证脚本 |
 *
 * 放弃复用的**具体理由**：app.js 的固定端口 + 无归属断言，正是本批 SEC-08 / K-14（attach 到别人的
 * 目标后把「不是我的库」报成「① 解锁失败」）的病根；把取证脚本改接 app.js 等于把已修的两条缺陷原地
 * 退回去。反过来让 app.js 迁到 probe-app 的形态，会一次性改动 20+ 份 ui-*.js 的启动契约（端口、口令
 * 来源、`USE_PACKED` 分支），超出元素库这一批的边界。
 *
 * 可延后的合并路径（下一批做，不在本批 inScope）：
 *   ① 把 `waitForDevToolsPort` / `assertChromiumEndpoint` / `waitForPageTarget` 提到 `scripts/lib/cdp-boot.js`；
 *   ② 让 `app.js` 的 `launch()` 改调它（端口改 0，端口号回填给既有调用方，保持 `PORT` 变量的语义）；
 *   ③ 20+ 份 ui-*.js 只依赖 `app.launch()` 的返回形状，故 ② 对它们是**透明**的；
 *   ④ 合并完成后再删本文件的启动段，`probe-app.js` 只留归属断言 / 收尾护栏 / 元素库 UI 动作。
 * 在那之前两套并存是**有说明**的并存，不是遗忘的重复。
 *
 * ════════════════════════════════════════════════════════════════════════
 * A-08（1.41.2 评审）：导出面 = 动作，不是业务结论
 * ════════════════════════════════════════════════════════════════════════
 *
 * 导出表分三段，注释即边界：
 *   ① **动作**（脚本直接用）：launch / attach / killApp / cleanup / unlock / openElementLib /
 *      seedPomPages / restorePomPages / waitForDevToolsPort / assertChromiumEndpoint / waitForPageTarget；
 *   ② **护栏与诊断**（给脚本打印与自检用，也供单测直接钉）：maskAbsPaths / shortPath / mkTempRoot /
 *      assertOwnTempRoot / verifyOwnedPid / tasklistName / noSandboxEnabled / residueOf；
 *   ③ **常量与工具**：ROOT / EXE / DIST_INDEX / PW / PW_INFO / 各超时常量 / SET_NATIVE_VALUE / sleep。
 *
 * 已收窄掉的内部实现（本文件用、不再对外）：`tasklistLine` / `processCommandLine`（`killApp` /
 * `verifyOwnedPid` 的内部步骤，脚本不该直接调）、`send`（`attach()` 已经把带超时的调用封装成返回值）。
 *
 * ⚠️ 仍留在导出表里的两条**业务断言**及其理由（登记为下一批）：
 *   - `assertOwnership()`：它做的是「连页面 → 问 dataInfo → 不符即抛」，是动作而非纯判定，五份脚本都要调；
 *   - `vaultInTempRoot()`：纯业务断言，但 `probe-el-layout.js` / `probe-el-pom.js` / `probe-paste-modal.js` /
 *     `verify-141-hit-auth.js` / `verify-141-testid.js` 五处正在用，那五份**不在本轮 inScope**；
 *     直接摘导出会让它们在运行期 `probe.vaultInTempRoot is not a function` 崩掉。
 *     下一批把那五处内联成本地 `check(...)`（它们本来就该在自己的 `check()` 里写这条），然后从导出表删除。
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
 * 把一段文本里的绝对路径抹成占位符（用于 `href` / `dataDir` / `err.message` 这类会被原样打印的诊断字段）。
 *
 * 覆盖四种形态（SEC-R3-02：原来只吃 `file:///`，UNC 与 `file://host` 直穿，裸盘符边界也太窄）：
 *   ① `file:///E:/repo/dist/index.html` → `file:///<path>`（本地文件 URL，三斜杠）
 *   ② `file://host/share/x.html`        → `file://<path>`（`file:` + 主机名 = UNC 化的 file URL）
 *   ③ `\\host\share\dir\x`              → `<path>`（裸 UNC）
 *   ④ `E:\…` / `E:/…`                   → `<path>`（裸盘符）
 *
 * **顺序不能换**：①②必须先于④，否则 `file://` 里的字母会被盘符规则咬掉一半；
 * ③必须先于④，否则 UNC 只被抹掉尾巴（`<path>\share`）。
 *
 * ④ 的左边界按验收枚举的六种 + 原有的 `(`/`"`/`'`/`=`：
 * 行首、空白、`|`、`<`、`[`、`,`（命令拼接与日志里 `|E:\…`、`[C:\…]` 都很常见）。
 *
 * @param {string} s 任意文本
 * @returns {string} 脱敏后的文本
 */
function maskAbsPaths(s) {
  return String(s == null ? '' : s)
    .replace(/file:\/\/\/[^\s"'()<>[\],|]*/gi, 'file:///<path>')
    .replace(/file:\/\/(?!\/)[^\s"'()<>[\],|]*/gi, 'file://<path>')
    .replace(/\\\\[^\s"'()<>[\],|]+/g, '<path>')
    .replace(/(^|[\s|<>"'(=,\[])([A-Za-z]):[\\/][^\s"'()<>[\],|]*/g, '$1<path>');
}

/* ================================================================
   临时目录与残留自检（契约 D4-4）
   ================================================================ */

/**
 * 本次进程 `mkTempRoot()` **真实产出过**的临时根（SEC-R3-08 的删除白名单）。
 *
 * 为什么必须有这份名单：`cleanup()` 是共享 lib，`ud` 与 `PM_DATA_DIR` 在本批设计里是同一个值，
 * 只要后来有人为了「清理真实目录」把环境变量直接接进 `cleanup()`，`rmSync(recursive, force)` 就是一次删库。
 * 名单只记本进程 `mkdtempSync` 的返回值 —— 调用方传什么字符串都伪造不出来。
 * @type {Set<string>}
 */
const OWNED_ROOTS = new Set();

/**
 * 建一个临时根目录。`PM_DATA_DIR`（数据目录）与 `--user-data-dir`（Chromium profile）
 * **都挂在这个根下**，清理时 `rmSync` 一次全清（契约 D4-7）。
 * @param {string} prefix 前缀（pm-141-testid- / pm-probe- / …）
 * @returns {string} 绝对路径
 */
function mkTempRoot(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  OWNED_ROOTS.add(path.resolve(dir));
  return dir;
}

/**
 * 删除前的归属断言（SEC-R3-08）：目标必须是**本进程这次 mkdtemp 出来的**那个临时根。
 *
 * 三道闸全过才允许删：① 父目录 = 系统临时目录；② 目录名命中 `pm-` 前缀白名单；
 * ③ 命中 `OWNED_ROOTS`（`mkdtempSync` 的返回值，调用方伪造不了）。
 * 任一条不过 → 不删，只回 `{ok:false, why}`（`cleanup` 据此报错并计 fail）。
 *
 * @param {string} ud 调用方想删的目录
 * @returns {{ok: boolean, why?: string}}
 */
function assertOwnTempRoot(ud) {
  const target = path.resolve(String(ud || ''));
  if (!String(ud || '').trim()) return { ok: false, why: '路径为空' };
  if (path.resolve(path.dirname(target)) !== path.resolve(os.tmpdir())) {
    return { ok: false, why: '父目录不是系统临时目录' };
  }
  if (!/^pm-/.test(path.basename(target))) return { ok: false, why: '目录名不在 pm- 前缀白名单' };
  if (!OWNED_ROOTS.has(target)) return { ok: false, why: '不在本次 mkdtemp 的返回值名单里' };
  return { ok: true };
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
 * 本次启动是否追加 `--no-sandbox`（SEC-R3-07）。
 *
 * 原实现把它**写死**在 `args` 里，本批全部真机取证都在渲染进程沙箱关闭的配置下取得 —— 结论不覆盖
 * 出厂配置。现在默认**不带**（与用户双击 exe 的沙箱配置一致），只有在
 * `PM_PROBE_NO_SANDBOX=1` 时才追加（AGENTS.md：该开关仅用于诊断/排障）。
 * 本次是否带会打进启动日志，取证记录里能一眼看出来。
 */
function noSandboxEnabled() {
  return String(process.env.PM_PROBE_NO_SANDBOX || '').trim() === '1';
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

  // SEC-R3-07：默认不带 --no-sandbox（取证要覆盖出厂沙箱配置），仅 PM_PROBE_NO_SANDBOX=1 时追加
  const withNoSandbox = noSandboxEnabled();
  const args = ['.', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`];
  if (withNoSandbox) args.splice(1, 0, '--no-sandbox');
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
    await killApp(child, { profileDir });
    try { fs.rmSync(ud, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* 尽力 */ }
    throw e;
  }
  console.log(`调试端口：${handle.port}（来自 DevToolsActivePort）· ${handle.browser}`);
  console.log(`临时根：${shortPath(ud)}（PM_DATA_DIR=<根> · --user-data-dir=<根>/chromium）`);
  // SEC-R3-07：本次是否带 --no-sandbox 必须写进日志（交付文档的「运行配置」一行引用的就是它）
  console.log(withNoSandbox
    ? '运行配置：带 --no-sandbox（PM_PROBE_NO_SANDBOX=1，仅诊断/排障用，不等于出厂配置）'
    : '运行配置：出厂沙箱配置（未带 --no-sandbox；要复现关闭沙箱的排障场景请设 PM_PROBE_NO_SANDBOX=1）');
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
 *
 * R2-08（1.41.2 评审）：**异常路径必须先把 socket 关掉再抛**。
 * 原实现是 `const ws = new WebSocket(...)` 之后直接 `await waitOpen(ws)`，
 * 一旦建连失败 / `Runtime.enable` 超时，异常一路抛给调用方，而那条 socket **没人关**：
 * 对端半开（TCP 建起来了、握手后立刻 destroy）时浏览器侧还留着一条会话，
 * 下一次 attach 可能被这条僵尸连接占住（元素库脚本连跑两遍时偶发「第二次连不上」）。
 *
 * @param {string} wsUrl `webSocketDebuggerUrl`
 * @param {{page?: boolean, viewport?: {w?: number, h?: number}, WebSocketImpl?: Function}} [opts]
 *        page: 额外 enable Page 域（截图/布局用）；`WebSocketImpl` 仅单测注入（默认用全局 WebSocket）
 * @returns {Promise<{ws: WebSocket, send: Function, ev: Function, waitFor: Function, shot: Function, close: Function}>}
 */
async function attach(wsUrl, opts = {}) {
  const WS = typeof opts.WebSocketImpl === 'function' ? opts.WebSocketImpl : WebSocket;
  const ws = new WS(wsUrl);
  let st = null;
  const call = (method, params) => send(ws, method, params);
  try {
    await waitOpen(ws);
    st = socketState(ws);
    await call('Runtime.enable');
    if (opts.page) await call('Page.enable');
  } catch (e) {
    // R2-08：先关再抛 —— 半开对端也不会留僵尸连接
    try { ws.close(); } catch { /* 关不掉也不该掩盖原始错误 */ }
    throw e;
  }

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
 *
 * R2-09（1.41.2 评审）：**`tasklist` 自己调不动时返回 `null`**（= 「无法复查」，不是「已退出」）。
 * 原实现把调用失败也压成一句人话字符串返回，调用方 `if (line)` 就把它当成「进程还在」，
 * 于是 `tasklist` 坏掉的那台机器上每条收尾都报「✗ 进程未消失」—— 假红，且把真实原因盖掉。
 * 三态口径：`''` = 已退出（gone）/ 非空行 = 还在（alive）/ `null` = 复查不了（unknown）。
 *
 * @param {number} pid 进程号
 * @returns {string|null} 命中行（trim）、空串（不在）、或 null（无法复查）
 */
function tasklistLine(pid) {
  const id = Number(pid);
  // pid 非法 = 不可能是我们的进程，按「已退出」处理（调用方已在上游拦过，这里只兜底）
  if (!Number.isFinite(id) || id <= 0) return '';
  try {
    const r = spawnSync('tasklist', ['/FI', `PID eq ${id}`, '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    if (!r || typeof r.status !== 'number') return null; // 起不来 / 被打断 → 无法复查
    const out = String(r.stdout || '').trim();
    if (!out) return r.status === 0 ? '' : null;
    if (/没有运行的任务|No tasks are running/i.test(out)) return '';
    const line = out.split(/\r?\n/).find((l) => l.split(/\s+/).includes(String(id)));
    return line ? line.trim() : '';
  } catch {
    return null; // 超时 / ENOENT（非 Windows / 精简镜像没有 tasklist）→ 无法复查
  }
}

/** 合法进程映像名（Windows 上一定是 `xxx.exe`） */
const EXE_NAME_RE = /^[\w.\- ]+\.exe$/i;

/**
 * `tasklist /FI "PID eq <pid>" /FO CSV /NH` 的第一列进程名；查不到 / 提示行 / 不像进程名一律回 `''`。
 *
 * 只回合法名字是刻意的（与 `electron/hit-session.js:parseTasklistName` 同口径）：
 * 调用方用「有没有拿到名字」判断进程是否存活，放宽一点就会把「没查到」读成「还活着」。
 * @param {number} pid 进程号
 * @returns {string} 进程名或空
 */
function tasklistName(pid) {
  const id = Number(pid);
  if (!Number.isFinite(id) || id <= 0) return '';
  try {
    const r = spawnSync('tasklist', ['/FI', `PID eq ${id}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8', windowsHide: true, timeout: 15000,
    });
    const text = String((r && r.stdout) || '').trim();
    if (!text) return '';
    if (/没有运行的任务|No tasks are running|^INFO:/i.test(text)) return '';
    const m = text.match(/^"([^"]+)"/);
    const name = (m ? m[1] : text.split(',')[0].replace(/^"|"$/g, '')).trim();
    return EXE_NAME_RE.test(name) ? name : '';
  } catch {
    return '';
  }
}

/**
 * 可用的 PowerShell（`pwsh` → `powershell.exe`），都取不到回 `''`。
 *
 * **不许写死 `pwsh`**：Win10/11 默认只有 `powershell.exe`（与 `hit-session.js` 的 `pickProcShell` 同因）。
 * 探一次就缓存（每次杀进程都探会白等 2 秒）。
 */
let PROC_SHELL_CACHE = null;
function procShell() {
  if (PROC_SHELL_CACHE !== null) return PROC_SHELL_CACHE;
  for (const cand of ['pwsh', 'powershell.exe']) {
    try {
      const r = spawnSync(cand, ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', '1'], {
        encoding: 'utf8', windowsHide: true, timeout: 10000,
      });
      if (r && r.status === 0) { PROC_SHELL_CACHE = cand; return PROC_SHELL_CACHE; }
    } catch { /* 试下一个 */ }
  }
  PROC_SHELL_CACHE = '';
  return PROC_SHELL_CACHE;
}

/**
 * 取进程命令行（PowerShell CIM）。取不到回 `null` —— 调用方必须把「取不到」当**不通过**。
 * @param {number} pid 进程号
 * @returns {string|null} 命令行原文
 */
function processCommandLine(pid) {
  const shell = procShell();
  if (!shell) return null;
  const script = `Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" | `
    + 'Select-Object CommandLine | ConvertTo-Json -Compress';
  try {
    const r = spawnSync(shell, ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout: 20000,
    });
    const text = String((r && r.stdout) || '').replace(/^\uFEFF/, '').trim();
    if (!text) return null;
    const j = JSON.parse(text);
    return String((j && j.CommandLine) || '');
  } catch {
    return null;
  }
}

/** 路径比较用的归一：小写 + 正斜杠统一成反斜杠 */
const normPath = (s) => String(s || '').replace(/\//g, '\\').toLowerCase();

/**
 * 杀进程前的**双校验**（SEC-R3-09）：「这个 pid 现在还是我起的那个 electron，
 * 且命令行带本次临时 `--user-data-dir`」。
 *
 * 原来只有杀**之后**的 `tasklist` 复查 —— 父进程先退出 / pid 被系统复用时，
 * `taskkill /PID <pid> /T /F` 会全天候杀掉一棵不相干的进程树。**宁可留孤儿，不许误杀**：
 * 进程名不对 / 命令行取不到 / 不含本次 profile，一律回 `{ok:false}`，调用方不调 taskkill。
 *
 * @param {number} pid 进程号
 * @param {{profileDir?: string, expectedExe?: string}} [opts]
 * @returns {{ok: boolean, why?: string, name?: string, cmd?: string}}
 */
function verifyOwnedPid(pid, opts = {}) {
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return { ok: false, why: '不是有效 pid' };
  const expectName = String(opts.expectedExe || 'electron.exe').toLowerCase();
  const profileDir = normPath(opts.profileDir);
  if (!profileDir) return { ok: false, why: '没有本次临时 --user-data-dir，无法确认归属' };

  const name = tasklistName(id);
  if (!name) return { ok: false, why: '查不到进程名（可能已退出，或不是可识别的进程）' };
  if (name.toLowerCase() !== expectName) {
    return { ok: false, why: `进程名不是 ${expectName}（实测 ${name}），pid 可能已被复用`, name };
  }
  const cmd = processCommandLine(id);
  if (cmd === null) return { ok: false, why: '取不到进程命令行，不敢动这个 pid', name };
  if (!normPath(cmd).includes(profileDir)) {
    return { ok: false, why: '命令行里没有本次临时 --user-data-dir，不认识的 pid 不碰', name };
  }
  return { ok: true, name, cmd };
}

/**
 * 三态判定（R2-09）：把 `tasklistLine()` 的三种返回映射成「gone / alive / unknown」。
 *
 * 单独抽成纯函数，是因为「unknown **不计 fail**」这条规则必须能被单测直接钉住 ——
 * 它藏在 `killApp` 里就只能靠造假进程才测得到，而造假进程的代价远高于抽一行。
 * @param {string|null} line `tasklistLine()` 的返回值
 * @returns {{ok: boolean, state: 'gone'|'alive'|'unknown'}}
 */
function killVerdict(line) {
  if (line === null) return { ok: true, state: 'unknown' };
  if (line) return { ok: false, state: 'alive' };
  return { ok: true, state: 'gone' };
}

/**
 * 杀进程树：**先双校验**（`verifyOwnedPid`）→ `taskkill /PID <pid> /T /F` → 等 `exit`（≤5s）→ `tasklist` 复查。
 *
 * 为什么不能只用 `child.kill()`：Windows 上它只终止主进程，渲染/GPU 子进程存活会占住 profile
 * 目录与端口（AGENTS.md 两处都明写要 `/T`）。
 *
 * @param {import('child_process').ChildProcess|null} child 子进程
 * @param {{waitMs?: number, profileDir?: string, exe?: string}} [opts]
 *        `profileDir` = 本次 `--user-data-dir`（双校验的唯一硬证据，缺了就不杀）
 * @returns {Promise<{ok: boolean, pid: number, killed?: boolean, refused?: boolean, why?: string, line?: string,
 *          state?: 'gone'|'alive'|'unknown'}>}
 *          `state` 三态（R2-09）：gone = 复查确认已退出；alive = 复查确认还在（ok:false）；
 *          unknown = **复查不了**（tasklist 调用失败）—— 这种**不计 fail**，但必须在输出里说清，
 *          因为「无法复查」和「确实还在」是两件不同的事，混成一条会养成看假红的习惯。
 *          `refused:true` 表示被双校验拦下（没杀），这一条仍然算失败：该清理的没清理。
 */
async function killApp(child, opts = {}) {
  const waitMs = opts.waitMs || KILL_WAIT_MS;
  if (!child || !child.pid) return { ok: true, pid: 0, killed: false, state: 'gone' };
  const pid = child.pid;
  if (child.exitCode !== null || child.signalCode !== null) return { ok: true, pid, killed: false, state: 'gone' };

  // SEC-R3-09：动手前复核归属；不通过就只报错、绝不进 taskkill
  const expectedExe = path.basename(String(child.spawnfile || opts.exe || 'electron.exe'));
  const owned = verifyOwnedPid(pid, { profileDir: opts.profileDir, expectedExe });
  if (!owned.ok) {
    console.log(`⚠ 拒绝杀进程 pid=${pid}：${owned.why}（宁可留孤儿进程，也不误杀不相干的进程树）`);
    return { ok: false, pid, killed: false, refused: true, why: owned.why, state: 'unknown' };
  }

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
  const verdict = killVerdict(line);
  // R2-09：复查不了 → unknown，**不计 fail**，但把「无法复查」打出来（不许冒充「已退出」也不许冒充「还在」）
  if (verdict.state === 'unknown') {
    console.log(`⚠ 无法复查 pid=${pid}：tasklist 调用失败（可能不在 Windows / 精简镜像缺 tasklist）`
      + ' —— 本次不计失败，但「进程是否真的退出」未证实，需要人工确认');
    return { ok: true, pid, killed: true, state: 'unknown', why: 'tasklist 调用失败，无法复查' };
  }
  if (verdict.state === 'alive') {
    console.log(`✗ 进程未消失（taskkill /PID ${pid} /T /F 之后）：${line}`);
    return { ok: false, pid, killed: true, state: 'alive', line: String(line) };
  }
  return { ok: true, pid, killed: true, state: 'gone' };
}

/**
 * 固定顺序收尾：`ws.close()` → `killApp()` → `server.close()` → `rmSync(ud)`。
 *
 * `rmSync` 用 `maxRetries: 3 + retryDelay: 200` 吸收 Windows 上偶发的 EBUSY（profile 锁释放慢半拍）；
 * **3 次之后仍在 → 返回 ok:false**（调用方计 fail 并非 0 退出，契约 D4-4）。
 *
 * SEC-R3-08：删之前必须过 `assertOwnTempRoot()` —— 目标得是**本进程这次 `mkdtemp` 的返回值**。
 * 环境变量（`PM_DATA_DIR`）指到别处、或调用方传了个真实数据目录时：**拒绝删除并报错**，
 * 绝不 `rmSync(recursive, force)`。归属断言写在 lib 里而不是调用点（调用点已经漂移过一次）。
 *
 * SEC-R3-10：`seedPomPages()` 留了原表备份的话，这里在关 client **之前**先还原，并打出还原条数。
 *
 * R2-10（1.41.2 评审）：返回值多两项 —— `actions`（**实际发生**的清理动作数）与 `actionNames`。
 * 为什么：原来脚本收尾一律 `console.log('✓ 收尾')`，可启动就失败时其实一个动作都没做，
 * 那种 ✓ 是没有证据的勾（R2-10 原话）。给出动作清单后，脚本用 `cleanupBanner()` 决定打 ✓ 还是
 * 打「无需清理（启动前失败）」。
 *
 * @param {{client?: object, child?: object, server?: object, ud?: string, profileDir?: string}} opts 收尾对象
 * @returns {Promise<{ok: boolean, error?: string, notes: string[], actions: number, actionNames: string[]}>}
 */
async function cleanup(opts = {}) {
  const notes = [];
  const actionNames = [];
  let ok = true;

  // SEC-R3-10：先还原被整表覆盖的 pomPages（此时 client 还活着、库还解锁）
  if (opts.client && POM_BACKUP) {
    try {
      const restored = await restorePomPages(opts.client);
      if (restored && restored.ok === false) { ok = false; notes.push(`pomPages 未还原（${restored.error || '未知'}）`); }
      else if (restored && restored.restored) { actionNames.push('restore-pom-pages'); notes.push(`pomPages 已还原（原 ${restored.before} 页）`); }
    } catch (e) {
      ok = false;
      notes.push(`pomPages 未还原（${(e && e.message) || e}）`);
    }
  }

  if (opts.client && typeof opts.client.close === 'function') {
    try { opts.client.close(); actionNames.push('close-client'); } catch { /* ignore */ }
  }
  const kill = await killApp(opts.child, { profileDir: opts.profileDir || (opts.ud ? path.join(String(opts.ud), 'chromium') : '') });
  if (kill.ok) {
    if (kill.killed) actionNames.push('kill-process');
    // R2-09：unknown 不计 fail，但要把「无法复查」留在 notes 里（收尾报告不许只打一个裸 ✓）
    if (kill.state === 'unknown') notes.push(`进程 pid=${kill.pid} 未证实退出（${kill.why || 'tasklist 无法复查'}）`);
  } else {
    ok = false;
    notes.push(kill.refused ? `拒绝杀进程 pid=${kill.pid}（${kill.why}）` : `进程未消失 pid=${kill.pid}`);
  }
  if (opts.server && typeof opts.server.close === 'function') {
    try { opts.server.close(); actionNames.push('close-server'); } catch { /* ignore */ }
  }
  if (opts.ud) {
    const gate = assertOwnTempRoot(opts.ud);
    if (!gate.ok) {
      // 拒绝删除：只报错，**一次 rmSync 都不调**（删库与误删真实目录的唯一挡板）
      ok = false;
      console.log(`⚠ 拒绝删除：${shortPath(opts.ud)} 不是本次 mkdtemp 产出的临时根（${gate.why}）`);
      notes.push(`拒绝删除（${gate.why}）`);
    } else {
      try {
        fs.rmSync(opts.ud, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        if (fs.existsSync(opts.ud)) throw new Error('rmSync 返回后目录仍存在');
        actionNames.push('remove-temp-dir');
      } catch (e) {
        ok = false;
        const msg = `⚠ 临时目录未清理：${shortPath(opts.ud)}（${(e && e.code) ? `${e.code}: ` : ''}${(e && e.message) || e}）`;
        console.log(msg);
        notes.push(`临时目录未清理（${(e && e.message) || e}）`);
      }
    }
  }
  return { ok, error: ok ? undefined : notes.join('；'), notes, actions: actionNames.length, actionNames };
}

/**
 * 收尾横幅（R2-10）：**只在真有清理动作发生时**才给 ✓。
 *
 * 「启动前失败」时一个动作都没发生，打 ✓ 是假证据；而「跑了但没清」也不该打 ✓。
 * @param {{ok: boolean, actions?: number, actionNames?: string[], notes?: string[]}} result `cleanup()` 的返回值
 * @returns {string} 一行给人看的收尾结论
 */
function cleanupBanner(result) {
  const r = result || {};
  const names = Array.isArray(r.actionNames) ? r.actionNames : [];
  const n = Number.isFinite(Number(r.actions)) ? Number(r.actions) : names.length;
  if (n > 0) {
    return `${r.ok === false ? '△' : '✓'} 收尾：${n} 项动作（${names.join(' / ')}）`
      + `${r.ok === false ? `；未完成：${(r.notes || []).join('；')}` : ''}`;
  }
  // 一个动作都没做：要么启动前就失败了（正常），要么参数根本没传（也可能）
  return `无需清理（启动前失败）：本次没有任何清理动作发生${r.ok === false ? `；${(r.notes || []).join('；')}` : ''}`;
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
 * 最近一次 `seedPomPages()` 的原表备份（退出时由 `cleanup()` 还原，SEC-R3-10）。
 * 单脚本单进程，所以模块级一份就够；`pages === undefined` 表示没有待还原的备份。
 * @type {{client: object, pages: any[], count: number}|null}
 */
let POM_BACKUP = null;

/**
 * 整表覆盖 `pomPages`（**只能在归属断言通过之后调用**：这是破坏性写入）。
 *
 * SEC-R3-10：`wsSet('pomPages')` 是**整表覆盖**，原来覆盖前不备份、覆盖后不留痕。
 * 现在顺序固定为：① 先 `wsGet` 读回原表（条数 + 全文，读不回就不覆盖）；
 * ② 把原表存进 `POM_BACKUP`；③ 再写；④ stdout 打「已覆盖 N 页（原 M 页）」。
 * 退出时 `cleanup()` 会先调 `restorePomPages()` 把原表写回去（也可以自己手动调）。
 *
 * @param {object} client attach() 的返回值
 * @param {any[]} pages 页面数组
 * @returns {Promise<{ok: boolean, error?: string, before?: number, after?: number}>}
 */
async function seedPomPages(client, pages) {
  const list = Array.isArray(pages) ? pages : [];

  // ① 覆盖前读回原表（读不回 → 不覆盖：把元素库凭空清空是不可恢复的）
  const before = await client.ev(`(async () => {
    try {
      const r = await window.electronAPI.wsGet('pomPages');
      const raw = r && r.success ? r.data : null;
      const arr = Array.isArray(raw) ? raw : [];
      return { ok: !!(r && r.success), count: arr.length, pages: arr };
    } catch (e) { return { ok: false, count: -1, pages: [], error: String((e && e.message) || e) }; }
  })()`);
  if (!before || before.ok !== true) {
    return { ok: false, error: `覆盖前读不回原 pomPages：${(before && before.error) || 'wsGet 无回执'}` };
  }
  POM_BACKUP = {
    client,
    pages: Array.isArray(before.pages) ? before.pages : [],
    count: Number(before.count) >= 0 ? Number(before.count) : 0,
  };

  // ② 再整表覆盖
  const r = await client.ev(`(async () => {
    const res = await window.electronAPI.wsSet('pomPages', ${JSON.stringify(list)});
    return { ok: !!(res && res.success), error: res && res.error };
  })()`);
  const done = !!(r && r.ok);
  if (done) console.log(`已覆盖 pomPages：${list.length} 页（原 ${POM_BACKUP.count} 页，退出时自动还原）`);
  else POM_BACKUP = null; // 写失败就没必要还原
  return done
    ? { ok: true, before: POM_BACKUP ? POM_BACKUP.count : 0, after: list.length }
    : { ok: false, error: (r && r.error) || 'wsSet 无回执' };
}

/**
 * 把 `seedPomPages()` 备份的原表写回去（幂等：无备份时回 `{ok:true, restored:false}`）。
 * @param {object} [client] attach() 的返回值；缺省用备份时记下的那个 client
 * @returns {Promise<{ok: boolean, restored: boolean, before?: number, error?: string, reason?: string}>}
 */
async function restorePomPages(client) {
  const backup = POM_BACKUP;
  if (!backup) return { ok: true, restored: false, reason: 'no-backup' };
  const target = client || backup.client;
  if (!target || typeof target.ev !== 'function') {
    return { ok: false, restored: false, error: '没有可用的 client（会话已断，无法还原）' };
  }
  const r = await target.ev(`(async () => {
    const res = await window.electronAPI.wsSet('pomPages', ${JSON.stringify(backup.pages)});
    return { ok: !!(res && res.success), error: res && res.error };
  })()`);
  const done = !!(r && r.ok);
  if (done) {
    console.log(`已还原 pomPages：${backup.count} 页`);
    POM_BACKUP = null;
    return { ok: true, restored: true, before: backup.count };
  }
  return { ok: false, restored: false, before: backup.count, error: (r && r.error) || 'wsSet 无回执' };
}

/* ================================================================
   导出面（A-08）：只出动作与护栏，边界见文件头注释
   ================================================================ */
module.exports = {
  // ① 动作
  launch,
  attach,
  killApp,
  cleanup,
  unlock,
  openElementLib,
  seedPomPages,
  restorePomPages,
  waitForDevToolsPort,
  assertChromiumEndpoint,
  waitForPageTarget,
  // ② 护栏与诊断（也给单测直接钉）
  maskAbsPaths,
  shortPath,
  mkTempRoot,
  assertOwnTempRoot,
  verifyOwnedPid,
  killVerdict,
  tasklistName,
  noSandboxEnabled,
  residueOf,
  cleanupBanner,
  // ③ 常量与工具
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
  // ④ 暂留的业务断言（原因与下线条件见文件头 A-08 段）
  assertOwnership,
  vaultInTempRoot,
};
