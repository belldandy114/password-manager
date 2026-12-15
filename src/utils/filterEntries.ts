import type { PasswordEntry, SearchField } from '../types';
import { fuzzyMatch } from './search';

/**
 * 网址管理筛选谓词（2026-12-15 U2）。
 *
 * 口径（计数与真实筛选必须共用同一套谓词，禁止各写一遍）：
 *   · 关键词：按 searchField 范围模糊匹配（复用 fuzzyMatch，含拼音）；
 *   · 同维多选取「或」：环境维度内选多个 → 命中任一即可；标签维度同理（条目任一标签命中）；
 *   · 维度之间取「且」：关键词 ∧ 环境 ∧ 标签；
 *   · 空集合 / 未传 = 该维度不限制。
 *
 * 公开的 `entryMatches` 是唯一谓词；`filterEntries` 与 `computeFilterCounts`
 * （含「全部」与每个选项的计数）全部经由它计算。
 */
export interface EntryFilter {
  searchQuery?: string;
  searchField?: SearchField;
  /** 已选环境值（不含 'all'）；空 = 不限 */
  envs?: Iterable<string>;
  /** 已选标签；空 = 不限 */
  tags?: Iterable<string>;
}

function toSet(v: Iterable<string> | undefined | null): Set<string> {
  if (!v) return new Set();
  if (v instanceof Set) {
    const out = new Set<string>();
    for (const x of v) if (x && x !== 'all') out.add(x);
    return out;
  }
  const out = new Set<string>();
  for (const x of v) if (x && x !== 'all') out.add(x);
  return out;
}

/** 关键词是否命中（空关键词恒真）。导出供测试与可能的复用。 */
export function matchesSearch(entry: PasswordEntry, query: string | undefined, field: SearchField = 'all'): boolean {
  const q = String(query || '').trim();
  if (!q) return true;
  const hit = (v: string) => fuzzyMatch(v || '', q);
  if ((field === 'all' || field === 'name') && hit(entry.name)) return true;
  if ((field === 'all' || field === 'url') && hit(entry.url)) return true;
  if ((field === 'all' || field === 'username') && hit(entry.username)) return true;
  if ((field === 'all' || field === 'tags') && (entry.tags || []).some(t => hit(t))) return true;
  return false;
}

/** 环境维度：选中集合为空 = 不限；否则条目环境属于集合之一 */
export function matchesEnvs(entry: PasswordEntry, envs: Set<string>): boolean {
  if (envs.size === 0) return true;
  return envs.has(entry.envType);
}

/** 标签维度：选中集合为空 = 不限；否则条目任一标签在集合中（同维 OR） */
export function matchesTags(entry: PasswordEntry, tags: Set<string>): boolean {
  if (tags.size === 0) return true;
  const own = entry.tags || [];
  if (own.length === 0) return false;
  for (const t of tags) if (own.includes(t)) return true;
  return false;
}

/** 唯一谓词：关键词 ∧ 环境（OR） ∧ 标签（OR）。 */
export function entryMatches(entry: PasswordEntry, filter: EntryFilter | undefined | null): boolean {
  const f = filter || {};
  if (!matchesSearch(entry, f.searchQuery, f.searchField || 'all')) return false;
  if (!matchesEnvs(entry, toSet(f.envs))) return false;
  if (!matchesTags(entry, toSet(f.tags))) return false;
  return true;
}

/** 按统一谓词筛选（返回新数组，不改入参）。 */
export function filterEntries(entries: readonly PasswordEntry[], filter: EntryFilter | undefined | null): PasswordEntry[] {
  return entries.filter(e => entryMatches(e, filter));
}

export interface FilterCounts {
  /** 「全部环境」计数 = 关键词 + 已选标签（不含环境维度）能筛出的条数 */
  envAll: number;
  envs: Record<string, number>;
  /** 「全部标签」计数 = 关键词 + 已选环境（不含标签维度）能筛出的条数 */
  tagAll: number;
  tags: Record<string, number>;
}

/**
 * 每个选项的计数 = 在「关键词 + 除本维之外其它已选维度」条件下该选项能筛出的条数。
 * 实现上直接把本维替换成「仅该选项」后交给 entryMatches，保证与真实筛选同口径。
 */
export function computeFilterCounts(
  entries: readonly PasswordEntry[],
  filter: EntryFilter | undefined | null,
  envOptions: readonly string[],
  tagOptions: readonly string[],
): FilterCounts {
  const base: EntryFilter = {
    searchQuery: filter?.searchQuery || '',
    searchField: filter?.searchField || 'all',
    envs: toSet(filter?.envs),
    tags: toSet(filter?.tags),
  };
  const envBase: EntryFilter = { ...base, envs: [] };
  const tagBase: EntryFilter = { ...base, tags: [] };

  const envs: Record<string, number> = {};
  for (const env of envOptions) {
    envs[env] = entries.filter(e => entryMatches(e, { ...envBase, envs: [env] })).length;
  }
  const tags: Record<string, number> = {};
  for (const tag of tagOptions) {
    tags[tag] = entries.filter(e => entryMatches(e, { ...tagBase, tags: [tag] })).length;
  }
  return {
    envAll: entries.filter(e => entryMatches(e, envBase)).length,
    envs,
    tagAll: entries.filter(e => entryMatches(e, tagBase)).length,
    tags,
  };
}
