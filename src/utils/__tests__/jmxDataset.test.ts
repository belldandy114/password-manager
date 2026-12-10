/**
 * A3（借鉴清单 P1）· 测试数据 → 压测脚本
 *
 * 这一组盯的是三件**出错也不报错**的事：
 *   1. 中文表头 → JMeter 变量名：映射写错，界面提示 `${内容}`、脚本里却是 `${value}`，
 *      跑起来全是空值，而 JMeter 一声不响；
 *   2. 两列同名 → 变量名撞车：CSVDataSet 的 variableNames 是逗号串，撞名等于后者覆盖前者；
 *   3. CSV 只写文件名（相对路径）：写成绝对路径换机器就断，断链时 JMeter 也不报错。
 * 所以这里的断言都对着「生成物 / 映射结果」本身，不对着实现细节。
 */
import { describe, it, expect } from 'vitest';

const path = require('path');
const fs = require('fs');
const os = require('os');

const {
  varNameOf, csvVarsFor, datasetRefsOf, checkDatasets, datasetWarningOf, isAbsolutePath,
} = require('../../../electron/jmx-dataset');
const { buildJmxFromPlan, inspectJmx } = require('../../../electron/jmx-script');

describe('A3 · 表头 → JMeter 变量名', () => {
  it('本仓库数据生成器的四列各就各位', () => {
    expect(varNameOf('序号', 0)).toBe('idx');
    expect(varNameOf('数据类型', 1)).toBe('type');
    expect(varNameOf('内容', 2)).toBe('value');
    expect(varNameOf('后N位', 3)).toBe('lastN');
  });

  it('本身合法的英文列名直接小写用，不做多余改写', () => {
    expect(varNameOf('Phone', 0)).toBe('phone');
    expect(varNameOf('user_id', 1)).toBe('user_id');
  });

  it('认不出的中文列退化成 colN（1 基，与用户看到的列位置一致）', () => {
    expect(varNameOf('备注说明', 4)).toBe('col5');
    expect(varNameOf('', 0)).toBe('col1');
  });

  it('可 ASCII 化的表头尽量保留语义（last 6 → last_6）', () => {
    expect(varNameOf('last 6', 0)).toBe('last_6');
  });

  it('csvVarsFor 去重：两列同名时第二个带 _2，绝不撞车', () => {
    const vars = csvVarsFor(['内容', '内容', '备注', '备注']) as { name: string; column: string }[];
    expect(vars.map((v) => v.name)).toEqual(['value', 'value_2', 'col3', 'col4']);
    // column 保留原文：validateCsvTable 是拿它去表头里找列的
    expect(vars.map((v) => v.column)).toEqual(['内容', '内容', '备注', '备注']);
  });

  it('空表头列被跳过（不生成一个指向空列的变量）', () => {
    expect((csvVarsFor(['内容', '  ', '后N位']) as { name: string }[]).map((v) => v.name)).toEqual(['value', 'lastN']);
  });
});

describe('A3 · 脚本引用的数据文件', () => {
  const plan = (extra: Record<string, unknown> = {}) => ({
    interfaces: [{ url: 'https://example.com/api', method: 'POST', body: '{"v":"${value}"}' }],
    threads: 10,
    loops: 1,
    csvVars: csvVarsFor(['序号', '内容']),
    ...extra,
  });

  it('生成物里的 filename 只有文件名，没有目录（相对路径）', () => {
    const r = buildJmxFromPlan(plan({ csvFile: '压测数据-2026-12-10.csv' }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.xml).toContain('<stringProp name="filename">压测数据-2026-12-10.csv</stringProp>');
    // 反例守卫：整份 XML 里不许出现盘符或反斜杠路径
    expect(r.xml).not.toMatch(/[A-Za-z]:\\\\/);
    expect(inspectJmx(r.xml).ok).toBe(true);
  });

  it('传绝对路径也只取 basename（防「本机能跑，别人机器断链」）', () => {
    const r = buildJmxFromPlan(plan({ csvFile: 'D:\\脚本库\\数据\\a.csv' }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.xml).toContain('<stringProp name="filename">a.csv</stringProp>');
    expect(r.xml).not.toContain('脚本库');
  });

  it('datasetRefsOf 能取出引用、去重、跳过空 filename', () => {
    const xml = `
      <CSVDataSet><stringProp name="filename">a.csv</stringProp></CSVDataSet>
      <CSVDataSet><stringProp name="filename">a.csv</stringProp></CSVDataSet>
      <CSVDataSet><stringProp name="filename"></stringProp></CSVDataSet>
      <stringProp name="filename">b &amp; c.csv</stringProp>`;
    expect(datasetRefsOf(xml)).toEqual(['a.csv', 'b & c.csv']);
    expect(datasetRefsOf('')).toEqual([]);
  });

  it('checkDatasets：相对路径按 JMX 所在目录解析，缺文件时 ok=false', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-ds-'));
    fs.writeFileSync(path.join(dir, 'here.csv'), 'a\n1\n', 'utf8');
    const jmx = path.join(dir, 'x.jmx');
    try {
      const good = checkDatasets(jmx, ['here.csv']);
      expect(good.ok).toBe(true);
      expect(good.items[0]).toMatchObject({ file: 'here.csv', relative: true, exists: true });

      const bad = checkDatasets(jmx, ['gone.csv']);
      expect(bad.ok).toBe(false);
      expect(bad.items[0].exists).toBe(false);

      // 绝对路径不被拼到 JMX 目录下（否则会出现 `dir/D:\...` 这种永远不存在的路径）
      const abs = checkDatasets(jmx, ['D:\\x\\y.csv']);
      expect(abs.items[0].relative).toBe(false);
      expect(abs.items[0].absolute).toBe('D:\\x\\y.csv');
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录 */ }
    }
  });

  it('isAbsolutePath 认盘符 / UNC / POSIX 根', () => {
    expect(isAbsolutePath('C:\\a.csv')).toBe(true);
    expect(isAbsolutePath('c:/a.csv')).toBe(true);
    expect(isAbsolutePath('\\\\server\\share\\a.csv')).toBe(true);
    expect(isAbsolutePath('/opt/a.csv')).toBe(true);
    expect(isAbsolutePath('a.csv')).toBe(false);
    expect(isAbsolutePath('sub/a.csv')).toBe(false);
  });

  it('datasetWarningOf 说清后果，且不带绝对路径', () => {
    const warn = datasetWarningOf([
      { file: 'a.csv', exists: false },
      { file: 'b.csv', exists: true },
    ]);
    expect(warn).toContain('a.csv');
    expect(warn).toContain('不会在启动时提前报错');
    expect(datasetWarningOf([{ file: 'a.csv', exists: true }])).toBe('');
  });
});

/**
 * 生产接线静态门：纯函数有单测 ≠ 生产路径在用它们。
 * 三处都是「漏了也不报错、只是功能悄悄不成立」的地方。
 */
describe('A3 · 生产接线（静态门）', () => {
  const root = path.resolve(__dirname, '../../..');
  const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

  it('主进程：两条通道都在，且建脚本前真的读回了 CSV 做校验', () => {
    const ipc = read('electron/ipc-jmxlib.js');
    expect(ipc).toContain("ipcMain.handle('jmxlib:reserve-dataset'");
    expect(ipc).toContain("ipcMain.handle('jmxlib:create-from-dataset'");
    expect(ipc).toContain('validateCsvTable(table, vars)');
    // 只给文件名 → buildJmxFromPlan 取 basename，相对路径才有可能成立
    expect(ipc).toContain('csvFile: csvSafe');
  });

  it('主进程：脚本检查带数据集引用（选脚本时就能提示，而不是跑完才发现）', () => {
    const jm = read('electron/ipc-jmeter.js');
    expect(jm).toContain('checkDatasets(jmxPath, datasetRefsOf(text))');
    expect(jm).toContain('out.datasetWarning = datasetWarningOf(ds.items)');
  });

  it('渲染层：数据页真的走「预留 → 流式写 → 建脚本」三步', () => {
    const dg = read('src/pages/DataGenerator.tsx');
    const i1 = dg.indexOf('jmxlibReserveDataset(');
    const i2 = dg.indexOf('streamExport({', i1);
    const i3 = dg.indexOf('jmxlibCreateFromDataset(', i2);
    expect(i1).toBeGreaterThan(-1);
    expect(i2).toBeGreaterThan(i1);
    expect(i3).toBeGreaterThan(i2);
  });

  it('渲染层：数据集缺失时压测页会拦住「开始」（JMeter 自己不会报错）', () => {
    const pt = read('src/pages/PerfTest.tsx');
    expect(pt).toContain('setDatasetWarn(ins.data.datasetWarning');
    expect(pt).toContain('if (datasetWarn) { addToast(datasetWarn');
    // 手选与脚本库点选必须走同一条检查
    expect((pt.match(/await applyInspect\(/g) || []).length).toBeGreaterThanOrEqual(2);
  });
});
