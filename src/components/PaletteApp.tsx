import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icons } from './ui';
import { applyTheme, applyAccent, applyDensity, watchSystemTheme } from '../utils/theme';
import { PAGES, TOOLBOX_TOOLS, KIND_LABEL, type Kind } from './CommandPalette';
import { mergeSqlViews, plainNotes } from '../utils/notesMerge';
import { GENERATORS } from '../utils/tdg/catalog';
import {
  detectPaste, PASTE_ACTION, PASTE_KIND_LABEL, convertTimestampText, normalizeUrlForMatch, type PasteIntent,
} from '../utils/pasteIntent';
import { parseQuery, scoreTarget } from '../utils/query';
import {
  matchQuickGenerators, generateQuickValue, normalizeQuickGenAliases, type QuickGenAliasOverrides,
} from '../utils/quickGen';

interface Cmd {
  id: string;
  title: string;
  sub?: string;
  kind: Kind;
  /** 网址条目的 URL：选中后直接交给默认浏览器打开 */
  url?: string;
  /** 粘贴动作要带过去的原文（小窗 → 主窗口） */
  text?: string;
  /** 语法过滤用（tag: / env: / user:），与主面板保持同一套规则 */
  tags?: string[];
  env?: string;
  user?: string;
  /** 测试数据类命令的类型 id（data: 语法用） */
  dataType?: string;
  /** 小窗内本地执行（复制转换结果 / 快速生成），不转发给主窗口 */
  local?: () => void | Promise<void>;
}

/** .palette-root 上下各 26px 的透明留白（给圆角卡片阴影留空间，保证阴影不被窗口边缘裁切） */
const PAD_Y = 52;

/**
 * 上一次拼好的命令列表，连同生成它的数据版本（主进程的 vaultEpoch）。
 * 弹出时只问一个极轻的版本号：没变就直接复用，不用再 Promise.all 取 7 类数据
 * （entries + snippets/notes/accounts/apiRequests/checklists/environments，上限约 1,600 条）。
 * 模块作用域：组件重挂载也不会把它清零。
 *
 * 早期实现是「250ms 内不重复取数」，但那个时间窗会把刚刚保存的条目也挡在缓存外
 * ——存完立刻搜索会搜不到。改成按版本号失效就没有这个漏洞。
 */
let paletteCache: { epoch: number; cmds: Cmd[]; locked: boolean } | null = null;

/**
 * 独立快速搜索窗（Ctrl+空格）：窗口里只有搜索框，输入后才出结果。
 * - 主题不读 zustand（新窗口里可能还没完成异步 rehydrate），直接走 settings:get 与主窗口一致。
 * - 数据每次弹出时通过 IPC 现取（entries:get-all / ws:get），选中后通过 palette:run 交给主进程。
 */
export function PaletteApp() {
  const [q, setQ] = useState('');
  const [idx, setIdx] = useState(0);
  const [locked, setLocked] = useState(false);
  const [cmds, setCmds] = useState<Cmd[]>([]);
  const [quickItem, setQuickItem] = useState<Cmd | null>(null);
  const [notice, setNotice] = useState('');
  const [genAliases, setGenAliases] = useState<QuickGenAliasOverrides>({});
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const unwatchThemeRef = useRef<(() => void) | null>(null);

  /** 把光标放回搜索框：调出小窗、窗口重新激活、再次按快捷键都走这里 */
  const focusSearchInput = useCallback(() => {
    const focus = () => {
      const el = inputRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      try {
        const end = el.value.length;
        el.setSelectionRange(end, end);
      } catch { /* 忽略 */ }
    };
    focus();
    // 刚 show 出来的那一帧布局可能还没完成，下一拍再拉一次焦点
    window.setTimeout(focus, 0);
  }, []);

  const copyText = useCallback(async (text: string) => {
    try {
      const res = await window.electronAPI.clipboardCopy({ text, delay: 30000 });
      if (!res?.success) {
        setNotice('复制失败');
        return;
      }
      // 复制完成即收起小窗，不必再按一次 Esc
      await window.electronAPI.paletteHide();
    } catch {
      setNotice('复制失败');
    }
  }, []);

  // ---- 主题：以主进程的设置为准，每次弹出都重取一次 ----
  const applyPrefs = useCallback(async () => {
    try {
      // 先清掉上次的监听，避免每次弹出都叠一个
      unwatchThemeRef.current?.();
      unwatchThemeRef.current = null;
      const prefs = await window.electronAPI.settingsGet();
      if (!prefs) return;
      applyTheme(prefs.theme);
      applyAccent(prefs.accent);
      applyDensity(prefs.density);
      setGenAliases(normalizeQuickGenAliases(prefs.quickGenAliases));
      if (prefs.theme === 'system') unwatchThemeRef.current = watchSystemTheme(() => applyTheme('system'));
    } catch { /* 拿不到就用默认主题 */ }
  }, []);
  useEffect(() => {
    void applyPrefs();
    return () => { unwatchThemeRef.current?.(); unwatchThemeRef.current = null; };
  }, [applyPrefs]);

  // ---- 数据 ----
  const load = useCallback(async () => {
    try {
      // 先问版本号（一次极轻的 IPC）。拿不到（旧 preload）就退回全量取数。
      let meta: { epoch: number; unlocked: boolean } | null = null;
      try { meta = (await window.electronAPI.paletteEpoch?.()) || null; } catch { meta = null; }

      if (meta && paletteCache && paletteCache.epoch === meta.epoch) {
        // 便于回归脚本断言「这次是命中缓存还是真的重取」：scripts/ui-palette-cache-test.js
        document.documentElement.dataset.paletteLoad = 'cache';
        setLocked(paletteCache.locked);
        setCmds(paletteCache.cmds);
        return;
      }
      // 未解锁就不用取 7 类数据了，直接显示「去解锁」
      if (meta && meta.unlocked === false) {
        paletteCache = { epoch: meta.epoch, cmds: [], locked: true };
        document.documentElement.dataset.paletteLoad = 'locked';
        setLocked(true);
        setCmds([]);
        return;
      }

      const [er, sn, nt, rq, ck, ev, ig, zp, ae, rs, rr] = await Promise.all([
        window.electronAPI.entriesGetAll?.(),
        window.electronAPI.wsGet('snippets'),
        window.electronAPI.wsGet('notes'),
        window.electronAPI.wsGet('apiRequests'),
        window.electronAPI.wsGet('checklists'),
        window.electronAPI.wsGet('environments'),
        // 1.24.7：与主面板对齐，禅道/接口环境/回归集也能在小窗里搜到
        window.electronAPI.wsGet('integrations'),
        window.electronAPI.wsGet('ztPresets'),
        window.electronAPI.wsGet('apiEnvs'),
        window.electronAPI.wsGet('regressionSets'),
        window.electronAPI.wsGet('regressionRuns'),
      ]);
      if (!er || !er.success || !er.data) {
        if (meta) paletteCache = { epoch: meta.epoch, cmds: [], locked: true };
        setLocked(true);
        setCmds([]);
        return;
      }
      setLocked(false);
      /* eslint-disable @typescript-eslint/no-explicit-any */
      const pick = (r: any): any[] => (r && r.success ? r.data || [] : []);
      const vault = er.data as unknown as { entries?: any[] };
      // 注意：CommandPalette 里 `PAGES.push(...PAGES_MORE)`，PAGES 已包含全部页面，
      // 这里只能展开 PAGES，再展开 PAGES_MORE 会重复；末尾统一按 id 去重兜底。
      const list: Cmd[] = [
        ...PAGES.map(p => ({ id: `page:${p.page}`, title: p.label, sub: p.page === 'notes' ? '打开页面 · 笔记 / SQL 片段' : '打开页面', kind: 'page' as Kind })),
        ...TOOLBOX_TOOLS.map(t => ({ id: `toolbox:${t.id}`, title: t.label, sub: `工具箱 · ${t.kw}`, kind: 'action' as Kind })),
        ...GENERATORS.map(d => ({
          id: `data:${d.id}`,
          title: `测试数据 · ${d.label}`,
          sub: `${d.hint} · ${d.kw}`,
          kind: 'data' as Kind,
          dataType: d.id,
        })),
        { id: 'action:new-entry', title: '新建网址', sub: '相当于 Ctrl+N', kind: 'action' },
        { id: 'action:lock', title: '锁定密码库', sub: '立即锁屏', kind: 'action' },
        { id: 'action:zt-refresh', title: '刷新：我的 Bug', sub: '重新拉缺陷管理「我的 Bug」', kind: 'action' },
        // 1.36.0（B2）：`action:weekly-draft` 随周报页下线删除（原 goto 指向已删页面）
        { id: 'action:theme', title: '切换深浅主题', sub: '立即切换界面配色', kind: 'action' },
        ...((vault.entries || []).slice(0, 400).map((e: any) => ({
          id: `entry:${e.id}`,
          title: String(e.name || ''),
          sub: [e.username, e.url].filter(Boolean).join(' · '),
          kind: 'entry' as Kind,
          url: String(e.url || ''),
          tags: Array.isArray(e.tags) ? e.tags.map(String) : [],
          env: String(e.envType || ''),
          user: String(e.username || ''),
        }))),
        // 与主面板同一套合并视图：SQL 片段可能还在旧集合里，也可能已迁进 notes
        ...mergeSqlViews(pick(nt), pick(sn)).slice(0, 200).map((s) => ({
          id: `snippet:${s.id}`, title: s.title || '（无标题片段）', sub: ['SQL 片段 · 测试笔记', s.tags.join(' ')].filter(Boolean).join(' · '), kind: 'snippet' as Kind,
          tags: s.tags,
        })),
        ...plainNotes(pick(nt)).slice(0, 200).map((n: any) => ({
          id: `note:${n.id}`, title: String(n.title || '（无标题笔记）'), sub: '', kind: 'note' as Kind,
        })),
        // 账号挂在条目下：主账号 + 各角色账号都从 entries 派生（不再读独立的 accounts 集合）
        ...((vault.entries || []).flatMap((e: any) => {
          const out: Cmd[] = [];
          if (e.username) {
            out.push({
              id: `account:${e.id}:p`, title: `${e.name || ''} · ${e.username}`, sub: '主账号', kind: 'account' as Kind,
              env: String(e.envType || ''), user: String(e.username),
            });
          }
          (Array.isArray(e.accounts) ? e.accounts : []).forEach((a: any) => {
            out.push({
              id: `account:${e.id}:${a.id}`, title: `${e.name || ''} · ${a.username || ''}`, sub: String(a.role || '角色'), kind: 'account' as Kind,
              env: String(e.envType || ''), user: String(a.username || ''),
            });
          });
          return out;
        })).slice(0, 300),
        ...pick(rq).slice(0, 200).map((r: any) => ({
          id: `request:${r.id}`,
          title: (r.name && r.name !== '未命名') ? String(r.name) : `${r.method || 'GET'} ${String(r.url || '').replace(/^https?:\/\//, '')}`.slice(0, 70),
          sub: `${r.method || 'GET'} ${String(r.url || '').replace(/^https?:\/\//, '').slice(0, 60)}`,
          kind: 'request' as Kind,
        })),
        ...pick(ck).slice(0, 200).map((c: any) => ({
          id: `checklist:${c.id}`, title: String(c.title || '（无标题用例）'), sub: (c.items || []).length ? `${(c.items as any[]).length} 项` : '', kind: 'checklist' as Kind,
        })),
        ...pick(ev).slice(0, 200).map((e: any) => ({
          id: `env:${e.id}`, title: `${e.system || '未命名'} · ${e.env || ''}`.trim(), sub: String(e.url || '').slice(0, 70), kind: 'env' as Kind,
          env: String(e.envType || e.env || ''),
        })),
        ...pick(ig).slice(0, 50).map((z: any) => ({
          id: `integration:${z.id}`, title: String(z.company || z.baseUrl || '禅道配置'),
          sub: ['禅道配置', z.account].filter(Boolean).join(' · '), kind: 'integration' as Kind,
          url: String(z.baseUrl || ''), user: String(z.account || ''),
        })),
        ...pick(zp).slice(0, 100).map((p: any) => ({
          id: `ztpreset:${p.id}`, title: String(p.name || '（未命名筛选）'), sub: '禅道筛选预设', kind: 'ztpreset' as Kind,
        })),
        ...pick(ae).slice(0, 100).map((e: any) => ({
          id: `apienv:${e.id}`, title: String(e.name || '（未命名环境）'), sub: '接口环境 · 变量组', kind: 'apienv' as Kind,
        })),
        ...pick(rs).slice(0, 100).map((r: any) => ({
          id: `regression:${r.id}`, title: String(r.name || '（未命名回归集）'),
          sub: `接口回归集 · ${r.intervalMin ? `每 ${r.intervalMin} 分钟` : '仅手动'}`, kind: 'regression' as Kind,
        })),
        ...pick(rr).slice(0, 60).map((r: any) => {
          const steps = Array.isArray(r.steps) ? r.steps : [];
          return {
            id: `regrun:${r.id}`, title: `回归结果 · ${String(r.setName || '未命名')}`,
            sub: `${steps.filter((s: any) => s && s.ok).length}/${steps.length} 通过`, kind: 'regression' as Kind,
          };
        }),
      ];
      // 按 id 去重：重复 key 会让 React 在结果变化时留下上一屏的残留行
      const seen = new Set<string>();
      const unique = list.filter(c => {
        if (!c.id || seen.has(c.id)) return false;
        seen.add(c.id);
        return true;
      });
      if (meta) paletteCache = { epoch: meta.epoch, cmds: unique, locked: false };
      document.documentElement.dataset.paletteLoad = 'full';
      setCmds(unique);
    } catch {
      setLocked(true);
    }
  }, []);

  /**
   * 窗口高度直接跟随卡片的真实高度。
   * 早期实现用「行数 × 行高 + 固定开销」估算，空态提示、新建按钮换行、
   * 字体行高变化都会算偏，表现为底部内容被裁掉半截。测实际高度就不会错。
   */
  const reportHeight = useCallback(() => {
    const el = cardRef.current;
    if (!el) return;
    const h = Math.ceil(el.getBoundingClientRect().height) + PAD_Y;
    try { void window.electronAPI?.paletteResize?.(h); } catch { /* 忽略 */ }
  }, []);

  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    reportHeight();
    const ro = new ResizeObserver(reportHeight);
    ro.observe(el);
    return () => ro.disconnect();
  }, [reportHeight]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const off = window.electronAPI.onPaletteRefresh?.(() => {
      setQ('');            // 每次弹出都是干净的搜索框，不带上次结果
      setIdx(0);
      setQuickItem(null);
      setNotice('');
      setPasteItems([]);
      setPasteIntent(null);
      focusSearchInput();
      void applyPrefs();   // 主窗口里刚换的主题也要跟上
      void load();
      // 主进程每次弹出都会先把窗口收成最小高度（避免闪一下上次的列表），
      // 所以这里要主动再报一次真实高度；等 React 提交完再量，否则读到的是旧布局。
      requestAnimationFrame(() => reportHeight());
    });
    return () => { try { off?.(); } catch { /* 忽略 */ } };
  }, [applyPrefs, load, reportHeight, focusSearchInput]);

  useEffect(() => { focusSearchInput(); }, [focusSearchInput]);

  // 主进程显式通知（含已显示时再次按快捷键）以及窗口重新激活，都把光标拉回搜索框
  useEffect(() => {
    const off = window.electronAPI.onPaletteFocus?.(() => focusSearchInput());
    const onWindowFocus = () => focusSearchInput();
    window.addEventListener('focus', onWindowFocus);
    return () => {
      try { off?.(); } catch { /* 忽略 */ }
      window.removeEventListener('focus', onWindowFocus);
    };
  }, [focusSearchInput]);

  // 这个窗口的 body 必须是透明的（CSS 里有 html.palette-root 规则）
  useEffect(() => {
    document.documentElement.classList.add('palette-root');
    return () => document.documentElement.classList.remove('palette-root');
  }, []);

  // 小窗隐藏时不会卸载，粘贴动作必须跟着清掉 —— 否则下次弹出还挂着上次那条
  useEffect(() => {
    const onBlur = () => { setPasteItems([]); setPasteIntent(null); setQuickItem(null); setNotice(''); };
    window.addEventListener('blur', onBlur);
    return () => window.removeEventListener('blur', onBlur);
  }, []);

  // 空查询不显示任何菜单项；输入后才出结果
  // 与主面板共用 parseQuery / scoreTarget：tag: / env: / user: / @kind 的语义必须一致，
  // 否则同一个词在两个入口给出不同结果，用户会以为搜索坏了
  const parsed = useMemo(() => parseQuery(q), [q]);

  const filtered = useMemo(() => {
    const key = q.trim();
    if (!key) return [];
    const sorted = cmds
      .map(c => ({ c, s: scoreTarget(c, parsed) }))
      .filter(x => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .map(x => x.c);

    // 每类限量，和主面板一致：搜一个词时不让某一类把屏幕刷满
    const perKind = new Map<string, number>();
    const out: Cmd[] = [];
    for (const c of sorted) {
      if (c.kind === 'page' || c.kind === 'action') { out.push(c); continue; }
      const n = perKind.get(c.kind) || 0;
      const cap = c.kind === 'data' ? Math.max(20, GENERATORS.length) : 4;
      if (n >= cap) continue;
      perKind.set(c.kind, n + 1);
      out.push(c);
    }
    return out.slice(0, 40);
  }, [cmds, q, parsed]);

  /** 粘贴识别出的动作项（小窗里置顶，执行时把原文转发给主窗口） */
  const [pasteItems, setPasteItems] = useState<Cmd[]>([]);
  const [pasteIntent, setPasteIntent] = useState<PasteIntent | null>(null);

  useEffect(() => { setIdx(0); setPasteItems([]); setPasteIntent(null); setQuickItem(null); setNotice(''); }, [q]);

  /** 输入完整名 / 缩写（含设置里的自定义缩写与前缀）时提供的「随机生成一条」入口 */
  const quickCmds = useMemo<Cmd[]>(() => {
    if (locked) return [];
    return matchQuickGenerators(q, genAliases, 4).map(m => ({
      id: `quickgen:${m.meta.id}`,
      kind: 'action' as Kind,
      title: `生成随机${m.meta.label}`,
      sub: m.exact
        ? '测试数据 · 完整名 / 缩写，回车生成一条'
        : `匹配缩写「${m.matched}」· 回车生成一条`,
      local: () => {
        const out = generateQuickValue(m.meta.id);
        if (!out) { setNotice(`生成${m.meta.label}失败`); return; }
        setQuickItem({
          id: `quickgen-result:${out.id}`,
          kind: 'action',
          title: `${out.label}：${out.value}`,
          sub: `点击复制 · ${out.type || '测试数据'}`,
          local: () => copyText(out.value),
        });
        setNotice(`已生成随机${out.label}：${out.value}`);
        setIdx(0);
      },
    }));
  }, [q, locked, genAliases, copyText]);

  /** 粘贴/生成动作 + 搜索结果：动作排最前，回车默认执行第一条 */
  const display = useMemo(
    () => [...(quickItem ? [quickItem] : []), ...pasteItems, ...quickCmds, ...filtered],
    [quickItem, pasteItems, quickCmds, filtered],
  );

  const hasQuery = q.trim() !== '';
  const noMatch = !locked && hasQuery && display.length === 0;

  const run = useCallback((c: Cmd) => {
    if (c.local) {
      void Promise.resolve(c.local());
      return;
    }
    void window.electronAPI.paletteRun({ id: c.id, title: c.title, url: c.url, text: c.text });
    setQ('');
  }, []);

  /** 搜不到时按 Enter：把这个查询词当成网址，去主窗口开「新增网址」并预填 */
  const createFromQuery = useCallback(() => {
    const text = q.trim();
    if (!text) return;
    void window.electronAPI.paletteRun({ id: 'action:new-entry-url', title: text });
    setQ('');
  }, [q]);

  /** 识别结果 → 动作项（小窗只给一条最相关的，空间小） */
  const buildPasteItems = (intent: PasteIntent, text: string): Cmd[] => {
    const sub = `${intent.hint} · ${intent.preview}`.slice(0, 90);
    // 网址：先和网址库比对；有匹配就展示匹配项，没有就提供新增
    if (intent.kind === 'url') {
      const key = normalizeUrlForMatch(text);
      const matches = cmds.filter(c => c.kind === 'entry' && c.url && normalizeUrlForMatch(c.url) === key);
      if (matches.length > 0) {
        return matches.slice(0, 5).map(m => ({
          ...m,
          sub: `已匹配网址 · ${m.sub || m.url || ''}`.slice(0, 110),
        }));
      }
      return [{
        id: 'paste:url',
        kind: 'action',
        title: PASTE_ACTION.url,
        sub: `${intent.hint} · 未在网址库中找到，回车新增`.slice(0, 110),
        text,
      }];
    }
    // 时间戳 / 日期时间：直接展开多种转换结果，点击即复制
    if (intent.kind === 'timestamp' || intent.kind === 'datetime') {
      const conv = convertTimestampText(text);
      if (conv.length > 0) {
        return conv.map((c, i) => ({
          id: `paste:time:${intent.kind}:${i}`,
          kind: 'action' as Kind,
          title: `${c.label}：${c.value}`,
          sub: `点击复制 · ${PASTE_KIND_LABEL[intent.kind]}`,
          local: () => copyText(c.value),
        }));
      }
    }
    // 手机号 / 身份证 / 邮箱 / IP / MAC / UUID / 银行卡：可复制识别值，或去测试数据生成同类型
    const kindToGenerator: Partial<Record<PasteIntent['kind'], string>> = {
      phone: 'phone', idcard: 'idCard', email: 'email', ip: 'ip',
      mac: 'macAddress', uuid: 'uuid', bankcard: 'bankCard',
    };
    const genId = kindToGenerator[intent.kind];
    if (genId && intent.kind !== 'unknown') {
      return [
        {
          id: `paste:copy:${intent.kind}`,
          kind: 'action',
          title: `${PASTE_ACTION[intent.kind]}：${intent.preview}`.slice(0, 100),
          sub: `${intent.hint} · 点击复制`,
          local: () => copyText(text),
        },
        {
          id: `data:${genId}`,
          kind: 'action',
          title: `用测试数据生成${PASTE_KIND_LABEL[intent.kind]}`,
          sub: `${intent.hint} · 打开测试数据页并预选类型`,
        },
      ];
    }
    const table: Record<string, { id: string; label: string }> = {
      url: { id: 'paste:url', label: PASTE_ACTION.url },
      sql: { id: 'paste:sql', label: PASTE_ACTION.sql },
      json: { id: 'paste:json', label: PASTE_ACTION.json },
      log: { id: 'paste:log', label: PASTE_ACTION.log },
      accesslog: { id: 'paste:accesslog', label: PASTE_ACTION.accesslog },
      jwt: { id: 'paste:jwt', label: PASTE_ACTION.jwt },
    };
    const hit = table[intent.kind];
    if (!hit) return [];
    return [{ id: hit.id, kind: 'action', title: hit.label, sub, text }];
  };

  /** 粘贴：识别成功就换成动作项；识别不出来交回默认（文本填进搜索框） */
  const onPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData('text');
    if (!text.trim()) return;
    const intent = detectPaste(text);
    if (intent.kind === 'unknown') return;
    e.preventDefault();
    setPasteIntent(intent);
    setPasteItems(buildPasteItems(intent, text));
    setIdx(0);
  };

  const onKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); void window.electronAPI.paletteHide(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); setIdx(i => Math.min(display.length - 1, i + 1)); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); setIdx(i => Math.max(0, i - 1)); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      const c = display[idx];
      if (c) run(c);
      else if (locked) void window.electronAPI.paletteUnlock();
      else createFromQuery();
    }
  }, [display, idx, run, locked, createFromQuery]);

  // 滚动到选中项
  useEffect(() => {
    const el = listRef.current?.querySelector('.cmdk-item.is-active');
    el?.scrollIntoView({ block: 'nearest' });
  }, [idx, display]);

  const hasBody = locked || hasQuery || pasteItems.length > 0;   // 有列表/提示区时才出现分隔线与底部提示

  return (
    <div className="palette-root">
      <div
        ref={cardRef}
        className={`cmdk${hasBody ? ' has-results' : ' is-compact'}`}
        role="dialog"
        aria-label="快速搜索"
      >
        <div className="cmdk-search">
          <span className="cmdk-search-ico"><Icons.search size={16} /></span>
          <input
            ref={inputRef}
            value={q}
            onChange={e => setQ(e.target.value)}
            onPaste={onPaste}
            onKeyDown={onKeyDown}
            placeholder="搜索页面、网址、片段、笔记…"
            spellCheck={false}
            autoComplete="off" aria-label="搜索页面、网址、片段、笔记" />
          <kbd>Esc</kbd>
        </div>
        {/* 空查询时只有搜索框本身，不渲染任何菜单项 */}
        {locked ? (
          <div className="cmdk-list" ref={listRef}>
            <div className="cmdk-empty">
              密码库还没解锁，先回主窗口解锁
              <div style={{ marginTop: 10 }}>
                <button className="btn btn-primary btn-sm" onClick={() => void window.electronAPI.paletteUnlock()}>
                  去解锁
                </button>
              </div>
            </div>
          </div>
        ) : (hasQuery || pasteItems.length > 0) ? (
          <>
            {pasteIntent && (
              <div className="cmdk-syntax cmdk-paste">
                <span>已识别为 {PASTE_KIND_LABEL[pasteIntent.kind]}</span>
                <b>{pasteIntent.lines > 1 ? `${pasteIntent.lines} 行` : `${pasteIntent.chars} 字`}</b>
              </div>
            )}
            {notice && (
              <div className="cmdk-syntax cmdk-paste cmdk-notice">
                <span>{notice}</span>
              </div>
            )}
            {/* 语法提示跟主面板同一套：小窗以前只能按标题包含匹配，tag:/env: 写了没反应 */}
            {parsed.syntax && (
              <div className="cmdk-syntax">
                <span>语法生效</span>
                {parsed.kinds.map(k => <b key={k}>@{k}</b>)}
                {parsed.tags.map(t => <b key={`t${t}`}>tag:{t}</b>)}
                {parsed.envs.map(t => <b key={`e${t}`}>env:{t}</b>)}
                {parsed.name && <b>name:{parsed.name}</b>}
                {parsed.url && <b>url:{parsed.url}</b>}
                {parsed.user && <b>user:{parsed.user}</b>}
              </div>
            )}
            <div className="cmdk-list" ref={listRef}>
              {noMatch ? (
                <div className="cmdk-empty">
                  <div>没有匹配项</div>
                  <button
                    type="button"
                    className="cmdk-create"
                    onClick={createFromQuery}
                    title="回车亦可"
                  >
                    <Icons.plus size={13} />
                    <span className="cmdk-create-text">
                      新建「{q.trim().length > 40 ? `${q.trim().slice(0, 40)}…` : q.trim()}」
                    </span>
                  </button>
                </div>
              ) : display.map((c, i) => (
                <div
                  key={c.id}
                  className={`cmdk-item${i === idx ? ' is-active' : ''}`}
                  onMouseEnter={() => setIdx(i)}
                  onClick={() => run(c)}
                >
                  <span className="cmdk-kind">{KIND_LABEL[c.kind]}</span>
                  <span className="cmdk-title">{c.title}</span>
                  {c.sub && <span className="cmdk-sub">{c.sub}</span>}
                </div>
              ))}
            </div>
            <div className="cmdk-foot">
              <span>{noMatch ? 'Enter 新建网址 · Esc 关闭' : '↑↓ 选择 · Enter 执行 · Esc 关闭'}</span>
              <span>{noMatch ? '未收录' : `${display.length} 项`}</span>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
