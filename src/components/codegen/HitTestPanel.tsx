/**
 * ▶ 校验面板（CDP 点验 / `el:hit-test`）—— 1.37.0（S3）
 *
 * 契约：`docs/契约-元素库-A0A1A2.md` 的 [A2-1]/[A2-3]/[A2-4]/[A2-14]；
 * 交互与视觉：`docs/方案-元素库-A0A1A2-界面.md` §0-§5。
 *
 * 三条不许违反的口径（都翻了车才会被发现的类型）：
 *
 * 1. **「没验」不许显示成「没命中」**（[A2-4]）：通道失败（`success:false`）走 `failed` 状态，
 *    该状态**不显示任何命中数字**，只给错误文案 + 错误码 + 日志尾部入口。
 * 2. **点验是近似实现**（[A2-7]）：`approx:true`（text / role / pw）时结论旁必须挂
 *    「近似口径（与 Playwright 实现不完全等价）」，且**不许**写「已验证 / 等价」。
 * 3. **不写库**（[A2-14] 证伪形态）：本组件不碰 `pomPages`，也不回填 `hitCount / checkedAt`
 *    （那是「试跑」`el:trial-run` 的唯一职责）。所以这里没有任何 `save` 调用。
 *
 * 状态机：**12 态**，与 `el:hit-test` 的事实字段一一对应，没有孤立状态（见 `hitViewOf` 的注释）：
 *   - 7 个 `reason` → 8 个渲染分支（`ok` 按 `total === 1` / `total > 1` 拆两档，
 *     且 `not-visible` **优先于** `ok`，因为前者的条件更具体）；
 *   - 4 个非 reason 状态：`idle`（本地态）/ `connecting`（请求在飞）/ `failed`（`success:false`）/
 *     `session-ended`（`session.open === false`）。
 *
 * ⚠️ 「shadow DOM」**不是**独立状态：`ElHitReason` 只有 7 个取值，主进程也不探测 shadow root
 * （`HIT_SCRIPT` 在 main frame 的 `document` 上 query）。给它造一个永远触发不到的状态分支，
 * 就正是验收里要禁的「孤立状态」。所以它落在**常驻说明行**里（[N-2] 的固定说明，见下），
 * 与 `iframe-only` 状态同源、同时可见。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

import { Icons } from '../ui';
import type { ElHitSession, ElHitTestInput, ElHitTestResult, ElProfileBucketListResult } from '../../types';
import { HIT_NOTE_IFRAME, HIT_NOTE_TRIAL, hitSummaryOf, hitViewOf, runLabelOf } from './hitPanelModel';
import { narrowOptions, suggestionForNth } from './hitSuggestion';
import { PanelNote } from './elGroup';
import { EL_WORK_DIR_KEY } from './pomModel';
import type { PomElementRow } from './pomModel';

/* 状态机与文案已下沉到 `hitPanelModel.ts`（纯函数，可单测）。

   组件只做三件事：调 IPC、按 `hitViewOf()` 的结果渲染、把「结束校验」收干净。
   **不许**在这里再写一套 reason → 文案的 if：那会让状态判断散成两处（[A2-1] 的
   「三份状态判断必然漂移」是同一条教训）。 */

/* ================================================================
   组件
   ================================================================ */

type CallResult =
  | { ok: true; data: ElHitTestResult }
  | { ok: false; fail: { error: string; code?: string } };

/** 直接复用渲染层 IPC 类型，避免本地再抄一份字段导致 killed:boolean 这类漂移 */
type BrowserSessionData = NonNullable<Awaited<ReturnType<typeof window.electronAPI.elBrowserSession>>['data']>;

/** `el:browser-session status` 的开放判定：source='hit' 已收窄范围，只认 sessions 里的 hit 行 */
function hitSessionOpen(data?: BrowserSessionData): boolean {
  if (!data) return false;
  const rows = Array.isArray(data.sessions)
    ? data.sessions
    : (data.session?.sessions || []);
  const hit = rows.find((s) => s && s.source === 'hit');
  return hit ? hit.open === true : false;
}

export interface HitTestPanelProps {
  /** 库里的页面 id（`pageSaved === false` 时不用它） */
  pageId: string;
  /** 当前草稿页面地址（baseUrl） */
  baseUrl: string;
  elements: PomElementRow[];
  /** 这个页面是否已经存进库：存过才用「库里那条」来源（pageId + elementId），否则用草稿来源 */
  pageSaved: boolean;
  /**
   * 1.43.0：**库里那一版的元素**（`items.find(p => p.id === draft.id)?.elements ?? []`）。
   *
   * 为什么需要它（用户反馈的原话：「只会检验第一个，后面都不行」）：
   * 以前只用页面级的 `pageSaved` 判断来源，于是「页面存过 + 又改了元素（或新加了元素）」
   * 时，第 1 条因为没改过 → 命中；后面改过的条目会**按库里的旧定位器**验，
   * 新加的条目直接回「这条元素在元素库中不存在」→ 批量校验在第 2 条就中断。
   *
   * 现在按**每条元素**判：与库里那份逐字段一致才用库来源（库是真值），
   * 有改动 / 库里没有 → 用草稿来源（验的就是屏幕上你正在改的那条）。这也顺带修掉
   * 「改了定位器却没保存，点验结论是旧定位器的」这类假红。
   */
  savedElements?: PomElementRow[];
  /**
   * 1.43.0（借鉴清单 C3）：把「收窄到第 N 个」写回元素表。
   *
   * 面板自己不写库、也不改父层 state（[A2-14]），只把 patch 交上去 ——
   * 真正的写入在 `ElementLibTab.patchElement()`（它才是草稿的唯一 owner）。
   * 不传则不渲染这一排按钮（单测里常见）。
   */
  onApplySuggestion?: (id: string, patch: Partial<PomElementRow>) => void;
  addToast?: (msg: string, type?: 'info' | 'success' | 'error') => void;
  /**
   * 1.40（方案 §3.2 决策 1）：把「组头摘要那一截」上抛给父组件（`ElGroup` 的 `meta` 在父层渲染）。
   *
   * 与 `AuthCheckPanel` 的 `onSummary` **同一套机制**，理由也一样：面板的 `busy / fail / result / session`
   * 四个事实是本组件的内部 state（`ElGroup` 常挂不卸载，见 `elGroup.tsx` 文件头），
   * 父组件拿不到；把状态提到父层会把 12 态判定拆成两处，正是本文件第 41 行那条教训。
   *
   * 传的是 `hitSummaryOf(view)` 的结果（纯字符串），父组件只负责套族前缀 + 渲染，不再做判断。
   * 可选：单测里直接渲染本组件时不传也不会炸。
   */
  onSummary?: (detail: string) => void;
}

export function HitTestPanel({
  pageId,
  baseUrl,
  elements,
  pageSaved,
  savedElements,
  onApplySuggestion,
  addToast,
  onSummary,
}: HitTestPanelProps) {
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<{ error: string; code?: string } | null>(null);
  const [result, setResult] = useState<ElHitTestResult | null>(null);
  const [session, setSession] = useState<ElHitSession | null>(null);
  /** 串行进度：**只存内存**，不落库、不进 audit、不回填 hitCount */
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  /** 批量跑完的汇总（一条短句，不参与状态判定） */
  const [summary, setSummary] = useState('');
  const [logOpen, setLogOpen] = useState(false);
  const [logText, setLogText] = useState('');
  const [picked, setPicked] = useState('');
  /** 「关闭浏览器」只认 `el:browser-session status`，不再只看 `el:hit-test` 的 session.open */
  const [sessionOpen, setSessionOpen] = useState(false);
  const [sessionReason, setSessionReason] = useState('');
  const [stopBusy, setStopBusy] = useState(false);
  /** 关闭失败时保留 verdict，并把 reason 常驻在面板上（配日志入口） */
  const [stopFailure, setStopFailure] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const sectionRef = useRef<HTMLElement | null>(null);
  const runRef = useRef<HTMLButtonElement | null>(null);
  const stoppingRef = useRef(false);

  const view = hitViewOf({ busy, fail, result, session });

  /**
   * 1.40（方案 §3.2 决策 1）：组头摘要上抛。
   *
   * `hitSummaryOf` 是文案唯一真源（与本文件 12 态同一个模型文件），这里只做搬运 ——
   * 若在这段再写一遍 `if (state === …)`，摘要就成了第 13 份状态判断。
   *
   * 依赖项是**字符串** `summaryDetail` 而不是 `view` 对象：`view` 每次渲染都是新对象，
   * 用它会每次渲染都跑一遍 effect；字符串只在状态真变时才变。
   * 父层的 `setHitMeta` 又做了「同值不 set」的短路，所以不会形成 渲染→effect→setState→渲染 的环。
   */
  const summaryDetail = hitSummaryOf(view);
  useEffect(() => { onSummary?.(summaryDetail); }, [onSummary, summaryDetail]);

  /** 默认选第一条；元素被删/换页时回落到第一条（不让 select 变成空白） */
  const pickedId = useMemo(() => {
    if (picked && elements.some((e) => String(e.id || '') === picked)) return picked;
    return String(elements[0]?.id || '');
  }, [picked, elements]);

  const indexOfPicked = Math.max(0, elements.findIndex((e) => String(e.id || '') === pickedId));

  /**
   * 库里那一版元素（按 id 建索引）。
   *
   * `savedElements` **没传**（undefined）时保持 1.42 的旧行为（页面存过就一律走库来源）——
   * 调用方拿不到库里的那份时，「一致/不一致」无从判断，退化成老行为比瞎猜安全。
   * 传了（哪怕是空数组）就按**每条元素**判。
   */
  const hasSavedList = Array.isArray(savedElements);
  const savedById = useMemo(() => {
    const m = new Map<string, PomElementRow>();
    for (const s of savedElements || []) {
      const id = String(s.id || '');
      if (id) m.set(id, s);
    }
    return m;
  }, [savedElements]);

  /** 这条元素与库里那份是否逐字段一致（一致才有资格用「库来源」） */
  const sameAsSaved = useCallback(
    (el: PomElementRow): boolean => {
      const s = savedById.get(String(el.id || ''));
      if (!s) return false;
      return (
        String(s.kind || '') === String(el.kind || '') &&
        String(s.locator || '') === String(el.locator || '') &&
        String(s.role || '') === String(el.role || '')
      );
    },
    [savedById]
  );

  const bodyOf = useCallback((el: PomElementRow): ElHitTestInput => {
    const base = { op: 'verify' as const, url: baseUrl.trim() };
    const id = String(el.id || '');
    // [A2-2] 来源**恰好一组**。库里有且**与草稿一致**时用库来源（主进程按 id 取真值）；
    // 有改动 / 库里还没有这条 → 草稿来源（否则会踩「这条元素在元素库中不存在」，
    // 或者验的是旧定位器 —— 1.43.0 修的就是这两种「后面都不行」）。
    if (pageSaved && pageId && id && (!hasSavedList || sameAsSaved(el))) return { ...base, pageId, elementId: id };
    return {
      ...base,
      locator: el.locator,
      kind: el.kind,
      // t26（AR-4b）：可访问名与生成器**同口径** `String(x).trim()`。
      // 三条路径里面板这条最靠用户：用户敲 ` 提交 ` 带首尾空格时，不 trim 就会把空格发下去，
      // 而 Playwright 的 `getByRole(name)` 是**全等**匹配 → 库里写着「提交」的元素永远 0 命中，
      // 且报的是「没命中」而不是「名字带空格」（[A0-6] 那一类最难排查的假红）。
      // 只 trim 不改大小写、不做其它归一：可访问名区分大小写，与生成物保持一致。
      ...(el.kind === 'role' ? { roleName: String(el.role ?? '').trim() } : {}),
    };
  }, [baseUrl, pageId, pageSaved, sameAsSaved, hasSavedList]);

  const call = useCallback(async (input: ElHitTestInput): Promise<CallResult> => {
    try {
      const r = await window.electronAPI.elHitTest(input);
      if (r && r.success && r.data) {
        setSession(r.data.session);
        return { ok: true, data: r.data };
      }
      return { ok: false, fail: { error: (r && r.error) || '点验失败：主进程没有返回结果', code: r && r.code } };
    } catch (e) {
      return { ok: false, fail: { error: '点验调用失败：' + (e instanceof Error ? e.message : String(e)), code: 'ipc-error' } };
    }
  }, []);

  /** 会话状态：只读 `el:browser-session status(source:'hit')`，绝不拉起浏览器 */
  const refreshSessionStatus = useCallback(async () => {
    try {
      const r = await window.electronAPI.elBrowserSession({ op: 'status', source: 'hit' });
      if (!r.success) {
        setSessionOpen(false);
        return;
      }
      setSessionOpen(hitSessionOpen(r.data as BrowserSessionData | undefined));
      setSessionReason(r.data?.reason || '');
    } catch (e) {
      setSessionOpen(false);
      setSessionReason('读取浏览器会话失败：' + (e instanceof Error ? e.message : String(e)));
    }
  }, []);

  /** 挂载即问一次会话状态（`op:'status'` 只读，**绝不拉起浏览器**，见 [A2-5]） */
  useEffect(() => {
    let alive = true;
    void (async () => {
      const r = await call({ op: 'status' });
      if (!alive || !r.ok) return;
      setResult(null);
      setBusy(false);
      await refreshSessionStatus();
    })();
    return () => { alive = false; };
  }, [call, refreshSessionStatus]);

  const runOne = useCallback(async (el: PomElementRow) => {
    setBusy(true);
    setFail(null);
    setLogOpen(false);
    setSummary('');
    const r = await call(bodyOf(el));
    setBusy(false);
    if (r.ok) {
      setResult(r.data);
      await refreshSessionStatus();
      return true;
    }
    setFail(r.fail);
    setResult(null);
    return false;
  }, [bodyOf, call, refreshSessionStatus]);

  const onRun = useCallback(async () => {
    const el = elements[indexOfPicked];
    if (!el) {
      addToast?.('这个页面还没有元素，先加元素再校验', 'error');
      return;
    }
    setProgress(null);
    const ok = await runOne(el);
    if (ok) setProgress({ done: 1, total: 1 });
  }, [addToast, elements, indexOfPicked, runOne]);

  /**
   * 依次校验全部：**前端串行** `await` 每一条。
   *
   * 不能 `Promise.all`：主进程对异参并发直接回 `ERR.busy`（[A2-5]），并发只会得到一堆「正在运行」。
   * 也不能在后端加批量 op：`[A2-1]` 规定单次只验 1 条（批量归试跑）。所以「批量」= 这里的一个 for。
   */
  const onRunAll = useCallback(async () => {
    if (!elements.length) {
      addToast?.('这个页面还没有元素，先加元素再校验', 'error');
      return;
    }
    setBusy(true);
    setFail(null);
    setResult(null);
    setLogOpen(false);
    setSummary('');
    const tally = { ok: 0, miss: 0, other: 0 };
    setProgress({ done: 0, total: elements.length });
    for (let i = 0; i < elements.length; i += 1) {
      setProgress({ done: i + 1, total: elements.length });
      const r = await call(bodyOf(elements[i]));
      if (!r.ok) {
        // 硬失败（浏览器没起来 / 导航失败 / busy）立刻停：继续跑只会把同一条错误刷 12 遍
        setBusy(false);
        setFail(r.fail);
        return;
      }
      setResult(r.data);
      const reason = r.data.hit?.reason;
      if (reason === 'ok') tally.ok += 1;
      else if (reason === 'not-found') tally.miss += 1;
      else tally.other += 1;
    }
    setBusy(false);
    setSummary(
      `本轮：命中 ${tally.ok} / 未命中 ${tally.miss} / 其它 ${tally.other}（共 ${elements.length} 条；点验不写库）。`
        + '浏览器窗口会一直留着，页面上的红框就是命中的元素（最多框 20 个），看够了点「关闭浏览器」。',
    );
    await refreshSessionStatus();
  }, [addToast, bodyOf, call, elements, refreshSessionStatus]);

  /**
   * 关闭浏览器：按钮常显，仅请求在飞时防重复。
   * 成功才清结果/失败/进度/汇总/日志；失败保留 verdict，并把 reason 常驻 + 日志入口给用户。
   */
  const onStop = useCallback(async () => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;
    setStopBusy(true);
    try {
      const r = await window.electronAPI.elBrowserSession({ op: 'stop', source: 'hit' });
      if (r.success) {
        setResult(null);
        setFail(null);
        setProgress(null);
        setSummary('');
        setLogOpen(false);
        setLogText('');
        setStopFailure('');
        addToast?.(
          r.data?.alreadyStopped
            ? '浏览器已经关了'
            : `浏览器已关闭${r.data?.killed ? '（有进程是强制结束的）' : ''}`,
          'info',
        );
      } else {
        const reason = r.data?.reason || r.error || '关闭浏览器失败（主进程未给出原因）';
        setStopFailure(reason);
        addToast?.(reason, 'error');
      }
    } catch (e) {
      const reason = '关闭浏览器调用失败：' + (e instanceof Error ? e.message : String(e));
      setStopFailure(reason);
      addToast?.(reason, 'error');
    } finally {
      stoppingRef.current = false;
      setStopBusy(false);
      await refreshSessionStatus();
    }
  }, [addToast, refreshSessionStatus]);

  /** 失败态的日志尾部：复用既有 `log:tail`（**不加 IPC**，也不读文件系统） */
  const onLog = useCallback(async () => {
    if (logOpen) {
      setLogOpen(false);
      return;
    }
    try {
      const r = await window.electronAPI.logTail(20);
      const text = r && r.success && r.data ? r.data.text || '' : '';
      setLogText(text || '（读不到日志文件，或它还是空的）');
    } catch (e) {
      setLogText('读日志失败：' + (e instanceof Error ? e.message : String(e)));
    }
    setLogOpen(true);
  }, [logOpen]);

  /**
   * 导入当前登录态：沿用 ElementLibTab 的桶定位方式（工作目录只从 localStorage 取，
   * hash 从 `el:profile-bucket list` 拿，按当前页面 origin 匹配），绝不自己拼 profile 路径。
   * 拿不到目录/桶时给明确提示，不静默失败。
   */
  const importLoginState = useCallback(async () => {
    if (importBusy) return;
    let dir = '';
    try { dir = localStorage.getItem(EL_WORK_DIR_KEY) || ''; } catch { dir = ''; }
    if (!dir) {
      addToast?.('还没选 Playwright 工作目录：去「设置 → 数据与备份 → Playwright 工作目录」选一个，再导入登录态', 'error');
      return;
    }
    setImportBusy(true);
    try {
      const listed = await window.electronAPI.elProfileBucket({ dir, op: 'list' });
      if (!listed.success || !listed.data) {
        addToast?.(listed.error || '读取登录态桶失败', 'error');
        return;
      }
      const buckets = (listed.data as ElProfileBucketListResult).buckets || [];
      let origin = '';
      try { origin = new URL(baseUrl).origin; } catch { origin = ''; }
      const bucket = buckets.find((b) => !!origin && b.origin === origin && b.exists !== false)
        || buckets.find((b) => b.exists !== false)
        || buckets[0];
      if (!bucket || !bucket.hash) {
        addToast?.('没找到可导入的登录态桶：先在「登录态体检」里选账号登录一次，再回来导入', 'error');
        return;
      }
      const r = await window.electronAPI.elSessionImport({
        op: 'import',
        source: { dir, hash: bucket.hash },
        target: 'hit',
      });
      if (!r.success) {
        addToast?.(r.error || '导入登录态失败', 'error');
        return;
      }
      const n = r.data?.imported ?? 0;
      const reloaded = r.data?.reloaded === true;
      addToast?.(
        reloaded
          ? `已导入 ${n} 个登录态文件，页面已重新加载 —— 再点一次 ▶ 校验`
          : `已导入 ${n} 个登录态文件，但页面没能自动刷新：请在那个浏览器窗口里按一次 F5 再校验`,
        reloaded ? 'success' : 'info',
      );
    } catch (e) {
      addToast?.('导入当前登录态失败：' + (e instanceof Error ? e.message : String(e)), 'error');
    } finally {
      setImportBusy(false);
    }
  }, [addToast, baseUrl, importBusy]);

  /** Esc 关面板：只收展开区，不清结论；挂在本区块上（不挂 window，避免与 Modal / 命令面板抢事件） */
  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Escape') return;
    if (!logOpen && !summary) return;
    e.stopPropagation();
    setLogOpen(false);
    setSummary('');
    runRef.current?.focus();
  };

  /** canStop 只由 `el:browser-session status` 决定，不再只看 `el:hit-test` 的 session.open */
  const canStop = sessionOpen;
  const facts = view.facts;
  const approx = !!facts?.approx;
  /** 当前选中那条（「收窄到第 N 个」要基于它生成链） */
  const pickedEl = elements[indexOfPicked];
  /** 收窄建议的候选序号（命中 3 个 → 0/1/2；命中 30 个 → 只给前 5 个） */
  const narrows = view.state === 'multi' && facts ? narrowOptions(facts.total) : [];

  return (
    <section
      ref={sectionRef}
      className="el-hit"
      data-hit-state={view.state}
      data-hit-expanded={logOpen ? 'true' : 'false'}
      role="region"
      aria-label="点验面板"
      aria-busy={busy ? 'true' : 'false'}
      onKeyDown={onKeyDown}
    >
      {/* 一行操作条：主操作 ▶ 在最左；**面板头只有外层那一行 .pnl-title**，这里不起标题 */}
      <div className="el-hit-bar">
        <button
          ref={runRef}
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => void onRun()}
          disabled={busy || !elements.length}
          data-el-hit="run"
          title={elements.length ? '在本机浏览器里打开页面地址，把这条定位器命中的元素框出来（只查 1 条）' : '先加元素'}
        >
          <Icons.search size={13} /> {runLabelOf(view.state)}
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => void onRunAll()}
          disabled={busy || !elements.length}
          data-el-hit="all"
          title={`逐条串行校验 ${elements.length} 条：共 ${elements.length} 次调用；不写库、不回填「上次校验」`}
        >
          <Icons.list size={13} /> 依次校验全部
        </button>

        <select
          className="el-hit-pick"
          value={pickedId}
          onChange={(e) => setPicked(e.target.value)}
          aria-label="要校验的元素"
          disabled={!elements.length}
          title="选一条元素再点 ▶ 校验"
        >
          {elements.length === 0 && <option value="">（还没有元素）</option>}
          {elements.map((el, i) => (
            <option key={String(el.id || i)} value={String(el.id || '')}>
              {`${i + 1}. ${el.name || '未命名'}`}
            </option>
          ))}
        </select>

        <span className="el-hit-tag-wire">
          <span className={`dev-tag ${view.tag.cls}`} data-hit-tag>
            {view.state === 'not-visible' ? <Icons.eyeOff size={13} /> : null}
            {view.state === 'ok' ? <Icons.check size={13} /> : null}
            {view.state === 'multi' ? <Icons.eye size={13} /> : null}
            {view.state === 'failed' || view.state === 'not-found' ? <Icons.bug size={13} /> : null}
            {view.state === 'login-required' ? <Icons.lock size={13} /> : null}
            {view.state === 'timeout' ? <Icons.clock size={13} /> : null}
            {view.state === 'connecting' ? <Icons.clock size={13} /> : null}
            {view.state === 'idle' || view.state === 'session-ended' ? <Icons.db size={13} /> : null}
            {view.tag.text}
          </span>
        </span>

        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => void onStop()}
          disabled={stopBusy}
          data-el-hit="stop"
          title={stopBusy
            ? '正在关闭浏览器…'
            : canStop
              ? '关闭点验会话的浏览器窗口（幂等；按 el:browser-session status 判断）'
              : `当前没有活跃的点验会话；仍可点此做幂等清理${sessionReason ? `（${sessionReason}）` : ''}`}
        >
          <Icons.close size={13} /> {stopBusy ? '关闭中…' : '关闭浏览器'}
        </button>

        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => void importLoginState()}
          disabled={importBusy}
          data-el-hit="import-login"
          title="把试跑/体检 profile 的登录态导入点验 profile（按工作目录 + 站点 hash 定位）"
        >
          <Icons.folder size={13} /> {importBusy ? '导入中…' : '导入当前登录态'}
        </button>

        {progress && (
          <span className="el-hit-progress" data-hit-progress aria-live="polite">
            第 {progress.done} / {progress.total} 个
          </span>
        )}
      </div>

      {/* 结论行：状态变化只有这一处播报（aria-live），语义由**文字**承担，不只靠颜色 */}
      <p className="el-hit-verdict" data-hit-verdict aria-live="polite" aria-atomic="true">
        {view.verdict}
      </p>

      {/* 关闭失败：不清上面的 verdict，常驻后端 reason + 复用 log:tail 的日志入口 */}
      {stopFailure && (
        <div className="dev-banner is-error mt-8" role="alert" data-hit-stop-failure>
          <Icons.bug size={14} />
          <div className="text-sm">{stopFailure}</div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => void onLog()}
            data-el-hit="stop-log"
            aria-expanded={logOpen}
          >
            <Icons.note size={13} /> {logOpen ? '收起日志尾部' : '查看日志尾部'}
          </button>
        </div>
      )}

      {/* 失败态：错误码 + 日志尾部入口。**不显示任何命中数字**（[A2-4]） */}
      {view.state === 'failed' && view.error && (
        <div className="el-hit-facts">
          <span>
            错误码 <code className="el-hit-code" data-hit-code>{view.error.code}</code>
          </span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void onLog()} data-el-hit="log" aria-expanded={logOpen}>
            <Icons.note size={13} /> {logOpen ? '收起日志尾部' : '查看日志尾部'}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void window.electronAPI.logOpen()} data-el-hit="logdir">
            <Icons.folder size={13} /> 打开日志目录
          </button>
        </div>
      )}

      {logOpen && (
        <pre className="el-hit-log" data-hit-log tabIndex={0}>
          {logText}
        </pre>
      )}

      {/* 事实字段：只报事实，不判对错；数字列 tabular-nums */}
      {facts && (
        <div className="el-hit-facts" data-hit-facts>
          <span>类型 <code className="el-hit-code">{facts.kind || 'css'}</code></span>
          <span className="num">命中 {facts.total}{facts.truncated ? '（已截断）' : ''}</span>
          <span>可见 {facts.visible ? '是' : '否'}</span>
          {/* 1.43.0：来源要露出来 —— 「验的是库里的旧定位器」和「验的是你刚改的这条」
              是两件不同的事，混在一起就会出现「明明改了却说没命中」。 */}
          <span data-hit-source>{facts.source === 'vault' ? '来源 元素库' : '来源 当前输入'}</span>
          {facts.label ? <span title={facts.label}>标签 {facts.label}</span> : null}
          <span className="num">用时 {facts.ms} ms</span>
          <span className="el-hit-locator" data-hit-locator title={facts.locator}>{facts.locator}</span>
        </div>
      )}

      {/*
        C3（借鉴清单 P1）：命中多个时给「可照做」的收窄建议。
        不抄上游的 `|nth=0` 私有后缀（D3）：本项目写回的是 Playwright 原生链 `.nth(i)`，
        点一下就进元素表、`kind` 变 `pw`，生成物与 Playwright 里都是同一句。
        面板只把 patch 交上去（不写库、不改父层 state，[A2-14]）。
      */}
      {narrows.length > 0 && onApplySuggestion && pickedEl && (
        <div className="el-hit-suggest" data-hit-suggest>
          <span className="el-hit-suggest-lead">命中 {facts?.total} 个 —— 要哪一个由你判断，点一下写成 Playwright 链：</span>
          {narrows.map((i) => {
            const s = suggestionForNth(pickedEl, i);
            return (
              <button
                key={i}
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={!s}
                data-hit-narrow={i}
                title={s ? s.locator : '这条定位器生成不出 Playwright 链（值里同时有单/双引号）'}
                onClick={() => {
                  if (!s) return;
                  onApplySuggestion(String(pickedEl.id || ''), s);
                  addToast?.(`已改写为 Playwright 链（第 ${i + 1} 个），记得保存本页`, 'success');
                }}
              >
                第 {i + 1} 个
              </button>
            );
          })}
          <span className="el-hit-suggest-note">写入后类型变成 pw、末尾是 .nth(i)，保存后仍可继续点验</span>
        </div>
      )}

      {approx && (
        <div className="dev-banner is-warn" role="status" data-hit-approx>
          <Icons.clock size={14} />
          <div>近似口径（与 Playwright 实现不完全等价）</div>
        </div>
      )}

      {summary && (
        <div className="dev-banner is-info" role="status" data-hit-summary>
          <Icons.list size={14} />
          <div>{summary}</div>
        </div>
      )}

      {/*
        两条常驻说明（[N-2] / [A2-14]）。
        1.39.0：原来是**两条独立的 `dev-banner`**（实测 35 + 55 px，各带 8/12 内距与 3px 左边条），
        且与 `AuthCheckPanel` 那句「不会替你登录」把同一件事说了两遍 —— 「密集」的第 3 条成因。
        契约 §2.2 把「说明归入折叠的『口径』小字」列为允许的密度收益来源，于是这里：
        ① 合成一个块（去掉两套横幅外壳与图标）；② 作为「口径说明」的一行入口，默认收起。
        事实**一字未删**，三个 `data-hit-note` 钩子仍在（回归与门禁照旧能定位）。
        C4（1.39 裁决）另加第三句：点验窗口的登录不算数。
      */}
      <PanelNote label="点验口径 · 登录请在试跑/体检窗口做">
        <div data-hit-notes>
          <div data-hit-note="iframe">{HIT_NOTE_IFRAME}</div>
          <div className="mt-8" data-hit-note="trial">{HIT_NOTE_TRIAL}</div>
          <div className="mt-8" data-hit-note="login">点验与试跑登录态相互隔离；如需复用请点『导入当前登录态』（导入后会自动重载页面）</div>
          <div className="mt-8" data-hit-note="highlight">
            点验窗口会一直留着、并自动提到前台：命中的每一个元素都会在页面里画红框（最多 20 个，第一个最重）。看够了点『关闭浏览器』，或 2 分钟无操作自动关闭。
          </div>
        </div>
      </PanelNote>
    </section>
  );
}