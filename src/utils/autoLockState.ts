/**
 * 需求① 的共享状态：`available` / `enabled` / `sessionOrigin`（1.39.0 / 契约 ①-11a、①-11c、①-02）。
 *
 * 为什么要有这层：gate 的判定发生在 `App.tsx` 的 10s 定时器里，而三个输入分别来自
 * ① 启动时序那一次 `auth:auto-unlock-status`（App）；② `AutoUnlockCard` 的开关变更后刷新；
 * ③ 解锁路径（手输 / 免密）。三处分散在两个组件里，必须有一个**共同的读点**，
 * 否则 gate 只能靠 props 一层层传，或者（更糟）在轮询里重复读 status —— 后者被契约
 * ①-02 / ①-11c 明令禁止（每 10s 一次 fs 读 + IPC，还会把启动态 reason 刷成误导值）。
 *
 * 只放**内存**：`sessionOrigin` 不许落盘（①-11a / AC-AL-15 会 grep localStorage / vault / AppSettings）。
 * 状态本身也是「本次进程内的会话事实」，重启即失效，落盘反而是漏洞。
 *
 * `src/store/useStore.ts` 不属本卡 inScope，所以这里自带一个极小的 `useSyncExternalStore` 订阅源
 * （约 40 行，无依赖），Settings 与 App 都从它读。
 */

import { useSyncExternalStore } from 'react';

import type { SessionOrigin } from './autoLockGate';

export interface AutoLockSnapshot {
  available: boolean;
  enabled: boolean;
  sessionOrigin: SessionOrigin;
}

/**
 * 初始值：`available/enabled` 都是 false（= 不知道就别抑制，安全侧），`sessionOrigin` 为 null。
 * 启动时序拿到 status 后立刻覆盖 —— **在解锁之前**覆盖，这样解锁后的首帧 gate 就已经是正确值
 * （契约 ①-12 / AC-AL-10：不许先渲染 `idle` 再跳）。
 */
let snapshot: AutoLockSnapshot = { available: false, enabled: false, sessionOrigin: null };
const listeners = new Set<() => void>();

function emit(): void {
  listeners.forEach((fn) => {
    try { fn(); } catch { /* 订阅方抛错不影响其它订阅方与 gate 本身 */ }
  });
}

export function getAutoLockSnapshot(): AutoLockSnapshot {
  return snapshot;
}

/** `auth:auto-unlock-status` 的两个字段（启动时序 + 开关变更后各一次，契约 ①-02） */
export function setAutoUnlockAvailability(next: { available: boolean; enabled: boolean }): void {
  const available = next.available === true;
  const enabled = next.enabled === true;
  if (snapshot.available === available && snapshot.enabled === enabled) return;
  snapshot = { ...snapshot, available, enabled };
  emit();
}

/** 会话来源：`auth:auto-unlock` 成功 → 'autologin'；`session:unlock` 成功 → 'password'；锁定 → null */
export function setSessionOrigin(origin: SessionOrigin): void {
  const next = origin ?? null;
  if (snapshot.sessionOrigin === next) return;
  snapshot = { ...snapshot, sessionOrigin: next };
  emit();
}

/** 锁定成功后的复位（契约 ①-11b：不 reset 会让「重新手输」沿用旧值而永不锁） */
export function resetSessionOrigin(): void {
  setSessionOrigin(null);
}

export function subscribeAutoLock(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** 仅供单测：把内存态还原到初始值（不影响生产代码路径） */
export function __resetAutoLockStateForTest(): void {
  snapshot = { available: false, enabled: false, sessionOrigin: null };
  emit();
}

/** React 侧读点（App 与 Settings 共用；`getServerSnapshot` 给 SSR/首帧兜底） */
export function useAutoLockSnapshot(): AutoLockSnapshot {
  return useSyncExternalStore(subscribeAutoLock, getAutoLockSnapshot, getAutoLockSnapshot);
}
