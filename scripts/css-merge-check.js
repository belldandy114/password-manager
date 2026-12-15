'use strict';

/**
 * css-merge-check.js —— 同选择器 / 同 at-rule 上下文里的「死声明」精确求值与清理。
 *
 * 与 css-cascade-audit.js 的区别（互补，不是替代）：
 *   - css-cascade-audit.js 按聚合文件（tokens→global→pages→redesign）分组，
 *     只删「非 !important、非新 CSS 函数回退」的最保守死声明，作为既有门禁；
 *   - 本脚本把 4 份样式表按 build-styles 的片段顺序展开成**真实源码顺序**，按
 *     「选择器 + at-rule 栈」分组并逐属性精确求值：
 *       · 同属性（prop 字符串完全相同）的靠后声明，按 !important 语义压过靠前声明；
 *       · 只删除「被后面同组同属性声明无条件覆盖」的声明（含 !important 覆盖关系）；
 *       · 不处理 shorthand ↔ longhand 交叉（如 background vs background-color、
 *         border vs border-color、font vs font-size、margin vs margin-top 等）——
 *         这些无法仅凭声明文本证明等价，一律跳过；
 *       · @keyframes 内不删。
 *   - 改完把每个选择器组的「最终声明快照」前后对比，断言 0 差异，再重拼聚合文件。
 *   - 片段 99-additions.css 由并行开发写入，本脚本**永不修改**，只参与求值。
 *
 * 用法：
 *   node scripts/css-merge-check.js report    只读分析（分类 / 死声明统计）
 *   node scripts/css-merge-check.js fix       清理并写入片段（含 0 差异断言）+ 重拼
 *   node scripts/css-merge-check.js assert    门禁：存在可证明死声明即失败（防回归）
 *   node scripts/css-merge-check.js --json    report 的机器可读输出（配合 report）
 */
const fs = require('fs');
const path = require('path');
const postcss = require('postcss');

const ROOT = path.resolve(__dirname, '..');
const STYLES = path.join(ROOT, 'src', 'styles');
const { ORDER, build } = require('./build-styles');

/** 真实加载顺序：tokens → global → pages → redesign 片段 01..99 */
const FILES = [
  { rel: 'tokens.css', fix: true },
  { rel: 'global.css', fix: true },
  { rel: 'pages.css', fix: true },
  ...ORDER.map((f) => ({ rel: `redesign/${f}`, fix: f !== '99-additions.css' })),
];

/** 现代 CSS 函数：靠前的旧值可能是给老浏览器/旧内核的回退 */
const RISKY = /color-mix\(|clamp\(|light-dark\(|oklch\(|env\(|min\(|max\(/;

function parseFiles() {
  return FILES.map(({ rel, fix }) => ({
    file: rel,
    fix,
    root: postcss.parse(fs.readFileSync(path.join(STYLES, rel), 'utf8'), {
      from: path.join(STYLES, rel),
    }),
  }));
}

/** 按「at-rule 栈 + 选择器文本」分组；保留跨文件真实源码顺序 */
function collect(set) {
  const groups = new Map();
  for (const { file, root } of set) {
    const walk = (container, stack) => container.each((node) => {
      if (node.type === 'atrule') {
        if (node.nodes) walk(node, stack.concat(`@${node.name} ${String(node.params).replace(/\s+/g, ' ').trim()}`));
      } else if (node.type === 'rule') {
        const sel = node.selector.replace(/\s+/g, ' ').trim();
        const key = stack.join(' | ') + '||' + sel;
        if (!groups.has(key)) groups.set(key, { key, sel, stack, rules: [] });
        groups.get(key).rules.push({
          file,
          node,
          line: node.source.start.line,
          decls: node.nodes.filter((n) => n.type === 'decl').map((d) => ({
            prop: d.prop,
            value: d.value.replace(/\s+/g, ' ').trim(),
            important: !!d.important,
            node: d,
          })),
        });
      }
    });
    walk(root, []);
  }
  return groups;
}

/** 最终生效声明快照：每个「组 × 属性」只保留胜出者（!important 优先，后者覆盖前者） */
function finalSnapshot(groups) {
  const out = new Map();
  for (const [key, g] of groups) {
    const winners = new Map(); // prop -> {value, important}
    for (const r of g.rules) for (const d of r.decls) {
      const cur = winners.get(d.prop);
      if (cur && cur.important && !d.important) continue;
      if (cur && cur.important && d.important) { /* 同为 important：后者胜 */ }
      winners.set(d.prop, { value: d.value, important: d.important });
    }
    out.set(key, winners);
  }
  return out;
}

const serialize = (snap) => JSON.stringify([...snap.entries()]
  .sort((a, b) => a[0].localeCompare(b[0]))
  .map(([k, m]) => [k, [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))]));

/**
 * 求每个组里的「可证明死声明」。
 * 逐属性精确同名；!important 语义：
 *   - 靠后 !important 压过靠前任意（含靠前 !important 之间的后者优先）；
 *   - 靠前 !important 不会被靠后非 !important 压过（此时靠前反而成为 winner）。
 * @returns {{dead: Array, byRule: Map, keepFallback: number}}
 */
function analyzeGroup(g, { keepFallback = false } = {}) {
  const dead = [];
  let keepFallbackCount = 0;
  if (g.stack.some((s) => s.startsWith('@keyframes'))) {
    return { dead, byRule: new Map(), keepFallback: 0 };
  }
  const flat = [];
  for (const r of g.rules) for (const d of r.decls) flat.push({ r, d });
  // 按属性归组：CSS 级联里同类声明只有「最后一个 !important」或（无 !important 时）
  // 「最后一个声明」能最终生效，其余声明在「同选择器 + 同上下文」下永远不可能赢。
  const byProp = new Map();
  for (const x of flat) {
    if (!byProp.has(x.d.prop)) byProp.set(x.d.prop, []);
    byProp.get(x.d.prop).push(x);
  }
  for (const arr of byProp.values()) {
    if (arr.length < 2) continue;
    const importants = arr.filter((x) => x.d.important);
    const w = importants.length ? importants[importants.length - 1] : arr[arr.length - 1];
    for (const x of arr) {
      if (x === w) continue;
      if (keepFallback && RISKY.test(w.d.value) && !RISKY.test(x.d.value)) {
        keepFallbackCount += 1;
        continue;
      }
      dead.push({ decl: x.d, rule: x.r, winner: w.d, winnerRule: w.r });
    }
  }
  const byRule = new Map();
  for (const x of dead) {
    if (!byRule.has(x.rule)) byRule.set(x.rule, []);
    byRule.get(x.rule).push(x);
  }
  return { dead, byRule, keepFallback: keepFallbackCount };
}

/** shorthand 控制的长属性表（只用于分类报告，不参与删除判断） */
const SHORTHAND_LONGHANDS = {
  background: ['background-color', 'background-image', 'background-position', 'background-position-x', 'background-position-y', 'background-size', 'background-repeat', 'background-attachment', 'background-origin', 'background-clip'],
  font: ['font-style', 'font-variant', 'font-weight', 'font-stretch', 'font-size', 'line-height', 'font-family'],
  border: ['border-width', 'border-style', 'border-color', 'border-top', 'border-right', 'border-bottom', 'border-left',
    'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
    'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
    'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'],
  'border-top': ['border-top-width', 'border-top-style', 'border-top-color'],
  'border-right': ['border-right-width', 'border-right-style', 'border-right-color'],
  'border-bottom': ['border-bottom-width', 'border-bottom-style', 'border-bottom-color'],
  'border-left': ['border-left-width', 'border-left-style', 'border-left-color'],
  'border-color': ['border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'],
  'border-width': ['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width'],
  'border-style': ['border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style'],
  'border-radius': ['border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius'],
  margin: ['margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'margin-block', 'margin-inline', 'margin-block-start', 'margin-block-end', 'margin-inline-start', 'margin-inline-end'],
  padding: ['padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'padding-block', 'padding-inline', 'padding-block-start', 'padding-block-end', 'padding-inline-start', 'padding-inline-end'],
  inset: ['top', 'right', 'bottom', 'left', 'inset-block', 'inset-inline', 'inset-block-start', 'inset-block-end', 'inset-inline-start', 'inset-inline-end'],
  flex: ['flex-grow', 'flex-shrink', 'flex-basis'],
  gap: ['row-gap', 'column-gap'],
  outline: ['outline-width', 'outline-style', 'outline-color'],
  overflow: ['overflow-x', 'overflow-y'],
  'text-decoration': ['text-decoration-line', 'text-decoration-style', 'text-decoration-color', 'text-decoration-thickness'],
  transition: ['transition-property', 'transition-duration', 'transition-timing-function', 'transition-delay'],
  animation: ['animation-name', 'animation-duration', 'animation-timing-function', 'animation-delay', 'animation-iteration-count', 'animation-direction', 'animation-fill-mode', 'animation-play-state'],
  'list-style': ['list-style-type', 'list-style-position', 'list-style-image'],
  grid: ['grid-template-rows', 'grid-template-columns', 'grid-template-areas', 'grid-auto-rows', 'grid-auto-columns', 'grid-auto-flow'],
  'place-items': ['align-items', 'justify-items'],
  'place-content': ['align-content', 'justify-content'],
  'place-self': ['align-self', 'justify-self'],
};

const stripVendor = (p) => p.replace(/^-(webkit|moz|ms|o)-/, '');

/** 两个属性之间是否存在「shorthand ↔ longhand」互相影响的可能 */
function shorthandLonghandPair(a, b) {
  if (a === b) return false;
  for (const [sh, longs] of Object.entries(SHORTHAND_LONGHANDS)) {
    if (a === sh && longs.includes(b)) return true;
    if (b === sh && longs.includes(a)) return true;
  }
  return false;
}

/**
 * 对一组规则分类（用于报告「剩下的冲突为什么不能机械合并」）。
 * 优先级：同名同属性（可清） > shorthand/longhand 交叉 > 厂商前缀 > 纯不同属性叠加
 */
function classifyGroup(g) {
  const propsPerRule = g.rules.map((r) => [...new Set(r.decls.map((d) => d.prop))]);
  let exact = false;
  let shorthand = false;
  let vendor = false;
  for (const props of propsPerRule) {
    if (props.some((p) => /^-(webkit|moz|ms|o)-/.test(p)) && props.some((p) => !p.startsWith('-'))) vendor = true;
  }
  for (let i = 0; i < propsPerRule.length; i++) {
    for (let j = i + 1; j < propsPerRule.length; j++) {
      for (const a of propsPerRule[i]) for (const b of propsPerRule[j]) {
        if (a === b) exact = true;
        else if (shorthandLonghandPair(stripVendor(a), stripVendor(b))) shorthand = true;
        else if (stripVendor(a) === stripVendor(b)) vendor = true;
      }
    }
  }
  if (exact) return 'exact-same-prop';
  if (shorthand) return 'shorthand-longhand';
  if (vendor) return 'vendor-prefix';
  return 'disjoint-additive';
}

function report(set) {
  const groups = collect(set);
  const dup = [...groups.values()].filter((g) => g.rules.length > 1);
  const conflictCats = {};
  for (const g of dup) {
    const c = classifyGroup(g);
    conflictCats[c] = (conflictCats[c] || 0) + 1;
  }
  let deadDecls = 0;
  let deadImportant = 0;
  let deadFallback = 0;
  let fullyDeadRules = 0;
  const byFile = {};
  const touchedRules = new Map(); // rule -> dead count
  for (const g of groups.values()) {
    if (g.rules.length < 2) continue;
    const a = analyzeGroup(g);
    for (const x of a.dead) {
      deadDecls += 1;
      byFile[x.rule.file] = (byFile[x.rule.file] || 0) + 1;
      if (x.decl.important || x.winner.important) deadImportant += 1;
      if (RISKY.test(x.winner.value) && !RISKY.test(x.decl.value)) deadFallback += 1;
      touchedRules.set(x.rule, (touchedRules.get(x.rule) || 0) + 1);
    }
    for (const r of g.rules) {
      if (r.decls.length && touchedRules.get(r) === r.decls.length) fullyDeadRules += 1;
    }
  }
  return {
    groups: groups.size,
    rules: [...groups.values()].reduce((n, g) => n + g.rules.length, 0),
    duplicateGroups: dup.length,
    conflictCats,
    deadDecls,
    deadImportant,
    deadFallback,
    fullyDeadRules,
    byFile,
    groups,
    touchedRules,
  };
}

/** 模拟清理后仍重复的选择器（check-css-dup 口径） */
function afterFixStats(groups) {
  let duplicateAfter = 0;
  let identicalAfter = 0;
  const catsAfter = {};
  const collapsed = [];
  for (const g of groups.values()) {
    if (g.rules.length < 2) continue;
    const a = analyzeGroup(g);
    const deadSet = new Set(a.dead.map((x) => x.decl));
    const remain = g.rules
      .map((r) => ({ ...r, decls: r.decls.filter((d) => !deadSet.has(d)) }))
      .filter((r) => r.decls.length > 0);
    if (remain.length === 1) { collapsed.push(g.sel); continue; }
    if (remain.length < 2) continue;
    duplicateAfter += 1;
    const bodies = new Set(remain.map((r) => r.decls.map((d) => `${d.prop}:${d.value}${d.important ? ' !important' : ''}`).join(';')));
    if (bodies.size === 1) identicalAfter += 1;
    const c = classifyGroup({ ...g, rules: remain });
    catsAfter[c] = (catsAfter[c] || 0) + 1;
  }
  return { duplicateAfter, identicalAfter, catsAfter, collapsed };
}

function clean(set, opts = {}) {
  const before = serialize(finalSnapshot(collect(set)));
  const groups = collect(set);
  let removed = 0;
  let removedRules = 0;
  let skippedNonFixable = 0;
  const touched = new Set();
  for (const g of groups.values()) {
    if (g.rules.length < 2) continue;
    const { dead } = analyzeGroup(g, opts);
    for (const x of dead) {
      const fileEntry = set.find((s) => s.file === x.rule.file);
      if (!fileEntry || !fileEntry.fix) { skippedNonFixable += 1; continue; }
      x.decl.node.remove();
      touched.add(x.rule);
      removed += 1;
    }
  }
  for (const r of touched) {
    if (!r.node.parent) continue;
    if (r.node.nodes.every((n) => n.type === 'comment')) {
      r.node.remove();
      removedRules += 1;
    }
  }
  const after = serialize(finalSnapshot(collect(set)));
  if (before !== after) throw new Error('等价断言失败：最终声明快照发生变化，拒绝写入');
  return { removed, removedRules, skippedNonFixable, equivalent: true };
}

function writeAll(set) {
  for (const { file, fix, root } of set) {
    if (!fix) continue;
    fs.writeFileSync(path.join(STYLES, file), root.toString());
  }
  // 重拼聚合文件 src/styles/redesign.css
  build();
}

function main() {
  const mode = process.argv[2] || 'report';
  const json = process.argv.includes('--json');
  const set = parseFiles();
  if (mode === 'report') {
    const r = report(set);
    const after = afterFixStats(r.groups);
    if (json) {
      console.log(JSON.stringify({
        groups: r.groups.size, rules: r.rules, duplicateGroups: r.duplicateGroups,
        conflictCats: r.conflictCats, deadDecls: r.deadDecls, deadImportant: r.deadImportant,
        deadFallback: r.deadFallback, fullyDeadRules: r.fullyDeadRules, byFile: r.byFile,
        after: { duplicateAfter: after.duplicateAfter, identicalAfter: after.identicalAfter, catsAfter: after.catsAfter, collapsed: after.collapsed.length },
      }, null, 2));
      return;
    }
    console.log(`选择器组 ${r.groups.size} 个 / 规则 ${r.rules} 条；重复选择器 ${r.duplicateGroups} 个`);
    console.log('重复原因分类：', JSON.stringify(r.conflictCats));
    console.log(`可证明死声明 ${r.deadDecls} 条（!important 关系 ${r.deadImportant} 条，现代 CSS 函数回退 ${r.deadFallback} 条），涉及整条规则失效 ${r.fullyDeadRules} 条`);
    console.log('按文件：', JSON.stringify(r.byFile));
    console.log(`清理后预计：重复选择器 ${after.duplicateAfter} 个（收缩为单规则 ${after.collapsed.length} 个；意外出现逐字相同 ${after.identicalAfter} 个）`);
    console.log('清理后剩余分类：', JSON.stringify(after.catsAfter));
    return;
  }
  if (mode === 'fix') {
    const keepFallback = process.argv.includes('--keep-fallback');
    const r = clean(set, { keepFallback });
    writeAll(set);
    console.log(`✓ 等价断言通过：所有选择器组最终声明快照 0 差异`);
    console.log(`✓ 已删除 ${r.removed} 条死声明 / ${r.removedRules} 条整规则${r.skippedNonFixable ? `（跳过不可改片段 ${r.skippedNonFixable} 条）` : ''}${keepFallback ? '（保留现代 CSS 函数回退）' : ''}`);
    return;
  }
  if (mode === 'assert') {
    const r = report(set);
    if (r.deadDecls > 0) {
      console.error(`✗ 发现 ${r.deadDecls} 条被后面同选择器同上下文同属性声明覆盖的死声明（整条规则失效 ${r.fullyDeadRules} 条）`);
      console.error('  执行 `node scripts/css-merge-check.js fix` 清理（含最终声明 0 差异断言）。');
      process.exit(1);
    }
    console.log(`✓ 无同属性死声明（${r.duplicateGroups} 个重复选择器中：${JSON.stringify(r.conflictCats)}，均不构成同属性覆盖，不阻断）`);
    return;
  }
  console.error(`未知模式：${mode}`); process.exit(1);
}

if (require.main === module) main();

module.exports = { FILES, RISKY, parseFiles, collect, finalSnapshot, serialize, analyzeGroup, classifyGroup, report, afterFixStats, clean };
