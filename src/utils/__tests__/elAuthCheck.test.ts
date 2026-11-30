import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  AUTH_BUDGET,
  AUTH_ENV_MSG,
  AUTH_LOGIN_RE_SOURCE,
  AUTH_MSG,
  AUTH_REASONS,
  AUTH_SENTINEL,
  AUTH_VERDICTS,
  BUDGET,
  ERR,
  buildAuthCheckScript,
  buildTrialScript,
  computeAuthBudget,
  loginSignalOf,
  maskUrl,
  parseAuthCheckOutput,
  redactUrlInText,
  sanitizeAuthFacts,
  authErrorCode,
  summarizeChildError,
  stripCommentsAndStrings,
  readSourceSafely,
  looksLikePiiAlias,
  checkClearTargetDir,
  buildAuditLine,
  computeBudget,
  parseAuthOutput,
  validateAuthCheckArgs,
  verdictFromProbe,
} from '../../../electron/element-args.js';

/**
 * 元素库 1.37 [E2] · 登录态体检（契约 v2 §4 + 裁决 M6 / M7 / M8 / M10 / Q4 / Q6 / Q7）。
 *
 * 执行前提（M6）：第 1–6 组与第 9 组**全部打纯函数 `parseAuthCheckOutput(facts, opts)`**，
 * 不启浏览器、不 await、不等真实超时（M8：超时是注入的布尔）。
 * 若求值写进脚本文本，这些用例就只能靠「真起 Chrome + 真站点」穷举 —— 本文件的存在即是判据。
 */

/** 一份默认「已登录页面、无密码框」的事实桩 */
const factsOf = (over: Record<string, unknown> = {}) => ({
  url: 'https://a.example.com/home',
  hasPasswordInput: false,
  criterionHit: null,
  logoutCriterionHit: null,
  readyState: 'complete',
  navError: null,
  scriptError: null,
  ms: 42,
  ...over,
});

describe('[E2] §4.7-1/-2 四态穷举矩阵（9 行，行数与内容固定）', () => {
  const rows: Array<{ name: string; facts: any; opts?: any; verdict: string; reason: string }> = [
    { name: '① 已登录页面（档 C 命中）', facts: factsOf({ criterionHit: 2, logoutCriterionHit: 0 }), verdict: 'logged-in', reason: 'criterion-hit' },
    { name: '② 有密码框（典型登录页）', facts: factsOf({ hasPasswordInput: true }), verdict: 'logged-out', reason: 'login-form' },
    { name: '③ URL 落 SSO', facts: factsOf({ url: 'https://sso.example.com/sso/index' }), verdict: 'logged-out', reason: 'login-url' },
    { name: '④ 登录后特征未命中（档 B）', facts: factsOf({ criterionHit: 0 }), verdict: 'logged-out', reason: 'login-feature-absent' },
    { name: '⑤ 命中未登录特征', facts: factsOf({ criterionHit: 0, logoutCriterionHit: 3 }), verdict: 'logged-out', reason: 'logout-criterion-hit' },
    { name: '⑥ 两条特征都没命中（档 C）', facts: factsOf({ criterionHit: 0, logoutCriterionHit: 0 }), verdict: 'logged-out', reason: 'both-feature-absent' },
    { name: '⑦ 默认档（没配特征）', facts: factsOf(), verdict: 'logged-out', reason: 'no-criterion' },
    { name: '⑧ 桶被清掉（Q2）', facts: factsOf(), opts: { bucketMissing: true }, verdict: 'logged-out', reason: 'bucket-missing' },
    { name: '⑨ 环境缺 node（第 0 层）', facts: factsOf(), opts: { envMissing: 'node' }, verdict: 'env-missing', reason: 'env-missing' },
  ];

  it('9 行逐行断言 (verdict, reason) 全等，且组合都在 AUTH_REASONS 表内', () => {
    expect(rows).toHaveLength(9);
    for (const row of rows) {
      const got = parseAuthCheckOutput(row.facts, row.opts);
      expect(got.verdict, row.name).toBe(row.verdict);
      expect(got.reason, row.name).toBe(row.reason);
      expect(AUTH_REASONS[got.verdict]).toContain(got.reason);
    }
  });

  it('§4.7-2 无第五值：verdict 集合 ⊆ 四态', () => {
    const seen = new Set(rows.map((r) => parseAuthCheckOutput(r.facts, r.opts).verdict));
    for (const v of seen) expect(AUTH_VERDICTS).toContain(v);
    expect(seen.size).toBeLessThanOrEqual(4);
  });

  it('同一输入两次跑出同一结论（纯函数，无时钟无 IO）', () => {
    for (const row of rows) {
      expect(parseAuthCheckOutput(row.facts, row.opts)).toEqual(parseAuthCheckOutput(row.facts, row.opts));
    }
  });

  it('§4.7-3 层序一票否决（最坏方向）：有密码框 + 特征命中 3 次 → 仍是 logged-out/login-form', () => {
    const r = parseAuthCheckOutput(factsOf({ hasPasswordInput: true, criterionHit: 3, logoutCriterionHit: 0, url: 'https://a.example.com/sso/login' }));
    expect(r).toMatchObject({ verdict: 'logged-out', reason: 'login-form' });
    expect(r.verdict).not.toBe('logged-in');
  });

  it('§4.7-4 默认档必须是 logged-out/no-criterion（证伪：logged-in 或 unknown）', () => {
    const r = parseAuthCheckOutput({ hasPasswordInput: false, criterionHit: null, logoutCriterionHit: null, url: 'https://a.example.com/home' });
    expect(r).toMatchObject({ verdict: 'logged-out', reason: 'no-criterion' });
  });

  it('§4.7-5 未命中特征三态都精确落 logged-out，且旧名 criterion-miss / both-miss 已废弃', () => {
    expect(parseAuthCheckOutput(factsOf({ criterionHit: 0, logoutCriterionHit: null }))).toMatchObject({ verdict: 'logged-out', reason: 'login-feature-absent' });
    expect(parseAuthCheckOutput(factsOf({ criterionHit: 0, logoutCriterionHit: 2 }))).toMatchObject({ verdict: 'logged-out', reason: 'logout-criterion-hit' });
    expect(parseAuthCheckOutput(factsOf({ criterionHit: 0, logoutCriterionHit: 0 }))).toMatchObject({ verdict: 'logged-out', reason: 'both-feature-absent' });
    const allReasons = Object.values(AUTH_REASONS).flat();
    expect(allReasons).not.toContain('criterion-miss');
    expect(allReasons).not.toContain('both-miss');
    expect(Object.keys(AUTH_MSG).some((k) => k.includes('criterion-miss') || k.includes('both-miss'))).toBe(false);
  });

  it('§4.7-6 unknown 只剩三类技术异常（证伪：落 logged-out / env-missing）', () => {
    expect(parseAuthCheckOutput(factsOf({ navError: 'Timeout 8000ms exceeded' })))
      .toMatchObject({ verdict: 'unknown', reason: 'navigation-failed' });
    expect(parseAuthCheckOutput(factsOf({ scriptError: 'TypeError: x is not a function' })))
      .toMatchObject({ verdict: 'unknown', reason: 'script-error' });
    expect(parseAuthCheckOutput(factsOf(), { launchFailed: true }))
      .toMatchObject({ verdict: 'unknown', reason: 'browser-launch-failed' });
    expect(AUTH_REASONS.unknown.sort()).toEqual(['browser-launch-failed', 'navigation-failed', 'script-error']);
  });
});

describe('[E2] §4.7-7 文案逐字（11 行 toBe）+ §4.5 红线双面断言', () => {
  it('11 行文案逐字相等', () => {
    expect(AUTH_MSG['logged-in/criterion-hit']).toBe('已登录（命中已登录特征）');
    expect(AUTH_MSG['logged-out/login-form']).toBe('未登录：页面停在登录页，请到「试跑」打开页面登录后重试');
    expect(AUTH_MSG['logged-out/login-url']).toBe('未登录：页面停在登录页，请到「试跑」打开页面登录后重试');
    expect(AUTH_MSG['logged-out/login-feature-absent']).toBe('未登录：页面上找不到已登录特征。请先到「试跑」重新登录；登录后仍这样，请确认「已登录特征」元素是否还对');
    expect(AUTH_MSG['logged-out/logout-criterion-hit']).toBe('未登录（命中未登录特征），请到「试跑」登录后重试');
    expect(AUTH_MSG['logged-out/both-feature-absent']).toBe('未登录：已登录特征与未登录特征都没命中。请先到「试跑」重新登录；登录后仍这样，请确认两条特征元素是否还对');
    expect(AUTH_MSG['logged-out/no-criterion']).toBe('未登录（没有配置「已登录特征」，按未登录处理）：请到「试跑」打开页面登录一次');
    expect(AUTH_MSG['logged-out/bucket-missing']).toBe('未登录：这个站点的这个账号还没有登录态目录，请到「试跑」登录一次');
    expect(AUTH_MSG['unknown/browser-launch-failed']).toBe('无法判断：浏览器没能启动，请重试（若一直失败请检查本机 Chrome 是否可用）');
    expect(AUTH_MSG['unknown/navigation-failed']).toBe('无法判断：页面没能打开（超时或导航失败），请重试');
    expect(AUTH_MSG['unknown/script-error']).toBe('无法判断：页面脚本执行出错，请重试（详情见应用日志）');
    // 11 行全覆盖：表里没有第 12 条，也没有「有状态没文案」
    for (const verdict of AUTH_VERDICTS) {
      for (const reason of AUTH_REASONS[verdict]) {
        const msg = verdict === 'env-missing' ? AUTH_ENV_MSG.node : AUTH_MSG[`${verdict}/${reason}`];
        expect(msg, `${verdict}/${reason}`).toBeTruthy();
      }
    }
    expect(Object.keys(AUTH_MSG)).toHaveLength(11);
  });

  it('红线① logged-out：必须含「未登录」+ 指向「试跑」，不许出现「选择器未命中」「没命中这条定位器」', () => {
    for (const reason of AUTH_REASONS['logged-out']) {
      const msg = AUTH_MSG[`logged-out/${reason}`];
      expect(msg, reason).toMatch(/未登录/);
      expect(msg, reason).toMatch(/「试跑」/);
      expect(msg, reason).not.toMatch(/选择器未命中|没命中这条定位器/);
    }
  });

  it('红线② 两个动作并列：login-feature-absent / both-feature-absent 同时含「重新登录」与「确认…元素是否还对」', () => {
    for (const reason of ['login-feature-absent', 'both-feature-absent']) {
      const msg = AUTH_MSG[`logged-out/${reason}`];
      expect(msg, reason).toMatch(/重新登录/);
      expect(msg, reason).toMatch(/确认.*元素是否还对/);
    }
  });

  it('红线③ logged-out 不许出现「弹出的窗口」「窗口里登录」（体检不弹窗，说了就是假话）', () => {
    for (const reason of AUTH_REASONS['logged-out']) {
      expect(AUTH_MSG[`logged-out/${reason}`], reason).not.toMatch(/弹出的窗口|窗口里登录/);
    }
  });

  it('红线④ unknown：必须含「无法判断」，且不许出现「已登录」「未登录」', () => {
    for (const reason of AUTH_REASONS.unknown) {
      const msg = AUTH_MSG[`unknown/${reason}`];
      expect(msg, reason).toMatch(/无法判断/);
      expect(msg, reason).not.toMatch(/已登录|未登录/);
    }
  });

  it('红线⑤ env-missing：必须说缺什么（没找到/不存在/没有），且不以「无法判断」开头', () => {
    const four = [AUTH_ENV_MSG.node, AUTH_ENV_MSG.playwright, AUTH_ENV_MSG.browser, AUTH_ENV_MSG.dir];
    for (const msg of four) {
      expect(msg).toMatch(/没找到|不存在|没有/);
      expect(msg.startsWith('无法判断')).toBe(false);
    }
    // 四条环境缺项各造一例 → env-missing，且文案按缺项复用
    expect(parseAuthCheckOutput(null, { envMissing: 'node' })).toEqual({ verdict: 'env-missing', reason: 'env-missing', message: ERR.noNode });
    expect(parseAuthCheckOutput(null, { envMissing: 'playwright' }).message).toBe(ERR.noPlaywright);
    expect(parseAuthCheckOutput(null, { envMissing: 'browser' }).message).toBe(ERR.noBrowser);
    expect(parseAuthCheckOutput(null, { envMissing: 'dir' }).message).toBe(ERR.dirMissing);
  });
});

describe('[E2] §4.7-8 超时是注入的布尔（M8：不许靠真等）', () => {
  it('已判定到第 3 层 → 保留结论 + truncated + truncatedReason:timeout', () => {
    const r = parseAuthCheckOutput(factsOf({ hasPasswordInput: true }), { timedOut: true });
    expect(r).toMatchObject({ verdict: 'logged-out', reason: 'login-form', truncated: true, truncatedReason: 'timeout' });
  });

  it('还没到第 3 层（连 URL 与密码框都没有）→ unknown/navigation-failed + truncated', () => {
    const r = parseAuthCheckOutput({ url: '', hasPasswordInput: null, criterionHit: null, logoutCriterionHit: null, readyState: '', navError: null, scriptError: null, ms: null }, { timedOut: true });
    expect(r).toMatchObject({ verdict: 'unknown', reason: 'navigation-failed', truncated: true, truncatedReason: 'timeout' });
  });

  it('到达墙但已拿到第 4 层结论 → 结论不被冲掉（不许变成 env-missing / unknown）', () => {
    const r = parseAuthCheckOutput(factsOf({ criterionHit: 1 }), { timedOut: true });
    expect(r).toMatchObject({ verdict: 'logged-in', reason: 'criterion-hit', truncated: true });
  });

  it('本组用例耗时 < 1s（证伪：用 timeoutMs:5000 真等 → 判据不合格）', () => {
    const t0 = Date.now();
    parseAuthCheckOutput(factsOf({ hasPasswordInput: true }), { timedOut: true });
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe('[E2] §4.7-9 求值位置红线（M6）', () => {
  const script = buildAuthCheckScript({ url: 'https://a.example.com/x', budget: computeAuthBudget(0), criterion: { kind: 'css', locator: '#ready' } });

  it('脚本文本里四个 verdict 词 0 命中', () => {
    for (const word of ['logged-in', 'logged-out', 'unknown', 'env-missing']) {
      expect(script, word).not.toContain(word);
    }
  });

  it('脚本文本只报事实：8 个 AuthFacts 字段都在，且没有 verdict/reason/message 判定', () => {
    for (const key of ['url', 'hasPasswordInput', 'criterionHit', 'logoutCriterionHit', 'readyState', 'navError', 'scriptError', 'ms']) {
      expect(script, `缺少事实字段 ${key}`).toContain(key);
    }
    expect(script).not.toContain('verdict');
    expect(script).not.toContain('reason');
    // 注意：脚本里出现 `e.message` 是**错误事实**，不是判定字段，允许；这里禁的是判定用词
    expect(script).not.toContain('message:');
  });

  it('求值函数源码里 Date.now / setTimeout / await 0 命中', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../../electron/element-args.js'), 'utf8');
    const start = src.indexOf('function parseAuthCheckOutput(');
    expect(start).toBeGreaterThan(0);
    const end = src.indexOf('function authFactsOf(', start);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);
    expect(body).not.toMatch(/Date\.now|setTimeout|await/);
  });

  it('脚本的定位方式与试跑同一套（10 种 kind 分支，pw 不在体检里）', () => {
    for (const kind of ['css', 'xpath', 'text', 'role', 'label', 'placeholder', 'alttext', 'title', 'testid']) {
      expect(script).toContain(`c.kind === '${kind}'`);
    }
    expect(script).not.toContain("c.kind === 'pw'");
  });

  it('脚本用持久 profile + 真 Chrome + 有头，profile 走环境变量（与试跑同一边界）', () => {
    expect(script).toContain('chromium.launchPersistentContext(PROFILE');
    expect(script).toContain("channel: 'chrome'");
    expect(script).toContain('headless: false');
    expect(script).toContain('PM_EL_PROFILE');
  });

  it('脚本不 import 本仓库任何模块（主进程 / 子进程边界的物证）', () => {
    const imports = script.match(/^import .*$/gm) || [];
    expect(imports).toHaveLength(1);
    for (const line of imports) expect(line).toMatch(/^import .* from '(playwright|node:[a-z]+)';$/);
  });

  it('哨兵独立于试跑，且能被 parseAuthOutput 取回', () => {
    expect(AUTH_SENTINEL).not.toBe('@@PM_EL@@');
    expect(parseAuthOutput(`noise\n${AUTH_SENTINEL}{"ok":true,"phase":"detect","facts":{"hasPasswordInput":true}}\n`))
      .toMatchObject({ ok: true, facts: { hasPasswordInput: true } });
    expect(parseAuthOutput('no sentinel')).toBeNull();
  });
});

describe('[E2] §4.7-10 登录 URL 正则的已知误报（M10：期望命中，不许「顺手修」）', () => {
  it('/author、/oauth-callback 期望命中 → logged-out/login-url（M10 的实质）', () => {
    for (const url of ['https://a.example.com/author/42', 'https://a.example.com/oauth-callback?code=x']) {
      const r = parseAuthCheckOutput(factsOf({ url }));
      expect(r, url).toMatchObject({ verdict: 'logged-out', reason: 'login-url' });
    }
  });

  it('实测登记：/interview **不命中**（契约 §4.3-2 把它列为「期望命中」是笔误）', () => {
    // 判据来源：'interview' 里没有 'auth' 子串，`/(...|auth)/i` 不可能命中它。
    // 这里按**实测**钉住，并且**不许**为了迁就文档去改登录正则（改了会让同源性单测红，且会
    // 把真正落在这类 URL 上的已登录页面误报成 logged-out）。已上报队长登记为契约笔误。
    expect(loginSignalOf({ url: 'https://a.example.com/interview/list' }).loginUrl).toBe(false);
    expect(parseAuthCheckOutput(factsOf({ url: 'https://a.example.com/interview/list' })).reason).toBe('no-criterion');
    expect('interview'.includes('auth')).toBe(false);
    expect('author'.includes('auth')).toBe(true);
  });

  it('正例：/login、/signin、/sso、/passport、/auth 命中；/home、/dashboard 不命中', () => {
    for (const url of ['/login', '/signin', '/sign-in', '/sso/x', '/passport/y', '/auth']) {
      expect(loginSignalOf({ url: `https://a.example.com${url}` }).loginUrl, url).toBe(true);
    }
    for (const url of ['/home', '/dashboard/overview']) {
      expect(loginSignalOf({ url: `https://a.example.com${url}` }).loginUrl, url).toBe(false);
    }
  });
});

describe('[E2] §4.7-12 预算：只能压小，且明显小于试跑', () => {
  it('缺省 = launch 10s / goto 8s / detect 3s / total 15s', () => {
    expect(computeAuthBudget(undefined)).toEqual({ launch: 10000, goto: 8000, detect: 3000, total: 15000 });
  });

  it('timeoutMs 99999 → 15000（硬顶）；1000 → 5000（下限保护）', () => {
    expect(computeAuthBudget(99999).total).toBe(AUTH_BUDGET.total);
    expect(computeAuthBudget(1000).total).toBe(5000);
    for (const v of ['abc', null, {}, -1, Number.NaN]) {
      expect(computeAuthBudget(v).total).toBeGreaterThan(0);
    }
  });

  it('体检总墙 = 试跑 50s 的 30%（必须明显小于）', () => {
    expect(AUTH_BUDGET.total / BUDGET.total).toBeCloseTo(0.3, 5);
    expect(AUTH_BUDGET.launch).toBeLessThan(BUDGET.launch);
  });
});

describe('[E2] §4.2 入参校验（顺序与逐字文案）', () => {
  const ok = (over: Record<string, unknown> = {}) => ({ dir: 'C:/work/pw', url: 'https://a.example.com/a', dirExists: true, ...over });

  it('合法入参 → ok，回 origin / 别名 / 预算；**不算 hash**（crypto 不在纯函数层）', () => {
    const r = validateAuthCheckArgs(ok({ accountAlias: ' 测试 账号 ' }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.accountAlias).toBe('测试 账号');
    expect(r.origin).toBe('https://a.example.com/a');
    expect(r.budget.total).toBe(15000);
    expect(r.createBucket).toBe(true);
    expect(r.migrateLegacy).toBe(false);
    // 桶 hash 只在 IPC 层算（crypto 不进纯函数层）：校验结果里不该出现这个键
    expect(Object.keys(r)).not.toContain('hash');
  });

  it('① 缺 dir → emptyDir；② dir 不存在 → dirMissing（顺序写死）', () => {
    expect(validateAuthCheckArgs({})).toMatchObject({ ok: false, error: ERR.emptyDir });
    expect(validateAuthCheckArgs(ok({ dirExists: false }))).toMatchObject({ ok: false, error: ERR.dirMissing });
  });

  it('③ origin / url 至少一个且必须 http(s)', () => {
    expect(validateAuthCheckArgs(ok({ url: '' }))).toMatchObject({ ok: false, error: ERR.badUrl });
    expect(validateAuthCheckArgs(ok({ url: 'ftp://a.com' }))).toMatchObject({ ok: false, error: ERR.badUrl });
    const onlyOrigin = validateAuthCheckArgs(ok({ url: '', origin: 'https://a.example.com' }));
    expect(onlyOrigin.ok).toBe(true);
    if (onlyOrigin.ok) expect(onlyOrigin.url).toBe('https://a.example.com');
  });

  it('④ 别名 > 40 拒绝，恰好 40 通过', () => {
    expect(validateAuthCheckArgs(ok({ accountAlias: 'x'.repeat(41) }))).toMatchObject({ ok: false, error: ERR.longAlias });
    expect(validateAuthCheckArgs(ok({ accountAlias: 'x'.repeat(40) })).ok).toBe(true);
  });

  it('⑤ 特征定位器复用试跑那套文案（kind / 空 locator / role 可访问名 / pw 不支持）', () => {
    expect(validateAuthCheckArgs(ok({ criterion: { kind: 'shadow', locator: '#a' } })))
      .toMatchObject({ ok: false, error: '未知的定位方式：shadow' });
    expect(validateAuthCheckArgs(ok({ criterion: { kind: 'css', locator: '  ' } })))
      .toMatchObject({ ok: false, error: ERR.emptyLocator });
    expect(validateAuthCheckArgs(ok({ criterion: { kind: 'role', locator: 'button' } })))
      .toMatchObject({ ok: false, error: ERR.roleNeedsName });
    expect(validateAuthCheckArgs(ok({ criterion: { kind: 'pw', locator: 'page.locator("#a")' } })))
      .toMatchObject({ ok: false, error: ERR.pwUnsupported });
  });

  it('⑥ timeoutMs 只许压小；createBucket / migrateLegacy 缺省值写死', () => {
    const tight = validateAuthCheckArgs(ok({ timeoutMs: 6000 }));
    expect(tight.ok && tight.budget.total).toBe(6000);
    const noCreate = validateAuthCheckArgs(ok({ createBucket: false }));
    expect(noCreate.ok && noCreate.createBucket).toBe(false);
    const migrate = validateAuthCheckArgs(ok({ migrateLegacy: true }));
    expect(migrate.ok && migrate.migrateLegacy).toBe(true);
  });
});

describe('[E2] §4.6-3/-4 + 裁决 Q4 · 登录判据真同源（提取正则 + 4 组 fixture 三实现同结论）', () => {
  const trialScript = buildTrialScript({ url: 'https://a.example.com/a', items: [], budget: { launch: 1, goto: 1, items: 1, total: 1, trialItem: 1 } });
  const hitSrc = fs.readFileSync(path.resolve(__dirname, '../../../electron/hit-args.js'), 'utf8');
  const authScript = buildAuthCheckScript({ url: 'https://a.example.com/a', budget: computeAuthBudget(0) });

  /**
   * 提取出来的字面量与常量只差**一层外层分组括号**（§4.6-3 同时要求：
   * ① 捕获组与常量全等，② 体检脚本里不含 `(login|signin`）。两句同时成立只有一种读法：
   * 常量不带括号，两处历史字面量带括号 → 比较时剥掉恰好一层。组内内容仍是逐字相等，
   * 改任何一个字符（哪怕只把 sso 改成 ssox）这里都会红。
   */
  const stripOneGroup = (src: string) => (/^\(.*\)$/.test(src) ? src.slice(1, -1) : src);

  it('① 试跑脚本那份：`const looksLogin = /…/i.test` 的捕获组与导出常量全等', () => {
    const m = /const looksLogin = \/(.+?)\/i\.test/.exec(trialScript);
    expect(m).not.toBeNull();
    expect(stripOneGroup(m![1])).toBe(AUTH_LOGIN_RE_SOURCE);
  });

  it('② A₂ 点验那份：`login = !!pw || /…/i.test` 的捕获组与导出常量全等', () => {
    const m = /login = !!pw \|\| \/(.+?)\/i\.test/.exec(hitSrc);
    expect(m).not.toBeNull();
    expect(stripOneGroup(m![1])).toBe(AUTH_LOGIN_RE_SOURCE);
  });

  it('③ 体检脚本：能看到同一份源文本，且没有第二份带括号的字面量', () => {
    expect(authScript).toContain(String(AUTH_LOGIN_RE_SOURCE));
    expect(authScript).not.toContain('(login|signin');
  });

  const fixtures = [
    { name: '① 典型登录页（有密码框）', hasPasswordInput: true, url: 'https://a.example.com/login?next=/home', expected: true },
    { name: '② URL 落 SSO', hasPasswordInput: false, url: 'https://sso.example.com/sso/index', expected: true },
    { name: '③ 已登录页面', hasPasswordInput: false, url: 'https://a.example.com/home', expected: false },
    { name: '④ 无特征页面', hasPasswordInput: false, url: 'https://a.example.com/home', expected: false },
  ];

  it('4 组 fixture：三份实现（试跑正则 / 点验正则 / 体检常量）结论一致且与期望相同', () => {
    const trialRe = stripOneGroup(/const looksLogin = \/(.+?)\/i\.test/.exec(trialScript)![1]);
    const hitRe = stripOneGroup(/login = !!pw \|\| \/(.+?)\/i\.test/.exec(hitSrc)![1]);
    for (const f of fixtures) {
      const implTrial = f.hasPasswordInput || new RegExp(trialRe, 'i').test(f.url);
      const implHit = f.hasPasswordInput || new RegExp(hitRe, 'i').test(f.url);
      const implAuth = loginSignalOf({ hasPasswordInput: f.hasPasswordInput, url: f.url, reSource: AUTH_LOGIN_RE_SOURCE }).login;
      expect(implTrial, `${f.name} / 试跑`).toBe(f.expected);
      expect(implHit, `${f.name} / 点验`).toBe(f.expected);
      expect(implAuth, `${f.name} / 体检`).toBe(f.expected);
      expect(new Set([implTrial, implHit, implAuth]).size, `${f.name} 三份不一致`).toBe(1);
    }
  });

  it('fixture 与四态联动：说「登录页」的那两组必须落 logged-out 且 reason 是登录类', () => {
    for (const f of fixtures.filter((x) => x.expected)) {
      const r = parseAuthCheckOutput(factsOf({ hasPasswordInput: f.hasPasswordInput, url: f.url }));
      expect(['login-form', 'login-url']).toContain(r.reason);
      expect(r.verdict).toBe('logged-out');
    }
  });

  it('证伪形态：把源文本里的 sso 改成 ssox，同组 fixture 结论会变（说明判据抓得到漂移）', () => {
    const drifted = AUTH_LOGIN_RE_SOURCE.replace('sso', 'ssox');
    expect(drifted).not.toBe(AUTH_LOGIN_RE_SOURCE);
    const url = 'https://sso.example.com/sso/index';
    expect(loginSignalOf({ url, reSource: drifted }).loginUrl).toBe(false);
    expect(loginSignalOf({ url, reSource: AUTH_LOGIN_RE_SOURCE }).loginUrl).toBe(true);
  });
});

describe('R2（review-code high）· 特征求值抛错 ≠ 「量到 0 个」：技术异常只能落 unknown', () => {
  const script = buildAuthCheckScript({ url: 'https://a.example.com/x', budget: computeAuthBudget(0), criterion: { kind: 'css', locator: '#ready' }, logoutCriterion: { kind: 'css', locator: '#login' } });

  it('脚本文本不再把抛错编码成 -1（它曾让求值侧当成「量到 0 个」→ 假 logged-out）', () => {
    expect(script).not.toContain('criterionHit = -1');
    expect(script).not.toContain('logoutCriterionHit = -1');
    // 抛错必须落成 scriptError 事实（两个特征各自的 catch 都要写），并原样进 facts 回传
    expect(script).toContain('scriptError');
    expect(script).toContain('scriptError = ');
    expect(script).toContain('scriptError: scriptError');
    // 计数字段在抛错时保持 null —— catch 体里**只许**写 scriptError，不许给计数器赋值
    const catchBodies = [...script.matchAll(/catch \(e\) \{([^}]*)\}/g)].map((m) => m[1]);
    expect(catchBodies.length).toBeGreaterThanOrEqual(2);
    for (const body of catchBodies) {
      if (!/scriptError/.test(body)) continue; // 只查「特征求值」那两个 catch
      expect(body).not.toMatch(/criterionHit\s*=/);
      expect(body).not.toMatch(/logoutCriterionHit\s*=/);
    }
  });

  it('① 求值侧：scriptError 非空 → unknown / script-error（不许是 login-feature-absent）', () => {
    const r = parseAuthCheckOutput(factsOf({ criterionHit: null, scriptError: 'locator.count: strict mode violation' }));
    expect(r).toMatchObject({ verdict: 'unknown', reason: 'script-error' });
    expect(r.reason).not.toBe('login-feature-absent');
  });

  it('① bis 防御：即便收到 `-1` 这种非法计数（老脚本/外部载荷），也只许落 unknown/script-error', () => {
    for (const bad of [{ criterionHit: -1 }, { criterionHit: 0, logoutCriterionHit: -1 }, { criterionHit: -1, logoutCriterionHit: -1 }]) {
      const r = parseAuthCheckOutput(factsOf(bad));
      expect(r, JSON.stringify(bad)).toMatchObject({ verdict: 'unknown', reason: 'script-error' });
    }
  });

  it('② 求值侧：正常量到 0 → logged-out / login-feature-absent（两者不得互相污染）', () => {
    const r = parseAuthCheckOutput(factsOf({ criterionHit: 0, logoutCriterionHit: null }));
    expect(r).toMatchObject({ verdict: 'logged-out', reason: 'login-feature-absent' });
  });

  it('② bis 量到 0 且未登录特征也 0 → logged-out / both-feature-absent（仍不是 unknown）', () => {
    expect(parseAuthCheckOutput(factsOf({ criterionHit: 0, logoutCriterionHit: 0 })))
      .toMatchObject({ verdict: 'logged-out', reason: 'both-feature-absent' });
  });

  it('③ 未配置（null）与「抛错」是两条完全不同的路：null 走 no-criterion，抛错走 script-error', () => {
    expect(parseAuthCheckOutput(factsOf({ criterionHit: null })).reason).toBe('no-criterion');
    expect(parseAuthCheckOutput(factsOf({ criterionHit: null, scriptError: 'boom' })).reason).toBe('script-error');
  });
});

describe('S-01 / S-02（review-sec）· 出界脱敏：facts.url 去 query/hash，错误原文抹 ?…#…', () => {
  const TRICKY = 'https://host/x/callback?code=abc&state=xyz#access_token=zzz';

  it('S-01：sanitizeAuthFacts 把 facts.url 抹成 origin+pathname（无 ? 无 #）', () => {
    const facts = sanitizeAuthFacts({
      url: TRICKY,
      hasPasswordInput: false,
      criterionHit: 1,
      logoutCriterionHit: null,
      readyState: 'complete',
      navError: null,
      scriptError: null,
      ms: 5,
    });
    expect(facts.url).toBe('https://host/x/callback');
    expect(facts.url).not.toContain('?');
    expect(facts.url).not.toContain('#');
    // 其余事实字段一个都不许被改动（只脱敏，不改语义）
    expect(facts).toMatchObject({ hasPasswordInput: false, criterionHit: 1, readyState: 'complete', ms: 5 });
  });

  it('S-01：与顶层 url 同一条判据 —— maskUrl(facts.url) === facts.url（两处一起断）', () => {
    const facts = sanitizeAuthFacts({ url: TRICKY });
    expect(maskUrl(TRICKY)).toBe(facts.url);
    const payload = JSON.stringify({ url: facts.url, facts });
    expect(payload).not.toContain('code=');
    expect(payload).not.toContain('access_token');
  });

  it('S-02：redactUrlInText 吃掉 URL 的 query/fragment 与裸 query 片段', () => {
    const cases: Array<[string, string]> = [
      ['page.goto: net::ERR_CONNECTION_REFUSED at https://host/x/callback?code=abc', 'https://host/x/callback'],
      ['Timeout at http://h/a/b#frag', 'http://h/a/b'],
      ['bare ?code=abc tail', 'bare  tail'],
      ['wss://h/socket?token=t1', 'wss://h/socket'],
    ];
    for (const [input, mustContain] of cases) {
      const out = redactUrlInText(input);
      expect(out, input).toContain(mustContain);
      expect(out, input).not.toMatch(/code=|token=|\?|#/);
    }
  });

  it('S-02：summarizeChildError 喂 qa 的反例 → 输出不含 code= 也不含 #（日志通道）', () => {
    const out = summarizeChildError('page.goto: net::ERR_CONNECTION_REFUSED at https://host/x/callback?code=abc');
    expect(out).not.toContain('code=');
    expect(out).not.toContain('#');
    expect(out).toContain('ERR_CONNECTION_REFUSED');
  });

  it('S-02：sanitizeAuthFacts 同时抹掉 navError / scriptError 里的 query/hash（回包通道）', () => {
    const facts = sanitizeAuthFacts({
      url: TRICKY,
      navError: 'page.goto: net::ERR_CONNECTION_REFUSED at https://host/x/callback?code=abc',
      scriptError: 'TypeError: boom at https://host/y#access_token=zzz',
    });
    expect(facts.navError).not.toContain('code=');
    expect(facts.navError).not.toContain('?');
    expect(facts.scriptError).not.toContain('access_token');
    expect(facts.scriptError).not.toContain('#');
  });

  it('S-02 反向：不含 URL 的文本原样保留（脱敏不许把正常信息抹掉）', () => {
    const plain = 'TimeoutError: page.goto: Timeout 8000ms exceeded';
    expect(redactUrlInText(plain)).toBe(plain);
    expect(summarizeChildError(plain)).toContain('TimeoutError');
  });
});

describe('R7（review-code）· el:auth-check 对外错误码收敛到契约 §4.2 封闭集', () => {
  it('封闭集 = bad-args / busy / internal，三者原样通过', () => {
    expect(authErrorCode('bad-args')).toBe('bad-args');
    expect(authErrorCode('busy')).toBe('busy');
    expect(authErrorCode('internal')).toBe('internal');
  });

  it('内部码（hash-collision / legacy-* / 任意脏值 / 空值）一律收敛成 internal，不许直接出参', () => {
    for (const code of ['hash-collision', 'legacy-missing', 'legacy-exists', 'legacy-move-failed', 'bucket-exists', 'weird', '', null, undefined, 42]) {
      expect(authErrorCode(code as any), String(code)).toBe('internal');
    }
  });

  it('收敛后的码必须仍在封闭集内（把 AUTH 的错误码集写成断言，防止再扩）', () => {
    const closed = new Set(['bad-args', 'busy', 'internal']);
    const inputs = ['hash-collision', 'legacy-missing', 'bad-args', 'busy', 'internal', 'nope'];
    for (const input of inputs) expect(closed.has(authErrorCode(input))).toBe(true);
  });
});

describe('S-05（review-sec）· 清理通道的来源校验：拒绝 `..` 穿越与文件系统根', () => {
  it('正常绝对路径放行', () => {
    expect(checkClearTargetDir('C:/work/pw')).toEqual({ ok: true });
  });

  it('反例①：任意他目录带 `..` 穿越 → 拒绝（修前：只判 basename，照样递归删）', () => {
    for (const bad of ['C:/work/../etc', '../outside', 'C:/a/b/../../c', '..\\windows\\temp']) {
      const r = checkClearTargetDir(bad);
      expect(r, bad).toMatchObject({ ok: false, code: 'outside' });
      expect((r as any).error).toBe(ERR.profileOutside);
    }
  });

  it('反例②：文件系统根 / 空串 → 拒绝', () => {
    expect(checkClearTargetDir('C:/')).toMatchObject({ ok: false, code: 'outside' });
    expect(checkClearTargetDir('/')).toMatchObject({ ok: false, code: 'outside' });
    expect(checkClearTargetDir('')).toMatchObject({ ok: false, code: 'empty-dir' });
  });
});

describe('S-07（review-sec）· 依赖导入自检自身的两个方向', () => {
  it('① 读不到自身源码不崩（修前：readFileSync 抛 → require 期就炸，逃生口来不及生效）', () => {
    const failed = readSourceSafely(() => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); });
    expect(failed.ok).toBe(false);
    expect((failed as any).reason).toContain('EACCES');
    // 正常路径仍返回文本
    expect(readSourceSafely(() => 'abc')).toEqual({ ok: true, text: 'abc' });
  });

  it('② 字符串里的 `//` 不许把同行代码抹掉（修前：行注释规则先执行 → 漏掉 ERR_AUTH 这类使用）', () => {
    const src = [
      "const a = 'https://host/x'; ERR_AUTH.badArgs;",
      "const b = 'a//b'; ERR_AUTH.busy; // 真注释要删掉",
    ].join('\n');
    const out = stripCommentsAndStrings(src);
    // 关键：字符串里的 // 之后、同一行的标识符必须仍可见
    expect(out).toContain('ERR_AUTH.badArgs');
    expect(out).toContain('ERR_AUTH.busy');
    // 真注释仍要被抹掉（另一方向不许失效）
    expect(out).not.toContain('真注释要删掉');
    // 字符串本体被替换成 ''
    expect(out).toContain("''");
  });

  it('② bis 反证：若按「先删行注释再处理字符串」的旧顺序，ERR_AUTH.busy 会消失（证明本用例能抓到该 bug）', () => {
    const src = "const b = 'a//b'; ERR_AUTH.busy;";
    const buggy = src.replace(/(^|[^:])\/\/[^\n]*/g, '$1 '); // 旧顺序
    expect(buggy).not.toContain('ERR_AUTH.busy');
    expect(stripCommentsAndStrings(src)).toContain('ERR_AUTH.busy');
  });
});

describe('S-14（review-sec）· 疑似 PII 别名判定', () => {
  it('邮箱 / 手机号 / 证件号形态 → true；普通别名 → false', () => {
    for (const pii of ['tester@example.com', 'a.b+c@x.cn', '13800138000', '110101199001011234', '110101900101123']) {
      expect(looksLikePiiAlias(pii), pii).toBe(true);
    }
    for (const plain of ['测试账号', 'test-account', 'dev_01', '', '   ']) {
      expect(looksLikePiiAlias(plain), JSON.stringify(plain)).toBe(false);
    }
  });
});

describe('S-04（review-sec）· 审计行形状：4 个字段、无路径无明文', () => {
  it('只有 t / action / hash / entries，且 hash 归一为小写', () => {
    const line = buildAuditLine({ action: 'clear', hash: 'ABCDEF0123456789', entries: 2, now: '2026-11-30T00:00:00.000Z' });
    expect(Object.keys(line).sort()).toEqual(['action', 'entries', 'hash', 't']);
    expect(line).toEqual({ t: '2026-11-30T00:00:00.000Z', action: 'clear', hash: 'abcdef0123456789', entries: 2 });
  });

  it('脏值归一：未知 action → clear；负数/NaN entries → 0；缺 hash → 空串（绝不放路径）', () => {
    const line = buildAuditLine({ action: 'evil', hash: 'C:/secret/.pm-profile', entries: -5 } as any);
    expect(line.action).toBe('clear');
    expect(line.entries).toBe(0);
    expect(JSON.stringify(line)).not.toMatch(/[A-Za-z]:[\\/]/);
  });

  it('审计行里不出现 origin 明文 / 别名 / cookie 字样（只允许 hash）', () => {
    const line = buildAuditLine({ action: 'migrate', hash: '0123456789abcdef', entries: 3 });
    const json = JSON.stringify(line);
    expect(json).not.toContain('http');
    expect(json).not.toContain('cookie');
    expect(json).not.toContain('账号');
  });
});

describe('S-09 / R6 · ipc-element 侧的接线（源码级判据：这些行为没有纯函数入口）', () => {
  const ipcSrc = fs.readFileSync(path.resolve(__dirname, '../../../electron/ipc-element.js'), 'utf8');

  it('S-09：临时脚本用 wx 写入 + crypto 随机名 + 真实 URL 走环境变量', () => {
    expect(ipcSrc).toContain("flag: 'wx'");
    expect(ipcSrc).toContain('crypto.randomBytes(');
    // 注释里提到旧实现是允许的：剥掉注释与字符串后再判
    expect(stripCommentsAndStrings(ipcSrc)).not.toContain('Math.random');
    expect(ipcSrc).toContain('PM_EL_URL');
  });

  it('S-09：生成的脚本正文里没有 URL 的 query/hash（落盘内容已脱敏）', () => {
    const script = buildTrialScript({ url: 'https://host/cb?code=abc#t', items: [], budget: computeBudget(0) });
    expect(script).not.toContain('code=abc');
    expect(script).not.toContain('#t');
    expect(script).toContain('process.env.PM_EL_URL');
  });

  it('R6：trial-run 失败分支带 code（no-result / script-error / internal）', () => {
    expect(ipcSrc).toContain("code: 'no-result'");
    expect(ipcSrc).toContain("code: 'script-error'");
    expect(ipcSrc).toContain("code: 'internal'");
    expect(ipcSrc).toContain('[el-trial] 失败 code=');
  });

  it('A-09：trial-run 与 auth-check 两条最常用通道也回 indexCorrupt（原来只有 op:list 有）', () => {
    // 两处都得把 store 的 indexCorrupt/indexBackup 透出（一行一个断言，删任一处即红）
    expect(ipcSrc).toContain('...(ensured.indexCorrupt ? { indexCorrupt: true } : {})');
    // 至少 2 处（trial-run 的 legacyFields + auth-check 的 respond）；op:list 用的是 listed.indexCorrupt
    expect((ipcSrc.match(/\.\.\.\(ensured\.indexCorrupt \? \{ indexCorrupt: true \} : \{\}\)/g) || []).length).toBeGreaterThanOrEqual(2);
    expect(ipcSrc).toContain('indexBackup');
  });

  it('S-04：清理与迁移都写了审计行（auditDestructive + buildAuditLine）', () => {
    expect(ipcSrc).toContain("auditDestructive({ action: 'clear'");
    expect(ipcSrc).toContain("auditDestructive({ action: 'migrate'");
    expect(ipcSrc).toContain('buildAuditLine(');
  });
});

describe('[E2] Q7 · 探测期缺浏览器 vs launch 期失败（spawn 计数分界）', () => {
  it('探测期缺浏览器 → env-missing（文案说「装什么」）；launch 期失败 → unknown/browser-launch-failed（文案说「重试」）', () => {
    const probeMissing = parseAuthCheckOutput(null, { envMissing: 'browser' });
    expect(probeMissing.verdict).toBe('env-missing');
    expect(probeMissing.message).toBe(ERR.noBrowser);

    const launchFailed = verdictFromProbe({ phase: 'launch', error: 'browserType.launch: Executable doesn\'t exist' }, {});
    expect(launchFailed).toMatchObject({ verdict: 'unknown', reason: 'browser-launch-failed' });
    expect(launchFailed.message).toContain('请重试');
    // 两者必须给不同且可执行的下一步（一个装浏览器，一个重试/查 Chrome）
    expect(launchFailed.message).not.toBe(probeMissing.message);
  });

  it('子进程阶段 → 事实 → 四态的映射（launch / goto / detect 三阶段）', () => {
    expect(verdictFromProbe({ phase: 'launch', error: 'x' }, {})).toMatchObject({ reason: 'browser-launch-failed' });
    expect(verdictFromProbe({ phase: 'goto', error: 'Timeout 8000ms exceeded' }, {})).toMatchObject({ reason: 'navigation-failed' });
    expect(verdictFromProbe({ phase: 'detect', error: 'TypeError: boom' }, {})).toMatchObject({ reason: 'script-error' });
    expect(verdictFromProbe({ ok: true, phase: 'detect', facts: factsOf({ hasPasswordInput: true }) }, {}))
      .toMatchObject({ verdict: 'logged-out', reason: 'login-form' });
    expect(verdictFromProbe(null, {})).toMatchObject({ verdict: 'unknown', reason: 'navigation-failed', truncated: true });
  });

  it('criterionHit 的 null 与 0 不许混（未配置 ≠ 配了没命中）', () => {
    expect(parseAuthCheckOutput(factsOf({ criterionHit: null })).reason).toBe('no-criterion');
    expect(parseAuthCheckOutput(factsOf({ criterionHit: 0 })).reason).toBe('login-feature-absent');
  });
});
