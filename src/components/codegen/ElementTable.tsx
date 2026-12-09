/**
 * 元素表（名称 / 定位器 / 类型 / role 名称 / 来源 / 上次校验）
 *
 * 原 ElementLibTab 里那段 .dev-scroll + .tbl 的 JSX，整体搬出来；props 与原作用域一一对应。
 *
 * 来源：t41 把 `src/pages/CodeGen.tsx`（1098 行）按 `docs/拆分-渲染层.md` §3.1 拆开。
 * **纯搬运**：逻辑、文案、IPC 调用一字未改；除本文件头与 import 外，剩下的行都来自原文件对应行段。
 *
 * 1.34.0（S6）新增两列 **来源 / 上次校验**：两列都是**派生只读**数据（由调用方按 `uiRecordings`
 * 算好传进来），不写回 `pomPages`——元素上没有 `source` / `lastCheck` 字段，也不该有
 * （`cleanPageForWrite()` 是字段白名单，加字段就会被洗）。没有派生数据时显示 `—`。
 *
 * 1.36.0（B6，裁定 Z10 / §18.3）**口径变了一半**：
 * - 「来源」列优先读元素**自带**的 `source`（`paste` / `manual` / `recorder`），老元素（没有该字段）
 *   才回退到派生文案。理由：B7 删掉录制器后 `uiRecordings` 不再有新写入方，只靠派生的话新数据
 *   这一列会**永远是空**——收敛过程中亲手造出一个恒空列。
 * - 「上次校验」列 B6 保持派生口径（B8 加了 `checkedAt / hitCount` 才改字段），但 **`pw` 例外**：
 *   pw 链应用内验不了，固定显示「未校验（pw 链需在 Playwright 中验证）」，**绝不显示命中数字**
 *   （Z9：转不出时兜底成 `page.locator("body")` 必然命中 1，拿它冒充「校验通过」就是假阳性）。
 */

import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Empty, Icons } from '../ui';
import type { PomLocatorKind } from '../../utils/codegen/pageobject';
import { SUBSTRING_KINDS, normalizeTestId } from '../../utils/codegen/pageobject';
import { KINDS, normalizeLocatorKind, normalizeMethodName } from './pomModel';
import type { PomElementRow, PomPage } from './pomModel';
import { fuzzyMatch } from '../../utils/search';

/** 两列的展示数据（由 `ElementLibTab` 从录制派生；纯展示，不入库） */
export interface ElementMeta {
  /** 「来源」列：引用它的录制与步骤（多条时折叠成「… 等 N 处」） */
  source: string;
  /** `title`：完整来源清单，一行一条 */
  sourceTitle?: string;
  /** 「上次校验」列：最近一次元素级校验的时间与通过数 */
  lastCheck: string;
  /** `title`：校验口径说明 */
  lastCheckTitle?: string;
}

/** 元素自带的来源字段 → 中文（裁定 Z10：B6 只加 `source` 这一个字段） */
const SOURCE_LABEL: Record<NonNullable<PomElementRow['source']>, string> = {
  paste: '粘贴导入',
  manual: '手工添加',
  recorder: '录制器',
};

/**
 * 定位器输入框的占位文案（1.37.0 / S3，契约 [A0-8] 与方案 §1.3 的 10 行表）。
 *
 * 为什么要按 kind 切换：原来是一句「#user 或 //div[@id="app"] 或 登录」把三种语法塞进一个框，
 * 扩到 10 种定位方式之后这句话既说不全也说不准——用户看到 `label 文本` 时最需要的提示是
 * 「这里填 label 的文本」，不是「这里也能填 css」。
 *
 * 文案纪律：**不写示例值以外的格式约定**（格式约定在「校验提示」里，见 `validatePage`），
 * 免得同一个约束在两个地方各说一遍、还可能说岔。
 */
const LOCATOR_PLACEHOLDER: Record<PomLocatorKind, string> = {
  css: '#user 或 .btn-primary 或 [data-x="1"]',
  xpath: '//div[@id="app"]/button[1]（不要写 xpath= 前缀）',
  text: '登录（子串、忽略大小写）',
  role: 'button（ARIA 角色名，如 button / textbox / menuitem）',
  pw: "page.getByRole('button', { name: '登录' })",
  label: '用户名（与控件关联的 label 文本）',
  placeholder: '请输入用户名',
  alttext: '公司 Logo',
  title: '悬停提示文案',
  testid: 'login-submit（data-testid 的值）',
};

/**
 * 试跑命中的口径（1.36.0 / B8）：**0 / 1 / >1 是三件事，不许合并成一句「未命中」**。
 * 注意这里只用于「已经跑过」的元素 —— 「未执行（skip）」与「需要登录」压根不写 `hitCount`，
 * 所以不会走到这里（Z9：不许把 skip 显示成 0 命中）。
 *
 * 1.40（方案 §3.4 位置 3）：命中 > 1 时追加 ` · 多命中`。
 * 为什么加这三个字：`exact` 不进数据模型（契约 ADR-3），role/text 等 6 种 kind 走 Playwright
 * 默认的**子串、忽略大小写**匹配，命中 3 个不是「元素坏了」而是「定位器不够唯一」——
 * 只写「命中 3 个」会被读成前者，用户就去改元素了，方向错了。
 */
function settledLabel(hitCount: number): string {
  if (hitCount === 0) return '未命中';
  if (hitCount === 1) return '命中 1';
  return `命中 ${hitCount} 个 · 多命中`;
}

/**
 * 1.40（方案 §3.4 位置 1）：元素表「定位器」列的**子串匹配**标注。
 *
 * 出现条件（两条同时成立，缺一不显示 —— 只在需要警告的行出现，不是每行都有）：
 * 1. `kind ∈ SUBSTRING_KINDS`（6 种：text / role / label / placeholder / alttext / title）；
 * 2. `hitCount > 1`（试跑真的多命中了）。
 *
 * 为什么不用 tooltip 兜：项目已有明文纪律「关键信息不得只靠 hover」（`redesign.css:9519`），
 * 所以必须是**常显文本**，`title` 只是补充完整解释。
 */
const SUBSTRING_HINT_TEXT = '子串匹配 · 可能多命中';
const SUBSTRING_HINT_TITLE =
  '元素库按 Playwright 默认匹配生成（子串、忽略大小写）。原录制若带 exact: true，语义更严；'
  + '这里不存该选项。试跑命中数 > 1 时请改用 css/xpath，或把文本写得更长。';

/** 这一行要不要显示「子串匹配」标注（纯判定，供单测与渲染共用一份） */
export function needsSubstringHint(el: PomElementRow): boolean {
  const kind = normalizeLocatorKind(el.kind);
  if (!(SUBSTRING_KINDS as readonly string[]).includes(kind)) return false;
  return typeof el.hitCount === 'number' && el.hitCount > 1;
}

/** `2026-11-28T02:03:04.000Z` → `11-28 02:03`（本地时间；空值显示 `—`） */
function shortTime(iso?: string): string {
  if (!iso) return '—';
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
}

/**
 * 重复定位器的判键：**归一后的 kind + 归一后的 locator**。
 *
 * 归一必须复用 `validatePage` 用的同一个 `normalizeLocatorKind`（从 pomModel 再导出），
 * 否则老库里 `kind:'CSS'` 与新库里 `kind:'css'` 会被当成两条不同定位器 —— 这正是
 * 归一函数存在的理由，这里不许再写第二套 `String(kind).toLowerCase()`。
 *
 * 1.41.2（F2 / 台账 14 = K-05）：**locator 也要按 kind 归一**。
 * `captcha` 与 `[data-testid="captcha"]` 是同一个 `getByTestId("captcha")`，
 * 生成物里是两个同名方法体，但原来 `dupKey` 只 trim 不归一 → 判不出重复，用户看不到提示。
 *
 * 只对 `testid` 归一：其它 kind 的 locator 就是选择器原文（`#a` 与 `.a` 是不同定位器，
 * 归一它们是另一件事，本批不做）。归一函数与生成器/主进程同一个（`normalizeTestId`）。
 */
function dupKey(el: PomElementRow): string {
  const kind = normalizeLocatorKind(el.kind);
  const raw = String(el.locator ?? '').trim();
  const loc = kind === 'testid' ? normalizeTestId(raw) : raw;
  return `${kind}|${loc}`;
}

/**
 * 1.41.2（F2 / 台账 13 = K-11）：「来源」列派生文案的**短标签**。
 *
 * 96px 的列（`td` 左右内边距各 16 → 内容盒 64px ≈ 4 个汉字）装不下
 * `录制名 第 n 步` 这种派生文案，会折行把行高从 46 撑到 ~60，同表行高不齐。
 *
 * 口径：
 * - 短文案（≤ 6 码元，如「粘贴导入」「手工添加」「上一步」）原样显示；
 * - 超长一律截成 6 码元 + `…`，**全文仍放 `title`**（完整清单可 hover / 复制；
 *   这里不违反「关键信息不得只靠 hover」，因为「有没有来源、大概是什么」首屏就看得见）。
 *
 * 为什么是 6 而不是按像素算：中文按码元近似（1 汉字 = 1 码元），6 码元在 64px 内不折行，
 * 且足够区分「粘贴导入 / 手工添加 / 录制引用」这几类；再长就是录制名这种次要信息。
 */
const SOURCE_LABEL_MAX = 6;

export function shortSourceLabel(text: string): string {
  const s = String(text ?? '').trim();
  if (!s) return '—';
  if (s.length <= SOURCE_LABEL_MAX) return s;
  return `${s.slice(0, SOURCE_LABEL_MAX)}…`;
}

function siteLabel(page: string, row: number): string {
  return `${page} 第 ${row} 行`;
}

/**
 * 1.41.2（F2 / 台账 12 = A-03 界面半边）：行内「方法名」入口的单字段弹层。
 *
 * **为什么是弹层而不是加一列**：1.40 裁决 L-4 定死「996px 表宽不加列」（七列合计已是 996，
 * 再加一列必然顶破或挤掉既有列）。所以入口做成名称格里的一个小按钮，弹层用 portal
 * 挂到 `document.body` —— 元素表所在的 `.pnl` 是 `overflow: hidden`，
 * 弹层留在面板子树里会被裁掉（这是 1.41 样式块「不设 z-index、弹层必须留在 `.split` 之外」
 * 那条约束的直接后果）。
 *
 * 归一：提交时调 `normalizeMethodName`（与生成器/契约 D1-2 同一 pipeline：trim →
 * hasLetter 闸门 → camelCase → javaIdentifier）。非法输入**不关闭弹层**、就地报错，
 * 免得用户填了「登录」看着像成功、生成物却没变。
 */
function MethodNameDialog({
  initial, rowLabel, onCancel, onSubmit,
}: {
  initial: string;
  rowLabel: string;
  onCancel: () => void;
  onSubmit: (v: string) => void;
}) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState('');

  const submit = () => {
    const raw = value.trim();
    // 空 = 清空（回到自动推断），这是合法意图，必须允许
    if (!raw) {
      onSubmit('');
      return;
    }
    const r = normalizeMethodName(raw);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    onSubmit(r.value);
  };

  return createPortal(
    <div
      className="modal-overlay"
      data-el="element-methodname-overlay"
      onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}
    >
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label="设置元素方法名"
        data-el="element-methodname-dialog"
        style={{ maxWidth: 420 }}
      >
        <div className="modal-title">方法名（英文）</div>
        <div className="text-sm text-muted mt-8">
          {rowLabel}：留空 = 自动从元素名推断
        </div>
        <input
          className="mt-8"
          data-el="element-methodname-input"
          value={value}
          autoFocus
          placeholder="如 userName / loginButton"
          maxLength={60}
          aria-label="方法名（英文）"
          onChange={(e) => { setValue(e.target.value); setError(''); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit();
            if (e.key === 'Escape') onCancel();
          }}
        />
        {value.trim() && !error ? (
          <div className="text-sm text-muted mt-8" data-el="element-methodname-preview">
            生成后：public Locator {(() => {
              const r = normalizeMethodName(value.trim());
              return r.ok ? r.value : '（非法）';
            })()}()
          </div>
        ) : null}
        {error ? (
          <div className="text-sm mt-8" style={{ color: 'var(--danger)' }} data-el="element-methodname-error">
            {error}
          </div>
        ) : null}
        <div className="tool-inline mt-8" style={{ justifyContent: 'flex-end' }}>
          <button className="btn btn-ghost btn-sm" onClick={onCancel} data-el="element-methodname-cancel">
            取消
          </button>
          <button className="btn btn-primary btn-sm" onClick={submit} data-el="element-methodname-ok">
            确定
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function ElementTable({
  elements,
  onPatch,
  onRemove,
  metaOf,
  allPages,
  currentPageId,
  currentPageName = '当前页',
}: {
  elements: PomElementRow[];
  onPatch: (index: number, patch: Partial<PomElementRow>) => void;
  onRemove: (index: number) => void;
  /** 派生列取值；不传则两列显示 `—`（其它调用方不受影响） */
  metaOf?: (el: PomElementRow) => ElementMeta;
  /** 跨页判重用；不传则只在当前页内判重（其它调用方零改动） */
  allPages?: PomPage[];
  currentPageId?: string;
  currentPageName?: string;
}) {
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<PomLocatorKind | ''>('');
  /** 1.41.2（F2）：当前打开方法名弹层的元素下标；null = 未打开 */
  const [methodRow, setMethodRow] = useState<number | null>(null);

  /** 过滤只改「显示哪几行」，**不改 index**：onPatch / onRemove 仍拿原始下标 */
  const visible = useMemo(() => {
    const q = query.trim();
    return elements
      .map((el, index) => ({ el, index }))
      .filter(({ el }) => {
        if (kindFilter && normalizeLocatorKind(el.kind) !== kindFilter) return false;
        if (!q) return true;
        return fuzzyMatch(el.name, q)
          || fuzzyMatch(el.locator, q)
          || fuzzyMatch(String(el.role ?? ''), q);
      });
  }, [elements, query, kindFilter]);

  /**
   * 判重表一次建好（元素库每敲一个字都会重渲染，不能逐行全库扫）。
   * 当前页**只取 draft**（可能还没保存），其它页取 `allPages` —— 避免用磁盘旧值误报。
   */
  const dupSites = useMemo(() => {
    const map = new Map<string, string[]>();
    const add = (key: string, label: string) => {
      const list = map.get(key);
      if (list) list.push(label);
      else map.set(key, [label]);
    };
    for (const page of allPages || []) {
      if (page.id === currentPageId) continue;
      page.elements.forEach((el, i) => add(dupKey(el), siteLabel(page.name || '未命名页面', i + 1)));
    }
    elements.forEach((el, i) => add(dupKey(el), siteLabel(currentPageName, i + 1)));
    return map;
  }, [allPages, currentPageId, currentPageName, elements]);

  return (
    <>
      {elements.length > 0 && (
        <div className="tool-inline mt-8" data-el="element-table-tools">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索名称 / 定位器 / 可访问名（支持拼音）"
            aria-label="搜索元素"
            data-el="element-search"
          />
          <select
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value as PomLocatorKind | '')}
            aria-label="按类型过滤元素"
            data-el="element-kind-filter"
          >
            <option value="">全部类型（{elements.length}）</option>
            {KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
          </select>
          <span className="text-sm text-muted" data-el="element-visible-count">
            显示 {visible.length} / {elements.length} 条
          </span>
        </div>
      )}
      {visible.length === 0 && (query || kindFilter) ? (
        <div className="text-sm text-muted mt-8" data-el="element-empty-search">
          没有匹配的元素。清掉搜索词或把类型切回「全部类型」即可恢复。
        </div>
      ) : visible.length === 0
                    ? (
                      <Empty
                        compact
                        icon={<Icons.inbox size={20} />}
                        title="还没有元素"
                        desc="点「加元素」加一行：名称 + 定位器 + 类型（css / xpath / 文本 / 角色 / Playwright 链 / label / placeholder / alt / title / data-testid）。"
                        hint="类型选「角色（role）」时必须填可访问名，否则保存会被拦下来。"
                      />
                    )
                    : (
                      <div className="dev-scroll is-short mt-8">
                        <table className="tbl">
                          <thead>
                            <tr>
                              {/*
                                1.42.0（版式统一 v2）：七列**全部改成百分比**，合计 100%。

                                为什么不再用固定 px（原合计 996）：
                                  右栏在 1384 档只有 822px 宽、扣掉面板内距约 790px，996px 的表必然
                                  溢出 200px —— 「来源 / 上次校验 / 删除」三列被裁在面板右缘外，
                                  横向滚动条还落在可视区之外，整张表看起来是「断了」。
                                  百分比 + `table-layout: fixed`（redesign.css:9237）让表宽恒等于容器宽，
                                  任何窗口宽度都不溢出；列宽只随窗口等比例变化。

                                为什么每列还能保证够用：内距同时从 16 收到 10（redesign.css 的
                                `#pg-body-el-table .tbl td:not(:last-child)`）。1384 档真机实测表宽 774 时
                                  名称 139（输入框 91）/ 定位器 163 / 类型 139 / 可访问名 85 /
                                  来源 70 / 上次校验 132 / 删除 46.5，
                                「手工添加」与「未校验（pw 链需在 Playwright 中验证）」两行都放得下
                                （这两列的字号同时降到 11.5，理由见样式的 `td[data-col]`）。

                                ⚠️ 百分比是**内联 style**，CSS 压不过它 —— 要改列宽只能改这里。
                                ⚠️ 下限 700px 写在 CSS 里（`#pg-body-el-table .tbl { min-width: 700px }`）：
                                   再窄百分比会把名称输入框压到 60px 以下，那时交回 `.dev-scroll` 横滚。
                                ⚠️ 删除列 6%（实测 46.5px@774 / 42px@700）必须 ≥ 41（按钮 33 + 内距 4×2），
                                   它由 9545 行的 `padding-inline: 4px` 与 `text-align: center` 一起兜住。
                              */}
                              <th scope="col" style={{ width: '18%' }}>名称</th>
                              <th scope="col" style={{ width: '21%' }}>定位器</th>
                              <th scope="col" style={{ width: '18%' }}>类型</th>
                              {/*
                                「可访问名」列**常驻**（非 role 行显示 —），不按 kind 增删：
                                列的出入会让整表横向跳动，而 .pnl 是 overflow:hidden，
                                跳动最坏会重现「操作列被裁」。语义依据 [A0-2]：只有 role 需要第二输入。
                              */}
                              <th
                                scope="col"
                                style={{ width: '11%' }}
                                title="仅「角色（role）」类型需要：ARIA 角色对应的可访问名，最多 40 个字符"
                              >
                                可访问名
                              </th>
                              <th scope="col" style={{ width: '9%' }}>来源</th>
                              <th scope="col" style={{ width: '17%' }}>上次校验</th>
                              {/* 删除列：6%（见上方说明）。行级横向溢出的修法仍在样式里
                                  （`.dev-scroll > .tbl tbody tr:has(select) > td:last-child` 收到 4px 内距）。 */}
                              <th scope="col" style={{ width: '6%' }} />
                            </tr>
                          </thead>
                          <tbody>
                            {visible.map(({ el, index: i }) => {
                              const self = siteLabel(currentPageName, i + 1);
                              const duplicates = (dupSites.get(dupKey(el)) || []).filter((site) => site !== self);
                              const meta = metaOf ? metaOf(el) : undefined;
                              // 1.36.0（B6）：自带 source 优先；老元素（无该字段）回退派生
                              const ownSource = el.source ? SOURCE_LABEL[el.source] : '';
                              const sourceText = ownSource || (meta ? meta.source : '—');
                              const sourceTitle = ownSource
                                ? `元素自带的来源：${ownSource}${meta && meta.sourceTitle ? `\n历史录制引用：${meta.sourceTitle}` : ''}`
                                : (meta?.sourceTitle || meta?.source || '');
                              // 1.36.0（B8）：先读元素自带的试跑结果（`hitCount/checkedAt` 有写入方了：
                              // 元素库「试跑」回填 → cleanPageForWrite 白名单）。没有字段时逐级回退：
                              // pw → 固定「未校验（pw 链需在 Playwright 中验证）」；其余 → uiRecordings 派生。
                              const hasTrial = typeof el.hitCount === 'number';
                              const trialText = hasTrial
                                ? `${settledLabel(el.hitCount as number)} · ${shortTime(el.checkedAt)}`
                                : '';
                              const lastCheckText = hasTrial
                                ? trialText
                                : el.kind === 'pw'
                                  ? '未校验（pw 链需在 Playwright 中验证）'
                                  : (meta ? meta.lastCheck : '—');
                              const lastCheckTitle = hasTrial
                                ? `上次试跑：命中 ${el.hitCount} 个；时间 ${el.checkedAt || '未知'}${
                                  needsSubstringHint(el)
                                    ? `\n这条是子串匹配，${el.hitCount} > 1 说明定位器不够唯一；改 css/xpath 或把文本写长可收敛到 1。`
                                    : ''
                                }`
                                : el.kind === 'pw'
                                  ? 'pw 链只能在 Playwright 里真跑才知道命中；应用内的浏览器定位只认 css/xpath/text/role'
                                  : (meta?.lastCheckTitle || meta?.lastCheck || '');
                              return (
                              <tr key={el.id || i} data-dup-locator={duplicates.length ? '1' : undefined}>
                                <td>
                                  {/*
                                    1.41.2（F2 / 台账 12）：名称格 = 输入框 + 行内「方法名」按钮。
                                    **不加列**（1.40 裁决 L-4：996px 表宽会被顶破），按钮 24×24 满足
                                    WCAG 2.5.8 的点击目标下限；弹层 portal 到 body（见 MethodNameDialog）。
                                  */}
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                    <input
                                      value={el.name}
                                      onChange={(e) => onPatch(i, { name: e.target.value })}
                                      placeholder="用户名"
                                      maxLength={60}
                                      aria-label={`第 ${i + 1} 个元素的名称`}
                                      style={{ flex: '1 1 auto', minWidth: 0 }}
                                    />
                                    <button
                                      className="btn btn-ghost btn-sm el-mn-btn"
                                      data-el="element-methodname-btn"
                                      data-named={el.methodName ? '1' : undefined}
                                      onClick={() => setMethodRow(i)}
                                      title={el.methodName
                                        ? `方法名：${el.methodName}（点此修改或清空回到自动推断）`
                                        : '设置方法名（英文）；留空 = 自动推断'}
                                      aria-label={`设置第 ${i + 1} 个元素的方法名`}
                                    >
                                      <Icons.pencil size={13} />
                                    </button>
                                  </div>
                                </td>
                                <td>
                                  <input
                                    value={el.locator}
                                    onChange={(e) => onPatch(i, { locator: e.target.value })}
                                    placeholder={LOCATOR_PLACEHOLDER[el.kind] || LOCATOR_PLACEHOLDER.css}
                                    maxLength={500}
                                    aria-label={`第 ${i + 1} 个元素的定位器`}
                                  />
                                  {/*
                                    1.40（方案 §3.4 位置 1）：子串匹配标注与「重复」提示**同一槽位、同一形态**
                                    （`.dev-tag.is-warn`），两条同时存在时并排（flex + wrap，不叠、不裁）。
                                    只在「子串 kind 且命中 > 1」的行出现 —— 不是每行都有，行高只在这些行变高。

                                    1.42.0（版式统一 v2）：两个标签原本各带 `white-space: normal` 的内联样式，
                                    长文案（「重复：用户管理列表页（后台） 第 6 行」）会在 154px 的列里折成两行，
                                    把那几行的行高从 47 顶到 67 —— 同表行高不齐正是用户截图里的第 2 个问题。
                                    内联样式压 CSS，所以这里**删掉内联、收进样式表**
                                    （`#pg-body-el-table [data-el='element-locator-hints'] > .dev-tag`
                                    单行 + 省略号，全文仍在 title 里）。
                                  */}
                                  {(duplicates.length > 0 || needsSubstringHint(el)) && (
                                    <div data-el="element-locator-hints">
                                      {duplicates.length > 0 && (
                                        <div
                                          className="dev-tag is-warn"
                                          data-el="element-dup-hint"
                                          title={`重复定位器（同类型 + 同定位器）：${duplicates.join('、')}`}
                                        >
                                          重复：{duplicates.slice(0, 2).join('、')}
                                          {duplicates.length > 2 ? ` 等 ${duplicates.length} 处` : ''}
                                        </div>
                                      )}
                                      {needsSubstringHint(el) && (
                                        <div
                                          className="dev-tag is-warn"
                                          data-el="element-substring-hint"
                                          title={SUBSTRING_HINT_TITLE}
                                        >
                                          {SUBSTRING_HINT_TEXT}
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </td>
                                <td>
                                  <select
                                    value={el.kind}
                                    onChange={(e) => onPatch(i, { kind: e.target.value as PomLocatorKind })}
                                    aria-label={`第 ${i + 1} 个元素的类型`}
                                  >
                                    {KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
                                  </select>
                                </td>
                                <td>
                                  {/*
                                    1.37.0（S3）：只有 `kind='role'` 才渲染输入框，其余行显示 `—`。
                                    「可访问名」是 ARIA 角色 + name 的第二个维度（[A0-2]），
                                    给其它 9 种也开一个输入 = 造出「同一语义两种字段名」的历史坑。
                                  */}
                                  {el.kind === 'role'
                                    ? (
                                      <input
                                        value={el.role || ''}
                                        onChange={(e) => onPatch(i, { role: e.target.value })}
                                        placeholder="登录"
                                        maxLength={40}
                                        title="role 名称最多 40 个字符"
                                        aria-label={`第 ${i + 1} 个元素的可访问名（仅 role 类型）`}
                                      />
                                    )
                                    : <span className="text-sm text-muted">—</span>}
                                </td>
                                {/* 来源 / 上次校验：只读文本（来源可来自元素自带字段，上次校验仍是派生）。
                                    t22：这两格是**不受控文本**，`.tbl td` 没有 overflow 约束。
                                    t20 曾在此处加 `overflow:hidden + ellipsis + nowrap`（各 7 行）当兜底，
                                    实测的结论是：**那个 nowrap 才是病根** —— 把本来会折行的长文案
                                    （「未校验（pw 链需在 Playwright 中验证）」）压成一行，于是要么被裁
                                    （关键解释变成只能 hover 读到），要么 max-content 撑出列宽
                                    （`scrollWidth 263 > clientWidth 132`，四档都报）。
                                    t22 改为**允许换行**（样式在 redesign.css 末尾的 `td[data-col]` 规则里，
                                    行高与相邻格一致，不多占一行）：状态词与完整解释都是可见文本，不裁切、
                                    不靠 hover；全文仍额外放 `title` 供复制/扫读。 */}
                                <td className="text-sm text-muted" data-col="source" title={sourceTitle}>
                                  {shortSourceLabel(sourceText)}
                                </td>
                                <td className="text-sm text-muted" data-col="last-check" title={lastCheckTitle}>
                                  {lastCheckText}
                                </td>
                                <td>
                                  {/*
                                    删除按钮先把话说明白（RA3-01）：被录制引用的元素点了会被拦下，
                                    `title` 里提前写清楚「谁在用」，比点完弹一句「不允许」少一次往返。
                                    判定只看派生列 `meta.source`（有引用时不是「手工添加」），不额外查库。
                                  */}
                                  <button
                                    className="btn btn-ghost btn-sm"
                                    onClick={() => onRemove(i)}
                                    title={
                                      meta && meta.source && meta.source !== '手工添加' && meta.source !== '—'
                                        ? `删除这一行（会被拦下：${meta.source || ''} 还在引用它）`
                                        : '删除这一行'
                                    }
                                    aria-label={`删除第 ${i + 1} 个元素`}
                                  >
                                    <Icons.trash size={13} />
                                  </button>
                                </td>
                              </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
      {methodRow !== null && elements[methodRow] ? (
        <MethodNameDialog
          // key 保证换行重开时重置内部 state（不同行不共用草稿）
          key={`${elements[methodRow].id || 'row'}-${methodRow}`}
          initial={elements[methodRow].methodName || ''}
          rowLabel={`第 ${methodRow + 1} 个元素「${elements[methodRow].name || '未命名'}」`}
          onCancel={() => setMethodRow(null)}
          onSubmit={(v) => {
            onPatch(methodRow, { methodName: v });
            setMethodRow(null);
          }}
        />
      ) : null}
    </>
  );
}
