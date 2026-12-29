/** 声明文件：electron/perf-env.js（纯 Node，环境探测：JDK / JMeter / 版本 / 兼容性 / 数据目录） */

/** 测试可注入项（可选；不传时全部走真实环境） */
export interface PerfEnvIo {
  /** 环境变量（缺省 process.env）；给 where / cmd 子进程时与 process.env 合并（注入值优先） */
  env?: Record<string, string | undefined>;
  /** 覆盖 Java 常见目录扫描结果（单测确定性；缺省按 ProgramFiles / LOCALAPPDATA / 硬编码根目录扫描） */
  scanJavaHomes?: string[];
  /** 覆盖 JMeter 常见目录扫描的根目录（单测确定性；缺省按 ProgramFiles / LOCALAPPDATA / 硬编码根目录扫描） */
  jmeterScanRoots?: string[];
}

export interface JavaCandidate {
  home: string;
  source: 'settings' | 'env' | 'scan' | 'path';
  /** 失败原因（成功候选没有该字段） */
  error?: string;
  /** 成功候选的 java -version 首行（失败候选没有该字段） */
  version?: string;
}

/** detectJava 返回：candidates 含所有尝试过的候选（成功的那条也在内，带 version） */
export interface JavaProbe {
  ok: boolean;
  home: string;
  exe: string;
  /** java -version 输出的首个非空行（如 `java version "17.0.12" 2024-07-16 LTS`） */
  version: string;
  /** java -version 完整输出（stderr 优先，stdout 兜底） */
  versionText: string;
  source: 'settings' | 'env' | 'scan' | 'path' | '';
  envHome: string;
  envHomeOk: boolean;
  javaMajor: number;
  candidates: JavaCandidate[];
}

export interface JmeterCandidate {
  path: string;
  source: 'settings' | 'path' | 'scan';
  version: string;
  /** 版本探测失败/未解析到版本号时的原因（不阻断 ok） */
  error?: string;
}

export interface JmeterCompat {
  status: 'ok' | 'incompatible' | 'unknown';
  reason: string;
}

export interface JmeterProbe {
  ok: boolean;
  path: string;
  version: string;
  source: 'settings' | 'path' | 'scan' | '';
  error: string;
  candidates: JmeterCandidate[];
  java: JavaProbe;
  javaCompat?: JmeterCompat;
  dataDir?: string;
}

export function detectJava(settingsJavaHome?: string, io?: PerfEnvIo): Promise<JavaProbe>;
export function detectJmeter(
  opts?: { settingsJmeterPath?: string; settingsJavaHome?: string },
  io?: PerfEnvIo,
): Promise<JmeterProbe>;

/** banner 末行版本 token；解析失败返回 ''（不抛） */
export function parseJmeterVersion(text: string): string;
/** 从 `openjdk version "17.0.9"` / `java version "1.8.0_301"` 取主版本（1.8 → 8）；未知 0 */
export function parseJavaMajor(versionText: string): number;
/** JMeter 5.x 需 Java 8+；版本为空/解析失败/Java 未知 → unknown（只提示不阻断） */
export function jmeterCompat(jmeterVersion: string, javaMajor: number): JmeterCompat;

/**
 * 与 electron/main.js 的 resolveDataDir 同逻辑（不依赖 Electron）：
 * PM_DATA_DIR 绝对路径优先 → <userDataDir>/data-location.json 的 dir 且存在 → userDataDir。
 */
export function resolveDataDir(input: {
  env?: Record<string, string | undefined>;
  userDataDir: string;
  exists?: (p: string) => boolean;
  readFile?: (p: string) => string;
}): string;
