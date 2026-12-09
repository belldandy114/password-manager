import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTH_LOGIN_RE_SOURCE,
  BUDGET,
  ERR,
  KINDS,
  LOGIN_RESERVE_MS,
  MASK,
  MAX_ITEMS,
  PROFILE_DIR_NAME,
  RESULT_SENTINEL,
  SIGNED_IN_MARKER_SELECTOR,
  STATE_FILE_NAME,
  TEST_ID_LOOKALIKE_MSG,
  VISIBLE_PREDICATE_SRC,
  buildAuthCheckScript,
  buildDeps,
  buildStateSnapshotScript,
  buildTrialScript,
  computeAuthBudget,
  computeBudget,
  isInsideProfile,
  loginSignalOf,
  loginUrlOf,
  maskPath,
  normalizeAuthCriterion,
  parseTrialOutput,
  profileDirOf,
  pwChainPlan,
  summarizeChildError,
  testIdLookalikeWarning,
  validateAuthCheckArgs,
  validateTrialArgs,
} from '../../../electron/element-args.js';
import { POM_LOCATOR_KINDS, generatePageObject, normalizeLocatorKind } from '../codegen/pageobject';
// 1.41.2（K-16）：kind 大小写「四处同口径」的另外两处（点验 / 渲染层）只 import 断言，不改它们
import { normalizeKind } from '../../../electron/hit-args.js';

/**
 * 元素库 · 定位/试跑的纯函数层（1.36.0 / B8，契约 §12.6 / §12.7，裁定 Q4 / Q5）。
 *
 * 这一层之所以要被单测锁死，是因为它守着四条**不能靠肉眼验**的规则：
 *   ① 上限文案是契约文本（`items > 20` 的固定文案）；
 *   ② 临时脚本的结构（`launchPersistentContext` / `channel:'chrome'` / `trial:true` / 哨兵）——
 *      没有 playwright 的机器上「跑起来没报错」根本证明不了这些；
 *   ③ 三段超时预算的上限不许被调用方突破；
 *   ④ profile 的**路径包含性**（本方案唯一删目录的动作，属安全红线）。
 */

const CSS = { kind: 'css', locator: '#login' };
const okArgs = (over: Record<string, unknown> = {}) => ({
  dir: 'C:/work/pw',
  url: 'https://example.com/a',
  items: [CSS],
  ...over,
});

describe('validateTrialArgs：入参校验（文案是契约的一部分）', () => {
  it('合法入参 → ok，并回 withStyle/budget', () => {
    const r = validateTrialArgs(okArgs({ withStyle: true }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.url).toBe('https://example.com/a');
    expect(r.items).toEqual([{ kind: 'css', locator: '#login' }]);
    expect(r.withStyle).toBe(true);
    expect(r.budget.launch).toBe(BUDGET.launch);
  });

  it('items > 20 → 固定文案「一次最多校验 20 个元素」（逐字）', () => {
    const items = Array.from({ length: MAX_ITEMS + 1 }, (_, i) => ({ kind: 'css', locator: `#a${i}` }));
    const r = validateTrialArgs(okArgs({ items }));
    expect(r).toEqual({ ok: false, error: '一次最多校验 20 个元素' });
  });

  it('恰好 20 条 → 仍可跑（边界不许提前一天红）', () => {
    const items = Array.from({ length: MAX_ITEMS }, (_, i) => ({ kind: 'css', locator: `#a${i}` }));
    const r = validateTrialArgs(okArgs({ items }));
    expect(r.ok).toBe(true);
  });

  it('空 items / 缺 dir / 非 http(s) url → 各自固定文案', () => {
    expect(validateTrialArgs(okArgs({ items: [] }))).toEqual({ ok: false, error: ERR.noItems });
    expect(validateTrialArgs(okArgs({ dir: '  ' }))).toEqual({ ok: false, error: ERR.emptyDir });
    expect(validateTrialArgs(okArgs({ url: 'ftp://x/y' }))).toEqual({ ok: false, error: ERR.badUrl });
    expect(validateTrialArgs(okArgs({ url: 'example.com' }))).toEqual({ ok: false, error: ERR.badUrl });
  });

  it('locator 空 / 超 500 字符 → 拒绝（超长会让临时脚本爆掉）', () => {
    expect(validateTrialArgs(okArgs({ items: [{ kind: 'css', locator: '   ' }] }))).toEqual({ ok: false, error: ERR.emptyLocator });
    const long = { kind: 'xpath', locator: `//div[${'a'.repeat(500)}]` };
    expect(validateTrialArgs(okArgs({ items: [long] }))).toEqual({ ok: false, error: ERR.longLocator });
  });

  it('未知策略 → 拒绝并带上那个值', () => {
    const r = validateTrialArgs(okArgs({ items: [{ kind: 'id', locator: '#a' }] }));
    expect(r).toEqual({ ok: false, error: '未知的定位方式：id' });
  });

  it('role 必须有 roleName；roleName 也有上限', () => {
    expect(validateTrialArgs(okArgs({ items: [{ kind: 'role', locator: '登录' }] }))).toEqual({ ok: false, error: ERR.roleNeedsName });
    // C-09：上限统一为 40（与渲染层 validatePage / 输入框 maxLength 同值），41 被拦
    const longRole = { kind: 'role', locator: '登录', roleName: 'x'.repeat(41) };
    expect(validateTrialArgs(okArgs({ items: [longRole] }))).toEqual({ ok: false, error: ERR.longRoleName });
    const good = validateTrialArgs(okArgs({ items: [{ kind: 'role', locator: '登录', roleName: 'button' }] }));
    expect(good.ok).toBe(true);
  });

  it('五种策略都认（css / xpath / text / role / pw）—— A₀ 后扩到 10 种，这 5 种仍全部认', () => {
    // A₀（[A0-5]）把清单扩到 10 值；这里钉的是「原 5 种一个都没丢、顺序没动」，
    // 10 值的完整同序断言在下面的「双清单同源门」里（那条才是漂移门）。
    expect(KINDS.slice(0, 5)).toEqual(['css', 'xpath', 'text', 'role', 'pw']);
    for (const kind of ['css', 'xpath', 'text', 'role', 'pw']) {
      const item = kind === 'role' ? { kind, locator: '确定', roleName: 'button' } : { kind, locator: '#a' };
      expect(validateTrialArgs(okArgs({ items: [item] })).ok).toBe(true);
    }
  });

  it('缺省 kind 当 css（历史元素可能没写 kind）', () => {
    const r = validateTrialArgs(okArgs({ items: [{ locator: '#a' }] }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.items[0].kind).toBe('css');
  });
});

describe('computeBudget：三段预算上限（Q5）', () => {
  it('缺省 = launch 15s / goto 15s / items 20s / total 50s / 单条 2s / 登录等待 47s', () => {
    const b = computeBudget(undefined);
    // 1.39-④-03：多一个 `waitLogin`（登录页常驻等待的脚本内上限 = total - LOGIN_RESERVE_MS）。
    // 它必须在**同一份**预算对象里：脚本只认 BUDGET.waitLogin，另传一个参数迟早漂移。
    expect(b).toEqual({ launch: 15000, goto: 15000, items: 20000, total: 50000, trialItem: 2000, waitLogin: 47000 });
    expect(LOGIN_RESERVE_MS).toBe(3000);
    expect(b.waitLogin).toBe(b.total - LOGIN_RESERVE_MS);
  });

  it('调用方给的 timeoutMs 只能收紧总预算，不能突破单段上限', () => {
    const tighter = computeBudget(12000);
    expect(tighter.total).toBe(12000);
    expect(tighter.launch).toBeLessThanOrEqual(BUDGET.launch);
    expect(tighter.goto).toBeLessThanOrEqual(BUDGET.goto);

    const huge = computeBudget(10 ** 9);
    expect(huge.total).toBe(BUDGET.total); // 50s 是硬顶，调用方写多大都不行
    expect(huge.launch).toBe(BUDGET.launch);
    expect(huge.goto).toBe(BUDGET.goto);
    expect(huge.items).toBe(BUDGET.items);

    // 1.39-④-03：**上界** clamp 对 waitLogin 同样成立（恒 = total - 3000，跟着 total 一起收）
    expect(huge.waitLogin).toBe(BUDGET.total - LOGIN_RESERVE_MS);
    expect(tighter.waitLogin).toBe(12000 - LOGIN_RESERVE_MS);
    expect(tighter.waitLogin).toBeLessThan(huge.waitLogin);
  });

  it('给得太小 / 脏值 → 落到下限或被忽略，绝不回 0/NaN', () => {
    const tiny = computeBudget(1);
    expect(tiny.total).toBe(5000);
    expect(tiny.items).toBeGreaterThan(0);
    // 1.39-④-03：**下界** clamp 之后 waitLogin 仍 = total - 3000（这里 total 被抬到 5000 → 2000）
    expect(tiny.waitLogin).toBe(5000 - LOGIN_RESERVE_MS);
    for (const v of ['abc', null, {}, -1, Number.NaN]) {
      const b = computeBudget(v);
      expect(Number.isFinite(b.total)).toBe(true);
      expect(b.total).toBeGreaterThan(0);
      expect(b.items).toBeGreaterThan(0);
      // 脏值一律回缺省 → waitLogin 必须是正数且等于 total - 3000（绝不回 NaN / 负数）
      expect(b.waitLogin).toBe(BUDGET.total - LOGIN_RESERVE_MS);
    }
  });
});

describe('buildTrialScript：临时 .mjs 的结构（不跑浏览器也要能验）', () => {
  const script = buildTrialScript({
    url: 'https://example.com/x',
    items: [{ kind: 'css', locator: '#login' }, { kind: 'pw', locator: 'getByRole("button")' }],
    withStyle: true,
    budget: computeBudget(0),
  });

  it('用持久 profile + 真 Chrome/Edge + 有头（channel 由主进程按浏览器灯下发，不写死）', () => {
    expect(script).toContain('chromium.launchPersistentContext(PROFILE');
    // 1.39-④-13e：channel 不再硬编码。灯用的是 findBrowser('chrome') || findBrowser('msedge')，
    // 脚本却把 channel 写死 'chrome' → 只装 Edge 的机器上「灯绿但脚本必挂」
    // （unknown/browser-launch-failed，伪装成「体检一直失败」）。
    expect(script).toContain('channel: CHANNEL');
    expect(script).toContain("process.env.PM_EL_CHANNEL || 'chrome'");
    // 证伪：不许为了让这条绿而把实现改回硬编码
    expect(script).not.toContain("channel: 'chrome'");
    expect(script).toContain('headless: false');
    expect(script).toContain('PM_EL_PROFILE');
  });

  it('试跑用 click({ trial: true })（只做可操作性检查，不真点）', () => {
    expect(script).toContain('click({ trial: true');
    expect(script).toContain('BUDGET.trialItem');
  });

  it('四种策略的取值方式都在；pw 链原样当 Playwright 表达式用', () => {
    expect(script).toContain("page.locator('xpath=' + it.locator)");
    // 契约 [A0-6]③：text 必须与生成物的 getByText 同源。
    // 旧断言钉的是 page.locator('text=' + it.locator) —— 那是 text= 引擎，大小写/精确度语义不同，
    // 会造成「试跑假红、POM 命中」。现在两件事都要断言：新的在、旧的**不在**。
    expect(script).toContain('page.getByText(it.locator)');
    expect(script).not.toContain('text=');
    // 契约 [A0-6]②：role 的两个字段不许再颠倒（locator=角色，roleName=可访问名）。
    // C-08 之后 name 选项**带守卫**（空可访问名不传 name，否则必然 0 命中）：
    //   (it.roleName && String(it.roleName).trim()) ? { name: it.roleName } : {}
    expect(script).toContain('page.getByRole(it.locator, (it.roleName && String(it.roleName).trim()) ? { name: it.roleName } : {})');
    expect(script).not.toContain('page.getByRole(it.roleName, { name: it.locator })');
    expect(script).toContain('page.locator(it.locator)');
  });

  it('role 的参数顺序：角色在前、可访问名在 name 选项（[A0-6]② 的证伪条件）', () => {
    const roleLine = script
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith("else if (it.kind === 'role')"));
    // C-08：同一行加了「空可访问名不传 name」的守卫，参数顺序不变
    expect(roleLine).toBe(
      "else if (it.kind === 'role') loc = page.getByRole(it.locator, (it.roleName && String(it.roleName).trim()) ? { name: it.roleName } : {});"
    );
    // 第一个实参是角色（it.locator），不是 it.roleName
    const args = roleLine!.slice(roleLine!.indexOf('getByRole(') + 'getByRole('.length);
    expect(args.startsWith('it.locator,')).toBe(true);
    expect(args).toContain('{ name: it.roleName }');
  });

  it('登录态单独成一个字段（不许把「需要登录」报成 0 命中）', () => {
    expect(script).toContain('input[type="password"]');
    expect(script).toContain('loginRequired');
    expect(script).toContain('loginRequired: true');
  });

  it('结果带哨兵打 stdout，且含 hit / visible / trial / 截图 / 样式', () => {
    expect(script).toContain(RESULT_SENTINEL);
    expect(script).toContain('loc.count()');
    expect(script).toContain('isVisible()');
    expect(script).toContain('first.screenshot({ path: shot');
    expect(script).toContain('getComputedStyle');
    expect(script).toContain('shotPath');
  });

  it('withStyle 才读样式；入参里的 URL 与 locator 被原样嵌入（JSON 转义，不是拼字符串）', () => {
    expect(script).toContain('if (INPUT.withStyle)');
    expect(script).toContain('https://example.com/x');
    expect(script).toContain('getByRole');
    const off = buildTrialScript({ url: 'https://e.com', items: [{ kind: 'css', locator: '#login' }], withStyle: false });
    expect(off).toContain('withStyle": false');
  });

  it('脚本不 import 本仓库任何模块（主进程与子进程边界：只 import playwright/node:）', () => {
    const imports = script.match(/^import .*$/gm) || [];
    expect(imports.length).toBeGreaterThanOrEqual(4);
    for (const line of imports) {
      expect(line).toMatch(/^import .* from '(playwright|node:[a-z]+)';$/);
    }
  });

  it('逐条上报（超时才能拿回已完成部分）：emit 至少 4 处（登录/逐条/收尾/异常）', () => {
    const count = (script.match(/\bemit\(/g) || []).length;
    expect(count).toBeGreaterThanOrEqual(4);
    expect(script).toContain('results.push(row);');
    // 逐条上报紧跟在 push 之后，中间不许插入 return/break
    const afterPush = script.slice(script.indexOf('results.push(row);'), script.indexOf('results.push(row);') + 220);
    expect(afterPush).toContain('emit({');
  });

  it('超时/异常路径也会打一条结果（否则主进程只能拿到空 stdout）', () => {
    expect(script).toContain('catch (e)');
    expect(script).toContain('finally');
    expect(script).toContain('ctx.close()');
  });
});

describe('parseTrialOutput：只认哨兵后的最后一条 JSON', () => {
  it('混着 Playwright 日志时也能取出结果', () => {
    const stdout = `[pw] launching\nnoise\n${RESULT_SENTINEL}{"results":[{"hit":1}],"ms":42}\nmore noise\n`;
    expect(parseTrialOutput(stdout)).toEqual({ results: [{ hit: 1 }], ms: 42 });
  });

  it('没有哨兵 / 半截 JSON / 非对象 → null（宁可回「没拿到结果」也不许编）', () => {
    expect(parseTrialOutput('plain log only')).toBeNull();
    expect(parseTrialOutput(`${RESULT_SENTINEL}{"results":`)).toBeNull();
    expect(parseTrialOutput(`${RESULT_SENTINEL}"just a string"`)).toBeNull();
    expect(parseTrialOutput('')).toBeNull();
  });
});

describe('profile 目录：命名 + 路径包含性（本方案唯一删目录的动作）', () => {
  const dir = 'C:/work/pw';

  it('固定拼在 <工作目录>/.pm-profile；空目录 → 空串（绝不对根路径动手）', () => {
    expect(profileDirOf(dir).endsWith(PROFILE_DIR_NAME)).toBe(true);
    expect(profileDirOf('')).toBe('');
  });

  it('profile 自身与它内部的路径算命中', () => {
    const base = profileDirOf(dir);
    expect(isInsideProfile(dir, base)).toBe(true);
    expect(isInsideProfile(dir, `${base}/Default/Cache`)).toBe(true);
    expect(isInsideProfile(dir, `${base}/`)).toBe(true);
  });

  it('外部路径 / 上级目录 / 相似前缀 / 工作目录本身 → 一律拒绝', () => {
    for (const t of [
      'C:/Windows',
      'C:/Windows/System32',
      'C:/work',
      'C:/work/pw2/.pm-profile',
      'C:/work/pw/.pm-profile-evil',
      'D:/work/pw/.pm-profile',
      '../outside/.pm-profile',
      '../../etc',
      '',
    ]) {
      expect(isInsideProfile(dir, t)).toBe(false);
    }
  });

  it('`..` 会被 resolve 归一：`<dir>/.pm-profile/../.pm-profile` 归一后合法', () => {
    const base = profileDirOf(dir);
    expect(isInsideProfile(dir, `${base}/../.pm-profile`)).toBe(true);
    expect(isInsideProfile(dir, `${base}/../../secret`)).toBe(false);
  });
});

describe('pwChainPlan：pw 链只走白名单解析（不 eval、不拼接代码）', () => {
  it('常见链解析成「方法名 + 字面量参数」的结构化计划', () => {
    expect(pwChainPlan("page.getByRole('button', { name: '登录' }).click()")).toEqual({
      ok: true,
      plan: [{ name: 'getByRole', args: ['button', { name: '登录' }] }],
    });
    expect(pwChainPlan("getByText('确定')")).toEqual({ ok: true, plan: [{ name: 'getByText', args: ['确定'] }] });
    expect(pwChainPlan("page.locator('.dup').nth(2)")).toEqual({
      ok: true,
      plan: [{ name: 'locator', args: ['.dup'] }, { name: 'nth', args: [2] }],
    });
  });

  it('尾巴上的动作被丢掉（试跑不真点），filter/first 保留', () => {
    const p = pwChainPlan("page.getByRole('button',{name:'x'}).filter({ hasText: '提交' }).first().click()");
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.plan.map((s) => s.name)).toEqual(['getByRole', 'filter', 'first']);
  });

  it('含变量 / 字符串拼接 / 分号 / 注入载荷 / 未知方法 → 一律拒绝（报 skip，不硬跑）', () => {
    for (const bad of [
      'page.locator(sel)',
      "page.getByText('a' + b)",
      "page.getByText('a'); process.exit(1) //",
      "page.locator('x').count()",
      'page.locator(`#${id}`)',
      "page.locator('x').evaluate(() => 1)",
      '',
    ]) {
      const r = pwChainPlan(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe(ERR.pwUnsupported);
    }
  });

  it('注入载荷不会被当成代码：解析结果里不含分号 / process', () => {
    const r = pwChainPlan("page.getByText('a'); process.exit(1) //");
    expect(JSON.stringify(r)).not.toContain('process.exit');
  });

  it('validateTrialArgs 把失败的那条标成 skipReason（不是抛错，也不是 0 命中）', () => {
    const r = validateTrialArgs(okArgs({ items: [{ kind: 'pw', locator: 'page.locator(sel)' }] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.items[0].skipReason).toBe(ERR.pwUnsupported);
    expect(r.items[0].pwPlan).toBeUndefined();
  });
});

describe('summarizeChildError：把 stderr 归纳成一句人话（且脱敏）', () => {
  it('缺 playwright → 给的是「装什么」，不是内部栈行', () => {
    const stderr = 'node:internal/modules/package_json_reader:314\n  throw new ERR_MODULE_NOT_FOUND(\nError [ERR_MODULE_NOT_FOUND]: Cannot find package \'playwright\' imported from C:\\a\\b';
    const msg = summarizeChildError(stderr);
    expect(msg).toContain('npm i -D playwright');
    expect(msg).not.toContain('package_json_reader');
  });

  it('其它错误挑真正的错误行，且把盘符路径抹成 <路径>', () => {
    const msg = summarizeChildError('some noise\nTimeoutError: page.goto: Timeout 15000ms exceeded at C:\\Users\\me\\x.mjs\nat more()');
    expect(msg).toContain('TimeoutError');
    expect(msg).not.toMatch(/[A-Za-z]:\\/);
    expect(msg).not.toContain('some noise');
  });

  it('空 stderr / 只有噪声 → 空串（调用方据此回固定兜底文案）', () => {
    expect(summarizeChildError('')).toBe('');
    expect(summarizeChildError('   \n  ')).toBe('');
  });
});

describe('maskPath / buildDeps：不回真实绝对路径（Q4 硬约束①）', () => {
  it('maskPath：自己 → <工作目录>；内部 → <工作目录>/相对；外部 → <其他路径>', () => {
    expect(maskPath('C:/work/pw', 'C:/work/pw')).toBe(MASK);
    expect(maskPath('C:/work/pw', 'C:/work/pw/.pm-profile')).toBe(`${MASK}/.pm-profile`);
    expect(maskPath('C:/work/pw', 'C:/Windows/System32')).toBe('<其他路径>');
    // 一个真实的盘符 / 用户名都不许漏
    expect(maskPath('C:/work/pw', 'C:/Windows/System32')).not.toMatch(/[A-Za-z]:/);
  });

  it('两盏灯永远都在；缺 node → 红 + 可执行提示', () => {
    const d = buildDeps({ workDir: 'C:/work/pw', nodePath: null, playwrightOk: false });
    expect(d.lamps.map((l) => l.id)).toEqual(['node', 'playwright']);
    expect(d.ready).toBe(false);
    const node = d.lamps[0];
    expect(node.state).toBe('red');
    expect(node.detail).toBe(ERR.noNode);
    expect(node.fixHint).toBeTruthy();
  });

  it('两盏都绿才算 ready；且 dir 已脱敏（不含盘符）', () => {
    const d = buildDeps({ workDir: 'C:/work/pw', nodePath: 'C:/Program Files/nodejs/node.exe', playwrightOk: true });
    expect(d.ready).toBe(true);
    expect(d.dir).toBe(MASK);
    expect(JSON.stringify(d)).not.toMatch(/[A-Za-z]:\\|[A-Za-z]:\//);
    expect(d.lamps.every((l) => l.state === 'green')).toBe(true);
  });

  it('playwright 缺失时给的是「装什么」而不是「再试一次」', () => {
    const d = buildDeps({ workDir: 'C:/work/pw', nodePath: 'node.exe', playwrightOk: false });
    const pw = d.lamps[1];
    expect(pw.state).toBe('red');
    expect(pw.fixHint).toContain('npm i -D playwright');
  });
});


describe('双清单同源门：KINDS ↔ POM_LOCATOR_KINDS（契约 [A0-5]，漂移门）', () => {
  it('electron/ 的 KINDS 与 pageobject.ts 的 POM_LOCATOR_KINDS 逐项相等且同序', () => {
    const tsIds = POM_LOCATOR_KINDS.map((k) => k.id);
    expect(tsIds.length).toBe(10);
    // 顺序也是契约：界面下拉顺序 = 生成器清单顺序 = 主进程白名单顺序
    expect(KINDS).toEqual(tsIds);
  });

  it('10 种 kind 逐一过 validateTrialArgs 全部 ok（5 个新 kind 不许再被判「未知的定位方式」）', () => {
    // ⚠️ 遍历的是**生成器清单**（10 值），不是 KINDS —— 否则这条测试只能证明「KINDS 自己过得去」，
    // 抓不到「界面能发 10 种、主进程只认 5 种」这个真实 bug（live bug：badKind 直接挡住试跑）。
    for (const kind of POM_LOCATOR_KINDS.map((k) => k.id)) {
      const r = validateTrialArgs({
        dir: 'C:\\work',
        url: 'https://example.com',
        items: [
          {
            kind,
            locator: kind === 'role' ? 'button' : '#x',
            ...(kind === 'role' ? { roleName: '登录' } : {}),
          },
        ],
      });
      expect(r.ok, `kind=${kind} 应通过校验，实际：${r.ok ? '' : r.error}`).toBe(true);
    }
  });

  it('脏 kind 仍被拦，且文案不变（badKind 只对真正的脏值生效）', () => {
    const r = validateTrialArgs({ dir: 'C:\\w', url: 'https://e.com', items: [{ kind: 'shadow', locator: '#x' }] });
    expect(r).toEqual({ ok: false, error: '未知的定位方式：shadow' });
  });
});

describe('buildTrialScript 覆盖 10 种 kind 的定位调用（新增 5 种逐条断言）', () => {
  const script = buildTrialScript({ url: 'https://e.com', items: [], budget: computeBudget(0) });

  it('label → getByLabel', () => {
    expect(script).toContain('page.getByLabel(it.locator)');
  });

  it('placeholder → getByPlaceholder', () => {
    expect(script).toContain('page.getByPlaceholder(it.locator)');
  });

  it('alttext → getByAltText', () => {
    expect(script).toContain('page.getByAltText(it.locator)');
  });

  it('title → getByTitle', () => {
    expect(script).toContain('page.getByTitle(it.locator)');
  });

  it('testid → getByTestId（且用 data-testid，不是别的属性）', () => {
    expect(script).toContain('page.getByTestId(it.locator)');
  });

  it('5 个新 kind 各有自己的分支：不许都掉进 css 的 page.locator(it.locator)', () => {
    for (const kind of ['label', 'placeholder', 'alttext', 'title', 'testid']) {
      expect(script).toContain(`else if (it.kind === '${kind}')`);
    }
  });
});

describe('C-08：role 分支不许传空的可访问名过滤器（否则必然 0 命中）', () => {
  const script = buildTrialScript({ url: 'https://e.com', items: [], budget: computeBudget(0) });
  const roleLine = script
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.includes("it.kind === 'role'"));

  it('role 行：可访问名为空时不带 name 选项（老实现无条件传 { name: it.roleName }）', () => {
    expect(roleLine).toBeTruthy();
    // 带守卫的三元：空串/空白 → 空对象（= 只按角色匹配）
    expect(roleLine).toContain('(it.roleName && String(it.roleName).trim()) ? { name: it.roleName } : {}');
    // 无条件传 name 的旧形态必须不存在
    expect(script).not.toContain('page.getByRole(it.locator, { name: it.roleName });');
  });

  it('参数顺序仍然是「角色在前、可访问名在 name 选项」（[A0-6]② 不回退）', () => {
    expect(roleLine).toContain('page.getByRole(it.locator,');
    expect(roleLine).not.toContain('page.getByRole(it.roleName');
  });
});

/* ==================================================================
 * 1.40 ADR-6 / ADR-7 / ADR-8 / ADR-9：登录判据（AC-12 / AC-13 / AC-14 / AC-21）
 * ================================================================== */

describe('1.40 ADR-6 · loginUrlOf：只作用于 pathname（不含 query/hash）', () => {
  it('路径段命中：/login、/signin、/sign-in、/sso、/passport', () => {
    for (const p of ['/login', '/signin', '/sign-in', '/sso', '/passport', '/a/login', '/sso/index']) {
      expect(loginUrlOf(`https://a.example.com${p}`), p).toBe(true);
    }
  });

  it('**去掉 auth**：/auth、/author、/oauth-callback 不再命中（1.39 点验定稿对齐）', () => {
    for (const p of ['/auth', '/auth/verify', '/author/42', '/oauth-callback']) {
      expect(loginUrlOf(`https://a.example.com${p}`), p).toBe(false);
    }
    expect(AUTH_LOGIN_RE_SOURCE).not.toContain('auth');
  });

  it('路径段边界：/loginx、/mysso、/login-page 不命中（子串匹配会误判）', () => {
    for (const p of ['/loginx', '/mysso', '/login-page', '/passports']) {
      expect(loginUrlOf(`https://a.example.com${p}`), p).toBe(false);
    }
  });

  it('query / hash 不参与：/home?next=/login 与 /home#/sso 都不命中', () => {
    expect(loginUrlOf('https://a.example.com/home?next=/login')).toBe(false);
    expect(loginUrlOf('https://a.example.com/home#/sso')).toBe(false);
    // 反过来：pathname 命中时 query 里有什么都不影响
    expect(loginUrlOf('https://a.example.com/sso?redirect=/home')).toBe(true);
  });

  it('解析失败 / 空值 → false（绝不抛）', () => {
    for (const bad of ['', 'not-a-url', 'javascript:alert(1)', null, undefined]) {
      expect(loginUrlOf(bad as unknown as string), String(bad)).toBe(false);
    }
  });

  it('reSource 可注入（供单测造漂移）', () => {
    expect(loginUrlOf('https://a.example.com/sso', '(^|/)ssox(/|$)')).toBe(false);
    expect(loginUrlOf('https://a.example.com/ssox', '(^|/)ssox(/|$)')).toBe(true);
  });
});

describe('1.40 ADR-6 · loginSignalOf 七步求值（AC-12 / AC-13 / AC-21）', () => {
  const base = {
    url: 'https://a.example.com/home',
    hasVisiblePasswordInput: false,
    criterionHit: null as number | null,
    logoutCriterionHit: null as number | null,
    hasCriterion: false,
    signedInMarker: false,
  };

  it('第 1 步（S1-3 保留）：可见密码框一票否决，优先于一切', () => {
    const r = loginSignalOf({ ...base, hasVisiblePasswordInput: true, criterionHit: 5, hasCriterion: true, signedInMarker: true });
    expect(r).toMatchObject({ login: true, reason: 'login-form' });
    // 一票否决时没有 via（via 只属于 criterion-hit）
    expect(r.via).toBeUndefined();
  });

  it('第 2 步：配了 criterion 且命中 → login:false / criterion-hit / via=criterion', () => {
    const r = loginSignalOf({ ...base, hasCriterion: true, criterionHit: 2, url: 'https://a.example.com/sso' });
    expect(r).toMatchObject({ login: false, reason: 'criterion-hit', via: 'criterion' });
  });

  it('第 2.5 步（S1-5）：没配 criterion + 内置特征命中 → login:false / criterion-hit / via=builtin', () => {
    const r = loginSignalOf({ ...base, hasCriterion: false, signedInMarker: true, url: 'https://a.example.com/sso' });
    expect(r).toMatchObject({ login: false, reason: 'criterion-hit', via: 'builtin' });
  });

  it('第 2.5 步优先于第 5 步：/sso + 内置特征命中 → 不判 login-url', () => {
    const r = loginSignalOf({ ...base, signedInMarker: true, url: 'https://a.example.com/sso' });
    expect(r.reason).not.toBe('login-url');
    expect(r.login).toBe(false);
  });

  it('第 3 步：criterion 未命中 + 未登录特征命中 → login:true / logout-criterion-hit', () => {
    const r = loginSignalOf({ ...base, hasCriterion: true, criterionHit: 0, logoutCriterionHit: 3 });
    expect(r).toMatchObject({ login: true, reason: 'logout-criterion-hit' });
  });

  it('第 4 步：criterion 未命中且无未登录特征 → login:true / login-feature-absent', () => {
    const r = loginSignalOf({ ...base, hasCriterion: true, criterionHit: 0, logoutCriterionHit: null });
    expect(r).toMatchObject({ login: true, reason: 'login-feature-absent' });
  });

  it('第 5 步：没配 criterion + 登录 URL + 无内置特征 → login:true / login-url', () => {
    const r = loginSignalOf({ ...base, url: 'https://a.example.com/sso' });
    expect(r).toMatchObject({ login: true, reason: 'login-url' });
  });

  it('第 5 步的 !signedInMarker 保留（冗余但自保，契约明确不许删）', () => {
    // 直接构造「走到第 5 步时 signedInMarker 为真」的输入（第 2.5 步被 hasCriterion 挡住）
    const r = loginSignalOf({ ...base, hasCriterion: true, criterionHit: null, signedInMarker: true, url: 'https://a.example.com/sso' });
    // hasCriterion=true 但 criterionHit=null（没量到）→ 不落第 2/3/4 步，也不落第 5 步（hasCriterion 为真）
    expect(r).toMatchObject({ login: null, reason: 'no-criterion' });
  });

  it('第 6 步：其余 → login:null / no-criterion（判断不了，不是「未登录」）', () => {
    const r = loginSignalOf({ ...base });
    expect(r).toMatchObject({ login: null, reason: 'no-criterion' });
    expect(r.via).toBeUndefined();
  });

  it('via 只在 login===false && reason===\'criterion-hit\' 时有值（其余一律 undefined）', () => {
    const cases = [
      { ...base, hasVisiblePasswordInput: true },
      { ...base, hasCriterion: true, criterionHit: 0, logoutCriterionHit: 1 },
      { ...base, hasCriterion: true, criterionHit: 0 },
      { ...base, url: 'https://a.example.com/sso' },
      { ...base },
    ];
    for (const c of cases) expect(loginSignalOf(c).via, JSON.stringify(c)).toBeUndefined();
  });

  it('reSource 可注入（漂移门）：把 sso 改成 ssox 后第 5 步不再命中', () => {
    const url = 'https://a.example.com/sso';
    expect(loginSignalOf({ ...base, url }).reason).toBe('login-url');
    expect(loginSignalOf({ ...base, url, reSource: '(^|/)ssox(/|$)' }).reason).toBe('no-criterion');
  });
});

describe('1.40 ADR-7 · 密码框判据统一到 isVisible（AC-14）', () => {
  it('VISIBLE_PREDICATE_SRC 在 element-args 里定义（单一真源），口径与 Playwright 对齐', () => {
    expect(VISIBLE_PREDICATE_SRC).toBe("el.getClientRects().length > 0 && vis !== 'hidden'");
    expect(VISIBLE_PREDICATE_SRC).not.toContain('opacity');
  });

  it('体检脚本用 hasVisiblePasswordInput（不再是裸 hasPasswordInput）', () => {
    const script = buildAuthCheckScript({ url: 'https://a.example.com/x', budget: computeAuthBudget(0) });
    expect(script).toContain('hasVisiblePasswordInput');
    // 裸的 `hasPasswordInput:` 字段赋值必须不存在（否则隐藏密码框仍判登录页）
    expect(script).not.toMatch(/hasPasswordInput\s*:/);
    // 判据本体来自单一真源
    expect(script).toContain(VISIBLE_PREDICATE_SRC);
  });

  it('SIGNED_IN_MARKER_SELECTOR 与 hit-args 的 loggedInMarkers 逐字相同', () => {
    expect(SIGNED_IN_MARKER_SELECTOR).toBe(
      '[data-user],[data-current-user],[data-logout],[data-account],' +
      '[aria-label*="退出"],[title*="退出"],[aria-label*="个人中心"],[title*="个人中心"]'
    );
    // 体检脚本注入同一份（脚本里不许有第二份字面量）
    const script = buildAuthCheckScript({ url: 'https://a.example.com/x', budget: computeAuthBudget(0) });
    expect(script).toContain(`const SIGNED_IN_MARKER_SELECTOR = ${JSON.stringify(SIGNED_IN_MARKER_SELECTOR)};`);
  });
});

describe('1.40 ADR-8 · localStorage 回放（AC-15）', () => {
  const trial = () => buildTrialScript({ url: 'https://a.example.com/a', items: [{ kind: 'css', locator: '#a' }], budget: computeBudget(0) });
  const auth = () => buildAuthCheckScript({ url: 'https://a.example.com/a', budget: computeAuthBudget(0) });

  it('两段脚本都有 restoreOrigins，且用 addInitScript（不是 storageState）', () => {
    for (const [name, src] of [['trial', trial()], ['auth', auth()]] as const) {
      expect(src, name).toContain('restoreOrigins');
      expect(src, name).toContain('addInitScript');
      // 持久 profile 上 storageState 被完全忽略（实测 M-7），不许走那条路。
      // 只看**代码行**（注释里提到「不用 launchPersistentContext({storageState})」是记录实测结论）
      const code = src.split('\n').filter((l) => !/^\s*(\*|\/\/)/.test(l)).join('\n');
      expect(code, name).not.toMatch(/launchPersistentContext\([^)]*storageState/);
    }
  });

  it('回放必须在 goto 之前（首帧就要能读到 token）', () => {
    for (const [name, src] of [['trial', trial()], ['auth', auth()]] as const) {
      const iRestore = src.indexOf('await restoreOrigins(ctx, state)');
      const iGoto = src.indexOf('page.goto(TARGET_URL');
      expect(iRestore, name).toBeGreaterThan(0);
      expect(iGoto, name).toBeGreaterThan(0);
      expect(iRestore, `${name}：回放必须在 goto 之前`).toBeLessThan(iGoto);
    }
  });

  it('cookies 与 origins 合并成一次读（readStateFile，避免 IO 翻倍与竞态）', () => {
    for (const [name, src] of [['trial', trial()], ['auth', auth()]] as const) {
      expect(src, name).toContain('readStateFile');
      // 只允许一处 readFileSync(STATE_FILE)（在 readStateFile 里）
      const reads = src.match(/fs\.readFileSync\(STATE_FILE/g) || [];
      expect(reads.length, `${name}：读存档只许一处`).toBe(1);
    }
  });

  it('日志只打计数，不打 localStorage 值（与 restoreCookies 同口径）', () => {
    for (const [name, src] of [['trial', trial()], ['auth', auth()]] as const) {
      expect(src, name).toContain('[el-state] restore origins n=');
      expect(src, name).not.toMatch(/console\.(error|log)\([^)]*localStorage/);
    }
  });

  it('origin 精确匹配才写（addInitScript 在每个 frame 都跑）', () => {
    for (const [name, src] of [['trial', trial()], ['auth', auth()]] as const) {
      expect(src, name).toContain('location.origin !== origin');
    }
  });
});

describe('1.40 ADR-9 · waitForLogin 触发条件（可见密码框 或 登录URL且无内置特征）', () => {
  const auth = () => buildAuthCheckScript({ url: 'https://a.example.com/a', budget: computeAuthBudget(0) });

  it('触发条件含 signedInMarker（内置特征出现即不再等）', () => {
    const src = auth();
    expect(src).toMatch(/hasVisiblePasswordInput\s*\|\|\s*\(/);
    expect(src).toContain('signedInMarker');
  });

  it('signedInMarker 只采集一处（collectDom），两处消费同一份', () => {
    const src = auth();
    // 采集函数只有一个：collectDom（ADR-9 代价④：不许各查一次）
    expect(src).toContain('function collectDom(page)');
    // 采集点：collectDom 里赋值一次
    const assigns = src.match(/signedInMarker = true/g) || [];
    expect(assigns.length).toBe(1);
    // 两处消费：loginProbeOf（等待循环）与 dom 采集（结论）
    expect(src).toContain('await collectDom(page)');
  });

  it('预算不变（AUTH_BUDGET.waitLogin 177s，只改触发条件）', () => {
    expect(computeAuthBudget(0).waitLogin).toBe(177000);
  });
});

describe('1.40 ADR-5 ③ · buildStateSnapshotScript（AC-2）', () => {
  const script = buildStateSnapshotScript({
    profileDir: 'C:/work/pw/.pm-profile/p-0123456789abcdef',
    stateFile: 'C:/work/pw/.pm-profile/p-0123456789abcdef/.pm-state.json',
  });

  it('生成 .mjs 文本，主进程不 require playwright（脚本自己 import）', () => {
    expect(script).toContain("import { chromium } from 'playwright';");
    expect(script).toContain('launchPersistentContext');
    expect(script).toContain('storageState');
    expect(script).toContain('@@PM_EL_SNAPSHOT@@');
  });

  it('headless:true（快照不该弹窗），且 profileDir / stateFile 都来自入参', () => {
    expect(script).toContain('headless: true');
    expect(script).toContain('p-0123456789abcdef');
    expect(script).toContain('.pm-state.json');
  });

  it('只打计数不打值（与 persistState 同口径）', () => {
    // 哨兵行里只有 ok / cookies / origins 三个键，且 cookies/origins 是**数字**
    expect(script).toMatch(/emit\(\{ ok: true, cookies: cookies, origins: origins \}\)/);
    expect(script).not.toMatch(/JSON\.stringify\(\s*(state|cookies|st)\b/);
    // 不许把 storageState 的内容打出来
    expect(script).not.toMatch(/emit\([^)]*st\.cookies/);
  });

  it('预算缺省 15000，可注入；失败只报 ok:false（不改 state）', () => {
    expect(script).toContain('const BUDGET = 15000;');
    const custom = buildStateSnapshotScript({ profileDir: 'C:/p', stateFile: 'C:/p/.pm-state.json', budgetMs: 3000 });
    expect(custom).toContain('const BUDGET = 3000;');
    // 失败路径：只 emit ok:false，不抛（调用方据此只打日志）
    expect(script).toMatch(/emit\(\{ ok: false, error:/);
  });

  it('入参缺失 → 空串（调用方据此跳过，不 spawn 一个必挂的进程）', () => {
    expect(buildStateSnapshotScript({ profileDir: '', stateFile: 'C:/x/.pm-state.json' })).toBe('');
    expect(buildStateSnapshotScript({ profileDir: 'C:/p', stateFile: '' })).toBe('');
    expect(buildStateSnapshotScript(null as unknown as { profileDir: string; stateFile: string })).toBe('');
  });

  it('脚本不 import 本仓库任何模块（主进程 / 子进程边界）', () => {
    const imports = script.match(/^import .*$/gm) || [];
    expect(imports.length).toBeGreaterThanOrEqual(1);
    for (const line of imports) expect(line).toMatch(/^import .* from '(playwright|node:[a-z]+)';$/);
  });

  it('STATE_FILE_NAME 是桶内固定文件名（与试跑/体检同一份）', () => {
    expect(STATE_FILE_NAME).toBe('.pm-state.json');
  });
});

describe('1.40 ADR-4 · pwUnsupported 文案指向手验（AC-11）', () => {
  it('文案含「正则」与「请在 Playwright 里手验」，不再只说「含动态部分」', () => {
    expect(ERR.pwUnsupported).toContain('请在 Playwright 里手验');
    expect(ERR.pwUnsupported).toContain('正则');
  });
});

/* ================================================================
 * 1.41.2 评审补修 · 台账 B1（条目 18–21）
 *   K-16 kind 大小写三处同口径 / K-17 先归一后判空与计长
 *   K-04 剥失败压 warning / A-10 点验侧兜底归一（后者在 hitArgs.test.ts）
 * ================================================================ */

/** 跑一次 testid 试跑校验，成功回 { items, warnings }（失败直接让断言红，省掉每条的 if 缩进） */
const trialTestId = (locator: unknown, kind: string = 'testid') => {
  const r = validateTrialArgs(okArgs({ items: [{ kind, locator }] }));
  if (!r.ok) throw new Error(`本应通过，实际被拒：${r.error}`);
  // `warnings` 是 1.41.2 只增字段（声明文件不在本片 inScope，这里按结构取，不影响断言强度）
  return { items: r.items, warnings: ((r as { warnings?: string[] }).warnings || []) as string[] };
};

/** K-04 的逐字文案（在测试里再写一遍 = 真正的锁；实现改一个字这里就红） */
const LOOKALIKE_MSG = (loc: string) =>
  `testid 形似选择器但无法解析，已按属性值处理：${loc}（请只填属性值，如 captcha；这种写法可能 0 命中）`;

describe('1.41.2 K-16：kind 大小写归一（试跑 / 点验 / 渲染层三处同口径）', () => {
  const CASE_VARIANTS = ['TESTID', 'TestId', ' testid ', 'testid\t'];

  it('试跑：大小写不一致也当 testid（原来直接回 badKind，与点验结论相反）', () => {
    for (const k of CASE_VARIANTS) {
      const r = trialTestId('captcha', k);
      expect(r.items[0].kind).toBe('testid');
      expect(r.items[0].locator).toBe('captcha');
    }
  });

  it('三处同口径：试跑 / 点验 normalizeKind / 渲染层 normalizeLocatorKind', () => {
    for (const k of CASE_VARIANTS) {
      expect(normalizeKind(k)).toBe('testid'); // 点验（hit-args）
      expect(normalizeLocatorKind(k)).toBe('testid'); // 渲染层（pageobject，真源）
      expect(trialTestId('captcha', k).items[0].kind).toBe(normalizeKind(k)); // 试跑 ≡ 点验
      expect(trialTestId('captcha', k).items[0].kind).toBe(normalizeLocatorKind(k)); // 试跑 ≡ 渲染层
      // 第四处：体检的归一函数（normalizeAuthCriterion）也必须同口径
      const c = normalizeAuthCriterion({ kind: k, locator: 'captcha' });
      expect(c.ok).toBe(true);
      if (c.ok && c.value) expect(c.value.kind).toBe('testid');
    }
  });

  it('未知值的策略**保持分流**（不许顺手统一）：试跑拒绝、点验当 css', () => {
    const up = validateTrialArgs(okArgs({ items: [{ kind: 'FOO', locator: '#a' }] }));
    expect(up.ok).toBe(false);
    if (!up.ok) expect(up.error).toContain('未知的定位方式：');
    // 逐字文案对已知写法不变（D3-8：三条错误文案一字不改）
    expect(validateTrialArgs(okArgs({ items: [{ kind: 'foo', locator: '#a' }] }))).toEqual({
      ok: false,
      error: '未知的定位方式：foo',
    });
    expect(normalizeKind('foo')).toBe('css');
    expect(normalizeLocatorKind('foo')).toBe('css');
  });
});

describe('1.41.2 K-17：先归一 → 再判空 + 计长度（上限 500 计在归一后的串上）', () => {
  it('495 字符合法 testid 值写成 [data-testid="…"]（511 字符）不再被误拒', () => {
    const value = 'a'.repeat(495);
    const wrapped = `[data-testid="${value}"]`;
    // 前提：原串真的超了 500（`[data-testid="` 15 + 值 495 + `"]` 2 = 511；
    // 契约 D3-2 写「+18 → 513」是笔误，实数 +16，不影响结论：原串一定被 500 上限误拒）
    expect(wrapped.length).toBe(511);
    const r = trialTestId(wrapped);
    expect(r.items[0].locator).toBe(value); // 送进 Playwright 的是值
    expect(r.items[0].locator.length).toBe(495);
    expect(r.warnings).toEqual([]); // 剥成功 → 不许压 warning
  });

  it('边界三点：500 通过 / 501 拒绝；选择器形态同理（计归一后的长度）', () => {
    expect(trialTestId('a'.repeat(500)).items[0].locator.length).toBe(500);
    expect(validateTrialArgs(okArgs({ items: [{ kind: 'testid', locator: 'a'.repeat(501) }] }))).toEqual({
      ok: false,
      error: ERR.longLocator,
    });
    expect(
      validateTrialArgs(okArgs({ items: [{ kind: 'testid', locator: `[data-testid="${'a'.repeat(501)}"]` }] }))
    ).toEqual({ ok: false, error: ERR.longLocator });
  });

  it('归一后为空（[data-testid=" "]）→ emptyLocator（既不是 0 命中，也不是 longLocator）', () => {
    expect(validateTrialArgs(okArgs({ items: [{ kind: 'testid', locator: '[data-testid=" "]' }] }))).toEqual({
      ok: false,
      error: ERR.emptyLocator,
    });
    // 非 testid 的 kind 行为零变化：不归一 → 长度与判空仍按原串
    expect(validateTrialArgs(okArgs({ items: [{ kind: 'css', locator: '[data-testid=" "]' }] })).ok).toBe(true);
  });

  it('体检通道（normalizeAuthCriterion）同一条五步顺序', () => {
    expect(normalizeAuthCriterion({ kind: 'TESTID', locator: '[data-testid=" "]' })).toEqual({
      ok: false,
      code: 'bad-args',
      error: ERR.emptyLocator,
    });
    const r495 = normalizeAuthCriterion({ kind: 'testid', locator: `[data-testid="${'a'.repeat(495)}"]` });
    expect(r495.ok).toBe(true);
    if (r495.ok && r495.value) expect(r495.value.locator.length).toBe(495);
    // 未知值仍拒绝（与点验的「脏值当 css」有意不同），文案逐字
    expect(normalizeAuthCriterion({ kind: 'foo', locator: '#a' })).toEqual({
      ok: false,
      code: 'bad-args',
      error: '未知的定位方式：foo',
    });
  });

  /**
   * 体检通道的两个**使用点**（`criterion` / `logoutCriterion` 各一条）：
   * 只测 `normalizeAuthCriterion` 不够 —— 顺序错的危害恰恰在 `validateAuthCheckArgs` 这条装配线上，
   * 两个字段必须都被同一条五步顺序覆盖（`electron/element-args.js` 的 :1252 / :1254）。
   */
  it('criterion 一条：先归一后判空/计长（[data-testid=" "] → emptyLocator，495 选择器形态 → 通过）', () => {
    const AUTH = { dir: 'C:/work/pw', url: 'https://example.com/a' };
    expect(validateAuthCheckArgs({ ...AUTH, criterion: { kind: 'TESTID', locator: '[data-testid=" "]' } })).toMatchObject({
      ok: false,
      error: ERR.emptyLocator,
    });
    const value = 'a'.repeat(495);
    const ok495 = validateAuthCheckArgs({ ...AUTH, criterion: { kind: 'testid', locator: `[data-testid="${value}"]` } });
    expect(ok495.ok).toBe(true);
    if (ok495.ok) expect(ok495.criterion && ok495.criterion.locator).toBe(value);
  });

  it('logoutCriterion 一条：同一条五步顺序（不许只修 criterion 漏掉它）', () => {
    const AUTH = { dir: 'C:/work/pw', url: 'https://example.com/a' };
    expect(
      validateAuthCheckArgs({ ...AUTH, logoutCriterion: { kind: 'TESTID', locator: '[data-testid=" "]' } })
    ).toMatchObject({ ok: false, error: ERR.emptyLocator });
    const value = 'a'.repeat(495);
    const ok495 = validateAuthCheckArgs({
      ...AUTH,
      logoutCriterion: { kind: 'testid', locator: `[data-testid="${value}"]` },
    });
    expect(ok495.ok).toBe(true);
    if (ok495.ok) expect(ok495.logoutCriterion && ok495.logoutCriterion.locator).toBe(value);
  });
});

describe('1.41.2 K-04：testid 形似选择器但剥不掉 → 压一条 warning（返回值不变）', () => {
  /*
   * 1.41.2（B1-b，队长裁定「收窄主进程、不放宽渲染层」）：触发面 = **剥失败** 且 **形似 `data-test-?id`**。
   * 原来主进程用 `/[[\]=]/`（含 `[`/`]`/`=` 就告警），会把合法 css 选择器 `[data-role="x"]` 也压上
   * 「testid 形似选择器但无法解析」—— 假告警 + 事实错误，见 `electron/element-args.js` 判据注释。
   */
  const LOOKALIKE: Array<[string, string]> = [
    ['多属性', '[data-testid="x"][data-role="y"]'],
    ['值含 ]', '[data-testid="a]b"]'],
    ['转义引号', '[data-testid="a\\"b"]'],
    ['无值', '[data-testid]'],
    ['前导组合', 'div[data-testid="x"]'],
    ['别名 data-test-id', '[data-test-id="user-row"]'],
  ];

  it.each(LOOKALIKE)('试跑：%s（%s）→ 一条 warning，locator 保持原串', (_label, loc) => {
    const r = trialTestId(loc);
    expect(r.items[0].locator).toBe(loc); // 返回值保持原串不变
    expect(r.warnings).toEqual([`第 1 条：${LOOKALIKE_MSG(loc)}`]); // 文案逐字（含原值）
  });

  it('文案唯一：试跑与体检两通道逐字同一句（改一个字这里就红）', () => {
    const loc = 'div[data-testid="x"]';
    expect(trialTestId(loc).warnings).toEqual([`第 1 条：${LOOKALIKE_MSG(loc)}`]);
    expect(normalizeAuthCriterion({ kind: 'testid', locator: loc })).toEqual({
      ok: true,
      value: { kind: 'testid', locator: loc },
      warnings: [LOOKALIKE_MSG(loc)],
    });
  });

  /*
   * 假告警反证（B1-b 的核心）：`[data-role="captcha"]` 是**合法 css 选择器**。
   * 它不含 `data-testid`，没有任何理由被指责「testid 形似选择器」—— 收窄前这条会红。
   */
  it('`[data-role="captcha"]` 不告警（合法 css 选择器，不是 testid 写法）', () => {
    expect(trialTestId('[data-role="captcha"]').warnings).toEqual([]);
    expect(trialTestId('[data-role="captcha"]').items[0].locator).toBe('[data-role="captcha"]');
    expect(normalizeAuthCriterion({ kind: 'testid', locator: '[data-role="captcha"]' })).toEqual({
      ok: true,
      value: { kind: 'testid', locator: '[data-role="captcha"]' },
    });
    // 其它「只有选择器记号、没在说 testid」的写法同样不告警
    for (const loc of ['[data-role="x"]', '[aria-label="captcha"]', '#id', '.cls', 'input[name=q]']) {
      expect(trialTestId(loc).warnings, `样本 ${loc} 不该告警`).toEqual([]);
    }
  });

  it('不误报：单纯属性值 / 能剥掉的选择器都不压 warning', () => {
    expect(trialTestId('captcha').warnings).toEqual([]);
    expect(trialTestId('login-btn').warnings).toEqual([]);
    expect(trialTestId('#id').warnings).toEqual([]);
    expect(trialTestId('.cls').warnings).toEqual([]);
    const wrapped = trialTestId('[data-testid="captcha"]');
    expect(wrapped.items[0].locator).toBe('captcha'); // 照旧归一
    expect(wrapped.warnings).toEqual([]); // 剥成功 → 无提示
    // 非 testid 的 kind 一条都不压（css 里方括号是正常语法）
    expect(validateTrialArgs(okArgs({ items: [{ kind: 'css', locator: 'div[data-testid="x"]' }] })).ok).toBe(true);
    const css = validateTrialArgs(okArgs({ items: [{ kind: 'css', locator: 'div[data-testid="x"]' }] }));
    if (css.ok) expect((css as { warnings?: string[] }).warnings).toEqual([]);
  });
});

/* ================================================================
 * 1.41.2 B1-b：主进程 ↔ 渲染层 **触发面 parity**（不是只锁文案）
 * ================================================================ */

/**
 * 渲染层的告警是否触发。
 *
 * 渲染层的 `testIdLookalikeWarning` 没有 export（`src/utils/codegen/**` 不在本片 inScope，
 * 不能去加导出），所以这里走它的**唯一调用点** —— `generatePageObject()` 的 warnings 通道：
 * 该通道里含「testid 形似选择器」的条目只可能来自那个函数，等价于直接调它。
 */
const rendererWarned = (locator: string): boolean => {
  const r = generatePageObject({
    className: 'TestIdWarnPage',
    baseUrl: 'https://x.example.com',
    pageName: 'testid 告警页',
    elements: [{ name: '验证码', locator, kind: 'testid', methodName: 'captcha' }],
  });
  if (!r.ok) throw new Error(r.error);
  return r.warnings.some((w) => w.includes('testid 形似选择器'));
};

/**
 * 主进程的告警是否触发 —— **直接调 `testIdLookalikeWarning`**。
 *
 * 1.41.2（B1-c）之前这条只能走调用点（`validateTrialArgs` 压出来的 warnings），
 * 因为 `electron/element-args.d.ts` 漏了这两个导出、TS 侧 import 不到；
 * 现在声明补齐了，这里改回直调，顺带把「声明真的可用」也钉住（下面还有一条全量对齐断言）。
 */
const mainWarned = (locator: string): boolean => testIdLookalikeWarning(locator) !== '';

describe('1.41.2 B1-b：两侧触发面 parity（8 组样本，空串/非空串一一对应）', () => {
  /*
   * 为什么必须锁「触发面」而不只锁文案：t3 实测发现两边**文案相同但触发面不同** ——
   * 主进程 `/[[\]=]/` 对 `[data-role="captcha"]` 告警、渲染层 `/data-test-?id/i` 不告警。
   * 只锁文案的话这种分裂会一直绿（A-09 那条债的同型）。
   */
  const SAMPLES: Array<[string, string, boolean]> = [
    ['多属性（形似）', '[data-testid="x"][data-role="y"]', true],
    ['值含 ]（形似）', '[data-testid="a]b"]', true],
    ['转义引号（形似）', '[data-testid=\'a"b\']', true],
    ['无值（形似）', '[data-testid]', true],
    ['前导 div（形似）', 'div[data-testid="x"]', true],
    ['别名 data-test-id（形似）', '[data-test-id="user-row"]', true],
    ['合法 css，只是提到 role（不形似）', '[data-role="captcha"]', false],
    ['裸属性值（不形似）', 'captcha', false],
  ];

  it('8 组样本：两侧「告警 / 不告警」逐组相等（期望值同时锁住，防两边一起错）', () => {
    expect(SAMPLES).toHaveLength(8);
    const table = SAMPLES.map(([label, loc, expectWarn]) => {
      const main = mainWarned(loc);
      const ts = rendererWarned(loc);
      // ① 两侧必须一致（parity 本体）
      expect(ts, `样本「${label}」两侧触发面不一致：主进程=${main} 渲染层=${ts}`).toBe(main);
      // ② 一致还不够：还要等于「应该告警吗」，否则两边一起错也会绿
      expect(main, `样本「${label}」的触发面与裁定不符（应为 ${expectWarn ? '告警' : '不告警'}）`).toBe(expectWarn);
      return `${label} → 主=${main ? '告警' : '—'} 渲染=${ts ? '告警' : '—'}`;
    });
    // 失败时这张表直接进输出，定位用
    expect(table).toHaveLength(8);
  });

  it('两侧对同一「形似」样本给出的整句文案逐字相等（触发面之外再钉一次文案同源）', () => {
    const loc = '[data-testid="x"][data-role="y"]';
    const r = generatePageObject({
      className: 'TestIdWarnPage',
      baseUrl: 'https://x.example.com',
      pageName: 'p',
      elements: [{ name: '验证码', locator: loc, kind: 'testid', methodName: 'captcha' }],
    });
    if (!r.ok) throw new Error(r.error);
    const tsHit = r.warnings.filter((w) => w.includes('testid 形似选择器'));
    expect(tsHit).toHaveLength(1);
    expect(tsHit[0]).toBe(LOOKALIKE_MSG(loc));
    expect(trialTestId(loc).warnings).toEqual([`第 1 条：${LOOKALIKE_MSG(loc)}`]);
  });
});

/* ================================================================
 * 1.41.2（B1-c）：声明文件 ↔ 实现导出的**对齐**（防复发）
 * ================================================================ */

/**
 * 读仓库内文件。
 *
 * 1.41.2（评审：elementArgs 的 readRepoFile 依赖 cwd）：原来用 `path.join(process.cwd(), rel)`，
 * 从**子目录**（或 vitest 以别的 root 启动）跑就 ENOENT —— 「断言绿不绿」不该取决于谁在哪个目录敲命令。
 * 现在按**本测试文件的位置**定位仓库根（`import.meta.url` → 文件目录 → 上溯三级到仓库根），
 * 与 cwd 解耦：`npx vitest run` / `cd src/utils && npx vitest run` / CI 里都是同一个根。
 * 只读源码文本，不碰 fs 写入 —— 这条断言的目的就是让「加了实现、忘了声明」当场红。
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const readRepoFile = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

/** `.js` 侧 `module.exports = { … }` 的导出名清单（`{ a, b: c }` 取对外那个名字） */
function jsExportNames(): string[] {
  const src = readRepoFile('electron/element-args.js');
  const m = /module\.exports\s*=\s*\{([\s\S]*?)\n\};/.exec(src);
  if (!m) throw new Error('electron/element-args.js 里找不到 module.exports = { … } 块');
  const body = m[1].replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const names: string[] = [];
  for (const raw of body.split(',')) {
    const s = raw.trim();
    if (!s) continue;
    const one = /^([A-Za-z_$][\w$]*)(?:\s*:\s*([A-Za-z_$][\w$]*))?$/.exec(s);
    if (one) names.push(one[2] || one[1]);
    else throw new Error(`module.exports 里有解析不了的条目：${JSON.stringify(s)}（解析器要跟着实现一起更新）`);
  }
  return names;
}

/** `.d.ts` 侧 `export declare function|const|class <name>` 的名单 */
function tsDeclareNames(): string[] {
  const src = readRepoFile('electron/element-args.d.ts');
  const names: string[] = [];
  for (const mm of src.matchAll(/export declare (?:function|const|class)\s+([A-Za-z_$][\w$]*)/g)) names.push(mm[1]);
  return names;
}

describe('1.41.2 B1-c：element-args.d.ts 与实现导出对齐（防「加了实现忘了声明」）', () => {
  /*
   * 为什么要有这条：t5 / t8 两次都改了 `electron/element-args.js` 并新增导出
   * （`TEST_ID_LOOKALIKE_MSG` / `testIdLookalikeWarning`），但那两次的 inScope 里没有 `.d.ts`，
   * 于是声明文件比实现少了两个导出 —— 渲染层想直接 import 会拿不到类型。
   * 这个 `.d.ts` 是**逐条枚举**风格（`export declare function …`），不是含糊的 `declare module`，
   * 所以「漏了」是可机械判定的。
   */
  it('本批新增的两条声明两边都在（点名的防复发断言）', () => {
    const js = jsExportNames();
    const ts = tsDeclareNames();
    for (const name of ['TEST_ID_LOOKALIKE_MSG', 'testIdLookalikeWarning']) {
      expect(js, `${name} 应在 module.exports 里`).toContain(name);
      expect(ts, `${name} 应在 element-args.d.ts 的 export declare 名单里`).toContain(name);
    }
  });

  it('全量对齐：`module.exports` 的每一个导出都有对应的 `export declare`', () => {
    const js = jsExportNames();
    const ts = new Set(tsDeclareNames());
    const missing = js.filter((n) => !ts.has(n));
    // 失败时直接列出漏项，不用回翻代码
    expect(missing, `这些导出在 element-args.d.ts 里没有声明：${JSON.stringify(missing)}`).toEqual([]);
    expect(js.length).toBeGreaterThan(60); // 防止解析器退化成空数组造成「假绿」
  });

  it('形状锁定：两条声明的签名与契约逐字一致', () => {
    const ts = readRepoFile('electron/element-args.d.ts');
    expect(ts).toContain('export declare const TEST_ID_LOOKALIKE_MSG: (loc: string) => string;');
    expect(ts).toContain('export declare function testIdLookalikeWarning(raw: unknown): string;');
  });

  it('声明可直接用：直调与文案模板都与实现一致（顺带证明 import 面可用）', () => {
    expect(typeof testIdLookalikeWarning).toBe('function');
    expect(typeof TEST_ID_LOOKALIKE_MSG).toBe('function');
    const loc = 'div[data-testid="x"]';
    expect(testIdLookalikeWarning(loc)).toBe(TEST_ID_LOOKALIKE_MSG(loc));
    expect(testIdLookalikeWarning('captcha')).toBe('');
  });
});

/* ================================================================
 * 1.41.2（评审 A-05 / R2-03）：签名层 ↔ 实现层 ↔ IPC 边界三层对齐
 * ================================================================ */

/**
 * 为什么要把「名字对齐」扩到「**返回签名**对齐」：
 *
 * 上面那组 B1-c 只能证「导出名两边都在」，证不了**返回体漏字段** ——
 * 而 A-05 正是后者：`validateTrialArgs` / `validateHitTestArgs` 的实现早就回了 `warnings`，
 * 但 `.d.ts` 的返回类型里没有它。渲染层照声明写代码时，TS 不会报错（因为字段确实"不存在"），
 * 于是 `warnings` 在编译期被当成不存在的字段，一路静默到界面。
 *
 * 三条断言各锁一层：
 *   ① 声明层：两个 `.d.ts` 的返回类型里必须有 `warnings: string[]`；
 *   ② 实现层：直调真的回了这个字段（无告警时是 `[]`，不是 undefined / 缺失）；
 *   ③ 边界层：IPC handler 的源码里必须真的把它带进回执（防「实现回了、边界又丢」）。
 */
describe('1.41.2 A-05：`.d.ts` 返回签名 + IPC 边界的 warnings（名单之外的防复发）', () => {
  it('声明层：element-args.d.ts 的 validateTrialArgs 成功分支带 warnings: string[]', () => {
    const ts = readRepoFile('electron/element-args.d.ts');
    const block = /export declare function validateTrialArgs\(input: unknown\):([\s\S]*?);\r?\n/.exec(ts);
    expect(block, 'electron/element-args.d.ts 里找不到 validateTrialArgs 的声明').not.toBeNull();
    expect(block![1]).toContain('warnings: string[]');
  });

  it('声明层：hit-args.d.ts 的 HitValidateResult 成功分支带 warnings: string[]', () => {
    const ts = readRepoFile('electron/hit-args.d.ts');
    const block = /export type HitValidateResult =([\s\S]*?);\r?\n/.exec(ts);
    expect(block, 'electron/hit-args.d.ts 里找不到 HitValidateResult 的类型声明').not.toBeNull();
    expect(block![1]).toContain('warnings: string[]');
  });

  it('实现层：validateTrialArgs 无告警时回的是 []，不是 undefined / 缺失', () => {
    const r = validateTrialArgs(okArgs({ items: [{ kind: 'css', locator: '#a' }] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect('warnings' in r).toBe(true);
    expect(Array.isArray(r.warnings)).toBe(true);
    expect(r.warnings).toEqual([]);
    // 形似 testid 时有且只有一条，且是「第 N 条：…」的同一口径
    const w = validateTrialArgs(okArgs({ items: [{ kind: 'testid', locator: 'div[data-testid="x"]' }] }));
    if (!w.ok) throw new Error('形似 testid 不该被拒绝');
    expect(w.warnings).toHaveLength(1);
    expect(w.warnings[0]).toContain('testid 形似选择器');
  });

  it('边界层（ipc-element.js）：试跑与体检两个通道都把 warnings 带进回执', () => {
    const src = readRepoFile('electron/ipc-element.js');
    // 有归一器（固定字段名 / 固定空数组口径）
    expect(src).toMatch(/function warningsOf\(/);
    // 试跑通道：从校验层取，并出现在回执里
    expect(src).toContain('warningsOf(v.warnings)');
    expect(src).toMatch(/warnings,\s*\n\s*\.\.\.legacyFields/);
    // 体检通道：criterion 归一过程中被吞的那条要补齐
    expect(src).toContain('criterionWarningsOf');
  });

  it('边界层（hit-session.js）：三个 op 的回执都带 warnings（无告警是 []）', () => {
    const src = readRepoFile('electron/hit-session.js');
    expect(src).toMatch(/function warningsOf\(/);
    expect(src).toContain('warningsOf(v.warnings)');
    // 失败回执也带（浏览器都没起来时用户更需要知道定位器本身有问题）
    expect(src).toMatch(/function fail\(error, code, warnings\)/);
    expect(src).toMatch(/return fail\(ready\.error, ready\.code, warnings\)/);
    // 成功回执（verify / status / stop）带
    // 1.43.0：verify 的回执多了一个 `highlighted`（这次画了几个高亮框），warnings 仍在**同一行末尾**
    // —— 断言只要求「这几个键按序出现且以 warnings 收尾」，不锁中间的字段数量。
    expect(src).toMatch(/op: 'verify', hit, session: status\(\), (?:highlighted: [^,]+, )?warnings/);
    expect(src).toMatch(/op: 'status', session: status\(\), warnings/);
  });

  it('口径一致：两处 warnings 归一器行为相同（都是「只要非空字符串」）', () => {
    // 静态读两份源码的归一器，确认它们不是各自长出来的两套口径
    const a = readRepoFile('electron/ipc-element.js');
    const b = readRepoFile('electron/hit-session.js');
    const body = (src: string) => {
      const m = /function warningsOf\(list\) \{([\s\S]*?)\n\}/.exec(src);
      if (!m) throw new Error('找不到 warningsOf 实现');
      return m[1].replace(/\s+/g, ' ').trim();
    };
    expect(body(a)).toBe(body(b));
  });
});
