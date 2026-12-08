#!/usr/bin/env node
/**
 * 元素库 1.41.2 · golden 1.40 对照（Q2 / 台账条目 28）
 *
 * 用途：把「1.40 的 golden 快照」（docs/证据-元素库-1.41.2/golden-1.40/，来自 63eed6b）
 *       与「当前工作区的 golden」（src/utils/__tests__/__golden__/pom/）逐行比对，
 *       只比较**除方法名与 role 注释 name= 段之外**的行。
 *
 * 为什么不用 `UPDATE_GOLDEN=1`：那是重写基准，不是对照 —— 刷完之后 expect(actual).toBe(expected)
 * 恒真，此后没有任何证据能证明「除预期改名之外没有别的输出漂移」。
 *
 * 跑法（仓库根目录）：
 *   node docs/证据-元素库-1.41.2/compare-golden-140.mjs
 *   node docs/证据-元素库-1.41.2/compare-golden-140.mjs --no-mask=m2      # 反证：去掉 role name= 脱敏
 *   node docs/证据-元素库-1.41.2/compare-golden-140.mjs --no-mask=m1b,m2,m3 # 反证：全部关闭
 *
 * 退出码：0 = 脱敏后零差异；1 = 有差异或文件缺失。
 *
 * 脱敏规则（两侧同时施加）：
 *   m1a  方法名声明行      `public Locator <name>()`        → `public Locator <NAME>()`
 *   m1b  javadoc 用法行    `page.<name>()`（除 open()）     → `page.<NAME>()`
 *   m2   role 注释 name 段  元素注释行里的 ` name=…）`      → `）`
 *   m3   注释体反斜杠双写  元素注释行里的 `\\`              → `\`
 *
 * m1a/m1b 覆盖「方法名」这一类；m2/m3 覆盖 1.41.1 已冻结的两处注释变化（本文件 §3 有实证）。
 * `open()` 不脱敏：它是生成器固定方法，被改名属真回归，必须落红。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SNAP = path.join(ROOT, 'docs', '证据-元素库-1.41.2', 'golden-1.40');
const CUR = path.join(ROOT, 'src', 'utils', '__tests__', '__golden__', 'pom');

const FILES = [
  'pom-admin-table',
  'pom-escape-backslash',
  'pom-label',
  'pom-login-page',
  'pom-role-name',
  'pom-testid',
];

const argv = process.argv.slice(2);
const noMask = new Set();
for (const a of argv) {
  const m = /^--no-mask=(.+)$/.exec(a);
  if (m) for (const x of m[1].split(',')) noMask.add(x.trim().toLowerCase());
}
const on = (k) => !noMask.has(k);

/** 单行脱敏：返回 { text, hits } —— hits 记下本行被哪条规则改过，便于人工核对 */
function maskLine(line) {
  let l = line;
  const hits = [];
  const isElemComment = /^\s*\/\*\* 元素：/.test(l);
  if (isElemComment && on('m2')) {
    const t = l.replace(/ name=[^）]*）/g, '）');
    if (t !== l) { hits.push('m2'); l = t; }
  }
  if (isElemComment && on('m3')) {
    const t = l.replace(/\\\\/g, '\\');
    if (t !== l) { hits.push('m3'); l = t; }
  }
  if (on('m1a')) {
    const t = l.replace(/public Locator (\w+)\(\)/g, 'public Locator <NAME>()');
    if (t !== l) { hits.push('m1a'); l = t; }
  }
  if (on('m1b')) {
    // 只遮 `page.<name>()` 形式的**元素方法**用法；`page.open()` 是生成器固定方法，不遮
    const t = l.replace(/\bpage\.(?!open\(\))\w+\(\)/g, 'page.<NAME>()');
    if (t !== l) { hits.push('m1b'); l = t; }
  }
  return { text: l, hits };
}

function norm(txt) {
  return String(txt).replace(/\r\n/g, '\n');
}

let bad = 0;
let totalDiff = 0;
const perFile = [];

for (const f of FILES) {
  const a = path.join(SNAP, `${f}.java`);
  const b = path.join(CUR, `${f}.java`);
  if (!fs.existsSync(a)) { console.log(`✗ ${f}: 缺 1.40 快照 ${path.relative(ROOT, a)}`); bad += 1; continue; }
  if (!fs.existsSync(b)) { console.log(`✗ ${f}: 缺当前 golden ${path.relative(ROOT, b)}`); bad += 1; continue; }

  const la = norm(fs.readFileSync(a, 'utf8')).split('\n');
  const lb = norm(fs.readFileSync(b, 'utf8')).split('\n');
  const n = Math.max(la.length, lb.length);
  const diffs = [];
  for (let i = 0; i < n; i += 1) {
    const ra = maskLine(la[i] ?? '');
    const rb = maskLine(lb[i] ?? '');
    if (ra.text !== rb.text) diffs.push({ line: i + 1, old: la[i] ?? '<缺失>', cur: lb[i] ?? '<缺失>', oldM: ra.text, curM: rb.text });
  }
  totalDiff += diffs.length;
  perFile.push({ f, diffs: diffs.length, lines: la.length });
  if (diffs.length === 0) {
    console.log(`✓ ${f}: 脱敏后 0 差异（${la.length} 行）`);
  } else {
    bad += 1;
    console.log(`✗ ${f}: 脱敏后 ${diffs.length} 行差异`);
    for (const d of diffs) {
      console.log(`    第 ${d.line} 行`);
      console.log(`      1.40 原行：${JSON.stringify(d.old)}`);
      console.log(`      1.40 脱敏：${JSON.stringify(d.oldM)}`);
      console.log(`      当前原行：${JSON.stringify(d.cur)}`);
      console.log(`      当前脱敏：${JSON.stringify(d.curM)}`);
    }
  }
}

const skipped = [...noMask].filter((x) => ['m1a', 'm1b', 'm2', 'm3'].includes(x));
console.log('');
console.log(`脱敏规则：${['m1a', 'm1b', 'm2', 'm3'].filter((k) => on(k)).join(' + ') || '(全关)'}` +
  (skipped.length ? `　关闭：${skipped.join(',')}` : ''));
console.log(`汇总：${FILES.length} 份 / 差异 ${totalDiff} 行 / 异常 ${bad} 份`);
console.log(`判定：${bad === 0 ? '通过（除方法名与 role 注释 name= 外无漂移）' : '不通过（见上方逐行差异）'}`);
process.exit(bad === 0 ? 0 : 1);
