/**
 * 需求① 「启动免密 × 自动锁定」gate 的判定测试（1.39.0 / 契约 §1.5、§1.8）。
 *
 * 为什么先写这一份：gate 是本轮**唯一**「关掉一条安全防线」的判定式，
 * 它的错误方向不对称 —— 少抑制只是多锁一次（用户点一下就好），
 * 多抑制则是「免密不可用 / 手输登录」时也永不锁定（**秘密留在屏幕上**）。
 * 所以反向用例（T6/T7/T8）先于 happy path 写，且每条都断言「必须照常锁」。
 *
 * 判定式固定为（契约 1.39-①-11）：
 *   suppress = available === true && enabled === true && sessionOrigin === 'autologin'
 * 缺一条即照常锁定。
 */

import { describe, expect, it } from 'vitest';

import {
  AUTOLOCK_GATE_ATTR_VALUES, AUTOLOCK_NOTICE_TEXT, DEFAULT_AUTO_LOCK_DELAY_MS,
  MAX_CODEGEN_WORKDIR_LEN, decideAutoLockGate, getAutoLockDelayDiagnostics, normalizeAutoLockDelayMs,
  sanitizeCodegenWorkDir, shouldAutoLockDecision, shouldAutoLockNow,
} from '../autoLockGate';
import type { SessionOrigin } from '../autoLockGate';

const BASE = { available: true, enabled: true, sessionOrigin: 'autologin' as const, isLocked: false };

describe('三条件 AND（契约 1.39-①-11 / AC-AL-02）', () => {
  it('三条件齐备 → 抑制自动锁定，gate = suppressed-autologin', () => {
    const g = decideAutoLockGate(BASE);
    expect(g.suppress).toBe(true);
    expect(g.gate).toBe('suppressed-autologin');
    expect(g.available).toBe(true);
    expect(g.enabled).toBe(true);
    expect(g.sessionOrigin).toBe('autologin');
  });

  it('gate 取值只有契约 ①-12 的三个（idle / suppressed-autologin / suppressed-manual）', () => {
    expect(AUTOLOCK_GATE_ATTR_VALUES).toEqual(['idle', 'suppressed-autologin', 'suppressed-manual']);
  });
});

/* ================================================================
   反向用例（不许只有 happy path）
   ================================================================ */

describe('T6（AC-AL-07）：免密 enabled=true 但 available=false → 照常锁', () => {
  it('available=false 时即使 enabled=true、sessionOrigin=autologin 也不抑制', () => {
    const g = decideAutoLockGate({ ...BASE, available: false });
    expect(g.suppress).toBe(false);
    expect(g.gate).toBe('idle');
    // 安全兜底的可见提示（契约 ①-11d）
    expect(AUTOLOCK_NOTICE_TEXT.unavailable).toBe('启动免密当前不可用（系统安全存储缺失），自动锁定照常生效');
  });
});

describe('T7（AC-AL-13）：本次是手输密码登录 → 照常锁', () => {
  it('sessionOrigin=password 时 available/enabled 都为真也不抑制', () => {
    const g = decideAutoLockGate({ ...BASE, sessionOrigin: 'password' });
    expect(g.suppress).toBe(false);
    expect(g.gate).toBe('idle');
  });

  it('sessionOrigin=null（未解锁 / 刚锁过）同样不抑制', () => {
    const g = decideAutoLockGate({ ...BASE, sessionOrigin: null });
    expect(g.suppress).toBe(false);
  });
});

describe('T8（AC-AL-14）：锁定后重置 sessionOrigin，重新手输登录仍照常锁', () => {
  it('先 autologin 抑制，锁定后（origin 复位 null）再登录成 password → 不抑制', () => {
    const suppressed = decideAutoLockGate(BASE);
    expect(suppressed.suppress).toBe(true);
    // ①-11b：session:lock 成功后 origin 必须复位（这里模拟复位后的两次判定）
    const afterLock = decideAutoLockGate({ ...BASE, sessionOrigin: null, isLocked: true });
    expect(afterLock.suppress).toBe(false);
    // AC-AL-04 的信号侧：锁定态 gate 报 suppressed-manual（说明「为什么在登录页」）
    expect(afterLock.gate).toBe('suppressed-manual');
    const afterManualLogin = decideAutoLockGate({ ...BASE, sessionOrigin: 'password' });
    expect(afterManualLogin.suppress).toBe(false);
  });
});

describe('关闭免密后立即恢复（AC-AL-03：不重启、不重新登录）', () => {
  it('enabled 由 true 翻 false，同一会话内下一次判定即不再抑制', () => {
    expect(decideAutoLockGate(BASE).suppress).toBe(true);
    const off = decideAutoLockGate({ ...BASE, enabled: false });
    expect(off.suppress).toBe(false);
    expect(off.gate).toBe('idle');
  });
});

/* ================================================================
   定时器侧：gate 只决定「自动锁定的触发」，不碰手动锁定
   ================================================================ */

describe('shouldAutoLockNow：只给 autoLock 定时器用', () => {
  it('空转够久 + 未抑制 → 该锁', () => {
    expect(shouldAutoLockNow({ suppress: false, idleMs: 61_000, delayMs: 60_000 })).toBe(true);
  });

  it('空转不够久 → 不锁（与 gate 无关）', () => {
    expect(shouldAutoLockNow({ suppress: false, idleMs: 30_000, delayMs: 60_000 })).toBe(false);
  });

  it('已抑制 → 空转再久也不锁（免密生效期）', () => {
    expect(shouldAutoLockNow({ suppress: true, idleMs: 600_000, delayMs: 60_000 })).toBe(false);
  });

  it('手动锁定不被抑制：本模块不导出任何「拦截手动锁定」的入口（gate 只有 shouldAutoLockNow 一个消费方）', async () => {
    const mod = await import('../autoLockGate');
    expect(Object.keys(mod).filter((k) => /manual/i.test(k))).toEqual([]);
    // 手动锁定的语义在 App.handleLock（契约 ①-06：MUST NOT 在 session:lock 里加免密分支）
    const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../../App.tsx', import.meta.url), 'utf8'));
    const body = src.slice(src.indexOf('const handleLock = useCallback'), src.indexOf('// Ref to always call the latest handleLock'));
    expect(body).not.toMatch(/__pmAutoLock/);
    expect(body).not.toMatch(/decideAutoLockGate|shouldAutoLockNow/);
    expect(body).not.toMatch(/autoLockState/);
  });
});

/* ================================================================
   共享态（utils/autoLockState.ts）与 App 接线：把「判定式对不对」升级成「接线接没接」
   ================================================================ */
describe('共享态：T8 的 store 侧（锁定复位 → 手输登录仍照常锁）', () => {
  it('autologin → 抑制；resetSessionOrigin（锁定后）→ 不抑制；再 password → 仍不抑制', async () => {
    const st = await import('../autoLockState');
    st.__resetAutoLockStateForTest();
    st.setAutoUnlockAvailability({ available: true, enabled: true });
    st.setSessionOrigin('autologin');
    const g = () => decideAutoLockGate({ ...st.getAutoLockSnapshot() });
    expect(g().suppress).toBe(true);
    expect(g().gate).toBe('suppressed-autologin');

    st.resetSessionOrigin();                      // ← App 的 isLocked effect 做的事
    expect(g().suppress).toBe(false);
    expect(g().sessionOrigin).toBeNull();

    st.setSessionOrigin('password');              // ← session:unlock 成功
    expect(g().suppress).toBe(false);
    expect(g().gate).toBe('idle');
    st.__resetAutoLockStateForTest();
  });

  it('订阅：状态变了会通知（App/Settings 的 useSyncExternalStore 依赖它）', async () => {
    const st = await import('../autoLockState');
    st.__resetAutoLockStateForTest();
    let hits = 0;
    const off = st.subscribeAutoLock(() => { hits += 1; });
    st.setAutoUnlockAvailability({ available: true, enabled: false });
    st.setSessionOrigin('password');
    expect(hits).toBe(2);
    st.setSessionOrigin('password');              // 同值不重复通知
    expect(hits).toBe(2);
    off();
    st.setSessionOrigin(null);
    expect(hits).toBe(2);
    st.__resetAutoLockStateForTest();
  });
});

describe('App / Settings 接线（源码行程线，防「判定式写了但没接上」）', () => {
  const read = (rel: string) => import('node:fs').then((fs) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));

  it('App：启动时序写 available/enabled；自动解锁 → autologin；手动登录 → password', async () => {
    const src = await read('../../App.tsx');
    // R7（AR-04）：feeder 必须严格 === true（缺字段不得被当成「可用」）
    expect(src).toMatch(/setAutoUnlockAvailability\(\{ available: status\.data\.available === true/);
    expect(src).not.toMatch(/available: status\.data\.available !== false/);
    expect(src).toMatch(/applyUnlockedState\(data\.vault, 'autologin'\)/);
    expect(src).toMatch(/applyUnlockedState\(result\.data, 'password'\)/);
  });

  it('App：autoLockEnabled=false 不注册自动锁定 interval（visibilitychange 仍保留，判定短路）', async () => {
    const src = await read('../../App.tsx');
    expect(src).toMatch(/const autoLockEnabled = useStore\.getState\(\)\.settings\.autoLockEnabled !== false/);
    expect(src).toMatch(/if \(autoLockEnabled\) \{\s*autoLockRef\.current = setInterval\(checkLock, 10000\);/);
    expect(src).toMatch(/else if \(autoLockRef\.current\) \{[\s\S]{0,160}?clearInterval\(autoLockRef\.current\)/);
    // 总开关关闭时走带 disabled 入参的判定（与纯函数短路同一口径）
    expect(src).toMatch(/shouldAutoLockDecisionRaw\(input, enabled\)/);
  });

  it('App：checkLock 走 shouldAutoLockNow + 三条件重算；锁定时复位 sessionOrigin', async () => {
    const src = await read('../../App.tsx');
    // R6：走带守卫的 shouldAutoLockDecision（delayMs 脏值回落默认档，不 fail-open）
    expect(src).toMatch(/shouldAutoLockDecision\(\{ suppress: live\.suppress, idleMs, delayMs \}\)/);
    expect(src).toMatch(/decision\.fellBack/);
    // R9：in-flight 守卫（interval 与 visibilitychange 双触发时只锁一次）
    expect(src).toMatch(/if \(lockingRef\.current\) return;/);
    expect(src).toMatch(/decideAutoLockGate\(\{/);
    expect(src).toMatch(/if \(isLocked\) resetSessionOrigin\(\);/);
  });

  it('App：可观测信号落地（data-autolock-gate 三值 + __pmAutoLock 计数与三条件原值）', async () => {
    const src = await read('../../App.tsx');
    expect(src).toMatch(/data-autolock-gate=\{autoLockGate\.gate\}/);
    expect(src).toMatch(/data-autolock-suppress=\{autoLockGate\.suppress \? '1' : '0'\}/);
    // 锁屏态也要能断言（AC-AL-04 的手动锁定 gate 值）：属性同时挂在锁屏容器上
    const lockedBranch = src.slice(src.indexOf('if (isLocked) {'), src.indexOf('// Main app layout'));
    expect(lockedBranch).toMatch(/data-autolock-gate=\{autoLockGate\.gate\}/);
    expect(src).toMatch(/__pmAutoLock/);
    expect(src).toMatch(/get checks\(\) \{ return stats\.checks; \}/);
    expect(src).toMatch(/sessionOrigin: autoLockGate\.sessionOrigin/);
  });

  it('AC-AL-08：`auth:auto-unlock-status` 在 App 里只有 1 处调用（启动时序），轮询里 0 命中', async () => {
    const src = await read('../../App.tsx');
    const callSites = src.match(/authAutoUnlockStatus\(/g) || [];
    expect(callSites).toHaveLength(1);
    const checkLockBody = src.slice(src.indexOf('const checkLock = () =>'), src.indexOf('let lastTouchSentAt'));
    expect(checkLockBody).not.toMatch(/authAutoUnlockStatus|authAutoUnlock\(/);
  });

  it('Settings：两条常显提示（gate=suppressed-autologin / available=false && enabled）', async () => {
    const src = await read('../../pages/Settings.tsx');
    expect(src).toMatch(/data-autolock-notice>/);                 // 无值属性 = gate 提示
    expect(src).toMatch(/data-autolock-notice="unavailable"/);
    expect(src).toMatch(/AUTOLOCK_NOTICE_TEXT\.suppressed/);
    expect(src).toMatch(/AUTOLOCK_NOTICE_TEXT\.unavailable/);
  });
});
/* ================================================================
   R6 / R17（第 1 轮评审）：`delayMs` 守卫 + 脏输入边界
   ----------------------------------------------------------------
   `delayMs` 来自 `settings.autoLockDelay * 60000`，而 `settings:save` 只做键白名单、**不做值校验**
   （`electron/ipc-entries.js`）→ 旧 settings.json / 手改文件 / 契约外写入都可能给出脏值：
   - `delayMs === 0` → 每个 tick 都锁（把用户锁在门外）；
   - `delayMs === NaN`（`autoLockDelay: undefined | "abc"`）→ `idleMs >= NaN` **恒 false** →
     **永不自动锁定** —— 这是 fail-open，秘密常驻屏幕，比多锁几次严重得多。
   守卫必须让两种坏方向都落到「照常锁」，不许任何一条 fail-open。
   ================================================================ */
describe('R6：delayMs 脏值不得 fail-open（0 / NaN / 负数 / 非数字）', () => {
  it('delayMs=0 不当作「立刻锁」，回落到默认档并照常锁（不是每 tick 都锁）', () => {
    const r = shouldAutoLockDecision({ suppress: false, idleMs: 1_000, delayMs: 0 });
    expect(r.fellBack).toBe(true);
    expect(r.usedDelayMs).toBe(DEFAULT_AUTO_LOCK_DELAY_MS);
    expect(r.should).toBe(false); // 1s 空转 < 默认档 → 不锁
  });

  it('delayMs=NaN **不许**变成「永不锁」：按默认档判定，空转超默认档就锁', () => {
    const r = shouldAutoLockDecision({ suppress: false, idleMs: DEFAULT_AUTO_LOCK_DELAY_MS + 1, delayMs: Number.NaN });
    expect(r.fellBack).toBe(true);
    expect(r.usedDelayMs).toBe(DEFAULT_AUTO_LOCK_DELAY_MS);
    expect(r.should).toBe(true); // ← 若是 fail-open，这里会是 false
  });

  it('delayMs=负数 / Infinity / 字符串数字 都回落默认档', () => {
    for (const bad of [-1, -60_000, Number.POSITIVE_INFINITY, '600000' as unknown as number]) {
      const r = shouldAutoLockDecision({ suppress: false, idleMs: DEFAULT_AUTO_LOCK_DELAY_MS + 1, delayMs: bad });
      expect(r.fellBack).toBe(true);
      expect(r.usedDelayMs).toBe(DEFAULT_AUTO_LOCK_DELAY_MS);
      expect(r.should).toBe(true);
    }
  });

  it('合法 delayMs 原样使用，不回落', () => {
    const r = shouldAutoLockDecision({ suppress: false, idleMs: 61_000, delayMs: 60_000 });
    expect(r.fellBack).toBe(false);
    expect(r.usedDelayMs).toBe(60_000);
    expect(r.should).toBe(true);
  });

  it('抑制期仍然不锁（守卫不能把抑制态翻掉）', () => {
    const r = shouldAutoLockDecision({ suppress: true, idleMs: 10 * DEFAULT_AUTO_LOCK_DELAY_MS, delayMs: 0 });
    expect(r.fellBack).toBe(true); // 脏值照样被记下来（便于排查）
    expect(r.should).toBe(false);  // 但抑制优先
  });
});

describe('R7 / R17：available 脏值不得被当成「可用」', () => {
  it('available 缺字段（undefined）→ 不抑制（严格 === true）', () => {
    const g = decideAutoLockGate({ available: undefined as unknown as boolean, enabled: true, sessionOrigin: 'autologin' });
    expect(g.suppress).toBe(false);
    expect(g.available).toBe(false);
    expect(g.gate).toBe('idle');
  });

  it.each([null, 1, 'true', {}])('available=%j 同样不抑制', (bad) => {
    const g = decideAutoLockGate({ available: bad as unknown as boolean, enabled: true, sessionOrigin: 'autologin' });
    expect(g.suppress).toBe(false);
  });

  it('sessionOrigin 脏字符串（大小写/空串）不被当成 autologin', () => {
    for (const bad of ['AUTOLOGIN', ' autologin', 'autologin ', '', 'password']) {
      const g = decideAutoLockGate({ available: true, enabled: true, sessionOrigin: bad as unknown as SessionOrigin });
      expect(g.suppress).toBe(false);
    }
  });
});

describe('R17：workDir 超限 / 脏值的渲染层守卫', () => {
  it('超长 workDir（> MAX）被拒，不发给主进程', () => {
    const long = 'D:\\' + 'x'.repeat(MAX_CODEGEN_WORKDIR_LEN);
    expect(sanitizeCodegenWorkDir(long)).toEqual({ ok: false, reason: 'too-long' });
  });

  it('非字符串 / 空白 workDir 被当成「没指定」（不报错、交给主进程回退 userData）', () => {
    expect(sanitizeCodegenWorkDir(undefined)).toEqual({ ok: true });
    expect(sanitizeCodegenWorkDir('   ')).toEqual({ ok: true });
    expect(sanitizeCodegenWorkDir(42 as unknown as string)).toEqual({ ok: true });
  });

  it('正常 workDir 原样透传', () => {
    expect(sanitizeCodegenWorkDir('D:\\pm-el')).toEqual({ ok: true, value: 'D:\\pm-el' });
  });
});
/* ================================================================
   第 2 轮评审：N4（delayFellBack 可断言）+ N5（AutoUnlockCard 归一补漏）
   ================================================================ */
describe('N4 / N5：回落可观测 + 归一方向唯一', () => {
  const read = (rel: string) => import('node:fs').then((fs) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));

  it('N4：判定后 `window.__pmAutoLock.delayFellBack` 可读（回落不再只靠 console.warn）', () => {
    // App 发布的对象（本卡 inScope 不含 App.tsx → 由纯函数层幂等补挂 getter）
    const bag: Record<string, unknown> = {};
    (globalThis as unknown as { window: Record<string, unknown> }).window = { __pmAutoLock: bag };

    // ① 脏值 → 回落，旗标为 true
    shouldAutoLockDecision({ suppress: false, idleMs: 1, delayMs: 0 });
    expect(bag.delayFellBack).toBe(true);
    expect(bag.delayUsedMs).toBe(DEFAULT_AUTO_LOCK_DELAY_MS);

    // ② 合法值 → 旗标翻回 false（getter 读的是最新一次判定）
    shouldAutoLockDecision({ suppress: false, idleMs: 1, delayMs: 60_000 });
    expect(bag.delayFellBack).toBe(false);
    expect(bag.delayUsedMs).toBe(60_000);

    // ③ 纯函数侧还有一份等价读点
    expect(getAutoLockDelayDiagnostics()).toEqual({ delayFellBack: false, delayUsedMs: 60_000 });
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('N5：AutoUnlockCard 本地推导也用严格 === true（R7 只剩这一个方向）', async () => {
    const src = await read('../../components/settings/AutoUnlockCard.tsx');
    expect(src).toMatch(/const available = status \? status\.available === true : false;/);
    expect(src).not.toMatch(/status\.available !== false/);
  });
});

/* ================================================================
   S2.4 · 「永不自动锁定」总开关：normalize(0)/disabled 决策
   ----------------------------------------------------------------
   边界层把 `autoLockDelay=0` 归一成 `autoLockEnabled:false` 且保留旧 delay；
   判定层必须**整体短路**，不能把 0 当「立刻锁」、不能把 delay 回落成 5 分钟、
   也不能因此产生脏值 warn。缺省（不传参）仍按老语义，保证老调用方不回归。
   ================================================================ */
describe('S2.4 · autoLockEnabled=false：永不自动锁定（disabled 短路）', () => {
  it('normalize(0, false)：disabled=true / ms=0 / fellBack=false，不回落默认档', () => {
    expect(normalizeAutoLockDelayMs(0, false)).toEqual({ ms: 0, fellBack: false, raw: 0, disabled: true });
  });

  it('normalize(脏值, false)：总开关优先短路，raw 原样带出且不产生回落', () => {
    for (const raw of [Number.NaN, -1, Number.POSITIVE_INFINITY, 'abc', undefined, null]) {
      const r = normalizeAutoLockDelayMs(raw, false);
      expect(r, String(raw)).toMatchObject({ ms: 0, fellBack: false, disabled: true });
      expect(r.raw).toBe(raw);
    }
  });

  it('shouldAutoLockDecision(关总开关)：未抑制且空转远超阈值也不锁，诊断 disabled=true', () => {
    const r = shouldAutoLockDecision({
      suppress: false,
      idleMs: 10 * DEFAULT_AUTO_LOCK_DELAY_MS,
      delayMs: 60_000,
    }, false);
    expect(r).toMatchObject({ should: false, usedDelayMs: 0, fellBack: false, disabled: true });
    const d = getAutoLockDelayDiagnostics();
    expect(d.disabled).toBe(true);
    expect(d.delayFellBack).toBe(false);
    expect(d.delayUsedMs).toBe(0);
  });

  it('缺省 autoLockEnabled（老调用方）仍是 R6 语义：0 回落默认档、disabled=false', () => {
    const r = shouldAutoLockDecision({ suppress: false, idleMs: 1, delayMs: 0 });
    expect(r).toMatchObject({ should: false, usedDelayMs: DEFAULT_AUTO_LOCK_DELAY_MS, fellBack: true, disabled: false });
  });
});