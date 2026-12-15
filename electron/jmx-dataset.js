/**
 * jmx-dataset.js —— 「测试数据 → 压测脚本」这条路上**纯数据**的那一半
 *
 * 为什么单独一个模块：
 *   CSV 表头是中文（序号 / 数据类型 / 内容 / 后N位），而 JMeter 的变量名只能
 *   `[A-Za-z_][A-Za-z0-9_]*`（`jmx-script.js` 的 `CSV_VAR_RE` 会直接拒掉中文名）。
 *   这段映射如果散在界面和主进程两处，界面显示的变量名与写进 JMX 的就会不一致 ——
 *   用户照着提示写 `${内容}`，脚本里却是 `${value}`，跑起来全是空值。
 *   所以：**唯一实现在这里**，界面通过 IPC 拿同一份结果去显示。
 *
 * 另一个职责是「脚本引用的数据文件还在不在」：
 *   `buildJmxFromPlan` 只把 CSV 写成**文件名**（相对 JMX 所在目录），换机器/挪文件夹
 *   就断链。JMeter 在那种情况下不会在启动时提前报错，而是一路跑出一堆空值请求，
 *   报表看着有数字、其实全是 200 的空参数 —— 必须由我们在选脚本时就说清楚。
 */

/** JMeter 变量名的合法形状（与 jmx-script.js 的 CSV_VAR_RE 同形，改一处必须改两处） */
const VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 常见中文表头 → 语义化英文变量名。
 *
 * 只收「本仓库数据生成器真的会产出的列」+ 几个通用猜测；命中不了就退化成 `colN`。
 * 不去做拼音转换：拼音变量名（`xulie`）比 `col1` 更难读，也会因为多音字出错。
 */
const HEADER_HINTS = Object.freeze({
  序号: 'idx',
  编号: 'idx',
  数据类型: 'type',
  类型: 'type',
  内容: 'value',
  值: 'value',
  数据: 'value',
  后N位: 'lastN',
  后n位: 'lastN',
  尾号: 'lastN',
  手机号: 'phone',
  身份证: 'idCard',
  姓名: 'name',
  邮箱: 'email',
  地址: 'address',
  用户名: 'username',
  密码: 'password',
});

/**
 * 一列表头 → 一个能当 JMeter 变量名用的名字。
 *
 * 规则（按顺序）：
 *   1. 本身已是合法名（纯 ASCII 标识符）→ 小写化后直接用（`Phone` → `phone`）；
 *   2. 命中 HEADER_HINTS → 用提示名；
 *   3. 其它（中文、含空格/标点）→ `col{列序号}`（1 基，和用户看到的列位置一致）。
 *
 * @param {string} column 表头原文
 * @param {number} index 0 基列序号
 * @returns {string}
 */
function varNameOf(column, index) {
  const raw = String(column == null ? '' : column).trim();
  if (VAR_RE.test(raw)) return raw.toLowerCase();
  const hint = HEADER_HINTS[raw];
  if (hint) return hint;
  // 表头可 ASCII 化时也别浪费：`last 6` / `last-6` 这类 → `last_6`
  const ascii = raw.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (ascii && VAR_RE.test(ascii)) return ascii.toLowerCase();
  return `col${Number(index) + 1}`;
}

/**
 * 表头 → `buildJmxFromPlan` 要的 `csvVars`（`[{name, column}]`）。
 *
 * 去重是必须的：两列都叫「内容」时，第二个会拿到 `value` 与第一个撞名，
 * 而 JMeter 的 `variableNames` 是逗号串 —— 撞名等于后一列把前一列覆盖掉，
 * 请求里永远是最后一列的值，且**不会有任何报错**。
 *
 * @param {string[]} header
 * @returns {{ name: string, column: string }[]}
 */
function csvVarsFor(header) {
  const list = Array.isArray(header) ? header : [];
  const used = new Set();
  const out = [];
  list.forEach((h, i) => {
    const column = String(h == null ? '' : h).trim();
    if (!column) return;
    const base = varNameOf(column, i);
    let name = base;
    for (let n = 2; used.has(name); n += 1) name = `${base}_${n}`;
    used.add(name);
    out.push({ name, column });
  });
  return out;
}

/**
 * 从 JMX 文本里取「引用的外部数据文件」列表。
 *
 * 只认 `<CSVDataSet>` 的 `filename` 属性 —— 不解析整份 XML（几十 MB 的脚本用正则扫
 * 一段已知结构，比引入 XML 解析器便宜，也不会因为 JMeter 版本差异炸掉）。
 *
 * @param {string} text JMX 文本
 * @returns {string[]} 去重后的文件名/路径（原样，未解析）
 */
function datasetRefsOf(text) {
  const src = String(text || '');
  const out = [];
  const seen = new Set();
  const re = /<stringProp\s+name="filename"\s*>([^<]*)<\/stringProp>/g;
  let m = re.exec(src);
  while (m) {
    const raw = xmlUnescape(m[1]).trim();
    // 空 filename 是 JMeter 允许的占位形态（等于没挂数据文件），不算引用
    if (raw && !seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
    m = re.exec(src);
  }
  return out;
}

/** 只解 XML 的五个预定义实体（属性值里不会有别的） */
function xmlUnescape(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 绝对路径判定：Windows 盘符 / UNC，以及 POSIX 根 —— 三种都算 */
function isAbsolutePath(p) {
  const s = String(p || '');
  return /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('\\\\') || s.startsWith('/');
}

/**
 * 逐个核对引用是否**真的存在**（相对路径按 JMX 所在目录解析，与 JMeter 的约定一致）。
 *
 * @param {string} jmxPath JMX 绝对路径
 * @param {string[]} refs `datasetRefsOf` 的输出
 * @param {{ exists?: (p: string) => boolean, dirname?: (p: string) => string, join?: (a: string, b: string) => string, sep?: string }} [deps]
 *        测试注入用；生产走 fs/path
 * @returns {{ ok: boolean, items: {file: string, absolute: string, relative: boolean, exists: boolean}[] }}
 */
function checkDatasets(jmxPath, refs, deps) {
  const d = deps || {};
  const exists = typeof d.exists === 'function' ? d.exists : (p) => {
    try { return require('fs').existsSync(p); } catch { return false; }
  };
  const dirname = typeof d.dirname === 'function' ? d.dirname : (p) => require('path').dirname(p);
  const join = typeof d.join === 'function'
    ? d.join
    : (a, b) => require('path').join(a, b);

  const dir = dirname(String(jmxPath || ''));
  const items = (Array.isArray(refs) ? refs : []).map((file) => {
    const relative = !isAbsolutePath(file);
    const absolute = relative ? join(dir, file) : file;
    let ok = false;
    try { ok = exists(absolute) === true; } catch { ok = false; }
    return { file, absolute, relative, exists: ok };
  });
  return { ok: items.every((x) => x.exists), items };
}

/**
 * 缺数据文件时给界面的一句话（**不出现绝对路径**：脚本库可能被截屏分享）。
 *
 * @param {{file: string, exists: boolean}[]} items
 * @returns {string} 没问题时返回空串
 */
function datasetWarningOf(items) {
  const missing = (Array.isArray(items) ? items : []).filter((x) => x && x.exists !== true);
  if (!missing.length) return '';
  const names = missing.map((x) => String(x.file || '')).filter(Boolean);
  const head = names.slice(0, 3).join('、');
  const more = names.length > 3 ? ` 等 ${names.length} 个` : '';
  return `脚本引用的数据文件不在脚本同目录：${head}${more}。`
    + 'JMeter 不会在启动时提前报错，而是把参数当空值一路跑完 —— 先补齐文件或重新生成脚本再压。';
}

module.exports = {
  VAR_RE,
  HEADER_HINTS,
  varNameOf,
  csvVarsFor,
  datasetRefsOf,
  checkDatasets,
  datasetWarningOf,
  isAbsolutePath,
};
