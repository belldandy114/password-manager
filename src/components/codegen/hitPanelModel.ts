/**
 * 点验面板的**状态机与文案**（纯函数，零 React、零 DOM）。
 *
 * 为什么从 `HitTestPanel.tsx` 里拆出来：这张 12 态表是「界面与主进程事实字段的唯一映射」，
 * 它必须能被单测逐条锁死（外层组件渲染不了、也没必要为了测映射去装 jsdom）。
 * 组件只消费 `hitViewOf()` 的结果，不再自己写 if —— 否则状态判断会散成两处，必然漂移。
 *
 * 契约：`docs/契约-元素库-A0A1A2.md` [A2-3]（7 个 reason 的语义与逐字文案）/ [A2-4]（失败不带事实）；
 * 方案：`docs/方案-元素库-A0A1A2-界面.md` §2.1-§2.3。
 */

import type { ElHitFacts, ElHitSession, ElHitTestResult } from '../../types';
/* ================================================================
   状态机（纯函数，可单测；组件只做渲染与调用）
   ================================================================ */

/** 12 个 UI 状态（顺序 = 文档顺序，改动必须同步 `docs/方案-…-界面.md` §2.2 的表） */
export const HIT_UI_STATES = [
  'idle',
  'connecting',
  'ok',
  'multi',
  'not-found',
  'not-visible',
  'iframe-only',
  'login-required',
  'unsupported',
  'timeout',
  'failed',
  'session-ended',
] as const;

export type HitUiState = (typeof HIT_UI_STATES)[number];

/** `.dev-tag` 真实存在的 5 档（redesign.css:8819-8832；**没有** `is-warn` / `is-error`） */
export interface HitTag {
  text: string;
  cls: string;
}

export interface HitView {
  state: HitUiState;
  tag: HitTag;
  /** 结论行文案（逐字；多命中包含「匹配到 N 个，框的是第 1 个」） */
  verdict: string;
  /** 只有真的查过才有（`[A2-4]`：失败态没有这个字段） */
  facts?: ElHitFacts;
  /** 只有 `failed` 有 */
  error?: { message: string; code: string };
}

/** 常驻说明行（[N-2] 与 [A2-14] 的结论句；两条都逐字定稿，别改写） */
export const HIT_NOTE_IFRAME = '该元素在 iframe 中，请切换试跑验证（Playwright 试跑；shadow DOM 同样不支持）';
export const HIT_NOTE_TRIAL =
  '试跑验的是「Playwright 认不认」，点验验的是「我机器上现在指到哪个元素」；两者不一致时以试跑为准';
/*
 * 试跑三态（0 命中 / 需要登录 / 依赖缺失）的文案**由后端回执给出**，本模型只负责展示
 * `ElTrialResult.message`，不在这里另造一套三态映射——否则同一件事会有两份措辞。
 */

/** `reason='ok'` 的单/多命中文案。`total` 是实数，`truncated` 单独追加，不合并句子。 */
function okVerdict(total: number, visible: boolean, truncated: boolean): string {
  const tail = truncated ? '（已截断到 50）' : '';
  if (total > 1) {
    // 任务书逐字要求「匹配到 3 个，框的是第 1 个」；后半句补的是「第一个可见性」这个**另一个事实**
    // （契约 [A2-3] 的 ok 文案含它）。两句合成一行，不并列两个结论位。
    return `匹配到 ${total} 个，框的是第 1 个；第一个${visible ? '可见' : '不可见'}${tail}`;
  }
  return `命中 ${total} 个，第一个${visible ? '可见' : '不可见'}${tail}`;
}

/**
 * 事实字段 → 界面状态（**唯一**的状态判定处；组件不许自己写 if）。
 *
 * 优先级（顺序即语义，改顺序就是改行为）：
 *   busy（请求在飞）> fail（`success:false`）> result.hit.reason > session.open===false > idle
 *
 * 为什么 `not-visible` 排在 `ok` 之前：`[A2-3]` 里两者的条件重叠
 * （`ok` = `total > 0`，`not-visible` = `total > 0 && visible === false`），
 * 更具体的条件必须优先，否则「命中 1 个但不可见」会被渲染成成功态。
 */
export function hitViewOf(input: {
  busy?: boolean;
  fail?: { error: string; code?: string } | null;
  result?: ElHitTestResult | null;
  session?: ElHitSession | null;
}): HitView {
  if (input.busy) {
    return {
      state: 'connecting',
      tag: { text: '连接中', cls: 'is-unknown' },
      verdict: '正在连接浏览器（最多 30 秒）：首次会新开一个窗口，用的是它当时的登录态',
    };
  }

  if (input.fail) {
    const code = String(input.fail.code || '').trim();
    return {
      state: 'failed',
      tag: { text: '失败', cls: 'is-fail' },
      verdict: `点验没跑起来：${input.fail.error}`,
      error: { message: input.fail.error, code: code || '—' },
    };
  }

  const hit = input.result?.hit;
  if (hit) {
    switch (hit.reason) {
      case 'ok':
        return hit.total > 1
          ? {
            state: 'multi',
            tag: { text: `命中 ${hit.total}`, cls: 'is-heur' },
            verdict: okVerdict(hit.total, hit.visible, hit.truncated),
            facts: hit,
          }
          : {
            state: 'ok',
            tag: { text: '命中 1', cls: 'is-ok' },
            verdict: okVerdict(hit.total, hit.visible, hit.truncated),
            facts: hit,
          };
      case 'not-visible':
        return {
          state: 'not-visible',
          tag: { text: '命中但不可见', cls: 'is-heur' },
          verdict: '命中了但不可见（可能被折叠 / 隐藏）',
          facts: hit,
        };
      case 'not-found':
        return {
          state: 'not-found',
          tag: { text: '未命中', cls: 'is-fail' },
          verdict: '没命中：页面上找不到这条定位器',
          facts: hit,
        };
      case 'iframe-only':
        return {
          state: 'iframe-only',
          tag: { text: '不支持 iframe', cls: 'is-unknown' },
          verdict: `该元素在 iframe 中，请切换试跑验证：主文档没命中，但页面有 ${hit.iframes} 个 iframe；本版不进 iframe（iframe / shadow DOM 不支持）`,
          facts: hit,
        };
      case 'login-required':
        return {
          state: 'login-required',
          tag: { text: '需要登录', cls: 'is-heur' },
          verdict: '页面需要登录：已登录特征元素优先，URL 仅弱信号；在打开的浏览器里登录后再点一次',
          facts: hit,
        };
      case 'unsupported':
        return {
          state: 'unsupported',
          tag: { text: '暂不支持', cls: 'is-unknown' },
          verdict: '这条定位器暂不支持浏览器点验（请在 Playwright 试跑里验证）',
          facts: hit,
        };
      case 'timeout':
      default:
        return {
          state: 'timeout',
          tag: { text: '超时', cls: 'is-heur' },
          verdict: '点验超时（已返回已完成的事实），请重试',
          facts: hit,
        };
    }
  }

  if (input.session && input.session.open === false && String(input.session.sessionId || '') !== '') {
    // sessionId 非空 = 「确实有过一次会话，现在结束了」；从没连过（sessionId 为 '' ）应留在 idle，
    // 否则一进页面就显示「会话已结束」，看起来像刚失败过。
    return {
      state: 'session-ended',
      tag: { text: '会话已结束', cls: 'is-unverified' },
      verdict: '会话已结束（浏览器已关闭）；再点「▶ 校验」会重新拉起',
    };
  }

  return {
    state: 'idle',
    tag: { text: '未开始', cls: 'is-unverified' },
    verdict: '还没验过：点「▶ 校验」会在你的浏览器里打开这个地址，并把命中的元素框出来',
  };
}

/**
 * 组头摘要「族前缀之后那一截」（1.40 / 方案 §3.2 决策 1；`元 · 内容` 的拼装见 `ElementLibTab` 的 `groupMeta`）。
 *
 * 为什么需要它：`el-hit` 的组头摘要原来是**写死的** `不写库`，而摘要行在**收起态仍然可见**
 * （组体走 `hidden`）—— 于是用户点验了 1 条、3 条、全未命中，收起后看到的永远是同一句
 * 「不写库」。这不是排版问题，是**唯一可见的结论位在说静止的假话**。方案要求它跟点验结果走。
 *
 * 为什么放这里而不是组件里：本文件的文件头已经定了纪律 ——
 * 「组件只消费 `hitViewOf()` 的结果，不再自己写 if；否则状态判断会散成两处，必然漂移」。
 * 摘要也是一种状态→文案的映射，必须和 12 态同一个真源，否则下次加状态时摘要必然漏改。
 *
 * 三条硬口径（每条都有对应用例）：
 * 1. **`failed` 只写「失败」，不带任何数字**（[A2-4]：`success:false` 没有事实字段，
 *    写「命中 0」等于把「没验」冒充成「没命中」）；
 * 2. **`connecting` 说「点验中…」**，不许落到「未命中 / 未点验」（请求还在飞，结论未定）；
 * 3. **`not-visible` 带出「不可见」**：它既不是干净的「命中 N」（用户会以为能直接用），
 *    也不是「未命中」（元素其实在）。
 *
 * 没有 `default` 分支是**故意的**：`switch` 覆盖 `HitUiState` 全 12 项后 TS 能证明穷尽，
 * 将来往 `HIT_UI_STATES` 加一态而忘了给摘要，这里会直接编译失败，而不是静默落到兜底文案。
 */
export function hitSummaryOf(view: HitView): string {
  /** `ok` / `multi` / `not-visible` 都带实际条数；其余状态没有事实字段，读不到就当 0（不会展示） */
  const total = view.facts?.total ?? 0;
  switch (view.state) {
    case 'idle':
      return '未点验';
    case 'connecting':
      return '点验中…';
    case 'ok':
    case 'multi':
      return `命中 ${total}`;
    case 'not-visible':
      return `命中 ${total} · 不可见`;
    case 'not-found':
      return '未命中';
    case 'iframe-only':
      return '不支持 iframe';
    case 'login-required':
      return '需要登录';
    case 'unsupported':
      return '暂不支持';
    case 'timeout':
      return '超时';
    case 'failed':
      return '失败';
    case 'session-ended':
      return '会话已结束';
  }
}

/** 主按钮文案（按状态变；其余按钮固定） */
export function runLabelOf(state: HitUiState): string {
  if (state === 'connecting') return '校验中…';
  if (state === 'session-ended') return '重新开始';
  if (state === 'login-required') return '再点一次';
  if (state === 'timeout' || state === 'failed') return '重试';
  if (state === 'idle') return '▶ 校验';
  return '重新校验';
}
