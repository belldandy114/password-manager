/**
 * B5（借鉴清单 P0）· 发版前的两道闸：工作区干净 + 没有未推送提交。
 *
 * 守的是一个「发完才发现」的缺陷：`scripts/release.js` 原来只查工作区，
 * 于是「上次没推上去的提交」会被这次发版悄悄带上，挂在一个
 * `chore: X.Y.Z（…）` 的提交名下面 —— 发完之后没人能说清那一版到底含了什么
 * （上游为此专门补了一条 commit `8b599c6`）。
 */
import { describe, it, expect } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { releaseGuard } = require('../../../scripts/lib/release-guards.js');

describe('releaseGuard · 发版前的两道闸', () => {
  it('干净 + 在 master + 没有待推提交 → 放行', () => {
    const r = releaseGuard({ dirty: '', branch: 'master', hasUpstream: true, aheadCount: 0, aheadList: '' });
    expect(r).toEqual({ ok: true, problems: [], hint: '' });
  });

  it('工作区有改动 → 拒，并给出改动清单', () => {
    const r = releaseGuard({ dirty: ' M src/App.tsx', branch: 'master', hasUpstream: true, aheadCount: 0 });
    expect(r.ok).toBe(false);
    expect(r.problems.map((p: { code: string }) => p.code)).toEqual(['dirty']);
    expect((r.problems[0] as { text: string }).text).toContain('src/App.tsx');
    expect(r.hint).toContain('master');
  });

  it('本地有未推送提交 → 拒，并把提交清单贴出来（这才知道会被带上什么）', () => {
    const r = releaseGuard({
      dirty: '',
      branch: 'master',
      hasUpstream: true,
      aheadCount: 2,
      aheadList: 'abc1234 feat: 新增 X\ndef5678 fix: 修 Y',
    });
    expect(r.ok).toBe(false);
    expect(r.problems.map((p: { code: string }) => p.code)).toEqual(['unpushed']);
    expect((r.problems[0] as { text: string }).text).toContain('2 个提交');
    expect((r.problems[0] as { text: string }).text).toContain('feat: 新增 X');
  });

  it('不在 master 上 → 拒（脚本只会 push origin master，推的是别的东西）', () => {
    const r = releaseGuard({ dirty: '', branch: 'feature/x', hasUpstream: true, aheadCount: 0 });
    expect(r.ok).toBe(false);
    expect(r.problems.map((p: { code: string }) => p.code)).toEqual(['branch']);
  });

  it('取不到 origin/master（hasUpstream=false）→ 跳过该检查，不制造假红', () => {
    const r = releaseGuard({ dirty: '', branch: 'master', hasUpstream: false, aheadCount: 7 });
    expect(r.ok).toBe(true);
  });

  it('多条同时命中时全列出来（一次改完，不要挤牙膏）', () => {
    const r = releaseGuard({ dirty: ' M a.js', branch: 'dev', hasUpstream: true, aheadCount: 1, aheadList: 'aaa bbb' });
    expect(r.problems.map((p: { code: string }) => p.code)).toEqual(['dirty', 'branch', 'unpushed']);
    expect(r.ok).toBe(false);
  });

  it('脏值输入不抛（dirty 是 undefined / aheadCount 是 NaN）', () => {
    expect(releaseGuard({}).ok).toBe(true);
    expect(releaseGuard({ aheadCount: Number.NaN, hasUpstream: true }).ok).toBe(true);
  });
});
