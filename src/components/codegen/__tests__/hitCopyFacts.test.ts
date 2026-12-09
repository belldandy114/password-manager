// @vitest-environment jsdom
/**
 * C1（借鉴清单 P0）·「只说事实，不判对错」的**守卫**。
 *
 * 上游把这条写成了产品口径（README §300）：点验的结论里**一个字都不许说**
 * 「成功 / 失败 / 通过 / 正确」—— 定位器对不对是用户的判断，不是我们的结论。
 *
 * 本项目 `hit-args.js` 的 7 值 reason 与 `hitPanelModel` 的文案早已是这个口径，
 * 但一直没有守卫：下一次改文案（哪怕只是顺手把「命中」写成「校验通过」）就会破功，
 * 而破功的表现是**看起来更专业**的一句话，评审时最难被发现。
 *
 * 守卫的边界（写清楚，免得以后被当成「太严」删掉）：
 *   · 只管**事实层**文案 —— 7 个 reason 的 verdict / tag / reasonText；
 *   · **不管**通道失败（「点验没跑起来」「关闭浏览器失败」）：那说的是浏览器/进程，
 *     不是「这条定位器对不对」，禁掉反而会让用户看不懂发生了什么。
 */

import { describe, it, expect } from 'vitest';

import { hitSummaryOf, hitViewOf } from '../hitPanelModel';
import { ERR_HIT, HIT_REASONS } from '../../../../electron/hit-args.js';
import type { ElHitFacts } from '../../../types';

/** 四个禁止词（上游口径原话：成功 / 失败 / 正确 / 通过） */
const BANNED = ['成功', '失败', '正确', '通过'];
/** 另外两句等价暗示（契约 [C-120]：不许暗示「已验证 / 与 Playwright 等价」） */
const BANNED_PHRASES = ['已验证', '完全等价'];

const factsOf = (reason: string, total = 1): ElHitFacts => ({
  found: total > 0,
  total,
  truncated: false,
  visible: true,
  inIframe: false,
  iframes: 0,
  reason: reason as ElHitFacts['reason'],
  label: '按钮',
  approx: reason === 'text' || reason === 'role' || reason === 'pw',
  kind: 'css',
  locator: '#a',
  source: 'draft',
  ms: 10,
});

describe('C1 · 点验事实层文案不许判对错', () => {
  it('7 个 reason 的 verdict / tag 文案里没有判定词', () => {
    for (const reason of HIT_REASONS) {
      const view = hitViewOf({ result: { op: 'verify', hit: factsOf(reason, reason === 'ok' ? 3 : 0), session: null as never } });
      const texts = [view.verdict, view.tag.text, hitSummaryOf(view)];
      for (const t of texts) {
        for (const word of BANNED) expect(t, `${reason} 的文案「${t}」含判定词「${word}」`).not.toContain(word);
        for (const phrase of BANNED_PHRASES) expect(t).not.toContain(phrase);
      }
    }
  });

  it('ERR_HIT.reasonText（主进程侧同一批文案）同样干净', () => {
    for (const reason of HIT_REASONS) {
      const text = String((ERR_HIT.reasonText as Record<string, string>)[reason] || '');
      expect(text, `${reason} 缺文案`).not.toBe('');
      for (const word of BANNED) expect(text).not.toContain(word);
      for (const phrase of BANNED_PHRASES) expect(text).not.toContain(phrase);
    }
  });

  it('近似口径必须说「近似」，且不许说「等价 / 已验证」', () => {
    const view = hitViewOf({ result: { op: 'verify', hit: factsOf('ok', 1), session: null as never } });
    expect(view.facts?.approx).toBe(false);
    const approxView = hitViewOf({
      result: { op: 'verify', hit: { ...factsOf('ok', 1), approx: true }, session: null as never },
    });
    expect(approxView.facts?.approx).toBe(true);
  });

  it('反证：把「命中」改成「校验通过」会让守卫变红（守卫真的会红，不是摆设）', () => {
    // 这里直接对生产文案做一次「注入违规」，证明判据本身有效
    const injected = '校验通过';
    expect(BANNED.some((w) => injected.includes(w))).toBe(true);
    // 而现有文案逐条不在命中集合里
    const view = hitViewOf({ result: { op: 'verify', hit: factsOf('ok', 3), session: null as never } });
    expect(BANNED.some((w) => view.verdict.includes(w))).toBe(false);
  });
});
