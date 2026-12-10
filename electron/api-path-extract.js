'use strict';

/**
 * api-path-extract.js —— 接口覆盖**取数**（借鉴清单 A5）。
 *
 * **纯函数**：不 require fs / electron，输入是「文件内容 + 相对路径」，输出是抽到的接口路径。
 * 与 `scan-rules.js` 的分工：
 *   - `scan-rules.js` 出**结论**（hit / 严重度 / 说明），供「代码体检」用；
 *   - 本模块只出**事实**（代码里出现过哪些接口路径），供将来的「接口覆盖率」比对用。
 *   所以这里没有 severity / title / desc，也不产出 finding —— 混进体检明细会让「命中」这个词失义。
 *
 * 只借上游（test-tool `electron/scan-rules.js` 的 `pack: 'coverage'`）的**取数口径**，
 * 不借它的报表 UI：本项目当前没有「接口库」这个可比对的对象（`ApiClient` 是请求发送器，
 * 只有历史记录），所以本模块先只把取数能力备好，UI 等到有比对目标再加。
 * 别为了「看起来完整」硬塞一个没有比对目标的覆盖率百分比 —— 那个数字是编的。
 *
 * 五类取数规则（类名与上游一致，改动要同步 `docs/借鉴-上游test-tool-全项目-2026-12.md` A5）：
 *   spring        `@GetMapping("/x")` / `@RequestMapping(value = "/x")` / `@PostMapping(path = "/x")`
 *   restassured   `.get("/x")` `.post("/x")` …（含 `.given()` 链）
 *   python        `requests.get("...")` / `session.post("...")` / `requests.request("GET", "...")`
 *   doturl        `.url("/x")`（WebClient / RestAssured RequestSpecification）
 *   literal       裸路径字面量 `"/api/xxx"`（兜底，误报率最高，所以要求 ≥2 段）
 *
 * 三条口径（每条都有单测锁着）：
 *   1. **注释里的不算**：注释先被抹掉再匹配，否则 `// .get("/old")` 会被当成还在调用的接口。
 *   2. **动态拼接只留静态前缀**：`"/api/user/" + id` 抽成 `/api/user`，并在 `dynamic:true` 标出来；
 *      直接丢掉会让覆盖率统计假装「这个接口没人用」。
 *   3. **抽不到的要说原因**：`reason` 用固定枚举（`NO_PATH` / `EXT` / `TOO_LARGE` / `BAD_TEXT`），
 *      调用方据此能区分「这个文件确实没有接口」和「这个文件我没看」——两者的「未覆盖」不是一回事。
 */

/** 每条单行最多记几个路径（防止压缩过的生成代码刷满） */
const MAX_PATHS_PER_FILE = 60;
/** 单行扫描上限：超长行（打包产物）不参与取数 */
const MAX_LINE_LEN = 2000;
/** 路径最短长度（`/a` 这种太短，几乎都是误报） */
const MIN_PATH_LEN = 4;

/** 抽不到路径的固定原因（调用方按枚举分支，不要自己拼字符串） */
const REASONS = {
  NO_PATH: 'no-path',        // 读了，但没抽到任何接口路径
  EXT: 'ext',                // 扩展名不在取数白名单
  TOO_LARGE: 'too-large',    // 超过单文件上限，没读
  BAD_TEXT: 'bad-text',      // 读出来不是可解析的文本（乱码/二进制）
};

/** 参与取数的扩展名（只认源码；`.md` / `.json` 里出现的路径是文档与配置，不算代码） */
const SRC_EXTS = /\.(?:java|kt|groovy|py|js|jsx|ts|tsx)$/i;

/** 五类规则：id 与上游一致 */
const EXTRACTORS = [
  {
    id: 'spring',
    // 只认注解里的字符串字面量：`@GetMapping(...)` 里第一个 `"..."`，或 value=/path= 后面的
    re: /@(?:Get|Post|Put|Delete|Patch|Request)Mapping\s*\(([^)]{0,400})\)/g,
  },
  {
    id: 'restassured',
    re: /\.(?:get|post|put|delete|patch|head|options)\s*\(\s*"([^"]{1,300})"/g,
  },
  {
    id: 'python',
    // requests.get("...") / session.post("...") / requests.request("GET", "...")
    re: /(?:requests|session)\s*\.\s*(?:request\s*\(\s*"[A-Z]+"\s*,\s*|(?:get|post|put|delete|patch|head|options)\s*\(\s*)"([^"]{1,300})"/g,
  },
  {
    id: 'doturl',
    re: /\.url\s*\(\s*"([^"]{1,300})"/g,
  },
  {
    id: 'literal',
    // 裸路径字面量：必须以 / 开头、≥2 段、不含空白与引号
    re: /"(\/[A-Za-z0-9_\-./{}$:]{3,300})"/g,
  },
];

/**
 * 抹掉注释（保留字符串里的 `//`）。
 *
 * 与 `scan-rules.js:stripComments` 的差别：这里**不保留行结构也没关系**，但要能算行号，
 * 所以注释内容替换成等长空格而不是删掉——删掉会把后续行号全推歪。
 * @param {string} text 原文
 * @param {boolean} hashComment `#` 是否算注释（Python / shell）
 * @returns {string} 等长文本，注释部分变成空格
 */
function blankComments(text, hashComment) {
  const out = text.split('');
  let i = 0;
  let quote = '';
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (quote) {
      if (c === '\\') { i += 2; continue; }
      if (c === quote) quote = '';
      i += 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; i += 1; continue; }
    if (c === '/' && next === '/') {
      while (i < n && text[i] !== '\n') { out[i] = ' '; i += 1; }
      continue;
    }
    if (c === '/' && next === '*') {
      out[i] = ' '; out[i + 1] = ' '; i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] !== '\n') out[i] = ' ';
        i += 1;
      }
      if (i < n) { out[i] = ' '; out[i + 1] = ' '; i += 2; }
      continue;
    }
    if (hashComment && c === '#') {
      while (i < n && text[i] !== '\n') { out[i] = ' '; i += 1; }
      continue;
    }
    i += 1;
  }
  return out.join('');
}

/**
 * 从一段注解参数里挑出路径字面量。
 * `@GetMapping("/x")` / `@RequestMapping(value = "/x", method = GET)` / `@PostMapping(path = "/x")`
 * @param {string} args 括号里的原文
 * @returns {string[]} 路径字面量（可能 0 个）
 */
function pathsInMappingArgs(args) {
  const found = [];
  const re = /"([^"]{1,300})"/g;
  let m;
  while ((m = re.exec(args)) !== null) {
    const v = m[1];
    // 注解里还有 `method = RequestMethod.GET`、`produces = "application/json"` 这类非路径字符串，
    // 用「以 / 开头」把它们挡掉（`@RequestMapping` 的路径一定以 / 开头）
    if (v.startsWith('/')) found.push(v);
  }
  return found;
}

/**
 * 规范化一条抽到的路径：去掉协议+域名、查询串/片段、尾斜杠，裁掉动态拼接的后半截。
 *
 * 绝对 URL 要**削成路径**（`https://h/api/user/1` → `/api/user/1`）：覆盖率比的是「哪个接口」，
 * 留着域名会让同一条接口因为环境不同算成两条（Python 用例里几乎全是绝对 URL，
 * 不削等于五类规则里废掉一类）。
 * @param {string} raw 原始字面量
 * @returns {{path: string, dynamic: boolean}} path 为空串表示这条不可用
 */
function normalizePath(raw) {
  let s = String(raw || '').trim();
  const origin = /^https?:\/\/[^/]+/i.exec(s);
  if (origin) s = s.slice(origin[0].length) || '/';
  if (!s.startsWith('/')) return { path: '', dynamic: false };
  const dynamic = /\$\{|\+\s*[A-Za-z_]|['"`]\s*\+/.test(s);
  // 拼接/占位符/查询串之后的部分都不是「接口原文」，截到第一个分界符
  s = s.split(/[?#]/)[0];
  s = s.replace(/\$\{[^}]*\}.*$/, '');
  s = s.replace(/['"`]\s*\+.*$/, '');
  s = s.replace(/\/{2,}/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return { path: s, dynamic };
}

/**
 * 抽一个文件里的接口路径。
 *
 * @param {string} text 文件内容（调用方已按上限截断）
 * @param {string} relPath 相对路径（只用来判扩展名与回填，不参与匹配）
 * @returns {{paths: Array<{path: string, line: number, rule: string, dynamic: boolean}>, reason?: string}}
 *   `paths` 非空时没有 `reason`；`paths` 为空时 `reason` 一定是 `REASONS` 里的值之一。
 */
function extractApiPaths(text, relPath) {
  const rel = String(relPath || '');
  if (!SRC_EXTS.test(rel)) return { paths: [], reason: REASONS.EXT };
  const raw = String(text || '');
  if (!raw.trim()) return { paths: [], reason: REASONS.NO_PATH };
  // 控制字符占比过高 = 不是文本（二进制/乱码），别硬扫
  const ctrl = (raw.match(/[\u0000-\u0008\u000E-\u001F]/g) || []).length;
  if (ctrl > raw.length * 0.02) return { paths: [], reason: REASONS.BAD_TEXT };

  const hashComment = /\.(?:py|pyw)$/i.test(rel);
  const code = blankComments(raw, hashComment);
  const lines = code.split('\n');
  const seen = new Set();
  const out = [];

  for (let i = 0; i < lines.length && out.length < MAX_PATHS_PER_FILE; i++) {
    const line = lines[i];
    if (!line || line.length > MAX_LINE_LEN) continue;
    for (const ex of EXTRACTORS) {
      ex.re.lastIndex = 0;
      let m;
      while ((m = ex.re.exec(line)) !== null) {
        const candidates = ex.id === 'spring' ? pathsInMappingArgs(m[1] || '') : [m[1]];
        for (const cand of candidates) {
          const norm = normalizePath(cand);
          if (!norm.path || norm.path.length < MIN_PATH_LEN) continue;
          // literal 兜底规则要求 ≥2 段：`/x` 这种几乎全是误报
          if (ex.id === 'literal' && norm.path.split('/').filter(Boolean).length < 2) continue;
          const key = `${norm.path}|${i}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ path: norm.path, line: i + 1, rule: ex.id, dynamic: norm.dynamic });
          if (out.length >= MAX_PATHS_PER_FILE) break;
        }
        if (out.length >= MAX_PATHS_PER_FILE) break;
      }
      if (out.length >= MAX_PATHS_PER_FILE) break;
    }
  }

  if (!out.length) return { paths: [], reason: REASONS.NO_PATH };
  return { paths: out };
}

/**
 * 汇总多文件的取数结果：去重（同 path 只留第一条，但记 `hits` 次数），并给出 skipped 清单。
 * @param {Array<{rel: string, text?: string, size?: number}>} files 待取数文件
 * @param {{maxBytes?: number}} [opts] maxBytes：单文件上限（超了记 TOO_LARGE，不读文本）
 * @returns {{paths: Array<{path: string, hits: number, files: string[]}>, skipped: Array<{file: string, reason: string}>, files: number}}
 */
function summarizeApiPaths(files, opts = {}) {
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : 1024 * 1024;
  const map = new Map();
  const skipped = [];
  let counted = 0;

  for (const f of Array.isArray(files) ? files : []) {
    const rel = String((f && f.rel) || '');
    if (!rel) continue;
    if (Number(f.size) > maxBytes) { skipped.push({ file: rel, reason: REASONS.TOO_LARGE }); continue; }
    const r = extractApiPaths(f.text, rel);
    if (!r.paths.length) { skipped.push({ file: rel, reason: r.reason || REASONS.NO_PATH }); continue; }
    counted += 1;
    for (const p of r.paths) {
      const cur = map.get(p.path);
      if (cur) {
        cur.hits += 1;
        if (!cur.files.includes(rel)) cur.files.push(rel);
      } else {
        map.set(p.path, { path: p.path, hits: 1, files: [rel] });
      }
    }
  }

  return {
    paths: [...map.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    skipped,
    files: counted,
  };
}

module.exports = {
  REASONS,
  SRC_EXTS,
  MAX_PATHS_PER_FILE,
  MIN_PATH_LEN,
  EXTRACTORS,
  blankComments,
  normalizePath,
  extractApiPaths,
  summarizeApiPaths,
};
