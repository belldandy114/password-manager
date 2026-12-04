/**
 * 折叠组状态（1.39.0 / 契约 §2.3，②⑤ 共用一套）—— **唯一真源**。
 *
 * 三条硬约束（改这里之前先读）：
 *
 * 1. **前缀只出现一次**：全仓 `pm.codeTool.panel.` 只在本文件定义（契约 ②-04）。组件的键
 *    一律由 `panelKey(groupId)` 拼，不许在组件里写字符串字面量。
 * 2. **逐组一条键**，值是 `'open' | 'closed'`（契约 ②-04a）。**不是**「收起的组名数组」：
 *    数组形态在多窗口并发下会整键互相覆盖，而且表达不了「键不存在 = 用默认值」。
 *    ⚠️ 与接口调试页的 `pm.api.collapsedGroups`（`ApiClient.tsx:188/473`，收起的组名 JSON 数组）
 *    **互不读写**（契约 ②-04b）：两套口径的「缺键」语义相反，混用必错。
 * 3. **默认值来自单一常量表** `PANEL_DEFAULTS`（契约 ②-07）。组件里不许硬编码 `'closed'`。
 *
 * 读不到 / 脏值 / localStorage 抛错（配额、隐私模式）→ 一律静默回落默认值：不弹错、不打日志
 * （契约 ②-05；同 `Cases.tsx:133-135` 的既有写法）。
 */

/** 键前缀（契约 ②-04：全仓唯一一处定义） */
export const PANEL_KEY_PREFIX = 'pm.codeTool.panel.';

/** 值域封闭（契约 ②-05） */
export type PanelState = 'open' | 'closed';

/**
 * groupId 全集（契约 ②-06 的 9 项，②⑤ 共表）。
 *
 * 注意 `el-table`（元素库主体）不参与折叠，但仍在表里 —— 它的默认值同样是 `'open'`，
 * 这样「缺省即展开」这件事不需要两套判断。
 */
export type PanelId =
  | 'el-table'
  | 'el-hit'
  | 'el-auth'
  | 'el-trial'
  | 'el-recordings'
  | 'openapi-input'
  | 'openapi-parsed'
  | 'openapi-params'
  | 'openapi-files';

/**
 * 默认展开态（契约 ②-06，逐项都有理由，别随手改）：
 *
 * - `el-table` / `el-hit`：入口必须可见（点验是「用户得先看到才知道有这个能力」，同
 *   `ElementLibTab` 1.37 的常挂理由）；
 * - `el-auth`：**默认展开**（契约 ②-03a / Q4 判决）。体检是需求④的原点入口（「体检一直失败」），
 *   默认收起等于把排查入口藏起来。「过密」的解法是**分组 + 可手动收起**，不是默认隐藏；
 * - `el-trial`：有结果就是要看，组出现即展开（②-02：无结果时整组不渲染）；
 * - `el-recordings`：只读回显，默认收起；
 * - `openapi-input` / `openapi-parsed`：导入与解析结果是主流程；
 * - `openapi-params`：4 个生成参数是「过挤」的主要来源，默认收起（契约 ⑤ §5.1）；
 * - `openapi-files`：生成产物默认展开（生成完就要能看见）。
 */
export const PANEL_DEFAULTS: Record<PanelId, PanelState> = {
  'el-table': 'open',
  'el-hit': 'open',
  'el-auth': 'open',
  'el-trial': 'open',
  'el-recordings': 'closed',
  'openapi-input': 'open',
  'openapi-parsed': 'open',
  'openapi-params': 'closed',
  'openapi-files': 'open',
};

/** `pm.codeTool.panel.<groupId>`（唯一的拼键入口） */
export function panelKey(groupId: PanelId): string {
  return PANEL_KEY_PREFIX + groupId;
}

/** 默认展开态（布尔形态，供组件直接喂 State） */
export function defaultPanelOpen(groupId: PanelId): boolean {
  return PANEL_DEFAULTS[groupId] !== 'closed';
}

/**
 * 读一个组的展开态。
 *
 * `fallback` 只在「groupId 不在默认表里」（类型外调用）时兜底，正常路径永远走
 * `PANEL_DEFAULTS`。脏值（`'1'` / `'true'` / `'OPEN'` / 空串）一律回落默认值 ——
 * 不做大小写归一、不做布尔兼容：没有历史键需要兼容，放宽只会让「写错了」变成静默生效。
 */
export function readPanelOpen(groupId: PanelId, fallback?: boolean): boolean {
  const dflt = fallback === undefined ? defaultPanelOpen(groupId) : fallback;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(panelKey(groupId));
  } catch {
    // 隐私模式 / 配额异常：读不到就是默认态，不抛、不弹错
    return dflt;
  }
  if (raw === 'open') return true;
  if (raw === 'closed') return false;
  return dflt;
}

/** 立刻回写（契约 ②-10：同步写，不等 blur）；写失败静默降级 */
export function writePanelOpen(groupId: PanelId, open: boolean): void {
  try {
    localStorage.setItem(panelKey(groupId), open ? 'open' : 'closed');
  } catch {
    /* 隐私模式写不了：本次会话仍按内存态工作（同 Settings.tsx:570 的既有口径） */
  }
}

/**
 * 契约 ②-18：**组消失时把键复位到默认值**（契约里给的示例名是 `clampPanel`）。
 *
 * 为什么需要：「有数据才出现」的两组（`el-trial` / `el-recordings`）在没有数据时整组不渲染。
 * 若用户上次把它们展开过，键里留着 `'open'`，下次数据出现时会「凭空展开」——不是默认行为，
 * 也不是用户这一次的选择，属脏状态。调用点在渲染层判定「无数据」的那一刻（见 `ElementLibTab`）。
 *
 * 只复位**有数据才出现**的组；常挂组（`el-hit` / `el-auth`）永不复位，否则用户的收起会被
 * 下一次渲染悄悄撤销。
 */
export function clampPanel(groupId: PanelId): void {
  writePanelOpen(groupId, defaultPanelOpen(groupId));
}
