/**
 * Java 包名输入校验（纯函数，移植自上游 test-tool `shared/javaPackage.js` 的判定口径）。
 *
 * ============================================================
 * 为什么单独一个文件
 * ============================================================
 * 本项目契约（`escape.ts` / `pageobject.ts` / `restassured.ts` / `pojo.ts`）只产出 Java：
 * 包名会原样写进生成物的 `package X;` 与 `import X.Y;`。一段非法包名（空格、斜杠、`..`、
 * 空段、Java 关键字）会生成 `javac` 都过不了的文件 —— 而静态体检层（codeLint）只查结构，
 * 包名语法错它不管。所以校验必须在「发生成请求之前」这道口子上做掉：非法值到不了生成器。
 *
 * 本模块是**纯函数、零依赖**：不 require fs/path/electron，渲染层可直接 import；同样输入
 * 永远同样输出，不抛异常（脏入参退化成「不合法 + 文案」或「空 = 用默认」）。
 *
 * ============================================================
 * 判定口径（与上游一致，逐条对齐）
 * ============================================================
 * · 留空（trim 后为 ''）= 合法，base 返回空串 —— 调用方据此走「该目标的老默认包」，请求里不带这个键；
 * · 末尾多写一个点（`com.acme.`）**不算错**：先削掉尾点再校验，base 返回削好的 `com.acme`
 *   （「末尾点算合法」是本层的约定，`isSafeJavaPackage` 那层仍按严格语法判）；
 * · 每段必须是「字母/下划线/$ 开头，后跟字母/数字/下划线/$」的标识符；
 * · 不允许 `..`、空段（`.com` / `com..test` / `com.test.` 之外的尾点场景）、空格、路径分隔符、冒号；
 * · 每段都不能是 Java 关键字（含 true/false/null 字面量）；
 * · 允许中文（Java 认 Unicode 标识符，与生成器 `isSafeIdent` 同一取舍）。
 *
 * 上游用 `\p{L}\p{N}` 支持 Unicode 字母/数字；本项目 tsconfig target 支持 Unicode 属性转义，
 * 直接沿用同一套正则，避免「上游认中文、这边不认」的新漂移。
 */

/** Java 关键字 + 字面量：包名每一段都是标识符，不能撞这些词 */
export const JAVA_KEYWORDS: ReadonlySet<string> = new Set([
  'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'const',
  'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'final', 'finally', 'float',
  'for', 'goto', 'if', 'implements', 'import', 'instanceof', 'int', 'interface', 'long', 'native',
  'new', 'package', 'private', 'protected', 'public', 'return', 'short', 'static', 'strictfp',
  'super', 'switch', 'synchronized', 'this', 'throw', 'throws', 'transient', 'try', 'void',
  'volatile', 'while', 'true', 'false', 'null',
]);

/** 整串只允许「字母/数字/下划线/美元/点」；中文等 Unicode 字母由 \p{L} 覆盖 */
const PKG_CHARS_RE = /^[\p{L}\p{N}_$.]+$/u;
/** 单段标识符（首字符不能是数字） */
const SEG_RE = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;

/**
 * 严格语法判定：点分标识符，每段非空、非关键字、无空格/斜杠/冒号/空段。
 *
 * 注意这一层**不削尾点** —— `com.acme.` 在这里判 false；削尾点是 `checkJavaPackageInput`
 * 那一层的事（与上游分工一致）。
 */
export function isSafeJavaPackage(pkg: unknown): boolean {
  const p = String(pkg === undefined || pkg === null ? '' : pkg).trim();
  if (!p) return false;
  if (p.indexOf('..') >= 0) return false;
  if (!PKG_CHARS_RE.test(p)) return false;
  const segs = p.split('.');
  if (segs.some((s) => !s)) return false; // com..test / .com.test / com.test.
  if (!segs.every((s) => SEG_RE.test(s))) return false;
  if (segs.some((s) => JAVA_KEYWORDS.has(s))) return false;
  return true;
}

export interface JavaPackageCheck {
  ok: boolean;
  /** 削掉末尾多余点之后的基包；非法或留空时为空串 */
  base: string;
  /** 非法原因（给用户看的中文提示）；合法时为空串 */
  message: string;
}

/**
 * 包名输入框的即时判定。
 *
 * @param raw 用户输入的原始值（脏类型安全：undefined/null/数字都按字符串处理）
 * @returns `{ ok, base, message }` —— `ok=false` 时调用方**一律不发生成请求**
 */
export function checkJavaPackageInput(raw: unknown): JavaPackageCheck {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!s) return { ok: true, base: '', message: '' };
  const base = s.replace(/\.+$/, '');
  if (!isSafeJavaPackage(base)) {
    return {
      ok: false,
      base: '',
      message:
        '包名「' + s + '」不合法：要用点分的 Java 标识符（例如 com.test.api），' +
        '每段不能为空、不能是关键字，不能有空格、斜杠或 ..',
    };
  }
  return { ok: true, base, message: '' };
}
