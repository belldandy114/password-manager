/** 声明文件：让渲染层单测可以 import electron/element-args.js（元素库 · 定位/试跑的纯函数层） */

/**
 * 试跑支持的定位方式。
 *
 * 契约 [A0-5]：取值清单的**唯一真源**是 `src/utils/codegen/pageobject.ts` 的 `POM_LOCATOR_KINDS`（10 值），
 * 这里与 `electron/element-args.js` 的 `KINDS`、本类型三处必须逐项同序（parity 单测锁死）。
 * 这里必须是 10 值：渲染层把 `PomLocatorKind` 原样传进来，类型窄了会让 `ElTrialInputItem[]` 赋值报错。
 */
export type ElKind =
  | 'css'
  | 'xpath'
  | 'text'
  | 'role'
  | 'pw'
  | 'label'
  | 'placeholder'
  | 'alttext'
  | 'title'
  | 'testid';

export interface ElTrialInputItem {
  kind: ElKind;
  locator: string;
  /**
   * `kind==='role'` 必填：**可访问名**（与页面对象元素对象的 `role` 字段同义）。
   *
   * ⚠️ 语义修正（契约 [A0-6]）：以前这里被当成「ARIA role 名」用，于是试跑脚本写成
   * `getByRole(roleName, { name: locator })` —— 两个字段反了，role 元素必然 0 命中。
   * 现在的关系是：**`locator` = 角色**（button / textbox …），**`roleName` = 可访问名**。
   */
  roleName?: string;
  /** 仅用于结果回显的元素名（可选） */
  name?: string;
}

/** 校验后的条目：`pw` 会被解析成结构化计划，解析不出则带 `skipReason`（不抛错、不硬跑） */
export interface ElTrialItemPlan extends ElTrialInputItem {
  pwPlan?: Array<{ name: string; args: Array<string | number | Record<string, string>> }>;
  skipReason?: string;
}

export interface ElBudget {
  launch: number;
  goto: number;
  items: number;
  total: number;
  trialItem: number;
  /** 1.39.0（④-03）：`loginRequired` 常驻等待的脚本内上限（= `total - LOGIN_RESERVE_MS`） */
  waitLogin: number;
}

export interface ElDepsLamp {
  id: 'node' | 'playwright';
  label: string;
  state: 'green' | 'red';
  detail: string;
  fixHint?: string;
}

export declare const MAX_ITEMS: number;
export declare const MAX_LOCATOR_LEN: number;
export declare const MAX_ROLE_NAME_LEN: number;
export declare const KINDS: ElKind[];
/**
 * 1.41.0（F1）：testid 归一 —— 值或 `[data-testid="x"]` 都剥成值。
 * 与 `src/utils/codegen/pageobject.ts` 的 `normalizeTestId` **同源**
 * （parity 单测 `pageobjectTestId.test.ts` 锁同一组输入同一输出）。
 */
export declare function normalizeTestId(raw: unknown): string;
/**
 * 1.41.2（K-04）：testid 值「形似选择器但剥不掉」的**唯一文案模板**。
 *
 * 与 `src/utils/codegen/pageobject.ts` 的同名模板**逐字同源**（两边的 parity 单测锁着：
 * `pageobjectTestId.test.ts` 读本文件源文本比对、`elementArgs.test.ts` 比对同一句）。
 * 改这一句 = 改渲染层那一句，两处必须一起动。
 *
 * @param loc 用户填的 testid 定位值（归一之前的原串）
 * @returns 整句告警文案
 */
export declare const TEST_ID_LOOKALIKE_MSG: (loc: string) => string;
/**
 * 1.41.2（K-04 / B1-b）：**触发判据** —— 剥失败 **且** 形似 `data-test-?id` 才回非空串。
 *
 * 收窄前是「含 `[`/`]`/`=` 就告警」，会把合法 css 选择器 `[data-role="captcha"]` 也压上
 * 「testid 形似选择器但无法解析」（假告警 + 事实错误）；现在与渲染层
 * `pageobject.ts` 的 `TEST_ID_LOOKALIKE_SHAPE_RE` 同一判据，两侧触发面由
 * `elementArgs.test.ts` 的 8 组 parity 样本一一对应锁死。
 *
 * @param raw 用户填的 testid 定位值（**归一之前**的原串）
 * @returns 需要告警时的整句文案；不需要告警时回空串
 */
export declare function testIdLookalikeWarning(raw: unknown): string;
export declare const BUDGET: ElBudget;
export declare const PROFILE_DIR_NAME: string;
export declare const SCRIPT_PREFIX: string;
export declare const RESULT_SENTINEL: string;
export declare const MASK: string;

export declare const ERR: {
  noItems: string;
  tooManyItems: string;
  badUrl: string;
  emptyLocator: string;
  longLocator: string;
  badKind: (k: string) => string;
  roleNeedsName: string;
  longRoleName: string;
  emptyDir: string;
  busy: string;
  noNode: string;
  /** 1.37 [E2]：环境缺项两条（体检第 0 层复用；文案逐字不变） */
  noPlaywright: string;
  noBrowser: string;
  dirMissing: string;
  /** 1.37 [E1]：桶相关（文案真源在本模块，磁盘行为在 el-profile-store.js） */
  longAlias: string;
  hashCollision: string;
  bucketExists: string;
  legacyMissing: string;
  legacyMoveFailed: string;
  indexCorrupt: string;
  badOp: (op: string) => string;
  internal: string;
  /** R4：索引写盘失败（必须上报，不许静默当成功） */
  indexWriteFailed: string;
  /** S-13：重解析点（符号链接 / junction）拒绝删除 */
  symlinkRefused: string;
  /** A-09：索引损坏已另存后再写入 */
  indexCorruptBackedUp: string;
  profileOutside: string;
  profileTarget: string;
  pwUnsupported: string;
};

/**
 * 1.37 [E1]：成功路径上的两句逐字提示（只能走回执的 `message` 字段，M14 —— 界面只渲染不拼装）。
 */
export declare const MSG: {
  /** `已把旧的登录态迁到「站点 + 账号」目录（原目录不再保留）` */
  migratedLegacy: string;
  /** `检测到旧的登录态目录：如需沿用，请勾选「迁移旧登录态」再跑一次` */
  legacyAvailable: string;
};

/** 1.37：账号别名字符上限（与桶键 / 体检入参共用） */
export declare const ALIAS_MAX_LEN: number;

export declare function pwChainPlan(chain: string):
  | { ok: true; plan: Array<{ name: string; args: Array<string | number | Record<string, string>> }> }
  | { ok: false; reason: string };

export declare function maskPath(workDir: string, target: string): string;
export declare function profileDirOf(workDir: string): string;
export declare function isInsideProfile(workDir: string, target: string): boolean;
/** 通用路径包含性校验（[A2-9]：`isInsideProfile` 是它的薄包装，点验 profile 复用同一算法） */
export declare function isInsidePath(base: string, target: string): boolean;
export declare function computeBudget(timeoutMs?: unknown): ElBudget;

/**
 * 试跑入参校验。
 *
 * 1.41.2（评审 A-05 / R2-03）：成功分支**多一个 `warnings: string[]`** —— testid 剥失败且形似时
 * 压的那条提示（「第 N 条：…」）。字段是**必有**的，没有告警时是 `[]`（不是 undefined、不是缺失），
 * 渲染层据此直接渲染，不用再判空。`ipc-element.js` 的 `el:trial-run` 原样透传给界面。
 */
export declare function validateTrialArgs(input: unknown):
  | { ok: true; url: string; dir: string; items: ElTrialItemPlan[]; withStyle: boolean; accountAlias: string; budget: ElBudget; warnings: string[] }
  | { ok: false; error: string };

export declare function buildTrialScript(input: {
  url: string;
  items: ElTrialInputItem[];
  withStyle?: boolean;
  budget?: ElBudget;
}): string;

export declare function parseTrialOutput(stdout: string): any | null;

/** 把子进程 stderr 归纳成一句人话（认得出缺包就给可执行提示；盘符路径抹成 `<路径>`） */
export declare function summarizeChildError(stderr: string): string;

export declare function buildDeps(input: {
  workDir: string;
  nodePath?: string | null | boolean;
  playwrightOk?: boolean | null;
  /** 工作目录里直接装了 playwright（而不是上层解析到） */
  playwrightLocal?: boolean | null;
  playwrightDetail?: string;
}): { lamps: ElDepsLamp[]; dir: string; ready: boolean };

/* ================================================================== *
 * 1.37.0 [E2] · 登录态体检（契约 v2 §4；裁决 M6 / M7 / M8 / Q6 / Q7）
 *
 * 这组声明就是 [E2] 对外的**类型契约面**：`el:auth-check` 的四种结论、11 个 reason、
 * 逐字文案，以及「脚本文本只报事实」的那个 facts 形状。
 * ⚠️ 名字以实现为准：契约正文写的 `loginFact` 在 .js 里落成两个导出 ——
 * `loginSignalOf`（第 3 层判定）与 `authFactsOf`（把脚本输出归一成 AuthFacts）。
 * ================================================================== */

/** 体检结论（唯一结论字段；界面只渲染它） */
export type AuthVerdict = 'logged-in' | 'logged-out' | 'unknown' | 'env-missing';

/** 允许的 11 个 reason（`AUTH_REASONS` 的并集；每个 verdict 只允许表内取值） */
export type AuthReason =
  | 'criterion-hit'
  | 'login-form'
  | 'login-url'
  | 'login-feature-absent'
  | 'logout-criterion-hit'
  | 'both-feature-absent'
  | 'no-criterion'
  | 'bucket-missing'
  | 'browser-launch-failed'
  | 'navigation-failed'
  | 'script-error'
  | 'env-missing';

/**
 * 脚本经哨兵回报的**原始事实**（契约 §4.3-0；1.40 起 9 字段）。
 *
 * `null` = 没量到 / 未配置，与 `0` = 量到了但没命中，是**两件事**。
 */
export interface AuthFacts {
  /** 页面最终 URL（出参里另做脱敏，去 query/hash） */
  url: string;
  /**
   * 1.40 ADR-7：**可见**密码框（判据统一到 `VISIBLE_PREDICATE_SRC`）。
   * 旧名 `hasPasswordInput` 只判「存在」，后台常驻一个 `display:none` 的密码框就恒判登录页。
   */
  hasVisiblePasswordInput: boolean | null;
  criterionHit: number | null;
  logoutCriterionHit: number | null;
  /**
   * 1.40 裁决 S1-5：内置登录特征（头像 / 退出入口 / 用户容器）是否命中。
   * 用户默认没配 criterion，靠它才能拿到「已登录」结论（`loginSignalOf` 第 2.5 步）。
   */
  signedInMarker: boolean | null;
  readyState: string;
  navError: string | null;
  scriptError: string | null;
  ms: number | null;
}

/** 体检预算（调用方只能压小；1.39.0（④-03）：`total` 由 15s 提到 180s 以覆盖人工登录） */
export interface AuthBudget {
  launch: number;
  goto: number;
  detect: number;
  total: number;
  /** 1.39.0（④-03 / AC-CK-07）：常驻等待上限（= `total - LOGIN_RESERVE_MS`） */
  waitLogin: number;
}

/** 一条特征定位器（kind 与 `KINDS` 同一套；`pw` 被拒） */
export interface AuthCriterion {
  kind: ElKind;
  locator: string;
  /** `kind==='role'` 必填：可访问名 */
  roleName?: string;
}

/** `validateAuthCheckArgs()` 的成功出参（**不含 hash**：crypto 不在纯函数层） */
export interface AuthCheckArgsOk {
  ok: true;
  dir: string;
  url: string;
  origin: string;
  accountAlias: string;
  criterion: { kind: string; locator: string; roleName?: string } | null;
  logoutCriterion: { kind: string; locator: string; roleName?: string } | null;
  budget: AuthBudget;
  createBucket: boolean;
  migrateLegacy: boolean;
}

/** 求值结果（`truncated` 只在注入 `{ timedOut: true }` 时出现，M8） */
export interface AuthVerdictResult {
  verdict: AuthVerdict;
  reason: AuthReason;
  message: string;
  truncated?: boolean;
  truncatedReason?: string;
}

export declare const AUTH_BUDGET: AuthBudget;
/**
 * 1.39.0（④-04 / ④-07）：桶内登录态存档文件名（Playwright `storageState` 原样格式）。
 * 位置固定 `<工作目录>/.pm-profile/p-<16hex>/.pm-state.json`；随桶删除；不进日志/出参/vault。
 */
export declare const STATE_FILE_NAME: string;
/** 1.39.0（④-03）：常驻等待的探测间隔（1s） */
export declare const LOGIN_WAIT_INTERVAL_MS: number;
/** 1.39.0（④-03）：常驻等待给主进程硬墙留的余量（`waitLogin = total - 3000`） */
export declare const LOGIN_RESERVE_MS: number;
/** 1.39.0（④-03 / AC-CK-07）：体检 `timeoutMs` 的下限 clamp（30s） */
export declare const AUTH_CLAMP_MIN: number;
/** 登录判据的正则**源文本**（不含定界符；三处同源性单测拿它比对） */
export declare const AUTH_LOGIN_RE_SOURCE: string;
/** 体检脚本的 stdout 哨兵（与试跑哨兵分开） */
export declare const AUTH_SENTINEL: string;
export declare const AUTH_VERDICTS: AuthVerdict[];
/** `verdict → 允许的 reason`（共 11 个 reason） */
export declare const AUTH_REASONS: Record<AuthVerdict, AuthReason[]>;
/** `${verdict}/${reason}` → 逐字文案（键形如 `logged-out/login-form`） */
export declare const AUTH_MSG: Record<string, string>;
/** 环境缺项的四条既有文案（按缺项复用，不自创） */
export declare const AUTH_ENV_MSG: { node: string; playwright: string; browser: string; dir: string };
/** 体检通道的错误码（只有 bad-args / busy / internal 走 `success:false`） */
export declare const ERR_AUTH: {
  badArgs: string;
  busy: string;
  internal: string;
  env: { node: string; playwright: string; browser: string; dir: string };
};

/** 体检预算（只能压小：total = clamp(5000, asked, 15000)） */
export declare function computeAuthBudget(timeoutMs?: unknown): AuthBudget;

/** 归一一条特征定位器（失败文案复用试跑那套 ERR.*） */
export declare function normalizeAuthCriterion(criterion: unknown):
  | { ok: true; value: null }
  | { ok: true; value: { kind: string; locator: string; roleName?: string }; warnings?: string[] }
  | { ok: false; code: string; error: string };

/** `el:auth-check` 入参校验（顺序写死：dir → dirExists → url/origin → alias → criterion → timeoutMs） */
export declare function validateAuthCheckArgs(input: unknown): AuthCheckArgsOk | { ok: false; code: string; error: string };

/**
 * 登录信号的**唯一判定处**（1.40 ADR-6：**七步求值**，先命中先返回）。
 *
 * 求值顺序（顺序本身是契约）：
 *   1.   可见密码框 → `login-form`（一票否决，裁决 S1-3 保留）
 *   2.   配了 criterion 且命中 → `criterion-hit`（`via='criterion'`）
 *   2.5  没配 criterion + 内置特征命中 → `criterion-hit`（`via='builtin'`）← 裁决 S1-5
 *   3.   配了 criterion 未命中 + 未登录特征命中 → `logout-criterion-hit`
 *   4.   配了 criterion 未命中 → `login-feature-absent` / `both-feature-absent`
 *   5.   没配 criterion + 登录 URL + 无内置特征 → `login-url`
 *   6.   其余 → `no-criterion`（判断不了，不是「未登录」）
 *
 * `via` 是**主进程内部字段**：只在 `login===false && reason==='criterion-hit'` 时有值，
 * 用于选 `AUTH_MSG` 文案。它**不进** `AuthFacts`、**不进** IPC 回执。
 */
export declare function loginSignalOf(input: {
  url?: string;
  hasVisiblePasswordInput?: boolean | null;
  criterionHit?: number | null;
  logoutCriterionHit?: number | null;
  hasCriterion?: boolean;
  signedInMarker?: boolean;
  reSource?: string;
}): {
  login: boolean | null;
  reason: string;
  via?: 'criterion' | 'builtin';
};

/**
 * 「这个地址看起来像登录页吗」——只作用于 `URL.pathname`（不含 query/hash）。
 * 解析失败 / 空值 → `false`（绝不抛）。
 */
export declare function loginUrlOf(url: unknown, reSource?: string): boolean;

/**
 * 四态求值（**唯一**结论来源，纯函数、无 IO、无时钟）。
 *
 * @param facts 脚本回报的事实（`null` 也行：环境缺项 / 桶缺失时用不到）
 * @param opts 注入的判定前提：`timedOut`（M8）/ `envMissing` / `bucketMissing` / `launchFailed`（Q7）
 */
export declare function parseAuthCheckOutput(facts: unknown, opts?: {
  timedOut?: boolean;
  envMissing?: 'node' | 'playwright' | 'browser' | 'dir' | string;
  bucketMissing?: boolean;
  launchFailed?: boolean;
}): AuthVerdictResult;

/** 把哨兵输出归一成 `AuthFacts`（缺字段补 `null`，绝不补成 `false`/0） */
export declare function authFactsOf(parsed: unknown): AuthFacts;

/** 从子进程输出求四态：把 `phase` 翻译成事实后交给 `parseAuthCheckOutput` */
export declare function verdictFromProbe(parsed: unknown, opts?: {
  timedOut?: boolean;
  envMissing?: string;
  bucketMissing?: boolean;
}): AuthVerdictResult;

/** 生成体检子进程要跑的临时 `.mjs` 全文（只报事实，不判结论） */
export declare function buildAuthCheckScript(input: {
  url: string;
  budget?: AuthBudget;
  criterion?: AuthCriterion | null;
  logoutCriterion?: AuthCriterion | null;
  loginReSource?: string;
}): string;

/** 从体检子进程 stdout 取最后一条哨兵结果（半截 / 坏 JSON → null） */
export declare function parseAuthOutput(stdout: string): Record<string, unknown> | null;

/* ==================================================================
 * 1.40 ADR-5 ③ / ADR-6 / ADR-7：录制快照 + 登录判据单一真源
 * ================================================================== */

/** 快照子进程的 stdout 哨兵（与试跑 / 体检的哨兵分开，三个解析器互不串） */
export declare const SNAPSHOT_SENTINEL: string;
/** 快照预算缺省值（15 s；实测 2.07 / 2.18 / 3.69 s，4 倍余量） */
export declare const SNAPSHOT_BUDGET_MS: number;

/**
 * 「已登录特征」的内置选择器（1.40 ADR-6）。
 *
 * 与 `electron/hit-args.js` 的 `loggedInMarkers` **逐字相同**，两处都从这一份常量注入。
 * 用途（裁决 S1-5）：用户默认没配 criterion，靠它才能判「已登录」。
 */
export declare const SIGNED_IN_MARKER_SELECTOR: string;

/**
 * `visible` 判据源码的**唯一生成器**（1.40 B-01）。
 *
 * 判据本体：`<name>.getClientRects().length > 0 && vis !== 'hidden'`。
 * 变量名必须由调用方给：同一个判据要注入到变量名为 `pw`（可见密码框分支）与 `el`
 * （内置特征循环 / 点验脚本）两种作用域里 —— 写死 `el` 会让 `pw` 分支在页面里
 * `ReferenceError: el is not defined`（试跑恒 `no-result`、体检恒 `unknown`）。
 *
 * @param name 目标变量名；空/非法时回落 `'el'`
 */
export declare function visiblePredicateSrc(name?: string): string;

/**
 * `visible` 的判据源码（**单一真源**，1.40 ADR-7 从 `hit-args.js` 上移）。
 *
 * `el.getClientRects().length > 0 && vis !== 'hidden'` —— 与 Playwright `isVisible()` 对齐
 * （`opacity:0` 仍算可见）。点验脚本与体检脚本的「可见密码框」判据都用它。
 * 等价于 `visiblePredicateSrc('el')`（保留此常量是为了既有单测/点验脚本零改动）。
 */
export declare const VISIBLE_PREDICATE_SRC: string;

/**
 * 生成「从持久 profile 导出 storageState」的临时 `.mjs` 全文（1.40 ADR-5 ③）。
 *
 * 为什么必须有：会话 cookie（`expires:-1`）在优雅 `close()` 后从磁盘消失（实测 M-8），
 * 只加 `--user-data-dir` 修不干净 R1。`--save-storage` 在本仓收尾路径下不写文件（M-11）。
 *
 * 主进程仍**不** `require('playwright')` —— 这里只生成文本。
 * 入参缺失（`profileDir` 或 `stateFile` 为空）→ 返回**空串**（调用方据此跳过）。
 */
export declare function buildStateSnapshotScript(p: {
  profileDir: string;
  stateFile: string;
  budgetMs?: number;
}): string;

/** 从快照子进程 stdout 取最后一条哨兵结果（半截 / 坏 JSON → null） */
export declare function parseSnapshotOutput(stdout: string): Record<string, unknown> | null;

/** 回执里给界面看的地址（只留 origin + pathname，丢掉 query 与 hash） */
export declare function maskUrl(url: string): string;

/**
 * 把文本里的 `?query` 与 `#fragment` 段抹掉（URL 只保留 scheme://host/path）。
 *
 * review-sec S-02：Playwright 的导航报错常把整条 URL（含 SSO 回调的 `?code=…`）抄进来，
 * 这些文本会进 IPC 回包与 `logs/app.log` —— 出入界前必须过这里。
 */
export declare function redactUrlInText(text: unknown): string;

/**
 * 出参用的 `AuthFacts` 脱敏：`url` 走 `maskUrl`、`navError`/`scriptError` 走 `redactUrlInText`。
 *
 * 求值用的是**原始** facts（登录判据要看真实 URL），脱敏只发生在回包/日志这一层。
 */
export declare function sanitizeAuthFacts(facts: unknown): AuthFacts;

/**
 * `el:auth-check` 的**对外错误码封闭集**（契约 §4.2：只有 bad-args / busy / internal）。
 * `hash-collision` / `legacy-*` 这类内部码只进日志，出参一律收敛成 `internal`。
 */
export declare function authErrorCode(code: unknown): 'bad-args' | 'busy' | 'internal';

/**
 * 抹掉注释与字符串字面量（S-07②：一趟交替匹配 —— 字符串里的 `//` 不会被当行注释，
 * 从而不会把同一行后面的代码抹掉造成漏检）。
 */
export declare function stripCommentsAndStrings(text: unknown): string;

/** 安全读源码（S-07①）：读不到返回 `{ ok:false }`，绝不抛。 */
export declare function readSourceSafely(readFn: () => string): { ok: true; text: string } | { ok: false; reason: string };

/** 别名是否疑似 PII（S-14：邮箱 / 手机号 / 证件号形态）。 */
export declare function looksLikePiiAlias(alias: unknown): boolean;

/** 清理通道来源校验（S-05）：拒绝 `..` 穿越 / 文件系统根 / basename 不符。 */
export declare function checkClearTargetDir(dir: unknown): { ok: true } | { ok: false; code: string; error: string };

/** 审计行（S-04）：只允许 t / action / hash / entries 四个字段，绝不含路径与明文。 */
export declare function buildAuditLine(input: { action: 'clear' | 'migrate'; hash?: unknown; entries?: unknown; now?: string }): {
  t: string;
  action: string;
  hash: string;
  entries: number;
};

/* ================================================================== *
 * 旧名（1.37 v1 期间用过的内部名；实现同一份，新代码请用带 Check 的名字）
 * ================================================================== */
export declare const validateAuthArgs: typeof validateAuthCheckArgs;
export declare const buildAuthScript: typeof buildAuthCheckScript;
export declare const resolveAuthVerdict: typeof parseAuthCheckOutput;
