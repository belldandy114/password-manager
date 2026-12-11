/**
 * 录制引擎增强（1.48 · 契约 `docs/契约-录制升级-1.48.md` v2）单测。
 *
 * 覆盖 §10 纯函数清单里的新增项：
 *   resolveRecorderCandidates / pickEngine / channelOrderOf / pickChannel / graceMsByVia /
 *   compareVersions / aggregateRecorderFailure / buildNoRecorderNextStep /
 *   buildSpawnInvocation / assertNoShellMeta / formatEngineLogLine；
 * 外加 §5.1 三条字节断言、§3.7 status via/channel 落地。
 *
 * 全部走纯函数层（不 require electron / 不 spawn / fs 与 probe 注入），可直测。
 */
import { describe, it, expect } from 'vitest';
import path from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const cg = require('../codegen-args.js');

const {
  resolveRecorderCandidates,
  pickEngine,
  channelOrderOf,
  pickChannel,
  graceMsByVia,
  compareVersions,
  aggregateRecorderFailure,
  buildNoRecorderNextStep,
  buildSpawnInvocation,
  assertNoShellMeta,
  assertNoCmdMeta,
  formatEngineLogLine,
  buildCodegenArgs,
  codegenStatusDataOf,
  CODEGEN_FAIL_KINDS,
  CODEGEN_ERR,
  maskPathOnly,
  parsePlaywrightVersionFromPom,
} = cg;

/* ================================================================== *
 * §3.1 resolveRecorderCandidates：三级有序候选
 * ================================================================== */
describe('§3.1 resolveRecorderCandidates：node-local → node-global → jar（有序）', () => {
  const noExists = () => false;

  it('node-local 命中 → 首项 via=node-local，cliPath 指向 node_modules/playwright/cli.js', () => {
    const cli = path.join('C:/wd', 'node_modules', 'playwright', 'cli.js');
    const out = resolveRecorderCandidates({
      workDir: 'C:/wd',
      exists: (p: string) => p === cli,
      readFile: () => '',
    });
    expect(out[0].via).toBe('node-local');
    expect(out[0].cliPath).toBe(cli);
    // 只有本地命中 → jar 不可用时不追加 jar（这里 jar 无 javaExe/home，故只有一项）
    for (const c of out) expect(['node-local', 'node-global', 'jar']).toContain(c.via);
  });

  it('主路径（真机工作目录形态）：只有 playwright-core/cli.js 也命中 node-local', () => {
    // 真机工作目录 node_modules 里 playwright 与 playwright-core 都在；只挑其一存在也要命中。
    const core = path.join('C:/Playwright', 'node_modules', 'playwright-core', 'cli.js');
    const out = resolveRecorderCandidates({
      workDir: 'C:/Playwright',
      exists: (p: string) => p === core,
      readFile: () => '',
    });
    expect(out[0].via).toBe('node-local');
    expect(out[0].cliPath).toBe(core);
  });

  it('本地没有、全局 resolve 到 → 第二项 via=node-global', () => {
    const cli = path.join('C:/global', 'playwright', 'cli.js');
    const out = resolveRecorderCandidates({
      workDir: 'C:/wd',
      exists: (p: string) => p === cli,
      resolve: () => path.join('C:/global', 'playwright', 'index.js'),
      globalRoot: 'C:/global',
      readFile: () => '',
    });
    const gl = out.find((c: any) => c.via === 'node-global');
    expect(gl).toBeTruthy();
    expect(gl.cliPath).toBe(cli);
  });

  it('fake m2：只给 home + javaExe，node 两级都没有 → 产出 via=jar，jarSource=m2', () => {
    const m2 = path.join('C:/home', '.m2', 'repository', 'com', 'microsoft', 'playwright');
    const jarDir = path.join(m2, 'playwright', '1.49.0');
    const jarFiles = {
      [path.join(jarDir, 'playwright-1.49.0.jar')]: true,
      [path.join(jarDir, 'driver-bundle-1.49.0.jar')]: true,
    };
    const exists = (p: string) => jarFiles[p] === true || p === jarDir || p === path.join(m2, 'playwright');
    const readdir = (p: string) => {
      if (p === m2) return ['playwright'];
      if (p === path.join(m2, 'playwright')) return ['1.49.0'];
      if (p === jarDir) return ['playwright-1.49.0.jar', 'driver-bundle-1.49.0.jar'];
      return [];
    };
    const out = resolveRecorderCandidates({
      workDir: 'C:/wd',
      home: 'C:/home',
      javaExe: 'C:/jdk/bin/java.exe',
      exists,
      readdir,
      readFile: () => '',
    });
    const jar = out.find((c: any) => c.via === 'jar');
    expect(jar).toBeTruthy();
    expect(jar.jarSource).toBe('m2');
    expect(jar.jarClasspath).toContain('playwright-1.49.0.jar');
    expect(jar.jarClasspath).toContain('driver-bundle-1.49.0.jar');
    // printable 是给日志/nextStep 的短描述（不含绝对路径原文 —— 由 maskPath 处理在 nextStep 层）
    expect(typeof jar.printable).toBe('string');
  });

  it('多版本共存（三版乱序）→ 取最高版本（semver 数值，不按字典序；对排序方向敏感 C-09）', () => {
    const m2 = path.join('C:/home', '.m2', 'repository', 'com', 'microsoft', 'playwright');
    const pkgDir = path.join(m2, 'playwright');
    const verDirs: Record<string, string[]> = {
      '1.44.2': ['playwright-1.44.2.jar', 'driver-bundle-1.44.2.jar'],
      '1.44.10': ['playwright-1.44.10.jar', 'driver-bundle-1.44.10.jar'],
      '1.44.1': ['playwright-1.44.1.jar', 'driver-bundle-1.44.1.jar'],
    };
    const readdir = (p: string) => {
      if (p === m2) return ['playwright'];
      if (p === pkgDir) return ['1.44.2', '1.44.10', '1.44.1'];
      for (const v of Object.keys(verDirs)) if (p === path.join(pkgDir, v)) return verDirs[v];
      return [];
    };
    const out = resolveRecorderCandidates({
      workDir: 'C:/wd',
      home: 'C:/home',
      javaExe: 'C:/jdk/bin/java.exe',
      exists: () => true,
      readdir,
      readFile: () => '',
    });
    const jar = out.find((c: any) => c.via === 'jar');
    // 1.44.10 是数值最高；若排序取 [0]（最小）会是 1.44.1，字典序最大是 1.44.2 —— 三种错法都区分得开
    expect(jar.jarClasspath).toContain('1.44.10');
    expect(jar.jarClasspath).not.toContain('1.44.1.jar');
    expect(jar.jarClasspath).not.toContain('1.44.2');
  });

  it('m2 有 playwright 目录但 jar 不成套 / 无目录 → 产出 jar 诊断项（resolved:false + 精确 reason，A-02）', () => {
    const m2 = path.join('C:/home', '.m2', 'repository', 'com', 'microsoft', 'playwright');
    const pkgDir = path.join(m2, 'playwright');
    const verDir = path.join(pkgDir, '1.49.0');
    // 有版本目录但只有 playwright.jar 缺 driver-bundle → no-usable-jar
    const readdirIncomplete = (p: string) => {
      if (p === pkgDir) return ['1.49.0'];
      if (p === verDir) return ['playwright-1.49.0.jar']; // 缺 driver-bundle
      return [];
    };
    const outIncomplete = resolveRecorderCandidates({
      workDir: 'C:/wd', home: 'C:/home', javaExe: 'C:/jdk/bin/java.exe',
      exists: (p: string) => p === verDir || p === path.join(verDir, 'playwright-1.49.0.jar'),
      readdir: readdirIncomplete, readFile: () => '',
    });
    const diag = outIncomplete.find((c: any) => c.via === 'jar');
    expect(diag).toBeTruthy();
    expect(diag.resolved).toBe(false);
    expect(diag.reason).toBe('no-usable-jar');

    // artifactDir 目录完全不存在 → no-repo
    const outNoRepo = resolveRecorderCandidates({
      workDir: 'C:/wd', home: 'C:/home', javaExe: 'C:/jdk/bin/java.exe',
      exists: () => false, readdir: () => [], readFile: () => '',
    });
    const diag2 = outNoRepo.find((c: any) => c.via === 'jar');
    expect(diag2).toBeTruthy();
    expect(diag2.resolved).toBe(false);
    expect(diag2.reason).toBe('no-repo');
  });

  it('无 node 源、无 javaExe → 返回的候选中不含 jar 级（jar 不可用即剔除）', () => {
    const out = resolveRecorderCandidates({
      workDir: 'C:/wd',
      home: 'C:/home',
      javaExe: '',
      exists: () => false,
      readdir: () => [],
      readFile: () => '',
    });
    expect(out.some((c: any) => c.via === 'jar')).toBe(false);
  });
});

/* ================================================================== *
 * §3.1.1 compareVersions：semver 数值比较 + 固定样例表
 * ================================================================== */
describe('§3.1.1 compareVersions：数值比较（不按字典序）', () => {
  const max = (arr: string[]) => arr.slice().sort(compareVersions).pop();

  it('固定样例表（§3.1.1）', () => {
    expect(max(['0.9.0', '0.10.0'])).toBe('0.10.0');
    expect(max(['1.44.1', '1.44.10', '1.44.2'])).toBe('1.44.10');
    expect(max(['1.50.0', '1.49.9'])).toBe('1.50.0');
    expect(max(['1.44.1'])).toBe('1.44.1');
  });

  it('逐段数值：相等的版本返回 0，大小关系返回 ±1', () => {
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('1.2.3', '1.2.10')).toBe(-1);
    expect(compareVersions('1.10.0', '1.9.0')).toBe(1);
    // 缺段补 0
    expect(compareVersions('1.2', '1.2.0')).toBe(0);
    expect(compareVersions('2', '1.9.9')).toBe(1);
  });

  it('预发布后缀（C-08）：仅字符串兜底、非 semver 语义，固化预期', () => {
    // 主段相等后比 pre 字符串：'' < 'rc1'，即「正式版(pre='')<预发布(pre='rc1')」——这与完整 semver
    // （release > prerelease）相反。本仓 jar 版本无 -rc 场景；此用例固化「字符串兜底」的既有方向，防误改。
    expect(compareVersions('1.2.3', '1.2.3-rc1')).toBe(-1); // '' < 'rc1'
    expect(compareVersions('1.2.3-rc1', '1.2.3')).toBe(1);
    expect(compareVersions('1.2.3-rc1', '1.2.3-rc1')).toBe(0);
  });
});

/* ================================================================== *
 * §3.3 pickEngine：假 probe 遍历，首个 alive 胜出
 * ================================================================== */
describe('§3.3 pickEngine：首个 alive 胜出，失败记 candidateResults', () => {
  it('第 1 级失败、第 2 级 alive → won=第 2 级，results 记第 1 级 fail', async () => {
    const seen: any[] = [];
    const probe = async (cand: any) => {
      seen.push(cand.via);
      return cand.via === 'node-global' ? 'alive' : 'fail';
    };
    const candidates = [
      { via: 'node-local', cliPath: 'x', printable: 'local' },
      { via: 'node-global', cliPath: 'y', printable: 'global' },
    ];
    const r = await pickEngine(candidates, probe);
    expect(r.won).toEqual(candidates[1]);
    expect(seen).toEqual(['node-local', 'node-global']);
    expect(r.results).toHaveLength(2);
    expect(r.results[0]).toMatchObject({ via: 'node-local', ok: false });
    expect(r.results[1]).toMatchObject({ via: 'node-global', ok: true });
    expect(typeof r.graceMsUsed).toBe('number');
  });

  it('全 fail → won=null，results 全 ok:false，graceMsUsed 取最后一级的宽限期', async () => {
    const probe = async () => 'fail';
    const candidates = [
      { via: 'node-local', printable: 'x' },
      { via: 'jar', printable: 'y', jarSource: 'm2' },
    ];
    const r = await pickEngine(candidates, probe);
    expect(r.won).toBeNull();
    expect(r.results).toHaveLength(2);
    expect(r.results.every((x: any) => x.ok === false)).toBe(true);
    // jar 宽限期 20000 是最后一级
    expect(r.graceMsUsed).toBe(20000);
  });

  it('probe 抛错 → 该级记 ok:false（reason 兜底），继续下一级，不整段抛', async () => {
    let n = 0;
    const probe = async () => { n += 1; if (n === 1) throw new Error('boom'); return 'alive'; };
    const r = await pickEngine([{ via: 'node-local' }, { via: 'node-global' }], probe);
    expect(r.won).toEqual({ via: 'node-global' });
    expect(r.results[0].ok).toBe(false);
  });
});

/* ================================================================== *
 * §4 channelOrderOf：有序回退 + auto 首项复用 findBrowser
 * ================================================================== */
describe('§4 channelOrderOf：显式偏好定序 + auto 依赖 hasBrowser', () => {
  it("prefer='chrome' → ['chrome','msedge']（无论是否装了）", () => {
    expect(channelOrderOf('chrome', () => false)).toEqual(['chrome', 'msedge']);
    expect(channelOrderOf('chrome', () => true)).toEqual(['chrome', 'msedge']);
  });

  it("prefer='edge' → ['msedge','chrome']", () => {
    expect(channelOrderOf('edge', () => false)).toEqual(['msedge', 'chrome']);
  });

  it("auto 装了 chrome → ['chrome','msedge']；只装 edge → ['msedge','chrome']；都没装 → []", () => {
    expect(channelOrderOf('auto', (id: string) => id === 'chrome')).toEqual(['chrome', 'msedge']);
    expect(channelOrderOf('auto', (id: string) => id === 'msedge')).toEqual(['msedge', 'chrome']);
    expect(channelOrderOf('auto', () => false)).toEqual([]);
    // 默认参数（prefer 缺省 = auto）
    expect(channelOrderOf('', (id: string) => id === 'chrome')).toEqual(['chrome', 'msedge']);
  });
});

/* ================================================================== *
 * §4.3 pickChannel：逐 channel 尝试 + plain 兜底（C-03：plain 也进纯函数可测面）
 * ================================================================== */
describe('§4.3 pickChannel：逐 channel 尝试 + plain 兜底', () => {
  it('chrome fail → msedge alive 胜出；tried 记两条；fellToPlain=false', async () => {
    const trySpawn = async (ch: string) => (ch === 'msedge' ? 'alive' : 'fail');
    const r = await pickChannel(['chrome', 'msedge'], trySpawn);
    expect(r.won).toBe('msedge');
    expect(r.tried).toEqual(['chrome', 'msedge']);
    expect(r.fellToPlain).toBe(false);
  });

  it('channel 全败 → plain 兜底 alive → won=plain（C-03 正向）', async () => {
    const trySpawn = async () => 'fail';
    const tryPlain = async () => 'alive';
    const r = await pickChannel(['chrome', 'msedge'], trySpawn, tryPlain);
    expect(r.won).toBe('plain');
    expect(r.tried).toEqual(['chrome', 'msedge']);
    expect(r.fellToPlain).toBe(false);
  });

  it('channel 全败 + plain 也 fail → won=null，fellToPlain=true（C-03 反向）', async () => {
    const trySpawn = async () => 'fail';
    const tryPlain = async () => 'fail';
    const r = await pickChannel(['chrome', 'msedge'], trySpawn, tryPlain);
    expect(r.won).toBeNull();
    expect(r.fellToPlain).toBe(true);
  });

  it('order 为空 → 直接 plain（不调 trySpawn；无 tryPlain 时 fellToPlain=true）', async () => {
    let calls = 0;
    const trySpawn = async () => { calls += 1; return 'alive'; };
    const r = await pickChannel([], trySpawn);
    expect(r.won).toBeNull();
    expect(r.fellToPlain).toBe(true);
    expect(calls).toBe(0);
  });

  it('order 为空 + tryPlain alive → won=plain（C-03：闭包空直接 plain）', async () => {
    let calls = 0;
    const trySpawn = async () => { calls += 1; return 'alive'; };
    const tryPlain = async () => 'alive';
    const r = await pickChannel([], trySpawn, tryPlain);
    expect(r.won).toBe('plain');
    expect(r.fellToPlain).toBe(false);
    expect(calls).toBe(0);
  });
});

/* ================================================================== *
 * §3.3 / §10 graceMsByVia：node 3000 / jar 20000，可注入覆盖
 * ================================================================== */
describe('§10 graceMsByVia：node 级 3000 / jar 级 20000，可注入覆盖', () => {
  it('默认值', () => {
    expect(graceMsByVia('node-local')).toBe(3000);
    expect(graceMsByVia('node-global')).toBe(3000);
    expect(graceMsByVia('jar')).toBe(20000);
  });

  it('overrides 注入覆盖单个 via', () => {
    expect(graceMsByVia('jar', { jar: 5 })).toBe(5);
    expect(graceMsByVia('node-local', { node: 1 })).toBe(1);
  });
});

/* ================================================================== *
 * §3.5 / §3.6 aggregateRecorderFailure + buildNoRecorderNextStep：全败三段
 * ================================================================== */
describe('§3.5/§3.6 全败聚合：kind=no-recorder + 三段 nextStep（路径脱敏）', () => {
  const results = [
    { via: 'node-local', ok: false, reason: 'no-local-pkg' },
    { via: 'node-global', ok: false, reason: 'no-global-pkg' },
    { via: 'jar', ok: false, reason: 'no-usable-jar', jarSource: 'm2' },
    { via: 'jar', ok: false, reason: 'no-pom', jarSource: 'project' },
  ];

  it('aggregateRecorderFailure 回 kind=no-recorder，nextStep 含三条命令与三段', () => {
    const r = aggregateRecorderFailure(results);
    expect(r.kind).toBe('no-recorder');
    expect(typeof r.nextStep).toBe('string');
    // 三段 + 三条可照做命令
    expect(r.nextStep).toContain('直跑本机 jar');
    expect(r.nextStep).toContain('Maven 项目');
    expect(r.nextStep).toContain('Node');
    expect(r.nextStep).toContain('mvn dependency:get');
    expect(r.nextStep).toContain('npm i -D playwright');
    // 不许出现空话
    expect(r.nextStep).not.toContain('请联系管理员');
  });

  it('路径脱敏真实生效（C-02/SEC-03/A-03）：dirty 绝对路径 → 输出含 <路径> 占位、不含原串', () => {
    const dirty = [
      { via: 'jar', ok: false, reason: 'no-repo', jarSource: 'm2', repoPath: 'C:\\Users\\x\\.m2' },
      { via: 'jar', ok: false, reason: 'no-project', jarSource: 'project', projectDir: 'C:\\work\\proj' },
      { via: 'node-local', ok: false, reason: 'no-local-pkg', workDir: 'C:\\work\\wd' },
    ];
    const next = buildNoRecorderNextStep(dirty);
    // 原串一个都不许出现
    expect(next).not.toContain('C:\\Users\\x');
    expect(next).not.toContain('C:\\work\\proj');
    expect(next).not.toContain('C:\\work\\wd');
    // 脱敏占位确实进了文案（真实脱敏，不是忽略字段）
    expect(next).toContain('<路径>');
  });

  it('maskPathOnly：绝对路径（盘符/UNC/file/POSIX）→ <路径>；相对路径原样', () => {
    expect(maskPathOnly('C:\\Users\\x\\.m2\\repository')).toBe('<路径>');
    expect(maskPathOnly('/home/u/.m2')).toBe('<路径>');
    expect(maskPathOnly('\\\\host\\share\\dir')).toBe('<路径>');
    expect(maskPathOnly('file://host/share/x')).toBe('<路径>');
    expect(maskPathOnly('relative/dir')).toBe('relative/dir');
    expect(maskPathOnly('')).toBe('');
  });

  it('贯通（C-10/C-11）：pickEngine 全败 → aggregateRecorderFailure → nextStep 由真实 reason 驱动正确文案', async () => {
    // m2 有目录但 jar 不成套(缺 driver-bundle) → no-usable-jar；pom 有但无 playwright 依赖 → no-playwright-dep
    const m2 = path.join('C:/home', '.m2', 'repository', 'com', 'microsoft', 'playwright');
    const pkgDir = path.join(m2, 'playwright');
    const verDir = path.join(pkgDir, '1.49.0');
    const pomDir = 'C:/work/proj';
    const pomPath = path.join(pomDir, 'pom.xml');
    const pom = '<project><dependencies><dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>4.13</version></dependency></dependencies></project>';
    const readdir = (p: string) => {
      if (p === pkgDir) return ['1.49.0'];
      if (p === verDir) return ['playwright-1.49.0.jar']; // 缺 driver-bundle → no-usable-jar
      return [];
    };
    const exists = (p: string) => p === verDir || p === path.join(verDir, 'playwright-1.49.0.jar') || p === pomPath;
    const candidates = resolveRecorderCandidates({
      workDir: 'C:/wd', home: 'C:/home', javaExe: 'C:/jdk/bin/java.exe', projectDir: pomDir,
      exists, readFile: () => pom, readdir,
    });
    // 全部候选都判 fail（无 alive）
    const engine = await pickEngine(candidates, async () => 'fail');
    expect(engine.won).toBeNull();
    // jar 级真实的精细 reason（不再是恒 no-repo / no-project 粗值）
    const jarReasons = engine.results.filter((r: any) => r.via === 'jar').map((r: any) => r.reason);
    expect(jarReasons).toContain('no-usable-jar');       // m2 不成套
    expect(jarReasons).toContain('no-playwright-dep');    // pom 无 playwright 依赖
    // 聚合时真实 reason 驱动出精确文案（若 reason 值域不闭合，这里会落到「没有 com/microsoft」兜底而失败）
    const agg = aggregateRecorderFailure(engine.results);
    expect(agg.kind).toBe('no-recorder');
    expect(agg.nextStep).toContain('jar 不成套');
    expect(agg.nextStep).toContain('com.microsoft.playwright:playwright 依赖');
  });

  it('pom 只读解析（C-04）：解析版本、${playwright.version} 占位回属性表、无依赖→空串', () => {
    const pomVer = `<project><dependencies><dependency>`
      + `<groupId>com.microsoft.playwright</groupId><artifactId>playwright</artifactId><version>1.49.0</version>`
      + `</dependency></dependencies></project>`;
    expect(parsePlaywrightVersionFromPom(pomVer)).toBe('1.49.0');

    const pomProp = `<project><properties><playwright.version>1.50.0</playwright.version></properties>`
      + `<dependencies><dependency><groupId>com.microsoft.playwright</groupId><artifactId>playwright</artifactId>`
      + `<version>\${playwright.version}</version></dependency></dependencies></project>`;
    expect(parsePlaywrightVersionFromPom(pomProp)).toBe('1.50.0');

    const pomNoDep = '<project><dependencies><dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>4.13</version></dependency></dependencies></project>';
    expect(parsePlaywrightVersionFromPom(pomNoDep)).toBe('');
    expect(parsePlaywrightVersionFromPom('')).toBe('');
  });

  it('resolveRecorderCandidates 产 jarSource=project（C-04 项目分支）', () => {
    const pomDir = 'C:/work/proj';
    const home = 'C:/home';
    const artifactDir = path.join(home, '.m2', 'repository', 'com', 'microsoft', 'playwright', 'playwright');
    const jarDir = path.join(artifactDir, '1.49.0');
    const pom = `<project><dependencies><dependency>`
      + `<groupId>com.microsoft.playwright</groupId><artifactId>playwright</artifactId><version>1.49.0</version>`
      + `</dependency></dependencies></project>`;
    const out = resolveRecorderCandidates({
      workDir: 'C:/wd', home, javaExe: 'C:/jdk/bin/java.exe', projectDir: pomDir,
      // readdir 对 artifactDir 返回空 → m2 直读扫不到（判 no-repo），
      // 但项目分支用 exists(pom 里解析到的 1.49.0 jar 路径) 命中 → jarSource=project
      exists: (p: string) => p === path.join(pomDir, 'pom.xml')
        || p === path.join(jarDir, 'playwright-1.49.0.jar')
        || p === path.join(jarDir, 'driver-bundle-1.49.0.jar'),
      readFile: () => pom,
      readdir: () => [],
    });
    const jar = out.find((c: any) => c.via === 'jar' && c.resolved !== false);
    expect(jar).toBeTruthy();
    expect(jar.jarSource).toBe('project');
    expect(jar.jarClasspath).toContain('playwright-1.49.0.jar');
  });

  it('buildNoRecorderNextStep 对空 candidateResults 也回三段（不抛）', () => {
    const next = buildNoRecorderNextStep([]);
    expect(next).toContain('没找到可用的录制引擎');
    expect(next).toContain('未探测到 m2 内 playwright jar');
  });

  it('CODEGEN_FAIL_KINDS 含 no-recorder（kind 增量，不扩 code）', () => {
    expect(CODEGEN_FAIL_KINDS['no-recorder']).toBeTruthy();
    expect(typeof CODEGEN_FAIL_KINDS['no-recorder'].text).toBe('string');
    // 8 码封闭集不破：no-recorder 不在 CODEGEN_ERR
    expect(Object.values(CODEGEN_ERR)).not.toContain('no-recorder');
  });
});

/* ================================================================== *
 * §5.4 buildSpawnInvocation / assertNoShellMeta：.cmd 固定 argv，不拼 shell
 * ================================================================== */
describe('§5.4 buildSpawnInvocation / assertNoShellMeta：不拼 shell 字符串', () => {
  it('.cmd → file=ComSpec，args 含 /c，windowsVerbatimArguments', () => {
    const r = buildSpawnInvocation('npx.cmd', ['playwright', 'codegen', 'https://a/b']);
    expect(r.shell).toBe(false);
    expect(String(r.file).toLowerCase()).toContain('cmd');
    expect(r.args).toContain('/c');
    // 固定数组，不做字符串拼接：每个原 argv 元素仍独立存在于 args
    expect(r.args).toContain('playwright');
    expect(r.args).toContain('https://a/b');
    expect(r.windowsVerbatimArguments).toBe(true);
  });

  it('.cmd 分支二次包装会丢 verbatim（C-01 回归哨兵）→ 编排层只允许单次调用', () => {
    // 单次：.cmd → file=cmd.exe + verbatim:true
    const once = buildSpawnInvocation('npx.cmd', ['codegen']);
    expect(once.windowsVerbatimArguments).toBe(true);
    // 若误把 once.file('cmd.exe') 再喂一次：'cmd.exe' 不匹配 \.(cmd|bat)$ → verbatim 丢失（这是要避免的形态）
    const twice = buildSpawnInvocation(once.file, once.args);
    expect(twice.windowsVerbatimArguments).toBeUndefined();
    // 结论：编排层必须只调一次 buildSpawnInvocation（ipc-element 静态门断言见下）
  });

  it('非 .cmd（java.exe）→ 普通 argv，shell:false', () => {
    const r = buildSpawnInvocation('C:/jdk/bin/java.exe', ['-cp', 'x.jar', 'com.microsoft.playwright.CLI']);
    expect(r.shell).toBe(false);
    expect(r.file).toBe('C:/jdk/bin/java.exe');
    expect(r.args).toEqual(['-cp', 'x.jar', 'com.microsoft.playwright.CLI']);
    expect(r.windowsVerbatimArguments).toBeUndefined();
  });

  it('assertNoShellMeta：元字符判非法；正常 URL 通过', () => {
    expect(assertNoShellMeta(['a&b']).ok).toBe(false);
    expect(assertNoShellMeta(['a|b']).ok).toBe(false);
    expect(assertNoShellMeta(['a"b']).ok).toBe(false);
    expect(assertNoShellMeta(['a%b']).ok).toBe(false);
    expect(assertNoShellMeta(['a^b']).ok).toBe(false);
    expect(assertNoShellMeta(['a<b']).ok).toBe(false);
    expect(assertNoShellMeta(['a>b']).ok).toBe(false);
    expect(assertNoShellMeta(['a\nb']).ok).toBe(false);
    expect(assertNoShellMeta(['https://ok/path']).ok).toBe(true);
    expect(assertNoShellMeta(['-cp', 'C:/jars/x.jar']).ok).toBe(true);
  });

  /* ---------------- R-09：plain 放行合法 URL 的 & %，仅 .cmd 校验 ---------------- */

  it('assertNoCmdMeta：cmd 分隔符判非法（仅 .cmd 分支用）', () => {
    for (const bad of ['a&b', 'a|b', 'a^b', 'a<b', 'a>b', 'a"b', 'a%b', 'a\rb', 'a\nb']) {
      expect(assertNoCmdMeta([bad]).ok, bad).toBe(false);
    }
    expect(assertNoCmdMeta(['https://ok/path']).ok).toBe(true);
  });

  it('R-09/R-11：合法 URL（& / %20）在 plain 路径不被拒 —— plain 走 buildSpawnInvocation 非 cmd 分支且不经元字符拦截', () => {
    // plain（node.exe）：buildSpawnInvocation 走非 cmd 分支（无 windowsVerbatimArguments）→ 不做 cmd 校验，
    // URL 原样作为 argv 元素（& % 无注入面）。这就是 R-09 的修法：plain 根本不参与元字符判定。
    const plainNode = buildSpawnInvocation('C:/node/node.exe', ['cli.js', 'codegen', '-o', 'C:/out/a.js', 'https://x/?a=1&b=2']);
    expect(plainNode.file).toBe('C:/node/node.exe');
    expect(plainNode.windowsVerbatimArguments).toBeUndefined();
    expect(plainNode.args).toContain('https://x/?a=1&b=2');
    // 合法 URL 过 assertNoCmdMeta 也 ok（该函数只在 .cmd 分支被调用，此处证明这些字符本身不误判安全问题）
    expect(assertNoCmdMeta(['https://x/?a=1&b=2']).ok).toBe(false); // 含 & 是 cmd 分隔符
    // 但 plain 路径不调用它 → 不会被拒（编排静态门另证：plain 不调 assertNoCmdMeta/assertNoShellMeta）

    const plainJava = buildSpawnInvocation('C:/jdk/bin/java.exe', ['-cp', 'x.jar', 'com.microsoft.playwright.CLI', 'https://x/a%20b']);
    expect(plainJava.file).toBe('C:/jdk/bin/java.exe');
    expect(plainJava.windowsVerbatimArguments).toBeUndefined();
    expect(plainJava.args).toContain('https://x/a%20b');
  });

  it('R-09：.cmd 分支含 cmd 分隔符（& 等）被 assertNoCmdMeta 判非法（注入防护不放宽）', () => {
    const wrapped = buildSpawnInvocation('npx.cmd', ['playwright', 'codegen', 'https://x/?a=1&b=2']);
    expect(wrapped.windowsVerbatimArguments).toBe(true); // 确认走了 cmd.exe 分支
    // .cmd 分支对「拼入 cmd 命令行的值」做 cmd 分隔符校验 → & 被拒
    const chk = assertNoCmdMeta(['npx.cmd', 'playwright', 'codegen', 'https://x/?a=1&b=2']);
    expect(chk.ok).toBe(false);
    if (!chk.ok) expect(chk.char).toBe('&');
    // 不带 cmd 分隔符的合法 URL → 通过
    expect(assertNoCmdMeta(['npx.cmd', 'playwright', 'codegen', 'https://x/path']).ok).toBe(true);
  });
});

/* ================================================================== *
 * §6.1 formatEngineLogLine：固定模板，禁 tail/URL
 * ================================================================== */
describe('§6.1 formatEngineLogLine：固定模板 + 字段白名单（禁 tail/URL）', () => {
  it('正向：输出匹配固定模板', () => {
    const line = formatEngineLogLine({ via: 'jar', phase: 'exit', exitCode: 1, elapsedMs: 12000, kind: 'quick-exit' });
    expect(line).toMatch(/^\[engine\] via=jar phase=exit exit=1 ms=12000 kind=quick-exit$/);
  });

  it('反向：混入 url / tail / fill 原文都不进输出', () => {
    const line = formatEngineLogLine({
      via: 'node-local',
      phase: 'spawn',
      exitCode: -1,
      elapsedMs: 300,
      kind: 'quick-exit',
      url: 'https://a/?code=SECRET',
      tail: "page.fill('#pwd','pwd')",
    } as any);
    expect(line).not.toContain('https');
    expect(line).not.toContain('?code');
    expect(line).not.toContain('SECRET');
    expect(line).not.toContain('pwd');
    expect(line).not.toContain('fill');
    // 仍是一行固定模板
    expect(line).toMatch(/^\[engine\] via=node-local phase=spawn exit=-1 ms=300 kind=quick-exit$/);
  });
});

/* ================================================================== *
 * §5.1 buildCodegenArgs：三条字节断言
 * ================================================================== */
describe('§5.1 buildCodegenArgs：target 缺省字节不变 + java 断言', () => {
  const cli = 'C:/pw/cli.js';
  const out = 'C:/out/a.js';
  const url = 'https://a.example.com/a';
  const profileDir = 'C:/p/p-0123456789abcdef';

  it('断言①：不传 target，channel=chrome + profileDir → 与 1.48 前逐字相同', () => {
    const args = buildCodegenArgs({ cliPath: cli, channel: 'chrome', outputPath: out, url, profileDir });
    expect(args).toEqual([cli, 'codegen', '--channel', 'chrome', '--target', 'javascript', '--user-data-dir', profileDir, '-o', out, url]);
  });

  it('断言②：不传 channel 也不传 target → 空 channel 省略、仍出 --target javascript', () => {
    expect(buildCodegenArgs({ cliPath: cli, outputPath: out, url }))
      .toEqual([cli, 'codegen', '--target', 'javascript', '-o', out, url]);
    expect(buildCodegenArgs({ cliPath: cli, outputPath: out, url, profileDir }))
      .toEqual([cli, 'codegen', '--target', 'javascript', '--user-data-dir', profileDir, '-o', out, url]);
  });

  it('断言③：target=java → 位序一致，仅 --target 值变 java', () => {
    const args = buildCodegenArgs({ cliPath: cli, channel: 'msedge', target: 'java', outputPath: out, url, profileDir });
    expect(args).toEqual([cli, 'codegen', '--channel', 'msedge', '--target', 'java', '--user-data-dir', profileDir, '-o', out, url]);
  });
});

/* ================================================================== *
 * §3.7 codegenStatusDataOf：running/done 追加 via/channel；其余不带
 * ================================================================== */
describe('§3.7 codegenStatusDataOf：via/channel 落地', () => {
  it('running/done 恒有 via 与 channel（无 channel 时为空串）', () => {
    expect(codegenStatusDataOf({ state: 'running', runId: 'r1', outputPath: 'p', via: 'jar', channel: '' }))
      .toEqual({ state: 'running', runId: 'r1', outputPath: 'p', via: 'jar', channel: '' });
    expect(codegenStatusDataOf({ state: 'done', runId: 'r1', outputPath: 'p', via: 'node-local', channel: 'chrome' }))
      .toEqual({ state: 'done', runId: 'r1', outputPath: 'p', via: 'node-local', channel: 'chrome' });
  });

  it('failed/cancelled/timeout 不带 via/channel', () => {
    for (const state of ['failed', 'cancelled', 'timeout'] as const) {
      const d = codegenStatusDataOf({ state, runId: 'r1', outputPath: 'p', via: 'jar', channel: 'chrome' });
      expect(d.via).toBeUndefined();
      expect(d.channel).toBeUndefined();
    }
  });

  it('无 via/channel（回退到 1.48 前）→ 输出与旧形状逐字一致（无新增键）', () => {
    expect(codegenStatusDataOf({ state: 'running', runId: 'r1', outputPath: 'p' }))
      .toEqual({ state: 'running', runId: 'r1', outputPath: 'p' });
  });
});

/* ================================================================== *
 * 生产接线静态门（C-01/SEC-01/C-06/C-07）：spawn 单次包装 + assertNoShellMeta +
 * codegen.log ACL 收紧 + removeListener + 死代码已删。纯函数层测不到编排段，只能源码门。
 * ================================================================== */
describe('生产接线静态门（ipc-element.js 源码）', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fsNode = require('node:fs');
  const ipcSrc = fsNode.readFileSync(path.resolve(__dirname, '../ipc-element.js'), 'utf8');
  // 只看代码行（去注释）
  const codeLines = ipcSrc.split('\n').filter((l: string) => !/^\s*(\*|\/\/)/.test(l));
  const code = codeLines.join('\n');

  it('C-01/R-09：spawn 走 buildSpawnInvocation 单次调用（无二次包装）', () => {
    // 不存在「把 buildSpawnInvocation 结果再喂一次」的二次包装形态
    expect(code).not.toMatch(/buildSpawnInvocation\(\s*[A-Za-z]+\.file\s*,\s*[A-Za-z]+\.args\s*\)/);
    // R-09：编排层以 `const inv = buildSpawnInvocation(exe, argv)` 单次调用（非二次包装）
    expect(code).toMatch(/const inv = buildSpawnInvocation\(exe, argv\)/);
    // spawn 固定 shell:false
    expect(code).toMatch(/shell:\s*false/);
  });

  it('R-09：plain 路径不再对 URL 做元字符拦截（编排层不调 assertNoShellMeta，仅 .cmd 分支调 assertNoCmdMeta）', () => {
    // 旧误拦形态（直接对 [exe,...argv,url] 做 assertNoShellMeta）必须消失
    expect(code).not.toMatch(/assertNoShellMeta\(/);
    // cmd 分隔符校验只出现在 .cmd 分支（inv.windowsVerbatimArguments 守卫）内
    expect(code).toMatch(/assertNoCmdMeta\(/);
    expect(code).toMatch(/if \(inv\.windowsVerbatimArguments\)/);
  });

  it('C-01/SEC-02/A-05：cmd 注入防护仍在（assertNoCmdMeta 纯函数 + 编排层 .cmd 分支调用）', () => {
    // 注入防护未放宽：assertNoCmdMeta 存在于纯函数层（codegen-args.js），且含 cmd 分隔符集合
    const argsSrc = fsNode.readFileSync(path.resolve(__dirname, '../codegen-args.js'), 'utf8');
    expect(argsSrc).toMatch(/function assertNoCmdMeta\(/);
    expect(argsSrc).toMatch(/CMD_META_RE/);
    // 编排层在 .cmd 分支（inv.windowsVerbatimArguments）内调用 assertNoCmdMeta
    expect(code).toMatch(/if \(inv\.windowsVerbatimArguments\) \{[\s\S]*?assertNoCmdMeta\(/);
  });

  it('SEC-01/A-01：codegen.log 首建后有 ACL 收紧（tightenCodegenFileAcl 作用于 session.logPath）', () => {
    expect(code).toMatch(/tightenCodegenFileAcl\(session\.logPath\)/);
  });

  it('C-06：alive 后显式 removeListener（close/error）', () => {
    expect(code).toMatch(/removeListener\('close'/);
    expect(code).toMatch(/removeListener\('error'/);
  });

  it('C-07/A-04：resolveCliFor 死代码已删；C-13：hasNodeCandidate 弃用行已删', () => {
    expect(code).not.toContain('function resolveCliFor');
    expect(code).not.toContain('hasNodeCandidate');
    expect(code).not.toContain('void hasNodeCandidate');
  });

  it('A-06：[engine] 行 kind 取真实归类（finishFail 用 classifyCodegenSpawnFailure）', () => {
    // finishFail 里 kind 来自 classify，而非写死 quick-exit
    expect(code).toMatch(/const classify = classifyCodegenSpawnFailure\(/);
    expect(code).toMatch(/kind: classify\.kind/);
  });

  it('C-03：plain 兜底经 pickChannel 的 tryPlain（不再编排层手写 plain 分支）', () => {
    expect(code).toMatch(/pickChannel\(/);
    // tryPlain 回调存在
    expect(code).toMatch(/async \(\) => \{[\s\S]*?spawnAttempt\(cand, ''\)/);
  });
});
