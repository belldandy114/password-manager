/**
 * 粘贴导入的公共类型（1.36.0 / B6，渲染层契约 §6.2）。
 *
 * 纯类型 + 纯函数模块：**零 IPC、零 window、零 React**。解析器只做「文本 → 候选行」，
 * 写库由调用方走既有的 `cleanPageForWrite` + `trimPagesForWrite` + `ws:set`（§6.2 的唯一写入路径）。
 */

import type { PomLocatorKind } from '../pageobject';

/** 三种可识别的输入格式 */
export type PasteSource = 'recorder-json' | 'playwright-js' | 'html';

/**
 * Playwright codegen 的 Target（契约 [A1-8]，`[Z-3]` 裁定）：**输入侧**三语法兼容。
 *
 * - 这是**只读回显**字段：只用来在预览表里标「这行是 Python 写法」，**不进 `pomPages`**；
 * - 界面**不得**因为它在任何地方长出语种选择控件（`[N-4]` 的判据）；
 * - `PasteSource` 的取值**零改动**（`'playwright-js'` 现在语义是「Playwright codegen 脚本，
 *   任意 Target」）；改字面量要动 3 个测试 + 弹窗，收益为零。
 */
export type PasteTarget = 'js' | 'python' | 'java';

/** Target 的展示名（只读文本，不是选项） */
export const PASTE_TARGET_LABEL: Record<PasteTarget, string> = {
  js: 'JS',
  python: 'Python',
  java: 'Java',
};

/** 每行的把握程度：
 * - `exact`：定位器唯一或语义明确（`#id` / `[aria-label]` / `getByRole(name)` / `getByText`）；
 * - `guess`：能生成但可能失配（结构性 css、`filter()` / `nth()` 链、只有 class 的 HTML）；
 * - `unknown`：连标签都没解析出来（`locator: ''`，默认不勾选）。
 */
export type PasteConfidence = 'exact' | 'guess' | 'unknown';

/** 一条可导入的候选元素（与 `PomElementRow` 的字段一一对应，外加「凭哪条特征认出来的」） */
export interface ElementPasteCandidate {
  /** 建议的元素名（用户可在预览表里改） */
  name: string;
  locator: string;
  kind: PomLocatorKind;
  /** `kind='role'` 时的可访问名 */
  role?: string;
  confidence: PasteConfidence;
  /** 一句人话：为什么判成这个把握度（预览表里单独一列，不折叠） */
  reason: string;
  source: PasteSource;
  /** 这行是哪种 codegen Target 的写法（只读回显；非 codegen 格式时没有该字段） */
  target?: PasteTarget;
}

/** 整段输入认不出来时的固定文案（逐字定稿，见渲染层契约 §6.2） */
export const PASTE_UNKNOWN_REASON = '无法识别：支持 DevTools Recorder 导出的 JSON / Playwright codegen 脚本 / Elements 复制的 HTML';

/** 元素名建议的统一截断（预览表里一行能放下） */
export const NAME_HINT_MAX = 30;

/**
 * 一条「认不出」的行（review-code：不许静默消失，必须能对用户说清楚为什么）。
 *
 * `reason` 一律非空，由 `mapChain.skipReasonOf()` 统一产出；`text` 截断到 160 字只为回显。
 */
export interface SkippedLine {
  /** 1-based 行号（多行文本里的位置，便于用户在粘贴框里找） */
  line: number;
  /** 该行原文（≤160 字） */
  text: string;
  /** 为什么认不出（逐字给用户看） */
  reason: string;
}

/**
 * 一次解析的结果（契约 [A1-8] (5)「不静默」）。
 *
 * `skippedLines` = **看起来是定位行、但这一行认不出**的行（f-string / 变量插值 / 未知方法 /
 * 括号或引号没闭合 / 三语法都不匹配），每条带行号、原文与原因。
 * 纯动作行与非定位行**不计入**——它们是「预期忽略」，不是「没认出来」。
 * 界面上必须显示「N 行未识别」并能展开看原因，不许把「N 行没认出来」演成「成功导入 0 条」。
 */
export interface PasteReport {
  candidates: ElementPasteCandidate[];
  /** 认不出被跳过的行（只读回显，不进库）；`.length` 就是界面上的「N 行未识别」 */
  skippedLines: SkippedLine[];
}

/* ================================================================
   1.37.0（B9 / [E3]）：录制步骤的中间结构（**不进库**）
   ================================================================ */

/**
 * 一条「准备入库」的步骤草稿（契约 §5.2）。
 *
 * 它**不是** `UiStep`：草稿里的 `candidateKey` 是解析期的数组下标，落库前要换成真正的 `elementId`。
 * 中间夹这一层的原因是「解析」与「写库」之间隔着一次用户确认（用户可能不勾某些行），
 * 元素 id 只能在那之后（`blankElement()` 那一刻）才存在（契约 §5.5）。
 */
export interface RecorderStepDraft {
  /**
   * 稳定键：**与 candidate 一一对应**，值就是候选在 `candidates` 里的下标字符串（`'0'`、`'1'`…）。
   *
   * `navigate` 步骤**不占**候选（它没有元素），此键为空串 `''` —— 契约 §5.4「不占 candidateKey」。
   * 注意：它**不是**判定不变量 1 的依据（两套编号不同源，契约 v2 已废弃那种写法），见 `sourceIndex`。
   */
  candidateKey: string;
  /**
   * 来源步骤下标（= 输入 JSON 的 `steps[]` 下标，0-based）。**中间结构，不进库**（契约 §5.2 M11a）。
   *
   * 它存在的唯一目的：让「同一条输入步骤不许既产 step 又进 skip、也不许漏」成为**可判定**断言——
   * 与 `SkippedStep.index` 同源同空间，才能取交集/并集（`checkParseInvariants`）。
   */
  sourceIndex: number;
  /** v1 白名单只有这三个（§5.4）；`select` / `press` / `assert` 一律不产出 */
  action: 'navigate' | 'click' | 'fill';
  /** `navigate` 才有（**已脱敏**，见契约 §5.6）；落库时搬进 `locator{kind:'url'}`，不留在顶层 */
  url?: string;
  /** `fill` 才有：只存「填了多少个字符」，不存值 */
  valueMeta?: { redacted: true; length: number };
  /** `fill` 才有：环境变量名（`/^[A-Z][A-Z0-9_]{0,39}$/`） */
  valueRef?: string;
  /** 补充说明（≤200），如「双击（doubleClick）」「来源：DevTools Recorder change 步骤」 */
  note?: string;
}

/**
 * 一条**没入库**的步骤（契约 §5.4「报告不编」）。
 *
 * `reason` 逐字给用户看，界面上聚合成「N 步未入库」。绝不因为「这一版不支持」就把它
 * 编成最接近的动作（`keydown` 编成 `press`、`change` 编成带假序号的 `select` 都属编数据）。
 */
export interface SkippedStep {
  /** 该步骤在 Recorder JSON `steps[]` 里的 0-based 下标（与 `RecorderStepDraft.sourceIndex` 同源同空间） */
  index: number;
  /** 原始 `step.type`（未知类型截断到 40） */
  type: string;
  reason: string;
  /**
   * 这条被 skip 的步骤**是否带元素语义**（契约 §5.2 M11b）。
   *
   * - `true` = 本来该产出一个候选，因 `selectors` 为空 / 不可识别而没产（`click` / `doubleClick` / `change`）；
   * - `false` = 本来就不产候选（`keydown` / `hover` / `scroll` / `navigation` 无地址 / 未知类型）。
   *
   * 不变量 2 的计数等式靠它成立；把 `hover` 标成 `true` 就等于「元素侧凭空多一条」。
   */
  elementSide: boolean;
}

/**
 * 一次 Recorder 解析的完整结果（契约 §5.3）。
 *
 * 不变量（都是**可判定**的，工具在 `recorderSteps.ts` 的 `checkParseInvariants`）：
 * 1. `steps.map(s => s.sourceIndex)` 与 `skippedSteps.map(s => s.index)` **交集 = ∅**，
 *    且**并集 = 输入 `steps[]` 的下标全集**（「同一条步骤不许既产 step 又进 skip，也不许漏」）；
 * 2. `candidates.length === steps.filter(s => s.action !== 'navigate').length
 *    + skippedSteps.filter(s => s.elementSide).length`；
 * 3. `JSON.stringify(本对象)` 里**不出现任何输入值的原文**（探针口令 0 命中）；
 * 4. `valueMeta.length` 只接受非负整数（非法值在 `finalizeSteps` 抛错，见 `recorderSteps.ts`）。
 */
export interface RecorderParseResult {
  candidates: ElementPasteCandidate[];
  steps: RecorderStepDraft[];
  skippedSteps: SkippedStep[];
}

/** 取一段人话作名字：合并空白 + 截断 */
export function nameHint(raw: string, fallback = '未命名元素'): string {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return fallback;
  return s.length > NAME_HINT_MAX ? `${s.slice(0, NAME_HINT_MAX)}…` : s;
}
