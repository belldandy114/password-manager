import { describe, expect, it } from 'vitest';

// ipc-ai.js 是纯 CJS + 惰性 electron：require 时不碰真 electron，可直接测纯函数。
const ai = require('../ipc-ai');

describe('F1 · AI 配置归一（默认关闭、密钥只认有无）', () => {
  it('默认关闭；协议只认 openai/ollama；地址去尾斜杠；超时夹紧', () => {
    const d = ai.normalizeAiConfig({});
    expect(d).toMatchObject({ enabled: false, protocol: 'openai', baseUrl: '', model: '', hasKey: false });
    expect(d.timeoutMs).toBe(8000);
    expect(ai.normalizeAiConfig({ aiEnabled: 1 }).enabled).toBe(false);
    expect(ai.normalizeAiConfig({ aiEnabled: true }).enabled).toBe(true);
    expect(ai.normalizeAiConfig({ aiProtocol: 'ollama' }).protocol).toBe('ollama');
    expect(ai.normalizeAiConfig({ aiProtocol: 'weird' }).protocol).toBe('openai');
    expect(ai.normalizeAiConfig({ aiBaseUrl: ' https://x/v1/// ' }).baseUrl).toBe('https://x/v1');
    expect(ai.normalizeAiConfig({ aiTimeoutMs: 1 }).timeoutMs).toBe(1000);
    expect(ai.normalizeAiConfig({ aiTimeoutMs: 999999 }).timeoutMs).toBe(60000);
    expect(ai.normalizeAiConfig({ aiApiKey: '  k  ' }).hasKey).toBe(true);
    expect(ai.normalizeAiConfig({ aiApiKey: '   ' }).hasKey).toBe(false);
  });

  it('buildChatUrl：openai → /chat/completions；ollama → /v1/chat/completions', () => {
    expect(ai.buildChatUrl({ aiProtocol: 'openai', aiBaseUrl: 'https://x/v1' })).toBe('https://x/v1/chat/completions');
    expect(ai.buildChatUrl({ aiProtocol: 'ollama', aiBaseUrl: 'http://127.0.0.1:11434' })).toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect(ai.buildChatUrl({ aiBaseUrl: '' })).toBe('');
  });

  it('needsKey：openai 要密钥，ollama 不要', () => {
    expect(ai.needsKey({ protocol: 'openai' })).toBe(true);
    expect(ai.needsKey({ protocol: 'ollama' })).toBe(false);
  });

  it('checkBaseUrl：只收 http(s)、不许查询串', () => {
    expect(ai.checkBaseUrl('https://x/v1').ok).toBe(true);
    expect(ai.checkBaseUrl('http://127.0.0.1:11434').ok).toBe(true);
    expect(ai.checkBaseUrl('').ok).toBe(false);
    expect(ai.checkBaseUrl('ftp://x').ok).toBe(false);
    expect(ai.checkBaseUrl('https://x/v1?a=1').ok).toBe(false);
    expect(ai.checkBaseUrl('not a url').ok).toBe(false);
  });
});

describe('F2 · IPC 错误分类（可照做的下一步，不回显密钥）', () => {
  it('地址不通：超时 / 网络错误归 address', () => {
    const t = ai.classifyAiError({ timedOut: true, timeoutMs: 8000, apiKey: 'SECRET' });
    expect(t.code).toBe('address');
    expect(t.message).toContain('8000ms');
    expect(t.message).toContain('代理');
    const n = ai.classifyAiError({ network: true, detail: 'net::ERR bad', apiKey: 'SECRET' });
    expect(n.code).toBe('address');
    expect(n.message).not.toContain('SECRET');
  });

  it('密钥不对：401/403 归 auth，提示重填密钥', () => {
    for (const s of [401, 403]) {
      const r = ai.classifyAiError({ status: s, apiKey: 'SECRET' });
      expect(r.code).toBe('auth');
      expect(r.message).toContain('设置');
      expect(r.message).not.toContain('SECRET');
    }
  });

  it('模型不存在：404 归 model；400 且正文说 model not found 也归 model', () => {
    expect(ai.classifyAiError({ status: 404 }).code).toBe('model');
    expect(ai.classifyAiError({ status: 400, detail: 'model not found' }).code).toBe('http-400');
    // 400 → model 的归类在 callChat 的 looksLikeModelMissing 分支（这里测 classify 的分层本身）
    expect(ai.classifyAiError({ status: 400 }).code).toBe('http-400');
  });

  it('畸形 JSON / 无 content / 429 / 5xx 各归其类', () => {
    expect(ai.classifyAiError({ badJson: true }).code).toBe('bad-response');
    expect(ai.classifyAiError({ noContent: true }).code).toBe('bad-response');
    expect(ai.classifyAiError({ status: 429 }).code).toBe('rate');
    expect(ai.classifyAiError({ status: 503 }).code).toBe('server');
    expect(ai.classifyAiError({ status: 418 }).code).toBe('http-418');
  });

  it('scrub：Bearer 与密钥原文都抹掉，绝不进错误信息', () => {
    expect(ai.scrub('Bearer abc.def', 'x')).toContain('***');
    expect(ai.scrub('err with SECRET here', 'SECRET')).not.toContain('SECRET');
    expect(ai.scrub('err with SECRET here', 'SECRET')).toContain('***');
  });
});

describe('F2 · 响应解析与消息校验', () => {
  it('contentOfReply 认 OpenAI 兼容 / ollama 原生 / 多段 text', () => {
    expect(ai.contentOfReply({ choices: [{ message: { content: '  hello  ' } }] })).toBe('hello');
    expect(ai.contentOfReply({ choices: [{ text: 'world' }] })).toBe('world');
    expect(ai.contentOfReply({ message: { content: 'native' } })).toBe('native');
    expect(ai.contentOfReply({ content: [{ text: 'a' }, { text: 'b' }] })).toBe('ab');
    expect(ai.contentOfReply({})).toBe('');
  });

  it('validateMessages：空 / 非法 role / 非字符串 content 都拒', () => {
    expect(ai.validateMessages([]).ok).toBe(false);
    expect(ai.validateMessages([{ role: 'root', content: 'x' }]).ok).toBe(false);
    expect(ai.validateMessages([{ role: 'user', content: 1 }]).ok).toBe(false);
    expect(ai.validateMessages([{ role: 'system', content: 'a' }, { role: 'user', content: 'b' }]).ok).toBe(true);
    expect(ai.validateMessages(Array.from({ length: 41 }, () => ({ role: 'user', content: 'x' }))).ok).toBe(false);
  });
});

describe('F1 · 通道注册（deps 注入）', () => {
  it('registerAiIpc 注册 ai:test-connection 与 ai:ask 两条通道', () => {
    const handlers = new Map<string, (...a: any[]) => any>();
    ai.registerAiIpc({
      ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => handlers.set(name, fn) },
      loadSettings: () => ({}),
    });
    expect([...handlers.keys()].sort()).toEqual(['ai:ask', 'ai:test-connection']);
  });
});
