import { describe, it, expect } from 'vitest';
import type { PasswordEntry } from '../../types';
import {
  entryMatches, filterEntries, computeFilterCounts,
  matchesSearch, matchesEnvs, matchesTags,
} from '../filterEntries';

const e = (id: string, envType: string, tags: string[], name = id): PasswordEntry => ({
  id, name, envType, tags,
  url: `https://${id}.example.com`,
  username: `u-${id}`,
  password: '',
  notes: '',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const entries: PasswordEntry[] = [
  e('a', 'production', ['电商', '支付'], '订单后台'),
  e('b', 'production', ['电商'], '商品后台'),
  e('c', 'testing', ['支付'], '订单测试'),
  e('d', 'testing', ['后台'], '后台管理'),
  e('e', 'development', [], '开发工具'),
];

const ids = (list: PasswordEntry[]) => list.map(x => x.id).sort();

describe('筛选谓词：同维 OR / 跨维 AND / 关键词 AND', () => {
  it('环境维度内多选取 OR', () => {
    expect(ids(filterEntries(entries, { envs: ['production', 'development'] }))).toEqual(['a', 'b', 'e']);
  });

  it('标签维度内多选取 OR（条目任一标签命中）', () => {
    expect(ids(filterEntries(entries, { tags: ['支付', '后台'] }))).toEqual(['a', 'c', 'd']);
  });

  it('环境与标签之间取 AND', () => {
    expect(ids(filterEntries(entries, { envs: ['production'], tags: ['电商'] }))).toEqual(['a', 'b']);
    expect(ids(filterEntries(entries, { envs: ['testing'], tags: ['电商'] }))).toEqual([]);
  });

  it('关键词与已选维度之间取 AND', () => {
    // 关键词「订单」命中 a/c；再叠加环境 testing 只剩 c
    expect(ids(filterEntries(entries, { searchQuery: '订单', envs: ['testing'] }))).toEqual(['c']);
    expect(ids(filterEntries(entries, { searchQuery: '订单', envs: ['production', 'testing'] }))).toEqual(['a', 'c']);
  });

  it('空筛选返回全部；旧式 all 值被忽略', () => {
    expect(filterEntries(entries, undefined)).toHaveLength(5);
    expect(filterEntries(entries, { envs: ['all'], tags: ['all'] })).toHaveLength(5);
  });

  it('单条谓词导出：关键词 / 环境 / 标签', () => {
    expect(matchesSearch(entries[0], '订单')).toBe(true);
    expect(matchesSearch(entries[1], '订单')).toBe(false);
    expect(matchesSearch(entries[0], '')).toBe(true);
    expect(matchesEnvs(entries[0], new Set())).toBe(true);
    expect(matchesEnvs(entries[0], new Set(['testing']))).toBe(false);
    expect(matchesTags(entries[0], new Set(['支付']))).toBe(true);
    expect(matchesTags(entries[4], new Set(['支付']))).toBe(false);
    expect(entryMatches(entries[1], { envs: ['production'], tags: ['电商'] })).toBe(true);
  });
});

describe('计数口径：关键词 + 除本维之外其它已选维度', () => {
  const envOptions = ['production', 'testing', 'development'];
  const tagOptions = ['电商', '支付', '后台'];

  it('未选任何维度时：环境计数忽略已选环境，标签计数忽略已选标签', () => {
    const c = computeFilterCounts(entries, {}, envOptions, tagOptions);
    expect(c.envAll).toBe(5);
    expect(c.envs).toEqual({ production: 2, testing: 2, development: 1 });
    expect(c.tagAll).toBe(5);
    expect(c.tags).toEqual({ 电商: 2, 支付: 2, 后台: 1 });
  });

  it('已选环境时：环境计数分母不含已选环境；标签计数仍受已选环境约束', () => {
    const filter = { envs: ['production'], tags: [] };
    const c = computeFilterCounts(entries, filter, envOptions, tagOptions);
    // 「全部环境」= 关键词 + 已选标签 = 全部 5 条
    expect(c.envAll).toBe(5);
    // 每个环境选项仍是全量口径（不因选了 production 就把 testing 变 0）
    expect(c.envs).toEqual({ production: 2, testing: 2, development: 1 });
    // 标签计数 = 关键词 + 已选环境(production) 下各标签能筛出的条数
    expect(c.tagAll).toBe(2); // production 共 2 条
    expect(c.tags).toEqual({ 电商: 2, 支付: 1, 后台: 0 }); // 0 也要给出
  });

  it('已选标签时：标签计数分母不含已选标签；环境计数受已选标签约束', () => {
    const filter = { tags: ['支付'] };
    const c = computeFilterCounts(entries, filter, envOptions, tagOptions);
    expect(c.tagAll).toBe(5);
    expect(c.tags).toEqual({ 电商: 2, 支付: 2, 后台: 1 });
    // 环境计数 = 关键词 + 已选标签(支付)：a(production), c(testing)
    expect(c.envAll).toBe(2);
    expect(c.envs).toEqual({ production: 1, testing: 1, development: 0 });
  });

  it('关键词同时进入两个维度的计数', () => {
    const filter = { searchQuery: '订单' };
    const c = computeFilterCounts(entries, filter, envOptions, tagOptions);
    // 关键词命中 a(production) / c(testing)
    expect(c.envAll).toBe(2);
    expect(c.envs).toEqual({ production: 1, testing: 1, development: 0 });
    expect(c.tagAll).toBe(2);
    expect(c.tags).toEqual({ 电商: 1, 支付: 2, 后台: 0 });
  });

  it('计数与真实筛选复用同一谓词：某个选项的计数 === 把该维设为仅该选项后的筛选条数', () => {
    const base = { searchQuery: '', envs: ['production'], tags: ['电商'] };
    const c = computeFilterCounts(entries, base, envOptions, tagOptions);
    for (const t of tagOptions) {
      const actual = filterEntries(entries, { ...base, tags: [t] }).length;
      expect(c.tags[t]).toBe(actual);
    }
    for (const env of envOptions) {
      const actual = filterEntries(entries, { ...base, envs: [env] }).length;
      expect(c.envs[env]).toBe(actual);
    }
    expect(c.tagAll).toBe(filterEntries(entries, { ...base, tags: [] }).length);
    expect(c.envAll).toBe(filterEntries(entries, { ...base, envs: [] }).length);
  });
});
