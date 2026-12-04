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
 */
export declare function buildCodegenArgs(p: {
  cliPath: string;
  channel?: string;
  outputPath: string;
  url: string;
  profileDir?: string;
}): string[];

/** 收尾事件 → `state`（③-08a：只产 state，不造 code） */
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
}): { state: CodegenState; runId?: string; outputPath?: string; error?: string };

/** 1.39.0（评审 AR2-01 补充）：录制启动的解锁门槛（fail-closed：拿不到状态即拒绝） */
export declare function codegenStartGate(deps: { isUnlocked?: () => boolean } | null):
  | { ok: true }
  | { ok: false; code: 'busy'; error: string };

/** 1.39.0（评审 N2）：子进程日志白名单前缀（只有这两类能进 app.log） */
export declare const CHILD_LOG_ALLOW: readonly string[];

/** 1.39.0（评审 N2）：按行切分 + 白名单过滤（带半截行缓冲） */
export declare function splitChildLog(prev: string, chunk: string): { lines: string[]; rest: string };
