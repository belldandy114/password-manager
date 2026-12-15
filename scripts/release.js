'use strict';

/**
 * 一键发布（A1）。
 *
 * 这个脚本把我之前手工做的 8 步固定下来，减少「漏一步」的风险：
 *   1. 升版本（package.json + lock）
 *   2. 构建（npm run dist，内置类型检查 + 单测门禁）
 *   3. 打包版回归（冒烟 / r9 / r10 / 启动 / CSV / 完整性 / IPC 契约）
 *   4. 改英文资产名（GitHub 会把中文名改写）
 *   5. 提交 + 推送
 *   6. 建 Release（--latest，用本地 notes）
 *   7. 等 tag 触发的 CI 跑完
 *   8. 核对附件与 latest（兼容旧 CI：删掉它多传的 Setup.x.y.z.exe、用本地 notes 覆盖模板说明）
 *
 * 用法：
 *   node scripts/release.js 1.9.0            # 指定版本
 *   node scripts/release.js patch            # 在现有版本上 +1（1.8.0 → 1.9.0? 不，patch 是 1.8.1）
 *   node scripts/release.js 1.9.0 --dry-run  # 只打印计划
 *   node scripts/release.js 1.9.0 --skip-tests   # 跳过回归（仅排查构建问题时用）
 *
 * 前置：release-notes-<version>.md 必须已存在（发布说明要人来写，脚本不编）。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync, execSync } = require('child_process');
// B5（借鉴清单 P0）：工作区 + 未推送提交两道闸，判定真源在纯函数里（可单测）
const { releaseGuard, pushGuard } = require('./lib/release-guards');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const skipTests = argv.includes('--skip-tests');
const versionArg = argv.find((a) => !a.startsWith('--'));

function sh(cmd, opts = {}) {
  return execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: opts.stdio || 'pipe', ...opts }).trim();
}

function shInherit(cmd) {
  execSync(cmd, { cwd: ROOT, stdio: 'inherit' });
}

/** 阻塞等待（不依赖 cmd 的 timeout：无终端环境下会报 Input redirection 而崩溃） */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin */ }
  }
}

function fail(msg) {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}

function step(n, title) {
  console.log(`\n──── ${n}. ${title}`);
}

function run(cmd, { optional = false, env: extraEnv } = {}) {
  if (dryRun) {
    console.log(`   [dry-run] ${cmd}`);
    return '';
  }
  try {
    return sh(cmd, extraEnv ? { env: { ...process.env, ...extraEnv } } : {});
  } catch (e) {
    if (optional) {
      console.log(`   ! 失败但继续：${e.message.split('\n')[0]}`);
      return '';
    }
    fail(`命令失败：${cmd}\n${e.stdout || ''}${e.stderr || ''}`);
  }
}

/**
 * 启动期回归的 GPU 受限回退（2026-12-15）。
 *
 * ui-startup-test.js 默认不加任何开关（正常机器行为不变）；受限环境 / CI 容器里 Chromium
 * 的 GPU 进程会 FATAL（0x80000003），脚本注释要求用 PM_ELECTRON_FLAGS="--no-sandbox --disable-gpu"。
 * 但**不能全局**给整条回归链加这个开关：r9/r10 依赖 CDP 取真实布局（getBoundingClientRect），
 * 禁用 GPU 会让它们的 DOM 求值大面积失败（实测 v4 那轮 r9 从 77/80 掉到几乎全红）。
 * 所以只对启动期回归做「先按默认跑，失败再带 GPU 开关重试一次」。
 */
function runStartupWithGpuFallback(cmd) {
  if (dryRun) { console.log(`   [dry-run] ${cmd}`); return; }
  try {
    sh(cmd);
    return;
  } catch (first) {
    console.log('   ! 启动期回归默认模式失败，重试一次并追加 --no-sandbox --disable-gpu（GPU 受限环境）');
    console.log('     ' + String(first.stdout || first.stderr || first.message || '').split('\n').filter(Boolean).slice(-2).join(' | '));
  }
  try {
    sh(cmd, { env: { ...process.env, PM_ELECTRON_FLAGS: '--no-sandbox --disable-gpu' } });
  } catch (second) {
    fail(`启动期回归两次都失败：${cmd}\n${second.stdout || ''}${second.stderr || ''}`);
  }
}

// ---------------- 0. 参数与前置检查 ----------------
const pkgRaw = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const productName = (pkgRaw.build && pkgRaw.build.productName) || pkgRaw.productName || '测试中台';
const current = pkgRaw.version;

function bumpPatch(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (!m) fail(`当前版本号不是 x.y.z：${v}`);
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

let next = versionArg || '';
if (next === 'patch') next = bumpPatch(current);
if (!/^\d+\.\d+\.\d+$/.test(next)) {
  fail(`请给出目标版本号（x.y.z / patch），收到：${versionArg || '(空)'}\n  当前版本：${current}`);
}
if (next === current) fail(`目标版本与当前一致：${next}`);

const notesFile = path.join(ROOT, `release-notes-${next}.md`);
if (!fs.existsSync(notesFile)) {
  fail(`缺少发布说明：release-notes-${next}.md（请先写好再发）`);
}
if (fs.readFileSync(notesFile, 'utf8').trim().length < 50) {
  fail('发布说明太短（< 50 字符），请写清楚改了什么');
}

console.log(`发布：${productName} ${current} → ${next}`);
console.log(`说明：${path.basename(notesFile)}`);
if (dryRun) console.log('模式：dry-run（只打印，不执行）');

// 工作区必须干净 + 不许有未推送提交（B5）
// 两句判定的真源在 scripts/lib/release-guards.js（纯函数，单测锁着），这里只负责取 git 的事实。
/**
 * `git rev-list --count origin/master..HEAD`：远端跟踪分支不存在时不是 0，而是「查不了」。
 *
 * ⚠️ 必须定义在模块作用域：发版前（第 0 步）与 push 之后（第 5 步）都要用。
 * 1.44.0 发版实况：原来它写在 `if (!dryRun) {}` 块内，第 5 步引用时抛
 * `ReferenceError: aheadOf is not defined` —— 而且**是在 push 成功之后**崩的，
 * 结果「代码推上去了、Release 没建」，只能手工补后三步。
 */
const aheadOf = (ref) => {
  try {
    return { ok: true, count: Number(sh(`git rev-list --count ${ref}..HEAD`)) || 0, list: sh(`git log ${ref}..HEAD --oneline`).slice(0, 2000) };
  } catch {
    return { ok: false, count: 0, list: '' };
  }
};

if (!dryRun) {
  const ahead = aheadOf('origin/master');
  const guard = releaseGuard({
    dirty: sh('git status --porcelain'),
    branch: sh('git rev-parse --abbrev-ref HEAD'),
    // 远端跟踪分支不存在（新克隆没 fetch / 没有 origin）→ 跳过这一条，只提示
    hasUpstream: ahead.ok,
    aheadCount: ahead.count,
    aheadList: ahead.list,
  });
  if (!ahead.ok) console.log('   ⚠ 取不到 origin/master（可能没 fetch）：跳过「推送已落地」核对');
  if (!guard.ok) {
    fail(`${guard.problems.map((p) => p.text).join('\n')}\n${guard.hint}`);
  }
  // 本地领先 origin/master 是**发版的正常状态**（本脚本自己 push）：不拦，但要留痕 ——
  // 这里打印的清单就是这一版实际会带上的内容，发完对不上账时唯一能查的东西。
  if (guard.include.count > 0) {
    console.log(`   · 本版将带上 ${guard.include.count} 个本地提交（push 后核对落地）：`);
    for (const line of guard.include.list.split('\n').filter(Boolean)) console.log(`     ${line}`);
  }
}

// ---------------- 1. 升版本 ----------------
step(1, '升版本号');
if (!dryRun) {
  const pj = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8').replace(`"version": "${current}"`, `"version": "${next}"`);
  fs.writeFileSync(path.join(ROOT, 'package.json'), pj);
}
run('npm install --package-lock-only --ignore-scripts');

// ---------------- 2. 构建 ----------------
step(2, '构建安装包（含类型检查 + 单测门禁）');
if (!dryRun) process.env.ELECTRON_BUILDER_CACHE = process.env.ELECTRON_BUILDER_CACHE || path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache');
if (dryRun) console.log('   [dry-run] npm run dist');
else shInherit('npm run dist');

// ---------------- 3. 打包版回归 ----------------
if (skipTests) {
  step(3, '打包版回归（已跳过）');
} else {
  step(3, '打包版回归');
  const suites = [
    ['冒烟', 'npm run smoke'],
    ['IPC 契约', 'npm run check:ipc'],
    ['完整性', 'npm run check:integrity'],
    // B3：门禁自测（造坏样本断言门禁会红）。放在这里而不是 preflight：
    // 本机首次 spawn 有一次性沙箱开销（实测 ~10s），发版跑一次足够，不必每次 push 都付。
    ['门禁自测', 'npm run check:selftest'],
    ['CSV 打包校验', 'node scripts/verify-packaged-csv.js'],
    ['综合回归 r9', 'node scripts/ui-round9-test.js'],
    ['压力测试 r10', 'node scripts/ui-round10-test.js'],
    ['启动期回归', 'node scripts/ui-startup-test.js'],
  ];
  for (const [name, cmd] of suites) {
    console.log(`   · ${name}`);
    if (name === '启动期回归') runStartupWithGpuFallback(cmd);
    else run(cmd);
  }
}

// ---------------- 4. 英文资产名 ----------------
step(4, '准备发布资产（英文名，避免 GitHub 改名）');
// 与 build-installer.js 保持同一套输出目录约定：默认 release，
// 需要绕开被系统句柄占住的旧目录时用 PM_RELEASE_DIR 指到实际产物所在处。
const OUT_DIR = path.join(ROOT, process.env.PM_RELEASE_DIR || 'release');
const installer = path.join(OUT_DIR, `${productName} Setup ${next}.exe`);
const asset = path.join(OUT_DIR, `PasswordManager-Setup-${next}.exe`);
if (dryRun) {
  console.log(`   [dry-run] copy ${path.basename(installer)} → ${path.basename(asset)}`);
} else {
  if (!fs.existsSync(installer)) fail(`没找到安装包：${installer}`);
  fs.copyFileSync(installer, asset);
  console.log(`   ${path.basename(asset)}  ${(fs.statSync(asset).size / 1024 / 1024).toFixed(1)} MB`);
}

// ---------------- 5. 提交 + 推送 ----------------
step(5, '提交并推送 master');
const msg = `chore: ${next}（${productName}）`;
run(`git add -A`);
run(`git commit -q -m "${msg}"`);
// push 一次失败多半是代理抖动（SSL_ERROR_SYSCALL），重试几次通常就过
// ⚠️ 这里必须自己判 dryRun：run() 会跳过，但 sh() 不会 —— 早先漏了这一层，
//    `--dry-run` 也会把 master 真推上去（1.24.22 发版时踩到）。
if (dryRun) {
  console.log('   [dry-run] git push origin master');
} else {
  let pushedOk = false;
  for (let i = 1; i <= 4; i++) {
    try {
      sh('git push origin master');
      pushedOk = true;
      console.log(`   已推送（第 ${i} 次）`);
      break;
    } catch (e) {
      const last = String(e.stderr || e.message || '').split('\n').filter(Boolean).pop() || '';
      console.log(`   第 ${i} 次推送失败：${last}`);
      if (i === 4) break;
      sleepSync(5000);
    }
  }
  if (!pushedOk) fail('推送失败（检查代理 http.proxy，公司网络常见 SSL_ERROR_SYSCALL）');

  // B5 后半：`git push` 返回 0 不等于远端真的更新了（推错远端 / 代理吃请求 / pre-push 被跳过）。
  // 建 tag 之前用「远端跟踪分支是否已包含 HEAD」核实一次 —— tag 指向远端不可达的提交，
  // Release 页面上的 zip 与源码就对不上，事后极难查。
  const landed = aheadOf('origin/master');
  const pushed = pushGuard({ hasUpstream: landed.ok, aheadCount: landed.count, aheadList: landed.list });
  if (pushed.skipped) console.log('   ⚠ 取不到 origin/master：跳过「推送已落地」核对');
  if (!pushed.ok) fail(`${pushed.problems.map((p) => p.text).join('\n')}\n${pushed.hint}`);
  if (!pushed.skipped) console.log('   远端已包含 HEAD');
}
const head = dryRun ? '(dry-run)' : sh('git rev-parse --short HEAD');
console.log(`   HEAD ${head}`);

// ---------------- 6. 建 Release ----------------
step(6, '创建 GitHub Release');
if (dryRun) {
  console.log(`   [dry-run] gh release create v${next} ${path.basename(asset)} --title ... --notes-file ... --latest --target master`);
} else {
  const out = sh(`gh release create v${next} "${asset}" --title "${productName} v${next}" --notes-file "${notesFile}" --latest --target master`);
  console.log(`   ${out}`);
}

// ---------------- 7. 等 CI ----------------
step(7, '等待 tag 触发的 CI');
if (dryRun) {
  console.log('   [dry-run] 轮询 gh run list 直到完成');
} else {
  let runId = '';
  for (let i = 0; i < 30 && !runId; i++) {
    try {
      const j = JSON.parse(sh('gh run list --limit 5 --json databaseId,headBranch,status'));
      const hit = j.find((r) => r.headBranch === `v${next}`);
      if (hit) runId = String(hit.databaseId);
    } catch { /* 稍后再试 */ }
    if (!runId) sleepSync(5000);
  }
  if (!runId) fail('没找到 tag 对应的 CI run，请手动检查 Actions');
  console.log(`   run ${runId}`);
  // 查询 CI 状态是**读**操作，失败了不能把整轮发版判成失败：
  // 2026-12-10 实况是 Release 已经建好、附件已传完，最后 `gh run view` 撞上 GitHub 502
  // （Bad Gateway），脚本直接抛异常退出 —— 于是「发成功的一次」在日志里看上去是失败。
  // 所以这里：单次查询重试 3 次；仍查不到就明确说「查不到」并继续后面的核对步骤。
  let ciDone = false;
  let ciUnreachable = false;
  for (let i = 0; i < 120; i++) {
    let st = null;
    for (let attempt = 0; attempt < 4 && !st; attempt++) {
      try {
        st = JSON.parse(sh(`gh run view ${runId} --json status,conclusion`));
      } catch {
        if (attempt < 3) sleepSync(5000);
      }
    }
    if (!st) { ciUnreachable = true; break; }
    if (st.status === 'completed') {
      ciDone = true;
      if (st.conclusion !== 'success') fail(`CI 失败（${st.conclusion}），先修再发`);
      console.log('   CI 成功');
      break;
    }
    sleepSync(10000);
  }
  if (ciUnreachable) {
    console.log('   ⚠ GitHub API 连不上，本次查不到 CI 状态（发版动作已全部完成）');
    console.log(`     自己看一眼：gh run view ${runId} --web`);
  } else if (!ciDone) {
    console.log(`   ⚠ CI 20 分钟内没跑完，未阻塞发版；稍后确认：gh run view ${runId} --web`);
  }
}

// ---------------- 8. 核对发布结果（兼容新旧 CI） ----------------
// 新 workflow（scripts/ci-build.yml.recommended）不再创建 Release / 传附件 / 写说明，
// 这两步是幂等的：旧 CI 多传的附件与模板说明会被清掉，新 CI 下则什么都不会发生。
step(8, '核对附件与 latest');
if (dryRun) {
  console.log(`   [dry-run] gh release delete-asset v${next} Setup.${next}.exe -y`);
  console.log(`   [dry-run] gh release edit v${next} --title "${productName} v${next}" --notes-file ${path.basename(notesFile)}`);
} else {
  run(`gh release delete-asset v${next} Setup.${next}.exe -y`, { optional: true });
  // --title 必须带：CI 的 workflow 里写死了旧产品名，会把标题覆盖成「测试工具 vX.Y.Z」
  run(`gh release edit v${next} --title "${productName} v${next}" --notes-file "${notesFile}"`);
  const info = JSON.parse(sh(`gh release view v${next} --json assets,tagName`));
  const latestTag = sh('gh api repos/belldandy114/password-manager/releases/latest --jq .tag_name').trim();
  console.log(`   附件：${info.assets.map((a) => a.name).join(', ')}`);
  console.log(`   Latest：${latestTag === `v${next}` ? '是' : `否（当前是 ${latestTag}）`}`);
}

console.log(`\n✓ 完成：v${next}`);
console.log('   建议再核对一次 digest：gh api repos/.../releases/latest --jq ".assets[0].digest"');
