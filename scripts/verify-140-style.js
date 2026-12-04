/**
 * 元素库 1.40 · 样式真机断言（t3 / 任务书 §3 的 4 条）
 *
 * 为什么要有它：`方案-元素库-1.40-界面.md` §1/§2/§5.4 的数值是**期望值**，而 t6 只做到静态层
 * （改 CSS），没人量过「改完之后浏览器算出来到底是什么」。这个脚本用几何门自己的采集器
 * （`ui-probe-core.mjs` 的 `probePage`）打开 `ui-el-steps-panels.js` 导出的自包含快照，
 * 按 1200×800 真实排版取 computed style，逐条断言并打印 ✓/✗。
 *
 * 断言（编号对应 docs/验收-元素库-1.40.md）：
 *   V1a `#codetools-panel-pom` 子树 font-size 计算值集合 = {11.5, 12.5, 13.5, 15, 18}
 *   V1b 页头 `.pg-title` = 18px；V1c `.pg-sub` = 12.3px（登记例外，不算红）
 *   V2  `button.btn*` 的 rect.height 去重 = {34}（standard）/ {28}（compact）/ {40}（cozy），
 *       且 `.btn-sm` 不比 `.btn` 矮
 *   V3  SVG 的 rect 尺寸分布逐项等于 {13×13:28, 14×14:2, 11×11:3, 16×16:17}
 *   V4a dark+teal  `.btn-primary` base `#356766`（62%）、hover 走 66% 且与 base 有可见差
 *   V4b dark+amber base `#b8790d` + 文字 `#1a1206`（74%/86% 保持）
 *   V4c `data-accent='image'` 55% + 文字 `#ffffff`
 *   V5  `#codetools-panel-pom :where(input,textarea,select)` 的 id 级特异性副作用扫描
 *
 * 变体怎么造：快照是自包含的（样式已内联），所以复制一份、只改 `<html>` 上的
 * `data-theme` / `data-accent` / `data-density` 就能得到 dark+amber、compact/cozy 等形态，
 * **不需要**再驱动一次 Electron（也就不会再和别的门抢应用实例锁）。
 *
 * 跑法（Windows / Git Bash）：
 *   node scripts/ui-el-steps-panels.js                 # 先出快照 dist/ui-el-steps-settled-1200x800.html
 *   PM_PRESET_SCRIPTS="<test-expert>/scripts" node scripts/verify-140-style.js
 *   # 可选：--snapshot <path> 指定快照；--json 只出 JSON
 *
 * 退出码：0 = 全部通过；1 = 有 ✗；2 = 用法/环境问题（快照缺失、找不到采集器）。
 * 不写死本机绝对路径：采集器目录按 --preset-scripts / PM_PRESET_SCRIPTS / 几个常见位置找，
 * 全找不到就 exit 2（⚪ 未校验），不静默跳过。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};
const JSON_ONLY = argv.includes('--json');
const SNAPSHOT = path.resolve(ROOT, argOf('--snapshot') || path.join('dist', 'ui-el-steps-settled-1200x800.html'));
const VIEWPORT = { width: 1200, height: 800 };

/** 找采集器目录（含 lib/ui-probe-core.mjs）。找不到就 exit 2，不静默跳过。 */
function resolvePreset() {
  const cands = [];
  const fromFlag = argOf('--preset-scripts');
  if (fromFlag) cands.push(fromFlag);
  if (process.env.PM_PRESET_SCRIPTS) cands.push(process.env.PM_PRESET_SCRIPTS);
  cands.push(
    path.join(ROOT, '.tools', 'test-expert', 'scripts'),
    path.join(ROOT, '..', 'test-expert', 'scripts'),
    path.join(os.homedir(), '.workbuddy', 'plugins', 'marketplaces', 'my-experts', 'plugins', 'dev-delivery-team', 'scripts'),
    path.join(os.homedir(), '.workbuddy', 'plugins', 'cache', 'my-experts', 'dev-delivery-team', '2.0.0', 'scripts')
  );
  for (const c of cands) {
    try {
      if (c && fs.existsSync(path.join(c, 'lib', 'ui-probe-core.mjs'))) return c;
    } catch {
      /* 不可读就跳过 */
    }
  }
  console.error('✗ 找不到采集器 lib/ui-probe-core.mjs（用 --preset-scripts <dir> 或 PM_PRESET_SCRIPTS 指定）');
  process.exit(2);
}

/**
 * 页内采集表达式。注意：整段是 String.raw 模板，**里面不许出现反引号和 ${**。
 */
const COLLECT = String.raw`(() => {
  const r1 = (n) => Math.round(n * 10) / 10;
  const r2 = (n) => Math.round(n * 100) / 100;
  const cls = (el) => (el.getAttribute && el.getAttribute('class')) || '';
  const sig = (el) => el.tagName.toLowerCase() + (cls(el) ? '.' + cls(el).trim().split(/\s+/).join('.') : '');

  // 计算色可能是 color(srgb r g b)（color-mix 的结果），统一归一到 rgb(r, g, b)
  const toRgb = (v) => {
    if (!v) return v;
    const m = String(v).match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
    if (m) return 'rgb(' + [1, 2, 3].map((i) => Math.round(parseFloat(m[i]) * 255)).join(', ') + ')';
    return v;
  };
  const toHex = (v) => {
    const m = String(v || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    if (!m) return '';
    return '#' + [1, 2, 3].map((i) => Number(m[i]).toString(16).padStart(2, '0')).join('');
  };

  // ---- V1 字号：口径 = 元素库**页**子树（.pg，含页头 .pg-title / .pg-sub）----
  // 为什么不是只扫 #codetools-panel-pom：任务书的期望集合是「字体 5 档 = {11.5,12.5,13.5,15,18}」，
  // 其中 18px 只出现在页头 .pg-title，面板子树里本来就没有 18 —— 只扫面板会得出「缺少 18」的假红
  // （v2 踩过：13.33 那档修掉后，"多出 13.33" 的掩盖消失，立刻暴露成 "缺少 18"）。
  // 所以主口径扫 pageRoot，另存一份 panelFonts，由 V1a2 单独判「面板内不许有 UA 默认档」。
  const panel = document.getElementById('codetools-panel-pom');
  const pageRoot = panel ? (panel.closest('.pg') || panel) : null;
  const fontMap = new Map();
  const panelFontMap = new Map();
  // V1c 登记过的例外（.pg-sub = 12.3px）单独计数：主口径集合要能把它扣掉，
  // 但**只扣「全部命中都在 .pg-sub 里」的那一档** —— 别的元素掉到 12.3 仍然算多出一档。
  const subFontMap = new Map();
  const bump = (map, fsz, el) => {
    if (!map.has(fsz)) map.set(fsz, { count: 0, samples: [] });
    const rec = map.get(fsz);
    rec.count += 1;
    if (rec.samples.length < 3) rec.samples.push(sig(el) + ' 「' + el.textContent.trim().slice(0, 12) + '」');
  };
  if (pageRoot) {
    const all = [pageRoot].concat(Array.from(pageRoot.querySelectorAll('*')));
    for (const el of all) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const box = el.getBoundingClientRect();
      if (!(box.width > 0 && box.height > 0)) continue;
      const own = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim());
      if (!own) continue;
      const fsz = r2(parseFloat(cs.fontSize));
      bump(fontMap, fsz, el);
      if (panel && panel.contains(el)) bump(panelFontMap, fsz, el);
      if (el.closest('.pg-sub') === el) bump(subFontMap, fsz, el);
    }
  }
  const pick = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { sel: sel, fontSize: r2(parseFloat(cs.fontSize)), text: (el.textContent || '').trim().slice(0, 24) };
  };

  // ---- V2 按钮 ----
  const buttons = Array.from(document.querySelectorAll('button')).filter((b) => /(^|\s)btn(-|\s|$)/.test(cls(b)));
  const btnRows = buttons.map((b) => ({
    sig: sig(b),
    inPanel: !!(panel && panel.contains(b)),
    h: r1(b.getBoundingClientRect().height),
    w: r1(b.getBoundingClientRect().width),
    text: (b.textContent || '').trim().slice(0, 14),
    isSm: /(^|\s)btn-sm(\s|$)/.test(cls(b)),
  }));

  // ---- V3 SVG 尺寸分布（全文档，与方案 §2.4 基线同口径） ----
  const svgMap = new Map();
  for (const s of Array.from(document.querySelectorAll('svg'))) {
    const bx = s.getBoundingClientRect();
    if (!(bx.width > 0 && bx.height > 0)) continue;
    const key = r1(bx.width) + 'x' + r1(bx.height);
    if (!svgMap.has(key)) svgMap.set(key, { count: 0, samples: [] });
    const rec = svgMap.get(key);
    rec.count += 1;
    if (rec.samples.length < 4) rec.samples.push(sig(s) + ' in ' + (s.parentElement ? sig(s.parentElement) : '?') + ' attr=' + s.getAttribute('width') + 'x' + s.getAttribute('height'));
  }

  // ---- V4 按钮配色：base 读 computed；hover 把样式表里真实的 :hover 声明体克隆成临时规则，让浏览器算 ----
  // ⚠️ 必须先关掉过渡：.btn 带 transition，改完样式立刻读 computed 会拿到过渡中间值
  //    （实测返回 oklab(...)，无法还原成 rgb），这是踩过的坑。
  const noTrans = document.createElement('style');
  noTrans.textContent = '*{transition:none!important;animation:none!important}';
  document.head.appendChild(noTrans);
  const primaryRules = [];
  const hoverCands = [];
  const target = document.querySelector('.btn-primary');
  // 注意：Chromium 的 CSSStyleRule 也带一个**空的** cssRules（CSS Nesting 的产物），
  // 所以不能写成 "如果 r.cssRules 就递归并 continue" —— 那样每条普通规则都会被跳过（实测踩过）。
  const walkRules = (rules) => {
    for (const r of Array.from(rules || [])) {
      if (r.selectorText && r.style && r.selectorText.indexOf('.btn-primary') >= 0) {
        primaryRules.push({ sel: r.selectorText, css: r.style.cssText });
        if (r.selectorText.indexOf(':hover') >= 0 && target) {
          const st = document.createElement('style');
          st.textContent = r.selectorText.replace(/:hover/g, '') + '{' + r.style.cssText + '}';
          document.head.appendChild(st);
          const cs = getComputedStyle(target);
          hoverCands.push({ sel: r.selectorText, css: r.style.cssText, backgroundColor: toRgb(cs.backgroundColor), color: toRgb(cs.color) });
          st.remove();
        }
      }
      if (r.cssRules && r.cssRules.length) walkRules(r.cssRules);
    }
  };
  for (const sh of Array.from(document.styleSheets)) {
    try { walkRules(sh.cssRules); } catch (e) { /* 跨域样式表忽略 */ }
  }
  const primaryBase = target ? (() => {
    const cs = getComputedStyle(target);
    const bg = toRgb(cs.backgroundColor);
    const fg = toRgb(cs.color);
    return { sig: sig(target), text: (target.textContent || '').trim().slice(0, 14), backgroundColor: bg, color: fg, hex: toHex(bg), fgHex: toHex(fg) };
  })() : null;

  // ---- V5 id 级特异性副作用：面板内所有 input/textarea/select ----
  const controls = Array.from(document.querySelectorAll('#codetools-panel-pom input, #codetools-panel-pom textarea, #codetools-panel-pom select'))
    .map((el) => {
      const cs = getComputedStyle(el);
      return { sig: sig(el), fontSize: r2(parseFloat(cs.fontSize)), value: String(el.value || '').slice(0, 12), w: r1(el.getBoundingClientRect().width) };
    });

  const html = document.documentElement;
  return JSON.stringify({
    theme: html.getAttribute('data-theme'),
    accent: html.getAttribute('data-accent'),
    density: html.getAttribute('data-density'),
    panelFound: !!panel,
    fontScope: pageRoot ? sig(pageRoot) + (pageRoot === panel ? '（无 .pg 祖先，退回面板）' : '') : '未找到',
    fonts: Array.from(fontMap).map((kv) => ({ size: Number(kv[0]), count: kv[1].count, samples: kv[1].samples })).sort((a, b) => a.size - b.size),
    panelFonts: Array.from(panelFontMap).map((kv) => ({ size: Number(kv[0]), count: kv[1].count, samples: kv[1].samples })).sort((a, b) => a.size - b.size),
    subFonts: Array.from(subFontMap).map((kv) => ({ size: Number(kv[0]), count: kv[1].count, samples: kv[1].samples })).sort((a, b) => a.size - b.size),
    headers: ['.pg-title', '.pg-sub', '#codetools-panel-pom .pnl-title', '#codetools-panel-pom .tbl', '#codetools-panel-pom .text-sm'].map(pick).filter(Boolean),
    buttons: btnRows,
    svgs: Object.fromEntries(Array.from(svgMap)),
    primaryBase: primaryBase,
    primaryRules: primaryRules,
    primaryHover: hoverCands,
    controls: controls,
  });
})()`;

/** 造变体快照：只改 <html> 上的三个属性。 */
function makeVariant(srcHtml, theme, accent, density) {
  const file = path.join(os.tmpdir(), `pm-el140-style-${theme}-${accent}-${density}-${process.pid}.html`);
  let html = fs.readFileSync(srcHtml, 'utf8');
  html = html.replace(/(<html\b[^>]*?)\bdata-theme="[^"]*"/, `$1data-theme="${theme}"`);
  html = html.replace(/(<html\b[^>]*?)\bdata-accent="[^"]*"/, `$1data-accent="${accent}"`);
  html = html.replace(/(<html\b[^>]*?)\bdata-density="[^"]*"/, `$1data-density="${density}"`);
  fs.writeFileSync(file, html, 'utf8');
  return file;
}

const EXPECT_FONTS = [11.5, 12.5, 13.5, 15, 18];
const EXPECT_SVG = { '13x13': 28, '14x14': 2, '11x11': 3, '16x16': 17 };
const EXPECT_BTN_H = { standard: 34, compact: 28, cozy: 40 };
const near = (a, b, tol) => Math.abs(a - b) <= (tol === undefined ? 0.06 : tol);
const hexOfRgb = (v) => {
  const m = String(v || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  return m ? '#' + [1, 2, 3].map((i) => Number(m[i]).toString(16).padStart(2, '0')).join('') : '';
};

(async () => {
  if (!fs.existsSync(SNAPSHOT)) {
    console.error(`✗ 缺快照 ${path.relative(ROOT, SNAPSHOT)}：先跑 node scripts/ui-el-steps-panels.js`);
    process.exit(2);
  }
  const preset = resolvePreset();
  const core = await import(pathToFileURL(path.join(preset, 'lib', 'ui-probe-core.mjs')).href);

  const results = [];
  const log = (...a) => { if (!JSON_ONLY) console.log(...a); };
  const check = (id, name, ok, detail) => {
    results.push({ id, name, ok, detail });
    log(`${ok ? '✓' : '✗'} ${id} ${name}${detail ? '  → ' + detail : ''}`);
  };

  log(`采集器：${preset}`);
  log(`快照：${path.relative(ROOT, SNAPSHOT)}  视口：${VIEWPORT.width}x${VIEWPORT.height}`);
  log('');

  const probe = async (theme, accent, density) => {
    const f = makeVariant(SNAPSHOT, theme, accent, density);
    const s = await core.probePage({ url: pathToFileURL(f).href, viewport: VIEWPORT, collectExpression: COLLECT });
    fs.unlinkSync(f);
    return s;
  };

  // ================= dark + teal + standard =================
  const s1 = await probe('dark', 'teal', 'standard');
  log('=== [V1-V3] dark + teal + standard ===');
  log(`html 属性实测：theme=${s1.theme} accent=${s1.accent} density=${s1.density}  panelFound=${s1.panelFound}  字号口径=${s1.fontScope}`);

  const fonts = s1.fonts.map((f) => f.size);
  log(`  字号（有直接文字的元素）实际集合：{${fonts.join(', ')}}`);
  for (const f of s1.fonts) log(`    ${f.size}px × ${f.count}  例：${f.samples.slice(0, 2).join(' ｜ ')}`);
  // 登记例外（V1c：.pg-sub = 12.3px）从「多出」里扣除，但**只扣全部命中都在 .pg-sub 里的档**；
  // 别的元素掉到 12.3（比如按钮吃了 12.3）仍然算多出一档。
  const subFonts = s1.subFonts || [];
  const exemptSub = (size) => {
    const all = (s1.fonts.find((f) => near(f.size, size)) || { count: 0 }).count;
    const sub = (subFonts.find((f) => near(f.size, size)) || { count: 0 }).count;
    return all > 0 && sub >= all;
  };
  const fontExtra = fonts.filter((v) => !EXPECT_FONTS.some((e) => near(e, v)) && !exemptSub(v));
  const exempted = fonts.filter((v) => !EXPECT_FONTS.some((e) => near(e, v)) && exemptSub(v));
  if (exempted.length) log(`  已扣登记例外（V1c .pg-sub）：{${exempted.map((v) => v + 'px').join(', ')}}`);
  const fontMissing = EXPECT_FONTS.filter((e) => !fonts.some((v) => near(e, v)));
  check('V1a', '元素库页子树（.pg）字号集合 = {11.5, 12.5, 13.5, 15, 18}（V1c 的 .pg-sub 已按登记例外扣除）', fontExtra.length === 0 && fontMissing.length === 0,
    fontExtra.length ? `多出 ${fontExtra.map((v) => v + 'px').join(',')}` : fontMissing.length ? `缺少 ${fontMissing.join(',')}` : '逐项一致');
  // 面板子树内不许有 UA 默认档（13.33 / 16 之类）：这才是「25 档 → 5 档」真正要守的那一半。
  const pFonts = s1.panelFonts.map((f) => f.size);
  const pBad = pFonts.filter((v) => ![11.5, 12.5, 13.5, 15].some((e) => near(e, v)));
  log(`  面板子树（#codetools-panel-pom）字号集合：{${pFonts.join(', ')}}`);
  check('V1a2', '面板子树字号 ⊆ {11.5, 12.5, 13.5, 15}（无 UA 默认档）', pBad.length === 0,
    pBad.length ? `多出 ${pBad.map((v) => v + 'px').join(',')}（明细：${s1.panelFonts.filter((f) => pBad.some((b) => near(b, f.size))).map((f) => f.size + 'px×' + f.count + ' ' + f.samples[0]).join('；')}）` : '逐项一致');
  const tTitle = s1.headers.find((h) => h.sel === '.pg-title');
  const tSub = s1.headers.find((h) => h.sel === '.pg-sub');
  check('V1b', '.pg-title = 18px', !!tTitle && near(tTitle.fontSize, 18), tTitle ? `${tTitle.fontSize}px` : '未找到');
  check('V1c', '.pg-sub = 12.3px（登记例外，不算红）', !!tSub && near(tSub.fontSize, 12.3), tSub ? `${tSub.fontSize}px` : '未找到');

  const heights = Array.from(new Set(s1.buttons.map((b) => b.h))).sort((a, b) => a - b);
  const sm = s1.buttons.filter((b) => b.isSm);
  const lg = s1.buttons.filter((b) => !b.isSm);
  const smMin = sm.length ? Math.min.apply(null, sm.map((b) => b.h)) : null;
  const lgMin = lg.length ? Math.min.apply(null, lg.map((b) => b.h)) : null;
  log(`  按钮 ${s1.buttons.length} 个（.btn-sm ${sm.length} / 非 sm ${lg.length}），高度去重 = {${heights.join(', ')}}`);
  for (const b of s1.buttons) log(`    h=${b.h} w=${b.w}  ${b.sig}  「${b.text}」`);
  check('V2a', 'standard：button.btn* 高度去重 = {34}', heights.length === 1 && near(heights[0], EXPECT_BTN_H.standard, 0.6),
    `实测 {${heights.join(', ')}}`);
  const smPair = sm.length > 0 && lg.length > 0;
  check('V2b', '.btn-sm 不比 .btn 矮', !smPair || smMin >= lgMin - 0.6,
    smPair ? `.btn 最小 ${lgMin} / .btn-sm 最小 ${smMin}` : `页面上没有分两类（.btn-sm ${sm.length} / 非 sm ${lg.length}），高度同一档 {${heights.join(', ')}}`);

  const svgKeys = Array.from(new Set(Object.keys(s1.svgs).concat(Object.keys(EXPECT_SVG)))).sort();
  const svgBad = svgKeys.filter((k) => (s1.svgs[k] ? s1.svgs[k].count : 0) !== (EXPECT_SVG[k] || 0));
  log(`  SVG 尺寸分布实测：${svgKeys.map((k) => `${k}:${s1.svgs[k] ? s1.svgs[k].count : 0}`).join('  ')}`);
  for (const k of svgBad) {
    log(`    ✗ ${k} 期望 ${EXPECT_SVG[k] || 0} 实测 ${s1.svgs[k] ? s1.svgs[k].count : 0}`);
    if (s1.svgs[k]) for (const sp of s1.svgs[k].samples) log(`        ${sp}`);
  }
  check('V3', 'SVG rect 分布 = {13x13:28, 14x14:2, 11x11:3, 16x16:17}', svgBad.length === 0,
    svgBad.length ? svgBad.map((k) => `${k} 期望 ${EXPECT_SVG[k] || 0} 实测 ${s1.svgs[k] ? s1.svgs[k].count : 0}`).join('；') : '逐项一致');

  log('');
  log('=== [V4] .btn-primary 配色 ===');
  log(`  base：${s1.primaryBase ? s1.primaryBase.hex + ' / 文字 ' + s1.primaryBase.fgHex + '  「' + s1.primaryBase.text + '」' : '页面上没有 .btn-primary'}`);
  for (const r of s1.primaryRules) log(`  规则 ${r.sel}  { ${r.css} }`);
  for (const h of s1.primaryHover) log(`  hover(${h.sel}) → ${hexOfRgb(h.backgroundColor)} / 文字 ${hexOfRgb(h.color)}`);

  // ================= compact / cozy =================
  log('');
  log('=== [V2] 密度档按钮高度 ===');
  for (const density of ['compact', 'cozy']) {
    const sv = await probe('dark', 'teal', density);
    const hs = Array.from(new Set(sv.buttons.map((b) => b.h))).sort((a, b) => a - b);
    const smH = sv.buttons.filter((b) => b.isSm).map((b) => b.h);
    const lgH = sv.buttons.filter((b) => !b.isSm).map((b) => b.h);
    check(`V2c-${density}`, `${density} 密度下 button.btn* 高度去重 = {${EXPECT_BTN_H[density]}}`,
      hs.length === 1 && near(hs[0], EXPECT_BTN_H[density], 0.6),
      `实测 {${hs.join(', ')}}（.btn ${lgH.length ? Math.min.apply(null, lgH) : '-'} / .btn-sm ${smH.length ? Math.min.apply(null, smH) : '-'}）`);
  }

  // ================= dark + amber =================
  log('');
  log('=== [V4] dark + amber ===');
  const sA = await probe('dark', 'amber', 'standard');
  log(`  base：${sA.primaryBase ? sA.primaryBase.hex + ' / 文字 ' + sA.primaryBase.fgHex : '无'}`);
  for (const r of sA.primaryRules) log(`  规则 ${r.sel}  { ${r.css} }`);
  for (const h of sA.primaryHover) log(`  hover(${h.sel}) → ${hexOfRgb(h.backgroundColor)} / 文字 ${hexOfRgb(h.color)}`);
  const amberDecl = sA.primaryRules.map((r) => r.css).join(' ');
  check('V4b', 'dark+amber base #b8790d + 文字 #1a1206（74%/86% 保持）',
    !!sA.primaryBase && sA.primaryBase.hex === '#b8790d' && sA.primaryBase.fgHex === '#1a1206' && /74%/.test(amberDecl) && /86%/.test(amberDecl),
    `底色 ${sA.primaryBase ? sA.primaryBase.hex : '无'} / 文字 ${sA.primaryBase ? sA.primaryBase.fgHex : '无'} / 74%${/74%/.test(amberDecl) ? '✓' : '✗'} 86%${/86%/.test(amberDecl) ? '✓' : '✗'}`);

  // ================= data-accent='image' =================
  log('');
  log("=== [V4] data-accent='image' ===");
  const sI = await probe('dark', 'image', 'standard');
  log(`  base：${sI.primaryBase ? sI.primaryBase.hex + ' / 文字 ' + sI.primaryBase.fgHex : '无'}`);
  for (const r of sI.primaryRules) log(`  规则 ${r.sel}  { ${r.css} }`);
  for (const h of sI.primaryHover) log(`  hover(${h.sel}) → ${hexOfRgb(h.backgroundColor)} / 文字 ${hexOfRgb(h.color)}`);
  const imgDecl = sI.primaryRules.map((r) => r.css).join(' ');
  check('V4c', "data-accent='image' 下 55% 混合 + 文字 #ffffff",
    /55%/.test(imgDecl) && !!sI.primaryBase && sI.primaryBase.fgHex === '#ffffff',
    `55%${/55%/.test(imgDecl) ? '✓' : '✗'}；文字 ${sI.primaryBase ? sI.primaryBase.fgHex : '无'}；底色 ${sI.primaryBase ? sI.primaryBase.hex : '无'}（无采样图时 --accent 走默认值，底色仅供参照）`);

  // teal 断言（口径冲突见 docs/回归-元素库-1.40.md：任务书写 hover #3a7370，方案 §5.4 写 #386d6b）
  // 取「声明里含 66% 的那条 hover 规则」的计算值 —— 最后一条不适用（image 例外在 teal 下不命中）。
  const tealHover = s1.primaryHover.filter((h) => /66%/.test(h.css)).pop() || null;
  const tealHoverHex = tealHover ? hexOfRgb(tealHover.backgroundColor) : '';
  const tealDecl = s1.primaryRules.map((r) => r.css).join(' ');
  check('V4a', 'dark+teal base #356766（62%）/ hover 走 66% 且与 base 有可见差',
    !!s1.primaryBase && s1.primaryBase.hex === '#356766' && /62%/.test(tealDecl) && /66%/.test(tealDecl) && !!tealHoverHex && tealHoverHex !== s1.primaryBase.hex,
    `base ${s1.primaryBase ? s1.primaryBase.hex : '无'} / hover ${tealHoverHex || '无'}；62%${/62%/.test(tealDecl) ? '✓' : '✗'} 66%${/66%/.test(tealDecl) ? '✓' : '✗'}`);

  // ================= V5 =================
  log('');
  log('=== [V5] #codetools-panel-pom :where(input,textarea,select) 副作用扫描 ===');
  const ctrlFonts = {};
  for (const c of s1.controls) ctrlFonts[c.fontSize] = (ctrlFonts[c.fontSize] || 0) + 1;
  log(`  面板内 input/textarea/select 共 ${s1.controls.length} 个，字号分布：${Object.keys(ctrlFonts).map((k) => k + 'px×' + ctrlFonts[k]).join('  ')}`);
  for (const c of s1.controls) log(`    ${c.fontSize}px  ${c.sig}  w=${c.w}${c.value ? '  value=「' + c.value + '」' : ''}`);
  const suspicious = s1.controls.filter((c) => /mono|shot|filter|search|code/.test(c.sig));
  check('V5', '元素表输入框没有被 id 级规则一律拉到 12.5（mono/搜索类不被误伤）', suspicious.length === 0,
    suspicious.length ? `可疑 ${suspicious.length} 条：${suspicious.map((c) => c.sig + '/' + c.fontSize + 'px').join('；')}` : '未发现（明细见上）');

  log('');
  const bad = results.filter((r) => !r.ok);
  log(`汇总：${results.length - bad.length} ✓ / ${bad.length} ✗`);
  if (JSON_ONLY) console.log(JSON.stringify({ viewport: VIEWPORT, results, raw: { teal: s1, amber: sA, image: sI } }, null, 2));
  process.exit(bad.length === 0 ? 0 : 1);
})().catch((e) => {
  console.error('✗ 采集失败：' + (e && e.message ? e.message : e));
  process.exit(2);
});
