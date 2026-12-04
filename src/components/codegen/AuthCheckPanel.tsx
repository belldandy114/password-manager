/**
 * 登录态体检 + profile 桶管理（1.37.0 / [E2]，契约 §4 + 裁决 Q1 / Q2 / M7）。
 *
 * 三件事，一个面板：
 * 1. **体检**：调 `el:auth-check`，按四态（已登录 / 未登录 / 环境异常 / 环境缺失）显示，文案全部来自
 *    `authPanelModel.ts`（那里有单测锁「未登录不许说成选择器未命中」「unknown 不许说成已登录」）；
 * 2. **桶列表**：调 `el:profile-bucket` 的 `list`，列每个「站点 + 账号」桶的体积，并提供**手动清理**
 *    入口。**不提供任何自动删除**（裁决 Q2：淘汰最旧桶 = 删用户登录态，风险高于集合裁剪）；
 * 3. **降级**：`el:auth-check` / `el:profile-bucket` 与前端并行开发，通道还没暴露时给
 *    「通道未就绪（更新后可用）」——**不抛错、不 mock 假成功、不写 TODO**。
 *
 * 三条界面规矩（沿用本目录的既有做法）：
 * - 调用只在**用户点了按钮**时发生（面板挂载不发 IPC），`dir` 没选就明说去哪设；
 * - 不弹第二个确认框去问「要不要删」，但**删桶一定要二次确认**（`ask()`，契约 §3.8 的口径）；
 * - 危险动作的按钮措辞带出对象（「清理这个账号」而不是「删除」），避免误点。
 */

import { useEffect, useState } from 'react';
import { Panel, Icons } from '../ui';
import { PanelNote } from './elGroup';
import { KINDS } from './pomModel';
import {
  AUTH_PENDING_TEXT, AUTH_GO_TRIAL_TEXT,
  authActions, authChannelStateText, authIsFailClosed, authMessageText, authNextSteps, authVerdictView,
  bucketSizeOf, bucketTitle, bucketTotalHint, formatBytes, summariseBucketSizes,
  type AuthCheckData, type AuthVerdict, type BucketListData, type ProfileBucketRow,
} from './authPanelModel';

/* ================================================================
   通道形状（**本地声明**：`src/types.ts` 归主进程分片，本片不改；通道未落地时也照常编译）
   ================================================================ */

interface AuthCheckInput {
  dir: string;
  url?: string;
  origin?: string;
  accountAlias?: string;
  criterion?: { kind: string; locator: string; roleName?: string };
  timeoutMs?: number;
  /**
   * 界面**永远传 `false`**：体检是「一次只读探测」（裁决 Q1 的原话），
   * 不该因为用户点了一下「体检」就在磁盘上建出一个空 profile 目录。
   * 没有桶时主进程按 Q2 回 `logged-out/bucket-missing`（「没有桶」是确定事实，不是「无法判断」）。
   */
  createBucket?: boolean;
}

type Envelope<T> = { success?: boolean; data?: T; error?: string; code?: string };

interface ElApiExtra {
  elAuthCheck?: (input: AuthCheckInput) => Promise<Envelope<AuthCheckData>>;
  elProfileBucket?: (input: { op?: 'list' | 'ensure'; dir: string }) => Promise<Envelope<BucketListData>>;
  elProfileClear?: (input: {
    dir: string;
    scope?: 'all' | 'bucket';
    bucket?: { hash?: string; origin?: string; accountAlias?: string };
    target?: string;
  }) => Promise<Envelope<{ cleared?: boolean; path?: string; removedBuckets?: number }>>;
}

/** 取 electronAPI（类型上缺新通道，按可选成员读；**存在性靠 typeof 判断**，不靠字段名断言） */
function elApi(): (Window['electronAPI'] & ElApiExtra) | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { electronAPI?: Window['electronAPI'] & ElApiExtra }).electronAPI;
}

/** 特征定位方式：从**唯一真源** `KINDS` 里过滤（不新写清单）。
 *  - `role` 需要可访问名（多一个输入），本版不放进来；
 *  - `pw` 是一整行 Playwright 链，体检脚本里没有它的求值路径。 */
const CRITERION_KINDS = KINDS.filter((k) => k.id !== 'role' && k.id !== 'pw');

/** 账号别名上限（契约 §4.2 第 ④ 步：≤40） */
const ALIAS_MAX = 40;

/* ================================================================
   面板
   ================================================================ */

/**
 * 供外层 `el-auth` 组头摘要使用的最小事实集（1.39.0 / 契约 ②-03b / ②-03c）。
 *
 * **摘要文案不许在这里拼**：调用方必须用 `authVerdictView(verdict).label`（`authPanelModel.ts`
 * 的唯一真源）。这里只把「有没有结论、结论是什么、什么时候验的」三个事实交出去，
 * 免得组头出现第二份 verdict → 文案映射（那正是 1.37 反复强调的「三份状态判断必然漂移」）。
 */
export interface AuthSummary {
  verdict?: AuthVerdict;
  reason?: string;
  /** 本地时间戳（ms）；组头据此显示「3 分钟前」，没验过为 undefined */
  checkedAt?: number;
}

export function AuthCheckPanel({
  workDir,
  url,
  addToast,
  ask,
  onGoTrial,
  bare = false,
  onSummary,
}: {
  /** Playwright 工作目录（空串 = 还没选） */
  workDir: string;
  /** 当前页面的 baseUrl（体检要打开的地址） */
  url: string;
  addToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
  ask: (opts: { title: string; message?: string; confirmText?: string; onOk: () => void }) => void;
  /** 「去『试跑』打开页面登录」：交给元素库那条唯一的试跑入口执行（Q1：不新开登录通道） */
  onGoTrial: () => void;
  /**
   * 1.39.0（契约 ②-12a）**bare 模式**：不渲染自带的 `<Panel>` 标题行。
   *
   * 为什么需要：本组件原来自带 `Panel title="登录态体检"`，包进 `el-auth` 折叠组之后会变成
   * 「组标题 + 面板标题」两行，正是「密集」的结构性成因之一（与 `redesign.css:9361`
   * 「面板内不起第二个标题」冲突）。`bare` 时标题交给外层 `ElGroup`，原来的两个业务按钮
   * （体检 / 刷新登录态目录）下移到正文第一行 —— 契约要求「组头内 button 计数 = 1」
   * （AC-POM-10），所以按钮不能再待在头上。
   */
  bare?: boolean;
  /** 把结论事实交给外层组头摘要（收起后仍要显示 verdict，契约 ②-03b） */
  onSummary?: (s: AuthSummary) => void;
}) {
  const [alias, setAlias] = useState('');
  const [criterionKind, setCriterionKind] = useState('css');
  const [criterionLocator, setCriterionLocator] = useState('');
  const [busy, setBusy] = useState(false);
  /** 通道未就绪 / 调用失败：`null` = 没这类问题 */
  const [channel, setChannel] = useState<{ missing: boolean; error?: string } | null>(null);
  const [result, setResult] = useState<AuthCheckData | null>(null);
  const [buckets, setBuckets] = useState<BucketListData | null>(null);
  const [bucketBusy, setBucketBusy] = useState(false);
  /** 桶列表的通道状态（与体检分开：一条可能先落地） */
  const [bucketChannelMissing, setBucketChannelMissing] = useState(false);

  /**
   * 挂载时只做**存在性判断**（一个 typeof，不发 IPC）：
   * 通道还没随版本下来的话，用户应该一进来就看到「通道未就绪（更新后可用）」，
   * 而不是点了按钮才被告知——但也不能因此去发一个必然失败的请求。
   */
  useEffect(() => {
    const api = elApi();
    setChannel(typeof (api && api.elAuthCheck) === 'function' ? null : { missing: true });
    setBucketChannelMissing(typeof (api && api.elProfileBucket) !== 'function');
  }, []);

  /* ---------------- 体检 ---------------- */

  const runAuthCheck = async () => {
    const api = elApi();
    const check = api && api.elAuthCheck;
    if (typeof check !== 'function') {
      // 通道没暴露：明确降级，不发假请求、不编结论
      setChannel({ missing: true });
      setResult(null);
      return;
    }
    if (!workDir) {
      addToast('还没选 Playwright 工作目录：去「设置 → 数据与备份 → Playwright 工作目录」选一个', 'error');
      return;
    }
    const locator = criterionLocator.trim();
    setBusy(true);
    setChannel(null);
    try {
      const r = await check({
        dir: workDir,
        ...(url.trim() ? { url: url.trim() } : {}),
        ...(alias.trim() ? { accountAlias: alias.trim().slice(0, ALIAS_MAX) } : {}),
        ...(locator ? { criterion: { kind: criterionKind, locator } } : {}),
        // 只读探测：不建桶（见 AuthCheckInput.createBucket 的注释）
        createBucket: false,
      });
      if (!r || r.success === false || !r.data) {
        setChannel({ missing: false, error: r?.error });
        setResult(null);
        addToast(r?.error || '体检失败：主进程没有返回结果', 'error');
        return;
      }
      setResult(r.data);
      const v = r.data.verdict;
      if (v === 'logged-in') addToast('体检：已登录', 'success');
      else if (v === 'logged-out') addToast('体检：未登录', 'info');
      else addToast(authVerdictView(v, r.data?.reason).label, 'info');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setChannel({ missing: false, error: `体检调用失败：${msg}` });
      setResult(null);
      addToast(`体检调用失败：${msg}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  /* ---------------- 桶列表（Q2） ---------------- */

  const loadBuckets = async () => {
    const api = elApi();
    const list = api && api.elProfileBucket;
    if (typeof list !== 'function') {
      setBucketChannelMissing(true);
      setBuckets(null);
      return;
    }
    if (!workDir) return;
    setBucketBusy(true);
    try {
      const r = await list({ op: 'list', dir: workDir });
      if (!r || r.success === false || !r.data) {
        setBucketChannelMissing(false);
        addToast(r?.error || '读取登录态目录失败', 'error');
        return;
      }
      setBucketChannelMissing(false);
      setBuckets(r.data);
    } catch (e) {
      addToast(`读取登录态目录失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setBucketBusy(false);
    }
  };

  /**
   * 手动清理一个桶（Q2：**只有这一条删除路径**，没有任何自动淘汰）。
   *
   * 二次确认在 UI（契约 §3.8）；删完**自动再体检一次**，因为裁决 Q2 追加了硬约束：
   * 某个 origin 的桶被清掉后，体检结论必须是 `logged-out` 而不是 `unknown`
   * （「没有桶」是确定事实，不是「无法判断」）——这里让用户当场看到那条结论。
   */
  const clearBucket = (bucket: ProfileBucketRow) => {
    const api = elApi();
    const clear = api && api.elProfileClear;
    if (typeof clear !== 'function') {
      setBucketChannelMissing(true);
      return;
    }
    const hash = String(bucket.hash || '');
    if (!hash) {
      addToast('这个条目没有 hash，无法精确清理（不会退化成清空整个目录）', 'error');
      return;
    }
    ask({
      title: '清理这个账号的登录态',
      message: `${bucketTitle(bucket)}\n\n只删这一个「站点 + 账号」的登录态目录，其它账号与元素库都不受影响。删掉后需要重新登录。`,
      confirmText: '清理这个账号',
      onOk: () => {
        void (async () => {
          setBucketBusy(true);
          try {
            const r = await clear({ dir: workDir, scope: 'bucket', bucket: { hash } });
            if (!r || r.success === false) {
              addToast(r?.error || '清理失败', 'error');
              return;
            }
            addToast('已清理这个账号的登录态', 'success');
            await loadBuckets();
            await runAuthCheck();
          } catch (e) {
            addToast(`清理失败：${e instanceof Error ? e.message : String(e)}`, 'error');
          } finally {
            setBucketBusy(false);
          }
        })();
      },
    });
  };

  /* ---------------- 渲染 ---------------- */

  const verdict: AuthVerdict | undefined = result?.verdict;
  // AR-03：带上 reason —— unknown/no-criterion 有专属短标签「未体检（未配置判据）」
  const view = verdict ? authVerdictView(verdict, result?.reason) : null;
  const actions = authActions(verdict, result?.reason);
  const nextSteps = authNextSteps(verdict, result?.reason, result?.logFile);
  const failClosed = authIsFailClosed(result?.reason);
  const bucketRows = Array.isArray(buckets?.buckets) ? buckets!.buckets! : [];
  /*
   * R13：合计只加「已知体积」，未知的单独报数（`summariseBucketSizes` 是唯一口径）。
   * 以前把 `sizeBytes===null` 当 0 累加，合计会凭空变小，看起来像「已经清理干净了」。
   */
  const sizeTotal = summariseBucketSizes(bucketRows);
  const channelText = channel ? authChannelStateText(channel.missing, channel.error) : null;

  /*
   * 1.39.0（契约 ②-03b）：把结论事实交给外层组头。deps 只用「结论三要素」——
   * `onSummary` 是父组件的 `useState` setter（引用稳定），不会形成更新环。
   * 每次 result 变化记一次本地时间戳，组头据此显示「3 分钟前」；没验过时不编时间。
   */
  const [checkedAt, setCheckedAt] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (!result) {
      setCheckedAt(undefined);
      return;
    }
    setCheckedAt(Date.now());
  }, [result]);
  useEffect(() => {
    onSummary?.({ verdict, reason: result?.reason, checkedAt });
  }, [onSummary, verdict, result?.reason, checkedAt]);

  /* 两个业务按钮：bare 时放在正文第一行（组头只留折叠控件），非 bare 时仍在标题栏 */
  const toolButtons = (
    /* 窄屏（390）下两个按钮会顶出视口右沿 —— 允许换行即可，不加任何新样式类 */
    <div className="tool-inline" style={{ flexWrap: 'wrap' }}>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        onClick={() => void runAuthCheck()}
        disabled={busy}
        data-auth="run"
        title="只读探测：打开这个页面看一眼有没有登录（不会替你登录，也不会弹窗）"
      >
        <Icons.lock size={13} /> {busy ? '体检中…' : result ? '再体检一次' : '体检'}
      </button>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        onClick={() => void loadBuckets()}
        disabled={bucketBusy || !workDir}
        data-auth="buckets"
        title={workDir ? '列出各「站点 + 账号」登录态目录与体积（只读）' : '先选 Playwright 工作目录'}
      >
        <Icons.folder size={13} /> {bucketBusy ? '读取中…' : '刷新登录态目录'}
      </button>
    </div>
  );

  /* 正文（bare 与非 bare 共用同一份：只换外层容器，内容与 data-* 钩子一字不改） */
  const body = (
    <>
      {/* 1.39.0（②-12a）：bare 时组头已有一行标题，业务按钮下移到正文第一行 */}
      {bare && <div className="mb-8">{toolButtons}</div>}

      {/*
        1.39.0：原来这里是一段常驻 3 行说明（「体检只看……不会替你登录」）。它与 `el-hit` 组的
        `HIT_NOTE_TRIAL` 把「登录动作在试跑里做」说了两遍，属「密集」的第 3 条成因。
        事实一个字没删，收进折叠的「口径说明」里（契约 §2.2 的密度收益来源之一）。
      */}
      <PanelNote>
        <div data-auth="note-intro">
          体检只看「这个站点在这个账号下有没有登录态」：打开页面 → 查登录表单 → 查你配的「已登录特征」。
          它不会替你登录，也不会为了让你登录而弹窗（登录动作在「试跑」里做）。
        </div>
        <div className="mt-8" data-auth="note-bucket">
          已清理的桶不会自动重建：下次跑试跑时会新建一个空目录，需要重新登录一次。
          本应用不会因为「桶太多」自动删任何一个（Q2：删除登录态的风险高于集合裁剪），只在这里列出来让你自己决定。
        </div>
      </PanelNote>

      {!workDir && (
        <div className="dev-banner is-warn mt-8" role="status" data-auth="no-dir">
          <Icons.folder size={14} />
          <div className="text-sm">
            还没选 Playwright 工作目录：去「设置 → 数据与备份 → Playwright 工作目录」选一个，再回来体检。
            <span className="text-muted">（登录态目录就在那个目录下的 .pm-profile 里）</span>
          </div>
        </div>
      )}

      <div className="tool-inline mt-8" style={{ flexWrap: 'wrap' }}>
        <label className="text-sm" htmlFor="el-auth-alias">账号别名（可选）</label>
        <input
          id="el-auth-alias"
          value={alias}
          maxLength={ALIAS_MAX}
          /* t33 / S-14：别把「不要填 PII」藏进 tooltip —— 直接写进 placeholder，聚焦前就看得见 */
          placeholder="同站点第二个账号才需要填；别填邮箱 / 手机号 / 证件号"
          onChange={(e) => setAlias(e.target.value)}
          style={{ width: 200 }}
          aria-describedby="el-auth-alias-hint"
        />
        <label className="text-sm" htmlFor="el-auth-kind">已登录特征</label>
        <select
          id="el-auth-kind"
          value={criterionKind}
          aria-label="已登录特征的定位方式"
          onChange={(e) => setCriterionKind(e.target.value)}
        >
          {CRITERION_KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
        </select>
        <input
          value={criterionLocator}
          maxLength={500}
          aria-label="已登录特征定位器（可选）"
          placeholder="登录后才会出现的元素，如 #user-menu"
          onChange={(e) => setCriterionLocator(e.target.value)}
          style={{ flex: 1, minWidth: 180 }}
          title="填了才能判断「已登录」；不填就只能按未登录处理（契约 Q6：没配特征也算未登录，不是环境异常）"
        />
      </div>

      {/*
        t33 / S-14（review-sec 的原文缺陷）：别名是自由文本，以前 placeholder 只写「同站点第二个账号才需要填」——
        用户很可能在这里填邮箱 / 手机号，于是明文 PII 随 `.pm-profile` 一起进备份/上传/提交。
        这条提示**必须在正文里可见**（不塞 tooltip）：先说不许填什么，再说填了的后果，最后说清「打码也只保护存储面」。
      */}
      <div className="text-sm text-muted mt-8" id="el-auth-alias-hint" data-auth="alias-pii-hint">
        账号别名只用来区分同一站点的多个账号：<b>别填邮箱 / 手机号 / 证件号</b>。
        真填了，后端会按个人信息处理（打码存储、不落明文），但<b>仍不建议填</b> ——
        打码只保护存储面，这个输入框里你自己仍看得见原文。
      </div>

      {/* 通道未就绪 / 调用失败：明确降级，不留 TODO、不假装成功 */}
      {channelText && (
        <div className="dev-banner is-unknown mt-8" role="status" data-auth="channel">
          <Icons.bug size={14} />
          <div className="text-sm">
            <div><b>{channelText.title}</b></div>
            <div className="text-muted">{channelText.hint}</div>
          </div>
        </div>
      )}

      {result && view && (
        <div className="dev-banner is-info mt-8" role="status" data-auth="verdict" data-auth-verdict={verdict}>
          <Icons.lock size={14} />
          <div className="text-sm">
            <div>
              <span className={`dev-tag ${view.cls}`} data-auth="tag">{view.label}</span>
              {/*
                Q6：这两种「没证据」是 fail-closed 到可恢复的那一侧，不是「页面已确认未登录」。
                界面必须把这句话说出来，否则用户会以为工具凭空断定了他没登录。
              */}
              {failClosed && (
                <span className="dev-tag is-warn" data-auth="fail-closed">按未登录处理</span>
              )}
              <span className="text-muted">
                {typeof result.ms === 'number' ? ` · 用时 ${result.ms} ms` : ''}
                {result.truncated ? ' · 提前结束（已返回当前判定）' : ''}
              </span>
            </div>
            <div className="mt-8">{authMessageText(verdict, result.reason, result.message)}</div>

            {/*
              t33 / S-14：后端把别名按 PII 打码时（`accountAliasRedacted:true`，存储里只留摘要、不回显原文），
              必须**明说这件事**；否则用户会以为「我刚填的别名丢了 / 被吞了」。这条只在真打码时出现，
              正常别名不会多一行噪音。
            */}
            {result.bucket && result.bucket.accountAliasRedacted === true && (
              <div className="mt-8" data-auth="alias-redacted">
                <span className="dev-tag is-warn" data-auth="alias-redacted-tag">已按个人信息处理，不回显明文</span>
                <span className="text-muted">
                  ：你填的账号别名看起来是邮箱 / 手机号 / 证件号，存储里只保留了摘要（别名原文没有落盘），所以这里不再回显。
                  建议下次直接换个不含个人信息的别名（如「测试账号2」）。
                </span>
              </div>
            )}

            {/* Q1 + M7 + Q6：下一步必须可执行，且只指向「试跑」 */}
            {actions.length > 0 && (
              <div className="mt-8" data-auth="actions">
                <div>下一步：</div>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {actions.map((a) => <li key={a}>{a}</li>)}
                </ul>
                <div className="tool-inline mt-8" style={{ flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-primary btn-sm" onClick={onGoTrial} data-auth="go-trial">
                    <Icons.search size={13} /> {AUTH_GO_TRIAL_TEXT}
                  </button>
                  <span className="text-sm text-muted">
                    登录完回到这里点「再体检一次」；如果登录后仍报未登录，就把上面的「已登录特征」改成登录后才会出现的元素。
                  </span>
                </div>
              </div>
            )}

            {/* Q7：两种「起不来」分不同组给下一步（没装 → 去装；装了起不来 → 去排查） */}
            {nextSteps.length > 0 && (
              <div className="mt-8" data-auth="next-steps">
                <div>{verdict === 'env-missing' ? '缺什么、怎么补：' : '怎么排查：'}</div>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {nextSteps.map((s) => <li key={s}>{s}</li>)}
                </ul>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ---- Q2：桶列表 + 体积 + 手动清理（无任何自动删除） ---- */}
      <div className="mt-16" data-auth="buckets-block">
        <div className="text-sm">
          <b>登录态目录</b>
          <span className="text-muted">
            {bucketChannelMissing ? ` · ${AUTH_PENDING_TEXT}` : ''}
            {buckets?.indexCorrupt ? ' · 索引损坏，已按磁盘目录反推（没有删任何文件）' : ''}
            {buckets?.legacyPresent ? ' · 检测到旧的单 profile 目录' : ''}
          </span>
        </div>
        <div className="text-sm text-muted">{bucketTotalHint(sizeTotal.knownBytes, bucketRows.length, sizeTotal.unknownCount)}</div>

        {bucketChannelMissing && (
          <div className="dev-banner is-unknown mt-8" role="status" data-auth="bucket-channel">
            <Icons.bug size={14} />
            <div className="text-sm">{authChannelStateText(true).hint}</div>
          </div>
        )}

        {bucketRows.length > 0 && (
          /*
            不用 `.dev-list` / `.dev-list-item` / `.dev-list-count` 这一套（那是左侧「页面列表」的
            紧凑行）：`ui-detect` 实测它 10.5px 的功能文字低于 11px 底线、且行内边距贴边
            （`undersized-ui-text` / `cramped-padding`）。那一套的样式在 `src/styles/`，
            不属本片 inScope；这里改用既有的 `.tool-inline` 弹性行 + `.text-sm` 排版，
            长 origin 允许折行（`overflowWrap: anywhere`），不新增任何样式文件。
          */
          <div className="mt-8" data-auth="bucket-rows">
            {bucketRows.map((b) => {
              const hash = String(b.hash || '');
              const size = bucketSizeOf(b);
              return (
                <div
                  key={hash || bucketTitle(b)}
                  className="tool-inline"
                  style={{ alignItems: 'flex-start', gap: 8, padding: '4px 0', flexWrap: 'wrap' }}
                >
                  <span
                    className="text-sm"
                    title={bucketTitle(b)}
                    style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}
                  >
                    {bucketTitle(b)}
                  </span>
                  <span className="text-sm text-muted" data-bucket-size={hash}>
                    {formatBytes(size)}
                    {b.migratedFrom === 'legacy' ? ' · 由旧目录迁入' : ''}
                    {b.exists === false ? ' · 目录已不在' : ''}
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => clearBucket(b)}
                    disabled={bucketBusy || !hash}
                    aria-label={`清理 ${bucketTitle(b)} 的登录态`}
                    title={hash ? '只删这一个账号的登录态目录（会二次确认）' : '没有 hash，无法精确清理'}
                    data-auth="clear-bucket"
                  >
                    <Icons.trash size={13} /> 清理
                  </button>
                </div>
              );
            })}
          </div>
        )}

      </div>
    </>
  );

  /*
   * bare = 外层 `ElGroup` 已经提供了标题行（契约 ②-12a：MUST NOT 出现双层标题行）。
   * 非 bare 保留原样（`Panel` + 标题 + 标题栏按钮）：本组件还有单测与回归按 `data-auth` 定位，
   * 不 bare 的分支不删，避免「一处改动塌两处」。
   */
  if (bare) return <div className="auth-bare">{body}</div>;

  return (
    <Panel
      title="登录态体检"
      /* 标题栏不再塞 `meta`：`.pnl-meta` 是 nowrap + overflow:hidden，窄屏下「未登录」三个字会被裁
         （ui-geometry 的 overflow-x 实测 51 > 40）。结论标签在正文里已经有了，不重复占位。 */
      tools={toolButtons}
    >
      {body}
    </Panel>
  );
}
