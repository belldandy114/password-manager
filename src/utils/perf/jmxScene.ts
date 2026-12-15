/**
 * 压测脚本「改参数 / 基于脚本带参」的纯函数层（借鉴上游 test-tool 的 JmxPage）。
 *
 * 为什么单独抽出来：这段逻辑要做三件事——**抽取**（从已有 JMX 读线程数/Ramp-Up/
 * 循环/域名/端口/协议/集合点）、**算差异**（保存前列全 from → to）、**生成新 XML**
 * （改少数字段、其它内容逐字保留）。三件事都必须是可单测的纯函数，不能混进组件。
 *
 * 本项目约束：不新增 IPC 通道。本模块只吃/吐字符串，读文件用渲染层的 `<input type=file>` +
 * `file.text()`，写回走既有 `file:write`（见 PerfTest.tsx）；备份用固定 10 槽轮转，
 * 这样不需要主进程提供「列目录 / 删文件」的新通道也能做到「最多留 10 份」。
 */

/** 从脚本里抽出的场景参数；null / 空串 = 脚本里没有或解析不出（不要猜默认值） */
export interface JmxSceneValues {
  /** 线程数：兼容 ${__P(threads,N)}，取 N */
  threads: number | null;
  /** Ramp-Up 秒 */
  rampUpSec: number | null;
  /** 循环次数：-1 = 按持续时长跑（这里保留原值，界面提示不要填进循环框） */
  loops: number | null;
  domain: string;
  port: string;
  protocol: string;
  /** JMeter 原生 SyncTimer 是否存在 */
  syncTimer: boolean;
}

export const EMPTY_SCENE: JmxSceneValues = {
  threads: null, rampUpSec: null, loops: null,
  domain: '', port: '', protocol: '', syncTimer: false,
};

/** 与上游 handoff.ts 同口径：把 ${__P(host,a.com)} 还原成 a.com；变量占位还原不了就当没有 */
function unwrapProperty(raw: string | null): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const m = /^\$\{__P\(\s*[^,)]+\s*,\s*([^)]*)\)\}$/.exec(s);
  const value = String(m ? m[1] : s).trim();
  return value.indexOf('${') >= 0 ? '' : value;
}

export function plainDomain(raw: string | null): string {
  return unwrapProperty(raw);
}

/** 端口只认 1~5 位纯数字；带变量占位宁可不带，避免拼出打错端口的脚本 */
export function plainPort(raw: string | null): string {
  const value = unwrapProperty(raw);
  return /^\d{1,5}$/.test(value) ? value : '';
}

/** 协议只认 http / https */
export function plainProtocol(raw: string | null): string {
  const value = unwrapProperty(raw).toLowerCase();
  return value === 'http' || value === 'https' ? value : '';
}

/** 取一个 <stringProp name="X">值</stringProp>；注释已在外层剥掉 */
function propText(xml: string, name: string): string | null {
  const re = new RegExp(`<stringProp\\s+name="${name}"\\s*>([\\s\\S]*?)<\\/stringProp>`);
  const m = re.exec(xml);
  return m ? m[1].trim() : null;
}

function numOf(raw: string | null): number | null {
  // 线程数/循环常写成 ${__P(threads,200)}：先还原默认值再取数，否则会解析成 NaN
  const value = unwrapProperty(raw);
  if (!value) return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/**
 * 从 JMX 文本抽取场景参数。
 *
 * 域名/端口/协议**必须来自同一条采样器**：分开在「HTTP 请求默认值」和采样器里各取一处
 * 会拼出 host=A、port=B 的混搭（上游踩过，源脚本跑 8443、重生成打 8080 还很难发现）。
 * 这里统一取第一个 `<HTTPSamplerProxy>` 块内的三个值；没有采样器时退回全文（兼容老脚本）。
 */
export function extractJmxScene(xml: string): JmxSceneValues {
  const src = String(xml || '').replace(/<!--[\s\S]*?-->/g, '');
  const sampler = /<HTTPSamplerProxy\b[^>]*>[\s\S]*?<\/HTTPSamplerProxy>/.exec(src);
  const scope = sampler ? sampler[0] : src;
  return {
    threads: numOf(propText(src, 'ThreadGroup.num_threads')),
    rampUpSec: numOf(propText(src, 'ThreadGroup.ramp_time')),
    loops: numOf(propText(src, 'LoopController.loops')),
    domain: plainDomain(propText(scope, 'HTTPSampler.domain')),
    port: plainPort(propText(scope, 'HTTPSampler.port')),
    protocol: plainProtocol(propText(scope, 'HTTPSampler.protocol')),
    syncTimer: /<SyncTimer\b/.test(src),
  };
}

export type SceneEditField = keyof JmxSceneValues;

export const SCENE_FIELD_LABEL: Record<SceneEditField, string> = {
  threads: '线程数',
  rampUpSec: 'Ramp-Up（秒）',
  loops: '循环次数',
  domain: '域名',
  port: '端口',
  protocol: '协议',
  syncTimer: '集合点',
};

export interface SceneChange {
  field: SceneEditField;
  label: string;
  from: string;
  to: string;
}

function display(field: SceneEditField, value: JmxSceneValues[SceneEditField]): string {
  if (field === 'syncTimer') return value ? '开' : '关';
  if (field === 'rampUpSec') {
    const n = Number(value);
    return n === 0 ? '0（一次性起跑）' : (value === null || value === '' ? '（空）' : `${n} 秒`);
  }
  return value === null || value === '' ? '（空）' : String(value);
}

/** 保存前的 from → to 清单：只列真正变了的字段，避免「每次全列」变噪音 */
export function sceneChanges(current: JmxSceneValues, next: JmxSceneValues): SceneChange[] {
  const out: SceneChange[] = [];
  for (const field of Object.keys(SCENE_FIELD_LABEL) as SceneEditField[]) {
    if (current[field] === next[field]) continue;
    out.push({
      field,
      label: SCENE_FIELD_LABEL[field],
      from: display(field, current[field]),
      to: display(field, next[field]),
    });
  }
  return out;
}

/** 值校验：返回空串 = 合法，否则是给用户的提示。与界面输入框同口径 */
export function validateSceneValue(field: SceneEditField, raw: string): string {
  const s = String(raw ?? '').trim();
  if (field === 'syncTimer') return '';
  if (field === 'domain') return s && !/\s/.test(s) ? '' : '域名不能为空或带空格';
  if (field === 'port') return /^\d{1,5}$/.test(s) ? '' : '端口必须是 1~5 位数字';
  if (field === 'protocol') return ['http', 'https'].includes(s.toLowerCase()) ? '' : '协议只能是 http / https';
  const n = Number(s);
  if (!Number.isInteger(n)) return '必须是整数';
  if (field === 'loops') return (n === -1 || (n >= 1 && n <= 1000000)) ? '' : '循环次数填 -1（按时长）或 1~1000000';
  if (field === 'rampUpSec') return (n >= 0 && n <= 3600) ? '' : 'Ramp-Up 必须是 0~3600 秒';
  return (n >= 1 && n <= 100000) ? '' : '线程数必须是 1~100000';
}

/** 写回时替换一个 <stringProp> 的值；保留 `${__P(name,默认值)}` 外壳（否则 -J 覆盖会失效） */
function replaceProp(xml: string, name: string, rawOld: string | null, value: string): string {
  const re = new RegExp(`(<stringProp\\s+name="${name}"\\s*>)[\\s\\S]*?(<\\/stringProp>)`);
  let next = String(value);
  const p = /^\$\{__P\(\s*([^,)]+)\s*,/.exec(String(rawOld || ''));
  if (p) next = `\${__P(${p[1].trim()},${value})}`;
  return xml.replace(re, (_all, open: string, close: string) => `${open}${next}${close}`);
}

/** 与 electron/jmx-script.js 的 syncTimerXml 逐字同构：groupSize 是数字、timeout=0（无限等） */
export function syncTimerXml(groupSize: number): string {
  const n = Math.max(1, Math.min(Math.trunc(Number(groupSize) || 1), 100000));
  return `        <SyncTimer guiclass="TestBeanGUI" testclass="SyncTimer" testname="集合点" enabled="true">
          <intProp name="groupSize">${n}</intProp>
          <longProp name="timeoutInMs">0</longProp>
        </SyncTimer>
        <hashTree/>
`;
}

/** 去掉脚本里所有 SyncTimer（含其后的空 hashTree），保持其它内容原样 */
function stripSyncTimer(xml: string): string {
  return xml.replace(/[ \t]*<SyncTimer\b[\s\S]*?<\/SyncTimer>\s*<hashTree\/>\s*/g, '');
}

/** 在第一个线程组的 hashTree 开头插入 SyncTimer（JMeter 原生元件） */
function insertSyncTimer(xml: string, groupSize: number): string {
  const at = /<\/ThreadGroup>\s*<hashTree>/.exec(xml);
  if (!at) return xml;
  const i = at.index + at[0].length;
  return xml.slice(0, i) + '\n' + syncTimerXml(groupSize) + xml.slice(i);
}

/**
 * 把编辑后的场景值写回 JMX 文本。
 *
 * 只动 changes 里列出的字段；注释、缩进、断言、CSV、其它元件一律原样保留。
 * 集合点开/关时会重建 groupSize（用新的线程数），避免「线程改成 50、集合点还在等 200」。
 */
export function applySceneEditsToXml(
  xml: string,
  current: JmxSceneValues,
  edits: Partial<JmxSceneValues>
): { ok: true; xml: string } | { ok: false; error: string } {
  const src = String(xml || '');
  if (!/<jmeterTestPlan\b/.test(src)) return { ok: false, error: '不像 JMeter 脚本（缺少 <jmeterTestPlan>）' };
  let out = src;
  const threads = edits.threads != null ? Number(edits.threads) : current.threads ?? 10;

  if (edits.threads != null) out = replaceProp(out, 'ThreadGroup.num_threads', propText(src, 'ThreadGroup.num_threads'), String(threads));
  if (edits.rampUpSec != null) out = replaceProp(out, 'ThreadGroup.ramp_time', propText(src, 'ThreadGroup.ramp_time'), String(edits.rampUpSec));
  if (edits.loops != null) out = replaceProp(out, 'LoopController.loops', propText(src, 'LoopController.loops'), String(edits.loops));
  if (edits.domain != null) out = replaceProp(out, 'HTTPSampler.domain', propText(src, 'HTTPSampler.domain'), edits.domain);
  if (edits.port != null) out = replaceProp(out, 'HTTPSampler.port', propText(src, 'HTTPSampler.port'), edits.port);
  if (edits.protocol != null) out = replaceProp(out, 'HTTPSampler.protocol', propText(src, 'HTTPSampler.protocol'), edits.protocol);

  if (edits.syncTimer != null || edits.threads != null) {
    const on = edits.syncTimer != null ? !!edits.syncTimer : current.syncTimer;
    out = stripSyncTimer(out);
    if (on) out = insertSyncTimer(out, threads);
    // 打不开就明说：脚本结构不常见（线程组自闭合等），别让用户以为「已开启」其实没插进去
    if (on && !/<SyncTimer\b/.test(out)) return { ok: false, error: '脚本里找不到线程组的 hashTree，无法插入集合点' };
  }
  return { ok: true, xml: out };
}

/** 备份固定保留最近 10 份（轮转覆盖最旧槽位，无需主进程删文件） */
export const BACKUP_KEEP = 10;

export function nextBackupSlot(prev: number): number {
  const n = Number.isFinite(prev) ? Math.trunc(prev) : 0;
  return (Math.max(0, n) % BACKUP_KEEP) + 1;
}

/** 备份文件名：<脚本全路径>.bak.<1..10>；同目录、不进脚本库列表（非 .jmx） */
export function backupPathFor(jmxPath: string, slot: number): string {
  const s = Math.max(1, Math.min(BACKUP_KEEP, Math.trunc(Number(slot) || 1)));
  return `${String(jmxPath || '').trim()}.bak.${s}`;
}

/**
 * 从一组备份名里挑出该删的（超出 keep 的旧槽位）。
 * 轮转写入本身不会超过 10 份，这个函数给「已有历史备份」的清理与单测用。
 */
export function pruneBackupNames(names: string[], keep: number = BACKUP_KEEP): string[] {
  const limit = Math.max(1, Math.min(BACKUP_KEEP, Math.trunc(Number(keep) || BACKUP_KEEP)));
  const withSlot = names.map((n) => {
    const m = /\.bak\.(\d+)$/.exec(String(n));
    return { name: String(n), slot: m ? Number(m[1]) : 0 };
  });
  withSlot.sort((a, b) => b.slot - a.slot || b.name.localeCompare(a.name));
  return withSlot.slice(limit).map((x) => x.name);
}
