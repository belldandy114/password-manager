'use strict';

/**
 * css-color-tokens.js —— 硬编码色值 → 语义令牌（保守、零外观变化）与等价校验。
 *
 * 做三件事：
 *   1. report  盘点声明值里的裸 hex（排除 var() 回退、自定义属性定义本身）。
 *   2. apply   把已确认「两主题/各强调色下解析结果相同」的字面量替换为令牌：
 *                · 已存在令牌（--on-accent / --text-on-bad / --shadow-ink）；
 *                · tokens.css 新增的 theme-invariant 语义令牌（值原样搬过去）；
 *                · 主题相关但两套值都映射到已有令牌语义的（--app-dim-bg）。
 *               只改声明值里、且不在 var(..., #hex) 回退里的 hex；非颜色属性不碰。
 *               **不修改 99-additions.css**（并行开发写入）。
 *   3. verify <baselineDir>
 *               静态等价证明：把改动前/后每个规则的最终声明按主题×强调色状态展开
 *               var() 并规范化 hex 后逐条比对，断言 0 差异。
 *
 * 用法：
 *   node scripts/css-color-tokens.js report
 *   node scripts/css-color-tokens.js apply
 *   node scripts/css-color-tokens.js verify <baselineStylesDir>
 */
const fs = require('fs');
const path = require('path');
const postcss = require('postcss');

const ROOT = path.resolve(__dirname, '..');
const STYLES = path.join(ROOT, 'src', 'styles');
const { ORDER, build } = require('./build-styles');
// 99-additions.css 不参与改写/校验（并行开发）；tokens.css 的令牌定义只读不改值
const TARGET_FILES = [
  'tokens.css',
  'global.css',
  'pages.css',
  ...ORDER.filter((f) => f !== '99-additions.css').map((f) => `redesign/${f}`),
];
const VERIFY_FILES = TARGET_FILES;

const HEX_RE = /#[0-9a-fA-F]{3,8}\b/g;

/** 新增的 theme-invariant 令牌（应同时存在 tokens.css，且两主题解析一致） */
const INVARIANT_TOKENS = [
  '--on-accent-warm', '--mix-white', '--mix-black', '--accent-mix-ink', '--danger-mix-ink',
  '--method-get', '--method-post', '--method-put', '--method-delete',
  '--codelab-bg', '--codelab-gutter-bg', '--codelab-out-bg', '--codelab-fg',
  '--codelab-fg-muted', '--codelab-out-fg', '--codelab-err-fg', '--codelab-err-fg-strong',
  '--codelab-dot-idle', '--codelab-dot-ok', '--codelab-dot-bad', '--codelab-dot-run',
  '--app-dim-ink',
];

/** 固定值 hex → 令牌 */
const HEX_TO_TOKEN = {
  '#0a1012': '--accent-mix-ink',
  '#120808': '--danger-mix-ink',
  '#f2fbfa': '--on-accent-warm',
  '#2f9e6e': '--method-get',
  '#d97706': '--method-post',
  '#2563eb': '--method-put',
  '#dc2626': '--method-delete',
  '#1b1f27': '--codelab-bg',
  '#171b22': '--codelab-gutter-bg',
  '#12151b': '--codelab-out-bg',
  '#e6e9ef': '--codelab-fg',
  '#8b959c': '--codelab-fg-muted',
  '#c9d1d9': '--codelab-out-fg',
  '#ff7b72': '--codelab-err-fg',
  '#ffa198': '--codelab-err-fg-strong',
  '#3d4453': '--codelab-dot-idle',
  '#3fb950': '--codelab-dot-ok',
  '#f85149': '--codelab-dot-bad',
  '#d29922': '--codelab-dot-run',
};

function parseDir(dir, files) {
  return files.map((rel) => ({
    file: rel,
    root: postcss.parse(fs.readFileSync(path.join(dir, rel), 'utf8'), { from: path.join(dir, rel) }),
  }));
}

/** 规则所在 at-rule 栈 */
function stackOf(node) {
  const stack = [];
  let p = node.parent;
  while (p && p.type !== 'root') {
    if (p.type === 'atrule') stack.unshift(`@${p.name} ${String(p.params).replace(/\s+/g, ' ').trim()}`);
    p = p.parent;
  }
  return stack;
}

function selectorOf(rule) {
  return rule.selector.replace(/\s+/g, ' ').trim();
}

/** 在「非 var() 片段」里替换 hex；var(--x, #hex) 回退原样保留 */
function transformValue(value, decl, selector) {
  const changes = [];
  const prop = decl.prop;
  const replaceSeg = (seg) => seg.replace(HEX_RE, (raw) => {
    const hex = raw.toLowerCase();
    let token = null;
    if (hex === '#fff' || hex === '#ffffff') {
      if (selector.includes('.app-bg-dim')) token = '--mix-white'; // 浅色遮罩压亮
      else if (prop === 'color') token = selector.includes('.security-badge') ? '--text-on-bad' : '--on-accent';
      else if (prop === 'border') token = '--on-accent'; // 复选框勾选标记 solid #fff
      else if (value.includes('color-mix(')) token = '--mix-white';
    } else if (hex === '#000' || hex === '#000000') {
      token = prop === 'box-shadow' ? '--shadow-ink' : '--mix-black';
    } else if (hex === '#05070a' && selector.includes('.app-bg-dim')) {
      token = '--app-dim-ink';
    } else if (HEX_TO_TOKEN[hex]) {
      token = HEX_TO_TOKEN[hex];
    }
    if (!token) return raw;
    changes.push({ from: raw, to: `var(${token})`, token });
    return `var(${token})`;
  });

  let out = '';
  let last = 0;
  const VAR_RE = /var\([^()]*\)/g;
  let m;
  while ((m = VAR_RE.exec(value)) !== null) {
    out += replaceSeg(value.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  out += replaceSeg(value.slice(last));
  return { value: out, changes };
}

function apply() {
  const parsed = parseDir(STYLES, TARGET_FILES);
  const stats = {};
  let changedFiles = 0;
  for (const { file, root } of parsed) {
    if (file === 'tokens.css') continue; // 令牌定义文件只加定义，不做值替换
    let fileChanged = false;
    root.walkDecls((decl) => {
      if (decl.prop.startsWith('--')) return;
      const before = decl.value;
      const { value, changes } = transformValue(before, decl, selectorOf(decl.parent));
      if (!value || value === before) return;
      decl.value = value;
      fileChanged = true;
      for (const c of changes) {
        const k = `${c.from} -> var(${c.token})`;
        stats[k] = (stats[k] || 0) + 1;
      }
    });
    if (fileChanged) {
      fs.writeFileSync(path.join(STYLES, file), root.toString());
      changedFiles += 1;
    }
  }
  build();
  const total = Object.values(stats).reduce((a, b) => a + b, 0);
  console.log(`✓ 已替换 ${total} 处硬编码色值（${changedFiles} 个文件）：`);
  for (const [k, n] of Object.entries(stats).sort((a, b) => b[1] - a[1])) console.log(`    ${String(n).padStart(3)}  ${k}`);
  return total;
}

function report() {
  const parsed = parseDir(STYLES, TARGET_FILES);
  const bare = [];
  const skippedFallback = [];
  for (const { file, root } of parsed) {
    root.walkDecls((decl) => {
      if (decl.prop.startsWith('--')) return;
      const rawHex = decl.value.match(HEX_RE) || [];
      if (!rawHex.length) return;
      // 去掉 var(..., #hex) 回退后还剩的裸 hex
      const withoutVar = decl.value.replace(/var\([^()]*\)/g, '');
      const left = withoutVar.match(HEX_RE) || [];
      const line = decl.source.start.line;
      for (const h of rawHex) {
        const inVar = !left.includes(h);
        (inVar ? skippedFallback : bare).push({ file, line, prop: decl.prop, hex: h.toLowerCase(), selector: selectorOf(decl.parent).slice(0, 60) });
      }
    });
  }
  console.log(`非令牌声明中的裸 hex：${bare.length} 处（另有 ${skippedFallback.length} 处位于 var() 回退，保留）`);
  const byHex = {};
  for (const x of bare) byHex[x.hex] = (byHex[x.hex] || 0) + 1;
  console.log('剩余按色值：', JSON.stringify(Object.fromEntries(Object.entries(byHex).sort((a, b) => b[1] - a[1]))));
  return { bare, skippedFallback };
}

// ---------------- verify：主题×强调色下的静态等价证明 ----------------

function normalizeSelector(s) {
  return s.replace(/["']/g, "'").replace(/\s+/g, ' ').trim();
}

/** 仅处理令牌声明所在的「根/主题/强调色」选择器 */
function parseRootSelector(sel) {
  const s = normalizeSelector(sel);
  const m = s.match(/^(:root|html)?(?:\[data-theme='(dark|light)'\])?(?:\[data-accent='([a-z0-9-]+)'\])?$/);
  if (!m || !(m[1] || m[2] || m[3])) return null;
  const classes = (s.match(/\[|:/g) || []).length; // 属性 / 伪类
  const elements = /\bhtml\b/.test(s) ? 1 : 0;
  return { theme: m[2] || null, accent: m[3] || null, specificity: classes * 1000 + elements };
}

function collectVars(parsed, state) {
  const defs = []; // {prop, value, important, spec, order}
  let order = 0;
  for (const { root } of parsed) {
    root.walkRules((rule) => {
      const info = parseRootSelector(selectorOf(rule));
      if (!info) return;
      if (info.theme && info.theme !== state.theme) return;
      if (info.accent && info.accent !== state.accent) return;
      for (const n of rule.nodes) {
        order += 1;
        if (n.type !== 'decl' || !n.prop.startsWith('--')) continue;
        defs.push({ prop: n.prop, value: n.value.trim(), important: !!n.important, spec: info.specificity, order });
      }
    });
  }
  defs.sort((a, b) => (a.important - b.important) || (a.spec - b.spec) || (a.order - b.order));
  const vars = new Map();
  // 按「!important 在后 → 特异性升序 → 源码顺序」依次覆盖 = 该状态下的最终令牌值
  for (const d of defs) vars.set(d.prop, d.value);
  return vars;
}

/** 递归展开 var()（带括号平衡与 fallback） */
function resolveVars(input, vars, depth = 0) {
  if (depth > 24) return input;
  let out = '';
  let i = 0;
  while (i < input.length) {
    const idx = input.indexOf('var(', i);
    if (idx === -1) { out += input.slice(i); break; }
    out += input.slice(i, idx);
    let j = idx + 4;
    let depthParen = 1;
    while (j < input.length && depthParen > 0) {
      if (input[j] === '(') depthParen += 1;
      else if (input[j] === ')') depthParen -= 1;
      j += 1;
    }
    const inner = input.slice(idx + 4, j - 1);
    let comma = -1;
    let pd = 0;
    for (let k = 0; k < inner.length; k++) {
      if (inner[k] === '(') pd += 1;
      else if (inner[k] === ')') pd -= 1;
      else if (inner[k] === ',' && pd === 0) { comma = k; break; }
    }
    const name = (comma === -1 ? inner : inner.slice(0, comma)).trim();
    const fallback = comma === -1 ? null : inner.slice(comma + 1).trim();
    let val;
    if (vars.has(name)) val = resolveVars(vars.get(name), vars, depth + 1);
    else if (fallback !== null) val = resolveVars(fallback, vars, depth + 1);
    else val = `var(${inner})`;
    out += val;
    i = j;
  }
  return out;
}

function canonColorValue(v) {
  let s = v.replace(/\s+/g, ' ').trim();
  s = s.replace(/#([0-9a-fA-F]{3})\b/g, (m, h) => `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`.toLowerCase());
  s = s.replace(/#([0-9a-fA-F]{6})\b/g, (m, h) => `#${h.toLowerCase()}`);
  return s;
}

/** 只比对与颜色相关的属性（色值收令牌不碰非颜色属性，如 width/padding） */
const COLOR_PROP_RE = /^(color|background(-[a-z-]+)?|border(-[a-z-]+)?|outline(-[a-z-]+)?|box-shadow|text-shadow|fill|stroke|caret-color|column-rule(-[a-z-]+)?|text-decoration-color|text-emphasis-color|-webkit-text-fill-color|-webkit-text-stroke(-[a-z-]+)?|mask-image|-webkit-mask-image)$/;

function collectFinalRules(parsed) {
  const groups = new Map();
  for (const { file, root } of parsed) {
    root.walkRules((rule) => {
      const stack = stackOf(rule);
      const sel = selectorOf(rule);
      const key = stack.join(' | ') + '||' + sel;
      if (!groups.has(key)) groups.set(key, new Map()); // prop -> {value, important}
      const m = groups.get(key);
      for (const d of rule.nodes) {
        if (d.type !== 'decl' || d.prop.startsWith('--')) continue;
        if (!COLOR_PROP_RE.test(d.prop)) continue;
        const cur = m.get(d.prop);
        if (cur && cur.important && !d.important) continue;
        m.set(d.prop, { value: d.value.replace(/\s+/g, ' ').trim(), important: !!d.important });
      }
    });
  }
  return groups;
}

function verify(baselineDir) {
  const base = parseDir(baselineDir, VERIFY_FILES);
  const cur = parseDir(STYLES, VERIFY_FILES);
  const baseRules = collectFinalRules(base);
  const curRules = collectFinalRules(cur);
  const themes = ['dark', 'light'];
  const accents = [null, 'teal', 'indigo', 'blue', 'green', 'amber', 'rose', 'image'];
  let compared = 0;
  const mismatches = [];
  /** 规则自身带主题/强调色约束时，只在匹配的状态下求值（不匹配状态该规则不生效） */
  const appliesToState = (key, state) => {
    const ts = [...key.matchAll(/data-theme=['"](dark|light)['"]/g)].map((m) => m[1]);
    if (ts.length && !ts.includes(state.theme)) return false;
    const as = [...key.matchAll(/data-accent=['"]([a-z0-9-]+)['"]/g)].map((m) => m[1]);
    if (as.length && !(state.accent && as.includes(state.accent))) return false;
    return true;
  };
  for (const theme of themes) {
    for (const accent of accents) {
      const state = { theme, accent };
      const baseVars = collectVars(base, state);
      const curVars = collectVars(cur, state);
      const keys = new Set([...baseRules.keys(), ...curRules.keys()]);
      for (const key of keys) {
        if (!appliesToState(key, state)) continue;
        const bm = baseRules.get(key) || new Map();
        const cm = curRules.get(key) || new Map();
        const props = new Set([...bm.keys(), ...cm.keys()]);
        for (const prop of props) {
          const b = bm.get(prop);
          const c = cm.get(prop);
          if (!b || !c) {
            mismatches.push({ state, key, prop, base: b && b.value, cur: c && c.value });
            continue;
          }
          const bv = canonColorValue(resolveVars(b.value, baseVars));
          const cv = canonColorValue(resolveVars(c.value, curVars));
          compared += 1;
          if (bv !== cv) mismatches.push({ state, key, prop, base: bv, cur: cv });
        }
      }
    }
  }
  // 新令牌不变性：all states resolve to same color for invariant tokens
  const invariantMismatch = [];
  const stateResolved = {};
  for (const theme of themes) {
    for (const accent of accents) {
      const vars = collectVars(cur, { theme, accent });
      for (const t of INVARIANT_TOKENS) {
        const val = canonColorValue(resolveVars(`var(${t})`, vars));
        const k = `${theme}/${accent}`;
        if (stateResolved[t] === undefined) stateResolved[t] = { val, state: k };
        else if (stateResolved[t].val !== val) invariantMismatch.push({ token: t, first: stateResolved[t], now: { val, state: k } });
      }
    }
  }
  console.log(`校验状态：${themes.length} 主题 × ${accents.length} 强调色组合；比对颜色类最终声明 ${compared} 条`);
  if (mismatches.length) {
    console.error(`✗ 发现 ${mismatches.length} 处解析结果差异（前 10 条）：`);
    for (const x of mismatches.slice(0, 10)) console.error(`    [${x.state.theme}/${x.state.accent}] ${x.key} ${x.prop}: ${x.base} ≠ ${x.cur}`);
    process.exit(1);
  }
  if (invariantMismatch.length) {
    console.error(`✗ 新增 invariant 令牌在不同状态下解析不一致：`, invariantMismatch.slice(0, 5));
    process.exit(1);
  }
  console.log(`✓ 所有状态展开 var() 后逐条一致（0 差异）；${INVARIANT_TOKENS.length} 个新增 invariant 令牌全状态同值`);
}

function main() {
  const mode = process.argv[2] || 'report';
  if (mode === 'report') return report();
  if (mode === 'apply') return apply();
  if (mode === 'verify') {
    const dir = process.argv[3];
    if (!dir) { console.error('用法：verify <baselineStylesDir>'); process.exit(1); }
    return verify(dir);
  }
  console.error(`未知模式：${mode}`); process.exit(1);
}

if (require.main === module) main();

module.exports = { TARGET_FILES, INVARIANT_TOKENS, HEX_TO_TOKEN, transformValue, resolveVars, collectVars, canonColorValue };
