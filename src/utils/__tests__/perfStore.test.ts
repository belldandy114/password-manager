import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  SCHEMA, scriptKeyOf, allocateSeq, runLayout, readIndex, writeIndex, writeRunJson, readRunJson, buildRunRecord,
  scriptRootOf, newRunId, isValidRunId, sha256File, listRunRecords, updateRunJson, lockBaseline,
  toHistoryRecord, reconcileRunning, findRunById, migrateLegacyHistory,
  deleteRun, clearRunArtifacts, pruneRuns,
} from '../../../electron/perf-store.js';

const dirs: string[] = [];
function tmpRoot(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-perfstore-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('perf-store · scriptKeyOf', () => {
  it('同路径稳定；不同目录同名脚本 key 不同；形如 <基名>-<8位哈希>', () => {
    const a1 = scriptKeyOf('C:/projA/login.jmx');
    const a2 = scriptKeyOf('C:/projA/login.jmx');
    const b = scriptKeyOf('C:/projB/login.jmx');
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1).toMatch(/^login-[0-9a-f]{8}$/);
  });

  it('非法字符转下划线；空名回退 jmeter', () => {
    const k = scriptKeyOf('C:/x/登 录:测试.jmx');
    expect(k).toMatch(/^登_录_测试-[0-9a-f]{8}$/);
    expect(scriptKeyOf('')).toMatch(/^jmeter-[0-9a-f]{8}$/);
  });
});

describe('perf-store · allocateSeq', () => {
  it('连跑 3 次得到 001/002/003（目录存在、index 推进）', () => {
    const root = tmpRoot();
    const key = 'login-abc12345';
    const seqs = [allocateSeq(root, key), allocateSeq(root, key), allocateSeq(root, key)].map(x => x.seq);
    expect(seqs).toEqual([1, 2, 3]);
    expect(fs.existsSync(path.join(root, key, '001'))).toBe(true);
    expect(fs.existsSync(path.join(root, key, '003'))).toBe(true);
    expect(readIndex(path.join(root, key)).lastSeq).toBe(3);
  });

  it('删除 002 后再跑得到 004（序号不回收）', () => {
    const root = tmpRoot();
    const key = 'login-abc12345';
    allocateSeq(root, key);
    allocateSeq(root, key);
    allocateSeq(root, key);
    fs.rmSync(path.join(root, key, '002'), { recursive: true, force: true });
    expect(allocateSeq(root, key).seq).toBe(4);
  });

  it('index.json 损坏时按目录最大序号恢复', () => {
    const root = tmpRoot();
    const key = 'login-abc12345';
    allocateSeq(root, key);
    allocateSeq(root, key);
    fs.writeFileSync(path.join(root, key, 'index.json'), '{broken', 'utf8');
    expect(allocateSeq(root, key).seq).toBe(3);
  });

  it('已存在的数字目录会被跳过（模拟被别的进程占位）', () => {
    const root = tmpRoot();
    const key = 'login-abc12345';
    fs.mkdirSync(path.join(root, key, '001'), { recursive: true });
    fs.mkdirSync(path.join(root, key, '002'), { recursive: true });
    expect(allocateSeq(root, key).seq).toBe(3);
  });
});

describe('perf-store · runLayout / run.json', () => {
  it('固定文件名布局：result.jtl / jmeter.log / jmeter-engine.log / report 都在 <脚本>/<seq>/ 下', () => {
    const L = runLayout('D:/out', 'login-abc12345', 5);
    const norm = (s: string) => s.replace(/\\/g, '/');
    expect(norm(L.dir)).toMatch(/\/login-abc12345\/005$/);
    expect(norm(L.jtl)).toMatch(/\/005\/result\.jtl$/);
    expect(norm(L.log)).toMatch(/\/005\/jmeter\.log$/);
    expect(norm(L.engineLog)).toMatch(/\/005\/jmeter-engine\.log$/);
    expect(norm(L.reportDir)).toMatch(/\/005\/report$/);
    expect(norm(L.runJson)).toMatch(/\/005\/run\.json$/);
  });

  it('writeRunJson / readRunJson 往返；原子写不留 tmp；损坏返回 null', () => {
    const root = tmpRoot();
    const dir = path.join(root, 'run');
    const rec = buildRunRecord({
      runId: 'r1', seq: 1, jmxPath: 'C:/p/login.jmx', scriptKey: 'login-abc12345',
      params: { threads: 50, loops: 10, mode: 'report' }, status: 'running', saved: true,
    });
    writeRunJson(dir, rec);
    const got = readRunJson(dir) as any;
    expect(got.schema).toBe(SCHEMA);
    expect(got.params.threads).toBe(50);
    expect(got.script.name).toBe('login.jmx');
    expect(got.status).toBe('running');
    expect(fs.existsSync(path.join(dir, 'run.json'))).toBe(true);

    writeRunJson(dir, { ...got, status: 'success' });
    expect(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')).length).toBe(0);

    fs.writeFileSync(path.join(dir, 'run.json'), 'not-json', 'utf8');
    expect(readRunJson(dir)).toBeNull();
  });

  it('buildRunRecord：状态白名单、字段归一、artifacts 缺省为空串', () => {
    const r = buildRunRecord({
      status: 'weird' as any, params: { mode: 'x', threads: '5' } as any, exitCode: '0' as any,
      artifacts: { jtl: 'a.jtl' } as any,
    }) as any;
    expect(r.status).toBe('success');
    expect(r.params.mode).toBe('log');
    expect(r.params.threads).toBe(5);
    expect(r.exitCode).toBe(0);
    expect(r.artifacts.jtl).toBe('a.jtl');
    expect(r.artifacts.log).toBe('');
    expect(r.metrics).toBeNull();
  });
});

/** 分配一个序号并写入 run.json（测试辅助） */
function makeRun(root: string, key: string, opts: Record<string, any> = {}) {
  const a = allocateSeq(root, key);
  const rec = buildRunRecord({
    runId: `r-20261229-1000${String(a.seq).padStart(2, '0')}-abcd`,
    seq: a.seq, jmxPath: 'C:/p/login.jmx', scriptKey: key, ...opts,
  });
  writeRunJson(a.dir, rec);
  return { ...a, rec };
}

function runNode(code: string): Promise<{ status: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d: unknown) => { out += String(d); });
    p.stderr.on('data', (d: unknown) => { err += String(d); });
    p.on('close', (status) => resolve({ status, out, err }));
  });
}

describe('perf-store · newRunId / isValidRunId', () => {
  it('newRunId：UTC 时间戳 + 4 位 hex，形如 r-YYYYMMDD-HHmmss-xxxx', () => {
    const id = newRunId(new Date('2026-12-29T10:00:51.000Z'), () => '3F9A');
    expect(id).toBe('r-20261229-100051-3f9a');
    expect(id).toMatch(/^r-\d{8}-\d{6}-[0-9a-f]{4}$/);
    expect(newRunId()).toMatch(/^r-\d{8}-\d{6}-[0-9a-f]{4}$/);
    expect(isValidRunId(id)).toBe(true);
  });

  it('isValidRunId：合法与 legacy 为 true；格式不符 / 非字符串为 false', () => {
    expect(isValidRunId('r-20261229-100051-3f9a')).toBe(true);
    expect(isValidRunId('r-legacy-abc-2')).toBe(true);
    expect(isValidRunId('r-20261229-100051-3F9A')).toBe(false);
    expect(isValidRunId('r-2026122-100051-3f9a')).toBe(false);
    expect(isValidRunId('r-legacy-')).toBe(false);
    expect(isValidRunId('')).toBe(false);
    expect(isValidRunId('../r-20261229-100051-3f9a')).toBe(false);
    expect(isValidRunId(null)).toBe(false);
    expect(isValidRunId(123)).toBe(false);
  });
});

describe('perf-store · sha256File', () => {
  it('返回文件内容 sha256；缺失 / 空路径返回空串不抛', () => {
    const root = tmpRoot();
    const f = path.join(root, 'a.jmx');
    fs.writeFileSync(f, 'hello', 'utf8');
    expect(sha256File(f)).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
    expect(sha256File(path.join(root, 'missing.jmx'))).toBe('');
    expect(sha256File('')).toBe('');
    const empty = path.join(root, 'empty.jmx');
    fs.writeFileSync(empty, '', 'utf8');
    expect(sha256File(empty)).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('分块读取：跨越 1MB 分块边界的文件仍得到正确摘要', () => {
    const root = tmpRoot();
    const f = path.join(root, 'big.jmx');
    fs.writeFileSync(f, 'x'.repeat(1024 * 1024 * 2 + 12345), 'utf8');
    expect(sha256File(f)).toBe('b5432203fa4bb35b7af36f5049f70e194382f797ddbc3f903c9b5e2db69260c3');
  });
});

describe('perf-store · index 合并写（Δ2 / Δ3）', () => {
  const DEF = {
    schema: 1, scriptKey: '', lastSeq: 0, updatedAt: '',
    lockedBaselineRunId: null, lockedBaselineSeq: null, lockedBaselineLockedAt: null,
  };

  it('readIndex：缺失 / 损坏 / 字段非法都返回完整 IndexDoc（lastSeq 0、锁定 null）', () => {
    const sr = path.join(tmpRoot(), 'login-abc12345');
    expect(readIndex(sr)).toEqual(DEF);
    fs.mkdirSync(sr, { recursive: true });
    fs.writeFileSync(path.join(sr, 'index.json'), '{broken', 'utf8');
    expect(readIndex(sr)).toEqual(DEF);
    fs.writeFileSync(path.join(sr, 'index.json'), JSON.stringify({ lastSeq: -3, lockedBaselineRunId: 123, lockedBaselineSeq: 'x' }), 'utf8');
    expect(readIndex(sr)).toEqual(DEF);
    fs.writeFileSync(path.join(sr, 'index.json'), JSON.stringify({ lastSeq: 4 }), 'utf8');
    expect(readIndex(sr)).toEqual({ ...DEF, lastSeq: 4 });
  });

  it('readIndex 锁定字段：lockedBaselineSeq:null 保持 null（不再被读成 0）；数字整数正常读回；lastSeq 行为不变', () => {
    const sr = path.join(tmpRoot(), 'k-abc12345');
    fs.mkdirSync(sr, { recursive: true });
    // 解除锁定后的 index.json：三个锁定字段都是 null（writeIndex / lockBaseline 写出的原样）
    fs.writeFileSync(path.join(sr, 'index.json'), JSON.stringify({
      schema: 1, scriptKey: 'k-abc12345', lastSeq: 12, updatedAt: 't1',
      lockedBaselineRunId: null, lockedBaselineSeq: null, lockedBaselineLockedAt: null,
    }), 'utf8');
    expect(readIndex(sr)).toEqual({
      schema: 1, scriptKey: 'k-abc12345', lastSeq: 12, updatedAt: 't1',
      lockedBaselineRunId: null, lockedBaselineSeq: null, lockedBaselineLockedAt: null,
    });

    // 只有 lockedBaselineSeq 为 null（runId 仍在）→ 仍是 null，不伪造 0
    fs.writeFileSync(path.join(sr, 'index.json'), JSON.stringify({ lastSeq: 5, lockedBaselineRunId: 'r-20261229-100051-3f9a', lockedBaselineSeq: null, lockedBaselineLockedAt: 't1' }), 'utf8');
    const half = readIndex(sr);
    expect(half.lockedBaselineSeq).toBeNull();
    expect(half.lockedBaselineRunId).toBe('r-20261229-100051-3f9a');
    expect(half.lastSeq).toBe(5);

    // 数字锁定字段正常读回；0 是合法整数（第 0 次 / 反查不到时），不退化成 null
    fs.writeFileSync(path.join(sr, 'index.json'), JSON.stringify({ lastSeq: 9, lockedBaselineRunId: 'r-20261229-100051-3f9a', lockedBaselineSeq: 3, lockedBaselineLockedAt: 't2' }), 'utf8');
    expect(readIndex(sr)).toMatchObject({ lastSeq: 9, lockedBaselineRunId: 'r-20261229-100051-3f9a', lockedBaselineSeq: 3, lockedBaselineLockedAt: 't2' });
    fs.writeFileSync(path.join(sr, 'index.json'), JSON.stringify({ lastSeq: 9, lockedBaselineSeq: 0 }), 'utf8');
    expect(readIndex(sr).lockedBaselineSeq).toBe(0);
    fs.writeFileSync(path.join(sr, 'index.json'), JSON.stringify({ lockedBaselineSeq: 3.5 }), 'utf8');
    expect(readIndex(sr).lockedBaselineSeq).toBeNull();
    fs.writeFileSync(path.join(sr, 'index.json'), JSON.stringify({ lockedBaselineSeq: -1 }), 'utf8');
    expect(readIndex(sr).lockedBaselineSeq).toBeNull();
    fs.writeFileSync(path.join(sr, 'index.json'), JSON.stringify({ lockedBaselineSeq: '3' }), 'utf8');
    expect(readIndex(sr).lockedBaselineSeq).toBeNull();

    // lastSeq 的既有行为不变：null / 缺失 → 0；数字正常
    fs.writeFileSync(path.join(sr, 'index.json'), JSON.stringify({ lastSeq: null, lockedBaselineSeq: null }), 'utf8');
    const z = readIndex(sr);
    expect(z.lastSeq).toBe(0);
    expect(z.lockedBaselineSeq).toBeNull();
    fs.writeFileSync(path.join(sr, 'index.json'), JSON.stringify({ lastSeq: 7 }), 'utf8');
    expect(readIndex(sr).lastSeq).toBe(7);
  });

  it('lockBaseline 解除后从盘上读回：lockedBaseline* 全为 null（Seq 不再是 0），lastSeq / scriptKey 保留', () => {
    const sr = path.join(tmpRoot(), 'k-abc12345');
    fs.mkdirSync(sr, { recursive: true });
    writeIndex(sr, { lastSeq: 6, scriptKey: 'k-abc12345', updatedAt: 't0' });
    lockBaseline(sr, 'r-20261229-100051-3f9a', 3);
    const locked = readIndex(sr);
    expect(locked.lockedBaselineRunId).toBe('r-20261229-100051-3f9a');
    expect(locked.lockedBaselineSeq).toBe(3);
    expect(locked.lastSeq).toBe(6);
    lockBaseline(sr, null);
    const after = readIndex(sr);
    expect(after.lockedBaselineRunId).toBeNull();
    expect(after.lockedBaselineSeq).toBeNull();
    expect(after.lockedBaselineLockedAt).toBeNull();
    expect(after.lastSeq).toBe(6);
    expect(after.scriptKey).toBe('k-abc12345');
    // 盘上原文也确为 null（不是被写成 0）
    const raw: any = JSON.parse(fs.readFileSync(path.join(sr, 'index.json'), 'utf8'));
    expect(raw.lockedBaselineSeq).toBeNull();
  });

  it('writeIndex 合并写：返回完整 IndexDoc，lastSeq 取 max，未给字段保留', () => {
    const sr = path.join(tmpRoot(), 'k-abc12345');
    fs.mkdirSync(sr, { recursive: true });
    const r1 = writeIndex(sr, { lastSeq: 2, scriptKey: 'k-abc12345', updatedAt: '2026-12-29T10:00:00.000Z' });
    expect(r1).toMatchObject({ ...DEF, scriptKey: 'k-abc12345', lastSeq: 2, updatedAt: '2026-12-29T10:00:00.000Z' });
    // 旧调用方只传更小的 lastSeq + 部分字段：不得回退，也不得丢 scriptKey
    const r2 = writeIndex(sr, { lastSeq: 1, updatedAt: '2026-12-29T10:01:00.000Z' });
    expect(r2.lastSeq).toBe(2);
    expect(r2.scriptKey).toBe('k-abc12345');
    expect(readIndex(sr)).toEqual(r2);
    // 只有 patch 更大才推进
    const r3 = writeIndex(sr, { lastSeq: 7 });
    expect(r3.lastSeq).toBe(7);
    expect(r3.updatedAt).toBe('2026-12-29T10:01:00.000Z');
    // 写失败抛出（目录不存在）
    expect(() => writeIndex(path.join(sr, 'no-such-dir'), { lastSeq: 1 })).toThrow();
  });

  it('合并写保留 lockedBaseline*：写 lastSeq 不抹掉已锁基线，显式 null 才能解除', () => {
    const sr = path.join(tmpRoot(), 'k-abc12345');
    fs.mkdirSync(sr, { recursive: true });
    writeIndex(sr, { lastSeq: 3, scriptKey: 'k-abc12345', updatedAt: 't0' });
    lockBaseline(sr, 'r-20261229-100051-3f9a', 3);
    const after = writeIndex(sr, { lastSeq: 4, updatedAt: 't1' });
    expect(after.lockedBaselineRunId).toBe('r-20261229-100051-3f9a');
    expect(after.lockedBaselineSeq).toBe(3);
    expect(after.lockedBaselineLockedAt).toBeTruthy();
    expect(after.lastSeq).toBe(4);
    const unlocked = writeIndex(sr, { lockedBaselineRunId: null, lockedBaselineSeq: null, lockedBaselineLockedAt: null });
    expect(unlocked.lockedBaselineRunId).toBeNull();
    expect(unlocked.lockedBaselineSeq).toBeNull();
    expect(unlocked.lockedBaselineLockedAt).toBeNull();
    expect(unlocked.lastSeq).toBe(4);
  });

  it('allocateSeq 走合并写：连续分配新序号不丢 lockedBaseline*', () => {
    const root = tmpRoot();
    const key = 'login-abc12345';
    const a1 = allocateSeq(root, key);
    const sr = scriptRootOf(root, key);
    lockBaseline(sr, 'r-20261229-100051-3f9a', a1.seq);
    const a2 = allocateSeq(root, key);
    const a3 = allocateSeq(root, key);
    expect([a1.seq, a2.seq, a3.seq]).toEqual([1, 2, 3]);
    const doc = readIndex(sr);
    expect(doc.lastSeq).toBe(3);
    expect(doc.lockedBaselineRunId).toBe('r-20261229-100051-3f9a');
    expect(doc.lockedBaselineSeq).toBe(1);
    expect(doc.lockedBaselineLockedAt).toBeTruthy();
  });

  it('并发写不丢锁：microtask 并发 + 交错 allocateSeq / writeIndex / lockBaseline 后锁定字段与各 patch 都在', async () => {
    const root = tmpRoot();
    const key = 'login-abc12345';
    const sr = scriptRootOf(root, key);
    fs.mkdirSync(sr, { recursive: true });
    lockBaseline(sr, 'r-20261229-100051-3f9a', 1);
    writeIndex(sr, { scriptKey: key, updatedAt: 't-a' });
    const seqs = (await Promise.all(Array.from({ length: 20 }, () => Promise.resolve().then(() => allocateSeq(root, key).seq)))).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    const doc0 = readIndex(sr);
    expect(doc0.lastSeq).toBe(20);
    expect(doc0.scriptKey).toBe(key);
    expect(doc0.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/); // allocateSeq 每次更新 updatedAt
    expect(doc0.lockedBaselineRunId).toBe('r-20261229-100051-3f9a');
    expect(doc0.lockedBaselineSeq).toBe(1);
    for (let i = 0; i < 5; i++) {
      const a = allocateSeq(root, key);
      const rid = `r-20261229-1000${i}0-3f9a`;
      lockBaseline(sr, rid, a.seq);
      expect(readIndex(sr).lockedBaselineRunId).toBe(rid);
      expect(readIndex(sr).lockedBaselineSeq).toBe(a.seq);
      allocateSeq(root, key);
      const snap = readIndex(sr);
      expect(snap.lockedBaselineRunId).toBe(rid);
      expect(snap.lockedBaselineSeq).toBe(a.seq);
      expect(snap.lastSeq).toBe(a.seq + 1);
    }
  });

  it('跨进程并发分配：两个子进程同时 allocateSeq 不撞号、index 的 lockedBaseline* 保留', async () => {
    const root = tmpRoot();
    const key = 'login-abc12345';
    const sr = scriptRootOf(root, key);
    fs.mkdirSync(sr, { recursive: true });
    lockBaseline(sr, 'r-20261229-100051-3f9a', 1);
    const storePath = path.join(process.cwd(), 'electron', 'perf-store.js');
    const code = `const s = require(${JSON.stringify(storePath)}); const out = []; for (let i = 0; i < 5; i++) out.push(s.allocateSeq(${JSON.stringify(root)}, ${JSON.stringify(key)}).seq); process.stdout.write(JSON.stringify(out));`;
    const [ra, rb] = await Promise.all([runNode(code), runNode(code)]);
    expect(ra.status).toBe(0);
    expect(rb.status).toBe(0);
    const seqs = [...JSON.parse(ra.out), ...JSON.parse(rb.out)].sort((a: number, b: number) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const dirs = fs.readdirSync(sr).filter(n => /^\d+$/.test(n)).map(Number).sort((a, b) => a - b);
    expect(dirs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const doc = readIndex(sr);
    expect(doc.lockedBaselineRunId).toBe('r-20261229-100051-3f9a');
    expect(doc.lockedBaselineSeq).toBe(1);
    expect(doc.lockedBaselineLockedAt).toBeTruthy();
    // 下一个序号从目录最大 +1 自愈（lastSeq 允许短暂落后）
    expect(allocateSeq(root, key).seq).toBe(11);
  });
});

describe('perf-store · listRunRecords', () => {
  it('按目录数值升序返回；跳过损坏 / 无 run.json / 非数字目录 / schema>1', () => {
    const root = tmpRoot();
    const key = 'login-abc12345';
    const r1 = makeRun(root, key, { status: 'success' });
    const r2 = makeRun(root, key, { status: 'failed' });
    const r3 = makeRun(root, key, { status: 'running' });
    const sr = scriptRootOf(root, key);
    fs.mkdirSync(path.join(sr, 'notes'));
    fs.writeFileSync(path.join(sr, 'readme.txt'), 'x', 'utf8');
    fs.mkdirSync(path.join(sr, '004'));
    fs.writeFileSync(path.join(sr, '004', 'run.json'), '{bad', 'utf8');
    fs.mkdirSync(path.join(sr, '005'));
    const r6 = allocateSeq(root, key);
    expect(r6.seq).toBe(6);
    writeRunJson(r6.dir, { ...(buildRunRecord({ runId: 'r-20261229-100006-abcd', seq: 6, status: 'success' }) as any), schema: 2 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const list = listRunRecords(root, key);
      expect(list.map(r => r.seq)).toEqual([1, 2, 3]);
      expect(list.map(r => r.status)).toEqual(['success', 'failed', 'running']);
      expect(list.map(r => r.runId)).toEqual([r1.rec.runId, r2.rec.runId, r3.rec.runId]);
      expect(warn).toHaveBeenCalledTimes(1); // 未知 schema 跳过并 warn
      expect(listRunRecords(path.join(root, 'nope'), key)).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('seq 以目录名为准（不信任 run.json 内的 seq）；数值排序 002 在 010 前', () => {
    const root = tmpRoot();
    const key = 'k-abc12345';
    const sr = scriptRootOf(root, key);
    fs.mkdirSync(path.join(sr, '010'), { recursive: true });
    writeRunJson(path.join(sr, '010'), buildRunRecord({ runId: 'r-20261229-100010-abcd', seq: 99, status: 'success' }));
    fs.mkdirSync(path.join(sr, '002'), { recursive: true });
    writeRunJson(path.join(sr, '002'), buildRunRecord({ runId: 'r-20261229-100002-abcd', seq: 77, status: 'success' }));
    const list = listRunRecords(root, key);
    expect(list.map(r => r.seq)).toEqual([2, 10]);
    expect(list.map(r => r.runId)).toEqual(['r-20261229-100002-abcd', 'r-20261229-100010-abcd']);
  });
});

describe('perf-store · updateRunJson / lockBaseline', () => {
  it('updateRunJson：run.json 不存在返回 null；浅合并顶层、artifacts 整体替换；持久化；undefined 不覆盖', () => {
    const root = tmpRoot();
    expect(updateRunJson(path.join(root, 'missing'), { saved: true })).toBeNull();
    const dir = path.join(root, 'run');
    fs.mkdirSync(dir, { recursive: true });
    expect(updateRunJson(dir, { saved: true })).toBeNull();
    const rec = buildRunRecord({
      runId: 'r-20261229-100001-abcd', seq: 1, jmxPath: 'C:/p/login.jmx', scriptKey: 'login-abc12345',
      status: 'running', metrics: { samples: 10 }, artifacts: { jtl: 'a.jtl', log: 'a.log' }, ownerPid: 123,
    });
    writeRunJson(dir, rec);
    const updated = updateRunJson(dir, {
      status: 'success', error: { stage: 'run', code: '', message: '' }, ownerPid: 0,
      artifacts: { jtl: 'new.jtl' }, saved: true,
    }) as any;
    expect(updated.status).toBe('success');
    expect(updated.ownerPid).toBe(0);
    expect(updated.artifacts).toEqual({ jtl: 'new.jtl' });
    expect(updated.metrics).toEqual({ samples: 10 });
    expect(updated.runId).toBe('r-20261229-100001-abcd');
    expect(readRunJson(dir)).toEqual(updated);
    const u2 = updateRunJson(dir, { saved: undefined, status: undefined }) as any;
    expect(u2.saved).toBe(true);
    expect(u2.status).toBe('success');
  });

  it('lockBaseline：锁三个字段；seq 缺省时按 runId 反查目录；null 解除且保留 lastSeq/scriptKey', () => {
    const root = tmpRoot();
    const key = 'login-abc12345';
    const sr = scriptRootOf(root, key);
    const a1 = makeRun(root, key, { runId: 'r-20261229-100001-abcd' });
    const a2 = makeRun(root, key, { runId: 'r-20261229-100002-abcd' });
    const locked = lockBaseline(sr, 'r-20261229-100001-abcd');
    expect(locked.lockedBaselineRunId).toBe('r-20261229-100001-abcd');
    expect(locked.lockedBaselineSeq).toBe(a1.seq);
    expect(locked.lockedBaselineLockedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(locked.lastSeq).toBe(a2.seq);
    const locked2 = lockBaseline(sr, 'r-20261229-100002-abcd', 2);
    expect(locked2.lockedBaselineRunId).toBe('r-20261229-100002-abcd');
    expect(locked2.lockedBaselineSeq).toBe(2);
    const unlocked = lockBaseline(sr, null);
    expect(unlocked.lockedBaselineRunId).toBeNull();
    expect(unlocked.lockedBaselineSeq).toBeNull();
    expect(unlocked.lockedBaselineLockedAt).toBeNull();
    expect(unlocked.lastSeq).toBe(2);
    expect(unlocked.scriptKey).toBe(key);
    expect(unlocked.updatedAt).not.toBe('');
  });
});

describe('perf-store · toHistoryRecord', () => {
  it('run.json → 旧 JmeterHistoryRecord 形状（18 字段）', () => {
    const rec = buildRunRecord({
      runId: 'r-20261229-100051-3f9a', seq: 3, jmxPath: 'C:/perf/login.jmx', scriptKey: 'login-abc12345',
      name: 'login.jmx', params: { threads: 50, loops: 10, mode: 'report' },
      startedAt: '2026-12-29T10:00:00.000Z', status: 'success', exitCode: 0,
      metrics: { samples: 500, errors: 1, errorPct: 0.2, avg: 120, max: 900, tps: 11.9, p95: 210 },
      artifacts: { jtl: 'C:/o/003/result.jtl', report: 'C:/o/003/report', log: 'C:/o/003/jmeter.log' },
    });
    const h = toHistoryRecord(rec);
    expect(h).toEqual({
      id: 'r-20261229-100051-3f9a', at: '2026-12-29T10:00:00.000Z', jmx: 'C:/perf/login.jmx', jmxName: 'login.jmx',
      mode: 'report', threads: 50, loops: 10, ok: true, code: 0,
      samples: 500, errors: 1, errorPct: 0.2, avg: 120, max: 900, tps: 11.9,
      jtlPath: 'C:/o/003/result.jtl', reportDir: 'C:/o/003/report', logPath: 'C:/o/003/jmeter.log',
    });
    expect(Object.keys(h).sort()).toEqual([
      'id', 'at', 'jmx', 'jmxName', 'mode', 'threads', 'loops', 'ok', 'code',
      'samples', 'errors', 'errorPct', 'avg', 'max', 'tps', 'jtlPath', 'reportDir', 'logPath',
    ].sort());
  });

  it('非 success 记 ok=false；metrics=null / omitted 与 exitCode=null 归一为 0 / null', () => {
    const failed = buildRunRecord({ runId: 'r-20261229-100052-3f9a', seq: 2, status: 'failed', exitCode: 1, metrics: null, artifacts: {} });
    const h1 = toHistoryRecord(failed);
    expect(h1.ok).toBe(false);
    expect(h1.code).toBe(1);
    expect([h1.samples, h1.errors, h1.errorPct, h1.avg, h1.max, h1.tps]).toEqual([0, 0, 0, 0, 0, 0]);
    const aborted = buildRunRecord({ runId: 'r-20261229-100053-3f9a', seq: 3, status: 'aborted', exitCode: null, metrics: { omitted: true, omittedReason: 'bytes' } });
    const h2 = toHistoryRecord(aborted);
    expect(h2.ok).toBe(false);
    expect(h2.code).toBeNull();
    expect(h2.samples).toBe(0);
  });
});

describe('perf-store · reconcileRunning', () => {
  it('死 pid 的 running → interrupted + error(PROCESS_GONE) + endedAt；返回被改 runId；终态记录不动', () => {
    const root = tmpRoot();
    const key = 'login-abc12345';
    const dead = makeRun(root, key, { runId: 'r-20261229-100001-abcd', status: 'running', ownerPid: 999999, endedAt: null });
    const done = makeRun(root, key, { runId: 'r-20261229-100002-abcd', status: 'success', ownerPid: 0 });
    const doneBefore = readRunJson(done.dir);
    const probed: number[] = [];
    const changed = reconcileRunning(root, key, (pid) => { probed.push(pid); return false; });
    expect(changed).toEqual(['r-20261229-100001-abcd']);
    expect(probed).toEqual([999999]);
    const rec = readRunJson(dead.dir) as any;
    expect(rec.status).toBe('interrupted');
    expect(rec.error).toEqual({ stage: 'reconcile', code: 'PROCESS_GONE', message: '上次运行未正常结束（进程已退出）' });
    expect(typeof rec.endedAt).toBe('string');
    expect(Number.isNaN(Date.parse(rec.endedAt))).toBe(false);
    expect(readRunJson(done.dir)).toEqual(doneBefore);
    expect(reconcileRunning(root, key, () => false)).toEqual([]);
  });

  it('活 pid 的 running 不动（返回空，记录原样）', () => {
    const root = tmpRoot();
    const key = 'login-abc12345';
    const live = makeRun(root, key, { runId: 'r-20261229-100001-abcd', status: 'running', ownerPid: 4242, endedAt: null });
    const before = readRunJson(live.dir);
    const changed = reconcileRunning(root, key, (pid) => pid === 4242);
    expect(changed).toEqual([]);
    expect(readRunJson(live.dir)).toEqual(before);
    expect((readRunJson(live.dir) as any).status).toBe('running');
  });

  it('ownerPid<=0 视为死；exceptRunId 跳过；默认 isAlive（process.kill）对当前进程判活', () => {
    const root = tmpRoot();
    const key = 'login-abc12345';
    const noPid = makeRun(root, key, { runId: 'r-20261229-100001-abcd', status: 'running', ownerPid: 0, endedAt: null });
    const excepted = makeRun(root, key, { runId: 'r-20261229-100002-abcd', status: 'running', ownerPid: process.pid, endedAt: null });
    const mine = makeRun(root, key, { runId: 'r-20261229-100003-abcd', status: 'running', ownerPid: process.pid, endedAt: null });
    let aliveCalls = 0;
    const changed = reconcileRunning(root, key, () => { aliveCalls++; return true; }, 'r-20261229-100002-abcd');
    expect(changed).toEqual(['r-20261229-100001-abcd']);
    expect(aliveCalls).toBe(1); // ownerPid 0 不探活；excepted 跳过；只探了 mine
    expect((readRunJson(noPid.dir) as any).status).toBe('interrupted');
    expect((readRunJson(excepted.dir) as any).status).toBe('running');
    // 默认 isAlive：当前进程活着 → 两条 running 都不动
    expect(reconcileRunning(root, key)).toEqual([]);
    expect((readRunJson(mine.dir) as any).status).toBe('running');
    expect((readRunJson(excepted.dir) as any).status).toBe('running');
  });
});

describe('perf-store · findRunById', () => {
  it('跨脚本目录按 runId 定位，返回 runDir 与记录；非法 / 不存在返回 null；legacy 可定位', () => {
    const root = tmpRoot();
    const k1 = 'login-abc12345';
    const k2 = 'search-def67890';
    const a = makeRun(root, k1, { runId: 'r-20261229-100001-abcd', status: 'success' });
    const b = makeRun(root, k2, { runId: 'r-20261229-100002-abcd', status: 'success' });
    const found = findRunById(root, 'r-20261229-100002-abcd');
    expect(found).not.toBeNull();
    expect(path.resolve(found!.runDir)).toBe(path.resolve(b.dir));
    expect(found!.record.runId).toBe('r-20261229-100002-abcd');
    expect(found!.record.seq).toBe(1);
    expect(path.resolve(findRunById(root, a.rec.runId as string)!.runDir)).toBe(path.resolve(a.dir));
    expect(findRunById(root, 'r-20261229-100099-abcd')).toBeNull();
    expect(findRunById(root, '../index')).toBeNull();
    expect(findRunById(root, 'r-legacy-')).toBeNull();
    expect(findRunById(path.join(root, 'nope'), 'r-20261229-100002-abcd')).toBeNull();
    const legacy = makeRun(root, k1, { runId: 'r-legacy-old-1', status: 'success' });
    expect(path.resolve(findRunById(root, 'r-legacy-old-1')!.runDir)).toBe(path.resolve(legacy.dir));
  });
});

describe('perf-store · buildRunRecord Δ1 新字段与 error 对象', () => {
  it('缺省值：libRel ""、threadsEffective/loopsEffective true、extraArgsHash ""、ownerPid 0、migratedFrom ""、error null、compareMd/metricsCsv ""、security.engineLogRedacted false', () => {
    const r = buildRunRecord({ runId: 'r-20261229-100051-3f9a', seq: 1, jmxPath: 'C:/p/login.jmx', status: 'running' }) as any;
    expect(r.script.libRel).toBe('');
    expect(r.params.threadsEffective).toBe(true);
    expect(r.params.loopsEffective).toBe(true);
    expect(r.params.extraArgsHash).toBe('');
    expect(r.ownerPid).toBe(0);
    expect(r.migratedFrom).toBe('');
    expect(r.error).toBeNull();
    expect(r.artifacts).toEqual({
      dir: '', jtl: '', log: '', engineLog: '', report: '', summary: '', compareMd: '', metricsCsv: '',
    });
    expect(r.security).toEqual({ engineLogRedacted: false });
  });

  it('显式值透传归一；error 对象保留，字符串兼容为 {stage:run,code:"",message}', () => {
    const err = { stage: 'parse', code: 'NO_METRICS', message: 'jtl 不可解析' };
    const r = buildRunRecord({
      runId: 'r-20261229-100051-3f9a', seq: 2, jmxPath: 'C:/p/login.jmx', scriptKey: 'login-abc12345',
      libRel: '登录/login.jmx', scriptHash: 'h'.repeat(64),
      params: { threads: 50, loops: 10, threadsEffective: false, loopsEffective: false, extraArgsHash: 'abc', mode: 'report' },
      status: 'invalid', exitCode: null, error: err, ownerPid: 1234, migratedFrom: 'jmeter-history',
      artifacts: { compareMd: 'c.md', metricsCsv: 'm.csv' }, security: { engineLogRedacted: true },
    }) as any;
    expect(r.script.libRel).toBe('登录/login.jmx');
    expect(r.params).toMatchObject({ threads: 50, loops: 10, threadsEffective: false, loopsEffective: false, extraArgsHash: 'abc' });
    expect(r.error).toEqual(err);
    expect(r.ownerPid).toBe(1234);
    expect(r.migratedFrom).toBe('jmeter-history');
    expect(r.artifacts.compareMd).toBe('c.md');
    expect(r.artifacts.metricsCsv).toBe('m.csv');
    expect(r.security).toEqual({ engineLogRedacted: true });

    const fromStr = buildRunRecord({ error: 'boom', status: 'failed' }) as any;
    expect(fromStr.error).toEqual({ stage: 'run', code: '', message: 'boom' });
    const empty = buildRunRecord({ error: '' }) as any;
    expect(empty.error).toBeNull();
    const negPid = buildRunRecord({ ownerPid: -5 }) as any;
    expect(negPid.ownerPid).toBe(0);
  });
});

describe('perf-store · migrateLegacyHistory（§4.3 旧 jmeter-history.json → run 记录）', () => {
  function legacy(over: Record<string, any> = {}) {
    return {
      id: '1001', at: '2026-01-01T10:00:00.000Z', jmx: 'C:/proj/login.jmx', jmxName: 'login.jmx',
      mode: 'report', threads: 50, loops: 10, ok: true, code: 0,
      samples: 50, errors: 1, errorPct: 2, avg: 120, max: 300, tps: 12.5,
      jtlPath: '', reportDir: '', logPath: '',
      ...over,
    };
  }

  it('三条旧记录全流程：同组按 at 升序占序号 001..k（裁定 A）、字段映射、报告与 .bak、迁移后新运行从 k+1 起、二次调用 no-op', () => {
    const root = tmpRoot();
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const outA = path.join(root, 'outA');
    const outB = path.join(root, 'outB');
    fs.mkdirSync(outA, { recursive: true });
    fs.mkdirSync(outB, { recursive: true });
    const jmxA = path.join(root, 'projA', 'login.jmx');
    const jmxB = path.join(root, 'projB', 'search.jmx');
    const r1 = legacy({
      id: '1001', at: '2026-01-01T10:00:00.000Z', jmx: jmxA, jmxName: 'login.jmx', ok: true, code: 0,
      samples: 50, errors: 1, errorPct: 2, avg: 120, max: 300, tps: 12.5,
      jtlPath: path.join(outA, '1001.jtl'), reportDir: path.join(outA, 'report-1001'), logPath: path.join(outA, '1001.log'),
    });
    const r2 = legacy({
      id: '1002', at: '2026-01-01T11:00:00.000Z', jmx: jmxA, jmxName: 'login.jmx', ok: false, code: 2,
      samples: 0, errors: 0, errorPct: 0, avg: 0, max: 0, tps: 0,
      jtlPath: '', reportDir: path.join(outA, 'report-1002'), logPath: path.join(outA, 'other', '1002.log'),
    });
    const r3 = legacy({
      id: '1003', at: '2026-01-01T12:00:00.000Z', jmx: jmxB, jmxName: '', ok: false, code: 0,
      samples: 30, errors: 0, errorPct: 0, avg: 80, max: 200, tps: 5,
      jtlPath: '', reportDir: '', logPath: path.join(outB, 'logs', '1003.log'),
    });
    const historyText = JSON.stringify([r2, r1, r3]); // 输入顺序故意不是 at 升序
    fs.writeFileSync(path.join(dataDir, 'jmeter-history.json'), historyText, 'utf8');
    const now = new Date('2026-12-29T10:00:00.000Z');
    const res: any = migrateLegacyHistory({ dataDir, now });
    expect(res.migrated).toBe(3);
    expect(res.skipped).toEqual([]);
    expect(res.reportPath).toBe(path.join(dataDir, 'jmeter-history.migrated.json'));
    expect(res.backupPath).toBe(path.join(dataDir, 'jmeter-history.json.bak'));
    expect(fs.existsSync(path.join(dataDir, 'jmeter-history.json'))).toBe(false);
    expect(fs.readFileSync(res.backupPath, 'utf8')).toBe(historyText);

    const keyA = scriptKeyOf(jmxA);
    const keyB = scriptKeyOf(jmxB);
    const dir1 = path.join(outA, keyA, '001');
    const dir2 = path.join(outA, keyA, '002');
    const outRootB = path.join(outB, 'logs');
    const dir3 = path.join(outRootB, keyB, '001');
    const rec1: any = readRunJson(dir1);
    const rec2: any = readRunJson(dir2);
    const rec3: any = readRunJson(dir3);
    expect(rec1).not.toBeNull();
    expect(rec2).not.toBeNull();
    expect(rec3).not.toBeNull();
    expect([rec1.runId, rec2.runId, rec3.runId]).toEqual(['r-legacy-1001', 'r-legacy-1002', 'r-legacy-1003']);
    expect([rec1.seq, rec2.seq, rec3.seq]).toEqual([1, 2, 1]);

    // r1：success，jtlPath 目录作 outRoot / artifacts.dir
    expect(rec1.schema).toBe(1);
    expect(rec1.startedAt).toBe(r1.at);
    expect(rec1.endedAt).toBeNull();
    expect(rec1.durationMs).toBeNull();
    expect(rec1.status).toBe('success');
    expect(rec1.exitCode).toBe(0);
    expect(rec1.ownerPid).toBe(0);
    expect(rec1.migratedFrom).toBe('jmeter-history');
    expect(rec1.appVersion).toBe('');
    expect(rec1.compare).toBeNull();
    expect(rec1.error).toBeNull();
    expect(rec1.script).toEqual({ key: keyA, name: 'login.jmx', path: jmxA, libRel: '', hash: '' });
    expect(rec1.params).toEqual({
      threads: 50, loops: 10, rampUpSec: null, durationSec: null, syncTimer: false, mode: 'report',
      jmeterVersion: '', javaMajor: 0, threadsEffective: true, loopsEffective: true, extraArgsHash: '',
    });
    expect(rec1.metricsSource).toBe('legacy');
    expect(rec1.metrics).toEqual({
      samples: 50, errors: 1, errorPct: 2, avg: 120, max: 300, tps: 12.5,
      min: null, p50: null, p90: null, p95: null, p99: null, spanMs: null,
      byLabel: [], truncated: false, omitted: false,
    });
    expect(rec1.artifacts).toEqual({
      dir: outA, jtl: r1.jtlPath, log: r1.logPath, engineLog: '', report: r1.reportDir,
      summary: '', compareMd: '', metricsCsv: '',
    });
    expect(rec1.saved).toBe(true);
    expect(rec1.security).toEqual({ engineLogRedacted: false });

    // r2：failed，samples=0 → metrics null / metricsSource ''；outRoot/artifacts.dir 落到 reportDir 的目录
    expect(rec2.status).toBe('failed');
    expect(rec2.exitCode).toBe(2);
    expect(rec2.metrics).toBeNull();
    expect(rec2.metricsSource).toBe('');
    expect(rec2.error).toEqual({ stage: 'run', code: 'LEGACY', message: '' });
    expect(rec2.artifacts.dir).toBe(path.dirname(r2.reportDir));
    expect(rec2.artifacts.jtl).toBe('');
    expect(rec2.artifacts.report).toBe(r2.reportDir);
    expect(rec2.artifacts.log).toBe(r2.logPath);
    expect(rec2.saved).toBe(true);
    expect(rec2.startedAt).toBe(r2.at);

    // r3：invalid（ok=false, code=0），jmxName 缺失回落 basename，outRoot/artifacts.dir 落到 logPath 的目录
    expect(rec3.status).toBe('invalid');
    expect(rec3.exitCode).toBe(0);
    expect(rec3.error).toEqual({ stage: 'run', code: 'LEGACY', message: '' });
    expect(rec3.script.name).toBe('search.jmx');
    expect(rec3.script.key).toBe(keyB);
    expect(rec3.artifacts.dir).toBe(path.dirname(r3.logPath));
    expect(rec3.artifacts.report).toBe('');
    expect(rec3.artifacts.log).toBe(r3.logPath);
    expect(rec3.saved).toBe(true);
    expect(rec3.metricsSource).toBe('legacy');
    expect(rec3.metrics).toEqual({
      samples: 30, errors: 0, errorPct: 0, avg: 80, max: 200, tps: 5,
      min: null, p50: null, p90: null, p95: null, p99: null, spanMs: null,
      byLabel: [], truncated: false, omitted: false,
    });

    const report: any = JSON.parse(fs.readFileSync(res.reportPath, 'utf8'));
    expect(report.at).toBe(now.toISOString());
    expect(report.backupPath).toBe(res.backupPath);
    expect(report.created).toEqual([
      { runDir: dir1, runId: 'r-legacy-1001', seq: 1 },
      { runDir: dir2, runId: 'r-legacy-1002', seq: 2 },
      { runDir: dir3, runId: 'r-legacy-1003', seq: 1 },
    ]);
    expect(report.skipped).toEqual([]);
    expect(report.outRoots).toEqual([outA, outRootB]);
    expect(typeof report.indexBackup).toBe('object');

    // 裁定 A：迁移占用序号 001..k，迁移后同脚本新运行从 k+1 起
    expect(allocateSeq(outA, keyA).seq).toBe(3);
    expect(allocateSeq(outRootB, keyB).seq).toBe(2);

    // 幂等：二次调用 no-op（不新增 run 目录、不改写 .bak、不复活旧文件）
    const bakBefore = fs.readFileSync(res.backupPath, 'utf8');
    const res2: any = migrateLegacyHistory({ dataDir, now });
    expect(res2.migrated).toBe(0);
    expect(res2.skipped).toEqual([]);
    expect(fs.existsSync(path.join(dataDir, 'jmeter-history.json'))).toBe(false);
    expect(fs.readFileSync(res.backupPath, 'utf8')).toBe(bakBefore);
    expect(fs.readdirSync(path.join(outA, keyA)).filter((n) => /^\d+$/.test(n))).toEqual(['001', '002', '003']);
    expect(fs.readdirSync(path.join(outRootB, keyB)).filter((n) => /^\d+$/.test(n))).toEqual(['001', '002']);
    expect(listRunRecords(outA, keyA).filter((r) => r.migratedFrom === 'jmeter-history').length).toBe(2);
  });

  it('indexBackup 快照与回滚：迁移前 index 原文（含 lockedBaseline*）进报告；回滚删除新建 run、还原 index 与 history；回滚后可重迁', () => {
    const root = tmpRoot();
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const outA = path.join(root, 'outA');
    fs.mkdirSync(outA, { recursive: true });
    const jmx = path.join(root, 'proj', 'login.jmx');
    const key = scriptKeyOf(jmx);
    const sr = scriptRootOf(outA, key);
    fs.mkdirSync(sr, { recursive: true });
    const seedIndex = JSON.stringify({
      schema: 1, scriptKey: key, lastSeq: 0, updatedAt: '2025-12-01T00:00:00.000Z',
      lockedBaselineRunId: 'r-old-lock', lockedBaselineSeq: 7, lockedBaselineLockedAt: '2025-12-01T00:00:00.000Z',
    }, null, 1);
    fs.writeFileSync(path.join(sr, 'index.json'), seedIndex, 'utf8');
    const recs = [
      legacy({ id: '9001', at: '2026-01-01T10:00:00.000Z', jmx, jtlPath: path.join(outA, '9001.jtl') }),
      legacy({ id: '9002', at: '2026-01-01T11:00:00.000Z', jmx, jtlPath: path.join(outA, '9002.jtl') }),
    ];
    const historyText = JSON.stringify(recs);
    fs.writeFileSync(path.join(dataDir, 'jmeter-history.json'), historyText, 'utf8');
    const res: any = migrateLegacyHistory({ dataDir, now: new Date('2026-12-29T10:00:00.000Z') });
    expect(res.migrated).toBe(2);
    expect(res.skipped).toEqual([]);
    const report: any = JSON.parse(fs.readFileSync(res.reportPath, 'utf8'));
    const indexFile = path.join(sr, 'index.json');
    expect(report.indexBackup[indexFile]).toBe(seedIndex);
    const idxAfter = readIndex(sr);
    expect(idxAfter.lastSeq).toBe(2);
    expect(idxAfter.lockedBaselineRunId).toBe('r-old-lock');
    expect(idxAfter.lockedBaselineSeq).toBe(7);
    expect(idxAfter.lockedBaselineLockedAt).toBe('2025-12-01T00:00:00.000Z');
    expect(report.created.map((c: any) => c.runDir)).toEqual([path.join(sr, '001'), path.join(sr, '002')]);

    // 回滚演示（按 §4.3 的步骤用报告里的数据执行）
    for (const c of report.created) fs.rmSync(c.runDir, { recursive: true, force: true });
    for (const [idxPath, raw] of Object.entries(report.indexBackup)) fs.writeFileSync(idxPath, String(raw), 'utf8');
    fs.renameSync(res.backupPath, path.join(dataDir, 'jmeter-history.json'));
    fs.rmSync(res.reportPath, { force: true });

    expect(fs.readFileSync(indexFile, 'utf8')).toBe(seedIndex);
    expect(readIndex(sr)).toMatchObject({ lastSeq: 0, lockedBaselineRunId: 'r-old-lock', lockedBaselineSeq: 7 });
    expect(listRunRecords(outA, key)).toEqual([]);
    expect(fs.existsSync(res.backupPath)).toBe(false);
    expect(fs.existsSync(res.reportPath)).toBe(false);
    expect(fs.readFileSync(path.join(dataDir, 'jmeter-history.json'), 'utf8')).toBe(historyText);

    // 回滚后可以重新迁移（结果与首次一致：两条 → 001/002）
    const again: any = migrateLegacyHistory({ dataDir, now: new Date('2026-12-29T10:00:00.000Z') });
    expect(again.migrated).toBe(2);
    expect(listRunRecords(outA, key).map((r) => r.seq)).toEqual([1, 2]);
  });

  it('缺 jmx → skipped no-script；三路径空且无 settingsOutDir → skipped no-outdir；不迁移也不建目录', () => {
    const root = tmpRoot();
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const jmx = path.join(root, 'p', 'a.jmx');
    const recs = [
      legacy({ id: 's1', jmx: '   ', jtlPath: path.join(root, 'x.jtl') }),
      legacy({ id: 's2', jmx, jtlPath: '', reportDir: '', logPath: '' }),
    ];
    fs.writeFileSync(path.join(dataDir, 'jmeter-history.json'), JSON.stringify(recs), 'utf8');
    const res: any = migrateLegacyHistory({ dataDir, now: new Date('2026-12-29T10:00:00.000Z') });
    expect(res.migrated).toBe(0);
    expect(res.skipped).toEqual([
      { id: 's1', reason: 'no-script' },
      { id: 's2', reason: 'no-outdir' },
    ]);
    // 没有可迁记录：不产生任何 run 目录（只有记录里的 x.jtl 路径所在 root 本身）
    expect(fs.existsSync(path.join(root, scriptKeyOf(jmx)))).toBe(false);
    const report: any = JSON.parse(fs.readFileSync(res.reportPath, 'utf8'));
    expect(report.created).toEqual([]);
    expect(report.skipped).toEqual([
      { id: 's1', reason: 'no-script' },
      { id: 's2', reason: 'no-outdir' },
    ]);
  });

  it('settingsOutDir 兜底：三路径全空时落 settingsOutDir；at 缺失用 epoch；samples=0 → metrics null/saved false', () => {
    const root = tmpRoot();
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const settingsOut = path.join(root, 'settings-out');
    fs.mkdirSync(settingsOut, { recursive: true });
    const jmx = path.join(root, 'p', 'a.jmx');
    const recs = [
      legacy({ id: 's3', jmx, at: '', jtlPath: '', reportDir: '', logPath: '', samples: 0, errors: 0 }),
    ];
    fs.writeFileSync(path.join(dataDir, 'jmeter-history.json'), JSON.stringify(recs), 'utf8');
    const res: any = migrateLegacyHistory({ dataDir, settingsOutDir: settingsOut, now: new Date('2026-12-29T10:00:00.000Z') });
    expect(res.migrated).toBe(1);
    expect(res.skipped).toEqual([]);
    const rec: any = readRunJson(path.join(settingsOut, scriptKeyOf(jmx), '001'));
    expect(rec).not.toBeNull();
    expect(rec.runId).toBe('r-legacy-s3');
    expect(rec.seq).toBe(1);
    expect(rec.startedAt).toBe('1970-01-01T00:00:00.000Z');
    expect(rec.artifacts).toEqual({
      dir: '', jtl: '', log: '', engineLog: '', report: '', summary: '', compareMd: '', metricsCsv: '',
    });
    expect(rec.saved).toBe(false);
    expect(rec.metrics).toBeNull();
    expect(rec.metricsSource).toBe('');
    expect(fs.existsSync(path.join(dataDir, 'jmeter-history.json.bak'))).toBe(true);
    expect(fs.readdirSync(settingsOut)).toEqual([scriptKeyOf(jmx)]);
  });

  it('runId 生成：r-legacy-<id 去非法字符>，同批撞号追加 -2/-3；ok/code → success/failed/invalid 与 exitCode 映射', () => {
    const root = tmpRoot();
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const out = path.join(root, 'out');
    fs.mkdirSync(out, { recursive: true });
    const jmx = path.join(root, 'p', 'login.jmx');
    const recs = [
      legacy({ id: 'a/b:c 1', at: '2026-01-01T10:00:00.000Z', jmx, jtlPath: path.join(out, '1.jtl'), ok: false, code: null }),
      legacy({ id: 'a/b:c 1', at: '2026-01-01T11:00:00.000Z', jmx, jtlPath: path.join(out, '2.jtl'), ok: false, code: 0 }),
      legacy({ id: 'a/b:c 1', at: '2026-01-01T12:00:00.000Z', jmx, jtlPath: path.join(out, '3.jtl'), ok: true, code: null }),
    ];
    fs.writeFileSync(path.join(dataDir, 'jmeter-history.json'), JSON.stringify(recs), 'utf8');
    const res: any = migrateLegacyHistory({ dataDir });
    expect(res.migrated).toBe(3);
    expect(res.skipped).toEqual([]);
    const list = listRunRecords(out, scriptKeyOf(jmx));
    expect(list.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(list.map((r) => r.runId)).toEqual(['r-legacy-abc1', 'r-legacy-abc1-2', 'r-legacy-abc1-3']);
    expect(list.every((r) => isValidRunId(r.runId))).toBe(true);
    expect(list.map((r) => r.status)).toEqual(['invalid', 'invalid', 'success']);
    expect(list.map((r) => r.exitCode)).toEqual([null, 0, null]);
    expect(list.every((r) => r.migratedFrom === 'jmeter-history' && (r.script as any).hash === '' && r.compare === null && r.ownerPid === 0)).toBe(true);
    expect(list[0].error).toEqual({ stage: 'run', code: 'LEGACY', message: '' });
    expect(list[1].error).toEqual({ stage: 'run', code: 'LEGACY', message: '' });
    expect(list[2].error).toBeNull();
  });

  it('失败不抛：outRoot 被文件占位 → skipped write-failed、旧 history 保留不写 .bak；修复后重试续迁并按 runId 去重、报告 created 含两次', () => {
    const root = tmpRoot();
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const badRoot = path.join(root, 'blocked');
    fs.writeFileSync(badRoot, 'x', 'utf8'); // outRoot 是文件 → allocateSeq 的 mkdir 失败
    const goodOut = path.join(root, 'good');
    fs.mkdirSync(goodOut, { recursive: true });
    const jmxBad = path.join(root, 'p', 'bad.jmx');
    const jmxGood = path.join(root, 'p', 'good.jmx');
    const recs = [
      legacy({ id: 'f1', at: '2026-01-01T10:00:00.000Z', jmx: jmxBad, jtlPath: path.join(badRoot, 'f1.jtl') }),
      legacy({ id: 'f2', at: '2026-01-01T11:00:00.000Z', jmx: jmxGood, jtlPath: path.join(goodOut, 'f2.jtl') }),
    ];
    const historyText = JSON.stringify(recs);
    fs.writeFileSync(path.join(dataDir, 'jmeter-history.json'), historyText, 'utf8');
    const now = new Date('2026-12-29T10:00:00.000Z');
    const res: any = migrateLegacyHistory({ dataDir, now }); // 不抛
    expect(res.migrated).toBe(1);
    expect(res.skipped).toEqual([{ id: 'f1', reason: 'write-failed' }]);
    expect(fs.existsSync(path.join(dataDir, 'jmeter-history.json'))).toBe(true);
    expect(fs.readFileSync(path.join(dataDir, 'jmeter-history.json'), 'utf8')).toBe(historyText);
    expect(fs.existsSync(res.backupPath)).toBe(false);
    expect(fs.existsSync(res.reportPath)).toBe(true);
    const rep1: any = JSON.parse(fs.readFileSync(res.reportPath, 'utf8'));
    expect(rep1.created).toEqual([{ runDir: path.join(goodOut, scriptKeyOf(jmxGood), '001'), runId: 'r-legacy-f2', seq: 1 }]);
    expect(rep1.skipped).toEqual([{ id: 'f1', reason: 'write-failed' }]);

    // 修复阻挡后重试：f2 已迁（按 runId 去重，不重复建目录），只新迁 f1
    fs.rmSync(badRoot, { force: true });
    fs.mkdirSync(badRoot, { recursive: true });
    const res2: any = migrateLegacyHistory({ dataDir, now: new Date('2026-12-29T11:00:00.000Z') });
    expect(res2.migrated).toBe(1);
    expect(res2.skipped).toEqual([]);
    expect(fs.existsSync(path.join(dataDir, 'jmeter-history.json'))).toBe(false);
    expect(fs.existsSync(res2.backupPath)).toBe(true);
    const rep2: any = JSON.parse(fs.readFileSync(res2.reportPath, 'utf8'));
    expect(rep2.created.length).toBe(2);
    expect(rep2.created.map((c: any) => c.runId).sort()).toEqual(['r-legacy-f1', 'r-legacy-f2']);
    const badList = listRunRecords(badRoot, scriptKeyOf(jmxBad));
    const goodList = listRunRecords(goodOut, scriptKeyOf(jmxGood));
    expect(badList.length).toBe(1);
    expect(badList[0].runId).toBe('r-legacy-f1');
    expect(goodList.length).toBe(1);
    expect(goodList[0].runId).toBe('r-legacy-f2');
    expect(goodList[0].seq).toBe(1);
    // 三次调用 no-op
    const res3: any = migrateLegacyHistory({ dataDir, now });
    expect(res3.migrated).toBe(0);
    expect(res3.skipped).toEqual([]);
  });

  it('损坏的 jmeter-history.json / 文件不存在：不抛、不写报告不改名', () => {
    const root = tmpRoot();
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const noFile: any = migrateLegacyHistory({ dataDir });
    expect(noFile).toEqual({ migrated: 0, skipped: [], reportPath: '', backupPath: '' });
    fs.writeFileSync(path.join(dataDir, 'jmeter-history.json'), '{broken', 'utf8');
    const bad: any = migrateLegacyHistory({ dataDir });
    expect(bad.migrated).toBe(0);
    expect(bad.skipped).toEqual([{ id: '', reason: 'bad-history' }]);
    expect(bad.reportPath).toBe('');
    expect(bad.backupPath).toBe('');
    expect(fs.existsSync(path.join(dataDir, 'jmeter-history.json'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'jmeter-history.json.bak'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'jmeter-history.migrated.json'))).toBe(false);
  });
});

/* ======================= M4-B：制品清理 deleteRun / clearRunArtifacts / pruneRuns（AC-48） ======================= */

const M4B_ART_KEYS = ['dir', 'jtl', 'log', 'engineLog', 'report', 'summary', 'compareMd', 'metricsCsv'];

function artEmpty(art: any): boolean {
  if (!art || typeof art !== 'object') return false;
  const keys = Object.keys(art);
  return keys.length === 8 && M4B_ART_KEYS.every((k) => art[k] === '');
}

function errOf(fn: () => any): any {
  try { fn(); } catch (e) { return e; }
  return null;
}

/**
 * 造一次运行：run.json + 可选制品（result.jtl / jmeter.log / jmeter-engine.log / report/{index.html,stats.json} / compare.md / metrics.csv）
 * startedAt/endedAt 默认 2026-12-20T10:00:00Z / +30s；metrics 固定一份以便断言「保留」。
 */
function seedRun(root: string, key: string, seq: number, o: {
  withArtifacts?: boolean; report?: boolean; endedAt?: string | null; startedAt?: string; status?: string; artOverride?: Record<string, any>;
} = {}) {
  const L = runLayout(root, key, seq);
  fs.mkdirSync(L.dir, { recursive: true });
  const withArt = o.withArtifacts !== false;
  const withReport = withArt && o.report !== false;
  if (withArt) {
    fs.writeFileSync(L.jtl, 'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect\n1000,100,A,200,OK,T,text,true,,0,0,1,1,http://x,0,0,0\n', 'utf8');
    fs.writeFileSync(L.log, 'log-line\n', 'utf8');
    fs.writeFileSync(L.engineLog, 'engine-line\n', 'utf8');
    if (withReport) {
      fs.mkdirSync(L.reportDir, { recursive: true });
      fs.writeFileSync(path.join(L.reportDir, 'index.html'), '<html>ok</html>', 'utf8');
      fs.writeFileSync(path.join(L.reportDir, 'stats.json'), '{"a":1}', 'utf8');
    }
    fs.writeFileSync(path.join(L.dir, 'compare.md'), '# compare\n', 'utf8');
    fs.writeFileSync(path.join(L.dir, 'metrics.csv'), 'm\n', 'utf8');
  }
  const startedAt = o.startedAt || '2026-12-20T10:00:00.000Z';
  const endedAt = o.endedAt !== undefined ? o.endedAt : '2026-12-20T10:00:30.000Z';
  const artifacts = Object.assign(
    withArt ? {
      dir: L.dir, jtl: L.jtl, log: L.log, engineLog: L.engineLog,
      report: withReport ? L.reportDir : '', summary: '',
      compareMd: path.join(L.dir, 'compare.md'), metricsCsv: path.join(L.dir, 'metrics.csv'),
    } : {},
    o.artOverride || {},
  );
  const rec = buildRunRecord({
    runId: 'r-20261220-1000' + String(seq).padStart(2, '0') + '-a' + String(seq % 10),
    seq,
    jmxPath: 'C:/proj/login.jmx',
    scriptKey: key,
    name: 'login.jmx',
    scriptHash: 'hash-abc',
    params: { threads: 10, loops: 2, rampUpSec: 1, durationSec: 2, syncTimer: false, mode: 'report', jmeterVersion: '5.4.3', javaMajor: 17, threadsEffective: true, loopsEffective: true, extraArgsHash: '' },
    startedAt,
    endedAt,
    durationMs: 30000,
    status: (o.status as any) || 'success',
    exitCode: 0,
    saved: withArt,
    artifacts,
    metrics: { samples: 40, errors: 1, errorPct: 2.5, avg: 100, min: 50, max: 200, p50: 100, p90: 150, p95: 160, p99: 190, spanMs: 3900, tps: 10.2, byLabel: [], truncated: false, omitted: false },
    metricsSource: 'jtl',
    compare: { ruleVersion: 1, verdict: 'improved' },
    appVersion: '1.51.1',
    error: null,
    ownerPid: 0,
  });
  writeRunJson(L.dir, rec);
  return { L, rec };
}

describe('perf-store · M4-B deleteRun（删整次运行目录；幂等；路径校验）', () => {
  const KEY = 'login-abc12345';

  it('删除 002：整目录删掉、artifactsRemoved 列出实际制品；001/003/004 与兄弟脚本目录、根下文件原样；index.lastSeq 不回退、序号不回收（下一次 005）', () => {
    const root = tmpRoot();
    for (const s of [1, 2, 3, 4]) seedRun(root, KEY, s);
    seedRun(root, 'other-deadbeef', 1);
    fs.writeFileSync(path.join(root, 'outside.txt'), 'keep', 'utf8');
    writeIndex(scriptRootOf(root, KEY), { lastSeq: 4, scriptKey: KEY, updatedAt: 't0' });

    const r1: any = deleteRun(root, KEY, 2);
    expect(r1.deleted).toBe(true);
    expect([...r1.artifactsRemoved].sort()).toEqual(['compare.md', 'jmeter-engine.log', 'jmeter.log', 'metrics.csv', 'report', 'result.jtl']);
    expect(fs.existsSync(runLayout(root, KEY, 2).dir)).toBe(false);
    expect(listRunRecords(root, KEY).map((r: any) => r.seq)).toEqual([1, 3, 4]);
    for (const s of [1, 3, 4]) {
      expect(fs.existsSync(runLayout(root, KEY, s).jtl)).toBe(true);
      expect(readRunJson(runLayout(root, KEY, s).dir)!.saved).toBe(true);
    }
    expect(fs.existsSync(runLayout(root, 'other-deadbeef', 1).jtl)).toBe(true);
    expect(fs.existsSync(path.join(root, 'outside.txt'))).toBe(true);
    // 高水位不回退：index.lastSeq 不变；下一次分配 005（002 不回收）
    expect(readIndex(scriptRootOf(root, KEY)).lastSeq).toBe(4);
    expect(allocateSeq(root, KEY).seq).toBe(5);

    // 幂等：再删 002 / 删不存在的 099 → deleted:false，不抛
    expect(deleteRun(root, KEY, 2)).toEqual({ deleted: false, artifactsRemoved: [] });
    expect(deleteRun(root, KEY, 99)).toEqual({ deleted: false, artifactsRemoved: [] });
    // allocateSeq 只占位了空目录 005（还没写 run.json）；记录列表仍为 1/3/4，且 005 目录已存在（002 不回收）
    expect(listRunRecords(root, KEY).map((r: any) => r.seq)).toEqual([1, 3, 4]);
    expect(fs.existsSync(runLayout(root, KEY, 5).dir)).toBe(true);
  });

  it('参数校验（E_USAGE，不删任何东西）：scriptKey 非法 / 含分隔符与 .. / seq 非正整数 / outRoot 非绝对路径', () => {
    const root = tmpRoot();
    seedRun(root, KEY, 1);
    seedRun(root, KEY, 2);
    const dir1 = runLayout(root, KEY, 1).dir;
    fs.mkdirSync(path.join(root, 'evil-target'), { recursive: true });
    fs.writeFileSync(path.join(root, 'evil-target', 'x.txt'), 'x', 'utf8');

    const badKeys = ['', '../evil', '..\\evil', 'a/b-12345678', 'a\\b-12345678', 'nosuffix', 'login-XYZ12345', 'login-1234567', 'login-123456789', 'login-abc12345/..', 'login-abc12345:x'];
    for (const k of badKeys) {
      const e = errOf(() => deleteRun(root, k as any, 1));
      expect(e && e.code, `scriptKey=${JSON.stringify(k)} 应被拒`).toBe('E_USAGE');
    }
    for (const s of [0, -1, 1.5, '2', NaN, Infinity, null, undefined, true]) {
      const e = errOf(() => deleteRun(root, KEY, s as any));
      expect(e && e.code, `seq=${String(s)} 应被拒`).toBe('E_USAGE');
    }
    expect((errOf(() => deleteRun('', KEY, 1)) || {}).code).toBe('E_USAGE');
    expect((errOf(() => deleteRun('rel-out', KEY, 1)) || {}).code).toBe('E_USAGE');
    // 以上全部没删东西
    expect(fs.existsSync(dir1)).toBe(true);
    expect(listRunRecords(root, KEY).map((r: any) => r.seq)).toEqual([1, 2]);
    expect(fs.existsSync(path.join(root, 'evil-target', 'x.txt'))).toBe(true);
  });

  it('目标目录存在但不是合法 run 记录（无 run.json / 损坏 / schema>1）→ E_USAGE 且目录不被删', () => {
    const root = tmpRoot();
    const kNo = 'norec-11112222';
    const dNo = runLayout(root, kNo, 1).dir;
    fs.mkdirSync(dNo, { recursive: true });
    fs.writeFileSync(path.join(dNo, 'result.jtl'), 'x', 'utf8');
    expect((errOf(() => deleteRun(root, kNo, 1)) || {}).code).toBe('E_USAGE');
    expect(fs.existsSync(dNo)).toBe(true);
    expect(fs.existsSync(path.join(dNo, 'result.jtl'))).toBe(true);

    const kBad = 'badrec-33334444';
    const dBad = runLayout(root, kBad, 1).dir;
    fs.mkdirSync(dBad, { recursive: true });
    fs.writeFileSync(path.join(dBad, 'run.json'), '{broken', 'utf8');
    expect((errOf(() => deleteRun(root, kBad, 1)) || {}).code).toBe('E_USAGE');
    expect(fs.existsSync(dBad)).toBe(true);

    const kNew = 'newer-55556666';
    const dNew = runLayout(root, kNew, 1).dir;
    fs.mkdirSync(dNew, { recursive: true });
    fs.writeFileSync(path.join(dNew, 'run.json'), JSON.stringify({ schema: 2, runId: 'r-20261220-100001-a1' }), 'utf8');
    expect((errOf(() => deleteRun(root, kNew, 1)) || {}).code).toBe('E_USAGE');
    expect(fs.existsSync(path.join(dNew, 'run.json'))).toBe(true);
  });
});

describe('perf-store · M4-B clearRunArtifacts（清制品、保留 run.json/metrics；AC-48）', () => {
  const KEY = 'login-abc12345';

  it('清一次运行：目录只剩 run.json；artifacts 8 键全 ""、saved false；metrics/status/compare/runId 原样；幂等；目录外与其它运行的文件不受影响', () => {
    const root = tmpRoot();
    const a = seedRun(root, KEY, 1);
    const b = seedRun(root, KEY, 2);
    const outside = path.join(root, 'outside.jtl');
    fs.writeFileSync(outside, 'outside', 'utf8');

    const out: any = clearRunArtifacts(a.L.dir);
    expect(out).toBeTruthy();
    expect(artEmpty(out.artifacts)).toBe(true);
    expect(out.saved).toBe(false);
    expect(out.metrics).toEqual(a.rec.metrics); // metrics 保留
    expect(out.status).toBe('success');
    expect(out.runId).toBe(a.rec.runId);
    expect(out.compare).toEqual({ ruleVersion: 1, verdict: 'improved' });
    expect(out.metricsSource).toBe('jtl');
    expect(out.artifacts).toEqual({ dir: '', jtl: '', log: '', engineLog: '', report: '', summary: '', compareMd: '', metricsCsv: '' });
    // 目录只剩 run.json；run.json 内容与返回值一致
    expect(fs.readdirSync(a.L.dir)).toEqual(['run.json']);
    const disk: any = JSON.parse(fs.readFileSync(path.join(a.L.dir, 'run.json'), 'utf8'));
    expect(disk).toEqual(out);
    expect(artEmpty(disk.artifacts)).toBe(true);
    expect(disk.saved).toBe(false);
    expect(disk.metrics.samples).toBe(40);

    // 其它运行与目录外文件不受影响
    expect(fs.existsSync(b.L.jtl)).toBe(true);
    expect(fs.existsSync(b.L.reportDir)).toBe(true);
    expect(fs.readFileSync(outside, 'utf8')).toBe('outside');

    // 幂等：再清一次仍成功、字段仍为空
    const again: any = clearRunArtifacts(a.L.dir);
    expect(artEmpty(again.artifacts)).toBe(true);
    expect(again.saved).toBe(false);
    expect(fs.readdirSync(a.L.dir)).toEqual(['run.json']);
  });

  it('只删 runDir 内白名单制品：artifacts 记录指向目录外（旧绝对路径）也不动外部文件；残留文件再次清可清掉', () => {
    const root = tmpRoot();
    const outside = path.join(root, 'keep-me.jtl');
    fs.writeFileSync(outside, 'keep-me', 'utf8');
    const a = seedRun(root, KEY, 1, { artOverride: { jtl: outside } });
    const out: any = clearRunArtifacts(a.L.dir);
    expect(out).toBeTruthy();
    expect(artEmpty(out.artifacts)).toBe(true);
    expect(fs.existsSync(outside)).toBe(true); // 不跟随 artifacts 里记录的外部路径
    expect(fs.readdirSync(a.L.dir)).toEqual(['run.json']);
    // 外部再冒出残留 result.jtl → 再清一次能清掉
    fs.writeFileSync(a.L.jtl, 'stray', 'utf8');
    const out2: any = clearRunArtifacts(a.L.dir);
    expect(artEmpty(out2.artifacts)).toBe(true);
    expect(fs.readdirSync(a.L.dir)).toEqual(['run.json']);
  });

  it('无效输入：目录不存在 / 无 run.json / 损坏 / schema>1 → 返回 null 且不删任何东西', () => {
    const root = tmpRoot();
    expect(clearRunArtifacts(path.join(root, 'no-such-dir'))).toBeNull();
    expect(clearRunArtifacts('')).toBeNull();

    const k1 = 'norec-11112222';
    const d1 = runLayout(root, k1, 1).dir;
    fs.mkdirSync(d1, { recursive: true });
    fs.writeFileSync(path.join(d1, 'result.jtl'), 'x', 'utf8');
    expect(clearRunArtifacts(d1)).toBeNull();
    expect(fs.existsSync(path.join(d1, 'result.jtl'))).toBe(true);

    const k2 = 'badrec-33334444';
    const d2 = runLayout(root, k2, 1).dir;
    fs.mkdirSync(d2, { recursive: true });
    fs.writeFileSync(path.join(d2, 'run.json'), '{broken', 'utf8');
    fs.writeFileSync(path.join(d2, 'result.jtl'), 'x', 'utf8');
    expect(clearRunArtifacts(d2)).toBeNull();
    expect(fs.existsSync(path.join(d2, 'result.jtl'))).toBe(true);

    const k3 = 'newer-55556666';
    const d3 = runLayout(root, k3, 1).dir;
    fs.mkdirSync(d3, { recursive: true });
    const orig = JSON.stringify({ schema: 2, runId: 'r-20261220-100001-a1', artifacts: { jtl: 'x' }, saved: true });
    fs.writeFileSync(path.join(d3, 'run.json'), orig, 'utf8');
    fs.writeFileSync(path.join(d3, 'result.jtl'), 'x', 'utf8');
    expect(clearRunArtifacts(d3)).toBeNull();
    expect(fs.readFileSync(path.join(d3, 'run.json'), 'utf8')).toBe(orig);
    expect(fs.existsSync(path.join(d3, 'result.jtl'))).toBe(true);
  });
});

describe('perf-store · M4-B pruneRuns（AC-48：保留全部 run.json，超 keep 清制品；幂等；dryRun）', () => {
  const KEY = 'login-abc12345';
  function seed25(root: string, key = KEY) {
    for (let s = 1; s <= 25; s++) seedRun(root, key, s);
    writeIndex(scriptRootOf(root, key), { lastSeq: 25, scriptKey: key, updatedAt: 't0' });
  }

  it('AC-48：25 次运行 keep=20 → deleted 列最旧 5 次（seq 1..5、freedBytes>0）、kept 20；这 5 个目录只剩 run.json 且 artifacts 全 ""/saved false/metrics 保留/status 不变；其余 20 次制品完好；25 份 run.json 都在；index 不动', () => {
    const root = tmpRoot();
    seed25(root);
    const sr = scriptRootOf(root, KEY);

    const r1: any = pruneRuns(root, KEY, { keep: 20 });
    expect(r1.dryRun).toBe(false);
    expect(r1.kept).toBe(20);
    expect(r1.deleted.map((d: any) => d.seq)).toEqual([1, 2, 3, 4, 5]);
    for (const d of r1.deleted) {
      expect(Number.isFinite(d.freedBytes)).toBe(true);
      expect(d.freedBytes).toBeGreaterThan(0);
    }
    for (let s = 1; s <= 5; s++) {
      const L = runLayout(root, KEY, s);
      expect(fs.readdirSync(L.dir)).toEqual(['run.json']);
      const rj: any = JSON.parse(fs.readFileSync(path.join(L.dir, 'run.json'), 'utf8'));
      expect(artEmpty(rj.artifacts)).toBe(true);
      expect(rj.saved).toBe(false);
      expect(rj.metrics).toMatchObject({ samples: 40, errors: 1, errorPct: 2.5, avg: 100, tps: 10.2 });
      expect(rj.metrics.omitted).toBe(false);
      expect(rj.status).toBe('success');
      expect(rj.runId).toBe('r-20261220-1000' + String(s).padStart(2, '0') + '-a' + String(s % 10));
      expect(rj.metricsSource).toBe('jtl');
    }
    for (let s = 6; s <= 25; s++) {
      const L = runLayout(root, KEY, s);
      expect(fs.existsSync(L.jtl)).toBe(true);
      expect(fs.existsSync(path.join(L.reportDir, 'index.html'))).toBe(true);
      const rj: any = JSON.parse(fs.readFileSync(path.join(L.dir, 'run.json'), 'utf8'));
      expect(rj.saved).toBe(true);
      expect(rj.artifacts.jtl).toBe(L.jtl);
      expect(rj.artifacts.report).toBe(L.reportDir);
    }
    // 全部 25 份 run.json 仍在；index.json 未被 prune 改动
    expect(listRunRecords(root, KEY).map((r: any) => r.seq)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(readIndex(sr).lastSeq).toBe(25);
  });

  it('幂等：再跑一次 keep=20 → deleted [] / kept 25，什么都不动；dryRun:true 只报告不实删（deleted 1..5 带 freedBytes、kept 20、目录与 run.json 原样）', () => {
    const root = tmpRoot();
    seed25(root);
    const r1: any = pruneRuns(root, KEY, { keep: 20 });
    expect(r1.deleted.map((d: any) => d.seq)).toEqual([1, 2, 3, 4, 5]);
    const after1 = fs.readFileSync(runLayout(root, KEY, 1).dir + path.sep + 'run.json', 'utf8');
    const r2: any = pruneRuns(root, KEY, { keep: 20 });
    expect(r2.deleted).toEqual([]);
    expect(r2.kept).toBe(25);
    expect(r2.dryRun).toBe(false);
    expect(fs.readFileSync(runLayout(root, KEY, 1).dir + path.sep + 'run.json', 'utf8')).toBe(after1);
    expect(fs.existsSync(runLayout(root, KEY, 25).jtl)).toBe(true);

    // dryRun on fresh root：报告与真实执行一致，但一个文件都不删、run.json 一个字节都不变
    const root2 = tmpRoot();
    seed25(root2);
    const before6 = fs.readFileSync(path.join(runLayout(root2, KEY, 6).dir, 'run.json'), 'utf8');
    const before1 = fs.readFileSync(path.join(runLayout(root2, KEY, 1).dir, 'run.json'), 'utf8');
    const dry: any = pruneRuns(root2, KEY, { keep: 20, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.kept).toBe(20);
    expect(dry.deleted.map((d: any) => d.seq)).toEqual([1, 2, 3, 4, 5]);
    for (const d of dry.deleted) expect(d.freedBytes).toBeGreaterThan(0);
    for (let s = 1; s <= 25; s++) expect(fs.existsSync(runLayout(root2, KEY, s).jtl)).toBe(true);
    expect(fs.existsSync(path.join(runLayout(root2, KEY, 1).reportDir, 'index.html'))).toBe(true);
    expect(fs.readFileSync(path.join(runLayout(root2, KEY, 1).dir, 'run.json'), 'utf8')).toBe(before1);
    expect(fs.readFileSync(path.join(runLayout(root2, KEY, 6).dir, 'run.json'), 'utf8')).toBe(before6);
    // dryRun 报的 freedBytes 与真实执行一致
    const real: any = pruneRuns(root2, KEY, { keep: 20 });
    expect(real.deleted.map((d: any) => [d.seq, d.freedBytes])).toEqual(dry.deleted.map((d: any) => [d.seq, d.freedBytes]));
  });

  it('keep 语义：默认 20；keep=23 → 清 1..2；keep=1 → 清 1..24 只留最新 1 次（不误删最新 keep 个）；keep=0 按 clamp 下限 1；keep=5000/非数字按上限 1000 / 默认 20', () => {
    let root = tmpRoot();
    seed25(root);
    const def: any = pruneRuns(root, KEY, {});
    expect(def.deleted.map((d: any) => d.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(def.kept).toBe(20);
    expect(def.dryRun).toBe(false);

    root = tmpRoot();
    seed25(root);
    const k23: any = pruneRuns(root, KEY, { keep: 23 });
    expect(k23.deleted.map((d: any) => d.seq)).toEqual([1, 2]);
    expect(k23.kept).toBe(23);
    for (let s = 3; s <= 25; s++) expect(fs.existsSync(runLayout(root, KEY, s).jtl)).toBe(true);

    root = tmpRoot();
    seed25(root);
    const k1: any = pruneRuns(root, KEY, { keep: 1 });
    expect(k1.deleted.map((d: any) => d.seq)).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
    expect(k1.kept).toBe(1);
    // 最新 1 次（seq 25）制品完全没动
    for (const p of [runLayout(root, KEY, 25).jtl, runLayout(root, KEY, 25).log, runLayout(root, KEY, 25).engineLog, path.join(runLayout(root, KEY, 25).reportDir, 'index.html')]) {
      expect(fs.existsSync(p)).toBe(true);
    }
    expect(fs.readdirSync(runLayout(root, KEY, 25).dir).sort()).toContain('result.jtl');

    root = tmpRoot();
    seed25(root);
    const k0: any = pruneRuns(root, KEY, { keep: 0 }); // clamp 到下限 1
    expect(k0.deleted.length).toBe(24);
    expect(k0.kept).toBe(1);
    expect(fs.existsSync(runLayout(root, KEY, 25).jtl)).toBe(true);

    root = tmpRoot();
    seed25(root);
    const kBig: any = pruneRuns(root, KEY, { keep: 5000 }); // clamp 到上限 1000 → 全保留
    expect(kBig.deleted).toEqual([]);
    expect(kBig.kept).toBe(25);
    expect(fs.existsSync(runLayout(root, KEY, 1).jtl)).toBe(true);

    root = tmpRoot();
    seed25(root);
    const kBad: any = pruneRuns(root, KEY, { keep: 'abc' as any }); // 非数字 → 默认 20
    expect(kBad.deleted.map((d: any) => d.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(kBad.kept).toBe(20);
  });

  it('days 过滤：只清「超出 keep 且距结束 ≥ days 天」的旧运行；未满 days 的即使超出 keep 也保留；days 非法 → E_USAGE', () => {
    const root = tmpRoot();
    const DAY = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const iso = (daysAgo: number) => new Date(now - daysAgo * DAY).toISOString();
    // seq1=30 天前、seq2=20 天前、seq3=10 天前、seq4=2 天前、seq5=刚刚
    seedRun(root, KEY, 1, { endedAt: iso(30) });
    seedRun(root, KEY, 2, { endedAt: iso(20) });
    seedRun(root, KEY, 3, { endedAt: iso(10) });
    seedRun(root, KEY, 4, { endedAt: iso(2) });
    seedRun(root, KEY, 5, { endedAt: iso(0) });

    // keep=1 + days=7：超出 keep 的 1..4 里只有 ≥7 天的 1..3 被清；seq4（2 天前）与 seq5（最新）保留
    const r: any = pruneRuns(root, KEY, { keep: 1, days: 7 });
    expect(r.deleted.map((d: any) => d.seq)).toEqual([1, 2, 3]);
    expect(r.kept).toBe(2);
    for (const s of [1, 2, 3]) expect(fs.readdirSync(runLayout(root, KEY, s).dir)).toEqual(['run.json']);
    for (const s of [4, 5]) expect(fs.existsSync(runLayout(root, KEY, s).jtl)).toBe(true);
    // 再跑：没有新的可清
    const r2: any = pruneRuns(root, KEY, { keep: 1, days: 7 });
    expect(r2.deleted).toEqual([]);
    expect(r2.kept).toBe(5);

    // keep 足够大（5）→ 全部在最近 keep 个内，即使 days=7 也不清
    const root2 = tmpRoot();
    seedRun(root2, KEY, 1, { endedAt: iso(30) });
    seedRun(root2, KEY, 2, { endedAt: iso(20) });
    const rKeep: any = pruneRuns(root2, KEY, { keep: 5, days: 7 });
    expect(rKeep.deleted).toEqual([]);
    expect(rKeep.kept).toBe(2);
    expect(fs.existsSync(runLayout(root2, KEY, 1).jtl)).toBe(true);

    // days 非法 → E_USAGE
    for (const bad of [0, -1, 0.5, '7', NaN]) {
      const e = errOf(() => pruneRuns(root2, KEY, { days: bad as any }));
      expect(e && e.code, `days=${String(bad)} 应被拒`).toBe('E_USAGE');
    }
    expect(fs.existsSync(runLayout(root2, KEY, 1).jtl)).toBe(true);
  });

  it('边界：无该脚本目录 → {deleted:[],kept:0,dryRun}；全部无制品 → deleted [] 且不重复计；损坏 run.json 的旧目录不计数不被删；只动目标 scriptKey；非法 scriptKey / 相对 outRoot → E_USAGE', () => {
    const root = tmpRoot();
    // 不存在的脚本目录
    expect(pruneRuns(root, 'nope-12345678', {})).toEqual({ deleted: [], kept: 0, dryRun: false });
    expect(pruneRuns(root, 'nope-12345678', { dryRun: true })).toEqual({ deleted: [], kept: 0, dryRun: true });

    // 全部无制品（saveResult=false 类运行）→ 无可清，不列入 deleted
    const K2 = 'noart-aaaa1111';
    for (const s of [1, 2, 3]) seedRun(root, K2, s, { withArtifacts: false });
    const rNo: any = pruneRuns(root, K2, { keep: 1 });
    expect(rNo.deleted).toEqual([]);
    expect(rNo.kept).toBe(3);
    expect(readRunJson(runLayout(root, K2, 1).dir)!.saved).toBe(false);

    // 损坏 run.json 的旧目录（001）不计数、不被删；valid 5/6 中 keep=1 → 清 5、留 6
    const K3 = 'corrupt-bbbb2222';
    const sr3 = scriptRootOf(root, K3);
    fs.mkdirSync(path.join(sr3, '001'), { recursive: true });
    fs.writeFileSync(path.join(sr3, '001', 'run.json'), '{broken', 'utf8');
    fs.writeFileSync(path.join(sr3, '001', 'result.jtl'), 'old', 'utf8');
    seedRun(root, K3, 5);
    seedRun(root, K3, 6);
    const r3: any = pruneRuns(root, K3, { keep: 1 });
    expect(r3.deleted.map((d: any) => d.seq)).toEqual([5]);
    expect(r3.kept).toBe(1);
    expect(fs.existsSync(path.join(sr3, '001', 'result.jtl'))).toBe(true); // 损坏记录不碰
    expect(fs.existsSync(runLayout(root, K3, 6).jtl)).toBe(true);
    expect(fs.existsSync(runLayout(root, K3, 5).jtl)).toBe(false);

    // 只动目标 scriptKey：兄弟脚本的旧运行不受影响
    const K4 = 'other-cccc3333';
    seedRun(root, K4, 1);
    seedRun(root, K4, 2);
    pruneRuns(root, K3, { keep: 1 });
    expect(fs.existsSync(runLayout(root, K4, 1).jtl)).toBe(true);
    expect(fs.existsSync(runLayout(root, K4, 2).jtl)).toBe(true);

    // 非法 scriptKey / 相对 outRoot → E_USAGE
    for (const k of ['', '../evil', 'a/b-12345678', 'nosuffix', 'login-XYZ12345', 'login-1234567']) {
      expect((errOf(() => pruneRuns(root, k as any, {})) || {}).code, `scriptKey=${JSON.stringify(k)}`).toBe('E_USAGE');
    }
    expect((errOf(() => pruneRuns('rel-out', K4, {})) || {}).code).toBe('E_USAGE');
    expect(fs.existsSync(runLayout(root, K4, 1).jtl)).toBe(true);
  });
});
