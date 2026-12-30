import { describe, expect, it, beforeEach, vi } from 'vitest';
import fsNode from 'node:fs';
import pathNode from 'node:path';

const { handlers, mockIpcMain } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  mockIpcMain: {
    handle: (name: string, fn: (...args: any[]) => any) => { handlers.set(name, fn); },
  },
}));

vi.mock('electron', () => ({
  app: { isPackaged: false },
  clipboard: { clear() {} },
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => { handlers.set(name, fn); } },
}));

import { createRouter, getRegisteredMethods, getRouterStats, __resetRouterForTest, MAX_STATS } from '../ipc-rpc';
import { toIpcError, ipcWrap, errorResult, attachErrorCode, lockedError } from '../ipc-errors';

function makeIpcMain() {
  const map = new Map<string, (...args: any[]) => any>();
  const ipcMain: any = {
    map,
    handle: (name: string, fn: (...args: any[]) => any) => { map.set(name, fn); },
  };
  return ipcMain;
}

beforeEach(() => {
  handlers.clear();
  __resetRouterForTest();
});

describe('E1 · ipc-rpc router：注册 / 重复登记 / 属性', () => {
  it('attach 后 ipcMain.handle 注册自动进入方法表，并保留同名老通道 + 单一 rpc:invoke 通道', () => {
    const ipcMain = makeIpcMain();
    const router = createRouter({ ipcMain });
    router.attach(ipcMain);
    expect(router.isAttached()).toBe(true);

    ipcMain.handle('entries:get-all', async () => ({ success: true, data: [1] }));
    ipcMain.handle('settings:get', () => ({ success: true, data: {} }));

    expect(router.listMethods()).toEqual(['entries:get-all', 'settings:get']);
    expect(getRegisteredMethods()).toEqual(['entries:get-all', 'settings:get']);
    // rpc:invoke 本身是通道，但不在 methods 表里
    expect(ipcMain.map.has('rpc:invoke')).toBe(true);
    expect(ipcMain.map.has('entries:get-all')).toBe(true);
    expect(ipcMain.map.has('settings:get')).toBe(true);
  });

  it('重复登记同一通道报错（含 rpc:invoke 已占用的名字）', () => {
    const ipcMain = makeIpcMain();
    const router = createRouter({ ipcMain });
    router.attach(ipcMain);
    ipcMain.handle('a:b', () => ({ success: true }));
    expect(() => ipcMain.handle('a:b', () => ({ success: true }))).toThrow(/方法重复登记：a:b/);
    expect(() => router.route('a:b', () => ({ success: true }))).toThrow(/方法重复登记：a:b/);
  });

  it('route(channel, fn) 直接登记也注册老通道；参数不合法报错', () => {
    const ipcMain = makeIpcMain();
    const router = createRouter({ ipcMain });
    router.attach(ipcMain);
    router.route('tools:ping', (_e: any, x: number) => ({ success: true, data: x }));
    expect(ipcMain.map.has('tools:ping')).toBe(true);
    expect(() => router.route('', () => ({}))).toThrow(/参数不合法/);
    expect(() => router.route('x:y', null as any)).toThrow(/参数不合法/);
  });

  it('route(..., { ipc: false }) 只登记方法表，不注册独立通道', () => {
    const ipcMain = makeIpcMain();
    const router = createRouter({ ipcMain });
    router.attach(ipcMain);
    router.route('only:rpc', () => ({ success: true }), { ipc: false });
    expect(router.listMethods()).toContain('only:rpc');
    expect(ipcMain.map.has('only:rpc')).toBe(false);
    expect(ipcMain.map.has('rpc:invoke')).toBe(true);
  });
});

describe('E1 · rpc:invoke 分发', () => {
  function setup(deps: any = {}) {
    const ipcMain = makeIpcMain();
    const router = createRouter({ ipcMain, ...deps });
    router.attach(ipcMain);
    const invoke = ipcMain.map.get('rpc:invoke')!;
    return { ipcMain, router, invoke };
  }

  it('按 { method, payload } 分发到目标 handler（event 透传）', async () => {
    const { invoke, router } = setup();
    let gotEvent: any = null;
    let gotPayload: any = null;
    router.route('demo:echo', (event: any, payload: any) => {
      gotEvent = event;
      gotPayload = payload;
      return { success: true, data: payload };
    });
    const ev = { sender: 'renderer' };
    const r = await invoke(ev, { method: 'demo:echo', payload: { a: 1 } });
    expect(r).toEqual({ success: true, data: { a: 1 } });
    expect(gotEvent).toBe(ev);
    expect(gotPayload).toEqual({ a: 1 });
  });

  it('按 { channel, args: [...] } 分发并按位置展开参数（兼容 preload.rpcInvoke）', async () => {
    const { invoke, router } = setup();
    router.route('demo:add', (_e: any, a: number, b: number) => ({ success: true, data: a + b }));
    expect(await invoke({}, { channel: 'demo:add', args: [2, 3] })).toEqual({ success: true, data: 5 });
    // 无参数调用（args: []）
    router.route('demo:now', () => ({ success: true, data: 'ok' }));
    expect(await invoke({}, { channel: 'demo:now', args: [] })).toEqual({ success: true, data: 'ok' });
    // 无 args / payload → fn(event)
    expect(await invoke({}, { method: 'demo:now' })).toEqual({ success: true, data: 'ok' });
  });

  it('未知方法抛 NO_SUCH_METHOD（整形为 [CODE] 文案且带 code）', async () => {
    const { invoke } = setup();
    await expect(invoke({}, { method: 'nope:missing' })).rejects.toMatchObject({
      code: 'NO_SUCH_METHOD',
      appError: true,
      message: '[NO_SUCH_METHOD] 没有这个方法：nope:missing',
    });
  });

  it('老通道仍是薄封装：同名通道可调用且结果一致', async () => {
    const { ipcMain, router } = setup();
    router.route('demo:legacy', (_e: any, x: any) => ({ success: true, data: { x } }));
    const legacy = ipcMain.map.get('demo:legacy')!;
    expect(await legacy({}, 42)).toEqual({ success: true, data: { x: 42 } });
    const viaOld = ipcMain.map.get('rpc:invoke')!;
    expect(await viaOld({}, { method: 'demo:legacy', payload: 7 })).toEqual({ success: true, data: { x: 7 } });
  });
});

describe('E1 · 统一解锁门禁 LOCKED', () => {
  function setupLocked(locked: { value: boolean }, gateLegacy = false) {
    const ipcMain = makeIpcMain();
    const router = createRouter({
      ipcMain,
      gateLegacy,
      needsUnlock: (m: string) => !m.startsWith('auth:') && m !== 'settings:get',
      assertUnlocked: () => { if (locked.value) throw lockedError(); },
    });
    router.attach(ipcMain);
    router.route('entries:get-all', () => ({ success: true, data: ['secret'] }));
    router.route('auth:is-setup', () => ({ success: true, data: false }));
    router.route('settings:get', () => ({ success: true, data: {} }));
    return { ipcMain, router, invoke: ipcMain.map.get('rpc:invoke')! };
  }

  it('锁定态 rpc:invoke 调敏感方法抛 LOCKED（原样抛出，不被再包一层）', async () => {
    const locked = { value: true };
    const { invoke, router } = setupLocked(locked);
    const err = await invoke({}, { method: 'entries:get-all' }).catch((e: any) => e);
    expect(err.code).toBe('LOCKED');
    expect(err.message).not.toContain('[LOCKED]'); // 原样抛，不整形
    expect(router.snapshot().aggregated.find((x: any) => x.channel === 'rpc:entries:get-all')?.failed).toBe(1);
  });

  it('锁定态白名单方法（auth:* / settings:get）仍可经 rpc 调用；解锁后敏感方法放行', async () => {
    const locked = { value: true };
    const { invoke } = setupLocked(locked);
    expect(await invoke({}, { method: 'auth:is-setup' })).toEqual({ success: true, data: false });
    expect(await invoke({}, { method: 'settings:get' })).toEqual({ success: true, data: {} });
    locked.value = false;
    expect(await invoke({}, { method: 'entries:get-all' })).toEqual({ success: true, data: ['secret'] });
  });

  it('门禁按目标方法判定：调用被拒不会执行 handler', async () => {
    const locked = { value: true };
    const { invoke, router } = setupLocked(locked);
    const spy = vi.fn(() => ({ success: true }));
    router.route('entries:secret', spy);
    await expect(invoke({}, { method: 'entries:secret' })).rejects.toMatchObject({ code: 'LOCKED' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('默认 gateLegacy=false：锁定态老通道保持原行为（由 handler 自己守卫）', async () => {
    const locked = { value: true };
    const { ipcMain } = setupLocked(locked, false);
    expect(await ipcMain.map.get('entries:get-all')!({})).toEqual({ success: true, data: ['secret'] });
  });

  it('gateLegacy=true 时老通道也套同一道门禁', async () => {
    const locked = { value: true };
    const { ipcMain } = setupLocked(locked, true);
    await expect(ipcMain.map.get('entries:get-all')!({})).rejects.toMatchObject({ code: 'LOCKED' });
    expect(await ipcMain.map.get('auth:is-setup')!({})).toEqual({ success: true, data: false });
  });
});

describe('E2 · 错误整形 / 兼容返回', () => {
  it('toIpcError：加 [CODE] 前缀、code、appError；已有前缀不重复叠加；无 code 用兜底', () => {
    const e1: any = toIpcError(new Error('boom'), 'X_FAIL');
    expect(e1.message).toBe('[X_FAIL] boom');
    expect(e1.code).toBe('X_FAIL');
    expect(e1.appError).toBe(true);
    const e2: any = toIpcError(e1, 'Y_FAIL');
    expect(e2.message).toBe('[X_FAIL] boom');
    expect(e2.code).toBe('X_FAIL');
    const ew = new Error('bad');
    (ew as any).code = 'ENOENT';
    const e3: any = toIpcError(ew, 'X_FAIL');
    expect(e3.code).toBe('ENOENT');
    expect(e3.message).toBe('[ENOENT] bad');
    expect((toIpcError('plain string', 'S') as any).message).toBe('[S] plain string');
  });

  it('ipcWrap：普通异常整形；LOCKED 原样抛出', async () => {
    const wrapped = ipcWrap(async () => { throw new Error('kaput'); });
    await expect(wrapped({})).rejects.toMatchObject({ code: 'IPC_FAILED', message: '[IPC_FAILED] kaput' });
    const locked = lockedError('locked');
    const wrappedLocked = ipcWrap(async () => { throw locked; });
    const got = await wrappedLocked({}).catch((e: any) => e);
    expect(got).toBe(locked);
    expect(got.message).not.toContain('[LOCKED]');
  });

  it('errorResult：统一失败对象（带 [CODE] 文案与 code）', () => {
    expect(errorResult(new Error('nope'), 'BAD')).toEqual({
      success: false, error: '[BAD] nope', code: 'BAD',
    });
  });

  it('attachErrorCode：只给 success:false 对象补缺失 code，不改 error 文案；非对象/已有 code 原样', () => {
    expect(attachErrorCode({ success: false, error: '未解锁' }, 'IPC_FAILED')).toEqual({
      success: false, error: '未解锁', code: 'IPC_FAILED',
    });
    expect(attachErrorCode({ success: false, error: '[E_LOCK] xx' })).toEqual({
      success: false, error: '[E_LOCK] xx', code: 'E_LOCK',
    });
    const hasCode = { success: false, error: 'x', code: 'locked' };
    expect(attachErrorCode(hasCode)).toBe(hasCode);
    expect(attachErrorCode('just string')).toBe('just string');
    expect(attachErrorCode({ success: true, data: 1 })).toEqual({ success: true, data: 1 });
  });

  it('router：handler 抛错整形为 [IPC_FAILED]/原 code；返回失败对象只补 code', async () => {
    const ipcMain = makeIpcMain();
    const router = createRouter({ ipcMain });
    router.attach(ipcMain);
    router.route('demo:throw', () => { throw new Error('炸了'); });
    router.route('demo:throwCode', () => { const e: any = new Error('没权限'); e.code = 'DENIED'; throw e; });
    router.route('demo:failObj', () => ({ success: false, error: '未解锁' }));
    const invoke = ipcMain.map.get('rpc:invoke')!;

    await expect(invoke({}, { method: 'demo:throw' })).rejects.toMatchObject({
      code: 'IPC_FAILED', message: '[IPC_FAILED] 炸了', appError: true,
    });
    await expect(invoke({}, { method: 'demo:throwCode' })).rejects.toMatchObject({
      code: 'DENIED', message: '[DENIED] 没权限',
    });
    expect(await invoke({}, { method: 'demo:failObj' })).toEqual({
      success: false, error: '未解锁', code: 'IPC_FAILED',
    });

    // 老通道同样整形 / 补 code
    await expect(ipcMain.map.get('demo:throw')!({})).rejects.toMatchObject({ code: 'IPC_FAILED', message: '[IPC_FAILED] 炸了' });
    expect(await ipcMain.map.get('demo:failObj')!({})).toEqual({ success: false, error: '未解锁', code: 'IPC_FAILED' });
  });
});

describe('E1 · 调用统计（环形缓冲）', () => {
  it('记录 channel/ms/ok/code；snapshot 含 methods/samples/slowest/aggregated', async () => {
    const ipcMain = makeIpcMain();
    const router = createRouter({ ipcMain });
    router.attach(ipcMain);
    router.route('fast:ok', () => ({ success: true, data: 1 }));
    router.route('slow:ok', async () => { await new Promise((r) => setTimeout(r, 15)); return { success: true }; });
    router.route('bad:throw', () => { throw new Error('x'); });
    const invoke = ipcMain.map.get('rpc:invoke')!;

    await ipcMain.map.get('fast:ok')!({});
    await invoke({}, { method: 'slow:ok' });
    await invoke({}, { method: 'bad:throw' }).catch(() => {});

    const snap = getRouterStats();
    expect(snap.methods).toBe(3);
    expect(snap.samples).toBe(3);
    expect(snap.slowest[0].channel).toBe('rpc:slow:ok');
    expect(snap.slowest[0].ok).toBe(true);
    const agg = new Map(snap.aggregated.map((x: any) => [x.channel, x]));
    expect((agg.get('fast:ok') as any).count).toBe(1);
    expect((agg.get('rpc:slow:ok') as any).maxMs).toBeGreaterThanOrEqual(10);
    expect((agg.get('rpc:bad:throw') as any).failed).toBe(1);
    expect((agg.get('rpc:bad:throw') as any).count).toBe(1);
    expect(router.stats.every((s: any) => typeof s.ms === 'number' && typeof s.ok === 'boolean' && typeof s.code === 'string')).toBe(true);
  });

  it('环形缓冲上限 MAX_STATS（超出丢最旧，不无限增长）', async () => {
    const ipcMain = makeIpcMain();
    const router = createRouter({ ipcMain });
    router.attach(ipcMain);
    router.route('loop:noop', () => ({ success: true }));
    const h = ipcMain.map.get('loop:noop')!;
    const n = MAX_STATS + 25;
    for (let i = 0; i < n; i++) await h({});
    expect(router.stats.length).toBe(MAX_STATS);
    expect(router.snapshot().samples).toBe(MAX_STATS);
    expect(router.stats[0].channel).toBe('loop:noop');
  });
});

describe('E1 · 与现有域模块的兼容（不改源码进入 router）', () => {
  it('registerBrowserSessionIpc 用被接管的 mockIpcMain 注册后，老通道与 rpc:invoke 都可用', async () => {
    const ipcMain = makeIpcMain();
    const router = createRouter({ ipcMain });
    router.attach(ipcMain);
    const fakeOwner = {
      status: () => ({ sessions: [], hasResidual: false }),
      stop: async () => ({ success: true, data: { stopped: true, killed: false, alreadyStopped: true, reason: 'ok', session: { sessions: [], hasResidual: false } } }),
    };
    const { registerBrowserSessionIpc } = require('../ipc-browser-session');
    registerBrowserSessionIpc({ ipcMain, isUnlocked: () => true, owner: fakeOwner, getClient: () => null });

    expect(router.listMethods().sort()).toEqual(['el:browser-session', 'el:session-import']);
    // 老通道（preload 现状）行为不变
    const legacy = ipcMain.map.get('el:browser-session')!;
    expect(await legacy({}, { op: 'status' })).toEqual({ success: true, data: { sessions: [], hasResidual: false } });
    // 新 rpc:invoke 同样可用
    const invoke = ipcMain.map.get('rpc:invoke')!;
    expect(await invoke({}, { method: 'el:browser-session', payload: { op: 'status' } })).toEqual({
      success: true, data: { sessions: [], hasResidual: false },
    });
    // 已有 code 的失败对象原样保留（不覆盖域模块自己的错误码）
    const bad = await legacy({}, { op: 'import', source: { dir: '', hash: 'x' } });
    expect(bad.success).toBe(false);
    expect(typeof bad.code).toBe('string');
    expect(bad.code.length).toBeGreaterThan(0);
    const badRpc = await invoke({}, { method: 'el:browser-session', payload: { op: 'import', source: { dir: '', hash: 'x' } } });
    expect(badRpc.success).toBe(false);
    expect(badRpc.code).toBe(bad.code);
  });
});


describe('E1/E5 · 主进程接线（源码级）', () => {
  const root = process.cwd();
  const read = (rel: string) => fsNode.readFileSync(pathNode.join(root, rel), 'utf8');

  it('preload 暴露 rpcInvoke 并调用单一 rpc:invoke 通道', () => {
    const pre = read('electron/preload.js');
    expect(pre).toMatch(/\brpcInvoke\s*:/);
    expect(pre).toContain("ipcRenderer.invoke('rpc:invoke'");
  });

  it('main.js 在 setupIpcHandlers 里先装 router；app:// 特权在 ready 前登记、ready 后挂 handler', () => {
    const mainSrc = read('electron/main.js');
    const setup = mainSrc.indexOf('function setupIpcHandlers()');
    const authReg = mainSrc.indexOf('registerAuthIpc({');
    const routerCall = mainSrc.indexOf('ensureIpcRouter();', setup);
    expect(setup).toBeGreaterThan(0);
    expect(routerCall).toBeGreaterThan(setup);
    expect(routerCall).toBeLessThan(authReg);
    expect(mainSrc).toContain('ipcRouter.attach(ipcMain)');
    // 特权登记在 app.whenReady 之前
    const readyAt = mainSrc.indexOf('app.whenReady().then(');
    const schemeAt = mainSrc.indexOf('appProtocol.registerAppScheme()');
    const handlerAt = mainSrc.indexOf('appProtocol.registerAppProtocol(');
    expect(schemeAt).toBeGreaterThan(0);
    expect(schemeAt).toBeLessThan(readyAt);
    expect(handlerAt).toBeGreaterThan(readyAt);
    // 三个窗口统一走 loadEntryPage（app:// 优先，失败回退 file://）
    expect(mainSrc).toContain("loadEntryPage(searchWin, 'window=palette')");
    expect(mainSrc).toContain("loadEntryPage(quickNoteWin, 'window=quicknote')");
    expect(mainSrc).toContain('loadEntryPage(mainWindow)');
    expect(mainSrc).toContain("appProtocol.entryUrl()");
  });

  it('现有 ipcMain.handle 调用点保持原样（透明接管，不改域模块源码写法）', () => {
    const dir = pathNode.join(root, 'electron');
    let legacy = 0;
    for (const f of fsNode.readdirSync(dir)) {
      if (!f.endsWith('.js')) continue;
      if (f === 'ipc-rpc.js' || f === 'ipc-errors.js') continue;
      const text = fsNode.readFileSync(pathNode.join(dir, f), 'utf8');
      const m = text.match(/ipcMain\.(?:handle|on)\(\s*['"`]/g);
      if (m) legacy += m.length;
    }
    // 基线 231；F1/F2 新增 ipc-ai.js 的 ai:test-connection / ai:ask 两条 → 233；
    // 用例执行新增 cases:exec-get / exec-set / exec-reset 三条 → 236；后台进度 cases:progress 一条 → 237；
    // 压力测试 v2 M2-D（t14）新增 perf:runs / perf:baseline-set / perf:export 三条 → 240；
    // 压力测试 v2 M4-D（t27）新增 perf:preflight / perf:run-delete / perf:prune 三条 → 243；
    // 2026-12-30 环境路径与一键 GUI 新增 jmeter:set-path / jmeter:open-gui 两条 → 245；
    // 系统 CMD 运行脚本新增 jmeter:run-cmd 一条 → 246
    expect(legacy).toBe(246);
  });
});
