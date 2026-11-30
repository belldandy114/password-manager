/**
 * ① DevTools Recorder 导出的 JSON → 候选元素（1.36.0 / B6）。
 *
 * Recorder 的导出形状（Chromium 117+ 实测）：
 * ```json
 * { "title": "登录", "steps": [ { "type": "click", "title": "提交",
 *   "selectors": [ ["#submit"], ["aria/提交"] ] } ] }
 * ```
 * `selectors` 是**候选数组的数组**：外层按优先级排（Recorder 自己已经把最稳的放前面），
 * 内层是 `[selector, ...其它参数]`。这里只取每条步骤的**第一条可用候选** —— 一个元素一个定位器，
 * 多候选并存会让「改定位器」这件事没有唯一答案。
 *
 * 选择器前缀与映射（Recorder 的 `selectors` 语法）：
 * - `aria/提交` → 可访问名。元素库没有「aria 名」这种 kind，落到 `text`（可见文本最接近）；
 * - `role/button[name="登录"]` → `kind:'role'`（`locator` 存角色名、`role` 存可访问名，与 [C-28] 对齐）；
 * - `text/全部` → `kind:'text'`；
 * - `xpath/…`、`//…` → `kind:'xpath'`；
 * - 其余（`#id`、`.cls`、`div > span`）→ `kind:'css'`。
 */

import type {
  ElementPasteCandidate, PasteConfidence, RecorderParseResult, RecorderStepDraft, SkippedStep,
} from './types';
import { nameHint } from './types';
import { isElementSideStepType, sanitizeUrl, valueRefOf } from '../recorderSteps';

/** 结构性 css（换数据就会失配）：伪类 / 后代组合 / 纯标签 */
function cssConfidence(css: string): { confidence: PasteConfidence; reason: string } {
  const s = String(css ?? '').trim();
  if (!s) return { confidence: 'unknown', reason: '空选择器' };
  if (/:[a-z-]+\(|:(nth|first|last|eq)/i.test(s)) {
    return { confidence: 'guess', reason: 'css 里带结构性伪类（如 :nth-child），列表顺序一变就会指错行' };
  }
  if (/^#[\w-]+$/.test(s)) return { confidence: 'exact', reason: '按 id 定位，同一页只有一个' };
  if (/^\[[^\]]+="[^"]*"\]$/.test(s)) return { confidence: 'exact', reason: '按属性精确定位' };
  if (/^[a-z][\w-]*$/i.test(s)) return { confidence: 'guess', reason: '只有标签名（如 div），页面上通常不止一个' };
  if (/^\.[\w-]+$/.test(s) || /^[a-z][\w-]*\.[\w-]+/i.test(s)) {
    return { confidence: 'guess', reason: '按 class 定位，样式改名或同类多行时会失配' };
  }
  return { confidence: 'exact', reason: 'Recorder 记录的 css 选择器（含 id/属性组合，通常唯一）' };
}

/** `role/button[name="登录"]` → { role: 'button', name: '登录' } */
function parseRoleSelector(sel: string): { role: string; name: string } | null {
  const m = sel.match(/^role\/([\w-]+)(?:\[name="([^"]*)"\])?/i);
  if (!m) return null;
  return { role: m[1], name: m[2] ?? '' };
}

/** 单条 selector 文本 → 候选（不带 name，名字由调用方补） */
function candidateOfSelector(
  sel: string,
): { kind: ElementPasteCandidate['kind']; locator: string; role?: string; confidence: PasteConfidence; reason: string } | null {
  const s = String(sel ?? '').trim();
  if (!s) return null;

  const role = parseRoleSelector(s);
  if (role) {
    return {
      kind: 'role', locator: role.role.toLowerCase(), role: role.name,
      confidence: role.name ? 'exact' : 'guess',
      reason: role.name ? 'Recorder 记录的是「角色 + 可访问名」，语义稳定' : '只有角色名、没有可访问名，页面上同类元素会撞车',
    };
  }
  if (s.startsWith('aria/')) {
    const v = s.slice('aria/'.length);
    return { kind: 'text', locator: v, confidence: 'guess', reason: '可访问名按可见文本存（元素库没有 aria-name 这种类型）' };
  }
  if (s.startsWith('text/')) {
    return { kind: 'text', locator: s.slice('text/'.length), confidence: 'guess', reason: '按可见文本定位，文案一改就失配' };
  }
  if (s.startsWith('xpath/') || s.startsWith('//')) {
    return { kind: 'xpath', locator: s.replace(/^xpath\//, ''), confidence: 'guess', reason: 'xpath 与页面结构强耦合，改版就断' };
  }
  const css = s.replace(/^css\//, '');
  const c = cssConfidence(css);
  return { kind: 'css', locator: css, confidence: c.confidence, reason: c.reason };
}

/**
 * 解析 Recorder JSON。
 *
 * 认不出来（不是 JSON / 没有 steps）→ 空数组（**不抛**：用户可能把别的东西粘进来了，
 * 调用方据此显示「无法识别」并写 0 条）。
 *
 * 1.37.0 起本函数**转调** `parseRecorderFull().candidates`（契约 §5.3 方案 B）：签名与逐条结果
 * 一字未改，只是把「解析」这件事收口到唯一实现，避免两份循环将来漂移。
 */
export function parseRecorder(text: string): ElementPasteCandidate[] {
  return parseRecorderFull(text).candidates;
}

/* ================================================================
   1.37.0（B9 / [E3]）：steps 序列解析（契约 §5.3 / §5.4 / §5.6）
   ================================================================ */

/** 未知 `type` 在 skip 文案里的截断长度（避免把一整段脏 JSON 塞进界面） */
const TYPE_MAX = 40;

/** skip 的三条**逐字**文案（契约 §5.4「skip 的固定文案」） */
function skipUnsupported(type: string): string {
  // t30 / R18：`type` 缺失（脏数据 / 非对象步骤）时不许拼出空槽
  //「未支持的步骤类型：（本版只入库…）」；用占位词把话说完整。
  const raw = String(type ?? '').slice(0, TYPE_MAX).trim();
  const t = raw || '(未声明 type)';
  return `未支持的步骤类型：${t}（本版只入库 navigate / click / fill）`;
}
const SKIP_NO_SELECTORS = '这条步骤没有定位器（selectors 为空），无法关联元素';
function skipKeyStep(type: string): string {
  // 契约给的逐字模板是「按键步骤（keydown）本版不入库：UiStep 没有按键字段」；
  // 用 `type` 插值而不是写死 keydown —— keyup 撞到同一句时不能谎报成 keydown。
  return `按键步骤（${String(type ?? '').slice(0, TYPE_MAX)}）本版不入库：UiStep 没有按键字段`;
}
/**
 * `navigation` 脱敏后没有可用地址（契约 v4 §5.4 的第 4 条 skip 文案，`SKIP_NO_URL` 是真源）。
 *
 * 导出而不是内部常量：单测要断言 `reason` 与**同一份真源**逐字相等（写第二遍字面量就等于另开一份真源）。
 */
export const SKIP_NO_URL = '这条步骤没有可用的 http/https 地址，无法作为打开页面的步骤';

/**
 * 量「这条 `change` 步骤填了多长」（t30 / R17）。
 *
 * **只按真实值算**：字符串取原长度；数字 / 布尔取其字面量长度；
 * 对象 / 数组 / 函数这类**量不出来**的按 0 记，并由调用方在 `note` 里明确标注
 * ——旧写法 `String(value)` 会得到 `'[object Object]'.length === 15` 这种假长度，
 * 让「已隐藏 N 位」显示一个凭空的数字。
 */
function measureValueLength(value: unknown): { length: number; unmeasurable: boolean } {
  if (value === null || value === undefined) return { length: 0, unmeasurable: false };
  if (typeof value === 'string') return { length: value.length, unmeasurable: false };
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return { length: String(value).length, unmeasurable: false };
  }
  return { length: 0, unmeasurable: true };
}

/** 取一条 selector 文本（外层数组的第一项），没有就返回 '' */
function firstSelectorOf(selectors: unknown): string {  if (!Array.isArray(selectors)) return '';
  for (const entry of selectors) {
    const sel = Array.isArray(entry) ? entry[0] : entry;
    if (typeof sel === 'string' && sel.trim()) return sel;
  }
  return '';
}

/**
 * 解析 Recorder JSON 的**完整**结果：候选元素 + 可入库步骤 + 被跳过的步骤。
 *
 * 不变量（契约 **v6**；判定器是 `recorderSteps.ts` 的 `checkParseInvariants`）：
 * 1. `steps.map(s => s.sourceIndex)` 与 `skippedSteps.map(s => s.index)` **交集 = ∅**、
 *    **并集 = 输入 `steps[]` 的下标全集**（同一条步骤不许既产 step 又进 skip，也不许漏）；
 * 2. 不变量 2 是**两条并列等式**（v5 的单式已废弃，见契约 §5.8-12 的回归哨兵）：
 *    ① `candidates.length === 非 navigate 步骤数`（每条步骤只取第一条可用候选，1:1）；
 *    ② `元素侧输入数 === 非 navigate 步骤数 + elementSide 为 true 的 skip 数`，
 *       左端必须**从输入按 `type ∈ {click, doubleClick, change}` 数**（`ELEMENT_SIDE_STEP_TYPES`），
 *       不许用「非 navigate + elementSide skip」反推（那是同义反复）；
 * 3. 返回值（`JSON.stringify` 之后）**不含任何输入值原文**——`fill` 只留长度与变量名。
 *
 * 旧写法（`candidateKey` 与 `index` 一一对应）**已废弃**：两套编号不同源，不可判定。
 * 认不出来 → 三个空数组，**不抛**（口径同上）。
 */
export function parseRecorderFull(text: string): RecorderParseResult {
  const empty: RecorderParseResult = { candidates: [], steps: [], skippedSteps: [] };
  let o: unknown;
  try {
    o = JSON.parse(String(text ?? ''));
  } catch {
    return empty;
  }
  const rawSteps = (o as { steps?: unknown }).steps;
  if (!Array.isArray(rawSteps)) return empty;

  const candidates: ElementPasteCandidate[] = [];
  const steps: RecorderStepDraft[] = [];
  const skippedSteps: SkippedStep[] = [];
  /** 本次解析里 `fill` 步骤的序号（t30 / S-12：valueRef 只由「受控来源」派生，见 `valueRefOf`） */
  let fillOrdinal = 0;

  rawSteps.forEach((raw, stepIndex) => {
    if (!raw || typeof raw !== 'object') {
      skippedSteps.push({ index: stepIndex, type: '', reason: skipUnsupported(''), elementSide: false });
      return;
    }
    const s = raw as {
      type?: unknown; title?: unknown; selectors?: unknown; url?: unknown; value?: unknown;
    };
    const type = typeof s.type === 'string' ? s.type.trim() : '';
    const title = typeof s.title === 'string' ? s.title.trim() : '';

    /* ---- ① navigation → navigate（不占候选，url 先脱敏） ---- */
    if (type === 'navigation' || type === 'navigate') {
      const url = sanitizeUrl(typeof s.url === 'string' ? s.url : '');
      if (!url) {
        skippedSteps.push({ index: stepIndex, type, reason: SKIP_NO_URL, elementSide: false });
        return;
      }
      steps.push({ candidateKey: '', sourceIndex: stepIndex, action: 'navigate', url });
      return;
    }

    /* ---- ② keydown / keyup / select / assert / 白名单外 → 只报告 skip ---- */
    // 「元素侧」的判定与 `recorderSteps.ELEMENT_SIDE_STEP_TYPES` 同一份真源（契约 §5.2 不变量 2②）
    const isElementAction = isElementSideStepType(type);
    if (type === 'keydown' || type === 'keyup') {
      skippedSteps.push({ index: stepIndex, type, reason: skipKeyStep(type), elementSide: false });
      return;
    }
    if (!isElementAction) {
      // 白名单外（hover / scroll / setViewport / close / emit / waitForElement / select / assert / 未知）
      skippedSteps.push({ index: stepIndex, type, reason: skipUnsupported(type), elementSide: false });
      return;
    }

    /* ---- ③ click / doubleClick / change → 候选 + 步骤 ---- */
    const selector = firstSelectorOf(s.selectors);
    const c = selector ? candidateOfSelector(selector) : null;
    if (!c) {
      // 元素侧：这类步骤**本来该产出一个候选**，因 selectors 为空 / 不可识别而没产（§5.2 M11b）
      skippedSteps.push({ index: stepIndex, type, reason: SKIP_NO_SELECTORS, elementSide: true });
      return;
    }

    const fallback = c.role || c.locator || type || '未命名元素';
    const candidateKey = String(candidates.length);
    candidates.push({
      name: nameHint(title || fallback),
      locator: c.locator,
      kind: c.kind,
      ...(c.role ? { role: c.role } : {}),
      confidence: c.confidence,
      reason: `DevTools Recorder：${c.reason}`,
      source: 'recorder-json',
    });

    const draft: RecorderStepDraft = {
      candidateKey,
      sourceIndex: stepIndex,
      action: type === 'change' ? 'fill' : 'click',
    };
    if (type === 'doubleClick') draft.note = noteText('双击（doubleClick）');
    if (type === 'change') {
      /*
       * ⚠️ **只存长度，不存值**：`rawValue` 在这里算完立刻丢，绝不带出本函数。
       *
       * t30 / R17：长度必须按**真实值**算 —— 旧写法 `String(s.value)` 会把对象算成
       * `'[object Object]'.length = 15` 这种「字符串化后的假长度」。现在只认：
       * 字符串 → 原长度；数字 / 布尔 → 其字面量长度；对象 / 数组 / 函数 → 量不出来，按 0 记并标注。
       */
      fillOrdinal += 1;
      const measured = measureValueLength(s.value);
      draft.valueMeta = { redacted: true, length: measured.length };
      // t30 / S-12：变量名只由「受控来源」派生（候选 kind + 序号），**不再吃 title**
      draft.valueRef = valueRefOf(c.kind, fillOrdinal);
      // change 一律按 fill 入库：Recorder 的 change 步骤**没有控件类型、没有选项序号**，
      // 为了凑 `select` 去编一个 selectedIndex 比缺一个动作更坏（契约 §5.4 的整段理由）。
      draft.note = noteText(measured.unmeasurable
        ? '来源：DevTools Recorder change 步骤（值不是字符串，长度按 0 记）'
        : '来源：DevTools Recorder change 步骤');
    }
    steps.push(draft);
  });

  return { candidates, steps, skippedSteps };
}

/** `note` 归一（≤200，`[C-119]` 第 6 款） */
function noteText(raw: string): string {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > 200 ? `${s.slice(0, 199)}…` : s;
}

