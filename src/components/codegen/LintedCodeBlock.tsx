/**
 * 生成物预览代码块（带体检命中行标记）。
 *
 * 与 `ui.tsx` 的 `CodeBlock` 同构（`.dev-scroll > .tb-pre.dev-code > .dev-code-line >
 * .dev-code-ln`），唯一差别：命中体检规则的行在**行号列**上加 severity 色标（● + 彩色行号），
 * 用 `var(--danger)/var(--warning)/var(--text-muted)` 三档主题令牌 —— 严重 / 警告 / 提醒。
 *
 * 「只提示不改一个字符」：高亮用的仍是原文，复制 / 保存走调用方的完整原文，本组件不碰内容。
 * 之所以不直接给 `CodeBlock` 加 prop：本轮协作边界不改 `src/components/ui.tsx`，
 * 故在 codegen/ 内做一层薄封装，结构与类名保持一致，回归脚本仍按原选择器取行。
 */
import React, { useMemo, useState } from 'react';
import { highlightCode, type CodeLang } from '../../utils/codeHighlight';
import type { LintFinding, LintSeverity } from '../../utils/codegen/codeLint';

const DEFAULT_FOLD = 400;

/** 三档严重度 → 主题令牌（严重 / 警告 / 提醒） */
export const LINT_SEVERITY_COLOR: Record<LintSeverity, string> = {
  high: 'var(--danger)',
  mid: 'var(--warning)',
  low: 'var(--text-muted)',
};

/** 三档严重度 → 中文短名（行号 title 提示用） */
export const LINT_SEVERITY_LABEL: Record<LintSeverity, string> = {
  high: '严重',
  mid: '警告',
  low: '提醒',
};

/** 命中同一行时取最高档显示 */
export function worstSeverity(list: LintSeverity[]): LintSeverity | null {
  if (list.includes('high')) return 'high';
  if (list.includes('mid')) return 'mid';
  if (list.includes('low')) return 'low';
  return null;
}

function normalizeCap(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_FOLD;
}

export interface LintedCodeBlockProps {
  code: string;
  lang?: CodeLang | string;
  /** 当前文件的体检命中（按 line 定位；line<=0 的忽略） */
  findings?: readonly LintFinding[];
  showLineNumbers?: boolean;
  maxLines?: number;
}

export function LintedCodeBlock({
  code,
  lang,
  findings = [],
  showLineNumbers = true,
  maxLines = DEFAULT_FOLD,
}: LintedCodeBlockProps) {
  const [expanded, setExpanded] = useState(false);
  const limit = normalizeCap(maxLines);
  const cap = expanded ? Number.POSITIVE_INFINITY : limit;
  const hl = useMemo(() => highlightCode(code, lang, { maxLines: cap }), [code, lang, cap]);

  /** 行号 → 该行最严重档 + 命中规则短名（title 提示） */
  const marks = useMemo(() => {
    const m = new Map<number, { severity: LintSeverity; rules: string[] }>();
    for (const f of findings) {
      if (!f || !f.line || f.line < 1) continue;
      const prev = m.get(f.line);
      const rules = prev ? prev.rules : [];
      if (f.ruleId && !rules.includes(f.ruleId)) rules.push(f.ruleId);
      const severity = worstSeverity(prev ? [prev.severity, f.severity] : [f.severity]);
      if (severity) m.set(f.line, { severity, rules });
    }
    return m;
  }, [findings]);

  const hasMore = hl.totalLines > limit;

  return (
    <>
      <div className="dev-scroll">
        <pre className="tb-pre dev-code">
          {hl.lines.map((line) => {
            const mark = marks.get(line.no);
            const color = mark ? LINT_SEVERITY_COLOR[mark.severity] : undefined;
            const title = mark
              ? `${LINT_SEVERITY_LABEL[mark.severity]}：${mark.rules.join('、')}（第 ${line.no} 行）`
              : undefined;
            return (
              <span
                className="dev-code-line"
                key={line.no}
                data-lint-severity={mark?.severity}
                data-lint-line={mark ? line.no : undefined}
              >
                <span
                  className="dev-code-ln"
                  aria-hidden={showLineNumbers ? undefined : true}
                  title={title}
                  data-lint-mark={mark ? mark.severity : undefined}
                  style={color ? { color, fontWeight: 700 } : undefined}
                >
                  {showLineNumbers ? `${mark ? '●' : ''}${line.no}` : ''}
                </span>
                <span>
                  {line.tokens.map((t, i) => (t.cls ? <span key={i} className={t.cls}>{t.text}</span> : t.text))}
                </span>
              </span>
            );
          })}
        </pre>
      </div>
      {hasMore && (
        <div className="dev-banner is-info">
          <div className="text-sm">
            {expanded
              ? `已全部展开（共 ${hl.totalLines} 行）`
              : `已显示前 ${limit} 行（共 ${hl.totalLines} 行）`}
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-expanded={expanded}
            aria-label={expanded ? '收起' : '展开全部'}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '收起' : `展开全部（共 ${hl.totalLines} 行）`}
          </button>
        </div>
      )}
    </>
  );
}

export default LintedCodeBlock;
