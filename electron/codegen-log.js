'use strict';

/**
 * codegen-log.js —— 录制子进程的**落盘日志**（借鉴清单 A1 第 3 点）。
 *
 * 为什么需要独立文件：`el:codegen-start` 失败只回一句「原因见主进程日志」，而主进程日志
 * （app.log）**刻意不收**子进程原文（Playwright 的报错里带页面地址与键入值，见
 * `codegen-args.js` 的 `CHILD_LOG_ALLOW`）。于是「录制起不来」这类问题在用户机器上
 * 完全无迹可查 —— 用户能提供的只有「没反应」三个字。
 *
 * 边界：
 *   · 文件在 `<userData>/codegen/codegen.log`，与录制产物同一权限级别（当前用户私有目录），
 *     **不**进 app.log、**不**进 IPC 全量体（只回尾部小段）；
 *   · 单文件封顶 `LOG_CAP`，超了保留尾部一半（按行对齐，不切半行）；
 *   · 任何写失败都只返回 `{ok:false}`，**绝不抛** —— 日志写不进去不能影响录制本身。
 */

const fsDefault = require('fs');
const path = require('path');

/** 单文件上限：256 KB ≈ 数千行，够定位问题，又不会把用户磁盘写爆 */
const LOG_CAP = 256 * 1024;
/** 回给界面的尾部上限：行数 / 字符数双限，避免把长堆栈整段塞进 IPC */
const TAIL_MAX_LINES = 20;
const TAIL_MAX_CHARS = 2000;

/** `<userData>/codegen/codegen.log`（userDataDir 由调用方注入，模块本身不碰 electron） */
function codegenLogPathOf(userDataDir) {
  const dir = String(userDataDir || '').trim();
  if (!dir) return '';
  return path.join(dir, 'codegen', 'codegen.log');
}

/**
 * 取尾部若干行（纯函数）。
 *
 * @param {string} text
 * @param {{maxLines?: number, maxChars?: number}} [opts]
 * @returns {string}
 */
function tailLines(text, opts) {
  const o = opts || {};
  const maxLines = Number.isFinite(o.maxLines) && o.maxLines > 0 ? Math.floor(o.maxLines) : TAIL_MAX_LINES;
  const maxChars = Number.isFinite(o.maxChars) && o.maxChars > 0 ? Math.floor(o.maxChars) : TAIL_MAX_CHARS;
  const src = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!src) return '';
  let out = src.split('\n').slice(-maxLines).join('\n');
  if (out.length > maxChars) out = '…' + out.slice(-maxChars);
  return out;
}

/**
 * 追加一段日志（可选带一行小标题），超上限时先截断再追加。
 *
 * @param {string} logPath
 * @param {string} head 小标题（一次会话只写一次；空串 = 不写）
 * @param {string} chunk 正文
 * @param {{cap?: number, fs?: typeof fsDefault}} [opts] `fs` 只为单测注入
 * @returns {{ok: boolean, bytes: number, rotated: boolean, error?: string}}
 */
function appendCodegenLog(logPath, head, chunk, opts) {
  const o = opts || {};
  const fsx = o.fs || fsDefault;
  const cap = Number.isFinite(o.cap) && o.cap > 0 ? Math.floor(o.cap) : LOG_CAP;
  const p = String(logPath || '');
  if (!p) return { ok: false, bytes: 0, rotated: false, error: 'no-log-path' };
  const body = String(chunk || '');
  const title = String(head || '');
  if (!body && !title) return { ok: true, bytes: 0, rotated: false };
  const block = (title ? title + '\n' : '') + body;
  try {
    const dir = path.dirname(p);
    if (!fsx.existsSync(dir)) fsx.mkdirSync(dir, { recursive: true });
    let size = 0;
    try { size = fsx.statSync(p).size; } catch { size = 0; }
    let rotated = false;
    if (size + block.length > cap) {
      // 保留尾部一半，从第一个整行开始（切半行会让日志第一行看起来像坏数据）
      let keep = '';
      try { keep = fsx.readFileSync(p, 'utf8'); } catch { keep = ''; }
      let tail = keep.slice(-Math.floor(cap / 2));
      const nl = tail.indexOf('\n');
      if (nl >= 0) tail = tail.slice(nl + 1);
      fsx.writeFileSync(p, `==== 日志超过 ${cap} 字节，已截断（保留尾部）====\n${tail}`, 'utf8');
      rotated = true;
    }
    fsx.appendFileSync(p, block, 'utf8');
    return { ok: true, bytes: block.length, rotated };
  } catch (e) {
    return { ok: false, bytes: 0, rotated: false, error: String((e && e.message) || e) };
  }
}

module.exports = {
  LOG_CAP,
  TAIL_MAX_LINES,
  TAIL_MAX_CHARS,
  codegenLogPathOf,
  tailLines,
  appendCodegenLog,
};
