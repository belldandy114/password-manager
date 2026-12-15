'use strict';
/**
 * 拼接样式片段 → src/styles/redesign.css
 *
 * 背景：redesign.css 曾经是 10,691 行的单文件，新增样式全往末尾堆。
 * 2026-12 按「原顺序、原字节」切成 src/styles/redesign/*.css 片段，
 * 聚合文件重新生成后与切片前**逐字节一致**（级联结果零变化），
 * 既有门禁（check-css-dup / css-cascade-audit / check-debt-budget / ui-glass-opaque-scan）
 * 继续读聚合文件，不用改口径。
 *
 * 顺序即加载顺序：01 → 08 → 99，后面的覆盖前面的。
 *   · 改样式：改对应片段，然后 `npm run build:styles`（`npm run dev:renderer` / `build:renderer` 会自动先拼）
 *   · 新增样式：一律追加到 99-additions.css 末尾（最后加载，才不会被旧规则压回去）
 *   · 忘了重拼：`npm run check` 里的 `--check` 会拦住（聚合文件与片段不一致即失败）
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'src', 'styles', 'redesign');
const OUT = path.join(ROOT, 'src', 'styles', 'redesign.css');

/** 片段顺序 = 级联顺序。新增片段必须登记在这里，并同步 src/styles/redesign/README.md */
const ORDER = [
  '01-base.css',
  '02-controls-and-matrix.css',
  '03-focus-settings-pin.css',
  '04-zentao-accounts.css',
  '05-tools-fixes-1.24.css',
  '06-shell-pages.css',
  '07-motion-bg-glass.css',
  '08-late-fixes.css',
  '99-additions.css',
];

/** 纯函数：按 ORDER 拼出聚合文本，不写盘（--check 与测试共用） */
function compose() {
  const missing = ORDER.filter((f) => !fs.existsSync(path.join(SRC_DIR, f)));
  if (missing.length) return { text: '', missing };
  const text = ORDER.map((f) => fs.readFileSync(path.join(SRC_DIR, f), 'utf8')).join('');
  return { text, missing: [] };
}

function build() {
  const { text, missing } = compose();
  if (missing.length) {
    console.error(`[build:styles] 缺少片段：${missing.join(', ')}（检查 src/styles/redesign/）`);
    process.exitCode = 1;
    return '';
  }
  // 内容没变就不写盘：避免无谓改 mtime / 触发 HMR 与「产物不旧于源码」类护栏误报
  let prev = '';
  try { prev = fs.readFileSync(OUT, 'utf8'); } catch { prev = ''; }
  if (prev === text) return '';
  fs.writeFileSync(OUT, text, 'utf8');
  return text;
}

if (require.main === module) {
  const checkOnly = process.argv.includes('--check');
  const { text, missing } = compose();
  if (missing.length) {
    console.error(`✗ 缺少样式片段：${missing.join(', ')}（检查 src/styles/redesign/）`);
    process.exit(1);
  }
  if (checkOnly) {
    let current = '';
    try { current = fs.readFileSync(OUT, 'utf8'); } catch { current = ''; }
    if (current !== text) {
      console.error('✗ src/styles/redesign.css 与片段不一致：改完片段后请跑 npm run build:styles（不要直接改聚合文件）');
      process.exit(1);
    }
    console.log(`✓ 样式聚合一致（${ORDER.length} 个片段 / ${text.split(/\r?\n/).length - 1} 行）`);
    process.exit(0);
  }
  const changed = build();
  if (changed) {
    console.log(`[build:styles] src/styles/redesign.css 已重拼：${ORDER.length} 个片段 / ${changed.split(/\r?\n/).length - 1} 行`);
  } else {
    console.log('[build:styles] 无变化，跳过写盘');
  }
}

module.exports = { build, compose, ORDER, SRC_DIR, OUT };
