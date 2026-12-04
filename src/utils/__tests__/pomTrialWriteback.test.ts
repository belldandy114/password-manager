/**
 * Task #4 / ④：试跑结果写回**只覆盖 hitCount / checkedAt**。
 *
 * 反例优先：
 * - 用户试跑后改了 locator / role → 跳过该行，绝不拿旧命中数冒充新结果；
 * - 未执行（skip + error）与需要登录的结果不写；
 * - 人工编辑的名称 / 定位器 / 类型 / role / 来源 / 备注逐字段不变。
 */
import { describe, it, expect } from 'vitest';
import {
  applyTrialWriteback, trialSettled, trialSignature, TRIAL_WRITEBACK_FIELDS,
} from '../codegen/elementPaste/trialWriteback';
import type { TrialWritebackRow } from '../codegen/elementPaste/trialWriteback';
import type { ElTrialItem } from '../../types';
import type { PomElementRow } from '../../components/codegen/pomModel';

const at = '2026-12-03T08:00:00.000Z';
const el = (patch: Partial<PomElementRow> = {}): PomElementRow => ({
  id: 'el-1', name: '登录', locator: '#login', kind: 'css', role: '', source: 'manual', note: '人工备注', ...patch,
});
const item = (patch: Partial<ElTrialItem> = {}): ElTrialItem => ({
  kind: 'css', locator: '#login', hit: 1, visible: true, trial: 'ok', ...patch,
});

describe('试跑写回字段白名单', () => {
  it('白名单只有两项', () => {
    expect([...TRIAL_WRITEBACK_FIELDS]).toEqual(['hitCount', 'checkedAt']);
  });

  it('只改 hitCount / checkedAt；名称 / 定位器 / kind / role / source / note 逐字段保持', () => {
    const before = el();
    const rows: TrialWritebackRow[] = [{ item: item(), el: before, signature: trialSignature(before) }];
    const { elements, applied, changed } = applyTrialWriteback([before], rows, at);
    expect(applied).toBe(1);
    expect(changed).toBe(0);
    expect(elements[0]).toEqual({
      ...before,
      hitCount: 1,
      checkedAt: at,
    });
    expect(elements[0].locator).toBe('#login');
  });

  it('试跑后人工改了定位器 → 跳过（不拿旧命中数冒充新结果）', () => {
    const trialEl = el();
    const edited = el({ locator: '#login-v2', name: '登录（改）' });
    const rows: TrialWritebackRow[] = [{ item: item(), el: trialEl, signature: trialSignature(trialEl) }];
    const { elements, applied, changed } = applyTrialWriteback([edited], rows, at);
    expect(applied).toBe(0);
    expect(changed).toBe(1);
    expect(elements[0]).toBe(edited); // 同一个对象引用：一个字段都没动
    expect(elements[0].hitCount).toBeUndefined();
  });

  it('未执行（skip + error）不写；真未命中（skip + hit=0 + 无 error）写 0', () => {
    expect(trialSettled(item({ trial: 'skip', hit: 0, error: '含变量插值' }))).toBe(false);
    expect(trialSettled(item({ trial: 'skip', hit: 0 }))).toBe(true);
    const settledEl = el({ id: 'el-2' });
    const skippedEl = el({ id: 'el-3', locator: '#x' });
    const rows: TrialWritebackRow[] = [
      { item: item({ hit: 0, trial: 'skip' }), el: settledEl, signature: trialSignature(settledEl) },
      { item: item({ hit: 0, trial: 'skip', error: '未执行' }), el: skippedEl, signature: trialSignature(skippedEl) },
    ];
    const { elements, applied } = applyTrialWriteback([settledEl, skippedEl], rows, at);
    expect(applied).toBe(1);
    expect(elements[0].hitCount).toBe(0); // 0 是有效值，不能被真值判断吞掉
    expect(elements[1].hitCount).toBeUndefined();
  });

  it('用户新加的行（无试跑结果）保持原样', () => {
    const fresh = el({ id: 'el-new' });
    const { elements, applied } = applyTrialWriteback([fresh], [], at);
    expect(applied).toBe(0);
    expect(elements[0]).toBe(fresh);
  });
});
