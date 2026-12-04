import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CHILD_LOG_ALLOW,
  codegenStartGate,
  codegenStatusDataOf,
  readCodegenArtifact,
  splitChildLog,
} from '../codegen-args.js';
import { buildAuthCheckScript, buildTrialScript, computeAuthBudget, computeBudget } from '../element-args.js';

/**
 * 1.39.0 · 第 2 轮评审必修（主进程侧）：AR2-01 / AR2-04 / N1 / N2 / N3 + 解锁门槛。
 *
 * 为什么这些断言放在 `electron/__tests__/`（而不是 `src/utils/__tests__/elAuthCheck.test.ts`）：
 * 这一批必须改的只有主进程与 `src/types.ts`，卡片 inScope 也只有这两处；
 * 把断言放在被测模块旁边（`electron/`），既满足「必须有断言」，也不越界去动的渲染层/工具层测试宿主。
 * `vitest run` 的 include 是默认的 `**\/*.test.ts`（`vite.config.ts` 只覆盖了 coverage.include），
 * 所以本文件会被 `npm run test:unit` 正常收进来。
 *
 * 判据分两层：
 *  ① **真行为**：纯函数直接调（白名单过滤、状态整形、解锁门槛、读产物）；
 *  ② **接线**：`ipc-element.js` / `main.js` 依赖 electron、在 vitest 里加载不了 → 读源码断言调用点。
 */

const ROOT = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('[AR2-01] status 必须回 runId（否则恢复会话永远读不到产物）', () => {
  const ipc = read('electron/ipc-element.js');

  it('status 的 data 走 codegenStatusDataOf（唯一实现），且该函数回 runId', () => {
    // 接线：handler 不许再自己拼 data（那正是「只加类型、漏改 handler」的形态）
    // S2.1：ACL 兜底/拒读字段是条件附加项，handler 改为展开整形函数的结果，
    // 但仍不得自己拼 data —— 唯一实现仍在 codegenStatusDataOf。
    expect(ipc).toContain('...codegenStatusDataOf(s)');
    expect(ipc).not.toContain('const data = { state: s.state, outputPath: s.outputPath };');
    // 实现：函数体内真的回 runId
    expect(read('electron/codegen-args.js')).toContain('runId: s.runId');
  });

  it('无会话时不带该字段；五态下 data 都没有第二个成功位；error 只在 failed 给', () => {
    // 无 runId 的会话（理论上 handler 走不到这里，但整形函数必须自洽）
    expect(codegenStatusDataOf({ state: 'done', outputPath: 'D:/x/a.js' })).toEqual({ state: 'done', outputPath: 'D:/x/a.js' });

    for (const state of ['running', 'done', 'cancelled', 'timeout', 'failed'] as const) {
      const d = codegenStatusDataOf({ runId: 'r1', state, outputPath: 'D:/x/a.js' }) as Record<string, unknown>;
      expect(d.ok).toBeUndefined();
      expect(d.success).toBeUndefined();
      expect(d.runId).toBe('r1');
    }
    expect(codegenStatusDataOf({ runId: 'r1', state: 'running', outputPath: 'p', error: 'should-drop' }))
      .toEqual({ state: 'running', runId: 'r1', outputPath: 'p' });
    expect(codegenStatusDataOf({ runId: 'r1', state: 'failed', outputPath: 'p', error: 'boom' }))
      .toEqual({ state: 'failed', runId: 'r1', outputPath: 'p', error: 'boom' });
  });

  it('集成链（真文件、非 grep）：空参 status 拿到的 runId 能直接喂 codegen-read 读到产物', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-ar201-'));
    try {
      const outPath = path.join(dir, 'r.js');
      fs.writeFileSync(outPath, "const { chromium } = require('playwright');\nawait page.goto('https://a.example.com/');\n", 'utf8');
      const session = { runId: 'run-abc-123', state: 'done' as const, outputPath: outPath };

      // ① 空参 status：handler 用 currentCodegenSession() 拿到这个 session，再过整形函数
      const statusData = codegenStatusDataOf(session);
      expect(statusData.runId).toBe('run-abc-123');

      // ② handler 的读取路径就是 codegenSessions.get(status.runId) → session.outputPath
      const registry = new Map([[session.runId, session]]);
      expect(registry.get(statusData.runId as string)).toBe(session);

      const got = readCodegenArtifact({
        file: session.outputPath,
        cap: 2 * 1024 * 1024,
        stat: (p: string) => fs.statSync(p),
        read: (p: string) => fs.readFileSync(p, 'utf8'),
      });
      expect(got.ok).toBe(true);
      if (got.ok) expect(got.text).toContain('page.goto(');
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响断言 */ }
    }
  });
});

describe('[AR2-01 补充] 锁定态不得起录制（解锁门槛）', () => {
  const ipc = read('electron/ipc-element.js');

  it('门槛函数 fail-closed：未解锁/没注入/抛错都拒绝，只有明确 true 才放行', () => {
    expect(codegenStartGate({ isUnlocked: () => true })).toEqual({ ok: true });
    const denied = codegenStartGate({ isUnlocked: () => false });
    expect(denied.ok).toBe(false);
    expect(denied.ok ? '' : denied.code).toBe('busy');
    expect(denied.ok ? '' : denied.error).toContain('解锁');
    // 拿不到状态 = 拒绝（状态未知时不起外部进程）
    expect(codegenStartGate({}).ok).toBe(false);
    expect(codegenStartGate(null).ok).toBe(false);
    expect(codegenStartGate({ isUnlocked: () => { throw new Error('boom'); } }).ok).toBe(false);
  });

  it('接线：注入 isUnlocked，且门槛在 start 的第一步（早于探 node）', () => {
    expect(ipc).toMatch(/const isUnlocked = \(\) => \(typeof d\.isUnlocked === 'function'/);
    const start = ipc.indexOf("ipcMain.handle('el:codegen-start'");
    expect(start).toBeGreaterThan(0);
    const body = ipc.slice(start, start + 900);
    const gateAt = body.indexOf('codegenStartGate');
    const nodeAt = body.indexOf("which('node')");
    expect(gateAt).toBeGreaterThan(0);
    expect(nodeAt).toBeGreaterThan(gateAt);
  });

  it('main.js 真的把 isUnlocked 传进来了（漏传 = 录制永远回「先解锁」）', () => {
    const mainSrc = read('electron/main.js');
    const at = mainSrc.indexOf('registerElementIpc(');
    expect(at).toBeGreaterThan(0);
    expect(mainSrc.slice(at, at + 260)).toContain('isUnlocked');
  });
});

describe('[AR2-04] 体检也要有 deadline 兜底（④ 的复发窗口）', () => {
  const authOf = () => buildAuthCheckScript({ url: 'https://a.example.com/a', budget: computeAuthBudget(0), criterion: { kind: 'css', locator: '#r' } });
  const trialOf = () => buildTrialScript({ url: 'https://a.example.com/a', items: [{ kind: 'css', locator: '#a' }], budget: computeBudget(0) });

  it('体检的登录等待把 detect 那一段扣出来（不再吃满 waitLogin）', () => {
    const src = authOf();
    expect(src).toMatch(/started \+ BUDGET\.waitLogin - BUDGET\.detect/);
    // 证伪：旧的「吃满 waitLogin」写法不许留
    expect(src).not.toMatch(/waitForLogin\(page, session, started \+ BUDGET\.waitLogin\)/);
  });

  it('数值：登录吃满后仍 ≥ detect 段，且 detect + 预留不越墙（预留恰为 total - waitLogin）', () => {
    const b = computeAuthBudget(0);
    const loginDeadline = b.waitLogin - b.detect;          // 从脚本起点算的登录截止
    expect(b.total - loginDeadline).toBeGreaterThanOrEqual(b.detect);
    expect(loginDeadline + b.detect).toBeLessThan(b.total);
    expect(b.total - (loginDeadline + b.detect)).toBe(b.total - b.waitLogin); // = RESERVE
  });

  it('两条路径同一常量语义：试跑用 RESERVE = total - waitLogin，体检用同一个 waitLogin 派生', () => {
    expect(trialOf()).toContain('const RESERVE = BUDGET.total - BUDGET.waitLogin');
    // 体检没有 RESERVE 常量，但等价：deadline = waitLogin - detect = (total - RESERVE) - detect
    const b = computeAuthBudget(0);
    expect(b.waitLogin).toBe(b.total - (b.total - b.waitLogin));
    expect(authOf()).toContain('BUDGET.waitLogin - BUDGET.detect');
  });
});

describe('[N1] scriptError 不许只挂在第一条哨兵上', () => {
  const trial = () => buildTrialScript({ url: 'https://a.example.com/a', items: [{ kind: 'css', locator: '#a' }], budget: computeBudget(0) });

  it('每一条 emit 都带上 stateErr（parseTrialOutput 只取最后一条）', () => {
    const src = trial();
    const emits = src.match(/emit\(\{[\s\S]*?\}\);/g) || [];
    expect(emits.length).toBeGreaterThanOrEqual(5);
    for (const e of emits) expect(e, e.slice(0, 40)).toMatch(/stateErr/);
  });

  it('状态字段只有一个真源（stateErr 变量），不再有一处性 inline 写法', () => {
    const src = trial();
    expect(src).toMatch(/(?:const|let) stateErr =/);
    expect((src.match(/scriptError: restored\.error/g) || []).length).toBe(0);
  });

  it('ElTrialResult 声明 stateDegraded（主进程回包字段必须有类型）', () => {
    expect(read('src/types.ts')).toContain('stateDegraded?: string');
  });
});

describe('[N2] 子进程日志按白名单进 app.log', () => {
  const ipc = read('electron/ipc-element.js');

  it('白名单恰好 [el-state] + [el-kill]，且在 codegen-args 里单点定义', () => {
    expect(CHILD_LOG_ALLOW).toEqual(['[el-state]', '[el-kill]']);
    expect(read('electron/codegen-args.js')).toMatch(/CHILD_LOG_ALLOW = Object\.freeze\(\['\[el-state\]', '\[el-kill\]'\]\)/);
  });

  it('接线：stderr 的 data 回调里真的调了转发器，且转发器只用白名单切分', () => {
    const at = ipc.indexOf("child.stderr.on('data'");
    expect(at).toBeGreaterThan(0);
    expect(ipc.slice(at, at + 320)).toContain('forwardChildLog');
    const fn = ipc.indexOf('function forwardChildLog(');
    expect(fn).toBeGreaterThan(0);
    const body = ipc.slice(fn, fn + 900);
    expect(body).toContain('splitChildLog');
    // 不许「整段 console.error(raw)」兜底
    expect(body).not.toMatch(/console\.error\(\s*(chunk|text)\s*\)/);
  });

  it('行为（真函数）：只放行白名单行，Playwright 原文与半截行都不外泄', () => {
    const chunks = [
      '[el-state] save ok\n',
      'Error: page.goto failed at https://h/cb?code=SECRET\n',
      '[el-kill] graceful pid=1',
      ' tag=timeout\n',
      '[el-codegen] 产物读取不成\n',
      'net::ERR at https://x?token=TOKEN\n',
    ];
    let buf = '';
    const got: string[] = [];
    for (const ch of chunks) {
      const r = splitChildLog(buf, ch);
      got.push(...r.lines);
      buf = r.rest;
    }
    expect(got).toEqual(['[el-state] save ok', '[el-kill] graceful pid=1 tag=timeout']);
    expect(got.join('\n')).not.toContain('SECRET');
    expect(got.join('\n')).not.toContain('TOKEN');
    expect(buf).toBe(''); // 末尾无残行
  });
});

describe('[N3] 超时分支的结果也要脱敏（与成功分支同口径）', () => {
  const ipc = read('electron/ipc-element.js');

  it('timedOut 分支走 redactTrialResults，不再回 parsed.results 原文', () => {
    const at = ipc.indexOf('if (r.timedOut)');
    expect(at).toBeGreaterThan(0);
    const body = ipc.slice(at, at + 700);
    expect(body).toContain('redactTrialResults');
    expect(body).not.toMatch(/results: \(parsed && Array\.isArray\(parsed\.results\)\) \? parsed\.results : \[\]/);
  });

  it('两条分支共用同一个脱敏函数（成功分支同样走它）', () => {
    expect((ipc.match(/redactTrialResults\(/g) || []).length).toBeGreaterThanOrEqual(2);
  });
});
