'use strict';

/**
 * 浏览器检测/启动 IPC。
 *
 * 依赖 fs/path/spawn/shell 与「浏览器路径设置」，不碰密码库状态，
 * 因此从 setupIpcHandlers() 搬到独立模块；loadSettings 通过参数注入，避免反向依赖 main.js。
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { ipcMain, shell } = require('electron');
const { openHttpUrl } = require('./url-open');
const { focusBrowser } = require('./browser-focus');

const KNOWN_BROWSERS = [
  { id: 'chrome', name: 'Chrome', paths: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  ]},
  { id: 'msedge', name: 'Edge', paths: [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]},
  { id: 'firefox', name: 'Firefox', paths: [
    'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
    'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe',
  ]},
  { id: 'brave', name: 'Brave', paths: [
    path.join(process.env.LOCALAPPDATA || '', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
    'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  ]},
  { id: 'opera', name: 'Opera', paths: [
    path.join(process.env.LOCALAPPDATA || '', 'Programs\\Opera\\opera.exe'),
    'C:\\Program Files\\Opera\\opera.exe',
  ]},
  { id: 'vivaldi', name: 'Vivaldi', paths: [
    path.join(process.env.LOCALAPPDATA || '', 'Vivaldi\\Application\\vivaldi.exe'),
    'C:\\Program Files\\Vivaldi\\Application\\vivaldi.exe',
  ]},
  { id: '360', name: '360 浏览器', paths: [
    'C:\\Program Files\\360\\360Chrome\\Chrome\\Application\\360chrome.exe',
    'C:\\Program Files (x86)\\360\\360Chrome\\Chrome\\Application\\360chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', '360\\360Chrome\\Chrome\\Application\\360chrome.exe'),
  ]},
  { id: 'qq', name: 'QQ 浏览器', paths: [
    'C:\\Program Files (x86)\\Tencent\\QQBrowser\\QQBrowser.exe',
    'C:\\Program Files\\Tencent\\QQBrowser\\QQBrowser.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Tencent\\QQBrowser\\QQBrowser.exe'),
  ]},
  { id: 'quark', name: '夸克', paths: [
    path.join(process.env.LOCALAPPDATA || '', 'Quark\\Quark\\Application\\quark.exe'),
    'C:\\Program Files\\Quark\\Quark\\Application\\quark.exe',
    'C:\\Program Files (x86)\\Quark\\Quark\\Application\\quark.exe',
  ]},
];

/**
 * Windows 注册表 ProgID → 默认浏览器 exe（P2）。
 *
 * 只查 `HKCR\<ProgID>\shell\open\command` 的默认值，且**必须**解析出存在的 exe、
 * 文件名与该浏览器的已知 exe 名一致；不满足就当成没探测到，退回硬编码路径表。
 * 不执行注册表里的命令，只把路径交给后续 spawn。
 */
const PROG_IDS = {
  chrome: ['ChromeHTML'],
  msedge: ['MSEdgeHTM', 'MSEdgeHTML'],
  firefox: ['FirefoxHTML'],
  brave: ['BraveHTML'],
  opera: ['OperaHTML', 'opera.Http'],
  vivaldi: ['VivaldiHTML'],
  '360': ['360ChromeHTML'],
  qq: ['QQBrowserHTML', 'QQBrowser.Http'],
  quark: ['QuarkHTML'],
};

const progIdCache = new Map();

/** 从 `reg query` 的输出里取 exe；引号 / 未引号都要认，非 exe 行一律忽略 */
function parseProgIdCommand(stdout) {
  const text = String(stdout || '');
  const quoted = text.match(/"([^"]+\.exe)"/i);
  if (quoted) return quoted[1];
  const plain = text.match(/\b([a-zA-Z]:\\[^\r\n"']+?\.exe)\b/i);
  return plain ? plain[1] : '';
}

function browserFromProgId(id) {
  if (process.platform !== 'win32') return '';
  if (progIdCache.has(id)) return progIdCache.get(id) || '';
  const info = KNOWN_BROWSERS.find((b) => b.id === id);
  if (!info) return '';
  const expected = new Set(info.paths.map((p) => path.basename(p).toLowerCase()));
  for (const progId of (PROG_IDS[id] || [])) {
    let out = null;
    try {
      out = spawnSync('reg', ['query', `HKCR\\${progId}\\shell\\open\\command`, '/ve'], {
        encoding: 'utf8', timeout: 1500, windowsHide: true,
      });
    } catch {
      break; // 没有 reg / 权限不足 → 直接退硬编码表
    }
    const exe = parseProgIdCommand(out && out.stdout);
    if (exe && expected.has(path.basename(exe).toLowerCase()) && fs.existsSync(exe)) {
      progIdCache.set(id, exe);
      return exe;
    }
  }
  progIdCache.set(id, ''); // 没找到也短期缓存，避免每次点灯都起一次 reg
  return '';
}

function findBrowser(id, configuredPath) {
  if (configuredPath && fs.existsSync(configuredPath)) return configuredPath;
  const info = KNOWN_BROWSERS.find(b => b.id === id);
  if (!info) return null;
  const fromRegistry = browserFromProgId(id);
  if (fromRegistry) return fromRegistry;
  for (const p of info.paths) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function registerBrowserIpc({ loadSettings }) {
    // 启动时留一行「哪版打开链在跑」——排查「到底点了哪个 exe」时这行最有用
    console.log('[open] 打开链 v3：rundll32 → 浏览器 exe → openExternal → explorer');
    ipcMain.handle('browser:detect', async () => {
      const settings = loadSettings();
      const paths = (settings && settings.browserPaths) || {};
      const browsers = [{ id: 'default', name: '默认浏览器' }];
      for (const b of KNOWN_BROWSERS) {
        if (findBrowser(b.id, paths[b.id])) browsers.push({ id: b.id, name: b.name });
      }
      return browsers;
    });

    ipcMain.handle('browser:get-known', async () => {
      return KNOWN_BROWSERS.map(b => ({ id: b.id, name: b.name }));
    });

    ipcMain.handle('browser:open', async (_event, { browser, url }) => {
      try {
        if (!url || !url.trim()) return { success: false, error: 'URL 为空' };
        let trimmedUrl = url.trim();
        // Auto-prepend https:// if no protocol specified
        if (!/^[a-zA-Z][a-zA-Z0-9+\-.]*:\/\//.test(trimmedUrl)) {
          trimmedUrl = 'https://' + trimmedUrl;
        }

        // 空串 / 'default' 都按系统默认浏览器处理（以前空串会掉进「找具体浏览器」分支）
        if (!browser || browser === 'default') {
          console.log(`[open] browser:open -> 默认浏览器链`);
          const r = await openHttpUrl(trimmedUrl, { shell, spawn });
          if (r && r.success) {
            console.log('[open] 打开成功 via=' + r.via + '，尝试把浏览器叫到前台');
            focusBrowser();
          }
          return r;
        } else {
          const settings = loadSettings();
          const paths = (settings && settings.browserPaths) || {};
          const configuredPath = paths[browser] || '';
          const exePath = findBrowser(browser, configuredPath);
          if (exePath) {
            await new Promise((resolve, reject) => {
              const child = spawn(exePath, [trimmedUrl], { shell: false, detached: true, stdio: 'ignore' });
              child.on('error', () => {
                // If spawn fails (e.g. exe not found), fall back to default browser
                Promise.resolve(openHttpUrl(trimmedUrl, { shell, spawn })).then(resolve).catch(reject);
              });
              child.on('close', (code) => {
                if (code === 0) resolve();
                else resolve(); // Browser may exit with non-zero even on success, still consider it ok
              });
              child.unref();
            });
            focusBrowser();
          } else {
            const r = await openHttpUrl(trimmedUrl, { shell, spawn });
            if (r && r.success) focusBrowser();
            return r;
          }
        }
        return { success: true };
      } catch (e) {
        return { success: false, error: e.message };
      }
    });
}

module.exports = { registerBrowserIpc, findBrowser, KNOWN_BROWSERS, PROG_IDS, parseProgIdCommand };


