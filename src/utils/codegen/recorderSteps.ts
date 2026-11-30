/**
 * 录制步骤 → 落库形状的唯一收口（1.37.0 / B9 / [E3]，契约 §2.2 / §5.5 / §5.6 / §5.7）。
 *
 * 纯函数模块：**零 IPC、零 React、零 window**（口径同 `elementPaste/types.ts:4-6`）。
 * 这里只做四件纯逻辑，写库动作仍由 `ElementLibTab.savePage()` 那一条路径发起：
 *
 * 1. `sanitizeUrl`   —— 出境面 URL 脱敏（丢 userinfo、query 白名单、`#fragment` 整段丢）；
 * 2. `valueRefOf`    —— 步骤值只留「环境变量名」（`/^[A-Z][A-Z0-9_]{0,39}$/`）；
 * 3. `finalizeSteps` —— 草稿 → 落库步骤（填 `elementId`、连续 `index`、丢弃对应元素没导入的那些）；
 * 4. `checkStepRefs` / `trimRecordingsForWrite` —— 落库前的悬空引用闸门与上限裁剪。
 *
 * ⚠️ **明文红线**：本文件任何函数的返回值里都不得出现用户输入的值原文（含片段、含前 N 位）。
 * `fill` 步骤只带 `valueMeta.length`（数字）与 `valueRef`（变量名）。口径依据
 * `docs/方案-功能收敛-1.36.md:588`、`docs/契约-本地测试资产工作站.md:1361`。
 */

import { newId } from '../id';
import { byteLenOf, capsOf, trimToCaps } from '../collectionTrim';
import { POM_LOCATOR_KINDS } from './pageobject';
import type { PomLocatorKind } from './pageobject';
import type { RecorderParseResult, RecorderStepDraft } from './elementPaste/types';

/* ================================================================
   常量（写死，改动即改契约）
   ================================================================ */

/** 单条录制的步数上限：**超出拒绝保存**，不裁剪（契约 §5.7 / `docs/契约-本地测试资产工作站.md:1154`） */
export const MAX_STEPS = 300;

/** `UiStep.note` 的上限（`docs/契约-本地测试资产工作站.md:1367`） */
export const MAX_STEP_NOTE = 200;

/**
 * query 里可以原样保留的键（凭据语义为零）。
 *
 * ⚠️ **白名单外的键是「整键丢弃」**，不是「值打码」——实现见 `sanitizeUrl()`：
 * 只有白名单键会被重组进结果串，其余键连键名都不出现（`token=` 这类键名本身也可能泄露接口形态）。
 * 白名单键内部再做**值级校验**：值形似凭据（UUID / 长随机串 / 含 token 关键词）时值替换为字面量
 * `<redacted>`（不做 URL 编码）。
 */
export const URL_QUERY_WHITELIST: ReadonlyArray<string> = ['page', 'id', 'tab', 'projectCode'];

/** 脱敏后的占位串（**不做 URL 编码**，落库就是这七个字符） */
export const REDACTED = '<redacted>';

/** 「刚保存那条」的排序钉（同 `pomModel.ts:265` 的 PINNED 手法，只影响排序不改数据） */
const PINNED = '9999-12-31T23:59:59.999Z';

/* ================================================================
   落库形状（本地声明，**src/types.ts 归 t3**，本片不改那个文件）
   ================================================================ */

/** `UiStep.action` 的完整枚举（v1 只产出前三个，其余为将来保留，见契约 §5.4 / §8-Q5） */
export type UiStepAction = 'navigate' | 'click' | 'fill' | 'select' | 'press' | 'assert';

/* ================================================================
   §5.2.1：locator.kind 的合法值集合（11 值 = 元素定位 10 值 ∪ {'url'}）
   ================================================================ */

/**
 * `UiStep.locator.kind` 的合法值集合（契约 v4 §5.2.1 / Q9 裁决，写死）。
 *
 * **为什么必须与真源同序**：`normalizeLocatorKind` 对未登记的值**静默归一成 `css`**
 * （`pageobject.ts:79-82`），所以 `'url'` 若不在这份集合里，生成侧会把它拼成
 * `page.locator("<整条 URL>")` —— 生成得出、跑起来必然 0 命中（契约 §5.2.1 的整段理由）。
 *
 * 类型用 `PomLocatorKind | 'url'`（**不另写一份字面量联合**）：前 10 项直接继承真源，
 * 值的顺序由 `UI_STEP_LOCATOR_KINDS` 保证（单测逐项断言与 `POM_LOCATOR_KINDS` 相等）。
 */
export type UiStepLocatorKind = PomLocatorKind | 'url';

/** 11 值的**有序**清单：前 10 项 = `POM_LOCATOR_KINDS` 逐项同序，`'url'` 追加在末尾 */
export const UI_STEP_LOCATOR_KINDS: readonly UiStepLocatorKind[] = [
  ...POM_LOCATOR_KINDS.map((k) => k.id),
  'url',
];

/** 运行时判定（大小写与空白**都不归一**：大小写不同就是另一个值，与 `'url'` 同口径取严） */
export function isUiStepLocatorKind(raw: unknown): raw is UiStepLocatorKind {
  const s = typeof raw === 'string' ? raw : '';
  return (UI_STEP_LOCATOR_KINDS as readonly string[]).includes(s);
}

/**
 * 落库步骤（与 `docs/契约-本地测试资产工作站.md:1157` 的字段集**逐项一致，一个不多**）。
 *
 * 为什么这里还要本地声明一份：`src/types.ts` 的 `UiRecording` / `UiStep` 在 1.36 随录制域删除，
 * 1.37 由主进程分片（t3）重新引入。本片（t4）**不许改 `src/types.ts`**（会与 t3 的 write-scope
 * 重叠被整批拒），所以按结构型声明一份；字段与 t3 那份完全相同，落库后可直接互认。
 */
export interface UiStepRecord {
  id: string;
  /** 显式存：落库后恒满足 `steps[i].index === i`（裁剪 / 插入后下标会漂） */
  index: number;
  action: UiStepAction;
  /**
   * `navigate` 用它承载「打开哪个地址」（**已脱敏**，`kind` 恒为 `'url'`，见契约 §5.2.1）。
   *
   * 复用 `locator.value` 的理由：`docs/契约-本地测试资产工作站.md:1366` 本就把
   * `UiStep.locator.value` 列为「必须先脱敏再落库」的出境面（它天然可能是 URL）；
   * 用它承载**零新增字段**，且与元素定位器在 `kind` 上天然可区分。
   * **不许**把 URL 留在顶层 `url` 字段或 `note` 里（判据见 `checkStepShapes`）。
   */
  locator?: { kind: UiStepLocatorKind; value: string; roleName?: string };
  /**
   * 指向 `pomPages[].elements[].id`。
   *
   * 类型是 `string | null`（v3 放宽，契约 §5.2.1 末条）：`navigate` 步**必须**是**显式 `null`**
   * ——`undefined` 分不清「没写这个键」与「明确没有元素」，而 Q9 裁决原文是「必须为 `null`」。
   */
  elementId?: string | null;
  /** 只存「多少个字符」或「第几项」，绝不存值本身（契约 [C-109] 两种形状） */
  valueMeta?: { redacted: true; length: number };
  /** 环境变量名（只存名字，不存值） */
  valueRef?: string;
  note?: string;
  /**
   * 断言（契约 §5.2 的第 9 个键；`docs/契约-本地测试资产工作站.md:1157` 逐项一致）。
   *
   * ⚠️ **键位存在 ≠ 本版会产出它**：Q5 裁决 v1 只入库 navigate / click / fill，
   * `assert` 步只进 `skippedSteps`（§5.4 的白名单表）。这里补类型是为了让「字段集合 = 9 键」
   * 这条契约形状完整、可被单测断言；产出侧不造它是为了**不编假数据**。
   * 两件事不矛盾：形状完整 + 产出诚实。
   */
  assert?: { kind: 'url' | 'text' | 'title'; contains: string };
}

/**
 * 落库 `UiStep` 的**键位清单**（契约 §5.2 的 9 键，顺序即文档顺序）。
 *
 * 存在的理由：单测要能断言「字段集合与契约逐项一致」，而不是靠人眼数 `interface` 里的行数。
 * 改这个清单 = 改契约（`docs/契约-本地测试资产工作站.md:1401`：加字段先改 §9.1）。
 */
export const UI_STEP_KEYS: readonly string[] = [
  'id', 'index', 'action', 'locator', 'elementId', 'valueMeta', 'valueRef', 'note', 'assert',
];

/** 落库录制（字段与 `docs/契约-本地测试资产工作站.md:1147-1155` 一致） */
export interface UiRecordingRecord {
  id: string;
  name: string;
  pageId?: string;
  /** http(s)，≤500，**入库前务必 `sanitizeUrl`**（[C-119] 第 5 款） */
  baseUrl: string;
  startedAt: string;
  updatedAt: string;
  steps: UiStepRecord[];
  /** 元素级校验汇总（本批不写，属回放批，契约 §5.7） */
  check?: { at: string; total: number; passed: number; failed: number; approx?: boolean };
}

/* ================================================================
   ① URL 脱敏（契约 §5.6 / [C-119] 第 5 款 ①②③④）
   ================================================================ */

/**
 * 形如凭据 / 不透明 token 的值：键名在白名单里也要打 `<redacted>`（[C-119] 第 5 款 ②）。
 *
 * t30 / S-11：以前是「24 字符下限」，`?id=abcdefghij0123456`（18 位不透明值）四条规则全不命中、
 * 原样落库 —— 而白名单键「凭据语义为零」只是**约定**，不是校验。现在：
 * - 任何 **16 位以上**的「字母+数字/_-+=.」混排串都当不透明值处理（18 位的 session/opaque id 覆盖到了）；
 * - 纯小写单词不误杀（`loginsettings` 这种要 ≥16 且不含数字才放行？—— 不，取下限更严的一侧：
 *   16 位以上的单一种类字符也算，宁可多打一次码，也不让 id 形 token 落库）；
 * - 保留关键词命中（token/secret/session/…）与 uuid / 长 hex 三条既有规则。
 */
export function looksLikeSecretValue(raw: string): boolean {
  const v = String(raw ?? '').trim();
  if (!v) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return true; // uuid
  if (/^[0-9a-f]{16,}$/i.test(v)) return true; // 长 hex（token / 摘要）
  // 不透明串：16 位起步（含 18 位的 abcdefghij0123456 这类）
  if (/^[A-Za-z0-9_\-+/=.]{16,}$/.test(v)) return true;
  if (/(token|secret|passw|pwd|session|auth|key|sign|jsessionid|sid)/i.test(v)) return true;
  return false;
}

/**
 * path 段内嵌凭据的脱敏（t30 / S-10）。
 *
 * `origin + pathname` 重组只挡掉了 userinfo 与 `#fragment`，**path 本身是原样保留的**，
 * 而真实世界里 token 就藏在 path 里：
 * - `https://h/p;jsessionid=ABCDEF012`（矩阵参数 / Java 容器会话 id）
 * - `https://h/reset/9f8e7d6c5b4a3210`（重置链接把 token 放段里）
 *
 * 规则（逐段处理，`/` 分隔）：
 * 1. 段内的 `;k=v` 矩阵参数 → 值一律 `<redacted>`（保留键名，便于看出「这里原来有会话语义」）；
 * 2. 段内 `;flag`（无 `=`）→ 整段丢弃该参数；
 * 3. 整段形似不透明凭据（`looksLikeSecretValue`）→ 整段替换为 `<redacted>`；
 * 4. 其余段原样保留（路径结构对「打开哪个页面」有意义，不能整体丢弃）。
 */
function sanitizePathname(pathname: string): string {
  const raw = String(pathname ?? '');
  if (!raw) return '';
  const trailingSlash = raw.endsWith('/');
  const segments = raw.split('/').map((seg) => {
    if (!seg) return seg;
    const [head, ...matrix] = seg.split(';');
    const kept = matrix.map((m) => {
      const eq = m.indexOf('=');
      if (eq < 0) return '';                       // 无值的矩阵参数（;flag）丢掉
      const k = m.slice(0, eq);
      return `${k}=${REDACTED}`;                   // 有值的一律打码
    }).filter(Boolean);
    const headSafe = looksLikeSecretValue(head) ? REDACTED : head;
    return [headSafe, ...kept].join(';');
  }).map((seg) => seg);
  const out = segments.join('/');
  return trailingSlash && out && !out.endsWith('/') ? `${out}/` : out;
}

/**
 * 出境面 URL 脱敏。**不可解析 / 非 http(s) 一律返回空串**（调用方据此「不写这条」）。
 *
 * - ① `username` / `password` 直接丢弃；
 * - ② query **只保留白名单键**（`page` / `id` / `tab` / `projectCode`），其余键**整键丢弃**
 *   （不是「值打码」）；白名单键内部再做值级校验：值形似凭据时替换为字面量 `<redacted>`；
 * - ③ 非 http(s) 视为不合法；
 * - ④ `#fragment` **整段丢弃**（连「这里原来有参数」都不留）；
 * - ⑤ **path 段内嵌凭据**也处理：`;k=v` 的矩阵参数值打码、形似 token 的整段替换（见 `sanitizePathname`）。
 */
export function sanitizeUrl(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return '';
  }
  if (!/^https?:$/i.test(u.protocol)) return '';

  const parts: string[] = [];
  for (const key of URL_QUERY_WHITELIST) {
    for (const value of u.searchParams.getAll(key)) {
      const safe = looksLikeSecretValue(value) ? REDACTED : encodeURIComponent(value);
      parts.push(`${encodeURIComponent(key)}=${safe}`);
    }
  }
  const query = parts.length ? `?${parts.join('&')}` : '';
  // 用 origin + pathname 重组：userinfo 与 fragment 因此自然不在结果里（不靠后续 replace）
  return `${u.origin}${sanitizePathname(u.pathname)}${query}`;
}

/* ================================================================
   ② valueRef（契约 §5.6）
   ================================================================ */

/**
 * 生成环境变量名（`/^[A-Z][A-Z0-9_]{0,39}$/`）。
 *
 * **t30 / S-12：入参从「步骤 title」换成受控来源 `(kind, ordinal)`。**
 * 为什么必须换：旧签名拿 Recorder 的 `title` 派生 ref，而 title 是**外部不可信文本**——
 * 标题里塞一个 `Pw_AC5_9x!QZ`，ref 就变成 `PASSWORD_PW_AC5_9X_QZ`，等于把值原文写进了库，
 * 绕开「明文永不出现」这条红线（脱敏只挡住了 `value` 字段，挡不住 `title`）。
 * 现在只用两个受控量：候选的 `kind`（枚举，来自解析器）+ 本次解析里的序号，
 * 形状如 `FILL_CSS_1` / `FILL_ROLE_2`；用户文本**任何字符都不进入**变量名。
 *
 * @param kind    候选的定位类型（来自 `ElementPasteCandidate['kind']`，非法/缺失时退 `FIELD`）
 * @param ordinal 本次解析里第几个 `fill` 步骤（1-based；保证同一次解析内不重名）
 */
export function valueRefOf(kind: unknown, ordinal: number): string {
  const rawKind = String(kind ?? '').trim().toLowerCase();
  const kindPart = /^[a-z][a-z0-9]{0,9}$/.test(rawKind) ? rawKind.toUpperCase() : 'FIELD';
  const n = Number.isFinite(ordinal) && ordinal > 0 ? Math.floor(ordinal) : 1;
  const ref = `FILL_${kindPart}_${n}`.slice(0, 40);
  // 兜底自检：万一将来拼法变了，也必须仍然满足契约的正则
  return /^[A-Z][A-Z0-9_]{0,39}$/.test(ref) ? ref : `FILL_${n}`;
}

/* ================================================================
   ③ 草稿 → 落库步骤（契约 §5.5 第 1、2、3 条）
   ================================================================ */

/** 一条被丢弃的步骤（对应元素没被导入） */
export interface DroppedStep {
  candidateKey: string;
  /** 逐字（契约 §5.5 第 3 条）：界面显示「N 步因对应元素未导入而未保存」 */
  reason: '对应元素未导入';
}

export interface FinalizeResult {
  steps: UiStepRecord[];
  dropped: DroppedStep[];
}

/** `note` 截到 200（超长自由文本不许落库，[C-119] 第 6 款） */
function noteOf(raw?: string): string | undefined {
  const s = String(raw ?? '').trim();
  if (!s) return undefined;
  return s.length > MAX_STEP_NOTE ? `${s.slice(0, MAX_STEP_NOTE - 1)}…` : s;
}

/** 不变量 4（M11c）的逐字错误文案（改一个标点都要改单测） */
export const ERR_BAD_VALUE_LENGTH = '步骤值长度不合法：只接受非负整数';

/**
 * 校验 `valueMeta.length`：只接受**非负整数**（契约 §5.2 不变量 4 / §5.8-13）。
 *
 * `NaN` / `Infinity` / 字符串 / 负数一律抛错——**在落库之前**抛（纯函数抛错，不写库、
 * 不进 pendingSteps）。`0` 合法：那不是「没算」，是真没输入。
 */
export function assertValueLength(len: unknown): number {
  if (typeof len !== 'number' || !Number.isInteger(len) || len < 0) {
    throw new Error(ERR_BAD_VALUE_LENGTH);
  }
  return len;
}

/**
 * 把草稿变成落库步骤：`candidateKey` → `elementId`（`idMap` 由「确认导入」那一刻建），
 * 命中的填 `elementId`，没命中的**丢弃并如实报告**（不静默、不补假 id）。
 *
 * 落库形状（契约 §5.2.1）：
 * - `navigate` → `{ locator: { kind: 'url', value }, elementId: null }`（`elementId` **显式 null**，
 *   顶层**没有** `url` 字段）；
 * - 其余动作 → 只带 `elementId`，**不产出 `locator`**，因此结构上不可能出现非 navigate 的 `kind:'url'`。
 *
 * `index` 在最后统一重排成 `0..n-1`：中间丢了一条也不会留洞（契约 §5.8 判据 6）。
 */
export function finalizeSteps(drafts: RecorderStepDraft[], idMap: Map<string, string>): FinalizeResult {
  const steps: UiStepRecord[] = [];
  const dropped: DroppedStep[] = [];

  for (const draft of Array.isArray(drafts) ? drafts : []) {
    if (!draft) continue;
    const note = noteOf(draft.note);

    if (draft.action === 'navigate') {
      // 解析层已保证 navigate 的 url 非空（脱敏后为空的 navigation 在解析阶段就 skip 了）
      steps.push({
        id: newId('step-'),
        index: 0, // 下面统一重排
        action: 'navigate',
        locator: { kind: 'url', value: String(draft.url ?? '') },
        // §5.2.1：**显式 null**（不是 undefined、不是省略）——「本步不关联元素」
        elementId: null,
        ...(note ? { note } : {}),
      });
      continue;
    }

    const elementId = draft.candidateKey ? idMap.get(draft.candidateKey) : undefined;
    if (!elementId) {
      dropped.push({ candidateKey: String(draft.candidateKey ?? ''), reason: '对应元素未导入' });
      continue;
    }
    // 不变量 4：长度非法在这里抛（不进 pendingSteps、不写库）
    const length = draft.valueMeta ? assertValueLength(draft.valueMeta.length) : undefined;
    steps.push({
      id: newId('step-'),
      index: 0,
      action: draft.action,
      elementId,
      ...(draft.valueRef ? { valueRef: draft.valueRef } : {}),
      ...(length === undefined ? {} : { valueMeta: { redacted: true as const, length } }),
      ...(note ? { note } : {}),
    });
  }

  return { steps: steps.map((s, i) => ({ ...s, index: i })), dropped };
}

/* ================================================================
   ④ 落库形状校验（§5.2.1 的可判定判据，供生成侧 / 下一批复用）
   ================================================================ */

export type StepShapeProblemCode =
  | 'navigate-not-url'
  | 'navigate-element-not-null'
  | 'navigate-has-url-key'
  | 'non-navigate-url-kind'
  | 'unknown-kind';

export interface StepShapeProblem {
  /** 步骤在数组里的下标（`index` 连续时等于 `step.index`） */
  stepIndex: number;
  code: StepShapeProblemCode;
  message: string;
}

/**
 * 校验一批落库步骤是否符合 §5.2.1 的承载方式。返回空数组 = 合规。
 *
 * 五条判据（每条都对应一个证伪形态）：
 * 1. `navigate` 必须用 `locator{kind:'url'}` 承载 URL（否则 `navigate-not-url`）；
 * 2. `navigate` 的 `elementId` **必须是 `null`**（`undefined` 也判违规 —— `navigate-element-not-null`）；
 * 3. `navigate` 不许有顶层 `url` 字段（`navigate-has-url-key`）；
 * 4. 非 `navigate` 步不许出现 `kind:'url'`（`non-navigate-url-kind`）；
 * 5. 任何 `locator.kind` 必须在 11 值集合里（`unknown-kind`，防止生成侧静默归一成 css）。
 *
 * 为什么要有这个校验器：`finalizeSteps` 结构上产不出 2/4 这两类违规，但**库里的老数据**
 * 与**下一批的生成侧**都可能拿到不合法形状；把它做成纯函数，下一批接生成器时直接复用，
 * 不用再写一遍判据（契约 §7 第 8 项把生成侧登记为下一批第一件事）。
 */
export function checkStepShapes(steps: UiStepRecord[]): StepShapeProblem[] {
  const problems: StepShapeProblem[] = [];
  (Array.isArray(steps) ? steps : []).forEach((step, i) => {
    if (!step) return;
    const at = typeof step.index === 'number' ? step.index : i;
    const kind = step.locator ? step.locator.kind : undefined;
    if (kind !== undefined && !isUiStepLocatorKind(kind)) {
      problems.push({ stepIndex: i, code: 'unknown-kind', message: `第 ${at + 1} 步的定位方式不在 11 值集合里：${String(kind)}` });
    }
    if (step.action === 'navigate') {
      if (!step.locator || step.locator.kind !== 'url') {
        problems.push({ stepIndex: i, code: 'navigate-not-url', message: `第 ${at + 1} 步是打开页面步骤，但没有用 locator{kind:'url'} 承载地址` });
      }
      if (step.elementId !== null) {
        problems.push({ stepIndex: i, code: 'navigate-element-not-null', message: `第 ${at + 1} 步是打开页面步骤，elementId 必须是 null（当前 ${String(step.elementId)}）` });
      }
      if ('url' in (step as unknown as Record<string, unknown>)) {
        problems.push({ stepIndex: i, code: 'navigate-has-url-key', message: `第 ${at + 1} 步带了顶层 url 字段，应当放进 locator.value` });
      }
      return;
    }
    if (kind === 'url') {
      problems.push({ stepIndex: i, code: 'non-navigate-url-kind', message: `第 ${at + 1} 步不是打开页面步骤，不能用 kind:'url'` });
    }
  });
  return problems;
}

/* ================================================================
   §5.3 不变量 1 / 2 的**可判定**校验器（v4 改成等式，不再靠「一一对应」这句话）
   ================================================================ */

export interface ParseInvariantReport {
  /** 每条产出步骤的来源下标 */
  stepSourceIndexes: number[];
  /** 每条被 skip 的步骤下标 */
  skippedIndexes: number[];
  /** 交集（非空 = 同一条输入步骤既产 step 又进 skip） */
  overlap: number[];
  /** `0..输入条数-1` 里两边都没有的下标（非空 = 有步骤被静默丢了） */
  missing: number[];
  /** 同一侧重复出现的下标 */
  duplicated: number[];
  /** 并集 === `{0..输入条数-1}`（不变量 1） */
  complete: boolean;
  /** 候选数（`candidates.length`）——**2① 的左端** */
  stepCandidates: number;
  /** 非 navigate 的产出步骤数——2① 的右端、2② 的右端第一项 */
  nonNavigateSteps: number;
  /**
   * **元素侧输入数**——2② 的左端。
   *
   * 只能**从输入 `steps[]` 按 `type` 数**（`click` / `doubleClick` / `change`）；
   * 用产出侧反推（「非navigate + elementSide skip」）就是同义反复，永远为真、等于没断言
   * （契约 §5.2 不变量 2 的禁令）。
   */
  elementSideInputCount: number;
  /** 带元素语义的 skip 数（`elementSide:true`）——2② 的右端第二项 */
  elementSideSkips: number;
  /** **2① 候选 1:1**：`stepCandidates === nonNavigateSteps` */
  candidateOneToOne: boolean;
  /** **2② 元素侧输入守恒**：`elementSideInputCount === nonNavigateSteps + elementSideSkips` */
  elementSideConservation: boolean;
}

/**
 * 元素侧输入的类型集合（**唯一真源**）。
 *
 * 与 `parseRecorder.ts` 的 `isElementAction` 是同一个集合——那边直接 import 本常量，
 * 所以「元素侧」在解析侧与校验侧不可能各说一套（契约 §5.2 不变量 2② 引用的就是这个集合）。
 */
export const ELEMENT_SIDE_STEP_TYPES: readonly string[] = ['click', 'doubleClick', 'change'];

/** 这条输入的 `type` 是否属于元素侧（`click` / `doubleClick` / `change`） */
export function isElementSideStepType(raw: unknown): boolean {
  return ELEMENT_SIDE_STEP_TYPES.includes(String(raw ?? '').trim());
}

/** 从**输入侧**按类型数元素侧条数（2② 的左端；契约禁止从产出侧反推） */
export function countElementSideInputSteps(inputSteps: unknown[]): number {
  return (Array.isArray(inputSteps) ? inputSteps : []).filter((s) => {
    const type = (s && typeof s === 'object') ? (s as { type?: unknown }).type : '';
    return isElementSideStepType(type);
  }).length;
}

/**
 * 判定契约 §5.2 的不变量 1 与 2（v6：不变量 2 是**两条并列等式**）。
 *
 * @param result     `parseRecorderFull` 的返回值
 * @param inputSteps 输入 JSON 的 `steps[]`（**不是**条数：2② 的左端要按 `type` 数，
 *                   「有没有被静默丢」也要靠它才能判）
 */
export function checkParseInvariants(result: RecorderParseResult, inputSteps: unknown[]): ParseInvariantReport {
  const inputs = Array.isArray(inputSteps) ? inputSteps : [];
  const totalInputSteps = inputs.length;

  const stepSourceIndexes = (result.steps || []).map((s) => s.sourceIndex);
  const skippedIndexes = (result.skippedSteps || []).map((s) => s.index);

  const overlap = stepSourceIndexes.filter((i) => skippedIndexes.includes(i));
  const all = [...stepSourceIndexes, ...skippedIndexes];
  const seen = new Set<number>();
  const duplicated = new Set<number>();
  for (const i of all) {
    if (seen.has(i)) duplicated.add(i);
    seen.add(i);
  }
  const missing: number[] = [];
  for (let i = 0; i < totalInputSteps; i += 1) {
    if (!seen.has(i)) missing.push(i);
  }

  const stepCandidates = (result.candidates || []).length;
  const nonNavigateSteps = (result.steps || []).filter((s) => s.action !== 'navigate').length;
  const elementSideSkips = (result.skippedSteps || []).filter((s) => s.elementSide).length;
  // 左端**只**来自输入类型计数（契约 §5.2 禁令：不许用右边反推左边）
  const elementSideInputCount = countElementSideInputSteps(inputs);

  return {
    stepSourceIndexes,
    skippedIndexes,
    overlap,
    missing,
    duplicated: [...duplicated].sort((a, b) => a - b),
    complete: overlap.length === 0 && missing.length === 0 && duplicated.size === 0 && all.length === totalInputSteps,
    stepCandidates,
    nonNavigateSteps,
    elementSideInputCount,
    elementSideSkips,
    // 2①：候选与非 navigate 步骤 1:1（每条步骤只取第一条可用候选）
    candidateOneToOne: stepCandidates === nonNavigateSteps,
    // 2②：元素侧输入守恒（每个元素侧输入要么产 step、要么进 elementSide:true 的 skip）
    elementSideConservation: elementSideInputCount === nonNavigateSteps + elementSideSkips,
  };
}

/* ================================================================
   ④ 落库前闸门：悬空引用（契约 §5.5 第 4 条 / [C-119a] ②）
   ================================================================ */

export interface StepRefProblem {
  /** 步骤在数组里的下标（`index` 连续时等于 `step.index`） */
  stepIndex: number;
  elementId: string;
  /** 给用户看的一句话（含元素名，不知道名字时退化成 id） */
  message: string;
}

export interface StepRefCheck {
  ok: boolean;
  problems: StepRefProblem[];
  /** `ok === false` 时给界面直接显示的一句话；`ok === true` 时为空串 */
  message: string;
}

/** 页面里能提供「元素名」的最小形状（结构型，`PomPage` 直接可传） */
export interface StepRefPageLike {
  elements?: Array<{ id?: string; name?: string; locator?: string }>;
}

/**
 * 校验「每一步的 `elementId` 都能在这页的元素里找到」。
 *
 * 为什么必须在**写 `uiRecordings` 之前**跑一次：两次 `ws:set` 非原子是已知限制
 * （`docs/契约-本地测试资产工作站.md:1381` / [C-119a]），但**悬空引用是可以在这一侧挡住的**——
 * 一旦写进去，回放时会拿一个不存在的元素生成空定位器，属最难排查的一类。
 */
export function checkStepRefs(steps: UiStepRecord[], page: StepRefPageLike): StepRefCheck {
  const byId = new Map<string, string>();
  for (const el of (page && page.elements) || []) {
    const id = el && typeof el.id === 'string' ? el.id : '';
    if (!id) continue;
    const label = String(el.name || el.locator || '').trim();
    byId.set(id, label);
  }

  const problems: StepRefProblem[] = [];
  (Array.isArray(steps) ? steps : []).forEach((step, i) => {
    const elementId = step && typeof step.elementId === 'string' ? step.elementId : '';
    if (!elementId) return; // navigate 与将来的无元素步骤
    if (byId.has(elementId)) return;
    const at = typeof step.index === 'number' ? step.index : i;
    problems.push({
      stepIndex: i,
      elementId,
      message: `第 ${at + 1} 步引用的元素已不在这个页面里（${elementId}）`,
    });
  });

  if (!problems.length) return { ok: true, problems: [], message: '' };
  const names = problems
    .map((p) => {
      const label = byId.get(p.elementId);
      return label ? `第 ${p.stepIndex + 1} 步引用的「${label}」已不存在` : `第 ${p.stepIndex + 1} 步引用的元素已不存在（${p.elementId}）`;
    })
    .slice(0, 3)
    .join('；');
  return {
    ok: false,
    problems,
    message: `有 ${problems.length} 步指向不存在的元素，未保存：${names}${problems.length > 3 ? ' 等' : ''}。请把这几个元素加回页面，或删掉这些步骤后再保存`,
  };
}

/* ================================================================
   ⑤ 单条步数上限 + 集合上限裁剪（契约 §5.7）
   ================================================================ */

/** 单条超 300 步的**逐字**拒绝文案（契约 §5.7，超出拒绝保存而不是静默裁剪） */
export function tooManyStepsText(count: number): string {
  return `一次录制最多 ${MAX_STEPS} 步（当前 ${count} 步）：请拆分或删掉多余步骤`;
}

/**
 * 单条超过集合字节上限时的提示（`singleOverflow:'keep'` 的缺省语义：保留但要说出来）。
 *
 * **逐字对齐契约 §5.7 / 验收 E3-31（M12）**：`这条录制已超过单条上限（1536 KB），保存时不会被裁剪`。
 * t25 / A-05 修的就是这句：以前这里返回的是另一句话、而且**没有任何组件调用它**（死代码），
 * 于是 E3-31「按文本能查到节点」必然是假绿。现在由 `ElementLibTab` 的「本页录制」列表按条渲染，
 * 是否超限由 `isSingleOverflowRecording()` 判定（同一处真源）。
 */
export function singleOverflowText(): string {
  return '这条录制已超过单条上限（1536 KB），保存时不会被裁剪';
}

/** 取「一条录制占了多大」的明文字节数（与 `trimToCaps` 的度量口径一致：`JSON.stringify` + UTF-8） */
export function recordingBytesOf(recording: unknown): number {
  return byteLenOf(recording);
}

/**
 * 这条录制是否已超单条字节上限（`capsOf('uiRecordings').maxBytes`，即 1536 KB）。
 *
 * 判定点只有这一处：界面文案、单测、将来的提示都从这里取，避免「文案一处、判据另一处」漂移。
 */
export function isSingleOverflowRecording(recording: unknown): boolean {
  const maxBytes = capsOf('uiRecordings').maxBytes;
  if (typeof maxBytes !== 'number') return false;
  return recordingBytesOf(recording) > maxBytes;
}

export interface RecordingWritePlan<T> {
  items: T[];
  dropped: number;
  /** `dropped === 0` 时为空串（[C-25]：不许静默丢） */
  notice: string;
}

/** 只要求「能取到 id 与 updatedAt」——`UiRecordingRecord` 与既有的最小 `UiRecording` 都可传 */
export interface RecordingLike {
  id: string;
  updatedAt?: string;
}

/**
 * 录制集合写入前的裁剪计划（契约 §5.7）。
 *
 * 与 `trimPagesForWrite` 同源：把**刚保存的那条**（`keepId`）钉成「最新」参与排序，
 * 其余按 `updatedAt` 排。理由同 `pomModel.ts:248-261`——按 `updatedAt` 排会把「刚改的那条」
 * 当最旧丢掉，用户的操作结果当场消失。
 */
export function trimRecordingsForWrite<T extends RecordingLike>(next: T[], keepId?: string): RecordingWritePlan<T> {
  const caps = capsOf('uiRecordings');
  const cut = trimToCaps(next, caps, {
    timeOf: (r) => (keepId && r.id === keepId ? PINNED : String(r.updatedAt || '')),
  });
  const notice = cut.dropped
    ? `录制数已达上限（${caps.maxItems}）：最早 ${cut.dropped} 条已清理；刚保存的录制不会被裁掉`
    : '';
  return { items: cut.items, dropped: cut.dropped, notice };
}
