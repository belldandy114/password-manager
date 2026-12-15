/**
 * 生成代码静态体检（F3，移植自上游 `shared/codeLint.js` 并针对本项目校准）。
 *
 * ============================================================
 * 为什么要有这一层
 * ============================================================
 * 「javac 全绿、运行时必废」那类结构问题编译器一个字都不报，却能靠纯文本规则标出来：
 *   · `page.locator("登录按钮")` / `page.locator("2444")` —— 选择器形状不对，永远 0 命中；
 *   · `getByTestId("[data-testid=\"x\"]")` —— 要属性值却给了 CSS 选择器（本项目 testid 归一漏网）；
 *   · `assertEquals(x, x)` / `assertTrue(true)` —— 断言恒真，等于没写；
 *   · `@Test` 方法体只剩注释 —— 跑起来什么也不做，结果却显示通过；
 *   · `Thread.sleep(5000)` 或固定等待超过 2 处 —— 靠 sleep 硬撑的绿；
 *   · 同一方法里重复声明同名局部变量（生成器多段前置都拼 `String body = ...` 时真会撞）；
 *   · 断言排在导航 / 调接口之前（顺序不变量，必然失败）。
 *
 * 本项目契约（`src/utils/codegen/escape.ts` / `pageobject.ts` / `restassured.ts` / `pojo.ts`）
 * **只产出 Java**（Playwright Page Object + RestAssured + Lombok POJO），所以只做 Java 规则；
 * 上游的 Python 分支（`def test_`、`time.sleep`、`assert x == x`）整体不移植。
 *
 * ============================================================
 * 硬约束（与上游一致，破一条这层就失去意义）
 * ============================================================
 * 1. 纯函数、零 Node 依赖：不 require fs / path / electron，渲染层直接 import；
 * 2. 不改入参、同样输入永远同样输出：按 file 升序 → line 升序 → ruleId 升序，同 file+ruleId+line 去重；
 * 3. 永远返回数组：非数组入参、空文件、非字符串 content、脏 ctx 一律退化成 `[]` 或「这条规则不跑」，绝不抛；
 * 4. **宁可少一条规则，也不许误报**（上游口径：误报率超过 5% 的规则直接下线）。
 *    结构类判断一律基于「字符串与注释被抹成空格」的 masked 文本，避免把代码样例/注释里的字当真实调用。
 *
 * ============================================================
 * 规则清单与「为什么」
 * ============================================================
 * · selector-shape（high）：
 *     抓 `locator(...)` / `frameLocator(...)` 的字面量参数是「纯数字」（少写 `#`，被当元素名）
 *     或「中文且没有任何选择器记号」（CSS 里裸写中文永远匹配不到）。`getByText("中文")` 等**不**在范围内
 *     —— 那是合法文本定位，抓了必误报。带拼接（`"123" + x`）不判。
 * · testid-shape（high，本项目新增）：
 *     上游没有独立 testid kind；本项目 `pageobject.ts:normalizeTestId` 会把 `[data-testid="x"]`
 *     归一成 `x`，但 `pw` 链分支（`pwChainToJava` 的 getByTestId）不走归一，用户手写 CSS 写法会原样进
 *     `getByTestId("[data-testid=\"x\"]")` —— 编译过、运行期必然 0 命中。只抓参数里出现 `data-test-?id`
 *     的形状；`getByTestId("captcha")` / `"login-btn"` / `"#captcha"` 都是合法值，不报（见 pageobject.ts 注释）。
 * · frame-unused（high）：
 *     `FrameLocator frame = ...` 声明后没有任何 `frame.xxx` 用法 —— 死代码、空转。
 *     当前 POM 模板不产出 FrameLocator，这条作为「用户改过生成物 / 以后模板扩展」的防御保留，对现有模板零误报。
 * · assert-tautology（high）：
 *     `assertEquals(x, x)`、`assertTrue(true)`、`assertFalse(false)`、`assertNotNull(new X())`。
 *     只认 Java 写法，且只在代码 token 上匹配（字符串里的 `"assertTrue(true)"` 不算）。
 * · empty-body（mid）：
 *     `@Test` / `@BeforeEach` / `@AfterEach` / `@BeforeAll` / `@AfterAll`（以及 TestNG 的
 *     `@BeforeMethod` 等）标注的方法体为空或只剩注释。只看注解方法，不碰 POM 的普通方法/构造器。
 * · sleep-abuse（mid / low）：
 *     `Thread.sleep(...)` / `waitForTimeout(...)`：单次 ≥3000ms 报 mid，整个文件超过 2 处报 low。
 *     当前模板不产出固定等待；`page.waitForLoadState()` 是条件等待，不在规则内。
 * · step-count-mismatch（high，仅当调用方传 `ctx.steps` 时生效）：
 *     界面勾了 N 步、代码里只有 M 个 `// 1.` 步骤注释。本项目生成物目前不带步骤注释，
 *     不传 steps 时整条规则不跑（绝不猜）；保留是为了将来接步骤生成时同一套口径。
 * · dup-var（mid）：
 *     同一方法体**顶层作用域**重复声明同名局部变量（嵌套块里的合法遮蔽不报）。
 *     本项目真实会撞：`restassured.ts` 的 `@BeforeEach` 里多条带请求体的前置各自拼
 *     `String body = ...;`（`beforeOnes.flatMap`），第二条起就是 javac 过不去的重复声明。
 * · assert-before-request（mid）：
 *     断言行出现在第一条 `navigate` / `given` / `.when()` 之前 —— 顺序反了必然失败。
 *     `import` / `package` 行跳过（`import static ...given;` 不算动作）。
 *
 * ============================================================
 * 明确不做 / 主动下线的（免得以后当遗漏补回来）
 * ============================================================
 * · `pom-frame-mix`（不做）：POM 模式下 `page.frameLocator(...)` 本来就是合法入口，
 *   「混用」判不准，需要知道每个元素归属哪个页面类，纯文本做不到，做出来只会误伤正常产物。
 * · `undefined-var`（不做）：精确版要符号表 + 作用域分析（重写一遍 javac）；廉价版（残留 `{{name}}`）
 *   会误伤设计如此的环境变量占位符（本项目 RestAssured 模板明确保留 `{{token}}` 给用户替换）。
 * · Python 规则（不移植）：本项目生成物只有 Java，`lang` 不是 Java 也不存在（本入口不接收 lang）。
 * · `bool('false')` 恒真（不做）：Groovy/JMeter 侧问题，不归生成 Java 体检管。
 */

export type LintSeverity = 'high' | 'mid' | 'low';

/** 规则清单（顺序仅用于文档 / 展示；实际返回按 file → line → ruleId 排序） */
export const RULE_IDS = [
  'selector-shape',
  'testid-shape',
  'frame-unused',
  'assert-tautology',
  'empty-body',
  'sleep-abuse',
  'step-count-mismatch',
  'dup-var',
  'assert-before-request',
] as const;

export type LintRuleId = (typeof RULE_IDS)[number];

/** 给界面看的中文规则名（与 ruleId 一一对应） */
export const RULE_LABELS: Record<LintRuleId, string> = {
  'selector-shape': '选择器形状',
  'testid-shape': 'testid 写法',
  'frame-unused': 'iframe 未使用',
  'assert-tautology': '断言恒真',
  'empty-body': '空方法体',
  'sleep-abuse': '固定等待',
  'step-count-mismatch': '步骤数不一致',
  'dup-var': '重复声明',
  'assert-before-request': '断言早于请求',
};

const RULE_ID_SET: ReadonlySet<string> = new Set(RULE_IDS);

export interface LintFinding {
  /** 生成物文件名 / 相对路径（取自入参的 `name` 或 `path`；都缺时为空串） */
  file: string;
  ruleId: LintRuleId;
  severity: LintSeverity;
  /** 1 基行号；无法定位时为 0 */
  line: number;
  message: string;
  hint: string;
}

/** 入参文件：兼容 `GeneratedFile`（`{ path, content }`）与 `{ name, content }` 两种写法 */
export interface LintFile {
  name?: string;
  path?: string;
  content: unknown;
}

export interface LintContext {
  /** 界面步骤列表（可选；传了才会评估 step-count-mismatch） */
  steps?: unknown;
  pageName?: unknown;
}

type RawFinding = Omit<LintFinding, 'file'>;

/* ============================================================
 * 常量
 * ============================================================ */

/** 中文（含扩展 A/B 与兼容区）：CSS 选择器里裸写中文一定匹配不到任何元素 */
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

/** 选择器里「一眼能看出它是选择器」的字符；出现任意一个就不再按「界面上的字」处理 */
const SEL_PUNCT_RE = /[#.[\]:>*~+/=@$^|()"'\\]/;

/** 固定等待的写法（Java Playwright：Thread.sleep / page.waitForTimeout） */
const SLEEP_CALLS: ReadonlyArray<{ re: RegExp; ms: number }> = [
  { re: /\bThread\s*\.\s*sleep\s*\(\s*(\d+(?:\.\d+)?)/g, ms: 1 },
  { re: /\bwaitForTimeout\s*\(\s*(\d+(?:\.\d+)?)/g, ms: 1 },
];

/** 步骤注释的写法：`// 3. 点击 登录` / `// 前置 1. 调用接口：...` */
const STEP_MARK_RE = /^\s*(?:\/\/|#)\s*(?:前置|后置)?\s*(\d+)\.\s/;

/** Java 里值得体检的方法注解（只认这几个，避免把 catch 块当方法体） */
const JAVA_ANNO_RE =
  /^\s*@(?:Test|BeforeMethod|AfterMethod|BeforeClass|AfterClass|BeforeTest|AfterTest|BeforeEach|AfterEach|BeforeAll|AfterAll)\b/;

/** Java 顶层局部变量声明（`String x = ...` / `Response resp1 = ...` / `int[] xs = ...` / `final Foo f = ...`） */
const JAVA_DECL_RE =
  /\b(?:final\s+)?(?:(?:String|int|long|double|float|boolean|char|byte|short|var)|[A-Z][A-Za-z0-9_]*(?:\.[A-Z][A-Za-z0-9_]*)*(?:<[^;{}]*>)?)(?:\s*\[\s*\])?\s+([a-z_$][A-Za-z0-9_$]*)\s*=(?!=)/g;

const ACTION_RE = /\b(?:navigate|goto|given)\b|\.\s*when\s*\(\s*\)/;
const ASSERT_RE =
  /\b(?:assertThat|assertEquals|assertFalse|assertNotNull|assertNull|assertStatus|assertTrue|expect\s*\()|\bassert\s*[(\s]/;

/* ============================================================
 * 1. 词法预处理
 * ============================================================ */

/**
 * 把 Java 源码里的注释 / 字符串抹成空格（保留换行与原长度）。
 *
 * @param src 源码
 * @param keepStrings true = 只抹注释（保留字符串内容，供 selector-shape 读取定位参数字面量）；
 *                    false = 注释和字符串都抹掉（供结构判断，防止字符串里的 `assertTrue(true)` 误报）
 */
function maskJava(src: string, keepStrings: boolean): string {
  const text = String(src);
  const out = text.split('');
  const n = text.length;
  const blank = (from: number, to: number) => {
    const end = Math.min(to, n);
    for (let k = from; k < end; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  let i = 0;
  while (i < n) {
    const c = text.charAt(i);
    const c2 = text.charAt(i + 1);
    const c3 = text.substring(i, i + 3);
    if (c === '/' && c2 === '/') {
      let j = i;
      while (j < n && text.charAt(j) !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '/' && c2 === '*') {
      let j = i + 2;
      while (j < n && !(text.charAt(j) === '*' && text.charAt(j + 1) === '/')) j++;
      j = Math.min(n, j + 2);
      blank(i, j);
      i = j;
      continue;
    }
    // Java 文本块 """...""" 必须先于单引号 / 双引号判断
    if (c3 === '"""') {
      let j = i + 3;
      while (j < n && text.substring(j, j + 3) !== '"""') j++;
      j = Math.min(n, j + 3);
      if (!keepStrings) blank(i, j);
      i = j;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n) {
        const ch = text.charAt(j);
        if (ch === '\\') {
          j += 2;
          continue;
        }
        if (ch === c) {
          j++;
          break;
        }
        if (ch === '\n') break; // 未闭合：到行尾收手，别让一行坏掉整份文件
        j++;
      }
      if (!keepStrings) blank(i, j);
      i = j;
      continue;
    }
    i++;
  }
  return out.join('');
}

interface LintState {
  text: string;
  lines: string[];
  /** 注释 + 字符串都已抹掉（只剩结构） */
  masked: string;
  maskedLines: string[];
  /** 只抹注释、保留字符串（用于读选择器字面量） */
  codeLines: string[];
  /** 每行在源码里的起始下标（masked 与源码等长，共用一份） */
  starts: number[];
  ctx: LintContext;
}

function buildState(code: string, ctx: LintContext): LintState {
  const text = String(code);
  const masked = maskJava(text, false);
  const noComments = maskJava(text, true);
  const lines = text.split('\n');
  const maskedLines = masked.split('\n');
  const codeLines = noComments.split('\n');
  const starts: number[] = [];
  let off = 0;
  for (let i = 0; i < lines.length; i++) {
    starts.push(off);
    off += lines[i].length + 1;
  }
  return { text, lines, masked, maskedLines, codeLines, starts, ctx };
}

/** 字符下标 → 1 基行号 */
function lineOf(st: LintState, idx: number): number {
  const starts = st.starts;
  let lo = 0;
  let hi = starts.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= idx) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans + 1;
}

function escapeRe(s: string): string {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 从 fromIdx 起找方法体的 `{`；跳过注解参数里的括号，遇到 `;` / `}` 说明不是方法体 */
function findOpenBrace(masked: string, fromIdx: number): number {
  let i = fromIdx;
  let paren = 0;
  while (i < masked.length) {
    const ch = masked.charAt(i);
    if (ch === '(') paren++;
    else if (ch === ')') paren--;
    else if (paren <= 0 && ch === '{') return i;
    else if (paren <= 0 && (ch === ';' || ch === '}')) return -1;
    i++;
  }
  return -1;
}

/** 从 `{` 下标找配对的 `}`；找不到返回 -1 */
function matchBrace(masked: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < masked.length; i++) {
    const ch = masked.charAt(i);
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 按顶层逗号切函数实参（括号 / 中括号 / 花括号都算层级，字符串里的逗号不算） */
function splitArgs(raw: string, openIdx: number): string[] {
  const text = String(raw);
  const n = text.length;
  const args: string[] = [];
  let depth = 0;
  let cur = '';
  let quote = '';
  for (let i = openIdx; i < n; i++) {
    const ch = text.charAt(i);
    if (quote) {
      if (ch === '\\') {
        cur += ch + text.charAt(i + 1);
        i++;
        continue;
      }
      cur += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
      if (depth === 1) continue;
      cur += ch;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) {
        args.push(cur);
        return args.map((s) => s.trim());
      }
      cur += ch;
      continue;
    }
    if (ch === ',' && depth === 1) {
      args.push(cur);
      cur = '';
      continue;
    }
    if (depth >= 1) cur += ch;
  }
  if (cur.trim() !== '') args.push(cur);
  return args.map((s) => s.trim());
}

/**
 * 解析 Java 字符串/字符字面量（从 raw 的 pos 处引号开始，不跨行）。
 * 返回解码后的值与闭合引号后的位置；不是字面量 / 未闭合返回 null。
 */
function parseJavaLiteral(raw: string, pos: number): { value: string; end: number } | null {
  const q = raw.charAt(pos);
  if (q !== '"' && q !== "'") return null;
  let value = '';
  for (let i = pos + 1; i < raw.length; i++) {
    const ch = raw.charAt(i);
    if (ch === '\\') {
      const next = raw.charAt(i + 1);
      if (next === 'n') value += '\n';
      else if (next === 't') value += '\t';
      else if (next === 'r') value += '\r';
      else value += next;
      i++;
      continue;
    }
    if (ch === q) return { value, end: i + 1 };
    value += ch;
  }
  return null;
}

/** 从 masked 行里的 `call(` 匹配位置，去原行读取紧跟的第一个字面量实参 */
function literalArgAfter(
  st: LintState,
  lineIdx: number,
  maskedMatchEnd: number,
): { value: string; end: number } | null {
  const rawLine = st.lines[lineIdx];
  let p = maskedMatchEnd;
  while (p < rawLine.length && (rawLine.charAt(p) === ' ' || rawLine.charAt(p) === '\t')) p++;
  const lit = parseJavaLiteral(rawLine, p);
  if (!lit) return null;
  // 拼接表达式（`"123" + id`）不是纯字面量，不判（避免误伤动态选择器）
  let q = lit.end;
  while (q < rawLine.length && (rawLine.charAt(q) === ' ' || rawLine.charAt(q) === '\t')) q++;
  if (rawLine.charAt(q) === '+') return null;
  return lit;
}

/* ============================================================
 * 2. 规则：selector-shape（high）
 * ============================================================ */

/**
 * 判断一个定位参数「不像选择器」。只抓两种有把握的：
 * 纯数字（少写 `#`）与「含中文且没有任何选择器记号」；`div span` 这种合法 CSS 不抓。
 */
function selectorVerdict(sel: string): '' | 'num' | 'cjk' {
  const s = String(sel === undefined || sel === null ? '' : sel).trim();
  if (!s) return '';
  if (/^\d+$/.test(s)) return 'num';
  if (CJK_RE.test(s) && !SEL_PUNCT_RE.test(s)) return 'cjk';
  return '';
}

function ruleSelectorShape(st: LintState): RawFinding[] {
  const out: RawFinding[] = [];
  const callRe = /\b(frameLocator|frame_locator|locator)\s*\(/g;
  for (let i = 0; i < st.maskedLines.length; i++) {
    const maskedLine = st.maskedLines[i];
    if (maskedLine.trim() === '') continue;
    callRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = callRe.exec(maskedLine)) !== null) {
      const lit = literalArgAfter(st, i, m.index + m[0].length);
      if (!lit) continue;
      const sel = lit.value.trim();
      const verdict = selectorVerdict(sel);
      if (!verdict) continue;
      const call = m[1];
      const line = i + 1;
      if (verdict === 'num') {
        out.push({
          ruleId: 'selector-shape',
          severity: 'high',
          line,
          message: `${call}("${sel}") 里的「${sel}」是纯数字：它被当成元素名字，不会匹配任何元素`,
          hint: `元素 id 要写成「#${sel}」（或 ${call}("[id='${sel}']")），改完重新生成`,
        });
      } else {
        out.push({
          ruleId: 'selector-shape',
          severity: 'high',
          line,
          message: `${call}("${sel}") 里填的是中文名称，不是选择器：CSS 里裸写中文永远匹配不到元素`,
          hint: `换成真实选择器（#id / .class / [name=xx]），要按文字找就改写 getByText("${sel}")`,
        });
      }
    }
  }
  return out;
}

/* ============================================================
 * 3. 规则：testid-shape（high，本项目新增）
 * ============================================================ */

function ruleTestIdShape(st: LintState): RawFinding[] {
  const out: RawFinding[] = [];
  const callRe = /\bgetByTestId\s*\(/g;
  for (let i = 0; i < st.maskedLines.length; i++) {
    const maskedLine = st.maskedLines[i];
    if (maskedLine.trim() === '') continue;
    callRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = callRe.exec(maskedLine)) !== null) {
      const lit = literalArgAfter(st, i, m.index + m[0].length);
      if (!lit) continue;
      const v = lit.value.trim();
      if (!/data-test-?id/i.test(v)) continue;
      out.push({
        ruleId: 'testid-shape',
        severity: 'high',
        line: i + 1,
        message: `getByTestId("${v}") 里填的是 CSS 属性选择器：getByTestId 要的是 data-testid 的属性值，按原样匹配必然 0 命中`,
        hint: '去掉 [data-testid="..."] 外壳，只留属性值（例如 "captcha"），改完重新生成',
      });
    }
  }
  return out;
}

/* ============================================================
 * 4. 规则：frame-unused（high）
 * ============================================================ */

function ruleFrameUnused(st: LintState): RawFinding[] {
  const out: RawFinding[] = [];
  const javaDecl = /\bFrameLocator\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/;
  for (let i = 0; i < st.maskedLines.length; i++) {
    const m = javaDecl.exec(st.maskedLines[i]);
    if (!m) continue;
    const name = m[1];
    // 声明之后的每一行里有没有「name.」这种真正用到的写法（注释/字符串已被 mask，不会误判）
    const useRe = new RegExp('\\b' + escapeRe(name) + '\\s*\\.');
    let used = false;
    for (let j = i + 1; j < st.maskedLines.length; j++) {
      if (useRe.test(st.maskedLines[j])) {
        used = true;
        break;
      }
    }
    if (used) continue;
    out.push({
      ruleId: 'frame-unused',
      severity: 'high',
      line: i + 1,
      message: `iframe 变量「${name}」声明了，但后面没有任何一步在它里面操作 —— 这行是死代码，跑起来就是空转`,
      hint: '要么把要做的操作放进这个 iframe 里（切进之后再加步骤），要么把「切进 iframe / 退出 iframe」这两步删掉',
    });
  }
  return out;
}

/* ============================================================
 * 5. 规则：assert-tautology（high）
 * ============================================================ */

function ruleAssertTautology(st: LintState): RawFinding[] {
  const out: RawFinding[] = [];
  for (let i = 0; i < st.maskedLines.length; i++) {
    const masked = st.maskedLines[i];
    if (masked.trim() === '') continue; // 注释 / 空行
    const line = i + 1;

    // ① assertEquals(x, x) / assertEqual(x, x)：两边一模一样 → 恒真
    const eqRe = /\b(?:assertEquals|assertEqual)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = eqRe.exec(masked)) !== null) {
      const open = m.index + m[0].length - 1; // masked 与 codeLines 等长，下标可直接对到原行
      const args = splitArgs(st.codeLines[i], open);
      if (args.length >= 2 && args[0] !== '' && args[0] === args[1]) {
        out.push({
          ruleId: 'assert-tautology',
          severity: 'high',
          line,
          message: `断言的期望值和实际值是同一个东西（都是「${args[0]}」）：这条断言永远通过，测不出任何问题`,
          hint: '把期望值写成一个固定的字面量或常量（如 "登录成功"），实际值写真正要验的那个变量',
        });
        break;
      }
    }

    // ② assertTrue(true) / assertFalse(false)：恒真
    if (/\bassertTrue\s*\(\s*true\s*\)/.test(masked)) {
      out.push({
        ruleId: 'assert-tautology',
        severity: 'high',
        line,
        message: '断言写成了 assertTrue(true)：这一条必然是绿的，把真正要验的条件漏掉了',
        hint: '把 true 换掉，写成真正要成立的条件（如 resp.statusCode() == 200 / locator.isVisible()）',
      });
    }
    if (/\bassertFalse\s*\(\s*false\s*\)/.test(masked)) {
      out.push({
        ruleId: 'assert-tautology',
        severity: 'high',
        line,
        message: '断言写成了 assertFalse(false)：这一条必然是绿的，把真正要验的条件漏掉了',
        hint: '把 false 换掉，写成真正要成立的条件',
      });
    }

    // ③ assertNotNull(new X())：刚 new 出来的东西永远不为 null
    if (/\bassertNotNull\s*\(\s*new\s+[A-Za-z_][A-Za-z0-9_.]*\s*(?:<[^>]*>)?\s*\(/.test(masked)) {
      out.push({
        ruleId: 'assert-tautology',
        severity: 'high',
        line,
        message: '断言写成了 assertNotNull(new ...)：刚 new 出来的对象永远不为 null，这条断言恒真',
        hint: '改成断言真正可能为空的那个值（接口返回对象、查库结果、locator 匹配结果）',
      });
    }
  }
  return out;
}

/* ============================================================
 * 6. 规则：empty-body（mid）
 * ============================================================ */

interface MethodSpan {
  open: number;
  close: number;
  declLine: number;
}

/** Java：找出 @Test / @BeforeEach / ... 标注的方法体区间 */
function javaMethodSpans(st: LintState): MethodSpan[] {
  const spans: MethodSpan[] = [];
  for (let i = 0; i < st.maskedLines.length; i++) {
    const m = JAVA_ANNO_RE.exec(st.maskedLines[i]);
    if (!m) continue;
    const from = st.starts[i] + m.index + m[0].length;
    const open = findOpenBrace(st.masked, from);
    if (open < 0) continue;
    const close = matchBrace(st.masked, open);
    if (close < 0) continue;
    // 声明行 = 注解之后第一个非空字符所在的行（通常是 `public void xxx() {`）
    let declPos = from;
    while (declPos < open && /\s/.test(st.masked.charAt(declPos))) declPos++;
    spans.push({ open, close, declLine: lineOf(st, declPos) });
  }
  return spans;
}

function ruleEmptyBody(st: LintState): RawFinding[] {
  const out: RawFinding[] = [];
  for (const sp of javaMethodSpans(st)) {
    const inner = st.masked.slice(sp.open + 1, sp.close);
    if (inner.trim() !== '') continue; // 有代码（注释已被 mask 成空白）
    out.push({
      ruleId: 'empty-body',
      severity: 'mid',
      line: sp.declLine,
      message: '这个方法的方法体是空的（只有注释）：跑起来什么也不做，结果却是「通过」',
      hint: '要么把步骤补回来，要么删掉这个空方法 —— 空用例比没用例更误导人',
    });
  }
  return out;
}

/* ============================================================
 * 7. 规则：sleep-abuse（mid / low）
 * ============================================================ */

function ruleSleepAbuse(st: LintState): RawFinding[] {
  const out: RawFinding[] = [];
  const hits: Array<{ line: number; ms: number }> = [];
  for (let i = 0; i < st.maskedLines.length; i++) {
    const line = st.maskedLines[i];
    for (const c of SLEEP_CALLS) {
      c.re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = c.re.exec(line)) !== null) {
        const n = Number(m[1]);
        if (!isFinite(n)) continue;
        hits.push({ line: i + 1, ms: n * c.ms });
      }
    }
  }
  if (!hits.length) return out;
  const tooMany = hits.length > 2;
  for (const h of hits) {
    const sec = Math.round((h.ms / 1000) * 100) / 100;
    if (h.ms >= 3000) {
      out.push({
        ruleId: 'sleep-abuse',
        severity: 'mid',
        line: h.line,
        message: `这里固定等了 ${h.ms} 毫秒（${sec} 秒）：页面快的时候白等，慢的时候还是不够`,
        hint: '换成条件等待（等到元素可见 / 等到地址变化 / 等接口返回），别用固定时长顶',
      });
    } else if (tooMany) {
      out.push({
        ruleId: 'sleep-abuse',
        severity: 'low',
        line: h.line,
        message: `整个文件里有 ${hits.length} 处固定等待：多半是元素定位不稳，靠 sleep 硬撑出来的绿`,
        hint: '先修定位或换成条件等待（waitForLoadState / waitForSelector），把固定等待减到 2 处以内',
      });
    }
  }
  return out;
}

/* ============================================================
 * 8. 规则：step-count-mismatch（high）
 * ============================================================ */

function methodAnchorLine(st: LintState): number {
  for (let i = 0; i < st.maskedLines.length; i++) {
    if (/^\s*@Test\b/.test(st.maskedLines[i])) return i + 1;
  }
  for (let i = 0; i < st.maskedLines.length; i++) {
    if (/\bvoid\s+[A-Za-z_$][A-Za-z0-9_$]*\s*\(/.test(st.maskedLines[i])) return i + 1;
  }
  return 0;
}

function ruleStepCount(st: LintState): RawFinding[] {
  const rawSteps = Array.isArray(st.ctx.steps) ? st.ctx.steps : null;
  if (!rawSteps) return []; // 没有步骤列表 → 这条规则不跑（不猜）
  const steps = rawSteps.filter((s) => !!s);
  if (!steps.length) return [];
  if (String(st.text).trim() === '') return [];

  const seen = new Set<number>();
  for (let i = 0; i < st.lines.length; i++) {
    const m = STEP_MARK_RE.exec(st.lines[i]);
    if (!m) continue;
    const n = Number(m[1]);
    if (n > 0) seen.add(n);
  }
  const marked = seen.size;
  // 一行步骤注释都没有 = 这不是带步骤注释的产物（现有 POM/RestAssured/POJO 模板都不带），不猜，直接不跑
  if (!marked) return [];
  if (marked >= steps.length) return [];

  const missing = steps.length - marked;
  const pageName = String(st.ctx.pageName === undefined || st.ctx.pageName === null ? '' : st.ctx.pageName).trim();
  const where = pageName ? `页面「${pageName}」` : '界面';
  return [
    {
      ruleId: 'step-count-mismatch',
      severity: 'high',
      line: methodAnchorLine(st),
      message: `${where}勾了 ${steps.length} 步，生成的代码里只有 ${marked} 步（少了 ${missing} 步）`,
      hint: '少掉的那几步多半是「动作 id 不认识」或「元素没配定位」被静默跳过：回积木里补齐再重新生成',
    },
  ];
}

/* ============================================================
 * 9. 规则：dup-var（mid）
 * ============================================================ */

function ruleDupVar(st: LintState): RawFinding[] {
  const out: RawFinding[] = [];
  for (const sp of javaMethodSpans(st)) {
    const bodyStart = sp.open + 1;
    const body = st.masked.slice(bodyStart, sp.close);
    const seen = new Map<string, number>();
    let scan = 0;
    let depth = 0;
    const advanceTo = (pos: number) => {
      while (scan < pos) {
        const ch = body.charAt(scan++);
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
      }
    };
    JAVA_DECL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = JAVA_DECL_RE.exec(body)) !== null) {
      advanceTo(m.index);
      // 只看方法体顶层（depth === 0）；嵌套块里的同名变量是合法遮蔽，不报
      if (depth !== 0) continue;
      // 必须是语句起点（防止把 for (int i = 0; ...) 之类括号内的声明当成顶层声明）
      let p = m.index - 1;
      while (p >= 0 && /\s/.test(body.charAt(p))) p--;
      if (p >= 0 && !/[;{}]/.test(body.charAt(p))) continue;
      const name = m[1];
      const line = lineOf(st, bodyStart + m.index);
      const prev = seen.get(name);
      if (prev === undefined) {
        seen.set(name, line);
      } else if (prev !== line) {
        out.push({
          ruleId: 'dup-var',
          severity: 'mid',
          line,
          message: `变量「${name}」在同一个方法里被声明了两次（第 ${prev} 行已经声明过）`,
          hint: '第二次改成重新赋值（去掉前面的类型），或者换一个变量名 —— 重复声明编译就过不去',
        });
      }
    }
  }
  return out;
}

/* ============================================================
 * 10. 规则：assert-before-request（mid）
 * ============================================================ */

function ruleAssertBeforeRequest(st: LintState): RawFinding[] {
  let firstAssert = -1;
  let firstAction = -1;
  for (let i = 0; i < st.maskedLines.length; i++) {
    const line = st.maskedLines[i];
    const trimmed = line.trim();
    if (trimmed === '') continue;
    // import / package 行里有 assertThat / given 之类，别当断言或动作
    if (/^(?:import|package|from)\b/.test(trimmed)) continue;
    if (firstAction < 0 && ACTION_RE.test(line)) firstAction = i + 1;
    if (firstAssert < 0 && ASSERT_RE.test(line)) firstAssert = i + 1;
    if (firstAction > 0 && firstAssert > 0) break;
  }
  if (firstAssert <= 0 || firstAction <= 0) return [];
  if (firstAssert >= firstAction) return [];
  return [
    {
      ruleId: 'assert-before-request',
      severity: 'mid',
      line: firstAssert,
      message: `断言写在「打开地址 / 调用接口」之前（第 ${firstAction} 行才真正发请求）：这时候页面上什么都没有，断言必然失败`,
      hint: '把这一步断言挪到请求 / 导航之后 —— 顺序反了，不是元素或接口的问题',
    },
  ];
}

/* ============================================================
 * 11. 入口
 * ============================================================ */

const RULES: ReadonlyArray<(st: LintState) => RawFinding[]> = [
  ruleSelectorShape,
  ruleTestIdShape,
  ruleFrameUnused,
  ruleAssertTautology,
  ruleEmptyBody,
  ruleSleepAbuse,
  ruleStepCount,
  ruleDupVar,
  ruleAssertBeforeRequest,
];

/**
 * 对一批生成文件做静态体检（只提示，不改内容）。
 *
 * @param files 生成文件列表（`{name, content}` 或 `{path, content}`）；非数组 / 脏条目忽略
 * @param ctx   可选上下文；目前只有 `steps` / `pageName` 供 step-count-mismatch 使用
 * @returns 永远返回数组；按 file 升序 → line 升序 → ruleId 升序，稳定可复现。
 */
export function lintGeneratedCode(files: LintFile[], ctx?: LintContext): LintFinding[] {
  try {
    if (!Array.isArray(files) || files.length === 0) return [];
    const context: LintContext =
      ctx && typeof ctx === 'object' ? (ctx as LintContext) : {};
    const raw: LintFinding[] = [];

    for (const f of files) {
      try {
        if (!f || typeof f !== 'object') continue;
        const content = (f as LintFile).content;
        if (typeof content !== 'string' || content.trim() === '') continue;
        const nameRaw =
          (f as { name?: unknown }).name !== undefined
            ? (f as { name?: unknown }).name
            : (f as { path?: unknown }).path;
        const file = typeof nameRaw === 'string' ? nameRaw : '';
        const st = buildState(content, context);

        for (const rule of RULES) {
          let found: RawFinding[] = [];
          try {
            found = rule(st) || [];
          } catch {
            found = []; // 单条规则自己出问题，不许拖垮整次体检
          }
          if (!Array.isArray(found)) continue;
          for (const item of found) {
            if (!item || RULE_ID_SET.has(item.ruleId) === false) continue;
            const lineNum = Number(item.line);
            raw.push({
              file,
              ruleId: item.ruleId,
              severity: item.severity === 'high' || item.severity === 'low' ? item.severity : 'mid',
              line: isFinite(lineNum) && lineNum >= 0 ? Math.floor(lineNum) : 0,
              message: String(item.message === undefined || item.message === null ? '' : item.message),
              hint: String(item.hint === undefined || item.hint === null ? '' : item.hint),
            });
          }
        }
      } catch {
        /* 单个文件异常不影响其它文件 */
      }
    }

    // 同一位置（file + ruleId + line）只留一条
    const seen = new Set<string>();
    const out: LintFinding[] = [];
    for (const f of raw) {
      const key = `${f.file}|${f.ruleId}|${f.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(f);
    }

    out.sort((a, b) => {
      if (a.file !== b.file) return a.file < b.file ? -1 : 1;
      if (a.line !== b.line) return a.line - b.line;
      if (a.ruleId !== b.ruleId) return a.ruleId < b.ruleId ? -1 : 1;
      return 0;
    });
    return out;
  } catch {
    // 体检是「顺手提醒」，绝不能因为自己出错把生成页搞崩
    return [];
  }
}
