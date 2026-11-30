import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUCKET_INDEX_KEYS,
  BUCKET_INDEX_NAME,
  BUCKET_INDEX_TMP,
  COOKIE_STORE_RELS,
  SIZE_LIMITS,
  aliasOf,
  bucketDirNameOf,
  bucketDirOf,
  bucketHashOf,
  bucketKeyOf,
  createProfileStore,
  decideLegacyMigration,
  emptyBucketIndex,
  findBucketOf,
  isBucketDirName,
  isDirectBucketOf,
  mergeDiskBuckets,
  originOf,
  parseBucketIndex,
  profileStore,
  removeBucketOf,
  serializeBucketIndex,
  upsertBucketOf,
} from '../../../electron/el-profile-store.js';
import { ERR, MSG, PROFILE_DIR_NAME, isInsideProfile, profileDirOf } from '../../../electron/element-args.js';

/**
 * 元素库 1.37 [E1] · 登录态 profile 分桶与磁盘编排（契约 v2 §3.2–§3.10）。
 *
 * 执行前提（M2 裁决）：这些用例**直接 require `electron/el-profile-store.js`**（它不加载 Electron），
 * 用 `createProfileStore({ fsLike, hashOf })` 在 `os.tmpdir()` 里跑，不在真实 `.pm-profile` 上跑。
 *
 * 覆盖：桶键（§3.10-1）/ 索引 round-trip（-2）/ 原子写序列（-3）/ ensure 幂等（-4）/
 * 碰撞（-5）/ 首跑迁移（-6）/ 不迁移（-7）/ rename 失败回退（-8）/
 * 清理红线（-10）/ 索引损坏反推（-11）/ 多余目录入参忽略（-14）。
 *
 * ⚠️ 本文件里的「迁移前后 cookie 指纹一致」只是 **E1-08 的辅助证据**：契约 v2 §3.4.1 明文
 * 「只跑单测/桩不算通过」，真正的判据（真实 Chrome 登录 + 迁移后 verdict 仍 logged-in）
 * 由 QA 按五步构造实跑，不在本文件冒充。
 */

const WORK_ROOT = () => path.join(os.tmpdir(), `pm-el-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
const tmpDirs: string[] = [];

function mkWorkDir(label: string): string {
  const dir = path.join(WORK_ROOT(), label);
  fs.mkdirSync(dir, { recursive: true });
  tmpDirs.push(dir);
  return dir;
}

/** 「等价 legacy」现场：Chrome 会把 Default/ 与 Local State 直接写在 profile 根下 */
function seedLegacy(root: string, cookieBody: string): void {
  fs.mkdirSync(path.join(root, 'Default', 'Network'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Default', 'Network', 'Cookies'), cookieBody, 'utf8');
  fs.writeFileSync(path.join(root, 'Local State'), `{"body":"${cookieBody}"}`, 'utf8');
}

/** 记录调用序列的 fsLike（可真调、也可对某个方法抛错；契约 §3.10-3 / -8 的桩形态） */
function recordingFs(overrides: Record<string, (...args: any[]) => any> = {}) {
  const calls: Array<{ fn: string; args: any[] }> = [];
  const names = ['existsSync', 'readFileSync', 'writeFileSync', 'mkdirSync', 'renameSync', 'readdirSync', 'rmSync', 'statSync', 'lstatSync', 'copyFileSync', 'copyFile'];
  const api: any = {};
  for (const name of names) {
    api[name] = (...args: any[]) => {
      calls.push({ fn: name, args });
      if (overrides[name]) return overrides[name](...args);
      const impl = (fs as any)[name];
      return typeof impl === 'function' ? impl(...args) : undefined;
    };
  }
  api.calls = calls;
  api.count = (fn: string) => calls.filter((c) => c.fn === fn).length;
  return api;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(path.dirname(dir), { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
  }
});

describe('§3.10-1 桶键：origin|alias → sha256 前 16 位（确定性与归一）', () => {
  it('同一 origin + alias 两次调用同 hash（确定性）', () => {
    const a = bucketHashOf('https://a.example.com', '测试账号');
    expect(a).toBe(bucketHashOf('https://a.example.com', '测试账号'));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });

  it('不同 alias → 不同 hash；大小写**不**归一（取严一侧，宁可多登录一次也不串号）', () => {
    expect(bucketHashOf('https://a.example.com', '账号A')).not.toBe(bucketHashOf('https://a.example.com', '账号B'));
    expect(bucketHashOf('https://a.example.com', 'Test')).not.toBe(bucketHashOf('https://a.example.com', 'test'));
    expect(aliasOf('  Test   账号 ')).toBe('Test 账号');
    expect(aliasOf(undefined)).toBe('');
  });

  it('`https://a.com` 与 `https://a.com:443` 同桶；端口 / scheme 不同则不同桶', () => {
    expect(bucketHashOf('https://a.com', '')).toBe(bucketHashOf('https://a.com:443', ''));
    expect(bucketHashOf('https://a.com:8080', '')).not.toBe(bucketHashOf('https://a.com', ''));
    expect(bucketHashOf('http://a.com', '')).not.toBe(bucketHashOf('https://a.com', ''));
    expect(bucketKeyOf('https://a.com', '')).toBe('https://a.com|');
  });

  it('originOf 只认 http(s)；非 http(s) / 解析不出 → 空串', () => {
    expect(originOf('https://a.com/x?y=1')).toBe('https://a.com');
    expect(originOf('ftp://a.com')).toBe('');
    expect(originOf('a.com')).toBe('');
  });

  it('桶目录名恒为 `p-` + 16 小写 hex（长度 18，无 : / 大小写混杂）', () => {
    const name = bucketDirNameOf(bucketHashOf('https://a.example.com:8080', '中文 别名'));
    expect(name).toHaveLength(18);
    expect(name.slice(0, 2)).toBe('p-');
    expect(name).toBe(name.toLowerCase());
    expect(name).not.toMatch(/[:/\\]/);
    expect(isBucketDirName(name)).toBe(true);
  });

  it('非法 hash → 空目录名（否则 path.join(root,"") 会等于根目录 = 删整个 profile）', () => {
    for (const bad of ['', 'xyz', '0123456789abcde', '0123456789abcdef0', null, undefined, 'p-0123456789abcdef']) {
      expect(bucketDirNameOf(bad)).toBe('');
      expect(bucketDirOf('C:/work/pw', bad)).toBe('');
    }
  });
});

describe('§3.10-2 索引：serialize ↔ parse round-trip、键集合、无敏感键名', () => {
  it('round-trip 深相等', () => {
    const index = upsertBucketOf(emptyBucketIndex(), {
      hash: '0123456789abcdef',
      key: 'https://a.example.com|A',
      origin: 'https://a.example.com',
      accountAlias: 'A',
      createdAt: 'T0',
      lastUsedAt: 'T1',
      migratedFrom: 'legacy',
    });
    const parsed = parseBucketIndex(serializeBucketIndex(index));
    expect(parsed.corrupt).toBe(false);
    expect(parsed.index).toEqual(index);
  });

  it('条目键集合 ⊆ {hash,key,origin,accountAlias,createdAt,lastUsedAt,migratedFrom}', () => {
    const text = serializeBucketIndex(upsertBucketOf(emptyBucketIndex(), {
      hash: '0123456789abcdef', key: 'k', origin: 'o', accountAlias: 'a', createdAt: 'T0', lastUsedAt: 'T1',
    }));
    const rows = JSON.parse(text).buckets;
    for (const row of rows) {
      for (const key of Object.keys(row)) expect(BUCKET_INDEX_KEYS).toContain(key);
    }
  });

  it('序列化文本里没有 cookie / token / password / secret / session 字样（不加密也不存凭证）', () => {
    const text = serializeBucketIndex(upsertBucketOf(emptyBucketIndex(), {
      hash: '0123456789abcdef', key: 'https://a.example.com|A', origin: 'https://a.example.com', accountAlias: 'A', createdAt: 'T0', lastUsedAt: 'T1',
    }));
    expect(text).not.toMatch(/cookie|token|password|secret|session/i);
  });

  it('坏 JSON / 结构不合 → corrupt:true + 空索引（调用方据此反推，不许删目录）', () => {
    for (const bad of ['{', '[1]', '{"v":1}', '{"buckets":"x"}']) {
      const r = parseBucketIndex(bad);
      expect(r.corrupt).toBe(true);
      expect(r.index.buckets).toEqual([]);
    }
    expect(parseBucketIndex(null)).toMatchObject({ corrupt: false, missing: true });
  });

  it('脏 hash 条目被丢弃；find / remove 按 hash 定位', () => {
    const r = parseBucketIndex(JSON.stringify({
      v: 1,
      buckets: [{ hash: '0123456789abcdef', key: 'k' }, { hash: 'bad', key: 'x' }],
    }));
    expect(r.index.buckets).toHaveLength(1);
    const idx = r.index;
    expect(findBucketOf(idx, '0123456789abcdef')).toBeTruthy();
    expect(removeBucketOf(idx, '0123456789abcdef').buckets).toEqual([]);
  });
});

describe('§3.10-3 索引原子写：先写 .tmp 再 rename，不许直写正式文件', () => {
  it('调用序列里出现 writeFileSync(*__buckets.json.tmp) 且随后 renameSync(tmp → __buckets.json)', () => {
    const workDir = mkWorkDir('atomic');
    const fake = recordingFs();
    const store = createProfileStore({ fsLike: fake });
    const hash = store.bucketHashOf('https://a.example.com', '');
    expect(store.ensureBucket({ workDir, origin: 'https://a.example.com', accountAlias: '', hash }).ok).toBe(true);

    const writes = fake.calls.filter((c: { fn: string; args: any[] }) => c.fn === 'writeFileSync').map((c: { args: any[] }) => String(c.args[0]));
    // 只有索引 tmp 一次写（+ 没有别的东西被直写）
    expect(writes.some((w: string) => w.endsWith(BUCKET_INDEX_TMP))).toBe(true);
    expect(writes.some((w: string) => w.endsWith(`${path.sep}${BUCKET_INDEX_NAME}`))).toBe(false);
    const renames = fake.calls.filter((c: { fn: string }) => c.fn === 'renameSync');
    expect(renames.some((c: { args: any[] }) => String(c.args[0]).endsWith(BUCKET_INDEX_TMP) && String(c.args[1]).endsWith(BUCKET_INDEX_NAME))).toBe(true);
    // 真盘上也确实落地了
    expect(fs.existsSync(path.join(profileDirOf(workDir), BUCKET_INDEX_NAME))).toBe(true);
  });
});

describe('§3.10-4 ensure 幂等：同 key 两次 → 同 hash / created:false，目录不重建', () => {
  it('第二次 created:false，createdAt 不被重置、lastUsedAt 刷新，目录集合不变', () => {
    const workDir = mkWorkDir('idem');
    const hash = profileStore.bucketHashOf('https://a.example.com', 'A');
    const first = profileStore.ensureBucket({ workDir, origin: 'https://a.example.com', accountAlias: 'A', hash });
    const bucketDir = bucketDirOf(workDir, hash);
    fs.mkdirSync(path.join(bucketDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(bucketDir, 'Default', 'marker'), 'x', 'utf8');
    const before = fs.readdirSync(bucketDir).sort();
    const idxFile = path.join(profileDirOf(workDir), BUCKET_INDEX_NAME);
    const after1 = parseBucketIndex(fs.readFileSync(idxFile, 'utf8')).index.buckets[0];

    const second = profileStore.ensureBucket({ workDir, origin: 'https://a.example.com', accountAlias: 'A', hash });
    expect(first).toMatchObject({ ok: true, created: true });
    expect(second).toMatchObject({ ok: true, created: false, migratedLegacy: false });
    expect(fs.readdirSync(bucketDir).sort()).toEqual(before);

    const buckets = parseBucketIndex(fs.readFileSync(idxFile, 'utf8')).index.buckets;
    expect(buckets).toHaveLength(1);
    expect(buckets[0].createdAt).toBe(after1.createdAt);
    expect(buckets[0].createdAt).not.toBe('');
    expect(buckets[0].key).toBe(after1.key);
    expect(buckets[0].hash).toBe(hash);
    expect(buckets[0].lastUsedAt >= after1.lastUsedAt).toBe(true);
  });
});

describe('§3.10-5 碰撞：注入固定 hashOf 让两个 key 撞同一 hash → hash-collision 且磁盘不变', () => {
  it('原有目录一个字节不变（size + mtime 快照前后全等），并回逐字文案', () => {
    const workDir = mkWorkDir('collision');
    const fixedHash = 'aaaaaaaaaaaaaaaa';
    const hashOf = () => fixedHash;
    const store = createProfileStore({ hashOf });

    const first = store.ensureBucket({ workDir, origin: 'https://a.example.com', accountAlias: 'A', hash: store.bucketHashOf('https://a.example.com', 'A') });
    expect(first).toMatchObject({ ok: true, created: true });

    const bucketDir = bucketDirOf(workDir, fixedHash);
    fs.mkdirSync(path.join(bucketDir, 'Default', 'Network'), { recursive: true });
    const cookieFile = path.join(bucketDir, 'Default', 'Network', 'Cookies');
    fs.writeFileSync(cookieFile, 'ORIGINAL-A', 'utf8');
    const snap = () => {
      const out: Record<string, string> = {};
      const walk = (dir: string) => {
        for (const name of fs.readdirSync(dir)) {
          const full = path.join(dir, name);
          const st = fs.statSync(full);
          if (st.isDirectory()) walk(full);
          else out[full] = `${st.size}:${st.mtimeMs}`;
        }
      };
      walk(bucketDir);
      return out;
    };
    const before = snap();

    const second = store.ensureBucket({ workDir, origin: 'https://b.example.com', accountAlias: 'B', hash: store.bucketHashOf('https://b.example.com', 'B') });
    expect(second).toEqual({ ok: false, code: 'hash-collision', error: ERR.hashCollision });
    expect(snap()).toEqual(before);
    expect(fs.readFileSync(cookieFile, 'utf8')).toBe('ORIGINAL-A');
  });
});

describe('§3.10-6 首跑自动迁移：rename（不是复制）+ migratedFrom 留痕', () => {
  it('legacy 的 Default 消失、桶里的 Default 出现、索引标 migratedFrom:legacy、零 copyFile', () => {
    const workDir = mkWorkDir('migrate');
    const root = profileDirOf(workDir);
    seedLegacy(root, 'COOKIE-DB-BYTES');
    const fake = recordingFs();
    const store = createProfileStore({ fsLike: fake });
    const hash = store.bucketHashOf('https://a.example.com', '');

    const res = store.ensureBucket({ workDir, origin: 'https://a.example.com', accountAlias: '', hash });
    expect(res).toMatchObject({ ok: true, created: true, migratedLegacy: true, legacyAvailable: false });
    if (!res.ok) throw new Error(res.error);
    expect(res.message).toBe(MSG.migratedLegacy);

    const bucketDir = bucketDirOf(workDir, hash);
    expect(fs.existsSync(path.join(root, 'Default'))).toBe(false);
    expect(fs.existsSync(path.join(bucketDir, 'Default', 'Network', 'Cookies'))).toBe(true);
    const idx = parseBucketIndex(fs.readFileSync(path.join(root, BUCKET_INDEX_NAME), 'utf8'));
    expect(idx.index.buckets[0]).toMatchObject({ hash, migratedFrom: 'legacy' });
    // 只 rename，不复制（A 方案已被否决：复制会「复制成功但登录没了」）
    expect(fake.count('copyFileSync')).toBe(0);
    expect(fake.count('copyFile')).toBe(0);
  });

  it('decideLegacyMigration 的三条口径（自动 / 不搬 / 显式拒绝）', () => {
    expect(decideLegacyMigration({ indexEmpty: true, legacyPresent: true, bucketExists: false }))
      .toEqual({ action: 'migrate', auto: true });
    expect(decideLegacyMigration({ indexEmpty: false, legacyPresent: true, bucketExists: false }))
      .toEqual({ action: 'none' });
    expect(decideLegacyMigration({ legacyPresent: false, indexEmpty: true })).toEqual({ action: 'none' });
    expect(decideLegacyMigration({ migrateLegacy: true, legacyPresent: true, bucketExists: true }))
      .toEqual({ action: 'refuse', code: 'bucket-exists', error: ERR.bucketExists });
    expect(decideLegacyMigration({ migrateLegacy: true, legacyPresent: false }))
      .toEqual({ action: 'refuse', code: 'legacy-missing', error: ERR.legacyMissing });
  });
});

describe('§3.10-7 索引非空不自动迁移；提示文案只走 message 字段（M14）', () => {
  it('第二个站点：不迁移，legacy 原样，message 逐字等于 legacyAvailable 那句', () => {
    const workDir = mkWorkDir('second-site');
    const root = profileDirOf(workDir);
    seedLegacy(root, 'FIRST');
    const h1 = profileStore.bucketHashOf('https://a.example.com', '');
    expect(profileStore.ensureBucket({ workDir, origin: 'https://a.example.com', accountAlias: '', hash: h1 }))
      .toMatchObject({ migratedLegacy: true });

    seedLegacy(root, 'SECOND');
    const h2 = profileStore.bucketHashOf('https://b.example.com', '');
    const res = profileStore.ensureBucket({ workDir, origin: 'https://b.example.com', accountAlias: '', hash: h2 });
    expect(res).toMatchObject({ ok: true, migratedLegacy: false, legacyAvailable: true });
    if (!res.ok) throw new Error(res.error);
    expect(res.message).toBe(MSG.legacyAvailable);
    expect(fs.readFileSync(path.join(root, 'Default', 'Network', 'Cookies'), 'utf8')).toBe('SECOND');
  });
});

describe('§3.10-8 rename 失败：自动路径不抛错、无中间态；显式路径才回错误码', () => {
  const failingRename = () => recordingFs({
    // 只让「搬进桶」的那次 rename 失败（回滚是搬回 root，不许也失败，否则看不到回滚结果）
    renameSync: (from: string, to: string) => {
      if (String(to).includes(`${path.sep}p-`)) throw new Error('EPERM: operation not permitted');
      return fs.renameSync(from, to);
    },
  });

  it('自动路径 → success + migratedLegacy:false + legacyAvailable:true + 逐字文案 + 无错误码', () => {
    const workDir = mkWorkDir('fail-auto');
    const root = profileDirOf(workDir);
    seedLegacy(root, 'COOKIE-DB-BYTES');
    const fake = failingRename();
    const store = createProfileStore({ fsLike: fake });
    const hash = store.bucketHashOf('https://a.example.com', '');

    const res = store.ensureBucket({ workDir, origin: 'https://a.example.com', accountAlias: '', hash });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    // Q3：自动迁移失败**不许**带任何错误码（回执是 success 形态）
    expect(Object.keys(res)).not.toContain('code');
    expect(res).toMatchObject({ migratedLegacy: false, legacyAvailable: true });
    expect(res.message).toBe(ERR.legacyMoveFailed);

    // legacy 原样（一份没少）
    expect(fs.readFileSync(path.join(root, 'Default', 'Network', 'Cookies'), 'utf8')).toBe('COOKIE-DB-BYTES');
    expect(fs.existsSync(path.join(root, 'Local State'))).toBe(true);
    // 无中间态：桶目录里没有任何 legacy 条目（业务照常用这个**空**桶跑，§3.4-4）
    const bucketDir = bucketDirOf(workDir, hash);
    const inside = fs.existsSync(bucketDir) ? fs.readdirSync(bucketDir).filter((n) => n !== BUCKET_INDEX_NAME) : [];
    expect(inside).toEqual([]);
    // 也不许降级成复制
    expect(fake.count('copyFileSync')).toBe(0);
    expect(fake.count('copyFile')).toBe(0);
  });

  it('显式路径（migrateLegacy:true）→ code:legacy-move-failed + 逐字文案，legacy 原样、桶不建', () => {
    const workDir = mkWorkDir('fail-explicit');
    const root = profileDirOf(workDir);
    seedLegacy(root, 'COOKIE-DB-BYTES');
    const store = createProfileStore({ fsLike: failingRename() });
    const hash = store.bucketHashOf('https://a.example.com', '');

    const res = store.ensureBucket({ workDir, origin: 'https://a.example.com', accountAlias: '', hash, migrateLegacy: true });
    expect(res).toEqual({ ok: false, code: 'legacy-move-failed', error: ERR.legacyMoveFailed });
    expect(fs.existsSync(path.join(root, 'Default', 'Network', 'Cookies'))).toBe(true);
    expect(fs.existsSync(bucketDirOf(workDir, hash))).toBe(false);
  });
});

describe('R1（review-code high）· 回滚也失败时**绝不许**删掉残留条目（Q3 的底线）', () => {
  /**
   * 造一个「搬进成功一条、第二条搬进失败、且搬回也失败」的 fsLike：
   *   ① 第一次 rename（搬进桶）成功；
   *   ② 第二次 rename（搬进桶）抛错 → 进入回滚分支；
   *   ③ 回滚方向的 rename（桶 → 根）也抛错 → 该条目只能留在桶里。
   * 判据（review-code R1 原文）：那条登录态**绝不能消失**（桶内或根内都行），且返回值不是成功。
   */
  const partialFailFs = (bucketMarker: string) => {
    let movedIn = 0;
    return recordingFs({
      renameSync: (from: string, to: string) => {
        const target = String(to);
        if (target.includes(bucketMarker)) {
          movedIn += 1;
          if (movedIn >= 2) throw new Error('ENOSPC: 搬进失败');
          return fs.renameSync(from, to);
        }
        // 回滚方向（to 落在 root）一律失败
        throw new Error('EPERM: 搬回失败');
      },
      rmSync: (p: string, o: any) => {
        // 记录 rmSync 的目标，供「桶目录是否被递归删掉」的断言
        return fs.rmSync(p, o);
      },
    });
  };

  it('搬回失败 → 残留条目仍存在（不被递归删掉），且返回 ok:false', () => {
    const workDir = mkWorkDir('r1');
    const root = profileDirOf(workDir);
    seedLegacy(root, 'COOKIE-DB-BYTES');
    const hash = profileStore.bucketHashOf('https://a.example.com', '');
    const bucketDir = bucketDirOf(workDir, hash);
    const fake = partialFailFs(`${path.sep}p-`);
    const store = createProfileStore({ fsLike: fake });

    const res = store.migrateLegacyIntoBucket(root, bucketDir);
    expect(res.ok, `返回值必须是失败：${JSON.stringify(res)}`).toBe(false);

    // 核心断言：搬进成功过的那条目录（Default/）必须还在磁盘上某处
    const inBucket = fs.existsSync(path.join(bucketDir, 'Default', 'Network', 'Cookies'));
    const inRoot = fs.existsSync(path.join(root, 'Default', 'Network', 'Cookies'));
    expect(inBucket || inRoot, '残留条目被删掉了（静默丢登录态）').toBe(true);
    // 且 Cookie 内容一个字节都没少/没被改写
    const cookieBody = inBucket
      ? fs.readFileSync(path.join(bucketDir, 'Default', 'Network', 'Cookies'), 'utf8')
      : fs.readFileSync(path.join(root, 'Default', 'Network', 'Cookies'), 'utf8');
    expect(cookieBody).toBe('COOKIE-DB-BYTES');
    // 同样不许降级成复制
    expect(fake.count('copyFileSync')).toBe(0);
  });

  it('全部搬回成功时才允许删空桶目录（对照组：证明上一条不是「桶永远留着」）', () => {
    const workDir = mkWorkDir('r1-ok');
    const root = profileDirOf(workDir);
    seedLegacy(root, 'COOKIE-DB-BYTES');
    const hash = profileStore.bucketHashOf('https://a.example.com', '');
    const bucketDir = bucketDirOf(workDir, hash);
    let movedIn = 0;
    const fake = recordingFs({
      renameSync: (from: string, to: string) => {
        if (String(to).includes(`${path.sep}p-`)) {
          movedIn += 1;
          if (movedIn >= 2) throw new Error('ENOSPC: 搬进失败');
          return fs.renameSync(from, to);
        }
        return fs.renameSync(from, to); // 搬回成功
      },
    });
    const store = createProfileStore({ fsLike: fake });
    const res = store.migrateLegacyIntoBucket(root, bucketDir);
    expect(res.ok).toBe(false);
    // 回滚成功 → 桶目录被清掉、legacy 原样在根里
    expect(fs.existsSync(path.join(root, 'Default', 'Network', 'Cookies'))).toBe(true);
    expect(fs.existsSync(bucketDir)).toBe(false);
  });
});

describe('§3.10-11 索引损坏：indexCorrupt + 按磁盘反推 orphan，目录数不变', () => {
  it('坏索引下 list 仍能报出磁盘上的桶，且一个目录都不删', () => {
    const workDir = mkWorkDir('corrupt');
    const hash = profileStore.bucketHashOf('https://a.example.com', '');
    expect(profileStore.ensureBucket({ workDir, origin: 'https://a.example.com', accountAlias: '', hash }).ok).toBe(true);
    const root = profileDirOf(workDir);
    fs.writeFileSync(path.join(root, BUCKET_INDEX_NAME), '{ 坏掉的 index', 'utf8');
    const before = fs.readdirSync(root).filter((n) => n.startsWith('p-')).sort();

    const listed = profileStore.listBuckets(workDir);
    expect(listed.indexCorrupt).toBe(true);
    expect(listed.buckets).toHaveLength(1);
    expect(listed.buckets[0]).toMatchObject({ hash, orphan: true, exists: true });
    expect(fs.readdirSync(root).filter((n) => n.startsWith('p-')).sort()).toEqual(before);
  });

  it('mergeDiskBuckets：索引有目录没 → exists:false；目录有索引没 → orphan', () => {
    const index = upsertBucketOf(emptyBucketIndex(), { hash: '0123456789abcdef', key: 'k' });
    const rows = mergeDiskBuckets(index, ['fedcba9876543210']);
    expect(rows[0]).toMatchObject({ hash: '0123456789abcdef', exists: false });
    expect(rows[1]).toMatchObject({ hash: 'fedcba9876543210', orphan: true });
  });
});

describe('§3.8 / §3.10-10 清理红线：只删本域 profile，越界一律拒绝', () => {
  const WORK = 'C:/work/pw';

  it('正例：root 自身与直接子桶在范围内', () => {
    const root = profileDirOf(WORK);
    expect(isInsideProfile(WORK, root)).toBe(true);
    expect(isDirectBucketOf(WORK, `${root}/p-0123456789abcdef`)).toBe(true);
  });

  it('越界反例：根目录 / 两层 / `p-x/../..` / 大写或长度不符 / 其它盘', () => {
    const root = profileDirOf(WORK);
    for (const bad of [
      root,
      `${root}/p-0123456789abcdef/Default`,
      `${root}/p-0123456789abcdef/../../x`,
      `${root}/Default`,
      `${root}/p-ZZZZZZZZZZZZZZZZ`,
      `${root}/p-0123456789abcde`,
      'C:/Windows/System32/p-0123456789abcdef',
    ]) {
      expect(isDirectBucketOf(WORK, bad), `应拒绝：${bad}`).toBe(false);
    }
    for (const bad of ['C:/work/pw', 'C:/work', 'C:/work/pw/.pm-profile-evil']) {
      expect(isInsideProfile(WORK, bad)).toBe(false);
    }
  });

  it('clearBuckets：非法桶 hash → outside 且什么都没删；合法桶 → 只删它 + removedBuckets 准确', () => {
    const workDir = mkWorkDir('clear');
    const h1 = profileStore.bucketHashOf('https://a.example.com', '');
    const h2 = profileStore.bucketHashOf('https://b.example.com', '');
    profileStore.ensureBucket({ workDir, origin: 'https://a.example.com', accountAlias: '', hash: h1 });
    profileStore.ensureBucket({ workDir, origin: 'https://b.example.com', accountAlias: '', hash: h2 });
    const root = profileDirOf(workDir);

    const rejected = profileStore.clearBuckets({ workDir, scope: 'bucket', bucket: { hash: '../../etc' } });
    expect(rejected).toMatchObject({ ok: false, code: 'outside', error: ERR.profileOutside });
    expect(fs.readdirSync(root).filter((n) => n.startsWith('p-'))).toHaveLength(2);

    const removed = profileStore.clearBuckets({ workDir, scope: 'bucket', bucket: { hash: h1 } });
    expect(removed).toMatchObject({ ok: true, scope: 'bucket', removedBuckets: 1 });
    if (!removed.ok) throw new Error(removed.error);
    expect(removed.path).toBe(`<工作目录>/${PROFILE_DIR_NAME}/p-${h1}`);
    expect(fs.existsSync(bucketDirOf(workDir, h1))).toBe(false);
    expect(fs.existsSync(bucketDirOf(workDir, h2))).toBe(true);

    const all = profileStore.clearBuckets({ workDir, scope: 'all' });
    expect(all).toMatchObject({ ok: true, scope: 'all', removedBuckets: 1 });
    expect(fs.existsSync(root)).toBe(false);
  });

  it('幂等：目录不存在也回 cleared + removedBuckets:0', () => {
    const workDir = mkWorkDir('clear-idem');
    expect(profileStore.clearBuckets({ workDir, scope: 'all' })).toMatchObject({ ok: true, removedBuckets: 0 });
  });

  it('bad-url：只给 alias 不给 origin 时拒绝（桶键算不出来）', () => {
    const workDir = mkWorkDir('clear-badurl');
    expect(profileStore.clearBuckets({ workDir, scope: 'bucket', bucket: { hash: '' } }))
      .toMatchObject({ ok: false, code: 'bad-url' });
  });
});

describe('§3.10-14 多余目录入参被忽略（M5）：不报错、不产生任何写入', () => {
  it('传 profileDir / path → readdir 快照前后全等，且调用方给的路径上没多出东西', () => {
    const workDir = mkWorkDir('extra-args');
    const outside = mkWorkDir('extra-args-outside');
    const root = profileDirOf(workDir);
    fs.mkdirSync(root, { recursive: true });
    const snapshot = () => ({
      root: fs.readdirSync(root).sort(),
      outside: fs.readdirSync(outside).sort(),
    });
    const before = snapshot();

    const hash = profileStore.bucketHashOf('https://a.example.com', '');
    // store 的接口只认 workDir/origin/alias/hash，多余键一律不读（M5 的「忽略」形态）
    const res = profileStore.ensureBucket({
      workDir,
      origin: 'https://a.example.com',
      accountAlias: '',
      hash,
      profileDir: path.join(outside, 'p-deadbeefdeadbeef'),
      path: ['../../etc'],
      target: outside,
    } as any);
    expect(res.ok).toBe(true);
    // 只多了一个桶目录 + 索引；outside 目录一个文件都没多
    const after = snapshot();
    expect(after.outside).toEqual(before.outside);
    expect(after.root.filter((n) => n.startsWith('p-'))).toEqual([`p-${hash}`]);
  });
});

describe('Q8 · list 出参的 sizeBytes：null = 算不出来（不是 0）', () => {
  it('正常桶：等于各文件 size 之和', () => {
    const workDir = mkWorkDir('size-ok');
    const hash = profileStore.bucketHashOf('https://a.example.com', '');
    profileStore.ensureBucket({ workDir, origin: 'https://a.example.com', accountAlias: '', hash });
    const bucketDir = bucketDirOf(workDir, hash);
    fs.mkdirSync(path.join(bucketDir, 'Default', 'Network'), { recursive: true });
    fs.writeFileSync(path.join(bucketDir, 'Default', 'Network', 'Cookies'), 'a'.repeat(100), 'utf8');
    fs.writeFileSync(path.join(bucketDir, 'Local State'), 'b'.repeat(50), 'utf8');

    const listed = profileStore.listBuckets(workDir);
    expect(listed.buckets).toHaveLength(1);
    expect(listed.buckets[0].sizeBytes).toBe(150);
  });

  it('目录不存在（索引里有、磁盘已删）→ null，且不是 0', () => {
    const workDir = mkWorkDir('size-missing');
    const root = profileDirOf(workDir);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, BUCKET_INDEX_NAME), JSON.stringify({
      v: 1,
      buckets: [{ hash: '0123456789abcdef', key: 'k', origin: 'o', accountAlias: '', createdAt: 'T0', lastUsedAt: 'T1' }],
    }), 'utf8');

    const row = profileStore.listBuckets(workDir).buckets[0];
    expect(row.exists).toBe(false);
    expect(row.sizeBytes).toBeNull();
    expect(row.sizeBytes).not.toBe(0);
  });

  it('文件数超上限（> 2000）→ null，不抛错、也不假装算完', () => {
    const workDir = mkWorkDir('size-many');
    const hash = profileStore.bucketHashOf('https://a.example.com', '');
    const bucketDir = bucketDirOf(workDir, hash);
    const names = Array.from({ length: SIZE_LIMITS.files + 5 }, (_, i) => `f${i}`);
    const fakeFs = {
      existsSync: (p: string) => p === bucketDir || p.startsWith(bucketDir),
      readdirSync: () => names,
      statSync: () => ({ size: 10, isDirectory: () => false }),
      mkdirSync: () => undefined,
      readFileSync: () => '',
      writeFileSync: () => undefined,
      renameSync: () => undefined,
      rmSync: () => undefined,
    };
    const store = createProfileStore({ fsLike: fakeFs as any });
    const size = store.dirSizeBytes(bucketDir, hash, 'T1');
    expect(size).toBeNull();
    expect(size).not.toBe(0);
  });

  it('单桶耗时超预算（> 300ms）→ null（时钟注入，不真等）', () => {
    const workDir = mkWorkDir('size-slow');
    const hash = profileStore.bucketHashOf('https://a.example.com', '');
    const bucketDir = bucketDirOf(workDir, hash);
    let clock = 0;
    const fakeFs = {
      existsSync: () => true,
      readdirSync: () => ['a', 'b', 'c'],
      statSync: () => ({ size: 1, isDirectory: () => false }),
      mkdirSync: () => undefined,
      readFileSync: () => '',
      writeFileSync: () => undefined,
      renameSync: () => undefined,
      rmSync: () => undefined,
    };
    // 每次读时钟前进 200ms：第 2 次就超过 300ms 预算
    const store = createProfileStore({ fsLike: fakeFs as any, now: () => { clock += 200; return clock; } });
    expect(store.dirSizeBytes(bucketDir, hash, 'T1')).toBeNull();
  });

  it('权限不足（嵌套目录不可读）→ null，不抛异常', () => {
    const workDir = mkWorkDir('size-perm');
    const hash = profileStore.bucketHashOf('https://a.example.com', '');
    const bucketDir = bucketDirOf(workDir, hash);
    const fakeFs = {
      existsSync: () => true,
      readdirSync: (p: string) => {
        if (p !== bucketDir) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        return ['Default'];
      },
      statSync: () => ({ size: 0, isDirectory: () => true }),
      mkdirSync: () => undefined,
      readFileSync: () => '',
      writeFileSync: () => undefined,
      renameSync: () => undefined,
      rmSync: () => undefined,
    };
    const store = createProfileStore({ fsLike: fakeFs as any });
    expect(() => store.dirSizeBytes(bucketDir, hash, 'T1')).not.toThrow();
    expect(store.dirSizeBytes(bucketDir, hash, 'T1')).toBeNull();
  });

  it('按 (hash, lastUsedAt) 缓存：未变更的桶第二次列表不重复扫盘', () => {
    const workDir = mkWorkDir('size-cache');
    const hash = profileStore.bucketHashOf('https://a.example.com', '');
    profileStore.ensureBucket({ workDir, origin: 'https://a.example.com', accountAlias: '', hash });
    const bucketDir = bucketDirOf(workDir, hash);
    fs.mkdirSync(path.join(bucketDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(bucketDir, 'Default', 'x'), 'abc', 'utf8');

    const calls: string[] = [];
    const realFs = fs;
    const spyFs = Object.assign({}, realFs, {
      statSync: (p: any) => { calls.push(String(p)); return realFs.statSync(p); },
    });
    const store = createProfileStore({ fsLike: spyFs as any });
    const first = store.listBuckets(workDir).buckets[0].sizeBytes;
    const afterFirst = calls.length;
    const second = store.listBuckets(workDir).buckets[0].sizeBytes;
    expect(first).toBe(second);
    expect(afterFirst).toBeGreaterThan(0);
    // 第二次没有再统计同一批文件（缓存键 = hash|lastUsedAt）
    expect(calls.length).toBe(afterFirst);
  });
});

describe('A-09（review-arch）· 索引损坏时绝不用空索引覆盖掉其它桶的元数据', () => {
  it('造损坏索引 + 两个正常桶 → ensure 后另两桶的 key/origin/alias 仍在（且留了 corrupt 备份）', () => {
    const workDir = mkWorkDir('a09');
    const root = profileDirOf(workDir);
    fs.mkdirSync(root, { recursive: true });
    const keep = [
      { hash: '0123456789abcdef', key: 'https://a.example|账号A', origin: 'https://a.example', accountAlias: '账号A', createdAt: 'T1', lastUsedAt: 'T1' },
      { hash: 'fedcba9876543210', key: 'https://b.example|账号B', origin: 'https://b.example', accountAlias: '账号B', createdAt: 'T2', lastUsedAt: 'T2' },
    ];
    // 关键现场：索引是**写到一半的坏 JSON**（截断）——解析会回空索引，但前两条对象仍完整
    fs.writeFileSync(path.join(root, BUCKET_INDEX_NAME), '{ "v": 1, "buckets": [' + keep.map((k) => JSON.stringify(k)).join(',') + ', { "hash": "aa', 'utf8');
    fs.mkdirSync(path.join(root, 'p-0123456789abcdef'), { recursive: true });
    fs.mkdirSync(path.join(root, 'p-fedcba9876543210'), { recursive: true });

    const hash = profileStore.bucketHashOf('https://c.example', '账号C');
    const res = profileStore.ensureBucket({ workDir, origin: 'https://c.example', accountAlias: '账号C', hash });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    // A-09 的两个可观测信号
    expect(res.indexCorrupt).toBe(true);
    expect(typeof res.indexBackup).toBe('string');
    expect(res.indexBackup).toMatch(/^__buckets\.corrupt-.*\.json$/);
    // 坏索引被另存（原件没被静默覆盖掉）
    expect(fs.existsSync(path.join(root, String(res.indexBackup)))).toBe(true);

    // 核心：另两个桶的元数据必须还在（修前这里只剩 orphan、key/origin/alias 全空）
    const idx = JSON.parse(fs.readFileSync(path.join(root, BUCKET_INDEX_NAME), 'utf8'));
    const byHash = new Map(idx.buckets.map((b: any) => [b.hash, b]));
    for (const want of keep) {
      const row: any = byHash.get(want.hash);
      expect(row, `桶 ${want.hash} 从索引里消失了`).toBeTruthy();
      expect(row.key, 'key 丢了').toBe(want.key);
      expect(row.origin, 'origin 丢了').toBe(want.origin);
      expect(row.accountAlias, 'alias 丢了').toBe(want.accountAlias);
    }
    // 列表侧也要能对得上（不再显示成 orphan）
    const listedRows = profileStore.listBuckets(workDir).buckets;
    const listedByHash = new Map(listedRows.map((b) => [b.hash, b]));
    for (const want of keep) {
      const row = listedByHash.get(want.hash);
      expect(row, `列表里桶 ${want.hash} 消失了`).toBeTruthy();
      expect(row!.origin).toBe(want.origin);
      expect(row!.accountAlias).toBe(want.accountAlias);
      expect(row!.orphan).toBeUndefined();
    }
  });

  it('索引正常时不产生 corrupt 备份（不许没事也另存）', () => {
    const workDir = mkWorkDir('a09-ok');
    const hash = profileStore.bucketHashOf('https://a.example', '');
    const res = profileStore.ensureBucket({ workDir, origin: 'https://a.example', accountAlias: '', hash });
    expect(res).toMatchObject({ ok: true, indexCorrupt: false });
    const root = profileDirOf(workDir);
    expect(fs.readdirSync(root).filter((n) => n.startsWith('__buckets.corrupt-'))).toEqual([]);
  });
});

describe('R4（review-code）· 索引写盘失败必须上报，不许静默当成功', () => {
  it('fsLike 写盘抛错 → ensure 回 ok:false + code:index-write-failed（修前：照样 ok:true）', () => {
    const workDir = mkWorkDir('r4');
    const fake = recordingFs({
      writeFileSync: () => { throw new Error('ENOSPC: no space left on device'); },
    });
    const store = createProfileStore({ fsLike: fake });
    const hash = store.bucketHashOf('https://a.example', '');
    const errSpy: string[] = [];
    const origError = console.error;
    console.error = (...args: any[]) => { errSpy.push(args.map(String).join(' ')); };
    try {
      const res = store.ensureBucket({ workDir, origin: 'https://a.example', accountAlias: '', hash });
      expect(res).toEqual({ ok: false, code: 'index-write-failed', error: ERR.indexWriteFailed });
    } finally {
      console.error = origError;
    }
    // 可观测信号：日志里点明了「索引没更新 + 影响面」
    expect(errSpy.join('\n')).toContain('索引写盘失败');
    expect(errSpy.join('\n')).toContain('index-write-failed'.replace('index-write-failed', '未知条目'));
  });
});

describe('R8（review-code）· listBuckets 整表预算：超预算回部分结果 + truncated', () => {
  it('预算耗尽 → 后续桶 sizeBytes=null 且 truncated:true（修前：一路算到底，主进程被卡住）', () => {
    const workDir = mkWorkDir('r8');
    for (const [origin, alias] of [['https://a.example', 'a'], ['https://b.example', 'b'], ['https://c.example', 'c']] as Array<[string, string]>) {
      const h = profileStore.bucketHashOf(origin, alias);
      profileStore.ensureBucket({ workDir, origin, accountAlias: alias, hash: h });
      const dir = bucketDirOf(workDir, h);
      fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'Default', 'x'), 'abcd', 'utf8');
    }
    // 时钟每次前进 800ms：第一次取 budget 后立刻超预算
    let clock = 0;
    const slowClock = () => { clock += 800; return clock; };
    const store = createProfileStore({ now: slowClock });
    const listed = store.listBuckets(workDir, { budgetMs: 100 });
    expect(listed.truncated).toBe(true);
    // 至少有一个桶没能算体积 → null（不是 0）
    const nulls = listed.buckets.filter((b) => b.sizeBytes === null);
    expect(nulls.length).toBeGreaterThan(0);
    expect(nulls.every((b) => b.sizeBytes !== 0)).toBe(true);
    // 桶本身一个都不许少（truncated 只截体积，不截列表）
    expect(listed.buckets.filter((b) => b.exists)).toHaveLength(3);
  });

  it('预算充足 → 全部算出来且无 truncated（对照，防止「永远 truncated」）', () => {
    const workDir = mkWorkDir('r8-ok');
    const h = profileStore.bucketHashOf('https://a.example', '');
    profileStore.ensureBucket({ workDir, origin: 'https://a.example', accountAlias: '', hash: h });
    const dir = bucketDirOf(workDir, h);
    fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Default', 'x'), 'abcd', 'utf8');
    const listed = profileStore.listBuckets(workDir, { budgetMs: 60000 });
    expect(listed.truncated).toBeUndefined();
    expect(listed.buckets[0].sizeBytes).toBe(4);
  });
});

describe('S-13（review-sec）· 删除前拒绝重解析点（symlink / junction）', () => {
  it('桶目录是链接 → clearBuckets 拒绝且**不调用 rmSync**（修前：直接递归删）', () => {
    const workDir = mkWorkDir('s13');
    const hash = profileStore.bucketHashOf('https://a.example', '');
    profileStore.ensureBucket({ workDir, origin: 'https://a.example', accountAlias: '', hash });
    const fake = recordingFs({
      lstatSync: () => ({ isSymbolicLink: () => true }),
    });
    const store = createProfileStore({ fsLike: fake });
    const res = store.clearBuckets({ workDir, scope: 'bucket', bucket: { hash } });
    expect(res).toEqual({ ok: false, code: 'symlink', error: ERR.symlinkRefused });
    expect(fake.count('rmSync'), '拒绝时一次 rmSync 都不许发生').toBe(0);
  });

  it('整根是链接 → 同样拒绝（防删到链接指向的外部目录）', () => {
    const workDir = mkWorkDir('s13-root');
    fs.mkdirSync(profileDirOf(workDir), { recursive: true });
    const fake = recordingFs({ lstatSync: () => ({ isSymbolicLink: () => true }) });
    const store = createProfileStore({ fsLike: fake });
    expect(store.clearBuckets({ workDir, scope: 'all' })).toMatchObject({ ok: false, code: 'symlink' });
    expect(fake.count('rmSync')).toBe(0);
  });

  it('普通目录（非链接）照常可删 —— 证明上两条不是「一律拒绝」', () => {
    const workDir = mkWorkDir('s13-ok');
    const hash = profileStore.bucketHashOf('https://a.example', '');
    profileStore.ensureBucket({ workDir, origin: 'https://a.example', accountAlias: '', hash });
    expect(profileStore.clearBuckets({ workDir, scope: 'bucket', bucket: { hash } }))
      .toMatchObject({ ok: true, removedBuckets: 1 });
  });
});

describe('S-14（review-sec）· 疑似 PII 的账号别名不落明文', () => {
  it('邮箱别名 → 索引 JSON 里既无别名也无 key 明文，且标了 accountAliasRedacted', () => {
    const workDir = mkWorkDir('s14');
    const root = profileDirOf(workDir);
    const alias = 'tester@example.com';
    const hash = profileStore.bucketHashOf('https://a.example', alias);
    const res = profileStore.ensureBucket({ workDir, origin: 'https://a.example', accountAlias: alias, hash });
    expect(res.ok).toBe(true);
    const json = fs.readFileSync(path.join(root, BUCKET_INDEX_NAME), 'utf8');
    expect(json, 'PII 别名落入了明文索引').not.toContain(alias);
    const row = JSON.parse(json).buckets[0];
    expect(row.accountAlias).toBe('');
    expect(row.accountAliasRedacted).toBe(true);
    // 桶仍可被定位（hash 不变），列表也认得它
    expect(profileStore.listBuckets(workDir).buckets[0]).toMatchObject({ hash, exists: true });
  });

  it('手机号别名同样不落明文；普通别名照旧保留（对照组）', () => {
    const workDir = mkWorkDir('s14-phone');
    const root = profileDirOf(workDir);
    const phone = '13800138000';
    profileStore.ensureBucket({ workDir, origin: 'https://a.example', accountAlias: phone, hash: profileStore.bucketHashOf('https://a.example', phone) });
    profileStore.ensureBucket({ workDir, origin: 'https://b.example', accountAlias: '测试账号', hash: profileStore.bucketHashOf('https://b.example', '测试账号') });
    const json = fs.readFileSync(path.join(root, BUCKET_INDEX_NAME), 'utf8');
    expect(json).not.toContain(phone);
    expect(json).toContain('测试账号');
  });

  it('同一 PII 别名两次 ensure 幂等（摘要键稳定，第二次 created:false）', () => {
    const workDir = mkWorkDir('s14-idem');
    const alias = 'a@b.cn';
    const hash = profileStore.bucketHashOf('https://a.example', alias);
    const first = profileStore.ensureBucket({ workDir, origin: 'https://a.example', accountAlias: alias, hash });
    const second = profileStore.ensureBucket({ workDir, origin: 'https://a.example', accountAlias: alias, hash });
    expect(first).toMatchObject({ ok: true, created: true });
    expect(second).toMatchObject({ ok: true, created: false });
  });
});

describe('M1 的**辅助**证据：迁移前后 cookie 存储指纹一致（真结论由 QA 五步实跑）', () => {
  it('指纹前后全等（rename 不改内容）+ §3.4.1 的 ① 目录断言', () => {
    const workDir = mkWorkDir('m1-aux');
    const root = profileDirOf(workDir);
    seedLegacy(root, 'COOKIE-DB-BYTES');
    const beforeProbe = profileStore.probeLoginArtifact(root);
    expect(beforeProbe.present).toBe(true);
    expect(beforeProbe.artifacts.map((a: { rel: string }) => a.rel).sort()).toEqual(['Default/Network/Cookies', 'Local State']);
    expect(COOKIE_STORE_RELS).toContain('Default/Network/Cookies');

    const hash = profileStore.bucketHashOf('https://a.example.com', '');
    expect(profileStore.ensureBucket({ workDir, origin: 'https://a.example.com', accountAlias: '', hash }))
      .toMatchObject({ migratedLegacy: true });

    const afterProbe = profileStore.probeLoginArtifact(bucketDirOf(workDir, hash));
    expect(afterProbe.present).toBe(true);
    expect(afterProbe.fingerprint).toBe(beforeProbe.fingerprint);
  });
});
