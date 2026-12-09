/**
 * 元素库 → 录制（`el:codegen-start`）**失败诊断**真机探针（1.43.0 / 借鉴清单 A1）。
 *
 * 跑法：
 *   PM_PROBE_NO_SANDBOX=1 node scripts/probe-el-codegen-fail.js
 *   node scripts/probe-el-codegen-fail.js          # 出厂配置（本机 GPU 正常时）
 *
 * 为什么要这条脚本：单测能覆盖 `classifyCodegenSpawnFailure` 的判定表，
 * 但覆盖不到「真子进程 + 真 spawn + 真落盘日志 + status 回执成形」这条链。
 * 这里造一个**必然秒退的假录制器**（`<workDir>/node_modules/playwright/cli.js` 只打一行就 exit 0），
 * 于是能真机验证 A1 的三条验收：
 *
 *   1. **宽限期**：退出码是 0，但只活了 ~200ms → `state` 必须是 `failed`（不是 `done`）；
 *   2. **诊断对象**：回执 `failure` 里必须有 kind / exitCode / elapsedMs / nextStep / logPath；
 *   3. **日志落盘**：`<userData>/codegen/codegen.log` 存在、非空，且**含假录制器打的那行**
 *      （证明子进程 stdout 真的被收了，而不是只记了「起了又退了」）。
 *
 * 数据安全：不写 vault、不动元素库；工作目录建在系统临时目录，退出时删掉。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const probe = require('./lib/probe-app');

const STUB = "console.log('stub-codegen-cli: 我起来了，但我立刻退出');\nprocess.exit(0);\n";

(async () => {
  let handle = null;
  let client = null;
  let exitCode = 0;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-cg-probe-'));
  try {
    // ① 假录制器：让 resolvePlaywrightCli 的第一条候选（<workDir>/node_modules/playwright/cli.js）命中
    const cliDir = path.join(workDir, 'node_modules', 'playwright');
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(path.join(cliDir, 'cli.js'), STUB, 'utf8');
    console.log('假录制器：', path.join(cliDir, 'cli.js'));

    handle = await probe.launch({ prefix: 'pm-cgfail-' });
    client = await probe.attach(handle.wsUrl, { page: true });
    await probe.sleep(1000);
    const { unlocked } = await probe.unlock(client);
    if (!unlocked) throw new Error('解锁失败');

    const started = await client.ev(`(async () => {
      try {
        return await window.electronAPI.elCodegenStart(${JSON.stringify({ url: 'http://127.0.0.1:1/app', workDir })});
      } catch (e) { return { __threw: String((e && e.message) || e) }; }
    })()`);
    console.log('start 回执：', JSON.stringify(started));

    if (!started || started.success !== true || !started.data || !started.data.runId) {
      throw new Error(`录制没有起来（这一步就不该失败）：${JSON.stringify(started)}`);
    }
    const runId = started.data.runId;

    // ② 轮询到终态（正常 < 3s；上限 25s 兜底）
    let data = null;
    for (let i = 0; i < 80; i += 1) {
      await probe.sleep(300);
      const st = await client.ev(`window.electronAPI.elCodegenStatus(${JSON.stringify({ runId })})`);
      data = st && st.data;
      if (data && data.state && data.state !== 'running') break;
    }
    console.log('status 终态：', JSON.stringify(data, null, 2));

    const fail = data && data.failure;
    const checks = [
      ['state 是 failed（秒退不算 done）', data && data.state === 'failed'],
      ['回执带 error 一句话', !!(data && data.error)],
      ['failure.kind 有值', !!(fail && fail.kind)],
      ['failure.exitCode = 0（这正是要防的假成功）', !!(fail && fail.exitCode === 0)],
      ['failure.elapsedMs < 3000（确实秒退）', !!(fail && fail.elapsedMs >= 0 && fail.elapsedMs < 3000)],
      ['failure.nextStep 非空（可照做）', !!(fail && fail.nextStep)],
      ['failure.tail 含假录制器那行（stdout 真被收了）', !!(fail && fail.tail.includes('stub-codegen-cli'))],
    ];
    for (const [name, ok] of checks) console.log(`${ok ? '✓' : '✗'} ${name}`);

    // ③ 落盘日志
    const logPath = (fail && fail.logPath) || '';
    const logOk = !!logPath && fs.existsSync(logPath) && fs.statSync(logPath).size > 0;
    console.log(`${logOk ? '✓' : '✗'} 日志文件存在且非空：${logPath || '(无路径)'} ${logOk ? `(${fs.statSync(logPath).size} 字节)` : ''}`);
    if (logOk) {
      const text = fs.readFileSync(logPath, 'utf8');
      console.log(`  日志含 runId 头：${text.includes(runId.slice(0, 8)) ? '✓' : '✗'}；含 stub 行：${text.includes('stub-codegen-cli') ? '✓' : '✗'}`);
      console.log(`  尾部结论行：${/==== 结束 state=failed/.test(text) ? '✓' : '✗'}`);
    }

    if (checks.some(([, ok]) => !ok) || !logOk) exitCode = 1;
  } catch (e) {
    exitCode = 1;
    console.log('✗', (e && e.message) || e);
  } finally {
    const done = await probe.cleanup({ client, child: handle && handle.child, ud: handle && handle.ud, server: null });
    console.log(done.ok ? '✓ 收尾' : `✗ 收尾：${done.error}`);
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* 临时目录删除失败不影响结论 */ }
  }
  console.log(exitCode === 0 ? '\n结论：A1 的三条验收在真机上通过' : '\n结论：有验收项未通过（见上面的 ✗）');
  process.exit(exitCode);
})();
