/**
 * 生成目标分组下拉（纯函数）单测：按用途分组、顺序固定、组内含 key/label、脏入参不抛。
 */
import { describe, expect, it } from 'vitest';
import { groupTargets, JAVA_TARGETS, TARGET_GROUP_ORDER, type CodeTarget } from '../targets';

describe('groupTargets', () => {
  it('三个 Java 目标按用途分成三组，顺序固定', () => {
    const groups = groupTargets(JAVA_TARGETS);
    expect(groups.map((g) => g.label)).toEqual([...TARGET_GROUP_ORDER]);
    expect(groups.find((g) => g.label === '接口测试')?.options).toEqual([
      { value: 'java-restassured', label: 'REST Assured 接口测试' },
    ]);
    expect(groups.find((g) => g.label === '页面对象')?.options).toEqual([
      { value: 'java-playwright-pom', label: 'Playwright POM 页面对象' },
    ]);
    expect(groups.find((g) => g.label === '数据模型')?.options).toEqual([
      { value: 'java-pojo', label: 'Lombok POJO 数据模型' },
    ]);
  });

  it('target key 与现有用途一一对应（不新造 key、不改生成契约）', () => {
    expect(JAVA_TARGETS.map((t) => t.key)).toEqual([
      'java-restassured',
      'java-playwright-pom',
      'java-pojo',
    ]);
    expect(JAVA_TARGETS.every((t) => t.lang === 'java')).toBe(true);
  });

  it('组内保持入参顺序；缺 group 的落「其他」并排在最后', () => {
    const list = [
      { key: 'z', label: 'Z', group: '接口测试' },
      { key: 'a', label: 'A', group: '接口测试' },
      { key: 'm', label: 'M' }, // 无 group → 其他
    ] as unknown as CodeTarget[];
    const groups = groupTargets(list);
    expect(groups[0].options.map((o) => o.value)).toEqual(['z', 'a']);
    expect(groups[groups.length - 1].label).toBe('其他');
    expect(groups[groups.length - 1].options).toEqual([{ value: 'm', label: 'M' }]);
  });

  it('空分组不产出；脏入参返回空数组且不抛', () => {
    expect(groupTargets([])).toEqual([]);
    expect(groupTargets(null)).toEqual([]);
    expect(groupTargets(undefined)).toEqual([]);
    expect(groupTargets('oops')).toEqual([]);
    expect(() => groupTargets([null, {}, { key: '' }])).not.toThrow();
    expect(groupTargets([null, {}, { key: '' }])).toEqual([]);
  });
});
