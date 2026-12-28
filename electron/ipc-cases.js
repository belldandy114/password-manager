'use strict';

/**
 * 用例库 IPC（cases:*）。
 *
 * 设计取向：**只做文件管家**——用例文件由 xmind / Excel / Markdown 负责编辑，
 * 这里只负责「收纳 + 打开 + 导出」，不解析内容、不做应用内编辑。
 *
 * 安全约定（与 weekly / notes 一致）：
 *   - 所有相对路径过 `resolveInside()`，越界一律拒绝；
 *   - 删除走系统回收站（`shell.trashItem`），不做 `fs.unlink`；
 *   - 名称过 `safeName()`，重名自动加后缀，绝不覆盖已有文件。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { CASE_EXTS, safeName, resolveInside, uniqueName, canMoveInto } = require('./cases-paths');
const { CASE_MD_MAX_BYTES, parseCaseMarkdown, applyStatusMarks } = require('./case-md');
const { CASE_XMIND_MAX_BYTES, parseCaseXmindBuffer } = require('./case-xmind');
const {
  emptyExecStore, sanitizeExecStore, setCaseStatus, resetFile,
  remapExecPath, removeExecPath, hasExecPath, progressOf,
} = require('./case-exec');

/** 列表里不展示的系统垃圾文件 */
const IGNORED = new Set(['desktop.ini', 'thumbs.db', '.ds_store']);

/** @param {any} [deps] */
function registerCasesIpc(deps = {}) {
  const electronPkg = require('electron');
  const ipcMain = /** @type {import('electron').IpcMain} */ (deps.ipcMain || electronPkg.ipcMain);
  const shell = /** @type {import('electron').Shell} */ (deps.shell || electronPkg.shell);
  const dialog = /** @type {import('electron').Dialog} */ (deps.dialog || electronPkg.dialog);
  const getWindow = typeof deps.getWindow === 'function' ? deps.getWindow : () => null;
  const dataDir = String(deps.dataDir || '');
  const atomicWrite = typeof deps.writeFileAtomic === 'function' ? deps.writeFileAtomic : null;

  const configFile = path.join(dataDir, 'cases.json');
  const execFile = path.join(dataDir, 'cases-exec.json');

  /* ---------------- 用例执行：Markdown / XMind 解析缓存 + 状态存取 ---------------- */

  const isMdExt = (ext) => ext === '.md' || ext === '.markdown';
  const isXmindExt = (ext) => ext === '.xmind';
  /** 参与应用内执行的用例文件类型：Markdown + XMind */
  const isCaseExecExt = (ext) => isMdExt(ext) || isXmindExt(ext);
  const maxCaseBytesOf = (ext) => (isXmindExt(ext) ? CASE_XMIND_MAX_BYTES : CASE_MD_MAX_BYTES);
  const parseCasesFromBuffer = async (buf, ext) => {
    if (isXmindExt(ext)) return parseCaseXmindBuffer(buf);
    const { decodeTextBuffer } = require('./text-encoding');
    return parseCaseMarkdown(decodeTextBuffer(buf).text);
  };

  /** 解析缓存：按绝对路径存，mtimeMs + size 变了才重读；上限 500 条防无限增长 */
  const parsedCache = new Map();
  const casesOfFile = async (full, st, ext) => {
    if (!isCaseExecExt(ext)) return [];
    if (st.size > maxCaseBytesOf(ext)) return [];
    const hit = parsedCache.get(full);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.cases;
    let cases = [];
    try {
      const buf = await fs.promises.readFile(full);
      cases = await parseCasesFromBuffer(buf, ext);
    } catch { cases = []; }
    if (parsedCache.size > 500) parsedCache.clear();
    parsedCache.set(full, { mtimeMs: st.mtimeMs, size: st.size, cases });
    return cases;
  };

  /** 执行记录内存缓存：文件不存在 / 坏 JSON / 结构不对都按空库处理，不抛错 */
  let execCache = null;
  const loadExec = () => {
    if (execCache) return execCache;
    try {
      execCache = sanitizeExecStore(JSON.parse(fs.readFileSync(execFile, 'utf8')));
    } catch {
      execCache = emptyExecStore();
    }
    return execCache;
  };
  const saveExec = (store) => {
    const raw = JSON.stringify(store, null, 2);
    if (atomicWrite) {
      atomicWrite(execFile, raw);
    } else {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = `${execFile}.tmp`;
      fs.writeFileSync(tmp, raw, 'utf8');
      fs.renameSync(tmp, execFile);
    }
    execCache = store;
  };
  /** 改名/移动/删除后的账本迁移属于尽力而为：失败不影响文件操作本身 */
  const migrateExec = (fn) => {
    try {
      const cur = loadExec();
      const next = fn(cur);
      if (next !== cur) saveExec(next);
    } catch { /* 记录迁移失败不阻断文件操作 */ }
  };

  const toPosixRel = (root, full) => path.relative(root, full).split(path.sep).join('/');

  /** 校验并解析一个用例文件（exec-get / exec-set / exec-reset 共用） */
  const openCaseFile = (rel) => {
    const cfg = readConfig();
    if (!cfg.root) return { error: '还没有设置用例库目录' };
    if (!fs.existsSync(cfg.root)) {
      return { error: '用例库目录不存在（可能被移动或删除了），请重新选择' };
    }
    const { target, error } = resolveInside(cfg.root, rel);
    if (error) return { error };
    if (!fs.existsSync(target)) return { error: '文件不存在' };
    let st;
    try { st = fs.statSync(target); } catch (e) { return { error: e.message }; }
    if (!st.isFile()) return { error: '只能对 Markdown / XMind 用例文件执行' };
    const ext = path.extname(target).toLowerCase();
    if (!isCaseExecExt(ext)) return { error: '仅支持 .md / .markdown / .xmind 用例文件' };
    return { cfg, full: target, rel: toPosixRel(cfg.root, target), st, ext };
  };

  /**
   * 只查解析缓存（不读盘、不解析）：列表/搜索先秒开，
   * 真正缺进度的文件由渲染层随后调 cases:progress 后台补齐。
   */
  const cachedCasesOfFile = (full, st) => {
    const hit = parsedCache.get(full);
    return hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size ? hit.cases : undefined;
  };

  /** 某文件当前进度（只查解析缓存）：没解析出用例时返回 undefined（列表里不显示进度块） */
  const progressForFile = (rel, full, st) => {
    const cases = cachedCasesOfFile(full, st);
    if (!cases || !cases.length) return undefined;
    try {
      return progressOf(cases, loadExec().files[rel]);
    } catch {
      return undefined;
    }
  };

  /** 删除后清掉该文件/目录的解析缓存，避免同名文件重建时命中旧条目 */
  const forgetParsed = (fullTarget) => {
    for (const key of [...parsedCache.keys()]) {
      if (key === fullTarget || key.startsWith(fullTarget + path.sep)) parsedCache.delete(key);
    }
  };

  /** 按原文件编码重新编码（保留 BOM）；不支持的编码返回 null（不改源文件） */
  const encodeLike = (originalBuf, text, encoding) => {
    const hasUtf8Bom = originalBuf.length >= 3
      && originalBuf[0] === 0xEF && originalBuf[1] === 0xBB && originalBuf[2] === 0xBF;
    if (encoding === 'utf-8') {
      const body = Buffer.from(text, 'utf8');
      return hasUtf8Bom ? Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), body]) : body;
    }
    if (encoding === 'utf-16le') {
      return Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')]);
    }
    if (encoding === 'utf-16be') {
      const le = Buffer.from(text, 'utf16le');
      const be = Buffer.alloc(le.length);
      for (let i = 0; i < le.length; i += 2) { be[i] = le[i + 1]; be[i + 1] = le[i]; }
      return Buffer.concat([Buffer.from([0xFE, 0xFF]), be]);
    }
    return null;
  };

  /**
   * 把执行状态写回 Markdown 源文件：每条用例标题行末尾追加 🟢（通过）/ 🔴（不通过）/ 🟡（受阻），
   * 未执行则移除。这样用系统默认应用打开 md 也能直接看到状态。
   * 只支持 UTF-8 / UTF-16 编码（保留原 BOM 与换行符）；GBK 等不改源文件、只记在应用内。
   * 写回失败会抛错，调用方据此不保存本次状态（避免界面显示已保存但文件没写上）。
   */
  const writeMarksToCaseFile = (info, cases, fileRecords) => {
    // XMind 是二进制归档，状态只落 cases-exec.json；只有 Markdown 源文件支持行内圆点回写
    if (!isMdExt(info.ext)) return;
    const buf = fs.readFileSync(info.full);
    const { decodeTextBuffer } = require('./text-encoding');
    const { text, encoding } = decodeTextBuffer(buf);
    const records = fileRecords || {};
    const items = cases.map(c => ({ line: c.line, status: records[c.id]?.status || 'untested' }));
    const nextText = applyStatusMarks(text, items);
    if (nextText === text) return;
    const out = encodeLike(buf, nextText, encoding);
    if (!out) return;
    fs.writeFileSync(info.full, out);
    try {
      const st2 = fs.statSync(info.full);
      parsedCache.set(info.full, { mtimeMs: st2.mtimeMs, size: st2.size, cases });
    } catch { /* 缓存更新失败不影响写回结果 */ }
  };

  const readConfig = () => {
    try {
      const raw = fs.readFileSync(configFile, 'utf8');
      const j = JSON.parse(raw);
      return { root: typeof j.root === 'string' ? j.root : '' };
    } catch {
      return { root: '' };
    }
  };
  const writeConfig = (cfg) => {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2), 'utf8');
      return true;
    } catch {
      return false;
    }
  };

  /** 读库配置：目录不存在时不自动创建（用户可能把盘拔了，别悄悄建个空库） */
  ipcMain.handle('cases:config', async () => {
    try {
      const cfg = readConfig();
      const root = cfg.root && fs.existsSync(cfg.root) ? cfg.root : '';
      return {
        success: true,
        data: {
          root,
          configured: !!cfg.root,
          exists: !!root,
        },
      };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 首次设置 / 重新选择空库：只保存，不迁移 */
  ipcMain.handle('cases:choose-root', async () => {
    try {
      const r = await dialog.showOpenDialog(getWindow(), {
        title: '选择用例库目录（建议放在云盘/固定盘，名称为 Test_Cases）',
        buttonLabel: '设为用例库',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (r.canceled || !r.filePaths || !r.filePaths[0]) return { success: false, canceled: true };
      const root = path.resolve(r.filePaths[0]);
      fs.mkdirSync(root, { recursive: true });
      writeConfig({ root });
      startWatch(root);
      return { success: true, data: { root } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 统计目录下的文件数（迁移后校验用） */
  const countFiles = (dir) => {
    let n = 0;
    const walk = (d) => {
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.isDirectory()) walk(path.join(d, e.name));
        else n += 1;
      }
    };
    walk(dir);
    return n;
  };

  /**
   * 更改库位置：复制 → 校验文件数 → 把旧目录丢进回收站。
   * 校验不过就保留旧目录并报错，绝不「先删再复制」。
   */
  ipcMain.handle('cases:change-root', async (_event, { next } = {}) => {
    try {
      const cfg = readConfig();
      const oldRoot = cfg.root && fs.existsSync(cfg.root) ? cfg.root : '';
      const target = path.resolve(String(next || ''));
      if (!target) return { success: false, error: '没有选择新目录' };
      if (oldRoot && (target === oldRoot || target.startsWith(oldRoot + path.sep))) {
        return { success: false, error: '新目录不能是当前用例库本身或它的子目录' };
      }
      if (oldRoot && oldRoot.startsWith(target + path.sep)) {
        return { success: false, error: '新目录不能是当前用例库的上级目录' };
      }
      fs.mkdirSync(target, { recursive: true });

      let moved = 0;
      if (oldRoot) {
        const before = countFiles(oldRoot);
        fs.cpSync(oldRoot, target, { recursive: true, force: true });
        const after = countFiles(target);
        if (before !== after) {
          return {
            success: false,
            error: `复制校验失败（旧目录 ${before} 个文件，新目录 ${after} 个），旧目录已保留`,
          };
        }
        moved = after;
      }
      writeConfig({ root: target });
      startWatch(target);
      // 校验通过后再清理旧目录：进回收站，可恢复
      if (oldRoot) {
        try { await shell.trashItem(oldRoot); } catch { /* 删不掉不影响新库可用 */ }
      }
      return { success: true, data: { root: target, moved } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 列出某个目录（rel 为空 = 库根） */
  ipcMain.handle('cases:list', async (_event, { rel } = {}) => {
    try {
      const cfg = readConfig();
      if (!cfg.root) return { success: true, data: { configured: false, root: '', rel: '', dirs: [], files: [] } };
      if (!fs.existsSync(cfg.root)) {
        return { success: false, error: '用例库目录不存在（可能被移动或删除了），请重新选择' };
      }
      startWatch(cfg.root);
      const { target, error } = resolveInside(cfg.root, rel);
      if (error) return { success: false, error };
      if (!fs.existsSync(target)) return { success: false, error: '目录不存在' };

      const dirs = [];
      const files = [];
      const entries = fs.readdirSync(target, { withFileTypes: true });
      for (const e of entries) {
        if (IGNORED.has(e.name.toLowerCase())) continue;
        if (e.name.startsWith('.')) continue;
        const full = path.join(target, e.name);
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        const childRel = path.relative(cfg.root, full).split(path.sep).join('/');
        if (e.isDirectory()) {
          // 一层统计：文件数（模块用）+ 子文件夹数（系统用，避免「有模块但顶层没文件」显示 0）
          let count = 0;
          let subDirs = 0;
          try {
            const kids = fs.readdirSync(full, { withFileTypes: true });
            count = kids.filter(x => x.isFile()).length;
            subDirs = kids.filter(x => x.isDirectory()).length;
          } catch { /* 权限问题就不显示 */ }
          dirs.push({ name: e.name, rel: childRel, mtime: st.mtime.toISOString(), fileCount: count, dirCount: subDirs });
        } else {
          const ext = path.extname(e.name).toLowerCase();
          // 可执行用例：只带缓存命中的进度（不阻塞目录列表）；未命中的由 cases:progress 后台补
          const prog = progressForFile(childRel, full, st);
          files.push({
            name: e.name,
            rel: childRel,
            size: st.size,
            mtime: st.mtime.toISOString(),
            ext,
            ...(prog ? { caseProgress: prog } : {}),
          });
        }
      }
      dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
      files.sort((a, b) => b.mtime.localeCompare(a.mtime));
      return {
        success: true,
        data: {
          configured: true,
          root: cfg.root,
          rel: String(rel || ''),
          dirs,
          files,
        },
      };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 新建文件夹 */
  ipcMain.handle('cases:mkdir', async (_event, { rel, name } = {}) => {
    try {
      const cfg = readConfig();
      if (!cfg.root) return { success: false, error: '还没有设置用例库目录' };
      const { target: parent, error } = resolveInside(cfg.root, rel);
      if (error) return { success: false, error };
      const checked = safeName(name);
      if (checked.error) return { success: false, error: checked.error };
      if (!fs.existsSync(parent)) return { success: false, error: '当前目录不存在' };
      const existing = fs.readdirSync(parent);
      const finalName = uniqueName(existing, checked.name);
      fs.mkdirSync(path.join(parent, finalName));
      return { success: true, data: { name: finalName } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 重命名（文件或文件夹） */
  ipcMain.handle('cases:rename', async (_event, { rel, name } = {}) => {
    try {
      const cfg = readConfig();
      if (!cfg.root) return { success: false, error: '还没有设置用例库目录' };
      const { target, error } = resolveInside(cfg.root, rel);
      if (error) return { success: false, error };
      if (!fs.existsSync(target)) return { success: false, error: '文件或文件夹不存在' };
      if (path.resolve(target) === path.resolve(cfg.root)) {
        return { success: false, error: '不能重命名库根目录' };
      }
      const checked = safeName(name);
      if (checked.error) return { success: false, error: checked.error };
      const parent = path.dirname(target);
      const nextPath = path.join(parent, checked.name);
      if (nextPath !== target && fs.existsSync(nextPath)) {
        return { success: false, error: '同目录下已经有同名文件/文件夹' };
      }
      fs.renameSync(target, nextPath);
      const newRel = path.relative(cfg.root, nextPath).split(path.sep).join('/');
      // 执行记录跟着文件/目录一起改名（精确项 + 目录前缀）
      const oldRel = toPosixRel(cfg.root, target);
      if (hasExecPath(loadExec(), oldRel)) {
        migrateExec(cur => remapExecPath(cur, oldRel, newRel));
      }
      return { success: true, data: { rel: newRel, name: checked.name } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 选文件（上传前） */
  ipcMain.handle('cases:pick-files', async () => {
    try {
      const r = await dialog.showOpenDialog(getWindow(), {
        title: '选择要放进用例库的文件',
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: '用例文件', extensions: CASE_EXTS.map(e => e.replace(/^\./, '')) },
          { name: '全部文件', extensions: ['*'] },
        ],
      });
      if (r.canceled || !r.filePaths?.length) return { success: false, canceled: true };
      return { success: true, data: r.filePaths };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 把选中的文件复制进当前目录（重名自动加后缀） */
  ipcMain.handle('cases:import', async (_event, { rel, files } = {}) => {
    try {
      const cfg = readConfig();
      if (!cfg.root) return { success: false, error: '还没有设置用例库目录' };
      const { target: dir, error } = resolveInside(cfg.root, rel);
      if (error) return { success: false, error };
      if (!fs.existsSync(dir)) return { success: false, error: '当前目录不存在' };
      const list = Array.isArray(files) ? files : [];
      if (!list.length) return { success: false, error: '没有选择文件' };

      const imported = [];
      const failed = [];
      for (const src of list) {
        try {
          const st = fs.statSync(src);
          if (!st.isFile()) { failed.push(`${path.basename(src)}（不是文件）`); continue; }
          const checked = safeName(path.basename(src));
          if (checked.error) { failed.push(`${path.basename(src)}（${checked.error}）`); continue; }
          const existing = fs.readdirSync(dir);
          const finalName = uniqueName(existing, checked.name);
          fs.copyFileSync(src, path.join(dir, finalName));
          imported.push(finalName);
        } catch (e) {
          failed.push(`${path.basename(src)}（${e.message}）`);
        }
      }
      return { success: true, data: { imported, failed } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 删除（进系统回收站） */
  ipcMain.handle('cases:delete', async (_event, { rel } = {}) => {
    try {
      const cfg = readConfig();
      if (!cfg.root) return { success: false, error: '还没有设置用例库目录' };
      const { target, error } = resolveInside(cfg.root, rel);
      if (error) return { success: false, error };
      if (path.resolve(target) === path.resolve(cfg.root)) return { success: false, error: '不能删除库根目录' };
      if (!fs.existsSync(target)) return { success: false, error: '文件或文件夹已经不存在' };
      await shell.trashItem(target);
      const relPosix = toPosixRel(cfg.root, target);
      forgetParsed(target);
      if (hasExecPath(loadExec(), relPosix)) {
        migrateExec(cur => removeExecPath(cur, relPosix));
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /**
   * 用系统默认应用打开；没有关联应用时弹 Windows 的「打开方式」。
   * openPath 返回空串表示成功，返回非空字符串是错误信息（Electron 的约定）。
   */
  ipcMain.handle('cases:open', async (_event, { rel } = {}) => {
    try {
      const cfg = readConfig();
      if (!cfg.root) return { success: false, error: '还没有设置用例库目录' };
      const { target, error } = resolveInside(cfg.root, rel);
      if (error) return { success: false, error };
      if (!fs.existsSync(target)) return { success: false, error: '文件不存在' };

      const msg = await shell.openPath(target);
      if (!msg) return { success: true, data: { how: 'default' } };

      if (process.platform === 'win32') {
        // 系统「打开方式」对话框：用户自己挑一个应用，这个文件从此有了关联
        spawn('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', target], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        }).unref();
        return { success: true, data: { how: 'open-with' } };
      }
      return { success: false, error: `没有可用的默认应用：${msg}` };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 强制「用其他应用打开」：不试默认应用，直接弹系统「打开方式」 */
  ipcMain.handle('cases:open-with', async (_event, { rel } = {}) => {
    try {
      const cfg = readConfig();
      if (!cfg.root) return { success: false, error: '还没有设置用例库目录' };
      const { target, error } = resolveInside(cfg.root, rel);
      if (error) return { success: false, error };
      if (!fs.existsSync(target)) return { success: false, error: '文件不存在' };
      if (process.platform !== 'win32') return { success: false, error: '当前系统不支持「打开方式」对话框' };
      spawn('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', target], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
      return { success: true, data: { how: 'open-with' } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  /** 在资源管理器里定位 */
  ipcMain.handle('cases:reveal', async (_event, { rel } = {}) => {
    try {
      const cfg = readConfig();
      if (!cfg.root) return { success: false, error: '还没有设置用例库目录' };
      const { target, error } = resolveInside(cfg.root, rel);
      if (error) return { success: false, error };
      if (!fs.existsSync(target)) return { success: false, error: '文件不存在' };
      shell.showItemInFolder(target);
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /**
   * 移动（拖拽到左侧目录）：文件可放到任意一级；文件夹只能放到根 / 系统这一级。
   * 目标重名自动加后缀，不动源文件的内容。
   */
  ipcMain.handle('cases:move', async (_event, { rel, targetRel } = {}) => {
    try {
      const cfg = readConfig();
      if (!cfg.root) return { success: false, error: '还没有设置用例库目录' };
      const src = resolveInside(cfg.root, rel);
      if (src.error) return { success: false, error: src.error };
      const dst = resolveInside(cfg.root, targetRel);
      if (dst.error) return { success: false, error: dst.error };
      if (!fs.existsSync(src.target)) return { success: false, error: '源文件不存在' };
      if (!fs.existsSync(dst.target)) return { success: false, error: '目标目录不存在' };
      if (!fs.statSync(dst.target).isDirectory()) return { success: false, error: '目标不是文件夹' };
      if (path.resolve(src.target) === path.resolve(cfg.root)) {
        return { success: false, error: '不能移动库根目录' };
      }
      const isDir = fs.statSync(src.target).isDirectory();
      // 不能把文件夹拖进它自己或它的子目录
      if (isDir && (dst.target === src.target || dst.target.startsWith(src.target + path.sep))) {
        return { success: false, error: '不能移动到自身或自己的子目录' };
      }
      const depthRule = canMoveInto(isDir, targetRel);
      if (!depthRule.ok) return { success: false, error: depthRule.error };

      const parent = path.dirname(src.target);
      if (path.resolve(parent) === path.resolve(dst.target)) {
        return { success: true, data: { unchanged: true, rel: String(rel || '') } };
      }
      const finalName = uniqueName(fs.readdirSync(dst.target), path.basename(src.target));
      const nextPath = path.join(dst.target, finalName);
      fs.renameSync(src.target, nextPath);
      const newRel = path.relative(cfg.root, nextPath).split(path.sep).join('/');
      const oldRel = toPosixRel(cfg.root, src.target);
      if (hasExecPath(loadExec(), oldRel)) {
        migrateExec(cur => remapExecPath(cur, oldRel, newRel));
      }
      return { success: true, data: { rel: newRel, name: finalName } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  /** 选一个目录（更改用例库位置时用；与导出目录分开，避免标题误导） */
  ipcMain.handle('cases:pick-dir', async () => {
    try {
      const r = await dialog.showOpenDialog(getWindow(), {
        title: '选择新的用例库目录',
        buttonLabel: '迁到这里',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (r.canceled || !r.filePaths?.[0]) return { success: false, canceled: true };
      return { success: true, data: r.filePaths[0] };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  /** 选导出目标目录 */
  ipcMain.handle('cases:pick-export-dir', async () => {
    try {
      const r = await dialog.showOpenDialog(getWindow(), {
        title: '导出到哪个目录',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (r.canceled || !r.filePaths?.[0]) return { success: false, canceled: true };
      return { success: true, data: r.filePaths[0] };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 导出：把选中的文件/文件夹复制到目标目录（同名加后缀，不覆盖） */
  ipcMain.handle('cases:export', async (_event, { rels, dest } = {}) => {
    try {
      const cfg = readConfig();
      if (!cfg.root) return { success: false, error: '还没有设置用例库目录' };
      const destDir = path.resolve(String(dest || ''));
      if (!destDir || !fs.existsSync(destDir)) return { success: false, error: '导出目录不存在' };
      const list = Array.isArray(rels) ? rels : [];
      if (!list.length) return { success: false, error: '没有选中要导出的内容' };

      const exported = [];
      const failed = [];
      for (const rel of list) {
        try {
          const { target, error } = resolveInside(cfg.root, rel);
          if (error) { failed.push(`${rel}（${error}）`); continue; }
          if (!fs.existsSync(target)) { failed.push(`${rel}（不存在）`); continue; }
          const name = uniqueName(fs.readdirSync(destDir), path.basename(target));
          fs.cpSync(target, path.join(destDir, name), { recursive: true, force: false });
          exported.push(name);
        } catch (e) {
          failed.push(`${rel}（${e.message}）`);
        }
      }
      return { success: true, data: { exported, failed, dest: destDir } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  /* ---------------- 预览 / 搜索 / 整文件夹导入 / 变更监听 ---------------- */

  const PREVIEW_TEXT_EXT = new Set(['.md', '.markdown', '.txt', '.json', '.log', '.csv', '.yaml', '.yml', '.xml', '.sql', '.jmx', '.html', '.htm', '.css', '.js', '.ts']);
  const PREVIEW_IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
  const PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
  const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' };

  /** 应用内预览：文本 / CSV / Markdown / 图片 / Excel；其余返回 binary 让界面提示「用默认应用打开」 */
  ipcMain.handle('cases:preview', async (_event, { rel } = {}) => {
    try {
      const cfg = readConfig();
      if (!cfg.root) return { success: false, error: '还没有设置用例库目录' };
      const { target, error } = resolveInside(cfg.root, rel);
      if (error) return { success: false, error };
      if (!fs.existsSync(target)) return { success: false, error: '文件不存在' };
      const st = fs.statSync(target);
      if (st.isDirectory()) return { success: false, error: '文件夹不支持预览' };
      if (st.size > PREVIEW_MAX_BYTES) {
        return { success: true, data: { kind: 'too-large', size: st.size, name: path.basename(target) } };
      }
      const ext = path.extname(target).toLowerCase();

      if (PREVIEW_IMAGE_EXT.has(ext)) {
        const buf = fs.readFileSync(target);
        return {
          success: true,
          data: { kind: 'image', dataUrl: `data:${MIME[ext] || 'image/png'};base64,${buf.toString('base64')}`, size: st.size, name: path.basename(target) },
        };
      }

      if (ext === '.xlsx' || ext === '.xls') {
        // 主进程解析（渲染层只收二维数组），最多 6 个 sheet × 200 行 × 30 列
        const XLSX = require('xlsx');
        const wb = XLSX.readFile(target, { cellDates: false, sheetRows: 201 });
        const sheets = (wb.SheetNames || []).slice(0, 6).map(name => {
          const grid = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, defval: '' });
          const rows = grid.slice(0, 200).map(r => (Array.isArray(r) ? r.slice(0, 30).map(v => String(v == null ? '' : v)) : []));
          return { name, rows, more: grid.length > 200 };
        });
        return { success: true, data: { kind: 'table', sheets, size: st.size, name: path.basename(target) } };
      }

      if (PREVIEW_TEXT_EXT.has(ext)) {
        const { decodeTextBuffer, encodingLabel } = require('./text-encoding');
        const { text, encoding } = decodeTextBuffer(fs.readFileSync(target));
        const kind = ext === '.csv' ? 'csv' : (ext === '.md' || ext === '.markdown') ? 'markdown' : 'text';
        let rows = null;
        if (kind === 'csv') {
          const { parseCsv } = require('./csv');
          rows = parseCsv(text).slice(0, 200);
        }
        return {
          success: true,
          data: {
            kind,
            text: text.slice(0, 400000),
            rows,
            encoding: encodingLabel(encoding),
            size: st.size,
            name: path.basename(target),
          },
        };
      }

      return { success: true, data: { kind: 'binary', size: st.size, ext, name: path.basename(target) } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 全库搜索（两级目录内按文件名匹配） */
  ipcMain.handle('cases:search', async (_event, { q, limit } = {}) => {
    try {
      const cfg = readConfig();
      if (!cfg.root || !fs.existsSync(cfg.root)) return { success: false, error: '用例库目录不可用' };
      const needle = String(q || '').trim().toLowerCase();
      // 空查询 = 给命令面板预热用：返回前 N 个文件（面板里再做本地过滤）
      const max = Math.max(1, Math.min(Number(limit) || 100, 300));
      const hits = [];
      const walk = (dir, depth) => {
        if (hits.length >= max) return;
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (hits.length >= max) return;
          if (IGNORED.has(e.name.toLowerCase()) || e.name.startsWith('.')) continue;
          const full = path.join(dir, e.name);
          const childRel = path.relative(cfg.root, full).split(path.sep).join('/');
          if (e.isDirectory()) {
            if (depth < 2) walk(full, depth + 1);
            continue;
          }
          if (needle && !e.name.toLowerCase().includes(needle)) continue;
          let st = null;
          try { st = fs.statSync(full); } catch { /* 忽略 */ }
          const ext = path.extname(e.name).toLowerCase();
          const prog = st ? progressForFile(childRel, full, st) : undefined;
          hits.push({
            name: e.name,
            rel: childRel,
            size: st ? st.size : 0,
            mtime: st ? st.mtime.toISOString() : '',
            ext,
            dir: path.dirname(childRel) === '.' ? '' : path.dirname(childRel).split(path.sep).join('/'),
            ...(prog ? { caseProgress: prog } : {}),
          });
        }
      };
      walk(cfg.root, 0);
      return { success: true, data: { hits } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /* ---------------- 用例执行（Markdown 用例：解析 + 状态记录） ---------------- */

  /**
   * 后台补齐 Markdown 用例进度（不阻塞目录列表）。
   * 入参 rels：文件相对路径数组（只处理 .md/.markdown，最多 500 个）。
   * 读盘 + 解析并发上限 8；解析结果进 parsedCache，后续列表 / 进度直接命中。
   */
  ipcMain.handle('cases:progress', async (_event, { rels } = {}) => {
    try {
      const cfg = readConfig();
      if (!cfg.root || !fs.existsSync(cfg.root)) return { success: false, error: '用例库目录不可用' };
      const rawList = Array.isArray(rels) ? rels : [];
      const list = [...new Set(rawList.filter(x => typeof x === 'string' && x).slice(0, 500))];
      const progress = {};
      let cursor = 0;
      const worker = async () => {
        for (;;) {
          const idx = cursor;
          cursor += 1;
          if (idx >= list.length) return;
          const rel = list[idx];
          const { target, error } = resolveInside(cfg.root, rel);
          if (error) continue;
          const ext = path.extname(target).toLowerCase();
          if (!isCaseExecExt(ext)) continue;
          try {
            const st = await fs.promises.stat(target);
            if (!st.isFile() || st.size > maxCaseBytesOf(ext)) continue;
            let cases = cachedCasesOfFile(target, st);
            if (!cases) {
              const buf = await fs.promises.readFile(target);
              cases = await parseCasesFromBuffer(buf, ext);
              if (parsedCache.size > 500) parsedCache.clear();
              parsedCache.set(target, { mtimeMs: st.mtimeMs, size: st.size, cases });
            }
            if (!cases.length) continue;
            const relPosix = toPosixRel(cfg.root, target);
            progress[relPosix] = progressOf(cases, loadExec().files[relPosix]);
          } catch { /* 单个文件读失败不影响其它文件 */ }
        }
      };
      await Promise.all(Array.from({ length: Math.min(8, list.length) }, worker));
      return { success: true, data: { progress } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 读取一个 Markdown 文件的用例列表、已执行状态与进度汇总 */
  ipcMain.handle('cases:exec-get', async (_event, { rel } = {}) => {
    try {
      const info = openCaseFile(rel);
      if (info.error) return { success: false, error: info.error };
      const cases = await casesOfFile(info.full, info.st, info.ext);
      const recs = loadExec().files[info.rel] || {};
      const statuses = {};
      for (const c of cases) {
        const r = recs[c.id];
        if (r && (r.status === 'passed' || r.status === 'failed' || r.status === 'blocked')) {
          statuses[c.id] = { status: r.status, at: r.at || '' };
        }
      }
      return { success: true, data: { rel: info.rel, cases, statuses, progress: progressOf(cases, recs) } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 标记/清除单条用例的执行状态；只有当前解析结果里存在的 caseId 才接受 */
  ipcMain.handle('cases:exec-set', async (_event, { rel, caseId, status } = {}) => {
    try {
      if (!['passed', 'failed', 'blocked', 'untested'].includes(status)) {
        return { success: false, error: '无效的执行状态' };
      }
      if (typeof caseId !== 'string' || !caseId) {
        return { success: false, error: '缺少用例标识' };
      }
      const info = openCaseFile(rel);
      if (info.error) return { success: false, error: info.error };
      const cases = await casesOfFile(info.full, info.st, info.ext);
      if (!cases.some(c => c.id === caseId)) {
        return { success: false, error: '用例不存在或文件已变更，请重新解析后再试' };
      }
      const next = setCaseStatus(loadExec(), info.rel, caseId, status, new Date().toISOString());
      // 先写回 Markdown 源文件（外部打开也能看到状态）；写失败则不保存本次状态
      writeMarksToCaseFile(info, cases, next.files[info.rel]);
      saveExec(next);
      const recs = next.files[info.rel] || {};
      const statuses = {};
      for (const c of cases) {
        const r = recs[c.id];
        if (r) statuses[c.id] = { status: r.status, at: r.at || '' };
      }
      return { success: true, data: { statuses, progress: progressOf(cases, recs) } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 清空一个文件的全部执行记录（重新执行整份用例） */
  ipcMain.handle('cases:exec-reset', async (_event, { rel } = {}) => {
    try {
      const info = openCaseFile(rel);
      if (info.error) return { success: false, error: info.error };
      const cases = await casesOfFile(info.full, info.st, info.ext);
      const hadRecords = hasExecPath(loadExec(), info.rel);
      const next = resetFile(loadExec(), info.rel);
      // 清掉源文件里的状态标记；写失败则保留原状态记录
      writeMarksToCaseFile(info, cases, {});
      if (hadRecords) saveExec(next);
      return { success: true, data: { statuses: {}, progress: progressOf(cases, {}) } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 选一个文件夹用于整目录导入 */
  ipcMain.handle('cases:pick-import-dir', async () => {
    try {
      const r = await dialog.showOpenDialog(getWindow(), {
        title: '选择要导入的用例文件夹',
        buttonLabel: '导入',
        properties: ['openDirectory'],
      });
      if (r.canceled || !r.filePaths?.[0]) return { success: false, canceled: true };
      return { success: true, data: r.filePaths[0] };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /** 整目录导入：复制到当前目录下（保留内部结构，重名自动加后缀） */
  ipcMain.handle('cases:import-folder', async (_event, { rel, dir } = {}) => {
    try {
      const cfg = readConfig();
      if (!cfg.root) return { success: false, error: '还没有设置用例库目录' };
      const { target: destDir, error } = resolveInside(cfg.root, rel);
      if (error) return { success: false, error };
      if (!fs.existsSync(destDir)) return { success: false, error: '当前目录不存在' };
      const srcDir = path.resolve(String(dir || ''));
      if (!srcDir || !fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
        return { success: false, error: '源文件夹不存在' };
      }
      if (String(rel || '').split('/').filter(Boolean).length >= 2) {
        return { success: false, error: '最多两级：请在系统或根目录导入文件夹' };
      }
      if (path.resolve(srcDir) === path.resolve(cfg.root)) return { success: false, error: '不能导入用例库自身' };
      const name = uniqueName(fs.readdirSync(destDir), path.basename(srcDir));
      fs.cpSync(srcDir, path.join(destDir, name), { recursive: true, force: false });
      let files = 0;
      const count = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) count(path.join(d, e.name)); else files += 1; } };
      count(path.join(destDir, name));
      return { success: true, data: { name, files } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  /* 文件变更自动刷新：fs.watch 递归监听用例库根目录，防抖后通知渲染层 */
  let watcher = null;
  let watchRoot = '';
  let watchTimer = null;
  const stopWatch = () => {
    if (watchTimer) { clearTimeout(watchTimer); watchTimer = null; }
    if (watcher) { try { watcher.close(); } catch { /* ignore */ } watcher = null; }
    watchRoot = '';
  };
  const startWatch = (root) => {
    if (!root) return;
    if (watcher && watchRoot === root) return;
    stopWatch();
    const win = getWindow();
    if (!win) return;
    try {
      watcher = fs.watch(root, { recursive: true }, () => {
        if (watchTimer) clearTimeout(watchTimer);
        watchTimer = setTimeout(() => {
          watchTimer = null;
          const w = getWindow();
          if (w && !w.isDestroyed()) w.webContents.send('cases:changed');
        }, 500);
      });
      watcher.on('error', () => stopWatch());
      watchRoot = root;
    } catch { /* 某些盘符不支持递归监听，静默降级为手动刷新 */ }
  };
}

module.exports = { registerCasesIpc };
