# ui-geometry 豁免登记表 · 压力测试运行中心 v2（M2-F t20 + M4-E t28）

- 适用对象（两批真机快照，均为 gitignore 证据目录）：
  - `scripts/.tmp-shots/m2f/geometry-<theme>-<bg>-<viewport>-<face>.json` 16 份（t20：dark/light × normal/image × 1440x900/390x844 × result/records；采集脚本 `scripts/.tmp-shots/m2f/perf-quadrant-probe.cjs`）。
  - `scripts/.tmp-shots/m4e/geometry-<theme>-<bgstate>-<viewport>-<face>.json` 16 份（t28 M4-E **真实态**四象限：dark/light × ambient（无自定义图，氛围渐变，data-bg=image 常驻）/ image（自定义背景图，data-bg=image）× 1440x900/390x844 × result/records；采集脚本 `scripts/.tmp-shots/m2f/m4e-quadrant-probe.cjs`）。
- 判据来源：`verify-ui-geometry.mjs --waive scripts/ui-geometry-waiver-perf-v2.md <快照...>`（未改任何阈值 / 判据；豁免只按本表逐条扣减）。
- 批准人：队长（t20 repair 任务书 + t28 M4-E 任务书明文要求：既有假阳性按 ui-quality-gate 豁免流程登记进本表，新增块真缺陷改代码）。
- 口径：本表只登记**既有壳层/全站样式/既有压测页重排遗留**与**标准 sr-only 可访问写法**。M4-E 新增块（保存开关 `.perf-save-*`、预检区 `.perf-precheck`+既有 `.dev-banner`、试跑 `.perf-trial-result`+既有 `.perf-verdict`、删除/清理 `.modal`+既有 `.text-sm`、记录行新增导出/删除按钮）**没有登记任何新的布局缺陷**；表格与 flex-wrap 容器在 390 档的右沿超出属既有 F-UI-06 min-width 口径（W-02）。M4-E 未新增 CSS 规则（全部复用既有 `.dev-banner/.perf-verdict/.perf-save-*/.modal/.text-sm` 等），`npm run check`（含 check-doc-facts 4,060 规则 / 3,733 选择器）exit 0。

| id | rule | selector | view | max | reason |
|---|---|---|---|---|---|
| W-01 | fixed-covers-text | div.app-bg | | 1528 | 既有全站背景层（非 M2-F/M4-E 引入）：`.app-bg` 是 fixed 全屏压暗/氛围/背景图层，层级在内容之后；几何门按矩形相交判「fixed 盖住文字」，不识别层序，属判据对背景层的已知假阳性。两批 32 份快照合计 1528 条（m2f 744 + m4e 784；均为同一 `.app-bg`）。批准人：队长。 |
| W-02 | off-viewport | | 390x844 | 288 | 既有全站口径 F-UI-06：`.app-layout { min-width: 640px }`（global.css）＋主窗口 minWidth 900，390×844 是渲染层断点验收而非真实窗口尺寸；390 档整页按 640 宽布局，右栏内容右沿超出 390 视口 → 覆盖按钮/表格/徽标/记录行操作（含 M4-E 新增的 导出摘要/导出指标/删除 按钮）等。两批 32 份合计 288 条（m2f 144 + m4e 144），全部属同一口径。M4-E 新增块的 390 规则（≤480 表格 padding 6px、记录表 md 列隐藏、按钮 flex-wrap、日志 240px）已生效。批准人：队长。 |
| W-03 | small-tap | a.skip-link | | 32 | 既有全站 skip-link（sr-only，1×1px，键盘聚焦时才可见）；隐藏态尺寸不反映命中区，属既有可访问性写法。32 份快照各 1 条 = 32。批准人：队长。 |
| W-04 | overflow-x | a.skip-link | | 32 | 同 W-03：skip-link 为 sr-only 1px 裁剪（scrollWidth > clientWidth 1，overflow hidden），既有全站写法。批准人：队长。 |
| W-05 | small-tap | sidebar-nav-tab | | 64 | 既有左侧栏折叠态分类页签（`button#sidebar-nav-tab-0..3`，窄命中区），既有壳层组件，不在 M2-F/M4-E 改动面。两批合计 64 条（每批 4 按钮 × 8 份含侧栏折叠态）。批准人：队长。 |
| W-06 | overflow-x | sidebar-nav-tab | | 64 | 同 W-05：折叠态页签内文字溢出裁剪，既有壳层样式。批准人：队长。 |
| W-09 | overflow-x | span.sr-only | | 16 | 既有侧栏系统图标内的 sr-only 文本（1px 裁剪），标准读屏写法。两批各 8 = 16。批准人：队长。 |
| W-07 | small-tap | nav-item.system-icon | | 16 | 既有侧栏系统入口（图标导航项，窄命中区），既有壳层。批准人：队长。 |
| W-08 | overflow-x | nav-item.system-icon | | 16 | 同 W-07：既有侧栏系统入口的溢出裁剪。批准人：队长。 |
| W-10 | small-tap | perf-fold-head | | 32 | 既有压测页重排遗留：`.perf-env-strip .perf-fold .pnl-head { min-height:0; padding:0 2px }` 使折叠标题行高 20px（整行仍可点，role=button）；非 M2-F/M4-E 新增块，且 jmxlib 回归对 `.perf-env-row` 有单行几何断言 → 登记不改。两批各 16 = 32。批准人：队长。 |
| W-11 | small-tap | perf-mode-item | | 32 | 既有压测页「输出类型」两个原生 radio（14×14，label 整行可点、热区由 label 承载）；r10 断言 `.perf-mode-item === 2` 不可动，既有写法登记。两批各 16 = 32。批准人：队长。 |
| W-12 | small-tap | pg-tools | 390x844 | 8 | 390 档 min-width 640（F-UI-06）导致页头按钮被视口右边界裁剪（t20 快照可见命中区 9×34）；1440 档按钮命中区正常（34px 高）。M4-E 快照中因页头新增「试跑 1×1」按钮后 flex 排布变化未再触发该项（hit 0），保留上限以覆盖 t20 的 16 份快照。批准人：队长。 |
| W-13 | overflow-x | perf-env-value | | 43 | 既有环境条 `.perf-env-value` 设计为单行省略号（max-width 360 / overflow hidden / title 给全路径）；M4-E 按 AC-24 在 JMeter 行加了「当前使用：<路径>（来源：手动/自动）· JMeter <版本>」、Java 行加了「Java major · 来源」，文字更长 → scrollWidth > clientWidth 仍是省略号截断的预期结果（非视觉溢出、单行不换行，jmxlib `.perf-env-row` h=34 仍通过）。两批合计 15 + 28 = 43。既有组件，非新增缺陷。批准人：队长。 |
| W-14 | overflow-x | caption.sr-only | | 16 | 运行记录表的 `<caption className="sr-only">`（读屏可访问名称，1px 裁剪标准写法）；不是视觉溢出，与 W-03/W-04/W-09 的 sr-only 同口径。table 的可见布局/无横向溢出不受影响。两批各 8 = 16。批准人：队长。 |

## 三数（原始 🔴 → 按表扣除 → 剩余）

- **M2-F 快照集（m2f 16 份）**：原始 🔴 1071 → 按表扣除 1071 → 剩余 0（放行）。输出：`scripts/.tmp-shots/m2f/ui-geometry-waived-16.json` / `.txt`。
- **M4-E 快照集（m4e 16 份，真实态四象限）**：原始 🔴 1116 → 按表扣除 1116 → 剩余 0（放行）。输出：`scripts/.tmp-shots/m4e/m4e-geometry-waived.json` / `.txt`（未豁免原始：`m4e-geometry-raw.json` / `.txt`，exit 1）。
- **两批合并 32 份**：原始 🔴 2187 → 按表扣除 2187 → 剩余 0（放行）。输出：`scripts/.tmp-shots/m2f/ui-geometry-waived-all32.json` / `.txt`。
- M4-E 原始红分布：fixed-covers-text `.app-bg` 784；off-viewport(390) 144；small-tap 88 = skip-link 16 + sidebar-nav-tab 32 + nav-item.system-icon 8 + perf-fold-head 16 + perf-mode-item 16；overflow-x 100 = skip-link 16 + sidebar-nav-tab 32 + span.sr-only 8 + nav-item.system-icon 8 + perf-env-value 28 + caption.sr-only 8。合计 1116。
- M2-F 原始红分布见上一版：fixed-covers-text `.app-bg` 744；off-viewport(390) 144；small-tap 96（含 pg-tools@390 8）；overflow-x 87（perf-env-value 15）。合计 1071。
- 逐项上限 = 两批命中数之和（W-01 744+784=1528；W-02 144+144=288；W-03/04 16+16=32；W-05/06 32+32=64；W-07/08/09 8+8=16；W-10/11 16+16=32；W-12 8+0=8；W-13 15+28=43；W-14 8+8=16；合计 2187）。

## 🟡 未豁免、保留说明（不阻塞 exit 0）

- tiny-text：几乎全部来自既有组件字号体系（`.field-label` 11.5 / `.perf-fold-meta` 10.5 / `.perf-adv-sub` 11 / `.perf-cmd-label` 10.5 / `.perf-cmd-text` 11 / `.perf-tip` 11.5 / `.perf-line` 11.5 / `.perf-env-value` 11.5）；M2-F/M4-E 新增块里除复用的 `.pnl-meta`（既有组件类 11.5px）外均为 ≥12px（新表 th/td 12.5px）。M2-F 集 197 黄项 / M4-E 集 198 黄项，不逐条豁免（不阻塞）。
- long-line：判定规则说明行 `p.perf-note` 与「分接口（本次）」`div.perf-sec` 单行约 117 字符（12.5px）；说明性一行文案、可读，不做省略（省略会丢判定口径）。
- 本表不改任何判据阈值（overlapRatio 0.3 / minOverlapArea 16 / tinyTextPx 12 / tapPx 24 / longLineChars 90 均未动），不新增 `data-ui-geometry-ignore`。

## ui-detect 豁免说明（impeccable 4.11.0，真实渲染页的静态 HTML 快照；批准人：队长）

- 目标：真实 Electron 渲染 DOM 克隆 + 内联全部 `document.styleSheets` CSS 生成的静态页（不是 geometry JSON）。M2-F 批次：`scripts/.tmp-shots/m2f/detect-perf-{result,records}.html`；M4-E 批次：`scripts/.tmp-shots/m4e/detect-{ambient,image}-{result,records}.html`（ambient=无自定义图氛围态、image=自定义背景图态）。
- 执行：`verify-ui-detect.mjs <html> --viewport 1440x900|390x844 --timeout 180000`（原始）与附加 `--waive cramped-padding,undersized-ui-text,tiny-text`（登记后）。
- **M2-F 原始**：result@1440x900 🔴 8 · 🟡 0；result@390x844 🔴 8 · 🟡 0；records@1440x900 🔴 7 · 🟡 0；records@390x844 🔴 7 · 🟡 0（`m2f/detect-*.txt`）。登记后均 exit 0 `🔴 0 · 🟡 8/8/7/7`（`m2f/detect-*-waived.txt`）。
- **M4-E 原始**：ambient-result@1440x900 🔴 8 · 🟡 0；@390x844 🔴 8 · 🟡 0；ambient-records@1440x900 🔴 7 · 🟡 0；@390x844 🔴 7 · 🟡 0；image-result@1440x900 🔴 8 · 🟡 0；@390x844 🔴 8 · 🟡 0；image-records@1440x900 🔴 7 · 🟡 0；@390x844 🔴 7 · 🟡 0（`m4e/detect-*.txt`，exit 1）。规则与 M2-F 完全一致：undersized-ui-text×4（既有 `.perf-fold-meta` 10.5px「已就绪/已选脚本/— 线程 · — 循环」与 `.perf-cmd-label` 10.5px「执行命令」）、tiny-text×2（既有 11.5px 正文）、cramped-padding×2(result)/×1(records)（`.perf-tbl-wrap` 贴边——方案附录 B 参考样式，内边距由 `.tbl th/td` 承担）。**M4-E 未新增任何规则类**。登记后 8 次均 exit 0 `🔴 0 · 🟡 8/8/7/7`（`m4e/detect-*-waived.txt`，汇总 `m4e/detect-summary.txt`）；原始 JSON `m4e/impeccable-raw-ambient-result-1440x900.json`。
- 未离线：`npx --yes impeccable@4.11.0` 可拉取并完成扫描（不是 ⚪ 未校验，也没有在几何 JSON 上跑 ui-detect 充数）。
