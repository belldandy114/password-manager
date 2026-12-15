/**
 * ai/availability.ts —— 「能不能调用 AI」的单一判定（给两个场景 UI 用）。
 *
 * 只认 settings:get 下发的字段：aiEnabled / aiBaseUrl / aiModel / aiProtocol / aiApiKeySet。
 * 明文密钥永远不在渲染层，这里只看布尔 aiApiKeySet。
 * 关着时返回 'off'（显示「AI 未启用」），缺字段返回 reason（显示「AI 差一步…」），
 * 全齐才返回 'yes'——绝不用灰按钮糊弄过去。
 */
import type { AppSettings } from '../../types';

export type AiAvailability =
  | { kind: 'yes' }
  | { kind: 'off' }
  | { kind: 'missing'; text: string }
  | { kind: 'error'; text: string };

/** Ollama 本机不需要密钥 */
export function aiNeedsKey(protocol: unknown): boolean {
  return protocol !== 'ollama';
}

/** 从设置算出可用性；readError 为读配置失败时的故障文案 */
export function describeAiAvailability(settings: Partial<AppSettings> | null | undefined, readError?: string): AiAvailability {
  if (readError) return { kind: 'error', text: readError };
  const cfg: Partial<AppSettings> = settings || {};
  if (cfg.aiEnabled !== true) return { kind: 'off' };
  const miss: string[] = [];
  if (!String(cfg.aiBaseUrl || '').trim()) miss.push('服务地址');
  if (!String(cfg.aiModel || '').trim()) miss.push('模型名');
  if (aiNeedsKey(cfg.aiProtocol) && cfg.aiApiKeySet !== true) miss.push('API Key');
  if (miss.length) return { kind: 'missing', text: '已开启，但还缺：' + miss.join('、') + '（缺着也不会发请求）' };
  return { kind: 'yes' };
}
