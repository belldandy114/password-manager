// @vitest-environment jsdom
// P2 三项体验（1.30.1）的常驻回归护栏。
// 由来：这三条行为交付时只有一个一次性探针（已删），改样式/改页面时没有任何东西会拦住回归。
// 这里只断言「用户能感知的行为」，不断言内部实现：
//   1) 工作台零数据时首屏只留 1 个空态容器，有 1 条待办时三张面板全部回来；
//   2) 侧栏分组 tab：按路由反推初值、点击/键盘切换、手点优先、不写 localStorage（2026-12-15 替代折叠记忆）；
//   3) 「笔记与附件」主入口恢复上次页签，显式附件入口不被记忆覆盖。
// mock 方式照 pages.smoke.test.tsx：window.electronAPI 整体打桩成「IPC 一律失败」，
// 这正好是「还没解锁 / 还没有数据」时主进程的真实形态，也是空数据路径的入口。
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, waitFor, screen } from '@testing-library/react';

import { Home } from '../Home';
import { Sidebar } from '../../components/Sidebar';
import { NotesAttachments } from '../NotesAttachments';
import { useZentaoStore } from '../../store/zentaoStore';

// 任何 IPC 调用都回 { success: false }：页面必须能在「没数据」时渲染
function stubElectronApi() {
  const failIpc = () => Promise.resolve({ success: false, error: 'stub' });
  // onXxx / offXxx 这类订阅式接口不是 Promise，返回值会被当成退订函数调用
  const unsubscribe = () => () => {};
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({} as Record<string, unknown>, {
    get(_obj, prop: string) {
      if (/^(on|off|once|remove|unsubscribe|subscribe)/i.test(prop)) return unsubscribe;
      return failIpc;
    },
  });
}

beforeAll(() => {
  stubElectronApi();
  // jsdom 没有这几个观察器 / 媒体查询，页面里用到会直接抛
  (window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  });
  class RO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = RO;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  };
});

beforeEach(() => {
  localStorage.clear();
  // 缺陷数据来自 zentaoStore（模块级单例），每个用例先清空，避免互相污染
  useZentaoStore.setState({ bugs: [], fetchedAt: '' });
});
afterEach(() => cleanup());

/* ============================ 1. 工作台空态收敛 ============================ */

describe('P2-1 工作台空态收敛', () => {
  it('零数据：首屏只渲染 1 个 .home-empty，且合并空态的入口都在', async () => {
    const { container } = render(<Home />);
    // 等异步汇总（wsGet / backupList 全部失败）跑完，页面进入稳定零数据态
    await waitFor(() => expect(container.querySelectorAll('.home-panel').length).toBeGreaterThan(0));

    // 核心断言：三张待办面板的空态合并成 1 个容器（改回三张独立空态 → 立刻变 3）
    expect(container.querySelectorAll('.home-empty').length).toBe(1);
    // 合并态存在：三个原始面板标题都不再单独出现
    expect(container.textContent).not.toContain('缺陷待办');
    expect(container.textContent).not.toContain('环境不可达');
    expect(container.textContent).not.toContain('接口回归');
    // 空态没有压掉入口：主行动 + 三个页面跳转 + 整板空时的两个入口
    for (const name of ['去拉取缺陷', '缺陷管理', '环境矩阵', '接口调试', '网址管理', '笔记']) {
      expect(screen.getAllByRole('button', { name }).length, `入口「${name}」不见了`).toBeGreaterThan(0);
    }
  });

  it('有 1 条未关闭缺陷：缺陷待办 / 环境不可达重现，接口回归已隐藏', async () => {
    useZentaoStore.setState({
      bugs: [{
        id: 42, title: '登录偶发 500', status: 'active', severity: '1',
        openedDate: '2026-11-20', assignedTo: 'me',
      }] as never,
      fetchedAt: new Date().toISOString(),
    });

    const { container } = render(<Home />);
    await waitFor(() => expect(container.textContent).toContain('缺陷待办'));

    // 2026-12-30：接口回归 / 最近改动已隐藏，只留缺陷待办与环境不可达
    expect(container.textContent).toContain('缺陷待办');
    expect(container.textContent).toContain('环境不可达');
    expect(container.textContent).not.toContain('接口回归');
    expect(container.textContent).not.toContain('最近改动');
    // 清单行与徽章也是真的渲染出来了，不只是标题
    expect(container.textContent).toContain('登录偶发 500');
    expect(container.textContent).toContain('1 个未关闭');
    // 合并态的入口不再出现（有数据时不该同时存在两套待办 UI）
    expect(screen.queryByRole('button', { name: '去拉取缺陷' })).toBeNull();
  });
});

/* ========================== 2. 侧栏分组 tab =========================== */

describe('P2-2 侧栏分组 tab（2026-12-15 替代折叠记忆）', () => {
  const sidebarProps = { currentPage: 'home', onNavigate: () => {}, onLock: () => {}, onNotices: () => {} };
  const tabs = () => Array.from(document.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
  const selected = () => (tabs().find(t => t.getAttribute('aria-selected') === 'true')?.textContent || '').trim();
  /** 可见入口：hidden 的组仍在 DOM（给回归脚本点），但不算「当前显示」 */
  const visibleItems = () => Array.from(document.querySelectorAll('#sidebar-nav-panel .nav-item'))
    .filter(x => !(x as HTMLElement).hidden && (x as HTMLElement).style.display !== 'none');
  const navLabels = () => visibleItems().map(x => {
    const span = Array.from(x.querySelectorAll(':scope > span')).find(s => !s.classList.contains('nav-dot'));
    return (span?.textContent || '').trim();
  });
  const allLabels = () => Array.from(document.querySelectorAll('#sidebar-nav-panel .nav-item > span:not(.nav-dot)'))
    .map(x => (x.textContent || '').trim());

  it('四个分组是 tablist/tab，工作台独立置顶；一次只显示选中组的入口', () => {
    const { container } = render(<Sidebar {...sidebarProps} />);
    const list = container.querySelector('[role="tablist"]');
    expect(list?.getAttribute('aria-label')).toBe('导航分组');
    expect(tabs().map(t => (t.textContent || '').trim())).toEqual(['网址', '测试', '接口', '工具']);
    expect(tabs().map(t => t.getAttribute('aria-label'))).toEqual(['网址', '测试工作', '接口与压测', '工具']);
    expect(tabs().every(t => t.getAttribute('aria-controls') === 'sidebar-nav-panel')).toBe(true);
    expect(container.querySelector('#sidebar-nav-panel')?.getAttribute('role')).toBe('tabpanel');
    // 工作台不进 tab，任何 tab 下都在
    expect(container.querySelector('.nav-item-home')?.textContent).toContain('工作台');
    // 初值：currentPage=home 不在任何组 → 第一组
    expect(selected()).toBe('网址');
    expect(navLabels()).toEqual(['网址管理', '环境矩阵']);

    fireEvent.click(tabs()[1]); // 测试
    expect(selected()).toBe('测试');
    expect(navLabels()).toEqual(['SQL 片段', '笔记与附件', '用例库', '缺陷管理']);
    expect(navLabels()).not.toContain('网址管理'); // 别的组不显示
    expect(allLabels()).toContain('网址管理'); // 仍留在 DOM（hidden），回归脚本可点
    expect(allLabels()).not.toContain('代码工具'); // 代码工具入口已屏蔽
    // 非当前组入口必须真正隐藏：.nav-item 的 display:flex 会覆盖浏览器默认的 [hidden]
    const hiddenItems = Array.from(document.querySelectorAll('#sidebar-nav-panel .nav-item'))
      .filter(x => (x as HTMLElement).hidden) as HTMLElement[];
    expect(hiddenItems.length).toBeGreaterThan(0);
    expect(hiddenItems.every(x => x.style.display === 'none')).toBe(true);
    expect(container.querySelector('.nav-item-home')?.textContent).toContain('工作台'); // 仍可点
  });

  it('键盘 ←/→/Home/End 与 Enter/Space 都能切换 tab，焦点跟随', () => {
    render(<Sidebar {...sidebarProps} />);
    fireEvent.keyDown(tabs()[0], { key: 'ArrowRight' });
    expect(selected()).toBe('测试');
    expect(document.activeElement).toBe(tabs()[1]);
    fireEvent.keyDown(tabs()[1], { key: 'ArrowLeft' });
    expect(selected()).toBe('网址');
    fireEvent.keyDown(tabs()[0], { key: 'End' });
    expect(selected()).toBe('工具');
    fireEvent.keyDown(tabs()[3], { key: 'Home' });
    expect(selected()).toBe('网址');
    fireEvent.keyDown(tabs()[2], { key: 'Enter' });
    expect(selected()).toBe('接口');
    fireEvent.keyDown(tabs()[3], { key: ' ' });
    expect(selected()).toBe('工具');
  });

  it('初值按 currentPage 反推分组，未手点时随路由切换', () => {
    const { rerender } = render(<Sidebar {...sidebarProps} currentPage="zentao" />);
    expect(selected()).toBe('测试');
    expect(navLabels()).toContain('缺陷管理');
    rerender(<Sidebar {...sidebarProps} currentPage="toolbox" />);
    expect(selected()).toBe('工具'); // 2026-12-27 工具箱移到工具组
    expect(navLabels()).toContain('工具箱');
    rerender(<Sidebar {...sidebarProps} currentPage="environments" />);
    expect(selected()).toBe('网址'); // 环境矩阵在网址组
    rerender(<Sidebar {...sidebarProps} currentPage="codeLab" />);
    expect(selected()).toBe('接口'); // 代码调试在接口组
    rerender(<Sidebar {...sidebarProps} currentPage="settings" />);
    expect(selected()).toBe('网址'); // 不在任何组 → 第一组
  });

  it('底部系统区横向一排、只显示图标（文字仍可被读屏读到）', () => {
    const { container } = render(<Sidebar {...sidebarProps} />);
    const system = container.querySelector('.sidebar-system') as HTMLElement;
    expect(system).toBeTruthy();
    const icons = Array.from(system.querySelectorAll('.system-icon')) as HTMLElement[];
    expect(icons.length).toBe(3);
    expect(icons.every(x => x.getAttribute('aria-label'))).toBe(true);
    expect(icons.map(x => x.querySelector('.sr-only')?.textContent)).toEqual(['提醒', '设置', '锁定']);
    // 视觉上不给文字留位置：文字是 sr-only（视觉隐藏工具类）
    expect(icons.every(x => x.querySelector('span:not(.sr-only):not(.nav-dot)') === null)).toBe(true);
  });

  it('手点 tab 后以手点为准；旧的折叠记忆不再影响也不再被写入', () => {
    localStorage.clear();
    localStorage.setItem('pm.sidebar.collapsed', JSON.stringify({ 测试工作: true }));
    const { rerender } = render(<Sidebar {...sidebarProps} currentPage="codeGen" />);
    expect(selected()).toBe('网址'); // 代码工具已从侧栏屏蔽 → 不在任何组，落第一组
    fireEvent.click(tabs()[1]);
    rerender(<Sidebar {...sidebarProps} currentPage="zentao" />);
    expect(selected()).toBe('测试'); // 手点优先，路由不再拉走
    expect(JSON.parse(localStorage.getItem('pm.sidebar.collapsed') || '{}')).toEqual({ 测试工作: true });
  });

  it('从首页跳转到其他分组页面时，侧栏分组跟着路由切换（不被残留的手点分组压住）', () => {
    const { rerender } = render(<Sidebar {...sidebarProps} currentPage="home" />);
    fireEvent.click(tabs()[1]); // 先手点「测试」浏览
    expect(selected()).toBe('测试');
    rerender(<Sidebar {...sidebarProps} currentPage="passwordManager" />);
    expect(selected()).toBe('网址');
    expect(navLabels()).toEqual(['网址管理', '环境矩阵']);
    rerender(<Sidebar {...sidebarProps} currentPage="cases" />);
    expect(selected()).toBe('测试');
    expect(navLabels()).toContain('用例库');
  });
});

/* ========================= 3. 合并页记住上次页签 ========================== */

describe('P2-3 合并页记住上次页签', () => {
  /** 当前选中的页签文字（`.tab2.is-active` 就是渲染出来的选中态） */
  const activeTab = () => {
    const tab = document.querySelector('.tab2.is-active');
    return tab ? (tab.textContent || '').trim() : '';
  };

  it('主入口（initialScope=notes）恢复上次页签：记忆为附件 → 落附件管理', () => {
    localStorage.setItem('pm.notes.scope', 'attachments');
    const app = render(<NotesAttachments initialScope="notes" />);
    // 「记忆优先于主入口默认页签」—— 这条红了说明记忆被忽略
    expect(activeTab()).toContain('附件管理');
    app.unmount();
  });

  it('显式 initialScope=attachments 不被记忆覆盖：记忆为 notes 也落附件管理', () => {
    localStorage.setItem('pm.notes.scope', 'notes');
    const app = render(<NotesAttachments initialScope="attachments" />);
    // 「显式入口优先于记忆」—— 这条红了说明用户点附件管理却被送去笔记
    expect(activeTab()).toContain('附件管理');
    app.unmount();
  });

  it('完整回路：主入口里切到附件 → 重新挂载（等同刷新/再进）→ 仍落附件管理', () => {
    const first = render(<NotesAttachments initialScope="notes" />);
    fireEvent.click(screen.getByRole('tab', { name: /附件管理/ }));
    first.unmount();

    const again = render(<NotesAttachments initialScope="notes" />);
    expect(activeTab()).toContain('附件管理');
    again.unmount();
  });

  it('页签切换会写入记忆；坏值回落主入口默认的测试笔记', () => {
    const app = render(<NotesAttachments />);
    expect(activeTab()).toBe('测试笔记');
    fireEvent.click(screen.getByRole('tab', { name: /附件管理/ }));
    expect(activeTab()).toContain('附件管理');
    expect(localStorage.getItem('pm.notes.scope')).toBe('attachments');
    app.unmount();

    // 坏值不该把页面顶到空页签
    localStorage.setItem('pm.notes.scope', 'oops');
    const again = render(<NotesAttachments />);
    expect(activeTab()).toBe('测试笔记');
    again.unmount();
  });
});
