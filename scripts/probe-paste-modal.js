/**
 * 取证：左栏 `position: sticky` 之后，粘贴导入弹窗在**真实浏览器**里会不会被左栏盖住。
 *
 * 背景：`ui-geometry` 的 [fixed-covers-text] 判据把 `position: sticky` 也归成 fixed 类元素，
 * 于是报了 `section.pnl 覆盖 <span>"粘贴导入元素"` 1 条新红（paste-dialog 面 71 → 72）。
 * 快照是静态 DOM + 样式重算，不跑真实层叠；所以这里用真机点击 + 截图取一次原始事实，
 * 再决定「改实现」还是「登记豁免（附真机截图作证）」。
 *
 * 跑法：node scripts/probe-paste-modal.js
 *
 * 1.41.2（评审 Q1 / 契约 D4-*）：启动/端口/归属/杀进程/清临时目录走 `scripts/lib/probe-app.js`。
 * 同时修掉本文件 1.41.1 遗留的两个坑：隔离失败分支里调用了不存在的 `killApp`（ReferenceError，
 * 真发生时反而把现场搞脏），以及 `wsSet('pomPages')` 前没有归属断言。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const probe = require('./lib/probe-app');

const ROOT = probe.ROOT;
const OUT = path.join(ROOT, 'docs', '证据-元素库-probe');

const PAGE = { id: 'p1', name: '登录页', baseUrl: 'https://example.com/login', className: 'LoginPage', note: '', updatedAt: '2026-12-07T02:00:00.000Z', elements: [{ id: 'e1', name: '账号', locator: '#a', kind: 'css', source: 'manual' }] };

(async () => {
  let handle = null;
  let client = null;
  let exitCode = 0;
  try {
    if (!fs.existsSync(probe.EXE)) { console.error('✗ 没有 electron（先跑 npm ci）'); process.exit(1); }
    fs.mkdirSync(OUT, { recursive: true });

    handle = await probe.launch({ prefix: 'pm-modal-' });
    client = await probe.attach(handle.wsUrl, { page: true });

    // D4-6：归属断言先行（下面的 wsSet 是整表覆盖）
    const own = await probe.assertOwnership(client, handle.dataDir);
    console.log(`✓ 页面归属：${own.summary}`);

    await probe.sleep(1200);
    const { unlocked } = await probe.unlock(client);
    if (!unlocked) throw new Error('解锁失败（没出现 .nav-item）');

    // 第二道隔离证据（1.41.1 SEC-02 保留）：整表覆盖前必须确认写的是临时库
    if (!probe.vaultInTempRoot(handle.ud)) {
      throw new Error('PM_DATA_DIR 未生效（vault 不在临时根）：为避免整表覆盖真实元素库，本脚本中止');
    }

    const seeded = await probe.seedPomPages(client, [PAGE]);
    if (!seeded.ok) throw new Error(`种子写入失败：${seeded.error || '无回执'}`);

    await probe.openElementLib(client);

    // 打开粘贴导入弹窗
    await client.ev(`(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('粘贴导入')); if(b) b.click(); return !!b; })()`);
    await client.waitFor(`!!document.querySelector('.modal textarea')`, 8000);
    await probe.sleep(600);
    await client.shot(path.join(OUT, '04-paste-modal-over-sticky.png'));

    // 取像素级事实：弹窗与左栏的矩形 + 谁在上（用 elementFromPoint 采样弹窗文字所在点）
    const facts = await client.ev(`(() => {
      const px = (r) => [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
      const left = document.querySelector('#codetools-panel-pom .split > .pnl');
      const overlay = document.querySelector('.modal-overlay');
      const span = [...document.querySelectorAll('.modal span')].find(s => String(s.textContent || '').indexOf('粘贴导入元素') >= 0)
        || [...document.querySelectorAll('.modal *')].find(s => String(s.textContent || '').indexOf('粘贴导入元素') >= 0);
      let topAtSpan = null;
      if (span) {
        const r = span.getBoundingClientRect();
        const el = document.elementFromPoint(Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2));
        topAtSpan = el ? (el.tagName.toLowerCase() + '.' + String(el.className || '').split(' ')[0]) : 'null';
      }
      return {
        left: left ? { rect: px(left.getBoundingClientRect()), pos: getComputedStyle(left).position, z: getComputedStyle(left).zIndex } : null,
        overlay: overlay ? { rect: px(overlay.getBoundingClientRect()), z: getComputedStyle(overlay).zIndex } : null,
        span: span ? px(span.getBoundingClientRect()) : null,
        topAtSpan,
      };
    })()`);
    console.log(JSON.stringify(facts, null, 2));
    const notCovered = !!(facts && facts.topAtSpan && !String(facts.topAtSpan).startsWith('section'));
    console.log(notCovered
      ? '✓ 真机：弹窗文字位置的最顶层元素不是左栏 section → 不被盖住'
      : '✗ 真机：左栏确实盖住了弹窗文字');

    await client.ev(`(() => { const b=[...document.querySelectorAll('.modal button')].find(x=>/关闭|取消|×/.test(x.textContent)); if(b) b.click(); return !!b; })()`);
    await probe.sleep(300);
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
