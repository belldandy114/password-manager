/**
 * 运行阶段解析单测：保守解析、阶段不回退、采样数只增不减。
 * 本项目没有 phase 通道，这是 onJmeterOutput 里唯一的阶段来源。
 */
import { describe, it, expect } from 'vitest';
import {
  RUN_PHASES, INITIAL_PHASE, phaseIndex, phaseLabel,
  parseRunPhase, capRunningProgress,
} from '../perf/runPhase';

describe('阶段表', () => {
  it('四阶段同上游顺序', () => {
    expect(RUN_PHASES.map((p) => p.key)).toEqual(['prepare', 'running', 'reporting', 'done']);
    expect(phaseLabel('reporting')).toBe('生成报告');
    expect(phaseIndex('nope')).toBe(-1);
  });
});

describe('parseRunPhase 保守解析', () => {
  it('空行原样返回上一状态', () => {
    expect(parseRunPhase('   ', INITIAL_PHASE)).toBe(INITIAL_PHASE);
  });

  it('识别「启动」→准备，显式百分比优先', () => {
    const s = parseRunPhase('正在启动 JMeter… 5%', INITIAL_PHASE);
    expect(s.phase).toBe('prepare');
    expect(s.progress).toBe(5);
    expect(s.message).toContain('启动');
  });

  it('识别 summary 行 →压测，并从 summary 抽采样数', () => {
    const s = parseRunPhase('summary =   1200 in 00:00:30 = 40.0/s', INITIAL_PHASE);
    expect(s.phase).toBe('running');
    expect(s.samples).toBe(1200);
    expect(s.progress).toBe(25);
  });

  it('阶段只前进不回退', () => {
    const running = parseRunPhase('正在压测…', INITIAL_PHASE);
    const back = parseRunPhase('启动完成', running);
    expect(back.phase).toBe('running');
    expect(back.progress).toBeGreaterThanOrEqual(running.progress);
  });

  it('识别生成报告 → 75% 下限', () => {
    const s = parseRunPhase('正在生成 HTML 报告', INITIAL_PHASE);
    expect(s.phase).toBe('reporting');
    expect(s.progress).toBe(75);
  });

  it('完成 → 100%，采样数沿用最大值', () => {
    const prev = { ...INITIAL_PHASE, phase: 'running', samples: 800, progress: 60 };
    const s = parseRunPhase('压测完成', prev);
    expect(s.phase).toBe('done');
    expect(s.progress).toBe(100);
    expect(s.samples).toBe(800);
  });

  it('认不出的日志不误报阶段，但保留采样数', () => {
    const prev = { ...INITIAL_PHASE, phase: 'running', samples: 100, progress: 30 };
    const s = parseRunPhase('some random output 40%', prev);
    expect(s.phase).toBe('running');
    expect(s.progress).toBe(40);
    expect(s.samples).toBe(100);
  });

  it('采样数只增不减', () => {
    const prev = { ...INITIAL_PHASE, phase: 'running', samples: 500 };
    expect(parseRunPhase('summary = 200', prev).samples).toBe(500);
  });
});

describe('capRunningProgress', () => {
  it('没到 done 时封顶 99，done 才是 100', () => {
    expect(capRunningProgress({ phase: 'running', message: '', progress: 100, samples: null })).toBe(99);
    expect(capRunningProgress({ phase: 'done', message: '', progress: 100, samples: 1 })).toBe(100);
  });
});
