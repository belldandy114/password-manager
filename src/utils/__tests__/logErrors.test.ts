import { describe, it, expect } from 'vitest';
import { extractLogErrors } from '../perf/logErrors';

describe('extractLogErrors · 日志错误抓取', () => {
  it('抓 stderr 与明确错误形态，忽略命令回显与普通输出', () => {
    const errors = extractLogErrors([
      { stream: 'cmd', line: 'jmeter -n -t a.jmx -l result.jtl' },
      { stream: 'out', line: 'Creating summariser <summary>' },
      { stream: 'out', line: 'Starting standalone test @ 2026-12-30' },
      { stream: 'out', line: 'ERROR o.a.j.p.h.s.HTTPSamplerProxy: 连接超时' },
      { stream: 'err', line: 'java.net.ConnectException: Connection refused' },
      { stream: 'out', line: 'Non-HTTP response code: 502' },
      { stream: 'out', line: 'summary = 5 in 00:00:01' },
    ]);
    expect(errors.map(e => e.line)).toEqual([
      'ERROR o.a.j.p.h.s.HTTPSamplerProxy: 连接超时',
      'java.net.ConnectException: Connection refused',
      'Non-HTTP response code: 502',
    ]);
  });

  it('去重保序并受上限约束', () => {
    const lines = Array.from({ length: 30 }, (_, i) => ({ stream: 'err', line: `ERROR #${i % 5}` }));
    const errors = extractLogErrors(lines, 3);
    expect(errors).toHaveLength(3);
    expect(errors.map(e => e.line)).toEqual(['ERROR #0', 'ERROR #1', 'ERROR #2']);
  });

  it('脏输入与空输入安全退化', () => {
    expect(extractLogErrors([])).toEqual([]);
    expect(extractLogErrors([{ line: '   ' }, { stream: 'cmd', line: 'ERROR ignored' }])).toEqual([]);
  });
});
