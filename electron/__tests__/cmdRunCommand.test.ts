import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getVersion: () => '1.52.0', getPath: () => '' },
  ipcMain: { handle() {} },
  dialog: {},
  shell: {},
}));

import { buildCmdRunCommand, quoteCmdArg } from '../ipc-jmeter';

describe('系统 CMD 运行脚本 · 命令拼装', () => {
  it('普通参数不加引号，含空格或 cmd 元字符时加引号', () => {
    expect(quoteCmdArg('C:\\jmeter\\bin\\jmeter.bat')).toBe('C:\\jmeter\\bin\\jmeter.bat');
    expect(quoteCmdArg('C:\\Program Files\\JMeter\\bin\\jmeter.bat')).toBe('"C:\\Program Files\\JMeter\\bin\\jmeter.bat"');
    expect(quoteCmdArg('a&b')).toBe('"a&b"');
    expect(quoteCmdArg('say "hi"')).toBe('"say ""hi"""');
  });

  it('.bat/.cmd 使用 call 前缀，参数按序拼全', () => {
    const line = buildCmdRunCommand({
      jmeterPath: 'C:\\Program Files\\JMeter\\bin\\jmeter.bat',
      args: ['-n', '-t', 'C:\\my plans\\demo.jmx', '-Jthreads=20', '-Jloops=5'],
      isScript: true,
    });
    expect(line).toBe(
      'call "C:\\Program Files\\JMeter\\bin\\jmeter.bat" -n -t "C:\\my plans\\demo.jmx" -Jthreads=20 -Jloops=5',
    );
  });

  it('非 bat 可执行程序不加 call', () => {
    const line = buildCmdRunCommand({ jmeterPath: '/opt/jmeter/bin/jmeter', args: ['-n', '-v'] });
    expect(line).toBe('/opt/jmeter/bin/jmeter -n -v');
  });

  it('空 JMeter 路径抛错，空参数数组不产生尾随空格', () => {
    expect(() => buildCmdRunCommand({ jmeterPath: '  ' })).toThrow('缺少 JMeter 路径');
    expect(buildCmdRunCommand({ jmeterPath: 'jmeter.bat', args: [], isScript: true })).toBe('call jmeter.bat');
  });
});
