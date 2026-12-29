# M1 任务书 · 运行内核 + CLI 骨架（v2 范围 A）

> 依据：[需求规划-压力测试.md](<./需求规划-压力测试.md>) v2 §11 M1；[验证-M0-命令行形态.md](<./验证-M0-命令行形态.md>)。
> 范围：**只做运行中心**（不做向导 R-11～R-15；不做对比 UI = M2；不做流式安全 = M3）。
> 交付口径：① 纯 Node 内核抽出（GUI 与 CLI 共用）；② CLI `detect / run` + 退出码 + `--json`；③ 序号分配 + run 目录 + `run.json`；④ 脱敏器；⑤ 现有回归全绿（r10 断言随新落盘布局同步更新）。
> **进度（2026-12-29）**：M0 已完成（[验证记录](<./验证-M0-命令行形态.md>)，Q1 取 B 已实测可行）。M1 已开工：**T2 perf-store ✅、T3 perf-redact ✅**（各 9 条单测共 18 条通过；`npm run typecheck` 通过；`node --check` 通过）；**T1 / T4 / T5 / T6 待做**。新增模块为纯增量，尚未改动现有 `ipc-jmeter.js` / 回归脚本。

## 0. 文件边界（谁可以改什么）

| 文件 | 动作 | 归属 |
|---|---|---|
| `electron/perf-env.js` + `.d.ts` | 新建：环境探测（纯 Node，不 require electron） | T1 |
| `electron/perf-store.js` + `.d.ts` | 新建：序号 / run 目录 / `run.json` / `index.json` | T2 |
| `electron/perf-redact.js` + `.d.ts` | 新建：脱敏纯函数 | T3 |
| `electron/perf-runner.js` + `.d.ts` | 新建：一次运行的完整生命周期（spawn / 流式 / 停止 / 结束解析 / 落盘） | T4 |
| `electron/perf-cli.js` | 新建：CLI 入口（detect / run） | T5 |
| `electron/ipc-jmeter.js` | 改：缩成适配器，委托 perf-env / perf-runner / perf-store；保留全部现有 channel 名与返回形状 | T6 |
| `scripts/ui-round10-test.js` | 改：断言改到新落盘布局（run 目录 / `result.jtl` / `jmeter.log` / `report/index.html`），条数不减少 | T6 |
| `scripts/ui-jmxlib-test.js` | 只检查是否受影响；有断言依赖旧命名则同步改 | T6 |
| `src/utils/__tests__/perf*.test.ts` | 新增单测（env / store / redact / runner 能力范围内） | 各任务 |
| `electron/preload.js` / `src/types.ts` | 仅当 IPC 返回形状变化时改（M1 期望不改） | T6 |

**不动**：`electron/jmeter-args.js` 的既有导出签名（`pickPaths` 等保留给现有单测；新布局走 `perf-store` 新函数）；`src/pages/PerfTest.tsx` 的类名 / 页签默认 / 裁切契约（r10 断言）；`electron/jmx-script.js`（向导已移出本期）。

## 1. 任务清单（按依赖顺序）

### T1 · perf-env：环境探测纯 Node 模块
- **输入**：`ipc-jmeter.js` 里现有的 `runCmd / detectFromPath / detectFromCommonDirs / tryJavaHome / javaHomeCandidates / detectJava`；`electron/jmeter-args.js` 的 `validateJavaHome / validateJmeterPath`。
- **产出**：`electron/perf-env.js` 导出 `detectJava(settingsJavaHome) → Promise<{ok,home,exe,version,source,envHome,envHomeOk,candidates[]}>`、`detectJmeter({settingsJmeterPath, settingsJavaHome}) → Promise<{ok, path, version, source, candidates[], java}>`、`parseJmeterVersion(text) → string`。**逻辑照搬，不改判定**（每个 JDK 候选真跑 `java -version`；`.bat/.cmd` 走 `cmd.exe /c`；PATH 的 javapath shim 判不可用）。
- **新增**：`parseJmeterVersion`（按 M0 结论：banner 末行版本 token；解析失败返回 `''`）；`detectJmeter` 在 PATH / 常见目录候选上可选择性读版本（失败不阻断）。
- **验收**：
  - 单测：临时目录造假 `java.cmd`/`jmeter.bat`（正向 + 损坏），坏 shim 被拒、合法通过、`envHome` 无效时提示；`parseJmeterVersion` 覆盖 5.4.3 / 5.6.3 样本与垃圾输入。
  - `grep electron/perf-env.js` 无 `require('electron')`。
  - `ipc-jmeter.js` 改为从 perf-env 取探测函数后，`jmeter:detect` 返回形状逐字段不变。

### T2 · perf-store：序号 / run 目录 / run.json / index.json ✅ 已完成
- **契约**（纯函数 + 薄 fs）：
  - `scriptKeyOf(jmxPath)`：取脚本基名（去扩展名、非法字符换 `_`、≤40 字符）+ `-` + 8 位路径短哈希（sha1(规范化绝对路径小写)，取前 8 位）。同一脚本稳定、不同目录同名脚本不撞（取代方案 A 的「同名加 hash 后缀」——统一带短哈希，避免「先到先得不带、后来带」的不确定）。
  - `allocateSeq(outRoot, scriptKey)`：读 `<outRoot>/<scriptKey>/index.json` 的 `lastSeq`（缺失/损坏按 0）→ 扫目录数字子目录取 max → `seq = max+1` → 用 `mkdirSync(dir)` 原子占位（EEXIST 则 seq+1 重试，≤10 次）→ 回写 `index.json`（`{ lastSeq, scriptKey, updatedAt }`）→ 返回 `{ seq, dir }`。删除不回收、不回退。
  - `runLayout(outRoot, scriptKey, seq)`：`<outRoot>/<scriptKey>/<pad3(seq)>/` 下的固定名：`run.json`、`result.jtl`、`jmeter.log`、`jmeter-engine.log`、`report/`（mode=report 时）。
  - `writeRunJson(runDir, record)`：临时文件 → rename 原子写；`readRunJson(runDir)` 容错读。
  - `buildRunRecord({...})`：按需求文档 §5.1 的 `schema:1` 字段集（schema / runId / seq / script{key,name,path,hash} / params / startedAt / endedAt / durationMs / status / exitCode / saved / artifacts / metrics / metricsSource / appVersion）。
- **验收**：
  - 单测：连跑 3 次得到 `001/002/003`；删 `002` 后下一次是 `004`；两个顺序调用不撞；`index.json` 损坏时按目录恢复；`writeRunJson` 原子写（失败不破坏旧文件可由注入模拟）。
  - 对应需求 AC-07 / AC-08；脚本 key 稳定性（同路径同 key、异路径同名不同 key）。

### T3 · perf-redact：脱敏纯函数 ✅ 已完成
- **产出**：`redactLine(line)` / `redactText(text)`：把 `Authorization`、`Cookie`、`Set-Cookie`、`password`、`token`、`secret`、`apiKey` 等键的值、以及手机号 / 身份证 / 邮箱形态打码（保留前 3 后 2 可配）；不改 `${变量}` 引用；幂等（对已打码的串再打一次结果不变）。
- **验收**：单测覆盖 6 类敏感值 + 幂等；落盘日志走 `redactLine`（T4 接入）；`run.json` 不存请求/响应体。

### T4 · perf-runner：一次运行的完整生命周期（纯 Node）
- **产出**：`createPerfRunner({ loadSettings, outDirDefault, appVersion }) → { run(opts, {onLine, onDone}) , stop(), status() }`（单进程内只允许 1 个运行，与现有语义一致）。
- **run 流程**：校验 jmeter / jmx / outDir → `perf-store` 分配序号与布局 → 写 `run.json` 初版（status=running）→ 探测 Java（`perf-env`）→ `buildJmeterArgs`（`-n -t jmx -l result.jtl -j jmeter-engine.log [-e -o report] [-Jthreads/-Jloops]`；`-j` 指向 run 目录）→ spawn（`.bat/.cmd` 走 `cmd.exe /c`；`cwd` = jmx 所在目录；env `JAVA_HOME/JRE_HOME` 指向可用 JDK）→ 逐行解码（现有 `decodeOutputLine`）→ `onLine` 回调 + 内存环形缓冲（4000 行）→ 同时把（脱敏后的）行流式 append 到 `jmeter.log`（**R-21 的日志流式写盘在本任务先做**，按行写、单行截断 8 KB、100 MB 上限）→ 退出：解析 `result.jtl`（M1 可先沿用现有 `parseJtl(fs.readFileSync)`，M3 换流式）失败回退 `parseSummary` → 写 `run.json` 终版（status/exitCode/metrics/metricsSource/artifacts/compare 留空，M2 填）→ 调 `onDone`。
- **stop()**：现有 `taskkill /PID /T /F`（非 Windows 用进程组 kill）；运行被停后 `run.json` 记 `status:"interrupted"`。
- **不依赖 Electron**：不 require electron、不 send webContents。
- **验收**：假 JMeter（fake .cmd → node 假脚本）集成测试：一次 report 模式 run → `run.json` 字段齐全、`result.jtl`/`jmeter.log`/`jmeter-engine.log`/`report/index.html` 在 run 目录内、`onLine` 收到流式行、`onDone` 的 stats 与现有口径一致（12 字段 + computeMetrics 可选）；连续两次 run → seq 001/002；stop 能杀进程树（假脚本 sleep）；`--json` 化在 T5。

### T5 · perf-cli：CLI 入口
- **产出**：`electron/perf-cli.js`（shebang 非必需），子命令：
  - `detect [--json]`：探测 JDK / JMeter（`perf-env`）；`--jmeter PATH --java-home DIR` 可覆盖本次；读设置按 M0 第 3 条逻辑（`PM_DATA_DIR` → `data-location.json` → 默认 userData）；`--json` 输出单行 JSON。
  - `run --script <a.jmx> [--threads N] [--loops N] [--mode log|report] [--save] [--out DIR] [--jmeter PATH] [--java-home DIR] [--json]`：跑一次运行（`perf-runner`）；stdout 逐行流式；`--json` 时最终摘要单行 JSON 到 stdout、日志走 stderr；退出码按需求文档 R-01 表（0 成功 / 2 用法 / 3 环境 / 4 校验 / 5 jmeter 失败 / 6 解析失败 / 7 中断 / 8 序号或写入失败）。
  - `--save` 语义（R-02 / Q5）：默认按保存制品（jtl + report + log）落 run 目录；不带 `--save` 时……M1 为简化：**`--save` 不传也照常保存**（与 GUI 默认开保存一致），`--save` 显式写也可接受（不报错）；「不保存」模式的临时目录清理放到 M2/M4 再落（记在 M1 限制里）。
- **验收**：`node electron/perf-cli.js detect --json` 在无 JMeter 环境下返回退出码 3 并在 JSON 里给出原因；在伪造 PATH / `--jmeter` 指向假 jmeter 的临时环境下 `run` 返回 0、run 目录结构正确、退出码 5/6 分支各有测试；stdout 流式行与 `--json` 摘要可被重定向捕获。

### T6 · ipc-jmeter 适配 + 回归更新
- **产出**：`ipc-jmeter.js` 的 `jmeter:run/stop/status` 委托 `perf-runner`；`jmeter:detect` 委托 `perf-env`；运行历史仍写 `jmeter-history.json`（M2 再由 `run.json` 接管历史）；`jmeter:pick-* / defaults / remember / analyze-jtl / history / history-clear / open-path` 不变。
- **输出字段**：`jmeter:done` 仍发 `{ runId, code, ok, stats, statsFrom, jtlPath, reportDir, logPath }`（UI 现有消费不动）；新增可选字段 `seq / runDir / runJsonPath`。
- **回归**：`scripts/ui-round10-test.js` 断言改为新布局：`outDir/<scriptKey>/001/result.jtl`、`.../jmeter.log`、`.../report/index.html`、第二次 run 不撞报告目录（`002/`）、stop 杀树、流式日志、统计解析仍绿；条数（14）不减少。`ui-jmxlib-test.js` 确保不受影响。
- **出口**：`npm run test:unit` 全绿；`node scripts/ui-round10-test.js` 全绿（先 `npx vite build`）；`npm run typecheck` 通过；`node --check` 过所有新增/改动的 `electron/*.js`；AC-02 / 03 / 07 / 08。

## 2. 顺序与并行

1. T1、T2、T3 互不依赖，可并行（纯函数 + 单测）。
2. T4 依赖 T1/T2/T3。
3. T5 依赖 T1/T4。
4. T6 依赖 T4/T5；最后跑全量回归 + 门。
5. 单一成员串行亦可：T2 → T1 → T3 → T4 → T5 → T6。

## 3. 风险 / 注意（已踩坑与预判）

- **r10 断言与新布局**：现有 `scripts/ui-round10-test.js` 断言 `outDir` 下直接出现 `<脚本名>-<日期>.jtl`、`jmeter-<日期>.log`、`report-<日期>/`。新布局是 `<outDir>/<scriptKey>/<seq>/…` → T6 必须同批改断言，并保留「连续运行不撞报告目录」「停止杀树」「流式日志」等行为断言；改断言前先跑一次旧断言确认基线。
- **`-o` 目录必须新/空**：新布局下 report 目录 `…/<seq>/report` 每次都是新目录，天然满足；`run.json` 与 `result.jtl` 放 `report` **之外**（同 run 目录），否则会被 JMeter 以「目录非空」拒绝。
- **`jmeter.log` 同名校验**：现有 `pickJmeterLogPath` 生成 `jmeter-<stamp>-engine.log`；新布局固定名 `jmeter-engine.log` 在独立 run 目录里，不冲突；`-j` 继续显式传。
- **GUI 行为不变**：`PerfTest.tsx` 依赖 `jmeter:done` 与 `jmeter:status` 形状；适配器不改变这两者的字段（新增字段可加不可删）。`jmeter:defaults` / `remember` 仍读写 `jmeterOutDir` / `jmeterLastJmx`。
- **旧历史迁移**：M1 不动 `jmeter-history.json` 的结构（M2 再迁）。
- **打包路径**：CLI 放 `electron/perf-cli.js`（`files` 已含 `electron/**`），不放 `scripts/`。
- **测试纪律**：回归用假 JMeter；不得用真实 JMeter 打内网/外网；真实 JMeter 仅在发布前对本地桩 1 线程 1 循环手测。

## 4. M1 验收对照

| 需求 / AC | 落点 |
|---|---|
| AC-02 CLI run（--threads/--loops/--save…）返回 0、stdout 可见、run 目录含 jtl/日志/run.json | T4 + T5 |
| AC-03 CLI 环境缺失返回 3 + 可操作提示 | T1 + T5 |
| AC-07 同一脚本连跑 3 次 → 001/002/003，run.json 的 seq 与目录名一致 | T2 + T4 |
| AC-08 删 002 后再跑 → 004 | T2 |
| AC-05/06 保存开关（GUI） | 不在 M1 强制（M2/M4 补 `--no-save` 与之对应的 GUI 开关）；M1 默认保存 |
| 现有 r10（14 条）/ ui-jmxlib 回归全绿 | T6 |
