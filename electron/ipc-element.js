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
const { spawn, spawnSync } = require('child_process');
const { ipcMain, dialog } = require('electron');
const { which } = require('./which');
const { findBrowser } = require('./ipc-browser');
const { profileLock } = require('./el-profile-lock');
// 桶键 / 索引 / ensure / 迁移 / 碰撞 / 索引反推：**全部**在 store（契约 v2 §2.2 M2 裁决）。
// 本文件只做 handler + 参数校验 + 调 store / lock / 子进程（§9.1：目录编排的两个关键字在这里 0 命中）。
const { profileStore, originOf, aliasOf, bucketDirNameOf, isDirectBucketOf } = require('./el-profile-store');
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
  LIST_BUDGET_MS,
  redactUrlInText,
  readSourceSafely,
  sanitizeAuthFacts,
  stripCommentsAndStrings,
  parseAuthCheckOutput,
  profileDirOf,
  summarizeChildError,
  validateAuthCheckArgs,
  validateTrialArgs,
  verdictFromProbe,
  ALIAS_MAX_LEN,
} = require('./element-args');

/** 总超时触发后等 close 的收尾宽限（要的是**拿到最后一条 stdout**，不是等着不死） */
const KILL_GRACE_MS = 800;
/** stdout / stderr 累计上限：Playwright 的日志很吵，别让它把内存吃光 */
const OUTPUT_CAP = 2 * 1024 * 1024;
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
 * @returns {{ ok: boolean, missing: Array<{ module: string, name: string }>, destructured: string[], modules: string[] }}
 */
function auditDependencyImports(sourceText) {
  // S-07①：读自身源码失败（asar 只读/权限/编码异常）**不许抛** —— 否则 require 期就崩，
  // 而逃生口 PM_EL_IMPORT_AUDIT=off 根本来不及生效。读不到就降级，由调用方只打日志。
  const loaded = typeof sourceText === 'string'
    ? { ok: true, text: sourceText }
    : readSourceSafely(() => fs.readFileSync(__filename, 'utf8'));
  if (!loaded.ok) {
    return { ok: true, degraded: true, reason: loaded.reason, missing: [], destructured: [], modules: [] };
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
 * 进程树终止：Windows 上杀父进程会留下 Chrome 子进程，必须 /T（继承 ipc-codelab 的做法）
 */
function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(-pid, 'SIGKILL');
  } catch { /* 进程已经没了 */ }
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
 * 跑一次子进程脚本（试跑 / 体检共用；总超时 + 杀进程树 + 解析 stdout）。
 *
 * `parse` 缺省是试跑的解析器；体检传 `parseAuthOutput` —— 两个脚本各有哨兵，
 * 解析器不共用（否则一个脚本的结果会被另一个的哨兵捞错）。
 *
 * @param {{ nodeExe: string, workDir: string, scriptPath: string, profileDir: string, budget: { total: number }, parse?: (stdout: string) => any }} p
 * @returns {Promise<{ parsed: any|null, timedOut: boolean, stderr: string, exitCode: number|null }>}
 */
function runTrialScript({ nodeExe, workDir, scriptPath, profileDir, budget, parse, url }) {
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
      if (timer) clearTimeout(timer);
      resolve(payload);
    };

    let child;
    try {
      child = spawn(nodeExe, [scriptPath], {
        cwd: workDir,
        // S-09：真实 URL（含 query/hash）只走环境变量，脚本文件里存的是脱敏版
        env: Object.assign({}, process.env, { PM_EL_PROFILE: profileDir, PM_EL_URL: String(url || '') }),
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish({ parsed: null, timedOut: false, stderr: String((e && e.message) || e), exitCode: null });
      return;
    }

    child.stdout.on('data', (d) => {
      if (stdout.length < OUTPUT_CAP) stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < OUTPUT_CAP) stderr += String(d);
    });
    child.on('error', (e) => {
      finish({ parsed: null, timedOut: false, stderr: String((e && e.message) || e), exitCode: null });
    });
    child.on('close', (code) => {
      finish({ parsed: parseOut(stdout), timedOut, stderr, exitCode: code == null ? null : code });
    });

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
      // 给 close 一点时间；进程树被杀后通常立刻回来，但仍兜一个底
      setTimeout(() => finish({ parsed: parseOut(stdout), timedOut: true, stderr, exitCode: null }), KILL_GRACE_MS);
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
 * @param {{ getMainWindow: () => any }} deps
 */
function registerElementIpc(deps) {
  const getWindow = () => (deps && typeof deps.getMainWindow === 'function' ? deps.getMainWindow() : null);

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
      return { success: true, data };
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
    const raw = input && typeof input === 'object' ? input : {};
    const workDir = String(raw.dir || '').trim();
    if (!workDir) return { success: false, code: 'empty-dir', error: ERR.emptyDir };

    // 红线④：调用方若仍传 target（老渲染层兼容），必须过包含性校验，且**仍不删 target**
    // S-05：来源校验 —— 拒绝 `..` 穿越 / 文件系统根 / basename 不符（只删「本域」的 .pm-profile）
    const dirCheck = checkClearTargetDir(workDir);
    if (!dirCheck.ok) return { success: false, code: dirCheck.code, error: dirCheck.error };
    const target = raw.target != null ? String(raw.target) : '';
    if (target && !isInsideProfile(workDir, target)) {
      return { success: false, code: 'target-outside', error: ERR.profileTarget };
    }

    // 红线②：整根清理时目录名必须是 .pm-profile（真正的删除目标永远由主进程算）
    const root = profileDirOf(workDir);
    if (!root || path.basename(root) !== PROFILE_DIR_NAME) {
      return { success: false, code: 'outside', error: ERR.profileOutside };
    }

    const scope = raw.scope === 'bucket' ? 'bucket' : 'all';
    // S-05：拿不到真实目录（不存在 / 不是目录）→ 直接拒绝，避免「随手给个路径就递归删」
    let dirStat = null;
    try { dirStat = fs.statSync(workDir); } catch { dirStat = null; }
    if (!dirStat || !dirStat.isDirectory()) {
      return { success: false, code: 'dir-missing', error: ERR.dirMissing };
    }
    // S-05：整根清理时若连 .pm-profile 都没有 → 没有本域内容可删，按幂等回执返回，**一次 rmSync 都不做**
    const profileRootForClear = profileDirOf(workDir);
    if (scope === 'all' && !fs.existsSync(profileRootForClear)) {
      return { success: true, data: { cleared: true, scope: 'all', removedBuckets: 0, path: maskPath(workDir, profileRootForClear) } };
    }

    // 并发：清理持**根锁**，与任何在跑的桶互斥（不许「边跑边删」，§3.8 末段）
    const lockRes = await profileLock.withRoot(workDir, async () => {
      // 红线 ①②③ 全在 store.clearBuckets 里判（目标永远由主进程算 + 恰好一层 + 名字合形态）
      const cleared = clearBuckets({ workDir, scope, bucket: raw.bucket });
      if (!cleared.ok) {
        // S-03/R5：store 的 internal 文案里带 fs 的 e.message（含真实绝对路径），**不许出界面**。
        // 对外只给固定文案；原始详情只进主进程日志（排障用）。
        if (cleared.code === 'internal') {
          try { console.error('[el] 清理登录态失败：' + redactUrlInText(String(cleared.error || ''))); } catch { /* 日志失败不影响回执 */ }
          return { success: false, code: 'internal', error: ERR.internal };
        }
        if (cleared.code === 'symlink') {
          // S-13：拒绝删链接（删链接本身还是删目标，不该由 rmSync 的实现细节决定）
          return { success: false, code: 'symlink', error: ERR.symlinkRefused };
        }
        return { success: false, code: cleared.code, error: cleared.error };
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
    if (!lockRes.ok) return { success: false, code: 'busy', error: lockRes.error };
    return lockRes.value;
  });

  // ---------------- el:profile-bucket（新增 · 1 条通道 2 个 op） ----------------
  ipcMain.handle('el:profile-bucket', async (_event, input) => {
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
      if (!ensured.ok) return { success: false, code: ensured.code, error: ensured.error };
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
    if (!lockRes.ok) return { success: false, code: 'busy', error: lockRes.error };
    return lockRes.value;
  });

  // ---------------- el:trial-run（写临时 .mjs → node 跑 → 解析 → 删） ----------------
  ipcMain.handle('el:trial-run', async (_event, input) => {
    const raw = input && typeof input === 'object' ? input : {};
    const v = validateTrialArgs(raw);
    if (!v.ok) return { success: false, error: v.error };

    const { dir: workDir, url, items, withStyle, budget } = v;
    if (!fs.existsSync(workDir)) return { success: false, code: 'dir-missing', error: ERR.dirMissing };

    const nodeExe = which('node');
    if (!nodeExe) return { success: false, error: ERR.noNode };

    // [E1] 桶推导：origin 来自 url、别名来自用户，**渲染层不传 hash**（契约 §3.7）
    const origin = originOf(url);
    if (!origin) return { success: false, code: 'bad-url', error: ERR.badUrl };
    const accountAlias = aliasOf(raw.accountAlias);
    if (accountAlias.length > ALIAS_MAX_LEN) return { success: false, code: 'long-alias', error: ERR.longAlias };
    const hash = profileStore.bucketHashOf(origin, accountAlias);

    // 并发：桶锁（忙 → 立即 busy，不排队、不静默等待）
    const lockRes = await profileLock.withBucket(workDir, hash, async () => {
      const ensured = ensureBucket({ workDir, origin, accountAlias, hash, migrateLegacy: raw.migrateLegacy === true });
      if (!ensured.ok) return { success: false, code: ensured.code, error: ensured.error };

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
        const r = await runTrialScript({ nodeExe, workDir, scriptPath, profileDir, budget });
        const parsed = r.parsed || null;

        // 超时：把**已经跑完**的结果照回，并显式标 truncated（契约 Q4 硬约束③：不许静默丢）
        if (r.timedOut) {
          return {
            success: true,
            data: {
              results: (parsed && Array.isArray(parsed.results)) ? parsed.results : [],
              ms: (parsed && Number.isFinite(parsed.ms)) ? parsed.ms : budget.total,
              truncated: true,
              truncatedReason: 'timeout',
              loginRequired: !!(parsed && parsed.loginRequired),
              message: '试跑未在预算内完成（已返回完成部分），可再点一次重试',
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
            error: reason ? `试跑失败：${reason}` : '试跑失败：没有拿到结果（检查工作目录里是否装了 playwright）',
            ...legacyFields,
          };
        }

        if (parsed.error) {
          try { console.error('[el-trial] 失败 code=script-error hash=' + hash); } catch { /* ignore */ }
          return { success: false, code: 'script-error', error: `试跑失败：${String(parsed.error).slice(0, 300)}`, ...legacyFields };
        }

        const loginRequired = !!parsed.loginRequired;
        return {
          success: true,
          data: {
            results: Array.isArray(parsed.results) ? parsed.results : [],
            ms: Number.isFinite(parsed.ms) ? parsed.ms : 0,
            loginRequired,
            // 既有文案一字不改（§3.7）；没有登录态要求时才用迁移提示占位
            ...(loginRequired
              ? { message: '页面需要登录：请在弹出的窗口里登录后点「重试」' }
              : (ensured.message ? { message: ensured.message } : {})),
            ...legacyFields,
          },
        };
      } catch (e) {
        try { console.error('[el-trial] 失败 code=internal hash=' + hash + ' detail=' + redactUrlInText(String((e && e.message) || e))); } catch { /* ignore */ }
        return { success: false, code: 'internal', error: e.message, ...legacyFields };
      } finally {
        if (scriptPath) { try { fs.rmSync(scriptPath, { force: true }); } catch { /* 删不掉也不影响本次结果 */ } }
      }
    }, 'trial');

    if (!lockRes.ok) return { success: false, code: 'busy', error: lockRes.error };
    return lockRes.value;
  });

  // ---------------- el:auth-check（新增 · 登录态体检，四态 verdict） ----------------
  ipcMain.handle('el:auth-check', async (_event, input) => {
    const raw = input && typeof input === 'object' ? input : {};
    const dirRaw = String(raw.dir || '').trim();
    if (!dirRaw) return { success: false, code: ERR_AUTH.badArgs, error: ERR.emptyDir };
    let dirExists = false;
    try { dirExists = fs.existsSync(dirRaw); } catch { dirExists = false; }
    const v = validateAuthCheckArgs(Object.assign({}, raw, { dirExists }));
    if (!v.ok) return { success: false, code: ERR_AUTH.badArgs, error: v.error };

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
        const outCode = authErrorCode(ensured.code);
        if (outCode === 'internal') {
          try { console.error('[el-auth] 桶层失败 code=' + String(ensured.code || '') + '：' + redactUrlInText(String(ensured.error || ''))); } catch { /* 日志失败不影响回执 */ }
          return { success: false, code: 'internal', error: ERR.internal };
        }
        return { success: false, code: outCode, error: ensured.error || ERR.internal };
      }
      bucketInfo.created = ensured.created === true;
      if (ensured.migratedLegacy) auditDestructive({ action: 'migrate', hash, entries: ensured.migratedEntries || 0 });

      let scriptPath = '';
      try {
        scriptPath = writeScript(workDir, buildAuthCheckScript({
          url: v.url,
          budget: v.budget,
          criterion: v.criterion,
          logoutCriterion: v.logoutCriterion,
        }));
        const r = await runTrialScript({
          nodeExe,
          workDir,
          scriptPath,
          profileDir: profileStore.bucketDirOf(workDir, hash),
          budget: v.budget,
          parse: parseAuthOutput,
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

    if (!lockRes.ok) return { success: false, code: ERR_AUTH.busy, error: lockRes.error };
    return lockRes.value;
  });
}

module.exports = { registerElementIpc, probePlaywright, auditDependencyImports, DEP_IMPORT_AUDIT };
