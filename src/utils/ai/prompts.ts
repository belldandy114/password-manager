/**
 * ai/prompts.ts —— AI 提示词拼装与回复解析（纯函数、零依赖，移植自上游 shared/aiPrompts.js）。
 *
 * 分工（安全边界的关键）：
 *   · 本文件**一个字节都不脱敏**——调用方必须先把内容过 src/utils/shareForModel.ts
 *     （forPaste 强制脱敏 / forRecord 带集合上下文），再把「已脱敏」的片段传进来。
 *     这么分是为了让单测能钉死一件事：**提示词原文里搜不到任何原始密钥 / 密码 / 手机号**；
 *     如果这里顺手也抹一下，那条断言就变成「两个模块都正常才绿」，排查方向全错。
 *   · 本文件不 import React / electron / Node，渲染层可直接使用。
 *
 * 两个场景：
 *   · 失败原因解释：buildExplainMessages / parseExplainReply（三段文本，不下结论）
 *   · 断言建议：buildAssertionMessages / parseAssertionReply（JSON 数组 → 候选断言）
 */

/** 三段段名（模板与解析器共用的唯一事实源） */
export const SECTION_TITLES = {
  causes: '可能原因',
  next: '下一步查什么',
  unsure: '我不确定的地方',
} as const;

/** 解析失败时的原文兜底标记 */
export const RAW_FALLBACK_MARK = '（没能解析成三段，下面是原文）';

/** 单条要点长度/条数上限，记录正文长度上限 */
const ITEM_MAX_CHARS = 500;
const ITEM_MAX_COUNT = 20;
const DATA_MAX_CHARS = 8000;
const HEADERS_MAX_CHARS = 2000;
const REASON_MAX_CHARS = 200;

/** 允许的断言种类（与本项目 AssertOp 对齐：body-contains → body） */
export const ASSERTION_KINDS = ['status', 'json', 'body-contains', 'header', 'time'] as const;
export type AssertionKind = (typeof ASSERTION_KINDS)[number];
export type AssertionConfidence = 'high' | 'mid' | 'low';
export interface AssertionCandidate {
  kind: AssertionKind;
  path: string;
  expect: string;
  reason: string;
  confidence: AssertionConfidence;
}

/** kind 归一：大小写 / 空格 / 下划线 / 连字符都容忍；body → body-contains */
export function normKind(value: unknown): string {
  const v = String(value === undefined || value === null ? '' : value)
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-');
  if (v === 'body' || v === 'contains' || v === 'bodycontains') return 'body-contains';
  return v;
}

/** confidence 归一 */
export function normConfidence(value: unknown): AssertionConfidence {
  const v = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  return v === 'high' || v === 'mid' || v === 'low' ? v : 'low';
}

/** 任意值 → 可读文本（对象/数组走 JSON，其余走 String） */
export function textOf(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value, null, 2);
    } catch (e) {
      return '';
    }
  }
  return String(value);
}

/** 截断 + 标注，别让模型以为记录本来就这么短 */
export function clip(text: unknown, max: number): string {
  const s = String(text === undefined || text === null ? '' : text);
  if (s.length <= max) return s;
  return s.slice(0, max) + '\n…（后面还有 ' + (s.length - max) + ' 个字符，已截断）';
}

function shortText(value: unknown, max: number): string {
  const s = String(value === undefined || value === null ? '' : value).trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/* ============================================================
 * 1. 场景一：失败原因解释
 * ============================================================ */

const EXPLAIN_SYSTEM_PROMPT = [
  '你是一名测试工程师的助手，只看得到下面这一条「已经脱敏」的接口执行记录。',
  '你的任务是帮人判断「这次为什么失败」，而不是替人下结论。',
  '',
  '输出格式（必须严格照做，不要任何开场白、寒暄、总结、结尾祝福）：',
  '正好三段，段的顺序和标题一字不差：',
  '## ' + SECTION_TITLES.causes,
  '## ' + SECTION_TITLES.next,
  '## ' + SECTION_TITLES.unsure,
  '每一段的内容都必须是一行一条的列表，每行以 "- " 开头（短横线 + 一个半角空格）。',
  '每段 1~5 条；某一段确实没有内容时，写一行 "- 没有"（不许整段省略，三段标题都必须出现）。',
  '',
  '硬性禁令（违反任何一条，这次回答就作废）：',
  '1. 不许下结论式判定。不许写「就是后端没返回」「肯定是环境问题」这类断言。',
  '   只许写「可能是……」并紧跟一句「怎么验证它」。把判定权留给看这段话的人。',
  '2. 不许复述代码、不许抄袭记录原文。引用只到字段名和取值级别，不要贴整段 JSON、堆栈、日志。',
  '3. 不许编造记录里没有的信息。没给你的字段、没出现的报文，都不许当事实写出来。',
  '   涉及「记录里没写」的内容，放进第三段并明说「记录里没有」。',
  '4. 拿不准、缺信息、有多个互斥解释的，一律写进第三段（' + SECTION_TITLES.unsure + '），不要塞进第一段充数。',
  '5. 记录里的值都经过脱敏，`***` 是「原来有个值但被抹掉了」，`host-1` 这类是化名后的主机。',
  '   不要猜 `***` 原文是什么，也不要因为看到 `***` 就说「数据缺失、无法分析」——照常分析结构。',
  '',
  '语言：中文。语气：同事之间说话，短句，别写论文。',
].join('\n');

/** 解释请求形状；每个字段都必须是调用方已经脱敏过的 */
export interface ExplainInput {
  collection?: string;
  title?: string;
  method?: string;
  url?: string;
  status?: string | number;
  error?: string;
  assertion?: { expected?: string; actual?: string };
  data?: unknown;
}

/**
 * 组装解释 messages（恰好两条：system + user）。data 必须是调用方已脱敏的。
 */
export function buildExplainMessages(input?: ExplainInput): Array<{ role: 'system' | 'user'; content: string }> {
  const src = input && typeof input === 'object' ? input : {};
  const assertion = src.assertion && typeof src.assertion === 'object' ? src.assertion : {};
  const lines: string[] = [];
  lines.push('下面是一条失败的接口执行记录（已脱敏），请按系统消息里的三段格式解释。');
  lines.push('');
  lines.push('所属集合：' + (textOf(src.collection) || '（未提供）'));
  lines.push('记录标题：' + (textOf(src.title) || '（未提供）'));
  lines.push('请求方法：' + (textOf(src.method) || '（未提供）'));
  lines.push('请求地址：' + (textOf(src.url) || '（未提供）'));
  lines.push('HTTP 状态码：' + (textOf(src.status) || '（未提供）'));
  lines.push('执行错误：' + (textOf(src.error) || '（记录里没有写错误）'));
  lines.push('');
  lines.push('断言（预期 vs 实际）：');
  lines.push('- 预期：' + (textOf(assertion.expected) || '（记录里没有写预期值）'));
  lines.push('- 实际：' + (textOf(assertion.actual) || '（记录里没有写实际值）'));
  lines.push('');
  lines.push('响应摘要（已脱敏）：');
  lines.push(clip(textOf(src.data) || '{}', DATA_MAX_CHARS));
  return [
    { role: 'system', content: EXPLAIN_SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') },
  ];
}

/** 解析结果三段 */
export interface ExplainSections {
  causes: string[];
  next: string[];
  unsure: string[];
}

const HEADING_MATCHERS: Array<{ key: keyof ExplainSections; re: RegExp }> = [
  { key: 'unsure', re: /不确定|拿不准|存疑|没把握/ },
  { key: 'next', re: /下一步|查什么|怎么查|排查|验证/ },
  { key: 'causes', re: /可能原因|原因|可能的问题|失败原因|猜测/ },
];
const BULLET_RE = /^\s*(?:[-*•·+]|\d{1,2}\s*[.)、）])\s+/;
const DASH_BULLET_RE = /^\s*[-*•·+]\s+/;

function cleanHeading(line: unknown): string {
  return String(line || '')
    .replace(/^\s*#{1,6}\s*/, '')
    .replace(/\*\*/g, '')
    .replace(/^\s*\d{1,2}\s*[.)、）]\s*/, '')
    .replace(/^[「【\[]\s*/, '')
    .replace(/\s*[」】\]]\s*$/, '')
    .replace(/[:：]\s*$/, '')
    .trim();
}
function headingKeyOf(line: string): keyof ExplainSections | '' {
  if (DASH_BULLET_RE.test(line)) return '';
  const text = cleanHeading(line);
  if (!text || text.length > 24) return '';
  for (const m of HEADING_MATCHERS) if (m.re.test(text)) return m.key;
  return '';
}
function contentOf(line: unknown): string {
  return String(line || '')
    .replace(BULLET_RE, '')
    .replace(/^\s*[-–—]\s*/, '')
    .trim();
}
function pushItem(bucket: ExplainSections, key: keyof ExplainSections, text: unknown): void {
  const t = String(text || '').trim();
  if (!t || bucket[key].length >= ITEM_MAX_COUNT) return;
  bucket[key].push(t.length > ITEM_MAX_CHARS ? t.slice(0, ITEM_MAX_CHARS) + '…' : t);
}
function rawExplainFallback(text: unknown): ExplainSections {
  const raw = String(text === undefined || text === null ? '' : text);
  const lines = raw.split(/\r?\n/).map((l) => cleanHeading(l) || l.trim()).filter(Boolean);
  return { causes: [], next: [], unsure: [RAW_FALLBACK_MARK].concat(lines) };
}

/**
 * 解析模型回复 → 三段。永不抛异常（含非字符串入参）。
 * 认不出三段时 unsure 首行是 RAW_FALLBACK_MARK，后面是原文行。
 */
export function parseExplainReply(text: unknown): ExplainSections {
  try {
    if (typeof text !== 'string' || !text.trim()) return rawExplainFallback(text);
    const bucket: ExplainSections = { causes: [], next: [], unsure: [] };
    let current: keyof ExplainSections | '' = '';
    let sawHeading = false;
    for (const line of text.split(/\r?\n/)) {
      if (!line || !line.trim()) continue;
      const key = headingKeyOf(line);
      if (key) {
        current = key;
        sawHeading = true;
        continue;
      }
      const body = contentOf(line);
      if (!body || !current) continue;
      pushItem(bucket, current, body);
    }
    const total = bucket.causes.length + bucket.next.length + bucket.unsure.length;
    if (!sawHeading || total === 0) return rawExplainFallback(text);
    return bucket;
  } catch (e) {
    return rawExplainFallback(text);
  }
}

/* ============================================================
 * 2. 场景二：断言建议
 * ============================================================ */

const ASSERTION_SYSTEM_PROMPT = [
  '你是一名接口测试工程师的助手，只看得到下面这一条「已经脱敏」的真实响应。',
  '你的任务是：从这条响应里挑出几处值得被测住的点，给出能直接变成断言的候选项。',
  '',
  '输出格式（必须严格照做，不要开场白、不要解释、不要结语、不要注释）：',
  '只输出一个 JSON 数组，数组每一项是一个对象，字段就是这五个：',
  '{"kind": "…", "path": "…", "expect": "…", "reason": "…", "confidence": "…"}',
  '',
  'kind 的允许值只有这五个，写别的这次回答就作废：',
  '- status          断言 HTTP 状态码。path 留空；expect 是三位状态码数字，如 200。',
  '- json            断言响应体里的某个字段。path 必须是 $ 开头的 JSONPath，如 $.data.orderNo；expect 是该字段应有的值。',
  '- body-contains   断言响应体原文里包含某段文本。path 留空；expect 是要包含的那段文本。',
  '- header          断言某个响应头。path 填响应头名字，如 Content-Type；expect 是它的值。',
  '- time            断言响应耗时上限。path 留空；expect 是毫秒上限数字（不是实际耗时），如 2000。',
  'path 只对 json 和 header 有意义，其余三种一律留空字符串。',
  '',
  'confidence 只能是 high / mid / low 三个词之一：',
  '- high  这条值在响应里出现过，看起来是接口契约的一部分（业务码、主键、状态枚举）',
  '- mid   大概率该固定，但值可能随环境或时间变（条数、分页大小）',
  '- low   只值得「看一眼」的（长文本、随机 id、IP、游标）',
  '',
  '硬性禁令（违反任何一条，这次回答就作废）：',
  '1. 最多 8 条，宁少不滥。落不了地的一条都不要给。',
  '2. 不许编字段。path 只能指向响应里真实出现过的字段，没出现的不要给。',
  '3. 不许给「每次都变」的值提断言（随机 id、uuid、时间戳、traceId、实际耗时），time 这一种除外。',
  '4. reason 用一句中文说清「为什么值得断言」，不许复述 path 和 expect 的值。',
  '5. 响应里的值都经过脱敏：`***` 是「原来有值但被抹掉了」，`host-1` 这类是化名后的主机。',
  '   不要对 `***` 提断言，也不要猜它的原文。',
  '6. 确实没什么值得断言的就给空数组 []，不许凑数。',
  '',
  '语言：中文。',
].join('\n');

export interface AssertionInput {
  collection?: string;
  title?: string;
  method?: string;
  url?: string;
  status?: string | number;
  headers?: unknown;
  responseBody?: unknown;
  data?: unknown;
  ms?: string | number;
  source?: string;
}

/** 组装断言建议 messages（恰好两条）；每个字段都必须是调用方已脱敏的。 */
export function buildAssertionMessages(input?: AssertionInput): Array<{ role: 'system' | 'user'; content: string }> {
  const src = input && typeof input === 'object' ? input : {};
  const fromSchema = textOf(src.source) === 'schema';
  const bodyText = textOf(src.responseBody) || textOf(src.data) || '{}';
  const lines: string[] = [];
  lines.push('下面是一条真实接口响应（已脱敏）。请按系统消息里的格式，给出值得断言的候选项 JSON 数组。');
  lines.push('');
  lines.push('所属集合：' + (textOf(src.collection) || '（未提供）'));
  lines.push('记录标题：' + (textOf(src.title) || '（未提供）'));
  lines.push('请求方法：' + (textOf(src.method) || '（未提供）'));
  lines.push('请求地址：' + (textOf(src.url) || '（未提供）'));
  lines.push('HTTP 状态码：' + (textOf(src.status) || '（记录里没有写状态码）'));
  lines.push('响应耗时：' + (textOf(src.ms) ? textOf(src.ms) + 'ms（上一次实测值，只作参考，不是断言值）' : '（记录里没有写）'));
  lines.push('');
  lines.push('响应头（已脱敏）：');
  lines.push(clip(textOf(src.headers) || '（记录里没有响应头）', HEADERS_MAX_CHARS));
  lines.push('');
  lines.push(fromSchema
    ? '响应 Schema（只有结构，没有真实样例：字段路径以它为准，示例值不能当实测值）'
    : '响应体（已脱敏）：');
  lines.push(clip(bodyText, DATA_MAX_CHARS));
  return [
    { role: 'system', content: ASSERTION_SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') },
  ];
}

/** 从回复里抠出 JSON 文本（代码围栏 / 前后解释 / 裸数组 / 裸对象都认） */
export function extractJsonText(text: unknown): string {
  const s = String(text === undefined || text === null ? '' : text);
  const fence = /```[ \t]*(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)```/.exec(s);
  if (fence && fence[1] && fence[1].trim()) return fence[1].trim();
  const arrStart = s.indexOf('[');
  const arrEnd = s.lastIndexOf(']');
  if (arrStart >= 0 && arrEnd > arrStart) return s.slice(arrStart, arrEnd + 1);
  const objStart = s.indexOf('{');
  const objEnd = s.lastIndexOf('}');
  if (objStart >= 0 && objEnd > objStart) return s.slice(objStart, objEnd + 1);
  return '';
}

function pickCandidateList(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    for (const key of ['candidates', 'assertions', 'suggestions', 'items']) {
      if (Array.isArray(obj[key])) return obj[key] as unknown[];
    }
  }
  return null;
}

function cleanCandidate(raw: unknown, index: number, warnings: string[]): AssertionCandidate | null {
  const tag = '第 ' + index + ' 条';
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(tag + '不是一个对象（期望 {"kind","path","expect","reason","confidence"}），已丢掉');
    return null;
  }
  const r = raw as Record<string, unknown>;
  const kind = normKind(r.kind) as AssertionKind;
  if ((ASSERTION_KINDS as readonly string[]).indexOf(kind) < 0) {
    warnings.push(tag + '的 kind 不在允许的五个里（status/json/body-contains/header/time），已丢掉');
    return null;
  }
  const rawExpect = r.expect === undefined || r.expect === null ? '' : r.expect;
  const expect = typeof rawExpect === 'string' ? rawExpect.trim() : rawExpect;
  if (expect === '' || (typeof expect === 'object' && !Array.isArray(expect))) {
    warnings.push(tag + '（' + kind + '）没有给 expect（期望值），已丢掉');
    return null;
  }
  const reason = shortText(r.reason, REASON_MAX_CHARS);
  const confidence = normConfidence(r.confidence === undefined ? r.conf : r.confidence);
  if (kind === 'json') {
    const path = String(r.path === undefined || r.path === null ? '' : r.path).trim();
    if (!path) {
      warnings.push(tag + '（json）没给字段路径 path，已丢掉');
      return null;
    }
    if (path.charAt(0) !== '$') {
      warnings.push(tag + '（json）的 path 没以 $ 开头（JSONPath 不认），已丢掉');
      return null;
    }
    return { kind, path, expect: String(expect), reason, confidence };
  }
  if (kind === 'header') {
    const name = String(r.path === undefined || r.path === null ? '' : r.path).trim();
    if (!name) {
      warnings.push(tag + '（header）没给响应头名字（约定放在 path 里），已丢掉');
      return null;
    }
    return { kind, path: name, expect: String(expect), reason, confidence };
  }
  if (kind === 'status') {
    const text = String(expect).trim();
    if (!/^\d{3}$/.test(text)) {
      warnings.push(tag + '（status）的 expect 不是三位状态码数字，已丢掉');
      return null;
    }
    return { kind, path: '', expect: text, reason, confidence };
  }
  if (kind === 'time') {
    const num = Number(expect);
    if (!isFinite(num) || num <= 0) {
      warnings.push(tag + '（time）的 expect 不是正的毫秒数，已丢掉');
      return null;
    }
    return { kind, path: '', expect: String(Math.round(num)), reason, confidence };
  }
  return { kind, path: '', expect: String(expect), reason, confidence };
}

export interface AssertionParseResult {
  candidates: AssertionCandidate[];
  warnings: string[];
  /** 是否抠出了 JSON（区分「没按格式回」与「回了但一条不可用」） */
  jsonOk: boolean;
}

/**
 * 解析模型回复 → 候选断言。JSON 数组与文本形态都认；永不抛异常。
 */
export function parseAssertionReply(text: unknown): AssertionParseResult {
  const candidates: AssertionCandidate[] = [];
  const warnings: string[] = [];
  try {
    if (typeof text !== 'string' || !text.trim()) {
      warnings.push('模型没有返回任何内容（回复是空的），这次没有候选断言');
      return { candidates, warnings, jsonOk: false };
    }
    const jsonText = extractJsonText(text);
    if (!jsonText) {
      warnings.push('回复里找不到 JSON 数组（模型写的是散文或列表），这次没有候选断言');
      return { candidates, warnings, jsonOk: false };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch (e) {
      warnings.push('回复里的 JSON 解析不出来，这次没有候选断言');
      return { candidates, warnings, jsonOk: false };
    }
    const list = pickCandidateList(parsed);
    if (!list) {
      warnings.push('回复是 JSON，但里面没有数组（期望一个数组，每项是一条断言候选）');
      return { candidates, warnings, jsonOk: true };
    }
    if (!list.length) {
      warnings.push('模型给的是空数组：这条响应它没有想断言的点');
      return { candidates, warnings, jsonOk: true };
    }
    for (let i = 0; i < list.length; i += 1) {
      if (candidates.length >= 8) {
        warnings.push('超过 8 条的部分全丢掉（模型一次给了 ' + list.length + ' 条）');
        break;
      }
      const one = cleanCandidate(list[i], i + 1, warnings);
      if (one) candidates.push(one);
    }
    if (!candidates.length) warnings.push('模型回了 ' + list.length + ' 条，但一条都没通过检查');
    return { candidates, warnings, jsonOk: true };
  } catch (e) {
    warnings.push('解析回复时出了意外，这次没有候选断言');
    return { candidates, warnings, jsonOk: false };
  }
}

/**
 * 候选断言 → 本项目断言规则（AssertRule 的形状，不自动应用）。
 * kind: status→status、json→json、body-contains→body、header→header、time→time；
 * json 的 $ 前缀路径去掉（本项目 jsonPath 用 a.b[0] 写法）。
 */
export function candidateToRule(candidate: AssertionCandidate): {
  op: 'status' | 'time' | 'json' | 'body' | 'header';
  target?: string;
  value?: string;
} {
  const opMap: Record<AssertionKind, 'status' | 'time' | 'json' | 'body' | 'header'> = {
    status: 'status',
    json: 'json',
    'body-contains': 'body',
    header: 'header',
    time: 'time',
  };
  const target = candidate.kind === 'json'
    ? String(candidate.path || '').trim().replace(/^\$\.?/, '')
    : candidate.kind === 'header'
      ? String(candidate.path || '').trim()
      : '';
  const rule: { op: 'status' | 'time' | 'json' | 'body' | 'header'; target?: string; value?: string } = {
    op: opMap[candidate.kind],
    value: String(candidate.expect),
  };
  if (target) rule.target = target;
  return rule;
}
