import React, { useCallback, useEffect, useMemo, useRef } from 'react';

/**
 * 带行号的代码文本域（2026-12-15 U4）。
 *
 * 从 CodeLab 的 gutter 实现抽出来，CodeLab / SQL 片段 / 笔记 / OpenAPI 文本共用同一套口径：
 *   1. 行号栏是独立的 overflow:hidden 容器，内容是**一整块 `1\n2\n3…` 文本**（单个 <pre>），
 *      与 textarea 用同一组字号 / 行高 / 顶部内距，逐行严格对齐，空行也不会错位；
 *   2. textarea 是唯一滚动权威：onScroll 时把 scrollTop 单向同步给行号栏；
 *      行号栏是 textarea 的兄弟节点，不参与横向滚动，横向滚动时天然钉住；
 *   3. textarea 默认 wrap="off"（不折行），一行源码 = 一行视觉行，行号才对得上；
 *   4. 宽度按最大行号位数走 CSS 变量 --ln-digits（最多 5 位），不靠写死 46px 碰运气。
 */
export interface LineNumberedCodeProps
  extends Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange' | 'wrap'> {
  value: string;
  onValueChange?: (next: string) => void;
  /** 外部需要读取 selectionStart / 聚焦时传入（与内部 ref 合并） */
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  /** 外层容器额外类名（如 codelab-editor / line-code--boxed） */
  wrapperClassName?: string;
  /** 行号栏额外类名（如 codelab-gutter） */
  gutterClassName?: string;
  /** textarea 额外类名（如 codelab-code / code-input） */
  textareaClassName?: string;
  /** 'off'（默认，不折行）| 'soft' */
  wrap?: 'off' | 'soft' | 'hard';
}

export function LineNumberedCode({
  value,
  onValueChange,
  textareaRef,
  wrapperClassName,
  gutterClassName,
  textareaClassName,
  wrap = 'off',
  onScroll,
  ...rest
}: LineNumberedCodeProps) {
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const ownRef = useRef<HTMLTextAreaElement | null>(null);

  const setRef = useCallback((el: HTMLTextAreaElement | null) => {
    ownRef.current = el;
    if (textareaRef) textareaRef.current = el;
  }, [textareaRef]);

  const text = typeof value === 'string' ? value : String(value ?? '');
  const lineCount = useMemo(() => text.split('\n').length, [text]);
  const lineNumbers = useMemo(
    () => Array.from({ length: Math.max(1, lineCount) }, (_, i) => String(i + 1)).join('\n'),
    [lineCount],
  );
  const digits = Math.min(5, Math.max(2, String(Math.max(1, lineCount)).length));

  const syncGutter = useCallback(() => {
    const ta = ownRef.current;
    const gut = gutterRef.current;
    if (ta && gut) gut.scrollTop = ta.scrollTop;
  }, []);

  // 内容变化（增删行 / 载入片段）后重新对齐一次，避免换行后滚到一半错位
  useEffect(() => {
    syncGutter();
  }, [text, syncGutter]);

  return (
    <div
      className={`line-code${wrapperClassName ? ' ' + wrapperClassName : ''}`}
      style={{ ['--ln-digits' as string]: digits } as React.CSSProperties}
    >
      <div
        ref={gutterRef}
        className={`line-code-gutter${gutterClassName ? ' ' + gutterClassName : ''}`}
        aria-hidden="true"
      >
        <pre className="line-code-gutter-inner">{lineNumbers}</pre>
      </div>
      <textarea
        {...rest}
        ref={setRef}
        className={`line-code-area${textareaClassName ? ' ' + textareaClassName : ''}`}
        value={text}
        wrap={wrap}
        spellCheck={rest.spellCheck ?? false}
        onChange={(e) => onValueChange?.(e.target.value)}
        onScroll={(e) => {
          syncGutter();
          onScroll?.(e);
        }}
      />
    </div>
  );
}

export default LineNumberedCode;
