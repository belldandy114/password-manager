import { describe, it, expect } from 'vitest';
import {
  parseCaseMarkdown, makeCaseId, normalizeTitle, fnv1a32, applyStatusMarks, STATUS_MARKS,
} from '../../../electron/case-md';

describe('parseCaseMarkdown：用户手写简化格式', () => {
  it('解析 [风险][类型]名称 + 前置条件/操作步骤/预期结果', () => {
    const md = [
      '[风险][类型]登录成功',
      '前置条件',
      '1. 已注册账号',
      '2. 已打开登录页',
      '操作步骤',
      '1. 输入手机号',
      '2. 点击登录',
      '预期结果：',
      '1. 进入首页',
      '2. 展示昵称',
    ].join('\n');
    const cases = parseCaseMarkdown(md);
    expect(cases).toHaveLength(1);
    expect(cases[0].title).toBe('登录成功');
    expect(cases[0].tags).toEqual(['风险', '类型']);
    expect(cases[0].precondition).toEqual(['已注册账号', '已打开登录页']);
    expect(cases[0].steps).toEqual(['输入手机号', '点击登录']);
    expect(cases[0].expected).toEqual(['进入首页', '展示昵称']);
  });

  it('只有序号没有内容的空条目被丢弃', () => {
    const md = ['[风险][功能]空条目', '前置条件', '1.', '2.', '操作步骤', '1.', '预期结果：', '1.'].join('\n');
    expect(parseCaseMarkdown(md)).toEqual([]);
  });

  it('一文件多条：非标题的 [标签] [标签] 名称 也会切成新用例', () => {
    const md = [
      '[高风险] [功能] 第一条',
      '前置条件',
      '1. 条件A',
      '操作步骤',
      '1. 步骤A',
      '预期结果：',
      '1. 结果A',
      '',
      '[低风险] [边界] 第二条',
      '操作步骤',
      '1. 步骤B',
      '预期结果：',
      '1. 结果B',
    ].join('\n');
    const cases = parseCaseMarkdown(md);
    expect(cases.map(c => c.title)).toEqual(['第一条', '第二条']);
    expect(cases[0].tags).toEqual(['高风险', '功能']);
    expect(cases[1].tags).toEqual(['低风险', '边界']);
    expect(cases[1].precondition).toEqual([]);
  });
});

describe('parseCaseMarkdown：XMind 导入的 Markdown（预设 xmind-generator 格式）', () => {
  const xmind = [
    '# 新人券模块测试用例（5条）',
    '',
    '## 冒烟路径',
    '',
    '### 新人身份判定',
    '',
    '#### [高风险] [功能] 纯净新账号首次登录',
    '',
    '- 前置：',
    '  - 1.手机号未注册',
    '  - 2.全平台无历史订单与行为记录',
    '- 操作：',
    '  - 1.使用新手机号完成注册',
    '  - 2.登录App',
    '- 预期：',
    '  - 1.UI：首页弹窗展示「新人专享」券入口',
    '  - 2.API：is_new=true、coupon_status=AVAILABLE',
    '  - 判失败=无入口或券状态非AVAILABLE',
    '',
    '## 异常边界',
    '',
    '### 验证码安全性',
    '',
    '#### [中风险] [异常] 验证码过期后提交',
    '',
    '- 前置：',
    '  - 1.获取验证码后等待其过期',
    '- 操作：',
    '  - 1.输入已过期的验证码并提交',
    '- 预期：',
    '  - 1.UI：提示「验证码已失效」',
    '  - 2.API：返回403',
    '  - 判失败=提交成功或提示文案缺失',
  ].join('\n');

  it('只把挂了三行执行链的标题当用例：中心主题/分区/分组都不计数', () => {
    const cases = parseCaseMarkdown(xmind);
    expect(cases.map(c => c.title)).toEqual(['纯净新账号首次登录', '验证码过期后提交']);
    expect(cases[0].tags).toEqual(['高风险', '功能']);
    expect(cases[1].tags).toEqual(['中风险', '异常']);
  });

  it('解析三行执行链：冒号后留空 + 两空格缩进分点，序号被剥掉', () => {
    const [first, second] = parseCaseMarkdown(xmind);
    expect(first.precondition).toEqual(['手机号未注册', '全平台无历史订单与行为记录']);
    expect(first.steps).toEqual(['使用新手机号完成注册', '登录App']);
    expect(first.expected).toEqual([
      'UI：首页弹窗展示「新人专享」券入口',
      'API：is_new=true、coupon_status=AVAILABLE',
      '判失败=无入口或券状态非AVAILABLE',
    ]);
    expect(second.steps).toEqual(['输入已过期的验证码并提交']);
    expect(second.expected).toEqual([
      'UI：提示「验证码已失效」',
      'API：返回403',
      '判失败=提交成功或提示文案缺失',
    ]);
  });

  it('兼容旧版单行执行链：- 操作：1.xxx；2.xxx 与 判失败=', () => {
    const md = [
      '#### [中风险] [边界] 验证码尝试次数上限',
      '',
      '- 前置：获取验证码后等待其过期',
      '- 操作：1.输入已过期的验证码；2.点击提交',
      '- 预期：1.UI：提示「验证码已失效」；2.API：返回403；判失败=提交成功',
    ].join('\n');
    const [c] = parseCaseMarkdown(md);
    expect(c.precondition).toEqual(['获取验证码后等待其过期']);
    expect(c.steps).toEqual(['输入已过期的验证码', '点击提交']);
    expect(c.expected).toEqual(['UI：提示「验证码已失效」', 'API：返回403', '判失败=提交成功']);
  });

  it('用例节点可以在 ### 级；无标签的标题只要挂了执行链也算用例', () => {
    const md = [
      '# 模块',
      '## 分组',
      '### 手机号一键登录',
      '- 前置：手机号已绑定',
      '- 操作：点击一键登录',
      '- 预期：进入首页',
    ].join('\n');
    const [c] = parseCaseMarkdown(md);
    expect(c.title).toBe('手机号一键登录');
    expect(c.tags).toEqual([]);
    expect(c.steps).toEqual(['点击一键登录']);
  });

  it('中心主题、## 执行前必读（纯文本与说明列表）不会变成用例', () => {
    const md = [
      '# 指标资产中心测试用例',
      '',
      '## 执行前必读',
      '',
      '复位种子 = 删除演示库后重载。',
      '- 复位动作：控制台删库后重载',
      '- 17、72、4 不作判据',
      '',
      '## 冒烟路径',
      '',
      '#### [高风险] [功能] 真正的用例',
      '- 前置：已复位',
      '- 操作：打开首页',
      '- 预期：看到概览',
    ].join('\n');
    const cases = parseCaseMarkdown(md);
    expect(cases.map(c => c.title)).toEqual(['真正的用例']);
    expect(cases[0].precondition).toEqual(['已复位']);
  });
});

describe('parseCaseMarkdown：格式容错', () => {
  it('CRLF / BOM / 强调包裹 / 全角与半角冒号 / 各种列表序号都能处理', () => {
    const md = '\uFEFF' + [
      '# 模块',
      '#### ** [高风险] [功能] 带强调的标题 **',
      '- **操作**：',
      '  - （1）打开页面',
      '  - 2、点击按钮',
      '- 预期结果:',
      '  - - 页面跳转',
    ].join('\r\n');
    const [c] = parseCaseMarkdown(md);
    expect(c.title).toBe('带强调的标题');
    expect(c.tags).toEqual(['高风险', '功能']);
    expect(c.steps).toEqual(['打开页面', '点击按钮']);
    expect(c.expected).toEqual(['页面跳转']);
  });

  it('正文里单个 [xx] 开头的行仍是内容，不会被误切成新用例', () => {
    const md = [
      '#### [低风险] [边界] 控件文案',
      '- 操作：',
      '  - [页面] 点击提交按钮',
      '- 预期：',
      '  - 提交成功',
    ].join('\n');
    const cases = parseCaseMarkdown(md);
    expect(cases).toHaveLength(1);
    expect(cases[0].steps).toEqual(['[页面] 点击提交按钮']);
  });

  it('测试载荷原样保留；分隔线不计入内容', () => {
    const payload = '<img src=x onerror=alert(1)>';
    const md = [
      '[高风险] [功能] 存储型 XSS',
      '- 操作：',
      `  - 1.输入 ${payload}`,
      '- 预期：',
      '  - 1.弹窗不出现',
      '---',
    ].join('\n');
    const [c] = parseCaseMarkdown(md);
    expect(c.steps).toEqual([`输入 ${payload}`]);
    expect(c.expected).toEqual(['弹窗不出现']);
  });

  it('空文本、只有分组标题、只有标签没有名称、没有章节内容的候选都返回空', () => {
    expect(parseCaseMarkdown('')).toEqual([]);
    expect(parseCaseMarkdown('# 模块\n## 分区\n### 分组')).toEqual([]);
    expect(parseCaseMarkdown('[高风险][功能]\n- 操作：x')).toEqual([]);
    expect(parseCaseMarkdown('[高风险][功能] 只有标题')).toEqual([]);
    expect(parseCaseMarkdown(null as unknown as string)).toEqual([]);
  });

  it('旧章节名（前置/预期）与全角序号同样识别', () => {
    const md = [
      '[风险][功能] 别名章节',
      '前置',
      '① 已登录',
      '操作',
      '-（2）点击保存',
      '预期：',
      '1) 保存成功',
    ].join('\n');
    const [c] = parseCaseMarkdown(md);
    // 带圈序号不在支持范围：保留原文但不算错
    expect(c.precondition).toEqual(['① 已登录']);
    expect(c.steps).toEqual(['点击保存']);
    expect(c.expected).toEqual(['保存成功']);
  });
});

describe('稳定 id 与身份', () => {
  it('同名标题生成不同 id；步骤修改 id 不变；改标题 id 变化', () => {
    const a = parseCaseMarkdown([
      '#### [高风险] [功能] 重复标题',
      '- 操作：打开页面',
      '- 预期：正常',
      '',
      '#### [高风险] [功能] 重复标题',
      '- 操作：点击保存',
      '- 预期：保存成功',
    ].join('\n'));
    expect(a).toHaveLength(2);
    expect(a[0].id).not.toBe(a[1].id);

    const editedSteps = parseCaseMarkdown([
      '#### [高风险] [功能] 重复标题',
      '- 操作：打开页面并等待加载',
      '- 预期：正常',
      '',
      '#### [高风险] [功能] 重复标题',
      '- 操作：点击保存并刷新',
      '- 预期：保存成功',
    ].join('\n'));
    expect(editedSteps.map(c => c.id)).toEqual(a.map(c => c.id));

    const renamed = parseCaseMarkdown([
      '#### [高风险] [功能] 改了标题',
      '- 操作：打开页面',
      '- 预期：正常',
    ].join('\n'));
    expect(renamed[0].id).not.toBe(a[0].id);
  });

  it('只改标签不影响 id；解析结果确定可复现', () => {
    const x = parseCaseMarkdown('#### [高风险] [功能] 同一用例\n- 操作：a\n- 预期：b');
    const y = parseCaseMarkdown('#### [低风险] [异常] 同一用例\n- 操作：a\n- 预期：b');
    expect(x[0].id).toBe(y[0].id);
    expect(parseCaseMarkdown('#### [高风险] [功能] 同一用例\n- 操作：a\n- 预期：b')[0].id).toBe(x[0].id);
  });

  it('id 形如 md-<8位hex>-<出现序号>，哈希与题名归一化稳定', () => {
    expect(fnv1a32('abc')).toMatch(/^[0-9a-f]{8}$/);
    expect(normalizeTitle('  登录   成功 ')).toBe('登录 成功');
    const id = makeCaseId('登录成功', 1);
    expect(id).toMatch(/^md-[0-9a-f]{8}-1$/);
    expect(makeCaseId('登录成功', 2)).toBe(id.replace(/-1$/, '-2'));
  });
});

describe('源文件状态标记（执行结果写回 Markdown）', () => {
  const plain = [
    '#### [高风险] [功能] 登录成功',
    '',
    '- 前置：',
    '  - 1.已登录页',
    '- 操作：',
    '  - 1.输入手机号和密码',
    '- 预期：',
    '  - 1.进入首页',
    '',
    '#### [中风险] [异常] 验证码过期',
    '',
    '- 操作：',
    '  - 1.输入过期验证码',
    '- 预期：',
    '  - 1.提示已失效',
  ].join('\n');

  it('标题末尾的 🟢 / 🔴 / 🟡 不进入标题与 id；行号指向标题行（1 基）', () => {
    const withMarks = [
      '#### [高风险] [功能] 登录成功 🟢',
      '',
      '- 前置：',
      '  - 1.已登录页',
      '- 操作：',
      '  - 1.输入手机号和密码',
      '- 预期：',
      '  - 1.进入首页',
      '',
      '#### [中风险] [异常] 验证码过期 🔴',
      '',
      '- 操作：',
      '  - 1.输入过期验证码',
      '- 预期：',
      '  - 1.提示已失效',
      '',
      '#### [低风险] [边界] 空手机号 🟡',
      '- 操作：不输入手机号直接提交',
      '- 预期：提示请输入手机号',
    ].join('\n');
    const marked = parseCaseMarkdown(withMarks);
    const base = parseCaseMarkdown(plain);
    expect(marked.map(c => c.title)).toEqual(['登录成功', '验证码过期', '空手机号']);
    expect(marked[0].id).toBe(base[0].id);
    expect(marked[1].id).toBe(base[1].id);
    expect(marked.map(c => c.line)).toEqual([1, 10, 17]);
    expect(base.map(c => c.line)).toEqual([1, 10]);
  });

  it('带强调包裹的标题 + 末尾状态标记仍能正常解析', () => {
    const [c] = parseCaseMarkdown('#### ** [高风险] [功能] 粗体标题 ** 🟢\n- 操作：a\n- 预期：b');
    expect(c.title).toBe('粗体标题');
    expect(c.tags).toEqual(['高风险', '功能']);
    expect(c.line).toBe(1);
  });

  it('applyStatusMarks 追加状态、改状态覆盖不重复、未执行移除；重解析 id/行号不变', () => {
    const cases = parseCaseMarkdown(plain);
    const passed = applyStatusMarks(plain, [
      { line: cases[0].line, status: 'passed' },
      { line: cases[1].line, status: 'failed' },
    ]);
    expect(passed.split('\n')[0]).toBe('#### [高风险] [功能] 登录成功 🟢');
    expect(passed.split('\n')[9]).toBe('#### [中风险] [异常] 验证码过期 🔴');
    const reparsed1 = parseCaseMarkdown(passed);
    expect(reparsed1.map(c => c.id)).toEqual(cases.map(c => c.id));
    expect(reparsed1.map(c => c.title)).toEqual(cases.map(c => c.title));
    expect(reparsed1.map(c => c.line)).toEqual(cases.map(c => c.line));

    // 覆盖状态：不叠加第二个标记
    const blocked = applyStatusMarks(passed, [{ line: reparsed1[0].line, status: 'blocked' }]);
    expect(blocked.split('\n')[0]).toBe(`#### [高风险] [功能] 登录成功 ${STATUS_MARKS.blocked}`);
    expect(blocked.split('\n')[0].match(/[🟢🔴🟡]/gu)?.length).toBe(1);

    // 未执行/缺省 → 移除标记
    const cleared = applyStatusMarks(blocked, [
      { line: reparsed1[0].line, status: 'untested' },
      { line: reparsed1[1].line, status: undefined },
    ]);
    expect(cleared).toBe(plain);
  });

  it('保留 CRLF 换行符；幂等；非标题行不受影响', () => {
    const crlf = plain.replace(/\n/g, '\r\n');
    const cases = parseCaseMarkdown(crlf);
    const once = applyStatusMarks(crlf, [{ line: cases[0].line, status: 'passed' }]);
    expect(once.split('\n')[0]).toBe('#### [高风险] [功能] 登录成功 🟢\r');
    expect(once.split('\n')[1]).toBe('\r');
    expect(once.replace(/\r/g, '')).toBe(applyStatusMarks(once, [{ line: cases[0].line, status: 'passed' }]).replace(/\r/g, ''));
    // 行数不变
    expect(once.split('\n').length).toBe(crlf.split('\n').length);
    // 非标题行里的 emoji 不动（例如步骤正文）
    const tail = '\n#### [低风险] [功能] 正文含表情\n- 操作：点击 🟢 按钮\n- 预期：按钮变为 🟢';
    const c2 = parseCaseMarkdown(plain + tail);
    const out2 = applyStatusMarks(plain + tail, [{ line: c2[c2.length - 1].line, status: 'failed' }]);
    expect(out2).toContain('点击 🟢 按钮');
    expect(out2).toContain('按钮变为 🟢');
    expect(out2.split('\n')[c2[c2.length - 1].line - 1]).toBe('#### [低风险] [功能] 正文含表情 🔴');
  });
});
