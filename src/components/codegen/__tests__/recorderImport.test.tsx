// @vitest-environment jsdom
/**
 * 1.37.0（B9 / [E3]）：录制 steps 入库 + 录完立刻校验（契约 §5.5 / §5.7 / §5.8 判据 6–10）。
 *
 * 这一层测的是**接线**（纯逻辑在 `recorderSteps.test.ts` / `parseRecorderFull.test.ts` 里已锁）：
 * 1. 写序必须是 `['pomPages', 'uiRecordings']`（反序会造出悬空 elementId，[C-119a]）；
 * 2. 落库的每一步 `elementId` 都能在**同一次写入**的页面元素里找到，`index` 连续；
 * 3. 探针口令在 `wsSet('uiRecordings', …)` 的载荷里 **0 命中**（`ws:get('uiRecordings')` 读回的就是它）；
 * 4. 元素行不许被写入 `hitCount` / `checkedAt`（唯一写入方是试跑，[Z10]）；
 * 5. 界面如实报「N 步未入库」（keydown 这类）；
 * 6. 导入后可以**直接**对刚入库的元素发起试跑，不用再手选；
 * 7. 单条 >300 步 → 拒绝保存并给逐字文案，且不写 `uiRecordings`（元素已写，走「保存页面」重试）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor, screen } from '@testing-library/react';

import { ElementLibTab, EL_WORK_DIR_KEY } from '../ElementLibTab';
import type { PomPage } from '../pomModel';
import type { ElTrialItem, ElTrialResult } from '../../../types';

/** 探针：唯一可检索的「用户输入值」 */
const PROBE = 'Pw_AC5_9x!QZ';

const PAGE: PomPage = {
  id: 'page-1',
  name: '登录页',
  baseUrl: 'https://example.com/login',
  className: 'LoginPage',
  elements: [{ id: 'el-old', name: '老的提交', locator: '#old', kind: 'css' }],
  updatedAt: '2026-11-29T10:00:00.000Z',
};

const RECORDER = JSON.stringify({
  title: '登录流程',
  steps: [
    { type: 'navigation', url: 'https://user:pw@example.com/login?token=SECRET&page=2#access_token=zzz' },
    { type: 'click', selectors: [['#account']], title: '账号框' },
    { type: 'click', selectors: [['#submit']], title: '提交' },
    { type: 'change', selectors: [['#password']], title: 'Password', value: PROBE },
    { type: 'keydown', selectors: [['#password']], title: '回车', key: 'Enter' },
  ],
});

interface Calls {
  writes: Array<{ key: string; items: any[] }>;
  trial: Array<{ dir: string; url: string; items: unknown[] }>;
  toast: string[];
}

function install(cfg: { pages?: PomPage[]; trial?: Partial<ElTrialResult> } = {}): Calls {
  const calls: Calls = { writes: [], trial: [], toast: [] };
  (window as any).electronAPI = {
    wsGet: vi.fn(async (key: string) => ({
      success: true,
      data: key === 'pomPages' ? (cfg.pages || [PAGE]) : [],
    })),
    wsSet: vi.fn(async (key: string, items: any[]) => {
      calls.writes.push({ key, items });
      return { success: true };
    }),
    clipboardCopy: vi.fn(async () => ({ success: true })),
    elTrialRun: vi.fn(async (input: { dir: string; url: string; items: unknown[] }) => {
      calls.trial.push(input);
      const results: ElTrialItem[] = (input.items as Array<Record<string, unknown>>).map((it) => ({
        kind: String(it.kind || 'css'), locator: String(it.locator || ''), hit: 1, visible: true, trial: 'ok',
      }));
      return { success: true, data: { results, ms: 100, ...(cfg.trial || {}) } };
    }),
  };
  return calls;
}

const noToast = (sink: Calls) => (msg: string) => { sink.toast.push(msg); };
const noAsk = () => {};

/**
 * 等异步落库的超时（默认 1s 在并发跑全量时会不够）。
 *
 * 这条用例里有「301 步样例 + 200 行预览表」这种重活：单跑几百毫秒，全量并发时实测偶发超 1s，
 * 表现是一条**假红**（重跑就绿）。放宽到 5s 不改任何语义，只是别让负载决定结论。
 */
const WAIT = { timeout: 5000 } as const;

const dialog = () => document.querySelector('.modal') as HTMLElement | null;
const btn = (root: ParentNode, text: string) =>
  [...root.querySelectorAll('button')].find((b) => (b.textContent || '').includes(text)) as HTMLButtonElement | undefined;

async function boot(cfg?: Parameters<typeof install>[0]) {
  const calls = install(cfg);
  const { container } = render(<ElementLibTab addToast={noToast(calls)} ask={noAsk} />);
  // 等草稿真的挂上（工具栏出现），而不是只等行数——0 个元素的页面一开始也会是 0 行
  await waitFor(() => expect(container.querySelector('[data-el-trial="run"]')).toBeTruthy());
  const rows = (cfg?.pages || [PAGE])[0].elements.length;
  if (rows > 0) await waitFor(() => expect(container.querySelectorAll('tbody tr').length).toBe(rows));
  return { calls, container };
}

/** 打开粘贴导入 → 粘文本 → 识别 → 返回预览行数 */
async function parseInDialog(booted: { container: HTMLElement }, text: string) {
  const open = btn(booted.container, '粘贴导入');
  expect(open).toBeTruthy();
  fireEvent.click(open!);
  await waitFor(() => expect(dialog()).toBeTruthy(), WAIT);
  const ta = dialog()!.querySelector('textarea') as HTMLTextAreaElement;
  fireEvent.change(ta, { target: { value: text } });
  fireEvent.click(btn(dialog()!, '识别')!);
  await waitFor(() => expect(dialog()!.querySelector('tbody')).toBeTruthy(), WAIT);
  return dialog()!.querySelectorAll('tbody tr').length;
}

beforeEach(() => {
  cleanup();
  delete (window as any).electronAPI;
  try { localStorage.clear(); } catch { /* ignore */ }
});
afterEach(() => cleanup());

/* ================================================================
   ① 写序 + 落库形状 + 明文红线
   ================================================================ */
describe('E3 ① 写序 pomPages → uiRecordings，落库形状正确，明文 0 命中', () => {
  it('导入 Recorder JSON → 两次写、顺序固定、elementId 全部可解析、index 连续', async () => {
    const booted = await boot();
    // 3 个候选（2 click + 1 change）；navigation 不占候选
    expect(await parseInDialog(booted, RECORDER)).toBe(3);

    // 界面必须如实报「1 步未入库」（keydown）
    expect(dialog()!.textContent).toContain('1 步未入库');

    fireEvent.click(btn(dialog()!, '导入')!);
    await waitFor(() => expect(booted.calls.writes.map((w) => w.key)).toEqual(['pomPages', 'uiRecordings']), WAIT);

    const page = booted.calls.writes[0].items.find((p: PomPage) => p.id === PAGE.id) as PomPage;
    const recs = booted.calls.writes[1].items;
    expect(recs).toHaveLength(1);
    const rec = recs[0];
    expect(rec.pageId).toBe(PAGE.id);
    // 关联了页面 → baseUrl 以页面为准（契约 §5.2），且已脱敏
    expect(rec.baseUrl).toBe('https://example.com/login');
    expect(rec.steps.map((s: any) => s.action)).toEqual(['navigate', 'click', 'click', 'fill']);
    expect(rec.steps.map((s: any) => s.index)).toEqual([0, 1, 2, 3]);
    // navigate 那一步自己记着「打开哪个地址」，且已脱敏（token 段与 # 段都没了）
    expect(rec.steps[0].locator).toEqual({ kind: 'url', value: 'https://example.com/login?page=2' });

    // 每个 elementId 都能在**同一次写入**的页面里找到
    const ids = new Set(page.elements.map((e) => String(e.id || '')));
    for (const step of rec.steps) {
      if (step.elementId) expect(ids.has(step.elementId)).toBe(true);
    }
    // 新元素带 source=paste，老元素 id 没被洗掉
    expect(page.elements.slice(0, 1).map((e) => e.id)).toEqual(['el-old']);
    expect(page.elements.slice(1).every((e) => e.source === 'paste')).toBe(true);
  });

  it('探针口令在 uiRecordings 载荷里 0 命中（只留长度与环境变量名）', async () => {
    const booted = await boot();
    await parseInDialog(booted, RECORDER);
    fireEvent.click(btn(dialog()!, '导入')!);
    await waitFor(() => expect(booted.calls.writes.some((w) => w.key === 'uiRecordings')).toBe(true), WAIT);

    const rec = booted.calls.writes.find((w) => w.key === 'uiRecordings')!.items[0];
    const json = JSON.stringify(rec);
    expect(json).not.toContain(PROBE);
    expect(json).not.toContain(PROBE.slice(0, 3));
    // t30 / S-12：变量名由 kind + 序号派生（`FILL_CSS_1`），标题文字不再进入 ref
    expect(json).toContain('"valueRef":"FILL_CSS_1"');
    expect(json).toContain(`"length":${PROBE.length}`);
    expect(json).not.toContain('SECRET');
  });

  it('元素行没有被写入 hitCount / checkedAt（唯一写入方是试跑）', async () => {
    const booted = await boot();
    await parseInDialog(booted, RECORDER);
    fireEvent.click(btn(dialog()!, '导入')!);
    await waitFor(() => expect(booted.calls.writes.some((w) => w.key === 'uiRecordings')).toBe(true), WAIT);

    const page = booted.calls.writes[0].items.find((p: PomPage) => p.id === PAGE.id) as PomPage;
    for (const el of page.elements) {
      expect(el).not.toHaveProperty('hitCount');
      expect(el).not.toHaveProperty('checkedAt');
    }
  });
});

/* ================================================================
   ② 录完立刻校验
   ================================================================ */
describe('E3 ② 导入确认后可直接对刚入库的元素发起试跑（不用再手选）', () => {
  it('点「校验刚导入的 N 条」→ 只把刚导入的 3 条发给 el:trial-run', async () => {
    localStorage.setItem(EL_WORK_DIR_KEY, 'D:\\pm-el');
    const booted = await boot();
    await parseInDialog(booted, RECORDER);
    fireEvent.click(btn(dialog()!, '导入')!);
    await waitFor(() => expect(booted.calls.writes.some((w) => w.key === 'uiRecordings')).toBe(true), WAIT);

    const banner = booted.container.querySelector('[data-el="just-imported"]') as HTMLElement;
    expect(banner).toBeTruthy();
    const verify = booted.container.querySelector('[data-el="verify-imported"]') as HTMLButtonElement;
    expect(verify).toBeTruthy();
    expect(verify.textContent).toContain('3');

    fireEvent.click(verify);
    await waitFor(() => expect(booted.calls.trial.length).toBe(1), WAIT);
    // 页面里一共有 4 条元素（1 老 + 3 新），试跑只发 3 条 —— 证明「不用再手选」
    expect(booted.calls.trial[0].items).toHaveLength(3);
    const locators = (booted.calls.trial[0].items as Array<{ locator: string }>).map((i) => i.locator);
    expect(locators).not.toContain('#old');
  });
});

/* ================================================================
   ③ 单条 >300 步：拒绝保存 + 不写 uiRecordings
   ================================================================ */
describe('E3 ③ 单条超 300 步 → 拒绝保存并给逐字文案', () => {
  it('301 步（101 navigation + 200 click）→ pomPages 照写，uiRecordings 一次都不写', async () => {
    const steps: unknown[] = [];
    for (let i = 0; i < 101; i += 1) steps.push({ type: 'navigation', url: `https://example.com/p${i}` });
    for (let i = 0; i < 200; i += 1) steps.push({ type: 'click', selectors: [[`#row-${i}`]], title: `行 ${i}` });

    const booted = await boot({ pages: [{ ...PAGE, elements: [] }] });
    expect(await parseInDialog(booted, JSON.stringify({ steps }))).toBe(200);
    fireEvent.click(btn(dialog()!, '导入')!);

    await waitFor(() => expect(booted.calls.writes.some((w) => w.key === 'pomPages')).toBe(true), WAIT);
    expect(booted.calls.writes.some((w) => w.key === 'uiRecordings')).toBe(false);
    expect(booted.calls.toast.join('｜')).toContain('一次录制最多 300 步（当前 301 步）：请拆分或删掉多余步骤');
    // 元素已进库，界面必须提示可重试，不许假装成功
    await waitFor(() => expect(booted.container.textContent).toContain('录制还没写进库'), WAIT);

    /*
     * t25 / R11：>300 步是**永久性**拦截 —— 这条 pending 必须有出口，不能永远活着。
     * 断言三件事：①原因被标成 over-limit；②不给「重试」按钮（点了也必然失败，是假出路）；
     * ③「放弃这批步骤」点了就消失。
     */
    const banner = booted.container.querySelector('[data-el="pending-steps"]') as HTMLElement;
    expect(banner).toBeTruthy();
    expect(banner.getAttribute('data-pending-blocked')).toBe('over-limit');
    expect(booted.container.querySelector('[data-el="pending-retry"]')).toBeNull();
    const discard = booted.container.querySelector('[data-el="pending-discard"]') as HTMLButtonElement;
    expect(discard).toBeTruthy();
    fireEvent.click(discard);
    await waitFor(() => expect(booted.container.querySelector('[data-el="pending-steps"]')).toBeNull());
    expect(booted.calls.toast.join('｜')).toContain('已放弃这 301 步录制');
  });

  it('R11：写失败（可重试）的 pending 才有「重试（保存页面）」按钮', async () => {
    const booted = await boot();
    await parseInDialog(booted, RECORDER);
    // 让 uiRecordings 写入失败 → blocked=write-failed
    (window as any).electronAPI.wsSet = vi.fn(async (key: string) => (
      key === 'uiRecordings' ? { success: false, error: '写盘失败（桩）' } : { success: true }
    ));
    fireEvent.click(btn(dialog()!, '导入')!);
    await waitFor(() => expect(booted.container.querySelector('[data-el="pending-steps"]')).toBeTruthy(), WAIT);

    const banner = booted.container.querySelector('[data-el="pending-steps"]') as HTMLElement;
    expect(banner.getAttribute('data-pending-blocked')).toBe('write-failed');
    expect(booted.container.querySelector('[data-el="pending-retry"]')).toBeTruthy();
    // 这种也必须能放弃（出口永远存在，只是按钮不同）
    expect(booted.container.querySelector('[data-el="pending-discard"]')).toBeTruthy();
  });
});

/* ================================================================
   ④ 降级：体检通道未就绪
   ================================================================ */
describe('E2 ④ el:auth-check 未暴露时明确降级（不抛错、不 mock 成功）', () => {
  it('面板一进来就写「通道未就绪（更新后可用）」，点体检也不发请求', async () => {
    const booted = await boot();
    /*
     * t31（flaky 修复）：通道存在性判断在面板的 `useEffect` 里，`boot()` 只等到「试跑按钮出现」——
     * 全量并发跑时那个 effect 可能还没 flush，直接查节点会偶发拿不到（单跑必绿、全量偶红）。
     * 这里先等横幅出现，再断言文案，去掉负载相关的假红。
     */
    await waitFor(() => expect(booted.container.querySelector('[data-auth="channel"]')).toBeTruthy(), WAIT);
    const banner = booted.container.querySelector('[data-auth="channel"]') as HTMLElement;
    expect(banner).toBeTruthy();
    expect(banner.textContent).toContain('通道未就绪（更新后可用）');

    const run = booted.container.querySelector('[data-auth="run"]') as HTMLButtonElement;
    expect(run).toBeTruthy();
    fireEvent.click(run);
    // 没有通道 → 不发任何 IPC（electronAPI 里根本没有 elAuthCheck），也没有结论面板
    await waitFor(() => expect(booted.container.querySelector('[data-auth="verdict"]')).toBeNull());
    expect(banner.textContent).toContain('el:auth-check');
  });

  it('通道存在时按四态显示，logged-out 指向「去『试跑』打开页面登录」且不带「弹出的窗口」', async () => {
    localStorage.setItem(EL_WORK_DIR_KEY, 'D:\\pm-el');
    cleanup();
    const calls = install();
    (window as any).electronAPI.elAuthCheck = vi.fn(async () => ({
      success: true,
      data: { verdict: 'logged-out', reason: 'login-feature-absent', ms: 1234, message: '' },
    }));
    const { container } = render(<ElementLibTab addToast={noToast(calls)} ask={noAsk} />);
    await waitFor(() => expect(container.querySelector('[data-el-trial="run"]')).toBeTruthy());

    fireEvent.click(container.querySelector('[data-auth="run"]') as HTMLButtonElement);
    await waitFor(() => expect(container.querySelector('[data-auth="verdict"]')).toBeTruthy());

    const panel = container.querySelector('[data-auth="verdict"]') as HTMLElement;
    expect(panel.getAttribute('data-auth-verdict')).toBe('logged-out');
    expect(panel.textContent).toContain('未登录');
    expect(panel.textContent).toContain('去『试跑』打开页面登录');
    expect(panel.textContent).toContain('确认「已登录特征」元素是否还对');
    expect(panel.textContent).not.toContain('弹出的窗口');
    expect(panel.textContent).not.toContain('选择器未命中');
    expect(container.querySelector('[data-auth="go-trial"]')).toBeTruthy();
  });

  it('Q7：装了但起不来（unknown/browser-launch-failed）→ 给日志与排查步骤，不是「无法判断」四个字', async () => {
    localStorage.setItem(EL_WORK_DIR_KEY, 'D:\\pm-el');
    cleanup();
    const calls = install();
    (window as any).electronAPI.elAuthCheck = vi.fn(async () => ({
      success: true,
      data: {
        verdict: 'unknown', reason: 'browser-launch-failed', ms: 9000,
        message: '', logFile: 'C:\\data\\logs\\app.log',
      },
    }));
    const { container } = render(<ElementLibTab addToast={noToast(calls)} ask={noAsk} />);
    await waitFor(() => expect(container.querySelector('[data-el-trial="run"]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-auth="run"]') as HTMLButtonElement);
    await waitFor(() => expect(container.querySelector('[data-auth="verdict"]')).toBeTruthy());

    const panel = container.querySelector('[data-auth="verdict"]') as HTMLElement;
    const steps = panel.querySelector('[data-auth="next-steps"]') as HTMLElement;
    expect(steps).toBeTruthy();
    expect(steps.textContent).toContain('手动启动一次');
    expect(steps.textContent).toContain('C:\\data\\logs\\app.log');
    // 未登录那一组的动作不许出现在这里
    expect(panel.querySelector('[data-auth="go-trial"]')).toBeNull();
  });

  it('Q6：no-criterion 归「按未登录处理」，界面上明确写出来', async () => {
    localStorage.setItem(EL_WORK_DIR_KEY, 'D:\\pm-el');
    cleanup();
    /*
     * AR-03（第 1 轮评审）：`no-criterion` 的判决由主进程搬到了 `unknown`（契约 ④-15），
     * 渲染层随之取消「按未登录处理」徽标 —— 同一个结论上同时挂「无法判断」+「按未登录处理」
     * 正是评审点名的「三句互相拆台」。这里按新判决断言：verdict 是 unknown、**没有**该徽标、
     * 文案走「判断不了 + 去配特征」。
     */
    const calls = install();
    (window as any).electronAPI.elAuthCheck = vi.fn(async () => ({
      success: true,
      data: {
        verdict: 'unknown',
        reason: 'no-criterion',
        ms: 800,
        message: '无法判断：没配置「登录特征」，没有依据下结论。请在「登录态体检」面板把「登录后才会出现的元素」填一条，再体检一次',
      },
    }));
    const { container } = render(<ElementLibTab addToast={noToast(calls)} ask={noAsk} />);
    await waitFor(() => expect(container.querySelector('[data-el-trial="run"]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-auth="run"]') as HTMLButtonElement);
    await waitFor(() => expect(container.querySelector('[data-auth="verdict"]')).toBeTruthy());

    const panel = container.querySelector('[data-auth="verdict"]') as HTMLElement;
    expect(panel.getAttribute('data-auth-verdict')).toBe('unknown');
    expect(panel.querySelector('[data-auth="fail-closed"]')).toBeNull();
    expect(panel.textContent).not.toContain('按未登录处理');
    expect(panel.textContent).toContain('登录后才会出现的元素');
  });

  it('Q2：桶列表列出体积并提供手动清理（没有自动删除入口）', async () => {
    localStorage.setItem(EL_WORK_DIR_KEY, 'D:\\pm-el');
    cleanup();
    const calls = install();
    (window as any).electronAPI.elProfileBucket = vi.fn(async () => ({
      success: true,
      data: {
        buckets: [
          { hash: 'aaaaaaaaaaaaaaaa', origin: 'https://a.example.com', accountAlias: '账号一', sizeBytes: 2048 },
          { hash: 'bbbbbbbbbbbbbbbb', origin: 'https://b.example.com', sizeBytes: 3 * 1024 * 1024 },
          // Q8：null = 算不出来（不是 0），界面必须写「未知」
          { hash: 'dddddddddddddddd', origin: 'https://d.example.com', sizeBytes: null },
        ],
      },
    }));
    const { container } = render(<ElementLibTab addToast={noToast(calls)} ask={noAsk} />);
    await waitFor(() => expect(container.querySelector('[data-el-trial="run"]')).toBeTruthy());

    fireEvent.click(container.querySelector('[data-auth="buckets"]') as HTMLButtonElement);
    await waitFor(() => expect(container.querySelector('[data-bucket-size="aaaaaaaaaaaaaaaa"]')).toBeTruthy(), WAIT);

    const sizes = [...container.querySelectorAll('[data-bucket-size]')].map((n) => (n.textContent || '').trim());
    expect(sizes[0]).toContain('2.0 KB');
    expect(sizes[1]).toContain('3.0 MB');
    // Q8：sizeBytes === null → 「未知」，绝不是「0 B」
    expect(sizes[2]).toBe('未知');
    expect(sizes.join('｜')).not.toContain('0 B');
    // 手动清理入口在，且没有「自动清理 / 自动删除」这种能力
    expect(container.querySelectorAll('[data-auth="clear-bucket"]').length).toBe(3);
    const block = container.querySelector('[data-auth="buckets-block"]') as HTMLElement;
    expect(block.textContent).toContain('不会自动删除');
  });

  it('R13：sizeBytes === 0 显示 0 B（真实体积），与 null 的「未知」区分开', async () => {
    localStorage.setItem(EL_WORK_DIR_KEY, 'D:\\pm-el');
    cleanup();
    const calls = install();
    (window as any).electronAPI.elProfileBucket = vi.fn(async () => ({
      success: true,
      data: {
        buckets: [
          { hash: 'eeeeeeeeeeeeeeee', origin: 'https://e.example.com', sizeBytes: 0 },
          { hash: 'ffffffffffffffff', origin: 'https://f.example.com', sizeBytes: null },
        ],
      },
    }));
    const { container } = render(<ElementLibTab addToast={noToast(calls)} ask={noAsk} />);
    await waitFor(() => expect(container.querySelector('[data-el-trial="run"]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-auth="buckets"]') as HTMLButtonElement);
    // t19（同类排查）：等**文案值**到位，而不是等这一行出现；合计行与两行体积是同一次提交渲染的，
    // 但仍统一口径——判据写在值上（见 codegenRecord.test.tsx 文件头的「等待口径」）。
    await waitFor(() => {
      const z = container.querySelector('[data-bucket-size="eeeeeeeeeeeeeeee"]') as HTMLElement | null;
      const u = container.querySelector('[data-bucket-size="ffffffffffffffff"]') as HTMLElement | null;
      expect(z?.textContent?.trim()).toBe('0 B');
      expect(u?.textContent?.trim()).toBe('未知');
    });

    const zero = (container.querySelector('[data-bucket-size="eeeeeeeeeeeeeeee"]') as HTMLElement).textContent || '';
    const unknown = (container.querySelector('[data-bucket-size="ffffffffffffffff"]') as HTMLElement).textContent || '';
    expect(zero.trim()).toBe('0 B');
    expect(unknown.trim()).toBe('未知');
    // 合计里只算「已知」的 0 B，并把未知个数说出来
    const block = container.querySelector('[data-auth="buckets-block"]') as HTMLElement;
    expect(block.textContent).toContain('其中 1 个体积未知');
  });
});

/* ================================================================
   t25 / A-05：单条超 1536 KB 的逐字文案必须真的渲染出来（修 E3-31 假绿）
   ================================================================ */
describe('t25 / A-05：录制列表里的「单条超上限」逐字提示（E3-31）', () => {
  const OVERFLOW_TEXT = '这条录制已超过单条上限（1536 KB），保存时不会被裁剪';

  /** 一条超 1536 KB 的录制（用 note 撑体积；落库形状与库里一致） */
  const hugeRecording = {
    id: 'rec-huge',
    name: '超大录制',
    pageId: PAGE.id,
    baseUrl: 'https://example.com/login',
    startedAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
    steps: [{ id: 'step-1', index: 0, action: 'click', elementId: 'el-old', note: 'x'.repeat(1536 * 1024) }],
  };

  it('getByText 能查到逐字文案（证伪：文案函数是死代码时这里必红）', async () => {
    localStorage.setItem(EL_WORK_DIR_KEY, 'D:\\pm-el');
    cleanup();
    const calls = install();
    (window as any).electronAPI.wsGet = vi.fn(async (key: string) => ({
      success: true,
      data: key === 'pomPages' ? [PAGE] : key === 'uiRecordings' ? [hugeRecording] : [],
    }));
    const { container } = render(<ElementLibTab addToast={noToast(calls)} ask={noAsk} />);
    await waitFor(() => expect(container.querySelector('[data-el-trial="run"]')).toBeTruthy());

    // 录制列表渲染出来了，且逐字文案挂在那一条里（M12 的「该条右侧」）
    await waitFor(() => expect(container.querySelector('[data-el="page-recordings"]')).toBeTruthy());
    expect(screen.getByText(OVERFLOW_TEXT)).toBeTruthy();
    const row = container.querySelector('[data-el="recording-row"]') as HTMLElement;
    expect(row.textContent).toContain('超大录制');
    expect(row.textContent).toContain('1 步');
    expect(row.textContent).toContain(OVERFLOW_TEXT);
  });

  it('没超上限的录制不显示提示（不许把提示挂到所有行）', async () => {
    localStorage.setItem(EL_WORK_DIR_KEY, 'D:\\pm-el');
    cleanup();
    const calls = install();
    (window as any).electronAPI.wsGet = vi.fn(async (key: string) => ({
      success: true,
      data: key === 'pomPages' ? [PAGE] : key === 'uiRecordings'
        ? [{ ...hugeRecording, id: 'rec-small', name: '小录制', steps: [{ id: 'step-1', index: 0, action: 'click', elementId: 'el-old' }] }]
        : [],
    }));
    const { container } = render(<ElementLibTab addToast={noToast(calls)} ask={noAsk} />);
    await waitFor(() => expect(container.querySelector('[data-el="page-recordings"]')).toBeTruthy());
    expect(container.querySelector('[data-el="recording-overflow"]')).toBeNull();
    expect(screen.queryByText(OVERFLOW_TEXT)).toBeNull();
  });
});

/* ================================================================
   t33 / S-14：账号别名的 PII 提示 + 打码后的可见反馈
   ================================================================ */
describe('t33 / S-14：账号别名「别填 PII」提示与打码反馈', () => {
  it('输入框 placeholder 与正文辅助行都写明「别填邮箱 / 手机号 / 证件号」（不藏 tooltip）', async () => {
    localStorage.setItem(EL_WORK_DIR_KEY, 'D:\\pm-el');
    cleanup();
    const calls = install();
    const { container } = render(<ElementLibTab addToast={noToast(calls)} ask={noAsk} />);
    await waitFor(() => expect(container.querySelector('[data-auth="run"]')).toBeTruthy());

    const input = container.querySelector('#el-auth-alias') as HTMLInputElement;
    expect(input).toBeTruthy();
    // ① placeholder 逐字（用户聚焦前就能看到）
    expect(input.getAttribute('placeholder')).toBe('同站点第二个账号才需要填；别填邮箱 / 手机号 / 证件号');
    // ② 正文辅助行：可见文本里就有，不是 tooltip
    const hint = container.querySelector('[data-auth="alias-pii-hint"]') as HTMLElement;
    expect(hint).toBeTruthy();
    expect(hint.textContent).toContain('别填邮箱 / 手机号 / 证件号');
    // ③ 后果 + 仍不建议填 + 打码只保护存储面
    expect(hint.textContent).toContain('按个人信息处理');
    expect(hint.textContent).toContain('打码存储、不落明文');
    expect(hint.textContent).toContain('仍不建议填');
    expect(hint.textContent).toContain('打码只保护存储面');
    // input 通过 aria-describedby 关联到这条提示（读屏也能拿到）
    expect(input.getAttribute('aria-describedby')).toBe('el-auth-alias-hint');
    expect(hint.id).toBe('el-auth-alias-hint');
  });

  it('后端回 accountAliasRedacted:true → 界面出现「已按个人信息处理，不回显明文」', async () => {
    localStorage.setItem(EL_WORK_DIR_KEY, 'D:\\pm-el');
    cleanup();
    const calls = install();
    (window as any).electronAPI.elAuthCheck = vi.fn(async () => ({
      success: true,
      data: {
        verdict: 'logged-out',
        reason: 'bucket-missing',
        message: '',
        bucket: { hash: 'aaaaaaaaaaaaaaaa', origin: 'https://a.example.com', accountAlias: '', accountAliasRedacted: true },
      },
    }));
    const { container } = render(<ElementLibTab addToast={noToast(calls)} ask={noAsk} />);
    await waitFor(() => expect(container.querySelector('[data-auth="run"]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-auth="run"]') as HTMLButtonElement);
    await waitFor(() => expect(container.querySelector('[data-auth="alias-redacted"]')).toBeTruthy(), WAIT);

    const note = container.querySelector('[data-auth="alias-redacted"]') as HTMLElement;
    expect(note.textContent).toContain('已按个人信息处理，不回显明文');
    expect(note.textContent).toContain('只保留了摘要');
    // 不是「数据丢了」的口吻：明确说别名没落盘 + 建议换个不含 PII 的别名
    expect(note.textContent).toContain('没有落盘');
    expect(note.textContent).toContain('建议下次直接换个不含个人信息的别名');
  });

  it('未打码时不多这一行（正常别名不制造噪音）', async () => {
    localStorage.setItem(EL_WORK_DIR_KEY, 'D:\\pm-el');
    cleanup();
    const calls = install();
    (window as any).electronAPI.elAuthCheck = vi.fn(async () => ({
      success: true,
      data: { verdict: 'logged-out', reason: 'bucket-missing', message: '', bucket: { hash: 'aaaaaaaaaaaaaaaa', accountAlias: '测试账号2' } },
    }));
    const { container } = render(<ElementLibTab addToast={noToast(calls)} ask={noAsk} />);
    await waitFor(() => expect(container.querySelector('[data-auth="run"]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-auth="run"]') as HTMLButtonElement);
    await waitFor(() => expect(container.querySelector('[data-auth="verdict"]')).toBeTruthy(), WAIT);
    expect(container.querySelector('[data-auth="alias-redacted"]')).toBeNull();
  });
});
