import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi, beforeEach } from 'vitest';

const { handlers, mockIpcMain } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  mockIpcMain: { handle: (name: string, fn: (...args: any[]) => any) => { handlers.set(name, fn); } },
}));

vi.mock('electron', () => ({
  app: { isPackaged: false },
  clipboard: { clear() {} },
  ipcMain: {
    handle: (name: string, fn: (...args: any[]) => any) => { handlers.set(name, fn); },
  },
}));

const hitSession = require('../hit-session');
const owner = require('../browser-session-owner');
const { toCdpCookie, registerBrowserSessionIpc } = require('../ipc-browser-session');
const { registerEntriesIpc } = require('../ipc-entries');

describe('S2.1 · 统一 browser-session owner', () => {
  beforeEach(() => { owner.clear(); });

  it('status 只读且幂等：空表 hasResidual=false；登记的四来源字段齐全', () => {
    expect(owner.status()).toEqual({ sessions: [], hasResidual: false });
    owner.start('trial', { child: { pid: 4242, exitCode: null }, port: 0 });
    const s = owner.status();
    expect(s.hasResidual).toBe(true);
    expect(s.sessions[0]).toEqual({ source: 'trial', open: true, pids: [4242], port: 0 });
    expect(() => owner.start('unknown', {})).toThrow();
  });

  it('stop 幂等：同来源只调用一次来源自己的 stop，第二次回 already-stopped', async () => {
    let calls = 0;
    owner.start('auth', {
      open: () => true,
      stop: async () => { calls += 1; return { success: true, data: { stopped: true, killed: false } }; },
    });
    const first = await owner.stop('auth', 'lock');
    const second = await owner.stop('auth', 'lock');
    expect(calls).toBe(1);
    expect(first.data.stopped).toBe(true);
    expect(second.data.alreadyStopped).toBe(true);
    expect(owner.status().sessions).toHaveLength(0);
  });

  it('stop 聚合多来源结果：一个失败时 success=false，原因不带路径/cookie', async () => {
    owner.start('hit', { open: () => true, stop: async () => ({ success: true, data: { stopped: true, reason: 'L2：校验不通过' } }) });
    owner.start('codegen', { open: () => true, stop: async () => ({ success: false, reason: 'stop-threw' }) });
    const r = await owner.stop('all', 'quit');
    expect(r.success).toBe(false);
    expect(r.data.results.map((x: any) => x.source).sort()).toEqual(['codegen', 'hit']);
    expect(r.data.reason).toContain('校验不通过');
  });
});

describe('S2.1 · 登录态导入的 cookie 白名单', () => {
  it('正常映射：会话 cookie 不写 expires，sameSite 首字母大写', () => {
    const r = toCdpCookie({ name: 'a', value: 'b', domain: '.example.com', sameSite: 'lax', expires: -1 }, 0);
    expect(r.skip).toBeUndefined();
    expect(r.cookie).toEqual({ name: 'a', value: 'b', domain: '.example.com', path: '/', sameSite: 'Lax' });
  });

  it('参数缺失 / 域缺失：记 skipped 原因但不带 name/value', () => {
    const noValue = toCdpCookie({ name: 'secret-name', value: '', domain: '.example.com' }, 2);
    const noDomain = toCdpCookie({ name: 'secret-name', value: 'secret-value' }, 3);
    expect(noValue.skip).toBe('第 3 条 cookie 缺少 name/value');
    expect(noDomain.skip).toBe('第 4 条 cookie 缺少 domain');
    expect(JSON.stringify(noValue)).not.toContain('secret-name');
    expect(JSON.stringify(noDomain)).not.toContain('secret-value');
  });
});

describe('S2.1 · 新 IPC 的锁门与回执形状', () => {
  const fakeOwner = {
    status: () => ({ sessions: [], hasResidual: false }),
    stop: async () => ({ success: true, data: { stopped: true, killed: false, alreadyStopped: true, reason: 'ok', session: { sessions: [], hasResidual: false } } }),
  };

  it('锁定态两条新通道都回 {success:false,error:"locked",code:"locked"}', async () => {
    registerBrowserSessionIpc({ ipcMain: mockIpcMain, isUnlocked: () => false, owner: fakeOwner, getClient: () => null });
    expect(await handlers.get('el:browser-session')!({}, { op: 'status' })).toEqual({ success: false, error: 'locked', code: 'locked' });
    expect(await handlers.get('el:session-import')!({}, { op: 'import' })).toEqual({ success: false, error: 'locked', code: 'locked' });
  });

  it('status / stop 的 data 字段齐全；import 参数缺失不读盘', async () => {
    registerBrowserSessionIpc({ ipcMain: mockIpcMain, isUnlocked: () => true, owner: fakeOwner, getClient: () => null });
    const st = await handlers.get('el:browser-session')!({}, { op: 'status' });
    expect(st).toEqual({ success: true, data: { sessions: [], hasResidual: false } });
    const sp = await handlers.get('el:browser-session')!({}, { op: 'stop', source: 'hit' });
    expect(sp.data).toEqual({ stopped: true, killed: false, alreadyStopped: true, reason: 'ok', session: { sessions: [], hasResidual: false } });
    const bad = await handlers.get('el:session-import')!({}, { op: 'import', source: { dir: '', hash: 'x' } });
    expect(bad.success).toBe(false);
    expect(bad.code).toBe('bad-args');
  });

  it('el:browser-session stop 幂等：第二次回 alreadyStopped=true 且来源只停一次', async () => {
    let calls = 0;
    let stopped = false;
    const idemOwner = {
      status: () => ({ sessions: [], hasResidual: false }),
      stop: async () => {
        if (stopped) return { success: true, data: { stopped: true, killed: false, alreadyStopped: true, reason: 'already-stopped' } };
        stopped = true;
        calls += 1;
        return { success: true, data: { stopped: true, killed: false } };
      },
    };
    registerBrowserSessionIpc({ ipcMain: mockIpcMain, isUnlocked: () => true, owner: idemOwner, getClient: () => null });
    const h = handlers.get('el:browser-session')!;
    const first = await h({}, { op: 'stop', source: 'hit' });
    const second = await h({}, { op: 'stop', source: 'hit' });
    expect(calls).toBe(1); // 来源自己的 stop 只执行一次，第二次由 owner 回 already-stopped
    expect(Object.keys(first.data).sort()).toEqual(['alreadyStopped', 'killed', 'reason', 'session', 'stopped']);
    expect(first.data.alreadyStopped).toBe(false);
    expect(second.data.alreadyStopped).toBe(true);
    expect(second.success).toBe(true);
  });

  it('el:session-import 锁定态：只回三键 locked 回执，cookies 名字/值一个都不外泄', async () => {
    registerBrowserSessionIpc({ ipcMain: mockIpcMain, isUnlocked: () => false, owner: fakeOwner, getClient: () => null });
    const r = await handlers.get('el:session-import')!({}, {
      op: 'import',
      target: 'hit',
      source: { dir: 'D:/work', hash: 'abc' },
      cookies: [{ name: 'SECRET_NAME', value: 'SECRET_VALUE', domain: '.example.com' }],
    });
    expect(r).toEqual({ success: false, error: 'locked', code: 'locked' });
    expect(Object.keys(r)).toEqual(['success', 'error', 'code']);
    expect(JSON.stringify(r)).not.toContain('SECRET_NAME');
    expect(JSON.stringify(r)).not.toContain('SECRET_VALUE');
  });
});

describe('S2.1 · 永不锁定设置（边界层校验）', () => {
  let settings: Record<string, any>;
  beforeEach(() => {
    settings = { autoLockDelay: 12 };
    registerEntriesIpc({
      ipcMain: mockIpcMain,
      getPassword: () => null, setPassword() {}, bumpEpoch() {}, setUnlocked() {}, touchActivity() {},
      loadVault: () => ({}), saveVault() {}, loadTrash: () => ({}), saveTrash() {},
      clearCaches() {}, hideSearchWindow() {}, ztRestartNotify() {}, ztLoadSeen() {}, ztPushUnread() {},
      backupVaultOncePerDay() {}, loadSettings: () => settings, saveSettings: (s: any) => { settings = s; },
      getWindowPrefs: () => ({}), createTray() {}, destroyTray() {}, restartAutoUpdateCheck() {},
      getMainWindow: () => null, sortByDateDesc: (x: any) => x, retentionMs: 0,
      defaultSettings: { clipboardClearDelay: 30, passwordAutoHideDelay: 10, autoLockEnabled: true, autoLockDelay: 5 },
    });
  });

  it('settings:get：缺省兼容 true；0 不当作有效延时；显式 false 保留', () => {
    expect(handlers.get('settings:get')!().autoLockEnabled).toBe(true);
    settings.autoLockDelay = 0;
    expect(handlers.get('settings:get')!().autoLockDelay).toBe(5);
    settings.autoLockEnabled = false;
    settings.autoLockDelay = 9;
    const got = handlers.get('settings:get')!();
    expect(got.autoLockEnabled).toBe(false);
    expect(got.autoLockDelay).toBe(9);
  });

  it('autoLockEnabled=false 时 settings:get 逐字回 false（0 是历史写法，不回成 true）', () => {
    settings.autoLockEnabled = false;
    settings.autoLockDelay = 0;
    const got = handlers.get('settings:get')!();
    expect(got.autoLockEnabled).toBe(false);
    expect(got.autoLockDelay).toBe(5); // 0 被归一成默认档，不再当有效延时
  });

  it('settings:save：非法值整单拒绝；0 归一化成 false 且保留旧 delay', () => {
    expect(handlers.get('settings:save')!(null, { autoLockEnabled: 'yes' }).success).toBe(false);
    expect(handlers.get('settings:save')!(null, { autoLockDelay: 61 }).success).toBe(false);
    expect(settings).toEqual({ autoLockDelay: 12 });
    const r = handlers.get('settings:save')!(null, { autoLockDelay: 0 });
    expect(r.success).toBe(true);
    expect(settings.autoLockEnabled).toBe(false);
    expect(settings.autoLockDelay).toBe(12);
  });
});

describe('S2.1 · 异步 stop 的 pids 账本（D1）', () => {
  const stalePid = 41001;
  const ledgerPid = 41002;

  it('s.pid 已失效、账本第二 pid 有效：异步 stop 仍成功，且只 taskkill 受信任的账本 pid', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-d1-'));
    const profileDir = path.join(dataDir, 'el-hit-profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const startedAt = new Date(Date.now() - 2000).toISOString();
    const cmd = `"C:\\chrome.exe" --user-data-dir="${profileDir}"`;
    fs.writeFileSync(
      path.join(profileDir, 'pm-hit.pid'),
      JSON.stringify({ pid: stalePid, pids: [stalePid, ledgerPid], sessionId: 's-d1', exe: 'C:\\chrome.exe', profileDir, startedAt }, null, 2),
      'utf8'
    );

    const alive = new Set<number>([ledgerPid]);
    const killedPids: number[] = [];
    const fakeSpawnSync = ((file: string, args: string[]) => {
      const joined = (args || []).join(' ');
      if (file === 'tasklist') {
        const m = /PID eq (\d+)/.exec(joined);
        const pid = Number(m ? m[1] : 0);
        return {
          stdout: alive.has(pid)
            ? '"chrome.exe"\r\n'
            : 'INFO: No tasks are running which match the specified criteria.\r\n',
          status: 0,
        };
      }
      if (file === 'taskkill') {
        const m = /\/PID (\d+)/.exec(joined);
        const pid = Number(m ? m[1] : 0);
        alive.delete(pid);
        killedPids.push(pid);
        return { stdout: '', status: 0 };
      }
      if (file === 'pwsh' || file === 'powershell.exe') {
        const m = /ProcessId=(\d+)/.exec(joined);
        const pid = Number(m ? m[1] : 0);
        return {
          stdout: JSON.stringify({ CommandLine: pid === ledgerPid ? cmd : '', CreationDate: startedAt }),
          status: 0,
        };
      }
      return { stdout: '', status: 0 };
    }) as any;

    hitSession.configure({
      dataDir,
      now: () => Date.now(),
      log: () => {},
      audit: () => {},
      which: () => 'pwsh',
      spawnSync: fakeSpawnSync,
    });
    hitSession._reset();
    // procShell 在 _reset 里清缓存；configure 要在 reset 之后保留依赖，故再调一次
    hitSession.configure({ dataDir, now: () => Date.now(), log: () => {}, audit: () => {}, which: () => 'pwsh', spawnSync: fakeSpawnSync });
    hitSession.__setSessionForTest({
      sessionId: 's-d1', browserId: 'chrome', pid: stalePid, profileDir, port: 0,
      browserWsPath: '', client: { closed: false, close() {} },
      url: 'https://example.com', startedAt, lastHitAtMs: Date.now(),
    });

    const r = await hitSession.stopSession('user');
    expect(r.success).toBe(true);
    expect(r.data.stopped).toBe(true);
    expect(r.data.killed).toBe(true);
    expect(killedPids).toEqual([ledgerPid]);
    expect(killedPids).not.toContain(stalePid);
    // 校验不过的 skipped.why 必须进 reason，便于 UI/日志解释
    expect(r.data.reason).toContain(`pid=${stalePid}`);
    expect(r.data.reason).toContain('不是 msedge/chrome/chromium 进程');

    hitSession._reset();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});
