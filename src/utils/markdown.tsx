import React from 'react';
import { matchAttImage } from './attachRefs';

/**
 * 极简 Markdown 渲染器（纯 React 节点，不产出 HTML 字符串）
 *
 * 为什么不用 marked + DOMPurify：这里只服务周报 / 测试笔记 / 用例正文这些固定场景，
 * 引完整 markdown 库不划算；而且「解析成 React 元素」从链路里去掉了 innerHTML 逃生口 ——
 * 所有文本都作为 React children 插入（React 自动转义），`<script>` 只会原样显示成字符；
 * 链接在解析阶段就过协议白名单（仅 http / https / mailto），`javascript:` 等永不生成 `<a>`。
 *
 * 支持的语法（保留项目原有子集 + 从上游 shared/markdown.js 移植的适配项）：
 *   # ## ###             标题（映射为 h3/h4，沿用 .md-h 样式）
 *   **加粗** `代码`      行内强调（另加定界符：*斜体*、~~删除线~~、\* 转义）
 *   [文字](url)          链接（仅 http/https/mailto；带 target=_blank + rel=noopener noreferrer）
 *   ```lang ... ```      围栏代码块（~~~ 亦可；原样文本，不解析内部 markdown）
 *   | a | b |            表格（GFM 分隔行，支持对齐；.md-table）
 *   --- / *** / ___      分隔线（.md-hr）
 *   1. 2. 3.             有序列表
 *   - * + •              无序列表
 *   （1） （2）          中文子编号（缩进一级）
 *   > 引用               引用块
 *   ![说明](pm-att:id)   图片附件（本身是加密的，渲染成占位图，src 由 MarkdownView 补）
 *   ---                  注意：整行都是 `**文字**` 时仍按原行为当小节标题（周报格式）
 *   空行                 分段
 *
 * 明确不支持（与上游一致，保持原样文本、不静默吞内容）：
 *   内嵌 HTML（一律当文字转义显示）、任务列表复选框、脚注、数学公式、行内图片。
 */

type Align = 'left' | 'center' | 'right' | null;

type Block =
  | { kind: 'h'; level: number; text: string }
  | { kind: 'li'; ordered: boolean; depth: number; text: string }
  | { kind: 'p'; text: string }
  | { kind: 'quote'; text: string }
  | { kind: 'img'; id: string; alt: string }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'table'; align: Align[]; header: string[]; rows: string[][] }
  | { kind: 'hr' };

/* ================================================================
   链接协议白名单（安全边界：只有显式匹配这三个 scheme 才放行）
   ================================================================ */

const SAFE_LINK_PROTOCOLS = ['http', 'https', 'mailto'];

/** 只有 http / https / mailto 能变成 <a>；相对路径、javascript:、data: 等一律原样文字 */
export function isSafeLinkUrl(url: string): boolean {
  const raw = String(url ?? '');
  const trimmed = raw.trim();
  if (!trimmed) return false;
  // 中间夹控制字符 / 换行（`java\nscript:`）连 scheme 都不成立，直接拒
  if (/[\u0000-\u001f]/.test(trimmed)) return false;
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (!m) return false;
  return SAFE_LINK_PROTOCOLS.indexOf(m[1].toLowerCase()) >= 0;
}

/* ================================================================
   行内语法
   ================================================================ */

const RE_LINK = /^\[([^\]\n]*)\]\(([^()\s]*)(?:[ \t]+"[^"\n]*")?\)/;

function trimSpan(raw: string): string {
  const s = String(raw);
  if (s.length > 1 && s.charAt(0) === ' ' && s.charAt(s.length - 1) === ' ' && s.trim()) {
    return s.slice(1, -1);
  }
  return s;
}

function isWordChar(ch: string): boolean {
  return !!ch && /[0-9A-Za-z\u4e00-\u9fa5]/.test(ch);
}

/**
 * 行内：**加粗** / *斜体* / ~~删除线~~ / `代码` / [链接](url) / 反斜杠转义。
 * 递归深度超过 6 层后退化成纯文本（畸形输入如几百个 `**` 不把栈打穿）。
 */
function inline(text: string, keyPrefix: string, depth = 0): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const src = String(text == null ? '' : text);
  let buf = '';
  let seq = 0;
  const nextKey = () => `${keyPrefix}-i${seq++}`;
  const flush = () => {
    if (buf) {
      out.push(buf);
      buf = '';
    }
  };
  const recurse = (inner: string): React.ReactNode[] => {
    if (depth >= 6) return [inner];
    return inline(inner, nextKey(), depth + 1);
  };

  let i = 0;
  while (i < src.length) {
    const c = src.charAt(i);
    const two = src.slice(i, i + 2);

    // 反斜杠转义：\* 之类按字面字符走
    if (c === '\\' && i + 1 < src.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(src.charAt(i + 1))) {
      buf += src.charAt(i + 1);
      i += 2;
      continue;
    }

    // 软换行（行内文本里出现换行时按 <br> 显示）
    if (c === '\n') {
      flush();
      out.push(<br key={nextKey()} />);
      i += 1;
      continue;
    }

    // 行内代码：找等长反引号串（>8 个不认，避免畸形输入把扫描拖成 O(n²)）
    if (c === '`') {
      let n = 1;
      while (n <= 8 && src.charAt(i + n) === '`') n += 1;
      if (n <= 8) {
        const fence = '`'.repeat(n);
        const close = src.indexOf(fence, i + n);
        if (close > 0) {
          flush();
          out.push(<code key={nextKey()}>{trimSpan(src.slice(i + n, close))}</code>);
          i = close + n;
          continue;
        }
      }
      buf += c;
      i += 1;
      continue;
    }

    // 图片：整段（含 `![`）原样当文字，绝不半渲染成链接（pm-att 图片在整行解析里处理）
    if (c === '!' && src.charAt(i + 1) === '[') {
      const img = RE_LINK.exec(src.slice(i + 1));
      if (img) {
        buf += '!' + img[0];
        i += 1 + img[0].length;
        continue;
      }
    }

    // 链接：[文字](url)
    if (c === '[') {
      const m = RE_LINK.exec(src.slice(i));
      if (m) {
        flush();
        if (isSafeLinkUrl(m[2])) {
          const href = m[2].trim();
          out.push(
            <a key={nextKey()} href={href} target="_blank" rel="noopener noreferrer">
              {recurse(m[1])}
            </a>,
          );
        } else {
          // 不安全协议 / 相对路径：原样文字，绝不生成 <a>
          buf += m[0];
        }
        i += m[0].length;
        continue;
      }
      buf += c;
      i += 1;
      continue;
    }

    // 粗体 ** / __
    if (two === '**' || two === '__') {
      const end = src.indexOf(two, i + 2);
      if (end > i + 2) {
        flush();
        out.push(<strong key={nextKey()}>{recurse(src.slice(i + 2, end))}</strong>);
        i = end + 2;
        continue;
      }
    }

    // 删除线 ~~
    if (two === '~~') {
      const end = src.indexOf('~~', i + 2);
      if (end > i + 2) {
        flush();
        out.push(<del key={nextKey()}>{recurse(src.slice(i + 2, end))}</del>);
        i = end + 2;
        continue;
      }
    }

    // 斜体：`_` 只在词首才当标记，否则 snake_case 会被吃成斜体
    if (c === '*' || (c === '_' && !isWordChar(src.charAt(i - 1)))) {
      const end = src.indexOf(c, i + 1);
      if (end > i + 1 && src.charAt(end - 1) !== ' ') {
        flush();
        out.push(<em key={nextKey()}>{recurse(src.slice(i + 1, end))}</em>);
        i = end + 1;
        continue;
      }
    }

    buf += c;
    i += 1;
  }
  flush();
  return out;
}

/* ================================================================
   块级语法
   ================================================================ */

const RE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[ \t]*$/;
const RE_HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const RE_DELIM_ROW = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

/** 围栏的收尾：同一字符、长度不短于开头，且整行没有别的内容 */
function isFenceClose(line: string, ch: string, len: number): boolean {
  const t = line.trim();
  if (t.length < len) return false;
  for (let i = 0; i < t.length; i += 1) {
    if (t.charAt(i) !== ch) return false;
  }
  return true;
}

/** 表格行切格：认 `\|` 转义，首尾的外框竖线不算一格 */
function splitRow(line: string): string[] {
  let s = String(line).trim();
  if (s.charAt(0) === '|') s = s.slice(1);
  if (s.length > 0 && s.charAt(s.length - 1) === '|' && s.charAt(s.length - 2) !== '\\') s = s.slice(0, -1);
  const cells: string[] = [];
  let buf = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charAt(i);
    if (c === '\\' && s.charAt(i + 1) === '|') {
      buf += '|';
      i += 1;
      continue;
    }
    if (c === '|') {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += c;
  }
  cells.push(buf.trim());
  return cells;
}

function alignOf(cell: string): Align {
  const c = String(cell).trim();
  const left = c.charAt(0) === ':';
  const right = c.charAt(c.length - 1) === ':';
  if (left && right) return 'center';
  if (right) return 'right';
  if (left) return 'left';
  return null;
}

function isTableStart(lines: string[], i: number): boolean {
  const line = lines[i];
  if (!line || line.indexOf('|') < 0) return false;
  const next = lines[i + 1];
  if (!next || next.indexOf('-') < 0) return false;
  if (!RE_DELIM_ROW.test(next)) return false;
  return splitRow(next).length === splitRow(line).length;
}

/** 语言标识只允许安全字符，防止拼进 class 时带空格塞额外类名 */
function safeLang(raw: string): string {
  const s = String(raw || '').trim();
  return /^[A-Za-z0-9_+#.-]{1,24}$/.test(s) ? s : '';
}

function parse(src: string): Block[] {
  const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i];
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 围栏代码块必须先判：内部内容原样保留，不解析成标题/列表/图片
    const fence = RE_FENCE.exec(line);
    if (fence) {
      const marker = fence[1];
      const ch = marker.charAt(0);
      const lang = safeLang(fence[2] || '');
      const body: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        if (isFenceClose(lines[j], ch, marker.length)) {
          j += 1;
          break;
        }
        body.push(lines[j].replace(/\r$/, ''));
        j += 1;
      }
      blocks.push({ kind: 'code', lang, code: body.join('\n') });
      i = j;
      continue;
    }

    const img = matchAttImage(line);
    if (img) {
      blocks.push({ kind: 'img', id: img.id, alt: img.alt });
      i += 1;
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      blocks.push({ kind: 'h', level: Math.min(h[1].length, 4), text: h[2] });
      i += 1;
      continue;
    }
    if (RE_HR.test(line)) {
      blocks.push({ kind: 'hr' });
      i += 1;
      continue;
    }
    if (/^>\s?/.test(line)) {
      blocks.push({ kind: 'quote', text: line.replace(/^>\s?/, '') });
      i += 1;
      continue;
    }
    if (isTableStart(lines, i)) {
      const head = splitRow(lines[i]);
      const align = splitRow(lines[i + 1]).map(alignOf);
      const rows: string[][] = [];
      let j = i + 2;
      while (j < lines.length && lines[j].trim() && lines[j].indexOf('|') >= 0) {
        const cells = splitRow(lines[j]);
        const row: string[] = [];
        // 列数一律按表头对齐：少的补空、多的截掉
        for (let k = 0; k < head.length; k += 1) row.push(cells[k] || '');
        rows.push(row);
        j += 1;
      }
      blocks.push({ kind: 'table', align, header: head, rows });
      i = j;
      continue;
    }
    const cn = line.match(/^[（(]\s*[0-9一二三四五六七八九十]+\s*[)）]\s*(.*)$/);
    if (cn) {
      blocks.push({ kind: 'li', ordered: false, depth: 1, text: cn[1] });
      i += 1;
      continue;
    }
    const indent = line.match(/^[ \t　]+/);
    const depth = indent ? 1 : 0;
    const ol = line.match(/^\s*\d+[.、)]\s+(.*)$/);
    if (ol) {
      blocks.push({ kind: 'li', ordered: true, depth, text: ol[1] });
      i += 1;
      continue;
    }
    const ul = line.match(/^\s*[-*+•]\s+(.*)$/);
    if (ul) {
      blocks.push({ kind: 'li', ordered: false, depth, text: ul[1] });
      i += 1;
      continue;
    }
    // 整行都是加粗 → 当作小节标题（周报固定格式，保持原行为）
    const onlyBold = line.match(/^\s*\*\*(.+)\*\*\s*$/);
    if (onlyBold) {
      blocks.push({ kind: 'h', level: 4, text: onlyBold[1] });
      i += 1;
      continue;
    }
    blocks.push({ kind: 'p', text: line.trim() });
    i += 1;
  }
  return blocks;
}

function alignStyle(align: Align | undefined): React.CSSProperties | undefined {
  return align === 'center' || align === 'right' || align === 'left' ? { textAlign: align } : undefined;
}

export function renderMarkdown(src: string): React.ReactNode {
  const blocks = parse(src);
  const nodes: React.ReactNode[] = [];
  let listBuf: Array<Extract<Block, { kind: 'li' }>> = [];
  let listKey = 0;

  const flushList = () => {
    if (listBuf.length === 0) return;
    const ordered = (listBuf[0] as { ordered?: boolean }).ordered !== false;
    const items = listBuf.map((b, i) => (
      <li key={i} className={b.kind === 'li' && b.depth > 0 ? 'md-li sub' : 'md-li'}>
        {inline(b.text, `l${listKey}-${i}`)}
      </li>
    ));
    nodes.push(
      ordered
        ? <ol className="md-list" key={`ol${listKey}`}>{items}</ol>
        : <ul className="md-list" key={`ul${listKey}`}>{items}</ul>,
    );
    listBuf = [];
    listKey++;
  };

  blocks.forEach((b, i) => {
    if (b.kind === 'li') { listBuf.push(b); return; }
    flushList();
    if (b.kind === 'h') {
      const Tag = (b.level <= 2 ? 'h3' : 'h4') as 'h3' | 'h4';
      nodes.push(<Tag className="md-h" key={`h${i}`}>{inline(b.text, `h${i}`)}</Tag>);
    } else if (b.kind === 'img') {
      // 不给 src：图片是加密附件，挂载后由 MarkdownView 解成 dataURL
      nodes.push(
        <img key={`img${i}`} className="md-img" data-att={b.id} alt={b.alt} />,
      );
    } else if (b.kind === 'quote') {
      nodes.push(<blockquote className="md-quote" key={`q${i}`}>{inline(b.text, `q${i}`)}</blockquote>);
    } else if (b.kind === 'code') {
      nodes.push(
        <pre className="md-code" key={`code${i}`} data-lang={b.lang || undefined}>
          <code className={b.lang ? `language-${b.lang}` : undefined}>{b.code}</code>
        </pre>,
      );
    } else if (b.kind === 'hr') {
      nodes.push(<hr className="md-hr" key={`hr${i}`} />);
    } else if (b.kind === 'table') {
      nodes.push(
        <table className="md-table" key={`tbl${i}`}>
          <thead>
            <tr>
              {b.header.map((cell, k) => (
                <th key={k} style={alignStyle(b.align[k])}>{inline(cell, `t${i}-h${k}`)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {b.rows.map((row, r) => (
              <tr key={r}>
                {row.map((cell, c) => (
                  <td key={c} style={alignStyle(b.align[c])}>{inline(cell, `t${i}-${r}-${c}`)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      );
    } else {
      nodes.push(<p className="md-p" key={`p${i}`}>{inline(b.text, `p${i}`)}</p>);
    }
  });
  flushList();

  return nodes;
}

/** 从周报文件名里取日期：2026-06-18.md → 2026-06-18 */
export function dateFromName(name: string): string {
  const m = String(name).match(/(\d{4})[-_.年]?(\d{1,2})[-_.月]?(\d{1,2})/);
  if (!m) return '';
  const mm = m[2].padStart(2, '0');
  const dd = m[3].padStart(2, '0');
  return `${m[1]}-${mm}-${dd}`;
}

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function weekdayOf(dateStr: string): string {
  if (!dateStr) return '';
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return '';
  return WEEK[d.getDay()];
}

/** 第几周（按 ISO 周一为一周之始，简单起见按当年第几个自然周） */
export function weekNoOf(dateStr: string): number {
  if (!dateStr) return 0;
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return 0;
  const start = new Date(d.getFullYear(), 0, 1);
  const diff = (d.getTime() - start.getTime()) / 86400000;
  return Math.floor(diff / 7) + 1;
}
