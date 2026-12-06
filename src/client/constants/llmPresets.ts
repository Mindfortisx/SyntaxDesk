import type { AppSettings, LLMProvider } from '../../shared/types.js';

export interface LlmPreset {
  id: string;
  label: string;
  badge: string;
  provider: LLMProvider;
  baseUrl: string;
  defaultModel: string;
  requiresKey: boolean;
  isOllama?: boolean;
  hint: string;
}

export const LLM_PRESETS: LlmPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    badge: '高性价比',
    provider: 'openai_compat',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    requiresKey: true,
    hint: '适合英文长难句拆解与科研文献分析，性价比高。',
  },
  {
    id: 'ollama',
    label: 'Ollama（本机免费）',
    badge: '免 API Key',
    provider: 'openai_compat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:7b',
    requiresKey: false,
    isOllama: true,
    hint: '纯本地大模型，无需联网与 API Key，适合高隐私文献。',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio（本机）',
    badge: '免 API Key',
    provider: 'openai_compat',
    baseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'local-model',
    requiresKey: false,
    hint: '连接本机 LM Studio 开放接口（1234 端口），无需 Key。',
  },
  {
    id: 'siliconflow',
    label: '硅基流动',
    badge: '国内直连',
    provider: 'openai_compat',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-7B-Instruct',
    requiresKey: true,
    hint: '国内低延迟聚合接口，支持 Qwen / DeepSeek 等开源模型。',
  },
  {
    id: 'qwen',
    label: '通义千问 DashScope',
    badge: '国内直连',
    provider: 'openai_compat',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    requiresKey: true,
    hint: '阿里云百炼 OpenAI 兼容接口。',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    badge: '通用标准',
    provider: 'openai_compat',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    requiresKey: true,
    hint: '官方接口或任意自定义中转代理。',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    badge: '原生接口',
    provider: 'gemini',
    baseUrl: '',
    defaultModel: 'gemini-2.5-flash',
    requiresKey: true,
    hint: 'Google Gemini 原生高速长上下文接口。',
  },
];

/** 判断设置中的大模型端点是否为本机无需密钥的本地部署模型。 */
export function isLocalLlmConfigured(settings: AppSettings): boolean {
  if (settings.llmProvider !== 'openai_compat') return false;
  try {
    const parsed = new URL(settings.openaiBaseUrl.trim());
    const h = parsed.hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0' || h === '::1';
  } catch {
    return false;
  }
}

/** 提取大模型端点 URL 的协议与主机端口标识（不完整 URL 返回空串），用于判断是否切换了不同服务商。 */
export function extractEndpointOrigin(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return /^https?:$/i.test(parsed.protocol) ? parsed.origin.toLowerCase() : '';
  } catch {
    return '';
  }
}

/** 将所选模型预设安全合并进当前设置表单对象中；跨服务商切换时清空原 OpenAI 兼容密钥。 */
export function applyLlmPresetToForm(form: AppSettings, preset: LlmPreset): AppSettings {
  if (preset.provider === 'gemini') {
    return {
      ...form,
      llmProvider: 'gemini',
      geminiModel: preset.defaultModel,
    };
  }

  const prevOrigin = extractEndpointOrigin(form.openaiBaseUrl);
  const nextOrigin = extractEndpointOrigin(preset.baseUrl);
  const switchedProviderOrigin = Boolean(prevOrigin && nextOrigin && prevOrigin !== nextOrigin);

  return {
    ...form,
    llmProvider: 'openai_compat',
    openaiBaseUrl: preset.baseUrl,
    openaiModel: preset.defaultModel,
    // 切换不同 OpenAI 兼容服务商或切往免密钥本地端点时，清空旧密钥防止误发到第三方地址
    openaiApiKey: !preset.requiresKey || switchedProviderOrigin ? '' : form.openaiApiKey,
  };
}

/** 手动编辑 Base URL 时校验是否跨越了服务商 Origin；换新服务商或本机免密地址时自动清空原 Key，仅调整同域名路径时予以保留。 */
export function updateOpenAIBaseUrlInForm(
  form: AppSettings,
  nextBaseUrl: string,
  keyBoundOrigin = ''
): { form: AppSettings; keyCleared: boolean; nextBoundOrigin: string } {
  const effectiveBoundOrigin = keyBoundOrigin || extractEndpointOrigin(form.openaiBaseUrl);
  const nextOrigin = extractEndpointOrigin(nextBaseUrl);
  const nextFormBase: AppSettings = {
    ...form,
    openaiBaseUrl: nextBaseUrl,
  };
  const nextIsLocal = isLocalLlmConfigured({
    ...nextFormBase,
    llmProvider: 'openai_compat',
  });
  const hasExistingKey = Boolean(form.openaiApiKey.trim());
  const switchedOrigin = Boolean(
    effectiveBoundOrigin && nextOrigin && effectiveBoundOrigin !== nextOrigin
  );

  if (hasExistingKey && (nextIsLocal || switchedOrigin)) {
    return {
      form: {
        ...nextFormBase,
        openaiApiKey: '',
      },
      keyCleared: true,
      nextBoundOrigin: nextOrigin,
    };
  }

  return {
    form: nextFormBase,
    keyCleared: false,
    // 编辑中途处于不完整 URL 时继续记住原 Key 归属 Origin，防止删空重写后绕过检测
    nextBoundOrigin: nextOrigin || effectiveBoundOrigin,
  };
}

/** 在发起大模型测试或保存前进行最后一道安全校验，若检测到当前密钥仍属于另一服务商 Origin 则立即剥离。 */
export function sanitizeOpenAIKeyBeforeRequest(
  form: AppSettings,
  keyBoundOrigin: string
): { form: AppSettings; blocked: boolean } {
  if (form.llmProvider !== 'openai_compat' || !form.openaiApiKey.trim()) {
    return { form, blocked: false };
  }
  const currentOrigin = extractEndpointOrigin(form.openaiBaseUrl);
  const targetIsLocal = isLocalLlmConfigured(form);
  const mismatchedOrigin = Boolean(
    keyBoundOrigin && (!currentOrigin || currentOrigin !== keyBoundOrigin)
  );
  if (targetIsLocal || mismatchedOrigin) {
    return {
      form: { ...form, openaiApiKey: '' },
      blocked: true,
    };
  }
  return { form, blocked: false };
}
