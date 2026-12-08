import { describe, it, expect } from 'vitest';

import { blankElement, cleanPageForWrite, normalizeMethodName, type PomPage } from '../pomModel';
import { generatePageObject } from '../../../utils/codegen/pageobject';

/**
 * 契约 §9 [C-110]（v18 / 裁定 J-13）：元素 `id` 的类型可选、**写入必填**，
 * 且**保存白名单必须透传 `id`**。
 *
 * 这组用例守的是本轮唯一一条**数据丢失**路径：`ElementLibTab` 保存时按
 * name/locator/kind/role/note 逐字段重建元素，任何不在清单里的字段都会被丢掉 ——
 * 迁移回填的 `id` 会在用户「编辑一次 + 保存一次」之后被洗白，
 * `UiStep.elementId` 随之变成悬空引用，AC-8「重开应用后逐字段相等」当场失败。
 *
 * 落点说明：本模块的上限裁剪用例在**同目录**的 `../pomModel.test.ts`（t41 时代就放那儿）；
 * 本文件按 S1 分片 inScope 指定的路径（`src/components/codegen/__tests__/`）承载 id 相关用例。
 * 两处 import 的是同一个 `../pomModel`，没有第二份实现。
 */
describe('[C-110] 元素 id：新建即定、保存不被洗白', () => {
  const draftWith = (elements: PomPage['elements']): PomPage => ({
    id: 'pom-1',
    name: '  登录页  ',
    baseUrl: '  https://example.com/login  ',
    className: '',
    note: '',
    elements,
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  it('blankElement() 自带 id，且每次都是新的', () => {
    const a = blankElement();
    const b = blankElement();
    expect(typeof a.id).toBe('string');
    expect((a.id as string).length).toBeGreaterThan(0);
    expect(a.id).not.toBe(b.id);
    expect(a.kind).toBe('css');
  });

  it('已有 id 的元素：保存后 id 不变（迁移回填的 id 不被洗白）', () => {
    const clean = cleanPageForWrite(draftWith([
      { id: 'fixed-id', name: '账号', locator: '#account', kind: 'css', role: '' },
    ]));
    expect(clean.elements[0].id).toBe('fixed-id');
    // 连存两次仍不变（幂等，不是"每次保存换一个 id"）
    expect(cleanPageForWrite(clean).elements[0].id).toBe('fixed-id');
  });

  it('历史元素没有 id（读端容错）→ 保存时补一个非空 id，不写 undefined / 空串', () => {
    const clean = cleanPageForWrite(draftWith([
      { name: '账号', locator: '#account', kind: 'css', role: '' },
    ]));
    expect(typeof clean.elements[0].id).toBe('string');
    expect((clean.elements[0].id as string).length).toBeGreaterThan(0);
  });

  it('白名单仍只保留契约字段（草稿里的临时字段不会被写进库）', () => {
    const dirty = { name: '账号', locator: '#account', kind: 'css', role: '', 临时字段: 'x' } as unknown as PomPage['elements'][0];
    const clean = cleanPageForWrite(draftWith([dirty]));
    // 1.36.0（B8）：改成**显式键集合**（不是放宽）—— 1.36 新增的 source / hitCount / checkedAt
    // 只有「有值」时才出现，所以没有这些值的元素仍然是这四个键，多一个少一个都会红。
    expect(Object.keys(clean.elements[0]).sort()).toEqual(['id', 'kind', 'locator', 'name']);
  });

  it('1.36.0（B8）白名单透传 checkedAt / hitCount（含 hitCount=0 这个有效值）', () => {
    const hit = {
      id: 'el-hit', name: '确定', locator: '#ok', kind: 'css',
      checkedAt: '2026-11-28T02:03:04.000Z', hitCount: 1,
    } as unknown as PomPage['elements'][0];
    const miss = {
      id: 'el-miss', name: '取消', locator: '#nope', kind: 'css',
      checkedAt: '2026-11-28T02:03:04.000Z', hitCount: 0,
    } as unknown as PomPage['elements'][0];
    const clean = cleanPageForWrite(draftWith([hit, miss]));
    expect(Object.keys(clean.elements[0]).sort()).toEqual(['checkedAt', 'hitCount', 'id', 'kind', 'locator', 'name']);
    expect(clean.elements[0].hitCount).toBe(1);
    // hitCount = 0 必须保住：用真值判断的话它会被当成「没有值」洗掉
    expect(clean.elements[1].hitCount).toBe(0);
    expect(clean.elements[1].checkedAt).toBe('2026-11-28T02:03:04.000Z');
  });

  it('1.36.0（B8）blankElement 不预置这两个键，也不加 styleSnapshot（Z10）', () => {
    const el = blankElement();
    expect('checkedAt' in el).toBe(false);
    expect('hitCount' in el).toBe(false);
    expect('styleSnapshot' in el).toBe(false);
  });

  it('页面字段同样走归一（name / baseUrl 去空白，updatedAt 刷新）', () => {
    const clean = cleanPageForWrite(draftWith([]));
    expect(clean.name).toBe('登录页');
    expect(clean.baseUrl).toBe('https://example.com/login');
    expect(clean.updatedAt).not.toBe('2026-01-01T00:00:00.000Z');
  });
});

/* ================================================================
   1.41.2（F2 / 台账 12 = A-03 界面与数据半边）：methodName 贯通
   ================================================================ */

describe('1.41.2 A-03：methodName 白名单透传（只在有值时写）', () => {
  const draftWith2 = (elements: PomPage['elements']): PomPage => ({
    id: 'pom-1',
    name: '登录页',
    baseUrl: 'https://example.com/login',
    className: '',
    note: '',
    elements,
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  it('有值时透传（保留原值，写端不归一）', () => {
    const clean = cleanPageForWrite(draftWith2([
      { id: 'el-1', name: '账号', locator: '#account', kind: 'css', methodName: 'userName' },
    ]));
    expect(clean.elements[0].methodName).toBe('userName');
  });

  it('没有值时不写这个键（不产生 undefined / 空串）', () => {
    const clean = cleanPageForWrite(draftWith2([
      { id: 'el-1', name: '账号', locator: '#account', kind: 'css' },
    ]));
    expect('methodName' in clean.elements[0]).toBe(false);
  });

  it('空串 / 纯空白 / undefined 都不写键（等价于「回到自动推断」）', () => {
    for (const blank of ['', '   ', undefined]) {
      const clean = cleanPageForWrite(draftWith2([
        { id: 'el-1', name: '账号', locator: '#account', kind: 'css', methodName: blank },
      ]));
      expect('methodName' in clean.elements[0], `methodName=${JSON.stringify(blank)} 不该落键`).toBe(false);
    }
  });

  it('幂等：连续两次 cleanPageForWrite 的 JSON 逐字相等', () => {
    const src = draftWith2([
      { id: 'el-1', name: '账号', locator: '#account', kind: 'css', methodName: 'userName' },
      { id: 'el-2', name: '密码', locator: '#pwd', kind: 'css' },
    ]);
    const once = cleanPageForWrite(src);
    // updatedAt 每次都刷新，比对时剔除它
    const strip = (p: PomPage) => ({ ...p, updatedAt: '' });
    expect(JSON.stringify(strip(cleanPageForWrite(once)))).toBe(JSON.stringify(strip(once)));
  });

  it('「保存 → 重开（读回）→ 再生成」三轮后方法名逐字不变', () => {
    // 重开 = 从 vault 读回（这里用同形状的对象模拟），保存 = cleanPageForWrite
    const gen1 = cleanPageForWrite(draftWith2([
      { id: 'el-1', name: '账号', locator: '#account', kind: 'css', methodName: 'userName' },
    ]));
    expect(gen1.elements[0].methodName).toBe('userName');

    // 第二轮：读回的旧值再保存一次
    const reopened = JSON.parse(JSON.stringify(gen1)) as PomPage;
    const gen2 = cleanPageForWrite(reopened);
    expect(gen2.elements[0].methodName).toBe('userName');

    // 第三轮
    const reopened2 = JSON.parse(JSON.stringify(gen2)) as PomPage;
    const gen3 = cleanPageForWrite(reopened2);
    expect(gen3.elements[0].methodName).toBe('userName');
  });

  it('blankElement() 不预置 methodName（可选字段缺省 = 未指定）', () => {
    expect('methodName' in blankElement()).toBe(false);
  });

  it('与其它可选字段共存时键集合正确', () => {
    const clean = cleanPageForWrite(draftWith2([
      {
        id: 'el-1', name: '账号', locator: '#account', kind: 'css',
        methodName: 'userName', source: 'manual', hitCount: 0,
      },
    ]));
    expect(Object.keys(clean.elements[0]).sort())
      .toEqual(['hitCount', 'id', 'kind', 'locator', 'methodName', 'name', 'source']);
  });
});

describe('1.41.2 A-03：保存后的 methodName 真的进了生成物', () => {
  it('显式名 → 生成物方法名等于该名（不是词表推断值）', () => {
    // 走完整的「保存 → 生成」链路：cleanPageForWrite 之后再喂给生成器
    const draft: PomPage = {
      id: 'pom-1', name: '登录页', baseUrl: 'https://e.com', className: '', note: '',
      updatedAt: '',
      elements: [
        { id: 'e1', name: '账号输入框', locator: '#account', kind: 'css', methodName: 'userName' },
      ],
    };
    const clean = cleanPageForWrite(draft);
    // ElementLibTab 的生成调用点按这个形状透传（见其 elements.map）
    const gen = generatePageObject({
      className: 'LoginPage',
      baseUrl: clean.baseUrl,
      pageName: clean.name,
      elements: clean.elements.map((el) => ({
        name: el.name.trim(),
        locator: el.locator,
        kind: el.kind,
        ...(el.methodName ? { methodName: el.methodName } : {}),
      })),
    });
    expect(gen.ok).toBe(true);
    if (!gen.ok) return;
    const src = gen.files[0].content;
    expect(src).toContain('public Locator userName()');
    // 不许回落到词表推断（「账号输入框」→ accountInput）
    expect(src).not.toContain('public Locator accountInput()');
  });

  it('没有显式名时仍是推断行为（不透传空串，否则会绕过推断）', () => {
    const draft: PomPage = {
      id: 'pom-1', name: '登录页', baseUrl: 'https://e.com', className: '', note: '',
      updatedAt: '',
      elements: [{ id: 'e1', name: '账号输入框', locator: '#account', kind: 'css' }],
    };
    const clean = cleanPageForWrite(draft);
    expect('methodName' in clean.elements[0]).toBe(false);
    const gen = generatePageObject({
      className: 'LoginPage',
      baseUrl: clean.baseUrl,
      pageName: clean.name,
      elements: clean.elements.map((el) => ({
        name: el.name.trim(),
        locator: el.locator,
        kind: el.kind,
        ...(el.methodName ? { methodName: el.methodName } : {}),
      })),
    });
    expect(gen.ok).toBe(true);
    if (!gen.ok) return;
    expect(gen.files[0].content).toContain('public Locator accountInput()');
  });
});
