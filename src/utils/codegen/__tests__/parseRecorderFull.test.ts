/**
 * 1.37.0（B9 / [E3]）：`parseRecorderFull` —— 步骤序列解析（契约 §5.3 / §5.4 / §5.6 / §5.8）。
 *
 * 与既有 `elementPaste.test.ts` **分开一个文件**：那一文件的 `parseRecorder` 五条用例一条不许改
 * （契约 §9.1「既有单测一条不改」），新行为只在这里锁。
 *
 * 锁六件事：
 * 1. `parseRecorder(text)` 与 `parseRecorderFull(text).candidates` **逐条深相等**（转调不许改行为）；
 * 2. 白名单只有 navigate / click / fill，`change` 一律映射成 `fill`；
 * 3. `keydown` / `select` / `assert` / 白名单外 **只产 skip**，且文案逐字；`select` 不许编 `selectedIndex`；
 * 4. 不变量：非空 candidateKey 的步骤数 === candidates.length；同一条步骤不既产候选又 skip；
 * 5. **探针口令 0 命中**：`JSON.stringify(parseRecorderFull(...))` 不含输入值原文，且含 `valueRef`；
 * 6. `navigate` 的 url 已脱敏（白名单外 query 值 `<redacted>`、`#` 段丢弃、`user:pass@` 不见）。
 */
import { describe, it, expect } from 'vitest';

import { parseRecorder, parseRecorderFull, SKIP_NO_URL } from '../elementPaste';
import { POM_LOCATOR_KINDS } from '../pageobject';
import {
  UI_STEP_LOCATOR_KINDS, isUiStepLocatorKind, checkParseInvariants,
  type UiStepLocatorKind,
} from '../recorderSteps';

/** 探针：唯一可检索的「用户输入值」，执行期构造 */
const PROBE = 'Pw_AC5_9x!QZ';

/** QA（§9.2 E3 数据面）用的那一段：1 navigation + 3 click + 1 change + 1 keydown */
const SAMPLE = JSON.stringify({
  title: '登录流程',
  steps: [
    { type: 'navigation', url: 'https://user:pass@a.example.com/login?token=SECRET&page=2#access_token=zzz', title: '打开登录页' },
    { type: 'click', selectors: [['#account']], title: '账号框' },
    { type: 'click', selectors: [['#submit']], title: '提交按钮' },
    { type: 'doubleClick', selectors: [['role/button[name="登录"]']], title: '登录' },
    { type: 'change', selectors: [['#password']], title: '密码', value: PROBE },
    { type: 'keydown', selectors: [['#password']], title: '密码框', key: 'Enter' },
  ],
});

describe('parseRecorderFull：candidates 与 parseRecorder 逐条深相等（转调零破坏）', () => {
  it('同一段 Recorder JSON → 两种调用拿到同一份候选', () => {
    expect(parseRecorderFull(SAMPLE).candidates).toEqual(parseRecorder(SAMPLE));
  });

  /*
   * t25 / R14：把「转调带来的唯一行为差」钉住，别让它变成口头传说。
   *
   * 1.36 的 `parseRecorder` 自带循环，**对任何带 selectors 的步骤都产候选**（不看 type）；
   * 1.37 起它转调 `parseRecorderFull`，而后者按 §5.4 的白名单只认 click/doubleClick/change ——
   * 于是「白名单外但带 selectors 的步骤」（如 hover）**不再产候选**（只进 skippedSteps）。
   * 这既是契约要求（不变量 1：同一条步骤不许既产候选又进 skip），也意味着
   * 「parseRecorder 一字未改」这句话**不成立**：签名未变、白名单内行为等价，白名单外行为已收紧。
   */
  it('转调带来的行为差（写死）：hover 带 selectors → 不产候选、只进 skip（1.36 会产候选）', () => {
    const text = JSON.stringify({ steps: [{ type: 'hover', selectors: [['#menu']], title: '菜单' }] });
    const r = parseRecorderFull(text);
    expect(r.candidates).toEqual([]);            // 旧实现这里会有一条
    expect(parseRecorder(text)).toEqual([]);     // 转调后同样为空（两处一致）
    expect(r.skippedSteps).toHaveLength(1);
    expect(r.skippedSteps[0].type).toBe('hover');
    expect(r.skippedSteps[0].elementSide).toBe(false);
  });

  it('认不出来（不是 JSON / 没有 steps）→ 三个空数组，不抛', () => {
    for (const bad of ['not json', '{}', '{"steps":[]}', '']) {
      expect(parseRecorderFull(bad)).toEqual({ candidates: [], steps: [], skippedSteps: [] });
    }
  });
});

describe('§5.4 白名单：navigate / click / fill，其余只报告 skip', () => {
  it('1 navigation + 3 click + 1 change → 4 个候选 + 5 条步骤（navigate 不占候选）', () => {
    const r = parseRecorderFull(SAMPLE);
    expect(r.candidates).toHaveLength(4);
    expect(r.steps).toHaveLength(5);
    expect(r.steps.map((s) => s.action)).toEqual(['navigate', 'click', 'click', 'click', 'fill']);
    // navigate 不占 candidateKey（空串）；其余与候选下标一一对应
    expect(r.steps[0].candidateKey).toBe('');
    expect(r.steps.slice(1).map((s) => s.candidateKey)).toEqual(['0', '1', '2', '3']);
  });

  it('keydown 只进 skippedSteps，文案逐字，**不产出 press**', () => {
    const r = parseRecorderFull(SAMPLE);
    expect(r.steps.some((s) => (s.action as string) === 'press')).toBe(false);
    const skip = r.skippedSteps.find((s) => s.type === 'keydown');
    expect(skip).toBeTruthy();
    expect(skip!.index).toBe(5);
    expect(skip!.reason).toBe('按键步骤（keydown）本版不入库：UiStep 没有按键字段');
  });

  it('select / assert / hover 一律 skip，理由带原类型（不编 selectedIndex）', () => {
    const text = JSON.stringify({
      steps: [
        { type: 'change', selectors: [['#province']], title: '省', value: '浙江' },
        { type: 'select', selectors: [['#city']], title: '市' },
        { type: 'assert', title: '断言标题', selectors: [['#h1']] },
        { type: 'hover', selectors: [['#menu']], title: '菜单' },
      ],
    });
    const r = parseRecorderFull(text);
    // change → fill（不编 select）；其余三条全是 skip
    expect(r.steps).toHaveLength(1);
    expect(r.steps[0].action).toBe('fill');
    expect(r.steps[0].valueMeta).toEqual({ redacted: true, length: 2 });
    expect(JSON.stringify(r.steps)).not.toContain('selectedIndex');

    const types = r.skippedSteps.map((s) => s.type);
    expect(types).toEqual(['select', 'assert', 'hover']);
    for (const s of r.skippedSteps) {
      expect(s.reason).toBe(`未支持的步骤类型：${s.type}（本版只入库 navigate / click / fill）`);
    }

    /*
     * D2 的另一半（与「UiStep 类型含 assert 键」不矛盾）：**类型里有这个键，产出侧不造这种步**。
     * Q5 裁决 v1 只入库 navigate / click / fill —— 给 assert 造一条空步骤就是编假数据。
     * 运行时断言走 `String(action)`：草稿的 action 联合类型里本来就没有 'assert'，
     * 直接写 `=== 'assert'` 会被 tsc 判成「无重叠比较」——那正好也是这条判据的静态证据。
     */
    expect(r.steps.map((s) => String(s.action))).not.toContain('assert');
    expect(r.steps.some((s) => 'assert' in s)).toBe(false);
    expect(r.skippedSteps.find((s) => s.type === 'assert')!.elementSide).toBe(false);
  });

  it('白名单内但 selectors 为空 → 只 skip，不产候选（不许既产又 skip）', () => {
    const r = parseRecorderFull(JSON.stringify({
      steps: [{ type: 'click', title: '没有定位器' }, { type: 'click', selectors: [] }],
    }));
    expect(r.candidates).toHaveLength(0);
    expect(r.steps).toHaveLength(0);
    expect(r.skippedSteps).toHaveLength(2);
    expect(r.skippedSteps[0].reason).toBe('这条步骤没有定位器（selectors 为空），无法关联元素');
  });

  it('不变量：非空 candidateKey 的步骤数 === candidates.length', () => {
    const r = parseRecorderFull(SAMPLE);
    const keyed = r.steps.filter((s) => s.candidateKey !== '');
    expect(keyed).toHaveLength(r.candidates.length);
    expect(keyed.map((s) => s.candidateKey)).toEqual(r.candidates.map((_, i) => String(i)));
  });
});

describe('§5.6 值脱敏：明文永不出现，只留长度 + 环境变量名', () => {
  it('探针口令在 JSON.stringify(parseRecorderFull(...)) 里 0 命中', () => {
    const r = parseRecorderFull(SAMPLE);
    const json = JSON.stringify(r);
    expect(json).not.toContain(PROBE);
    // 连片段都不许（长度 3 的前缀）
    expect(json).not.toContain(PROBE.slice(0, 3));
    // 标题是纯中文 → 按契约 §5.6 的规则回落到 VALUE（不做拼音转换，零新依赖）
    expect(json).toContain('"valueRef":"FILL_CSS_1"');
    expect(json).toContain(`"length":${PROBE.length}`);
  });

  it('t30 / S-12：变量名由 kind + 序号派生（不再吃标题），两条 fill 不重名', () => {
    const r = parseRecorderFull(JSON.stringify({
      steps: [
        { type: 'change', selectors: [['#a']], title: 'Password field', value: 'x' },
        { type: 'change', selectors: [['#b']], title: 'Password field', value: 'yy' },
      ],
    }));
    expect(r.steps.map((s) => s.valueRef)).toEqual(['FILL_CSS_1', 'FILL_CSS_2']);
    // 标题里的文字（'Password field'）**不得**进入 ref
    expect(JSON.stringify(r.steps.map((s) => s.valueRef))).not.toContain('PASSWORD');
    expect(JSON.stringify(r)).not.toContain('"x"');
    expect(JSON.stringify(r)).not.toContain('"yy"');
  });

  it('t30 / S-12 端到端：标题里塞值也不进 valueRef（值通道零泄漏）', () => {
    const r = parseRecorderFull(JSON.stringify({
      steps: [{ type: 'change', selectors: [['#password']], title: 'Pw_AC5_9x!QZ', value: 'Pw_AC5_9x!QZ' }],
    }));
    /*
     * 界线说明（别把断言写宽）：`title` 是**用户自己的元素标签**，它会（照 1.36 的既有口径）成为
     * `candidates[].name` —— 那是用户填的标签文本，不是被录的值。契约不变量 3 约束的是**值通道**：
     * `valueMeta` / `valueRef` / 落库步骤里不许出现值原文。所以下面只断言值通道。
     */
    expect(r.steps[0].valueRef).toBe('FILL_CSS_1');
    expect(JSON.stringify(r.steps)).not.toContain('Pw_AC5');           // 值通道（valueMeta/valueRef/note）
    expect(JSON.stringify(r.steps.map((s) => s.valueRef))).not.toContain('PW_AC5');
    // 值本身仍然只留长度
    expect(r.steps[0].valueMeta).toEqual({ redacted: true, length: 12 });
  });

  it('空串值也算合法长度（length:0 不是「没算」）', () => {
    const r = parseRecorderFull(JSON.stringify({
      steps: [{ type: 'change', selectors: [['#note']], title: 'note', value: '' }],
    }));
    expect(r.steps[0].valueMeta).toEqual({ redacted: true, length: 0 });
  });

  it('navigate 的 url 已脱敏：白名单外 query 消失、# 段整段丢、user:pass@ 不见', () => {
    const r = parseRecorderFull(SAMPLE);
    const nav = r.steps[0];
    expect(nav.action).toBe('navigate');
    expect(nav.url).toBe('https://a.example.com/login?page=2');
    expect(JSON.stringify(r)).not.toContain('SECRET');
    expect(JSON.stringify(r)).not.toContain('access_token');
    expect(JSON.stringify(r)).not.toContain('pass@');
  });

  it('navigation 没有可用地址 → skip（不写一条空 url 的步骤），reason 与 SKIP_NO_URL 逐字相等', () => {
    const r = parseRecorderFull(JSON.stringify({
      steps: [
        { type: 'navigation', url: 'file:///etc/passwd' },
        { type: 'navigation', url: 'https://u:p@a.example.com/x' }, // 脱敏后非空 → 正常入库
      ],
    }));
    expect(r.steps).toHaveLength(1);
    expect(r.steps[0].action).toBe('navigate');
    expect(r.skippedSteps).toHaveLength(1);
    expect(r.skippedSteps[0].reason).toBe(SKIP_NO_URL);
    expect(SKIP_NO_URL).toBe('这条步骤没有可用的 http/https 地址，无法作为打开页面的步骤');
    expect(r.skippedSteps[0].elementSide).toBe(false);
  });

  /* ============================================================
     t30 / R17：`value` 不是字符串时的长度不许是假长度
     ============================================================ */
  it('R17：对象 / 数组值不换算成 `[object Object]` 的长度，按 0 记并标注', () => {
    const r = parseRecorderFull(JSON.stringify({
      steps: [
        { type: 'change', selectors: [['#a']], title: 'A', value: { a: 1, b: 2 } },
        { type: 'change', selectors: [['#b']], title: 'B', value: [1, 2, 3] },
      ],
    }));
    expect(r.steps.map((s) => s.valueMeta!.length)).toEqual([0, 0]);
    expect(r.steps[0].valueMeta!.length).not.toBe('[object Object]'.length); // 15 是旧实现的假长度
    expect(String(r.steps[0].note)).toContain('长度按 0 记');
  });

  it('R17：字符串 / 数字 / 布尔按真实值算长度；null / 缺省是 0', () => {
    const r = parseRecorderFull(JSON.stringify({
      steps: [
        { type: 'change', selectors: [['#a']], title: 'A', value: 'abcde' },
        { type: 'change', selectors: [['#b']], title: 'B', value: 12345 },
        { type: 'change', selectors: [['#c']], title: 'C', value: true },
        { type: 'change', selectors: [['#d']], title: 'D', value: null },
        { type: 'change', selectors: [['#e']], title: 'E' },
      ],
    }));
    expect(r.steps.map((s) => s.valueMeta!.length)).toEqual([5, 5, 4, 0, 0]);
    // 合法的量测不该带「量不出来」的标注
    expect(String(r.steps[0].note)).not.toContain('长度按 0 记');
  });

  /* ============================================================
     t30 / R18：`type` 缺失时的 skip 文案不许出现空插值
     ============================================================ */
  it('R18：type 缺失（非对象步骤）→ 文案把话说完整，不出现「类型：（」这种空槽', () => {
    const r = parseRecorderFull(JSON.stringify({ steps: [null, {}, 'not-an-object'] }));
    expect(r.skippedSteps).toHaveLength(3);
    for (const s of r.skippedSteps) {
      expect(s.reason).not.toMatch(/类型：\s*（/);
      expect(s.reason).toContain('(未声明 type)');
      expect(s.reason).toBe('未支持的步骤类型：(未声明 type)（本版只入库 navigate / click / fill）');
    }
  });

  it('R18：有 type 时仍是逐字模板（占位词只在缺失时出现）', () => {
    const r = parseRecorderFull(JSON.stringify({ steps: [{ type: 'scroll' }] }));
    expect(r.skippedSteps[0].reason).toBe('未支持的步骤类型：scroll（本版只入库 navigate / click / fill）');
  });
});

/* ================================================================
   §5.2.1 / §5.8-2a：locator.kind 的合法值集合（11 值，前 10 与真源同序）
   ================================================================ */
describe('UiStepLocatorKind：10 个元素定位值 ∪ {url}，前 10 项与 POM_LOCATOR_KINDS 逐项同序', () => {
  it('11 值，前 10 项逐项等于真源、第 11 项是 url', () => {
    expect(UI_STEP_LOCATOR_KINDS).toHaveLength(11);
    expect(UI_STEP_LOCATOR_KINDS.slice(0, 10)).toEqual(POM_LOCATOR_KINDS.map((k) => k.id));
    expect(UI_STEP_LOCATOR_KINDS[10]).toBe('url');
    // 前 10 项必须是**同一份真源**，不是另写的数组（§5.8-2a 的证伪形态）
    expect(UI_STEP_LOCATOR_KINDS.slice(0, 10)).toEqual([...POM_LOCATOR_KINDS.map((k) => k.id)]);
  });

  it('类型级穷举：11 个键缺一个/多一个都编不过（不用 @ts-expect-error）', () => {
    const exhaustive: Record<UiStepLocatorKind, true> = {
      css: true, xpath: true, text: true, role: true, pw: true,
      label: true, placeholder: true, alttext: true, title: true, testid: true,
      url: true,
    };
    expect(Object.keys(exhaustive)).toHaveLength(11);
  });

  it('运行时判定：11 个合法值全 true，大小写/空白/未收录值 false', () => {
    for (const k of UI_STEP_LOCATOR_KINDS) expect(isUiStepLocatorKind(k)).toBe(true);
    expect(isUiStepLocatorKind('nope')).toBe(false);
    expect(isUiStepLocatorKind('')).toBe(false);
    expect(isUiStepLocatorKind('URL')).toBe(false);
  });
});

/* ================================================================
   §5.3 不变量 1 / 2（v6：不变量 2 拆成两条并列等式）
   ================================================================ */

/** SAMPLE 的**输入侧**步骤数组（`checkParseInvariants` 要它，因为 2② 的左端从输入按 type 数） */
const sampleInputSteps = (): unknown[] => (JSON.parse(SAMPLE) as { steps: unknown[] }).steps;

describe('不变量 1（可判定）：steps.sourceIndex 与 skippedSteps.index 不交、且覆盖输入下标全集', () => {
  it('6 条输入（1 navigation + 3 click + 1 change + 1 keydown）→ 交集空、并集 {0..5}', () => {
    const r = parseRecorderFull(SAMPLE);
    const stepIdx = r.steps.map((s) => s.sourceIndex);
    const skipIdx = r.skippedSteps.map((s) => s.index);

    expect(stepIdx.filter((i) => skipIdx.includes(i))).toEqual([]);       // 交集 = ∅
    expect([...stepIdx, ...skipIdx].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]); // 并集 = 全集
    expect(new Set(stepIdx).size).toBe(stepIdx.length);                   // 同侧不重复
    expect(new Set(skipIdx).size).toBe(skipIdx.length);

    const report = checkParseInvariants(r, sampleInputSteps());
    expect(report.overlap).toEqual([]);
    expect(report.missing).toEqual([]);
    expect(report.complete).toBe(true);
  });

  it('证伪形态①：某条既产 step 又进 skip → overlap 非空', () => {
    const r = parseRecorderFull(SAMPLE);
    const forged = {
      ...r,
      skippedSteps: [...r.skippedSteps, { index: r.steps[0].sourceIndex, type: 'click', reason: '伪造', elementSide: false }],
    };
    const report = checkParseInvariants(forged, sampleInputSteps());
    expect(report.overlap).toEqual([r.steps[0].sourceIndex]);
    expect(report.complete).toBe(false);
  });

  it('证伪形态②：有下标缺失 → missing 非空、complete=false', () => {
    const r = parseRecorderFull(SAMPLE);
    const dropped = r.steps[r.steps.length - 1]; // 少一条（不补 skip，模拟「被静默丢了」）
    const forged = { ...r, steps: r.steps.slice(0, -1) };
    const report = checkParseInvariants(forged, sampleInputSteps());
    expect(report.missing).toEqual([dropped.sourceIndex]);
    expect(report.complete).toBe(false);
  });

  it('每条产出步骤都带 sourceIndex（不是可选字段）', () => {
    const r = parseRecorderFull(SAMPLE);
    for (const s of r.steps) expect(Number.isInteger(s.sourceIndex)).toBe(true);
    expect(r.steps.map((s) => s.sourceIndex)).toEqual([0, 1, 2, 3, 4]);
  });
});

describe('不变量 2（v6：两条并列等式）：候选 1:1 + 元素侧输入守恒', () => {
  it('同一份 6 条输入 → 2① 4===4、2② 4===4+0，两条都为 true', () => {
    const r = parseRecorderFull(SAMPLE);
    const report = checkParseInvariants(r, sampleInputSteps());

    // 2①：候选与非 navigate 步骤 1:1
    expect(report.stepCandidates).toBe(4);
    expect(report.nonNavigateSteps).toBe(4);
    expect(report.candidateOneToOne).toBe(true);

    // 2②：元素侧输入数（从输入按 type 数）= 4 === 非 navigate 4 + elementSide skip 0
    expect(report.elementSideInputCount).toBe(4);
    expect(report.nonNavigateSteps + report.elementSideSkips).toBe(4);
    expect(report.elementSideConservation).toBe(true);

    // 旧的单式在这个样例上**碰巧**也成立（elementSide skip = 0），所以它当年是假绿
    expect(r.candidates.length).toBe(4);
  });

  it('elementSide 语义（写死不改）：keydown / hover 为 false；selectors 为空的 click 为 true', () => {
    const r = parseRecorderFull(SAMPLE);
    expect(r.skippedSteps.find((s) => s.type === 'keydown')!.elementSide).toBe(false);

    const mixed = parseRecorderFull(JSON.stringify({
      steps: [
        { type: 'hover', selectors: [['#menu']], title: '菜单' },
        { type: 'click', title: '没有定位器' },
        { type: 'navigation', url: 'file:///etc/passwd' },
      ],
    }));
    const byType = (t: string) => mixed.skippedSteps.find((s) => s.type === t)!;
    expect(byType('hover').elementSide).toBe(false);
    expect(byType('click').elementSide).toBe(true);   // 本来该产一个候选，缺 selectors 没产
    expect(byType('navigation').elementSide).toBe(false);
    // 证伪形态：把 hover 标成 true 就等于「元素侧凭空多一条」
    expect(byType('hover').elementSide).not.toBe(true);
  });

  /* ============================================================
     §5.8-12 必跑证伪：输入只有一条「没带 selectors 的 click」
     ============================================================ */
  it('反例必跑：1 条无 selectors 的 click → ① 0===0、② 1===0+1，两条都为 true', () => {
    const input = [{ type: 'click', title: '没有定位器' }];
    const r = parseRecorderFull(JSON.stringify({ steps: input }));
    const report = checkParseInvariants(r, input);

    expect(report.stepCandidates).toBe(0);
    expect(report.nonNavigateSteps).toBe(0);
    expect(report.elementSideInputCount).toBe(1);
    expect(report.elementSideSkips).toBe(1);

    expect(report.candidateOneToOne).toBe(true);        // 2①：0 === 0
    expect(report.elementSideConservation).toBe(true);   // 2②：1 === 0 + 1
    // 不变量 1 在这种输入下依然成立（两条不变量是两件事）
    expect(report.complete).toBe(true);

    /*
     * ⚠️ **回归哨兵**：v5 那条单式（candidates.length === 非navigate + elementSide skip）
     * 在这份输入下是 `0 === 1`，**必假**。把它写死在断言里，是因为这个反例正是 v6 拆等式的由来：
     * 谁把两条等式又合回一条，这里立刻红。
     */
    const legacySingleEquation = r.candidates.length === report.nonNavigateSteps + report.elementSideSkips;
    expect(legacySingleEquation).toBe(false);           // 0 === 1
  });

  it('证伪：把 hover 标成 elementSide:true → 2② 立刻不平', () => {
    const input = [
      { type: 'hover', selectors: [['#menu']], title: '菜单' },
      { type: 'click', selectors: [['#ok']], title: '确定' },
    ];
    const r = parseRecorderFull(JSON.stringify({ steps: input }));
    // 正常：元素侧输入 1（只有 click）=== 非 navigate 1 + elementSide skip 0
    expect(checkParseInvariants(r, input).elementSideConservation).toBe(true);

    const forged = {
      ...r,
      skippedSteps: r.skippedSteps.map((s) => (s.type === 'hover' ? { ...s, elementSide: true } : s)),
    };
    const bad = checkParseInvariants(forged, input);
    expect(bad.elementSideSkips).toBe(1);
    expect(bad.elementSideConservation).toBe(false);     // 1 !== 1 + 1
  });

  it('禁令：2② 的左端必须来自输入（用产出侧反推就成了同义反复）', () => {
    const input = [
      { type: 'click', selectors: [['#a']], title: 'A' },
      { type: 'click', selectors: [['#b']], title: 'B' },
    ];
    const r = parseRecorderFull(JSON.stringify({ steps: input }));

    // 伪造：把第二条元素侧输入整条丢掉（既不产 step 也不进 skip）
    const forged = { ...r, steps: r.steps.slice(0, 1), candidates: r.candidates.slice(0, 1) };
    const report = checkParseInvariants(forged, input);

    // 左端仍按输入数出 2（证明它没从产出侧推），右端 1 + 0 = 1 → 不守恒 → 被抓到
    expect(report.elementSideInputCount).toBe(2);
    expect(report.nonNavigateSteps + report.elementSideSkips).toBe(1);
    expect(report.elementSideConservation).toBe(false);
    /*
     * 如果按契约**禁止**的写法把左端定义成「非navigate + elementSide skip」，这份伪造数据会得到
     * `1 === 1` —— 永远为真、等于没断言。这一行就是「为什么禁令存在」的可执行证据。
     */
    const tautology = (report.nonNavigateSteps + report.elementSideSkips)
      === (report.nonNavigateSteps + report.elementSideSkips);
    expect(tautology).toBe(true);
  });
});
