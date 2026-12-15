'use strict';

/**
 * IPC 错误整形（E2）。
 *
 * 这个文件**不许 require 任何业务模块**：它是所有通道的公共内核，被 ipc-rpc（统一注册入口）
 * 与各个域模块共同引用。放在独立文件里，谁改个业务文件名都不会让整片通道崩掉。
 *
 * 约定：
 *   - `toIpcError(err, fallbackCode)` → 带 `[CODE] 原文` 的 Error，且 `.code = CODE`、`.appError = true`；
 *   - `ipcWrap(fn)` → 统一包装 handler：LOCKED 原样抛（上层靠 code 识别），其余错误整形；
 *   - `errorResult(err, fallbackCode)` → `{ success:false, error:'[CODE] ...', code }`（新代码可用）；
 *   - `attachErrorCode(result, fallback)` → 老通道返回 `{ success:false, error:'...' }` 时**只补 `code` 字段**，
 *     `error` 文案原样保留（老测试按精确文案断言，不破）。
 */

/** 取不到 code 时的兜底错误码 */
const DEFAULT_CODE = 'IPC_FAILED';

/**
 * 把任意异常变成带 `[CODE]` 前缀的 Error（渲染层靠 code 分支，不靠字符串）。
 *
 * @param {any} err 原始异常（可能是 Error / 字符串 / 对象）
 * @param {string} [fallbackCode] 取不到 code 时的兜底
 * @returns {Error & { code: string, appError: boolean }} 带 code 的新异常
 */
function toIpcError(err, fallbackCode) {
  const code = String((err && err.code) || fallbackCode || DEFAULT_CODE);
  const raw = String((err && err.message) || err || '未知错误');
  const prefix = '[' + code + ']';
  /** @type {any} */
  const err2 = new Error(raw.indexOf(prefix) === 0 ? raw : prefix + ' ' + raw);
  err2.code = code;
  err2.appError = true;
  if (err && err.stack) err2.stack = err.stack;
  return err2;
}

/**
 * handler 包装：意外失败统一成带 code 的异常。
 *
 * LOCKED 原样抛出（不加工）：解锁守卫靠 code='LOCKED' 被上层识别，
 * 这一层不该动它的语义，也不该把它变成结果对象。
 *
 * @template {(...args: any[]) => any} F
 * @param {F} fn 原 handler
 * @returns {(...args: any[]) => Promise<any>} 包装后的 handler
 */
function ipcWrap(fn) {
  return async function wrapped(event, ...args) {
    try {
      return await fn(event, ...args);
    } catch (err) {
      if (err && /** @type {any} */ (err).code === 'LOCKED') throw err;
      throw toIpcError(err, DEFAULT_CODE);
    }
  };
}

/**
 * 把异常转成统一的失败返回对象。
 *
 * @param {any} err 原始异常
 * @param {string} [fallbackCode] 兜底错误码
 * @returns {{ success: false, error: string, code: string }}
 */
function errorResult(err, fallbackCode) {
  const e = toIpcError(err, fallbackCode);
  return { success: false, error: e.message, code: e.code };
}

/**
 * 老通道兼容：handler 返回对象且 `success === false` 时**只补**缺失的 `code`，不改 `error` 文案。
 * 非对象（字符串 / 数组 / null）或已有 code 的对象原样返回。
 *
 * @param {any} result handler 返回值
 * @param {string} [fallbackCode] 取不到 code 时的兜底
 * @returns {any}
 */
function attachErrorCode(result, fallbackCode) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  if (result.success !== false) return result;
  if (result.code !== undefined && result.code !== null && result.code !== '') return result;
  // error 本身已经带 `[CODE]` 前缀时沿用那个 code，避免两套事实源
  const errText = typeof result.error === 'string' ? result.error : '';
  const m = /^\[([A-Za-z0-9_.:-]+)\]/.exec(errText);
  const code = m ? m[1] : String(fallbackCode || DEFAULT_CODE);
  return { ...result, code };
}

/**
 * 造一个 code='LOCKED' 的异常（解锁门禁统一用它）。
 *
 * @param {string} [message]
 * @returns {Error & { code: string }}
 */
function lockedError(message) {
  /** @type {any} */
  const err = new Error(message || '密码库未解锁：请先解锁后再操作');
  err.code = 'LOCKED';
  return err;
}

module.exports = {
  DEFAULT_CODE,
  toIpcError,
  ipcWrap,
  errorResult,
  attachErrorCode,
  lockedError,
};
