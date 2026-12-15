/**
 * 生成目标清单与下拉分组（纯函数，参考上游 test-tool `CodegenPage.groupTargets`  adapted）。
 *
 * 上游按「语言」分组（Java / Python）；本项目契约**只出 Java**（`escape.ts` /
 * `pageobject.ts` / `restassured.ts` / `pojo.ts`），所以改为**按用途分组**：
 * 接口测试 / 页面对象 / 数据模型。分组形状保持 `{ label, options:[{value,label}] }` 不变，
 * 与上游 `groupTargets` 的返回结构对齐，调用方直接用 `<optgroup>` 渲染即可。
 *
 * target key 是稳定标识，与本项目三个既有生成器的用途一一对应：
 *   · java-restassured    → `utils/codegen/restassured.ts`（OpenAPI → 接口测试骨架）
 *   · java-playwright-pom → `utils/codegen/pageobject.ts`（元素库 → Page Object）
 *   · java-pojo           → `utils/codegen/pojo.ts`（JSON → Lombok POJO）
 * 这里只是「分组下拉」的数据源，**不改任何生成契约 / IPC / 产物格式**。
 */

export type CodeTargetKey = 'java-restassured' | 'java-playwright-pom' | 'java-pojo';

export interface CodeTarget {
  key: CodeTargetKey;
  label: string;
  desc: string;
  /** 用途分组（本项目只有 Java，因此按用途而非语言分组） */
  group: string;
  lang: 'java';
}

/** 分组顺序固定，未知分组排最后并按字典序 —— 与上游「语言顺序 + 其他兜底」同型 */
export const TARGET_GROUP_ORDER = ['接口测试', '页面对象', '数据模型'] as const;

/** 三个 Java 目标（顺序 = 下拉展示顺序） */
export const JAVA_TARGETS: readonly CodeTarget[] = [
  {
    key: 'java-restassured',
    label: 'REST Assured 接口测试',
    desc: 'OpenAPI / Swagger → 接口测试类骨架',
    group: '接口测试',
    lang: 'java',
  },
  {
    key: 'java-playwright-pom',
    label: 'Playwright POM 页面对象',
    desc: '元素库 → Page Object 类',
    group: '页面对象',
    lang: 'java',
  },
  {
    key: 'java-pojo',
    label: 'Lombok POJO 数据模型',
    desc: 'JSON → POJO 数据类',
    group: '数据模型',
    lang: 'java',
  },
];

export interface TargetOption {
  value: string;
  label: string;
}

export interface TargetGroup {
  label: string;
  options: TargetOption[];
}

/**
 * 生成目标 → 按用途分组的下拉选项。
 *
 * 纯函数：不改入参，同样输入永远同样输出；非数组 / 缺字段的脏数据静默跳过，不抛。
 * 组内保持入参顺序；空分组不产出（避免出现空的 `<optgroup>`）。
 */
export function groupTargets(list: readonly CodeTarget[] | unknown): TargetGroup[] {
  if (!Array.isArray(list)) return [];
  const byGroup = new Map<string, TargetOption[]>();
  for (const t of list as readonly CodeTarget[]) {
    if (!t || typeof t !== 'object') continue;
    const key = typeof t.key === 'string' ? t.key : '';
    if (!key) continue;
    const group = typeof t.group === 'string' && t.group ? t.group : '其他';
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group)!.push({ value: key, label: typeof t.label === 'string' && t.label ? t.label : key });
  }
  const groups = Array.from(byGroup.keys()).sort((a, b) => {
    const ia = (TARGET_GROUP_ORDER as readonly string[]).indexOf(a);
    const ib = (TARGET_GROUP_ORDER as readonly string[]).indexOf(b);
    const oa = ia < 0 ? 99 : ia;
    const ob = ib < 0 ? 99 : ib;
    return oa === ob ? a.localeCompare(b) : oa - ob;
  });
  return groups.map((group) => ({ label: group, options: byGroup.get(group)! }));
}
