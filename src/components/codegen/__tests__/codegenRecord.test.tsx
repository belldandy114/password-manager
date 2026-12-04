/**
 * @vitest-environment jsdom
 *
 * ③「录制」按钮（1.39.0 / 契约 §3.5）—— 渲染层机械判据：AC-CG-12（落点）、AC-CG-14（disabled 三档）、
 * AC-CG-15（地址校验不发 IPC）、忙碌态文案、失败可读。
 *
 * 三条不能只靠「手工点一下」的口径：
 * 1. **按钮必须在页级动作行、不在任何折叠组里**（③-14）：收起任意组都不能丢掉录制入口；
 * 2. **不可用原因必须可见**（③-08 与 `ElementLibTab.tsx:1020-1021` 的既有裁决）：
 *    Chromium 下原生 `disabled` 的 `<button>` 不派发指针事件 → `title` 不会弹出，
 *    所以原因写在按钮下方一行（`data-el="codegen-hint"`），不是 tooltip；
 * 3. **通道缺失 / 无会话都不是错误**：`elCodegenStart` 不存在 → 禁用 + 说明，点了不报错；
 *    `status` 回 `codeGenStatusMissing`（`code:'unknown-run'`）→ 普通态（不弹错、不显示「录制中」）。
 *
 * ================================================================
 * 等待口径（1.39.0 t14/t19 定稿，**本文件所有新增断言都按这条写**）
 * ================================================================
 *
 * **等值到位，不等元素出现。**
 *
 * 反例（曾经的真实失败形态）：`await waitFor(() => expect(querySelector('[data-auth="verdict"]')).toBeTruthy())`
 * 之后立刻 `expect(querySelector('[data-pg-summary="auth"]').textContent).toContain('已登录')`。
 * 这两段 DOM 不在**同一次提交**里落地 —— 结论横幅由 `AuthCheckPanel` 自己的 `result` 渲染，
 * 而组头摘要要先经 `onSummary` 上抛、父组件 setState 再渲染一次。于是「等横幅出现」会命中
 * 「横幅已渲染、摘要还差一帧」的窗口：单文件跑（更快）几乎必过，全量跑（并发、机器忙时那一帧更长）
 * 就会间歇红 —— 这正是 t13 观测到的「4 次里 1 次红」。
 *
 * 正确写法：把**最终要断言的那个值**放进 `waitFor` 的回调里：
 *
 * ```ts
 * await waitFor(() => {
 *   const sum = container.querySelector('[data-pg-summary="auth"]');
 *   expect(sum?.textContent).toContain('已登录');   // ← 判据是值，不是「有没有这个节点」
 * });
 * ```
 *
 * 同理适用于 `<textarea>.value`、`aria-expanded`、`data-pg-collapsed`、toast 文本、mock 的调用次数。
 * **禁止**用 `skip` / `retry` / 加大 `timeout` 掩盖：那是把「还差一帧」变成「等更久」，全量并发下仍会红。
 * 唯一的例外是「等某物**消失**」（`toBeNull()`）—— 它本身就是终态判据，不需要额外值。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';

import { ElementLibTab } from '../ElementLibTab';

const PAGE = {
  id: 'pom-1',
  name: '登录页',
  baseUrl: 'https://example.com/login',
  className: 'LoginPage',
  elements: [{ id: 'el-1', name: '账号框', locator: '#account', kind: 'css', source: 'manual' }],
  note: '',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const noToast = () => () => {};
const noAsk = () => {};

function install(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const api: Record<string, unknown> = {
    wsGet: vi.fn(async (key: string) => ({
      success: true,
      data: key === 'pomPages' ? [PAGE] : [],
    })),
    wsSet: vi.fn(async () => ({ success: true })),
    logTail: vi.fn(async () => ({ success: true, data: { text: '' } })),
    logOpen: vi.fn(async () => ({ success: true })),
    elHitTest: vi.fn(async () => ({ success: true, data: { session: { open: false } } })),
    readTextFile: vi.fn(async () => ({ success: true, data: { text: '' } })),
    ...overrides,
  };
  (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = api;
  return { api, calls };
}

/** 等元素库渲染完（试跑按钮是既有的稳定锚点） */
const ready = (c: HTMLElement) => waitFor(() => expect(c.querySelector('[data-el-trial="run"]')).toBeTruthy());

beforeEach(() => {
  cleanup();
  localStorage.clear();
  localStorage.setItem('pm.el.workDir', 'D:\\pm-el');
});

describe('③-14 落点：页级动作行，且不在任何**可折叠**组里', () => {
  it('按钮存在，data-el="codegen-record"，与「粘贴导入 / 试跑」同一行，且所在组没有折叠控件', async () => {
    install({ elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'r1', outputPath: 'D:\\x\\a.js' } })) });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);

    const btn = container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement;
    expect(btn).toBeTruthy();
    /*
     * 落点判定（③-14 的原话是「页级动作行（与『加元素 / 粘贴导入 / 试跑』同一行）」，理由是
     * 「**折叠后**就没有录制入口了」）。1.39 把这一行连同元素表一起放进了 `el-table` **主体组**
     * （`collapsible={false}`，没有折叠控件、body 恒显）—— 于是「找不到入口」的风险为 0，
     * 而按钮仍在契约指定的那条 `.tool-inline.mt-16` 行里。所以判据取「**不在任何可折叠组内**」，
     * 而不是字面的「不在任何 ElGroup 内」（后者与「放在 994-1031 那一行」自相矛盾）。
     */
    const grp = btn.closest('[data-pg-group]');
    expect(grp).not.toBeNull();
    expect(grp!.getAttribute('data-pg-group')).toBe('el-table');
    // 该组**没有折叠控件**（头里只有「保存页面 / 生成 POM」两个业务按钮）：无 aria-expanded、无 caret
    const head = grp!.querySelector('.pnl-head') as HTMLElement;
    expect(head.getAttribute('aria-expanded')).toBeNull();
    expect(head.getAttribute('role')).toBeNull();
    expect(head.querySelector('.pnl-caret')).toBeNull();   // 头里没有 caret（caret 只在折叠头上）

    const row = btn.parentElement as HTMLElement;
    expect(row.className).toContain('tool-inline');
    expect(row.querySelector('[data-el-trial="run"]')).toBeTruthy();
    expect(btn.getAttribute('data-el-codegen')).toBe('run');
  });
});

describe('③-08 / ③-15：disabled 三档 + 原因可见', () => {
  it('channel-missing：没有 elCodegenStart → 禁用 + aria-disabled + data-el-why + 可见说明', async () => {
    install(); // 故意不提供 elCodegenStart
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    // t19：等**原因文案**到位，而不是等 hint 节点出现（同文件头的等待口径）
    await waitFor(() => {
      const el = container.querySelector('[data-el="codegen-hint"]') as HTMLElement | null;
      expect(el?.textContent).toContain('录制通道未就绪');
    });

    const btn = container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    expect(btn.getAttribute('data-el-why')).toBe('channel-missing');
    expect(btn.textContent).toContain('录制（更新后可用）');
    const hint = container.querySelector('[data-el="codegen-hint"]') as HTMLElement;
    expect(hint.textContent).toContain('录制通道未就绪');
  });

  it('no-url：清空 baseUrl → 禁用 + data-el-why=no-url + 原因写明要填页面地址', async () => {
    install({ elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'r1', outputPath: 'D:\\x\\a.js' } })) });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);

    const baseInput = container.querySelector('input[placeholder="https://example.com/login"]') as HTMLInputElement;
    fireEvent.change(baseInput, { target: { value: '' } });

    const btn = container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('data-el-why')).toBe('no-url');
    const hint = container.querySelector('[data-el="codegen-hint"]') as HTMLElement;
    expect(hint.textContent).toContain('页面地址');
  });

  it('可用态：有通道 + 有 baseUrl → 不禁用，data-el-why 不出现', async () => {
    install({ elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'r1', outputPath: 'D:\\x\\a.js' } })) });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    const btn = container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    expect(btn.getAttribute('data-el-why')).toBeNull();
    expect(btn.textContent).toContain('录制');
  });

  it('③-15：地址非 http(s) → 点按钮只给 toast，**不发起 IPC**', async () => {
    const start = vi.fn(async () => ({ success: true, data: { runId: 'r1', outputPath: 'D:\\x\\a.js' } }));
    install({ elCodegenStart: start });
    const toasts: string[] = [];
    const { container } = render(<ElementLibTab addToast={(m: string) => { toasts.push(m); }} ask={noAsk} />);
    await ready(container);

    const baseInput = container.querySelector('input[placeholder="https://example.com/login"]') as HTMLInputElement;
    fireEvent.change(baseInput, { target: { value: 'example.com/login' } }); // 无协议头
    const btn = container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement;
    expect(btn.disabled).toBe(false); // 非空 → 不 disable，点了给原因
    fireEvent.click(btn);

    await waitFor(() => expect(toasts.join('|')).toContain('页面地址为空或不是 http(s)'));
    expect(start).not.toHaveBeenCalled();
  });
});

describe('③-01a / ③-03：调用与忙碌/会话态', () => {
  it('点击 → 调 el:codegen-start（带 url + workDir）→ running 后文案转「停止录制」并带 data-el-state', async () => {
    const start = vi.fn(async (_input: { url: string; workDir?: string }) => ({
      success: true, data: { runId: 'run-1', outputPath: 'D:\\x\\a.js' },
    }));
    install({
      elCodegenStart: start,
      /*
       * AR-01 之后，挂载会先调一次**无参** status。本用例验证「点击 → 调 start」，
       * 所以挂载期必须回 `unknown-run`（普通态），start 被调过之后才回 running。
       * （旧版本这里恒回 running：挂载即进录制中态、按钮变「停止录制」→ 点它只会走 stop。）
       */
      elCodegenStatus: vi.fn(async () => (
        start.mock.calls.length
          ? { success: true, data: { state: 'running', outputPath: 'D:\\x\\a.js' } }
          : { success: false, code: 'unknown-run', error: '没有会话' }
      )),
      elCodegenStop: vi.fn(async () => ({ success: true, data: {} })),
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);

    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(start.mock.calls[0][0]).toMatchObject({ url: 'https://example.com/login', workDir: 'D:\\pm-el' });

    await waitFor(() => {
      const btn = container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement;
      expect(btn.getAttribute('data-el-codegen')).toBe('stop');
      expect(btn.getAttribute('data-el-state')).toBe('running');
      expect(btn.textContent).toContain('停止录制');
    });
  });

  it('start 失败（busy）→ 出现 dev-banner is-error role=alert，且文案按封闭错误码给处置', async () => {
    install({ elCodegenStart: vi.fn(async () => ({ success: false, code: 'busy', error: '正在运行' })) });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);

    // t19：等**错误文案**到位（而不是等横幅出现），再判语气/类名
    const banner = await waitFor(() => {
      const el = container.querySelector('[data-el="codegen-error"]') as HTMLElement | null;
      // N6：busy 按场景分开给；这条是「点录制被桶锁拦住」的场景
      expect(el?.textContent).toContain('已有录制或登录态体检在跑');
      return el!;
    });
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.className).toContain('dev-banner');
    expect(banner.className).toContain('is-error');
    // N6：busy 按场景分开给；这条是「起录制」场景
    expect(banner.textContent).toContain('已有录制或登录态体检在跑');
  });

  it('status 回 unknown-run（无会话）→ 走普通态：不出现错误横幅、按钮回到「录制」', async () => {
    install({
      elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'run-1', outputPath: 'D:\\x\\a.js' } })),
      elCodegenStatus: vi.fn(async () => ({ success: false, code: 'unknown-run', error: '会话已结束' })),
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);

    await waitFor(() => {
      const btn = container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement;
      expect(btn.getAttribute('data-el-codegen')).toBe('run');
    });
    expect(container.querySelector('[data-el="codegen-error"]')).toBeNull();
  });
});

/* ================================================================
   ②-03b / ②-03c：`el-auth` 组头摘要（收起后仍可见，且 unknown 不许写成「已登录」）
   ================================================================ */
describe('②-03b / AC-POM-12：组头摘要给 verdict，unknown 措辞受红线约束', () => {
  const boot = async (verdict: string) => {
    install({
      elAuthCheck: vi.fn(async () => ({
        success: true,
        data: { verdict, reason: verdict === 'unknown' ? 'no-criterion' : 'ok', message: '', ms: 8 },
      })),
      elProfileBucket: vi.fn(async () => ({ success: true, data: { buckets: [] } })),
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    return container;
  };

  /*
   * 1.40（方案 §3.2 决策 1）：摘要从「具体内容」变成 `族 · 具体内容` —— `el-auth` 属「验证类」。
   *
   * 为什么断言必须改成 `验证类 · 未体检` 而不是继续 `未体检`：
   * - 决策 1 把「验证类 / 编辑类 / 试跑类」三分法搬进组头摘要，因为入口导览（4 组、188px =
   *   首屏 23.5%）在本批被删（决策 3）；摘要行在**收起态仍可见**，所以族前缀是这一批的**交付物本身**，
   *   不是排版噪音。
   * - 实现是 `groupMeta('el-auth', '未体检')`（`ElementLibTab.tsx:1472-1477`），族名真源
   *   `GROUP_FAMILY['el-auth'] = '验证类'`（`ElementLibTab.tsx:210`），拼装成 `${族} · ${detail}`。
   * - 所以 `toBe('未体检')` 断言的是**族前缀丢失的旧行为**；1.40 的正确全等值是 `验证类 · 未体检`。
   *   这里保留 `toBe` 全等（不放宽成 `toContain`）——「前缀必须真在、且只能有一个前缀」正是要锁的点。
   */
  it('未体检时摘要 = 「验证类 · 未体检」（族前缀 + 非空、不是 —）', async () => {
    const container = await boot('unknown');
    const sum = container.querySelector('[data-pg-summary="auth"]') as HTMLElement;
    expect(sum).toBeTruthy();
    expect(sum.textContent).toBe('验证类 · 未体检');
  });

  it('unknown → 摘要匹配「无法判断」且**不**出现「已登录」；并且带下一步', async () => {
    const container = await boot('unknown');
    fireEvent.click(container.querySelector('[data-auth="run"]') as HTMLButtonElement);
    /*
     * t19（同类排查）：原写法是「等 verdict 横幅出现 → 断言摘要」。摘要由 `onSummary` 上抛后
     * 父组件再渲染一次，比横幅晚一帧 → 全量并发下间歇红。改成等**摘要文本**到位（文件头口径）。
     */
    const sum = await waitFor(() => {
      const el = container.querySelector('[data-pg-summary="auth"]') as HTMLElement | null;
      expect(el).toBeTruthy();
      expect(el!.textContent).toMatch(/未体检|无法判断|判断不了/); // AR-03：no-criterion 的专属标签是「未体检（未配置判据）」
      return el!;
    });
    expect(sum.textContent).not.toMatch(/已登录/);
    // 短标签同口径（authVerdictView 唯一真源）
    const tag = container.querySelector('[data-auth="tag"]') as HTMLElement;
    expect(tag.textContent).toMatch(/未体检|无法判断|判断不了/); // AR-03：专属标签「未体检（未配置判据）」
    expect(tag.textContent).not.toMatch(/已登录/);
    // 下一步：unknown 属 fail-closed，界面必须给出可执行指引
    const verdictBox = container.querySelector('[data-auth="verdict"]') as HTMLElement;
    expect(verdictBox.textContent).toMatch(/下一步|怎么排查|缺什么/);
  });

  it('logged-in → 摘要显示「已登录」+ 新鲜度（可能是「刚刚」）', async () => {
    const container = await boot('logged-in');
    fireEvent.click(container.querySelector('[data-auth="run"]') as HTMLButtonElement);
    await waitFor(() => expect(container.querySelector('[data-auth="verdict"]')).toBeTruthy());
    /*
     * t14（不稳定用例修复）：判据改成「**等值到位**」，不再「等元素出现」。
     *
     * 摘要文本不是和 verdict 横幅同一次提交落地的：`AuthCheckPanel` 在 `result` 变化的
     * useEffect 里把结论上抛（`onSummary`），父组件 setState 之后再渲染一次，组头才有新文案。
     * 只等 `[data-auth="verdict"]` 出现就断言摘要 → 命中「横幅已渲染、摘要还差一帧」的窗口，
     * 全量跑（并发/机器忙时那一帧更长）2/3 失败、单文件跑（更快更稳）3/3 通过，就是这个形状。
     * 现在等摘要**文本本身**，与 t11 修 prefered 预填时踩的坑同一个口径。
     */
    await waitFor(() => {
      const sum = container.querySelector('[data-pg-summary="auth"]') as HTMLElement | null;
      expect(sum).toBeTruthy();
      expect(sum!.textContent).toContain('已登录');
    });
  });

  it('收起 el-auth 后摘要仍在可见的组头里（body 隐藏，摘要不受影响）', async () => {
    const container = await boot('logged-in');
    fireEvent.click(container.querySelector('[data-auth="run"]') as HTMLButtonElement);
    // t19（同类排查）：同样等**摘要文本**到位，不等横幅出现
    await waitFor(() => {
      const el = container.querySelector('[data-pg-summary="auth"]') as HTMLElement | null;
      expect(el?.textContent).toContain('已登录');
    });
    const grp = container.querySelector('[data-pg-group="el-auth"]') as HTMLElement;
    fireEvent.click(grp.querySelector('.pnl-head') as HTMLElement);
    // 折叠是同步 setState + 同步写 localStorage：这里断言的是**属性值**，不是「点了没反应」
    await waitFor(() => expect(grp.getAttribute('data-pg-collapsed')).toBe('1'));
    const sum = container.querySelector('[data-pg-summary="auth"]') as HTMLElement;
    expect(sum.textContent).toContain('已登录');
    expect((container.querySelector('[data-pg-body="el-auth"]') as HTMLElement).hidden).toBe(true);
  });
});
/* ================================================================
   ②-04 / ②-17：折叠 MUST NOT 触发任何 IO（只动 localStorage）
   ================================================================ */
describe('②-04 / ②-17：折叠 10 次不产生任何通道调用', () => {
  it('折叠/展开 el-hit 与 el-auth 各 5 次后，既有 IPC 桩的调用次数不变', async () => {
    const { api } = install({
      elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'r1', outputPath: 'D:\\x\\a.js' } })),
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);

    const snap = () => ({
      hit: (api.elHitTest as ReturnType<typeof vi.fn>).mock.calls.length,
      authRun: 0, // 体检按钮没点过；下面按「点前后差」判
      wsGet: (api.wsGet as ReturnType<typeof vi.fn>).mock.calls.length,
      wsSet: (api.wsSet as ReturnType<typeof vi.fn>).mock.calls.length,
    });
    /*
     * t19（同类排查 / 第三种等待口径：**等计数静止**）：
     * 原写法是「取一次快照 → 点 10 次 → 睡 50ms → 断言相等」。但挂载期还有一次性异步调用在飞
     * （`HitTestPanel` 的 `elHitTest({op:'status'})`、`useCollection` 的 `wsGet` 收尾），
     * 它们可能在 `before` 之后才落地 → 计数凭空 +1，于是全量并发下偶发红（本卡实测到 1 次）。
     * 现在先「等计数连续两次采样不变」再取基线，折叠后再等一次静止才比较：
     * 这样任何**点后新增**的调用都只能来自折叠，判据仍然严格（不是放宽成「允许 ±1」）。
     */
    const settled = async () => {
      let prev = snap();
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        const cur = snap();
        if (JSON.stringify(cur) === JSON.stringify(prev)) return cur;
        prev = cur;
      }
      return prev;
    };
    const before = await settled();

    const heads = ['el-hit', 'el-auth'].map((id) => container.querySelector(`[data-pg-group="${id}"] .pnl-head`) as HTMLElement);
    for (let i = 0; i < 10; i += 1) heads.forEach((h) => fireEvent.click(h));

    // 折叠只写 localStorage：通道计数一个都不许涨（②-17 的「折叠 10 次」判据），等静止后再比
    expect(await settled()).toEqual(before);
    // 而且 key 确实写进去了（证明折叠动作真的发生了，不是「没点动」的假绿）
    expect(localStorage.getItem('pm.codeTool.panel.el-hit')).toBe('open');
    expect(localStorage.getItem('pm.codeTool.panel.el-auth')).toBe('open');
    // body 仍然常挂（②-08）
    expect(container.querySelector('[data-pg-body="el-hit"]')!.isConnected).toBe(true);
  });
});
/* ================================================================
   t11 · 契约 ③-16：录制 done → 自动打开「粘贴导入」并预填；cancelled 不可解析 → 不弹窗
   ----------------------------------------------------------------
   三条各一个 it（happy path 之外必须有反例）：
   ① done + 可解析 → 弹窗打开、文本框已预填脚本、光标在框里；
   ② cancelled + 不可解析 → 给「这批录制没有可解析的定位行」且**不打开弹窗**；
   ③ 预填后点「取消」→ 一条都不写库（wsSet 0 次），且下次手动点「粘贴导入」是空框（1.38 行为不变）。
   ================================================================ */
const REC_SCRIPT = [
  "const { chromium } = require('playwright');",
  '(async () => {',
  "  const browser = await chromium.launch({ headless: false });",
  "  const context = await browser.newContext();",
  "  const page = await context.newPage();",
  "  await page.goto('https://example.com/login');",
  "  await page.locator('#account').click();",
  "  await page.locator('#account').fill('demo');",
  "  await page.getByRole('button', { name: '登录' }).click();",
  '  await context.close();',
  '})();',
].join('\n');

/**
 * 造一个「录制立刻 done」的链路：start → status(done) → **el:codegen-read**(text)。
 *
 * AR2-03 起产物只有一条读面（`el:codegen-read`，只传 runId），`readTextFile` 回退已删 ——
 * 所以这里的桩必须挂在 `elCodegenRead` 上；再挂 `readTextFile` 只会造出「回退还在」的假绿。
 */
function recordingScript(text: string, state: 'done' | 'cancelled' = 'done') {
  return install({
    elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'run-9', outputPath: 'D:\\pm-el\\.pm-codegen\\a.js' } })),
    elCodegenStatus: vi.fn(async () => ({ success: true, data: { state, runId: 'run-9', outputPath: 'D:\\pm-el\\.pm-codegen\\a.js' } })),
    elCodegenRead: vi.fn(async () => ({ success: true, data: { text, bytes: text.length } })),
  });
}

describe('③-16（S2-05 改版）：录制 done → 直接生成逐条候选，不再复制脚本文本', () => {
  it('done + Playwright 脚本 → 候清单出现、默认勾选，且不打开「粘贴导入」弹窗', async () => {
    const { api } = recordingScript(REC_SCRIPT);
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);

    // 轮询 1000ms 一拍 → 这里等它落 done、读产物并把候选渲染出来（6s 是功能预算）
    const list = await waitFor(() => {
      const el = container.querySelector('[data-el="record-candidates"]') as HTMLElement | null;
      expect(el).toBeTruthy();
      expect(el!.querySelectorAll('[data-record-candidate]').length).toBeGreaterThan(0);
      return el!;
    }, { timeout: 6000 });

    expect(list.textContent).toContain('录制候选');
    expect(list.textContent).toContain('一次写入元素库');
    // 手工环节已移除：没有预填脚本文本框
    expect(document.querySelector('.paste-import-input')).toBeNull();
    // AR2-03：产物走唯一读面 el:codegen-read，且**只传 runId**（路径由主进程按会话取）
    expect((api.elCodegenRead as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual({ runId: 'run-9' });
    expect((api.readTextFile as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });
});

describe('③-16 后半句：cancelled 且不可解析 → 给提示且**不**打开弹窗', () => {
  it('cancelled + 非 Playwright 内容 → 出现「这批录制没有可解析的定位行」，无 .paste-import-input', async () => {
    recordingScript('这不是脚本，只是一段说明文字。', 'cancelled');
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);

    await waitFor(() => {
      const banner = container.querySelector('[data-el="codegen-error"]') as HTMLElement | null;
      expect(banner).toBeTruthy();
      expect(banner!.textContent).toContain('这批录制没有可解析的定位行');
    }, { timeout: 6000 });
    // 关键反例：不许把一个必然 0 条的框推给用户
    expect(document.querySelector('.paste-import-input')).toBeNull();
  });

  it('cancelled + 内容仍可解析 → 照样生成候选（用户主动结束但产物完整）', async () => {
    recordingScript(REC_SCRIPT, 'cancelled');
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);
    // 这里的 6s 是**功能预算**（实现是 1000ms 一拍轮询 + 读文件），不是用来掩盖不稳定的加时
    await waitFor(() => {
      const el = container.querySelector('[data-el="record-candidates"]') as HTMLElement | null;
      expect(el).toBeTruthy();
      expect(el!.querySelectorAll('[data-record-candidate]').length).toBeGreaterThan(0);
    }, { timeout: 6000 });
    expect(document.querySelector('.paste-import-input')).toBeNull();
  });
});

describe('③-16 / Q4：放弃候选 = 不动库', () => {
  it('点「放弃候选」→ 清单关闭、wsSet 0 次；再手动「粘贴导入」仍是空框', async () => {
    const { api } = recordingScript(REC_SCRIPT);
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    const wsSetBefore = (api.wsSet as ReturnType<typeof vi.fn>).mock.calls.length;
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);

    await waitFor(() => {
      const el = container.querySelector('[data-el="record-candidates"]') as HTMLElement | null;
      expect(el).toBeTruthy();
      expect(el!.querySelectorAll('[data-record-candidate]').length).toBeGreaterThan(0);
    }, { timeout: 6000 });

    const discard = [...container.querySelectorAll('button')].find((b) => (b.textContent || '').includes('放弃候选')) as HTMLButtonElement;
    expect(discard).toBeTruthy();
    fireEvent.click(discard);
    await waitFor(() => expect(container.querySelector('[data-el="record-candidates"]')).toBeNull());

    // 一条都没写库（放弃 = 不动库，Q4）
    expect((api.wsSet as ReturnType<typeof vi.fn>).mock.calls.length).toBe(wsSetBefore);

    // 手动「粘贴导入」仍是空框：录制产物不再预填到手工入口
    const pasteBtn = [...container.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '粘贴导入') as HTMLButtonElement;
    fireEvent.click(pasteBtn);
    const again = await waitFor(() => {
      const el = document.querySelector('.paste-import-input') as HTMLTextAreaElement | null;
      expect(el).toBeTruthy();
      expect(el!.value).toBe('');
      return el!;
    }, { timeout: 4000 });
    expect(again.value).toBe('');
  });
});
/* ================================================================
   t25 / 第 1 轮评审 AR-01 + R10 + S-01（渲染层必修）
   ================================================================ */
describe('AR-01（③-03b）：挂载时无参 status → 有会话进录制中态，无会话进普通态', () => {
  it('无会话（unknown-run）→ 只调 1 次无参 status，保持普通态、不弹错', async () => {
    const { api } = install({
      elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'r1', outputPath: 'D:\\x\\a.js' } })),
      elCodegenStatus: vi.fn(async () => ({ success: false, code: 'unknown-run', error: '会话已结束' })),
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    await waitFor(() => expect((api.elCodegenStatus as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(1));

    // 无参调用（刷新后渲染层不知道 runId）：第一个实参必须是 undefined / 空对象
    const firstArg = (api.elCodegenStatus as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { runId?: string } | undefined;
    expect(firstArg === undefined || (firstArg && !('runId' in (firstArg as object)))).toBe(true);
    // 普通态：按钮仍是「录制」、没有错误横幅（unknown-run 不是失败）
    const btn = container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement;
    expect(btn.getAttribute('data-el-codegen')).toBe('run');
    expect(container.querySelector('[data-el="codegen-error"]')).toBeNull();
  });

  it('有会话（state=running）→ 进录制中态：按钮变「停止录制」且继续轮询', async () => {
    const { api } = install({
      elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'r1', outputPath: 'D:\\x\\a.js' } })),
      elCodegenStatus: vi.fn(async () => ({ success: true, data: { state: 'running', outputPath: 'D:\\x\\a.js' } })),
      elCodegenStop: vi.fn(async () => ({ success: true, data: {} })),
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);

    await waitFor(() => {
      const btn = container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement;
      expect(btn.getAttribute('data-el-codegen')).toBe('stop');
      expect(btn.textContent).toContain('停止录制');
    });
    const afterMount = (api.elCodegenStatus as ReturnType<typeof vi.fn>).mock.calls.length;
    // 轮询真的起来了（1s 后至少再调一次）
    await waitFor(() => expect((api.elCodegenStatus as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(afterMount), { timeout: 3000 });
  });
});

describe('R10：轮询失败上限 + 终态只 settle 一次', () => {
  it('连续 5 次失败 → 停轮询并给可见错误（不许每秒重试到卸载）', async () => {
    const status = vi.fn(async () => ({ success: false, code: 'internal', error: '主进程内部错误' }));
    install({
      elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'r1', outputPath: 'D:\\x\\a.js' } })),
      elCodegenStatus: status,
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);
    await waitFor(() => expect(container.querySelector('[data-el="codegen-error"]')).toBeTruthy(), { timeout: 9000 });
    const banner = container.querySelector('[data-el="codegen-error"]') as HTMLElement;
    expect(banner.textContent).toContain('连续 5 次失败');

    // 停了：再等 1.3s 调用次数不再增长
    const n = status.mock.calls.length;
    await new Promise((r) => setTimeout(r, 1300));
    expect(status.mock.calls.length).toBe(n);
  }, 20000);

  it('同一个终态重复到达 → settle 只跑一次（只读一次产物、只开一次弹窗/toast）', async () => {
    const readFile = vi.fn(async (_input: { runId: string }) => ({ success: true, data: { text: "await page.goto('https://e.com');\nawait page.locator('#a').click();", bytes: 60 } }));
    const status = vi.fn(async () => ({ success: true, data: { state: 'done', outputPath: 'D:\\x\\a.js' } }));
    const toasts: string[] = [];
    install({
      elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'r1', outputPath: 'D:\\x\\a.js' } })),
      elCodegenStatus: status,
      elCodegenStop: vi.fn(async () => ({ success: true, data: {} })),
      elCodegenRead: readFile,   // AR2-03：唯一读面
    });
    const { container } = render(<ElementLibTab addToast={(m: string) => { toasts.push(m); }} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);
    // 等候选清单出现（done → 解析成功 → 生成候选）
    await waitFor(() => expect(container.querySelector('[data-el="record-candidates"]')).toBeTruthy(), { timeout: 6000 });
    // 再等两拍定时器（若 settle 会重跑，readFile 会被再调一次）
    await new Promise((r) => setTimeout(r, 2200));
    expect(readFile.mock.calls.length).toBe(1);
    expect(toasts.filter((t) => t.includes('录制完成')).length).toBe(1);
  }, 20000);
});

describe('S-01：产物读取优先走 el:codegen-read（后端契约），通道缺失时回退', () => {
  it('有 elCodegenRead 时用它读（只传 runId，不传路径）', async () => {
    const channelRead = vi.fn(async (_input: { runId: string }) => ({ success: true, data: { text: "await page.goto('https://e.com');\nawait page.locator('#a').click();", bytes: 60 } }));
    const readFile = vi.fn(async () => ({ success: true, data: { text: 'legacy' } }));
    install({
      elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'run-x', outputPath: 'D:\\x\\a.js' } })),
      elCodegenStatus: vi.fn(async () => ({ success: true, data: { state: 'done', outputPath: 'D:\\x\\a.js' } })),
      elCodegenRead: channelRead,
      readTextFile: readFile,
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);
    const list = await waitFor(() => {
      const el = container.querySelector('[data-el="record-candidates"]') as HTMLElement | null;
      expect(el).toBeTruthy();
      expect(el!.textContent).toContain('#a');
      return el!;
    }, { timeout: 6000 });
    expect(list.textContent).toContain('录制候选');
    expect(channelRead).toHaveBeenCalledTimes(1);
    // 入参只有 runId（不许把路径透给渲染层可控的通道）
    expect(channelRead.mock.calls[0][0]).toEqual({ runId: 'run-x' });
    expect(readFile).not.toHaveBeenCalled();
  }, 20000);

  it('no-result / unknown-run 的文案按契约分开给（不与「没有可解析的定位行」混用）', async () => {
    const channelRead = vi.fn(async () => ({ success: false, code: 'no-result', error: '产物为空' }));
    install({
      elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'run-y', outputPath: 'D:\\x\\a.js' } })),
      elCodegenStatus: vi.fn(async () => ({ success: true, data: { state: 'done', outputPath: 'D:\\x\\a.js' } })),
      elCodegenRead: channelRead,
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);
    await waitFor(() => {
      const b = container.querySelector('[data-el="codegen-error"]') as HTMLElement | null;
      expect(b?.textContent).toContain('录制结束但没有生成脚本');
    }, { timeout: 6000 });
    expect(container.querySelector('[data-el="codegen-error"]')!.textContent).not.toContain('没有可解析的定位行');
  }, 20000);
});
/* ================================================================
   AR2-03 / N6 / AR2-01（第 2 轮评审）：唯一读面 + 固定文案 + 恢复会话的 runId
   ================================================================ */
describe('AR2-03：产物只有一条读面（el:codegen-read），回退已删', () => {
  it('通道缺失（老版本）→ 固定文案「读取通道未就绪」，且不碰 readTextFile', async () => {
    const readFile = vi.fn(async () => ({ success: true, data: { text: 'legacy' } }));
    install({
      elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'run-1', outputPath: 'D:\\x\\a.js' } })),
      elCodegenStatus: vi.fn(async () => ({ success: true, data: { state: 'done', runId: 'run-1', outputPath: 'D:\\x\\a.js' } })),
      readTextFile: readFile,
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);
    const banner = await waitFor(() => {
      const el = container.querySelector('[data-el="codegen-error"]') as HTMLElement | null;
      expect(el?.textContent).toContain('读取通道未就绪');
      return el!;
    }, { timeout: 6000 });
    // 关键反例：不许偷偷回退到 readTextFile（那正是 S-01 的错误码来源）
    expect(readFile).not.toHaveBeenCalled();
    expect(banner.textContent).not.toContain('没有可解析的定位行');
  }, 20000);

  it('主进程 no-result → 走 8 码里的专属文案，不与「没有可解析的定位行」混用', async () => {
    install({
      elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'run-2', outputPath: 'D:\\x\\a.js' } })),
      elCodegenStatus: vi.fn(async () => ({ success: true, data: { state: 'done', runId: 'run-2', outputPath: 'D:\\x\\a.js' } })),
      elCodegenRead: vi.fn(async () => ({ success: false, code: 'no-result', error: '产物为空' })),
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);
    const b = await waitFor(() => {
      const el = container.querySelector('[data-el="codegen-error"]') as HTMLElement | null;
      expect(el?.textContent).toContain('录制结束但没有生成脚本');
      return el!;
    }, { timeout: 6000 });
    expect(b.textContent).not.toContain('没有可解析的定位行');
  }, 20000);
});

describe('N6：busy 三句按场景区分（起录制 / 停录制 / 读产物）', () => {
  it('读产物遇到 busy → 提示「先点停止录制，等它结束再读」，不是「先把它停掉再试」', async () => {
    install({
      elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'run-3', outputPath: 'D:\\x\\a.js' } })),
      elCodegenStatus: vi.fn(async () => ({ success: true, data: { state: 'done', runId: 'run-3', outputPath: 'D:\\x\\a.js' } })),
      elCodegenRead: vi.fn(async () => ({ success: false, code: 'busy', error: '还在录制' })),
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);
    const b = await waitFor(() => {
      const el = container.querySelector('[data-el="codegen-error"]') as HTMLElement | null;
      expect(el?.textContent).toContain('先点「停止录制」');
      return el!;
    }, { timeout: 6000 });
    expect(b.textContent).toContain('等它结束后再读产物');
  }, 20000);
});

describe('AR2-01 / AR2-03：恢复会话拿到 runId → 能用它读产物；没有 runId → 固定文案', () => {
  it('挂载时 status 回 running 且带 runId → 终态后 elCodegenRead 收到同一个 runId', async () => {
    const read = vi.fn(async (_input: { runId: string }) => ({ success: true, data: { text: "await page.goto('https://e.com');\nawait page.locator('#a').click();", bytes: 60 } }));
    let phase: 'running' | 'done' = 'running';
    install({
      elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'run-z', outputPath: 'D:\\x\\a.js' } })),
      elCodegenStatus: vi.fn(async () => ({
        success: true,
        data: phase === 'running'
          ? { state: 'running', runId: 'run-z', outputPath: 'D:\\x\\a.js' }
          : { state: 'done', runId: 'run-z', outputPath: 'D:\\x\\a.js' },
      })),
      elCodegenRead: read,
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    // 挂载即恢复（未点录制按钮）：按钮进「停止录制」
    await waitFor(() => expect((container.querySelector('[data-el="codegen-record"]') as HTMLElement).getAttribute('data-el-codegen')).toBe('stop'));
    // 会话结束 → 应当用**恢复时拿到的 runId** 去读产物
    phase = 'done';
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1), { timeout: 6000 });
    expect(read.mock.calls[0][0]).toEqual({ runId: 'run-z' });
  }, 20000);

  it('恢复会话拿不到 runId → 终态后给固定文案，且不调 elCodegenRead', async () => {
    const read = vi.fn(async () => ({ success: true, data: { text: 'x' } }));
    let phase: 'running' | 'done' = 'running';
    install({
      elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'run-w', outputPath: 'D:\\x\\a.js' } })),
      elCodegenStatus: vi.fn(async () => ({
        success: true,
        data: phase === 'running'
          ? { state: 'running', outputPath: 'D:\\x\\a.js' }   // ← 老后端：不带 runId
          : { state: 'done', outputPath: 'D:\\x\\a.js' },
      })),
      elCodegenRead: read,
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    await waitFor(() => expect((container.querySelector('[data-el="codegen-record"]') as HTMLElement).getAttribute('data-el-codegen')).toBe('stop'));
    phase = 'done';
    const b = await waitFor(() => {
      const el = container.querySelector('[data-el="codegen-error"]') as HTMLElement | null;
      expect(el?.textContent).toContain('没有会话句柄');
      return el!;
    }, { timeout: 6000 });
    expect(b.textContent).not.toContain('没有可解析的定位行');
    expect(read).not.toHaveBeenCalled();
  }, 20000);
});
/* ================================================================
   S2-05（第 2 轮评审）：录制提示必须出现在**当前可见的层**（自动弹窗会盖住 done 横幅）
   ================================================================ */
describe('S2-05：粘贴导入弹窗里的「可能包含键入值」提示', () => {
  it('录制 done 后自动打开的弹窗 → 提示在场（data-paste="recorded-hint"）', async () => {
    recordingScript(REC_SCRIPT);
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);
    const hint = await waitFor(() => {
      const el = document.querySelector('[data-paste="recorded-hint"]') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    }, { timeout: 6000 });
    expect(hint.textContent).toContain('可能包含键入值');
    expect(hint.getAttribute('role')).toBe('alert');
  }, 20000);

  it('手点「粘贴导入」进来（没有预填）→ 不显示录制提示（避免误伤普通粘贴）', async () => {
    install({ elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'r1', outputPath: 'D:\\x\\a.js' } })) });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    const pasteBtn = [...container.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '粘贴导入') as HTMLButtonElement;
    fireEvent.click(pasteBtn);
    await waitFor(() => expect(document.querySelector('.paste-import-input')).toBeTruthy());
    expect(document.querySelector('[data-paste="recorded-hint"]')).toBeNull();
  }, 20000);
});

/* ================================================================
   S2.3 / ACL 两档：blocked 强告警拒绝回读；private 弱提示仍可用
   ================================================================ */
describe('录制产物 ACL 两档告警', () => {
  it('el:codegen-read 回 codegen-acl-blocked → 强告警，不生成候选', async () => {
    install({
      elCodegenStart: vi.fn(async () => ({ success: true, data: { runId: 'acl-1', outputPath: 'D:\\x\\a.js' } })),
      elCodegenStatus: vi.fn(async () => ({ success: true, data: { state: 'done', runId: 'acl-1', outputPath: 'D:\\x\\a.js' } })),
      elCodegenRead: vi.fn(async () => ({
        success: false, code: 'codegen-acl-blocked', error: '产物权限未能收紧，已拒绝回读（请检查应用日志）',
      })),
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);
    const banner = await waitFor(() => {
      const el = container.querySelector('[data-el="codegen-acl"]') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    }, { timeout: 6000 });
    expect(banner.textContent).toContain('系统权限拒绝');
    expect(banner.getAttribute('data-acl-soft')).toBeNull();
    expect(container.querySelector('[data-el="record-candidates"]')).toBeNull();
    expect(container.querySelector('[data-el="codegen-error"]')).toBeNull();
  }, 20000);

  it('start 回 aclCode=codegen-acl-private → 弱提示，候选照常生成', async () => {
    install({
      elCodegenStart: vi.fn(async () => ({
        success: true,
        data: { runId: 'acl-2', outputPath: 'D:\\x\\a.js', aclCode: 'codegen-acl-private' },
      })),
      elCodegenStatus: vi.fn(async () => ({ success: true, data: { state: 'done', runId: 'acl-2', outputPath: 'D:\\x\\a.js' } })),
      elCodegenRead: vi.fn(async () => ({ success: true, data: { text: REC_SCRIPT, bytes: REC_SCRIPT.length } })),
    });
    const { container } = render(<ElementLibTab addToast={noToast()} ask={noAsk} />);
    await ready(container);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);
    const banner = await waitFor(() => {
      const el = container.querySelector('[data-el="codegen-acl"]') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    }, { timeout: 6000 });
    expect(banner.getAttribute('data-acl-soft')).toBe('1');
    expect(banner.textContent).toContain('已自动挪到应用私有目录');
    await waitFor(() => expect(container.querySelector('[data-el="record-candidates"]')).toBeTruthy(), { timeout: 6000 });
  }, 20000);
});