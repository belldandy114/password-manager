/**
 * 分享给模型 / 外部服务的统一脱敏出口（F4，移植自上游 `shared/shareForModel.js`
 * + `sharePolicy.js` + `redact.js`，并按本项目的数据形态与既有 `redact.ts` 口径适配）。
 *
 * ============================================================
 * 为什么需要「统一出口」而不是各处自己打码
 * ============================================================
 * 以前「把内容发给模型」是一处一补：接口调试抄一份、压测报告抄一份、粘贴框再抄一份，
 * 补漏一处就出事。这里把出口收敛成三个，语义不同、不许混用：
 *
 *   forRecord(collection, data) → { allowed, blocked, data, hits, warnings }
 *     一条库里的记录（接口请求定义、回归结果、报告对象…）。先问外发策略（never 直接拦），
 *     再脱敏（按名打码 + 值形状打码 + 正文里嵌入的凭据）。`getRecord` 是同一函数的别名。
 *
 *   forPaste(text) → { data, hits, blocked }
 *     用户手动粘的 curl / HTML 片段 / 报错日志。**没有集合上下文，强制脱敏，没有放行档**。
 *
 *   forDigest(payload, fields) → { data, hits, blocked, warnings }
 *     聚合出口（压测 / 报告摘要）。**按字段白名单只挑该发的**，再对挑出来的值脱敏 ——
 *     能少发就少发，不是「全发再脱敏」。字段为空 / payload 非对象一律返回 `{}`，绝不原样返回。
 *
 * 三条共同承诺：返回**新对象**、不改入参、**幂等**（同输入跑两次，值不变、第二次 hits 为空）。
 *
 * ============================================================
 * 密码库 entries：最高敏感，一律禁止外发
 * ============================================================
 * 本项目的 `entries` 是 AES-256-GCM 加密保存的密码库条目（账号 / 密码 / TOTP 密钥 / 附件）。
 * 它不走「脱敏后可外发」档：`forRecord('entries', …)` 直接整条拦截（`blocked:true, data:null`），
 * 不管记录自己写了什么 `sharePolicy`；`forPaste` 没有任何放行档；`forDigest` 的来源若指向
 * entries / vault（`collection`/`source`/`kind` 或载荷本身带 entries 数组），同样整份拦截。
 * 被拦截时 `warnings` 会写明「密码库 entries 属于最高敏感数据」。
 *
 * ============================================================
 * 打码口径（与项目既有 `src/utils/redact.ts` 兼容）
 * ============================================================
 * · 隐藏字段按名打码：`password / passwd / pwd / token / access_token / refresh_token / secret /
 *   api-key / x-api-key / authorization / cookie / set-cookie / session / csrf / totpSecret …`
 *   归一（小写 + 去 `-` `_`）后命中 → 值整体 `***`（对象 / 数组也整段抹平，不留结构）；
 *   `headers: [{ name, value }]`（或 `{ key, value }` / `{ name, val }`）按 name 判，命中只打 value，
 *   name 本身保留（它是选择器不是秘密）。
 * · 值形状打码：
 *     - 手机号 / 邮箱 / 身份证 / 银行卡 / IP 直接复用 `redactText`（项目既有星号口径：`138****8000`）；
 *     - URL 主机名按首次出现顺序换成 `host-1 / host-2 …`（协议 / 端口 / 路径 / 查询串保留，userinfo 打成 `***@`）；
 *     - `Authorization: …` / `Cookie: …` 等头部值、`token=…` / `"password": "…"` 等赋值、Bearer / Basic、
 *       JWT、`sk-…` 密钥、32/40/64 位长十六进制 → `***`；
 *     - Windows 绝对路径折叠中间段（保留盘符 / UNC 前缀 + 最后两段，形如 `D:\…\…\src\A.java`）。
 * · 安全侧失败兜底：任一步抛异常（例如循环引用打穿递归栈），`forRecord` / `forDigest`
 *   返回 `blocked:true` 且 data 为空（null / {}），`forPaste` 把整段内容替换成 `***` —— 绝不返回原文。
 *
 * 零 Node 依赖：唯一依赖是同目录的 `redact.ts`（纯函数），前端可直接 import。
 */

import { redactText, type RedactKind } from './redact';

/** 唯一的打码占位符（与项目既有 redact 的星号风格区分：整段抹平时用它） */
export const MASK = '***';

export type SharePolicy = 'open' | 'masked' | 'never';

export const SHARE_POLICIES: ReadonlyArray<{ value: SharePolicy; label: string }> = [
  { value: 'open', label: '可外发' },
  { value: 'masked', label: '脱敏后可外发' },
  { value: 'never', label: '禁止外发' },
];

/** 没写 / 认不出时的口径：默认保守（先脱敏再出），不猜 open */
export const DEFAULT_SHARE_POLICY: SharePolicy = 'masked';

/**
 * 最高敏感集合（密码库及其回收站 / 整库导出）：一律禁止外发，不看记录自己的 sharePolicy。
 * 统一小写比较。
 */
export const HIGH_SENSITIVITY_COLLECTIONS: readonly string[] = [
  'entries',
  'entry',
  'vault',
  'trash',
  'trashEntries',
  'passwords',
];

const HIGH_SENS_SET: ReadonlySet<string> = new Set(
  HIGH_SENSITIVITY_COLLECTIONS.map((c) => c.trim().toLowerCase()),
);

export type ShareHitKind =
  | 'secret'
  | 'token'
  | 'jwt'
  | 'idcard'
  | 'phone'
  | 'bankcard'
  | 'email'
  | 'ip'
  | 'host'
  | 'path';

export interface ShareHit {
  /** 命中位置（结构路径如 `headers[0].value` / `body.token`；纯文本为空串） */
  path: string;
  kind: ShareHitKind;
}

export interface RecordShareResult {
  allowed: boolean;
  blocked: boolean;
  data: unknown;
  hits: ShareHit[];
  warnings: string[];
}

export interface PasteShareResult {
  data: string;
  hits: ShareHit[];
  blocked: boolean;
}

export interface DigestShareResult {
  data: Record<string, unknown>;
  hits: ShareHit[];
  blocked: boolean;
  warnings: string[];
}

/* ============================================================
 * 1. 外发策略（sharePolicy）
 * ============================================================ */

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function asObject(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** 这条记录的外发策略：认得的取值原样返回，没写 / 不认得回落默认档 masked */
export function policyOf(data: unknown): SharePolicy {
  const obj = asObject(data);
  if (!obj) return DEFAULT_SHARE_POLICY;
  const raw = obj.sharePolicy;
  if (raw === undefined || raw === null) return DEFAULT_SHARE_POLICY;
  const v = String(raw).trim().toLowerCase();
  return v === 'open' || v === 'masked' || v === 'never' ? v : DEFAULT_SHARE_POLICY;
}

/** 集合 key 是不是密码库（最高敏感） */
export function isPasswordVaultCollection(collection: unknown): boolean {
  if (typeof collection !== 'string') return false;
  return HIGH_SENS_SET.has(collection.trim().toLowerCase());
}

/** 数据里是否自称来自密码库（collection / source / kind / vault 标记） */
function vaultRefOf(data: unknown): string {
  const obj = asObject(data);
  if (!obj) return '';
  for (const k of ['collection', 'source', 'kind', 'entity']) {
    const v = obj[k];
    if (typeof v === 'string' && isPasswordVaultCollection(v)) return v;
  }
  if (obj.vault === true) return 'vault';
  // 载荷本身就是密码库的 entries 数组（条目对象带 password / totpSecret / accounts）
  if (Array.isArray(obj.entries)) {
    const looksEntry = obj.entries.some(
      (it) => asObject(it) !== null && ('password' in (it as object) || 'totpSecret' in (it as object) || 'accounts' in (it as object)),
    );
    if (looksEntry) return 'entries';
  }
  return '';
}

function denyShapesOf(data: unknown): boolean {
  const obj = asObject(data);
  if (!obj) return false;
  const raw = obj.sharePolicy;
  if (typeof raw === 'string' && /^(?:never|block|blocked|deny|forbidden|no-?export)$/i.test(raw.trim())) return true;
  if (raw && typeof raw === 'object') {
    const r = raw as Record<string, unknown>;
    if (r.never === true || r.blocked === true || r.allow === false) return true;
  }
  if (obj.sharePolicy === false && obj.shareNever === true) return true;
  if (obj.blocked === true || obj.shareBlocked === true) return true;
  return false;
}

/** 拦截原因；空串 = 可放行（仍会脱敏）。密码库原因优先并明确写出「密码库 entries」。 */
function blockReasonOf(data: unknown): string {
  const obj = asObject(data);
  if (!obj) return '';
  if (vaultRefOf(obj)) return '密码库 entries 属于最高敏感数据，一律禁止外发（整条拦截）';
  if (policyOf(obj) === 'never' || denyShapesOf(obj)) return '这条记录的外发策略为禁止外发（never），已拦截';
  return '';
}

/** 这条记录是否被外发策略拦截 */
export function isShareBlocked(data: unknown): boolean {
  return blockReasonOf(data) !== '';
}

/* ============================================================
 * 2. 结构化打码：按名 + 值形状 + 正文里的凭据
 * ============================================================ */

/** 命中就整段打成 `***` 的字段名（归一：小写 + 去掉 `-` / `_`） */
const SECRET_KEY_WORDS = [
  'authorization',
  'proxyauthorization',
  'cookie',
  'cookies',
  'setcookie',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'xauthtoken',
  'secret',
  'clientsecret',
  'totpsecret',
  'privatekey',
  'accesskey',
  'password',
  'passwd',
  'pwd',
  'apikey',
  'xapikey',
  'session',
  'sessionid',
  'jsessionid',
  'csrf',
  'xsrf',
  'credential',
  'credentials',
];

const SECRET_NAME_SET: ReadonlySet<string> = new Set(
  SECRET_KEY_WORDS.map((w) => w.toLowerCase().replace(/[-_]/g, '')),
);

function normalizeName(name: unknown): string {
  return String(name === undefined || name === null ? '' : name)
    .toLowerCase()
    .replace(/[-_]/g, '');
}

function isSecretName(name: unknown): boolean {
  return SECRET_NAME_SET.has(normalizeName(name));
}

function headerShapeOf(node: Record<string, unknown>): { nameKey: string; valueKey: string } | null {
  let nameKey = '';
  for (const k of ['name', 'key']) {
    if (hasOwn(node, k) && typeof node[k] === 'string') {
      nameKey = k;
      break;
    }
  }
  if (!nameKey) return null;
  for (const k of ['value', 'val']) {
    if (hasOwn(node, k)) return { nameKey, valueKey: k };
  }
  return null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function joinTrail(trail: string, key: string): string {
  return trail ? trail + '.' + key : key;
}

interface MaskCtx {
  hits: ShareHit[];
  /** 单次调用内按首次出现顺序给主机编号：同输入同输出（不跨调用累积状态） */
  hosts: Map<string, number>;
}

function newMaskCtx(): MaskCtx {
  return { hits: [], hosts: new Map<string, number>() };
}

const VALUE_REDACT_KINDS: RedactKind[] = ['idcard', 'bankcard', 'phone', 'email', 'ip'];

/* ---- URL 主机名 ---- */

const URL_RE = /(?:https?|wss?):\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCT = /[.,;:!?)}\]>"'。，；：！？）】」』]+$/;

function splitHostPort(hostPart: string): { host: string; port: string } {
  if (hostPart.charAt(0) === '[') {
    const close = hostPart.indexOf(']');
    if (close < 0) return { host: hostPart, port: '' };
    return { host: hostPart.slice(0, close + 1), port: hostPart.slice(close + 1) };
  }
  const c = hostPart.indexOf(':');
  return c < 0
    ? { host: hostPart, port: '' }
    : { host: hostPart.slice(0, c), port: hostPart.slice(c) };
}

/**
 * 一个 URL 的主机名换成 host-N（协议 / 端口 / 路径 / 查询串 / 锚点保留）；
 * userinfo 属于凭据，替换为 `***@`。非 URL / 已是 host-N 的片段原样返回。
 */
function maskOneUrl(url: string, trail: string, ctx: MaskCtx): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (!parsed.hostname) return url;
  const schemeAt = url.indexOf('://');
  if (schemeAt < 0) return url;
  const authStart = schemeAt + 3;
  let authEnd = url.length;
  for (const ch of ['/', '?', '#']) {
    const k = url.indexOf(ch, authStart);
    if (k >= 0 && k < authEnd) authEnd = k;
  }
  const authority = url.slice(authStart, authEnd);
  const at = authority.lastIndexOf('@');
  const userinfoRaw = at >= 0 ? authority.slice(0, at) : '';
  const hostPart = at >= 0 ? authority.slice(at + 1) : authority;
  const { host, port } = splitHostPort(hostPart);
  if (!host) return url;

  let changed = false;
  let userinfo = '';
  if (userinfoRaw) {
    userinfo = MASK + '@';
    if (userinfoRaw !== MASK) {
      changed = true;
      ctx.hits.push({ path: trail, kind: 'secret' });
    }
  }

  let newHost = host;
  if (!/^host-\d+$/.test(host)) {
    const key = host.toLowerCase();
    let n = ctx.hosts.get(key);
    if (!n) {
      n = ctx.hosts.size + 1;
      ctx.hosts.set(key, n);
    }
    newHost = 'host-' + n;
    if (newHost !== host) {
      changed = true;
      ctx.hits.push({ path: trail, kind: 'host' });
    }
  }
  if (!changed) return url;
  return url.slice(0, authStart) + userinfo + newHost + port + url.slice(authEnd);
}

/* ---- 文本里的头部 / 赋值 / 令牌 ---- */

/** `Authorization: xxx` / `Cookie: xxx` 等头部行（curl 的 `-H "Authorization: ..."` 也覆盖） */
const HEADER_TEXT_RE =
  /(^|[\s"'(])((?:proxy-authorization|authorization|set-cookie|cookie|x-api-key|x-auth-token)\s*:\s*)([^\r\n"']+)/gi;

function maskHeaderText(text: string, trail: string, hits: ShareHit[]): string {
  return text.replace(HEADER_TEXT_RE, (m, lead: string, head: string, val: string) => {
    if (!val.trim() || val.trim() === MASK) return m;
    hits.push({ path: trail, kind: 'secret' });
    return lead + head + MASK;
  });
}

/** HTML `<input name="password" value="...">` / `<input type="password" value="...">` 的 value 打码 */
const HTML_INPUT_RE = /<input\b[^>]*>/gi;
const HTML_ATTR_RE = /\b(?:type|name|id)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const HTML_VALUE_RE = /(\bvalue\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

function maskHtmlSecretInputs(text: string, trail: string, hits: ShareHit[]): string {
  return text.replace(HTML_INPUT_RE, (tag) => {
    let secretish = false;
    HTML_ATTR_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = HTML_ATTR_RE.exec(tag)) !== null) {
      const attrVal = m[1] || m[2] || m[3] || '';
      if (normalizeName(attrVal) === 'password' || isSecretName(attrVal) || /passw|passwd|pwd|secret|token/i.test(attrVal)) {
        secretish = true;
        break;
      }
    }
    if (!secretish) return tag;
    return tag.replace(HTML_VALUE_RE, (vm, pre: string, d?: string, s?: string, u?: string) => {
      const core = d !== undefined ? d : s !== undefined ? s : u || '';
      if (!core || core.trim() === MASK) return vm;
      hits.push({ path: trail, kind: 'secret' });
      if (d !== undefined) return pre + '"' + MASK + '"';
      if (s !== undefined) return pre + "'" + MASK + "'";
      return pre + MASK;
    });
  });
}

/** 赋值形态的密钥：`password=...`、`token: ...`、`"password": "..."`（JSON / 表单 / curl data） */
const SECRET_ASSIGN_KEY =
  '(?:proxy[-_]?authorization|x[-_]?api[-_]?key|x[-_]?auth[-_]?token|authorization|set[-_]?cookie|cookie|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|private[-_]?key|api[-_]?key|apikey|secret|password|passwd|pwd|token|sessionid|session|csrf|xsrf|credential|credentials)';
const SECRET_ASSIGN_RE = new RegExp(
  `(?<![A-Za-z0-9_-])(["']?)(${SECRET_ASSIGN_KEY})\\1\\s*[:=]\\s*("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s&;,<>"']+)`,
  'gi',
);

function maskSecretAssignments(text: string, trail: string, hits: ShareHit[]): string {
  return text.replace(
    SECRET_ASSIGN_RE,
    (m: string, _q: string, _key: string, val: string) => {
      const quoted = val.charAt(0) === '"' || val.charAt(0) === "'";
      const core = quoted ? val.slice(1, -1) : val;
      if (core === '' || core.trim() === MASK) return m;
      // 保留 key / 分隔符 / 空白，只替换值
      const prefix = m.slice(0, m.length - val.length);
      hits.push({ path: trail, kind: 'secret' });
      return prefix + (quoted ? val.charAt(0) + MASK + val.charAt(0) : MASK);
    },
  );
}

const BEARER_RE = /(Bearer\s+)(\S+)/gi;
const BASIC_RE = /(Basic\s+)([A-Za-z0-9+/=]{8,})/g;
const JWT_RE = /eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g;
const SK_RE = /\bsk-[A-Za-z0-9]{16,}/g;
const HEX_RE = /(?<![0-9A-Za-z])(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{40}|[0-9a-fA-F]{32})(?![0-9A-Za-z])/g;

function maskTokenShapes(text: string, trail: string, hits: ShareHit[]): string {
  let out = text;
  out = out.replace(BEARER_RE, (m, head: string, tok: string) => {
    if (tok === MASK) return m;
    hits.push({ path: trail, kind: 'jwt' });
    return head + MASK;
  });
  out = out.replace(BASIC_RE, (m, head: string, tok: string) => {
    if (tok === MASK) return m;
    hits.push({ path: trail, kind: 'secret' });
    return head + MASK;
  });
  out = out.replace(JWT_RE, (m) => {
    if (m === MASK) return m;
    hits.push({ path: trail, kind: 'jwt' });
    return MASK;
  });
  out = out.replace(SK_RE, (m) => {
    if (m === MASK) return m;
    hits.push({ path: trail, kind: 'token' });
    return MASK;
  });
  out = out.replace(HEX_RE, (m) => {
    if (m === MASK) return m;
    hits.push({ path: trail, kind: 'token' });
    return MASK;
  });
  return out;
}

/* ---- Windows 路径折叠（与上游 redact.js maskPath 同口径） ---- */

const WIN_PATH_RE = /(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/]|\\\\[^\\/\s"'`]+[\\/][^\\/\s"'`]+)[^\s"'`<>,;|]*/g;
const PATH_ELLIPSIS = '…';

function foldWindowsPath(p: string): string | null {
  let head = '';
  let sep = '\\';
  let body = '';
  let m: RegExpExecArray | null;
  if ((m = /^([A-Za-z]:)([\\/])([\s\S]*)$/.exec(p))) {
    head = m[1];
    sep = m[2];
    body = m[3];
  } else if ((m = /^(\\\\[^\\/]+[\\/][^\\/]+)([\\/]?)([\s\S]*)$/.exec(p))) {
    head = m[1];
    sep = m[2] || '\\';
    body = m[3];
  } else {
    return null;
  }
  const segs = body.split(/[\\/]+/).filter(Boolean);
  if (segs.length < 3) return null;
  const keep = segs.slice(-2);
  const middles = segs.slice(0, segs.length - 2).map(() => PATH_ELLIPSIS);
  return head + sep + middles.concat(keep).join(sep);
}

function maskPathText(text: string, trail: string, hits: ShareHit[]): string {
  return text.replace(WIN_PATH_RE, (m) => {
    const tail = (TRAILING_PUNCT.exec(m) || [''])[0];
    const body = tail ? m.slice(0, m.length - tail.length) : m;
    const folded = foldWindowsPath(body);
    if (!folded || folded === body) return m;
    hits.push({ path: trail, kind: 'path' });
    return folded + tail;
  });
}

/**
 * 对一段纯文本做全量脱敏（按固定顺序，先吃长/结构化形态，再交给项目既有 redact）。
 * 幂等：所有已打码形态（`***`、`host-N`、星号、折叠路径 `…`）二次处理都不再计命中。
 */
function maskTextValue(text: string, trail: string, ctx: MaskCtx): string {
  if (typeof text !== 'string' || !text) return text;
  if (text === MASK) return text;
  const hits = ctx.hits;
  let out = text;

  // ① URL 主机名（先换，避免后面把 host 里的字母/数字误伤）
  out = out.replace(URL_RE, (m) => {
    const tail = (TRAILING_PUNCT.exec(m) || [''])[0];
    const body = tail ? m.slice(0, m.length - tail.length) : m;
    const masked = maskOneUrl(body, trail, ctx);
    return masked + tail;
  });

  // ② HTML 密码框 / 头部行 / 赋值形态的密钥（Bearer 由头部规则整段吃掉也不影响）
  out = maskHtmlSecretInputs(out, trail, hits);
  out = maskHeaderText(out, trail, hits);
  out = maskSecretAssignments(out, trail, hits);

  // ③ 令牌形状：Bearer / Basic / JWT / sk- / 长十六进制
  out = maskTokenShapes(out, trail, hits);

  // ④ 项目既有脱敏口径：身份证 / 银行卡 / 手机号 / 邮箱 / IP（星号保留头尾）
  const r = redactText(out, { kinds: VALUE_REDACT_KINDS, style: 'star' });
  if (r.hits.length) {
    for (const h of r.hits) hits.push({ path: trail, kind: h.kind as ShareHitKind });
    out = r.text;
  }

  // ⑤ Windows 路径折叠（放最后：先让地址/手机号等规则吃完）
  out = maskPathText(out, trail, hits);
  return out;
}

/** 递归脱敏：数组 / 普通对象返回新对象；按名字段整段打码；字符串走 maskTextValue */
function maskDeep(node: unknown, trail: string, ctx: MaskCtx): unknown {
  if (Array.isArray(node)) {
    return node.map((v, i) => maskDeep(v, `${trail}[${i}]`, ctx));
  }
  if (isPlainObject(node)) {
    const shape = headerShapeOf(node);
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(node)) {
      const childTrail = joinTrail(trail, k);
      const v = node[k];
      const byHeader = !!shape && k === shape.valueKey && isSecretName(node[shape.nameKey]);
      if (byHeader || isSecretName(k)) {
        if (v === undefined || v === null || v === '' || v === MASK) {
          out[k] = v;
          continue;
        }
        out[k] = MASK;
        ctx.hits.push({ path: childTrail, kind: 'secret' });
        continue;
      }
      out[k] = maskDeep(v, childTrail, ctx);
    }
    return out;
  }
  if (typeof node === 'string') return maskTextValue(node, trail, ctx);
  return node;
}

/* ============================================================
 * 3. 出口一：一条记录
 * ============================================================ */

/**
 * 记录出口：先判能不能外发，再脱敏。
 *
 * @param collection 集合 key（如 `'apiRequests'` / `'entries'`）；`entries`/`vault`/`trash` 一律拦截
 * @param data 一条记录（任意值；不修改入参）
 * @returns blocked=true 时 data 恒为 null、hits 恒为空数组（不给调用方留「顺手用一下 data」的缝）
 */
export function forRecord(collection: unknown, data: unknown): RecordShareResult {
  try {
    if (isPasswordVaultCollection(collection)) {
      return {
        allowed: false,
        blocked: true,
        data: null,
        hits: [],
        warnings: ['密码库 entries 属于最高敏感数据，一律禁止外发（整条拦截）'],
      };
    }
    const reason = blockReasonOf(data);
    if (reason) {
      return { allowed: false, blocked: true, data: null, hits: [], warnings: [reason] };
    }
    if (data === null || data === undefined) {
      return { allowed: true, blocked: false, data, hits: [], warnings: [] };
    }
    const ctx = newMaskCtx();
    const value = maskDeep(data, '', ctx);
    return { allowed: true, blocked: false, data: value, hits: ctx.hits, warnings: [] };
  } catch (e) {
    // 安全侧失败兜底：宁可整条拦下，也不能把未脱敏原文返回出去
    return {
      allowed: false,
      blocked: true,
      data: null,
      hits: [],
      warnings: ['脱敏过程异常，已按「拦截」处理：' + errText(e)],
    };
  }
}

/** `forRecord` 的别名（部分调用方按 `getRecord` 命名） */
export function getRecord(collection: unknown, data: unknown): RecordShareResult {
  return forRecord(collection, data);
}

/* ============================================================
 * 4. 出口二：手动粘贴的文本
 * ============================================================ */

/**
 * 粘贴出口：**强制脱敏，没有「可外发」档**。
 * 非字符串 / 空串原样返回、hits 空（调用方传错不该炸，也不该悄悄换成字符串）。
 */
export function forPaste(text: unknown): PasteShareResult {
  if (typeof text !== 'string' || !text) {
    return { data: text as string, hits: [], blocked: false };
  }
  try {
    const ctx = newMaskCtx();
    const value = maskTextValue(text, '', ctx);
    return { data: value, hits: ctx.hits, blocked: false };
  } catch {
    // 兜底：整段抹平（绝不返回原文）；blocked=true 让调用方知道这次不是正常脱敏结果
    return { data: MASK, hits: [{ path: '', kind: 'secret' }], blocked: true };
  }
}

/* ============================================================
 * 5. 出口三：聚合摘要（只发白名单字段）
 * ============================================================ */

function emptyDigest(blocked: boolean, warnings: string[]): DigestShareResult {
  return { data: {}, hits: [], blocked, warnings };
}

/**
 * 聚合出口：**按字段白名单只挑该发的**，再对挑出来的值脱敏（含按名打码）。
 *
 * @param payload 原始对象（整份报告 / 一类失败样本…）
 * @param fields 允许发出去的字段名
 * @returns 白名单为空 / payload 非对象 → data `{}`；
 *          被外发策略拦截（含密码库来源）→ `blocked:true` 且 data `{}`。
 *          返回新对象、不改入参、幂等。
 */
export function forDigest(payload: unknown, fields: unknown): DigestShareResult {
  try {
    if (!Array.isArray(fields) || fields.length === 0) return emptyDigest(false, []);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return emptyDigest(false, []);

    const reason = blockReasonOf(payload);
    if (reason) return emptyDigest(true, [reason]);

    const src = payload as Record<string, unknown>;
    const picked: Record<string, unknown> = {};
    for (const rawField of fields) {
      if (typeof rawField !== 'string' || !rawField) continue;
      if (!hasOwn(src, rawField)) continue;
      picked[rawField] = src[rawField];
    }

    const ctx = newMaskCtx();
    const data = maskDeep(picked, '', ctx) as Record<string, unknown>;
    return { data, hits: ctx.hits, blocked: false, warnings: [] };
  } catch (e) {
    return emptyDigest(true, ['摘要脱敏过程异常，已按「拦截」处理：' + errText(e)]);
  }
}

/* ============================================================
 * 6. 摘要文案
 * ============================================================ */

const KIND_LABEL: Record<ShareHitKind, string> = {
  secret: '密钥',
  token: '密钥串',
  jwt: '令牌',
  idcard: '身份证',
  phone: '手机号',
  bankcard: '银行卡',
  email: '邮箱',
  ip: 'IP',
  host: '主机名',
  path: '路径',
};

/** 固定顺序：同一批数据每次摘要措辞一致（新 kind 只能追加在末尾） */
const KIND_ORDER: ShareHitKind[] = [
  'secret',
  'token',
  'jwt',
  'idcard',
  'phone',
  'bankcard',
  'email',
  'ip',
  'host',
  'path',
];

/** hits → 一行中文摘要，给 UI / 日志用：`已脱敏 3 处（密钥 2、手机号 1）` */
export function summarizeShareHits(hits: ShareHit[]): string {
  const list = Array.isArray(hits) ? hits.filter(Boolean) : [];
  if (!list.length) return '未发现需要脱敏的内容';
  const counts: Partial<Record<string, number>> = {};
  for (const h of list) {
    const k = h.kind || 'secret';
    counts[k] = (counts[k] || 0) + 1;
  }
  const parts: string[] = [];
  for (const k of KIND_ORDER) {
    if (counts[k]) parts.push(KIND_LABEL[k] + ' ' + counts[k]);
  }
  for (const k of Object.keys(counts)) {
    if (!KIND_ORDER.includes(k as ShareHitKind)) parts.push(k + ' ' + counts[k]);
  }
  return '已脱敏 ' + list.length + ' 处（' + parts.join('、') + '）';
}

function errText(e: unknown): string {
  if (!e) return '未知错误';
  if (e instanceof Error) return e.message ? e.message : String(e);
  return String(e);
}
