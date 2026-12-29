import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../store/useStore';
import { Icons } from './ui';
import { applyTheme } from '../utils/theme';
import { guessUrlFromInput } from '../utils/urlInput';
import { entryUseScore, pageUseScore } from '../utils/recent';
import { parseQuery, scoreTarget } from '../utils/query';
import { mergeSqlViews, plainNotes } from '../utils/notesMerge';
import { GENERATORS } from '../utils/tdg/catalog';
import type { GeneratorId } from '../utils/tdg/types';
import {
  detectPaste, PASTE_ACTION, PASTE_KIND_LABEL, convertTimestampText, normalizeUrlForMatch, type PasteIntent,
} from '../utils/pasteIntent';
import { openUrlInDefaultBrowser } from '../utils/openUrl';

export type Kind = 'page' | 'action' | 'entry' | 'snippet' | 'note' | 'account' | 'request' | 'checklist' | 'env' | 'history' | 'code' | 'data'
  | 'integration' | 'ztpreset' | 'apienv' | 'regression';

interface Cmd {
  id: string;
  title: string;
  sub?: string;
  kind: Kind;
  run: () => void;
  /** 执行后不关闭面板（「当作搜索词」这类原地动作） */
  keepOpen?: boolean;
  /** 页面类命令的目标页（用于按常用度排序） */
  page?: string;
  /** 条目类命令的目标条目 id（同上） */
  entryId?: string;
  /** 语法过滤用的附加字段 */
  tags?: string[];
  env?: string;
  url?: string;
  user?: string;
  /** 测试数据类命令的类型 id */
  dataType?: string;
}

export const KIND_LABEL: Record<Kind, string> = {
  page: '页面', action: '操作', entry: '网址', snippet: '片段', note: '笔记', account: '账号',
  request: '请求', checklist: '用例', env: '环境', history: '历史', code: '代码', data: '测试数据',
  integration: '禅道', ztpreset: '筛选', apienv: '接口环境', regression: '回归',
};

export const PAGES: { page: string; label: string }[] = [
  { page: 'home', label: '工作台' },
  { page: 'passwordManager', label: '网址管理' },
  // 1.36.0（B2）：「周报」页下线，命令面板不再登记（§实现契约 R6：P ⊆ A 且 P ⊆ L）
  { page: 'notes', label: '测试笔记' },
  // 1.30.2：SQL 片段拆成独立页，命令面板也要能直接搜到
  { page: 'sqlSnippets', label: 'SQL 片段' },
  { page: 'zentao', label: '缺陷管理' },
  { page: 'dataGenerator', label: '测试数据' },
  { page: 'toolbox', label: '工具箱' },
];

// 工具箱里的每个工具都能被搜到（Ctrl+K → 输入 base64 / jwt / 二维码…）
export const TOOLBOX_TOOLS: Array<{ id: string; label: string; kw: string }> = [
  { id: 'timestamp', label: '时间戳换算', kw: 'timestamp unix 日期' },
  { id: 'timeline', label: '时间轴 / 耗时', kw: '耗时 间隔 时间轴' },
  { id: 'timezone', label: '时区换算', kw: 'timezone utc' },
  { id: 'cron', label: 'Cron 解析', kw: 'crontab 定时 表达式' },
  { id: 'encode', label: '编码转换', kw: 'base64 url html hex gbk unicode' },
  { id: 'hash', label: '哈希 / HMAC', kw: 'md5 sha hmac 摘要 文件校验' },
  { id: 'sign', label: '签名计算', kw: 'sign 签名 md5 secret' },
  { id: 'jwt', label: 'JWT 生成', kw: 'jwt token hs256' },
  { id: 'aes', label: 'AES 加解密', kw: 'aes gcm 加密' },
  { id: 'regex', label: '正则测试', kw: 'regexp 正则' },
  { id: 'regexExtract', label: '正则提取', kw: 'regex 提取' },
  { id: 'diff', label: '文本对比', kw: 'diff 对比' },
  { id: 'jsonRepair', label: 'JSON 转化 / 提取', kw: 'json 格式化 修复 路径' },
  { id: 'jsonDiff', label: 'JSON 结构对比', kw: 'json diff 对比' },
  { id: 'yaml', label: 'YAML ↔ JSON', kw: 'yaml 配置' },
  { id: 'urlParams', label: 'URL 参数拆解', kw: 'url query 参数' },
  { id: 'sql', label: 'SQL 参数化', kw: 'sql 占位 参数' },
  { id: 'idGen', label: 'ID / 流水号', kw: 'uuid 订单号 雪花 traceid' },
  { id: 'validate', label: '数据校验', kw: '身份证 银行卡 手机号 校验' },
  { id: 'media', label: '图片 / 二维码', kw: 'qrcode 二维码 base64 图片' },
  { id: 'redact', label: '脱敏 / 还原', kw: '脱敏 打码 隐私 手机号 身份证 银行卡 邮箱 ip' },
];

export const PAGES_MORE: { page: string; label: string }[] = [
  { page: 'environments', label: '环境矩阵' },
  { page: 'attachments', label: '附件管理' },
  { page: 'cases', label: '用例库' },
  { page: 'apiClient', label: '接口调试' },
  { page: 'perfTest', label: '压力测试' },
  { page: 'codeLab', label: '代码调试' },
  // 1.33.0：开发辅助新页。不登记的话命令面板搜不到新页面，会被当成「页面没做」。
  // 1.36.0：结果中心（B1）与资产台账（B4）已下线，这两条一并摘除。
  // 2026-12-27：代码工具入口已屏蔽（侧栏同步移除）；`codeGen` / `codeAudit` 的 loader 与
  // render case 仅保留做旧路由兼容，命令面板不再露出。
  { page: 'settings', label: '设置' },
];
PAGES.push(...PAGES_MORE);

/**
 * 全局命令面板（Ctrl+K）：一处搜页面 / 网址 / 片段 / 笔记 / 账号。
 * 只在打开时读一次扩展数据，避免常驻内存。
 */
export function CommandPalette({
  open, onClose, onNavigate, onLock,
}: {
  open: boolean;
  onClose: () => void;
  onNavigate: (page: string) => void;
  onLock: () => void;
}) {
  const entries = useStore(s => s.entries);
  const openToolboxTool = useStore(s => s.openToolboxTool);
  const setSearchQuery = useStore(s => s.setSearchQuery);
  const setPmSubPage = useStore(s => s.setPmSubPage);
  const signalNewEntry = useStore(s => s.signalNewEntry);
  const signalCmd = useStore(s => s.signalCmd);
  const seedApiBodyText = useStore(s => s.seedApiBodyText);
  const seedSnippet = useStore(s => s.seedSnippet);
  const seedDataGenerator = useStore(s => s.seedDataGenerator);
  const settings = useStore(s => s.settings);
  const updateSettings = useStore(s => s.updateSettings);

  const [q, setQ] = useState('');
  const [idx, setIdx] = useState(0);
  /** 粘贴识别出的动作项：置顶显示，回车默认执行第一条 */
  const [pasteItems, setPasteItems] = useState<Cmd[]>([]);
  const [pasteIntent, setPasteIntent] = useState<PasteIntent | null>(null);
  const [extra, setExtra] = useState<{
    snippets: any[]; notes: any[];
    apiRequests: any[]; environments: any[];
    apiHistory: any[]; codeSnippets: any[];
    integrations: any[]; ztPresets: any[]; apiEnvs: any[];
    regressionSets: any[]; regressionRuns: any[]; caseFiles: any[];
  }>({
    snippets: [], notes: [], apiRequests: [], environments: [],
    apiHistory: [], codeSnippets: [], integrations: [], ztPresets: [], apiEnvs: [],
    regressionSets: [], regressionRuns: [], caseFiles: [],
  });
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQ('');
    setIdx(0);
    setTimeout(() => inputRef.current?.focus(), 30);
    (async () => {
      const [sn, nt, rq, ev, hs, cs, ig, zp, ae, rs, rr, cf] = await Promise.all([
        window.electronAPI.wsGet('snippets'),
        window.electronAPI.wsGet('notes'),
        window.electronAPI.wsGet('apiRequests'),
        window.electronAPI.wsGet('environments'),
        window.electronAPI.wsGet('apiHistory'),
        window.electronAPI.wsGet('codeSnippets'),
        // 1.24.7：补齐库里剩下的集合（以前只搜 7 类，环境矩阵/禅道/回归集都搜不到）
        window.electronAPI.wsGet('integrations'),
        window.electronAPI.wsGet('ztPresets'),
        window.electronAPI.wsGet('apiEnvs'),
        window.electronAPI.wsGet('regressionSets'),
        window.electronAPI.wsGet('regressionRuns'),
        // 1.26.4：用例库文件（xmind/csv/…）也进搜索；空查询返回前 300 个
        window.electronAPI.casesSearch
          ? window.electronAPI.casesSearch('', 300)
          : Promise.resolve({ success: true, data: { hits: [] } }),
      ]);
      const pick = (r: any) => (r && r.success ? r.data || [] : []);
      const allNotes = pick(nt);
      // SQL 片段已并入笔记，但旧集合保留作兜底：两处合成一份不重复的片段列表，
      // 普通笔记只取非 SQL 的，避免同一条内容在搜索里出现两遍。
      //
      // codeSnippets 同理但更严：它是「代码调试片段」与「断言库自定义片段」（kind='assert'）共用的集合，
      // 命令面板只该列出前者 —— 断言片段的入口在断言库工具里（会跳 codeLab 载入编辑器，语义不对）。
      setExtra({
        snippets: mergeSqlViews(allNotes, pick(sn)),
        notes: plainNotes(allNotes),
        apiRequests: pick(rq),
        environments: pick(ev),
        apiHistory: pick(hs),
        codeSnippets: pick(cs).filter((s: { kind?: unknown }) => s?.kind !== 'assert'),
        integrations: pick(ig),
        ztPresets: pick(zp),
        apiEnvs: pick(ae),
        regressionSets: pick(rs),
        regressionRuns: pick(rr),
        caseFiles: ((cf as any)?.success && (cf as any)?.data?.hits) || [],
      });
    })();
  }, [open]);

  const cmds = useMemo<Cmd[]>(() => {
    const base: Cmd[] = [
      ...PAGES.map(p => ({
        id: `page:${p.page}`,
        title: p.label,
        sub: p.page === 'notes' ? '打开页面 · 笔记与附件'
          : p.page === 'sqlSnippets' ? '打开页面 · SQL 片段'
            : '打开页面',
        kind: 'page' as Kind,
        page: p.page,
        run: () => onNavigate(p.page),
      })),
      // 工具箱里的具体工具：搜「base64 / jwt / 二维码」直接落到那个工具
      ...TOOLBOX_TOOLS.map((t) => ({
        id: `toolbox:${t.id}`,
        title: t.label,
        sub: `工具箱 · ${t.kw}`,
        kind: 'action' as Kind,
        run: () => { openToolboxTool(t.id); onNavigate('toolbox'); },
      })),
      {
        id: 'action:new-entry',
        title: '新建网址',
        sub: '相当于 Ctrl+N',
        kind: 'action',
        run: () => { onNavigate('passwordManager'); setPmSubPage('dashboard'); signalNewEntry(); },
      },
      { id: 'action:lock', title: '锁定密码库', sub: '立即锁屏', kind: 'action', run: onLock },
      {
        id: 'action:zt-refresh',
        title: '刷新：我的 Bug',
        sub: '重新拉缺陷管理「我的 Bug」',
        kind: 'action',
        run: () => { onNavigate('zentao'); signalCmd('zentao:refresh-mine'); },
      },
      {
        id: 'action:theme',
        title: settings.theme === 'dark' ? '切换到浅色主题' : '切换到深色主题',
        sub: '立即切换界面配色',
        kind: 'action',
        run: () => {
          const next = settings.theme === 'dark' ? 'light' : 'dark';
          applyTheme(next);
          updateSettings({ theme: next });
          window.electronAPI.settingsSave({ theme: next });
        },
      },
      { id: 'action:zentao', title: '缺陷管理：我的 Bug', sub: '打开缺陷管理页', kind: 'action', run: () => onNavigate('zentao') },
      { id: 'action:api', title: '发一个接口请求', sub: '打开接口调试', kind: 'action', run: () => onNavigate('apiClient') },
    ];

    const fromEntries: Cmd[] = entries.slice(0, 400).map(e => ({
      id: `entry:${e.id}`,
      title: e.name,
      sub: [e.username, e.url].filter(Boolean).join(' · '),
      kind: 'entry' as Kind,
      entryId: e.id,
      tags: e.tags,
      env: e.envType,
      url: e.url,
      user: e.username,
      run: () => {
        onNavigate('passwordManager');
        setPmSubPage('dashboard');
        setSearchQuery(e.name);
      },
    }));

    const fromSnippets: Cmd[] = extra.snippets.slice(0, 200).map((s: any) => ({
      id: `snippet:${s.id}`,
      title: s.title || '（无标题片段）',
      // 1.30.2：SQL 片段有自己的页面了，别再落到笔记页（那边已经过滤掉 sql，点进去是空的）
      sub: ['SQL 片段', (s.tags || []).join(' ')].filter(Boolean).join(' · '),
      kind: 'snippet' as Kind,
      tags: s.tags,
      run: () => onNavigate('sqlSnippets'),
    }));

    const fromNotes: Cmd[] = extra.notes.slice(0, 200).map((n: any) => ({
      id: `note:${n.id}`,
      title: n.title || '（无标题笔记）',
      sub: '',
      kind: 'note' as Kind,
      run: () => onNavigate('notes'),
    }));

    const fromAccounts: Cmd[] = entries.flatMap((e) => {
      const list: Cmd[] = [];
      if (e.username) {
        list.push({
          id: `account:${e.id}:p`,
          title: `${e.name} · ${e.username}`,
          sub: '主账号',
          kind: 'account' as Kind,
          env: e.envType,
          user: e.username,
          run: () => {
            onNavigate('passwordManager');
            setPmSubPage('dashboard');
            setSearchQuery(e.name);
          },
        });
      }
      (e.accounts || []).forEach((a) => {
        list.push({
          id: `account:${e.id}:${a.id}`,
          title: `${e.name} · ${a.username}`,
          sub: a.role || '角色',
          kind: 'account' as Kind,
          env: e.envType,
          user: a.username,
          run: () => {
            onNavigate('passwordManager');
            setPmSubPage('dashboard');
            setSearchQuery(e.name);
          },
        });
      });
      return list;
    }).slice(0, 300);

    const fromRequests: Cmd[] = extra.apiRequests.slice(0, 200).map((r: any) => ({
      id: `request:${r.id}`,
      title: (r.name && r.name !== '未命名') ? r.name : `${r.method || 'GET'} ${String(r.url || '').replace(/^https?:\/\//, '')}`.slice(0, 70),
      sub: `${r.method || 'GET'} ${String(r.url || '').replace(/^https?:\/\//, '').slice(0, 60)}`,
      kind: 'request' as Kind,
      url: r.url,
      // 深链：跳接口调试并把这条请求填进编辑器
      run: () => { onNavigate('apiClient'); signalCmd(`api:open:${r.id}`); },
    }));


    const fromEnvs: Cmd[] = extra.environments.slice(0, 200).map((e: any) => ({
      id: `env:${e.id}`,
      title: `${e.system || '未命名'} · ${e.env || ''}`.trim(),
      sub: String(e.url || '').slice(0, 70),
      kind: 'env' as Kind,
      env: e.env,
      url: e.url,
      run: () => onNavigate('environments'),
    }));

    // 接口调试的历史记录：上周调过的接口，现在也能搜到（只保留最近 200 条）
    const fromHistory: Cmd[] = extra.apiHistory.slice(0, 200).map((h: any) => ({
      id: `history:${h.id}`,
      title: (h.name && h.name !== '未命名') ? h.name : `${h.method || 'GET'} ${String(h.url || '').replace(/^https?:\/\//, '')}`.slice(0, 70),
      sub: `${h.method || 'GET'} ${String(h.url || '').replace(/^https?:\/\//, '').slice(0, 56)} · ${h.status || 0}`,
      kind: 'history' as Kind,
      url: h.url,
      run: () => { onNavigate('apiClient'); signalCmd(`api:history:${h.id}`); },
    }));

    // 代码调试的片段库
    const fromCode: Cmd[] = extra.codeSnippets.slice(0, 200).map((s: any) => ({
      id: `code:${s.id}`,
      title: s.name || '（无标题片段）',
      sub: String(s.lang || '').toUpperCase(),
      kind: 'code' as Kind,
      run: () => { onNavigate('codeLab'); signalCmd(`code:open:${s.id}`); },
    }));

    // 禅道配置（多套实例）：公司 / 地址 / 账号都能搜
    const fromIntegrations: Cmd[] = extra.integrations.slice(0, 50).map((z: any) => ({
      id: `integration:${z.id}`,
      title: z.company || z.baseUrl || '禅道配置',
      sub: ['禅道配置', z.account, z.baseUrl].filter(Boolean).join(' · '),
      kind: 'integration' as Kind,
      url: z.baseUrl,
      user: z.account,
      run: () => onNavigate('zentao'),
    }));

    const fromZtPresets: Cmd[] = extra.ztPresets.slice(0, 100).map((p: any) => ({
      id: `ztpreset:${p.id}`,
      title: p.name || '（未命名筛选）',
      sub: ['禅道筛选预设', p.project].filter(Boolean).join(' · '),
      kind: 'ztpreset' as Kind,
      run: () => onNavigate('zentao'),
    }));

    const fromApiEnvs: Cmd[] = extra.apiEnvs.slice(0, 100).map((e: any) => ({
      id: `apienv:${e.id}`,
      title: e.name || '（未命名环境）',
      sub: '接口环境 · 变量组',
      kind: 'apienv' as Kind,
      run: () => onNavigate('apiClient'),
    }));

    // 接口回归：回归集与最近几次运行结果都能搜到
    const fromRegressions: Cmd[] = [
      ...extra.regressionSets.slice(0, 100).map((r: any) => ({
        id: `regression:${r.id}`,
        title: r.name || '（未命名回归集）',
        sub: `接口回归集 · ${r.intervalMin ? `每 ${r.intervalMin} 分钟` : '仅手动'}`,
        kind: 'regression' as Kind,
        run: () => onNavigate('apiClient'),
      })),
      ...extra.regressionRuns.slice(0, 60).map((r: any) => {
        const steps = Array.isArray(r.steps) ? r.steps : [];
        const pass = steps.filter((s: any) => s && s.ok).length;
        return {
          id: `regrun:${r.id}`,
          title: `回归结果 · ${r.setName || '未命名'}`,
          sub: `${pass}/${steps.length} 通过 · ${r.at ? new Date(r.at).toLocaleString() : ''}`,
          kind: 'regression' as Kind,
          run: () => onNavigate('apiClient'),
        };
      }),
    ];

    // 测试数据里的每一种数据类型都能单独搜到：回车直接跳过去并预选好类型
    const fromData: Cmd[] = GENERATORS.map(d => ({
      id: `data:${d.id}`,
      title: `测试数据 · ${d.label}`,
      sub: `${d.hint} · ${d.kw}`,
      kind: 'data' as Kind,
      dataType: d.id,
      run: () => { seedDataGenerator(d.id); onNavigate('dataGenerator'); },
    }));

      // 用例库文件：点一下 = 跳到用例库并直接打开预览
    const fromCases: Cmd[] = extra.caseFiles.slice(0, 300).map((f: any) => ({
      id: `case:${f.rel}`,
      title: f.name || '（未命名文件）',
      sub: `用例库 · ${f.dir || '根目录'}`,
      kind: 'checklist' as Kind,
      run: () => {
        useStore.getState().openCase(f.rel);
        onNavigate('cases');
      },
    }));

    return [
      ...base, ...fromEntries, ...fromSnippets, ...fromNotes, ...fromAccounts,
    ...fromRequests, ...fromEnvs, ...fromHistory, ...fromCode, ...fromCases,
      ...fromData, ...fromIntegrations, ...fromZtPresets, ...fromApiEnvs, ...fromRegressions,
    ];
  }, [entries, extra, onNavigate, onLock, setSearchQuery, setPmSubPage, signalNewEntry, signalCmd, seedDataGenerator, settings.theme, updateSettings]);

  const parsed = useMemo(() => parseQuery(q), [q]);

  const filtered = useMemo(() => {
    const key = q.trim().toLowerCase();
    if (!key) {
      // 没输入时只列页面与操作，按「用得多 + 用得近」排序：
      // 12 个页面 + 一堆操作平铺时，最上面那几条永远看不到常用的那个。
      return cmds
        .filter(c => c.kind === 'page' || c.kind === 'action')
        .map(c => ({ c, s: c.kind === 'page' ? pageUseScore(c.page || '') : 0 }))
        .sort((a, b) => b.s - a.s)
        .map(x => x.c)
        .slice(0, 12);
    }
    // 有关键词：先过语法（tag:/env:/name:/url:/user:/@kind），再按
    // 「命中字段 + 常用度」排序 —— 同一个词命中多条时先给最近用过的
    const sorted = cmds
      .map(c => {
        const s = scoreTarget(c, parsed);
        return { c, s: s < 0 ? -1 : s + (c.kind === 'entry' ? entryUseScore(c.entryId || '') : 0) };
      })
      .filter(x => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .map(x => x.c);

    // 每类限量：搜一个词命中几十条网址时，屏幕会被同一类结果刷满，
    // 其他类型（笔记/片段/请求）被挤到看不见。页面与操作不参与限量（本来就不多）。
    const perKind = new Map<string, number>();
    const limited: Cmd[] = [];
    for (const c of sorted) {
      if (c.kind === 'page' || c.kind === 'action') { limited.push(c); continue; }
      const n = perKind.get(c.kind) || 0;
      // 测试数据每类都要能一次列全；其它类仍限 4 条防刷屏
      const cap = c.kind === 'data' ? Math.max(20, GENERATORS.length) : 4;
      if (n >= cap) continue;
      perKind.set(c.kind, n + 1);
      limited.push(c);
    }
    return limited.slice(0, 40);
  }, [cmds, q, parsed]);

  /** 显示列表 = 粘贴动作 + 搜索结果（动作排最前，回车默认执行第一条） */
  const display = useMemo(() => [...pasteItems, ...filtered], [pasteItems, filtered]);

  useEffect(() => { setIdx(0); setPasteItems([]); setPasteIntent(null); }, [q]);

  // 焦点不在输入框（点过列表）时 Esc 也要能关
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // 每次打开都从干净状态开始：粘贴动作属于「这一次」的操作，
  // 关闭再打开还挂在上次那批会让人以为识别错了。
  useEffect(() => {
    if (open) {
      setPasteItems([]);
      setPasteIntent(null);
    }
  }, [open]);

  if (!open) return null;

  const runAt = (i: number) => {
    const c = display[i];
    if (!c) return;
    if (!c.keepOpen) onClose();
    setTimeout(() => c.run(), 0);
  };

  /** 搜不到时按 Enter：把查询词当网址，直接开「新增网址」并预填 */
  const createFromQuery = () => {
    const text = q.trim();
    if (!text) return;
    onClose();
    setTimeout(() => {
      onNavigate('passwordManager');
      setPmSubPage('dashboard');
      const guess = guessUrlFromInput(text);
      signalNewEntry(guess ? { url: guess.url, name: guess.name } : { name: text });
    }, 0);
  };

  /** 把粘贴识别结果翻成可执行的动作项 */
  const buildPasteItems = (intent: PasteIntent, text: string): Cmd[] => {
    const sub = `${intent.hint} · ${intent.preview}`;
    const items: Cmd[] = [];
    const copy = (value: string) => { void window.electronAPI.clipboardCopy({ text: value, delay: 30000 }); };
    if (intent.kind === 'url') {
      const key = normalizeUrlForMatch(text);
      const matches = entries.filter(e => e.url && normalizeUrlForMatch(e.url) === key);
      if (matches.length > 0) {
        for (const e of matches.slice(0, 5)) {
          items.push({
            id: `paste:url-match:${e.id}`,
            kind: 'entry',
            title: e.name,
            sub: `已匹配网址 · ${e.url}`,
            run: () => {
              onNavigate('passwordManager');
              setPmSubPage('dashboard');
              setSearchQuery(e.name);
            },
          });
        }
        return items;
      }
      items.push({
        id: 'paste:url-save', kind: 'action', title: PASTE_ACTION.url, sub,
        run: () => {
          const guess = guessUrlFromInput(text);
          onNavigate('passwordManager');
          setPmSubPage('dashboard');
          signalNewEntry(guess ? { url: guess.url, name: guess.name } : { url: text, name: text });
        },
      });
      items.push({
        id: 'paste:url-open', kind: 'action', title: '用浏览器打开这个地址', sub,
        run: () => { void openUrlInDefaultBrowser(text); },
      });
    } else if (intent.kind === 'timestamp' || intent.kind === 'datetime') {
      for (const [i, c] of convertTimestampText(text).entries()) {
        items.push({
          id: `paste:time:${i}`, kind: 'action', keepOpen: true,
          title: `${c.label}：${c.value}`, sub: `点击复制 · ${PASTE_KIND_LABEL[intent.kind]}`,
          run: () => copy(c.value),
        });
      }
    } else if (intent.kind !== 'unknown' && ['phone', 'idcard', 'email', 'ip', 'mac', 'uuid', 'bankcard'].includes(intent.kind)) {
      const genMap: Record<string, string> = {
        phone: 'phone', idcard: 'idCard', email: 'email', ip: 'ip',
        mac: 'macAddress', uuid: 'uuid', bankcard: 'bankCard',
      };
      items.push({
        id: `paste:copy:${intent.kind}`, kind: 'action', keepOpen: true,
        title: `${PASTE_ACTION[intent.kind]}：${intent.preview}`, sub: `${intent.hint} · 点击复制`,
        run: () => copy(text),
      });
      const genId = genMap[intent.kind];
      if (genId) {
        items.push({
          id: `paste:data:${genId}`, kind: 'action',
          title: `用测试数据生成${PASTE_KIND_LABEL[intent.kind]}`,
          sub: `${intent.hint} · 打开测试数据并预选类型`,
          run: () => { seedDataGenerator(genId as GeneratorId); onNavigate('dataGenerator'); },
        });
      }
    } else if (intent.kind === 'sql') {
      items.push({
        id: 'paste:sql', kind: 'action', title: PASTE_ACTION.sql, sub,
        run: () => { onNavigate('notes'); seedSnippet(text); },
      });
    } else if (intent.kind === 'json') {
      items.push({
        id: 'paste:json', kind: 'action', title: PASTE_ACTION.json, sub,
        run: () => { onNavigate('apiClient'); seedApiBodyText(text); },
      });
      items.push({
        id: 'paste:json-tool', kind: 'action', title: '在工具箱里格式化 / 对比', sub,
        run: () => { openToolboxTool('jsonRepair', text); onNavigate('toolbox'); },
      });
    } else if (intent.kind === 'log' || intent.kind === 'accesslog') {
      items.push({
        id: 'paste:log', kind: 'action', title: PASTE_ACTION[intent.kind], sub,
        run: () => { openToolboxTool('log', text); onNavigate('toolbox'); },
      });
    } else if (intent.kind === 'jwt') {
      items.push({
        id: 'paste:jwt', kind: 'action', title: PASTE_ACTION.jwt, sub,
        run: () => { openToolboxTool('jwt', text); onNavigate('toolbox'); },
      });
    }
    // 识别可能出错：留一条「按普通文本搜索」，原地生效、不关面板
    items.push({
      id: 'paste:as-query', kind: 'action', keepOpen: true,
      title: '当作搜索词', sub: '忽略上面的建议，按普通文本搜索',
      run: () => { setQ(intent.preview); setPasteItems([]); setPasteIntent(null); },
    });
    return items;
  };

  /** 粘贴：识别成功就换成动作项；识别不出来交回默认（文本照常填进搜索框） */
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

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); setIdx(i => Math.min(display.length - 1, i + 1)); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); setIdx(i => Math.max(0, i - 1)); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (display.length === 0 && q.trim()) createFromQuery();
      else runAt(idx);
    }
  };

  return (
    <>
      <div className="cmdk-mask" onClick={onClose} />
      <div className="cmdk" role="dialog" aria-label="命令面板">
        <div className="cmdk-search">
          <Icons.search size={15} />
          <input
            ref={inputRef}
            value={q}
            onChange={e => setQ(e.target.value)}
            onPaste={onPaste}
            onKeyDown={onKeyDown}
            placeholder="搜索全部数据… 试试 tag:内网 env:prod @note"
            spellCheck={false} aria-label="全局搜索：页面、网址、账号、笔记、用例与环境" />
          <kbd>Esc</kbd>
        </div>
        {/* 语法生效时给一条「当前在看什么」，否则容易以为搜坏了 */}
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
        {pasteIntent && (
          <div className="cmdk-syntax cmdk-paste">
            <span>已识别为 {PASTE_KIND_LABEL[pasteIntent.kind]}</span>
            <b>{pasteIntent.lines > 1 ? `${pasteIntent.lines} 行` : `${pasteIntent.chars} 字`}</b>
            <span className="cmdk-paste-hint">{pasteIntent.hint}</span>
          </div>
        )}
        <div className="cmdk-list" ref={listRef}>
          {display.length === 0 ? (
            <div className="cmdk-empty">
              <div>没有匹配项</div>
              {q.trim() && (
                <button type="button" className="cmdk-create" onClick={createFromQuery} title="回车亦可">
                  <Icons.plus size={13} />
                  用「{q.trim().length > 40 ? `${q.trim().slice(0, 40)}…` : q.trim()}」新建网址
                </button>
              )}
            </div>
          ) : display.map((c, i) => (
            <div
              key={c.id}
              className={`cmdk-item${i === idx ? ' is-active' : ''}`}
              onMouseEnter={() => setIdx(i)}
              onClick={() => runAt(i)}
            >
              <span className={`cmdk-kind is-${c.kind}`}>{KIND_LABEL[c.kind]}</span>
              <span className="cmdk-title">{c.title}</span>
              {c.sub && <span className="cmdk-sub">{c.sub}</span>}
            </div>
          ))}
        </div>
        <div className="cmdk-foot">
          <span>↑↓ 选择 · Enter 执行 · Esc 关闭</span>
          <span>{display.length} 项</span>
        </div>
      </div>
    </>
  );
}
