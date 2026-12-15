/**
 * JSON 自动美化（2026-12-15 U3b，纯函数）。
 *
 * 规则（与上游 v1.3.3–1.3.6 同口径）：
 *   · 能 JSON.parse 且结果是对象 / 数组 → 按 2 空格 stringify 后返回；
 *   · 解析失败（纯文本 / 半截 JSON）→ 原样返回，不硬改用户原文；
 *   · 标量（数字 / 字符串 / 布尔 / null）→ 原样返回，它们本来就没有缩进可言；
 *   · 空白原文 → 原样返回。
 * 幂等：已经美化过的 JSON 再跑一次结果逐字符不变。
 */
export function prettyRaw(raw: unknown): string {
  const text = raw == null ? '' : String(raw);
  if (!text.trim()) return text;
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== 'object') return text;
    return JSON.stringify(value, null, 2);
  } catch {
    return text;
  }
}
