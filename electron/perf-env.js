'use strict';

/**
 * 环境探测（纯 Node，不依赖 Electron）。
 *
 * 职责：找可用的 JDK / JMeter、解析版本号与 Java 主版本、判断兼容性、解析数据目录。
 * 来源：electron/ipc-jmeter.js 里的 runCmd / detectFromPath / detectFromCommonDirs /
 *      tryJavaHome / javaHomeCandidates / detectJava（判定逻辑照搬，不改结论），
 *      以及 electron/main.js:100-113 的 resolveDataDir 同逻辑。
 * 依据：docs/契约-压力测试改造-v2.md §1.2（T1）。
 *
 * 判定要点：
 * - 每个 JDK 候选都真跑一次 `java -version`，退出码 0 才算可用（只看文件存在会误报）；
 * - Windows 上 .cmd/.bat 不能直接 execFile（EINVAL），统一走 `cmd.exe /c`；
 * - PATH 上的 java 可能是卸载后残留的 javapath 转发 shim，必须真跑一次；坏 shim 判不可用，
 *   where 列出多个时逐个验，选中第一个真能跑起来的；
 * - JMeter 设置路径给了但无效时 **不回退** PATH / 常见目录（AC-23）；
 * - 版本探测是尽力而为（timeout 8000 ms），失败只记在 candidate.error，不阻断「找到 JMeter」的结论。
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { validateJavaHome } = require('./jmeter-args');

const IS_WIN = process.platform === 'win32';
/** 单次探测（java -version / jmeter --version）的超时：与 ipc-jmeter 现有一致（8000 ms） */
const EXEC_TIMEOUT_MS = 8000;
const DETAILS_PROBE_FAIL = '执行 java -version 失败（可能已卸载/损坏）';
const PATH_JAVA_FAIL = 'PATH 上的 java 跑不起来（多为卸载后残留的 javapath shim）';

/**
 * 子进程环境：注入值覆盖同名键，其余沿用 process.env（SystemRoot / System32 等不能丢）。
 * @param {{ env?: Record<string, string | undefined> }} [io]
 */
function childEnv(io) {
  if (io && io.env) return Object.assign({}, process.env, io.env);
  return process.env;
}

/**
 * 统一执行入口：不抛，返回 { ok, stdout, stderr, error }。
 * @param {string} file
 * @param {string[]} args
 * @param {number} timeoutMs
 * @param {{ env?: Record<string, string | undefined> }} [io]
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string, error: string }>}
 */
function runCmd(file, args, timeoutMs, io) {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        { windowsHide: true, timeout: timeoutMs || EXEC_TIMEOUT_MS, env: childEnv(io), maxBuffer: 8 * 1024 * 1024 },
        (err, stdout, stderr) => {
          const out = String(stdout || '');
          const errOut = String(stderr || '');
          if (err) {
            resolve({ ok: false, stdout: out, stderr: errOut, error: String(err.message || err) });
            return;
          }
          resolve({ ok: true, stdout: out, stderr: errOut, error: '' });
        },
      );
    } catch (e) {
      resolve({ ok: false, stdout: '', stderr: '', error: String((e && e.message) || e) });
    }
  });
}

/** Windows 上 .cmd/.bat 必须走 cmd.exe /c（直接 execFile 会 EINVAL），假 JDK/JMeter 也是 .cmd/.bat */
function isCmdScript(exe) {
  return IS_WIN && /\.(cmd|bat)$/i.test(String(exe || ''));
}

function splitLines(text) {
  return String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function firstLine(text) {
  return splitLines(text)[0] || '';
}

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * 真跑一次 `java -version`。退出码 0 才算可用。
 * java -version 写 stderr（M0 实测），同时读 stdout 兜底（与 ipc-jmeter 现有 tryJavaHome 一致）。
 * @returns {Promise<{ ok: boolean, text: string }>}
 */
async function probeJavaExe(exe, io) {
  const isCmd = isCmdScript(exe);
  const file = isCmd ? 'cmd.exe' : exe;
  const args = isCmd ? ['/c', exe, '-version'] : ['-version'];
  const r = await runCmd(file, args, EXEC_TIMEOUT_MS, io);
  const text = r.stderr || r.stdout;
  return { ok: r.ok, text: String(text || '') };
}

/**
 * 试一个 JDK 目录（结构由 validateJavaHome 校验：bin/java.exe 或 bin/java.cmd）。
 * @returns {Promise<{ ok: boolean, home: string, exe: string, source: string, version?: string, versionText?: string, error?: string }>}
 */
async function tryJavaHome(home, source, io) {
  const check = validateJavaHome(home);
  if (!check.ok) {
    return { ok: false, home: String(home || ''), exe: '', source, error: /** @type {any} */ (check).error };
  }
  const ver = await probeJavaExe(check.exe, io);
  if (!ver.ok) {
    return { ok: false, home: check.home, exe: check.exe, source, error: DETAILS_PROBE_FAIL };
  }
  const versionText = ver.text;
  return {
    ok: true,
    home: check.home,
    exe: check.exe,
    source,
    version: firstLine(versionText),
    versionText,
  };
}

/**
 * 常见 JDK 安装位置的候选目录（取父目录下第一层，只认名字像 JDK 的目录，最多 12 个）。
 * io.scanJavaHomes 提供时直接用它（单测确定性：开发机装了真实 JDK 时也能构造缺 JDK 负例）。
 * @param {{ env?: Record<string, string | undefined>, scanJavaHomes?: string[] }} [io]
 * @returns {string[]}
 */
function javaHomeCandidates(io) {
  if (io && Array.isArray(io.scanJavaHomes)) return io.scanJavaHomes.slice(0, 12);
  const env = (io && io.env) || process.env;
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const roots = [];
  if (IS_WIN) {
    if (env.ProgramFiles) roots.push(path.join(String(env.ProgramFiles), 'Java'));
    if (env.ProgramFiles) roots.push(path.join(String(env.ProgramFiles), 'Eclipse Adoptium'));
    if (env.ProgramFiles) roots.push(path.join(String(env.ProgramFiles), 'Microsoft'));
    if (env.ProgramFiles) roots.push(path.join(String(env.ProgramFiles), 'Zulu'));
    if (env['ProgramFiles(x86)']) roots.push(path.join(String(env['ProgramFiles(x86)']), 'Java'));
    if (env.LOCALAPPDATA) roots.push(path.join(String(env.LOCALAPPDATA), 'Programs', 'Eclipse Adoptium'));
    roots.push('C:\\Java', 'D:\\Java', 'E:\\Java', 'D:\\', 'E:\\', 'G:\\');
  } else {
    roots.push('/usr/lib/jvm', '/Library/Java/JavaVirtualMachines', '/opt/java');
  }
  for (const root of roots) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      // 只认名字像 JDK 的目录：否则 D:\ 下几十个目录每个都要跑 java -version，探测会卡住
      if (/^(jdk|jre|java|zulu|openjdk)/i.test(e.name)) out.push(path.join(root, e.name));
    }
  }
  return out.slice(0, 12);
}

/** 候选 → JavaCandidate：成功带 version，失败带 error（candidates 含所有尝试过的候选） */
function candidateOf(t) {
  /** @type {any} */
  const c = { home: String(t.home || ''), source: t.source };
  if (t.ok) c.version = String(t.version || '');
  else c.error = String(t.error || '不可用');
  return c;
}

/**
 * 从 `openjdk version "17.0.9"…` / `java version "1.8.0_301"` 取主版本（1.8 → 8）；未知 0。
 * @param {string} versionText
 * @returns {number}
 */
function parseJavaMajor(versionText) {
  try {
    const s = versionText == null ? '' : String(versionText);
    if (!s.trim()) return 0;
    // 优先 `version "x.y..."`（java -version / openjdk -version 首行）
    let m = /\bversion\s+"?(\d+)(?:\.(\d+))?/i.exec(s);
    if (!m) m = /\bopenjdk\s+(\d+)(?:\.(\d+))?/i.exec(s);
    if (!m) m = /\bv?(\d+)\.(\d+)(?:\.\d+)?/.exec(s);
    if (!m) return 0;
    const first = Number(m[1]);
    if (!Number.isFinite(first) || first <= 0) return 0;
    if (first === 1) {
      const second = Number(m[2]);
      return Number.isFinite(second) && second > 0 ? second : 0;
    }
    return first;
  } catch {
    return 0;
  }
}

/**
 * 找可用的 Java：settings → JAVA_HOME 环境变量 → 常见目录（≤12）→ PATH。
 * 判定与 ipc-jmeter.js 现有 detectJava 一致：每个候选真跑 java -version，退出码 0 才算可用。
 * @param {string} [settingsJavaHome]
 * @param {{ env?: Record<string, string | undefined>, scanJavaHomes?: string[] }} [io]
 * @returns {Promise<{ ok: boolean, home: string, exe: string, version: string, versionText: string,
 *   source: 'settings' | 'env' | 'scan' | 'path' | '', envHome: string, envHomeOk: boolean,
 *   javaMajor: number, candidates: Array<{ home: string, source: string, error?: string, version?: string }> }>}
 */
async function detectJava(settingsJavaHome, io) {
  const env = (io && io.env) || process.env;
  const envHome = String(env.JAVA_HOME || '').trim();
  /** @type {any[]} */
  const tried = [];

  /** @type {Array<[string, 'settings' | 'env' | 'scan']>} */
  const ordered = [];
  const settingsHome = String(settingsJavaHome || '').trim();
  if (settingsHome) ordered.push([settingsHome, 'settings']);
  if (envHome) ordered.push([envHome, 'env']);
  for (const h of javaHomeCandidates(io)) ordered.push([h, 'scan']);

  const envHomeOk = () => (envHome ? tried.some((t) => t.source === 'env' && t.ok) : false);

  for (const [home, source] of ordered) {
    const r = await tryJavaHome(home, source, io);
    tried.push(r);
    if (r.ok) {
      const versionText = String(r.versionText || '');
      return {
        ok: true, home: r.home, exe: r.exe, version: r.version || '', versionText, source,
        envHome, envHomeOk: envHomeOk(),
        javaMajor: parseJavaMajor(versionText || r.version || ''),
        candidates: tried.map(candidateOf),
      };
    }
  }

  // 最后再试 PATH 上的 java（可能是 shim，也要真的跑一次；where 可能列出多个 → 逐个验）
  const found = await runCmd(IS_WIN ? 'where' : 'which', ['java'], EXEC_TIMEOUT_MS, io);
  const pathExes = splitLines(found.stdout).filter((p) => exists(p));
  for (const pathExe of pathExes) {
    const ver = await probeJavaExe(pathExe, io);
    const home = path.dirname(path.dirname(pathExe));
    if (ver.ok) {
      const versionText = ver.text;
      const version = firstLine(versionText);
      tried.push({ ok: true, home, exe: pathExe, source: 'path', version, versionText });
      return {
        ok: true, home, exe: pathExe, version, versionText, source: 'path',
        envHome, envHomeOk: envHomeOk(),
        javaMajor: parseJavaMajor(versionText || version || ''),
        candidates: tried.map(candidateOf),
      };
    }
    tried.push({ ok: false, home, exe: pathExe, source: 'path', error: PATH_JAVA_FAIL });
  }

  return {
    ok: false, home: '', exe: '', version: '', versionText: '', source: '',
    envHome, envHomeOk: false, javaMajor: 0,
    candidates: tried.map(candidateOf),
  };
}

/**
 * 解析 JMeter `--version` banner 里的版本号；解析失败返回 ''，不抛。
 * 规则（M0 结论）：版本号出现在 banner 末行（可能跟在 ASCII 末行末尾，也可能单独居中一行）。
 * 先找 ASCII 装饰行（含 ≥4 个 _ \ / | 字符）上的版本 token，再找独立的版本行，
 * 最后才回落到「最后一个非空行末尾的版本 token」。这样前面的 Java 版本 / javadoc 版本号不会干扰。
 * @param {string} text
 * @returns {string}
 */
function parseJmeterVersion(text) {
  try {
    const s = text == null ? '' : String(text);
    if (!s.trim()) return '';
    const lines = s.split(/\r?\n/);
    const tokens = (line) => String(line).match(/\b\d+\.\d+(?:\.\d+)?\b/g) || [];

    // 1) banner 的 ASCII 装饰行：行内最后一个版本 token 即 JMeter 版本
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !line.trim()) continue;
      const art = (line.match(/[_\\/|]/g) || []).length;
      if (art >= 4) {
        const ts = tokens(line);
        if (ts.length) return ts[ts.length - 1];
      }
    }
    // 2) 独立的版本行（允许行首尾空白 / v 前缀）
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !line.trim()) continue;
      const m = /^\s*v?(\d+\.\d+(?:\.\d+)?)\s*$/.exec(line);
      if (m) return m[1];
    }
    // 3) 回落：最后一个非空行末尾的版本 token（如 "Apache JMeter 5.4.3"）
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !line.trim()) continue;
      const m = /\b(\d+\.\d+(?:\.\d+)?)\s*$/.exec(line);
      return m ? m[1] : '';
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * JMeter / Java 兼容性：JMeter 5.x 需 Java 8+。
 * 版本为空 / 解析失败 / Java 主版本未知 → unknown（只提示不阻断，M0 第 49 行）。
 * @param {string} jmeterVersion
 * @param {number} javaMajor
 * @returns {{ status: 'ok' | 'incompatible' | 'unknown', reason: string }}
 */
function jmeterCompat(jmeterVersion, javaMajor) {
  const mv = jmeterVersion == null ? '' : String(jmeterVersion).trim();
  const m = /^(\d+)(?:\.(\d+))?/.exec(mv);
  if (!m) {
    return { status: 'unknown', reason: '未能识别 JMeter 版本，未做 Java 兼容性检查（不阻断）' };
  }
  const major = Number(m[1]);
  if (!Number.isFinite(major) || major < 5) {
    return { status: 'unknown', reason: `JMeter ${mv} 不在 5.x 兼容性判定范围内，未做检查（不阻断）` };
  }
  const jm = Number(javaMajor);
  if (!Number.isFinite(jm) || jm <= 0) {
    return { status: 'unknown', reason: `未能识别 Java 主版本，无法判断与 JMeter ${mv} 的兼容性（不阻断）` };
  }
  if (jm < 8) {
    return { status: 'incompatible', reason: `JMeter ${mv} 需要 Java 8 及以上，当前 Java ${jm} 不兼容` };
  }
  return { status: 'ok', reason: `JMeter ${mv} 需要 Java 8 及以上，当前 Java ${jm} 兼容` };
}

/** 从 PATH 里找 jmeter（where jmeter.bat / which jmeter），取第一个真实存在的 */
async function detectFromPath(io) {
  if (IS_WIN) {
    const out = await runCmd('where', ['jmeter.bat'], EXEC_TIMEOUT_MS, io);
    for (const p of splitLines(out.stdout)) {
      if (exists(p)) return p;
    }
    return '';
  }
  const out = await runCmd('which', ['jmeter'], EXEC_TIMEOUT_MS, io);
  for (const p of splitLines(out.stdout)) {
    if (exists(p)) return p;
  }
  return '';
}

/** JMeter 常见目录扫描的根目录；io.jmeterScanRoots 提供时直接用它（单测确定性） */
function jmeterScanRoots(io) {
  const env = (io && io.env) || process.env;
  if (io && Array.isArray(io.jmeterScanRoots)) return io.jmeterScanRoots.slice();
  /** @type {string[]} */
  const roots = [];
  if (IS_WIN) {
    if (env.ProgramFiles) roots.push(String(env.ProgramFiles));
    if (env['ProgramFiles(x86)']) roots.push(String(env['ProgramFiles(x86)']));
    if (env.LOCALAPPDATA) roots.push(path.join(String(env.LOCALAPPDATA), 'Programs'));
    roots.push('C:\\apache-jmeter', 'D:\\apache-jmeter', 'C:\\tools', 'D:\\tools');
  } else {
    roots.push('/usr/local', '/opt', '/usr/local/opt');
  }
  return roots;
}

/** 扫常见安装位置（apache-jmeter-* 的版本号不固定，所以只扫父目录） */
function detectFromCommonDirs(io) {
  /** @type {string[]} */
  const candidates = [];
  for (const root of jmeterScanRoots(io)) {
    let entries = [];
    try { entries = fs.readdirSync(root); } catch { continue; }
    for (const name of entries) {
      if (!/^apache-jmeter/i.test(String(name))) continue;
      const exe = IS_WIN
        ? path.join(root, String(name), 'bin', 'jmeter.bat')
        : path.join(root, String(name), 'bin', 'jmeter');
      if (exists(exe)) candidates.push(exe);
    }
  }
  return candidates;
}

/**
 * 尽力探 JMeter 版本（--version，timeout 8000 ms）。失败不阻断，返回 { version:'', error }。
 * @param {string} exe
 * @param {{ env?: Record<string, string | undefined> }} [io]
 * @returns {Promise<{ version: string, error: string }>}
 */
async function probeJmeterVersion(exe, io) {
  const isCmd = isCmdScript(exe);
  const file = isCmd ? 'cmd.exe' : exe;
  const args = isCmd ? ['/c', exe, '--version'] : ['--version'];
  const r = await runCmd(file, args, EXEC_TIMEOUT_MS, io);
  const text = r.stdout || r.stderr;
  if (!r.ok) return { version: '', error: '版本探测失败（--version 退出码非 0 或超时）' };
  const version = parseJmeterVersion(text);
  if (!version) return { version: '', error: '版本探测未解析到版本号（--version 输出无 banner）' };
  return { version, error: '' };
}

function jmeterCandidateOf(exePath, source, ver) {
  /** @type {any} */
  const c = { path: String(exePath || ''), source, version: String((ver && ver.version) || '') };
  if (ver && ver.error) c.error = String(ver.error);
  return c;
}

/**
 * 探测 JMeter：设置 → PATH → 常见目录（apache-jmeter-* 的 bin/jmeter.bat|jmeter）。
 * 设置给了但无效 → ok:false / source:'settings' / error:'路径不存在：…'，不回退（AC-23）。
 * 找到后尽力探版本（--version，失败不阻断）；内部调用 detectJava 填 java。
 * @param {{ settingsJmeterPath?: string, settingsJavaHome?: string }} [opts]
 * @param {{ env?: Record<string, string | undefined>, scanJavaHomes?: string[], jmeterScanRoots?: string[] }} [io]
 * @returns {Promise<{ ok: boolean, path: string, version: string, source: 'settings' | 'path' | 'scan' | '',
 *   error: string, candidates: Array<{ path: string, source: string, version: string, error?: string }>,
 *   java: any, javaCompat: { status: string, reason: string } }>}
 */
async function detectJmeter(opts, io) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const settingsPath = String(o.settingsJmeterPath || '').trim();
  const java = await detectJava(o.settingsJavaHome, io);

  const build = (base) => {
    const version = String(base.version || '');
    return {
      ok: !!base.ok,
      path: String(base.path || ''),
      version,
      source: base.source || '',
      error: String(base.error || ''),
      candidates: base.candidates || [],
      java,
      javaCompat: jmeterCompat(version, java && java.javaMajor),
    };
  };

  if (settingsPath) {
    let errMsg = '';
    if (!exists(settingsPath)) errMsg = `路径不存在：${settingsPath}`;
    else if (!isFile(settingsPath)) errMsg = `JMeter 路径不是文件：${settingsPath}`;
    if (errMsg) {
      return build({
        ok: false, path: '', version: '', source: 'settings', error: errMsg,
        candidates: [{ path: settingsPath, source: 'settings', version: '', error: errMsg }],
      });
    }
    const ver = await probeJmeterVersion(settingsPath, io);
    return build({
      ok: true, path: settingsPath, version: ver.version, source: 'settings', error: '',
      candidates: [jmeterCandidateOf(settingsPath, 'settings', ver)],
    });
  }

  const fromPath = await detectFromPath(io);
  if (fromPath) {
    const ver = await probeJmeterVersion(fromPath, io);
    return build({
      ok: true, path: fromPath, version: ver.version, source: 'path', error: '',
      candidates: [jmeterCandidateOf(fromPath, 'path', ver)],
    });
  }

  const scanned = detectFromCommonDirs(io);
  if (scanned.length) {
    /** @type {any[]} */
    const candidates = [];
    for (const exe of scanned) {
      const ver = await probeJmeterVersion(exe, io);
      candidates.push(jmeterCandidateOf(exe, 'scan', ver));
    }
    const first = candidates[0];
    return build({
      ok: true, path: first.path, version: first.version, source: 'scan', error: '', candidates,
    });
  }

  return build({
    ok: false, path: '', version: '', source: '', candidates: [],
    error: '未找到 JMeter（PATH 与常见目录均未发现）',
  });
}

/**
 * 解析数据目录（与 electron/main.js:100-113 resolveDataDir 同逻辑，不依赖 Electron）：
 *   PM_DATA_DIR（绝对路径优先）→ <userDataDir>/data-location.json 的 dir 且存在 → userDataDir。
 * 依赖可注入，便于单测与 parity 对拍。
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   userDataDir: string,
 *   exists?: (p: string) => boolean,
 *   readFile?: (p: string) => string,
 * }} input
 * @returns {string}
 */
function resolveDataDir(input) {
  const i = input && typeof input === 'object' ? input : /** @type {any} */ ({});
  const env = i.env || process.env;
  const userDataDir = String(i.userDataDir || '');
  const existsFn = typeof i.exists === 'function' ? i.exists : (p) => fs.existsSync(p);
  const readFileFn = typeof i.readFile === 'function' ? i.readFile : (p) => fs.readFileSync(p, 'utf8');
  const override = env && env.PM_DATA_DIR;
  if (override && path.isAbsolute(String(override))) return String(override);
  try {
    const loc = path.join(userDataDir, 'data-location.json');
    if (existsFn(loc)) {
      const j = JSON.parse(readFileFn(loc));
      if (j && j.dir && existsFn(j.dir)) return j.dir;
    }
  } catch { /* 指针文件坏了 / 目录被删了就回默认 */ }
  return userDataDir;
}

module.exports = {
  detectJava,
  detectJmeter,
  parseJmeterVersion,
  parseJavaMajor,
  jmeterCompat,
  resolveDataDir,
};
