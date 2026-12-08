/**
 * 元素库 1.37 · 本片界面门的一键记账器（t19 / F1 + F2）
 *
 * 为什么要有它：qa 在最终回归里指出 t17 的账算错了 —— 我把「390×844 剩余 12 → exit 1」写成了
 * 「22 条登记、不计入下限」。**门的账必须由门自己算，且门禁尺寸与非支持形态必须分开记**。
 * 这个脚本把两件事一次做对：
 *
 * 1. **门禁只看 1200×800**（产品写死主窗口 `minWidth: 900, minHeight: 600`，`electron/main.js:1536-1537`，
 *    用户拖不到 390 宽 → 390 不是 1.37 的支持形态）：
 *    - `ui-geometry`：settled / paste-dialog 两面各跑一次，**按面取豁免表**后算「原始 → 扣除 → 剩余」，
 *      **两面都必须剩余 0**；
 *      ⚠️ 1.40（t2）修过的记账缺陷：以前把**同一张**豁免表分别喂给两面，于是每面都把「另一面才命中的
 *      条目」报成「0 命中——可能已经修好」，诱导人删掉**仍然有效**的豁免（那是假信号，删了就漏扣真红）。
 *      现在登记表用 `<!-- face: settled -->` / `<!-- face: paste-dialog -->` 分段，本脚本**只把该面命中过的
 *      条目**写进一份临时豁免表（系统 temp，跑完删除，不落工作区）再交给门；判据、`max`、条目本身一律没动。
 *      于是「0 命中」再出现就是真信号；`ui-detect` 的五列表也不会再被几何门按六列格式读成「没有 reason」。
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
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WAIVER = path.join('scripts', 'ui-geometry-waiver-el-steps.md');
const WAIVER_ABS = path.join(ROOT, WAIVER);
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
   ⓪ 按面取豁免表（1.40 / t2）
   ----------------------------------------------------------------
   登记表用 `<!-- face: <tag> -->` 分节；这里只挑出某一面的条目，写成一份
   临时豁免表交给门。**条目内容原样搬运**（不改 rule/selector/max/reason），
   所以"哪一面用哪几条"是唯一被改变的东西。
   ================================================================ */
const GEOM_TABLE_HEADER = [
  '| id | rule | selector | view | max | reason |',
  '|---|---|---|---|---|---|',
];

/** 豁免表里**属于某一面**的表格行（原样文本） */
function readFaceWaiver(faceTag) {
  const want = String(faceTag).toLowerCase();
  const md = fs.readFileSync(WAIVER_ABS, 'utf8');
  const rows = [];
  let inFace = false;
  let taken = 0;
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trim();
    const mark = /^<!--\s*face:\s*([\w.-]+)\s*-->$/i.exec(line);
    if (mark) {
      inFace = mark[1].toLowerCase() === want;
      taken = 0;
      continue;
    }
    if (!inFace) continue;
    if (line.startsWith('|')) {
      if (taken === 0) rows.push(...GEOM_TABLE_HEADER);
      rows.push(line);
      taken += 1;
      continue;
    }
    if (line === '') continue;
    if (taken > 0) inFace = false; // 表格块结束（后面是说明文字/下一个标题）
  }
  return rows.filter((l) => !/^\|\s*id\s*\|/i.test(l) && !/^\|[\s:|-]+\|$/.test(l));
}

/** 全表里"看起来像豁免项"的行数，用来发现被写在面标记之外（会被静默忽略）的条目 */
function countStrayWaiverRows() {
  const md = fs.readFileSync(WAIVER_ABS, 'utf8');
  let cur = null;
  const stray = [];
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trim();
    const mark = /^<!--\s*face:\s*([\w.-]+)\s*-->$/i.exec(line);
    if (mark) {
      cur = mark[1].toLowerCase();
      continue;
    }
    if (!line.startsWith('|')) continue;
    if (/^\|\s*id\s*\|/i.test(line)) continue; // 表头
    if (/^\|[\s:|-]+\|$/.test(line)) continue; // 分隔行
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|');
    if (cells.length < 4) continue; // 三列以内的说明表，门本来也不当豁免项
    if (!cur) stray.push(cells[0].trim());
  }
  return stray;
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-gate-el-steps-'));
process.on('exit', () => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
});

/** 把某一面的条目落成临时豁免表，返回路径 */
function faceWaiverFile(faceTag) {
  const rows = readFaceWaiver(faceTag);
  if (!rows.length) {
    console.error(`✗ 豁免表 ${WAIVER} 里没有 ${faceTag} 面的条目。`);
    console.error('  条目必须写在 `<!-- face: ' + faceTag + ' -->` 之后、且是六列几何表格式。');
    process.exit(2);
  }
  const bad = rows.filter((l) => {
    const cells = l.replace(/^\|/, '').replace(/\|$/, '').split('|').map((s) => s.trim());
    return !cells[5];
  });
  if (bad.length) {
    console.error(`✗ ${faceTag} 面有 ${bad.length} 条豁免项没有 reason（豁免必须写明为什么可以不算）：`);
    for (const b of bad) console.error(`   ${b}`);
    process.exit(2);
  }
  const file = path.join(tmpDir, `waiver-${faceTag}.md`);
  fs.writeFileSync(file, `${GEOM_TABLE_HEADER.join('\n')}\n${rows.join('\n')}\n`, 'utf8');
  return { file, ids: rows.map((l) => l.replace(/^\|/, '').split('|')[0].trim()) };
}

const strayRows = countStrayWaiverRows();
if (strayRows.length) {
  console.log(`⚠️ 豁免表里有 ${strayRows.length} 条六列行不在任何 \`<!-- face: … -->\` 段内，门不会用到它们：${strayRows.join(', ')}`);
}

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
  const waiver = faceWaiverFile(face.tag); // 按面取表：只喂这一面命中过的条目
  const r = run('verify-ui-geometry.mjs', [face.file, '--viewport', GATE_VIEWPORT, '--waive', waiver.file]);
  const line = lastLine(r.out, /豁免：原始/);
  const m = /原始 🔴 (\d+) → 按表扣除 (\d+) → 剩余 (\d+)/.exec(line);
  const three = m ? { raw: Number(m[1]), waived: Number(m[2]), remaining: Number(m[3]) } : null;
  console.log(`\n=== [门禁 ${GATE_VIEWPORT}] ui-geometry · ${face.tag} ===`);
  console.log(`豁免表（${face.tag} 面 ${waiver.ids.length} 条）：${waiver.ids.join(', ')}`);
  console.log(line || '(没有打印三数行 —— 说明门没读到豁免表，按失败处理)');
  // 「0 命中 / 没有 reason」是门对**登记表本身**的提示：按面取表之后它只可能指向真问题，
  // 所以原样转出来，不许吞掉。
  const notes = String(r.out).split(/\r?\n/).filter((l) => /🟡 \[豁免\]/.test(l));
  for (const n of notes) console.log(`  ${n.trim()}`);
  console.log(`exit=${r.code}`);
  if (!three || three.remaining !== 0 || r.code !== 0) {
    console.error(`✗ ${face.tag} 未通过：剩余 ${three ? three.remaining : '?'}，exit ${r.code}`);
    const reds = String(r.out).split(/\r?\n/).filter((l) => l.startsWith('🔴'));
    for (const red of reds) console.error(`   ${red}`);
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
    const r = run('verify-ui-geometry.mjs', [NARROW_FILE, '--viewport', '390x844', '--waive', faceWaiverFile('settled').file]);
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
console.log(`ui-detect · 两面：未豁免 0 条；🟡 ${DETECT_BASELINE.length} 条为登记过的存量红（归属见豁免表 §5）`);
console.log(`ui-geometry · 豁免表按面取表：${WAIVER}（面标记 \`<!-- face: … -->\`，见豁免表 §0）`);
console.log(fails === 0 ? '✓ 两门在门禁尺寸全部通过（exit 0）' : `✗ 有 ${fails} 项未通过`);
process.exit(fails === 0 ? 0 : 1);
