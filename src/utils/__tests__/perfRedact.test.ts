import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactLine, redactText } from '../../../electron/perf-redact.js';
import { renderSummaryMarkdown, renderCompareMarkdown, buildMetricsCsv } from '../../../electron/perf-compare.js';

describe('perf-redact · 敏感头与键值', () => {
  it('Authorization 保留 scheme，只打码凭据', () => {
    expect(redactLine('Authorization: Bearer abc123')).toBe('Authorization: Bearer ***');
    expect(redactLine('Proxy-Authorization: Basic dXNlcjpwYXNz')).toBe('Proxy-Authorization: Basic ***');
  });

  it('Cookie / Set-Cookie 打码整行剩余', () => {
    expect(redactLine('Cookie: a=1; sid=xyz')).toBe('Cookie: ***');
    expect(redactLine('Set-Cookie: sid=xyz; Path=/')).toBe('Set-Cookie: ***');
  });

  it('JSON 与 key=value 打码；键名与其它字段保留', () => {
    expect(redactLine('{"token":"abc123","user":"u1"}')).toBe('{"token":"***","user":"u1"}');
    expect(redactLine('password=secret&x=1')).toBe('password=***&x=1');
    expect(redactLine('token=abc123')).toBe('token=***');
  });

  it('变量引用 ${...} 保留，不打码', () => {
    expect(redactLine('Authorization: Bearer ${token}')).toBe('Authorization: Bearer ${token}');
    expect(redactLine('"token": "${token}"')).toBe('"token": "${token}"');
    expect(redactLine('token=${t}')).toBe('token=${t}');
  });
});

describe('perf-redact · 手机号 / 证件 / 邮箱', () => {
  it('手机号中间 4 位打码；非 11 位数字不动', () => {
    expect(redactLine('手机 13812340001 登录')).toBe('手机 138****0001 登录');
    expect(redactLine('耗时 12345678 ms')).toBe('耗时 12345678 ms');
  });

  it('邮箱只留首字符与域名', () => {
    expect(redactLine('邮箱 zhangsan@example.com 已注册')).toBe('邮箱 z***@example.com 已注册');
  });

  it('18 位证件中间打码', () => {
    const out = redactLine('证件 110101199001011234 已校验');
    expect(out).not.toContain('199001011234');
    expect(out).toContain('110');
    expect(out).toContain('34');
  });
});

describe('perf-redact · 幂等与多行', () => {
  it('打码两次结果不变', () => {
    const s = 'Authorization: Bearer abc123 user 13812340001 a@b.com token=zzz';
    const once = redactLine(s);
    expect(redactLine(once)).toBe(once);
  });

  it('redactText 逐行处理并保留换行', () => {
    const t = redactText('a\nAuthorization: Bearer x\nb');
    expect(t).toBe('a\nAuthorization: Bearer ***\nb');
  });
});

/* ======================= M4-F · 命令行参数形态（-J / -D / -- 前缀的敏感键） ======================= */

describe('perf-redact · M4-F 命令行参数形态（-Jpassword / -Dsecret / --token）', () => {
  it('-Jpassword / -Jtoken / -Jaccess_token / -Dsecret / -Dclient_secret / -Jsign / --token / --api-key 打码；键名与前缀保留', () => {
    expect(redactLine('-Jpassword=abc')).toBe('-Jpassword=***');
    expect(redactLine('-Jtoken=xyz')).toBe('-Jtoken=***');
    expect(redactLine('-Dsecret=s3cr3t')).toBe('-Dsecret=***');
    expect(redactLine('--token=xyz')).toBe('--token=***');
    expect(redactLine('--api-key=K1')).toBe('--api-key=***');
    expect(redactLine('-Jaccess_token=abc')).toBe('-Jaccess_token=***');
    expect(redactLine('-Jrefresh_token=abc')).toBe('-Jrefresh_token=***');
    expect(redactLine('-Dclient_secret=abc')).toBe('-Dclient_secret=***');
    expect(redactLine('-Jsign=abc')).toBe('-Jsign=***');
    expect(redactLine('-password=abc')).toBe('-password=***');
  });

  it('命令行回显行：只打码敏感参数；-Jthreads / -Jloops / -Jrampup 与 -n -t -l -e -o 等正常参数原样不动', () => {
    const line = 'cmd.exe /c jmeter.bat -n -t plan.jmx -l result.jtl -e -o report -Jthreads=50 -Jloops=10 -Jrampup=2 -Jpassword=abc123 -Jtoken=xyz -Dsecret=s3cr3t --token=xyz --api-key=K1';
    const out = redactLine(line);
    expect(out).toBe('cmd.exe /c jmeter.bat -n -t plan.jmx -l result.jtl -e -o report -Jthreads=50 -Jloops=10 -Jrampup=2 -Jpassword=*** -Jtoken=*** -Dsecret=*** --token=*** --api-key=***');
    expect(out).toContain('-Jthreads=50 -Jloops=10 -Jrampup=2');
    for (const secret of ['abc123', 'xyz', 's3cr3t', 'K1']) expect(out).not.toContain(secret);
  });

  it('${变量} 引用保留（-Jpassword=${p} / -Jpassword=${__P(pwd,)} / --token="${token}"）；带引号的值保留引号只打码内部', () => {
    expect(redactLine('-Jpassword=${p}')).toBe('-Jpassword=${p}');
    expect(redactLine('-Jpassword=${__P(pwd,)} tail')).toBe('-Jpassword=${__P(pwd,)} tail');
    expect(redactLine('--token="${token}"')).toBe('--token="${token}"');
    expect(redactLine('-Jpassword="a b c"')).toBe('-Jpassword="***"');
    expect(redactLine("--token='a b'")).toBe("--token='***'");
    expect(redactLine('token="abc"')).toBe('token="***"');
  });

  it('不误伤与旧口径保留：正常参数不动；foo-bar-token=abc 仍打码；JSON / Authorization / Cookie 行为不变', () => {
    expect(redactLine('-Jthreads=50 -Jloops=10 -Jrampup=2 -Jduration=60')).toBe('-Jthreads=50 -Jloops=10 -Jrampup=2 -Jduration=60');
    expect(redactLine('foo-bar-token=abc')).toBe('foo-bar-token=***');
    expect(redactLine('{"token":"abc123","user":"u1"}')).toBe('{"token":"***","user":"u1"}');
    expect(redactLine('Authorization: Bearer abc123')).toBe('Authorization: Bearer ***');
    expect(redactLine('Cookie: sid=abc123')).toBe('Cookie: ***');
    expect(redactLine('token: abc123')).toBe('token: ***');
  });

  it('幂等：命令行形态（含引号 / 变量 / 已打码）与普通形态打码两次结果不变', () => {
    const lines = [
      '-Jpassword=abc', '-Jpassword="a b c"', '-Jpassword=${p}', '-Jthreads=50 -Jpassword=abc -Dsecret=x --token=y',
      'token="abc"', 'token=${t}', 'token=***', 'password=secret&x=1', 'Authorization: Bearer abc123',
    ];
    for (const l of lines) {
      const once = redactLine(l);
      expect(redactLine(once), `幂等失败：${l} → ${once}`).toBe(once);
    }
  });
});

/* ======================= M4-F · AC-45 落盘扫描样例（run 目录 5 个应用写入文件） ======================= */

describe('perf-redact · AC-45 落盘扫描样例（jmeter.log / run.json / summary.md / compare.md / metrics.csv）', () => {
  it('敏感日志行 + 含敏感脚本名/库路径/错误文案的记录：5 个应用写入文件均搜不到明文；${token} 与正常业务行保留；已落盘文本过脱敏幂等', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-redact-ac45-'));
    try {
      const rawLines = [
        'Authorization: Bearer abc123',
        'password=hunter2',
        'token: abc123',
        'Cookie: sid=abc123',
        'Authorization: Bearer ${token}',
        'token=${token}',
        'normal business line: GET /api/orders 200',
        'cmd: jmeter.bat -n -t plan.jmx -Jthreads=5 -Jloops=2 -Jpassword=abc123 -Dsecret=hunter2 --token=abc123',
        'phone 13812340001 email zhangsan@example.com',
      ];
      // 1) jmeter.log：每行过 redactLine / 整段过 redactText（与 perf-runner emitLine 单一卡口同口径）
      fs.writeFileSync(path.join(dir, 'jmeter.log'), redactText(rawLines.join('\n')) + '\n', 'utf8');
      // 2) run.json：runner 落盘前对人写字段（error.message / script.name / script.libRel）过 redactText；数字/枚举/路径不动
      const rec: any = {
        schema: 1, runId: 'r-20261230-100000-ab12', seq: 1,
        script: { key: 'plan-12345678', name: 'plan token=abc123.jmx', path: '/tmp/plan.jmx', libRel: 'lib secret=abc123', hash: '' },
        params: { threads: 5, loops: 2, mode: 'log', jmeterVersion: '5.6.3', javaMajor: 17, extraArgsHash: 'deadbeef' },
        startedAt: '2026-12-30T10:00:00.000Z', endedAt: '2026-12-30T10:00:01.000Z', durationMs: 1000,
        status: 'success', exitCode: 0, saved: true,
        artifacts: { dir, jtl: path.join(dir, 'result.jtl'), log: path.join(dir, 'jmeter.log'), engineLog: '', report: '', summary: '', compareMd: '', metricsCsv: '' },
        metrics: { samples: 5, errors: 0, errorPct: 0, avg: 100, min: 50, max: 300, p50: 100, p90: 200, p95: 250, p99: 290, tps: 10, spanMs: 500, byLabel: [], omitted: false },
        metricsSource: 'jtl', compare: null,
        error: { stage: 'run', code: 'E_TEST', message: 'password=hunter2 token: abc123' },
        appVersion: '1.51.1', ownerPid: 0, migratedFrom: '', security: { engineLogRedacted: false },
      };
      const diskRec = JSON.parse(JSON.stringify(rec));
      diskRec.script.name = redactText(diskRec.script.name);
      diskRec.script.libRel = redactText(diskRec.script.libRel);
      diskRec.error.message = redactText(diskRec.error.message);
      fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(diskRec, null, 1), 'utf8');
      // 3) summary.md / compare.md / metrics.csv：导出前 redactText（IPC perf:export 与 CLI export 同一口径）
      const snap: any = { baselineRunId: 'r-20261230-095959-0001', verdict: 'flat', verdictLabel: '基本持平', verdictReason: '持平', deltas: [] };
      fs.writeFileSync(path.join(dir, 'summary.md'), redactText(renderSummaryMarkdown(diskRec)), 'utf8');
      fs.writeFileSync(path.join(dir, 'compare.md'), redactText(renderCompareMarkdown(diskRec, diskRec, snap)), 'utf8');
      fs.writeFileSync(path.join(dir, 'metrics.csv'), redactText(buildMetricsCsv(diskRec, null)), 'utf8');

      const files = ['jmeter.log', 'run.json', 'summary.md', 'compare.md', 'metrics.csv'];
      for (const f of files) {
        const text = fs.readFileSync(path.join(dir, f), 'utf8');
        for (const secret of ['abc123', 'hunter2', '13812340001', 'zhangsan@example.com']) {
          expect(text, `${f} 不应含明文 ${secret}`).not.toContain(secret);
        }
        // 已落盘文本再过一遍脱敏结果不变（幂等：再次导出 / 再次展示不会二次变形）
        expect(redactText(text), `${f} 已落盘文本应脱敏幂等`).toBe(text);
      }

      // jmeter.log：敏感行打码形态 + 变量引用 / 正常业务行 / 正常参数保留
      const log = fs.readFileSync(path.join(dir, 'jmeter.log'), 'utf8');
      expect(log).toContain('Authorization: Bearer ***');
      expect(log).toContain('password=***');
      expect(log).toContain('token: ***');
      expect(log).toContain('Cookie: ***');
      expect(log).toContain('Authorization: Bearer ${token}');
      expect(log).toContain('token=${token}');
      expect(log).toContain('normal business line: GET /api/orders 200');
      expect(log).toContain('-Jthreads=5 -Jloops=2 -Jpassword=*** -Dsecret=*** --token=***');
      expect(log).toContain('138****0001');
      expect(log).toContain('z***@example.com');

      // run.json：人写字段已脱敏；script.path 原样（契约 §1.4 范围）；不存 extraArgs 原文（只存 hash）；security 诚实标注
      const rj: any = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
      // 值取到空白为止（token=abc123.jmx 整个值打码）→ 扩展名一并被吞，只剩 plan token=***
      expect(rj.script.name).toBe('plan token=***');
      expect(rj.script.libRel).toBe('lib secret=***');
      expect(rj.error.message).toBe('password=*** token: ***');
      expect(rj.script.path).toBe('/tmp/plan.jmx');
      expect(JSON.stringify(rj)).not.toContain('-Jpassword');
      expect(JSON.stringify(rj)).not.toContain('extraArgs"');
      expect(rj.params.extraArgsHash).toBe('deadbeef');
      expect(rj.security.engineLogRedacted).toBe(false);

      // summary.md：脚本名脱敏后渲染；compare.md：结论与表头在；metrics.csv：BOM + 列头不变
      const summary = fs.readFileSync(path.join(dir, 'summary.md'), 'utf8');
      expect(summary).toContain('# 运行摘要');
      expect(summary).toContain('- 脚本：plan token=***');
      const cmp = fs.readFileSync(path.join(dir, 'compare.md'), 'utf8');
      expect(cmp).toContain('# 运行对比报告');
      expect(cmp).toContain('- 脚本：plan token=***');
      expect(cmp).toContain('| 指标 | 基线 | 本次 | Δ | 判定 |');
      const csv = fs.readFileSync(path.join(dir, 'metrics.csv'), 'utf8');
      expect(csv.startsWith('\uFEFF')).toBe(true);
      expect(csv).toContain('指标名,本次,基线,Δ%');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
