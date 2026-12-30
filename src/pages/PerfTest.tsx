import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Page, PageHead, Field, Icons, Pill } from '../components/ui';
import { Modal } from '../components/Modal';
import { useToast } from '../hooks/useToast';
import type { JmeterDone, JmeterLogLine, JmxLibMeta, RunRecord, JmeterDetectInfo, PerfPreflightResult } from '../types';
import { JmxLibrary } from '../components/JmxLibrary';
import { JtlTab } from '../components/perftest/JtlTab';
import { ResultPanel } from '../components/perftest/ResultPanel';
import { TrialPanel } from '../components/perftest/TrialPanel';
import { RecordsTab } from '../components/perftest/RecordsTab';
import type { LockedBaseline } from '../components/perftest/RecordsTab';
import { formatInt, formatBytes } from '../components/perftest/resultFormat';
import { MAX_LOG_LINES } from '../utils/perf/logRing';
import {
  extractJmxScene, sceneChanges, applySceneEditsToXml, validateSceneValue,
  nextBackupSlot, backupPathFor, EMPTY_SCENE, BACKUP_KEEP,
} from '../utils/perf/jmxScene';
import type { JmxSceneValues, SceneEditField } from '../utils/perf/jmxScene';
import { parseRunPhase, capRunningProgress, phaseLabel, INITIAL_PHASE } from '../utils/perf/runPhase';
import type { RunPhaseState } from '../utils/perf/runPhase';
import { extractLogErrors } from '../utils/perf/logErrors';

/**
 * JMeter 非 GUI 运行页。
 *
 * 布局（1.28.0）：左边是可折叠的「环境 / 脚本库 / 运行配置」，右边是「实时控制台 / 历史记录」+ 结果 + 运行历史。
 * 早期是整页纵向平铺，选脚本要来回滚：脚本库在上面、控制台在下面，跑起来就看不见配置了。
 *
 * 1.36.0（B1）：结果中心下线，`.jtl` 指标页签搬进右栏。M2-F（运行中心 v2）右栏变三枚页签：
 * 运行结果（默认）/ 运行记录 / .jtl 指标。三条写死的约束不变：
 *
 * 1. **不嵌套 `.tabs`**：本页只有右栏这一条页签条，`JtlTab` 内部只由 `<Panel>` 组成。
 * 2. **默认「运行结果」**：r10（`scripts/ui-round10-test.js`）断言 `.perf-console-head .pnl-title`
 *    是「实时控制台」、且 `.perf-page .pnl` 的裁切数为 0；默认落 `.jtl` 会让两条同时红。
 * 3. **非激活页签条件渲染（不挂载）**：不要 `hidden` 并存 —— 上面那条裁切断言按整页所有 `.pnl`
 *    统计，并存会引入一批隐藏面板的噪声；条件渲染让非激活页签的 Panel 根本不在 DOM 里。
 *    同时这也保证「切到 .jtl 页签」不会自动发起解析或弹文件框（解析只由页签里的按钮触发）。
 *    「运行记录」也只在激活时挂载并请求 `perf:runs`。
 *
 * 另：类名只能用既有 `.tabs` / `.tab2`，**不要用 `.perf-tab`** ——
 * `scripts/ui-jmxlib-test.js:191` 断言该类的数量恒为 0（历史上压测页有过页签后被移除）。
 *
 * M2-F：本次结果面板拆到 `components/perftest/ResultPanel.tsx`（对比条 / 逐指标表 / 分接口 / 产物 / 导出），
 * 运行记录拆到 `components/perftest/RecordsTab.tsx`（按脚本归组、设为基线 / 导出 / 报告 / 目录）。
 * 运行完成的 `jmeter:done` 只带摘要；完整 RunRecord（产物 / 比对快照）在 onDone 后调一次 `perf:runs` 取回，
 * 取不到时用 done + stats 降级渲染（G-UI-02）。
 */

/** 右栏页签（顺序固定：运行结果在前＝默认；运行记录居中；.jtl 指标最后） */
const PERF_TABS = [
  { id: 'run', label: '运行结果' },
  { id: 'records', label: '运行记录' },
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
  /** M4-E：jmeter:detect 的来源 / 版本 / 警告 / javaMajor（环境区单行展示用） */
  const [detectMeta, setDetectMeta] = useState<{ from: string; version: string; warning: string; javaMajor: number }>({
    from: '', version: '', warning: '', javaMajor: 0,
  });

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
  /** M4-E：保存开关（默认读 jmeter:defaults 的 saveResult/saveLog；切换时 jmeter:remember 持久化，失败回滚） */
  const [saveResult, setSaveResult] = useState(true);
  const [saveLog, setSaveLog] = useState(true);
  /** M4-E：开始前预检结果（perf:preflight；error 项禁用开始并列出全部修复提示，warn 可继续） */
  const [preflight, setPreflight] = useState<PerfPreflightResult | null>(null);
  /** M4-E：试跑（trial:true）结果；不写运行记录 / 不占序号 / 不设基线 */
  const [trialResult, setTrialResult] = useState<JmeterDone | null>(null);
  // 本次运行对应的完整 RunRecord（perf:runs 取回；取不到时结果面板降级用 done）
  const [resultRec, setResultRec] = useState<RunRecord | null>(null);
  const [resultRecState, setResultRecState] = useState<'idle' | 'loading' | 'ok' | 'error'>('idle');
  // 运行记录页签：每次运行完成 / 设为基线 / 导出成功后 +1 → 激活时重新请求 perf:runs
  const [recordsTick, setRecordsTick] = useState(0);
  // 当前锁定基线（perf:runs 的 lockedBaseline*，G-UI-01）
  const [locked, setLocked] = useState<LockedBaseline>({ runId: null, seq: null });

  const [running, setRunning] = useState(false);
  const [lines, setLines] = useState<JmeterLogLine[]>([]);
  /** M3-D：界面已省略的行数 = 信封 omitted 累计 + 环形缓冲挤出的旧行（「已省略 N 行」） */
  const [omittedTotal, setOmittedTotal] = useState(0);
  /** M3-D：jtl 流式解析进度（jmeter:progress phase=parse；runId 与当前运行不一致时丢弃） */
  const [parseProgress, setParseProgress] = useState<{ runId: string; lines: number; bytes: number; percent?: number } | null>(null);
  /** 渲染层环形缓冲（≤4000 行，保留 stream 以便 .perf-line.is-err/.is-cmd 渲染）；与 lines 状态同步快照 */
  const ringRef = useRef<JmeterLogLine[]>([]);
  const omittedTotalRef = useRef(0);
  /** 最近一批输出信封的 runId：新 runId 到达时清空旧缓冲（换脚本/重跑不串日志） */
  const batchRunRef = useRef('');
  /** 当前运行 runId（来自 jmeterRun 响应或首个输出信封）；用于 progress 防串台 */
  const activeRunIdRef = useRef('');
  const progressRef = useRef<{ runId: string; lines: number; bytes: number; percent?: number } | null>(null);
  const progressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 脚本库：当前载入的脚本（运行完成后回写「最近运行」）
  const libRelRef = useRef('');
  const threadsRef = useRef('');
  const loopsRef = useRef('');
  // 事件监听只注册一次：用 ref 拿「当前页面选中的脚本 / 输出目录」与本次运行的实际目标
  const jmxPathRef = useRef('');
  const outDirRef = useRef('');
  const runTargetRef = useRef<{ jmxPath: string; outDir: string } | null>(null);
  const resultLoadSeqRef = useRef(0);
  useEffect(() => { threadsRef.current = threads; }, [threads]);
  useEffect(() => { loopsRef.current = loops; }, [loops]);
  useEffect(() => { jmxPathRef.current = jmxPath; }, [jmxPath]);
  useEffect(() => { outDirRef.current = outDir; }, [outDir]);
  // M4-E：配置变化即清空上一次预检结果（error 禁用开始后，用户修正任一项就恢复可点）
  useEffect(() => { setPreflight(null); }, [jmxPath, outDir, mode, threads, loops, extraArgs, jmeterPath, saveResult, saveLog]);
  const [libTick, setLibTick] = useState(0);
  // 脚本里 ${__P(...)} 声明出来的参数（运行前可临时改）
  const [scriptParams, setScriptParams] = useState<{ name: string; value: string; def: string }[]>([]);
  const runStartRef = useRef(0);
  const [result, setResult] = useState<JmeterDone | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const keepBottomRef = useRef(true);

  // 布局：右栏页签 + 左栏折叠
  const [openEnv, setOpenEnv] = useState(false); // 2026-12-30：环境默认收起
  /** 2026-12-30：环境路径弹窗（自由填写 JMeter / Java 路径） */
  const [envDlg, setEnvDlg] = useState<'jmeter' | 'java' | null>(null);
  const [envPathDraft, setEnvPathDraft] = useState('');
  const [envPathErr, setEnvPathErr] = useState('');
  const [envPathBusy, setEnvPathBusy] = useState(false);
  /** 日志错误摘要展开（2026-12-30） */
  const [showLogErrors, setShowLogErrors] = useState(false);
  const logErrors = useMemo(() => extractLogErrors(lines), [lines]);
  const [openLib, setOpenLib] = useState(true);
  const [openRun, setOpenRun] = useState(true);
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

  /** 自动探测本机 JMeter / Java；首次进页面静默命中缓存，手动重探才提示 */
  const detect = async (silent = false, force = false) => {
    setDetecting(true);
    const r = await window.electronAPI.jmeterDetect(force ? { force: true } : undefined);
    setDetecting(false);
    if (!r.success || !r.data) { if (!silent) addToast(r.error || '探测失败', 'error'); return; }
    // M4-E：运行期返回的 extra 字段（t8 适配器加了 data.jmeter / data.warning / data.java.javaMajor；src/types 不在本任务 inScope，这里按扩展形状读）
    type DetectExtra = JmeterDetectInfo & {
      warning?: string;
      jmeter?: { ok?: boolean; path?: string; version?: string; source?: string; error?: string };
      java?: JmeterDetectInfo['java'] & { javaMajor?: number };
    };
    const data = r.data as unknown as DetectExtra;
    setJmeterPath(data.jmeterPath || '');
    setJavaInfo((data.java as typeof javaInfo) || { ok: false, home: '', exe: '' });
    setCandidates(data.candidates || []);
    setDetectMeta({
      from: String(data.from || ''),
      version: String((data.jmeter && data.jmeter.version) || ''),
      warning: String(data.warning || ''),
      javaMajor: Number(data.java && data.java.javaMajor) || 0,
    });
    if (data.jmeterPath && !silent) addToast('已找到 JMeter', 'success');
  };

  useEffect(() => {
    (async () => {
      const d = await window.electronAPI.jmeterDefaults();
      if (d.success && d.data) {
        // 函数式更新：读默认值/探测要 1~2 秒，期间用户可能已经点了脚本；
        // 晚到的默认值不能把用户刚选好的路径或目录顶掉（1.28.1 修）
        if (d.data.outDir) setOutDir(prev => prev || d.data!.outDir);
        if (d.data.jmxPath) setJmxPath(prev => prev || d.data!.jmxPath);
        // M4-E：保存开关默认值（缺省 true）；只在首次挂载读取，不覆盖用户随后切换的值
        if (typeof d.data.saveResult === 'boolean') setSaveResult(d.data.saveResult);
        if (typeof d.data.saveLog === 'boolean') setSaveLog(d.data.saveLog);
      }
      await detect(true); // 首次进入静默探测（主进程按配置指纹缓存，不重复扫描、不弹 toast）
      const st = await window.electronAPI.jmeterStatus();
      if (st.success && st.data) setRunning(true);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * 运行完成后取完整 RunRecord（perf:runs：只读 run.json，毫秒级）。
   * 目标优先级：显式传入 → 本次 start() 记下的实际目标 → 当前页面选中的 jmxPath/outDir。
   * 三者都没有（例如记录来自别处、页面没选脚本）时保持 idle → 结果面板降级用 done 渲染。
   */
  const loadResultRecord = useCallback(async (
    runId: string,
    target?: { jmxPath: string; outDir: string } | null,
  ) => {
    const my = ++resultLoadSeqRef.current;
    const t = target
      || runTargetRef.current
      || (jmxPathRef.current && outDirRef.current ? { jmxPath: jmxPathRef.current, outDir: outDirRef.current } : null);
    if (!runId || !t || !t.jmxPath || !t.outDir) { setResultRecState('idle'); return; }
    setResultRecState('loading');
    try {
      const r = await window.electronAPI.perfRuns({ jmxPath: t.jmxPath, outDir: t.outDir });
      if (my !== resultLoadSeqRef.current) return; // 晚到的旧请求不覆盖本次结果
      if (!r.success || !r.data) { setResultRecState('error'); return; }
      const list = Array.isArray(r.data.runs) ? r.data.runs : [];
      const found = list.find(x => x && x.runId === runId) || null;
      setResultRec(found);
      setResultRecState(found ? 'ok' : 'error');
      if (r.data.lockedBaselineRunId !== undefined) {
        setLocked({ runId: r.data.lockedBaselineRunId ?? null, seq: r.data.lockedBaselineSeq ?? null });
      }
    } catch {
      if (my === resultLoadSeqRef.current) setResultRecState('error');
    }
  }, []);

  /** 订阅流式输出：cmd 里看到什么，这里就显示什么 */
  useEffect(() => {
    const offOut = window.electronAPI.onJmeterOutput((payload) => {
      // 收到输出就说明有任务在跑：页面重新挂载、或任务由别处启动时，也要能反映「运行中」
      setRunning(true);
      // M3-D：jmeter:output 是批次信封 { runId, seq, lines:[{stream,line}], omitted }（150ms / ≤200 行/批）
      const incoming = Array.isArray(payload && payload.lines) ? payload.lines : [];
      if (payload && payload.runId) {
        // 新一次运行（runId 变了）→ 环形缓冲与省略计数归零，避免把上一跑的旧行算进来
        if (payload.runId !== batchRunRef.current) {
          batchRunRef.current = payload.runId;
          ringRef.current = [];
          omittedTotalRef.current = 0;
        }
        if (!activeRunIdRef.current) activeRunIdRef.current = payload.runId;
      }
      for (const item of incoming) {
        // 阶段 + 采样数：主进程只推日志行，这里从行里保守解析（认不出就沿用上一阶段）
        const nextPhase = parseRunPhase(item.line, phaseRef.current);
        if (nextPhase !== phaseRef.current) { phaseRef.current = nextPhase; setRunPhase(nextPhase); }
      }
      // 环形上限 4000 行（与 utils/perf/logRing.ts 同口径 MAX_LOG_LINES）；挤出的旧行计入省略数
      const buf = ringRef.current;
      for (const item of incoming) buf.push({ stream: item.stream, line: item.line });
      let evicted = 0;
      if (buf.length > MAX_LOG_LINES) { evicted = buf.length - MAX_LOG_LINES; buf.splice(0, evicted); }
      const batchOmitted = Number(payload && payload.omitted);
      omittedTotalRef.current += (Number.isFinite(batchOmitted) && batchOmitted > 0 ? Math.floor(batchOmitted) : 0) + evicted;
      setLines(buf.slice());
      setOmittedTotal(omittedTotalRef.current);
    });
    // M3-D：jtl 流式解析进度（phase=parse）；runId 与当前运行不一致时丢弃；渲染层再节流一次（80ms）
    const offProgress = window.electronAPI.onJmeterProgress((payload) => {
      if (!payload || payload.phase !== 'parse') return;
      if (activeRunIdRef.current && payload.runId && payload.runId !== activeRunIdRef.current) return;
      if (payload.runId && !activeRunIdRef.current) activeRunIdRef.current = payload.runId;
      progressRef.current = {
        runId: String(payload.runId || ''),
        lines: Number(payload.lines) || 0,
        bytes: Number(payload.bytes) || 0,
        percent: typeof payload.percent === 'number' && Number.isFinite(payload.percent) ? payload.percent : undefined,
      };
      if (progressTimerRef.current != null) return; // 已有待刷新：只保留最新值（节流）
      progressTimerRef.current = setTimeout(() => {
        progressTimerRef.current = null;
        setParseProgress(progressRef.current);
      }, 80);
    });
    const offDone = window.electronAPI.onJmeterDone((payload) => {
      setRunning(false);
      // 解析结束（成功/失败/中断都走这里）→ 卸载进度条、解除本次 runId 绑定
      if (progressTimerRef.current != null) { clearTimeout(progressTimerRef.current); progressTimerRef.current = null; }
      progressRef.current = null;
      setParseProgress(null);
      activeRunIdRef.current = '';
      // M4-E：试跑（trial）只展示试跑结果横幅（通过 / N 个样本失败 + firstFailure）；不写运行记录、不占序号、不刷新记录页签
      if (payload.trial === true) {
        setTrialResult(payload);
        setResult(null);
        setResultRec(null);
        setResultRecState('idle');
        const donePhaseT: RunPhaseState = {
          phase: payload.ok ? 'done' : 'failed',
          message: payload.ok ? '试跑完成' : `试跑结束（退出码 ${payload.code}）`,
          progress: payload.ok ? 100 : phaseRef.current.progress,
          samples: payload.stats?.samples ?? phaseRef.current.samples,
        };
        phaseRef.current = donePhaseT;
        setRunPhase(donePhaseT);
        addToast(payload.ok ? '试跑完成' : `试跑结束（退出码 ${payload.code}）`, payload.ok ? 'success' : 'error');
        return;
      }
      setTrialResult(null);
      setResult(payload);
      setResultRec(null);
      setResultRecState('loading');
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
      // 完整记录（产物 / 比对快照 / 指标来源）+ 运行记录页签刷新
      void loadResultRecord(payload.runId);
      setRecordsTick(t => t + 1);
      addToast(payload.ok ? '压测完成' : `压测结束（退出码 ${payload.code}）`, payload.ok ? 'success' : 'error');
    });
    return () => {
      offOut(); offProgress(); offDone();
      if (progressTimerRef.current != null) { clearTimeout(progressTimerRef.current); progressTimerRef.current = null; }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadResultRecord]);

  // 日志自动滚到底（用户手动往上翻时不打扰）
  useEffect(() => {
    const el = logRef.current;
    if (el && keepBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  /** 清空界面日志缓冲 / 省略计数 / 解析进度（开始新运行、点「清空」时调用） */
  const resetLogView = () => {
    ringRef.current = [];
    omittedTotalRef.current = 0;
    batchRunRef.current = '';
    activeRunIdRef.current = '';
    if (progressTimerRef.current != null) { clearTimeout(progressTimerRef.current); progressTimerRef.current = null; }
    progressRef.current = null;
    setLines([]);
    setOmittedTotal(0);
    setParseProgress(null);
  };

  /** 打开环境路径弹窗：预填当前路径，允许自由填写后用同一套校验写回 */
  const openEnvDlg = (kind: 'jmeter' | 'java') => {
    setEnvDlg(kind);
    setEnvPathErr('');
    setEnvPathDraft(kind === 'jmeter' ? jmeterPath : (javaInfo.home || ''));
  };

  const saveEnvPath = async () => {
    if (!envDlg || envPathBusy) return;
    setEnvPathBusy(true);
    setEnvPathErr('');
    try {
      const r = await window.electronAPI.jmeterSetPath({ kind: envDlg, path: envPathDraft });
      if (!r.success) { setEnvPathErr(r.error || '路径无效'); return; }
      setEnvDlg(null);
      addToast(envDlg === 'jmeter' ? 'JMeter 路径已保存' : 'JDK 路径已保存', 'success');
      await detect(true);
    } finally {
      setEnvPathBusy(false);
    }
  };

  const openJmeterGui = async () => {
    const r = await window.electronAPI.jmeterOpenGui();
    if (!r.success) { addToast(r.error || '启动失败', 'error'); return; }
    addToast('已启动 JMeter GUI', 'success');
  };

  /** 以系统 cmd 运行脚本：复用当前配置自动填全参数，打开独立 CMD 窗口执行 */
  const runInCmd = async () => {
    if (!jmeterPath) { addToast('请先选择 jmeter.bat', 'error'); return; }
    if (!jmxPath) { addToast('请先选择 .jmx 脚本', 'error'); return; }
    let dir = outDir;
    if (!dir) {
      const d = await window.electronAPI.jmxlibDefaultOut();
      if (d.success && d.data) { dir = d.data.outDir; setOutDir(dir); }
    }
    if (!dir) { addToast('请先选择输出目录', 'error'); return; }
    const jArgs = scriptParams.filter(p => p.value !== '').map(p => `-J${p.name}=${p.value}`);
    const manual = extraArgs.trim() ? extraArgs.trim().split(/\s+/) : [];
    const r = await window.electronAPI.jmeterRunCmd({
      jmeterPath,
      jmxPath,
      mode,
      outDir: dir,
      threads: threads ? Number(threads) : undefined,
      loops: loops ? Number(loops) : undefined,
      extraArgs: [...manual, ...jArgs],
      javaHome: javaInfo.ok && javaInfo.home ? javaInfo.home : undefined,
    });
    if (!r.success) { addToast(r.error || '启动系统 CMD 失败', 'error'); return; }
    addToast('已在系统 CMD 运行脚本（参数已自动填好）', 'success');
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
    // 参数面板的值以 -J 传给 JMeter（-Jthreads/-Jloops 由主进程单独拼）
    const jArgs = scriptParams.filter(p => p.value !== '').map(p => `-J${p.name}=${p.value}`);
    const manual = extraArgs.trim() ? extraArgs.trim().split(/\s+/) : [];
    const args = [...manual, ...jArgs];
    // M4-E：开始前预检（只读、幂等）。error 项一次列全并禁用开始；warn 可继续。
    const pf = await window.electronAPI.perfPreflight({
      jmeterPath,
      jmxPath,
      mode,
      outDir: dir,
      javaHome: javaInfo.ok && javaInfo.home ? javaInfo.home : undefined,
      threads: threads ? Number(threads) : undefined,
      loops: loops ? Number(loops) : undefined,
      extraArgs: args.length ? args : undefined,
      libRel: libRelRef.current || undefined,
      saveResult,
      saveLog,
    });
    if (!pf.success || !pf.data) { addToast(pf.error || '预检失败', 'error'); return; }
    setPreflight(pf.data);
    if (!pf.data.ok) {
      addToast('预检未通过：请先修复下方列出的问题', 'error');
      return;
    }
    resetLogView();
    setTrialResult(null);
    setResult(null);
    setResultRec(null);
    setResultRecState('idle');
    phaseRef.current = INITIAL_PHASE;
    setRunPhase(INITIAL_PHASE);
    setJtlRows(null);
    keepBottomRef.current = true;
    runStartRef.current = Date.now();
    // 记下这次填的参数，下次打开脚本自动带出来
    if (libRelRef.current && scriptParams.length) {
      const params: Record<string, string> = {};
      for (const p of scriptParams) if (p.value !== '') params[p.name] = p.value;
      void window.electronAPI.jmxlibMetaSet(libRelRef.current, { params });
    }
    // 记下本次运行的实际目标：jmeter:done 回来时要用它调 perf:runs 取完整 RunRecord
    runTargetRef.current = { jmxPath, outDir: dir };
    const r = await window.electronAPI.jmeterRun({
      jmeterPath,
      jmxPath,
      mode,
      outDir: dir,
      threads: threads ? Number(threads) : undefined,
      loops: loops ? Number(loops) : undefined,
      extraArgs: args.length ? args : undefined,
      // M4-E：保存开关随本次运行传入（缺省由主进程按 settings/true 兜底）
      saveResult,
      saveLog,
    });
    if (!r.success) { runTargetRef.current = null; addToast(r.error || '启动失败', 'error'); return; }
    activeRunIdRef.current = r.data?.runId || '';
    setRunning(true);
  };

  /** M4-E：保存开关切换 → jmeter:remember 持久化；失败回滚到原值并 toast */
  const toggleSave = async (key: 'saveResult' | 'saveLog', next: boolean) => {
    const prev = key === 'saveResult' ? saveResult : saveLog;
    if (key === 'saveResult') setSaveResult(next); else setSaveLog(next);
    try {
      const r = await window.electronAPI.jmeterRemember(key === 'saveResult' ? { saveResult: next } : { saveLog: next });
      if (!r || r.success === false) {
        throw new Error((r as { error?: string } | null)?.error || '保存设置失败');
      }
    } catch (e) {
      if (key === 'saveResult') setSaveResult(prev); else setSaveLog(prev);
      addToast(`保存默认值失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  };

  /**
   * M4-E：试跑 1×1（trial:true）——强制 1 线程 × 1 循环 / log 模式 / 不保存制品 / 不占序号 / 不写运行记录。
   * 不动保存开关设置与 threads/loops 表单；结果由 jmeter:done.trial 驱动 TrialPanel。
   */
  const startTrial = async () => {
    if (!jmeterPath) { addToast('先配置 JMeter 路径', 'error'); return; }
    if (!jmxPath) { addToast('先选择 JMX 脚本', 'error'); return; }
    let dir = outDir;
    if (!dir) {
      const d = await window.electronAPI.jmxlibDefaultOut();
      if (d.success && d.data) { dir = d.data.outDir; setOutDir(dir); }
    }
    if (!dir) { addToast('先选择输出目录', 'error'); return; }
    runTargetRef.current = null;
    resetLogView();
    setTrialResult(null);
    setResult(null);
    setResultRec(null);
    setResultRecState('idle');
    setPreflight(null);
    phaseRef.current = INITIAL_PHASE;
    setRunPhase(INITIAL_PHASE);
    setJtlRows(null);
    keepBottomRef.current = true;
    const r = await window.electronAPI.jmeterRun({
      jmeterPath,
      jmxPath,
      mode: 'log',
      outDir: dir,
      threads: 1,
      loops: 1,
      trial: true,
      saveResult: false,
      saveLog: false,
      javaHome: javaInfo.ok && javaInfo.home ? javaInfo.home : undefined,
    });
    if (!r.success) { addToast(r.error || '试跑启动失败', 'error'); return; }
    activeRunIdRef.current = r.data?.runId || '';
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

  /** 页签键盘：ArrowLeft/Right 循环、Home 首个、End 末个；切换后聚焦对应 button（§2.2） */
  const onTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const idx = PERF_TABS.findIndex(t => t.id === rightTab);
    let next = idx;
    if (e.key === 'ArrowRight') next = (idx + 1) % PERF_TABS.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + PERF_TABS.length) % PERF_TABS.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = PERF_TABS.length - 1;
    else return;
    e.preventDefault();
    const id = PERF_TABS[next].id;
    setRightTab(id);
    document.getElementById(`perf-tab-${id}`)?.focus();
  };

  // M3-D：控制台提示三态（无日志 / 有日志无省略 / 有省略）——仍是同一个 .perf-console-hint <span>，不加控件
  const consoleHintText = omittedTotal > 0
    ? `最近 ${lines.length} 行 · 已省略 ${formatInt(omittedTotal)} 行`
    : (lines.length ? `最近 ${lines.length} 行` : '最多保留 4000 行');
  const consoleHintTitle = omittedTotal > 0
    ? '界面只保留最近 4000 行，更早的已省略；完整日志见运行目录的 jmeter.log（未开启保存日志时不会落盘）'
    : '界面只保留最近 4000 行，更早的会丢弃；完整输出看「打开运行日志」';
  // M4-E：预检 error 禁用「开始运行」；试跑按钮禁用原因（按 UI 方案 §4.2 的顺序）
  const preflightErrors = preflight ? preflight.items.filter(it => it.level === 'error') : [];
  const preflightWarns = preflight ? preflight.items.filter(it => it.level === 'warn') : [];
  const hasPreflightError = preflightErrors.length > 0;
  const trialDisabledReason = !jmxPath ? '先选择 JMX 脚本' : !outDir ? '先选择输出目录' : !jmeterPath ? '先配置 JMeter 路径' : running ? '正在运行，完成后可试跑' : '';
  const jmeterSourceLabel = detectMeta.from === 'settings' ? '手动' : '自动';
  const jmeterRowText = jmeterPath
    ? `当前使用：${jmeterPath}（来源：${jmeterSourceLabel}）· JMeter ${detectMeta.version || '版本未知'}`
    : '未找到，请手动选择 jmeter.bat';
  const jmeterRowTitle = jmeterPath ? `${jmeterPath}${detectMeta.warning ? ` · ${detectMeta.warning}` : ''}` : '';

  return (
    <Page>
      <div className="perf-page perf-calm">
        <PageHead
          icon={<Icons.chart size={18} />}
          title="压力测试"
          desc="选脚本、配并发、启动本机 JMeter；右侧实时看日志、结果与历史"
          tools={
            <>
              <button className="btn btn-secondary" onClick={() => void detect(false, true)} disabled={detecting || running}>
                <Icons.refresh size={13} />
                {detecting ? '探测中…' : '重新探测 JMeter'}
              </button>
              <button
                className="btn btn-secondary"
                onClick={() => void openJmeterGui()}
                disabled={!jmeterPath || running}
                title={jmeterPath ? '单独打开 JMeter 图形界面，用于编辑脚本（不影响当前运行）' : '先在「环境」里配置 JMeter 路径'}
              >启动 JMeter GUI</button>
              <button
                className="btn btn-secondary"
                onClick={() => void runInCmd()}
                disabled={!jmeterPath || !jmxPath}
                title="打开系统 CMD 窗口执行当前脚本，左侧配置的线程/循环/输出目录等参数自动填好"
              >CMD 运行脚本</button>
              <button
                className="btn btn-secondary"
                onClick={() => void startTrial()}
                disabled={!!trialDisabledReason}
                title={trialDisabledReason || '强制 1 线程 1 循环，不保存制品、不占序号、不写入运行记录'}
              >试跑 1×1</button>
              {running ? (
                <button className="btn btn-danger" onClick={stop}>停止运行</button>
              ) : (
                <button
                  className="btn btn-primary"
                  onClick={() => void start()}
                  disabled={hasPreflightError}
                  title={hasPreflightError ? '预检未通过：请先修复左侧列出的问题' : undefined}
                >开始运行</button>
              )}
            </>
          }
        />

        {/* 2026-12-30：环境只显示 JMeter / Java 两项，状态圆点绿=匹配红=未配置；
            旁边按钮弹窗显示路径并可自由填写/选择。保留 data-el 与 r10 断言口径。 */}
        <div className="perf-env-strip">
          <SideFold
            title="环境"
            meta={jmeterPath ? '已就绪' : '未配置'}
            open={openEnv}
            onToggle={() => setOpenEnv(v => !v)}
          >
            <div className="perf-env">
              <div className="perf-env-row is-line">
                <span className="perf-env-label">JMeter</span>
                <span className={`perf-env-dot${jmeterPath ? ' is-ok' : ' is-bad'}`} aria-hidden="true" title={jmeterPath ? '匹配成功' : '未配置'} />
                <span className={`perf-env-value${jmeterPath ? '' : ' is-empty'}`} title={jmeterRowTitle} data-el="perf-env-jmeter">
                  {jmeterRowText}
                </span>
                <button className="btn btn-secondary btn-sm" onClick={() => openEnvDlg('jmeter')} title="查看或修改 JMeter 路径">路径</button>
              </div>
              <div className="perf-env-row is-line">
                <span className="perf-env-label">Java</span>
                <span className={`perf-env-dot${javaInfo.ok ? ' is-ok' : ' is-bad'}`} aria-hidden="true" title={javaInfo.ok ? '匹配成功' : '未配置'} />
                <span className={`perf-env-value${javaInfo.ok ? '' : ' is-warn'}`} title={javaInfo.exe || javaInfo.home} data-el="perf-env-java">
                  {javaInfo.ok
                    ? `${javaInfo.version || 'java'}${detectMeta.javaMajor ? ` · Java ${detectMeta.javaMajor}` : ''} · 来源：${javaInfo.source === 'settings' ? '手动' : '自动'}${javaInfo.home ? ` · ${javaInfo.home}` : ''}`
                    : '未找到可用的 Java（建议 JDK 17）'}
                </span>
                <button className="btn btn-secondary btn-sm" onClick={() => openEnvDlg('java')} title="查看或修改 JDK 路径">路径</button>
              </div>
            </div>
          </SideFold>
        </div>

        <div className="perf-split">
          {/* ---------- 左栏：脚本库 / 运行配置 ---------- */}
          <aside className="perf-side">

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
              meta={jmxPath ? `${threads || '—'} 线程 · ${loops || '—'} 循环` : undefined}
              open={openRun}
              onToggle={() => setOpenRun(v => !v)}
            >
              <div className="perf-form">
                <Field label="JMX 脚本" hint="只记录脚本路径；改参数会读取脚本并写回（自动生成 .bak 备份）">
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

                {/* M4-E：预检区（perf:preflight 一次列全）—— error 项禁用「开始运行」；warn 项可继续 */}
                {preflight && (preflightErrors.length > 0 || preflightWarns.length > 0) && (
                  <div className="perf-precheck" data-el="perf-precheck" role="status">
                    {preflightErrors.map((it, i) => (
                      <div key={`pf-e-${it.code || i}`} className="dev-banner is-error" role="alert" data-level="error">
                        <div className="text-sm">
                          <strong>预检未通过：</strong>{it.message}
                          {it.fix ? <span className="perf-precheck-fix">修复建议：{it.fix}</span> : null}
                        </div>
                      </div>
                    ))}
                    {preflightWarns.map((it, i) => (
                      <div key={`pf-w-${it.code || i}`} className="dev-banner is-warn" role="status" data-level="warn">
                        <div className="text-sm">
                          <strong>预检提示：</strong>{it.message}
                          {it.fix ? <span className="perf-precheck-fix">修复建议：{it.fix}</span> : null}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <Field label="输出目录" hint="结果与报告保存位置">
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

                {/* M4-E：保存结果 / 保存日志（原生 checkbox，不套 .perf-mode-item；默认读 jmeter:defaults，切换走 jmeter:remember） */}
                <Field label="保存">
                  <div className="perf-save-row" role="group" aria-label="运行产物保存选项">
                    <label className="perf-save-opt" title="保存 result.jtl 与 HTML 报告到本次运行目录">
                      <input
                        type="checkbox"
                        checked={saveResult}
                        disabled={running}
                        onChange={e => void toggleSave('saveResult', e.target.checked)}
                      />
                      <span>保存结果</span>
                    </label>
                    <label className="perf-save-opt" title="保存 jmeter.log 与 jmeter-engine.log 到本次运行目录">
                      <input
                        type="checkbox"
                        checked={saveLog}
                        disabled={running}
                        onChange={e => void toggleSave('saveLog', e.target.checked)}
                      />
                      <span>保存日志</span>
                    </label>
                  </div>
                  <div className={`perf-note perf-save-hint${!saveResult && !saveLog ? ' is-warn' : ''}`} data-el="perf-save-hint">
                    {!saveResult && !saveLog
                      ? '两个保存开关都关了：本次只保留 run.json 摘要与对比结论，结果与日志在结束后清理'
                      : '关闭后对应制品会在结束时清理；run.json 与对比结论始终保留。'}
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

                <details className="perf-adv">
                  <summary>
                    <span>高级设置</span>
                    <span className="perf-adv-sub">脚本参数 / 额外参数 / 执行命令</span>
                  </summary>
                  <div className="perf-adv-body">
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
                </details>
              </div>
            </SideFold>
          </aside>

          {/* ---------- 右栏：运行结果（控制台 + 本次结果）／ 运行记录 ／ .jtl 指标 ---------- */}
          <section className="perf-main">
            <div className="tabs" role="tablist" aria-label="压力测试结果视图" onKeyDown={onTabKeyDown}>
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
              className={rightTab === 'run' && result ? 'perf-run-finished' : undefined}
            >
              {rightTab === 'run' ? (
                <>
                  {/* 2026-12-30：运行完成后结果优先排在控制台之前，不用往下滚半屏才看到结论与指标；
                      运行中 result 为空，控制台自然排第一、实时日志照常可见。 */}
                  {result && (
                    <ResultPanel
                      done={result}
                      record={resultRec}
                      recordState={resultRecState}
                      jtlRows={jtlRows}
                      jmxPath={jmxPath}
                      outDir={outDir}
                      onOpenPath={(p) => void openPath(p)}
                      onRetryRecord={() => { void loadResultRecord(result.runId); }}
                      onRefreshRecord={() => { void loadResultRecord(result.runId); setRecordsTick(t => t + 1); }}
                      addToast={addToast}
                    />
                  )}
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
                        <span className="perf-console-hint" title={consoleHintTitle}>{consoleHintText}</span>
                        {logErrors.length > 0 && (
                          <button
                            className={`btn btn-ghost btn-sm perf-log-err-btn${showLogErrors ? ' is-on' : ''}`}
                            onClick={() => setShowLogErrors(v => !v)}
                            title="把日志里的错误信息抓出来单独显示"
                          >日志错误 {logErrors.length}</button>
                        )}
                        {running ? <Pill tone="info">运行中</Pill> : lines.length > 0 ? (
                          <button
                            className="btn btn-ghost btn-sm"
                            onClick={() => { resetLogView(); setTrialResult(null); setResult(null); setResultRec(null); setResultRecState('idle'); }}
                          >清空</button>
                        ) : null}
                      </span>
                    </div>
                    <div className="pnl-body perf-console-body">
                      {showLogErrors && logErrors.length > 0 && (
                        <div className="perf-log-errors" role="status" data-el="perf-log-errors">
                          <div className="perf-log-errors-head">
                            日志错误（{logErrors.length} 条）· 已从输出中抓取
                          </div>
                          {logErrors.map((e, i) => (
                            <div key={i} className="perf-log-error-line">{e.line}</div>
                          ))}
                        </div>
                      )}
                      {/* M3-D：解析进度（jmeter:progress phase=parse 时条件渲染；完成/停止即卸载；文本不设 aria-live） */}
                      {parseProgress && (
                        <div
                          className="perf-progress"
                          role="progressbar"
                          aria-label="指标解析进度"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={typeof parseProgress.percent === 'number' ? Math.round(parseProgress.percent) : undefined}
                          aria-valuetext={`已解析 ${formatInt(parseProgress.lines)} 行，${formatBytes(parseProgress.bytes)}`}
                        >
                          <div className="perf-progress-track">
                            <div
                              className="perf-progress-fill"
                              style={{ width: `${typeof parseProgress.percent === 'number' ? Math.max(0, Math.min(100, parseProgress.percent)) : 30}%` }}
                            />
                          </div>
                          <span className="perf-progress-text" aria-live="off">
                            正在解析结果：已解析 {formatInt(parseProgress.lines)} 行 · {formatBytes(parseProgress.bytes)}
                          </span>
                        </div>
                      )}
                      <div
                        className="perf-log"
                        ref={logRef}
                        onScroll={(e) => {
                          const el = e.currentTarget;
                          keepBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
                        }}
                      >
                        {lines.length === 0 ? (
                          <div className="perf-log-empty">点右上角「开始运行」，JMeter 的输出会在这里逐行滚动</div>
                        ) : lines.map((l, i) => (
                          <div key={i} className={`perf-line${l.stream === 'err' ? ' is-err' : ''}${l.stream === 'cmd' ? ' is-cmd' : ''}`}>
                            {l.line}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>

                  {trialResult && <TrialPanel done={trialResult} />}
                </>
              ) : rightTab === 'records' ? (
                <RecordsTab
                  jmxPath={jmxPath}
                  outDir={outDir}
                  running={running}
                  refreshKey={recordsTick}
                  addToast={addToast}
                  onOpenPath={(p) => void openPath(p)}
                  locked={locked}
                  onLockedChange={setLocked}
                />
              ) : (
                <JtlTab addToast={addToast} />
              )}
            </div>
          </section>
        </div>

        {/* 环境路径弹窗：显示当前路径，可自由输入或从本机选择 */}
        <Modal
          open={!!envDlg}
          onClose={() => { if (!envPathBusy) setEnvDlg(null); }}
          title={envDlg === 'java' ? 'JDK 路径' : 'JMeter 路径'}
          size="md"
          footer={
            <>
              <button className="btn btn-secondary" disabled={envPathBusy} onClick={() => setEnvDlg(null)}>取消</button>
              <button className="btn btn-primary" disabled={envPathBusy || !envPathDraft.trim()} onClick={() => void saveEnvPath()}>
                {envPathBusy ? '校验中…' : '保存'}
              </button>
            </>
          }
        >
          <div className="form-group">
            <label>{envDlg === 'java' ? 'JDK 目录（含 bin\\java.exe）' : 'jmeter.bat 路径'}</label>
            <div className="jmxlib-dir-row">
              <input
                value={envPathDraft}
                onChange={e => setEnvPathDraft(e.target.value)}
                placeholder={envDlg === 'java' ? '例如 C:\\Program Files\\Java\\jdk-17' : '例如 D:\\apache-jmeter-5.6.3\\bin\\jmeter.bat'}
                aria-label="环境路径"
              />
              <button
                className="btn btn-secondary btn-sm"
                disabled={envPathBusy}
                onClick={async () => {
                  const r = envDlg === 'java'
                    ? await window.electronAPI.jmeterPickJavaHome()
                    : await window.electronAPI.jmeterPickExe();
                  if (r.canceled) return;
                  if (!r.success) { setEnvPathErr(r.error || '选择失败'); return; }
                  setEnvPathErr('');
                  const p = envDlg === 'java'
                    ? (r.data as { javaHome?: string } | undefined)?.javaHome
                    : (r.data as { jmeterPath?: string } | undefined)?.jmeterPath;
                  if (p) setEnvPathDraft(p);
                }}
              >浏览选择</button>
            </div>
            <div className="input-hint">可直接粘贴路径；保存前会用与主进程探测相同的规则校验，绿点表示匹配成功。</div>
            {envPathErr && <div className="dev-banner is-error" role="alert"><div className="text-sm">{envPathErr}</div></div>}
          </div>
        </Modal>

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
      {/* 收起时保留 DOM（hidden）以便诊断与回归读取文本，视觉与可访问性上完全折叠 */}
      <div className="pnl-body" hidden={!open}>{children}</div>
    </div>
  );
}
