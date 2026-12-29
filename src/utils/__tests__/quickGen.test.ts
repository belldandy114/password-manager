import { describe, it, expect } from 'vitest';
import {
  matchQuickGenerator, matchQuickGenerators, generateQuickValue,
  parseQuickGenAliasText, normalizeQuickGenAliases, resolveQuickGenAliases,
} from '../quickGen';
import { GENERATORS } from '../tdg/catalog';
import { validateIdCard } from '../idCard';

describe('快速搜索小窗：测试数据缩写 / 完整名生成', () => {
  it('完整名与常用缩写都能命中对应测试数据类型', () => {
    expect(matchQuickGenerator('姓名')?.id).toBe('name');
    expect(matchQuickGenerator('xm')?.id).toBe('name');
    expect(matchQuickGenerator('  XM ')?.id).toBe('name');
    expect(matchQuickGenerator('身份证')?.id).toBe('idCard');
    expect(matchQuickGenerator('sfz')?.id).toBe('idCard');
    expect(matchQuickGenerator('手机号')?.id).toBe('phone');
    expect(matchQuickGenerator('sjh')?.id).toBe('phone');
    expect(matchQuickGenerator('yhk')?.id).toBe('bankCard');
    expect(matchQuickGenerator('cph')?.id).toBe('licensePlate');
    expect(matchQuickGenerator('cwb')?.id).toBe('longText');
    expect(matchQuickGenerator('地址')?.id).toBe('address');
    expect(matchQuickGenerator('dz')?.id).toBe('address');
    expect(matchQuickGenerator('大学')?.id).toBe('university');
    expect(matchQuickGenerator('dx')?.id).toBe('university');
    expect(matchQuickGenerator('专业')?.id).toBe('major');
    expect(matchQuickGenerator('zy')?.id).toBe('major');
    expect(matchQuickGenerator('公司')?.id).toBe('company');
    expect(matchQuickGenerator('gs')?.id).toBe('company');
    expect(matchQuickGenerator('地址')?.id).not.toBe('ip');
    expect(matchQuickGenerator('不存在')).toBeNull();
  });

  it('每个测试数据类型都能生成一条非空随机值', () => {
    for (const g of GENERATORS) {
      const out = generateQuickValue(g.id);
      expect(out, g.id).not.toBeNull();
      expect(out!.label).toBe(g.label);
      expect(String(out!.value).length, g.id).toBeGreaterThan(0);
    }
  });

  it('姓名 / 身份证 / 手机号 / 邮箱 / UUID 生成结果符合类型规则', () => {
    expect(generateQuickValue('name')!.value).toMatch(/^[\u4e00-\u9fa5·]+$/);
    expect(validateIdCard(generateQuickValue('idCard')!.value).valid).toBe(true);
    expect(generateQuickValue('phone')!.value).toMatch(/^1[3-9]\d{9}$/);
    expect(generateQuickValue('email')!.value).toContain('@');
    expect(generateQuickValue('uuid')!.value).toMatch(/^[0-9a-f-]{36}$/i);
    expect(generateQuickValue('address')!.value).toMatch(/\d+号(\d+栋\d+单元\d+室)?$/);
    expect(generateQuickValue('university')!.value).toMatch(/大学|学院/);
    expect(generateQuickValue('major')!.value.length).toBeGreaterThan(1);
    expect(generateQuickValue('company')!.value).toMatch(/公司$/);
  });

  it('自定义缩写覆盖内置缩写；未覆盖的类型继续用默认', () => {
    const custom = { name: ['emp', '员工'], phone: [] as string[] };
    expect(matchQuickGenerator('emp', custom)?.id).toBe('name');
    expect(matchQuickGenerator('员工', custom)?.id).toBe('name');
    expect(matchQuickGenerator('xm', custom)).toBeNull(); // 姓名已被覆盖，旧缩写不再命中
    expect(matchQuickGenerator('sfz', custom)?.id).toBe('idCard'); // 未覆盖的类型仍用默认
    expect(matchQuickGenerator('sjh', custom)).toBeNull(); // 手机号显式清空
    expect(matchQuickGenerator('手机号', custom)?.id).toBe('phone'); // 完整名始终可用
    expect(resolveQuickGenAliases(custom).name).toEqual(['emp', '员工']);
    expect(resolveQuickGenAliases(custom).phone).toEqual([]);
    expect(resolveQuickGenAliases(custom).idCard).toContain('sfz');
  });

  it('输入前缀自动匹配候选：精确优先、其次前缀，英文单字母不抢普通搜索', () => {
    expect(matchQuickGenerators('sfz')[0]).toMatchObject({ meta: { id: 'idCard' }, exact: true });
    const pref = matchQuickGenerators('sf');
    expect(pref[0]).toMatchObject({ meta: { id: 'idCard' }, exact: false });
    expect(pref.length).toBeGreaterThan(0);
    // 单字母普通搜索不置顶随机生成候选
    expect(matchQuickGenerators('s')).toEqual([]);
    // 中文单字可直接前缀匹配
    expect(matchQuickGenerators('姓')[0]).toMatchObject({ meta: { id: 'name' }, exact: false });
    // 自定义缩写也参与遍历与前缀匹配
    expect(matchQuickGenerators('em', { name: ['emp'] })[0]).toMatchObject({ meta: { id: 'name' }, exact: false });
  });

  it('缩写草稿解析：逗号/空格/分号分隔，去重、限长、脏值丢弃', () => {
    expect(parseQuickGenAliasText('emp, 员工；EMP\nxl  xing')).toEqual(['emp', '员工', 'xl', 'xing']);
    expect(parseQuickGenAliasText('')).toEqual([]);
    expect(normalizeQuickGenAliases({ name: ['emp', 'EMP', 123, 'x'.repeat(41)], unknownType: ['x'], __proto__: [] }))
      .toEqual({ name: ['emp'] });
    expect(normalizeQuickGenAliases(null)).toEqual({});
    expect(normalizeQuickGenAliases('bad')).toEqual({});
  });
});
