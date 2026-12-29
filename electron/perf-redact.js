'use strict';

/**
 * 脱敏纯函数（R-16）：把日志 / 摘要里的敏感值打码后再落盘或展示。
 *
 * 规则：
 *  - 敏感键：Authorization / Proxy-Authorization / Cookie / Set-Cookie / password / token / secret / apiKey / sign 等；
 *  - 值里含 `${变量}` 的保留（那是引用，不是明文）；
 *  - 手机号中间 4 位、18 位证件中间 13 位、邮箱本地部分除首字符外打码；
 *  - 幂等：对已打码文本再跑一次结果不变。
 *
 * M4-F（AC-45；t6 回报的 extraArgs 回显风险）：敏感键规则补「命令行参数形态」——
 *  `-Jpassword=abc`（JMeter 属性）/ `-Dsecret=abc`（JVM 系统属性）/ `--token=abc`（GNU 长选项）/ `-password=abc`
 *  这类带前导 `-` 的键此前被 `\b` 卡住（`-Jpassword` 里 `J|p` 之间没有词边界）漏打码；现在先走 FLAG_KV_RE
 *  （边界 + 可选驱动前缀），普通 `key=value` / `key: value` 仍走 KV_RE（保留 `foo-bar-token=abc` 这类连字符键的旧口径）。
 *  两规则的值都允许带引号（`-Jpassword="a b"` → `-Jpassword="***"`：保留引号只打码内部）；`${…}` 引用原样保留。
 */

const MASK = '***';

const JSON_KEY_RE = /("?(?:password|passwd|pwd|token|access[_-]?token|refresh[_-]?token|secret|client[_-]?secret|api[_-]?key|x-api-key|sign|signature)"?\s*:\s*)"([^"]*)"/gi;
/** Authorization：保留 scheme（Bearer/Basic/Token），只打码凭据本身，行尾其它内容保留 */
const HEADER_AUTH_RE = /^(\s*(?:proxy-)?authorization\s*[:=]\s*(?:(?:bearer|basic|token)\s+)?)([^\s,;&]+)(.*)$/i;
const HEADER_COOKIE_RE = /^(\s*(?:set-)?cookie\s*[:=]\s*)(.*)$/i;
/** 敏感键名（`x-api-key` 自带连字符排最后） */
const SENSITIVE_KEYS = 'password|passwd|pwd|token|access[_-]?token|refresh[_-]?token|secret|client[_-]?secret|api[_-]?key|x-api-key|sign|signature';
/** 值：带引号（保留引号只打码内部）或裸值（不含空白/逗号/分号/&/引号） */
const KV_VALUE = '(\\$\\{[^}]*\\}|"[^"]*"|\'[^\']*\'|[^\\s,;&"\']+)';
/**
 * 命令行参数形态（M4-F）：边界（行首/空白/引号/括号/逗号/分号）+ 可选驱动前缀（`--` / `-J` / `-D` / `-`）+ 敏感键 + `=`/`:` + 值。
 * 例：`-Jpassword=abc` → `-Jpassword=***`；`--token=xyz` → `--token=***`；`-Dsecret=s` → `-Dsecret=***`；`-Jthreads=50` 不匹配。
 */
const FLAG_KV_RE = new RegExp(
  `((?:^|[\\s"'(\\[{,;])(?:--|-J|-D|-)(?:${SENSITIVE_KEYS})\\b\\s*[:=]\\s*)${KV_VALUE}`, 'gi');
/** 普通 `key=value` / `key: value`（v1 规则；值新增带引号形态：`token="abc"` → `token="***"`） */
const KV_RE = new RegExp(`(\\b(?:${SENSITIVE_KEYS})\\b\\s*[:=]\\s*)${KV_VALUE}`, 'gi');
const PHONE_RE = /(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g;
const IDCARD_RE = /(?<!\d)(\d{3})\d{13}(\d[\dXx])(?!\d)/g;
const EMAIL_RE = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

function hasVar(v) { return /\$\{[^}]+\}/.test(String(v || '')); }

function maskValue(v) {
  const s = String(v == null ? '' : v);
  if (!s.trim()) return s;
  if (hasVar(s)) return s; // 变量引用保留
  return MASK;
}

/** 命中值统一打码：带引号的值保留引号只打码内部（`"a b"` → `"***"`）；裸值同 maskValue */
function maskToken(v) {
  const s = String(v == null ? '' : v);
  if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0]) {
    return s[0] + maskValue(s.slice(1, -1)) + s[0];
  }
  return maskValue(s);
}

/** 单行脱敏 */
function redactLine(line) {
  let s = String(line == null ? '' : line);
  if (!s) return s;

  // 1) JSON 风格："token": "值"
  s = s.replace(JSON_KEY_RE, (m, p, v) => p + '"' + maskValue(v) + '"');
  // 2) 头风格：Authorization 只打码凭据（保留 scheme 与行尾）；Cookie 占整行剩余
  s = s.replace(HEADER_AUTH_RE, (m, p, v, rest) => p + maskValue(v) + (rest || ''));
  s = s.replace(HEADER_COOKIE_RE, (m, p, v) => p + maskValue(v));
  // 3) 命令行参数形态（M4-F）：-Jpassword=abc / --token=xyz / -Dsecret=…（-Jthreads=50 这类正常参数不动）
  s = s.replace(FLAG_KV_RE, (m, p, v) => p + maskToken(v));
  // 4) key=value / key: value（普通形态；值带引号时保留引号只打码内部）
  s = s.replace(KV_RE, (m, p, v) => p + maskToken(v));
  // 5) 手机号 / 证件 / 邮箱
  s = s.replace(PHONE_RE, '$1****$2');
  s = s.replace(IDCARD_RE, '$1*************$2');
  s = s.replace(EMAIL_RE, '$1***$2');
  return s;
}

/** 多行文本逐行脱敏（保留换行） */
function redactText(text) {
  return String(text == null ? '' : text).split('\n').map(redactLine).join('\n');
}

module.exports = { MASK, redactLine, redactText };
