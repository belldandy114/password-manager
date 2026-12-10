#!/usr/bin/env node
/**
 * check-asar.js —— 打包产物「进包清单」校验（借鉴清单 B2）
 *
 * 为什么需要它：`build.files` 是一份**声明**，而 asar 里到底是哪些文件只有打开才知道。
 * 历史上真出过两类事故，光看构建成功是发现不了的：
 *   · asar 里是旧 CSS（dist 重建了但打包读到旧产物）→ 界面样式停在上一版；
 *   · dist 累积到 860 个文件 / 46 MB 全进了 asar（`dist/` 不清理的后果）。
 * 所以这里不只看「关键文件在不在」，还要**逐字节比对内容**、**文件集双向对齐**。
 *
 * 用法：
 *   node scripts/check-asar.js                 # 默认查 release/win-unpacked/resources/app.asar
 *   node scripts/check-asar.js --asar <path>    # 指定 asar（CI 上路径可能不同）
 *   node scripts/check-asar.js --list           # 只打印清单概况
 *
 * 退出码：0 全通过；1 有任一条不通过（并逐条打印原因）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * `--root` 可覆盖「源码根」：默认是仓库根。
 * 自测（`src/utils/__tests__/checkAsar.test.ts`）用它在一秒钟内搭一个迷你仓库验证
 * 「该绿的绿、该红的具体红」，不必真的打一次 100 MB 的包。
 */
const ROOT = argOf('root')
  ? path.resolve(argOf('root'))
  : path.resolve(__dirname, '..');
const DEFAULT_ASAR = path.join(ROOT, 'release', 'win-unpacked', 'resources', 'app.asar');

/** 必须在包里的文件（少一个就是发出去的包跑不起来 / 界面是旧的） */
const CRITICAL = [
  'package.json',
  'electron/main.js',
  'electron/preload.js',
  'dist/index.html',
];

/**
 * 必须与源码**逐字节一致**的文件（这几份错位等于「发的是旧版本」）。
 *
 * 注意 `package.json` **不**在此列：electron-builder 会重写它（只留 name/version/main/
 * dependencies 等运行时字段，去掉 scripts/devDependencies/build）。对它的断言是
 * 「语义一致」——见下面 ⑤，比逐字节严格得多地覆盖了真正会出事的那几项。
 */
const HASHED = ['electron/main.js', 'electron/preload.js', 'dist/index.html'];

/**
 * 不许进包的目录：源码与构建脚本对运行没意义，进去只会让包变大、还会泄露内部路径。
 * 注意 `dist/` 与 `electron/` 是**该在**包里的，不在此列。
 */
const FORBIDDEN_DIRS = ['src', 'scripts', 'docs', '.asar-stage', 'notes'];

function argOf(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : '';
}

/** asar 的条目是反斜杠开头（`\electron\main.js`）：统一成 `electron/main.js` */
function normalize(entry) {
  return String(entry).replace(/\\/g, '/').replace(/^\/+/, '');
}

/** 递归列出目录下的文件（相对 root，POSIX 分隔符） */
function walk(dir, base = dir, out = []) {
  let list = [];
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of list) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, base, out);
    else if (e.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * `build.files` 的正模式 → 断言函数。
 *
 * 只支持仓库里真实用到的三种写法（多一条就用不上、还会误报）：
 *   `a/**\/*`  → 该目录下至少有一个条目
 *   `a/b.*`    → 按扩展名/通配符匹配条目数 ≥ 1
 *   字面量路径 → 必须精确存在
 */
function matcherOf(pattern) {
  const p = String(pattern).replace(/\\/g, '/');
  if (p.includes('/**/*')) {
    const prefix = p.slice(0, p.indexOf('/**/*'));
    return { desc: `${prefix}/ 下至少 1 个文件`, test: (all) => all.some((e) => e.startsWith(`${prefix}/`)) };
  }
  if (p.includes('*')) {
    const re = new RegExp(`^${p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
    return { desc: `${p} 至少 1 个文件`, test: (all) => all.some((e) => re.test(e)) };
  }
  return { desc: `${p} 必须在包里`, test: (all) => all.includes(p) };
}

function main() {
  const asarPath = argOf('asar') || process.env.PM_ASAR_PATH || DEFAULT_ASAR;
  const listOnly = process.argv.includes('--list');

  if (!fs.existsSync(asarPath)) {
    console.error(`✗ 找不到 asar：${asarPath}`);
    console.error('  先打包（npm run pack / npm run dist），或用 --asar 指定路径');
    return 1;
  }

  const asar = require('@electron/asar');
  const all = asar.listPackage(asarPath).map(normalize);
  const files = new Set(all.filter((e) => !isDirEntry(e, asarPath, all)));

  if (listOnly) {
    console.log(`asar：${asarPath}`);
    console.log(`  条目 ${all.length} 个（文件 ${files.size} 个）`);
    for (const d of ['dist/', 'electron/', 'node_modules/']) {
      console.log(`  ${d} ${[...files].filter((f) => f.startsWith(d)).length} 个`);
    }
    return 0;
  }

  const problems = [];
  const ok = [];
  const fail = (msg) => problems.push(msg);

  // ① 关键文件必须在
  const missing = CRITICAL.filter((f) => !files.has(f));
  if (missing.length) fail(`关键文件缺失：${missing.join('、')}`);
  else ok.push(`关键文件齐全（${CRITICAL.length} 个）`);

  // ② electron/ 下每个 .js 源文件都必须在包里（防「新加的 IPC 模块忘了进包」）
  const electronSrc = walk(path.join(ROOT, 'electron')).filter((f) => f.endsWith('.js'));
  const absent = electronSrc.filter((f) => !files.has(`electron/${f}`));
  if (absent.length) fail(`electron/ 有 ${absent.length} 个 .js 没进包：${absent.slice(0, 5).join('、')}`);
  else ok.push(`electron/ 源文件全部进包（${electronSrc.length} 个）`);

  // ③ dist 与包内**双向对齐**（多一个 = asar 是旧的；少一个 = 界面会 404）
  const distFiles = walk(path.join(ROOT, 'dist')).map((f) => `dist/${f}`);
  const packedDist = [...files].filter((f) => f.startsWith('dist/'));
  const distMissing = distFiles.filter((f) => !files.has(f));
  const distExtra = packedDist.filter((f) => !distFiles.includes(f));
  if (distMissing.length) fail(`dist 有 ${distMissing.length} 个文件没进包：${distMissing.slice(0, 5).join('、')}`);
  if (distExtra.length) fail(`asar 里有 ${distExtra.length} 个 dist 文件磁盘上已不存在（旧产物）：${distExtra.slice(0, 5).join('、')}`);
  if (!distMissing.length && !distExtra.length) ok.push(`dist 与包内一一对应（${distFiles.length} 个文件）`);

  // ④ 关键文件内容逐字节一致（防「打了旧产物」——只看文件名看不出来）
  for (const rel of HASHED) {
    if (!files.has(rel)) continue; // ① 已经报过
    try {
      const inAsar = asar.extractFile(asarPath, rel);
      const onDisk = fs.readFileSync(path.join(ROOT, rel));
      if (sha256(inAsar) !== sha256(onDisk)) fail(`${rel} 与源码不一致（asar 里是旧产物）`);
    } catch (e) {
      fail(`${rel} 读取失败：${e.message}`);
    }
  }
  if (!problems.some((p) => p.includes('旧产物'))) ok.push(`关键文件内容与源码一致（${HASHED.length} 个）`);

  // ⑤ 包内 package.json 的语义一致：版本漂移 = 发错版本；依赖漂移 = 运行时缺包
  try {
    const packed = JSON.parse(asar.extractFile(asarPath, 'package.json').toString('utf8'));
    const src = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    for (const key of ['name', 'version', 'main', 'productName']) {
      if (String(packed[key] || '') !== String(src[key] || '')) {
        fail(`包内 package.json 的 ${key} 与源码不一致：${packed[key]} ≠ ${src[key]}`);
      }
    }
    const pd = JSON.stringify(packed.dependencies || {});
    const sd = JSON.stringify(src.dependencies || {});
    if (pd !== sd) fail('包内 package.json 的 dependencies 与源码不一致（运行时可能缺包）');
    if (!problems.some((p) => p.includes('package.json'))) ok.push('包内 package.json 语义一致（name/version/main/productName/dependencies）');
  } catch (e) {
    fail(`包内 package.json 解析失败：${e.message}`);
  }

  // ⑤ 不该进包的东西
  const forbidden = [...files].filter((f) => {
    const top = f.split('/')[0];
    if (FORBIDDEN_DIRS.includes(top)) return true;
    // .ts / .map 只在自家代码里禁止：node_modules 里有些包自带 .map，那不是我们能控的
    if (top !== 'node_modules' && /\.(ts|map|tmp)$/i.test(f)) return true;
    return f.includes('.asar-stage/');
  });
  if (forbidden.length) fail(`不该进包的还有 ${forbidden.length} 个：${forbidden.slice(0, 5).join('、')}`);
  else ok.push('无源码 / 构建脚本 / .map 等不该进包的内容');

  // ⑥ build.files 清单驱动：声明了却一个都没进 = 清单写错或目录被清空
  let build = {};
  try {
    build = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).build || {};
  } catch { /* 上面 ① 会报 package.json 缺失 */ }
  const positives = (Array.isArray(build.files) ? build.files : []).filter((p) => !String(p).startsWith('!'));
  for (const p of positives) {
    const m = matcherOf(p);
    if (!m.test(all)) fail(`build.files 里的「${p}」一个文件都没进包`);
  }
  if (positives.length) ok.push(`build.files 清单逐项命中（${positives.length} 条正模式）`);

  console.log(`asar：${asarPath}`);
  console.log(`  条目 ${all.length} 个 / 文件 ${files.size} 个\n`);
  for (const line of ok) console.log(`✓ ${line}`);
  if (problems.length) {
    for (const line of problems) console.log(`✗ ${line}`);
    console.log(`\n进包清单校验未通过（${problems.length} 项）`);
    return 1;
  }
  console.log('\n进包清单校验通过');
  return 0;
}

/**
 * `listPackage` 的目录条目没有扩展名也没有内容；用 statFile 判断太慢（5754 条），
 * 这里走一个便宜判定：同名条目下存在 `dir/xxx` 就说明它其实是目录。
 */
function isDirEntry(entry, _asarPath, all) {
  if (!entry) return true;
  // 用前缀集合判断（只建一次，O(n)）
  if (!isDirEntry.cache || isDirEntry.cacheFor !== all) {
    const set = new Set();
    for (const e of all) {
      const cut = e.lastIndexOf('/');
      while (cut > 0) {
        set.add(e.slice(0, cut));
        break;
      }
    }
    isDirEntry.cache = set;
    isDirEntry.cacheFor = all;
  }
  return isDirEntry.cache.has(entry);
}

process.exit(main());
