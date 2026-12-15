/**
 * 压测运行阶段解析（借鉴上游 test-tool 的 runPhase）。
 *
 * 本项目主进程 `jmeter:output` 只推 `{ runId, stream, line }`，没有单独的 phase 通道；
 * 按团队约定「不新增 IPC 通道、不改 jmeter-run 返回结构」，阶段只能**在渲染层保守解析日志行**。
 * 保守 = 宁可不更新，也不误报：只认明确的关键字与百分比，认不出就沿用上一阶段。
 */

/** 要给人看的四个阶段（与上游 RUN_PHASES 同序；failed/canceled 不进进度条） */
export const RUN_PHASES = [
  { key: 'prepare', label: '准备' },
  { key: 'running', label: '压测' },
  { key: 'reporting', label: '生成报告' },
  { key: 'done', label: '完成' },
] as const;

export type RunPhaseKey = typeof RUN_PHASES[number]['key'];

export interface RunPhaseState {
  phase: string;
  message: string;
  /** 0..100 */
  progress: number;
  /** 采样数；null = 还没从日志里读到 */
  samples: number | null;
}

export const INITIAL_PHASE: RunPhaseState = { phase: '', message: '', progress: 0, samples: null };

export function phaseIndex(key: string): number {
  const i = RUN_PHASES.findIndex((p) => p.key === key);
  return i < 0 ? -1 : i;
}

export function phaseLabel(key: string): string {
  const p = RUN_PHASES.find((x) => x.key === key);
  return p ? p.label : '';
}

function phaseOf(line: string): string {
  // 顺序即优先级：完成 > 报告 > 压测 > 准备
  if (/压测完成|运行完成|测试结束|end of test|tearing back|finished|completed/i.test(line)) return 'done';
  if (/生成.*报告|写.*报告|generat\w*.*report|html report|reporting|creating.*report/i.test(line)) return 'reporting';
  if (/正在压测|采样|summary\s*=|sampling|requests?\s+made|running/i.test(line)) return 'running';
  if (/准备|启动|start(ing)?|initializ|jmeter\.bat|执行命令|\[cmd\]/i.test(line)) return 'prepare';
  return '';
}

function samplesOf(line: string): number | null {
  const pats = [
    /summary\s*=\s*(\d+)/i,
    /(?:samples?|采样|请求数)\s*[=:]\s*(\d+)/i,
    /已(?:执行|采样)\s*(\d+)/i,
  ];
  for (const re of pats) {
    const m = re.exec(line);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

/**
 * 解析一行日志，返回**合并后**的阶段状态。
 * - 阶段只前进不回退（日志乱序/多进程时不抖）；
 * - 有显式 `NN%` 用它，否则按阶段给下限（准备 5 / 压测 25 / 报告 75 / 完成 100）；
 * - 采样数取读到的最大值。
 */
export function parseRunPhase(line: string, prev: RunPhaseState = INITIAL_PHASE): RunPhaseState {
  const text = String(line || '').trim();
  if (!text) return prev;
  const hit = phaseOf(text);
  const prevIdx = phaseIndex(prev.phase);
  const hitIdx = phaseIndex(hit);
  const phase = hit && hitIdx >= prevIdx ? hit : prev.phase;

  const pct = /(\d{1,3})\s*%/.exec(text);
  const byPhase = { prepare: 5, running: 25, reporting: 75, done: 100 } as Record<string, number>;
  const floor = byPhase[phase] ?? 0;
  const progress = Math.max(0, Math.min(100, pct ? Number(pct[1]) : Math.max(prev.progress, floor)));

  const n = samplesOf(text);
  return {
    phase,
    message: text.slice(0, 160),
    progress,
    samples: n == null ? prev.samples : Math.max(prev.samples ?? 0, n),
  };
}

/** 运行中给进度条封顶 99（真 100 只由 done 事件给），避免「卡在 100% 还在跑」 */
export function capRunningProgress(phase: RunPhaseState): number {
  return phase.phase === 'done' ? 100 : Math.min(99, phase.progress);
}
