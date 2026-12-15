/**
 * ai/AiAssist.tsx —— 两个 AI 场景的页面内 UI（只读，不改判定、不自动应用）。
 *
 * 场景 1「让模型解释一下」AiExplainFailure：出现在响应有错误或断言失败处；
 * 场景 2「生成断言建议」AiSuggestAssertions：出现在响应示例旁。
 *
 * 共同约束：
 *   · 未启用显示「AI 未启用」提示行、缺配置显示「AI 差一步…」，不是灰按钮；
 *   · 发送前一律经 maskedJson / maskedText（forPaste 强制脱敏），entries/vault/trash 集合直接不渲染；
 *   · 结果只读展示，唯一的写动作是场景 2 里用户勾选后由调用方显式写入断言编辑器。
 *   样式只用现有类 + 内联样式；新增选择器见交付报告（集成方加到 99-additions.css）。
 */
import React, { useEffect, useRef, useState } from 'react';
import type { ApiResponseData, AppSettings, AssertRule } from '../../types';
import { maskedJson, maskedText, guardCollection } from './outbound';
import { describeAiAvailability, type AiAvailability } from './availability';
import {
  SECTION_TITLES,
  buildExplainMessages,
  parseExplainReply,
  buildAssertionMessages,
  parseAssertionReply,
  candidateToRule,
  type ExplainSections,
  type AssertionCandidate,
} from './prompts';
import type { AssertResult } from '../apiAssert';

/** 读取 AI 可用性（设置页改了配置后，重进本页/切记录会自动重算） */
function useAiAvailability(): AiAvailability {
  const [avail, setAvail] = useState<AiAvailability>({ kind: 'off' });
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const s = await window.electronAPI.settingsGet();
        if (alive) setAvail(describeAiAvailability(s as AppSettings));
      } catch (e) {
        if (alive) setAvail({ kind: 'error', text: (e instanceof Error ? e.message : String(e)) || '读取失败' });
      }
    })();
    return () => { alive = false; };
  }, []);
  return avail;
}

/** 不可用提示行：说清「为什么现在不能点」，而不是让按钮静默消失 */
export function AiUnavailableHint({ reason, what }: { reason: AiAvailability; what: string }) {
  if (reason.kind === 'off') {
    return (
      <div className="ai-unavail" style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap', fontSize: 12, color: 'var(--text-muted)' }}>
        <span className="ai-unavail-tag" style={{ padding: '1px 7px', border: '1px solid var(--border)', borderRadius: 4 }}>AI 未启用</span>
        <span>「{what}」需要在 <b>设置 → AI 接入</b> 打开开关并填好服务地址与模型名；关着时一个字节都不发。</span>
      </div>
    );
  }
  if (reason.kind === 'missing') {
    return (
      <div className="ai-unavail" style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap', fontSize: 12, color: 'var(--text-muted)' }}>
        <span className="ai-unavail-tag ai-unavail-tag-warn" style={{ padding: '1px 7px', border: '1px solid var(--warn)', borderRadius: 4, color: 'var(--warn)' }}>AI 差一步</span>
        <span>{reason.text}（填好后这里会出现「{what}」）</span>
      </div>
    );
  }
  if (reason.kind === 'error') {
    return (
      <div className="ai-unavail" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
        读不到 AI 配置：{reason.text}（这通常是主进程故障，不是你没配）
      </div>
    );
  }
  return null;
}

/** 三段解释的只读展示 */
function ExplainBody({ sections }: { sections: ExplainSections }) {
  const groups: Array<{ key: keyof ExplainSections; title: string }> = [
    { key: 'causes', title: SECTION_TITLES.causes },
    { key: 'next', title: SECTION_TITLES.next },
    { key: 'unsure', title: SECTION_TITLES.unsure },
  ];
  return (
    <div className="ai-explain-body" style={{ fontSize: 12, lineHeight: 1.6 }}>
      {groups.map((g) => (
        <div key={g.key} style={{ marginBottom: 6 }}>
          <div style={{ fontWeight: 600 }}>## {g.title}</div>
          {(sections[g.key].length ? sections[g.key] : ['没有']).map((t, i) => (
            <div key={i} style={{ paddingLeft: 12 }}>- {t}</div>
          ))}
        </div>
      ))}
    </div>
  );
}

export interface AiExplainFailureProps {
  collection: string;
  request: { method: string; url: string };
  response: ApiResponseData | null;
  assertResults: AssertResult[];
  error: string;
}

/** 场景 1：失败原因解释（响应有错误或断言失败处出现，只读、不改判定、不重试） */
export function AiExplainFailure({ collection, request, response, assertResults, error }: AiExplainFailureProps) {
  const avail = useAiAvailability();
  const [busy, setBusy] = useState(false);
  const [sections, setSections] = useState<ExplainSections | null>(null);
  const [note, setNote] = useState('');
  const [failedCode, setFailedCode] = useState('');
  const busyRef = useRef(false);

  // entries / vault / trash 一律禁止外发：按钮和提示行都不出现
  if (!guardCollection(collection)) return null;

  const ask = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setSections(null);
    setNote('');
    setFailedCode('');
    try {
      // 所有要发出去的字段先过 forPaste 强制脱敏，再交给纯函数拼提示词
      const summary = maskedJson({
        request: { method: request.method, url: request.url },
        response: response
          ? { status: response.status, statusText: response.statusText, headers: response.headers, body: response.body, timeMs: response.timeMs }
          : null,
        assertions: assertResults.map((a) => ({ name: a.name, ok: a.ok, detail: a.detail })),
        error,
      });
      const failed = assertResults.filter((a) => !a.ok);
      const messages = buildExplainMessages({
        collection,
        title: maskedText(request.url).text,
        method: request.method,
        url: maskedText(request.url).text,
        status: response ? response.status : '',
        error: maskedText(error).text || (failed.length ? '有断言失败项' : ''),
        assertion: {
          expected: maskedText(failed.map((a) => a.name).join('；')).text,
          actual: maskedText(failed.map((a) => a.detail).join('；')).text,
        },
        data: summary.text,
      });
      const res = await window.electronAPI.aiAsk({ messages });
      if (!res || !res.ok) {
        setFailedCode((res && res.code) || 'error');
        setNote((res && res.message) || '请求失败，请稍后重试');
        return;
      }
      setSections(parseExplainReply(res.text || ''));
      setNote(res.message || '');
    } catch (e) {
      setFailedCode('error');
      setNote((e instanceof Error ? e.message : String(e)) || '请求失败');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  if (avail.kind !== 'yes') {
    return <AiUnavailableHint reason={avail} what="让模型解释一下" />;
  }
  return (
    <div className="ai-assist-explain" style={{ marginTop: 8, padding: 10, border: '1px solid var(--border)', borderRadius: 8 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button className="btn btn-ghost btn-sm" onClick={() => void ask()} disabled={busy}>
          {busy ? '请教模型中…' : '让模型解释一下'}
        </button>
        <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
          内容经脱敏后发出；结果仅供参考，不改动断言判定，也不会自动重试。
        </span>
      </div>
      {note && (
        <div style={{ fontSize: 12, marginTop: 6, color: failedCode ? 'var(--warn)' : 'var(--text-muted)' }}>
          {failedCode ? `[${failedCode}] ` : ''}{note}
        </div>
      )}
      {sections && <ExplainBody sections={sections} />}
    </div>
  );
}

export interface AiSuggestAssertionsProps {
  collection: string;
  request: { method: string; url: string };
  response: ApiResponseData | null;
  /** 勾选后由调用方写入断言编辑器（复用现有断言模型，不自动应用） */
  onApply: (rules: Array<Pick<AssertRule, 'op' | 'target' | 'value'>>) => void;
}

const KIND_LABEL: Record<string, string> = {
  status: '状态码',
  json: 'JSON 字段',
  'body-contains': '正文包含',
  header: '响应头',
  time: '耗时上限',
};

/** 场景 2：断言建议（响应示例旁；勾选后才写入，不勾一个字节都不写） */
export function AiSuggestAssertions({ collection, request, response, onApply }: AiSuggestAssertionsProps) {
  const avail = useAiAvailability();
  const [busy, setBusy] = useState(false);
  const [candidates, setCandidates] = useState<AssertionCandidate[]>([]);
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const [note, setNote] = useState('');
  const [jsonOk, setJsonOk] = useState(false);
  const busyRef = useRef(false);

  if (!guardCollection(collection)) return null;

  const ask = async () => {
    if (!response) return;
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setCandidates([]);
    setChecked(new Set());
    setNote('');
    try {
      // 响应体先过 forPaste 强制脱敏，再交给纯函数拼提示词
      const body = maskedText(response.body);
      const headers = maskedJson(response.headers);
      const messages = buildAssertionMessages({
        collection,
        method: request.method,
        url: maskedText(request.url).text,
        status: response.status,
        headers: headers.text,
        responseBody: body.text,
        ms: response.timeMs,
      });
      const res = await window.electronAPI.aiAsk({ messages });
      if (!res || !res.ok) {
        setNote((res && res.message) || '请求失败，请稍后重试');
        return;
      }
      const parsed = parseAssertionReply(res.text || '');
      setJsonOk(parsed.jsonOk);
      setCandidates(parsed.candidates);
      setNote([res.message].concat(parsed.warnings).filter(Boolean).join('；'));
    } catch (e) {
      setNote((e instanceof Error ? e.message : String(e)) || '请求失败');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const apply = () => {
    const picked = candidates.filter((_, i) => checked.has(i));
    if (!picked.length) {
      setNote('至少勾选一条候选断言，才会写入断言编辑器；一条都不勾时这里什么都不会改。');
      return;
    }
    onApply(picked.map(candidateToRule));
    setNote('已把勾选的 ' + picked.length + ' 条交给断言编辑器，确认后保存；本功能不会自动应用。');
  };

  if (avail.kind !== 'yes') {
    return <AiUnavailableHint reason={avail} what="生成断言建议" />;
  }
  return (
    <div className="ai-assist-assert" style={{ marginTop: 8, padding: 10, border: '1px solid var(--border)', borderRadius: 8 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button className="btn btn-ghost btn-sm" onClick={() => void ask()} disabled={busy || !response}>
          {busy ? '生成中…' : '生成断言建议'}
        </button>
        <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
          响应体脱敏后发出；只给候选，勾选后才写入断言编辑器，不自动应用。
        </span>
      </div>
      {note && <div style={{ fontSize: 12, marginTop: 6, color: 'var(--text-muted)' }}>{note}</div>}
      {candidates.length > 0 && (
        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
          {candidates.map((c, i) => (
            <label key={i} className="ai-cand-row" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12 }}>
              <input
                type="checkbox"
                checked={checked.has(i)}
                onChange={(e) => {
                  const next = new Set(checked);
                  if (e.target.checked) next.add(i);
                  else next.delete(i);
                  setChecked(next);
                }}
              />
              <span>
                <span className="pill" style={{ padding: '1px 6px', marginRight: 6 }}>{KIND_LABEL[c.kind] || c.kind}</span>
                {c.kind === 'json' ? c.path + ' = ' + c.expect : c.kind === 'header' ? c.path + ': ' + c.expect : c.expect}
                {c.reason ? <span style={{ color: 'var(--text-muted)' }}>（{c.reason}）</span> : null}
              </span>
            </label>
          ))}
          <button className="btn btn-secondary btn-sm" style={{ alignSelf: 'flex-start', marginTop: 4 }} onClick={apply}>
            写入勾选的断言
          </button>
        </div>
      )}
      {jsonOk && !candidates.length && !note && (
        <div style={{ fontSize: 12, marginTop: 6, color: 'var(--text-muted)' }}>模型没有给出可落地的候选断言。</div>
      )}
    </div>
  );
}
