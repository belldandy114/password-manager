/**
 * 弹窗宽度四档（2026-12-15 U3a）。
 *
 * 改造前宽度散落各处：默认 .modal 520 / .entry-form-modal 560 / .entry-drawer 460 /
 * .reg-modal 700 / .modal-wide 720 / .att-preview-modal 760 / .log-modal 860。
 * 现在按内容宽度收成四档，全站只认这里的数字：
 *   sm 480：单列表单 / 详情抽屉（EntryForm 与 EntryDetailDrawer 共用，保证编辑窗与详情窗同宽）
 *   md 640：多字段表单 / 一般弹窗
 *   lg 720：带表格或多列的宽弹窗（原 700 / 720 / 760 归并）
 *   xl 860：日志 / 长文本量大的弹窗
 *
 * 小确认框（.confirm-dialog 404）保持特例：只有一两行字，硬拉到 480 按钮离文字更远。
 * CSS 侧的 --dialog-w-* 定义在 99-additions.css，改这里记得同步。
 */
export const DIALOG_W = {
  sm: 480,
  md: 640,
  lg: 720,
  xl: 860,
} as const;

export type DialogSize = keyof typeof DIALOG_W;

/** 取某一档宽度；未知 / 缺省时回落到 fallback（默认 md）。 */
export function dialogWidthOf(size?: unknown, fallback: DialogSize = 'md'): number {
  if (typeof size === 'string' && Object.prototype.hasOwnProperty.call(DIALOG_W, size)) {
    return DIALOG_W[size as DialogSize];
  }
  return DIALOG_W[fallback] ?? DIALOG_W.md;
}
