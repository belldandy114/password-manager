/**
 * ai/outbound.ts —— 发往模型之前的**唯一脱敏闸门**（渲染层侧）。
 *
 * 所有交给 ai:ask 的内容必须先过这里：
 *   · maskedText / maskedJson 走 src/utils/shareForModel.ts 的 forPaste
 *     （强制脱敏、无可外发档；含按名打码、URL 主机化名、手机号/邮箱/密钥/路径打码）；
 *   · guardCollection 挡住 entries / vault / trash —— 这些集合一律禁止外发、按钮不出现；
 *   · 只回新对象，不改入参；blocked 时给出安全占位，绝不返回原文。
 *
 * 这与主进程 ipc-ai.js 的分工是：这里保证「出去的每个字节都脱敏过」，
 * ipc-ai.js 只负责把 messages 发出去、不信任/不做脱敏。
 */
import { forPaste, isPasswordVaultCollection, summarizeShareHits, type ShareHit } from '../shareForModel';

export interface MaskedResult {
  text: string;
  hits: ShareHit[];
  /** 脱敏过程兜底失败：此时 text 是安全占位，调用方可据此不发送 */
  blocked: boolean;
  summary: string;
}

/** 纯文本脱敏（forPaste 强制档） */
export function maskedText(text: unknown): MaskedResult {
  const r = forPaste(text);
  const hits = Array.isArray((r as any).hits) ? (r as any).hits : [];
  return {
    text: typeof r.data === 'string' ? r.data : '',
    hits,
    blocked: !!(r as any).blocked,
    summary: summarizeShareHits(hits),
  };
}

/** 结构化值 → JSON 文本再脱敏（对响应体、断言结果用） */
export function maskedJson(value: unknown): MaskedResult {
  if (value === undefined || value === null) return maskedText('');
  let json = '';
  try {
    json = JSON.stringify(value, null, 2);
  } catch (e) {
    return { text: '{}', hits: [], blocked: true, summary: '序列化失败，已按拦截处理' };
  }
  return maskedText(json);
}

/** 集合能不能外发：entries / vault / trash 一律 false（按钮不出现） */
export function guardCollection(collection: unknown): boolean {
  return !isPasswordVaultCollection(collection);
}
