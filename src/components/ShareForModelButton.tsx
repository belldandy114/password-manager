/**
 * 「复制脱敏文本给模型」按钮（F4 的独立 UI 组件）。
 *
 * 设计约束：
 * 1. **只用 props**：不 import store / useToast / 任何全局单例，宿主页面决定挂哪里、怎么提示；
 * 2. **不自己挂载**：导出组件本身，由调用方（接口调试 / 压测报告 / 工具箱…）集成，不做全局注入；
 * 3. **所有出口统一走 `shareForModel`**：record（forRecord）/ paste（forPaste）/ digest（forDigest），
 *    本组件只负责「拿脱敏结果 → 复制 → 可选预览」，不自己写脱敏规则；
 * 4. 剪贴板优先 `navigator.clipboard.writeText`，失败回退 `textarea + execCommand`（窗口未聚焦时
 *    clipboard API 会抛错，与 `utils/clipboard.ts` 的 `copyPlain` 同一套兜底，但不引 store）。
 *
 * 密码库 entries 被 forRecord 整条拦截时按钮变成禁用的「禁止外发」并显示原因，绝不复制原文。
 */

import React, { useMemo, useState } from 'react';
import { Icons } from './ui';
import {
  forRecord,
  forPaste,
  forDigest,
  summarizeShareHits,
  type ShareHit,
} from '../utils/shareForModel';

export type ShareSource =
  | { kind: 'record'; collection: string; data: unknown }
  | { kind: 'paste'; text: string }
  | { kind: 'digest'; payload: unknown; fields: string[] };

export interface ShareForModelResultInfo {
  /** 脱敏后的文本（被拦截时为空串） */
  text: string;
  hits: ShareHit[];
  blocked: boolean;
  warnings: string[];
  copied: boolean;
}

export interface ShareForModelButtonProps {
  source: ShareSource;
  /** 按钮文案（默认「复制脱敏文本给模型」） */
  label?: string;
  /** 是否提供「预览脱敏结果」开关（默认不显示，只复制） */
  previewable?: boolean;
  disabled?: boolean;
  className?: string;
  /** 复制 / 拦截后的回调（宿主可用自己的 toast 提示；组件自身也会显示一行状态） */
  onResult?: (info: ShareForModelResultInfo) => void;
}

interface ComputedShare {
  text: string;
  hits: ShareHit[];
  blocked: boolean;
  warnings: string[];
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 窗口未聚焦 / 权限不足 → 退化到 execCommand */
  }
  try {
    if (typeof document === 'undefined') return false;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
    document.body.removeChild(ta);
    return !!ok;
  } catch {
    return false;
  }
}

function computeShare(source: ShareSource): ComputedShare {
  if (!source || typeof source !== 'object') {
    return { text: '', hits: [], blocked: false, warnings: [] };
  }
  try {
    if (source.kind === 'paste') {
      const r = forPaste(source.text);
      return {
        text: typeof r.data === 'string' ? r.data : String(r.data ?? ''),
        hits: r.hits,
        blocked: r.blocked,
        warnings: r.blocked ? ['脱敏过程异常，已按「拦截」处理'] : [],
      };
    }
    if (source.kind === 'digest') {
      const r = forDigest(source.payload, source.fields);
      return {
        text: r.blocked ? '' : JSON.stringify(r.data, null, 2),
        hits: r.hits,
        blocked: r.blocked,
        warnings: r.warnings,
      };
    }
    if (source.kind === 'record') {
      const r = forRecord(source.collection, source.data);
      return {
        text: r.blocked ? '' : JSON.stringify(r.data, null, 2),
        hits: r.hits,
        blocked: r.blocked,
        warnings: r.warnings,
      };
    }
  } catch {
    return { text: '', hits: [], blocked: true, warnings: ['脱敏过程异常，已按「拦截」处理'] };
  }
  return { text: '', hits: [], blocked: false, warnings: [] };
}

export function ShareForModelButton({
  source,
  label,
  previewable = false,
  disabled = false,
  className,
  onResult,
}: ShareForModelButtonProps) {
  const result = useMemo(() => computeShare(source), [source]);
  const [status, setStatus] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);

  const handleCopy = async () => {
    if (result.blocked) {
      setStatus(result.warnings[0] || '这条内容禁止外发');
      onResult?.({ ...result, copied: false });
      return;
    }
    const ok = await copyToClipboard(result.text);
    const summary = summarizeShareHits(result.hits);
    setStatus(ok ? `已复制（${summary}）` : '复制失败：剪贴板不可用，请展开预览手动复制');
    onResult?.({ ...result, copied: ok });
  };

  const buttonLabel = result.blocked ? '禁止外发' : (label || '复制脱敏文本给模型');
  const blockedReason = result.blocked ? (result.warnings[0] || '该内容禁止外发') : '';

  return (
    <span className={`tool-inline${className ? ` ${className}` : ''}`} data-share-for-model={source?.kind || ''}>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        disabled={disabled || result.blocked}
        onClick={() => void handleCopy()}
        title={result.blocked ? blockedReason : '生成脱敏文本并复制到剪贴板（不会复制原文）'}
        data-share-action="copy"
      >
        <Icons.copy size={13} /> {buttonLabel}
      </button>
      {previewable && !result.blocked && (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          aria-expanded={previewOpen}
          onClick={() => setPreviewOpen((v) => !v)}
          data-share-action="preview"
        >
          <Icons.eye size={13} /> {previewOpen ? '收起预览' : '预览脱敏结果'}
        </button>
      )}
      {result.blocked && blockedReason && (
        <span className="text-sm text-muted" role="alert" data-share-status="blocked">
          {blockedReason}
        </span>
      )}
      {status && !result.blocked && (
        <span className="text-sm text-muted" role="status" data-share-status="copied">
          {status}
        </span>
      )}
      {previewable && previewOpen && !result.blocked && (
        <textarea
          className="tb-textarea"
          readOnly
          rows={Math.min(12, Math.max(3, result.text.split('\n').length))}
          value={result.text}
          aria-label="脱敏结果预览"
          style={{ flexBasis: '100%' }}
          data-share-action="preview-box"
        />
      )}
    </span>
  );
}

export default ShareForModelButton;
