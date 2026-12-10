/**
 * 门禁自测（借鉴清单 B3，P1）—— 跑 `npm run check:selftest`。
 *
 * 上游的做法（`scripts/test-selfcheck.cjs`）：**自检脚本本身也要被测试** —— 造一个坏样本，
 * 断言自检真的会红。本仓库有 6 个 `check-*` 门禁，此前没有任何一个被验证过「它会红」；
 * 一个永远返回 0 的门禁和没有门禁是一回事，而且更危险（给人虚假安全感）。
 *
 * 做法（不碰仓库文件）：
 *   在系统临时目录里搭一个**最小可跑副本** → 先跑一遍「干净样本」必须绿（证明副本本身没搭错）
 *   → 注入一处违规 → 再跑必须**红并且指出位置**。两个方向都验，才不会把「脚本报错退出」
 *   误当成「门禁抓到了」。
 *
 * 当前覆盖三个最有价值的：
 *   1. `check-ipc-contract` —— 注入一个没人调用的 handler（漏改 preload 的经典形态）；
 *   2. `check-css-dup`      —— 注入两条逐字相同的规则（可机械清理的历史债，已清零）；
 *   3. `check-privacy`      —— 在临时 git 仓库里提交一个含内网 IP 的文件。
 *
 * 用法：`node scripts/check-selftest.js`（退出码 0 = 三个门禁都还会红）
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

/**
 * 隐私用例要注入的内网地址 —— **运行时拼接**，不写成字面量。
 * 原因：本文件本身也在被 `check-privacy` 扫描（它是已跟踪文件），
 * 写死一个真实段的内网 IP 会让门禁在真实仓库里报“疑似敏感信息”——
 * 自测样本不能变成被它自己抓的样本。
 */
const LEAK_IP = [192, 168, 31, 10].join('.');

/** 把仓库里的若干文件/目录按原相对路径复制到临时根 */
function copyInto(dest, rels) {
  for (const rel of rels) {
    const src = path.join(ROOT, rel);
    const dst = path.join(dest, rel);
    if (!fs.existsSync(src)) continue;
    const st = fs.statSync(src);
    if (st.isDirectory()) {
      fs.mkdirSync(dst, { recursive: true });
      for (const f of fs.readdirSync(src)) {
        // privacy-blocklist.local.js 是本机名单（不进仓库）；复制进来会污染隐私门禁的基线
        if (f === 'privacy-blocklist.local.js') continue;
        const s2 = path.join(src, f);
        if (!fs.statSync(s2).isFile()) continue;
        fs.copyFileSync(s2, path.join(dst, f));
      }
    } else {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }
}

function runGate(dir, gate, args = []) {
  try {
    const out = execFileSync('node', [path.join(dir, 'scripts', gate), ...args], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 120000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return {
      code: typeof e.status === 'number' ? e.status : -1,
      out: `${e.stdout || ''}${e.stderr || ''}`,
    };
  }
}

/** 建一个临时根，并把门禁脚本本身复制进去（门禁按 __dirname/.. 定位仓库根） */
function makeRoot(tag, { deps = false, fresh = false } = {}) {
  /**
   * 默认用**固定路径**（`%TEMP%/pm-selftest/<tag>`），每轮覆盖写，不删。
   *
   * 为什么不做清理：本机的删除要经过回收站 shim，删一个含 73 个文件的目录会
   * `spawnSync ... ETIMEDOUT` 卡 10 秒（实测），三次自测就从 4 秒变 30 秒。
   * 固定路径 + 覆盖写既不累积垃圾，也不触发删除。
   * 需要「全新目录」的场景（隐私用例要建 git 仓库，必须干净）用 `fresh: true`。
   */
  const dir = fresh
    ? fs.mkdtempSync(path.join(os.tmpdir(), `pm-selftest-${tag}-`))
    : path.join(os.tmpdir(), 'pm-selftest', tag);
  if (!fresh) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  /**
   * 门禁会 require 仓库依赖（如 check-css-dup → css-cascade-audit → postcss）。
   * 临时目录在系统 temp 下，向上找不到 node_modules，所以这里挂一个 junction 指回仓库。
   * 用 junction（目录联接）而不是符号链接：Windows 上不需要管理员权限。
   */
  const nm = path.join(ROOT, 'node_modules');
  if (deps && fs.existsSync(nm)) {
    try { fs.symlinkSync(nm, path.join(dir, 'node_modules'), 'junction'); } catch { /* 挂不上就让门禁自己报错 */ }
  }
  return dir;
}

/**
 * 收尾：只摘掉 node_modules 联接，**不删目录**（见 makeRoot 的说明）。
 * 联接必须摘：留着它，下一次 `git add` / 文件遍历会顺着联接走进整份依赖。
 */
function dropRoot(dir) {
  try { fs.unlinkSync(path.join(dir, 'node_modules')); } catch { /* 没有联接 */ }
}

const CASES = [
  {
    id: 'ipc',
    title: 'IPC 契约：注入「没人调用的 handler」必须红',
    gate: 'check-ipc-contract.js',
    // 只复制这个门禁真正读的东西：electron 源码 + types.ts（复制整份 scripts 会让三次自测跑成 50 秒）
    copy: ['electron', 'src/types.ts'],
    scripts: ['check-ipc-contract.js'],
    /** @param {string} dir */
    break: (dir) => {
      // 注入 error 级问题：preload 里 invoke 一个 main 没注册的通道（调用会直接 reject）。
      // 注：往 main 里多加一个「没人调用」的 handler 只有 warn 级 —— 那是刻意的产品决定
      //（内部通道也会注册），所以自测要挑真会红的那一类。
      const f = path.join(dir, 'electron', 'preload.js');
      fs.appendFileSync(f, "\n// selftest: 指向不存在的通道\nipcRenderer.invoke('selftest:missing', {});\n", 'utf8');
      return 'selftest:missing';
    },
  },
  {
    id: 'css-dup',
    title: 'CSS 重复：注入两条逐字相同的规则必须红',
    gate: 'check-css-dup.js',
    copy: ['src/styles'],
    // check-css-dup 复用 css-cascade-audit 的 FILES 常量（后者 require postcss）
    scripts: ['check-css-dup.js', 'css-cascade-audit.js'],
    // 只有这一档需要仓库依赖（css-cascade-audit → postcss）；
    // 其它门禁挂上 node_modules 联接会顺带让 Node 解析到 typescript，单次跑从 0.3s 变 10s
    deps: true,
    break: (dir) => {
      const f = path.join(dir, 'src', 'styles', 'redesign.css');
      const dup = '\n.selftest-dup { color: var(--text-1); }\n';
      fs.appendFileSync(f, dup + dup, 'utf8');
      return '.selftest-dup';
    },
  },
  {
    id: 'privacy',
    title: '隐私：提交一个含内网 IP 的文件必须红',
    gate: 'check-privacy.js',
    copy: [],
    scripts: ['check-privacy.js'],
    // 要建 git 仓库，目录必须干净：每次新开（体积极小，留着也不占地方）
    fresh: true,
    /** 隐私门禁靠 `git ls-files` 取文件，所以副本必须是个 git 仓库 */
    prepare: (dir) => {
      fs.writeFileSync(path.join(dir, 'README.md'), '# selftest 临时仓库\n', 'utf8');
      // 临时根里挂了 node_modules 联接：必须忽略它，否则 git add 会把整份依赖加进来，
      // 隐私门禁扫描上千个依赖文件（顺带拖慢几十倍）
      fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n', 'utf8');
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['add', '-A'], { cwd: dir });
    },
    break: (dir) => {
      // 这个地址不在 EXEMPT_IPS（示例地址白名单）里，必须被抓
      fs.writeFileSync(path.join(dir, 'notes.md'), `测试机：${LEAK_IP}\n`, 'utf8');
      execFileSync('git', ['add', '-A'], { cwd: dir });
      return LEAK_IP;
    },
    // 隐私门禁默认只扫已跟踪文件；注入了就 git add 过，无需额外的 --all
    args: [],
  },
];

function main() {
  const onlyArg = process.argv.slice(2).find((a) => a.startsWith('--only='));
  const only = onlyArg ? onlyArg.slice('--only='.length) : '';
  const cases = only ? CASES.filter((c) => c.id === only) : CASES;
  if (only && !cases.length) {
    console.error(`没有这个用例：${only}（可选：${CASES.map((c) => c.id).join(' / ')}）`);
    return 2;
  }
  console.log('门禁自测：先证明「干净样本能绿」，再证明「注入违规会红」\n');
  let failed = 0;

  for (const c of cases) {
    const dir = makeRoot(c.id, { deps: c.deps === true, fresh: c.fresh === true });
    let baseline;
    let broken;
    try {
      // 按需复制：门禁本体 + 它 require 的同级模块（见用例的 scripts 字段）
      copyInto(dir, c.copy);
      for (const f of c.scripts || [c.gate]) {
        const src = path.join(ROOT, 'scripts', f);
        if (!fs.existsSync(src)) continue;
        fs.copyFileSync(src, path.join(dir, 'scripts', f));
      }
      if (c.prepare) c.prepare(dir);

      const t0 = Date.now();
      baseline = runGate(dir, c.gate, c.args);
      const t1 = Date.now();
      const marker = c.break(dir);
      broken = runGate(dir, c.gate, c.args);
      const t2 = Date.now();
      if (process.env.PM_SELFTEST_DEBUG === '1') console.log(`  [debug] 基线 ${t1 - t0}ms · 注入+复跑 ${t2 - t1}ms`);

      const baseOk = baseline.code === 0;
      const brokeOk = broken.code !== 0 && broken.out.includes(marker);
      if (!baseOk) {
        console.log(`✗ ${c.title}`);
        console.log(`  干净样本本该通过，却返回 ${baseline.code}：`);
        console.log(`  ${baseline.out.split('\n').slice(-6).join('\n  ')}`);
        failed += 1;
      } else if (!brokeOk) {
        console.log(`✗ ${c.title}`);
        console.log(`  注入违规后仍是 ${broken.code}${broken.out.includes(marker) ? '' : '（输出里也没提到注入点）'}`);
        console.log(`  ${broken.out.split('\n').slice(-6).join('\n  ')}`);
        failed += 1;
      } else {
        const where = broken.out.split('\n').find((l) => l.includes(marker)) || '';
        console.log(`✓ ${c.title}`);
        console.log(`  门禁输出（指出位置）：${where.trim().slice(0, 120)}`);
      }
    } finally {
      dropRoot(dir);
    }
  }

  console.log('');
  console.log(failed === 0 ? '✓ 三个门禁都还“会红”（干净样本绿、注入违规红）' : `✗ ${failed} 个门禁的自测未通过`);
  return failed === 0 ? 0 : 1;
}

process.exit(main());
