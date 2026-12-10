/**
 * 文档事实巡检（借鉴清单 B4，P1）—— 跑 `npm run check:docfacts`。
 *
 * 为什么需要：文档里的「N 条 / N 个」是**资产**，不是修辞。它们过期之后比没有更糟 ——
 * 有人照着「规则 2,386 条」去判断「这次加了 3 条影响不大」，而真实值是 3,614。
 *
 * 机制（不猜句子，只认标记）：
 *   在文档里写 `<!-- fact:css-rules: 3614 -->`，巡检脚本重新统计后对比标记里的数字。
 *   - 没写标记的历史数字**不检查**（避免满屏误报，也避免把叙述性数字当断言）；
 *   - 写了标记但对不上 → 红，并指出 `文件:行` 与真实值；
 *   - 标记里的名字不在注册表 → 也红（写错名字等于没检查）。
 *
 * 用法：
 *   node scripts/check-doc-facts.js          # 巡检
 *   node scripts/check-doc-facts.js --list   # 列出当前所有可引用的事实值（写文档时照抄）
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const audit = require('./css-cascade-audit');

/** 标记：`<!-- fact:名字: 数字 -->`（数字可带千分位逗号） */
const MARK_RE = /<!--\s*fact:([a-z0-9-]+)\s*:\s*([\d,]+)\s*-->/g;

/** 要扫描的文档（新增文档目录时在这里登记，避免「扫到 node_modules」这类意外） */
const DOC_TARGETS = ['AGENTS.md', 'README.md', 'docs'];

/** 递归收集 .md（跳过 node_modules / 证据目录里的大截图说明也可以留着，纯文本很快） */
function listDocs(rel) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return [];
  const st = fs.statSync(abs);
  if (st.isFile()) return rel.endsWith('.md') ? [rel] : [];
  const out = [];
  for (const f of fs.readdirSync(abs)) {
    if (f === 'node_modules' || f === '.git') continue;
    out.push(...listDocs(path.join(rel, f)));
  }
  return out;
}

/** 一次解析，算所有事实（每个数字都从**源码**来，不读文档） */
function computeFacts() {
  const set = audit.parseSet();
  const groups = audit.collect(set);
  let rules = 0;
  let duplicated = 0;
  for (const g of groups.values()) {
    rules += g.rules.length;
    if (g.rules.length > 1) duplicated += 1;
  }
  const lines = set.reduce((n, { root }) => {
    const raw = root.source && root.source.input && root.source.input.css ? root.source.input.css : '';
    return n + raw.split(/\r?\n/).length;
  }, 0);
  return {
    'css-files': set.length,
    'css-lines': lines,
    'css-rules': rules,
    // 「选择器」按「同名同 at-rule 作用域」去重后的个数（与 check-css-dup 的口径一致）
    'css-selectors': groups.size,
    'css-duplicate-selectors': duplicated,
  };
}

function main() {
  const facts = computeFacts();

  if (process.argv.includes('--list')) {
    console.log('可引用的事实（写成 `<!-- fact:名字: 值 -->` 放进文档）：');
    for (const [k, v] of Object.entries(facts)) console.log(`  ${k.padEnd(26)} ${v.toLocaleString('en-US')}`);
    return 0;
  }

  const docs = DOC_TARGETS.flatMap((t) => listDocs(t));
  const problems = [];
  let checked = 0;

  for (const rel of docs) {
    const abs = path.join(ROOT, rel);
    let text = '';
    try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    if (!text.includes('<!-- fact:')) continue;
    const lines = text.split(/\r?\n/);
    lines.forEach((line, i) => {
      MARK_RE.lastIndex = 0;
      let m;
      while ((m = MARK_RE.exec(line)) !== null) {
        const name = m[1];
        const claimed = Number(String(m[2]).replace(/,/g, ''));
        checked += 1;
        if (!(name in facts)) {
          problems.push({ where: `${rel}:${i + 1}`, text: `未知事实名「${name}」（可选：${Object.keys(facts).join(' / ')}）` });
          continue;
        }
        if (claimed !== facts[name]) {
          problems.push({ where: `${rel}:${i + 1}`, text: `${name} 文档写 ${claimed.toLocaleString('en-US')}，实际 ${facts[name].toLocaleString('en-US')}` });
        }
      }
    });
  }

  console.log(`文档事实巡检：扫描 ${docs.length} 个 .md，检查 ${checked} 处标记`);
  if (!problems.length) {
    console.log(checked === 0 ? '· 没有标记（想启用：按 --list 的值写 `<!-- fact:名字: 值 -->`）' : '✓ 全部与源码一致');
    return 0;
  }
  console.error(`\n✗ ${problems.length} 处过期/写错：`);
  for (const p of problems) console.error(`    ${p.where}  ${p.text}`);
  console.error('\n  改文档里的数字（不要改脚本去迁就文档）。');
  return 1;
}

process.exit(main());
