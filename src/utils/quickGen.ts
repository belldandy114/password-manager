/**
 * 快速搜索小窗的「测试数据速生成」：
 * 输入完整名（姓名 / 身份证）或常用缩写（xm / sfz）后按回车，生成一条与测试数据页同源的随机值。
 * 生成逻辑完全复用 utils/tdg 的 generateData，不在小窗里另写一套规则。
 */
import { generateData } from './tdg';
import { GENERATORS, type GeneratorMeta } from './tdg/catalog';
import type { GenerateConfig, GeneratorId } from './tdg/types';

/** 完整名之外的常用缩写 / 拼音 / 英文别名（全小写、无空格比较） */
export const QUICK_GEN_ALIASES: Record<GeneratorId, string[]> = {
  idCard: ['sfz', 'shenfenzheng', 'shenfenzhenghao', 'idcard', 'id', 'card', 'zhengjian', '证件', '身份证号'],
  name: ['xm', 'xingming', 'name', 'mingzi', '名字', '中文名'],
  phone: ['sjh', 'shoujihao', 'shouji', 'phone', 'mobile', 'tel', '手机', '电话', '号码'],
  email: ['yx', 'youxiang', 'email', 'mail', '邮箱', '邮件'],
  bankCard: ['yhk', 'yinhangkahao', 'yinhangka', 'bankcard', 'bank', '银行卡', '卡号'],
  licensePlate: ['cph', 'chepai', 'chepaihao', 'plate', '车牌', '车牌号'],
  url: ['wz', 'wangzhi', 'url', 'link', '网址', '链接'],
  ip: ['ipdz', 'ipdizhi', 'ipv4', 'ipv6', 'ip地址'],
  macAddress: ['macdz', 'macdizhi', 'mac地址', '物理地址', '网卡'],
  uuid: ['guid', '唯一标识'],
  date: ['rq', 'riqi', 'shijian', 'date', 'time', '日期', '时间', '时间戳'],
  longText: ['cwb', 'chaochangwenben', 'longtext', '超长文本', '长文本'],
  loremIpsum: ['lorem', 'loremipsum', 'dlwb', 'duanluo', '段落文本', '段落', '文本'],
  imagePlaceholder: ['zht', 'zhantu', 'image', 'img', 'picture', '占位图', '图片'],
  sqlInjection: ['sql', 'xss', 'zr', 'zhuru', 'sql注入', '注入', 'sql/xss'],
  boundary: ['bjz', 'bianjiezhi', 'boundary', '边界值', '边界'],
  regex: ['zz', 'zhengze', 'regex', 'regexp', '正则', '正则生成', '表达式'],
  address: ['dz', 'dizhi', 'addr', 'address', '住址', '详细地址', '收货地址'],
  university: ['dx', 'daxue', 'university', 'school', '院校', '学校', '高校'],
  major: ['zy', 'zhuanye', 'major', 'specialty', '学科'],
  company: ['gs', 'gongsi', 'company', 'corp', 'firm', '企业', '单位', '厂商'],
};

const norm = (s: string): string => String(s || '').trim().toLowerCase().replace(/\s+/g, '');

/** 设置里存的「缩写覆盖」：只包含用户改过的类型；缺省类型用内置默认 */
export type QuickGenAliasOverrides = Partial<Record<GeneratorId, string[]>>;

export interface QuickGeneratorMatch {
  meta: GeneratorMeta;
  /** 命中的那个名称（用于提示「匹配缩写 xx」） */
  matched: string;
  exact: boolean;
}

const MAX_ALIAS_LEN = 40;
const MAX_ALIASES = 30;

/** 把输入框文本拆成缩写列表（逗号 / 空格 / 分号 / 换行都算分隔），去重并限制长度与数量 */
export function parseQuickGenAliasText(text: string): string[] {
  const raw = String(text || '').split(/[\s,，;；、]+/);
  return normalizeQuickGenAliasList(raw);
}

function normalizeQuickGenAliasList(list: unknown): string[] {
  const out: string[] = [];
  if (!Array.isArray(list)) return out;
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const s = item.trim();
    if (!s || s.length > MAX_ALIAS_LEN) continue;
    const key = norm(s);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= MAX_ALIASES) break;
  }
  return out;
}

/**
 * 归一设置里的 quickGenAliases。
 * 只接受已知类型 id；保留空数组（表示用户主动清空了该类型的缩写），缺省键仍用内置默认。
 */
export function normalizeQuickGenAliases(raw: unknown): QuickGenAliasOverrides {
  const out: QuickGenAliasOverrides = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const src = raw as Record<string, unknown>;
  for (const g of GENERATORS) {
    if (!Object.prototype.hasOwnProperty.call(src, g.id)) continue;
    const val = src[g.id];
    if (Array.isArray(val)) out[g.id] = normalizeQuickGenAliasList(val);
    else if (typeof val === 'string') out[g.id] = parseQuickGenAliasText(val);
  }
  return out;
}

/** 合并内置默认与用户覆盖，得到每个类型当前生效的缩写列表 */
export function resolveQuickGenAliases(overrides?: unknown): Record<GeneratorId, string[]> {
  const custom = normalizeQuickGenAliases(overrides);
  const out = {} as Record<GeneratorId, string[]>;
  for (const g of GENERATORS) {
    out[g.id] = Object.prototype.hasOwnProperty.call(custom, g.id)
      ? [...(custom[g.id] || [])]
      : [...(QUICK_GEN_ALIASES[g.id] || [])];
  }
  return out;
}

function nameTokens(g: GeneratorMeta, aliases: Record<GeneratorId, string[]>): { raw: string; norm: string }[] {
  const names = [g.id, g.label, ...(aliases[g.id] || [])];
  return names
    .map(raw => ({ raw, norm: norm(raw) }))
    .filter(x => !!x.norm);
}

/** 判断查询词是否精确命中某个测试数据类型（完整名 / 缩写 / 别名 / 自定义缩写） */
export function matchQuickGenerator(input: string, overrides?: unknown): GeneratorMeta | null {
  const key = norm(input);
  if (!key) return null;
  const aliases = resolveQuickGenAliases(overrides);
  for (const g of GENERATORS) {
    if (nameTokens(g, aliases).some(x => x.norm === key)) return g;
  }
  return null;
}

/**
 * 小窗实时匹配：精确命中排最前，其次按前缀匹配（输入 sf → 身份证 sfz）。
 * 英文缩写至少输入 2 个字符才做前缀匹配，避免单字母把普通页面搜索挤掉；中文 1 个字即可。
 */
export function matchQuickGenerators(input: string, overrides?: unknown, limit = 5): QuickGeneratorMatch[] {
  const key = norm(input);
  if (!key) return [];
  const aliases = resolveQuickGenAliases(overrides);
  const exact: QuickGeneratorMatch[] = [];
  const prefix: QuickGeneratorMatch[] = [];
  const isAscii = /^[\x00-\x7f]+$/.test(key);
  const allowPrefix = isAscii ? key.length >= 2 : key.length >= 1;
  for (const g of GENERATORS) {
    const tokens = nameTokens(g, aliases);
    const hit = tokens.find(x => x.norm === key);
    if (hit) {
      exact.push({ meta: g, matched: hit.raw, exact: true });
      continue;
    }
    if (!allowPrefix) continue;
    const pref = tokens.find(x => x.norm.startsWith(key));
    if (pref) prefix.push({ meta: g, matched: pref.raw, exact: false });
  }
  prefix.sort((a, b) => norm(a.matched).length - norm(b.matched).length);
  return [...exact, ...prefix].slice(0, Math.max(1, limit));
}

/** 每种类型的一套可用默认参数（与测试数据页初始值同口径） */
export function quickGeneratorConfig(id: GeneratorId): GenerateConfig {
  const base: GenerateConfig = { id, count: 1 };
  switch (id) {
    case 'idCard':
      return {
        ...base,
        idCard: { gender: 'random', idType: 'mainland', birthYearMin: 1980, birthYearMax: 2005 },
        idCardLastDigits: 0,
      };
    case 'email':
      return { ...base, email: { domains: ['qq.com', '163.com', 'gmail.com'], allowSpecialChars: true } };
    case 'longText':
      return { ...base, longText: { language: 'zh', minLength: 200, maxLength: 500 } };
    case 'date':
      return { ...base, date: { yearMin: 2020, yearMax: 2026, format: 'date' } };
    case 'ip':
      return { ...base, ip: { version: 4, categories: ['private', 'A'] } };
    case 'boundary':
      return { ...base, boundary: { types: ['empty', 'oversize', 'unicode', 'emoji'], extraLength: 1000 } };
    case 'bankCard':
      return { ...base, bankCard: { brand: 'random' } };
    case 'licensePlate':
      return { ...base, licensePlate: { type: 'random' } };
    case 'macAddress':
      return { ...base, macAddress: { separator: '-' } };
    case 'imagePlaceholder':
      return { ...base, imagePlaceholder: { width: 300, height: 200, service: 'picsum' } };
    case 'loremIpsum':
      return { ...base, loremIpsum: { language: 'zh', paragraphs: 3, sentencesPerParagraph: 4 } };
    case 'regex':
      return { ...base, regexPattern: '\\d{4}-\\d{4}-\\d{4}', regexFlags: '' };
    case 'phone':
      return { ...base, phone: { prefixes: [] }, lastDigits: 0 };
    default:
      return base;
  }
}

export interface QuickGeneratedValue {
  id: GeneratorId;
  label: string;
  /** 测试数据页里显示的类型名（如「大陆 18 位身份证」等，仅展示用） */
  type: string;
  value: string;
}

/** 按测试数据类型生成一条随机值；失败返回 null（调用方不崩、不伪造结果） */
export function generateQuickValue(id: GeneratorId): QuickGeneratedValue | null {
  const meta = GENERATORS.find(g => g.id === id);
  if (!meta) return null;
  try {
    const list = generateData(quickGeneratorConfig(id));
    const item = list.find(x => x && typeof x.value === 'string' && x.value !== '');
    if (!item) return null;
    return { id, label: meta.label, type: item.type, value: item.value };
  } catch {
    return null;
  }
}
