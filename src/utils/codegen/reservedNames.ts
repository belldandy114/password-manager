/**
 * 生成器**保留成员名**的单一真源（1.41.2 / A-02、A-10）。
 *
 * 为什么单独一个模块、而不是写在 `pageobject.ts` 里：
 * 同一份清单有**两处**必须看到它，而这两处分属不同层 ——
 *   ① 生成侧 `pageobject.ts`（pass0 预占，元素叫这两个名字会产出重复成员，javac 直接报错）；
 *   ② 保存侧 `components/codegen/pomModel.ts` 的 `validatePage`（D1-5 第 ④ 条要当场拦下）。
 * 渲染层组件 import 生成器模块是既有事实（`pomModel.ts` 已在用 `POM_LOCATOR_KINDS` /
 * `normalizeTestId`），但如果把常量的**定义**也放在生成器里，保存侧就成了「引用生成器内部实现」；
 * 抽成本模块后两边都只是 import 一个中立常量，不会各自抄一份（第二份迟早漏改）。
 *
 * 判据（证伪形态）：全仓出现第二处 `['page', 'open']` 字面量即不通过。
 *
 * 语义（A-05 已论证，别再往里加）：
 * - `page` —— 构造注入的字段名（`private final Page page;`），同名方法/字段重复定义；
 * - `open` —— 本生成器自己的 `open()` 方法（含 `open(String url)` 重载）。
 * - `url` **不在这里**：它只出现在 `open(String url)` 的形参位置，形参与方法名不冲突；
 *   以前把它也占着，导致元素名「url」被静默改成 `url2` 并压一条假告警。
 */
export const RESERVED_NAMES = ['page', 'open'] as const;

/** 给文案用的一份「page / open」串（避免各处自己 join，改清单时文案自动跟着走） */
export const RESERVED_NAMES_TEXT = RESERVED_NAMES.join(' / ');

/** 命中保留名？（入参先由归一函数处理过，这里只做成员判断） */
export function isReservedName(name: unknown): boolean {
  return (RESERVED_NAMES as readonly string[]).includes(String(name ?? ''));
}
