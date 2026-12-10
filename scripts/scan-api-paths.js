#!/usr/bin/env node
/**
 * scan-api-paths.js —— 从代码里取接口路径（借鉴清单 A5 的取数入口）。
 *
 * 用法：
 *   node scripts/scan-api-paths.js <目录>            # 打印分组清单
 *   node scripts/scan-api-paths.js <目录> --json     # 输出机器可读结果
 *   node scripts/scan-api-paths.js <目录> --max-files 500
 *
 * 为什么先是 CLI 而不是 UI：`api-path-extract.js` 只出**事实**（代码里出现过哪些接口路径），
 * 要变成「接口覆盖率」还差一个**可比对的对象**（接口库）。本项目 `ApiClient` 是请求发送器、
 * 只有历史记录，没有接口库，所以现在做覆盖率报表只能编数字。
 * 先把取数做成能立刻用的命令，等接口库落地再接页面 —— 规则与单测那时就不用再动。
 *
 * 三条与主进程扫描一致的守卫（都来自 `scan-collect.js`，不另写一套）：
 *   目录跳过（coverage / node_modules / 构建产物等）、产物路径跳过、单文件 1 MB 上限。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { extractApiPaths, summarizeApiPaths, REASONS, SRC_EXTS } = require('../electron/api-path-extract');
const { createScanGuards, SKIP_DIRS, SCAN_MAX_DEPTH } = require('../electron/scan-collect');

const MAX_FILE_BYTES = 1024 * 1024;

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const root = path.resolve(argv.find((a) => !a.startsWith('--')) || '.');
const asJson = flags.has('--json');
const maxFilesArg = argv.indexOf('--max-files');
const maxFiles = maxFilesArg >= 0 ? Number(argv[maxFilesArg + 1]) || 2000 : 2000;

if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
  console.error(`不是目录：${root}`);
  process.exit(2);
}

const guards = createScanGuards();
const files = [];
let truncated = '';

(function walk(dir, depth) {
  if (depth > SCAN_MAX_DEPTH) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    if (files.length >= maxFiles) { truncated = `达到上限 ${maxFiles} 个文件`; return; }
    const abs = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      if (guards.skipDir(ent.name)) continue;
      walk(abs, depth + 1);
      continue;
    }
    if (!ent.isFile()) continue;
    if (!SRC_EXTS.test(ent.name)) continue;
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (guards.skipFile(rel)) continue;
    let size = 0;
    try { size = fs.statSync(abs).size; } catch { continue; }
    if (size > MAX_FILE_BYTES) { files.push({ rel, size }); continue; }
    let text = '';
    try { text = fs.readFileSync(abs, 'utf8'); } catch { files.push({ rel, size, text: '' }); continue; }
    files.push({ rel, size, text });
  }
})(root, 0);

const result = summarizeApiPaths(files, { maxBytes: MAX_FILE_BYTES });

if (asJson) {
  console.log(JSON.stringify({ root, ...result, truncated }, null, 2));
  process.exit(0);
}

const hitFiles = new Set();
for (const p of result.paths) for (const f of p.files) hitFiles.add(f);

console.log(`接口路径取数：${root}`);
console.log(`扫描 ${files.length} 个源码文件，${hitFiles.size} 个文件里取到路径，共 ${result.paths.length} 条唯一路径`);
if (truncated) console.log(`⚠ ${truncated}，结果不完整`);

if (!result.paths.length) {
  console.log('没有取到任何接口路径。');
} else {
  const width = Math.min(72, Math.max(...result.paths.map((p) => p.path.length)));
  console.log('');
  console.log(`${'接口路径'.padEnd(width)}  次数  来源`);
  console.log(`${'-'.repeat(width)}  ----  ----`);
  for (const p of result.paths) {
    const from = p.files.length === 1 ? p.files[0] : `${p.files[0]} 等 ${p.files.length} 个文件`;
    console.log(`${p.path.padEnd(width)}  ${String(p.hits).padStart(4)}  ${from}`);
  }
}

// 抽不到要说原因：no-path 是「这文件里确实没有接口」，too-large/ext 是「我没看」——两者不能混
if (result.skipped.length) {
  const byReason = new Map();
  for (const s of result.skipped) byReason.set(s.reason, (byReason.get(s.reason) || 0) + 1);
  const label = {
    [REASONS.NO_PATH]: '读了但没有接口',
    [REASONS.EXT]: '扩展名不在取数范围',
    [REASONS.TOO_LARGE]: '超过 1 MB 未读',
    [REASONS.BAD_TEXT]: '不是文本，未扫',
  };
  console.log('\n未取到路径的文件：');
  for (const [reason, n] of [...byReason.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(n).padStart(4)} 个  ${label[reason] || reason}`);
  }
  if (SKIP_DIRS.length) console.log(`（目录级跳过见 electron/scan-collect.js 的 SKIP_DIRS，共 ${SKIP_DIRS.length} 项）`);
}

// 纯函数模块的兜底自检：文件在却被判成 no-path 是取数规则失效，不是代码干净
const emptyButSrc = result.skipped.filter((s) => s.reason === REASONS.NO_PATH).length;
if (files.length && emptyButSrc === files.length) {
  console.error('\n⚠ 所有文件都没取到路径，八成是取数规则失效了（不是代码里没有接口）。');
  process.exit(1);
}
