/**
 * 元素库 POM JSON 的导出/导入（与 vault 加密备份**完全解耦**）。
 *
 * 放在 `elementPaste/` 下是有意的：这一目录已经是「外部产物 → 元素库行」的唯一解析器集合
 * （Playwright / Recorder / HTML），POM JSON 只是第四种输入/输出格式；复用同一处
 * `normalizeLocatorKind` / `validatePage` / `cleanPageForWrite` 口径，不新写第二套字段校验。
 *
 * 三条硬约束：
 * 1. **文件带 format 标记**：导出一定是 `format:'pom-element-lib'`，导入拒绝其它 JSON，
 *    避免用户把密码备份 JSON 当元素库导进来（那是另一套字段与另一套风险）；
 * 2. **不写库**：本模块只产出 `{pages}`，写盘/写 vault 由 ExportPage / ImportPage 走既有
 *    `dialogOpenFile + readTextFile` 和 `wsGet/wsSet`；
 * 3. **字段白名单**：`baseUrl` / `kind` / `role` 必留，元素 id 透传或补新，试跑字段
 *    （`hitCount` / `checkedAt`）原样保留，人工编辑的定位器一字不改。
 */

import { newId } from '../../id';
import { POM_LOCATOR_KINDS, normalizeLocatorKind } from '../pageobject';
import type { PomLocatorKind } from '../pageobject';
import {
  cleanPageForWrite, MAX_PAGES, normalizeMethodName, normalizePageKinds, validatePage,
} from '../../../components/codegen/pomModel';
import type { PomElementRow, PomPage } from '../../../components/codegen/pomModel';

/** 导出格式标记（不要改成 vault 备份的格式名） */
export const POM_JSON_FORMAT = 'pom-element-lib';
export const POM_JSON_VERSION = 1;

export interface PomLibExport {
  format: typeof POM_JSON_FORMAT;
  version: number;
  exportedAt: string;
  /** 页面里第一条的 baseUrl，便于文件肉眼核对；逐页 baseUrl 仍保留在 pomPages 里 */
  baseUrl: string;
  pomPages: PomPage[];
}

/** 导出前不做脱敏：元素库定位器不含密码，但录制产物可能含键入值——那是另一个文件 */
export function buildPomExport(pages: PomPage[], exportedAt = new Date().toISOString()): PomLibExport {
  const clean = pages.map((p) => cleanPageForWrite(p));
  return {
    format: POM_JSON_FORMAT,
    version: POM_JSON_VERSION,
    exportedAt,
    baseUrl: clean[0]?.baseUrl || '',
    pomPages: clean,
  };
}

export type PomImportResult =
  | { ok: true; pages: PomPage[]; warnings: string[] }
  | { ok: false; error: string };

function pageKey(page: PomPage): string {
  return `${String(page.name || '').trim()}|${String(page.baseUrl || '').trim().replace(/\/+$/, '')}`;
}

/**
 * 文本 → 元素库页面（纯函数，不写库）。
 *
 * 兼容「本工具导出的带格式标记对象」与「只有 pomPages 数组的裸对象」两种形态；
 * 后者是给历史手工整理的文件留的口子，字段校验仍然一视同仁。
 */
export function parsePomImport(text: string): PomImportResult {
  let raw: unknown;
  try {
    raw = JSON.parse(String(text ?? ''));
  } catch {
    return { ok: false, error: '文件不是合法的 JSON（用「导出元素库 JSON」生成的文件重试）' };
  }

  let pagesRaw: unknown;
  let topBaseUrl = '';
  if (Array.isArray(raw)) {
    pagesRaw = raw;
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (obj.format !== undefined && obj.format !== POM_JSON_FORMAT) {
      return { ok: false, error: `这不是元素库 JSON（format=${String(obj.format)}），不会当成密码备份导入` };
    }
    if (typeof obj.version === 'number' && obj.version > POM_JSON_VERSION) {
      return { ok: false, error: `文件版本 ${obj.version} 高于当前支持的 ${POM_JSON_VERSION}，请升级后再导入` };
    }
    if (typeof obj.baseUrl === 'string') topBaseUrl = obj.baseUrl;
    pagesRaw = obj.pomPages;
  }
  if (!Array.isArray(pagesRaw)) {
    return { ok: false, error: '缺少 pomPages 数组（元素库 JSON 必须包含 pomPages）' };
  }
  if (!pagesRaw.length) return { ok: false, error: '文件里没有页面（pomPages 为空）' };
  if (pagesRaw.length > MAX_PAGES) {
    return { ok: false, error: `文件里有 ${pagesRaw.length} 个页面，超过上限 ${MAX_PAGES}` };
  }

  const warnings: string[] = [];
  const result: PomPage[] = [];
  for (let i = 0; i < pagesRaw.length; i += 1) {
    const p = pagesRaw[i] as Record<string, unknown>;
    const at = `第 ${i + 1} 个页面`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, error: `${at}：不是对象` };
    if (typeof p.name !== 'string' || typeof p.baseUrl !== 'string') {
      return { ok: false, error: `${at}：缺少 name 或 baseUrl 字段` };
    }
    if (!Array.isArray(p.elements)) return { ok: false, error: `${at}：缺少 elements 数组` };

    const elements: PomElementRow[] = [];
    for (let j = 0; j < p.elements.length; j += 1) {
      const e = p.elements[j] as Record<string, unknown>;
      if (!e || typeof e !== 'object' || Array.isArray(e)) return { ok: false, error: `${at} 第 ${j + 1} 个元素：不是对象` };
      if (typeof e.name !== 'string' || typeof e.locator !== 'string') {
        return { ok: false, error: `${at} 第 ${j + 1} 个元素：缺少 name 或 locator 字段` };
      }
      const kind = normalizeLocatorKind(e.kind as PomLocatorKind);
      if (kind !== e.kind && e.kind !== undefined && e.kind !== '') {
        warnings.push(`${at} 第 ${j + 1} 个元素的 kind「${String(e.kind)}」已归一为「${kind}」`);
      }
      const source = e.source === 'paste' || e.source === 'manual' || e.source === 'recorder'
        ? e.source : undefined;
      if (e.source !== undefined && !source) {
        warnings.push(`${at} 第 ${j + 1} 个元素的 source「${String(e.source)}」已忽略`);
      }
      /*
       * 1.41.2（A-04）：**导出/导入对称** —— 导出侧 `buildPomExport` 走 `cleanPageForWrite`，
       * 白名单里含 `methodName`；导入侧原来按元素白名单重建对象，不读它 →
       * 「导出元素库 JSON → 导入」静默丢掉全部显式方法名，且没有任何告警。
       *
       * 现在读回并过同一个 `normalizeMethodName`（与写端/弹层同一 pipeline，不新写判定）；
       * 非法值不落键、压一条带元素定位的 warning —— 不静默，也不把脏值写进库。
       */
      const methodRaw = typeof e.methodName === 'string' ? e.methodName : '';
      const method = methodRaw.trim() ? normalizeMethodName(methodRaw) : null;
      if (methodRaw.trim() && method && !method.ok) {
        warnings.push(
          `${at} 第 ${j + 1} 个元素的 methodName「${methodRaw}」已忽略：${method.error}`,
        );
      }
      elements.push({
        ...(typeof e.id === 'string' && e.id ? { id: e.id } : { id: newId('el-') }),
        name: e.name,
        locator: e.locator,
        kind,
        ...(kind === 'role' ? { role: String(e.role ?? '') } : {}),
        ...(source ? { source } : {}),
        ...(typeof e.note === 'string' ? { note: e.note } : {}),
        ...(typeof e.hitCount === 'number' ? { hitCount: e.hitCount } : {}),
        ...(typeof e.checkedAt === 'string' ? { checkedAt: e.checkedAt } : {}),
        ...(method && method.ok && method.value ? { methodName: method.value } : {}),
      });
    }

    const page: PomPage = {
      id: typeof p.id === 'string' && p.id ? p.id : newId('pom-'),
      name: p.name,
      baseUrl: p.baseUrl.trim() || topBaseUrl,
      ...(typeof p.className === 'string' ? { className: p.className } : {}),
      ...(typeof p.note === 'string' ? { note: p.note } : {}),
      ...(p.waitPolicy === 'load' ? { waitPolicy: 'load' as const } : {}),
      elements,
      updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : new Date().toISOString(),
    };
    result.push(normalizePageKinds(cleanPageForWrite(page)));
  }

  // 全量校验一次：重复页面名、baseUrl 格式、role 可访问名、pw 换行等全部沿用 validatePage
  for (let i = 0; i < result.length; i += 1) {
    const message = validatePage(result[i], result);
    if (message) return { ok: false, error: `第 ${i + 1} 个页面：${message}` };
  }

  // 页面 id 重复会让后续「按 id 覆盖」误伤无关页面：直接拒绝，不猜
  const ids = new Set<string>();
  for (const page of result) {
    if (ids.has(page.id)) return { ok: false, error: `页面 id 重复：${page.id}` };
    ids.add(page.id);
  }
  return { ok: true, pages: result, warnings };
}

/* ================================================================
   冲突提示与合并（导入前的显式选择，默认 skip —— 不悄悄覆盖）
   ================================================================ */

export type PomConflictStrategy = 'skip' | 'overwrite' | 'replace';

export interface PomConflict {
  name: string;
  reason: string;
  existingId: string;
  incomingId: string;
}

export function findPomConflicts(incoming: PomPage[], existing: PomPage[]): PomConflict[] {
  const out: PomConflict[] = [];
  for (const page of incoming) {
    const hit = existing.find((p) => p.id === page.id || pageKey(p) === pageKey(page));
    if (!hit) continue;
    const reason = hit.id === page.id ? '页面 id 相同' : '页面名 + 地址相同';
    out.push({ name: page.name, reason, existingId: hit.id, incomingId: page.id });
  }
  return out;
}

/** 按用户选的策略合并；返回数组保持「现有在前、新增在后」的稳定顺序 */
export function mergePomPages(
  incoming: PomPage[], existing: PomPage[], strategy: PomConflictStrategy,
): PomPage[] {
  if (strategy === 'replace') return incoming.slice();
  if (strategy === 'skip') {
    const conflicts = new Set(findPomConflicts(incoming, existing).map((c) => c.incomingId));
    return [...existing, ...incoming.filter((p) => !conflicts.has(p.id))];
  }
  const replaced = new Set<string>();
  const keep = existing.map((p) => {
    const hit = incoming.find((x) => x.id === p.id || pageKey(x) === pageKey(p));
    if (!hit) return p;
    replaced.add(hit.id);
    return hit;
  });
  return [...keep, ...incoming.filter((p) => !replaced.has(p.id))];
}

/** 下拉/文案共用的一份标签（不许两处各写一遍） */
export const POM_CONFLICT_LABEL: Record<PomConflictStrategy, string> = {
  skip: '跳过重复（保留现有页面）',
  overwrite: '覆盖更新（用文件里的页面替换同名/同 id 页面）',
  replace: '整库替换（先清空现有元素库，只留文件里的页面）',
};

/** 导入弹窗里展示 kind 清单的辅助：从唯一真源生成，不手写第二份 */
export const POM_KIND_LABELS: ReadonlyArray<{ id: PomLocatorKind; label: string }> = POM_LOCATOR_KINDS;
