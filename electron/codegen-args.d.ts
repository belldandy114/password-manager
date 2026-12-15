/**
 * 声明文件：让 vitest 单测可以用正常具名 `import` 引用 `electron/codegen-args.js`
 * （元素库「录制」三通道的**纯函数层**，契约 `docs/契约-代码工具-1.39.md` §3）。
 *
 * ⚠️ 本声明的唯一真源是 `electron/codegen-args.js` 的 `module.exports`；改 .js 导出必须同步这里。
 * 本模块**不 require electron、不 spawn 任何进程**，所以能被 vitest 直接加载。
 */

/** 工作目录下的产物子目录（③-04） */
export declare const CODEGEN_DIR_NAME: string;
/** 没有合法工作目录时的回落目录名（挂在 `app.getPath('userData')` 下） */
export declare const CODEGEN_FALLBACK_DIR_NAME: string;
/** `url` 长度上限 */
export declare const CODEGEN_MAX_URL_LEN: number;
/** 预算（③-13：到点走优雅四步，`state` 落 `timeout`） */
export declare const CODEGEN_BUDGET: { readonly total: number };
/** 优雅窗口总等待上限（≤5s） */
export declare const CODEGEN_GRACE_STOP_MS: number;
/** `stop` 的回执上限（5s + 2s） */
export declare const CODEGEN_STOP_BUDGET_MS: number;
/** `state` 封闭五值（③-03） */
export declare const CODEGEN_STATES: readonly ['running', 'done', 'cancelled', 'timeout', 'failed'];
/** 请求 codegen 自行结束的方式标记（③-13 第 ① 步） */
export declare const CODEGEN_CLOSE_SCRIPT: string;

/** 错误码封闭集 8 码（③-03 / ③-08：不许自造） */
export declare const CODEGEN_ERR: {
  readonly badUrl: 'bad-url';
  readonly noNode: 'no-node';
  readonly noPlaywright: 'no-playwright';
  readonly busy: 'busy';
  readonly unknownRun: 'unknown-run';
  readonly spawnFailed: 'spawn-failed';
  readonly noResult: 'no-result';
  readonly internal: 'internal';
};

/** 逐码的用户可见文案 */
export declare const CODEGEN_ERR_TEXT: Record<string, string>;
/**
 * 白名单入参键（1.40 ADR-5 ②：2 → 3 项）。
 *
 * `accountAlias` 自 1.40 起是合法入参，但**只用于算桶键** —— 不进 spawn 参数、
 * 不进日志、不进产物、不进 vault、不进 IPC 回执。
 */
export declare const CODEGEN_INPUT_KEYS: readonly string[];
/** 账号别名的字符上限（与 `element-args.js` 的 `ALIAS_MAX_LEN` 同值 40） */
export declare const CODEGEN_ALIAS_MAX_LEN: number;

export type CodegenState = 'running' | 'done' | 'cancelled' | 'timeout' | 'failed';
export type CodegenErrCode = 'bad-url' | 'no-node' | 'no-playwright' | 'busy' | 'unknown-run' | 'spawn-failed' | 'no-result' | 'internal';

/**
 * `el:codegen-start` 的入参校验结果（白名单拷贝）。
 *
 * 1.40：`accountAlias` 有值时出现在出参里（只用于算桶键）；无值时**不出现该键**
 * —— 形状与 1.39 逐字相同，便于回滚。
 */
export declare function validateCodegenStart(input: unknown):
  | { ok: true; url: string; workDir: string; accountAlias?: string }
  | { ok: false; code: CodegenErrCode; error: string };

/** 产物目录：合法 workDir → `<workDir>/.pm-codegen`；否则 `<fallbackRoot>/codegen` */
export declare function codegenOutDirOf(p: {
  workDir?: string;
  fallbackRoot: string;
  isDir?: (p: string) => boolean;
}): string;

/** 产物文件名 `<YYYYMMDD-HHmmss>-<6hex>.js`（随机源 crypto） */
export declare function codegenFileName(p?: { now?: Date; rand?: () => string }): string;
/** `YYYYMMDD-HHmmss` 时间戳 */
export declare function stampOf(date?: Date): string;

/**
 * `playwright codegen` 的 argv（首项是 cli.js 路径；可执行文件由调用方给 `node`）。
 *
 * 1.40 ADR-5 ①：`profileDir` 非空时加 `--user-data-dir <桶目录>`（录制与试跑/体检共用登录态）；
 * 为空时**整条省略**，输出与 1.39 逐字相同（便于回滚）。
 *
 * 1.48 契约 §5.1：新增可选 `target`（缺省 `'javascript'`）。`'javascript'`（或未传）字节与 1.39 逐字一致；
 * `'java'` 位序相同、仅值变（A4 回灌本期不实现，纯函数须能接收）。
 */
export declare function buildCodegenArgs(p: {
  cliPath: string;
  channel?: string;
  target?: 'javascript' | 'java';
  outputPath: string;
  url: string;
  profileDir?: string;
}): string[];

/** 收尾事件 → `state`（③-08a：只产 state，不造 code） */
/** 录制启动失败的 kind 表（封闭集 + unknown 兜底），键见 CODEGEN_FAIL_KINDS */
export declare const CODEGEN_FAIL_KINDS: Record<string, { text: string; nextStep: string }>;

/** 子进程收尾 → 失败归因（纯函数）：退出码 0 + 有产物 + 非秒退 是唯一 ok:true 路径 */
export declare function classifyCodegenSpawnFailure(input: {
  exitCode?: number | null;
  signal?: string | null;
  tail?: string;
  elapsedMs?: number;
  hasOutput?: boolean;
}): { ok: boolean; kind: string; text: string; nextStep: string; quick: boolean; exitCode: number | null };

export declare function codegenStateOf(ev: {
  cancelled?: boolean;
  timedOut?: boolean;
  exitCode?: number | null;
  hasOutput?: boolean;
}): Exclude<CodegenState, 'running'>;

/** `<workDir>/node_modules` 里的 CLI 候选 */
export declare function cliCandidates(workDir: string): string[];
/** 由 `playwright/index.js` 推出同目录的 `cli.js` */
export declare function cliFromMain(mainPath: string): string;

/** 三级解析（①② 本地优先；③ 走 `require.resolve` 的 dirname/cli.js）；全失败 → 空串 */
export declare function resolvePlaywrightCli(p: {
  workDir?: string;
  globalRoot?: string;
  resolve?: (id: string, opts: any) => string;
  exists?: (p: string) => boolean;
}): string;

/**
 * 1.39.0（评审 S-01）：读录制产物的**唯一实现**（handler 与真机验证脚本共用）。
 * 失败码只用 8 码封闭集里的 `no-result` / `internal`。
 */
export declare function readCodegenArtifact(p: {
  file: string;
  cap: number;
  stat?: (p: string) => { isFile: () => boolean; size: number };
  read?: (p: string, enc: string) => string;
}): { ok: true; text: string; bytes: number } | { ok: false; code: 'no-result' | 'internal' };

/**
 * 1.39.0（评审 AR2-01）：`el:codegen-status` 的 `data` 整形（唯一实现）。
 * 必须回 `runId` —— `el:codegen-read` 的唯一入参就是它。
 */
export declare function codegenStatusDataOf(session: {
  runId?: string;
  state: CodegenState;
  outputPath?: string;
  error?: string;
  via?: string;
  channel?: string;
  failure?: {
    kind: string;
    exitCode?: number | null;
    elapsedMs?: number;
    nextStep?: string;
    tail?: string;
    logPath?: string;
  };
}): {
  state: CodegenState;
  runId?: string;
  outputPath?: string;
  error?: string;
  failure?: { kind: string; exitCode: number | null; elapsedMs: number; nextStep: string; tail: string; logPath: string };
  via?: string;
  channel?: string;
};

/** 1.39.0（评审 AR2-01 补充）：录制启动的解锁门槛（fail-closed：拿不到状态即拒绝） */
export declare function codegenStartGate(deps: { isUnlocked?: () => boolean } | null):
  | { ok: true }
  | { ok: false; code: 'busy'; error: string };

/** 1.39.0（评审 N2）：子进程日志白名单前缀（只有这两类能进 app.log） */
export declare const CHILD_LOG_ALLOW: readonly string[];

/** 1.39.0（评审 N2）：按行切分 + 白名单过滤（带半截行缓冲） */
export declare function splitChildLog(prev: string, chunk: string): { lines: string[]; rest: string };

/* ================================================================== *
 * 1.48 · 录制引擎增强（契约 `docs/契约-录制升级-1.48.md` v2 §10）
 * 全部可注入 fs/probe/trySpawn，不 require electron、不 spawn、不执行 pom 绑定。
 * ================================================================== */

/** 引擎 via 封闭集（3 值） */
export declare const RECORDER_VIAS: readonly ['node-local', 'node-global', 'jar'];
/** 宽限期默认值（node 3000 / jar 20000） */
export declare const GRACE_MS_BY_VIA: { readonly node: number; readonly jar: number };
/** `[engine]` 行 phase 封闭集 */
export declare const ENGINE_PHASES: readonly ['spawn', 'exit', 'timeout'];

export type RecorderVia = 'node-local' | 'node-global' | 'jar';

/** 三级候选：`{via, cliPath?/jarClasspath?/jarSource?, printable}`；诊断项带 `resolved:false` + `reason` */
export declare interface RecorderCandidate {
  via: RecorderVia;
  cliPath?: string;
  jarClasspath?: string;
  jarSource?: 'm2' | 'project';
  printable: string;
  /** 解析期就判不可用的诊断项（不 spawn）；pickEngine 直接记 fail */
  resolved?: boolean;
  /** 失败原因值域（§3.5）：no-local-pkg/no-global-pkg/no-home/no-repo/no-usable-jar/no-project/no-pom/pom-bad/no-playwright-dep */
  reason?: string;
  repoPath?: string;
  projectDir?: string;
  workDir?: string;
}

/** 单级候选结果（`pickEngine` / `aggregateRecorderFailure` 的入参形状） */
export declare interface CandidateResult {
  via: RecorderVia;
  ok: boolean;
  reason?: string;
  jarSource?: 'm2' | 'project';
  repoPath?: string;
  projectDir?: string;
  workDir?: string;
  printable?: string;
}

/** 该 via 的启动宽限期（毫秒，可注入覆盖） */
export declare function graceMsByVia(via: RecorderVia, overrides?: { node?: number; jar?: number }): number;

/** semver `major.minor.patch` 数值比较：-1 | 0 | 1 */
export declare function compareVersions(a: string, b: string): -1 | 0 | 1;

/** A1 候选有序列表（纯推导，不 spawn、不执行 pom） */
export declare function resolveRecorderCandidates(p: {
  workDir?: string;
  home?: string;
  javaExe?: string;
  projectDir?: string;
  exists?: (p: string) => boolean;
  readFile?: (p: string, enc?: string) => string;
  readdir?: (p: string) => string[];
  resolve?: (id: string, opts: any) => string;
  globalRoot?: string;
}): RecorderCandidate[];

/** 遍历候选 → 首个 alive 胜出；把真实 spawn 剥离出单测 */
export declare function pickEngine(
  candidates: RecorderCandidate[],
  probe: (candidate: RecorderCandidate) => Promise<'alive' | 'fail'>,
): Promise<{ won: RecorderCandidate | null; results: CandidateResult[]; graceMsUsed: number }>;

/** channel 序列（有序、去重、长度 0~2） */
export declare function channelOrderOf(
  prefer: 'auto' | 'chrome' | 'edge' | '',
  hasBrowser: (id: 'chrome' | 'msedge') => boolean,
): Array<'chrome' | 'msedge'>;

/** 逐 channel 尝试 + plain 兜底（tryPlain 可选，让 plain 也进纯函数可测面） */
export declare function pickChannel(
  order: Array<'chrome' | 'msedge'>,
  trySpawn: (channel: string) => Promise<'alive' | 'fail'>,
  tryPlain?: () => Promise<'alive' | 'fail'>,
): Promise<{ won: 'chrome' | 'msedge' | 'plain' | null; tried: string[]; fellToPlain: boolean }>;

/** 全败聚合（取代把聚合塞进 classify）：内部调 buildNoRecorderNextStep */
export declare function aggregateRecorderFailure(candidateResults: CandidateResult[]): { kind: 'no-recorder'; nextStep: string };

/** 全败 nextStep 拼装（三段 + 三条命令，路径经脱敏） */
export declare function buildNoRecorderNextStep(candidateResults: CandidateResult[]): string;

/** 元字符校验：`{ok:true}` 或 `{ok:false, value, char}` */
export declare function assertNoShellMeta(values: string[]): { ok: true } | { ok: false; value: string; char: string };

/** `.cmd`/`.bat` 固定包装（cmd /d /s /c <exe ...argv>），不拼 shell 字符串 */
export declare function buildSpawnInvocation(exe: string, argv: string[]):
  { file: string; args: string[]; shell: false; windowsVerbatimArguments?: true };

/** 仅对进 cmd.exe 命令行的值做 cmd 分隔符校验（& | ^ < > " %）；plain 路径不得调用 */
export declare function assertNoCmdMeta(values: string[]): { ok: true } | { ok: false; value: string; char: string };

/** `[engine]` 行（固定模板 + 字段白名单，禁 tail/URL） */
export declare function formatEngineLogLine(rec: {
  via?: string;
  phase?: 'spawn' | 'exit' | 'timeout';
  exitCode?: number | null;
  elapsedMs?: number;
  kind?: string;
}): string;

/** 把绝对路径脱敏成 `<路径>` 占位（不泄露盘符/用户名/UNC）；相对路径原样 */
export declare function maskPathOnly(s: string): string;

/** 只读解析 pom.xml 里 playwright 依赖的版本号（含 ${prop} 占位）；解析不到 → 空串 */
export declare function parsePlaywrightVersionFromPom(pom: string): string;

/** 取候选/诊断项的失败 reason（诊断项自带 reason，可用候选按 via 推导粗值） */
export declare function candidateReason(cand: RecorderCandidate | { via?: string; reason?: string; jarSource?: 'm2' | 'project' }): string;
