# 方案 · 压力测试运行页 UI v2（运行中心）

> 模块：工具 → 压力测试 · 落点：`src/pages/PerfTest.tsx`（可拆 `src/components/perftest/*`）+ `src/styles/redesign/99-additions.css` 末尾
> 依据：[需求规划-压力测试.md](需求规划-压力测试.md) v2（范围 A · 运行中心）、[契约-压力测试改造-v2.md](契约-压力测试改造-v2.md)、[原型-压力测试.html](原型-压力测试.html)（**只借信息架构与交互口径，不沿用原型配色**）
> 性质：**UI 方案，只出方案不改代码**；日期：2026-12-29；作者：界面（UI）
> 覆盖任务：M2-F（对比条 / 运行记录 / 设为基线 / 导出）、M3-D（批次日志 / 省略计数 / omitted 提示）、M4-E 中与运行页视觉有关的部分（保存开关 / 试跑 / 导出 / 清理 / 环境来源的样式口径）

---

## 0. 摘要

### 0.1 设计裁定（12 条）

| 编号 | 裁定 | 依据 / 理由 |
|---|---|---|
| D-UI-01 | **不另起视觉**：沿用测试中台 Graphite Instrument 视觉体系与全部既有 token，**0 新增 token、0 新字体、0 新图标库、0 新依赖** | tokens.css 已有完整语义色 / 玻璃 / 层级 / 字号 / 间距；新体系会让压力测试页与其它页像两个产品 |
| D-UI-02 | **文字一律 `--text-1`；语义色只做装饰**（3px 左边条、装饰性 glyph、6px 圆点、alpha ≤ 0.12 的弱底） | 实测玻璃下语义色**文字**只有 1.38–4.36:1，达不到 4.5；`--text-1` 在默认氛围玻璃 11.63（深）/ 13.87（浅），极端图保守上界 5.15（深）/ 4.85（浅），全部 ≥ 4.5（§1.3） |
| D-UI-03 | 右栏页签由 2 枚变 **3 枚**：`运行结果`（默认）/ `运行记录` / `.jtl 指标`；只用 `.tabs[role=tablist] > .tab2`，**永不出现 `.perf-tab` 元素** | 契约 §6.2 M2-F；r10 / jmxlib（`.perf-tab` 恒 0）；既有 `.tabs > .tab2` 在 07 已是「下划线式、文字 `--text-1`」的 AA 方案 |
| D-UI-04 | 运行结果页签内顺序：**实时控制台**（首块，结构不动）→ **本次结果**（结论头 + 对比条 + 统计卡 + 逐指标表 + 分接口表 + 产物区）；原「运行历史」面板**移出**运行结果，只存在于 `运行记录` 页签 | 控制台是运行中唯一要看的东西，保持首块；结论是跑完第一眼要看的，放结果面板最上；历史归组后不该在结果页重复出现 |
| D-UI-05 | 基线锁定状态的读法：优先用 `perf:runs` 的**可选扩展字段** `lockedBaselineRunId / lockedBaselineSeq`；若 M2-D 不加，则退化为「取 `runs[0].compare.baselineLocked === true` 时的 `baselineRunId`」+ 本次会话 `perf:baseline-set` 的返回值 | 契约 §3.2 的 `perf:runs` 出参目前只有 `{ scriptKey, runs }`，没有锁定字段；见 §8 G-UI-01（非阻断，建议加可选字段） |
| D-UI-06 | 分接口表本期只做 **本次运行**（`metrics.byLabel`，最多 100 个）；**不写**「基线对齐的 P90 Δ / 错误率对比」 | 契约 §2.5 明确 byLabel 对比是 M5 补-8；不臆造快照里没有的数据。表头写「本次」并把 M5 作为下一步提示 |
| D-UI-07 | 保存开关 = 运行配置里的 **2 个原生 checkbox**（保存结果 / 保存日志），默认读 `jmeter:defaults`（缺省 true）；**不复用 `.perf-mode-item`** | r10 断言 `.perf-mode-item === 2` 不能动；原生 checkbox 已被 07:498 的玻璃输入规则排除，不需要也不允许包玻璃 |
| D-UI-08 | 「试跑 1×1」放页头 `.pg-tools`（`重新探测 → 试跑 1×1 → 开始运行/停止运行`），次按钮 `btn-secondary`；结果单独以 `.perf-verdict` 横幅展示，**不写运行记录、不占序号、无对比、无产物** | 契约 §1.6 第 4 步 / M4-E「文案含试跑」；r10 只要求页头含「探测」与「开始运行」，加一个按钮不破坏 |
| D-UI-09 | 大日志省略提示只改 `.perf-console-hint` 的**文本**（仍是 `<span>`，不加控件、不加 `aria-live`）；文案 `最近 N 行 · 已省略 M 行` | r10 依赖 `.perf-line` / `.perf-console-head .pnl-title`；M3-D 要求不加新控件；省略计数每批都变，播报会刷屏读屏器 |
| D-UI-10 | 指标解析进度用 `jmeter:progress`（phase=parse）驱动：控制台面板 `.pnl-body` 顶部一条 `.perf-progress`（`role="progressbar"`），完成即卸载；`metrics.omitted` 不用进度条，用 `.dev-banner.is-warn` 明示 | 进度事件发生在进程退出后、`onDone` 之前，此时结果面板可能还不存在；放在常驻的控制台面板里才能被看到 |
| D-UI-11 | 新增样式只追加到 `src/styles/redesign/99-additions.css` **末尾**，带日期与原因；**0 字面色值 / 0 `!important` / 0 `z-index` / 0 `backdrop-filter`/`filter`/`transform`/`contain`**；不新增嵌套玻璃，不新增不透明块，**不改 `ui-glass-opaque-scan.js` 的 WHITELIST / 阈值** | 契约 §7.2；check-stacking / check-z-index / opaque scan（alpha ≥ 0.999 且面积 > 600 px² 即违规）；本方案没有任何新实底，故不需要白名单条目 |
| D-UI-12 | 断点：**1440×900** 两栏（左 360px + 右自适应）；**≤1280px** 单栏（既有规则）；**≤720px** 隐藏历史表 md 列、结论右侧信息换行；**≤480px（含 390×844）** 收紧单元格内边距、日志高 240px，所有表进 `.perf-tbl-wrap` 横向滚动；**320px** 同 390 规则，页面级不横向溢出 | 既有 `.perf-page .perf-split` 在 1280 收单栏（99-additions 2107–2113）。注意：全站 `.app-layout { min-width: 640px }`（global.css:73）且主窗口 `minWidth: 900`（electron/main.js:1613），390×844 是**渲染层断点验收**，不是当前 Electron 窗口可达尺寸（§0.2 F-UI-06） |

### 0.2 事实核对（核对代码 / 可复算的数据）

| 编号 | 事实 | 对设计的影响 |
|---|---|---|
| F-UI-01 | **`data-bg='image'` 在当前版本是常驻的**：`BackgroundLayer.tsx:55-56` 恒传 `present: true`；无自定义图时由 `.app-bg-ambient` 渐变兜底（99-additions:1445-1461），有图时才是 `<img>` + 压暗层。`applyBackground` 只在 `present:false` 才移除属性 | 今天的运行时优先验「玻璃 + 氛围」；「普通模式（无 data-bg）」属回退态，只能靠测试夹具移除属性来验。四象限仍要全验，但**不能用普通模式的实色结论去推断玻璃模式** |
| F-UI-02 | 对比度实算（WCAG 2.x 相对亮度；sRGB 线性化；`color-mix` 按 alpha 叠加）：玻璃下语义色**文字**普遍 < 4.5，`--text-2` 在浅色氛围重叠处 4.48（≈门槛），`--text-3` 浅色氛围 4.08（< 4.5） | 文字色规则 R-C1～R-C4（§1.3）；既有 `.perf-tip` / `.perf-hist-time` 等 `--text-muted` 小字不在新增块沿用 |
| F-UI-03 | `.perf-page .perf-env-strip .perf-fold { background: transparent; box-shadow: none; backdrop-filter: none }`（99-additions:2077-2082）——**环境条那块 `.pnl` 在玻璃模式下是透明的** | `ui-bg-glass-test` / `ui-glass-opaque-scan` 的锚点**不能写 `.perf-page .pnl`**（`querySelector` 第一个命中的就是环境条折叠面板，必假红）。改用 `.perf-page .perf-main .pnl.perf-console` → `--glass-card`，`.perf-page .perf-log` → `--glass-input-soft` |
| F-UI-04 | `ui-glass-opaque-scan.js` 的 `PAGES` 目前**没有**压力测试（契约 F10） | 必须登记 5 处（§6.2）：`PAGES`、`READY_PRED`、`APPLIED_PRED`、`TARGETS`、ctx 计数接线；不登记 = 这一页从未被扫过 |
| F-UI-05 | r10 当前是 **24 条 `check(`**（不是旧文档的 14）；其中直接绑 UI 的：面板裁切 `clipped===0`、`.perf-form input ≥ 7`、`.perf-mode-item === 2`、线程数 placeholder「如 50」、`.pg-head button` 含「探测」「开始运行」、`.perf-page` 可滚动、四块面板标题、`.perf-console-head .pnl-title === 实时控制台`、`.perf-stat b` 首个为样本数（`^5\|`）、`.perf-hist-tbl tbody tr` 在默认 DOM 里、操作文案含「报告 / .jtl / fake-plan」 | §5 红线的来源；历史表移到第二页签后，M2-G 必须把 r10 的「运行后写入运行历史」改为先点 `运行记录`；行内 `.jtl`/带配置合并进结果页产物区后同步改文案断言（§8 G-UI-05） |
| F-UI-06 | `.app-layout { min-width: 640px }`（global.css:73-78）；主窗口 `minWidth: 900 / minHeight: 600`（electron/main.js:1613-1614） | 390×844 只能在浏览器 / 采集器里对 `.perf-page` 做断点验收；报告里要写明这一口径，不得说「390 下 Electron 窗口实测通过」 |
| F-UI-07 | `.perf-tabs` / `.perf-tab` 的 CSS 仍在 07:290-293，但页面不渲染这些类；`ui-jmxlib-test.js:191` 断言 `.perf-tab` 数为 0 | 新页签继续用 `.tabs > .tab2`，不要「顺手」恢复旧类名 |
| F-UI-08 | `perf:runs` 契约出参 `{ scriptKey, runs }` 无锁定字段；`perf:baseline-set` 返回 `{ lockedBaselineRunId, lockedBaselineSeq }`；`jmeter:done` 无 `engineLog/summary/compareMd/metricsCsv` 路径 | 结果面板在 `onDone` 后调用一次 `perf:runs` 取完整 `RunRecord`（`runId` 匹配）驱动产物区与快照；锁定态读法见 D-UI-05 / §8 G-UI-01 |

### 0.3 信息层级（主 / 次 / 辅）

| 层级 | 元素 | 位置 | 权重依据 |
|---|---|---|---|
| 主操作 | `开始运行`（`btn-primary`）/ 运行中 `停止运行`（`btn-danger`） | 页头 `.pg-tools` 最右 | 全页唯一实底主按钮，保持既有；用户来这页的主动作就是跑或停 |
| 次操作 | `重新探测 JMeter`、`试跑 1×1`（`btn-secondary`）；结果头 `打开 HTML 报告`（`btn-primary btn-sm`，仅产物存在时） | 页头 / 结果头 | 低频但明确的动作；不与主按钮争实底 |
| 主信息 | **对比结论**（结论词 + 原因 + 基线序号） | 结果面板第一块，最大字号（`--fs-xl` 18px / 700） | 跑完第一眼要回答「比上次好还是差」 |
| 次信息 | 本次指标卡（`.perf-stats`，样本数在首）、逐指标对比表 | 结论条下方 | 结论是论点，数字是论据 |
| 辅助 | 分接口表、产物按钮、基线/告警 chips、规则说明、保存开关、试跑结果、解析进度 | 面板下半区 / 配置区 | 需要时才看；不抢结论 |
| 三级动作 | 导出 compare.md / summary.md / metrics.csv、打开目录 / 报告 / 日志、设为基线 | 结果头与记录行内，统一 `btn-ghost btn-sm` | 可反复执行、破坏性低；实底只留给「开始运行 / 打开 HTML 报告 / 危险动作」 |

---

## 1. 视觉方向与 token

### 1.1 方向

沿用测试中台现有 **Graphite Instrument**：石墨底、青瓷强调、细发丝线、等宽数字、低动效。本页只做三件事：**把结论提上来（层级）**、**把数据排整齐（表格与等宽数字）**、**把操作分清主次（按钮与弱底）**。不引入渐变卡片、发光边框、彩色实底徽标等「另起一套」的观感。

### 1.2 token 使用表（全部既有 token，值为 tokens.css 真源）

| 用途 | token | 深色实值 | 浅色实值 | 用在哪 |
|---|---|---|---|---|
| 面板 / 卡片底（普通模式） | `--surface-2` | `#171b1e` | `#ffffff` | `.pnl` 基础底（既有） |
| 页面底 | `--surface-0` | `#0d0f10` | `#f7f8fa` | `.content-area`（既有） |
| 正文 / 数值 / 表头 / 按钮文案 | `--text-1` | `#e6e9ea` | `#17191a` | 本方案**全部**承载信息的文字 |
| 次要 / 占位 | `--text-2` | `#a0a9ae` | `#565f64` | 仅「—」占位、单位后缀、装饰 glyph（R-C2） |
| 弱化（新增块不用） | `--text-3` | `#8b959c` | `#656e76` | 既有块保留；新增文字禁用（R-C3） |
| 提升 / 成功 | `--ok` | `#4f9e6e` | `#2f7d52` | 3px 左边条、圆点、glyph（**非文字**） |
| 下降 / 错误 | `--bad` | `#d15a54` | `#b8443f` | 同上 |
| 持平 / 警告 | `--warn` | `#c9963f` | `#9a6f1f` | 同上 |
| 信息 / 中性辅助 | `--info` | `#5b8fb0` | `#3f6f8e` | 仅装饰；结论的中性态用 `--line-strong`（契约口径） |
| 中性 / 不可比 / 首次 | `--line-strong` + `--text-2` glyph | `#343b40` | `#c9cfd6` | 左条中性色；文字仍 `--text-1` |
| 弱底（对比条 / chips） | `color-mix(in srgb, var(--surface-2) 55%, transparent)`、`color-mix(in srgb, var(--surface-3) 55~70%, transparent)` | alpha < 1 | alpha < 1 | 不新增玻璃、不触发不透明扫描 |
| 弱语义底 | `color-mix(in srgb, var(--ok\|--bad\|--warn) 10~12%, transparent)` | alpha 0.10~0.12 | 同左 | 只做底，不承载对比度 |
| 边框 / 发丝线 | `--line`、`--line-subtle`、`--line-strong` | `#262b2f` / `#1d2225` / `#343b40` | `#e2e5e9` / `#eef0f3` / `#c9cfd6` | 表格包裹、分隔线、chip 描边 |
| 强调（选中 / 主操作） | `--accent`、`--accent-soft`、`--accent-line` | 默认 `#4f9d99`（`data-accent='image'` 时取自图片，不可控） | `#2f7a77` | 页签下划线、主按钮、进度填充；**不用于结论=提升**（契约 §7.2） |
| 字号 | `--fs-xl` 18 / `--fs-md` 13.5 / `--fs-sm` 12.5 / `--fs-xs` 11.5 | — | — | 结论词 18；结果头标题 13.5；正文/表格 12.5；**新增文字下限 12px**（不用 `--fs-2xs` 10.5 写新文字，避免 ui-geometry `tiny-text` 🟡） |
| 间距 / 圆角 | `--sp-1…--sp-4`、`--r-sm` / `--r-md` | — | — | 4/8/12/16；徽标 5–7px、包裹 8px、对比条 8px |
| 等宽数字 | `--font-code` + `font-variant-numeric: tabular-nums` | — | — | 序号、样本数、错误率、P90/P95、TPS、Δ、耗时 |

**玻璃令牌真源（只引用，不复制、不重定义）**：`tokens.css:205-226`（深）与 `:296-306`（浅）——`--glass-side`（侧栏 / 表头 / 条状块，深 44% / 浅 32%；侧栏配 `--glass-blur-side` 18px，表头配 `--glass-blur-card` 12px）、`--glass-canvas`（内容区薄底，6% / 8%，无 blur）、`--glass-card`（面板 `.pnl`，深 44% / 浅 34%，`--glass-blur-panel` 16px）、`--glass-modal`（模态 `.modal`，深 78% / 浅 80%，`--glass-blur-modal` 20px）；配套 `--glass-saturate: 1.04`。它们在 `html[data-bg='image']` 下由 `07-motion-bg-glass.css:389-407` 统一施加（`.sidebar → --glass-side`、`.content-area → --glass-canvas`、`.pnl → --glass-card + blur(--glass-blur-panel) saturate(...)`、`.modal → --glass-modal + blur(--glass-blur-modal)`）；表头 / 输入 / 次级按钮 / 日志 / 浮层分别见 07:469-492、498-512、594-598、609-625。**本方案不新增任何 `html[data-bg='image']` 覆盖，也不在新增类上写 `backdrop-filter`。**

**为什么不新增 token**：上述语义、玻璃（`--glass-*` 两套）、层级（`--z-*`）已覆盖需求；再定义 `--perf-*` 会形成第二套真源，主题 / 背景图联动要改两处。唯一「新」的只是几个组件类名（附录 A），颜色全部来自上表。

### 1.3 对比度实测与文字色规则

**算法**：WCAG 2.x 相对亮度 `L = 0.2126R + 0.7152G + 0.0722B`（sRGB 线性化后），`(L_亮 + 0.05) / (L_暗 + 0.05)`。合成顺序按实际渲染：先背景，再 `--glass-canvas`（6% / 8%）、`--glass-card`（44% / 34%）逐层 alpha 混合，最后放文字色。普通模式直接以 `.pnl` 底（`--surface-2`）为背景。玻璃「默认氛围」取最亮的单侧渐变：深色 = `--accent` 34% 压 `--surface-0`（`#4f9d99` → 合成 `rgb(35,63,63)`）；浅色 = `--accent` 26% 压 `--surface-0`（`#2f7a77` → `rgb(195,215,216)`）。玻璃「极端图」= 深色主题配纯白图像素、浅色主题配纯黑图像素，且 `dim` 取默认 0.42（浅色乘 0.67），这是**保守上界**（真实背景图还有 `opacity 0.32` 压在底色上，通常不会更极端）。

**表 A · 普通模式（`data-bg` 移除时的回退态）：文字压在 `--surface-2` 上**

| 颜色 | 深色比值 | 浅色比值 | 结论 |
|---|---|---|---|
| `--text-1` | 14.20 | 17.64 | 全部达标（正文主力） |
| `--text-2` | 7.25 | 6.53 | 达标（但仅作辅助） |
| `--text-3` | 5.67 | 5.19 | 达标（新增块仍不用，见 R-C3） |
| `--ok` | 5.32 | 5.03 | 文字可达标；玻璃下达不到，故统一不当文字色 |
| `--warn` | 6.53 | 4.50 | 浅色正好压线 4.50，不作文字色 |
| `--bad` | **4.37** | 5.33 | 深色不足 4.5，进一步否定「红色小字」写法 |
| `--info` | 4.95 | 5.42 | — |

**表 B · 玻璃 + 默认氛围（当前版本的实际默认态）**

| 颜色 | 深色（accent 34% 处） | 浅色（accent 26% 处） | 说明 |
|---|---|---|---|
| `--text-1` | **11.63**（两色重叠最差 9.73） | **13.87**（重叠最差 12.09） | 所有信息文字的唯一安全色 |
| `--text-2` | 5.94（重叠 4.96） | 5.13（重叠 **4.48**） | 浅色重叠处略低于 4.5 → 只作占位/装饰 |
| `--text-3` | 4.65 | **4.08** | 新增文字禁用 |
| `--ok` | 4.36 | 3.95 | < 4.5 → 不作文字色 |
| `--warn` | 5.35 | 3.54 | 深色可过、浅色不过 → 不作文字色 |
| `--bad` | 3.58 | 4.19 | 不作文字色 |
| `--info` | 4.06 | 4.26 | 不作文字色 |

> 语义色当「图形」（3px 左边条 / 圆点 / 18px 装饰 glyph）按 WCAG 1.4.11 的 3:1 对照：深色 3.58–5.35、浅色 3.54–4.26，均 ≥ 3；与项目既有 `.dev-banner` 的实测口径一致（该规则注释记录 `--text-1` 压 `--glass-card` 最差 11.99 / 12.59，`--bad` 3.69、`--warn` 3.21）。

**表 C · 玻璃 + 极端背景图（保守上界，默认 `dim=0.42`）**

| 颜色 | 深色（纯白图像素，玻璃卡合成 `rgb(94,96,98)`） | 浅色（纯黑图像素，玻璃卡合成 `rgb(134,134,134)`） |
|---|---|---|
| `--text-1` | **5.15** | **4.85** |
| `--text-2` | 2.63 | 1.79 |
| `--text-3` | 2.06 | 1.43 |
| `--ok` / `--warn` / `--bad` / `--info` | 1.93 / 2.37 / 1.59 / 1.80 | 1.38 / 1.24 / 1.47 / 1.49 |

**规则（写进实现 review 的硬约束）**

- **R-C1** 任何承载信息的文字（结论词、原因、表头、单元格数字、按钮文案、提示、状态词）用 `var(--text-1)`。表 C 证明它在极端图下仍 ≥ 4.5（5.15 / 4.85）。
- **R-C2** `var(--text-2)` 只用于：「—」占位、单位后缀（ms / % / pp）、装饰 glyph。它们去掉也不丢信息。
- **R-C3** 新增块禁止 `var(--text-3)` 与 `var(--text-muted)` 写文字；既有 `.perf-tip` / `.perf-hist-time` 不动（本方案不重写其类），但新增提示用 `.perf-note`（`--text-1`、`--fs-sm`、12.5px）。
- **R-C4** 语义色（`--ok / --bad / --warn / --info`）**不作文字色**，只作：3px 左边条、6px 圆点、18px 装饰 glyph（`aria-hidden`）、alpha ≤ 0.12 的弱底。结论词本身永远 `--text-1`，颜色只是冗余强化（满足 WCAG 1.4.1 不靠颜色单独传达）。
- **R-C5** 新增样式不得出现 alpha ≥ 0.999 且面积 > 600 px² 的块；实底只允许既有白名单（`.btn-primary` / `.btn-danger` / KBD / env 徽标 / `.dev-code`）。进度条槽与填充也必须是半透明（alpha < 1），否则会被 `ui-glass-opaque-scan` 拦下。
- **R-C6** 颜色只写 `var(--*)` 或 `color-mix(in srgb, var(--*) N%, transparent)` / `color-mix(in srgb, var(--*) N%, var(--surface-2))`；0 字面色值（`#hex` / `rgb()` / `hsl()`）、0 `!important`。既有 `--glass-*` 只在 07 的 `html[data-bg='image']` 规则里生效——**新类不要直接拿 `var(--glass-card)` 当普通背景**，那会在普通模式拿到一个半透明值透底（契约 §7.2 的口径）。
- **R-C7** 界面不使用 `--accent` 表达结论（提升/下降）；`data-accent='image'` 下取色不可控。`--accent` 只留给页签下划线、主按钮、进度填充。

### 1.4 写法约束（给实现）

1. 只追加到 `src/styles/redesign/99-additions.css` **文件末尾**，每段上方注释 `/* 2026-12-29 M2-F/M3-D/M4-E：为什么 */`（契约 §7.2）。不改 `tokens.css`、`01…08`、`global.css`、`pages.css`、聚合 `redesign.css`（由 `npm run build:styles` 生成）。
2. 选择器一律限定在 `.perf-page` 下（`.perf-page .perf-verdict`），避免与其它页通用类冲突；不新增 `z-index`，不写 `position: fixed/sticky`。
3. 新类名避开 check-stacking 的容器关键词（`toolbar / sidebar / panel / card / section / header / rail / shell` 出现在任一 class 名里，且同一规则块同时有 `z-index` 与 `backdrop-filter|filter|transform|contain` 即失败）。本方案全部新类不含这些词、也不含那四个属性（附录 B 可直接粘贴校验）。
4. 不改既有 `.perf-log` / `.perf-cmd` / `.pnl` / `.tab2` / `.tbl` 的基础规则；只允许 `.perf-page` 作用域内的**文字对比度修正**（`.perf-page .perf-log`、`.perf-page .perf-line.is-err`、`.perf-page .perf-line.is-cmd`、`.perf-page .perf-stat span`、`.perf-page .perf-console-hint`、`.perf-page .tbl th`、`.perf-page .tbl td`，见附录 B）。这些是新增的更高特异性选择器，不是重复选择器。

---

## 2. 运行结果页

### 2.1 结构（1440×900，右栏约 950px 宽）

```text
右栏 .perf-main
├─ .tabs[role=tablist]： [运行结果] [运行记录] [.jtl 指标]          ← 仅 .tab2；默认 运行结果
└─ [role=tabpanel]
   ├─ .pnl.perf-console（既有，保持首块；背景图模式自动 --glass-card）
   │   ├─ .pnl-head.perf-console-head： 实时控制台 · 阶段提示 · 最近N行/已省略M行 · 运行中/清空
   │   └─ .pnl-body.perf-console-body
   │       ├─ [.perf-progress]（仅解析中：bar + 「正在解析结果：已解析 123,456 行 · 12.3 MB」）
   │       └─ .perf-log（--glass-input-soft；.perf-line* 原样）
   └─ section.pnl.perf-result（本次有 result 时；背景图模式自动 --glass-card）
       ├─ .pnl-head： 本次结果 · meta「#003 · 成功」            ← 也可用 Panel 但需能加 className，故建议原生 section
       └─ .pnl-body
           ├─ .perf-runhead： #003 ｜ 第 3 次运行 · 成功 ｜ 时间/耗时/退出码/负载/版本 ｜ [打开 HTML 报告][打开目录]
           ├─ .perf-verdict.is-ok|is-bad|is-warn|is-muted（结论条）
           ├─ .perf-chips（可比性 chips：同脚本 / 同参数 / 样本≥30 / 回退说明 / 环境告警）
           ├─ .perf-sec「本次指标」 + .perf-stats（既有卡片网格；样本数永远第一个 <b>）
           ├─ .perf-sec「逐指标对比」 + .perf-tbl-wrap > table.tbl.perf-metric-tbl
           ├─ .perf-sec「分接口（本次）」 + .perf-tbl-wrap > table.tbl.perf-label-tbl
           └─ .perf-sec「产物」 + .perf-artifacts（按钮组）/ .perf-note（未保存 / 已清理说明）
```

> 为什么结果面板不用 `<Panel>` 直接包：`Panel` 不接受 `className`（ui.tsx:100-145），而样式与测试锚点需要一个稳定的 `.perf-result`。实现可给 `Panel` 加可选 `className`（改动极小）或直接写 `<section className="pnl perf-result">` + 相同 `.pnl-head / .pnl-title / .pnl-body` 结构。**两者 `.pnl` 都由 07:397-400 自动吃到 `--glass-card` + `backdrop-filter`，不写任何新玻璃规则。**

### 2.2 页签

- `PERF_TABS = [{id:'run',label:'运行结果'},{id:'records',label:'运行记录'},{id:'jtl',label:'.jtl 指标'}]`（顺序固定）。
- 仍用 `.tabs[role=tablist][aria-label="压力测试结果视图"] > button.tab2[role=tab]`；`aria-selected`、`aria-controls="perf-panel-<id>"`、`tabIndex` 激活项 0 其余 -1（现状照旧）。
- **新增键盘处理**（现有页签没有方向键）：在 `.tabs` 上 `onKeyDown`：`ArrowLeft/ArrowRight` 循环、`Home` 首个、`End` 末个，`preventDefault()` 后切换并聚焦对应按钮（自动激活）。读屏可用 `role=tab` + `aria-selected`；页签文案不加数字角标（数量放面板 `.pnl-meta`），避免 r10 文案断言与窄屏挤压。
- **非激活页签条件渲染（不挂载）**：`rightTab === 'run' ? … : rightTab === 'records' ? <RecordsPanel/> : <JtlTab/>`（`hidden` 并存会让 r10 的整页 `.pnl` 裁切统计纳入隐藏面板，文件头第 3 条约束不变）。
- 绝不使用 `.perf-tab` / `.perf-tabs` 类名（F-UI-07）。

### 2.3 本次结果头（runhead）

| 元素 | 规格 |
|---|---|
| 序号 | `<span class="perf-seq-badge">#003</span>`，`pad3(seq)`；`--font-code` 700；底 `color-mix(in srgb, var(--surface-3) 70%, transparent)`、1px `--line`、圆角 `--r-sm`；`font-variant-numeric: tabular-nums` |
| 标题 | `第 3 次运行`（`--fs-md` 600 `--text-1`）+ 状态点：成功（`--ok`）/ 失败（`--bad`）/ 已中断（`--warn`）/ 已中止（`--warn`）/ 无效（`--bad`）/ 运行中（`--text-2`）；状态词为文字 `--text-1`，点 6px 装饰 |
| 副行 `.perf-runhead-sub` | `2026-12-29 10:00:00 · 耗时 42.0 s · 退出码 0 · 50 线程 × 10 循环 · JMeter 5.4.3 / Java 17`；`--fs-sm` `--text-1`；`overflow-wrap: anywhere`（长内容换行不裁） |
| 右侧动作 | `打开 HTML 报告`（`btn btn-primary btn-sm`，仅 `artifacts.report` 存在）、`打开目录`（`btn btn-ghost btn-sm`，`artifacts.dir` 或 `done.runDir`）；均在 `.perf-runhead-actions`（`margin-left:auto; flex-wrap:wrap; gap:8px`） |
| 数据来源 | 优先用 `perf:runs` 返回的 `RunRecord`（按 `done.runId` 选）；未取到前用 `done` + `stats` 渲染，取到后替换。失败时保留 `done` 版本并显示 `.perf-note`「运行记录读取失败，产物列表可能不完整」+ `重试` |

### 2.4 对比条（结论）

**状态映射（`rec.compare.verdict` 是 ASCII 枚举，文案只做映射，不改写快照）**

| `verdict` | 结论词（18px / 700） | glyph（`aria-hidden`） | 左边条 / glyph token | 何时出现 |
|---|---|---|---|---|
| `improved` | 提升 | ↑ | `--ok` | 错误率持平/改善 + TPS 超带提升 + P90/P95 未恶化超带 |
| `degraded` | 下降 | ↓ | `--bad` | 错误率恶化 / TPS 或 P90/P95 恶化超带 |
| `flat` | 基本持平 | → | `--warn` | 关键指标全在带内 |
| `mixed` | 有升有降 | ↕ | `--warn` | 其它组合（逐指标列明） |
| `not-comparable` | 不可比 | ! | `--line-strong`（glyph `--text-2`） | 前提不成立（脚本改 / 参数变 / 覆盖失效 / 无效基线） |
| `invalid` | 无效 | ! | `--line-strong`（glyph `--text-2`） | 本次运行无效 / 无指标 |
| `no-baseline` | **首次运行** | • | `--line-strong`（glyph `--text-2`） | 该脚本首个终态运行（`baselineRunId === null`） |
| `compare === null` | 无对比数据 | • | 同上 | 迁移记录 / 旧记录 / 尚未计算快照（**不臆造结论**） |

> 说明：快照的 `verdictLabel` 对 `no-baseline` 写的是「无基线」。界面在**首次运行**场景显示「首次运行」（与原型口径一致，更能指导下一步）；其它枚举用 `verdictLabel`（缺省回退本表）。这是展示映射，不改 `run.json`。若队长要求严格显示「无基线」，只改本表一处文案（§8 G-UI-03）。

**DOM 骨架**

```tsx
<div className={`perf-verdict ${tone}`} role="status" aria-live="polite" aria-atomic="true">
  <span className="perf-verdict-glyph" aria-hidden="true">{glyph}</span>
  <div className="perf-verdict-main">
    <strong className="perf-verdict-word">提升</strong>
    <p className="perf-verdict-reason">较 #002：TPS +10.19%，P95 +0.96%，错误率持平</p>
  </div>
  <div className="perf-verdict-side">
    <span className="perf-verdict-base">基线 #002（已锁定）</span>
    {/* 有基线且非回退：设为基线 / 取消锁定，按钮见 §3.3 */}
  </div>
</div>
```

- `tone`：`is-ok`（提升）/ `is-bad`（下降）/ `is-warn`（持平、有升有降）/ `is-muted`（不可比、无效、首次、无对比）。
- 结论条**不加实底**：`background-color: color-mix(in srgb, var(--surface-2) 55%, transparent)`（普通模式等于 `--surface-2`，玻璃模式逐层变暗/变亮但 alpha 0.55 < 1，不进不透明扫描）；左边条 3px 语义色；可选加一条 alpha ≤ 0.12 的同色线性渐变作底纹（附录 B，纯装饰）。
- 原因文案：`verdictReason` 来自快照（如 `TPS +10.19%，P95 +0.96%，错误率持平`）；UI 在句首拼「较 #002：」或「基线 #002 → 本次 #003：」，数字本身不重算。
- 基线行：`基线 #002`（`baselineSeq`）+ `（已锁定）`（`baselineLocked`）+ `（上一跑不可比，已回退）`（`baselineFallback`）+ `（自动）`（默认）。`baselineRunId` 为空时不显示这一行。
- **不可比 / 无效**时：保留结论条（`is-muted`，词「不可比/无效」），下方 `.perf-chips` 列原因；**不渲染逐指标判定表**，改为 `.perf-note`：「前提不成立，本次与基线数值仅并列展示，不判升降」+ 仍显示本次指标卡与分接口表。
- **首次运行 / 无对比**时：结论条 `is-muted`，原因写「该脚本还没有可对比的历史运行，本次作为起点；下一次运行会自动与本条比较」；下方 `.perf-note`：「再跑一次（保持线程数 / 循环 / Ramp-Up 不变）就会自动出现对比；想固定与某次比较，可在运行记录里把它设为基线。」

**`reasons[]` → 文案映射（chips，均 `--text-1`，仅左边条/点用语义色）**

| `code` | 展示文案（优先用 `fields` 展开） |
|---|---|
| `no-baseline` | 没有可比的历史运行 |
| `script-changed` | 脚本内容已改（hash 不同），仅并列展示 |
| `params-changed` | 负载参数不同：`threads 50→100`（逐项来自 `paramsDiff[].field/baseline/current`，多字段用「；」连接） |
| `override-ineffective` | 线程/循环覆盖未生效（脚本没有 `__P(threads,…)` / `__P(loops,…)`） |
| `invalid-run` | 本次运行无效：状态非成功 / 样本不足 / 指标被省略 / 缺指标（按 `fields` 子因显示：`status-not-success`→运行未成功；`samples-below-min`→样本数不足下限；`metrics-omitted`→指标被省略；`baseline-*` 前缀→基线侧原因） |
| `metrics-missing` | 缺少指标数据 |
| `metrics-source` | 指标来自控制台汇总（非 `result.jtl`），不参与升降判定 |

**`warnings[]` → chips（不阻断，`is-warn`）**：`env-changed` →「环境已变（JMeter/Java 版本不同），结论仅供参考」；`sample-gap` →「样本量相差超过 20%，结论仅供参考」。`detail` 有值时追加在括号内。阈值说明行 `.perf-note`：「判定规则：同脚本 + 同参数 + 有效且样本 ≥ 30 · 噪声带 ±5% · 错误率按百分点带 ±1 pp 且优先」。

### 2.5 本次指标卡（`.perf-stats`）

直接沿用既有结构与样式，**只做对比度 / 字号修正**（附录 B）。卡片顺序与文案：

| 顺序 | 卡片 label | 值 | 说明 |
|---|---|---|---|
| 1 | 样本数 | `samples`（整数） | **永远是第一个 `<b>`**（r10 `^5\|` 红线，对比条不得挪动 `.perf-stats` 或插 `<b>` 到前面） |
| 2（可选） | jtl 行数 | `jtlRows` | 仅当有值时显示（现状） |
| 3 | 平均 | `avg ms` | — |
| 4 | 最小 / 最大 | `min / max ms` | 缺失显示 `—` |
| 5 | P90 / P95 | `p90 / p95 ms` | `ConsolePartial` / `legacy` 为 null 时整卡显示 `—`，不伪造 0 |
| 6 | TPS | `tps`（两位小数） | — |
| 7 | 错误数 | `errors` + `（topErrorCode.code×count）` | 最近错误码沿用现状 |

- label `span`：`font-size: 12px; color: var(--text-1)`（覆盖既有 11px / `--text-muted`）；`b`：`15px` `--text-1`，tabular-nums。
- `ConsolePartial`：只显示有值字段（样本/错误率/平均/最小/最大/TPS），其余 `—`；顶部 `.perf-note`：「指标来自控制台 summary，分位数与分接口不可用」。
- `MetricsOmitted`：不渲染 `.perf-stats`；见 §2.9。
- `trial`：见 §2.10。

### 2.6 逐指标对比表（仅 `comparable === true` 时渲染）

**列**：`指标 | 基线 #002 | 本次 #003 | 变化 | 判定`（表头里基线/本次序号用 `baselineSeq` / `seq`；窄屏不隐藏任何列）。

**行顺序固定**（= 快照 `deltas[].metric` 顺序，不按 UI 自排）：

| metric | 中文 | 单位 / 格式 | 方向（better = ?） |
|---|---|---|---|
| `tps` | TPS | 两位小数 | 越高越好 |
| `samples` | 样本数 | 千分位整数 | 越高越好（契约口径） |
| `spanMs` | 时间跨度 | `12,345 ms` / `42.0 s`（≥10s 用 s，1 位小数） | 契约口径：正为 better |
| `avg` | 平均响应 | `120 ms` | 越低越好 |
| `p50` | P50 | `110 ms` | 越低越好 |
| `p90` | P90 | `180 ms` | 越低越好 |
| `p95` | P95 | `210 ms` | 越低越好 |
| `p99` | P99 | `400 ms` | 越低越好 |
| `max` | 最大响应 | `900 ms` | 越低越好 |
| `errors` | 错误数 | 整数 | 越低越好 |
| `errorPct` | 错误率 | `0.20%`，**变化列写百分点** `+0.00 pp` / `−0.20 pp`（`deltaPp`） | 越低越好 |

**取值规则**

- 任一测为 `null` 或 `verdict === 'na'`：该侧显示 `—`（`--text-2`），变化列 `—`，判定列 `—`；不补 0。
- `deltaPct`：`+x.xx%` / `−x.xx%`（负号用 U+2212） / `0.00%`；`deltaPct === null` 且 `verdict === 'worse'`（基线为 0 本次 > 0）→ 变化列显示 `—（基线为 0）`。
- `verdict` → 判定列：`better`→`改善`、`worse`→`恶化`、`flat`→`持平`、`na`→`—`；用 `.perf-judge.is-ok / .is-bad / .is-warn`（6px 圆点装饰），**文字 `--text-1`**。
- 不在 UI 里重算方向/带宽；一律读快照 `deltas` / `thresholds`。
- `.tbl` 复用；`th` / `td` 均 `--text-1`；数字列 `.num`（右对齐、tabular-nums、不折行）；指标列允许换行。

**表头与包裹**

```tsx
<div className="perf-sec">逐指标对比 <span className="perf-sec-note">基线 #002 → 本次 #003</span></div>
<div className="perf-tbl-wrap" role="region" aria-label="逐指标对比表" tabIndex={0}>
  <table className="tbl perf-metric-tbl">…</table>
</div>
```

> 滚动容器加 `tabIndex=0` + `role=region` + `aria-label`：键盘用户可用方向键滚动（WCAG 2.1.1）。宽屏无滚动条；窄屏只有包裹层内滚动，不撑破页面。

### 2.7 分接口表（本次运行，`metrics.byLabel`）

- 标题：`分接口（本次）` + note `按错误数降序 → 样本数降序 → label 升序 · 最多 100 个`。
- 列：`接口 | 样本 | 错误数 | 错误率 | P90`。数据只取本次 `metrics.byLabel`（label / samples / errors / errorPct / p90）。
- 截断：`metrics.truncated === true` 时表下 `.perf-note`：「仅显示前 100 个接口（按错误数、样本数排序）」。
- 空/无：`byLabel` 为空 → `.perf-note`「本次没有分接口数据（指标来自控制台汇总或旧记录迁移）」，不渲染空表。
- **不做基线对齐对比**（契约 §2.5：byLabel 对比是 M5 补-8）。表头不出现「Δ / 基线」字样，避免误导；可在 `.perf-sec-note` 写「基线对齐对比为 M5」——建议不写给用户看，保持界面干净。
- 错误率 > 0 的单元格：数字仍 `--text-1`，可在行首加 6px `--bad` 圆点（`aria-hidden`，装饰）；禁止 `.is-bad { color: var(--bad) }` 写数字。
- label 可折行（`white-space: normal; overflow-wrap: anywhere`），数字列不折行。

### 2.8 产物区

数据来源：`RunRecord.artifacts`（`dir / jtl / log / engineLog / report / summary / compareMd / metricsCsv`，空串 = 不存在）。按钮用 `.btn.btn-ghost.btn-sm`（透明底、玻璃不挡图），`打开 HTML 报告` 用 `.btn.btn-primary.btn-sm`。

| 产物 | 按钮文案 | 动作 | 条件 |
|---|---|---|---|
| `report` | 打开 HTML 报告 | `jmeter:open-path`（`openPath(report)`） | 非空 |
| `jtl` | 打开 result.jtl | `openPath(jtl)` | 非空 |
| `log` | 打开 jmeter.log | `openPath(log)` | 非空 |
| `engineLog` | 打开引擎日志 | `openPath(engineLog)` | 非空 |
| `dir` | 打开运行目录 | `openPath(dir)` | 非空 |
| `compareMd` / `summary` / `metricsCsv` | 已导出时显示为只读 chip「已生成 compare.md」等（可选） | 点击可打开 | 非空 |

- `saved === false` 或全部 artifacts 为空：不渲染按钮组，渲染 `.perf-note`：
  - 运行成功但关闭了保存：「本次未保存制品：结果与日志在运行结束后已清理，仅保留 run.json 摘要与对比结论。」
  - 已清理（M4）：「本次制品已清理，仅保留 run.json 摘要与对比结论。」
  - 若为 `trial`：不显示产物区。
- 长路径不直接铺在界面：目录只显示 basename/文件名按钮，完整路径放 `title` 与导出成功 toast。
- 导出入口（M2/M4）：见 §2.11。

### 2.9 指标解析进度与 `metrics` 四态

**进度**（M3，`jmeter:progress` → `{runId, phase:'parse', lines, bytes, percent}`）

- 位置：控制台面板 `.pnl-body.perf-console-body` 顶部、`.perf-log` 之上（`parseProgressActive` 时条件渲染；`onDone` 后立即卸载）。
- 结构：

```tsx
<div className="perf-progress" role="progressbar" aria-label="指标解析进度"
     aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}
     aria-valuetext={`已解析 ${fmtInt(lines)} 行，${fmtBytes(bytes)}`}>
  <div className="perf-progress-track"><div className="perf-progress-fill" style={{ width: pct != null ? `${pct}%` : `${indeterminate}%` }} /></div>
  <span className="perf-progress-text" aria-live="off">正在解析结果：已解析 {fmtInt(lines)} 行 · {fmtBytes(bytes)}</span>
</div>
```

- `percent` 缺省时用不确定态：条宽 30% 做宽度动画？——**不用 transform 动画**；简化为固定 30% 宽 + 文本显示行数/字节，或按 `lines` 相对已知估算（不必要）。推荐：无 `percent` 时 `aria-valuenow` 不设，填充宽 30%，文本照常刷新。
- 节流：事件本身 100ms 节流（主进程），渲染层仍按 `requestAnimationFrame`/每批更新；文本不设 `aria-live`（避免每 100ms 播报）；`role=progressbar` 已够读屏查询。
- `runId` 与当前运行不一致时丢弃（防串台）。
- 完成（`jmeter:done`）或停止/出错：清空进度状态。

**`metrics` 形态 → 结果面板表现**

| 形态（判定条件） | 指标卡 | 逐指标 / 分接口 | 提示 |
|---|---|---|---|
| 运行中（无 `result`） | 不渲染结果面板 | — | 控制台 head 的阶段提示（既有 `runPhase`） |
| `metricsSource === 'jtl' && !metrics.omitted` | 全量 7 卡 | 有对比快照则两表都渲染 | — |
| `metricsSource === 'console'`（ConsolePartial） | 只显示有值字段，其余 `—` | 不渲染对比表（快照应为不可比）；byLabel 为空不渲染 | `.perf-note`「指标来自控制台 summary，分位数/分接口不可用」 |
| `metrics.omitted === true`（MetricsOmitted） | 不渲染 | 不渲染 | `.dev-banner.is-warn`：「指标未解析（原因：文件超过 256 MB / 行数超过 200 万行 / 文件无法解析）。请改用 HTML 报告查看。」；报告存在时在 banner 内给「打开 HTML 报告」按钮（`dev-banner-act`） |
| `metricsSource === 'legacy'` | 有值字段 + `—` | 不渲染对比表；byLabel 无 | `.perf-note`「旧记录迁移，仅保留部分指标」 |
| `metrics === null` 且终态 | 不渲染 | 不渲染 | `.perf-note`：`error?.message`（已脱敏）或按状态映射（失败/已中断/已中止/无效）；运行无效时同时说明「未解析到可用指标」 |

`omittedReason` 文案：`bytes` →「结果文件超过 256 MB」；`rows` →「结果行数超过 200 万行」；`unparsable` →「结果文件无法解析或没有有效数据行」。

### 2.10 试跑结果（`trial`）

- 触发与按钮规格见 §4.2。`jmeter:done` 带 `trial: true` 时，**不**写入 `result`（不触发 `perf:runs` 刷新、不显示 runhead/对比/产物），单独渲染「试跑结果」横幅（放在本次结果面板同一位置，或没有 result 时也渲染一个 `.pnl.perf-result` 包住它）：

| 条件 | 横幅 | 文案 |
|---|---|---|
| `done.ok === true && stats.errors === 0` | `.perf-verdict.is-ok`，glyph `✓`，词「试跑通过」 | `1 线程 × 1 循环 · 3 个样本 · 断言全部通过 · 不保存制品 · 不占序号` |
| `done.ok === true && stats.errors > 0` | `.perf-verdict.is-bad`，glyph `!`，词「试跑失败」 | `N 个样本失败`（`stats.errors`）+ 首失败：`首个失败：<label> · 错误码 <code>`（`done.firstFailure`，无则省略该行） |
| `status === 'interrupted'` | `.perf-verdict.is-muted`，词「试跑已停止」 | `已停止，未产生制品与记录` |
| 其他失败（非 0 退出 / 无指标） | `.perf-verdict.is-bad`，词「试跑无法通过」 | `退出码 N` / `error.message`（若可得） |

- 试跑结果横幅不加「设为基线 / 导出 / 产物」；提示行固定 `.perf-note`「试跑强制 1 线程 × 1 循环，不保存制品、不占序号、不写入运行记录」。
- 下一次开始运行或再次试跑时清空试跑结果。

### 2.11 导出入口（结果面板）

- 位置：`.perf-runhead-actions` 内，紧跟 `打开目录` 之后，三个 `btn btn-ghost btn-sm`：`导出 compare.md`、`导出 summary.md`、`导出 metrics.csv`。
- 调用：`perfExport({ jmxPath, outDir, seq: rec.seq, what: 'compare' | 'summary' | 'metrics' })`；成功后 toast `已导出 <文件名>：<path>`（路径超长用 `…` 截断，`title` 放全路径），并重新 `perfRuns` 刷新 `artifacts.compareMd / summary / metricsCsv`；失败 toast `导出失败：<error>`。
- 禁用条件（`disabled` + `title` 说明）：
  - compare：`!rec.compare || !rec.compare.baselineRunId` →「本次没有对比快照，无法导出 compare.md」。
  - summary / metrics：`!rec.seq`（trial 没有）→ 不显示；metrics 另需 `rec.metrics && !rec.metrics.omitted && rec.metricsSource !== ''`。
- 进行中：按钮 `disabled` + `aria-busy="true"`，防重复点击；完成后恢复。
- 导出文件写进 run 目录（契约 §3.2），不弹保存对话框；不新增浮层 / 菜单 / z-index。

### 2.12 控制台 / 日志窗口

- 容器：`.pnl.perf-console`（背景图模式自动 `--glass-card` + `blur(--glass-blur-panel)`）；`.perf-log` 在 `html[data-bg='image']` 下自动 `--glass-input-soft`（07:594-598），**不新增/不重复任何玻璃规则**。
- 高度：既有 `.perf-page .perf-log { height: 400px }`（99-additions:2180）；≤480px 降为 240px（附录 B）。
- 行：`.perf-line` 结构不变（r10 读 `.perf-line` 文本）；`.is-err` / `.is-cmd` 的字色改为 `--text-1`（附录 B），err 行加 2px `--bad` 左边条 + 6px 左内边距作区分（装饰，不靠颜色单独传达——文本本身仍含错误内容）。
- 提示：`.perf-console-hint` 仍是一个 `<span>`；文案规则见 §4.3。
- 空态：`.perf-log-empty` 既有文案保留。
- 自动滚动：既有 `keepBottomRef` 逻辑（距底 < 40px 才跟随）保留。

### 2.13 断点行为

| 档位 | `.perf-split` | 结果面板 / 表格 | 页头 / 控件 |
|---|---|---|---|
| **1440×900** | 两栏：左 360px + 右 `minmax(0,1fr)`，gap 14px（99-additions 2107） | 逐指标 5 列、分接口 5 列、记录表 9 列全部可见；无横向滚动 | 页头 3 按钮同行；结论条右侧基线信息同行靠右；保存开关一行两个 |
| **1280px 及以下** | 单栏（既有 `@media (max-width:1280px)`）；右栏占满整宽 | 同上，更宽松 | 同上 |
| **768px（≤720 规则生效）** | 单栏 | 记录表隐藏 `.perf-col-md`（开始时间、线程×循环、P90）；逐指标表 5 列保留；`perf-tbl-wrap` 在需要时横向滚动 | 结论条 `.perf-verdict-side` 换行为左对齐；`.perf-runhead-actions` 左对齐换行；`.perf-console-tools` 允许 `flex-wrap`；`.perf-hist-actions` 允许换行 |
| **390×844（≤480 规则生效）** | 单栏，页面只做纵向滚动 | 单元格 padding 6px、字号 12.5px；表格若超宽只在 `.perf-tbl-wrap` 内横向滚动（容器 `overflow-x:auto; tabindex=0`）；日志高 240px | 导出/产物/行操作按钮 `flex-wrap` 换行；checkbox 仍 24×24、label 行高 32；`.pg-tools` 允许换行；**`.perf-page` 不得出现页面级横向滚动** |
| **320px（最窄兜底）** | 单栏 | 同 390；逐指标表 5 列仍可容纳（数值短、指标名可折行），若字宽超出由包裹层内滚动兜底 | 按钮换行堆叠；结论词 18px 不缩；不出现 12px 以下新增文字 |

> 口径：全站 `.app-layout { min-width: 640px }`（F-UI-06）下，390/320 只能在渲染层视口模拟或 `.perf-page` 独立夹具里量；报告写明「渲染层断点验收」，不得声称 Electron 窗口可达。

---

## 3. 运行记录页签

### 3.1 归组规则与数据源

- **按脚本归组**：本页当前选中的 `jmxPath + outDir` 定义一个脚本（`perf:runs` 返回 `scriptKey` 与 `runs`，`seq` 降序）。页签只在 `rightTab === 'records'` 时挂载并请求；`jmxPath` 或 `outDir` 变化、运行完成（`onDone` 非 trial）、设为基线/导出/删除后重新请求。
- **面板头部**：`.pnl-title` = `运行记录`；`.pnl-meta` = `<script.name> · 共 N 次`（脚本名取 `runs[0]?.script.name`，无记录时取当前 `jmxPath` 的文件名）。
- **上下文条** `.perf-records-ctx`：`脚本 <code>fake-plan.jmx</code>`、`输出目录 <code title={outDir}>…</code>`（超长用 CSS 省略，完整路径在 `title`）、`基线 #002（已锁定）` 或 `基线 自动（上一跑）`。
- **锁定态读法**：`lockedBaselineRunId / lockedBaselineSeq` 优先取 `perf:runs` 可选扩展字段（§8 G-UI-01）；没有时取 `runs[0].compare?.baselineLocked ? { runId: runs[0].compare.baselineRunId, seq: runs[0].compare.baselineSeq } : null`；本次会话内以 `perf:baseline-set` 返回值为准覆盖。
- 不在前端合并多个脚本：`perf:runs` 需要 `jmxPath`；跨脚本列表没有 IPC、也不在契约内。切换脚本由左栏脚本库/选择按钮完成（既有）。

### 3.2 表格规格

复用 `.tbl.perf-hist-tbl`（保留该类名）并在其上叠加 `.perf-records-tbl`；包裹层 `.perf-tbl-wrap`（透明底、1px `--line` 描边、圆角 `--r-md`、`overflow-x:auto`）。`<caption className="sr-only">脚本 <name> 的运行记录，按序号从新到旧</caption>`。

| 列 | 类 / 内容 | 窄屏（≤720） | 渲染规则 |
|---|---|---|---|
| 序号 | `.perf-seq-badge` `#003` | 保留 | `pad3(seq)`；迁移记录按迁移分配的实际 seq |
| 开始时间 | `.perf-hist-time` `MM-DD HH:mm` 或 `toLocaleString()` | 隐藏（`.perf-col-md`） | 完整时间放 `title` |
| 负载 | `50 × 10`（`params.threads × params.loops`；0 → `默认`） | 隐藏（`.perf-col-md`） | 若 `threadsEffective/loopsEffective === false`，追加 `⚠` 装饰 glyph + `title`「覆盖未生效」 |
| 样本数 | `.num` | 保留 | `metrics.samples`；无 → `—`（`console` 有值、`omitted/null` 无值） |
| 错误率 | `.num` `0.20%` | 保留 | `metrics.errorPct` 两位小数；null → `—`；>0 行首可加 6px `--bad` 点（装饰） |
| P90 | `.num` `180 ms` | 隐藏（`.perf-col-md`） | null → `—` |
| TPS | `.num` `11.90` | 保留 | 两位小数；null → `—` |
| 结论 | `.perf-judge` + 词 | 保留 | 来自 `rec.compare`：null → `—`；`no-baseline` → `首次`；其余 `verdictLabel`（映射同 §2.4）；`status === 'running'` → `运行中`；`title` = `verdictReason` 或 reasons 文案 |
| 操作 | `.perf-hist-actions` 按钮组 | 保留（允许换行） | 见 §3.3 |

- 行数：全量渲染（runs 由 `run.json` 派生，工具型本地列表；不新增虚拟滚动，不读 jtl）。数据量过大时先按契约只取 `perf:runs` 返回的数组。
- 行的视觉强调：当前锁定基线行 `.is-baseline` 加 `background-color: color-mix(in srgb, var(--surface-3) 45%, transparent)` 作为行底（alpha < 1）；最新一行（`runs[0]`）不特殊着色，仅置顶。

### 3.3 行操作（M2：设为基线 / 导出 / 报告 / 目录；M4：删除）

| 按钮（`btn-ghost btn-sm`） | 动作 | 可用条件 / 禁用提示 |
|---|---|---|
| `设为基线` / `取消锁定` | 锁定：`perfBaselineSet({jmxPath,outDir,runId: rec.runId})`；取消：`runId: null`（只在该行是当前锁定行时显示「取消锁定」，或在结论条里也有一个取消入口；二选一，不重复出现两个同一动作） | 仅 `status === 'success' && metricsSource === 'jtl' && metrics && !metrics.omitted` 的记录可设为基线；否则 `disabled` + `title`「仅成功且指标完整（来自 result.jtl）的运行可设为基线」。运行中行禁用。取消锁定永远可点。进行中 `aria-busy` + 禁用防抖 |
| `导出` | `perfExport({…, seq: rec.seq, what: 'compare'})` | `rec.compare && rec.compare.baselineRunId` 才可用；否则 `disabled` + `title`「本次没有对比快照」。成功 toast + 刷新 |
| `报告` | `openPath(rec.artifacts.report)` | `artifacts.report` 非空；否则不显示（或灰字「无报告」） |
| `目录` | `openPath(rec.artifacts.dir)` | `artifacts.dir` 非空 |
| `删除`（M4-E） | 打开 `Modal` 二次确认（`.modal` 复用，玻璃自动 `--glass-modal`）；确认后 `perfRunDelete({outDir,scriptKey,seq})` | 运行中禁用；成功后刷新并 toast；失败 toast 后端 error |

- 锁定 / 取消后的 toast 文案：
  - 锁定：「已把第 003 次设为锁定基线，后续运行都以它为准（历史已记录的结论不重算）」。
  - 取消：「已取消锁定，后续运行自动与上一跑比较（不可比时回退到最近一次可比运行）」。
- 成功后更新 `lockedBaseline*` 状态并刷新 `runs`；**不要**改任何历史 `compare` 快照。
- 行内不再保留旧的「带配置」「.jtl」两个动作：`.jtl` 打开已由结果页产物区覆盖；「带配置」在按脚本归组的语境下价值低（同脚本的线程/循环可在左侧表单改）。此变更需 M2-G 同步改 r10 对这两个文案的断言（§8 G-UI-05）。

### 3.4 空 / 加载 / 错误状态

| 状态 | 表现 |
|---|---|
| 未选脚本或输出目录 | `.perf-note`「先在左侧选择 JMX 脚本与输出目录；运行记录按脚本归组」 |
| 加载中 | 面板 `.pnl-body` 设 `aria-busy="true"`；`.perf-note`「正在读取运行记录…」；不清空已有表 |
| 请求失败 | `.dev-banner.is-error`（既有组件）：`运行记录读取失败：<error>` + 右侧 `重试` 按钮（`.dev-banner-act`） |
| 无记录 | `.perf-note`「还没有运行记录；完成一次运行（开启保存或仅保留 run.json）后会在这里出现」 |

### 3.5 清理（M4-E，占位说明）

- `运行记录` 面板 `.pnl-tools` 放 `清理（保留最近 20 次）`（`btn-ghost btn-sm`）+ 可选 `清理 30 天前`；点击打开既有 `Modal`（`.modal`，玻璃自动）列出将清理的 seq 与释放空间（可先 `perf:prune({dryRun:true})` 取清单），确认后执行 `perfPrune`；必须二次确认与写审计（契约 §3.2）。本方案不新增浮层样式，弹窗内容沿用既有 `.modal` / `.btn` / `.dev-banner`。

---

## 4. 交互与可访问性

### 4.1 保存开关

**位置**：左栏「运行配置」的 `.perf-form` 内，「输出类型」之后、「线程数/循环次数」之前；新增 `<Field label="保存">` 一行 `.perf-save-row`（`role="group" aria-label="运行产物保存选项"`）。

```tsx
<div className="perf-save-row" role="group" aria-label="运行产物保存选项">
  <label className="perf-save-opt" title="保存 result.jtl 与 HTML 报告到本次运行目录">
    <input type="checkbox" checked={saveResult} disabled={running}
           onChange={e => void onSaveToggle('saveResult', e.target.checked)} />
    <span>保存结果</span>
  </label>
  <label className="perf-save-opt" title="保存 jmeter.log 与 jmeter-engine.log 到本次运行目录">
    <input type="checkbox" checked={saveLog} disabled={running}
           onChange={e => void onSaveToggle('saveLog', e.target.checked)} />
    <span>保存日志</span>
  </label>
</div>
<div className="perf-note perf-save-hint">关闭后对应制品在运行结束时清理；run.json 与对比结论始终保留。</div>
```

- **默认值**：挂载时读 `jmeter:defaults` → `saveResult ?? true`、`saveLog ?? true`（契约 §3.1 M4 增量）；读取失败回退 true，不阻塞页面。
- **持久化**：切换时调用 `jmeter:remember({ saveResult, saveLog })`（M4-D 接受可选字段）；`r.success === false` 时 toast 错误并把开关**回滚**到原值（写设置必须判错）。运行中 `disabled`，不允许中途改语义。
- **开始运行**时把两个值随 `jmeter:run` 传入（M4）；试跑不带（runner 强制 false）。
- **两个都关**时 `.perf-save-hint` 文案改为「两个保存开关都关了：本次只保留 run.json 摘要与对比结论，结果与日志在结束后清理」并加 `.is-warn`（左边条 `--warn`，文字仍 `--text-1`）。
- 不复用 `.perf-mode-item`（r10 断言其数量恒 2）；原生 checkbox 24×24，`accent-color: var(--accent)`，点击热区 = label 整行（`min-height: 32px`）。

### 4.2 试跑入口

- 按钮：`<button className="btn btn-secondary" disabled={…} title={…}>试跑 1×1</button>`，放 `.pg-tools`，顺序 `重新探测 JMeter → 试跑 1×1 → 开始运行 / 停止运行`。运行中：该按钮保留但 `disabled`（文案不变，不换成「停止运行」；停止由主按钮负责）。r10 的页头 `探测`/`开始运行`/`停止运行` 文案断言不受影响。
- 禁用条件与 `title`：
  - `!jmxPath` →「先选择 JMX 脚本」；
  - `!outDir` →「先选择输出目录」；
  - `!jmeterPath` →「先配置 JMeter 路径」；
  - `running` →「正在运行，完成后可试跑」。
- 点击：`startTrial()` 调用 `jmeterRun({ jmxPath, outDir, mode:'log', jmeterPath, javaHome, threads:1, loops:1, trial:true, saveResult:false, saveLog:false })`；清空上一次 `trialResult`；不写保存开关设置、不动 `threads`/`loops` 表单值、不分配序号。返回失败（如 `E_BUSY`/环境）→ toast 错误文案。
- 运行态：`running` 置真，页头主按钮显示 `停止运行`（可停止试跑）；`onDone` 带 `trial:true` → 设 `trialResult`，不调用 `perfRuns`，不写 `result`。
- 结果：§2.10。
- 读屏：按钮 `aria-describedby` 可指向一个 `.sr-only` 文本「强制 1 线程 1 循环，不保存制品，不占序号」；或直接依赖 `title`（可接受）。

### 4.3 大日志「已省略 N 行」

- 数据：`jmeter:output` 升为批次信封 `{runId, seq, lines: Array<{stream,line}>, omitted}`（M3-C）。渲染层维护环形缓冲 `lines`（≤4000，超出丢最旧）与 `omittedTotal`（累加信封里的 omitted + 被缓冲挤出的行数；口径以 M3-D 实现为准，保证「省略数 = 收到总行数 − 当前缓冲行数」）。
- 提示（唯一 `<span class="perf-console-hint">`，文案随状态变）：

| 状态 | 文案 | `title` |
|---|---|---|
| 无日志、未运行 | `最多保留 4000 行` | 既有说明 |
| 有日志、无省略 | `最近 N 行` | 既有说明 |
| 有省略 | `最近 4000 行 · 已省略 M 行`（M 用千分位） | `界面只保留最近 4000 行，更早的已省略；完整日志见运行目录的 jmeter.log（未开启保存日志时不会落盘）` |

- 不加控件、不加按钮、不加 `aria-live`（避免每批播报）；`aria-label` 与可见文本一致即可。r10 的 `.perf-console-head .pnl-title === 实时控制台`、`.perf-line` 内容断言不变。
- 单行 8 KB 截断标记 `…[truncated]` 由主进程写入行文本，界面原样显示（`.perf-line` 可换行）。
- 日志上限截断（100 MB/次）时主进程追加一行「日志已截断」；界面照常渲染，无需特殊 UI。

### 4.4 指标解析进度

见 §2.9。要点：仅 `phase === 'parse'` 且 `runId` 匹配时显示；`role="progressbar"` + `aria-valuetext`；文本不刷 `aria-live`；完成/停止即卸载；`omitted` 不走进度条而走 `.dev-banner.is-warn`（§2.9 表）。

### 4.5 键盘 / 焦点 / 读屏 / 动态播报

| 项 | 规则 |
|---|---|
| 焦点环 | `.perf-page :where(button, a, input, summary, [tabindex]):focus-visible { outline: 2px solid var(--text-1); outline-offset: 2px; }`（在 99-additions 末尾覆盖全局 `--accent-line` 的淡焦点环；`--text-1` 在两种玻璃底上对比度 ≥ 4.5，焦点指示清晰）。保留既有 `:focus-visible` 行为，不写 `outline: none` |
| 页签 | 原生 button；`ArrowLeft/Right/Home/End` 切换并聚焦；`tabIndex` 0/-1 roving；`aria-selected` 随状态 |
| 结论播报 | `.perf-verdict` `role="status" aria-live="polite" aria-atomic="true"`——只在运行结束更新一次（不是流式），不会刷屏；试跑结果同一容器同样处理 |
| 解析进度 | `role="progressbar"` + `aria-valuemin/max/now/valuetext`；文本 `aria-live="off"` |
| 省略计数 | 不设 `aria-live`；提示 span 带 title/aria-label |
| 表格滚动区 | `.perf-tbl-wrap` 加 `role="region" aria-label="<表名>" tabIndex={0}`（键盘可滚动） |
| 行操作按钮 | 文本按钮保留可见文字；若空间不足不得只留图标（本期不加图标按钮）。`设为基线` 加 `aria-label="将第 003 次运行设为锁定基线"` 可选，文字本身已带序号列上下文（表格单元格关联）；禁用用 `disabled` + `title` |
| 导出按钮 | 异步中 `disabled` + `aria-busy="true"`；完成后 toast（既有 `.toast` 区域已有播报策略） |
| 复选框 | 原生 `<input type="checkbox">`，在 `<label>` 内，可聚焦可用空格切换；`accent-color: var(--accent)`；24×24 命中区；不用自定义 switch 角色（避免自己实现 `aria-checked`） |
| 窄屏字号 | 新增块最小 12px（表格 12.5px）；无 10.5/11.5px 新文字；图标不单独承载含义 |
| 动效 | 只保留进度条宽度过渡与既有按钮 hover 过渡（`--dur-1`）；不新增旋转/闪烁；`prefers-reduced-motion` 下可关过渡（可选：`@media (prefers-reduced-motion: reduce) { .perf-progress-fill { transition: none } }`） |

---

## 5. 必须保留的契约（红线）

| 编号 | 契约 / 断言 | 本方案如何满足 |
|---|---|---|
| R-UI-01 | 默认页签「运行结果」；`PERF_TABS` 第一项 `run`，初始 `rightTab='run'` | D-UI-03；页签顺序固定 `run → records → jtl` |
| R-UI-02 | `.perf-page .pnl` 的 `.pnl-body` `scrollHeight ≤ clientHeight + 1`（`clipped === 0`） | 新块全在 `.pnl-body` 自然高度内，不设固定高度 / 内部滚动（仅 `.perf-log` 既有固定高度、`.perf-tbl-wrap` 横向滚动）；新增面不撑破 `.pnl` |
| R-UI-03 | 四块既有面板仍在：`.pnl-title` 含 环境 / 运行配置 / 脚本库；`.perf-console-head .pnl-title === 实时控制台` | 不动左侧三折叠与环境条；控制台标题文案不变；结果面板标题「本次结果」不冲突 |
| R-UI-04 | `.perf-form input ≥ 7`、`.perf-mode-item === 2`、线程数 placeholder「如 50」可见；**不得**给保存开关套 `.perf-mode-item` | 保存开关是 `.perf-save-opt`（+2 input，不影响 mode 计数），placeholder 原样 |
| R-UI-05 | `.pg-head button` 文本含「探测」「开始运行」；运行中含「停止运行」 | 页头加「试跑 1×1」不改文案，运行中仍渲染「停止运行」 |
| R-UI-06 | `.perf-page` 可滚动（`scrollHeight > clientHeight`）；不得给 `.perf-page` / `.pg` 加 `overflow:hidden` | 本方案不设 `overflow` 于 `.perf-page`；`overflow:hidden` 仅 `.home-page` 既有 |
| R-UI-07 | `.perf-stats` 内 `.perf-stat b` 首个是样本数（`^5\|`）；结果区文本含 样本数 与 错误率/`TPS` | 统计卡顺序不动；新增的结论条/表格放在 `.perf-stats` 之外，不插入 `<b>` |
| R-UI-08 | `.perf-line` 仍是控制台行（`.is-err` / `.is-cmd` 修饰），文本含 `-Jthreads=50`、`-e`、`Starting standalone test`、GBK 中文、`[env] JAVA_HOME=` | 只改 `.perf-line` 的颜色规则，不改结构与文本 |
| R-UI-09 | `.perf-tab` 元素数恒 0；`.perf-tabs` 不渲染 | 新页签只用 `.tabs[role=tablist] > .tab2`；不碰旧类名 |
| R-UI-10 | 非激活页签条件渲染（不 `hidden` 并存）；`.tabs[role=tablist]` + `.tab2`、`aria-selected`、`aria-controls`、roving `tabIndex` | 维持现状 + 增加方向键 |
| R-UI-11 | `.perf-hist-tbl tbody tr` 存在且首行文本含 `报告\|.jtl\|fake-plan`（M2 后同批改断言）；历史行操作可用 | 运行记录表沿用 `.tbl.perf-hist-tbl`，行含「报告」按钮与脚本名上下文；M2-G 改为先点 `运行记录` 页签再断言（§8 G-UI-05） |
| R-UI-12 | ui-bg-glass 现有断言不变红（modal/entry-card/sidebar/input/search-scope-menu ×2 主题）；新增压测两条 | §6.2；锚点避开环境条透明 `.pnl` |
| R-UI-13 | `ui-glass-opaque-scan` 不靠放宽阈值/扩白名单消红；新扫描单元自证 `min` | §6.2 五处登记；本方案 0 新实底、0 白名单新增 |
| R-UI-14 | `npm run check` 样式门全绿：`build-styles --check`、`check-css-dup`、`check-z-index`、`check-stacking`、`css-cascade-audit`、`css-merge-check`；跑前 `npm run build:styles` | 附录 B 不写 `z-index` / `!important` / 字面色值 / 容器+上下文共现；新选择器唯一或更高特异性 |
| R-UI-15 | 不新增嵌套玻璃 / 多余 z-index | 新块透明或 alpha < 1 弱底；不加 `backdrop-filter`；不新建浮层；Modal 复用 `.modal` |
| R-UI-16 | 状态取值只用契约枚举：`status ∈ success/failed/aborted/interrupted/invalid/running`；`verdict ∈ improved/degraded/flat/mixed/not-comparable/invalid/no-baseline`；`deltas[].verdict ∈ better/worse/flat/na` | §2.3 / §2.4 / §2.6 / §3.2 映射表只做展示层映射，不发明新枚举 |
| R-UI-17 | 保存语义：`saved:false`、`artifacts.* === ''` 时 UI 不得显示已保存按钮 | §2.8：按钮只按非空 artifacts 渲染；空则显示「未保存 / 已清理」说明 |
| R-UI-18 | 脱敏：界面不展示请求/响应体；错误文案只显示 `error.message`（主进程已 `redactText`） | 不新增任何原始日志/请求体展示 |

---

## 6. 毛玻璃验收清单

### 6.1 四象限矩阵（元素 × 普通/玻璃 × 深/浅）

> 「普通」= 移除 `data-bg` 的回退态（需测试夹具强制，运行时 F-UI-01 默认不出现）；「玻璃」= `data-bg='image'` 常驻（先测默认氛围，再用自定义图 `buildResources/icon.png` 或纯白/纯黑极端图复测）。

| 元素 | 深·普通 | 浅·普通 | 深·玻璃 | 浅·玻璃 | 预期 token / 规则 |
|---|---|---|---|---|---|
| 页面底 `.content-area` | `--surface-0` | `--surface-0` | `--glass-canvas`（6%） | `--glass-canvas`（8%） | 既有 07:396 / 01-base |
| 面板 `.pnl`（脚本库 / 运行配置 / 实时控制台 / 本次结果 / 运行记录） | `--surface-2` | `--surface-2` | `--glass-card` 44% + `blur(16px) saturate(1.04)` | `--glass-card` 34% + 同 blur | 07:397-400；自动生效，不补写 |
| 环境条 `.perf-env-strip .perf-fold` | 透明（既有特例） | 透明 | 透明（无 blur） | 透明 | 99-additions:2077-2082 不动；**不是玻璃锚点** |
| 日志 `.perf-log` | `--input-bg` / `--bg-input`（pages.css） | 同左 | `--glass-input-soft`（38%） | `--glass-input-soft`（28%） | 07:594-598；无 blur（`assertLayer(..., {blur:false})`） |
| 命令块 `.perf-cmd` | `--surface-inset` 底 + `--line-subtle` 边 | 同 | `--glass-input-soft` | 同 | 既有 07:594-598 |
| 表格 `.tbl th` | 既有表头底 | 既有 | `--glass-side` + blur | `--glass-side` 32% + blur | 07:478-492；新表格用 `.tbl` 自动吃 |
| 新表格包裹 `.perf-tbl-wrap` | 透明 + 1px `--line` | 同 | 透明 + 1px `--line` | 同 | 无底、alpha 0，不触发扫描 |
| 结论条 `.perf-verdict` | `color-mix(surface-2 55%, transparent)`（在 surface-2 上等于面底） | 同 | 同上，叠在玻璃卡上（alpha 0.55） | 同 | 不写 `--glass-*`；不进玻璃登记；弱语义渐变 alpha ≤ 0.12 |
| 结论 glyph / 状态点 / 判定圆点 | 语义色（装饰） | 语义色 | 同 | 同 | 非文字；R-C4 |
| 序号徽标 `.perf-seq-badge` | `surface-3 70%` 弱底 | 同 | 同 | 同 | alpha < 1；不进玻璃登记 |
| 主按钮 `.btn-primary`（开始运行 / 打开 HTML 报告） | 实底（强调） | 实底 | 实底（白名单） | 实底（白名单） | 既有规则；opaque WHITELIST `btn-primary` |
| 次按钮 `.btn-secondary` / `.tab2` | 既有底 | 既有 | `--glass-control` 50%（hover `--glass-control-hover` 48%） | 40% / 38% | 07:507-511；透明化页签规则在 07:1590-1604 之后覆盖 `.tab2` 为 transparent |
| 幽灵按钮 `.btn-ghost`（导出 / 目录 / 行操作） | 透明 | 透明 | 透明（hover 既有 `--surface-3` 文字对比度不变） | 透明 | 无静态实底 |
| 输入框 / 下拉 | 既有 | 既有 | `--glass-input` 42% + blur(12px) | 32% + blur | 07:498-503；保存开关是 checkbox，被 `:not()` 排除，原生控件 |
| 清理确认 `Modal` | 既有 `.modal` | 既有 | `--glass-modal` 78% + `blur(20px)` | 80% + blur | 07:405-407；复用不新写 |
| 预检横幅（M4）`.dev-banner.is-error/.is-warn/.is-info` | 透明 + 3px 左边条 + `--text-1` | 同 | 同 | 同 | 既有 07:1432-1460；本方案不新增实底 |

**四象限观感目标**：与「网址管理 / 工具箱 / 代码工具」在同一主题下并排截图时，面板/页签/表头/日志的材质一致（同属一套 `--glass-*` 与 blur 档位）；压力测试页不出现比其它页更实或更透的块；底色/浮层没有任何本页专属色。

### 6.2 脚本检查项与登记

**① `scripts/ui-bg-glass-test.js`（既有断言全保留；追加压测 2 层 × 2 主题）**

- 在「网址管理」循环之后加：
  - `navTo(session, '压力测试')`（若该脚本的导航助手按名称点侧栏）；
  - `assertLayer('压测面板', await ev(MEASURE('.perf-page .perf-main .pnl.perf-console', '--glass-card')))`（要有 blur；`blur` 默认 true）；
  - `assertLayer('压测日志区', await ev(MEASURE('.perf-page .perf-log', '--glass-input-soft')), { blur: false })`；
  - 每主题各一次（循环自动 ×2）；不改既有 4 层 + modal 断言。
- 断言口径沿用 `MEASURE`：探针求值 `var(--token)` 的 computed 颜色，要求 `actual === expected` 且 `0 < alpha < 1`。
- **禁止**写 `.perf-page .pnl`：第一个命中是环境条透明折叠面板（F-UI-03），会得到 transparent / blur none。
- 注意该脚本的夹具 `applyBackground` 用 `opacity:0.45, blur:0, dim:0.1`（不是默认值）——它只验 token 相等，不用于对比度结论；对比度走 §6.4 的默认参数夹具。

**② `scripts/ui-glass-opaque-scan.js`（必须登记，五处 + ctx 接线）**

现状：`PAGES` 无压力测试（F-UI-04）→ 该页从未进入扫描视野。登记内容（按脚本文件头「三件配套」口径）：

1. `PAGES` 追加单元：
   ```js
   {
     label: '压力测试 · 运行结果', nav: '压力测试',
     min: { perfPanels: 4, perfLogs: 1 },
     hint: 'perfPanels=0 / perfLogs=0 说明压力测试页没挂载或控制台没渲染；本页默认页签即运行结果，不依赖已跑过任务',
   }
   ```
2. `READY_PRED['压力测试 · 运行结果']`：与当前页签无关的就绪判据——
   `!document.querySelector('.page-skel') && !!document.querySelector('.perf-page') && document.querySelectorAll('.perf-page .pnl').length >= 4 && !!document.querySelector('.perf-page .perf-log')`。
   说明：默认 `run` 页签下已有 环境折叠、脚本库折叠、运行配置折叠、实时控制台 共 4 个 `.pnl`（结果面板要跑完才有，不能作为准入条件，否则死锁）。
3. `APPLIED_PRED['压力测试 · 运行结果']`：`prep` 点「运行结果」页签后，`document.querySelector('.perf-console-head .pnl-title')?.textContent.trim() === '实时控制台'` 且 `.perf-tab` 数为 0（可选自证）；若默认就在该页签，点一次仍成立。
4. `TARGETS` 两条（带 token 的硬锚点，要求 computed backgroundColor 逐字符等于探针求值）：
   - `{ sel: '.perf-page .perf-main .pnl.perf-console', label: '.perf-main .perf-console（压测控制台面板）', token: '--glass-card' }`
   - `{ sel: '.perf-page .perf-log', label: '.perf-log（压测日志区）', token: '--glass-input-soft' }`
   - 同样**不要**选 `.perf-page .pnl`（环境条透明）。
5. `ctx` 接线：在 `buildScanExpr` 的 `ctx`（脚本 ~L698-740 聚合计数的位置）追加
   `perfPanels: document.querySelectorAll('.perf-page .pnl').length, perfLogs: document.querySelectorAll('.perf-page .perf-log').length`；
   `page.min` 循环（~L1743）会按键名检查，无需改循环本身。
- 白名单与阈值：**不放宽 `AREA_MIN` / `ALPHA_OPAQUE`，不新增 WHITELIST 条目**。本方案新块全部 alpha < 1；若实现后扫描报出新实底，应把该块改成 `color-mix(..., transparent)` 或 `--glass-*`，而不是进白名单。既有 `btn-primary`（打开报告）、`btn-danger`（停止运行）已在白名单。
- 变异自证：登记后日志的「扫描 N 个组合」分母增加 2；若要证伪锚点有效，可临时把 `.perf-main .perf-console` 的 `background` 改实底运行，确认扫描 exit 1，再还原（脚本自带 `PM_SCAN_INJECT_CSS` 只做运行时注入，不必改仓库）。

**③ `scripts/check-stacking.js`（不改脚本，新样式必须满足）**

- 判定：同一规则块里同时出现「容器类 class（含 `toolbar/sidebar/panel/card/section/header/rail/shell`）+ `z-index`（含 `var(--z-*)`）+ `backdrop-filter|filter|transform|contain`」→ 失败。
- 本方案新类名（`.perf-verdict*`、`.perf-runhead*`、`.perf-sec*`、`.perf-tbl-wrap`、`.perf-seq-badge`、`.perf-status`、`.perf-chip*`、`.perf-judge`、`.perf-artifacts`、`.perf-note`、`.perf-save-*`、`.perf-progress*`、`.perf-records-*`、`.perf-metric-tbl`、`.perf-label-tbl`、`.perf-save-hint`）不含容器关键词；附录 B 全部规则块 **0 个 `z-index`、0 个 `backdrop-filter|filter|transform|contain`** → 静态通过。
- 不使用 `z-index` 字面量 / `var(--z-*)`：没有新浮层（导出不做下拉菜单、不做 popover）。
- 既有 `.pnl` 的 `backdrop-filter` 来自 07（不在本方案追加块里）；不给 `.perf-console` / `.perf-result` / `.perf-records` / `.perf-verdict` 加任何 blur/transform/z-index。

**④ 其它样式门（`npm run check` 自动跑，不改脚本）**

| 门 | 关注点 | 本方案 |
|---|---|---|
| `build-styles --check` | `99-additions.css` 改动后必须重拼聚合 `redesign.css` | 实现步骤：追加 → `npm run build:styles` → `npm run check` |
| `check-css-dup` | 重复选择器的「完全相同/声明冲突」分类 | 新类名全站唯一；对既有类的覆盖一律加 `.perf-page` 前缀，选择器不同不算重复 |
| `check-z-index` | 禁止裸数字 z-index | 0 个 `z-index` |
| `css-cascade-audit` | 被完全覆盖的死声明 | 不写会被后续规则完全覆盖的声明；`.perf-page .x` 位于末尾，无更晚规则 |
| `css-merge-check` | 合并安全性 | 无新合并模式 |
| `check-doc-facts` / `check-privacy` | 文档事实标记 / 隐私 | 本文不写 `<!-- fact:… -->` 标记、不写本机路径与真实账号 |

**⑤ `ui-quality-gate`（实现交付前，UI 复核执行；两门都跑）**

| 门 | 针对本页要看的检查项 | 预期 / 口径 |
|---|---|---|
| `ui-geometry`（`verify-ui-geometry.mjs` / `test_team_gate(gates:["ui-geometry"])`，至少 1440×900 与 390×844 两档） | `overlap-text`：结论词/原因/基线信息/表格单元格互不重叠；`text-clipped`：`.pnl-body` 与长原因文本不被裁（`overflow-wrap:anywhere`、不设 `max-height`）；`overflow-x`：`.perf-page` 无页面级横向滚动（表格仅在 `.perf-tbl-wrap` 内滚动，滚动容器不算违规）；`off-viewport`：结果头按钮/导出按钮换行后不出视口；`small-tap`：所有新按钮（`btn-sm` ≥ 34px 高）与 checkbox（24×24）≥ 24px；`tiny-text`：新增文字 ≥ 12px（不触发 🟡）；`long-line` / `heading-gap`：`.perf-sec` 上下间距合理（上 16 / 下 8）；`zero-size-text` / `fixed-covers-text`：本页无新 fixed/sticky | 预期全绿；1440 与 390 各跑一次；390 为渲染层视口模拟（F-UI-06）。若报告出现既有全站问题（侧栏/壳层），须区分「本页新增」与「既有」，不得用豁免掩盖新增项 |
| `ui-detect`（`verify-ui-detect.mjs --viewport 1440x900,390x844`；`test_team_gate(gates:["ui-detect"])`） | 对比度（正文 ≥ 4.5）、嵌套卡片、遮字/溢出、被裁菜单、栏不平衡、行宽、AI 味/模板感 | 本方案用 `--text-1` + 透明/弱底 + 无嵌套卡片；离线 / 无网络时退出码 3 = ⚪ **未校验**（不是通过），报告写明「设计门未跑（离线/未装 impeccable）」并排期补跑 |
| 证据留档 | 几何快照 `ui-probe.mjs` 产出 JSON 或 tool 原始输出；截图路径放交付说明 | 原始输出贴交付回执（不是转述） |

### 6.3 豁免说明（原则：不默默删门）

- **几何门**：预期无需 `data-ui-geometry-ignore`。`.perf-log`（固定高 400/240px、`overflow:auto`）是**滚动容器**，不是被裁文本；`.perf-tbl-wrap` 是 `overflow-x:auto` 容器，`overflow-x` 规则只报「不滚动的容器」。若确实有设计上应叠的层，才在元素加 `data-ui-geometry-ignore` 并写明理由（review 可见）；**不得改阈值**。
- **设计门**：预期无需 `--waive`。若 `ui-detect` 对既有 `.perf-stat` 内嵌卡片报 `nested-cards`（既有结构、非本次新增），记录为既有基线项，不纳入本次修复；若出现新增项，优先改代码而不是豁免。任何 `--waive 规则名` 必须写「规则 → 理由 → 谁批的」并保留在输出里。
- **opaque scan**：不新增白名单、不放宽 `AREA_MIN=600` / `ALPHA_OPAQUE=0.999`；`.perf-page .perf-main .pnl.perf-console` 与 `.perf-page .perf-log` 为锚点，环境条透明折叠面板不在锚点内。
- **⚪ 未校验**：无浏览器 / 离线 / Node < 22 时，`ui-quality-gate` 的 ⚪ 必须与 🟢 分开写，并给出补跑计划；不得写成「界面没问题」。

### 6.4 手工走查（四象限）与截图

1. 夹具：`prepareDataDir` 设默认背景参数 `backgroundOpacity 0.32 / backgroundBlur 8 / backgroundDim 0.42`；分别用 `buildResources/icon.png`（浅色/深色各一）与两张极端纯白/纯黑 PNG（只用于极端复核，不进仓库）。
2. 每象限走一遍：普通（移除 `data-bg`）× 深/浅、玻璃（默认氛围 + 自定义图）× 深/浅。每象限截：默认运行结果（空态）、跑完带对比的结果（提升 / 不可比 / 首次 三种数据夹具由假 JMeter 或单测构造）、运行记录、配置区保存开关、解析中（进度条）、omitted 提示。
3. 并排对照其它页（网址管理/工具箱）的 `.pnl`、`.tab2`、`.tbl th`、日志材质：应同档 blur 与同族底色。
4. 热/冷启动各一次（背景图异步就绪的竞态：`data-bg` 在 `bg:get` 之后才写，但当前版本 ambient 常驻，仍建议冷启动各截一次）。
5. 记录：截图路径写进 M2-F / M3-D / M4-E 交付说明；对比度数值以 §1.3 表为口径（默认氛围 / 极端图最差）。

### 6.5 实施顺序与阻断项

1. **先 CSS 骨架**（附录 B）→ `npm run build:styles` → `npm run check`（此时无 markup 也应为绿：新类名未使用不产生扫描项）。
2. M2-F：页签三枚 + 结果面板结构 + 对比条 + 逐指标表 + 分接口表 + 产物区 + 记录页签（`perf:runs`/`baseline-set`/`export`）。同批 M2-G 改 r10（历史断言先点页签；行操作文案）。
3. M3-D：批次消费 + 省略提示 + 解析进度 + omitted 提示；M3-E 加刷屏断言。
4. M4-E：保存开关 + 试跑 + 导出 summary/metrics + 删除/清理 Modal + 环境来源/版本（单行，不撑高 `.perf-env-row`）。
5. 每批改 PerfTest.tsx 后跑：`npm run test:unit`、`npm run typecheck`、`npx tsc -p tsconfig.preflight-main.json`、`node scripts/ui-round10-test.js`、`node scripts/ui-jmxlib-test.js`、`node scripts/ui-bg-glass-test.js`、`node scripts/ui-glass-opaque-scan.js`、`npm run check`。
6. 阻断项（出现即停并回队长）：`perf:runs` 无法提供锁定态且 `runs[0].compare` 也不可靠（G-UI-01）；基线/导出接口与契约不一致；实现发现需要实底块才能读清（应先回到本方案 §1.3 复核，不得自行扩白名单）。

---

## 7. 不做的范围（防扩张）

- **不做新建压测脚本向导 UI**（R-11～R-15、6 步向导、接口目录导入、断言/提取/加签模板、CSV 映射、阶梯压测可视化）：原型里的向导界面只作后续参考，不实现、不入口、不埋菜单。
- 不做 byLabel 基线对齐对比、错误码分布对比、趋势图升级、导入外部 jtl、运行队列、参数统一（M5 / P1）。
- 不做 JMeter GUI 替代编辑器、录制回放、协议扩展、分布式/定时/资源监控。
- 不改 `tokens.css` / `01…08` / `global.css` / `pages.css` / `redesign.css`（聚合）；不改 `JmxLibrary.tsx`、`JtlTab.tsx`、`electron/*`（除非本方案提到的可选只读字段由对应后端任务加）。
- 不新增依赖、不新增字体/图标库、不新增浮层/菜单/popover/z-index；导出不做下拉菜单，用独立按钮。
- 不改既有 `.perf-hist-actions`、`.perf-fold`、`.jmxlib-*`、`.perf-env-row` 的结构；不动 r10 / jmxlib 的其它既有断言。
- 不做 `data-ui-geometry-ignore` 豁免、不放宽 opaque 阈值、不新增白名单——除非出现本方案未预见且经队长批准的刻意实底块。

---

## 8. 待确认与接口缺口（默认取「建议」，不阻断实现）

| 编号 | 问题 | 建议 / 默认 | 影响 | 归属 |
|---|---|---|---|---|
| G-UI-01 | `perf:runs` 出参没有当前锁定基线字段（只有 `runs[].compare.baselineLocked` 的历史快照） | 在 `perf:runs` 的 `data` 里**新增可选字段** `lockedBaselineRunId`、`lockedBaselineSeq`、`lockedBaselineLockedAt`（读 `index.json`；只增不改，向后兼容）。若不采纳：UI 退化用 `runs[0].compare?.baselineLocked` 派生 + 会话内以 `perf:baseline-set` 返回值为准 | 缺字段时「重启后 / 首次进入运行记录」可能显示不出当前锁定基线（直到再跑一次）；不影响功能正确性（后端仍按 index 执行） | M2-D（IPC）+ M2-F |
| G-UI-02 | `jmeter:done` 不带 `artifacts.engineLog/summary/compareMd/metricsCsv` | UI 在 `onDone`（非 trial）后调用一次 `perf:runs({jmxPath,outDir})`，按 `done.runId` 取完整 `RunRecord`；取不到时降级用 `done` 字段并在产物区显示「产物列表不完整」提示 | 多一次本地 IPC（毫秒级，只读 run.json）；无契约变更 | M2-F |
| G-UI-03 | `no-baseline` 的快照 `verdictLabel` 是「无基线」，而原型/任务要求有「首次」状态 | 结论词显示「首次运行」（仅 `verdict === 'no-baseline'` 且 `baselineRunId === null`）；其它用 `verdictLabel`。若要求严格照 `verdictLabel`，只改 §2.4 表中一个词 | 纯文案；不影响任何断言（UI 展示层） | 队长 / 产品一句话确认 |
| G-UI-04 | 是否允许结论徽标做实底（更醒目） | 不允许：实底会进 opaque 白名单、且浅色 `--warn` 实底 + 白字只有 4.50 压线，不稳健；统一用「透明/弱底 + 3px 左边条 + `--text-1` 大字」 | 若坚持实底徽标，需新增白名单条目并重新做对比度论证 | 本方案已裁定 |
| G-UI-05 | r10 里「历史行含 报告/.jtl/fake-plan」「带配置 / .jtl 按钮」等断言 | M2-G 与 M2-F 同批更新：先点「运行记录」页签；行操作收敛为 `设为基线 / 导出 / 报告 / 目录`（M4 加 删除）；「带配置 / .jtl」不再在行内保留（对应能力由结果页产物区 / 左侧表单覆盖）。若必须保留「带配置」，作为次要按钮保留并告知 | 不改 r10 会导致 M2-F 合入后必红（既有断言与新的三页签信息架构冲突） | M2-G / 队长 |
| G-UI-06 | `.perf-page :where(button,a,input,summary,[tabindex]):focus-visible { outline-color: var(--text-1) }` 会改变本页所有既有控件的焦点环颜色（只改本页，不改全局） | 采纳：`--accent-line` 0.34 alpha 的焦点环在玻璃/浅色下辨识弱；`--text-1` 两主题 ≥ 4.5。若视觉不接受，可只作用于新控件（`.perf-verdict, .perf-save-opt, .perf-tbl-wrap, .perf-records-tbl button, .perf-runhead-actions button`） | 纯视觉；不影响 r10 | 实现 / 队长 |
| G-UI-07 | 导出、打开目录的 toast 文案与既有 `useToast` 位置是否一致 | 沿用既有 `addToast(text, 'success' 或 'error')`；成功路径用 `…` 截断到约 80 字符，完整路径放 `title`（toast 无 title 时可只显示文件名） | 纯交互细节 | 实现 |

---

## 附录 A · 新增类名登记表（实现可微调，但需在本表与扫描脚本同步）

| 类名 | 角色 | 背景 / 颜色 | 是否进玻璃登记 |
|---|---|---|---|
| `.perf-runhead` / `.perf-runhead-main` / `.perf-runhead-title` / `.perf-runhead-sub` / `.perf-runhead-actions` | 结果头布局 | 无底；`--text-1` | 否（在 `.pnl` 内） |
| `.perf-seq-badge` | 序号徽标（结果头 / 记录行） | `color-mix(--surface-3 70%, transparent)` + `--line` 边 | 否（alpha 0.70） |
| `.perf-status` + `.is-ok/.is-bad/.is-warn/.is-muted` | 运行状态词 + 6px 点 | 无底；点取语义色 | 否 |
| `.perf-verdict` + `.is-ok/.is-bad/.is-warn/.is-muted` | 结论条 / 试跑结果 | `color-mix(--surface-2 55%, transparent)`；3px 左边条语义色；可选 alpha ≤ 0.12 渐变 | 否（弱底非玻璃） |
| `.perf-verdict-glyph` / `-main` / `-word` / `-reason` / `-side` / `-base` | 结论条内部 | 文字 `--text-1`；glyph 语义色（装饰） | 否 |
| `.perf-chips` / `.perf-chip`（`.is-warn`） | 可比性 / 告警 chips | `color-mix(--surface-3 55%, transparent)`；warn 弱底 | 否 |
| `.perf-sec` / `.perf-sec-note` | 页内小标题 | 无底；`--text-1` | 否 |
| `.perf-tbl-wrap` | 表格横向滚动包裹（`role=region tabindex=0`） | 透明 + 1px `--line` | 否 |
| `.perf-metric-tbl` / `.perf-label-tbl` / `.perf-records-tbl` | 表格修饰（与 `.tbl` 同用） | 继承 `.tbl`；th/td 提为 `--text-1` | 否（`.tbl th` 玻璃由 07 覆盖） |
| `.perf-judge` + `.is-ok/.is-bad/.is-warn` | 判定 / 结论小标签 | 6px 圆点语义色；文字 `--text-1` | 否 |
| `.perf-artifacts` | 产物按钮组 | 无底 | 否 |
| `.perf-note` / `.perf-save-hint` | 说明 / 提示（12.5px / 12px） | 无底；`--text-1` | 否 |
| `.perf-progress` / `.perf-progress-track` / `.perf-progress-fill` / `.perf-progress-text` | 解析进度 | 槽 `color-mix(--text-2 24%, transparent)`；填充 `color-mix(--accent 80%, transparent)`；文字 `--text-1` | 否（alpha < 1；**不要**叫 `progress-fill` 走白名单，也不要用实底） |
| `.perf-save-row` / `.perf-save-opt` / `.perf-save-desc` | 保存开关行 | 无底；原生 checkbox；`--text-1` | 否（checkbox 被 07 排除） |
| `.perf-records-ctx` | 记录页上下文条 | 无底；`--text-1` | 否 |
| `.perf-col-md` | ≤720px 隐藏的历史 md 列（时间/负载/P90） | — | 否 |

既有类只做作用域内文字修正，不改结构：`.perf-form`（新增保存行）、`.perf-console-head` / `.perf-console-tools` / `.perf-console-hint` / `.perf-console-body`、`.perf-log` / `.perf-line`、`.perf-stats` / `.perf-stat`、`.perf-hist-tbl` / `.perf-hist-actions`、`.tabs` / `.tab2`、`.btn*`、`.pnl*`、`.dev-banner*`、`.modal*`、`.pg-head / .pg-tools`。

## 附录 B · 建议 CSS（追加到 `src/styles/redesign/99-additions.css` 末尾）

> 这是给实现的**参考实现**，不是本任务改代码；落地时可微调数值，但必须保持：只在末尾追加、0 字面色值、0 `!important`、0 `z-index`、0 `backdrop-filter|filter|transform|contain`、文字 `--text-1`、alpha < 1 的弱底。落地后跑 `npm run build:styles` 与 `npm run check`。

```css
/* ============================================================================
 * 2026-12-29 M2-F / M3-D / M4-E：压力测试 · 运行中心
 * 为什么追加在末尾：AGENTS.md「新增/修复样式一律写 99-additions.css 末尾」，不靠改前面片段猜优先级。
 * 约束：0 硬编码色值 / 0 优先级声明 / 0 层级声明 / 0 新建层叠上下文的属性；不新增 token。
 * 文字一律 --text-1（玻璃下语义色小字实测 1.38~4.36 < 4.5，见 docs/方案-压力测试运行页-UI-v2.md §1.3）；
 * 语义色只做 3px 左边条 / 装饰 glyph / 6px 圆点 / alpha <= 0.12 弱底。弱底不写 --glass-*（普通模式会透底）。
 * ========================================================================== */

/* ---- 1) 结果头 ---- */
.perf-page .perf-runhead { display: flex; align-items: flex-start; flex-wrap: wrap; gap: var(--sp-2) var(--sp-3); margin-bottom: var(--sp-3); }
.perf-page .perf-runhead-main { flex: 1 1 220px; min-width: 0; }
.perf-page .perf-runhead-title { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sp-2); font-size: var(--fs-md); font-weight: 600; line-height: var(--lh-tight); color: var(--text-1); }
.perf-page .perf-runhead-sub { margin-top: 2px; font-size: var(--fs-sm); line-height: var(--lh-normal); color: var(--text-1); overflow-wrap: anywhere; }
.perf-page .perf-runhead-actions { display: flex; flex-wrap: wrap; gap: var(--sp-2); margin-left: auto; }
.perf-page .perf-seq-badge {
  flex: none; display: inline-flex; align-items: center; white-space: nowrap;
  padding: 4px 8px; border: 1px solid var(--line); border-radius: var(--r-sm);
  background-color: color-mix(in srgb, var(--surface-3) 70%, transparent);
  color: var(--text-1); font-family: var(--font-code); font-size: var(--fs-sm); font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.perf-page .perf-status { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; font-weight: 500; color: var(--text-1); }
.perf-page .perf-status::before { content: ''; flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--text-2); }
.perf-page .perf-status.is-ok::before { background: var(--ok); }
.perf-page .perf-status.is-bad::before { background: var(--bad); }
.perf-page .perf-status.is-warn::before { background: var(--warn); }
.perf-page .perf-status.is-muted::before { background: var(--text-2); }

/* ---- 2) 结论条（不写 --glass-*；弱底 alpha 0.55） ---- */
.perf-page .perf-verdict {
  display: flex; align-items: flex-start; flex-wrap: wrap; gap: var(--sp-2) var(--sp-3);
  margin: 0 0 var(--sp-3); padding: 10px 12px;
  border: 1px solid var(--line); border-left: 3px solid var(--line-strong); border-radius: var(--r-md);
  background-color: color-mix(in srgb, var(--surface-2) 55%, transparent);
  color: var(--text-1);
}
.perf-page .perf-verdict.is-ok { border-left-color: var(--ok); background-image: linear-gradient(90deg, color-mix(in srgb, var(--ok) 12%, transparent), transparent 60%); }
.perf-page .perf-verdict.is-bad { border-left-color: var(--bad); background-image: linear-gradient(90deg, color-mix(in srgb, var(--bad) 10%, transparent), transparent 60%); }
.perf-page .perf-verdict.is-warn { border-left-color: var(--warn); background-image: linear-gradient(90deg, color-mix(in srgb, var(--warn) 10%, transparent), transparent 60%); }
.perf-page .perf-verdict.is-muted { border-left-color: var(--line-strong); }
.perf-page .perf-verdict-glyph { flex: none; min-width: 22px; text-align: center; font-size: var(--fs-xl); font-weight: 700; line-height: var(--lh-tight); color: var(--text-2); }
.perf-page .perf-verdict.is-ok .perf-verdict-glyph { color: var(--ok); }
.perf-page .perf-verdict.is-bad .perf-verdict-glyph { color: var(--bad); }
.perf-page .perf-verdict.is-warn .perf-verdict-glyph { color: var(--warn); }
.perf-page .perf-verdict-main { flex: 1 1 220px; min-width: 0; }
.perf-page .perf-verdict-word { display: block; font-size: var(--fs-xl); font-weight: 700; line-height: var(--lh-tight); color: var(--text-1); }
.perf-page .perf-verdict-reason { margin: 4px 0 0; font-size: var(--fs-sm); line-height: var(--lh-normal); color: var(--text-1); overflow-wrap: anywhere; }
.perf-page .perf-verdict-side { flex: 0 1 auto; display: flex; flex-direction: column; align-items: flex-end; gap: 4px; margin-left: auto; font-size: var(--fs-sm); color: var(--text-1); min-width: 0; }
.perf-page .perf-verdict-base { overflow-wrap: anywhere; }

/* ---- 3) chips / 小标题 / 说明 ---- */
.perf-page .perf-chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 var(--sp-3); }
.perf-page .perf-chip {
  display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 7px;
  border: 1px solid var(--line); background-color: color-mix(in srgb, var(--surface-3) 55%, transparent);
  color: var(--text-1); font-size: 12px; line-height: 1.5;
}
.perf-page .perf-chip.is-warn { border-color: color-mix(in srgb, var(--warn) 55%, var(--line)); background-color: color-mix(in srgb, var(--warn) 10%, transparent); }
.perf-page .perf-sec { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 10px; margin: var(--sp-4) 0 var(--sp-2); font-size: var(--fs-sm); font-weight: 600; line-height: var(--lh-tight); color: var(--text-1); }
.perf-page .perf-sec-note { font-size: 12px; font-weight: 400; color: var(--text-1); }
.perf-page .perf-note { margin: 0 0 var(--sp-2); font-size: var(--fs-sm); line-height: var(--lh-normal); color: var(--text-1); overflow-wrap: anywhere; }
.perf-page .perf-save-hint { font-size: 12px; margin: 0; }
.perf-page .perf-note.is-warn { border-left: 3px solid var(--warn); padding-left: 8px; }

/* ---- 4) 表格 ---- */
.perf-page .perf-tbl-wrap { width: 100%; overflow-x: auto; margin: 0 0 var(--sp-3); border: 1px solid var(--line); border-radius: var(--r-md); }
.perf-page .perf-tbl-wrap:focus-visible { outline: 2px solid var(--text-1); outline-offset: 2px; }
.perf-page .tbl th { color: var(--text-1); font-weight: 600; }
.perf-page .tbl td { color: var(--text-1); }
.perf-page .perf-metric-tbl .num, .perf-page .perf-label-tbl .num, .perf-page .perf-records-tbl .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.perf-page .perf-label-tbl td:first-child { white-space: normal; overflow-wrap: anywhere; }
.perf-page .perf-judge { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; font-size: var(--fs-sm); font-weight: 600; color: var(--text-1); }
.perf-page .perf-judge::before { content: ''; flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--text-2); }
.perf-page .perf-judge.is-ok::before { background: var(--ok); }
.perf-page .perf-judge.is-bad::before { background: var(--bad); }
.perf-page .perf-judge.is-warn::before { background: var(--warn); }
.perf-page .perf-harm { display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--bad); margin-right: 4px; vertical-align: middle; }
.perf-page .perf-records-tbl tbody tr.is-baseline { background-color: color-mix(in srgb, var(--surface-3) 45%, transparent); }
.perf-page .perf-hist-actions { flex-wrap: wrap; }

/* ---- 5) 产物 / 进度 / 保存开关 ---- */
.perf-page .perf-artifacts { display: flex; flex-wrap: wrap; gap: var(--sp-2); }
.perf-page .perf-progress { display: flex; flex-direction: column; gap: 4px; margin: var(--sp-3) 0; }
.perf-page .perf-console-body > .perf-progress { margin: 0; padding: var(--sp-2) var(--sp-3) 0; }
.perf-page .perf-progress-track { height: 6px; border-radius: 999px; overflow: hidden; background-color: color-mix(in srgb, var(--text-2) 24%, transparent); }
.perf-page .perf-progress-fill { height: 100%; border-radius: inherit; background-color: color-mix(in srgb, var(--accent) 80%, transparent); transition: width var(--dur-1) var(--ease); }
.perf-page .perf-progress-text { font-size: var(--fs-sm); color: var(--text-1); font-variant-numeric: tabular-nums; }
.perf-page .perf-save-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-2) var(--sp-4); }
.perf-page .perf-save-opt { display: inline-flex; align-items: center; gap: var(--sp-2); min-height: 32px; font-size: var(--fs-sm); color: var(--text-1); cursor: pointer; }
.perf-page .perf-save-opt input[type='checkbox'] { inline-size: 24px; block-size: 24px; margin: 0; flex: none; accent-color: var(--accent); cursor: pointer; }

/* ---- 6) 记录页上下文 ---- */
.perf-page .perf-records-ctx { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-bottom: var(--sp-2); font-size: var(--fs-sm); color: var(--text-1); overflow-wrap: anywhere; }
.perf-page .perf-records-ctx code { font-family: var(--font-code); color: var(--text-1); }

/* ---- 7) 既有压力测试元素在本页的对比度修正（只加 .perf-page 前缀，不改结构） ---- */
.perf-page .perf-log { color: var(--text-1); }
.perf-page .perf-line.is-err { color: var(--text-1); border-left: 2px solid var(--bad); padding-left: 6px; }
.perf-page .perf-line.is-cmd { color: var(--text-1); font-weight: 600; }
.perf-page .perf-console-hint { font-size: 12px; color: var(--text-1); }
.perf-page .perf-stat span { font-size: 12px; color: var(--text-1); }

/* ---- 8) 焦点环：本页可见焦点用 --text-1（--accent-line 0.34 alpha 在玻璃/浅色下辨识弱） ---- */
.perf-page :where(button, a, input, summary, [tabindex]):focus-visible { outline: 2px solid var(--text-1); outline-offset: 2px; }

/* ---- 9) 断点 ---- */
@media (max-width: 720px) {
  .perf-page .perf-col-md { display: none; }
  .perf-page .perf-verdict-side { margin-left: 0; align-items: flex-start; }
  .perf-page .perf-runhead-actions { margin-left: 0; }
  .perf-page .perf-console-head { flex-wrap: wrap; }
  .perf-page .perf-console-tools { flex-wrap: wrap; }
  .perf-page .perf-hist-actions { justify-content: flex-start; }
}
@media (max-width: 480px) {
  .perf-page .perf-metric-tbl th, .perf-page .perf-metric-tbl td,
  .perf-page .perf-label-tbl th, .perf-page .perf-label-tbl td,
  .perf-page .perf-records-tbl th, .perf-page .perf-records-tbl td { padding: 6px; }
  .perf-page .perf-log { height: 240px; }
  .perf-page .perf-runhead-actions > .btn, .perf-page .perf-artifacts > .btn { flex: 0 1 auto; }
}
@media (prefers-reduced-motion: reduce) {
  .perf-page .perf-progress-fill { transition: none; }
}
```

**落地注意**

- `.perf-page .perf-tbl-wrap` 不要设 `background`（透明才不触发 opaque 扫描）；`border` 是 1px，不计面积。
- `.perf-page .perf-progress-fill` 不要改成实底 `var(--accent)`（在深色玻璃上有 >600px² 实底风险），保持 `color-mix(..., 80%, transparent)`。
- `.perf-page .perf-verdict` 的 `background-image` 渐变是装饰（alpha ≤ 0.12）；若 `css-cascade-audit` 对某条 `background-image` 判死声明，可按 same 口径合并到 `background` 简写（实现自定，但不得引入字面色值）。
- `.perf-page .tbl td { color: var(--text-1) }` 会覆盖既有 `.perf-hist-tbl .is-bad { color: var(--bad) }` 的语义色小字（本意）：新表不再用 `.is-bad` 写数字；若旧组件仍带该类，结果是数字变 `--text-1`，更符合 AA。
- `.perf-page :where(...):focus-visible` 的 `:where()` 特异性为 0，整体 (0,1,0)，与全局 `:where(...):focus-visible` 相同，靠后加载生效（G-UI-06）。

## 附录 C · 交付核对清单（实现 / QA 逐条勾）

**结构（M2-F）**

- [ ] `PERF_TABS` 三枚、顺序 `run/records/jtl`、默认 `run`；`.tabs > .tab2`；`.perf-tab` 元素 0。
- [ ] 运行结果页签内：`.perf-console` 首块，标题文案「实时控制台」；`.perf-result` 存在且有 `.perf-runhead / .perf-verdict / .perf-chips / .perf-stats / .perf-metric-tbl / .perf-label-tbl / .perf-artifacts`（按状态条件渲染）。
- [ ] 运行结果页签内不再有「运行历史」面板；运行记录页签有 `.tbl.perf-hist-tbl` 表，表头列齐全、可空态。
- [ ] 结论条 7+1 种状态都有对应渲染夹具（improved / degraded / flat / mixed / not-comparable / invalid / no-baseline / compare=null）。
- [ ] 逐指标表 11 行顺序 = 契约 `deltas[].metric` 顺序；`na` / null 显示 `—`；错误率用 `deltaPp` 写 `pp`。
- [ ] 分接口表只用本次 `metrics.byLabel`；`truncated` 有提示；无基线对齐列（M5 不做）。
- [ ] 产物区只按非空 `artifacts.*` 渲染按钮；`saved:false` 显示「未保存/已清理」说明。
- [ ] 导出三按钮接 `perf:export`（compare/summary/metrics），禁用条件与 toast 正确，导出后刷新 runs。
- [ ] 记录页 `设为基线/取消锁定` 接 `perf:baseline-set`；失败回滚状态；锁定态显示与刷新正确（G-UI-01 建议字段或退化派生）。
- [ ] 记录页行操作：`设为基线/取消锁定`、`导出`、`报告`、`目录`；M4 加 `删除` + 面板 `清理`（Modal 二次确认 + `perf:prune`/`perf:run-delete`）。

**交互（M3-D / M4-E）**

- [ ] `jmeter:output` 批次信封消费：`lines` ≤ 4000 环形、`omittedTotal` 累加；提示文本三态正确；无新控件。
- [ ] `jmeter:progress` 驱动 `.perf-progress`：`role=progressbar`、`aria-valuetext`、节流刷新、runId 校验、done 后卸载。
- [ ] `metrics.omitted` → `.dev-banner.is-warn` 文案（bytes/rows/unparsable）与 HTML 报告引导；结果面板不渲染数字。
- [ ] 保存开关：`jmeter:defaults` 读取、`jmeter:remember` 持久化判错回滚、运行中禁用、两开关都关的提示、传入 `jmeter:run`。
- [ ] 试跑 `1×1`：禁用条件与 title、`trial` 调用参数、不写 result/perf:runs、banner 四态、`firstFailure` 展示、清空时机。
- [ ] 页签方向键 / Home / End；焦点环 `--text-1`；`.perf-verdict` `role=status`；表格滚动区 `role=region tabindex=0`。
- [ ] 390/320 规则生效：页面级无横向滚动；历史表 md 列隐藏；按钮换行；日志 240px。

**契约与门**

- [ ] r10 当前 24 条基线先跑留档；本批改后 ≥ 24 条全绿（M2-G 同步改历史页签/行操作断言）。
- [ ] `ui-jmxlib-test.js` 全绿（`.perf-tab` 0、env 行 <44px、`.jmxlib-*` 不动、无未捕获异常）。
- [ ] `ui-bg-glass-test.js` 旧断言全绿 + 新增压测 2 条 ×2 主题（锚点 `.perf-main .pnl.perf-console`、`.perf-log`）。
- [ ] `ui-glass-opaque-scan.js` 登记五处后扫描组合数增加；压力测试单元零违规；WHITELIST/阈值未改。
- [ ] `check-stacking.js`、`check-z-index.js`、`check-css-dup.js`、`css-cascade-audit.js`、`css-merge-check.js`、`build-styles --check` 全绿（先 `npm run build:styles`）。
- [ ] `ui-geometry` 在 1440×900 与 390×844 两档原始输出：🔴 清零；🟡 逐条说明；⚪ 写明原因与补跑计划。
- [ ] `ui-detect` 原始输出或明确 ⚪（离线/未装）；无未记录豁免。
- [ ] 四象限截图（普通/玻璃 × 深/浅）与默认氛围、极端图对比度复核记录归档到交付说明。
- [ ] 未改 `tokens.css` / `01…08` / `global.css` / `pages.css` / `jtl` 页 / `JmxLibrary` / 依赖；未做向导 UI。

---

*完。本文只含方案与建议样式，未改任何代码文件；实现落点见 §6.5 与附录 C。*
