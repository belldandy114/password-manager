// @vitest-environment jsdom
/**
 * Task #4 / ①：useCollection 写失败回滚。
 *
 * 锁三件事：
 * 1. 成功路径：先 await wsSet，成功后内存才更新；
 * 2. 失败路径：内存保持旧值，并 reload() 把磁盘真值读回来；
 * 3. 其它 key（snippets / notes / uiRecordings）走的是同一个 hook，行为纯改进、无额外副作用。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useCollection } from '../../hooks/useCollection';

interface Row { id: string; name?: string }

function install(initial: Row[], fail = false) {
  let disk = initial.map((r) => ({ ...r }));
  const wsGet = vi.fn(async () => ({ success: true, data: disk.map((r) => ({ ...r })) }));
  const wsSet = vi.fn(async (_key: string, next: Row[]) => {
    if (fail) return { success: false, error: '写盘失败' };
    disk = next.map((r) => ({ ...r }));
    return { success: true };
  });
  (window as any).electronAPI = { wsGet, wsSet };
  return { wsGet, wsSet, disk: () => disk };
}

beforeEach(() => { delete (window as any).electronAPI; });

describe('useCollection 写成功 / 写失败回滚', () => {
  it('成功：wsSet 成功后才更新内存，一次写对应一次状态提交', async () => {
    install([{ id: 'a', name: '旧值' }]);
    const { result } = renderHook(() => useCollection<Row>('snippets'));
    await waitFor(() => expect(result.current.items).toHaveLength(1));
    expect(result.current.loading).toBe(false);

    await act(async () => {
      const r = await result.current.save([{ id: 'b', name: '新值' }]);
      expect(r.success).toBe(true);
    });
    expect(result.current.items).toEqual([{ id: 'b', name: '新值' }]);
  });

  it('失败：不保留未落库数据，reload() 把磁盘真值读回来', async () => {
    const api = install([{ id: 'a', name: '磁盘真值' }], true);
    const { result } = renderHook(() => useCollection<Row>('notes'));
    await waitFor(() => expect(result.current.items).toHaveLength(1));
    const readsBefore = api.wsGet.mock.calls.length;

    let r: { success: boolean } | undefined;
    await act(async () => { r = await result.current.save([{ id: 'x', name: '未落库' }]); });
    expect(r?.success).toBe(false);
    // 旧实现会留下 x；新实现失败即回滚
    expect(result.current.items).toEqual([{ id: 'a', name: '磁盘真值' }]);
    expect(api.wsGet.mock.calls.length).toBe(readsBefore + 1);
    expect(api.wsSet).toHaveBeenCalledWith('notes', [{ id: 'x', name: '未落库' }]);
  });

  it('uiRecordings 也走同一条路径：失败回滚不影响后续重试', async () => {
    let fail = true;
    const disk: Row[] = [{ id: 'rec-1' }];
    const wsGet = vi.fn(async () => ({ success: true, data: disk.map((r) => ({ ...r })) }));
    const wsSet = vi.fn(async (_key: string, next: Row[]) => {
      if (fail) return { success: false, error: '忙' };
      disk.length = 0;
      disk.push(...next);
      return { success: true };
    });
    (window as any).electronAPI = { wsGet, wsSet };
    const { result } = renderHook(() => useCollection<Row>('uiRecordings'));
    await waitFor(() => expect(result.current.items).toHaveLength(1));

    await act(async () => { await result.current.save([{ id: 'rec-2' }]); });
    expect(result.current.items.map((x) => x.id)).toEqual(['rec-1']);

    fail = false;
    await act(async () => { await result.current.save([{ id: 'rec-2' }]); });
    expect(result.current.items.map((x) => x.id)).toEqual(['rec-2']);
  });
});
