# 元素库 · 本片界面门的存量红登记表（1.37 建立 / 1.39 重写 / 1.40 按面分表 / 1.41.2 账目同步）

> 用途：给 `verify-ui-geometry.mjs --waive` 用，把「**既有、已归因**的红」与「本批新引入的红」分开算。
> 门的判据不变，只在报告里扣掉表内的条目；**剩余不为 0 仍然 exit 1**。
>
> 取样：`node scripts/ui-el-steps-panels.js`（解锁 → 「代码工具 → 元素库 → POM」→ 粘 Recorder JSON
> → 确认导入 → 保存页面 → 体检 → 桶列表 → 导出快照），快照 `dist/ui-el-steps-*.html`。
> 记账：`node scripts/ui-gate-el-steps.js`（三数由门自己打印，不手工算）。
>
> **1.41.2（t7 / SEC-04）只动账目，不动判据**：① 新条目改用新 id `W-16`（旧 `W-13` 已于 1.40 删除，同 id 指两件事会让
> 历史对照材料失去指向）；② §2 标题条数与表行数对齐（曾写 5 条、实 4 行）；③ §2/§3 的实测算式按**当前表内条目**重写
> （原算式仍引用已删的 `W-04`，导致「剩余 0」无法复核）；④ 每行 `reason` 末尾追加 `（实测 n／上限 m）`，**不加列**
> （门的 `loadWaivers` 按位置解构 `[id, rule, selector, view, max, ...rest]`，插列会把 `max` 挤进 `reason`，
> 扣除静默失效 —— 见 §7.2）；⑤ §4 遗留的记账数字修正（表内行数 14 → 13）。
> **判据一条没改**：`max` 全部原值、零新增条目、不做规则名级 `--waive`。

## 0. 记账方式：**按面分表**（1.40 / t2 的修法，先读这一节）

1.40 的审查在 settled 面实测到一串假提示：

```
🟡 [豁免] W-06 本次一条红都没命中——可能已经修好，删掉它
🟡 [豁免] W-07 / W-10 / W-11 / W-12 / W-13 / W-14 / W-15 同上（共 8 条）
🟡 [豁免] D-01 没有 reason——豁免必须写明"为什么这条可以不算"，否则它就是关规则
🟡 [豁免] D-02 同上
```

> ⚠️ 上面这段是 **1.40 当时的原始输出**，其中的 `W-13` 是**已退役的旧编号**（`overlap-text` /
> `div > div > div.tool-inline > button.btn.btn-ghost`，1.40 已删，留痕在 §4）。1.41 引入的 sticky 条目在 1.41.2
> 起改用 **`W-16`**，不要再与新条目混指。

根因不是条目本身，是**记账方式**：`scripts/ui-gate-el-steps.js` 把**同一张表**分别喂给 settled 与
paste-dialog 两面，于是每一面都会把「另一面才命中的条目」报成「0 命中」——那是假信号，会诱导人删掉
**仍然有效**的豁免（删了就漏扣真红，门反而变松）。另外 `D-01` / `D-02` 属于 `ui-detect` 的五列登记表，
被几何门按六列格式顺带读成了「没有 reason 的几何豁免项」。

现在的规矩（**判据一条没改**：`max` 全部原值、零新增条目、不做规则名级 `--waive`）：

- 本文件用 `<!-- face: settled -->` / `<!-- face: paste-dialog -->` 把条目分段；
- `scripts/ui-gate-el-steps.js` **只把该面命中过的那几条**写进一份临时豁免表再交给门（临时文件落在系统
  temp 并在跑完删除，不落工作区），并把该面的条目 id 打印在报告里；
- 于是每条被喂进去的条目都应当命中：**再出现「0 命中」就是真信号**（不是另一面的条目混进来）；
- 同一条目若两面都命中（例如 `a.skip-link` 这种全局外壳），两个面各自列一次，`max` 保持原值；
- 豁免项没有 `reason` 时记账器直接 `exit 2`（不是打印一行提示就算了）——豁免必须写明"为什么可以不算"。

### 0.1 推荐用 id 与旧 id 的对照（防同 id 指两件事）

- `W-13` —— 面 `paste-dialog`，规则 `overlap-text`，选择器 `div > div > div.tool-inline > button.btn.btn-ghost`，原 `max 2`：
  **已删除**（1.40，入口导览删除后两面 0 命中），留痕在 §4。**该 id 退役、不得复用。**
- `W-16` —— 面 `paste-dialog`，规则 `fixed-covers-text`，选择器 `section.pnl`，`max 1`：
  **现役**（1.41 引入的 sticky 条目；1.41.2 由误用的 `W-13` 改为 `W-16`，选择器与 `max` 未动）。

> 这一段刻意不用表格：`--waive` 的 `loadWaivers` 会把**任何**六列行（或 ≥4 列的 `|` 行）当成豁免条目，
> 说明性表格若写成六列就会被误读成一条豁免。凡"讲账目"的地方用列表，只有 §2 / §3 的 face 段用六列表。

## 1. 视口纪律（t19 / F1 的结论）

| 尺寸 | 地位 | 是否影响退出码 |
|---|---|---|
| **1200×800** | **门禁尺寸**（验收下限） | 是。两面几何「剩余 0」+ 设计门「未豁免 0 条」才 exit 0 |
| 390×844 | **非支持形态**：主窗口写死 `minWidth: 900, minHeight: 600`（`electron/main.js:1536-1537`），用户拖不到 390 宽 | **否**。只在 `--narrow` / `PM_UI_NARROW=1` 时取样，输出标 `[非支持形态]`，用于窄屏排查与登记 |

> t17 曾把 390 的「22 条登记、不计入下限」写成放行 —— 那是把**未通过**说成了通过。
> 门在 390 上的真实账是 `22 → 扣除 10 → 剩余 12 → exit 1`；本表不再声称它通过，
> 而是按产品依据把它移出**门禁范围**（口径与 `ui-quality-gate` 的「能力矩阵 / 未校验要写原因」一致）。
>
> **1.41.2 起把这条写死**：390×844 **只作取证不作门禁** —— 跑 `--narrow` 后把三数（原始 → 扣除 → 剩余）
> 原样记进交付说明，并与 1200 的同名三数**分开列**；390 的剩余**不计入退出码**，也不得写成「通过」。
> 理由只有一条：主窗口 `minWidth` 为 900，390 这个宽度用户根本拖不到，按它判红等于给一个不存在的形态设门禁。

## 2. 面 A · `settled`（`dist/ui-el-steps-settled-1200x800.html`）—— 4 条

> 表头顺序由 `verify-ui-geometry.mjs` 写死：`| id | rule | selector | view | max | reason |`。
> 归属与证据都写进最后一列（`reason`）；**改列顺序会让扣除失效**（t19 踩过：列一挪，扣除从 12 掉到 11）。
>
> **本面实测（1.41.1，`docs/交付-元素库-1.41.md:129`）**：原始 🔴 7 → 按表扣除 7 → 剩余 0。
> 逐条复算：`W-01 1 + W-02 1 + W-03 1 + W-05 4 = 7` ✓（见 §7.1 的复算块）。
> 这 4 条都是**全局外壳与既有列表行**，settled 面没有任何元素库面板内部的红。
>
> 1.40 的旧算式曾写作「W-01 1 / W-02 1 / W-03 1 / **W-04 1** / W-05 4 → 8」，合计 8 也对得上 1.40 的原始 8；
> 但 `W-04` 已于 1.40 删除（0 命中，留痕 §4），1.41 实测随之降到 7 —— 那一行算式**已不适用**，此处按现表重写。

<!-- face: settled -->

| id | rule | selector | view | max | reason |
|---|---|---|---|---|---|
| W-01 | small-tap | a.skip-link | | 2 | 【未改组件】`src/App.tsx` 的 sr-only「跳到主内容」链接（1×1 + clip）：文件本批未改；视觉隐藏是键盘可达性设计，不是塌陷（实测 1／上限 2） |
| W-02 | overflow-x | a.skip-link | | 2 | 【未改组件】同上：sr-only 文本 65px 塞进 1px 盒子（`clip` 写法），`src/App.tsx` 本批未改（实测 1／上限 2） |
| W-03 | small-tap | button.sidebar-group-title | | 2 | 【未改组件】`src/components/Sidebar.tsx` 侧栏分组标题（高 22px）：文件本批未改（实测 1／上限 2） |
| W-05 | off-viewport | table.tbl | | 8 | 【未改组件】`src/components/codegen/ElementTable.tsx` 6 列定宽，1200 下右沿 1231/1363：文件本批未改（列宽属界面分片）（实测 4／上限 8） |

## 3. 面 B · `paste-dialog`（`dist/ui-el-steps-paste-dialog-1200x800.html`）—— 9 条

> 本面 = 上面 4 条外壳红（弹窗打开时照样存在）**加上**弹窗面独有的遮罩类红。
>
> **本面实测（1.41.1，`docs/交付-元素库-1.41.md:130`）**：原始 🔴 72 → 按表扣除 72 → 剩余 0。
> 逐条复算（已登记项）：`W-01 1 + W-02 1 + W-03 1 + W-05 4 + W-10 1 + W-11 2 + W-12 1 = 11`；
> 余下 `W-07 + W-16 = 72 − 11 = 61`，其中 W-16 上限 1 → `W-07 ≥ 60`，与 W-07 上限 69 相容（余量 ≥ 0）。
> **W-07 / W-16 的逐条命中数本轮未单独取证**（快照 `dist/ui-el-steps-*.html` 未生成，几何门未跑），
> §7.1 给了回填办法与该恒等式；这两条不填具体数，避免造数。
>
> 1.40 的旧算式同样含已删的 `W-04 1`（合计 67）；1.41 因删 W-04、加 sticky 条目而变成 72，旧算式不再适用。
>
> W-11 / W-12 的命中数正好等于 `max`（2/2、1/1），额度已用满：**同族若有新的红会立刻落回红色**，
> 这正是设计意图，**不提高上限**。W-07 的 1.39 饱和问题（当时 73 > 69）已随入口导览删除消失，
> 现在有余量，**上限仍 69、不提高**。

<!-- face: paste-dialog -->

| id | rule | selector | view | max | reason |
|---|---|---|---|---|---|
| W-01 | small-tap | a.skip-link | | 2 | 【未改组件】`src/App.tsx` 的 sr-only「跳到主内容」链接（1×1 + clip）：文件本批未改；视觉隐藏是键盘可达性设计，不是塌陷（实测 1／上限 2） |
| W-02 | overflow-x | a.skip-link | | 2 | 【未改组件】同上：sr-only 文本 65px 塞进 1px 盒子（`clip` 写法），`src/App.tsx` 本批未改（实测 1／上限 2） |
| W-03 | small-tap | button.sidebar-group-title | | 2 | 【未改组件】`src/components/Sidebar.tsx` 侧栏分组标题（高 22px）：文件本批未改（实测 1／上限 2） |
| W-05 | off-viewport | table.tbl | | 8 | 【未改组件】`src/components/codegen/ElementTable.tsx` 6 列定宽，1200 下右沿 1231/1363：文件本批未改（列宽属界面分片）（实测 4／上限 8） |
| W-07 | fixed-covers-text | div.modal-overlay | | 69 | 【模态设计】遮罩按设计盖住正文；`Modal` 组件既有行为（本批未改），界面门文档允许「设计上就要叠的层」豁免（实测 待补／上限 69；由 §3 的恒等式反解 ≥60，回填办法见 §7.1） |
| W-10 | overlap-text | #pg-body-el-table | | 8 | 【模态设计】模态打开时底层页面元素与弹窗文字的块级矩形相交，与 W-07 同源，非本片 DOM。**1.39.0（t15）选择器由 `div.pnl-body` 改为 `#pg-body-el-table`**：改动原因是包裹层改名（详见 §6），`max` 与理由一字未改（实测 1／上限 8） |
| W-11 | overlap-text | div.pnl-body.flush | | 2 | 【模态设计】同 W-10。**1.39.0（t15）选择器由 `section.pnl` 改为 `div.pnl-body.flush`**：`section.pnl` 在 1.39 的弹窗面已不再出现在这些红的 4 层前缀里（新的「页面列表」行前缀是 `div.pnl-body.flush > div.dev-list > ...`），改后仍命中 2 条同源红，`max` 与理由一字未改（实测 2／上限 2，额度已用满） |
| W-12 | overlap-text | div.pnl-tools > button.btn | | 1 | 【模态设计】同 W-10。**1.39.0（t18，队长裁决选项①）选择器由 `span#_r_2_` 改为 `div.pnl-tools > button.btn`**：`span#_r_2_` 在 1.39 的 DOM 里已不存在（该槽位 0 命中），而现存同族红是弹窗标题「粘贴导入元素」压住面板头工具按钮（`section.pnl > header.pnl-head > div.pnl-tools > button.btn.btn-secondary`）。**`max` 仍为 1、理由不变**，属"修好失效槽位"，不是扩豁免（实测 1／上限 1，额度已用满） |
| W-16 | fixed-covers-text | section.pnl | | 1 | 【sticky 被快照归类】1.41 给左栏加了 `position: sticky`（L-2 左栏吸顶）。快照工具把**非 static 定位一律归成 fixed 类元素**，于是把"左栏"报成覆盖者、把弹窗里的 `<span>"粘贴导入元素"` 报成被覆盖。**真机反证**（`node scripts/probe-paste-modal.js`，输出见 `docs/证据-元素库-probe/`）：`.modal-overlay` 的 `z-index=100`（`--z-overlay`）铺满 1384×761，左栏 `z-index:auto` 在其之下；`document.elementFromPoint` 在弹窗文字中心返回**弹窗自己的 `<span>`**，不是 `section`；截图 `04-paste-modal-over-sticky.png` 同证。→ 真实层叠没有遮挡，这条是快照口径产物（实测 待补／上限 1，回填办法见 §7.1）。**id 变更（1.41.2 / t7，评审 SEC-04）**：本条 1.41 初次登记时误用了 `W-13`，而 `W-13` 在 §4 已记为删除（另一条规则、另一个选择器）—— 同 id 指两件事会让 `docs/证据-元素库-1.40/geo-*.txt` 的历史引用失去指向，故改用 `W-16`；选择器与 `max` 一字未改。`section.pnl` 是宽选择器（整条左栏），若将来左栏因别的原因真盖住文字也会被这条吞掉 1 条，故额度保持 1、不加 |

## 4. 1.40（t2）删除的条目 —— 逐条留痕，**不是放宽**

删除的全部是**两面门实测 0 命中**、或**当初就写下了移除条件且条件已满足**的条目。删除是**收紧**：
条目没了就没有额度，同族一旦再来新红，门会直接判红（见 §7 的反证命令）。

- **W-06**（`small-tap`｜`section.el-hit`｜原 max 8）—— 两面实测 **0 命中**：settled 的 8 条原始红、
  弹窗面的 67 条原始红里都没有 `section.el-hit` 这个规则+选择器组合。1.40 的 `HitTestPanel` 按钮
  已经不是 19px 的小点击目标，按门自己打印的「可能已经修好，删掉它」删除。
- **W-13**（`overlap-text`｜`div > div > div.tool-inline > button.btn.btn-ghost`｜原 max 2）——
  这一行的 `reason` 里当初就写下了移除条件：「**t5 删除入口导览后这 2 条会自然消失，届时按移除条件删除本行**」。
  1.40 已删掉入口导览（`src/components/codegen/ElementLibTab.tsx:1697` 注释「入口导览 4 组（188px = 首屏 23.5%）已删除」，
  单测 `src/components/codegen/__tests__/elementLibIA.test.tsx` 的「I1 / I2：入口导览整块删除」断言），
  本次两面实测 0 命中 → 条件满足，删除。**该 id 已退役，不得复用**：1.41 的 sticky 条目在 1.41.2 起改用 `W-16`（见 §0.1 / §3）。
- **W-14**（`overlap-text`｜`div > div > div.text-sm > b`｜原 max 1）—— 同 W-13：当初写明「t5 删除导览后消失」，
  本次两面 0 命中。删除。
- **W-15**（`overlap-text`｜`div > div > div.text-sm > span.text-muted`｜原 max 1）—— 同 W-13 / W-14：两面 0 命中。删除。
- **D-01**（`cramped-padding`｜`dev-list-item`）—— `scripts/ui-gate-el-steps.js` 的 `DETECT_BASELINE`
  已按当初写下的移除条件清空（1.40 / t6：`.dev-list-count` 从 `var(--fs-2xs)` 10.5px 改到 `var(--fs-xs)` 11.5px、
  `dev-list-item` 补上内距后，`verify-ui-detect.mjs … --waive cramped-padding,undersized-ui-text --json` 返回
  `{"findings":[],"waived":[]}`；`git stash` 回退样式后同一命令又回到 `waived` 2 条，证明是本批修好）。
  另外它原本是 **`ui-detect` 的五列登记行**，被几何门按六列格式读成「没有 reason 的几何豁免项」——即 §0 里
  那条假提示的来源。几何门不需要它，`ui-detect` 也已 0 命中，删除。
- **D-02**（`undersized-ui-text`｜`4 个元素`）—— 同 D-01：1.40 实测 `ui-detect` 两面 🔴 0 / 🟡 0，
  `DETECT_BASELINE` 已空，不需要任何规则名级 `--waive`，删除。

> 记账（**1.41.2 / t7 修正数字**）：豁免**条目（唯一 id）15 条 → 9 条**；
> 表内行数 = settled 4 + paste-dialog 9 = **13 行**（9 个唯一 id，其中 `W-01 / W-02 / W-03 / W-05` 两面各列一次，
> 4 条全局外壳红 ×2 + 5 条弹窗面独有 = 13）。1.40 曾写「表内行数 14」—— 那是把 5 条外壳红算成两面各列（实为 4 条），
> 与本表现状不符，按实际修正。
> 留下的 9 条 `max` 与 1.39 完全一致：`2 / 2 / 2 / 8 / 69 / 8 / 2 / 1 / 1`（settled 的 4 条 + paste 独有的 5 条），
> **零新增条目、零提额**。

## 5. `ui-detect`（设计门）现在不需要豁免

- `scripts/ui-gate-el-steps.js` 的 `DETECT_BASELINE` 已清空 → 门不再传规则名级 `--waive`；
- 1.40 实测两面：`汇总：🔴 0 · 🟡 0`（`=== [门禁 1200×800] ui-detect · settled / paste-dialog ===`）；
- 若将来又冒出存量红，**不要**回到规则名级 `--waive` 了事：按 1.39 的写法在 `DETECT_BASELINE` 里登记
  `{rule, signature}` 并由脚本做**精确对账**（被降级的必须正好是登记的那几条，一条不多一条不少）。

## 6. 1.39.0（t15）选择器更新：包裹层改名 → 逐条「旧 → 新 → 为何仍是同一处」

> 1.39 的元素库右栏把「元素表」包进了 `el-table` 组（新增 `#pg-body-el-table` / `.pnl-body.flush`），
> 于是门拼出的 4 层选择器前缀从 `div.pnl-body` 变成了 `div#pg-body-el-table`（门的选择器是**从元素往上拼 4 层**，
> 见 `lib/ui-probe-core.mjs:299-311`，前缀一变，`includes()` 子串匹配就断）。
> **只改选择器，`max` 与 `reason` 一个字不动**；新增条目 0 条。

| 旧选择器（1.37/1.38 有效） | 新选择器（1.39+ 现 DOM） | 为何仍是同一处（证据） |
|---|---|---|
| `div.pnl-body`（W-10，max 8） | `#pg-body-el-table`（max 8） | 旧前缀 `div.pnl-body` 就是「元素库面板正文」；1.39 给它加了 `id="pg-body-el-table"` 并改了 class（`.flush`）。命中项仍是这个正文里的元素，现象都还是「遮罩按设计盖住底层正文」（W-07 同源）。**未提上限** |
| `span#_r_2_`（W-12，max 1） | `div.pnl-tools > button.btn`（max 1） | React 的辅助 `id` 槽位在 1.39 的 DOM 里已不存在（该槽位 0 命中）；接住的是同一现象（弹窗标题压住面板头工具按钮），1.40 实测仍 1 命中 |

**本片新增 DOM 的红：0。** 1.37 期间修掉的有：桶行 nowrap 裁切 / 10.5px 字号、体检面板 `pnl-meta` 窄屏裁字、
三处 `tool-inline` 与「刚导入」横幅的窄屏换行、粘贴弹窗简介段右内边距（避免正文行盒落到悬浮关闭按钮下）。

## 7. 复核方式（三数由门打印，别手工算）

```bash
# 1) 取样（需要先 npm run build:renderer）
node scripts/ui-el-steps-panels.js                  # 22 项真机断言 + 导出门禁尺寸快照
PM_UI_NARROW=1 node scripts/ui-el-steps-panels.js   # 追加 390×844（非支持形态，仅供排查）

# 2) 记账（两门 × 两面；几何门按面取表，临时豁免表落在系统 temp 并在跑完删除）
node scripts/ui-gate-el-steps.js                    # 门禁尺寸；exit 0 才算过
node scripts/ui-gate-el-steps.js --narrow           # 额外打印 390 的三数，不影响退出码
```

**反证（证明删掉的条目不是"本来就在扣"）**：把 §2 里的 W-05 那一行删掉再跑门，settled 面必须落红 ——

```bash
node <preset>/scripts/verify-ui-geometry.mjs dist/ui-el-steps-settled-1200x800.html \
  --viewport 1200x800 --waive <少了 W-05 的那份表>
# 实测：豁免：原始 🔴 8 → 按表扣除 4 → 剩余 4（仍须清零）  exit 1
# 红条：🔴 [off-viewport] table.tbl > thead > tr > th — 右沿 1231 > 视口 1200（+3 条同族）
```

门会打印「原始 🔴 N → 按表扣除 M → 剩余 K」；**门禁尺寸下 K 必须为 0**。

### 7.1 复算块（表外，便于逐条复核「剩余 0」）

**settled 面**（1.41.1 实测，`docs/交付-元素库-1.41.md:129`）：

```
已登记命中 = W-01 1 + W-02 1 + W-03 1 + W-05 4 = 7
门打印      = 原始 7 → 扣除 7 → 剩余 0            ✓ 7 = 7，K = 0
```

**paste-dialog 面**（1.41.1 实测，`docs/交付-元素库-1.41.md:130`）：

```
已登记命中 = W-01 1 + W-02 1 + W-03 1 + W-05 4 + W-10 1 + W-11 2 + W-12 1 = 11
恒等式     = W-07 + W-16 + 11 = 72（门打印的原始 72）
           → W-07 + W-16 = 61；W-16 上限 1 ⇒ W-07 ≥ 60，且 W-07 上限 69 ⇒ 余量 ≥ 0  ✓ 自洽
门打印      = 原始 72 → 扣除 72 → 剩余 0          ✓ K = 0
```

**W-07 / W-16 的实测命中数回填办法**（本轮未取证，快照未生成）：

```bash
node scripts/ui-gate-el-steps.js 2>&1 | Select-String 'W-07|W-16'
# 门会逐条打印「✓ W-16 扣除 1（上限 1）」这类行；把该数字回填到 §3 对应行的（实测 n／上限 m）里，
# 并保持 §7.1 的恒等式成立（W-07 + W-16 = 61）。
```

### 7.2 为什么**不许**给这张表加列（评审 SEC-04 的一条建议被改写）

评审建议「每行补『实测命中 / 上限』两列」。落地会**静默破坏扣除**：`verify-ui-geometry.mjs` 的
`loadWaivers` 按**位置**解构 ——

```js
const [id, rule, selector, view, max, ...rest] = cells;
items.push({ id, rule, selector, view, max, reason: rest.join(' ').trim() });
```

插一列就会把 `max` 挤到 `reason` 里、让真正的 `max` 变成 `reason` 的首段文本（`normMax` 拿到非数字 → 返回
`Infinity` = **不限量**），于是「扣除 N」变成「扣除全部同规则红」，三数看着仍能到「剩余 0」，但判据已经失效。
本文件 §2 也记过同类事故（「列一挪，扣除从 12 掉到 11」）。

所以 1.41.2 的落地方式是：**保持六列**，把 `（实测 n／上限 m）` 追加在 `reason` 单元格末尾（`reason` 是
`rest.join(' ')`，追加文本不影响 `max` 解析）。要真正加成结构化两列，必须先改门脚本 —— 那是另一批任务。
