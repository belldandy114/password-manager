/**
 * 1.37.0（B9 / [E2]）：登录态体检的**文案与四态映射**（契约 v2 §4.5 + 裁决 Q1 / Q2 / M7 / Q6 / Q7）。
 *
 * 为什么这也要单测：这一块的验收判据全是「文案不许写错方向」，只能靠断言锁。
 * 契约 §4.5 的红线要求**双面断言**（`not` + `to` 都要有，只写 `not` 判据不足），本文件按它的
 * 五行红线表逐条落，另把 Q6 / Q7 的两处分组判据也锁住。
 */
import { describe, it, expect } from 'vitest';

import {
  AUTH_CHECK_FEATURE_TEXT, AUTH_GO_TRIAL_TEXT, AUTH_MESSAGE_FALLBACK_TEXT, AUTH_MESSAGE_UNKNOWN_REASON, AUTH_PENDING_TEXT,
  AUTH_RELOGIN_TEXT, AUTH_TRIAL_SENTENCE, AUTH_VERDICT_VIEW,
  authActions, authChannelStateText, authIsFailClosed, authMessageText, authNextSteps, authVerdictView,
  bucketSizeOf, bucketTitle, bucketTotalHint, formatBytes, normalizeReason, summariseBucketSizes,
  BUCKET_TOTAL_HINT_BYTES,
} from '../authPanelModel';

/* ================================================================
   ① 四态标签（未知 verdict 不猜成已登录）
   ================================================================ */
describe('四态映射：标签 + 语义 class', () => {
  it('四种 verdict 各一个标签，且互不相同', () => {
    const labels = (['logged-in', 'logged-out', 'unknown', 'env-missing'] as const).map((v) => authVerdictView(v).label);
    expect(labels).toEqual(['已登录', '未登录', '无法判断', '环境缺失']);
    expect(new Set(labels).size).toBe(4);
  });

  it('未传 / 未知 verdict → 按「环境异常」显示（绝不落到「已登录」）', () => {
    expect(authVerdictView(undefined).label).toBe('无法判断');
    expect(authVerdictView('weird' as never).label).toBe('无法判断');
    for (const v of ['logged-in', 'logged-out', 'unknown', 'env-missing'] as const) {
      expect(AUTH_VERDICT_VIEW[v].label).not.toBe('');
    }
  });

  /* t30 / A-11：旧标签「环境异常」vs「环境缺失」只差一个字，用户分不清「重试」还是「去装」 */
  it('unknown 与 env-missing 的短标签语义可区分（不是只差一字）', () => {
    const unknown = AUTH_VERDICT_VIEW.unknown.label;
    const envMissing = AUTH_VERDICT_VIEW['env-missing'].label;
    expect(unknown).not.toBe(envMissing);
    expect(unknown.slice(0, 2)).not.toBe(envMissing.slice(0, 2)); // 前缀不同
    // 语义方向：unknown = 判断不了（重试）；env-missing = 缺东西（去装）
    expect(unknown).toMatch(/无法判断/);
    expect(envMissing).toMatch(/缺失/);
  });
});

/* ================================================================
   ② 文案真源 = 主进程 `message`（t30 / A-10：渲染层不再复制一份 §4.5）
   ================================================================ */
/**
 * 下面这 11 行是**契约 §4.5 的原文**，在本文件里的角色是**输入夹具**：
 * 渲染层要证明的是「主进程给什么就显示什么」，而不是自己再存一份文案。
 * 为什么不再存一份：主进程 `AUTH_MSG` 才是真源，复制到渲染层必然漂移，
 * 而且会顺手长出契约外的第 5 句（旧版 env-missing 兜底「…至少缺一项」就是这么来的）。
 */
const CONTRACT_MSGS: Array<[Parameters<typeof authMessageText>[0], string, string]> = [
  ['logged-in', 'criterion-hit', '已登录（命中已登录特征）'],
  ['logged-out', 'login-form', '未登录：页面停在登录页，请到「试跑」打开页面登录后重试'],
  ['logged-out', 'login-url', '未登录：页面停在登录页，请到「试跑」打开页面登录后重试'],
  ['logged-out', 'login-feature-absent', '未登录：页面上找不到已登录特征。请先到「试跑」重新登录；登录后仍这样，请确认「已登录特征」元素是否还对'],
  ['logged-out', 'logout-criterion-hit', '未登录（命中未登录特征），请到「试跑」登录后重试'],
  ['logged-out', 'both-feature-absent', '未登录：已登录特征与未登录特征都没命中。请先到「试跑」重新登录；登录后仍这样，请确认两条特征元素是否还对'],
  ['unknown', 'no-criterion', '无法判断：没配置「登录特征」，没有依据下结论。请在「登录态体检」面板把「登录后才会出现的元素」填一条，再体检一次'],
  ['logged-out', 'bucket-missing', '未登录：这个站点的这个账号还没有登录态目录，请到「试跑」登录一次'],
  ['unknown', 'browser-launch-failed', '无法判断：浏览器没能启动，请重试（若一直失败请检查本机 Chrome 是否可用）'],
  ['unknown', 'navigation-failed', '无法判断：页面没能打开（超时或导航失败），请重试'],
  ['unknown', 'script-error', '无法判断：页面脚本执行出错，请重试（详情见应用日志）'],
];

/** 把契约原文当 message 喂进去，拿到渲染层实际会显示的那句（红线断言都基于它） */
const shownText = (verdict: Parameters<typeof authMessageText>[0], reason: string): string => {
  const row = CONTRACT_MSGS.find(([v, r]) => v === verdict && r === reason);
  return authMessageText(verdict, reason, row ? row[2] : undefined);
};

describe('§4.5 文案：主进程给什么就显示什么（渲染层零复制）', () => {
  it('11 行契约原文逐字透传', () => {
    for (const [verdict, reason, contractText] of CONTRACT_MSGS) {
      expect(authMessageText(verdict, reason, contractText)).toBe(contractText);
    }
  });

  it('A-10：主进程没给 message 时只有**一句**兜底，且不是任何 §4.5 句子', () => {
    const fallback = authMessageText('unknown', 'browser-launch-failed');
    expect(fallback).toBe(AUTH_MESSAGE_FALLBACK_TEXT);
    // 同一句兜底被所有 (verdict, reason) 共用 —— 证明没有按 reason 各存一份
    for (const [verdict, reason] of CONTRACT_MSGS) {
      expect(authMessageText(verdict, reason)).toBe(AUTH_MESSAGE_FALLBACK_TEXT);
    }
    // 不许冒充任何 verdict 语义（红线：unknown 不许暗示登录结论；env-missing 不许只说「至少缺一项」）
    expect(fallback).not.toMatch(/^已登录|^未登录|^无法判断|^没找到/);
    expect(fallback).not.toContain('至少缺一项');
    expect(fallback.length).toBeGreaterThan(10);
    // 旧名只是同一句的别名（单点真源）
    expect(AUTH_MESSAGE_UNKNOWN_REASON).toBe(AUTH_MESSAGE_FALLBACK_TEXT);
  });

  it('A-10：契约外的第 5 句不存在（旧 env-missing 兜底已删）', () => {
    const all = CONTRACT_MSGS.map(([, , text]) => text);
    const fallback = AUTH_MESSAGE_FALLBACK_TEXT;
    expect(all).not.toContain(fallback);                        // 兜底句不属于 §4.5 那 11 行
    expect(all.join('｜')).not.toContain('至少缺一项');          // 旧第 5 句的字样全清
    expect(fallback).not.toContain('Node.js / playwright 包');   // 也不再伪装成「缺什么」
  });

  it('reason 归一：v1 老名字落到 v2 新名字（criterion-miss / both-miss）', () => {
    expect(normalizeReason('criterion-miss')).toBe('login-feature-absent');
    expect(normalizeReason('both-miss')).toBe('both-feature-absent');
  });

  it('主进程的报文踩了 Q1 红线 → 丢掉它，用同一句兜底（不再按 reason 各写一份）', () => {
    const bad = '未登录：请在弹出的窗口里登录后点「重试」';
    const out = authMessageText('logged-out', 'login-form', bad);
    expect(out).not.toMatch(/弹出的窗口|窗口里登录/);
    expect(out).toBe(AUTH_MESSAGE_FALLBACK_TEXT);
  });
});

/* ================================================================
   ③ §4.5 红线表（双面断言：not + to）
   ================================================================ */
describe('§4.5 红线表：双面断言', () => {
  const loggedOut = [
    'login-form', 'login-url', 'login-feature-absent', 'logout-criterion-hit',
    'both-feature-absent', 'bucket-missing',
    // ④-15（AR-03）：no-criterion 已搬到 unknown —— 它不再是「未登录」，
    // 所以不能再进这组「logged-out 红线」断言（否则就是把新判决按旧口径判红）。
  ];

  it('红线①：logged-out 不出现「选择器未命中 / 没命中这条定位器」，且必须含「未登录」', () => {
    for (const reason of loggedOut) {
      const msg = shownText('logged-out', reason);
      expect(msg).not.toMatch(/选择器未命中|没命中这条定位器/);
      expect(msg).toMatch(/未登录/);
    }
  });

  it('红线②：logged-out 必须指向「试跑」；两个「特征」情形还要两个动作', () => {
    for (const reason of loggedOut) {
      expect(shownText('logged-out', reason)).toMatch(/「试跑」/);
    }
    for (const reason of ['login-feature-absent', 'both-feature-absent']) {
      const acts = authActions('logged-out', reason).join('｜');
      expect(acts).toMatch(/重新登录/);
      expect(acts).toMatch(/确认.*元素是否还对/);
    }
  });

  it('红线③：logged-out 不得出现「弹出的窗口」「窗口里登录」', () => {
    for (const reason of loggedOut) {
      expect(shownText('logged-out', reason)).not.toMatch(/弹出的窗口|窗口里登录/);
      expect(authActions('logged-out', reason).join('｜')).not.toMatch(/弹出的窗口|窗口里登录/);
    }
  });

  it('红线④：unknown 必须含「无法判断」，且不得出现「已登录」「未登录」', () => {
    for (const reason of ['browser-launch-failed', 'navigation-failed', 'script-error']) {
      const msg = shownText('unknown', reason);
      expect(msg).toMatch(/无法判断/);
      expect(msg).not.toMatch(/已登录|未登录/);
    }
  });

  it('红线⑤：env-missing 必须说缺什么（不是「无法判断」）', () => {
    const msg = shownText('env-missing', 'env-missing');
    expect(msg).toMatch(/没找到|不存在|没有/);
    expect(msg).not.toMatch(/^无法判断/);
  });

  it('unknown 的兜底文案不是「环境异常」四个字了事（Q7）', () => {
    for (const reason of ['browser-launch-failed', 'navigation-failed', 'script-error']) {
      const msg = shownText('unknown', reason);
      expect(msg.length).toBeGreaterThan(10);
    }
  });
});

/* ================================================================
   ④ Q6：no-criterion / both-feature-absent 归「按未登录处理」
   ================================================================ */
describe('Q6：没证据 = 按未登录处理（不是环境异常，也不是「已确认未登录」）', () => {
  it('两种情形都被标成 fail-closed，且都落到 logged-out 方向', () => {
    // ④-15（AR-03）：no-criterion 现在是 unknown，「按未登录处理」对它与事实不符 → 不再 fail-closed
    expect(authIsFailClosed('no-criterion')).toBe(false);
    expect(authIsFailClosed('both-feature-absent')).toBe(true);
    expect(authIsFailClosed('login-form')).toBe(false);
    for (const reason of ['both-feature-absent']) {
      expect(shownText('logged-out', reason)).toMatch(/未登录/);
      expect(authActions('logged-out', reason).length).toBeGreaterThan(0);
    }
  });

  it('no-criterion 的文案改成「判断不了 + 去配特征」，不再出现「按未登录处理」（④-15 / AR-03）', () => {
    const msg = shownText('unknown', 'no-criterion');
    expect(msg).toMatch(/无法判断/);
    expect(msg).not.toMatch(/按未登录处理/);
    expect(msg).toMatch(/登录态体检|登录后才会出现的元素/); // 指向「去配置已登录特征」
  });

  it('no-criterion 已在 unknown 组里（unknown 四类），bucket-missing 仍留 logged-out', () => {
    // A-10 收口后，reason→文案的映射不在渲染层了；这里改为核对「契约夹具」的分组事实
    const unknownReasons = CONTRACT_MSGS.filter(([v]) => v === 'unknown').map(([, r]) => r).sort();
    expect(unknownReasons).toEqual(['browser-launch-failed', 'navigation-failed', 'no-criterion', 'script-error']);
    const loggedOutReasons = CONTRACT_MSGS.filter(([v]) => v === 'logged-out').map(([, r]) => r);
    expect(loggedOutReasons).not.toContain('no-criterion'); // ④-15：已搬到 unknown
    expect(loggedOutReasons).toContain('both-feature-absent');
    expect(loggedOutReasons).toContain('bucket-missing'); // Q2：桶没了也是未登录，不是 unknown
    // ④-15 的分组事实：no-criterion 属于 unknown
    expect(unknownReasons).toContain('no-criterion');
  });

  it('停在登录页只要一个动作（不用给「确认特征」）', () => {
    expect(authActions('logged-out', 'login-form')).toEqual([AUTH_TRIAL_SENTENCE]);
    expect(authActions('logged-out', 'login-feature-absent')).toEqual([AUTH_RELOGIN_TEXT, AUTH_CHECK_FEATURE_TEXT]);
  });

  it('非 logged-out 不给登录动作', () => {
    for (const v of ['logged-in', 'unknown', 'env-missing'] as const) {
      expect(authActions(v, 'criterion-hit')).toEqual([]);
    }
  });
});

/* ================================================================
   ⑤ Q7：两种「起不来」给不同下一步
   ================================================================ */
describe('Q7：没装浏览器 → 去装；装了但起不来 → 去排查', () => {
  it('env-missing 引导装 Chrome/Edge（不是让你去排查日志）', () => {
    const steps = authNextSteps('env-missing', 'env-missing').join('｜');
    expect(steps).toMatch(/Chrome|Edge/);
    expect(steps).toContain('npm i -D playwright');
    expect(steps).not.toContain('应用日志');
  });

  it('unknown/browser-launch-failed 引导排查，并给出日志路径', () => {
    const steps = authNextSteps('unknown', 'browser-launch-failed', 'C:\\data\\logs\\app.log').join('｜');
    expect(steps).toContain('手动启动一次');
    expect(steps).toContain('C:\\data\\logs\\app.log');
  });

  it('没给 logFile 时也说清去哪看（不空手）', () => {
    const steps = authNextSteps('unknown', 'browser-launch-failed').join('｜');
    expect(steps).toContain('app.log');
  });

  it('两组的下一步不一样（不许共用一句话）', () => {
    const a = authNextSteps('env-missing', 'env-missing').join('｜');
    const b = authNextSteps('unknown', 'browser-launch-failed').join('｜');
    expect(a).not.toBe(b);
  });

  it('已登录 / 未登录不需要「排查下一步」', () => {
    expect(authNextSteps('logged-in', 'criterion-hit')).toEqual([]);
    expect(authNextSteps('logged-out', 'login-form')).toEqual([]);
  });
});

/* ================================================================
   ⑥ 通道未就绪：明确降级（不是错误、不是 TODO、不 mock 成功）
   ================================================================ */
describe('通道未就绪：明确降级', () => {
  it('通道缺失 → 「通道未就绪（更新后可用）」+ 一句为什么', () => {
    const s = authChannelStateText(true);
    expect(s.title).toBe(AUTH_PENDING_TEXT);
    expect(s.title).toBe('通道未就绪（更新后可用）');
    expect(s.hint).toContain('el:auth-check');
    expect(s.hint).not.toContain('TODO');
  });

  it('通道在但调用失败 → 原样给主进程的错误，不编成「未登录」', () => {
    const s = authChannelStateText(false, '正在运行，请稍候');
    expect(s.title).toBe('体检调用失败');
    expect(s.hint).toBe('正在运行，请稍候');
    expect(s.title).not.toContain('未登录');
  });
});

/* ================================================================
   ⑦ Q2：桶体积与总量提示（只提示、不自动删）
   ================================================================ */
describe('Q2 / R13：桶体积（0 与 null 严格区分）', () => {
  it('formatBytes：`null` → 未知；`0` → **0 B**（真的是空，不是「拿不到」）', () => {
    expect(formatBytes(null)).toBe('未知');
    expect(formatBytes(undefined)).toBe('未知');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB');
  });

  it('T25/R13 反例哨兵：旧实现把 0 也说成「未知」，这条断言就是它当年的形状', () => {
    // 旧口径（已废弃）：`if (!bytes) return '未知'` 会把 0 也吞掉
    const legacyWouldSayUnknown = ((bytes: number) => (!bytes ? '未知' : 'x'))(0);
    expect(legacyWouldSayUnknown).toBe('未知');
    expect(formatBytes(0)).not.toBe(legacyWouldSayUnknown); // 现在必须区分
  });

  it('Q8：sizeBytes === 0 是「算准的空桶」→ 0，sizeBytes === null 是「算不出来」→ null', () => {
    expect(bucketSizeOf({ sizeBytes: 0 })).toBe(0);
    expect(bucketSizeOf({ sizeBytes: null })).toBeNull();
    expect(bucketSizeOf({})).toBeNull();
    expect(bucketSizeOf({ sizeBytes: null, bytes: 4096 })).toBeNull(); // null 是显式声明，不再往后猜
    expect(bucketSizeOf({ bytes: 4096 })).toBe(4096);
  });

  it('合计：未知桶**不计入**合计，并单独报数（R13）', () => {
    const t = summariseBucketSizes([
      { sizeBytes: 1024 },
      { sizeBytes: 0 },        // 空桶：计入 0，但「已知道」
      { sizeBytes: null },     // 算不出来：不计入
    ]);
    expect(t.knownCount).toBe(2);
    expect(t.unknownCount).toBe(1);
    expect(t.knownBytes).toBe(1024);
    expect(t.text).toContain('共 3 个登录态目录');
    expect(t.text).toContain('其中 1 个体积未知（算不出来，未计入合计）');
    // 全未知时不许编一个「合计 0 B」
    const allUnknown = summariseBucketSizes([{ sizeBytes: null }, { sizeBytes: null }]);
    expect(allUnknown.knownBytes).toBe(0);
    expect(allUnknown.text).not.toContain('0 B');
    expect(allUnknown.text).toContain('其中 2 个体积未知');
  });

  it('桶标题：有 origin 与别名时拼出来；没有 origin 就明确说是孤儿目录', () => {
    expect(bucketTitle({ origin: 'https://a.example.com', accountAlias: '测试账号' })).toBe('https://a.example.com · 测试账号');
    expect(bucketTitle({ origin: 'https://a.example.com' })).toBe('https://a.example.com · 默认账号');
    expect(bucketTitle({ hash: 'abc' })).toContain('孤儿目录');
  });

  /* t33 / S-14：别名被打码的桶不能显示成「别名空了」 */
  it('S-14：accountAliasRedacted 的桶在标题里明说「已按个人信息处理」', () => {
    const redacted = bucketTitle({ origin: 'https://a.example.com', accountAlias: '', accountAliasRedacted: true });
    expect(redacted).toBe('https://a.example.com · 默认账号 · 已按个人信息处理');
    expect(redacted).toContain('已按个人信息处理');
    // 未打码的桶一个字都不多
    expect(bucketTitle({ origin: 'https://a.example.com', accountAlias: '测试账号' })).toBe('https://a.example.com · 测试账号');
  });

  it('总量提示明确写「不会自动删除」，且把未知数说出来（Q2 + R13）', () => {
    expect(bucketTotalHint(0, 0)).toContain('第一次跑试跑时');
    const normal = bucketTotalHint(1024, 1);
    expect(normal).toContain('不会自动删除');
    const mixed = bucketTotalHint(1024, 3, 2);
    expect(mixed).toContain('其中 2 个体积未知（未计入合计）');
    const big = bucketTotalHint(BUCKET_TOTAL_HINT_BYTES + 1, 6);
    expect(big).toContain('不会自动删除');
    expect(big).toContain('建议手动清理');
    for (const s of [normal, big, mixed]) {
      expect(s).not.toContain('自动清理');
      expect(s).not.toContain('自动淘汰');
    }
  });

  it('按钮文案指向「试跑」（Q1）', () => {
    expect(AUTH_GO_TRIAL_TEXT).toContain('试跑');
    expect(AUTH_TRIAL_SENTENCE).toContain('「试跑」');
  });
});