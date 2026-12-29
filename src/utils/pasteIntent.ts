/**
 * 粘贴内容识别（纯函数，无 DOM / 无 IPC）。
 *
 * 场景：在命令面板里 Ctrl+V，与其把内容塞进搜索框当关键词，不如先判断这是什么，
 * 直接给出「用它做什么」的动作（存网址 / 存片段 / 发请求 / 分析日志）。
 *
 * 判定顺序按「误判代价」排：URL 与 JWT 最严格（必须整段匹配），
 * JSON 要求能真正 parse 成功，SQL 要求首个关键字，日志要求多行 + 时间戳/异常特征。
 * 都不满足就返回 unknown，交回原来的文本搜索行为。
 */

import { looksLikeAccessLog, parseAccessLog } from './accessLog';
import { validateIdCard } from './idCard';
import { isValidLuhn } from './tdg/bankCard';

export type PasteKind =
  | 'url' | 'sql' | 'json' | 'log' | 'accesslog' | 'jwt'
  | 'timestamp' | 'datetime' | 'phone' | 'idcard' | 'email' | 'ip' | 'mac' | 'uuid' | 'bankcard'
  | 'unknown';
export interface PasteIntent {
  kind: PasteKind;
  /** 判定依据的一句话说明，展示在动作项下方 */
  hint: string;
  /** 展示用摘要（最多两行） */
  preview: string;
  lines: number;
  chars: number;
}

const MAX_JSON_CHARS = 1024 * 1024;

const URL_FULL = /^(?:https?|wss?):\/\/\S+$/i;
const URL_BARE = /^[\w-]+(?:\.[\w-]+)+(?::\d{1,5})?(?:\/\S*)?$/;
const JWT_FULL = /^ey[\w-]+\.[\w-]+\.[\w-]+$/;
const SQL_HEAD = /^(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*\s*(select|insert|update|delete|with|create|alter|drop|truncate|merge)\b/i;
const TS_ANY = /\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}|\b\d{2}:\d{2}:\d{2}/;
/** 异常类名：TypeError / NullPointerException / Traceback 等，不要求 Exception 前有词边界 */
const EXC_ANY = /\b[A-Za-z_$][\w$]*(?:Error|Exception)\b|Traceback/;
const LV_ANY = new RegExp(`\\b(ERROR|FATAL|SEVERE|WARN(?:ING)?)\\b|${EXC_ANY.source}`);
const STACK_ANY = /^\s*(?:at\s|File\s+")/m;
const PHONE_RE = /^1[3-9]\d{9}$/;
const IDCARD_RE = /^\d{17}[\dXx]$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAC_RE = /^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

export interface TimestampConversion {
  label: string;
  value: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function localDateTime(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 10 位秒 / 13 位毫秒时间戳 → 毫秒；不合法返回 null */
function timestampMsOf(text: string): number | null {
  if (!/^\d{10}$|^\d{13}$/.test(text)) return null;
  const n = Number(text);
  const ms = text.length === 13 ? n : n * 1000;
  const d = new Date(ms);
  if (!Number.isFinite(ms) || Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  if (y < 1970 || y > 2100) return null;
  return ms;
}

function dateTimeMsOf(text: string): number | null {
  const m = DATE_TIME_RE.exec(text);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4] || 0);
  const mi = Number(m[5] || 0);
  const s = Number(m[6] || 0);
  const date = new Date(y, mo - 1, d, h, mi, s);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d
    || date.getHours() !== h || date.getMinutes() !== mi || date.getSeconds() !== s) return null;
  return date.getTime();
}

function isIpv4(text: string): boolean {
  const parts = text.split('.');
  if (parts.length !== 4) return false;
  return parts.every(p => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255 && String(Number(p)) === p);
}

function isIp(text: string): boolean {
  if (isIpv4(text)) return true;
  if (!text.includes(':')) return false;
  if (text.length > 45 || !/^[0-9a-f:.]+$/i.test(text)) return false;
  // 压缩写法含 ::；完整 IPv6 必须是 8 组。MAC 只有 6 组，不能误判成 IPv6
  if (text.includes('::')) return true;
  const parts = text.split(':');
  return parts.length === 8 && parts.every(p => /^[0-9a-f]{1,4}$/i.test(p));
}

/**
 * 粘贴时间戳 / 日期时间 → 可直接复制的转换结果。
 * 数值时间戳给出本地时间、UTC/ISO、秒级、毫秒级；日期时间给出秒/毫秒时间戳与 ISO。
 */
export function convertTimestampText(text: string): TimestampConversion[] {
  const raw = String(text || '').trim();
  const tsMs = timestampMsOf(raw);
  if (tsMs !== null) {
    const d = new Date(tsMs);
    return [
      { label: '本地时间', value: localDateTime(d) },
      { label: 'UTC / ISO 8601', value: d.toISOString() },
      { label: '秒级时间戳', value: String(Math.floor(tsMs / 1000)) },
      { label: '毫秒级时间戳', value: String(tsMs) },
    ];
  }
  const dtMs = dateTimeMsOf(raw);
  if (dtMs !== null) {
    const d = new Date(dtMs);
    return [
      { label: '秒级时间戳', value: String(Math.floor(dtMs / 1000)) },
      { label: '毫秒级时间戳', value: String(dtMs) },
      { label: '本地时间', value: localDateTime(d) },
      { label: 'UTC / ISO 8601', value: d.toISOString() },
    ];
  }
  return [];
}

/** 摘要优先取「带异常名的那一行」——比取第一行（往往是启动日志）有用 */
function previewOf(text: string): string {
  const all = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const keep = all.find((l) => EXC_ANY.test(l)) || all.slice(0, 2).join(' / ');
  return keep.length > 100 ? `${keep.slice(0, 100)}…` : keep;
}

function isJson(text: string): boolean {
  const t = text.trim();
  if (!t || (t[0] !== '{' && t[0] !== '[')) return false;
  if (t.length > MAX_JSON_CHARS) return false;
  try {
    const v = JSON.parse(t);
    return typeof v === 'object' && v !== null;
  } catch {
    return false;
  }
}

/** 识别一段粘贴内容 */
export function detectPaste(input: string): PasteIntent {
  const text = String(input || '').trim();
  const lines = text ? text.split('\n').length : 0;
  const chars = text.length;
  const base = { preview: previewOf(text), lines, chars };

  if (!text) return { kind: 'unknown', hint: '', ...base };

  // 1. JWT 必须排在 URL 之前：三段 base64url 用点分隔，会被裸域名规则误当成域名
  if (lines === 1 && JWT_FULL.test(text)) {
    return { kind: 'jwt', hint: '看起来是一个 JWT（三段 base64url）', ...base };
  }

  // 2. 整段就是一个 URL（含协议，或裸域名带可选端口/路径）
  if (lines === 1 && !/\s/.test(text)) {
    if (URL_FULL.test(text)) return { kind: 'url', hint: '整段是一个带协议的地址', ...base };
    if (URL_BARE.test(text)) {
      // 纯 IPv4 没有端口/路径时按 IP 识别；带端口或路径仍按网址处理（兼容既有行为）
      if (isIpv4(text)) return { kind: 'ip', hint: '看起来是一个 IPv4 地址', ...base };
      return { kind: 'url', hint: '整段是一个域名 / 局域网地址', ...base };
    }
  }

  // 3. 合法 JSON 对象 / 数组
  if (isJson(text)) {
    const first = text.trim()[0];
    return { kind: 'json', hint: first === '[' ? '是合法的 JSON 数组' : '是合法的 JSON 对象', ...base };
  }

  // 4. SQL：首个关键字决定（跳过前导注释）
  if (SQL_HEAD.test(text) && chars >= 10) {
    const kw = SQL_HEAD.exec(text)![1].toUpperCase();
    return { kind: 'sql', hint: `以 ${kw} 开头，像一条 SQL 语句`, ...base };
  }

  // 5. 访问日志：Nginx / Apache 一行一条请求，单行也能认出来
  if (looksLikeAccessLog(text)) {
    const parsed = parseAccessLog(text);
    return {
      kind: 'accesslog',
      hint: `像 Web 访问日志（${parsed.matched} 条${parsed.total > parsed.matched ? ` / 共 ${parsed.total} 行` : ''}）`,
      ...base,
    };
  }

  // 6. 日志：多行 + 时间戳/异常特征
  if (lines >= 3) {
    const hasTs = TS_ANY.test(text);
    const hasLv = LV_ANY.test(text);
    const hasStack = STACK_ANY.test(text);
    if (hasTs && (hasLv || hasStack)) {
      return { kind: 'log', hint: '多行且带时间戳与级别 / 堆栈，像一段运行日志', ...base };
    }
    if (hasLv && hasStack) {
      return { kind: 'log', hint: '多行且带异常与堆栈，像一段报错日志', ...base };
    }
  }

  if (lines === 1) {
    if (timestampMsOf(text) !== null) {
      return {
        kind: 'timestamp',
        hint: /^\d{13}$/.test(text) ? '毫秒级时间戳，已为你展开时间换算' : '秒级时间戳，已为你展开时间换算',
        ...base,
      };
    }
    if (dateTimeMsOf(text) !== null) {
      return { kind: 'datetime', hint: '日期时间，可转成时间戳', ...base };
    }
    if (PHONE_RE.test(text)) return { kind: 'phone', hint: '中国大陆 11 位手机号', ...base };
    if (IDCARD_RE.test(text)) {
      const info = validateIdCard(text);
      return {
        kind: 'idcard',
        hint: info.valid ? `18 位身份证（${info.gender || '性别未知'} · ${info.birthday || '生日未知'}）` : `18 位身份证格式（校验未通过：${info.error || '不合法'}）`,
        ...base,
      };
    }
    if (EMAIL_RE.test(text)) return { kind: 'email', hint: '邮箱地址', ...base };
    if (isIp(text)) return { kind: 'ip', hint: 'IPv4 / IPv6 地址', ...base };
    if (MAC_RE.test(text)) return { kind: 'mac', hint: 'MAC 物理地址', ...base };
    if (UUID_RE.test(text)) return { kind: 'uuid', hint: 'UUID', ...base };
    const cardDigits = text.replace(/[\s-]/g, '');
    if (/^\d{13,19}$/.test(cardDigits) && isValidLuhn(cardDigits)) {
      return { kind: 'bankcard', hint: '银行卡号（Luhn 校验通过）', ...base };
    }
  }

  return { kind: 'unknown', hint: '', ...base };
}

/** 动作项标题（统一文案，避免各处写得不一致） */
export const PASTE_ACTION: Record<Exclude<PasteKind, 'unknown'>, string> = {
  url: '存进网址管理',
  sql: '存成 SQL 片段',
  json: '用这段 JSON 发请求',
  log: '用日志分析打开',
  accesslog: '用访问日志分析打开',
  jwt: '用 JWT 工具解析',
  timestamp: '复制转换结果',
  datetime: '复制转换结果',
  phone: '复制手机号',
  idcard: '复制身份证号',
  email: '复制邮箱',
  ip: '复制 IP 地址',
  mac: '复制 MAC 地址',
  uuid: '复制 UUID',
  bankcard: '复制银行卡号',
};

/** 识别结果的中文名（面板顶部「已识别为 XX」用） */
export const PASTE_KIND_LABEL: Record<PasteKind, string> = {
  url: '网址',
  sql: 'SQL 语句',
  json: 'JSON',
  log: '运行日志',
  accesslog: '访问日志',
  jwt: 'JWT',
  timestamp: '时间戳',
  datetime: '日期时间',
  phone: '手机号',
  idcard: '身份证',
  email: '邮箱',
  ip: 'IP 地址',
  mac: 'MAC 地址',
  uuid: 'UUID',
  bankcard: '银行卡号',
  unknown: '文本',
};

/** 网址比对：协议/主机大小写与尾部斜杠不影响「同一个网址」的判断 */
export function normalizeUrlForMatch(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`;
    const u = new URL(withScheme);
    const path = u.pathname.replace(/\/+$/, '') || '';
    return `${u.protocol}//${u.host}${path}${u.search}`.toLowerCase();
  } catch {
    return s.replace(/\/+$/, '').toLowerCase();
  }
}
