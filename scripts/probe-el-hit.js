/**
 * 元素库 → 点验（`el:hit-test`）真机探针：逐条验 + 多命中收窄建议条。
 *
 * 跑法：
 *   PM_PROBE_NO_SANDBOX=1 node scripts/probe-el-hit.js      # 无沙箱（仅排障）
 *   node scripts/probe-el-hit.js                            # 出厂配置
 *
 * 为什么要有这条脚本（1.43.0 的取证需求）：
 *   单测能覆盖 `HIT_SCRIPT` 的页内逻辑（stub DOM），但覆盖不到「真 Chrome + 真 CDP +
 *   主进程会话复用 + 面板来源判断」这条链。用户报的「只会检验第一个，后面都不行」
 *   只有在真机上跑一遍 8 条元素才能定性：
 *     · 第 2 条之后 `success:false` + `not-in-vault` → 来源判断错（面板把草稿当库里的）；
 *     · 每条都 `unsupported` → pw 链不支持（录制器产出的元素几乎都是 pw）；
 *     · 只有第一条 `ok`、其余 `not-found` → 会话/导航问题。
 *
 * 判据（脚本自己会打印，不需要人肉比对）：
 *   1. 8 条元素的 `reason` 逐条打印，会话 `sessionId` 必须**全程一致**（说明窗口被复用）；
 *   2. 多命中那条的 `highlighted` 必须等于 `total`（命中 2 就画 2 个框）；
 *   3. 面板级：点「依次校验全部」后 `data-hit-state` 不得停在第 1 条；
 *      选中多命中元素后必须出现 `[data-hit-suggest]` 收窄建议条。
 *
 * 数据安全：`wsSet('pomPages')` 是整表覆盖 —— 必须先过归属断言，且退出时由
 * `probe.cleanup()` 自动还原原表（SEC-R3-10）。
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const probe = require('./lib/probe-app');

const HTML = `<!doctype html><html><head><meta charset="utf-8"><title>probe app</title></head>
<body>
  <header><a href="/home" id="home-link">首页</a></header>
  <main>
    <h1 id="title">测试后台</h1>
    <form id="f">
      <label for="account">账号</label><input id="account" name="account" placeholder="请输入账号" />
      <label for="pwd">密码</label><input id="pwd" name="pwd" type="password" placeholder="请输入密码" />
      <button id="login" type="button">登录</button>
    </form>
    <p><a href="/forgot" id="forgot">忘记密码</a></p>
    <ul id="list"><li>人事档案</li><li>薪酬核算</li></ul>
    <div data-testid="captcha">验证码</div>
  </main>
</body></html>`;

const PAGE = {
  id: 'probe-hit',
  name: '探针页',
  baseUrl: '',
  className: 'ProbePage',
  note: '',
  updatedAt: '2026-12-09T02:00:00.000Z',
  elements: [
    { id: 'h1', name: '账号', locator: '#account', kind: 'css', source: 'manual' },
    { id: 'h2', name: '密码', locator: '#pwd', kind: 'css', source: 'manual' },
    { id: 'h3', name: '登录按钮', locator: 'button', role: '登录', kind: 'role', source: 'manual' },
    { id: 'h4', name: '忘记密码', locator: '忘记密码', kind: 'text', source: 'manual' },
    { id: 'h5', name: '验证码', locator: 'captcha', kind: 'testid', source: 'manual' },
    { id: 'h6', name: '列表项链', locator: "page.getByRole('listitem').filter({ hasText: '人事档案' })", kind: 'pw', source: 'paste' },
    { id: 'h7', name: '全部列表项', locator: 'li', kind: 'css', source: 'manual' },
    { id: 'h8', name: '不存在的元素', locator: '#nope', kind: 'css', source: 'manual' },
  ],
};

(async () => {
  let handle = null;
  let client = null;
  let server = null;
  let exitCode = 0;
  try {
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(HTML);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/app`;
    PAGE.baseUrl = base;
    console.log('测试页：', base);

    handle = await probe.launch({ prefix: 'pm-hit-' });
    client = await probe.attach(handle.wsUrl, { page: true });
    const own = await probe.assertOwnership(client, handle.dataDir);
    console.log('✓ 归属：', own.summary);
    await probe.sleep(1000);
    const { unlocked } = await probe.unlock(client);
    if (!unlocked) throw new Error('解锁失败');
    if (!probe.vaultInTempRoot(handle.ud)) throw new Error('PM_DATA_DIR 未生效');
    const seeded = await probe.seedPomPages(client, [PAGE]);
    console.log('种子：', JSON.stringify(seeded));

    // 逐条点验（走的是面板同一条 IPC）
    const results = await client.ev(`(async () => {
      const out = [];
      for (const el of ${JSON.stringify(PAGE.elements)}) {
        const r = await window.electronAPI.elHitTest({ op: 'verify', url: ${JSON.stringify(base)}, pageId: 'probe-hit', elementId: el.id });
        out.push({ id: el.id, kind: el.kind, ok: !!(r && r.success), error: r && r.error, code: r && r.code,
          reason: r && r.data && r.data.hit ? r.data.hit.reason : (r && r.reason),
          total: r && r.data && r.data.hit ? r.data.hit.total : null,
          highlighted: r && r.data ? r.data.highlighted : null,
          sessionOpen: r && r.data && r.data.session ? r.data.session.open : null,
          sessionId: r && r.data && r.data.session ? r.data.session.sessionId : '',
          port: r && r.data && r.data.session ? r.data.session.port : 0 });
      }
      // 再跑一遍第一条，验证「回头验第一条还灵不灵」
      const again = await window.electronAPI.elHitTest({ op: 'verify', url: ${JSON.stringify(base)}, pageId: 'probe-hit', elementId: 'h1' });
      out.push({ id: 'h1-again', ok: !!(again && again.success), error: again && again.error,
        reason: again && again.data && again.data.hit ? again.data.hit.reason : (again && again.reason),
        total: again && again.data && again.data.hit ? again.data.hit.total : null,
        sessionId: again && again.data && again.data.session ? again.data.session.sessionId : '' });
      const st = await window.electronAPI.elHitTest({ op: 'status' });
      return { out, status: st && st.data ? st.data.session : null };
    })()`);
    console.log(JSON.stringify(results, null, 2));

    // 点验浏览器窗口是不是还活着：直接问它的 /json/list
    const port = (results && results.status && results.status.port) || 0;
    if (port) {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      console.log('点验浏览器页面数：', list.filter((t) => t.type === 'page').length, list.map((t) => t.url).slice(0, 3));
    }
    await client.ev(`window.electronAPI.elHitTest({ op: 'stop' })`);

    // 面板级复核：打开元素库 → 展开「点验」→ 点「依次校验全部」→ 截图看建议条
    await probe.openElementLib(client);
    const expanded = await client.ev(`(() => {
      const s = document.querySelector('.el-hit');
      let clicks = 0;
      // 组体隐藏就点头把它展开（默认展开时不要点，点了会收起来 —— 上一版就踩了这个）
      for (let i = 0; i < 2 && s && s.closest('[hidden]'); i += 1) {
        const heads = [...document.querySelectorAll('.el-grp-head button, .el-grp-head .pnl-head')];
        const hit = heads.find((h) => (h.textContent || '').includes('点验'));
        if (!hit) break;
        hit.click();
        clicks += 1;
      }
      return { clicks, hidden: s ? !!s.closest('[hidden]') : null };
    })()`);
    console.log('展开点验组：', JSON.stringify(expanded));
    await probe.sleep(600);
    const ran = await client.ev(`(() => { const b=document.querySelector('[data-el-hit="all"]'); if (b) b.click(); return !!b; })()`);
    console.log('点击依次校验全部：', ran);
    await probe.sleep(6000);
    // 再单独验一条「命中 2 个」的元素，看收窄建议条
    const single = await client.ev(`(() => {
      const sel = document.querySelector('select.el-hit-pick');
      if (!sel) return { ok: false };
      sel.value = 'h7';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: sel.value };
    })()`);
    await probe.sleep(300);
    await client.ev(`(() => { const b=document.querySelector('[data-el-hit="run"]'); if (b) b.click(); return !!b; })()`);
    await probe.sleep(3000);
    console.log('单选：', JSON.stringify(single));
    const scrolled = await client.ev(`(() => {
      const s = document.querySelector('.el-hit');
      if (!s) return { ok: false };
      const hidden = s.closest('[hidden]') ? true : false;
      let p = s.parentElement;
      while (p && p.scrollHeight <= p.clientHeight + 4) p = p.parentElement;
      if (p) {
        const top = s.getBoundingClientRect().top - p.getBoundingClientRect().top + p.scrollTop;
        p.scrollTop = Math.max(0, top - 80);
      }
      return { ok: true, hidden, scroller: p ? String(p.className).slice(0, 40) : '', scrollTop: p ? p.scrollTop : -1 };
    })()`);
    console.log('滚动到面板：', JSON.stringify(scrolled));
    await probe.sleep(500);
    fs.mkdirSync(path.join(probe.ROOT, '.tmp-shots'), { recursive: true });
    await client.shot(path.join(probe.ROOT, '.tmp-shots', 'hit-panel.png'));
    const panel = await client.ev(`(() => {
      const s = document.querySelector('.el-hit');
      if (!s) return null;
      return {
        state: s.getAttribute('data-hit-state'),
        verdict: (s.querySelector('[data-hit-verdict]') || {}).textContent,
        facts: (s.querySelector('[data-hit-facts]') || {}).textContent,
        suggest: !!s.querySelector('[data-hit-suggest]'),
        narrows: [...s.querySelectorAll('[data-hit-narrow]')].map((b) => b.textContent),
        summary: (s.querySelector('[data-hit-summary]') || {}).textContent,
      };
    })()`);
    console.log('面板：', JSON.stringify(panel, null, 2));
  } catch (e) {
    exitCode = 1;
    console.log('✗', (e && e.message) || e);
  } finally {
    const done = await probe.cleanup({ client, child: handle && handle.child, ud: handle && handle.ud, server });
    console.log(done.ok ? '✓ 收尾' : `✗ 收尾：${done.error}`);
    try { server.close(); } catch { /* ignore */ }
  }
  process.exit(exitCode);
})();
