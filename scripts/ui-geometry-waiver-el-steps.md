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
| W-08 | fixed-covers-text | table.tbl > thead | | 2 | 【模态设计】同一遮罩盖住元素表表头 |
| W-09 | overlap-text | button.close-btn | | 1 | 【模态设计 + 真机取证】关闭按钮悬浮，与 `.modal-body` 的**块级矩形**必然相交；`scripts/ui-el-steps-panels.js` 第 ⑱ 步在真机按**文字行盒**实测＝正文 0 条被压（截图 `dist/ui-gate/paste-dialog.png`） |
| W-10 | overlap-text | div.pnl-body | | 8 | 【模态设计】模态打开时底层页面元素与弹窗文字的块级矩形相交，与 W-07 同源，非本片 DOM |
| W-11 | overlap-text | section.pnl | | 2 | 【模态设计】同 W-10 |
| W-12 | overlap-text | span#_r_2_ | | 1 | 【模态设计】同 W-10（输入框旁辅助节点） |

**本片新增 DOM 的红：0。** t17 期间修掉的有：桶行 nowrap 裁切 / 10.5px 字号、体检面板 `pnl-meta` 窄屏裁字、
三处 `tool-inline` 与「刚导入」横幅的窄屏换行、粘贴弹窗简介段右内边距（避免正文行盒落到悬浮关闭按钮下）。

## 2. `ui-detect` 存量红（2 条，t19 / F2 正式豁免）

这两条在 t17 的账里「未清零也未豁免」，门 exit 1 —— 现在按门自己的机制（`--waive 规则名`）降级为 🟡，
**并由 `scripts/ui-gate-el-steps.js` 做精确对账**：被降级的必须**正好**是下面 2 条（规则名 + 标志串），
一条不多一条不少；多出来的（例如这条规则在别处的新红）会立刻判失败，**不会**被规则名级豁免吞掉。

| id | rule | 标志串（`where`/`message` 里必须出现） | 归属 | 证据：为什么是存量而不是本批引入 |
|---|---|---|---|---|
| D-01 | cramped-padding | `dev-list-item` | `src/components/codegen/ElementLibTab.tsx:828` 左侧「页面列表」行（`.dev-list-item` 上下无内边距） | `git diff -U0 -- src/components/codegen` 搜 `dev-list-item` = **0 命中**（该行不在本批 diff 内）；样式来自 `src/styles/*.css`（本批未动） |
| D-02 | undersized-ui-text | `4 个元素` | 同上行的 `.dev-list-count`（10.5px 计数文字） | `git diff -U0 -- src/components/codegen` 搜 `dev-list-count` = **0 命中**；字号来自全局样式表，本批未动 |

> 判定不变：这两条是**存量红**，登记后以 🟡 呈现，**不写成「本批绿」**。
> 谁要修它们，属于界面分片改 `src/styles` + `ElementTable`/页面列表行距，不在 1.37 范围。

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
