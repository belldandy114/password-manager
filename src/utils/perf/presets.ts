/**
 * 压测场景预设（借鉴清单 A2）—— 纯数据 + 纯函数，UI 只负责渲染与确认。
 *
 * 为什么单独抽出来：预设的语义（尤其「瞬时冲击必须 Ramp-Up=0 + 集合点」）是产品口径，
 * 不是界面细节。写进组件里以后没人能一眼看出三档到底差什么，也没法 golden 测试。
 *
 * 上游那条坑（本项目同样适用）：**应用预设后看起来没生效，实际是没被覆盖的旧字段。**
 * 所以 `applyPreset` 除了给新值，还必须回一份 `changes`（字段从多少改成了多少），
 * 由界面明确提示 —— 只说「已应用预设」等于把差异留给用户去猜。
 */

export type PerfPresetId = 'instant' | 'fixed' | 'ramp' | 'custom';

/** 一次压测的四个关键参数 */
export interface PerfSceneValues {
  /** 线程数（并发用户） */
  threads: number;
  /** Ramp-Up（秒）：多久把线程铺满；0 = 一次性起跑 */
  rampUpSec: number;
  /** 每个线程循环次数 */
  loops: number;
  /** 集合点（JMeter 原生 SyncTimer）：让 N 个线程攒齐再同时发出 */
  syncTimer: boolean;
}

export interface PerfPreset {
  id: PerfPresetId;
  name: string;
  desc: string;
  /** 套用后的目标值；不写的字段 = 沿用当前值（线程数与循环次数归用户） */
  values: Partial<PerfSceneValues>;
}

/**
 * 三档预设 + 自定义（与上游同名同序）。
 *
 * 瞬时冲击为什么要 Ramp-Up=0：人都由集合点放行，再按秒铺开就没有「同一毫秒」了；
 * 这两件事必须同时成立，只开一个都不是瞬时冲击。
 */
export const PERF_PRESETS: readonly PerfPreset[] = Object.freeze([
  {
    id: 'instant',
    name: '瞬时冲击',
    desc: '所有线程在同一毫秒起跑：集合点 groupSize = 线程数，Ramp-Up 必须为 0',
    values: { rampUpSec: 0, syncTimer: true },
  },
  {
    id: 'fixed',
    name: '固定并发',
    desc: '更快铺满但仍按秒铺开：Ramp-Up = 1 秒，不用集合点',
    values: { rampUpSec: 1, syncTimer: false },
  },
  {
    id: 'ramp',
    name: '爬坡',
    desc: '逐步加压找拐点：Ramp-Up = 60 秒，不用集合点',
    values: { rampUpSec: 60, syncTimer: false },
  },
  {
    id: 'custom',
    name: '自定义',
    desc: '不套预设，按手填的值生成',
    values: {},
  },
]);

const FIELD_LABEL: Record<keyof PerfSceneValues, string> = {
  threads: '线程数',
  rampUpSec: 'Ramp-Up',
  loops: '循环次数',
  syncTimer: '集合点',
};

/** 字段值 → 给人看的一小段（0 秒不能显示成 "0 秒" 就完了，要说明它是「一次性起跑」） */
export function formatPerfValue(field: keyof PerfSceneValues, v: number | boolean): string {
  if (field === 'syncTimer') return v ? '开' : '关';
  const n = Number(v) || 0;
  if (field === 'rampUpSec') return n === 0 ? '0（一次性起跑）' : `${n} 秒`;
  return String(n);
}

export function presetById(id: PerfPresetId): PerfPreset {
  return PERF_PRESETS.find((p) => p.id === id) || PERF_PRESETS[PERF_PRESETS.length - 1];
}

export interface PerfFieldChange {
  field: keyof PerfSceneValues;
  label: string;
  from: string;
  to: string;
}

/**
 * 套用预设：返回新值 + **被覆盖的字段清单**（没变的字段不列，避免"每次都全列"变成噪音）。
 *
 * 「自定义」不修改任何值（changes 恒为空），它的作用是「别猜我的意图」。
 */
export function applyPreset(
  id: PerfPresetId,
  current: PerfSceneValues
): { values: PerfSceneValues; changes: PerfFieldChange[] } {
  const preset = presetById(id);
  const values: PerfSceneValues = { ...current };
  const changes: PerfFieldChange[] = [];
  for (const key of Object.keys(preset.values) as (keyof PerfSceneValues)[]) {
    const next = preset.values[key];
    if (next === undefined) continue;
    const prev = current[key];
    if (prev === next) continue;
    // @ts-expect-error 逐字段赋值：values 的键与 key 同源，类型在这里是安全的
    values[key] = next;
    changes.push({ field: key, label: FIELD_LABEL[key], from: formatPerfValue(key, prev), to: formatPerfValue(key, next) });
  }
  return { values, changes };
}

/** 预设提示的一行文案（界面直接显示；没有变化时说明「本来就是这套参数」） */
export function presetNotice(id: PerfPresetId, changes: PerfFieldChange[]): string {
  if (id === 'custom') return '已切到自定义：参数不再随预设变化';
  const name = presetById(id).name;
  if (!changes.length) return `已应用「${name}」：当前参数本来就是这一套`;
  return `已应用「${name}」，覆盖了：${changes.map((c) => `${c.label} ${c.from} → ${c.to}`).join('；')}`;
}
