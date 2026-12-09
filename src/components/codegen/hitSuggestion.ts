/**
 * 命中多个时的「收窄建议」（借鉴清单 C3，P1）。
 *
 * 场景：一条定位器在页面上命中 3 个元素（点验面板会如实告诉你「命中 3」并把 3 个都框出来），
 * 但真正想点的只有一个。上游 v0.66 的做法是另起一行给建议「加 `|nth=0` 或 `|has-text=关键字`」；
 * **本项目不抄 `|` 后缀语法**（那是平台私有语法，浏览器不认，见借鉴清单 D3），
 * 而是改成「转成 Playwright 链并补 `.nth(i)`」—— 点一下就写进定位器、`kind` 变 `pw`，
 * 生成物与 Playwright 里都是同一句，不存在两套语法。
 *
 * 本文件是纯函数：只做字符串拼装，不碰 IPC / 不碰 React，便于单测钉住「拼出来的链能被点验解析」。
 */

import type { PomElementRow } from './pomModel';

/** 定位方式里需要 `page.locator(...)` 包一层的那几种 */
const LOCATOR_KINDS = new Set(['css', 'xpath']);

/**
 * 把值包成 JS 字符串字面量。
 *
 * 两个引号都有时**返回空串、放弃生成**：`pwChainPlan` 的 `parseLiteralArgs` 不认转义序列，
 * 硬拼一个 `'a\'b"c'` 只会生成一条连自己都解析不了的链（用户拿到的是一句「暂不支持」，
 * 比不给建议更糟）。放弃时面板不显示这条建议，用户仍可手写。
 */
function quote(value: string): string {
  const s = String(value ?? '');
  if (!s) return '';
  if (!s.includes("'")) return `'${s}'`;
  if (!s.includes('"')) return `"${s}"`;
  return '';
}

/**
 * 把一条元素改写成等价的 Playwright 链（不含索引）。
 *
 * @returns 链文本；`kind` 不认识 / 定位器为空 / 引号冲突时回 `''`（调用方据此不显示建议）
 */
export function pwChainOf(el: Pick<PomElementRow, 'kind' | 'locator' | 'role'>): string {
  const kind = String(el.kind || 'css');
  const loc = String(el.locator ?? '').trim();
  if (!loc) return '';
  if (kind === 'pw') return loc;
  if (LOCATOR_KINDS.has(kind)) {
    const q = quote(kind === 'xpath' ? `xpath=${loc}` : loc);
    return q ? `page.locator(${q})` : '';
  }
  const q = quote(loc);
  if (!q) return '';
  switch (kind) {
    case 'text':
      return `page.getByText(${q})`;
    case 'label':
      return `page.getByLabel(${q})`;
    case 'placeholder':
      return `page.getByPlaceholder(${q})`;
    case 'testid':
      return `page.getByTestId(${q})`;
    case 'alttext':
      return `page.getByAltText(${q})`;
    case 'title':
      return `page.getByTitle(${q})`;
    case 'role': {
      // 数据模型：`locator` 存**角色**、`role` 存**可访问名**（与 `pageobject.ts` 一致，别写反）
      const nameQ = quote(String(el.role ?? '').trim());
      return nameQ ? `page.getByRole(${q}, { name: ${nameQ} })` : '';
    }
    default:
      return '';
  }
}

/** 链末尾已有的收窄调用（重复点建议时不许叠成 `.nth(0).nth(2)`） */
const TAIL_NARROW_RE = /\.(?:first\(\)|last\(\)|nth\(\d+\))$/;

/**
 * 「收窄到第 n 个」的建议：`{kind:'pw', locator:'…nth(n)'}`；生成不出链时回 `null`。
 *
 * @param el   当前元素（草稿里的那条）
 * @param nth  0 基序号
 */
export function suggestionForNth(
  el: Pick<PomElementRow, 'kind' | 'locator' | 'role'>,
  nth: number
): { kind: 'pw'; locator: string } | null {
  const base = pwChainOf(el);
  if (!base) return null;
  const n = Math.floor(Number(nth));
  if (!Number.isFinite(n) || n < 0) return null;
  const trimmed = base.replace(TAIL_NARROW_RE, '');
  if (!trimmed) return null;
  return { kind: 'pw', locator: `${trimmed}.nth(${n})` };
}

/**
 * 面板上「收窄」一排按钮的序号：命中 3 个给 0/1/2，命中 30 个只给前 5 个。
 *
 * 为什么有上限：一排 30 个按钮把整行挤爆，而用户真正要的通常是「第一个」或「其中少数几个」；
 * 5 个之后再要收窄，直接改定位器（加 `hasText` / 更具体的 css）比点按钮快。
 */
export function narrowOptions(total: number, max = 5): number[] {
  const n = Math.max(0, Math.floor(Number(total) || 0));
  return Array.from({ length: Math.min(n, Math.max(1, max)) }, (_, i) => i);
}
