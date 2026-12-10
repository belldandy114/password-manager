/**
 * B2 · 进包清单校验 `scripts/check-asar.js` 的自测
 *
 * 思路与借鉴清单 B3 一致：**先证明它会绿，再证明它会红，还要证明红的是那条**。
 * 做法是在临时目录里搭一个迷你仓库 + 真的用 `@electron/asar` 打一个小包，
 * 通过 `--root` / `--asar` 指过去 —— 一秒钟就能跑完，不必真打 100 MB。
 */
import { describe, it, expect } from 'vitest';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const asar = require('@electron/asar');

const ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(ROOT, 'scripts', 'check-asar.js');

type MiniRepo = {
  dir: string;
  asarOf: (files: Record<string, string>) => string;
  cleanup: () => void;
};

/** 搭一个最小可校验的仓库：build.files 只声明 electron/ 与 dist/ */
function makeRepo(): MiniRepo {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-asar-'));
  const put = (rel: string, body: string) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  };
  put('package.json', JSON.stringify({
    name: 'mini', version: '1.0.0', main: 'electron/main.js', productName: 'mini',
    dependencies: { 'left-pad': '1.0.0' },
    build: { files: ['dist/**/*', 'electron/**/*'] },
  }, null, 2));
  put('electron/main.js', '// main\n');
  put('electron/preload.js', '// preload\n');
  put('dist/index.html', '<html></html>\n');
  put('dist/assets/a.js', '// a\n');

  return {
    dir,
    asarOf: (files) => {
      const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-asar-stage-'));
      for (const [rel, body] of Object.entries(files)) {
        const full = path.join(stage, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, body, 'utf8');
      }
      const out = path.join(dir, `out-${Date.now()}-${Math.random().toString(36).slice(2)}.asar`);
      // 同步 API 只有 createPackageWithOptions 的 promise 版；用 spawnSync 起子进程最省事
      const r = spawnSync(process.execPath, ['-e', `
        const asar = require(${JSON.stringify(require.resolve('@electron/asar'))});
        asar.createPackage(${JSON.stringify(stage)}, ${JSON.stringify(out)}).then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
      `], { cwd: ROOT, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`打包迷你 asar 失败：${r.stderr || r.stdout}`);
      try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* 临时目录 */ }
      return out;
    },
    cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录 */ } },
  };
}

/** 跑校验脚本，返回 { code, out } */
function runCheck(repo: MiniRepo, asarPath: string) {
  const r = spawnSync(process.execPath, [SCRIPT, '--asar', asarPath, '--root', repo.dir], {
    cwd: ROOT, encoding: 'utf8',
  });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

/** 与磁盘上的迷你仓库一一对应的包内容 */
const FULL = {
  'package.json': JSON.stringify({ name: 'mini', version: '1.0.0', main: 'electron/main.js', productName: 'mini', dependencies: { 'left-pad': '1.0.0' } }),
  'electron/main.js': '// main\n',
  'electron/preload.js': '// preload\n',
  'dist/index.html': '<html></html>\n',
  'dist/assets/a.js': '// a\n',
};

/**
 * 每条用例都要 spawn **两个** node 进程（打包迷你 asar + 跑校验脚本），冷启动各约 1s。
 * 全仓 169 个测试文件并发时，默认 5s 会被压穿（2026-12-10 发版实测 timeout），
 * 所以每条都显式给 30s —— 这是等待子进程，不是断言放宽。
 */
describe('B2 · check-asar：该绿的绿', () => {
  it('包内容与磁盘完全一致 → 退出码 0', () => {
    const repo = makeRepo();
    try {
      const a = repo.asarOf(FULL);
      const r = runCheck(repo, a);
      expect(r.out).toContain('进包清单校验通过');
      expect(r.code).toBe(0);
    } finally {
      repo.cleanup();
    }
  }, 30000);
});

describe('B2 · check-asar：该红的具体红', () => {
  it('少了 electron/preload.js → 红，且指出是关键文件缺失', () => {
    const repo = makeRepo();
    try {
      const { 'electron/preload.js': _drop, ...rest } = FULL;
      const r = runCheck(repo, repo.asarOf(rest));
      expect(r.code).toBe(1);
      expect(r.out).toContain('关键文件缺失');
      expect(r.out).toContain('electron/preload.js');
    } finally {
      repo.cleanup();
    }
  }, 30000);

  it('关键文件内容与源码不一致（打了旧产物）→ 红', () => {
    const repo = makeRepo();
    try {
      const r = runCheck(repo, repo.asarOf({ ...FULL, 'electron/main.js': '// 旧版本\n' }));
      expect(r.code).toBe(1);
      expect(r.out).toContain('与源码不一致');
      expect(r.out).toContain('electron/main.js');
    } finally {
      repo.cleanup();
    }
  }, 30000);

  it('asar 里多出一个磁盘上已不存在的 dist 文件 → 红（旧产物）', () => {
    const repo = makeRepo();
    try {
      const r = runCheck(repo, repo.asarOf({ ...FULL, 'dist/assets/old-chunk.js': '// 旧 chunk\n' }));
      expect(r.code).toBe(1);
      expect(r.out).toContain('磁盘上已不存在');
    } finally {
      repo.cleanup();
    }
  }, 30000);

  it('包内 package.json 版本与源码漂移 → 红', () => {
    const repo = makeRepo();
    try {
      const wrong = JSON.stringify({ ...JSON.parse(FULL['package.json']), version: '0.9.9' });
      const r = runCheck(repo, repo.asarOf({ ...FULL, 'package.json': wrong }));
      expect(r.code).toBe(1);
      expect(r.out).toContain('version 与源码不一致');
    } finally {
      repo.cleanup();
    }
  }, 30000);

  it('源码被塞进包里（src/ 或 .ts）→ 红', () => {
    const repo = makeRepo();
    try {
      const r = runCheck(repo, repo.asarOf({ ...FULL, 'src/App.tsx': 'export {}\n' }));
      expect(r.code).toBe(1);
      expect(r.out).toContain('不该进包');
      expect(r.out).toContain('src/App.tsx');
    } finally {
      repo.cleanup();
    }
  }, 30000);
});
