import type { JtlAnalyzeResult } from '../electron/jmeter-args';
import type { JmxPlan, JmxCsvVar } from '../electron/jmx-script';
import type { RunRecord as PerfStoreRunRecord } from '../electron/perf-store';
import type { CompareSnapshot } from '../electron/perf-compare';

/** 脚本库「接口集合 → 批量 .jmx」的落盘结果（契约 §2.7） */
export interface JmxCreateBatchResult {
  /** 相对脚本库根的路径（POSIX 分隔符） */
  rel: string;
  name: string;
  path: string;
  interfaces: number;
  bytes: number;
  /** 带 CSV 参数化时才有；copied 与 JMX 里写的文件名逐字一致 */
  csv?: { source: string; copied: string; rows: number };
}

export interface CustomField {
  id: string;
  name: string;
  value: string;
  /** true 时按密码字段处理（可复制、默认隐藏） */
  secret?: boolean;
}

export interface Attachment {
  id: string;
  name: string;
  size: number;
  addedAt: string;
  /** 粘贴进来的图片附件会带 mime 与 kind */
  mime?: string;
  kind?: 'image';
  /**
   * 落点（1.25.1）：`note` = 笔记目录下的 attachments（目录模式笔记的截图），
   * `entry` = 全局附件目录。读取时主进程会先找笔记目录再回退全局，所以老附件不受影响。
   */
  scope?: 'note' | 'entry';
  /** 实际落盘目录（排障 / 界面展示用） */
  dir?: string;
}

/** 附件目录里的一个文件（附件集中管理页用；不含内容） */
export interface AttachmentFileMeta {
  id: string;
  /** 加密后文件大小（不是原图大小） */
  size: number;
  updatedAt: string;
  /** 所在目录 / 加密文件的绝对路径（附件管理页展示与定位用） */
  dir?: string;
  file?: string;
  /**
   * 附件来源（1.25.1）：
   * - `note`  = 笔记目录下的 `<笔记目录>/attachments`（目录模式笔记的截图）；
   * - `entry` = 全局附件目录（网址条目附件 / 随手记 / 老附件）。
   */
  scope?: 'note' | 'entry';
}

/**
 * 条目下的「其他角色账号」。
 *
 * 主账号仍是 `entry.username` / `entry.password`（沿用所有现有逻辑：卡片、钉窗、复制、搜索），
 * 这里只放「同一个地址下的其它角色」—— 一个系统往往有 admin / 普通用户 / 只读 三套。
 * 以前这些存在独立的「测试账号」集合里，同一个系统的地址和账号要在两个页面之间对。
 */
export interface EntryAccount {
  id: string;
  /** 管理员 / 普通用户 / 只读 …… */
  role: string;
  username: string;
  password: string;
  note?: string;
}

export interface PasswordEntry {
  id: string;
  name: string;
  envType: string; // 'production' | 'testing' | custom
  url: string;
  username: string;
  password: string;
  notes: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  /** 密码最后一次修改时间（用于过期提醒） */
  passwordUpdatedAt?: string;
  /** 收藏 / 置顶 */
  favorite?: boolean;
  /** TOTP 密钥（Base32），配置后可直接显示动态验证码 */
  totpSecret?: string;
  /** 自定义字段（安全问题、API Key 等） */
  customFields?: CustomField[];
  /** 其他角色账号（v3 起由「测试账号」集合合并而来） */
  accounts?: EntryAccount[];
  /** 附件（加密存储在本地） */
  attachments?: Attachment[];
  deletedAt?: string;
}

/** 密码历史版本 */
export interface PasswordHistoryItem {
  password: string;
  changedAt: string;
}

export interface VaultData {
  entries: PasswordEntry[];
  tags: string[];
}

export type KeybindingId = 'newEntry' | 'search' | 'settings' | 'lock' | 'trash' | 'import' | 'export';

export type ThemeMode = 'dark' | 'light' | 'system';

export type AccentColor = 'teal' | 'indigo' | 'blue' | 'green' | 'orange' | 'rose';

/** 界面密度三档 */
export type Density = 'compact' | 'standard' | 'cozy';

export interface AppSettings {
  clipboardClearDelay: number;
  /** 附件（截图/证书/密钥）存放目录；空 = 数据目录下的 attachments */
  attachDir?: string;
  /** 目录模式测试笔记的存放目录（.md 一篇一个文件）；空 = 未启用目录模式 */
  notesDir?: string;
  /** 周报目录；空 = 用默认（未选择） */
  weeklyDir?: string;
  /** 记录最近 10 条敏感复制（仅内存，锁屏即清空）；默认关闭 */
  clipboardHistory?: boolean;
  /** 快速搜索小窗的测试数据缩写覆盖（键为 GeneratorId；缺省类型用内置默认） */
  quickGenAliases?: Record<string, string[]>;
  /** 全局搜索快捷键（Electron 加速键，如 CommandOrControl+Space）；空 = 用默认 */
  hotkeySearch?: string;
  /** 显示/隐藏窗口的全局快捷键；空 = 用默认 */
  hotkeyToggle?: string;
  /**
   * 随手记小窗的全局快捷键（1.25.0 补）。
   * 主进程一直在写这个键（`main.js` 的 `applyHotkeys`），但 `settings:get` 不返回、
   * 类型里也没有 —— 任何「按 settings 回填」的路径都拿不到它。
   */
  hotkeyQuickNote?: string;
  /** 可选的更新下载源前缀（国内直链）；留空则只走 GitHub */
  updateMirrorUrl?: string;
  /** 周期检查更新间隔（小时）；0 = 仅启动时查一次 */
  updateCheckIntervalHours?: number;
  passwordAutoHideDelay: number;
  autoLockDelay: number;
  /** 自动锁定总开关（默认 true）；false = 永不自动锁定，autoLockDelay 保留旧合法值 */
  autoLockEnabled?: boolean;
  defaultViewMode: 'card' | 'list' | 'system';
  defaultEnvFilter: string;
  theme: ThemeMode;
  /** 主题强调色 */
  accent: AccentColor;
  /** 界面密度（紧凑/标准/宽松） */
  density: Density;
  /** 点最小化时隐藏到系统托盘 */
  minimizeToTray: boolean;
  /** 点关闭按钮时隐藏到托盘（不退出程序） */
  closeToTray: boolean;
  /** 禁止窗口被截图/录屏 */
  contentProtection: boolean;
  /** 开机自启 */
  launchAtLogin: boolean;
  /** 启动时静默检查更新（默认 true）；关掉后只有手动点「检查更新」才联网 */
  updateCheckOnStart?: boolean;
  // ---- 压力测试（JMeter）：只记路径，脚本本身不复制进来 ----
  /** 本机 jmeter.bat / jmeter 路径（设置页或压力测试页选择） */
  jmeterPath?: string;
  /** 上次使用的输出目录 */
  jmeterOutDir?: string;
  /** 上次使用的 .jmx 路径 */
  jmeterLastJmx?: string;
  /** 上次弹过更新提示的版本号（内部字段，避免每次启动都弹） */
  updateNotifiedVersion?: string;
  /** 上次停留的页面 */
  lastPage: string;

  /** 自定义背景图文件名（存在数据目录 background/ 下） */
  backgroundImage?: string;
  /** 背景不透明度 0~0.9 */
  backgroundOpacity?: number;
  /** 背景模糊 px */
  backgroundBlur?: number;
  /** 压暗遮罩 0~0.9 */
  backgroundDim?: number;
  /** 从图片提取的强调色 #rrggbb */
  backgroundAccent?: string;
  /** 是否用图片主色替换强调色 */
  backgroundAutoAccent?: boolean;
  /** 上一次「手动备份」的时间（自动每日备份不更新它，工作台用它算天数） */
  lastBackupAt?: string;
  /** 禅道新 Bug 提醒（后台定时检查） */
  zentaoNotify: boolean;
  /** 提醒检查间隔（分钟） */
  zentaoNotifyInterval: number;
  /** 超期未动提醒：待验证 / 待处理挂太久时也提醒（依赖本地状态快照） */
  zentaoStaleOn: boolean;
  /** 超期天数阈值 */
  zentaoStaleDays: number;
  /** 环境巡检：定时执行（分钟，0 = 关） */
  envProbeInterval: number;
  /** 环境巡检：只在可达性/耗时发生翻转时弹系统通知 */
  envProbeNotifyOnFlip: boolean;
  /**
   * 环境巡检超时（毫秒，1.25.0）。
   * 以前页面上的选择只存在 useState 里，定时巡检写死 8000 —— 慢环境永远超时。
   */
  envProbeTimeoutMs?: number;
  /** 多套禅道配置里当前使用哪一套（id；老数据默认 'zentao'） */
  zentaoActiveId?: string;
  /** 自动备份保留份数（1~60） */
  backupKeep: number;
  /** 异地备份目录（第二目录 / 网盘同步目录），空 = 未启用 */
  backupMirrorDir?: string;
  browserPaths: { [key: string]: string };
  keybindings: Record<KeybindingId, string>;
  /** AI 接入：默认关闭；关着时一个网络请求都不发 */
  aiEnabled?: boolean;
  /** AI 协议：openai（兼容 /chat/completions）| ollama（本机） */
  aiProtocol?: 'openai' | 'ollama';
  /** 服务地址（只到 /v1 这一层，不带查询串） */
  aiBaseUrl?: string;
  /** 模型名 */
  aiModel?: string;
  /** 密钥是否配置过（主进程下发布尔，明文 aiApiKey 永不回渲染层） */
  aiApiKeySet?: boolean;
}

/** AI 通道通用返回（错误分层：off/bad-url/no-model/no-key/address/auth/model/server/...) */
export interface AiResultBase {
  ok: boolean;
  code: string;
  message: string;
  ms?: number;
}
export interface AiTestResult extends AiResultBase {}
export interface AiAskResult extends AiResultBase {
  /** 模型回复正文，仅 ok:true 时有 */
  text?: string;
}
export interface AiMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface BackupFile {
  name: string;
  size: number;
  mtime: string;
}

/** 库自检里的一条问题（electron/vault-audit.js 的返回结构） */
export interface VaultAuditIssue {
  level: 'error' | 'warn' | 'info';
  code: string;
  message: string;
  count: number;
  samples: string[];
}

/** 库自检报告：只读体检结果，不含任何条目内容 */
export interface VaultAuditReport {
  ok: boolean;
  checkedAt: string;
  schemaVersion: number;
  stats: Record<string, number>;
  counts: { error: number; warn: number; info: number };
  issues: VaultAuditIssue[];
}

/** 恢复演练结果：stage 说明卡在哪一步 */
export interface RestoreDrillResult {
  name: string;
  ok: boolean;
  stage: 'format' | 'decrypt' | 'parse' | 'done';
  error?: string;
  bytes?: number;
  report?: VaultAuditReport;
}

/** 数据目录信息（设置页展示用） */
export interface DataLocationInfo {
  dataDir: string;
  defaultDir: string;
  isCustom: boolean;
  vaultFile: string;
  backupDir: string;
  attachDir: string;
  /** 附件目录的默认位置（数据目录/attachments） */
  attachDefaultDir?: string;
  /** 附件目录是否被改到别处 */
  attachIsCustom?: boolean;
  backupCount: number;
  vault: { size: number; mtime: string } | null;
  bak: { size: number; mtime: string } | null;
}

export interface PasswordGenOptions {
  length?: number;
  upper?: boolean;
  lower?: boolean;
  digits?: boolean;
  symbols?: boolean;
  excludeAmbiguous?: boolean;
}

/** 与主进程 VAULT_COLLECTIONS 对应 */
export type WorkspaceKey = 'snippets' | 'notes' | 'checklists' | 'accounts' | 'environments' | 'apiRequests' | 'integrations' | 'codeSnippets'
  | 'ztPresets' | 'apiEnvs' | 'apiHistory'
  /** 接口回归：回归集与运行历史（类型见 utils/regression.ts） */
  | 'regressionSets' | 'regressionRuns'
  /** 环境巡检历史（1.25.0：从 localStorage 迁进加密库） */
  | 'envProbes'
  /** 测试数据生成器的数据集（1.25.0） */
  | 'tdgDatasets'
  /** 本地测试资产工作站（13 项）：元素库 / 代码体检记录 / 覆盖台账 / 用例映射 / Allure 历史。
   *  键名与 electron/vault-schema.js 的 VAULT_COLLECTIONS 逐字一致——**caseMaps 是复数**，
   *  少个 s 不会报错，只会静默返回空数组（契约 C-18）。 */
  | 'pomPages' | 'scanRuns' | 'coverageRuns' | 'caseMaps' | 'allureRuns'
  /** UI 录制器（v1.35.0 / 契约 [C-109]）：录制会话步骤，与 `pomPages` 的元素库通过 `elementId` 关联 */
  | 'uiRecordings';

export interface ZentaoConfig {
  id: string;
  /** 这套配置属于哪家公司/客户（同名项目多，靠它区分） */
  company?: string;
  baseUrl: string;
  account: string;
  password: string;
  updatedAt?: string;
}

/** 我的 Bug 视图：指派给我 / 我提交的 / 待我验证 */
export type MyBugScope = 'assigned' | 'opened' | 'verify';

export interface ZentaoBug {
  id: string;
  title: string;
  status?: string;
  severity?: string;
  pri?: string;
  type?: string;
  assignedTo?: string;
  openedBy?: string;
  /** 禅道登录账号（非显示名）：用于在同一份项目数据里本地派生「我的 Bug」 */
  assignedToAccount?: string;
  openedByAccount?: string;
  product?: string;
  productName?: string;
  date?: string;
  deadline?: string;
  resolution?: string;
  /** 提交 / 解决 / 关闭日期：本地时间 YYYY-MM-DD HH:mm（REST 给的是 UTC，主进程已转换） */
  openedDate?: string;
  resolvedDate?: string;
  closedDate?: string;
  /** 所属模块 id（禅道 REST 只给数字 id） */
  module?: string;
  /** 模块路径（由 tree-ajaxGetOptionMenu 解析，汇总统计用） */
  moduleName?: string;
  /* ---- 以下三个字段只在「跨实例汇总」时由主进程补上 ---- */
  /** 来源禅道配置 id（vault.integrations[].id） */
  instanceId?: string;
  /** 来源禅道显示名（公司/环境） */
  instanceName?: string;
  /** `实例id::产品id`：不同禅道的产品 id 会重名，跨实例必须用它区分 */
  key?: string;
}

/** 跨实例汇总的一个目标（一套禅道配置 + 要拉的项目） */
export interface ZentaoDigestTarget {
  id: string;
  name: string;
  cfg: ZentaoConfig;
  /** 空数组 = 该实例下的全部项目 */
  productIds: string[];
}

/** 跨实例汇总：单个实例的拉取结果 */
export interface ZentaoDigestGroup {
  instanceId: string;
  name: string;
  baseUrl: string;
  ok: boolean;
  error: string;
  bugs: ZentaoBug[];
  /** 产品 id → { 模块 id: 模块路径 } */
  modules: Record<string, Record<string, string>>;
  productIds: string[];
  /** 部分产品失败（重试后仍失败），不影响其它产品 */
  errors?: string[];
}

export interface ZentaoDigestProgress {
  phase: 'fetch';
  index: number;
  total: number;
  name: string;
}

/** 禅道 Bug 详情（从 bug-view 页面解析） */
export interface AuditEntry {
  at: string;
  action: string;
  detail?: string;
}

/** 剪贴板历史的一条（内容只在内存与加密文件里，界面默认只显示长度） */
export interface ClipHistoryItem {
  text: string;
  at: string;
}

export interface NotifyStatus {
  enabled: boolean;
  interval: number;
  configured: boolean;
  unlocked: boolean;
  lastCheck: {
    at: string; ok: boolean; total?: number; fresh?: number; error?: string;
    /** 超期提醒是否开启（快照里记录当次口径） */
    staleOn?: boolean;
    staleDays?: number;
    /** 当次统计到的超期数：待验证 / 待处理 */
    stale?: { verify: number; handle: number };
    /** 超期明细（通知中心展示，主进程截断到 20 条） */
    staleRows?: {
      verify: Array<{ id: string; title: string; days: number; status: string }>;
      handle: Array<{ id: string; title: string; days: number; status: string }>;
    };
  } | null;
  /** 超期提醒开关与阈值（setting 项，随状态一起回给界面） */
  staleOn?: boolean;
  staleDays?: number;
}

/** 禅道 Bug 附件（url 是要带登录态才能取的 file-download / file-read 地址） */
export interface ZentaoAttachment {
  name: string;
  url: string;
}

export interface ZentaoBugDetail {
  id: string;
  title: string;
  productName?: string;
  steps: string;
  attachments: ZentaoAttachment[];
  url: string;
  /** 重现步骤里的截图（主进程带登录态取回后转成 dataURL，渲染层才能直接显示） */
  images?: { src: string; name: string; dataUrl: string }[];
  /** 流转记录（谁在什么时候做了什么） */
  history?: { action: string; label: string; time: string; who: string; text: string }[];
  /** 正文里一共几张图 / 其中几张没取到 */
  imageTotal?: number;
  imageFailed?: number;
}

/** 禅道筛选预设 */
export interface ZentaoPreset {
  id: string;
  name: string;
  project?: string;
  status?: string;
  severity?: string;
  query?: string;
  updatedAt: string;
}

/** 接口调试：环境（一组变量） */
export interface ApiEnv {
  id: string;
  name: string;
  /** 每行 key=value */
  vars: string;
  updatedAt: string;
}

/** 接口调试：请求历史 */
export interface ApiHistoryItem {
  /** 请求名称（保存过就有；没有则界面显示「未命名」） */
  name?: string;
  id: string;
  method: string;
  url: string;
  status: number;
  timeMs: number;
  at: string;
}

export interface WeeklyFile {
  name: string;
  size: number;
  mtime: string;
}

/** 用例库：文件夹（一级 = 系统，二级 = 模块） */
export interface CasesDir {
  name: string;
  /** 相对用例库根的路径，POSIX 分隔符 */
  rel: string;
  mtime: string;
  /** 该文件夹顶层文件数（不递归） */
  fileCount: number;
  /** 该文件夹下的一级子文件夹数（系统节点用它显示「模块数」） */
  dirCount: number;
}

/** 用例库：用例文件（md / markdown 可在应用内执行并记录进度） */
export interface CasesFile {
  name: string;
  rel: string;
  size: number;
  mtime: string;
  ext: string;
  /** Markdown 用例的解析与执行进度（没解析出用例时缺省） */
  caseProgress?: CaseProgress;
}

/** 用例库：一次目录列表 */
export interface CasesListing {
  configured: boolean;
  root: string;
  rel: string;
  dirs: CasesDir[];
  files: CasesFile[];
}

/** 禅道「项目」（即产品） */
export interface ZentaoProject {
  id: string;
  name: string;
  status?: string;
  /** 所属项目集 id（禅道 products 的 program 字段） */
  program?: string;
  /** 项目集名称（重名项目靠它区分） */
  programName?: string;
  /** 用户手动补进来的项目（接口没返回，靠 id 单查或占位） */
  manual?: boolean;
}

export interface ApiResponseData {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  size: number;
  timeMs: number;
  /** 响应里的原始 Set-Cookie（已被收进会话罐） */
  setCookies?: string[];
}

/** 会话 Cookie 罐里的一条（只在内存，锁定即清） */
export interface ApiJarCookie {
  origin: string;
  name: string;
  /** 0 = 会话级 */
  expiresAt: number;
}

/** WebSocket / SSE 长连接推回来的事件（1.23.0） */
export interface WsEvent {
  /** 连接 id（wsConnect / sseConnect 返回的那个） */
  id: string;
  type: 'open' | 'message' | 'close' | 'error';
  /** 文本内容；open/close/error 时是给人看的一句话 */
  data: string;
  /** SSE 的 event: 名（默认 message） */
  event?: string;
  /** WebSocket 二进制帧 */
  binary?: boolean;
  /** 收到的字节数 */
  bytes?: number;
  at: string;
}

export interface Snippet {
  id: string;
  title: string;
  sql: string;
  tags: string[];
  updatedAt: string;
}

/**
 * 笔记的关联对象（1.25.0）。
 *
 * 用途：踩坑记录往往对应「某个系统的某个地址」「某条缺陷」「某个环境」，
 * 以前只能在正文里手写「#1234 那个 bug」，靠人肉搜索关联。
 * 这里只存引用（kind + id），不复制内容 —— 被引用对象改名/删除时笔记不会跟着变脏，
 * 反查时由界面按 id 去对应集合里取，取不到就显示「已删除」。
 *
 * **纯本地**：不写回禅道、不修改禅道任何数据，只是本地笔记上的一个标记。
 */
export interface NoteLink {
  kind: 'entry' | 'bug' | 'env' | 'checklist';
  /** 对应集合里的 id；bug 用禅道 bug id（纯数字字符串） */
  id: string;
  /** 冗余一份标题，被引用对象删了也能看出原来指的是什么 */
  label?: string;
}

export interface Note {
  id: string;
  title: string;
  content: string;
  tags: string[];
  updatedAt: string;
  /**
   * 1.24.3：原来有「SQL 片段」和「测试笔记」两个独立菜单，底层都是
   * 标题 + 正文 + 标签 + 时间的加密集合，只是渲染方式不同。现在合并为一个页面，
   * 用这个字段区分 SQL 语句（等宽 / 一键复制）和 Markdown 笔记。
   * 老数据没有这个字段，一律按 'note' 处理。
   */
  /**
   * 1.25.0：新增 'weekly' —— 周报句式片段也存在 notes 集合里（不额外建集合），
   * 靠这个值区分。笔记页要把 weekly 过滤掉，否则片段会污染笔记列表。
   */
  kind?: 'note' | 'sql' | 'weekly';
  /** 关联的条目 / 缺陷 / 环境 / 用例（1.25.0）；老数据没有 = 无关联 */
  links?: NoteLink[];

  /* ---- 1.30.2：SQL 片段专用（只对 kind==='sql' 有意义，其余 kind 不读不写，缺省 = 空） ----
   * 独立页 `SqlSnippets.tsx` 用这四个字段，数据仍住在 notes 集合里：
   * 不新建集合、不动 vault 版本号，老条目没有这些字段 → 界面按空处理，保存时补齐。 */
  /** 库 / 环境，如 test_order、预发 */
  dbOrEnv?: string;
  /** 变量说明，如 {{orderNo}} = 订单号；{{today}} = 今天 */
  varHint?: string;
  /** 备注 */
  remark?: string;
  /** 收藏（左侧「收藏」筛选 + KPI 用） */
  starred?: boolean;
}

/**
 * 周报句式片段（1.25.0）。
 *
 * 「下周工作计划」「本周总结」这类段落每周都要重写一遍，实际只是换几个数字。
 * 片段存在 notes 集合里（`kind: 'weekly'`），跟着加密库走，不额外建集合。
 */
export interface WeeklySnippet {
  id: string;
  title: string;
  content: string;
  updatedAt: string;
}

/**
 * 测试数据生成器的「数据集」（1.25.0）。
 *
 * 每次造数都要把类型、条数、各类型参数重填一遍。数据集把整份 GenerateConfig
 * 存进加密库，下次一键载入。存的是配置而不是生成结果 —— 结果可能上万条，
 * 存进 vault 会让每次保存都变慢。
 */
export interface TdgDataset {
  id: string;
  name: string;
  /** 生成配置（结构见 utils/tdg/types.ts 的 GenerateConfig，这里用 unknown 避免循环依赖） */
  config: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export interface Checklist {
  id: string;
  title: string;
  description: string;
  items: ChecklistItem[];
  updatedAt: string;
}

export interface TestAccount {
  id: string;
  role: string;
  system: string;
  envType: string;
  username: string;
  password: string;
  note: string;
  updatedAt: string;
}

export interface EnvEntry {
  id: string;
  system: string;
  envType: string;
  url: string;
  note: string;
  updatedAt: string;
}

/** 单条巡检结果 */
export interface EnvProbeResult {
  /** 巡检目标 id（环境条目 id），用于回填到表格行 */
  id?: string;
  url: string;
  ok: boolean;
  status?: number;
  ms: number;
  error?: string;
}

export interface EnvProbeData {
  results: EnvProbeResult[];
  summary: { total: number; ok: number; fail: number; slow: number; avgMs: number; slowest: string };
  timeoutMs: number;
}

/** 断言的检查类型 */
export type AssertOp = 'status' | 'time' | 'json' | 'body' | 'header' | 'jsonValid';

/** 响应结构快照：只记类型不记值，用来发现「字段被删/改名/换类型」 */
export type SchemaType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null' | 'mixed';

export interface ApiSchemaNode {
  t: SchemaType;
  /** t=object 时：字段名 → 子节点 */
  fields?: Record<string, ApiSchemaNode>;
  /** t=array 时：元素节点 */
  item?: ApiSchemaNode;
}

export interface ApiSnapshot {
  at: string;
  schema: ApiSchemaNode;
}

export interface SchemaDiff {
  added: string[];
  removed: string[];
  changed: { path: string; from: SchemaType; to: SchemaType }[];
  comparable: boolean;
}

/** 一条断言（1.6.0 起断言是可加可减的行列表，不再局限于 5 个固定槽位） */
export interface AssertRule {
  id: string;
  op: AssertOp;
  /** json 路径 / 响应头名；status、time、body、jsonValid 不用 */
  target?: string;
  /** 期望值：状态码(200/2xx)、耗时上限、JSON 期望值、包含文本 */
  value?: string;
  /** 取反：不等于 / 不包含 / 路径不存在 / 响应头不存在 */
  negate?: boolean;
}

/** 提取变量的规则：从响应里按路径取值，存进批量运行的变量池 */
export interface ApiExtractRule {
  name: string;
  /** 响应 JSON 路径，如 data.token / data.list[0].id */
  path: string;
}

/** 断言配置：规则列表 + 1.5.x 旧字段（只读兼容，保存时统一写 rules） */
export interface ApiAssertions {
  rules?: AssertRule[];
  /** @deprecated 旧数据兼容：期望状态码 */
  status?: string;
  /** @deprecated 旧数据兼容：响应时间上限（ms） */
  maxMs?: string;
  /** @deprecated 旧数据兼容：JSON 取值路径 */
  jsonPath?: string;
  /** @deprecated 旧数据兼容：路径值需包含的内容 */
  jsonValue?: string;
  /** @deprecated 旧数据兼容：正文必须包含的关键字 */
  contains?: string;
}

export interface ApiRequest {
  id: string;
  name: string;
  /** 来源分组（从 Postman / Apifox 集合导入时保留文件夹路径） */
  group?: string;
  method: string;
  url: string;
  headers: string;
  body: string;
  /** KEY=VALUE 每行一个，用于 {{变量}} 替换 */
  variables?: string;
  /** Cookie（旧字段，读取时会合并进 headers.Cookie，不再单独展示） */
  cookies?: string;
  /** 请求体类型：json / form / multipart / raw / none */
  bodyType?: 'json' | 'form' | 'multipart' | 'raw' | 'none';
  /** raw 时的 Content-Type */
  rawContentType?: string;
  /** 断言配置 */
  assertions?: ApiAssertions;
  /**
   * 变量提取：从这次响应里取一个值，存进批量运行的变量池，
   * 后面的请求用 {{name}} 就能拿到（登录拿 token 再调业务接口）。
   */
  extract?: ApiExtractRule[];
  /** 响应结构快照（存一次，以后每次发送都跟它比结构有没有变） */
  snapshot?: ApiSnapshot;
  updatedAt: string;
}

export type ViewMode = 'card' | 'list' | 'system';
export type SearchField = 'all' | 'name' | 'url' | 'username' | 'tags';
/** 排序字段 */
/**
 * 列表排序字段（1.25.0 扩展）。
 *
 * 原来只有 updatedAt / createdAt / name 三个，而列表视图的表头有 环境 / URL / 账号 列。
 * 那几列以前靠 `EntryList` 内部的本地排序，但 Dashboard 是「先 slice(0,120) 再传进去」，
 * 所以点表头只对已渲染的 120 条生效 —— 第 121 条起顺序是乱的。
 * 现在把这几列也纳入 store 的全局排序，表头点击只改 store。
 */
export type SortField = 'updatedAt' | 'createdAt' | 'name' | 'envType' | 'url' | 'username';
/** 排序方向 */
export type SortOrder = 'desc' | 'asc';
/** 旧版合并排序，兼容 */
export type SortOption = 'updatedAt-desc' | 'updatedAt-asc' | 'createdAt-desc' | 'createdAt-asc' | 'name-asc' | 'name-desc';
export type ConflictStrategy = 'skip' | 'overwrite' | 'duplicate';

/**
 * JMeter 运行输出·单行（M3 起批次信封里的元素形状，契约 §3.3）。
 * 逐行形状 { runId, stream, line } 已在 M3 停发：runId 提为信封顶层字段，单行不再重复携带。
 */
export interface JmeterLogLine {
  stream: 'out' | 'err' | 'cmd' | 'warn';
  line: string;
}

/**
 * `jmeter:output` 批次信封（M3-C 起，契约 §3.3）：主进程用 createLogBatcher 聚合——
 * 150ms 窗口且每批 ≤200 行、全局限速 ≤1 批/150ms（≈6.67 批/秒）；`jmeter:done` 之前剩余行必已 flush。
 */
export interface JmeterOutputBatch {
  runId: string;
  /** 本次运行的序号（= jmeter:done.seq / run.json.seq）；不是批次号 */
  seq: number;
  lines: JmeterLogLine[];
  /** 本批在 150ms 窗口内超过 200 行上限被丢弃的行数（界面累加为「已省略 N 行」） */
  omitted: number;
}

/**
 * `jmeter:progress` 载荷（M3-C 新增事件，契约 §3.3）：jtl 流式解析进度。
 * 解析期间 100ms 节流 + 收尾一次；phase 目前只有 'parse'（仅在运行期、退出码 0 且有 jtl 时出现）。
 */
export interface JmeterProgress {
  runId: string;
  phase: 'parse';
  /** 已扫描行数（表头行计入） */
  lines: number;
  /** 已扫描字节数（UTF-8） */
  bytes: number;
  /** 可选：百分比（当前聚合器不算，缺省不传） */
  percent?: number;
}

/** JMeter 运行结果事件（jmeter:done）。旧字段不变；M1/M2 起新增字段全部可选 */
export interface JmeterDone {
  runId: string;
  code: number | null;
  ok: boolean;
  stats: {
    samples: number;
    errors: number;
    errorPct: number;
    avg: number;
    min: number;
    max: number;
    p90?: number;
    p95?: number;
    p99?: number;
    wallMs?: number;
    tps: number;
    topErrorCode?: { code: string; count: number } | null;
  } | null;
  statsFrom: string;
  jtlPath: string;
  reportDir: string;
  logPath: string;
  /** M1 可选：新布局（<outDir>/<scriptKey>/<seq>/）字段 */
  seq?: number;
  runDir?: string;
  runJsonPath?: string;
  status?: 'success' | 'failed' | 'aborted' | 'interrupted' | 'invalid' | '';
  saved?: boolean;
  /** M2 可选：自动比对快照（无基线/比对失败为 null） */
  compare?: CompareSnapshot | null;
  /** M2 可选：指标来源 'jtl' | 'console' | 'legacy' | '' */
  metricsSource?: string;
  /** M3 可选：jtl 超闸门（bytes/rows）或被聚合器判 unparsable 时为 { reason }，否则 null（来自 metrics.omitted） */
  omitted?: { reason: 'bytes' | 'rows' | 'unparsable' } | null;
  /** M4 可选：试跑（trial:true）——仅试跑事件带 true；临时目录、不占序号、不写 run.json、无 compare */
  trial?: true;
  /** M4 可选：首个失败样本 { label, code }；无失败样本为 null（试跑用于「N 个样本失败：label · 错误码 code」） */
  firstFailure?: { label: string; code: string } | null;
  /** M4 可选：非试跑且关闭保存开关（saveResult/saveLog=false）导致部分/全部制品被清时为 true */
  skippedSave?: boolean;
}

export interface JmeterHistoryRecord {
  id: string;
  at: string;
  jmx: string;
  jmxName: string;
  mode: string;
  threads: number;
  loops: number;
  ok: boolean;
  code: number | null;
  samples: number;
  errors: number;
  errorPct: number;
  avg: number;
  max: number;
  tps: number;
  jtlPath: string;
  reportDir: string;
  logPath: string;
  /** M2 可选：由 run.json 派生的记录带序号（第几次运行） */
  seq?: number;
}

export interface CodelabDetect {
  node: { ok: boolean; path: string };
  python: { ok: boolean; path: string };
  java: { ok: boolean; java: string; javac: string };
  supported: string[];
}

export interface CodelabDone {
  runId: string;
  ok: boolean;
  code: number;
  timedOut: boolean;
  ms: number;
  dir: string;
  phase?: string;
}

/** 代码调试的片段库条目（存在 vault 的 codeSnippets 集合里，跟着加密库走） */
export interface CodelabSnippet {
  id: string;
  name: string;
  lang: string;
  code: string;
  createdAt: string;
  updatedAt: string;
}

/** JMeter 运行参数 */
export interface JmeterRunOptions {
  jmeterPath?: string;
  jmxPath: string;
  mode: 'log' | 'report';
  outDir: string;
  threads?: number;
  loops?: number;
  /** 可选：JDK 根目录（不传用设置/自动探测） */
  javaHome?: string;
  /** 可选：爬坡（秒），服务端 validate 正整数 */
  rampUpSec?: number;
  /** 可选：脚本库相对路径（脚本库载入的脚本才有） */
  libRel?: string;
  extraArgs?: string[];
  /** M4 可选：保存结果制品（result.jtl / report）；缺省取设置 jmeterSaveResult（再缺省 true） */
  saveResult?: boolean;
  /** M4 可选：保存日志（jmeter.log / jmeter-engine.log）；缺省取设置 jmeterSaveLog（再缺省 true） */
  saveLog?: boolean;
  /** M4 可选：试跑（强制 1×1 / log / 不保存 / 临时目录；不占序号、不建 run 目录、不写 run.json）；结果走 jmeter:done.trial + firstFailure */
  trial?: boolean;
}

export interface JmeterDetectInfo {
  jmeterPath: string;
  from: string;
  java: {
    ok: boolean;
    /** JDK 根目录（JAVA_HOME 那种），可能为空 */
    home: string;
    /** 实际使用的 java 可执行文件 */
    exe: string;
    version?: string;
    /** settings / env / scan / path */
    source?: string;
    /** 环境变量 JAVA_HOME 的值（可能已失效） */
    envHome?: string;
    envHomeOk?: boolean;
    candidates?: { home: string; source: string; error?: string }[];
  };
  candidates: string[];
}

/* ---- 压力测试 v2 · 运行中心（M2-D 新增通道，契约 §3.2） ---- */

/**
 * run.json 运行记录（schema 1）：字段与 electron/perf-store.d.ts 的 RunRecord 一致；
 * 此处把 compare 收窄为 CompareSnapshot | null（run.json 落盘时是快照对象，running/无基线为 null）。
 */
export interface RunRecord extends PerfStoreRunRecord {
  compare: CompareSnapshot | null;
}
export type { CompareSnapshot };

/** perf:runs 的 data：runs 按 seq 降序；lockedBaseline* 读自 index.json（G-UI-01，未锁为 null） */
export interface PerfRunsData {
  scriptKey: string;
  runs: RunRecord[];
  lockedBaselineRunId?: string | null;
  lockedBaselineSeq?: number | null;
  lockedBaselineLockedAt?: string | null;
}

/** perf:baseline-set 的 data：只写 index.json（不改任何 run.json）；runId=null 解除后两个字段均为 null */
export interface PerfBaselineSetData {
  lockedBaselineRunId: string | null;
  lockedBaselineSeq: number | null;
}

/** perf:export 的 what：compare / metrics（M2-D）；summary / json（M4-D） */
export type PerfExportWhat = 'compare' | 'metrics' | 'summary' | 'json';

/**
 * perf:export 的 data：写进该 run 目录的绝对路径与 UTF-8 字节数（覆盖写幂等）。
 * what='json'（M4-D）不落新文件：{ path: run.json 路径, json: run.json 内容（含 compare 快照） }，无 bytes。
 */
export interface PerfExportData {
  path: string;
  /** compare / metrics / summary：落盘文件的 UTF-8 字节数；what='json' 时不带 */
  bytes?: number;
  /** 仅 what='json'：盘上 run.json 的内容（含 compare 快照） */
  json?: RunRecord;
}

/* ---- 压力测试 v2 · 运行中心（M4-D 新增通道，契约 §3.2 / §1.6） ---- */

/** perf:preflight 的检查项（与 electron/perf-runner.d.ts 的 PreflightItem 同形；level=error 阻断，warn 只提示，ok 通过） */
export interface PerfPreflightItem {
  level: 'error' | 'warn' | 'ok';
  /** 检查项标识：jmx / outDir / jmeter / java / datasets / sync-timer … */
  code: string;
  message: string;
  /** 可执行的修复建议（error/warn 项一般都有） */
  fix?: string;
}

/** perf:preflight 的 data（§1.6 PreflightResult）：ok=false 时 items 一次列全全部 error（AC-46） */
export interface PerfPreflightResult {
  ok: boolean;
  items: PerfPreflightItem[];
}

/** perf:run-delete 的 data：deleted=false 表示本来就不存在（幂等）；artifactsRemoved 为随目录一并删掉的制品名 */
export interface PerfRunDeleteData {
  deleted: boolean;
  artifactsRemoved: string[];
}

/** perf:prune 的 data：只清制品（run.json 全部保留）；deleted 按 seq 升序；kept = 有效记录数 − deleted.length；dryRun 只报告不删 */
export interface PerfPruneData {
  deleted: Array<{ seq: number; freedBytes: number }>;
  kept: number;
  dryRun: boolean;
}

/** 单个全局快捷键的注册结果 */
export interface HotkeySlotResult {
  /** 想注册的加速键，如 CommandOrControl+Space */
  want: string;
  /** 展示名，如 Ctrl+空格 */
  label: string;
  ok: boolean;
  accel: string;
  /** conflict=被占用 / same=和另一个键重复 / '' */
  reason: '' | 'conflict' | 'same';
  /** 默认键被占用后自动换成了兜底键 */
  fallback?: boolean;
}

export interface HotkeyApplyResult {
  success: boolean;
  error?: string;
  rolledBack?: boolean;
  data?: { search: HotkeySlotResult; toggle: HotkeySlotResult; quicknote: HotkeySlotResult };
  /** 应用后的实际状态（失败时是回滚后的状态） */
  info?: HotkeyInfo;
}

/** 实际生效的全局快捷键 */
export interface HotkeyInfo {
  search: string;
  toggle: string;
  searchOk: boolean;
  toggleOk: boolean;
  searchAccel: string;
  toggleAccel: string;
  searchDefault: string;
  toggleDefault: string;
  /** 默认键的加速键原值（「恢复默认」时直接发给主进程） */
  searchDefaultAccel: string;
  toggleDefaultAccel: string;
  searchIsDefault: boolean;
  toggleIsDefault: boolean;
  /** 随手记小窗（全局键直接出小记事本，不弹主窗口） */
  quicknote: string;
  quicknoteOk: boolean;
  quicknoteAccel: string;
  quicknoteDefault: string;
  quicknoteDefaultAccel: string;
  quicknoteIsDefault: boolean;
}

/* ------------------------------------------------------------------ *
 * 本地测试资产工作站：结果类型（契约 C-45 / C-46）
 * **字段以主进程实际返回为准**（electron/ipc-scan.js、electron/ipc-tdg.js），
 * 不照契约旧稿抄——旧稿与实现已经对不上（如 `files` 是 number 不是列表）。
 * 1.36.0：git 域（`git:probe` / `git:diff` 与 3 个结果类型）随「代码体检去掉 Git 影响面」下线，已删除。
 * ------------------------------------------------------------------ */

export type ScanSeverity = 'high' | 'medium' | 'low';

/** `scan:rules` 的规则元信息（= `electron/scan-rules.js` 的 `rulesOf()` 输出，逐字段一致） */
export interface ScanRuleMeta {
  id: string;
  severity: ScanSeverity;
  title: string;
  desc: string;
  category: string;
}

export interface ScanPack {
  /** 1.36.0：`coverage` 包（接口覆盖取数）随资产台账下线，只剩 `audit` */
  id: 'audit';
  label: string;
  rules: ScanRuleMeta[];
}

/** `scan:rules` → `{ packs }` */
export interface ScanRulesResult {
  packs: ScanPack[];
}

/** `scan:run` 的一条命中 */
export interface ScanFinding {
  ruleId: string;
  severity: ScanSeverity;
  title: string;
  /** 相对 root 的 POSIX 路径 */
  file: string;
  /** 1-based；整文件级规则为 0 */
  line: number;
  /** 只含命中行原文，≤200 字符 */
  snippet: string;
  /**
   * **历史字段，暂无产出方**：`coverage` 包（接口覆盖取数）已于 1.36.0 下线，
   * `scan-rules` 不再产出 `method` / `path`；保留这两个键是为了仍然能读旧 `scanRuns` 记录
   * （删入口不删数据）。新记录里它们不会出现——别据此判断「有产出方在写」。
   */
  method?: string;
  path?: string;
}

/**
 * `scan:run` 的截断原因**单一真源**（属 `[C-09]` 的 11 值枚举，scan 侧只用这 6 个）。
 *
 * **scan 侧不含 `'files'`**（`[C-09] v17` 裁定）：`'files'` 原本只归 `allure:parse`（≤5000 文件）
 * ——该通道随结果中心在 1.36.0 下线，这个取值在 scan 侧**仍然不许出现**（历史记录里可能还有），
 * scan 的文件数触顶一律用 `'max-files'`。以前这里多写了一个 `'files'`，与
 * `electron/scan-collect.d.ts` 的 6 值声明不一致（第 1 轮评审 R-03）。
 *
 * 顺序就是**优先级**（多类同时触顶只报一个）：`timeout > max-files > depth > file-size > suppressed > findings`。
 * 运行时数组与 `electron/scan-collect.js` 的 `TRUNCATED_REASONS` 由
 * `src/utils/__tests__/scanConstants.test.ts` 做相等断言（改一侧不改另一侧会红）。
 *
 * v16 起语义：`'findings'` 只表示**明细**到顶（总数仍由 `totalFindings` 给出，不再「不可知」）；
 * `'suppressed'` 表示同文件同规则的命中被折叠（**不等于**明细被砍，界面不许再说「命中数可能偏少」）。
 */
export const SCAN_TRUNCATED_REASONS = [
  'timeout',
  'max-files',
  'depth',
  'file-size',
  'suppressed',
  'findings',
] as const;

export type ScanTruncatedReason = typeof SCAN_TRUNCATED_REASONS[number];

/** `scan:run` 的 data（11 个字段 + 可选 truncatedReason） */
export interface ScanRunResult {
  root: string;
  /** 1.36.0：只剩 audit（coverage 包随资产台账下线） */
  pack: 'audit';
  /** 真正读过的**文件数**（不是列表）；等于 `fileList.length` */
  files: number;
  /** 读过的文件相对路径（POSIX 分隔符），供 UI 展示 */
  fileList: string[];
  bytes: number;
  /** 因是符号链接而跳过、未参与统计的条目数（`[C-54]` 必填） */
  skippedSymlinks: number;
  /**
   * 被**守卫**挡掉、未参与统计的条目数（第 1 轮评审 S-03；`[C-54]` v17 必填）。
   *
   * 两类守卫：① `SKIP_DIRS` 目录跳过（含 `coverage`）；② `.min.` / `.bundle.` /
   * `app.asar.unpacked` 产物路径 negative。**目录按 1 个条目计**、不递归统计其内部文件数
   * （递归数 `node_modules` 会吃光 60 s 预算，且那个数对用户没有意义）。
   *
   * 为什么必须有：v16 的两个守卫是**静默**生效的——用户读到「0 命中」会误判仓库干净，
   * 而 `sec-*` 若正好落在被挡掉的产物里就永远不会报（C-09「禁止静默截断」同理）。
   */
  skippedByGuard: number;
  truncated: boolean;
  truncatedReason?: ScanTruncatedReason;
  counts: { high: number; medium: number; low: number };
  /**
   * 被**每规则上限**（`MAX_HITS_PER_RULE` = 3 条/规则/文件）折叠掉、没有出现在 `findings` 里的命中总数
   * （RC-01：折叠必须可见，否则用户以为看到的就是全部）。
   *
   * **运行时每个包都会给**（`audit` / `coverage` 都走同一个返回对象，无折叠时为 0，
   * 见 `electron/ipc-scan.js` 的 `data.suppressed`），所以用「可选 + `?? 0`」而不是必填：
   * 渲染层若连到旧版主进程（不带这个字段）也不会因为类型报错而炸。
   *
   * v16/v17 口径（**旧说明已作废**）：折叠**只置** `truncatedReason: 'suppressed'`，它**不是**
   * 「明细被砍」——`'findings'` 专指明细到顶（总数已知）。两者是两件事，界面要分别说：
   * 折叠说「另有 N 条同类命中已折叠」，明细到顶说「命中 N 条，明细展示前 2000 条」。
   * （旧注释曾写「与 suppressed > 0 配套看 truncatedReason: 'findings'」，与实现相反，第 1 轮评审 C5。）
   */
  suppressed?: number;
  /**
   * 当次**全仓命中总数**（契约 C-30 v16）。
   *
   * 不变量：`counts.high + counts.medium + counts.low === totalFindings`，
   * 且 `findings.length <= totalFindings`（未到明细上限 2000 时两者相等）。
   * 明细到顶后后端**继续扫描、只计数**，所以这是真数，不是估计。
   */
  totalFindings: number;
  findings: ScanFinding[];
  ms: number;
}

/* ------------------------------------------------------------------ *
 * 元素库 · 定位/试跑（1.36.0 / B8，契约 §12.6 / §12.7，裁定 Q4 / Q5）
 *
 * 四件事写死在这里，别在 UI 里各自解释：
 *   1. `el:deps` 只回**两盏灯**，且**只回脱敏后的目录**（`<工作目录>`）——真实绝对路径不出主进程；
 *   2. `el:trial-run` 的三种「不是 0 命中」必须分得开：`hit=0`（选择器未命中）/
 *      `loginRequired=true`（页面需要登录）/ 依赖缺失（`success:false` + 固定文案）；
 *   3. 截断原因**只用既有枚举** `'timeout'`（细分写 `message`，不新增取值）；
 *   4. 工作目录与 `.pm-profile/` **不进 vault、不进备份、不进导出**，目录由渲染层每次传入。
 * ------------------------------------------------------------------ */

/** `el:deps` 的一盏灯（`node` / `playwright` 两项，永远两项都回） */
export interface ElDepsLamp {
  id: 'node' | 'playwright';
  label: string;
  /** 缺任一项就是 `'red'` + `fixHint`，不假装可用 */
  state: 'green' | 'red';
  detail: string;
  fixHint?: string;
}

/** `el:deps` → `{ lamps, dir, ready }`（`dir` 已脱敏成 `<工作目录>`） */
export interface ElDepsResult {
  lamps: ElDepsLamp[];
  dir: string;
  ready: boolean;
}

/** `el:trial-run` 的入参条目（`items ≤ 20`、`locator ≤ 500` 字符） */
export interface ElTrialInputItem {
  /**
   * 与 `POM_LOCATOR_KINDS` 同一套取值（契约 [A0-5]：清单唯一真源在生成器，三处逐项同序）。
   *
   * 这里写成 10 个值而不是 5 个，是因为渲染层把 `PomLocatorKind` 原样传进来：
   * 类型窄于真源会让 `ElTrialInputItem[]` 的赋值直接报错（A₀ 扩枚举后的真实 TS 错误）。
   */
  kind: 'css' | 'xpath' | 'text' | 'role' | 'pw' | 'label' | 'placeholder' | 'alttext' | 'title' | 'testid';
  locator: string;
  /**
   * `kind==='role'` 必填：**可访问名**（与页面对象元素对象的 `role` 字段同义）。
   * `locator` 才是角色（button / textbox …）—— 契约 [A0-6]② 修正过这对字段的方向。
   */
  roleName?: string;
  name?: string;
}

/** 读到的计算样式（只有 `withStyle: true` 才回） */
export interface ElTrialStyle {
  color: string;
  background: string;
  fontSize: string;
  fontWeight: string;
  display: string;
}

/** `el:trial-run` 的一条结果 */
export interface ElTrialItem {
  kind: string;
  locator: string;
  /** `count()` 的命中数：0 = 选择器未命中（与「需要登录」不是一回事） */
  hit: number;
  visible: boolean;
  /** `click({ trial: true })` 只做可操作性检查，不真点 */
  trial: 'ok' | 'fail' | 'skip';
  /** Playwright 原文（不吞、不改写；`trial='fail'` 时才有） */
  error?: string;
  /** 命中元素的截图（落在系统临时目录） */
  shotPath?: string;
  style?: ElTrialStyle | null;
}

/** `el:trial-run` → `{ results, ms, truncated?, truncatedReason? }` */
export interface ElTrialResult {
  results: ElTrialItem[];
  ms: number;
  /** 超时/条目段超预算时为 true：**已完成的结果照回**，不许静默丢 */
  truncated?: boolean;
  /** 只用既有枚举 `'timeout'`（细分在 `message`） */
  truncatedReason?: ScanTruncatedReason;
  /** true = 停在登录页；此时 `results` 通常为空，界面提示登录而不是「未命中」 */
  loginRequired?: boolean;
  message?: string;
  /**
   * 1.39.0（评审 R2 / N1）：登录态存档降级提示。
   *
   * 非空 = 「这次的登录态存档读/写失败了，本次结果可能没带上登录态」——
   * ④ 复发时这就是第一现场，所以它必须出现在回包里（而不是只躺在子进程 stderr 里）。
   * 只放错误**类别**（`state-restore-parse-failed` 这类短码），不含 cookie 内容。
   */
  stateDegraded?: string;
}

/* ------------------------------------------------------------------ *
 * 元素库 1.37：登录态分桶（契约 [E1] §3）与登录态体检（契约 [E2] §4）
 *
 * 三条口径写死：
 *   1. 桶目录**永远由主进程算**（`<工作目录>/.pm-profile/p-<16hex>`），渲染层只传
 *      「工作目录 + origin + 账号别名」这类语义，不许自己拼路径（契约 §2.5）；
 *   2. 登录态目录与桶索引**不进 vault / 备份 / 导出**（`.pm-profile/` 是 Chrome 自己加密的）；
 *   3. 体检结论只有四种且互斥：`logged-in | logged-out | unknown | env-missing`，
 *      `unknown` **不许**被界面渲染成「已登录」或「选择器未命中」（契约 §12.6 / §4.5 文案红线）。
 * ------------------------------------------------------------------ */

/** 索引里的一只桶（`el:profile-bucket op:'list'` 的一条） */
export interface ElProfileBucketRef {
  /** sha256(`origin|账号别名`) 的前 16 个小写 hex */
  hash: string;
  /** 索引明文里的 origin（索引损坏时由磁盘反推，此时为空串） */
  origin: string;
  accountAlias: string;
  createdAt: string;
  lastUsedAt: string;
  /** 索引里有、磁盘上还有没有（用户手删目录 → false） */
  exists: boolean;
  /** 从 legacy 旧单 profile 迁移来的 */
  migratedFrom?: string;
  /** 磁盘上有、索引里没有（索引损坏或被人改过）——**绝不自动删** */
  orphan?: boolean;
  /**
   * 桶体积（字节；裁决 Q8）。
   *
   * `null` 的语义写死 = **算不出来**（权限不足 / 遍历文件数超上限 / 单桶耗时超预算 /
   * 目录已不存在），**不是 0**：界面必须显示「未知」，不许渲染成「0 B」
   * （把「没算到」说成「空桶」会引导用户去删一个其实有几十 MB 的桶）。
   */
  sizeBytes: number | null;
}

/** 正在跑（试跑 / 体检）的桶（界面据此把按钮置灰） */
export interface ElProfileBucketOpenSession {
  hash: string;
  /** ISO 时间串 */
  since: string;
  kind: 'trial' | 'auth';
}

/** `el:profile-bucket op:'list'` 的出参（只读，幂等，不改索引、不建目录） */
export interface ElProfileBucketListResult {
  /** 已脱敏：`<工作目录>/.pm-profile` */
  root: string;
  /** 旧单 profile 是否还在（`<root>/Default` 是目录） */
  legacyPresent: boolean;
  /** 索引损坏：已按磁盘目录反推，**未删任何文件** */
  indexCorrupt: boolean;
  buckets: ElProfileBucketRef[];
  openSession: ElProfileBucketOpenSession[];
  message?: string;
}

/** `el:profile-bucket op:'ensure'` 的出参 */
export interface ElProfileBucketEnsureResult {
  bucket: { hash: string; key?: string; origin: string; accountAlias: string };
  /** 本次是否**新建**了桶目录（同 key 第二次必为 false） */
  created: boolean;
  migratedLegacy: boolean;
  /** 旧登录态目录还在 → 界面必须提示「如需沿用，请勾选『迁移旧登录态』」 */
  legacyAvailable: boolean;
  message?: string;
  indexCorrupt?: boolean;
}

/** `el:profile-bucket` 的入参（两种 op 都**不接受** `profileDir`/`path` 之类的目录入参） */
export interface ElProfileBucketInput {
  dir: string;
  /** 缺省 `'list'` */
  op?: 'list' | 'ensure';
  origin?: string;
  url?: string;
  accountAlias?: string;
  create?: boolean;
  migrateLegacy?: boolean;
}

/** 体检结论（唯一结论字段；界面只渲染它） */
export type ElAuthVerdict = 'logged-in' | 'logged-out' | 'unknown' | 'env-missing';

/**
 * 体检理由（契约 v2 §4.3-1 的 11 个值；每个 verdict 只允许表内取值）。
 *
 * 与 v1 相比的改名（都是裁决直接改的，**新写入不再产出旧名**）：
 * - `criterion-miss` → `login-feature-absent`（M7：旧名读起来就是「选择器没命中」，踩 §12.6 红线）；
 * - `both-miss` → `both-feature-absent`（同上，且与 `no-criterion` 一起从 `unknown` 移到 `logged-out`，Q6）；
 * - `bucket-missing` 从 `env-missing` 移到 `logged-out`（Q2）；
 * - `launch-failed` / `nav-failed` → `browser-launch-failed` / `navigation-failed`（M7 + Q7）。
 */
export type ElAuthReason =
  | 'criterion-hit'
  | 'login-form'
  | 'login-url'
  | 'login-feature-absent'
  | 'logout-criterion-hit'
  | 'both-feature-absent'
  | 'no-criterion'
  | 'bucket-missing'
  | 'browser-launch-failed'
  | 'navigation-failed'
  | 'script-error'
  | 'env-missing';

/** 体检的特征定位器（与 `ElTrialInputItem` 同一套 kind；`pw` 链不接受） */
export interface ElAuthCriterion {
  kind: 'css' | 'xpath' | 'text' | 'role' | 'label' | 'placeholder' | 'alttext' | 'title' | 'testid' | 'pw';
  locator: string;
  roleName?: string;
}

/**
 * 子进程回报的**原始事实**（契约 v2 §4.3-0，8 个字段；判据全部在主进程纯函数里）。
 *
 * `null` = 没量到 / 未配置，与 `0` = 量到了但没命中，是**两件事**（混用会把
 * 「没测到」说成「没命中」，正是 §12.6 明令禁止的假结论方向）。
 */
export interface ElAuthFacts {
  /**
   * 页面最终 URL —— **已脱敏**（`origin + pathname`，去掉了 query 与 hash）。
   *
   * 原始 `facts.url` 来自子进程的 `String(location.href)`，SSO 回调常带 `?code=…` /
   * `#access_token=…`；主进程在出参前统一走 `sanitizeAuthFacts` → `maskUrl`（契约 §4.3-0
   * 「主进程再按 [C-119] 脱敏后才出参」，review-sec S-01/A-02）。
   * 求值用的是**原始** facts（登录判据要看真实 URL），脱敏只发生在回包/日志这一层。
   */
  url: string;
  /**
   * 1.40 ADR-7：**可见**密码框（判据统一到 `VISIBLE_PREDICATE_SRC`）。
   * 旧名 `hasPasswordInput` 只判「存在」，后台常驻一个 `display:none` 的密码框就恒判登录页。
   */
  hasVisiblePasswordInput: boolean | null;
  criterionHit: number | null;
  logoutCriterionHit: number | null;
  /**
   * 1.40 裁决 S1-5：内置登录特征（头像 / 退出入口 / 用户容器）是否命中。
   * 用户默认没配 criterion，靠它才能拿到「已登录」结论。
   */
  signedInMarker: boolean | null;
  readyState: 'loading' | 'interactive' | 'complete' | '' | string;
  /** 导航失败归纳成的一句话 —— **已脱敏**（`?query` / `#fragment` 已抹掉） */
  navError: string | null;
  /** 脚本异常归纳成的一句话 —— **已脱敏**（同上） */
  scriptError: string | null;
  ms: number | null;
}

/** `el:auth-check` 的入参（`origin` / `url` 至少给一个；都给以 `url` 打开） */
export interface ElAuthCheckInput {
  dir: string;
  origin?: string;
  url?: string;
  accountAlias?: string;
  /** 已登录特征 */
  criterion?: ElAuthCriterion;
  /** 未登录特征（配上更保守：两者都不命中 → both-feature-absent） */
  logoutCriterion?: ElAuthCriterion;
  /** 只能压小（总墙默认 15s，下限 5s） */
  timeoutMs?: number;
  /** 缺省 true：桶不存在就先建空桶 */
  createBucket?: boolean;
  migrateLegacy?: boolean;
}

/** `el:auth-check` 的成功出参 */
export interface ElAuthCheckResult {
  verdict: ElAuthVerdict;
  reason: ElAuthReason;
  /** 逐字文案（`logged-out` 里不许出现「选择器未命中」/「弹出的窗口」） */
  message: string;
  bucket: { hash: string; origin: string; accountAlias: string; created: boolean };
  /** 环境自检四盏（缺项时 `verdict='env-missing'`，且**没起过浏览器**） */
  shell: { node: boolean; playwright: boolean; workDir: boolean; browser: boolean };
  /** 脚本文本回报的原始事实（复核「为什么是这个结论」用） */
  facts: ElAuthFacts;
  /** 已脱敏：`origin + pathname`（不含 query / hash） */
  url: string;
  ms: number;
  budget: { launch: number; goto: number; detect: number; total: number };
  /** 到 `budget.total` 硬墙时为 true（已拿到的判定照回） */
  truncated?: boolean;
  truncatedReason?: 'timeout';
}

/** 点验事实的 7 个 reason（契约 [A2-3]：每个值只对应一种事实，界面文案逐字） */
export type ElHitReason =
  | 'ok'
  | 'not-found'
  | 'not-visible'
  | 'iframe-only'
  | 'login-required'
  | 'unsupported'
  | 'timeout';

/**
 * `el:hit-test` 的入参（契约 [A2-2]）。
 *
 * 两种来源**恰好给一组**：
 *   - 落库元素：`pageId + elementId`（主进程自己读 vault 取真值，验的就是库里那一条）
 *   - 草稿：`locator + kind`（还没保存的元素）
 */
export interface ElHitTestInput {
  /** 缺省 'verify' */
  op?: 'verify' | 'status' | 'stop';
  pageId?: string;
  elementId?: string;
  locator?: string;
  /** 与 `PomLocatorKind` 同一套取值；脏值按 css 处理（主进程侧是普通字符串） */
  kind?: string;
  /** 仅 `kind='role'` 必填：可访问名（与页面对象的 `role` 字段同义） */
  roleName?: string;
  /** `op='verify'` 必填：要打开/切换到的地址（只放行 http/https） */
  url?: string;
  /** 只能压小，不能突破单段上限（[A2-6]） */
  timeoutMs?: number;
}

/**
 * 点验回报的**事实**（契约 [A2-3]）。
 *
 * 「只报事实、不判对错」：命中了几个、第一个可见不可见、在不在子框架里。
 * `approx:true` 表示这条定位方式在这里是近似实现（text / role / pw），界面**不许**写「已验证」「等价」。
 */
export interface ElHitFacts {
  found: boolean;
  /** 命中数，上限 50（超出置 `truncated`） */
  total: number;
  truncated: boolean;
  /** 按 [A2-3] 的判据：`getClientRects().length > 0 && visibility !== 'hidden'`（opacity:0 仍算可见） */
  visible: boolean;
  /** 本期恒为 false（[N-2]：不进 iframe） */
  inIframe: boolean;
  /** 主文档里 iframe 的数量（给 `reason='iframe-only'` 用） */
  iframes: number;
  reason: ElHitReason;
  /** 第一个命中的可读标签，≤ 40 字；**不落盘**（[A2-13]） */
  label: string;
  approx: boolean;
  kind: string;
  locator: string;
  roleName?: string;
  source: 'vault' | 'draft';
  pageId?: string;
  elementId?: string;
  ms: number;
}

/** 点验会话状态（`op:'status'` 出参；只读，绝不拉起浏览器） */
export interface ElHitSession {
  open: boolean;
  sessionId: string;
  browserId: 'chrome' | 'msedge' | '';
  /** 从 DevToolsActivePort 读到的真实端口（0 = 尚未就绪） */
  port: number;
  /** 脱敏后的地址（协议//host/path，不含 query） */
  url: string;
  startedAt: string;
  lastHitAt: string;
  /** 距空闲自停还剩多久（[A2-6]） */
  idleStopInMs: number;
}

/** `el:hit-test` 的成功出参 */
export interface ElHitTestResult {
  op: 'verify' | 'status' | 'stop';
  /** 只有 `op:'verify'` 且**真的查过**才有；任何「没连上」都不许带这个字段（[A2-4]） */
  hit?: ElHitFacts;
  session: ElHitSession;
  /** 1.43.0：这次在页面上画了几个高亮框（= min(命中数, 20)）；失败回执没有这个键 */
  highlighted?: number;
  stopped?: boolean;
  killed?: boolean;
  alreadyStopped?: boolean;
}

/** `tdg:write-start` → `{ writerId, path }` */export interface TdgWriteStartResult {
  writerId: string;
  path: string;
}

/* ==================================================================
 * 1.39.0 · ③「录制」（`el:codegen-*`，契约 §3）
 * ================================================================== */

/**
 * `el:codegen-start` 入参（③-01 白名单：1.40 起**三项**）。
 *
 * 显式拒绝的字段（不报错、也不透传）：`profileDir` / `hash` / `origin` / `bucket` /
 * `channel` / `headless` / `args` / `env` / `nodeExe` / `scriptPath` / `timeoutMs`。
 * 理由：接受命令行或 profile 目录 = 把「拉起任意进程」的能力交给渲染层。
 *
 * `accountAlias` 自 1.40 起是**合法入参**，但**只用于算桶键**
 * （`bucketHashOf(origin, accountAlias)`）—— 它不进 spawn 参数、不进日志、不进产物、
 * 不进 vault、不进 IPC 回执。目的是让录制的锁键与试跑/体检**同源**（否则是两把锁，
 * 两个 Chrome 会并行打开同一个 user-data-dir）。
 */
export interface ElCodegenStartInput {
  /** 必填；`/^https?:\/\/\S+$/i` 且 ≤ 500，否则 `bad-url` */
  url: string;
  /** 可选：产物落 `<workDir>/.pm-codegen/`；无/非法 → 回退 `userData/codegen/`（不报错） */
  workDir?: string;
  /**
   * 可选：账号别名（`aliasOf` 归一后 ≤ 40）。**只用于算桶键**，让录制与试跑/体检共用
   * 同一个登录态桶与同一把锁。超长 → `busy`（8 码封闭集里没有 long-alias）。
   */
  accountAlias?: string;
}

/** `el:codegen-start` 出参（**只有一个成功位**：外层 `success`，③-01a） */
export interface ElCodegenStartResult {
  runId: string;
  /** 主进程算出的绝对路径，唯一用途是回传给既有 `readTextFile`（③-02）；不许上界面/日志/vault */
  outputPath: string;
  /** ACL 收紧失败但产物已挪到 userData 私有目录：可用，界面弱提示；正常路径不出现 */
  aclCode?: 'codegen-acl-private' | 'codegen-acl-blocked';
  /** ACL 收紧彻底失败：产物不可读，`el:codegen-read` 会回 code='codegen-acl-blocked' */
  aclBlocked?: boolean;
}

/**
 * 录制会话状态（③-03 封闭五值，语义互斥）。
 *
 * - `running`：子进程在跑，浏览器窗口通常还开着；
 * - `done`：正常结束且产物已落盘（**只有这一态允许回灌**）；
 * - `cancelled`：被 `el:codegen-stop` 主动结束（产物可能为空，回灌前 MUST 自检）；
 * - `timeout`：超 `CODEGEN_BUDGET.total` 被杀（产物若已生成必须保留）；
 * - `failed`：起不来 / 异常退出。
 */
export type ElCodegenState = 'running' | 'done' | 'cancelled' | 'timeout' | 'failed';

/** `el:codegen-status` 出参（③-01a：`data` 内没有第二个成功位） */
export interface ElCodegenStatusResult {
  state: ElCodegenState;
  /**
   * 会话句柄（1.39.0 / 评审 S-01 补）：无 `runId` 调 `status` 时（渲染层挂载恢复）
   * 必须能把句柄拿回去，否则恢复出来的会话既读不了产物也没法精确 stop。
   */
  runId?: string;
  /** 状态位：**会话建立后即有**（不是只在 done 才给，AC-CG-09） */
  outputPath?: string;
  /** 可选：`done` 时才给（本期不解析产物 → 省略，绝不编） */
  steps?: number;
  /** 可选：`failed` 时才给（一句话，不含明文与绝对路径） */
  error?: string;
  /**
   * 1.43.0（A1）：`failed` 时的**可诊断**信息（正常 / 取消 / 超时的回执里不出现）。
   *
   * 为什么单开一个对象而不是把原因塞进 `error`：`error` 是给用户看的一句话（契约 ③-03
   * 要求不含路径），而排障需要「退出码 + 耗时 + 日志尾部 + 那条能照做的命令」。
   */
  failure?: ElCodegenFailure;
  /** 与 `ElCodegenStartResult` 同口径：私有目录弱提示 / 彻底阻塞；正常路径不出现 */
  aclCode?: 'codegen-acl-private' | 'codegen-acl-blocked';
  aclBlocked?: boolean;
  /**
   * 1.48.0（录制引擎增强）：**实际选中的录制引擎**。
   *
   * 取值：`'node-local'`（工作目录本地 playwright 包）| `'node-global'`（全局 node 包）
   * | `'jar'`（本机 m2 / Maven 项目里的 Playwright jar，走 java -cp 直起）。
   *
   * 口径：`running` / `done` **恒有**（引擎没探到时给空串 `''`，绝不给 undefined 让调用方猜）；
   * `failed` / `cancelled` / `timeout` **不带**（这些态谈「用哪个引擎录」没意义）。
   * 无此值（旧版本回执 / 字段缺失）≡ 1.48 之前：界面不展示引擎徽标。
   */
  via?: string;
  /**
   * 1.48.0（录制引擎增强）：**实际使用的浏览器来源**。
   *
   * 取值：`'chrome'` | `'msedge'` | `''`（plain / 内置 chromium，无系统浏览器）。
   *
   * 口径同 `via`：`running` / `done` 恒有（无则空串），`failed` 等终态不带；缺失 ≡ 1.48 之前。
   */
  channel?: string;
}

/**
 * 1.43.0（A1）· 录制启动/运行失败的诊断对象。
 *
 * `kind` 的取值来自主进程 `classifyCodegenSpawnFailure`（封闭集，见 `CODEGEN_FAIL_KINDS`）：
 * `missing-browser` / `missing-playwright` / `profile-locked` / `permission` / `no-node` /
 * `quick-exit` / `exit-nonzero` / `no-output` / `unknown`。
 */
export interface ElCodegenFailure {
  kind: string;
  exitCode: number | null;
  /** 进程存活时长（毫秒）：小于 3000 且已退出 = 「秒退」，判定为启动失败 */
  elapsedMs: number;
  /** 可以直接照做的一句话（命令或具体动作）；认不出原因时为空串 */
  nextStep: string;
  /** 日志尾部（已限 20 行 / 2000 字符） */
  tail: string;
  /** 完整日志文件路径（`<userData>/codegen/codegen.log`） */
  logPath: string;
}

/**
 * `el:codegen-read` 出参（1.39.0 · 评审 S-01）。
 *
 * 为什么单开一条通道而不是复用 `file:read-text`：后者按**扩展名白名单**（`TEXT_EXTS`）放行，
 * 录制产物是 `.js` → 恒回「只支持文本文件」→ ③-16 在真机上必然失败。
 * 给 `TEXT_EXTS` 加 `.js` 会把「任意 .js 可读」变成全仓共享读面，所以改成这条**只认 runId** 的通道。
 */
export interface ElCodegenReadResult {
  /** 产物脚本文本（Playwright JS） */
  text: string;
  /** 字节数（渲染层判空用；不用于展示） */
  bytes: number;
}

/** `tdg:write-append` → `{ rows, bytes }`（本批实际写入的行数与字节数） */
export interface TdgAppendResult {
  rows: number;
  bytes: number;
}

/** `tdg:write-finish` → `{ path, rows, bytes, ms }` */
export interface TdgFinishResult {
  path: string;
  rows: number;
  bytes: number;
  ms: number;
}

/** `tdg:write-abort` → `{ removed, path }`（取消语义 `{ success:false, canceled:true }` 的 data） */
export interface TdgAbortResult {
  /** `.part` 文件之前是否存在并被删掉 */
  removed: boolean;
  path: string;
}

// ---------------------------------------------------------------- 录制器：1.36.0 已整块下线
// 9 个 `Record*` 结果类型（`RecordValueMeta` / `RecordAbility` / `RecordProbeResult` / `RecordStartResult`
// / `RecordStopResult` / `RecordValidateItem` / `RecordValidateRow` / `RecordStatusResult` / `RecordEvent`）
// 与 5 条 invoke + 1 条推送订阅声明随录制域删除；`WorkspaceKey` 的 `'uiRecordings'` **保留**（删入口不删数据）。

// ---------------------------------------------------------------- 启动免密（R2 / 1.37.0，契约 §2）
/**
 * 启动免密不可用/不生效的原因码（契约 §2.2 / §2.5，对应附录 A 的 9~14）。
 *
 * 真源只有 `<DATA_DIR>/autologin.json`（D2）——**不进** AppSettings，
 * 否则会出现「设置说开、文件已被失效时机删掉」的双真源漂移。
 */
export type AutoUnlockReasonCode =
  | 'safe-storage-unavailable'
  | 'autologin-corrupt'
  | 'autologin-version-unsupported'
  | 'not-setup'
  | 'no-credential'
  | 'session-locked'
  | 'decrypt-failed'
  | 'vault-corrupt';

/** `auth:auto-unlock-status` 的 data（契约 §2.2）。**不解密**，启动期零 DPAPI 开销。 */
export interface AutoUnlockStatus {
  /** 文件存在 且 可解析 且 `v === 1` 且 `blob` 为非空 base64 */
  enabled: boolean;
  /** `safeStorage.isEncryptionAvailable()` 的当前值；false → 开关禁用并给原因 */
  available: boolean;
  reasonCode?: AutoUnlockReasonCode;
  /** 中文人话，与 reasonCode 一一对应 */
  reason?: string;
  /** autologin.json 里的 updatedAt（ISO 8601） */
  updatedAt?: string;
}

/**
 * `auth:auto-unlock` 的 data（契约 §2.5）。
 * **明文禁令**：这里永远不含主密码；`vault` 与 `session:unlock` 的 data 同形。
 * `unlocked: false` 是正常态（用户关过 / 本次已锁定 / DPAPI 不可用），不是错误。
 */
export interface AutoUnlockResult {
  unlocked: boolean;
  vault?: VaultData;
  reasonCode?: AutoUnlockReasonCode;
  reason?: string;
}

// ---------------------------------------------------------------- 卸载入口（R3 / 1.37.0，契约 §3.1）
export type UninstallMode = 'installed' | 'dev';
export type UninstallerSource = 'registry-hkcu' | 'registry-hklm' | 'exe-sibling';

export interface UninstallInfo {
  /** `mode === 'installed'` 且卸载器可用 */
  supported: boolean;
  mode: UninstallMode;
  /** 绝对路径，`.exe`，已 `existsSync` 校验 */
  uninstaller: string | null;
  uninstallerSource: UninstallerSource | null;
  /** 命中的注册表键全路径（供排错，不含用户信息） */
  regKey: string | null;
  /** 绝对路径（`resolveDataDir()`），第二层删除确认必须回显它 */
  dataDir: string;
  /** 字节；统计失败时为已统计到的下限值（见 dataSizeError） */
  dataSize: number;
  /** `DATA_DIR` 直属子项体积，按 size 降序，最多 8 条 */
  dataBreakdown: { dir: string; size: number }[];
  /** 统计超时/权限不足的原因（存在时 dataSize 为下限值） */
  dataSizeError?: string;
  productName: string;
  appVersion: string;
  exePath: string;
}

export interface UninstallResult {
  launched: boolean;
  removedData: boolean;
  mode: UninstallMode;
  dataDir: string;
  dataSizeBefore: number;
  /** 受管清单里实际删掉的绝对路径 */
  removedPaths?: string[];
  code?: string;
  error?: string;
  /** dev 模式的「源码目录需自行删除」等提示 */
  message?: string;
}

export interface ElectronAPI {
  /** E1：单通道 RPC 入口（rpc:invoke），新能力走它，preload 不必再逐个加方法 */
  rpcInvoke?: <T = unknown>(channel: string, ...args: unknown[]) => Promise<T>;
  // Auth
  authIsSetup: () => Promise<boolean>;
  authSetup: (data: { password: string; hint: string }) => Promise<{ success: boolean; error?: string }>;
  authVerify: (data: { password: string }) => Promise<{ success: boolean; error?: string; hint?: string; retryAfterMs?: number; code?: 'vault-corrupt' }>;
  authGetHint: () => Promise<string>;
  /**
   * 修改主密码。1.25.0 起主进程会把所有附件用新密码重新加密，
   * 并回报 `attachments` 统计（有失败时 `warning` 说明原因）。
   */
  authChangePassword: (data: { oldPassword: string; newPassword: string }) => Promise<{
    success: boolean;
    error?: string;
    /** 附件重加密统计；total=0 表示没有附件 */
    attachments?: { total: number; ok: number; failed: number };
    /** 附件重加密失败时的补充说明 */
    warning?: string;
  }>;
  authSetSecurityWord: (data: { password: string; securityWord: string }) => Promise<{ success: boolean; error?: string }>;
  authVerifySecurityWord: (data: { securityWord: string }) => Promise<{ success: boolean; error?: string }>;
  authHasSecurityWord: () => Promise<boolean>;
  authResetPassword: (data: { securityWord: string; newPassword: string }) => Promise<{ success: boolean; error?: string }>;
  /** 启动免密状态（启动期第一步，未解锁也能调；永远 success:true） */
  authAutoUnlockStatus: () => Promise<{ success: boolean; data?: AutoUnlockStatus; error?: string }>;
  /** 开启启动免密：需已解锁 + 再验一次主密码（`password` 只进不出） */
  authEnableAutoUnlock: (data: { password: string }) => Promise<{ success: boolean; data?: { enabled: true; updatedAt: string }; error?: string; code?: string; retryAfterMs?: number }>;
  /** 关闭启动免密（强幂等：凭据本来就不存在也返回成功） */
  authDisableAutoUnlock: () => Promise<{ success: boolean; data?: { enabled: false }; error?: string; code?: string }>;
  /** 用 DPAPI 里存的凭据自动解锁；`unlocked:false` 是正常态，落回登录页即可 */
  authAutoUnlock: () => Promise<{ success: boolean; data?: AutoUnlockResult; error?: string; code?: string }>;

  // Session
  sessionUnlock: (data: { password: string }) => Promise<{ success: boolean; data?: VaultData }>;
  sessionLock: () => Promise<{ success: boolean }>;
  sessionIsUnlocked: () => Promise<{ unlocked: boolean }>;
  sessionTouch: () => Promise<{ success: boolean }>;

  // Entries
  entriesGetAll: () => Promise<{ success: boolean; data?: VaultData; error?: string }>;
  entriesAdd: (entry: PasswordEntry) => Promise<{ success: boolean; data?: VaultData; error?: string }>;
  entriesUpdate: (entry: PasswordEntry) => Promise<{ success: boolean; data?: VaultData; error?: string }>;
  entriesDelete: (data: { ids: string[]; permanent?: boolean }) => Promise<{ success: boolean; data?: VaultData; error?: string }>;
  entriesBatchUpdate: (data: { ids: string[]; changes: Partial<PasswordEntry> }) => Promise<{ success: boolean; data?: VaultData; error?: string }>;
  /**
   * 批量「追加」标签（1.25.0）。
   * 与 entriesBatchUpdate 的区别：那边是 Object.assign 整体替换 tags，
   * 用「添加标签」的语义去调会把原有标签全冲掉。这里只做并集。
   */
  entriesAddTag: (data: { ids: string[]; tag: string }) => Promise<{ success: boolean; data?: VaultData; error?: string }>;
  /** 标签重命名（同时改所有条目上的引用）；1.25.0 起标签操作必须落盘 */
  entriesRenameTag: (data: { from: string; to: string }) => Promise<{ success: boolean; data?: VaultData; error?: string }>;
  /** 删除标签（同时从所有条目上摘掉） */
  entriesDeleteTag: (data: { tag: string }) => Promise<{ success: boolean; data?: VaultData; error?: string }>;
  /** 保存标签顺序（拖拽排序后调用） */
  entriesReorderTags: (data: { tags: string[] }) => Promise<{ success: boolean; data?: VaultData; error?: string }>;

  // Trash
  trashGetAll: () => Promise<{ success: boolean; data?: PasswordEntry[]; error?: string }>;
  trashRestore: (ids: string[]) => Promise<{ success: boolean; data?: any; error?: string }>;
  trashEmpty: () => Promise<{ success: boolean; error?: string }>;
  /** 从回收站里彻底删除指定条目（1.25.0；trashEmpty 是整站清空） */
  trashDelete: (ids: string[]) => Promise<{ success: boolean; data?: PasswordEntry[]; error?: string }>;

  // Clipboard
  clipboardCopy: (data: { text: string; delay: number }) => Promise<{ success: boolean }>;  /** 敏感复制历史（内存级，最多 10 条；锁屏/清空即失效） */
  clipboardHistory: () => Promise<{ success: boolean; data?: { enabled: boolean; items: ClipHistoryItem[] } }>;
  clipboardHistoryClear: () => Promise<{ success: boolean }>;
  /** 实际生效的全局快捷键（搜索键被占用时主进程会回退，显示用） */
  hotkeyInfo: () => Promise<{ success: boolean; data?: HotkeyInfo }>;
  /** 修改全局快捷键；冲突时 success:false + error（conflict / same），并回滚到原来能用的键 */
  hotkeyApply: (payload: { search?: string; toggle?: string; quicknote?: string }) => Promise<HotkeyApplyResult>;
  /**
   * 「钉」成独立小窗（一条记录一个置顶窗口）。
   * 传字符串钉网址记录；传 `{ id, kind: 'note' }` 钉测试笔记。
   */
  pinOpen: (payload: string | { id: string; kind?: 'entry' | 'note' }) => Promise<{ success: boolean; error?: string }>;
  /** 小窗关闭自己 */
  pinClose: () => Promise<{ success: boolean; error?: string }>;
  /** 小窗拖拽缩放：透明 frameless 窗口必须走 setBounds，setSize 会被忽略 */
  pinResize: (payload: { w: number; h: number }) => Promise<{ success: boolean; error?: string }>;
  /** 系统通知（点击可跳转到某个页面） */
  appNotify: (payload: { title: string; body?: string; page?: string; silent?: boolean }) => Promise<{ success: boolean; error?: string }>;
  /** 主进程要求跳页（点系统通知时） */
  onAppNavigate: (cb: (payload: { page?: string }) => void) => () => void;
  /** 窗口隐藏时要求关闭命令面板 */
  onCloseCommandPalette: (cb: () => void) => () => void;
  /** 独立搜索小窗每次弹出时要求重取数据 */
  onPaletteRefresh: (cb: () => void) => () => void;
  /** 独立搜索小窗被调出时把焦点交回搜索输入框 */
  onPaletteFocus: (cb: () => void) => () => void;
  /** 小窗收起自己 */
  paletteHide: () => Promise<{ success: boolean }>;
  /** 弹出/聚焦小窗（与全局快捷键等价） */
  paletteShow: () => Promise<{ success: boolean; error?: string }>;
  /** 小窗把选中的命令交给主进程（网址带 url → 直接用默认浏览器打开） */
  paletteRun: (item: { id: string; title?: string; url?: string; text?: string }) => Promise<{ success: boolean }>;
  /** 小窗按结果条数调整自身高度 */
  paletteResize: (height: number) => Promise<{ success: boolean }>;
  /** 密码库数据版本：epoch 未变即可复用上次拼好的命令列表 */
  paletteEpoch: () => Promise<{ epoch: number; unlocked: boolean }>;
  /** 小窗里未解锁：让主窗口出来解锁 */
  paletteUnlock: () => Promise<{ success: boolean }>;
  /** 主窗口接收小窗转发的命令 */
  onPaletteRun: (cb: (item: { id: string; title?: string; url?: string; text?: string }) => void) => () => void;
  /** 收起随手记小窗 */
  quicknoteHide: () => Promise<{ success: boolean }>;
  /** 弹出随手记小窗（与全局快捷键等价） */
  quicknoteShow: () => Promise<{ success: boolean; error?: string }>;
  /** 小窗每次弹出时复位临时提示 */
  onQuickNoteFocus: (cb: () => void) => () => void;
  /** 渲染层错误/警告写入主进程 app.log */
  logRenderer: (level: 'warn' | 'error', message: string) => Promise<{ success: boolean }>;
  clipboardClear: () => Promise<{ success: boolean }>;
  onClipboardCleared: (cb: () => void) => () => void;
  /** 托盘菜单「锁定」触发 */
  onLockRequest: (cb: () => void) => () => void;

  // Settings
  /** 自定义背景图：读取当前图（base64） */
  bgGet: () => Promise<{ success: boolean; data?: BgImageInfo; error?: string }>;
  /** 选择一张图片作为背景（主进程压缩后返回 base64） */
  bgChoose: () => Promise<{ success: boolean; data?: BgImageInfo; error?: string; canceled?: boolean }>;
  /** 移除背景图 */
  bgClear: () => Promise<{ success: boolean; error?: string }>;
  settingsGet: () => Promise<AppSettings>;
  settingsSave: (data: Partial<AppSettings>) => Promise<{ success: boolean }>;

  // AI 接入：默认关闭；密钥明文永不回渲染层，只回 aiApiKeySet 布尔
  aiTestConnection: () => Promise<AiTestResult>;
  aiAsk: (data: { messages: AiMessage[] }) => Promise<AiAskResult>;

  // Password generator
  passwordGenerate: (opts?: PasswordGenOptions) => Promise<{ success: boolean; data?: string; error?: string }>;

  // Backups
  backupList: () => Promise<{ success: boolean; data: BackupFile[]; dir: string; keep?: number; lastAt?: string }>;
  backupStatus: () => Promise<{ success: boolean; data?: { local: { dir: string; files: BackupFile[]; keep: number }; mirror: { dir: string; files: BackupFile[]; lastAt: string; error?: string } }; error?: string }>;
  backupNow: () => Promise<{ success: boolean; data?: { file: string; day: string; mirror: { ok: boolean; skipped?: boolean; dir?: string; path?: string; error?: string }; attachments?: { copied: number; skipped: number; dir?: string } }; error?: string }>;
  backupMirrorPick: () => Promise<{ success: boolean; data?: string; canceled?: boolean; error?: string }>;
  /** 写一条审计日志（复制密码/导出等） */
  auditLog: (action: string, detail?: string) => Promise<{ success: boolean }>;
  auditList: (limit?: number) => Promise<{ success: boolean; data?: AuditEntry[] }>;
  auditClear: () => Promise<{ success: boolean; error?: string }>;
  backupOpenFolder: () => Promise<{ success: boolean; error?: string }>;
  /** 用指定备份覆盖当前库；恢复前会自动留一份 pre-restore 快照 */
  backupRestore: (name: string) => Promise<{ success: boolean; preRestore?: string; attachments?: { copied: number; skipped: number; found: boolean }; error?: string }>;

  // 库自检 / 恢复演练 / 诊断包
  /** 只读体检当前库：结构、悬空标签、丢失附件、孤儿历史 */
  vaultAudit: () => Promise<{ success: boolean; data?: VaultAuditReport; error?: string }>;
  /** 拿一份备份试解 + 体检，不碰正式库 */
  vaultRestoreDrill: (name: string) => Promise<{ success: boolean; data?: RestoreDrillResult; error?: string }>;
  /** 导出诊断包（日志 + 环境 + 自检结果，不含密码与条目内容） */
  logExportDiagnostic: () => Promise<{ success: boolean; canceled?: boolean; data?: { file: string }; error?: string }>;

  // 数据目录
  dataInfo: () => Promise<{ success: boolean; data?: DataLocationInfo; error?: string }>;
  dataOpenFolder: (which?: 'data' | 'backups') => Promise<{ success: boolean; error?: string }>;
  dataMigrate: () => Promise<{ success: boolean; canceled?: boolean; data?: { dir: string; copied: string[] }; error?: string }>;
  dataResetLocation: () => Promise<{ success: boolean; data?: { dir: string }; error?: string }>;

  // Generic collection storage
  wsGet: (key: WorkspaceKey) => Promise<{ success: boolean; data?: any[]; error?: string }>;
  wsSet: (key: WorkspaceKey, value: any[]) => Promise<{ success: boolean; data?: any[]; error?: string }>;

  // Password history
  historyGet: (entryId: string) => Promise<{ success: boolean; data?: PasswordHistoryItem[]; error?: string }>;

  // TOTP
  totpCode: (data: { secret: string; digits?: number; period?: number }) =>
    Promise<{ success: boolean; data?: { code: string; remain: number; period: number }; error?: string }>;

  // Attachments
  attachmentPick: () => Promise<{ success?: boolean; canceled?: boolean; data?: Attachment; error?: string }>;
  attachmentOpen: (data: { id: string; name: string }) => Promise<{ success: boolean; error?: string }>;
  attachmentDelete: (data: { id: string }) => Promise<{ success: boolean; error?: string }>;
  /** 粘贴截图：把剪贴板里的 dataURL 加密存成附件，返回元数据 */
  attachmentSaveImage: (data: { dataUrl: string; name?: string; scope?: 'note' | 'entry' }) =>
    Promise<{ success: boolean; data?: Attachment; error?: string }>;
  /** 读回图片附件（dataURL），给 <img> 直接显示 */
  attachmentReadImage: (data: { id: string }) =>
    Promise<{ success: boolean; code?: 'missing' | 'not-image'; data?: { dataUrl: string; mime?: string }; error?: string }>;
  /**
   * 附件集中管理：列出附件目录里的全部文件（只有元数据，不含内容）。
   * 1.25.1 起同时列「笔记目录 / 全局目录」两个来源，每条带 `scope`。
   */
  attachmentList: () => Promise<{
    success: boolean;
    data?: AttachmentFileMeta[];
    dir?: string;
    dirExists?: boolean;
    /** 笔记附件目录（`<笔记目录>/attachments`）；未启用目录模式时为空串 */
    notesDir?: string;
    notesDirExists?: boolean;
    error?: string;
  }>;
  /** 解密后另存到用户选的位置 */
  attachmentExport: (data: { id: string; name?: string }) =>
    Promise<{ success: boolean; data?: { file: string }; canceled?: boolean; error?: string }>;
  /**
   * 批量导出到用户选的目录（1.25.0）。
   * 换机/交接时一个个点太慢；主进程按 id 逐个解密后写到目标目录，
   * 重名自动加 -2/-3 后缀，绝不覆盖已有文件。
   */
  attachmentExportMany: (data: { ids: string[] }) => Promise<{
    success: boolean;
    canceled?: boolean;
    data?: { dir: string; exported: number; skipped: number; failed: number; files: string[] };
    error?: string;
  }>;
  /** 在资源管理器里定位附件（不传 id 时打开附件目录） */
  attachmentReveal: (data?: { id?: string }) =>
    Promise<{ success: boolean; data?: { dir: string; file: string }; error?: string }>;
  /** 当前附件目录：是否自定义 / 默认位置 / 是否存在 */
  attachmentDirInfo: () => Promise<{
    success: boolean;
    data?: {
      dir: string;
      defaultDir: string;
      isCustom: boolean;
      exists: boolean;
      /** 笔记附件目录（`<笔记目录>/attachments`）；未启用目录模式时为空串 */
      notesDir?: string;
      notesDirExists?: boolean;
    };
    error?: string;
  }>;
  /** 选一个目录（不立即切换，交给 attachmentSetDir） */
  attachmentPickDir: () => Promise<{ success: boolean; canceled?: boolean; data?: { dir: string }; error?: string }>;
  /**
   * 确保笔记附件目录（`<笔记目录>/attachments`）存在（1.25.1）。
   * 切换笔记目录后由渲染层调一次，用户去资源管理器就能看到 attachments 文件夹。
   */
  attachmentEnsureNoteDir: () => Promise<{
    success: boolean;
    data?: { dir: string; created: boolean; reason?: string };
    error?: string;
  }>;
  /** 切换附件目录（空 dir = 改回默认）：先复制已有附件，成功才切换 */
  attachmentSetDir: (data: { dir?: string }) => Promise<{
    success: boolean;
    data?: { dir: string; from: string; copied: number; skipped: number; reset: boolean };
    error?: string;
  }>;
  /** 非图片附件的文本预览（证书 / 密钥 / 配置） */
  attachmentTextPreview: (data: { id: string }) => Promise<{
    success: boolean;
    code?: 'missing' | 'binary';
    data?: { text: string; size: number; truncated: boolean };
    error?: string;
  }>;

  // 环境巡检（#3）
  envProbe: (data: { targets: Array<{ id: string; url: string }>; timeoutMs?: number }) =>
    Promise<{ success: boolean; data?: EnvProbeData; error?: string }>;
  envOpen: (data: { url: string }) => Promise<{ success: boolean; error?: string }>;

  // API debugger / Zentao
  apiSend: (data: {
    method: string; url: string; headers?: string; body?: string;
    bodyType?: 'json' | 'form' | 'multipart' | 'raw' | 'none';
    rawContentType?: string;
    /** 默认 true：自动收 Set-Cookie，并在后续请求里补 Cookie 头 */
    autoSession?: boolean;
  }) => Promise<{ success: boolean; data?: ApiResponseData; error?: string }>;
  /** 会话 Cookie 罐（仅内存） */
  apiCookies: (origin?: string) => Promise<{ success: boolean; data?: ApiJarCookie[] }>;
  apiCookiesClear: (origin?: string) => Promise<{ success: boolean; data?: ApiJarCookie[] }>;
  /** WebSocket 连接（1.23.0）：事件从 onWsEvent 推回来 */
  wsConnect: (data: { url: string; headers?: string; insecure?: boolean }) =>
    Promise<{ success: boolean; data?: { id: string }; error?: string }>;
  wsSend: (data: { id: string; data: string }) =>
    Promise<{ success: boolean; data?: { bytes: number }; error?: string }>;
  wsClose: (data: { id: string }) => Promise<{ success: boolean; error?: string }>;
  /** SSE 连接：事件同样从 onWsEvent 推回来 */
  sseConnect: (data: { url: string; headers?: string }) =>
    Promise<{ success: boolean; data?: { id: string }; error?: string }>;
  onWsEvent: (cb: (payload: WsEvent) => void) => () => void;
  zentaoLogin: (cfg: ZentaoConfig) => Promise<{ success: boolean; error?: string }>;
  /** 我提交的 / 待我验证：必须传选中的项目 id（禅道 REST 强制 product，且全量遍历太慢） */
  zentaoMyBugs: (cfg: ZentaoConfig, scope?: MyBugScope, productIds?: string[]) => Promise<{
    success: boolean; data?: ZentaoBug[]; total?: number; queried?: string[]; error?: string;
    /** 服务端未按账号过滤时，主进程会再做一次本地过滤 */
    account?: string; filteredByAccount?: boolean; dropped?: number; scanned?: number; withAccount?: number;
  }>;
  /** fresh=true 绕过主进程 60 秒短时缓存（用户主动刷新时用），并让补漏扫描重扫一次 */
  zentaoProjects: (cfg: ZentaoConfig, fresh?: boolean) => Promise<{
    success: boolean; data?: ZentaoProject[]; total?: number; warning?: string; error?: string;
    /** 命中 60 秒短时缓存时为 true（自动调用才会有）；ageMs = 缓存有多旧 */
    cached?: boolean; ageMs?: number;
    /** 本次通过「按 id 单查」补回来的项目数；reportedTotal = 禅道列表接口自己报的 total */
    probedAdded?: number; reportedTotal?: number;
  }>;
  /** 手动补项目：按编号单查产品（接口没返回已关闭/私有产品时用） */
  zentaoProductProbe: (cfg: ZentaoConfig, productId: string) => Promise<{ success: boolean; data?: ZentaoProject; error?: string }>;
  zentaoProjectBugs: (cfg: ZentaoConfig, productId: string, force?: boolean) =>
    Promise<{
      success: boolean;
      data?: ZentaoBug[];
      total?: number;
      error?: string;
      cached?: boolean;
      ageMs?: number;
      fetchedAt?: string;
    }>;
  zentaoAllBugs: (cfg: ZentaoConfig, force?: boolean) =>
    Promise<{
      success: boolean;
      data?: ZentaoBug[];
      total?: number;
      products?: number;
      error?: string;
      /** 命中了主进程 10 分钟缓存 */
      cached?: boolean;
      ageMs?: number;
      fetchedAt?: string;
    }>;
  /** 多项目缺陷汇总：一次拉取所选项目的全部 Bug（含已关闭）+ 模块名 */
  zentaoSummary: (cfg: ZentaoConfig, productIds: string[], force?: boolean) =>
    Promise<{
      success: boolean;
      data?: ZentaoBug[];
      total?: number;
      /** 产品 id → { 模块 id: 模块路径 } */
      modules?: Record<string, Record<string, string>>;
      productIds?: string[];
      errors?: string[];
      error?: string;
      cached?: boolean;
      ageMs?: number;
      fetchedAt?: string;
    }>;
  /**
   * 跨实例汇总：一次拉多家公司的禅道，返回按实例分组的合并结果。
   * 每条 Bug 额外带 instanceId / instanceName / key（实例id::产品id 复合键）。
   */
  zentaoSummaryMulti: (targets: ZentaoDigestTarget[], force?: boolean) =>
    Promise<{
      success: boolean;
      groups?: ZentaoDigestGroup[];
      failed?: { instanceId: string; name: string; error: string }[];
      total?: number;
      fetchedAt?: string;
      error?: string;
    }>;
  /** 跨实例拉取的进度（当前正在拉第几家） */
  onZentaoDigestProgress: (cb: (p: ZentaoDigestProgress) => void) => () => void;
  zentaoBugDetail: (cfg: ZentaoConfig, bugId: string) =>
    Promise<{ success: boolean; data?: ZentaoBugDetail; error?: string }>;
  /** 下载 Bug 附件（主进程带登录态取二进制）；mode=open 直接打开，save 另存为 */
  zentaoAttachment: (cfg: ZentaoConfig, url: string, name: string, mode?: 'open' | 'save') =>
    Promise<{ success: boolean; canceled?: boolean; data?: { path: string; size: number; name: string }; error?: string }>;
  /** 立即检查一次新 Bug（设置页「立即检查」） */
  zentaoNotifyNow: () => Promise<{ success: boolean; data?: NotifyStatus['lastCheck'] }>;
  /** 提醒运行状态：是否开启/已配置/解锁中/上次检查结果 */
  zentaoNotifyStatus: () => Promise<{ success: boolean; data?: NotifyStatus }>;
  /** 点系统通知 → 跳到禅道页 */
  onZentaoOpen: (cb: () => void) => () => void;
  /** 禅道未读数（侧边栏红点） */
  zentaoUnread: () => Promise<{ success: boolean; data?: number }>;
  zentaoUnreadClear: () => Promise<{ success: boolean; data?: number }>;
  /** 主进程发现新 Bug 时推送未读数 */
  onZentaoUnread: (cb: (n: number) => void) => () => void;

  // 用例库（文件管家：收纳 / 打开 / 导出）
  casesConfig: () => Promise<{ success: boolean; data?: { root: string; configured: boolean; exists: boolean }; error?: string }>;
  casesChooseRoot: () => Promise<{ success: boolean; data?: { root: string }; error?: string; canceled?: boolean }>;
  casesChangeRoot: (next: string) =>
    Promise<{ success: boolean; data?: { root: string; moved: number }; error?: string }>;
  casesList: (rel: string) => Promise<{ success: boolean; data?: CasesListing; error?: string }>;
  casesMkdir: (rel: string, name: string) =>
    Promise<{ success: boolean; data?: { name: string }; error?: string }>;
  casesRename: (rel: string, name: string) =>
    Promise<{ success: boolean; data?: { rel: string; name: string }; error?: string }>;
  casesPickFiles: () => Promise<{ success: boolean; data?: string[]; error?: string; canceled?: boolean }>;
  casesImport: (rel: string, files: string[]) =>
    Promise<{ success: boolean; data?: { imported: string[]; failed: string[] }; error?: string }>;
  casesMove: (rel: string, targetRel: string) =>
    Promise<{ success: boolean; data?: { rel: string; name?: string; unchanged?: boolean }; error?: string }>;
  /* ---- 压力测试脚本库 ---- */
  jmxlibConfig: () => Promise<{ success: boolean; data?: { configured: boolean; root: string; items: Record<string, JmxLibMeta> }; error?: string }>;
  jmxlibChooseRoot: () => Promise<{ success: boolean; data?: { root: string }; error?: string; canceled?: boolean }>;
  jmxlibDefaultOut: () => Promise<{ success: boolean; data?: { outDir: string }; error?: string }>;
  jmxlibPickDir: () => Promise<{ success: boolean; data?: { dir: string }; error?: string; canceled?: boolean }>;
  jmxlibCreateTemplate: (rel: string, payload: { name?: string; url: string; method?: string; threads?: number; loops?: number; rampUpSec?: number; syncTimer?: boolean }) =>
    Promise<{ success: boolean; data?: { name: string; rel: string }; error?: string }>;
  jmxlibList: (rel: string) => Promise<{ success: boolean; data?: JmxLibListing; error?: string }>;
  jmxlibPickFiles: () => Promise<{ success: boolean; data?: string[]; error?: string; canceled?: boolean }>;
  jmxlibImport: (rel: string, paths: string[]) =>
    Promise<{ success: boolean; data?: { imported: string[]; failed: string[] }; error?: string }>;
  jmxlibMkdir: (rel: string, name: string) => Promise<{ success: boolean; data?: { name: string }; error?: string }>;
  jmxlibRename: (rel: string, name: string) => Promise<{ success: boolean; data?: { rel: string; name: string }; error?: string }>;
  jmxlibDelete: (rel: string) => Promise<{ success: boolean; error?: string }>;
  jmxlibReveal: (rel: string) => Promise<{ success: boolean; error?: string }>;
  jmxlibOpen: (rel: string) => Promise<{ success: boolean; data?: { how: 'default' | 'open-with' }; error?: string }>;
  jmxlibMetaSet: (rel: string, meta: Partial<JmxLibMeta>) =>
    Promise<{ success: boolean; data?: { meta: JmxLibMeta }; error?: string }>;
  jmxlibValidate: (rel: string) => Promise<{ success: boolean; data?: JmxInspectResult; error?: string }>;
  jmxlibMarkRun: (rel: string, payload: { ok: boolean; reportDir?: string; durationMs?: number; threads?: number; loops?: number; stats?: { samples: number; errors: number; errorPct: number; avg: number } | null }) =>
    Promise<{ success: boolean; error?: string }>;
  jmxlibCreateBatch: (rel: string, plan: JmxPlan) => Promise<{ success: boolean; data?: JmxCreateBatchResult; error?: string }>;
  /**
   * A3：预留数据集文件名（不建文件）。`vars` 是表头 → JMeter 变量名的映射，
   * 界面照着它提示用户「请求体里写 ${value}」，与真正写进 JMX 的是同一份计算结果。
   */
  jmxlibReserveDataset: (payload: { rel: string; name: string; columns?: string[] }) => Promise<{
    success: boolean;
    data?: { dir: string; csvName: string; vars: JmxCsvVar[] };
    error?: string;
  }>;
  /** A3：用刚写好的 CSV 生成 JMX；CSV 必须已在脚本库同一目录里（只引用文件名）。 */
  jmxlibCreateFromDataset: (payload: {
    rel: string;
    name: string;
    url: string;
    method?: string;
    body?: string;
    threads?: number;
    loops?: number;
    rampUpSec?: number;
    syncTimer?: boolean;
    csvName: string;
  }) => Promise<{
    success: boolean;
    data?: {
      rel: string;
      name: string;
      path: string;
      csv: { name: string; path: string; rows: number; columns: string[] };
      vars: JmxCsvVar[];
      bytes: number;
    };
    error?: string;
  }>;
  casesPreview: (rel: string) => Promise<{ success: boolean; data?: CasesPreview; error?: string }>;
  casesSearch: (q: string, limit?: number) =>
    Promise<{ success: boolean; data?: { hits: CasesSearchHit[] }; error?: string }>;
  casesPickImportDir: () => Promise<{ success: boolean; data?: string; error?: string; canceled?: boolean }>;
  casesImportFolder: (rel: string, dir: string) =>
    Promise<{ success: boolean; data?: { name: string; files: number }; error?: string }>;
  /** 用例库文件变更（外部新增/改名/编辑），返回取消订阅函数 */
  onCasesChanged: (cb: () => void) => () => void;
  casesDelete: (rel: string) => Promise<{ success: boolean; error?: string }>;
  casesOpen: (rel: string) =>
    Promise<{ success: boolean; data?: { how: 'default' | 'open-with' }; error?: string }>;
  casesOpenWith: (rel: string) =>
    Promise<{ success: boolean; data?: { how: 'open-with' }; error?: string }>;
  casesReveal: (rel: string) => Promise<{ success: boolean; error?: string }>;
  casesPickDir: () => Promise<{ success: boolean; data?: string; error?: string; canceled?: boolean }>;
  casesPickExportDir: () => Promise<{ success: boolean; data?: string; error?: string; canceled?: boolean }>;
  casesExport: (rels: string[], dest: string) =>
    Promise<{ success: boolean; data?: { exported: string[]; failed: string[]; dest: string }; error?: string }>;
  /** 用例执行：读取一个 Markdown 文件的用例、状态与进度 */
  casesExecGet: (rel: string) =>
    Promise<{ success: boolean; data?: CasesExecGetResult; error?: string }>;
  /** 用例执行：标记单条用例（untested = 清除记录） */
  casesExecSet: (rel: string, caseId: string, status: CaseExecStatus) =>
    Promise<{ success: boolean; data?: CasesExecUpdate; error?: string }>;
  /** 用例执行：清空一个文件的全部记录 */
  casesExecReset: (rel: string) =>
    Promise<{ success: boolean; data?: CasesExecUpdate; error?: string }>;
  /** 后台补齐一批 Markdown 文件的用例进度（不阻塞目录列表） */
  casesProgress: (rels: string[]) =>
    Promise<{ success: boolean; data?: { progress: Record<string, CaseProgress> }; error?: string }>;

  // 测试笔记（可选：存到自己选的目录）
  notesList: (dir: string) => Promise<{ success: boolean; data?: WeeklyFile[]; error?: string }>;
  notesRead: (dir: string, name: string) =>
    Promise<{ success: boolean; data?: { name: string; content: string; mtime: string; size: number }; error?: string }>;
  notesSave: (dir: string, name: string, content: string, title?: string) =>
    Promise<{ success: boolean; data?: WeeklyFile; error?: string }>;
  notesRename: (dir: string, name: string, nextName: string) =>
    Promise<{ success: boolean; data?: { name: string }; error?: string }>;
  notesDelete: (dir: string, name: string) => Promise<{ success: boolean; error?: string }>;
  notesPickDir: () => Promise<{ success: boolean; data?: string | null; error?: string }>;
  notesReveal: (dir: string, name?: string) => Promise<{ success: boolean; error?: string }>;

  // Update
  updateCheck: () => Promise<{
    success: boolean;
    data?: { current: string; latest: string; hasUpdate: boolean; url: string; notes: string; downloadUrl?: string; assetName?: string; digest?: string };
    error?: string;
  }>;
  /** 下载新版本安装包（进度通过 onUpdateProgress 推送）；第 2 个参数 true = 多线程加速重试 */
  updateDownload: (url: string, accelerate?: boolean, opts?: { expectedSha256?: string; threads?: boolean }) => Promise<{
    success: boolean;
    data?: { file: string; name?: string; size: number; via?: string; threads?: number; sha256?: string; verified?: boolean };
    error?: string;
    canMirror?: boolean;
    detail?: string;
  }>;
  /** 选任意文件（上传附件） */
  pickFile: (title?: string, filters?: { name: string; extensions: string[] }[]) =>
    Promise<{ success: boolean; data?: { file: string; name: string }; error?: string; canceled?: boolean }>;
  /** 读文本文件（脱敏工具按列处理；只允许 csv/tsv/txt/json/log/md/sql，上限 8MB；自动嗅探 UTF-8 / GBK） */
  readTextFile: (file: string, maxBytes?: number) =>
    Promise<{
      success: boolean;
      data?: { text: string; name: string; size: number; encoding?: string; encodingLabel?: string };
      error?: string;
    }>;
  // JMeter（非 GUI 运行）
  jmeterDetect: (opts?: { force?: boolean }) => Promise<{ success: boolean; data?: JmeterDetectInfo; error?: string }>;
  jmeterPickExe: () => Promise<{ success: boolean; data?: { jmeterPath: string }; error?: string; canceled?: boolean }>;
  jmeterPickScript: () => Promise<{ success: boolean; data?: { jmxPath: string; name: string }; error?: string; canceled?: boolean }>;
  jmeterPickJavaHome: () => Promise<{ success: boolean; data?: { javaHome: string; version: string }; error?: string; canceled?: boolean }>;
  /** 2026-12-30：环境弹窗手填 JMeter / Java 路径并校验保存 */
  jmeterSetPath: (payload: { kind: 'jmeter' | 'java'; path: string }) => Promise<{ success: boolean; data?: { kind: string; path: string }; error?: string }>;
  /** 2026-12-30：一键启动 JMeter GUI */
  jmeterOpenGui: () => Promise<{ success: boolean; data?: { path: string }; error?: string }>;
  /** 预检 .jmx 是否支持 -J 覆盖线程数/循环次数 */
  /**
   * 读脚本能力 + **引用的数据文件是否还在**（A3）。
   * `datasetWarning` 非空时界面必须拦住「开始」：JMeter 对缺失的数据文件不报错，
   * 会把 `${var}` 当空值跑完全程，报表看着正常、结果全废。
   */
  jmeterInspectScript: (jmxPath: string) => Promise<{
    success: boolean;
    data?: {
      supportsThreads: boolean;
      supportsLoops: boolean;
      ok: boolean;
      error?: string;
      datasets?: { file: string; absolute: string; relative: boolean; exists: boolean }[];
      datasetWarning?: string;
    };
    error?: string;
  }>;
  /** JMeter 运行历史（最近的在前） */
  /* ---- 在线代码调试（本机执行） ---- */
  codelabDetect: () => Promise<{ success: boolean; data?: CodelabDetect }>;
  codelabRun: (payload: { lang: string; code: string; timeoutMs?: number }) => Promise<{ success: boolean; data?: CodelabDone; error?: string }>;
  codelabStop: () => Promise<{ success: boolean; data?: { stopped: boolean; pid?: number } }>;
  /** HTML 预览：把 HTML 交给主进程，换回一个 codelab:// 地址给 iframe 用 */
  codelabPreview: (html: string) => Promise<{ success: boolean; data?: { url: string; id: string }; error?: string }>;
  onCodelabOutput: (cb: (line: { runId: string; stream: string; line: string }) => void) => () => void;
  onCodelabMeta: (cb: (d: { runId: string; file: string }) => void) => () => void;
  onCodelabDone: (cb: (d: CodelabDone) => void) => () => void;
  jmeterHistory: () => Promise<{ success: boolean; data?: JmeterHistoryRecord[] }>;
  jmeterHistoryClear: () => Promise<{ success: boolean }>;
  jmeterPickOutDir: () => Promise<{ success: boolean; data?: { outDir: string }; error?: string; canceled?: boolean }>;
  jmeterDefaults: () => Promise<{ success: boolean; data?: { jmeterPath: string; javaHome?: string; outDir: string; jmxPath: string; appVersion: string; saveResult?: boolean; saveLog?: boolean } }>;
  jmeterRemember: (patch: { jmxPath?: string; outDir?: string; saveResult?: boolean; saveLog?: boolean }) => Promise<{ success: boolean }>;
  jmeterRun: (opts: JmeterRunOptions) => Promise<{
    success: boolean;
    data?: { runId: string; jtlPath: string; reportDir: string; args: string[]; seq?: number; runDir?: string; runJsonPath?: string; trial?: boolean };
    error?: string;
    /** M1 可选：机器码（E_BUSY / E_VALIDATE / E_ENV_NO_JAVA / E_PREFLIGHT / E_SEQ / E_PERSIST / E_SPAWN …） */
    code?: string;
  }>;
  jmeterRunCmd: (opts: {
    jmeterPath?: string;
    jmxPath: string;
    mode?: 'log' | 'report';
    outDir?: string;
    threads?: number;
    loops?: number;
    extraArgs?: string[];
    javaHome?: string;
  }) => Promise<{ success: boolean; data?: { command: string; cwd: string; runDir: string; jtlPath: string; reportDir: string }; error?: string }>;
  jmeterStop: () => Promise<{ success: boolean; error?: string }>;
  jmeterStatus: () => Promise<{
    success: boolean;
    data?: { runId: string; jtlPath?: string; reportDir?: string; seq?: number; runDir?: string; startedAt?: string; trial?: boolean } | null;
  }>;
  jmeterOpenPath: (target: string) => Promise<{ success: boolean; error?: string }>;
  jmeterAnalyzeJtl: (payload: { path: string }) => Promise<{ success: boolean; data?: JtlAnalyzeResult; error?: string }>;
  // 压力测试 v2 · 运行中心（M2-D 新增通道，契约 §3.2；失败外壳 { success:false, error, code? }）
  /**
   * 某脚本的运行记录（只读 run.json，不读 jtl）：先对账（死 pid 的 running → interrupted）→ seq 降序。
   * 目录不存在 → runs: []; data.lockedBaseline* 是 index.json 里当前锁定的基线（G-UI-01，未锁 null）。
   */
  perfRuns: (payload: { jmxPath: string; outDir: string }) => Promise<{ success: boolean; data?: PerfRunsData; error?: string; code?: string }>;
  /** 设定 / 解除锁定基线（runId=null 解除）：只写 index.json，不改 run.json；runId 不在该脚本记录里 → success:false */
  perfBaselineSet: (payload: { jmxPath: string; outDir: string; runId: string | null }) => Promise<{ success: boolean; data?: PerfBaselineSetData; error?: string; code?: string }>;
  /**
   * 导出到该 run 目录并回填 artifacts（覆盖写幂等）：compare → compare.md，metrics → metrics.csv，summary → summary.md（M4-D）。
   * what='json'（M4-D）不落新文件、不改 run.json：data = { path: run.json, json: run.json 内容 }。
   * 无 compare 快照时 what='compare' → success:false，code='COMPARE_UNAVAILABLE'。
   */
  perfExport: (payload: { jmxPath: string; outDir: string; seq: number; what: PerfExportWhat }) => Promise<{ success: boolean; data?: PerfExportData; error?: string; code?: string }>;
  /**
   * 预检（M4-D，只读、幂等）：入参同 JmeterRunOptions（jmxPath/outDir 必填；jmeterPath/javaHome 缺省→读设置）；
   * ok=false 时 data.items 一次列全全部 error（各带 fix）；缺 jmxPath/outDir → success:false / E_USAGE。
   */
  perfPreflight: (payload: JmeterRunOptions) => Promise<{ success: boolean; data?: PerfPreflightResult; error?: string; code?: string }>;
  /**
   * 删除整次运行的目录（M4-D，幂等）：不存在 → success:true, deleted:false；成功删除写 app-log 审计
   * （[perf] 删除运行记录 seq=… dir=… by=user）；outDir/scriptKey/seq 非法或 run.json 非法 → E_USAGE，写盘失败 → E_PERSIST。
   */
  perfRunDelete: (payload: { outDir: string; scriptKey: string; seq: number }) => Promise<{ success: boolean; data?: PerfRunDeleteData; error?: string; code?: string }>;
  /**
   * 制品清理（M4-D，幂等）：保留全部 run.json，超 keep（默认 20，clamp 1..1000）清旧运行的制品；days（可选 ≥1）为第二道保护；
   * dryRun=true 只报告不删不写审计；非 dryRun 且确有删除时写 app-log（[perf] prune …）；失败 E_USAGE / E_PERSIST。
   */
  perfPrune: (payload: { outDir: string; scriptKey: string; keep?: number; days?: number; dryRun?: boolean }) => Promise<{ success: boolean; data?: PerfPruneData; error?: string; code?: string }>;
  // 应用日志（排障用：出问题让用户点「打开日志」即可）
  /** 旧版本数据恢复（改名后新库已建、旧库仍在时用） */
  dataLegacyInfo: () => Promise<{ success: boolean; data?: { legacyDir: string; found: string[]; currentHasVault: boolean } }>;
  dataRecoverLegacy: () => Promise<{ success: boolean; data?: { from: string; copied: number; backup: string }; error?: string }>;
  appRelaunch: () => Promise<{ success: boolean }>;
  /** 卸载信息（危险区进入时拉一次；含数据目录绝对路径与体积，用于第二层确认回显） */
  appUninstallInfo: () => Promise<{ success: boolean; data?: UninstallInfo; error?: string; code?: string }>;
  /** 执行卸载。`removeData` 为真时 `dataDirAck` 必填＝回显过的绝对路径（防目录竞态） */
  appUninstall: (data: { removeData: boolean; dataDirAck?: string }) => Promise<{ success: boolean; data?: UninstallResult; error?: string; code?: string }>;
  logInfo: () => Promise<{ success: boolean; data?: { path: string } }>;
  logOpen: () => Promise<{ success: boolean; data?: { path: string }; error?: string }>;
  logTail: (lines?: number) => Promise<{ success: boolean; data?: { path: string; text: string } }>;
  /** 启动检查发现新版本时主进程推过来（应用内提示用，不发系统通知） */
  onUpdateAvailable: (cb: (payload: { current: string; latest: string; url: string; downloadUrl: string; notes?: string; assetName?: string; digest?: string }) => void) => () => void;
  /** jmeter:output（M3 起批次信封）：payload.lines 逐行、payload.omitted 为窗口内被丢弃行数 */
  onJmeterOutput: (cb: (payload: JmeterOutputBatch) => void) => () => void;
  onJmeterDone: (cb: (payload: JmeterDone) => void) => () => void;
  /** jmeter:progress（M3-C 新增）：jtl 流式解析进度；返回取消订阅 */
  onJmeterProgress: (cb: (payload: JmeterProgress) => void) => () => void;

  /** 保存文本到文件。**默认不写 BOM**；给 Excel 打开的 CSV/TSV 导出请传 `{ bom: true }` */
  saveText: (content: string, defaultName: string, filters?: { name: string; extensions: string[] }[], opts?: { bom?: boolean }) =>
    Promise<{ success: boolean; data?: { file: string }; error?: string; canceled?: boolean }>;
  /** 手动选择已下载的安装包（网络下不动时的兜底） */
  updatePickFile: () => Promise<{ success: boolean; data?: { file: string; size: number }; error?: string; canceled?: boolean }>;
  /** 启动静默安装并退出应用 */
  updateInstall: (file: string) => Promise<{ success: boolean; error?: string }>;
  onUpdateProgress: (cb: (p: { received: number; total: number; speed?: number; threads?: number; proxy?: string; link?: string }) => void) => () => void;

  // Import
  importCsvJson: (data: { filePath: string }) => Promise<{ success: boolean; data?: any[]; error?: string; raw?: boolean }>;
  importEncrypted: (data: { filePath: string; importPassword: string }) => Promise<{ success: boolean; data?: any[]; error?: string }>;
  importConfirm: (data: { entries: any[]; conflictStrategy: ConflictStrategy }) => Promise<{ success: boolean; data?: VaultData; error?: string; importedCount?: number }>;
  importDownloadTemplate: () => Promise<{ success?: boolean; canceled?: boolean; error?: string }>;

  // Export
  exportEncrypted: (data: { exportPassword: string; filter: string }) => Promise<{ success: boolean; data?: string; error?: string }>;
  exportPlain: (data: { format: string; includePasswords: boolean; filter: string }) => Promise<{ success: boolean; data?: string; count?: number; error?: string }>;
  exportSelectedEncrypted: (data: { ids: string[]; exportPassword: string }) => Promise<{ success: boolean; data?: string; count?: number; error?: string }>;
  exportSelectedPlain: (data: { ids: string[]; format: string; includePasswords: boolean }) => Promise<{ success: boolean; data?: string; count?: number; error?: string }>;

  // File dialogs
  dialogOpenFile: (data?: any) => Promise<{ canceled: boolean; filePath?: string }>;
  dialogSaveFile: (data?: any) => Promise<{ canceled: boolean; filePath?: string }>;
  /** 拖入文件的真实路径（Electron 32+ 不再提供 File.path，需经 webUtils 转换） */
  filePathFor?: (file: File) => string;
  fileWrite: (data: { filePath: string; content: string; encoding?: string }) => Promise<{ success: boolean; error?: string }>;

  // App
  appGetPath: (name: string) => Promise<string>;

  // Browser
  browserDetect: () => Promise<{ id: string; name: string }[]>;
  browserGetKnown: () => Promise<{ id: string; name: string }[]>;
  browserOpen: (data: { browser: string; url: string }) => Promise<{ success: boolean; error?: string }>;

  /* ---- 本地测试资产工作站 ----
   * 通道契约：docs/契约-本地测试资产工作站.md §2.2–§2.5；`data` 已按 C-46 全部收窄（t62），
   * 具体类型见本文件上方「本地测试资产工作站：结果类型」段——**字段以主进程实际返回为准**。
   * 取消语义统一 { success:false, canceled:true }（C-03）。 */
  scanPickRoot: () => Promise<{ success: boolean; data?: { dir: string }; error?: string; canceled?: boolean }>;
  scanRules: () => Promise<{ success: boolean; data?: ScanRulesResult; error?: string }>;
  scanRun: (opts: { root: string; pack: 'audit'; ruleIds?: string[]; maxFiles?: number; token?: string })
    => Promise<{ success: boolean; data?: ScanRunResult; error?: string; canceled?: boolean }>;
  scanCancel: (token: string) => Promise<{ success: boolean; data?: { canceled: boolean }; error?: string }>;
  /**
   * 在文件管理器里定位一条命中。`file` 是**相对 `root` 的路径**，**必须**传本次扫描的 root：
   * 主进程 `path.resolve(root, file)` 后再校验（越界拒绝）。缺 root 会明确报错——
   * 早期版本按主进程 cwd 解析，dev 碰巧能用、打包版必挂（S-06）。
   */
  scanReveal: (payload: { root: string; file: string; line?: number }) => Promise<{ success: boolean; data?: Record<string, never>; error?: string }>;

  /* ---- 元素库 · 定位/试跑（1.36.0 / B8）：`dir` 每次由渲染层传入，主进程不保存目录 ---- */
  /**
   * 试跑一条或多条元素定位（`items ≤ 20`，超出回固定文案「一次最多校验 20 个元素」）。
   * 主进程写临时 `.mjs` → `which('node')` 跑 Playwright 持久 profile → 解析 stdout → 删脚本；
   * 总超时 50s，超时杀进程树并回 `truncated:true` + `truncatedReason:'timeout'`（已完成的结果照回）。
   */
  elTrialRun: (input: { dir: string; url: string; items: ElTrialInputItem[]; withStyle?: boolean; timeoutMs?: number; accountAlias?: string; migrateLegacy?: boolean })
    => Promise<{
      success: boolean;
      data?: ElTrialResult & {
        /** 1.37：本次用的桶（`<工作目录>/.pm-profile/p-<hash>`，路径不回渲染层） */
        bucket?: { hash: string; origin: string; accountAlias: string; created: boolean };
        migratedLegacy?: boolean;
        legacyAvailable?: boolean;
      };
      error?: string;
      code?: string;
    }>;
  /** 两盏灯（node / playwright 包）；**只回脱敏目录**，缺项即红 + `fixHint` */
  elDeps: (input: { dir: string }) => Promise<{ success: boolean; data?: ElDepsResult; error?: string }>;
  /** 选「Playwright 工作目录」；取消时 `success:false, data:null` */
  elPickDir: () => Promise<{ success: boolean; data?: string | null; error?: string }>;
  /**
   * 清空登录态（= 退出登录）。
   * - 缺省 / `scope:'pm'` = 只清试跑/体检那套 profile；
   * - `scope:'hit'` = 只清点验那套 profile；
   * - `scope:'all'` = 两套都清（设置页「清除登录态」显式传它）；
   * - `scope:'bucket'` = 只删一个 `p-<16hex>`（目录名与层级由主进程二次校验）。
   * 幂等：目录不存在也回 `cleared:true` + `removedBuckets:0`。
   */
  elProfileClear: (input: { dir: string; scope?: 'all' | 'pm' | 'hit' | 'bucket'; bucket?: { origin?: string; accountAlias?: string; hash?: string }; target?: string })
    => Promise<{ success: boolean; data?: { cleared: boolean; scope: 'all' | 'bucket'; removedBuckets: number; path: string }; error?: string; code?: string }>;
  /**
   * 1.37 · 登录态分桶（契约 [E1] §3.6：**一条通道 2 个 op**，桶状态判断只有一处）。
   *
   * - `op:'list'` 只读幂等（不改索引、不建目录、不删任何东西）；
   * - `op:'ensure'` 桶标识幂等（同 key 永远同 hash / 同目录 / `created:false`），不启动浏览器。
   */
  elProfileBucket: (input: ElProfileBucketInput)
    => Promise<{ success: boolean; data?: ElProfileBucketListResult | ElProfileBucketEnsureResult; error?: string; code?: string }>;
  /**
   * 1.37 · 登录态体检（契约 [E2] §4.2）：一次**只读探测**，四态 `verdict` 互斥。
   * 预算 15s 总墙（试跑 50s 的 30%）；环境缺项时不起浏览器就回 `env-missing`。
   */
  elAuthCheck: (input: ElAuthCheckInput)
    => Promise<{ success: boolean; data?: ElAuthCheckResult; error?: string; code?: string }>;
  /**
   * 元素库 A₂ · CDP 点验（契约 [A2-1]：一条通道三个 op）。
   *
   * - `op:'verify'`：起/复用本应用自己的浏览器 → 连 CDP → 注入固定脚本 → 回报事实；
   * - `op:'status'`：只读会话状态（绝不拉起浏览器）；
   * - `op:'stop'`：三级降级关浏览器（幂等）。
   *
   * 「没连上」一律 `success:false + error`，**不带** `hit`（[A2-4]：不许把没验成说成没命中）。
   */
  elHitTest: (input: ElHitTestInput)
    => Promise<{ success: boolean; data?: ElHitTestResult; error?: string; code?: string }>;
  /**
   * 1.39.0 · ③「录制」三通道（契约 §3.1 七要素 / §3.3 八码封闭集 / §3.4 幂等与并发）。
   *
   * **立即返回 + 轮询**（D1）：`start` 只负责把 codegen 拉起来并回 `{ runId, outputPath }`，
   * 结束由 `status` 的 `state` 表达（五值），中途停止走 `stop`。
   *
   * 为什么不是一条阻塞 invoke：codegen 是外部交互进程（用户手动关窗才结束），
   * 阻塞式没有取消语义、也分不清「正在录制」与「handler 挂死」。
   *
   * 入参只有白名单两项（`url` / `workDir`）——命令行、profile 目录、env、channel、
   * 超时全部由主进程算（③-01：接受它们等于把「起任意进程」的能力交给渲染层）。
   */
  elCodegenStart: (input: ElCodegenStartInput)
    => Promise<{ success: boolean; data?: ElCodegenStartResult; error?: string; code?: string }>;
  /** 只读幂等；`runId` 缺省 = 当前会话（渲染层刷新后靠它恢复，③-03b） */
  elCodegenStatus: (input?: { runId?: string })
    => Promise<{ success: boolean; data?: ElCodegenStatusResult; error?: string; code?: string }>;
  /** 幂等；无会话 / 已结束 → `{ success:true, data:{} }`（③-10），不报错不弹窗 */
  elCodegenStop: (input?: { runId?: string })
    => Promise<{ success: boolean; data?: Record<string, never>; error?: string; code?: string }>;
  /**
   * 1.39.0 · 评审 S-01：读录制产物（**只认 runId**，不接受渲染层传路径）。
   *
   * 替代 `readTextFile(outputPath)` —— 那条按扩展名白名单放行，`.js` 读不出来。
   * 失败码沿用 8 码封闭集：`unknown-run` / `no-result` / `busy`（还在录）/ `internal`。
   */
  elCodegenRead: (input: { runId: string })
    => Promise<{ success: boolean; data?: ElCodegenReadResult; error?: string; code?: string }>;

  /** 浏览器会话总入口（`stop` / `status` 幂等）；点验关闭按钮只认这里的 status，不再只看 el:hit-test 的 session.open */
  elBrowserSession: (input: { op: 'stop' | 'status'; source?: 'hit' | 'trial' | 'auth' | 'codegen' | 'all' }) => Promise<{
    success: boolean;
    data?: {
      stopped?: boolean;
      killed?: boolean;
      alreadyStopped?: boolean;
      reason?: string;
      session?: {
        sessions: Array<{ source: string; open: boolean; pids: number[]; port: number }>;
        hasResidual: boolean;
        results?: Array<{
          source: string;
          success: boolean;
          stopped?: boolean;
          killed?: boolean;
          alreadyStopped?: boolean;
          reason?: string;
          skipped?: unknown[];
          error?: string;
        }>;
      };
      /** 仅 `op:'status'` 回 */
      sessions?: Array<{ source: string; open: boolean; pids: number[]; port: number }>;
      /** 仅 `op:'status'` 回 */
      hasResidual?: boolean;
    };
    error?: string;
    /** locked / bad-op / bad-source / internal */
    code?: string;
  }>;
  /** 把试跑/体检 profile 的登录态导入点验 profile（只走主进程算出的 dir + hash） */
  elSessionImport: (input: { op: 'import'; source: { dir: string; hash: string }; target?: 'hit' }) => Promise<{
    success: boolean;
    data?: {
      imported: number;
      target: 'hit-profile';
      skipped?: string[];
      /** 1.43.0：cookie 注入后是否已就地重载页面（不重载的话页面还是未登录的旧文档） */
      reloaded?: boolean;
      /** 重载失败的原因码（no-session / nav-failed / cdp-closed …），成功时没有这个键 */
      reloadCode?: string;
    };
    error?: string;
    /** locked / bad-args / state-missing / state-invalid / state-empty / no-session / attach-failed / import-failed */
    code?: string;
  }>;

  tdgWriteStart: (payload: { savePath?: string; format: 'csv' | 'json' | 'txt'; columns?: string[]; bom?: boolean })
    => Promise<{ success: boolean; data?: TdgWriteStartResult; error?: string; canceled?: boolean }>;
  /**
   * 追加一批行。`rows` 的元素有两种形态，与主进程 `electron/tdg-write.js` 的 `rowBody` 对齐：
   * - **数组行 = 多列/多字段**：`['1', '姓名', '张三']` → 主进程按格式展开（CSV 逐格按 RFC4180 转义后逗号拼接、
   *   JSON 按 `columns` 组装成对象、TXT 制表符拼接）。多列 CSV 与 JSON 对象**必须**走这种，
   *   否则整行会被当成一个单元格再转义一遍（引号、逗号全被包进同一个字段）。
   * - **标量行 = 单列**：`'hello'` → 该行只有一个字段（TXT 的一行、CSV 的单格）。
   */
  tdgWriteAppend: (writerId: string, rows: (string | string[])[])
    => Promise<{ success: boolean; data?: TdgAppendResult; error?: string }>;
  tdgWriteFinish: (writerId: string) => Promise<{ success: boolean; data?: TdgFinishResult; error?: string }>;
  tdgWriteAbort: (writerId: string) => Promise<{ success: boolean; data?: TdgAbortResult; error?: string }>;
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}



/** 用例库：全库搜索结果 */
export interface CasesSearchHit {
  name: string;
  rel: string;
  size: number;
  mtime: string;
  ext: string;
  /** 所在目录（相对库根） */
  dir: string;
  /** Markdown 用例的解析与执行进度（没解析出用例时缺省） */
  caseProgress?: CaseProgress;
}

/** 用例库：预览结果 */
export type CasesPreview =
  | { kind: 'text' | 'markdown'; text: string; encoding: string; size: number; name: string }
  | { kind: 'csv'; text: string; rows: string[][]; encoding: string; size: number; name: string }
  | { kind: 'table'; sheets: { name: string; rows: string[][]; more: boolean }[]; size: number; name: string }
  | { kind: 'image'; dataUrl: string; size: number; name: string }
  | { kind: 'binary'; size: number; ext: string; name: string }
  | { kind: 'too-large'; size: number; name: string };

/* ---------------- 用例执行（Markdown 用例） ---------------- */

/** 用例执行状态；untested = 未执行（不落盘） */
export type CaseExecStatus = 'untested' | 'passed' | 'failed' | 'blocked';
/** 已执行状态（落盘记录只存这三种） */
export type CaseExecDoneStatus = Exclude<CaseExecStatus, 'untested'>;
export interface CaseExecRecord {
  status: CaseExecDoneStatus;
  at: string;
}
export interface CaseProgress {
  total: number;
  passed: number;
  failed: number;
  blocked: number;
  untested: number;
}
/** 从 Markdown 解析出的一条用例（electron/case-md.js 输出） */
export interface ParsedCase {
  id: string;
  title: string;
  tags: string[];
  precondition: string[];
  steps: string[];
  expected: string[];
  /** 标题行行号（1 基），主进程写回状态标记时用；渲染层不展示 */
  line?: number;
}
export interface CasesExecGetResult {
  rel: string;
  cases: ParsedCase[];
  statuses: Record<string, CaseExecRecord>;
  progress: CaseProgress;
}
export interface CasesExecUpdate {
  statuses: Record<string, CaseExecRecord>;
  progress: CaseProgress;
}




/** 压力测试脚本库：目录 */
export interface JmxLibDir {
  name: string;
  rel: string;
  mtime: string;
  /** 该目录下的 .jmx 数量 */
  jmxCount: number;
}

/** 压力测试脚本库：一次运行记录 */
export interface JmxLastRun {
  at: string;
  ok: boolean;
  reportDir: string;
  durationMs: number;
  threads?: number;
  loops?: number;
}

/** 压力测试脚本库：每个脚本记住的默认参数 */
export interface JmxRun {
  at: string;
  ok: boolean;
  samples: number;
  errors: number;
  /** 错误率（百分比，保留 1 位） */
  errorPct: number;
  /** 平均响应时间（ms） */
  avg: number;
  /** 吞吐量（样本数 / 秒） */
  tps: number;
  durationMs: number;
  reportDir: string;
}
export interface JmxLibMeta {
  /** 脚本里  的值 */
  params?: Record<string, string>;
  /** 最近 20 次运行（趋势图用） */
  runs?: JmxRun[];
  /** 输出目录（运行时会在这下面建 report-<时间戳>） */
  outDir?: string;
  threads?: number;
  loops?: number;
  note?: string;
  lastRun?: JmxLastRun;
}

/** 压力测试脚本库：脚本文件 */
export interface JmxLibFile {
  name: string;
  rel: string;
  size: number;
  mtime: string;
  meta: JmxLibMeta;
}

export interface JmxLibListing {
  configured: boolean;
  root: string;
  rel: string;
  dirs: JmxLibDir[];
  files: JmxLibFile[];
}

/** 脚本静态检查结果 */
export interface JmxDataFile {
  path: string;
  abs: string;
  exists: boolean;
  bytes: number;
  /** 行数（只读前 8MB） */
  lines: number;
}
export interface JmxInspectResult {
  files: JmxDataFile[];
  ok: boolean;
  error: string;
  testName: string;
  threadGroups: number;
  threadsDefault: number | null;
  loopsDefault: number | null;
  params: { name: string; value: string }[];
  dataFiles: string[];
  missingFiles: string[];
}






/** 背景图信息（主进程压缩后返回） */
export interface BgImageInfo {
  configured: boolean;
  name?: string;
  dataUrl?: string;
  width?: number;
  height?: number;
  bytes?: number;
  original?: { width: number; height: number };
}
