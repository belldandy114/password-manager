/**
 * 全局提示条（TipBar）状态仓库 —— 纯模块，不碰 DOM。
 *
 * 背景（2026-12-15，U1）：以前每个页面各自 `useToast()` 持有一份 useState + setTimeout，
 * 再各自渲染 <ToastContainer />，样式 / 位置 / 时长全不统一，切页还会把提示一起卸载。
 * 现在提示栈收口到这里，App 根部只挂一个 <TipBar />：
 *   - 任何页面（含未挂载的、锁屏前的）都能直接 `showTip(...)`；
 *   - 提示跨页存活，由模块级定时器负责自动消退；
 *   - 栈最多保留 MAX_TIPS 条（新的在前），被挤掉的最老一条定时器同步清掉；
 *   - 错误提示默认停留稍长（ERROR_DURATION_MS），其余用 DEFAULT_DURATION_MS；
 *   - 支持自定义 durationMs / 同 id 原地更新。
 *
 * Node 环境（vitest）里可直接单测，不依赖 window。
 */

export type TipType = 'success' | 'error' | 'info' | 'warning';

export interface Tip {
  id: string;
  message: string;
  type: TipType;
  /** 生效时长（毫秒）；0 表示不自动消退 */
  durationMs: number;
  /** 入栈时刻（Date.now()），渲染侧按它画倒计时进度条 */
  createdAt: number;
}

export interface TipOptions {
  message?: string;
  /** 兼容上游命名：message 的别名 */
  content?: string;
  type?: TipType;
  durationMs?: number;
  /** 传了就是同 id 原地更新，不传自动生成 */
  id?: string;
}

/** 同时最多保留的提示条数（新的在前，超出的挤掉最老的） */
export const MAX_TIPS = 3;
/** 默认停留时长（毫秒） */
export const DEFAULT_DURATION_MS = 3000;
/** 错误提示默认停留稍长，给用户看清原因 */
export const ERROR_DURATION_MS = 5000;

type Listener = (tips: Tip[]) => void;

let tips: Tip[] = [];
let seq = 0;
const listeners = new Set<Listener>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

function normalizeType(t: unknown): TipType {
  return t === 'success' || t === 'error' || t === 'warning' ? t : 'info';
}

function defaultDuration(type: TipType): number {
  return type === 'error' ? ERROR_DURATION_MS : DEFAULT_DURATION_MS;
}

function clearTimer(id: string) {
  const timer = timers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(id);
  }
}

function emit() {
  const snapshot = tips;
  // 拷贝后再遍历：监听器里可能再次 showTip / dismissTip
  for (const fn of Array.from(listeners)) {
    try {
      fn(snapshot);
    } catch {
      /* 单个订阅者出错不能影响其它订阅者 */
    }
  }
}

function schedule(id: string, durationMs: number) {
  clearTimer(id);
  if (!(durationMs > 0)) return;
  timers.set(id, setTimeout(() => dismissTip(id), durationMs));
}

/**
 * 弹一条提示，返回它的 id（同 id 原地更新时返回同一个 id）。
 *
 * 支持两种调用方式：
 *   showTip('已复制', 'success')
 *   showTip('保存失败', 'error', 6000)
 *   showTip({ message: '保存失败', type: 'error', durationMs: 6000 })
 */
export function showTip(message: string, type?: TipType, durationMs?: number): string;
export function showTip(options: TipOptions): string;
export function showTip(
  a: string | TipOptions,
  b?: TipType | TipOptions,
  c?: number,
): string {
  let raw: TipOptions;
  if (typeof a === 'string') {
    if (b && typeof b === 'object') raw = { ...b, message: a };
    else raw = { message: a, type: b, durationMs: c };
  } else {
    raw = a || {};
  }

  const type = normalizeType(raw.type);
  const msg = raw.message ?? raw.content;
  const message = msg == null ? '' : String(msg);
  const id = raw.id || `tip-${++seq}`;
  const asked = typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs)
    ? raw.durationMs
    : undefined;
  const effective = asked === undefined ? defaultDuration(type) : Math.max(0, asked);

  const next: Tip = { id, message, type, durationMs: effective, createdAt: Date.now() };
  const idx = tips.findIndex(t => t.id === id);
  if (idx >= 0) {
    tips = tips.slice();
    tips[idx] = next;
  } else {
    const merged = [next, ...tips];
    const dropped = merged.slice(MAX_TIPS);
    tips = merged.slice(0, MAX_TIPS);
    for (const d of dropped) clearTimer(d.id);
  }

  schedule(id, effective);
  emit();
  return id;
}

/** 关闭一条提示；不传 id 关闭全部。关闭不存在的 id 静默忽略。 */
export function dismissTip(id?: string): void {
  if (id === undefined || id === null) {
    const had = tips.length > 0 || timers.size > 0;
    for (const key of Array.from(timers.keys())) clearTimer(key);
    tips = [];
    if (had) emit();
    return;
  }
  const idx = tips.findIndex(t => t.id === id);
  if (idx < 0) {
    clearTimer(id);
    return;
  }
  clearTimer(id);
  tips = tips.filter(t => t.id !== id);
  emit();
}

/** 当前提示栈快照（新 → 旧）。无变化时引用不变，供 useSyncExternalStore 使用。 */
export function getTips(): Tip[] {
  return tips;
}

/** 订阅提示栈变化；返回取消订阅函数。 */
export function subscribeTips(fn: Listener): () => void {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** 测试用：清空提示栈与全部定时器（不通知订阅者）。 */
export function __resetTipsForTests(): void {
  for (const key of Array.from(timers.keys())) clearTimer(key);
  tips = [];
  seq = 0;
}
