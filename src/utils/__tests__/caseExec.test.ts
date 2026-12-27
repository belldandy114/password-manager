import { describe, it, expect } from 'vitest';
import {
  emptyExecStore, sanitizeExecStore, setCaseStatus, resetFile,
  remapExecPath, removeExecPath, hasExecPath, progressOf,
} from '../../../electron/case-exec';

const AT = '2026-12-28T01:00:00.000Z';
const CASES = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];

describe('progressOf：进度统计', () => {
  it('通过 / 不通过 / 受阻分别计数，未执行 = 总数 - 已执行', () => {
    const p = progressOf(CASES, {
      a: { status: 'passed', at: AT },
      b: { status: 'failed', at: AT },
      c: { status: 'blocked', at: AT },
    });
    expect(p).toEqual({ total: 4, passed: 1, failed: 1, blocked: 1, untested: 1 });
  });

  it('孤儿记录（文件里已不存在的用例 id）不计入', () => {
    const p = progressOf([{ id: 'a' }], {
      a: { status: 'passed', at: AT },
      gone: { status: 'failed', at: AT },
    });
    expect(p).toEqual({ total: 1, passed: 1, failed: 0, blocked: 0, untested: 0 });
  });

  it('空文件 / 无记录时全部未执行；坏状态值不被计数', () => {
    expect(progressOf([], undefined)).toEqual({ total: 0, passed: 0, failed: 0, blocked: 0, untested: 0 });
    expect(progressOf([{ id: 'a' }], {})).toEqual({ total: 1, passed: 0, failed: 0, blocked: 0, untested: 1 });
    const p = progressOf([{ id: 'a' }], { a: { status: 'weird' } as never });
    expect(p.untested).toBe(1);
  });
});

describe('setCaseStatus / resetFile', () => {
  it('标记状态写入 status + at；untested 清除记录并顺手删除空文件桶', () => {
    const s0 = emptyExecStore();
    const s1 = setCaseStatus(s0, '系统/模块/登录.md', 'a', 'passed', AT);
    expect(s1.files['系统/模块/登录.md']).toEqual({ a: { status: 'passed', at: AT } });
    // 不可变：入参不受影响
    expect(s0).toEqual({ version: 1, files: {} });
    const s2 = setCaseStatus(s1, '系统/模块/登录.md', 'a', 'untested', AT);
    expect(s2).toEqual({ version: 1, files: {} });
    expect(s1.files['系统/模块/登录.md'].a.status).toBe('passed');
  });

  it('同一用例重复标记覆盖状态与时间；非法状态按清除处理', () => {
    let s = setCaseStatus(emptyExecStore(), 'x.md', 'a', 'failed', AT);
    s = setCaseStatus(s, 'x.md', 'a', 'blocked', '2026-12-28T02:00:00.000Z');
    expect(s.files['x.md'].a).toEqual({ status: 'blocked', at: '2026-12-28T02:00:00.000Z' });
    s = setCaseStatus(s, 'x.md', 'a', 'bogus', AT);
    expect(s.files['x.md']).toBeUndefined();
  });

  it('resetFile 只清一个文件，其它文件保留', () => {
    let s = setCaseStatus(emptyExecStore(), 'a.md', 'a', 'passed', AT);
    s = setCaseStatus(s, 'b.md', 'b', 'failed', AT);
    const next = resetFile(s, 'a.md');
    expect(next.files['a.md']).toBeUndefined();
    expect(next.files['b.md'].b.status).toBe('failed');
    expect(s.files['a.md']).toBeDefined();
  });
});

describe('remapExecPath / removeExecPath / hasExecPath', () => {
  const base = () => {
    let s = emptyExecStore();
    s = setCaseStatus(s, '系统/模块/a.md', 'c1', 'passed', AT);
    s = setCaseStatus(s, '系统/模块/b.md', 'c2', 'failed', AT);
    s = setCaseStatus(s, '系统/其它/c.md', 'c3', 'blocked', AT);
    return s;
  };

  it('文件改名：只迁移精确匹配的那一份', () => {
    const next = remapExecPath(base(), '系统/模块/a.md', '系统/模块/新名.md');
    expect(next.files['系统/模块/a.md']).toBeUndefined();
    expect(next.files['系统/模块/新名.md'].c1.status).toBe('passed');
    expect(next.files['系统/模块/b.md'].c2.status).toBe('failed');
    expect(next.files['系统/其它/c.md']).toBeDefined();
  });

  it('目录移动：按 oldRel/ 前缀整体迁移', () => {
    const next = remapExecPath(base(), '系统/模块', '系统/新模块');
    expect(next.files['系统/模块/a.md']).toBeUndefined();
    expect(next.files['系统/模块/b.md']).toBeUndefined();
    expect(next.files['系统/新模块/a.md'].c1.status).toBe('passed');
    expect(next.files['系统/新模块/b.md'].c2.status).toBe('failed');
    expect(next.files['系统/其它/c.md']).toBeDefined();
  });

  it('前缀匹配不会误伤相似目录名（模块 vs 模块2）', () => {
    let s = setCaseStatus(emptyExecStore(), '系统/模块2/x.md', 'c', 'passed', AT);
    s = setCaseStatus(s, '系统/模块/y.md', 'd', 'failed', AT);
    const next = remapExecPath(s, '系统/模块', '系统/改名');
    expect(next.files['系统/模块2/x.md']).toBeDefined();
    expect(next.files['系统/改名/y.md']).toBeDefined();
  });

  it('removeExecPath 删除精确项与前缀项；hasExecPath 判断存在性', () => {
    const s = base();
    expect(hasExecPath(s, '系统/模块')).toBe(true);
    expect(hasExecPath(s, '系统/模块/a.md')).toBe(true);
    expect(hasExecPath(s, '系统/不存在')).toBe(false);
    const removed = removeExecPath(s, '系统/模块');
    expect(Object.keys(removed.files)).toEqual(['系统/其它/c.md']);
    expect(s.files['系统/模块/a.md']).toBeDefined();
  });

  it('oldRel === newRel 或空路径时保持原样（仍返回新对象）', () => {
    const s = base();
    const same = remapExecPath(s, '系统/模块', '系统/模块');
    expect(same).toEqual(s);
    expect(same).not.toBe(s);
    expect(remapExecPath(s, '', 'x').files).toEqual(s.files);
  });
});

describe('sanitizeExecStore：坏数据容错', () => {
  it('非法输入一律回空库', () => {
    const empty = { version: 1, files: {} };
    for (const bad of [null, undefined, 'x', 42, [], { files: [] }, { files: 'x' }]) {
      expect(sanitizeExecStore(bad)).toEqual(empty);
    }
  });

  it('丢掉非法状态、空文件桶、非对象记录，保留合法项', () => {
    const raw = {
      version: 1,
      files: {
        'ok.md': {
          a: { status: 'passed', at: AT },
          bad: { status: 'done', at: AT },
          noStatus: { at: AT },
          n: 5,
        },
        'empty.md': { bad: { status: 'x' } },
        'notObj.md': [],
      },
    };
    expect(sanitizeExecStore(raw)).toEqual({
      version: 1,
      files: { 'ok.md': { a: { status: 'passed', at: AT } } },
    });
  });

  it('缺 at 补成空字符串，status 只认三种已执行状态', () => {
    const s = sanitizeExecStore({ files: { 'a.md': { x: { status: 'blocked' }, y: { status: 'untested' } } } });
    expect(s.files['a.md']).toEqual({ x: { status: 'blocked', at: '' } });
  });
});
