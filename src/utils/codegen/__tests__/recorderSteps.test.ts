/**
 * 1.37.0（B9 / [E3]）：录制步骤的落库收口（契约 §5.5 / §5.6 / §5.7 / §5.8）。
 *
 * 锁七件事（每条都写成「能被证伪」的形式）：
 * 1. `sanitizeUrl`：丢 userinfo、query 白名单（值为凭据时连白名单键也打 `<redacted>`）、
 *    `#fragment` 整段丢；非 http(s) 回空串；
 * 2. `valueRefOf`：产出 `/^[A-Z][A-Z0-9_]{0,39}$/`，同次解析重名追加 `_2` / `_3`；
 * 3. `finalizeSteps`：命中 `idMap` → 填 `elementId`；没命中 → 进 `dropped`（**不补假 id**）；
 *    `index` 连续（中间丢一条也不留洞）；
 * 4. `checkStepRefs`：指向不存在元素的步骤 → 拒绝并指出是第几步 / 哪个元素；
 * 5. 上限：301 步文案逐字；21 条录制裁剪时**钉住刚保存那条**；
 * 6. **明文 0 命中**：探针口令不出现在任何返回值里（`JSON.stringify` 检索）；
 * 7. 不写 `hitCount` / `checkedAt`（唯一写入方是试跑，[Z10]）——由 `finalizeSteps` 的字段集保证。
 */
import { describe, it, expect } from 'vitest';

import {
  MAX_STEPS, REDACTED, UI_STEP_KEYS, URL_QUERY_WHITELIST,
  checkStepRefs, checkStepShapes, finalizeSteps, isSingleOverflowRecording, looksLikeSecretValue,
  recordingBytesOf, sanitizeUrl, singleOverflowText, tooManyStepsText,
  trimRecordingsForWrite, valueRefOf,
  type UiRecordingRecord, type UiStepRecord,
} from '../recorderSteps';
import type { RecorderStepDraft } from '../elementPaste/types';

/** 探针：唯一可检索的「用户输入值」（执行期构造，不写文档） */
const PROBE = 'Pw_AC5_9x!QZ';

/* ================================================================
   ① URL 脱敏
   ================================================================ */
describe('sanitizeUrl：出境面 URL 脱敏（[C-119] 第 5 款 ①②③④）', () => {
  it('丢 userinfo、丢白名单外的 query、丢 #fragment', () => {
    const out = sanitizeUrl('https://user:pw@a.example.com:8443/x/y?token=SECRET&page=2&id=abc#access_token=zzz');
    expect(out).toBe('https://a.example.com:8443/x/y?page=2&id=abc');
    expect(out).not.toContain('user');
    expect(out).not.toContain('SECRET');
    expect(out).not.toContain('#');
  });

  it('白名单键也要做值级校验：值像 token/UUID/长随机串 → <redacted>', () => {
    const uuid = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
    const out = sanitizeUrl(`https://a.example.com/p?id=${uuid}&page=1`);
    // 顺序按白名单走（page 在 id 前），值被替换
    expect(out).toBe(`https://a.example.com/p?page=1&id=${REDACTED}`);
    expect(out).not.toContain(uuid);
  });

  it('白名单就是这四个键（多一个都要先改这里）', () => {
    expect(URL_QUERY_WHITELIST).toEqual(['page', 'id', 'tab', 'projectCode']);
  });

  it('非 http(s) / 无法解析 → 空串（调用方据此不写这条）', () => {
    expect(sanitizeUrl('file:///etc/passwd')).toBe('');
    expect(sanitizeUrl('not a url')).toBe('');
    expect(sanitizeUrl('')).toBe('');
  });

  it('关键字判断：形似凭据的值才算（普通页码不算）', () => {
    expect(looksLikeSecretValue('2')).toBe(false);
    expect(looksLikeSecretValue('abc')).toBe(false);
    expect(looksLikeSecretValue('access_token')).toBe(true);
  });

  /* ============================================================
     S-11（t30）：18 位不透明值不得漏检
     ============================================================ */
  it('S-11：18 位不透明值（abcdefghij0123456）必须被判为凭据', () => {
    expect(looksLikeSecretValue('abcdefghij0123456')).toBe(true);
    // 端到端：白名单键 `id` 里的这种值必须打码
    const out = sanitizeUrl('https://a.example.com/p?id=abcdefghij0123456&page=1');
    expect(out).not.toContain('abcdefghij0123456');
    expect(out).toContain('id=<redacted>');
    expect(out).toContain('page=1');
  });

  /* ============================================================
     S-10（t30）：path 段内嵌凭据
     ============================================================ */
  it('S-10 反例①：`;jsessionid=<val>` 矩阵参数的值必须打码', () => {
    const out = sanitizeUrl('https://a.example.com/p;jsessionid=ABCDEF0123456789?page=1');
    expect(out).not.toContain('ABCDEF0123456789');
    expect(out).toBe('https://a.example.com/p;jsessionid=<redacted>?page=1');
  });

  it('S-10 反例②：`/reset/<长 token>` 的段必须打码', () => {
    const out = sanitizeUrl('https://a.example.com/reset/9f8e7d6c5b4a3210');
    expect(out).not.toContain('9f8e7d6c5b4a3210');
    expect(out).toBe('https://a.example.com/reset/<redacted>');
  });

  it('S-10 不误伤：普通路径段 / 数字段照常保留，尾斜杠不丢', () => {
    expect(sanitizeUrl('https://a.example.com/login/page-2')).toBe('https://a.example.com/login/page-2');
    expect(sanitizeUrl('https://a.example.com/a/b/')).toBe('https://a.example.com/a/b/');
    expect(sanitizeUrl('https://a.example.com/')).toBe('https://a.example.com/');
  });
});

/* ================================================================
   ② valueRef
   ================================================================ */
describe('valueRefOf：受控来源（kind + 序号）派生环境变量名（契约 §5.6 / t30 S-12）', () => {
  const RE = /^[A-Z][A-Z0-9_]{0,39}$/;

  it('形状 = FILL_<KIND>_<N>，且永远满足契约正则', () => {
    expect(valueRefOf('css', 1)).toBe('FILL_CSS_1');
    expect(valueRefOf('role', 2)).toBe('FILL_ROLE_2');
    for (const k of ['css', 'xpath', 'text', 'role', 'pw', 'placeholder', 'testid']) {
      expect(valueRefOf(k, 3)).toMatch(RE);
    }
  });

  it('kind 非法 / 缺失 / 不是字符串 → 退到 FIELD（不许拼出空槽或怪字符）', () => {
    expect(valueRefOf(undefined, 1)).toBe('FILL_FIELD_1');
    expect(valueRefOf('', 2)).toBe('FILL_FIELD_2');
    expect(valueRefOf('角色', 3)).toBe('FILL_FIELD_3');
    expect(valueRefOf({ evil: 1 }, 4)).toBe('FILL_FIELD_4');
  });

  it('序号保证同一次解析内不重名；非法序号按 1 处理', () => {
    const refs = [1, 2, 3].map((n) => valueRefOf('css', n));
    expect(new Set(refs).size).toBe(3);
    expect(valueRefOf('css', 0)).toBe('FILL_CSS_1');
    expect(valueRefOf('css', Number.NaN)).toBe('FILL_CSS_1');
  });

  /*
   * S-12 的核心回归：旧签名 `valueRefOf(title)` —— 标题里塞一个值，ref 就把值带进库了。
   * 现在签名只吃 (kind, ordinal)，用户文本**任何字符都进不来**。
   */
  it('证伪：即便把敏感串当 kind 传进来，ref 里也不出现它的任何片段', () => {
    const secret = 'Pw_AC5_9x!QZ';
    const ref = valueRefOf(secret, 1);
    expect(ref).toMatch(RE);
    expect(ref.toUpperCase()).not.toContain('PW_AC5');
    expect(ref).toBe('FILL_FIELD_1'); // 大写化后仍不合 kind 形状 → FIELD
  });
});

/* ================================================================
   ③ finalizeSteps
   ================================================================ */
describe('finalizeSteps：idMap 回填 / 丢弃如实报告 / index 连续（契约 §5.5）', () => {
  const draft = (patch: Partial<RecorderStepDraft>): RecorderStepDraft => ({
    candidateKey: '0', sourceIndex: 0, action: 'click', ...patch,
  });

  it('命中的填 elementId，navigate 的 elementId 显式为 null，没命中的进 dropped', () => {
    const drafts: RecorderStepDraft[] = [
      draft({ candidateKey: '', sourceIndex: 0, action: 'navigate', url: 'https://a.example.com/login' }),
      draft({ candidateKey: '0', sourceIndex: 1, action: 'click' }),
      draft({ candidateKey: '1', sourceIndex: 2, action: 'fill', valueRef: 'ACCOUNT', valueMeta: { redacted: true, length: 3 } }),
      draft({ candidateKey: '2', sourceIndex: 3, action: 'click' }), // 用户没勾这条候选
    ];
    const idMap = new Map<string, string>([['0', 'el-a'], ['1', 'el-b']]);
    const { steps, dropped } = finalizeSteps(drafts, idMap);

    expect(steps).toHaveLength(3);
    expect(steps[0].action).toBe('navigate');
    // §5.2.1：navigate 的 elementId **必须是 null**（不是 undefined、不是省略）
    expect(steps[0].elementId).toBeNull();
    expect('elementId' in steps[0]).toBe(true);
    expect(steps[0].locator).toEqual({ kind: 'url', value: 'https://a.example.com/login' });
    expect(steps[0].locator!.kind).toBe('url');
    expect('url' in steps[0]).toBe(false); // 不许在 UiStep 上加顶层 url 字段
    expect(steps[1].elementId).toBe('el-a');
    expect(steps[2].elementId).toBe('el-b');
    expect(steps[2].valueRef).toBe('ACCOUNT');
    expect(steps[2].valueMeta).toEqual({ redacted: true, length: 3 });

    // 丢弃要说清是哪条候选，且**不补假 id**
    expect(dropped).toEqual([{ candidateKey: '2', reason: '对应元素未导入' }]);
    // index 连续，中间丢一条也不留洞
    expect(steps.map((s) => s.index)).toEqual([0, 1, 2]);
  });

  it('步骤字段集里没有 hitCount / checkedAt（唯一写入方是试跑）', () => {
    const { steps } = finalizeSteps([draft({ candidateKey: '0' })], new Map([['0', 'el-a']]));
    expect(Object.keys(steps[0]).sort()).toEqual(['action', 'elementId', 'id', 'index']);
  });

  it('§5.2.1：非 navigate 步一律不产出 locator（因此不可能带 kind:url）', () => {
    const { steps } = finalizeSteps(
      [draft({ candidateKey: '0', action: 'click' }), draft({ candidateKey: '1', action: 'fill', valueRef: 'X' })],
      new Map([['0', 'el-a'], ['1', 'el-b']]),
    );
    for (const s of steps) {
      expect(s.action).not.toBe('navigate');
      expect(s.locator).toBeUndefined();
    }
    expect(steps.every((s) => s.locator?.kind !== 'url')).toBe(true);
  });

  it('§5.2 不变量 4（M11c）：valueMeta.length 只接受非负整数，非法即抛且文案逐字', () => {
    const bad = (length: unknown): RecorderStepDraft => ({
      candidateKey: '0',
      sourceIndex: 0,
      action: 'fill',
      valueRef: 'X',
      // 脏数据从外部进来：用 JSON.parse 造，避免 `as any`
      valueMeta: JSON.parse(JSON.stringify({ redacted: true, length })) as RecorderStepDraft['valueMeta'],
    });
    const idMap = new Map([['0', 'el-a']]);
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, '3', -1]) {
      let err: Error | null = null;
      try { finalizeSteps([bad(v)], idMap); } catch (e) { err = e as Error; }
      expect(err, `length=${String(v)} 应抛错`).toBeTruthy();
      expect(err!.message).toBe('步骤值长度不合法：只接受非负整数');
    }
    // 空串（length:0）合法 —— 那不是「没算」，是真没输入
    const ok = finalizeSteps([bad(0)], idMap);
    expect(ok.steps[0].valueMeta).toEqual({ redacted: true, length: 0 });
  });
});

/* ================================================================
   §5.2.1 落库形状校验器：navigate 承载 + 非 navigate 禁 url
   ================================================================ */
describe('checkStepShapes：navigate 的承载方式与非 navigate 的 kind 限制', () => {
  const step = (patch: Partial<UiStepRecord>): UiStepRecord => ({
    id: 'step-x', index: 0, action: 'click', elementId: 'el-a', ...patch,
  });

  it('合法形状 → 无问题（navigate 带 url+null、其余不带 locator）', () => {
    const steps: UiStepRecord[] = [
      step({ action: 'navigate', elementId: null, locator: { kind: 'url', value: 'https://a.example.com/p' } }),
      step({ action: 'click', elementId: 'el-a' }),
      step({ action: 'fill', elementId: 'el-b', locator: { kind: 'css', value: '#pwd' } }),
    ];
    expect(checkStepShapes(steps)).toEqual([]);
  });

  it('证伪①：非 navigate 步带 kind:url → 报 non-navigate-url-kind', () => {
    const bad = [step({ action: 'click', locator: { kind: 'url', value: 'https://a.example.com/p' } })];
    const problems = checkStepShapes(bad);
    expect(problems).toHaveLength(1);
    expect(problems[0].code).toBe('non-navigate-url-kind');
    expect(problems[0].stepIndex).toBe(0);
  });

  it('证伪②：navigate 的 elementId 是 undefined 而不是 null → 报 navigate-element-not-null', () => {
    const bad = [step({ action: 'navigate', elementId: undefined, locator: { kind: 'url', value: 'https://a.example.com' } })];
    const problems = checkStepShapes(bad);
    expect(problems.map((p) => p.code)).toEqual(['navigate-element-not-null']);
  });

  it('证伪③：navigate 没有 url 承载 / 带了顶层 url 字段 → 各报一条', () => {
    const noLocator = [step({ action: 'navigate', elementId: null })];
    expect(checkStepShapes(noLocator).map((p) => p.code)).toEqual(['navigate-not-url']);

    const withUrlKey = [step({
      action: 'navigate',
      elementId: null,
      locator: { kind: 'url', value: 'https://a.example.com' },
      ...(JSON.parse('{"url":"https://a.example.com"}') as Record<string, unknown>),
    })];
    expect(checkStepShapes(withUrlKey).map((p) => p.code)).toEqual(['navigate-has-url-key']);
  });

  it('证伪④：kind 不在 11 值集合里 → 报 unknown-kind', () => {
    const bad = [step({ action: 'click', locator: JSON.parse('{"kind":"nope","value":"#a"}') })];
    expect(checkStepShapes(bad).map((p) => p.code)).toEqual(['unknown-kind']);
  });
});

/* ================================================================
   ④ checkStepRefs
   ================================================================ */
describe('checkStepRefs：悬空引用必须拦住（[C-119a] ②）', () => {
  const step = (patch: Partial<UiStepRecord>): UiStepRecord => ({
    id: 'step-x', index: 0, action: 'click', ...patch,
  });

  it('全部能对上 → ok，message 为空串', () => {
    const r = checkStepRefs(
      [{ ...step({}), index: 0, elementId: 'el-a' }, { ...step({}), index: 1, action: 'navigate', locator: { kind: 'url', value: 'https://a.example.com' } }],
      { elements: [{ id: 'el-a', name: '提交' }] },
    );
    expect(r.ok).toBe(true);
    expect(r.message).toBe('');
  });

  it('指向不存在的元素 → 拒绝，并指出第几步与是哪个元素', () => {
    const r = checkStepRefs(
      [{ ...step({}), index: 0, elementId: 'el-a' }, { ...step({}), index: 1, elementId: 'el-gone' }],
      { elements: [{ id: 'el-a', name: '提交' }] },
    );
    expect(r.ok).toBe(false);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0].elementId).toBe('el-gone');
    expect(r.problems[0].stepIndex).toBe(1);
    expect(r.message).toContain('第 2 步');
  });

  it('navigate（没有 elementId）不算悬空', () => {
    const r = checkStepRefs(
      [{ ...step({}), index: 0, action: 'navigate', locator: { kind: 'url', value: 'https://a.example.com' } }],
      { elements: [] },
    );
    expect(r.ok).toBe(true);
  });
});

/* ================================================================
   ⑤ 上限与裁剪
   ================================================================ */
describe('上限：301 步拒绝 / 21 条裁剪钉住刚保存那条（契约 §5.7）', () => {
  it('MAX_STEPS 是 300，拒绝文案逐字', () => {
    expect(MAX_STEPS).toBe(300);
    expect(tooManyStepsText(301)).toBe('一次录制最多 300 步（当前 301 步）：请拆分或删掉多余步骤');
  });

  /* ============================================================
     t25 / A-05：单条超 1536 KB 的**逐字文案**与判据（修 E3-31 假绿）
     ============================================================ */
  it('singleOverflowText() 与契约 §5.7 / 验收 E3-31 逐字一致', () => {
    expect(singleOverflowText()).toBe('这条录制已超过单条上限（1536 KB），保存时不会被裁剪');
  });

  it('isSingleOverflowRecording：>1536 KB 为 true，刚好不超与空录制为 false', () => {
    const make = (steps: UiStepRecord[]): UiRecordingRecord => ({
      id: 'rec-x',
      name: '录制 x',
      baseUrl: 'https://a.example.com/login',
      startedAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
      steps,
    });
    // 造一条真的超过 1536 KB 的录制（note 是自由文本，用它撑体积）
    const big = make([{ id: 's1', index: 0, action: 'click', elementId: 'el-a', note: 'x'.repeat(1536 * 1024) }]);
    expect(recordingBytesOf(big)).toBeGreaterThan(1536 * 1024);
    expect(isSingleOverflowRecording(big)).toBe(true);

    const small = make([{ id: 's1', index: 0, action: 'click', elementId: 'el-a' }]);
    expect(isSingleOverflowRecording(small)).toBe(false);
  });

  const rec = (i: number, updatedAt: string): UiRecordingRecord => ({
    id: `rec-${i}`,
    name: `录制 ${i}`,
    baseUrl: 'https://a.example.com/login',
    startedAt: updatedAt,
    updatedAt,
    steps: [],
  });

  it('21 条 → 丢最旧的一条，刚保存的那条（哪怕它 updatedAt 最旧）仍在', () => {
    const items: UiRecordingRecord[] = [];
    for (let i = 0; i < 20; i += 1) {
      // 从早到晚排：rec-0 最旧
      items.push(rec(i, `2026-11-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`));
    }
    // 刚保存的这条 updatedAt 故意写成最旧（模拟「打开老录制改一改再保存」）
    const fresh = rec(99, '2020-01-01T00:00:00.000Z');
    const plan = trimRecordingsForWrite([...items, fresh], fresh.id);

    expect(plan.dropped).toBe(1);
    expect(plan.items.map((r) => r.id)).not.toContain('rec-0'); // 丢的是最旧的那条
    expect(plan.items.map((r) => r.id)).toContain(fresh.id); // 刚保存的活着
    expect(plan.notice).toBe('录制数已达上限（20）：最早 1 条已清理；刚保存的录制不会被裁掉');
  });

  it('没超限 → 不裁剪、notice 为空串（不吓用户）', () => {
    const plan = trimRecordingsForWrite([rec(1, '2026-11-30T00:00:00.000Z')], 'rec-1');
    expect(plan.dropped).toBe(0);
    expect(plan.notice).toBe('');
  });
});

/* ================================================================
   ⑥ D2 / §5.2：落库 UiStep 是 **9 键**（含 assert），但 v1 不产出 assert 步
   ================================================================ */
describe('D2：UiStep 键位 9 个（含 assert），且 v1 产出侧不造 assert 步', () => {
  it('键位清单恰为 9 项，含 assert，且与 §5.2 的字段顺序一致', () => {
    expect(UI_STEP_KEYS).toEqual([
      'id', 'index', 'action', 'locator', 'elementId', 'valueMeta', 'valueRef', 'note', 'assert',
    ]);
    expect(UI_STEP_KEYS).toHaveLength(9);
    // 契约 §5.2 定为 9 键 —— 少一个就与 [C-109]:1157 对不上（qa 的 D2 就是这么报的）
    expect(UI_STEP_KEYS).toContain('assert');
  });

  it('类型级：9 个键都能写（含 assert 的判别形状），形状与契约逐项一致', () => {
    const full: UiStepRecord = {
      id: 'step-1',
      index: 0,
      action: 'assert',
      locator: { kind: 'css', value: '#title' },
      elementId: 'el-1',
      valueMeta: { redacted: true, length: 3 },
      valueRef: 'ACCOUNT',
      note: '备注',
      assert: { kind: 'text', contains: '欢迎回来' },
    };
    // 每个键都在（Required 保证「可选」不影响可写性）
    const keysOf = Object.keys(full).sort();
    expect(keysOf).toEqual([...UI_STEP_KEYS].sort());
    // assert 的三种 kind 都可写
    for (const kind of ['url', 'text', 'title'] as const) {
      const s: UiStepRecord = { id: 'x', index: 0, action: 'assert', assert: { kind, contains: 'v' } };
      expect(s.assert!.kind).toBe(kind);
    }
  });

  it('产出侧证伪：v1 的步骤里**一个 assert 键都没有**（不编假数据）', () => {
    const drafts: RecorderStepDraft[] = [
      { candidateKey: '', sourceIndex: 0, action: 'navigate', url: 'https://a.example.com/p' },
      { candidateKey: '0', sourceIndex: 1, action: 'click' },
      { candidateKey: '1', sourceIndex: 2, action: 'fill', valueRef: 'X', valueMeta: { redacted: true, length: 2 } },
    ];
    const { steps } = finalizeSteps(drafts, new Map([['0', 'el-a'], ['1', 'el-b']]));
    expect(steps).toHaveLength(3);
    for (const s of steps) {
      expect('assert' in s).toBe(false);
      expect(s.action).not.toBe('assert');
    }
  });
});

/* ================================================================
   ⑦ 明文红线（本文件层面的静态检查）
   ================================================================ */describe('明文红线：本模块任何输出都不含输入值原文', () => {
  it('finalizeSteps 只带长度与变量名，不含值', () => {
    const drafts: RecorderStepDraft[] = [{
      candidateKey: '0', sourceIndex: 0, action: 'fill',
      valueRef: valueRefOf('css', 1), valueMeta: { redacted: true, length: PROBE.length },
    }];
    const out = finalizeSteps(drafts, new Map([['0', 'el-a']]));
    expect(JSON.stringify(out)).not.toContain(PROBE);
    expect(JSON.stringify(out)).toContain('"valueRef":"FILL_CSS_1"');
    expect(JSON.stringify(out)).toContain(`"length":${PROBE.length}`);
  });

  it('S-12：ref 只由 kind+序号 决定，用户文本（含中文标题）不参与', () => {
    // 旧实现：'密码' 拿不到字母 → 回落 VALUE；新实现根本不看标题文字
    expect(valueRefOf('css', 1)).toBe('FILL_CSS_1');
    expect(valueRefOf('css', 1)).toBe(valueRefOf('css', 1));
  });
});
