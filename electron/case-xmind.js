'use strict';

/**
 * XMind 用例解析（纯函数，无 fs / Electron 依赖，可在渲染层单测）。
 *
 * 支持两种 XMind 文件结构：
 *   1) XMind 2020+：zip 内的 content.json（sheet → rootTopic → children.attached）；
 *   2) XMind 8：zip 内的 content.xml（topic/title/children/topics）。
 *
 * 用例识别口径：一个主题只要挂出「前置条件 / 操作步骤 / 预期结果」三类章节子节点，
 * 并且至少有一段内容，就算一条可执行用例。标题方括号标签（[高风险] [功能] 名称）
 * 与主题 labels 合并为 tags；子节点里的 `1.` 等序号用 case-md 的 cleanItem 清洗。
 * 状态只记录在应用内的 cases-exec.json（不修改二进制 XMind 源文件）。
 */

const JSZip = require('jszip');
const {
  SECTION_KEYS,
  parseCaseMarkdown,
  cleanTitleText,
  parseTagLine,
  matchSectionHeader,
  cleanItem,
  splitInlineItems,
  normalizeTitle,
  fnv1a32,
} = require('./case-md');

const CASE_XMIND_MAX_BYTES = 20 * 1024 * 1024;
const MAX_XMIND_ENTRY_CHARS = 16 * 1024 * 1024;

/** 子主题标题剥掉列表前缀与末尾状态标记后，返回所属章节与内联内容 */
function sectionOfTitle(raw) {
  const title = cleanTitleText(raw);
  if (!title) return null;
  const matched = matchSectionHeader(title);
  if (matched) return matched;
  const m = /^(前置条件|前置|前提条件|操作步骤|操作|测试步骤|步骤|执行步骤|预期结果|预期|期望结果)\s*[：:]\s*(.*)$/.exec(title);
  if (!m) return null;
  return { key: SECTION_KEYS[m[1]], rest: m[2].trim() };
}

/** JSON topic / XML 节点统一取子主题列表（兼容 children 对象与数组） */
function childrenOf(topic) {
  if (!topic || typeof topic !== 'object') return [];
  const children = topic.children;
  if (Array.isArray(children)) return children.filter(c => c && typeof c === 'object');
  if (!children || typeof children !== 'object') return [];
  const out = [];
  for (const key of Object.keys(children)) {
    const list = children[key];
    if (Array.isArray(list)) {
      for (const t of list) if (t && typeof t === 'object') out.push(t);
    }
  }
  return out;
}

/** 把章节节点下的所有后代主题按顺序摊平成条目（支持多层子节点） */
function itemsOfSection(sectionTopic) {
  const out = [];
  const walk = (topic) => {
    for (const child of childrenOf(topic)) {
      if (sectionOfTitle(child.title)) continue;
      const item = cleanItem(child.title);
      if (item) out.push(...splitInlineItems(item));
      walk(child);
    }
  };
  walk(sectionTopic);
  return out;
}

function sectionsOfTopic(topic) {
  const sections = { precondition: [], steps: [], expected: [] };
  let matched = false;
  for (const child of childrenOf(topic)) {
    const sec = sectionOfTitle(child.title);
    if (!sec) continue;
    matched = true;
    const list = sections[sec.key];
    if (sec.rest) list.push(...splitInlineItems(sec.rest));
    list.push(...itemsOfSection(child));
  }
  if (!matched) {
    // 少数导出把三链写在备注纯文本里：按 Markdown 章节格式再解析一次
    const notes = topic && topic.notes && topic.notes.plain && topic.notes.plain.content;
    if (typeof notes === 'string' && notes.trim()) {
      const parsed = parseCaseMarkdown(`# ${cleanTitleText(topic.title || '')}\n${notes}`);
      if (parsed.length > 0) {
        const p = parsed[0];
        sections.precondition.push(...p.precondition);
        sections.steps.push(...p.steps);
        sections.expected.push(...p.expected);
        matched = true;
      }
    }
  }
  return { matched, sections };
}

function collectCases(roots) {
  const found = [];
  const walk = (topic) => {
    if (!topic || typeof topic !== 'object') return;
    const titleText = String(topic.title || '').trim();
    const { matched, sections } = sectionsOfTopic(topic);
    const hasContent = sections.precondition.length || sections.steps.length || sections.expected.length;
    if (titleText && matched && hasContent) {
      const tagged = parseTagLine(titleText);
      const title = tagged ? tagged.title : cleanTitleText(titleText);
      const labelTags = Array.isArray(topic.labels) ? topic.labels.map(String).filter(Boolean) : [];
      const tags = [...new Set([...(tagged ? tagged.tags : []), ...labelTags])];
      if (title) {
        found.push({
          title: normalizeTitle(title),
          tags,
          precondition: sections.precondition,
          steps: sections.steps,
          expected: sections.expected,
        });
      }
    }
    for (const child of childrenOf(topic)) walk(child);
  };
  for (const root of roots) walk(root);

  const seen = new Map();
  return found.map((c) => {
    const key = normalizeTitle(c.title);
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    return {
      id: `xm-${fnv1a32(key)}-${n}`,
      title: c.title,
      tags: c.tags,
      precondition: c.precondition,
      steps: c.steps,
      expected: c.expected,
    };
  });
}

function rootsOfJson(data) {
  const sheets = Array.isArray(data) ? data
    : Array.isArray(data && data.sheets) ? data.sheets
      : (data && data.rootTopic) ? [data] : [];
  const roots = [];
  for (const sheet of sheets) {
    if (sheet && sheet.rootTopic && typeof sheet.rootTopic === 'object') roots.push(sheet.rootTopic);
  }
  return roots;
}

/** XMind 2020+ content.json → 用例数组 */
function parseCaseXmindJson(data) {
  try {
    return collectCases(rootsOfJson(data));
  } catch {
    return [];
  }
}

function decodeXml(text) {
  return String(text || '').replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, ent) => {
    if (ent === 'amp') return '&';
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent[1] === 'x' || ent[1] === 'X') {
      const code = parseInt(ent.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    const code = parseInt(ent.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : m;
  });
}

/** XMind 8 content.xml → 轻量 topic 树（只关心 topic / title 的嵌套） */
function parseCaseXmindXml(xml) {
  try {
    const roots = [];
    const stack = [];
    let inTitle = false;
    let titleBuf = '';
    const re = /<([^>]+)>|([^<]+)/g;
    let m;
    while ((m = re.exec(String(xml || ''))) !== null) {
      if (m[2] !== undefined) {
        if (inTitle) titleBuf += decodeXml(m[2]);
        continue;
      }
      const raw = m[1].trim();
      if (!raw || raw[0] === '?' || raw[0] === '!') continue;
      if (raw[0] === '/') {
        const closing = raw.slice(1).trim().toLowerCase();
        if (closing === 'title') {
          if (stack.length) stack[stack.length - 1].title = decodeXml(titleBuf).trim();
          inTitle = false;
          titleBuf = '';
        } else if (closing === 'topic') {
          stack.pop();
        }
        continue;
      }
      const selfClosing = raw.endsWith('/');
      const tagName = raw.split(/[\s/]/)[0].toLowerCase();
      if (tagName === 'topic') {
        const node = { title: '', children: [] };
        if (stack.length) stack[stack.length - 1].children.push(node);
        else roots.push(node);
        if (!selfClosing) stack.push(node);
      } else if (tagName === 'title' && !selfClosing) {
        inTitle = true;
        titleBuf = '';
      }
    }
    return collectCases(roots);
  } catch {
    return [];
  }
}

/** 从 .xmind zip 缓冲区解析用例；损坏/空文件返回 [] */
async function parseCaseXmindBuffer(buf) {
  try {
    if (!buf || !buf.length) return [];
    const zip = await JSZip.loadAsync(buf);
    const names = Object.keys(zip.files);
    const jsonName = names.find(n => !zip.files[n].dir && /(^|\/)content\.json$/i.test(n));
    if (jsonName) {
      const text = await zip.file(jsonName).async('string');
      if (text.length > MAX_XMIND_ENTRY_CHARS) return [];
      return parseCaseXmindJson(JSON.parse(text));
    }
    const xmlName = names.find(n => !zip.files[n].dir && /(^|\/)content\.xml$/i.test(n));
    if (xmlName) {
      const text = await zip.file(xmlName).async('string');
      if (text.length > MAX_XMIND_ENTRY_CHARS) return [];
      return parseCaseXmindXml(text);
    }
    return [];
  } catch {
    return [];
  }
}

module.exports = {
  CASE_XMIND_MAX_BYTES,
  MAX_XMIND_ENTRY_CHARS,
  parseCaseXmindJson,
  parseCaseXmindXml,
  parseCaseXmindBuffer,
};
