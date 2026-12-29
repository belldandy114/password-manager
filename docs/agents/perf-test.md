# perf-test（压力测试 · 运行中心 · v2）

> 侧边栏「工具 → 压力测试」。v2（范围 A · 运行中心，M1–M4 已落地；M5 为 P1 未做）把运行内核下沉为纯 Node 模块（GUI IPC 与 CLI 共用同一份），
> 落盘布局从「输出目录平铺」改为「每脚本一个运行目录树」，界面升级为「运行中心」（预检 / 试跑 / 保存开关 / 运行记录与基线 / 对比与导出 / 清理）。
> 本文是该模块的现状说明（改这块前先看）。「新建脚本向导」已移出本期。

## 模块拆解

| 文件 | 职责 |
|---|---|
| `electron/perf-store.js`（+ `.d.ts`） | 纯 Node 存储层：`scriptKeyOf`（基名 + 路径 sha1 前 8）、`allocateSeq`（`mkdir` 原子占位 + `index.json` 合并写）、`runLayout / run.json` 原子读写、`buildRunRecord`（schema v1）、`listRunRecords / updateRunJson / lockBaseline / toHistoryRecord / reconcileRunning / findRunById`、旧历史迁移 `migrateLegacyHistory`、清理 `deleteRun / clearRunArtifacts / pruneRuns` |
| `electron/perf-env.js`（+ `.d.ts`） | 纯 Node 环境探测：`detectJava`（每个候选真跑 `java -version`，退出码 0 才算；`.cmd/.bat` 走 `cmd.exe /c`；坏 javapath shim 判不可用）、`detectJmeter`（设置 → PATH → 常见目录；设置路径非法不回退仅报错）、`parseJmeterVersion / parseJavaMajor / jmeterCompat / resolveDataDir` |
| `electron/perf-redact.js` | 脱敏纯函数：`redactLine / redactText`（敏感键 JSON、`Authorization` 保留 scheme、`Cookie` 整段、`key=value` / `key: value`、**命令行形态 `-Jpassword=` / `-Dsecret=` / `--token=`**、带引号值保留引号只打码内部、手机号 / 18 位证件 / 邮箱、保留 `${变量}`、幂等） |
| `electron/perf-stream.js`（+ `.d.ts`） | 流式原语：`createLineSplitter`（≥8192 字节截断）、`createLogSink`、`createRingBuffer`、`createLogBatcher`、`createSummaryCollector`、`aggregateJtlFile / aggregateJtlText` 与各项上限常量（见下表） |
| `electron/perf-runner.js`（+ `.d.ts`） | 纯 Node 运行内核：`createPerfRunner({loadSettings,appVersion,dataDir,now,rand,env?})` → `{run(opts,hooks), stop(), status()}`；`run` 顺序：**preflight 预检阻断** → 分配序号 → 初版 `run.json`（running）→ 探测 Java → 拼参 → spawn → 流式行（解码 → `redactLine` 单一卡口 → onLine / 环形缓冲 / `jmeter.log`）→ 退出解析 → 终版 `run.json`（含自动比对快照）→ `onDone`；`onDone` 前先清 `current`。另导出 `readLoadParams / inspectScript / preflight / isAlivePid` |
| `electron/perf-compare.js`（+ `.d.ts`） | 自动比对纯函数：`pickBaseline / compareRuns / loadCompareThresholds / renderCompareMarkdown / renderSummaryMarkdown / buildMetricsCsv`（阈值与判定的单一定义处） |
| `electron/perf-cli.js` | CLI 入口（纯 Node，不 require electron；开发期 `node electron/perf-cli.js <cmd> …`，打包后 `ELECTRON_RUN_AS_NODE=1 "<产品 exe>" "<resources>/app.asar/electron/perf-cli.js" <cmd> …`）：`detect` / `run` / `runs list` / `compare` / `export`，用法见下 |
| `electron/ipc-jmeter.js` | **Electron IPC 适配器**（只做参数搬运 / 返回形状适配 / 事件转发）：`jmeter:*` 旧通道（委托 perf-env / perf-runner；`jmeter:history` 已改为从各 scriptKey 的 `run.json` 派生；`jmeter:history-clear` 只清 legacy 文件）+ v2 新通道 `perf:runs / perf:baseline-set / perf:export / perf:preflight / perf:run-delete / perf:prune` |
| `src/pages/PerfTest.tsx` + `src/components/perftest/*` | 运行中心页面：`ResultPanel / TrialPanel / RecordsTab / JtlTab / resultFormat / format / model`（环境区来源与版本、预检区、保存开关、试跑 1×1、运行记录与基线、对比条与导出、删除 / 清理；日志环形 4000 行 + 省略计数 + 解析进度条） |
| `preload` / `types.ts` | `jmeter*` / `perf*` 方法 + `onJmeterOutput`（批次信封）/ `onJmeterDone` / `onJmeterProgress`（返回取消订阅函数） |
| 设置字段 | `jmeterPath / jmeterOutDir / jmeterLastJmx / javaHome / jmeterSaveResult / jmeterSaveLog`（只记路径，**脚本不会复制进应用**；两个 `jmeterSave*` 缺省 `true`） |

### 落盘布局（v2）

```text
<outDir>/<scriptKey>/
  index.json                 # { schema, scriptKey, lastSeq, updatedAt, lockedBaseline* }（合并写，lastSeq 只增不减）
  001/
    run.json                 # schema 1：runId/seq/script{key,name,path,libRel,hash}/params{threads,loops,rampUpSec,durationSec,syncTimer,mode,jmeterVersion,javaMajor,threadsEffective,loopsEffective,extraArgsHash}/startedAt/endedAt/durationMs/status/exitCode/saved/artifacts{dir,jtl,log,engineLog,report,summary,compareMd,metricsCsv}/metrics/metricsSource/compare/appVersion/error{stage,code,message}|null/ownerPid/migratedFrom/security
    result.jtl               # JMeter -l（固定名；saveResult=false 时结束即删）
    jmeter.log               # 应用捕获的完整 stdout/stderr（逐行过 redactLine；saveLog=false 时不写）
    jmeter-engine.log        # JMeter -j 直写的引擎日志（应用不经手，未脱敏；security.engineLogRedacted:false；saveLog=false 时结束即删）
    report/index.html        # 仅 mode=report（-e -o report；每次运行新建空目录）
    summary.md / compare.md / metrics.csv   # 导出时生成（perf:export / CLI export；写成功后回填 artifacts.summary/compareMd/metricsCsv）
  002/ …
```

- `scriptKey = <safeBase>-<sha1(path.resolve(jmx).toLowerCase()) 前 8>`；序号作用域是 `(outRoot, scriptKey)`：
  **同一 outRoot 同一脚本连跑 → 001/002/003**（删除不回收，AC-08）；换 outRoot 从 001 重新开始。
- `run.json` 先写 `status:"running"`（`ownerPid` 是写者 pid），结束后原子覆盖为终态：`success | failed | aborted | interrupted | invalid`（`ownerPid` 归 0）。
- `status` 判定：exit 0 且有 jtl 指标 → `success/metricsSource='jtl'`；exit 0 无 jtl 但有控制台 `summary = …` → `success/metricsSource='console'`（部分 metrics，缺字段显式 null）；exit 0 且两者都无 → `invalid`（`error.code='NO_METRICS'`）；exit≠0 → `failed`（`JMETER_EXIT_NONZERO`）；被 `stop()` → `interrupted`（`INTERRUPTED`）；spawn 失败 / 无退出码 → `aborted`。
- **试跑（`trial:true` / CLI `--trial`）不落以上任何目录/文件**：强制 1 线程 × 1 循环 / `mode=log` / 不保存，在系统临时目录 `pm-perf-trial-<runId>/` 跑，成功即删临时目录；不占序号、不建 run 目录、不写 `run.json`、不算 compare；`jmeter:done` 带 `trial:true` 与 `firstFailure:{label,code}`（或 `null`）。
- **保存开关**：`saveResult=false` → 结束删 `result.jtl` 与 `report/`；`saveLog=false` → 不写 `jmeter.log`，结束删 `jmeter.log` 与 `jmeter-engine.log`；`run.json` 始终保留，`saved` 按实际剩余制品计算；`jmeter:done.skippedSave:true` 表示非试跑且因关闭保存导致制品被清。
- **清理**：`pruneRuns` / `perf:prune`（`keep` 默认 20、clamp 1..1000；`days` 可选 ≥1 为第二道保护；`dryRun` 只报告）只清「超出保留窗口」旧运行的制品（白名单：`result.jtl / jmeter.log / jmeter-engine.log / report / summary.md / compare.md / metrics.csv`），**全部 `run.json` 保留**，被清的 `artifacts.*` 全 `''`、`saved:false`，`metrics / status / compare` 不丢；重复调用删 0（幂等）。`deleteRun` / `perf:run-delete` 删整次运行目录（不存在 → `deleted:false`）。
  `perf:run-delete` / `perf:prune` 路径底线：`scriptKey` 匹配 `^[^\\/:*?"<>|]+-[0-9a-f]{8}$`、`outDir` 绝对路径、目标必须在 `outDir/scriptKey` 下且含合法 `run.json`（`schema===1`）；审计写 `logs/app.log`（`[perf] 删除运行记录 seq=… dir=… by=user` / `[perf] prune …`；`dryRun`、重复删除、无删除的 prune 不写）。
- **旧历史**：`jmeter:history` 先 `migrateLegacyHistory`（幂等，旧 `jmeter-history.json` 改名 `.bak`）→ 从各 scriptKey 的 `run.json` 派生并按 `startedAt` 倒序；`jmeter:history-clear` 只清 legacy 文件，不再删运行记录（删除/清理走 `perf:run-delete` / `perf:prune`）。

### 预检（preflight）阻断

- `preflight(opts, io?) → { ok, items:[{level:'error'|'warn'|'ok', code, message, fix?}] }`（一次列全，不抛；`code`：`jmeter / java / jmx / outDir / datasets / override / sync-timer`）。
- `run()` 在 busy 检查之后、**分配序号之前**跑同一内核：`ok:false` → reject，`err.items` 带全部 items，不 spawn、不占序号。错误码：唯一 error 且属既有单因 → 保旧码（java → `E_ENV_NO_JAVA/3`；缺省探测不到 jmeter → `E_ENV_NO_JMETER/3`；显式 jmeter 路径 / jmx / outDir 无效 → `E_VALIDATE/4`）；≥2 个 error 或出现新类 error（如缺 CSV）→ `E_PREFLIGHT/4`，message 汇总全部 error 项（含 `fix`）。
- IPC `perf:preflight` 只读、幂等；入参同 `JmeterRunOptions`（`jmeterPath/javaHome` 可缺省 → 读设置）；缺 `jmxPath/outDir` → `success:false / E_USAGE`；`ok:false` 仍是 `success:true`（items 在 data 里）。

### 流式与上限（M3）

| 常量（`perf-stream`） | 值 | 语义 |
|---|---|---|
| `MAX_LOG_LINES` | 4000 | 界面环形缓冲保留最近 N 行；被挤出的旧行累加进「已省略 M 行」 |
| `MAX_IPC_BATCH` / `IPC_BATCH_MS` | 200 行 / 150 ms | `jmeter:output` 批次信封上限：≤200 行/批、全局限速 ≈6.67 批/秒（≤10）；`jmeter:done` 之前剩余行必先 flush |
| `MAX_LINE_BYTES` | 8192 | 单行超限截断并追加 `TRUNC_SUFFIX='…[truncated]'`（截断发生在脱敏之前） |
| `MAX_LOG_FILE_BYTES` | 100 MB | `jmeter.log` 落盘上限：到顶写截断提示后停止追加（界面流不受影响）；runner deps `logMaxBytes` 可覆盖 |
| `MAX_JTL_BYTES` / `MAX_JTL_ROWS` | 256 MB / 2,000,000 行 | jtl 流式聚合闸门：超限不解析、不 OOM → `status:'success'`、`metrics:{omitted:true, omittedReason:'bytes'|'rows'}`、`jmeter:done.omitted={reason}` → 界面提示改用 HTML 报告 |
| `MAX_LABEL_TRACK` / `MAX_BY_LABEL` | 1000 / 100 | byLabel 聚合上限（超 1000 种 label → `truncated:true`；输出最多 100 条） |

- `jmeter:output`（M3 起批次信封）：`{ runId, seq（本次运行序号，= jmeter:done.seq，不是批次号）, lines:[{stream:'out'|'err'|'cmd'|'warn', line}], omitted（本批窗口内因 200 行上限被丢弃的行数） }`。
- `jmeter:progress`（仅运行期、退出码 0 且有 jtl 时）：`{ runId, phase:'parse', lines, bytes }`，100 ms 节流 + 收尾一次；界面在日志区顶部显示解析进度。
- jtl 不可解析（`unparsable`）→ 回退控制台 `summary = …` 收集器（`metricsSource:'console'`）；两者都无 → `invalid / NO_METRICS`。

### 脱敏（单一卡口；AC-45）

- 每行：字节级截断 → `redactLine` → 之后才分发给 `onLine`（IPC/界面）、环形缓冲、落盘 `jmeter.log`、控制台 summary 收集器。
- 规则（`perf-redact.js`）：JSON 风格 `"token":"…"`；`Authorization` / `Proxy-Authorization` 保留 scheme（Bearer/Basic/Token）只打码凭据；`Cookie` / `Set-Cookie` 打码整行剩余；`key=value` / `key: value`；**命令行形态 `-Jpassword=…`、`-Dsecret=…`、`--token=…`、`--api-key=…`、`-password=…`**（`-Jthreads=50` 这类正常参数不动；带引号的值保留引号只打码内部）；手机号中间 4 位、18 位证件中间 13 位、邮箱本地部分除首字符外打码；值里的 `${…}` 变量引用（含 `${__P(pwd,)}` 这类带逗号的表达式）原样保留；整体幂等。
- `run.json` 落盘前：人写字段（`error.message`、`script.name`、`script.libRel`）过 `redactText`；`script.path` 与路径类字段原样；`params.extraArgsHash` 只存 sha256（不存 `extraArgs` 原文）；不存任何请求/响应体。
- 导出：`summary.md / compare.md / metrics.csv` 落盘前过 `redactText`（IPC `perf:export` 与 CLI `export` 同一口径）；`what='json'` 不落新文件、返回 `run.json` 内容。
- **不在脱敏范围**（裁定 C）：`jmeter-engine.log`（JMeter `-j` 直写，应用不经手）→ `run.json.security.engineLogRedacted:false` 诚实标注；AC-45 的落盘扫描只扫应用写入的 `jmeter.log / run.json / summary.md / compare.md / metrics.csv`。

### CLI 用法（v2）

```text
perf-cli detect [--jmeter PATH] [--java-home DIR] [--json]
perf-cli run --script <a.jmx> [--threads N] [--loops N] [--ramp-up SEC]
             [--mode log|report] [--save|--no-save] [--save-log|--no-save-log] [--trial]
             [--out DIR] [--jmeter PATH] [--java-home DIR] [--extra-args "..."] [--json]
perf-cli runs list --script <a.jmx> [--out DIR] [--limit N] [--json]
perf-cli compare <baselineRunId> <currentRunId> [--out DIR] [--json]
perf-cli export <runId> [--which compare|metrics|summary|json] [--out DIR] [--json]
perf-cli --help
```

- 退出码：0 成功 / 2 用法错误 / 3 环境不可用 / 4 校验失败（含找不到运行记录、无对比快照） / 5 JMeter 退出码非 0 / 6 结果解析失败 / 7 被中断 / 8 序号分配或写盘失败。
- `--json` 时 stdout 只有最终单行 JSON、日志走 stderr；失败仍输出 `{ ok:false, error:{ code, message, exitCode } }`。
- 默认输出根：`--out` > `settings.jmeterOutDir` > `<DATA_DIR>/perf-runs`（后者自动创建）；设置与数据目录与 GUI 同口径（`PM_DATA_DIR` → `<userDataDir>/data-location.json` → `<userDataDir>`）。
- `--save` / `--no-save` 互斥，`--save-log` / `--no-save-log` 互斥（同时给 → 用法错误 2）；缺省按 `settings.jmeterSaveResult / jmeterSaveLog`（再缺省 `true`）。`--mode report` 时 `--save` 只表示保存结果制品（日志另由 `--save-log` 控制）。
- `--trial`：1×1 试跑，**有失败样本也退 0**（`passed:false`、`errors:N`、`firstFailure:{label,code}`、message 含「N 个样本失败」与首失败 label/code）；试跑未跑通（failed/invalid/interrupted/aborted）走原失败码映射。
- `export`：文件型导出写到该 run 目录（未给 `--out` 时）并回填 `run.json.artifacts` 对应字段（`compareMd / metricsCsv / summary`）；`--out` 到别处不回填；`--which json` 不落新文件（`--json` 输出记录本体单行）；`compare` 无快照 → `COMPARE_UNAVAILABLE/4`。
- `--extra-args` 原文不入任何输出（日志行按 token 打码，`run.json` 只存 `params.extraArgsHash`）。`runs prune` 子命令未实现（可延后；清理走 GUI / IPC `perf:prune`）。

### 四个必须记住的坑

1. **Windows 上 `.bat/.cmd` 不能直接 spawn**（`EINVAL`）。必须 `cmd.exe /c <bat> <args>`（`perf-runner` 统一处理）。
2. **停止要杀进程树**：`taskkill /PID <pid> /T /F`（非 Windows 杀进程组）。只 kill 父进程会留下 `java.exe` 继续跑。
3. **报告模式 `-o` 要求目录为空或不存在**：每个 run 目录下的 `report/` 都是新建的空目录，`result.jtl` 与 `run.json` 放在 `report/` **之外**（放进报告目录会被判「目录非空」）。旧版平铺的 `report-<时间戳>/` 已废弃。
4. **输出必须流式 + 限量**：按行推 `jmeter:output`（M3 起是批次信封），界面只保留最近 4000 行；完整日志流式落 `jmeter.log`（逐行过 `redactLine`，100 MB 上限截断）；引擎日志走 `-j <runDir>/jmeter-engine.log`（不脱敏，见上）。

### 线程数 / 循环次数覆盖

通过 `-Jthreads=N -Jloops=N` 传属性覆盖，**脚本里必须用 `${__P(threads,默认值)}` / `${__P(loops,默认值)}` 才生效**——
这是 JMeter 的约定，不是我们实现的限制；`run.json.params.threadsEffective / loopsEffective` 会如实记录覆盖是否生效（预检对未生效项给 `override` warn）。

### 权限与边界提示

- 只以**当前用户权限**在本机 spawn `java` / `jmeter`（`.bat` 经 `cmd.exe /c`）；不提权、不写系统目录、不改注册表/环境变量；输出目录必须存在且可写（预检会检查）。
- 子进程参数用数组传递（不拼 shell 字符串）；`jmxPath / jmeterPath / outDir` 只作为路径使用，经 `validate*` 检查后 spawn，不做动态 `require/eval`。
- 脚本不复制进应用（只记路径）；`extraArgs` 原文不落盘（只存 sha256）；日志/导出落盘前脱敏（`jmeter-engine.log` 例外并标注）。
- 打包版 CLI 必须 `ELECTRON_RUN_AS_NODE=1`；CLI 不碰 Electron 单实例锁 / 托盘 / 窗口。
- ⚠️ **不要**用真实 JMeter 对本机/内网/生产环境跑压测做回归——会真的打对方服务。需要人工验证时，用 `-Jthreads=1 -Jloops=1` 对测试环境的最小接口跑一次，或先点「试跑 1×1」。

### 回归方式：假 JMeter（不需要本机装 JMeter）

`scripts/ui-round10-test.js` 在临时目录造假 JMeter（`--version` 打 banner、按 `-l/-o/-j` 写 jtl/报告/引擎日志、打印 summary 与 GBK 行）与慢速假 JMeter（stop 用）。
**实测当前 67 条断言**（`结果：67 通过 / 0 失败`）：页面结构 / 命令回显 / 流式日志（批次信封 + 省略计数）/ GBK 解码 / 统计解析 / 新布局 `001/result.jtl`、`001/report/index.html`、`jmeter.log`、`jmeter-engine.log`、`run.json` 字段、`index.json.lastSeq` / 历史派生 / 三连跑与 stop→interrupted / 自动比对与结论横幅 / 运行记录页签（设为基线、导出 compare·metrics·summary）/ 删除二次确认（perf:run-delete）/ 清理 dry-run 预览与只删旧制品（perf:prune，AC-48）/ 预检一次列全与禁用开始运行（AC-46）/ 试跑 1×1 与首失败样本（AC-49）/ 保存开关 / 解析进度条 / omitted 超限提示 / 主题与毛玻璃四象限。

```bash
node scripts/ui-round10-test.js                 # 开发目录（先 npm run build:renderer）
USE_PACKED=1 node scripts/ui-round10-test.js    # 打包版（先 npm run pack）
```

`scripts/ui-jmxlib-test.js`（脚本库/模板/几何）当前 **22 条断言**（全 ✓ exit 0）：

```bash
node scripts/ui-jmxlib-test.js
```

`scripts/ui-bg-glass-test.js`（毛玻璃透明与页面异常）当前 **64 条断言**（`结果：64 通过 / 0 失败`）：

```bash
node scripts/ui-bg-glass-test.js
```

单测（`npm run test:unit`）：`perfStore / perfRunner / perfStream / perfCompare / perfRedact / perfEnv / perfCli / perfBigTraffic / perfPresets`。
其中 `perfRedact.test.ts` 锁脱敏规则（含命令行形态、`${…}` 保留、幂等、AC-45 落盘扫描样例），`perfRunner.test.ts` 用假 JMeter 集成覆盖生命周期、预检阻断、试跑、保存开关、自动比对与 AC-45 落盘扫描（`jmeter.log / run.json / summary.md / compare.md / metrics.csv` 无明文；`jmeter-engine.log` 例外 + `security.engineLogRedacted:false`）。

CLI 冒烟（不依赖 Electron）：

```bash
node electron/perf-cli.js detect --json
node electron/perf-cli.js run --script <a.jmx> --out <目录> --jmeter <jmeter.bat> --java-home <JDK目录> --json
node electron/perf-cli.js runs list --script <a.jmx> --out <目录> --json
node electron/perf-cli.js export <runId> --which summary --json
```

### 打包时的额外注意

`npm run pack` 会去下载 electron/winCodeSign，公司网络下会 `ETIMEDOUT`。先设：

```powershell
$env:ELECTRON_BUILDER_CACHE = "$env:LOCALAPPDATA\electron-builder\Cache"
```

`scripts/build-installer.js`（`npm run dist`）会自动探测这个目录，但 **`npm run pack` 不会**，要手动设。
