# 借鉴清单 · 上游 test-tool v0.79.0（全项目）

> **定位**：`docs/方案-元素库-A0A1A2-移植清单.md` 只判定了上游 **v0.65.0** 的 6 个文件，且只覆盖「元素库 / CDP 点验」一条线。本文覆盖**整个上游项目（0.79.0）**，逐项回答「值不值得借鉴、以什么形态借鉴、落到哪」。
>
> **判定基准**：本项目 1.41.2；契约见 `docs/契约-*.md`；工程约定见 `AGENTS.md`。
>
> **上游事实**：`1148872017/test-tool`（仓库已改名 `CestBonLemonTea`），`package.json` 声明 MIT，作者已授权（2026-11-27 留痕）。版本 `0.79.0`，最后提交 `894cf4c 2026-12-08`。

---

## 0. 结论速览

上游从 0.65 到 0.79 走了 14 个版本。元素库线的新增（`|` 后缀语法、`raw` 逃生口、链式拦截、多引擎录制器）**大部分不适用**本项目：要么已被 `pw` 链 + 契约 `[N-2]/[N-4]` 更彻底地解决，要么与「只出 Java」的前提冲突。

真正值得动手的是 **7 条**，另有 **7 条**明确不借鉴（附证伪形态）。

> **状态（截至 1.47.0）：表内条目已全部有结论** —— 12 条落地，2 条明确不做（A6 / B6），
> 1 条只做到取数（A5，报表等接口库）。每条「不做」都写了理由，别再重新捡起来讨论一遍。

| 编号 | 主题 | 上游证据 | 本项目现状 | 结论 | 优先级 |
|---|---|---|---|---|---|
| A1 | 录制器启动失败诊断 | `electron/ipc/ipc-sniff.js` `startCodegen` | `el:codegen-start` 单路径，失败只回 `spawn-failed` | **已落地 1.44.0**（诊断 9 类 + `codegen.log`） | P0 |
| A2 | 压测场景预设 + 集合点 | `shared/jmxPresets.js`（v0.76.3） | `PerfTest` 无预设 / 无 `SyncTimer` | **已落地 1.45.0**（三档预设 + `rampUpSec` + `SyncTimer`） | P0 |
| A3 | 测试数据 → JMeter 脚本一趟交完 | commit `b4eb599`（v0.76.3） | `DataGenerator` 与 `PerfTest` 未打通 | **已落地 1.46.0**（数据集 → JMX 一趟交完） | P1 |
| A4 | 步骤分「前置/主体/后置」+ `@BeforeMethod` | README §433；commit `d34838a` | `grep BeforeMethod` = 0 | **已落地 1.46.0**（`@BeforeEach` / `@Test` / `@AfterEach`） | P1 |
| A5 | 覆盖率取数规则包 | `scan-rules.js` 5 条 `cov-*` | 19 条规则全在 `audit` 包 | **取数已落地 1.47.0**，报表等接口库 | P2 |
| A6 | Allure 结果解析 | `electron/allure.js`（15 KB） | 1.36.0 已下线 `allure:parse` | **不做**（无恢复计划） | P2 |
| B1 | 更新链路探针 | `scripts/probe-update-chain.cjs` | 无同类脚本 | **已落地 1.45.0**（`probe:update`） | P0 |
| B2 | asar 进包清单校验 | `verify:asar` / `artifacts.cjs` | `pack-asar.js` 只打包 | **已落地 1.46.0**（`check:asar`） | P1 |
| B3 | 门禁脚本的自测 | `scripts/test-selfcheck.cjs` | 6 个 `check-*`，无一个被测 | **已落地 1.45.0**（`check:selftest`） | P1 |
| B4 | 文档事实巡检 | commit `b033b22` | 文档内数字多，无断言 | **已落地 1.45.0**（`check:docfacts`） | P1 |
| B5 | 发布前拦「未推送提交」 | `scripts/release.cjs`（`8b599c6`） | `release.js` 直接 `git push origin master` | **已落地 1.43.0**（`releaseGuard` / `pushGuard`） | P0 |
| B6 | 上限集中管理 | `electron/limits.js`（v0.74.8） | 上限分散在 `collectionTrim` / `MAX_*` | **不做**（已有 `MAX_*` + `collectionTrim`） | P2 |
| C1 | 「只说事实，不判对错」 | README §300（产品口径） | 文案已接近，但**无守卫** | **已落地 1.43.0**（`hitCopyFacts.test.ts`） | P0 |
| C2 | 认不出的行逐条列原因 | README §380 | 已有 `SkippedLine` | **已达成**，防回归 | — |
| C3 | 命中多个时给定位建议 | README（v0.66） | `HitTestPanel` 无建议 | **已落地 1.43.0**（`hitSuggestion.ts`） | P1 |
| C4 | 失败时给「可照做的下一步」 | README §403 | 通用文案 | 并入 A1 | P0 |

---

## 1. 判定口径

沿用《移植清单》的三选一，不设「部分参考」这种出口：

| 结论 | 判据（可机械检查） |
|---|---|
| **借鉴** | 上游的算法 / 顺序 / 踩坑结论进入本项目，代码按本仓库契约与 TS 规范重写；验收能写成一条断言 |
| **选借** | 有能力缺口，但当前无真实需求；写清触发条件，需求出现时按此条执行 |
| **不借鉴** | 照搬会违反某条契约或工程约定；必须写出**证伪形态**（落地后 grep 该特征符号命中数 = 0） |

---

## 2. 功能层

### A1 · 录制器启动失败诊断（P0）

**上游做法**（`electron/ipc/ipc-sniff.js`，README §400 附近）

1. 自动挑录制器：Python 录制器 → 本机 Maven 缓存 jar → 用户 Maven 项目 → Node 版；
2. **3 秒宽限期**（注释写明是 v0.57 真机 bug）：宽限内退出，不论退出码是否为 0，都判定启动失败；
3. 失败时把**退出码 + 日志尾部**贴回界面，完整日志落 `%APPDATA%\测试工作台\codegen.log`；
4. 按失败类型给一条**可直接照做**的命令，例如 `python -m playwright install chromium`。

**本项目现状**

- `electron/ipc-element.js` 的 `el:codegen-start` 只有一条路（Node + 用户工作目录里的 playwright），路径探测已经有（`el:deps` / `probePlaywright`）；
- 子进程输出只 `console.log('[el-codegen] ' + 前 300 字符)`，**没有独立日志文件**；
- 失败统一回 `spawn-failed` + 一句「原因见主进程日志」。

**建议**

只借 2、3、4 三点，**不借多引擎**——契约 `[N-4]` 只出 Java，多引擎是上游为「同时出 Python/Java」付的成本，本项目抄进来只会多三条永远走不到的探测分支。

落点：
- `electron/codegen-args.js` 加纯函数 `classifyCodegenSpawnFailure({ code, signal, tail, elapsedMs })` → `{ ok, code, text, nextStep }`；
- `ipc-element.js` 把子进程 stdout/stderr 追加到 `userData/codegen/codegen.log`（按 runId 分节、单文件封顶），失败时只回尾部 N 行。

**验收**

1. 单测：`elapsedMs < 3000` 且 `code === 0` → 仍判失败；`ENOENT` → `nextStep` 含安装命令；日志尾部截断不超上限；
2. 真机：用一个必然秒退的命令跑 `el:codegen-start`，返回体含退出码与尾部，日志文件点得开。

---

### A2 · 压测场景预设 + 集合点（P0）

**上游做法**（`shared/jmxPresets.js`，v0.76.3）

- 三档预设：**瞬时冲击** / **固定并发** / **爬坡**；「自定义」不套预设；
- 瞬时冲击用 JMeter 原生 **SyncTimer**：`groupSize` = 线程数、`timeout = 0`（无限等），**Ramp-Up 归 0**（人都由集合点放行，再铺开就没有「同一毫秒」）；
- 注释里专门写了一个坑：应用预设后看起来没生效，实际是**没被覆盖的旧值**——所以切换预设要明确提示覆盖了哪些字段。

**本项目现状**

`src/pages/PerfTest.tsx` + `electron/jmx-script.js` 能生成 JMX，但全仓库 `预设` / `集合点` / `SyncTimer` 命中数为 **0**。

**建议**

- 预设表做成纯数据模块（`src/utils/perf/presets.ts`），UI 只做渲染与确认；
- 集合点按 JMeter 原生 `SyncTimer` 生成，不要自造「等 N 个线程」的 Sleep；
- 切换预设时列出被覆盖的字段（上游那条坑的等价提示）。

**验收**

1. golden JMX 含 `SyncTimer`，且 `groupSize` 与线程数一致、`timeout=0`；
2. 单测锁三档参数；
3. 从「固定并发」切到「瞬时冲击」时，界面提示 Ramp-Up 由 X 改为 0。

---

### A3 · 测试数据 → JMeter 脚本一趟交完（P1）

**上游做法**（commit `b4eb599`，v0.76.3）：测试数据生成完，可直接产出引用该数据的 JMX，不用「先生成 CSV，再回压测页手动挂」。

**本项目现状**

`DataGenerator` 与 `PerfTest` 各做各的，`src/pages/DataGenerator.tsx` 里 `jmx` 命中数为 0。

**建议**

在数据页加一个出口「导出为压测数据（CSV）」：写进压测工作目录，并回传一个「已就绪」的数据集句柄；压测页选数据集时自动填 `CSV Data Set Config`（**相对路径**，不写绝对路径，否则换机器就断）。

**验收**：一次操作产出 `csv` + 引用它的 JMX；JMX 里 CSV 路径为相对路径；数据集缺失时压测页给出明确提示而不是启动后报错。

---

### A4 · 步骤分「前置 / 主体 / 后置」（P1）

**上游做法**（README §433、commit `d34838a`）

- 步骤列表分三段：前置（登录、取 token、造数据）→ 主体（接口调用、断言）→ 后置（删数据、登出）；
- 生成 Java 时分别落到 `@BeforeMethod` / `@Test` / `@AfterMethod`；
- **前置里定义的变量必须提升成字段**：`@BeforeMethod` 与 `@Test` 是两个方法，局部变量在另一个方法里看不见（上游 README 把这条写成了「为什么必须这样」）；
- Python 侧用模块级全局变量 + `finally` 保证「主体炸了清理也要跑」。

**本项目现状**

`grep BeforeMethod` = 0；生成器只产单方法。`uiRecordings` 已有步骤与 `elementId` 引用，加一个 `stage` 字段的迁移成本可控。

**建议**

只做 Java（`[N-4]`）。给步骤加 `stage: 'before' | 'body' | 'after'`，生成器加三段模板，前置变量提升为字段，后置方法加 `alwaysRun = true`。**这是本清单里唯一动契约的一条**，先出方案再动代码。

**验收**

1. golden 生成物含三个注解，方法名有序；
2. 前置变量在 `@Test` 中可直接引用（不再出现「找不到符号」）；
3. 主体抛异常时后置仍执行（`alwaysRun`）。

---

### A5 · 覆盖率取数规则包（P2，选借）

**上游做法**（`electron/scan-rules.js`，`pack: 'coverage'` 共 5 条）：从代码里**只抽接口路径原文**——Spring `@*Mapping`、RestAssured `.get/.post(...)`、Python `requests.*`、`.url("...")`、路径字符串字面量。

**本项目现状**

19 条规则全在 `pack: 'audit'`（`electron/scan-rules.js`），没有「从代码抽路径」的能力。

**建议**

触发条件：要做「接口覆盖率」（接口库里哪些接口没有被任何脚本/用例引用）。届时按上游 5 类样本抽路径，与 `ApiClient` 的接口库比对，输出「未被引用」清单。**只借取数规则，不借上游的报表 UI。**

**1.47.0 已落地（只做到「取数」）**

| 交付物 | 说明 |
|---|---|
| `electron/api-path-extract.js` | 五类取数（`spring` / `restassured` / `python` / `doturl` / `literal`）+ 注释抹除 + 绝对 URL 削成路径 + 动态拼接留静态前缀 + skipped 四原因 |
| `scripts/scan-api-paths.js` | `node scripts/scan-api-paths.js <目录> [--json]`，目录/产物守卫直接复用 `scan-collect.js`，不另写一套 |
| `src/utils/__tests__/apiPathExtract.test.ts` | 五类样本各一条正例；注释、MIME 串、文档、超长行各一条反例 |

**没做的部分，与为什么**

- **不产出 finding**：本模块只出事实（代码里出现过哪些路径），不出结论（hit / 严重度）。
  混进体检明细会让「命中」这个词失义 —— `scan-rules.js` 与它的分工写在模块头注释里。
- **不加 `scan:rules` 包、不加 IPC 通道**：没有 UI 消费方时加通道就是死代码。
  取数能力先用 CLI 提供；接口库落地后，包定义与通道一起加。
- **不做覆盖率百分比**：没有可比对的对象（`ApiClient` 只有请求历史，不是接口库）。
  硬做一个数字就是编的。

**验收对照**

- 5 类样本各一条单测 —— **已达成**
- 抽不出路径的文件进 `skipped` 并给原因 —— **已达成**（`no-path` / `ext` / `too-large` / `bad-text`）
- `scan:rules` 返回两包 —— **未做**（理由见上）

---

### A6 · Allure 结果解析（P2，暂不）

上游 `electron/allure.js`（15 KB）是纯解析：读 `allure-results` 的 JSON，产出用例/步骤/附件结构。

本项目 1.36.0 把「结果中心」整块下线（`electron/preload.js:376` 注释可见 `allure:parse` 已删）。**若将来恢复**，直接借解析结构与 golden，不要借 UI——上游那套 UI 是 antd 的。

---

## 3. 工程实践层

### B1 · 更新链路探针（P0）

**上游做法**：`scripts/probe-update-chain.cjs`，commit `f0f5b3b`——「更新链路探针会走代理，并优先用 curl 发请求」。它模拟真实升级链路（以下载地址、代理、重定向），而不是只测「接口能通」。

**本项目现状**：`scripts/` 下无 `probe-update*`。

**建议**：加 `npm run probe:update`，至少覆盖三种场景：直连、系统代理（读 `HTTPS_PROXY` / `HTTP_PROXY`）、断网；输出实际使用的代理与各跳耗时。

**验收**：三场景退出码符合预期；能打印出「本次走了哪个代理」；不依赖应用启动。

---

### B2 · asar 进包清单校验（P1，选借）

**上游**：`npm run verify:asar`（`scripts/lib/artifacts.cjs --verify-asar`），打包后按清单断言「真正进包的是哪些文件」。

**本项目**：有 `scripts/pack-asar.js`（自行组装 `app.asar`）与 `check:pack`，但**未见按 `build.files` 逐项断言进包条目**。

**建议**：打包后比对「stage 目录文件集」与 `package.json build.files`，对关键文件（`electron/main.js`、`dist/index.html`）记 hash；缺一个就红。

**验收**：人为从 stage 删掉一个关键文件 → 校验非 0；清单里多出的调试文件要能被发现。

---

### B3 · 门禁脚本的自测（P1）

**上游**：`scripts/test-selfcheck.cjs`——**自检脚本本身也有测试**（造坏样本，断言自检会红）。

**本项目**：`check:ipc` / `check:pages` / `check:privacy` / `check:integrity` / `check:css-dup` / `check:debt` 六个门禁，但没有一个门禁被验证过「它真的会红」。

**建议**：先挑三个最有价值的（IPC 契约、CSS 重复、隐私），各写一个「注入违规 → 门禁必红」的用例，收进 `check:selftest`。

**验收**：`npm run check:selftest` 绿；手动删一条 IPC 契约 → `check:ipc` 红且指出文件行。

---

### B4 · 文档事实巡检（P1）

**上游**：commit `b033b22`「核对并修正结构性数字，补两条活坑」——上游明确把「文档里的数字」当资产维护。

**本项目**：文档内结构性数字不少（例如 CSS 规则 2,386 条 / 选择器 2,029 个），全靠人记。

**建议**：脚本抽取 `docs/**/*.md` 里「N 条 / N 个 / N 行」的断言句式（约定一个标记，如 `<!-- fact:css-rules -->`），实际统计后比对；过期就红并指出文件行。

**验收**：改一条 CSS 规则 → 巡检红；文档里未标记的历史数字不误报。

---

### B5 · 发布前拦「未推送提交」（P0，低成本）

**上游**：commit `8b599c6`「补回 release.cjs 的『未推送提交』拦截」——发版脚本在 push 前检查工作区与远端差异。

**本项目**：`scripts/release.js` 直接执行 `git push origin master`，没有拦截。

**建议**：push 前断言 `git status --porcelain` 为空、`git log origin/master..HEAD` 为空；否则拒绝并打印清单。

**验收**：造一个未提交文件 → release 非 0 退出；造一个未推送提交 → 同样拒绝。

---

### B6 · 上限集中管理（P2，选借）

上游 `electron/limits.js` 把各域上限集中一处，v0.74.8 专门给「扫描 / 记录 / 运行输出」三处无界输入补边界。

本项目已有 `MAX_*` 与 `collectionTrim`，**不重复造轮子**。只在新增无界输入时沿用其原则：先定上限，再写 UI 与 IPC 校验，最后补「超限提示」。

---

## 4. 交互与文案层

### C1 · 「只说事实，不判对错」（P0，加守卫）

上游产品口径（README §300，2026-11-25 定死）：**一个字都不许说「成功 / 失败 / 正确 / 通过」**，定位器对不对是用户的判断。

本项目 `electron/hit-args.js` 的 7 值 `reason` 已经接近这个口径，但**没有任何守卫**，下一次改文案就可能破功。

**建议**：加一条单测，扫描 `hit-args.js` 的用户可见文案与 `HitTestPanel` 的展示文案（排除注释），命中四词即红。

**验收**：把「已在页面上高亮」改成「定位成功」→ 测试红。

---

### C2 · 认不出的行逐条列原因（已达成）

上游把「忽略 N 行」改成逐条列原因，理由写得很直白：一段跨行链式调用里 `.filter(...)` 被丢掉时，只报「忽略 1 行」，用户会以为识别成功——**比完全不识别更危险**。

本项目 `src/utils/codegen/elementPaste/types.ts` 已有 `SkippedLine`。**唯一要做的是确认 UI 真的渲染了 `reason`**；如果只显示条数，那是一次静默回归。

---

### C3 · 命中多个时给定位建议（P1）

上游 v0.66：命中 3 个元素时另起一行给建议「加 `|nth=0` 或 `|has-text=关键字`」。

本项目点验没有建议（`HitTestPanel.tsx` / `hitPanelModel.ts` 里 `nth` / `建议` 命中数为 0）。**但不要抄 `|` 后缀**——本项目用 `pw` 链，建议应该长成「转成 Playwright 链并补 `.nth(0)`」，点一下就写入 `locator` 且 `kind='pw'`。

**验收**：命中 3 个时结果区出现可点建议；点击后 `kind='pw'`、`locator` 末尾为 `.nth(0)`，且 `pwChainPlan` 能通过。

---

### C4 · 失败给「可照做的下一步」（P0，并入 A1）

见 A1 第 4 点。原则：**不要只说「失败了」**，要说「现在执行哪一条命令」。

---

## 5. 明确不借鉴

| 编号 | 上游东西 | 证伪形态（落地后会违反什么） |
|---|---|---|
| D1 | `electron/store.js` 单文件数据层（3,917 行，全量 JSON 落盘） | 会绕过 `cleanPageForWrite` 白名单与迁移版本号：`source` / `lastCheck` 会被「保存一次洗掉」，`uiRecordings → 元素` 的引用链断裂。本项目已有原子写盘 / 损坏自愈 / 备份恢复（`docs/agents/version-conventions.md`） |
| D2 | antd 5 + esbuild（无类型检查） | 引入约 5 MB UI 依赖；与本项目 `global.css → pages.css → redesign.css` 三层级联和 CSS 变量主题冲突（`AGENTS.md` 明令新样式只写 `redesign.css` 末尾）。搬 1,471 行的 `PageElementsEditor.tsx` 等于重写 80% |
| D3 | `\|` 后缀语法（`shared/locatorModes.js`，482 行） | 后缀是**平台私有语法**，浏览器不认——上游 v0.71 自己就踩过 `is not a valid selector` 的坑。本项目 `pageobject.ts:60-80` 已用 `pw` 链表达 `hasText` / `nth`，点验侧 `hit-args.js` 也复用 `pwChainPlan`，功能已覆盖且更少歧义 |
| D4 | 多语言代码生成（Java / Python / JS 三套模板） | 违反契约 `[N-4]`（只出 Java）；第二套模板会让 golden 与 82 项 `AriaRole` 单一真源分叉 |
| D5 | `highlight.js` 的 shadow DOM / 同源 iframe 递归查找 | 违反契约 `[N-2]`；CDP `Overlay.highlightNode` 跨文档画框不可行，上游也只能「查到但不画框」。收益小于改契约的成本，除非出现真实 iframe 页面需求 |
| D6 | `weatherFx.js` 天气特效（v0.79 雪 / 雨 / 樱花） | 与测试中台无关；本项目 `BackgroundLayer.tsx` 已占背景层，叠加会触发 `scripts/check-z-index.js` 与性能问题 |
| D7 | 元素模型 `{name, selector, desc}`（无 id、无页面分层） | 会断 `uiRecordings.UiStep.elementId`，引用守卫（`canDeleteElement`）与「上次校验」两列全部失效 |

---

## 6. 落地顺序建议

| 批次 | 内容 | 理由 |
|---|---|---|
| **第一批（各 0.5–1 天）** | B5 → C1 → A1（裁剪版） | 全是低风险、可独立验收的改动；B5 与 C1 是「防回归」，A1 直接改善排障体验 |
| **第二批（各 2–3 天）** | A2 + A3 → C3 | 压测是现有页面的能力补全，A2/A3 共用「数据集」这条线，一起做省一次联调 |
| **第三批（需先出方案）** | A4 | 唯一动契约的一条，必须先写方案、过评审，再改生成器与步骤模型 |
| **按需触发** | A5（接口覆盖率）、A6（恢复结果中心）、B2（进包清单）、B6（上限集中） | 没有真实需求时不做，写清触发条件即可 |

---

## 7. 附录：证据索引

| 主题 | 上游位置 |
|---|---|
| 录制器探测链 / 宽限期 / 日志 | `electron/ipc/ipc-sniff.js` `startCodegen`、`probeCodegenSpawn`；README §397–407 |
| 压测预设 / 集合点 | `shared/jmxPresets.js`（v0.76.3）；commit `b4eb599` |
| 测试数据 → 脚本 | commit `b4eb599`；README「脚本生成 · JMeter」 |
| 前置 / 主体 / 后置 | README §433–484；commit `d34838a` |
| 覆盖率取数规则 | `electron/scan-rules.js` 的 `cov-spring-mapping` / `cov-restassured` / `cov-python-requests` / `cov-url-literal` / `cov-path-literal` |
| 更新链路探针 | `scripts/probe-update-chain.cjs`；commit `f0f5b3b` |
| asar 校验 | `scripts/lib/artifacts.cjs --verify-asar`；`package.json` `verify:asar` |
| 门禁自测 | `scripts/selfcheck.cjs` + `scripts/test-selfcheck.cjs` |
| 文档事实巡检 | commit `b033b22` |
| 发布拦截 | `scripts/release.cjs`；commit `8b599c6` |
| 无界输入边界 | `electron/limits.js`；commit `ba25376`（v0.74.8） |
| 点验口径 / 文案 | README §300–320（产品口径）、§380–395（逐条列原因） |
| 链式定位三选一 | README §485–520；commit `6f8feef`（v0.75.0） |

---

**一句话**：上游值得学的是「**把失败说清楚、把边界写死、把门禁自己也测一遍**」这三件事；它的数据层、UI 栈和双语种生成器，恰恰是本项目已经走得更远的地方，不要回头。
