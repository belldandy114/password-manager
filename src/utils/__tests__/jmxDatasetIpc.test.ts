/**
 * A3 · 「测试数据 → 压测脚本」两条 IPC 的**真执行**测试
 *
 * 为什么不用静态门了此一事：
 *   这条链路的关键属性都是**运行时**才成立的 —— CSV 必须真的落在脚本库目录里、
 *   JMX 里的 filename 必须只有文件名、失败时不能留下半份产物。
 *   静态文本断言证明不了这些。
 *
 * 做法：`registerJmxLibIpc` 的依赖全是注入的（`ipcMain` / `dataDir` / `dialog` / `shell`），
 * 于是可以给一个假 ipcMain 把 handler 收进 Map，再按界面上的顺序调它们，
 * 全程不启动 Electron，也不碰真实的用户数据目录。
 */
import { describe, it, expect } from 'vitest';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { registerJmxLibIpc } = require('../../../electron/ipc-jmxlib');
const { inspectJmx } = require('../../../electron/jmx-script');
const { checkDatasets, datasetRefsOf } = require('../../../electron/jmx-dataset');

type Handler = (event: unknown, payload?: any) => Promise<any>;

/** 建一套「数据目录 + 脚本库目录 + 已配置的 jmxlib.json」，返回 handler 表与路径 */
function makeHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-a3-'));
  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'lib');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(libDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'jmxlib.json'), JSON.stringify({ root: libDir, items: {} }), 'utf8');

  const handlers = new Map<string, Handler>();
  const ipcMain = {
    handle: (name: string, fn: Handler) => { handlers.set(name, fn); },
    // registerJmxLibIpc 里还有 on/once 之类的注册（运行/停止），这里不需要但要不报错
    on: () => undefined,
    once: () => undefined,
    removeAllListeners: () => undefined,
  };
  registerJmxLibIpc({
    ipcMain: ipcMain as never,
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) } as never,
    shell: { openPath: async () => '', showItemInFolder: () => undefined } as never,
    dataDir,
    getWindow: () => null,
  });
  const call = async (name: string, payload?: unknown) => {
    const fn = handlers.get(name);
    if (!fn) throw new Error(`没有注册这个通道：${name}`);
    return fn(null, payload);
  };
  return { root, libDir, call, cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录 */ } } };
}

/** 模拟 streamExport 写出来的 CSV（带 BOM + 表头 + 数据行） */
function writeCsv(csvPath: string, rows = 3) {
  const lines = ['序号,数据类型,内容,后N位'];
  for (let i = 1; i <= rows; i += 1) lines.push(`${i},idCard,11010119900101123${i},1234`);
  fs.writeFileSync(csvPath, `\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
}

describe('A3 · reserve-dataset → 写 CSV → create-from-dataset', () => {
  it('一次操作两样都在同一个目录，JMX 只引用文件名', async () => {
    const h = makeHarness();
    try {
      const rv = await h.call('jmxlib:reserve-dataset', {
        rel: '', name: '压测数据-2026-12-10', columns: ['序号', '数据类型', '内容', '后N位'],
      });
      expect(rv.success).toBe(true);
      expect(rv.data.dir).toBe(h.libDir);
      expect(rv.data.csvName).toBe('压测数据-2026-12-10.csv');
      // 预留不建文件：取消时不留下空壳
      expect(fs.existsSync(path.join(h.libDir, rv.data.csvName))).toBe(false);
      expect(rv.data.vars.map((v: { name: string }) => v.name)).toEqual(['idx', 'type', 'value', 'lastN']);

      writeCsv(path.join(h.libDir, rv.data.csvName), 3);

      const made = await h.call('jmxlib:create-from-dataset', {
        rel: '', name: '压测数据-2026-12-10', url: 'https://example.com/api/login',
        method: 'POST', body: '{"idNo":"${value}"}', threads: 50, loops: 1, rampUpSec: 1, csvName: rv.data.csvName,
      });
      expect(made.success).toBe(true);
      expect(made.data.csv.rows).toBe(3);
      expect(made.data.vars.map((v: { name: string }) => v.name)).toEqual(['idx', 'type', 'value', 'lastN']);

      // 同目录
      expect(path.dirname(made.data.path)).toBe(h.libDir);
      expect(path.dirname(made.data.csv.path)).toBe(h.libDir);

      const xml = fs.readFileSync(made.data.path, 'utf8');
      expect(inspectJmx(xml).ok).toBe(true);
      // 关键口径：CSVDataSet 里只有文件名
      expect(datasetRefsOf(xml)).toEqual([rv.data.csvName]);
      expect(xml).not.toContain(h.libDir);
      // 变量映射真的写进了 variableNames，请求体里的 ${value} 才有值
      expect(xml).toContain('<stringProp name="variableNames">idx,type,value,lastN</stringProp>');
      expect(xml).toContain('${value}');
      // 选中这个脚本时，数据集检查必须通过
      expect(checkDatasets(made.data.path, datasetRefsOf(xml)).ok).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it('数据集没落盘 → 明确报错，且不生成 JMX', async () => {
    const h = makeHarness();
    try {
      const rv = await h.call('jmxlib:reserve-dataset', { rel: '', name: 'x', columns: ['内容'] });
      const made = await h.call('jmxlib:create-from-dataset', {
        rel: '', name: 'x', url: 'https://example.com/a', csvName: rv.data.csvName,
      });
      expect(made.success).toBe(false);
      expect(made.error).toContain('数据集没有落盘');
      expect(fs.readdirSync(h.libDir).filter((f: string) => f.endsWith('.jmx'))).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it('csvName 带路径分隔符 → 直接拒（不许跳出脚本库目录）', async () => {
    const h = makeHarness();
    try {
      for (const bad of ['../evil.csv', 'sub/a.csv', 'a\\b.csv']) {
        const made = await h.call('jmxlib:create-from-dataset', {
          rel: '', name: 'x', url: 'https://example.com/a', csvName: bad,
        });
        expect(made.success).toBe(false);
        expect(made.error).toContain('数据集文件名不合法');
      }
    } finally {
      h.cleanup();
    }
  });

  it('CSV 只有表头没有数据行 → 拒绝（空数据集压测毫无意义）', async () => {
    const h = makeHarness();
    try {
      const rv = await h.call('jmxlib:reserve-dataset', { rel: '', name: 'empty', columns: ['内容'] });
      fs.writeFileSync(path.join(h.libDir, rv.data.csvName), '\uFEFF内容\r\n', 'utf8');
      const made = await h.call('jmxlib:create-from-dataset', {
        rel: '', name: 'empty', url: 'https://example.com/a', csvName: rv.data.csvName,
      });
      expect(made.success).toBe(false);
      expect(made.error).toContain('没有数据行');
    } finally {
      h.cleanup();
    }
  });

  it('同名脚本已存在 → 自动加 -2（不许覆盖别人的脚本）', async () => {
    const h = makeHarness();
    try {
      // uniqueName 的既有命名口径是 `name(2).jmx`（与脚本库其它入口一致，这里不改风格）
      for (const expectName of ['same.jmx', 'same(2).jmx']) {
        const rv = await h.call('jmxlib:reserve-dataset', { rel: '', name: 'same', columns: ['内容'] });
        writeCsv(path.join(h.libDir, rv.data.csvName));
        const made = await h.call('jmxlib:create-from-dataset', {
          rel: '', name: 'same', url: 'https://example.com/a', csvName: rv.data.csvName,
        });
        expect(made.success).toBe(true);
        expect(made.data.name).toBe(expectName);
      }
    } finally {
      h.cleanup();
    }
  });
});
