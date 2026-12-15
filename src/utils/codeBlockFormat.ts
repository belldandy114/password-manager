import { HIGHLIGHT_FOLD_LINES } from './codeHighlight';
export { prettyRaw } from './prettyRaw';

/** CodeBlock 按行折叠的默认阈值 */
export const COLLAPSE_AT_DEFAULT = HIGHLIGHT_FOLD_LINES;
/** 折叠阈值下限：传 1/2/3 行没意义，抬到 4 行 */
export const COLLAPSE_AT_MIN = 4;

/**
 * 规范化 collapseAt：
 *   · 0 / 负数 / 非数字（NaN / Infinity / undefined / null / 空串）→ 回落默认 400；
 *   · 小于 4 的正数 → 抬到下限 4；
 *   · 其余向下取整。
 */
export function normalizeCollapseAt(value: unknown): number {
  if (value === undefined || value === null || value === '') return COLLAPSE_AT_DEFAULT;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return COLLAPSE_AT_DEFAULT;
  return Math.max(COLLAPSE_AT_MIN, Math.floor(n));
}
