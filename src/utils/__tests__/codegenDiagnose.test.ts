/**
 * A1（借鉴清单 P0 / C4）· 录制失败诊断：判「几秒退的 / 为什么 / 下一步做什么」，日志落盘不抛。
 *
 * 守的是一个「用户只能说三个字」的缺陷：1.42 之前录制起不来只回
 * 「启动录制失败（原因见应用日志）」，而 app.log **刻意不收**子进程原文
 * （Playwright 的报错里带页面地址与键入值），于是用户机器上完全无迹可查。
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  CODEGEN_START_GRACE_MS,
  classifyCodegenSpawnFailure,
  codegenStateOf,
  codegenStatusDataOf,
} = require('../../../electron/codegen-args.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { appendCodegenLog, codegenLogPathOf, tailLines } = require('../../../electron/codegen-log.js');

const classify = classifyCodegenSpawnFailure as (i: Record<string, unknown>) => {
  ok: boolean; kind: string; text: string; nextStep: string; quick: boolean; exitCode: number | null;
};

describe('A1 · 宽限期：3 秒内退出，哪怕退出码是 0 也算启动失败', () => {
  it('常量就是 3000ms（改这个数等于改产品口径）', () => {
    expect(CODEGEN_START_GRACE_MS).toBe(3000);
  });

  it('正常录制：退出码 0 + 有产物 + 超过宽限 → ok', () => {
    const r = classify({ exitCode: 0, hasOutput: true, elapsedMs: 42000, tail: '' });
    expect(r.ok).toBe(true);
    expect(r.kind).toBe('');
  });

  it('秒退：800ms 退出、退出码 0、甚至有产物 → 仍判失败（窗口根本没起来）', () => {
    const r = classify({ exitCode: 0, hasOutput: true, elapsedMs: 800, tail: '' });
    expect(r.ok).toBe(false);
    expect(r.quick).toBe(true);
    expect(r.text).toContain('3 秒');
    expect(r.nextStep).toBeTruthy();
  });

  it('边界：正好 3000ms 不算秒退（>= 宽限即放行）', () => {
    expect(classify({ exitCode: 0, hasOutput: true, elapsedMs: 3000 }).ok).toBe(true);
    expect(classify({ exitCode: 0, hasOutput: true, elapsedMs: 2999 }).ok).toBe(false);
  });

  it('codegenStateOf：传了 elapsedMs 才启用宽限，不传时行为与 1.42 逐字相同', () => {
    expect(codegenStateOf({ exitCode: 0, hasOutput: true })).toBe('done');
    expect(codegenStateOf({ exitCode: 0, hasOutput: true, elapsedMs: 900 })).toBe('failed');
    expect(codegenStateOf({ exitCode: 0, hasOutput: true, elapsedMs: 9000 })).toBe('done');
    // 取消 / 超时优先于宽限（本来就不是失败）
    expect(codegenStateOf({ cancelled: true, exitCode: 0, hasOutput: true, elapsedMs: 300 })).toBe('cancelled');
    expect(codegenStateOf({ timedOut: true, exitCode: 0, hasOutput: true, elapsedMs: 300 })).toBe('timeout');
  });
});

describe('A1 · 失败类型：认得出具体原因，并给一条能照做的下一步', () => {
  const cases: Array<[string, Record<string, unknown>, string, string]> = [
    ['缺浏览器内核', { exitCode: 1, elapsedMs: 5200, tail: "Executable doesn't exist at C:\\ms-playwright\\chromium-1105" }, 'missing-browser', 'npx playwright install chromium'],
    ['缺 playwright 依赖', { exitCode: 1, elapsedMs: 900, tail: "Error: Cannot find module 'playwright'" }, 'missing-playwright', 'npm i -D playwright'],
    ['profile 被占用', { exitCode: 1, elapsedMs: 1500, tail: 'ProcessSingleton: User data directory is already in use' }, 'profile-locked', '关掉'],
    ['没写权限', { exitCode: 1, elapsedMs: 1200, tail: 'Error: EACCES: permission denied, open ...' }, 'permission', '权限'],
    ['找不到 node', { exitCode: 1, elapsedMs: 300, tail: "'node' is not recognized as an internal command" }, 'no-node', 'Node.js'],
  ];

  for (const [name, input, kind, hint] of cases) {
    it(`${name} → kind=${kind}，下一步含「${hint}」`, () => {
      const r = classify(input);
      expect(r.ok).toBe(false);
      expect(r.kind).toBe(kind);
      expect(r.nextStep).toContain(hint);
    });
  }

  it('退出码 0 但没产物（且活够了宽限期）→ no-output（不是 unknown）', () => {
    const r = classify({ exitCode: 0, hasOutput: false, elapsedMs: 12000, tail: '' });
    expect(r.kind).toBe('no-output');
  });

  it('秒退 + 没产物 → quick-exit（真机实况：假录制器 139ms 就 exit 0）', () => {
    // 顺序很重要：说「录制结束但没有生成脚本」会把人引偏 —— 窗口根本没起来
    const r = classify({ exitCode: 0, hasOutput: false, elapsedMs: 139, tail: 'stub' });
    expect(r.kind).toBe('quick-exit');
    expect(r.quick).toBe(true);
    expect(r.text).toContain('3 秒');
  });

  it('非 0 退出且认不出原因 → exit-nonzero（兜底仍给「看日志尾部」）', () => {
    const r = classify({ exitCode: 2, elapsedMs: 8000, tail: 'something went wrong' });
    expect(r.kind).toBe('exit-nonzero');
    expect(r.nextStep).toContain('日志');
  });

  it('认不出 + 无退出码 → unknown，且不编原因', () => {
    const r = classify({ exitCode: null, elapsedMs: 8000, tail: '' });
    expect(r.kind).toBe('unknown');
    expect(r.ok).toBe(false);
  });
});

describe('A1 · status 回执：failure 只在 failed 时出现（其余形状不变）', () => {
  const failure = { kind: 'missing-browser', exitCode: 1, elapsedMs: 5200, nextStep: 'npx playwright install chromium', tail: 'boom', logPath: 'C:\\u\\codegen\\codegen.log' };

  it('failed → 带 failure（含退出码/耗时/下一步/尾部/日志路径）', () => {
    const d = codegenStatusDataOf({ state: 'failed', runId: 'r1', outputPath: 'p', error: '起不来', failure });
    expect(d.failure).toEqual(failure);
    expect(d.error).toBe('起不来');
  });

  it('done / cancelled / timeout → 不带 failure（1.42 形状逐字不变）', () => {
    for (const state of ['done', 'cancelled', 'timeout', 'running']) {
      const d = codegenStatusDataOf({ state, runId: 'r1', outputPath: 'p', failure });
      expect(d.failure).toBeUndefined();
    }
  });

  it('脏输入（failure 不是对象）不抛，也不产出半截键', () => {
    expect(codegenStatusDataOf({ state: 'failed', failure: 'x' }).failure).toBeUndefined();
    expect(codegenStatusDataOf({ state: 'failed', failure: null }).failure).toBeUndefined();
  });
});

describe('A1 · 落盘日志：限长、可截断、写失败不抛', () => {
  it('路径固定在 <userData>/codegen/codegen.log；空 userData → 空串（不编造路径）', () => {
    expect(codegenLogPathOf('C:\\data')).toBe(path.join('C:\\data', 'codegen', 'codegen.log'));
    expect(codegenLogPathOf('')).toBe('');
  });

  it('tailLines：按行限（默认 20 行）+ 按字符限，超了从尾部保留', () => {
    const many = Array.from({ length: 50 }, (_, i) => `line-${i}`).join('\n');
    const t = tailLines(many);
    expect(t.split('\n')).toHaveLength(20);
    expect(t).toContain('line-49');
    expect(t).not.toContain('line-0\n');
    const long = 'x'.repeat(5000);
    const cut = tailLines(long, { maxLines: 5, maxChars: 100 });
    expect(cut.length).toBeLessThanOrEqual(101); // 可能带一个省略号前缀
    expect(cut.startsWith('…')).toBe(true);
  });

  it('真写盘：小标题 + 追加 + 超上限截断（保留尾部，不切半行）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-cglog-'));
    const logPath = path.join(dir, 'codegen.log');
    try {
      const a = appendCodegenLog(logPath, '==== run 1 ====', 'first line\n');
      expect(a.ok).toBe(true);
      const b = appendCodegenLog(logPath, '', 'second line\n');
      expect(b.ok).toBe(true);
      expect(b.rotated).toBe(false);
      let text = fs.readFileSync(logPath, 'utf8');
      expect(text).toContain('==== run 1 ====');
      expect(text.indexOf('first line')).toBeLessThan(text.indexOf('second line'));

      // 上限压到很小 → 触发截断，文件里留的是尾部而不是开头
      const c = appendCodegenLog(logPath, '', 'TAIL-MARKER\n' + 'y'.repeat(500) + '\n', { cap: 200 });
      expect(c.ok).toBe(true);
      expect(c.rotated).toBe(true);
      text = fs.readFileSync(logPath, 'utf8');
      expect(text).toContain('已截断');
      expect(text).toContain('TAIL-MARKER');
      expect(text).not.toContain('==== run 1 ====');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('写不进去（目录被占成文件）→ 返回 ok:false，不抛', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-cglog-bad-'));
    const blocker = path.join(dir, 'codegen');
    fs.writeFileSync(blocker, 'x', 'utf8'); // codegen 是文件，mkdir 必失败
    try {
      const r = appendCodegenLog(path.join(blocker, 'codegen.log'), '', 'boom\n');
      expect(r.ok).toBe(false);
      expect(typeof r.error).toBe('string');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * 静态接线门（同 `hitSession.test.ts` 的 B-1 做法）：
 * 纯函数有单测 ≠ 生产路径真的用了它。这三条盯的是「接上了没有」——
 * 1.43.0 之前 `settle` 只算 state/bytes，失败原因从来没进过回执。
 */
describe('A1 · 生产接线（静态门）', () => {
  const root = path.resolve(__dirname, '../../..');
  const ipc = fs.readFileSync(path.join(root, 'electron', 'ipc-element.js'), 'utf8');
  const ui = fs.readFileSync(path.join(root, 'src', 'components', 'codegen', 'ElementLibTab.tsx'), 'utf8');

  it('主进程：settle 传 elapsedMs、调 classify、把 failure 挂到会话上', () => {
    expect(ipc).toContain('classifyCodegenSpawnFailure({');
    expect(ipc).toMatch(/codegenStateOf\(Object\.assign\(\{\}, ev, \{ hasOutput, elapsedMs \}\)\)/);
    expect(ipc).toContain('session.failure = {');
    // 日志：会话头 + 子进程两路输出都进落盘文件
    expect(ipc).toContain('appendCodegenLog(session.logPath');
    expect(ipc).toMatch(/child\.stderr\.on\('data', \(d\) => \{ captureChildOutput/);
  });

  it('主进程：失败文案不许带绝对路径（③-03），路径只在 failure.logPath 里', () => {
    // session.error 取的是 verdict.text（CODEGEN_FAIL_KINDS 的文案），不是日志内容
    expect(ipc).toContain('session.error = verdict.text;');
  });

  it('渲染层：failed 时既设错误文案也设诊断块（1.42 之前此处什么都不显示）', () => {
    expect(ui).toContain("if (next.state === 'failed') {");
    expect(ui).toContain('setCodegenFailure(next.failure ?? null)');
    expect(ui).toContain('data-el="codegen-failure"');
    expect(ui).toContain('data-el="codegen-next-step"');
    expect(ui).toContain('data-el="codegen-tail"');
    // 重新录制时必须清掉上一轮的诊断
    expect(ui).toMatch(/setCodegenFailure\(null\)/);
  });
});
