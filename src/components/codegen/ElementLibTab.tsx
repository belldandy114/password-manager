/**
 * 页签②：元素库 → Playwright POM
 *
 * pomPages 集合的增删改查 + 生成 Page Object；元素表本身在 ElementTable.tsx。
 *
 * 来源：t41 把 `src/pages/CodeGen.tsx`（1098 行）按 `docs/拆分-渲染层.md` §3.1 拆开。
 * **纯搬运**：逻辑、文案、IPC 调用一字未改；除本文件头与 import 外，剩下的行都来自原文件对应行段。
 */

import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { Page, Panel, Empty, Field, BusyProgress, Icons } from '../ui';
import { Modal } from '../Modal';
import { useCollection } from '../../hooks/useCollection';
import { generatePageObject } from '../../utils/codegen/pageobject';
// 1.40（方案 §3.4 位置 2）：子串匹配 kind 清单的唯一真源在生成器（与 ElementTable 共用一份）
import { SUBSTRING_KINDS } from '../../utils/codegen/pageobject';
import type { GeneratedFile } from '../../utils/codegen/escape';
import type { PomElement } from '../../utils/codegen/pageobject';
import { ElementTable } from './ElementTable';
import type { ElementMeta } from './ElementTable';
import { saveJavaFile, GeneratedFilesView } from './GeneratedFiles';
import { PackageNameField, packageBlockReason } from './PackageNameField';
import type { TemplateHandoff } from './templateHandoff';
import { checkJavaPackageInput } from '../../utils/codegen/javaPackage';
import {
  blankPage, blankElement, cleanPageForWrite, validatePage, trimPagesForWrite,
  normalizePageKinds, normalizeLocatorKind, MAX_PAGES, MAX_ELEMENTS,
  EL_WORK_DIR_KEY, PARSE_RULES, KINDS,
} from './pomModel';
import type { PomWritePlan } from './pomModel';
import type { PomPage, PomElementRow } from './pomModel';
// 1.37.0（S3）：▶ 校验面板（CDP 点验）。**与「试跑」是两件事**，互不替代（[A2-14]）：
// 试跑 = 子进程 + Playwright（验「Playwright 认不认」）；点验 = 本机浏览器 + CDP（验「现在指到谁」）。
import { HitTestPanel } from './HitTestPanel';
// 1.36.0（B6 / 裁定 Z2）：引用守卫已从录制器模型（`record/recorderModel`，B7 整块删除）搬到
// `utils/codegen/elementUsage` —— 这三个纯函数还要继续守着元素库（老库里仍存 uiRecordings）。
import { elementUsage, canDeleteElement, scanElementRefs } from '../../utils/codegen/elementUsage';
import type { ElementUsage, UiRecording } from '../../utils/codegen/elementUsage';
import { PasteImportDialog } from './PasteImportDialog';
import type { PasteImportPayload } from './PasteImportDialog';
// 1.37.0（B9 / [E3]）：录制步骤入库的唯一纯函数收口（脱敏 / 回填 / 悬空引用 / 上限）
import {
  MAX_STEPS, checkStepRefs, sanitizeUrl, tooManyStepsText, trimRecordingsForWrite,
  isSingleOverflowRecording, singleOverflowText,
  type DroppedStep, type UiRecordingRecord, type UiStepRecord,
} from '../../utils/codegen/recorderSteps';
import { newId } from '../../utils/id';
// 1.37.0（B9 / [E2]）：登录态体检 + profile 桶管理（Q2：列体积、只手动清理）
import { AuthCheckPanel } from './AuthCheckPanel';
import type { AuthSummary } from './AuthCheckPanel';
// 1.39.0（契约 §2）：折叠组 + 折叠状态真源（两页共用同一套，不改 `ui.tsx` 的 Panel）
import { ElGroup, PanelNote } from './elGroup';
import { clampPanel } from './panelState';
// 1.39.0（契约 ②-03b）：组头摘要的短标签**只能**来自这一处映射（不许第二份 verdict→文案）
import { authVerdictView } from './authPanelModel';
// 1.39.0（契约 ③-06 / ③-16）：录制产物的回灌自检复用既有解析器（MUST NOT 新写一套 codegen 解析）
import {
  detectElementPaste, looksLikePlaywrightScript, parsePlaywrightReport,
  trialSettled, applyTrialWriteback, trialSignature,
} from '../../utils/codegen/elementPaste';
import type { ElementPasteCandidate, SkippedLine, TrialWritebackRow } from '../../utils/codegen/elementPaste';
// 既有单测从本模块取 trialSettled；真源在 elementPaste/trialWriteback.ts（一处判定，两处引用）
export { trialSettled };
// 1.36.0（B8）：试跑结果的行类型（主进程 t20 已定稿，渲染层只消费）
import type { ElTrialInputItem, ElTrialItem, ElCodegenState, ElCodegenFailure } from '../../types';
import { copyPlain } from '../../utils/clipboard';

/* ================================================================
   引用完整性闸门（RA3-01 / `[C-110]`「有人在用不许删」）
   ================================================================ */

/**
 * 「谁在用」的人话描述：**条数 + 具体步骤**。
 *
 * 为什么不直接用 `canDeleteElement()` 返回的 `message`：那句只有录制名与引用数，
 * 没有「第几步」——而用户要改的是具体那一步，只说「有人在用」等于让他自己去翻录制。
 * 所以这里用同一次调用的 `used`（`ElementUsage[]`，带 `stepIndex`）拼出更可执行的文案。
 */
function describeUsage(used: ElementUsage[]): string {
  const recIds: string[] = [];
  for (const u of used) if (recIds.indexOf(u.recordingId) < 0) recIds.push(u.recordingId);
  const head = used.slice(0, 3).map((u) => `${u.recordingName} 第 ${u.stepIndex + 1} 步`).join('、');
  return `被 ${recIds.length} 条录制的 ${used.length} 个步骤引用（${head}${used.length > 3 ? ' 等' : ''}）`;
}

/** 拦截横幅的数据（不弹窗：用户需要边看清单边去改录制，弹窗一关就忘了） */
interface RefBlock {
  kind: 'element' | 'page';
  title: string;
  /** 每条 = 一个引用点（`元素名：录制名 第 N 步`） */
  lines: string[];
}

/* ================================================================
   「来源 / 上次校验」两列（**派生只读**，不写回 pomPages）
   ================================================================ */

/** `2026-11-26T10:02:00.000Z` → `11-26 10:02`（本地时间；只用于展示，不参与判据） */
function shortAt(iso: string): string {
  if (!iso) return '';
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
}

/**
 * 1.39.0（契约 ②-03b）：组头摘要的「新鲜度」——`刚刚 / N 分钟前 / N 小时前`，超 24h 回落绝对时间。
 *
 * 为什么摘要要相对时间：体检结论的意义一半在结论、一半在**它有多新**（「3 分钟前验的」和
 * 「昨天验的」对排查来说是两件事）。历史记录（试跑 / 录制）仍用绝对短时间 `MM-DD HH:mm`
 * —— 那两处要的是「哪一次」，不是「多久以前」。
 */
function agoOf(ms?: number): string {
  if (!ms) return '';
  const diff = Date.now() - ms;
  if (!Number.isFinite(diff) || diff < 0) return '';
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return shortAt(new Date(ms).toISOString());
}

/**
 * 1.39.0（契约 ③-15 / ③-01 入参）：录制要用的页面地址校验。
 *
 * 与主进程的 `bad-url` 判据同形（`/^https?:\/\/\S+$/i`，≤500）—— 前端先挡一次是为了**少起一次进程**，
 * 不是替代主进程校验（主进程仍然要挡，否则「渲染层被绕过」就没有第二道门了）。
 */
const CODEGEN_URL_RE = /^https?:\/\/\S+$/i;
function codegenUrlOk(url: string): boolean {
  const u = String(url || '').trim();
  return u.length > 0 && u.length <= 500 && CODEGEN_URL_RE.test(u);
}

/**
 * 1.39.0（契约 ③-08 的 8 个封闭错误码 → 用户能照做的一句话）。
 *
 * `code` 只表示「**这次调用**没办成」（③-08a）；超时/被杀不在这里，它们在 `status.state`。
 * 未知 code 一律落到「带日志排障」，**不编新文案** —— 8 个以外出现新值说明契约变了，
 * 那时候该改的是契约与这张表，不是在这里加个兜底猜测。
 */
/** `busy` 的三种场景（N6）：起录制 / 停录制 / 读产物，各给一句能照做的话 */
type CodegenScene = 'start' | 'stop' | 'read';

const BUSY_TEXT: Record<CodegenScene, string> = {
  start: '已有录制或登录态体检在跑（同一个站点只允许一个会话）：先把它停掉，再点「录制」。',
  stop: '这个会话正在收尾：等两秒再点一次「停止录制」（它已经不会继续往产物里写了）。',
  read: '会话还在运行：先点「停止录制」，等它结束后再读产物（边录边读只会拿到半截脚本）。',
};

function codegenErrorText(code?: string, fallback?: string, scene?: CodegenScene): string {
  switch (code) {
    case 'bad-url': return '页面地址必须以 http:// 或 https:// 开头（改完再点录制）。';
    case 'no-node': return '没找到 node：录制要起 playwright，先装 Node.js。';
    case 'no-playwright': return '没有找到 playwright：先在工作目录里装依赖（npm i -D playwright）。';
    /*
     * N6（第 2 轮评审）：`busy` 是**同一个错误码三种场景**，原先三处共用一句
     * 「正在录制或校验中：先把它停掉再试」—— 用户在「读产物」时看到这句话会去停一个
     * 根本不存在的「另一个会话」。现在按场景分开给，且仍然只有一个真源（这张表）。
     */
    case 'busy': return BUSY_TEXT[scene || 'start'] || BUSY_TEXT.start;
    case 'unknown-run': return '录制会话已结束（进程重启或已清理）：重新录制即可。';
    case 'spawn-failed': return '启动录制失败：原因见主进程日志（应用内「打开日志目录」）。';
    case 'no-result': return '录制结束但没有生成脚本：再录一次试试。';
    case 'internal': return '内部错误：带上日志去排障（应用内「打开日志目录」）。';
    default: return fallback || '录制失败：主进程没有返回结果。';
  }
}

/**
 * 录制产物 ACL 的两档错误码（后端 1.39 已定稿，types.ts 同步为字面量联合）：
 * - `codegen-acl-private`：收紧失败但已挪到 userData 私有目录，回读可用 → **弱提示**，不拦；
 * - `codegen-acl-blocked`：收紧失败且私有目录兜底也失败 → **强告警**，回读会被拒。
 *
 * 判据收敛为**精确等值**：不再用 `/acl|permission|denied/` 模糊兜底 —— 那个兜底会把
 * 别的权限类错误误标成「产物 ACL 两档」，掩盖后端契约的真实变化。未知 code 走既有
 * 8 码封闭集的默认文案（codegenErrorText），由日志排障。
 */
const CODEGEN_ACL_CODE = 'codegen-acl-blocked';
const CODEGEN_ACL_PRIVATE_CODE = 'codegen-acl-private';
const CODEGEN_ACL_TEXT = '录制产物读取被系统权限拒绝（ACL）：产物文件当前账号读不了。请把工作目录换到当前用户有权限的位置，或检查目录权限后重新录制。';
const CODEGEN_ACL_PRIVATE_TEXT = '录制产物权限收紧失败，已自动挪到应用私有目录：本次仍可回读使用，但请不要把该工作目录共享给其他账号。';
function looksLikeAclCode(code?: string): boolean {
  return code === CODEGEN_ACL_CODE || code === CODEGEN_ACL_PRIVATE_CODE;
}

/** start / status 的 data 里带 ACL 信息时，收敛成一处提示对象（正常回执 → null） */
type AclMeta = { aclCode?: 'codegen-acl-private' | 'codegen-acl-blocked'; aclBlocked?: boolean };
function aclNoticeOf(data?: AclMeta): { text: string; soft: boolean } | null {
  if (!data) return null;
  if (data.aclBlocked || data.aclCode === CODEGEN_ACL_CODE) {
    return { text: CODEGEN_ACL_TEXT, soft: false };
  }
  if (data.aclCode === CODEGEN_ACL_PRIVATE_CODE) {
    return { text: CODEGEN_ACL_PRIVATE_TEXT, soft: true };
  }
  return null;
}

/**
 * 1.40（方案 §3.2 决策 1）：组头摘要的**族前缀** —— 三分法语义的唯一文案源。
 *
 * 为什么需要它：入口导览（4 组、188px = 首屏 23.5%）在本批被删除（决策 3），
 * 而它承载的「验证类 / 编辑类 / 数据类」三分法**不能一起丢**。解法是把族语义搬进组头摘要：
 * 摘要行在**收起态仍然可见**，所以「这个组属于哪一类」不需要额外一块导览区。
 *
 * 为什么是常量而不是散在 5 处 JSX 里：族前缀与组 id 的对应关系必须一处定义，
 * 否则改一个组的归属要翻 5 个地方，且必然漂移（同 `authVerdictView` 的既有纪律）。
 */
const GROUP_FAMILY: Record<'el-table' | 'el-hit' | 'el-auth' | 'el-trial' | 'el-recordings', string> = {
  'el-table': '编辑类',
  'el-hit': '验证类',
  'el-auth': '验证类',
  'el-trial': '试跑类',
  'el-recordings': '试跑类',
};

/** 组头摘要的统一拼装：`族 · 具体内容`（族前缀永远在最前，收起后仍读得到三分法） */
function groupMeta(groupId: keyof typeof GROUP_FAMILY, detail: string): string {
  return `${GROUP_FAMILY[groupId]} · ${detail}`;
}

/**
 * 1.40（方案 §3.4 位置 4 / 契约 ADR-3 决策 1）：这条候选是不是「原写法带 exact」。
 *
 * 判据只有一条：`confidence === 'guess'` **且** `reason` 含 `exact`。
 * 为什么用 `reason` 而不是新字段：`reason` 是解析器已经写好的唯一真源
 * （`mapChain.textKeyConfidence` / `mapChain` 的 role 分支），加字段等于给
 * `ElementPasteCandidate` 开第二个「为什么是 guess」的入口，必然漂移。
 */
function isExactGuess(candidate: ElementPasteCandidate): boolean {
  return candidate.confidence === 'guess' && String(candidate.reason || '').includes('exact');
}

/**
 * 从 `uiRecordings` 派生元素的两列数据。
 *
 * **为什么不给元素加 `source` / `lastCheck` 字段**（裁定 A，队长已确认）：
 * 1. `cleanPageForWrite()` 是字段白名单——加字段就得同时改白名单，等于把 S1 刚修掉的
 *    「存一次页面字段被洗」重新开一个口子；
 * 2. 即便加了字段，写入方是录制页的 `saveToLibrary`（S4b，本片不改），新字段在落库时永远是
 *    `undefined` —— 两列恒空比没有更糟；
 * 3. 来源与校验时刻本来就**已经存在**：`UiStep.elementId` 指向元素，`UiRecording.check` 记着
 *    那次元素级校验。派生出来的值可追溯到具体录制与步骤，比影子字段更可信。
 *
 * 扫描**复用** `recorderModel.elementUsage()`（只读、唯一实现），不在这里另写一遍；
 * 且只按 `recordings` 的引用做一次 memo：`ElementLibTab` 会随每次按键重渲染，
 * 每次渲染全扫 20 份 × 300 步会把编辑手感拖垮。
 */
function buildMetaOf(recordings: UiRecording[], elements: PomElementRow[]): (el: PomElementRow) => ElementMeta {
  const byId = new Map<string, UiRecording>();
  for (const rec of recordings) byId.set(rec.id, rec);

  // 一次收集「哪些元素 id 被引用过」，再对每个 id 调一次 elementUsage（而不是 per-render 全扫）
  const used = new Map<string, ReturnType<typeof elementUsage>>();
  for (const rec of recordings) {
    const steps = Array.isArray(rec.steps) ? rec.steps : [];
    for (const step of steps) {
      const id = step && step.elementId;
      if (!id || used.has(id)) continue;
      used.set(id, elementUsage(recordings, id));
    }
  }

  const cache = new Map<string, ElementMeta>();
  return (el: PomElementRow): ElementMeta => {
    const id = String(el.id || '');
    if (!id) {
      // 历史元素没有 id：读端容错（`[C-110]`），谈不上被录制引用
      return { source: '手工添加', lastCheck: '未校验', sourceTitle: '这条元素没有 id（v1.34.0 及以前落库），不会被录制引用' };
    }
    const hit = cache.get(id);
    if (hit) return hit;

    const usages = used.get(id) || [];
    if (usages.length === 0) {
      const meta: ElementMeta = {
        source: '手工添加',
        lastCheck: '未校验',
        sourceTitle: '没有任何录制引用这条元素',
        lastCheckTitle: '没有被录制引用过，也就没有元素级校验记录',
      };
      cache.set(id, meta);
      return meta;
    }

    const labels: string[] = [];
    let bestAt = '';
    let total = 0;
    let passed = 0;
    for (const u of usages) {
      const label = `${u.recordingName} 第 ${u.stepIndex + 1} 步`;
      if (labels.indexOf(label) < 0) labels.push(label);
      const rec = byId.get(u.recordingId);
      const check = rec && rec.check;
      if (check && check.at && (!bestAt || check.at > bestAt)) {
        bestAt = check.at;
        total = check.total;
        passed = check.passed;
      }
    }

    const meta: ElementMeta = {
      source: labels.length === 1 ? labels[0] : `${labels[0]} 等 ${labels.length} 处`,
      sourceTitle: labels.join('\n'),
      lastCheck: bestAt ? `${shortAt(bestAt)} · 唯一命中 ${passed}/${total}` : '未校验',
      lastCheckTitle: bestAt
        ? `引用它的录制最近一次元素级校验：${checkSummaryText(passed, total)}`
        : '引用它的录制还没有出过校验报告',
    };
    cache.set(id, meta);
    return meta;
  };
}

function checkSummaryText(passed: number, total: number): string {
  return `唯一命中 ${passed} 条 / 共 ${total} 条（应用内只校验当页命中数，不等于 CI 通过）`;
}

/* ================================================================
   试跑（1.36.0 / B8）：`el:trial-run` 的四种状态
   ================================================================ */

/** 2026-11-28T02:03:04.000Z → 11-28 02:03（试跑结果面板的时间戳） */
function fmtTrialTime(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
}

// 工作目录的键定义在 pomModel（设置页也要读写它，见那里的注释：避免设置页把整个 codegen
// 组件树拉进自己的 chunk）；这里 re-export，保持既有 import 路径（含单测）可用。
export { EL_WORK_DIR_KEY };

export interface TrialState {
  /** `hit1` 命中 1 ／ `miss` 未命中 ／ `multi` 命中多个 ／ `skip` 未执行 ／ `fail` 可操作性检查失败 */
  key: 'hit1' | 'miss' | 'multi' | 'skip' | 'fail';
  label: string;
  detail: string;
  /** `.dev-tag` 的语义类（is-ok / is-error / is-warn / is-unknown） */
  cls: string;
}

/**
 * 把主进程的一条结果翻译成界面状态（纯函数，单测锁）。
 *
 * **三件「不是 0 命中」的事必须分得开**（`types.ts` 的 ElTrialItem 注释第 2 条 + `element-args.js` 的
 * `rowOf` 默认值）：
 * 1. `hit === 0` **且没有 `error`** → 选择器未命中（红）——页面上真的没有这个元素；
 * 2. `trial === 'skip'` **且带 `error`** → **未执行**（灰）：pw 链里有变量插值 / `filter({has})` /
 *    未知方法，或 items 段超时，白名单解析不了就不硬跑。**绝不能显示成 0 命中**
 *    （那是把「没验」说成「验了没中」）；
 * 3. `loginRequired` → 需要登录（黄），此时根本不该有结果行（见页面级横幅）。
 */
export function trialStateOf(item: ElTrialItem): TrialState {
  if (!trialSettled(item)) {
    return {
      key: 'skip',
      label: '未执行',
      detail: item.error || '这条定位器无法在应用内试跑（变量插值 / filter({has}) / 未知方法），请在 Playwright 里手验',
      cls: 'is-unknown',
    };
  }
  if (item.hit === 0) {
    return {
      key: 'miss',
      label: '选择器未命中',
      detail: item.error || '页面上没有匹配元素：检查定位器，或确认页面已经加载到目标状态',
      cls: 'is-error',
    };
  }
  if (item.hit > 1) {
    return {
      key: 'multi',
      label: `命中 ${item.hit} 个，请细化`,
      detail: item.error || '一次命中多个元素：生成物里的取第一个是巧合，缩小范围（加 filter / 更具体的 css）',
      cls: 'is-warn',
    };
  }
  return {
    key: item.trial === 'fail' ? 'fail' : 'hit1',
    label: '命中 1',
    detail: item.trial === 'fail'
      ? (item.error || '命中了，但可操作性检查没过（可能被遮挡 / 不可见 / 只读）')
      : `可见 ${item.visible ? '是' : '否'} · 可操作性检查 ${item.trial === 'ok' ? '通过' : '未做'}`,
    cls: item.trial === 'fail' ? 'is-warn' : 'is-ok',
  };
}

/* ================================================================
   页签②：元素库 → POM
   ================================================================ */

/**
 * 1.37.0（B9 / [E3]）：一次导入带回来的「待入库步骤」。
 *
 * 之所以还要在组件里留一份 state（而不是导入时一次写完就算）：
 * `ws:set` 是两次非原子调用（[C-119a] 已知限制），录制写失败时元素已经进库了 ——
 * 这时必须留一条**可重试**的路（用户点「保存页面」再写一次），否则步骤就静默丢了。
 *
 * t25 / R11：**被闸门拦下的原因必须记下来**，因为不同原因出路不同 ——
 * - `over-limit`（>300 步）：**重试永远不会成功**（保存页面不会减少步数），只能「放弃」；
 *   以前这种记录会永远躺在 `pending` 里、点保存每次都失败，是个死胡同；
 * - `dangling` / `write-failed`：可以靠「保存页面」重试；
 * - 三种状态都额外给「放弃这批步骤」出口（`discardPending`），不留永远存活的记录。
 */
interface PendingSteps {
  pageId: string;
  steps: UiStepRecord[];
  skipped: number;
  dropped: DroppedStep[];
  /** 上一次为什么没写成（决定横幅文案与「重试」是否可用） */
  blocked: 'over-limit' | 'dangling' | 'write-failed';
  /** 给人看的原因（主进程或校验器原话） */
  message: string;
}

/**
 * 生成告警列表（1.41.2 / SEC-R3-03）。
 *
 * 为什么单独抽成一个导出组件：`warnings` 的**正文**以前从来没到过界面
 * （只有一句「已生成，但有 N 条告警」），于是 SEC-03 的敏感提示、K-08 的截断告警、
 * R2-05 的保留名冲突对用户全都不存在。抽出来后「≥1 条可见 / 可关闭」能被单测直接断言，
 * 不用起 Electron 才能证。
 *
 * 展示口径照 `OpenApiTab.tsx` 的既有实现：一条一句、默认展开（折叠等于把缺口藏起来）、
 * 用 `dev-banner is-warn`（复用既有样式 token，不新造一套）。
 */
export function GenWarningsList({ warnings, onDismiss }: {
  warnings: string[];
  onDismiss: () => void;
}) {
  if (!warnings.length) return null;
  return (
    <div data-el="pom-gen-warnings" style={{ marginBottom: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
        <b className="text-sm">生成告警（{warnings.length} 条）</b>
        <button
          className="btn btn-ghost btn-sm"
          onClick={onDismiss}
          title="收起告警列表（不影响已生成的文件）"
          data-el="pom-gen-warnings-close"
        >
          <Icons.close size={13} /> 收起
        </button>
      </div>
      <div style={{ display: 'grid', gap: 6 }}>
        {warnings.map((w, i) => (
          <div className="dev-banner is-warn" key={`${i}-${w}`} data-el="pom-gen-warning-item">
            <Icons.bug size={14} />
            <div className="text-sm">{w}</div>
          </div>
        ))}
      </div>
      <div className="text-sm text-muted" style={{ marginTop: 6 }}>
        告警不阻断生成：按文字里说的改完再生成一次即可。
      </div>
    </div>
  );
}

/**
 * 元素库草稿 → 生成器入参（1.41.2 / A-03）。
 *
 * 为什么单独抽成一个**导出的纯函数**：它是「元素库 → 生成器」唯一的生产调用点，
 * 而 A-03 的缺陷正是这里**没传 `el.id`** —— 生成器 `keyOf` 因此恒退化到 `name|locator`，
 * 契约 D2-1 的「稳定锚点」在生产路径上完全空转（插入一条重名元素后，其余元素后缀整体漂移）。
 *
 * 抽出来之后「id 有没有透传」可以用**生产同一个函数**断言，而不是在测试里自造 id
 * 再调生成器 —— 那种断言只能证明生成器会用它，证明不了 UI 路径给了它。
 *
 * 其它字段的口径保持原样：
 * - `roleName` 只对 role 元素传（其余 kind 没有这个语义）；
 * - `methodName` 不在此归一（归一在写端做完，生成器里还会幂等地再归一一次兜底）。
 */
export function pomElementsOf(draft: PomPage): PomElement[] {
  return draft.elements.map((el) => ({
    // A-03：稳定锚点必须透传（`cleanPageForWrite` 已保证每条元素都有 id，取用成本为零）
    ...(el.id ? { id: el.id } : {}),
    name: el.name.trim(),
    locator: el.locator,
    kind: el.kind,
    ...(el.kind === 'role' ? { roleName: String(el.role ?? '').trim() } : {}),
    ...(String(el.methodName ?? '').trim() ? { methodName: String(el.methodName).trim() } : {}),
    // SEC-R3-04：备注只用于敏感片段提示（不进生成物），有值才传
    ...(String(el.note ?? '').trim() ? { note: String(el.note ?? '') } : {}),
  }));
}

/** 录制的名字：`录制 · 页面名 · 09-30 10:20`（≤80，`name` 的契约上限） */
function recordingNameOf(page: PomPage, iso: string): string {
  const head = `录制 · ${(page.name || '未命名页面').trim()}`;
  const t = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = Number.isNaN(t.getTime())
    ? ''
    : ` · ${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
  const full = `${head}${stamp}`;
  return full.length > 80 ? `${full.slice(0, 79)}…` : full;
}

export function ElementLibTab({
  addToast,
  ask,
  handoff,
  onHandoffConsumed,
}: {
  addToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
  ask: (opts: { title: string; message?: string; confirmText?: string; onOk: () => void }) => void;
  handoff?: TemplateHandoff | null;
  onHandoffConsumed?: () => void;
}) {
  const { items, save, loading } = useCollection<PomPage>('pomPages');
  /**
   * 录制集合：**读**它派生「来源 / 上次校验」两列；1.37.0 起**写**它也在这里
   * （导入录制步骤 → 与元素同一次保存的第二步，写序 `pomPages → uiRecordings`；反序会造出悬空
   * `elementId`，见 [C-119a]）。读失败时退回空数组：两列显示「手工添加 / 未校验」，不影响元素库本身。
   */
  const { items: recordings, save: saveRecordings } = useCollection<UiRecording>('uiRecordings');
  const [activeId, setActiveId] = useState('');
  const [draft, setDraft] = useState<PomPage | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [files, setFiles] = useState<GeneratedFile[]>([]);
  const [genErr, setGenErr] = useState('');
  /**
   * 1.41.2（SEC-R3-03）：生成告警**正文**（`generatePageObject` 的 `warnings: string[]`）。
   *
   * 以前只 `addToast('已生成，但有 N 条告警')` —— 用户看不到任何一条内容，
   * 于是「敏感片段提示」「退化告警」「保留名冲突」全都等于没做（SEC-03 的净效果是未实现）。
   * 现在落进面板里逐条渲染，可手动关闭（关掉只是收起，不影响已生成的文件）。
   */
  const [genWarnings, setGenWarnings] = useState<string[]>([]);
  const [savedAt, setSavedAt] = useState<Record<string, string>>({});
  /** 生成 POM 的基包（脚本模板可灌入；缺省 pages，与既有生成契约逐字一致） */
  const [packageName, setPackageName] = useState('pages');
  /** 上限裁剪提示（[C-25]：不许静默丢） */
  const [trimWarn, setTrimWarn] = useState('');
  /** 删除元素/删页面被引用拦下时的清单（不弹窗，见 `RefBlock`） */
  const [refBlock, setRefBlock] = useState<RefBlock | null>(null);
  /** 1.36.0（B6）：粘贴导入弹窗 */
  const [pasteOpen, setPasteOpen] = useState(false);
  /**
   * 1.39.0（契约 ③-16）：录制 `done`/可解析的 `cancelled` 后，自动打开「粘贴导入」时的预填文本。
   * 关闭弹窗即清空 —— 用户自己点「粘贴导入」进来必须仍是空框（1.38 行为不变）。
   */
  const [pasteInitialText, setPasteInitialText] = useState('');
  /** 解析规则帮助弹窗（PARSE_RULES 来自 pomModel，不 import hitPanelModel） */
  const [helpOpen, setHelpOpen] = useState(false);
  /** 录制产物 ACL 提示：private = 弱提示（可用），blocked = 强告警（拒绝回读） */
  const [codegenAcl, setCodegenAcl] = useState<{ text: string; soft: boolean } | null>(null);
  /** 录制产物逐条候选（解析成功即生成，勾选后一次写库，无需复制脚本文本） */
  const [recordCandidates, setRecordCandidates] = useState<{
    items: Array<{ key: string; candidate: ElementPasteCandidate; name: string; checked: boolean; duplicate: boolean }>;
    skipped: SkippedLine[];
    path: string;
  } | null>(null);
  /** 试跑结果是否已经写回库（同一次结果只写一次，重跑会复位） */
  const [trialApplied, setTrialApplied] = useState(false);
  /** 1.36.0（B8）：试跑（`el:trial-run`）—— 结果与忙碌态 */
  const [trialBusy, setTrialBusy] = useState(false);
  /**
   * 1.37.0（[E3]）：本次导入带回来的步骤（写失败时留着重试）；`null` = 没有待写的步骤。
   * 成功后立刻清空 —— 它只是「还没落库的那一份」，不是第二份真源。
   */
  const [pending, setPending] = useState<PendingSteps | null>(null);
  /**
   * 1.37.0（[E3]）「录完立刻校验」：刚导入的元素 id。
   *
   * 有这个 state 才能「导入确认后直接对刚入库的元素发起试跑」，不用用户再在 200 行的表里
   * 手选一遍（那正是这次需求的起点：不想手敲）。它只影响**试跑选哪几条**，不改任何数据。
   */
  const [justImported, setJustImported] = useState<{ ids: string[]; elements: number; steps: number } | null>(null);
  /** 1.37.0（[E2]）：登录态体检要用的工作目录（来自 localStorage，不进 vault） */
  const [workDir, setWorkDir] = useState('');
  useEffect(() => {
    try { setWorkDir(localStorage.getItem(EL_WORK_DIR_KEY) || ''); } catch { setWorkDir(''); }
  }, []);
  const [trial, setTrial] = useState<{
    at: string;
    /** 与「参与试跑的元素」一一对应的结果（顺序一致，空 = 需要登录 / 依赖缺失） */
    results: { item: ElTrialItem; el: PomElementRow; signature: string }[];
    loginRequired: boolean;
    message: string;
    truncated: boolean;
  } | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  /** 裁剪结果统一处理：横幅常显 + toast 一次，两处写入共用 */
  const noteTrim = (plan: PomWritePlan) => {
    if (!plan.dropped) return;
    setTrimWarn(plan.notice);
    addToast(plan.notice, 'info');
  };

  /* ================================================================
     1.39.0 · ③ 「录制」（`el:codegen-start/-status/-stop`）
     ----------------------------------------------------------------
     D1 判决：**立即返回 + 1000 ms 轮询**。所以这里只有「会话态 + 忙碌位」，
     没有「阻塞到关窗」的 await（那种写法刷新页面就留幽灵进程）。
     三条与主进程的约法（口径见 t7 的实现，不在这里重写）：
     1. `start` 回 `{runId, outputPath}`，**没有**第二个成功位；
     2. `status` 无会话时回 `success:false + code:'unknown-run'` —— 那是「普通态」，
        **不是**失败（不能弹错、不能当五值里的第六态）；
     3. `state` 是封闭五值 `running|done|cancelled|timeout|failed`；超时/被杀只在 status 侧，
        不另造 code（③-08a）。
     ================================================================ */

  type CodegenSession = {
    runId: string;
    state: ElCodegenState;
    outputPath?: string;
    error?: string;
    /** 后端在 ACL 异常时附带的降级信息（正常回执没有这两项） */
    aclCode?: 'codegen-acl-private' | 'codegen-acl-blocked';
    aclBlocked?: boolean;
    /** 1.43.0（A1）：failed 时的诊断对象（退出码 / 耗时 / 日志尾部 / 下一步） */
    failure?: ElCodegenFailure;
    /** 1.48.0：实际选中的录制引擎（running/done 恒有，无则空串；见 `ElCodegenStatusResult.via`） */
    via?: string;
    /** 1.48.0：实际使用的浏览器来源（running/done 恒有，无则空串；见 `ElCodegenStatusResult.channel`） */
    channel?: string;
  };
  const [codegen, setCodegen] = useState<CodegenSession | null>(null);
  /** 1.43.0（A1）：录制失败的诊断块（只在 `state:'failed'` 出现过；重新录制时清掉） */
  const [codegenFailure, setCodegenFailure] = useState<ElCodegenFailure | null>(null);
  /** start / stop 请求在飞（与 `state:'running'` 分开：那一个是会话态，这一个是请求态） */
  const [codegenBusy, setCodegenBusy] = useState(false);
  /** 通道未就绪（旧版本 / 单测里没桩）：按钮禁用并说明，点了不报错（③-08 的同款降级） */
  const [codegenMissing, setCodegenMissing] = useState(false);
  const [codegenErr, setCodegenErr] = useState('');
  /** `done/cancelled` 且脚本自检通过 → 待回灌的文本（不自动入库，Q4：回灌预览） */
  const [codegenDone, setCodegenDone] = useState<{ text: string; path: string } | null>(null);
  const codegenPollRef = useRef<number | null>(null);

  /**
   * 挂载：
   * 1. **存在性判断**（一个 typeof，不发业务 IPC）；
   * 2. **AR-01（③-03b，P1）恢复会话**：再调一次**空参** `el:codegen-status`。
   *
   * 为什么必须有这一步：用户点「录制」→ 浏览器窗口还开着 → 刷新渲染层（或切页签重挂载）→
   * 旧实现界面回「录制」普通态、无轮询，而主进程会话仍在跑并**持着桶锁**；此刻再点录制只会得到
   * `busy`，用户看到「点了没反应 + 说正在录制」这种自相矛盾的状态 —— 这就是「幽灵录制」。
   *
   * 两条口径（不许改）：
   * - `state === 'running'` → 进录制中态 + 起轮询（按钮变「停止录制」）；
   * - `unknown-run` / `success:false` / 抛错 → **普通态**，**不许**给 status 编一个 `idle` 出来
   *   （`state` 是封闭五值，没有 idle；见 `ElCodegenState` 注释），也不弹错。
   */
  useEffect(() => {
    const api = window.electronAPI;
    setCodegenMissing(typeof api?.elCodegenStart !== 'function');
    if (typeof api?.elCodegenStatus !== 'function') return;
    let alive = true;
    void (async () => {
      try {
        const r = await api.elCodegenStatus();
        if (!alive) return;
        if (!r || r.success === false || !r.data) return; // unknown-run 等 → 普通态（不报错）
        if (r.data.state !== 'running') return;           // 终态残留（进程重启后清理）→ 普通态
        // ⚠️ `el:codegen-status` 的回执**不含 runId**（`ElCodegenStatusResult` 只有 state/outputPath/error），
        // 所以刷新后拿不到 runId：轮询改用**空参**（主进程 `runId ? sessions.get(runId) : currentCodegenSession()`，
        // 空参 = 「当前会话」）。代价是这种情况下 `el:codegen-read` 也用不了（它必填 runId），
        // 读产物回退到 `readTextFile` —— 已在 `readCodegenOutput` 里写明。
        // `ElCodegenStatusResult.runId` 是 1.39 加的 additive 字段（评审 S-01 / AR2-01）：
        // 拿到就用它 —— 恢复出来的会话才能读产物（`el:codegen-read` 必填 runId）；
        // 拿不到（后端尚未返回）就按空参继续轮询，读产物时给固定文案（见 readCodegenOutput）。
        const recoveredRunId = r.data.runId || '';
        const recoveredAcl = r.data as typeof r.data & AclMeta;
        const recoveredNotice = aclNoticeOf(recoveredAcl);
        if (recoveredNotice) setCodegenAcl(recoveredNotice);
        setCodegen({
          runId: recoveredRunId, state: 'running', outputPath: r.data.outputPath, error: r.data.error,
          aclCode: recoveredAcl.aclCode, aclBlocked: recoveredAcl.aclBlocked,
          via: r.data.via, channel: r.data.channel,
        });
        startCodegenPolling(recoveredRunId);
      } catch { /* 通道异常按普通态处理：不许把「问不到」显示成「正在录制」 */ }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const stopPolling = () => {
    if (codegenPollRef.current !== null) {
      window.clearInterval(codegenPollRef.current);
      codegenPollRef.current = null;
    }
  };
  useEffect(() => stopPolling, []);

  /**
   * 录制产物的读取 —— **唯一路径**（第 2 轮评审 AR2-03 / 契约 v1.6 #2）。
   *
   * 演进（写清楚，别再把回退加回来）：
   * - 1.39 初版用 `readTextFile(outputPath)`：`TEXT_EXTS` 不含 `.js` → 恒回「只支持文本文件」、
   *   文本为空 → 界面误报「没有可解析的定位行」（S-01 的真因，把人引到错误的排查方向）；
   * - 随后加 `el:codegen-read`（只传 `runId`，路径由主进程按会话自记的 outputPath 取），
   *   但为兼容「主进程还没合并」保留了一段 `readTextFile` 回退；
   * - **现在回退已删**：两条读面 → 必然出现「同一现象两套错误码」，正是 S-01 的教训。
   *   通道没暴露 / 没有 runId / 没有产物，都给**固定且互不混用**的文案。
   *
   * 三条固定文案（**不许**复用「这批录制没有可解析的定位行」—— 那是「读到了但解析不出」）：
   * 1. 通道缺失：升级没到位；
   * 2. 没有 runId：会话句柄丢了（见 `ElCodegenStatusResult.runId` 的注释），只能重录；
   * 3. 主进程 `no-result` / `unknown-run` / `busy`：按 8 码封闭集分开给（busy 走 read 场景）。
   */
  const READ_TEXT = {
    noChannel: '录制产物读取通道未就绪：当前版本没有 el:codegen-read，更新到 1.39 后再试。',
    noRunId: '录制产物读不到：这一会话没有会话句柄（runId），无法定位产物。请重新录制一次（结束后会自动打开「粘贴导入」）。',
    failed: '读取录制产物失败。',
  } as const;

  const readCodegenOutput = async (
    runId: string,
  ): Promise<{ ok: true; text: string } | { ok: false; error: string; acl?: { text: string; soft: boolean } }> => {
    type ReadFn = (input: { runId: string }) => Promise<{
      success: boolean; data?: { text?: string; bytes?: number }; error?: string; code?: string;
    }>;
    const api = window.electronAPI as typeof window.electronAPI & { elCodegenRead?: ReadFn };
    // ① 唯一路径：主进程按会话记的 outputPath 读（渲染层**不传路径**）
    if (typeof api.elCodegenRead !== 'function') return { ok: false, error: READ_TEXT.noChannel };
    // ② 没有句柄就没法读：给固定文案（不是「解析不出」）
    if (!runId) return { ok: false, error: READ_TEXT.noRunId };
    try {
      const r = await api.elCodegenRead({ runId });
      if (r && r.success && r.data) return { ok: true, text: String(r.data.text || '') };
      // ACL 失败单列一条显著告警：不混进「8 码封闭集」，也不说成「没有可解析的定位行」
      if (looksLikeAclCode(r?.code)) {
        const aclCode = r?.code === CODEGEN_ACL_CODE ? CODEGEN_ACL_CODE : CODEGEN_ACL_PRIVATE_CODE;
        const notice = aclNoticeOf({ aclCode })!;
        return { ok: false, error: notice.text, acl: notice };
      }
      // ③ 失败按 8 码封闭集分开给；busy 用 read 场景那句（N6）
      return { ok: false, error: codegenErrorText(r?.code, r?.error || READ_TEXT.failed, 'read') };
    } catch (e) {
      return { ok: false, error: `读取录制产物失败：${e instanceof Error ? e.message : String(e)}` };
    }
  };
  /**
   * 终态处理（契约 ③-16）：`done` / `cancelled` **都要先自检再决定要不要开弹窗**。
   *
   * 三条口径（t11 补齐 t8 漏掉的 MUST）：
   * 1. `done` 且 `detectElementPaste(text).source === 'playwright-js'` → **自动打开**「粘贴导入」并
   *    **预填脚本全文**（`initialText`）。用户下一步就是点「识别」核对候选，取消 = 一条都不写库（Q4）；
   * 2. `cancelled` → 先 `looksLikePlaywrightScript` 自检：**通得过**就照样预填打开（用户主动结束
   *    但产物完整，这是常见路径）；**通不过**给固定文案「这批录制没有可解析的定位行」且
   *    **不打开弹窗**（不把一个必然 0 条的框推给用户）；
   * 3. 其余失败（读不到文件 / 非 Playwright 脚本）→ 错误横幅，不弹窗、不报「导入 0 条成功」。
   */
  const settleCodegen = async (s: CodegenSession) => {
    if (s.state !== 'done' && s.state !== 'cancelled') return;
    // start / status 回执里带过来的 ACL 降级信息：private 只提示可用，blocked 会在下面的 read 失败里再拦一次
    const sessionAcl = aclNoticeOf({ aclCode: s.aclCode, aclBlocked: s.aclBlocked });
    if (sessionAcl) setCodegenAcl(sessionAcl);
    const path = String(s.outputPath || '');
    if (!path) {
      setCodegenErr(s.state === 'cancelled'
        ? '录制已取消：没有生成脚本（没有可回灌的内容）。'
        : '录制结束但没有生成脚本：再录一次试试。');
      return;
    }
    try {
      // AR2-03：唯一读取路径（只传 runId，路径由主进程按会话记的 outputPath 取）
      const read = await readCodegenOutput(s.runId);
      if (!read.ok) {
        if (read.acl) setCodegenAcl(read.acl);
        else setCodegenErr(read.error);
        return;
      }
      const text = read.text;
      // `source` 一律由既有解析器判定（③-06：MUST NOT 新写一套 codegen 解析）
      const hit = text ? detectElementPaste(text) : null;
      const parseable = !!text && looksLikePlaywrightScript(text) && !!hit && hit.source === 'playwright-js';
      if (!parseable) {
        // cancelled 与 done 用同一句可核对的文案（「没有可解析的定位行」是事实，不是猜测）
        setCodegenErr('这批录制没有可解析的定位行（不是 Playwright 脚本或内容为空），先不导入了。');
        return;
      }
      // Task #4 / ⑤：直接复用 elementPaste 的逐条解析器生成候选，
      // 不再让用户「复制脚本文本 → 粘贴导入」走一遍手工环节。
      const report = parsePlaywrightReport(text);
      if (!report.candidates.length) {
        setCodegenErr('这批录制没有可解析的定位行（解析后候选为 0），先不导入了。');
        return;
      }
      const existingKeys = new Set((draft?.elements || []).map((el) => `${normalizeLocatorKind(el.kind)}|${String(el.locator || '').trim()}`));
      const candidateRows = report.candidates.map((c, i) => {
        const duplicate = existingKeys.has(`${normalizeLocatorKind(c.kind)}|${String(c.locator || '').trim()}`);
        return {
          key: String(i),
          candidate: c,
          name: c.name,
          checked: c.confidence !== 'unknown' && !duplicate,
          duplicate,
        };
      });
      setCodegenErr('');
      setCodegenAcl(null);
      setRecordCandidates({ items: candidateRows, skipped: report.skippedLines, path });
      setCodegenDone({ text, path });
      const picked = candidateRows.filter((row) => row.checked).length;
      addToast(`录制完成：已解析出 ${candidateRows.length} 条候选（默认勾选 ${picked} 条），确认后一次写库`, 'success');
    } catch (e) {
      setCodegenErr(`读取录制产物失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /** R10：连续失败上限——到点就停轮询并给可见提示，**不许**每秒重试到组件卸载 */
  const POLL_MAX_FAILURES = 5;
  const pollFailRef = useRef(0);
  /** R10：同一 runId 只 settle 一次（stop 手动探 + 1000ms 定时器可并发拿到同一个终态） */
  const settledRunIdRef = useRef('');

  const pollOnce = async (runId: string) => {
    try {
      const r = await window.electronAPI.elCodegenStatus({ runId });
      // 无会话 / 会话已清理：**普通态**（captain 口径：不许当成失败弹错）
      if (!r || r.success === false || !r.data) {
        if (r && r.code === 'unknown-run') { stopPolling(); setCodegen(null); return; }
        // R10 ①：其它失败（含 IPC 抛错）计入连续失败，到上限就停，避免「每秒重试到卸载」
        pollFailRef.current += 1;
        if (pollFailRef.current >= POLL_MAX_FAILURES) {
          stopPolling();
          setCodegenErr(`录制状态查不到（连续 ${POLL_MAX_FAILURES} 次失败）：` + (r?.error || '通道无响应') + '。可到「打开日志目录」里看主进程日志。');
        }
        return;
      }
      pollFailRef.current = 0;
      const aclRaw = r.data as typeof r.data & AclMeta;
      const aclNotice = aclNoticeOf(aclRaw);
      if (aclNotice) setCodegenAcl(aclNotice);
      const next: CodegenSession = {
        // 回执不带 runId：沿用已知的那个（刷新恢复的会话是空串）
        runId: runId, state: r.data.state, outputPath: r.data.outputPath, error: r.data.error,
        aclCode: aclRaw.aclCode, aclBlocked: aclRaw.aclBlocked,
        // 1.43.0（A1）：失败诊断（只有 failed 时才带）
        failure: (r.data as { failure?: ElCodegenFailure }).failure,
        // 1.48.0：引擎/浏览器来源（running/done 恒有，无则空串；失败态后端不带 → undefined）
        via: r.data.via, channel: r.data.channel,
      };
      setCodegen(next);
      // 1.43.0（A1）：失败时**必须**把原因摆出来 —— 1.42 之前这里什么都不显示，
      // 用户看到的是「点了录制，窗口没出来，也没报错」。文案取主进程给的那句（已按 ③-03 去掉路径）。
      if (next.state === 'failed') {
        setCodegenFailure(next.failure ?? null);
        setCodegenErr(next.error || '录制进程异常退出：原因见下方诊断。');
      }
      if (next.state !== 'running') {
        stopPolling();
        // R10 ②：终态只处理一次（同一个会话重复到达 ⇒ 直接忽略）。
        // 刷新恢复的会话没有 runId，用 outputPath 兜底当键（同一会话的产物路径唯一）。
        const settleKey = next.runId || ('path:' + String(next.outputPath || ''));
        if (settledRunIdRef.current === settleKey) return;
        settledRunIdRef.current = settleKey;
        void settleCodegen(next);
      }
    } catch (e) {
      pollFailRef.current += 1;
      if (pollFailRef.current >= POLL_MAX_FAILURES) {
        stopPolling();
        setCodegenErr(`录制状态查不到（连续 ${POLL_MAX_FAILURES} 次失败）：${e instanceof Error ? e.message : String(e)}`);
      }
      /* 未到上限：下一次再试；终态由主进程保证不会回退成 running（③-09） */
    }
  };

  const startCodegenPolling = (runId: string) => {
    stopPolling();
    pollFailRef.current = 0;
    settledRunIdRef.current = '';
    codegenPollRef.current = window.setInterval(() => { void pollOnce(runId); }, 1000);
  };

  const startRecording = async () => {
    const url = String(draft?.baseUrl || '').trim();
    // ③-15：地址为空 / 非 http(s) → toast + **不发起 IPC**（这里只挡「非空但格式不对」，
    // 空值那档按钮已经 disabled，原因写在按钮下方一行，不靠 tooltip）
    if (!codegenUrlOk(url)) {
      addToast('页面地址为空或不是 http(s)，先填 baseUrl 再录制', 'error');
      return;
    }
    const api = window.electronAPI;
    if (typeof api?.elCodegenStart !== 'function') {
      setCodegenMissing(true);
      return;
    }
    setCodegenBusy(true);
    setCodegenErr('');
    setCodegenDone(null);
    // 1.43.0（A1）：上一轮的失败诊断不能跟到这一轮（否则新手一开录就看见旧报错）
    setCodegenFailure(null);
    try {
      const dir = (() => { try { return localStorage.getItem(EL_WORK_DIR_KEY) || ''; } catch { return ''; } })();
      const r = await api.elCodegenStart(dir ? { url, workDir: dir } : { url });
      if (!r || r.success === false || !r.data) {
        // ③-08a：`code` 只表示「这次调用没办成」，文案按 8 个封闭错误码给处置提示
        setCodegenErr(codegenErrorText(r?.code, r?.error));
        addToast(codegenErrorText(r?.code, r?.error), 'error');
        return;
      }
      const aclRaw = r.data as typeof r.data & AclMeta;
      const aclNotice = aclNoticeOf(aclRaw);
      if (aclNotice) setCodegenAcl(aclNotice);
      const session: CodegenSession = {
        runId: r.data.runId, state: 'running', outputPath: r.data.outputPath,
        aclCode: aclRaw.aclCode, aclBlocked: aclRaw.aclBlocked,
        // 1.48.0：`ElCodegenStartResult` 不带 via/channel（那是 status 回执的字段），
        // 这里的首轮 status 轮询（startCodegenPolling 起、约 1s 后）会把它们补进 state。
      };
      setCodegen(session);
      startCodegenPolling(r.data.runId);
    } catch (e) {
      const msg = `录制启动失败：${e instanceof Error ? e.message : String(e)}`;
      setCodegenErr(msg);
      addToast(msg, 'error');
    } finally {
      setCodegenBusy(false);
    }
  };

  const stopRecording = async () => {
    const api = window.electronAPI;
    if (typeof api?.elCodegenStop !== 'function') { setCodegenMissing(true); return; }
    setCodegenBusy(true);
    try {
      const r = await api.elCodegenStop(codegen?.runId ? { runId: codegen.runId } : undefined);
      // ③-10：无会话 / 已结束 → `{success:true,data:{}}`，不算错
      if (r && r.success === false && r.code !== 'unknown-run') {
        const msg = codegenErrorText(r.code, r.error);
        setCodegenErr(msg);
        addToast(msg, 'error');
        return;
      }
      // 状态由轮询收口（③-13 硬约束③：优雅等待期间仍报 running，不跳态）
      if (codegen?.runId) void pollOnce(codegen.runId);
    } catch (e) {
      const msg = `停止录制失败：${e instanceof Error ? e.message : String(e)}`;
      setCodegenErr(msg);
      addToast(msg, 'error');
    } finally {
      setCodegenBusy(false);
    }
  };

  const codegenRunning = codegen?.state === 'running';
  /** 按钮不可用的原因（**必须可见**：Chromium 下原生 disabled 不派发指针事件，tooltip 不会弹） */
  const codegenWhy: '' | 'no-url' | 'busy' | 'channel-missing' =
    codegenMissing ? 'channel-missing'
      : codegenBusy ? 'busy'
        : codegenRunning ? ''
          : !String(draft?.baseUrl || '').trim() ? 'no-url'
            : '';
  const CODEGEN_WHY_TEXT: Record<string, string> = {
    'no-url': '先填「页面地址（baseUrl）」：录制要用它当起始地址。',
    busy: '正在处理上一次请求，等它返回再点。',
    'channel-missing': '录制通道未就绪：当前版本没有 el:codegen-start，更新到 1.39 后可用。',
  };
  /**
   * 1.48.0（录制引擎增强 · 契约 §9 additive）：把「用哪个引擎 / 哪个浏览器录的」翻成一句人话。
   * 优先级：channel（chrome/msedge）最具体 → 否则按 via（jar / node-local / node-global）。
   * 无 via 也无 channel（undefined 或两者皆空）→ 返回空串，**整行不渲染**（不制造噪音）。
   */
  const codegenEngineLabel = (() => {
    const via = codegen?.via;
    const channel = codegen?.channel;
    if (channel === 'chrome') return '用系统 Chrome 录制';
    if (channel === 'msedge') return '用系统 Edge 录制';
    if (via === 'jar') return '走本机 Playwright jar';
    if (via === 'node-local') return '本机 Node Playwright';
    if (via === 'node-global') return '全局 Node Playwright';
    return '';
  })();

  /* 1.39.0（契约 ②-18）：有数据才出现的两组，无数据时把键复位到默认值（不留脏状态） */
  useEffect(() => { if (!trial) clampPanel('el-trial'); }, [trial]);


  /**
   * 首次读完库后自动选中第一条。
   *
   * 判据是「**还没有草稿**」，不是「activeId 不在 items 里」——后者会把刚点「新建页面」
   * 得到的那份未保存草稿当成「已被删除」再清空（新建时 items 里当然没有它），
   * 表现是点了新建什么都不出来。删除页面的清理在 removePage 里显式做。
   */
  useEffect(() => {
    if (loading || draft) return;
    const first = items[0];
    if (!first) return;
    setActiveId(first.id);
    // 1.37.0（S3 / [A0-3] ②）：读库投影先归一 kind —— 老记录缺 kind 时下拉显示 `css` 且可保存，
    // 不归一的话 `<select value={undefined}>` 匹配不到任何 option，界面看起来像「类型丢了」。
    setDraft(normalizePageKinds({ ...first, elements: first.elements.map((e) => ({ ...e })) }));
  }, [loading, items, draft]);

  const select = (p: PomPage) => {
    setActiveId(p.id);
    setDraft(normalizePageKinds({ ...p, elements: p.elements.map((e) => ({ ...e })) }));
    setErr('');
    setFiles([]);
    setGenErr('');
  };

  const createPage = () => {
    if (items.length >= MAX_PAGES) {
      addToast(`最多 ${MAX_PAGES} 个页面，先删几个再建`, 'error');
      return;
    }
    const p = blankPage();
    setActiveId(p.id);
    setDraft(p);
    setErr('');
    setFiles([]);
  };

  const patchDraft = (patch: Partial<PomPage>) => setDraft((prev) => (prev ? { ...prev, ...patch } : prev));

  /** 脚本模板「填入配置」：只灌 className / baseUrl / packageName，不替用户点生成 */
  useEffect(() => {
    if (!handoff || handoff.targetKey !== 'java-playwright-pom') return;
    const d = handoff.defaults || {};
    const patch: Partial<PomPage> = {};
    if (d.className) patch.className = d.className;
    if (d.baseUrl) patch.baseUrl = d.baseUrl;
    if (Object.keys(patch).length) setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
    if (d.packageName) setPackageName(d.packageName);
    onHandoffConsumed?.();
  }, [handoff, onHandoffConsumed]);

  /**
   * 两列的派生数据。**memo 只跟 `recordings` 走**（不含 `draft`）：
   * `buildMetaOf` 返回的是「按元素 id 查表」的闭包，元素表每敲一个字都重渲染也不重扫。
   */
  const metaOf = useMemo(() => buildMetaOf(recordings, draft ? draft.elements : []), [recordings, draft]);

  /**
   * t25 / A-05：**本页录制的列表**（只读）。
   *
   * 为什么加这一块：契约 §5.7（M12）要求「单条超 1536 KB 时在该条右侧展示逐字文案」，
   * 而这个界面此前根本没有录制列表 —— 文案函数于是成了死代码，验收判据「按文本能查到节点」
   * 永远是假绿。这里以 `pageId` 过滤到当前页（老录制没有 `pageId` 时退回「全部」，宁可多列也不漏提示）。
   */
  const pageRecordings = useMemo(() => {
    const all = Array.isArray(recordings) ? recordings : [];
    if (!draft) return [];
    const own = all.filter((rec) => {
      const pid = (rec as { pageId?: string }).pageId;
      return pid ? pid === draft.id : true;
    });
    return own;
  }, [recordings, draft]);

  /* 1.39.0（契约 ②-18）：本页录制组无数据时把键复位到默认（不收着一个不存在的组的展开态） */
  useEffect(() => { if (!pageRecordings.length) clampPanel('el-recordings'); }, [pageRecordings.length]);

  /** 1.39.0（契约 ②-03b）：`el-auth` 组头摘要的事实来源（由 `AuthCheckPanel` 上抛，见其 `onSummary`） */
  const [authSummary, setAuthSummary] = useState<AuthSummary>({});

  /**
   * 1.40（方案 §3.2 决策 1）：`el-hit` 组头摘要的事实来源 —— 与 `el-auth` **同一套上抛机制**
   * （由 `HitTestPanel` 的 `onSummary` 给，文案真源是 `hitPanelModel.hitSummaryOf`）。
   *
   * 为什么不在父组件自己算：点验的 `busy / fail / result / session` 四个事实全在
   * `HitTestPanel` 内部 state 里（`ElGroup` 常挂、不卸载，见 elGroup 文件头）。父组件拿不到，
   * 也不该拿 —— `el:trial-run` 那种「把状态提到父层」的改法会把 12 态判定拆成两处。
   *
   * 默认值 `未点验` 与 `hitSummaryOf(hitViewOf({}))` 的输出**必须一致**（同一个初始态两处写法会漂移）；
   * 面板挂载后第一帧就会用 `onSummary` 覆写一次，这里只是首帧不闪。
   */
  const [hitMeta, setHitMeta] = useState('未点验');
  const onHitSummary = useCallback((detail: string) => {
    // 值不变就不 set：`HitTestPanel` 的 effect 依赖 detail 字符串，父层无谓重渲染没必要
    setHitMeta((prev) => (prev === detail ? prev : detail));
  }, []);

  const patchElement = (index: number, patch: Partial<PomElementRow>) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const elements = prev.elements.map((el, i) => (i === index ? { ...el, ...patch } : el));
      return { ...prev, elements };
    });
  };

  /**
   * 1.36.0（B8）：试跑（`el:trial-run`）—— **本批唯一的写入方**，也是 `hitCount/checkedAt`
   * 这两个字段存在的全部理由（裁定 Z10：没有写入方的字段不加）。
   *
   * 四条硬约束（对应裁定 §十二）：
   * 1. 工作目录从 **localStorage** 取（`EL_WORK_DIR_KEY`），不进 vault；没选目录就明说，不静默失败；
   * 2. 只把「能跑」的元素发下去（≤ 20 条，与主进程上限一致），`kind=role` 带 `roleName`；
   * 3. `loginRequired` 时**不写任何 hitCount**（页面根本没打开，写 0 就是把「没验」说成「没中」）；
   * 4. `trial === 'skip'` 时同样不写 hitCount —— 只在**真跑过**（ok / fail）时才回填。
   */
  const runTrial = async (onlyIds?: string[]) => {
    if (!draft) return;
    const active = draft.elements;
    if (!active.length) {
      addToast('这个页面还没有元素，先加元素再试跑', 'error');
      return;
    }
    let dir = '';
    try { dir = localStorage.getItem(EL_WORK_DIR_KEY) || ''; } catch { dir = ''; }
    if (!dir) {
      setTrial({ at: new Date().toISOString(), results: [], loginRequired: false, truncated: false,
        message: '还没选 Playwright 工作目录：去「设置 → 数据与备份 → Playwright 工作目录」选一个，再回来点试跑' });
      addToast('还没选 Playwright 工作目录（设置 → 数据与备份）', 'error');
      return;
    }
    if (!draft.baseUrl) {
      addToast('这个页面还没填「页面地址（baseUrl）」，试跑不知道打开哪个页面', 'error');
      return;
    }
    // 「录完立刻校验」：给了 id 集合就只跑这几条（刚导入的元素），没给就是整页
    const scoped = onlyIds && onlyIds.length
      ? active.filter((el) => onlyIds.indexOf(String(el.id || '')) >= 0)
      : active;
    if (!scoped.length) {
      addToast('这些元素已经不在这个页面里了（试跑没发出去）', 'error');
      return;
    }
    const picked = scoped.slice(0, 20);
    setTrialApplied(false);
    const items: ElTrialInputItem[] = picked.map((el) => ({
      kind: el.kind,
      locator: el.locator,
      // t26（AR-4 组件侧的第三处，与 HitTestPanel / 生成器同口径 `String(x).trim()`）：
      // 这里原来写 `String(el.role || '')` —— 用户在元素表里敲 ` 提交 ` 时，
      // 试跑会把带空格的可访问名发下去，Playwright 的 `getByRole(name)` 是全等匹配 → 必然 0 命中，
      // 而界面报「选择器未命中」（[A0-6] 那类最难排查的假红）。三处必须同一个口径。
      ...(el.kind === 'role' ? { roleName: String(el.role ?? '').trim() } : {}),
      ...(el.name ? { name: el.name } : {}),
    }));
    setTrialBusy(true);
    try {
      const r = await window.electronAPI.elTrialRun({
        dir, url: draft.baseUrl, items, withStyle: false,
      });
      const now = new Date().toISOString();
      if (!r.success || !r.data) {
        // 依赖缺失 / 参数被拦：主进程给的是固定文案，原样显示（不改写成「未命中」）
        setTrial({ at: now, results: [], loginRequired: false, truncated: false,
          message: r.error || '试跑失败：主进程没有返回结果' });
        addToast(r.error || '试跑失败', 'error');
        return;
      }
      const data = r.data;
      const rows = data.results
        .map((item, i) => {
          const el = picked[i];
          return el ? { item, el, signature: trialSignature(el) } : null;
        })
        .filter((x): x is { item: ElTrialItem; el: PomElementRow; signature: string } => !!x);
      setTrial({
        at: now,
        results: rows,
        loginRequired: !!data.loginRequired,
        truncated: !!data.truncated,
        message: data.message || '',
      });
      // Task #4 / ④：结果只进「试跑结果」面板；写回元素库要用户显式点按钮，
      // 且只覆盖 hitCount / checkedAt（见 writebackTrial），绝不碰人工编辑的定位器。
      if (data.loginRequired) {
        addToast('已打开登录页：登录完成后会自动继续', 'info');
      } else if (data.truncated) {
        addToast('试跑到预算上限提前结束：已完成的部分照回，剩下的请再试一次', 'info');
      } else {
        addToast(`试跑完成：${rows.length} 条，用时 ${data.ms} ms`, 'success');
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setTrial({ at: new Date().toISOString(), results: [], loginRequired: false, truncated: false,
        message: `试跑调用失败：${msg}` });
      addToast(`试跑调用失败：${msg}`, 'error');
    } finally {
      setTrialBusy(false);
    }
  };

  const addElement = () => {    if (!draft) return;
    if (draft.elements.length >= MAX_ELEMENTS) {
      addToast(`单个页面最多 ${MAX_ELEMENTS} 个元素`, 'error');
      return;
    }
    // [C-110]：新建元素时就把 id 定下来（写端必填），不要等保存才生成 —— 否则同一次编辑
    // 在不同保存轮次会拿到不同 id，引用它的录制步骤（UiStep.elementId）就漂了。
    patchDraft({ elements: [...draft.elements, blankElement()] });
  };

  const removeElement = (index: number) => {
    if (!draft) return;
    const el = draft.elements[index];
    if (!el) return;
    const id = String(el.id || '');
    /**
     * 删元素前先查引用（`canDeleteElement(recordings, elementId)`，注意参数顺序是**录制在前**）。
     *
     * 没引用 → 照旧直接删（**不能一律拒绝**：那样用户永远删不掉元素，是另一种坏）。
     * 有引用 → 不删、不弹确认，直接把「谁在用」列出来。
     */
    const gate = canDeleteElement(recordings, id);
    if (!gate.ok) {
      setRefBlock({
        kind: 'element',
        title: `不能删除「${el.name || '未命名元素'}」：它还在被引用`,
        lines: gate.used.map((u) => `${el.name || '未命名元素'}：${u.recordingName} 第 ${u.stepIndex + 1} 步`),
      });
      addToast(`不能删除「${el.name || '未命名元素'}」：${describeUsage(gate.used)}；删掉会让这些步骤指不到元素`, 'error');
      return;
    }
    setRefBlock(null);
    patchDraft({ elements: draft.elements.filter((_, i) => i !== index) });
  };

  /**
   * 1.37.0（[E3]）：把一次解析出来的录制步骤写进 `uiRecordings`。
   *
   * **只能在 `pomPages` 写成功之后调用**（写序固定，[C-119a]）——反序会造出悬空 `elementId`。
   * 四道闸门，每一道都**阻断保存并说清原因**，不静默裁剪：
   * 1. 单条 >300 步 → 拒绝（录制是用户刚做的动作，丢了必须让他知道，契约 §5.7）；
   * 2. `checkStepRefs` → 有悬空引用就拒绝（指出是第几步、哪个元素）；
   * 3. `trimRecordingsForWrite` → 超 20 条 /1536 KB 时从最旧丢，但**钉住刚保存的这条**；
   * 4. 写失败 → 把这份步骤留在 `pending` 里，用户点「保存页面」可以重试（元素已经进库了）。
   *
   * t25 / R11：返回值从 `boolean` 改成**带原因的联合**——调用方要据此决定这条 pending 能不能重试。
   * `over-limit` 是**永久性**的（保存页面不会让 300 步变少），只能放弃；把它当成普通失败留着，
   * 用户点多少次保存都会失败，等于一条永远存活的僵尸记录。
   */
  const writeRecording = async (
    page: PomPage,
    payload: { steps: UiStepRecord[]; skipped: number },
  ): Promise<{ ok: true } | { ok: false; blocked: PendingSteps['blocked']; message: string }> => {
    if (!payload.steps.length) return { ok: true };

    if (payload.steps.length > MAX_STEPS) {
      const msg = tooManyStepsText(payload.steps.length);
      setErr(msg);
      addToast(msg, 'error');
      return { ok: false, blocked: 'over-limit', message: msg };
    }

    const refs = checkStepRefs(payload.steps, page);
    if (!refs.ok) {
      setErr(refs.message);
      addToast(refs.message, 'error');
      return { ok: false, blocked: 'dangling', message: refs.message };
    }

    const now = new Date().toISOString();
    const rec: UiRecordingRecord = {
      id: newId('rec-'),
      name: recordingNameOf(page, now),
      pageId: page.id,
      // [C-119] 第 5 款：入库前脱敏（丢 userinfo、query 白名单、#fragment 整段丢）
      baseUrl: sanitizeUrl(page.baseUrl),
      startedAt: now,
      updatedAt: now,
      steps: payload.steps,
    };

    const plan = trimRecordingsForWrite([...recordings, rec], rec.id);
    const r = await saveRecordings(plan.items as unknown as UiRecording[]);
    if (!r.success) {
      const msg = r.error || '录制保存失败（元素已进库，点「保存页面」可重试）';
      addToast(msg, 'error');
      return { ok: false, blocked: 'write-failed', message: msg };
    }
    if (plan.dropped) addToast(plan.notice, 'info');
    return { ok: true };
  };

  /**
   * 1.36.0（B6）：把粘贴导入的行写进当前页面；1.37.0（[E3]）同一次里把步骤也写进去。
   *
   * **唯一写入路径**（渲染层契约 §6.2）：合并草稿 → `validatePage` → `cleanPageForWrite`
   * （字段白名单，透传 id / source）→ `trimPagesForWrite`（上限裁剪，钉住刚保存的这条）→ `save`
   * （就是 `useCollection('pomPages')` 那一条 `ws:set`），然后才写 `uiRecordings`。
   * **不新开写库通道、不新增 IPC**。
   */
  const importPasted = async (payload: PasteImportPayload): Promise<boolean> => {
    const rows = payload.rows;
    if (!draft || !rows.length) return false; // 认不出/没勾 → 一条都不写
    const merged: PomPage = {
      ...draft,
      elements: [...draft.elements, ...rows].slice(0, MAX_ELEMENTS),
    };
    const message = validatePage(merged, items);
    if (message) {
      setErr(message);
      addToast(message, 'error');
      return false;
    }
    setErr('');
    setBusy(true);
    try {
      const clean = cleanPageForWrite(merged);
      const exists = items.some((p) => p.id === clean.id);
      const next = exists ? items.map((p) => (p.id === clean.id ? clean : p)) : [clean, ...items];
      const plan = trimPagesForWrite(next, clean.id);
      const r = await save(plan.items); // ① pomPages
      noteTrim(plan);
      if (!r.success) {
        setErr(r.error || '导入失败');
        addToast(r.error || '导入失败', 'error');
        return false;
      }
      setDraft(clean);
      setActiveId(clean.id);

      // ② checkStepRefs ③ uiRecordings —— 顺序不许反（[C-119a]）
      const w = await writeRecording(clean, { steps: payload.steps, skipped: payload.skipped });
      setPending(w.ok ? null : {
        pageId: clean.id,
        steps: payload.steps,
        skipped: payload.skipped,
        dropped: payload.dropped,
        blocked: w.blocked,
        message: w.message,
      });

      const importedIds = rows.map((row) => String(row.id || '')).filter(Boolean);
      setJustImported({
        ids: importedIds,
        elements: rows.length,
        steps: w.ok ? payload.steps.length : 0,
      });

      addToast(
        payload.steps.length && w.ok
          ? `已导入 ${rows.length} 条元素 + ${payload.steps.length} 步录制`
          : `已导入 ${rows.length} 条元素（还要点「保存页面」才会写进加密库）`,
        'success',
      );
      if (payload.skipped) addToast(`另有 ${payload.skipped} 步未入库（本版只入库 navigate / click / fill）`, 'info');
      if (payload.dropped.length) addToast(`${payload.dropped.length} 步因对应元素未导入而未保存`, 'info');
      return true;
    } finally {
      setBusy(false);
    }
  };

  /**
   * Task #4 / ⑤：录制产物候选 → 一次写库。
   *
   * `importPasted` 仍是唯一写入路径（pomPages → uiRecordings、写失败重试、id 透传全不动），
   * 这里只负责把「勾选 + 改名」翻译成 `PasteImportPayload`。Playwright codegen 脚本没有
   * steps 序列，所以 steps 为空；DevTools Recorder 的手动粘贴导入另走 PasteImportDialog，
   * 那条路径的 steps 与重试逻辑完全保留。
   */
  const importRecordCandidates = async () => {
    if (!recordCandidates) return;
    const picked = recordCandidates.items.filter((row) => row.checked);
    if (!picked.length) {
      addToast('一条都没勾：没有写入元素库', 'info');
      return;
    }
    const rows: PomElementRow[] = picked.map(({ candidate, name }) => ({
      ...blankElement(),
      name: String(name || candidate.name).trim() || candidate.name,
      locator: candidate.locator,
      kind: candidate.kind,
      ...(candidate.kind === 'role' ? { role: String(candidate.role ?? '') } : {}),
      source: 'paste',
    }));
    const ok = await importPasted({ rows, steps: [], dropped: [], skipped: 0 });
    if (ok) setRecordCandidates(null);
  };

  /**
   * t25 / R11：放弃「待写入步骤」。
   *
   * 只清掉这份内存里的记录（元素与已保存的页面都不受影响）——**这是 pending 的第三个出口**：
   * 可重试的走「重试」，永久拦截的（>300 步）走这里，两者都不会留下永远存活的僵尸记录。
   */
  const discardPending = () => {
    if (!pending) return;
    const n = pending.steps.length;
    setPending(null);
    addToast(`已放弃这 ${n} 步录制（元素与页面不受影响）`, 'info');
  };

  /**
   * 唯一的 pomPages 落盘动作（保存页面 / 试跑写回共用）。
   *
   * 写失败时 `useCollection.save()` 已 reload 回滚内存，这里不另造第二条写库路径；
   * `cleanPageForWrite` 的白名单透传 id 与试跑字段也一处收口。
   */
  const persistPage = async (page: PomPage, okText: string): Promise<boolean> => {
    const message = validatePage(page, items);
    if (message) {
      setErr(message);
      addToast(message, 'error');
      return false;
    }
    setErr('');
    setBusy(true);
    try {
      const clean: PomPage = cleanPageForWrite(page);
      const exists = items.some((p) => p.id === clean.id);
      const next = exists ? items.map((p) => (p.id === clean.id ? clean : p)) : [clean, ...items];
      const plan = trimPagesForWrite(next, clean.id);
      const r = await save(plan.items);
      noteTrim(plan);
      if (!r.success) {
        setErr(r.error || '保存失败');
        addToast(r.error || '保存失败', 'error');
        return false;
      }
      setDraft(clean);
      setActiveId(clean.id);
      addToast(okText, 'success');
      return true;
    } finally {
      setBusy(false);
    }
  };

  const savePage = async () => {
    if (!draft) return;
    const exists = items.some((p) => p.id === draft.id);
    const ok = await persistPage(draft, exists ? '页面已更新' : '页面已保存到加密库');
    if (!ok || !draft) return;

    // 1.37.0（[E3]）：上一次导入的步骤还没落库（写失败 / 被闸门拦下）→ 这里重试，写序仍是先页面后录制
    if (pending && pending.pageId === draft.id) {
      // t25 / R11：`over-limit` 是永久性拦截（保存页面不会让步数变少），重试只会再失败一次 —— 直接告诉用户去放弃
      if (pending.blocked === 'over-limit') {
        addToast(`${tooManyStepsText(pending.steps.length)}；这条待写入记录不会自己消失，请点「放弃这批步骤」`, 'error');
        return;
      }
      const clean = cleanPageForWrite(draft);
      const w = await writeRecording(clean, { steps: pending.steps, skipped: pending.skipped });
      if (w.ok) {
        setPending(null);
        addToast(`补写了 ${pending.steps.length} 步录制`, 'success');
      } else {
        // 失败原因可能变了（比如元素刚被删 → 从 write-failed 变 dangling）：同步记下来
        setPending((prev) => (prev ? { ...prev, blocked: w.blocked, message: w.message } : prev));
      }
    }
  };

  /**
   * Task #4 / ④：把试跑结果**显式**写回元素库。
   *
   * 覆盖范围只有 `hitCount` / `checkedAt`：`applyTrialWriteback` 用白名单产出 elements，
   * 名称 / 定位器 / 类型 / role / 来源 / 备注一律原样透传；未执行（skip + error）与需要登录
   * 的行不写；试跑后改过定位器的行也跳过（签名不一致），不拿旧命中数冒充新结果。
   */
  const writebackTrial = async () => {
    if (!trial || !draft) return;
    if (!trial.results.length) {
      addToast('这次没有可写回的试跑结果', 'info');
      return;
    }
    if (trial.loginRequired) {
      addToast('这次停在登录页：没有可写回的命中结果', 'info');
      return;
    }
    const rows: TrialWritebackRow[] = trial.results.map((r) => ({
      item: r.item, el: r.el, signature: r.signature,
    }));
    const at = new Date().toISOString();
    const { elements, applied, changed } = applyTrialWriteback(draft.elements, rows, at);
    if (!applied) {
      addToast('没有可写回的结果（未执行 / 需要登录的结果不写命中数）', 'info');
      return;
    }
    const ok = await persistPage(
      { ...draft, elements },
      `已写回 ${applied} 条试跑结果（只覆盖命中数与校验时间）`,
    );
    if (ok) setTrialApplied(true);
    if (changed) addToast(`${changed} 条因试跑后改过定位器被跳过：请重新试跑后再写回`, 'info');
  };

  /** Task #4 / ⑥：清除全部登录态（点验 CDP 桶 + 试跑 Playwright 持久 profile） */
  const clearAllProfile = () => {
    const api = window.electronAPI;
    if (typeof api?.elProfileClear !== 'function') {
      addToast('当前版本没有清除登录态通道（elProfileClear），请更新后再试', 'error');
      return;
    }
    if (!workDir) {
      addToast('还没选 Playwright 工作目录：去「设置 → 数据与备份 → Playwright 工作目录」选一个', 'error');
      return;
    }
    ask({
      title: '清除全部登录态',
      message: '这会删除工作目录下的 .pm-profile 整目录（旧版单 profile + 所有站点/账号桶）。'
        + '「点验」用的 CDP profile cookie 与「试跑」用的 Playwright profile cookie 都会被清除，'
        + '下次需要重新登录；元素库、密码库与导出文件不受影响。',
      confirmText: '确认清除',
      onOk: () => {
        void (async () => {
          try {
            const r = await api.elProfileClear({ dir: workDir, scope: 'all' });
            if (!r || r.success === false) {
              addToast(`清除失败：${r?.error || '主进程没有返回结果'}`, 'error');
              return;
            }
            setAuthSummary({});
            addToast(`已清除登录态（${r.data?.removedBuckets ?? 0} 个桶），点验与试跑都需要重新登录`, 'success');
          } catch (e) {
            addToast(`清除失败：${e instanceof Error ? e.message : String(e)}`, 'error');
          }
        })();
      },
    });
  };

  /**
   * 删整页前批量查引用（这页最多 200 个元素，逐个问 `canDeleteElement` 既慢又散）。
   *
   * ⚠️ **不能写成 `scanElementRefs(recordings, [p])`**：那等于把 `[p]` 当「现存全部页面」，
   * 返回的是「引用了**不在** p 里的元素」的步骤 —— 语义正好反过来（除了这页以外的引用全算悬空）。
   * 正确做法是扫**删除后的页面集合**，再收敛到本页的元素 id 上：这样得到的就是
   * 「删了这页会断哪些引用」，而且真的复用了 `scanElementRefs`（不是又一段死代码）。
   */
  const removePage = (p: PomPage) => {
    const memberIds = new Set<string>();
    for (const el of p.elements) {
      const id = String(el.id || '');
      if (id) memberIds.add(id);
    }
    const after = items.filter((x) => x.id !== p.id);
    const hit = scanElementRefs(recordings, after).dangling.filter((d) => memberIds.has(d.elementId));

    if (hit.length) {
      const nameOf = (elementId: string) => {
        const el = p.elements.find((x) => String(x.id || '') === elementId);
        return el ? (el.name || el.locator || elementId) : elementId;
      };
      const recNameOf = (recordingId: string) => {
        const rec = recordings.find((r) => r.id === recordingId);
        return rec ? (rec.name || rec.id) : recordingId;
      };
      const recIds: string[] = [];
      for (const d of hit) if (recIds.indexOf(d.recordingId) < 0) recIds.push(d.recordingId);

      setRefBlock({
        kind: 'page',
        title: `不能删除页面「${p.name || '未命名页面'}」：${hit.length} 个步骤还在引用这页的元素`,
        lines: hit.map((d) => `${nameOf(d.elementId)}：${recNameOf(d.recordingId)} 第 ${d.stepIndex + 1} 步`),
      });
      addToast(
        `不能删除页面「${p.name || '未命名页面'}」：${hit.length} 个步骤、${recIds.length} 条录制仍在引用`
        + `（涉及 ${Array.from(new Set(hit.map((d) => nameOf(d.elementId)))).join('、')}）`,
        'error',
      );
      return;
    }

    setRefBlock(null);
    ask({
      title: '删除元素库页面',
      message: `确定删除「${p.name || '未命名页面'}」？只删这份元素表，不影响已生成的 Java 文件。`,
      confirmText: '删除',
      onOk: () => {
        void (async () => {
          const plan = trimPagesForWrite(items.filter((x) => x.id !== p.id));
          const r = await save(plan.items);
          noteTrim(plan);
          if (!r.success) {
            addToast(r.error || '删除失败', 'error');
            return;
          }
          if (activeId === p.id) {
            setDraft(null);
            setActiveId('');
          }
          addToast('已删除', 'success');
        })();
      },
    });
  };

  /** 包名非法时禁用「生成 POM」按钮（与 PackageNameField 红字 + generate() 双保险一致） */
  const pkgInvalid = !checkJavaPackageInput(packageName).ok && !!packageName.trim();

  const generate = async () => {
    if (!draft) return;
    const message = validatePage(draft, items);
    if (message) {
      setErr(message);
      addToast(message, 'error');
      return;
    }
    // 包名即时校验：非法值一律不发生成请求（判定口径见 utils/codegen/javaPackage.ts）
    const pkgWhy = packageBlockReason(packageName);
    if (pkgWhy) {
      setGenErr(pkgWhy);
      addToast(pkgWhy, 'error');
      return;
    }
    setBusy(true);
    setGenErr('');
    setFiles([]);
    setGenWarnings([]); // 新一轮生成先清掉上一轮的告警，避免「旧告警挂在新文件上」
    await new Promise((r) => setTimeout(r, 0));
    try {
      const res = generatePageObject({
        className: (draft.className || '').trim() || draft.name.trim(),
        packageName: checkJavaPackageInput(packageName).base || 'pages',
        baseUrl: draft.baseUrl.trim(),
        pageName: draft.name.trim(),
        elements: pomElementsOf(draft),
      });
      if (!res.ok) {
        setGenErr(res.error);
        return;
      }
      setFiles(res.files);
      // 1.41.2（SEC-R3-03）：告警**正文**进面板（原来只报条数，内容不可见 = SEC-03 未生效）
      setGenWarnings(res.warnings);
      if (res.warnings.length) addToast(`已生成，但有 ${res.warnings.length} 条告警（见下方列表）`, 'info');
      else addToast('已生成 Page Object', 'success');
    } catch (e) {
      setGenErr('生成失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const saveFile = async (file: GeneratedFile, defaultName: string) => {
    await saveJavaFile(file, defaultName, addToast, setSavedAt);
  };

  /**
   * `el-auth` 组头的摘要（1.39.0 / 契约 ②-03b、②-03c）：
   * - 没体检过 → 固定文案 `未体检`（**不许**显示 `—`，收起后用户必须还能看出「没验过」）；
   * - 有结论 → `authVerdictView(verdict, reason).label` + 新鲜度。`unknown/no-criterion` 的标签是「未体检（未配置判据）」（AR-03），
   *   既能被 `/无法判断/` 匹配到，也**不会**出现「已登录」字样（②-03c 的措辞红线）。
   *
   * 1.40（方案 §3.2 决策 1）：外面套 `验证类 · ` 族前缀（入口导览删除后由摘要承载三分法）。
   */
  const authMeta = groupMeta(
    'el-auth',
    authSummary.verdict
      ? `${authVerdictView(authSummary.verdict, authSummary.reason).label}${authSummary.checkedAt ? ` · ${agoOf(authSummary.checkedAt)}` : ''}`
      : '未体检',
  );

  /**
   * 1.40（方案 §3.4 位置 2）：`el-table` 组头摘要里的「子串匹配 N 条」兜底。
   *
   * 为什么需要兜底：位置 1 的逐行标注只在「命中 > 1」时出现 —— 一页元素全都没跑过时，
   * 用户看不到任何提示。这里按**当前页**统计 `SUBSTRING_KINDS` 的元素数，常驻可见。
   * 口径：与表格行数无关（筛选后不变），只数草稿里的元素。
   */
  const substringCount = useMemo(
    () => (draft
      ? draft.elements.filter((el) => (SUBSTRING_KINDS as readonly string[]).includes(normalizeLocatorKind(el.kind))).length
      : 0),
    [draft],
  );

  /**
   * 1.40（方案 §3.2 决策 2 / I4）：页级状态条的**唯一派生处**。
   *
   * 三条横幅（`refBlock` / `pending` / `justImported`）在这里收敛成一个对象，互斥优先级
   * `refBlock > pending > justImported`（越靠前越需要用户动手：阻断 > 未完成 > 已完成）。
   * 返回 `null` = 三条都没有 → 状态条**不渲染**（0 高，不占位）。
   *
   * 为什么放在渲染前算而不是内联三元：三个分支各自带图标 / 语义类 / role / 动作组，
   * 内联会变成 60 行嵌套三元，且「让位时仍保留校验按钮」这条规则无处安放。
   */
  const pageStatus = useMemo(() => {
    /** 「校验刚导入的 N 条」按钮：justImported 存在就渲染，**不因让位而消失** */
    const verifyBtn = justImported && justImported.ids.length > 0
      ? (
        <button
          key="verify"
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => void runTrial(justImported.ids)}
          disabled={trialBusy}
          data-el="verify-imported"
        >
          <Icons.search size={13} /> 校验刚导入的 {justImported.ids.length} 条
        </button>
      )
      : null;

    if (refBlock) {
      return {
        kind: 'ref-block' as const,
        cls: 'is-error',
        role: 'alert' as const,
        icon: <Icons.bug size={14} />,
        body: (
          <div data-ref-block={refBlock.kind}>
            <div><b>{refBlock.title}</b></div>
            {/* 内联只重置 <ul> 的默认缩进：src/styles/** 不在本片 inScope，无现成可复用类（同 :360 的先例） */}
            <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
              {refBlock.lines.slice(0, 8).map((line) => <li key={line}>{line}</li>)}
              {refBlock.lines.length > 8 ? <li>…等 {refBlock.lines.length} 处</li> : null}
            </ul>
            <div className="text-muted">
              要删，请先去「录制器」把这些步骤删掉或改指向别的元素，再回来删；
              直接删会让录制步骤指不到元素（`[C-110]`）。
            </div>
          </div>
        ),
        actions: (
          <>
            {verifyBtn}
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRefBlock(null)}>
              知道了
            </button>
          </>
        ),
      };
    }

    if (pending) {
      return {
        kind: 'pending' as const,
        cls: 'is-warn',
        role: 'alert' as const,
        icon: <Icons.clock size={14} />,
        body: (
          <div data-el="pending-steps" data-pending-blocked={pending.blocked}>
            <div>
              <b>{pending.steps.length} 步录制还没写进库</b>
              <span className="text-muted">
                {pending.blocked === 'over-limit' ? '（超过单条上限，重试无效）' : '（可重试）'}
              </span>
            </div>
            <div className="text-muted">{pending.message}</div>
          </div>
        ),
        actions: (
          <>
            {verifyBtn}
            {pending.blocked !== 'over-limit' && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void savePage()}
                disabled={busy}
                data-el="pending-retry"
              >
                <Icons.refresh size={13} /> 重试（保存页面）
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => discardPending()}
              data-el="pending-discard"
              title="只丢掉这批还没写进库的步骤；元素与已保存的页面都不受影响"
            >
              <Icons.close size={13} /> 放弃这批步骤
            </button>
          </>
        ),
      };
    }

    if (justImported && justImported.ids.length > 0) {
      return {
        kind: 'just-imported' as const,
        cls: 'is-info',
        role: 'status' as const,
        icon: <Icons.check size={14} />,
        body: (
          <div data-el="just-imported">
            <div>
              刚导入 <b>{justImported.elements}</b> 条元素
              {justImported.steps ? <> + <b>{justImported.steps}</b> 步录制</> : null}。
            </div>
            <div className="text-muted">
              可以直接对这几条发起试跑（只会试跑刚导入的元素，不用再手选）。
            </div>
          </div>
        ),
        actions: verifyBtn,
      };
    }

    return null;
  }, [refBlock, pending, justImported, trialBusy, busy]);

  return (
    <div className="split" ref={rootRef}>
      {/* ---- 左：页面列表（普通列表 .dev-list*，不复用数据生成器的两行类型卡 .tdg-type） ---- */}
      <Panel
        title="页面"
        meta={loading ? '加载中…' : `${items.length}/${MAX_PAGES}`}
        flush
        tools={
          <button className="btn btn-secondary btn-sm" onClick={createPage} disabled={loading}>
            <Icons.plus size={13} /> 新建页面
          </button>
        }
      >
        <div className="dev-list">
          {loading && <div className="text-sm text-muted">正在读加密库…</div>}
          {!loading && items.length === 0 && (
            <div className="text-sm text-muted">
              还没有元素库页面。点上面「新建页面」，填页面名与地址，再加元素。
            </div>
          )}
          {!loading && items.map((p) => {
            const on = p.id === activeId;
            return (
              /* 行容器**不交互**：原来给 div 挂 role=button + tabIndex + onClick，里面再嵌删除
                 button，等于「交互控件内嵌交互控件」（ARIA 不允许，读屏用户会遇到两个焦点、
                 也分不清哪个代表"选中"）。现在行只是布局容器，选中由名称按钮承担，
                 删除键是它的**兄弟节点**；选中语义用 aria-current（不是 aria-pressed ——
                 那是"开关按下"的意思，列表选中不是这东西）。 */
              <div key={p.id} className={`dev-list-item${on ? ' is-on' : ''}`}>
                <button
                  type="button"
                  className="dev-list-name"
                  aria-current={on ? 'true' : undefined}
                  title={p.name}
                  onClick={() => select(p)}
                  /* 唯一保留的内联：只重置浏览器给 <button> 的默认外观（灰底 + 2px outset 边框 +
                     居中），排版仍由 `.dev-list-name` 负责。CSS 里没有可复用的「裸按钮」类，
                     而 src/styles/ 不在本批 inScope —— 回执「本批不做清单」里已写明补法。 */
                  style={{ background: 'none', border: 0, textAlign: 'left' }}
                >
                  {p.name || '未命名页面'}
                </button>
                <span className="dev-list-count">{p.elements.length} 个元素</span>
                <button
                  className="btn btn-ghost btn-sm dev-list-del"
                  onClick={() => removePage(p)}
                  title="删除这个页面"
                  aria-label={`删除页面 ${p.name}`}
                >
                  <Icons.trash size={13} />
                </button>
              </div>
            );
          })}
        </div>
      </Panel>

      {/* ---- 右：编辑 + 生成 ---- */}
      <div>
        {/*
          1.40（方案 §3.2 决策 3）：入口导览 4 组（188px = 首屏 23.5%）已删除。
          它不产生任何业务动作（只做 scrollIntoView + focus），而它承载的「验证类 / 编辑类 / 数据类」
          三分法由 5 个组头摘要的族前缀补回（见 GROUP_FAMILY）；「解析规则」入口迁进 el-table 组头 tools。
          零回归依据：data-entry-* 全仓 0 处外部引用（方案 §3.2 决策 3 的 grep 表）。
        */}

        {!draft
          ? (
            <Panel title="元素表">
              <Empty
                icon={<Icons.db size={22} />}
                title="左侧没有可编辑的页面"
                desc={items.length ? '选一个页面，或新建一个。' : '元素库存在加密库里，跟着库走 —— 先新建一个页面。'}
                hint="页面名 + 地址 + 元素表（name / locator / kind），保存后才写进 vault。"
              />
            </Panel>
          )
          : (
            <>
              {/*
                ① 主体组 `el-table`（不折叠，契约 ②-02 / ②-06）：字段区 + 页级动作行 + 元素表。
                组是「外层的第五个容器」，不改里面的任何既有结构；不可折叠时组头是普通 div
                （没有 role=button，也就没有「交互控件里嵌交互控件」），「保存页面 / 生成 POM」放它右侧。
              */}
              <ElGroup
                groupId="el-table"
                title="元素表"
                collapsible={false}
                meta={groupMeta(
                  'el-table',
                  `${draft.elements.length}/${MAX_ELEMENTS} 个元素${substringCount > 0 ? ` · 子串匹配 ${substringCount} 条` : ''}`,
                )}
                tools={
                  <div className="tool-inline">
                    {/*
                      1.40（方案 §3.2 决策 3 / I2）：入口导览删除后，「解析规则」入口迁到这里 ——
                      与「保存页面 / 生成 POM」同排，仍在 el-table 组头（不可折叠，永远可见）。
                    */}
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setHelpOpen(true)}
                      data-el="parse-rules"
                      title="解析规则与能力边界（哪些写法能进元素库、哪些只能原样存成 Playwright 链）"
                    >
                      <Icons.note size={13} /> 解析规则
                    </button>
                    <button className="btn btn-secondary btn-sm" onClick={() => void savePage()} disabled={busy}>
                      <Icons.check size={13} /> 保存页面
                    </button>
                    <button
                      className="btn btn-primary btn-sm"
                      onClick={() => void generate()}
                      disabled={busy || pkgInvalid}
                      data-el="generate-pom"
                      data-entry-cat="data"
                      title={pkgInvalid ? '包名不合法，修正后才能生成' : '数据类：按当前草稿生成 Page Object 预览（保存文件要另点）'}
                    >
                      <Icons.tool size={13} /> 生成 POM
                    </button>
                  </div>
                }
              >
                {busy && <BusyProgress active label="处理中…" />}
                {/* [C-25]：裁剪必须让用户看见，不许静默丢；提示会一直留到下次保存 */}
                {trimWarn && (
                  <div className="dev-banner is-warn" role="status"><Icons.clock size={14} /><div className="text-sm">{trimWarn}</div></div>
                )}
                <div className="grid2">
                  <Field label="页面名" hint="页面内唯一；也是 Java 类名的种子">
                    <input
                      value={draft.name}
                      onChange={(e) => patchDraft({ name: e.target.value })}
                      placeholder="登录页"
                      maxLength={80}
                    />
                  </Field>
                  <Field label="页面地址（baseUrl）">
                    <input
                      value={draft.baseUrl}
                      onChange={(e) => patchDraft({ baseUrl: e.target.value })}
                      placeholder="https://example.com/login"
                      maxLength={500}
                    />
                  </Field>
                  <Field label="Java 类名（可选）" hint="留空则由页面名生成；建议给英文名">
                    <input
                      value={draft.className || ''}
                      onChange={(e) => patchDraft({ className: e.target.value })}
                      placeholder="LoginPage"
                      maxLength={80}
                    />
                  </Field>
                  <PackageNameField
                    value={packageName}
                    onChange={setPackageName}
                    hint="缺省 pages；会逐段校验合法性，非法值输入时即时提示且不生成"
                    placeholder="pages"
                  />
                  <Field label="备注（可选）">
                    <input
                      value={draft.note || ''}
                      onChange={(e) => patchDraft({ note: e.target.value })}
                      placeholder="这个页面是干什么的"
                      maxLength={200}
                    />
                  </Field>
                </div>

                {err && (
                  <div className="dev-banner is-error mt-8" role="alert">
                    <Icons.bug size={14} />
                    <div className="text-sm">{err}</div>
                  </div>
                )}

                {/* 1.39.0（③）：录制失败复用**同一种**提示容器（dev-banner + role=alert），不新造提示条 */}
                {codegenErr && (
                  <div className="dev-banner is-error mt-8" role="alert" data-el="codegen-error">
                    <Icons.bug size={14} />
                    <div className="text-sm">{codegenErr}</div>
                  </div>
                )}

                {/* 1.43.0（A1）：失败的**诊断块** —— 退出码 / 存活时长 / 日志尾部 / 一条能照做的下一步。
                    与上面的错误横幅分工：横幅说「什么没成」，这里说「为什么、接下来做什么」。
                    只在 failed 时出现（取消 / 超时不带），内容全部来自主进程判定，前端不猜。 */}
                {codegenFailure && (
                  <div
                    className="dev-banner is-warn mt-8"
                    role="status"
                    data-el="codegen-failure"
                    data-fail-kind={codegenFailure.kind}
                  >
                    <Icons.bug size={14} />
                    <div className="text-sm">
                      <div data-el="codegen-failure-meta">
                        {`退出码 ${codegenFailure.exitCode == null ? '—' : codegenFailure.exitCode} · 存活 ${(Math.round(codegenFailure.elapsedMs / 100) / 10).toFixed(1)}s`}
                      </div>
                      {codegenFailure.nextStep && (
                        <div className="mt-4" data-el="codegen-next-step">
                          下一步：<code className="el-codegen-cmd">{codegenFailure.nextStep}</code>
                        </div>
                      )}
                      {codegenFailure.tail && (
                        <pre className="el-codegen-tail" data-el="codegen-tail" title={codegenFailure.logPath}>
                          {codegenFailure.tail}
                        </pre>
                      )}
                    </div>
                    <span className="dev-banner-act">
                      {codegenFailure.nextStep && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => { void copyPlain(codegenFailure.nextStep).then(() => addToast('已复制下一步', 'success')); }}
                        >
                          复制
                        </button>
                      )}
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setCodegenFailure(null)}>收起</button>
                    </span>
                  </div>
                )}

                {/* 录制产物 ACL：private 弱提示（可用）；blocked 强告警（拒绝回读） */}
                {codegenAcl && (
                  <div
                    className={`dev-banner ${codegenAcl.soft ? 'is-info' : 'is-warn'} mt-8`}
                    role={codegenAcl.soft ? 'status' : 'alert'}
                    data-el="codegen-acl"
                    data-acl-soft={codegenAcl.soft ? '1' : undefined}
                  >
                    <Icons.lock size={14} />
                    <div className="text-sm">{codegenAcl.text}</div>
                    <span className="dev-banner-act">
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setCodegenAcl(null)}>知道了</button>
                    </span>
                  </div>
                )}

                {/*
                  Task #4 / ⑤：录制产物直接解析成逐条候选，不再「复制脚本文本 → 粘贴导入」。
                  解析成功只生成候选，用户勾选后一次写库（importRecordCandidates → importPasted）。
                */}
                {codegenDone && !recordCandidates && (
                  <div className="dev-banner is-info mt-8" role="status" data-el="codegen-done">
                    <Icons.check size={14} />
                    <div className="text-sm">
                      <div>录制结束：已识别为 Playwright 脚本（{codegenDone.text.split('\n').length} 行）。</div>
                      <div className="text-muted">候选清单已生成在下方：勾选需要的行后点「一次写入元素库」；取消勾选就一条都不写。</div>
                      <div className="text-muted" data-el="codegen-done-hint" data-paste="recorded-hint" role="alert">
                        ⚠ 录制内容可能包含键入值（fill 的真实输入）。产物不进加密库，存放或分享时注意。
                      </div>
                    </div>
                  </div>
                )}

                {/* 动作行（页级，**不属任何折叠组**）：录制必须永久可见（契约 ③-14）
                    1.42.0（版式统一 v2）：加 `data-el="el-actions"` 作为稳定钩子 ——
                    样式表按它把「N/200 个元素」这个状态标签留在左、四个动作按钮推到右
                    （原来五件东西全左对齐，右侧一大条空白，五个按钮挤成一段文字）。 */}
                <div className="tool-inline mt-16" data-el="el-actions">
                  <span className="dev-tag is-unknown">
                    <Icons.list size={13} />
                    {draft.elements.length}/{MAX_ELEMENTS} 个元素
                  </span>
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={addElement}
                    disabled={draft.elements.length >= MAX_ELEMENTS}
                    title={draft.elements.length >= MAX_ELEMENTS ? `单个页面最多 ${MAX_ELEMENTS} 个元素` : '加一行'}
                  >
                    <Icons.plus size={13} /> 加元素
                  </button>
                  {/* 1.36.0（B6）：粘贴导入。入口只有这一个 —— 不做「选文件」，粘贴是唯一输入。 */}
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={() => { setPasteInitialText(''); setPasteOpen(true); }}
                    disabled={draft.elements.length >= MAX_ELEMENTS}
                    data-el="paste-import"
                    data-entry-cat="edit"
                    title={
                      draft.elements.length >= MAX_ELEMENTS
                        ? `单个页面最多 ${MAX_ELEMENTS} 个元素`
                        : '编辑类：手工粘贴 DevTools Recorder JSON / Elements HTML 导入元素（录制产物已改为逐条候选直填）'
                    }
                  >
                    <Icons.copy size={13} /> 粘贴导入
                  </button>
                  {/*
                    1.39.0（③-14）：录制按钮就落在这条页级动作行（粘贴导入之后、试跑之前）。
                    为什么不放折叠组头：收起任意组都不该丢掉「录制」入口，而它与「粘贴导入」本就是
                    同一类输入入口（一个手粘、一个机器录）。
                    为什么用 btn-ghost：与同行的「粘贴导入 / 试跑」同档，不抢「保存页面 / 生成 POM」的主按钮。
                  */}
                  <button
                    type="button"
                    className={codegenRunning ? 'btn btn-secondary btn-sm' : 'btn btn-ghost btn-sm'}
                    onClick={() => { void (codegenRunning ? stopRecording() : startRecording()); }}
                    disabled={codegenBusy || codegenWhy === 'no-url' || codegenWhy === 'channel-missing'}
                    aria-disabled={codegenBusy || codegenWhy === 'no-url' || codegenWhy === 'channel-missing'}
                    data-el="codegen-record"
                    data-entry-cat="edit"
                    data-el-codegen={codegenRunning ? 'stop' : 'run'}
                    data-el-state={codegenRunning ? 'running' : undefined}
                    data-el-why={codegenWhy || undefined}
                    title={
                      codegenRunning
                        ? '编辑类：结束这次录制（先让 codegen 自己退出，产物会保留）'
                        : codegenMissing
                          ? '录制通道未就绪（更新到 1.39 后可用）'
                          : '编辑类：拉起 Playwright 录制窗口；结束后自动解析成逐条候选，勾选后一次写库'
                    }
                  >
                    <Icons.extern size={13} />
                    {codegenRunning ? '停止录制' : codegenBusy ? '录制中…' : codegenMissing ? '录制（更新后可用）' : '录制'}
                  </button>
                  {/* 1.36.0（B8）：试跑。没有工作目录时按钮不隐藏 —— 点了会明确告诉你该去哪设，
                      隐藏按钮等于让用户猜「为什么没有这个能力」。 */}
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={() => void runTrial()}
                    disabled={trialBusy || !draft.elements.length}
                    title={draft.elements.length ? '验证类：在 Playwright 里真跑一遍这些定位器（最多 20 条）' : '先加元素'}
                    data-el-trial="run"
                    data-entry-cat="verify"
                  >
                    <Icons.search size={13} /> {trialBusy ? '试跑中…' : '试跑'}
                  </button>
                </div>

                {/* 录制按钮的不可用原因：**必须可见**（Chromium 下原生 disabled 不派发指针事件，
                    title 不会弹出；靠 tooltip 解释等于没解释） */}
                {codegenWhy && CODEGEN_WHY_TEXT[codegenWhy] && (
                  <div className="text-sm text-muted mt-8" data-el="codegen-hint" data-el-why={codegenWhy}>
                    {CODEGEN_WHY_TEXT[codegenWhy]}
                  </div>
                )}

                {/* 1.48.0（契约 §9 additive）：录制中 / 完成态展示「用哪个引擎 / 浏览器录的」。
                    纯附加一行小徽标，不改录制按钮落点与轮询骨架；无 via/channel 时整行不渲染。 */}
                {codegenEngineLabel && (
                  <div className="text-sm text-muted mt-8 codegen-engine-badge" data-el="codegen-engine" data-engine-via={codegen?.via || ''} data-engine-channel={codegen?.channel || ''}>
                    {codegenEngineLabel}
                  </div>
                )}

                {/* 录制产物逐条候选：解析成功即出现，勾选 → 一次写库（无需复制脚本文本） */}
                {recordCandidates && (
                  <div className="dev-scroll is-short mt-8" data-el="record-candidates">
                    <div className="flex gap-8" style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
                      <div className="text-sm">
                        <b>录制候选</b>
                        <span className="text-muted">
                          {' '}· {recordCandidates.items.length} 条解析成功，已勾选 {recordCandidates.items.filter((r) => r.checked).length} 条
                          {recordCandidates.skipped.length ? ` · ${recordCandidates.skipped.length} 行未识别` : ''}
                        </span>
                      </div>
                      <div className="tool-inline">
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setRecordCandidates(null)}
                        >
                          <Icons.close size={13} /> 放弃候选
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => void importRecordCandidates()}
                          disabled={busy || !recordCandidates.items.some((r) => r.checked)}
                          data-el="record-candidates-write"
                        >
                          <Icons.check size={13} /> 一次写入元素库
                        </button>
                      </div>
                    </div>
                    <table className="tbl" style={{ marginTop: 8 }}>
                      <thead>
                        <tr>
                          <th scope="col" style={{ width: 44 }}>☑</th>
                          <th scope="col" style={{ width: 120 }}>名称</th>
                          <th scope="col" style={{ width: 150 }}>类型</th>
                          <th scope="col">定位器</th>
                          <th scope="col" style={{ width: 120 }}>来源判定</th>
                        </tr>
                      </thead>
                      <tbody>
                        {recordCandidates.items.map((row) => (
                          <tr key={row.key} data-record-candidate={row.key}>
                            <td>
                              <input
                                type="checkbox"
                                checked={row.checked}
                                onChange={(e) => setRecordCandidates((prev) => prev ? {
                                  ...prev,
                                  items: prev.items.map((x) => (x.key === row.key ? { ...x, checked: e.target.checked } : x)),
                                } : prev)}
                                aria-label={`导入候选 ${row.name || row.candidate.locator}`}
                              />
                            </td>
                            <td>
                              <input
                                value={row.name}
                                onChange={(e) => setRecordCandidates((prev) => prev ? {
                                  ...prev,
                                  items: prev.items.map((x) => (x.key === row.key ? { ...x, name: e.target.value } : x)),
                                } : prev)}
                                aria-label={`候选名称 ${row.key}`}
                              />
                            </td>
                            <td className="text-sm">{KINDS.find((k) => k.id === row.candidate.kind)?.label || row.candidate.kind}</td>
                            <td className="text-sm" style={{ overflowWrap: 'anywhere' }}>
                              {row.candidate.locator}
                              {row.duplicate && <div className="dev-tag is-warn" style={{ marginTop: 4 }}>当前页已有相同定位器</div>}
                            </td>
                            <td className="text-sm">
                              {/*
                                1.40（方案 §3.4 位置 4 / 契约 ADR-3 决策 1）：
                                `exact` 不进数据模型，但「这条不等价」必须**显式可见** ——
                                标签从「推定」改成「推定 · 子串匹配」，并在下方给一条逐字提示条。
                                判定条件：`confidence==='guess'` 且 `reason` 含 `exact`（解析器已写好原因）。
                              */}
                              <span className={`dev-tag ${row.candidate.confidence === 'exact' ? 'is-ok' : row.candidate.confidence === 'guess' ? 'is-warn' : 'is-unknown'}`}>
                                {row.candidate.confidence === 'exact'
                                  ? '确定'
                                  : row.candidate.confidence === 'guess'
                                    ? (isExactGuess(row.candidate) ? '推定 · 子串匹配' : '推定')
                                    : '无法识别'}
                              </span>
                              {isExactGuess(row.candidate) && (
                                <div className="text-muted" data-el="record-exact-hint">
                                  原写法是精确匹配（exact），元素库按默认（子串、忽略大小写）生成，可能多命中
                                </div>
                              )}
                              <div className="text-muted">{row.candidate.reason}</div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {recordCandidates.skipped.length > 0 && (
                      <div className="text-sm text-muted mt-8" data-el="record-candidates-skipped">
                        {recordCandidates.skipped.length} 行未识别（不入库）：
                        {recordCandidates.skipped.slice(0, 3).map((s) => `第 ${s.line} 行 ${s.reason}`).join('；')}
                      </div>
                    )}
                    <div className="text-sm text-muted mt-8" data-paste="recorded-hint" role="alert">
                      ⚠ 录制内容可能包含键入值（fill 的真实输入）：候选只取定位器，不把键入值写进元素库；产物本身也请不要外传。
                    </div>
                  </div>
                )}

                {/* 大表必须套 .dev-scroll：.pnl 是 overflow:hidden，不套会把右侧列裁掉 */}
                <ElementTable
                  elements={draft.elements}
                  onPatch={patchElement}
                  onRemove={removeElement}
                  metaOf={metaOf}
                  allPages={items}
                  currentPageId={draft.id}
                  currentPageName={draft.name || '当前页'}
                />

                {/* 1.39.0：这段「来源 / 上次校验」的派生列口径原来是常驻 2 行（实测 40 px），
                    收进折叠的「口径说明」—— 事实一字未删。 */}
                <PanelNote>
                  <div data-el="note-derived">
                    「来源 / 上次校验」两列由**录制记录派生**（只读，不写回元素库）：
                    来源 = 引用这条元素的录制与步骤，上次校验 = 该录制最近一次元素级校验的汇总。
                    应用内通过 ≠ CI 通过。
                  </div>
                </PanelNote>

                {genErr && (
                  <div className="dev-banner is-error mt-8" role="alert">
                    <Icons.bug size={14} />
                    <div className="text-sm">{genErr}</div>
                  </div>
                )}
              </ElGroup>

              {/*
                ② `el-hit`（点验）：常挂（`HitTestPanel` 自己的硬约束，见其文件头）。
                组只提供标题行与折叠，`section.el-hit` 与它的 data-hit* 一个不动（契约 ②-03）。

                1.40（方案 §3.2 决策 1）：摘要原来是写死的 `不写库`，与同表其余四组不一致 ——
                方案要求它跟点验结果走三态（`未点验` / `命中 N` / `未命中`）。摘要行在**收起态仍可见**，
                所以它是点验结论的唯一外露位，写死就等于「点了也看不出来」。
                其余 9 态（点验中 / 失败 / 超时 / 需要登录 …）由 `hitSummaryOf` 逐态给，见其注释。

                1.40（本单第 2 条要求）：`不写库` 是给用户的**安全承诺**，不能因为摘要改动态就消失。
                它降级到摘要胶囊自身的 `title`（`metaTitle`，hover 可读原话），并且面板内仍有两处常驻：
                `[data-el-hit="all"]` 的 title、以及「依次校验全部」跑完后的 `data-hit-summary` 横幅。

                ⚠️ 这里**不许**把 `meta` 写成 `<span title>…</span>`（第一版就是这么写的，被设计门打回）：
                `ElGroup` 渲染的是 `<span className="pnl-meta">{meta}</span>`，而 `.pnl-meta` 是带
                `padding: 1px 8px` + 底色 + 边框的胶囊 —— 胶囊里一旦有**元素子节点**且顶/底贴边，
                `ui-detect` 的 `[cramped-padding]` 就判红（另三组摘要是纯文本、没有子节点，不触发）。
                所以 `meta` 只能是字符串，title 走 `ElGroup` 的 `metaTitle`，由它挂到胶囊自身。
                回归锁在 `elGroup.test.tsx` 的「组头摘要胶囊」describe 与 `elementLibIA.test.tsx:262`。
              */}
              <ElGroup
                groupId="el-hit"
                title="点验"
                meta={groupMeta('el-hit', hitMeta)}
                metaTitle="点验只在本机浏览器里查「这条定位器现在指到哪个元素」：不写库、不改元素库、不回填「上次校验」"
              >
                <HitTestPanel
                  pageId={draft.id}
                  baseUrl={draft.baseUrl}
                  elements={draft.elements}
                  // 1.43.0：把「库里那一版」一起传下去 —— 面板要按**每条元素**判断
                  // 该用库来源还是草稿来源（只给页面级的 pageSaved，「改了没保存的元素」
                  // 会被当成库里的旧值去验，现象就是「第一条能验、后面的都不行」）。
                  savedElements={items.find((p) => p.id === draft.id)?.elements || []}
                  // 1.43.0（C3）：「收窄到第 N 个」写回草稿。面板不持有草稿，只上抛 patch，
                  // 真正的写入仍走 patchElement（草稿的唯一 owner），避免两处都能改元素。
                  onApplySuggestion={(id, patch) => {
                    const idx = draft.elements.findIndex((e) => String(e.id || '') === id);
                    if (idx >= 0) patchElement(idx, patch);
                  }}
                  pageSaved={items.some((p) => p.id === draft.id)}
                  addToast={addToast}
                  onSummary={onHitSummary}
                />
              </ElGroup>

              {/*
                1.40（方案 §3.2 决策 2 / I4）：页级三条横幅合并成**单行状态条**。

                为什么合并：改前三块（`justImported` / `pending` / `refBlock`）散落在组之间，
                各自 `mt-16` / `mt-8`，实测占掉首屏可观高度，且它们**语义互斥**（都是「刚发生的一件事」），
                同时出现只会让用户不知道该看哪条。

                互斥优先级（方案 §3.2 决策 2 定稿）：`refBlock > pending > justImported`。
                理由：refBlock 是**阻断**（动作被拒绝，必须处理）；pending 是**未完成**（可重试）；
                justImported 是**已完成**（只是提示）。越靠前越需要用户动手。

                ⚠️ 让位不等于丢功能：`pending` 占位时，「校验刚导入的 N 条」按钮仍渲染在同一行里
                （它属于 justImported 的能力，但用户此刻最需要的是「先处理 pending」+「顺手校验」）。
                三个既有 data-el 钩子一个都不丢（`just-imported` / `pending-steps` / `data-ref-block`）。
              */}
              {pageStatus && (
                <div
                  className={`dev-banner ${pageStatus.cls} mt-16`}
                  role={pageStatus.role}
                  data-el="page-status"
                  data-status-kind={pageStatus.kind}
                  style={{ flexWrap: 'wrap' }}
                >
                  {pageStatus.icon}
                  <div className="text-sm">
                    {pageStatus.body}
                  </div>
                  <span className="dev-banner-act">
                    {pageStatus.actions}
                  </span>
                </div>
              )}

              {/*
                ③ `el-auth`（登录态体检）：**默认展开**（契约 ②-03a / Q4）——「过密」的解法是
                分组 + 可手动收起，不是默认把排查入口藏起来。摘要行显示 verdict（收起后仍可见，②-03b），
                短标签只从 `authVerdictView` 来（②-03c：不许第二份映射，unknown 不许写成已登录）。
              */}
              <ElGroup groupId="el-auth" title="登录态体检" summaryKey="auth" meta={authMeta}>
                <AuthCheckPanel
                  workDir={workDir}
                  url={draft.baseUrl}
                  addToast={addToast}
                  ask={ask}
                  onGoTrial={() => void runTrial()}
                  bare
                  onSummary={setAuthSummary}
                />
              </ElGroup>

              {/* 清除登录态：两套 profile 一次清干净，二次确认在文案里说清范围 */}
              <div className="tool-inline mt-8" data-el="profile-clear" style={{ flexWrap: 'wrap' }}>
                <button type="button" className="btn btn-ghost btn-sm" onClick={clearAllProfile}>
                  <Icons.lock size={13} /> 清除登录态
                </button>
                <span className="text-sm text-muted">
                  同时清除「点验」与「试跑」两套 profile cookie（含所有站点桶与旧版单 profile），下次需重新登录；元素库与密码库不受影响。
                </span>
              </div>

              {/*
                引用完整性拦截横幅（RA3-01）已并入上面的页级状态条（优先级最高的一档）：
                它是阻断动作的结果，藏起来等于放行 —— 所以状态条**永远**在 refBlock 存在时选它。
              */}

              {/*
                ④ `el-trial`（试跑结果）：**仅 trial != null 时整组出现**（契约 ②-02，不产生空标题行）。
                默认 open（②-06）—— 组随结果一起出现，本身就是「出结果即展开」，不需要额外的自动展开逻辑。
              */}
              {trial && (
                <ElGroup
                  groupId="el-trial"
                  title="试跑结果"
                  meta={groupMeta('el-trial', `${trial.results.length} 条 · ${fmtTrialTime(trial.at)}`)}
                >
                  <div className="el-trial" role="region" aria-label="试跑结果">
                    <div className="el-trial-head">
                      <span className="text-sm">
                        <b>试跑结果</b>
                        <span className="text-muted"> · {trial.results.length} 条 · {fmtTrialTime(trial.at)}</span>
                      </span>
                      <div className="tool-inline">
                        {trial.truncated && <span className="dev-tag is-warn"><Icons.clock size={13} /> 提前结束</span>}
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={() => void writebackTrial()}
                          disabled={
                            trialApplied || trialBusy || trial.loginRequired
                            || !trial.results.some((r) => trialSettled(r.item))
                          }
                          data-el="trial-writeback"
                          title="只覆盖命中数（hitCount）与校验时间（checkedAt），不改动名称、定位器、类型、role、备注与来源"
                        >
                          <Icons.check size={13} /> {trialApplied ? '已写回元素库' : '写回元素库'}
                        </button>
                        <button className="btn btn-ghost btn-sm" onClick={() => void runTrial()} disabled={trialBusy}>
                          <Icons.tool size={13} /> {trial.loginRequired ? '重试' : '再跑一次'}
                        </button>
                      </div>
                    </div>
                    {trial.loginRequired && (
                      <div className="dev-banner is-warn" role="alert" data-trial="login">
                        <Icons.lock size={14} />
                        <div className="text-sm">
                          已打开登录页：登录完成后会自动继续（最长等 3 分钟）。
                          <span className="text-muted">（这不是「未命中」—— 页面还没打开到能查元素的状态）</span>
                        </div>
                      </div>
                    )}
                    {!trial.loginRequired && trial.message && (
                      <div className="dev-banner is-info" role="status" data-trial="message">
                        <Icons.list size={14} />
                        <div className="text-sm">{trial.message}</div>
                      </div>
                    )}
                    {trial.results.length > 0 && (
                      <div className="dev-scroll is-short">
                        <table className="tbl">
                          <thead>
                            <tr>
                              <th scope="col" style={{ width: 160 }}>元素</th>
                              <th scope="col" style={{ width: 150 }}>结果</th>
                              <th scope="col">说明</th>
                              <th scope="col" style={{ width: 220 }}>截图</th>
                            </tr>
                          </thead>
                          <tbody>
                            {trial.results.map(({ item, el }) => {
                              const st = trialStateOf(item);
                              return (
                                <tr key={String(el.id)} data-trial-state={st.key}>
                                  <td>{el.name || '未命名元素'}</td>
                                  <td>
                                    <span className={`dev-tag ${st.cls}`}>{st.label}</span>
                                  </td>
                                  <td className="text-sm">
                                    <div>{st.detail}</div>
                                    {item.style && (
                                      <div className="text-muted">读到的样式：{item.style.color} / {item.style.background} / {item.style.fontSize}</div>
                                    )}
                                  </td>
                                  <td className="text-sm">
                                    {item.shotPath ? (
                                      <>
                                        <div className="el-shot-path" title={item.shotPath}>{item.shotPath}</div>
                                        <button
                                          className="btn btn-ghost btn-sm"
                                          onClick={async () => {
                                            await copyPlain(String(item.shotPath));
                                            addToast('截图路径已复制（用资源管理器打开即可）', 'success');
                                          }}
                                        >
                                          <Icons.copy size={12} /> 复制路径
                                        </button>
                                      </>
                                    ) : (
                                      <span className="text-muted">—</span>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                    <div className="text-sm text-muted mt-8" data-el="trial-writeback-note">
                      「写回元素库」只覆盖命中数（hitCount）与校验时间（checkedAt）两个字段，
                      不改动名称、定位器、类型、role、备注与来源；未执行 / 需要登录 / 试跑后改过定位器的行不写。
                      <br />
                      已知限制：截图只显示路径、不做内嵌预览（渲染层读不了 <code>file://</code>，为此新开通道不划算）。
                      「未执行」是没法在应用内真跑（变量插值 / filter({'{'}has{'}'}) / 未知方法），不等于 0 命中。
                    </div>
                  </div>
                </ElGroup>
              )}

              {/*
                t25 / A-05（修 E3-31 假绿）：**本页录制的列表**，仅在有录制时出现（契约 ②-02）。
                契约 §5.7（M12）要求「在录制列表该条右侧展示」逐字文案，这里按条渲染（`data-el="page-recordings"` 保留）。
              */}
              {pageRecordings.length > 0 && (
                <ElGroup
                  groupId="el-recordings"
                  title="本页录制"
                  meta={groupMeta('el-recordings', `${pageRecordings.length} 条（只读）`)}
                >
                  <div data-el="page-recordings">
                    <div className="text-sm">
                      <b>本页录制</b>
                      <span className="text-muted"> · {pageRecordings.length} 条（只读，写入走「保存页面」）</span>
                    </div>
                    <div className="mt-8">
                      {pageRecordings.map((rec) => {
                        const over = isSingleOverflowRecording(rec);
                        return (
                          <div
                            key={String(rec.id)}
                            className="tool-inline"
                            style={{ alignItems: 'flex-start', gap: 8, padding: '4px 0', flexWrap: 'wrap' }}
                            data-el="recording-row"
                          >
                            <span className="text-sm" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                              {String(rec.name || rec.id || '未命名录制')}
                            </span>
                            <span className="text-sm text-muted" data-el="recording-steps">
                              {Array.isArray(rec.steps) ? rec.steps.length : 0} 步
                              {(() => {
                                // 读取端容错：`UiRecording`（elementUsage 的最小形状）没有声明 updatedAt，
                                // 但库里那条确实有（落库时必带）。缺失就只显示步数，不编时间。
                                const at = (rec as { updatedAt?: string }).updatedAt;
                                return at ? ` · ${shortAt(String(at))}` : '';
                              })()}
                            </span>
                            {/* 逐字文案就挂在这一条的右侧（M12 的位置要求） */}
                            {over && (
                              <span className="text-sm text-muted" data-el="recording-overflow">
                                {singleOverflowText()}
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </ElGroup>
              )}

              {files.length > 0 && (
                <Panel title="生成的 Page Object" meta={`${files.length} 个文件`}>
                  <div className="dev-banner is-info">
                    <Icons.check size={14} />
                    <div className="text-sm">
                      生成只到预览为止，保存要你自己点（会弹系统保存框）。元素定位器里的引号 / 反斜杠已按 Java 规则转义。
                    </div>
                  </div>
                  {/*
                    1.41.2（SEC-R3-03 / SEC-R3-04 / SEC-R3-05）：告警**正文**列表，照 OpenApiTab 的既有实现。
                    以前只有一句「已生成，但有 N 条告警」，用户看不到内容 —— 敏感片段提示、
                    方法名退化、撞保留名三类提示全部等于没做。
                  */}
                  <GenWarningsList warnings={genWarnings} onDismiss={() => setGenWarnings([])} />
                  <GeneratedFilesView
                    files={files}
                    defaultSaveName={`${(draft.className || draft.name || 'Page').trim()}.java`}
                    onSave={(f, n) => void saveFile(f, n)}
                  />
                  {Object.keys(savedAt).length > 0 && (
                    <div className="text-sm text-muted mt-8">
                      已保存：{Object.entries(savedAt).map(([p, abs]) => `${p.split('/').pop()} → ${abs}`).join('；')}
                    </div>
                  )}
                </Panel>
              )}
            </>
          )}
      </div>
      {/* 粘贴导入弹窗：只在有草稿时可开；写入走 importPasted → 唯一那条 ws:set（再写 uiRecordings） */}
      <PasteImportDialog
        open={pasteOpen && !!draft}
        initialText={pasteInitialText}
        onClose={() => { setPasteOpen(false); setPasteInitialText(''); }}
        onImport={(payload) => { void importPasted(payload); }}
        existing={draft ? draft.elements : []}
        remaining={draft ? MAX_ELEMENTS - draft.elements.length : 0}
      />

      {/* 解析规则帮助：PARSE_RULES 是自建常量，不 import hitPanelModel */}
      <Modal
        open={helpOpen}
        onClose={() => setHelpOpen(false)}
        title="解析规则与能力边界"
      >
        <div className="text-sm" style={{ lineHeight: 1.7 }} data-el="parse-rules-help">
          {PARSE_RULES.map((group) => (
            <section key={group.title} style={{ marginBottom: 12 }}>
              <b>{group.title}</b>
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                {group.lines.map((line) => <li key={line}>{line}</li>)}
              </ul>
            </section>
          ))}
        </div>
      </Modal>
    </div>
  );
}
