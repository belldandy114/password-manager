'use strict';

/**
 * 用例执行记录存储（纯函数，无 fs / Electron 依赖）。
 *
 * 磁盘形状（<DATA_DIR>/cases-exec.json）：
 *   {
 *     "version": 1,
 *     "files": {
 *       "系统/模块/用例.md": {
 *         "md-1a2b3c4d-1": { "status": "passed", "at": "2026-12-27T16:00:00.000Z" }
 *       }
 *     }
 *   }
 *
 * 约定：
 *   - 只存已执行状态 passed / failed / blocked；未执行 = 没有记录；
 *   - 键控 rel（相对用例库根的 POSIX 路径）与解析出的稳定 caseId；
 *   - 所有函数返回新对象、不修改入参；坏数据静默清理成合法结构。
 */

const DONE_STATUSES = ['passed', 'failed', 'blocked'];
const ALL_STATUSES = ['passed', 'failed', 'blocked', 'untested'];

function emptyExecStore() {
  return { version: 1, files: {} };
}

function cloneStore(store) {
  const src = store && typeof store === 'object' && store.files && typeof store.files === 'object' ? store.files : {};
  const files = {};
  for (const rel of Object.keys(src)) {
    const recs = src[rel];
    if (!recs || typeof recs !== 'object' || Array.isArray(recs)) continue;
    const copy = {};
    for (const id of Object.keys(recs)) {
      const rec = recs[id];
      if (rec && typeof rec === 'object') copy[id] = { status: rec.status, at: rec.at };
    }
    files[rel] = copy;
  }
  return { version: 1, files };
}

/** 容错清理：非法状态、非对象、空文件桶一律丢弃 */
function sanitizeExecStore(raw) {
  const out = emptyExecStore();
  if (!raw || typeof raw !== 'object') return out;
  const files = raw.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return out;
  for (const rel of Object.keys(files)) {
    if (!rel) continue;
    const recs = files[rel];
    if (!recs || typeof recs !== 'object' || Array.isArray(recs)) continue;
    const clean = {};
    for (const id of Object.keys(recs)) {
      if (!id) continue;
      const rec = recs[id];
      if (!rec || typeof rec !== 'object') continue;
      if (!DONE_STATUSES.includes(rec.status)) continue;
      clean[id] = { status: rec.status, at: typeof rec.at === 'string' ? rec.at : '' };
    }
    if (Object.keys(clean).length) out.files[rel] = clean;
  }
  return out;
}

/**
 * 设置某条用例状态；status === 'untested' 或非法值都按「清除记录」处理。
 * 空文件桶顺手删除，保持存储紧凑。
 */
function setCaseStatus(store, rel, caseId, status, nowIso) {
  const next = cloneStore(store);
  if (!rel || !caseId) return next;
  if (!next.files[rel]) next.files[rel] = {};
  if (DONE_STATUSES.includes(status)) {
    next.files[rel][caseId] = { status, at: String(nowIso || '') };
  } else {
    delete next.files[rel][caseId];
  }
  if (!Object.keys(next.files[rel]).length) delete next.files[rel];
  return next;
}

/** 清空一个文件的全部执行记录 */
function resetFile(store, rel) {
  const next = cloneStore(store);
  if (rel) delete next.files[rel];
  return next;
}

/** 文件/目录改名或移动：精确匹配与目录前缀一起迁移 */
function remapExecPath(store, oldRel, newRel) {
  const next = emptyExecStore();
  if (!oldRel || !newRel) return cloneStore(store);
  const prefix = oldRel + '/';
  const src = store && typeof store === 'object' && store.files ? store.files : {};
  for (const rel of Object.keys(src)) {
    let target = rel;
    if (rel === oldRel) target = newRel;
    else if (rel.startsWith(prefix)) target = newRel + rel.slice(oldRel.length);
    if (!src[rel]) continue;
    if (!next.files[target]) next.files[target] = {};
    for (const id of Object.keys(src[rel])) {
      const rec = src[rel][id];
      if (rec && typeof rec === 'object') next.files[target][id] = { status: rec.status, at: rec.at };
    }
  }
  return next;
}

/** 删除文件/目录：清掉精确项与目录前缀项 */
function removeExecPath(store, rel) {
  const next = cloneStore(store);
  if (!rel) return next;
  const prefix = rel + '/';
  for (const key of Object.keys(next.files)) {
    if (key === rel || key.startsWith(prefix)) delete next.files[key];
  }
  return next;
}

/** 是否存有某路径（文件或其目录下）的记录：改名/移动时据此决定是否落盘 */
function hasExecPath(store, rel) {
  if (!store || !store.files || !rel) return false;
  const prefix = rel + '/';
  return Object.keys(store.files).some(key => key === rel || key.startsWith(prefix));
}

/**
 * 统计进度：只认当前解析出的用例 id，孤儿记录不计入。
 * untested 由总数减去已执行数推算。
 */
function progressOf(cases, fileRecords) {
  const list = Array.isArray(cases) ? cases : [];
  const recs = fileRecords && typeof fileRecords === 'object' ? fileRecords : {};
  let passed = 0;
  let failed = 0;
  let blocked = 0;
  for (const c of list) {
    const rec = c && recs[c.id];
    const s = rec && rec.status;
    if (s === 'passed') passed += 1;
    else if (s === 'failed') failed += 1;
    else if (s === 'blocked') blocked += 1;
  }
  const total = list.length;
  return { total, passed, failed, blocked, untested: Math.max(0, total - passed - failed - blocked) };
}

module.exports = {
  DONE_STATUSES,
  ALL_STATUSES,
  emptyExecStore,
  sanitizeExecStore,
  setCaseStatus,
  resetFile,
  remapExecPath,
  removeExecPath,
  hasExecPath,
  progressOf,
};
