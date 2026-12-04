// @vitest-environment jsdom
/**
 * 1.40 · 元素库页信息架构重构（方案 §3.2 三个决策 + §3.4 位置 1/2/4）。
 *
 * 锁六件事（每条都能证伪）：
 * 1. **入口导览整块删除**（方案 §3.2 决策 3 / I1）：`data-el="entry-groups"` / `data-entry-*` 全消失，
 *    「解析规则」入口迁进 `el-table` 组头的 `tools` 槽（I2）；
 * 2. **5 个组头摘要带族前缀**（I3）：编辑类 / 验证类 / 试跑类 —— 收起态也读得到三分法；
 * 3. **`el-table` 摘要带「子串匹配 N 条」**（§3.4 位置 2，兜底常驻）；
 * 4. **页级三条横幅合并成单行状态条**（I4）：互斥优先级 `refBlock > pending > justImported`，
 *    且三个既有 data-el 钩子一个都不丢（`just-imported` / `pending-steps` / `data-ref-block`）；
 * 5. **录制候选「推定 · 子串匹配」+ 提示条**（§3.4 位置 4 + 契约 ADR-3 决策 1）；
 * 6. **元素表「子串匹配 · 可能多命中」只在子串 kind 且命中 > 1 时出现**（§3.4 位置 1）。
 *
 * 写测试的顺序说明（TDD）：本文件先于实现写成，首跑 12 条红。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';

import { ElementLibTab, EL_WORK_DIR_KEY } from '../ElementLibTab';
import { ElementTable } from '../ElementTable';
import type { PomPage, PomElementRow } from '../pomModel';

/* ---------------- 夹具 ---------------- */

/** 6 条元素：4 条子串 kind（role / text / label / placeholder）+ 2 条非子串（css / testid） */
const PAGE: PomPage = {
  id: 'page-1',
  name: '登录页',
  baseUrl: 'https://example.com/login',
  className: 'LoginPage',
  elements: [
    { id: 'el-role', name: '登录按钮', locator: 'button', kind: 'role', role: '登录' },
    { id: 'el-text', name: '忘记密码', locator: '忘记密码？', kind: 'text' },
    { id: 'el-label', name: '用户名', locator: '用户名', kind: 'label' },
    { id: 'el-ph', name: '账号框', locator: '请输入账号', kind: 'placeholder' },
    { id: 'el-css', name: '容器', locator: '#app', kind: 'css' },
    { id: 'el-testid', name: '提交', locator: 'submit', kind: 'testid' },
  ],
  updatedAt: '2026-12-01T10:00:00.000Z',
};

const RECORDER = JSON.stringify({
  title: '登录流程',
  steps: [
    { type: 'navigation', url: 'https://example.com/login' },
    { type: 'click', selectors: [['#account']], title: '账号框' },
    { type: 'click', selectors: [['#submit']], title: '提交' },
  ],
});

interface Calls {
  writes: Array<{ key: string; items: unknown[] }>;
  toast: string[];
}

function install(cfg: { pages?: PomPage[]; failRecordings?: boolean } = {}): Calls {
  const calls: Calls = { writes: [], toast: [] };
  (window as any).electronAPI = {
    wsGet: vi.fn(async (key: string) => ({
      success: true,
      data: key === 'pomPages' ? (cfg.pages || [PAGE]) : [],
    })),
    wsSet: vi.fn(async (key: string, items: unknown[]) => {
      calls.writes.push({ key, items });
      if (cfg.failRecordings && key === 'uiRecordings') return { success: false, error: '写盘失败（桩）' };
      return { success: true };
    }),
    clipboardCopy: vi.fn(async () => ({ success: true })),
    elHitTest: vi.fn(async () => ({ success: true, data: { session: { open: false } } })),
    elBrowserSession: vi.fn(async () => ({ success: true, data: { sessions: [] } })),
    elAuthCheck: vi.fn(async () => ({
      success: true, data: { verdict: 'logged-in', reason: 'ok', message: '', ms: 5 },
    })),
    elProfileBucket: vi.fn(async () => ({ success: true, data: { buckets: [] } })),
  };
  return calls;
}

const noToast = (sink: Calls) => (msg: string) => { sink.toast.push(msg); };
const noAsk = () => {};

const WAIT = { timeout: 5000 } as const;

async function boot(cfg?: Parameters<typeof install>[0]) {
  const calls = install(cfg);
  const { container } = render(<ElementLibTab addToast={noToast(calls)} ask={noAsk} />);
  await waitFor(() => expect(container.querySelector('[data-el-trial="run"]')).toBeTruthy(), WAIT);
  return { calls, container };
}

const btn = (root: ParentNode, text: string) =>
  [...root.querySelectorAll('button')].find((b) => (b.textContent || '').includes(text)) as HTMLButtonElement | undefined;

const summaryOf = (root: ParentNode, key: string) =>
  root.querySelector(`[data-pg-summary="${key}"]`) as HTMLElement | null;

/**
 * `el:hit-test` 的两用桩（1.40 新增，供 `el-hit` 动态摘要用）。
 *
 * 为什么一个桩要分两个 op：`HitTestPanel` **挂载即问一次** `{op:'status'}`（只读，绝不拉起浏览器），
 * 点「▶ 校验」才发 `verify`。用两个 mock 会分不清第几次调用；按 `input.op` 分支才能表达
 * 「进页面还没验过 → 点了才验」。status 分支不带 `hit` ⇒ `hitViewOf` 落在 `idle`。
 */
const hitTestMock = (hit: { total: number; reason: 'ok' | 'not-found' }) =>
  vi.fn(async (input: { op?: string } = {}) => {
    if (input && input.op === 'status') {
      return { success: true, data: { op: 'status', session: { open: false, sessionId: '' } } };
    }
    return {
      success: true,
      data: {
        op: 'verify',
        hit: {
          found: hit.reason === 'ok',
          total: hit.total,
          truncated: false,
          visible: true,
          inIframe: false,
          iframes: 0,
          reason: hit.reason,
          label: '',
          approx: false,
          kind: 'role',
          locator: 'link',
          source: 'draft',
          ms: 12,
        },
        session: {
          open: true,
          sessionId: 'sid-1',
          browserId: 'chrome',
          port: 9222,
          url: 'https://example.com/login',
          startedAt: '2026-12-01T10:00:00.000Z',
          lastHitAt: '',
          idleStopInMs: 600000,
        },
      },
    };
  });

/**
 * 等「点验面板挂载链路走完」再点按钮 —— 这不是加延时，是等一个**真实同步点**。
 *
 * 竞态现场（本机实测：同一份用例两条 `命中 1` / `未命中` 交替红，单跑 3/3 绿、并发 1/2 红）：
 * `HitTestPanel` 挂载后会跑一段 `useEffect`：
 *   `await elHitTest({op:'status'})` → **`setResult(null)`** → `setBusy(false)` → `await refreshSessionStatus()`
 * 其中 `setResult(null)` 是**无条件**清的。若测试在它落地之前就点了「▶ 校验」，
 * 先到的 `setResult(真实结果)` 会被随后落地的 `setResult(null)` 抹掉 → 摘要回落到「未点验」→ 5s 超时。
 *
 * 屏障取 `elBrowserSession` 的调用次数：它是那段 effect 的**最后一个** await（`refreshSessionStatus` 内），
 * 它一被调用就说明 `setResult(null)` 早已执行完，之后再点不会被抹。比 `setTimeout` 强的地方是：
 * 它与机器快慢无关，也不会为了等它而掩盖真挂（该调用不来就会超时，仍然是红的）。
 */
const awaitHitPanelReady = async () => {
  const sessionFn = (window as any).electronAPI.elBrowserSession as ReturnType<typeof vi.fn>;
  await waitFor(() => expect(sessionFn.mock.calls.length).toBeGreaterThan(0), WAIT);
};

beforeEach(() => {
  cleanup();
  delete (window as any).electronAPI;
  try { localStorage.clear(); } catch { /* ignore */ }
  localStorage.setItem(EL_WORK_DIR_KEY, 'D:\\pm-el');
});
afterEach(() => cleanup());

/* ================================================================
   ① 入口导览删除 + 「解析规则」迁进 el-table 组头（I1 / I2）
   ================================================================ */

describe('I1 / I2：入口导览整块删除，「解析规则」迁进 el-table 组头 tools', () => {
  it('`data-el="entry-groups"` 与 `data-entry-*` 一个都不剩', async () => {
    const { container } = await boot();
    expect(container.querySelector('[data-el="entry-groups"]')).toBeNull();
    for (const attr of ['data-entry-group', 'data-entry-label', 'data-entry-target']) {
      expect(container.querySelector(`[${attr}]`), attr).toBeNull();
    }
  });

  it('「解析规则」按钮在 el-table 组头的 .pnl-tools 里，点开弹窗', async () => {
    const { container } = await boot();
    const tools = container.querySelector('[data-pg-group="el-table"] .pnl-tools') as HTMLElement;
    expect(tools).toBeTruthy();
    const help = btn(tools, '解析规则');
    expect(help).toBeTruthy();
    fireEvent.click(help!);
    /*
     * 1.40 修：弹窗**不在** `container` 子树里 —— 原来的查法恒为 null，误报成「弹窗没打开」。
     *
     * `Modal` 用 `createPortal(…, document.body)`（`Modal.tsx:133`），目的写在同一处注释：
     * 页面容器一旦有 transform / hover 位移 / filter，`position:fixed` 会以那个容器为基准，
     * 弹窗就会跑到页面底部而不是视口中间（1.27.0 的修法）。所以 portal 是**刻意的、不许回退的设计**，
     * 测试该跟着换查法，而不是要求实现把弹窗塞回 `container`。
     *
     * 判据落在 `document` 上，与本文件 ③ 段「粘贴导入」用例的 `document.querySelector('.modal …')`
     * 同一口径（那两处能过、这里挂了，只是因为这里先取了 `container`）。
     */
    await waitFor(() => expect(document.querySelector('[data-el="parse-rules-help"]')).toBeTruthy());
  });

  it('页级动作行仍在 el-table 组内、与「试跑」同一行（③-14 不回退）', async () => {
    const { container } = await boot();
    const record = container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement;
    expect(record).toBeTruthy();
    const row = record.parentElement as HTMLElement;
    expect(row.className).toContain('tool-inline');
    expect(row.querySelector('[data-el-trial="run"]')).toBeTruthy();
    expect(record.closest('[data-pg-group]')!.getAttribute('data-pg-group')).toBe('el-table');
  });
});

/* ================================================================
   ② 5 个组头摘要的族前缀（I3）
   ================================================================ */

describe('I3：组头摘要带族前缀（编辑类 / 验证类 / 试跑类）', () => {
  it('el-table 摘要 = 「编辑类 · N/200 个元素 · 子串匹配 K 条」', async () => {
    const { container } = await boot();
    const sum = summaryOf(container, 'el-table');
    expect(sum).toBeTruthy();
    expect(sum!.textContent).toContain('编辑类');
    expect(sum!.textContent).toContain('6/200 个元素');
    // 夹具里 4 条子串 kind（role / text / label / placeholder）
    expect(sum!.textContent).toContain('子串匹配 4 条');
  });

  /*
   * 1.40（方案 §3.2 决策 1）：`el-hit` 摘要是**动态三态**，不是固定字符串。
   *
   * 原断言只有 `toContain('验证类')` —— 它连实现写死 `验证类 · 不写库` 都能过，
   * 等于没锁住「动态」这个交付物。这里改成逐态**全等**（`toBe`），三态各一条：
   *   未点验 → `验证类 · 未点验`；有结果 → `验证类 · 命中 1`；未命中 → `验证类 · 未命中`。
   * 为什么必须全等而不是 toContain：写死成 `验证类 · 不写库` 时，`toContain('验证类')` 绿、
   * `toContain('未点验')` 红；而 `toContain('命中 1')` 这类写法挡不住「命中 12」「命中 1 个」等错值。
   * 只读 `data-pg-summary="el-hit"`（组头那一行，收起态仍可见）。
   */
  it('el-hit 未点验 → 「验证类 · 未点验」', async () => {
    const { container } = await boot();
    const sum = summaryOf(container, 'el-hit');
    expect(sum).toBeTruthy();
    expect(sum!.textContent).toBe('验证类 · 未点验');
  });

  it('el-hit 命中 1 → 「验证类 · 命中 1」', async () => {
    const { container } = await boot();
    (window as any).electronAPI.elHitTest = hitTestMock({ total: 1, reason: 'ok' });
    await awaitHitPanelReady();
    fireEvent.click(container.querySelector('[data-el-hit="run"]') as HTMLButtonElement);
    await waitFor(() => expect(summaryOf(container, 'el-hit')!.textContent).toBe('验证类 · 命中 1'), WAIT);
  });

  it('el-hit 未命中 → 「验证类 · 未命中」', async () => {
    const { container } = await boot();
    (window as any).electronAPI.elHitTest = hitTestMock({ total: 0, reason: 'not-found' });
    await awaitHitPanelReady();
    fireEvent.click(container.querySelector('[data-el-hit="run"]') as HTMLButtonElement);
    await waitFor(() => expect(summaryOf(container, 'el-hit')!.textContent).toBe('验证类 · 未命中'), WAIT);
  });

  it('「不写库」没有凭空消失：降级到摘要胶囊自身的 title（hover 仍可读到原承诺）', async () => {
    const { container } = await boot();
    const sum = summaryOf(container, 'el-hit') as HTMLElement;
    /*
     * 1.40 修（设计门 ui-detect `[cramped-padding]`）：原写法是「胶囊里再套一层 <span title>」，
     * 布局没变、本文件当时也全绿，但 `.pnl-meta` 只要有**元素子节点**且顶/底贴边，
     * `ui-detect` 就判红（`padding: 1px 8px` 不够吞掉子元素边缘）。
     * 现在 title 挂在 `.pnl-meta` 自身（`ElGroup` 的新可选 prop `metaTitle`），
     * 所以这里**两件事一起断**：title 在胶囊上，且胶囊里没有元素子节点（回归即红）。
     */
    expect(sum.getAttribute('title')).toContain('不写库');
    expect(sum.children.length).toBe(0);
    expect(sum.textContent).toMatch(/^验证类 · (未点验|点验中…|命中|未命中|失败|超时|需要登录|暂不支持|不支持 iframe|会话已结束)/);
  });

  it('el-auth 摘要以「验证类」开头（未体检时是「验证类 · 未体检」）', async () => {
    const { container } = await boot();
    const sum = summaryOf(container, 'auth');
    expect(sum).toBeTruthy();
    expect(sum!.textContent).toContain('验证类');
    expect(sum!.textContent).toContain('未体检');
  });

  it('el-trial 摘要以「试跑类」开头（有结果时）', async () => {
    const { container } = await boot();
    (window as any).electronAPI.elTrialRun = vi.fn(async () => ({
      success: true,
      data: {
        results: [{ kind: 'css', locator: '#app', hit: 1, visible: true, trial: 'ok' }],
        ms: 100,
      },
    }));
    fireEvent.click(container.querySelector('[data-el-trial="run"]') as HTMLButtonElement);
    await waitFor(() => expect(summaryOf(container, 'el-trial')).toBeTruthy(), WAIT);
    expect(summaryOf(container, 'el-trial')!.textContent).toContain('试跑类');
  });

  it('el-recordings 摘要以「试跑类」开头（有录制时）', async () => {
    const { container } = await boot();
    // 走粘贴导入把一条录制写进库，让 el-recordings 出现
    fireEvent.click(btn(container, '粘贴导入')!);
    const ta = document.querySelector('.modal textarea') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: RECORDER } });
    fireEvent.click(btn(document.querySelector('.modal')!, '识别')!);
    await waitFor(() => expect(document.querySelector('.modal tbody tr')).toBeTruthy(), WAIT);
    fireEvent.click(btn(document.querySelector('.modal')!, '导入')!);
    await waitFor(() => expect(summaryOf(container, 'el-recordings')).toBeTruthy(), WAIT);
    expect(summaryOf(container, 'el-recordings')!.textContent).toContain('试跑类');
  });
});

/* ================================================================
   ③ 页级三条横幅 → 单行状态条（I4）
   ================================================================ */

describe('I4：页级三条横幅合并成单行状态条，互斥优先级 refBlock > pending > justImported', () => {
  it('无内容时状态条不渲染（0 高，不占位）', async () => {
    const { container } = await boot();
    expect(container.querySelector('[data-el="page-status"]')).toBeNull();
  });

  it('导入成功（无 pending）→ 只出 just-imported 变体，且「校验刚导入的 N 条」可用', async () => {
    const { container } = await boot();
    fireEvent.click(btn(container, '粘贴导入')!);
    const ta = document.querySelector('.modal textarea') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: RECORDER } });
    fireEvent.click(btn(document.querySelector('.modal')!, '识别')!);
    await waitFor(() => expect(document.querySelector('.modal tbody tr')).toBeTruthy(), WAIT);
    fireEvent.click(btn(document.querySelector('.modal')!, '导入')!);

    await waitFor(() => expect(container.querySelector('[data-el="just-imported"]')).toBeTruthy(), WAIT);
    const bar = container.querySelector('[data-el="page-status"]') as HTMLElement;
    expect(bar).toBeTruthy();
    expect(bar.getAttribute('data-status-kind')).toBe('just-imported');
    expect(container.querySelector('[data-el="pending-steps"]')).toBeNull();
    expect(container.querySelector('[data-el="verify-imported"]')).toBeTruthy();
  });

  it('pending 存在时优先出 pending 变体，just-imported 让位（同一行只留一条）', async () => {
    const { container } = await boot({ failRecordings: true });
    fireEvent.click(btn(container, '粘贴导入')!);
    const ta = document.querySelector('.modal textarea') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: RECORDER } });
    fireEvent.click(btn(document.querySelector('.modal')!, '识别')!);
    await waitFor(() => expect(document.querySelector('.modal tbody tr')).toBeTruthy(), WAIT);
    fireEvent.click(btn(document.querySelector('.modal')!, '导入')!);

    await waitFor(() => expect(container.querySelector('[data-el="pending-steps"]')).toBeTruthy(), WAIT);
    const bar = container.querySelector('[data-el="page-status"]') as HTMLElement;
    expect(bar.getAttribute('data-status-kind')).toBe('pending');
    expect(container.querySelector('[data-el="just-imported"]')).toBeNull();
    // 让位不等于丢功能：「校验刚导入的 N 条」仍在同一行里
    expect(container.querySelector('[data-el="verify-imported"]')).toBeTruthy();
    // 可重试的 pending 有「重试」与「放弃」两个出口
    expect(container.querySelector('[data-el="pending-retry"]')).toBeTruthy();
    expect(container.querySelector('[data-el="pending-discard"]')).toBeTruthy();
  });
});

/* ================================================================
   ④ 录制候选「推定 · 子串匹配」+ 提示条（§3.4 位置 4）
   ================================================================ */

describe('§3.4 位置 4：录制候选的 exact 行标「推定 · 子串匹配」并给提示条', () => {
  /** 直接驱动录制候选表：用 codegen 通道回一段带 exact 的脚本 */
  async function bootWithExactScript() {
    const calls = install();
    const start = vi.fn(async () => ({ success: true, data: { runId: 'r1', outputPath: 'D:\\x\\a.js' } }));
    (window as any).electronAPI.elCodegenStart = start;
    (window as any).electronAPI.elCodegenStatus = vi.fn(async () => (
      start.mock.calls.length
        ? { success: true, data: { state: 'done', outputPath: 'D:\\x\\a.js' } }
        : { success: false, code: 'unknown-run', error: '没有会话' }
    ));
    (window as any).electronAPI.elCodegenStop = vi.fn(async () => ({ success: true, data: {} }));
    /*
     * 1.40 修（原桩挂错通道，2/3 条超时的唯一根因）：
     *
     * 1. 录制产物**只有一条读面** —— `elCodegenRead`（`preload.js:422` → `el:codegen-read`，
     *    契约见 `types.ts:2272`：`elCodegenRead: (input: { runId: string }) => …`）。
     * 2. `readTextFile` 按 `TEXT_EXTS` 白名单放行，`.js` 读不出来 —— 那正是 S-01 的真因；
     *    产品侧的 `readTextFile` 回退已在 1.39 AR2-03 删除，`ElementLibTab.tsx:594-614` 的演进注释
     *    逐条写明了「现在回退已删」「别再把它加回来」。所以这里挂 `readTextFile` **不是**「绕过实现」，
     *    而是桩打在一个产品已经不调的通道上。
     * 3. 失效链：`readCodegenOutput` 第一句是 `typeof api.elCodegenRead !== 'function'` → 返回
     *    `{ ok:false, error: READ_TEXT.noChannel }` → `settleCodegen` 走 `setCodegenErr` 后 return →
     *    候选表 `[data-el="record-candidates"]` 永不渲染 → 5 s 超时（不是解析逻辑挂）。
     * 4. 回执形状必须按契约：成功是 `{ success:true, data:{ text, bytes } }`（`ElCodegenReadResult`，
     *    `types.ts:1528-1533`）。`bytes` 是渲染层判空用的必填字段，按契约补齐、不省。
     *
     * 本文件 `codegenRecord.test.tsx:408-419` 的 `recordingScript()` 就是这个桩的规范写法，
     * 两处口径自此一致（那条注释也明说：再挂 `readTextFile` 只会造出「回退还在」的假绿）。
     */
    (window as any).electronAPI.elCodegenRead = vi.fn(async () => {
      const text = [
        "await page.getByRole('link', { name: '教工信息', exact: true }).click();",
        "await page.getByText('全部').click();",
      ].join('\n');
      return { success: true, data: { text, bytes: text.length } };
    });
    const { container } = render(<ElementLibTab addToast={noToast(calls)} ask={noAsk} />);
    await waitFor(() => expect(container.querySelector('[data-el-trial="run"]')).toBeTruthy(), WAIT);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);
    await waitFor(() => expect(container.querySelector('[data-el="record-candidates"]')).toBeTruthy(), WAIT);
    return container;
  }

  /**
   * 行身份 = 「名称」列那个 `<input>` 的 `value`，**不是** `textContent`。
   *
   * 1.40 修（原写法 `(r.textContent||'').includes('教工信息')` 取不到行）：
   * 候选表的名称是可编辑输入框（`ElementLibTab.tsx:1963-1974` 的 `<input value={row.name}>`），
   * 而 `input.value` **不参与** `textContent`（`textContent` 只拼文本节点）。
   * 所以那一行永远匹配不到 —— 不是「exact 行没渲染」，是「找法找不到它」。
   *
   * 为什么用 `[aria-label^="候选名称"]` 而不是拿第 2 个 `td`：`textContent` 之外，
   * `aria-label` 是这个输入框唯一稳定的语义钩子（同表的 checkbox 用 `导入候选 …`）；
   * 按列序号取会在列顺序调整时静默错位。
   */
  const nameValueOf = (row: HTMLElement): string =>
    (row.querySelector('input[aria-label^="候选名称"]') as HTMLInputElement | null)?.value ?? '';

  it('exact 行的标签是「推定 · 子串匹配」，并带 data-el="record-exact-hint" 提示条（逐字）', async () => {
    const container = await bootWithExactScript();
    const rows = [...container.querySelectorAll('[data-record-candidate]')] as HTMLElement[];
    expect(rows.length).toBe(2);
    // 两条候选的名字来自解析器 `suggestName`：`getByRole(…,{name:'教工信息'})` → 教工信息；
    // `getByText('全部')` → 全部（`mapChain.ts:243-261`）。按名字取行才能证明「是这一行」。
    expect(rows.map(nameValueOf)).toEqual(['教工信息', '全部']);
    const exactRow = rows.find((r) => nameValueOf(r) === '教工信息') as HTMLElement;
    expect(exactRow).toBeTruthy();
    expect(exactRow.textContent).toContain('推定 · 子串匹配');
    const hint = exactRow.querySelector('[data-el="record-exact-hint"]') as HTMLElement;
    expect(hint).toBeTruthy();
    expect(hint.textContent).toBe('原写法是精确匹配（exact），元素库按默认（子串、忽略大小写）生成，可能多命中');
  });

  it('非 exact 行不带提示条（不制造噪音）', async () => {
    const container = await bootWithExactScript();
    const rows = [...container.querySelectorAll('[data-record-candidate]')] as HTMLElement[];
    const plain = rows.find((r) => nameValueOf(r) === '全部') as HTMLElement;
    expect(plain).toBeTruthy(); // 先证明取到的是「非 exact」那一行，不是 undefined 蒙过 null 断言
    expect(plain.querySelector('[data-el="record-exact-hint"]')).toBeNull();
    expect(plain.textContent).toContain('确定');
  });

  it('写入元素库的行只带白名单字段（exact 不进模型，契约 ADR-10）', async () => {
    const calls = install();
    const start = vi.fn(async () => ({ success: true, data: { runId: 'r1', outputPath: 'D:\\x\\a.js' } }));
    (window as any).electronAPI.elCodegenStart = start;
    (window as any).electronAPI.elCodegenStatus = vi.fn(async () => (
      start.mock.calls.length
        ? { success: true, data: { state: 'done', outputPath: 'D:\\x\\a.js' } }
        : { success: false, code: 'unknown-run', error: '没有会话' }
    ));
    (window as any).electronAPI.elCodegenStop = vi.fn(async () => ({ success: true, data: {} }));
    // 与 `bootWithExactScript()` 同因同修：产物唯一读面是 `elCodegenRead`（回执形状按
    // `ElCodegenReadResult`：`{ success:true, data:{ text, bytes } }`），`readTextFile` 读不出 `.js`。
    (window as any).electronAPI.elCodegenRead = vi.fn(async () => {
      const text = "await page.getByRole('link', { name: '教工信息', exact: true }).click();";
      return { success: true, data: { text, bytes: text.length } };
    });
    const { container } = render(<ElementLibTab addToast={noToast(calls)} ask={noAsk} />);
    await waitFor(() => expect(container.querySelector('[data-el-trial="run"]')).toBeTruthy(), WAIT);
    fireEvent.click(container.querySelector('[data-el="codegen-record"]') as HTMLButtonElement);
    await waitFor(() => expect(container.querySelector('[data-el="record-candidates"]')).toBeTruthy(), WAIT);
    fireEvent.click(container.querySelector('[data-el="record-candidates-write"]') as HTMLButtonElement);

    await waitFor(() => expect(calls.writes.some((w) => w.key === 'pomPages')).toBe(true), WAIT);
    const written = calls.writes.find((w) => w.key === 'pomPages')!.items as PomPage[];
    const added = written[0].elements.find((el) => el.name.includes('教工信息'))!;
    expect(added.kind).toBe('role');
    expect(added.role).toBe('教工信息');
    expect(added.source).toBe('paste');
    // 契约 ADR-10：零字段变更 —— 不许出现 exact
    expect(Object.keys(added).sort()).toEqual(['id', 'kind', 'locator', 'name', 'role', 'source']);
  });
});

/* ================================================================
   ⑤ 元素表「子串匹配 · 可能多命中」（§3.4 位置 1）+ 命中 > 1 文案（位置 3）
   ================================================================ */

describe('§3.4 位置 1 / 位置 3：元素表的子串匹配标注与多命中文案', () => {
  const renderTable = (elements: PomElementRow[]) => render(
    <ElementTable elements={elements} onPatch={() => {}} onRemove={() => {}} />,
  );

  it('role 行命中 3 → 定位器列出现「子串匹配 · 可能多命中」', () => {
    const { container } = renderTable([
      { id: 'a', name: '链接', locator: 'link', kind: 'role', role: '教工信息', hitCount: 3 },
    ]);
    const hint = container.querySelector('[data-el="element-substring-hint"]') as HTMLElement;
    expect(hint).toBeTruthy();
    expect(hint.textContent).toBe('子串匹配 · 可能多命中');
    expect(hint.getAttribute('title')).toContain('子串、忽略大小写');
  });

  it('css 行命中 3 → **不出现**该标注（css 不是子串匹配）', () => {
    const { container } = renderTable([
      { id: 'a', name: '容器', locator: '#app', kind: 'css', hitCount: 3 },
    ]);
    expect(container.querySelector('[data-el="element-substring-hint"]')).toBeNull();
  });

  it('子串 kind 但命中 1 → 不出现（只在需要警告的行出现）', () => {
    const { container } = renderTable([
      { id: 'a', name: '链接', locator: 'link', kind: 'role', role: '教工信息', hitCount: 1 },
    ]);
    expect(container.querySelector('[data-el="element-substring-hint"]')).toBeNull();
  });

  it('命中 3 的「上次校验」列文案是「命中 3 个 · 多命中」', () => {
    const { container } = renderTable([
      { id: 'a', name: '链接', locator: 'link', kind: 'role', role: '教工信息', hitCount: 3, checkedAt: '2026-12-01T02:03:04.000Z' },
    ]);
    const cell = container.querySelector('[data-col="last-check"]') as HTMLElement;
    expect(cell.textContent).toContain('命中 3 个 · 多命中');
  });

  it('命中 1 的文案不变（不把正常行也说成多命中）', () => {
    const { container } = renderTable([
      { id: 'a', name: '链接', locator: 'link', kind: 'role', role: '教工信息', hitCount: 1, checkedAt: '2026-12-01T02:03:04.000Z' },
    ]);
    const cell = container.querySelector('[data-col="last-check"]') as HTMLElement;
    expect(cell.textContent).toContain('命中 1');
    expect(cell.textContent).not.toContain('多命中');
  });
});
