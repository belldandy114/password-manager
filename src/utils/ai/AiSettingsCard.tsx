/**
 * ai/AiSettingsCard.tsx —— 设置页「AI 接入」卡（四个字段 + 测试连接）。
 *
 * 安全约束：
 *   · 开关默认关；
 *   · 密钥输入框 type=password，值只从 settings:get 拿到的 aiApiKeySet 布尔判断「是否已配置」，
 *     明文永不回显、永不存在渲染层状态里；留空 = 不改，清空走显式按钮；
 *   · 四个字段经 settings:save 白名单落 settings.json（与本机设置同等级，不进 vault/日志）。
 */
import React, { useEffect, useState } from 'react';
import type { AppSettings } from '../../types';

/** 写入补丁：aiApiKey 是 write-only 字段（truth get 只回 aiApiKeySet），所以不在 AppSettings 读类型里 */
export type AiSettingsPatch = Partial<AppSettings> & { aiApiKey?: string };

export default function AiSettingsCard({ settings, onSave }: {
  settings: AppSettings;
  onSave: (patch: AiSettingsPatch) => Promise<{ success: boolean; error?: string }>;
}) {
  const [enabled, setEnabled] = useState(settings.aiEnabled === true);
  const [protocol, setProtocol] = useState<'openai' | 'ollama'>(settings.aiProtocol === 'ollama' ? 'ollama' : 'openai');
  const [baseUrl, setBaseUrl] = useState(settings.aiBaseUrl || '');
  const [model, setModel] = useState(settings.aiModel || '');
  const [apiKey, setApiKey] = useState(''); // 只存用户本次输入，绝不回显已有密钥
  const [keySet, setKeySet] = useState(settings.aiApiKeySet === true);
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState('');
  const [testOk, setTestOk] = useState<boolean | null>(null);

  useEffect(() => {
    setEnabled(settings.aiEnabled === true);
    setProtocol(settings.aiProtocol === 'ollama' ? 'ollama' : 'openai');
    setBaseUrl(settings.aiBaseUrl || '');
    setModel(settings.aiModel || '');
    setKeySet(settings.aiApiKeySet === true);
  }, [settings.aiEnabled, settings.aiProtocol, settings.aiBaseUrl, settings.aiModel, settings.aiApiKeySet]);

  const save = async (patch: AiSettingsPatch) => {
    const r = await onSave(patch);
    if (r.success && Object.prototype.hasOwnProperty.call(patch, 'aiApiKey')) {
      const key = String(patch.aiApiKey || '');
      setKeySet(key.trim() !== '');
      setApiKey(''); // 写入后立刻清掉输入框里的明文
    }
    return r;
  };

  const runTest = async () => {
    setTesting(true);
    setTestMsg('');
    setTestOk(null);
    try {
      const r = await window.electronAPI.aiTestConnection();
      setTestOk(!!(r && r.ok));
      setTestMsg((r && r.message) || '没有返回结果');
    } catch (e) {
      setTestOk(false);
      setTestMsg((e instanceof Error ? e.message : String(e)) || '测试失败');
    } finally {
      setTesting(false);
    }
  };

  const needsKey = protocol === 'openai';

  return (
    <>
      <h3 style={{ marginTop: 24 }}>AI 接入</h3>
      <div className="setting-row">
        <div>
          <div className="setting-label">启用 AI 接入</div>
          <div className="setting-desc">
            默认关闭。关着时本应用不发任何网络请求，行为和纯本地版一致；只有你在下面填好并打开开关，
            「让模型解释一下 / 生成断言建议」才会出现。发送前一律经脱敏出口，密码库条目永不外发。
          </div>
        </div>
        <div className="setting-control">
          <label className="switch">
            <input
              type="checkbox"
              checked={enabled}
              onChange={async (e) => {
                const val = e.target.checked;
                setEnabled(val);
                await save({ aiEnabled: val });
              }}
            />
            <span className="switch-slider" />
          </label>
        </div>
      </div>
      <div className="setting-row">
        <div>
          <div className="setting-label">协议</div>
          <div className="setting-desc">OpenAI 兼容（DeepSeek / 通义 / vLLM / LM Studio…）需要密钥；Ollama 本机模型不需要。</div>
        </div>
        <div className="setting-control">
          <select
            value={protocol}
            onChange={async (e) => {
              const val = e.target.value === 'ollama' ? 'ollama' : 'openai';
              setProtocol(val);
              await save({ aiProtocol: val });
            }}
          >
            <option value="openai">OpenAI 兼容</option>
            <option value="ollama">Ollama（本机）</option>
          </select>
        </div>
      </div>
      <div className="setting-row">
        <div>
          <div className="setting-label">服务地址</div>
          <div className="setting-desc">填到 /v1 这一层即可，不带查询串。仅支持 http(s)。</div>
        </div>
        <div className="setting-control" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input
            type="url"
            value={baseUrl}
            placeholder={protocol === 'ollama' ? 'http://127.0.0.1:11434' : 'https://service.example.com/v1'}
            onChange={e => setBaseUrl(e.target.value)}
            onBlur={() => void save({ aiBaseUrl: baseUrl.trim() })}
            style={{ width: 280 }}
            aria-label="AI 服务地址"
          />
        </div>
      </div>
      <div className="setting-row">
        <div>
          <div className="setting-label">模型名</div>
          <div className="setting-desc">填服务里真实存在的模型名（如 deepseek-chat、qwen2.5、llama3）。</div>
        </div>
        <div className="setting-control">
          <input
            type="text"
            value={model}
            placeholder="模型名"
            onChange={e => setModel(e.target.value)}
            onBlur={() => void save({ aiModel: model.trim() })}
            style={{ width: 220 }}
            aria-label="AI 模型名"
          />
        </div>
      </div>
      {needsKey && (
        <div className="setting-row">
          <div>
            <div className="setting-label">API Key</div>
            <div className="setting-desc">
              {keySet ? '已配置（明文不会回显）。留空表示不改；要清除点下面的按钮。' : '尚未配置。密钥存本机 settings.json，不进密码库、不写日志。'}
            </div>
          </div>
          <div className="setting-control" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              type="password"
              value={apiKey}
              placeholder={keySet ? '已配置 · 留空不改' : '填 API Key'}
              onChange={e => setApiKey(e.target.value)}
              onBlur={() => { if (apiKey.trim()) void save({ aiApiKey: apiKey.trim() }); }}
              autoComplete="new-password"
              style={{ width: 220 }}
              aria-label="AI API Key"
            />
            {keySet && (
              <button className="btn btn-sm btn-ghost" onClick={() => void save({ aiApiKey: '' })}>清除密钥</button>
            )}
          </div>
        </div>
      )}
      <div className="setting-row">
        <div>
          <div className="setting-label">测试连接</div>
          <div className="setting-desc">
            保存上面的改动后点一次，只发一个最小探针：告诉你是连通、地址不通、密钥不对还是模型不存在。
          </div>
          {testMsg && (
            <div className="setting-desc" style={{ color: testOk === true ? 'var(--ok)' : testOk === false ? 'var(--warn)' : undefined, marginTop: 4 }}>
              {testMsg}
            </div>
          )}
        </div>
        <div className="setting-control">
          <button className="btn btn-sm btn-secondary" onClick={() => void runTest()} disabled={testing}>
            {testing ? '测试中…' : '测试连接'}
          </button>
        </div>
      </div>
    </>
  );
}
