/**
 * 1.41.0（F1）· testid 归一：值写法与选择器写法两种都吃。
 *
 * 为什么单独立一个文件：这条缺陷**三处同病**（生成器 / 试跑 / 点验），
 * 修法是「TS 一份 + CJS 一份 + parity 断言」，而它跨了 `src/` 与 `electron/`。
 * 塞进既有 `codegenPageObject.test.ts` 会让那个文件的职责（golden 与结构）变浑。
 *
 * 真机缺陷原文（docs/证据-元素库-probe/pom-output.md）：
 *   用户按 CSS 直觉在元素库填 `[data-testid="captcha"]`
 *   → 生成 `page.getByTestId("[data-testid=\"captcha\"]")`
 *   → 编译得过、运行期 0 命中。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { TEST_ID_SELECTOR_SOURCE, generatePageObject, normalizeTestId } from '../pageobject';
import { buildTrialScript, normalizeTestId as cjsNormalizeTestId } from '../../../../electron/element-args.js';

/**
 * 1.41.2（R2-13）：源文本读取一律**按本文件位置**定位仓库根，不用 `process.cwd()`。
 *
 * 原来 `path.join(process.cwd(), rel)` 只在「vitest 从仓库根跑」时成立；
 * 从子目录或 IDE 单文件跑会抛 `ENOENT`，报错指向测试自身而不是被测代码 ——
 * 诊断成本全落在最不需要花时间的地方。`elementArgs.test.ts` 已按同一形状改过，这里对齐。
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const readSrc = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

describe('normalizeTestId：两种写法都剥成值', () => {
  it('值写法原样（trim）返回', () => {
    expect(normalizeTestId('captcha')).toBe('captcha');
    expect(normalizeTestId('  login-form  ')).toBe('login-form');
    expect(normalizeTestId('a.b:c')).toBe('a.b:c');
  });

  it('选择器写法剥出值（双引号 / 单引号 / 无引号 / 内部空格）', () => {
    expect(normalizeTestId('[data-testid="captcha"]')).toBe('captcha');
    expect(normalizeTestId("[data-testid='captcha']")).toBe('captcha');
    expect(normalizeTestId('[data-testid=captcha]')).toBe('captcha');
    expect(normalizeTestId('[ data-testid = "captcha" ]')).toBe('captcha');
    /*
     * 1.41.1（评审 K-03）：`data-test-id` 这种**别名写法必须原样返回，不许剥**。
     *
     * 原来这里断言剥成 `user-row`，但下游（生成器 / 试跑 / 点验）一律走 `getByTestId`
     * 或 `byAttr('data-testid', ...)` —— 查的都是 `data-testid` 属性。
     * 剥出来只会得到一个查不到的属性值：**归一了但没用，还让用户以为「这种写法也吃」**。
     * 现在的口径：只认 `data-testid`；别名写法由 `validatePage` 在保存时拦下并提示改用 css。
     */
    expect(normalizeTestId('[data-test-id="user-row"]')).toBe('[data-test-id="user-row"]');
  });

  it('不是 testid 选择器的串一律不动（不许乱剥）', () => {
    expect(normalizeTestId('[data-role="captcha"]')).toBe('[data-role="captcha"]');
    expect(normalizeTestId('#captcha')).toBe('#captcha');
    expect(normalizeTestId('.captcha')).toBe('.captcha');
    // 带前导其它选择器 → 不是「整串就是一个 testid 选择器」，不剥
    expect(normalizeTestId('div[data-testid="captcha"]')).toBe('div[data-testid="captcha"]');
  });

  it('脏值绝不抛（undefined / null / 数字 / 对象）', () => {
    expect(normalizeTestId(undefined)).toBe('');
    expect(normalizeTestId(null)).toBe('');
    expect(normalizeTestId(123)).toBe('123');
    expect(typeof normalizeTestId({})).toBe('string');
  });
});

describe('parity：TS 生成器与 CJS 主进程同一份语义', () => {  /*
   * 为什么不把两边合成一个模块：试跑脚本跑在**子进程**里，主进程的 TS 模块 require 不到。
   * 本仓对这个问题的既有做法是「两份实现 + parity 单测锁死」（见 hit-args.js:54 的
   * POM_LOCATOR_KINDS 说明）。这条断言就是那道门：任何一边改了语义，这里立刻红。
   */
  const SAMPLES = [
    'captcha',
    '  spaced  ',
    '[data-testid="captcha"]',
    "[data-testid='captcha']",
    '[data-testid=captcha]',
    '[ data-testid = "captcha" ]',
    '[data-test-id="user-row"]',
    '[data-role="captcha"]',
    'div[data-testid="captcha"]',
    '',
    '   ',
    /* ---- 1.41.2（A-09 剩余）：4 组边界样本，11 → 15 ---- */
    '[data-TestId="captcha"]',        // ① 属性名大小写（正则带 /i）
    '[data-testid=\t\n"captcha"]',    // ② 制表符 / 换行（\s* 必须都吃）
    '[data-testid="cap tcha"]',       // ③ 值内含空格（不许被空白规则吃掉）
    'captcha   ',                     // ④ 尾随空格（trim 后相等）
  ];

  it('15 组输入两边逐字相同', () => {
    expect(SAMPLES).toHaveLength(15);
    for (const s of SAMPLES) {
      expect({ input: s, ts: normalizeTestId(s) }).toEqual({ input: s, ts: cjsNormalizeTestId(s) });
    }
  });

  it('CJS 侧也导出同一个函数名（防止只改一处、另一边悄悄缺）', () => {
    expect(typeof cjsNormalizeTestId).toBe('function');
  });

  /*
   * 1.41.1（评审架构）：上面的样本断言只锁「这 11 组输入输出一致」，
   * 如果两边把正则**同时**改错（比如一起把 `data-testid` 写成 `datatestid`），
   * 样本断言仍会全绿。所以这里再锁一层：两边的**正则源串逐字相同**。
   *
   * 只读源码文本、不执行——两个文件都是纯文本正则定义，可机械比对。
   */
  it('正则源串逐字相同（漂移门：两边同时改错也要红）', () => {
    const pick = (text: string, file: string) => {
      const m = /const TEST_ID_SELECTOR_RE = (\/.*?\/[a-z]*);/.exec(text);
      if (!m) throw new Error(`${file} 里找不到 TEST_ID_SELECTOR_RE 的定义`);
      return m[1];
    };
    /*
     * 1.41.2（A-09）：渲染层这边**不再读源码**，直接用 `pageobject.ts` 导出的
     * `TEST_ID_SELECTOR_SOURCE`（契约 D3-7 的定值就是这个导出）。
     * 以前靠 `readFileSync` 抓源串，效果等价但属未登记的实现偏离 ——
     * 读者按契约找这个导出会找不到。CJS 侧仍在 `electron/`（本任务不改），只能读源文本。
     */
    const tsSrc = `/${TEST_ID_SELECTOR_SOURCE}/i`;
    const jsSrc = pick(readSrc('electron/element-args.js'), 'element-args.js');
    expect(jsSrc).toBe(tsSrc);
    // 顺带把语义也钉住：只认 data-testid，不吃 data-test-id 别名（K-03）
    expect(tsSrc).toContain('data-testid');
    expect(tsSrc).not.toContain('data-test-?id');
  });
});

describe('生成物：两种填法产出同一个表达式', () => {
  const gen = (locator: string) => {
    const r = generatePageObject({
      className: 'TestIdPage',
      baseUrl: 'https://x.example.com',
      pageName: 'testid 页',
      elements: [{ name: '验证码', locator, kind: 'testid', methodName: 'captcha' }],
    });
    if (!r.ok) throw new Error(r.error);
    return r.files[0].content;
  };

  it('填值 → getByTestId("captcha")', () => {
    expect(gen('captcha')).toContain('return page.getByTestId("captcha");');
  });

  it('填选择器 → 同一个 getByTestId("captcha")（不再把整条选择器当值）', () => {
    const src = gen('[data-testid="captcha"]');
    // 注释行保留用户原始写法（那是给人看的溯源信息），**表达式行**必须是值
    const expr = src.split('\n').find((l) => l.includes('return page.getByTestId'));
    expect(expr).toBeDefined();
    expect(expr).toContain('getByTestId("captcha")');
    expect(expr).not.toContain('[data-testid=');
  });

  it('两种填法的生成物**逐字相同**（除注释里的原始定位器一行）', () => {
    const strip = (s: string) => s.split('\n').filter((l) => !l.includes('/** 元素：')).join('\n');
    expect(strip(gen('[data-testid="captcha"]'))).toBe(strip(gen('captcha')));
  });
});

describe('试跑脚本：testid 在进 payload 前就已归一', () => {
  /*
   * 判据落点选 payload 而不是「脚本里有归一函数」：脚本是字符串模板，
   * 里面多一份实现就等于多一处漂移源（1.40 的 ADR-6 已经为登录判据踩过这个坑）。
   */
  it('payload 里的 items[0].locator 是 captcha（不是选择器）', () => {
    const text = buildTrialScript({
      url: 'https://example.com/login',
      items: [{ name: '验证码', kind: 'testid', locator: '[data-testid="captcha"]' }],
    });
    expect(text).toContain('"locator": "captcha"');
    expect(text).not.toContain('data-testid=\\"captcha\\"');
  });

  it('非 testid 的 kind 原样进 payload（不许顺手改别的）', () => {
    const text = buildTrialScript({
      url: 'https://example.com/login',
      items: [{ name: '账号', kind: 'css', locator: '[data-testid="captcha"]' }],
    });
    expect(text).toContain('[data-testid=\\"captcha\\"]');
  });
});

/* ================================================================
   1.41.2（K-04）：生成侧「形似选择器但剥不掉」告警
   ================================================================ */

/** 生成一页只有这一条 testid 元素的产物，返回 warnings */
function testIdWarnings(locator: string): string[] {
  const r = generatePageObject({
    className: 'TestIdWarnPage',
    baseUrl: 'https://x.example.com',
    pageName: 'testid 告警页',
    elements: [{ name: '验证码', locator, kind: 'testid', methodName: 'captcha' }],
  });
  if (!r.ok) throw new Error(r.error);
  return r.warnings;
}

describe('K-04：剥不掉且形似选择器 → 压一条告警，不改写原值', () => {
  /*
   * 触发条件（t1 契约 D3-6 + 队长纠偏）：**剥失败** 且 `/data-test-?id/i.test(raw)`。
   * 这条面只剩下「老库数据 / 库外调用 / 粘贴导入」——保存路径已被 `validatePage` 拦下。
   */
  const LOOKALIKE = [
    '[data-testid="x"][data-role="y"]',   // ① 多属性
    '[data-testid="a]b"]',                // ② 值含 ]
    "[data-testid='a\"b']",               // ③ 转义引号
    '[data-testid]',                      // ④ 无值
    'div[data-testid="x"]',               // ⑤ 前导组合
    '[data-test-id="user-row"]',          // ⑥ 别名写法
  ];

  for (const raw of LOOKALIKE) {
    it(`「${raw}」→ 压一条含原值的告警，且表达式仍是原串`, () => {
      const warnings = testIdWarnings(raw);
      const hit = warnings.filter((w) => w.includes('形似选择器'));
      expect(hit).toHaveLength(1);
      // 不改写：原值必须逐字出现在告警里
      expect(hit[0]).toContain(raw);
      // 表达式也不许被静默改写（K-04 只提示）
      const r = generatePageObject({
        className: 'TestIdWarnPage',
        baseUrl: 'https://x.example.com',
        pageName: 'p',
        elements: [{ name: '验证码', locator: raw, kind: 'testid', methodName: 'captcha' }],
      });
      if (!r.ok) throw new Error(r.error);
      expect(r.files[0].content).toContain('getByTestId(');
    });
  }

  it('[data-role="x"] 不告警（不形似 data-testid）', () => {
    // 渲染层触发面按队长口径：必须形似 data-test-id
    expect(testIdWarnings('[data-role="x"]').filter((w) => w.includes('形似选择器'))).toHaveLength(0);
  });

  it('裸值 captcha / #captcha / .captcha 都不告警（不误报）', () => {
    for (const raw of ['captcha', '#captcha', '.captcha', 'login-btn']) {
      expect(testIdWarnings(raw).filter((w) => w.includes('形似选择器'))).toHaveLength(0);
    }
  });

  it('剥成功的 [data-testid="captcha"] 不告警（已经没问题了）', () => {
    expect(testIdWarnings('[data-testid="captcha"]').filter((w) => w.includes('形似选择器'))).toHaveLength(0);
  });
});

describe('K-04 文案逐字 parity：渲染层与主进程同源（A-09 的债同型）', () => {
  /*
   * 为什么不能各自锁自己的文案：两边**同时**把尾句改错时，各锁各的断言仍会全绿 ——
   * 这正是 A-09 那条债的形态（见上方「正则源串逐字相同」的注释）。
   *
   * 做法照 A-09：**读 CJS 源文本**取 `TEST_ID_LOOKALIKE_MSG` 的函数体模板，
   * 再与渲染层对同样本产出的告警做逐字比对。
   */
  /* 读取基准已提到文件顶部（R2-13：不依赖 process.cwd()），这里直接用 `readSrc`。 */

  /** 从 CJS 源里取 `TEST_ID_LOOKALIKE_MSG` 的模板串（`${loc}` 换成样本值） */
  function cjsLookalikeMsg(): string {
    const src = readSrc('electron/element-args.js');
    const m = /const TEST_ID_LOOKALIKE_MSG = \(loc\) =>\s*\n?\s*`([^`]+)`;/.exec(src);
    if (!m) throw new Error('element-args.js 里找不到 TEST_ID_LOOKALIKE_MSG 的模板');
    return m[1];
  }

  it('模板形状一致：以同一句开头、以同一条尾句结束', () => {
    const tpl = cjsLookalikeMsg();
    // 用样本把 `${loc}` 还原成实参
    const loc = '[data-testid="x"][data-role="y"]';
    const expected = tpl.replace('${loc}', loc);
    expect(expected).toBe(
      'testid 形似选择器但无法解析，已按属性值处理：[data-testid="x"][data-role="y"]（请只填属性值，如 captcha；这种写法可能 0 命中）',
    );
  });

  it('渲染层对同样本产出的告警与 CJS 模板逐字相等', () => {
    const tpl = cjsLookalikeMsg();
    let checked = 0;
    for (const loc of [
      '[data-testid="x"][data-role="y"]',
      '[data-testid="a]b"]',
      "[data-testid='a\"b']",
      '[data-testid]',
      'div[data-testid="x"]',
      '[data-test-id="user-row"]',
    ]) {
      const expected = tpl.replace('${loc}', loc);
      const hit = testIdWarnings(loc).filter((w) => w.includes('形似选择器'));
      expect(hit, `样本 ${loc} 应恰好 1 条`).toHaveLength(1);
      // 逐字相等 —— 尾句写不同就红
      expect(hit[0]).toBe(expected);
      checked += 1;
    }
    expect(checked).toBe(6);
  });

  it('渲染层源码里也含同一条尾句（防「只对样本、模板已漂」）', () => {
    const ts = readSrc('src/utils/codegen/pageobject.ts');
    const tpl = cjsLookalikeMsg();
    // 取模板的文案主体（去掉 ${loc} 占位）与固定尾句，都必须出现在 TS 侧
    const tail = tpl.slice(tpl.indexOf('（请只填属性值'));
    expect(ts).toContain(tail);
    expect(ts).toContain('testid 形似选择器但无法解析，已按属性值处理：');
  });
});
