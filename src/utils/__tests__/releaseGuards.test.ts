/**
 * B5（借鉴清单 P0）· 发版两道闸：发版前拦「脏/错分支」，push 后核实「已落地」。
 *
 * 守的是一个「发完才发现」的缺陷：`scripts/release.js` 原来只查工作区，
 * 于是「顺手改的一个文件」会被这次发版悄悄带上，挂在一个 `chore: X.Y.Z（…）`
 * 的提交名下面 —— 发完之后没人能说清那一版到底含了什么。
 *
 * ⚠️ 1.43.0 修正：第一版把「本地领先 origin/master」判成失败，结果**第一次用就把自己拦住**了
 * （发版流程本来就是「本地提交 → 构建 → push」）。现在拆成：
 *   · 发版前 → 只拦「脏」「不在 master」，待推提交降级为 `include` 提示；
 *   · push 后 → `pushGuard` 确认远端已包含 HEAD（上游那条检查真正想防的东西）。
 */
import { describe, it, expect } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { releaseGuard, pushGuard } = require('../../../scripts/lib/release-guards.js');

describe('releaseGuard · 发版前（只拦确定有问题的）', () => {
  it('干净 + 在 master → 放行，include 为空', () => {
    const r = releaseGuard({ dirty: '', branch: 'master', hasUpstream: true, aheadCount: 0, aheadList: '' });
    expect(r).toEqual({ ok: true, problems: [], hint: '', include: { count: 0, list: '' } });
  });

  it('工作区有改动 → 拒，并给出改动清单', () => {
    const r = releaseGuard({ dirty: ' M src/App.tsx', branch: 'master', hasUpstream: true, aheadCount: 0 });
    expect(r.ok).toBe(false);
    expect(r.problems.map((p: { code: string }) => p.code)).toEqual(['dirty']);
    expect((r.problems[0] as { text: string }).text).toContain('src/App.tsx');
    expect(r.hint).toContain('master');
  });

  it('本地有未推送提交 → **放行**，但要带出「本版会包含哪几个」（这是发版的正常状态）', () => {
    const r = releaseGuard({
      dirty: '',
      branch: 'master',
      hasUpstream: true,
      aheadCount: 2,
      aheadList: 'abc1234 feat: 新增 X\ndef5678 fix: 修 Y',
    });
    expect(r.ok).toBe(true);
    expect(r.problems).toEqual([]);
    expect(r.include.count).toBe(2);
    expect(r.include.list).toContain('feat: 新增 X');
  });

  it('不在 master 上 → 拒（脚本只会 push origin master，推的是别的东西）', () => {
    const r = releaseGuard({ dirty: '', branch: 'feature/x', hasUpstream: true, aheadCount: 0 });
    expect(r.ok).toBe(false);
    expect(r.problems.map((p: { code: string }) => p.code)).toEqual(['branch']);
  });

  it('取不到 origin/master（hasUpstream=false）→ ahead 归零，不制造假数据', () => {
    const r = releaseGuard({ dirty: '', branch: 'master', hasUpstream: false, aheadCount: 7 });
    expect(r.ok).toBe(true);
    expect(r.include.count).toBe(0);
  });

  it('脏/错分支同时命中时全列出来（一次改完，不要挤牙膏）', () => {
    const r = releaseGuard({ dirty: ' M a.js', branch: 'dev', hasUpstream: true, aheadCount: 1, aheadList: 'aaa bbb' });
    expect(r.problems.map((p: { code: string }) => p.code)).toEqual(['dirty', 'branch']);
    expect(r.ok).toBe(false);
  });

  it('脏值输入不抛（dirty 是 undefined / aheadCount 是 NaN、负数）', () => {
    expect(releaseGuard({}).ok).toBe(true);
    expect(releaseGuard({ aheadCount: Number.NaN, hasUpstream: true }).include.count).toBe(0);
    expect(releaseGuard({ aheadCount: -3, hasUpstream: true }).include.count).toBe(0);
  });
});

describe('pushGuard · push 之后（核实已落地）', () => {
  it('远端已包含 HEAD（ahead=0）→ 放行', () => {
    const r = pushGuard({ hasUpstream: true, aheadCount: 0 });
    expect(r).toEqual({ ok: true, skipped: false, problems: [], hint: '' });
  });

  it('push 之后仍然领先 → 拒，并说明「tag 会指向远端不可达的提交」', () => {
    const r = pushGuard({ hasUpstream: true, aheadCount: 1, aheadList: 'abc1234 feat: X' });
    expect(r.ok).toBe(false);
    expect(r.problems[0].code).toBe('push-not-landed');
    expect(r.problems[0].text).toContain('1 个提交');
    expect(r.problems[0].text).toContain('feat: X');
    expect(r.hint).toContain('git push origin master');
  });

  it('取不到 origin/master → 跳过（skipped），不制造假红', () => {
    const r = pushGuard({ hasUpstream: false, aheadCount: 3 });
    expect(r.ok).toBe(true);
    expect(r.skipped).toBe(true);
  });

  it('脏值输入不抛（aheadCount 是 NaN / undefined）', () => {
    expect(pushGuard({ hasUpstream: true }).ok).toBe(true);
    expect(pushGuard({ hasUpstream: true, aheadCount: Number.NaN }).ok).toBe(true);
  });
});

/**
 * 作用域静态门（1.44.0 发版实况）：
 * `aheadOf` 原来写在 `if (!dryRun) {}` 块里，push 成功后第 5 步引用它 →
 * `ReferenceError: aheadOf is not defined`。结果是「代码推上去了、Release 没建」，
 * 只能手工补三步。这条断言把「必须定义在模块作用域」钉住。
 */
describe('release.js · aheadOf 必须在模块作用域（1.44.0 回归）', () => {
  const src = require('fs').readFileSync(require('path').resolve(__dirname, '../../../scripts/release.js'), 'utf8');

  it('声明在行首（= 模块顶层），不是缩进在某个块里', () => {
    expect(src).toMatch(/^const aheadOf = \(ref\) => \{/m);
    // 注意：这里只能用 [ \t] 而不是 \s —— `\s` 会吃掉换行，任何空行后的顶格声明都会被误判成缩进
    expect(src).not.toMatch(/^[ \t]+const aheadOf = /m);
  });

  it('两个使用点都在：发版前的脏检查、push 后的落地核对', () => {
    const hits = src.match(/aheadOf\('origin\/master'\)/g) || [];
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(src).toContain('const pushed = pushGuard(');
  });
});
