import { describe, expect, it, beforeEach, vi } from 'vitest';

const { handlers, mockIpcMain } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  mockIpcMain: {
    handle: (name: string, fn: (...args: any[]) => any) => { handlers.set(name, fn); },
  },
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, setLoginItemSettings() {} },
  clipboard: { clear() {}, writeText() {} },
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => { handlers.set(name, fn); } },
}));

// ipc-entries.js 是 CJS 且在模块作用域 require('electron')，vi.mock 拦不住这条路径；
// 与 profileClearScope.test.ts 同一做法：替换 require.cache 里的 electron 导出。
const electronPath = require.resolve('electron');
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: {
    app: { isPackaged: false, setLoginItemSettings() {} },
    clipboard: { clear() {}, writeText() {} },
    ipcMain: mockIpcMain,
  },
} as any;

const schema = require('../settings-schema');
const { registerEntriesIpc } = require('../ipc-entries');

function makeEntriesSettings(initial: Record<string, any> = {}) {
  let settings: Record<string, any> = { ...initial };
  registerEntriesIpc({
    ipcMain: mockIpcMain,
    getPassword: () => null, setPassword() {}, bumpEpoch() {}, setUnlocked() {}, touchActivity() {},
    loadVault: () => ({}), saveVault() {}, loadTrash: () => ({}), saveTrash() {},
    clearCaches() {}, hideSearchWindow() {}, ztRestartNotify() {}, ztLoadSeen() {}, ztPushUnread() {},
    backupVaultOncePerDay() {},
    loadSettings: () => settings,
    saveSettings: (s: any) => { settings = s; },
    getWindowPrefs: () => ({}), createTray() {}, destroyTray() {}, restartAutoUpdateCheck() {},
    getMainWindow: () => null, sortByDateDesc: (x: any) => x, retentionMs: 0,
    defaultSettings: schema.createDefaultSettings(),
    rememberClipboard() {}, clearClipboardAfter() {}, clearClipHistory() {}, wipeClipHistory() {},
    loadClipHistory: () => [], getClipHistory: () => [], getClipboardTimers: () => ({}),
    resetClipboardTimers() {}, closePinWindows() {}, setAutoUnlockSuppressed() {},
  });
  return {
    get: () => settings,
    setRaw: (s: Record<string, any>) => { settings = s; },
    ipcGet: () => handlers.get('settings:get')!(),
    ipcSave: (prefs: any) => handlers.get('settings:save')!(null, prefs),
  };
}

beforeEach(() => { handlers.clear(); });

describe('E3 · settings-schema 单一事实源', () => {
  it('DEFAULT_SETTINGS 旧形状不变：legacy 29 个键、嵌套对象深拷贝互不影响', () => {
    const d = schema.DEFAULTS;
    expect(Object.keys(d).sort()).toEqual([
      'accent', 'attachDir', 'autoLockDelay', 'autoLockEnabled', 'backupKeep', 'browserPaths',
      'clipboardClearDelay', 'closeToTray', 'contentProtection', 'defaultEnvFilter', 'defaultViewMode',
      'density', 'envProbeInterval', 'envProbeNotifyOnFlip', 'envProbeTimeoutMs', 'keybindings',
      'lastPage', 'launchAtLogin', 'minimizeToTray', 'notesDir', 'passwordAutoHideDelay', 'theme',
      'updateCheckIntervalHours', 'updateMirrorUrl', 'weeklyDir', 'zentaoNotify', 'zentaoNotifyInterval',
      'zentaoStaleDays', 'zentaoStaleOn',
    ].sort());
    expect(Object.keys(d).length).toBe(29);
    expect(d.clipboardClearDelay).toBe(30);
    expect(d.autoLockEnabled).toBe(true);
    expect(d.autoLockDelay).toBe(5);
    expect(d.backupKeep).toBe(7);
    expect(d.envProbeTimeoutMs).toBe(8000);
    expect(d.lastPage).toBe('passwordManager');
    expect(d.browserPaths).toEqual({ chrome: '', msedge: '', firefox: '', brave: '', opera: '', vivaldi: '', '360': '', qq: '', quark: '' });
    expect(d.keybindings).toEqual({
      newEntry: 'Ctrl+N', search: 'Ctrl+F', settings: 'Ctrl+,', lock: 'Ctrl+Shift+L',
      trash: 'Ctrl+Shift+T', import: 'Ctrl+Shift+I', export: 'Ctrl+Shift+E',
    });
    // 深拷贝：改一次返回值不会污染下一次
    const a = schema.createDefaultSettings();
    a.browserPaths.chrome = 'X';
    a.keybindings.search = 'Y';
    expect(schema.createDefaultSettings().browserPaths.chrome).toBe('');
    expect(schema.createDefaultSettings().keybindings.search).toBe('Ctrl+F');
  });

  it('schema 里每个默认键都能被 settings:get 返回，且全部可被 settings:save 接受', () => {
    const h = makeEntriesSettings();
    const got = h.ipcGet();
    for (const key of Object.keys(schema.DEFAULTS)) {
      expect(got, `settings:get 缺默认键 ${key}`).toHaveProperty(key);
      expect(got[key], `settings:get 的 ${key} 应等于默认值`).toEqual(schema.DEFAULTS[key]);
      expect(schema.isWritableKey(key), `${key} 应可写`).toBe(true);
    }
    // 每个 public 且 writable 的键都能通过 settings:save 接受并落盘
    // （派生键如 aiApiKeySet 只下发不写库，不在此列）
    for (const key of schema.PUBLIC_KEYS) {
      if (!schema.isWritableKey(key)) continue;
      const value = got[key];
      const r = h.ipcSave({ [key]: value });
      expect(r.success, `settings:save 拒绝 ${key}: ${JSON.stringify(r)}`).toBe(true);
      expect(h.get()[key], `${key} 未落盘`).toEqual(value);
    }
  });

  it('settings:get 返回全部 public 键（含 1.25.0 注释里「写了但不返回」的那些），顺序与 schema 一致', () => {
    const h = makeEntriesSettings();
    const got = h.ipcGet();
    expect(Object.keys(got)).toEqual(schema.PUBLIC_KEYS);
    for (const k of [
      'envProbeInterval', 'envProbeNotifyOnFlip', 'envProbeTimeoutMs', 'hotkeyQuickNote',
      'backupMirrorDir', 'updateCheckOnStart', 'clipboardHistory', 'jmeterPath', 'jmeterOutDir',
      'jmeterLastJmx', 'backgroundImage', 'backgroundOpacity', 'backgroundBlur', 'backgroundDim',
      'backgroundAccent', 'backgroundAutoAccent', 'zentaoActiveId', 'updateMirrorUrl',
      'updateCheckIntervalHours', 'updateNotifiedVersion',
    ]) {
      if (k === 'updateNotifiedVersion') {
        expect(got).not.toHaveProperty(k); // 可写但不下发
        expect(schema.isWritableKey(k)).toBe(true);
      } else {
        expect(got).toHaveProperty(k);
      }
    }
    // 存储里有未知键也不下发
    h.setRaw({ mysteryKey: 1, theme: 'dark' });
    expect(h.ipcGet()).not.toHaveProperty('mysteryKey');
  });

  it('quickGenAliases：可保存读回；非法键名 / 重复 / 超长项被清洗，缺省回落 {}', () => {
    const h = makeEntriesSettings();
    const r = h.ipcSave({ quickGenAliases: {
      name: ['emp', ' EMP ', 123, 'x'.repeat(41)],
      phone: 'sjh, sj',
      __proto__: ['x'],
      bad_key: ['y'],
    } as any });
    expect(r.success).toBe(true);
    expect(h.ipcGet().quickGenAliases).toEqual({ name: ['emp'], phone: ['sjh', 'sj'] });
    h.setRaw({ quickGenAliases: 'bad' });
    expect(h.ipcGet().quickGenAliases).toEqual({});
  });

  it('旧白名单 + 随机缩写：全部可写；认证字段 / 未知键仍被拒', () => {
    const h = makeEntriesSettings();
    const oldWritable = [
      'clipboardClearDelay', 'passwordAutoHideDelay', 'autoLockEnabled', 'autoLockDelay',
      'defaultViewMode', 'defaultEnvFilter', 'theme', 'accent', 'density',
      'minimizeToTray', 'closeToTray', 'contentProtection', 'launchAtLogin',
      'lastPage', 'updateCheckOnStart', 'updateNotifiedVersion',
      'zentaoNotify', 'zentaoNotifyInterval', 'zentaoStaleOn', 'zentaoStaleDays', 'zentaoActiveId',
      'envProbeInterval', 'envProbeNotifyOnFlip', 'envProbeTimeoutMs',
      'backupKeep', 'backupMirrorDir', 'attachDir', 'notesDir', 'weeklyDir',
      'updateMirrorUrl', 'updateCheckIntervalHours', 'hotkeySearch', 'hotkeyToggle', 'hotkeyQuickNote',
      'jmeterPath', 'jmeterOutDir', 'jmeterLastJmx', 'clipboardHistory', 'browserPaths', 'keybindings',
      'backgroundImage', 'backgroundOpacity', 'backgroundBlur', 'backgroundDim',
      'backgroundAccent', 'backgroundAutoAccent',
      // F1：AI 接入的 5 个写键（密钥可写但 read-only 布尔 aiApiKeySet 不在白名单）
      'aiEnabled', 'aiProtocol', 'aiBaseUrl', 'aiModel', 'aiApiKey',
      'quickGenAliases',
    ];
    expect(oldWritable.sort()).toEqual([...schema.WRITABLE_KEYS].sort());
    expect(oldWritable.length).toBe(52);

    const r = h.ipcSave({
      masterPasswordHash: 'evil', salt: 'evil', securityWordHash: 'evil', recoveryData: 'evil',
      dataKeyEncrypted: 'evil', pin: '1234', __proto__: { polluted: true }, unknownKey: 'x',
    });
    expect(r.success).toBe(true);
    const saved = h.get();
    expect(saved).not.toHaveProperty('masterPasswordHash');
    expect(saved).not.toHaveProperty('salt');
    expect(saved).not.toHaveProperty('securityWordHash');
    expect(saved).not.toHaveProperty('recoveryData');
    expect(saved).not.toHaveProperty('dataKeyEncrypted');
    expect(saved).not.toHaveProperty('pin');
    expect(saved).not.toHaveProperty('unknownKey');
    expect(({} as any).polluted).toBeUndefined();
    expect(schema.isWritableKey('pin')).toBe(false);
    expect(schema.isWritableKey('masterPasswordHash')).toBe(false);
  });
});

describe('E3 · settings:get 归一化边界（与搬迁前逐字等价）', () => {
  it('autoLockDelay：1..60 整数，0/越界/非整数回落 5；autoLockEnabled 仅显式 false 为 false', () => {
    const h = makeEntriesSettings();
    const d = (v: any) => { h.setRaw({ autoLockDelay: v }); return h.ipcGet().autoLockDelay; };
    expect(d(1)).toBe(1);
    expect(d(60)).toBe(60);
    expect(d(30)).toBe(30);
    expect(d('12')).toBe(12);
    expect(d(0)).toBe(5);
    expect(d(61)).toBe(5);
    expect(d(-3)).toBe(5);
    expect(d(1.5)).toBe(5);
    expect(d('abc')).toBe(5);
    expect(d(undefined)).toBe(5);
    h.setRaw({});
    expect(h.ipcGet().autoLockEnabled).toBe(true);
    h.setRaw({ autoLockEnabled: 0 });
    expect(h.ipcGet().autoLockEnabled).toBe(true); // 老写法 !== false
    h.setRaw({ autoLockEnabled: false });
    expect(h.ipcGet().autoLockEnabled).toBe(false);
  });

  it('backupKeep：1..60，0/脏值回落 7，61 夹到 60', () => {
    const h = makeEntriesSettings();
    const d = (v: any) => { h.setRaw({ backupKeep: v }); return h.ipcGet().backupKeep; };
    expect(d(1)).toBe(1);
    expect(d(60)).toBe(60);
    expect(d(61)).toBe(60);
    expect(d(0)).toBe(7);
    expect(d(-5)).toBe(1); // 老实现 Math.max(1, …) 把负数夹到 1
    expect(d('abc')).toBe(7);
    expect(d(15)).toBe(15);
  });

  it('envProbeInterval 0..720 / envProbeTimeoutMs 1000..60000 / zentaoStaleDays 1..60 / updateCheckIntervalHours 0..168', () => {
    const h = makeEntriesSettings();
    const probe = (v: any) => { h.setRaw({ envProbeInterval: v }); return h.ipcGet().envProbeInterval; };
    expect(probe(0)).toBe(0);
    expect(probe(-1)).toBe(0);
    expect(probe(721)).toBe(720);
    expect(probe(300)).toBe(300);
    expect(probe('abc')).toBe(0);

    const timeout = (v: any) => { h.setRaw({ envProbeTimeoutMs: v }); return h.ipcGet().envProbeTimeoutMs; };
    expect(timeout(1)).toBe(1000);
    expect(timeout(999999)).toBe(60000);
    expect(timeout(5000)).toBe(5000);
    expect(timeout('abc')).toBe(8000);

    const stale = (v: any) => { h.setRaw({ zentaoStaleDays: v }); return h.ipcGet().zentaoStaleDays; };
    expect(stale(0)).toBe(3);
    expect(stale(1)).toBe(1);
    expect(stale(61)).toBe(60);
    expect(stale(2)).toBe(2);

    const upd = (v: any) => { h.setRaw({ updateCheckIntervalHours: v }); return h.ipcGet().updateCheckIntervalHours; };
    expect(upd(999)).toBe(168);
    expect(upd(-2)).toBe(0);
    expect(upd(12)).toBe(12);
  });

  it('布尔 / 字符串 / 背景参数归一', () => {
    const h = makeEntriesSettings();
    h.setRaw({
      minimizeToTray: 1, closeToTray: '', zentaoNotify: 'yes', envProbeNotifyOnFlip: false,
      backgroundAutoAccent: false, updateCheckOnStart: false,
      theme: '', accent: undefined, hotkeySearch: 123, updateMirrorUrl: null,
      backgroundOpacity: 'abc', backgroundBlur: '', backgroundDim: '0.5',
      zentaoNotifyInterval: 15, zentaoActiveId: '',
    });
    const g = h.ipcGet();
    expect(g.minimizeToTray).toBe(true);
    expect(g.closeToTray).toBe(false);
    expect(g.zentaoNotify).toBe(true);
    expect(g.envProbeNotifyOnFlip).toBe(false);
    expect(g.backgroundAutoAccent).toBe(false);
    expect(g.updateCheckOnStart).toBe(false);
    expect(g.theme).toBe('dark');
    expect(g.accent).toBe('teal');
    expect(g.hotkeySearch).toBe('123');
    expect(g.updateMirrorUrl).toBe('');
    expect(g.backgroundOpacity).toBe(0.32);
    expect(g.backgroundBlur).toBe(0); // Number('') === 0 是有限数（老实现如此）
    expect(g.backgroundDim).toBe(0.5);
    expect(g.zentaoNotifyInterval).toBe(15);
    expect(g.zentaoActiveId).toBe('zentao');
  });

  it('对象深合并：browserPaths / keybindings 缺子键补默认、已有值保留、不污染默认对象', () => {
    const h = makeEntriesSettings();
    h.setRaw({ browserPaths: { chrome: 'C:/chrome.exe' }, keybindings: { search: 'Alt+F' } });
    const g = h.ipcGet();
    expect(g.browserPaths.chrome).toBe('C:/chrome.exe');
    expect(g.browserPaths.msedge).toBe('');
    expect(g.browserPaths.quark).toBe('');
    expect(g.keybindings.search).toBe('Alt+F');
    expect(g.keybindings.lock).toBe('Ctrl+Shift+L');
    expect(schema.DEFAULT_BROWSER_PATHS.chrome).toBe('');
    g.browserPaths.chrome = 'mutated';
    expect(h.ipcGet().browserPaths.chrome).toBe('C:/chrome.exe');
    // 脏类型回落默认对象
    h.setRaw({ browserPaths: 'oops', keybindings: 42 });
    expect(h.ipcGet().browserPaths).toEqual(schema.DEFAULT_BROWSER_PATHS);
    expect(h.ipcGet().keybindings).toEqual(schema.DEFAULT_KEYBINDINGS);
  });

  it('autoLockEnabled / autoLockDelay 写前校验（错误文案与整单拒绝语义不变）', () => {
    const h = makeEntriesSettings({ autoLockDelay: 12 });
    const r1 = h.ipcSave({ autoLockEnabled: 'yes', theme: 'light' });
    expect(r1).toEqual({ success: false, error: '自动锁定开关必须是布尔值，已保留原设置' });
    expect(h.get()).toEqual({ autoLockDelay: 12 });

    const r2 = h.ipcSave({ autoLockDelay: 61, theme: 'light' });
    expect(r2).toEqual({ success: false, error: '自动锁定延时必须是 1～60 的整数分钟，已保留原设置' });
    expect(h.get()).toEqual({ autoLockDelay: 12 });

    const r3 = h.ipcSave({ autoLockDelay: 1.5 });
    expect(r3.success).toBe(false);

    const r4 = h.ipcSave({ autoLockDelay: 0, theme: 'light' });
    expect(r4.success).toBe(true);
    expect(h.get().autoLockEnabled).toBe(false);
    expect(h.get().autoLockDelay).toBe(12); // 0 不落盘，保留旧延时
    expect(h.get().theme).toBe('light');

    const r5 = h.ipcSave({ autoLockDelay: '30', autoLockEnabled: true });
    expect(r5.success).toBe(true);
    expect(h.get().autoLockDelay).toBe(30);
    expect(h.get().autoLockEnabled).toBe(true);
  });

  it('settings:get 在 settings.json 为空 / null / 非对象时仍返回完整默认对象', () => {
    const h = makeEntriesSettings();
    h.setRaw(null as any);
    const g1 = h.ipcGet();
    expect(g1.clipboardClearDelay).toBe(30);
    expect(Object.keys(g1)).toEqual(schema.PUBLIC_KEYS);
    h.setRaw('broken' as any);
    expect(h.ipcGet().theme).toBe('dark');
  });
});

describe('F1 · AI 接入设置（默认关闭 / 密钥不下发）', () => {
  it('默认值：关、openai、空地址/空模型、密钥空 → 下发 aiApiKeySet=false', () => {
    const h = makeEntriesSettings();
    const g = h.ipcGet();
    expect(g.aiEnabled).toBe(false);
    expect(g.aiProtocol).toBe('openai');
    expect(g.aiBaseUrl).toBe('');
    expect(g.aiModel).toBe('');
    expect(g.aiApiKeySet).toBe(false);
    expect(g).not.toHaveProperty('aiApiKey'); // 明文绝不进下发对象
    expect(schema.isPublicKey('aiApiKey')).toBe(false);
    expect(schema.isWritableKey('aiApiKey')).toBe(true);
    expect(schema.isWritableKey('aiApiKeySet')).toBe(false); // 派生键不可写
  });

  it('归一：aiEnabled 仅显式 true 开；aiProtocol 只认 openai/ollama', () => {
    const h = makeEntriesSettings();
    h.setRaw({ aiEnabled: 1, aiProtocol: 'weird' });
    expect(h.ipcGet().aiEnabled).toBe(false);
    expect(h.ipcGet().aiProtocol).toBe('openai');
    h.setRaw({ aiEnabled: true, aiProtocol: 'ollama' });
    expect(h.ipcGet().aiEnabled).toBe(true);
    expect(h.ipcGet().aiProtocol).toBe('ollama');
  });

  it('aiApiKeySet 由 aiApiKey 是否配置派生；存储里的同名派生键不算数', () => {
    const h = makeEntriesSettings();
    h.setRaw({ aiApiKey: 'sk-this-is-a-fake-key-for-test', aiApiKeySet: false });
    const g = h.ipcGet();
    expect(g.aiApiKeySet).toBe(true);
    expect(g).not.toHaveProperty('aiApiKey');
    h.setRaw({ aiApiKey: '   ', aiApiKeySet: true });
    expect(h.ipcGet().aiApiKeySet).toBe(false);
  });

  it('settings:save 能写 aiApiKey 明文落 settings.json，但 settings:get 永不明文回', () => {
    const h = makeEntriesSettings();
    const r = h.ipcSave({ aiEnabled: true, aiProtocol: 'openai', aiBaseUrl: 'https://example.test/v1', aiModel: 'm', aiApiKey: 'sk-local-secret' });
    expect(r.success).toBe(true);
    expect(h.get().aiApiKey).toBe('sk-local-secret'); // 与本机设置同等级落盘
    const g = h.ipcGet();
    expect(g.aiApiKeySet).toBe(true);
    expect(JSON.stringify(g)).not.toContain('sk-local-secret');
    expect(g).not.toHaveProperty('aiApiKey');
  });
});
