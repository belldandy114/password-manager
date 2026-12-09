/**
 * 元素库（pomPages）的数据形状与纯校验
 *
 * 被 ElementLibTab / ElementTable 共用；不依赖 React，只依赖 newId 与生成的 PomLocatorKind。
 *
 * 来源：t41 把 `src/pages/CodeGen.tsx`（1098 行）按 `docs/拆分-渲染层.md` §3.1 拆开。
 * **纯搬运**：逻辑、文案、IPC 调用一字未改；除本文件头与 import 外，剩下的行都来自原文件对应行段。
 */

import { newId } from '../../utils/id';
import { trimToCaps, capsOf, trimNotice } from '../../utils/collectionTrim';
import { POM_LOCATOR_KINDS, normalizeLocatorKind, normalizeTestId } from '../../utils/codegen/pageobject';
import type { PomLocatorKind } from '../../utils/codegen/pageobject';
// 1.41.2（F2 / 契约 D1-2）：methodName 的切词与标识符归一复用生成器同一套实现，
// 不在这里写第二份 —— 否则「弹层里看到的名字」与「生成物里的名字」会分叉。
import { camelCase, javaIdentifier } from '../../utils/codegen/escape';
// 1.41.2（A-02 / A-10）：生成器保留名（`page` / `open`）的**唯一真源**。
// 保存侧（本文件的 `validatePage` D1-5 第 ④ 条）与生成侧（`pageobject.ts` 的 pass0 预占）
// 必须看同一份清单：各抄一份的话，加一个保留名就会出现「保存放行、生成时被挤成 name2」。
import { RESERVED_NAMES, RESERVED_NAMES_TEXT, isReservedName } from '../../utils/codegen/reservedNames';

/* ================================================================
   类型（与契约 §1.2 的 pomPages / PomElement 字段一一对应）
   ================================================================ */

export interface PomElementRow {
  /**
   * 元素 id（契约 §9 [C-110]，v18 / 裁定 J-13）：**类型可选、写入必填**。
   *
   * - 读端：v1.34.0 及以前落库的元素没有这个字段，历史页与生成器**必须容错**（缺 id 按「未关联」处理）；
   * - 写端：新建走 `blankElement()`（`newId`），迁移回填走 `MIGRATIONS[4]`（确定性派生），
   *   保存走 `cleanPageForWrite()`（白名单透传，缺则补）—— **三条路径都必须产出非空 id**。
   *
   * 它是 `UiStep.elementId` 的唯一锚点：一旦在保存时被洗掉，录制步骤与元素库就断链。
   */
  id?: string;
  name: string;
  locator: string;
  kind: PomLocatorKind;
  /** `kind='role'` 时的可访问名（[C-28] 必填） */
  role?: string;
  note?: string;
  /**
   * 这条元素是**怎么来的**（1.36.0 / B6，裁定 Z10：本批只加这一个字段）。
   *
   * - `paste`：粘贴导入（DevTools Recorder JSON / Playwright codegen / Elements HTML）；
   * - `manual`：元素库里手工加的（`blankElement()` 的默认值）；
   * - `recorder`：历史数据里由录制器建的（B7 之后不再产生，读端保留以显示真实来源）。
   *
   * 可选且**必须进 `cleanPageForWrite` 白名单**：保存是唯一的写入路径，
   * 漏掉白名单就会「保存一次把来源洗成 undefined」，表格那列随即变成 `—`。
   */
  source?: 'paste' | 'manual' | 'recorder';
  /**
   * 「上次校验」两列的数据来源（1.36.0 / B8，裁定 Z10：本批新增这两个字段，且**只有**这两个）。
   *
   * 写入方只有一个：元素库的「试跑」（`el:trial-run` 的 results 回填 → `cleanPageForWrite` 白名单透传）。
   * 不加 `styleSnapshot`：主进程虽然会回 6 键样式，但渲染层没有它的展示位，
   * 加了就是「永远没有写入方的字段」——比没有更难排查（Z10 的原话）。
   */
  checkedAt?: string;
  /** 一次试跑的命中数：0 = 选择器未命中（与「需要登录」「未执行」是三件不同的事） */
  hitCount?: number;
  /**
   * 1.41.2（F2 / 台账 12 = A-03 界面与数据半边）：**显式方法名**（可选）。
   *
   * 生成器 `PomElement.methodName` 早就存在且优先级已锁在单测里，缺的一直是「存得下 + UI 可达」：
   * 元素名是中文时只能靠词表推断，推不出来就退化成 kind 名（`text` / `css`）。
   *
   * 语义（t1 契约 D1-1 / D1-3）：**可选，空值 = 未指定**（不是空串）。
   * - 有值 → 白名单透传，生成器把它当第一优先级；
   * - 空串 / 纯空白 / undefined → 等价于「回到自动推断」，**不写这个键**。
   *
   * **归一在写端（本文件的 `cleanPageForWrite`）做且只做一次**（契约 D1-1 / D1-4）：
   * 落库的值一定是 `normalizeMethodName(...).value` 那种合法 Java 标识符
   * （`'  user_name  '` → `'userName'`），非法值不落键、由 `validatePage` 统一报错。
   * 弹层（`ElementTable`）也调同一个函数只是为了**即时反馈**，不是第二条归一逻辑 ——
   * 库外入口（POM JSON 导入 / 老库 / 脚本直调）因此与界面走完全相同的口径。
   */
  methodName?: string;
}

export interface PomPage {
  id: string;
  name: string;
  baseUrl: string;
  className?: string;
  elements: PomElementRow[];
  note?: string;
  updatedAt: string;
  /**
   * 1.39.0（⑥-06 / 契约 S6.3 的「等待策略」行）：生成物在 open() 末尾要不要 page.waitForLoadState();。
   *
   * **缺省 / 'none' = 零差异**（⑥-06 的「其余输出 MUST 与 1.38 逐字相同」）：
   * 只有显式 'load' 才多生成一行，所以老数据一个字节都不会变。
   */
  waitPolicy?: 'none' | 'load';
}

/**
 * 定位方式清单（下拉渲染用）。
 *
 * **1.37.0（S3 / [A0-8]）改为再导出单一真源**：以前这里是手写的 5 项数组，与生成器里的
 * `PomLocatorKind` 是两份清单——加一种定位方式必须改两处，漏一处就是「下拉里选不到」
 * 或「选了被 `validatePage` 拦下」。现在只保留 `utils/codegen/pageobject.ts` 的
 * `POM_LOCATOR_KINDS`（10 项，含顺序），这里**不再出现任何字面量**。
 * 判据（[A0-8] 证伪形态）：本文件里出现第二份 `['css','xpath',…]` 白名单即不通过。
 */
export const KINDS: ReadonlyArray<{ id: PomLocatorKind; label: string }> = POM_LOCATOR_KINDS;

/** kind 归一（[A0-3]）：脏值 / 缺值 / 大小写与空白差异一律当 `css`，与生成器、主进程同一函数 */
export { normalizeLocatorKind };

/**
 * 1.41.2（A-02）：保留名清单**只再导出，不重新定义**。
 *
 * 真源在 `utils/codegen/reservedNames.ts`（生成侧 pass0 预占与保存侧 `validatePage` 共用），
 * 这里导出只是让单测与 UI 能从同一处 import —— 出现第二处 `['page', 'open']` 字面量即不通过。
 */
export { RESERVED_NAMES };

/**
 * 1.39.0（⑥-01 / ⑥-04）：定位器优先级与 baseUrl 归一**只有一份实现**（在 `utils/codegen/pageobject.ts`），
 * 这里再导出给渲染层用 —— 与 `KINDS` / `normalizeLocatorKind` 的既有做法一致：
 * 采集、回灌、自动补全建议三处必须选同一套 kind，否则同一个元素会按不同优先级落库。
 *
 * **只用于「新采集 / 回灌 / 自动补全建议」**（⑥-02）：MUST NOT 拿它改写已落库元素的 kind。
 */
export { LOCATOR_KIND_PRIORITY, pickKindByPriority, normalizeBaseUrl } from '../../utils/codegen/pageobject';

/** 上限（契约 §1.2 [C-27]） */
export const MAX_PAGES = 200;
export const MAX_ELEMENTS = 200;

/**
 * 1.36.0（B8）：Playwright「试跑」工作目录的 localStorage 键。
 *
 * 放在这里（而**不是** ElementLibTab）：设置页也要读写它，而设置页不该为了一个字符串常量
 * 把整个 codegen 组件树（含 pageobject 生成器、粘贴解析器）拉进自己的 chunk —— 那会让
 * 元素库的懒加载白做。`pomModel.ts` 是零依赖的纯模型模块，设置页与元素库引用它都不亏。
 *
 * 值**不进 vault、不进备份、不进导出**（方案 §12.7：那个目录含登录 cookie）。
 */
export const EL_WORK_DIR_KEY = 'pm.el.workDir';

/* ================================================================
   解析规则帮助（元素库自建常量，不 import hitPanelModel —— 跨边界）
   ================================================================ */

/**
 * 「解析规则 / 能力边界」弹窗的唯一文案源。
 *
 * 为什么放这里：元素库、粘贴导入、录制回灌三处都要引用同一套边界说明，而设置页已经
 * 依赖本模块（`EL_WORK_DIR_KEY`）；它保持零 React / 零 IPC / 零跨模块 UI 依赖，
 * 放进 `hitPanelModel.ts` 会打破「点验模型只服务点验面板」的边界。
 *
 * 文案口径与既有实现一致（不新造规则）：
 * - iframe 链：应用内试跑/点验只作用于当前 frame，`frameLocator()` 链归「未执行」；
 * - shadow DOM：CDP 点验不穿透 shadow root，`>> shadow=` 链不在试跑白名单；
 * - Playwright 链：整行原文存 `kind:'pw'`，换行/控制字符被 `validatePage` 拦下；
 * - 变量插值 / `filter({has})` / 未知方法：解析得出但跑不了，记 skip + 原因；
 * - `kind:'role'` 必须填可访问名；xpath 不写 `xpath=` 前缀（生成器会加）。
 */
export interface ParseRuleGroup {
  title: string;
  lines: readonly string[];
}

export const PARSE_RULES: readonly ParseRuleGroup[] = [
  {
    title: 'iframe / shadow DOM 边界',
    lines: [
      '应用内「试跑」与「点验」只作用于当前 frame；frameLocator / iframe 链无法在应用内真跑，按「未执行」显示，不计入命中数。',
      '「点验」走本机浏览器 CDP，不穿透 shadow root；含 shadow 的链请以 Playwright 实跑结果为准，不要用应用内的「未命中」下结论。',
      '需要跨 frame / shadow 的元素：把整条链原样存为「Playwright 链（pw）」，到 Playwright 中验证。',
    ],
  },
  {
    title: 'Playwright 语法边界',
    lines: [
      '「Playwright 链（pw）」存一行 JS 链，不能含换行或控制字符；生成物原样输出，应用内不做命中数回填。',
      '变量插值（如 `${i}`）、filter({ has })、未知方法：可以解析成候选，但应用内试跑会记「未执行」并带上原因，绝不显示成 0 命中。',
      'getByRole / locator / getByText 等白名单链由既有解析器归一；一条链里的动作方法（click / fill）不进定位器。',
    ],
  },
  {
    title: '字段填写规则',
    lines: [
      '类型选「角色（role）」时必须填可访问名（role 字段），最多 40 个字符；否则保存会被拦下。',
      'xpath 类型不要再写 xpath= 前缀（生成器会加）；css / text / label / placeholder / alt / title / testid 各按占位提示填写。',
      '重复定位器（同类型 + 同定位器）会在元素表里标出所在页与行号；同名页面与超限数据由保存校验拦下。',
    ],
  },
];

/* ================================================================
   纯校验（页面内做字段级校验；[C-23] 明确字段校验在渲染层）
   ================================================================ */

/** 返回错误文案，null = 通过 */
export function validatePage(draft: PomPage, all: PomPage[]): string | null {
  const name = draft.name.trim();
  if (!name) return '页面名不能为空';
  if (name.length > 80) return '页面名最多 80 个字符';
  if (all.some((p) => p.id !== draft.id && p.name.trim() === name)) return `页面名已存在：${name}`;

  const baseUrl = draft.baseUrl.trim();
  if (!baseUrl) return '页面地址（baseUrl）不能为空';
  if (!/^https?:\/\/\S+$/i.test(baseUrl)) return '页面地址必须是 http:// 或 https:// 开头';
  if (baseUrl.length > 500) return '页面地址最多 500 个字符';

  if (draft.elements.length > MAX_ELEMENTS) return `单个页面最多 ${MAX_ELEMENTS} 个元素`;

  /**
   * 本页已出现的**显式**方法名 → 它是第几个元素（1 基）。
   *
   * 只收显式 `methodName`：D1-5 第 ③ 条说的是「同页重复（显式 vs 显式）」——
   * 用户没写名字的那些元素由生成器推断（`button` / `button2`…），推断撞名是既有的
   * 「元素名重复」告警，不是保存期错误，混进来会变成「新建一页就红」。
   */
  const explicitMethodAt = new Map<string, number>();

  for (let i = 0; i < draft.elements.length; i += 1) {
    const el = draft.elements[i];
    const at = `第 ${i + 1} 个元素`;
    if (!el.name.trim()) return `${at}：名称不能为空`;
    if (el.name.trim().length > 60) return `${at}：名称最多 60 个字符`;
    // [A0-3]：脏 kind（缺失 / 空串 / 大小写 / 未收录）先归一成 `css`，再往下校验。
    // 老库里的元素因此「打开即可保存」，而不是被拦在「定位器类型无效」——
    // 归一后理论上不可能非法，下面那行保留为**防御性断言**（[A0-4] 的原话：归一后仍非法理论上不可达）。
    const kind = normalizeLocatorKind(el.kind);
    if (!KINDS.some((k) => k.id === kind)) return `${at}：定位器类型无效`;
    /*
     * 1.41.2（R2-04 / K-16、K-17）：testid 走与**生成器 / 试跑 / 点验**完全同一条五步顺序：
     *
     *   kind 归一 → testid 归一 → 判空 → 计长（500，按**归一后**的串）→ 判「还像选择器」
     *
     * 以前写端是「先判原串非空、再按原串计长、再归一、最后只判 `[`/`]`/`=`」，于是两条可复现偏差：
     * ① `[data-testid=" "]` 归一后是**空串**、正则也不命中 → 保存成功（**假绿**），
     *    而试跑/点验拿同一输入返回 `emptyLocator`；
     * ② `[data-testid="<495 字符>"]`（原串 511）→ 写端按原串判「定位器最多 500 个字符」**拒绝**（**假红**），
     *    而三条消费通道都按归一后的 495 通过（K-17 已把长度口径改成「计归一后的串」）。
     *
     * 现在 `value` 就是消费侧真正拿去用的那串：非 testid 保持原样（口径不变），
     * testid 用它做空值 / 长度 / 形态三项判断 —— 写端与消费侧不再各有一套。
     */
    const isTestId = kind === 'testid';
    const locatorValue = isTestId ? normalizeTestId(el.locator) : el.locator;
    if (!locatorValue.trim()) {
      return isTestId ? `${at}：testid 属性值不能为空（如 captcha）` : `${at}：定位器不能为空`;
    }
    if (locatorValue.length > 500) return `${at}：定位器最多 500 个字符`;

    /*
     * 1.41.2（A-02 / 契约 D1-5）：显式方法名的四条保存期校验。
     * 顺序写死：非法标识符 → 超长 → 同页重复 → 撞保留名。
     *
     * 为什么必须在**保存侧**拦，而不是留给生成器改名：
     * 弹层填 `page` 时 `normalizeMethodName('page')` 是合法的（`page` 确是合法 Java 标识符），
     * 于是保存成功，生成时被 pass0 挤成 `page2()` 并压一条告警 —— 用户看到的是「我写 page、
     * 生成物是 page2」，两边不一致且不可控（契约 D1-9 明确放弃这个备选）。保存时就拒绝最省事。
     *
     * 空串 / 纯空白 / undefined = 未指定，四条全不触发（用户清空输入框就是要回到自动推断）。
     */
    const rawMethod = String(el.methodName ?? '').trim();
    if (rawMethod) {
      const m = normalizeMethodName(rawMethod);
      // ① 非法标识符 / ② 超长：文案由归一函数产出（同一处定义，这里不再抄一遍）
      if (!m.ok) return `${at}：${m.error}`;
      // ③ 同页重复（显式 vs 显式）：指出与第几个元素撞，用户才找得到另一条
      const dupAt = explicitMethodAt.get(m.value);
      if (dupAt) return `${at}：方法名与第 ${dupAt} 个元素重复（${m.value}）`;
      // ④ 撞生成器保留名（`page` 字段名 / `open` 方法名）：保存侧就拦
      if (isReservedName(m.value)) {
        return `${at}：方法名不能是 ${RESERVED_NAMES_TEXT}（生成器的字段名与方法名）`;
      }
      explicitMethodAt.set(m.value, i + 1);
    }

    if (kind === 'pw') {
      // 1.36.0（B6）：pw 存的是一行 JS 链，换行/控制字符会让它落库后既生成不了 Java
      // 也没法在预览表里等宽显示（文案逐字定稿，见渲染层契约 §6.1）。
      if (/[\r\n\u0000-\u001f]/.test(el.locator)) return `${at}：Playwright 链不能包含换行或控制字符`;
    }
    if (kind === 'xpath') {
      // [A0-4] 新增（文案逐字）：xpath 的 `xpath=` 前缀由生成器加，用户再写一遍会变成
      // `page.locator("xpath=xpath=//div")`——生成得出、跑起来必然 0 命中，属最难排查的一类。
      if (/^\s*xpath=/i.test(el.locator)) return `${at}：xpath 类型不要再写 xpath= 前缀（生成器会加）`;
    }
    if (kind === 'role') {
      // [C-28] 固定文案：少了它生成的 Java 会 setName("")，等于没写选择器。
      // 1.41.0（F5）：补上 `${at}：` 前缀 —— 这条原本是全表**唯一**不带定位的一条，
      // 一页 9 个元素时用户只看到「role 定位器必须填写 role 名称」，不知道是哪一行。
      if (!String(el.role ?? '').trim()) return `${at}：role 定位器必须填写 role 名称`;
      if (String(el.role).length > 40) return `${at}：role 名称最多 40 个字符`;
    }
    if (isTestId) {
      /*
       * 1.41.1（评审 K-02 / K-03）：testid 的**保存前**校验（第 ⑤ 步：判「还像选择器」）。
       *
       * 背景：`normalizeTestId` 会把 `[data-testid="x"]` 剥成 `x`，这没问题；
       * 但它剥不了的写法（`[data-test-id="x"]` 这种别名、`div[data-testid=x]`、值里带 `]`）
       * 会**原样**传给 `getByTestId`，而 Playwright 只会把它当属性值去找 ——
       * 生成物与试跑都是 0 命中，用户却已经保存成功了。
       *
       * 所以这里在保存入口就拦下「看起来还是选择器」的值，让用户当场改，
       * 而不是等他生成完、跑完、发现不命中再回来查。
       * 判据用「归一后仍含 `[` / `]` / `=`」——真正的 testid 值不会含这三个字符。
       */
      if (/[[\]=]/.test(locatorValue)) {
        return `${at}：testid 只填属性值（如 captcha），不要填选择器；若页面用的不是 data-testid 属性，请改用 css 类型`;
      }
    }
  }
  return null;
}

/**
 * 读库投影：[A0-3] ② 把整页元素的 `kind` 归一。
 *
 * 为什么在**读**的时候就归一、而不是等保存：老记录（1.34.0 及以前）没有 kind 概念，
 * 或存了 `'CSS'` / `''` 这类脏值。不归一的话，下拉会显示成空白（`<select value>` 匹配不到任何
 * `<option>`）、用户以为「类型丢了」；归一后它显示为 `css` 并可直接保存（保存即写回 `kind:'css'`）。
 */
export function normalizePageKinds(page: PomPage): PomPage {
  return {
    ...page,
    elements: page.elements.map((el) => ({ ...el, kind: normalizeLocatorKind(el.kind) })),
  };
}

/** 新建一份空白页面 */
export function blankPage(): PomPage {
  return {
    id: newId('pom-'),
    name: '',
    baseUrl: 'https://',
    className: '',
    elements: [],
    note: '',
    updatedAt: new Date().toISOString(),
  };
}

/**
 * 新建一个空白元素（[C-110] 写端必填：**id 在新建那一刻就定下来**，不等保存）。
 *
 * 为什么不在保存时才生成：用户可能先填一半就切页签（草稿留在 state 里），
 * 保存时再生成会让「同一次编辑」在不同保存轮次拿到不同 id，引用它的录制步骤就漂了。
 */
export function blankElement(): PomElementRow {
  // 默认 kind 取清单第一项（`css`）而不是写字面量：这样「文件里没有第二处 kind 清单/默认值字面量」，
  // 将来若调整清单顺序，新元素的默认类型会跟着清单走，不会与下拉第一项不一致。
  return {
    id: newId('el-'),
    name: '',
    locator: '',
    kind: POM_LOCATOR_KINDS[0].id,
    role: '',
    source: 'manual',
  };
}

/* ================================================================
   1.41.2（F2）：methodName 归一（契约 D1-2 的 pipeline，顺序写死）
   ================================================================ */

export interface MethodNameResult {
  ok: boolean;
  /** 归一后的合法 Java 标识符（`ok=true` 时有效） */
  value: string;
  /** 给用户看的原因（`ok=true` 时为空串） */
  error: string;
}

/**
 * `methodName` 归一 —— 与 t1 契约 D1-2 的六步**逐条对应**。
 *
 * ```
 * ① s0 = String(raw ?? '').trim()
 * ② s0 === ''            → 未指定（ok:true, value:''）
 * ③ !/[A-Za-z]/.test(s0) → 非法（不能只靠 camelCase 兜底）
 * ④ s1 = camelCase(s0)
 * ⑤ m  = javaIdentifier(s1, 'element')
 * ⑥ m.length > 60        → 非法
 * ```
 *
 * **为什么第 ③ 步必须在 `camelCase` 之前**：`camelCase` 对「切不出词」的输入会回退
 * `javaIdentifier('', 'value') = 'value'`（escape.ts:151）。若先调它，`'###'` / `'123'` /
 * `'中文'` 会**静默变成 `value`` —— 与 K-01（数字劫持）同型的误伤，只是换了个入口。
 *
 * **为什么中文一律拒绝而不是剥成 `_`**：`javaIdentifier` 会把中文变 `_`（escape.ts:107-108），
 * `'用户登录'` → `'____'` → 归一后不含字母 → 落到第 ③/⑥ 步拒绝，文案直接要求英文，
 * 比产出 `____()` 好查。
 *
 * 幂等：`normalizeMethodName(normalizeMethodName(x).value).value === normalizeMethodName(x).value`。
 *
 * @param raw 用户输入（可能是任意脏值）
 * @returns `{ ok, value, error }`
 */
export function normalizeMethodName(raw: unknown): MethodNameResult {
  // ① 两端空白
  const s0 = String(raw ?? '').trim();
  // ② 空 = 未指定（合法的「回到自动推断」）
  if (!s0) return { ok: true, value: '', error: '' };
  // ③ 闸门：必须含 ASCII 字母（不许让 camelCase 的 `value` 兜底把非法值变成合法）
  if (!/[A-Za-z]/.test(s0)) {
    return { ok: false, value: '', error: '方法名只能用英文标识符（字母开头，可含数字、_ 与 $）' };
  }
  // ④⑤ 切词 + 合法标识符（关键字补尾 `_`，`class` → `class_`）
  const m = javaIdentifier(camelCase(s0), 'element');
  // ⑥ 长度上限（与生成器的 MAX_BASE_NAME_LEN 同口径：码元）
  if (m.length > 60) return { ok: false, value: '', error: '方法名最多 60 个字符' };
  return { ok: true, value: m, error: '' };
}

/**
 * 保存前把页面草稿归一成「真正要写进 vault 的形状」（契约 §9 [C-110] ②，**本轮唯一的数据丢失路径**）。
 *
 * **为什么必须有这个函数**：原来这段逻辑写在 `ElementLibTab.savePage` 里，按
 * `name / locator / kind / role / note` **逐字段重建**元素对象 —— 任何不在清单里的字段都会被丢掉，
 * 包括迁移回填的 `id`。用户在元素库里「编辑一次 + 保存一次」，元素 id 就被洗白，
 * `UiStep.elementId` 变成悬空引用，AC-8「重开应用后逐字段相等」当场失败。
 *
 * 所以：**白名单必须透传 `id`**，且历史元素缺 id 时补一个新的（`id: el.id || newId('el-')`）。
 * 提成纯函数是为了让「保存后 id 不变」这件事能被单测锁死，而不是靠点一遍界面。
 */
export function cleanPageForWrite(draft: PomPage): PomPage {
  return {
    id: draft.id,
    name: draft.name.trim(),
    baseUrl: draft.baseUrl.trim(),
    className: (draft.className || '').trim(),
    note: (draft.note || '').trim(),
    elements: draft.elements.map((el) => {
      /*
       * 1.41.2（A-01 / 契约 D1-1 + D1-4）：**写端就归一**，落库的是合法 Java 标识符。
       *
       * 以前这里只 `trim()` 后原样落库，归一被挪到弹层（`ElementTable` 的
       * `normalizeMethodName`）—— 于是归一 pipeline 从 1 处变 2 处且**行为不同**：
       * 弹层拒绝非法值，而任何**非弹层写入**（POM JSON 导入、老库、脚本/测试直调本函数）
       * 都能把 `#!#` 这类脏值落库，生成侧再 `javaIdentifier(camelCase(x))` 把它静默变成
       * `value()` —— 正是契约 D1-2 第 ③ 步专门论证要避免的 K-01 型误伤。
       *
       * 现在两条路都走同一个 `normalizeMethodName`：
       * - `ok` 且非空 → 写**归一值**（`'  user_name  '` → `'userName'`，AC-12② 口径）；
       * - `ok` 但为空（空串 / 纯空白 / undefined）→ 不写这个键 = 「回到自动推断」（D1-3）；
       * - `!ok`（非法 / 超长）→ **不落键**，由 `validatePage` 在保存入口统一报错。
       *   为什么不在写端抛：本函数是纯白名单，调用方（保存 / 导入 / 脚本）已有各自的错误出口；
       *   写端静默丢一个非法值比把 `value` 落库安全得多，且保存路径一定会先过 `validatePage`。
       */
      const method = normalizeMethodName(el.methodName);
      return {
        id: el.id ? String(el.id) : newId('el-'), // [C-110] ②：透传，不许写 undefined / 空串
        name: el.name.trim(),
        locator: el.locator, // [C-27]：定位器原样存，转义只在生成器里做
        // t26（AR-7）：**写端也归一 kind**。以前这里写 `kind: el.kind` 原样透传，脏值（`'CSS'` /
        // `'foo'` / `''` / undefined）会原样落库，只能等下次读出来由 `normalizeLocatorKind` 兜底 ——
        // 同一份脏数据在库里躺着，任何直接读 vault 的地方（导出 / 备份比对 / 未来的消费者）都得再归一一次。
        // 写端一处收口更省事，且与 [A0-3] 的口径完全一致（用同一个函数，不新写第二套判定）。
        // 注意 `el.kind === 'role'` 那个判断仍看**原值**：脏值本来就不是 role，归一后也不会变成 role，
        // 所以两个分支不会因为归一而错位。
        kind: normalizeLocatorKind(el.kind),
        ...(el.kind === 'role' ? { role: String(el.role ?? '').trim() } : {}),
        // 1.36.0（B6）：来源必须透传（漏它 = 保存一次就把「粘贴导入 / 手工添加」洗成 `—`）。
        // 用条件展开而不是 `source: el.source`：历史元素没有这个字段时不该多出一个永远空的键。
        ...(el.source ? { source: el.source } : {}),
        // 1.36.0（B8）：试跑结果同样只在**有值**时才写（`hitCount: 0` 是有效值，不能用真值判断）。
        ...(typeof el.hitCount === 'number' ? { hitCount: el.hitCount } : {}),
        ...(el.checkedAt ? { checkedAt: el.checkedAt } : {}),
        // 1.41.2（A-01）：只在归一后**有值**时写 —— 老元素不会多出一个 `methodName: undefined`
        // （序列化后是缺失，但 `'methodName' in el` 为 true，与「可选 + 空值 = 未指定」冲突）。
        ...(method.ok && method.value ? { methodName: method.value } : {}),
        ...(el.note ? { note: el.note } : {}),
      };
    }),
    // 1.39.0（⑥-06）：等待策略是**可选**字段，只有显式 'load' 才落库（缺省不写 = 老数据字节不变）
    ...(draft.waitPolicy === 'load' ? { waitPolicy: 'load' as const } : {}),
    updatedAt: new Date().toISOString(),
  };
}

/* ================================================================
   写入前的上限裁剪（契约 [C-24]/[C-25] 的第 5 个集合 pomPages）
   ================================================================ */

export interface PomWritePlan {
  /** 真正要写进 `ws:set` 的数组 */
  items: PomPage[];
  /** 被裁掉几条（0 = 没超限） */
  dropped: number;
  /** 给用户看的提示文案；`dropped === 0` 时为空串 */
  notice: string;
}

/**
 * 元素库写入前的裁剪计划。
 *
 * **为什么不能直接 `trimToCaps(items)` 了事**：元素库是「改一个元素就整表写回」的形态，
 * 而 `trimToCaps` 按时间从**最旧**开始丢。用户完全可能打开一个很早建的页面改个定位器——
 * 那一刻这条页面的 `updatedAt` 还是旧的（甚至就是全表最旧），如果照常排，
 * **保存后它会被当成最早的清理掉**：用户的操作结果当场消失，而且他多半不会想到是"上限裁剪"干的。
 *
 * 所以这里把**刚保存的那条**（`keepId`）钉成「最新」参与排序，其余照常按 `updatedAt` 排。
 * 只用了 `trimToCaps` 公开的 `timeOf` 选项，没有改它的实现、也没有改数据本身。
 *
 * @param next   即将写入的完整数组（已被调用方增/删/改过）
 * @param keepId 本次操作"刚动过"的那条 id（保存页面时传；删除时不必传）
 */
export function trimPagesForWrite(next: PomPage[], keepId?: string): PomWritePlan {
  const caps = capsOf('pomPages');
  // 钉住的那条用「最大时间戳」而不是改它的 updatedAt：数据保持原样，只影响排序
  const PINNED = '9999-12-31T23:59:59.999Z';
  const cut = trimToCaps(next, caps, {
    timeOf: (p) => (keepId && p.id === keepId ? PINNED : p.updatedAt),
  });
  const notice = cut.dropped
    ? `页面数已达上限（${caps.maxItems}）：${trimNotice(cut.dropped)}；刚保存的页面不会被裁掉`
    : '';
  return { items: cut.items, dropped: cut.dropped, notice };
}