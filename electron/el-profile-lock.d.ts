/**
 * 声明文件：让主进程 / 渲染层单测可以用正常具名 `import` 引用
 * `electron/el-profile-lock.js`（登录态 profile 的**唯一锁源**，契约 v2 §3.5 / §9.1）。
 *
 * 该模块不加载 Electron、不 require element-args，纯内存 Map，所以能被 vitest 直接 require。
 * ⚠️ 本声明的唯一真源是 `electron/el-profile-lock.js` 的 `module.exports` 与
 * `createProfileLock()` 的返回对象；改 .js 导出必须同步这里。
 */

/** 忙文案（与 `electron/element-args.js` 的 `ERR.busy` 逐字相同，同源单测锁死） */
export declare const BUSY_TEXT: string;
/**
 * 占用类型白名单（`openSessions()` 的 `kind` 只会是这里的值）。
 *
 * 1.39.0（契约 ③-11a / 裁决 C2）：由 `['trial','auth']` **additive 扩展**为
 * `['trial','auth','hit','codegen']`。为什么四值而不是三值：`auth`（体检）是 1.37 已交付的
 * 既有值，删它属破坏性变更；`hit`（点验）本轮**只进枚举与声明、不产生该 kind 的会话**
 * （点验仍用独立 profile、不受桶锁约束，C4：隔离是有意的，不改）。
 * 消费方（`el:profile-bucket` 的 `openSession.kind`）必须按「未知值降级处理」写。
 */
export declare const LOCK_KINDS: Array<'trial' | 'auth' | 'hit' | 'codegen'>;
/**
 * 锁键分隔符（NUL `\u0000`）。
 *
 * 原先用 `'#'`：根路径含 `#`（如 `C:/a#b`）时，`C:/a` 的「整根是否被占」判定会误配到
 * `C:/a#b` 下的桶锁（review-code R3 第二半）。NUL 在路径里不可能出现，故用作分隔符。
 */
export declare const KEY_SEP: string;

/**
 * 锁键的路径归一（review-code R3 主修）。
 *
 * `path.resolve` 收敛 `..`、重复/尾分隔符与分隔符方向；**仅 win32** 转小写
 * （Windows 文件系统大小写不敏感），POSIX 保持大小写敏感（`/data` 与 `/Data` 是不同目录）。
 */
export declare function normalizeLockRoot(root: string, platform?: string): string;

/** 锁被占：立即返回，**不排队、不静默等待** */
export interface LockBusy {
  ok: false;
  code: 'busy';
  error: string;
}

/** 拿到锁并跑完了 `fn` */
export interface LockOk<T> {
  ok: true;
  value: T;
}

/** 该根下正在跑的桶（`el:profile-bucket op:'list'` 的 `openSession`） */
export interface LockOpenSession {
  hash: string;
  /** ISO 时间串 */
  since: string;
  kind: 'trial' | 'auth' | 'hit' | 'codegen';
}

export interface ProfileLock {
  /** 持**该桶锁**跑 fn（试跑 / 体检 / 迁移 / 删单桶）；忙立即回 busy */
  withBucket<T>(root: string, hash: string, fn: () => T | Promise<T>, kind?: 'trial' | 'auth' | 'hit' | 'codegen'): Promise<LockOk<T> | LockBusy>;
  /** 持**根锁**跑 fn（整根清理 / 索引重建）；与该根下所有桶锁互斥 */
  withRoot<T>(root: string, fn: () => T | Promise<T>): Promise<LockOk<T> | LockBusy>;
  /** 只查不占：不给 hash = 问整根；给了 = 问那一桶 */
  isBusy(root: string, hash?: string | null): boolean;
  /** 忙文案（= `BUSY_TEXT`） */
  busyText(): string;
  /** 该根下正在跑的桶（界面据此把按钮置灰） */
  openSessions(root: string): LockOpenSession[];
  /** 只给测试用：清空占用 */
  clear(): void;
}

/** 造一把锁（工厂形态：需要独立的两把锁时不必再建模块）；`platform` 只给单测做跨平台断言 */
export declare function createProfileLock(opts?: { platform?: string }): ProfileLock;

/** 生产单例（`electron/ipc-element.js` 只 require 这一份） */
export declare const profileLock: ProfileLock;
