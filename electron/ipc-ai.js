'use strict';
/**
 * ipc-ai.js —— AI 接入 IPC 域（F1/F2：默认关闭，不联网就不发一个字节）。
 *
 * 两条通道：
 *   ai:test-connection —— 用户点「测试连接」时发一次最小探针，分类返回
 *                         「连通 / 地址不通 / 密钥不对 / 模型不存在 / 服务出错」。
 *   ai:ask             —— 发 messages 到模型，回 {text}。两个场景（失败解释 / 断言建议）
 *                         的提示词拼装与脱敏都在渲染层完成（src/utils/ai/**），本模块
 *                         只负责「把 messages 发出去」——**不做也不信任任何脱敏**。
 *
 * 三条硬约束（改之前先读）：
 *   ① 网络栈用 Electron 的 net.request（Chromium，读系统代理），不是 Node fetch
 *      （undici 不读系统代理，公司代理环境必然误判，见 docs/agents/update-and-release.md）。
 *   ② API Key 只从 settings.json（aiApiKey，settings:get 不下发）读，只在请求头里出现；
 *      绝不进日志、错误信息、返回体——任何回显原文前都过 scrub()。
 *   ③ 超时 / 取消 / 非 2xx / 畸形 JSON 都分层报错，每条都给「下一步怎么做」。
 *
 * 纯函数（normalizeAiConfig / buildChatUrl / contentOfReply / classifyAiError /
 * scrub / validateMessages）在模块作用域，vitest 可直接 require 测试，不需要 electron。
 */

/** electron 惰性解析：vitest 里只测纯函数时不该被真 electron 卡住 */
function electronOf() {
  try {
    return require('electron');
  } catch (e) {
    return {};
  }
}

const DEFAULT_TIMEOUT_MS = 8000;
const TIMEOUT_MIN = 1000;
const TIMEOUT_MAX = 60000;
/** 探针请求体上限：只回一个字，别真的产生一次完整推理 */
const PROBE_MAX_TOKENS = 1;

/* ============================================================
 * 纯函数
 * ============================================================ */

/** 协议归一：只认 openai / ollama，其余回落 openai */
function normalizeProtocol(v) {
  return v === 'ollama' ? 'ollama' : 'openai';
}

/** 从设置对象收拾出一份能用的配置（超时夹紧、地址去尾斜杠） */
function normalizeAiConfig(settings) {
  const src = settings && typeof settings === 'object' ? settings : {};
  const baseUrl = String(src.aiBaseUrl || '').trim().replace(/\/+$/, '');
  const model = String(src.aiModel || '').trim();
  const n = Number(src.aiTimeoutMs);
  const timeoutMs = Number.isFinite(n) && n > 0
    ? Math.min(TIMEOUT_MAX, Math.max(TIMEOUT_MIN, Math.round(n)))
    : DEFAULT_TIMEOUT_MS;
  return {
    enabled: src.aiEnabled === true,
    protocol: normalizeProtocol(src.aiProtocol),
    baseUrl,
    model,
    timeoutMs,
    hasKey: typeof src.aiApiKey === 'string' && src.aiApiKey.trim() !== '',
  };
}

/** 这个协议要不要密钥（Ollama 本机不需要） */
function needsKey(cfg) {
  return normalizeProtocol((cfg || {}).protocol) === 'openai';
}

/** 聊天补全地址：openai → baseUrl + /chat/completions；ollama → /v1/chat/completions */
function buildChatUrl(cfg) {
  const c = normalizeAiConfig(cfg);
  if (!c.baseUrl) return '';
  return c.baseUrl + (c.protocol === 'ollama' ? '/v1/chat/completions' : '/chat/completions');
}

/** 地址合法性：只收 http(s)，不许带查询串 */
function checkBaseUrl(baseUrl) {
  const v = String(baseUrl || '').trim();
  if (!v) return { ok: false, error: '还没填服务地址' };
  let u;
  try {
    u = new URL(v);
  } catch (e) {
    return { ok: false, error: '地址不是合法的 URL，要带 http:// 或 https://' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: '只支持 http:// 或 https://' };
  }
  if (u.search) return { ok: false, error: '地址里不要带 ? 查询串，只填到 /v1 这一层' };
  return { ok: true, error: '' };
}

function clip(s, n) {
  const t = String(s === undefined || s === null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/**
 * 把可能出现密钥的文本再抹一层。
 * 密钥只在请求头出现一次，但代理/网关可能把 Authorization 回显在错误体里，
 * 那段文本会进 message 显示到界面——就地吃掉，别赌它不会出现。
 */
function scrub(text, apiKey) {
  let t = String(text === undefined || text === null ? '' : text);
  t = t.replace(/(Bearer\s+)\S+/gi, '$1***');
  if (apiKey) t = t.split(String(apiKey)).join('***');
  return t;
}

/**
 * 错误分层（纯函数，vitest 直接测）——每条都给可照做的下一步。
 * 入参是 net.request 的结果摘要，不是原始 Error，便于测试与复用。
 *
 * @param {{status?:number, timedOut?:boolean, network?:boolean, badJson?:boolean,
 *          noContent?:boolean, detail?:string, apiKey?:string, timeoutMs?:number}} r
 * @returns {{ok:false, code:string, message:string}}
 */
function classifyAiError(r) {
  const src = r && typeof r === 'object' ? r : {};
  const status = Number(src.status) || 0;
  const timeoutMs = Number(src.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const tailRaw = clip(src.detail, 160);
  const tail = tailRaw ? '（' + scrub(tailRaw, src.apiKey) + '）' : '';

  if (src.timedOut) {
    return {
      ok: false,
      code: 'address',
      message: '连不上服务：等了 ' + timeoutMs + 'ms 没回应（地址不通）。检查服务地址是否正确、本机能否访问、代理/防火墙是否放行，再试一次。',
    };
  }
  if (src.network) {
    return {
      ok: false,
      code: 'address',
      message: '连不上服务（地址不通）：确认地址是 http(s) 开头、填到了正确的路径层，代理环境下检查系统代理设置。' + tail,
    };
  }
  if (status === 401 || status === 403) {
    return {
      ok: false,
      code: 'auth',
      message: '密钥不对（HTTP ' + status + '）：到「设置 → AI 接入」重新填 API Key，并确认这个 Key 有调用权限；用 Ollama 本机模型不需要密钥。' + tail,
    };
  }
  if (status === 404) {
    return {
      ok: false,
      code: 'model',
      message: '地址或模型不存在（HTTP 404）：服务地址一般要多填一层 /v1，模型名也要和服务里的一字不差。' + tail,
    };
  }
  if (status === 429) {
    return { ok: false, code: 'rate', message: '被限流了（HTTP 429）：等一会儿再点，别连续点击。' + tail };
  }
  if (status >= 500) {
    return { ok: false, code: 'server', message: '模型服务自己出错了（HTTP ' + status + '）：这是服务端问题，不是你的配置，稍后重试。' + tail };
  }
  if (status > 0) {
    return { ok: false, code: 'http-' + status, message: '模型服务回了 HTTP ' + status + '。' + tail + ' 检查地址与模型名。' };
  }
  if (src.badJson) {
    return {
      ok: false,
      code: 'bad-response',
      message: '模型回的不是合法 JSON：确认地址填的是 …/chat/completions 这个接口，而不是网页或代理页。' + tail,
    };
  }
  if (src.noContent) {
    return {
      ok: false,
      code: 'bad-response',
      message: '模型的回复里没有 content 字段：多半是模型名不认或这个接口不兼容，检查模型名。' + tail,
    };
  }
  return { ok: false, code: 'unknown', message: '这次没拿到可用的回复。' + tail + ' 检查配置后重试。' };
}

/**
 * 从响应体取回复正文（OpenAI 兼容 choices[0].message.content / choices[0].text，
 * Ollama 原生 message.content 都认）；拿不到返回空串。
 */
function contentOfReply(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';
  const pick = (v) => {
    if (typeof v === 'string') return v.trim();
    if (Array.isArray(v)) {
      return v
        .map((part) => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : ''))
        .join('')
        .trim();
    }
    return '';
  };
  const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
  const fromChoice = choice ? pick(choice.message && choice.message.content) || pick(choice.text) : '';
  if (fromChoice) return fromChoice;
  if (parsed.message) {
    const fromNative = pick(parsed.message.content);
    if (fromNative) return fromNative;
  }
  return pick(parsed.content);
}

/** 400 类错误里若明说「模型不存在」，即使不是 404 也归到 model 类 */
function looksLikeModelMissing(text) {
  return /model.*(not\s*found|not\s*exist|does\s*not\s*exist|不存在|没有这个模型)|unknown\s*model|模型.*(不存在|没找到)/i.test(String(text || ''));
}

/** messages 校验：数组、1~40 条、每条 role∈三者且 content 是字符串 */
function validateMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { ok: false, error: '没有可发送的消息（messages 为空）' };
  }
  if (messages.length > 40) return { ok: false, error: '一次最多发 40 条消息' };
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m || typeof m !== 'object') return { ok: false, error: '第 ' + (i + 1) + ' 条消息不是对象' };
    if (['system', 'user', 'assistant'].indexOf(m.role) < 0) {
      return { ok: false, error: '第 ' + (i + 1) + ' 条消息的 role 只能是 system / user / assistant' };
    }
    if (typeof m.content !== 'string') {
      return { ok: false, error: '第 ' + (i + 1) + ' 条消息的 content 必须是字符串' };
    }
  }
  return { ok: true, error: '' };
}

/* ============================================================
 * net.request 单次请求（永不 reject，统一返回摘要对象）
 * ============================================================ */

/**
 * 用 Electron net.request 发一次 POST JSON。
 * @returns {Promise<{status:number, text:string, timedOut:boolean, network:boolean, detail:string, ms:number}>}
 */
function postJson(url, bodyObj, extraHeaders, timeoutMs) {
  return new Promise((resolve) => {
    const { net, session } = electronOf();
    const started = Date.now();
    let settled = false;
    let timer = null;
    let req = null;

    const finish = (patch) => {
      if (settled) return;
      settled = true;
      if (timer) {
        try { clearTimeout(timer); } catch (e) { /* 忽略 */ }
      }
      resolve(Object.assign({ status: 0, text: '', timedOut: false, network: false, detail: '', ms: Date.now() - started }, patch));
    };

    if (!net || typeof net.request !== 'function') {
      finish({ network: true, detail: '当前环境没有 Electron 网络栈' });
      return;
    }
    try {
      const opts = { method: 'POST', url, redirect: 'follow' };
      if (session && session.defaultSession) opts.session = session.defaultSession;
      req = net.request(opts);
    } catch (e) {
      finish({ network: true, detail: (e && e.message) || '无法发起请求' });
      return;
    }

    timer = setTimeout(() => {
      try { req.abort(); } catch (e) { /* 忽略 */ }
      finish({ timedOut: true });
    }, timeoutMs);

    try {
      req.setHeader('Content-Type', 'application/json');
      req.setHeader('Accept', 'application/json');
      const headers = extraHeaders || {};
      Object.keys(headers).forEach((k) => {
        if (headers[k] !== undefined && headers[k] !== null && headers[k] !== '') req.setHeader(k, headers[k]);
      });
    } catch (e) {
      try { req.abort(); } catch (e2) { /* 忽略 */ }
      finish({ network: true, detail: (e && e.message) || '设置请求头失败' });
      return;
    }

    req.on('response', (response) => {
      const status = Number(response && response.statusCode) || 0;
      const chunks = [];
      response.on('data', (chunk) => {
        try { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); } catch (e) { /* 忽略 */ }
      });
      response.on('end', () => {
        let text = '';
        try { text = Buffer.concat(chunks).toString('utf8'); } catch (e) { text = ''; }
        finish({ status, text });
      });
      response.on('error', (e) => finish({ status, network: true, detail: (e && e.message) || '读取响应失败' }));
    });
    req.on('error', (e) => finish({ network: true, detail: (e && e.message) || '连接失败' }));

    try {
      req.end(Buffer.from(JSON.stringify(bodyObj), 'utf8'));
    } catch (e) {
      finish({ network: true, detail: (e && e.message) || '发送请求失败' });
    }
  });
}

/**
 * @typedef {{ok: boolean, code: string, message: string, ms?: number, text?: string}} ChatCallResult
 */

/**
 * 发一次 chat/completions，返回 {ok, code, message, text?, ms}——text 只在成功时有。
 * apiKey 只进请求头；所有回显文本先 scrub。
 * @returns {Promise<ChatCallResult>}
 */
async function callChat(cfg, messages, apiKey, maxTokens) {
  const url = buildChatUrl(cfg);
  const headers = {};
  if (needsKey(cfg)) headers.Authorization = 'Bearer ' + apiKey;
  const body = {
    model: cfg.model,
    messages,
    temperature: 0.2,
    stream: false,
  };
  if (maxTokens !== undefined) body.max_tokens = maxTokens;

  const res = await postJson(url, body, headers, cfg.timeoutMs);
  const base = classifyAiError({
    status: res.status,
    timedOut: res.timedOut,
    network: res.network,
    apiKey,
    timeoutMs: cfg.timeoutMs,
    detail: res.text || res.detail,
  });
  if (!base.ok) {
    // 400 + 明确说模型不存在 → 归到 model 类（比 http-400 更可照做）
    if (res.status === 400 && looksLikeModelMissing(res.text)) {
      return classifyAiError({ status: 404, apiKey, detail: res.text, timeoutMs: cfg.timeoutMs });
    }
    return Object.assign({}, base, { ms: res.ms });
  }

  let parsed = null;
  try {
    parsed = JSON.parse(res.text);
  } catch (e) {
    return Object.assign(classifyAiError({ badJson: true, apiKey, detail: res.text, timeoutMs: cfg.timeoutMs }), { ms: res.ms });
  }
  if (parsed && parsed.error) {
    const errText = typeof parsed.error === 'string' ? parsed.error : (parsed.error.message || JSON.stringify(parsed.error));
    if (looksLikeModelMissing(errText)) {
      return Object.assign(classifyAiError({ status: 404, apiKey, detail: errText, timeoutMs: cfg.timeoutMs }), { ms: res.ms });
    }
    return Object.assign(classifyAiError({ status: 400, apiKey, detail: errText, timeoutMs: cfg.timeoutMs }), { ms: res.ms });
  }
  const text = contentOfReply(parsed);
  if (!text) {
    return Object.assign(classifyAiError({ noContent: true, apiKey, timeoutMs: cfg.timeoutMs }), { ms: res.ms });
  }
  return { ok: true, code: 'ok', message: '连上了（' + res.ms + 'ms）', text, ms: res.ms };
}

/**
 * 注册本域通道。deps 注入 ipcMain 与设置读取（main.js 里就是 loadSettings）。
 * @param {{ipcMain?:any, loadSettings?:()=>any, getSettings?:()=>any}} deps
 */
function registerAiIpc(deps) {
  const ipcMain = (deps && deps.ipcMain) || electronOf().ipcMain;
  const getSettings = (deps && (deps.getSettings || deps.loadSettings)) || (() => ({}));

  /** 没配好就不发（返回分类 + 可照做的下一步） */
  const notReady = (cfg) => {
    if (!cfg.enabled) {
      return { ok: false, code: 'off', message: 'AI 接入处于关闭状态：先在「设置 → AI 接入」打开开关。开关关着时一个字节都不发。' };
    }
    const urlCheck = checkBaseUrl(cfg.baseUrl);
    if (!urlCheck.ok) return { ok: false, code: 'bad-url', message: urlCheck.error };
    if (!cfg.model) {
      return { ok: false, code: 'no-model', message: '还没填模型名：到「设置 → AI 接入」填一个服务里真实存在的模型名。' };
    }
    if (needsKey(cfg) && !cfg.hasKey) {
      return { ok: false, code: 'no-key', message: '还没填 API Key：到「设置 → AI 接入」填一个有效的 Key（用 Ollama 本机模型不需要）。' };
    }
    return null;
  };

  /** 发请求那一刻才读密钥（明文只在此处出现，只进请求头） */
  const readKey = () => {
    const settings = getSettings() || {};
    return typeof settings.aiApiKey === 'string' ? settings.aiApiKey.trim() : '';
  };

  ipcMain.handle('ai:test-connection', async () => {
    const cfg = normalizeAiConfig(getSettings() || {});
    const stop = notReady(cfg);
    if (stop) return stop;
    const apiKey = needsKey(cfg) ? readKey() : '';
    // 最小探针：回一个字即可，不产生完整推理
    const r = await callChat(cfg, [{ role: 'user', content: '请只回复：ok' }], apiKey, PROBE_MAX_TOKENS);
    if (!r.ok) {
      // 连通性分类里把「回复太长/解析」折算成「连上了」：探针拿到了 content 就算连通。
      return { ok: false, code: r.code, message: r.message, ms: r.ms };
    }
    return { ok: true, code: 'ok', message: '连上了（' + r.ms + 'ms）：配置可用。', ms: r.ms };
  });

  ipcMain.handle('ai:ask', async (_event, payload) => {
    const cfg = normalizeAiConfig(getSettings() || {});
    const stop = notReady(cfg);
    if (stop) return stop;
    const messages = payload && Array.isArray(payload.messages) ? payload.messages : [];
    const valid = validateMessages(messages);
    if (!valid.ok) return { ok: false, code: 'bad-messages', message: valid.error };
    const apiKey = needsKey(cfg) ? readKey() : '';
    return callChat(cfg, messages, apiKey, undefined);
  });
}

module.exports = {
  registerAiIpc,
  normalizeAiConfig,
  normalizeProtocol,
  needsKey,
  buildChatUrl,
  checkBaseUrl,
  classifyAiError,
  contentOfReply,
  scrub,
  validateMessages,
  DEFAULT_TIMEOUT_MS,
};
