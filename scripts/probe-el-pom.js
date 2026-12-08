/**
 * 元素库 → POM 生成真机探针：点「生成 POM」，把界面真实产出抓回来。
 * 跑法：node scripts/probe-el-pom.js
 *
 * 1.41.2（评审 Q1 / 契约 D4-*）：启动/端口/归属/杀进程/清临时目录走 `scripts/lib/probe-app.js`；
 * `wsSet('pomPages')` 是**整表覆盖**，所以必须先过归属断言（dataInfo().dataDir 相等）再写库。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const probe = require('./lib/probe-app');

const ROOT = probe.ROOT;
const OUT = path.join(ROOT, 'docs', '证据-元素库-probe');

const PAGE = {
  id: 'probe-login',
  name: '登录页',
  baseUrl: 'https://example.com/login',
  className: 'LoginPage',
  note: '',
  updatedAt: '2026-12-07T02:00:00.000Z',
  elements: [
    { id: 'e1', name: '账号输入框', locator: '#account', kind: 'css', source: 'manual' },
    { id: 'e2', name: '密码输入框', locator: '#password', kind: 'css', source: 'manual' },
    { id: 'e3', name: '登录按钮', locator: 'button', role: '登录', kind: 'role', source: 'paste' },
    { id: 'e4', name: '记住我', locator: '记住登录状态', kind: 'text', source: 'paste' },
    { id: 'e5', name: '邮箱占位', locator: '请输入企业邮箱', kind: 'placeholder', source: 'paste' },
    { id: 'e6', name: '忘记密码链接', locator: '忘记密码', kind: 'label', source: 'manual' },
    { id: 'e7', name: '验证码图片', locator: '[data-testid="captcha"]', kind: 'testid', source: 'manual' },
    { id: 'e8', name: '提示文案', locator: '请先阅读协议', kind: 'title', source: 'manual' },
    { id: 'e9', name: '带过滤链', locator: "page.getByRole('listitem').filter({ hasText: '人事档案' })", kind: 'pw', source: 'paste' },
  ],
};

(async () => {
  let handle = null;
  let client = null;
  let exitCode = 0;
  try {
    if (!fs.existsSync(probe.EXE)) { console.error('✗ 没有 electron（先跑 npm ci）'); process.exit(1); }
    fs.mkdirSync(OUT, { recursive: true });

    handle = await probe.launch({ prefix: 'pm-pom-' });
    client = await probe.attach(handle.wsUrl, { page: true });

    // D4-6：归属断言先行 —— 下面的 wsSet 是整表覆盖，打错地方会清掉真实元素库
    const own = await probe.assertOwnership(client, handle.dataDir);
    console.log(`✓ 页面归属：${own.summary}`);

    await probe.sleep(1200);
    const { unlocked } = await probe.unlock(client);
    if (!unlocked) throw new Error('解锁失败（没出现 .nav-item）');

    /*
     * 第二道隔离证据（1.41.1 SEC-02 保留）：解锁会建出 vault.enc。
     * 只信「我传了 PM_DATA_DIR」不够，要看文件系统事实。
     */
    if (!probe.vaultInTempRoot(handle.ud)) {
      throw new Error('PM_DATA_DIR 未生效（vault 不在临时根）：为避免整表覆盖真实元素库，本脚本中止');
    }

    const seeded = await probe.seedPomPages(client, [PAGE]);
    console.log(`种子：ok=${seeded.ok}${seeded.error ? ` err=${seeded.error}` : ''}`);

    const ready = await probe.openElementLib(client);
    console.log('元素库渲染:', ready);

    // 点「生成 POM」
    const clicked = await client.ev(`(() => { const b=document.querySelector('[data-el="generate-pom"]'); if(b) b.click(); return !!b; })()`);
    console.log('点击生成 POM:', clicked);
    const got = await client.waitFor(`!!document.querySelector('[data-el="generated"], .gen-files, pre, .code-block')`, 10000);
    console.log('生成结果面板出现:', got);
    await probe.sleep(1500);
    await client.shot(path.join(OUT, '10-pom-generated.png'));

    const dump = await client.ev(`(() => {
      // 生成结果面板：优先找「GeneratedFiles」渲染出的 Java 文本
      const texts = [];
      document.querySelectorAll('pre, code, textarea').forEach(el => {
        const t = (el.value || el.textContent || '');
        if (t && t.length > 40) texts.push({ tag: el.tagName.toLowerCase(), cls: String(el.className||'').slice(0,40), len: t.length, head: t.slice(0, 200) });
      });
      const genErr = document.querySelector('[data-el="gen-error"], .dev-banner.is-error');
      const bodyText = document.body.innerText;
      const idx = bodyText.indexOf('package pages');
      return {
        genErr: genErr ? genErr.innerText.slice(0, 300) : null,
        preBlocks: texts,
        javaText: idx >= 0 ? bodyText.slice(idx, idx + 4000) : null,
        // 元素表里 role 元素的可访问名列是否渲染
        roleCell: [...document.querySelectorAll('tbody tr')].map(tr => tr.innerText.replace(/\\s+/g, ' ').slice(0, 90)),
      };
    })()`);

    const rep = [];
    rep.push('# 元素库 → POM 生成真机产出');
    rep.push('');
    rep.push('## 生成错误横幅');
    rep.push(dump.genErr ? dump.genErr : '（无）');
    rep.push('');
    rep.push('## 元素表行（innerText）');
    (dump.roleCell || []).forEach((r) => rep.push('- ' + r));
    rep.push('');
    rep.push('## 生成物文本块');
    (dump.preBlocks || []).forEach((p) => rep.push(`- <${p.tag} class="${p.cls}"> len=${p.len}: ${p.head}`));
    rep.push('');
    rep.push('## 抓到的 Java 正文');
    rep.push('```java');
    rep.push(dump.javaText || '（没抓到 package pages，可能生成结果不在 innerText 里）');
    rep.push('```');
    const txt = rep.join('\n');
    fs.writeFileSync(path.join(OUT, 'pom-output.md'), txt, 'utf8');
    console.log(txt);
  } catch (e) {
    exitCode = 1;
    console.log(`✗ ${(e && e.message) || e}`);
  } finally {
    const done = await probe.cleanup({ client, child: handle && handle.child, ud: handle && handle.ud });
    if (!done.ok) { exitCode = 1; console.log(`✗ 收尾未干净：${done.error}`); }
    else console.log('✓ 收尾：进程树已退出、临时目录已删除');
  }
  process.exit(exitCode);
})();
