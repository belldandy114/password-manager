import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ApiRequest, ApiResponseData, ApiEnv, ApiHistoryItem, ApiJarCookie, AssertRule, SchemaDiff, ApiSnapshot, ApiExtractRule, WsEvent } from '../types';
import { useCollection } from '../hooks/useCollection';
import { useStore } from '../store/useStore';
import { Page, PageHead, Panel, Empty, IconBtn, Icons, Pill , SearchBox, CodeBlock } from '../components/ui';
import { Modal } from '../components/Modal';
import { formatRecent, localDay } from '../utils/time';
import { runAssertions, hasAssertions, migrateAssertions, toAssertions, makeRule, ASSERT_OPS, type AssertResult } from '../utils/apiAssert';
import { schemaFromBody, diffSchema, isSameStructure } from '../utils/apiSchema';
import { codegenFromBody } from '../utils/apiCodegen';
import { useConfirm } from '../components/confirm';
import { useToast } from '../hooks/useToast';
import { parseCurl, buildCurl } from '../utils/curl';
import { parsePostmanCollection, mergeRequests, type PostmanImportResult, type MergeStrategy } from '../utils/collectionImport';
import { filterHistory, groupByDay, matchesQuery } from '../utils/apiHistory';
import { callIpc } from '../utils/ipc';
import { responseSaveTarget } from '../utils/apiResponse';
import { ShareForModelButton } from '../components/ShareForModelButton';
// F2：两个 AI 场景（失败解释 / 断言建议），只读、不自动应用；按钮在文件内两处落点
import { AiExplainFailure, AiSuggestAssertions } from '../utils/ai/AiAssist';
import { flattenJsonPaths, upsertVariable } from '../../electron/json-paths';
import { applyVars, readJsonPath, mergeVarPool } from '../utils/apiVars';
import { prettyRaw } from '../utils/prettyRaw';
import { runRequests, withCookies, type RunStep } from '../utils/apiRunner';
import {
  REGRESSION_INTERVALS, summarizeRun, compareRuns, pruneRuns, latestRunOf,
  diffAlerts, DIFF_LABEL, type RegressionSet, type RegressionRun, type StepDiff,
} from '../utils/regression';
import { REGRESSION_RAN_EVENT } from '../hooks/useRegressionScheduler';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'];

/** 请求体的发送方式：决定 Content-Type 与正文如何编码 */
const BODY_TYPES: { v: NonNullable<ApiRequest['bodyType']>; label: string; ph: string; hint: string }[] = [
  { v: 'json', label: 'JSON', ph: '{\n  "name": "test"\n}', hint: '原样发送，自动带 Content-Type: application/json（自己写了请求头就不覆盖）' },
  { v: 'form', label: '表单', ph: 'name=test\npage=1', hint: '每行 key=value，编码成 application/x-www-form-urlencoded' },
  { v: 'multipart', label: '文件', ph: 'file=@C:\\Users\\a\\test.png\ndesc=说明', hint: '每行 key=value；值以 @ 开头表示上传本地文件，其余当普通字段' },
  { v: 'raw', label: '原文', ph: '<user><name>test</name></user>', hint: '原样发送正文，Content-Type 在下面自己填（如 text/xml、text/plain）' },
  { v: 'none', label: '无', ph: '', hint: '不发送请求体' },
];

const emptyReq = (): ApiRequest => ({
  id: '', name: '', method: 'GET', url: '', headers: '', body: '', variables: '',
  cookies: '', assertions: {}, bodyType: 'json', rawContentType: '',
  updatedAt: new Date().toISOString(),
});

/** 旧数据的 cookies 合并进 headers（Cookie 现在统一写在请求头里） */function migrateReq(r: ApiRequest): ApiRequest {
  if (!r.cookies) return { ...r, bodyType: r.bodyType || 'json' };
  const merged = withCookies(r.headers || '', r.cookies);
  return { ...r, headers: merged, cookies: '', bodyType: r.bodyType || 'json' };
}

/** 把 {{var}} 替换成变量表里的值（实现见 utils/apiVars，批量运行共用同一份规则） */

/* ---------------- 每行一个的 key/value 编辑器 ---------------- */

export interface KvRow { k: string; v: string }

function parseKv(text: string, sep: ':' | '='): KvRow[] {
  return String(text || '')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(line => {
      const i = line.search(sep === ':' ? /:/ : /=/);
      if (i < 0) return { k: line, v: '' };
      return { k: line.slice(0, i).trim(), v: line.slice(i + 1).trim() };
    });
}

function serializeKv(rows: KvRow[], sep: ':' | '='): string {
  return rows
    .filter(r => r.k.trim() || r.v.trim())
    .map(r => `${r.k.trim()}${sep === ':' ? ': ' : '='}${r.v.trim()}`)
    .join('\n');
}

/** 一行一个输入框：key ｜ value ｜ 删除；末尾常留一个空行用于新增 */
function KvEditor({
  value, onChange, keyPlaceholder, valuePlaceholder, sep,
}: {
  value: string;
  onChange: (next: string) => void;
  keyPlaceholder: string;
  valuePlaceholder: string;
  sep: ':' | '=';
}) {
  const [rows, setRows] = useState<KvRow[]>(() => [...parseKv(value, sep), { k: '', v: '' }]);

  // 切换到另一条已保存请求时，外部值变化 → 重建行
  useEffect(() => {
    if (String(value || '') !== serializeKv(rows, sep)) {
      setRows([...parseKv(value, sep), { k: '', v: '' }]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const commit = (next: KvRow[]) => {
    const list = next.slice();
    const last = list[list.length - 1];
    if (!last || last.k.trim() || last.v.trim()) list.push({ k: '', v: '' });
    setRows(list);
    onChange(serializeKv(list, sep));
  };

  const setCell = (i: number, patch: Partial<KvRow>) => {
    const next = rows.map((r, idx) => (idx === i ? { ...r, ...patch } : r));
    commit(next);
  };

  const filled = rows.filter(r => r.k.trim() || r.v.trim()).length;

  return (
    <div className="kv-rows">
      {rows.map((r, i) => (
        <div className="kv-row" key={i}>
          <input
            value={r.k}
            onChange={e => setCell(i, { k: e.target.value })}
            placeholder={keyPlaceholder}
            spellCheck={false}
          />
          <span className="kv-sep">{sep}</span>
          <input
            value={r.v}
            onChange={e => setCell(i, { v: e.target.value })}
            placeholder={valuePlaceholder}
            spellCheck={false}
          />
          <button
            type="button"
            className="ibtn"
            title="删除这一行"
            aria-label="删除这一行"
            disabled={i === rows.length - 1 && !r.k && !r.v}
            onClick={() => commit(rows.filter((_, idx) => idx !== i))}
          >
            <Icons.close size={12} />
          </button>
        </div>
      ))}
      <div className="kv-rows-foot">
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => commit([...rows, { k: '', v: '' }])}>
          <Icons.plus size={12} /> 添加一行
        </button>
        <span className="text-sm text-muted">{filled} 条</span>
      </div>
    </div>
  );
}

// 「从命令面板打开某条请求」的去重时间戳（模块级：跨挂载有效）
let lastApiOpenAt = 0;

/** WS/SSE 收到的文本：能当 JSON 解析就美化，否则原样（截断到 4000 字，避免一帧撑爆日志） */
function prettyWsData(raw: string): string {
  const text = String(raw ?? '');
  const clipped = text.length > 4000 ? `${text.slice(0, 4000)}…（共 ${text.length} 字）` : text;
  const t = clipped.trim();
  if (!t.startsWith('{') && !t.startsWith('[')) return clipped;
  return prettyRaw(clipped);
}

export function ApiClient() {
  // 响应 → 工具箱联动（JSON 转化 / 结构对比 / YAML）
  const openToolboxTool = useStore(s => s.openToolboxTool);
  const cmdSignal = useStore(s => s.cmdSignal);
  const { items, save } = useCollection<ApiRequest>('apiRequests');
  const { items: envs, save: saveEnvs } = useCollection<ApiEnv>('apiEnvs');
  const { items: history, save: saveHistory } = useCollection<ApiHistoryItem>('apiHistory');
  const [req, setReq] = useState<ApiRequest>(emptyReq);
  const { ask, confirmNode } = useConfirm();
  // cURL 互转：粘贴导入 / 一键复制
  const [curlOpen, setCurlOpen] = useState(false);
  const [curlText, setCurlText] = useState('');
  const [curlError, setCurlError] = useState('');
  const [curlCopied, setCurlCopied] = useState(false);
  const [sideTab, setSideTab] = useState<'saved' | 'history'>('saved');
  /** 名称编辑草稿：输入中不回写，失焦/回车才落库，避免每敲一个字都写 vault */
  /** 名称弹窗：保存 / 改名共用（只有这里能写名称） */
  const [nameDlg, setNameDlg] = useState<{ open: boolean; mode: 'save' | 'rename'; id?: string; value: string }>({ open: false, mode: 'save', value: '' });
  // 侧栏搜索：历史/已保存共用同一个关键字（切换页签时保留，方便对照）
  const [sideQuery, setSideQuery] = useState('');
  // 已保存列表按「分组」折叠（分组来自 Postman/Apifox 导入的文件夹）
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(localStorage.getItem('pm.api.collapsedGroups') || '[]') as string[]); } catch { return new Set(); }
  });
  const [activeEnvId, setActiveEnvId] = useState('');
  const [envOpen, setEnvOpen] = useState(false);
  const [envDraft, setEnvDraft] = useState<ApiEnv | null>(null);
  const [response, setResponse] = useState<ApiResponseData | null>(null);
  const [error, setError] = useState('');
  /** 页面级提示改用全局 toast（右上浮层、3 秒自动消失、点一下可提前关） */
  const { addToast } = useToast();
  const flashNotice = useCallback((msg: string, type: 'success' | 'error' | 'info' = 'success') => addToast(msg, type), [addToast]);
  const [sending, setSending] = useState(false);
  // 请求头经常一大屏（从 cURL 导入 15 行很常见），默认展开但可折叠
  const [headersOpen, setHeadersOpen] = useState(true);
  // cURL 导入预览：先看清「解析成了什么」再填入，避免上次那种「一坨原文/带 ^」直接进编辑器
  // 从响应提取字段：选字段 → 起变量名 → 写进变量表
  const [pickOpen, setPickOpen] = useState(false);
  const [pickQuery, setPickQuery] = useState('');
  const [pickTarget, setPickTarget] = useState<{ path: string; name: string; value: string } | null>(null);
  const [pickVarName, setPickVarName] = useState('');
  const [curlPreview, setCurlPreview] = useState<{
    method: string; url: string; headers: string; body: string; bodyType: string;
    rawContentType: string; warnings: string[];
  } | null>(null);
  // 从 Postman / Apifox 导入集合（v2.1 格式，文件夹保留成分组）
  const [impOpen, setImpOpen] = useState(false);
  const [impText, setImpText] = useState('');
  const [impErr, setImpErr] = useState('');
  const [impFile, setImpFile] = useState('');
  const [impPreview, setImpPreview] = useState<PostmanImportResult | null>(null);
  const [impStrategy, setImpStrategy] = useState<MergeStrategy>('skip');
  const [impAsEnv, setImpAsEnv] = useState(true);
  const [impBusy, setImpBusy] = useState(false);
  const headerLineCount = String(req.headers || '').split('\n').filter(l => l.trim()).length;
  const [showVars, setShowVars] = useState(false);
  const [respTab, setRespTab] = useState<'body' | 'headers' | 'ts' | 'md'>('body');
  // 每次发送完成都回到「Body」，快照/类型/表格需要用户自己点
  // 会话保持：把响应 Set-Cookie 收进主进程内存 Cookie 罐，后续请求自动补 Cookie 头
  const [autoSession, setAutoSession] = useState(() => {
    try { return localStorage.getItem('pm.api.autosession') !== '0'; } catch { return true; }
  });
  const [jar, setJar] = useState<ApiJarCookie[]>([]);
  /** 与已存快照的结构差异（有快照才会算） */
  const [schemaDiff, setSchemaDiff] = useState<SchemaDiff | null>(null);
  /** 当前快照（存一次就一直可重新比对，换请求/重发都不丢） */
  const [snap, setSnap] = useState<typeof req.snapshot | null>(req.snapshot || null);
  // 断言结果 / 断言编辑区展开
  const [assertResults, setAssertResults] = useState<AssertResult[]>([]);
  const [showAssert, setShowAssert] = useState(false);
  // 批量运行
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchRows, setBatchRows] = useState<RunStep[]>([]);
  const [batchStartedAt, setBatchStartedAt] = useState(0);
  const [batchFinishedAt, setBatchFinishedAt] = useState(0);

  // ---- 接口回归（回归集 + 与上次比对；定时由 App 层调度器负责） ----
  const regSets = useCollection<RegressionSet>('regressionSets');
  const regRuns = useCollection<RegressionRun>('regressionRuns');
  const [regOpen, setRegOpen] = useState(false);
  const [regNewName, setRegNewName] = useState('');
  const [regNewInterval, setRegNewInterval] = useState(30);
  const [regBusyId, setRegBusyId] = useState('');
  /** 本次批量运行对应的基线（上次结果），用于逐条比对 */
  const [baseline, setBaseline] = useState<RunStep[] | null>(null);
  const [diffs, setDiffs] = useState<StepDiff[] | null>(null);
  /** 本次结果来自哪个回归集（null = 临时批量运行） */
  const [resultSet, setResultSet] = useState<{ id: string; name: string } | null>(null);

  // 定时器在别处跑完后会广播，页面跟着刷新「上次运行 / 通过数」
  const reloadRegSets = regSets.reload;
  const reloadRegRuns = regRuns.reload;
  useEffect(() => {
    const onRan = () => { void reloadRegSets(); void reloadRegRuns(); };
    window.addEventListener(REGRESSION_RAN_EVENT, onRan);
    return () => window.removeEventListener(REGRESSION_RAN_EVENT, onRan);
  }, [reloadRegSets, reloadRegRuns]);

  const prettyBody = useMemo(() => (response ? prettyRaw(response.body) : ''), [response]);
  // F4：响应 + 请求摘要的脱敏外发数据（只传摘要对象，经 forRecord 按名/按值打码后再给外部模型）
  const shareSource = useMemo(() => ({
    kind: 'record' as const,
    collection: 'apiHistory',
    data: response ? {
      request: { method: req.method, url: req.url, headers: req.headers, body: req.body },
      response: { status: response.status, statusText: response.statusText, headers: response.headers, body: response.body },
    } : null,
  }), [response, req.method, req.url, req.headers, req.body]);

  // 响应体 → TS 接口 / Markdown 表格（只在切到对应页签时用得上，但算一次就够）
  const codegen = useMemo(() => (response ? codegenFromBody(response.body) : null), [response]);

  // 命令面板深链：「请求 xxx」→ 跳到这里并把这请求填进编辑器。
  // 模块级时间戳去重：页面重新挂载不会把同一条命令再执行一次。
  // 名称弹窗：Esc 关闭、点遮罩关闭
  useEffect(() => {
    if (!nameDlg.open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setNameDlg({ open: false, mode: 'save', value: '' }); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [nameDlg.open]);

  // 点击空白处自动收起「更多」菜单
  useEffect(() => {
    const onDocDown = (e: MouseEvent) => {
      document.querySelectorAll<HTMLDetailsElement>('details.api-more[open]').forEach((d) => {
        if (!d.contains(e.target as Node)) d.open = false;
      });
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, []);

  useEffect(() => {
    const kind = String(cmdSignal?.kind || '');
    if (!cmdSignal || cmdSignal.at === lastApiOpenAt) return;
    // 命令面板深链：api:open:<已保存请求 id> / api:history:<历史记录 id>
    if (kind.startsWith('api:history:')) {
      lastApiOpenAt = cmdSignal.at;
      const hid = kind.slice('api:history:'.length);
      const h = history.find(x => x.id === hid);
      if (!h) return;
      // 历史只存了方法/地址/状态，没有请求体与请求头，所以填进去的是「骨架」，
      // 用户点「发送」前能看清要重发的是什么。
      setReq({ ...emptyReq(), method: h.method || 'GET', url: h.url || '', name: h.name || '' });
      setSideTab('history');
      setResponse(null);
      setSchemaDiff(null);
      setError('');
      return;
    }
    if (!kind.startsWith('api:open:')) return;
    lastApiOpenAt = cmdSignal.at;
    const id = kind.slice('api:open:'.length);
    const hit = items.find(i => i.id === id);
    if (!hit) return;
    setReq(migrateReq(hit));
    setSideTab('saved');
    setResponse(null);
    setSchemaDiff(null);
    setError('');
  }, [cmdSignal, items, history]);

  /**
   * 测试数据子应用「填入接口调试」：把生成的值写进请求体。
   *
   * 统一写成 JSON 数组（bodyType 也切到 json）：生成器产出的是同构的一批值，
   * 数组是最能直接拿去测分页/批量接口的形态；只有一条时退化成单个字符串，
   * 免得用户还要自己去掉方括号。
   */
  const apiBodySeed = useStore(s => s.apiBodySeed);
  const consumeApiBodySeed = useStore(s => s.consumeApiBodySeed);
  useEffect(() => {
    if (!apiBodySeed || !apiBodySeed.values.length) return;
    const values = apiBodySeed.values;
    const body = values.length === 1 ? JSON.stringify(values[0], null, 2) : JSON.stringify(values, null, 2);
    // GET / HEAD 不渲染请求体输入框，填了也看不见 —— 顺手换成 POST，
    // 否则用户点完「填入接口调试」会觉得什么都没发生。
    setReq(prev => ({
      ...prev,
      body,
      bodyType: 'json',
      method: ['GET', 'HEAD'].includes(prev.method) ? 'POST' : prev.method,
    }));
    consumeApiBodySeed();
    flashNotice(`已填入 ${values.length} 条生成数据（JSON）`);
  }, [apiBodySeed, consumeApiBodySeed, flashNotice]);

  // 命令面板里粘贴一段 JSON → 原样填进请求体（不再 JSON.stringify，否则会被转义成字符串）
  const apiBodyText = useStore(s => s.apiBodyText);
  const consumeApiBodyText = useStore(s => s.consumeApiBodyText);
  useEffect(() => {
    if (!apiBodyText || !apiBodyText.text.trim()) return;
    const text = apiBodyText.text;
    setReq(prev => ({
      ...prev,
      body: text,
      bodyType: 'json',
      method: ['GET', 'HEAD'].includes(prev.method) ? 'POST' : prev.method,
    }));
    consumeApiBodyText();
    flashNotice('已把粘贴的 JSON 填进请求体');
  }, [apiBodyText, consumeApiBodyText, flashNotice]);

  /* ---------------- WebSocket / SSE 长连接（1.23.0） ----------------
   * 和 HTTP 请求共用同一个地址栏：切到 WS/SSE 后「发送」变成「连接」。
   * 事件由主进程通过 ws:event 推回来，这里只按连接 id 过滤后追加到日志。
   */
  const [proto, setProto] = useState<'http' | 'ws' | 'sse'>('http');
  const [wsId, setWsId] = useState('');
  const [wsEvents, setWsEvents] = useState<WsEvent[]>([]);
  const [wsInput, setWsInput] = useState('');
  const [wsBusy, setWsBusy] = useState(false);
  /** 连接是否还活着：收到 close/error 就置 false，按钮文案跟着变 */
  const [wsOpen, setWsOpen] = useState(false);
  const wsIdRef = useRef('');
  wsIdRef.current = wsId;

  // 订阅主进程推来的事件。只留最近 500 条：长连接跑久了日志会无限涨。
  useEffect(() => {
    const off = window.electronAPI.onWsEvent((ev) => {
      if (!ev || ev.id !== wsIdRef.current) return;
      setWsEvents(prev => {
        const next = [...prev, ev];
        return next.length > 500 ? next.slice(next.length - 500) : next;
      });
      if (ev.type === 'close' || ev.type === 'error') setWsOpen(false);
      if (ev.type === 'open') setWsOpen(true);
    });
    return off;
  }, []);

  // 切协议时断开旧连接：留着一条看不见的长连接比断掉更危险
  const switchProto = (next: 'http' | 'ws' | 'sse') => {
    if (next === proto) return;
    if (wsId) { void window.electronAPI.wsClose({ id: wsId }); }
    setWsId(''); setWsOpen(false); setWsEvents([]); setWsInput('');
    setProto(next);
  };

  const wsConnect = async () => {
    if (!req.url.trim()) { setError('请输入地址'); return; }
    setError('');
    setWsBusy(true);
    setWsEvents([]);
    const url = applyVars(req.url, req.variables || '');
    const headers = withCookies(applyVars(req.headers, req.variables || ''), req.cookies);
    const res = proto === 'ws'
      ? await window.electronAPI.wsConnect({ url, headers })
      : await window.electronAPI.sseConnect({ url, headers });
    setWsBusy(false);
    if (res.success && res.data) {
      setWsId(res.data.id);
      setWsOpen(true);
      flashNotice(proto === 'ws' ? 'WebSocket 已连接' : 'SSE 已连接');
    } else {
      setError(res.error || '连接失败');
    }
  };

  const wsDisconnect = async () => {
    if (!wsId) return;
    await window.electronAPI.wsClose({ id: wsId });
    setWsOpen(false);
  };

  const wsSendMsg = async () => {
    if (!wsId || !wsInput.trim()) return;
    const text = wsInput;
    const res = await window.electronAPI.wsSend({ id: wsId, data: text });
    if (!res.success) { setError(res.error || '发送失败'); return; }
    setWsInput('');
    // 自己发出去的消息也进日志，否则只有回包看不出对话关系
    setWsEvents(prev => [...prev, { id: wsId, type: 'message' as const, data: text, at: new Date().toISOString() }].slice(-500));
  };

  /** 侧栏「已保存」按关键字过滤（历史在渲染处用 filterHistory，逻辑同源） */
  const savedFiltered = useMemo(
    () => (sideQuery.trim() ? items.filter(i => matchesQuery(sideQuery, i.name, i.url, i.method)) : items),
    [items, sideQuery],
  );

  /* ---------------- 已保存列表分组（导入的集合会带 group） ---------------- */

  /** 分组 → 请求；有分组的按名称排，未分组固定放最后 */
  const savedGroups = useMemo(() => {
    const map = new Map<string, ApiRequest[]>();
    for (const it of savedFiltered) {
      const g = it.group || '';
      const arr = map.get(g);
      if (arr) arr.push(it); else map.set(g, [it]);
    }
    const keys = [...map.keys()].sort((a, b) => {
      if (!a) return 1;
      if (!b) return -1;
      return a.localeCompare(b, 'zh');
    });
    return keys.map(k => [k, map.get(k) as ApiRequest[]] as [string, ApiRequest[]]);
  }, [savedFiltered]);

  /** 只有真的存在分组时才渲染分组头，纯手工保存的请求看起来和以前一样 */
  const groupHeadersVisible = savedGroups.some(([g]) => g !== '');

  const toggleSavedGroup = (g: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g); else next.add(g);
      try { localStorage.setItem('pm.api.collapsedGroups', JSON.stringify([...next])); } catch { /* ignore */ }
      return next;
    });
  };

  /** 搜索时强制展开：否则「搜到了但在折叠的分组里」看起来像没结果 */
  const isGroupCollapsed = (g: string) => !sideQuery.trim() && collapsedGroups.has(g);

  /** 选环境：把环境变量合并进变量表（同名覆盖） */
  const applyEnv = (id: string) => {
    setActiveEnvId(id);
    const env = envs.find(e => e.id === id);
    if (!env) return;
    const map = new Map<string, string>();
    parseKv(req.variables || '', '=').forEach(r => { if (r.k) map.set(r.k, r.v); });
    parseKv(env.vars || '', '=').forEach(r => { if (r.k) map.set(r.k, r.v); });
    setReq({ ...req, variables: [...map].map(([k, v]) => `${k}=${v}`).join('\n') });
  };

  /** 当前响应里可提取的叶子字段（只在需要时算） */
  const jsonLeaves = useMemo(() => {
    if (!response) return [];
    try {
      return flattenJsonPaths(JSON.parse(response.body));
    } catch {
      return [];
    }
  }, [response]);

  const pickFiltered = useMemo(() => {
    const q = pickQuery.trim().toLowerCase();
    if (!q) return jsonLeaves.slice(0, 60);
    return jsonLeaves.filter(l => l.path.toLowerCase().includes(q)).slice(0, 120);
  }, [jsonLeaves, pickQuery]);

  /** 把选中的字段值写成 {{变量}} 并追加到变量表 */
  const savePickedVariable = () => {
    if (!pickTarget) return;
    const name = pickVarName.trim() || pickTarget.name;
    setReq(prev => ({ ...prev, variables: upsertVariable(prev.variables || '', name, pickTarget.value) }));
    flashNotice(`已存变量 {{${name}}}，可在地址/请求头/请求体里引用`);
    setPickOpen(false);
    setPickTarget(null);
    setPickVarName('');
  };

  const saveEnv = async () => {
    if (!envDraft || !envDraft.name.trim()) return;
    const entry: ApiEnv = {
      ...envDraft,
      id: envDraft.id || `env-${Date.now().toString(36)}`,
      name: envDraft.name.trim(),
      updatedAt: new Date().toISOString(),
    };
    const next = envs.some(e => e.id === entry.id)
      ? envs.map(e => (e.id === entry.id ? entry : e))
      : [...envs, entry];
    await saveEnvs(next);
    setEnvOpen(false);
    setEnvDraft(null);
    if (!activeEnvId) setActiveEnvId(entry.id);
  };

  const removeEnv = async (id: string) => {
    await saveEnvs(envs.filter(e => e.id !== id));
    if (activeEnvId === id) setActiveEnvId('');
  };

  const pushHistory = async (method: string, url: string, status: number, timeMs: number, reqName?: string) => {
    const entry: ApiHistoryItem = {
      id: `h-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      method, url, status, timeMs, at: new Date().toISOString(),
      name: reqName || undefined,
    };
    await saveHistory([entry, ...history].slice(0, 50));
  };

  const removeHistory = async (id: string) => {
    await saveHistory(history.filter(h => h.id !== id));
  };

  const clearHistory = async () => {
    await saveHistory([]);
  };

  /** 请求头里补一行 Cookie（Cookie 已并入请求头，不再单独一个字段） */
  const addCookieRow = () => {
    if (/^cookie\s*:/im.test(req.headers || '')) return;
    const base = String(req.headers || '').replace(/\n+$/, '');
    setReq({ ...req, headers: `${base ? `${base}\n` : ''}Cookie: ` });
  };

  /**
   * multipart 选文件。
   *
   * 优先「补上」而不是「再加一行」：从 cURL 导入的 multipart 里文件字段只有占位值
   * （`files=@4mb.jpg`，本地根本没这个文件）。以前这里无脑 append 一行 `file=@绝对路径`，
   * 结果占位行还在 → 发送时报「上传文件不存在：4mb.jpg」，用户看到两行也不知道该删哪个。
   */
  const pickUploadFile = async () => {
    const res = await window.electronAPI.pickFile('选择要上传的文件');
    if (!res.success || !res.data) return;
    const picked = res.data.file;
    const lines = String(req.body || '').split('\n').filter((l) => l.trim());
    // 找第一个「值是 @路径 但文件不翼而飞」的行（cURL 导入的占位）——前端拿不到 fs，按扩展名/无分隔符粗判
    const looksPlaceholder = (v: string) => {
      const p = v.slice(1).split(';')[0].trim();
      return !!p && !/[\\/]/.test(p);
    };
    let replaced = false;
    const next = lines.map((line) => {
      if (replaced) return line;
      const at = line.indexOf('=');
      if (at <= 0) return line;
      const val = line.slice(at + 1);
      if (!val.startsWith('@') || !looksPlaceholder(val)) return line;
      replaced = true;
      return `${line.slice(0, at)}=@${picked}`;
    });
    if (!replaced) next.push(`file=@${picked}`);
    setReq({ ...req, body: next.join('\n') });
  };

  const refreshJar = async () => {
    const r = await window.electronAPI.apiCookies();
    if (r.success) setJar(r.data || []);
  };

  // 断言统一走「规则列表」：旧数据（5 个固定槽位）在这里被迁移成行，随后编辑都写回 rules
  const assertRules = useMemo(() => migrateAssertions(req.assertions), [req.assertions]);
  const setRules = (next: AssertRule[]) => setReq({ ...req, assertions: toAssertions(next) });
  /** F2 场景 2：AI 候选断言 → 现有断言规则，追加到编辑器（不自动应用、不改判定） */
  const applyAiAssertions = useCallback((picked: Array<Pick<AssertRule, 'op' | 'target' | 'value'>>) => {
    if (!picked.length) return;
    const additions = picked.map((p) => ({ ...makeRule(p.op), target: p.target || '', value: p.value || '' }));
    setRules([...assertRules, ...additions]);
    setShowAssert(true);
    flashNotice(`已把 ${additions.length} 条候选断言放进断言编辑器，确认后保存`, 'success');
  }, [assertRules, req, flashNotice]);
  // 变量提取（批量运行时的上游传下游）
  const [showExtract, setShowExtract] = useState(false);
  const extractRules = useMemo<ApiExtractRule[]>(
    () => (Array.isArray(req.extract) ? req.extract : []),
    [req.extract],
  );
  const setExtractRules = (next: ApiExtractRule[]) => setReq({ ...req, extract: next });

  useEffect(() => { refreshJar(); }, []);

  const send = async () => {
    if (!req.url.trim()) { setError('请输入 URL'); return; }
    setSending(true);
    setError('');
    setResponse(null);
    setAssertResults([]);
    const url = applyVars(req.url, req.variables || '');
    const headers = withCookies(applyVars(req.headers, req.variables || ''), req.cookies);
    const body = applyVars(req.body, req.variables || '');
    const res = await window.electronAPI.apiSend({
      method: req.method, url, headers, body,
      bodyType: req.bodyType || 'json', rawContentType: req.rawContentType || '',
      autoSession,
    });
    setSending(false);
    if (res.success && res.data) {
      setResponse(res.data);
      setAssertResults(runAssertions(req.assertions, res.data));
      // 结构快照默认不自动比对：用户点「比对结构」时才比（避免每次发送都弹一堆差异）
      setSchemaDiff(null);
      pushHistory(req.method, url, res.data.status, res.data.timeMs, req.name);
      if (res.data.setCookies && res.data.setCookies.length) refreshJar();
    } else {
      setError(res.error || '请求失败');
      pushHistory(req.method, url, 0, 0, req.name);
    }
  };

  /**
   * 批量跑一组已保存请求（顺序执行，避免把对方服务打满）。
   *
   * 变量传递：每个请求配了「提取变量」的话，成功响应里的值会进变量池，
   * 后面的请求用 {{name}} 就能拿到 —— 登录拿 token 再调业务接口这种链路，
   * 不用再手动复制粘贴。变量池不落盘，跑完就丢（下次跑重新登录，避免拿过期 token）。
   */
  const runBatch = async (
    list: ApiRequest[],
    meta?: { setId: string; setName: string; baseline: RunStep[] | null; trigger: 'manual' | 'schedule' },
  ) => {
    if (list.length === 0) return;
    setBatchOpen(true);
    setBatchRunning(true);
    setBatchRows([]);
    setDiffs(null);
    setBaseline(meta ? meta.baseline : null);
    setResultSet(meta ? { id: meta.setId, name: meta.setName } : null);
    setBatchStartedAt(Date.now());
    // 跑批逻辑统一在 utils/apiRunner（定时回归用的也是同一份）
    const rows = await runRequests(list, {
      autoSession,
      send: (payload) => window.electronAPI.apiSend(payload),
      onStep: (steps) => setBatchRows([...steps]),
    });
    setBatchRunning(false);
    setBatchFinishedAt(Date.now());

    if (!meta) return;

    // 落盘这次结果 + 更新回归集的上次状态（只留最近 20 次，防止库文件越跑越大）
    const runId = `run-${Date.now()}`;
    const at = new Date().toISOString();
    const record: RegressionRun = {
      id: runId, setId: meta.setId, setName: meta.setName, at,
      trigger: meta.trigger, steps: rows,
    };
    const saved = await regRuns.save(pruneRuns([record, ...regRuns.items], 20));
    const nextSets = regSets.items.map(s => (s.id === meta.setId
      ? { ...s, lastRunAt: at, lastRunId: runId, lastStatus: (rows.every(r => r.ok) ? 'pass' : 'fail') as 'pass' | 'fail' }
      : s));
    const savedSet = await regSets.save(nextSets);
    if (!saved?.success || !savedSet?.success) flashNotice('结果保存失败，请确认密码库已解锁', 'error');

    setDiffs(compareRuns(meta.baseline, rows));
  };

  /**
   * 跑一个回归集：带上「上次结果」当基线，跑完直接给出新失败 / 已恢复。
   * 定时器走的是同一套（App 层 useRegressionScheduler），行为完全一致。
   */
  const runRegression = async (set: RegressionSet, trigger: 'manual' | 'schedule' = 'manual') => {
    const list = set.requestIds
      .map(id => items.find(i => i.id === id))
      .filter((x): x is ApiRequest => !!x);
    if (list.length === 0) {
      flashNotice(`回归集「${set.name}」里的请求都被删了`);
      return;
    }
    const prev = latestRunOf(regRuns.items, set.id);
    // 结果弹窗和回归列表是两层弹窗，同 z-index 时后渲染的会盖住前者；
    // 直接收起列表，让结果独占焦点（关掉结果后按钮还在，随时能回来）。
    setRegOpen(false);
    setRegBusyId(set.id);
    try {
      await runBatch(list, {
        setId: set.id, setName: set.name,
        baseline: prev ? prev.steps : null,
        trigger,
      });
    } finally {
      setRegBusyId('');
    }
  };

  /** 把当前勾选的请求存成回归集（按列表顺序，顺序会影响变量传递） */
  const saveAsRegression = async () => {
    const ids = items.filter(i => picked.has(i.id)).map(i => i.id);
    if (ids.length === 0) return;
    const name = regNewName.trim() || `回归集 ${regSets.items.length + 1}`;
    const next: RegressionSet[] = [...regSets.items, {
      id: `reg-${Date.now()}`,
      name,
      requestIds: ids,
      intervalMin: regNewInterval,
      enabled: regNewInterval > 0,
      createdAt: new Date().toISOString(),
    }];
    const r = await regSets.save(next);
    if (!r?.success) { flashNotice('保存回归集失败，请确认密码库已解锁', 'error'); return; }
    setRegNewName('');
    setRegOpen(true);
    flashNotice(`已保存回归集「${name}」（${ids.length} 个请求）`);
  };

  /** 回归集开关 / 间隔 / 删除 */
  const patchRegression = async (id: string, patch: Partial<RegressionSet>) => {
    const next = regSets.items.map(s => (s.id === id ? { ...s, ...patch } : s));
    const r = await regSets.save(next);
    if (!r?.success) flashNotice('修改没保存成功', 'error');
  };

  const removeRegression = async (id: string) => {
    const r = await regSets.save(regSets.items.filter(s => s.id !== id));
    if (!r?.success) { flashNotice('删除失败', 'error'); return; }
    // 历史结果一起清掉，避免留下没有集合的孤儿记录
    await regRuns.save(regRuns.items.filter(x => x.setId !== id));
  };

  /** 批量结果 → Markdown（能直接贴到群/周报里） */
  const batchMarkdown = (): string => {
    const pass = batchRows.filter(r => r.ok).length;
    const head = `| 结果 | 方法 | 请求 | 状态 | 耗时 | 断言 | 提取 |\n| --- | --- | --- | --- | --- | --- | --- |`;
    const lines = batchRows.map(r => {
      const asserts = r.asserts.length ? `${r.asserts.filter(a => a.ok).length}/${r.asserts.length}` : '—';
      const got = r.extracted ? Object.entries(r.extracted).map(([k, v]) => `${k}=${v}`).join('; ') : '—';
      return `| ${r.ok ? 'PASS' : 'FAIL'} | ${r.method} | ${r.name || r.url} | ${r.error ? r.error : r.status} | ${r.timeMs}ms | ${asserts} | ${got} |`;
    });
    return `### 接口回归报告\n\n通过 ${pass} / ${batchRows.length}${batchFinishedAt && batchStartedAt ? `，总耗时 ${((batchFinishedAt - batchStartedAt) / 1000).toFixed(1)}s` : ''}\n\n${head}\n${lines.join('\n')}\n`;
  };

  const copyBatchReport = async () => {
    await navigator.clipboard.writeText(batchMarkdown());
    flashNotice('报告已复制到剪贴板');
  };

  const saveBatchReport = async () => {
    const pick = await window.electronAPI.dialogSaveFile({
      defaultName: `接口回归-${localDay()}.md`,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (pick.canceled || !pick.filePath) return;
    const r = await window.electronAPI.fileWrite({ filePath: pick.filePath, content: batchMarkdown() });
    if (r.success) flashNotice('报告已保存');
    else setError(r.error || '保存失败');
  };

  /** 把响应体另存为文件（大响应/取证留档用；命名规则见 utils/apiResponse） */
  const saveResponseBody = async () => {
    if (!response) return;
    const { fileName, ext } = responseSaveTarget(req, response);
    const pick = await window.electronAPI.dialogSaveFile({
      defaultName: fileName,
      filters: [{ name: ext === 'json' ? 'JSON' : '文本', extensions: [ext] }],
    });
    if (pick.canceled || !pick.filePath) return;
    const written = await callIpc(() => window.electronAPI.fileWrite({
      filePath: pick.filePath as string,
      content: response.body,
    }));
    if (!written.ok) { setError(`保存失败：${written.error}`); return; }
    flashNotice('响应体已保存');
  };

  /** 复制整个响应体（右上角 icon） */
  const copyResponseBody = async () => {
    if (!response?.body) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(response.body);
      ok = true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = response.body;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch { ok = false; }
    }
    flashNotice(ok ? '响应体已复制' : '复制失败：剪贴板不可用');
  };

  /** 手动比对结构快照（不再自动跑） */
  const compareSnapshot = () => {
    if (!response || !snap) return;
    const next = schemaFromBody(response.body);
    setSchemaDiff(next ? diffSchema(snap.schema, next) : { added: [], removed: [], changed: [], comparable: false });
  };

  /** 把当前响应的结构存成快照（只存类型，不存值） */
  const saveSnapshot = async () => {
    if (!response) return;
    const schema = schemaFromBody(response.body);
    if (!schema) { setError('响应不是合法 JSON，无法存结构快照'); return; }
    const snapshot: ApiSnapshot = { at: new Date().toISOString(), schema };
    const nextReq: ApiRequest = { ...req, snapshot, updatedAt: new Date().toISOString() };
    setReq(nextReq);
    setSnap(snapshot);
    setSchemaDiff(null);
    setError('');
    // 已经保存过的请求顺手落盘，避免「存了快照但没保存请求」
    if (nextReq.id) await save(items.map(i => (i.id === nextReq.id ? nextReq : i)));
  };

  /** 点「保存请求」：先弹窗输入名称（可留空 → 未命名） */
  const openSaveDialog = () => {
    if (!req.url.trim()) return;
    setNameDlg({ open: true, mode: 'save', value: req.name === '未命名' ? '' : req.name || '' });
  };

  /** 弹窗确认：保存新请求，或给已有请求改名 */
  const confirmName = async () => {
    const name = nameDlg.value.trim();
    if (nameDlg.mode === 'rename' && nameDlg.id) {
      await save(items.map((x) => (x.id === nameDlg.id ? { ...x, name: name || '未命名', updatedAt: new Date().toISOString() } : x)));
      if (req.id === nameDlg.id) setReq({ ...req, name: name || '未命名' });
      setNameDlg({ open: false, mode: 'save', value: '' });
      return;
    }
    const entry: ApiRequest = {
      ...req,
      name: name || '未命名',
      id: req.id || crypto.randomUUID(),
      updatedAt: new Date().toISOString(),
    };
    const next = req.id ? items.map((i) => (i.id === entry.id ? entry : i)) : [entry, ...items];
    await save(next);
    setReq(entry);
    setNameDlg({ open: false, mode: 'save', value: '' });
  };

  const saveRequest = async () => {
    if (!req.url.trim()) return;
    const entry: ApiRequest = {
      ...req,
      name: req.name.trim() || '未命名',
      id: req.id || crypto.randomUUID(),
      updatedAt: new Date().toISOString(),
    };
    const next = req.id ? items.map(i => (i.id === entry.id ? entry : i)) : [entry, ...items];
    await save(next);
    setReq(entry);
  };

  /**
   * 复制当前请求为 curl。
   * clipboard API 在窗口未聚焦/无权限时会抛错，兜底用 textarea + execCommand，
   * 否则用户点了没反应（报错也只停在控制台）。
   */
  const copyCurlCmd = async () => {
    const text = buildCurl(req);
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCurlCopied(true);
      setTimeout(() => setCurlCopied(false), 1600);
    } else {
      setError('复制失败：剪贴板不可用（窗口失去焦点时可能出现）');
    }
  };

  /* ---------------- 从 Postman / Apifox 导入集合 ---------------- */
  const openImport = () => {
    setImpOpen(true);
    setImpText('');
    setImpErr('');
    setImpFile('');
    setImpPreview(null);
    setImpStrategy('skip');
  };

  const pickCollectionFile = async () => {
    const pickedFile = await callIpc(() => window.electronAPI.pickFile(
      '选择 Postman / Apifox 导出的 JSON',
      [{ name: 'JSON', extensions: ['json'] }],
    ));
    if (!pickedFile.ok) { setImpErr(`选择文件失败：${pickedFile.error}`); return; }
    const meta = pickedFile.data as { file: string; name: string } | undefined;
    if (!meta?.file) return; // 用户取消
    const read = await callIpc(() => window.electronAPI.readTextFile(meta.file));
    if (!read.ok) { setImpErr(`读取文件失败：${read.error}`); return; }
    setImpText(String(read.data ?? ''));
    setImpFile(meta.name || meta.file);
    setImpErr('');
    setImpPreview(null);
  };

  const parseImport = () => {
    const r = parsePostmanCollection(impText);
    if (!r.ok) { setImpErr(r.error); setImpPreview(null); return; }
    setImpErr('');
    setImpPreview(r);
  };

  const doImport = async () => {
    if (!impPreview || !impPreview.ok) return;
    setImpBusy(true);
    try {
      const now = new Date().toISOString();
      const incoming: ApiRequest[] = impPreview.requests.map(r => ({
        id: crypto.randomUUID(),
        name: r.name,
        group: r.group || undefined,
        method: r.method,
        url: r.url,
        headers: r.headers,
        body: r.body,
        bodyType: r.bodyType,
        rawContentType: r.rawContentType,
        updatedAt: now,
      }));
      const merged = mergeRequests(items, incoming, impStrategy);
      const saved = await save(merged.next);
      if (saved && saved.success === false) {
        setImpErr(`保存失败：${saved.error || '请稍后再试'}`);
        return;
      }
      const asEnv = !!(impAsEnv && impPreview.variables.trim());
      if (asEnv) {
        const base = `${impPreview.collectionName}（导入）`;
        let name = base;
        let n = 2;
        const names = new Set(envs.map(e => e.name));
        while (names.has(name)) { name = `${base} ${n}`; n += 1; }
        await saveEnvs([...envs, { id: crypto.randomUUID(), name, vars: impPreview.variables, updatedAt: now }]);
      }
      setImpOpen(false);
      setImpPreview(null);
      setImpText('');
      setImpFile('');
      const parts = [`已导入 ${merged.added} 个请求`];
      if (merged.replaced) parts.push(`覆盖 ${merged.replaced} 个`);
      if (merged.skipped) parts.push(`跳过 ${merged.skipped} 个重复`);
      if (asEnv) parts.push('集合变量已存为环境');
      flashNotice(parts.join('，'));
    } finally {
      setImpBusy(false);
    }
  };

  const savedGroupCount = useMemo(
    () => new Set(items.map(i => i.group).filter((g): g is string => !!g)).size,
    [items],
  );
  const weekNewCount = useMemo(() => {
    const cut = Date.now() - 7 * 24 * 60 * 60 * 1000;
    return items.filter(i => {
      const t = Date.parse(i.updatedAt);
      return Number.isFinite(t) && t >= cut;
    }).length;
  }, [items]);
  const impGroupRows = useMemo(() => {
    if (!impPreview || !impPreview.ok) return [] as [string, number][];
    const map = new Map<string, number>();
    for (const r of impPreview.requests) {
      const key = r.group || '';
      map.set(key, (map.get(key) || 0) + 1);
    }
    return [...map.entries()];
  }, [impPreview]);

  const removeRequest = async (id: string) => {
    await save(items.filter(i => i.id !== id));
    if (req.id === id) { setReq(emptyReq()); setSchemaDiff(null); }
  };

  return (
    <div className="content-area">
      <Page>
        <PageHead
          icon={<Icons.terminal size={16} />}
          title="接口调试"
          desc="直接发 HTTP 请求（不受 CORS 限制），支持 {{变量}} 替换与请求保存；可从 Postman / Apifox 导入整个集合"
          tools={
            <>
              <button className="btn btn-secondary btn-sm" onClick={() => setRegOpen(true)} title="把一组请求存成回归集：定时自动跑，并与上次结果逐条比对">
                <Icons.refresh size={13} /> 回归
                {regSets.items.some(s => s.enabled) && (
                  <span className="api-reg-dot" aria-hidden="true" />
                )}
              </button>
              <button className="btn btn-secondary btn-sm" onClick={() => { setCurlText(''); setCurlError(''); setCurlOpen(true); }} title="粘贴同事/文档里的 curl 命令，自动拆成方法、地址、请求头、请求体">
                <Icons.download size={13} /> 从 cURL 导入
              </button>
              <button className="btn btn-secondary btn-sm" onClick={openImport} title="导入 Postman Collection v2.1 / Apifox 导出的 JSON，批量进「已保存」，文件夹会保留成分组">
                <Icons.upload size={13} /> 导入集合
              </button>
              <button className="btn btn-secondary btn-sm" onClick={() => { setReq(emptyReq()); setSchemaDiff(null); setResponse(null); }}>
                <Icons.plus size={13} /> 新建请求
              </button>
              <button className="btn btn-primary btn-sm" onClick={openSaveDialog}>保存请求</button>
            </>
          }
        />

        {/* 概览：先给三个数字，再进列表（空库时也能看出「导入了多少 / 记了多少」） */}
        <div className="api-stats">
          <div className="api-stat">
            <div className="api-stat-n">{items.length}</div>
            <div className="api-stat-l">已保存请求</div>
            <div className="api-stat-s">{savedGroupCount > 0 ? `${savedGroupCount} 个分组` : '还没有分组'}</div>
          </div>
          <div className="api-stat">
            <div className="api-stat-n">{history.length}</div>
            <div className="api-stat-l">历史记录</div>
            <div className="api-stat-s">发送后自动记录，保留最近 50 条</div>
          </div>
          <div className="api-stat">
            <div className="api-stat-n">{weekNewCount}</div>
            <div className="api-stat-l">近 7 天新增 / 更新</div>
            <div className="api-stat-s">{activeEnvId ? `当前环境：${envs.find(e => e.id === activeEnvId)?.name || '已删除'}` : '未选择环境变量'}</div>
          </div>
        </div>

        <div className="split" style={{ gridTemplateColumns: '312px minmax(0, 1fr)' }}>
          <Panel
            title={<span className="api-side-title">{sideTab === 'saved' ? '已保存' : '历史'}<span className="api-side-count">{sideTab === 'saved' ? items.length : history.length}</span></span>}
            flush
            tools={
              sideTab === 'history' && history.length > 0 ? (
                <button
                  className="ibtn"
                  title="清空请求历史"
                  aria-label="清空请求历史"
                  onClick={() => ask({
                    title: '清空请求历史',
                    message: `确定清空全部 ${history.length} 条请求记录？`,
                    confirmText: '清空',
                    onOk: clearHistory,
                  })}
                >
                  <Icons.trash size={12} />
                </button>
              ) : null
            }
          >
            <div className="api-side api-side-v2">
              {/* 统一搜索：名称 / URL / 方法 */}
              <div className="api-side-search">
                <span className="api-side-search-ico"><Icons.search size={12} /></span>
                <input
                  value={sideQuery}
                  onChange={e => setSideQuery(e.target.value)}
                  placeholder="搜索名称 / URL / 方法…"
                  aria-label="搜索请求"
                />
                {sideQuery && (
                  <button className="api-side-search-clear" title="清空搜索" aria-label="清空搜索" onClick={() => setSideQuery('')}>
                    <Icons.close size={11} />
                  </button>
                )}
              </div>

              {/* 页签：接口目录 / 历史 */}
              <div className="api-side-tabs2" role="tablist" aria-label="请求列表">
                <button role="tab" aria-selected={sideTab === 'saved'} className={`api-side-tab${sideTab === 'saved' ? ' is-on' : ''}`} onClick={() => setSideTab('saved')}>
                  已保存<span className="api-side-tab-n">{items.length}</span>
                </button>
                <button role="tab" aria-selected={sideTab === 'history'} className={`api-side-tab${sideTab === 'history' ? ' is-on' : ''}`} onClick={() => setSideTab('history')}>
                  历史<span className="api-side-tab-n">{history.length}</span>
                </button>
              </div>

              <div className="api-side-list">

              {sideTab === 'history' && (
                history.length === 0 ? (
                  <div className="api-side-empty">
                    还没有请求记录。<br />发送一次请求后会自动记录（保留最近 50 条）。
                  </div>
                ) : (() => {
                  const filtered = filterHistory(history, sideQuery);
                  if (filtered.length === 0) {
                    return <div className="api-side-empty">没有匹配「{sideQuery}」的记录</div>;
                  }
                  return groupByDay(filtered).map(g => (
                    <div key={g.key} className="api-hist-group">
                      <div className="api-side-group">
                        <span className="api-hist-label">{g.label}</span>
                        <span className="api-side-group-n">{g.items.length}</span>
                      </div>
                      {g.items.map(h => {
                        const ok = h.status >= 200 && h.status < 400;
                        // 只显示路径：主机名往往相同，留着它会把真正有用的路径挤没
                        const path = h.url.replace(/^https?:\/\/[^/]+/i, '') || '/';
                        return (
                          <div
                            key={h.id}
                            className="api-list-item api-hist-row"
                            onClick={() => {
                              setReq({ ...emptyReq(), method: h.method, url: h.url });
                              setResponse(null);
                              setError('');
                            }}
                            title={`${h.method} ${h.url}`}
                          >
                            <span className={`method m-${h.method}`}>{h.method}</span>
                            <span className="api-item-main">
                              <span className="api-hist-line1">
                                <span className="api-name api-item-name api-ellipsis" title={h.name || path}>{h.name || '未命名'}</span>
                                <span className={`api-hist${ok ? ' is-ok' : ' is-bad'}`}>{h.status || 'ERR'}</span>
                                <span className="api-hist-time">{formatRecent(h.at)}</span>
                              </span>
                              <span className="api-item-sub api-ellipsis" title={h.url}>{h.url}</span>
                            </span>
                            <span className="api-item-del">
                              <IconBtn
                                title="删除这条记录"
                                onClick={e => { e.stopPropagation(); removeHistory(h.id); }}
                              >
                                <Icons.close size={12} />
                              </IconBtn>
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  ));
                })()
              )}
              {sideTab === 'saved' && (<>
              {items.length === 0 ? (
                <div className="api-side-empty api-empty-cta">
                  <Icons.inbox size={22} />
                  <p className="api-empty-cta-t">还没有保存的请求</p>
                  <p className="api-empty-cta-d">可以从 Postman / Apifox 导入整个集合，<br />或者新建一条自己填。</p>
                  <div className="api-empty-cta-actions">
                    <button className="btn btn-sm btn-primary" onClick={openImport}>导入集合</button>
                    <button
                      className="btn btn-sm btn-secondary"
                      onClick={() => { setReq(emptyReq()); setSchemaDiff(null); setResponse(null); }}
                    >
                      新建请求
                    </button>
                  </div>
                </div>
              ) : savedFiltered.length === 0 ? (
                <div className="api-side-empty">没有匹配「{sideQuery}」的请求</div>
              ) : (
                savedGroups.map(([g, list]) => (
                  <div className="api-group" key={g || '__ungrouped'}>
                    {g !== '' && (
                      <button
                        type="button"
                        className={`api-group-head${isGroupCollapsed(g) ? ' is-collapsed' : ''}`}
                        onClick={() => toggleSavedGroup(g)}
                        aria-expanded={!isGroupCollapsed(g)}
                        title={isGroupCollapsed(g) ? `展开「${g}」（${list.length} 个）` : `收起「${g}」（${list.length} 个）`}
                      >
                        <Icons.chevron size={11} className="api-group-chev" />
                        <span className="api-group-name">{g}</span>
                        <span className="api-group-n">{list.length}</span>
                      </button>
                    )}
                    {!isGroupCollapsed(g) && list.map(i => (
                  <div
                    key={i.id}
                    className={`api-list-item api-row-2l${req.id === i.id ? ' is-active' : ''}`}
                    onClick={() => { const next = migrateReq(i); setReq(next); setSnap(next.snapshot || null); setResponse(null); setSchemaDiff(null); setError(''); }}
                    title={i.url}
                  >
                    <span className="api-pick" onClick={e => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        className="tbl-check"
                        checked={picked.has(i.id)}
                        onChange={() => setPicked(prev => {
                          const next = new Set(prev);
                          if (next.has(i.id)) next.delete(i.id); else next.add(i.id);
                          return next;
                        })}
                        title="勾选后批量运行"
                      />
                    </span>
                    <span className={`method m-${i.method}`}>{i.method}</span>
                    <span className="api-item-main">
                      <span className="api-name api-item-name api-ellipsis" title={i.name || i.url}>{i.name || '未命名'}</span>
                      <span className="api-item-sub">
                        {i.group && !groupHeadersVisible && <span className="api-item-group" title={`分组：${i.group}`}>{i.group}</span>}
                        <span className="api-item-url api-ellipsis" title={i.url}>
                          {i.url.replace(/^https?:\/\/[^/]+/i, '') || '/'}
                        </span>
                      </span>
                    </span>
                    <span className="api-item-actions">
                      <IconBtn
                        title="改名称"
                        onClick={e => {
                          e.stopPropagation();
                          setNameDlg({ open: true, mode: 'rename', id: i.id, value: i.name === '未命名' ? '' : i.name });
                        }}
                      >
                        <Icons.pencil size={12} />
                      </IconBtn>
                      <IconBtn
                        title="删除"
                      danger
                      onClick={e => {
                        e.stopPropagation();
                        ask({
                          title: '删除请求',
                          message: `确定删除「${i.name}」？删除后不可恢复。`,
                          confirmText: '删除',
                          onOk: () => removeRequest(i.id),
                        });
                      }}
                    >
                        <Icons.trash size={12} />
                      </IconBtn>
                    </span>
                  </div>
                    ))}
                  </div>
                ))
              )}
              </>)}
              </div>
            </div>
            {sideTab === 'saved' && items.length > 0 && picked.size > 0 && (
              <div className="api-batch-bar">
                <label className="wk-check">
                  <input
                    type="checkbox"
                    checked={picked.size > 0 && picked.size === items.length}
                    onChange={() => setPicked(picked.size === items.length ? new Set() : new Set(items.map((x) => x.id)))}
                  />
                  全选
                </label>
                <span className="api-batch-count">已选 {picked.size} 项</span>
                <button
                  className="btn btn-sm btn-primary"
                  disabled={picked.size === 0 || batchRunning}
                  onClick={() => {
                    // 按列表顺序跑：顺序会影响变量传递（登录 → 取 token → 业务接口）
                    const list = items.filter(i => picked.has(i.id));
                    void runBatch(list);
                  }}
                  title="按列表顺序依次发送，支持上一步提取的变量传给下一步"
                >
                  {batchRunning ? '运行中…' : '运行'}
                </button>
                <button
                  className="btn btn-sm btn-secondary"
                  disabled={picked.size === 0}
                  onClick={() => void saveAsRegression()}
                  title="把选中的请求存成一个回归集，之后可以定时自动跑"
                >
                  存为回归集
                </button>
                <button
                  className="btn btn-sm btn-secondary"
                  disabled={picked.size === 0}
                  onClick={() => {
                    ask({
                      title: '删除选中的请求',
                      message: `确定删除选中的 ${picked.size} 个请求？删除后不可恢复。`,
                      confirmText: '删除',
                      danger: true,
                      onOk: async () => {
                        const rest = items.filter((x) => !picked.has(x.id));
                        await save(rest);
                        setPicked(new Set());
                      },
                    });
                  }}
                >
                  删除
                </button>
              </div>
            )}
          </Panel>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>

            <Panel
              title="请求"
              meta={req.name || '未命名'}
              tools={
                <div className="resp-tabs">
                  <button
                    className="tab2"
                    style={{ padding: '4px 10px', fontSize: 11.5 }}
                    onClick={copyCurlCmd}
                    title="把当前请求复制成 curl 命令，可直接粘给同事或在终端跑"
                  >
                    <Icons.copy size={12} /> {curlCopied ? '已复制' : '复制 cURL'}
                  </button>
                  <button
                    className={`tab2${showVars ? ' is-active' : ''}`}
                    style={{ padding: '4px 10px', fontSize: 11.5 }}
                    onClick={() => setShowVars(v => !v)}
                    title="展开/收起变量表"
                  >
                    <Icons.tag size={12} /> 变量
                  </button>
                </div>
              }
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div className="api-env-row">
                  <span className="api-env-label">环境</span>
                  <select value={activeEnvId} onChange={e => applyEnv(e.target.value)} aria-label="请求环境">
                    <option value="">不使用环境</option>
                    {envs.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
                  </select>
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={() => { setEnvDraft({ id: '', name: '', vars: 'baseUrl=https://test.example.com', updatedAt: '' }); setEnvOpen(true); }}
                  >
                    <Icons.plus size={12} /> 环境
                  </button>
                  {activeEnvId && <span className="api-env-tip">变量已合并到下方变量表</span>}
                </div>

                <div className="url-bar">
                  <div className="proto-switch" role="group" aria-label="协议">
                    {(['http', 'ws', 'sse'] as const).map(p => (
                      <button
                        key={p}
                        type="button"
                        className={`proto-btn${proto === p ? ' is-active' : ''}`}
                        onClick={() => switchProto(p)}
                        title={p === 'http' ? '普通 HTTP 请求' : p === 'ws' ? 'WebSocket 长连接' : 'SSE（Server-Sent Events）长连接'}
                      >
                        {p === 'http' ? 'HTTP' : p.toUpperCase()}
                      </button>
                    ))}
                  </div>
                  {proto === 'http' ? (
                    <select value={req.method} onChange={e => setReq({ ...req, method: e.target.value })} aria-label="请求方法">
                      {METHODS.map(m => <option key={m} value={m}>{m}</option>)}
                    </select>
                  ) : (
                    <span className="proto-tag">{proto === 'ws' ? 'WS' : 'SSE'}</span>
                  )}
                  <input
                    value={req.url}
                    onChange={e => setReq({ ...req, url: e.target.value })}
                    placeholder={proto === 'http'
                      ? 'https://api.example.com/users   支持 {{baseUrl}}/path'
                      : proto === 'ws' ? 'wss://example.com/socket   支持 {{baseUrl}}/path' : 'https://example.com/events   支持 {{baseUrl}}/path'}
                    onKeyDown={e => { if (e.key === 'Enter') { if (proto === 'http') void send(); else if (!wsId) void wsConnect(); } }}
                  />
                  {proto === 'http' ? (
                    <button className="btn btn-primary btn-sm" onClick={send} disabled={sending} style={{ minWidth: 76 }}>
                      {sending ? '发送中…' : '发送'}
                    </button>
                  ) : wsId ? (
                    <button className="btn btn-secondary btn-sm" onClick={wsDisconnect} style={{ minWidth: 76 }}>
                      断开
                    </button>
                  ) : (
                    <button className="btn btn-primary btn-sm" onClick={wsConnect} disabled={wsBusy} style={{ minWidth: 76 }}>
                      {wsBusy ? '连接中…' : '连接'}
                    </button>
                  )}
                </div>

                {proto !== 'http' && (
                  <div className="ws-panel">
                    <div className="ws-panel-head">
                      <span className={`ws-dot${wsOpen ? ' is-on' : ''}`} />
                      <span className="ws-state">{wsOpen ? '已连接' : wsId ? '已断开' : '未连接'}</span>
                      <span className="ws-count">{wsEvents.length} 条事件</span>
                      {wsEvents.length > 0 && (
                        <button className="btn btn-ghost btn-sm" onClick={() => setWsEvents([])}>清空日志</button>
                      )}
                    </div>
                    <div className="ws-log">
                      {wsEvents.length === 0 && (
                        <div className="ws-log-empty">
                          {proto === 'ws' ? '连接后收到的消息会显示在这里' : '连接后收到的事件会显示在这里'}
                        </div>
                      )}
                      {wsEvents.map((ev, i) => (
                        <div className={`ws-log-row is-${ev.type}`} key={`${ev.at}-${i}`}>
                          <span className="ws-log-time">{new Date(ev.at).toLocaleTimeString('zh-CN', { hour12: false })}</span>
                          <span className={`ws-log-dir is-${ev.type}`}>
                            {ev.type === 'open' ? '连接' : ev.type === 'close' ? '关闭' : ev.type === 'error' ? '错误' : ev.event ? `← ${ev.event}` : '←'}
                          </span>
                          <span className="ws-log-body">{ev.type === 'message' ? prettyWsData(ev.data) : ev.data}</span>
                        </div>
                      ))}
                    </div>
                    {proto === 'ws' && (
                      <div className="ws-send">
                        <input
                          value={wsInput}
                          onChange={e => setWsInput(e.target.value)}
                          placeholder="要发送的文本（Enter 发送）"
                          disabled={!wsOpen}
                          onKeyDown={e => { if (e.key === 'Enter') void wsSendMsg(); }}
                        />
                        <button className="btn btn-primary btn-sm" onClick={wsSendMsg} disabled={!wsOpen || !wsInput.trim()}>
                          发送
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* 会话保持：响应里的 Set-Cookie 收进内存 Cookie 罐，下次请求自动带上 */}
                <div className="api-session-row">
                  <label className="api-session-toggle" title="开启后，响应里的 Set-Cookie 会收进内存 Cookie 罐，后续请求自动补 Cookie 头（仅本次运行有效，锁定即清空）">
                    <input
                      type="checkbox"
                      checked={autoSession}
                      onChange={e => {
                        const v = e.target.checked;
                        setAutoSession(v);
                        try { localStorage.setItem('pm.api.autosession', v ? '1' : '0'); } catch { /* ignore */ }
                      }}
                    />
                    <span>自动保持会话</span>
                  </label>
                  {jar.length > 0 ? (
                    <>
                      <span className="pill pill-ok" style={{ padding: '2px 8px', fontSize: 11 }}>
                        Cookie 罐 {jar.length} 个
                      </span>
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={async () => {
                          await window.electronAPI.apiCookiesClear();
                          setJar([]);
                        }}
                      >
                        清空
                      </button>
                    </>
                  ) : (
                    <span className="text-sm text-muted">Cookie 罐为空（登录接口返回 Set-Cookie 后自动填充）</span>
                  )}
                  {response?.setCookies && response.setCookies.length > 0 && (
                    <span className="text-sm text-muted">本次收到 {response.setCookies.length} 个 Set-Cookie</span>
                  )}
                </div>

                {showVars && (
                  <div className="field">
                    <span className="field-label">变量（一行一个，地址/请求头里用 {'{{名字}}'} 引用）</span>
                    <KvEditor
                      value={req.variables || ''}
                      onChange={v => setReq({ ...req, variables: v })}
                      keyPlaceholder="变量名，如 baseUrl"
                      valuePlaceholder="值，如 https://test.example.com"
                      sep="="
                    />
                  </div>
                )}

                <div className="api-io">
                  <div className="field">
                    <div className="field-label-row">
                      <span className="field-label">
                        请求头
                        <span className="text-muted" style={{ marginLeft: 6, fontWeight: 400 }}>
                          {headerLineCount} 行
                        </span>
                      </span>
                      <div className="field-label-actions">
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm api-collapse-btn"
                          onClick={() => setHeadersOpen(v => !v)}
                          title={headersOpen ? "收起请求头" : "展开请求头"}
                          aria-expanded={headersOpen}
                        >
                          <span className={`api-caret${headersOpen ? " is-open" : ""}`}>
                            <Icons.chevron size={11} />
                          </span>
                          {headersOpen ? "收起" : "展开"}
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={addCookieRow}
                          title="在请求头里追加一行 Cookie"
                        >
                          <Icons.plus size={11} /> Cookie
                        </button>
                      </div>
                    </div>
                    {headersOpen && (
                      <>
                        <KvEditor
                          value={req.headers}
                          onChange={v => setReq({ ...req, headers: v })}
                          keyPlaceholder="Header，如 Authorization / Cookie"
                          valuePlaceholder="值，如 Bearer {{token}}"
                          sep=":"
                        />
                        <div className="assert-hint">
                          Cookie 直接写成一行：<code>Cookie: token=abc; SESSION=xxx</code>
                        </div>
                      </>
                    )}
                  </div>

                  {(() => {
                    const bodyless = ['GET', 'HEAD'].includes(req.method);
                    const bt = req.bodyType || 'json';
                    const meta = BODY_TYPES.find(b => b.v === bt) || BODY_TYPES[0];
                    return (
                      <div className="field">
                        <div className="field-label-row">
                          <span className="field-label">
                            请求体{bodyless ? '（该请求方式不使用）' : ''}
                          </span>
                          {!bodyless && (
                            <div className="resp-tabs">
                              {BODY_TYPES.map(b => (
                                <button
                                  key={b.v}
                                  className={`tab2${bt === b.v ? ' is-active' : ''}`}
                                  style={{ padding: '3px 8px', fontSize: 11 }}
                                  onClick={() => setReq({ ...req, bodyType: b.v })}
                                  title={b.hint}
                                >
                                  {b.label}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>

                        {!bodyless && bt !== 'none' && (
                          <textarea
                            value={req.body}
                            onChange={e => setReq({ ...req, body: e.target.value })}
                            rows={7}
                            placeholder={meta.ph}
                          />
                        )}

                        {!bodyless && bt === 'raw' && (
                          <input
                            value={req.rawContentType || ''}
                            onChange={e => setReq({ ...req, rawContentType: e.target.value })}
                            placeholder="Content-Type，如 text/xml; charset=UTF-8（留空用 text/plain）"
                            spellCheck={false} aria-label="Content-Type" />
                        )}

                        {!bodyless && bt === 'multipart' && (
                          <div className="mp-bar">
                            <button type="button" className="btn btn-ghost btn-sm" onClick={pickUploadFile}>
                              <Icons.plus size={11} /> 选择文件
                            </button>
                            <span className="text-sm text-muted">值以 @ 开头 = 上传本地文件</span>
                          </div>
                        )}

                        <div className="assert-hint">{bodyless ? 'GET / HEAD 不发送请求体' : meta.hint}</div>
                      </div>
                    );
                  })()}

                  <div className={`field api-sec`}>
                    <button
                      type="button"
                      className="assert-toggle"
                      onClick={() => setShowAssert(v => !v)}
                    >
                      <span>断言</span>
                      <span className={`assert-badge${hasAssertions(req.assertions) ? ' is-on' : ''}`}>
                        {hasAssertions(req.assertions) ? '已配置' : '未配置'}
                      </span>
                      <span className="assert-caret">{showAssert ? '收起' : '展开'}</span>
                    </button>
                    {showAssert && (
                      <div className="assert-rules">
                        {assertRules.length === 0 && (
                          <div className="assert-hint" style={{ marginTop: 0 }}>
                            还没有断言。点下面「添加断言」按需加行，例如「状态码 = 2xx」+「data.list[0].id 存在」。
                          </div>
                        )}
                        {assertRules.map((r) => {
                          const meta = ASSERT_OPS.find(o => o.v === r.op) || ASSERT_OPS[0];
                          return (
                            <div className="assert-rule" key={r.id}>
                              <select
                                value={r.op}
                                onChange={e => {
                                  const op = e.target.value as AssertRule['op'];
                                  setRules(assertRules.map(x => x.id === r.id ? { ...x, op, target: '', value: '' } : x));
                                }} aria-label="断言操作符">
                                {ASSERT_OPS.map(o => <option key={o.v} value={o.v}>{o.label}</option>)}
                              </select>
                              <input
                                value={r.target || ''}
                                disabled={meta.targetPh === '—'}
                                placeholder={meta.targetPh}
                                onChange={e => setRules(assertRules.map(x => x.id === r.id ? { ...x, target: e.target.value } : x))}
                              />
                              <input
                                value={r.value || ''}
                                disabled={meta.valuePh === '—'}
                                placeholder={meta.valuePh}
                                onChange={e => setRules(assertRules.map(x => x.id === r.id ? { ...x, value: e.target.value } : x))}
                              />
                              <label className="assert-neg" title="取反：不等于 / 不包含 / 不存在">
                                <input
                                  type="checkbox"
                                  checked={!!r.negate}
                                  onChange={e => setRules(assertRules.map(x => x.id === r.id ? { ...x, negate: e.target.checked } : x))}
                                />
                                <span>取反</span>
                              </label>
                              <button
                                className="btn btn-ghost btn-sm"
                                onClick={() => setRules(assertRules.filter(x => x.id !== r.id))}
                              >
                                删除
                              </button>
                            </div>
                          );
                        })}
                        <button
                          className="btn btn-secondary btn-sm"
                          style={{ alignSelf: 'flex-start' }}
                          onClick={() => setRules([...assertRules, makeRule('status')])}
                        >
                          ＋ 添加断言
                        </button>
                      </div>
                    )}
                    <div className="assert-hint">
                      发送后自动校验，通过看「响应」上方的断言条；批量运行时也会按断言判断成败。
                    </div>
                  </div>

                  {/* 变量提取：把这次响应里的值存进批量运行的变量池，后面的请求用 {{名字}} 取 */}
                  <div className={`field api-sec`}>
                    <button
                      type="button"
                      className="assert-toggle"
                      onClick={() => setShowExtract(v => !v)}
                    >
                      <span>变量提取</span>
                      <span className={`assert-badge${extractRules.length > 0 ? ' is-on' : ''}`}>
                        {extractRules.length > 0 ? `${extractRules.length} 项` : '未配置'}
                      </span>
                      <span className="assert-caret">{showExtract ? '收起' : '展开'}</span>
                    </button>
                    {showExtract && (
                      <div className="assert-rules">
                        {extractRules.length === 0 && (
                          <div className="assert-hint" style={{ marginTop: 0 }}>
                            例：名字填 <code>token</code>、路径填 <code>data.token</code>，批量运行后
                            下一个请求的 URL/Header 里就能写 <code>{'{{token}}'}</code>。
                          </div>
                        )}
                        {extractRules.map((r, i) => (
                          <div className="assert-rule" key={`ex-${i}`}>
                            <input
                              value={r.name}
                              placeholder="变量名，如 token"
                              onChange={e => setExtractRules(extractRules.map((x, j) => j === i ? { ...x, name: e.target.value } : x))}
                              aria-label="提取的变量名"
                            />
                            <input
                              value={r.path}
                              placeholder="响应路径，如 data.token"
                              onChange={e => setExtractRules(extractRules.map((x, j) => j === i ? { ...x, path: e.target.value } : x))}
                              aria-label="响应里的取值路径"
                            />
                            <button
                              className="btn btn-ghost btn-sm"
                              onClick={() => setExtractRules(extractRules.filter((_, j) => j !== i))}
                            >
                              删除
                            </button>
                          </div>
                        ))}
                        <button
                          className="btn btn-secondary btn-sm"
                          style={{ alignSelf: 'flex-start' }}
                          onClick={() => setExtractRules([...extractRules, { name: '', path: '' }])}
                        >
                          ＋ 添加提取
                        </button>
                      </div>
                    )}
                    <div className="assert-hint">
                      只在批量运行时生效：值从成功响应里取，后面的请求可以用它，跑完即丢。
                    </div>
                  </div>
                </div>

                {error && (
                  <div className="pill pill-bad" style={{ padding: '8px 12px', borderRadius: 8, alignSelf: 'flex-start', fontWeight: 400 }}>
                    {error}
                  </div>
                )}
              </div>
            </Panel>


<Panel
              title="响应"
              meta={response ? `${response.status} · ${response.timeMs} ms` : '待发送'}
              tools={response && (
                <div className="resp-tabs">
                  <button className={`tab2${respTab === 'body' ? ' is-active' : ''}`} style={{ padding: '4px 10px', fontSize: 11.5 }} onClick={() => setRespTab('body')}>Body</button>
                  <button className={`tab2${respTab === 'headers' ? ' is-active' : ''}`} style={{ padding: '4px 10px', fontSize: 11.5 }} onClick={() => setRespTab('headers')}>Headers</button>
                  <button className={`tab2${respTab === 'ts' ? ' is-active' : ''}`} style={{ padding: '4px 10px', fontSize: 11.5 }} onClick={() => setRespTab('ts')} title="根据响应结构生成 TypeScript 接口">TS 类型</button>
                  <button className={`tab2${respTab === 'md' ? ' is-active' : ''}`} style={{ padding: '4px 10px', fontSize: 11.5 }} onClick={() => setRespTab('md')} title="把响应转成 Markdown 表格，可直接粘进禅道/群消息">表格</button>
                  {jsonLeaves.length > 0 && (
                    <button
                      className="tab2"
                      style={{ padding: '4px 10px', fontSize: 11.5 }}
                      title="从响应里挑一个字段，存成 {{变量}}，后面的请求就能直接引用"
                      onClick={() => { setPickTarget(null); setPickVarName(''); setPickQuery(''); setPickOpen(true); }}
                    >
                      提取字段
                    </button>
                  )}
                  {snap && (
                    <button
                      className="tab2"
                      style={{ padding: '4px 10px', fontSize: 11.5 }}
                      title="和上次保存的结构快照比一下（只比字段与类型，不比值）"
                      onClick={compareSnapshot}
                    >
                      比对结构
                    </button>
                  )}
                  <details className="api-more">
                    <summary className="tab2 api-more-btn" title="更多响应操作">更多</summary>
                    <div className="api-more-menu">
                      <button className="api-more-item" onClick={(e) => { (e.currentTarget.closest('details') as HTMLDetailsElement).open = false; saveSnapshot(); }}>
                        {snap ? '重存结构快照' : '存结构快照'}
                      </button>
                      {jsonLeaves.length > 0 && (
                        <button className="api-more-item" onClick={(e) => { (e.currentTarget.closest('details') as HTMLDetailsElement).open = false; setPickTarget(null); setPickVarName(''); setPickQuery(''); setPickOpen(true); }}>
                          提取字段 → 变量
                        </button>
                      )}
                      {response.body.trim().startsWith('{') && (
                        <>
                          <div className="api-more-sep" />
                          <button className="api-more-item" onClick={(e) => { (e.currentTarget.closest('details') as HTMLDetailsElement).open = false; { openToolboxTool('jsonRepair', response.body); useStore.getState().requestNavigate('toolbox'); } }}>去工具箱 · JSON 转化</button>
                          <button className="api-more-item" onClick={(e) => { (e.currentTarget.closest('details') as HTMLDetailsElement).open = false; { openToolboxTool('jsonDiff', response.body); useStore.getState().requestNavigate('toolbox'); } }}>去工具箱 · JSON 对比</button>
                          <button className="api-more-item" onClick={(e) => { (e.currentTarget.closest('details') as HTMLDetailsElement).open = false; { openToolboxTool('yaml', response.body); useStore.getState().requestNavigate('toolbox'); } }}>去工具箱 · YAML</button>
                        </>
                      )}
                      <div className="api-more-sep" />
                      <button className="api-more-item" onClick={(e) => { (e.currentTarget.closest('details') as HTMLDetailsElement).open = false; navigator.clipboard.writeText(response.body); }}>复制响应内容</button>
                      <button className="api-more-item" onClick={(e) => { (e.currentTarget.closest('details') as HTMLDetailsElement).open = false; saveResponseBody(); }}>另存为文件（.txt/.json）</button>
                    </div>
                  </details>
                </div>
              )}
            >
              {!response ? (
                <Empty
                  compact
                  icon={<Icons.terminal size={20} />}
                  title="还没有响应"
                  desc="填好地址后点右上角「发送」，响应体会显示在这里；JSON 会自动格式化"
                />
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, position: 'relative' }}>
                  <button
                    className="resp-copy-float"
                    title="复制整个响应体"
                    aria-label="复制整个响应体"
                    onClick={copyResponseBody}
                  >
                    <Icons.copy size={13} />
                  </button>
                  <div className="resp-meta">
                    <span className={`resp-status ${response.status < 400 ? 'is-ok' : 'is-bad'}`}>
                      {response.status} {response.statusText}
                    </span>
                    <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      {response.timeMs} ms · {(response.size / 1024).toFixed(1)} KB
                    </span>
                  </div>
                  {assertResults.length > 0 && (
                    <div className={`assert-bar${assertResults.every(a => a.ok) ? ' is-ok' : ' is-bad'}`}>
                      <div className="assert-bar-head">
                        断言 {assertResults.filter(a => a.ok).length} / {assertResults.length}
                        {assertResults.every(a => a.ok) ? ' 全部通过' : ' 有失败项'}
                      </div>
                      <div className="assert-list">
                        {assertResults.map((a, i) => (
                          <div key={i} className={`assert-row${a.ok ? ' is-ok' : ' is-bad'}`}>
                            <span className="assert-flag">{a.ok ? '✓' : '✗'}</span>
                            <span className="assert-name">{a.name}</span>
                            <span className="assert-detail">{a.detail}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  {(error || (response && response.status >= 400) || assertResults.some(a => !a.ok)) && (
                    <AiExplainFailure
                      collection="apiHistory"
                      request={{ method: req.method, url: req.url }}
                      response={response}
                      assertResults={assertResults}
                      error={error}
                    />
                  )}
                  {schemaDiff && (
                    <div className={`assert-bar${!schemaDiff.comparable ? ' is-bad' : isSameStructure(schemaDiff) ? ' is-ok' : ' is-bad'}`}>
                      <div className="assert-bar-head">
                        <span>
                          结构比对：
                          {!schemaDiff.comparable
                            ? '响应不是 JSON，无法比对'
                            : isSameStructure(schemaDiff)
                              ? '与快照一致'
                              : `新增 ${schemaDiff.added.length} · 缺失 ${schemaDiff.removed.length} · 类型变化 ${schemaDiff.changed.length}`}
                        </span>
                        {req.snapshot && (
                          <span className="text-sm text-muted" style={{ marginLeft: 'auto', fontWeight: 400 }}>
                            快照于 {formatRecent(req.snapshot.at)}
                          </span>
                        )}
                      </div>
                      <div className="assert-list">
                        {schemaDiff.added.slice(0, 20).map(p => (
                          <div key={`a-${p}`} className="assert-row">
                            <span className="assert-flag">＋</span>
                            <span className="assert-name">{p}</span>
                            <span className="assert-detail">新增字段</span>
                          </div>
                        ))}
                        {schemaDiff.removed.slice(0, 20).map(p => (
                          <div key={`r-${p}`} className="assert-row is-bad">
                            <span className="assert-flag">－</span>
                            <span className="assert-name">{p}</span>
                            <span className="assert-detail">快照里有、这次没有</span>
                          </div>
                        ))}
                        {schemaDiff.changed.slice(0, 20).map(c => (
                          <div key={`c-${c.path}`} className="assert-row is-bad">
                            <span className="assert-flag">≠</span>
                            <span className="assert-name">{c.path}</span>
                            <span className="assert-detail">{c.from} → {c.to}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  {respTab === 'body' ? (
                    <>
                      {/* U3b：响应体走统一代码块（JSON 自动美化 + 按行折叠 + 行号）；
                          外层详情区不再叠第二条滚动条，长行折行（样式见 99-additions 的 .api-resp-detail） */}
                      <div className="api-resp-detail">
                        <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 6 }}>
                          <ShareForModelButton source={shareSource} previewable />
                        </div>
                        {prettyBody
                          /* 2026-12-15：保留 .code2 作为响应体锚点（打包版回归 ui-round9 用它判断「拿到响应」），
                             旧 UI 换成统一 CodeBlock 后该标记一度丢失，响应本身正常但回归误判。 */
                          ? <div className="code2 api-resp-code-anchor"><CodeBlock code={prettyBody} lang="json" collapseAt={30} /></div>
                          : <div className="api-resp-empty">（空响应体）</div>}
                      </div>
                      {response && (
                        <AiSuggestAssertions
                          collection="apiHistory"
                          request={{ method: req.method, url: req.url }}
                          response={response}
                          onApply={applyAiAssertions}
                        />
                      )}
                    </>
                  ) : respTab === 'ts' ? (
                    codegen ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div style={{ display: 'flex', gap: 8 }}>
                          <button className="btn btn-secondary btn-sm" onClick={() => navigator.clipboard.writeText(codegen.ts)}>复制类型</button>
                          <span className="text-sm text-muted" style={{ alignSelf: 'center' }}>按响应结构生成，字段类型冲突时降级为 unknown</span>
                        </div>
                        <div className="api-resp-detail">
                          <CodeBlock code={codegen.ts} lang="ts" collapseAt={30} />
                        </div>
                      </div>
                    ) : (
                      <Empty compact icon={<Icons.terminal size={20} />} title="响应不是 JSON" desc="只有 JSON 响应才能生成 TypeScript 类型" />
                    )
                  ) : respTab === 'md' ? (
                    codegen ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div style={{ display: 'flex', gap: 8 }}>
                          <button className="btn btn-secondary btn-sm" onClick={() => navigator.clipboard.writeText(codegen.md)}>复制表格</button>
                          <span className="text-sm text-muted" style={{ alignSelf: 'center' }}>可直接粘进禅道、周报或群消息</span>
                        </div>
                        <div className="api-resp-detail">
                          <CodeBlock code={codegen.md} lang="text" collapseAt={30} />
                        </div>
                      </div>
                    ) : (
                      <Empty compact icon={<Icons.terminal size={20} />} title="响应不是 JSON" desc="只有 JSON 响应才能转成表格" />
                    )
                  ) : (
                    <div style={{ maxHeight: '46vh', overflow: 'auto' }}>
                      <table className="kv">
                        <tbody>
                          {Object.entries(response.headers).map(([k, v]) => (
                            <tr key={k}><td>{k}</td><td><code>{v}</code></td></tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </Panel>
          </div>
        </div>
      </Page>

      {/* 从响应提取字段 → 变量 */}
      <Modal
        open={pickOpen}
        onClose={() => { setPickOpen(false); setPickTarget(null); }}
        title="从响应提取字段"
        footer={(
          <>
            <button className="btn btn-secondary" onClick={() => { setPickOpen(false); setPickTarget(null); }}>取消</button>
            <button className="btn btn-primary" disabled={!pickTarget} onClick={savePickedVariable}>
              存为变量
            </button>
          </>
        )}
      >
        <div className="pick-var">
          <SearchBox value={pickQuery} onChange={setPickQuery} placeholder="搜索字段路径，例如 token" />
          <div className="pick-var-list">
            {pickFiltered.length === 0 && <div className="pick-var-empty">没有匹配的字段</div>}
            {pickFiltered.map(l => (
              <button
                key={l.path}
                type="button"
                className={`pick-var-row${pickTarget && pickTarget.path === l.path ? ' is-on' : ''}`}
                onClick={() => { setPickTarget({ path: l.path, name: l.name, value: l.value }); setPickVarName(l.name); }}
              >
                <span className="pick-var-path">{l.path}</span>
                <span className={`pick-var-type is-${l.type}`}>{l.type}</span>
                <span className="pick-var-value">{l.preview}</span>
              </button>
            ))}
          </div>
          {pickTarget && (
            <div className="pick-var-name">
              <span>变量名</span>
              <input
                value={pickVarName}
                onChange={e => setPickVarName(e.target.value)}
                placeholder={pickTarget.name}
                autoFocus
              />
              <span className="text-sm text-muted">
                之后在地址/请求头/请求体里写 {'{{'}{pickVarName.trim() || pickTarget.name}{'}}'}
              </span>
            </div>
          )}
        </div>
      </Modal>

      {/* 从 cURL 导入 */}
      <Modal
        open={curlOpen}
        onClose={() => setCurlOpen(false)}
        title="从 cURL 导入"
        footer={
          <>
            <button className="btn btn-secondary" onClick={() => setCurlOpen(false)}>取消</button>
            {!curlPreview && (
              <button
                className="btn btn-primary"
                disabled={!curlText.trim()}
                onClick={() => {
                  const r = parseCurl(curlText);
                  if (!r.ok) { setCurlError(r.error); return; }
                  setCurlError('');
                  setCurlPreview({
                    method: r.request.method,
                    url: r.request.url,
                    headers: r.request.headers,
                    body: r.request.body,
                    bodyType: r.request.bodyType,
                    rawContentType: r.request.rawContentType,
                    warnings: r.warnings || [],
                  });
                }}
              >
                解析并预览
              </button>
            )}
            {curlPreview && (
              <>
                <button className="btn btn-secondary" onClick={() => setCurlPreview(null)}>返回修改</button>
                <button
                  className="btn btn-primary"
                  onClick={() => {
                    const pv = curlPreview;
                    setReq(prev => ({
                      ...prev,
                      method: pv.method,
                      url: pv.url,
                      headers: pv.headers,
                      body: pv.body,
                      bodyType: pv.bodyType as typeof prev.bodyType,
                      rawContentType: pv.rawContentType,
                    }));
                    setResponse(null);
                    setSchemaDiff(null);
                    setError('');
                    setCurlError('');
                    setCurlText('');
                    setCurlPreview(null);
                    setCurlOpen(false);
                    if (pv.warnings.length) flashNotice(pv.warnings.join("；"));
                    else flashNotice('已导入 curl');
                  }}
                >
                  确认填入
                </button>
              </>
            )}
          </>
        }
      >
        <div className="curl-import">
          <div className="form-group">
            <label>curl 命令</label>
            <textarea
              className="curl-input"
              value={curlText}
              onChange={e => { setCurlText(e.target.value); setCurlError(''); }}
              rows={8}
              spellCheck={false}
              placeholder={`curl -X POST 'https://api.example.com/users' \\\n  -H 'Content-Type: application/json' \\\n  --data-raw '{"name":"张三"}'`}
              autoFocus aria-label="curl 命令" />
            <div className="input-hint">
              支持 <code>-X</code> / <code>-H</code> / <code>-d</code> / <code>--data-raw</code> /
              <code>--data-urlencode</code> / <code>-F</code> / <code>-b</code> / <code>-u</code> /
              <code>-G</code>；<code>{'{{变量}}'}</code> 原样保留。多行（含 <code>\</code> 或 <code>^</code> 续行）也能识别。
            </div>
          </div>
          {curlError && (
            <div className="pill pill-bad" style={{ padding: '8px 12px', borderRadius: 8, fontWeight: 400, whiteSpace: 'pre-wrap' }}>
              {curlError}
            </div>
          )}

          {curlPreview && (
            <div className="curl-preview">
              <div className="curl-preview-head">
                <span className="pill pill-ok">解析结果</span>
                <span className="text-sm text-muted">确认无误再填入编辑器</span>
              </div>
              <div className="curl-preview-grid">
                <span>方法</span><b>{curlPreview.method}</b>
                <span>地址</span><b className="curl-preview-url" title={curlPreview.url}>{curlPreview.url}</b>
                <span>请求头</span><b>{String(curlPreview.headers || "").split("\n").filter(Boolean).length} 条</b>
                <span>请求体</span>
                <b>{
                  curlPreview.bodyType === "none"
                    ? "无"
                    : `${{ json: "JSON", form: "表单", multipart: "文件/表单", raw: "原文" }[curlPreview.bodyType] || curlPreview.bodyType}` +
                      (curlPreview.bodyType === "multipart"
                        ? `（${String(curlPreview.body || "").split("\n").filter(Boolean).length} 个字段）`
                        : curlPreview.bodyType === "form"
                          ? `（${String(curlPreview.body || "").split("\n").filter(Boolean).length} 个字段）`
                          : `（${String(curlPreview.body || "").length} 字符）`)
                }</b>
              </div>
              {curlPreview.warnings.length > 0 && (
                <ul className="curl-preview-warn">
                  {curlPreview.warnings.map((w, i) => <li key={i}>{w}</li>)}
                </ul>
              )}
              {curlPreview.body && (
                <pre className="curl-preview-body">{String(curlPreview.body).slice(0, 600)}{String(curlPreview.body).length > 600 ? "\n…（已截断）" : ""}</pre>
              )}
            </div>
          )}
        </div>
      </Modal>

      {/* 从 Postman / Apifox 导入集合 */}
      <Modal
        open={impOpen}
        onClose={() => setImpOpen(false)}
        title="从 Postman / Apifox 导入"
        className="modal-wide"
        size="lg"
        footer={
          <>
            <button className="btn btn-secondary" onClick={() => setImpOpen(false)}>取消</button>
            {!impPreview && (
              <button className="btn btn-primary" disabled={!impText.trim() || impBusy} onClick={parseImport}>
                解析并预览
              </button>
            )}
            {impPreview && (
              <>
                <button className="btn btn-secondary" onClick={() => setImpPreview(null)}>返回修改</button>
                <button className="btn btn-primary" disabled={impBusy} onClick={() => void doImport()}>
                  {impBusy ? '导入中…' : `导入 ${impPreview.ok ? impPreview.requests.length : 0} 个请求`}
                </button>
              </>
            )}
          </>
        }
      >
        <div className="coll-import">
          <div className="form-group">
            <label>集合 JSON</label>
            <textarea
              className="curl-input"
              value={impText}
              onChange={e => { setImpText(e.target.value); setImpErr(''); setImpPreview(null); }}
              rows={9}
              spellCheck={false}
              placeholder={'{\n  "info": { "name": "我的接口", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },\n  "item": [ … ]\n}'}
              autoFocus
              aria-label="集合 JSON"
            />
          </div>
          <div className="coll-import-file">
            <button className="btn btn-secondary btn-sm" onClick={() => void pickCollectionFile()}>
              <Icons.folder size={13} /> 选择文件…
            </button>
            {impFile && <span className="text-sm text-muted api-ellipsis" title={impFile}>{impFile}</span>}
          </div>
          <div className="input-hint">
            Postman：Collection v2.1 / v2.0；Apifox：导出选「Postman 格式」。文件夹会保留成「分组」，
            <code>{'{{变量}}'}</code> 原样保留，集合 / 文件夹变量可以顺便存成环境。
          </div>

          {impErr && (
            <div className="pill pill-bad" style={{ padding: '8px 12px', borderRadius: 8, fontWeight: 400, whiteSpace: 'pre-wrap', marginTop: 10 }}>
              {impErr}
            </div>
          )}

          {impPreview && impPreview.ok && (
            <div className="coll-preview">
              <div className="coll-preview-head">
                <span className="pill pill-ok">解析结果</span>
                <b>{impPreview.collectionName}</b>
                <span className="text-sm text-muted">
                  {impPreview.requests.length} 个请求 · {impPreview.groups.length} 个分组
                </span>
              </div>
              <div className="coll-chips">
                {impGroupRows.map(([g, n]) => (
                  <span key={g || '(root)'} className="coll-chip">
                    {g || '未分组'}<em>{n}</em>
                  </span>
                ))}
              </div>
              {impPreview.variables.trim() !== '' && (
                <label className="coll-env">
                  <input type="checkbox" checked={impAsEnv} onChange={e => setImpAsEnv(e.target.checked)} />
                  <span>
                    把 {impPreview.variables.split('\n').filter(Boolean).length} 个集合变量存成环境
                    <span className="text-sm text-muted">（新环境，可在「环境」里继续改）</span>
                  </span>
                </label>
              )}
              <div className="coll-strategy">
                <span className="coll-strategy-t">同名接口（方法 + 地址相同）怎么处理：</span>
                {([
                  ['skip', '跳过，只导入新的（默认）'],
                  ['overwrite', '覆盖已有的（保留原勾选状态）'],
                  ['duplicate', '都保留，加「（导入）」后缀'],
                ] as [MergeStrategy, string][]).map(([v, t]) => (
                  <label key={v}>
                    <input type="radio" name="imp-strategy" checked={impStrategy === v} onChange={() => setImpStrategy(v)} />
                    {t}
                  </label>
                ))}
              </div>
              {impPreview.warnings.length > 0 && (
                <ul className="coll-preview-warn">
                  {impPreview.warnings.slice(0, 12).map((w, i) => <li key={i}>{w}</li>)}
                  {impPreview.warnings.length > 12 && <li>…另有 {impPreview.warnings.length - 12} 条提示</li>}
                </ul>
              )}
            </div>
          )}
        </div>
      </Modal>

      {/* 环境变量管理 */}
      <Modal
        open={envOpen}
        onClose={() => { setEnvOpen(false); setEnvDraft(null); }}
        title="环境变量"
        footer={
          <>
            <button className="btn btn-secondary" onClick={() => { setEnvOpen(false); setEnvDraft(null); }}>取消</button>
            <button className="btn btn-primary" onClick={saveEnv} disabled={!envDraft || !envDraft.name.trim()}>保存</button>
          </>
        }
      >
        {envs.length > 0 && (
          <div className="preset-list" style={{ marginBottom: 16 }}>
            {envs.map(e => (
              <div key={e.id} className="preset-row">
                <button className="preset-name" style={{ background: 'none', border: 0, cursor: 'pointer' }} onClick={() => setEnvDraft(e)}>
                  {e.name}
                </button>
                <span className="preset-desc">{e.vars.split('\n').filter(Boolean).join(' · ') || '（无变量）'}</span>
                <button className="ibtn" title="删除环境" onClick={() => removeEnv(e.id)}>
                  <Icons.trash size={12} />
                </button>
              </div>
            ))}
          </div>
        )}

        {envDraft ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="form-group">
              <label>环境名称</label>
              <input
                value={envDraft.name}
                onChange={ev => setEnvDraft({ ...envDraft, name: ev.target.value })}
                placeholder="例如：测试环境"
                autoFocus aria-label="环境名称" />
            </div>
            <div className="form-group">
              <label>变量（每行 key=value）</label>
              <textarea
                value={envDraft.vars}
                onChange={ev => setEnvDraft({ ...envDraft, vars: ev.target.value })}
                rows={6}
                style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}
                placeholder={'baseUrl=https://test.example.com\ntoken=abc123'} aria-label="变量（每行 key=value）" />
            </div>
          </div>
        ) : (
          <button className="btn btn-secondary btn-sm" onClick={() => setEnvDraft({ id: '', name: '', vars: 'baseUrl=', updatedAt: '' })}>
            <Icons.plus size={12} /> 新建环境
          </button>
        )}
      </Modal>

      <Modal
        open={batchOpen}
        onClose={() => setBatchOpen(false)}
        title={resultSet ? `回归结果 · ${resultSet.name}` : '批量运行结果'}
        footer={(
          <>
            <button className="btn btn-ghost btn-sm" onClick={() => void copyBatchReport()} disabled={batchRows.length === 0}>
              复制 Markdown
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => void saveBatchReport()} disabled={batchRows.length === 0}>
              保存 .md
            </button>
            <button className="btn btn-secondary" onClick={() => setBatchOpen(false)}>关闭</button>
          </>
        )}
      >
        {batchRows.length === 0 ? (
          <div className="pg-sub">正在运行…</div>
        ) : (
          <>
            <div className="batch-summary">
              <span className={`batch-pass${batchRows.filter(r => r.ok).length === batchRows.length ? ' is-all' : ''}`}>
                通过 {batchRows.filter(r => r.ok).length} / {batchRows.length}
              </span>
              <span className="pg-sub" style={{ marginTop: 0 }}>
                失败 {batchRows.filter(r => !r.ok).length} 条
                {batchStartedAt && batchFinishedAt ? ` · 总耗时 ${((batchFinishedAt - batchStartedAt) / 1000).toFixed(1)}s` : ''}
              </span>
              {diffs && (
                <span className={`batch-diff${diffAlerts(diffs) > 0 ? ' is-alert' : ''}`}>
                  {diffs.some(d => d.kind !== 'added')
                    ? (diffAlerts(diffs) > 0
                      ? `较上次：${diffAlerts(diffs)} 条变差（${diffs.filter(d => d.kind === 'new-fail').length} 新失败 / ${diffs.filter(d => d.kind === 'gone').length} 已移除）`
                      : '较上次：没有变差')
                    : '首次运行，已记为基线'}
                </span>
              )}
              {!diffs && baseline === null && resultSet && (
                <span className="batch-diff">首次运行，已记为基线</span>
              )}
            </div>
            <div className="batch-list">
              {batchRows.map(r => {
                const d = diffs?.find(x => x.id === r.id);
                return (
                <div key={r.id} className={`batch-row${r.ok ? ' is-ok' : ' is-bad'}`}>
                  <span className="batch-flag">{r.ok ? '✓' : '✗'}</span>
                  <span className={`method m-${r.method}`}>{r.method}</span>
                  <span className="batch-name" title={r.url}>{r.name || r.url}</span>
                  {d && (
                    <span
                      className={`batch-diff-tag is-${d.kind}`}
                      title={[
                        DIFF_LABEL[d.kind],
                        d.statusChanged ? '状态码变了' : '',
                        d.timeDeltaMs !== null && Math.abs(d.timeDeltaMs) >= 50
                          ? `耗时 ${d.timeDeltaMs > 0 ? '+' : ''}${d.timeDeltaMs}ms`
                          : '',
                      ].filter(Boolean).join(' · ')}
                    >
                      {DIFF_LABEL[d.kind]}
                      {d.timeDeltaMs !== null && Math.abs(d.timeDeltaMs) >= 50 && (
                        <b className={d.timeDeltaMs > 0 ? 'is-slow' : 'is-fast'}>
                          {d.timeDeltaMs > 0 ? '+' : ''}{d.timeDeltaMs}ms
                        </b>
                      )}
                    </span>
                  )}
                  <span className="batch-meta">
                    {r.error ? r.error : `${r.status} · ${r.timeMs}ms`}
                  </span>
                  {r.asserts.length > 0 && (
                    <span className="batch-asserts">
                      断言 {r.asserts.filter(a => a.ok).length}/{r.asserts.length}
                    </span>
                  )}
                  {r.extracted && (
                    <span className="batch-extract" title={Object.entries(r.extracted).map(([k, v]) => `${k}=${v}`).join('\n')}>
                      ↓ {Object.keys(r.extracted).join(', ')}
                    </span>
                  )}
                  {r.extractMissing && (
                    <span className="batch-extract is-miss" title={`没取到：${r.extractMissing.join(', ')}`}>
                      ⚠ {r.extractMissing.join(', ')}
                    </span>
                  )}
                </div>
                );
              })}
            </div>
          </>
        )}
      </Modal>

      {/* 回归任务：把一组请求存成集合，定时自动跑，并与上次比对 */}
      <Modal
        open={regOpen}
        onClose={() => setRegOpen(false)}
        title="接口回归"
        className="reg-modal"
        size="lg"
        footer={<button className="btn btn-secondary" onClick={() => setRegOpen(false)}>关闭</button>}
      >
        <div className="reg-new">
          <input
            className="reg-new-name"
            value={regNewName}
            onChange={e => setRegNewName(e.target.value)}
            placeholder={`回归集名称（默认「回归集 ${regSets.items.length + 1}」）`}
            aria-label="回归集名称"
          />
          <select
            value={regNewInterval}
            onChange={e => setRegNewInterval(Number(e.target.value))}
            aria-label="回归间隔"
          >
            {REGRESSION_INTERVALS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <button
            className="btn btn-primary btn-sm"
            disabled={picked.size === 0}
            onClick={() => void saveAsRegression()}
            title={picked.size === 0 ? '先在左侧勾选请求' : '按当前勾选顺序保存'}
          >
            用已选 {picked.size} 个请求新建
          </button>
        </div>
        <div className="reg-hint">
          按勾选顺序依次发送；上一步「提取变量」的值会喂给下一步。定时只在应用打开时执行，
          错过的那次会在下次启动后立即补跑。
        </div>

        {regSets.items.length === 0 ? (
          <div className="api-side-empty">还没有回归集。在左侧勾选几个请求，点「存为回归集」。</div>
        ) : (
          <div className="reg-list">
            {regSets.items.map((s) => {
              const lastRun = latestRunOf(regRuns.items, s.id);
              const summary = lastRun ? summarizeRun(lastRun.steps) : null;
              return (
                <div key={s.id} className="reg-row">
                  <label className="wk-check" title="开启后按间隔自动跑">
                    <input
                      type="checkbox"
                      checked={s.enabled}
                      onChange={e => void patchRegression(s.id, { enabled: e.target.checked })}
                    />
                  </label>
                  <div className="reg-main">
                    <div className="reg-name">{s.name}</div>
                    <div className="reg-sub">
                      {s.requestIds.length} 个请求
                      {lastRun
                        ? ` · 上次 ${formatRecent(lastRun.at)} · 通过 ${summary!.pass}/${summary!.total}`
                        : ' · 还没跑过'}
                    </div>
                  </div>
                  <select
                    className="reg-interval"
                    value={s.intervalMin}
                    onChange={e => void patchRegression(s.id, { intervalMin: Number(e.target.value) })}
                    aria-label={`${s.name} 的间隔`}
                  >
                    {REGRESSION_INTERVALS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                  <span className={`reg-status${s.lastStatus === 'pass' ? ' is-ok' : s.lastStatus === 'fail' ? ' is-bad' : ''}`}>
                    {s.lastStatus === 'pass' ? '通过' : s.lastStatus === 'fail' ? '有失败' : '—'}
                  </span>
                  <button
                    className="btn btn-sm btn-secondary"
                    disabled={regBusyId === s.id}
                    onClick={() => void runRegression(s)}
                  >
                    {regBusyId === s.id ? '运行中…' : '立即运行'}
                  </button>
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={() => ask({
                      title: '删除回归集',
                      message: `删除「${s.name}」？它的历史结果也会一起清掉（请求本身不会删）。`,
                      confirmText: '删除',
                      danger: true,
                      onOk: () => removeRegression(s.id),
                    })}
                  >
                    删除
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </Modal>

      {confirmNode}

      {/* 名称弹窗：保存请求 / 修改名称共用（列表里不再有输入框） */}
      {nameDlg.open && (
        <div className="api-dlg-mask" onClick={() => setNameDlg({ open: false, mode: 'save', value: '' })} role="dialog" aria-modal="true" aria-label={nameDlg.mode === 'save' ? '保存请求' : '修改名称'}>
          <div className="api-dlg" onClick={(e) => e.stopPropagation()}>
            <div className="api-dlg-head">{nameDlg.mode === 'save' ? '保存请求' : '修改名称'}</div>
            <div className="api-dlg-body">
              <label className="api-dlg-label" htmlFor="api-name-dlg">名称（可留空，默认「未命名」）</label>
              <input
                id="api-name-dlg"
                className="api-dlg-input"
                autoFocus
                value={nameDlg.value}
                placeholder="例如：获取标准分页"
                onChange={(e) => setNameDlg((d) => ({ ...d, value: e.target.value }))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') { e.preventDefault(); void confirmName(); }
                  if (e.key === 'Escape') { e.preventDefault(); setNameDlg({ open: false, mode: 'save', value: '' }); }
                }} aria-label="名称" />
            </div>
            <div className="api-dlg-foot">
              <button className="btn btn-ghost btn-sm" onClick={() => setNameDlg({ open: false, mode: 'save', value: '' })}>取消</button>
              <button className="btn btn-primary btn-sm" onClick={() => void confirmName()}>确定</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
