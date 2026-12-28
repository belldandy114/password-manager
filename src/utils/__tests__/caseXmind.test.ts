import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import {
  parseCaseXmindJson, parseCaseXmindXml, parseCaseXmindBuffer,
} from '../../../electron/case-xmind';

const zenSheet = [{
  class: 'sheet',
  title: '登录模块',
  rootTopic: {
    id: 'root',
    title: '登录模块测试用例',
    children: {
      attached: [
        {
          id: 'case-1',
          title: '[高风险] [功能] 有效手机号加正确密码登录',
          labels: ['冒烟'],
          children: {
            attached: [
              {
                title: '前置：',
                children: { attached: [{ title: '1.存在已注册且状态正常的测试账号' }, { title: '2.已打开登录页' }] },
              },
              {
                title: '操作：',
                children: { attached: [{ title: '1.输入正确的手机号和密码' }, { title: '2.点击「登录」按钮' }] },
              },
              {
                title: '预期：',
                children: { attached: [{ title: '1.UI：跳转到工作台首页' }, { title: '2.API：登录接口返回200' }] },
              },
            ],
          },
        },
        {
          id: 'case-2',
          title: '[中风险] [边界] 空手机号直接提交',
          children: {
            attached: [
              { title: '前置条件：1.已打开登录页' },
              { title: '操作步骤：1.不输入手机号，直接点击登录' },
              { title: '预期结果：1.UI：提示「请输入手机号」；2.API：不发出登录请求' },
            ],
          },
        },
        { id: 'not-a-case', title: '没有三链内容的普通节点', children: { attached: [{ title: '说明' }] } },
      ],
    },
  },
}];

const legacyXml = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<xmap-content xmlns="urn:xmind:xmap:xmlns:content:2.0">
  <sheet id="s1">
    <title>支付模块</title>
    <topic id="root" structure-class="org.xmind.ui.map.unbalanced">
      <title>支付模块测试用例</title>
      <children>
        <topics type="attached">
          <topic id="c1">
            <title>&lt;高风险&gt; 支付成功回调</title>
            <children>
              <topics type="attached">
                <topic><title>前置条件</title><children><topics type="attached"><topic><title>订单已创建</title></topic></topics></children></topic>
                <topic><title>操作步骤</title><children><topics type="attached"><topic><title>1.发起支付并完成回调</title></topic></topics></children></topic>
                <topic><title>预期结果</title><children><topics type="attached"><topic><title>订单状态变为已支付</title></topic></topics></children></topic>
              </topics>
            </children>
          </topic>
        </topics>
      </children>
    </topic>
  </sheet>
</xmap-content>`;

describe('XMind 用例解析（纯函数）', () => {
  it('解析 content.json：按带三链子节点的主题识别用例，剥离方括号标签并合并 labels', () => {
    const cases = parseCaseXmindJson(zenSheet);
    expect(cases).toHaveLength(2);
    expect(cases[0]).toMatchObject({
      title: '有效手机号加正确密码登录',
      tags: ['高风险', '功能', '冒烟'],
      precondition: ['存在已注册且状态正常的测试账号', '已打开登录页'],
      steps: ['输入正确的手机号和密码', '点击「登录」按钮'],
      expected: ['UI：跳转到工作台首页', 'API：登录接口返回200'],
    });
    expect(cases[0].id.startsWith('xm-')).toBe(true);
    expect(cases[1]).toMatchObject({
      title: '空手机号直接提交',
      tags: ['中风险', '边界'],
      precondition: ['已打开登录页'],
      steps: ['不输入手机号，直接点击登录'],
      expected: ['UI：提示「请输入手机号」', 'API：不发出登录请求'],
    });
  });

  it('同一标题重复出现时按顺序分配稳定 id，改内容不改 id', () => {
    const dup = JSON.parse(JSON.stringify(zenSheet));
    dup[0].rootTopic.children.attached[1].title = '[高风险] [功能] 有效手机号加正确密码登录';
    const a = parseCaseXmindJson(dup);
    expect(a).toHaveLength(2);
    expect(a[0].id).not.toBe(a[1].id);
    dup[0].rootTopic.children.attached[0].children.attached[1].children.attached[0].title = '1.改了步骤文字';
    const b = parseCaseXmindJson(dup);
    expect(b[0].id).toBe(a[0].id);
  });

  it('解析 XMind 8 content.xml：从嵌套 topic 还原用例', () => {
    const cases = parseCaseXmindXml(legacyXml);
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({
      title: '<高风险> 支付成功回调',
      precondition: ['订单已创建'],
      steps: ['发起支付并完成回调'],
      expected: ['订单状态变为已支付'],
    });
  });

  it('parseCaseXmindBuffer：从 zip 读取 content.json / content.xml；损坏文件返回空数组', async () => {
    const zip = new JSZip();
    zip.file('content.json', JSON.stringify(zenSheet));
    const buf = await zip.generateAsync({ type: 'nodebuffer' });
    expect(await parseCaseXmindBuffer(buf)).toHaveLength(2);

    const zipXml = new JSZip();
    zipXml.file('content.xml', legacyXml);
    const bufXml = await zipXml.generateAsync({ type: 'nodebuffer' });
    expect(await parseCaseXmindBuffer(bufXml)).toHaveLength(1);

    expect(await parseCaseXmindBuffer(Buffer.from('not a zip'))).toEqual([]);
  });
});
