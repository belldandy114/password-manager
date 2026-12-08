/**
 * 1.41.0 · 真机闭环（点验 + 体检）：上一轮把这两条记为「未验证」，这里补齐。
 *
 * 判据分别是：
 *   - 点验 `el:hit-test`：testid 两种写法都要 `found=true / total=1`，不存在的值要 `found=false`；
 *     点验是 CDP 直连浏览器，与试跑的 Playwright 是**两条实现**，所以必须单独证一次（不能拿试跑结果推断）。
 *   - 体检 `el:auth-check`：有已登录特征（`[data-user]`）的页面要判 `logged-in/criterion-hit`
 *     （1.40 ADR-6 的第 2.5 步：没配 criterion 也靠内置特征命中）；
 *     没有任何特征的页面要判 `logged-out`，不能是 `unknown`。
 *
 * 跑法：
 *   PLAYWRIGHT_BROWSERS_PATH=<浏览器目录> PM_PW_DIR=<含 node_modules/playwright 的工作目录> \
 *     node scripts/verify-141-hit-auth.js
 *   （PM_PW_DIR 必须显式给：仓库公开，脚本里不留本机绝对路径）
 *
 * 1.41.2（评审 Q1 / 契约 D4-* / SEC-06）：启动、端口、归属、杀进程、清临时目录走
 * `scripts/lib/probe-app.js`；`PM_PW_DIR` 守卫**前置到起应用之前**（原来要到 ⑥⑦⑧ 才因空 dir 假红）。
 *
 * 退出码：0 = 全绿；1 = 任一断言失败。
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

const PLAIN = `<!doctype html><html><head><meta charset="utf-8"><title>普通页</title></head>
<body><h1>普通页</h1>
  <div data-testid="captcha">验证码元素</div>
  <div data-testid="captcha-other">干扰项</div>
</body></html>`;

/** 带「已登录特征」的页面：`[data-user]` 命中 SIGNED_IN_MARKER_SELECTOR */
const SIGNED = `<!doctype html><html><head><meta charset="utf-8"><title>已登录页</title></head>
<body><h1>工作台</h1>
  <div data-user="alice">alice</div>
  <div data-logout>退出</div>
</body></html>`;

function startStub() {
  return new Promise((resolve) => {
    const state = { reqs: [] };
    const server = http.createServer((req, res) => {
      state.reqs.push(String(req.url || ''));
      const body = String(req.url || '').indexOf('/signed') >= 0 ? SIGNED : PLAIN;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, state }));
  });
}

(async () => {
  /*
   * SEC-06：`PM_PW_DIR` 守卫必须**前置于 `startStub()` 与起应用**（与 verify-141-testid.js 一致）。
   * 原来没有这道闸：空 dir 一路跑到第 ⑥⑦⑧ 条才因体检起不了浏览器假红 ——
   * 用户看到的是「体检判据不对」，真实原因是环境没给，属误导性结论。
   */
  if (!fs.existsSync(probe.EXE)) { console.log('✗ 找不到 electron'); process.exit(1); }
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) { console.log('✗ 没有 dist，先 npm run build:renderer'); process.exit(1); }
  if (!PW_DIR) {
    console.log('✗ 需要设置 PM_PW_DIR=<含 node_modules/playwright 的工作目录>（仓库里不留本机路径）');
    process.exit(1);
  }
  if (!fs.existsSync(path.join(PW_DIR, 'node_modules', 'playwright', 'cli.js'))) {
    console.log('✗ <PM_PW_DIR> 下没有 node_modules/playwright/cli.js —— 体检找不到 Playwright，本脚本无法取证');
    process.exit(1);
  }
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH) console.log('⚠ 没设 PLAYWRIGHT_BROWSERS_PATH（体检起浏览器可能失败）');

  const stub = await startStub();
  const TARGET = `http://127.0.0.1:${stub.port}`;
  console.log(`桩站点：${TARGET}/plain（无特征） · ${TARGET}/signed（有 data-user）\n`);
  console.log(`Playwright 工作目录：${probe.shortPath(PW_DIR)}\n`);

  let handle = null;
  let client = null;
  try {
    handle = await probe.launch({ prefix: 'pm-141-hitauth-' });
    client = await probe.attach(handle.wsUrl);

    // D4-6：归属断言在一切功能断言之前
    const own = await probe.assertOwnership(client, handle.dataDir);
    check('⓪ 页面归属：dataInfo().dataDir 与临时根相等，且 isCustom', own.ok === true, own.summary);

    await probe.sleep(1200);
    const { unlocked } = await probe.unlock(client);
    check('① 解锁进入主界面', unlocked === true);
    // 1.41.1（评审 SEC-02）：数据目录隔离的文件系统事实（详见 verify-141-testid.js 同条注释）
    check('①b 数据目录已隔离（vault 落在临时根，未触碰真实库）', probe.vaultInTempRoot(handle.ud));

    /* ================= 点验（el:hit-test，CDP 通道） ================= */
    const hit = async (locator, label) => {
      const r = await client.ev(`(async () => await window.electronAPI.elHitTest({
        op: 'verify',
        kind: 'testid',
        locator: ${JSON.stringify(locator)},
        url: ${JSON.stringify(TARGET + '/plain')},
        timeoutMs: 45000,
      }))()`);
      const h = r && r.data && r.data.hit ? r.data.hit : null;
      return { ok: !!(r && r.success), hit: h, raw: JSON.stringify(r).slice(0, 220) };
    };

    const h1 = await hit('captcha', '值写法');
    check('② 点验：填值 `captcha` → found=true / total=1',
      !!(h1.ok && h1.hit && h1.hit.found === true && h1.hit.total === 1),
      h1.hit ? `found=${h1.hit.found} total=${h1.hit.total} reason=${h1.hit.reason}` : h1.raw);

    const h2 = await hit('[data-testid="captcha"]', '选择器写法');
    check('③ 点验：填选择器 `[data-testid="captcha"]` → 同样命中 1 个（归一在点验侧也生效）',
      !!(h2.ok && h2.hit && h2.hit.found === true && h2.hit.total === 1),
      h2.hit ? `found=${h2.hit.found} total=${h2.hit.total} reason=${h2.hit.reason}` : h2.raw);

    const h3 = await hit('captcha-nope', '不存在的值');
    check('④ 点验反证：不存在的值 → found=false（不是恒命中）',
      !!(h3.ok && h3.hit && h3.hit.found === false),
      h3.hit ? `found=${h3.hit.found} total=${h3.hit.total} reason=${h3.hit.reason}` : h3.raw);

    /*
     * 1.41.1（评审 K-02）直接验收：`[data-testid=" "]` 归一后是空串。
     *
     * 修之前：主进程判空在归一**之前** → 空串一路进到页内脚本 →
     * `byAttr` 的 `if (!want) return all` 返回**所有**带 data-testid 的元素 →
     * 点验报 `found:true / total:2`（桩页正好有 2 个 testid 元素）。
     * 那是假绿：定位器是空的，结论却是「命中」。
     *
     * 修之后：归一再判空 → `empty-locator`；即使漏到页内，`byAttr` 也只会返回 []。
     * 所以这条断言同时钉住两道闸。
     */
    const h4 = await hit('[data-testid=" "]', '归一后为空的 testid');
    const h4IsEmptyLocator = !h4.ok && (h4.raw.indexOf('empty-locator') >= 0);
    const h4IsZeroHit = !!(h4.hit && h4.hit.found === false && h4.hit.total === 0);
    check('④b 反证：`[data-testid=" "]` 归一成空 → 拒绝或 0 命中（绝不能是「命中全部」）',
      h4IsEmptyLocator || h4IsZeroHit,
      h4.hit ? `found=${h4.hit.found} total=${h4.hit.total} reason=${h4.hit.reason}` : h4.raw);

    // 收掉点验会话（不然后面体检会被浏览器进程干扰）
    const stopped = await client.ev(`(async () => await window.electronAPI.elHitTest({ op: 'stop' }))()`);
    check('⑤ 点验会话已关闭', !!(stopped && stopped.success), JSON.stringify(stopped).slice(0, 120));
    await probe.sleep(1500);

    /* ================= 体检（el:auth-check） ================= */
    const auth = await client.ev(`(async () => await window.electronAPI.elAuthCheck({
      dir: ${JSON.stringify(PW_DIR)},
      url: ${JSON.stringify(TARGET + '/signed')},
      accountAlias: '',
      timeoutMs: 60000,
      createBucket: true,
    }))()`);
    const av = auth && auth.data ? auth.data : null;
    check('⑥ 体检：页面有 `[data-user]`（内置已登录特征）→ 判 logged-in',
      !!(auth && auth.success && av && av.verdict === 'logged-in'),
      av ? `verdict=${av.verdict} reason=${av.reason} msg=${String(av.message).slice(0, 40)}` : JSON.stringify(auth).slice(0, 220));

    check('⑦ 体检：reason = criterion-hit（1.40 ADR-6 第 2.5 步：没配 criterion 也认内置特征）',
      !!(av && av.reason === 'criterion-hit'),
      av ? `reason=${av.reason}` : '(无回执)');

    const auth2 = await client.ev(`(async () => await window.electronAPI.elAuthCheck({
      dir: ${JSON.stringify(PW_DIR)},
      url: ${JSON.stringify(TARGET + '/plain')},
      accountAlias: '',
      timeoutMs: 60000,
      createBucket: true,
    }))()`);
    const av2 = auth2 && auth2.data ? auth2.data : null;
    /*
     * 期望值是 `unknown/no-criterion`，不是 `logged-out` —— 这是 1.40 ADR-6 七步求值的**第 6 步**
     * （「其余 → 判断不了」）。`/plain` 既没有密码框、也没有已登录特征、pathname 又不像登录页，
     * 三条证据都不存在时判 `logged-out` 才是假红；「判断不了」是正确结论。
     * 这一条同时是第 ⑦ 条的反证：同一套判据在无特征页上确实会退到 unknown，不是恒 logged-in。
     */
    check('⑧ 体检：无任何登录特征且 URL 不像登录页 → unknown/no-criterion（判不了，不假红）',
      !!(auth2 && auth2.success && av2 && av2.verdict === 'unknown' && av2.reason === 'no-criterion'),
      av2 ? `verdict=${av2.verdict} reason=${av2.reason}` : JSON.stringify(auth2).slice(0, 220));
  } catch (e) {
    fail += 1;
    console.log(`✗ ${(e && e.message) || e}`);
  } finally {
    const done = await probe.cleanup({ client, child: handle && handle.child, server: stub.server, ud: handle && handle.ud });
    if (!done.ok) { fail += 1; console.log(`✗ 收尾未干净：${done.error}`); }
    else console.log('✓ 收尾：进程树已退出、临时目录已删除');

    const residue = probe.residueOf(['pm-141-testid-', 'pm-141-hitauth-', 'pm-pom-', 'pm-modal-', 'pm-probe-']);
    console.log(`临时目录残留自检：${residue.map((r) => `${r.prefix}${r.count}`).join(' · ')}`);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
})();
