import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';

import { registerCasesIpc } from '../ipc-cases';

type Handler = (event: unknown, payload?: any) => Promise<any>;
const handlers = new Map<string, (...args: any[]) => any>();

const XMIND_SHEET = [{
  rootTopic: {
    title: '登录模块',
    children: {
      attached: [{
        title: '[高风险] [功能] 有效手机号登录',
        children: {
          attached: [
            { title: '前置条件', children: { attached: [{ title: '1.已注册账号' }] } },
            { title: '操作步骤', children: { attached: [{ title: '1.输入手机号并提交' }] } },
            { title: '预期结果', children: { attached: [{ title: '1.进入首页' }] } },
          ],
        },
      }],
    },
  },
}];

async function makeXmindBuffer() {
  const zip = new JSZip();
  zip.file('content.json', JSON.stringify(XMIND_SHEET));
  zip.file('meta.json', '{}');
  return zip.generateAsync({ type: 'nodebuffer' });
}

function makeHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-cases-xmind-'));
  const dataDir = path.join(root, 'data');
  const casesRoot = path.join(root, 'cases');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(casesRoot, '系统', '模块'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'cases.json'), JSON.stringify({ root: casesRoot }), 'utf8');
  handlers.clear();
  registerCasesIpc({
    dataDir,
    getWindow: () => null,
    ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => { handlers.set(name, fn); }, on: () => {} },
    shell: { trashItem: async () => {}, openPath: async () => '', showItemInFolder: () => {} },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  });
  const call = async (name: string, payload?: unknown) => {
    const fn = handlers.get(name) as Handler | undefined;
    if (!fn) throw new Error(`没有注册通道：${name}`);
    return fn(null, payload);
  };
  return { root, casesRoot, dataDir, call, cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ } } };
}

beforeEach(() => { handlers.clear(); });

describe('用例库 IPC：XMind 应用内执行闭环', () => {
  it('exec-get 解析 XMind → exec-set 只写应用内记录不改 zip → reset 清空', async () => {
    const h = makeHarness();
    try {
      const rel = '系统/模块/登录.xmind';
      const full = path.join(h.casesRoot, ...rel.split('/'));
      const buf = await makeXmindBuffer();
      fs.writeFileSync(full, buf);

      const got = await h.call('cases:exec-get', { rel });
      expect(got.success).toBe(true);
      expect(got.data.rel).toBe(rel);
      expect(got.data.cases).toHaveLength(1);
      expect(got.data.cases[0]).toMatchObject({
        title: '有效手机号登录',
        tags: ['高风险', '功能'],
        precondition: ['已注册账号'],
        steps: ['输入手机号并提交'],
        expected: ['进入首页'],
      });
      expect(got.data.progress).toEqual({ total: 1, passed: 0, failed: 0, blocked: 0, untested: 1 });
      const caseId = got.data.cases[0].id;

      const set = await h.call('cases:exec-set', { rel, caseId, status: 'passed' });
      expect(set.success).toBe(true);
      expect(set.data.progress).toEqual({ total: 1, passed: 1, failed: 0, blocked: 0, untested: 0 });
      // 二进制 XMind 源文件一个字节都不动；状态写进 cases-exec.json
      expect(fs.readFileSync(full).equals(buf)).toBe(true);
      const store = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'cases-exec.json'), 'utf8'));
      expect(store.files[rel][caseId].status).toBe('passed');

      const prog = await h.call('cases:progress', { rels: [rel] });
      expect(prog.success).toBe(true);
      expect(prog.data.progress[rel]).toEqual({ total: 1, passed: 1, failed: 0, blocked: 0, untested: 0 });

      const reset = await h.call('cases:exec-reset', { rel });
      expect(reset.success).toBe(true);
      expect(reset.data.progress).toEqual({ total: 1, passed: 0, failed: 0, blocked: 0, untested: 1 });
      expect(fs.readFileSync(full).equals(buf)).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it('损坏的 XMind 不会让 exec-get 抛错，返回 0 条用例', async () => {
    const h = makeHarness();
    try {
      const rel = '系统/模块/坏文件.xmind';
      const full = path.join(h.casesRoot, ...rel.split('/'));
      fs.writeFileSync(full, Buffer.from('not a zip'));
      const got = await h.call('cases:exec-get', { rel });
      expect(got.success).toBe(true);
      expect(got.data.cases).toEqual([]);
      expect(got.data.progress.total).toBe(0);
    } finally {
      h.cleanup();
    }
  });
});
