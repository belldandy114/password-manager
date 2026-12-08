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

import { generatePageObject, normalizeTestId } from '../pageobject';
import { buildTrialScript, normalizeTestId as cjsNormalizeTestId } from '../../../../electron/element-args.js';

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
  ];

  it('11 组输入两边逐字相同', () => {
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
    const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
    const pick = (text: string, file: string) => {
      const m = /const TEST_ID_SELECTOR_RE = (\/.*?\/[a-z]*);/.exec(text);
      if (!m) throw new Error(`${file} 里找不到 TEST_ID_SELECTOR_RE 的定义`);
      return m[1];
    };
    const tsSrc = pick(read('src/utils/codegen/pageobject.ts'), 'pageobject.ts');
    const jsSrc = pick(read('electron/element-args.js'), 'element-args.js');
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
