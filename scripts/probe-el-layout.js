/**
 * 元素库页真机排版探针（本轮取证用，不是门禁脚本）
 *
 * 目的：用户反馈「元素库 → POM 还是有问题，UI 样式 / 内容排版不合要求」。
 * 只截静态 dist 看不出真实态，所以这里把应用真跑起来、造贴近真实的数据，
 * 然后**量**（字号分布 / 按钮高度 / 列宽 / 溢出 / 间距）并截整页图。
 *
 * 跑法：node scripts/probe-el-layout.js
 * 产出：docs/证据-元素库-probe/（png + layout.json + layout.txt）
 *
 * 1.41.2（评审 Q1 / 契约 D4-*）：启动/端口/归属/杀进程/清临时目录走 `scripts/lib/probe-app.js`；
 * 本文件原本没有「写库前确认数据目录已隔离」的闸，`wsSet('pomPages')` 是整表覆盖 —— 这一批补上。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const probe = require('./lib/probe-app');

const ROOT = probe.ROOT;
const OUT = path.join(ROOT, 'docs', '证据-元素库-probe');

/** 贴近真实的种子：多页面 + 覆盖全部 10 种 kind + 长名字 + 长定位器 */
const SEED_PAGES = [
  {
    id: 'probe-login',
    name: '登录页',
    baseUrl: 'https://example.com/login',
    className: 'LoginPage',
    note: '主要登录入口',
    updatedAt: '2026-12-07T02:00:00.000Z',
    elements: [
      { id: 'e1', name: '账号输入框', locator: '#account', kind: 'css', source: 'manual' },
      { id: 'e2', name: '密码输入框', locator: '#password', kind: 'css', source: 'manual' },
      { id: 'e3', name: '登录按钮', locator: 'button', role: '登录', kind: 'role', source: 'paste' },
      { id: 'e4', name: '记住我', locator: '记住登录状态（三十天内免登录）', kind: 'text', source: 'paste' },
      { id: 'e5', name: '邮箱占位', locator: '请输入企业邮箱地址', kind: 'placeholder', source: 'paste' },
      { id: 'e6', name: '忘记密码链接', locator: '忘记密码？点这里找回', kind: 'label', source: 'manual' },
      { id: 'e7', name: '验证码图片', locator: '[data-testid="captcha-image"]', kind: 'testid', source: 'manual' },
      {
        id: 'e8',
        name: '带过滤条件的整条链（录制产物）',
        locator: "page.getByRole('listitem').filter({ hasText: '人事档案' }).first()",
        kind: 'pw',
        source: 'paste',
      },
    ],
  },
  {
    id: 'probe-admin',
    name: '用户管理列表页（后台）',
    baseUrl: 'https://example.com/admin/users',
    className: 'AdminUsersPage',
    note: '',
    updatedAt: '2026-12-06T08:00:00.000Z',
    elements: [
      { id: 'a1', name: '搜索框', locator: '搜索用户', kind: 'placeholder', source: 'manual' },
      { id: 'a2', name: '用户表格', locator: 'table', role: '用户列表', kind: 'role', source: 'paste' },
    ],
  },
  { id: 'probe-empty', name: '空页面', baseUrl: '', className: '', note: '', updatedAt: '2026-12-05T08:00:00.000Z', elements: [] },
];

(async () => {
  let handle = null;
  let client = null;
  let exitCode = 0;
  try {
    if (!fs.existsSync(probe.EXE)) { console.error('✗ 没有 electron（先跑 npm ci）'); process.exit(1); }
    if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) { console.error('✗ 没有 dist，先 npm run build:renderer'); process.exit(1); }
    fs.mkdirSync(OUT, { recursive: true });

    handle = await probe.launch({ prefix: 'pm-probe-' });
    client = await probe.attach(handle.wsUrl, { page: true });

    // D4-6：归属断言先行（下面的 wsSet 是整表覆盖）
    const own = await probe.assertOwnership(client, handle.dataDir);
    console.log(`✓ 页面归属：${own.summary}`);

    await probe.sleep(1200);
    const { unlocked } = await probe.unlock(client);
    if (!unlocked) throw new Error('解锁失败（没出现 .nav-item）');

    // 写库之前确认隔离生效（第二道证据，1.41.1 SEC-02 口径保留）
    if (!probe.vaultInTempRoot(handle.ud)) {
      throw new Error('PM_DATA_DIR 未生效（vault 不在临时根）：为避免整表覆盖真实元素库，本脚本中止');
    }

    const seeded = await probe.seedPomPages(client, SEED_PAGES);
    console.log('种子:', JSON.stringify(seeded));

    const ready = await probe.openElementLib(client);
    console.log('元素库渲染:', ready);

    // ④ 截图：整页
    await client.shot(path.join(OUT, '01-elementlib-full.png'), true);
    await client.shot(path.join(OUT, '02-elementlib-viewport.png'));
    // 折叠组区（首屏之外）：滚到元素表下方再截一张，验组头高度与对齐
    await client.ev(`(() => { const el = document.querySelector('[data-pg-group="el-hit"]'); if (el) el.scrollIntoView({ block: 'start' }); return !!el; })()`);
    await probe.sleep(600);
    await client.shot(path.join(OUT, '03-elementlib-groups.png'));

    // ⑤ 量：字号 / 按钮 / 列宽 / 溢出 / 间距
    const layout = await client.ev(`(() => {
      const host = document.querySelector('.split') || document.body;
      const leftPanel = host.children[0];
      const rightCol = host.children[1];
      const px = (v) => Math.round(v * 100) / 100;
      const fs_ = (el) => px(parseFloat(getComputedStyle(el).fontSize));

      // 字号分布（元素库页范围内所有可见文本节点宿主元素）
      const sizeMap = new Map();
      const walk = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walk.nextNode())) {
        const t = (n.nodeValue || '').trim();
        if (!t) continue;
        const el = n.parentElement;
        if (!el) continue;
        const cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none') continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const k = fs_(el);
        if (!sizeMap.has(k)) sizeMap.set(k, { size: k, count: 0, samples: [] });
        const rec = sizeMap.get(k);
        rec.count += 1;
        if (rec.samples.length < 2) rec.samples.push(t.slice(0, 22));
      }
      const fontSizes = [...sizeMap.values()].sort((a, b) => b.count - a.count);

      // 按钮：高度 / 字号 / 内边距
      const buttons = [...host.querySelectorAll('button')].filter(b => {
        const r = b.getBoundingClientRect();
        const cs = getComputedStyle(b);
        return r.width > 0 && r.height > 0 && cs.display !== 'none';
      }).map(b => {
        const r = b.getBoundingClientRect();
        const cs = getComputedStyle(b);
        return {
          text: (b.textContent || '').trim().slice(0, 16),
          w: px(r.width), h: px(r.height), fs: fs_(b),
          pad: cs.padding, minH: cs.minHeight, height: cs.height,
        };
      });
      const btnHeights = {};
      buttons.forEach(b => { btnHeights[b.h] = (btnHeights[b.h] || 0) + 1; });

      // 表格：列宽与溢出
      const table = document.querySelector('#el-table, .el-table, .tbl');
      const tableInfo = table ? {
        scrollW: table.scrollWidth, clientW: table.clientWidth,
        overflowX: table.scrollWidth - table.clientWidth,
        cols: [...(table.querySelectorAll('thead th') || [])].map(th => ({
          label: (th.textContent || '').trim().slice(0, 12),
          w: px(th.getBoundingClientRect().width),
        })),
        rows: table.querySelectorAll('tbody tr').length,
      } : null;

      // 元素表内的输入框 / 下拉实际宽度（列宽不够就会挤在小框里）
      const cellInputs = table ? [...table.querySelectorAll('tbody input, tbody select')].map(i => {
        const r = i.getBoundingClientRect();
        return { tag: i.tagName.toLowerCase(), w: px(r.width), fs: fs_(i), value: String(i.value || '').slice(0, 18) };
      }) : [];

      // 溢出 / 裁切：文本被截断的元素
      const clipped = [...host.querySelectorAll('*')].filter(el => {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        const over = el.scrollWidth - el.clientWidth;
        const isNowrap = cs.whiteSpace === 'nowrap' || cs.textOverflow === 'ellipsis';
        return el.children.length === 0 && over > 1 && (isNowrap || cs.overflow === 'hidden');
      }).slice(0, 25).map(el => ({
        cls: String(el.className || '').slice(0, 40),
        text: (el.textContent || '').trim().slice(0, 28),
        w: px(el.clientWidth), scroll: px(el.scrollWidth),
        ov: getComputedStyle(el).textOverflow,
        ws: getComputedStyle(el).whiteSpace,
      }));

      // 页面级水平溢出
      const docOver = document.documentElement.scrollWidth - document.documentElement.clientWidth;

      // 折叠组头：高度 / 内边距 / 里面的 button 个数
      const groups = [...host.querySelectorAll('.el-grp, [class*="el-grp"]')].map(g => {
        const head = g.querySelector('.el-grp-head, [class*="grp-head"]') || g.firstElementChild;
        const r = head ? head.getBoundingClientRect() : null;
        const hcs = head ? getComputedStyle(head) : null;
        return {
          title: (head ? head.textContent : '').trim().slice(0, 34),
          h: r ? px(r.height) : 0,
          btns: head ? head.querySelectorAll('button').length : 0,
          groupId: g.getAttribute('data-pg-group') || '',
          borderBottom: hcs ? hcs.borderBottomWidth : '',
          headTag: head ? head.tagName.toLowerCase() : '',
        };
      });

      // 各区块间距（上下相邻 panel 的 gap）
      const secs = [...host.querySelectorAll('.el-grp, .dev-banner, .tool-inline, .el-note')].map(s => {
        const r = s.getBoundingClientRect();
        return { cls: String(s.className || '').slice(0, 26), top: px(r.top + window.scrollY), h: px(r.height) };
      }).sort((a, b) => a.top - b.top);

      return {
        viewport: { w: window.innerWidth, h: window.innerHeight },
        docOverflowX: docOver,
        split: {
          cls: String(host.className || ''),
          display: getComputedStyle(host).display,
          cols: getComputedStyle(host).gridTemplateColumns,
          gap: getComputedStyle(host).gap,
          rect: (() => { const r = host.getBoundingClientRect(); return { x: px(r.x), y: px(r.y), w: px(r.width), h: px(r.height) }; })(),
        },
        left: leftPanel ? (() => { const r = leftPanel.getBoundingClientRect(); return { x: px(r.x), y: px(r.y), w: px(r.width), h: px(r.height) }; })() : null,
        right: rightCol ? (() => { const r = rightCol.getBoundingClientRect(); return { x: px(r.x), y: px(r.y), w: px(r.width), h: px(r.height) }; })() : null,
        rowHeights: (() => {
          const tr = [...host.querySelectorAll('tbody tr')].slice(0, 6);
          return tr.map(r => px(r.getBoundingClientRect().height));
        })(),
        fontSizes,
        btnHeights,
        buttonsSample: buttons.slice(0, 40),
        table: tableInfo,
        cellInputs: cellInputs.slice(0, 14),
        clipped,
        groups,
        sections: secs.slice(0, 20),
        bodyScrollH: document.body.scrollHeight,
      };
    })()`);

    fs.writeFileSync(path.join(OUT, 'layout.json'), JSON.stringify(layout, null, 2), 'utf8');

    // 人读版
    const L = [];
    L.push('# 元素库页排版测量（真机）');
    L.push(`视口 ${layout.viewport.w}×${layout.viewport.h}｜页面高 ${layout.bodyScrollH}px｜水平溢出 ${layout.docOverflowX}px`);
    L.push('');
    L.push('## 0. 左右分栏');
    L.push(`.${layout.split.cls} display=${layout.split.display} cols=${layout.split.cols} gap=${layout.split.gap}`);
    L.push(`容器 x=${layout.split.rect.x} y=${layout.split.rect.y} w=${layout.split.rect.w}`);
    if (layout.left) L.push(`左栏 x=${layout.left.x} y=${layout.left.y} w=${layout.left.w} h=${layout.left.h}`);
    if (layout.right) L.push(`右栏 x=${layout.right.x} y=${layout.right.y} w=${layout.right.w} h=${layout.right.h}`);
    L.push(`表格行高: ${JSON.stringify(layout.rowHeights)}`);
    L.push('');
    L.push('## 1. 字号分布（元素库页可见文本）');
    L.push('| px | 出现次数 | 样例 |');
    L.push('|---|---|---|');
    layout.fontSizes.forEach((f) => L.push(`| ${f.size} | ${f.count} | ${f.samples.join(' / ')} |`));
    L.push('');
    L.push('## 2. 按钮高度分布');
    Object.entries(layout.btnHeights).sort((a, b) => b[1] - a[1]).forEach(([h, c]) => L.push(`- ${h}px × ${c}`));
    L.push('');
    L.push('### 2b. 非 34px 按钮明细（高度档位不一致的元凶）');
    (layout.buttonsSample || []).filter((b) => b.h !== 34).forEach((b) => L.push(`- h=${b.h} w=${b.w} fs=${b.fs} pad=${b.pad} minH=${b.minH} :: 「${b.text}」`));
    L.push('');
    L.push('## 3. 元素表');
    if (layout.table) {
      L.push(`行数 ${layout.table.rows}｜scrollW ${layout.table.scrollW} clientW ${layout.table.clientW} → 溢出 ${layout.table.overflowX}px`);
      L.push('| 列 | 宽 |');
      L.push('|---|---|');
      layout.table.cols.forEach((c) => L.push(`| ${c.label} | ${c.w} |`));
    } else L.push('（没找到表）');
    L.push('');
    L.push('## 4. 表格内输入控件实际宽度');
    layout.cellInputs.forEach((i) => L.push(`- ${i.tag} w=${i.w} fs=${i.fs} value=${i.value}`));
    L.push('');
    L.push('## 5. 被裁切/溢出的文本');
    if (!layout.clipped.length) L.push('（无）');
    layout.clipped.forEach((c) => L.push(`- [${c.w} < ${c.scroll}] ${c.cls} :: ${c.text} (ov=${c.ov}, ws=${c.ws})`));
    L.push('');
    L.push('## 6. 折叠组头');
    layout.groups.forEach((g) => L.push(`- ${g.h}px｜btn ${g.btns}｜${g.title}`));
    L.push('');
    L.push('## 7. 区块纵向位置与高度');
    layout.sections.forEach((s) => L.push(`- top ${s.top} h ${s.h}｜${s.cls}`));
    fs.writeFileSync(path.join(OUT, 'layout.txt'), L.join('\n'), 'utf8');
    console.log(L.join('\n'));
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
