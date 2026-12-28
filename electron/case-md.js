'use strict';

/**
 * 用例库 Markdown 用例解析（纯函数，无 fs / Electron 依赖，可在渲染层单测）。
 *
 * 兼容两种来源：
 *   1) XMind 可导入的 Markdown（预设 xmind-generator 技能的产物）：
 *        #### [高风险] [功能] 纯净新账号首次登录
 *        - 前置：
 *          - 1.手机号未注册
 *        - 操作：
 *          - 1.使用新手机号完成注册
 *        - 预期：
 *          - 1.UI：首页弹窗展示「新人专享」券入口
 *        （链名也可以写在旧版单行里：`- 操作：1.xxx；2.xxx`）
 *   2) 用户手写的简化格式：
 *        [风险][类型]名称
 *        前置条件
 *        1. xxx
 *        操作步骤
 *        1. xxx
 *        预期结果：
 *        1. xxx
 *
 * 设计原则：
 *   - 用例标题由「方括号标签 + 名称」或 Markdown 标题给出；只有下面真正挂出
 *     前置/操作/预期内容的标题才算用例（# 模块名、## 分区、### 分组都不计数）；
 *   - 只做识别与切分，不改写源文件；
 *   - 文本里的测试载荷（<img ...>、alert(1) 等）原样保留，只去掉列表序号/强调符号；
 *   - 稳定 id = 标题归一化后的哈希 + 同名出现序号：改步骤/前置/预期不换 id，改标题算新用例。
 */

const CASE_MD_MAX_BYTES = 2 * 1024 * 1024;

/** 写回 Markdown 源文件的执行状态标记（标题行末尾的彩色圆点 emoji） */
const STATUS_MARKS = { passed: '🟢', failed: '🔴', blocked: '🟡' };
const STATUS_MARK_RE = /\s*(?:🟢|🔴|🟡)\s*$/u;

/** 章节别名 → 统一字段名 */
const SECTION_KEYS = {
  前置条件: 'precondition',
  前置: 'precondition',
  前提条件: 'precondition',
  操作步骤: 'steps',
  操作: 'steps',
  步骤: 'steps',
  测试步骤: 'steps',
  执行步骤: 'steps',
  预期结果: 'expected',
  预期: 'expected',
  期望结果: 'expected',
};

/** 链名行：`- 前置：` / `- 操作：1.xxx` / `* 预期结果:`；冒号后内容可为空 */
const CHAIN_LINE_RE = /^\s*[-*+•]\s*(?:\*\*|__)?\s*(前置条件|前置|前提条件|操作步骤|操作|测试步骤|步骤|执行步骤|预期结果|预期|期望结果)\s*(?:\*\*|__)?\s*[：:]\s*(.*)$/;

/** 有序列表前缀：`1.` `1、` `1)` `（1）` `(1)` */
const ORDER_PREFIX_RE = /^(?:\d+\s*[.、)）]|[（(]\s*\d+\s*[)）])\s*/;

/** 无序列表符号前缀 */
const BULLET_PREFIX_RE = /^[-*+•]\s*/;

/** 32 位 FNV-1a，纯 JS，保证渲染层与主进程结果一致 */
function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** 标题归一化：折叠空白，用于身份计算 */
function normalizeTitle(title) {
  return String(title || '').replace(/\s+/g, ' ').trim();
}

/** 给解析结果按标题出现次数分配稳定 id；导出给单测用 */
function makeCaseId(title, occurrence) {
  return `md-${fnv1a32(normalizeTitle(title))}-${occurrence}`;
}

/** 去掉行首尾包裹的强调符号（** / __ / ~~ / `） */
function stripOuterMarks(s) {
  let out = String(s || '').trim();
  let changed = true;
  while (changed) {
    changed = false;
    const m = /^(\*\*|__|~~|`)([\s\S]*)\1$/.exec(out);
    if (m) { out = m[2].trim(); changed = true; }
  }
  return out;
}

/** 去掉标题行末尾的执行状态标记（一个或多个）；解析与写回共用，保证状态变化不改变用例身份 */
function stripStatusMark(s) {
  let out = String(s == null ? '' : s);
  while (STATUS_MARK_RE.test(out)) out = out.replace(STATUS_MARK_RE, '');
  return out.trimEnd();
}

/** 标题文本清理：先去掉末尾状态标记，再去掉强调包裹，再去一次状态标记 */
function cleanTitleText(s) {
  let out = String(s == null ? '' : s).trim();
  out = stripStatusMark(out);
  out = stripOuterMarks(out);
  out = stripStatusMark(out);
  return out;
}

/** 解析标题行（已去掉行首的 Markdown 标题标记之后调用） */
function parseTagLine(text) {
  const src = cleanTitleText(text);
  if (!src) return null;
  // 一个或多个 [..] 标签，标签之间可有空格（`[高风险] [功能] 名称`）或紧贴（`[风险][类型]名称`）
  const m = /^((?:\[[^\[\]]+\]\s*)+)(.*)$/.exec(src);
  if (!m) return null;
  const tags = [];
  const re = /\[([^\[\]]+)\]/g;
  let t;
  while ((t = re.exec(m[1])) !== null) {
    const v = t[1].trim();
    if (v) tags.push(v);
  }
  const title = cleanTitleText(m[2]);
  if (!title) return null;
  return { title, tags };
}

/** 该行是否为标题行（`#`~`######`）；返回标题正文或 null */
function headingTextOf(rawLine) {
  const m = /^\s*(#{1,6})\s+(.*)$/.exec(rawLine);
  if (!m) return null;
  // 去掉结尾的关闭式 #（`## 标题 ##`）
  return m[2].replace(/\s+#+\s*$/, '').trim();
}

/** 识别章节标题行：返回 { key, rest } 或 null */
function matchSectionHeader(rawLine) {
  const chain = CHAIN_LINE_RE.exec(rawLine);
  if (chain) {
    return { key: SECTION_KEYS[chain[1]], rest: chain[2].trim() };
  }
  // 无列表符号的纯章节名：`前置条件` / `预期结果：` / `**操作步骤**`
  let t = String(rawLine || '').trim();
  if (!t || /^[-*+•]\s/.test(t) || /^#/.test(t)) return null;
  t = stripOuterMarks(t);
  t = stripOuterMarks(t.replace(/[：:]\s*$/, '').trim());
  if (Object.prototype.hasOwnProperty.call(SECTION_KEYS, t)) {
    return { key: SECTION_KEYS[t], rest: '' };
  }
  return null;
}

/** 清洗一条内容：去列表符号、序号、首尾强调符号；不动正文里的符号与载荷 */
function cleanItem(rawLine) {
  let s = String(rawLine || '').trim();
  if (!s) return '';
  s = stripOuterMarks(s);
  // 可能先有强调包裹再有列表符号，或反过来：最多剥两层
  for (let i = 0; i < 3; i += 1) {
    const before = s;
    s = s.replace(BULLET_PREFIX_RE, '').trim();
    s = stripOuterMarks(s);
    s = s.replace(ORDER_PREFIX_RE, '').trim();
    s = stripOuterMarks(s);
    if (s === before) break;
  }
  return s;
}

/**
 * 同一行写了多个点（旧版单行执行链）：`1.UI：…；2.API：…；判失败=…`
 * 只在 `；`/`;` 后面紧跟「数字序号」或「判失败=」时切分，避免误切正文里的分号。
 */
function splitInlineItems(text) {
  const src = String(text || '').trim();
  if (!src) return [];
  return src
    .split(/[；;]\s*(?=(?:\d+\s*[.、)）]|[（(]\s*\d+\s*[)）]|判失败\s*=))/)
    .map(cleanItem)
    .filter(Boolean);
}

/**
 * 解析一份 Markdown 文本 → 用例数组。
 * @param {string} text
 * @returns {{ id: string, title: string, tags: string[], precondition: string[], steps: string[], expected: string[] }[]}
 */
function parseCaseMarkdown(text) {
  const raw = String(text == null ? '' : text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!raw.trim()) return [];
  const lines = raw.split('\n');

  /** @type {{ title: string, tags: string[], sections: { precondition: string[], steps: string[], expected: string[] }, line: number } | null} */
  let cur = null;
  let section = null;
  const finished = [];

  const pushItems = (rawText) => {
    if (!cur || !section) return;
    for (const it of splitInlineItems(rawText)) cur.sections[section].push(it);
  };

  const finish = () => {
    if (cur) {
      const s = cur.sections;
      if (s.precondition.length || s.steps.length || s.expected.length) finished.push(cur);
    }
    cur = null;
    section = null;
  };

  for (let li = 0; li < lines.length; li += 1) {
    const rawLine = lines[li];
    const lineNo = li + 1;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // 1) Markdown 标题行 → 一定是新候选用例标题（是否为真用例看后面有没有挂出章节内容）
    const heading = headingTextOf(rawLine);
    if (heading !== null) {
      finish();
      if (!heading) continue;
      // 标题本身也可能是章节名（极少数写法），是章节名就不算用例
      if (Object.prototype.hasOwnProperty.call(SECTION_KEYS, heading.replace(/[：:]\s*$/, '').trim())) continue;
      const tagged = parseTagLine(heading);
      const title = tagged ? tagged.title : cleanTitleText(heading);
      if (!title) continue;
      cur = {
        title: normalizeTitle(title),
        tags: tagged ? tagged.tags : [],
        sections: { precondition: [], steps: [], expected: [] },
        line: lineNo,
      };
      section = null;
      continue;
    }

    // 2) 章节链名行（`- 前置：` / `- 操作：…` / `- 预期：`）或纯章节名
    const sec = matchSectionHeader(rawLine);
    if (sec) {
      if (cur) {
        section = sec.key;
        if (sec.rest) pushItems(sec.rest);
      }
      continue;
    }

    // 3) 非标题的方括号标签行 → 新用例（用户手写格式 `[风险][类型]名称`）
    if (/^(\*\*|__|~~)?\s*\[/.test(trimmed)) {
      const tagged = parseTagLine(trimmed);
      // 正在某个章节里时，单个 `[xx]` 开头的内容行更像正文（如 `[页面] 点击提交`），
      // 只有像标题的「两个及以上标签」才切新用例；章节外则宽松识别。
      if (tagged && (!cur || !section || tagged.tags.length >= 2)) {
        finish();
        cur = {
          title: tagged.title,
          tags: tagged.tags,
          sections: { precondition: [], steps: [], expected: [] },
          line: lineNo,
        };
        section = null;
        continue;
      }
    }

    // 4) 分隔线不进入内容
    if (/^([-*_])\1{2,}$/.test(trimmed.replace(/\s+/g, ''))) continue;

    // 5) 章节内容行
    if (cur && section) {
      const item = cleanItem(rawLine);
      if (item) cur.sections[section].push(item);
    }
    // 标题与首个章节之间的说明文字、没有归属章节的文字一律忽略
  }
  finish();

  // 分配稳定 id：同名标题按文档顺序编号
  const seen = new Map();
  const out = [];
  for (const c of finished) {
    const key = normalizeTitle(c.title);
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    out.push({
      id: makeCaseId(c.title, n),
      title: c.title,
      tags: c.tags,
      precondition: c.sections.precondition,
      steps: c.sections.steps,
      expected: c.sections.expected,
      line: c.line,
    });
  }
  return out;
}

/**
 * 把执行状态写进 Markdown 源文本：在每条用例标题行末尾追加 🟢 / 🔴 / 🟡，未执行则移除。
 * 只改标题行行内文本，不改行数、不改换行符（\r\n 原样保留）。
 * @param {string} text 原始解码文本
 * @param {{ line?: number, status?: string }[]} items 每条用例的行号（1 基）与状态
 */
function applyStatusMarks(text, items) {
  const raw = String(text == null ? '' : text);
  const lines = raw.split('\n');
  const list = Array.isArray(items) ? items : [];
  // 去重（同一行以最后一项为准），按行号升序处理
  const byLine = new Map();
  for (const it of list) {
    const line = Number(it && it.line);
    if (!Number.isInteger(line) || line < 1 || line > lines.length) continue;
    byLine.set(line, it.status);
  }
  for (const [line, status] of [...byLine.entries()].sort((a, b) => a[0] - b[0])) {
    const idx = line - 1;
    const eol = lines[idx].endsWith('\r') ? '\r' : '';
    let body = eol ? lines[idx].slice(0, -1) : lines[idx];
    body = stripStatusMark(body).replace(/[ \t]+$/, '');
    const mark = STATUS_MARKS[status];
    lines[idx] = (mark ? `${body} ${mark}` : body) + eol;
  }
  return lines.join('\n');
}

module.exports = {
  CASE_MD_MAX_BYTES,
  STATUS_MARKS,
  SECTION_KEYS,
  parseCaseMarkdown,
  applyStatusMarks,
  stripStatusMark,
  cleanTitleText,
  parseTagLine,
  matchSectionHeader,
  cleanItem,
  splitInlineItems,
  normalizeTitle,
  makeCaseId,
  fnv1a32,
};
