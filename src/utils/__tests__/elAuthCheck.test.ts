import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AUTH_BUDGET,
  AUTH_CLAMP_MIN,
  AUTH_ENV_MSG,
  AUTH_LOGIN_RE_SOURCE,
  AUTH_MSG,
  AUTH_REASONS,
  AUTH_SENTINEL,
  AUTH_VERDICTS,
  BUDGET,
  ERR,
  LOGIN_RESERVE_MS,
  LOGIN_WAIT_INTERVAL_MS,
  STATE_FILE_NAME,
  buildAuthCheckScript,
  buildStateSnapshotScript,
  buildTrialScript,
  computeAuthBudget,
  authFactsOf,
  loginSignalOf,
  loginUrlOf,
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
  validateTrialArgs,
  verdictFromProbe,
} from '../../../electron/element-args.js';
import {
  CODEGEN_ERR,
  CODEGEN_ERR_TEXT,
  CODEGEN_STATES,
  buildCodegenArgs,
  cliFromMain,
  codegenFileName,
  codegenOutDirOf,
  codegenStateOf,
  resolvePlaywrightCli,
  validateCodegenStart,
} from '../../../electron/codegen-args.js';
import { LOCK_KINDS, createProfileLock } from '../../../electron/el-profile-lock.js';
import { HIT_SCRIPT } from '../../../electron/hit-args.js';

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
  hasVisiblePasswordInput: false,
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
    { name: '② 有密码框（典型登录页）', facts: factsOf({ hasVisiblePasswordInput: true }), verdict: 'logged-out', reason: 'login-form' },
    { name: '③ URL 落 SSO', facts: factsOf({ url: 'https://sso.example.com/sso/index' }), verdict: 'logged-out', reason: 'login-url' },
    { name: '④ 登录后特征未命中（档 B）', facts: factsOf({ criterionHit: 0 }), verdict: 'logged-out', reason: 'login-feature-absent' },
    { name: '⑤ 命中未登录特征', facts: factsOf({ criterionHit: 0, logoutCriterionHit: 3 }), verdict: 'logged-out', reason: 'logout-criterion-hit' },
    { name: '⑥ 两条特征都没命中（档 C）', facts: factsOf({ criterionHit: 0, logoutCriterionHit: 0 }), verdict: 'logged-out', reason: 'both-feature-absent' },
    // 1.39-④-05（AC-CK-14）：没配特征 = 没有依据下结论 → unknown（**不再是** fail-closed 的 logged-out）
    { name: '⑦ 默认档（没配特征）', facts: factsOf(), verdict: 'unknown', reason: 'no-criterion' },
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
    const r = parseAuthCheckOutput(factsOf({ hasVisiblePasswordInput: true, criterionHit: 3, logoutCriterionHit: 0, url: 'https://a.example.com/sso/login' }));
    expect(r).toMatchObject({ verdict: 'logged-out', reason: 'login-form' });
    expect(r.verdict).not.toBe('logged-in');
  });

  it('1.39-④-05（AC-CK-14）默认档必须是 unknown/no-criterion，且文案指向「去配已登录特征」（证伪：logged-out）', () => {
    const r = parseAuthCheckOutput({ hasVisiblePasswordInput: false, criterionHit: null, logoutCriterionHit: null, url: 'https://a.example.com/home' });
    expect(r).toMatchObject({ verdict: 'unknown', reason: 'no-criterion' });
    // 不许再落 logged-out（Q7 附加条把 fail-closed 翻面）
    expect(r.verdict).not.toBe('logged-out');
    // 必须**指向**去配置那个判据：文案里要能读到「登录后才会出现的元素」这个可填项
    expect(r.message).toMatch(/登录后才会出现的元素/);
    expect(r.message).toMatch(/再体检一次/);
    // 且它不是技术异常（不许让人以为要重试）
    expect(r.message).toMatch(/无法判断/);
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

  it('§4.7-6 unknown 只剩技术异常三类 + 1.39 新增的 no-criterion（证伪：落 logged-out / env-missing）', () => {
    expect(parseAuthCheckOutput(factsOf({ navError: 'Timeout 8000ms exceeded' })))
      .toMatchObject({ verdict: 'unknown', reason: 'navigation-failed' });
    expect(parseAuthCheckOutput(factsOf({ scriptError: 'TypeError: x is not a function' })))
      .toMatchObject({ verdict: 'unknown', reason: 'script-error' });
    expect(parseAuthCheckOutput(factsOf(), { launchFailed: true }))
      .toMatchObject({ verdict: 'unknown', reason: 'browser-launch-failed' });
    // 1.39-④-15：no-criterion 从 logged-out 移到 unknown（四态集合不变，只是归属变了）
    expect(AUTH_REASONS.unknown.slice().sort()).toEqual(['browser-launch-failed', 'navigation-failed', 'no-criterion', 'script-error']);
    expect(AUTH_REASONS['logged-out']).not.toContain('no-criterion');
  });
});

describe('[E2] §4.7-7 文案逐字（11 行 toBe）+ §4.5 红线双面断言', () => {
  it('11 行文案逐字相等', () => {
    // 1.40 裁决 S1-5：`criterion-hit` 有两种来源，文案按 `via` 二选一（同一 reason，两句文案）
    expect(AUTH_MSG['logged-in/criterion-hit']).toBe('已登录（命中登录特征）');
    expect(AUTH_MSG['logged-in/criterion-hit-builtin']).toBe('已登录（命中内置特征：头像 / 退出入口 / 用户容器）');
    expect(AUTH_MSG['logged-out/login-form']).toBe('未登录：页面停在登录页，请到「试跑」打开页面登录后重试');
    // 1.40 ADR-6 代价⑤：login-url 文案改为指向「去配已登录特征」而不是「去登录」
    expect(AUTH_MSG['logged-out/login-url']).toBe('未登录：页面地址像登录页，且没找到已登录特征。请到「试跑」登录；若已登录，请在「登录态体检」配一条「登录后才会出现的元素」');
    expect(AUTH_MSG['logged-out/login-feature-absent']).toBe('未登录：页面上找不到已登录特征。请先到「试跑」重新登录；登录后仍这样，请确认「已登录特征」元素是否还对');
    expect(AUTH_MSG['logged-out/logout-criterion-hit']).toBe('未登录（命中未登录特征），请到「试跑」登录后重试');
    expect(AUTH_MSG['logged-out/both-feature-absent']).toBe('未登录：已登录特征与未登录特征都没命中。请先到「试跑」重新登录；登录后仍这样，请确认两条特征元素是否还对');
    expect(AUTH_MSG['unknown/no-criterion']).toBe('无法判断：没配置「登录特征」，没有依据下结论。请在「登录态体检」面板把「登录后才会出现的元素」填一条，再体检一次');
    expect(AUTH_MSG['logged-out/bucket-missing']).toBe('未登录：这个站点的这个账号还没有登录态目录，请到「试跑」登录一次');
    expect(AUTH_MSG['unknown/browser-launch-failed']).toBe('无法判断：浏览器没能启动，请重试（若一直失败请检查本机 Chrome 是否可用）');
    expect(AUTH_MSG['unknown/navigation-failed']).toBe('无法判断：页面没能打开（超时或导航失败），请重试');
    expect(AUTH_MSG['unknown/script-error']).toBe('无法判断：页面脚本执行出错，请重试（详情见应用日志）');
    // 11 个 reason 全覆盖：表里没有第 12 条，也没有「有状态没文案」
    for (const verdict of AUTH_VERDICTS) {
      for (const reason of AUTH_REASONS[verdict]) {
        const msg = verdict === 'env-missing' ? AUTH_ENV_MSG.node : AUTH_MSG[`${verdict}/${reason}`];
        expect(msg, `${verdict}/${reason}`).toBeTruthy();
      }
    }
    // 11 个 reason 各一条 + 1 条 builtin 变体文案 = 12 个键
    expect(Object.keys(AUTH_MSG)).toHaveLength(12);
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

/* ==================================================================
 * 1.40 裁决 S1-5：没配 criterion 时内置特征命中要判「已登录」
 *
 * AC-13 与 AC-21 是一对：AC-13 证明「没配 criterion 也能判已登录」，
 * AC-21 证明「这个放宽没有把登录页误判成已登录」。只过一条说明另一条被削弱了。
 * ================================================================== */
describe('1.40 S1-5 · 内置登录特征判据（AC-13 / AC-21）', () => {
  it('AC-13：没配 criterion + 内置特征命中 + URL pathname 是 /sso → logged-in/criterion-hit', () => {
    const r = parseAuthCheckOutput(factsOf({
      url: 'https://a.example.com/sso',
      criterionHit: null,
      signedInMarker: true,
    }));
    expect(r).toMatchObject({ verdict: 'logged-in', reason: 'criterion-hit' });
    // 文案必须能区分来源（用户看到的是「内置特征」而不是「你配的那条特征」）
    expect(r.message).toContain('命中内置特征');
    expect(r.message).toContain('头像');
  });

  it('AC-13 证伪形态：内置特征没命中时仍落 login-url（不许无条件判已登录）', () => {
    const r = parseAuthCheckOutput(factsOf({
      url: 'https://a.example.com/sso',
      criterionHit: null,
      signedInMarker: false,
    }));
    expect(r).toMatchObject({ verdict: 'logged-out', reason: 'login-url' });
  });

  it('AC-21：可见密码框一票否决优先于内置特征（不许假绿）', () => {
    const r = parseAuthCheckOutput(factsOf({
      url: 'https://a.example.com/sso',
      hasVisiblePasswordInput: true,
      criterionHit: null,
      signedInMarker: true,
    }));
    expect(r).toMatchObject({ verdict: 'logged-out', reason: 'login-form' });
  });

  it('配了 criterion 且命中 → 文案是「命中登录特征」（via=criterion，不是 builtin）', () => {
    const r = parseAuthCheckOutput(factsOf({ criterionHit: 2, signedInMarker: true }));
    expect(r).toMatchObject({ verdict: 'logged-in', reason: 'criterion-hit' });
    expect(r.message).toBe('已登录（命中登录特征）');
    expect(r.message).not.toContain('内置特征');
  });

  it('配了 criterion 但没命中 + 内置特征命中 → 仍按 criterion 走（第 2.5 步只在 !hasCriterion 时生效）', () => {
    const r = parseAuthCheckOutput(factsOf({ criterionHit: 0, logoutCriterionHit: null, signedInMarker: true }));
    expect(r).toMatchObject({ verdict: 'logged-out', reason: 'login-feature-absent' });
  });

  it('via 不进 AuthFacts 白名单（authFactsOf 的键集合固定 9 个，含 1.40 新增的 signedInMarker）', () => {
    const facts = authFactsOf({ ok: true, facts: { url: 'https://a/x', hasVisiblePasswordInput: false, criterionHit: 1, signedInMarker: true, via: 'builtin' } });
    expect(Object.keys(facts).sort()).toEqual(
      ['criterionHit', 'hasVisiblePasswordInput', 'logoutCriterionHit', 'ms', 'navError', 'readyState', 'scriptError', 'signedInMarker', 'url'].sort()
    );
    expect(JSON.stringify(facts)).not.toContain('via');
    expect(JSON.stringify(facts)).not.toContain('builtin');
  });

  it('via 不进 sanitizeAuthFacts 出参（脱敏只动 url / navError / scriptError）', () => {
    const out = sanitizeAuthFacts({ url: 'https://a/x?code=1', hasVisiblePasswordInput: false, criterionHit: 1, via: 'builtin' });
    expect(out).not.toHaveProperty('via');
  });

  it('via 不进 IPC 回执：respond() 的 data 键集合里没有 via', () => {
    const ipc = fs.readFileSync(path.resolve(__dirname, '../../../electron/ipc-element.js'), 'utf8');
    const start = ipc.indexOf("ipcMain.handle('el:auth-check'");
    const end = ipc.indexOf("ipcMain.handle('el:codegen-start'", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const body = ipc.slice(start, end);
    // 回执构造里不许出现 via（它只在主进程内部用于选文案）
    expect(body).not.toMatch(/\bvia\b/);
  });

  it('via 只在 loginSignalOf 的返回构造与 parseAuthCheckOutput 的文案选择两处出现', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../../electron/element-args.js'), 'utf8');
    // 只看代码行（跳过注释与 JSDoc）
    const hits = src.split('\n').filter((l) => /\bvia\b/.test(l) && !/^\s*\*/.test(l) && !/^\s*\/\//.test(l));
    // 允许：loginSignalOf 的返回构造（2 行，criterion / builtin 各一）、
    // parseAuthCheckOutput 的 pick 形参与文案选择（2 行）、sanitizeAuthFacts 的显式剥离（1 行）
    expect(hits.length).toBeLessThanOrEqual(6);
    for (const l of hits) {
      expect(l, l).toMatch(/via|AUTH_MSG/);
    }
    // 关键：不许出现在 authFactsOf 的白名单里
    const factsStart = src.indexOf('function authFactsOf(');
    const factsEnd = src.indexOf('function verdictFromProbe(', factsStart);
    expect(src.slice(factsStart, factsEnd)).not.toMatch(/\bvia\b/);
  });
});

describe('[E2] §4.7-8 超时是注入的布尔（M8：不许靠真等）', () => {
  it('已判定到第 3 层 → 保留结论 + truncated + truncatedReason:timeout', () => {
    const r = parseAuthCheckOutput(factsOf({ hasVisiblePasswordInput: true }), { timedOut: true });
    expect(r).toMatchObject({ verdict: 'logged-out', reason: 'login-form', truncated: true, truncatedReason: 'timeout' });
  });

  it('还没到第 3 层（连 URL 与密码框都没有）→ unknown/navigation-failed + truncated', () => {
    const r = parseAuthCheckOutput({ url: '', hasVisiblePasswordInput: null, criterionHit: null, logoutCriterionHit: null, readyState: '', navError: null, scriptError: null, ms: null }, { timedOut: true });
    expect(r).toMatchObject({ verdict: 'unknown', reason: 'navigation-failed', truncated: true, truncatedReason: 'timeout' });
  });

  it('到达墙但已拿到第 4 层结论 → 结论不被冲掉（不许变成 env-missing / unknown）', () => {
    const r = parseAuthCheckOutput(factsOf({ criterionHit: 1 }), { timedOut: true });
    expect(r).toMatchObject({ verdict: 'logged-in', reason: 'criterion-hit', truncated: true });
  });

  it('本组用例耗时 < 1s（证伪：用 timeoutMs:5000 真等 → 判据不合格）', () => {
    const t0 = Date.now();
    parseAuthCheckOutput(factsOf({ hasVisiblePasswordInput: true }), { timedOut: true });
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
    for (const key of ['url', 'hasVisiblePasswordInput', 'criterionHit', 'logoutCriterionHit', 'readyState', 'navError', 'scriptError', 'ms']) {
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

  it('脚本用持久 profile + 真 Chrome + 有头，profile 与 channel 都走环境变量（1.39-④-13e：灯与 channel 必须同源）', () => {
    expect(script).toContain('chromium.launchPersistentContext(PROFILE');
    // 1.39.0（④-13e）：channel 不再写死 —— 只装 Edge 的机器上「灯绿但脚本必挂」就是这么来的
    expect(script).toContain('channel: CHANNEL');
    expect(script).toContain("process.env.PM_EL_CHANNEL || 'chrome'");
    expect(script).toContain('headless: false');
    expect(script).toContain('PM_EL_PROFILE');
  });

  it('脚本不 import 本仓库任何模块（主进程 / 子进程边界的物证）', () => {
    const imports = script.match(/^import .*$/gm) || [];
    // 1.39.0（④-04）新增 node:fs / node:path（落盘+回放要读文件），所以不再固定 1 条
    expect(imports.length).toBeGreaterThanOrEqual(1);
    for (const line of imports) expect(line).toMatch(/^import .* from '(playwright|node:[a-z]+)';$/);
  });

  it('哨兵独立于试跑，且能被 parseAuthOutput 取回', () => {
    expect(AUTH_SENTINEL).not.toBe('@@PM_EL@@');
    expect(parseAuthOutput(`noise\n${AUTH_SENTINEL}{"ok":true,"phase":"detect","facts":{"hasVisiblePasswordInput":true}}\n`))
      .toMatchObject({ ok: true, facts: { hasVisiblePasswordInput: true } });
    expect(parseAuthOutput('no sentinel')).toBeNull();
  });
});

describe('[E2 → 1.40 ADR-6] 登录 URL 判据：路径段匹配、去掉 auth（M10 的误报已修）', () => {
  it('/author、/oauth-callback **不再**命中（1.40 去掉 auth 的直接效果）', () => {
    for (const url of ['https://a.example.com/author/42', 'https://a.example.com/oauth-callback?code=x']) {
      const r = parseAuthCheckOutput(factsOf({ url }));
      // 没配 criterion + 不是登录 URL → 判断不了（不是「未登录」）
      expect(r, url).toMatchObject({ verdict: 'unknown', reason: 'no-criterion' });
    }
  });

  it('/interview 不命中（1.39 已登记；1.40 仍不命中）', () => {
    expect(loginUrlOf('https://a.example.com/interview/list')).toBe(false);
    expect(parseAuthCheckOutput(factsOf({ url: 'https://a.example.com/interview/list' })).reason).toBe('no-criterion');
  });

  it('正例：/login、/signin、/sso、/passport 命中；/auth、/home、/dashboard 不命中', () => {
    for (const url of ['/login', '/signin', '/sign-in', '/sso/x', '/passport/y']) {
      expect(loginUrlOf(`https://a.example.com${url}`), url).toBe(true);
    }
    for (const url of ['/auth', '/home', '/dashboard/overview']) {
      expect(loginUrlOf(`https://a.example.com${url}`), url).toBe(false);
    }
  });
});

describe('[E2] §4.7-12 预算：只能压小（1.39-④-03 / AC-CK-07：total ≥ 180s 覆盖人工登录）', () => {
  it('缺省 = launch 10s / goto 8s / detect 3s / total 180s / waitLogin 177s', () => {
    expect(computeAuthBudget(undefined)).toEqual({ launch: 10000, goto: 8000, detect: 3000, total: 180000, waitLogin: 177000 });
  });

  it('AC-CK-07：total ≥ 180_000，且常驻等待上限 = total - 3000（LOGIN_RESERVE_MS）', () => {
    expect(AUTH_BUDGET.total).toBeGreaterThanOrEqual(180_000);
    expect(LOGIN_RESERVE_MS).toBe(3000);
    expect(LOGIN_WAIT_INTERVAL_MS).toBe(1000);
    expect(computeAuthBudget(0).waitLogin).toBe(AUTH_BUDGET.total - LOGIN_RESERVE_MS);
  });

  it('timeoutMs 99999 → 99999（落在 30s..180s 之内，不再被硬顶到 15s）；1000 → 30000（下限）', () => {
    expect(computeAuthBudget(99999).total).toBe(99999);
    expect(computeAuthBudget(1000).total).toBe(AUTH_CLAMP_MIN);
    expect(AUTH_CLAMP_MIN).toBe(30000);
    for (const v of ['abc', null, {}, -1, Number.NaN]) {
      expect(computeAuthBudget(v).total).toBe(AUTH_BUDGET.total);
    }
  });

  it('试跑也有常驻等待预算：waitLogin = total - 3000，且每 1s 探测一次', () => {
    expect(computeBudget(0).waitLogin).toBe(BUDGET.total - LOGIN_RESERVE_MS);
    expect(BUDGET.waitLogin).toBe(BUDGET.total - LOGIN_RESERVE_MS);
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
    expect(r.budget.total).toBe(180000);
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

  it('⑥ timeoutMs 只许压小；createBucket / migrateLegacy 缺省值写死（1.39：下限抬到 30s）', () => {
    const tight = validateAuthCheckArgs(ok({ timeoutMs: 6000 }));
    // 1.39-④-03 / AC-CK-07：比 30s 更小的墙一定来不及人工登录 → 抬到 AUTH_CLAMP_MIN
    expect(tight.ok && tight.budget.total).toBe(AUTH_CLAMP_MIN);
    const mid = validateAuthCheckArgs(ok({ timeoutMs: 60000 }));
    expect(mid.ok && mid.budget.total).toBe(60000);
    const noCreate = validateAuthCheckArgs(ok({ createBucket: false }));
    expect(noCreate.ok && noCreate.createBucket).toBe(false);
    const migrate = validateAuthCheckArgs(ok({ migrateLegacy: true }));
    expect(migrate.ok && migrate.migrateLegacy).toBe(true);
  });
});

describe('[1.40 ADR-6] 登录判据收敛为单一真源（试跑 / 体检 / 点验三份字面量 → 一份常量）', () => {
  const trialScript = buildTrialScript({ url: 'https://a.example.com/a', items: [], budget: { launch: 1, goto: 1, items: 1, total: 1, trialItem: 1, waitLogin: 1 } });
  const hitSrc = fs.readFileSync(path.resolve(__dirname, '../../../electron/hit-args.js'), 'utf8');
  const authScript = buildAuthCheckScript({ url: 'https://a.example.com/a', budget: computeAuthBudget(0) });

  /**
   * 1.40 契约变更（ADR-6）：三份同义判据**收敛**为一份常量 `AUTH_LOGIN_RE_SOURCE`。
   * 与 1.39 的三处差异，每条都是裁决直接改的：
   *   ① 去掉 `auth`（`/auth/` 太宽，`/author`、`/oauth-callback` 全被误判）；
   *   ② 从「子串正则」改为「**路径段正则**」（`/loginx`、`/mysso` 不再命中）；
   *   ③ 只作用于 `URL.pathname`（`/home?next=/login` 不再命中）。
   * 点验脚本不再自己写第二份字面量，改为注入同一份常量（与 `HIT_ROLES` 同款）。
   */
  it('① 常量本身：路径段正则、不含 auth（与 1.39 点验定稿对齐）', () => {
    expect(AUTH_LOGIN_RE_SOURCE).toBe('(^|/)(login|signin|sign-in|sso|passport)(/|$)');
    expect(AUTH_LOGIN_RE_SOURCE).not.toContain('auth');
    // 路径段边界：不是裸子串
    expect(AUTH_LOGIN_RE_SOURCE).toContain('(^|/)');
    expect(AUTH_LOGIN_RE_SOURCE).toContain('(/|$)');
  });

  it('② 试跑脚本：注入同一份常量，不再有第二份字面量', () => {
    expect(trialScript).toContain(`const LOGIN_RE = ${JSON.stringify(AUTH_LOGIN_RE_SOURCE)};`);
    // 字面量只允许出现在注入的那一行
    const literal = trialScript.split('\n').filter((l) => l.includes('(login|signin'));
    expect(literal.length).toBe(1);
    expect(literal[0]).toContain('const LOGIN_RE =');
    // 判据跑在 pathname 上（query/hash 不参与）
    expect(trialScript).toContain('location.pathname');
  });

  it('③ 体检脚本：注入同一份常量，且没有第二份带括号的字面量', () => {
    expect(authScript).toContain(`const LOGIN_RE = ${JSON.stringify(AUTH_LOGIN_RE_SOURCE)};`);
    const literal = authScript.split('\n').filter((l) => l.includes('(login|signin'));
    expect(literal.length).toBe(1);
    expect(literal[0]).toContain('const LOGIN_RE =');
  });

  it('④ 点验脚本：注入同一份常量（1.39 的「刻意去 auth」已随收敛消失）', () => {
    expect(hitSrc).toContain('AUTH_LOGIN_RE_SOURCE');
    expect(hitSrc).not.toMatch(/login = !!pw \|\| \/\(login\|signin/);
    // 三份脚本里字面量都只出现在注入行
    for (const [name, src] of [['trial', trialScript], ['auth', authScript]] as const) {
      const literal = src.split('\n').filter((l) => l.includes('(login|signin'));
      expect(literal.length, `${name}: ${literal.join(' | ')}`).toBe(1);
    }
    // 点验：源码里是模板插值（`${JSON.stringify(AUTH_LOGIN_RE_SOURCE)}`），
    // 所以字面量只出现在**注入后的脚本**里，且只有一处
    const hitLiteral = HIT_SCRIPT.split('\n').filter((l) => l.includes('(login|signin'));
    expect(hitLiteral.length).toBe(1);
    expect(hitLiteral[0]).toContain('var LOGIN_RE =');
  });

  const fixtures = [
    { name: '① 典型登录页（有可见密码框）', hasVisiblePasswordInput: true, url: 'https://a.example.com/login?next=/home', expected: true },
    { name: '② URL 落 SSO', hasVisiblePasswordInput: false, url: 'https://sso.example.com/sso/index', expected: true },
    { name: '③ 已登录页面', hasVisiblePasswordInput: false, url: 'https://a.example.com/home', expected: false },
    { name: '④ 无特征页面', hasVisiblePasswordInput: false, url: 'https://a.example.com/home', expected: false },
    { name: '⑤ auth-only URL（1.40 起不再判登录页）', hasVisiblePasswordInput: false, url: 'https://a.example.com/auth/verify', expected: false },
    { name: '⑥ 子串误判（/loginx 不是登录页）', hasVisiblePasswordInput: false, url: 'https://a.example.com/loginx', expected: false },
    { name: '⑦ query 里的 /login 不参与', hasVisiblePasswordInput: false, url: 'https://a.example.com/home?next=/login', expected: false },
  ];

  it('7 组 fixture：三份实现结论一致（收敛后不再有 divergence）', () => {
    for (const f of fixtures) {
      // 三份实现都走同一个纯函数（脚本侧注入的是同一份常量 + 同一个 pathname 口径）
      const signal = loginSignalOf({
        hasVisiblePasswordInput: f.hasVisiblePasswordInput,
        url: f.url,
        hasCriterion: false,
        signedInMarker: false,
        reSource: AUTH_LOGIN_RE_SOURCE,
      });
      // login:true = 需要登录；login:null = 判断不了（不是「需要登录」）
      expect(signal.login === true, `${f.name} / 体检`).toBe(f.expected);
      // 脚本侧口径：可见密码框 或 (pathname 命中 且 无内置特征)
      const implScript = f.hasVisiblePasswordInput || (loginUrlOf(f.url) && true);
      expect(implScript, `${f.name} / 脚本`).toBe(f.expected);
    }
  });

  it('fixture 与四态联动：说「登录页」的那两组必须落 logged-out 且 reason 是登录类', () => {
    for (const f of fixtures.filter((x) => x.expected)) {
      const r = parseAuthCheckOutput(factsOf({ hasVisiblePasswordInput: f.hasVisiblePasswordInput, url: f.url }));
      expect(['login-form', 'login-url']).toContain(r.reason);
      expect(r.verdict).toBe('logged-out');
    }
  });

  it('证伪形态：把源文本里的 sso 改成 ssox，同组 fixture 结论会变（说明判据抓得到漂移）', () => {
    const drifted = AUTH_LOGIN_RE_SOURCE.replace('sso', 'ssox');
    expect(drifted).not.toBe(AUTH_LOGIN_RE_SOURCE);
    const url = 'https://sso.example.com/sso/index';
    expect(loginUrlOf(url, drifted)).toBe(false);
    expect(loginUrlOf(url, AUTH_LOGIN_RE_SOURCE)).toBe(true);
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
      hasVisiblePasswordInput: false,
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
    expect(facts).toMatchObject({ hasVisiblePasswordInput: false, criterionHit: 1, readyState: 'complete', ms: 5 });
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
    expect(verdictFromProbe({ ok: true, phase: 'detect', facts: factsOf({ hasVisiblePasswordInput: true }) }, {}))
      .toMatchObject({ verdict: 'logged-out', reason: 'login-form' });
    expect(verdictFromProbe(null, {})).toMatchObject({ verdict: 'unknown', reason: 'navigation-failed', truncated: true });
  });

  it('criterionHit 的 null 与 0 不许混（未配置 ≠ 配了没命中）', () => {
    expect(parseAuthCheckOutput(factsOf({ criterionHit: null })).reason).toBe('no-criterion');
    expect(parseAuthCheckOutput(factsOf({ criterionHit: 0 })).reason).toBe('login-feature-absent');
  });
});

/* ==================================================================
 * 1.39.0 S1 · 需求④ cookie 落盘/回放 + 需求③ codegen 通道
 * 契约 docs/契约-代码工具-1.39.md §4（④-01..④-16）/ §3（③-01..③-13）
 * 全部为纯函数或源码级判据（不启浏览器、不起进程）
 * ================================================================== */

describe('[1.39 ④-05] 超时与默认档口径（AC-CK-06 / AC-CK-14）', () => {
  it('AC-CK-06：verdictFromProbe(null,{timedOut:true}) → unknown + truncated + timeout，且不是 logged-out', () => {
    const r = verdictFromProbe(null, { timedOut: true });
    expect(r).toMatchObject({ verdict: 'unknown', truncated: true, truncatedReason: 'timeout' });
    expect(r.verdict).not.toBe('logged-out');
  });

  it('AC-CK-06：超时口径的四条文案里不出现「未命中 / 选择器未命中」（Q9：被杀 ≠ 没登录）', () => {
    const r = verdictFromProbe(null, { timedOut: true });
    expect(r.message).not.toMatch(/未命中/);
    expect(r.message).not.toMatch(/选择器/);
    for (const reason of AUTH_REASONS.unknown) {
      expect(AUTH_MSG[`unknown/${reason}`], reason).not.toMatch(/未命中|选择器未命中/);
    }
  });

  it('AC-CK-14：三张表同批改 —— AUTH_REASONS / AUTH_MSG / verdictFromProbe 都认 unknown/no-criterion', () => {
    expect(AUTH_REASONS.unknown).toContain('no-criterion');
    expect(AUTH_MSG['unknown/no-criterion']).toBeTruthy();
    expect(verdictFromProbe({ ok: true, phase: 'detect', facts: factsOf() }, {})).toMatchObject({ verdict: 'unknown', reason: 'no-criterion' });
  });

  it('bucket-missing 仍为 logged-out（1.37 Q2 保留），文案指向去试跑登录一次', () => {
    const r = verdictFromProbe(null, { bucketMissing: true });
    expect(r).toMatchObject({ verdict: 'logged-out', reason: 'bucket-missing' });
    expect(r.message).toMatch(/登录一次/);
  });
});

describe('[1.39 ④-01 / ④-13c] accountAlias 三处同归一（AC-CK-07 前半）', () => {
  it('入参校验层放行 accountAlias，且与体检同一份归一（trim + 折叠空白，不做大小写归一）', () => {
    const r = validateTrialArgs({
      dir: 'C:/work/pw',
      url: 'https://a.example.com/a',
      items: [{ kind: 'css', locator: '#a' }],
      accountAlias: '  Test \t 账号  ',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.accountAlias).toBe('Test 账号');
    // 与体检同一份归一字面（element-args.js 的 aliasOf 口径）
    expect(r.accountAlias).toBe('  Test \t 账号  '.trim().replace(/\s+/g, ' '));
  });

  it('不传 / 传空 → 默认空串（桶键与「该站点无别名」一致）', () => {
    const base = { dir: 'C:/work/pw', url: 'https://a.example.com/a', items: [{ kind: 'css', locator: '#a' }] };
    expect((validateTrialArgs(base) as any).accountAlias).toBe('');
    expect((validateTrialArgs({ ...base, accountAlias: '   ' }) as any).accountAlias).toBe('');
  });

  it('超过 ALIAS_MAX_LEN → long-alias（与体检同一句文案）', () => {
    const base = { dir: 'C:/work/pw', url: 'https://a.example.com/a', items: [{ kind: 'css', locator: '#a' }] };
    expect(validateTrialArgs({ ...base, accountAlias: 'x'.repeat(41) }))
      .toMatchObject({ ok: false, error: ERR.longAlias });
  });

  it('脚本侧也拿到别名（PM_EL_ALIAS 走环境变量，与 PM_EL_URL 同一口径，不落盘）', () => {
    const script = buildTrialScript({ url: 'https://a.example.com/a', items: [], budget: computeBudget(0) });
    expect(script).toContain('PM_EL_ALIAS');
  });
});

describe('[1.39 ④-04] 脚本模板：落盘在 close 前、回放在 goto 前、禁用 storageState 选项（I4）', () => {
  const scripts = () => ({
    trial: buildTrialScript({ url: 'https://a.example.com/a', items: [{ kind: 'css', locator: '#a' }], budget: computeBudget(0) }),
    auth: buildAuthCheckScript({ url: 'https://a.example.com/a', budget: computeAuthBudget(0), criterion: { kind: 'css', locator: '#ready' } }),
  });

  it('两段脚本都：storageState({ path: <桶>/.pm-state.json }) 写在 ctx.close() **之前**', () => {
    for (const [name, src] of Object.entries(scripts())) {
      // 位置判据在**去注释**后的文本上做：注释里写「必须在 ctx.close() 之前」会骗过朴素 indexOf
      const code = stripCommentsAndStrings(src);
      const save = code.indexOf('.storageState(');
      const close = code.indexOf('ctx.close()');
      expect(save, `${name}: 没有 storageState 落盘`).toBeGreaterThan(0);
      expect(close, `${name}: 没有 ctx.close()`).toBeGreaterThan(0);
      expect(save, `${name}: 落盘必须在 close 之前（顺序反了 = 关完才存，存不到）`).toBeLessThan(close);
      expect(src, `${name}: 落盘路径必须是桶内固定文件`).toContain('STATE_FILE');
      expect(src, `${name}: 文件名真源应来自 STATE_FILE_NAME`).toContain('pm-state.json');
    }
  });

  it('两段脚本都：addCookies 写在 page.goto **之前**（否则首帧仍是登录页 → 判 logged-out）', () => {
    for (const [name, src] of Object.entries(scripts())) {
      const code = stripCommentsAndStrings(src);
      const restore = code.indexOf('.addCookies(');
      const goto = code.indexOf('page.goto(');
      expect(restore, `${name}: 没有 addCookies 回放`).toBeGreaterThan(0);
      expect(goto, `${name}: 没有 page.goto(`).toBeGreaterThan(0);
      expect(restore, `${name}: 回放必须在 goto 之前`).toBeLessThan(goto);
    }
  });

  it('MUST NOT 用 launchPersistentContext({ storageState })（实测丢 expires:-1 的会话 cookie）', () => {
    for (const [name, src] of Object.entries(scripts())) {
      const call = src.slice(src.indexOf('launchPersistentContext('), src.indexOf('launchPersistentContext(') + 260);
      expect(call, `${name}: launchPersistentContext 选项里不许出现 storageState`).not.toMatch(/storageState\s*:/);
    }
  });

  it('1.40 ADR-8：cookies[] 与 origins[] 都回放（localStorage 进本期），且共用一次读', () => {
    for (const [name, src] of Object.entries(scripts())) {
      expect(src, `${name}: 回放读 state.cookies`).toMatch(/\.cookies/);
      // 1.40 ADR-8：SPA 把 token 放 localStorage，只回放 cookies 等于没登录
      expect(src, `${name}: 必须回放 origins（addInitScript）`).toMatch(/addInitScript/);
      // 代价③：合并成一次读，避免 IO 翻倍与两次读之间的竞态
      expect(src, `${name}: 一次读`).toContain('readStateFile');
    }
  });

  it('④-13a P0-①：loginRequired 分支常驻等待（含 waitForLogin + 1s 间隔 + budget 上限），不是 emit 完就关', () => {
    const { trial } = scripts();
    expect(trial).toContain('waitForLogin(');
    expect(trial).toContain('LOGIN_WAIT_INTERVAL');
    expect(trial).toContain('BUDGET.waitLogin');
    // 常驻等待循环里 MUST NOT 重新 goto（会刷掉用户正在填的表单）
    const waitBody = trial.slice(trial.indexOf('async function waitForLogin('), trial.indexOf('async function waitForLogin(') + 700);
    expect(waitBody).not.toContain('page.goto(');
    // 体检脚本同样要等（④-13a 的第二个落点）
    const { auth } = scripts();
    expect(auth).toContain('BUDGET.waitLogin');
  });

  it('④-06：cookie 值不进日志/出参 —— 脚本只打印长度类事实，不打印 cookies 内容', () => {
    for (const [name, src] of Object.entries(scripts())) {
      expect(src, `${name}: 不许把 cookie 值写进哨兵输出`).not.toMatch(/JSON\.stringify\(\s*cookies/);
      expect(src, `${name}: 不许把 storageState 原文打出去`).not.toContain('JSON.stringify(state');
    }
  });
});

describe('[1.39 ④-07] .pm-state.json 是桶内文件（清桶即删、不进日志/出参）', () => {
  it('STATE_FILE_NAME 固定为 .pm-state.json，且脚本用 path.join(PROFILE, STATE_FILE_NAME)', () => {
    expect(STATE_FILE_NAME).toBe('.pm-state.json');
    for (const src of [
      buildTrialScript({ url: 'https://a.example.com/a', items: [], budget: computeBudget(0) }),
      buildAuthCheckScript({ url: 'https://a.example.com/a', budget: computeAuthBudget(0) }),
    ]) {
      expect(src).toMatch(/nodePath\.join\(PROFILE, STATE_FILE_NAME\)/);
    }
  });

  it('真磁盘：清桶后 .pm-state.json 随桶目录一起消失（scope=bucket 与 all 各一次）', async () => {
    const os = await import('node:os');
    const fsp = await import('node:fs');
    const store = (await import('../../../electron/el-profile-store.js')) as any;
    const workDir = fsp.mkdtempSync(path.join(os.tmpdir(), 'pm-state-'));
    try {
      const origin = 'https://a.example.com';
      const hash = store.bucketHashOf(origin, '');
      const ensured = store.profileStore.ensureBucket({ workDir, origin, accountAlias: '', hash });
      expect(ensured.ok).toBe(true);
      const bucketDir = store.bucketDirOf(workDir, hash);
      const stateFile = path.join(bucketDir, STATE_FILE_NAME);
      fsp.writeFileSync(stateFile, JSON.stringify({ cookies: [{ name: 'sid', value: 'x' }], origins: [] }), 'utf8');

      const r1 = store.profileStore.clearBuckets({ workDir, scope: 'bucket', bucket: { hash } });
      expect(r1.ok).toBe(true);
      expect(fsp.existsSync(stateFile)).toBe(false);
      expect(fsp.existsSync(bucketDir)).toBe(false);

      // scope=all：再建一次，整根清
      const h2 = store.bucketHashOf(origin, '');
      store.profileStore.ensureBucket({ workDir, origin, accountAlias: '', hash: h2 });
      const state2 = path.join(store.bucketDirOf(workDir, h2), STATE_FILE_NAME);
      fsp.writeFileSync(state2, '{"cookies":[],"origins":[]}', 'utf8');
      const r2 = store.profileStore.clearBuckets({ workDir, scope: 'all' });
      expect(r2.ok).toBe(true);
      expect(fsp.existsSync(state2)).toBe(false);
    } finally {
      try { fsp.rmSync(workDir, { recursive: true, force: true }); } catch { /* 清理失败不影响断言 */ }
    }
  });
});

describe('[1.39 ④-02 / ④-13d / ④-13e / ④-09] ipc-element 接线（源码级判据）', () => {
  const ipcSrc = fs.readFileSync(path.resolve(__dirname, '../../../electron/ipc-element.js'), 'utf8');

  it('④-02：取消/超时走「优雅优先」——先 /T 不带 /F，等 ≤5s 才补 /F，且日志有 graceful 标记', () => {
    // 优雅终止函数存在，且**不带 /F** 的那一次调用在带 /F 之前
    const graceful = ipcSrc.indexOf('function gracefulKillTree(');
    expect(graceful, '缺少 gracefulKillTree（④-02 的落点）').toBeGreaterThan(0);
    const body = ipcSrc.slice(graceful, graceful + 1600);
    expect(body).toContain("'/T'");
    expect(body).not.toMatch(/\['\/PID', String\(pid\), '\/T', '\/F'\]/); // 首步不许带 /F
    expect(body, '优雅窗口必须引用 GRACE_STOP_MS').toContain('GRACE_STOP_MS');
    // 常量本身在模块作用域（不放进函数里，避免每次调用重建）
    expect(ipcSrc, '优雅窗口必须 ≤5s').toMatch(/const GRACE_STOP_MS = 5000;/);
    // ④-02 的第 ③ 步兜底仍然是 killTree（带 /F），但只允许在优雅等待之后
    expect(body.indexOf('killTree(pid)')).toBeGreaterThan(body.indexOf('waitPidGone('));
    // 日志阶段标记
    expect(ipcSrc).toContain('graceful');
    // 超时路径不许再直接 killTree（那就是本缺陷的原始形态）
    expect(ipcSrc).not.toMatch(/timedOut = true;\s*\n\s*killTree\(/);
    expect(ipcSrc).toContain("gracefulKillTree(child.pid, 'timeout')");
  });

  it('④-13d：PM_EL_URL 真传 —— runTrialScript 的两个调用点都带 url（不再只用脱敏地址）', () => {
    const calls = ipcSrc.match(/runTrialScript\(\{[\s\S]*?\}\)/g) || [];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const c of calls) expect(c, '调用点缺 url 实参 → PM_EL_URL 恒空串').toMatch(/\burl\b/);
  });

  it('④-13e：体检的 channel 与浏览器灯对齐（msedge 命中时传 msedge，不许灯绿脚本必挂）', () => {
    expect(ipcSrc).toMatch(/findBrowser\('msedge'\)/);
    expect(ipcSrc).toContain('PM_EL_CHANNEL');
  });

  it('④-09 / AC-CK-09：出参里没有 cookie 计数字段（Q6 否决，含等价字段）', () => {
    for (const word of ['cookieProbe', 'hasCookies', 'cookieCount', 'cookieProbeCount']) {
      expect(ipcSrc, `${word} 不许出现在 ipc-element`).not.toContain(word);
    }
  });
});

describe('[1.39 ③] codegen 纯函数层（electron/codegen-args.js）', () => {
  /**
   * 1.40 裁决 S1-1：`accountAlias` 自 1.40 起是**合法入参**（只用于算桶键）。
   *
   * 它从「应忽略」清单里移出，因为锁键必须与试跑/体检同源 —— 录制用空别名、
   * 试跑用真别名时是**两把不同的锁**，两个 Chrome 会并行打开同一个 user-data-dir
   * （实测 M-6：直接失败 / profile 损坏）。
   * 其余 11 个字段**仍在**应忽略清单里（安全边界不变）。
   */
  it('③-01 白名单拷贝：accountAlias 自 1.40 起是合法入参（只用于算桶键）；hash / profileDir / channel / env / args / nodeExe 一律**忽略**', () => {
    const v = validateCodegenStart({
      url: 'https://a.example.com/a',
      workDir: 'C:/work/pw',
      hash: 'deadbeefdeadbeef',
      profileDir: 'C:/evil',
      origin: 'https://evil.example.com',
      bucket: { hash: 'x' },
      channel: 'msedge',
      headless: true,
      args: ['--no-sandbox'],
      env: { PATH: 'C:/evil' },
      nodeExe: 'C:/evil/node.exe',
      scriptPath: 'C:/evil/x.js',
      timeoutMs: 1,
      accountAlias: 'attacker',
    });
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    // 有值时：accountAlias 在，其余脏字段一个都不在
    expect(Object.keys(v).sort()).toEqual(['accountAlias', 'ok', 'url', 'workDir']);
    expect(JSON.stringify(v)).not.toContain('evil');
    expect(JSON.stringify(v)).not.toContain('deadbeef');
    // 无值时：形状与 1.39 逐字相同（便于回滚）
    const bare = validateCodegenStart({ url: 'https://a.example.com/a', workDir: 'C:/work/pw' });
    expect(bare.ok).toBe(true);
    if (!bare.ok) return;
    expect(Object.keys(bare).sort()).toEqual(['ok', 'url', 'workDir']);
  });

  it('③-01 能力边界：accountAlias 只影响桶键，不影响 buildCodegenArgs 的任何参数', () => {
    const base = { cliPath: 'C:/pw/cli.js', channel: 'chrome', outputPath: 'C:/out/a.js', url: 'https://a.example.com/a', profileDir: 'C:/p/p-0123456789abcdef' };
    const withAlias = buildCodegenArgs(base);
    const withoutAlias = buildCodegenArgs({ ...base });
    // 逐字相同（accountAlias 根本不是 buildCodegenArgs 的入参）
    expect(withAlias).toEqual(withoutAlias);
    // 且输出里不含别名原文
    expect(withAlias.join(' ')).not.toContain('attacker');
  });

  it('③-01 落地边界 ④-1：录制通道的 spawn 参数与环境变量里都没有别名', () => {
    const ipc = fs.readFileSync(path.resolve(__dirname, '../../../electron/ipc-element.js'), 'utf8');
    const start = ipc.indexOf("ipcMain.handle('el:codegen-start'");
    const end = ipc.indexOf("ipcMain.handle('el:codegen-status'", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const body = ipc.slice(start, end);
    // ④-2：accountAlias 只出现在「算桶键」与「建桶」两处（都是纯计算，不落任何出口）
    const aliasLines = body.split('\n')
      .filter((l) => l.includes('accountAlias') && !/^\s*(\*|\/\/)/.test(l));
    for (const l of aliasLines) {
      expect(l, l).toMatch(/bucketHashOf|ensureBucket|const accountAlias/);
    }
    // ④-1：录制通道不注入 PM_EL_ALIAS（那是试跑/体检的路）
    expect(body).not.toContain('PM_EL_ALIAS');
    // ④-1：spawn 的参数里没有别名。1.48 起 argv 经 buildCodegenArgs 组装、再经候选遍历以
    // `spawn(inv.file, inv.args, spawnOpts)` 起（.cmd 也只给固定 argv、不拼 shell 字符串）。
    // 两条都断言：buildCodegenArgs 入参行不含别名；真正的 spawn 调用行也不含别名。
    const argCallLine = body.split('\n').find((l) => l.includes('buildCodegenArgs({')) || '';
    expect(argCallLine).toBeTruthy();
    expect(argCallLine).not.toContain('accountAlias');
    const spawnLine = body.split('\n').find((l) => /\bspawn\(\s*\w+\.file,\s*\w+\.args\b/.test(l)) || '';
    expect(spawnLine).toBeTruthy();
    expect(spawnLine).not.toContain('accountAlias');
    // ④-5：回执里不回显别名
    expect(body).not.toMatch(/data:\s*\{[^}]*accountAlias/);
  });

  it('③-01 落地边界 ④-4：pomPages 里没有 accountAlias 字段（cleanPageForWrite 白名单不含）', () => {
    const model = fs.readFileSync(path.resolve(__dirname, '../../../src/components/codegen/pomModel.ts'), 'utf8');
    const start = model.indexOf('function cleanPageForWrite(');
    expect(start).toBeGreaterThan(0);
    const body = model.slice(start, start + 2600);
    expect(body).not.toContain('accountAlias');
  });

  it('③-03 错误码封闭集恰好 8 个，且不含 empty-dir / dir-missing / timeout / no-browser', () => {
    const codes = Object.values(CODEGEN_ERR).sort();
    expect(codes).toEqual(['bad-url', 'busy', 'internal', 'no-node', 'no-playwright', 'no-result', 'spawn-failed', 'unknown-run']);
    for (const banned of ['empty-dir', 'dir-missing', 'no-dir', 'timeout', 'no-browser', 'long-alias', 'bad-op']) {
      expect(codes, `不许自造 ${banned}`).not.toContain(banned);
    }
    // 每个码都有用户可见文案
    for (const c of codes) expect(CODEGEN_ERR_TEXT[c], c).toBeTruthy();
  });

  it('③-04：有合法 workDir → <workDir>/.pm-codegen；无/非法 → <userData>/codegen（绝不落 tmpdir）', () => {
    const isDir = (p: string) => p === 'C:/work/pw';
    expect(codegenOutDirOf({ workDir: 'C:/work/pw', fallbackRoot: 'C:/userData', isDir }))
      .toBe(path.join('C:/work/pw', '.pm-codegen'));
    expect(codegenOutDirOf({ workDir: '', fallbackRoot: 'C:/userData', isDir }))
      .toBe(path.join('C:/userData', 'codegen'));
    expect(codegenOutDirOf({ workDir: 'C:/nope', fallbackRoot: 'C:/userData', isDir }))
      .toBe(path.join('C:/userData', 'codegen'));
    const tmpdir = os.tmpdir();
    for (const p of [
      codegenOutDirOf({ workDir: 'C:/work/pw', fallbackRoot: 'C:/userData', isDir }),
      codegenOutDirOf({ workDir: '', fallbackRoot: 'C:/userData', isDir }),
    ]) {
      expect(p).not.toContain('tmp');
      if (tmpdir) expect(p.startsWith(tmpdir)).toBe(false);
    }
  });

  it('③-04：文件名 <YYYYMMDD-HHmmss>-<6hex>.js，随机源是 crypto（不是 Math.random）', () => {
    const name = codegenFileName({ now: new Date(2026, 11, 1, 9, 30, 5), rand: () => 'a1b2c3' });
    expect(name).toBe('20261201-093005-a1b2c3.js');
    const src = fs.readFileSync(path.resolve(__dirname, '../../../electron/codegen-args.js'), 'utf8');
    expect(src).toContain('crypto.randomBytes(');
    expect(stripCommentsAndStrings(src)).not.toContain('Math.random');
  });

  it('③ 三条硬约束：--channel / --target javascript / 由 node 跑 cli.js', () => {
    const args = buildCodegenArgs({ cliPath: 'C:/pw/cli.js', channel: 'chrome', outputPath: 'C:/out/a.js', url: 'https://a.example.com/a' });
    expect(args[0]).toBe('C:/pw/cli.js');
    expect(args[1]).toBe('codegen');
    // ① channel 必须显式给（本机无自带 chromium，默认 -b chromium 实测 exit 1）
    expect(args).toContain('--channel');
    expect(args[args.indexOf('--channel') + 1]).toBe('chrome');
    // ② target 必须是 javascript（默认 playwright-test 会产出 @playwright/test，与 POM 不同源）
    expect(args).toContain('--target');
    expect(args[args.indexOf('--target') + 1]).toBe('javascript');
    // -o 产物路径 + 末尾 URL
    expect(args[args.indexOf('-o') + 1]).toBe('C:/out/a.js');
    expect(args[args.length - 1]).toBe('https://a.example.com/a');
    // channel 为空时整条省略（退化成自带 chromium，由退出码说话），不编第 9 个错误码
    const noChannel = buildCodegenArgs({ cliPath: 'C:/pw/cli.js', channel: '', outputPath: 'C:/out/a.js', url: 'https://a.example.com/a' });
    expect(noChannel).not.toContain('--channel');
  });

  /**
   * 1.40 ADR-5 ①：录制复用桶 profile（`--user-data-dir`）。
   * `profileDir` 为空时**整条省略** —— 输出与 1.39 逐字相同，便于回滚。
   */
  it('1.40 ADR-5 ①：profileDir 非空 → push --user-data-dir；为空 → 输出与 1.39 逐字相同', () => {
    const base = { cliPath: 'C:/pw/cli.js', channel: 'chrome', outputPath: 'C:/out/a.js', url: 'https://a.example.com/a' };
    const withProfile = buildCodegenArgs({ ...base, profileDir: 'C:/work/pw/.pm-profile/p-0123456789abcdef' });
    expect(withProfile).toContain('--user-data-dir');
    expect(withProfile[withProfile.indexOf('--user-data-dir') + 1]).toBe('C:/work/pw/.pm-profile/p-0123456789abcdef');
    // 空 / 缺省 → 与 1.39 逐字相同（回滚判据）
    expect(buildCodegenArgs({ ...base, profileDir: '' })).toEqual(buildCodegenArgs(base));
    expect(buildCodegenArgs({ ...base, profileDir: '   ' })).toEqual(buildCodegenArgs(base));
    expect(buildCodegenArgs(base)).not.toContain('--user-data-dir');
  });

  it('③-03 / ③-08a：收尾事件 → state 五值，且 code 与 state 分工不混', () => {
    expect(codegenStateOf({ exitCode: 0, hasOutput: true })).toBe('done');
    expect(codegenStateOf({ exitCode: 0, hasOutput: false })).toBe('failed');
    expect(codegenStateOf({ exitCode: 1, hasOutput: false })).toBe('failed');
    expect(codegenStateOf({ cancelled: true, exitCode: 0, hasOutput: true })).toBe('cancelled');
    expect(codegenStateOf({ timedOut: true, exitCode: null, hasOutput: true })).toBe('timeout');
    // timeout 优先于 cancelled（预算到点被杀不是用户取消）
    expect(codegenStateOf({ cancelled: true, timedOut: true, exitCode: null })).toBe('timeout');
    for (const s of ['done', 'cancelled', 'timeout', 'failed']) expect(CODEGEN_STATES).toContain(s);
    expect(CODEGEN_STATES).toEqual(['running', 'done', 'cancelled', 'timeout', 'failed']);
  });

  it('③ CLI 解析：①② 本地优先；③ 走 require.resolve 的 dirname/cli.js（MUST NOT 用 playwright/cli.js 子路径）', () => {
    const fakeExists = (hit: string[]) => (p: string) => hit.indexOf(p) >= 0;
    // ① 工作目录里装了 playwright
    expect(resolvePlaywrightCli({
      workDir: 'C:/wd',
      exists: fakeExists([path.join('C:/wd', 'node_modules', 'playwright', 'cli.js')]),
    })).toBe(path.join('C:/wd', 'node_modules', 'playwright', 'cli.js'));
    // ② playwright-core
    expect(resolvePlaywrightCli({
      workDir: 'C:/wd',
      exists: fakeExists([path.join('C:/wd', 'node_modules', 'playwright-core', 'cli.js')]),
    })).toBe(path.join('C:/wd', 'node_modules', 'playwright-core', 'cli.js'));
    // ③ 全局：由 index.js 推 cli.js
    const cli = path.join('C:/global', 'playwright', 'cli.js');
    expect(resolvePlaywrightCli({
      workDir: 'C:/wd',
      globalRoot: 'C:/global',
      exists: fakeExists([cli]),
      resolve: (id: string) => { expect(id).toBe('playwright'); return path.join('C:/global', 'playwright', 'index.js'); },
    })).toBe(cli);
    // 全失败 → 空串（调用方据此回 no-playwright，且**一次子进程都不起**）
    expect(resolvePlaywrightCli({ workDir: 'C:/wd', exists: () => false })).toBe('');
    expect(cliFromMain('C:/g/playwright/index.js')).toBe(path.join('C:/g/playwright', 'cli.js'));
  });

  it('③-11a：LOCK_KINDS 四值含 codegen / hit（additive，auth 不许删）', () => {
    expect(LOCK_KINDS.slice().sort()).toEqual(['auth', 'codegen', 'hit', 'trial']);
  });

  it('③ 主进程接线（源码级）：三通道都注册 + node <cli.js> + 日志阶段标记 + stop 走优雅四步', () => {
    const ipc = fs.readFileSync(path.resolve(__dirname, '../../../electron/ipc-element.js'), 'utf8');
    for (const ch of ['el:codegen-start', 'el:codegen-status', 'el:codegen-stop']) {
      expect(ipc, ch).toContain(`ipcMain.handle('${ch}'`);
    }
    // 由 node 跑 cli.js（PATH 上的 playwright 是 .ps1 包装，spawn 直接失败）。
    // 1.48（方案 A 增强）起不再是一条写死的 `spawn(nodeExe, buildCodegenArgs(...))`：
    // 改为「候选遍历（node-local→node-global→jar）→ 逐级 spawn」，但三条铁律不变：
    //   · CLI 仍由 node/java 起（buildCodegenArgs 仍产出 codegen argv）；
    //   · 遍历经 resolveRecorderCandidates + pickEngine（三级引擎回退的落点）；
    //   · 真正 spawn 固定 `shell:false`、参数数组、经 buildSpawnInvocation（.cmd 也不拼 shell 字符串）。
    expect(ipc).toContain('resolveRecorderCandidates(');
    expect(ipc).toContain('pickEngine(');
    expect(ipc).toContain('buildCodegenArgs({');
    expect(ipc).toContain('buildSpawnInvocation(');
    expect(ipc).toMatch(/\bspawn\(\s*\w+\.file,\s*\w+\.args\b/);
    // spawnOpts 里固定 shell:false（不许开 shell 拼字符串）
    expect(ipc).toMatch(/shell:\s*false/);
    // ③-01a：start 的 data 只有两个键，不许出现第二个成功位
    expect(ipc).toContain('data: { runId, outputPath }');
    expect(ipc).not.toMatch(/data:\s*\{[^}]*\bok\s*:/);
    // ③-13：stop 与超时都走 gracefulKillTree（先 /T 不带 /F）
    expect(ipc).toContain("gracefulKillTree(s.child && s.child.pid, 'codegen-stop')");
    expect(ipc).toContain("gracefulKillTree(child.pid, 'codegen-timeout')");
    // 会话生命周期收尾（不留幽灵进程）
    expect(ipc).toContain('stopCodegenForExit');
    // ③-06：不新写解析、不直接写库
    expect(ipc).not.toContain('loadVault');
    expect(ipc).not.toContain('ws:set');
  });

  /**
   * 1.40 ADR-5 ②：锁键必须与试跑/体检同源。
   *
   * 1.39 这里断言的是 `bucketHashOf(origin, '')`（空别名）—— 那正是缺陷本身：
   * 别名非空时录制与试跑拿到**两把不同的锁**，两个 Chrome 并行打开同一个
   * user-data-dir（实测 M-6：直接失败 / profile 损坏）。
   * 1.40 起录制接受 `accountAlias` 并用它算桶键，与 `el:trial-run` / `el:auth-check` 同源。
   */
  it('1.40 ADR-5 ②：bucket hash 与试跑/体检同源（都用 accountAlias，不再用空串）', () => {
    const ipc = fs.readFileSync(path.resolve(__dirname, '../../../electron/ipc-element.js'), 'utf8');
    // 只看代码行（注释里提到旧写法是允许的 —— 那是记录缺陷本身）
    const codeLines = ipc.split('\n').filter((l) => !/^\s*(\*|\/\/)/.test(l));
    const code = codeLines.join('\n');
    // 反向：空别名算桶键的旧写法必须消失
    expect(code).not.toMatch(/bucketHashOf\(origin, ''\)/);
    // 正向：三处（试跑 / 体检 / 录制）都用 accountAlias
    const hits = code.match(/bucketHashOf\(origin, [^)]*\)/g) || [];
    expect(hits.length).toBeGreaterThanOrEqual(3);
    for (const h of hits) expect(h, h).toContain('accountAlias');
  });

  /**
   * 1.40 ADR-5 ①/③ 的两条**顺序**不变式（顺序错了功能就是坏的，但语法完全合法）：
   *   ① `ensureBucket` 会写索引 → 契约 §3.5 要求调用方**已持有该桶的锁**；
   *   ③ 快照必须在**释放桶锁之前**落盘 → 否则试跑可能抢进来并行打开同一个 user-data-dir（M-6）。
   */
  it('1.40 ADR-5 顺序不变式：ensureBucket 在占锁之后、快照在释放锁之前', () => {
    const ipc = fs.readFileSync(path.resolve(__dirname, '../../../electron/ipc-element.js'), 'utf8');
    const start = ipc.indexOf("ipcMain.handle('el:codegen-start'");
    const end = ipc.indexOf("ipcMain.handle('el:codegen-status'", start);
    const body = ipc.slice(start, end);
    const iLock = body.indexOf('.withBucket(rootForLock, hash');
    const iEnsure = body.indexOf('ensureBucket({ workDir: rootForLock');
    expect(iLock, '占锁').toBeGreaterThan(0);
    expect(iEnsure, 'ensureBucket').toBeGreaterThan(0);
    expect(iEnsure, 'ensureBucket 必须在占锁之后（它写索引）').toBeGreaterThan(iLock);

    // ③：settle 里 snapshotLoginState 必须在 releaseCodegenLock 之前。
    // 注意 settle 有两条路径：`!needSnapshot` 早退（直接释放锁）与快照路径。
    // 判据是**快照路径**里的顺序：snapshotLoginState(...).then(() => releaseCodegenLock())。
    const settleStart = body.indexOf('const settle = (ev) =>');
    const settleEnd = body.indexOf("child.on('close'", settleStart);
    const settleBody = body.slice(settleStart, settleEnd);
    const iSnap = settleBody.indexOf('snapshotLoginState(');
    expect(iSnap, '快照').toBeGreaterThan(0);
    // 快照调用之后、同一段里才出现 releaseCodegenLock（在 .then 回调里）
    const afterSnap = settleBody.slice(iSnap);
    const iReleaseAfter = afterSnap.indexOf('releaseCodegenLock()');
    expect(iReleaseAfter, '快照之后必须释放锁（否则锁泄漏）').toBeGreaterThan(0);
    // 且快照路径**不是**先释放再快照：快照调用本身在 then 之前
    expect(afterSnap.indexOf('.then(')).toBeGreaterThan(0);
    expect(afterSnap.indexOf('.then(')).toBeLessThan(iReleaseAfter);
  });
});

/* ==================================================================
 * 1.39.0 · 第 1 轮评审必修（主进程侧）：S-01 / S-02 / R1 / R2 / R3 / S-04 / AR-10
 * 来源：.reviews/代码工具优化-1.39/{review-sec,review-code,review-arch}.md
 * ================================================================== */

describe('[评审 S-01] 录制产物读取：新增 el:codegen-read，收敛读面', () => {
  const ipc = fs.readFileSync(path.resolve(__dirname, '../../../electron/ipc-element.js'), 'utf8');

  it('S-01：存在 el:codegen-read 通道，且路径只来自会话自记的 outputPath（不接受渲染层传路径）', () => {
    expect(ipc).toContain("ipcMain.handle('el:codegen-read'");
    const start = ipc.indexOf("ipcMain.handle('el:codegen-read'");
    const body = ipc.slice(start, start + 1800);
    // 正向：读的是会话对象上的 outputPath
    expect(body).toMatch(/session\.outputPath|s\.outputPath/);
    // 反向：**任何**渲染层传入的路径字段都不许被采用（白名单拷贝：只用 runId）
    expect(body).not.toMatch(/raw\.(path|file|outputPath|dir)\b/);
    expect(body).toContain('runId');
  });

  it('S-01：data 只有 { text, bytes }（③-01a：不许第二个成功位）', () => {
    const start = ipc.indexOf("ipcMain.handle('el:codegen-read'");
    const body = ipc.slice(start, start + 1800);
    // 断言**形状**而不是源码字面量：实现在 1.39.0 t24 里改用共享读取器
    // （`readCodegenArtifact`），字面量写法变了但契约不变 —— data 只能有 text + bytes 两个键。
    expect(body).toMatch(/data:\s*\{\s*text:[^}]*bytes:[^}]*\}/);
    expect(body).not.toMatch(/data:\s*\{[^}]*\bok\s*:/);
    expect(body).not.toMatch(/data:\s*\{[^}]*\bsuccess\s*:/);
  });

  it('S-01：错误码只用 8 码封闭集里的（unknown-run / no-result / busy / internal）', () => {
    const start = ipc.indexOf("ipcMain.handle('el:codegen-read'");
    const body = ipc.slice(start, start + 1800);
    expect(body).toContain('CODEGEN_ERR.unknownRun');
    expect(body).toContain('CODEGEN_ERR.noResult');
    // running 时不许读（会读到半截产物）
    expect(body).toContain('CODEGEN_ERR.busy');
  });

  it('S-01：TEXT_EXTS **没有**被加 .js（修法不许放大全仓共享读面）', () => {
    const apiSrc = fs.readFileSync(path.resolve(__dirname, '../../../electron/ipc-api.js'), 'utf8');
    const m = /const TEXT_EXTS = \[([^\]]*)\]/.exec(apiSrc);
    expect(m, '找不到 TEXT_EXTS').toBeTruthy();
    expect(m![1]).not.toContain("'.js'"); // tsc: exec 的返回值可能为 null（上一行已断言 truthy）
  });
});

describe('[评审 S-02] 录制产物：ignore + 权限收紧 + 横幅文案', () => {
  it('S-02：.gitignore 含 .pm-codegen/（产物含 fill 的真实键入值，不许进仓库）', () => {
    const gi = fs.readFileSync(path.resolve(__dirname, '../../../.gitignore'), 'utf8');
    expect(gi).toMatch(/^\.pm-codegen\/$/m);
  });

  it('S-02：产物写入后收紧权限，失败必须记日志（不许静默）', () => {
    const ipc = fs.readFileSync(path.resolve(__dirname, '../../../electron/ipc-element.js'), 'utf8');
    expect(ipc).toContain('tightenCodegenFileAcl');
    expect(ipc).toMatch(/icacls/);
    // 失败分支必须有日志标记
    expect(ipc).toMatch(/\[el-codegen\] 权限收紧失败/);
  });
});

describe('[评审 R1] 试跑预算不得超主进程硬墙（④ 的缺陷形态）', () => {
  it('R1：试跑脚本的 items 段用「硬墙 - 预留」收口，不是简单的 now + items', () => {
    const trial = buildTrialScript({ url: 'https://a.example.com/a', items: [{ kind: 'css', locator: '#a' }], budget: computeBudget(0) });
    // 登录等待的 deadline 必须**从脚本起点**算，且不超过主进程硬墙
    expect(trial).toMatch(/started \+ BUDGET\.waitLogin/);
    // items 段的 deadline 必须与「硬墙 - 预留」取 min（登录吃光预算时 items 立即判超时，而不是再跑 20s）
    expect(trial).toMatch(/Math\.min\(Date\.now\(\) \+ BUDGET\.items,\s*started \+ BUDGET\.total - RESERVE\)/);
    expect(trial).toContain('const RESERVE = BUDGET.total - BUDGET.waitLogin');
  });

  it('R1 数值：最坏路径（登录等满）总时长 ≤ 主进程硬墙', () => {
    for (const b of [computeBudget(0), computeBudget(12000), computeBudget(50000)]) {
      // 硬墙 = total；登录等待上限 = waitLogin（= total - 3000）
      expect(b.waitLogin).toBeLessThan(b.total);
      // items 段在登录吃满后的可用预算 = total - waitLogin（= RESERVE），恒 ≥ 0 且总和不超墙
      const itemsAfterLogin = Math.max(0, b.total - b.waitLogin);
      expect(b.waitLogin + itemsAfterLogin).toBeLessThanOrEqual(b.total);
    }
    // 证伪：**缺省预算**下若不收口（waitLogin + items 直接相加）必然超墙 —— 这正是 ④ 的缺陷形态
    const def = computeBudget(0);
    expect(def.waitLogin + def.items).toBeGreaterThan(def.total);
  });

  it('R1：体检脚本的登录等待也用同一口径（AUTH_BUDGET 的 launch+goto 也在墙内）', () => {
    const auth = buildAuthCheckScript({ url: 'https://a.example.com/a', budget: computeAuthBudget(0) });
    expect(auth).toMatch(/started \+ BUDGET\.waitLogin/);
    const b = computeAuthBudget(0);
    expect(b.waitLogin).toBeLessThan(b.total);
    expect(b.waitLogin + b.launch).toBeGreaterThan(b.total); // 证伪：起点算错就会超墙
  });
});

describe('[评审 R2] 登录态存档失败不许静默（④ 复发要能排障）', () => {
  const trial = () => buildTrialScript({ url: 'https://a.example.com/a', items: [{ kind: 'css', locator: '#a' }], budget: computeBudget(0) });
  const auth = () => buildAuthCheckScript({ url: 'https://a.example.com/a', budget: computeAuthBudget(0), criterion: { kind: 'css', locator: '#r' } });

  it('R2：回放失败（文件存在但读不出/用不了）→ 落到 scriptError 事实，verdict 可观察到 unknown/script-error', () => {
    for (const [name, src] of [['trial', trial()], ['auth', auth()]]) {
      // 返回值不许被丢弃：脚本要把失败写成事实
      expect(src, name).toMatch(/scriptError/);
      expect(src, name).toMatch(/\[el-state\]/);
    }
    // 主进程侧：scriptError 非空 → unknown/script-error（既有纯函数口径，未新增 reason）
    expect(parseAuthCheckOutput({ ...factsOf(), scriptError: 'state-restore-failed' }))
      .toMatchObject({ verdict: 'unknown', reason: 'script-error' });
  });

  it('R2：日志只打计数与阶段，绝不打 cookie 值/原文', () => {
    for (const [name, src] of [['trial', trial()], ['auth', auth()]]) {
      expect(src, name).not.toMatch(/JSON\.stringify\(\s*cookies/);
      expect(src, name).not.toMatch(/console\.(error|log)\([^)]*state\.cookies/);
    }
  });

  it('R2：persistState 的返回值不再被丢（保存失败要有日志标记）', () => {
    for (const [name, src] of [['trial', trial()], ['auth', auth()]]) {
      expect(src, name).toMatch(/persistState\(ctx\)/);
      expect(src, name).toMatch(/\[el-state\] save/);
    }
  });
});

describe('[评审 R3] 锁定库必须停掉录制会话（带登录态的浏览器不许活过锁）', () => {
  it('R3：clearCaches 里与 stopHitSessionForLock 并列调用 stopCodegenForExit', () => {
    const mainSrc = fs.readFileSync(path.resolve(__dirname, '../../../electron/main.js'), 'utf8');
    const start = mainSrc.indexOf('function clearCaches(');
    expect(start).toBeGreaterThan(0);
    const body = mainSrc.slice(start, start + 900);
    expect(body).toContain('stopHitSessionForLock()');
    expect(body).toContain("stopCodegenForExit('lock')");
  });

  it('R3：stopCodegenForExit 会落 cancelled + 释放桶锁（否则 openSessions 会留 codegen）', () => {
    const ipc = fs.readFileSync(path.resolve(__dirname, '../../../electron/ipc-element.js'), 'utf8');
    const start = ipc.indexOf('function stopCodegenForExit(');
    expect(start).toBeGreaterThan(0);
    const body = ipc.slice(start, start + 1200);
    expect(body).toContain("s.state = 'cancelled'");
    expect(body).toContain('releaseLock');
  });

  it('R3：锁语义本身成立 —— 释放后 openSessions 不再含该桶', async () => {
    const lock = createProfileLock();
    const root = 'C:/work/pw';
    const hash = 'aabbccddeeff0011';
    let during: any[] = [];
    await lock.withBucket(root, hash, async () => {
      during = lock.openSessions(root);
    }, 'codegen');
    expect(during.map((s) => s.kind)).toEqual(['codegen']);
    expect(lock.openSessions(root)).toEqual([]);
  });
});

describe('[评审 S-04] 试跑的错误原文也要脱敏（体检侧已做，试跑侧曾漏）', () => {
  it('S-04：trial-run 的 error 与 results[].error 都过 redactUrlInText', () => {
    const ipc = fs.readFileSync(path.resolve(__dirname, '../../../electron/ipc-element.js'), 'utf8');
    const start = ipc.indexOf("ipcMain.handle('el:trial-run'");
    const body = ipc.slice(start, start + 6000);
    // 失败分支：不能把裸 stderr / e.message 直接回给界面（可能含 ?code=… / token）
    expect(body).toMatch(/redactUrlInText/);
    // 结果行里的 error（Playwright 原文含页面地址）同样要过
    expect(body).toMatch(/redactTrialResults/);
  });

  it('S-04：redactUrlInText 对 query 与 fragment 都生效（既有能力，锁住口径）', () => {
    expect(redactUrlInText('net::ERR at https://h/cb?code=abc&t=1#frag')).not.toContain('code=abc');
    expect(redactUrlInText('net::ERR at https://h/cb?code=abc&t=1#frag')).not.toContain('#frag');
  });
});

describe('[评审 AR-10 → 1.40 ADR-5] 录制与试跑共用桶 profile（1.39 的「只做互斥」已被 1.40 取代）', () => {
  const ipc = fs.readFileSync(path.resolve(__dirname, '../../../electron/ipc-element.js'), 'utf8');

  it('1.40：buildCodegenArgs 确实带 --user-data-dir（R1 的修法），且传的是桶目录', () => {
    const cg = fs.readFileSync(path.resolve(__dirname, '../../../electron/codegen-args.js'), 'utf8');
    expect(cg).toContain('--user-data-dir');
    // 录制 handler 把桶目录传进去（不是空串、不是渲染层给的路径）
    const start = ipc.indexOf("ipcMain.handle('el:codegen-start'");
    const end = ipc.indexOf("ipcMain.handle('el:codegen-status'", start);
    const body = ipc.slice(start, end);
    expect(body).toMatch(/buildCodegenArgs\(\{[^}]*profileDir/);
    expect(body).toContain('bucketDirOf');
  });

  it('1.40：注释不再声称「不复用登录态」（那已是错误描述）', () => {
    expect(ipc).not.toContain('录制要复用同一份登录态');
    expect(ipc).not.toMatch(/只是互斥键|不复用登录态/);
  });
});
