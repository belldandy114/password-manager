'use strict';

/**
 * ipc-browser-session.js —— 1.39 / S2.1 的三条浏览器会话治理通道：
 *   el:browser-session  统一 stop / status（四来源：hit / trial / auth / codegen）
 *   el:session-import   把工作目录桶里的登录态 cookies 注入**当前点验 CDP 会话**
 *
 * 边界：
 *   1. 两条通道都是 `isUnlocked` fail-closed（锁定态回 {success:false,error:'locked',code:'locked'}）；
 *   2. 所有返回体都是 {success, data?, error?}（code 只用于 UI 分流）；
 *   3. cookies 永远不进日志、不进 skipped、不进出参 —— 只从磁盘读到内存后直发 CDP；
 *   4. 出问题的会话保持原有隔离行为（不复用别人的 profile / 不落盘到点验 profile），明确报错。
 */

const fs = require('fs');
const path = require('path');
const { attach } = require('./cdp');
const hitSession = require('./hit-session');

const HASH_RE = /^[0-9a-f]{16}$/i;
const STATE_FILE_NAME = '.pm-state.json';
const PROFILE_DIR_NAME = '.pm-profile';
/** 状态文件上限：Playwright storageState 正常几 KB；超过就拒绝，避免把大文件读进主进程 */
const STATE_FILE_MAX = 5 * 1024 * 1024;
const COOKIE_TIMEOUT_MS = 5000;

const SOURCES = ['hit', 'trial', 'auth', 'codegen', 'all'];

function fail(error, code) {
  return { success: false, error, code };
}

/**
 * cookie 字段白名单映射：storageState 的字段 → CDP Network.setCookie 的字段。
 * 不认识的字段一律丢掉；缺 name/value 的条目记一条**不含值**的 skipped 原因。
 */
function toCdpCookie(raw, index) {
  if (!raw || typeof raw !== 'object') return { skip: `第 ${index + 1} 条 cookie 不是对象` };
  const name = String(raw.name == null ? '' : raw.name);
  const value = String(raw.value == null ? '' : raw.value);
  if (!name || !value) return { skip: `第 ${index + 1} 条 cookie 缺少 name/value` };
  const cookie = { name, value };
  if (typeof raw.domain === 'string' && raw.domain) cookie.domain = raw.domain;
  else return { skip: `第 ${index + 1} 条 cookie 缺少 domain` };
  if (typeof raw.path === 'string' && raw.path) cookie.path = raw.path;
  else cookie.path = '/';
  if (raw.httpOnly === true) cookie.httpOnly = true;
  if (raw.secure === true) cookie.secure = true;
  const sameSite = String(raw.sameSite || '').toLowerCase();
  if (sameSite === 'strict' || sameSite === 'lax' || sameSite === 'none') {
    cookie.sameSite = sameSite[0].toUpperCase() + sameSite.slice(1);
  }
  const expires = Number(raw.expires);
  // storageState 的 -1 / 0 是会话 cookie；CDP 省略 expires 即为会话 cookie。
  if (Number.isFinite(expires) && expires > 0) cookie.expires = Math.floor(expires);
  return { cookie };
}

/**
 * @param {{ ipcMain?: object, isUnlocked: () => boolean, owner: object, dataDir?: string,
 *          attachImpl?: Function, getClient?: () => any }} deps
 */
function registerBrowserSessionIpc(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const ipcMain = (d && d.ipcMain) || require('electron').ipcMain;
  const owner = d.owner;
  const isUnlocked = () => (typeof d.isUnlocked === 'function' ? d.isUnlocked() === true : false);
  const attachImpl = typeof d.attachImpl === 'function' ? d.attachImpl : attach;
  const getClient = () => (typeof d.getClient === 'function' ? d.getClient() : hitSession.activeClient());

  // ---------------- el:browser-session（1 条通道 2 个 op） ----------------
  ipcMain.handle('el:browser-session', async (_event, input) => {
    if (!isUnlocked()) return fail('locked', 'locked');
    if (!owner) return fail('会话表未初始化', 'internal');
    const raw = input && typeof input === 'object' ? input : {};
    const op = String(raw.op || '').trim();
    if (op === 'status') return { success: true, data: owner.status() };
    if (op !== 'stop') return fail('未知的浏览器会话操作：' + op, 'bad-op');
    const source = raw.source == null ? 'all' : String(raw.source);
    if (SOURCES.indexOf(source) < 0) return fail('未知的浏览器会话来源：' + source, 'bad-source');
    try {
      const r = await owner.stop(source, 'ipc');
      const data = r && r.data ? r.data : {};
      return {
        success: r && r.success === true,
        data: {
          stopped: data.stopped !== false,
          killed: data.killed === true,
          alreadyStopped: data.alreadyStopped === true,
          reason: String(data.reason || ''),
          session: data.session || owner.status(),
        },
        ...(r && r.success === false ? { error: String(data.reason || '关闭失败') } : {}),
      };
    } catch (e) {
      return fail('关闭浏览器会话失败（详情见应用日志）', 'internal');
    }
  });

  // ---------------- el:session-import（登录态显式桥接） ----------------
  ipcMain.handle('el:session-import', async (_event, input) => {
    if (!isUnlocked()) return fail('locked', 'locked');
    const raw = input && typeof input === 'object' ? input : {};
    if (String(raw.op || '') !== 'import') return fail('未知的登录态导入操作', 'bad-op');
    const src = raw.source && typeof raw.source === 'object' ? raw.source : {};
    const dir = String(src.dir || '').trim();
    const hash = String(src.hash || '').trim().toLowerCase();
    if (!dir || !HASH_RE.test(hash)) return fail('工作目录或桶 hash 不合法', 'bad-args');
    const target = raw.target == null ? 'hit' : String(raw.target);
    if (target !== 'hit') return fail('目前只支持导入到点验会话（hit）', 'bad-target');

    // 路径由主进程算：只认 <dir>/.pm-profile/p-<16hex>/.pm-state.json，绝不接收渲染层传的文件路径。
    const workDir = path.resolve(dir);
    const bucketDir = path.join(workDir, PROFILE_DIR_NAME, `p-${hash}`);
    const statePath = path.join(bucketDir, STATE_FILE_NAME);
    if (path.basename(bucketDir) !== `p-${hash}`) return fail('桶路径不合法', 'bad-args');
    let stat = null;
    try { stat = fs.statSync(statePath); } catch { stat = null; }
    if (!stat || !stat.isFile()) return fail('没有找到该桶的登录态存档', 'state-missing');
    if (stat.size <= 0 || stat.size > STATE_FILE_MAX) return fail('登录态存档大小异常，已拒绝导入', 'state-invalid');

    let cookies = [];
    try {
      const text = fs.readFileSync(statePath, 'utf8');
      const j = JSON.parse(text);
      cookies = j && Array.isArray(j.cookies) ? j.cookies : [];
    } catch {
      return fail('登录态存档读取失败（格式损坏或无权限）', 'state-invalid');
    }
    if (!cookies.length) return fail('登录态存档里没有可导入的 cookies', 'state-empty');

    const client = getClient();
    if (!client || !client.url) return fail('当前没有可用的点验会话，请先完成一次点验打开浏览器', 'no-session');

    // 单独建一条只可发 Network.setCookie 的连接（cdp.js 的 cookieImport 模式），
    // 端点仍取自**当前点验会话的 page target** —— 不碰用户日常浏览器、不写点验 profile。
    let importer = null;
    const skipped = [];
    let imported = 0;
    try {
      importer = await attachImpl(client.url, { cookieImport: true, timeout: COOKIE_TIMEOUT_MS });
      for (let i = 0; i < cookies.length; i += 1) {
        const mapped = toCdpCookie(cookies[i], i);
        if (mapped.skip) { skipped.push(mapped.skip); continue; }
        try {
          await importer.send('Network.setCookie', mapped.cookie, COOKIE_TIMEOUT_MS);
          imported += 1;
        } catch {
          // 只记序号，不记 cookie 名/值/域（都可能含个人信息）
          skipped.push(`第 ${i + 1} 条 cookie 注入失败`);
        }
      }
    } catch {
      return fail('连不上当前点验会话的调试通道，登录态未导入（请重新点验后再试）', 'attach-failed');
    } finally {
      if (importer) {
        try { importer.close(); } catch { /* ignore */ }
      }
    }
    if (!imported) {
      return fail('登录态注入失败：没有一条 cookie 被接受（原隔离设置未改动）', 'import-failed');
    }
    /*
     * 1.43.0：注入完**就地重载**当前页。
     *
     * `Network.setCookie` 只对后续请求生效；页面里已经渲染的是「未登录」的旧文档，
     * 不重载的话用户看到的还是登录页 —— 接下来每条元素都命中不了（真实反馈：
     * 「即使用本地 cookie 也会检验不到后面的」）。重载失败不算导入失败（cookie 已经在
     * 浏览器里了），但要把事实带回去，让面板能提示「请手动刷新一下」。
     */
    let reloaded = false;
    let reloadCode = '';
    try {
      const r = typeof hitSession.reloadCurrentPage === 'function'
        ? await hitSession.reloadCurrentPage()
        : { ok: false, code: 'no-reload' };
      reloaded = !!(r && r.ok === true);
      reloadCode = String((r && r.code) || '');
    } catch (e) {
      reloadCode = 'reload-failed';
    }
    return {
      success: true,
      data: {
        imported,
        target: 'hit-profile',
        reloaded,
        ...(reloadCode && !reloaded ? { reloadCode } : {}),
        ...(skipped.length ? { skipped } : {}),
      },
    };
  });
}

module.exports = { registerBrowserSessionIpc, toCdpCookie };
