import { useCallback, useMemo } from 'react';
import { showTip } from '../tip';
import type { Tip, TipType, TipOptions } from '../tip';

/** 兼容旧类型名：Toast 现在就是模块级提示栈里的 Tip */
export type Toast = Tip;

/**
 * 页面里弹提示的统一入口（2026-12-15 U1）。
 *
 * 以前是每个组件本地 useState + setTimeout，并各自渲染 <ToastContainer />；
 * 现在内部转调 src/tip.ts 的模块级 showTip，由 App 根部的 <TipBar /> 统一渲染。
 *
 * 签名保持兼容：addToast(message, type?, duration?) -> id
 *   · 不传 duration 时由提示栈按类型给默认值（错误默认 5s，其余 3s）；
 *   · 传了 duration 就用传入值（毫秒）。
 */
export function useToast() {
  const addToast = useCallback((message: string, type: TipType = 'info', duration?: number) => {
    const opts: TipOptions = { message, type };
    if (typeof duration === 'number' && Number.isFinite(duration)) opts.durationMs = duration;
    return showTip(opts);
  }, []);

  return useMemo(() => ({ addToast }), [addToast]);
}
