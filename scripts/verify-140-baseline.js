#!/usr/bin/env node
/**
 * verify-140-baseline.js —— 1.40 最终基线一把跑（带「树指纹」防串轮）
 *
 * 为什么要有它：本轮真机上撞过两次「数字作废」——
 *   ① team-lead 说工作树已冻结，实测 `src/` 在 15:25–15:30 还在写；
 *   ② 我按 15:22 的树报完 vitest / 门禁 / 样式，15:29 又落了新 CSS，结论全部过时。
 *   ③ 更阴的一次：门脚本跑到一半人家改了 `redesign.css`，同一条 `ui-detect` 三次跑出
 *      🔴1 / 🟡1 / ⚪无法扫描 三种结果（见 docs/回归-元素库-1.40.md R-14）。
 *
 * 所以本脚本做三件事：
 *   1. 开跑前算一次「树指纹」（src/ electron/ scripts/ 下所有相关文件的 路径+mtime+size 的 sha1）；
 *   2. 每一步跑完**再算一次**：指纹变了 ⇒ 这一步的结论标 `作废`（不是「失败」，也不是「通过」）；
 *   3. 全部跑完打印一张表：步 / 退出码 / 耗时 / 指纹是否变 / 日志文件。
 *
 * 退出码：0 全绿且指纹没变；1 有红；2 环境缺项；3 **跑期间树变了**（结论不可用，需重跑）。
 *
 * 用法（Windows / Git Bash）：
 *   PLAYWRIGHT_BROWSERS_PATH=<浏览器目录> \
 *   PM_PRESET_SCRIPTS="<preset>/test-expert/scripts" \
 *     node scripts/verify-140-baseline.js
 *
 *   （两个环境变量都必须由调用方给：仓库是公开的，脚本里不留任何本机绝对路径。
 *     缺 PM_PRESET_SCRIPTS 时界面两道门会以「找不到门脚本目录」退出，不会静默跳过。）
 *
 *   node scripts/verify-140-baseline.js --only=vitest,style   # 只跑某几步（逗号分隔）
 *   node scripts/verify-140-baseline.js --skip=check          # 跳过某几步
 *
 * 注意：本脚本**只读源码**，不写 src/electron；日志一律写 docs/证据-元素库-1.40/final/。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const LOG_DIR = path.join(ROOT, 'docs', '证据-元素库-1.40', 'final');
const argv = process.argv.slice(2);
const argOf = (name) => {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(name + '='));
  return eq ? eq.slice(name.length + 1) : '';
};
const ONLY = (argOf('--only') || '').split(',').map((s) => s.trim()).filter(Boolean);
const SKIP = (argOf('--skip') || '').split(',').map((s) => s.trim()).filter(Boolean);

/* ---------------- 树指纹 ---------------- */

const WATCH_DIRS = ['src', 'electron', 'scripts'];
const WATCH_EXT = /\.(ts|tsx|css|js|jsx|json|mjs|cjs)$/;
const IGNORE_DIR = /(^|[\\/])(node_modules|dist|\.git|__snapshots__)([\\/]|$)/;

function walk(dir, out) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (IGNORE_DIR.test(p)) continue;
    if (e.isDirectory()) { walk(p, out); continue; }
    if (!WATCH_EXT.test(e.name)) continue;
    // 自己的取证产物不参与指纹（否则跑一轮就变一次）
    if (/verify-140-baseline\.js$/.test(p)) continue;
    const st = fs.statSync(p);
    out.push(path.relative(ROOT, p).replace(/\\/g, '/') + ':' + Math.round(st.mtimeMs) + ':' + st.size);
  }
}

function fingerprint() {
  const files = [];
  for (const d of WATCH_DIRS) walk(path.join(ROOT, d), files);
  files.sort();
  const h = crypto.createHash('sha1').update(files.join('\n')).digest('hex').slice(0, 12);
  return { hash: h, count: files.length };
}

/* ---------------- 跑 ---------------- */

const STEPS = [
  { id: 'vitest', cmd: 'npx vitest run', expect: 0, note: '基线应为 152 文件 / 2824 用例（若文件数变了，先查有没有人新增测试）' },
  { id: 'tsc', cmd: 'npx tsc --noEmit', expect: 0, note: '空输出 = 无类型错误' },
  { id: 'build', cmd: 'npm run build:renderer', expect: 0, note: '会清空 dist/，所以必须排在 panels 之前' },
  { id: 'check-ipc', cmd: 'npm run check:ipc', expect: 0, note: '契约检查' },
  { id: 'check', cmd: 'npm run check', expect: 0, note: 'preflight（含静态债预算）' },
  { id: 'panels', cmd: 'node scripts/ui-el-steps-panels.js --narrow', expect: 0, note: '出快照 1200x800 / 390x844 / 弹窗面' },
  { id: 'gate', cmd: 'node scripts/ui-gate-el-steps.js --narrow', expect: 0, note: '几何门 + 设计门；🔴 必须清零' },
  { id: 'style', cmd: 'node scripts/verify-140-style.js', expect: 0, note: '样式 5 条（V1a/V1a2/V1b/V1c/V2/V3/V4/V5）' },
  { id: 'loop', cmd: 'node scripts/verify-140-record-loop.js', expect: 0, note: '真机闭环 L1–L5（需要 PLAYWRIGHT_BROWSERS_PATH）' },
];

function runStep(step) {
  const env = Object.assign({}, process.env);
  // 本机 ELECTRON_RUN_AS_NODE=1 会让 electron 当 node 跑，自己起的子进程要显式删掉
  delete env.ELECTRON_RUN_AS_NODE;
  const t0 = Date.now();
  const r = spawnSync(step.cmd, {
    cwd: ROOT,
    shell: true,
    env: env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 15 * 60 * 1000,
  });
  const ms = Date.now() - t0;
  const out = (r.stdout || '') + (r.stderr ? '\n--- stderr ---\n' + r.stderr : '');
  const logFile = path.join(LOG_DIR, step.id + '.log');
  fs.writeFileSync(logFile, out, 'utf8');
  return { code: r.status === null ? -1 : r.status, ms: ms, out: out, logFile: logFile };
}

/* ---------------- 主流程 ---------------- */

fs.mkdirSync(LOG_DIR, { recursive: true });

const before = fingerprint();
console.log('================ 1.40 最终基线 ================');
console.log(`工作区：${ROOT}`);
console.log(`树指纹（开跑前）：${before.hash}（${before.count} 个文件参与）`);
console.log(`PLAYWRIGHT_BROWSERS_PATH=${process.env.PLAYWRIGHT_BROWSERS_PATH || '(未设)'}`);
console.log(`PM_PRESET_SCRIPTS=${process.env.PM_PRESET_SCRIPTS || '(未设，门脚本会自己找)'}`);
if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
  console.log('⚠ 没设 PLAYWRIGHT_BROWSERS_PATH：contract §6 实测主进程不注入它，style/loop 可能找不到 chromium。');
}

const todo = STEPS.filter((s) => (ONLY.length ? ONLY.indexOf(s.id) >= 0 : true))
  .filter((s) => SKIP.indexOf(s.id) < 0);

const rows = [];
let treeMoved = false;

for (const step of todo) {
  process.stdout.write(`\n>>> ${step.id}：${step.cmd}\n`);
  if (step.note) console.log(`    口径：${step.note}`);
  const r = runStep(step);
  const after = fingerprint();
  const moved = after.hash !== before.hash;
  if (moved) treeMoved = true;
  const ok = r.code === step.expect && !moved;
  rows.push({ id: step.id, code: r.code, ms: r.ms, moved: moved, ok: ok, log: path.relative(ROOT, r.logFile) });
  const tail = r.out.trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 200);
  console.log(`    exit=${r.code} 耗时=${(r.ms / 1000).toFixed(0)}s ${moved ? '⚠ 跑期间树变了（本步作废）' : ''}`);
  if (tail) console.log(`    尾行：${tail}`);
}

const after = fingerprint();
console.log('\n================ 汇总 ================');
console.log('| 步 | exit | 耗时 | 跑期间树变? | 日志 |');
console.log('|---|---|---|---|---|');
for (const r of rows) console.log(`| ${r.id} | ${r.code} | ${(r.ms / 1000).toFixed(0)}s | ${r.moved ? '**是**' : '否'} | ${r.log} |`);
console.log(`\n树指纹：开跑前 ${before.hash} → 收尾 ${after.hash}${treeMoved ? '（**中途变过，本轮数字不可用**）' : '（全程未变，本轮数字可对账）'}`);

const reds = rows.filter((r) => r.code !== 0).map((r) => r.id);
if (treeMoved) {
  console.log('\n✗ 退出码 3：跑期间工作树被改动，结论作废，等对方停手后重跑。');
  process.exit(3);
}
if (reds.length) {
  console.log(`\n✗ 退出码 1：以下步未通过 → ${reds.join(' / ')}`);
  process.exit(1);
}
console.log('\n✓ 退出码 0：全部通过，且全程树未变。');
process.exit(0);
