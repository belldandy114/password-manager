/** 声明文件：`el:*` 四条通道的主进程实现（元素库 · 定位/试跑，1.36.0 / B8）。 */

export interface ElementIpcDeps {
  getMainWindow?: () => any;
  /** 锁定态守卫（fail-closed：没注入当未解锁），见 ipc-element.js 的 isUnlocked */
  isUnlocked?: () => boolean;
  dataDir?: string;
}

export declare function registerElementIpc(deps: ElementIpcDeps): void;

/** 退出路径：把仍在跑的录制子进程优雅停掉（main.js will-quit 调用） */
export declare function stopCodegenForExit(reason?: string): void;

/** 探测 playwright 包（子进程 `require.resolve`，主进程不引浏览器库；只回 ok/固定文案） */
export declare function probePlaywright(
  nodeExe: string | null,
  workDir: string
): { ok: boolean; detail?: string };
