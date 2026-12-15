import { describe, expect, it } from 'vitest';
import {
  buildExplainMessages,
  parseExplainReply,
  RAW_FALLBACK_MARK,
  buildAssertionMessages,
  parseAssertionReply,
  candidateToRule,
  extractJsonText,
  normKind,
  SECTION_TITLES,
} from '../prompts';
import { maskedJson, maskedText, guardCollection } from '../outbound';
import { describeAiAvailability } from '../availability';

describe('F1 · 外发脱敏证据（发出去的内容里没有原文密钥/密码/手机号）', () => {
  it('forPaste 强制脱敏：密码 / Bearer / sk- 密钥 / 手机号都不剩原文', () => {
    const raw = '密码 password=SuperSecret123 手机 13800138000 Authorization: Bearer sk-abcdefghijklmnopqrst 主机 https://api.example.com/v1';
    const out = maskedText(raw);
    expect(out.blocked).toBe(false);
    expect(out.text).not.toContain('SuperSecret123');
    expect(out.text).not.toContain('Bearer sk-abcdefghijklmnopqrst');
    expect(out.text).not.toContain('13800138000');
    expect(out.text).not.toContain('api.example.com');
    expect(out.text).toContain('***');
    expect(out.summary).toContain('已脱敏');
  });

  it('结构化响应经 maskedJson → 提示词：原文密钥 / 手机号搜不到', () => {
    const responseBody = {
      code: 0,
      data: { token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijklmnop', phone: '13912345678' },
      message: 'password=PlainPwd9988',
    };
    const secret = 'PlainPwd9988';
    const phone = '13912345678';
    const safe = maskedJson(responseBody);
    const msgs = buildExplainMessages({
      collection: 'apiHistory',
      title: maskedText('DEMO 接口').text,
      status: 500,
      error: maskedText('boom').text,
      data: safe.text,
    });
    const promptText = msgs.map((m) => m.content).join('\n');
    expect(promptText).not.toContain(secret);
    expect(promptText).not.toContain(phone);
    expect(promptText).toContain('***');
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe('system');
  });

  it('断言建议提示词同样不泄露原文（响应体先脱敏再拼）', () => {
    const body = maskedText('{"user":"u1","password":"TopSecretAAA","phone":"13700001111"}').text;
    const msgs = buildAssertionMessages({ collection: 'apiHistory', status: 200, responseBody: body });
    const text = msgs.map((m) => m.content).join('\n');
    expect(text).not.toContain('TopSecretAAA');
    expect(text).not.toContain('13700001111');
  });

  it('entries / vault / trash 集合一律拦：按钮不出现', () => {
    for (const c of ['entries', 'entry', 'vault', 'trash', 'trashEntries', 'VAULT']) {
      expect(guardCollection(c)).toBe(false);
    }
    expect(guardCollection('apiHistory')).toBe(true);
  });
});

describe('F2 · 失败解释：提示词与三段解析', () => {
  it('提示词写明「不下结论」与三段标题', () => {
    const msgs = buildExplainMessages({ collection: 'apiHistory' });
    const sys = msgs[0].content;
    expect(sys).toContain('不许下结论式判定');
    expect(sys).toContain(SECTION_TITLES.causes);
    expect(sys).toContain(SECTION_TITLES.next);
    expect(sys).toContain(SECTION_TITLES.unsure);
  });

  it('parseExplainReply 认三段标题（含 markdown / 编号）', () => {
    const text = [
      `## ${SECTION_TITLES.causes}`,
      '- 可能是超时',
      `1. ${SECTION_TITLES.next}`,
      '- 先看状态码',
      `**${SECTION_TITLES.unsure}**`,
      '- 没有',
    ].join('\n');
    const r = parseExplainReply(text);
    expect(r.causes).toContain('可能是超时');
    expect(r.next).toContain('先看状态码');
    expect(r.unsure).toContain('没有');
    expect(r.unsure[0]).not.toBe(RAW_FALLBACK_MARK);
  });

  it('parseExplainReply 认不出三段时给原文兜底，不抛异常', () => {
    const r = parseExplainReply('就是后端挂了\n一句散话');
    expect(r.unsure[0]).toBe(RAW_FALLBACK_MARK);
    expect(r.causes).toEqual([]);
    expect(parseExplainReply(null as any).unsure[0]).toBe(RAW_FALLBACK_MARK);
  });
});

describe('F2 · 断言建议：JSON/文本两种形态解析与候选映射', () => {
  it('normKind 容忍大小写与 body 别名', () => {
    expect(normKind('JSON')).toBe('json');
    expect(normKind('Body_Contains')).toBe('body-contains');
    expect(normKind('body')).toBe('body-contains');
  });

  it('抠 JSON：代码围栏与前后解释文字都认', () => {
    expect(extractJsonText('```json\n[{"kind":"status"}]\n```').trim()).toBe('[{"kind":"status"}]');
    expect(extractJsonText('给你建议：\n[{"kind":"status"}]\n完毕').trim()).toBe('[{"kind":"status"}]');
    expect(extractJsonText('散文没有 JSON')).toBe('');
  });

  it('parseAssertionReply：JSON 数组（带围栏）→ 合法候选，非法 kind/缺 expect 被丢', () => {
    const reply = '```json\n' + JSON.stringify([
      { kind: 'status', path: '', expect: '200', reason: '契约状态码', confidence: 'high' },
      { kind: 'json', path: '$.data.orderNo', expect: 'A123', reason: '主键', confidence: 'mid' },
      { kind: 'weird', path: '', expect: 'x', reason: '', confidence: 'high' },
      { kind: 'json', path: '', expect: 'x', reason: '', confidence: 'low' },
    ]) + '\n```';
    const r = parseAssertionReply(reply);
    expect(r.jsonOk).toBe(true);
    expect(r.candidates).toHaveLength(2);
    expect(r.candidates[0]).toMatchObject({ kind: 'status', expect: '200', confidence: 'high' });
    expect(r.candidates[1]).toMatchObject({ kind: 'json', path: '$.data.orderNo' });
    expect(r.warnings.join('')).toContain('已丢掉');
  });

  it('parseAssertionReply：文本形态（散文里夹 {candidates:[...]}）也能解析', () => {
    const reply = '以下是建议：\n{"candidates":[{"kind":"body-contains","expect":"success","reason":"响应关键字"}]}\n以上。';
    const r = parseAssertionReply(reply);
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0].kind).toBe('body-contains');
    expect(r.candidates[0].confidence).toBe('low'); // 缺省回落
  });

  it('parseAssertionReply：空回复 / 空数组 / 坏 JSON 都不抛且 jsonOk 正确', () => {
    expect(parseAssertionReply('').jsonOk).toBe(false);
    expect(parseAssertionReply('[]').jsonOk).toBe(true);
    expect(parseAssertionReply('[]').candidates).toEqual([]);
    expect(parseAssertionReply('{bad json').jsonOk).toBe(false);
  });

  it('candidateToRule：映射到现有断言模型，json 去掉 $ 前缀，不自动应用', () => {
    expect(candidateToRule({ kind: 'status', path: '', expect: '200', reason: '', confidence: 'high' }))
      .toEqual({ op: 'status', value: '200' });
    expect(candidateToRule({ kind: 'json', path: '$.data.code', expect: '0', reason: '', confidence: 'high' }))
      .toEqual({ op: 'json', target: 'data.code', value: '0' });
    expect(candidateToRule({ kind: 'body-contains', path: '', expect: 'success', reason: '', confidence: 'low' }))
      .toEqual({ op: 'body', value: 'success' });
    expect(candidateToRule({ kind: 'header', path: 'Content-Type', expect: 'application/json', reason: '', confidence: 'mid' }))
      .toEqual({ op: 'header', target: 'Content-Type', value: 'application/json' });
    expect(candidateToRule({ kind: 'time', path: '', expect: '2000', reason: '', confidence: 'low' }))
      .toEqual({ op: 'time', value: '2000' });
  });
});

describe('F1 · 可用性判定（未启用 / 差一步 / 可用）', () => {
  it('默认关 → off；开了缺字段 → missing；全齐 → yes', () => {
    expect(describeAiAvailability({}).kind).toBe('off');
    expect(describeAiAvailability({ aiEnabled: true }).kind).toBe('missing');
    const miss = describeAiAvailability({ aiEnabled: true, aiBaseUrl: 'https://x/v1' }) as any;
    expect(miss.text).toContain('模型名');
    expect(describeAiAvailability({ aiEnabled: true, aiBaseUrl: 'https://x/v1', aiModel: 'm' }).kind).toBe('missing');
    expect(describeAiAvailability({ aiEnabled: true, aiBaseUrl: 'https://x/v1', aiModel: 'm', aiApiKeySet: true }).kind).toBe('yes');
    expect(describeAiAvailability({ aiEnabled: true, aiProtocol: 'ollama', aiBaseUrl: 'http://127.0.0.1:11434', aiModel: 'm' }).kind).toBe('yes');
  });

  it('读配置故障单独归类', () => {
    expect(describeAiAvailability(null, '读不到').kind).toBe('error');
  });
});
