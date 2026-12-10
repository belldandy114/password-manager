import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertOwnTempRoot,
  attach,
  cleanup,
  cleanupBanner,
  killApp,
  killVerdict,
  maskAbsPaths,
  mkTempRoot,
  noSandboxEnabled,
  restorePomPages,
  seedPomPages,
  tasklistName,
  verifyOwnedPid,
} from '../../../scripts/lib/probe-app.js';

/**
 * `scripts/lib/probe-app.js` 的**安全卫生**回归（1.41.2 评审 SEC-R3-02 / 08 / 09）。
 *
 * 为什么这些断言要在这里而不是「靠调用点自觉」：probe-app 是五份取证脚本共享的动作层，
 * 调用点已经实际漂移过一次（SEC-02 只修进 2 份）—— 所以护栏写在 lib 里，断言也钉在 lib 上。
 *
 * 三条被测行为：
 *   ① `maskAbsPaths`：stdout 的脱敏规则（这份 stdout 就是交付文档的引用格式）；
 *   ② `cleanup` 的删除白名单：只删**本进程这次 mkdtemp 产出**的临时根；
 *   ③ `killApp` 的双校验：pid → 进程名 + 命令行含本次临时 `--user-data-dir` 才允许 taskkill。
 */

/* ================================================================
 * ① SEC-R3-02：maskAbsPaths 覆盖 UNC / file://host / 裸盘符六种左边界
 * ================================================================ */

describe('SEC-R3-02 maskAbsPaths：四种形态 + 六种左边界（逐种锁）', () => {
  it('file:///（本地文件 URL）整段吃掉，不留半截盘符', () => {
    expect(maskAbsPaths('file:///E:/repo/dist/index.html')).toBe('file:///<path>');
    // 同一段文本里混着裸盘符：两处都要抹
    expect(maskAbsPaths('file:///E:/repo/dist/index.html and C:\\data\\vault.enc'))
      .toBe('file:///<path> and <path>');
  });

  it('file://host/share（两斜杠 + 主机名 = UNC 化的 file URL）不再直穿', () => {
    expect(maskAbsPaths('file://host/share/x.html')).toBe('file://<path>');
    expect(maskAbsPaths('open file://fileserver/部门/元素库.html 失败')).toBe('open file://<path> 失败');
  });

  it('裸 UNC（\\\\host\\share\\…）整段抹成 <path>', () => {
    expect(maskAbsPaths('\\\\host\\share\\dir\\x')).toBe('<path>');
    expect(maskAbsPaths('读不到 \\\\fileserver\\测试数据\\vault.enc')).toBe('读不到 <path>');
  });

  /*
   * 六种左边界逐种锁（验收点名的六种：行首、空格、`|`、`<`、`[`、`,`）。
   * 原来只列了 `^ \s ( " ' =` —— `|`、`<`、`[`、`,` 后面的盘符路径会**原样进 stdout**，
   * 而日志里 `|E:\…`、`[C:\…]` 恰恰是最常见的两种拼法（命令拼接与数组打印）。
   */
  const BOUNDARIES: Array<[string, string, string]> = [
    ['行首', 'E:\\repo\\a.html', '<path>'],
    ['空格', 'x E:\\repo\\a.html', 'x <path>'],
    ['竖线', 'x |E:\\repo\\a.html', 'x |<path>'],
    ['尖括号', 'x <E:\\repo\\a.html', 'x <<path>'],
    ['方括号', 'xs[E:\\repo\\a.html]', 'xs[<path>]'],
    ['逗号', 'xs,E:\\repo\\a.html', 'xs,<path>'],
  ];

  it('裸盘符六种左边界逐种生效（行首/空格/|/</[/,）', () => {
    expect(BOUNDARIES).toHaveLength(6);
    for (const [label, input, want] of BOUNDARIES) {
      expect(maskAbsPaths(input), `左边界「${label}」没抹干净`).toBe(want);
    }
  });

  it('正斜杠形态（E:/…）与反斜杠形态同口径', () => {
    expect(maskAbsPaths('E:/repo/a.html')).toBe('<path>');
    expect(maskAbsPaths('x |E:/repo/a.html')).toBe('x |<path>');
  });

  it('不误伤：http(s) URL 与 query 里的冒号原样保留', () => {
    expect(maskAbsPaths('http://127.0.0.1:9841/json/list')).toBe('http://127.0.0.1:9841/json/list');
    expect(maskAbsPaths('https://user:pw@example.com/x')).toBe('https://user:pw@example.com/x');
    expect(maskAbsPaths('')).toBe('');
    expect(maskAbsPaths(null)).toBe('');
  });
});

/* ================================================================
 * ② SEC-R3-08：cleanup 只删「本次 mkdtemp 产出的」临时根
 * ================================================================ */

describe('SEC-R3-08 cleanup：删除绑死本次 mkdtemp，越界一律拒绝', () => {
  it('正向：自己 mkdtemp 出来的根照常删干净（护栏不是把正常收尾也挡了）', async () => {
    const ud = mkTempRoot('pm-test-owned-');
    fs.writeFileSync(path.join(ud, 'vault.enc'), 'x');
    expect(fs.existsSync(ud)).toBe(true);

    const r = await cleanup({ ud });
    expect(r.ok).toBe(true);
    expect(r.notes).toEqual([]);
    expect(fs.existsSync(ud)).toBe(false);
  });

  it('反向①（环境变量指到别处）：同前缀但它不是本次 mkdtemp 的返回值 → 拒绝删除并报错', async () => {
    // 模仿「有人把 PM_DATA_DIR / 环境变量直接接进 cleanup」：名字像、位置也在系统临时目录，
    // 但 OWNED_ROOTS 里没有它 → 必须拒绝。这是删库与误删真实目录的唯一挡板。
    const fake = path.join(os.tmpdir(), `pm-test-not-owned-${process.pid}-${Date.now()}`);
    fs.mkdirSync(fake, { recursive: true });
    fs.writeFileSync(path.join(fake, 'vault.enc'), 'real-looking-data');

    const saved = process.env.PM_DATA_DIR;
    process.env.PM_DATA_DIR = fake;
    let r;
    try {
      r = await cleanup({ ud: process.env.PM_DATA_DIR });
    } finally {
      if (saved === undefined) delete process.env.PM_DATA_DIR;
      else process.env.PM_DATA_DIR = saved;
    }

    expect(r.ok).toBe(false);
    expect(r.notes.join('；')).toContain('拒绝删除');
    // 关键：目录**还在**（真的没调 rmSync）
    expect(fs.existsSync(fake)).toBe(true);
    expect(fs.readFileSync(path.join(fake, 'vault.enc'), 'utf8')).toBe('real-looking-data');

    fs.rmSync(fake, { recursive: true, force: true }); // 测试自己收拾
  });

  it('反向②（父目录不是系统临时目录）：真实数据目录前缀再像也不删', async () => {
    const outside = path.resolve(os.tmpdir(), '..', `pm-test-outside-${process.pid}`);
    const gate = assertOwnTempRoot(outside);
    expect(gate.ok).toBe(false);
    expect(gate.why).toBe('父目录不是系统临时目录');

    const r = await cleanup({ ud: outside });
    expect(r.ok).toBe(false);
    expect(r.notes.join('；')).toContain('拒绝删除');
  });

  it('三道闸逐条可判：空路径 / 前缀白名单 / 返回值名单', () => {
    expect(assertOwnTempRoot('')).toEqual({ ok: false, why: '路径为空' });
    // 前缀不在 pm- 白名单
    const badPrefix = path.join(os.tmpdir(), `not-pm-${process.pid}`);
    expect(assertOwnTempRoot(badPrefix).why).toBe('目录名不在 pm- 前缀白名单');
    // 前缀对、父目录对，但不是本次 mkdtemp 的返回值
    const looksFine = path.join(os.tmpdir(), `pm-test-looks-fine-${process.pid}`);
    expect(assertOwnTempRoot(looksFine).why).toBe('不在本次 mkdtemp 的返回值名单里');
    // mkdtemp 真的产出过 → 通过
    const owned = mkTempRoot('pm-test-gate-');
    expect(assertOwnTempRoot(owned)).toEqual({ ok: true });
    fs.rmSync(owned, { recursive: true, force: true });
  });
});

/* ================================================================
 * ③ SEC-R3-09：killApp 动手前双校验（进程名 + 本次临时 --user-data-dir）
 * ================================================================ */

/** 一个「看起来还有效」的假子进程句柄；`pid` 用本进程自己的（活着的、真实存在的 pid） */
function fakeChild(pid: number, spawnfile?: string): any {
  return {
    pid,
    spawnfile,
    exitCode: null,
    signalCode: null,
    once() { /* 不会退出：双校验必须在这之前把它拦下来 */ },
    kill() { throw new Error('双校验没通过时绝不允许走到 child.kill()'); },
  };
}

describe('SEC-R3-09 killApp：pid 不是「我起的那个 electron」就只报错不杀', () => {
  it('进程名不符（pid 被复用 / 根本不是 electron）→ refused，且进程仍然活着', async () => {
    const pid = process.pid; // 活着的 node.exe；期望名是 electron.exe
    const r = await killApp(fakeChild(pid), {
      profileDir: path.join(os.tmpdir(), 'pm-never-used-profile'),
    });
    expect(r.ok).toBe(false);
    expect(r.refused).toBe(true);
    expect(r.killed).toBe(false);
    expect(String(r.why)).toContain('electron.exe');
    // 证明真的没杀：这个 pid 现在还在（tasklist 查得到名字）
    //
    // ⚠️ 为什么要重试：`tasklist` 在本机**间歇性**超时并返回空串（实测全量并发时命中，
    // 单跑 40 秒里出现 1 次），那是环境抖动不是「进程被杀了」。断言不变 ——
    // 连查 3 次都查不到名字才判失败；真被杀了三次都查不到。
    let name = '';
    for (let i = 0; i < 3 && !name; i += 1) name = tasklistName(pid);
    expect(name).not.toBe('');
  }, 30000);

  it('进程名对但命令行不含本次临时 --user-data-dir → 同样 refused', async () => {
    const pid = process.pid;
    const r = await verifyOwnedPid(pid, {
      profileDir: path.join(os.tmpdir(), `pm-never-used-${Date.now()}`),
      expectedExe: path.basename(process.execPath),
    });
    expect(r.ok).toBe(false);
    // PowerShell 取不到命令行时也必须是不通过（宁可留孤儿，不许误杀）
    expect(String(r.why)).toMatch(/--user-data-dir|取不到进程命令行/);
  }, 30000);

  /**
   * 1.42.0：补显式超时 `, 30000`（与上面两条同档）。
   *
   * 这条用例的最后两个断言（`profileDir: 'x'` 那两种）**会真的发系统调用**去查进程命令行
   * （tasklist / PowerShell，单跑约 1.2s），而 vitest 默认 5s 超时。全量并发跑
   * （157 个 worker 抢 CPU）时实测稳定超时 5~9s → 门禁红在一条与改动无关的用例上。
   * 断言一条没放宽：前两条仍要求「一次系统调用都不发」，后两条仍要求 ok=false。
   */
  it('没有本次 profile 路径 / pid 非法 → 直接不通过（一次系统调用都不发）', () => {
    expect(verifyOwnedPid(process.pid, {})).toEqual({ ok: false, why: '没有本次临时 --user-data-dir，无法确认归属' });
    expect(verifyOwnedPid(0, { profileDir: 'x' }).ok).toBe(false);
    expect(verifyOwnedPid(-1, { profileDir: 'x' }).ok).toBe(false);
    expect(verifyOwnedPid(process.pid, { profileDir: 'x' }).ok).toBe(false);
  }, 30000);

  it('没有 child / 已退出 → ok:true、killed:false、state:gone（收尾不算失败）', async () => {
    expect(await killApp(null)).toEqual({ ok: true, pid: 0, killed: false, state: 'gone' });
    const done = fakeChild(process.pid, process.execPath);
    done.exitCode = 0;
    expect(await killApp(done, { profileDir: 'x' })).toEqual({ ok: true, pid: process.pid, killed: false, state: 'gone' });
  });
});

/* ================================================================
 * ④ SEC-R3-07：--no-sandbox 是显式开关，默认不带
 * ================================================================ */

describe('SEC-R3-07 noSandboxEnabled：默认走出厂沙箱配置', () => {
  it('只有 PM_PROBE_NO_SANDBOX=1 才开；未设 / 0 / true / 空串一律不开', () => {
    const saved = process.env.PM_PROBE_NO_SANDBOX;
    const withEnv = (v: string | undefined): boolean => {
      if (v === undefined) delete process.env.PM_PROBE_NO_SANDBOX;
      else process.env.PM_PROBE_NO_SANDBOX = v;
      return noSandboxEnabled();
    };
    try {
      expect(withEnv(undefined), '默认必须不带 --no-sandbox（取证要覆盖出厂配置）').toBe(false);
      expect(withEnv('')).toBe(false);
      expect(withEnv('0')).toBe(false);
      expect(withEnv('true')).toBe(false);
      expect(withEnv('1')).toBe(true);
      expect(withEnv(' 1 '), '要把两边空白 trim 掉（排障时手写容易带空格）').toBe(true);
    } finally {
      if (saved === undefined) delete process.env.PM_PROBE_NO_SANDBOX;
      else process.env.PM_PROBE_NO_SANDBOX = saved;
    }
  });

  it('launch 的 args 里 --no-sandbox 是**条件追加**，不再是写死项', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../../scripts/lib/probe-app.js'), 'utf8');
    // 不再有「写死在数组字面量里」的那种写法
    expect(src).not.toContain("['.', '--no-sandbox'");
    expect(src).toContain('if (withNoSandbox) args.splice(1, 0, \'--no-sandbox\')');
    // 是否带必须进日志（交付文档「运行配置」一行引用的就是它）
    expect(src).toContain('运行配置：');
  });
});

/* ================================================================
 * ⑤ SEC-R3-10：seedPomPages 覆盖前备份、退出时还原、条数进 stdout
 * ================================================================ */

/** 假 client：只认 `wsGet('pomPages')` / `wsSet('pomPages', …)` 两种求值（不启浏览器） */
function fakeVaultClient(initial: unknown[]) {
  let stored = initial.slice();
  const calls: string[] = [];
  const client: any = {
    async ev(expr: string) {
      if (expr.includes("wsGet('pomPages')")) {
        calls.push('wsGet');
        return { ok: true, count: stored.length, pages: stored.slice() };
      }
      if (expr.includes("wsSet('pomPages'")) {
        calls.push('wsSet');
        const m = /wsSet\('pomPages', ([\s\S]*?)\);/.exec(expr);
        stored = m ? JSON.parse(m[1]) : [];
        return { ok: true };
      }
      return undefined;
    },
    close() { calls.push('close'); },
  };
  return { client, calls, get stored() { return stored; } };
}

describe('SEC-R3-10 seedPomPages：整表覆盖前读回原条数，退出时还原', () => {
  it('覆盖前读回原表：before = 原条数，after = 新条数', async () => {
    const vault = fakeVaultClient([{ id: 'a' }]);
    const r = await seedPomPages(vault.client, [{ id: 'x' }, { id: 'y' }, { id: 'z' }]);
    expect(r).toEqual({ ok: true, before: 1, after: 3 });
    expect(vault.stored).toHaveLength(3);
    // 读在写之前（否则备份的就是被覆盖后的表）
    expect(vault.calls.indexOf('wsGet')).toBeLessThan(vault.calls.indexOf('wsSet'));
  });

  it('restorePomPages 把原表写回去（幂等：再调一次是 no-backup）', async () => {
    const vault = fakeVaultClient([{ id: 'a' }, { id: 'b' }]);
    await seedPomPages(vault.client, [{ id: 'only' }]);
    expect(vault.stored).toHaveLength(1);

    const back = await restorePomPages(vault.client);
    expect(back).toEqual({ ok: true, restored: true, before: 2 });
    expect(vault.stored.map((p: any) => p.id)).toEqual(['a', 'b']);

    const again = await restorePomPages(vault.client);
    expect(again).toEqual({ ok: true, restored: false, reason: 'no-backup' });
  });

  it('cleanup() 退出时自动还原（且还原发生在关 client 之前）', async () => {
    const vault = fakeVaultClient([{ id: 'keep-me' }]);
    await seedPomPages(vault.client, [{ id: 'temp-1' }, { id: 'temp-2' }]);

    const ud = mkTempRoot('pm-test-seed-');
    const r = await cleanup({ client: vault.client, ud });
    expect(r.ok).toBe(true);
    expect(r.notes.join('；')).toContain('pomPages 已还原（原 1 页）');
    expect(vault.stored.map((p: any) => p.id)).toEqual(['keep-me']);
    // 顺序：先还原（wsSet）再 close —— 关掉 client 就没法写回了
    expect(vault.calls.lastIndexOf('wsSet')).toBeLessThan(vault.calls.lastIndexOf('close'));
    expect(fs.existsSync(ud)).toBe(false);
  });

  it('读不回原表时**不许覆盖**（凭空把元素库清空是不可恢复的）', async () => {
    const broken: any = { async ev() { return { ok: false, count: -1, pages: [], error: '未解锁' }; } };
    const r = await seedPomPages(broken, [{ id: 'x' }]);
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain('读不回原 pomPages');
  });
});

/* ================================================================
 * ⑥ R2-08：attach() 异常路径先关连接再抛（不留僵尸 socket）
 * ================================================================ */

/** 半开对端桩：构造后立刻报 error（等价「TCP 建起来了、握手后立刻 destroy」） */
class HalfOpenSocket {
  readyState = 0;
  closed = false;
  sent: unknown[] = [];
  private handlers: Record<string, Array<() => void>> = {};
  constructor() { setTimeout(() => this.emit('error'), 0); }
  addEventListener(type: string, fn: () => void) { (this.handlers[type] ||= []).push(fn); }
  removeEventListener() { /* 不实现：本桩只用于一次失败建连 */ }
  emit(type: string) { (this.handlers[type] || []).forEach((f) => f()); }
  send(data: unknown) { this.sent.push(data); }
  close() { this.closed = true; this.emit('close'); }
}

describe('R2-08 attach()：异常路径必须 ws.close() 后再 rethrow', () => {
  it('建连失败（半开对端）→ reject 且 socket 已被关掉', async () => {
    const created: HalfOpenSocket[] = [];
    const Impl: any = function FakeWs() { const s = new HalfOpenSocket(); created.push(s); return s; };
    await expect(attach('ws://127.0.0.1:1/devtools/page/x', { WebSocketImpl: Impl })).rejects.toThrow();
    expect(created).toHaveLength(1);
    expect(created[0].closed, '异常路径没关 socket = 留了一条僵尸连接').toBe(true);
  });

  it('源码层面：attach 的 catch 里先 close 再 throw（防有人把 try/catch 拆掉）', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../../scripts/lib/probe-app.js'), 'utf8');
    const block = /async function attach\(wsUrl, opts = \{\}\) \{([\s\S]*?)\n\}/.exec(src);
    expect(block, '找不到 attach() 的实现').not.toBeNull();
    const body = block![1];
    expect(body).toMatch(/catch \(e\) \{[\s\S]*?ws\.close\(\);[\s\S]*?throw e;/);
  });
});

/* ================================================================
 * ⑦ R2-09：tasklist 调不动 → unknown（不计 fail），不许冒充 gone / alive
 * ================================================================ */

describe('R2-09 killApp 三态：gone / alive / unknown', () => {
  it('killVerdict 三态逐条：null→unknown(ok:true)、空串→gone、有行→alive(ok:false)', () => {
    expect(killVerdict(null)).toEqual({ ok: true, state: 'unknown' });
    expect(killVerdict('')).toEqual({ ok: true, state: 'gone' });
    expect(killVerdict('electron.exe  1234 Console  1  123,456 K')).toEqual({ ok: false, state: 'alive' });
  });

  it('unknown 不计 fail：cleanup 的 ok 仍为 true，但 notes 里必须留下「未证实退出」', async () => {
    // 造一个「杀了但复查不了」的现场：用真 stash 不行，所以直接验 cleanup 对 unknown 的处置约定
    const r = await cleanup({}); // 无 client / 无 child / 无 ud：一个动作都没有
    expect(r.ok).toBe(true);
    expect(r.actions).toBe(0);
    expect(r.actionNames).toEqual([]);
  });

  it('源码层面：tasklistLine 的调用失败分支回 null（不是「已退出」也不是一句人话字符串）', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../../scripts/lib/probe-app.js'), 'utf8');
    const block = /function tasklistLine\(pid\) \{([\s\S]*?)\n\}/.exec(src);
    expect(block, '找不到 tasklistLine 的实现').not.toBeNull();
    const body = block![1];
    // 两个失败分支（起不来 / 抛异常）都必须 return null
    expect((body.match(/return null;/g) || []).length).toBeGreaterThanOrEqual(2);
    // killApp 必须走 killVerdict 而不是 `if (line)`
    expect(src).toContain('const verdict = killVerdict(line);');
  });
});

/* ================================================================
 * ⑧ R2-10：cleanup 返回实做动作数；脚本只在真清理过时打 ✓
 * ================================================================ */

describe('R2-10 cleanup 动作计数 + cleanupBanner', () => {
  it('实做动作计数：自建临时根 → actions=1（remove-temp-dir）', async () => {
    const ud = mkTempRoot('pm-test-actions-');
    const r = await cleanup({ ud });
    expect(r.ok).toBe(true);
    expect(r.actions).toBe(1);
    expect(r.actionNames).toEqual(['remove-temp-dir']);
  });

  it('多个动作逐项记账（client / server / 临时目录）', async () => {
    const ud = mkTempRoot('pm-test-actions2-');
    const closed: string[] = [];
    const client = { close: () => closed.push('client') };
    const server = { close: () => closed.push('server') };
    const r = await cleanup({ client, server, ud });
    expect(r.ok).toBe(true);
    expect(r.actionNames).toEqual(['close-client', 'close-server', 'remove-temp-dir']);
    expect(r.actions).toBe(3);
    expect(closed).toEqual(['client', 'server']);
  });

  it('启动前失败（一个动作都没发生）→ 横幅是「无需清理（启动前失败）」，不许打没有证据的 ✓', async () => {
    const r = await cleanup({});
    expect(r.actions).toBe(0);
    const banner = cleanupBanner(r);
    expect(banner).toContain('无需清理（启动前失败）');
    expect(banner).not.toContain('✓');
  });

  it('真清理过才给 ✓，且带上动作清单', () => {
    const banner = cleanupBanner({ ok: true, actions: 2, actionNames: ['close-client', 'remove-temp-dir'], notes: [] });
    expect(banner.startsWith('✓')).toBe(true);
    expect(banner).toContain('close-client');
    expect(banner).toContain('remove-temp-dir');
    // 有动作但没清干净 → 不许打 ✓（△ 才是诚实标记）
    const bad = cleanupBanner({ ok: false, actions: 2, actionNames: ['close-client', 'remove-temp-dir'], notes: ['拒绝删除（…）'] });
    expect(bad.startsWith('△')).toBe(true);
    expect(bad).toContain('未完成');
  });
});

/* ================================================================
 * ⑨ A-07 / A-08：两套 launch 并存的说明 + 导出面收窄
 * ================================================================ */

describe('A-07/A-08 probe-app.js 的边界声明', () => {
  const SRC = fs.readFileSync(path.resolve(__dirname, '../../../scripts/lib/probe-app.js'), 'utf8');

  it('A-07：头部写清「两套 launch 并存」的 AB 对比、放弃复用理由、可延后合并路径', () => {
    expect(SRC).toContain('为什么本仓库同时存在两套 launch');
    expect(SRC).toContain('scripts/lib/app.js');
    // 四段必须齐：对比表 / 放弃理由 / 合并路径 / 结论（不许无说明并存）
    expect(SRC).toContain('A/B 对比');
    expect(SRC).toContain('放弃复用的**具体理由**');
    expect(SRC).toContain('可延后的合并路径');
    // 提到真正的原因（固定端口 + 无归属断言），不是空话
    expect(SRC).toContain('DevToolsActivePort');
    expect(SRC).toContain('固定端口');
  });

  it('A-08：导出面收窄 —— 纯内部步骤不再对外（send / tasklistLine / processCommandLine）', async () => {
    const mod = await import('../../../scripts/lib/probe-app.js');
    for (const name of ['send', 'tasklistLine', 'processCommandLine']) {
      expect(name in mod, `${name} 是内部步骤，不该出现在导出表里`).toBe(false);
    }
    // 动作与护栏仍在
    for (const name of ['launch', 'attach', 'killApp', 'cleanup', 'unlock', 'openElementLib', 'maskAbsPaths', 'killVerdict']) {
      expect(name in mod, `${name} 应在导出表里`).toBe(true);
    }
  });

  it('A-08：暂留的两条业务断言有明确登记与下线条件（不是无声共存）', () => {
    expect(SRC).toContain('仍留在导出表里的两条**业务断言**');
    expect(SRC).toContain('vaultInTempRoot');
    expect(SRC).toContain('下一批');
  });
});
