import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { BUSY_TEXT, LOCK_KINDS, createProfileLock, normalizeLockRoot, profileLock } from '../../../electron/el-profile-lock.js';
import { ERR } from '../../../electron/element-args.js';

/**
 * 元素库 1.37 [E1] §3.5 · profile 并发保护（唯一锁源）。
 *
 * 为什么必须单测：「两个 Chrome 用同一个 user-data-dir」的后果是**互相踢人 / profile 损坏**，
 * 而端到端只能看到「第二次点了没反应」。这里的判据是契约写死的两条：
 *   ① 忙时**立即**回「正在运行，请稍候」，**不排队、不静默等待**；
 *   ② 根锁与桶锁互斥（不许「边跑边删」），同桶互斥，不同桶可并行。
 */

const ROOT = 'C:/work/pw/.pm-profile';
const H1 = '0123456789abcdef';
const H2 = 'fedcba9876543210';

describe('§3.5 忙文案：与 element-args.js 的 ERR.busy 逐字同源', () => {
  it('BUSY_TEXT 与 ERR.busy 完全相等（改一处而另一处没改 → 这里红）', () => {
    expect(BUSY_TEXT).toBe(ERR.busy);
    expect(BUSY_TEXT).toBe('正在运行，请稍候');
    expect(createProfileLock().busyText()).toBe(ERR.busy);
  });

  it('占用类型四值 trial / auth / hit / codegen（1.39-③-11a：additive 扩展，auth 不删）', () => {
    // 顺序与原表一致：auth 是 1.37 已交付的既有值，删它属破坏性变更；
    // hit（点验）本轮只进枚举、不产生该 kind 的会话（点验仍用独立 profile，C4 有意的隔离）。
    expect(LOCK_KINDS).toEqual(['trial', 'auth', 'hit', 'codegen']);
  });

  it('1.39-③-11a：codegen 与 trial/auth 共用同一张锁表 —— 独立桶能拿到锁，kind 原样回显', async () => {
    const lock = createProfileLock();
    // ① h1 被 trial 占着时，codegen 在**另一个桶**上能拿到独立锁（不是被整根挡住）
    let codegenResult: any = null;
    let duringSessions: any[] = [];
    await lock.withBucket(ROOT, H1, async () => {
      codegenResult = await lock.withBucket(ROOT, H2, async () => {
        duringSessions = lock.openSessions(ROOT);
        return 'codegen-ok';
      }, 'codegen');
    }, 'trial');
    expect(codegenResult).toEqual({ ok: true, value: 'codegen-ok' });
    // ② kind 必须**原样**回显（白名单外的值会被 kindOf 静默降级成 'trial' —— 这里正是那条判据）
    expect(duringSessions.map((s) => s.kind).sort()).toEqual(['codegen', 'trial']);

    // ③ 同桶仍然互斥（③-11 D1：同桶不可并行），codegen 也吃这条
    let sameBucket: any = null;
    await lock.withBucket(ROOT, H1, async () => {
      sameBucket = await lock.withBucket(ROOT, H1, async () => 'should-not-run', 'codegen');
    }, 'codegen');
    expect(sameBucket).toEqual({ ok: false, code: 'busy', error: BUSY_TEXT });

    // ④ 释放后能重新拿到（finally 释放，codegen 不泄漏锁）
    expect(await lock.withBucket(ROOT, H1, async () => 'again', 'codegen')).toEqual({ ok: true, value: 'again' });
  });
});

describe('§3.5 同桶互斥：忙即回忙，**不排队**', () => {
  it('同桶并发两次 → 第二次立即 { ok:false, code:busy }，且不进入 fn', async () => {
    const lock = createProfileLock();
    let inside = 0;
    let secondResult: any = null;
    await lock.withBucket(ROOT, H1, async () => {
      inside += 1;
      // 在自己持锁的这段时间里再要同一把锁：必须立刻回 busy
      secondResult = await lock.withBucket(ROOT, H1, async () => 'should-not-run');
    });
    expect(inside).toBe(1);
    expect(secondResult).toEqual({ ok: false, code: 'busy', error: BUSY_TEXT });
  });

  it('第一次结束后能重新拿到锁（finally 释放，不泄漏）', async () => {
    const lock = createProfileLock();
    const first = await lock.withBucket(ROOT, H1, async () => 'a');
    const second = await lock.withBucket(ROOT, H1, async () => 'b');
    expect(first).toEqual({ ok: true, value: 'a' });
    expect(second).toEqual({ ok: true, value: 'b' });
    expect(lock.isBusy(ROOT, H1)).toBe(false);
  });

  it('fn 抛异常也要释放锁（否则一次失败会把桶永久锁死）', async () => {
    const lock = createProfileLock();
    await expect(lock.withBucket(ROOT, H1, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(lock.isBusy(ROOT, H1)).toBe(false);
    expect(await lock.withBucket(ROOT, H1, async () => 'ok')).toEqual({ ok: true, value: 'ok' });
  });

  it('不同桶可并行（体检 A 站的桶时，B 站试跑不许被连带挡住）', async () => {
    const lock = createProfileLock();
    let otherHeld: any = null;
    await lock.withBucket(ROOT, H1, async () => {
      otherHeld = await lock.withBucket(ROOT, H2, async () => 'parallel-ok');
    });
    expect(otherHeld).toEqual({ ok: true, value: 'parallel-ok' });
  });

  it('不同工作目录（不同根）互不影响', async () => {
    const lock = createProfileLock();
    const otherRoot = 'D:/other/.pm-profile';
    let cross: any = null;
    await lock.withBucket(ROOT, H1, async () => {
      cross = await lock.withBucket(otherRoot, H1, async () => 'cross-ok');
    });
    expect(cross).toEqual({ ok: true, value: 'cross-ok' });
  });
});

describe('§3.5 根锁：与所有桶锁互斥（不许「边跑边删」）', () => {
  it('有桶在跑时，整根清理立即 busy', async () => {
    const lock = createProfileLock();
    let rootResult: any = null;
    await lock.withBucket(ROOT, H1, async () => {
      rootResult = await lock.withRoot(ROOT, async () => 'cleared');
    });
    expect(rootResult).toEqual({ ok: false, code: 'busy', error: BUSY_TEXT });
  });

  it('根锁持有期间，任何桶（含新桶）都拿不到锁', async () => {
    const lock = createProfileLock();
    let bucketResult: any = null;
    await lock.withRoot(ROOT, async () => {
      bucketResult = await lock.withBucket(ROOT, H2, async () => 'should-not-run');
    });
    expect(bucketResult).toEqual({ ok: false, code: 'busy', error: BUSY_TEXT });
  });

  it('同根第二个清理也 busy（清理不并发）', async () => {
    const lock = createProfileLock();
    let again: any = null;
    await lock.withRoot(ROOT, async () => {
      again = await lock.withRoot(ROOT, async () => 'x');
    });
    expect(again).toEqual({ ok: false, code: 'busy', error: BUSY_TEXT });
  });
});

describe('§3.10-12 不同桶可并行（M3：分桶的存在理由）', () => {
  it('同 root 两个不同 hash **同时**持锁：两者都进入 fn（不是串行）', async () => {
    const lock = createProfileLock();
    const entered: string[] = [];
    const held = (hash: string) => lock.withBucket(ROOT, hash, async () => {
      entered.push(hash);
      // 让出事件循环，确认另一个桶也进来了
      await Promise.resolve();
      expect(lock.isBusy(ROOT, hash)).toBe(true);
      return hash;
    });
    const [a, b] = await Promise.all([held(H1), held(H2)]);
    expect(a).toEqual({ ok: true, value: H1 });
    expect(b).toEqual({ ok: true, value: H2 });
    expect(entered.sort()).toEqual([H1, H2].sort());
  });

  it('h1 忙时 withBucket(root, h2) 仍能进（证伪：不同桶互相阻塞 → 不通过）', async () => {
    const lock = createProfileLock();
    let inner: any = null;
    await lock.withBucket(ROOT, H1, async () => {
      expect(lock.isBusy(ROOT, H1)).toBe(true);
      inner = await lock.withBucket(ROOT, H2, async () => 'h2-ok');
    });
    expect(inner).toEqual({ ok: true, value: 'h2-ok' });
  });

  it('根锁持有期间两个桶都忙（清理不许「边跑边删」的另一面）', async () => {
    const lock = createProfileLock();
    let r1: any = null;
    let r2: any = null;
    await lock.withRoot(ROOT, async () => {
      r1 = await lock.withBucket(ROOT, H1, async () => 'x');
      r2 = await lock.withBucket(ROOT, H2, async () => 'y');
    });
    expect(r1).toMatchObject({ ok: false, code: 'busy' });
    expect(r2).toMatchObject({ ok: false, code: 'busy' });
  });
});

describe('§3.10-13 忙即回（M4：< 200ms、无定时器、fn 只跑 1 次）', () => {
  it('忙回执从发起到返回 < 200ms（阈值 200ms 属项目自定：本机 IPC 往返 < 20ms × 10 余量）', async () => {
    const lock = createProfileLock();
    let busyElapsed = -1;
    await lock.withBucket(ROOT, H1, async () => {
      const t0 = Date.now();
      const r = await lock.withBucket(ROOT, H1, async () => 'nope');
      busyElapsed = Date.now() - t0;
      expect(r).toMatchObject({ ok: false, code: 'busy' });
    });
    expect(busyElapsed).toBeGreaterThanOrEqual(0);
    expect(busyElapsed).toBeLessThan(200);
  });

  it('fn 调用计数 = 1（不是 0 也不是 2），且锁模块里没有 setTimeout / setInterval（不排队、不轮询）', async () => {
    const lock = createProfileLock();
    let calls = 0;
    await lock.withBucket(ROOT, H1, async () => { calls += 1; });
    await lock.withBucket(ROOT, H1, async () => { calls += 1; await lock.withBucket(ROOT, H1, async () => { calls += 1; }); });
    expect(calls).toBe(2);

    const src = fs.readFileSync(path.resolve(__dirname, '../../../electron/el-profile-lock.js'), 'utf8');
    expect(src).not.toMatch(/setTimeout|setInterval|retry|sleep/);
  });
});

describe('R3（review-code high）· 锁键必须做路径归一（否则唯一锁源被绕过）', () => {
  it('normalizeLockRoot：win32 大小写不敏感 + 忽略尾分隔符 → 三种写法同一把锁的键', () => {
    const a = normalizeLockRoot('C:\\Data\\pm\\.pm-profile', 'win32');
    const b = normalizeLockRoot('c:\\data\\pm\\.pm-profile', 'win32');
    const c = normalizeLockRoot('C:\\Data\\pm\\.pm-profile\\', 'win32');
    expect(b).toBe(a);
    expect(c).toBe(a);
    // 「C:/Data」与「C:\Data」是同一目录 → 归一后也必须相等
    expect(normalizeLockRoot('C:/Data/pm/.pm-profile', 'win32')).toBe(a);
  });

  it('normalizeLockRoot：linux 大小写**敏感**（不同目录不许被并成同一把锁）', () => {
    const lower = normalizeLockRoot('/data/pm/.pm-profile', 'linux');
    const upper = normalizeLockRoot('/Data/pm/.pm-profile', 'linux');
    expect(upper).not.toBe(lower);
    // 尾分隔符仍然要收敛（同一目录的两种写法）
    expect(normalizeLockRoot('/data/pm/.pm-profile/', 'linux')).toBe(lower);
  });

  it('同一目录三种写法在**真机**上抢同一把锁（第二次必须 busy）', async () => {
    const lock = createProfileLock();
    const variants = [ROOT, ROOT.toLowerCase(), ROOT + path.sep];
    let second: any = null;
    await lock.withBucket(variants[0], H1, async () => {
      for (const v of variants.slice(1)) {
        second = await lock.withBucket(v, H1, async () => 'should-not-run');
        expect(second, `写法 ${v} 拿到了第二把锁`).toMatchObject({ ok: false, code: 'busy' });
      }
      // isBusy 也要认得这三种写法
      for (const v of variants) expect(lock.isBusy(v, H1), v).toBe(true);
      for (const v of variants) expect(lock.isBusy(v), v).toBe(true);
    });
  });

  it('根路径含 `#` 时不许误配（`C:/a#b` 下的桶锁不能把 `C:/a` 说成忙）', async () => {
    const lock = createProfileLock();
    // 旧实现用 '#' 拼锁键：桶键 = `C:/a#b` + '#' + hash，而 `C:/a` 的 rootHeld 用 startsWith('C:/a#')
    // 判定 → 会把「C:/a#b 下某个桶在跑」误判成「C:/a 整根被占」。
    await lock.withBucket('C:/a#b', H1, async () => {
      expect(lock.isBusy('C:/a'), 'C:/a 被 C:/a#b 的桶锁误配成忙').toBe(false);
      expect(lock.isBusy('C:/a#b')).toBe(true);
    });
    await lock.withRoot('C:/a#b', async () => {
      expect(lock.isBusy('C:/a')).toBe(false);
      expect(lock.isBusy('C:/a#b')).toBe(true);
    });
  });
});

describe('§3.6 openSession：`el:profile-bucket op:list` 的占用回显', () => {
  it('只在占用期间回该桶，kind 缺省 trial，显式 auth 按 auth 记', async () => {
    const lock = createProfileLock();
    let during: any = [];
    await lock.withBucket(ROOT, H1, async () => {
      await lock.withBucket(ROOT, H2, async () => {
        during = lock.openSessions(ROOT);
      }, 'auth');
    });
    const kinds = during.map((s: any) => s.kind).sort();
    expect(kinds).toEqual(['auth', 'trial']);
    expect(during.map((s: any) => s.hash).sort()).toEqual([H1, H2].sort());
    for (const s of during) expect(typeof s.since).toBe('string');
    // 结束后清空
    expect(lock.openSessions(ROOT)).toEqual([]);
  });

  it('isBusy 不带 hash = 问整根；带 hash = 问那一桶', async () => {
    const lock = createProfileLock();
    expect(lock.isBusy(ROOT)).toBe(false);
    await lock.withBucket(ROOT, H1, async () => {
      expect(lock.isBusy(ROOT)).toBe(true);
      expect(lock.isBusy(ROOT, H1)).toBe(true);
      expect(lock.isBusy(ROOT, H2)).toBe(false);
      expect(lock.isBusy('D:/other/.pm-profile')).toBe(false);
    });
  });

  it('生产单例也存在（`ipc-element.js` 只 require 这一份，契约 §9.1「唯一锁源」）', async () => {
    expect(typeof profileLock.withBucket).toBe('function');
    expect(typeof profileLock.withRoot).toBe('function');
    const r = await profileLock.withBucket('C:/singleton-test/.pm-profile', H1, async () => 1);
    expect(r).toEqual({ ok: true, value: 1 });
  });
});
