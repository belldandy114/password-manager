/**
 * S2.4 回归：el:profile-clear 的 scope:'all' 必须同时清两套 profile。
 * 只测 IPC 行为与磁盘结果，不改生产代码；electron 用 vi.mock 隔离。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { handlers, mockIpcMain } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  mockIpcMain: { handle: (name: string, fn: (...args: any[]) => any) => { handlers.set(name, fn); } },
}));

// ipc-element.js 是 CJS 且从模块作用域 require('electron')，vi.mock 对这条路径不生效；
// 直接替换 require.cache 里的 electron 导出，拿到可控的 ipcMain。
const electronPath = require.resolve('electron');
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: {
    app: { isPackaged: false },
    clipboard: { clear() {} },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    ipcMain: mockIpcMain,
  },
} as any;

const store = require('../el-profile-store.js');
const { registerElementIpc } = require('../ipc-element.js');

let workDir = '';
let dataDir = '';
let hitDir = '';

function seed() {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-clear-scope-'));
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-clear-data-'));
  hitDir = path.join(dataDir, 'el-hit-profile');
  fs.mkdirSync(hitDir, { recursive: true });
  fs.writeFileSync(path.join(hitDir, 'DevToolsActivePort'), '9222\n', 'utf8');

  const hash = store.bucketHashOf('https://a.example.com', '');
  const ensured = store.profileStore.ensureBucket({ workDir, origin: 'https://a.example.com', accountAlias: '', hash });
  expect(ensured.ok).toBe(true);
  const bucketDir = store.bucketDirOf(workDir, hash);
  fs.writeFileSync(path.join(bucketDir, '.pm-state.json'), '{"cookies":[],"origins":[]}', 'utf8');
  return { hash, bucketDir };
}

function cleanup() {
  for (const dir of [workDir, dataDir]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响断言 */ }
  }
}

beforeEach(() => {
  handlers.clear();
  registerElementIpc({ getMainWindow: () => null, isUnlocked: () => true, dataDir });
});

describe('S2.4 · el:profile-clear scope:all 覆盖两套 profile', () => {
  it('scope:"all"：PM 工作目录桶与 hit profile 同时被清，回执 scope=all / hitRemoved=true', async () => {
    const { bucketDir } = seed();
    // seed() 之后才注册，保证 handler 拿到刚建好的 dataDir
    handlers.clear();
    registerElementIpc({ getMainWindow: () => null, isUnlocked: () => true, dataDir });
    try {
      const r = await handlers.get('el:profile-clear')!({}, { dir: workDir, scope: 'all' });
      expect(r.success, JSON.stringify(r)).toBe(true);
      expect(r.data.scope).toBe('all');
      expect(r.data.hitRemoved).toBe(true);
      expect(r.data.removedBuckets).toBeGreaterThanOrEqual(1);
      expect(fs.existsSync(bucketDir), 'PM 桶应被删除').toBe(false);
      expect(fs.existsSync(hitDir), 'hit profile 应被删除').toBe(false);
    } finally {
      cleanup();
    }
  });

  it('缺省 scope 只清 PM：hit profile 必须保留（老行为不回归）', async () => {
    const { bucketDir } = seed();
    handlers.clear();
    registerElementIpc({ getMainWindow: () => null, isUnlocked: () => true, dataDir });
    try {
      const r = await handlers.get('el:profile-clear')!({}, { dir: workDir });
      expect(r.success, JSON.stringify(r)).toBe(true);
      expect(r.data.scope).toBe('all'); // store 层口径：整根 .pm-profile = all
      expect(r.data.hitRemoved).toBeUndefined(); // 但没走 hit 清理分支
      expect(fs.existsSync(bucketDir)).toBe(false);
      expect(fs.existsSync(hitDir), '缺省只清 pm，hit 不应被动').toBe(true);
    } finally {
      cleanup();
    }
  });
});
