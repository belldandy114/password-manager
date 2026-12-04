/**
 * 需求① 「启动免密 × 自动锁定」的 gate 判定（1.39.0 / 契约 §1.5、§1.7、§1.8）。
 *
 * **纯函数 + 常量**，不读 IPC、不碰 DOM、不落盘 —— 这样判定式可以被单测逐条钉住，
 * 而不是散在 `App.tsx` 的定时器回调里靠人看。
 *
 * 判定式固定为（契约 1.39-①-11，**不许加第四条件、不许放宽成「或」**）：
 *
 *   suppress = available === true && enabled === true && sessionOrigin === 'autologin'
 *
 * 三条缺一即照常锁定。为什么反向这么严：多抑制一次的代价是**秘密留在屏幕上**
 * （免密不可用 / 手输登录的会话永不锁定），少抑制一次只是多锁一次（用户点一下就好）。
 */

/** 本次会话是由谁建立的（契约 1.39-①-11a：渲染层内存状态，**不落盘**） */
export type SessionOrigin = 'autologin' | 'password' | null;

/**
 * `data-autolock-gate` 的取值（契约 1.39-①-12 / AC-AL-02/03 逐字断言）：
 * - `idle`：自动锁定生效（含「免密关」「available=false」「手输登录」三种）；
 * - `suppressed-autologin`：因**免密生效期**而暂停自动锁定；
 * - `suppressed-manual`：已手动锁定（抑制位为真），界面在登录页。
 */
export type AutoLockGate = 'idle' | 'suppressed-autologin' | 'suppressed-manual';

export const AUTOLOCK_GATE_ATTR_VALUES: readonly AutoLockGate[] = ['idle', 'suppressed-autologin', 'suppressed-manual'];

/** 界面提示文案（契约 ①-13 / ①-11d，**逐字**，AC-AL-07/11 按 textContent 全等断言） */
export const AUTOLOCK_NOTICE_TEXT = {
  /** gate = suppressed-autologin 时，设置页「自动锁定」块常显 */
  suppressed: '启动免密已开启，自动锁定不会触发。想恢复自动锁定，请先关闭启动免密，或点「立即锁定」。',
  /** available=false 且 enabled=true 时的安全兜底（AC-AL-07） */
  unavailable: '启动免密当前不可用（系统安全存储缺失），自动锁定照常生效',
} as const;

export interface AutoLockGateInput {
  /** `auth:auto-unlock-status` 的 `data.available`（单真源，契约 ①-01） */
  available: boolean;
  /** `auth:auto-unlock-status` 的 `data.enabled` */
  enabled: boolean;
  /** 本次会话来源（渲染层内存状态） */
  sessionOrigin: SessionOrigin;
  /** 当前是否已锁定（锁定时自动锁定定时器本来就不跑，gate 值用来说明「为什么在登录页」） */
  isLocked?: boolean;
}

export interface AutoLockGateResult {
  /** gate 的 DOM / 日志值（契约 ①-12） */
  gate: AutoLockGate;
  /** 是否抑制**自动锁定**（手动锁定永不受它影响） */
  suppress: boolean;
  /** 三个原值原样带出，供 `window.__pmAutoLock` 与回归断言 */
  available: boolean;
  enabled: boolean;
  sessionOrigin: SessionOrigin;
}

export function decideAutoLockGate(input: AutoLockGateInput): AutoLockGateResult {
  const available = input.available === true;
  const enabled = input.enabled === true;
  const sessionOrigin = input.sessionOrigin ?? null;
  const suppress = available && enabled && sessionOrigin === 'autologin';
  const gate: AutoLockGate = suppress
    ? 'suppressed-autologin'
    : (input.isLocked ? 'suppressed-manual' : 'idle');
  return { gate, suppress, available, enabled, sessionOrigin };
}

/**
 * 自动锁定档位的默认值与上限（毫秒）。
 *
 * `DEFAULT_AUTO_LOCK_DELAY_MS` = 设置页的默认 5 分钟：**`delayMs` 是脏值时的回落档**
 * （见 `normalizeAutoLockDelayMs` 的注释）。
 */
export const DEFAULT_AUTO_LOCK_DELAY_MS = 5 * 60 * 1000;
/** 设置页的合法区间是 `clamp(1,60)` 分钟（`Settings.tsx`），这里写成毫秒上限只用于守卫 */
export const MAX_AUTO_LOCK_DELAY_MS = 60 * 60 * 1000;

/**
 * R6（第 1 轮评审）：`delayMs` 有效性守卫 —— **两个坏方向都必须落回「照常锁」**。
 *
 * `delayMs` 来自 `settings.autoLockDelay * 60000`，而 `settings:save` 只做键白名单、不做值校验
 * （`electron/ipc-entries.js`），所以旧 settings.json / 手改文件 / 契约外写入都可能给出脏值：
 *
 * | 脏值 | 不守卫时的后果 | 严重度 |
 * |---|---|---|
 * | `0` | 每个 10s tick 都 `idleMs >= 0` → **每 tick 都锁**，用户被锁在门外 | 可用性 |
 * | `NaN`（`undefined` / `"abc"`） | `idleMs >= NaN` **恒 false** → **永不自动锁定** | **安全（fail-open）** |
 * | 负数 / `Infinity` | 前者同 `0`，后者永不锁 | 两者都有 |
 *
 * 守卫策略：非「有限正数」或超出区间 → 回落 `DEFAULT_AUTO_LOCK_DELAY_MS`，并把 `fellBack` 交给
 * 调用方记一条 warn（可观测），**绝不**把脏值直接喂给比较式。
 *
 * 「永不自动锁定」（需求①第二轮）：`autoLockEnabled === false` 时 `delayMs` 失去意义
 * （边界已把 0 归一成 `autoLockEnabled:false`、delay 保留旧合法值），所以这里**直接短路**：
 * `disabled:true / ms:0 / fellBack:false`，不回落默认档、不产生脏值 warn。
 * `autoLockEnabled` 缺省仍按 `true` 处理，老调用方与既有回归断言保持原语义。
 */
export function normalizeAutoLockDelayMs(
  delayMs: unknown,
  autoLockEnabled = true,
): { ms: number; fellBack: boolean; raw: unknown; disabled: boolean } {
  const raw = delayMs;
  if (autoLockEnabled === false) return { ms: 0, fellBack: false, raw, disabled: true };
  const ok = typeof delayMs === 'number'
    && Number.isFinite(delayMs)
    && delayMs > 0
    && delayMs <= MAX_AUTO_LOCK_DELAY_MS;
  return { ms: ok ? (delayMs as number) : DEFAULT_AUTO_LOCK_DELAY_MS, fellBack: !ok, raw, disabled: false };
}

/**
 * 自动锁定**定时器**的唯一判据：空转够久且未被抑制 → 该锁。
 *
 * 注意它的**唯一消费方**是 `App.tsx` 的 `checkLock()`。手动锁定（托盘 / 快捷键 / 界面按钮 /
 * `onLockRequest` → `handleLock()`）**不经过这里**，也不许经过（契约 ①-06：MUST NOT 在
 * `session:lock` 里加「免密生效则拒绝锁定」的分支）。
 */
export function shouldAutoLockNow(
  input: { suppress: boolean; idleMs: number; delayMs: number },
  autoLockEnabled = true,
): boolean {
  return shouldAutoLockDecision(input, autoLockEnabled).should;
}

/* ================================================================
   N4（第 2 轮评审）：R6 的「回落」必须能被回归断言到
   ----------------------------------------------------------------
   以前回落只写进 `console.warn` —— 回归没法断言「到底回没回落」。
   口径：把最近一次判定的 `fellBack` / `usedDelayMs` 记在本模块，并在每次判定后**幂等**地
   把两个 getter 挂到 `window.__pmAutoLock` 上（那个对象由 App 发布，本卡 inScope 不含 App.tsx，
   所以由纯函数层负责补挂；对象被 App 重建后，下一个 tick 会自动再挂上）。
   getter 而不是快照：读到的一定是**最新**一次判定的结果。
   ================================================================ */

let lastFellBack = false;
let lastDelayUsedMs = DEFAULT_AUTO_LOCK_DELAY_MS;
/** 「永不自动锁定」是否生效（需求①第二轮）：true 时自动锁定路径整体关闭，不是「超长 delay」 */
let lastDisabled = false;

/** 最近一次判定的诊断（纯函数式读点；回归也可以直接读 `window.__pmAutoLock`） */
export function getAutoLockDelayDiagnostics(): { delayFellBack: boolean; delayUsedMs: number; disabled: boolean } {
  const out = { delayFellBack: lastFellBack, delayUsedMs: lastDelayUsedMs } as {
    delayFellBack: boolean; delayUsedMs: number; disabled: boolean;
  };
  // `disabled` 用非枚举 getter 暴露：老回归对前两字段做 toEqual 精确断言，不能凭空多一个可枚举键。
  Object.defineProperty(out, 'disabled', { get: () => lastDisabled, enumerable: false, configurable: true });
  return out;
}

/** 把诊断 getter 幂等挂到 `window.__pmAutoLock`（对象不存在/已冻结时静默跳过） */
function attachDelayDiagnostics(): void {
  if (typeof window === 'undefined') return;
  const bag = (window as unknown as { __pmAutoLock?: Record<string, unknown> }).__pmAutoLock;
  if (!bag || typeof bag !== 'object') return;
  if ('delayFellBack' in bag && 'delayUsedMs' in bag && 'disabled' in bag) return;
  try {
    Object.defineProperty(bag, 'delayFellBack', { get: () => lastFellBack, configurable: true, enumerable: true });
    Object.defineProperty(bag, 'delayUsedMs', { get: () => lastDelayUsedMs, configurable: true, enumerable: true });
    Object.defineProperty(bag, 'disabled', { get: () => lastDisabled, configurable: true, enumerable: true });
  } catch { /* 冻结对象等：只是少一个诊断字段，不影响判定 */ }
}

/**
 * 同 `shouldAutoLockNow`，但把「用了哪个档位、是否回落」一并带出来（R6 的可观测半边）。
 *
 * 抑制优先于档位：抑制期无论 `delayMs` 多脏都不锁（守卫只决定**档位**，不改变 gate 结论）。
 * `autoLockEnabled === false` 比 suppress 更早短路：整体关闭自动锁定，`usedDelayMs:0`、
 * `fellBack:false`，既不回落 5 分钟也不记脏值 warn。既有 suppress 语义（关闭启动免密后
 * 下一次判定恢复锁定）完全不变——那只改 gate 的输入，不碰这里的总开关。
 */
export function shouldAutoLockDecision(input: {
  suppress: boolean;
  idleMs: number;
  delayMs: number;
}, autoLockEnabled = true): {
  should: boolean; usedDelayMs: number; fellBack: boolean; raw: unknown; disabled: boolean;
} {
  const norm = normalizeAutoLockDelayMs(input.delayMs, autoLockEnabled);
  const idle = Number.isFinite(input.idleMs) ? Math.max(0, input.idleMs) : 0;
  const should = norm.disabled ? false : (input.suppress ? false : idle >= norm.ms);
  // N4：留痕 + 挂诊断（两个动作都是幂等的，每 tick 跑一次成本可忽略）
  lastFellBack = norm.fellBack;
  lastDelayUsedMs = norm.ms;
  lastDisabled = norm.disabled;
  attachDelayDiagnostics();
  return { should, usedDelayMs: norm.ms, fellBack: norm.fellBack, raw: norm.raw, disabled: norm.disabled };
}

/**
 * R17：`workDir` 的渲染层守卫 —— 超长/脏值**不发给主进程**。
 *
 * 主进程侧 `codegen-args.validateCodegenStart` 才有权威校验（本卡 out of scope），这里只是
 * 「别把明显非法的东西塞过边界」：超过 `MAX_CODEGEN_WORKDIR_LEN` 拒绝，非字符串/空白当作
 * 「没指定」（主进程会回退到 `userData/codegen/`，契约 ③-04 的第二档）。
 */
export const MAX_CODEGEN_WORKDIR_LEN = 1024;

export function sanitizeCodegenWorkDir(raw: unknown): { ok: true; value?: string } | { ok: false; reason: 'too-long' } {
  if (typeof raw !== 'string') return { ok: true };
  const v = raw.trim();
  if (!v) return { ok: true };
  if (v.length > MAX_CODEGEN_WORKDIR_LEN) return { ok: false, reason: 'too-long' };
  return { ok: true, value: v };
}
