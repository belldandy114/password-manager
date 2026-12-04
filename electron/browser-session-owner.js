'use strict';

/**
 * browser-session-owner.js —— 四个浏览器来源的**统一会话登记表**（1.39 / S2.1）。
 *
 * 来源（source）：
 *   hit      —— 点验（electron/hit-session.js，三级 stop + profile 双校验，唯一真源）
 *   trial    —— 元素试跑子进程（electron/ipc-element.js 注册 child 句柄）
 *   auth     —— 登录态体检子进程（同上）
 *   codegen  —— 录制子进程（同上）
 *
 * 边界（刻意收窄）：
 *   1. 本模块**不杀进程**：每个来源自己提供 stop()；owner 只负责登记、并发收尾与结果聚合。
 *      点验的三级关闭 / 「至多 2 pid、不做全盘盘点」的安全策略仍在 hit-session.js 里；
 *   2. stop 幂等：重复调用不会重复下发 kill（登记项在 stop 后摘除，未拿到结果前用 inFlight 合并）；
 *   3. status 只读：不拉起浏览器、不导航、不扫描系统进程列表；
 *   4. 没有任何日志/回执会带 cookie、命令行明文或真实用户目录。
 */

const SOURCES = Object.freeze(['hit', 'trial', 'auth', 'codegen']);

/** source -> { source, handle, startedAt, stopPromise } */
const registry = new Map();

function isSource(source) {
  return SOURCES.indexOf(String(source || '')) >= 0;
}

/**
 * 登记一个来源的会话句柄。同来源再次登记会**覆盖**旧句柄（并发时只允许一个），
 * 旧句柄不会被这里杀掉 —— 由来源自己的 close/close 事件通知 owner 退出。
 *
 * @param {'hit'|'trial'|'auth'|'codegen'} source
 * @param {{ child?: any, pids?: number[], port?: number, open?: () => boolean,
 *          status?: () => any, stop?: (reason?: string) => any,
 *          stopSync?: (reason?: string) => any }} handle
 */
function start(source, handle) {
  const key = String(source || '');
  if (!isSource(key)) throw new TypeError('未知的浏览器会话来源：' + key);
  if (!handle || typeof handle !== 'object') throw new TypeError('浏览器会话句柄必须是对象');
  const entry = { source: key, handle, startedAt: Date.now(), stopPromise: null };
  registry.set(key, entry);
  return entry;
}

/** 来源自己的收尾完成后调用；传 token 可避免迟到的 close 事件摘掉新会话 */
function finish(source, token) {
  const key = String(source || '');
  const entry = registry.get(key);
  if (!entry) return false;
  if (token && token !== entry) return false;
  registry.delete(key);
  return true;
}

function clear() {
  registry.clear();
}

function entryList(source) {
  if (!source || source === 'all') return Array.from(registry.values());
  const key = String(source);
  const entry = registry.get(key);
  return entry ? [entry] : [];
}

function pidsOf(handle) {
  if (!handle) return [];
  let pids = [];
  if (Array.isArray(handle.pids)) pids = handle.pids;
  else if (typeof handle.pids === 'function') {
    try { pids = handle.pids() || []; } catch { pids = []; }
  }
  if (!Array.isArray(pids) || !pids.length) {
    const pid = Number(handle.child && handle.child.pid);
    pids = Number.isInteger(pid) && pid > 0 ? [pid] : [];
  }
  return pids.map((p) => Number(p)).filter((p) => Number.isInteger(p) && p > 0);
}

function portOf(handle) {
  if (!handle) return 0;
  if (Number.isInteger(handle.port)) return handle.port;
  if (typeof handle.port === 'function') {
    try { return Number(handle.port()) || 0; } catch { return 0; }
  }
  if (typeof handle.status === 'function') {
    try {
      const s = handle.status();
      return Number(s && s.port) || 0;
    } catch {
      return 0;
    }
  }
  return 0;
}

function openOf(entry) {
  const h = entry && entry.handle;
  if (!h) return false;
  if (typeof h.open === 'function') {
    try { return h.open() === true; } catch { return false; }
  }
  if (typeof h.status === 'function') {
    try {
      const s = h.status();
      if (s && typeof s.open === 'boolean') return s.open;
    } catch {
      /* 状态读不到就按「不给结论」处理 */
    }
  }
  if (h.child) return h.child.exitCode === null && !h.child.killed;
  return true; // 没有 open/child 信息的句柄，登记即视为打开（fail-closed 于「有会话」一侧）
}

function snapshot() {
  const sessions = Array.from(registry.values()).map((entry) => ({
    source: entry.source,
    open: openOf(entry),
    pids: pidsOf(entry.handle),
    port: portOf(entry.handle),
  }));
  return {
    sessions,
    hasResidual: sessions.some((s) => s.open),
  };
}

/** 只读状态：与 el:browser-session status 的 data 同形 */
function status() {
  return snapshot();
}

/**
 * 关闭一个或多个来源。幂等：同来源并发 stop 合并成同一个 Promise，完成后摘除登记。
 *
 * @param {'hit'|'trial'|'auth'|'codegen'|'all'} [source]
 * @param {string} [reason] 只进日志/回执，不进任何进程命令行
 * @returns {Promise<{success:boolean, data:{op:string, stopped:boolean, killed:boolean,
 *   alreadyStopped:boolean, reason:string, session:object, results:Array<object>}}>}
 */
async function stop(source, reason) {
  const entries = entryList(source || 'all');
  // 没有登记项 = 已经停干净：幂等回执必须明确 alreadyStopped，不能让 UI 把「没会话」当失败。
  if (!entries.length) {
    return {
      success: true,
      data: {
        op: 'stop', stopped: true, killed: false, alreadyStopped: true,
        reason: 'already-stopped', session: status(), results: [],
      },
    };
  }
  const results = [];
  for (const entry of entries) {
    let result;
    if (entry.stopPromise) {
      result = await entry.stopPromise;
    } else {
      const handle = entry.handle;
      entry.stopPromise = (async () => {
        try {
          if (typeof handle.stop !== 'function') {
            return { source: entry.source, success: true, alreadyStopped: true, reason: 'no-stop-handle' };
          }
          const r = await handle.stop(reason || 'owner');
          // 各来源的 stop 回执形状不完全一致（hit 带 data.*，子进程句柄带 {killed,...}），
          // 这里只取统一字段，不把内部路径/命令行透出去。
          const data = r && typeof r.data === 'object' && r.data ? r.data : (r || {});
          return {
            source: entry.source,
            success: r && r.success === false ? false : true,
            stopped: data.stopped !== false,
            killed: data.killed === true || r && r.killed === true,
            alreadyStopped: data.alreadyStopped === true || r && r.alreadyStopped === true,
            reason: String(data.reason || r.reason || ''),
            skipped: Array.isArray(data.skipped) ? data.skipped : [],
            error: data.error || r.error || '',
          };
        } catch (e) {
          return {
            source: entry.source, success: false, stopped: false, killed: false,
            alreadyStopped: false, reason: 'stop-threw', error: String((e && e.message) || e),
          };
        }
      })();
      result = await entry.stopPromise;
    }
    results.push(result);
    if (registry.get(entry.source) === entry) registry.delete(entry.source);
  }
  const killed = results.some((r) => r.killed === true);
  const alreadyStopped = results.length > 0 && results.every((r) => r.alreadyStopped === true);
  const reasonText = results.map((r) => r.reason).filter(Boolean).join('；');
  return {
    success: results.every((r) => r.success === true),
    data: {
      op: 'stop',
      stopped: true,
      killed,
      alreadyStopped,
      reason: reasonText || (alreadyStopped ? 'already-stopped' : 'stopped'),
      session: status(),
      results,
    },
  };
}

/**
 * will-quit / 锁定路径的同步兜底：只调来源自己提供的 stopSync（不 await、不扫进程）。
 * 没有 stopSync 的来源不动（来源自己的 will-quit 钩子负责）。
 */
function stopSync(source, reason) {
  const entries = entryList(source || 'all');
  const results = [];
  for (const entry of entries) {
    try {
      if (typeof entry.handle.stopSync === 'function') {
        const r = entry.handle.stopSync(reason || 'quit');
        results.push({ source: entry.source, success: r && r.success !== false, reason: String((r && r.reason) || '') });
      } else {
        results.push({ source: entry.source, success: true, reason: 'no-sync-handle' });
      }
    } catch (e) {
      results.push({ source: entry.source, success: false, reason: 'stop-sync-threw' });
    }
    if (registry.get(entry.source) === entry) registry.delete(entry.source);
  }
  return results;
}

module.exports = {
  SOURCES,
  start,
  finish,
  clear,
  status,
  stop,
  stopSync,
};
