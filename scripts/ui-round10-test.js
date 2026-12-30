/**
 * ui-round10-test.js —— JMeter 压力测试页的端到端回归。
 *
 * 为什么用「假 JMeter」：CI 和大多数开发机没有装 JMeter + JDK，
 * 但我们要验证的是「参数拼装 → 子进程 → 流式日志 → 结果解析 → 文件落盘」这条链路。
 * 所以造一个 .cmd → node 的假 jmeter：它按真实 JMeter 的约定写 jtl、建报告、打印 summary。
 *
 * 覆盖：
 *   1) 页面能进、四块面板在；
 *   2) run → 控制台行流式出现在界面上（含回显的命令行）；
 *   3) 退出后解析出统计（样本/错误率/响应时间），jtl 与 HTML 报告真的落盘；
 *   4) 新落盘布局：<outDir>/<scriptKey>/<seq>/ 下 result.jtl / jmeter.log / jmeter-engine.log /
 *      report/index.html / run.json，同 outRoot 连跑序号 001/002/003（AC-07，F-QA-02）；
 *   5) stop：长时间任务能被杀掉并回报结束（run.json 记 interrupted）。
 */
const { spawn, spawnSync } = require('child_process');
const { pickExe } = require('./pick-exe');
const { scriptKeyOf } = require('../electron/perf-store.js');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const APP_DIR = path.join(ROOT, 'release', 'win-unpacked');
const PACKED = pickExe(APP_DIR);
const usePacked = fs.existsSync(PACKED) && process.env.USE_PACKED === '1';
const EXE = usePacked ? PACKED : path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
// 端口不能写死（2026-12-10 踩到）：上一轮被杀的 Electron 会把监听 socket 留给仍活着的子进程，
// 进程表里查不到、端口却一直 LISTEN。写死 9811 时新实例绑不上 devtools，
// 而测试连上去只会被内核接受、永远等不到 HTTP 响应 —— 不发版直接挂 40 分钟。
// 改成「从 9811 起找一个真能 bind 的端口」，同一台机器可以并跑多轮。
const PORT_BASE = Number(process.env.PM_R10_PORT || 9812);
/**
 * 端口是否已被占用。
 * ⚠️ 不能用「能不能 bind」来判断（2026-12-10 实测）：Windows 上 Node 默认带 SO_REUSEADDR，
 * 对一个仍被别的 socket 监听的端口 bind 依然会成功，于是 9811 明明被幽灵监听占着却被判成「空闲」。
 * 反过来做主动连接探测：连得上就说明有人在听（哪怕是死进程留下的 socket），直接跳过。
 */
const portBusy = (port) => new Promise((resolve) => {
  const sock = net.connect({ host: '127.0.0.1', port });
  const done = (busy) => { try { sock.destroy(); } catch { /* 忽略 */ } resolve(busy); };
  sock.setTimeout(400);
  sock.once('connect', () => done(true));
  sock.once('timeout', () => done(true));          // 连上不吭声也算占用（幽灵 socket 就是这种）
  sock.once('error', () => done(false));           // ECONNREFUSED → 真空闲
});
/** 从 start 起找第一个没人监听的端口 */
const pickPort = async (start) => {
  for (let port = start; port < start + 40; port++) {
    if (!(await portBusy(port))) return port;
  }
  throw new Error(`找不到空闲调试端口（从 ${start} 起试了 40 个）`);
};
const PW = 'Round10#2026';
/** 单条 CDP 命令的超时：超过就抛错，绝不让脚本无声挂住 */
const CDP_TIMEOUT = Number(process.env.PM_R10_CDP_TIMEOUT || 20000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { pass++; console.log(`✓ ${name}${extra ? `  → ${extra}` : ''}`); }
  else { fail++; console.log(`✗ ${name}${extra ? `  → ${extra}` : ''}`); }
};

/** 造假 JMeter：.cmd 转调 node，node 里按 JMeter 的约定做事 */
function makeFakeJmeter(dir) {
const js = path.join(dir, 'fake-jmeter.js');
  const cmd = path.join(dir, 'fake-jmeter.cmd');
  fs.writeFileSync(js, `
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { process.stdout.write('Apache JMeter\\n   5.4.3\\n'); process.exit(0); }
const get = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : ''; };
const jtl = get('-l');
const reportDir = get('-o');
const engineLog = get('-j');
const threads = (argv.find(a => a.startsWith('-Jthreads=')) || '').split('=')[1] || '';
const loops = (argv.find(a => a.startsWith('-Jloops=')) || '').split('=')[1] || '';

const log = (s) => process.stdout.write(s + '\\n');
log('Creating summariser <summary(200 in 00:00:06 = 33.3/s Avg: 120 Min: 90 Max: 300 Err: 2 (1.00%))>' + '');
log('Created the tree successfully using ' + get('-t'));
log('Starting standalone test @ ' + new Date().toISOString());
if (threads) log('Overriding threads=' + threads);
if (loops) log('Overriding loops=' + loops);

const header = 'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect';
const rows = [
  '1000,100,登录,200,OK,TG 1-1,text,true,,,1,0,1,1,http://h/login,95,0,3',
  '1100,120,登录,200,OK,TG 1-1,text,true,,,1,0,1,1,http://h/login,115,0,3',
  '1200,300,查询,500,ERR,TG 1-1,text,false,,,1,0,1,1,http://h/list,295,0,3',
  '1300,90,查询,200,OK,TG 1-1,text,true,,,1,0,1,1,http://h/list,85,0,3',
  '1400,110,查询,200,OK,TG 1-1,text,true,,,1,0,1,1,http://h/list,105,0,3',
];
if (jtl) { fs.mkdirSync(path.dirname(jtl), { recursive: true }); fs.writeFileSync(jtl, [header, ...rows].join('\\n') + '\\n'); }
if (reportDir) {
  fs.mkdirSync(path.join(reportDir, 'content'), { recursive: true });
  fs.writeFileSync(path.join(reportDir, 'index.html'), '<html><body>fake report</body></html>');
}
if (engineLog) { fs.mkdirSync(path.dirname(engineLog), { recursive: true }); fs.writeFileSync(engineLog, 'fake-engine-log\\n'); }
log('summary =      5 in 00:00:00 =   20.0/s Avg:   144 Min:    90 Max:   300 Err: 1 (20.00%)');
// 中文 Windows 上 cmd 输出是 GBK：这一行按 GBK 编码「请按任意键继续. . .」\nprocess.stdout.write(Buffer.from([0xC7,0xEB,0xB0,0xB4,0xC8,0xCE,0xD2,0xE2,0xBC,0xFC,0xBC,0xCC,0xD0,0xF8,0x2E,0x20,0x2E,0x20,0x2E]));\nprocess.stdout.write("\\n");\nlog('... end of run');
process.exit(0);
`, 'utf8');
  fs.writeFileSync(cmd, `@echo off\r\nnode "%~dp0fake-jmeter.js" %*\r\n`, 'utf8');

  const jmx = path.join(dir, 'fake-plan.jmx');
  fs.writeFileSync(jmx, '<?xml version="1.0" encoding="UTF-8"?><jmeterTestPlan version="1.2"/>', 'utf8');
  return { exe: cmd, jmx, outDir: dir };
}

/**
 * 2026-12-29 M2-F / F-QA-06：≥30 样本人造 jtl 的假 JMeter（40 行样本、2 行失败 code 500 → errorPct 5%）。
 * 用途：两次可比运行（同脚本同参数、样本 ≥ minSamples=30）才能算出 comparable===true 的对比快照 →
 * 结论横幅 / 逐指标表 / 导出。与 makeFakeJmeter（5 样本，锁 r10 既有统计断言 `^5|`）分开，互不影响。
 */
function makeFakeJmeter40(dir) {
  const js = path.join(dir, 'fake40-jmeter.js');
  const cmd = path.join(dir, 'fake40-jmeter.cmd');
  fs.writeFileSync(js, `
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { process.stdout.write('Apache JMeter\\n   5.4.3\\n'); process.exit(0); }
const get = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : ''; };
const jtl = get('-l');
const log = (s) => process.stdout.write(s + '\\n');
log('Starting standalone test @ ' + new Date().toISOString());
const header = 'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect';
const rows = [];
for (let i = 0; i < 40; i++) {
  const ts = 1000 + i * 10;
  const elapsed = 100 + (i % 4) * 10;
  const failed = i === 7 || i === 23;
  rows.push([ts, elapsed, i % 2 === 0 ? 'API-0' : 'API-1', failed ? '500' : '200', failed ? 'ERR' : 'OK',
    'TG 1-1', 'text', failed ? 'false' : 'true', '', '', '1', '0', '1', '1', 'http://h/api', elapsed - 5, '0', '3'].join(','));
}
if (jtl) { fs.mkdirSync(path.dirname(jtl), { recursive: true }); fs.writeFileSync(jtl, [header, ...rows].join('\\n') + '\\n'); }
log('summary =     40 in 00:00:01 =   40.0/s Avg:   115 Min:    95 Max:   135 Err: 2 (5.00%)');
log('... end of run');
process.exit(0);
`, 'utf8');
  fs.writeFileSync(cmd, `@echo off\r\nnode "%~dp0fake40-jmeter.js" %*\r\n`, 'utf8');
  return cmd;
}

/**
 * 2026-12-29 M3-E：刷屏假 JMeter（30,000 行 FLOOD-xxxxxx 到 stdout）+ 5 样本 jtl → success。
 * 用途：AC-51 的 DOM 级断言——主进程 batcher 每 150ms 窗最多 200 行 → IPC omitted > 0 →
 * PerfTest `.perf-console-hint` 显示「最近 N 行 · 已省略 M 行」，界面 `.perf-line` ≤ 4000。
 */
function makeFakeFloodJmeter(dir) {
  const js = path.join(dir, 'flood-jmeter.js');
  const cmd = path.join(dir, 'flood-jmeter.cmd');
  fs.writeFileSync(js, [
    "'use strict';",
    "const fs = require('fs');",
    "const path = require('path');",
    "const argv = process.argv.slice(2);",
    "const get = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : ''; };",
    "const jtl = get('-l');",
    "const header = 'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect';",
    "const rows = [",
    "  '1000,100,登录,200,OK,TG 1-1,text,true,,,1,0,1,1,http://h/login,95,0,3',",
    "  '1100,120,登录,200,OK,TG 1-1,text,true,,,1,0,1,1,http://h/login,115,0,3',",
    "  '1200,300,查询,500,ERR,TG 1-1,text,false,,,1,0,1,1,http://h/list,295,0,3',",
    "  '1300,90,查询,200,OK,TG 1-1,text,true,,,1,0,1,1,http://h/list,85,0,3',",
    "  '1400,110,查询,200,OK,TG 1-1,text,true,,,1,0,1,1,http://h/list,105,0,3',",
    "];",
    "if (jtl) { fs.mkdirSync(path.dirname(jtl), { recursive: true }); fs.writeFileSync(jtl, [header, ...rows].join('\\n') + '\\n'); }",
    "process.stdout.write('summary =      5 in 00:00:00 =   20.0/s Avg:   144 Min:    90 Max:   300 Err: 1 (20.00%)' + '\\n');",
    "const TOTAL = 30000;",
    "let buf = [];",
    "for (let i = 1; i <= TOTAL; i++) {",
    "  buf.push('FLOOD-' + String(i).padStart(6, '0'));",
    "  if (buf.length >= 2000) { process.stdout.write(buf.join('\\n') + '\\n'); buf = []; }",
    "}",
    "if (buf.length) process.stdout.write(buf.join('\\n') + '\\n');",
    "process.stdout.write('... end of run' + '\\n');",
    "process.exit(0);",
  ].join('\n'), 'utf8');
  fs.writeFileSync(cmd, '@echo off\r\nnode "%~dp0flood-jmeter.js" %*\r\n', 'utf8');
  return cmd;
}

/**
 * 2026-12-29 M3-E：超大 jtl 假 JMeter —— 写表头后 ftruncate 成 256MB+ 的稀疏文件（逻辑大小超限、不实占盘）。
 * 用途：AC-52 的 UI 级断言——runner aggregateJtlFile 走 bytes 闸门 → run.json metrics={omitted:true,omittedReason:'bytes'}
 * → ResultPanel `.dev-banner.is-warn` 出现「指标未解析（超限）：请改用 HTML 报告（…）」。
 */
function makeFakeBigJtlJmeter(dir) {
  const js = path.join(dir, 'bigjtl-jmeter.js');
  const cmd = path.join(dir, 'bigjtl-jmeter.cmd');
  fs.writeFileSync(js, [
    "'use strict';",
    "const fs = require('fs');",
    "const path = require('path');",
    "const argv = process.argv.slice(2);",
    "const get = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : ''; };",
    "const jtl = get('-l');",
    "const log = (s) => process.stdout.write(s + '\\n');",
    "log('Starting standalone test @ ' + new Date().toISOString());",
    "log('summary =      5 in 00:00:00 =   20.0/s Avg:   144 Min:    90 Max:   300 Err: 1 (20.00%)');",
    "if (jtl) {",
    "  fs.mkdirSync(path.dirname(jtl), { recursive: true });",
    "  const fd = fs.openSync(jtl, 'w');",
    "  fs.writeSync(fd, 'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect' + '\\n');",
    "  fs.ftruncateSync(fd, 256 * 1024 * 1024 + 4096);",
    "  fs.closeSync(fd);",
    "}",
    "log('... end of run');",
    "process.exit(0);",
  ].join('\n'), 'utf8');
  fs.writeFileSync(cmd, '@echo off\r\nnode "%~dp0bigjtl-jmeter.js" %*\r\n', 'utf8');
  return cmd;
}
/** 造一个「跑很久」的假 JMeter，用来验证 stop 能杀掉 */
/** 假 JDK：bin\\java.cmd 能跑 `-version` 并返回 0（回归机不一定装了 JDK） */
function makeFakeJdk(dir) {
  const home = path.join(dir, 'fake-jdk');
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'bin', 'java.cmd'),
    [
      '@echo off',
      'echo openjdk version "17.0.9" 2023-10-17',
      'exit /b 0',
    ].join('\r\n') + '\r\n',
    'utf8',
  );
  return home;
}
function makeSlowJmeter(dir) {
  const js = path.join(dir, 'slow-jmeter.js');
  const cmd = path.join(dir, 'slow-jmeter.cmd');
  fs.writeFileSync(js, `
if (process.argv.includes('--version')) { process.stdout.write('Apache JMeter\\n   5.4.3\\n'); process.exit(0); }
process.stdout.write('starting slow run\\n');
setInterval(() => process.stdout.write('still running...\\n'), 400);
setTimeout(() => { process.stdout.write('done\\n'); process.exit(0); }, 30000);
`, 'utf8');
  fs.writeFileSync(cmd, `@echo off\r\nnode "%~dp0slow-jmeter.js" %*\r\n`, 'utf8');
  return cmd;
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-r10-'));
  const fake = makeFakeJmeter(tmp);
  const fake40 = makeFakeJmeter40(tmp);
  const fakeJdk = makeFakeJdk(tmp);
  const slowExe = makeSlowJmeter(tmp);
  const floodExe = makeFakeFloodJmeter(tmp);
  const bigExe = makeFakeBigJtlJmeter(tmp);
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-r10-ud-'));
  const env = { ...process.env, PM_USE_DIST: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const cwd = usePacked ? APP_DIR : ROOT;
  const args = usePacked ? [] : ['.'];
  const PORT = await pickPort(PORT_BASE);
  if (PORT !== PORT_BASE) console.log(`  （端口 ${PORT_BASE} 被占用，改用 ${PORT}）`);
  const app = spawn(EXE, [...args, '--no-sandbox', `--remote-debugging-port=${PORT}`, `--user-data-dir=${ud}`], {
    env, cwd, windowsHide: true,
  });
  // 必须读走 stdout/stderr：一是不读会把管道写满让子进程卡住，
  // 二是「devtools 端口绑不上」这类失败只在 stderr 里说（Cannot start http server for devtools），
  // 不收集就只剩一句「应用未启动」，查不出是端口问题还是应用崩了。
  let appErr = '';
  const keepErr = (d) => { appErr = (appErr + d.toString()).slice(-4000); };
  if (app.stdout) app.stdout.on('data', keepErr);
  if (app.stderr) app.stderr.on('data', keepErr);
  // 任何异常退出都要把应用带走，且要连**进程树**一起杀：Electron 的 GPU/utility 子进程会继承主进程的
  // devtools 监听 socket，只 kill 主进程时子进程可能比它活得久，socket 就被带走了。
  // ⚠️ 即使这样，本机实测仍会偶发「进程全没了、端口连得上但没人应答」的残留（句柄被别处继承，
  //    进程表里查不到）。所以端口选择**不能**依赖「杀干净」，必须靠 pickPort 的 connect 探测跳过。
  const killApp = () => {
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      }
    } catch { /* 进程已退出 */ }
    try { app.kill(); } catch { /* 已退出 */ }
  };
  process.on('exit', killApp);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { killApp(); process.exit(1); });

  let target = null;
  for (let i = 0; i < 60; i++) {
    try {
      // 必须有超时：端口被死进程的 socket 占着时，内核会接受连接但永远不回 HTTP，没有超时就是无限挂起
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(2000) });
      const list = await res.json();
      target = list.find((t) => t.type === 'page' && !String(t.url || '').startsWith('devtools://'));
      if (target) break;
    } catch { /* 等待 */ }
    await sleep(400);
  }
  if (!target) {
    console.log(`FAIL 应用未启动（调试端口 ${PORT} 拿不到页面）`);
    const tail = appErr.trim().split('\n').filter((l) => l.trim()).slice(-6).join('\n    ');
    if (tail) console.log('  应用输出：\n    ' + tail);
    killApp();
    process.exit(1);
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  // 每条命令都带超时：页面卡住 / 主进程忙时给明确报错，而不是让整轮回归无声挂住
  const send = (method, params = {}, timeout = CDP_TIMEOUT) => new Promise((res, rej) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      rej(new Error(`CDP 超时（${timeout}ms）：${method}`));
    }, timeout);
    pending.set(id, (r) => { clearTimeout(timer); res(r); });
    ws.send(JSON.stringify({ id, method, params }));
  });
  ws.onmessage = (evt) => {
    const msg = JSON.parse(evt.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg.result); pending.delete(msg.id); }
  };
  await new Promise((r) => { ws.onopen = r; });
  await send('Runtime.enable');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(1800);

  const ev = async (expr) => {
    // 页面里的 jmeterRun 等 IPC 可能等子进程，给更宽的预算，但仍然是有限的
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, CDP_TIMEOUT * 3);
    if (r.exceptionDetails) console.log('EX', String(r.exceptionDetails.exception?.description || '').slice(0, 200));
    return r.result?.value;
  };
  const SETVAL = `(el, v) => {
    const isSel = el.tagName === 'SELECT';
    const isArea = el.tagName === 'TEXTAREA';
    const p = isSel ? HTMLSelectElement.prototype : isArea ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const d = Object.getOwnPropertyDescriptor(p, 'value').set;
    d.call(el, v);
    el.dispatchEvent(new Event(isSel ? 'change' : 'input', { bubbles: true }));
  }`;
  const setVal = async (sel, v) => ev(`(() => {
    const s = ${SETVAL};
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return false;
    s(el, ${JSON.stringify(v)});
    return true;
  })()`);
  const navTo = async (label0) => {
    // 菜单改名兼容：旧名 → 新名
    const label = label0 === '禅道' ? '缺陷管理' : label0;
    // 目标页可能已经挂着 .pg（旧页面），必须等「标题变化」才算切页完成，
    // 否则会在旧页面 DOM 上断言（曾导致容器列表读到空数据）
    const titleNow = () => ev(`(() => { const t = document.querySelector('.pg-title'); return t ? t.textContent.trim() : ''; })()`);
    const before = await titleNow();
    await ev(`(() => { const n = [...document.querySelectorAll('.nav-item')].find(x => x.textContent.includes(${JSON.stringify(label)})); if (n) n.click(); return !!n; })()`);
    for (let i = 0; i < 40; i++) {
      const now = await titleNow();
      if (now && now !== before) break;
      await sleep(100);
    }
    await sleep(500);
    // 页面是懒加载 chunk，等真正渲染出来再断言
    for (let i = 0; i < 40; i++) {
      const ready = await ev(`(() => !document.querySelector('.page-loading') && !!document.querySelector('.pg'))()`);
      if (ready) break;
      await sleep(100);
    }
    await sleep(400);
  };
  /** 轮询直到条件为真（带超时；返回真值或 null） */
  const waitUntil = async (fn, timeout = 10000, interval = 250) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try { const v = await fn(); if (v) return v; } catch { /* retry */ }
      await sleep(interval);
    }
    return null;
  };
  /**
   * M2-F：运行记录按当前选中的 jmxPath + outDir 归组（perf:runs 需要这两个入参）。
   * r10 的运行是直接调 window.electronAPI.jmeterRun（不经过左侧表单），所以断言记录页签前先把
   * jmxPath/outDir 写进设置，并离开-回到压测页让默认值回填到页面状态（等价于用户选了一次脚本/目录）。
   */
  const remountPerfPage = async (jmx, out) => {
    await ev(`window.electronAPI.jmeterRemember({ jmxPath: ${JSON.stringify(jmx)}, outDir: ${JSON.stringify(out)} })`);
    await navTo('工具箱');
    await navTo('压力测试');
    const ready = await waitUntil(async () => await ev(`(() => {
      const a = document.querySelector('input[aria-label="JMX 文件路径"]');
      const b = document.querySelector('input[aria-label="输出目录"]');
      return !!a && !!b && a.value === ${JSON.stringify(jmx)} && b.value === ${JSON.stringify(out)};
    })()`), 10000);
    await sleep(300);
    return ready === true;
  };
  const clickRightTab = async (label) => ev(`(() => {
    const b = [...document.querySelectorAll('.perf-main .tabs .tab2')].find(x => (x.textContent || '').trim() === ${JSON.stringify(label)});
    if (!b) return false;
    b.click();
    return true;
  })()`);

  // 首次启动：设置主密码
  await ev(`(() => { const s = ${SETVAL}; const ins = [...document.querySelectorAll('input')]; s(ins[0], ${JSON.stringify(PW)}); if (ins[1]) s(ins[1], ${JSON.stringify(PW)}); return 1; })()`);
  await sleep(300);
  await ev(`(() => { const b = [...document.querySelectorAll('button')].find(x => /创建|下一步|开始/.test(x.textContent)); if (b) b.click(); return true; })()`);
  await sleep(1200);
  for (let i = 0; i < 30; i++) {
    if (await ev(`(() => !!document.querySelector('.nav-item'))()`)) break;
    await sleep(300);
  }

  /* ================= 1. 页面结构 ================= */
  await navTo('压力测试');
  const title = await ev(`(() => { const t = document.querySelector('.pg-title'); return t ? t.textContent.trim() : ''; })()`);
  const panels = await ev(`[...document.querySelectorAll('.pnl-title')].map(x => x.textContent.trim())`);
  check('压力测试：页面能打开', /压力/.test(String(title)), String(title));

  // 1.7.4 的 bug：.pg 纵向 flex 把面板压到比内容还矮，内容被 overflow:hidden 裁掉。
  // 这条断言专门盯「面板高度 ≥ 内容高度」，防止再犯。
  const layout = await ev(`(() => {
    const H = (el) => el ? Math.round(el.getBoundingClientRect().height) : -1;
    const wrap = document.querySelector(".perf-page");
    const clipped = [...document.querySelectorAll(".perf-page .pnl")].filter(p => {
      const b = p.querySelector(".pnl-body");
      return b && b.scrollHeight > H(b) + 1;
    }).length;
    return {
      wrapper: !!wrap,
      clipped,
      inputs: document.querySelectorAll(".perf-form input").length,
      modeItems: document.querySelectorAll(".perf-mode-item").length,
      headButtons: [...document.querySelectorAll(".pg-head button")].map(b => b.textContent.trim()).join("|"),
      scrollable: wrap ? wrap.scrollHeight > wrap.clientHeight : false,
      threadsVisible: (() => { const el = [...document.querySelectorAll(".perf-form input")].find(i => i.placeholder === "如 50"); return el ? H(el) > 0 : false; })(),
    };
  })()`);
  check('压力测试：面板没有被裁切（高度 ≥ 内容）', !!layout && layout.clipped === 0, `clipped=${layout && layout.clipped}`);
  check('压力测试：运行配置控件齐全（≥7 输入 / 2 个输出模式 / 线程数可见）',
    !!layout && layout.inputs >= 7 && layout.modeItems === 2 && layout.threadsVisible === true,
    layout && JSON.stringify([layout.inputs, layout.modeItems, layout.threadsVisible]));
  check('压力测试：头部有「重新探测 + 开始运行」',
    !!layout && /探测/.test(String(layout.headButtons)) && /开始运行/.test(String(layout.headButtons)),
    layout && layout.headButtons);
  check('压力测试：内容区可滚动（不是把面板压扁）', !!layout && layout.scrollable === true);
  // 1.28.0 改成两栏：左边环境/脚本库/运行配置，右边实时控制台 + 运行历史
  const consoleTitle = await ev(`document.querySelector('.perf-console-head .pnl-title')?.textContent.trim() || ''`);
  check('压力测试：两栏布局 + 四块面板都在',
    Array.isArray(panels) && panels.some(p => /环境/.test(p)) && panels.some(p => /运行配置/.test(p)) && panels.some(p => /脚本库/.test(p))
      && consoleTitle === '实时控制台',
    JSON.stringify({ panels, consoleTitle }));

  /* ================= 2. 运行 + 流式日志 ================= */
  const runRes = await ev(`(async () => {
    return await window.electronAPI.jmeterRun({
      jmeterPath: ${JSON.stringify(fake.exe)},
      javaHome: ${JSON.stringify(fakeJdk)},
      jmxPath: ${JSON.stringify(fake.jmx)},
      mode: 'report',
      outDir: ${JSON.stringify(fake.outDir)},
      threads: 50,
      loops: 10,
    });
  })()`);
  check('压力测试：run 接口返回成功', !!runRes && runRes.success === true, runRes && (runRes.error || ''));
  const scriptKey = scriptKeyOf(path.resolve(fake.jmx));
  const run1DirExpected = path.join(fake.outDir, scriptKey, '001');
  check('压力测试：run 返回新布局字段（seq/runDir/runJsonPath，指向 <outDir>/<key>/001）',
    !!runRes && runRes.success === true && !!runRes.data && runRes.data.seq === 1
      && path.resolve(runRes.data.runDir) === path.resolve(run1DirExpected)
      && path.resolve(runRes.data.runJsonPath) === path.resolve(path.join(run1DirExpected, 'run.json'))
      && path.resolve(runRes.data.jtlPath) === path.resolve(path.join(run1DirExpected, 'result.jtl'))
      && path.resolve(runRes.data.reportDir) === path.resolve(path.join(run1DirExpected, 'report')),
    runRes && runRes.data && JSON.stringify({ seq: runRes.data.seq, runDir: runRes.data.runDir }));

  // 等 done（页面的监听器负责渲染，这里同时读 DOM 与 IPC 结果）
  let done = null;
  for (let i = 0; i < 60; i++) {
    const st = await ev(`window.electronAPI.jmeterStatus().then(x => JSON.stringify(x))`);
    if (!st || JSON.parse(st).data === null) {
      done = await ev(`(() => { const el = document.querySelector('.perf-stats'); return el ? el.textContent.replace(/\\s+/g, ' ').trim() : ''; })()`);
      if (done) break;
    }
    await sleep(300);
  }

  const logLines = await ev(`[...document.querySelectorAll('.perf-line')].map(x => x.textContent).join('\\n')`);
  check('压力测试：命令回显了（能看到实际执行的参数）', /-Jthreads=50/.test(String(logLines)) && /-e/.test(String(logLines)), String(logLines).slice(0, 80));
  check('压力测试：JMeter 输出流式显示在界面上', /Starting standalone test/.test(String(logLines)), String(logLines).slice(0, 60));
  check('压力测试：GBK 输出被正确解码（不再是乱码）',
    /请按任意键继续/.test(String(logLines)) && !/맜|\uFFFD/.test(String(logLines)),
    String(logLines).slice(-40).replace(/\n/g, ' '));
  check('压力测试：日志里说明了使用的 JAVA_HOME', /\[env\] JAVA_HOME=/.test(String(logLines)),
    (String(logLines).match(/\[env\][^\n]*/) || [''])[0]);
  check('压力测试：结果区出现统计', /样本数/.test(String(done)) && /错误率|TPS/.test(String(done)), String(done).slice(0, 120));

  const stats = await ev(`(() => {
    const nums = [...document.querySelectorAll('.perf-stat b')].map(x => x.textContent.trim());
    return nums.join('|');
  })()`);
  check('压力测试：统计值解析正确（样本 5、错误 1）', /^5\|/.test(String(stats)) && /1/.test(String(stats)), String(stats));

  /* ================= 3. 文件真的落盘（新布局：<outDir>/<scriptKey>/<seq>/） ================= */
  const run1Dir = run1DirExpected;
  const run1JsonPath = path.join(run1Dir, 'run.json');
  const jtlPath1 = path.join(run1Dir, 'result.jtl');
  const logPath1 = path.join(run1Dir, 'jmeter.log');
  const engineLog1 = path.join(run1Dir, 'jmeter-engine.log');
  const reportPath1 = path.join(run1Dir, 'report');
  const topEntries1 = fs.readdirSync(fake.outDir);
  const topJtl = topEntries1.filter((f) => f.endsWith('.jtl'));
  const topReport = topEntries1.filter((f) => f.startsWith('report-'));
  const rj1 = fs.existsSync(run1JsonPath) ? JSON.parse(fs.readFileSync(run1JsonPath, 'utf8')) : null;

  check('压力测试：jtl 落在 run 目录内（<outDir>/<key>/001/result.jtl）且顶层无平铺 .jtl',
    fs.existsSync(jtlPath1) && topJtl.length === 0,
    `${scriptKey}/001/result.jtl top=${topJtl.join(',')}`);
  // 旧「文件名带可读日期」替换：固定名 result.jtl，可读时间在 run.json.startedAt（合法 ISO）
  check('压力测试：可读时间在 run.json.startedAt（ISO），result.jtl 为固定名',
    !!rj1 && typeof rj1.startedAt === 'string' && rj1.startedAt === new Date(rj1.startedAt).toISOString()
      && path.basename(jtlPath1) === 'result.jtl',
    rj1 && rj1.startedAt);
  // 旧「日志文件名带可读日期」替换：001/jmeter.log 存在且 run.json.artifacts.log 指向它
  check('压力测试：001/jmeter.log 已落盘且 run.json.artifacts.log 指向它',
    fs.existsSync(logPath1) && !!rj1 && !!rj1.artifacts && path.resolve(rj1.artifacts.log) === path.resolve(logPath1)
      && path.basename(rj1.artifacts.log) === 'jmeter.log',
    rj1 && rj1.artifacts && rj1.artifacts.log);
  // 旧 report-* 目录断言重写：001/report/index.html；顶层无 report-*
  const hasIndex = fs.existsSync(path.join(reportPath1, 'index.html'));
  check('压力测试：HTML 报告在 001/report/ 下且有 index.html（顶层无 report-*）',
    hasIndex && topReport.length === 0 && !!rj1 && !!rj1.artifacts && path.resolve(rj1.artifacts.report) === path.resolve(reportPath1),
    `report top=${topReport.join(',')}`);
  // 旧「完整运行日志已落盘（jmeter-*.log 计数）」重写：001/jmeter.log 内容含 Starting standalone test
  const log1Text = fs.existsSync(logPath1) ? fs.readFileSync(logPath1, 'utf8') : '';
  check('压力测试：完整运行日志已落盘（jmeter.log 含 Starting standalone test）',
    fs.existsSync(logPath1) && /Starting standalone test/.test(log1Text) && /-Jthreads=50/.test(log1Text),
    logPath1);

  const jtlText = fs.existsSync(jtlPath1) ? fs.readFileSync(jtlPath1, 'utf8') : '';
  check('压力测试：jtl 是假 JMeter 写的那份（5 行样本）', jtlText.split('\n').filter(Boolean).length === 6);

  // 新增：run.json（schema v1）核心字段
  check('压力测试：run.json 元信息正确（schema/seq/script/params/status/exitCode/saved/ownerPid/error）',
    !!rj1 && rj1.schema === 1 && rj1.seq === 1
      && !!rj1.script && rj1.script.key === scriptKey && rj1.script.name === 'fake-plan.jmx'
      && /^[0-9a-f]{64}$/.test(String(rj1.script.hash || ''))
      && !!rj1.params && rj1.params.threads === 50 && rj1.params.loops === 10 && rj1.params.mode === 'report'
      && rj1.params.jmeterVersion === '5.4.3' && rj1.params.javaMajor === 17
      && rj1.status === 'success' && rj1.exitCode === 0 && rj1.saved === true
      && rj1.ownerPid === 0 && rj1.error === null,
    rj1 && JSON.stringify({ seq: rj1.seq, status: rj1.status, ownerPid: rj1.ownerPid, err: rj1.error }));
  check('压力测试：run.json metrics 与 artifacts 正确（samples 5/errors 1/omitted false/metricsSource jtl）',
    !!rj1 && !!rj1.metrics && rj1.metrics.samples === 5 && rj1.metrics.errors === 1 && rj1.metrics.omitted === false
      && rj1.metricsSource === 'jtl' && !!rj1.artifacts
      && path.resolve(rj1.artifacts.jtl) === path.resolve(jtlPath1)
      && path.resolve(rj1.artifacts.log) === path.resolve(logPath1)
      && path.resolve(rj1.artifacts.engineLog) === path.resolve(engineLog1)
      && path.resolve(rj1.artifacts.report) === path.resolve(reportPath1),
    rj1 && JSON.stringify({ samples: rj1.metrics && rj1.metrics.samples, errors: rj1.metrics && rj1.metrics.errors, omitted: rj1.metrics && rj1.metrics.omitted }));
  check('压力测试：引擎日志经 -j 落在 run 目录（jmeter-engine.log）',
    fs.existsSync(engineLog1) && /fake-engine-log/.test(fs.readFileSync(engineLog1, 'utf8')),
    engineLog1);
  let idx1 = null;
  try { idx1 = JSON.parse(fs.readFileSync(path.join(fake.outDir, scriptKey, 'index.json'), 'utf8')); } catch { idx1 = null; }
  check('压力测试：index.json 高水位推进到 1', !!idx1 && idx1.lastSeq === 1, idx1 && JSON.stringify({ lastSeq: idx1.lastSeq }));

  /* ================= 4. report 模式要求空目录 ================= */
  const freshOut = path.join(tmp, 'out2');
  fs.mkdirSync(freshOut, { recursive: true });
  const run2 = await ev(`(async () => {
    return await window.electronAPI.jmeterRun({
      jmeterPath: ${JSON.stringify(fake.exe)},
      javaHome: ${JSON.stringify(fakeJdk)},
      jmxPath: ${JSON.stringify(fake.jmx)},
      mode: 'report',
      outDir: ${JSON.stringify(freshOut)},
    });
  })()`);
  check('压力测试：连续运行不会撞「报告目录非空」', !!run2 && run2.success === true, run2 && (run2.error || ''));

  /* ================= 5. stop 杀掉长任务 ================= */
  for (let i = 0; i < 40; i++) {
    const st = await ev(`window.electronAPI.jmeterStatus().then(x => JSON.stringify(x))`);
    if (JSON.parse(st).data === null) break;
    await sleep(300);
  }
  const out2KeyDir = path.join(freshOut, scriptKey);
  const run2Dir = path.join(out2KeyDir, '001');
  let rj2 = null;
  try { rj2 = JSON.parse(fs.readFileSync(path.join(run2Dir, 'run.json'), 'utf8')); } catch { rj2 = null; }
  check('F-QA-02：out2 是独立 outRoot，run2 落在 out2/<key>/001（seq 1、success）',
    !!run2 && run2.success === true && !!run2.data && run2.data.seq === 1
      && path.resolve(run2.data.runDir) === path.resolve(run2Dir)
      && !!rj2 && rj2.seq === 1 && rj2.status === 'success',
    rj2 && JSON.stringify({ seq: rj2.seq, status: rj2.status }));

  // M2-F / G-UI-05（原「运行后写入运行历史」改写）：运行记录移入右栏「运行记录」页签。
  // 先让页面状态带出 fake.outDir（run1 的 report 模式 outRoot）→ 点「运行记录」页签 → 等记录表渲染 → 断言。
  const remountForRecords = await remountPerfPage(fake.jmx, fake.outDir);
  const recordsTabClicked0 = await clickRightTab('运行记录');
  const recLoaded0 = await waitUntil(async () => await ev(`document.querySelectorAll('.perf-records-tbl tbody tr').length >= 1`), 10000);
  const recRow0 = await ev(`(() => {
    const rows = [...document.querySelectorAll('.perf-records-tbl tbody tr')];
    const r0 = rows[0];
    return {
      n: rows.length,
      seq: r0 ? ((r0.querySelector('.perf-seq-badge') || {}).textContent || '').trim() : '',
      at: r0 ? (r0.querySelector('.perf-hist-time') || {}).getAttribute('title') || '' : '',
      actions: r0 ? [...r0.querySelectorAll('.perf-hist-actions button')].map(b => (b.textContent || '').trim()) : [],
      text: r0 ? (r0.textContent || '').replace(/\\s+/g, ' ').trim() : '',
    };
  })()`);
  check('M2-F：先点「运行记录」页签后可见历史（首行带序号 #001 与开始时间）',
    remountForRecords === true && recordsTabClicked0 === true && !!recLoaded0
      && !!recRow0 && recRow0.n === 1 && recRow0.seq === '#001' && recRow0.at === rj1.startedAt
      && recRow0.actions.includes('报告') && recRow0.actions.includes('目录'),
    JSON.stringify(recRow0).slice(0, 200));
  check('M2-F / G-UI-05：记录行操作 = 设为基线 / 导出 / 报告 / 目录，且不再有「带配置」「.jtl」',
    !!recRow0 && recRow0.actions.includes('设为基线') && recRow0.actions.includes('导出')
      && recRow0.actions.includes('报告') && recRow0.actions.includes('目录')
      && !recRow0.actions.includes('带配置') && !recRow0.actions.includes('.jtl'),
    JSON.stringify(recRow0 && recRow0.actions));
  const tabsInfo = await ev(`(() => ({
    tabs: [...document.querySelectorAll('.perf-main .tabs .tab2')].map(x => ({ label: (x.textContent || '').trim(), active: x.classList.contains('is-active') })),
    legacy: document.querySelectorAll('.perf-tab').length,
    hasRecords: !!document.querySelector('.perf-records-tbl'),
    hasConsole: !!document.querySelector('.perf-console'),
  }))()`);
  check('M2-F：右栏三页签（运行结果 / 运行记录 / .jtl 指标）、.perf-tab 恒 0、非激活页签不挂载',
    !!tabsInfo && tabsInfo.tabs.length === 3
      && tabsInfo.tabs[0].label === '运行结果' && tabsInfo.tabs[1].label === '运行记录' && tabsInfo.tabs[2].label === '.jtl 指标'
      && tabsInfo.tabs[1].active === true && tabsInfo.tabs[0].active === false
      && tabsInfo.legacy === 0 && tabsInfo.hasRecords === true && tabsInfo.hasConsole === false,
    JSON.stringify(tabsInfo));

  const run3 = await ev(`(async () => {
    return await window.electronAPI.jmeterRun({
      jmeterPath: ${JSON.stringify(slowExe)},
      javaHome: ${JSON.stringify(fakeJdk)},
      jmxPath: ${JSON.stringify(fake.jmx)},
      mode: 'log',
      outDir: ${JSON.stringify(freshOut)},
    });
  })()`);
  await sleep(1200);
  const runningHead = await ev(`[...document.querySelectorAll('.pg-head button')].map(b => b.textContent.trim()).join('|')`);
  check('压力测试：运行中头部出现「停止运行」', /停止运行/.test(String(runningHead)), String(runningHead));
  const stopRes = await ev(`window.electronAPI.jmeterStop()`);
  check('压力测试：stop 能停掉正在运行的任务', !!run3 && run3.success === true && !!stopRes && stopRes.success === true,
    JSON.stringify([run3 && run3.success, stopRes && stopRes.error]));

  let ended = false;
  for (let i = 0; i < 40; i++) {
    const st = await ev(`window.electronAPI.jmeterStatus().then(x => JSON.stringify(x))`);
    if (JSON.parse(st).data === null) { ended = true; break; }
    await sleep(300);
  }
  check('压力测试：停止后运行状态被清空', ended === true);

  const run3Dir = path.join(out2KeyDir, '002');
  let rj3 = null;
  try { rj3 = JSON.parse(fs.readFileSync(path.join(run3Dir, 'run.json'), 'utf8')); } catch { rj3 = null; }
  check('F-QA-02：同一 out2 的 run3 落在 002（seq 2、interrupted/INTERRUPTED）',
    !!run3 && run3.success === true && !!run3.data && run3.data.seq === 2
      && path.resolve(run3.data.runDir) === path.resolve(run3Dir)
      && !!rj3 && rj3.seq === 2 && rj3.status === 'interrupted'
      && !!rj3.error && rj3.error.code === 'INTERRUPTED',
    rj3 && JSON.stringify({ seq: rj3.seq, status: rj3.status, err: rj3.error && rj3.error.code }));

  /* ================= 6. F-QA-02 / AC-07：同一 outRoot 同一脚本三连跑 → 001/002/003 ================= */
  const tripleOut = path.join(tmp, 'out3');
  fs.mkdirSync(tripleOut, { recursive: true });
  const tripleSeqs = [];
  let tripleOk = true;
  for (let i = 0; i < 3; i++) {
    const rr = await ev(`(async () => {
      return await window.electronAPI.jmeterRun({
        jmeterPath: ${JSON.stringify(fake.exe)},
        javaHome: ${JSON.stringify(fakeJdk)},
        jmxPath: ${JSON.stringify(fake.jmx)},
        mode: 'log',
        outDir: ${JSON.stringify(tripleOut)},
      });
    })()`);
    if (!rr || rr.success !== true || !rr.data) { tripleOk = false; break; }
    tripleSeqs.push(rr.data.seq);
    for (let j = 0; j < 60; j++) {
      const st = await ev(`window.electronAPI.jmeterStatus().then(x => JSON.stringify(x))`);
      if (JSON.parse(st).data === null) break;
      await sleep(200);
    }
  }
  const tripleKeyDir = path.join(tripleOut, scriptKey);
  const tripleDirsOk = [1, 2, 3].every((n) => {
    const d = path.join(tripleKeyDir, String(n).padStart(3, '0'));
    try {
      const r = JSON.parse(fs.readFileSync(path.join(d, 'run.json'), 'utf8'));
      return r.seq === n && r.status === 'success' && fs.existsSync(path.join(d, 'result.jtl'));
    } catch { return false; }
  });
  check('F-QA-02 / AC-07：同一 outRoot 同一脚本三连跑 → 001/002/003（seq 与目录名一致）',
    tripleOk && JSON.stringify(tripleSeqs) === JSON.stringify([1, 2, 3]) && tripleDirsOk,
    JSON.stringify(tripleSeqs));
  let tIdx = null;
  try { tIdx = JSON.parse(fs.readFileSync(path.join(tripleKeyDir, 'index.json'), 'utf8')); } catch { tIdx = null; }
  check('F-QA-02：三连跑后 index.json.lastSeq === 3 且三个 run.json 都在',
    tripleOk && tripleSeqs.length === 3 && !!tIdx && tIdx.lastSeq === 3 && tripleDirsOk,
    tIdx && JSON.stringify({ lastSeq: tIdx.lastSeq }));

  /* ================= 7. M2-F / AC-11 / AC-21：≥30 样本两次可比运行 → 对比条 / 逐指标表 / 导出 / 运行记录 =================
   * F-QA-06：用 40 样本假 JMeter（fake40），同脚本、同参数（不传 threads/loops → 覆盖生效 true）、同 mode=log。
   * 先让页面状态带出 cmpOut（运行记录按脚本归组），再连跑两次；第二次 done 后同时写 run.json.compare 与页面快照。 */
  const cmpOut = path.join(tmp, 'cmp-out');
  fs.mkdirSync(cmpOut, { recursive: true });
  const cmpRemounted = await remountPerfPage(fake.jmx, cmpOut);
  check('M2-F：重新进入压测页自动带出 JMX 脚本与输出目录（运行记录按脚本归组的前提）', cmpRemounted === true);

  const runCmpOnce = async () => {
    const started = await ev(`(async () => {
      return await window.electronAPI.jmeterRun({
        jmeterPath: ${JSON.stringify(fake40)},
        javaHome: ${JSON.stringify(fakeJdk)},
        jmxPath: ${JSON.stringify(fake.jmx)},
        mode: 'log',
        outDir: ${JSON.stringify(cmpOut)},
      });
    })()`);
    for (let i = 0; i < 80; i++) {
      const st = await ev(`window.electronAPI.jmeterStatus().then(x => JSON.stringify(x))`);
      if (JSON.parse(st).data === null) break;
      await sleep(200);
    }
    return started;
  };
  const cmpRun1 = await runCmpOnce();
  // 第一次的 done（无基线起点）被页面消费后再跑第二次；等第一次的 result 渲染出来，避免两次 done 重叠
  await waitUntil(async () => await ev(`(() => { const v = document.querySelector('.perf-verdict'); return !!v && /无对比数据/.test(v.textContent || ''); })()`), 8000);
  const cmpRun2 = await runCmpOnce();

  const cmpRun2Dir = path.join(cmpOut, scriptKey, '002');
  let rjc2 = null;
  try { rjc2 = JSON.parse(fs.readFileSync(path.join(cmpRun2Dir, 'run.json'), 'utf8')); } catch { rjc2 = null; }
  check('M2-F：≥30 样本假 JMeter 连跑两次（seq 1/2；40 样本；第二次 compare.comparable===true 且基线 seq=1）',
    !!cmpRun1 && cmpRun1.success === true && !!cmpRun1.data && cmpRun1.data.seq === 1
      && !!cmpRun2 && cmpRun2.success === true && !!cmpRun2.data && cmpRun2.data.seq === 2
      && !!rjc2 && rjc2.seq === 2 && rjc2.status === 'success'
      && !!rjc2.metrics && rjc2.metrics.samples === 40
      && !!rjc2.compare && rjc2.compare.comparable === true && rjc2.compare.baselineSeq === 1,
    rjc2 && JSON.stringify({
      seq: rjc2.seq,
      samples: rjc2.metrics && rjc2.metrics.samples,
      comparable: rjc2.compare && rjc2.compare.comparable,
      verdict: rjc2.compare && rjc2.compare.verdict,
    }));

  // F-QA-07：status===null 之后继续等 onDone 触发的页面渲染（.perf-verdict + 逐指标表）
  const cmpReady = await waitUntil(async () => await ev(`(() => {
    const v = document.querySelector('.perf-verdict');
    const rows = document.querySelectorAll('.perf-metric-tbl tbody tr');
    return !!v && rows.length >= 3 && /#001/.test(v.textContent || '');
  })()`), 12000);
  const cmpVerdict = await ev(`(() => {
    const el = document.querySelector('.perf-verdict');
    if (!el) return null;
    return {
      word: ((el.querySelector('.perf-verdict-word') || {}).textContent || '').trim(),
      text: (el.textContent || '').replace(/\\s+/g, ' ').trim(),
      cls: el.className,
      glyph: ((el.querySelector('.perf-verdict-glyph') || {}).textContent || '').trim(),
    };
  })()`);
  check('M2-F / AC-11：结束即见结论横幅（结论词命中 8 态 + 含基线序号 #001）',
    !!cmpReady && !!cmpVerdict
      && /提升|下降|基本持平|有升有降|不可比|无效|无基线|首次运行/.test(String(cmpVerdict.word))
      && /#001/.test(String(cmpVerdict.text)) && /基线/.test(String(cmpVerdict.text)),
    JSON.stringify(cmpVerdict).slice(0, 180));
  const cmpTbl = await ev(`(() => {
    const t = document.querySelector('.perf-metric-tbl');
    const rows = t ? [...t.querySelectorAll('tbody tr')] : [];
    return { rows: rows.length, text: rows.map(r => (r.textContent || '').replace(/\\s+/g, ' ').trim()).join(' | ') };
  })()`);
  check('M2-F / AC-11：逐指标对比表可见（≥3 行，含 TPS / P95 / 错误率）',
    !!cmpTbl && cmpTbl.rows >= 3 && /TPS/.test(cmpTbl.text) && /P95/.test(cmpTbl.text) && /错误率/.test(cmpTbl.text),
    `${cmpTbl && cmpTbl.rows} 行：${String(cmpTbl && cmpTbl.text).slice(0, 140)}`);

  /* ---- QA-M2G-06 补强：AC-21 数值对拍（CSV 字节/逐行 · 页面表 · compare.md vs run.json.compare.deltas） ----
   * 以前这里只查关键字（含表头 / TPS / P95），抓不到数值或 BOM 退化。下面按契约口径独立重算期望值对拍：
   *   metrics.csv = UTF-8 BOM + 「指标名,本次,基线,Δ%」11 行（本次=record.metrics，基线/Δ%=delta）；
   *   页面表 = resultFormat 的展示规则（错误率变化列写 Δpp，负号 U+2212）；
   *   compare.md = perf-compare 的 fmtNum/fmtDeltaCell/metricVerdictLabel（round2 + 错误率 Δ% 后括注 Δpp）。 */
  const AC21_ORDER = ['tps', 'samples', 'spanMs', 'avg', 'p50', 'p90', 'p95', 'p99', 'max', 'errors', 'errorPct'];
  const AC21_LABEL = { tps: 'TPS', samples: '样本数', spanMs: '持续时间(ms)', avg: '平均(ms)', p50: 'P50(ms)', p90: 'P90(ms)', p95: 'P95(ms)', p99: 'P99(ms)', max: '最大(ms)', errors: '错误数', errorPct: '错误率(%)' };
  const AC21_PAGE_LABEL = { tps: 'TPS', samples: '样本数', spanMs: '时间跨度', avg: '平均响应', p50: 'P50', p90: 'P90', p95: 'P95', p99: 'P99', max: '最大响应', errors: '错误数', errorPct: '错误率' };
  const ac21Deltas = rjc2 && rjc2.compare && Array.isArray(rjc2.compare.deltas) ? rjc2.compare.deltas : [];
  const ac21Delta = Object.fromEntries(ac21Deltas.map(d => [d.metric, d]));
  const ac21Finite = (v) => typeof v === 'number' && Number.isFinite(v);
  const ac21WithThousands = (v) => String(Math.round(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const ac21PageVal = (m, v) => {
    if (!ac21Finite(v)) return '—';
    if (m === 'tps') return v.toFixed(2);
    if (m === 'samples' || m === 'errors') return ac21WithThousands(v);
    if (m === 'spanMs') return v >= 10000 ? `${(v / 1000).toFixed(1)} s` : `${ac21WithThousands(v)} ms`;
    if (m === 'errorPct') return `${v.toFixed(2)}%`;
    return `${Math.round(v)} ms`;
  };
  const ac21PageDelta = (d) => {
    if (d.metric === 'errorPct') {
      const pp = ac21Finite(d.deltaPp) ? d.deltaPp : null;
      if (pp === null) return '—';
      if (pp > 0) return `+${pp.toFixed(2)} pp`;
      if (pp < 0) return `−${Math.abs(pp).toFixed(2)} pp`;
      return '0.00 pp';
    }
    const p = d.deltaPct;
    if (!ac21Finite(p)) return d.verdict === 'worse' ? '—（基线为 0）' : '—';
    if (p > 0) return `+${p.toFixed(2)}%`;
    if (p < 0) return `−${Math.abs(p).toFixed(2)}%`;
    return '0.00%';
  };
  const ac21Judge = (v) => (v === 'better' ? '改善' : v === 'worse' ? '恶化' : v === 'flat' ? '持平' : '—');
  const ac21Round2 = (n) => { const r = Math.round((n + (n >= 0 ? 1 : -1) * Number.EPSILON) * 100) / 100; return Object.is(r, -0) ? 0 : r; };
  const ac21Num = (v) => (v === null || v === undefined ? '—' : String(ac21Round2(Number(v))));
  const ac21MdDelta = (d) => {
    const pct = (d.deltaPct === null || d.deltaPct === undefined)
      ? '—' : `${Number(d.deltaPct) > 0 ? '+' : ''}${Number(d.deltaPct).toFixed(2)}%`;
    if (d.metric === 'errorPct' && d.deltaPp !== null && d.deltaPp !== undefined) {
      const pp = `${Number(d.deltaPp) > 0 ? '+' : ''}${Number(d.deltaPp).toFixed(2)}pp`;
      return (d.deltaPct === null || d.deltaPct === undefined) ? pp : `${pct}（${pp}）`;
    }
    return pct;
  };
  const ac21MdJudge = (v) => (v === 'better' ? '提升' : v === 'worse' ? '下降' : v === 'flat' ? '持平' : '—');

  // 结果页「导出 metrics.csv」：点击 → 落盘到 002 运行目录（UTF-8 BOM + 列头 指标名,本次,基线,Δ%）
  const metricsBtn = await ev(`(() => {
    const b = [...document.querySelectorAll('.perf-result .perf-runhead-actions button')]
      .find(x => (x.textContent || '').trim() === '导出 metrics.csv');
    if (!b) return { found: false };
    const r = { found: true, disabled: b.disabled };
    if (!b.disabled) b.click();
    return r;
  })()`);
  const metricsCsvPath = path.join(cmpRun2Dir, 'metrics.csv');
  const metricsWritten = await waitUntil(async () => fs.existsSync(metricsCsvPath), 8000);
  const metricsCsv = metricsWritten ? fs.readFileSync(metricsCsvPath, 'utf8') : '';
  check('M2-F / AC-21：结果页「导出 metrics.csv」可用并落盘（BOM + 列头 指标名,本次,基线,Δ%）',
    !!metricsBtn && metricsBtn.found === true && metricsBtn.disabled === false && !!metricsWritten
      && metricsCsv.includes('指标名,本次,基线,Δ%') && /TPS/.test(metricsCsv) && /P95/.test(metricsCsv),
    metricsWritten ? `bytes=${fs.statSync(metricsCsvPath).size}` : 'metrics.csv 未落盘');

  const metricsBuf = metricsWritten ? fs.readFileSync(metricsCsvPath) : Buffer.alloc(0);
  check('M2-F / AC-21：metrics.csv 首 3 字节 === EF BB BF（UTF-8 BOM，独立字节断言）',
    metricsBuf.length > 3 && metricsBuf[0] === 0xEF && metricsBuf[1] === 0xBB && metricsBuf[2] === 0xBF,
    `head=${metricsBuf.subarray(0, 3).toString('hex')}`);

  const metricsCsvNoBom = metricsCsv.replace(/^\uFEFF/, '');
  const csvLines = metricsCsvNoBom.split(/\r?\n/).filter(l => l.trim() !== '');
  const csvRows = csvLines.slice(1).map(l => l.split(','));
  const csvMismatch = [];
  for (const m of AC21_ORDER) {
    const d = ac21Delta[m] || {};
    const row = csvRows.find(r => r[0] === AC21_LABEL[m]);
    const expCur = rjc2 && rjc2.metrics && rjc2.metrics[m] !== null && rjc2.metrics[m] !== undefined ? String(rjc2.metrics[m]) : '';
    const expBase = d.baseline === null || d.baseline === undefined ? '' : String(d.baseline);
    const expDeltaPct = d.deltaPct === null || d.deltaPct === undefined ? '' : String(d.deltaPct);
    if (!row) { csvMismatch.push(`${m}:missing`); continue; }
    if (row[1] !== expCur) csvMismatch.push(`${m}:本次 ${row[1]} != ${expCur}`);
    if (row[2] !== expBase) csvMismatch.push(`${m}:基线 ${row[2]} != ${expBase}`);
    if (row[3] !== expDeltaPct) csvMismatch.push(`${m}:Δ% ${row[3]} != ${expDeltaPct}`);
  }
  check('M2-F / AC-21：metrics.csv 11 行「本次/基线/Δ%」逐项 == run.json.compare.deltas（含 errorPct Δpp，无 NaN/undefined）',
    csvRows.length === 11 && csvMismatch.length === 0 && ac21Deltas.length === 11 && ac21Finite(ac21Delta.errorPct && ac21Delta.errorPct.deltaPp)
      && !/NaN|undefined|Infinity/.test(metricsCsvNoBom),
    csvMismatch.length ? csvMismatch.join(' | ').slice(0, 220) : `rows=${csvRows.length} · header=${csvLines[0]}`);

  const pageRows = await ev(`[...document.querySelectorAll('.perf-metric-tbl tbody tr')].map(tr => [...tr.querySelectorAll('td')].map(td => (td.textContent || '').replace(/\\s+/g, ' ').trim()))`);
  const pageMismatch = [];
  if (!Array.isArray(pageRows) || pageRows.length !== 11) pageMismatch.push(`rows=${pageRows ? pageRows.length : 'null'}`);
  else {
    AC21_ORDER.forEach((m, i) => {
      const d = ac21Delta[m] || {};
      const exp = [AC21_PAGE_LABEL[m], ac21PageVal(m, d.baseline), ac21PageVal(m, d.current), ac21PageDelta(d), ac21Judge(d.verdict)];
      const got = pageRows[i] || [];
      exp.forEach((v, j) => { if (got[j] !== v) pageMismatch.push(`${m}[${j}] "${got[j]}" != "${v}"`); });
    });
  }
  check('M2-F / AC-21：页面 .perf-metric-tbl 11 行（基线/本次/变化/判定，错误率用 Δpp）== run.json.compare.deltas',
    pageMismatch.length === 0 && ac21Deltas.length === 11,
    pageMismatch.length ? pageMismatch.join(' | ').slice(0, 220) : '11/11 一致');

  // 运行记录页签：点页签 → 等记录表 → 首行=本次 #002（序号 + startedAt）→ 行操作 → 设为基线 → 行导出 compare.md
  const recTabClick = await ev(`(() => {
    const b = [...document.querySelectorAll('.perf-main .tabs .tab2')].find(x => (x.textContent || '').trim() === '运行记录');
    const tabs = document.querySelectorAll('.perf-main .tabs .tab2').length;
    const legacy = document.querySelectorAll('.perf-tab').length;
    if (!b) return { tabs, legacy, clicked: false };
    b.click();
    return { tabs, legacy, clicked: true };
  })()`);
  const recLoaded = await waitUntil(async () => await ev(`document.querySelectorAll('.perf-records-tbl tbody tr').length >= 2`), 10000);
  const recTable = await ev(`(() => {
    const rows = [...document.querySelectorAll('.perf-records-tbl tbody tr')];
    const r0 = rows[0]; const r1 = rows[1];
    return {
      n: rows.length,
      firstSeq: r0 ? ((r0.querySelector('.perf-seq-badge') || {}).textContent || '').trim() : '',
      firstAt: r0 ? (r0.querySelector('.perf-hist-time') || {}).getAttribute('title') || '' : '',
      secondSeq: r1 ? ((r1.querySelector('.perf-seq-badge') || {}).textContent || '').trim() : '',
      actions: r0 ? [...r0.querySelectorAll('.perf-hist-actions button')].map(b => (b.textContent || '').trim()) : [],
    };
  })()`);
  check('M2-F / AC-11：运行记录首行 = 本次 #002（序号 + 开始时间），次行 #001；三页签 .perf-tab=0',
    !!recTabClick && recTabClick.clicked === true && recTabClick.tabs === 3 && recTabClick.legacy === 0 && !!recLoaded
      && recTable.n === 2 && recTable.firstSeq === '#002' && recTable.firstAt === rjc2.startedAt && recTable.secondSeq === '#001',
    JSON.stringify({ n: recTable.n, firstSeq: recTable.firstSeq, firstAt: recTable.firstAt, secondSeq: recTable.secondSeq, startedAt: rjc2 && rjc2.startedAt }).slice(0, 220));
  check('M2-F / G-UI-05：记录行操作收敛为 设为基线 / 导出 / 目录（log 模式无报告），无「带配置」「.jtl」',
    recTable.actions.includes('设为基线') && recTable.actions.includes('导出') && recTable.actions.includes('目录')
      && !recTable.actions.includes('报告') && !recTable.actions.includes('带配置') && !recTable.actions.includes('.jtl'),
    JSON.stringify(recTable.actions));

  // 设为基线（G-UI-01：读 perf:runs 的 lockedBaseline* → 上下文条显示锁定、行变「取消锁定」、行底色 is-baseline）
  const lockClick = await ev(`(() => {
    const b = [...document.querySelectorAll('.perf-records-tbl tbody tr:first-child .perf-hist-actions button')]
      .find(x => (x.textContent || '').trim() === '设为基线');
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`);
  const lockedOk = await waitUntil(async () => await ev(`(() => {
    const ctx = document.querySelector('.perf-records-ctx');
    const r0 = document.querySelector('.perf-records-tbl tbody tr:first-child');
    const btn = r0 ? [...r0.querySelectorAll('.perf-hist-actions button')].map(b => (b.textContent || '').trim()) : [];
    return !!ctx && /基线 #002（已锁定）/.test(ctx.textContent || '') && btn.includes('取消锁定') && !!r0 && r0.classList.contains('is-baseline');
  })()`), 8000);
  check('M2-F / G-UI-01：设为基线后锁定态显示「基线 #002（已锁定）」且行操作变「取消锁定」',
    lockClick === true && lockedOk === true, `${lockClick}/${lockedOk}`);

  // 记录行「导出」→ compare.md 落盘到 002 运行目录
  await sleep(400);
  const expClick = await ev(`(() => {
    const b = [...document.querySelectorAll('.perf-records-tbl tbody tr:first-child .perf-hist-actions button')]
      .find(x => (x.textContent || '').trim() === '导出');
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`);
  const cmpMdPath = path.join(cmpRun2Dir, 'compare.md');
  const cmpMdWritten = await waitUntil(async () => fs.existsSync(cmpMdPath), 8000);
  const cmpMd = cmpMdWritten ? fs.readFileSync(cmpMdPath, 'utf8') : '';
  check('M2-F / AC-21：记录行「导出」写出 compare.md（指标表头 + TPS/P95/错误率 + 结论行）',
    expClick === true && !!cmpMdWritten && cmpMd.includes('| 指标 | 基线 | 本次 | Δ | 判定 |')
      && /TPS/.test(cmpMd) && /P95/.test(cmpMd) && /错误率/.test(cmpMd) && /\*\*结论：/.test(cmpMd),
    cmpMdWritten ? `bytes=${fs.statSync(cmpMdPath).size}` : 'compare.md 未落盘');

  const mdLines = cmpMd.split(/\r?\n/).map(l => l.trim());
  const mdHasHeader = mdLines.some(l => l === '| 指标 | 基线 | 本次 | Δ | 判定 |');
  check('M2-F / AC-21：compare.md 表头 === `| 指标 | 基线 | 本次 | Δ | 判定 |`，全文无 NaN/undefined/Infinity',
    mdHasHeader && !/NaN|undefined|Infinity/.test(cmpMd), mdHasHeader ? 'header ok' : 'header missing');

  const mdTableRows = mdLines.filter(l => l.startsWith('| ') && l.endsWith(' |')
    && !l.startsWith('| 指标 |') && !/^\|\s*---/.test(l));
  const mdMismatch = [];
  AC21_ORDER.forEach((m, i) => {
    const d = ac21Delta[m] || {};
    const exp = `| ${AC21_LABEL[m]} | ${ac21Num(d.baseline)} | ${ac21Num(d.current)} | ${ac21MdDelta(d)} | ${ac21MdJudge(d.verdict)} |`;
    if (mdTableRows[i] !== exp) mdMismatch.push(`${m}: "${String(mdTableRows[i] || '').slice(0, 70)}" != "${exp}"`);
  });
  check('M2-F / AC-21：compare.md 11 行「基线/本次/Δ/判定」逐行 == run.json.compare.deltas（round2，无 NaN/undefined）',
    mdTableRows.length === 11 && mdMismatch.length === 0 && ac21Deltas.length === 11,
    mdMismatch.length ? mdMismatch.join(' | ').slice(0, 240) : `rows=${mdTableRows.length}`);

  /* ================= 8. M3-E：大流量回归（AC-51 刷屏「已省略」DOM + AC-52 jtl 超限 omitted 提示） ================= */
  // 8a) 刷屏假 JMeter（30,000 行 stdout）：主进程 batcher 每 150ms 窗最多 200 行 → IPC 信封 omitted > 0；
  //     PerfTest 把批 omitted 与环形缓冲挤出一起累计到 omittedTotal → `.perf-console-hint`「最近 N 行 · 已省略 M 行」。
  await clickRightTab('运行结果');
  await waitUntil(async () => await ev(`!!document.querySelector('.perf-log')`), 8000);
  const floodOut = path.join(tmp, 'flood-out');
  fs.mkdirSync(floodOut, { recursive: true });
  const floodRun = await ev(`(async () => {
    return await window.electronAPI.jmeterRun({
      jmeterPath: ${JSON.stringify(floodExe)},
      javaHome: ${JSON.stringify(fakeJdk)},
      jmxPath: ${JSON.stringify(fake.jmx)},
      mode: 'log',
      outDir: ${JSON.stringify(floodOut)},
    });
  })()`);
  for (let i = 0; i < 120; i++) {
    const st = await ev(`window.electronAPI.jmeterStatus().then(x => JSON.stringify(x))`);
    if (JSON.parse(st).data === null) break;
    await sleep(250);
  }
  // F-QA-07：status 清空后再等 onDone 触发的渲染（hint 里的省略计数）
  const floodHintOk = await waitUntil(async () => await ev(`(() => {
    const h = document.querySelector('.perf-console-hint');
    return !!h && /已省略\\s*[\\d,]+\\s*行/.test(h.textContent || '');
  })()`), 15000);
  const floodUi = await ev(`(() => {
    const h = document.querySelector('.perf-console-hint');
    return {
      hint: h ? (h.textContent || '').replace(/\\s+/g, ' ').trim() : '',
      title: h ? (h.getAttribute('title') || '') : '',
      lines: document.querySelectorAll('.perf-line').length,
    };
  })()`);
  const floodOmitMatch = /已省略\s*([\d,]+)\s*行/.exec(String(floodUi && floodUi.hint));
  const floodOmittedNum = floodOmitMatch ? Number(floodOmitMatch[1].replace(/,/g, '')) : 0;
  check('M3-E / AC-51：刷屏后 .perf-console-hint 含「已省略 N 行」计数，界面 .perf-line ≤4000',
    !!floodRun && floodRun.success === true && !!floodHintOk
      && /已省略\s*[\d,]+\s*行/.test(String(floodUi && floodUi.hint)) && floodOmittedNum > 0
      && !!floodUi && floodUi.lines > 0 && floodUi.lines <= 4000,
    floodUi ? `hint="${floodUi.hint}" lines=${floodUi.lines}` : 'no floodUi');

  // 8b) jtl 超限（稀疏文件逻辑大小 256MB+4096）：runner 走 bytes 闸门不解析 → done.omitted={reason:'bytes'}；
  //     结果页出现 `.dev-banner.is-warn`「指标未解析（超限）…」提示；run.json 里 metrics 恰为 {omitted:true, omittedReason:'bytes'}。
  await clickRightTab('运行结果');
  await waitUntil(async () => await ev(`!!document.querySelector('.perf-result')`), 8000);
  const bigOut = path.join(tmp, 'bigjtl-out');
  fs.mkdirSync(bigOut, { recursive: true });
  const bigRun = await ev(`(async () => {
    return await window.electronAPI.jmeterRun({
      jmeterPath: ${JSON.stringify(bigExe)},
      javaHome: ${JSON.stringify(fakeJdk)},
      jmxPath: ${JSON.stringify(fake.jmx)},
      mode: 'log',
      outDir: ${JSON.stringify(bigOut)},
    });
  })()`);
  for (let i = 0; i < 120; i++) {
    const st = await ev(`window.electronAPI.jmeterStatus().then(x => JSON.stringify(x))`);
    if (JSON.parse(st).data === null) break;
    await sleep(250);
  }
  const bigBannerOk = await waitUntil(async () => await ev(`(() => {
    const b = document.querySelector('.perf-result .dev-banner.is-warn');
    return !!b && /指标未解析（超限）/.test(b.textContent || '');
  })()`), 15000);
  const bigBanner = await ev(`(() => {
    const b = document.querySelector('.perf-result .dev-banner.is-warn');
    return b ? (b.textContent || '').replace(/\\s+/g, ' ').trim() : '';
  })()`);
  let bigRunJson = null;
  try {
    const keyDirs = fs.readdirSync(bigOut).filter((f) => fs.statSync(path.join(bigOut, f)).isDirectory());
    if (keyDirs.length) {
      bigRunJson = JSON.parse(fs.readFileSync(path.join(bigOut, keyDirs[0], '001', 'run.json'), 'utf8'));
    }
  } catch { bigRunJson = null; }
  check('M3-E / AC-52：jtl 超限（稀疏 256MB+）时结果区出现「指标未解析（超限）」提示',
    !!bigRun && bigRun.success === true && !!bigBannerOk
      && /指标未解析（超限）/.test(String(bigBanner)) && /HTML 报告/.test(String(bigBanner))
      && !!bigRunJson && !!bigRunJson.metrics && bigRunJson.metrics.omitted === true && bigRunJson.metrics.omittedReason === 'bytes',
    `banner="${String(bigBanner).slice(0, 90)}" metrics=${bigRunJson && JSON.stringify(bigRunJson.metrics)}`);

  /* ================= 9. M4-E：保存开关 / 预检 / 试跑 / 导出 summary / 删除 + 清理 / 环境区 ================= */

  // 9a) 环境区：默认收起，先展开再断言当前使用路径（来源 手动/自动）+ JMeter 版本 + Java 来源/javaMajor
  await ev(`(() => { const h = document.querySelector('.perf-env-strip .perf-fold-head'); if (h && h.getAttribute('aria-expanded') !== 'true') h.click(); return true; })()`);
  const envWait = await waitUntil(async () => await ev(`(() => {
    const a = document.querySelector('[data-el="perf-env-jmeter"]');
    return !!a && /当前使用：/.test(a.textContent || '');
  })()`), 15000);
  const envUi = await ev(`(() => {
    const j = document.querySelector('[data-el="perf-env-jmeter"]');
    const jv = document.querySelector('[data-el="perf-env-java"]');
    return { jmeter: j ? (j.textContent || '').trim() : '', java: jv ? (jv.textContent || '').trim() : '' };
  })()`);
  check('M4-E：环境区 JMeter 行显示「当前使用：<路径>（来源：手动/自动）」+ 版本',
    !!envWait && !!envUi && /当前使用：.+（来源：(手动|自动)）/.test(envUi.jmeter) && /JMeter\s+(版本未知|\d+(\.\d+)+)/.test(envUi.jmeter),
    JSON.stringify(envUi).slice(0, 180));
  check('M4-E / AC-24：环境区 Java 行显示 javaMajor 与「来源：手动/自动」',
    !!envUi && /Java\s+\d+/.test(envUi.java) && /来源：(手动|自动)/.test(envUi.java),
    String(envUi && envUi.java).slice(0, 140));

  // 9b) 保存开关：默认开（jmeter:defaults）→ 关掉持久化 → 两个都关的提示 → 恢复开
  await remountPerfPage(fake.jmx, cmpOut);
  await waitUntil(async () => await ev(`document.querySelectorAll('.perf-save-opt input').length === 2`), 8000);
  const saveUi = await ev(`(() => {
    const opts = [...document.querySelectorAll('.perf-save-opt')];
    const inputs = opts.map(o => o.querySelector('input[type=checkbox]'));
    const hint = document.querySelector('.perf-save-hint');
    const group = document.querySelector('.perf-save-row');
    return {
      n: opts.length, labels: opts.map(o => (o.textContent || '').trim()),
      checked: inputs.map(i => !!(i && i.checked)), isCheckbox: inputs.every(i => !!i && i.type === 'checkbox'),
      groupRole: group ? group.getAttribute('role') : '', hint: hint ? (hint.textContent || '').trim() : '',
      hintWarn: !!(hint && hint.classList.contains('is-warn')), modeItems: document.querySelectorAll('.perf-mode-item').length,
    };
  })()`);
  check('M4-E：运行配置有 保存结果 / 保存日志 两个原生 checkbox 开关（默认开），不套 .perf-mode-item',
    !!saveUi && saveUi.n === 2 && saveUi.labels.includes('保存结果') && saveUi.labels.includes('保存日志') && saveUi.isCheckbox === true
      && saveUi.checked.length === 2 && saveUi.checked.every(Boolean) && saveUi.groupRole === 'group' && saveUi.modeItems === 2,
    JSON.stringify(saveUi).slice(0, 170));
  const clickSaveOpt = async (label) => ev(`(() => {
    const o = [...document.querySelectorAll('.perf-save-opt')].find(x => (x.textContent || '').trim() === ${JSON.stringify(label)});
    const i = o && o.querySelector('input[type=checkbox]');
    if (!i) return false;
    i.click();
    return true;
  })()`);
  await clickSaveOpt('保存结果'); await sleep(500);
  const dSave1 = JSON.parse(await ev(`window.electronAPI.jmeterDefaults().then(x => JSON.stringify(x))`));
  check('M4-E：关闭「保存结果」→ jmeter:remember 持久化（jmeterDefaults.saveResult===false）',
    !!dSave1 && dSave1.success === true && !!dSave1.data && dSave1.data.saveResult === false,
    JSON.stringify(dSave1 && dSave1.data && { saveResult: dSave1.data.saveResult, saveLog: dSave1.data.saveLog }));
  await clickSaveOpt('保存日志'); await sleep(500);
  const saveOffUi = await ev(`(() => {
    const hint = document.querySelector('.perf-save-hint');
    return { hint: hint ? (hint.textContent || '').trim() : '', warn: !!(hint && hint.classList.contains('is-warn')), checked: [...document.querySelectorAll('.perf-save-opt input')].map(i => i.checked) };
  })()`);
  check('M4-E：两个保存开关都关时提示「只保留 run.json 摘要与对比结论」并加 is-warn',
    !!saveOffUi && saveOffUi.checked.every(c => c === false) && saveOffUi.warn === true
      && /两个保存开关都关了/.test(saveOffUi.hint) && /run\.json/.test(saveOffUi.hint),
    JSON.stringify(saveOffUi).slice(0, 170));
  await clickSaveOpt('保存结果'); await clickSaveOpt('保存日志'); await sleep(500);
  const dSave2 = JSON.parse(await ev(`window.electronAPI.jmeterDefaults().then(x => JSON.stringify(x))`));
  check('M4-E：两个保存开关恢复开 → remember 持久化 saveResult/saveLog === true',
    !!dSave2 && dSave2.success === true && !!dSave2.data && dSave2.data.saveResult === true && dSave2.data.saveLog === true,
    JSON.stringify(dSave2 && dSave2.data && { saveResult: dSave2.data.saveResult, saveLog: dSave2.data.saveLog }));

  // 9c) 预检区：🔴 error 一次列全修复提示并禁用开始；🟡 warn（覆盖未生效）ok===true 可继续
  const missingJmx = path.join(tmp, 'no-such-script.jmx');
  const missingOut = path.join(tmp, 'no-such-out-dir');
  await remountPerfPage(missingJmx, missingOut);
  await waitUntil(async () => await ev(`(() => { const a = document.querySelector('[data-el="perf-env-jmeter"]'); return !!a && /当前使用：/.test(a.textContent || ''); })()`), 15000);
  const startClick = await ev(`(() => {
    const b = [...document.querySelectorAll('.pg-head button')].find(x => (x.textContent || '').trim() === '开始运行');
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`);
  const pfUi = await waitUntil(async () => await ev(`(() => {
    const box = document.querySelector('.perf-precheck');
    if (!box) return null;
    const errs = [...box.querySelectorAll('.dev-banner.is-error')].map(x => (x.textContent || '').replace(/\\s+/g, ' ').trim());
    if (!errs.length) return null;
    const start = [...document.querySelectorAll('.pg-head button')].find(x => (x.textContent || '').trim() === '开始运行');
    return { errs, startDisabled: !!(start && start.disabled), startTitle: start ? (start.getAttribute('title') || '') : '' };
  })()`), 15000);
  check('M4-E / AC-46：预检 🔴 一次列全修复提示（≥2 项 error，每条含修复建议）并禁用「开始运行」',
    startClick === true && !!pfUi && pfUi.errs.length >= 2 && pfUi.errs.every(t => /修复建议/.test(t)) && pfUi.startDisabled === true,
    pfUi ? JSON.stringify(pfUi).slice(0, 240) : 'no precheck ui');
  const pfWarn = JSON.parse(await ev(`window.electronAPI.perfPreflight({ jmxPath: ${JSON.stringify(fake.jmx)}, outDir: ${JSON.stringify(cmpOut)}, jmeterPath: ${JSON.stringify(fake.exe)}, javaHome: ${JSON.stringify(fakeJdk)}, mode: 'report', threads: 50, loops: 10 }).then(x => JSON.stringify(x))`));
  check('M4-E / AC-46：预检 🟡（覆盖参数未生效等 warn）时 ok===true 可继续（items 含 warn + fix）',
    !!pfWarn && pfWarn.success === true && !!pfWarn.data && pfWarn.data.ok === true
      && Array.isArray(pfWarn.data.items) && pfWarn.data.items.some(i => i.level === 'warn' && typeof i.message === 'string'),
    pfWarn && pfWarn.data ? JSON.stringify(pfWarn.data.items.filter(i => i.level === 'warn').map(i => i.code)) : 'no data');

  // 9d) 试跑 1×1：按钮在页头（探测 → 试跑 → 开始运行）；trial 结果展示 通过 / N 个样本失败 + firstFailure；不产生 run 记录/序号
  const trialOut = path.join(tmp, 'trial-out');
  fs.mkdirSync(trialOut, { recursive: true });
  await remountPerfPage(fake.jmx, trialOut);
  await waitUntil(async () => await ev(`(() => { const a = document.querySelector('[data-el="perf-env-jmeter"]'); return !!a && /当前使用：/.test(a.textContent || ''); })()`), 15000);
  const trialBtn = await ev(`(() => {
    const b = [...document.querySelectorAll('.pg-tools button')].find(x => /试跑/.test(x.textContent || ''));
    return b ? { text: (b.textContent || '').trim(), disabled: !!b.disabled, title: b.getAttribute('title') || '', order: [...document.querySelectorAll('.pg-tools button')].map(x => (x.textContent || '').trim()).join('|') } : null;
  })()`);
  check('M4-E：页头有「试跑 1×1」次按钮（顺序 探测 → 试跑 → 开始运行）且可用',
    !!trialBtn && trialBtn.text === '试跑 1×1' && trialBtn.disabled === false
      && /探测.*试跑 1×1.*开始运行/.test(trialBtn.order),
    JSON.stringify(trialBtn).slice(0, 160));
  const trialRun = await ev(`(async () => await window.electronAPI.jmeterRun({ jmeterPath: ${JSON.stringify(fake.exe)}, javaHome: ${JSON.stringify(fakeJdk)}, jmxPath: ${JSON.stringify(fake.jmx)}, mode: 'log', outDir: ${JSON.stringify(trialOut)}, threads: 1, loops: 1, trial: true, saveResult: false, saveLog: false }))()`);
  for (let i = 0; i < 80; i++) {
    const st = await ev(`window.electronAPI.jmeterStatus().then(x => JSON.stringify(x))`);
    if (JSON.parse(st).data === null) break;
    await sleep(200);
  }
  const trialUi = await waitUntil(async () => await ev(`(() => {
    const r = document.querySelector('[data-el="perf-trial-result"]');
    const v = r && r.querySelector('.perf-verdict');
    if (!v) return null;
    const word = ((v.querySelector('.perf-verdict-word') || {}).textContent || '').trim();
    if (!word) return null;
    return { word, tone: v.className, text: (r.textContent || '').replace(/\\s+/g, ' ').trim() };
  })()`), 15000);
  const trialRunDir = path.join(trialOut, scriptKey);
  check('M4-E / AC-49：试跑显示「试跑失败 / N 个样本失败」+ firstFailure（label 查询 · 错误码 500），不产生 run 目录/序号',
    !!trialRun && trialRun.success === true && !!trialRun.data && trialRun.data.trial === true
      && !!trialUi && trialUi.word === '试跑失败' && /1 个样本失败/.test(trialUi.text)
      && /首个失败：查询/.test(trialUi.text) && /错误码 500/.test(trialUi.text)
      && !fs.existsSync(trialRunDir),
    JSON.stringify({ trial: trialRun && trialRun.data && trialRun.data.trial, ui: trialUi && { word: trialUi.word, text: trialUi.text.slice(0, 150) }, dirExists: fs.existsSync(trialRunDir) }));

  // 9e) 运行记录：导出摘要 / 删除二次确认 / 清理 dry-run 预览 + 确认
  await remountPerfPage(fake.jmx, cmpOut);
  await clickRightTab('运行记录');
  await waitUntil(async () => await ev(`document.querySelectorAll('.perf-records-tbl tbody tr').length >= 2`), 12000);
  const rowBtns = await ev(`[...document.querySelectorAll('.perf-records-tbl tbody tr:first-child .perf-hist-actions button')].map(b => (b.textContent || '').trim())`);
  check('M4-E：记录行提供 导出（compare）/ 导出摘要（summary.md）/ 导出指标（metrics.csv）/ 删除',
    Array.isArray(rowBtns) && rowBtns.includes('导出') && rowBtns.includes('导出摘要') && rowBtns.includes('导出指标') && rowBtns.includes('删除'),
    JSON.stringify(rowBtns));
  const sumClick = await ev(`(() => {
    const b = [...document.querySelectorAll('.perf-records-tbl tbody tr:first-child .perf-hist-actions button')].find(x => (x.textContent || '').trim() === '导出摘要');
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`);
  const sumPath = path.join(cmpOut, scriptKey, '002', 'summary.md');
  const sumWritten = await waitUntil(async () => fs.existsSync(sumPath), 8000);
  const sumText = sumWritten ? fs.readFileSync(sumPath, 'utf8') : '';
  check('M4-E / AC-21：记录行「导出摘要」写出 summary.md（# 运行摘要 + 第 002 次 + ## 指标），成功后刷新记录',
    sumClick === true && !!sumWritten && /# 运行摘要/.test(sumText) && /第 002 次/.test(sumText) && /## 指标/.test(sumText),
    sumWritten ? `bytes=${fs.statSync(sumPath).size}` : 'summary.md 未落盘');

  // 导出成功后 RecordsTab 会 load() 刷新（期间行内按钮 busy 禁用）→ 等按钮恢复可用再点；行操作点击带重试
  await waitUntil(async () => await ev(`(() => { const b = [...document.querySelectorAll('.perf-records-tbl tbody tr:last-child .perf-hist-actions button')].find(x => (x.textContent || '').trim() === '删除'); return !!b && !b.disabled; })()`), 8000);
  const clickHistBtn = async (rowSel, label) => {
    for (let i = 0; i < 50; i++) {
      const ok = await ev(`(() => {
        const row = document.querySelector(${JSON.stringify(rowSel)});
        const b = row && [...row.querySelectorAll('.perf-hist-actions button')].find(x => (x.textContent || '').trim() === ${JSON.stringify(label)});
        if (!b || b.disabled) return false;
        b.click();
        return true;
      })()`);
      if (ok) return true;
      await sleep(150);
    }
    return false;
  };
  const clickPruneBtn = async () => {
    for (let i = 0; i < 60; i++) {
      const ok = await ev(`(() => {
        const b = [...document.querySelectorAll('.perf-records .pnl-tools button')].find(x => /清理（保留最近 20 次）/.test(x.textContent || ''));
        if (!b || b.disabled) return false;
        b.click();
        return true;
      })()`);
      if (ok) return true;
      await sleep(150);
    }
    return false;
  };
  const delDir1 = path.join(cmpOut, scriptKey, '001');
  const delClick1 = await clickHistBtn('.perf-records-tbl tbody tr:last-child', '删除');
  const delModal = await waitUntil(async () => await ev(`(() => {
    // 页面上可能另有引导弹窗（.modal）：按标题文案找「删除运行记录」那一个
    const m = [...document.querySelectorAll('.modal')].find(x => /删除运行记录/.test((x.textContent || '')));
    if (!m) return null;
    const t = (m.textContent || '').replace(/\\s+/g, ' ').trim();
    return { text: t.slice(0, 220), buttons: [...m.querySelectorAll('button')].map(b => (b.textContent || '').trim()) };
  })()`), 6000);
  const cancelDel = await ev(`(() => { const m = [...document.querySelectorAll('.modal')].find(x => /删除运行记录/.test((x.textContent || ''))); const b = m && [...m.querySelectorAll('button')].find(x => (x.textContent || '').trim() === '取消'); if (!b) return false; b.click(); return true; })()`);
  const delClosed = await waitUntil(async () => await ev(`![...document.querySelectorAll('.modal')].some(x => /删除运行记录/.test((x.textContent || '')))`), 5000);
  check('M4-E：行内「删除」弹二次确认 .modal（含序号与不可恢复提示；取消不删）',
    delClick1 === true && !!delModal && /#001/.test(delModal.text) && /不可恢复/.test(delModal.text)
      && delModal.buttons.includes('取消') && delModal.buttons.includes('确认删除')
      && cancelDel === true && !!delClosed && fs.existsSync(delDir1),
    delModal ? JSON.stringify(delModal).slice(0, 200) : `no delete modal (click=${delClick1})`);
  await sleep(500);
  const delClick2 = await clickHistBtn('.perf-records-tbl tbody tr:last-child', '删除');
  const delModal2 = await waitUntil(async () => await ev(`[...document.querySelectorAll('.modal')].some(x => /删除运行记录/.test((x.textContent || '')))`), 6000);
  const confirmDel = await ev(`(() => { const m = [...document.querySelectorAll('.modal')].find(x => /删除运行记录/.test((x.textContent || ''))); const b = m && [...m.querySelectorAll('button')].find(x => (x.textContent || '').trim() === '确认删除'); if (!b || b.disabled) return false; b.click(); return true; })()`);
  const delDone = await waitUntil(async () => !fs.existsSync(delDir1), 8000);
  const rowsAfterDel = await waitUntil(async () => await ev(`document.querySelectorAll('.perf-records-tbl tbody tr').length === 1`), 8000);
  check('M4-E / AC-48：确认删除后整次运行目录被移除（perf:run-delete），记录行减少为 1（run.json 随目录删除）',
    delClick2 === true && !!delModal2 && confirmDel === true && !!delDone && !!rowsAfterDel && !fs.existsSync(path.join(delDir1, 'run.json')),
    `deleted=${!!delDone} rows1=${!!rowsAfterDel} click2=${delClick2} modal2=${!!delModal2} confirm=${confirmDel}`);

  // 清理：造 22 次带制品的历史 run（同一 outRoot/scriptKey），keep=20 → dry-run 预览 #001/#002，确认后只清旧制品、保留 run.json
  const pruneOut = path.join(tmp, 'prune-out');
  const pruneKeyDir = path.join(pruneOut, scriptKey);
  fs.mkdirSync(pruneKeyDir, { recursive: true });
  for (let n = 1; n <= 22; n++) {
    const d = path.join(pruneKeyDir, String(n).padStart(3, '0'));
    fs.mkdirSync(d, { recursive: true });
    const iso = new Date(Date.UTC(2026, 11, 20, 0, 0, n)).toISOString();
    const jtl = path.join(d, 'result.jtl');
    fs.writeFileSync(jtl, 'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect\n', 'utf8');
    const rec = { schema: 1, runId: `r-20261220-0000${String(n).padStart(2, '0')}-${String(n).padStart(4, '0')}`, seq: n, script: { key: scriptKey, name: 'fake-plan.jmx', path: fake.jmx, libRel: '', hash: '' }, params: { threads: 1, loops: 1, rampUpSec: null, durationSec: null, syncTimer: false, mode: 'log', jmeterVersion: '5.4.3', javaMajor: 17, threadsEffective: true, loopsEffective: true, extraArgsHash: '' }, startedAt: iso, endedAt: iso, durationMs: 100, status: 'success', exitCode: 0, saved: true, artifacts: { dir: d, jtl, log: '', engineLog: '', report: '', summary: '', compareMd: '', metricsCsv: '' }, metrics: { samples: 5, errors: 0, errorPct: 0, avg: 100, min: 90, max: 120, p50: 100, p90: 110, p95: 115, p99: 118, spanMs: 0, tps: 1 }, metricsSource: 'jtl', compare: null, appVersion: 'test', error: null, ownerPid: 0, migratedFrom: '', security: { engineLogRedacted: false } };
    fs.writeFileSync(path.join(d, 'run.json'), JSON.stringify(rec, null, 2), 'utf8');
  }
  await remountPerfPage(fake.jmx, pruneOut);
  await clickRightTab('运行记录');
  const pruneLoaded = await waitUntil(async () => await ev(`document.querySelectorAll('.perf-records-tbl tbody tr').length === 22`), 12000);
  const pruneOpen = await clickPruneBtn();
  const pruneModal = await waitUntil(async () => await ev(`(() => {
    const m = [...document.querySelectorAll('.modal')].find(x => /清理旧运行制品/.test((x.textContent || '')));
    if (!m) return null;
    const t = (m.textContent || '').replace(/\\s+/g, ' ').trim();
    return { text: t.slice(0, 320), buttons: [...m.querySelectorAll('button')].map(b => (b.textContent || '').trim()) };
  })()`), 10000);
  check('M4-E / AC-48：清理先 dry-run 预览（列出 #001/#002 与预计释放空间，保留最近 20 次），未确认前不删文件',
    !!pruneLoaded && pruneOpen === true && !!pruneModal && /#001/.test(pruneModal.text) && /#002/.test(pruneModal.text)
      && /预计释放/.test(pruneModal.text) && /保留最近 20 次/.test(pruneModal.text)
      && pruneModal.buttons.includes('取消') && pruneModal.buttons.includes('确认清理')
      && fs.existsSync(path.join(pruneKeyDir, '001', 'result.jtl')) && fs.existsSync(path.join(pruneKeyDir, '002', 'result.jtl')),
    pruneModal ? JSON.stringify(pruneModal).slice(0, 260) : `no prune modal (loaded=${!!pruneLoaded} open=${pruneOpen} keyDir=${fs.existsSync(pruneKeyDir)})`);
  const cancelPrune = await ev(`(() => { const m = [...document.querySelectorAll('.modal')].find(x => /清理旧运行制品/.test((x.textContent || ''))); const b = m && [...m.querySelectorAll('button')].find(x => (x.textContent || '').trim() === '取消'); if (!b) return false; b.click(); return true; })()`);
  const pruneClosed = await waitUntil(async () => await ev(`![...document.querySelectorAll('.modal')].some(x => /清理旧运行制品/.test((x.textContent || '')))`), 5000);
  const pruneAfterCancelKept = fs.existsSync(path.join(pruneKeyDir, '001', 'result.jtl')) && fs.existsSync(path.join(pruneKeyDir, '002', 'result.jtl'));
  await sleep(500);
  const pruneOpen2 = await clickPruneBtn();
  const pruneModal2 = await waitUntil(async () => await ev(`[...document.querySelectorAll('.modal')].some(x => /清理旧运行制品/.test((x.textContent || '')))`), 10000);
  const confirmPruneClick = await ev(`(() => { const m = [...document.querySelectorAll('.modal')].find(x => /清理旧运行制品/.test((x.textContent || ''))); const b = m && [...m.querySelectorAll('button')].find(x => (x.textContent || '').trim() === '确认清理'); if (!b || b.disabled) return false; b.click(); return true; })()`);
  const pruneDone = await waitUntil(async () => !fs.existsSync(path.join(pruneKeyDir, '001', 'result.jtl')) && !fs.existsSync(path.join(pruneKeyDir, '002', 'result.jtl')), 10000);
  const pruneKeepJson = fs.existsSync(path.join(pruneKeyDir, '001', 'run.json')) && fs.existsSync(path.join(pruneKeyDir, '002', 'run.json')) && fs.existsSync(path.join(pruneKeyDir, '022', 'result.jtl'));
  let keptRec = null;
  try { keptRec = JSON.parse(fs.readFileSync(path.join(pruneKeyDir, '001', 'run.json'), 'utf8')); } catch { keptRec = null; }
  check('M4-E / AC-48：确认清理只删旧制品（001/002 result.jtl 移除、run.json 保留、saved=false、022 完好）',
    cancelPrune === true && !!pruneClosed && pruneAfterCancelKept === true && pruneOpen2 === true && !!pruneModal2
      && confirmPruneClick === true && !!pruneDone && pruneKeepJson
      && !!keptRec && keptRec.saved === false && !!keptRec.artifacts && keptRec.artifacts.jtl === ''
      && !!keptRec.metrics && keptRec.metrics.samples === 5,
    `done=${!!pruneDone} keepJson=${pruneKeepJson} saved=${keptRec && keptRec.saved}`);
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  app.kill();
  setTimeout(() => process.exit(fail ? 1 : 0), 300);
})().catch((e) => {
  console.log('ERR', e && e.message);
  process.exit(1);
});
