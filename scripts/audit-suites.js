#!/usr/bin/env node
'use strict';
/**
 * audit-suites.js —— 测试套件体检（只读，不改任何东西；退出码恒为 0）
 *
 * 为什么要这个工具：
 *   用例条数只增不减是常态，但「堆」有两种性质：
 *     · 有意义的增长 —— 新功能带来新契约；
 *     · 纯粹的重复 —— 同一份模块被多个套件各验一遍，或同一句话在一个套件里写了两三遍。
 *   第二种会稀释信号：真出问题时淹没在几千条 PASS 里。
 *
 * 它只报事实，三样：
 *   1. 规模：测试文件数 / 用例条数 / 最大的 5 个文件；
 *   2. 跨文件重复：同一标题出现在 ≥2 个测试文件（强重复信号，最多列 30 组）；
 *   3. 套件内近重复：同一文件内归一化标题撞车（**有误报**：去空白/括号/数字→# 后会撞，
 *      必须看原文再决定，不许照着名单乱删）。
 *
 * 扫描范围（vitest 风格的测试文件）：
 *   src/**\/*.test.ts(x)、src/**\/*.spec.ts(x)（以及 .js/.jsx/.mts/.cts 变体）、
 *   electron 下的 *.test.* / *.spec.*、scripts 下若有 *.test.* / *.spec.* 单测也识别。
 *   跳过 node_modules / dist / release / coverage / .git。
 *
 * 用法：
 *   node scripts/audit-suites.js
 *   node scripts/audit-suites.js --json
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCAN_DIRS = ['src', 'electron', 'scripts'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'release', 'coverage', '.git', '.vite', '.cache']);
const TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/;
const MAX_CROSS = 30;
const MAX_INTRA = 30;

function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

function collectTestFiles() {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(abs);
      } else if (ent.isFile() && TEST_FILE_RE.test(ent.name)) {
        out.push(toPosix(path.relative(ROOT, abs)));
      }
    }
  };
  for (const d of SCAN_DIRS) {
    const abs = path.join(ROOT, d);
    if (fs.existsSync(abs)) walk(abs);
  }
  return Array.from(new Set(out)).sort();
}

/** 读一个以引号开头的标题字面量（单引号 / 双引号 / 模板串），返回标题文本或 null */
function readQuotedTitle(src, start) {
  const q = src[start];
  if (q !== "'" && q !== '"' && q !== '`') return null;
  let out = '';
  for (let i = start + 1; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') {
      const nx = src[i + 1];
      if (nx === undefined) return null;
      out += nx === 'n' ? '\n' : nx === 't' ? '\t' : nx;
      i += 1;
      continue;
    }
    if (ch === q) return out;
    if ((q === "'" || q === '"') && (ch === '\n' || ch === '\r')) return null;
    out += ch;
  }
  return null;
}

/** 匹配位置是不是在注释行里（`// it('x')` / `* it('x')` / `/* it('x')`） */
function inComment(src, idx) {
  const lineStart = src.lastIndexOf('\n', idx - 1) + 1;
  const prefix = src.slice(lineStart, idx);
  if (/^\s*(?:\/\/|\*\/|\*|\/\*)/.test(prefix)) return true;
  // 行尾注释：同一行前面已有 `//`（且不在字符串内——这里只做粗判，宁可漏跳过也别误跳过正常用例）
  const slash = prefix.indexOf('//');
  if (slash >= 0 && (prefix.slice(0, slash).match(/['"`]/g) || []).length % 2 === 0) return true;
  return false;
}

/**
 * 从源码里抠出 `it(...)` / `test(...)` 的标题（支持 .only/.skip/... 与 .each(...) 链）。
 * @returns {Array<{title: string, index: number}>}
 */
function extractTitles(src) {
  const found = [];

  // 普通形态：it('x') / test('x') / it.only('x') / test.skip('x') / it.concurrent('x') ...
  const plainRe = /\b(?:it|test)(?:\s*\.\s*(?:only|skip|todo|concurrent|sequential|fails))?\s*\(\s*/g;
  let m;
  while ((m = plainRe.exec(src)) !== null) {
    if (inComment(src, m.index)) continue;
    const qPos = m.index + m[0].length;
    const title = readQuotedTitle(src, qPos);
    if (title !== null && title.trim() !== '') found.push({ title: title.trim(), index: m.index });
  }

  // each 形态：it.each([...])('x') / test.each`...`('x')（表格参数只做一层括号配对）
  const eachRe = /\b(?:it|test)\s*\.\s*each\s*(?:\((?:[^()]|\([^()]*\))*\)\s*|`(?:[^`\\]|\\.)*`\s*)\(\s*/g;
  while ((m = eachRe.exec(src)) !== null) {
    if (inComment(src, m.index)) continue;
    const qPos = m.index + m[0].length;
    const title = readQuotedTitle(src, qPos);
    if (title !== null && title.trim() !== '') found.push({ title: title.trim(), index: m.index });
  }

  found.sort((a, b) => a.index - b.index);
  return found;
}

/** 标题归一化：去空白、去括号补充说明、数字→#（用于套件内近重复；必然有误报） */
function normalizeTitle(name) {
  return String(name)
    .replace(/\s+/g, '')
    .replace(/[（(].*?[)）]/g, '')
    .replace(/[\d.]+/g, '#');
}

function buildReport() {
  const files = collectTestFiles();
  const perFile = [];
  const crossMap = new Map(); // raw title -> { files: Set<string>, count: number }
  const intra = [];

  for (const rel of files) {
    let src = '';
    try {
      src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    } catch {
      continue;
    }
    const titles = extractTitles(src).map((x) => x.title);
    perFile.push({ file: rel, count: titles.length, kb: Math.round(src.length / 1024) });

    for (const t of titles) {
      if (!crossMap.has(t)) crossMap.set(t, { files: new Set(), count: 0 });
      const g = crossMap.get(t);
      g.files.add(rel);
      g.count += 1;
    }

    // 套件内近重复
    const seen = new Map();
    for (const t of titles) {
      const key = normalizeTitle(t);
      if (!seen.has(key)) seen.set(key, []);
      seen.get(key).push(t);
    }
    for (const [key, list] of seen) {
      if (list.length > 1) intra.push({ file: rel, key, titles: list, count: list.length });
    }
  }

  const cross = [];
  for (const [title, g] of crossMap) {
    if (g.files.size >= 2) {
      cross.push({ title, files: Array.from(g.files).sort(), count: g.count, fileCount: g.files.size });
    }
  }
  cross.sort((a, b) => b.fileCount - a.fileCount || b.count - a.count || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));

  intra.sort((a, b) => b.count - a.count || (a.file < b.file ? -1 : a.file > b.file ? 1 : a.key < b.key ? -1 : 1));

  const totalTests = perFile.reduce((s, x) => s + x.count, 0);
  const largest = perFile
    .slice()
    .sort((a, b) => b.count - a.count || (a.file < b.file ? -1 : 1))
    .slice(0, 5);

  return {
    summary: {
      files: files.length,
      tests: totalTests,
      crossDuplicateGroups: cross.length,
      intraNearDuplicateGroups: intra.length,
    },
    largest,
    crossDuplicateTotal: cross.length,
    crossDuplicates: cross.slice(0, MAX_CROSS).map((c) => ({
      title: c.title,
      files: c.files,
      occurrences: c.count,
    })),
    intraNearDuplicateTotal: intra.length,
    intraNearDuplicates: intra.slice(0, MAX_INTRA).map((d) => ({
      file: d.file,
      normalized: d.key,
      titles: d.titles,
      count: d.count,
    })),
    notes: [
      '跨文件重复按标题完全一致（trim 后）统计，最多列 ' + MAX_CROSS + ' 组',
      '套件内近重复按归一化标题（去空白/括号、数字→#）统计，有误报，必须看原文再决定',
    ],
  };
}

function printText(report) {
  const s = report.summary;
  console.log('=== 规模 ===');
  console.log('测试文件 ' + s.files + ' 个 / 用例 ' + s.tests + ' 条');
  console.log('');
  console.log('=== 最大的 5 个测试文件 ===');
  for (const x of report.largest) {
    console.log('  ' + String(x.count).padStart(4) + '  ' + x.file + '  (' + x.kb + 'KB)');
  }
  console.log('');
  console.log('=== 跨文件重复标题（同一标题出现在 ≥2 个文件）===');
  console.log('  共 ' + report.crossDuplicateTotal + ' 组' + (report.crossDuplicateTotal > MAX_CROSS ? '（最多列 ' + MAX_CROSS + ' 组）' : ''));
  for (const c of report.crossDuplicates) {
    console.log('  · ' + c.files.length + ' 个文件 ×' + c.occurrences + ' 次  「' + c.title.slice(0, 60) + '」');
    console.log('      文件：' + c.files.join('、'));
  }
  console.log('');
  console.log('=== 套件内近重复（同文件内归一化标题撞车）===');
  console.log('  ⚠ 有误报：去空白/括号、数字→# 之后会撞，请核对原文再决定，不要照名单乱删');
  console.log('  共 ' + report.intraNearDuplicateTotal + ' 组' + (report.intraNearDuplicateTotal > MAX_INTRA ? '（最多列 ' + MAX_INTRA + ' 组）' : ''));
  for (const d of report.intraNearDuplicates) {
    const titles = d.titles.map((t) => '「' + String(t).slice(0, 48) + '」').join(' / ');
    console.log('  · ' + d.file + ' ×' + d.count + '  ' + titles);
  }
  console.log('');
  console.log(
    '摘要：文件 ' + s.files + ' / 用例 ' + s.tests + ' / 跨文件重复组 ' + s.crossDuplicateGroups + ' / 套内近重复 ' + s.intraNearDuplicateGroups,
  );
}

function main() {
  try {
    const report = buildReport();
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printText(report);
    }
  } catch (e) {
    // 只读体检：自身出错也不让调用方（脚本/CI）失败
    console.error('[audit-suites] 体检过程出错：' + (e && e.message ? e.message : String(e)));
  }
  return 0;
}

process.exit(main());
