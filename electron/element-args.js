'use strict';

/**
 * element-args.js —— 「元素库 · 定位/试跑」的**纯函数**层（1.36.0 / B8）。
 *
 * 为什么单独一层：本域有四类**必须可单测**的规则，放在 IPC 文件里就只能端到端验：
 *   1. 入参校验（items ≤ 20、locator ≤ 500、策略枚举）—— 文案是契约的一部分；
 *   2. 临时 `.mjs` 脚本的内容构造（判据：结构对不对，不是「跑起来没报错」）；
 *   3. 三段超时预算（launch / goto / items / total）；
 *   4. profile 目录的**路径包含性判定**（本方案唯一的删除目录动作，属安全红线）。
 *
 * 本模块不碰 fs / electron / 进程，只用 `path` 做纯字符串计算，所以能直接被 vitest 引用。
 *
 * ⚠️ 主进程**不得** `require('playwright')`：Playwright 只在子进程里由 node 解析。
 * 本文件因此只生成脚本文本，不 import 任何浏览器库。
 */

const path = require('path');

/** 一次最多校验多少条（Q5 定稿：>20 直接拒，文案固定） */
const MAX_ITEMS = 20;
/** 单条 locator 的字符上限 */
const MAX_LOCATOR_LEN = 500;
/**
 * role 可访问名的字符上限（**与渲染层同一个数**）。
 *
 * C-09（review-code P2）：这里原来是 100，而 `pomModel.validatePage` 与元素表的输入框都是 40 ——
 * 同一条元素「界面能填 40、主进程放到 100」，两处结论不同。现在统一取 **40**（写端更严的那一边），
 * 渲染层两处保持不变即自动一致。
 */
const MAX_ROLE_NAME_LEN = 40;
/**
 * 支持的定位策略（`pw` = 原样存的 Playwright 链）。
 *
 * 契约 [A0-5]：这份清单**不是**第二份手写真源 —— 顺序与取值必须与
 * `src/utils/codegen/pageobject.ts` 的 `POM_LOCATOR_KINDS` 逐项相等（A₀ 扩到 10 值），
 * `src/utils/__tests__/elementArgs.test.ts` 的 parity 单测会 red。
 * 为什么必须扩：界面按生成器清单渲染下拉，能把 10 种都发到 `el:trial-run`；
 * 这里少一种，运行期就回「未知的定位方式」——A₀ 在试跑这条路径上等于没生效（真实 live bug）。
 */
const KINDS = ['css', 'xpath', 'text', 'role', 'pw', 'label', 'placeholder', 'alttext', 'title', 'testid'];

/**
 * 三段超时预算（Q5 定稿：launch ≤15s / goto ≤15s / items ≤20s / 总 ≤50s；单条 trial 2s）。
 * 三个分段时间是**脚本内**自己用的（Playwright 的 timeout 参数）；`total` 是**主进程**的硬上限
 * （超了 taskkill 进程树，把已拿到的结果退回）。
 */
const BUDGET = Object.freeze({
  launch: 15000,
  goto: 15000,
  items: 20000,
  total: 50000,
  trialItem: 2000,
});

/** 持久 profile 的固定子目录名（登录态就存这里；不进 vault / 备份 / 导出） */
const PROFILE_DIR_NAME = '.pm-profile';
/** 临时脚本前缀（写完立即删；名字随机防撞） */
const SCRIPT_PREFIX = '.pm-el-trial-';
/** 子进程往 stdout 打结果的哨兵（stdout 里还会混着 Playwright 的日志） */
const RESULT_SENTINEL = '@@PM_EL@@';

/** 账号别名字符上限（桶键与体检入参共用；桶的其余算法在 electron/el-profile-store.js） */
const ALIAS_MAX_LEN = 40;

/* ------------------------------------------------------------------ *
 * 1.37.0 · 登录态体检的常量（契约 [E2] §4.4 / §4.6）
 * ------------------------------------------------------------------ */

/**
 * 体检的耗时预算（写死，只允许调用方**压小**）。
 *
 * 依据：试跑总墙 50 s（`BUDGET.total`）→ 体检 15 s = 30%。launch 比试跑少 5 s，
 * 因为体检**不做** items 循环与截图；`detect` 是试跑没单独给的一段（一次 `page.evaluate`）。
 */
const AUTH_BUDGET = Object.freeze({ launch: 10000, goto: 8000, detect: 3000, total: 15000 });

/**
 * 登录判据的**正则源文本**（不含定界符，契约 §4.6）。
 *
 * 本仓现在有三份同义判据：试跑脚本里的字面量（`buildTrialScript` 的 `evaluate`）、
 * A₂ 点验脚本里的字面量（`electron/hit-args.js` 的 login 判定）、体检这一份。
 * 本批**不收敛**（收敛要改 1.36 / A₂ 定稿的脚本文本，属另一批），但体检这一份必须
 * 用这个常量而不是再写一个裸字面量，并由 `src/utils/__tests__/elProfileBucket.test.ts`
 * 的**同源单测**（同一份 fixture 喂三份实现，4 组）锁住漂移。
 */
const AUTH_LOGIN_RE_SOURCE = 'login|signin|sign-in|sso|passport|auth';
/** 体检脚本往 stdout 打结果的哨兵（与试跑的哨兵分开，两个脚本的解析器互不串） */
const AUTH_SENTINEL = '@@PM_EL_AUTH@@';

/** 契约里写死的文案（单测逐字锁，改文案必须同时改测试） */
const ERR = {
  noItems: '请至少选择一个元素',
  tooManyItems: `一次最多校验 ${MAX_ITEMS} 个元素`,
  badUrl: '请输入 http/https 开头的地址',
  emptyLocator: '定位器不能为空',
  longLocator: `定位器最多 ${MAX_LOCATOR_LEN} 个字符`,
  badKind: (k) => `未知的定位方式：${k}`,
  roleNeedsName: '「角色（role）」定位必须填写可访问名',
  longRoleName: `role 名称最多 ${MAX_ROLE_NAME_LEN} 个字符`,
  emptyDir: '请先选择 Playwright 工作目录',
  busy: '正在运行，请稍候',
  noNode: '没找到 Node.js 运行时（node 命令不可用）',
  /**
   * 1.37.0：原来这两句分别是 `ipc-element.js` 的 probePlaywright 固定 detail 与
   * `hit-args.js` 的 `noBrowser`。体检要在**没起浏览器之前**就报 `env-missing`，
   * 两处都要用，所以收进 ERR 一处定义（文案逐字不变，行为零变化）。
   */
  noPlaywright: '工作目录里没有 playwright 包（node_modules/playwright）',
  noBrowser: '没找到可用的浏览器（需要本机装有 Chrome 或 Edge）',
  dirMissing: '工作目录不存在，请重新选择',
  /** [E1] 桶相关（契约 §3.9 逐字表） */
  longAlias: `账号别名最多 ${ALIAS_MAX_LEN} 个字符`,
  hashCollision: '这个登录态目录已被另一个「站点 + 账号」占用，请换一个账号别名',
  bucketExists: '这个站点的这个账号已经有独立的登录态目录了',
  legacyMissing: '没有找到旧的登录态目录（可能已被清理）',
  legacyMoveFailed: '迁移旧登录态失败：旧目录保持原样，可以重试',
  indexCorrupt: '登录态目录索引损坏，已按磁盘目录反推（未删除任何文件）',
  /**
   * 1.37.0 · 索引写盘失败（review-code R4）：写不进就**必须报**，不许静默当成功。
   * 影响面：桶目录已在盘上但索引里没记它 → 列表只能按 orphan 反推，别名/origin 会丢。
   */
  indexWriteFailed: '登录态目录索引写入失败（桶能跑，但索引没更新：列表里该桶会显示为未知条目）',
  /** 1.37.0 · 重解析点拒绝删除（review-sec S-13）：用代码表达「不跟链接走」，不靠 rmSync 的实现细节 */
  symlinkRefused: '拒绝删除：目标是一个链接（符号链接 / junction），请手动确认后再处理',
  /** 1.37.0 · 索引损坏已另存（A-09）：先备份再写，绝不拿空索引覆盖掉别的桶的元数据 */
  indexCorruptBackedUp: '检测到登录态索引损坏：原文件已另存为 __buckets.corrupt-<时间戳>.json 后再写入',
  badOp: (op) => `未知的桶操作：${op}`,
  internal: '登录态目录操作内部错误（详情见应用日志）',
  profileOutside: `拒绝清理：只允许删 <工作目录>/${PROFILE_DIR_NAME}`,
  profileTarget: `只允许清理 <工作目录>/${PROFILE_DIR_NAME}，收到的是外部路径`,
  pwUnsupported: '这条 Playwright 链含动态部分，暂不能自动试跑（请在 Playwright 里手验）',
};

/** 成功路径上的提示文案（契约 §3.9 末尾两条，逐字；单测全等断言） */
const MSG = Object.freeze({
  migratedLegacy: '已把旧的登录态迁到「站点 + 账号」目录（原目录不再保留）',
  legacyAvailable: '检测到旧的登录态目录：如需沿用，请勾选「迁移旧登录态」再跑一次',
});

/**
 * `pw` 链允许出现的方法名（白名单）。
 *
 * 为什么必须是白名单 + 结构化解析、而不是把用户那条链**拼**进脚本：
 * `pw` 的 locator 是用户自己粘进来的文本，直接拼进生成的 `.mjs` 就是**代码注入**
 * （`getByText('a'); process.exit(1);//` 这种）。所以这里把链解析成
 * `{ name, args }`，参数只接受「字符串 / 数字 / `{ name | hasText: 字符串 }`」，
 * 再用 `JSON.stringify` 重新序列化——拼进去的永远是字面量，不是代码。
 */
const PW_METHODS = ['locator', 'getByRole', 'getByText', 'getByLabel', 'getByPlaceholder', 'getByTestId', 'first', 'last', 'nth', 'filter'];
/** 尾巴上的动作一律丢掉（试跑只做可操作性检查，不真点） */
const PW_ACTION_TAIL = /\.(click|dblclick|fill|press|check|uncheck|hover|selectOption|type|clear|tap|focus|pressSequentially)\s*\([\s\S]*$/;


/** 脱敏占位（Q4 硬约束①：`el:deps` 不回真实绝对路径） */
const MASK = '<工作目录>';

/** 判断一个值是不是「非空、且不是纯空白」的字符串 */
const isStr = (v) => typeof v === 'string' && v.trim() !== '';

const str = (v) => (typeof v === 'string' ? v.trim() : '');

/**
 * 路径脱敏：只允许回 `<工作目录>` 或其内部相对后缀，绝不回真实盘符 / 用户名。
 * 不在工作目录下的路径一律回 `<其他路径>`（连长度都不泄露）。
 *
 * @param {string} workDir 用户选的工作目录
 * @param {string} target 要展示的路径
 * @returns {string}
 */
function maskPath(workDir, target) {
  const base = str(workDir);
  const t = str(target);
  if (!t) return MASK;
  if (!base) return MASK;
  let rel = '';
  try {
    rel = path.relative(path.resolve(base), path.resolve(t));
  } catch {
    return MASK;
  }
  if (rel === '') return MASK;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return '<其他路径>';
  return `${MASK}/${rel.replace(/\\/g, '/')}`;
}

/**
 * 把一条调用拆成 `{ name, argsRaw }`：支持 `a(x).b(y)` 这种链，参数里允许括号与引号。
 * 拆不出来就返回 null（调用方据此回「暂不能自动试跑」）。
 *
 * @param {string} src
 * @returns {Array<{ name: string, argsRaw: string }>|null}
 */
function splitCalls(src) {
  const text = String(src || '').trim();
  if (!text) return null;
  const calls = [];
  let i = 0;
  while (i < text.length) {
    const m = /^([A-Za-z_$][\w$]*)\s*\(/.exec(text.slice(i));
    if (!m) return null;
    const name = m[1];
    let depth = 0;
    let quote = '';
    let j = i + m[0].length - 1; // 指向 '('
    let end = -1;
    for (; j < text.length; j += 1) {
      const ch = text[j];
      if (quote) {
        if (ch === '\\') { j += 1; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) { end = j; break; }
      }
    }
    if (end < 0) return null;
    calls.push({ name, argsRaw: text.slice(i + m[0].length, end) });
    i = end + 1;
    if (i >= text.length) break;
    if (text[i] !== '.') return null;
    i += 1;
  }
  return calls.length ? calls : null;
}

/** 把参数原文解析成安全的字面量（字符串 / 数字 / `{ name|hasText: 字符串 }`）；不认识的返回 undefined */
function parseLiteralArgs(argsRaw) {
  const raw = String(argsRaw || '').trim();
  if (!raw) return [];
  const parts = [];
  let depth = 0;
  let quote = '';
  let cur = '';
  for (let k = 0; k < raw.length; k += 1) {
    const ch = raw[k];
    if (quote) {
      cur += ch;
      if (ch === '\\') { cur += raw[k + 1] || ''; k += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; cur += ch; continue; }
    if (ch === '{' || ch === '[' || ch === '(') depth += 1;
    if (ch === '}' || ch === ']' || ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);

  const values = [];
  for (const part of parts) {
    const p = part.trim();
    if (!p) return undefined;
    const str = /^(['"])([\s\S]*)\1$/.exec(p);
    if (str) { values.push(str[2]); continue; }
    const tpl = /^`([^`$]*)`$/.exec(p);
    if (tpl) { values.push(tpl[1]); continue; }
    if (/^-?\d+(\.\d+)?$/.test(p)) { values.push(Number(p)); continue; }
    const obj = /^\{\s*([\s\S]*?)\s*\}$/.exec(p);
    if (!obj) return undefined;
    const kv = {};
    for (const pair of obj[1].split(',')) {
      const m = /^\s*(name|hasText)\s*:\s*(['"])([\s\S]*?)\2\s*$/.exec(pair);
      if (!m) return undefined;
      kv[m[1]] = m[3];
    }
    values.push(kv);
  }
  return values;
}

/**
 * 把「元素库原样存的 Playwright 链」翻译成生成脚本里的一条**表达式**（白名单，绝不 eval）。
 *
 * 例：`page.getByRole('button', { name: '登录' }).click()` → `page.getByRole("button", { "name": "登录" })`
 *
 * 做不到（含变量、模板插值、`filter({ has })`、未知方法…）就回 `{ ok:false, reason }`，
 * 由上层记成 `trial:'skip'` + 明确文案 —— **不许**当成「0 命中」，也不许硬拼进脚本。
 *
 * @param {string} chain
 * @returns {{ ok: true, expr: string } | { ok: false, reason: string }}
 */
function pwChainPlan(chain) {
  const src = String(chain || '').trim().replace(/^page\./, '').replace(PW_ACTION_TAIL, '');
  if (!src) return { ok: false, reason: ERR.pwUnsupported };
  // 先挡掉一眼就知道是动态的写法（变量、模板插值、箭头函数、分号、解构……）
  if (/[;`$]|=>|\.\.\.|\bfunction\b|\bprocess\b|\brequire\b|\bimport\b/.test(src)) {
    return { ok: false, reason: ERR.pwUnsupported };
  }
  const calls = splitCalls(src);
  if (!calls) return { ok: false, reason: ERR.pwUnsupported };
  /** 结构化计划：`[{ name, args }]`。子进程按计划**逐个 apply**，全程没有代码拼接。 */
  const plan = [];
  for (const call of calls) {
    if (!PW_METHODS.includes(call.name)) return { ok: false, reason: ERR.pwUnsupported };
    const args = parseLiteralArgs(call.argsRaw);
    if (!args) return { ok: false, reason: ERR.pwUnsupported };
    if (call.name === 'locator') {
      if (args.length !== 1 || typeof args[0] !== 'string') return { ok: false, reason: ERR.pwUnsupported };
    }
    if (call.name.startsWith('getBy')) {
      // getByRole(role, options) 是两参；其余 getByX(text) 是一参
      const second = args[1];
      const secondOk = args.length === 1 || (args.length === 2 && second && typeof second === 'object' && !Array.isArray(second));
      if (typeof args[0] !== 'string' || !secondOk) return { ok: false, reason: ERR.pwUnsupported };
    }
    if (call.name === 'filter' && (args.length !== 1 || typeof args[0] !== 'object')) return { ok: false, reason: ERR.pwUnsupported };
    if (call.name === 'nth' && (args.length !== 1 || typeof args[0] !== 'number')) return { ok: false, reason: ERR.pwUnsupported };
    if ((call.name === 'first' || call.name === 'last') && args.length !== 0) return { ok: false, reason: ERR.pwUnsupported };
    plan.push({ name: call.name, args });
  }
  return { ok: true, plan };
}

/**
 * profile 目录的固定位置：`<工作目录>/.pm-profile`。
 * @param {string} workDir
 * @returns {string}
 */
function profileDirOf(workDir) {
  const base = str(workDir);
  if (!base) return '';
  return path.join(path.resolve(base), PROFILE_DIR_NAME);
}

/**
 * 路径包含性校验（Q4 硬约束②）。
 *
 * 实现刻意**不是**「字符串拼接后 startsWith」：先 `path.resolve` 归一（消掉 `..`、重复分隔符、
 * 末尾反斜杠），再比较 `=== ` 或 `startsWith(base + path.sep)`，最后用 `path.relative` 反证一次。
 * 只用于判断「调用方传进来的 target 是否落在 `<工作目录>/.pm-profile` 里」；
 * **真正的删除目标永远由本函数自己算**（`profileDirOf`），不删调用方给的路径。
 *
 * @param {string} workDir 工作目录
 * @param {string} target 调用方给的路径
 * @returns {boolean}
 */
function isInsideProfile(workDir, target) {
  const base = profileDirOf(workDir);
  if (!base) return false;
  return isInsidePath(base, target);
}

/**
 * 通用路径包含性校验（[A2-9]：从 `isInsideProfile` 抽出来，供点验 profile 复用同一算法）。
 *
 * 实现刻意**不是**「字符串拼接后 startsWith」：先 `path.resolve` 归一（消掉 `..`、重复分隔符、
 * 末尾反斜杠），再比较 `===` 或 `startsWith(base + path.sep)`，最后用 `path.relative` 反证一次。
 * **真正的删除目标永远由调用方自己算**，不删外部给的路径。
 *
 * @param {string} base 基准目录（绝对路径）
 * @param {string} target 待判定路径
 * @returns {boolean}
 */
function isInsidePath(base, target) {
  const b = str(base);
  const t = str(target);
  if (!b || !t) return false;
  let resolvedBase;
  let resolved;
  try {
    resolvedBase = path.resolve(b);
    resolved = path.resolve(t);
  } catch {
    return false;
  }
  const eq = resolved === resolvedBase;
  const inside = resolved.startsWith(resolvedBase + path.sep);
  if (!eq && !inside) return false;
  // 反证：归一后的相对路径不许以 .. 开头（防 win32 大小写/尾分隔符的边缘差异）
  const rel = path.relative(resolvedBase, resolved);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 三段超时预算：用调用方给的 `timeoutMs`（可选）压总上限，但**单段上限写死不让突破**。
 * @param {unknown} timeoutMs
 * @returns {{ launch: number, goto: number, items: number, total: number, trialItem: number }}
 */
function computeBudget(timeoutMs) {
  const asked = Number(timeoutMs);
  const total = Number.isFinite(asked) && asked > 0
    ? Math.min(BUDGET.total, Math.max(5000, Math.floor(asked)))
    : BUDGET.total;
  const launch = Math.min(BUDGET.launch, total);
  const goto = Math.min(BUDGET.goto, total);
  const items = Math.min(BUDGET.items, Math.max(0, total - launch));
  return { launch, goto, items: items || BUDGET.trialItem, total, trialItem: BUDGET.trialItem };
}

/**
 * 校验 `el:trial-run` 的入参。
 *
 * 错误一律**返回**而不是抛（IPC 层要回 `{ success:false, error }`，抛出去会变成未捕获异常）。
 * 文案全部走 `ERR`，单测逐字锁。
 *
 * @param {any} input
 * @returns {{ ok: true, url: string, dir: string, items: Array<{kind: string, locator: string, roleName?: string, name?: string}>, withStyle: boolean, budget: ReturnType<typeof computeBudget> }
 *          | { ok: false, error: string }}
 */
function validateTrialArgs(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const dir = str(raw.dir);
  if (!dir) return { ok: false, error: ERR.emptyDir };

  const url = str(raw.url);
  if (!/^https?:\/\/\S+$/i.test(url)) return { ok: false, error: ERR.badUrl };

  const items = Array.isArray(raw.items) ? raw.items : [];
  if (!items.length) return { ok: false, error: ERR.noItems };
  if (items.length > MAX_ITEMS) return { ok: false, error: ERR.tooManyItems };

  const out = [];
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i] && typeof items[i] === 'object' ? items[i] : {};
    const kind = str(it.kind) || 'css';
    if (!KINDS.includes(kind)) return { ok: false, error: ERR.badKind(kind) };
    const locator = typeof it.locator === 'string' ? it.locator : '';
    if (!locator.trim()) return { ok: false, error: ERR.emptyLocator };
    if (locator.length > MAX_LOCATOR_LEN) return { ok: false, error: ERR.longLocator };
    const row = { kind, locator };
    if (kind === 'role') {
      const roleName = str(it.roleName);
      if (!roleName) return { ok: false, error: ERR.roleNeedsName };
      if (roleName.length > MAX_ROLE_NAME_LEN) return { ok: false, error: ERR.longRoleName };
      row.roleName = roleName;
    }
    if (kind === 'pw') {
      // 原链 → 结构化计划（白名单解析）；解析不出就标 skip（**不许**拼进脚本，也不许报成 0 命中）
      const plan = pwChainPlan(locator);
      if (plan.ok) row.pwPlan = plan.plan;
      else row.skipReason = plan.reason;
    }
    if (isStr(it.name)) row.name = str(it.name).slice(0, 200);
    out.push(row);
  }

  return { ok: true, url, dir, items: out, withStyle: raw.withStyle === true, budget: computeBudget(raw.timeoutMs) };
}

/**
 * 生成子进程要跑的临时 `.mjs` 全文。
 *
 * 契约 §12.6 的六步都在里面：`launchPersistentContext(profileDir, { channel:'chrome', headless:false })`
 * → `goto` → 逐条取 locator → `count/可见性/click({trial:true})/截图`（`withStyle` 再读 computed style）
 * → 结果 JSON 打 stdout（带哨兵）→ 主进程解析后删脚本、profile 保留。
 *
 * 登录态单独成一个字段（`loginRequired`）：契约 §12.6 明确「需登录」不许报成「选择器未命中」，
 * 所以脚本在逐条跑之前先判一次，命中就直接把 `loginRequired:true` 打回来。
 *
 * @param {{ url: string, items: any[], withStyle?: boolean, budget?: any, workDir?: string }} input
 * @returns {string} 可直接 `node xxx.mjs` 的源码
 */
function buildTrialScript(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const url = str(raw.url);
  const items = Array.isArray(raw.items) ? raw.items : [];
  const withStyle = raw.withStyle === true;
  const budget = raw.budget && typeof raw.budget === 'object' ? raw.budget : computeBudget(0);
  // S-09：落盘内容不含 query/hash（SSO 回调常带 ?code=…）；运行期真值由 PM_EL_URL 环境变量给
  const payload = JSON.stringify({ url: redactUrlInText(url), items, withStyle }, null, 2);
  const b = JSON.stringify(budget);
  return `// 由「元素库 · 定位/试跑」即时生成，跑完就删（不进仓库、不进 vault）。
import { chromium } from 'playwright';
import os from 'node:os';
import nodePath from 'node:path';
import crypto from 'node:crypto';

const SENTINEL = ${JSON.stringify(RESULT_SENTINEL)};
const INPUT = ${payload};
const BUDGET = ${b};
const PROFILE = process.env.PM_EL_PROFILE || '';
// S-09：真实 URL（含 query/hash）只走环境变量，不落盘
const TARGET_URL = process.env.PM_EL_URL || INPUT.url;

function emit(payload) {
  // 单独一行 + 哨兵：stdout 里还混着 Playwright 自己的日志，主进程按行找最后一条
  process.stdout.write('\\n' + SENTINEL + JSON.stringify(payload) + '\\n');
}

const started = Date.now();
let ctx = null;
const results = [];

/** 每条结果都要能区分「未命中 / 需登录 / 依赖缺失」，三者文案不许混（契约 §12.6 验收 1） */
function rowOf(it, extra) {
  return Object.assign({ kind: it.kind, locator: it.locator, hit: 0, visible: false, trial: 'skip' }, extra);
}

/**
 * 按「方法名 + 字面量参数」把 pw 链在 page 上逐个 apply。
 * 这里**没有 eval、没有字符串拼代码**：计划来自纯函数层的白名单解析，
 * 参数只有字符串/数字/对象（name|hasText），子进程只做方法调用。
 */
function buildPw(page, plan) {
  let cur = page;
  for (const step of plan || []) cur = cur[step.name].apply(cur, step.args);
  return cur;
}

try {
  ctx = await chromium.launchPersistentContext(PROFILE, {
    headless: false,
    channel: 'chrome',
    viewport: null,
    timeout: BUDGET.launch,
  });
  const page = ctx.pages()[0] || await ctx.newPage();
  page.setDefaultTimeout(BUDGET.trialItem);
  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: BUDGET.goto });

  // 登录态检测：有密码框，或 URL 明显落在登录/SSO 页 → 单独回 loginRequired，不报 0 命中
  const loginRequired = await page.evaluate(() => {
    const hasPassword = !!document.querySelector('input[type="password"]');
    const looksLogin = /(login|signin|sign-in|sso|passport|auth)/i.test(String(location.href));
    return hasPassword || looksLogin;
  });
  if (loginRequired) {
    emit({ loginRequired: true, results: [], ms: Date.now() - started });
  } else {
    const deadline = started + BUDGET.items;
    for (const it of INPUT.items) {
      if (Date.now() > deadline) {
        // 条目段超预算：已跑完的照回，剩下的标 skip 并让主进程置 truncated
        results.push(rowOf(it, { trial: 'skip', error: 'items 段超时，未执行' }));
        continue;
      }
      const row = rowOf(it, {});
      if (it.skipReason) {
        // 这条链解析不出（含变量/未知方法）：如实标 skip + 文案，绝不硬拼进脚本
        row.trial = 'skip';
        row.error = it.skipReason;
        results.push(row);
        emit({ loginRequired: false, results, ms: Date.now() - started });
        continue;
      }
      try {
        let loc = null;
        if (it.kind === 'css') loc = page.locator(it.locator);
        else if (it.kind === 'xpath') loc = page.locator('xpath=' + it.locator);
        // 契约 [A0-6]：text 必须与生成物的 getByText 同源。
        // 以前是 page.locator(文本引擎前缀 + locator) —— 那是 Playwright 的文本引擎，
        // 大小写/精确度语义与 getByText 不同，结果是「试跑假红、POM 命中」（生成物用的就是 getByText）。
        else if (it.kind === 'text') loc = page.getByText(it.locator);
        // 契约 [A0-6]：role 的两个字段以前写反了（getByRole(roleName, { name: locator })）——
        // locator 才是角色（pageobject.ts 的 ariaRoleOf(el.locator)），roleName 是可访问名
        // （ElementLibTab.tsx 传的是 el.role）。参数颠倒的后果是试跑里 role 元素必然 0 命中。
        // C-08（review-code P2）：可访问名**为空时不许传 { name: '' }** —— Playwright 会把空名字
        // 当「可访问名等于空串」的过滤器，必然 0 命中，正是本批要消灭的「试跑假红」。
        // 不传 name 选项 = 只按角色匹配（与 Playwright 默认语义一致）。
        else if (it.kind === 'role') loc = page.getByRole(it.locator, (it.roleName && String(it.roleName).trim()) ? { name: it.roleName } : {});
        // A₀ 新增的 5 种语义化定位（契约 [A0-5]/[A0-7]）：与生成物的 getByXxx 同源，
        // 不许掉进 css 的 page.locator(it.locator) —— 那样 label 会被当成非法 CSS 选择器，试跑必然假红。
        else if (it.kind === 'label') loc = page.getByLabel(it.locator);
        else if (it.kind === 'placeholder') loc = page.getByPlaceholder(it.locator);
        else if (it.kind === 'alttext') loc = page.getByAltText(it.locator);
        else if (it.kind === 'title') loc = page.getByTitle(it.locator);
        else if (it.kind === 'testid') loc = page.getByTestId(it.locator);
        else loc = buildPw(page, it.pwPlan); // pw：按纯函数层给的「方法名 + 字面量参数」逐个 apply
        row.hit = await loc.count();
        if (row.hit > 0) {
          const first = loc.first();
          try { row.visible = await first.isVisible(); } catch (e) { row.visible = false; }
          try {
            await first.click({ trial: true, timeout: BUDGET.trialItem });
            row.trial = 'ok';
          } catch (e) {
            row.trial = 'fail';
            // 原文照抄，不吞不改写（契约 §12.6 验收 2）
            row.error = String((e && e.message) || e);
          }
          if (INPUT.withStyle) {
            try {
              row.style = await first.evaluate((el) => {
                const cs = getComputedStyle(el);
                return {
                  color: cs.color,
                  background: cs.backgroundColor,
                  fontSize: cs.fontSize,
                  fontWeight: cs.fontWeight,
                  display: cs.display,
                };
              });
            } catch (e) { row.style = null; }
          }
          try {
            const shot = nodePath.join(os.tmpdir(), 'pm-el-' + crypto.randomBytes(6).toString('hex') + '.png');
            await first.screenshot({ path: shot, timeout: BUDGET.trialItem });
            row.shotPath = shot;
          } catch (e) { /* 截图失败不影响命中结论 */ }
        }
      } catch (e) {
        row.trial = 'fail';
        row.error = String((e && e.message) || e);
      }
      results.push(row);
      // 逐条上报：主进程按「最后一条哨兵」取结果，于是**超时也能拿回已完成的部分**（Q4 硬约束③）
      emit({ loginRequired: false, results, ms: Date.now() - started });
    }
    emit({ loginRequired: false, results, ms: Date.now() - started });
  }
} catch (e) {
  emit({ loginRequired: false, results, ms: Date.now() - started, error: String((e && e.message) || e) });
  process.exitCode = 1;
} finally {
  if (ctx) { try { await ctx.close(); } catch (e) { /* 关不掉也要让进程退出 */ } }
}
`;
}

/**
 * 从子进程 stdout 里取最后一条结果（哨兵 + JSON）。
 * 半截 / 坏 JSON / 没有哨兵 → 一律返回 null（调用方据此回「没有拿到结果」而不是编一个）。
 *
 * @param {string} stdout
 * @returns {any|null}
 */
function parseTrialOutput(stdout) {
  const text = typeof stdout === 'string' ? stdout : '';
  const idx = text.lastIndexOf(RESULT_SENTINEL);
  if (idx < 0) return null;
  const line = text.slice(idx + RESULT_SENTINEL.length).split(/\r?\n/)[0];
  if (!line || !line.trim()) return null;
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 两盏灯（node / playwright 包）。**只回脱敏后的目录**，不回任何真实绝对路径。
 *
 * @param {{ workDir: string, nodePath?: string|null, playwrightOk?: boolean|null, playwrightDetail?: string }} input
 * @returns {{ lamps: Array<{id: string, label: string, state: 'green'|'red', detail: string, fixHint?: string}>, dir: string, ready: boolean }}
 */
function buildDeps(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const workDir = str(raw.workDir);
  const nodeOk = isStr(raw.nodePath) || raw.nodePath === true;
  const pwOk = raw.playwrightOk === true;
  const lamps = [
    {
      id: 'node',
      label: 'Node.js',
      state: nodeOk ? 'green' : 'red',
      detail: nodeOk ? '已找到 node 运行时（路径已隐藏）' : ERR.noNode,
      fixHint: nodeOk ? undefined : '安装 Node.js（建议 LTS）后重启应用',
    },
    {
      id: 'playwright',
      label: 'playwright 包',
      state: pwOk ? 'green' : 'red',
      detail: pwOk
        ? (raw.playwrightLocal === true
          ? '工作目录里已安装 playwright'
          : '已找到 playwright（不在该目录的 node_modules 里，用的是上层安装）')
        : (str(raw.playwrightDetail) || '工作目录里没有 playwright 包（node_modules/playwright）'),
      fixHint: pwOk ? undefined : '在该工作目录执行 npm i -D playwright 后重试',
    },
  ];
  return {
    lamps,
    dir: maskPath(workDir, workDir),
    ready: lamps.every((l) => l.state === 'green'),
  };
}

/**
 * 把子进程 stderr 归纳成**一句能给用户看**的话（纯函数，可单测）。
 *
 * 为什么需要：直接把 stderr 第一行回渲染层会得到
 * `node:internal/modules/package_json_reader:314` 这种内部栈行——既没信息量，
 * 也可能带出本机绝对路径。这里做两件事：① 认得出「缺包」就给**可执行提示**；
 * ② 其余情况挑真正的错误行，并把盘符路径抹成 `<路径>`。
 *
 * @param {string} stderr
 * @returns {string} 已脱敏的一句话（可能为空串）
 */
function summarizeChildError(stderr) {
  const text = String(stderr || '');
  if (/ERR_MODULE_NOT_FOUND|Cannot find package 'playwright'|Cannot find module 'playwright'/i.test(text)) {
    return '这个目录里找不到 playwright 包：请在该工作目录执行 npm i -D playwright 后重试';
  }
  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const picked = lines.find((l) => /^(Error|TypeError|RangeError|SyntaxError|TimeoutError)\b|^ERR_/.test(l)) || lines[0] || '';
  // S-02：先抹盘符/长路径，再抹 `?query` / `#fragment` —— Playwright 的导航报错常把整条
  // URL（含 SSO 回调的 ?code=…）抄进来，原样落 app.log 就是敏感串出界。
  return redactUrlInText(picked.replace(/[A-Za-z]:\\[^\s"']*|\/[\w./-]{12,}/g, '<路径>')).slice(0, 300);
}

/* ================================================================== *
 * 1.37.0 [E2] · 登录态体检（契约 v2 §4；裁决 M6 / M7 / Q6 / Q7）
 *
 * 本块的实现红线只有一条，但它决定整块可测性（M6）：**脚本文本只报事实、
 * 主进程纯函数 `parseAuthCheckOutput(facts, opts)` 求值**。
 * 若把 verdict 判断写进脚本文本，四态矩阵就只能靠「真起 Chrome + 真站点」穷举，
 * §4.7 的 15 条单测全部退化成端到端黑盒（失败定位只到「端到端不对」）。
 * ================================================================== */

/** 四种结论（互斥；界面只渲染 verdict） */
const AUTH_VERDICTS = ['logged-in', 'logged-out', 'unknown', 'env-missing'];

/**
 * `verdict → 允许的 reason`（契约 v2 §4.3-1 的表，共 11 个 reason；单测按此表校验互斥性）。
 *
 * 三处与 v1 不同，都是裁决直接改的：
 * 1. `criterion-miss` → `login-feature-absent`（M7：旧名读起来就是「选择器没命中」，踩 §12.6 红线）；
 * 2. `both-miss` → `both-feature-absent`，且与 `no-criterion` 一起从 `unknown` **移到 `logged-out`**
 *    （Q6：unknown 只能留给技术异常，否则它会重新变成最常见结论，功能等于废掉）；
 * 3. `bucket-missing` 从 `env-missing` 移到 `logged-out`（Q2：没有桶是确定事实）；
 *    `unknown` 只剩 `browser-launch-failed` / `navigation-failed` / `script-error`（M7 + Q7）。
 */
const AUTH_REASONS = Object.freeze({
  'logged-in': ['criterion-hit'],
  'logged-out': [
    'login-form',
    'login-url',
    'login-feature-absent',
    'logout-criterion-hit',
    'both-feature-absent',
    'no-criterion',
    'bucket-missing',
  ],
  unknown: ['browser-launch-failed', 'navigation-failed', 'script-error'],
  'env-missing': ['env-missing'],
});

/**
 * 逐字文案（契约 v2 §4.5 的 11 行；单测 `toBe` 全等）。
 *
 * 文案红线（§4.5 表，双面断言）：
 * - `logged-out`：必须含「未登录」、必须指向「试跑」、不许出现「选择器未命中」
 *   「没命中这条定位器」「弹出的窗口」「窗口里登录」；
 * - `unknown`：必须含「无法判断」，不许出现「已登录」「未登录」；
 * - `env-missing`：必须说缺什么（「没找到/不存在/没有」），不许以「无法判断」开头。
 */
const AUTH_MSG = Object.freeze({
  'logged-in/criterion-hit': '已登录（命中已登录特征）',
  'logged-out/login-form': '未登录：页面停在登录页，请到「试跑」打开页面登录后重试',
  'logged-out/login-url': '未登录：页面停在登录页，请到「试跑」打开页面登录后重试',
  'logged-out/login-feature-absent': '未登录：页面上找不到已登录特征。请先到「试跑」重新登录；登录后仍这样，请确认「已登录特征」元素是否还对',
  'logged-out/logout-criterion-hit': '未登录（命中未登录特征），请到「试跑」登录后重试',
  'logged-out/both-feature-absent': '未登录：已登录特征与未登录特征都没命中。请先到「试跑」重新登录；登录后仍这样，请确认两条特征元素是否还对',
  'logged-out/no-criterion': '未登录（没有配置「已登录特征」，按未登录处理）：请到「试跑」打开页面登录一次',
  'logged-out/bucket-missing': '未登录：这个站点的这个账号还没有登录态目录，请到「试跑」登录一次',
  'unknown/browser-launch-failed': '无法判断：浏览器没能启动，请重试（若一直失败请检查本机 Chrome 是否可用）',
  'unknown/navigation-failed': '无法判断：页面没能打开（超时或导航失败），请重试',
  'unknown/script-error': '无法判断：页面脚本执行出错，请重试（详情见应用日志）',
});

/** 环境缺项（`env-missing/env-missing`）的四条既有文案，按缺项复用，不自创 */
const AUTH_ENV_MSG = Object.freeze({
  node: ERR.noNode,
  playwright: ERR.noPlaywright,
  browser: ERR.noBrowser,
  dir: ERR.dirMissing,
});

/** 体检通道的错误码（契约 v2 §2.2 的新增导出；只有这三条走 `success:false`） */
const ERR_AUTH = Object.freeze({
  badArgs: 'bad-args',
  busy: 'busy',
  internal: 'internal',
  env: AUTH_ENV_MSG,
});

/**
 * 体检的三段预算（调用方只能压小；契约 v2 §4.4）。
 * @param {unknown} timeoutMs
 * @returns {{ launch: number, goto: number, detect: number, total: number }}
 */
function computeAuthBudget(timeoutMs) {
  const asked = Number(timeoutMs);
  const total = Number.isFinite(asked) && asked > 0
    ? Math.min(AUTH_BUDGET.total, Math.max(5000, Math.floor(asked)))
    : AUTH_BUDGET.total;
  return {
    launch: Math.min(AUTH_BUDGET.launch, total),
    goto: Math.min(AUTH_BUDGET.goto, total),
    detect: Math.min(AUTH_BUDGET.detect, total),
    total,
  };
}

/**
 * 归一一条「特征定位器」（kind 复用 `KINDS` 10 值，不另写清单；§4.2 第 ⑤ 步）。
 * @param {unknown} criterion
 */
function normalizeAuthCriterion(criterion) {
  if (criterion == null) return { ok: true, value: null };
  const c = typeof criterion === 'object' ? criterion : {};
  const kind = str(c.kind);
  if (!KINDS.includes(kind)) return { ok: false, code: 'bad-args', error: ERR.badKind(kind) };
  const locator = typeof c.locator === 'string' ? c.locator : '';
  if (!locator.trim()) return { ok: false, code: 'bad-args', error: ERR.emptyLocator };
  if (locator.length > MAX_LOCATOR_LEN) return { ok: false, code: 'bad-args', error: ERR.longLocator };
  const row = { kind, locator };
  if (kind === 'role') {
    const roleName = str(c.roleName);
    if (!roleName) return { ok: false, code: 'bad-args', error: ERR.roleNeedsName };
    if (roleName.length > MAX_ROLE_NAME_LEN) return { ok: false, code: 'bad-args', error: ERR.longRoleName };
    row.roleName = roleName;
  }
  if (kind === 'pw') {
    // 体检要给出**确定**结论，pw 链是近似实现（试跑自己都要标 skip），这里不解析
    return { ok: false, code: 'bad-args', error: ERR.pwUnsupported };
  }
  return { ok: true, value: row };
}

/**
 * 校验 `el:auth-check` 的入参（契约 §4.2 ③–⑥ 步；①②由 IPC 层先做）。
 *
 * ⚠️ 这里**不算 hash**：`crypto` 不在本模块（§2.3-1 的 require 计数红线），
 * 桶键与 hash 由 `electron/el-profile-store.js` 算（IPC 层算好再往下传）。
 *
 * @param {any} input
 */
function validateAuthCheckArgs(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const dir = str(raw.dir);
  if (!dir) return { ok: false, code: 'bad-args', error: ERR.emptyDir };
  if (raw.dirExists === false) return { ok: false, code: 'bad-args', error: ERR.dirMissing };

  const urlRaw = str(raw.url);
  const originRaw = str(raw.origin);
  if (!urlRaw && !originRaw) return { ok: false, code: 'bad-args', error: ERR.badUrl };
  if (urlRaw && !/^https?:\/\/\S+$/i.test(urlRaw)) return { ok: false, code: 'bad-args', error: ERR.badUrl };
  if (!urlRaw && !/^https?:\/\/\S+$/i.test(originRaw)) return { ok: false, code: 'bad-args', error: ERR.badUrl };

  const accountAlias = String(raw.accountAlias == null ? '' : raw.accountAlias).trim().replace(/\s+/g, ' ');
  if (accountAlias.length > ALIAS_MAX_LEN) return { ok: false, code: 'bad-args', error: ERR.longAlias };

  const c = normalizeAuthCriterion(raw.criterion);
  if (!c.ok) return c;
  const lc = normalizeAuthCriterion(raw.logoutCriterion);
  if (!lc.ok) return lc;

  return {
    ok: true,
    dir,
    // 都给了以 url 打开、origin 只算桶键（§4.2）
    url: urlRaw || originRaw,
    origin: urlRaw || originRaw,
    accountAlias,
    criterion: c.value,
    logoutCriterion: lc.value,
    budget: computeAuthBudget(raw.timeoutMs),
    createBucket: raw.createBucket !== false,
    migrateLegacy: raw.migrateLegacy === true,
  };
}

/**
 * 登录信号的**唯一判定处**（纯函数，契约 §4.3-1 第 3 层；裁决 M6/M10）。
 *
 * 事实来自脚本文本（`hasPasswordInput` 与最终 `url`），「像不像登录页」在主进程算 ——
 * 因此 §4.6 的正则漂移点只留 `AUTH_LOGIN_RE_SOURCE` 一处，测试可提取比对。
 *
 * 已知误报（M10，契约 §4.3-2，**本批不修**）：`auth` 是子串匹配，`/author`、`/interview`
 * 会命中 → 期望行为，已登记为回归集；实现方顺手修正则会撞红同源性单测。
 *
 * @param {{ hasPasswordInput?: boolean|null, url?: string, reSource?: string }} input
 * @returns {{ hasPasswordInput: boolean, loginUrl: boolean, login: boolean }}
 */
function loginSignalOf(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const hasPasswordInput = raw.hasPasswordInput === true;
  const source = str(raw.reSource) || AUTH_LOGIN_RE_SOURCE;
  let loginUrl = false;
  try {
    loginUrl = new RegExp(source, 'i').test(String(raw.url == null ? '' : raw.url));
  } catch {
    loginUrl = false;
  }
  return { hasPasswordInput, loginUrl, login: hasPasswordInput || loginUrl };
}

/** 超时是**注入的布尔**（M8）：真到墙时调用方传 true，单测直接传，不靠在函数里读时钟 */
function withTimedOut(result, opts) {
  if (!(opts && opts.timedOut === true)) return result;
  return Object.assign({}, result, { truncated: true, truncatedReason: 'timeout' });
}

/**
 * 四态求值（**唯一**结论来源；契约 §4.3-1 求值顺序写死，先命中先返回）。
 *
 * 入参 `facts` = 脚本经哨兵回报的 `AuthFacts`（§4.3-0 的 8 个字段）；
 * `opts` = `{ timedOut?, envMissing?, bucketMissing?, launchFailed? }`
 * （第 0/1/2 层的事实由 IPC 层探测好传进来，本函数不碰 fs、不碰进程、不读时钟）。
 *
 * ⚠️ 本函数里**不许**出现 `Date.now` / `setTimeout` / `await`（§4.7-9 的文本判据）。
 *
 * @param {any} facts
 * @param {any} [opts]
 * @returns {{ verdict: 'logged-in'|'logged-out'|'unknown'|'env-missing', reason: string, message: string, truncated?: boolean, truncatedReason?: string }}
 */
function parseAuthCheckOutput(facts, opts) {
  const f = facts && typeof facts === 'object' ? facts : {};
  const o = opts && typeof opts === 'object' ? opts : {};
  const pick = (verdict, reason) => ({ verdict, reason, message: AUTH_MSG[verdict + '/' + reason] || '' });

  // 第 0 层：环境自检（起浏览器之前就知道的缺项；文案按缺项复用既有四句）
  const env = str(o.envMissing);
  if (env) {
    return { verdict: 'env-missing', reason: 'env-missing', message: AUTH_ENV_MSG[env] || ERR.internal };
  }

  // 第 1 层：桶不存在 = 没有登录态（Q2：确定事实，落 logged-out，不许 unknown）
  if (o.bucketMissing === true) return withTimedOut(pick('logged-out', 'bucket-missing'), o);

  // 第 2 层：launch 失败 / 导航失败 / 脚本异常 → unknown（M7 + Q7：unknown 只剩这三类）
  if (o.launchFailed === true) return withTimedOut(pick('unknown', 'browser-launch-failed'), o);
  if (isStr(f.scriptError)) return withTimedOut(pick('unknown', 'script-error'), o);
  if (isStr(f.navError)) return withTimedOut(pick('unknown', 'navigation-failed'), o);
  // 计数字段只允许「非负整数或 null」：负数 / NaN / Infinity 都是**没量到**（技术异常），
  // 绝不能当成「量到 0 个」往下走去报 login-feature-absent（review-code R2 的假 logged-out）。
  const badCount = (v) => typeof v === 'number' && (!Number.isFinite(v) || v < 0);
  if (badCount(f.criterionHit) || badCount(f.logoutCriterionHit)) {
    return withTimedOut(pick('unknown', 'script-error'), o);
  }

  // 超时且还没拿到第 3 层证据（连密码框与最终 URL 都没有）→ 只能报「没验成」
  const hasLayer3Evidence = typeof f.hasPasswordInput === 'boolean' || isStr(f.url);
  if (o.timedOut === true && !hasLayer3Evidence) return withTimedOut(pick('unknown', 'navigation-failed'), o);

  // 第 3 层：登录特征（一票否决，先于第 4 层 —— 有密码框就不许报已登录）
  const signal = loginSignalOf({ hasPasswordInput: f.hasPasswordInput, url: f.url });
  if (signal.hasPasswordInput) return withTimedOut(pick('logged-out', 'login-form'), o);
  if (signal.loginUrl) return withTimedOut(pick('logged-out', 'login-url'), o);

  // 第 4 层：配了「已登录特征」（null = 未配置，与 0 = 配了但没命中，是两件事）
  if (typeof f.criterionHit === 'number') {
    if (f.criterionHit > 0) return withTimedOut(pick('logged-in', 'criterion-hit'), o);
    if (f.logoutCriterionHit == null) return withTimedOut(pick('logged-out', 'login-feature-absent'), o);
    if (Number(f.logoutCriterionHit) > 0) return withTimedOut(pick('logged-out', 'logout-criterion-hit'), o);
    return withTimedOut(pick('logged-out', 'both-feature-absent'), o);
  }

  // 第 5 层：没配 criterion（默认档，Q6：按未登录处理，文案显式说明）
  return withTimedOut(pick('logged-out', 'no-criterion'), o);
}

/**
 * 把子进程的哨兵输出转成 `AuthFacts`（§4.3-0 的 8 个字段）。
 * 缺字段一律补成「未知」（`null`），**绝不**补成 `false`/0 —— 那样会把「没量到」说成「没命中」。
 *
 * @param {any} parsed
 */
function authFactsOf(parsed) {
  const p = parsed && typeof parsed === 'object' ? parsed : {};
  const f = p.facts && typeof p.facts === 'object' ? p.facts : {};
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    url: typeof f.url === 'string' ? f.url : '',
    hasPasswordInput: typeof f.hasPasswordInput === 'boolean' ? f.hasPasswordInput : null,
    criterionHit: num(f.criterionHit),
    logoutCriterionHit: num(f.logoutCriterionHit),
    readyState: str(f.readyState),
    navError: isStr(f.navError) ? String(f.navError) : (isStr(p.navError) ? String(p.navError) : null),
    scriptError: isStr(f.scriptError) ? String(f.scriptError) : null,
    ms: num(f.ms) == null ? num(p.ms) : num(f.ms),
  };
}

/**
 * 从**体检子进程的输出**求四态（纯函数）。
 *
 * 只负责把「阶段」翻译成事实，然后交给 `parseAuthCheckOutput`：
 *   - `phase:'launch'` → `launchFailed`（Q7：装了但起不来 = `unknown/browser-launch-failed`）
 *   - `phase:'goto'`   → `navError`（导航超时/失败 = `unknown/navigation-failed`）
 *   - 其它失败         → `scriptError`（`unknown/script-error`）
 *
 * @param {any} parsed
 * @param {any} [opts] 透传 `timedOut` / `envMissing` / `bucketMissing`
 */
function verdictFromProbe(parsed, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (o.envMissing || o.bucketMissing === true) return parseAuthCheckOutput(null, o);
  const p = parsed && typeof parsed === 'object' ? parsed : null;
  if (!p) return parseAuthCheckOutput(null, Object.assign({}, o, { timedOut: true }));
  const facts = authFactsOf(p);
  if (p.ok !== true) {
    const phase = str(p.phase);
    const err = isStr(p.error) ? String(p.error) : '';
    if (phase === 'launch') return parseAuthCheckOutput(facts, Object.assign({}, o, { launchFailed: true }));
    if (phase === 'goto') {
      // 导航失败：把 error 落成 navError（脚本只报「哪一阶段、什么错」这个事实）
      return parseAuthCheckOutput(Object.assign({}, facts, { navError: err || facts.navError || 'navigation-failed' }), o);
    }
    // 其它阶段（detect）抛错 → 脚本异常
    return parseAuthCheckOutput(Object.assign({}, facts, { scriptError: err || facts.scriptError || 'script-error' }), o);
  }
  return parseAuthCheckOutput(facts, o);
}

/**
 * 生成体检子进程要跑的临时 `.mjs` 全文（契约函数名 `buildAuthCheckScript`）。
 *
 * 边界与试跑完全一致：**主进程不 require('playwright')**，这里只生成脚本文本，
 * Playwright 只在子进程里由 node 解析；profile 目录走 `PM_EL_PROFILE` 环境变量。
 *
 * 裁决 M6 / §4.3-0：脚本**只报事实**（8 字段），不判 verdict、不写第二份登录正则字面量。
 * 正则源文本随 INPUT 下发（§4.6-3 要求脚本里能看到同一份源做同源校对），求值在主线。
 *
 * @param {{ url: string, budget?: any, criterion?: any, logoutCriterion?: any, loginReSource?: string }} input
 * @returns {string}
 */
function buildAuthCheckScript(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const url = str(raw.url);
  const budget = raw.budget && typeof raw.budget === 'object' ? raw.budget : computeAuthBudget(0);
  const payload = JSON.stringify({
    // S-09：落盘内容不含 query/hash；运行期真值由 PM_EL_URL 环境变量给
    url: redactUrlInText(url),
    criterion: raw.criterion || null,
    logoutCriterion: raw.logoutCriterion || null,
    loginRe: str(raw.loginReSource) || AUTH_LOGIN_RE_SOURCE,
  }, null, 2);
  const b = JSON.stringify(budget);
  return makeAuthScriptText(payload, b);
}

/**
 * 脚本正文（单独一个函数只为让 `buildAuthCheckScript` 保持「只拼参数」的形态；
 * 正文里的 `${...}` 都是**生成的脚本**自己的插值，在主进程侧由这里一次性求值）。
 */
function makeAuthScriptText(payload, budgetJson) {
  return `// 由「元素库 · 登录态体检」即时生成，跑完就删（不进仓库、不进 vault）。
// 只报事实（url / 密码框 / 特征命中数 / readyState / 导航与脚本错误 / ms），结论由主进程算。
import { chromium } from 'playwright';

const SENTINEL = ${JSON.stringify(AUTH_SENTINEL)};
const INPUT = ${payload};
const BUDGET = ${budgetJson};
const PROFILE = process.env.PM_EL_PROFILE || '';
// S-09：真实 URL（含 query/hash）只走环境变量，不落盘
const TARGET_URL = process.env.PM_EL_URL || INPUT.url;

function emit(payload) {
  // 单独一行 + 哨兵：stdout 里还混着 Playwright 自己的日志，主进程按行找最后一条
  process.stdout.write('\\n' + SENTINEL + JSON.stringify(payload) + '\\n');
}

/** 与试跑同一套 10 种定位方式（kind 白名单在纯函数层，脚本只做方法调用，不拼代码） */
function locatorFor(page, c) {
  if (!c) return null;
  if (c.kind === 'css') return page.locator(c.locator);
  if (c.kind === 'xpath') return page.locator('xpath=' + c.locator);
  if (c.kind === 'text') return page.getByText(c.locator);
  if (c.kind === 'role') return page.getByRole(c.locator, (c.roleName && String(c.roleName).trim()) ? { name: c.roleName } : {});
  if (c.kind === 'label') return page.getByLabel(c.locator);
  if (c.kind === 'placeholder') return page.getByPlaceholder(c.locator);
  if (c.kind === 'alttext') return page.getByAltText(c.locator);
  if (c.kind === 'title') return page.getByTitle(c.locator);
  if (c.kind === 'testid') return page.getByTestId(c.locator);
  return null;
}

const started = Date.now();
let ctx = null;
let phase = 'launch';
try {
  ctx = await chromium.launchPersistentContext(PROFILE, {
    headless: false,
    channel: 'chrome',
    viewport: null,
    timeout: BUDGET.launch,
  });
  const page = ctx.pages()[0] || await ctx.newPage();
  page.setDefaultTimeout(BUDGET.detect);

  phase = 'goto';
  let navError = null;
  try {
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: BUDGET.goto });
  } catch (e) {
    navError = String((e && e.message) || e);
  }
  if (navError) {
    emit({ phase: 'goto', error: navError, ms: Date.now() - started });
  } else {
    phase = 'detect';
    const dom = await page.evaluate(() => ({
      hasPasswordInput: !!document.querySelector('input[type="password"]'),
      readyState: String(document.readyState || ''),
      url: String(location.href),
    }));

    // null = 没配（与 0 = 配了但没命中是两件事）；
    // review-code R2：locator 求值**抛错**属于技术异常，绝不许编码成 -1 —— 那会让求值侧把
    // 「脚本挂了」误读成「量到 0 个」（会把技术故障说成确定的业务结论，违反 M7）。
    // 抛错时该字段保持 null，并把错误写进 scriptError 事实，判定交给主进程。
    let criterionHit = null;
    let logoutCriterionHit = null;
    let scriptError = null;
    if (INPUT.criterion) {
      try {
        criterionHit = await locatorFor(page, INPUT.criterion).count();
      } catch (e) {
        scriptError = 'criterion: ' + String((e && e.message) || e);
      }
    }
    if (INPUT.logoutCriterion) {
      try {
        logoutCriterionHit = await locatorFor(page, INPUT.logoutCriterion).count();
      } catch (e) {
        scriptError = (scriptError ? scriptError + ' / ' : '') + 'logoutCriterion: ' + String((e && e.message) || e);
      }
    }

    emit({
      ok: true,
      phase: 'detect',
      facts: {
        url: dom.url,
        hasPasswordInput: dom.hasPasswordInput,
        criterionHit: criterionHit,
        logoutCriterionHit: logoutCriterionHit,
        readyState: dom.readyState,
        navError: null,
        // 特征求值抛错时这里非空 → 主进程按技术异常处理（R2：不许伪装成「量到 0 个」）
        scriptError: scriptError,
        ms: Date.now() - started,
      },
    });
  }
} catch (e) {
  emit({ phase: phase, error: String((e && e.message) || e), ms: Date.now() - started });
} finally {
  if (ctx) { try { await ctx.close(); } catch (e) { /* 关不掉也要让进程退出 */ } }
}
`;
}

/** 旧名保留（1.37 v1 期间用过的内部名；正式名以 `buildAuthCheckScript` 为准，实现只有一份） */
const buildAuthScript = buildAuthCheckScript;
/** 旧名保留（同上；正式名 `parseAuthCheckOutput`） */
const resolveAuthVerdict = parseAuthCheckOutput;
/** 旧名保留（同上；正式名 `validateAuthCheckArgs`） */
const validateAuthArgs = validateAuthCheckArgs;

/**
 * 从体检子进程 stdout 里取最后一条结果（哨兵 + JSON）。半截 / 坏 JSON → null。
 * @param {string} stdout
 * @returns {any|null}
 */
function parseAuthOutput(stdout) {
  const text = typeof stdout === 'string' ? stdout : '';
  const idx = text.lastIndexOf(AUTH_SENTINEL);
  if (idx < 0) return null;
  const line = text.slice(idx + AUTH_SENTINEL.length).split(/\r?\n/)[0];
  if (!line || !line.trim()) return null;
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 体检回执里给界面看的地址：只留 `origin + pathname`（**丢掉 query 与 hash**，
 * 里面常带 token / ticket；口径同 `electron/hit-args.js` 的脱敏 url）。
 * @param {string} url
 * @returns {string}
 */
function maskUrl(url) {
  try {
    const u = new URL(String(url == null ? '' : url).trim());
    return u.origin + u.pathname;
  } catch {
    return '';
  }
}

/* ================================================================== *
 * 1.37.0 · 出界文本脱敏（review-sec S-01 / S-02）
 *
 * 为什么要单独一组：`facts.url` 是子进程回报的**最终地址**（`String(location.href)`），
 * SSO 回调常带 `?code=…` / `#access_token=…`；Playwright 的导航报错也常把整条 URL 抄进来。
 * 这些值有两条出界通道：① IPC 回包（`facts.url` / `navError` / `scriptError`）；
 * ② 主进程日志（`logAuth` 的 detail 落 `logs/app.log`）。
 * 两条都必须先过这里，「日志里不打整段敏感串」是 secure-coding 的红线。
 * ================================================================== */

/**
 * 把文本里的 `?query` 与 `#fragment` 段抹掉（URL 只保留 scheme://host/path）。
 *
 * 处理三种形态，缺一不可（只做第一种会漏掉 Playwright 拼接出来的裸 query）：
 *   1. 完整 URL：`https://host/x/callback?code=abc#access_token=x` → `https://host/x/callback`
 *   2. 裸 query/fragment 片段：`… ?code=abc` / `… #token` → ` …`
 *   3. 引号里的同上（1、2 的正则都停在空白/引号/尖括号处）
 *
 * @param {unknown} text
 * @returns {string}
 */
function redactUrlInText(text) {
  const raw = String(text == null ? '' : text);
  if (!raw) return '';
  let out = raw;
  // ① 带 scheme 的 URL：只留 origin + pathname（把 ?…/#… 整段砍掉）
  out = out.replace(/((?:https?|file|wss?|ftp):\/\/[^\s"'<>?#]+)[?#][^\s"'<>]*/gi, '$1');
  // ② 剩下的裸 query / fragment 段（没有 scheme 的）
  out = out.replace(/[?#][^\s"'<>]*/g, '');
  return out;
}

/**
 * 出参用的 `AuthFacts` 脱敏：`url` 走 `maskUrl`（去 query/hash，保留 origin+pathname），
 * `navError` / `scriptError` 走 `redactUrlInText`（错误原文里常夹着整条 URL）。
 *
 * 注意：**求值用的是原始 facts**（`parseAuthCheckOutput` 要按真实 URL 判登录页），
 * 本函数只用于回包/日志这种出界面 —— 顺序不能颠倒，否则登录判据会被脱敏改掉。
 *
 * @param {any} facts
 * @returns {any}
 */
function sanitizeAuthFacts(facts) {
  const f = facts && typeof facts === 'object' ? facts : {};
  return Object.assign({}, f, {
    url: maskUrl(f.url),
    navError: f.navError == null ? null : redactUrlInText(f.navError),
    scriptError: f.scriptError == null ? null : redactUrlInText(f.scriptError),
  });
}

/**
 * `el:auth-check` 的**对外错误码封闭集**（契约 §4.2：只有 bad-args / busy / internal）。
 *
 * `hash-collision` / `legacy-exists` / `legacy-missing` / `legacy-move-failed` 这类是
 * **内部**码：只进日志，出参一律收敛成 `internal` + 固定文案（review-code R7）。
 *
 * @param {unknown} code
 * @returns {'bad-args'|'busy'|'internal'}
 */
function authErrorCode(code) {
  const c = String(code == null ? '' : code);
  return (c === 'bad-args' || c === 'busy' || c === 'internal') ? c : 'internal';
}

/* ================================================================== *
 * 1.37.0 · 评审必修项（t29）的纯函数
 * ================================================================== */

/**
 * 抹掉注释与字符串字面量（review-sec S-07②：给「依赖导入自检」的源码扫描用）。
 *
 * **必须一趟交替匹配**（`/注释|字符串/` 的 leftmost 语义）：如果先把行注释删掉再处理字符串，
 * 那么 `'https://host'`、`'a//b'` 里的 `//` 会被误当注释起点，把同一行后面的代码抹掉 →
 * 「被当标识符用过」漏检（自检假绿）。一趟匹配时，引号先开启字符串匹配，
 * 字符串内部的 `//` 就不会被当注释。
 *
 * @param {unknown} text
 * @returns {string} 注释位置变空格、字符串位置变 `''`，其余原样
 */
function stripCommentsAndStrings(text) {
  const raw = String(text == null ? '' : text);
  return raw.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g,
    (m) => (m.startsWith('/*') || m.startsWith('//') ? ' ' : "''")
  );
}

/**
 * 安全地读一段源码（review-sec S-07①：`readFileSync(__filename)` 在 asar/EACCES 下会抛，
 * 而逃生口 `PM_EL_IMPORT_AUDIT=off` 只在抛错之后才判 → **救不了**）。
 *
 * 读不到就降级返回 `{ ok:false }`（调用方只打日志、绝不再抛），保证启动不被打死。
 *
 * @param {() => string} readFn
 * @returns {{ ok: true, text: string } | { ok: false, reason: string }}
 */
function readSourceSafely(readFn) {
  try {
    const text = typeof readFn === 'function' ? readFn() : '';
    if (typeof text !== 'string') return { ok: false, reason: 'not-a-string' };
    return { ok: true, text };
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e).slice(0, 120) };
  }
}

/**
 * 别名是否「疑似 PII」（review-sec S-14）：`__buckets.json` 是明文索引，
 * 用户很容易把邮箱/手机号填进「账号别名」→ 明文 PII 落盘。
 *
 * 命中后索引里**不写别名原文**（改存摘要），只保留 `accountAliasRedacted: true`。
 * 判据保守（宁可多判一会）：邮箱 / 手机号（11 位大陆号）/ 任意含 `@` 的长串 / 15 或 18 位数字（证件号形态）。
 *
 * @param {unknown} alias
 * @returns {boolean}
 */
function looksLikePiiAlias(alias) {
  const a = String(alias == null ? '' : alias).trim();
  if (!a) return false;
  if (/[\w.+-]+@[\w-]+\.[\w.-]+/.test(a)) return true; // 邮箱
  if (/(?<!\d)1[3-9]\d{9}(?!\d)/.test(a)) return true; // 大陆手机号
  if (/^\d{15}$|^\d{17}[\dXx]$/.test(a)) return true; // 证件号形态
  return false;
}

/**
 * 清理通道的来源校验（review-sec S-05：不许对「任意 `<目录>/.pm-profile`」递归删除）。
 *
 * 纯字符串判据（不碰磁盘，可单测）：
 *   ① `dir` 非空；
 *   ② **原始入参里不许出现 `..` 段**（先拒穿越，再做归一，避免「归一后看起来合法」）；
 *   ③ 不能是文件系统根（`/`、`C:\`）——那等于「删整盘下的 .pm-profile」；
 *   ④ `.pm-profile` 必须是它的**直接**子路径（`profileDirOf` 已保证，这里再核一次那段）。
 *
 * @param {unknown} dir 调用方给的工作目录
 * @returns {{ ok: true } | { ok: false, code: string, error: string }}
 */
function checkClearTargetDir(dir) {
  const raw = String(dir == null ? '' : dir).trim();
  if (!raw) return { ok: false, code: 'empty-dir', error: ERR.emptyDir };
  const segs = raw.replace(/\\/g, '/').split('/');
  if (segs.some((s) => s === '..')) return { ok: false, code: 'outside', error: ERR.profileOutside };
  const resolved = path.resolve(raw);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) return { ok: false, code: 'outside', error: ERR.profileOutside };
  const root = profileDirOf(raw);
  if (!root || path.basename(root) !== PROFILE_DIR_NAME) {
    return { ok: false, code: 'outside', error: ERR.profileOutside };
  }
  return { ok: true };
}

/**
 * 审计行（review-sec S-04：清理 / 迁移这类**破坏性动作**必须留痕，否则用户报「登录态没了」
 * 时分不清是清理、迁移还是外部原因）。
 *
 * **只允许 4 个字段**：`t`（时间）/ `action` / `hash` / `entries`。
 * 绝不带绝对路径、origin 明文、账号别名、cookie 内容（同 §4.2 的日志口径）。
 *
 * @param {{ action: 'clear'|'migrate', hash?: unknown, entries?: unknown, now?: string }} input
 * @returns {{ t: string, action: string, hash: string, entries: number }}
 */
function buildAuditLine(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const action = raw.action === 'migrate' ? 'migrate' : 'clear';
  // hash 只允许 16 进制（64 位以内）：脏值一律丢空，避免把路径之类的东西写进审计行
  const h = String(raw.hash == null ? '' : raw.hash).trim().toLowerCase();
  const hash = /^[0-9a-f]{1,64}$/.test(h) ? h : '';
  const n = Number(raw.entries);
  return {
    t: typeof raw.now === 'string' && raw.now ? raw.now : new Date().toISOString(),
    action,
    hash,
    entries: Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0,
  };
}

module.exports = {
  MAX_ITEMS,
  MAX_LOCATOR_LEN,
  MAX_ROLE_NAME_LEN,
  KINDS,
  BUDGET,
  PROFILE_DIR_NAME,
  SCRIPT_PREFIX,
  RESULT_SENTINEL,
  MASK,
  ERR,
  maskPath,
  profileDirOf,
  isInsideProfile,
  isInsidePath,
  computeBudget,
  validateTrialArgs,
  buildTrialScript,
  parseTrialOutput,
  buildDeps,
  pwChainPlan,
  summarizeChildError,
  // ---- 1.37.0：桶键/索引的纯函数**不在本模块**（契约 v2 §2.3-2b） ----
  // 它们与 fs 编排一起在 electron/el-profile-store.js（那边可注入 fsLike / hashOf）。
  // 这里只留一个共用的字符上限与提示文案（ERR / MSG 是逐字文案的唯一真源）。
  ALIAS_MAX_LEN,
  MSG,
  // ---- 1.37.0 [E2] 登录态体检（契约 v2 §4） ----
  AUTH_BUDGET,
  AUTH_LOGIN_RE_SOURCE,
  AUTH_SENTINEL,
  AUTH_VERDICTS,
  AUTH_REASONS,
  AUTH_MSG,
  AUTH_ENV_MSG,
  ERR_AUTH,
  computeAuthBudget,
  normalizeAuthCriterion,
  validateAuthCheckArgs,
  loginSignalOf,
  parseAuthCheckOutput,
  authFactsOf,
  verdictFromProbe,
  buildAuthCheckScript,
  parseAuthOutput,
  maskUrl,
  redactUrlInText,
  sanitizeAuthFacts,
  authErrorCode,
  stripCommentsAndStrings,
  readSourceSafely,
  looksLikePiiAlias,
  checkClearTargetDir,
  buildAuditLine,
  // 旧名保留（v1 内部名，实现同一份；新代码请用上面带 Check 的名字）
  validateAuthArgs,
  buildAuthScript,
  resolveAuthVerdict,
};
