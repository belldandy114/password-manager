# 元素库 1.37 · 本片界面门的存量红登记表（t17 建立，t19 按归属分类重写）

> 用途：给 `verify-ui-geometry.mjs --waive` 用，把「**既有、已归因**的红」与「本批新引入的红」分开算。
> 门的判据不变，只在报告里扣掉表内的条目；**剩余不为 0 仍然 exit 1**。
> `ui-detect` 的豁免见 §2（那门只支持规则名级 `--waive`，所以另配了精确对账，见 `scripts/ui-gate-el-steps.js`）。
>
> 取样：`node scripts/ui-el-steps-panels.js`（解锁 → 「代码工具 → 元素库 → POM」→ 粘 Recorder JSON
> → 确认导入 → 保存页面 → 体检 → 桶列表 → 导出快照），快照 `dist/ui-el-steps-*.html`。
> 记账：`node scripts/ui-gate-el-steps.js`（三数由门自己打印，不手工算）。

## 0. 视口纪律（t19 / F1 的结论，先读这一节）

| 尺寸 | 地位 | 是否影响退出码 |
|---|---|---|
| **1200×800** | **门禁尺寸**（验收下限） | 是。两面几何「剩余 0」+ 设计门「未豁免 0 条」才 exit 0 |
| 390×844 | **非 1.37 支持形态**：主窗口写死 `minWidth: 900, minHeight: 600`（`electron/main.js:1536-1537`），用户拖不到 390 宽 | **否**。只在 `--narrow` / `PM_UI_NARROW=1` 时取样，输出标 `[非支持形态]`，用于窄屏排查与登记 |

> t17 曾把 390 的「22 条登记、不计入下限」写成放行 —— 那是把**未通过**说成了通过。
> 门在 390 上的真实账是 `22 → 扣除 10 → 剩余 12 → exit 1`；本表不再声称它通过，
> 而是按产品依据把它移出**门禁范围**（口径与 `ui-quality-gate` 的「能力矩阵 / 未校验要写原因」一致）。

## 1. `ui-geometry` 存量红（12 条，按归属分三类 —— **不要笼统写成「都指向未改动文件」**）

> 表头顺序由 `verify-ui-geometry.mjs` 写死：`| id | rule | selector | view | max | reason |`。
> 归属与证据都写进最后一列（`reason`）；**改列顺序会让扣除失效**（t19 踩过：列一挪，扣除从 12 掉到 11）。

### 1.1 未改组件（5 条，文件整个不在本批 diff 里）

| id | rule | selector | view | max | reason |
|---|---|---|---|---|---|
| W-01 | small-tap | a.skip-link | | 2 | 【未改组件】`src/App.tsx` 的 sr-only「跳到主内容」链接（1×1 + clip）：文件本批未改；视觉隐藏是键盘可达性设计，不是塌陷 |
| W-02 | overflow-x | a.skip-link | | 2 | 【未改组件】同上：sr-only 文本 65px 塞进 1px 盒子（`clip` 写法），`src/App.tsx` 本批未改 |
| W-03 | small-tap | button.sidebar-group-title | | 2 | 【未改组件】`src/components/Sidebar.tsx` 侧栏分组标题（高 22px）：文件本批未改 |
| W-05 | off-viewport | table.tbl | | 8 | 【未改组件】`src/components/codegen/ElementTable.tsx` 6 列定宽，1200 下右沿 1231/1363：文件本批未改（列宽属界面分片） |
| W-06 | small-tap | section.el-hit | | 8 | 【未改组件】`src/components/codegen/HitTestPanel.tsx`（A₂ 批次）的按钮/下拉高 19px：文件本批未改 |

### 1.2 段级（1 条：文件在本批 diff 里，但**这一段没改**）

| id | rule | selector | view | max | reason |
|---|---|---|---|---|---|
| W-04 | small-tap | button.dev-list-name | | 4 | 【段级】`src/components/codegen/ElementLibTab.tsx:828` 附近左侧「页面列表」行名按钮（127×16）：文件在 diff 里（本批改导入/写库/体检接线），但这一段标记与样式未动 —— `git diff -U0 -- src/components/codegen` 搜 `dev-list-name` = 0 命中 |

### 1.3 模态类别（6 条：现象是「模态弹窗盖住页面」，属设计而非塌陷）

| id | rule | selector | view | max | reason |
|---|---|---|---|---|---|
| W-07 | fixed-covers-text | div.modal-overlay | | 69 | 【模态设计】遮罩按设计盖住正文；`Modal` 组件既有行为（本批未改），界面门文档允许「设计上就要叠的层」豁免 |
| W-10 | overlap-text | #pg-body-el-table | | 8 | 【模态设计】模态打开时底层页面元素与弹窗文字的块级矩形相交，与 W-07 同源，非本片 DOM。**1.39.0（t15）选择器由 `div.pnl-body` 改为 `#pg-body-el-table`**：改动原因是包裹层改名（详见 §1.4），`max` 与理由一字未改 |
| W-11 | overlap-text | div.pnl-body.flush | | 2 | 【模态设计】同 W-10。**1.39.0（t15）选择器由 `section.pnl` 改为 `div.pnl-body.flush`**：`section.pnl` 在 1.39 的弹窗面已不再出现在这些红的 4 层前缀里（新的「页面列表」行前缀是 `div.pnl-body.flush > div.dev-list > ...`），改后仍命中 2 条同源红，`max` 与理由一字未改 |
| W-12 | overlap-text | div.pnl-tools > button.btn | | 1 | 【模态设计】同 W-10。**1.39.0（t18，队长裁决选项①）选择器由 `span#_r_2_` 改为 `div.pnl-tools > button.btn`**：`span#_r_2_` 在 1.39 的 DOM 里已不存在（该槽位 0 命中），而现存同族红是弹窗标题「粘贴导入元素」压住面板头工具按钮（`section.pnl > header.pnl-head > div.pnl-tools > button.btn.btn-secondary`）。**`max` 仍为 1、理由不变**，属"修好失效槽位"，不是扩豁免 |
| W-13 | overlap-text | div > div > div.tool-inline > button.btn.btn-ghost | | 2 | 【模态设计 / 入口导览】粘贴导入弹窗打开时，遮罩盖住底层**入口导览 4 组**的按钮（「点验面板 / 真跑定位器 / 体检登录态 / 录制产物 / 手工粘贴 / 生成文件 / 解析规则」）。与 W-07 同源（遮罩按设计盖住正文），**不是塌陷**。**1.40.0（t6）登记**：这 4 条红在 1.39 交付时就是 W-07 上限饱和后剩下的（见 §1.4「W-07 上限已饱和」），t6 的字体改动让文本节点数变化但**仍是同一处**（已用 `git stash` 对照验证：改前改后都是 4 条）。**t5 删除入口导览后这 2 条会自然消失**（方案 §3.2 决策 3 / I1），届时按移除条件删除本行 |
| W-14 | overlap-text | div > div > div.text-sm > b | | 1 | 【模态设计 / 入口导览】同 W-13：遮罩盖住导览组的族名（「验证类 / 编辑类 / 数据类 / 规则说明」）。t5 删除导览后消失 |
| W-15 | overlap-text | div > div > div.text-sm > span.text-muted | | 1 | 【模态设计 / 入口导览】同 W-13：遮罩盖住导览组的说明文字（「· 只读或真跑，不写元素库」等）。t5 删除导览后消失 |

**1.39.0（t18）槽位清理（队长裁决：改 W-12 + 删两条失效槽位，零新增、零提上限）**

- **W-08**（`table.tbl > thead`，fixed-covers-text，原 max 2）与 **W-09**（`button.close-btn`，overlap-text，原 max 1）
  在 t17 修掉「首启弹窗同框」之后都是 **0 命中**，门每次打印「可能已经修好，删掉它（留着会让下一次的新红被误扣）」—— 已按提示删除。
- **W-12** 由 `span#_r_2_` 重指到 `div.pnl-tools > button.btn`（max 仍 1），用来接住 paste-dialog 面唯一剩下的同族红。
- 删除/重指后如果有新红冒出来，门会照常判红（槽位没了就没有额度乱扣）。

**本片新增 DOM 的红：0。** t17 期间修掉的有：桶行 nowrap 裁切 / 10.5px 字号、体检面板 `pnl-meta` 窄屏裁字、
三处 `tool-inline` 与「刚导入」横幅的窄屏换行、粘贴弹窗简介段右内边距（避免正文行盒落到悬浮关闭按钮下）。

### 1.4 1.39.0（t15）选择器更新：包裹层改名 → 逐条「旧 → 新 → 为何仍是同一处」

> 1.39 的元素库右栏把「元素表」包进了 `el-table` 组（新增 `#pg-body-el-table` / `.pnl-body.flush`），
> 于是门拼出的 4 层选择器前缀从 `div.pnl-body` 变成了 `div#pg-body-el-table`（门的选择器是**从元素往上拼 4 层**，
> 见 `lib/ui-probe-core.mjs:299-311`，前缀一变，`includes()` 子串匹配就断）。
> **只改选择器，`max` 与 `reason` 一个字不动**；新增条目 0 条。

| 旧选择器（1.37/1.38 有效） | 新选择器（1.39 现 DOM） | 为何仍是同一处（证据） |
|---|---|---|
| `div.pnl-body`（W-10，max 8） | `#pg-body-el-table`（max 8） | 旧前缀 `div.pnl-body` 就是「元素库面板正文」；1.39 给它加了 `id="pg-body-el-table"` 并改了 class（`.flush`）。现在命中的 7 条全是这个正文里的元素：5×`div.grid2 > div.field > span.field-label` + `div.tool-inline > span.dev-tag.is-unknown` + `div.tool-inline > button.btn.btn-ghost`，现象都还是「遮罩按设计盖住底层正文」（W-07 同源）。命中数 7 ≤ max 8，**未提上限** |
| `span#_r_2_`（W-12，max 1） | **不变**（仍 1 命中） | React 的辅助 `id` 在该行未变；1.39 仍然只命中 1 条 |

**W-07（`fixed-covers-text`，max 69）—— 这条不是选择器过期，是「上限已饱和」，本卡不提高上限：**

- 现象：paste-dialog 面实际命中 **73 条**，`max 69` → 有 **4 条**扣除不了（都是同一个 `div.modal-overlay` 盖住正文）。
- 原因：1.39 新增 `.el-grp` 组结构后，弹窗底下可被遮住的正文**文本节点多了 4 个**；`Modal` 组件与遮罩本身**未改**（本批 diff 里没有 `Modal.tsx`）。
- 处置：**不提高 `max`**（提高上限就是拿豁免换绿）。这 4 条留红，进 `docs/门与基线-代码工具-1.39.md` 的「待队长裁决：重拍 W-07 基线」。


## 2. `ui-detect` 存量红（2 条，t19 / F2 正式豁免）

这两条在 t17 的账里「未清零也未豁免」，门 exit 1 —— 现在按门自己的机制（`--waive 规则名`）降级为 🟡，
**并由 `scripts/ui-gate-el-steps.js` 做精确对账**：被降级的必须**正好**是下面 2 条（规则名 + 标志串），
一条不多一条不少；多出来的（例如这条规则在别处的新红）会立刻判失败，**不会**被规则名级豁免吞掉。

| id | rule | 标志串（`where`/`message` 里必须出现） | 归属 | 证据：为什么是存量而不是本批引入 |
|---|---|---|---|---|
| D-01 | cramped-padding | `dev-list-item` | `src/components/codegen/ElementLibTab.tsx:828` 左侧「页面列表」行（`.dev-list-item` 上下无内边距） | `git diff -U0 -- src/components/codegen` 搜 `dev-list-item` = **0 命中**（该行不在本批 diff 内）；样式来自 `src/styles/*.css`（本批未动） |
| D-02 | undersized-ui-text | `4 个元素` | 同上行的 `.dev-list-count`（10.5px 计数文字） | `git diff -U0 -- src/components/codegen` 搜 `dev-list-count` = **0 命中**；字号来自全局样式表，本批未动 |

> 判定不变：这两条是**存量红**，登记后以 🟡 呈现，**不写成「本批绿」**。
>
> **D-03 已按移除条件删除**（2026-12-01 12:0x）：1.39 期间曾补登一条 `.el-grp > .pnl-body` 左右无内距的
> `cramped-padding`（即 `<section> "pnl"`），t14 在 `redesign.css` 补上左右内距后门实测回到 🟡2 ——
> 补登行与 `scripts/ui-gate-el-steps.js` 的 `DETECT_BASELINE` 第 3 条已同时删除（留着会让下一次的新红被误扣）。
> 依据与流水：`docs/门与基线-代码工具-1.39.md` §4。
> 谁要修 D-01/D-02，属于界面分片改 `src/styles` + `ElementTable`/页面列表行距，不在 1.37/1.39 范围。

## 3. 复核方式（三数由门打印，别手工算）

```bash
# 1) 取样（需要先 npm run build:renderer）
node scripts/ui-el-steps-panels.js                  # 门禁尺寸 1200×800
PM_UI_NARROW=1 node scripts/ui-el-steps-panels.js   # 追加 390×844（非支持形态，仅供排查）

# 2) 记账（两门 × 两面，含 ui-detect 精确对账）
node scripts/ui-gate-el-steps.js                    # 门禁尺寸；exit 0 才算过
node scripts/ui-gate-el-steps.js --narrow           # 额外打印 390 的三数，不影响退出码
```

门会打印「原始 🔴 N → 按表扣除 M → 剩余 K」；**门禁尺寸下 K 必须为 0**。
