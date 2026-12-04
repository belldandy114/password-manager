/**
 * 试跑结果写回元素库的**纯函数**（1.39 / Task #4）。
 *
 * 唯一允许覆盖的字段是 `hitCount` / `checkedAt`：名称、定位器、类型、role、来源、备注
 * 全部原样透传。写回前还比对一次「试跑时的定位器签名」，用户在这期间改过定位器就跳过该行
 * ——否则会把「旧定位器的命中数」挂到新定位器上，比不写更糟。
 *
 * 不写库、不发 IPC；调用方拿到 elements 后仍走 `cleanPageForWrite → trimPagesForWrite → wsSet`
 * 这条唯一写入路径。
 */

import type { ElTrialItem } from '../../../types';
import { normalizeLocatorKind } from '../pageobject';
import type { PomElementRow } from '../../../components/codegen/pomModel';

/** 写回字段白名单（单测用常量断言，防止将来有人顺手加进 locator） */
export const TRIAL_WRITEBACK_FIELDS = ['hitCount', 'checkedAt'] as const;

/**
 * 这一条**是否真的验过了**（决定要不要回填 `hitCount / checkedAt`）。
 *
 * - `trial:'ok' | 'fail'` → 真跑过；
 * - `trial:'skip'` 且 `hit===0` 且无 error → 主进程 `count()===0` 的真未命中；
 * - `trial:'skip'` 且带 error → 变量插值 / filter({has}) / items 超时，**未执行**，不写。
 */
type TrialSettledInput = Pick<ElTrialItem, 'trial' | 'hit'> & { error?: string };

export function trialSettled(item: TrialSettledInput): boolean {
  if (item.trial === 'ok' || item.trial === 'fail') return true;
  return item.hit === 0 && !item.error;
}

/** 试跑时的定位器签名：kind 归一，避免 `CSS` / `css` 被当成两次人工修改 */
export function trialSignature(el: Pick<PomElementRow, 'kind' | 'locator' | 'role'>): string {
  return [
    normalizeLocatorKind(el.kind),
    String(el.locator ?? ''),
    String(el.role ?? ''),
  ].join('|');
}

export interface TrialWritebackRow {
  item: ElTrialItem;
  el: PomElementRow;
  /** 发起试跑那一刻的签名；老数据没有就跳过「改过没改过」的检查 */
  signature?: string;
}

export interface TrialWritebackResult<T extends PomElementRow> {
  elements: T[];
  /** 真正写入了字段的行数 */
  applied: number;
  /** 有结果但定位器已改 → 跳过（不拿旧命中数冒充新结果） */
  changed: number;
}

/**
 * 把可写回的结果贴到当前元素行上（**只新增/覆盖两个字段**）。
 *
 * 没有结果 / 未执行 / 需要登录的行原样返回同一个对象引用，调用方可以安全地只比较字段。
 */
export function applyTrialWriteback<T extends PomElementRow>(
  elements: T[],
  rows: TrialWritebackRow[],
  at: string,
): TrialWritebackResult<T> {
  const byId = new Map<string, TrialWritebackRow>();
  for (const row of rows) {
    const id = String(row.el?.id || '');
    if (id && trialSettled(row.item)) byId.set(id, row);
  }
  let applied = 0;
  let changed = 0;
  const next = elements.map((el) => {
    const row = byId.get(String(el.id || ''));
    if (!row) return el;
    if (row.signature && row.signature !== trialSignature(el)) {
      changed += 1;
      return el;
    }
    applied += 1;
    return { ...el, hitCount: row.item.hit, checkedAt: at } as T;
  });
  return { elements: next, applied, changed };
}
