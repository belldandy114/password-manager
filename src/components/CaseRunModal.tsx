import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CaseExecRecord, CaseExecStatus, CaseProgress, CasesExecGetResult, CasesExecUpdate, ParsedCase,
} from '../types';
import { Modal } from './Modal';
import { CaseProgressBar, progressText } from './CaseProgressBar';
import { useToast } from '../hooks/useToast';
import { useConfirm } from './confirm';
import { callIpc } from '../utils/ipc';
import { formatRecent } from '../utils/time';

interface Props {
  rel: string;
  name: string;
  onClose: () => void;
}

const EMPTY_PROGRESS: CaseProgress = { total: 0, passed: 0, failed: 0, blocked: 0, untested: 0 };

export const STATUS_LABEL: Record<CaseExecStatus, string> = {
  untested: '未执行',
  passed: '通过',
  failed: '不通过',
  blocked: '受阻',
};
export const STATUS_GLYPH: Record<CaseExecStatus, string> = {
  untested: '',
  passed: '✓',
  failed: '✗',
  blocked: '!',
};
const MARK_BUTTONS: { key: CaseExecStatus; label: string; glyph: string }[] = [
  { key: 'passed', label: '通过', glyph: '✓' },
  { key: 'failed', label: '不通过', glyph: '✗' },
  { key: 'blocked', label: '受阻', glyph: '!' },
  { key: 'untested', label: '重置为未执行', glyph: '↺' },
];

const FORMAT_SAMPLE = [
  '#### [高风险] [功能] 有效手机号登录',
  '',
  '- 前置：',
  '  - 1.手机号已注册',
  '- 操作：',
  '  - 1.输入手机号和验证码并提交',
  '- 预期：',
  '  - 1.UI：进入首页',
  '  - 2.API：返回200',
  '  - 判失败=仍停留在登录页',
].join('\n');

/** 一条用例的某个章节；无内容也保留标题，让三链结构一眼可见 */
export function RunSection({ title, items, ordered }: { title: string; items: string[]; ordered?: boolean }) {
  return (
    <section className="case-run-sec">
      <h4 className="case-run-sec-title">{title}</h4>
      {items.length === 0 ? (
        <div className="case-run-sec-empty">（无）</div>
      ) : ordered ? (
        <ol className="case-run-items">
          {items.map((it, i) => <li key={i}>{it}</li>)}
        </ol>
      ) : (
        <ul className="case-run-items">
          {items.map((it, i) => <li key={i}>{it}</li>)}
        </ul>
      )}
    </section>
  );
}

/**
 * Markdown 用例执行弹窗：左侧用例清单、右侧用例详情与状态按钮。
 * 每次标记立即写盘；标记为通过/不通过/受阻后自动跳到下一条（最后一条不动，不会循环）。
 * 关闭时由父页面刷新列表进度。
 */
export function CaseRunModal({ rel, name, onClose }: Props) {
  const { addToast } = useToast();
  const { ask, confirmNode } = useConfirm();
  const [cases, setCases] = useState<ParsedCase[]>([]);
  const [statuses, setStatuses] = useState<Record<string, CaseExecRecord>>({});
  const [progress, setProgress] = useState<CaseProgress>(EMPTY_PROGRESS);
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setErr('');
    const r = await callIpc<CasesExecGetResult>(() => window.electronAPI.casesExecGet(rel));
    setLoading(false);
    if (!r.ok || !r.data) {
      setErr(r.ok ? '读取用例失败' : r.error);
      return;
    }
    const d = r.data;
    const list = Array.isArray(d.cases) ? d.cases : [];
    setCases(list);
    setStatuses(d.statuses || {});
    setProgress(d.progress || EMPTY_PROGRESS);
    setSelectedId(prev => (prev && list.some(c => c.id === prev) ? prev : (list[0]?.id || '')));
  }, [rel]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setSelectedId(''); }, [rel]);

  // 选中项滚动到可见区域（自动跳到下一条时清单变长也不会看不到当前项）
  useEffect(() => {
    if (!selectedId) return;
    const el = listRef.current?.querySelector('.case-run-item.is-sel');
    const scroll = (el as HTMLElement | null)?.scrollIntoView;
    if (typeof scroll === 'function') scroll.call(el, { block: 'nearest' });
  }, [selectedId]);

  const curIndex = cases.findIndex(c => c.id === selectedId);
  const cur = curIndex >= 0 ? cases[curIndex] : (cases[0] || null);
  const activeIndex = cur ? cases.findIndex(c => c.id === cur.id) : -1;
  const curStatus: CaseExecStatus = cur ? (statuses[cur.id]?.status || 'untested') : 'untested';
  const curRec = cur ? statuses[cur.id] : undefined;
  const rate = progress.total > 0 ? Math.round((progress.passed / progress.total) * 100) : 0;
  const hasPrev = activeIndex > 0;
  const hasNext = activeIndex >= 0 && activeIndex < cases.length - 1;

  const mark = async (caseId: string, status: CaseExecStatus) => {
    if (busy) return;
    setBusy(true);
    const r = await callIpc<CasesExecUpdate>(() => window.electronAPI.casesExecSet(rel, caseId, status));
    setBusy(false);
    if (!r.ok || !r.data) {
      addToast(`保存失败：${r.ok ? '没有返回数据' : r.error}`, 'error');
      return;
    }
    setStatuses(r.data.statuses || {});
    setProgress(r.data.progress || EMPTY_PROGRESS);
    // 标记已执行状态后自动跳转到下一条；重置为未执行、或已是最后一条时不跳
    if (status !== 'untested') {
      const idx = cases.findIndex(c => c.id === caseId);
      if (idx >= 0 && idx + 1 < cases.length) setSelectedId(cases[idx + 1].id);
    }
  };

  const askReset = () => {
    ask({
      title: '重置本文件进度',
      message: `确定清空「${name}」里已标记的通过 / 不通过 / 受阻？所有用例会回到未执行。`,
      confirmText: '重置',
      danger: true,
      onOk: async () => {
        setBusy(true);
        const r = await callIpc<CasesExecUpdate>(() => window.electronAPI.casesExecReset(rel));
        setBusy(false);
        if (!r.ok || !r.data) {
          addToast(`重置失败：${r.ok ? '没有返回数据' : r.error}`, 'error');
          return;
        }
        setStatuses(r.data.statuses || {});
        setProgress(r.data.progress || EMPTY_PROGRESS);
        addToast('已重置为未执行', 'success');
      },
    });
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={`执行用例 · ${name}`}
      closeOnOverlay={false}
      className="case-run-modal"
      footer={
        <>
          <button className="btn btn-secondary" onClick={askReset} disabled={loading || busy || !progress.total}>
            重置本文件
          </button>
          <button className="btn btn-secondary" onClick={() => void load()} disabled={loading || busy}>
            重新解析
          </button>
          <button className="btn btn-primary" onClick={onClose}>关闭</button>
        </>
      }
    >
      {loading ? (
        <div className="tbl-empty">读取用例…</div>
      ) : err ? (
        <div className="case-run-err">
          <div className="pill pill-bad">{err}</div>
          <button className="btn btn-secondary btn-sm" onClick={() => void load()}>重试</button>
        </div>
      ) : (
        <>
          <div className="case-run-summary">
            <div className="case-run-summary-top">
              <span className="case-run-total">共 <b>{progress.total}</b> 条用例</span>
              <span className="case-run-count-rate">通过率 {rate}%</span>
            </div>
            <CaseProgressBar progress={progress} />
            <div className="case-run-counts" title={progressText(progress)}>
              <span className="case-run-pill is-passed">通过 {progress.passed}</span>
              <span className="case-run-pill is-failed">不通过 {progress.failed}</span>
              <span className="case-run-pill is-blocked">受阻 {progress.blocked}</span>
              <span className="case-run-pill is-untested">未执行 {progress.untested}</span>
              {progress.total > 0 && progress.untested === 0 && (
                <span className="case-run-pill is-all">全部已执行</span>
              )}
            </div>
          </div>

          {cases.length === 0 || !cur ? (
            <div className="case-run-empty">
              <p className="case-run-empty-title">这个文件里没有识别到可执行的用例</p>
              <p className="text-sm text-muted">
                支持 Markdown：XMind 导入的 Markdown（带标签的标题，下面挂「- 前置： / - 操作： / - 预期：」），
                或手写的「[标签][标签]名称」加「前置条件 / 操作步骤 / 预期结果」；
                也支持 XMind 文件：用例主题下挂「前置条件 / 操作步骤 / 预期结果」分支。改好文件后点「重新解析」。
              </p>
              <pre className="case-run-sample">{FORMAT_SAMPLE}</pre>
            </div>
          ) : (
            <div className="case-run-body">
              <div className="case-run-list" role="listbox" aria-label="用例列表" ref={listRef}>
                {cases.map((c, i) => {
                  const st: CaseExecStatus = statuses[c.id]?.status || 'untested';
                  const sel = c.id === cur.id;
                  return (
                    <button
                      key={c.id}
                      type="button"
                      role="option"
                      aria-selected={sel}
                      className={`case-run-item${sel ? ' is-sel' : ''} is-${st}`}
                      onClick={() => setSelectedId(c.id)}
                    >
                      <span className={`case-run-dot is-${st}`} aria-hidden="true">{STATUS_GLYPH[st]}</span>
                      <span className="case-run-item-main">
                        <span className="case-run-item-title">
                          <em className="case-run-idx">{i + 1}</em>{c.title}
                        </span>
                        {c.tags.length > 0 && (
                          <span className="case-run-tags">
                            {c.tags.map((t, k) => <span key={`${t}-${k}`} className="case-run-tag">{t}</span>)}
                          </span>
                        )}
                      </span>
                      <span className={`case-run-item-state is-${st}`}>{STATUS_LABEL[st]}</span>
                    </button>
                  );
                })}
              </div>

              <div className="case-run-detail">
                <div className="case-run-detail-scroll">
                  <div className="case-run-detail-head">
                    <div className="case-run-kicker">第 {activeIndex + 1} / {cases.length} 条</div>
                    <h3 className="case-run-title">{cur.title}</h3>
                    {cur.tags.length > 0 && (
                      <div className="case-run-tags">
                        {cur.tags.map((t, k) => <span key={`${t}-${k}`} className="case-run-tag">{t}</span>)}
                      </div>
                    )}
                  </div>
                  <div className="case-run-sections">
                    <RunSection title="前置条件" items={cur.precondition} />
                    <RunSection title="操作步骤" items={cur.steps} ordered />
                    <RunSection title="预期结果" items={cur.expected} ordered />
                  </div>
                </div>

                <div className="case-run-ops">
                  <div className="case-run-actions-btns" role="group" aria-label="标记执行结果">
                    {MARK_BUTTONS.map(b => (
                      <button
                        key={b.key}
                        type="button"
                        className={`btn btn-sm case-run-mark is-${b.key}${curStatus === b.key ? ' is-on' : ''}`}
                        aria-pressed={curStatus === b.key}
                        disabled={busy}
                        onClick={() => void mark(cur.id, b.key)}
                      >
                        <span className="case-run-mark-glyph" aria-hidden="true">{b.glyph}</span>{b.label}
                      </button>
                    ))}
                  </div>
                  <div className="case-run-ops-foot">
                    <span className="case-run-last text-sm text-muted">
                      {curRec?.at ? `上次标记：${formatRecent(curRec.at)}` : '尚未执行'}
                    </span>
                    <div className="case-run-nav">
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        disabled={!hasPrev || busy}
                        onClick={() => hasPrev && setSelectedId(cases[activeIndex - 1].id)}
                      >
                        上一条
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        disabled={!hasNext || busy}
                        onClick={() => hasNext && setSelectedId(cases[activeIndex + 1].id)}
                      >
                        下一条
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </>
      )}
      {confirmNode}
    </Modal>
  );
}
