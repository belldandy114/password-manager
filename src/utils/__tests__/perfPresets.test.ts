/**
 * A2（借鉴清单 P0）· 压测场景预设：三档参数口径 + 「切换时覆盖了哪些字段」。
 *
 * 守的是上游踩过的坑：**应用预设后看起来没生效，实际是没被覆盖的旧字段。**
 * 所以「覆盖清单」不是 UI 装饰，是这条功能的验收判据之一。
 */
import { describe, it, expect } from 'vitest';
import {
  PERF_PRESETS, presetById, applyPreset, presetNotice, formatPerfValue,
} from '../perf/presets';
import type { PerfSceneValues } from '../perf/presets';

const base: PerfSceneValues = { threads: 200, rampUpSec: 5, loops: 1, syncTimer: false };

describe('A2 · 三档预设的参数口径', () => {
  it('瞬时冲击：Ramp-Up 归 0 + 开集合点（两件事必须同时成立）', () => {
    const p = presetById('instant');
    expect(p.values.rampUpSec).toBe(0);
    expect(p.values.syncTimer).toBe(true);
  });

  it('固定并发：Ramp-Up = 1，不开集合点', () => {
    const p = presetById('fixed');
    expect(p.values.rampUpSec).toBe(1);
    expect(p.values.syncTimer).toBe(false);
  });

  it('爬坡：Ramp-Up = 60，不开集合点', () => {
    const p = presetById('ramp');
    expect(p.values.rampUpSec).toBe(60);
    expect(p.values.syncTimer).toBe(false);
  });

  it('预设表顺序与 id 唯一（界面按这个顺序渲染）', () => {
    expect(PERF_PRESETS.map((p) => p.id)).toEqual(['instant', 'fixed', 'ramp', 'custom']);
    expect(new Set(PERF_PRESETS.map((p) => p.id)).size).toBe(PERF_PRESETS.length);
  });

  it('预设不动线程数与循环次数（那是用户的业务量，不该被预设改）', () => {
    for (const id of ['instant', 'fixed', 'ramp'] as const) {
      const { values } = applyPreset(id, base);
      expect(values.threads).toBe(base.threads);
      expect(values.loops).toBe(base.loops);
    }
  });

  it('未知 id → 退化成「自定义」，不抛', () => {
    expect(presetById('nope' as never).id).toBe('custom');
  });
});

describe('A2 · 切换预设：只列真正被覆盖的字段', () => {
  it('固定并发 → 瞬时冲击：Ramp-Up 5s → 0、集合点关 → 开（两条都在清单里）', () => {
    const { values, changes } = applyPreset('instant', base);
    expect(values.rampUpSec).toBe(0);
    expect(values.syncTimer).toBe(true);
    expect(changes.map((c) => c.field).sort()).toEqual(['rampUpSec', 'syncTimer']);
    const ramp = changes.find((c) => c.field === 'rampUpSec')!;
    expect(ramp.from).toBe('5 秒');
    expect(ramp.to).toBe('0（一次性起跑）');
  });

  it('当前值与目标一致 → changes 为空（不制造"改了"的假象）', () => {
    const already: PerfSceneValues = { threads: 50, rampUpSec: 0, loops: 1, syncTimer: true };
    expect(applyPreset('instant', already).changes).toEqual([]);
  });

  it('自定义 → 任何值都不改', () => {
    const { values, changes } = applyPreset('custom', base);
    expect(values).toEqual(base);
    expect(changes).toEqual([]);
  });

  it('提示文案把覆盖项写全（这是上游那条坑的等价提示）', () => {
    const { changes } = applyPreset('instant', base);
    const text = presetNotice('instant', changes);
    expect(text).toContain('瞬时冲击');
    expect(text).toContain('Ramp-Up 5 秒 → 0（一次性起跑）');
    expect(text).toContain('集合点');
  });

  it('没有变化时说明「本来就是这套」，而不是假装应用成功', () => {
    const already: PerfSceneValues = { threads: 50, rampUpSec: 0, loops: 1, syncTimer: true };
    expect(presetNotice('instant', applyPreset('instant', already).changes)).toContain('本来就是这一套');
  });

  it('值格式化：0 秒必须说明是「一次性起跑」，不能只显示 0', () => {
    expect(formatPerfValue('rampUpSec', 0)).toContain('一次性');
    expect(formatPerfValue('rampUpSec', 30)).toBe('30 秒');
    expect(formatPerfValue('syncTimer', true)).toBe('开');
    expect(formatPerfValue('threads', 100)).toBe('100');
  });
});
