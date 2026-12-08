/**
 * 1.41.0 · 真机闭环：testid 的几种写法在「试跑」里都必须命中。
 *
 * 为什么必须真机跑：这条缺陷的判据是「`page.getByTestId(...)` 在真实浏览器里能不能找到元素」。
 * 单测只能证明**字符串**变成了 `getByTestId("captcha")`，证明不了 Playwright 真的命中 ——
 * 1.40 的 B-01/B-02 就是「单测全绿、真机通道恒失败」的实例。
 *
 * 跑法：
 *   PLAYWRIGHT_BROWSERS_PATH=<浏览器目录> PM_PW_DIR=<含 node_modules/playwright 的工作目录> \
 *     node scripts/verify-141-testid.js
 *   （PM_PW_DIR 必须显式给：仓库是公开的，脚本里不留任何本机绝对路径）
 *
 * 1.41.2（评审 Q1 / 契约 D4-*）：启动、端口、归属、杀进程、清临时目录一律走
 * `scripts/lib/probe-app.js`；本文件只留**业务断言**与通过/失败计数。
 *
 * 退出码：0 = 全绿；1 = 任一断言失败（打印实测值）。
 */
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');

const probe = require('./lib/probe-app');

const ROOT = probe.ROOT;
/** 含 node_modules/playwright 的工作目录（仓库公开，不放默认值） */
const PW_DIR = String(process.env.PM_PW_DIR || '').trim();

let pass = 0;
let fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { pass += 1; console.log(`✓ ${name}${extra ? `  → ${extra}` : ''}`); }
  else { fail += 1; console.log(`✗ ${name}${extra ? `  → ${extra}` : ''}`); }
};

/** 桩页面：一个 data-testid="captcha" 的元素 + 一个干扰项（同 attr 不同值），外加一个「别名属性」 */
const HTML = `<!doctype html><html><head><meta charset="utf-8"><title>testid 桩页</title></head>
<body>
  <h1>验证码页</h1>
  <div data-testid="captcha">请输入下方验证码</div>
  <div data-testid="captcha-other">干扰项</div>
  <div data-test-id="captcha">旧别名（1.41.1 起不认）</div>
  <input id="code" />
</body></html>`;

function startStub() {
  return new Promise((resolve) => {
    const state = { reqs: 0 };
    const server = http.createServer((req, res) => {
      state.reqs += 1;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(HTML);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, state }));
  });
}

(async () => {
  // ---- 前置守卫（都在起应用之前：缺依赖时不该先花 40 秒等窗口）----
  if (!fs.existsSync(probe.EXE)) { console.log('✗ 找不到 electron'); process.exit(1); }
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) { console.log('✗ 没有 dist，先 npm run build:renderer'); process.exit(1); }
  if (!PW_DIR) {
    console.log('✗ 需要设置 PM_PW_DIR=<含 node_modules/playwright 的工作目录>（仓库里不留本机路径）');
    process.exit(1);
  }
  if (!fs.existsSync(path.join(PW_DIR, 'node_modules', 'playwright', 'cli.js'))) {
    console.log('✗ <PM_PW_DIR> 下没有 node_modules/playwright/cli.js —— 试跑找不到 Playwright，本脚本无法取证');
    process.exit(1);
  }
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
    console.log('⚠ 没设 PLAYWRIGHT_BROWSERS_PATH：子进程可能找不到 chromium（1.40 契约 §6 已实测）');
  }

  const stub = await startStub();
  const TARGET = `http://127.0.0.1:${stub.port}`;
  // SEC-07：工作目录只打目录名，不出现盘符绝对路径（这份 stdout 会被抄进交付文档）
  console.log(`桩站点：${TARGET}\nPlaywright 工作目录：${probe.shortPath(PW_DIR)}\n`);

  let handle = null;
  let client = null;
  try {
    // D4-5：端口给 0，真实端口从 DevToolsActivePort 读回；D4-7：数据目录与 profile 同一个临时根
    handle = await probe.launch({ prefix: 'pm-141-testid-' });
    client = await probe.attach(handle.wsUrl);

    // D4-6：attach 之后的**第一条**断言 —— 这个页面是我的（不然下面所有结论都是别人的）
    const own = await probe.assertOwnership(client, handle.dataDir);
    check('⓪ 页面归属：dataInfo().dataDir 与临时根相等，且 isCustom', own.ok === true, own.summary);

    await probe.sleep(1200);
    const { unlocked } = await probe.unlock(client);
    check('① 解锁进入主界面', unlocked === true);
    /*
     * 第二道隔离证据（1.41.1 SEC-02 保留，不改口径）：解锁会创建 vault.enc，
     * 它出现在临时根下才说明 PM_DATA_DIR 真的生效（只信"我传了环境变量"不够）。
     */
    check('①b 数据目录已隔离（vault 落在临时根，未触碰真实库）', probe.vaultInTempRoot(handle.ud));

    // 把工作目录写进 localStorage（试跑用它找 Playwright）
    await client.ev(`(() => { try { localStorage.setItem('pm.el.workDir', ${JSON.stringify(PW_DIR)}); } catch (e) {} return true; })()`);

    const deps = await client.ev(`(async () => await window.electronAPI.elDeps({ dir: ${JSON.stringify(PW_DIR)} }))()`);
    check('② 依赖探测：Playwright 可用', !!(deps && deps.success && deps.data && deps.data.ready), JSON.stringify(deps && deps.data).slice(0, 200));

    /* ---------------- 核心：几种写法各跑一次试跑 ---------------- */
    const run = async (locator, label) => {
      const r = await client.ev(`(async () => await window.electronAPI.elTrialRun({
        dir: ${JSON.stringify(PW_DIR)},
        url: ${JSON.stringify(TARGET)},
        accountAlias: '',
        items: [{ kind: 'testid', locator: ${JSON.stringify(locator)}, name: ${JSON.stringify(label)} }],
        timeoutMs: 60000,
      }))()`);
      const row = r && r.data && Array.isArray(r.data.results) ? r.data.results[0] : null;
      return { ok: !!(r && r.success), row, raw: JSON.stringify(r).slice(0, 300) };
    };
    const hitsOf = (r) => (r && r.row ? r.row.hit : null);

    const byValue = await run('captcha', '值写法');
    check('③ 填值 `captcha` → 试跑命中 1 个',
      !!(byValue.ok && byValue.row && byValue.row.hit === 1),
      byValue.row ? `hit=${byValue.row.hit} trial=${byValue.row.trial}` : byValue.raw);

    // K-15：无引号写法也是合法 CSS（`[data-testid=captcha]`），归一同理应命中
    const byUnquoted = await run('[data-testid=captcha]', '选择器写法（无引号）');
    check('③b 填 `[data-testid=captcha]`（无引号）→ 试跑命中 1 个',
      !!(byUnquoted.ok && byUnquoted.row && byUnquoted.row.hit === 1),
      byUnquoted.row ? `hit=${byUnquoted.row.hit} trial=${byUnquoted.row.trial}` : byUnquoted.raw);

    const bySelector = await run('[data-testid="captcha"]', '选择器写法');
    check('④ 填选择器 `[data-testid="captcha"]` → 试跑命中 1 个（1.41.0 归一后）',
      !!(bySelector.ok && bySelector.row && bySelector.row.hit === 1),
      bySelector.row ? `hit=${bySelector.row.hit} trial=${bySelector.row.trial}` : bySelector.raw);

    /*
     * K-15 ①：⑤ 原来是「两边相等」—— 双方都是 0 也能过（假绿）。
     * 现在要求**每种写法都恰好命中 1 个且彼此相等**，把「一起错」这条路堵死。
     */
    const trio = [hitsOf(byValue), hitsOf(byUnquoted), hitsOf(bySelector)];
    check('⑤ 三种写法都命中 1 个且相等（归一生效的直接证据）',
      trio.every((h) => h === 1) && trio[0] === trio[2] && trio[1] === trio[2],
      `值=${trio[0]} 无引号=${trio[1]} 选择器=${trio[2]}`);

    /*
     * K-15 ②：`data-test-id`（旧别名）**不该被认**。
     * 1.41.1 已裁定不做别名兼容（显式拦截优于静默猜测），所以这里期望 0 命中；
     * 若将来改为拦截，本断言接受「非 ok」，但要在输出里说明原因（下方 extra 里带 reason）。
     */
    const byAlias = await run('[data-test-id="captcha"]', '旧别名 data-test-id');
    const aliasRejected = !byAlias.ok;
    const aliasZero = !!(byAlias.row && byAlias.row.hit === 0);
    check('⑤b `[data-test-id="captcha"]` → 不认旧别名：0 命中或被显式拒绝',
      aliasRejected || aliasZero,
      `${aliasRejected ? '被拒绝' : `hit=${byAlias.row && byAlias.row.hit}`}`
      + '｜原因：1.41.1 裁定不做 data-test-id 别名兼容，该串按属性值处理 → 桩页没有这个值的 data-testid，故 0 命中');

    // 反证：故意填一个不存在的值 → 必须 0 命中（证明不是"恒命中"）
    const byMiss = await run('captcha-nope', '不存在的值');
    check('⑥ 反证：填不存在的值 → 0 命中（不是恒命中）',
      !!(byMiss.ok && byMiss.row && byMiss.row.hit === 0),
      byMiss.row ? `hit=${byMiss.row.hit}` : byMiss.raw);
  } catch (e) {
    fail += 1;
    console.log(`✗ ${(e && e.message) || e}`);
  } finally {
    // D4-4：固定顺序收尾（ws.close → kill 进程树 → server.close → 删临时根），失败计 fail
    const done = await probe.cleanup({ client, child: handle && handle.child, server: stub.server, ud: handle && handle.ud });
    if (!done.ok) { fail += 1; console.log(`✗ 收尾未干净：${done.error}`); }
    else console.log('✓ 收尾：进程树已退出、临时目录已删除');

    const residue = probe.residueOf(['pm-141-testid-', 'pm-141-hitauth-', 'pm-pom-', 'pm-modal-', 'pm-probe-']);
    console.log(`临时目录残留自检：${residue.map((r) => `${r.prefix}${r.count}`).join(' · ')}`);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
})();
