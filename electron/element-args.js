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
 * 1.41.0（F1）：`testid` 归一 —— 与 `src/utils/codegen/pageobject.ts` 的 `normalizeTestId` **同源**。
 *
 * 为什么 CJS 层要有副本：生成脚本跑在子进程里，主进程的 TS 模块 `require` 不到；
 * 本仓对这个问题的既有做法就是「两份实现 + parity 单测锁死」
 * （见 `hit-args.js:54` 的 `POM_LOCATOR_KINDS` 说明）。判据在 `pageobjectTestId.test.ts`：
 * 同一组输入在两边必须得到逐字相同的结果。
 *
 * 语义：Playwright 的 `getByTestId(x)` 要的是**属性值**，而用户常按 CSS 直觉填
 * `[data-testid="x"]`。两种都收，统一剥成值 —— 否则试跑 0 命中、生成物也 0 命中。
 */
const TEST_ID_SELECTOR_RE = /^\[\s*data-testid\s*=\s*["']?([^"'\]]+?)["']?\s*\]$/i;

function normalizeTestId(raw) {
  const s = String(raw == null ? '' : raw).trim();
  const m = TEST_ID_SELECTOR_RE.exec(s);
  return m ? m[1].trim() : s;
}

/** 把一条测试项 / 体检判据里的 testid 归一（其它 kind 原样返回新对象，不改入参） */
function withNormalizedTestId(item) {
  if (!item || typeof item !== 'object') return item;
  if (String(item.kind == null ? '' : item.kind).trim().toLowerCase() !== 'testid') return item;
  return { ...item, locator: normalizeTestId(item.locator) };
}

/**
 * 1.41.2（评审 K-04 / 台账 v1.41.2 B1-18）：testid 值「**形似选择器但剥不掉**」的判别与告警文案。
 *
 * 背景：`normalizeTestId` 只吃严格形态 `[data-testid="x"]`，下面这些写法都**剥不掉**，会被原样当
 * 属性值送进 `getByTestId()` —— 生成物编译得过、运行期 0 命中，而中间没有任何提示：
 *   ① 多属性 `[data-testid="x"][data-role="y"]`；② 值含 `]`；③ 转义引号；④ 无值 `[data-testid]`；
 *   ⑤ 前导组合 `div[data-testid="x"]`；⑥ 别名 `[data-test-id="x"]`。
 *
 * ⚠️ 这里只做**判别**，不改 `normalizeTestId` 的签名与返回值（它是双份实现 + 11 组 parity 样本锁着的，
 * 见 `pageobjectTestId.test.ts`）；告警由调用方压进各自既有的 `warnings` 通道，**不改变成功分支**。
 *
 * ⚠️ 触发面（1.41.2 B1-b，队长裁定「收窄主进程、不放宽渲染层」）：**剥失败 且 形似 `data-test-?id`**。
 *
 * 原来是 `/[[\]=]/`（只要含 `[` / `]` / `=` 就告警），于是一条**合法的 css 选择器**
 * `[data-role="captcha"]` 也会被压上「testid 形似选择器但无法解析」。这是**假告警**：
 *   ① 用户可能故意写 css，被说成「无法解析」会训练他忽略 warnings（评审 A-05 批过的正是这个病）；
 *   ② 文案本体写的是「**testid** 形似选择器」，对 data-role 选择器说这句话本身就是**事实错误**。
 * 收窄后与渲染层 `pageobject.ts` 的 `TEST_ID_LOOKALIKE_SHAPE_RE` 同一判据；两侧触发面由
 * `elementArgs.test.ts` 的 8 组 parity 样本一一对应锁死（不是只锁文案）。
 *
 * @param {unknown} raw 用户填的 testid 定位值（**归一之前**的原串）
 * @returns {string} 需要告警时的整句文案；不需要告警时回空串
 */
const TEST_ID_LOOKALIKE_SHAPE_RE = /data-test-?id/i;
const TEST_ID_LOOKALIKE_MSG = (loc) =>
  `testid 形似选择器但无法解析，已按属性值处理：${loc}（请只填属性值，如 captcha；这种写法可能 0 命中）`;

function testIdLookalikeWarning(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  // 剥成功了（`[data-testid="x"]` → `x`）→ 没有任何问题，不许误报
  if (normalizeTestId(s) !== s) return '';
  /*
   * 只剩「确实在说 testid 却写了选择器形态」这一种才提示：
   * `[data-role="x"]` / `#id` / `.cls` / `login-btn` 都不命中（它们没在说 testid，不该被指责）。
   */
  if (!TEST_ID_LOOKALIKE_SHAPE_RE.test(s)) return '';
  return TEST_ID_LOOKALIKE_MSG(s);
}

/**
 * 三段超时预算（Q5 定稿：launch ≤15s / goto ≤15s / items ≤20s / 总 ≤50s；单条 trial 2s）。
 * 三个分段时间是**脚本内**自己用的（Playwright 的 timeout 参数）；`total` 是**主进程**的硬上限
 * （超了优雅关闭进程树，把已拿到的结果退回）。
 *
 * 1.39.0（④-03）：多一个 `waitLogin` —— 「登录页常驻等待」的脚本内上限，恒等于 `total - LOGIN_RESERVE_MS`，
 * 留 3s 余量让主进程在硬墙之前拿到结果，而不是被 taskkill 打断（打断就等于 cookie 没落盘）。
 */
const BUDGET = Object.freeze({
  launch: 15000,
  goto: 15000,
  items: 20000,
  total: 50000,
  trialItem: 2000,
  waitLogin: 47000,
});

/** 持久 profile 的固定子目录名（登录态就存这里；不进 vault / 备份 / 导出） */
const PROFILE_DIR_NAME = '.pm-profile';
/**
 * 1.39.0（④-04 / ④-07）：**桶内**的登录态存档文件（Playwright `storageState` 原样格式）。
 *
 * 为什么必须有它：Chrome **不落盘会话 cookie**（无 `Expires/Max-Age` 的那种），
 * 而 SSO / 内网系统恰恰普遍下发会话 cookie —— 关窗即丢，profile 目录里只剩下持久 cookie。
 * 所以「登录态」不能只靠 profile，必须每次关窗前把 `storageState` 存成这个文件、
 * 下次 `page.goto` 之前用 `ctx.addCookies()` 回放（**不能**用 `launchPersistentContext({storageState})`，
 * 实测会丢掉 `expires:-1` 的会话 cookie）。
 *
 * 它是**桶内文件**（不是新目录、不走新通道）：随桶一起被 `el:profile-clear` 删掉；
 * 位置固定 `<工作目录>/.pm-profile/p-<16hex>/.pm-state.json`；不许进日志 / 出参 / vault / 备份 / 导出。
 */
const STATE_FILE_NAME = '.pm-state.json';
/**
 * 1.39.0（④-03）：`loginRequired` 分支的**常驻等待**参数。
 *
 * 旧行为是「检测到登录页 → emit → 立刻 `ctx.close()`」，实测整段寿命 1.7–1.9s，
 * 用户连密码都来不及输入；而登录态又只有在窗口活着时才会产生。
 * 现在改成：先报一次 `loginRequired`（界面进「等待登录」），然后每 1s 重探测一次，
 * 直到「密码框消失 / URL 不再像登录页 / 用户关窗 / 到预算」，再按正常流程继续跑。
 */
const LOGIN_WAIT_INTERVAL_MS = 1000;
/** 常驻等待给主进程硬墙留的余量（`waitLogin = total - 3000`） */
const LOGIN_RESERVE_MS = 3000;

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
 * 1.39.0（④-03 / AC-CK-07）：`total` 由 15s 提到 **180 s**。
 * 依据：不覆盖人工登录时间就永远来不及登录（t2 实测窗口只活 1.7–1.9s）。
 * `launch/goto/detect` 是**脚本内**单段上限（照旧），`total` 只是主进程硬墙；
 * `waitLogin = total - LOGIN_RESERVE_MS` 是「登录页常驻等待」的上限。
 */
const AUTH_BUDGET = Object.freeze({
  launch: 10000,
  goto: 8000,
  detect: 3000,
  total: 180000,
  waitLogin: 177000,
});

/**
 * 1.39.0（④-03 / AC-CK-07）：体检 `timeoutMs` 的下限 clamp。
 *
 * 渲染层允许多给（30s..900s，见契约 §4.2 ④-03），主进程侧把**小于 30s** 的请求抬到 30s：
 * 比 30s 更小的墙几乎必然在人工登录完成前到点，属于「一定失败」的入参。
 */
const AUTH_CLAMP_MIN = 30000;

/**
 * 登录判据的**正则源文本**（不含定界符）。
 *
 * 1.40（ADR-6）：从「子串正则」改为「**路径段正则**」，并**去掉 `auth`**。
 *
 * 为什么必须改（A1 的根因）：
 *   - 旧值 `'login|signin|sign-in|sso|passport|auth'` 对**整条 URL** 做子串匹配，
 *     于是 `/author/42`、`/oauth-callback`、`/interview`（含 `auth` 子串？不含，但 `/author` 含）
 *     全被误判成登录页；
 *   - 用户实际地址 `http://host:32168/sso?...` 的 pathname 就是 `/sso` —— 只要最终 URL 里含 `sso`
 *     就恒判 `logged-out/login-url`，与是否真登录无关。
 *
 * 1.40 起三份同义判据（试跑脚本 / 体检脚本 / 点验脚本）**收敛到这一份常量**：
 * 脚本侧一律 `var LOGIN_RE = ${JSON.stringify(AUTH_LOGIN_RE_SOURCE)}` 注入，不再各写一份字面量。
 * 判据只作用于 `URL.pathname`（**不含 query / hash**），由 `loginUrlOf` 统一实现。
 *
 * 路径段边界（`(^|/)…(/|$)`）是必须的：裸子串会让 `/loginx`、`/mysso`、`/login-page` 全部命中。
 */
const AUTH_LOGIN_RE_SOURCE = '(^|/)(login|signin|sign-in|sso|passport)(/|$)';

/**
 * 「已登录特征」的内置选择器（1.40 ADR-6）。
 *
 * 与 `electron/hit-args.js` 的 `loggedInMarkers` **逐字相同**（契约要求），
 * 两处都从这一份常量注入，脚本里不再有第二份字面量。
 *
 * 用途（裁决 S1-5）：用户**默认没配** criterion（`AuthCheckPanel` 的输入框初始是空串），
 * 而他的地址 pathname 就是 `/sso` —— 只靠 URL 判据他永远拿不到「已登录」。
 * 所以「头像 / 退出入口 / 用户容器」命中要能作为**已登录证据**（`loginSignalOf` 第 2.5 步）。
 */
const SIGNED_IN_MARKER_SELECTOR =
  '[data-user],[data-current-user],[data-logout],[data-account],' +
  '[aria-label*="退出"],[title*="退出"],[aria-label*="个人中心"],[title*="个人中心"]';

/**
 * `visible` 判据源码的**唯一生成器**（1.40 ADR-7 / 修 B-01）。
 *
 * 判据：`<name>.getClientRects().length > 0 && vis !== 'hidden'`
 *
 * 与 Playwright `isVisible()` 对齐：**`opacity:0` 仍算 visible**，`display:none` / 零尺寸 /
 * `visibility:hidden` 算不可见。上游 `isVisible` 把 opacity:0 判成不可见，那是另一套口径。
 *
 * 为什么是**函数**而不是常量（B-01 的修法）：变量名不能写死。同一份判据要注入到两种作用域 ——
 * 「可见密码框」分支里元素变量叫 `pw`，内置特征的循环里叫 `el`。写死 `el` 的后果是生成出来的行
 * `hasVisiblePasswordInput = el.getClientRects()…` 在页面里立刻 `ReferenceError: el is not defined`
 * → 子进程打不出结果哨兵 → 试跑恒 `no-result`、体检恒判「判断不了」（真机证据见
 * docs/证据-元素库-1.40/loop.log）。
 *
 * 判据本体仍**只有一处**（本函数）：两份判据必有一份漂移，且漂移后单测只锁一份。
 * 保留成源码串的目的是让单测能 `new Function('el', 'vis', ...)` **直接执行这段源码** ——
 * 不是断言注释、不是断言镜像函数，跑的就是注入脚本里那一行。
 *
 * @param {string} [name] 目标变量名；空/非字符串回落 `'el'`
 */
function visiblePredicateSrc(name) {
  // 不依赖 `str`（它在第 244 行才初始化，本函数要在模块顶部就用）——只做最小归一
  const id = typeof name === 'string' && name.trim() ? name.trim() : 'el';
  return `${id}.getClientRects().length > 0 && vis !== 'hidden'`;
}

/**
 * `el` 作用域下的判据源码（= `visiblePredicateSrc('el')`）。
 *
 * 点验脚本（`hit-args.js` 的 `isVisible`）与既有单测都还用这个常量，逐字锁着
 * `el.getClientRects().length > 0 && vis !== 'hidden'`，所以保留、不改值。
 */
const VISIBLE_PREDICATE_SRC = visiblePredicateSrc('el');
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
  pwUnsupported: '这条 Playwright 链含正则过滤或动态部分，应用内验不了，请在 Playwright 里手验',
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
/**
 * `pw` 链允许的方法（白名单）。
 *
 * 1.43.0：补 `getByAltText` / `getByTitle`。这两个方法 Playwright 的 `Locator` 上有、
 * 粘贴解析（`elementPaste/mapChain.ts` 的 `getByAltText: 'alttext'`）也认、
 * 点验的 `PW_HIT_METHODS` 也列了 —— 唯独这份校验白名单没有，于是：
 *   · 用户从 codegen 粘一条 `page.getByAltText('头像')` → 立刻被判「含动态部分，暂不能试跑」；
 *   · C3 的「命中多个 → 转 pw 链」建议对 alttext / title 两类元素生成不出可用结果。
 * 三处清单不一致时，**唯一生效的是这一份**（`buildPw` 按方法名 apply），所以补在这里。
 */
const PW_METHODS = [
  'locator',
  'getByRole',
  'getByText',
  'getByLabel',
  'getByPlaceholder',
  'getByTestId',
  'getByAltText',
  'getByTitle',
  'first',
  'last',
  'nth',
  'filter',
];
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
 * @returns {{ ok: true, plan: Array<{ name: string, args: any[] }> } | { ok: false, reason: string }}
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
 * @returns {{ launch: number, goto: number, items: number, total: number, trialItem: number, waitLogin: number }}
 */
function computeBudget(timeoutMs) {
  const asked = Number(timeoutMs);
  const total = Number.isFinite(asked) && asked > 0
    ? Math.min(BUDGET.total, Math.max(5000, Math.floor(asked)))
    : BUDGET.total;
  const launch = Math.min(BUDGET.launch, total);
  const goto = Math.min(BUDGET.goto, total);
  const items = Math.min(BUDGET.items, Math.max(0, total - launch));
  return {
    launch,
    goto,
    items: items || BUDGET.trialItem,
    total,
    trialItem: BUDGET.trialItem,
    // 1.39.0（④-03）：登录页常驻等待的脚本内上限（恒比主进程硬墙早 3s）
    waitLogin: Math.max(0, total - LOGIN_RESERVE_MS),
  };
}

/**
 * 校验 `el:trial-run` 的入参。
 *
 * 错误一律**返回**而不是抛（IPC 层要回 `{ success:false, error }`，抛出去会变成未捕获异常）。
 * 文案全部走 `ERR`，单测逐字锁。
 *
 * @param {any} input
 * @returns {{ ok: true, url: string, dir: string, items: Array<{kind: string, locator: string, roleName?: string, name?: string, pwPlan?: any, skipReason?: string}>, warnings: string[], withStyle: boolean, accountAlias: string, budget: ReturnType<typeof computeBudget> }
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
  /** 1.41.2（K-04）：testid 剥失败等「不拒绝但要提示」的情况走这里，与生成侧 `warnings` 同一口径 */
  const warnings = [];
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i] && typeof items[i] === 'object' ? items[i] : {};
    /*
     * 1.41.2（评审 K-16）：`kind` 大小写与点验侧 `normalizeKind` 同口径（trim + toLowerCase）。
     * 原来这里严格 `KINDS.includes(kind)`，`{ kind: 'TESTID' }` 直接回 `badKind`，
     * 而点验侧对同一个值一路当 testid 验 —— 同一条元素两条通道结论相反。
     * ⚠️ **只统一大小写，未知值的策略保持分流**（这里仍拒绝、点验仍当 css，见契约 D3-4）。
     */
    const kind = str(it.kind).toLowerCase() || 'css';
    if (!KINDS.includes(kind)) return { ok: false, error: ERR.badKind(kind) };
    const locatorRaw = typeof it.locator === 'string' ? it.locator : '';
    /*
     * 1.41.2（评审 K-17）：**先归一，再对归一结果判空 + 计长度**（原顺序是「先校验后归一」）。
     *
     * 两侧都是真问题：`[data-testid="…495 个字符…"]` 共 513 字符 → 原来被 500 上限**假红**；
     * 反过来 `[data-testid=" "]` trim 后非空、归一后是空串 → 原来**假绿**（空串进页内脚本，
     * 点验侧 `byAttr` 的空 want 会返回所有带该属性的元素）。长度口径从此只有一套：
     * 计真正送进 Playwright 的那个串。
     */
    const locator = kind === 'testid' ? normalizeTestId(locatorRaw) : locatorRaw;
    if (!locator.trim()) return { ok: false, error: ERR.emptyLocator };
    if (locator.length > MAX_LOCATOR_LEN) return { ok: false, error: ERR.longLocator };
    // 1.41.2（K-04）：剥失败且形似 → 压一条 warning。**不改返回值、不改成功分支**，
    // 只是不再静默（原来在试跑这条路上完全无声，用户只会看到 0 命中）。
    const lookalike = kind === 'testid' ? testIdLookalikeWarning(locatorRaw) : '';
    if (lookalike) warnings.push(`第 ${i + 1} 条：${lookalike}`);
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
      if (plan.ok) row.pwPlan = /** @type {any} */ (plan).plan;
      else row.skipReason = /** @type {any} */ (plan).reason;
    }
    if (isStr(it.name)) row.name = str(it.name).slice(0, 200);
    out.push(row);
  }

  /**
   * 1.39.0（④-01 / ④-13c / AC-CK-07）：试跑**接受** `accountAlias`。
   *
   * 旧实现根本不认这个字段，渲染层也从没传过 → 试跑恒落在 `origin|`（空别名）桶；
   * 而体检面板有别名输入框，用户一填就落到另一个桶 → `bucket-missing` 早退（永远报未登录）。
   * 归一口径**必须**与 `electron/el-profile-store.js:121-123` 的 `aliasOf` 逐字一致
   * （trim + 折叠空白，**不做大小写归一**：把 `Test`/`test` 并桶的代价是串号）。
   */
  const accountAlias = String(raw.accountAlias == null ? '' : raw.accountAlias).trim().replace(/\s+/g, ' ');
  if (accountAlias.length > ALIAS_MAX_LEN) return { ok: false, error: ERR.longAlias };

  return {
    ok: true,
    url,
    dir,
    items: out,
    // 1.41.2（K-04）：只增字段，成功分支的其它字段与文案零变化（ipc 层按需消费，不传也不影响试跑）
    warnings,
    withStyle: raw.withStyle === true,
    accountAlias,
    budget: computeBudget(raw.timeoutMs),
  };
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
  // 1.41.0（F1）：testid 在**进 payload 之前**归一，脚本里就不会出现两份归一逻辑
  // （脚本内 `it.locator` 直接就是值，`page.getByTestId(it.locator)` 保持原样）
  const itemsNorm = items.map(withNormalizedTestId);
  // S-09：落盘内容不含 query/hash（SSO 回调常带 ?code=…）；运行期真值由 PM_EL_URL 环境变量给
  // 1.40 ADR-6：登录正则源**不**进 INPUT（它由下面的 `const LOGIN_RE` 注入一次），
  // 否则脚本里会出现两份同样的字面量 —— 那正是「三份判据漂移」的起点。
  const payload = JSON.stringify({ url: redactUrlInText(url), items: itemsNorm, withStyle }, null, 2);
  const b = JSON.stringify(budget);
  return `// 由「元素库 · 定位/试跑」即时生成，跑完就删（不进仓库、不进 vault）。
import { chromium } from 'playwright';
import os from 'node:os';
import fs from 'node:fs';
import nodePath from 'node:path';
import crypto from 'node:crypto';

const SENTINEL = ${JSON.stringify(RESULT_SENTINEL)};
const INPUT = ${payload};
const BUDGET = ${b};
const PROFILE = process.env.PM_EL_PROFILE || '';
// S-09：真实 URL（含 query/hash）只走环境变量，不落盘
const TARGET_URL = process.env.PM_EL_URL || INPUT.url;
// 1.39.0（④-13e）：channel 由主进程按「浏览器灯」探测结果下发（灯绿但 channel 写死 chrome = 必挂）
const CHANNEL = process.env.PM_EL_CHANNEL || 'chrome';
// 1.39.0（④-01）：桶的账号别名也只走环境变量（不落盘：别名可能是个人信息）
const ALIAS = process.env.PM_EL_ALIAS || '';
// 1.39.0（④-04 / ④-07）：桶内登录态存档（Playwright storageState 原样格式）
const STATE_FILE_NAME = ${JSON.stringify(STATE_FILE_NAME)};
const STATE_FILE = PROFILE ? nodePath.join(PROFILE, STATE_FILE_NAME) : '';
const LOGIN_WAIT_INTERVAL = ${LOGIN_WAIT_INTERVAL_MS};
// 1.40 ADR-6：内置登录特征选择器（与点验脚本同一份常量，脚本里不再有第二份字面量）
const SIGNED_IN_MARKER_SELECTOR = ${JSON.stringify(SIGNED_IN_MARKER_SELECTOR)};
// 1.40 ADR-6：登录正则源（与体检/点验同一份常量，脚本里不再有第二份字面量）
const LOGIN_RE = ${JSON.stringify(AUTH_LOGIN_RE_SOURCE)};

function emit(payload) {
  // 单独一行 + 哨兵：stdout 里还混着 Playwright 自己的日志，主进程按行找最后一条
  process.stdout.write('\\n' + SENTINEL + JSON.stringify(payload) + '\\n');
}

/**
 * 读桶内登录态存档（**一次读**，cookies 与 origins 共用）。
 *
 * 1.40 ADR-8 代价③：\`restoreCookies\` 与 \`restoreOrigins\` 读同一个文件两次 ——
 * 契约要求合并成一次读，避免 IO 翻倍与「两次读之间文件被改」的竞态。
 *
 * 返回 { cookies, origins, error }：error 非空表示「存档存在但读不出/用不了」，
 * 调用方把它并进 scriptError 事实，让这次探测的结论变成「判断不了」而不是假的「没登录」。
 * 日志只打计数与阶段，**绝不打 cookie / localStorage 值**（④-06）。
 */
function readStateFile() {
  if (!STATE_FILE) return { cookies: [], origins: [], error: '' };
  let fileText = '';
  try {
    fileText = fs.readFileSync(STATE_FILE, 'utf8');
  } catch (e) {
    // 文件不存在 = 首次运行，**不是**故障
    const code = String((e && e.code) || '');
    if (code === 'ENOENT') return { cookies: [], origins: [], error: '' };
    console.error('[el-state] restore read failed code=' + code);
    return { cookies: [], origins: [], error: 'state-restore-read-failed' };
  }
  try {
    const raw = JSON.parse(fileText);
    return {
      cookies: raw && Array.isArray(raw.cookies) ? raw.cookies : [],
      origins: raw && Array.isArray(raw.origins) ? raw.origins : [],
      error: '',
    };
  } catch (e) {
    // 文件在但解析不了 = 存档损坏 → 必须让排障的人看到（④ 复发时这就是第一现场）
    console.error('[el-state] restore parse failed');
    return { cookies: [], origins: [], error: 'state-restore-parse-failed' };
  }
}

/**
 * 1.39.0（④-04 第 2 条）：回放 cookies。**必须在 page.goto 之前**调用 ——
 * 否则首帧仍是登录页，主进程第 3 层判据立刻判「未登录」。
 * **不用** launchPersistentContext({storageState})：实测 M-7 持久 profile 上被完全忽略，
 * 实测 M-8 会丢 expires:-1 的会话 cookie —— 而会话 cookie 正是本缺陷的主角。
 *
 * 1.39.0（评审 R2）：返回值不再被丢弃 —— 失败要能在**事实**里看到。
 */
async function restoreCookies(context, state) {
  const cookies = state && Array.isArray(state.cookies) ? state.cookies : [];
  if (!cookies.length) return { restored: 0, error: '' };
  try {
    await context.addCookies(cookies);
    console.error('[el-state] restore ok n=' + cookies.length);
    return { restored: cookies.length, error: '' };
  } catch (e) {
    console.error('[el-state] restore addCookies failed n=' + cookies.length);
    return { restored: 0, error: 'state-restore-apply-failed' };
  }
}

/**
 * 1.40 ADR-8：回放 localStorage（SPA 把 token 放这里，只回放 cookies 等于没登录）。
 *
 * 为什么用 \`addInitScript\` 而不是 \`page.evaluate\`：后者必须在 goto **之后**执行，
 * 首帧仍是未登录 → 主进程第 3 层判据立刻判 未登录（实测 M-12：addInitScript 有效）。
 * \`addInitScript\` 在**每个** frame / navigation 都执行，所以 fn 内必须
 * \`location.origin\` 精确匹配才写；且必须 try/catch（隐私模式 / 禁用 storage 会抛）。
 * 日志只打计数，**绝不打值**（里面是 token 明文）。
 */
async function restoreOrigins(context, state) {
  const origins = state && Array.isArray(state.origins) ? state.origins : [];
  if (!origins.length) return { restored: 0, error: '' };
  let n = 0;
  try {
    for (const entry of origins) {
      const origin = entry && typeof entry.origin === 'string' ? entry.origin : '';
      const items = entry && Array.isArray(entry.localStorage) ? entry.localStorage : [];
      if (!origin || !items.length) continue;
      await context.addInitScript(({ origin, items }) => {
        if (location.origin !== origin) return;
        try {
          for (const kv of items) localStorage.setItem(kv.name, kv.value);
        } catch (e) { /* 隐私模式 / 禁用 storage：静默跳过，不影响页面 */ }
      }, { origin, items });
      n += 1;
    }
    console.error('[el-state] restore origins n=' + n);
    return { restored: n, error: '' };
  } catch (e) {
    console.error('[el-state] restore origins failed n=' + n);
    return { restored: n, error: 'state-restore-origins-failed' };
  }
}

/**
 * 1.39.0（④-04 第 1 条）：落盘登录态。**必须在关闭 context 之前**调用
 * （storageState() 需要活着的 context；关完再存 = 什么都存不到）。
 *
 * 1.39.0（评审 R2）：失败不再静默 —— 打 [el-state] save ... 标记（只打布尔与字节数口径，不打内容）。
 * 这里拿不到 verdict（结论已经算完了），所以「可观察」靠日志；脚本再把结果并入哨兵行，
 * 端到端回归可以断言它（④-09 禁止往 el:auth-check 出参加字段，日志是唯一合法出口）。
 */
async function persistState(context) {
  if (!STATE_FILE || !context) { console.error('[el-state] save skipped no-state-file-or-ctx'); return false; }
  try {
    await context.storageState({ path: STATE_FILE });
    console.error('[el-state] save ok');
    return true;
  } catch (e) {
    console.error('[el-state] save failed code=' + String((e && e.name) || 'error'));
    return false;
  }
}

/**
 * 「这一页看起来还需要登录吗」——只采事实，不下结论（结论在主进程纯函数里）。
 *
 * 1.40 ADR-6 / ADR-9：与体检脚本同一口径（可见密码框 / pathname 登录正则 / 内置特征），
 * 正则源**只从 LOGIN_RE 来**（同源约束：脚本里不许出现第二份带括号的登录正则字面量）。
 *
 * 1.40 修（B-01 第二部分）：page.evaluate(fn, arg) **只接受一个参数**，传两个 Playwright
 * 会抛 Too many arguments —— 那样第一次 login probe 就失败，整份试跑没有哨兵。所以两个
 * 注入常量打包成一个对象传进去。
 */
function loginProbeOf(page) {
  return page.evaluate(({ reSource, signedInSel }) => {
    const pw = document.querySelector('input[type="password"]');
    let hasVisiblePasswordInput = false;
    if (pw) {
      let vis = '';
      try { vis = String(getComputedStyle(pw).visibility); } catch (e) { vis = ''; }
      hasVisiblePasswordInput = ${visiblePredicateSrc('pw')};
    }
    let loginUrl = false;
    try { loginUrl = new RegExp(reSource, 'i').test(String(location.pathname)); } catch (e) { loginUrl = false; }
    let signedInMarker = false;
    try {
      const marks = document.querySelectorAll(signedInSel);
      for (let i = 0; i < marks.length; i++) {
        const el = marks[i];
        let vis = '';
        try { vis = String(getComputedStyle(el).visibility); } catch (e) { vis = ''; }
        if (${VISIBLE_PREDICATE_SRC}) { signedInMarker = true; break; }
      }
    } catch (e) { signedInMarker = false; }
    return { hasVisiblePasswordInput, loginUrl, signedInMarker };
  }, { reSource: LOGIN_RE, signedInSel: SIGNED_IN_MARKER_SELECTOR });
}

/**
 * 1.39.0（④-03 / P0-①）：**常驻等登录**。每 LOGIN_WAIT_INTERVAL 重探测一次，
 * 直到「不需要登录了」/「用户关窗」/「到 waitLogin 上限」。
 * MUST NOT 在循环里重新 goto（会刷掉用户正在填的表单）。
 *
 * 1.40 ADR-9：「不需要登录」= 无可见密码框 **且**（URL 不像登录页 **或** 内置特征已出现）。
 * 返回：'ok'（已离开登录页）/ 'closed'（用户关了窗）/ 'budget'（到预算）。
 */
async function waitForLogin(page, session, deadline) {
  for (;;) {
    if (session.closed) return 'closed';
    if (Date.now() >= deadline) return 'budget';
    let still = null;
    try { still = await loginProbeOf(page); } catch (e) { return 'closed'; }
    const needLogin = !!still && (still.hasVisiblePasswordInput || (still.loginUrl && !still.signedInMarker));
    if (!needLogin) return 'ok';
    try { await page.waitForTimeout(LOGIN_WAIT_INTERVAL); } catch (e) { return 'closed'; }
  }
}

const started = Date.now();
let ctx = null;
const results = [];
// 评审 R1：预留 = 硬墙 - 登录等待上限（= 3000ms），给 finally 的存档 + 关窗留出时间。
// 所有「从脚本起点算的 deadline」都以 BUDGET.total - RESERVE 收口，保证总时长恒不超墙。
const RESERVE = BUDGET.total - BUDGET.waitLogin;
/** 用户中途关窗的标记（关窗后 page.evaluate 会抛，靠这个标记区分「关窗」与「脚本出错」） */
const session = { closed: false };

/** 每条结果都要能区分「未命中 / 需登录 / 依赖缺失」，三者文案不许混（契约 §12.6 验收 1） */
function rowOf(it, extra) {
  // 1.39 / S2.1：三态文案单列出来，UI 不用再从 hit/visible/trial 三个布尔里反推：
  // count=0 → 没找到；count>0 且不可见 → 找到了但不可见；可见但 click(trial) 失败 → 找到了但不可点击。
  return Object.assign({ kind: it.kind, locator: it.locator, hit: 0, visible: false, trial: 'skip', state: 'not-found', message: '没找到' }, extra);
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

/**
 * 1.40 修（B-03）：存档异常的事实变量必须在 try **外面**声明。
 *
 * 病根：原来是 const stateErr = … 写在 try 里面（块级作用域），而 catch 里
 * emit({ …, scriptError: stateErr }) 又引用它 —— **任何一次异常**都会让 catch 自己再抛
 * ReferenceError: stateErr is not defined，于是哨兵一条都打不出去：主进程看到的是
 * 「子进程没产出结果」（no-result），而不是真正的错误原因（真机现场只有 stderr 的
 * [el-state] save ok，因为 finally 照跑）。这一条把 B-01 的真凶也一起埋了。
 */
let stateErr = '';

try {
  ctx = await chromium.launchPersistentContext(PROFILE, {
    headless: false,
    channel: CHANNEL,
    viewport: null,
    timeout: BUDGET.launch,
  });
  // 1.39.0（④-03）：记下「用户关窗」这个事实 —— 关窗后 evaluate 会抛，不能当成脚本异常
  ctx.on('close', () => { session.closed = true; });
  const page = ctx.pages()[0] || await ctx.newPage();
  page.setDefaultTimeout(BUDGET.trialItem);
  // 1.39.0（④-04 第 2 条）+ 1.40 ADR-8：回放登录态，**必须在 goto 之前**
  // cookies 与 origins 共用**一次读**（readStateFile），避免 IO 翻倍与两次读之间的竞态。
  // 评审 R2：存档回放的失败要能被观察到（不再丢弃返回值）
  const state = readStateFile();
  const restored = await restoreCookies(ctx, state);
  const restoredOrigins = await restoreOrigins(ctx, state);
  // 1.39.0（评审 N1）：存档异常**只存一个变量**，再 spread 进**每一条** emit ——
  // parseTrialOutput 只取最后一条哨兵，只写在第一条等于白写。
  stateErr = restored.error || restoredOrigins.error || '';
  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: BUDGET.goto });

  // 登录态检测（1.40 ADR-9）：可见密码框，或 URL 像登录页且内置特征未出现
  // → 先报 loginRequired，然后**常驻等用户登录**
  const probe = await loginProbeOf(page);
  const loginRequired = !!probe && (probe.hasVisiblePasswordInput || (probe.loginUrl && !probe.signedInMarker));
  let ready = !loginRequired;
  if (loginRequired) {
    // 第一条哨兵：让界面立刻进「等待登录」态（而不是干等 3 分钟没有任何反馈）
    emit({ loginRequired: true, waiting: true, aliasLen: ALIAS.length, results: [], ms: Date.now() - started, ...(stateErr ? { scriptError: stateErr } : {}) });
    const why = await waitForLogin(page, session, started + BUDGET.waitLogin);
    ready = why === 'ok';
    if (!ready) {
      // 关窗 / 到预算：如实回报「还在登录页」，不编命中数（Z9：未验 ≠ 未命中）
      emit({ loginRequired: true, waiting: false, waitEnd: why, aliasLen: ALIAS.length, results: [], ms: Date.now() - started, ...(stateErr ? { scriptError: stateErr } : {}) });
    }
  }
  if (ready) {
    // 1.39.0（④-03）：登录完成后**重新起算** items 预算（否则人工登录花掉的时间会把条目段吃光）。
    // 评审 R1：但「重新起算」不能突破主进程硬墙 —— 否则「loginRequired 等 47s + items 再 20s = 67s
    // > 硬墙 50s」必被强杀，finally 不跑、存档不落盘，**恰好复现 ④ 的缺陷形态**。
    // 收口：items 段的 deadline 与「硬墙 - 预留」取 min（预留 = total - waitLogin = 3000ms，
    // 留给 finally 的 persistState + ctx.close()）。登录吃满预算时这里有可能会立刻判超时，
    // 于是条目全部标 skip + 主进程置 truncated —— 如实回报，比被强杀强。
    const deadline = Math.min(Date.now() + BUDGET.items, started + BUDGET.total - RESERVE);
    for (const it of INPUT.items) {
      if (Date.now() > deadline) {
        // 条目段超预算：已跑完的照回，剩下的标 skip 并让主进程置 truncated
        results.push(rowOf(it, { trial: 'skip', state: 'skipped', message: 'items 段超时，未执行', error: 'items 段超时，未执行' }));
        continue;
      }
      const row = rowOf(it, {});
      if (it.skipReason) {
        // 这条链解析不出（含变量/未知方法）：如实标 skip + 文案，绝不硬拼进脚本
        row.trial = 'skip';
        row.error = it.skipReason;
        results.push(row);
        emit({ loginRequired: false, results, ms: Date.now() - started, ...(stateErr ? { scriptError: stateErr } : {}) });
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
          // 三态判定只依赖事实字段，不改 error/截图等既有出参：
          // 没找到 / 找到了但不可见 / 找到了但不可点击（可见且 trial 成功才是 ok）。
          if (!row.visible) {
            row.state = 'not-visible';
            row.message = '找到了但不可见';
          } else if (row.trial !== 'ok') {
            row.state = 'not-clickable';
            row.message = '找到了但不可点击';
          } else {
            row.state = 'ok';
            row.message = '';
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
      emit({ loginRequired: false, results, ms: Date.now() - started, ...(stateErr ? { scriptError: stateErr } : {}) });
    }
    emit({ loginRequired: false, results, ms: Date.now() - started, ...(stateErr ? { scriptError: stateErr } : {}) });
  }
} catch (e) {
  emit({ loginRequired: false, results, ms: Date.now() - started, error: String((e && e.message) || e), ...(stateErr ? { scriptError: stateErr } : {}) });
  process.exitCode = 1;
} finally {
  // 1.39.0（④-04 第 1 条）：**先落盘再关窗**（storageState 要活的 context）。
  // 顺序反了 = 关完才存，会话 cookie 已经随浏览器一起没了 —— 这正是本缺陷的原始形态。
  if (ctx) { try { await persistState(ctx); } catch (e) { /* 存档失败不影响结论 */ } }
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
 * @param {{ workDir: string, nodePath?: string|null, playwrightOk?: boolean|null, playwrightLocal?: boolean|null, playwrightDetail?: string }} input
 * @returns {{ lamps: Array<{id: string, label: string, state: 'green'|'red', detail: string, fixHint?: string}>, dir: string, ready: boolean }}
 */
function buildDeps(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const workDir = str(raw.workDir);
  const nodeOk = isStr(raw.nodePath) || raw.nodePath === true;
  const pwOk = raw.playwrightOk === true;
  /** @type {Array<{id: string, label: string, state: 'green'|'red', detail: string, fixHint?: string}>} */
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
 * 2. `both-miss` → `both-feature-absent`（1.37 时它与 `no-criterion` 一起从 `unknown` 移到 `logged-out`；
 *    **1.39.0 ④-15 又把 `no-criterion` 移回 `unknown`** —— 没配判据 = 判断不了，不是确认未登录）；
 * 3. `bucket-missing` 从 `env-missing` 移到 `logged-out`（Q2：没有桶是确定事实）；
 *    `unknown` 现在四值：`browser-launch-failed` / `navigation-failed` / `script-error` / `no-criterion`（M7 + Q7 + Q7 附加条）。
 */
const AUTH_REASONS = Object.freeze({
  'logged-in': ['criterion-hit'],
  'logged-out': [
    'login-form',
    'login-url',
    'login-feature-absent',
    'logout-criterion-hit',
    'both-feature-absent',
    'bucket-missing',
  ],
  // 1.39.0（④-15 / AC-CK-14）：`no-criterion` 从 `logged-out` **移到** `unknown`。
  // Q7 附加条：没配「已登录特征」= 没有依据下结论，不是「确认未登录」；
  // 旧口径（fail-closed 到 logged-out）让「体检一直报未登录」变成必然，与 cookie 在不在无关。
  unknown: ['browser-launch-failed', 'navigation-failed', 'script-error', 'no-criterion'],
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
  // 1.40（裁决 S1-5）：`criterion-hit` 有两种来源，文案按 `via` 二选一（同一 reason，两句文案）。
  // 为什么不新增第 12 个 reason：11 值封闭集（N-4）扩它要同时改 authPanelModel 的文案选择、
  // 互斥性断言与 UI 12 态状态机 —— 而「两种来源」对用户的可操作差异只有**文案**。
  'logged-in/criterion-hit': '已登录（命中登录特征）',
  'logged-in/criterion-hit-builtin': '已登录（命中内置特征：头像 / 退出入口 / 用户容器）',
  'logged-out/login-form': '未登录：页面停在登录页，请到「试跑」打开页面登录后重试',
  // 1.40 ADR-6 代价⑤：文案改为指向「去配已登录特征」而不是「去登录」——
  // 走到这一步的用户多半**已经登录了**，只是没配判据、内置特征也没命中。
  'logged-out/login-url': '未登录：页面地址像登录页，且没找到已登录特征。请到「试跑」登录；若已登录，请在「登录态体检」配一条「登录后才会出现的元素」',
  'logged-out/login-feature-absent': '未登录：页面上找不到已登录特征。请先到「试跑」重新登录；登录后仍这样，请确认「已登录特征」元素是否还对',
  'logged-out/logout-criterion-hit': '未登录（命中未登录特征），请到「试跑」登录后重试',
  'logged-out/both-feature-absent': '未登录：已登录特征与未登录特征都没命中。请先到「试跑」重新登录；登录后仍这样，请确认两条特征元素是否还对',
  // 1.39.0（④-15 / AC-CK-14）：从 `logged-out/no-criterion` 改为 `unknown/no-criterion`。
  // 文案三条红线同时满足：含「无法判断」；不含「已登录」「未登录」（unknown 红线④）；
  // 且**指向要去配置的那个判据** —— 用体检面板输入框自己的占位文案（「登录后才会出现的元素，如 #user-menu」）
  // 做指引，比抽象说「去配特征」更能让用户找到该填哪一格。
  'unknown/no-criterion': '无法判断：没配置「登录特征」，没有依据下结论。请在「登录态体检」面板把「登录后才会出现的元素」填一条，再体检一次',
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
 * @returns {{ launch: number, goto: number, detect: number, total: number, waitLogin: number }}
 */
function computeAuthBudget(timeoutMs) {
  const asked = Number(timeoutMs);
  // 1.39.0（④-03）：比 30s 更小的墙几乎必然在人工登录完成前到点 → 抬到 AUTH_CLAMP_MIN
  const total = Number.isFinite(asked) && asked > 0
    ? Math.min(AUTH_BUDGET.total, Math.max(AUTH_CLAMP_MIN, Math.floor(asked)))
    : AUTH_BUDGET.total;
  return {
    launch: Math.min(AUTH_BUDGET.launch, total),
    goto: Math.min(AUTH_BUDGET.goto, total),
    detect: Math.min(AUTH_BUDGET.detect, total),
    total,
    // 1.39.0（④-03 / AC-CK-07）：登录页常驻等待上限 = total - 3000
    waitLogin: Math.max(0, total - LOGIN_RESERVE_MS),
  };
}

/**
 * 归一一条「特征定位器」（kind 复用 `KINDS` 10 值，不另写清单；§4.2 第 ⑤ 步）。
 * @param {unknown} criterion
 * @returns {{ ok: true, value: null } | { ok: true, value: { kind: string, locator: string, roleName?: string }, warnings?: string[] } | { ok: false, code: string, error: string }}
 */
function normalizeAuthCriterion(criterion) {
  if (criterion == null) return { ok: true, value: null };
  const c = /** @type {any} */ (typeof criterion === 'object' ? criterion : {});
  // 1.41.2（K-16）：大小写与试跑 / 点验同口径；未知值仍**拒绝**（与点验的「脏值当 css」有意不同）
  const kind = str(c.kind).toLowerCase();
  if (!KINDS.includes(kind)) return { ok: false, code: 'bad-args', error: ERR.badKind(kind) };
  const locatorRaw = typeof c.locator === 'string' ? c.locator : '';
  /*
   * 1.41.2（K-17）：与试跑侧同一条五步顺序 —— 先归一，再对**归一结果**判空 + 计长度。
   * 体检原来只在 `buildAuthCheckScript`（生成脚本时）才归一，校验却拿原串：同一输入
   * 体检「校验通过」而实际送进脚本的是空串/超长串，与试跑/点验三通道结论不一致（K-02 同类假绿）。
   */
  const locator = kind === 'testid' ? normalizeTestId(locatorRaw) : locatorRaw;
  if (!locator.trim()) return { ok: false, code: 'bad-args', error: ERR.emptyLocator };
  if (locator.length > MAX_LOCATOR_LEN) return { ok: false, code: 'bad-args', error: ERR.longLocator };
  /** @type {any} */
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
  // 1.41.2（K-04）：剥失败且形似 → 与试跑/点验同一条文案（不静默）
  const lookalike = kind === 'testid' ? testIdLookalikeWarning(locatorRaw) : '';
  return lookalike ? { ok: true, value: row, warnings: [lookalike] } : { ok: true, value: row };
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
 * 「这个地址看起来像登录页吗」——**唯一实现**（1.40 ADR-6 / §5.5）。
 *
 * 只作用于 `URL.pathname`：`/sso?redirect=/home` 的 query 不参与，`/home#/sso` 的 hash 也不参与。
 * 解析失败（空值 / 非 URL / 非 http(s)）一律 `false` —— 绝不抛，调用方据此当「不是登录页」。
 *
 * @param {unknown} url
 * @param {string} [reSource] 供单测注入漂移值；缺省 `AUTH_LOGIN_RE_SOURCE`
 * @returns {boolean}
 */
function loginUrlOf(url, reSource) {
  const raw = String(url == null ? '' : url).trim();
  if (!raw) return false;
  let pathname = '';
  try {
    pathname = new URL(raw).pathname;
  } catch {
    return false;
  }
  const source = str(reSource) || AUTH_LOGIN_RE_SOURCE;
  try {
    return new RegExp(source, 'i').test(pathname);
  } catch {
    return false;
  }
}

/**
 * 登录信号的**唯一判定处**（纯函数，1.40 ADR-6 的**七步求值**，先命中先返回）。
 *
 * 事实来自脚本文本（`hasVisiblePasswordInput` / `criterionHit` / `logoutCriterionHit` /
 * `signedInMarker` / 最终 `url`），「像不像登录页」在主进程算 —— 因此正则漂移点只留
 * `AUTH_LOGIN_RE_SOURCE` 一处，测试可提取比对。
 *
 * 求值顺序（契约 §2.1，**顺序本身是契约**）：
 *   1.   可见密码框 → login-form（**一票否决**，裁决 S1-3 保留）
 *   2.   配了 criterion 且命中 → criterion-hit（via='criterion'）
 *   2.5  没配 criterion + 内置特征命中 → criterion-hit（via='builtin'）  ← 裁决 S1-5
 *   3.   配了 criterion 未命中 + 未登录特征命中 → logout-criterion-hit
 *   4.   配了 criterion 未命中 → login-feature-absent
 *   5.   没配 criterion + 登录 URL + 无内置特征 → login-url
 *   6.   其余 → no-criterion（**判断不了**，不是「未登录」）
 *
 * 为什么第 2/2.5 步排在 URL 之前（A1 的修法）：用户地址的 pathname 就是 `/sso`，
 * 光把正则改成路径段匹配**仍然命中** —— 只有把「已登录特征」提到 URL 判据之前才修得干净。
 *
 * `via` 是**主进程内部字段**：只在 `login === false && reason === 'criterion-hit'` 时有值，
 * 用于选 `AUTH_MSG` 文案。它**不进** `AuthFacts` 白名单、**不进** IPC 回执（出参形状不变）。
 *
 * @param {{ url?: string, hasVisiblePasswordInput?: boolean|null, criterionHit?: number|null,
 *           logoutCriterionHit?: number|null, hasCriterion?: boolean, signedInMarker?: boolean,
 *           reSource?: string }} input
 * @returns {{ login: boolean|null, reason: string, via?: 'criterion'|'builtin' }}
 */
function loginSignalOf(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const url = String(raw.url == null ? '' : raw.url);
  const hasVisiblePasswordInput = raw.hasVisiblePasswordInput === true;
  const signedInMarker = raw.signedInMarker === true;
  // 计数字段只认「非负整数」：负数 / NaN / Infinity 都是**没量到**（技术异常），
  // 绝不能当成「量到 0 个」往下走去报 login-feature-absent（review-code R2 的假 logged-out）。
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
  const criterionHit = num(raw.criterionHit);
  const logoutCriterionHit = num(raw.logoutCriterionHit);
  // hasCriterion 缺省按「criterionHit 是否为 null」推断（null = 未配置，与 0 = 配了但没命中是两件事）
  const hasCriterion = typeof raw.hasCriterion === 'boolean' ? raw.hasCriterion : criterionHit !== null;

  // 1. 可见密码框一票否决（裁决 S1-3：保留，优先于一切）
  if (hasVisiblePasswordInput) return { login: true, reason: 'login-form' };

  // 2. 配了 criterion 且命中
  if (hasCriterion && criterionHit !== null && criterionHit > 0) {
    return { login: false, reason: 'criterion-hit', via: 'criterion' };
  }

  // 2.5（裁决 S1-5）：没配 criterion + 内置特征命中 → 同样算已登录证据
  if (!hasCriterion && signedInMarker) {
    return { login: false, reason: 'criterion-hit', via: 'builtin' };
  }

  // 3. 配了 criterion 但没命中 + 未登录特征命中
  if (hasCriterion && criterionHit === 0 && logoutCriterionHit !== null && logoutCriterionHit > 0) {
    return { login: true, reason: 'logout-criterion-hit' };
  }

  // 4. 配了 criterion 但没命中
  //    这里必须再分两支，否则 `both-feature-absent` 会变成**不可达**的 reason ——
  //    而 `AUTH_REASONS` 的 11 值封闭集（N-4）要求它仍在集内且可达：
  //      · 未登录特征**配了但没命中**（logoutCriterionHit === 0）→ both-feature-absent
  //      · 未登录特征**没配**（null）→ login-feature-absent
  //    契约 §2.1 的七步表把这两支合并写成第 4 步，属表述简化；实现按封闭集保留两支。
  if (hasCriterion && criterionHit === 0) {
    if (logoutCriterionHit === 0) return { login: true, reason: 'both-feature-absent' };
    return { login: true, reason: 'login-feature-absent' };
  }

  // 5. 没配 criterion + 登录 URL + 无内置特征
  //    `!signedInMarker` 是**冗余但保留**的（契约明确不许删）：第 2.5 步已经拦掉了
  //    「没配 criterion + 内置特征命中」，所以走到这里 signedInMarker 必然为假。
  //    保留它有两个理由：① 七步表可以单独读懂；② 将来若有人调整第 2.5 步的位置或条件，
  //    第 5 步仍能自保 —— 删了会让它的正确性隐式依赖第 2.5 步的存在。
  if (!hasCriterion && loginUrlOf(url, raw.reSource) && !signedInMarker) {
    return { login: true, reason: 'login-url' };
  }

  // 6. 判断不了（没配判据 = 没有依据下结论，不是「确认未登录」）
  return { login: null, reason: 'no-criterion' };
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
  const pick = (verdict, reason, via) => {
    // 1.40（裁决 S1-5）：`criterion-hit` 有两种来源，按 `via` 选文案（同一 reason，两句文案）。
    // `via` 是主进程内部字段，**不进** AuthFacts、**不进** IPC 回执 —— 出参形状不变。
    const key = verdict === 'logged-in' && reason === 'criterion-hit' && via === 'builtin'
      ? 'logged-in/criterion-hit-builtin'
      : verdict + '/' + reason;
    return { verdict, reason, message: AUTH_MSG[key] || '' };
  };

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
  const hasLayer3Evidence = typeof f.hasVisiblePasswordInput === 'boolean' || isStr(f.url);
  if (o.timedOut === true && !hasLayer3Evidence) return withTimedOut(pick('unknown', 'navigation-failed'), o);

  // 第 3 层：登录判据的**唯一求值处**（1.40 ADR-6 七步，先命中先返回）。
  // 1.39 这里是「密码框一票否决 + URL 一票否决」两行手写判断，且 URL 排在特征之前 ——
  // 于是配了 criterion 也永远轮不到（A1 的根因）。现在全部交给 loginSignalOf。
  const signal = loginSignalOf({
    url: f.url,
    hasVisiblePasswordInput: f.hasVisiblePasswordInput,
    criterionHit: f.criterionHit,
    logoutCriterionHit: f.logoutCriterionHit,
    // hasCriterion 由 criterionHit 是否为 null 推断（null = 未配置，0 = 配了但没命中）
    hasCriterion: typeof f.criterionHit === 'number',
    signedInMarker: f.signedInMarker === true,
  });
  if (signal.login === false) return withTimedOut(pick('logged-in', signal.reason, signal.via), o);
  if (signal.login === true) return withTimedOut(pick('logged-out', signal.reason), o);

  // 第 6 步：判断不了（没配判据 = 没有依据下结论，属可恢复的「判断不了」；
  // 把它报成「未登录」等于用默认值替用户下一个他没给的结论 —— Q7 附加条 / Q6 的 fail-closed 翻面）
  return withTimedOut(pick('unknown', 'no-criterion'), o);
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
    // 1.40 ADR-7：字段名从 hasPasswordInput 改为 hasVisiblePasswordInput ——
    // 判据统一到 isVisible（后台常驻一个 display:none 的密码框不再恒判登录页）。
    hasVisiblePasswordInput: typeof f.hasVisiblePasswordInput === 'boolean' ? f.hasVisiblePasswordInput : null,
    criterionHit: num(f.criterionHit),
    logoutCriterionHit: num(f.logoutCriterionHit),
    // 1.40 裁决 S1-5：内置登录特征是否命中（第 2.5 步的输入）。
    // 注意：来源标记（criterion / builtin）**不在**本白名单里 —— 它是主进程内部字段，
    // 不进 AuthFacts、不进 IPC 回执（判据见契约 ADR-6 代价⑦）。
    signedInMarker: typeof f.signedInMarker === 'boolean' ? f.signedInMarker : null,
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
    // 1.41.0（F1）：判据里的 testid 同样归一（体检配 `[data-testid="x"]` 也要能命中）
    criterion: withNormalizedTestId(raw.criterion) || null,
    logoutCriterion: withNormalizedTestId(raw.logoutCriterion) || null,
  }, null, 2);
  const b = JSON.stringify(budget);
  // 1.40 ADR-6：登录正则源**只注入一次**（`const LOGIN_RE`），不进 INPUT ——
  // 否则脚本里会出现两份同样的字面量，那正是「三份判据漂移」的起点。
  const loginRe = str(raw.loginReSource) || AUTH_LOGIN_RE_SOURCE;
  return makeAuthScriptText(payload, b, JSON.stringify(loginRe));
}
/**
 * 脚本正文（单独一个函数只为让 `buildAuthCheckScript` 保持「只拼参数」的形态；
 * 正文里的 `${...}` 都是**生成的脚本**自己的插值，在主进程侧由这里一次性求值）。
 */
function makeAuthScriptText(payload, budgetJson, loginReJson) {
  return `// 由「元素库 · 登录态体检」即时生成，跑完就删（不进仓库、不进 vault）。
// 只报事实（url / 密码框 / 特征命中数 / readyState / 导航与脚本错误 / ms），结论由主进程算。
import { chromium } from 'playwright';
import fs from 'node:fs';
import nodePath from 'node:path';

const SENTINEL = ${JSON.stringify(AUTH_SENTINEL)};
const INPUT = ${payload};
const BUDGET = ${budgetJson};
// 1.40 ADR-6：登录正则源（与试跑/点验同一份常量，脚本里不再有第二份字面量）
const LOGIN_RE = ${loginReJson};
const PROFILE = process.env.PM_EL_PROFILE || '';
// S-09：真实 URL（含 query/hash）只走环境变量，不落盘
const TARGET_URL = process.env.PM_EL_URL || INPUT.url;
// 1.39.0（④-13e）：channel 由主进程按「浏览器灯」探测结果下发
const CHANNEL = process.env.PM_EL_CHANNEL || 'chrome';
// 1.39.0（④-04 / ④-07）：桶内登录态存档
const STATE_FILE_NAME = ${JSON.stringify(STATE_FILE_NAME)};
const STATE_FILE = PROFILE ? nodePath.join(PROFILE, STATE_FILE_NAME) : '';
const LOGIN_WAIT_INTERVAL = ${LOGIN_WAIT_INTERVAL_MS};
// 1.40 ADR-6 / ADR-9：内置登录特征选择器（与点验脚本同一份常量，脚本里不再有第二份字面量）。
// 采集**只有一处**（collectDom），loginSignalOf 的第 2.5 步与 waitForLogin 的触发条件共用它。
const SIGNED_IN_MARKER_SELECTOR = ${JSON.stringify(SIGNED_IN_MARKER_SELECTOR)};

function emit(payload) {
  // 单独一行 + 哨兵：stdout 里还混着 Playwright 自己的日志，主进程按行找最后一条
  process.stdout.write('\\n' + SENTINEL + JSON.stringify(payload) + '\\n');
}

/**
 * 读桶内登录态存档（**一次读**，cookies 与 origins 共用）。
 *
 * 1.40 ADR-8 代价③：\`restoreCookies\` 与 \`restoreOrigins\` 读同一个文件两次 ——
 * 契约要求合并成一次读，避免 IO 翻倍与「两次读之间文件被改」的竞态。
 *
 * 返回 { cookies, origins, error }：error 非空表示「存档存在但读不出/用不了」，
 * 调用方把它并进 scriptError 事实，让这次探测的结论变成「判断不了」而不是假的「没登录」。
 * 日志只打计数与阶段，**绝不打 cookie / localStorage 值**（④-06）。
 */
function readStateFile() {
  if (!STATE_FILE) return { cookies: [], origins: [], error: '' };
  let fileText = '';
  try {
    fileText = fs.readFileSync(STATE_FILE, 'utf8');
  } catch (e) {
    const code = String((e && e.code) || '');
    if (code === 'ENOENT') return { cookies: [], origins: [], error: '' }; // 首次运行，不是故障
    console.error('[el-state] restore read failed code=' + code);
    return { cookies: [], origins: [], error: 'state-restore-read-failed' };
  }
  try {
    const raw = JSON.parse(fileText);
    return {
      cookies: raw && Array.isArray(raw.cookies) ? raw.cookies : [],
      origins: raw && Array.isArray(raw.origins) ? raw.origins : [],
      error: '',
    };
  } catch (e) {
    console.error('[el-state] restore parse failed');
    return { cookies: [], origins: [], error: 'state-restore-parse-failed' };
  }
}

/**
 * 1.39.0（④-04 第 2 条）：回放 cookies，**必须在 page.goto 之前**调用。
 * **不用** launchPersistentContext({storageState})：实测 M-7 持久 profile 上被完全忽略，
 * 实测 M-8 会丢 expires:-1 的会话 cookie —— 而会话 cookie 正是本缺陷的主角。
 */
async function restoreCookies(context, state) {
  const cookies = state && Array.isArray(state.cookies) ? state.cookies : [];
  if (!cookies.length) return { restored: 0, error: '' };
  try {
    await context.addCookies(cookies);
    console.error('[el-state] restore ok n=' + cookies.length);
    return { restored: cookies.length, error: '' };
  } catch (e) {
    console.error('[el-state] restore addCookies failed n=' + cookies.length);
    return { restored: 0, error: 'state-restore-apply-failed' };
  }
}

/**
 * 1.40 ADR-8：回放 localStorage（SPA 把 token 放这里，只回放 cookies 等于没登录）。
 *
 * 为什么用 \`addInitScript\` 而不是 \`page.evaluate\`：后者必须在 goto **之后**执行，
 * 首帧仍是未登录 → 主进程第 3 层判据立刻判 未登录（实测 M-12：addInitScript 有效，
 * goto 前注入，页面首帧就能读到）。
 *
 * \`addInitScript\` 在**每个** frame / navigation 都执行，所以 fn 内必须
 * \`location.origin\` 精确匹配才写；且必须 try/catch（隐私模式 / 禁用 storage 会抛）。
 * 日志只打计数，**绝不打值**（里面是 token 明文）。
 */
async function restoreOrigins(context, state) {
  const origins = state && Array.isArray(state.origins) ? state.origins : [];
  if (!origins.length) return { restored: 0, error: '' };
  let n = 0;
  try {
    for (const entry of origins) {
      const origin = entry && typeof entry.origin === 'string' ? entry.origin : '';
      const items = entry && Array.isArray(entry.localStorage) ? entry.localStorage : [];
      if (!origin || !items.length) continue;
      await context.addInitScript(({ origin, items }) => {
        if (location.origin !== origin) return;
        try {
          for (const kv of items) localStorage.setItem(kv.name, kv.value);
        } catch (e) { /* 隐私模式 / 禁用 storage：静默跳过，不影响页面 */ }
      }, { origin, items });
      n += 1;
    }
    console.error('[el-state] restore origins n=' + n);
    return { restored: n, error: '' };
  } catch (e) {
    console.error('[el-state] restore origins failed n=' + n);
    return { restored: n, error: 'state-restore-origins-failed' };
  }
}

/** 1.39.0（④-04 第 1 条 + 评审 R2）：落盘登录态，**必须在关闭 context 之前**调用；失败打 [el-state] save 标记 */
async function persistState(context) {
  if (!STATE_FILE || !context) { console.error('[el-state] save skipped no-state-file-or-ctx'); return false; }
  try {
    await context.storageState({ path: STATE_FILE });
    console.error('[el-state] save ok');
    return true;
  } catch (e) {
    console.error('[el-state] save failed code=' + String((e && e.name) || 'error'));
    return false;
  }
}

/**
 * 采集页面事实（**唯一采集点**，1.40 ADR-7 / ADR-9）。
 *
 * 一次采集、两处消费：\`loginSignalOf\` 的第 2.5 步（内置特征判已登录）与
 * \`waitForLogin\` 的触发条件（内置特征出现即不再等）。**不许各查一次** ——
 * 否则会出现「等待循环认为还没登录、而结论已经判已登录」的自相矛盾。
 *
 * 判据本体全部来自主进程注入的单一真源（\`VISIBLE_PREDICATE_SRC\` /
 * \`SIGNED_IN_MARKER_SELECTOR\` / \`LOGIN_RE\`），脚本里不再有第二份字面量。
 * 采集到的 \`loginUrl\` **只用于**「要不要继续等」这个生命周期判断，不进事实出参。
 */
function collectDom(page) {
  // page.evaluate(fn, arg) 只接受**一个**参数：两个注入常量打包成一个对象（见 loginProbeOf）
  return page.evaluate(({ reSource, signedInSel }) => {
    const pw = document.querySelector('input[type="password"]');
    let hasVisiblePasswordInput = false;
    if (pw) {
      let vis = '';
      try { vis = String(getComputedStyle(pw).visibility); } catch (e) { vis = ''; }
      hasVisiblePasswordInput = ${visiblePredicateSrc('pw')};
    }
    // 1.40 修（B-02）：登录 URL 的判定**在页内**用已注入的正则源算成布尔（只看 pathname）。
    // 原来这里引用主进程纯函数 loginUrlOf —— 生成文件里没有它 → 体检子进程在页内直接抛
    // ReferenceError、打不出事实哨兵，主进程只能按「判断不了」收场（真机证据见
    // docs/证据-元素库-1.40/loop.log）。
    // 同源约束（ADR-6）仍然成立：正则源只有一个（LOGIN_RE），且与试跑 loginProbeOf 同一口径。
    let loginUrl = false;
    try { loginUrl = new RegExp(reSource, 'i').test(String(location.pathname)); } catch (e) { loginUrl = false; }
    let signedInMarker = false;
    try {
      const marks = document.querySelectorAll(signedInSel);
      for (let i = 0; i < marks.length; i++) {
        const el = marks[i];
        let vis = '';
        try { vis = String(getComputedStyle(el).visibility); } catch (e) { vis = ''; }
        if (${VISIBLE_PREDICATE_SRC}) { signedInMarker = true; break; }
      }
    } catch (e) { signedInMarker = false; }
    return {
      hasVisiblePasswordInput,
      loginUrl,
      signedInMarker,
      readyState: String(document.readyState || ''),
      url: String(location.href),
    };
  }, { reSource: LOGIN_RE, signedInSel: SIGNED_IN_MARKER_SELECTOR });
}

/**
 * 「这一页看起来还需要登录吗」——只采事实，不下结论（结论在主进程纯函数里）。
 *
 * 1.40 ADR-9：与主进程 \`loginSignalOf\` 同一口径，且**复用 collectDom 的采集结果**
 * （不重复查 DOM）：可见密码框 / 登录 URL（只跑 pathname）/ 内置登录特征。
 * 正则源**只从 LOGIN_RE 来**（同源约束：脚本里不许出现第二份带括号的登录正则字面量）。
 */
async function loginProbeOf(page) {
  const dom = await collectDom(page);
  return {
    hasVisiblePasswordInput: dom.hasVisiblePasswordInput,
    signedInMarker: dom.signedInMarker,
    // 复用同一个采集点算出的布尔（不再第二遍 new RegExp —— 一次采集、两处消费）
    loginUrl: dom.loginUrl,
  };
}

/**
 * 1.39.0（④-03 / ④-13a）：体检脚本同样**常驻等登录**（旧版在这里 emit 完就关窗）。
 * 只用于「要不要继续等」这个生命周期判断，**不产出任何结论**（M6 红线不变）。
 *
 * 1.40 ADR-9：触发条件从「有密码框」放宽为「可见密码框 **或** 登录 URL 且无内置特征」——
 * SSO 跳转中间页没有密码框，旧条件会直接 emit 不等，用户来不及登录。
 * 内置特征一旦出现就提前结束（否则用户地址恒含 \`/sso\` → 每次体检都等满 177 s）。
 */
async function waitForLogin(page, session, deadline) {
  for (;;) {
    if (session.closed) return 'closed';
    if (Date.now() >= deadline) return 'budget';
    let still = null;
    try { still = await loginProbeOf(page); } catch (e) { return 'closed'; }
    // 「还需要登录」= 可见密码框，或（URL 像登录页 且 内置特征还没出现）
    const needLogin = !!still && (still.hasVisiblePasswordInput || (still.loginUrl && !still.signedInMarker));
    if (!needLogin) return 'ok';
    try { await page.waitForTimeout(LOGIN_WAIT_INTERVAL); } catch (e) { return 'closed'; }
  }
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
const session = { closed: false };
// 1.39.0（评审 AR2-04）：登录等待上限沿用 BUDGET.waitLogin（= total - 3000，与试跑的 RESERVE 同一语义），
// 留给 finally 的 persistState + ctx.close()。体检在登录之后还要跑一段 detect（≤ BUDGET.detect），
// 所以登录等待的 deadline 必须把这整段再扣掉：40 吃满 177s 时仍剩 3s 跑 detect、3s 收尾，
// 而不是「177s 吃完 + detect 3s = 正好撞墙 → 被 gracefulKillTree 打断 → 存档不落」。
try {
  ctx = await chromium.launchPersistentContext(PROFILE, {
    headless: false,
    channel: CHANNEL,
    viewport: null,
    timeout: BUDGET.launch,
  });
  ctx.on('close', () => { session.closed = true; });
  const page = ctx.pages()[0] || await ctx.newPage();
  page.setDefaultTimeout(BUDGET.detect);

  phase = 'goto';
  let navError = null;
  // 评审 R2：回放失败要进事实（主进程据此判技术异常，不新增结论取值）
  let stateError = '';
  try {
    // 1.39.0（④-04 第 2 条）+ 1.40 ADR-8：回放登录态，**必须在 goto 之前**
    // cookies 与 origins 共用**一次读**（readStateFile），避免 IO 翻倍与两次读之间的竞态。
    const state = readStateFile();
    const restored = await restoreCookies(ctx, state);
    const restoredOrigins = await restoreOrigins(ctx, state);
    stateError = restored.error || restoredOrigins.error || '';
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: BUDGET.goto });
  } catch (e) {
    navError = String((e && e.message) || e);
  }
  if (navError) {
    emit({ phase: 'goto', error: navError, ms: Date.now() - started });
  } else {
    phase = 'detect';
    // 1.40 ADR-7 / ADR-9：一次采集，两处消费（loginSignalOf 的第 2.5 步与 waitForLogin 的触发条件）。
    // 采集函数是 collectDom（唯一采集点），判据本体全部来自主进程注入的单一真源。
    let dom = await collectDom(page);

    // 1.39.0（④-03）+ 1.40 ADR-9：停在登录页就先等用户登录（常驻、每 1s 重探测），
    // 等完**重新采一次事实** —— MUST NOT 在循环里重新 goto（会刷掉用户正在填的表单）。
    // 触发条件：可见密码框 **或**（登录 URL 且内置特征还没出现）。
    // 1.40 修（B-02）：loginUrl 是 collectDom 在页内算好的布尔（facts 里不发，出参形状不变），
    // 这里**不许**再引用主进程的 loginUrlOf —— 生成文件里没有它，引用即 ReferenceError。
    if (dom.hasVisiblePasswordInput || (dom.loginUrl && !dom.signedInMarker)) {
      const why = await waitForLogin(page, session, started + BUDGET.waitLogin - BUDGET.detect);
      if (why === 'ok') {
        try {
          dom = await collectDom(page);
        } catch (e) { /* 等待期间用户关窗：保留上一份事实，交给主进程判 */ }
      }
    }

    // null = 没配（与 0 = 配了但没命中是两件事）；
    // review-code R2：locator 求值**抛错**属于技术异常，绝不许编码成 -1 —— 那会让求值侧把
    // 「脚本挂了」误读成「量到 0 个」（会把技术故障说成确定的业务结论，违反 M7）。
    // 抛错时该字段保持 null，并把错误写进 scriptError 事实，判定交给主进程。
    let criterionHit = null;
    let logoutCriterionHit = null;
    // 评审 R2：把「登录态存档回放失败」并进同一个事实字段（主进程据此判技术异常）
    let scriptError = stateError ? 'state: ' + stateError : null;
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
        // 1.40 ADR-7：字段名与判据一起改（可见密码框，不是「存在密码框」）
        hasVisiblePasswordInput: dom.hasVisiblePasswordInput,
        // 1.40 裁决 S1-5：内置登录特征命中（第 2.5 步的输入）
        signedInMarker: dom.signedInMarker,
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
  // 1.39.0（④-04 第 1 条）：**先落盘再关窗**
  if (ctx) { try { await persistState(ctx); } catch (e) { /* 存档失败不影响结论 */ } }
  if (ctx) { try { await ctx.close(); } catch (e) { /* 关不掉也要让进程退出 */ } }
}
`;
}

/** 旧名保留（1.37 v1 期间用过的内部名；正式名以 `buildAuthCheckScript` 为准，实现只有一份） */
const buildAuthScript = buildAuthCheckScript;

/* ================================================================== *
 * 1.40 ADR-5 ③ · 录制结束的登录态快照（纯函数层）
 *
 * 为什么必须有这一段：录制窗口里登录一次之后，**会话 cookie（expires:-1）在优雅
 * close() 后从磁盘消失**（实测 M-8）—— 只加 `--user-data-dir` 修不干净 R1，
 * 用户关窗后去试跑仍报未登录。
 *
 * 为什么不用 `--save-storage`（实测 M-11）：它的写入点在 codegen 的 `closeBrowser()`，
 * 只由 SIGINT / 关最后一个 page 触发，且失败被 `.catch(() => null)` 静默吞掉；
 * 本仓的收尾路径是 `gracefulKillTree`（taskkill /T），实测两条收尾路径下 state 文件
 * **都保持原样**（未写入）。所以必须由主进程自己起一个短命子进程导出。
 *
 * 边界：主进程仍**不** `require('playwright')` —— 这里只生成 `.mjs` 文本。
 * ================================================================== */

/** 快照子进程的哨兵（与试跑 / 体检的哨兵分开，三个解析器互不串） */
const SNAPSHOT_SENTINEL = '@@PM_EL_SNAPSHOT@@';
/** 快照预算缺省值（实测 launch 0.4–0.5s + storageState 1.4–2.3s + close 0.15–0.85s，4 倍余量） */
const SNAPSHOT_BUDGET_MS = 15000;

/**
 * 生成「从持久 profile 导出 storageState」的临时 `.mjs` 全文。
 *
 * 行为：`launchPersistentContext(profileDir, { headless:true, channel })`
 * → `context.storageState({ path: stateFile })` → `context.close()`。
 * stdout 打哨兵 `@@PM_EL_SNAPSHOT@@{"ok":true,"cookies":N,"origins":M}` —— **只打计数，不打值**
 * （与 `persistState` 同口径：cookie / localStorage 里是凭证明文）。
 *
 * 入参缺失（profileDir 或 stateFile 为空）→ 返回**空串**：调用方据此跳过，
 * 不 spawn 一个必挂的进程（也避免把空路径拼进脚本）。
 *
 * @param {{ profileDir: string, stateFile: string, budgetMs?: number }} p
 * @returns {string} 可直接 `node xxx.mjs` 的源码；入参不全时为空串
 */
function buildStateSnapshotScript(p) {
  const opt = p && typeof p === 'object' ? p : {};
  const profileDir = str(opt.profileDir);
  const stateFile = str(opt.stateFile);
  if (!profileDir || !stateFile) return '';
  const asked = Number(opt.budgetMs);
  const budgetMs = Number.isFinite(asked) && asked > 0 ? Math.floor(asked) : SNAPSHOT_BUDGET_MS;
  return `// 由「元素库 · 录制」在收尾时即时生成，跑完就删（不进仓库、不进 vault）。
// 只做一件事：把持久 profile 的 storageState 导出到桶内 .pm-state.json。
// 为什么必须单独起一个进程：会话 cookie（expires:-1）在优雅 close() 后从磁盘消失，
// 而 codegen 的 --save-storage 在本仓的收尾路径（taskkill /T）下不写文件。
import { chromium } from 'playwright';

const SENTINEL = ${JSON.stringify(SNAPSHOT_SENTINEL)};
const PROFILE = ${JSON.stringify(profileDir)};
const STATE_FILE = ${JSON.stringify(stateFile)};
const BUDGET = ${budgetMs};
const CHANNEL = process.env.PM_EL_CHANNEL || '';

function emit(payload) {
  process.stdout.write('\\n' + SENTINEL + JSON.stringify(payload) + '\\n');
}

let ctx = null;
try {
  const opts = { headless: true, timeout: BUDGET };
  if (CHANNEL) opts.channel = CHANNEL;
  ctx = await chromium.launchPersistentContext(PROFILE, opts);
  await ctx.storageState({ path: STATE_FILE });
  // 只打计数：cookie / localStorage 里是凭证明文，绝不进日志
  let cookies = 0;
  let origins = 0;
  try {
    const st = await ctx.storageState();
    cookies = Array.isArray(st.cookies) ? st.cookies.length : 0;
    origins = Array.isArray(st.origins) ? st.origins.length : 0;
  } catch (e) { /* 计数拿不到不影响「已落盘」这个事实 */ }
  emit({ ok: true, cookies: cookies, origins: origins });
} catch (e) {
  emit({ ok: false, error: String((e && e.name) || 'error') });
} finally {
  if (ctx) { try { await ctx.close(); } catch (e) { /* 关不掉也要让进程退出 */ } }
}
`;
}

/**
 * 从快照子进程 stdout 里取最后一条结果（哨兵 + JSON）。半截 / 坏 JSON → null。
 * @param {string} stdout
 * @returns {any|null}
 */
function parseSnapshotOutput(stdout) {
  const text = typeof stdout === 'string' ? stdout : '';
  const idx = text.lastIndexOf(SNAPSHOT_SENTINEL);
  if (idx < 0) return null;
  const line = text.slice(idx + SNAPSHOT_SENTINEL.length).split(/\r?\n/)[0];
  if (!line || !line.trim()) return null;
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}/** 旧名保留（同上；正式名 `parseAuthCheckOutput`） */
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
  // 1.40 裁决 S1-5：`via` 是**主进程内部字段**（只用于选 AUTH_MSG 文案），
  // 绝不进出参 —— 这里显式剥掉，而不是靠「上游没传」这种隐式约定。
  const out = Object.assign({}, f);
  delete out.via;
  return Object.assign(out, {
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
  // 1.41.0（F1）：testid 归一（生成器 / 试跑 / 体检 / 点验四处同一口径）
  normalizeTestId,
  // 1.41.2（K-04）：剥失败且形似的判别 + 唯一文案（试跑 / 体检 / 点验三条通道同源，不许各写一份）
  testIdLookalikeWarning,
  TEST_ID_LOOKALIKE_MSG,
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
  // ---- 1.39.0（④）：登录态存档 / 常驻等待（纯函数层，供单测与 ipc-element 共用） ----
  STATE_FILE_NAME,
  LOGIN_WAIT_INTERVAL_MS,
  LOGIN_RESERVE_MS,
  AUTH_CLAMP_MIN,
  // ---- 1.40（ADR-5 ③ / ADR-6 / ADR-7）：录制快照 + 登录判据单一真源 ----
  SNAPSHOT_SENTINEL,
  SNAPSHOT_BUDGET_MS,
  SIGNED_IN_MARKER_SELECTOR,
  visiblePredicateSrc,
  VISIBLE_PREDICATE_SRC,
  buildStateSnapshotScript,
  parseSnapshotOutput,
  loginUrlOf,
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
