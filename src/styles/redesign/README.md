# src/styles/redesign/ —— redesign.css 的片段源

`src/styles/redesign.css` 由这里的片段按 `scripts/build-styles.js` 的 `ORDER` 顺序拼接生成
（**别直接改聚合文件，会被重拼覆盖**）。既有门禁脚本仍读聚合文件，口径不变。

| 顺序 | 片段 | 原 redesign.css 行段 | 主题 |
|---|---|---|---|
| 1 | `01-base.css` | 1–1448 | 基础排版、侧栏、页面骨架、面板、工具栏、表格、卡片、按钮、输入、弹层、密度 |
| 2 | `02-controls-and-matrix.css` | 1449–2802 | 控件对齐修复、环境矩阵 v3、笔记图片条、标签栏、代码调试顶栏、巡检、灯箱、对比度、触控目标 |
| 3 | `03-focus-settings-pin.css` | 2803–4030 | skip-link、减少动态效果、库自检、最近用过、命令面板、钉窗、设置面板、附件、WebSocket |
| 4 | `04-zentao-accounts.css` | 4031–5271 | 日志分析、缺陷热力图、提醒中心、系统档案、钉窗缩放手柄、其他角色账号 |
| 5 | `05-tools-fixes-1.24.css` | 5272–6091 | 1.24.4 修复、复选框修复、1.25.0 渲染层缺陷修复 |
| 6 | `06-shell-pages.css` | 6092–7490 | 44–52 样式统一、今日工作台 v2、分页器、笔记附件、接口统计、骨架屏、用例库 |
| 7 | `07-motion-bg-glass.css` | 7491–9280 | 动效层、自定义背景图、玻璃体系、SQL 片段、1.32–1.34 修复 |
| 8 | `08-late-fixes.css` | 9281–10691 | 1.34.1–1.42 修复，元素库/代码工具版式收口 |
| 9 | `99-additions.css` | — | **新增 / 修复样式只写这里**（最后加载） |

## 怎么改样式

1. 改对应片段（新样式写 `99-additions.css` 末尾，并注明日期与原因）；
2. 跑 `npm run build:styles`；
3. `npm run check` 会校验聚合文件与片段一致 —— 忘了重拼会红。

## 为什么保留聚合文件

多个门禁/回归脚本（`css-cascade-audit.js`、`check-debt-budget.js`、`ui-glass-opaque-scan.js` 等）
直接读 `src/styles/redesign.css`，且需要「按加载顺序的完整样式表」这个口径。
让它们改读片段没有收益、只有改动面，所以聚合文件留在仓库里，用 `build-styles.js --check` 保证不漂移。
