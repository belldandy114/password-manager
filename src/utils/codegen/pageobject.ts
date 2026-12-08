/**
 * 1.2 元素列表 → Java Page Object（Playwright，契约 §3.4 / [C-92]–[C-93]）。
 *
 * 纯函数：元素表进、Java 源码出；不读文件、不碰 IPC、不含时间戳（[C-85]）。
 *
 * 几个**写死**的取舍：
 *
 * 1. **每个元素一个 `public Locator <name>()` 方法，不做字段缓存**（[C-93]）。
 *    Playwright 的 `page.locator(...)` 本身是惰性的，但把 Locator 存成字段会让人以为它是
 *    "某个时刻的元素快照"，页面一跳就容易拿去用错地方；方法每次返回新的 Locator，语义最干净。
 * 2. **`open()` 把 baseUrl 落到 `page.navigate(...)`**：输入里 `baseUrl`/`pageName` 若只出现在注释里，
 *    就是死参数；给一个 `open()` 既让 baseUrl 有用，也省掉每个用例手写导航。
 * 3. **`kind` 的映射写死**：**10 种**（契约 [A0-1]）—— css / xpath / text / role / pw 五种既有，
 *    加 label / placeholder / alttext / title / testid 五种（A₀）。role 只认 Playwright `AriaRole`
 *    枚举里存在的名字；映射不上时**不静默**，降级成 `page.locator("role=...")` 并压告警（[Z-2]：
 *    不用 `AriaRole.valueOf`——那是 Java 枚举的**必抛**运行期异常，比兜底文本更难排查）。
 * 4. **名字冲突必须可预期**：元素名重复 → 加数字后缀并压告警（[C-93] 给了固定文案）；
 *    `page` / `open` 这两个方法名先占位，元素叫 `page` 时自动变成 `page2`，否则生成物编不过。
 *
 * 依赖方向：[C-107] 允许 `pageobject.ts → escape.ts`，反向禁止。
 */

import {
  camelCase, javaIdentifier, javaPackageSegment, javaString, pascalCase,
  type GenOk, type GenFail,
} from './escape';
import { javaComment } from './javaComment';

/**
 * 1.40（契约 §1.3 ADR-3 决策 3 / 方案 §3.4）：**子串匹配**的 kind 清单（6 种）。
 *
 * 依据是 `locatorExpr` 的生成分支（本文件 485–524）：
 * `getByText` / `getByRole(name)` / `getByLabel` / `getByPlaceholder` / `getByAltText` / `getByTitle`
 * 在 Playwright 里都是**子串、忽略大小写**匹配；`css` / `xpath` / `pw` 由选择器或链本身决定唯一性，
 * `testid` 是 `data-testid` 全等 —— 这四种**不是**子串匹配，不许混进来。
 *
 * 用途只有两处（都是「显式标注」，不改任何生成语义）：
 * 1. 生成物文件头的一行注释（`generatePageObject`）；
 * 2. 元素表「子串匹配 · 可能多命中」标签的判定（`ElementTable.tsx`）。
 *
 * ⚠️ 为什么 `exact` 不进数据模型（裁决 ③）：元素库只存 `(kind, locator, roleName)`，
 * 原录制写法若带 `exact: true`，语义更严；这里**不存该选项**，改为在界面上显式标注
 * 「可能多命中」，让用户自己决定换 css 或把文本写长。逐条标注需要加字段，与裁决 ③ 冲突。
 */
export const SUBSTRING_KINDS: readonly PomLocatorKind[] = [
  'text', 'role', 'label', 'placeholder', 'alttext', 'title',
];

/**
 * 生成物文件头的固定注释（契约 ADR-3 决策 3 的**逐字**文案）。
 *
 * 为什么是页面级一行、而不是按元素逐条标注：`reason` 不进库（`PomElementRow` 没有该字段），
 * 逐条标注需要加字段，与裁决 ③ 冲突。页面级一行足以让读生成物的人知道「role 是子串匹配」。
 */
export const SUBSTRING_HEADER_NOTE =
  '// 注意：role 定位按 Playwright 默认（子串、忽略大小写）匹配，可能多命中；需要精确匹配请改用 css 或 pw 链';

/**
 * 元素种类：**10 种**（契约 [A0-1]，`[Z-1]` 追认）。
 *
 * 5 既有（[C-92] + 1.36.0 B6 的 `pw`）：css / xpath / text / role / pw。
 * 5 新增（A₀）：label / placeholder / alttext / title / testid —— 都是 Playwright 的
 * `getByLabel` / `getByPlaceholder` / `getByAltText` / `getByTitle` / `getByTestId` 一族。
 *
 * **为什么是 10 而不是 9**：参考工程 `1148872017/test-tool` 是 9 种，因为它**没有 `pw`**
 * （它不做「原样存一行 Playwright 链」这件事）；本仓库在 1.36.0 已经多了一个 `pw`，
 * 所以 9 + pw = 10。若将来下线 `pw`，才回到 9，且必须同步删掉 [A0-6]③ 与 [A0-7]。
 *
 * `pw` = 「Playwright 链原样存」：用户在元素库里粘的就是一行 JS（`page.getByRole(...).filter(...)`），
 * 这里只做机械改写（见 `pwChainToJava`）。为什么需要它：css/xpath 表达不了 `hasText` / `hasNotText`
 * 这类**语义过滤**，硬塞进 css 会变成 `:has-text()` 这种非标准写法（Playwright 认、浏览器不认），
 * 而元素库的定位器要同时服务「浏览器内校验」和「生成 Java」两个消费者。
 *
 * ⚠️ 这份联合类型是**单一真源**：界面下拉（`pomModel.ts` 的 `KINDS`）与主进程白名单
 * （`electron/element-args.js` 的 `KINDS`）都必须与 `POM_LOCATOR_KINDS` 逐项同序，
 * 不许再写第二份手写数组（[A0-1] 的证伪形态）。
 */
export type PomLocatorKind =
  | 'css' | 'xpath' | 'text' | 'role' | 'pw'          // 既有 5 种
  | 'label' | 'placeholder' | 'alttext' | 'title' | 'testid';  // A₀ 新增 5 种

/**
 * 有序清单（[A0-1]）：顺序 = 界面下拉顺序 = 文档表格顺序 = 主进程白名单顺序。
 * 改这一份就要同步 `electron/element-args.js` 的 `KINDS`（parity 单测会红）。
 */
export const POM_LOCATOR_KINDS: readonly { id: PomLocatorKind; label: string }[] = [
  { id: 'css', label: 'css 选择器' },
  { id: 'xpath', label: 'xpath' },
  { id: 'text', label: '可见文本' },
  { id: 'role', label: '角色（role）' },
  { id: 'pw', label: 'Playwright 链（原样存）' },
  { id: 'label', label: 'label 文本' },
  { id: 'placeholder', label: 'placeholder 文本' },
  { id: 'alttext', label: 'alt 文本' },
  { id: 'title', label: 'title 属性' },
  { id: 'testid', label: 'data-testid' },
];

/** 10 个 id 的纯字符串视图（归一与白名单判断用，不另建数组语义） */
const KIND_IDS: readonly string[] = POM_LOCATOR_KINDS.map((k) => k.id);

/**
 * kind 归一（[A0-3]）：是清单里的 id（**大小写不敏感、两端空白忽略**）→ 原样返回该 id；
 * 其它一切（`undefined` / `null` / 空串 / 数字 / 对象 / 未收录的字符串）→ `'css'`。
 *
 * 为什么兜底成 css：老库里的 `kind` 缺失是历史数据，拦下来等于「打开老元素就退化到无法保存」；
 * 而 `css` 是唯一能对任意字符串都不崩的解释（最坏是运行期 not found，不会生成非法 Java）。
 */
export function normalizeLocatorKind(raw: unknown): PomLocatorKind {
  const s = String(raw ?? '').trim().toLowerCase();
  return (KIND_IDS.includes(s) ? s : 'css') as PomLocatorKind;
}

/* ================================================================
 * 1.41.0：testid 归一 —— 两种写法都吃
 * ================================================================ */

/**
 * `[data-testid="x"]` / `[data-test-id='x']` / `[data-testid=x]` → `x`；其余原样（trim 后）。
 *
 * **为什么必须有这一步**：Playwright 的 `getByTestId(...)` 要的是**属性值**，不是 CSS 选择器。
 * 元素库里 `testid` 这一种的输入框没有约束写法，用户按 CSS 直觉填 `[data-testid="captcha"]`
 * 时，生成物会变成 `page.getByTestId("[data-testid=\"captcha\"]")` —— 编译得过、运行期必然 0 命中，
 * 属于最难排查的一类（与 `xpath=` 写两遍同型，`validatePage` 已为那种情况加了拦截）。
 *
 * 归一放在**生成侧与试跑侧的同一口径**上（`electron/element-args.js` 有同名副本，
 * `pageobjectTestId.test.ts` 锁两边同源），这样用户怎么填都能跑通。
 */
const TEST_ID_SELECTOR_RE = /^\[\s*data-testid\s*=\s*["']?([^"'\]]+?)["']?\s*\]$/i;

export function normalizeTestId(raw: unknown): string {
  const s = String(raw ?? '').trim();
  const m = TEST_ID_SELECTOR_RE.exec(s);
  return m ? m[1].trim() : s;
}

/* ================================================================
 * 1.39.0（⑥）定位器优先级 —— 单一真源
 * ================================================================ */

/**
 * 1.39-⑥-01 / ⑥-02：**定位器优先级表**（契约 §6.2，单一真源）。
 *
 * 用途只有一个：**新采集 / 回灌 / 自动补全建议**时在多个候选里选 kind。
 * **MUST NOT** 用它改写已落库元素的 `kind` —— 那是用户数据，改了就等于悄悄换掉既有生成物。
 *
 * 顺序即优先级（越小越稳）：role > label > testid > placeholder > alttext > title >
 * text > css > xpath。`pw` 不在这张表里：它不参与降级（[A0-6] 保留原因：用户手写的链比
 * 任何自动选择都更贴近意图，见 `pickKindByPriority` 的短路）。
 */
export const LOCATOR_KIND_PRIORITY: readonly PomLocatorKind[] = [
  'role', 'label', 'testid', 'placeholder', 'alttext', 'title', 'text', 'css', 'xpath',
];

/**
 * 1.39-⑥-01：在候选里按优先级选一个 kind（纯函数，零依赖）。
 *
 * 规则（写完就锁在单测里）：
 *  1. 任一条 `kind === 'pw'` 且 locator 非空 → **直接返回 `'pw'`**（不参与降级）；
 *  2. 否则取「优先级最高且 locator 非空」的那条；
 *  3. 全空 / 空数组 → `'css'`（与 `normalizeLocatorKind` 的兜底一致）。
 *
 * @param candidates 候选（脏数据一律容忍：非对象、kind 不在清单里、locator 非字符串都当空）
 * @returns 选中的 kind
 */
export function pickKindByPriority(candidates: readonly unknown[]): PomLocatorKind {
  const list = Array.isArray(candidates) ? candidates : [];
  const rows: { kind: PomLocatorKind; hasLocator: boolean }[] = [];
  for (const raw of list) {
    const c = raw && typeof raw === 'object' ? (raw as { kind?: unknown; locator?: unknown }) : {};
    const kind = normalizeLocatorKind(c.kind);
    const hasLocator = typeof c.locator === 'string' && c.locator.trim() !== '';
    rows.push({ kind, hasLocator });
  }
  // ① pw 短路：用户手写的链优先于任何自动选择
  if (rows.some((r) => r.kind === 'pw' && r.hasLocator)) return 'pw';
  // ② 按优先级取第一个有 locator 的
  for (const kind of LOCATOR_KIND_PRIORITY) {
    if (rows.some((r) => r.kind === kind && r.hasLocator)) return kind;
  }
  // ③ 兜底
  return 'css';
}

export interface PomElement {
  /** 展示名，写在方法注释里；没有 ASCII 时也用作方法名的来源之一 */
  name: string;
  /** 定位器本体：css 选择器 / xpath 表达式 / 可见文本 / 角色名 */
  locator: string;
  kind: PomLocatorKind;
  /**
   * `kind: 'role'` 时的可访问名（`setName(...)` 的值）。
   * 缺省用 `name` —— 元素名通常就是用户看到的按钮名，但对中文界面建议显式给。
   */
  roleName?: string;
  /**
   * 显式指定方法名（英文）。元素名是中文时强烈建议给：
   * `escape.ts` 的 `javaIdentifier` 会把中文整段变成下划线（[C-90] 不许中文标识符），
   * 没有它就只能退化成 `element` / `element2` 这种名字。
   */
  methodName?: string;
}

/* ----------------------------------------------------------------
 * 1.41.0：中文元素名 → 英文方法名（`element` / `element2` / `element3` 的根治）
 *
 * 背景：元素库的主力是中文名（「登录按钮」「账号输入框」），而生成物必须是 ASCII 标识符
 * （`[C-90]`）。原来的退路链「元素名 ASCII → 定位器 ASCII → element」在纯中文名 +
 * 中文定位器（`text=记住登录状态`）上两段都空 → 直接掉成 `element` / `element2` / `element3`，
 * 一份 8 元素的 POM 里 4 个方法叫 `element`，等于没命名。
 *
 * 契约：`methodName` 一旦给了就**永远优先**（显式 > 推断），推断只补它的空位。
 * 推断也不猜语义，只做「词表最长匹配 + 按 kind 取结构位置」，所以同一份输入必然得到同一个名字。
 * ---------------------------------------------------------------- */

/**
 * 中文 → 英文词表（元素库场景高频词）。**只收能提升可读性的词**，不收虚词。
 *
 * 匹配规则：按词长降序做最长匹配（`记住我` 必须先于 `我`、`忘记密码` 必须先于 `密码`），
 * 未收录的字直接丢弃 —— 猜错一个词比留 `element` 更难查，所以宁缺勿滥。
 */
const CN_WORDS: ReadonlyArray<readonly [string, string]> = [
  ['记住我', 'rememberMe'], ['忘记密码', 'forgotPassword'], ['搜索框', 'searchBox'],
  ['用户名', 'username'], ['账号', 'account'], ['账户', 'account'], ['验证码', 'captcha'],
  ['手机号', 'phone'], ['邮箱', 'email'], ['密码', 'password'], ['口令', 'password'],
  ['登录', 'login'], ['登出', 'logout'], ['退出', 'logout'], ['注册', 'register'],
  ['搜索', 'search'], ['查询', 'query'], ['筛选', 'filter'],
  ['提交', 'submit'], ['确认', 'confirm'], ['确定', 'ok'], ['取消', 'cancel'], ['关闭', 'close'],
  ['保存', 'save'], ['删除', 'delete'], ['编辑', 'edit'], ['新增', 'add'], ['添加', 'add'],
  ['列表', 'list'], ['表格', 'table'], ['详情', 'detail'], ['编号', 'id'], ['名称', 'name'],
  ['按钮', 'button'], ['链接', 'link'], ['输入框', 'input'], ['文本框', 'input'], ['输入', 'input'],
  ['下拉', 'select'], ['选择', 'select'], ['复选框', 'checkbox'], ['单选框', 'radio'], ['开关', 'switch'],
  ['图片', 'image'], ['图标', 'icon'], ['头像', 'avatar'], ['状态', 'status'],
  ['标题', 'title'], ['文本', 'text'], ['文案', 'text'], ['提示', 'hint'], ['标签', 'label'], ['容器', 'container'],
  ['弹窗', 'dialog'], ['对话框', 'dialog'], ['菜单', 'menu'], ['导航', 'nav'], ['页签', 'tab'],
  ['首页', 'home'], ['设置', 'settings'], ['工作台', 'dashboard'], ['页面', 'page'],
  ['用户', 'user'], ['行', 'row'], ['列', 'col'],
  /* ---- 1.41 · L-1 扩充：元素库真机上出现频率高、且**无歧义**的一批 ----
     原则没变：只收「加进去一定让名字更像话」的词。像「行」「列」这种容易被
     误吃掉的长词（「行为」「列队」）已经靠「最长匹配」压住了，但仍不外扩到虚词。
     不收「协议」「条款」这类领域词：它们只对某一个站点有意义，加了会在别处误伤。 */
  ['字段', 'field'], ['表头', 'header'], ['分页', 'pager'], ['面板', 'panel'], ['卡片', 'card'],
  ['上一页', 'prevPage'], ['下一页', 'nextPage'], ['清空', 'clear'], ['重置', 'reset'], ['刷新', 'refresh'],
  ['上传', 'upload'], ['下载', 'download'], ['返回', 'back'], ['完成', 'done'], ['开始', 'start'],
  ['停止', 'stop'], ['暂停', 'pause'], ['复制', 'copy'], ['粘贴', 'paste'], ['预览', 'preview'],
  ['导出', 'export'], ['导入', 'import'], ['打印', 'print'], ['更多', 'more'], ['全部', 'all'],
  ['必填', 'required'], ['选填', 'optional'], ['备注', 'remark'], ['描述', 'desc'], ['地址', 'address'],
  ['姓名', 'realName'], ['部门', 'dept'], ['角色', 'role'], ['权限', 'perm'], ['子菜单', 'subMenu'],
  ['面包屑', 'crumb'], ['遮罩', 'mask'], ['错误', 'error'], ['成功', 'success'], ['失败', 'fail'],
  ['警告', 'warn'], ['加载', 'loading'], ['总数', 'total'], ['合计', 'sum'], ['金额', 'amount'],
  ['数量', 'qty'], ['日期', 'date'], ['时间', 'time'], ['任务', 'task'], ['订单', 'order'],
];

/** 按词长降序，保证最长匹配（同长度时保持声明顺序，结果确定） */
const CN_WORDS_SORTED: ReadonlyArray<readonly [string, string]> =
  [...CN_WORDS].sort((a, b) => b[0].length - a[0].length);

/**
 * 混合串 → ASCII 片段数组（ASCII 原样保留，中文走词表，标点丢弃）。
 * 返回 `[]` 表示这条串里**没有任何可用语义**，调用方继续往下退。
 */
function asciiTokens(raw: string): string[] {
  const out: string[] = [];
  let rest = String(raw ?? '');
  let guard = 0;
  while (rest && guard++ < 200) {
    let hit = false;
    for (const [cn, en] of CN_WORDS_SORTED) {
      if (rest.startsWith(cn)) {
        out.push(en);
        rest = rest.slice(cn.length);
        hit = true;
        break;
      }
    }
    if (hit) continue;
    const m = /^[A-Za-z0-9$]+/.exec(rest);
    if (m) {
      out.push(m[0]);
      rest = rest.slice(m[0].length);
      continue;
    }
    rest = rest.slice(1); // 标点 / 空白 / 未收录汉字
  }
  return out;
}

/**
 * `pw` 链 → 一句语义提示（**不整条照搬**）。
 *
 * 曾经拿整条链做 camelCase，生成 `pageGetByRoleListitemFilterHasText()` —— 长度爆炸且不含用户语言。
 * 现在的取法按「最像用户意图」排序：`hasText` / `name` 的引号值 → `getByRole` 的角色 →
 * 最后一个 `locator()` 的 id/class → 其余 getBy* 的实参。
 */
function pwTailHint(raw: string): string {
  const s = String(raw ?? '');
  let last = '';
  const q = /(?:hasText|hasNotText|name)\s*[:=]\s*['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = q.exec(s))) last = m[1];
  if (last && asciiTokens(last).length) return last;

  const role = /getByRole\(\s*['"]([^'"]+)['"]/.exec(s);
  if (role) return role[1];

  let cssLast = '';
  const css = /locator\(\s*['"]([^'"]+)['"]/g;
  while ((m = css.exec(s))) cssLast = m[1];
  if (cssLast) {
    const hit = /#([\w-]+)/.exec(cssLast) || /\.([\w-]+)/.exec(cssLast);
    if (hit) return hit[1];
  }

  const other = /getBy(?:Text|Label|Placeholder|TestId|Title|AltText)\(\s*['"]([^'"]+)['"]/.exec(s);
  return other ? other[1] : '';
}

/**
 * 按 kind 从「定位器 / 可访问名」里取结构语义（元素名给不出东西时用）。
 *
 * 这里**不猜业务语义**，只取那个 kind 在结构上真正承载文本的位置：
 * role 取可访问名、testid 取归一后的值、css 取 `#id` / `.class`、xpath 取末段、pw 取链尾线索。
 */
function tokensByKind(el: PomElement): string {
  const kind = normalizeLocatorKind(el.kind);
  const loc = String(el.locator ?? '');
  switch (kind) {
    case 'role': {
      // 可访问名更接近用户语言（roleName="登录" → login），角色本身（button）只作结尾限定
      const byName = asciiTokens(String(el.roleName ?? '')).join('_');
      const byRole = asciiTokens(loc).join('_');
      return [byName, byRole].filter(Boolean).join('_');
    }
    case 'testid':
      return asciiTokens(normalizeTestId(loc)).join('_');
    case 'text':
    case 'placeholder':
    case 'label':
    case 'title':
    case 'alttext':
      return asciiTokens(loc).join('_');
    case 'css': {
      const id = /#([A-Za-z][\w-]*)/.exec(loc);
      if (id) return asciiTokens(id[1]).join('_');
      const cls = /\.([A-Za-z][\w-]*)/.exec(loc);
      if (cls) return asciiTokens(cls[1]).join('_');
      const attr = /\[\s*[\w-]+\s*=\s*["']?([A-Za-z][\w-]*)["']?\s*\]/.exec(loc);
      return attr ? asciiTokens(attr[1]).join('_') : '';
    }
    case 'xpath': {
      const lastSeg = /([A-Za-z][\w-]*)\s*\]?\s*$/.exec(loc);
      return lastSeg ? asciiTokens(lastSeg[1]).join('_') : '';
    }
    case 'pw':
      return asciiTokens(pwTailHint(loc)).join('_');
    default:
      return '';
  }
}

/**
 * 元素 → 方法名的基名。优先级（写死在单测里）：
 * `methodName` → 元素名（ASCII 或中文词表）→ 按 kind 从定位器 / 可访问名取 → **按 kind 命名**。
 *
 * 1.41.0 之前是「元素名 ASCII → 定位器 ASCII → element」，中文名两段全空就掉成 `element`；
 * 1.41.0 插了词表与按 kind 的取值，纯中文元素名也能产出可读名字（「登录按钮」→ `loginButton`）。
 *
 * 1.41.1（评审 K-01 / A-01）：**删掉「有 ASCII 就直接 camelCase」那一级**。
 * 那一级有两个病，都是「中文被整段丢掉」：
 *   ① `hasAscii` 的字符集含 `0-9` → 「登录2」被判有 ASCII，走 `camelCase('登录2')`，
 *      而 `words()` 按非 ASCII 切词只剩 `['2']` → 方法名 `_2`；
 *   ② 「登录button」同样走 camelCase，中文丢光只剩 `button`。
 * `asciiTokens` 本来就同时吃 ASCII 和中文词表，所以统一走它，不再需要这一级。
 *
 * 1.41.1：最后一级兜底从 `element` 改为 **kind 名本身**。
 * 理由：`element` / `element2` / `element3` 是"完全没有信息"，而 `text` / `title` / `css`
 * 至少告诉读代码的人「这条是按什么定位的」，且三者在同一份文件里天然唯一，不会连号。
 */
/**
 * 方法名的来源，用于「退化告警」——**不能靠比较字符串判断**：
 * 元素名「怪角色」经词表切出 `role`，方法名恰好等于 kind 名，但它并不是退化。
 * 只有在 `source === 'kindName'`（前三级都取不到语义、落到 kind 名兜底）时才算退化。
 */
type NameSource = 'explicit' | 'name' | 'kindTokens' | 'kindName';

interface BaseName {
  name: string;
  source: NameSource;
}

function baseNameOf(el: PomElement, displayName: string): BaseName {
  const explicit = String(el.methodName ?? '').trim();
  if (explicit) return { name: javaIdentifier(camelCase(explicit), 'element'), source: 'explicit' };

  // 1.41.1：`hasLetter` 闸门 —— 纯数字/纯下划线的名字（`_2`、`_1`）不比 kind 名更好，
  // 让它往下退一级，而不是产出一个「看着像名字、其实不含语义」的标识符。
  const byName = asciiTokens(displayName).join('_');
  if (hasLetter(byName)) return { name: javaIdentifier(camelCase(byName), 'element'), source: 'name' };

  const byKind = tokensByKind(el);
  if (hasLetter(byKind)) return { name: javaIdentifier(camelCase(byKind), 'element'), source: 'kindTokens' };

  return { name: javaIdentifier(camelCase(normalizeLocatorKind(el.kind)), 'element'), source: 'kindName' };
}

/**
 * 至少含一个字母才算「有语义」。
 *
 * 为什么不用 `hasAscii`：那个判据含 `0-9` 与 `$`，会把「登录2」判成「有 ASCII」，
 * 而实际可用的只有数字 —— 这正是 K-01 的成因。判定「能不能当方法名」应当看**字母**，
 * 因为 Java 标识符的可读性来自词，不来自数字。
 */
function hasLetter(s: string): boolean {
  return /[A-Za-z]/.test(String(s ?? ''));
}

export interface PageObjectInput {
  className: string;
  packageName?: string;
  /** 页面地址（写进 `DEFAULT_BASE_URL` 常量 + `open()`） */
  baseUrl: string;
  /** 页面名，用于类注释 */
  pageName: string;
  elements: PomElement[];
  lang?: 'java';
  /**
   * 1.39.0（契约 S6.3「等待策略」）：`open()` 末尾要不要补 `page.waitForLoadState();`。
   *
   * **缺省 / `'none'` = 零差异**（⑥-06：其余输出与 1.38 逐字相同）；只有 `'load'` 多一行。
   */
  waitPolicy?: 'none' | 'load';
}

/* ================================================================
   AriaRole 映射
   ================================================================ */

/**
 * Playwright Java `AriaRole` 枚举的**全部**常量（1.43.0 实测 `AriaRole.values()` 导出）。
 * 写死在这里而不是「拼大写就当地图」：拼错了 javac 过不去，而生成物能编译是硬要求。
 */
const ARIA_ROLES = new Set([
  'ALERT', 'ALERTDIALOG', 'APPLICATION', 'ARTICLE', 'BANNER', 'BLOCKQUOTE', 'BUTTON', 'CAPTION',
  'CELL', 'CHECKBOX', 'CODE', 'COLUMNHEADER', 'COMBOBOX', 'COMPLEMENTARY', 'CONTENTINFO',
  'DEFINITION', 'DELETION', 'DIALOG', 'DIRECTORY', 'DOCUMENT', 'EMPHASIS', 'FEED', 'FIGURE',
  'FORM', 'GENERIC', 'GRID', 'GRIDCELL', 'GROUP', 'HEADING', 'IMG', 'INSERTION', 'LINK', 'LIST',
  'LISTBOX', 'LISTITEM', 'LOG', 'MAIN', 'MARQUEE', 'MATH', 'METER', 'MENU', 'MENUBAR', 'MENUITEM',
  'MENUITEMCHECKBOX', 'MENUITEMRADIO', 'NAVIGATION', 'NONE', 'NOTE', 'OPTION', 'PARAGRAPH',
  'PRESENTATION', 'PROGRESSBAR', 'RADIO', 'RADIOGROUP', 'REGION', 'ROW', 'ROWGROUP', 'ROWHEADER',
  'SCROLLBAR', 'SEARCH', 'SEARCHBOX', 'SEPARATOR', 'SLIDER', 'SPINBUTTON', 'STATUS', 'STRONG',
  'SUBSCRIPT', 'SUPERSCRIPT', 'SWITCH', 'TAB', 'TABLE', 'TABLIST', 'TABPANEL', 'TERM', 'TEXTBOX',
  'TIME', 'TIMER', 'TOOLBAR', 'TOOLTIP', 'TREE', 'TREEGRID', 'TREEITEM',
]);

/** `text box` / `text-box` / `textbox` → `TEXTBOX`；返回 null 表示映射不上 */
function ariaRoleOf(raw: string): string | null {
  const key = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return ARIA_ROLES.has(key) ? key : null;
}

/**
 * role 原文 → Java 侧的定位表达式（契约 [A1-2]，`[Z-2]` 定死口径）。
 *
 * - 已知（82 项内）：`{ expr: 'AriaRole.BUTTON', aria: true }`
 * - 未知：`{ expr: 'page.locator("role=fancy-widget")', aria: false }` + 压 1 条告警
 *
 * **永不返回 null、永不抛**，也**永不生成 `AriaRole.valueOf`** ——Java 的 `AriaRole` 是真枚举，
 * `Enum.valueOf` 对不存在的常量名**固定抛** `IllegalArgumentException`，编得过、跑到就 100% 崩，
 * 而 `page.locator("role=x")` 不命中时是超时 + 截图 + 面板高亮（可查）。同样是不工作，一个能定位、一个只能猜。
 */
function ariaRoleExpr(raw: string, warnings: string[]): { expr: string; aria: boolean } {
  const role = ariaRoleOf(raw);
  if (!role) {
    warnings.push(`role 无法映射到 AriaRole：${raw}，已用 page.locator("role=${raw}") 兜底`);
    return { expr: `page.locator(${javaString(`role=${raw}`)})`, aria: false };
  }
  return { expr: `AriaRole.${role}`, aria: true };
}

/* ================================================================
   pw 链：Playwright JS → Java 的机械改写（1.36.0 / B6，方案 §11.4 的 7 条）
   ================================================================ */

/**
 * 链尾的**动作**方法：元素库只存「定位」，所以从第一个动作开始整段丢掉（规则①）。
 * 用集合而不是正则：方法名是有限集，正则会把 `getByText` 里的 `Text` 也当成动作。
 */
const PW_TAIL_ACTIONS = new Set([
  'click', 'dblclick', 'fill', 'type', 'press', 'hover', 'check', 'uncheck', 'selectoption',
  'setinputfiles', 'tap', 'focus', 'blur', 'clear', 'scrollintoviewifneeded', 'waitfor',
  'screenshot', 'evaluate', 'count', 'innertext', 'textcontent', 'getattribute', 'isvisible',
  'isenabled', 'isdisabled', 'inputvalue', 'dispatchevent', 'dragto', 'selecttext', 'setchecked',
]);

/**
 * 转不出的链段（规则⑦）：`filter({has})` / `.or()` / `.and()` / `.nth()`。
 * 为什么不硬转：Java 侧对应的是 `locator.or(other)` / `nth(i)`，语义是「多候选」，而元素库的
 * 一个元素只有**一个**定位器；硬转出来的 Java 与用户在 JS 里看到的不是同一个东西。
 */
const PW_UNSUPPORTED = new Set(['or', 'and', 'nth', 'first', 'last']);

export interface PwChainResult {
  /** 转出来了没有（false 时 `expr` 是 css 兜底，`warnings` 非空） */
  ok: boolean;
  /** Java 侧的定位器表达式（一定以 `page.` 开头，可直接接在 `return` 后面） */
  expr: string;
  /** 链里第一个 `locator("css")` 的 css；没有就是空串 */
  fallbackCss: string;
  warnings: string[];
}

/** 去掉一层字符串引号并解转义（`\"` → `"`） */
function unquote(raw: string): string {
  const s = String(raw ?? '').trim();
  const q = s[0];
  if ((q === '"' || q === "'" || q === '`') && s.length >= 2 && s.endsWith(q)) {
    return s.slice(1, -1).replace(/\\(["'`\\])/g, '$1');
  }
  return s;
}

/** 参数是不是正则字面量（`/^全部$/i`）；是则返回「去锚点后的字符串 + 是否真的去过锚点」 */
function regexToText(raw: string): { text: string; stripped: boolean; isRegex: boolean } {
  const s = String(raw ?? '').trim();
  const m = s.match(/^\/([\s\S]*)\/([a-z]*)$/);
  if (!m) return { text: unquote(s), stripped: false, isRegex: false };
  let body = m[1];
  const stripped = /^\^/.test(body) || /\$$/.test(body);
  body = body.replace(/^\^/, '').replace(/\$$/, '');
  // 正则里的转义在字符串里没有意义，这里只把常见的 `\/` 还原
  return { text: body.replace(/\\\//g, '/'), stripped, isRegex: true };
}

/** 按「顶层 `.`」把链切成段（引号/括号内的点不切） */
function splitChain(src: string): { name: string; args: string }[] {
  const out: { name: string; args: string }[] = [];
  let i = 0;
  const n = src.length;
  const skipSpace = () => { while (i < n && /\s/.test(src[i])) i += 1; };
  skipSpace();
  // 允许整条链带 `page.` 前缀；不带也能解析（规则②会补）
  if (src.startsWith('page.')) i = 'page.'.length;
  while (i < n) {
    skipSpace();
    const nameMatch = /^[A-Za-z_$][\w$]*/.exec(src.slice(i));
    if (!nameMatch) break;
    const name = nameMatch[0];
    i += name.length;
    skipSpace();
    let args = '';
    if (src[i] === '(') {
      let depth = 0;
      let quote = '';
      const start = i + 1;
      for (; i < n; i += 1) {
        const ch = src[i];
        if (quote) {
          if (ch === '\\') { i += 1; continue; }
          if (ch === quote) quote = '';
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
        if (ch === '(') depth += 1;
        if (ch === ')') {
          depth -= 1;
          if (depth === 0) { args = src.slice(start, i); i += 1; break; }
        }
      }
    }
    out.push({ name, args });
    skipSpace();
    if (src[i] === '.') { i += 1; continue; }
    // 后面还有 `;` 之类 → 结束
    if (src[i] === ';') break;
    if (i < n && !/^\s*\./.test(src.slice(i))) break;
  }
  return out;
}

/** 取对象字面量里的某个键的原始值（`{ name: '提交' }` → `'提交'`） */
function optionOf(args: string, key: string): string | null {
  const re = new RegExp(`\\b${key}\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\\/(?:[^\\/\\\\]|\\\\.)*\\/[a-z]*|[^,}]+)`);
  const m = args.match(re);
  return m ? m[1].trim() : null;
}

/**
 * Playwright JS 链 → Java 表达式（纯函数、不抛）。
 *
 * 7 条规则（方案 §11.4，逐条有单测）：
 * ① 去前置 `await` 与尾部动作（`.click()` / `.fill(...)` …）；
 * ② `locator("css")` → `page.locator("css")`；
 * ③ `filter({ hasText })` → `.filter(new Locator.FilterOptions().setHasText(...))`（正则去锚点转字符串 + 告警）；
 * ④ `filter({ hasNotText })` → `setHasNotText(...)`；
 * ⑤ `getByPlaceholder` 等同名方法 → 名字不变、补 `page.` 前缀；
 * ⑥ `getByRole(role, { name })` → `getByRole(AriaRole.X, new Page.GetByRoleOptions().setName("name"))`；
 * ⑦ `filter({ has })` / `.or()` / `.and()` / `.nth()` **转不出** → 告警 + 链里第一个 css 兜底；
 *    连 css 都没有时按裁定 Z9 兜底成 `page.locator("body")` 并明说「请手改」。
 *
 * ⚠️ 本模块是**单向**的（JS → Java），不做 Java → JS 回转；也不静默降级（转不出一律告警）。
 */
export function pwChainToJava(chain: string): PwChainResult {
  const warnings: string[] = [];
  let src = String(chain ?? '').trim().replace(/;$/, '').trim();
  // 规则①：去 `await`
  src = src.replace(/^await\s+/, '').trim();

  const fail = (reason: string, fallbackCss: string): PwChainResult => {
    if (fallbackCss) {
      warnings.push(`Playwright 链转不出 Java（${reason}），已用链里的 css 兜底：${fallbackCss}`);
      return { ok: false, expr: `page.locator(${javaString(fallbackCss)})`, fallbackCss, warnings };
    }
    warnings.push(`Playwright 链转不出 Java（${reason}），且链里没有 css 兜底 —— 已生成 page.locator("body")，请手改`);
    return { ok: false, expr: 'page.locator("body")', fallbackCss: '', warnings };
  };

  if (!src) return fail('空串', '');

  const segs = splitChain(src);
  if (!segs.length) return fail('无法解析成方法调用', '');

  // 先找出链里第一个 css（兜底要用），哪怕它出现在后面
  let fallbackCss = '';
  for (const s of segs) {
    if (s.name === 'locator') {
      const v = regexToText(s.args);
      if (v.text) { fallbackCss = v.text; break; }
    }
  }

  const parts: string[] = [];
  for (let idx = 0; idx < segs.length; idx += 1) {
    const { name, args } = segs[idx];
    const lower = name.toLowerCase();

    // 规则①：尾部动作（从第一个动作起，后面全丢）
    if (PW_TAIL_ACTIONS.has(lower)) {
      if (!parts.length) return fail(`链以动作 .${name}() 开头，没有定位器`, fallbackCss);
      break;
    }
    if (PW_UNSUPPORTED.has(lower)) return fail(`.${name}() 转不出`, fallbackCss);

    if (lower === 'filter') {
      // 规则③/④：hasText / hasNotText 能转；has 转不出（规则⑦）
      const has = optionOf(args, 'has');
      if (has) return fail('filter({ has }) 转不出', fallbackCss);
      const key = optionOf(args, 'hasNotText') ? 'hasNotText' : (optionOf(args, 'hasText') ? 'hasText' : '');
      if (!key) return fail('filter(...) 的参数里没有 hasText / hasNotText', fallbackCss);
      const raw = optionOf(args, key) as string;
      const t = regexToText(raw);
      if (t.isRegex && t.stripped) {
        warnings.push(`filter(${key}) 的正则锚点（^ / $）已去掉，按「包含」匹配："${t.text}"`);
      }
      const setter = key === 'hasText' ? 'setHasText' : 'setHasNotText';
      parts.push(`filter(new Locator.FilterOptions().${setter}(${javaString(t.text)}))`);
      continue;
    }

    if (lower === 'locator') {
      // 规则②：补 page 前缀只在第一段做；后续 `locator()` 属于嵌套（如 `.locator("#x")`），同样同名可用
      const css = regexToText(args).text;
      if (!css) return fail('locator() 没有 css 参数', fallbackCss);
      const call = `locator(${javaString(css)})`;
      parts.push(parts.length ? call : `page.${call}`);
      continue;
    }

    if (lower === 'getbyrole') {
      // 规则⑥ —— **与 `locatorExpr` 的 role 分支同一个入口**（契约 [A1-2]，review AR-1）：
      // 已知角色 → `AriaRole.<KEY>`；未知角色 → `page.locator("role=<raw>")` 兜底（**不再 fail 整链**）。
      // 两条路径行为一致是硬要求：同一个未知角色，走 kind=role 与走 pw 链必须得到同一条表达式 + 同一条告警。
      const commaAt = args.indexOf(',');
      const roleRaw = commaAt >= 0 ? args.slice(0, commaAt) : args;
      const optsRaw = commaAt >= 0 ? args.slice(commaAt + 1) : '';
      const r = ariaRoleExpr(unquote(roleRaw), warnings);
      if (!r.aria) {
        // `r.expr` 形如 `page.locator("role=x")`：首段整条用它；非首段去掉 `page.` 前缀，
        // 变成链上的一段 `locator("role=x")`（`Locator.locator(selector)` 合法，语义等价兜底）
        parts.push(parts.length ? r.expr.replace(/^page\./, '') : r.expr);
        continue;
      }
      const nameRaw = optionOf(optsRaw, 'name');
      // AR-4：roleName 一律 trim（与 `locatorExpr` 的 setName 同一口径）——
      // 不 trim 会生成 `setName(" 提交 ")`，可访问名匹配不上
      const roleName = nameRaw ? regexToText(nameRaw).text.trim() : '';
      const call = `getByRole(${r.expr}${roleName ? `, new Page.GetByRoleOptions().setName(${javaString(roleName)})` : ''})`;
      parts.push(parts.length ? call : `page.${call}`);
      continue;
    }

    // 规则⑤家族：Java 侧同名的方法，参数是字符串
    const SAME_NAME = new Set(['getbytext', 'getbyplaceholder', 'getbylabel', 'getbytitle', 'getbytestid', 'getbyalttext']);
    if (SAME_NAME.has(lower)) {
      const call = `${name}(${javaString(regexToText(args.split(',')[0]).text)})`;
      parts.push(parts.length ? call : `page.${call}`);
      continue;
    }

    return fail(`不认识的方法 .${name}()`, fallbackCss);
  }

  if (!parts.length) return fail('没有可转的定位器段', fallbackCss);
  // 第一段没有 `page.` 前缀（例如链从 `.filter(...)` 开头）→ 无法构成表达式
  if (!parts[0].startsWith('page.')) return fail('链不是从 page.xxx / locator(...) 开头', fallbackCss);
  return { ok: true, expr: parts.join('.'), fallbackCss, warnings };
}

/* ================================================================
   定位器表达式（[A0-2] 的 10 种映射）
   ================================================================ */

/**
 * 脏 kind 在告警里的**显示值**（review AR-8）。
 *
 * 老库里有 `kind` 字段缺失的元素（1.34.0 及以前），告警原本会拼成
 * `未知的元素类型：，已按 css 处理` —— 冒号后面是空的，读的人根本不知道是"没填"还是"填了个看不见的东西"。
 * 口径：拿实际值（两端空白去掉）；空 / 只有空白 → 固定文案 `（空）`；**任何情况下都不出现 `undefined`**。
 */
function rawKindText(raw: string): string {
  return String(raw ?? '').trim() || '（空）';
}

function locatorExpr(el: PomElement, warnings: string[], displayName: string): string {
  const loc = String(el.locator ?? '');
  // 调用点 ①（[A0-3]）：先把 kind 归一，脏值一律当 css；同时保留既有告警文案（不静默）
  const rawKind = String(el.kind ?? '');
  const kind = normalizeLocatorKind(el.kind);
  if (rawKind !== kind) {
    warnings.push(`未知的元素类型：${rawKindText(rawKind)}，已按 css 处理`);
  }
  switch (kind) {
    case 'css':
      return `page.locator(${javaString(loc)})`;
    case 'xpath':
      // Playwright 的 xpath 引擎前缀必须带，否则会按 css 解析；库里存的是**不带前缀**的表达式（[A0-2] 第 2 行）
      return `page.locator(${javaString(`xpath=${loc}`)})`;
    case 'text':
      return `page.getByText(${javaString(loc)})`;
    case 'role': {
      const r = ariaRoleExpr(loc, warnings);
      // 未知角色：`expr` 已经是整条 `page.locator("role=...")`，不能再包 setName（[A1-2]）
      if (!r.aria) return r.expr;
      // AR-4：roleName 一律 `String(...).trim()`（与 `pwChainToJava` 规则⑥ 同一口径）；
      // trim 后为空视为「没填」，退回元素展示名 —— 免得生成 `setName("")`（[C-28] 的失效形态）
      const name = String(el.roleName ?? '').trim() || String(displayName ?? '').trim();
      return `page.getByRole(${r.expr}, new Page.GetByRoleOptions().setName(${javaString(name)}))`;
    }
    case 'pw': {
      // 1.36.0（B6）：把存下来的 Playwright 链机械改写成 Java。转不出**不抛**，
      // 走既有 warnings 机制 + css 兜底（没有 css 时 `page.locator("body")`，裁定 Z9）。
      const r = pwChainToJava(loc);
      for (const w of r.warnings) warnings.push(w);
      return r.expr;
    }
    // A₀ 新增 5 种：与 Playwright Java 的同名方法**逐字一致**，不带 setName / 不带 options（[A0-2]）
    case 'label':
      return `page.getByLabel(${javaString(loc)})`;
    case 'placeholder':
      return `page.getByPlaceholder(${javaString(loc)})`;
    case 'alttext':
      return `page.getByAltText(${javaString(loc)})`;
    case 'title':
      return `page.getByTitle(${javaString(loc)})`;
    case 'testid':
      // 1.41.0：归一后再拼 —— 用户填值或填 `[data-testid="x"]` 都生成同一个表达式
      return `page.getByTestId(${javaString(normalizeTestId(loc))})`;
    default:
      // 类型上不可达（normalizeLocatorKind 已收口），运行时脏数据仍不许让整个生成失败
      warnings.push(`未知的元素类型：${rawKindText(rawKind)}，已按 css 处理`);
      return `page.locator(${javaString(loc)})`;
  }
}

/* ================================================================
   文件规范（[C-102]）
   ================================================================ */

/**
 * 1.39.0（评审 S-05）：把**外部输入**安全地放进 Java 注释体。
 *
 * 为什么必须做：`pageName` / 元素名 / 定位器都会原样拼进 `/** … *\/` 与 `/** 元素：… *\/`。
 * 只要用户（或粘贴导入的脚本）里带一个 `*\/`，注释就地闭合，**后面的内容变成可执行代码** ——
 * 一个「生成 POM」的功能变成了往 Java 文件里注入任意语句的入口。
 *
 * 处理三条（都是必须的，少一条都能被绕）：
 *   ① `*\/` → `* \/`（打断注释终止符，最核心）；
 *   ② 换行 → 空格（否则能伪造 `*\/` 换行后再开新注释，把判据搞乱）；
 *   ③ 截断长度（注释不承载信息量，防超长行把文件搞崩）。
 *
 * @param {unknown} raw
 * @param {number} [max]
 * @returns {string}
 */
/* S2-03（第 2 轮评审）：转义实现已上移到 `./javaComment`，与 RestAssured 生成器共用一份。
   `export { javaComment }` 保留是为了不动既有 import 点（测试里有人从 pageobject 拿它）。 */
export { javaComment };

/**
 * 1.39.0（⑥-06a）：`baseUrl` 归一 —— **去尾斜杠、保留 path**。
 *
 * 为什么归一：`https://host/` 与 `https://host` 是同一个地址，但生成进常量后是两串不同的字面量，
 * 会让「同一个页面的两次生成」产生无意义 diff。只砍尾部 `/`（含多个），**不动**协议、host、
 * query、hash 与中间路径 —— 那不是本函数该管的语义。
 *
 * @param {string} raw 已 trim 过的 baseUrl
 * @returns {string}
 */
export function normalizeBaseUrl(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  // 只砍末尾的斜杠；`https://host/` → `https://host`，`https://host/app/` → `https://host/app`
  const cut = s.replace(/\/+$/, '');
  // 全是斜杠的脏值（`/`、`//`）→ 原样返回，避免把输入清成空串后悄悄改变行为
  return cut || s;
}

/** UTF-8 无 BOM、LF、末尾恰好一个换行、行尾无空格 */
export function normalizeJava(text: string): string {
  const body = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n+$/, '');
  return `${body}\n`;
}

function normalizePackage(packageName: string | undefined, fallback: string): string {
  const raw = String(packageName ?? '').trim() || fallback;
  const segs = raw.split('.').map((seg) => javaPackageSegment(seg)).filter(Boolean);
  return segs.length ? segs.join('.') : fallback;
}

/* ================================================================
   入口
   ================================================================ */

export function generatePageObject(input: PageObjectInput): GenOk | GenFail {
  if (input.lang && input.lang !== 'java') {
    return { ok: false, error: '暂只支持 Java（lang=java）' };
  }

  const className = javaIdentifier(pascalCase(input.className) || 'Page', 'Page');
  const pkg = normalizePackage(input.packageName, 'pages');
  const pkgPath = pkg.split('.').join('/');
  const baseUrl = String(input.baseUrl ?? '').trim();
  // 1.39.0（⑥-06a）：归一（去尾斜杠、保留 path）—— 常量里存归一后的值，`open()` 与重载都用它
  const defaultBaseUrl = normalizeBaseUrl(baseUrl);
  const pageName = String(input.pageName ?? '').trim() || className;
  const elements = Array.isArray(input.elements) ? input.elements : [];

  const warnings: string[] = [];

  // `page` 是构造注入的字段名，`open` 是本生成器自己的方法 —— 先占位，
  // 否则元素叫 page 时会生成两个同名字段/方法，javac 直接报重复定义
  const used = new Set<string>(['page', 'open', 'url']);

  const methods: string[] = [];
  let firstMethod = '';
  /** 1.41.1：退化到 kind 名（`text` / `title` / `css`）的元素数，用于生成后的告警 */
  let degraded = 0;
  for (const el of elements) {
    const displayName = String(el.name ?? '').trim() || 'element';
    const { name: base, source: nameSource } = baseNameOf(el, displayName);
    /*
     * 1.41.1（评审架构「方法名不可显式指定」的缓解）：
     * 用户没有「方法名」这一列可填（这是上轮裁决的结果，本轮不改模型），所以当推断退化到
     * 最后一级（只剩 kind 名）时，必须让他**看得见**——否则他只知道「名字不好听」，
     * 不知道「改元素名就能修」。这里不阻断生成，只压告警。
     *
     * 判据必须用 `nameSource`，**不能**写成 `base === kind 名`：
     * 元素名「怪角色」经词表切出 `role`，方法名恰好等于 kind 名，但那是正常推断
     * （1.41.1 首次实现就这么错过一次，被 pageobjectKinds 的用例抓到）。
     */
    if (nameSource === 'kindName' && displayName !== base) degraded += 1;
    let methodName = base;
    if (used.has(base)) {
      let i = 2;
      while (used.has(`${base}${i}`)) i++;
      methodName = `${base}${i}`;
      warnings.push(`元素名重复：${displayName}，已改为 ${methodName}`);
    }
    used.add(methodName);
    if (!firstMethod) firstMethod = methodName;

    const expr = locatorExpr(el, warnings, displayName);
    /*
     * 1.41.0（F4）：role 元素在注释里补上真正生效的可访问名。
     *
     * 原来只写 `（role=button）`，读生成物的人看不到"这是哪个按钮"，得回头看元素库。
     * 取值口径必须与 `locatorExpr` 的 role 分支**完全一致**（roleName 优先，trim 后为空退回元素名），
     * 否则注释说的名字和 `setName(...)` 里的名字会不一样 —— 那比没有注释更坏。
     * 非 role 元素不加这段（`（css=#a name=xx）` 是噪音）。
     */
    const roleNameEffective = normalizeLocatorKind(el.kind) === 'role'
      ? (String(el.roleName ?? '').trim() || displayName)
      : '';
    const kindDetail = roleNameEffective
      ? `${javaComment(el.kind)}=${javaComment(el.locator)} name=${javaComment(roleNameEffective)}`
      : `${javaComment(el.kind)}=${javaComment(el.locator)}`;
    methods.push(
      [
        // 1.39.0（评审 S-05）：注释体里的几处都是外部输入 → 一律过 javaComment（打断 */ 逃逸）。
        `    /** 元素：${javaComment(displayName)}（${kindDetail}） */`,
        `    public Locator ${methodName}() {`,
        `        return ${expr};`,
        '    }',
      ].join('\n'),
    );
  }

  /* ---- 组装类文件 ---- */
  const hasLocatorMethod = methods.length > 0;
  const usesAria = methods.some((m) => m.includes('AriaRole.'));

  const lines: string[] = [
    `package ${pkg};`,
    '',
  ];
  if (hasLocatorMethod) lines.push('import com.microsoft.playwright.Locator;');
  lines.push('import com.microsoft.playwright.Page;');
  if (usesAria) lines.push('import com.microsoft.playwright.options.AriaRole;');
  lines.push(
    '',
    /*
     * 1.40（契约 §1.3 ADR-3 决策 3）：文件头一行固定注释，**页面级、不按元素逐条**。
     * 位置固定在 import 之后、类 javadoc 之前 —— 读生成物的人第一眼就能看到这条口径，
     * 而它不参与任何定位语义（纯注释，Java 侧零行为变化）。
     */
    SUBSTRING_HEADER_NOTE,
    '',
    '/**',
    ` * ${javaComment(className)}：${javaComment(pageName)} 的 Page Object（由「测试中台」从元素库生成）。`,
    ' *',
    ' * <p>用法：',
    ' * <pre>',
    ` * ${className} page = new ${className}(playwrightPage);`,
    ' * page.open();',
    firstMethod ? ` * page.${firstMethod}().click();` : ' * // 还没有元素：在元素库里加一条再重新生成',
    ' * </pre>',
    ' */',
    `public class ${className} {`,
  );
  // 1.39.0（⑥-06a 的 +1 行）：类体开头的默认地址常量。
  // 位置就在 `private final Page page;` 之前；baseUrl 为空时**一行都不生成**
  // （⑥-06b：退化行为与 1.38 逐字相同，连空行位置都不变）。
  if (defaultBaseUrl) lines.push(`    private static final String DEFAULT_BASE_URL = ${javaString(defaultBaseUrl)};`);
  else lines.push('');
  lines.push(
    '    private final Page page;',
    '',
    `    public ${className}(Page page) {`,
    '        this.page = page;',
    '    }',
    '',
    '    /** 打开页面（baseUrl 由生成时填写，改地址只改这一处） */',
    '    public void open() {',
  );
  // ±0 行：这行是**替换**（原来直接写字符串字面量），不是新增
  lines.push(`        page.navigate(${defaultBaseUrl ? 'DEFAULT_BASE_URL' : javaString(baseUrl)});`);
  // 1.39.0（契约 S6.3「等待策略」）：只有显式 'load' 才多一行（缺省零差异，⑥-06）
  if (input.waitPolicy === 'load') lines.push('        page.waitForLoadState();');
  lines.push('    }');
  // 1.39.0（⑥-06a 的 +2..+3 行）：`open(String)` 重载（多环境 / 录制回放时用别的地址）。
  //
  // 严格的形状约束（⑥-06a「多一行少一行都不通过」）：这里**恰好三行** ——
  // 签名 + `page.navigate(url);` + `}`，**不写 javadoc、不额外加空行**
  // （空行由后面那段 `''` 提供，所以两个 open 方法之间仍有一个空行分隔）。
  // 另注意 ⑥-05：**只生成方法，不生成 `private Locator xxx` 字段**（Locator 存字段会被当元素快照）。
  if (defaultBaseUrl) {
    lines.push(
      '    public void open(String url) {',
      '        page.navigate(url);',
      '    }',
    );
  }

  if (methods.length) {
    lines.push('', methods.join('\n\n'));
  }
  lines.push('}', '');

  // 1.41.1：退化告警放在「已生成」之后——不阻断，只让用户知道改哪里能改名。
  if (degraded > 0) {
    warnings.push(
      `${degraded} 个元素推断不出语义，方法名退化成定位类型名（text / title / css 等）；`
      + '在元素名里加上英文（如「登录按钮」→「login 登录按钮」）即可得到可读方法名',
    );
  }

  return {
    ok: true,
    files: [{
      path: `src/test/java/${pkgPath}/${className}.java`,
      content: normalizeJava(lines.join('\n')),
    }],
    warnings,
  };
}