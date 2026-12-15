import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Page, PageHead, Panel, Field, Icons, Pill } from '../components/ui';
import { Modal } from '../components/Modal';
import { useToast } from '../hooks/useToast';
import type { JmeterDone, JmeterLogLine, JmeterHistoryRecord, JmxLibMeta } from '../types';
import { JmxLibrary } from '../components/JmxLibrary';
import { JtlTab } from '../components/perftest/JtlTab';
import {
  extractJmxScene, sceneChanges, applySceneEditsToXml, validateSceneValue,
  nextBackupSlot, backupPathFor, EMPTY_SCENE, BACKUP_KEEP,
} from '../utils/perf/jmxScene';
import type { JmxSceneValues, SceneEditField } from '../utils/perf/jmxScene';
import { parseRunPhase, capRunningProgress, phaseLabel, INITIAL_PHASE } from '../utils/perf/runPhase';
import type { RunPhaseState } from '../utils/perf/runPhase';

/**
 * JMeter 非 GUI 运行页。
 *
 * 布局（1.28.0）：左边是可折叠的「环境 / 脚本库 / 运行配置」，右边是「实时控制台 / 历史记录」+ 结果 + 运行历史。
 * 早期是整页纵向平铺，选脚本要来回滚：脚本库在上面、控制台在下面，跑起来就看不见配置了。
 *
 * 1.36.0（B1）：结果中心下线，`.jtl` 指标页签搬进右栏（第 2 个页签）。三条写死的约束：
 *
 * 1. **不嵌套 `.tabs`**：本页只有右栏这一条页签条，`JtlTab` 内部只由 `<Panel>` 组成。
 * 2. **默认「运行结果」**：r10（`scripts/ui-round10-test.js`）断言 `.perf-console-head .pnl-title`
 *    是「实时控制台」、且 `.perf-page .pnl` 的裁切数为 0；默认落 `.jtl` 会让两条同时红。
 * 3. **非激活页签条件渲染（不挂载）**：不要 `hidden` 并存 —— 上面那条裁切断言按整页所有 `.pnl`
 *    统计，并存会引入一批隐藏面板的噪声；条件渲染让非激活页签的 Panel 根本不在 DOM 里。
 *    同时这也保证「切到 .jtl 页签」不会自动发起解析或弹文件框（解析只由页签里的按钮触发）。
 *
 * 另：类名只能用既有 `.tabs` / `.tab2`，**不要用 `.perf-tab`** ——
 * `scripts/ui-jmxlib-test.js:191` 断言该类的数量恒为 0（历史上压测页有过页签后被移除）。
 */

/** 右栏页签（顺序固定：运行结果在前＝默认） */
const PERF_TABS = [
  { id: 'run', label: '运行结果' },
  { id: 'jtl', label: '.jtl 指标' },
] as const;

type PerfTabId = typeof PERF_TABS[number]['id'];

export function PerfTest() {
  const { addToast } = useToast();

  const [jmeterPath, setJmeterPath] = useState('');
  const [javaInfo, setJavaInfo] = useState<{
    ok: boolean; home: string; exe: string; version?: string; source?: string;
    envHome?: string; envHomeOk?: boolean;
  }>({ ok: false, home: '', exe: '' });
  const [candidates, setCandidates] = useState<string[]>([]);
  const [detecting, setDetecting] = useState(false);

  const [jmxPath, setJmxPath] = useState('');
  const [mode, setMode] = useState<'log' | 'report'>('report');
  const [outDir, setOutDir] = useState('');
  const [threads, setThreads] = useState('');
  const [loops, setLoops] = useState('');
  const [extraArgs, setExtraArgs] = useState('');
  // 脚本是否支持 -J 覆盖：不支持时禁用输入并说明，避免「填了但没生效」
  const [caps, setCaps] = useState<{ supportsThreads: boolean; supportsLoops: boolean } | null>(null);
  /**
   * A3：脚本引用的 CSV 数据文件缺失时的提示（空串 = 没问题）。
   * 为什么必须拦在「开始」之前：JMeter 对缺失的数据文件**不报错**，
   * 会把 `${value}` 当空串跑完全程 —— 报表有数字、结果全废，比直接失败更难发现。
   */
  const [datasetWarn, setDatasetWarn] = useState('');
  // 运行历史（最近在前）：压测要看多轮趋势，跑完就丢太可惜
  const [history, setHistory] = useState<JmeterHistoryRecord[]>([]);

  const [running, setRunning] = useState(false);
  const [lines, setLines] = useState<JmeterLogLine[]>([]);
  // 脚本库：当前载入的脚本（运行完成后回写「最近运行」）
  const libRelRef = useRef('');
  const threadsRef = useRef('');
  const loopsRef = useRef('');
  useEffect(() => { threadsRef.current = threads; }, [threads]);
  useEffect(() => { loopsRef.current = loops; }, [loops]);
  const [libTick, setLibTick] = useState(0);
  // 脚本里 ${__P(...)} 声明出来的参数（运行前可临时改）
  const [scriptParams, setScriptParams] = useState<{ name: string; value: string; def: string }[]>([]);
  const runStartRef = useRef(0);
  const [result, setResult] = useState<JmeterDone | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const keepBottomRef = useRef(true);

  // 布局：右栏页签 + 左栏折叠
  const [openEnv, setOpenEnv] = useState(true);
  const [openLib, setOpenLib] = useState(true);
  const [openRun, setOpenRun] = useState(true);
  // 运行历史：默认只显示最近 5 次，可展开全部
  const [showAllHistory, setShowAllHistory] = useState(false);
  /** 右栏页签：默认「运行结果」（见文件头第 2 条约束） */
  const [rightTab, setRightTab] = useState<PerfTabId>('run');

  // ---- 借鉴 test-tool：阶段 / 采样数 / 脚本改参数（纯函数在 src/utils/perf/） ----
  /** 阶段只从日志行保守解析：本项目没有 phase 通道，也不改 jmeter-run 返回结构 */
  const [runPhase, setRunPhase] = useState<RunPhaseState>(INITIAL_PHASE);
  const phaseRef = useRef<RunPhaseState>(INITIAL_PHASE);
  const [jtlRows, setJtlRows] = useState<number | null>(null);
  /** 改参数：文件输入只为在渲染层读 XML；写回走既有 file:write，不新增通道 */
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [editStep, setEditStep] = useState<'form' | 'confirm'>('form');
  const [editPath, setEditPath] = useState('');
  const [editXml, setEditXml] = useState('');
  const [editOriginal, setEditOriginal] = useState<JmxSceneValues>(EMPTY_SCENE);
  const [editValues, setEditValues] = useState<JmxSceneValues>(EMPTY_SCENE);
  const [editSaving, setEditSaving] = useState(false);
  /** 备份槽位记在 localStorage：轮转覆盖最旧槽位 → 恒 ≤ 10 份，无需主进程删文件 */
  const backupSlotOf = (p: string): number => {
    try { return Number(localStorage.getItem(`perf-jmx-bak-slot:${p}`)) || 0; } catch { return 0; }
  };
  const rememberSlot = (p: string, slot: number) => {
    try { localStorage.setItem(`perf-jmx-bak-slot:${p}`, String(slot)); } catch { /* 隐私模式忽略 */ }
  };

  /** 自动探测本机 JMeter / Java */
  const detect = async () => {
    setDetecting(true);
    const r = await window.electronAPI.jmeterDetect();
    setDetecting(false);
    if (!r.success || !r.data) { addToast(r.error || '探测失败', 'error'); return; }
    setJmeterPath(r.data.jmeterPath || '');
    setJavaInfo((r.data.java as typeof javaInfo) || { ok: false, home: '', exe: '' });
    setCandidates(r.data.candidates || []);
    if (r.data.jmeterPath) addToast('已找到 JMeter', 'success');
  };

  useEffect(() => {
    (async () => {
      const d = await window.electronAPI.jmeterDefaults();
      if (d.success && d.data) {
        // 函数式更新：读默认值/探测要 1~2 秒，期间用户可能已经点了脚本；
        // 晚到的默认值不能把用户刚选好的路径或目录顶掉（1.28.1 修）
        if (d.data.outDir) setOutDir(prev => prev || d.data!.outDir);
        if (d.data.jmxPath) setJmxPath(prev => prev || d.data!.jmxPath);
      }
      await detect();
      const hist = await window.electronAPI.jmeterHistory();
      if (hist.success && hist.data) setHistory(hist.data);
      const st = await window.electronAPI.jmeterStatus();
      if (st.success && st.data) setRunning(true);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 订阅流式输出：cmd 里看到什么，这里就显示什么 */
  useEffect(() => {
    const offOut = window.electronAPI.onJmeterOutput((payload) => {
      // 收到输出就说明有任务在跑：页面重新挂载、或任务由别处启动时，也要能反映「运行中」
      setRunning(true);
      // 阶段 + 采样数：主进程只推日志行，这里从行里保守解析（认不出就沿用上一阶段）
      const nextPhase = parseRunPhase(payload.line, phaseRef.current);
      if (nextPhase !== phaseRef.current) { phaseRef.current = nextPhase; setRunPhase(nextPhase); }
      setLines(prev => {
        const next = prev.concat(payload);
        return next.length > 4000 ? next.slice(next.length - 4000) : next;
      });
    });
    const offDone = window.electronAPI.onJmeterDone((payload) => {
      setRunning(false);
      setResult(payload);
      const donePhase: RunPhaseState = {
        phase: payload.ok ? 'done' : 'failed',
        message: payload.ok ? '压测完成' : `压测结束（退出码 ${payload.code}）`,
        progress: payload.ok ? 100 : phaseRef.current.progress,
        samples: payload.stats?.samples ?? phaseRef.current.samples,
      };
      phaseRef.current = donePhase;
      setRunPhase(donePhase);
      // result.jtl 行数走既有 analyze-jtl 通道（不新增通道、不改返回结构）
      if (payload.jtlPath) {
        void window.electronAPI.jmeterAnalyzeJtl({ path: payload.jtlPath }).then(r => {
          if (r.success && r.data) setJtlRows(r.data.rows);
        });
      }
      // 从脚本库载入的脚本：把结果写回库里的「最近运行」
      if (libRelRef.current) {
        void window.electronAPI.jmxlibMarkRun(libRelRef.current, {
          ok: !!payload.ok,
          reportDir: payload.reportDir || '',
          threads: threadsRef.current ? Number(threadsRef.current) : undefined,
          loops: loopsRef.current ? Number(loopsRef.current) : undefined,
          durationMs: runStartRef.current ? Date.now() - runStartRef.current : 0,
          stats: payload.stats || undefined,
        }).then(() => setLibTick(t => t + 1));
      }
      void window.electronAPI.jmeterHistory().then(h => { if (h.success && h.data) setHistory(h.data); });
      addToast(payload.ok ? '压测完成' : `压测结束（退出码 ${payload.code}）`, payload.ok ? 'success' : 'error');
    });
    return () => { offOut(); offDone(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 日志自动滚到底（用户手动往上翻时不打扰）
  useEffect(() => {
    const el = logRef.current;
    if (el && keepBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const pickExe = async () => {
    const r = await window.electronAPI.jmeterPickExe();
    if (r.canceled) return;
    if (!r.success || !r.data) { addToast(r.error || '选择失败', 'error'); return; }
    setJmeterPath(r.data.jmeterPath);
    addToast('JMeter 路径已保存', 'success');
    await detect();
  };

  const pickJavaHome = async () => {
    const r = await window.electronAPI.jmeterPickJavaHome();
    if (r.canceled) return;
    if (!r.success || !r.data) { addToast(r.error || '选择失败', 'error'); return; }
    addToast('JDK 已保存', 'success');
    await detect();
  };

  /**
   * 读脚本能力 + 数据集引用。两处调用（手选 / 脚本库点选）必须走同一条，
   * 否则「从库里点选的脚本缺 CSV」就没人提示了。
   */
  const applyInspect = async (p: string) => {
    const ins = await window.electronAPI.jmeterInspectScript(p);
    if (!ins.success || !ins.data) {
      setDatasetWarn(ins.error || '无法读取脚本');
      return;
    }
    setCaps({ supportsThreads: !!ins.data.supportsThreads, supportsLoops: !!ins.data.supportsLoops });
    setDatasetWarn(ins.data.datasetWarning || '');
  };

  const pickScript = async () => {
    const r = await window.electronAPI.jmeterPickScript();
    if (r.canceled) return;
    if (!r.success || !r.data) { addToast(r.error || '选择失败', 'error'); return; }
    setJmxPath(r.data.jmxPath);
    await applyInspect(r.data.jmxPath);
    await window.electronAPI.jmeterRemember({ jmxPath: r.data.jmxPath });
  };

  /** 脚本库点选：把路径 / 输出目录 / 线程循环一次填好 */
  const loadFromLib = async (absPath: string, rel: string, meta: JmxLibMeta) => {
    setJmxPath(absPath);
    libRelRef.current = rel;
    // 只有脚本自己存了输出目录才切换；没存就完全不动用户当前选的目录（1.28.2）
    if (meta.outDir) setOutDir(meta.outDir);
    setThreads(meta.threads ? String(meta.threads) : '');
    setLoops(meta.loops ? String(meta.loops) : '');
    await applyInspect(absPath);
    // 参数面板：脚本声明了哪些 ${__P(...)}，就从库里取上次填的值
    const val = await window.electronAPI.jmxlibValidate(rel);
    if (val.success && val.data) {
      setScriptParams(val.data.params.map(p => ({
        name: p.name,
        value: (meta.params && meta.params[p.name]) || '',
        def: p.value,
      })));
    } else {
      setScriptParams([]);
    }
    await window.electronAPI.jmeterRemember({ jmxPath: absPath });
    addToast(`已载入「${absPath.split(/[\\/]/).pop() || absPath}」`, 'success');
  };

  const pickOutDir = async () => {
    const r = await window.electronAPI.jmeterPickOutDir();
    if (r.canceled) return;
    if (!r.success || !r.data) { addToast(r.error || '选择失败', 'error'); return; }
    setOutDir(r.data.outDir);
    await window.electronAPI.jmeterRemember({ outDir: r.data.outDir });
  };

  const start = async () => {
    if (!jmeterPath) { addToast('请先选择 jmeter.bat', 'error'); return; }
    if (!jmxPath) { addToast('请先选择 .jmx 脚本', 'error'); return; }
    // 数据文件缺失时**不起进程**：让 JMeter 跑完再发现「参数全空」的成本高得多
    if (datasetWarn) { addToast(datasetWarn, 'error'); return; }
    // 输出目录为空时用默认目录兜底（点脚本不再改它，这里必须能自己起来）
    let dir = outDir;
    if (!dir) {
      const d = await window.electronAPI.jmxlibDefaultOut();
      if (d.success && d.data) { dir = d.data.outDir; setOutDir(dir); }
    }
    if (!dir) { addToast('请先选择输出目录', 'error'); return; }
    setLines([]);
    setResult(null);
    phaseRef.current = INITIAL_PHASE;
    setRunPhase(INITIAL_PHASE);
    setJtlRows(null);
    keepBottomRef.current = true;
    // 参数面板的值以 -J 传给 JMeter（-Jthreads/-Jloops 由主进程单独拼）
    const jArgs = scriptParams.filter(p => p.value !== '').map(p => `-J${p.name}=${p.value}`);
    const manual = extraArgs.trim() ? extraArgs.trim().split(/\s+/) : [];
    const args = [...manual, ...jArgs];
    runStartRef.current = Date.now();
    // 记下这次填的参数，下次打开脚本自动带出来
    if (libRelRef.current && scriptParams.length) {
      const params: Record<string, string> = {};
      for (const p of scriptParams) if (p.value !== '') params[p.name] = p.value;
      void window.electronAPI.jmxlibMetaSet(libRelRef.current, { params });
    }
    const r = await window.electronAPI.jmeterRun({
      jmeterPath,
      jmxPath,
      mode,
      outDir: dir,
      threads: threads ? Number(threads) : undefined,
      loops: loops ? Number(loops) : undefined,
      extraArgs: args.length ? args : undefined,
    });
    if (!r.success) { addToast(r.error || '启动失败', 'error'); return; }
    setRunning(true);
  };

  const stop = async () => {
    const r = await window.electronAPI.jmeterStop();
    if (!r.success) { addToast(r.error || '停止失败', 'error'); return; }
    addToast('已发送停止信号', 'info');
  };

  const openPath = async (p: string) => {
    if (!p) return;
    const r = await window.electronAPI.jmeterOpenPath(p);
    if (!r.success) addToast(r.error || '打开失败', 'error');
  };

  // ---- 脚本改参数：抽取 / 差异 / 写回（纯函数见 utils/perf/jmxScene.ts） ----
  const editChanges = useMemo(() => sceneChanges(editOriginal, editValues), [editOriginal, editValues]);
  const editError = useMemo(() => {
    for (const c of editChanges) {
      const msg = validateSceneValue(c.field, String(editValues[c.field] ?? ''));
      if (msg) return `${c.label}：${msg}`;
    }
    return '';
  }, [editChanges, editValues]);

  /** 点「改参数」重新选一次脚本：浏览器安全模型要求由用户手势选文件，这里只读内容 */
  const openParamEditor = () => {
    if (running) { addToast('压测运行中不能改脚本参数', 'error'); return; }
    fileInputRef.current?.click();
  };

  const onParamFilePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // 允许重复选同一个文件
    if (!file) return;
    const p = window.electronAPI.filePathFor?.(file) || '';
    if (!p) { addToast('读不到文件真实路径，请从脚本库选脚本', 'error'); return; }
    try {
      const xml = await file.text();
      const scene = extractJmxScene(xml);
      if (scene.threads == null && !scene.domain) { addToast('没解析出线程数/域名，确认这是 JMeter 的 .jmx 脚本', 'error'); return; }
      setEditPath(p);
      setEditXml(xml);
      setEditOriginal(scene);
      setEditValues(scene);
      setEditStep('form');
      setEditOpen(true);
      if (p !== jmxPath) {
        setJmxPath(p);
        await applyInspect(p);
        await window.electronAPI.jmeterRemember({ jmxPath: p });
      }
    } catch (err) {
      addToast(`读取脚本失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const setEditField = (field: SceneEditField, raw: string) => {
    setEditValues(prev => ({
      ...prev,
      [field]: field === 'syncTimer' ? raw === 'true'
        : field === 'domain' || field === 'port' || field === 'protocol' ? raw
        : raw === '' ? null : Number(raw),
    }));
  };

  /** 确认后写回：先备份原内容到轮转槽位，再写新 XML；任一步失败都不继续 */
  const saveParamEdits = async () => {
    if (!editChanges.length || editError) return;
    setEditSaving(true);
    try {
      const patches: Partial<JmxSceneValues> = {};
      for (const c of editChanges) {
        // @ts-expect-error 字段名与 JmxSceneValues 同源，逐项赋值安全
        patches[c.field] = editValues[c.field];
      }
      const built = applySceneEditsToXml(editXml, editOriginal, patches);
      if (!built.ok) { addToast(built.error, 'error'); return; }
      const slot = nextBackupSlot(backupSlotOf(editPath));
      const bak = backupPathFor(editPath, slot);
      const b = await window.electronAPI.fileWrite({ filePath: bak, content: editXml });
      if (!b.success) { addToast(`备份失败，已中止写回：${b.error || ''}`, 'error'); return; }
      const w = await window.electronAPI.fileWrite({ filePath: editPath, content: built.xml });
      if (!w.success) { addToast(`写回失败（原脚本未变，备份已留）：${w.error || ''}`, 'error'); return; }
      rememberSlot(editPath, slot);
      addToast(`已写回 ${editChanges.length} 项；备份 ${bak.split(/[\\/]/).pop()}（轮转保留最近 ${BACKUP_KEEP} 份）`, 'success');
      setEditOpen(false);
      await applyInspect(editPath);
    } finally {
      setEditSaving(false);
    }
  };

  /** 历史卡「带配置」：把那条运行的脚本与线程/循环带回本页表单（本项目无脚本生成页） */
  const carryFromHistory = async (h: JmeterHistoryRecord) => {
    if (running) { addToast('压测运行中不能改配置', 'error'); return; }
    if (h.jmx) { setJmxPath(h.jmx); await applyInspect(h.jmx); await window.electronAPI.jmeterRemember({ jmxPath: h.jmx }); }
    setThreads(h.threads > 0 ? String(h.threads) : '');
    setLoops(h.loops > 0 ? String(h.loops) : '');
    setRightTab('run');
    addToast('已带回脚本路径 / 线程数 / 循环次数；域名端口协议请点「改参数」读取原脚本', 'info');
  };

  /** 输出文件所在目录：给历史行的「打开目录」用（无新 IPC，复用 jmeter:open-path） */
  const dirOf = (p: string): string => p ? p.replace(/[\\/][^\\/]+$/, '') : '';

  const stats = result?.stats || null;
  const errorTone = useMemo(() => {
    if (!stats) return 'mute' as const;
    return stats.errors > 0 ? ('bad' as const) : ('ok' as const);
  }, [stats]);

  /** 运行历史表：页签里显示全部，右栏下方显示最近几条 */
  const historyTable = (rows: JmeterHistoryRecord[], emptyText: string) => (
    rows.length === 0 ? (
      <div className="perf-tip">{emptyText}</div>
    ) : (
      <table className="tbl perf-hist-tbl">
        <thead>
          <tr>
            <th>时间</th>
            <th>脚本</th>
            <th className="num">样本</th>
            <th className="num">错误率</th>
            <th className="num">TPS</th>
            <th className="num">平均</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(h => (
            <tr key={h.id}>
              <td className="perf-hist-time">{new Date(h.at).toLocaleString()}</td>
              <td className="perf-hist-name" title={h.jmx}>{h.jmxName || '(未记录脚本)'}</td>
              <td className="num">{h.samples}</td>
              <td className={`num${h.errors ? ' is-bad' : ''}`}>{h.errorPct}%</td>
              <td className="num">{h.tps}</td>
              <td className="num">{h.avg} ms</td>
              <td>
                <span className="perf-hist-actions">
                  <button className="btn btn-ghost btn-sm" title="把这条的脚本路径 / 线程数 / 循环带回上方配置" onClick={() => void carryFromHistory(h)}>带配置</button>
                  {h.reportDir
                    ? <button className="btn btn-ghost btn-sm" onClick={() => void openPath(h.reportDir)}>报告</button>
                    : <span className="perf-tip" title="本次是「只要日志」模式，或报告目录已被清理">无报告</span>}
                  {h.jtlPath && <button className="btn btn-ghost btn-sm" onClick={() => void openPath(h.jtlPath)}>.jtl</button>}
                  {(h.reportDir || h.jtlPath || h.logPath) && (
                    <button className="btn btn-ghost btn-sm" title="打开结果所在目录" onClick={() => void openPath(h.reportDir || dirOf(h.jtlPath) || dirOf(h.logPath))}>目录</button>
                  )}
                  {!h.reportDir && !h.jtlPath && !h.logPath && <span className="perf-tip">无产出</span>}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    )
  );

  const clearHistory = async () => {
    const r = await window.electronAPI.jmeterHistoryClear();
    if (r.success) { setHistory([]); addToast('已清空运行历史', 'success'); }
  };

  return (
    <Page>
      <div className="perf-page">
        <PageHead
          icon={<Icons.chart size={18} />}
          title="压力测试"
          desc="运行本机 JMeter（非 GUI 模式）：左边选脚本定参数，右边看实时输出与历史"
          tools={
            <>
              <button className="btn btn-secondary" onClick={detect} disabled={detecting || running}>
                <Icons.refresh size={13} />
                {detecting ? '探测中…' : '重新探测 JMeter'}
              </button>
              {running ? (
                <button className="btn btn-danger" onClick={stop}>停止运行</button>
              ) : (
                <button className="btn btn-primary" onClick={start}>开始运行</button>
              )}
            </>
          }
        />

        <div className="perf-split">
          {/* ---------- 左栏：环境 / 脚本库 / 运行配置 ---------- */}
          <aside className="perf-side">
            <SideFold
              title="环境"
              meta={jmeterPath ? '已就绪' : '未配置'}
              open={openEnv}
              onToggle={() => setOpenEnv(v => !v)}
            >
              <div className="perf-env">
                <div className="perf-env-row is-line">
                  <span className="perf-env-label">JMeter</span>
                  <span className={`perf-env-value${jmeterPath ? '' : ' is-empty'}`} title={jmeterPath}>
                    {jmeterPath || '未找到，请手动选择 jmeter.bat'}
                  </span>
                  <button className="btn btn-secondary btn-sm" onClick={pickExe}>选择</button>
                </div>
                <div className="perf-env-row is-line">
                  <span className="perf-env-label">Java</span>
                  <span className={`perf-env-value${javaInfo.ok ? '' : ' is-warn'}`} title={javaInfo.exe || javaInfo.home}>
                    {javaInfo.ok
                      ? `${javaInfo.version || 'java'}${javaInfo.home ? ` · ${javaInfo.home}` : ''}`
                      : '未找到可用的 Java（建议 JDK 17）'}
                  </span>
                  <button className="btn btn-secondary btn-sm" onClick={pickJavaHome}>选择</button>
                </div>
                {candidates.length > 1 && (
                  <div className="perf-env-row is-line">
                    <span className="perf-env-label">其他</span>
                    <span className="perf-env-value">
                      {candidates.slice(0, 3).map(c => (
                        <button key={c} className="perf-cand" title={c} onClick={() => setJmeterPath(c)}>
                          {c.split(/[\\/]/).slice(-2).join('/')}
                        </button>
                      ))}
                    </span>
                  </div>
                )}
                {javaInfo.envHome && javaInfo.envHomeOk === false && (
                  <div className="perf-tip is-warn">JAVA_HOME 不可用，运行时已改用上方 JDK</div>
                )}
              </div>
            </SideFold>

            <SideFold
              title="脚本库"
              meta={jmxPath ? '已选脚本' : undefined}
              open={openLib}
              onToggle={() => setOpenLib(v => !v)}
            >
              <JmxLibrary onPick={(abs, rel, meta) => void loadFromLib(abs, rel, meta)} refreshKey={libTick} />
            </SideFold>

            <SideFold
              title="运行配置"
              open={openRun}
              onToggle={() => setOpenRun(v => !v)}
            >
              <div className="perf-form">
                <Field label="JMX 脚本" hint="从本机任意位置选，应用只记路径；「改参数」会重新选一次脚本以读取内容">
                  <div className="perf-pick">
                    <input value={jmxPath} readOnly placeholder="未选择 .jmx" title={jmxPath} aria-label="JMX 文件路径" />
                    <button className="btn btn-secondary btn-sm" onClick={pickScript}>选择</button>
                    <button
                      className="btn btn-ghost btn-sm"
                      disabled={!jmxPath || running}
                      title="抽取线程数 / Ramp-Up / 循环 / 域名 / 端口 / 协议，改完列 from → to 确认后写回，并留 .bak 备份"
                      onClick={openParamEditor}
                    >改参数</button>
                  </div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".jmx"
                    style={{ display: 'none' }}
                    aria-label="选择要修改参数的 JMX 脚本"
                    onChange={e => void onParamFilePicked(e)}
                  />
                </Field>

                {datasetWarn && (
                  <div className="dev-banner is-warn" role="alert" data-el="perf-dataset-warn">
                    <Icons.clock size={14} />
                    <div className="text-sm">{datasetWarn}</div>
                  </div>
                )}

                <Field label="输出目录" hint="结果文件与报告都写到这里">
                  <div className="perf-pick">
                    <input value={outDir} readOnly placeholder="未选择输出目录" title={outDir} aria-label="输出目录" />
                    <button className="btn btn-secondary btn-sm" onClick={pickOutDir}>选择</button>
                  </div>
                </Field>

                <Field label="输出类型">
                  <div className="perf-mode">
                    <label className={`perf-mode-item${mode === 'log' ? ' is-on' : ''}`}>
                      <input type="radio" checked={mode === 'log'} onChange={() => setMode('log')} />
                      <span>只要日志</span>
                    </label>
                    <label className={`perf-mode-item${mode === 'report' ? ' is-on' : ''}`}>
                      <input type="radio" checked={mode === 'report'} onChange={() => setMode('report')} />
                      <span>日志 + HTML 报告</span>
                    </label>
                  </div>
                </Field>

                <div className="perf-row2">
                  <Field
                    label="线程数"
                    hint={caps && !caps.supportsThreads
                      ? "脚本没有 ${__P(threads,默认值)}，填了不生效"
                      : undefined}
                  >
                    <input
                      value={threads}
                      onChange={e => setThreads(e.target.value)}
                      placeholder={caps && !caps.supportsThreads ? "脚本不支持覆盖" : "如 50"}
                      inputMode="numeric"
                      aria-label="线程数"
                      disabled={!!caps && !caps.supportsThreads}
                    />
                  </Field>
                  <Field
                    label="循环次数"
                    hint={caps && !caps.supportsLoops
                      ? "脚本没有 ${__P(loops,默认值)}，填了不生效"
                      : undefined}
                  >
                    <input
                      value={loops}
                      onChange={e => setLoops(e.target.value)}
                      placeholder={caps && !caps.supportsLoops ? "脚本不支持覆盖" : "如 10"}
                      inputMode="numeric"
                      aria-label="循环次数"
                      disabled={!!caps && !caps.supportsLoops}
                    />
                  </Field>
                </div>

                {scriptParams.length > 0 && (
                  <Field
                    label="脚本参数"
                    hint="脚本里 ${__P(名字,默认)} 声明的参数，以 -J名字=值 传给 JMeter；留空用默认值"
                  >
                    <div className="perf-params">
                      {scriptParams.map((p, i) => (
                        <label key={p.name} className="perf-param">
                          <span className="perf-param-name">{p.name}</span>
                          <input
                            value={p.value}
                            onChange={e => setScriptParams(prev => prev.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))}
                            placeholder={p.def ? `默认 ${p.def}` : '未设置'}
                            aria-label={`脚本参数 ${p.name}`}
                          />
                        </label>
                      ))}
                    </div>
                  </Field>
                )}

                <Field label="额外参数" hint="空格分隔，例如 -Jenv=test -Xmx1g">
                  <input value={extraArgs} onChange={e => setExtraArgs(e.target.value)} placeholder="可选" aria-label="额外参数" />
                </Field>

                <div className="perf-cmd">
                  <div className="perf-cmd-label">执行命令</div>
                  <code className="perf-cmd-text" title={jmeterPath ? `${jmeterPath} -n -t ${jmxPath || '<脚本>'} -l <结果>.jtl${mode === 'report' ? ' -e -o <报告目录>' : ''}` : ''}>
                    {jmeterPath
                      ? `${jmeterPath} -n -t ${jmxPath || '<脚本>'} -l <结果>.jtl${mode === 'report' ? ' -e -o <报告目录>' : ''}`
                      : '（先配置 JMeter 路径）'}
                  </code>
                  <button
                    className="btn btn-ghost btn-sm"
                    disabled={!jmeterPath}
                    onClick={() => {
                      const cmd = `${jmeterPath} -n -t "${jmxPath}" -l "${outDir}\\result.jtl"${mode === 'report' ? ` -e -o "${outDir}\\report"` : ''}`;
                      void navigator.clipboard?.writeText(cmd).then(() => addToast('命令已复制', 'success')).catch(() => addToast('复制失败', 'error'));
                    }}
                  >复制</button>
                </div>
              </div>
            </SideFold>
          </aside>

          {/* ---------- 右栏：运行结果（控制台 / 结果 / 历史） ／ .jtl 指标 ---------- */}
          <section className="perf-main">
            <div className="tabs" role="tablist" aria-label="压力测试结果视图">
              {PERF_TABS.map(t => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  id={`perf-tab-${t.id}`}
                  aria-selected={rightTab === t.id}
                  aria-controls={`perf-panel-${t.id}`}
                  tabIndex={rightTab === t.id ? 0 : -1}
                  className={`tab2${rightTab === t.id ? ' is-active' : ''}`}
                  onClick={() => setRightTab(t.id)}
                >
                  <span>{t.label}</span>
                </button>
              ))}
            </div>

            {/* 条件渲染：非激活页签不挂载（文件头第 3 条）。面板容器的 column+gap 是把
                `.perf-main` 的 10px 间距补回来 —— 原始三块是 `.perf-main` 的直接子元素，
                包一层后间距会塌。1.36.0（B5 / TD-3）：这层布局已收口进 `redesign.css` 末尾的
                `.perf-main [role='tabpanel']`，页面不再留内联样式。 */}
            <div
              role="tabpanel"
              id={`perf-panel-${rightTab}`}
              aria-labelledby={`perf-tab-${rightTab}`}
            >
              {rightTab === 'run' ? (
                <>
                  <div className="pnl perf-console">
                    <div className="pnl-head perf-console-head">
                      <span className="pnl-title">实时控制台</span>
                      <span className="perf-console-tools">
                        {runPhase.phase ? (
                          <span className="perf-tip" title={runPhase.message}>
                            {runPhase.phase === 'failed' ? '失败' : (phaseLabel(runPhase.phase) || runPhase.phase)}
                            {' · '}{capRunningProgress(runPhase)}%
                            {runPhase.samples != null ? ` · 采样 ${runPhase.samples}` : ''}
                            {jtlRows != null ? ` · jtl ${jtlRows} 行` : ''}
                          </span>
                        ) : null}
                        <span className="perf-console-hint" title="界面只保留最近 4000 行，更早的会丢弃；完整输出看「打开运行日志」">
                          {lines.length ? `最近 ${lines.length} 行` : '最多保留 4000 行'}
                        </span>
                        {running ? <Pill tone="info">运行中</Pill> : lines.length > 0 ? (
                          <button className="btn btn-ghost btn-sm" onClick={() => { setLines([]); setResult(null); }}>清空</button>
                        ) : null}
                      </span>
                    </div>
                    <div className="pnl-body perf-console-body">
                      <div
                        className="perf-log"
                        ref={logRef}
                        onScroll={(e) => {
                          const el = e.currentTarget;
                          keepBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
                        }}
                      >
                        {lines.length === 0 ? (
                          <div className="perf-log-empty">点右上角「开始运行」后，这里会像 cmd 一样逐行显示 JMeter 输出</div>
                        ) : lines.map((l, i) => (
                          <div key={i} className={`perf-line${l.stream === 'err' ? ' is-err' : ''}${l.stream === 'cmd' ? ' is-cmd' : ''}`}>
                            {l.line}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>

                  {result && (
                    <Panel
                      title="结果"
                      meta={result.ok ? '成功' : `退出码 ${result.code}`}
                      tools={<Pill tone={errorTone as 'ok' | 'bad' | 'mute'}>{stats ? `错误率 ${stats.errorPct}%` : '无统计'}</Pill>}
                    >
                      {stats ? (
                        <div className="perf-stats">
                          <div className="perf-stat"><span>样本数</span><b>{stats.samples}</b></div>
                          {jtlRows != null && <div className="perf-stat"><span>jtl 行数</span><b>{jtlRows}</b></div>}
                          <div className="perf-stat"><span>平均</span><b>{stats.avg} ms</b></div>
                          <div className="perf-stat"><span>最小 / 最大</span><b>{stats.min} / {stats.max} ms</b></div>
                          {stats.p90 != null && <div className="perf-stat"><span>P90 / P95</span><b>{stats.p90} / {stats.p95} ms</b></div>}
                          <div className="perf-stat"><span>TPS</span><b>{stats.tps}</b></div>
                          <div className="perf-stat"><span>错误数</span><b>{stats.errors}{stats.topErrorCode ? `（${stats.topErrorCode.code}×${stats.topErrorCode.count}）` : ''}</b></div>
                        </div>
                      ) : (
                        <div className="perf-tip">没解析到统计（脚本可能没有 Sampler，或结果文件为空）。完整输出见左侧控制台。</div>
                      )}
                      <div className="perf-links">
                        {result.jtlPath && <button className="btn btn-secondary btn-sm" onClick={() => void openPath(result.jtlPath)}>打开 .jtl</button>}
                        {result.reportDir && <button className="btn btn-primary btn-sm" onClick={() => void openPath(result.reportDir)}>打开 HTML 报告</button>}
                        {result.logPath && <button className="btn btn-ghost btn-sm" onClick={() => void openPath(result.logPath)}>打开运行日志</button>}
                      </div>
                    </Panel>
                  )}

                  <Panel
                    title="运行历史"
                    meta={history.length ? `共 ${history.length} 次` : '还没有记录'}
                    tools={history.length > 0 ? (
                      <>
                        {/* 只有超过 5 条才有「展开全部」的意义；否则点了看不出变化，像坏了 */}
                        {history.length > 5 && (
                          <button className="btn btn-ghost btn-sm" onClick={() => setShowAllHistory(v => !v)}>
                            {showAllHistory ? '收起' : `展开全部（${history.length}）`}
                          </button>
                        )}
                        <button className="btn btn-ghost btn-sm" onClick={() => void clearHistory()}>清空历史</button>
                      </>
                    ) : undefined}
                  >
                    <div className={showAllHistory ? 'perf-hist-expand' : undefined}>
                      {historyTable(showAllHistory ? history : history.slice(0, 5), '跑一次压测后，这里会留下「时间 / 脚本 / 样本 / 错误率 / TPS」，方便对比调参前后。')}
                    </div>
                  </Panel>
                </>
              ) : (
                <JtlTab addToast={addToast} />
              )}
            </div>
          </section>
        </div>

        {/* 改参数弹窗：form 编辑 → confirm 列全 from → to → 写回（.bak 轮转备份） */}
        <Modal
          open={editOpen}
          onClose={() => { if (!editSaving) setEditOpen(false); }}
          title={`改参数 · ${editPath.split(/[\\/]/).pop() || editPath}`}
          size="md"
          footer={
            editStep === 'form' ? (
              <>
                <button className="btn btn-secondary" disabled={editSaving} onClick={() => setEditOpen(false)}>取消</button>
                <button className="btn btn-primary" disabled={!editChanges.length || !!editError} onClick={() => setEditStep('confirm')}>下一步：确认改动</button>
              </>
            ) : (
              <>
                <button className="btn btn-secondary" disabled={editSaving} onClick={() => setEditStep('form')}>返回修改</button>
                <button className="btn btn-primary" disabled={editSaving || !editChanges.length} onClick={() => void saveParamEdits()}>
                  {editSaving ? '写回中…' : '保存并写回'}
                </button>
              </>
            )
          }
        >
          {editStep === 'form' ? (
            <>
              <div className="perf-tip" data-el="perf-edit-tip">
                以下是从脚本里读出的当前值。开集合点时请把 Ramp-Up 设为 0（一次性起跑），
                集合点的 groupSize 会跟着线程数自动改成一致；域名 / 端口 / 协议只改脚本里的第一个采样器。
              </div>
              <div className="perf-row2">
                <Field label="线程数"><input value={editValues.threads ?? ''} inputMode="numeric" aria-label="编辑线程数" onChange={e => setEditField('threads', e.target.value)} /></Field>
                <Field label="Ramp-Up（秒）"><input value={editValues.rampUpSec ?? ''} inputMode="numeric" aria-label="编辑 Ramp-Up" onChange={e => setEditField('rampUpSec', e.target.value)} /></Field>
              </div>
              <div className="perf-row2">
                <Field label="循环次数" hint="-1 = 按持续时长跑，不要填进运行配置"><input value={editValues.loops ?? ''} inputMode="numeric" aria-label="编辑循环次数" onChange={e => setEditField('loops', e.target.value)} /></Field>
                <Field label="集合点">
                  <select value={editValues.syncTimer ? 'true' : 'false'} aria-label="编辑集合点" onChange={e => setEditField('syncTimer', e.target.value)}>
                    <option value="false">关</option>
                    <option value="true">开（SyncTimer，groupSize = 线程数）</option>
                  </select>
                </Field>
              </div>
              <div className="perf-row2">
                <Field label="域名"><input value={editValues.domain} aria-label="编辑域名" onChange={e => setEditField('domain', e.target.value)} /></Field>
                <Field label="端口"><input value={editValues.port} inputMode="numeric" aria-label="编辑端口" onChange={e => setEditField('port', e.target.value)} /></Field>
              </div>
              <Field label="协议">
                <select value={editValues.protocol || 'http'} aria-label="编辑协议" onChange={e => setEditField('protocol', e.target.value)}>
                  <option value="http">http</option>
                  <option value="https">https</option>
                </select>
              </Field>
              {editError && <div className="perf-tip is-warn" role="alert">{editError}</div>}
              <div className="perf-tip" data-el="perf-edit-preview">
                {editChanges.length ? (
                  <>
                    <div>将改 {editChanges.length} 项：</div>
                    {editChanges.map(c => <div key={c.field}>{c.label}　{c.from} → {c.to}</div>)}
                  </>
                ) : '没有变化（改任一格后这里会列出 from → to）'}
              </div>
            </>
          ) : (
            <div data-el="perf-edit-confirm">
              <div className="perf-tip" style={{ marginBottom: 8 }}>将改 {editChanges.length} 项：</div>
              {editChanges.map(c => (
                <div className="perf-param" key={c.field}>
                  <span className="perf-param-name">{c.label}</span>
                  <span>{c.from} → {c.to}</span>
                </div>
              ))}
              <div className="perf-tip" style={{ marginTop: 10 }}>
                会先在同目录生成 .bak 备份（轮转覆盖最旧的槽位，最多保留 {BACKUP_KEEP} 份）。
                只改上面列出的字段，其它内容（注释 / 缩进 / 其它元件）原样保留。
              </div>
            </div>
          )}
        </Modal>
      </div>
    </Page>
  );
}

/** 左栏可折叠卡片：标题行整行可点，右侧放状态文字 */
function SideFold({
  title, meta, open, onToggle, children,
}: {
  title: string;
  meta?: string;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className={`pnl perf-fold${open ? ' is-open' : ''}`}>
      <div
        className="pnl-head perf-fold-head"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={onToggle}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(); } }}
      >
        <span className="perf-fold-chev"><Icons.chevron size={12} /></span>
        <span className="pnl-title">{title}</span>
        {meta && <span className="perf-fold-meta">{meta}</span>}
      </div>
      {open && <div className="pnl-body">{children}</div>}
    </div>
  );
}







