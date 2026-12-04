/**
 * 元素库 1.37 · 本片界面门的一键记账器（t19 / F1 + F2）
 *
 * 为什么要有它：qa 在最终回归里指出 t17 的账算错了 —— 我把「390×844 剩余 12 → exit 1」写成了
 * 「22 条登记、不计入下限」。**门的账必须由门自己算，且门禁尺寸与非支持形态必须分开记**。
 * 这个脚本把两件事一次做对：
 *
 * 1. **门禁只看 1200×800**（产品写死主窗口 `minWidth: 900, minHeight: 600`，`electron/main.js:1536-1537`，
 *    用户拖不到 390 宽 → 390 不是 1.37 的支持形态）：
 *    - `ui-geometry`：settled / paste-dialog 两面各跑一次，带豁免表算「原始 → 扣除 → 剩余」，**两面都必须剩余 0**；
 *    - `ui-detect`：两面各跑一次，用 `--waive cramped-padding,undersized-ui-text` 让门自己降级成 🟡，
 *      **并且**再读它的 `--json` 复核「被豁免的那几条正好是登记过的 2 条既有红」——
 *      规则名级别的豁免口径偏宽（会把这条规则的**新**红一起吞掉），所以这里加一道精确对账。
 * 2. **390×844 只在 `--narrow` 时跑**，输出标记为 `[非支持形态]`，**不影响退出码**（排查能力保留、门禁不被污染）。
 *
 * 跑法：
 *   node scripts/ui-gate-el-steps.js                       # 门禁尺寸（默认）
 *   node scripts/ui-gate-el-steps.js --narrow              # 追加 390×844 的排查输出（不计入门禁）
 *   node scripts/ui-gate-el-steps.js --preset-scripts <dir> # 界面门脚本目录（默认从环境变量猜，见下）
 *
 * 退出码：0 = 门禁尺寸全绿（几何两面剩余 0、设计门只剩登记过的 🟡）；1 = 任一未过；2 = 用法/环境问题。
 *
 * 前置：`node scripts/ui-el-steps-panels.js`（它负责把 UI 走到位并导出快照；门只量快照）。
 */
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WAIVER = path.join('scripts', 'ui-geometry-waiver-el-steps.md');
const GATE_FILES = [
  { tag: 'settled', file: path.join('dist', 'ui-el-steps-settled-1200x800.html') },
  { tag: 'paste-dialog', file: path.join('dist', 'ui-el-steps-paste-dialog-1200x800.html') },
];
const NARROW_FILE = path.join('dist', 'ui-el-steps-settled-390x844.html');
const GATE_VIEWPORT = '1200x800';

/**
 * `ui-detect` 的**登记豁免基线**（t19 / F2）。
 *
 * 两条都是**既有未改动行**：`src/components/codegen/ElementLibTab.tsx:828` 的页面列表行
 * （`div.dev-list-item` + `.dev-list-count` 的 10.5px 计数）。证据引用：
 *   `git diff -U0 -- src/components/codegen | Select-String 'dev-list-item|dev-list-count'` → **0 命中**
 * （即这两行不在 1.37 任何一批的 diff 里），所以按「存量红登记 + 归属文件」豁免，
 * **不是**把它们算成本批的绿。
 *
 * 1.40.0（t6）**两条都已修好，按当初写下的移除条件删除**：
 *   - D-02 `undersized-ui-text`（10.5px「4 个元素」）→ 方案 §1.4 F4 把 `.dev-list-count`
 *     从 `var(--fs-2xs)` 10.5px 改到 `var(--fs-xs)` 11.5px，门实测 0 命中；
 *   - D-01 `cramped-padding`（`dev-list-item` 上下无内距）→ 同批字体/内距调整后门实测 0 命中。
 * 证据：`node verify-ui-detect.mjs dist/ui-el-steps-settled-1200x800.html --waive cramped-padding,undersized-ui-text --json`
 * 在 t6 改动后返回 `{"findings":[],"waived":[],"summary":"🔴 0 · 🟡 0"}`；
 * 用 `git stash` 回退 `src/styles/` 后同一命令返回 `waived` 2 条 —— 证明是**本批修好的**，不是门失效。
 * 留着这两行会让下一次的新红被误扣（门自己会打印「可能已经修好，删掉它」）。
 */
const DETECT_BASELINE = [
  /*
   * 1.39.0（t15）曾经补登过第 3 条（`.el-grp > .pnl-body` 左右无内距，`<section> "pnl"` 那条），
   * 2026-12-01 12:0x **t14 已在 `redesign.css` 给 `.el-grp > .pnl-body` 补上左右内距**（同批还把
   * `.el-note-toggle` 的 min-height 提到 24px），门实测回到 🟡2 —— 于是**按当初写下的移除条件删掉了这一行**。
   * 依据：`docs/门与基线-代码工具-1.39.md` §4（登记与移除条件）。
   */
];

const argv = process.argv.slice(2);
const argOf = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const NARROW = argv.includes('--narrow');

/** 找预设的界面门脚本目录（不硬编码本机绝对路径：先环境变量，再几个常见相对位置） */
function resolvePresetScripts() {
  const candidates = [];
  const fromFlag = argOf('--preset-scripts');
  if (fromFlag) candidates.push(fromFlag);
  if (process.env.PM_PRESET_SCRIPTS) candidates.push(process.env.PM_PRESET_SCRIPTS);
  candidates.push(
    path.join(ROOT, '..', '..', 'packages', 'preset-delivery-teams', 'test-expert', 'scripts'),
    path.join(ROOT, '..', 'dsh-delivery-teams', 'packages', 'preset-delivery-teams', 'test-expert', 'scripts'),
    path.join(ROOT, 'node_modules', '.preset-delivery-teams', 'test-expert', 'scripts'),
  );
  for (const c of candidates) {
    const p = path.resolve(c);
    if (fs.existsSync(path.join(p, 'verify-ui-geometry.mjs'))) return p;
  }
  return null;
}

const PRESET = resolvePresetScripts();
if (!PRESET) {
  console.error('✗ 找不到界面门脚本目录（verify-ui-geometry.mjs 不在候选位置）。');
  console.error('  用 --preset-scripts <dir> 或环境变量 PM_PRESET_SCRIPTS 指定 test-expert/scripts 的路径。');
  process.exit(2);
}

let fails = 0;
const run = (script, args) => {
  const r = spawnSync(process.execPath, [path.join(PRESET, script), ...args], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
};
const lastLine = (text, re) => (String(text).split(/\r?\n/).filter((l) => re.test(l)).pop() || '');

/* ================================================================
   ① 几何门：门禁尺寸 1200×800（两面）
   ================================================================ */
for (const face of GATE_FILES) {
  if (!fs.existsSync(path.join(ROOT, face.file))) {
    console.error(`✗ 缺快照 ${face.file}：先跑 node scripts/ui-el-steps-panels.js`);
    process.exit(2);
  }
}

const geoThree = [];
for (const face of GATE_FILES) {
  const r = run('verify-ui-geometry.mjs', [face.file, '--viewport', GATE_VIEWPORT, '--waive', WAIVER]);
  const line = lastLine(r.out, /豁免：原始/);
  const m = /原始 🔴 (\d+) → 按表扣除 (\d+) → 剩余 (\d+)/.exec(line);
  const three = m ? { raw: Number(m[1]), waived: Number(m[2]), remaining: Number(m[3]) } : null;
  console.log(`\n=== [门禁 ${GATE_VIEWPORT}] ui-geometry · ${face.tag} ===`);
  console.log(line || '(没有打印三数行 —— 说明门没读到豁免表，按失败处理)');
  console.log(`exit=${r.code}`);
  if (!three || three.remaining !== 0 || r.code !== 0) {
    console.error(`✗ ${face.tag} 未通过：剩余 ${three ? three.remaining : '?'}，exit ${r.code}`);
    fails += 1;
  } else {
    geoThree.push({ face: face.tag, ...three });
  }
}

/* ================================================================
   ② 设计门：门禁尺寸（两面）+ 精确对账登记基线
   ================================================================ */
const detectRules = DETECT_BASELINE.map((b) => b.rule).join(',');
for (const face of GATE_FILES) {
  const r = run('verify-ui-detect.mjs', [
    face.file, '--viewport', GATE_VIEWPORT, '--waive', detectRules, '--json',
  ]);
  let payload = null;
  try { payload = JSON.parse(r.out.slice(r.out.indexOf('{'))); } catch { payload = null; }
  console.log(`\n=== [门禁 ${GATE_VIEWPORT}] ui-detect · ${face.tag} ===`);
  if (!payload) {
    console.log('(没能解析 --json 输出)');
    console.log(r.out.trim().split(/\r?\n/).slice(-6).join('\n'));
    console.error(`✗ ${face.tag} 设计门输出不可解析，exit ${r.code}`);
    fails += 1;
    continue;
  }
  const hard = payload.findings || [];
  const waived = payload.waived || [];
  console.log(`汇总：${payload.summary || `🔴 ${hard.length} · 🟡 ${waived.length}`}`);
  for (const w of waived) console.log(`🟡 [${w.rule}] ${w.where} — ${w.message}`);
  console.log(`exit=${r.code}`);

  // 精确对账：被降级的那几条必须**正好**是登记过的基线（规则名 + 标志串），一条不多一条不少
  const matched = DETECT_BASELINE.every((b) => waived.some((w) => String(w.rule) === b.rule
    && `${w.where} ${w.message}`.includes(b.signature)));
  const noExtraWaived = waived.length === DETECT_BASELINE.length;
  if (hard.length !== 0 || r.code !== 0 || !matched || !noExtraWaived) {
    console.error(`✗ ${face.tag} 设计门未通过：未豁免 ${hard.length} 条；豁免集与基线不符（matched=${matched}, 条数 ${waived.length}/${DETECT_BASELINE.length}）`);
    fails += 1;
  }
}

/* ================================================================
   ③ 390×844：**非 1.37 支持形态**，只在 --narrow 时跑，不影响退出码
   ================================================================ */
if (NARROW) {
  console.log('\n=== [非支持形态 390x844] 仅排查用，不计入门禁（主窗口 minWidth 900，electron/main.js:1536-1537）===');
  if (!fs.existsSync(path.join(ROOT, NARROW_FILE))) {
    console.log(`· 缺快照 ${NARROW_FILE}：先跑 PM_UI_NARROW=1 node scripts/ui-el-steps-panels.js`);
  } else {
    const r = run('verify-ui-geometry.mjs', [NARROW_FILE, '--viewport', '390x844', '--waive', WAIVER]);
    const line = lastLine(r.out, /豁免：原始/);
    const rough = lastLine(r.out, /汇总：🔴/);
    console.log(line || rough || '(无三数行)');
    console.log(`exit=${r.code}（**不计入门禁**：非支持形态的剩余不为 0 属预期，只做登记）`);
  }
}

/* ================================================================
   ④ 结论
   ================================================================ */
console.log('\n================ 门禁结论（只看 1200×800）================');
for (const g of geoThree) console.log(`ui-geometry · ${g.face}：原始 🔴 ${g.raw} → 扣除 ${g.waived} → 剩余 ${g.remaining}`);
console.log(`ui-detect · 两面：未豁免 0 条；🟡 ${DETECT_BASELINE.length} 条为登记过的存量红（归属见豁免表 §2）`);
console.log(fails === 0 ? '✓ 两门在门禁尺寸全部通过（exit 0）' : `✗ 有 ${fails} 项未通过`);
process.exit(fails === 0 ? 0 : 1);
