/**
 * 生成物预览与保存（两页签共用）
 *
 * GeneratedFilesView 只负责展示 / 复制 / 「保存此文件」；保存通道 saveJavaFile 也在这里。
 *
 * 来源：t41 把 `src/pages/CodeGen.tsx`（1098 行）按 `docs/拆分-渲染层.md` §3.1 拆开。
 * **纯搬运**：逻辑、文案、IPC 调用一字未改；除本文件头与 import 外，剩下的行都来自原文件对应行段。
 */

import React, { useMemo, useState } from 'react';
import { Icons } from '../ui';
import { copyPlain } from '../../utils/clipboard';
import { langFromPath } from '../../utils/codeHighlight';
import type { GeneratedFile } from '../../utils/codegen/escape';
import { lintGeneratedCode, RULE_LABELS } from '../../utils/codegen/codeLint';
import { LintedCodeBlock, LINT_SEVERITY_COLOR, LINT_SEVERITY_LABEL } from './LintedCodeBlock';

/** 静态体检明细最多展示多少条（超出必须说明「另有 X 条未展示」，不许静默截断） */
const LINT_SHOW_MAX = 20;

/* ================================================================
   保存（两页签共用）
   ================================================================ */

/**
 * 保存一个生成的 Java 文件。
 *
 * **为什么不走 `file:save-text`（既有 `saveText` 桥）**：那个通道会**给文件加 UTF-8 BOM**
 * （`electron/ipc-api.js` 里 `fs.writeFileSync(path, '\uFEFF' + content)`，本来是给导出 CSV
 * 让 Excel 认编码用的）。`.java` 带 BOM 直接编译失败 —— 实测：
 * `javac` → `错误: 非法字符: '\ufeff'` + `需要 class、interface、enum 或 record`，exit 1。
 * 也就是说：界面上看着「保存成功」，用户拿到的文件却编不过，而「生成物必须能过 javac」是硬要求。
 *
 * 所以这里改成 `dialogSaveFile`（选路径）+ `fileWrite`（原样写，不加 BOM）。
 * 两个都是**既有 IPC**（[C-81] 零新增），DataGenerator 的导出也是这条组合。
 * 主进程的 `file:save-text` 属他人 inScope，本批不改，已在回执与验收文档点名。
 */
export async function saveJavaFile(
  file: GeneratedFile,
  defaultName: string,
  addToast: (msg: string, type?: 'info' | 'success' | 'error') => void,
  setSavedAt: React.Dispatch<React.SetStateAction<Record<string, string>>>,
): Promise<void> {
  const pick = await window.electronAPI.dialogSaveFile({
    defaultName: defaultName || 'Generated.java',
    filters: [{ name: 'Java 源文件', extensions: ['java'] }],
  });
  if (pick.canceled || !pick.filePath) return; // 用户取消不是错误（[C-03]）
  const r = await window.electronAPI.fileWrite({ filePath: pick.filePath, content: file.content });
  if (!r.success) {
    addToast(r.error || '保存失败', 'error');
    return;
  }
  setSavedAt((prev) => ({ ...prev, [file.path]: pick.filePath as string }));
  addToast(`已保存到 ${pick.filePath}`, 'success');
}

/* ================================================================
   生成物预览（两页签共用）
   ================================================================ */

export function GeneratedFilesView({
  files,
  defaultSaveName,
  onSave,
}: {
  files: GeneratedFile[];
  defaultSaveName: string;
  onSave: (file: GeneratedFile, defaultName: string) => void;
}) {
  const [idx, setIdx] = useState(0);
  const safeIdx = Math.min(idx, Math.max(0, files.length - 1));
  const file = files[safeIdx];
  // 静态体检（F3）：只提示，不改生成内容。按文件名排序，展示全部文件的提示（含文件名）
  const lintFindings = useMemo(
    () => lintGeneratedCode((Array.isArray(files) ? files : []).map((f) => ({ name: f.path, content: f.content }))),
    [files],
  );
  /** 只把「当前这个文件」的命中标到预览行号列；复制 / 保存仍拿完整原文，一个字符不改 */
  const fileFindings = useMemo(
    () => (file ? lintFindings.filter((f) => f.file === file.path) : []),
    [lintFindings, file],
  );
  if (!file) return null;

  const base = file.path.split('/').pop() || defaultSaveName;

  return (
    <div>
      {/* 1.36.0（B5）：这里原来是一条 `.tabs` + `role=tablist` + `.tab2`（第二处 tablist）。
          合并成「代码工具」后，元素库页签里再嵌一条 tablist 就成了**同页两个 tablist 嵌套**，
          而且它们切换的是同一段代码预览 —— 不是页签，是「选择哪一个文件」。所以降级成按钮组：
          保留 `.tool-tabs`（可换行卡片容器的既有类）与 `.tab2`（按钮外观，回归脚本按文字点，
          类名不能改），去掉 `role=tablist` / `role=tab` / `aria-selected`，改用
          `aria-pressed` 表达「当前选中哪个文件」。 */}
      {files.length > 1 && (
        <div className="tool-tabs" role="group" aria-label="生成的文件（选择要预览/保存的这一个）">
          {files.map((f, i) => (
            <button
              key={f.path}
              type="button"
              aria-pressed={i === safeIdx}
              className={`tab2${i === safeIdx ? ' is-active' : ''}`}
              onClick={() => setIdx(i)}
            >
              <span>{f.path.split('/').pop()}</span>
            </button>
          ))}
        </div>
      )}

      {/* 代码块自带 `.dev-scroll`（`.dev-scroll > .dev-code` 的 max-height:none 依赖 pre 是
          它的直接子元素，包装不能交给调用方 —— 见 ui.tsx 里 CodeBlock 的注释）。
          所以这里不再包一层、也不再写内联 maxHeight。 */}
      <LintedCodeBlock
        code={file.content}
        lang={langFromPath(file.path)}
        findings={fileFindings}
      />

      {/* F3 静态体检：有提示才展开成提示条（复用 .dev-banner is-warn），0 条只留一行极淡文字，不喧宾夺主 */}
      {lintFindings.length > 0 ? (
        <div className="dev-banner is-warn mt-8" role="status" data-el="codegen-lint">
          <Icons.bug size={14} />
          <div className="text-sm">
            <div>
              静态体检（仅提示，不改生成内容）：{lintFindings.length} 条
            </div>
            <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
              {lintFindings.slice(0, LINT_SHOW_MAX).map((f, i) => (
                <li key={`${f.file}-${f.ruleId}-${f.line}-${i}`} data-rule={f.ruleId} data-lint-line={f.line} data-severity={f.severity}>
                  <span className="text-muted">{f.file.split('/').pop() || f.file}:{f.line}</span>
                  {' · '}
                  <b style={{ color: LINT_SEVERITY_COLOR[f.severity] }}>
                    [{LINT_SEVERITY_LABEL[f.severity]}] {RULE_LABELS[f.ruleId]}
                  </b>（{f.ruleId}）：{f.message}
                  <span className="text-muted"> 建议：{f.hint}</span>
                </li>
              ))}
            </ul>
            {lintFindings.length > LINT_SHOW_MAX && (
              <div className="text-muted">
                另有 {lintFindings.length - LINT_SHOW_MAX} 条未展示（最多展示 {LINT_SHOW_MAX} 条）
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="text-sm text-muted mt-8" data-el="codegen-lint-ok">
          静态体检：0 条提示
        </div>
      )}

      {/* `.tool-inline` 自带 display:flex / align-items:center / gap:8 / flex-wrap:wrap
          （pages.css:820），原来那四行内联里只有 marginTop 是它没覆盖的 → 换 `.mt-8`。
          「撑开两侧」用既有工具类 `.flex-1`（原来那个 `spacer` 类在三份样式表里没有任何
          规则，是死类名，去掉不丢东西）。 */}
      <div className="tool-inline mt-8">
        <span className="dev-tag is-unverified">
          <Icons.bug size={13} />
          未编译验证
        </span>
        <span className="text-sm text-muted">
          生成物没有走本机 javac，能打开不等于能编译（golden 通过 ≠ 编译通过，[C-106]）。
        </span>
        <span className="flex-1" />
        <button className="btn btn-ghost btn-sm" onClick={() => void copyPlain(file.content)}>
          <Icons.copy size={13} /> 复制此文件
        </button>
        <button className="btn btn-primary btn-sm" onClick={() => onSave(file, base)}>
          <Icons.download size={13} /> 保存此文件
        </button>
      </div>
      {/* 原来是内联 marginTop:4（不在 8 的格上）→ `.mt-8`，与全站间距口径一致 */}
      <div className="text-sm text-muted mt-8">
        {file.path}
        {files.length > 1 ? ' · 多文件请逐个保存（本版本不打包 zip）' : ''}
      </div>
    </div>
  );
}