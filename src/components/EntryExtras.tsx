import React, { useCallback, useEffect, useState } from 'react';
import type { PasswordEntry, PasswordHistoryItem, CustomField, Attachment, Note } from '../types';
import { copySensitive } from '../utils/clipboard';
import { useStore } from '../store/useStore';
import { Icons } from './ui';
import { FormFold } from './FormFold';

interface Props {
  form: PasswordEntry;
  onChange: (patch: Partial<PasswordEntry>) => void;
  isEditing: boolean;
  folds: { totp: boolean; fields: boolean; attachments: boolean };
  onToggleFold: (key: 'totp' | 'fields' | 'attachments') => void;
}

/** TOTP 动态码预览（每 30 秒刷新） */
function TotpPreview({ secret }: { secret: string }) {
  const [code, setCode] = useState('');
  const [remain, setRemain] = useState(0);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      const res = await window.electronAPI.totpCode({ secret });
      if (!alive) return;
      if (res.success && res.data) {
        setCode(res.data.code);
        setRemain(res.data.remain);
        setError('');
      } else {
        setError(res.error || '密钥无效');
      }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => { alive = false; clearInterval(timer); };
  }, [secret]);

  if (error) return <div className="input-hint" style={{ color: 'var(--danger)' }}>{error}</div>;

  return (
    <div className="totp-preview">
      <span className="totp-code">{code || '------'}</span>
      <span className="text-sm text-muted">{remain}s 后刷新</span>
      <button
        type="button"
        className="btn btn-sm btn-secondary"
        onClick={() => void copySensitive(code, '两步验证码')}
      >
        复制验证码
      </button>
    </div>
  );
}

/**
 * 列表/卡片上的精简动态码，点击复制。
 *
 * `showRemaining` 只给条目详情抽屉用（契约 §3.1「显示当前码与剩余秒数」）：
 * 卡片调用点不传 = 默认 false，观感与改动前逐像素一致。
 */
export function TotpBadge({
  secret, onCopy, showRemaining = false,
}: {
  secret: string;
  onCopy?: (code: string) => void;
  /** 是否显示「剩余 N 秒」；默认关闭，卡片调用点不受影响 */
  showRemaining?: boolean;
}) {
  const [code, setCode] = useState('');
  const [remain, setRemain] = useState(0);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      const res = await window.electronAPI.totpCode({ secret });
      if (!alive) return;
      // 主进程给 remain（TOTP 30 秒窗口）；拿不到就按本地时钟算，别显示 0
      const fallback = 30 - (Math.floor(Date.now() / 1000) % 30);
      if (res.success && res.data) {
        setCode(res.data.code);
        setRemain(Number(res.data.remain) > 0 ? Number(res.data.remain) : fallback);
      } else {
        setRemain(fallback);
      }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => { alive = false; clearInterval(timer); };
  }, [secret]);

  if (!code) return null;
  return (
    <span
      className="totp-badge"
      title="两步验证码，点击复制"
      onClick={e => {
        e.stopPropagation();
        if (onCopy) onCopy(code);
        else void copySensitive(code, '两步验证码');
      }}
    >
      <Icons.key size={12} /> {code}
      {showRemaining && <span className="totp-sec">{remain}s</span>}
    </span>
  );
}

/**
 * 条目详情里的「相关笔记」（1.25.0）。
 *
 * 反向关联：笔记的 `links` 里存了 `{kind:'entry', id}`，这里按 id 反查 notes 集合。
 * 只读展示 + 跳转到笔记页，不在条目里编辑笔记（笔记的编辑入口只有笔记页一处，
 * 避免两处写同一份数据）。
 *
 * 未解锁 / 读不到集合时整块不渲染 —— 条目表单不该因为笔记读失败而报错。
 */
function RelatedNotes({ entryId }: { entryId: string }) {
  const [notes, setNotes] = useState<Note[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!entryId) { setNotes([]); setLoaded(true); return; }
    let alive = true;
    void (async () => {
      try {
        const r = await window.electronAPI.wsGet('notes');
        if (!alive) return;
        const list = r && r.success && Array.isArray(r.data) ? (r.data as Note[]) : [];
        setNotes(list.filter(n => (n.links || []).some(l => l.kind === 'entry' && l.id === entryId)));
      } catch {
        if (alive) setNotes([]);
      } finally {
        if (alive) setLoaded(true);
      }
    })();
    return () => { alive = false; };
  }, [entryId]);

  if (!loaded || notes.length === 0) return null;

  return (
    <div className="form-group">
      <div className="field-label-row">
        <label>相关笔记（{notes.length}）</label>
        <button
          type="button"
          className="entry-mini-btn"
          onClick={() => useStore.getState().requestNavigate('notes')}
          title="打开测试笔记页"
        >
          去笔记页
        </button>
      </div>
      <div className="entry-note-links">
        {notes.slice(0, 6).map(n => (
          <button
            key={n.id}
            type="button"
            className="entry-note-link"
            title={`${n.title || '（未命名笔记）'} · 点击打开笔记页`}
            onClick={() => useStore.getState().requestNavigate('notes')}
          >
            <Icons.note size={11} />
            <span>{n.title || '（未命名笔记）'}</span>
          </button>
        ))}
        {notes.length > 6 && <span className="text-sm text-muted">还有 {notes.length - 6} 篇</span>}
      </div>
    </div>
  );
}

export function EntryExtras({ form, onChange, isEditing, folds, onToggleFold }: Props) {
  const [history, setHistory] = useState<PasswordHistoryItem[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const fields = form.customFields || [];
  const attachments = form.attachments || [];

  useEffect(() => {
    if (!isEditing || !form.id) return;
    window.electronAPI.historyGet(form.id).then(res => {
      if (res.success && res.data) setHistory(res.data);
    });
  }, [isEditing, form.id]);

  const addField = useCallback(() => {
    const next: CustomField = { id: crypto.randomUUID(), name: '', value: '', secret: false };
    onChange({ customFields: [...fields, next] });
  }, [fields, onChange]);

  const updateField = (id: string, patch: Partial<CustomField>) => {
    onChange({ customFields: fields.map(f => (f.id === id ? { ...f, ...patch } : f)) });
  };

  const removeField = (id: string) => {
    onChange({ customFields: fields.filter(f => f.id !== id) });
  };

  const pickAttachment = async () => {
    const res = await window.electronAPI.attachmentPick();
    if (!res.success || !res.data) return;
    onChange({ attachments: [...attachments, res.data as Attachment] });
  };

  const removeAttachment = async (att: Attachment) => {
    await window.electronAPI.attachmentDelete({ id: att.id });
    onChange({ attachments: attachments.filter(a => a.id !== att.id) });
  };

  return (
    <>
      {/* TOTP */}
      <FormFold
        title="两步验证（TOTP）"
        meta={form.totpSecret ? '已配置' : '未配置'}
        open={folds.totp}
        onToggle={() => onToggleFold('totp')}
      >
        <input
          type="text"
          value={form.totpSecret || ''}
          onChange={e => onChange({ totpSecret: e.target.value.trim() })}
          placeholder="可选：粘贴 Base32 密钥，如 JBSWY3DPEHPK3PXP" aria-label="Base32 密钥" />
        {form.totpSecret ? <TotpPreview secret={form.totpSecret} /> : (
          <div className="input-hint">配置后可在列表里直接查看 6 位动态验证码</div>
        )}
      </FormFold>

      {/* 自定义字段 */}
      <FormFold
        title="自定义字段"
        meta={fields.length ? `${fields.length} 项` : '未配置'}
        open={folds.fields}
        onToggle={() => onToggleFold('fields')}
        action={(
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => { if (!folds.fields) onToggleFold('fields'); addField(); }}
          ><span className="entry-mini-plus">+</span>添加字段</button>
        )}
      >
        {fields.length === 0 && <div className="input-hint">可添加“安全问题”“API Key”“二级密码”等任意字段</div>}
        {fields.map(f => (
          <div key={f.id} className="custom-field-row">
            <input
              type="text" value={f.name} placeholder="字段名"
              onChange={e => updateField(f.id, { name: e.target.value })} aria-label="字段名" />
            <input
              type={f.secret ? 'password' : 'text'} value={f.value} placeholder="值"
              onChange={e => updateField(f.id, { value: e.target.value })} aria-label="值" />
            <label className={`gen-check entry-field-secret${f.secret ? ' is-on' : ''}`} title="按密码处理：列表里默认隐藏，需点「显示」才可见">
              <input type="checkbox" checked={!!f.secret} onChange={e => updateField(f.id, { secret: e.target.checked })} />
              <Icons.lock size={12} />
              保密
            </label>
            <button type="button" className="entry-row-del" onClick={() => removeField(f.id)} title="删除字段" aria-label="删除字段">×</button>
          </div>
        ))}
      </FormFold>

      {/* 附件 */}
      <FormFold
        title="附件"
        meta={attachments.length ? `${attachments.length} 个` : '未配置'}
        open={folds.attachments}
        onToggle={() => onToggleFold('attachments')}
        action={(
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => { if (!folds.attachments) onToggleFold('attachments'); void pickAttachment(); }}
          ><span className="entry-mini-plus">+</span>添加附件</button>
        )}
      >
        {attachments.length === 0 && <div className="input-hint">可上传密钥文件、证书等，内容会加密存储在本地（单个 ≤ 20MB）</div>}
        {attachments.map(att => (
          <div key={att.id} className="attachment-row">
            <span className="attachment-name" title={att.name}>{att.name}</span>
            <span className="text-sm text-muted">{(att.size / 1024).toFixed(0)} KB</span>
            <button type="button" className="entry-mini-btn"
              onClick={() => window.electronAPI.attachmentOpen({ id: att.id, name: att.name })}>
              打开
            </button>
            <button type="button" className="entry-row-del" onClick={() => removeAttachment(att)} title="删除附件" aria-label="删除附件">×</button>
          </div>
        ))}
      </FormFold>

      {/* 相关笔记（反向关联）：只在编辑已有条目时显示，新建时还没有 id 可反查 */}
      {isEditing && form.id && <RelatedNotes entryId={String(form.id)} />}

      {/* 密码历史 */}
      {isEditing && history.length > 0 && (
        <div className="form-group">
          <div className="field-label-row">
            <label>密码历史（{history.length}）</label>
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => setShowHistory(v => !v)}>
              {showHistory ? '收起' : '查看'}
            </button>
          </div>
          {showHistory && history.map((h, i) => (
            <div key={i} className="history-row">
              <code>{h.password}</code>
              <span className="text-sm text-muted">{new Date(h.changedAt).toLocaleString('zh-CN')}</span>
              <button type="button" className="btn btn-sm btn-secondary"
                onClick={() => onChange({ password: h.password })}>
                回滚
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
