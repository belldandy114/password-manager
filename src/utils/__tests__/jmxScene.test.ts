/**
 * 「改参数 / 基于脚本带参」纯函数单测。
 * 守的坑：① host/port 必须同源；② ${__P(...)} 外壳不能被改没；③ 备份只留 10 份。
 */
import { describe, it, expect } from 'vitest';
import {
  extractJmxScene, plainDomain, plainPort, plainProtocol,
  sceneChanges, applySceneEditsToXml, syncTimerXml,
  nextBackupSlot, backupPathFor, pruneBackupNames, BACKUP_KEEP,
} from '../perf/jmxScene';
import type { JmxSceneValues } from '../perf/jmxScene';

const SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2">
  <hashTree>
    <TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="登录压测" enabled="true"/>
    <hashTree>
      <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="线程组" enabled="true">
        <stringProp name="ThreadGroup.num_threads">\${__P(threads,200)}</stringProp>
        <stringProp name="ThreadGroup.ramp_time">5</stringProp>
        <stringProp name="LoopController.loops">\${__P(loops,10)}</stringProp>
      </ThreadGroup>
      <hashTree>
        <HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="GET /api" enabled="true">
          <stringProp name="HTTPSampler.domain">api.example.com</stringProp>
          <stringProp name="HTTPSampler.port">8443</stringProp>
          <stringProp name="HTTPSampler.protocol">https</stringProp>
          <stringProp name="HTTPSampler.path">/api/login</stringProp>
        </HTTPSamplerProxy>
        <hashTree/>
      </hashTree>
    </hashTree>
  </hashTree>
</jmeterTestPlan>`;

describe('抽取 JMX 场景参数', () => {
  it('线程数/循环取 ${__P(name,默认值)} 的默认值，Ramp-Up 取字面量', () => {
    const s = extractJmxScene(SAMPLE);
    expect(s.threads).toBe(200);
    expect(s.loops).toBe(10);
    expect(s.rampUpSec).toBe(5);
  });

  it('域名 / 端口 / 协议取自同一条采样器', () => {
    const s = extractJmxScene(SAMPLE);
    expect(s.domain).toBe('api.example.com');
    expect(s.port).toBe('8443');
    expect(s.protocol).toBe('https');
  });

  it('没有 SyncTimer 时 syncTimer=false', () => {
    expect(extractJmxScene(SAMPLE).syncTimer).toBe(false);
    expect(extractJmxScene(SAMPLE.replace('    <hashTree>\n        <HTTPSamplerProxy', '    <hashTree>\n' + syncTimerXml(200) + '        <HTTPSamplerProxy')).syncTimer).toBe(true);
  });

  it('变量占位的域名/端口带不出来（不许猜一个假的）', () => {
    expect(plainDomain('${__P(host,api.example.com)}')).toBe('api.example.com');
    expect(plainDomain('${host}')).toBe('');
    expect(plainPort('${port}')).toBe('');
    expect(plainProtocol('HTTPS')).toBe('https');
  });

  it('注释里的标签不算数', () => {
    const xml = SAMPLE.replace('<jmeterTestPlan', '<!-- <ThreadGroup><stringProp name="ThreadGroup.num_threads">999</stringProp></ThreadGroup> -->\n<jmeterTestPlan');
    expect(extractJmxScene(xml).threads).toBe(200);
  });
});

describe('from → to 差异清单', () => {
  const base = extractJmxScene(SAMPLE);

  it('只列变化字段，且顺序固定', () => {
    const next: JmxSceneValues = { ...base, threads: 500, rampUpSec: 0, syncTimer: true };
    const changes = sceneChanges(base, next);
    expect(changes.map((c) => c.field)).toEqual(['threads', 'rampUpSec', 'syncTimer']);
    expect(changes[0].from).toBe('200');
    expect(changes[0].to).toBe('500');
    expect(changes[1].to).toBe('0（一次性起跑）');
  });

  it('没变就是空清单', () => {
    expect(sceneChanges(base, { ...base })).toEqual([]);
  });
});

describe('写回 JMX 文本', () => {
  const base = extractJmxScene(SAMPLE);

  it('改线程数保留 ${__P(threads,...)} 外壳（否则 -J 覆盖失效）', () => {
    const r = applySceneEditsToXml(SAMPLE, base, { threads: 500 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.xml).toContain('${__P(threads,500)}');
    expect(extractJmxScene(r.xml).threads).toBe(500);
  });

  it('非 jmeterTestPlan 直接拒绝', () => {
    const r = applySceneEditsToXml('<html/>', base, { threads: 5 });
    expect(r.ok).toBe(false);
  });

  it('开集合点：groupSize = 线程数、timeout=0，且 Ramp-Up 归 0', () => {
    let r = applySceneEditsToXml(SAMPLE, base, { threads: 50, rampUpSec: 0, syncTimer: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.xml).toContain('<intProp name="groupSize">50</intProp>');
    expect(r.xml).toContain('<longProp name="timeoutInMs">0</longProp>');
    expect(extractJmxScene(r.xml).rampUpSec).toBe(0);
    expect(extractJmxScene(r.xml).syncTimer).toBe(true);
    // 幂等：再开一次不会插两份
    r = applySceneEditsToXml(r.xml, extractJmxScene(r.xml), { syncTimer: true });
    if (r.ok) expect((r.xml.match(/<SyncTimer\b/g) || []).length).toBe(1);
  });

  it('线程组结构不支持时明确报错，不假装已开启集合点', () => {
    const odd = SAMPLE.replace(/<ThreadGroup[\s\S]*?<\/ThreadGroup>\s*<hashTree>/, '<ThreadGroup/>');
    const r = applySceneEditsToXml(odd, extractJmxScene(odd), { syncTimer: true });
    expect(r.ok).toBe(false);
  });

  it('关集合点：只删 SyncTimer，其它字段原样', () => {
    const opened = applySceneEditsToXml(SAMPLE, base, { threads: 50, syncTimer: true });
    if (!opened.ok) return;
    const closed = applySceneEditsToXml(opened.xml, extractJmxScene(opened.xml), { syncTimer: false });
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    expect(closed.xml).not.toContain('<SyncTimer');
    expect(closed.xml).toContain('<stringProp name="HTTPSampler.domain">api.example.com</stringProp>');
  });

  it('改线程数时同步重建已存在的 groupSize（避免集合点等不齐）', () => {
    const opened = applySceneEditsToXml(SAMPLE, base, { threads: 200, syncTimer: true });
    if (!opened.ok) return;
    const changed = applySceneEditsToXml(opened.xml, extractJmxScene(opened.xml), { threads: 30 });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    expect(changed.xml).toContain('<intProp name="groupSize">30</intProp>');
  });
});

describe('备份轮转（只留最近 10 份）', () => {
  it('槽位在 1..10 之间循环', () => {
    expect(nextBackupSlot(0)).toBe(1);
    expect(nextBackupSlot(9)).toBe(10);
    expect(nextBackupSlot(10)).toBe(1);
  });

  it('备份路径同目录、非 .jmx（不会被脚本库当脚本列出来）', () => {
    expect(backupPathFor('D:\\jmx\\login.jmx', 3)).toBe('D:\\jmx\\login.jmx.bak.3');
  });

  it('超出 keep 的旧槽位才删', () => {
    const names = Array.from({ length: 12 }, (_, i) => `a.jmx.bak.${i + 1}`);
    const drop = pruneBackupNames(names, BACKUP_KEEP);
    expect(drop.length).toBe(2);
    expect(drop).toContain('a.jmx.bak.1');
    expect(drop).toContain('a.jmx.bak.2');
  });
});
