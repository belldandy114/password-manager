/**
 * Task #4 / ③：POM 元素库 JSON 导出 → 导入往返。
 *
 * 锁四件事：
 * 1. 往返后 pomPages / baseUrl / kind / role / id 逐字段相等；
 * 2. 格式标记不符的 JSON（例如密码备份）被拒绝，不当元素库导入；
 * 3. 缺字段 / 非法 baseUrl / role 缺可访问名会被校验拦下；
 * 4. 冲突检测与三种合并策略（skip / overwrite / replace）不丢无关页面。
 */
import { describe, it, expect } from 'vitest';
import {
  buildPomExport, parsePomImport, findPomConflicts, mergePomPages,
  POM_JSON_FORMAT, POM_JSON_VERSION,
} from '../codegen/elementPaste/pomJson';
import type { PomPage } from '../../components/codegen/pomModel';

const PAGE_A: PomPage = {
  id: 'page-a',
  name: '登录页',
  baseUrl: 'https://example.com/login',
  className: 'LoginPage',
  elements: [
    { id: 'el-1', name: '用户名', locator: '#user', kind: 'css' },
    { id: 'el-2', name: '登录按钮', locator: 'button', kind: 'role', role: '登录', source: 'paste' },
  ],
  updatedAt: '2026-12-01T00:00:00.000Z',
};
const PAGE_B: PomPage = {
  id: 'page-b',
  name: '列表页',
  baseUrl: 'https://example.com/list',
  elements: [{ id: 'el-3', name: '查询', locator: '//button[1]', kind: 'xpath' }],
  updatedAt: '2026-12-01T00:00:00.000Z',
};

describe('POM JSON 往返', () => {
  it('导出 → 导入：字段逐项相等（含 id / baseUrl / kind / role）', () => {
    const payload = buildPomExport([PAGE_A, PAGE_B], '2026-12-01T01:00:00.000Z');
    expect(payload.format).toBe(POM_JSON_FORMAT);
    expect(payload.version).toBe(POM_JSON_VERSION);
    expect(payload.baseUrl).toBe(PAGE_A.baseUrl);
    expect(payload.pomPages[0].elements[1].role).toBe('登录');

    const parsed = parsePomImport(JSON.stringify(payload));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.pages).toHaveLength(2);
    expect(parsed.pages[0]).toMatchObject({
      id: PAGE_A.id, name: PAGE_A.name, baseUrl: PAGE_A.baseUrl, className: 'LoginPage',
    });
    expect(parsed.pages[0].elements).toEqual(PAGE_A.elements);
    expect(parsed.pages[1].elements[0]).toMatchObject({ kind: 'xpath', locator: '//button[1]' });
  });

  it('拒收非元素库 JSON（格式标记不符）', () => {
    const r = parsePomImport(JSON.stringify({ format: 'password-backup', pomPages: [] }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('不是元素库 JSON');
  });

  it('缺字段 / 非法 baseUrl / role 缺可访问名 → 校验拦下', () => {
    expect(parsePomImport('{bad').ok).toBe(false);
    expect(parsePomImport(JSON.stringify({ format: POM_JSON_FORMAT, pomPages: [{}] })).ok).toBe(false);
    const badUrl = { ...PAGE_A, baseUrl: 'ftp://example.com' };
    expect(parsePomImport(JSON.stringify({ format: POM_JSON_FORMAT, pomPages: [badUrl] })).ok).toBe(false);
    const badRole = {
      ...PAGE_A,
      elements: [{ id: 'e', name: '按钮', locator: 'button', kind: 'role' }],
    };
    const r = parsePomImport(JSON.stringify({ format: POM_JSON_FORMAT, pomPages: [badRole] }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('role 名称');
  });

  it('kind 脏值归一，并在 warnings 里说清归一了什么', () => {
    const dirty = {
      ...PAGE_A,
      elements: [{ id: 'el-1', name: '用户名', locator: '#user', kind: 'CSS' }],
    };
    const r = parsePomImport(JSON.stringify({ format: POM_JSON_FORMAT, pomPages: [dirty] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pages[0].elements[0].kind).toBe('css');
    expect(r.warnings.join('')).toContain('CSS');
  });
});

describe('导入冲突提示与合并策略', () => {
  it('按 id / 页面名+地址识别冲突；skip 不动现有页，overwrite 替换，replace 整库替换', () => {
    const existing: PomPage[] = [PAGE_A, PAGE_B];
    const incoming: PomPage[] = [
      { ...PAGE_A, name: '登录页（新）' },
      { id: 'page-c', name: '详情', baseUrl: 'https://example.com/detail', elements: [], updatedAt: '' },
    ];
    const conflicts = findPomConflicts(incoming, existing);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].reason).toContain('id');

    expect(mergePomPages(incoming, existing, 'skip').map((p) => p.id)).toEqual(['page-a', 'page-b', 'page-c']);
    const overwrite = mergePomPages(incoming, existing, 'overwrite');
    expect(overwrite.map((p) => p.id)).toEqual(['page-a', 'page-b', 'page-c']);
    expect(overwrite.find((p) => p.id === 'page-a')!.name).toBe('登录页（新）');
    expect(mergePomPages(incoming, existing, 'replace').map((p) => p.id)).toEqual(['page-a', 'page-c']);
  });
});
