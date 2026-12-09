/**
 * `scripts/lib/probe-app.js` 的类型声明（CJS 模块，供 `src/**` 的单测 import 时过 tsc）。
 *
 * **与 `probe-app.js` 同源**：这个文件只是那一份实现的声明，改动/新增/删除导出必须同步改这里，
 * 否则 `npx tsc --noEmit` 会红（TS7016 消失，但会出现 TS2305「模块没有导出成员」）。
 *
 * 来历（别删这段）：这是 **X1（t4）的漏项** —— 它新增了 `src/utils/__tests__/probeApp.test.ts`（32 条断言），
 * 但那条任务的 verify 只有 `node --check` + `vitest`，**没跑 `npx tsc --noEmit`**，
 * 于是「JS 模块没有声明」这件事在任何门里都看不见，却把全局 tsc 打红。
 * 由 X3（t6）补齐，并已按队长裁决把本文件加进 t6 的 inScope。
 *
 * 口径：**导出面全覆盖**（`module.exports = { … }` 的每一项都在），不只写被断言用到的那几个子集 ——
 * 只写子集的话，下次别处 import 又报 TS7016/T2305。
 */

/* ---------------- ① 动作 ---------------- */

export interface ProbeLaunchOptions {
  /** 被测 exe 路径，缺省 `node_modules/electron/dist/electron.exe` */
  exe?: string;
  /** 临时根目录前缀（必须 `pm-` 开头，否则 cleanup 拒绝删除），缺省 `pm-probe-` */
  prefix?: string;
  /** 追加/覆盖的环境变量（`PM_DATA_DIR` 由本函数写入） */
  env?: Record<string, string>;
}

/** `/json/list` 里的页面目标 */
export interface ProbePageTarget {
  id: string;
  type: string;
  url: string;
  webSocketDebuggerUrl: string;
}

export interface ProbeHandle {
  child: unknown;
  exe: string;
  args: string[];
  /** 唯一临时根（`PM_DATA_DIR`） */
  ud: string;
  dataDir: string;
  /** `<ud>/chromium`（`--user-data-dir`） */
  profileDir: string;
  port: number;
  target: ProbePageTarget | null;
  wsUrl: string;
  browser: string;
}

export interface ProbeAttachOptions {
  /** 额外 enable Page 域（截图 / 布局用） */
  page?: boolean;
  viewport?: { w?: number; h?: number };
  /** 仅单测注入：替代全局 WebSocket */
  WebSocketImpl?: unknown;
}

/** `attach()` 拿到的 CDP 客户端 */
export interface ProbeClient {
  ws: unknown;
  send: (method: string, params?: Record<string, unknown>) => Promise<any>;
  /** 求值（异常会打印 EX 诊断，不回抛） */
  ev: (expr: string, extra?: Record<string, unknown>) => Promise<any>;
  /** 轮询求值直到真值或超时 */
  waitFor: (expr: string, ms?: number) => Promise<boolean>;
  /** 截图，返回写入的路径 */
  shot: (file: string, fullPage?: boolean, vp?: { w?: number; h?: number }) => Promise<string>;
  close: () => void;
  state: unknown;
}

export interface ProbeKillResult {
  ok: boolean;
  pid: number;
  killed: boolean;
  state: 'gone' | 'alive' | 'unknown';
  /** 归属校验没过时为 true（此时一次 kill 都不调） */
  refused?: boolean;
  why?: string;
  line?: string;
}

/**
 * 「够用就行」的客户端形状：`cleanup()` 只调 `close()`、`restorePomPages()` 只调 `ev()`。
 * 单测/脚本经常传一个最小桩（`{ close(){ return 0 } }`），所以这两处按结构最小化声明，
 * 不要逼调用方造一个完整的 `ProbeClient`。
 */
export interface ProbeClientPartial {
  close?: () => unknown;
  ev?: (expr: string, extra?: Record<string, unknown>) => Promise<any>;
}

export interface ProbeCleanupOptions {
  child?: { pid?: number } | null;
  server?: { close?: () => void } | null;
  /** 活的 CDP 客户端：先 `restorePomPages()` 还原被整表覆盖的元素库，再关掉 */
  client?: ProbeClientPartial | null;
  /** 临时根；不在本次 `mkTempRoot` 名单里则**拒绝删除** */
  ud?: string;
  /** 杀进程前的归属校验用的 profileDir（缺省 `<ud>/chromium`） */
  profileDir?: string;
}

export interface ProbeCleanupResult {
  ok: boolean;
  error?: string;
  notes: string[];
  actions: number;
  actionNames: string[];
}

export interface ProbeUnlockOptions {
  password?: string;
  hint?: string;
  timeout?: number;
  dismissOnboarding?: boolean;
}

export interface ProbeUnlockResult {
  isSetup: boolean;
  unlocked: boolean;
}

export interface ProbeSeedResult {
  ok: boolean;
  before?: number;
  after?: number;
  error?: string;
}

export interface ProbeRestoreResult {
  ok: boolean;
  restored: boolean;
  reason?: string;
  before?: number;
  error?: string;
}

export declare function launch(opts?: ProbeLaunchOptions): Promise<ProbeHandle>;
export declare function attach(wsUrl: string, opts?: ProbeAttachOptions): Promise<ProbeClient>;
export declare function killApp(
  child: { pid?: number; exitCode?: number | null; signalCode?: string | null } | null | undefined,
  opts?: { profileDir?: string; profile?: string },
): Promise<ProbeKillResult>;
export declare function cleanup(opts?: ProbeCleanupOptions): Promise<ProbeCleanupResult>;
export declare function unlock(client: ProbeClient, opts?: ProbeUnlockOptions): Promise<ProbeUnlockResult>;
export declare function openElementLib(client: ProbeClient, opts?: { timeout?: number }): Promise<boolean>;
/** 整表覆盖 `pomPages`（破坏性；覆盖前会备份，退出时 `cleanup()` 还原） */
export declare function seedPomPages(client: ProbeClient, pages: any[]): Promise<ProbeSeedResult>;
export declare function restorePomPages(client: ProbeClientPartial | null | undefined): Promise<ProbeRestoreResult>;
export declare function waitForDevToolsPort(profileDir: string, opts?: { budgetMs?: number }): Promise<number>;
export declare function assertChromiumEndpoint(port: number): Promise<{ status: number; browser: string }>;
export declare function waitForPageTarget(port: number, opts?: { budgetMs?: number }): Promise<ProbePageTarget>;

/* ---------------- ② 护栏与诊断 ---------------- */

export interface ProbeGate {
  ok: boolean;
  why?: string;
}

export declare function maskAbsPaths(s: unknown): string;
export declare function shortPath(p: unknown): string;
export declare function mkTempRoot(prefix?: string): string;
export declare function assertOwnTempRoot(ud: unknown): ProbeGate;
export declare function verifyOwnedPid(
  pid: unknown,
  opts?: { profileDir?: string; expectedExe?: string },
): { ok: boolean; why?: string; name?: string; cmd?: string };
export declare function killVerdict(line: string | null): { ok: boolean; state: 'gone' | 'alive' | 'unknown' };
/** 查不到 / 进程已退出 / 名字不像 exe → `''`（**不是** `null`） */
export declare function tasklistName(pid: unknown): string;
export declare function noSandboxEnabled(): boolean;
export declare function residueOf(prefixes: unknown): Array<{ prefix: string; count: number }>;
export declare function cleanupBanner(
  result: { ok?: boolean; actions?: number; actionNames?: string[]; notes?: string[] } | null | undefined,
): string;

/* ---------------- ③ 常量与工具 ---------------- */

export declare const ROOT: string;
export declare const EXE: string;
export declare const DIST_INDEX: string;
export declare const PW: string;
export declare const PW_INFO: { pw: string; note: string };
export declare const SEND_TIMEOUT_MS: number;
export declare const WS_OPEN_TIMEOUT_MS: number;
export declare const PORT_BUDGET_MS: number;
export declare const KILL_WAIT_MS: number;
export declare const SET_NATIVE_VALUE: string;
export declare function sleep(ms: number): Promise<void>;

/* ---------------- ④ 暂留的业务断言（下线条件见 probe-app.js 文件头 A-08 段） ---------------- */

export interface ProbeOwnershipResult {
  ok: true;
  dataDir: string;
  isCustom: boolean;
  hasApi: boolean;
  href: string;
  summary: string;
}

export declare function assertOwnership(
  client: ProbeClient,
  expectedDataDir: string,
): Promise<ProbeOwnershipResult>;
export declare function vaultInTempRoot(ud: unknown): boolean;
