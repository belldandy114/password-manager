import React, { useEffect, useRef, useState } from 'react';
import { prefetchPage } from '../pages/loaders';
import {
  IconFileText, IconClipboardCheck,
  IconPencil, IconBug, IconTable, IconJson, IconTool, IconChartBar,
  IconTerminal2, IconApi, IconSettings, IconLock, IconServer, IconPhoto, IconBell, IconFolder,
  IconHome2, IconCode,
} from '@tabler/icons-react';

interface Props {
  currentPage: string;
  onNavigate: (page: string) => void;
  onLock: () => void;
  /** 打开「提醒」面板（超期缺陷 / 不可达环境 / 久未备份） */
  onNotices: () => void;
}

interface NavItem {
  id: string;
  label: string;
  icon: React.ReactNode;
}



/* ---------- 【历史遗留】分组折叠记忆（C14，1.30.1）----------
 * 2026-12-15 侧栏改为分段 tab 后**不再读写**下面这套 localStorage 折叠记忆：
 * 「这一下想看哪组」是会话内的临时选择，不该跨重启保持（与上游 test-tool v0.91 同口径）。
 * 两个函数保留只为万一要回退/迁移旧键，不再被 Sidebar 调用；不删是为了不动其它潜在引用。
 */
const COLLAPSED_KEY = 'pm.sidebar.collapsed';

/** @deprecated 侧栏已改为 tab，此函数不再被调用；键不存在 / JSON 坏 / 非对象一律返回空 */
function readCollapsedGroups(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(COLLAPSED_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    // 只认 === true：历史上手改出来的 "true" 字符串之类一律当展开，宁多显示不少显示
    const out: Record<string, boolean> = {};
    for (const [title, collapsed] of Object.entries(parsed as Record<string, unknown>)) {
      if (collapsed === true) out[title] = true;
    }
    return out;
  } catch {
    return {};
  }
}

/** @deprecated 侧栏已改为 tab，此函数不再被调用 */
function writeCollapsedGroups(next: Record<string, boolean>): void {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next));
  } catch { /* 隐私模式/配额满写不了：本次会话仍然折叠，刷新后回到全部展开 */ }
}

export function Sidebar({ currentPage, onNavigate, onLock, onNotices }: Props) {
  /** 侧栏项是 div：补按钮语义 + Enter/Space，键盘才能切页面 */
  const navKey = (fn: () => void) => (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); }
  };
  // 禅道「我的 Bug」未读数：主进程定时检查到新 Bug 时推过来，进页面即清零
  const [unread, setUnread] = useState(0);
  /**
   * 当前分组 tab（2026-12-15，对齐上游 test-tool v0.91 的分段标签）：
   * 只存组件内存，不写 localStorage / 设置库 —— 这是「这一下想看哪组」，不是配置项。
   * 初值按 currentPage 反推所属分组（切页面时侧栏跟着切到对应组）；
   * 用户手点 / 键盘选过 tab 之后以手点的为准，不再被路由拉着跳。
   */
  const groupOfPage = GROUPS.find(g => g.items.some(item => item.id === currentPage));
  const [picked, setPicked] = useState('');
  // 首页/工作台等入口用 requestNavigate 跳页时 currentPage 会变，但 picked 里残留的手点分组
  // 会把真正的目标分组压住（例如先手点「测试」再在工作台点「去网址管理」，侧栏还停在测试）。
  // 路由落到某个分组页面时以路由为准；手点 tab 浏览（currentPage 不变）仍保留手点选择。
  useEffect(() => {
    const g = GROUPS.find(group => group.items.some(item => item.id === currentPage));
    // 路由切到分组页面 → 跟到该分组；切到工作台/设置等非分组页 → 回到第一分组（默认态）
    setPicked(g ? g.key : '');
  }, [currentPage]);
  const activeKey = picked || groupOfPage?.key || GROUPS[0].key;
  const activeIndex = Math.max(0, GROUPS.findIndex(g => g.key === activeKey));
  const activeGroup = GROUPS[activeIndex];
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  /** tab 键盘操作：←/→（含 Home/End）切换并聚焦；Enter/Space 等同点击。 */
  const onTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = -1;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (index - 1 + GROUPS.length) % GROUPS.length;
    else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (index + 1) % GROUPS.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = GROUPS.length - 1;
    else if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') next = index;
    else return;
    e.preventDefault();
    setPicked(GROUPS[next].key);
    tabRefs.current[next]?.focus();
  };

  useEffect(() => {
    let alive = true;
    (async () => {
      const r = await window.electronAPI.zentaoUnread();
      if (alive && r.success && typeof r.data === 'number') setUnread(r.data);
    })();
    const off = window.electronAPI.onZentaoUnread((n) => setUnread(Number(n) || 0));
    return () => { alive = false; off(); };
  }, []);

  // 打开禅道页就等于「看了」，红点清零
  useEffect(() => {
    if (currentPage !== 'zentao' || unread === 0) return;
    setUnread(0);
    window.electronAPI.zentaoUnreadClear().catch(() => { /* ignore */ });
  }, [currentPage, unread]);

  return (
    <div className="sidebar">
      <div className="sidebar-logo">
        <img src="./图标.png" alt="测试中台" className="sidebar-logo-icon" />
        测试中台
      </div>

      <nav className="sidebar-nav sidebar-nav-groups">
        {/* 工作台：不进任何 tab，独立固定在最上面 —— 它是落地页，
            收进「测试工作」组里切到别的 tab 就点不到了 */}
        <div
          className={`nav-item nav-item-home ${currentPage === 'home' ? 'active' : ''}`}
          role="button"
          tabIndex={0}
          aria-current={currentPage === 'home' ? 'page' : undefined}
          onClick={() => onNavigate('home')}
          onMouseEnter={() => prefetchPage('home')}
          onFocus={() => prefetchPage('home')}
          onKeyDown={navKey(() => onNavigate('home'))}
          title="工作台：缺陷待办 / 环境不可达 / 接口回归 / 备份 / 今日笔记"
        >
          {homeIcon}
          <span>工作台</span>
        </div>
        {/* 分段 tab：4 个分组标题横排，一次只显示一组的入口（工作台独立置顶，不进 tab）。
            类名与上游 test-tool 一致（.nav-tabs/.nav-tab），样式在本项目 99-additions.css。 */}
        <div className="nav-tabs" role="tablist" aria-label="导航分组">
          {GROUPS.map((group, index) => {
            const on = index === activeIndex;
            return (
              <button
                key={group.title}
                ref={el => { tabRefs.current[index] = el; }}
                id={`sidebar-nav-tab-${index}`}
                type="button"
                role="tab"
                aria-selected={on}
                aria-label={group.title}
                aria-controls="sidebar-nav-panel"
                tabIndex={on ? 0 : -1}
                className={`nav-tab${on ? ' active' : ''}`}
                title={group.title}
                onClick={() => setPicked(group.key)}
                onKeyDown={e => onTabKeyDown(e, index)}
              >
                {group.tab}
              </button>
            );
          })}
        </div>
        <div
          id="sidebar-nav-panel"
          role="tabpanel"
          aria-labelledby={`sidebar-nav-tab-${activeIndex}`}
          className="sidebar-tab-panel"
        >
          {/* 所有分组的入口都留在 DOM 里，靠 hidden 互斥（与 test-tool CollectionPage 同口径）：
              tab 视觉上一次只显示一组，但回归脚本 querySelectorAll('.nav-item') 仍能找到
              隐藏组的入口并点击 —— 条件渲染会让「点别组入口」的回归脚本全部扑空。 */}
          {GROUPS.map(group => group.items.map(item => (
            <div
              key={item.id}
              hidden={group.key !== activeGroup.key}
              style={group.key === activeGroup.key ? undefined : { display: 'none' }}
              className={`nav-item ${currentPage === item.id ? 'active' : ''}`}
              role="button"
              tabIndex={group.key === activeGroup.key ? 0 : -1}
              aria-current={currentPage === item.id ? 'page' : undefined}
              onClick={() => onNavigate(item.id)}
              onMouseEnter={() => prefetchPage(item.id)}
              onFocus={() => prefetchPage(item.id)}
              onKeyDown={navKey(() => onNavigate(item.id))}
              title={item.label}
            >
              {item.icon}
              <span>{item.label}</span>
              {item.id === 'zentao' && unread > 0 && (
                <span className="nav-dot" title={`${unread} 个新 Bug 未看`}>
                  {unread > 99 ? '99+' : unread}
                </span>
              )}
            </div>
          )))}
        </div>
      </nav>

      {/* System zone - bottom：2026-12-16 改为横向一排、只显示图标（文字留给读屏/title） */}
      <div className="sidebar-system">
        <div
          className="nav-item system-icon"
          role="button"
          tabIndex={0}
          aria-label="提醒：超期缺陷 / 不可达环境 / 久未备份"
          onClick={onNotices}
          onKeyDown={navKey(onNotices)}
          title="提醒：超期缺陷 / 不可达环境 / 久未备份"
        >
          {bellIcon}
          <span className="sr-only">提醒</span>
          {unread > 0 && <span className="nav-dot">{unread > 99 ? '99+' : unread}</span>}
        </div>
        <div
          className={`nav-item system-icon ${currentPage === 'settings' ? 'active' : ''}`}
          role="button"
          tabIndex={0}
          aria-label="设置"
          aria-current={currentPage === 'settings' ? 'page' : undefined}
          onClick={() => onNavigate('settings')}
          onKeyDown={navKey(() => onNavigate('settings'))}
          title="设置"
        >
          {settingsIcon}
          <span className="sr-only">设置</span>
        </div>
        <div
          className="nav-item system-icon"
          role="button"
          tabIndex={0}
          aria-label="锁定"
          onClick={onLock}
          onKeyDown={navKey(onLock)}
          title="锁定"
        >
          {lockIcon}
          <span className="sr-only">锁定</span>
        </div>
      </div>
    </div>
  );
}

/* ---------- 图标（Tabler，统一 17px / 1.6 描边） ---------- */
const nav = (C: React.ComponentType<{ size?: number; stroke?: number }>) => (
  <C size={17} stroke={1.6} />
);

const pmIcon = nav(IconFileText);
const homeIcon = nav(IconHome2);
const envIcon = nav(IconServer);
const attachIcon = nav(IconPhoto);
const casesIcon = nav(IconFolder);
const checkIcon = nav(IconClipboardCheck);
const noteIcon = nav(IconPencil);
// SQL 片段独立页（1.30.2）：从「笔记与附件」里拆出来，代码图标比文件图标更好认
const sqlIcon = nav(IconCode);
const bugIcon = nav(IconBug);
const dataGenIcon = nav(IconTable);
const jsonIcon = nav(IconJson);
const toolboxIcon = nav(IconTool);
const chartIcon = nav(IconChartBar);
const terminalIcon = nav(IconTerminal2);
const apiIcon = nav(IconApi);
const settingsIcon = nav(IconSettings);
const lockIcon = nav(IconLock);
const bellIcon = nav(IconBell);
/* tab 只显示 2 个字，完整分组名放在 title / aria-label；切换逻辑按稳定 id 走，
   不拿短标签当分组键，后续改文案也不会影响点击联动。 */
const GROUPS: { key: string; title: string; tab: string; items: NavItem[] }[] = [
  {
    key: 'pm',
    title: '网址',
    tab: '网址',
    items: [
      { id: 'passwordManager', label: '网址管理', icon: pmIcon },
      // 2026-12-27：环境矩阵归到「网址」组（原在「测试工作」组）
      { id: 'environments', label: '环境矩阵', icon: envIcon },
    ],
  },
  {
    key: 'test',
    title: '测试工作',
    tab: '测试',
    items: [
      // 1.36.0（B2）：周报页下线（方案 §11.2 的收敛判据：它替不了任何操作、离开也不用重来）。
      // 侧栏「测试工作」组 6 → 5 项；汇总页的「复制周报草稿」接手了原来唯一的产出动作。
      // 1.30.2：SQL 片段从笔记页拆成独立页，放在「笔记与附件」之前
      { id: 'sqlSnippets', label: 'SQL 片段', icon: sqlIcon },
      { id: 'notes', label: '笔记与附件', icon: noteIcon },
      { id: 'cases', label: '用例库', icon: casesIcon },
      { id: 'zentao', label: '缺陷管理', icon: bugIcon },
    ],
  },
  {
    key: 'api',
    // 原来统称「工具」，5 项挤在一起没有共同点：接口调试/压测是「对外发请求」，
    // 代码调试/造数/小工具是「自己手边的辅助」，按这个界拆开。
    title: '接口与压测',
    tab: '接口',
    items: [
      { id: 'apiClient', label: '接口调试', icon: apiIcon },
      { id: 'perfTest', label: '压力测试', icon: chartIcon },
      // 2026-12-27：代码调试从「开发」组挪进「接口」组
      { id: 'codeLab', label: '代码调试', icon: terminalIcon },
    ],
  },
  {
    key: 'dev',
    // 2026-12-27：开发辅助改名为「工具」，测试数据 / 工具箱挪进来；代码工具入口屏蔽
    // （id 保留 `codeGen` 的 loader / render case 做旧路由兼容，侧栏与命令面板不再露出）。
    title: '工具',
    tab: '工具',
    items: [
      { id: 'dataGenerator', label: '测试数据', icon: dataGenIcon },
      { id: 'toolbox', label: '工具箱', icon: toolboxIcon },
    ],
  },
];
