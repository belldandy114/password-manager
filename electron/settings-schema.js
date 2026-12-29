'use strict';

/**
 * settings-schema.js —— 设置项的**单一事实源**（E3）。
 *
 * 重构前，一个设置从「界面能改」到「真的生效」要经过 3 处手写清单：
 *   ① electron/ipc-entries.js 的 SETTINGS_WRITABLE 白名单（46 个键的长数组）
 *   ② electron/main.js 的 DEFAULT_SETTINGS（29 个键的默认值对象）
 *   ③ electron/ipc-entries.js 的 settings:get（45 个键逐个手写归一 + 兜底）
 * 三处都手写，漏一处的表现不是报错，而是「设置了不生效」——最难查的那类。
 * 现在三处全部从本文件派生：加一个设置只需要在这里加一行。
 *
 * 契约（每个键）：
 *   default        默认值（get 兜底 / DEFAULT_SETTINGS 取值）
 *   legacyDefault  是否属于 main.js 的 DEFAULT_SETTINGS（历史 29 个键；对象形状保持不变）
 *   public         是否由 settings:get 下发给渲染层（缺省 true）
 *   writable       是否允许经 settings:save 写入（缺省 true；pin 等认证字段不在表里、永不接受）
 *   normalize      settings:get 下发前的归一（与搬迁前三处表达式**逐字等价**）
 *   derive         派生键专用：从整份 settings 算出下发值（如 aiApiKeySet），不读同名存储键
 *
 * 纯逻辑、无 electron 依赖（只用 CommonJS），既给主进程用，也能被 vitest 直接 require。
 *
 * 刻意不放这里：
 *   - 认证字段（masterPasswordHash / salt / securityWordHash / recoveryData / dataKeyEncrypted …）
 *     根本不进 SETTINGS 表 → 渲染层传这些键会被白名单静默丢弃；
 *   - autoLockEnabled / autoLockDelay 的写前校验（非法值整单拒绝、0 归一化成关闭）
 *     在 prepareSettingsPatch() 里，同样只有这一份实现。
 */

/* ============================================================
 * 一、归一小工具（每一个都与搬迁前的表达式逐字等价）
 * ============================================================ */

/** `s.x || default` —— 空串 / null / undefined / 0 / NaN 全部回落（老写法就是这么宽） */
const orDefault = (def) => (v) => v || def;

/** `String(s.x || '')` */
const strOrEmpty = (v) => String(v || '');

/** `s.x !== false` —— 只有明确的 false 才算关 */
const notFalse = (v) => v !== false;

/** `!!s.x` */
const toBool = (v) => !!v;

/** `Number(s.x) || def`（NaN / 0 回落 def；负数保留，与老代码一致） */
const numberOr = (def) => (v) => Number(v) || def;

/** 夹在 [min, max] 的数值（先 `Number(v) || def`，再夹） */
const clampedNumber = (min, max, def) => (v) => Math.min(max, Math.max(min, Number(v) || def));

/** `Number.isFinite(Number(v)) ? Number(v) : def`（注意 '' → 0 是有限数，与原实现一致） */
const finiteOr = (def) => (v) => (Number.isFinite(Number(v)) ? Number(v) : def);

/** 纯对象判断 */
function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 快速搜索小窗里的测试数据缩写覆盖：只保留安全键名与字符串缩写，
 * 去重（忽略大小写 / 空白）、限长 40、每类最多 30 个。脏值一律回落空对象。
 * 具体哪些类型生效由渲染层的 quickGen.ts 按已知 GeneratorId 过滤；这里只守边界。
 */
function normalizeQuickGenAliases(v) {
  if (!isPlainObject(v)) return {};
  const out = {};
  const banned = new Set(['__proto__', 'prototype', 'constructor']);
  for (const key of Object.keys(v)) {
    if (banned.has(key) || !/^[a-zA-Z][a-zA-Z0-9]{0,39}$/.test(key)) continue;
    const raw = v[key];
    const list = Array.isArray(raw)
      ? raw
      : typeof raw === 'string' ? raw.split(/[\s,，;；、]+/) : null;
    if (!list) continue;
    const seen = new Set();
    const items = [];
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const s = item.trim();
      if (!s || s.length > 40) continue;
      const k = s.toLowerCase().replace(/\s+/g, '');
      if (!k || seen.has(k)) continue;
      seen.add(k);
      items.push(s);
      if (items.length >= 30) break;
    }
    out[key] = items;
  }
  return out;
}

/** 深拷贝（只处理 JSON 结构：对象 / 数组 / 原始值） */
function cloneValue(v) {
  if (Array.isArray(v)) return v.map(cloneValue);
  if (isPlainObject(v)) {
    /** @type {Record<string, any>} */
    const out = {};
    for (const k of Object.keys(v)) out[k] = cloneValue(v[k]);
    return out;
  }
  return v;
}

/**
 * 对象深合并：以 defaults 为骨架，用 source 里的同键值覆盖；source 不是对象时回落骨架副本。
 * 未知子键保留（只做合并，不丢用户自定义内容）。
 */
function deepMerge(defaults, source) {
  const out = cloneValue(defaults);
  if (!isPlainObject(source)) return out;
  for (const k of Object.keys(source)) {
    const sv = source[k];
    if (isPlainObject(sv) && isPlainObject(out[k])) out[k] = deepMerge(out[k], sv);
    else out[k] = cloneValue(sv);
  }
  return out;
}

const DEFAULT_BROWSER_PATHS = {
  chrome: '',
  msedge: '',
  firefox: '',
  brave: '',
  opera: '',
  vivaldi: '',
  '360': '',
  qq: '',
  quark: '',
};

const DEFAULT_KEYBINDINGS = {
  newEntry: 'Ctrl+N',
  search: 'Ctrl+F',
  settings: 'Ctrl+,',
  lock: 'Ctrl+Shift+L',
  trash: 'Ctrl+Shift+T',
  import: 'Ctrl+Shift+I',
  export: 'Ctrl+Shift+E',
};

/* ============================================================
 * 二、设置项表（键的顺序 = 搬迁前 settings:get 返回对象的键顺序）
 *
 * 字段说明：
 *   default        settings:get 兜底值
 *   legacyDefault  true = 属于 main.js 的 DEFAULT_SETTINGS
 *   public         是否由 settings:get 下发（缺省 true）
 *   writable       是否允许 settings:save 写入（缺省 true）
 *   normalize      settings:get 下发前的归一
 * ============================================================ */
const SETTINGS = {
  /* ---------- 会话 / 剪贴板 / 锁屏 ---------- */
  clipboardClearDelay: { default: 30, legacyDefault: true, normalize: orDefault(30) },
  passwordAutoHideDelay: { default: 10, legacyDefault: true, normalize: orDefault(10) },
  // 永不锁定：老配置没有这个键时按「开启自动锁定」兼容，显式 false 才关闭。
  autoLockEnabled: { default: true, legacyDefault: true, normalize: notFalse },
  // autoLockDelay 取值 1..60 分钟；0 是「永不锁定」的历史写法，由 settings:save 归一化成
  // autoLockEnabled=false，这里只认 1..60 的整数，其余回落默认档。
  autoLockDelay: {
    default: 5,
    legacyDefault: true,
    normalize: (v) => {
      const n = Number(v);
      return Number.isInteger(n) && n >= 1 && n <= 60 ? n : 5;
    },
  },

  /* ---------- 外观 ---------- */
  defaultViewMode: { default: 'card', legacyDefault: true, normalize: orDefault('card') },
  defaultEnvFilter: { default: 'all', legacyDefault: true, normalize: orDefault('all') },
  theme: { default: 'dark', legacyDefault: true, normalize: orDefault('dark') },
  accent: { default: 'teal', legacyDefault: true, normalize: orDefault('teal') },
  density: { default: 'standard', legacyDefault: true, normalize: orDefault('standard') },

  /* ---------- 窗口 / 托盘 / 安全 ---------- */
  minimizeToTray: { default: false, legacyDefault: true, normalize: toBool },
  closeToTray: { default: false, legacyDefault: true, normalize: toBool },
  contentProtection: { default: false, legacyDefault: true, normalize: toBool },
  launchAtLogin: { default: false, legacyDefault: true, normalize: toBool },
  lastPage: { default: 'passwordManager', legacyDefault: true, normalize: orDefault('passwordManager') },

  /* ---------- 禅道提醒 ---------- */
  zentaoNotify: { default: false, legacyDefault: true, normalize: toBool },
  zentaoNotifyInterval: { default: 10, legacyDefault: true, normalize: numberOr(10) },
  zentaoStaleOn: { default: false, legacyDefault: true, normalize: toBool },
  zentaoStaleDays: { default: 3, legacyDefault: true, normalize: clampedNumber(1, 60, 3) },
  // 多套禅道配置里「当前用哪套」：主进程的定时提醒也要跟着它走
  zentaoActiveId: { default: 'zentao', normalize: (v) => String(v || 'zentao') },

  /* ---------- 备份 ---------- */
  backupKeep: { default: 7, legacyDefault: true, normalize: clampedNumber(1, 60, 7) },
  // 异地备份目录：设置页用它初始化草稿，读不回会让用户点一次「保存设置」就把它清空
  backupMirrorDir: { default: '', normalize: strOrEmpty },

  /* ---------- 环境巡检 ---------- */
  envProbeInterval: { default: 0, legacyDefault: true, normalize: clampedNumber(0, 720, 0) },
  envProbeNotifyOnFlip: { default: true, legacyDefault: true, normalize: notFalse },
  // 1.25.0：巡检超时以前只存在页面 useState 里，定时巡检写死 8000 —— 慢环境永远超时。
  envProbeTimeoutMs: { default: 8000, legacyDefault: true, normalize: clampedNumber(1000, 60000, 8000) },

  /* ---------- 其它开关 / 热键 / JMeter / 更新 ---------- */
  clipboardHistory: { default: false, normalize: toBool },
  updateCheckOnStart: { default: true, normalize: notFalse },
  hotkeySearch: { default: '', normalize: strOrEmpty },
  hotkeyToggle: { default: '', normalize: strOrEmpty },
  // 1.25.0：主进程一直在写这个键，但 settings:get 不返回 —— 设置页回填拿不到
  hotkeyQuickNote: { default: '', normalize: strOrEmpty },
  // 快速搜索小窗：用户自定义的随机生成缩写（只存覆盖项；空对象 = 全用内置默认）
  quickGenAliases: { default: {}, normalize: normalizeQuickGenAliases },
  jmeterPath: { default: '', normalize: strOrEmpty },
  jmeterOutDir: { default: '', normalize: strOrEmpty },
  jmeterLastJmx: { default: '', normalize: strOrEmpty },
  updateMirrorUrl: { default: '', legacyDefault: true, normalize: strOrEmpty },
  updateCheckIntervalHours: { default: 0, legacyDefault: true, normalize: clampedNumber(0, 168, 0) },

  /* ---------- 自定义存储位置 ---------- */
  attachDir: { default: '', legacyDefault: true, normalize: strOrEmpty },
  notesDir: { default: '', legacyDefault: true, normalize: strOrEmpty },
  weeklyDir: { default: '', legacyDefault: true, normalize: strOrEmpty },

  /* ---------- 自定义背景图（1.30.0） ---------- */
  backgroundImage: { default: '', normalize: strOrEmpty },
  backgroundOpacity: { default: 0.32, normalize: finiteOr(0.32) },
  backgroundBlur: { default: 8, normalize: finiteOr(8) },
  backgroundDim: { default: 0.42, normalize: finiteOr(0.42) },
  backgroundAccent: { default: '', normalize: strOrEmpty },
  backgroundAutoAccent: { default: true, normalize: notFalse },

  /* ---------- AI 接入（F1：默认关闭，不配就一个字节都不发） ----------
   * aiApiKey 明文只存 settings.json（与本机设置同等级：备份/导出只走集合数据，
   * settings.json 不进 vault、不进日志）；public:false 保证绝不下发渲染层。
   * 渲染层只拿得到 aiApiKeySet（是否配置过的布尔），密钥明文永不回显。
   * aiApiKeySet 是派生键：由 aiApiKey 是否存在算出，不读存储里的同名键。 */
  aiEnabled: { default: false, normalize: (v) => v === true },
  aiProtocol: {
    default: 'openai',
    normalize: (v) => (v === 'ollama' ? 'ollama' : 'openai'),
  },
  aiBaseUrl: { default: '', normalize: strOrEmpty },
  aiModel: { default: '', normalize: strOrEmpty },
  aiApiKey: { default: '', public: false, writable: true, normalize: strOrEmpty },
  aiApiKeySet: {
    default: false,
    writable: false,
    derive: (settings) => {
      const raw = settings && typeof settings === 'object' ? settings.aiApiKey : '';
      return typeof raw === 'string' && raw.trim() !== '';
    },
  },

  /* ---------- 对象型：深合并默认值，缺子键自动补齐 ---------- */
  browserPaths: {
    default: DEFAULT_BROWSER_PATHS,
    legacyDefault: true,
    normalize: (v) => deepMerge(DEFAULT_BROWSER_PATHS, v),
  },
  keybindings: {
    default: DEFAULT_KEYBINDINGS,
    legacyDefault: true,
    normalize: (v) => deepMerge(DEFAULT_KEYBINDINGS, v),
  },

  /* ============================================================
   * 三、只写不读的内部键
   *
   * updateNotifiedVersion：主进程记录「已提醒过哪个版本」，允许渲染层写（沿用老白名单），
   * 但不需要下发；不在 DEFAULT_SETTINGS 里（保持默认对象形状不变）。
   * ============================================================ */
  updateNotifiedVersion: {
    default: '',
    public: false,
    writable: true,
    normalize: strOrEmpty,
  },
};

/* ============================================================
 * 四、派生
 * ============================================================ */

const KEYS = Object.keys(SETTINGS);

/** legacy 默认值对象（= main.js 的 DEFAULT_SETTINGS 旧形状：只含 legacyDefault 键） */
function createDefaultSettings() {
  /** @type {Record<string, any>} */
  const out = {};
  for (const k of KEYS) {
    if (SETTINGS[k].legacyDefault === true) out[k] = cloneValue(SETTINGS[k].default);
  }
  return out;
}

/** 全量默认值（含所有 public 键的兜底值，测试/诊断用） */
function allDefaults() {
  /** @type {Record<string, any>} */
  const out = {};
  for (const k of KEYS) out[k] = cloneValue(SETTINGS[k].default);
  return out;
}

/** 能通过 settings:save 写库的键（= 搬迁前 SETTINGS_WRITABLE 白名单） */
const WRITABLE_KEYS = KEYS.filter((k) => SETTINGS[k].writable !== false);

/** 下发给渲染层的键（= 搬迁前 settings:get 返回的那些键，顺序也一致） */
const PUBLIC_KEYS = KEYS.filter((k) => SETTINGS[k].public !== false);

const WRITABLE_SET = new Set(WRITABLE_KEYS);

/** @param {string} key */
function isWritableKey(key) {
  return WRITABLE_SET.has(String(key));
}

/** @param {string} key */
function isPublicKey(key) {
  return PUBLIC_KEYS.indexOf(String(key)) >= 0;
}

/**
 * 单键归一（settings:get 用）。
 *
 * @param {string} key
 * @param {any} value
 */
function normalizeValue(key, value) {
  const spec = SETTINGS[key];
  if (!spec) return value;
  return typeof spec.normalize === 'function' ? spec.normalize(value) : value;
}

/**
 * 把一批「用户提交的 patch」归一成一份干净设置（未知键丢弃）。
 * 注意 settings:save 的写库路径**不用它**（写库存原值、读出来再归一，保持老行为），
 * 这个函数给测试 / 对比脚本 / 需要干净快照的调用方用。
 *
 * @param {any} patch
 * @returns {Record<string, any>}
 */
function normalizeAll(patch) {
  const src = isPlainObject(patch) ? patch : {};
  /** @type {Record<string, any>} */
  const out = {};
  for (const k of KEYS) {
    if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
    out[k] = normalizeValue(k, src[k]);
  }
  return out;
}

/**
 * 下发用的设置快照（= 搬迁前 settings:get 的返回体，键顺序一致）。
 *
 * @param {any} settings 活对象（loadSettings() 可能整体替换，所以不缓存）
 * @returns {Record<string, any>}
 */
function publicSettingsOf(settings) {
  const src = isPlainObject(settings) ? settings : {};
  /** @type {Record<string, any>} */
  const out = {};
  for (const k of PUBLIC_KEYS) {
    const spec = SETTINGS[k];
    // 派生键（如 aiApiKeySet）：从整份 settings 算出，绝不读存储里的同名值，
    // 尤其绝不把 aiApiKey 的明文带进下发对象。
    out[k] = typeof spec.derive === 'function' ? spec.derive(src) : normalizeValue(k, src[k]);
  }
  return out;
}

/**
 * settings:save 的写前校验（只处理 autoLockEnabled / autoLockDelay 两个有历史特殊语义的键）。
 *
 * - autoLockEnabled 必须是布尔值，否则整单拒绝（旧值一个字都不写）；
 * - autoLockDelay === 0 是「关掉自动锁定」的历史写法 → 归一化成 autoLockEnabled=false，
 *   并**删掉** autoLockDelay（保留库里的旧延时，绝不落盘 0）；
 * - autoLockDelay 非 1..60 的整数 → 整单拒绝。
 *
 * @param {any} prefs 渲染层提交的 patch
 * @returns {{ ok: true, patch: any } | { ok: false, error: string }}
 */
function prepareSettingsPatch(prefs) {
  let patch = prefs;
  const has = (k) => Object.prototype.hasOwnProperty.call(patch, k);
  if (has('autoLockEnabled') && typeof patch.autoLockEnabled !== 'boolean') {
    return { ok: false, error: '自动锁定开关必须是布尔值，已保留原设置' };
  }
  if (has('autoLockDelay')) {
    const raw = patch.autoLockDelay;
    const n = Number(raw);
    if (raw === 0 || n === 0) {
      patch = { ...patch, autoLockEnabled: false };
      delete patch.autoLockDelay; // 保留库里的旧 autoLockDelay
    } else if (!Number.isInteger(n) || n < 1 || n > 60) {
      return { ok: false, error: '自动锁定延时必须是 1～60 的整数分钟，已保留原设置' };
    } else {
      patch = { ...patch, autoLockDelay: n };
    }
  }
  return { ok: true, patch };
}

module.exports = {
  SETTINGS,
  KEYS,
  DEFAULTS: createDefaultSettings(),
  createDefaultSettings,
  allDefaults,
  WRITABLE_KEYS,
  PUBLIC_KEYS,
  ALLOWED_KEYS: WRITABLE_KEYS,
  isWritableKey,
  isPublicKey,
  normalizeValue,
  normalizeAll,
  publicSettingsOf,
  prepareSettingsPatch,
  deepMerge,
  cloneValue,
  DEFAULT_BROWSER_PATHS,
  DEFAULT_KEYBINDINGS,
};
