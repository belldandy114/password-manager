/**
 * 粘贴导入元素（1.36.0 / B6-B，渲染层契约 §6.2）。
 *
 * 三种输入格式（自动识别，也可手动改选解析器）：
 * 1. **DevTools Recorder 导出的 JSON** —— `steps[].selectors`；
 * 2. **Playwright codegen 脚本** —— `getByRole/getByText/locator` 链；
 * 3. **Elements 面板复制的 HTML** —— 按 id / aria-label / class 推定 css。
 *
 * 三条硬规矩（契约 §6.2，破一条这功能就变成「悄悄写库」）：
 * - **不写库**：本组件只把勾选的行交回 `onImport`，写入由父组件走
 *   `cleanPageForWrite → trimPagesForWrite → 唯一一次 wsSet('pomPages')`；
 * - **不弹第二个确认框**：预览表本身就是确认；
 * - **认不出就写 0 条**：固定文案 + 导入按钮禁用，不猜、不降级成「随便加几行」。
 *
 * 预览表 6 列（表头逐字，顺序固定）：☑ / 名称 / 类型 / 定位器 / 来源判定 / 依据+重复。
 * 「来源判定」用 `.dev-tag`：`确定`=is-ok、`推定`=is-warn、`无法识别`=is-unknown（压玻璃都 ≥3:1）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Modal } from '../Modal';
import { Icons } from '../ui';
import { KINDS, blankElement } from './pomModel';
import type { PomElementRow } from './pomModel';
import {
  detectElementPaste, parseBySource, parseRecorderFull,
  type ElementPasteCandidate, type PasteSource, type RecorderStepDraft, type RecorderParseResult,
} from '../../utils/codegen/elementPaste';
import { finalizeSteps, type DroppedStep, type UiStepRecord } from '../../utils/codegen/recorderSteps';

/** 解析器下拉的取值（`auto` = 自动识别，其余 = 手动指定） */
type SourceChoice = 'auto' | PasteSource;

/**
 * 「确认导入」一次交回去的东西（1.37.0 / [E3]）。
 *
 * `rows` 是元素行（id 在这一刻由 `blankElement()` 生成，契约 §5.5）；
 * `steps` 是**已经按 idMap 回填过 `elementId`** 的落库步骤；`dropped` 是「对应元素没导入」被丢掉的步骤。
 * 弹窗自己**不写库**——写库仍然只有父组件那一条 `ws:set` 路径。
 */
export interface PasteImportPayload {
  rows: PomElementRow[];
  steps: UiStepRecord[];
  dropped: DroppedStep[];
  /** 这一批解析里被 skip 的步骤（只读回显，界面已显示「N 步未入库」） */
  skipped: number;
}

const SOURCE_LABEL: Record<PasteSource, string> = {
  'recorder-json': 'DevTools Recorder JSON',
  'playwright-js': 'Playwright codegen 脚本',
  html: 'Elements HTML',
};

const CONFIDENCE_TEXT = { exact: '确定', guess: '推定', unknown: '无法识别' } as const;
const CONFIDENCE_CLS = { exact: 'is-ok', guess: 'is-warn', unknown: 'is-unknown' } as const;

/** 预览表里的一行：候选 + 用户的勾选与改名 */
interface Row {
  c: ElementPasteCandidate;
  /**
   * 1.37.0（[E3] / 契约 §5.5）：这条候选在 `RecorderParseResult.steps[].candidateKey` 里的键。
   * 它就是候选在解析结果里的下标字符串；`doImport()` 用它建 `idMap`，把元素 id 回填到步骤上。
   */
  candidateKey: string;
  name: string;
  checked: boolean;
  /** 与当前页已有元素 `kind+locator` 相同 → 默认不勾，并标出来 */
  duplicate: boolean;
}

export function PasteImportDialog({
  open,
  onClose,
  onImport,
  existing,
  remaining,
  initialText,
}: {
  open: boolean;
  onClose: () => void;
  onImport: (payload: PasteImportPayload) => void;
  /** 当前页已有的元素（只用于判重，不改任何数据） */
  existing: PomElementRow[];
  /** 还能加几条（MAX_ELEMENTS − 已有），用于超额提示 */
  remaining: number;
  /**
   * 1.39.0（契约 ③-16）：预填内容 —— 录制 `state==='done'` 后自动打开本弹窗时带上脚本全文。
   *
   * **可选、且不传时行为与 1.38 完全一致**（每次打开都是空白 + 焦点留在弹窗里，既有调用点零改动）：
   * 只有「刚录完、产物已自检通过」这一条路会传值，用户点「粘贴导入」进来仍是干净的空框
   * （父组件在关闭时把值清空，见 `ElementLibTab` 的 `onClose`）。
   *
   * 为什么预填后要聚焦文本框：用户从录制窗口切回来，下一个动作就是「看一眼/点识别」，
   * 光标落在框里（而不是弹窗的某个角落）能直接 `Ctrl+V` 覆盖或改，少一次点击。
   */
  initialText?: string;
}) {
  const [text, setText] = useState('');
  const [choice, setChoice] = useState<SourceChoice>('auto');
  /** 上一次识别/解析的结论（null = 还没点过「识别」） */
  const [result, setResult] = useState<{ source: PasteSource | null; reason: string } | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  /**
   * 1.37.0（[E3]）：这次解析出来的**录制步骤草稿**与被跳过的步骤。
   *
   * 只有「按 DevTools Recorder JSON 解析」时才有内容（另外两种格式没有 steps 序列，
   * 它们本来就只是元素来源）。`run()` 会整份替换它，避免上一份的步骤跟着新一次的导入走。
   */
  const [parsed, setParsed] = useState<RecorderParseResult>({ candidates: [], steps: [], skippedSteps: [] });
  /** t30 / R10：导入过程（finalizeSteps 抛错）的可见错误；空串 = 无错 */
  const [err, setErr] = useState('');

  /**
   * 预填值的 ref：effect 只随 `open` 跑（保持 1.38 的「打开即重置」语义），
   * 但又要读到**最新**的 `initialText`。把值放 ref 里可以同时满足两者 ——
   * 写成 `[open, initialText]` 的依赖会在「弹窗已打开、父组件又改了这个值」时把用户刚敲的内容冲掉。
   */
  const initialTextRef = useRef<string>('');
  initialTextRef.current = typeof initialText === 'string' ? initialText : '';
  const taRef = useRef<HTMLTextAreaElement | null>(null);

  // 每次打开都从「预填值或空白」开始：留着上次的粘贴内容，用户会以为「已经识别过了」
  useEffect(() => {
    if (!open) return;
    const seeded = initialTextRef.current;
    setText(seeded);
    setChoice('auto');
    setResult(null);
    setRows([]);
    setParsed({ candidates: [], steps: [], skippedSteps: [] });
    /*
     * 契约 ③-16：预填时把焦点放到文本框。放在一帧之后（`requestAnimationFrame`）是为了不跟
     * `Modal` 自己的「打开时把焦点放进弹窗」抢 —— 抢输的表现就是「文本预填了但光标不在框里」。
     * jsdom 没有 rAF 的帧序问题，但两边都留一个兜底（`setTimeout(..., 0)`）。
     */
    if (seeded) {
      const focus = () => { try { taRef.current?.focus(); } catch { /* 忽略：焦点不是功能判据 */ } };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focus);
      else setTimeout(focus, 0);
    }
  }, [open]);

  const dupKey = (kind: string, locator: string) => `${kind}|${String(locator ?? '').trim()}`;
  const existingKeys = useMemo(
    () => new Set(existing.map((el) => dupKey(el.kind, el.locator))),
    [existing],
  );

  const buildRows = (candidates: ElementPasteCandidate[]): Row[] => candidates.map((c, i) => {
    const duplicate = existingKeys.has(dupKey(c.kind, c.locator));
    return {
      c,
      // 与 `parseRecorderFull().steps[].candidateKey` 同源：都是「候选在解析结果里的下标」
      candidateKey: String(i),
      name: c.name,
      // 默认：确定的、推定的都勾；认不出的与重复的不勾（用户可手动勾）
      checked: c.confidence !== 'unknown' && !duplicate,
      duplicate,
    };
  });

  /**
   * 解析。`next` 与当前 `choice` 不同时表示用户刚改了下拉 —— 那是**只重解析、不重新识别**
   * （契约 §6.2：改选解析器不能偷偷把格式判成别的）。
   *
   * 1.37.0（[E3]）：Recorder JSON 这条分支改用 `parseRecorderFull()`（`parseRecorder` 现在是它的
   * 转调，两者候选逐条深相等），这样同一次解析里还能拿到 **steps 序列**与被 skip 的步骤。
   * 另外两种格式没有步骤序列，`parsed` 保持空。
   */
  const run = (next: SourceChoice = choice) => {
    const empty: RecorderParseResult = { candidates: [], steps: [], skippedSteps: [] };
    if (next === 'auto') {
      const r = detectElementPaste(text);
      setResult({ source: r.source, reason: r.reason });
      if (r.source === 'recorder-json') {
        const full = parseRecorderFull(text);
        setParsed(full);
        setRows(buildRows(full.candidates));
        return;
      }
      setParsed(empty);
      setRows(buildRows(r.candidates));
      return;
    }
    if (next === 'recorder-json') {
      const full = parseRecorderFull(text);
      setParsed(full);
      setResult({
        source: next,
        reason: full.candidates.length
          ? `按你选的「${SOURCE_LABEL[next]}」解析（只是重新解析，没有重新识别格式）`
          : `按你选的「${SOURCE_LABEL[next]}」解析后没有得到元素 —— 换一种格式试试`,
      });
      setRows(buildRows(full.candidates));
      return;
    }
    setParsed(empty);
    const candidates = parseBySource(next, text);
    setResult({
      source: next,
      reason: candidates.length
        ? `按你选的「${SOURCE_LABEL[next]}」解析（只是重新解析，没有重新识别格式）`
        : `按你选的「${SOURCE_LABEL[next]}」解析后没有得到元素 —— 换一种格式试试`,
    });
    setRows(buildRows(candidates));
  };

  const checked = rows.filter((r) => r.checked);
  const overQuota = checked.length > remaining;
  const skippedCount = parsed.skippedSteps.length;

  /**
   * 「确认导入」：**id 就在这一刻生成**（`blankElement()`，契约 §5.5 / `[C-110]`），
   * 同一次里建 `idMap: candidateKey → elementId`，再 `finalizeSteps()` 把步骤的引用补上。
   *
   * 三种步骤的去向在这里分完，且都不静默：
   * - 被勾选的候选 → 元素行 + 步骤（`elementId` 指向刚生成的那一行）；
   * - 没被勾选的候选 → 该步骤进 `dropped`（界面显示「N 步因对应元素未导入而未保存」）；
   * - 解析阶段就 skip 的（keydown / select / assert / 白名单外）→ 界面已显示「N 步未入库」。
   */
  const doImport = () => {
    if (!checked.length || overQuota) return;
    const idMap = new Map<string, string>();
    const payload = checked.map((r) => {
      // id 走 `blankElement()` 同一条路径（[C-110] 写端必填，新建那一刻就定下来）
      const row: PomElementRow = {
        ...blankElement(),
        name: r.name.trim() || r.c.name,
        locator: r.c.locator,
        kind: r.c.kind,
        ...(r.c.role ? { role: r.c.role } : {}),
        source: 'paste' as const,
      };
      if (row.id) idMap.set(r.candidateKey, row.id);
      return row;
    });
    /*
     * t30 / R10：`finalizeSteps` 是**会抛**的纯函数（契约 §5.2 不变量 4：`valueMeta.length`
     * 非「非负整数」时抛「步骤值长度不合法」）。以前这里裸调，抛出来直接冲进 React 事件循环
     * ——用户看到的是「点了没反应」+ 控制台一条红字，弹窗还杵在那儿。现在接住它：
     * 弹窗内给可见错误、**不关弹窗、不写库**（元素 id 白生成也无所谓，没落盘）。
     */
    let finalized: ReturnType<typeof finalizeSteps>;
    try {
      finalized = finalizeSteps(parsed.steps, idMap);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setErr(`导入失败：${msg}（没有写库，可以修好后再试一次）`);
      return;
    }
    setErr('');
    onImport({
      rows: payload,
      steps: finalized.steps,
      dropped: finalized.dropped,
      skipped: skippedCount,
    });
    onClose();
  };

  const footer = (
    <>
      <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>取消</button>
      <button
        type="button"
        className="btn btn-primary btn-sm"
        onClick={doImport}
        disabled={!checked.length || overQuota}
        title={
          overQuota
            ? `这个页面还能加 ${remaining} 个元素，请少勾几行`
            : '把勾选的行并入当前页面（脏数据会先被 validatePage 拦下，不会写库）'
        }
      >
        <Icons.plus size={13} /> 导入 {checked.length} 条
      </button>
    </>
  );

  return (
    <Modal open={open} onClose={onClose} title="粘贴导入元素" className="paste-import" footer={footer}>
      {/*
        S2-05（第 2 轮评审）：录制结束后本弹窗会**自动打开并盖住** done 横幅，
        于是「录制内容可能包含键入值」那句提示用户根本看不到 —— 安全提示必须出现在**当前可见的层**。
        判定：`initialText` 非空 = 这次是从录制产物自动打开的（手点「粘贴导入」进来是空的，不显示）。
      */}
      {initialText ? (
        <div className="dev-banner is-warn mb-8" role="alert" data-paste="recorded-hint">
          <Icons.bug size={14} />
          <div className="text-sm">
            这段内容来自录制，**可能包含键入值**（`fill()` 的真实输入）。确认候选无误再入库；产物不进加密库，分享时注意。
          </div>
        </div>
      ) : null}

      <div className="text-sm text-muted mb-8" style={{ paddingRight: 32 }}>
        支持三种来源：DevTools Recorder 导出的 JSON、Playwright codegen 脚本、Elements 面板复制的 HTML。
        粘进来点「识别」，确认后再导入；导入会把勾选的行并入当前页面并落库（走的就是「保存页面」那一条路径：cleanPageForWrite → trimPagesForWrite → 唯一一次 ws:set）。
      </div>

      <div className="tool-inline mb-8">
        <select
          value={choice}
          aria-label="解析器"
          onChange={(e) => {
            const next = e.target.value as SourceChoice;
            setChoice(next);
            // 改选 → 只重解析（不重新识别）；还没粘内容时不动
            if (text.trim()) run(next);
          }}
        >
          <option value="auto">自动识别</option>
          <option value="recorder-json">DevTools Recorder</option>
          <option value="playwright-js">Playwright codegen</option>
          <option value="html">Elements HTML</option>
        </select>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => run()}>
          <Icons.search size={13} /> 识别
        </button>
        <span className="dev-tag is-unknown">
          本页还能加 {Math.max(0, remaining)} 个元素
        </span>
      </div>

      <textarea
        ref={taRef}
        className="paste-import-input"
        value={text}
        aria-label="要识别的粘贴内容"
        onChange={(e) => setText(e.target.value)}
        placeholder={'把 Recorder 导出的 JSON / Playwright codegen 脚本 / Elements 复制的 HTML 粘到这里'}
        rows={10}
        spellCheck={false}
      />

      {result && result.source === null && (
        <div className="dev-banner is-error mt-8" role="alert">
          <Icons.bug size={14} />
          <div className="text-sm">{result.reason}</div>
        </div>
      )}

      {/* t30 / R10：导入过程抛错（finalizeSteps 的非法值长度）时给可见错误，弹窗不关、不写库 */}
      {err && (
        <div className="dev-banner is-error mt-8" role="alert" data-paste="error">
          <Icons.bug size={14} />
          <div className="text-sm">{err}</div>
        </div>
      )}
      {result && result.source !== null && (
        <div className="dev-banner is-warn mt-8" role="status">
          <Icons.copy size={14} />
          <div className="text-sm">
            识别为「{SOURCE_LABEL[result.source]}」格式。依据：{result.reason}
          </div>
        </div>
      )}

      {result && result.source !== null && rows.length === 0 && (
        <div className="text-sm text-muted mt-8">这段内容里没有解析出可导入的元素（写 0 条）。</div>
      )}

      {/*
        1.37.0（[E3] / 契约 §5.4）：被跳过的步骤必须**如实报数**，不许静默消失。
        按 Recorder JSON 解析时才有内容；其余两种格式本来就没有 steps 序列，不显示这块。
      */}
      {skippedCount > 0 && (
        <div className="dev-banner is-warn mt-8" role="status" data-paste="skipped">
          <Icons.list size={14} />
          <div className="text-sm">
            <div><b>{skippedCount} 步未入库</b>（本版只入库 navigate / click / fill，其余步骤不编造）</div>
            <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
              {parsed.skippedSteps.slice(0, 5).map((s) => (
                <li key={`${s.index}-${s.type}`}>第 {s.index + 1} 步：{s.reason}</li>
              ))}
              {skippedCount > 5 ? <li>…等 {skippedCount} 步</li> : null}
            </ul>
          </div>
        </div>
      )}

      {parsed.steps.length > 0 && (
        <div className="text-sm text-muted mt-8">
          识别出 {parsed.steps.length} 条可入库步骤（打开页面 / 点击 / 填写）。
          导入后它们会跟元素一起落库，可以直接对刚导入的元素发起试跑。
          填写类步骤只保存「填了几个字符」与环境变量名，**不保存输入内容**。
        </div>
      )}

      {rows.length > 0 && (
        <div className="dev-scroll is-short mt-8">
          <table className="tbl">
            <thead>
              <tr>
                <th scope="col" style={{ width: 36 }}>☑</th>
                <th scope="col" style={{ width: 150 }}>名称</th>
                <th scope="col" style={{ width: 132 }}>类型</th>
                <th scope="col">定位器</th>
                <th scope="col" style={{ width: 96 }}>来源判定</th>
                <th scope="col" style={{ width: 260 }}>依据</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`${r.c.kind}|${r.c.locator}|${i}`}>
                  <td>
                    <input
                      type="checkbox"
                      checked={r.checked}
                      aria-label={`勾选第 ${i + 1} 条`}
                      onChange={(e) => setRows((prev) => prev.map((x, j) => (j === i ? { ...x, checked: e.target.checked } : x)))}
                    />
                  </td>
                  <td>
                    <input
                      value={r.name}
                      maxLength={60}
                      aria-label={`第 ${i + 1} 条元素名`}
                      onChange={(e) => setRows((prev) => prev.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
                    />
                  </td>
                  <td className="text-sm">{KINDS.find((k) => k.id === r.c.kind)?.label || r.c.kind}</td>
                  <td className="text-sm" title={r.c.locator}>
                    {r.c.locator.length > 64 ? `${r.c.locator.slice(0, 64)}…` : r.c.locator}
                  </td>
                  <td>
                    <span className={`dev-tag ${CONFIDENCE_CLS[r.c.confidence]}`}>
                      {CONFIDENCE_TEXT[r.c.confidence]}
                    </span>
                    {r.duplicate && <span className="dev-tag is-unknown mt-8">重复（已有）</span>}
                  </td>
                  <td className="text-sm text-muted">{r.c.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}
