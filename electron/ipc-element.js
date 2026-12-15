'use strict';

/**
 * ipc-element.js —— 「元素库 · 定位/试跑」的 IPC 域（1.36.0 / B8，契约 §12.6 / §12.7，裁定 Q4 / Q5）。
 *
 * 通道：
 *   - `el:deps`          只回两盏灯（node / playwright 包），**不回真实绝对路径**（Q4 硬约束①）
 *   - `el:pick-dir`      选「Playwright 工作目录」（工作目录存渲染层 localStorage，主进程无状态）
 *   - `el:trial-run`     写临时 .mjs → `node` 跑 Playwright 持久 profile → 解析 stdout JSON → 删脚本
 *   - `el:profile-clear` 只允许删本域的 profile 目录（默认整根，`scope:'bucket'` 只删一个桶）
 *   - `el:profile-bucket` 1.37 新增：桶索引的只读列表 / 幂等 ensure（契约 [E1] §3.6）
 *   - `el:auth-check`    1.37 新增：登录态体检，四态 verdict（契约 [E2] §4）
 *
 * 四条硬约束（每条都有对应单测 / 取证）：
 *   1. **主进程不 require('playwright')**：浏览器库只在子进程里由 node 解析；本文件只用 `which('node')`。
 *   2. **工作目录与 profile 不进 vault / 备份 / 导出**：目录每次由渲染层作为入参传进来，本模块无状态。
 *   3. **超时要杀进程树**：`taskkill /PID <pid> /T /F`（`shell:false`），并把已完成的结果照回，
 *      `truncated:true` + `truncatedReason:'timeout'`（既有枚举，不新增取值）。
 *   4. **1.37 起登录态按「站点 + 账号」分桶**：`<工作目录>/.pm-profile/p-<16hex>`；
 *      并发收敛到 `electron/el-profile-lock.js`（契约 §9.1「唯一锁源」，本文件的旧 `inflight` 已删除）。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const { ipcMain, dialog, app } = require('electron');
const { which } = require('./which');
const { findBrowser } = require('./ipc-browser');
const { profileLock } = require('./el-profile-lock');
const browserSessionOwner = require('./browser-session-owner');
// 1.39.0（③）：录制通道的纯函数层（参数白名单 / 产物路径 / CLI 解析 / 状态机），本文件只编排进程
const {
  CODEGEN_BUDGET,
  CODEGEN_ERR,
  CODEGEN_ERR_TEXT,
  CODEGEN_GRACE_STOP_MS,
  CODEGEN_STOP_BUDGET_MS,
  buildCodegenArgs,
  classifyCodegenSpawnFailure,
  codegenFileName,
  codegenOutDirOf,
  codegenStateOf,
  readCodegenArtifact,
  codegenStatusDataOf,
  codegenStartGate,
  splitChildLog,
  validateCodegenStart,
  CODEGEN_FAIL_KINDS,
  // 1.48 · 录制引擎增强（契约 §10 纯函数层）
  resolveRecorderCandidates,
  pickEngine,
  channelOrderOf,
  pickChannel,
  graceMsByVia,
  aggregateRecorderFailure,
  buildSpawnInvocation,
  assertNoCmdMeta,
  formatEngineLogLine,
} = require('./codegen-args');
// 1.43.0（A1）：录制子进程的落盘日志（app.log 刻意不收子进程原文，见 codegen-args.CHILD_LOG_ALLOW）
const {
  appendCodegenLog,
  codegenLogPathOf,
  tailLines,
} = require('./codegen-log');
// 桶键 / 索引 / ensure / 迁移 / 碰撞 / 索引反推：**全部**在 store（契约 v2 §2.2 M2 裁决）。
// 本文件只做 handler + 参数校验 + 调 store / lock / 子进程（§9.1：目录编排的两个关键字在这里 0 命中）。
const { profileStore, originOf, aliasOf, bucketDirNameOf, isDirectBucketOf, LIST_BUDGET_MS } = require('./el-profile-store');
const { hitProfileDirOf, isInsideHitProfile } = require('./hit-args');
const {
  ERR,
  ERR_AUTH,
  PROFILE_DIR_NAME,
  SCRIPT_PREFIX,
  authFactsOf,
  buildAuthCheckScript,
  buildDeps,
  buildTrialScript,
  isInsideProfile,
  maskPath,
  maskUrl,
  parseAuthOutput,
  parseTrialOutput,
  authErrorCode,
  buildAuditLine,
  checkClearTargetDir,
  redactUrlInText,
  readSourceSafely,
  sanitizeAuthFacts,
  stripCommentsAndStrings,
  parseAuthCheckOutput,
  profileDirOf,
  summarizeChildError,
  testIdLookalikeWarning,
  validateAuthCheckArgs,
  validateTrialArgs,
  verdictFromProbe,
  ALIAS_MAX_LEN,
  STATE_FILE_NAME,
  SNAPSHOT_BUDGET_MS,
  buildStateSnapshotScript,
  parseSnapshotOutput,
} = require('./element-args');

/** stdout / stderr 累计上限：Playwright 的日志很吵，别让它把内存吃光 */
const OUTPUT_CAP = 2 * 1024 * 1024;
/**
 * 1.43.0（A1）：内存里保留的**日志尾部**上限（16 KB）。
 * 落盘日志是全量的，这个上限只管「回给界面 / 用来判失败类型」的那一段 ——
 * `tailLines` 再按 20 行 / 2000 字符二次收窄，IPC 回执不会因为堆栈变长而膨胀。
 */
const LOG_TAIL_CAP = 16 * 1024;
/** `el:deps` 探测 playwright 的超时（解析一个包，正常 < 1s） */
const PROBE_TIMEOUT_MS = 8000;

/* ================================================================== *
 * 依赖导入自检（D1 的防复现机制，2026-11-30）
 *
 * 事故：`el:auth-check` 的 6 处分支写了 `ERR_AUTH.*`，但本文件顶部
 * `require('./element-args')` 的解构清单**漏了 `ERR_AUTH`** —— 语法完全合法，
 * `node --check` 通过、所有既有单测（打的是 `element-args.js` 纯函数）也都通过，
 * 只有**真调用**忙 / 入参非法 / internal 三个分支时才抛
 * `ReferenceError: ERR_AUTH is not defined`（qa 回归 D1，P0）。
 *
 * 结论：这类「语法对、运行才炸」的错误只能靠**结构断言**兜住。所以在模块加载期做一次自检：
 *   ① 解析本文件所有 `const { ... } = require('./xxx')` 拿到解构清单；
 *   ② 把三个依赖模块的**运行时导出名**逐一对照：只要某个导出名在本文件里**被当标识符用过**
 *      却没被解构，就是同一个 bug 的下一例；
 *   ③ 有缺项直接**抛错**（fail-fast）：宁可启动就炸，也不要某个通道在第 6 次点击时才炸。
 *
 * 为什么扫「源码文本」而不是静态分析 AST：本文件已经 `require` 了 electron，单测与
 * 常规 node 脚本都加载不了它；读自身源码是唯一能在**加载期**做、且不需要额外依赖的办法。
 * 扫描前会先剥掉注释与字符串字面量，避免「注释里提到某个导出名」造成假红。
 *
 * 逃生口：`PM_EL_IMPORT_AUDIT=off` 时只打日志不抛（排障用；正式交付不应出现）。
 * ================================================================== */

/** 本文件依赖的三个「同仓模块」（都可能有导出名被漏解构） */
const DEP_MODULES = ['./element-args', './el-profile-store', './el-profile-lock'];

/* 注释/字符串剥离走 element-args 的 stripCommentsAndStrings（S-07②：一趟交替匹配，
 * 字符串里的 // 不会被当作行注释把同行代码抹掉）。 */

/**
 * 依赖导入自检（纯函数，源码文本可注入 → 便于用「故意缺一项」的文本证明它抓得到）。
 *
 * 判据（三步，避免误杀）：
 *   ① **解构清单**从原文解析 `const { a, b: c } = require('./xxx')`；
 *   ② **本文件自己声明过的名字**（`function/const/let/var/class X`）也算已解析 ——
 *      否则「依赖有个同名导出 + 本文件另有一个同名局部量」会被误判成漏导入而把启动打死；
 *   ③ 只有「依赖确实导出、本文件既没解构也没自己声明、却被当标识符用过」才算缺项。
 * 扫描前剥掉注释与字符串字面量（`/* *\/`、`//`、`'…'`、`"…"`、`` `…` ``），
 * 所以「注释里提到某个导出名」不会造成假红。
 *
 * @param {string} [sourceText] 缺省读本文件自身
 * @returns {{ ok: boolean, degraded?: boolean, reason?: string, missing: Array<{ module: string, name: string }>, destructured: string[], modules: string[] }}
 */
function auditDependencyImports(sourceText) {
  // S-07①：读自身源码失败（asar 只读/权限/编码异常）**不许抛** —— 否则 require 期就崩，
  // 而逃生口 PM_EL_IMPORT_AUDIT=off 根本来不及生效。读不到就降级，由调用方只打日志。
  const loaded = typeof sourceText === 'string'
    ? { ok: true, text: sourceText }
    : readSourceSafely(() => fs.readFileSync(__filename, 'utf8'));
  if (!loaded.ok) {
    return { ok: true, degraded: true, reason: /** @type {any} */ (loaded).reason, missing: [], destructured: [], modules: [] };
  }
  const raw = loaded.text;
  const destructured = new Set();
  const re = /const\s*\{([^}]*)\}\s*=\s*require\(\s*'(\.\/[\w-]+)'\s*\)/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(':').pop().trim();
      if (name) destructured.add(name);
    }
  }

  // 扫描用「剥掉注释与字符串」的文本：注释里出现的导出名不算「被当标识符用过」
  const code = stripCommentsAndStrings(raw);

  // 本文件自己声明的名字（含函数/变量/类）也算已解析：避免「同名局部量」被误判
  const declared = new Set();
  const declRe = /(?:^|[^\w$.])(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g;
  let d;
  while ((d = declRe.exec(code)) !== null) declared.add(d[1]);

  const missing = [];
  const modules = [];
  for (const modPath of DEP_MODULES) {
    let exported = [];
    try {
      exported = Object.keys(require(modPath));
    } catch {
      exported = [];
    }
    modules.push(modPath);
    for (const name of exported) {
      if (destructured.has(name) || declared.has(name)) continue;
      const used = new RegExp(`(^|[^\\w$.])${name.replace(/\$/g, '\\$')}([^\\w$]|$)`).test(code);
      if (used) missing.push({ module: modPath, name });
    }
  }
  return { ok: missing.length === 0, missing, destructured: [...destructured], modules };
}

/** 加载期执行一次（缺项即抛，见上面的理由） */
const DEP_IMPORT_AUDIT = auditDependencyImports();
if (DEP_IMPORT_AUDIT.degraded) {
  // 读不到自身源码：只留一行日志，绝不影响启动（S-07①）
  try { console.error('[el] 依赖导入自检已降级（读不到自身源码：' + DEP_IMPORT_AUDIT.reason + '）'); } catch { /* ignore */ }
} else if (!DEP_IMPORT_AUDIT.ok) {
  const detail = DEP_IMPORT_AUDIT.missing.map((x) => `${x.module} → ${x.name}`).join('，');
  const msg = `[el] 依赖导入自检失败：${detail}（这些导出名在本文件里被使用却没解构，调用时会抛 ReferenceError）`;
  if (process.env.PM_EL_IMPORT_AUDIT === 'off') console.error(msg);
  else throw new Error(msg);
}

/**
 * 1.39.0（④-02）：优雅终止的**总等待上限**（毫秒）。
 *
 * 为什么必须有：`ctx.cookies()` 的落盘发生在 Chromium **优雅退出**时；
 * `taskkill /T /F` 强杀会让「连持久 cookie 都读不回来」（t2 C 组实测）。
 * 所以任何终止路径都必须先「请求它自己关」，等一小会儿，再兜底强杀。
 */
const GRACE_STOP_MS = 5000;

/**
 * 进程树终止（**兜底步**）：Windows 上杀父进程会留下 Chrome 子进程，必须 `/T`（继承 ipc-codelab 的做法）。
 *
 * 1.39.0（④-02）：这条**带 `/F`** 的路径只允许出现在优雅等待之后 —— 直接调它就是本缺陷的原始形态。
 */
function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(-pid, 'SIGKILL');
  } catch { /* 进程已经没了 */ }
}

/** 进程是否还活着（signal 0 只探活，不发信号） */
function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM'; // 没有权限 = 还活着
  }
}

/** 轮询等进程消失，最多 `ms`（不阻塞主进程事件循环） */
function waitPidGone(pid, ms) {
  return new Promise((resolve) => {
    const deadline = Date.now() + Math.max(0, Number(ms) || 0);
    const tick = () => {
      if (!pidAlive(pid)) { resolve(true); return; }
      if (Date.now() >= deadline) { resolve(false); return; }
      setTimeout(tick, 100);
    };
    tick();
  });
}

/**
 * 1.39.0（④-02 / AC-CK-08）**优雅优先**的终止序列（四条，顺序写死）：
 *
 *   ① 请求它自己结束：`taskkill /PID <pid> /T`（**不带 `/F`**；POSIX 上是 SIGTERM）
 *   ② 等优雅窗口（`GRACE_STOP_MS` = ≤5s，让 Chromium 把 profile / cookie 落盘）
 *   ③ 仍未退出 → 才补 `killTree()`（`/T /F`）
 *   ④ 无论哪条路径，**产出的文件不删**
 *
 * 日志判据（AC-CK-08 读的是日志）：`[el-kill] graceful …` 一定出现在 `[el-kill] hard …` 之前。
 *
 * @param {number} pid
 * @param {string} [tag] 用途标记（timeout / cancel / quit），只进日志
 * @returns {Promise<{ graceful: boolean, hard: boolean }>}
 */
async function gracefulKillTree(pid, tag) {
  if (!pid) return { graceful: false, hard: false };
  try {
    // ① 不带 /F：Windows 上是 WM_CLOSE 语义，Chromium 会走正常退出流程（实测 exit 0 且产物完整）
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T'], { stdio: 'ignore', windowsHide: true });
    else process.kill(-pid, 'SIGTERM');
  } catch { /* 已经没了 */ }
  try { console.error('[el-kill] graceful pid=' + pid + (tag ? ' tag=' + tag : '')); } catch { /* 日志失败不影响收尾 */ }

  // ② 优雅窗口
  if (await waitPidGone(pid, GRACE_STOP_MS)) return { graceful: true, hard: false };

  // ③ 兜底强杀
  killTree(pid);
  try { console.error('[el-kill] hard pid=' + pid + (tag ? ' tag=' + tag : '')); } catch { /* ignore */ }
  return { graceful: false, hard: true };
}

/**
 * 探测 playwright 包（**在子进程里**验，主进程不引浏览器库）。
 *
 * 两级判定，顺序有意义：
 *   ① 先看**本目录**有没有 `node_modules/playwright`（最准，也正是临时 `.mjs` 的解析起点）；
 *   ② 没有就用 `node` 在本目录**真 import 一次**——上层目录 / 全局装着的同样能用，灯也该是绿的，
 *      但 `detail` 要说明「用的是上层安装」，不能假装是本目录装的。
 *
 * 返回的 detail 一律是**固定文案**，绝不带 stderr 原文：那条报文常常包含
 * `Require stack: - C:\\Users\\<真实用户名>\\...`，正是 Q4 明令不许回的东西。
 */
function probePlaywright(nodeExe, workDir) {
  if (!nodeExe) return { ok: false, detail: ERR.noNode };
  try {
    for (const pkg of ['playwright', 'playwright-core']) {
      if (fs.existsSync(path.join(workDir, 'node_modules', pkg, 'package.json'))) {
        return { ok: true, local: true };
      }
    }
  } catch { /* 目录权限异常时走②的 import 探测 */ }
  try {
    const r = spawnSync(nodeExe, ['-e', "import('playwright').then(()=>process.exit(0),()=>process.exit(3))"], {
      cwd: workDir,
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
      stdio: 'ignore',
    });
    if (r && r.status === 0) return { ok: true, local: false };
    return { ok: false, detail: ERR.noPlaywright };
  } catch {
    return { ok: false, detail: '探测 playwright 失败（node 无法在这个目录里执行）' };
  }
}

/**
 * 1.39 / S2.1：主进程侧依赖自检（**只解析路径、不加载浏览器库**）。
 *
 * package.json 已声明 playwright-core ^1.64.1 但锁文件本批不更新，开发机上可能还没装；
 * 这里用 require.resolve 探测，缺失时给明确提示，而不是让 `el:deps` 只回一句含义不明的红灯。
 *
 * @param {string[]} [paths] 额外解析起点（工作目录）
 * @returns {{ ok: boolean, resolved: string, hint: string }}
 */
function checkDeps(paths) {
  try {
    const resolved = require.resolve('playwright-core', {
      paths: Array.isArray(paths) && paths.length ? paths : [process.cwd()],
    });
    return { ok: true, resolved: String(resolved), hint: '' };
  } catch {
    return {
      ok: false,
      resolved: '',
      hint: '缺少依赖 playwright-core（package.json 已声明 ^1.64.1）：请先执行 npm install 后再使用元素库工具',
    };
  }
}

/** 写临时脚本 → 跑 → 清脚本。脚本名随机，写在**用户指定目录**里（顺手就能 require 到同目录的 playwright）。 */
function writeScript(workDir, source) {
  // S-09：① 随机源从 Math.random 换成 crypto.randomBytes（可预测的文件名 = 预置同名文件的入口）；
  //        ② flag 'wx' —— 已存在（含预置的符号链接）就抛 EEXIST，绝不写穿别人的文件（TOCTOU）。
  const name = `${SCRIPT_PREFIX}${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}.mjs`;
  const file = path.join(workDir, name);
  fs.writeFileSync(file, source, { encoding: 'utf8', flag: 'wx' });
  return file;
}

/**
 * 审计留痕（S-04：清理 / 迁移这类破坏性动作必须可回溯）。
 * 只写 4 个字段（时间 / 动作 / 桶 hash / 条目数），**不带**绝对路径、origin 明文、别名、cookie。
 * @param {{ action: 'clear'|'migrate', hash?: string, entries?: number }} ev
 */
function auditDestructive(ev) {
  try {
    console.log('[el-audit] ' + JSON.stringify(buildAuditLine(ev)));
  } catch { /* 日志失败不影响业务 */ }
}

/**
 * 1.41.2（K-04 / 评审 R2-03 + A-05）：把校验层压出来的 `warnings` 原样带到渲染层。
 *
 * 缺陷背景：`validateTrialArgs()` / `validateHitTestArgs()` / `normalizeAuthCriterion()` 都会
 * push `testid 形似选择器` 这类「不拒绝但要提示」的告警，但 **IPC 边界一次都没往外传** ——
 * 于是渲染层拿到的回执里完全没有这个字段，K-04 的「不再静默」在边界处断掉：
 * 用户只看到 0 命中，不知道自己的 testid 其实没被剥开。
 *
 * 契约（A-05 的字段口径）：**字段名固定 `warnings: string[]`，无告警时是 `[]`** ——
 * 不是 `undefined`、不是缺失。理由：`undefined`/缺失会让渲染层把「没传」和「没告警」
 * 混成同一件事，而这两种情况的处置完全不同（前者是契约漂移，后者是正常）。
 *
 * @param {unknown} list 校验层的 warnings
 * @returns {string[]} 非空字符串数组（永远不是 undefined）
 */
function warningsOf(list) {
  if (!Array.isArray(list)) return [];
  return list.map((w) => String(w == null ? '' : w)).filter((w) => w.length > 0);
}

/**
 * 体检通道的告警（A-05 同型）：`validateAuthCheckArgs` 把 criterion 归一成 `value` 时丢掉了
 * `normalizeAuthCriterion` 压的 `warnings`（element-args.js 不在本片 inScope，不能在那里加字段），
 * 所以这里用**同一个纯函数**（`testIdLookalikeWarning`，文案单一真源）把两条 criterion 补齐。
 * 只补字段，不改校验强度、不改任何分支。
 *
 * @param {any} raw 原始入参
 * @returns {string[]}
 */
function criterionWarningsOf(raw) {
  const out = [];
  for (const key of ['criterion', 'logoutCriterion']) {
    const c = raw && typeof raw === 'object' ? raw[key] : null;
    if (!c || typeof c !== 'object') continue;
    if (String(c.kind == null ? '' : c.kind).toLowerCase() !== 'testid') continue;
    if (typeof c.locator !== 'string') continue;
    const w = testIdLookalikeWarning(c.locator);
    if (w) out.push(w);
  }
  return out;
}

/**
 * 1.39.0（评审 S-04）：试跑结果行里的 `error` 也要脱敏。
 *
 * 为什么必须：`row.error` 是 Playwright 原文，形如
 * `page.goto: net::ERR_ABORTED at https://host/cb?code=XXXX&state=…`——
 * SSO 回调把授权码/令牌放在 query 里，直接回给界面等于把凭证明文摆到屏幕上。
 * 体检侧本来就走 `redactUrlInText`（`sanitizeAuthFacts`），试跑侧当时漏了，
 * 于是同一条链路上「一边脱敏、一边不脱敏」——这里补齐，口径与 `element-args.js` 同一函数。
 *
 * 只动 `error` 一个字段：`locator` / `shotPath` / `hit` 等是结论与事实，不许改写。
 *
 * @param {any} rows 子进程哨兵里的 `results`
 * @returns {any[]}
 */
function redactTrialResults(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    if (!row || typeof row !== 'object') return row;
    const out = Object.assign({}, row);
    if (typeof out.error === 'string' && out.error) out.error = redactUrlInText(out.error);
    return out;
  });
}

/**
 * 1.39.0（评审 S-04 / S-02）：把录制产物的 ACL 收紧到「仅当前用户」。
 *
 * 为什么需要：产物是 `*.js` 源码，里面**有录制期间的真实键入值**（`page.fill('#pwd', '…')`），
 * 而它落在用户自选的工作目录里 —— 同机其它账户若能读，等于把口令写进了共享位置。
 * Windows 用 `icacls <file> /inheritance:r /grant:r "<user>:F"` 去掉继承、只给本人；
 * 其它平台用 `chmod 600`。
 *
 * **失败必须记日志**（评审 S-02 的明确要求）：权限没收紧的事实要让排障的人看得到，
 * 但**不许**因为收紧失败就否掉录制结果（产物本身还是可用的）——
 * 1.39 / S2.1 的兜底是把产物挪到 userData 私有目录；再失败则拒绝 el:codegen-read 回读。
 *
 * @param {string} file 产物绝对路径
 * @returns {boolean} true = 已收紧
 */
function tightenCodegenFileAcl(file) {
  const target = String(file || '');
  if (!target) return false;
  try {
    if (process.platform === 'win32') {
      // USERNAME 在部分服务/计划任务上下文里是空的；用 os.userInfo() 兜底后再判失败。
      const user = String(process.env.USERNAME || '').trim() || String(os.userInfo().username || '').trim();
      if (!user) return false;
      const r = spawnSync('icacls', [target, '/inheritance:r', '/grant:r', `${user}:F`], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 5000,
      });
      if (r && r.status === 0) return true;
      try { console.error('[el-codegen] 权限收紧失败 code=' + String((r && r.status) || 'spawn') + ' runId-file=' + path.basename(target)); } catch { /* ignore */ }
      return false;
    }
    fs.chmodSync(target, 0o600);
    return true;
  } catch (e) {
    try { console.error('[el-codegen] 权限收紧失败：' + String((e && e.message) || e)); } catch { /* ignore */ }
    return false;
  }
}

/**
 * ACL 收紧失败时的兜底：把产物挪到 userData 下的私有目录（0700）并再收紧一次。
 * 两次都失败就返回 blocked —— 调用方拒绝 el:codegen-read 回读，并用 code 告知 UI。
 */
function fallbackPrivateArtifact(runId, sourceFile) {
  const base = userDataDir();
  if (!base) return { ok: false, code: 'codegen-acl-blocked' };
  try {
    const dir = path.join(base, 'codegen-private');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `run-${String(runId || '').slice(0, 12)}.js`);
    fs.renameSync(sourceFile, file);
    if (!tightenCodegenFileAcl(file)) return { ok: false, file, code: 'codegen-acl-blocked' };
    return { ok: true, file, code: 'codegen-acl-private' };
  } catch {
    return { ok: false, code: 'codegen-acl-blocked' };
  }
}

/**
 * 1.39.0（评审 N2）：把子进程 stderr 里**白名单前缀**的行转发到主进程日志（app.log）。
 *
 * 为什么需要：`[el-state] save failed` 是「④ 复发」的第一现场，而子进程的 stderr 原先只被
 * 收进内存串、从不转发 —— 注释里那句「端到端回归可以断言日志」等于假话。
 * 为什么只转发白名单：Playwright 原文里带页面地址与 `fill()` 的键入值（SSO `?code=`、口令），
 * 整段落盘就是把敏感输入写进 app.log。切分/过滤逻辑在 `codegen-args.splitChildLog`（纯函数、有单测）。
 *
 * @param {string} chunk stderr 片段
 * @param {{ rest: string }} buf 半截行缓冲（跨 chunk 复用，避免把一行切成两条）
 */
function forwardChildLog(chunk, buf) {
  const state = buf && typeof buf === 'object' ? buf : { rest: '' };
  const r = splitChildLog(state.rest, chunk);
  state.rest = r.rest;
  for (const line of r.lines) {
    try { console.error('[el-child] ' + line); } catch { /* 日志自己失败不影响业务 */ }
  }
}

/**
 * 跑一次子进程脚本（试跑 / 体检共用；总超时 + **优雅终止** + 解析 stdout）。
 *
 * `parse` 缺省是试跑的解析器；体检传 `parseAuthOutput` —— 两个脚本各有哨兵，
 * 解析器不共用（否则一个脚本的结果会被另一个的哨兵捞错）。
 *
 * 1.39.0（④-13d）：`url` / `alias` / `channel` 全部走环境变量真传。
 * 旧实现漏传 `url` → `PM_EL_URL` 恒空串 → 脚本只能用脱敏地址，SSO 回调带 `?code=` 时真的登不上。
 *
 * @param {{ nodeExe: string, workDir: string, scriptPath: string, profileDir: string,
 *          budget: { total: number }, parse?: (stdout: string) => any, url?: string, alias?: string,
 *          channel?: string, source?: 'trial'|'auth' }} p
 * @returns {Promise<{ parsed: any|null, timedOut: boolean, stderr: string, exitCode: number|null }>}
 */
function runTrialScript({ nodeExe, workDir, scriptPath, profileDir, budget, parse, url, alias, channel, source }) {
  const parseOut = typeof parse === 'function' ? parse : parseTrialOutput;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (ownerHandle) {
        try { browserSessionOwner.finish(source, ownerHandle); } catch { /* ignore */ }
      }
      if (timer) clearTimeout(timer);
      resolve(payload);
    };

    let child;
    let ownerHandle = null;
    try {
      child = spawn(nodeExe, [scriptPath], {
        cwd: workDir,
        // S-09：真实 URL（含 query/hash）只走环境变量，脚本文件里存的是脱敏版
        env: Object.assign({}, process.env, {
          PM_EL_PROFILE: profileDir,
          PM_EL_URL: String(url || ''),
          PM_EL_ALIAS: String(alias || ''),
          PM_EL_CHANNEL: String(channel || ''),
        }),
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish({ parsed: null, timedOut: false, stderr: String((e && e.message) || e), exitCode: null });
      return;
    }

    // 1.39 / S2.1：子进程句柄登记进统一 owner（锁定/退出时由 owner 统一收尾）。
    if ((source === 'trial' || source === 'auth') && Number(child.pid) > 0) {
      ownerHandle = {
        child,
        pids: [Number(child.pid)],
        stop: () => gracefulKillTree(child.pid, 'owner-' + source),
        stopSync: () => { killTree(child.pid); return { success: true }; },
      };
      try { browserSessionOwner.start(source, ownerHandle); } catch { /* 登记失败不影响本次试跑 */ }
    }

    child.stdout.on('data', (d) => {
      if (stdout.length < OUTPUT_CAP) stdout += String(d);
    });
    // 1.39.0（评审 N2）：白名单转发（[el-state] / [el-kill]）—— 其余 Playwright 原文一律不进 app.log
    const logBuf = { rest: '' };
    child.stderr.on('data', (d) => {
      if (stderr.length < OUTPUT_CAP) stderr += String(d);
      forwardChildLog(String(d), logBuf);
    });
    child.on('error', (e) => {
      finish({ parsed: null, timedOut: false, stderr: String((e && e.message) || e), exitCode: null });
    });
    child.on('close', (code) => {
      finish({ parsed: parseOut(stdout), timedOut, stderr, exitCode: code == null ? null : code });
    });

    timer = setTimeout(() => {
      timedOut = true;
      // 1.39.0（④-02 / AC-CK-08）：**优雅优先** —— 先不带 /F 请求它自己关，等 ≤5s 再兜底强杀。
      // 这一段是 cookie 落盘不变式的依赖：直接 killTree = 落盘前就把 Chromium 打死 = cookie 全丢。
      gracefulKillTree(child.pid, 'timeout')
        .catch(() => ({ graceful: false, hard: true }))
        .then(() => finish({ parsed: parseOut(stdout), timedOut: true, stderr, exitCode: null }));
    }, budget.total);
  });
}

/* ================================================================== *
 * 1.37.0 [E1] · 桶的磁盘动作
 *
 * 全部委托给 `electron/el-profile-store.js`（fs 注入、不 require electron），
 * 本文件只留 handler 与参数校验 —— 这样 ensure / 迁移 / 碰撞 / 索引损坏 四条高危逻辑
 * 才能被 vitest 直接 require 单测（队长 2026-11-30 补充要求）。
 * ================================================================== */

const { ensureBucket, clearBuckets } = profileStore;

/**
 * S-04：审计行里只放桶 hash（整根清理没有单一 hash → 空串；**绝不放路径**）。
 * @param {any} raw 原始入参（可能带 bucket.hash）
 * @param {any} cleared store 的回执（path 已脱敏，能反推 p-<hash>）
 */
function auditHashOf(raw, cleared) {
  const b = raw && raw.bucket && typeof raw.bucket === 'object' ? raw.bucket : null;
  if (b && typeof b.hash === 'string' && b.hash) return String(b.hash).toLowerCase();
  const hit = /p-([0-9a-f]{16})/.exec(String((cleared && cleared.path) || ''));
  return hit ? hit[1] : '';
}

/**
 * 1.39 / S2.1：只清 `<dataDir>/el-hit-profile`（点验 profile），不碰工作目录里的 .pm-profile。
 * 包含性校验 + basename 双保险；符号链接拒绝；先经 owner 关掉点验会话再删。
 */
async function clearHitProfile(dataDir) {
  const dir = hitProfileDirOf(dataDir);
  if (!dir || !isInsideHitProfile(dataDir, dir) || path.basename(dir) !== 'el-hit-profile') {
    return { ok: false, code: 'outside', error: ERR.profileOutside };
  }
  let st = null;
  try { st = fs.lstatSync(dir); } catch { st = null; }
  if (!st) return { ok: true, removed: false };
  if (st.isSymbolicLink()) return { ok: false, code: 'symlink', error: ERR.symlinkRefused };
  if (!st.isDirectory()) return { ok: false, code: 'outside', error: ERR.profileOutside };
  try {
    await browserSessionOwner.stop('hit', 'profile-clear');
  } catch {
    /* 会话关不掉也继续删目录（owner 内部已聚合原因） */
  }
  try {
    fs.rmSync(dir, { recursive: true, force: false });
    return { ok: true, removed: true };
  } catch {
    return { ok: false, code: 'internal', error: ERR.internal };
  }
}

/** 体检/试跑的日志只打结构化键（**不打 origin 明文、不打绝对路径**，契约 §4.2 / hit-args 口径） */
function logAuth(hash, verdict, ms, detail) {
  try {
    const line = { hash, verdict, ms: Number.isFinite(ms) ? ms : 0 };
    // S-02：日志只留归纳后的一句话，且必须再抹一次 ?query / #hash（summarizeChildError 已含，兜底分支也过一遍）
    if (detail) line.detail = summarizeChildError(String(detail)) || redactUrlInText(String(detail)).slice(0, 200);
    console.log(`[el-auth] ${JSON.stringify(line)}`);
  } catch { /* 日志自己失败不影响回执 */ }
}

/**
 * 1.39.0（④-13e）：脚本 `channel` 必须与「浏览器灯」同源。
 *
 * 灯用的是 `findBrowser('chrome') || findBrowser('msedge')`（下面 :718），
 * 但两段脚本的 `channel` 曾经**写死 `'chrome'`** —— 只装 Edge 的机器上灯是绿的、
 * 脚本必然 `launch` 失败（`unknown/browser-launch-failed`），伪装成「体检一直失败」。
 *
 * 返回值交给 `PM_EL_CHANNEL`；空字符串表示「两个都没有」，此时脚本会用 Playwright 自带 chromium
 * （灯那一侧已经把 envMissing=browser 报掉了，不会走到起进程）。
 */
function resolveChannel() {
  try {
    if (findBrowser('chrome')) return 'chrome';
    if (findBrowser('msedge')) return 'msedge';
  } catch { /* 探测失败 → 交给脚本默认值 */ }
  return '';
}

/**
 * @param {{ getMainWindow: () => any }} deps
 */
function registerElementIpc(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const getWindow = () => (typeof d.getMainWindow === 'function' ? d.getMainWindow() : null);
  // 1.39.0（评审 AR2-01 补充）：锁定态不许起录制。与 ipc-hit 的 isUnlocked 同一写法（main.js 注入）。
  // fail-closed：没注入 / 抛错一律当未解锁（宁可让用户先解锁，也不在状态未知时起外部浏览器进程）。
  const isUnlocked = () => (typeof d.isUnlocked === 'function' ? d.isUnlocked() === true : false);
  // 1.39 / S2.1：所有会碰登录态 / 起外部浏览器的通道统一 fail-closed（与 codegen-start:979 同款）。
  const lockedReply = () => ({ success: false, code: 'locked', error: '密码库未解锁：请先解锁后再操作' });
  /** 锁定态数据目录：由 main 注入（userData）；只有它下面的 el-hit-profile 才允许 scope:'hit' 清理 */
  const dataDir = String(d.dataDir || '');

  // ---------------- el:deps（只读 · 两盏灯） ----------------
  ipcMain.handle('el:deps', async (_event, input) => {
    try {
      const workDir = String((input && input.dir) || '').trim();
      if (!workDir) return { success: false, error: ERR.emptyDir };
      if (!fs.existsSync(workDir)) return { success: false, error: ERR.dirMissing };
      const nodeExe = which('node');
      const pw = probePlaywright(nodeExe, workDir);
      const data = buildDeps({
        workDir,
        nodePath: nodeExe || null,
        playwrightOk: pw.ok,
        playwrightLocal: pw.local === true,
        playwrightDetail: pw.detail,
      });
      const dep = checkDeps([workDir]);
      return { success: true, data: { ...data, ...(dep.ok ? {} : { depsHint: dep.hint }) } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // ---------------- el:pick-dir（选 Playwright 工作目录） ----------------
  ipcMain.handle('el:pick-dir', async () => {
    try {
      const r = await dialog.showOpenDialog(getWindow(), {
        title: '选择 Playwright 工作目录（需已安装 playwright 包）',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (r.canceled || !r.filePaths || !r.filePaths[0]) return { success: false, data: null };
      return { success: true, data: r.filePaths[0] };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // ---------------- el:profile-clear（唯一会删目录的通道） ----------------
  ipcMain.handle('el:profile-clear', async (_event, input) => {
    if (!isUnlocked()) return lockedReply();
    const raw = input && typeof input === 'object' ? input : {};
    // 1.39 / S2.1：scope 扩为 all|pm|hit（bucket 是老兼容值）。**缺省只清 pm**，
    // 保持老行为；'all' 才同时清 pm 工作目录与点验 profile。
    const scopeRaw = raw.scope == null ? 'pm' : String(raw.scope);
    if (['all', 'pm', 'hit', 'bucket'].indexOf(scopeRaw) < 0) {
      return { success: false, code: 'bad-scope', error: '未知的清理范围：' + scopeRaw };
    }
    // 裁决：dir 仍必传（即便 scope:'hit' 的删除目标由主进程从 dataDir 算，也不开「无 dir」旁路）。
    const workDir = String(raw.dir || '').trim();
    if (!workDir) return { success: false, code: 'empty-dir', error: ERR.emptyDir };
    if (scopeRaw === 'hit') {
      const r = await clearHitProfile(dataDir);
      if (!r.ok) return { success: false, code: r.code, error: r.error };
      return { success: true, data: { cleared: true, scope: 'hit', removedBuckets: 0, removed: r.removed } };
    }

    // 红线④：调用方若仍传 target（老渲染层兼容），必须过包含性校验，且**仍不删 target**
    // S-05：来源校验 —— 拒绝 `..` 穿越 / 文件系统根 / basename 不符（只删「本域」的 .pm-profile）
    const dirCheck = checkClearTargetDir(workDir);
    if (!dirCheck.ok) return { success: false, code: /** @type {any} */ (dirCheck).code, error: /** @type {any} */ (dirCheck).error };
    const target = raw.target != null ? String(raw.target) : '';
    if (target && !isInsideProfile(workDir, target)) {
      return { success: false, code: 'target-outside', error: ERR.profileTarget };
    }

    // 红线②：整根清理时目录名必须是 .pm-profile（真正的删除目标永远由主进程算）
    const root = profileDirOf(workDir);
    if (!root || path.basename(root) !== PROFILE_DIR_NAME) {
      return { success: false, code: 'outside', error: ERR.profileOutside };
    }

    // store 只认 bucket / all（"pm" 即老的整根 .pm-profile 清理）
    const scope = scopeRaw === 'bucket' ? 'bucket' : 'all';
    // S-05：拿不到真实目录（不存在 / 不是目录）→ 直接拒绝，避免「随手给个路径就递归删」
    let dirStat = null;
    try { dirStat = fs.statSync(workDir); } catch { dirStat = null; }
    if (!dirStat || !dirStat.isDirectory()) {
      return { success: false, code: 'dir-missing', error: ERR.dirMissing };
    }
    // S-05：整根清理时若连 .pm-profile 都没有 → 没有本域内容可删，按幂等回执返回，**一次 rmSync 都不做**
    const profileRootForClear = profileDirOf(workDir);
    if (scope === 'all' && !fs.existsSync(profileRootForClear) && scopeRaw !== 'all') {
      return { success: true, data: { cleared: true, scope: scopeRaw, removedBuckets: 0, path: maskPath(workDir, profileRootForClear) } };
    }

    // 并发：清理持**根锁**，与任何在跑的桶互斥（不许「边跑边删」，§3.8 末段）
    const lockRes = await profileLock.withRoot(workDir, async () => {
      // 红线 ①②③ 全在 store.clearBuckets 里判（目标永远由主进程算 + 恰好一层 + 名字合形态）
      const cleared = clearBuckets({ workDir, scope, bucket: raw.bucket });
      const cl = /** @type {any} */ (cleared);
      if (!cleared.ok) {
        // S-03/R5：store 的 internal 文案里带 fs 的 e.message（含真实绝对路径），**不许出界面**。
        // 对外只给固定文案；原始详情只进主进程日志（排障用）。
        if (cl.code === 'internal') {
          try { console.error('[el] 清理登录态失败：' + redactUrlInText(String(cl.error || ''))); } catch { /* 日志失败不影响回执 */ }
          return { success: false, code: 'internal', error: ERR.internal };
        }
        if (cl.code === 'symlink') {
          // S-13：拒绝删链接（删链接本身还是删目标，不该由 rmSync 的实现细节决定）
          return { success: false, code: 'symlink', error: ERR.symlinkRefused };
        }
        return { success: false, code: cl.code, error: cl.error };
      }
      // S-04：破坏性动作留痕（时间/动作/桶 hash/条目数；不含路径与明文）
      auditDestructive({ action: 'clear', hash: auditHashOf(raw, cleared), entries: cleared.removedBuckets });
      return {
        success: true,
        data: {
          cleared: true,
          scope: cleared.scope,
          removedBuckets: cleared.removedBuckets,
          path: cleared.path,
        },
      };
    });
    if (!lockRes.ok) return { success: false, code: 'busy', error: /** @type {any} */ (lockRes).error };
    if (scopeRaw === 'all' && lockRes.value && lockRes.value.success) {
      const hit = await clearHitProfile(dataDir);
      if (!hit.ok) return { success: false, code: hit.code, error: hit.error };
      lockRes.value.data.scope = 'all';
      lockRes.value.data.hitRemoved = hit.removed;
    }
    return lockRes.value;
  });

  // ---------------- el:profile-bucket（新增 · 1 条通道 2 个 op） ----------------
  ipcMain.handle('el:profile-bucket', async (_event, input) => {
    if (!isUnlocked()) return lockedReply();
    const raw = input && typeof input === 'object' ? input : {};
    // 校验顺序写死（契约 §3.6）：① dir 非空 → ② dir 存在 → ③ op 合法 → ④ origin 归一 → ⑤ alias 长度
    const workDir = String(raw.dir || '').trim();
    if (!workDir) return { success: false, code: 'empty-dir', error: ERR.emptyDir };
    let dirOk = false;
    try { dirOk = fs.existsSync(workDir); } catch { dirOk = false; }
    if (!dirOk) return { success: false, code: 'dir-missing', error: ERR.dirMissing };

    const op = String(raw.op || 'list').trim() || 'list';
    if (op !== 'list' && op !== 'ensure') return { success: false, code: 'bad-op', error: ERR.badOp(op) };

    const root = profileDirOf(workDir);
    if (!root) return { success: false, code: 'empty-dir', error: ERR.emptyDir };

    if (op === 'list') {
      // 只读：不改索引、不建目录、绝不删东西（§3.6 幂等）
      // R8：整表体积预算（10 桶最坏 ~3s 会把主进程卡住）→ 超预算回部分结果 + truncated
      const listed = profileStore.listBuckets(workDir, { budgetMs: LIST_BUDGET_MS });
      return {
        success: true,
        data: {
          root: maskPath(workDir, listed.root),
          legacyPresent: listed.legacyPresent,
          indexCorrupt: listed.indexCorrupt,
          buckets: listed.buckets,
          ...(listed.truncated ? { truncated: true } : {}),
          openSession: profileLock.openSessions(workDir),
          ...(listed.indexCorrupt ? { message: ERR.indexCorrupt } : {}),
        },
      };
    }

    // ---- op === 'ensure' ----
    const origin = originOf(String(raw.url || '').trim() || String(raw.origin || '').trim());
    if (!origin) return { success: false, code: 'bad-url', error: ERR.badUrl };
    const accountAlias = aliasOf(raw.accountAlias);
    if (accountAlias.length > ALIAS_MAX_LEN) return { success: false, code: 'long-alias', error: ERR.longAlias };
    const hash = profileStore.bucketHashOf(origin, accountAlias);
    // ⑥ 桶目录形态自检（hash 派生结果必须长得像一个桶目录名）
    if (!bucketDirNameOf(hash)) return { success: false, code: 'internal', error: ERR.internal };

    // 幂等：同一 key 永远同 hash / 同目录 / created:false；唯一副作用是 lastUsedAt 刷新
    const lockRes = await profileLock.withBucket(workDir, hash, async () => {
      const ensured = ensureBucket({ workDir, origin, accountAlias, hash, migrateLegacy: raw.migrateLegacy === true });
      if (!ensured.ok) return { success: false, code: /** @type {any} */ (ensured).code, error: /** @type {any} */ (ensured).error };
      return {
        success: true,
        data: {
          bucket: { hash, key: profileStore.bucketKeyOf(origin, accountAlias), origin, accountAlias },
          created: ensured.created,
          migratedLegacy: ensured.migratedLegacy,
          legacyAvailable: ensured.legacyAvailable,
          ...(ensured.message ? { message: ensured.message } : {}),
          ...(ensured.indexCorrupt ? { indexCorrupt: true } : {}),
        },
      };
    });
    if (!lockRes.ok) return { success: false, code: 'busy', error: /** @type {any} */ (lockRes).error };
    return /** @type {any} */ (lockRes).value;
  });

  // ---------------- el:trial-run（写临时 .mjs → node 跑 → 解析 → 删） ----------------
  ipcMain.handle('el:trial-run', async (_event, input) => {
    if (!isUnlocked()) return lockedReply();
    const raw = input && typeof input === 'object' ? input : {};
    const v = validateTrialArgs(raw);
    if (!v.ok) return { success: false, error: /** @type {any} */ (v).error, warnings: [] };

    const { dir: workDir, url, items, withStyle, budget } = v;
    // 1.41.2（R2-03）：校验层压出来的告警必须带下去（无告警时是 []，不是缺失）
    const warnings = warningsOf(v.warnings);
    if (!fs.existsSync(workDir)) return { success: false, code: 'dir-missing', error: ERR.dirMissing, warnings };

    const nodeExe = which('node');
    if (!nodeExe) return { success: false, error: ERR.noNode, warnings };

    // [E1] 桶推导：origin 来自 url、别名来自用户，**渲染层不传 hash**（契约 §3.7）
    const origin = originOf(url);
    if (!origin) return { success: false, code: 'bad-url', error: ERR.badUrl, warnings };
    const accountAlias = aliasOf(raw.accountAlias);
    if (accountAlias.length > ALIAS_MAX_LEN) return { success: false, code: 'long-alias', error: ERR.longAlias, warnings };
    const hash = profileStore.bucketHashOf(origin, accountAlias);

    // 并发：桶锁（忙 → 立即 busy，不排队、不静默等待）
    const lockRes = await profileLock.withBucket(workDir, hash, async () => {
      const ensured = ensureBucket({ workDir, origin, accountAlias, hash, migrateLegacy: raw.migrateLegacy === true });
      if (!ensured.ok) return { success: false, code: /** @type {any} */ (ensured).code, error: /** @type {any} */ (ensured).error };

      // PM_EL_PROFILE 改为**桶目录**（脚本侧不改，仍读环境变量）
      const profileDir = profileStore.bucketDirOf(workDir, hash);
      const bucketInfo = { hash, origin, accountAlias, created: ensured.created };
      const legacyFields = {
        bucket: bucketInfo,
        migratedLegacy: ensured.migratedLegacy,
        legacyAvailable: ensured.legacyAvailable,
        // A-09：索引损坏必须让最常用的两条通道也能感知（原来只有 op:list 回）
        ...(ensured.indexCorrupt ? { indexCorrupt: true } : {}),
        ...(ensured.indexBackup ? { indexBackup: ensured.indexBackup } : {}),
      };
      // S-04：迁移是破坏性动作（会把 legacy 目录搬走），必须留痕
      if (ensured.migratedLegacy) auditDestructive({ action: 'migrate', hash, entries: ensured.migratedEntries || 0 });

      let scriptPath = '';
      try {
        scriptPath = writeScript(workDir, buildTrialScript({ url, items, withStyle, budget }));
        const r = await runTrialScript({
          nodeExe,
          workDir,
          scriptPath,
          profileDir,
          budget,
          // 1.39.0（④-13d / ④-01）：真值走环境变量；别名与 URL 都必须真传
          url,
          alias: accountAlias,
          channel: resolveChannel(),
          source: 'trial',
        });
        const parsed = r.parsed || null;

        // 超时：把**已经跑完**的结果照回，并显式标 truncated（契约 Q4 硬约束③：不许静默丢）
        if (r.timedOut) {
          return {
            success: true,
            data: {
              // 1.39.0（评审 N3）：超时分支与成功分支**同一口径**脱敏（SSO ?code= 不许在超时路径漏出去）
              results: redactTrialResults(parsed && parsed.results),
              ms: (parsed && Number.isFinite(parsed.ms)) ? parsed.ms : budget.total,
              truncated: true,
              truncatedReason: 'timeout',
              loginRequired: !!(parsed && parsed.loginRequired),
              message: '试跑未在预算内完成（已返回完成部分），可再点一次重试',
              // 1.41.2（R2-03）：超时分支同样带 warnings（口径与成功分支一致）
              warnings,
              ...legacyFields,
            },
          };
        }

        if (!parsed) {
          // 没有哨兵行 = 子进程根本没跑起来（缺依赖、语法错、node 崩）→ 不许编结果
          const reason = summarizeChildError(r.stderr);
          // R6：失败必须带 code + 写日志（原来只有裸 message，排障只能靠猜）
          try { console.error('[el-trial] 失败 code=no-result hash=' + hash + ' detail=' + (reason || 'empty-stderr')); } catch { /* ignore */ }
          return {
            success: false,
            code: 'no-result',
            error: reason ? `试跑失败：${redactUrlInText(reason)}` : '试跑失败：没有拿到结果（检查工作目录里是否装了 playwright）',
            warnings,
            ...legacyFields,
          };
        }

        if (parsed.error) {
          try { console.error('[el-trial] 失败 code=script-error hash=' + hash); } catch { /* ignore */ }
          return { success: false, code: 'script-error', error: `试跑失败：${redactUrlInText(String(parsed.error)).slice(0, 300)}`, warnings, ...legacyFields };
        }

        const loginRequired = !!parsed.loginRequired;
        return {
          success: true,
          data: {
            results: redactTrialResults(parsed.results),
            ms: Number.isFinite(parsed.ms) ? parsed.ms : 0,
            loginRequired,
            // 1.39.0（评审 R2）：登录态存档异常要**用户可见**（不加出参字段，只并在既有 message 上）。
            // 影子判据：scriptError 由脚本文本的 restoreCookies 失败写入；它不改变登录态结论，
            // 只提示「这次结果可能没带上登录态」——④ 复发时这就是第一现场。
            ...(loginRequired
              ? { message: '页面需要登录：请在弹出的窗口里登录后点「重试」' }
              : (ensured.message ? { message: ensured.message } : {})),
            ...(parsed.scriptError ? { stateDegraded: String(parsed.scriptError).slice(0, 120) } : {}),
            // 1.41.2（K-04 / R2-03 / A-05）：**固定字段名 `warnings: string[]`**，无告警时是 `[]`
            warnings,
            ...legacyFields,
          },
        };
      } catch (e) {
        try { console.error('[el-trial] 失败 code=internal hash=' + hash + ' detail=' + redactUrlInText(String((e && e.message) || e))); } catch { /* ignore */ }
        return { success: false, code: 'internal', error: redactUrlInText(String((e && e.message) || e)), warnings, ...legacyFields };
      } finally {
        if (scriptPath) { try { fs.rmSync(scriptPath, { force: true }); } catch { /* 删不掉也不影响本次结果 */ } }
      }
    }, 'trial');

    if (!lockRes.ok) return { success: false, code: 'busy', error: /** @type {any} */ (lockRes).error, warnings };
    return lockRes.value;
  });

  // ---------------- el:auth-check（新增 · 登录态体检，四态 verdict） ----------------
  ipcMain.handle('el:auth-check', async (_event, input) => {
    if (!isUnlocked()) return lockedReply();
    const raw = input && typeof input === 'object' ? input : {};
    const dirRaw = String(raw.dir || '').trim();
    if (!dirRaw) return { success: false, code: ERR_AUTH.badArgs, error: ERR.emptyDir };
    let dirExists = false;
    try { dirExists = fs.existsSync(dirRaw); } catch { dirExists = false; }
    const v = validateAuthCheckArgs(Object.assign({}, raw, { dirExists }));
    if (!v.ok) return { success: false, code: ERR_AUTH.badArgs, error: /** @type {any} */ (v).error, warnings: [] };
    /**
     * 1.41.2（A-05 / R2-03）：体检通道也要把 `warnings` 带到渲染层。
     * `validateAuthCheckArgs` 只回归一后的 `criterion` / `logoutCriterion`（`value`），
     * `normalizeAuthCriterion` 压的那条 testid 形似告警在归一过程中被丢掉了，
     * 所以这里用**同一个纯函数**补齐 —— 字段名与试跑/点验一致，无告警时是 `[]`。
     */
    const warnings = warningsOf(criterionWarningsOf(raw));

    const workDir = v.dir;
    const origin = originOf(v.url) || originOf(v.origin);
    if (!origin) return { success: false, code: ERR_AUTH.badArgs, error: ERR.badUrl };
    // 桶键与 hash 由 store 算（§2.3-1：crypto 不在纯函数层），与索引里的那套同源
    const hash = profileStore.bucketHashOf(origin, v.accountAlias);

    const startedAt = Date.now();
    const nodeExe = which('node');
    const pw = nodeExe ? probePlaywright(nodeExe, workDir) : { ok: false };
    let browserExe = null;
    try { browserExe = findBrowser('chrome') || findBrowser('msedge'); } catch { browserExe = null; }
    // 1.39.0（④-13e）：同一份探测结果决定 channel —— 灯绿 = channel 一定能用
    const channel = resolveChannel();
    const shell = {
      node: !!nodeExe,
      playwright: pw.ok === true,
      workDir: dirExists,
      browser: !!browserExe,
    };
    // 第 0 层：环境缺项 → env-missing，且**一次子进程都不起**（Q7：这是「探测期」结论）
    const envMissing = !shell.node ? 'node' : (!shell.playwright ? 'playwright' : (!shell.browser ? 'browser' : ''));

    const bucketInfo = { hash, origin, accountAlias: v.accountAlias, created: false };
    const respond = (decided, extra) => {
      // S-01/A-02：`facts.url` 是**最终地址**（含 ?code=… / #access_token=…），出参前必须脱敏；
      // 顶层 url 也用同一份（final url 优先），否则界面里两个 url 不一致。
      const rawFacts = extra && extra.facts ? extra.facts : authFactsOf(null);
      const facts = sanitizeAuthFacts(rawFacts);
      return {
        success: true,
        data: {
          verdict: decided.verdict,
          reason: decided.reason,
          message: decided.message,
          bucket: bucketInfo,
          shell,
          // 已脱敏（url 去 query/hash；错误原文去 ?…#…）——与 src/types.ts 的声明一致
          facts,
          url: facts.url || maskUrl(v.url),
          ms: Date.now() - startedAt,
          budget: v.budget,
          ...(decided.truncated ? { truncated: true, truncatedReason: decided.truncatedReason } : {}),
          // A-09：索引损坏/已另存也随体检回执透出（原来只有 op:list 有）
          ...(extra && extra.indexCorrupt ? { indexCorrupt: true } : {}),
          ...(extra && extra.indexBackup ? { indexBackup: extra.indexBackup } : {}),
          // 1.41.2（A-05）：固定字段名 `warnings: string[]`，无告警时是 `[]`（与试跑/点验同口径）
          warnings,
        },
      };
    };

    if (envMissing) {
      logAuth(hash, 'env-missing', 0, envMissing);
      return respond(verdictFromProbe(null, { envMissing }));
    }

    // 第 1 层：桶。`createBucket:false` 且桶不存在 = 没有登录态（Q2：logged-out，不许 unknown，也不建目录）
    const bucketDir = profileStore.bucketDirOf(workDir, hash);
    let bucketExistsOnDisk = false;
    try { bucketExistsOnDisk = !!bucketDir && fs.existsSync(bucketDir); } catch { bucketExistsOnDisk = false; }
    if (!v.createBucket && !bucketExistsOnDisk) {
      logAuth(hash, 'logged-out', Date.now() - startedAt, 'bucket-missing');
      return respond(verdictFromProbe(null, { bucketMissing: true }));
    }

    const lockRes = await profileLock.withBucket(workDir, hash, async () => {
      const ensured = ensureBucket({
        workDir,
        origin,
        accountAlias: v.accountAlias,
        hash,
        migrateLegacy: v.migrateLegacy,
      });
      if (!ensured.ok) {
        // 桶层失败（碰撞 / 显式迁移失败）→ 走 success:false，**不编 verdict**
        // R7：内部码（hash-collision / legacy-exists / legacy-missing / legacy-move-failed）
        // 一律收敛到契约 §4.2 的封闭集；内部码与原文只进日志。
        const outCode = authErrorCode(/** @type {any} */ (ensured).code);
        if (outCode === 'internal') {
          try { console.error('[el-auth] 桶层失败 code=' + String(/** @type {any} */ (ensured).code || '') + '：' + redactUrlInText(String(/** @type {any} */ (ensured).error || ''))); } catch { /* 日志失败不影响回执 */ }
          return { success: false, code: 'internal', error: ERR.internal };
        }
        return { success: false, code: outCode, error: /** @type {any} */ (ensured).error || ERR.internal, warnings };
      }
      bucketInfo.created = ensured.created === true;
      if (ensured.migratedLegacy) auditDestructive({ action: 'migrate', hash, entries: ensured.migratedEntries || 0 });

      let scriptPath = '';
      try {
        scriptPath = writeScript(workDir, buildAuthCheckScript({
          url: v.url,
          budget: v.budget,
          criterion: /** @type {any} */ (v.criterion),
          logoutCriterion: /** @type {any} */ (v.logoutCriterion),
        }));
        const r = await runTrialScript({
          nodeExe,
          workDir,
          scriptPath,
          profileDir: profileStore.bucketDirOf(workDir, hash),
          budget: v.budget,
          parse: parseAuthOutput,
          // 1.39.0（④-13d / ④-13e）：SSO 回调带 ?code= 时必须用真值；channel 与浏览器灯同源
          url: v.url,
          alias: v.accountAlias,
          channel,
          source: 'auth',
        });
        const parsed = r.parsed || null;
        const timedOut = r.timedOut === true;

        // 裁决 M6：脚本只报事实，四态全由纯函数求值（这里没有任何「if 已登录」判断）
        const decided = verdictFromProbe(parsed, { timedOut });
        const facts = authFactsOf(parsed);
        const ms = facts.ms == null ? (Date.now() - startedAt) : facts.ms;
        logAuth(hash, decided.verdict, ms, (parsed && parsed.error) || r.stderr);
        return respond(decided, {
          facts,
          // A-09：体检回执也能看到索引状态（原来只有 op:list 有）
          ...(ensured.indexCorrupt ? { indexCorrupt: true } : {}),
          ...(ensured.indexBackup ? { indexBackup: ensured.indexBackup } : {}),
        });
      } catch (e) {
        logAuth(hash, 'error', Date.now() - startedAt, e);
        return { success: false, code: ERR_AUTH.internal, error: ERR.internal };
      } finally {
        if (scriptPath) { try { fs.rmSync(scriptPath, { force: true }); } catch { /* 删不掉不影响判定 */ } }
      }
    }, 'auth');

    if (!lockRes.ok) return { success: false, code: ERR_AUTH.busy, error: /** @type {any} */ (lockRes).error };
    return lockRes.value;
  });

  /* ================================================================== *
   * 1.39.0 · ③「录制」三通道（`el:codegen-start` / `-status` / `-stop`）
   *
   * 契约 §3：**立即返回 + 轮询**（D1），不做「阻塞到录制结束」的单条 invoke ——
   * codegen 是外部交互进程（用户手动关窗才结束），阻塞式没有取消语义、也分不清
   * 「正在录制」与「handler 挂死」，渲染层刷新还会留幽灵进程。
   *
   * 纯逻辑（白名单入参 / 产物路径 / CLI 解析 / 状态机）全在 `electron/codegen-args.js`，
   * 这里只做进程编排、并发与回执。
   * ================================================================== */

  // ---------------- el:codegen-start ----------------
  ipcMain.handle('el:codegen-start', async (_event, input) => {
    // 1.39.0（评审 AR2-01 补充）：**第一步**就是解锁门槛（早于探 node / 解析 CLI / spawn）——
    // 锁定态起录制 = 在「库已锁」的前提下仍放出一个带登录态、不受主窗口控制的外部浏览器。
    const gate = codegenStartGate({ isUnlocked });
    if (!gate.ok) {
      try { console.error('[el-codegen] 拒绝启动：locked'); } catch { /* ignore */ }
      return { success: false, code: /** @type {any} */ (gate).code, error: /** @type {any} */ (gate).error };
    }
    const v = validateCodegenStart(input);
    if (!v.ok) return { success: false, code: /** @type {any} */ (v).code, error: /** @type {any} */ (v).error };

    // ⚠️ 1.48（§3.4 · arch P2）：`no-node` 判定**下移**到 node 两级候选失败之后 ——
    // 只装 Java+m2、无 node 的机器必须能走到 jar 级（恰是 A1 要解决的人群）。
    // 所以这里**不再** `if (!nodeExe) return no-node`；nodeExe 为空只表示 node 两级不可用，jar 仍可能起。
    const nodeExe = which('node');

    const origin = originOf(v.url);
    if (!origin) return { success: false, code: CODEGEN_ERR.badUrl, error: CODEGEN_ERR_TEXT[CODEGEN_ERR.badUrl] };
    // 1.40 ADR-5 ②：桶键必须与试跑/体检**同源**（都用 accountAlias）。
    // 1.39 这里用的是空别名 `bucketHashOf(origin, '')` —— 别名非空时录制与试跑拿到
    // **两把不同的锁**，互斥失效 → 两个 Chrome 并行打开同一个 user-data-dir
    // （实测 M-6：直接失败 / profile 损坏）。这是 R1 的隐藏前置缺陷。
    //
    // 落地边界（裁决 S1-1 的 ④ 段）：`accountAlias` 是**纯计算入参**，只喂给 bucketHashOf。
    // 它不进 spawn 参数（buildCodegenArgs 的入参里没有它）、不进日志（只打 hash 与 runId）、
    // 不进产物、不进 vault、不进 IPC 回执。
    const accountAlias = v.accountAlias || '';
    const hash = profileStore.bucketHashOf(origin, accountAlias);

    const outDir = codegenOutDirOf({ workDir: v.workDir, fallbackRoot: userDataDir(), isDir: isRealDir });
    if (!outDir) return { success: false, code: CODEGEN_ERR.internal, error: ERR.internal };

    // ③-04：产物目录必须先建（codegen 自己不会 mkdir，实测「输出目录不存在 → exit 1」）
    try {
      fs.mkdirSync(outDir, { recursive: true });
    } catch (e) {
      try { console.error('[el-codegen] 产物目录创建失败：' + String((e && e.message) || e)); } catch { /* ignore */ }
      return { success: false, code: CODEGEN_ERR.internal, error: ERR.internal };
    }

    // ③-11（D1）：同桶不可并行 —— 忙则**立即** busy，不排队、不静默等待
    const rootForLock = v.workDir && isRealDir(v.workDir) ? v.workDir : outDir;
    if (profileLock.isBusy(rootForLock, hash)) {
      return { success: false, code: CODEGEN_ERR.busy, error: CODEGEN_ERR_TEXT[CODEGEN_ERR.busy] };
    }

    // 1.40 ADR-5 ①：录制复用**桶 profile**（与试跑/体检同一个 user-data-dir）。
    // 桶目录必须存在，否则 codegen 会在一个空目录里起一个全新 profile（登录态不通）。
    // 这里用与试跑/体检同一个 ensureBucket（唯一建桶处），保证索引与磁盘一致。
    //
    // ⚠️ 顺序：`ensureBucket` 会写索引，契约 §3.5 要求**调用方已持有该桶的锁**。
    // 所以先占锁（下面的 withBucket 是同步执行到第一个 await 之前，无竞态窗口），
    // 再 ensure；ensure 失败要**释放锁**再返回，否则这把锁会泄漏到进程退出。
    const profileDir = profileStore.bucketDirOf(rootForLock, hash);
    if (!profileDir) return { success: false, code: CODEGEN_ERR.internal, error: ERR.internal };

    const runId = crypto.randomUUID();
    // ⚠️ 必须是 `let`：下面 ACL 兜底分支会把产物挪到 userData 私有目录并改写这个变量
    // （1.43.0 真机探针抓到：原来写成 `const`，兜底分支一执行就 `TypeError: Assignment to
    //   constant variable`，被 IPC 包成「el:codegen-start 调用失败」—— 用户看到的是
    //   「点了录制，窗口没出来，也没报错」。凡是 ACL 收紧失败的机器都必踩，不是概率问题。）
    let outputPath = path.join(outDir, codegenFileName());
    // ③-04：写盘 flag 'wx' 预留文件名（已存在即抛，防 TOCTOU 预置同名文件）
    try {
      fs.writeFileSync(outputPath, '', { encoding: 'utf8', flag: 'wx' });
    } catch (e) {
      try { console.error('[el-codegen] 产物占名失败 code=' + String((e && e.code) || '') ); } catch { /* ignore */ }
      return { success: false, code: CODEGEN_ERR.internal, error: ERR.internal };
    }
    // 评审 S-02：产物含录制期间的真实键入值 → 立刻把 ACL 收到「仅本人」。
    // 1.39 / S2.1：收紧失败（含 USERNAME 空且 os.userInfo() 兜底仍失败）→ 挪到 userData 私有目录；
    // 连挪也失败就标记 aclBlocked，el:codegen-read 直接拒读，并把 code 回给 UI 告警。
    let aclCode = '';
    let aclBlocked = false;
    if (!tightenCodegenFileAcl(outputPath)) {
      const fb = fallbackPrivateArtifact(runId, outputPath);
      aclCode = fb.code || 'codegen-acl-blocked';
      aclBlocked = !fb.ok;
      if (fb.ok && fb.file) outputPath = fb.file;
      try { console.error('[el-codegen] ACL 兜底 code=' + aclCode); } catch { /* ignore */ }
    }

    // 1.43.0（A1）：本次会话的落盘日志（`<userData>/codegen/codegen.log`）。
    // 句柄在 start 时算一次，settle 失败时把同一个路径回给界面（「打开日志目录」直接定位）。
    const codegenLogPath = codegenLogPathOf(userDataDir());

    const session = {
      runId,
      outputPath,
      aclCode,
      aclBlocked,
      root: rootForLock,
      hash,
      // 1.40 ADR-5 ③：快照要写进这个桶的 .pm-state.json（settle 里用）
      profileDir,
      child: null,
      state: 'running',
      error: '',
      exitCode: null,
      cancelled: false,
      timedOut: false,
      startedAt: Date.now(),
      timer: null,
      releaseLock: null,
      // 1.43.0（A1）：诊断三件 —— 日志文件、内存里的尾部、失败对象（只在 failed 时填）
      logPath: codegenLogPath,
      logTail: '',
      elapsedMs: 0,
      failure: null,
    };

    // 占锁：**整段会话生命周期**持锁（不做「起完就释放」—— 那会让第二个 Chrome 用同一个 user-data-dir）。
    // 注意 withBucket 的 async 前缀是同步执行到第一个 await 之前，所以 isBusy 与这里的占锁之间没有竞态窗口。
    codegenSessions.set(runId, session);
    codegenActiveRunId = runId;
    profileLock
      .withBucket(rootForLock, hash, () => new Promise((resolve) => { session.releaseLock = resolve; }), 'codegen')
      .catch(() => { /* 占锁失败（理论被 isBusy 挡住）→ 不阻塞会话：子进程已经起了，按状态回报 */ });

    const releaseCodegenLock = () => {
      const rel = session.releaseLock;
      session.releaseLock = null;
      if (typeof rel === 'function') { try { rel(); } catch { /* ignore */ } }
    };

    // 1.40 ADR-5 ①：桶必须在**持锁之后**准备（`ensureBucket` 会写索引，契约 §3.5 要求
    // 调用方已持有该桶的锁）。失败要释放锁再返回，否则这把锁会泄漏到进程退出。
    const ensured = ensureBucket({ workDir: rootForLock, origin, accountAlias, hash, migrateLegacy: false });
    if (!ensured.ok) {
      try { console.error('[el-codegen] 桶准备失败 code=' + String(/** @type {any} */ (ensured).code || '') + ' hash=' + hash); } catch { /* ignore */ }
      session.state = 'failed';
      session.error = ERR.internal;
      codegenActiveRunId = '';
      releaseCodegenLock();
      trimCodegenSessions();
      return { success: false, code: CODEGEN_ERR.internal, error: ERR.internal };
    }

    // ================= 1.48 引擎三级回退 + channel 顺序回退 + plain 兜底（§3 / §4） =================
    // 候选构造：node-local → node-global → jar（jar 依赖 javaExe，不依赖 node；§3.4）
    const existsFn = (p) => { try { return fs.existsSync(p) === true; } catch { return false; } };
    const candidates = resolveRecorderCandidates({
      workDir: v.workDir || outDir,
      home: homeDirOf(),
      javaExe: resolveJavaExe(deps),
      projectDir: projectDirOf(deps),
      exists: existsFn,
      readFile: (p, enc) => /** @type {string} */ (/** @type {any} */ (fs.readFileSync(p, /** @type {any} */ (enc || 'utf8')))),
      readdir: (p) => { try { return fs.readdirSync(p); } catch { return []; } },
      resolve: (id, opts) => require.resolve(id, opts),
      globalRoot: npmGlobalRoot(),
    });
    const prefer = channelPreferOf(deps);
    const channelOrder = channelOrderOf(prefer, hasBrowserFn);

    let stderr = '';

    // 每个候选级的一次 spawn 尝试：起进程 → 等宽限期。
    //   宽限期内退出（不论 exit code）→ 该 attempt fail（子进程句柄丢弃，owner 注销）；
    //   过了宽限期仍在跑 → alive（保留 child，作为胜出子进程，由下面的 handler 接管）。
    // 返回 `{verdict:'alive'|'fail', child, exitCode, elapsedMs, failedChild?}`。
    const spawnAttempt = (cand, channel) => new Promise((resolve) => {
      const graceMs = graceMsByVia(cand.via);
      // 组装可执行 + argv（node 走 node <cli.js>；jar 走 java -cp <jar> com.microsoft.playwright.CLI …）
      const codegenArgv = buildCodegenArgs({
        cliPath: cand.via === 'jar' ? 'com.microsoft.playwright.CLI' : cand.cliPath,
        channel,
        outputPath,
        url: v.url,
        profileDir,
      });
      let exe;
      let argv;
      if (cand.via === 'jar') {
        // java -Dfile.encoding=UTF-8 -cp <jar-cp> com.microsoft.playwright.CLI codegen …（直接起 JVM）
        exe = resolveJavaExe(deps);
        argv = ['-Dfile.encoding=UTF-8', '-cp', cand.jarClasspath, ...codegenArgv];
      } else {
        exe = nodeExe;
        argv = codegenArgv;
      }
      // §5.4 / R-09：plain（node.exe/java.exe，shell:false + argv 数组直起）**不拦 URL 里的 & %**
      //   —— 它们只是 argv 元素、不经任何 shell，非注入面（修 R-09 误拦）。
      //   仅当 buildSpawnInvocation 命中 .cmd/.bat（经 cmd.exe /d /s /c 直拼一条命令行）时，
      //   才用 assertNoCmdMeta 校验 cmd 分隔符（& | ^ < > " %）——那才是真正的注入面，不放宽防护。
      //   buildSpawnInvocation 只调一次（单次包装，.cmd 保留 windowsVerbatimArguments:true）。
      const inv = buildSpawnInvocation(exe, argv);
      let settled = false;
      let graceTimer = null;
      let attemptChild = null;
      if (inv.windowsVerbatimArguments) {
        const meta = assertNoCmdMeta([exe, ...argv, String(v.url || '')]);
        if (!meta.ok) {
          try { console.error('[el-codegen] .cmd 参数含 cmd 元字符，拒绝 spawn via=' + cand.via + ' char=' + /** @type {any} */ (meta).char); } catch { /* ignore */ }
          settled = true;
          resolve({ verdict: 'fail', child: null, exitCode: null, elapsedMs: 0 });
          return;
        }
      }
      const spawnOpts = {
        cwd: v.workDir && isRealDir(v.workDir) ? v.workDir : outDir,
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      };
      if (inv.windowsVerbatimArguments) spawnOpts.windowsVerbatimArguments = true;

      const startedAt = Date.now();
      // C-05：用「共享 cell」承接该 attempt 的全部输出（含 startup 后到胜出重绑之间的输出），
      // 胜出后把这个 cell 原样移交，不丢窗口内输出。
      const stderrCell = { text: '' };
      const finishFail = (exitCode) => {
        if (settled) return;
        settled = true;
        if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
        // 换级：临时子进程句柄丢弃、从 owner 注销，不残留（§8）
        if (attemptChild && Number(attemptChild.pid) > 0) { try { killTree(attemptChild.pid); } catch { /* ignore */ } }
        // A-06：[engine] 行 kind 取**真实归类**（单级 classify，不含 no-recorder），不再写死 quick-exit。
        const classify = classifyCodegenSpawnFailure({
          exitCode: typeof exitCode === 'number' ? exitCode : null,
          signal: null,
          tail: stderrCell.text,
          elapsedMs: Date.now() - startedAt,
          hasOutput: false,
        });
        try { console.error(formatEngineLogLine({ via: cand.via, phase: 'exit', exitCode, elapsedMs: Date.now() - startedAt, kind: classify.kind })); } catch { /* ignore */ }
        resolve({ verdict: 'fail', child: null, exitCode: typeof exitCode === 'number' ? exitCode : null, elapsedMs: Date.now() - startedAt });
      };
      try {
        attemptChild = spawn(inv.file, inv.args, /** @type {any} */ (spawnOpts));
      } catch (e) {
        // spawn 本身抛（命令行过长/权限）：该候选级 fail；若所有候选都这样由上层聚合
        try { stderrCell.text += String((e && e.message) || e); } catch { /* ignore */ }
        try { console.error(formatEngineLogLine({ via: cand.via, phase: 'spawn', exitCode: -1, elapsedMs: 0, kind: 'quick-exit' })); } catch { /* ignore */ }
        settled = true;
        resolve({ verdict: 'fail', child: null, exitCode: null, elapsedMs: 0 });
        return;
      }
      // 临时输出收集（失败分支要留 tail 供 classify 用；胜出后由 handler 接管并从同一 cell 续收，不丢窗口输出）
      const appendCell = (s) => { stderrCell.text += String(s); if (stderrCell.text.length > LOG_TAIL_CAP) stderrCell.text = stderrCell.text.slice(-LOG_TAIL_CAP); };
      const tmpOut = (d) => appendCell(d);
      const tmpErr = (d) => appendCell(d);
      /** @type {any} */ (attemptChild).stdout.on('data', tmpOut);
      /** @type {any} */ (attemptChild).stderr.on('data', tmpErr);
      const onErr = (e) => { try { appendCell(String((e && e.message) || e)); } catch { /* ignore */ } finishFail(null); };
      const onClose = (code) => finishFail(code);
      attemptChild.on('error', onErr);
      attemptChild.on('close', onClose);
      graceTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (graceTimer) { graceTimer = null; }
        try { console.error(formatEngineLogLine({ via: cand.via, phase: 'spawn', exitCode: -1, elapsedMs: Date.now() - startedAt, kind: 'no-output' })); } catch { /* ignore */ }
        // C-06：alive 后显式摘除 close/error 监听（不再归 finishFail 管），把「胜出后不再被杀」写成物证。
        try { attemptChild.removeListener('error', onErr); } catch { /* ignore */ }
        try { attemptChild.removeListener('close', onClose); } catch { /* ignore */ }
        // C-05：把「共享 cell」原样移交，胜出后由 handler 从同一容器续收，不丢 startup 后输出。
        resolve({ verdict: 'alive', child: attemptChild, exitCode: null, elapsedMs: Date.now() - startedAt, stderrCell, tmpOut, tmpErr, attemptChildRef: attemptChild });
      }, graceMs);
      if (graceTimer && typeof graceTimer.unref === 'function') graceTimer.unref();
    });

    // 每个候选的 probe：先按 channel 顺序试，全败再 plain（不带 channel）兜底（§4.3）。
    // 为了把「胜出的 child」从 pickEngine 的 probe 里带出来，用外部引用接住最近一次 alive 的 child。
    let chosenChannel = '';
    const winRef = { child: null, lastAlive: null, stderrBin: '', stderrCell: null, tmpOut: null, tmpErr: null, tmpChild: null };
    const engineRes = await pickEngine(candidates, async (cand) => {
      // 逐 channel 尝试 + plain 兜底全走纯函数 pickChannel（C-03：plain 也进可测面）。
      const res = await pickChannel(
        channelOrder,
        async (ch) => {
          const r = await spawnAttempt(cand, ch);
          if (r.verdict === 'alive') { winRef.lastAlive = r.child; winRef.child = r.child; winRef.stderrCell = r.stderrCell; winRef.stderrBin = (r.stderrCell && r.stderrCell.text) || ''; winRef.tmpOut = r.tmpOut; winRef.tmpErr = r.tmpErr; winRef.tmpChild = r.attemptChildRef; chosenChannel = ch; }
          return r.verdict;
        },
        async () => {
          // plain 兜底：不带 --channel，退 Playwright 自带 chromium
          const r = await spawnAttempt(cand, '');
          if (r.verdict === 'alive') { winRef.lastAlive = r.child; winRef.child = r.child; winRef.stderrCell = r.stderrCell; winRef.stderrBin = (r.stderrCell && r.stderrCell.text) || ''; winRef.tmpOut = r.tmpOut; winRef.tmpErr = r.tmpErr; winRef.tmpChild = r.attemptChildRef; chosenChannel = ''; }
          return r.verdict;
        },
      );
      return res.won ? 'alive' : 'fail';
    });

    let child = winRef.child;
    let ownerHandle = null;

    if (!engineRes.won || !child) {
      // ---- 全败：按 §3.4 分流 code ----
      // node 完全缺席且 jar 不可用（连 javaExe 都没有）→ no-node；否则 → no-playwright + failure.kind='no-recorder'
      // 注意：hasJarCandidate 现在也含 jar 诊断项（javaExe 在、但 jar 不成套），故「有 java 但 jar 不通」会正确
      // 落到 no-playwright 而不是 no-node（§3.4：jar 依赖 java 不依赖 node）。
      const hasJarCandidate = candidates.some((c) => c.via === 'jar');
      session.state = 'failed';
      codegenActiveRunId = '';
      // 空候选集（连 node 源都没有、jar 也不可用）也归「有 node 或 jar 可用但全败」→ 优先 no-node 语义
      if (!nodeExe && !hasJarCandidate) {
        session.error = CODEGEN_ERR_TEXT[CODEGEN_ERR.noNode];
        try { console.error('[el-codegen] 全败 code=no-node（node 缺席且 jar 不可用）'); } catch { /* ignore */ }
        releaseCodegenLock();
        trimCodegenSessions();
        return { success: false, code: CODEGEN_ERR.noNode, error: CODEGEN_ERR_TEXT[CODEGEN_ERR.noNode] };
      }
      const agg = aggregateRecorderFailure(engineRes.results);
      session.failure = {
        kind: 'no-recorder',
        exitCode: null,
        elapsedMs: Date.now() - session.startedAt,
        text: CODEGEN_FAIL_KINDS['no-recorder'] ? CODEGEN_FAIL_KINDS['no-recorder'].text : '没找到可用的录制引擎',
        nextStep: agg.nextStep,
        tail: tailLines(session.logTail),
        logPath: session.logPath,
      };
      session.error = session.failure.text;
      try { console.error('[el-codegen] 全败 code=no-playwright kind=no-recorder'); } catch { /* ignore */ }
      releaseCodegenLock();
      trimCodegenSessions();
      return { success: false, code: CODEGEN_ERR.noPlaywright, error: CODEGEN_ERR_TEXT[CODEGEN_ERR.noPlaywright] };
    }

    // ---- 胜出：写 session.via / session.channel（§3.7：胜出后立即写）----
    session.via = String(engineRes.won.via || '');
    session.channel = chosenChannel || '';
    // 宽限期探测期间已耗掉的时间不算录制时长：从胜出这一刻重启计时（宽限期判定已在此前完成）
    session.startedAt = Date.now();
    // C-05：胜出前 startup 期输出都在 winRef.stderrBin（共享 cell），先并入内存尾部，再补一次落盘日志
    // （temp 监听只收集不落盘，胜出后由下面 capture 接管并持续落盘）。
    if (winRef.stderrBin) {
      session.logTail = String(winRef.stderrBin).slice(-LOG_TAIL_CAP);
      if (winRef.stderrBin) { try { appendCodegenLog(session.logPath, '', String(winRef.stderrBin)); } catch { /* ignore */ } }
    }
    // 摘掉胜出子进程上的临时 stdout/stderr 监听，改由下面的 captureChildOutput 统一接管（同一 cell 继续累积）。
    try { if (winRef.tmpChild && winRef.tmpOut) winRef.tmpChild.stdout.removeListener('data', winRef.tmpOut); } catch { /* ignore */ }
    try { if (winRef.tmpChild && winRef.tmpErr) winRef.tmpChild.stderr.removeListener('data', winRef.tmpErr); } catch { /* ignore */ }

    session.child = child;
    // 1.39 / S2.1：录制子进程也进统一 owner，供 el:browser-session 与 lock/quit 收尾。
    if (Number(child.pid) > 0) {
      ownerHandle = {
        child,
        pids: [Number(child.pid)],
        stop: async () => {
          session.cancelled = true;
          try { await gracefulKillTree(child.pid, 'owner-codegen'); } catch { /* ignore */ }
          await waitCodegenSettled(session, CODEGEN_STOP_BUDGET_MS - CODEGEN_GRACE_STOP_MS);
          return { stopped: true, killed: true, reason: 'owner-codegen' };
        },
        stopSync: () => { killTree(child.pid); return { success: true }; },
      };
      try { browserSessionOwner.start('codegen', ownerHandle); } catch { /* 登记失败不影响录制 */ }
    }
    // 1.43.0（A1）：会话头只写一次（runId 前 8 位 + origin；**不写完整 URL** —— 可能带 ?code=）。
    // 落盘的是子进程原文，`app.log` 那边仍然只放行 CHILD_LOG_ALLOW（两处口径各自成立，互不替代）。
    appendCodegenLog(session.logPath, `==== ${new Date().toISOString()} runId=${runId.slice(0, 8)} origin=${origin} via=${session.via} channel=${session.channel} ====`, '');
    // SEC-01 / A-01（§6 security P2）：codegen.log 收子进程**全量原文**（含 fill 键入值 / SSO ?code=），
    // 与录制产物同等敏感 → 首建后立刻把 ACL 收到「仅本人」。收紧失败**仅告警不阻断**录制（logPath 恒有值）。
    if (session.logPath) {
      try {
        if (!tightenCodegenFileAcl(session.logPath)) {
          try { console.error('[el-codegen] codegen.log ACL 收紧失败（仅告警，不阻断录制） runId=' + runId.slice(0, 8)); } catch { /* ignore */ }
        }
      } catch { /* 收紧异常不影响录制 */ }
    }
    /**
     * 1.43.0（A1）：子进程输出 → ①内存尾部（settle 时回界面，双重限长）②落盘日志（全量）。
     * 内存只留尾部：IPC 回执与 `error` 文案都不该带几十 KB 的堆栈。
     */
    const captureChildOutput = (text, isErr) => {
      const s = String(text || '');
      if (!s) return;
      session.logTail = (session.logTail + s).slice(-LOG_TAIL_CAP);
      if (isErr && stderr.length < OUTPUT_CAP) stderr += s;
      appendCodegenLog(session.logPath, '', s);
    };
    try {
      child.stdout.on('data', (d) => {
        try { console.log('[el-codegen] ' + String(d).trim().slice(0, 300)); } catch { /* ignore */ }
        captureChildOutput(String(d), false);
      });
      child.stderr.on('data', (d) => { captureChildOutput(String(d), true); });
    } catch { /* 流挂不上不影响会话 */ }

    /**
     * 收尾：算终态（③-13 / ③-08a：只产 state，不造 code），**落登录态快照**，释放锁，
     * 保留快照供 status 复查。
     *
     * 1.40 ADR-5 ③：快照必须在**释放桶锁之前**执行（否则试跑可能抢进来，用同一个
     * user-data-dir 并行打开 → 实测 M-6 直接失败）。且只在 `state ∈ {done, cancelled, timeout}`
     * 时执行 —— `failed` 说明 codegen 根本没起来，profile 里没有新登录态可导。
     * 快照失败**不改变 state**（state 语义是「录制会话怎么样了」，快照失败是另一件事）。
     */
    const settle = (ev) => {
      if (session.state !== 'running' && session.timer == null) return;
      if (session.timer) { clearTimeout(session.timer); session.timer = null; }
      const hasOutput = (() => { try { return fs.statSync(outputPath).size > 0; } catch { return false; } })();
      session.outputBytes = hasOutput ? (() => { try { return fs.statSync(outputPath).size; } catch { return 0; } })() : 0;
      // 1.43.0（A1）：耗时是「秒退」判定的唯一依据（见 CODEGEN_START_GRACE_MS）
      const elapsedMs = Math.max(0, Date.now() - session.startedAt);
      session.elapsedMs = elapsedMs;
      session.state = codegenStateOf(Object.assign({}, ev, { hasOutput, elapsedMs }));
      session.exitCode = ev && ev.exitCode != null ? ev.exitCode : null;
      // 1.43.0（A1）：失败时给**可诊断**的一条 —— 类型 + 退出码 + 耗时 + 日志尾部 + 可照做的下一步。
      // 只在 failed 时算：done / cancelled / timeout 的 error 口径（③-03 一句话）保持 1.42 原样。
      if (session.state === 'failed') {
        const verdict = classifyCodegenSpawnFailure({
          exitCode: session.exitCode,
          signal: ev && ev.signal ? ev.signal : null,
          tail: session.logTail,
          elapsedMs,
          hasOutput,
        });
        session.failure = {
          kind: verdict.kind,
          exitCode: verdict.exitCode,
          elapsedMs,
          text: verdict.text,
          nextStep: verdict.nextStep,
          tail: tailLines(session.logTail),
          logPath: session.logPath,
        };
        session.error = verdict.text;
      }
      if (session.state !== 'done' && !session.error) session.error = summarizeChildError(stderr) || CODEGEN_ERR_TEXT[CODEGEN_ERR.spawnFailed];
      if (codegenActiveRunId === runId) codegenActiveRunId = '';
      if (ownerHandle) {
        try { browserSessionOwner.finish('codegen', ownerHandle); } catch { /* ignore */ }
      }
      try { console.error('[el-codegen] state=' + session.state + ' runId=' + runId.slice(0, 8) + ' bytes=' + session.outputBytes + ' ms=' + elapsedMs); } catch { /* ignore */ }
      // 1.43.0（A1）：收尾写一行结论到落盘日志（时间线对齐用；不含产物内容）
      appendCodegenLog(session.logPath, '', `==== 结束 state=${session.state} exit=${session.exitCode} ms=${elapsedMs} bytes=${session.outputBytes} ====\n`);
      // 1.40 ADR-5 ③：先落快照，**再**释放锁（顺序反了 = 试跑可能抢进来并行打开同一个 profile）
      const needSnapshot = session.state === 'done' || session.state === 'cancelled' || session.state === 'timeout';
      if (!needSnapshot) {
        releaseCodegenLock();
        trimCodegenSessions();
        return;
      }
      snapshotLoginState({ profileDir, nodeExe })
        .catch(() => false)
        .then((ok) => {
          try { console.error('[el-state] snapshot ' + (ok ? 'ok' : 'failed') + ' runId=' + runId.slice(0, 8)); } catch { /* ignore */ }
          releaseCodegenLock();
          trimCodegenSessions();
        });
    };

    child.on('close', (code) => settle({ exitCode: code, cancelled: session.cancelled, timedOut: session.timedOut }));
    child.on('error', (e) => {
      session.error = summarizeChildError(String((e && e.message) || e));
      settle({ exitCode: null, cancelled: session.cancelled, timedOut: session.timedOut });
    });

    // ③-13：预算到点走**同一套优雅四步** → state:'timeout'（不是 code）
    session.timer = setTimeout(() => {
      session.timedOut = true;
      try { console.error('[el-codegen] timeout runId=' + runId.slice(0, 8)); } catch { /* ignore */ }
      gracefulKillTree(child.pid, 'codegen-timeout')
        .catch(() => ({ graceful: false, hard: true }))
        .then(() => settle({ exitCode: null, cancelled: session.cancelled, timedOut: true }));
    }, CODEGEN_BUDGET.total);
    if (session.timer && typeof session.timer.unref === 'function') session.timer.unref();

    // ③-01a：`data` 内**只有一个**成功位（外层 success），不出现 ok/started/running。
    // 没有 ACL 告警时保持老回执逐字不变；只有兜底/拒读时才多带 code 给 UI 告警。
    if (!aclCode) return { success: true, data: { runId, outputPath } };
    return { success: true, data: { runId, outputPath, aclCode, aclBlocked } };
  });

  // ---------------- el:codegen-status（只读幂等：不拉起、不杀进程） ----------------
  ipcMain.handle('el:codegen-status', async (_event, input) => {
    const raw = input && typeof input === 'object' ? input : {};
    const runId = typeof raw.runId === 'string' ? raw.runId.trim() : '';
    const s = runId ? codegenSessions.get(runId) : currentCodegenSession();
    if (!s) return { success: false, code: CODEGEN_ERR.unknownRun, error: CODEGEN_ERR_TEXT[CODEGEN_ERR.unknownRun] };
    // ③-09：终态后反复调仍回终态（state 由 settle 定死，这里不做任何"修正"）
    // ③-02：outputPath 只用于回读产物（1.39.0 起改走 el:codegen-read）；不写日志、不进 pomPages
    // 1.39.0（评审 AR2-01）：**必须**回 `runId` —— `el:codegen-read` 的唯一入参就是它；
    // 少了它，「录制中离开页面再回来」恢复出来的会话在 done 之后根本读不到产物
    // （只能回退 readTextFile → TEXT_EXTS 不含 .js → 恒拒 → ③-16 预填与 S-02 提示永不生效）。
    // 整形逻辑抽到 codegenStatusDataOf（handler 与单测同一份）。
    // 1.39 / S2.1：ACL 兜底/拒读的 code 只在异常时出现，正常回执逐字不变。
    return {
      success: true,
      data: {
        ...codegenStatusDataOf(s),
        ...(s.aclCode ? { aclCode: s.aclCode, aclBlocked: s.aclBlocked === true } : {}),
      },
    };
  });

  // ---------------- el:codegen-read（1.39.0 · 评审 S-01） ----------------
  //
  // 为什么不复用 `file:read-text`：那条通道按**扩展名白名单**放行（`ipc-api.js` 的 `TEXT_EXTS`），
  // 录制产物是 `.js` —— 不在白名单里，于是恒回「只支持文本文件」、文本为空、③-16 在真机上
  // 必然走「这批录制没有可解析的定位行」。给 `TEXT_EXTS` 加 `.js` 的修法**不采用**：
  // 那等于把「任意 .js 可读」变成全仓共享的读面；这里改成**作用域收敛**的专用通道。
  //
  // 边界（与 ③-01 同一条安全原则）：入参**只有 runId**，路径由主进程按会话自记的
  // `outputPath` 取，**不接受渲染层传路径**（白名单拷贝）。
  ipcMain.handle('el:codegen-read', async (_event, input) => {
    const raw = input && typeof input === 'object' ? input : {};
    const runId = typeof raw.runId === 'string' ? raw.runId.trim() : '';
    if (!runId) return { success: false, code: CODEGEN_ERR.unknownRun, error: CODEGEN_ERR_TEXT[CODEGEN_ERR.unknownRun] };
    const session = codegenSessions.get(runId);
    if (!session) return { success: false, code: CODEGEN_ERR.unknownRun, error: CODEGEN_ERR_TEXT[CODEGEN_ERR.unknownRun] };
    // 还在跑就读 = 可能读到半截脚本（codegen 是**边录边写**），宁可让调用方先 stop
    if (session.state === 'running') {
      return { success: false, code: CODEGEN_ERR.busy, error: '还在录制，先停止录制再读产物' };
    }
    // 1.39 / S2.1：权限两次都没收紧成功时，宁可不回读，也不把可能含口令的产物透给渲染层。
    if (session.aclBlocked) {
      return { success: false, code: 'codegen-acl-blocked', error: '产物权限未能收紧，已拒绝回读（请检查应用日志）' };
    }
    const file = session.outputPath;
    // 读法只有一份（评审 S-01）：与真机验证脚本共用 codegen-args 的 readCodegenArtifact
    const got = readCodegenArtifact({
      file,
      cap: OUTPUT_CAP,
      stat: (p) => fs.statSync(p),
      read: (p, enc) => /** @type {string} */ (/** @type {any} */ (fs.readFileSync(p, /** @type {any} */ (enc)))),
    });
    if (!got.ok) {
      try { console.error('[el-codegen] 产物读取不成 runId=' + runId.slice(0, 8) + ' code=' + /** @type {any} */ (got).code); } catch { /* ignore */ }
      return /** @type {any} */ (got).code === CODEGEN_ERR.noResult
        ? { success: false, code: CODEGEN_ERR.noResult, error: CODEGEN_ERR_TEXT[CODEGEN_ERR.noResult] }
        : { success: false, code: CODEGEN_ERR.internal, error: ERR.internal };
    }
    // ③-01a：`data` 内只有一个成功位；这里只回文本与字节数，不回路径、不回状态
    return { success: true, data: { text: got.text, bytes: got.bytes } };
  });

  // ---------------- el:codegen-stop（幂等 + 优雅四步，≤5s+2s 返回） ----------------
  ipcMain.handle('el:codegen-stop', async (_event, input) => {
    const raw = input && typeof input === 'object' ? input : {};
    const runId = typeof raw.runId === 'string' ? raw.runId.trim() : '';
    const s = runId ? codegenSessions.get(runId) : (codegenActiveRunId ? codegenSessions.get(codegenActiveRunId) : null);
    // ③-10：无会话 / 会话已结束 → 幂等回 `{ success:true, data:{} }`，不报错、不弹窗
    if (!s) return { success: true, data: {} };
    if (s.state !== 'running') return finishStopReply(s);

    s.cancelled = true;
    // ③-13 硬约束③：优雅等待期间 status **仍报 running**（用户看到的是「正在停止」而不是瞬间 cancelled），
    // 因此这里不改 state —— 只有 settle（close 事件）才落终态。
    try { await gracefulKillTree(s.child && s.child.pid, 'codegen-stop'); } catch { /* 收尾失败不阻塞回执 */ }
    await waitCodegenSettled(s, CODEGEN_STOP_BUDGET_MS - CODEGEN_GRACE_STOP_MS);
    // 兜底：真到墙还没终态（极端情况）→ 按 cancelled 落定，绝不把请求挂住
    if (s.state === 'running') {
      if (s.timer) { clearTimeout(s.timer); s.timer = null; }
      s.state = 'cancelled';
      if (codegenActiveRunId === s.runId) codegenActiveRunId = '';
      const rel = s.releaseLock;
      s.releaseLock = null;
      if (typeof rel === 'function') { try { rel(); } catch { /* ignore */ } }
    }
    return finishStopReply(s);
  });
}

/* ================================================================== *
 * 1.39.0 · ③ 录制会话的模块级状态与小工具
 *
 * 为什么在模块作用域（而不是 handler 里）：`el:codegen-status` 要能按 runId 查到
 * 上一次会话的**终态**（③-09：终态后反复调仍回终态），`will-quit` 也要能统一收尾。
 * ================================================================== */

/** runId → 会话快照（含终态；只保留最近 N 条，避免长会话无限增长） */
const codegenSessions = new Map();
/** 当前正在跑的 runId（空串 = 没有）；供「不带 runId 的 status/stop」使用 */
let codegenActiveRunId = '';
/** 终态快照保留条数（够「刷新后复查」用即可） */
const CODEGEN_KEEP_TERMINAL = 8;

/** `app.getPath('userData')`（取不到 → 空串，交给调用方报 internal） */
function userDataDir() {
  try {
    if (app && typeof app.getPath === 'function') return String(app.getPath('userData') || '');
  } catch { /* ignore */ }
  return '';
}

/** 目录判定（`fs.statSync` 包一层：不存在/无权限一律 false，不抛） */
function isRealDir(p) {
  try { return fs.statSync(String(p || '')).isDirectory() === true; } catch { return false; }
}

/**
 * `npm root -g`（取全局 node_modules）。
 * Windows 上 `npm` 是 `.cmd`，必须 `shell:true` —— 与 JMeter 的 `.bat` 同一个坑。
 */
function npmGlobalRoot() {
  try {
    const r = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', shell: true, windowsHide: true, timeout: 8000 });
    if (r && r.status === 0 && r.stdout) return String(r.stdout).trim();
  } catch { /* 取不到就只走 ①② 两条路径 */ }
  return '';
}

/* ================================================================== *
 * 1.48 · 录制引擎增强的编排小工具（§3.2 / §3.4 / §4）
 * ================================================================== */

/** 读设置（main 未注入 loadSettings 时返回空对象 —— 不影响 node/m2 直读两条主路） */
function settingsOf(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  try {
    if (typeof d.loadSettings === 'function') return d.loadSettings() || {};
  } catch { /* ignore */ }
  return {};
}

/**
 * §3.2 java 可执行解析：`settings.javaHome ? <javaHome>/bin/java(.exe) : which('java')`。
 * 只读探测；失败即空串（jar 级直接从候选剔除，不报第 9 码）。
 */
function resolveJavaExe(deps) {
  const settings = settingsOf(deps);
  const javaHome = String(settings.javaHome || '').trim();
  if (javaHome) {
    const exe = process.platform === 'win32'
      ? path.join(javaHome, 'bin', 'java.exe')
      : path.join(javaHome, 'bin', 'java');
    try { if (fs.existsSync(exe)) return exe; } catch { /* 落到 which */ }
  }
  return which('java') || '';
}

/** 用户主目录（纯用 OS API，绝不读「真实设置里的绝对路径」到回执；仅用于拼 .m2） */
function homeDirOf() {
  try { return String(os.homedir() || ''); } catch { return ''; }
}

/** 项目代码目录（设置里的 projectDir；缺省空串 → jar 级只走 m2 直读） */
function projectDirOf(deps) {
  const settings = settingsOf(deps);
  return String(settings.projectDir || '').trim();
}

/**
 * §4 channel 偏好：从设置里读 prefer（auto/chrome/edge），缺省 auto。
 * `hasBrowser` 复用本仓 `findBrowser`（Q3：不新写第二种 UserChoice 读法）。
 */
function channelPreferOf(deps) {
  const settings = settingsOf(deps);
  const raw = String(settings.codegenChannel || settings.browser || '').trim().toLowerCase();
  if (raw === 'chrome' || raw === 'edge') return raw;
  return 'auto';
}

/** 本仓 findBrowser 作 hasBrowser 注入 */
function hasBrowserFn(id) {
  try { return !!findBrowser(id); } catch { return false; }
}

/**
 * 1.40 ADR-5 ③：录制结束后把桶 profile 的 `storageState` 落盘到 `.pm-state.json`。
 *
 * 为什么必须有这一步（只加 `--user-data-dir` 修不干净 R1）：
 * 用户在录制窗口登录 → 服务端下发**会话 cookie**（`expires:-1`）→ 关窗 →
 * 【实测 M-8】会话 cookie 从磁盘消失 → 试跑打开同一个桶仍报未登录。
 * 而试跑/体检的 `restoreCookies` 正是靠 `.pm-state.json` 补会话 cookie。
 *
 * 为什么不用 `--save-storage`（实测 M-11）：写入点在 codegen 的 `closeBrowser()`，
 * 只由 SIGINT / 关最后一个 page 触发，且失败被 `.catch(() => null)` 静默吞掉；
 * 本仓的收尾路径是 `gracefulKillTree`（taskkill /T），实测两条收尾路径下 state 文件
 * **都保持原样**（未写入）。
 *
 * 边界：主进程仍**不** `require('playwright')` —— 脚本由 `buildStateSnapshotScript` 生成，
 * 由 `node` 在子进程里跑。预算 15 s；失败只打日志，**不改变 `state`**。
 *
 * @param {{ profileDir: string, nodeExe: string }} p
 * @returns {Promise<boolean>} true = 已落盘
 */
function snapshotLoginState(p) {
  const opt = p && typeof p === 'object' ? p : {};
  const profileDir = String(opt.profileDir || '');
  const nodeExe = String(opt.nodeExe || '');
  if (!profileDir || !nodeExe) return Promise.resolve(false);
  const stateFile = path.join(profileDir, STATE_FILE_NAME);
  const source = buildStateSnapshotScript({ profileDir, stateFile });
  if (!source) return Promise.resolve(false);
  let scriptPath = '';
  try {
    scriptPath = writeScript(profileDir, source);
  } catch (e) {
    try { console.error('[el-state] snapshot script write failed code=' + String((e && e.code) || '')); } catch { /* ignore */ }
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { fs.rmSync(scriptPath, { force: true }); } catch { /* 删不掉不影响结果 */ }
      resolve(ok);
    };
    let child = null;
    try {
      child = spawn(nodeExe, [scriptPath], {
        cwd: profileDir,
        env: Object.assign({}, process.env, { PM_EL_CHANNEL: resolveChannel() }),
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish(false);
      return;
    }
    child.stdout.on('data', (d) => { if (stdout.length < OUTPUT_CAP) stdout += String(d); });
    // 快照子进程的 stderr 只放行我们自己的 [el-state] 行（Playwright 原文可能带页面地址）
    const logBuf = { rest: '' };
    child.stderr.on('data', (d) => { forwardChildLog(String(d), logBuf); });
    child.on('error', () => finish(false));
    child.on('close', () => {
      const parsed = parseSnapshotOutput(stdout);
      finish(!!(parsed && parsed.ok === true));
    });
    timer = setTimeout(() => {
      try { killTree(child.pid); } catch { /* ignore */ }
      finish(false);
    }, SNAPSHOT_BUDGET_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

/** 当前会话：优先在跑的，其次最近一次终态（刷新后仍能复查） */
function currentCodegenSession() {  if (codegenActiveRunId) {
    const s = codegenSessions.get(codegenActiveRunId);
    if (s) return s;
  }
  let latest = null;
  for (const s of codegenSessions.values()) {
    if (!latest || (s.startedAt || 0) > (latest.startedAt || 0)) latest = s;
  }
  return latest;
}

/** 等会话落终态（上限 ms；到点返回 false，调用方自行兜底） */
function waitCodegenSettled(session, ms) {
  return new Promise((resolve) => {
    const deadline = Date.now() + Math.max(0, Number(ms) || 0);
    const tick = () => {
      if (!session || session.state !== 'running') { resolve(true); return; }
      if (Date.now() >= deadline) { resolve(false); return; }
      setTimeout(tick, 100);
    };
    tick();
  });
}

/**
 * `el:codegen-stop` 的回执。
 *
 * ③-10 要求幂等回 `{ success:true, data:{} }`；唯一例外是 ③-03 的 `no-result`
 * （结束但**没有生成脚本**）：只有 `failed` 才说明「它根本没产出」，而 `cancelled` /
 * `timeout` 的产物可能本来就为空（用户提前停止），那时报错等于把正常操作说成故障。
 */
function finishStopReply(session) {
  const s = session && typeof session === 'object' ? session : {};
  const noOutput = !(s.outputBytes > 0);
  if (s.state === 'failed' && noOutput) {
    return { success: false, code: CODEGEN_ERR.noResult, error: CODEGEN_ERR_TEXT[CODEGEN_ERR.noResult] };
  }
  return { success: true, data: {} };
}

/** 只留最近 N 条终态快照（在跑的永不删） */
function trimCodegenSessions() {
  const terminal = [];
  for (const [id, s] of codegenSessions) {
    if (s.state === 'running') continue;
    terminal.push([id, s]);
  }
  terminal.sort((a, b) => (b[1].startedAt || 0) - (a[1].startedAt || 0));
  for (let i = CODEGEN_KEEP_TERMINAL; i < terminal.length; i += 1) codegenSessions.delete(terminal[i][0]);
}

/**
 * 应用退出 / 锁库时的收尾（与 `ipc-hit.js` 的 `stopHitSessionForLock` 同一职责）：
 * 「一个带着登录态、不受本窗口控制、还可能留着 user-data-dir 锁的浏览器」不该活过应用。
 *
 * @param {string} reason 只进日志（quit / lock）
 */
function stopCodegenForExit(reason) {
  for (const s of codegenSessions.values()) {
    if (s.state !== 'running' || !s.child) continue;
    s.cancelled = true;
    try {
      if (s.timer) { clearTimeout(s.timer); s.timer = null; }
      // 退出路径上不能 await（app 正在退），用同步兜底；graceful 的日志已由 gracefulKillTree 打过
      killTree(s.child.pid);
      s.state = 'cancelled';
      const rel = s.releaseLock;
      s.releaseLock = null;
      if (typeof rel === 'function') { try { rel(); } catch { /* ignore */ } }
      console.error('[el-codegen] exit-stop reason=' + String(reason || ''));
    } catch { /* 退出路径上不再抛 */ }
  }
  codegenActiveRunId = '';
}

module.exports = {
  registerElementIpc,
  probePlaywright,
  checkDeps,
  auditDependencyImports,
  DEP_IMPORT_AUDIT,
  // 1.39.0（③）：应用退出 / 锁库时的录制会话收尾（main.js 接线用）
  stopCodegenForExit,
};
