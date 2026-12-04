/**
 * 登录态体检（`el:auth-check`）的**纯展示模型**（1.37.0 / [E2]，契约 v2 §4.3 / §4.5 + 裁决 Q1 / Q2 / M7 / Q6 / Q7）。
 *
 * 为什么单独一个纯函数文件（与 `hitPanelModel.ts` 同理由）：四态 × 11 个 reason 的**文案**就是这一块的
 * 判据面——「不许把未登录写成选择器未命中」「unknown 不许暗示登录结论」「env-missing 与
 * browser-launch-failed 要分开引导」全是**对文案的断言**。写在组件里就没法锁，只能靠人眼看。
 *
 * **1.39.0 的四条分界**（④-15 把 no-criterion 从 logged-out 搬到 unknown 之后的口径；
 * 1.37 那版「no-criterion 归按未登录处理」已作废，别再按它写断言）：
 * 1. `logged-out` = **有证据说明没登录**：`login-form` / `login-url` / `login-feature-absent` /
 *    `logout-criterion-hit` / `both-feature-absent`（两条特征都配了、都没命中）/ `bucket-missing`；
 * 2. `unknown` = **判断不了**，四类：三类技术异常（`browser-launch-failed` / `navigation-failed` /
 *    `script-error`）+ **`no-criterion`（没配「已登录特征」= 没有判据，不是技术异常）**；
 *    后者的短标签是「未体检（未配置判据）」，下一步指向「去配特征」而不是「重试/查页面」；
 * 3. `env-missing` 是**探测期**缺件（一个子进程都没起），文案必须说缺什么，不是「无法判断」（Q7）；
 * 4. 两种「起不来」给**不同的下一步**：没装 → 去装；装了但起不来 → 去排查（Q7）。
 *
 * 另：`authIsFailClosed` 现在**只**对 `both-feature-absent` 为真 —— no-criterion 已是 unknown，
 * 再挂「按未登录处理」就是同一结论上三句互相拆台（AR-03 的原话）。
 */

/* ================================================================
   类型（**本地声明**：`src/types.ts` 归 t3 的主进程分片，本片不改那个文件）
   ================================================================ */

/** 体检的唯一结论字段（契约 §4.3） */
export type AuthVerdict = 'logged-in' | 'logged-out' | 'unknown' | 'env-missing';

/**
 * `reason` 的取值。
 *
 * 用**宽松字符串**而不是字面量联合：`el:auth-check` 由并行分片（t3）实现，本片必须能在它落盘前
 * 跑通，也要能吃下 v1 的老名字（`criterion-miss` / `both-miss`）——按「归一后比对」处理。
 */
export type AuthReason = string;

/** `el:auth-check` 的成功出参（只声明本片用到的字段，其余按结构型忽略） */
export interface AuthCheckData {
  verdict?: AuthVerdict;
  reason?: AuthReason;
  message?: string;
  ms?: number;
  url?: string;
  /**
   * t33 / S-14：`accountAliasRedacted:true` = 别名命中 PII 形态，后端已打码（`accountAlias` 是空串、
   * 索引里只留摘要）。界面必须据此说一句「已按个人信息处理」，否则用户会以为别名丢了。
   */
  bucket?: { hash?: string; origin?: string; accountAlias?: string; created?: boolean; accountAliasRedacted?: boolean };
  /** 第 0 层环境自检的四盏灯（主进程实现里有） */
  shell?: { node?: boolean; playwright?: boolean; workDir?: boolean; browser?: boolean };
  /** 脚本文本回报的原始事实（`AuthFacts`，§4.3-0）——界面只在「排查」里引用它 */
  facts?: {
    hasPasswordInput?: boolean;
    loginUrlPattern?: boolean;
    criterionHit?: number | null;
    logoutCriterionHit?: number | null;
    navError?: string;
    scriptError?: string;
  };
  /** 应用日志路径（Q7：`browser-launch-failed` 时给用户一个能去查的地方） */
  logFile?: string;
  budget?: { launch?: number; goto?: number; detect?: number; total?: number };
  truncated?: boolean;
}

/* ================================================================
   固定文案（逐字对齐契约 v2 §4.5；改文案必须同时改单测）
   ================================================================ */

/** 通道没暴露时的降级文案（**不是错误、不是 TODO**：界面照常可用，只是这一块先不提供结论） */
export const AUTH_PENDING_TEXT = '通道未就绪（更新后可用）';

/** 「通道未就绪」时的一句解释（说清为什么、以及现在能做什么） */
export const AUTH_PENDING_HINT = '当前版本里还没有登录态体检通道（el:auth-check）。元素库、粘贴导入、试跑都不受影响；升级后这里会自动可用。';

/** 按钮文案：登录动作**只能**指向「试跑」（Q1：体检不弹窗，说「在弹出的窗口里登录」就是假话） */
export const AUTH_GO_TRIAL_TEXT = '去『试跑』打开页面登录';

/** 句子文案：契约 §4.5 红线用「试跑」这种括法断言，所以两种括法各出现在该出现的位置 */
export const AUTH_TRIAL_SENTENCE = '请到「试跑」打开页面登录，登录后回来点「再体检一次」';

/** 两个动作之一（Q1 + M7）：重新登录 */
export const AUTH_RELOGIN_TEXT = '重新登录：请到「试跑」打开页面登录';

/** 两个动作之二（Q1 + M7）：确认特征元素本身还对 */
export const AUTH_CHECK_FEATURE_TEXT = '确认「已登录特征」元素是否还对';

/**
 * 这句话**任何地方都不许出现在本模块的输出里**（Q1 反向断言用）。
 *
 * 注意范围：试跑结果面板里那句「请在弹出的窗口里登录后点「重试」」对**试跑**是成立的
 * （试跑真的开窗并留驻到脚本结束），所以它留在 `ElementLibTab` 的试跑横幅里；
 * 体检不弹窗，复制这句话就是假话。
 */
export const AUTH_FORBIDDEN_PHRASE = '弹出的窗口';

/** 四态的中文短标签 + 语义 class（`.dev-tag` 的 is-ok / is-error / is-warn / is-unknown） */
export const AUTH_VERDICT_VIEW: Record<AuthVerdict, { label: string; cls: string }> = {
  'logged-in': { label: '已登录', cls: 'is-ok' },
  'logged-out': { label: '未登录', cls: 'is-error' },
  // t30 / A-11：不能与 env-missing 的「环境缺失」只差一字（用户分不清「重试」还是「去装」）
  unknown: { label: '无法判断', cls: 'is-warn' },
  'env-missing': { label: '环境缺失', cls: 'is-unknown' },
};

/**
 * `reason` 归一（契约 v2 的 M7 改名）。
 *
 * - `criterion-miss` → `login-feature-absent`（旧名字读起来就是「选择器没命中」，踩红线）；
 * - `both-miss` → `both-feature-absent`。
 * 归一后只用新名字**做文案选择**；界面上**不显示任何 reason 代码**（英文代码不该出现在用户面前）。
 */
export function normalizeReason(reason: AuthReason | undefined): string {
  const r = String(reason ?? '').trim();
  if (r === 'criterion-miss') return 'login-feature-absent';
  if (r === 'both-miss') return 'both-feature-absent';
  return r;
}

/**
 * 主进程没给 `message` 时界面上那一句（**唯一**兜底串，t30 / A-10）。
 *
 * 为什么不按 12 个 reason 各存一句：那等于把主进程的 `AUTH_MSG`（契约 §4.5 的真源）
 * 在渲染层**复制一份**——两份文案必然漂移，而且渲染层这份还会长出契约外的「第 5 句」
 * （旧版 env-missing 兜底写成「…至少缺一项」，既不在 §4.5 里，也不满足「必须说缺什么」的红线）。
 *
 * 现在的口径：**`message` 才是文案真源**（`el:auth-check` 出参里它是必填字段）；
 * 只有「主进程没给」或「给的报文踩了 Q1 红线」这两种异常情况才用这一句——
 * 它不声称任何 verdict 语义，只让人知道下一步点哪里，因此不会与 §4.5 冲突。
 */
export const AUTH_MESSAGE_FALLBACK_TEXT = '这次体检没有返回可读说明：请点「再体检一次」重试；连续失败请看应用日志';

/** 旧名保留成**别名**（外部若有引用不至于断），语义已收窄为上面那一句 */
export const AUTH_MESSAGE_UNKNOWN_REASON = AUTH_MESSAGE_FALLBACK_TEXT;

/** verdict 归一（未知值按「技术异常」处理：绝不猜成已登录） */
export function normalizeVerdict(verdict: AuthVerdict | undefined): AuthVerdict {
  return (verdict && verdict in AUTH_VERDICT_VIEW ? verdict : 'unknown') as AuthVerdict;
}

/**
 * 取界面上要显示的那句话。
 *
 * 规则（写死顺序，t30 / A-10 收口后）：
 * 1. 主进程给了 `message` → **逐字用它**（它是契约 §4.5 的文案真源，本模块不再复制一份）；
 * 2. 踩到 Q1 红线（出现「弹出的窗口」/「窗口里登录」）→ 丢掉它，用 `AUTH_MESSAGE_FALLBACK_TEXT`
 *    （Q1 要求的「指向试跑」由界面上的动作区承担，不靠这句话）；
 * 3. 主进程没给 → 用 `AUTH_MESSAGE_FALLBACK_TEXT`。
 */
export function authMessageText(_verdict: AuthVerdict | undefined, _reason: AuthReason | undefined, message?: string): string {
  const fromMain = String(message ?? '').trim();
  if (fromMain && !/弹出的窗口|窗口里登录/.test(fromMain)) return fromMain;
  return AUTH_MESSAGE_FALLBACK_TEXT;
}

/**
 * `logged-out` 时界面必须给出的动作（Q1 + M7 写死）。
 *
 * - `login-feature-absent` / `both-feature-absent`：**两个**动作。理由：页面正常加载完却没找到
 *   登录后特征，「确实退出了」与「页面结构被改了」从外面看完全一样，只给一个动作会把人引向错的一侧；
 * - 其余 `logged-out`（停在登录页 / 命中未登录特征 / 没有桶）：一个动作就够——去「试跑」登录。
 */
export function authActions(verdict: AuthVerdict | undefined, reason?: AuthReason): string[] {
  if (normalizeVerdict(verdict) !== 'logged-out') return [];
  const r = normalizeReason(reason);
  if (r === 'login-feature-absent' || r === 'both-feature-absent') {
    return [AUTH_RELOGIN_TEXT, AUTH_CHECK_FEATURE_TEXT];
  }
  return [AUTH_TRIAL_SENTENCE];
}

/**
 * 额外下一步（Q7 的核心：两种「起不来」不许共用一句话）。
 *
 * - `env-missing`（探测期没浏览器，spawn 0）→ **去装** Chrome/Edge；
 * - `unknown/browser-launch-failed`（装了但起不来，spawn 1）→ **去排查**：给日志路径 +
 *   「用同参数手动启动一次」的具体做法。
 */
export function authNextSteps(
  verdict: AuthVerdict | undefined,
  reason: AuthReason | undefined,
  logFile?: string,
): string[] {
  const v = normalizeVerdict(verdict);
  const r = normalizeReason(reason);
  const log = String(logFile ?? '').trim();
  if (v === 'env-missing') {
    return [
      '没装浏览器 → 装 Chrome 或 Edge（任一个 Chromium 系浏览器即可）',
      '没装 playwright 包 → 在工作目录里执行 npm i -D playwright',
      '补齐后点「再体检一次」',
    ];
  }
  if (v === 'unknown' && r === 'browser-launch-failed') {
    return [
      '用同一份参数手动启动一次浏览器（或直接用 Chrome 打开这个页面），看它报什么错',
      log ? `应用日志：${log}` : '应用日志：<数据目录>/logs/app.log（设置 → 数据与备份 里能看到数据目录）',
    ];
  }
  /*
   * ④-15 / ②-03c（AR-03）：`no-criterion` 搬到 `unknown` 之后，这一步的语义变了 ——
   * 「没配已登录特征」**不是**技术异常，也**不是**「页面或网络有问题」，用户要做的是
   * 「去配置判据」。旧文案（「不是登录态的问题」）恰恰把最该说的这句推反了。
   */
  if (v === 'unknown' && r === 'no-criterion') {
    return [
      '去「登录态体检」面板，把「已登录特征」填一条**登录后才会出现的元素**（如 #user-menu）——没配判据没法判断登录态',
      '填完点「再体检一次」',
      log ? `应用日志：${log}` : '应用日志：<数据目录>/logs/app.log',
    ];
  }
  if (v === 'unknown') {
    return [
      '重试一次；连续失败说明页面或网络有问题（这条与「登录态」无关）',
      log ? `应用日志：${log}` : '应用日志：<数据目录>/logs/app.log',
    ];
  }
  return [];
}

/**
 * 界面短标签 + 语义 class（未知 verdict 一律按「判断不了」显示，不猜成已登录）。
 *
 * AR-03：`unknown` + `no-criterion` 有**专属短标签**「未体检（未配置判据）」——
 * 它既不是「已登录/未登录」，也不是「技术异常」，用户要看懂「是没配判据，不是页面坏了」。
 * 传了 `reason` 才会区分；不传时仍回到泛化的「无法判断」（老调用点零改动）。
 */
export function authVerdictView(
  verdict: AuthVerdict | undefined,
  reason?: AuthReason,
): { label: string; cls: string } {
  const v = normalizeVerdict(verdict);
  if (v === 'unknown' && normalizeReason(reason) === 'no-criterion') {
    return { label: '未体检（未配置判据）', cls: 'is-warn' };
  }
  return AUTH_VERDICT_VIEW[v];
}

/**
 * 「按未登录处理」要不要显式写出来（Q6 / ④-15，AR-03）。
 *
 * 1.37 的语义：`no-criterion` / `both-feature-absent` 不是「确认未登录」，而是 fail-closed 到
 * 可恢复的那一侧。**1.39 改了 `no-criterion` 的判决**（④-15：没配判据 = 判断不了 → 落到
 * `unknown`），于是「按未登录处理」这句话对它**不再成立** —— 它现在挂在 `unknown` 上，
 * 界面上同时出现「无法判断」+「按未登录处理」两句互相拆台（AR-03 的原话）。
 *
 * 保留 `true` 的只有 `both-feature-absent`：已登录特征与未登录特征**都配了**但都没命中，
 * 这是「有证据但都没命中」，按未登录处理仍然是对的。
 */
export function authIsFailClosed(reason: AuthReason | undefined): boolean {
  const r = normalizeReason(reason);
  return r === 'both-feature-absent';
}

/**
 * 通道未就绪 / 调用失败的统一呈现（**不抛错**、不 mock 假成功）。
 *
 * @param channelMissing true = `window.electronAPI.elAuthCheck` 不是函数（升级前）
 * @param error          通道存在但调用失败时的原文（主进程的 `error`，逐字显示）
 */
export function authChannelStateText(channelMissing: boolean, error?: string): { title: string; hint: string } {
  if (channelMissing) return { title: AUTH_PENDING_TEXT, hint: AUTH_PENDING_HINT };
  const err = String(error ?? '').trim();
  return {
    title: '体检调用失败',
    hint: err || '主进程没有返回结果，请重试；连续失败请查看应用日志',
  };
}

/* ================================================================
   profile 桶（Q2：列体积 + 手动清理，**不自动删**）
   ================================================================ */

/** `el:profile-bucket` 的 `list` 出参（只声明本片用到的字段） */
export interface ProfileBucketRow {
  hash?: string;
  origin?: string;
  accountAlias?: string;
  /**
   * t33 / S-14：后端命中 PII 形态（邮箱 / 手机号 / 证件号）时把别名打码 ——
   * 索引里只留 `origin|sha256(alias)前16` 的键 + 这个标记，`accountAlias` 是空串。
   * 界面据此显示「已按个人信息处理」，否则用户会以为「我填的别名丢了」。
   */
  accountAliasRedacted?: boolean;
  createdAt?: string;
  lastUsedAt?: string;
  exists?: boolean;
  migratedFrom?: string;
  orphan?: boolean;
  /**
   * 桶体积（字节；裁决 Q8）。
   *
   * 类型与 `src/types.ts:1194` 的 `ElProfileBucketRef.sizeBytes: number | null` **逐字对齐**：
   * `null` 的语义是**算不出来**（权限不足 / 遍历文件数超上限 / 单桶耗时超预算 / 目录已不存在），
   * **不是 0**。所以这里必须允许 `null`——**不许**把它收窄成 `number` 再用 `as any` 压掉类型错误：
   * 那样界面就会把「没算到」渲染成「0 B」，引导用户去删一个其实有几十 MB 的桶。
   * 缺字段（`undefined`）与 `null` 在界面上的含义相同：都显示「未知」。
   */
  sizeBytes?: number | null;
  /** 兼容位：主进程若换过命名，这里也吃（取不到同样回「未知」） */
  bytes?: number | null;
  size?: number | null;
}

export interface BucketListData {
  root?: string;
  legacyPresent?: boolean;
  indexCorrupt?: boolean;
  buckets?: ProfileBucketRow[];
  openSession?: Array<{ hash?: string; since?: string; kind?: string }>;
}

/**
 * 从「认识的字段名」里取体积。
 *
 * **返回 `number | null`，`null` 与 `0` 严格区分**（t25 / R13）：
 * - `0` = **算准了**是 0 字节（空桶），界面必须显示 `0 B`；
 * - `null` = 算不出来（字段是 `null` / 没给 / 非法值），界面显示「未知」，且**不计入合计**。
 *
 * Q8 的语义是「`null` 不是 0」；把两者渲染成同一句话、并把未知当 0 累加，
 * 会让「合计」这块数字凭空变小（用户会以为清理干净了）。
 */
export function bucketSizeOf(bucket: ProfileBucketRow): number | null {
  for (const key of ['sizeBytes', 'bytes', 'size'] as const) {
    const v = (bucket as Record<string, unknown>)[key];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.floor(v);
    // `null` 是「算不出来」的显式声明：**不要**继续往后面的兼容字段猜（那是同一件事的另一种写法）
    if (v === null) return null;
  }
  return null;
}

/**
 * 字节 → 人话。
 *
 * `null` / `undefined` → 「未知」；`0` → **`0 B`**（真的空）。两者不许再混成一个词（R13）。
 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '未知';
  if (bytes === 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 一行桶的展示文案（origin 可空 = 索引损坏后从磁盘反推出来的孤儿目录） */
export function bucketTitle(bucket: ProfileBucketRow): string {
  const origin = String(bucket.origin || '').trim();
  const alias = String(bucket.accountAlias || '').trim();
  // t33 / S-14：别名被打码的桶，标题里明说一句，别让人以为索引里的别名「空了」
  const redacted = bucket.accountAliasRedacted === true ? ' · 已按个人信息处理' : '';
  if (!origin) return `孤儿目录（索引里没有记录）· ${String(bucket.hash || '')}`;
  return alias ? `${origin} · ${alias}${redacted}` : `${origin} · 默认账号${redacted}`;
}

/** 桶体积的汇总（t25 / R13：未知**不计入**合计，并单独报数） */
export interface BucketSizeTotal {
  /** 已知体积之和（字节；不含未知桶） */
  knownBytes: number;
  /** 体积已知的桶数 */
  knownCount: number;
  /** 体积未知（`null`）的桶数 */
  unknownCount: number;
  /** 人话合计；`unknownCount > 0` 时显式写出「另有 N 个未知」，不把未知当 0 */
  text: string;
}

/** 把「已知道的」加起来、把「不知道的」数出来，拼成一句可直接渲染的合计话术 */
export function summariseBucketSizes(buckets: ProfileBucketRow[]): BucketSizeTotal {
  let knownBytes = 0;
  let knownCount = 0;
  let unknownCount = 0;
  for (const b of Array.isArray(buckets) ? buckets : []) {
    const n = bucketSizeOf(b);
    if (n === null) unknownCount += 1;
    else { knownBytes += n; knownCount += 1; }
  }
  const parts = [
    `共 ${knownCount + unknownCount} 个登录态目录`,
    knownCount ? `合计约 ${formatBytes(knownBytes)}` : '',
    unknownCount ? `其中 ${unknownCount} 个体积未知（算不出来，未计入合计）` : '',
  ].filter(Boolean);
  return { knownBytes, knownCount, unknownCount, text: parts.join('，') };
}

/**
 * Q2 裁决的展示预算（**只提示，不自动删**）。
 *
 * 契约没有给上限（Q2：「不设上限，但界面列出体积并要求手动清理」），所以这里给的是
 * **提示阈值**，不是删除阈值：超过它只多显示一句「建议手动清理」，绝不出现任何自动淘汰逻辑。
 */
export const BUCKET_TOTAL_HINT_BYTES = 512 * 1024 * 1024;

/**
 * 总体积提示（不设上限，只提示）。
 *
 * @param total   已知体积之和（**不含未知桶**，见 `summariseBucketSizes`）
 * @param count   桶总数（已知 + 未知）
 * @param unknown 体积算不出来的桶数（>0 时明说「未计入合计」）
 */
export function bucketTotalHint(totalBytes: number, count: number, unknown = 0): string {
  if (!count) return '还没有登录态目录（第一次跑试跑时会自动创建）';
  const unknownPart = unknown > 0 ? `，其中 ${unknown} 个体积未知（未计入合计）` : '';
  if (totalBytes >= BUCKET_TOTAL_HINT_BYTES) {
    return `共 ${count} 个登录态目录，已知体积合计约 ${formatBytes(totalBytes)}${unknownPart}：占用偏大，建议手动清理不再使用的账号。本应用不会自动删除任何登录态目录。`;
  }
  const sizePart = totalBytes > 0 || unknown === 0 ? `，已知体积合计约 ${formatBytes(totalBytes)}` : '';
  return `共 ${count} 个登录态目录${sizePart}${unknownPart}。本应用不会自动删除任何登录态目录，需要清理请点右侧「清理」。`;
}
