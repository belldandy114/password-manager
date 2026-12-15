'use strict';

/**
 * IPC 统一路由 / 单通道收敛（E1，分阶段兼容）。
 *
 * 现状：231 个通道平铺在 26 个 `electron/ipc-*.js` 里，preload 里也是 271 个平铺方法。
 * 每加一个能力要改三处（域模块 + preload + 渲染层类型），而各域里有大量同构动作
 * （CRUD / 开关 / 文件读写）。
 *
 * 这一层做三件事，**不动任何域模块的源码**：
 *   1. 在 `main.js` 启动时给 electron 的 `ipcMain.handle` 套一层透明接管（attach）：
 *      之后所有 ipcMain.handle 调用（无论来自 require('electron') 还是注入的 deps.ipcMain）
 *      都会自动进入本 router 的方法表，并保留同名老通道（preload 现有方法零改动）；
 *   2. 新增**单一** `rpc:invoke` 通道：`{ method|channel, payload|args }` → 同一张表分发，
 *      按**目标方法**做统一解锁门禁（LOCKED）+ 错误整形（E2）+ 耗时记录；
 *   3. 环形缓冲记录每次调用 `{ channel, ms, ok, code }`（上限 2000），
 *      另导出 `getRegisteredMethods()` / `getRouterStats()` 供测试与诊断。
 *
 * 为什么不改 231 个调用点：`ipc-element.js` 等文件里有大量**源码级静态单测**
 * （`expect(ipc).toContain(...)` 断言通道名与调用写法），改写法会误伤门禁；
 * 透明接管同时保证参数约定 `(event, ...args)` 与返回结构 `{ success, data?, error? }` 完全不变。
 *
 * 老通道兼容策略：
 *   - 默认 `gateLegacy = false`：老通道不额外套解锁门禁，由各 handler 自己的 `getPassword()` /
 *     `isUnlocked()` 守卫保持原返回（零行为变化）；
 *   - 老通道只做「计时 + 意外异常整形 + 失败对象补 code」，返回体其余字段原样保留；
 *   - `rpc:invoke` 走 `needsUnlock(method)` + `assertUnlocked()`，未解锁抛 `code='LOCKED'`。
 */
const { toIpcError, attachErrorCode } = require('./ipc-errors');

/** 观测环形缓冲上限：够看最近一屏调用，又不会吃内存 */
const MAX_STATS = 2000;

/** 单一 RPC 通道名（与 preload 的 rpcInvoke 对应） */
const RPC_CHANNEL = 'rpc:invoke';

/** 最后一个创建出来的 router（诊断/测试用） */
let lastRouter = null;

/** 取当前已注册的方法名（没建过 router 就返回空数组） */
function getRegisteredMethods() {
  /*
   * 优先读 globalThis 上那份：测试为了 stub electron 会清模块缓存，
   * 于是 ipc-rpc.js 可能有两个实例，只读模块级变量会拿到空表。
   */
  const shared = globalThis.__PM_IPC_METHODS;
  if (Array.isArray(shared) && shared.length) return shared.slice();
  return lastRouter ? [...lastRouter.methods.keys()] : [];
}

/** 把方法表同步到 globalThis（诊断用，跨模块实例可读） */
function publishMethods(api) {
  try {
    globalThis.__PM_IPC_METHODS = [...api.methods.keys()];
  } catch (e) {
    /* 只读环境就算了 */
  }
}

/** 观测快照：总数 / 失败数 / 最慢的 10 个 / 按通道聚合前 20 */
function getRouterStats() {
  return lastRouter ? lastRouter.snapshot() : { methods: 0, samples: 0, slowest: [], aggregated: [] };
}

/** 诊断用：拿最后一个 router（测试里要对比某个方法的函数本体） */
function __routerOf() {
  return lastRouter;
}

/** 仅测试用：清掉最后一个 router 引用（避免用例之间互相污染） */
function __resetRouterForTest() {
  lastRouter = null;
  try {
    delete globalThis.__PM_IPC_METHODS;
  } catch (e) {
    /* 忽略 */
  }
}

/**
 * 注册 rpc:invoke 本身。
 *
 * ⚠️ 必须写成 `ipcMain.handle('rpc:invoke', ...)` 字面量：
 * `scripts/check-ipc-contract.js` 按字面量 ipcMain.handle + 通道名 静态扫描通道表，
 * 且这一步必须在 attach() 改写 `ipcMain.handle` **之前**执行（否则会递归进 route）。
 *
 * @param {any} ipcMain electron 的 ipcMain（测试里可传桩）
 * @param {{ invoke: (event: any, input: any) => Promise<any> }} router
 */
function installRpcChannel(ipcMain, router) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new Error('installRpcChannel 需要 ipcMain.handle');
  }
  if (ipcMain.__pmRpcChannelInstalled) return;
  ipcMain.handle('rpc:invoke', (event, input) => router.invoke(event, input));
  try {
    ipcMain.__pmRpcChannelInstalled = true;
  } catch (e) {
    /* 冻结对象就算了，重复安装会被 duplicate 守卫挡住 */
  }
}

/**
 * 创建 router。
 *
 * @param {{
 *   ipcMain?: any,
 *   needsUnlock?: (method: string) => boolean,
 *   assertUnlocked?: () => void,
 *   gateLegacy?: boolean
 * }} [deps]
 */
function createRouter(deps) {
  const d = deps || {};
  const needsUnlock = typeof d.needsUnlock === 'function' ? d.needsUnlock : () => false;
  const assertUnlocked = typeof d.assertUnlocked === 'function' ? d.assertUnlocked : () => {};
  /** 老通道是否也套 needsUnlock 门禁（默认 false：保持现有 handler 自己的守卫与返回体） */
  const gateLegacy = d.gateLegacy === true;

  /** channel → { fn, domain } */
  const methods = new Map();
  /** @type {Array<{channel: string, ms: number, ok: boolean, code: string}>} */
  const stats = [];

  let ipcMainApi = d.ipcMain || null;
  /** @type {null | ((channel: string, fn: Function) => any)} 原生 ipcMain.handle */
  let rawHandle = null;
  let attached = false;

  function resolveIpcMain() {
    if (!ipcMainApi) {
      const electron = require('electron');
      ipcMainApi = electron && electron.ipcMain;
    }
    return ipcMainApi;
  }

  function record(channel, ms, ok, code) {
    stats.push({ channel, ms, ok, code: code || '' });
    if (stats.length > MAX_STATS) stats.shift();
  }

  /** 老通道包装：只观测 + 意外异常整形，不改变参数约定与正常返回 */
  function wrapLegacy(channel, fn) {
    return async function legacyWrapped(event, ...args) {
      const started = Date.now();
      try {
        if (gateLegacy && needsUnlock(channel)) assertUnlocked();
        const out = await fn(event, ...args);
        record(channel, Date.now() - started, true, '');
        return attachErrorCode(out, 'IPC_FAILED');
      } catch (err) {
        const anyErr = /** @type {any} */ (err);
        record(channel, Date.now() - started, false, (anyErr && anyErr.code) || 'IPC_FAILED');
        if (anyErr && anyErr.code === 'LOCKED') throw err;
        throw toIpcError(err, 'IPC_FAILED');
      }
    };
  }

  /**
   * 登记一个方法 = 记进 methods 表 + （默认）注册同名老通道。
   *
   * @param {string} channel 形如 'entries:get-all'
   * @param {Function} fn handler(event, ...args)
   * @param {{ ipc?: boolean }} [opts] 传 `{ ipc: false }` 表示只登记进表、不注册独立 IPC 通道
   */
  function route(channel, fn, opts) {
    if (!channel || typeof fn !== 'function') {
      throw new Error('route(channel, fn) 参数不合法：' + String(channel));
    }
    const key = String(channel);
    if (methods.has(key)) throw new Error('方法重复登记：' + key);
    methods.set(key, { fn, domain: key.split(':')[0] });
    publishMethods(api);

    if (opts && opts.ipc === false) return key;
    const wrapped = wrapLegacy(key, fn);
    if (rawHandle) rawHandle(key, wrapped);
    else resolveIpcMain().handle(key, wrapped);
    return key;
  }

  /**
   * 统一分发（rpc:invoke 的实现）。
   *
   * 解锁门禁按**目标方法**判定，而不是按 'rpc:invoke' 这个外壳 ——
   * 否则要么整条 rpc 被锁死，要么能借它绕过门禁。
   *
   * 入参兼容两种形状：
   *   - `{ method, payload }`（上游约定）
   *   - `{ channel, args: [...] }`（本项目 preload 的 rpcInvoke）
   *
   * @param {any} event
   * @param {any} payload
   */
  async function invoke(event, payload) {
    const input = payload && typeof payload === 'object' ? payload : {};
    const method = String(input.method || input.channel || '');
    const target = methods.get(method);
    const started = Date.now();
    try {
      if (!target) {
        /** @type {any} */
        const missing = new Error('没有这个方法：' + method);
        missing.code = 'NO_SUCH_METHOD';
        throw missing;
      }
      if (needsUnlock(method)) assertUnlocked();
      let out;
      if (Array.isArray(input.args)) out = await target.fn(event, ...input.args);
      else if (Object.prototype.hasOwnProperty.call(input, 'payload')) out = await target.fn(event, input.payload);
      else out = await target.fn(event);
      record('rpc:' + method, Date.now() - started, true, '');
      return attachErrorCode(out, 'IPC_FAILED');
    } catch (err) {
      const anyErr = /** @type {any} */ (err);
      const code = (anyErr && anyErr.code) || 'IPC_FAILED';
      record('rpc:' + (method || '?'), Date.now() - started, false, code);
      if (anyErr && anyErr.code === 'LOCKED') throw err;
      throw toIpcError(err, code);
    }
  }

  /** 观测快照：总数 / 失败数 / 最慢的 10 个 / 按通道聚合 */
  function snapshot() {
    const slowest = stats
      .slice()
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 10)
      .map((x) => ({ channel: x.channel, ms: x.ms, ok: x.ok, code: x.code }));
    const byChannel = new Map();
    for (const s of stats) {
      let cur = byChannel.get(s.channel);
      if (!cur) {
        cur = { count: 0, failed: 0, totalMs: 0, maxMs: 0 };
        byChannel.set(s.channel, cur);
      }
      cur.count += 1;
      if (!s.ok) cur.failed += 1;
      cur.totalMs += s.ms;
      cur.maxMs = Math.max(cur.maxMs, s.ms);
    }
    const aggregated = [...byChannel.entries()]
      .map(([channel, v]) => ({
        channel,
        count: v.count,
        failed: v.failed,
        avgMs: Math.round(v.totalMs / Math.max(1, v.count)),
        maxMs: v.maxMs,
      }))
      .sort((a, b) => b.maxMs - a.maxMs)
      .slice(0, 20);
    return { methods: methods.size, samples: stats.length, slowest, aggregated };
  }

  /**
   * 接管 ipcMain.handle：之后任何 ipcMain.handle 注册都进入本 router。
   * 重复调用幂等（同一个 ipcMain 只接管一次？不——每个 router 只 attach 一次）。
   *
   * 顺序很重要：先注册 rpc:invoke（此时 handle 还是原生的），再改写 handle。
   *
   * @param {any} [ipcMainArg]
   */
  function attach(ipcMainArg) {
    const apiMain = ipcMainArg || resolveIpcMain();
    if (!apiMain || typeof apiMain.handle !== 'function') {
      throw new Error('attach 需要 ipcMain.handle');
    }
    if (attached) return apiMain;
    ipcMainApi = apiMain;

    installRpcChannel(apiMain, api);

    const orig = apiMain.handle.bind(apiMain);
    rawHandle = orig;
    apiMain.handle = function rpcPatchedHandle(channel, fn) {
      if (typeof channel !== 'string' || typeof fn !== 'function') return orig(channel, fn);
      return route(channel, fn);
    };
    attached = true;
    return apiMain;
  }

  /** 仅测试/诊断：当前是否已接管 ipcMain */
  function isAttached() {
    return attached;
  }

  const api = {
    route,
    invoke,
    snapshot,
    attach,
    isAttached,
    listMethods: () => [...methods.keys()],
    methods,
    stats,
  };
  lastRouter = api;
  publishMethods(api);
  return api;
}

/**
 * 把「老通道返回成功失败对象」的补 code 规则也导出，方便域模块/测试单独复用。
 */
module.exports = {
  MAX_STATS,
  RPC_CHANNEL,
  createRouter,
  installRpcChannel,
  getRegisteredMethods,
  getRouterStats,
  publishMethods,
  __routerOf,
  __resetRouterForTest,
  attachErrorCode,
};
