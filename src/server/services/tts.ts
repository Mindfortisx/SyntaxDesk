import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import type {
  AppSettings,
  TtsDiagnoseCheck,
  TtsDiagnoseResult,
  TtsErrorCode,
  TtsStatusEngine,
  TtsVoiceOption,
} from '../../shared/types.js';
import { getDataDir, getResourcesDir } from '../paths.js';
import { isLocalOpenAIEndpoint } from './llm.js';
import {
  HttpConnectHttpsAgent,
  Socks5HttpsAgent,
  detectSystemProxyInfo,
  resetSystemProxyCache,
  resolveEffectiveProxy,
  shouldBypassProxy,
  type ResolvedProxyConfig,
} from './netProxy.js';

const execFileAsync = promisify(execFile);

export type ActiveTtsEngine = Exclude<TtsStatusEngine, 'browser'>;

export interface SynthesisResult {
  buffer: Buffer;
  mimeType: 'audio/mpeg' | 'audio/wav';
  cached: boolean;
  engine: ActiveTtsEngine;
  voice: string;
  fallbackReason?: string;
}

/** 结构化 TTS 错误类，便于后端路由返回明确 errorCode 与提示。 */
export class TtsError extends Error {
  readonly code: TtsErrorCode;

  constructor(code: TtsErrorCode, message: string) {
    super(message);
    this.name = 'TtsError';
    this.code = code;
  }
}

export const EDGE_VOICES: TtsVoiceOption[] = [
  { id: 'en-US-AriaNeural', label: 'Aria（美音女声 · 自然亲切）', accent: 'en-US', gender: 'female', quality: 'neural', provider: 'edge' },
  { id: 'en-US-AvaMultilingualNeural', label: 'Ava（美音女声 · 多语自然推荐）', accent: 'en-US', gender: 'female', quality: 'neural', provider: 'edge' },
  { id: 'en-US-JennyNeural', label: 'Jenny（美音女声 · 清晰教学）', accent: 'en-US', gender: 'female', quality: 'neural', provider: 'edge' },
  { id: 'en-US-EmmaMultilingualNeural', label: 'Emma（美音女声 · 明亮轻快）', accent: 'en-US', gender: 'female', quality: 'neural', provider: 'edge' },
  { id: 'en-US-GuyNeural', label: 'Guy（美音男声 · 沉稳播报）', accent: 'en-US', gender: 'male', quality: 'neural', provider: 'edge' },
  { id: 'en-US-AndrewMultilingualNeural', label: 'Andrew（美音男声 · 多语温润）', accent: 'en-US', gender: 'male', quality: 'neural', provider: 'edge' },
  { id: 'en-GB-SoniaNeural', label: 'Sonia（英音女声 · 雅思推荐）', accent: 'en-GB', gender: 'female', quality: 'neural', provider: 'edge' },
  { id: 'en-GB-LibbyNeural', label: 'Libby（英音女声 · 清澈标准）', accent: 'en-GB', gender: 'female', quality: 'neural', provider: 'edge' },
  { id: 'en-GB-MaisieNeural', label: 'Maisie（英音女声 · 年轻柔和）', accent: 'en-GB', gender: 'female', quality: 'neural', provider: 'edge' },
  { id: 'en-GB-RyanNeural', label: 'Ryan（英音男声 · 雅思推荐）', accent: 'en-GB', gender: 'male', quality: 'neural', provider: 'edge' },
];

export const CLOUD_TTS_VOICES: TtsVoiceOption[] = [
  { id: 'alloy', label: 'Alloy（均衡自然）', accent: 'en', quality: 'neural', provider: 'cloud_openai' },
  { id: 'nova', label: 'Nova（清亮女声）', accent: 'en', gender: 'female', quality: 'neural', provider: 'cloud_openai' },
  { id: 'shimmer', label: 'Shimmer（柔和女声）', accent: 'en', gender: 'female', quality: 'neural', provider: 'cloud_openai' },
  { id: 'onyx', label: 'Onyx（低沉男声）', accent: 'en', gender: 'male', quality: 'neural', provider: 'cloud_openai' },
  { id: 'echo', label: 'Echo（男声）', accent: 'en', gender: 'male', quality: 'neural', provider: 'cloud_openai' },
  { id: 'fable', label: 'Fable（英式叙事）', accent: 'en-GB', quality: 'neural', provider: 'cloud_openai' },
];

export const GEMINI_TTS_VOICES: TtsVoiceOption[] = [
  { id: 'Kore', label: 'Kore（清晰自然女声 · 推荐）', accent: 'en', gender: 'female', quality: 'neural', provider: 'cloud_gemini' },
  { id: 'Puck', label: 'Puck（轻快自然男声）', accent: 'en', gender: 'male', quality: 'neural', provider: 'cloud_gemini' },
  { id: 'Aoede', label: 'Aoede（柔和知性女声）', accent: 'en', gender: 'female', quality: 'neural', provider: 'cloud_gemini' },
  { id: 'Fenrir', label: 'Fenrir（沉稳厚重男声）', accent: 'en', gender: 'male', quality: 'neural', provider: 'cloud_gemini' },
  { id: 'Charon', label: 'Charon（低沉播报男声）', accent: 'en', gender: 'male', quality: 'neural', provider: 'cloud_gemini' },
];

const MAX_TTS_CHARS = 1500;
const TTS_FORMAT_VERSION = 'v2:96k';
const GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
const EDGE_MAX_CONCURRENCY = 2;
const EDGE_CONNECTION_TIMEOUT_MS = 6000;
const EDGE_SYNTHESIS_TIMEOUT_MS = 8000;
const EDGE_STREAM_HARD_TIMEOUT_MS = 10000;
const EDGE_POOL_IDLE_TTL_MS = 30_000;
const EDGE_STAGGER_DELAY_MS = 1200;
const EDGE_ROUTE_PREF_TTL_MS = 5 * 60_000;
const EDGE_CIRCUIT_FAILURE_THRESHOLD = 2;
const EDGE_CIRCUIT_COOLDOWN_MS = 180_000;
const CLOUD_HTTPS_HANDSHAKE_TIMEOUT_MS = 6000;
const CLOUD_TTS_TIMEOUT_MS = 14000;
const MAX_CACHE_BYTES = 200 * 1024 * 1024;
const MAX_CACHE_FILES = 2000;
const CACHE_PRUNE_INTERVAL_MS = 60_000;
const MAC_VOICES_CACHE_TTL_MS = 10 * 60_000;
const MAC_DAEMON_IDLE_TTL_MS = 180_000;

const BLOCKED_OPENAI_TTS_HOSTS = [
  'api.deepseek.com',
  'dashscope.aliyuncs.com',
  'api.moonshot.cn',
  'api.zhipuai.cn',
  'open.bigmodel.cn',
  'api.anthropic.com',
  'api.groq.com',
  'api.mistral.ai',
  'api.x.ai',
  'api.together.xyz',
  'openrouter.ai',
  'api.perplexity.ai',
  'api.siliconflow.cn',
  'generativelanguage.googleapis.com',
  'ark.cn-beijing.volces.com',
];

type EdgeRouteMode = 'direct' | 'proxy';

interface EdgePooledSession {
  tts: MsEdgeTTS;
  voice: string;
  route: EdgeRouteMode;
  proxyKey: string;
  idleTimer: ReturnType<typeof setTimeout> | null;
  detachWsListeners?: () => void;
}

interface InFlightSynthesisEntry {
  promise: Promise<SynthesisResult>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

const inFlightRequests = new Map<string, InFlightSynthesisEntry>();
let activeEdgeCount = 0;
const edgeWaitQueue: Array<() => void> = [];
const idleEdgeSessions: EdgePooledSession[] = [];
let preferredEdgeRoute: { route: EdgeRouteMode; proxyKey: string; expiresAt: number } | null = null;
let cloudProxyAgentCache: { cacheKey: string; agent: https.Agent } | null = null;
let lastCachePruneAt = 0;
let macVoicesCache: { expiresAt: number; voices: TtsVoiceOption[] } | null = null;
let macVoicesInFlight: Promise<TtsVoiceOption[]> | null = null;
let edgeConsecutiveFailures = 0;
let edgeCircuitOpenUntil = 0;
let edgeLastFailureMessage = '';

/** 构造标准 AbortError，用于在客户端取消请求时及时释放后端队列与底层连接。 */
function createAbortError(message = '语音合成请求已取消'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/** 判断给定异常是否为主动中止（AbortError）。 */
export function isTtsAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: string }).name === 'AbortError';
}

/** 若外部取消信号已触发，立即抛出 AbortError 阻止继续执行。 */
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

/** 将共享异步任务与单个调用方的取消信号竞速，仅中止当前等待者而不破坏原 Promise。 */
function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    /** 收到当前调用方取消信号时立即拒绝等待 Promise。 */
    const onAbort = () => {
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/** 为代理配置生成包含凭据哈希的唯一缓存键（严禁包含明文密码）。 */
function buildProxyCacheKey(proxy: ResolvedProxyConfig | null): string {
  if (!proxy) return '';
  const credHash =
    proxy.username !== undefined
      ? crypto
          .createHash('sha256')
          .update(`${proxy.username}\u0000${proxy.password ?? ''}`, 'utf8')
          .digest('hex')
          .slice(0, 16)
      : 'noauth';
  return `${proxy.protocol}://${proxy.host}:${proxy.port}#${credHash}`;
}

/** 检查 Edge 池化会话的底层 WebSocket 是否依然处于 OPEN 存活状态。 */
function isEdgeSessionAlive(entry: EdgePooledSession): boolean {
  const ws = (entry.tts as unknown as { _ws?: { readyState?: number } })._ws;
  return Boolean(ws && ws.readyState === 1);
}

/** 销毁并清空云端 HTTPS 长连接代理缓存池（代理变更、关闭或诊断重置时调用）。 */
export function resetCloudProxyAgentCache(): void {
  if (!cloudProxyAgentCache) return;
  const old = cloudProxyAgentCache;
  cloudProxyAgentCache = null;
  try {
    old.agent.destroy();
  } catch {
    // ignore destroy errors
  }
}

/** 安全关闭单个 Edge 长连接会话并清理空闲回收定时器与底层监听。 */
function closeEdgeSession(entry: EdgePooledSession): void {
  if (entry.detachWsListeners) {
    entry.detachWsListeners();
    entry.detachWsListeners = undefined;
  }
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  try {
    entry.tts.close();
  } catch {
    // ignore close errors
  }
}

/** 清理全部 Edge 复用长连接池与路由优选记忆（网络切换、重试或测试隔离时调用）。 */
export function resetEdgeConnectionPool(): void {
  while (idleEdgeSessions.length > 0) {
    const entry = idleEdgeSessions.pop();
    if (entry) closeEdgeSession(entry);
  }
  preferredEdgeRoute = null;
}

/** 判断服务端 Edge 熔断器当前是否处于冷却开启状态。 */
export function isEdgeCircuitOpen(): boolean {
  if (edgeCircuitOpenUntil <= 0) return false;
  if (Date.now() >= edgeCircuitOpenUntil) {
    edgeCircuitOpenUntil = 0;
    return false;
  }
  return true;
}

/** 重置服务端 Edge 熔断器状态（用户点击重试高清语音、体检或合成成功时调用）。 */
export function resetEdgeCircuit(): void {
  edgeConsecutiveFailures = 0;
  edgeCircuitOpenUntil = 0;
  edgeLastFailureMessage = '';
}

/** 获取当前服务端 Edge 熔断器状态快照（供诊断与单元测试断言）。 */
export function getEdgeCircuitStatus(): {
  open: boolean;
  consecutiveFailures: number;
  remainingCooldownMs: number;
  lastError: string;
} {
  const open = isEdgeCircuitOpen();
  return {
    open,
    consecutiveFailures: edgeConsecutiveFailures,
    remainingCooldownMs: open ? Math.max(0, edgeCircuitOpenUntil - Date.now()) : 0,
    lastError: edgeLastFailureMessage,
  };
}

/** 记录一次 Edge 失败并在达到阈值后开启 180 秒熔断冷却，避免后续每句重复等待超时。 */
export function recordEdgeCircuitFailure(message: string): void {
  edgeConsecutiveFailures += 1;
  edgeLastFailureMessage = message;
  if (edgeConsecutiveFailures >= EDGE_CIRCUIT_FAILURE_THRESHOLD) {
    edgeCircuitOpenUntil = Date.now() + EDGE_CIRCUIT_COOLDOWN_MS;
  }
}

/** 返回服务端语音磁盘缓存目录路径。 */
function getCacheDir(): string {
  return path.join(getDataDir(), 'tts-cache');
}

/** 并行或错峰竞速多条连接路由，先成功者立即胜出并主动中止/销毁较慢路由，支持外部取消信号。 */
export function raceConnectAttempts<T>(
  attempts: Array<{
    label: string;
    delayMs?: number;
    connect: (signal: AbortSignal) => Promise<T>;
    dispose?: (resource: T) => void;
  }>,
  parentSignal?: AbortSignal
): Promise<{ label: string; value: T }> {
  if (attempts.length === 0) {
    return Promise.reject(new Error('无可用连接候选路由'));
  }
  if (parentSignal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let remaining = attempts.length;
    const errors: string[] = [];
    const controllers = attempts.map(() => new AbortController());
    const started = attempts.map(() => false);
    const delayTimers: Array<ReturnType<typeof setTimeout> | null> = attempts.map(() => null);

    /** 清理全部延迟启动定时器并解绑外部取消信号。 */
    const cleanup = () => {
      for (let i = 0; i < delayTimers.length; i += 1) {
        if (delayTimers[i]) {
          clearTimeout(delayTimers[i]!);
          delayTimers[i] = null;
        }
      }
      parentSignal?.removeEventListener('abort', onParentAbort);
    };

    /** 当外部请求取消时立即中止全部竞速分支并拒绝。 */
    const onParentAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      controllers.forEach((ctrl) => ctrl.abort());
      reject(createAbortError());
    };
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });

    /** 启动指定索引的候选连接分支（确保每个分支最多启动一次）。 */
    const launchAttempt = (idx: number) => {
      if (settled || started[idx]) return;
      started[idx] = true;
      if (delayTimers[idx]) {
        clearTimeout(delayTimers[idx]!);
        delayTimers[idx] = null;
      }
      const item = attempts[idx];
      Promise.resolve()
        .then(() => item.connect(controllers[idx].signal))
        .then(
          (value) => {
            if (settled) {
              try {
                item.dispose?.(value);
              } catch {
                // ignore dispose errors
              }
              return;
            }
            settled = true;
            cleanup();
            controllers.forEach((ctrl, otherIdx) => {
              if (otherIdx !== idx) ctrl.abort();
            });
            resolve({ label: item.label, value });
          },
          (err) => {
            const msg = err instanceof Error ? err.message : String(err);
            errors.push(`${item.label}: ${msg}`);
            remaining -= 1;
            if (settled) return;
            if (remaining === 0) {
              settled = true;
              cleanup();
              reject(new Error(errors.join('；')));
              return;
            }
            // 若当前已启动的候选全部失败且仍有延迟等待的备用分支，立即提前唤醒备用分支不等延迟
            const nextDelayedIdx = started.findIndex((isStarted) => !isStarted);
            if (nextDelayedIdx !== -1) {
              const allStartedFailed =
                started.filter(Boolean).length === errors.length;
              if (allStartedFailed) {
                launchAttempt(nextDelayedIdx);
              }
            }
          }
        );
    };

    attempts.forEach((item, idx) => {
      const delay = item.delayMs && item.delayMs > 0 ? item.delayMs : 0;
      if (delay > 0) {
        delayTimers[idx] = setTimeout(() => {
          launchAttempt(idx);
        }, delay);
        delayTimers[idx]?.unref?.();
      } else {
        launchAttempt(idx);
      }
    });
  });
}

/** 剥离 XML 非法控制字符与零宽字符，并全量转义 Edge SSML 所需 XML 实体。 */
export function sanitizeAndEscapeForEdgeSsml(raw: string): string {
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 提取 URL 的协议+主机+端口 Origin 标识（仅接受 http/https）。 */
function extractHttpOrigin(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed.origin.toLowerCase()
      : '';
  } catch {
    return '';
  }
}

/** 校验并规范化用户填写的 HTTP/HTTPS 自定义地址，阻断 javascript/file 等危险协议。 */
function validateHttpUrlOrThrow(rawUrl: string, label: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TtsError('CLOUD_INVALID_URL', `${label} 格式无效，请输入完整的 http:// 或 https:// 地址。`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TtsError('CLOUD_INVALID_URL', `${label} 仅支持 http:// 或 https:// 协议。`);
  }
  return trimmed.replace(/\/+$/, '');
}

/** 判断某 OpenAI 兼容 LLM 端点是否支持安全复用为 /audio/speech TTS 通道。 */
export function canReuseOpenAILlmForTts(baseUrl: string): boolean {
  const trimmed = baseUrl.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

  const host = parsed.hostname.toLowerCase();
  // 本机 Ollama / LM Studio 默认是纯文本推理服务，禁止自动复用为 /audio/speech
  if (isLocalOpenAIEndpoint(trimmed) || host.includes('ollama') || host.includes('lmstudio')) {
    return false;
  }
  if (parsed.port === '11434' || parsed.port === '1234') {
    return false;
  }

  for (const blocked of BLOCKED_OPENAI_TTS_HOSTS) {
    if (host === blocked || host.endsWith(`.${blocked}`)) {
      return false;
    }
  }
  // 阿里通义/百炼等常见纯文本后缀统一阻断
  if (host.endsWith('.deepseek.com') || host.endsWith('.aliyuncs.com')) {
    return false;
  }
  return true;
}

/** 安全合并数据库已保存设置与请求体覆盖参数，执行 URL 校验与 Origin 级密钥隔离。 */
export function resolveSafeTtsSettings(
  saved: AppSettings,
  incoming?: Partial<AppSettings>
): AppSettings {
  if (!incoming || typeof incoming !== 'object') {
    return { ...saved };
  }
  const merged: AppSettings = { ...saved, ...incoming };

  if (incoming.cloudTtsBaseUrl !== undefined && incoming.cloudTtsBaseUrl.trim()) {
    merged.cloudTtsBaseUrl = validateHttpUrlOrThrow(incoming.cloudTtsBaseUrl, 'Cloud TTS Base URL');
  }

  // 检查 cloudTtsBaseUrl 跨 Origin 变更时的密钥隔离
  const savedTtsOrigin = extractHttpOrigin(saved.cloudTtsBaseUrl);
  const nextTtsOrigin = extractHttpOrigin(merged.cloudTtsBaseUrl);
  const savedTtsKey = saved.cloudTtsApiKey.trim();
  const ttsOriginChanged = Boolean(
    incoming.cloudTtsBaseUrl !== undefined &&
      savedTtsOrigin &&
      savedTtsOrigin !== nextTtsOrigin
  );
  if (ttsOriginChanged) {
    if (incoming.cloudTtsApiKey === undefined) {
      merged.cloudTtsApiKey = '';
    } else if (incoming.cloudTtsApiKey.trim() && savedTtsKey && incoming.cloudTtsApiKey.trim() === savedTtsKey) {
      throw new TtsError(
        'CLOUD_KEY_ORIGIN_MISMATCH',
        '检测到 Cloud TTS 地址已更换，为防止旧服务商 API Key 外发，请先清空并填写新服务商的 API Key。'
      );
    }
  }

  // 检查 openaiBaseUrl 跨 Origin 变更时的密钥隔离
  const savedOpenAiOrigin = extractHttpOrigin(saved.openaiBaseUrl);
  const nextOpenAiOrigin = extractHttpOrigin(merged.openaiBaseUrl);
  const savedOpenAiKey = saved.openaiApiKey.trim();
  const openAiOriginChanged = Boolean(
    incoming.openaiBaseUrl !== undefined &&
      savedOpenAiOrigin &&
      savedOpenAiOrigin !== nextOpenAiOrigin
  );
  if (openAiOriginChanged) {
    if (incoming.openaiApiKey === undefined) {
      merged.openaiApiKey = '';
    } else if (
      incoming.openaiApiKey.trim() &&
      savedOpenAiKey &&
      incoming.openaiApiKey.trim() === savedOpenAiKey
    ) {
      throw new TtsError(
        'CLOUD_KEY_ORIGIN_MISMATCH',
        '检测到 OpenAI 兼容服务地址已更换，为防止旧服务商 API Key 外发，请重新填写对应 Key。'
      );
    }
  }

  return merged;
}

/** 解析当前 OpenAI 兼容 TTS 实际生效的端点、模型、主播与密钥，严格遵守 Origin 隔离与纯文本端点阻断。 */
export function resolveEffectiveCloudOpenAiConfig(
  settings: AppSettings,
  voiceOverride?: string
): { endpoint: string; apiKey: string; model: string; voice: string } {
  const customBaseRaw = settings.cloudTtsBaseUrl.trim();
  const customKey = settings.cloudTtsApiKey.trim();
  const openAiBaseRaw = settings.openaiBaseUrl.trim();
  const openAiKey = settings.openaiApiKey.trim();
  const model = settings.cloudTtsModel.trim() || 'tts-1';
  const voice = voiceOverride?.trim() || settings.cloudTtsVoice.trim() || 'alloy';

  let baseUrl = '';
  let apiKey = '';

  if (customBaseRaw) {
    baseUrl = validateHttpUrlOrThrow(customBaseRaw, 'Cloud TTS Base URL');
    const customOrigin = extractHttpOrigin(baseUrl);
    const openAiOrigin = extractHttpOrigin(openAiBaseRaw);
    if (customKey) {
      apiKey = customKey;
    } else if (isLocalOpenAIEndpoint(baseUrl)) {
      apiKey = 'local-tts';
    } else if (
      openAiKey &&
      customOrigin &&
      openAiOrigin &&
      customOrigin === openAiOrigin &&
      canReuseOpenAILlmForTts(openAiBaseRaw)
    ) {
      apiKey = openAiKey;
    } else {
      throw new TtsError(
        'CLOUD_NOT_CONFIGURED',
        '已填写自定义 Cloud TTS 地址，请同时填写对应的 Cloud TTS API Key（跨域名不会复用 LLM Key）。'
      );
    }
  } else if (customKey) {
    // 用户单独填了 Cloud TTS Key 但未填 Base URL 时，默认走 OpenAI 官方而非下方可能为 DeepSeek 的 openaiBaseUrl
    baseUrl = 'https://api.openai.com/v1';
    apiKey = customKey;
  } else {
    // 均留空时仅在 OpenAI LLM 端点明确支持 TTS 且非纯文本厂商时才允许复用
    if (!openAiBaseRaw) {
      throw new TtsError(
        'CLOUD_NOT_CONFIGURED',
        '尚未配置云端 OpenAI 兼容 TTS 的 API Key 与地址。'
      );
    }
    if (!canReuseOpenAILlmForTts(openAiBaseRaw)) {
      throw new TtsError(
        'CLOUD_UNSUPPORTED_ENDPOINT',
        `当前 LLM 端点（${extractHttpOrigin(openAiBaseRaw) || openAiBaseRaw}）不支持 /audio/speech 语音合成，请在设置中填写独立的 Cloud TTS 地址与 API Key，或切换为 Gemini 原生 TTS。`
      );
    }
    if (!openAiKey) {
      throw new TtsError(
        'CLOUD_NOT_CONFIGURED',
        '请先在设置中填写 Cloud TTS API Key（或 OpenAI 官方 API Key）。'
      );
    }
    baseUrl = validateHttpUrlOrThrow(openAiBaseRaw, 'OpenAI Base URL');
    apiKey = openAiKey;
  }

  const endpoint = baseUrl.endsWith('/audio/speech') ? baseUrl : `${baseUrl}/audio/speech`;
  return { endpoint, apiKey, model, voice };
}

/** 校验 MP3 缓冲头部魔数（ID3 标签或 MPEG 帧同步头）。 */
export function isValidMp3Buffer(buf: Buffer): boolean {
  if (buf.length < 100) return false;
  const isId3 = buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33;
  const isMpegSync = buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
  return isId3 || isMpegSync;
}

/** 校验 WAV 缓冲头部魔数（RIFF....WAVE）。 */
export function isValidWavBuffer(buf: Buffer): boolean {
  if (buf.length < 44) return false;
  return (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  );
}

/** 根据 mimeType 校验缓存音频二进制完整性。 */
function isValidAudioBuffer(buf: Buffer, mimeType: 'audio/mpeg' | 'audio/wav'): boolean {
  return mimeType === 'audio/wav' ? isValidWavBuffer(buf) : isValidMp3Buffer(buf);
}

/** 从音频 MIME 字符串解析 PCM 采样率（如 audio/L16;rate=24000 → 24000）。 */
export function parsePcmSampleRate(mimeType: string, fallback = 24000): number {
  const match = mimeType.match(/rate=(\d+)/i);
  if (!match) return fallback;
  const rate = Number(match[1]);
  return Number.isInteger(rate) && rate >= 8000 && rate <= 96000 ? rate : fallback;
}

/** 将裸 16-bit PCM 音频封装为标准 44 字节 RIFF/WAVE 文件缓冲。 */
export function wrapPcm16ToWav(
  pcm: Buffer,
  sampleRate = 24000,
  numChannels = 1,
  bitsPerSample = 16
): Buffer {
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** 通过临时文件 + fs.rename 原子写入 TTS 音频缓存文件，防止并发读到半截损坏音频。 */
export async function writeAudioCacheAtomic(
  cacheFile: string,
  buffer: Buffer,
  mimeType: 'audio/mpeg' | 'audio/wav'
): Promise<boolean> {
  if (!isValidAudioBuffer(buffer, mimeType)) {
    return false;
  }
  const cacheDir = path.dirname(cacheFile);
  await fs.mkdir(cacheDir, { recursive: true });
  const tmpFile = `${cacheFile}.tmp.${process.pid}.${crypto.randomUUID()}`;
  try {
    await fs.writeFile(tmpFile, buffer);
    await fs.rename(tmpFile, cacheFile);
    void pruneTtsCacheIfNeeded(cacheDir).catch(() => {});
    return true;
  } catch {
    await fs.unlink(tmpFile).catch(() => {});
    return false;
  }
}

/** 轻量清理超过 200MB 或 2000 个文件的磁盘缓存（按修改时间从旧到新淘汰）。 */
async function pruneTtsCacheIfNeeded(cacheDir: string): Promise<void> {
  const now = Date.now();
  if (now - lastCachePruneAt < CACHE_PRUNE_INTERVAL_MS) return;
  lastCachePruneAt = now;

  let entries: string[];
  try {
    entries = await fs.readdir(cacheDir);
  } catch {
    return;
  }
  const audioFiles = entries.filter((name) => name.endsWith('.mp3') || name.endsWith('.wav'));
  if (audioFiles.length === 0) return;

  const stats: Array<{ filePath: string; size: number; mtimeMs: number }> = [];
  let totalBytes = 0;
  for (const name of audioFiles) {
    const filePath = path.join(cacheDir, name);
    try {
      const st = await fs.stat(filePath);
      if (!st.isFile()) continue;
      stats.push({ filePath, size: st.size, mtimeMs: st.mtimeMs });
      totalBytes += st.size;
    } catch {
      // ignore disappeared file
    }
  }

  if (totalBytes <= MAX_CACHE_BYTES && stats.length <= MAX_CACHE_FILES) {
    return;
  }

  stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const targetBytes = Math.floor(MAX_CACHE_BYTES * 0.8);
  const targetFiles = Math.floor(MAX_CACHE_FILES * 0.8);
  let remainingFiles = stats.length;
  for (const item of stats) {
    if (totalBytes <= targetBytes && remainingFiles <= targetFiles) break;
    await fs.unlink(item.filePath).catch(() => {});
    totalBytes -= item.size;
    remainingFiles -= 1;
  }
}

/** 统计当前 tts-cache 目录文件数与总字节数。 */
async function getCacheStats(): Promise<{ fileCount: number; totalBytes: number }> {
  const cacheDir = getCacheDir();
  try {
    const entries = await fs.readdir(cacheDir);
    let fileCount = 0;
    let totalBytes = 0;
    for (const name of entries) {
      if (!name.endsWith('.mp3') && !name.endsWith('.wav')) continue;
      try {
        const st = await fs.stat(path.join(cacheDir, name));
        if (st.isFile()) {
          fileCount += 1;
          totalBytes += st.size;
        }
      } catch {
        // ignore
      }
    }
    return { fileCount, totalBytes };
  } catch {
    return { fileCount: 0, totalBytes: 0 };
  }
}

/** 通过并发信号量限制 Edge TTS 同时连接数（默认上限 2），支持在排队期间响应 AbortSignal 立即出队。 */
async function withEdgeConcurrencyLimit<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  throwIfAborted(signal);
  if (activeEdgeCount >= EDGE_MAX_CONCURRENCY) {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      /** 轮到当前任务执行时移除取消监听并放行。 */
      const onGrant = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      /** 排队期间若客户端取消，立即从等待队列移除并拒绝，避免占用后续槽位。 */
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = edgeWaitQueue.indexOf(onGrant);
        if (idx !== -1) {
          edgeWaitQueue.splice(idx, 1);
        }
        reject(createAbortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      edgeWaitQueue.push(onGrant);
    });
    throwIfAborted(signal);
  }
  activeEdgeCount += 1;
  try {
    return await fn();
  } finally {
    activeEdgeCount -= 1;
    const next = edgeWaitQueue.shift();
    if (next) next();
  }
}

/** 从空闲连接池借出匹配音色与路由的存活 Edge 长连接，并自动淘汰已断开或代理已变更的会话。 */
function checkoutEdgeSession(
  voice: string,
  proxyKey: string,
  route?: EdgeRouteMode
): EdgePooledSession | null {
  // 先剔除代理配置已变更或底层 WebSocket 已非 OPEN 的失效会话，防止借出死连接触发内部 3 次重连
  for (let i = idleEdgeSessions.length - 1; i >= 0; i -= 1) {
    const item = idleEdgeSessions[i];
    if ((item.route === 'proxy' && item.proxyKey !== proxyKey) || !isEdgeSessionAlive(item)) {
      idleEdgeSessions.splice(i, 1);
      closeEdgeSession(item);
    }
  }
  for (let i = idleEdgeSessions.length - 1; i >= 0; i -= 1) {
    const item = idleEdgeSessions[i];
    if (item.voice !== voice) continue;
    if (route && item.route !== route) continue;
    if (item.route === 'proxy' && item.proxyKey !== proxyKey) continue;
    idleEdgeSessions.splice(i, 1);
    if (item.detachWsListeners) {
      item.detachWsListeners();
      item.detachWsListeners = undefined;
    }
    if (item.idleTimer) {
      clearTimeout(item.idleTimer);
      item.idleTimer = null;
    }
    return item;
  }
  return null;
}

/** 将存活的 Edge 长连接归还至连接池，挂载对端断链自动清理与空闲定时回收（不阻塞进程退出）。 */
function checkinEdgeSession(entry: EdgePooledSession): void {
  if (!isEdgeSessionAlive(entry)) {
    closeEdgeSession(entry);
    return;
  }
  if (entry.detachWsListeners) {
    entry.detachWsListeners();
    entry.detachWsListeners = undefined;
  }
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
  }
  while (idleEdgeSessions.length >= EDGE_MAX_CONCURRENCY) {
    const oldest = idleEdgeSessions.shift();
    if (oldest) closeEdgeSession(oldest);
  }

  /** 当池中空闲连接被对端关闭或出错时立即摘除，避免下次误借死连接。 */
  const evictIfIdle = () => {
    const idx = idleEdgeSessions.indexOf(entry);
    if (idx !== -1) {
      idleEdgeSessions.splice(idx, 1);
      closeEdgeSession(entry);
    }
  };
  const ws = (
    entry.tts as unknown as {
      _ws?: {
        once?: (ev: string, fn: () => void) => void;
        off?: (ev: string, fn: () => void) => void;
        removeListener?: (ev: string, fn: () => void) => void;
      };
    }
  )._ws;
  if (ws && typeof ws.once === 'function') {
    ws.once('close', evictIfIdle);
    ws.once('error', evictIfIdle);
    entry.detachWsListeners = () => {
      if (typeof ws.off === 'function') {
        ws.off('close', evictIfIdle);
        ws.off('error', evictIfIdle);
      } else if (typeof ws.removeListener === 'function') {
        ws.removeListener('close', evictIfIdle);
        ws.removeListener('error', evictIfIdle);
      }
    };
  }

  entry.idleTimer = setTimeout(() => {
    evictIfIdle();
  }, EDGE_POOL_IDLE_TTL_MS);
  entry.idleTimer.unref?.();
  idleEdgeSessions.push(entry);
}

/** 为单次 Edge 代理建连创建独立可销毁的代理 Agent，便于竞速败北时 0ms 中断在途握手。 */
function createDisposableEdgeProxyAgent(proxy: ResolvedProxyConfig): https.Agent {
  const opts = { keepAlive: false, timeoutMs: EDGE_CONNECTION_TIMEOUT_MS };
  return proxy.protocol === 'socks5'
    ? new Socks5HttpsAgent(proxy, opts)
    : new HttpConnectHttpsAgent(proxy, opts);
}

/** 建立单个指定路由的 Edge WebSocket 会话并完成 96kbps 元数据握手，支持竞速败北或取消时立即中断底层代理握手。 */
async function connectEdgeSession(
  voice: string,
  route: EdgeRouteMode,
  proxyKey: string,
  proxyConfig: ResolvedProxyConfig | null,
  signal?: AbortSignal
): Promise<EdgePooledSession> {
  if (signal?.aborted) {
    throw createAbortError('连接竞速已被更快的路由取代或请求已取消');
  }
  const attemptAgent =
    route === 'proxy' && proxyConfig ? createDisposableEdgeProxyAgent(proxyConfig) : undefined;
  const tts = new MsEdgeTTS({
    agent: attemptAgent,
    connectionTimeoutMs: EDGE_CONNECTION_TIMEOUT_MS,
    synthesisTimeoutMs: EDGE_SYNTHESIS_TIMEOUT_MS,
  });
  /** 竞速败北或外部取消时同时销毁底层代理 Agent 与 WebSocket，确保在途 CONNECT/TLS 握手即时释放。 */
  const onAbort = () => {
    try {
      attemptAgent?.destroy();
    } catch {
      // ignore destroy errors
    }
    try {
      tts.close();
    } catch {
      // ignore close errors
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
    if (signal?.aborted) {
      onAbort();
      throw createAbortError('连接竞速已被更快的路由取代或请求已取消');
    }
    return {
      tts,
      voice,
      route,
      proxyKey: route === 'proxy' ? proxyKey : '',
      idleTimer: null,
    };
  } catch (err) {
    onAbort();
    throw err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/** 在已建立的 Edge 长连接会话上流式发送 SSML 并校验完整 MP3 音频缓冲，支持外部 AbortSignal 及时中止。 */
async function synthesizeOnEdgeSession(
  session: EdgePooledSession,
  escapedText: string,
  signal?: AbortSignal
): Promise<Buffer> {
  throwIfAborted(signal);
  const { audioStream } = session.tts.toStream(escapedText);
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    /** 幂等清理超时器与取消监听。 */
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    /** 外部取消时立即销毁音频流并退出等待。 */
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const abortErr = createAbortError();
      audioStream.destroy(abortErr);
      reject(abortErr);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      audioStream.destroy(new TtsError('EDGE_TIMEOUT', 'Edge-TTS 合成超时'));
    }, EDGE_STREAM_HARD_TIMEOUT_MS);

    audioStream.on('data', (chunk: Buffer | Uint8Array) => {
      chunks.push(Buffer.from(chunk));
    });
    audioStream.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    });
    audioStream.on('error', (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
  });

  const buf = Buffer.concat(chunks);
  if (!isValidMp3Buffer(buf)) {
    throw new TtsError('EDGE_BAD_AUDIO', 'Edge-TTS 返回空音频或损坏的 MP3 数据');
  }
  return buf;
}

/** 获取或竞速建立最快的可用 Edge 长连接会话（支持活体池复用、无记忆双路并发与有记忆错峰竞速 Happy Eyeballs）。 */
async function acquireEdgeSession(
  voice: string,
  proxyConfig: ResolvedProxyConfig | null,
  proxyKey: string,
  excludeRoute?: EdgeRouteMode,
  skipPool = false,
  signal?: AbortSignal
): Promise<{ session: EdgePooledSession; reused: boolean }> {
  throwIfAborted(signal);
  const now = Date.now();
  const hasProxy = Boolean(proxyConfig && proxyKey);
  const proxyLabel = proxyConfig ? `代理 ${proxyConfig.rawMaskedUrl}` : '代理';
  const rememberedRoute =
    hasProxy &&
    preferredEdgeRoute &&
    preferredEdgeRoute.proxyKey === proxyKey &&
    preferredEdgeRoute.expiresAt > now &&
    preferredEdgeRoute.route !== excludeRoute
      ? preferredEdgeRoute.route
      : null;

  // 1) 无系统代理时直接复用或建立直连会话
  if (!hasProxy) {
    if (!skipPool) {
      const pooled = checkoutEdgeSession(voice, '', 'direct');
      if (pooled) return { session: pooled, reused: true };
    }
    const created = await connectEdgeSession(voice, 'direct', '', null, signal);
    return { session: created, reused: false };
  }

  // 2) 有系统代理时优先复用连接池内仍处于 OPEN 状态的活长连接（零握手，通常 500~900ms 返回音频）
  if (!skipPool) {
    const pooled = rememberedRoute
      ? checkoutEdgeSession(voice, proxyKey, rememberedRoute)
      : !excludeRoute
        ? checkoutEdgeSession(voice, proxyKey)
        : null;
    if (pooled) return { session: pooled, reused: true };
  }

  // 3) 若明确排除了某一失败路由，仅连剩余路由
  if (excludeRoute === 'proxy') {
    const created = await connectEdgeSession(voice, 'direct', '', null, signal);
    preferredEdgeRoute = { route: 'direct', proxyKey, expiresAt: Date.now() + EDGE_ROUTE_PREF_TTL_MS };
    return { session: created, reused: false };
  }
  if (excludeRoute === 'direct') {
    const created = await connectEdgeSession(voice, 'proxy', proxyKey, proxyConfig, signal);
    preferredEdgeRoute = { route: 'proxy', proxyKey, expiresAt: Date.now() + EDGE_ROUTE_PREF_TTL_MS };
    return { session: created, reused: false };
  }

  // 4) 有系统代理且需要新建连接：
  //    - 已有记忆路由时采用 Happy Eyeballs 错峰竞速（先发首选路由，若 1.2s 内未握手或提前失败则自动并发拉起备用路由）
  //    - 无记忆路由时直接 0ms 双路同步竞速，胜出者立刻启用并销毁慢路代理握手
  const directAttempt = {
    label: '直连',
    delayMs: rememberedRoute === 'proxy' ? EDGE_STAGGER_DELAY_MS : 0,
    connect: (attemptSignal: AbortSignal) =>
      connectEdgeSession(voice, 'direct', '', null, attemptSignal),
    dispose: closeEdgeSession,
  };
  const proxyAttempt = {
    label: proxyLabel,
    delayMs: rememberedRoute === 'direct' ? EDGE_STAGGER_DELAY_MS : 0,
    connect: (attemptSignal: AbortSignal) =>
      connectEdgeSession(voice, 'proxy', proxyKey, proxyConfig, attemptSignal),
    dispose: closeEdgeSession,
  };
  const orderedAttempts =
    rememberedRoute === 'proxy' ? [proxyAttempt, directAttempt] : [directAttempt, proxyAttempt];

  const winner = await raceConnectAttempts<EdgePooledSession>(orderedAttempts, signal);
  preferredEdgeRoute = {
    route: winner.value.route,
    proxyKey,
    expiresAt: Date.now() + EDGE_ROUTE_PREF_TTL_MS,
  };
  return { session: winner.value, reused: false };
}

/** 调用免费的微软 Edge 神经语音服务（96kbps + 活体长连接复用 + 错峰双路竞速 + 断连切换与取消释放）。 */
async function synthesizeWithEdge(
  rawText: string,
  voice: string,
  signal?: AbortSignal
): Promise<Buffer> {
  const escaped = sanitizeAndEscapeForEdgeSsml(rawText);
  if (!escaped) {
    throw new TtsError('EMPTY_TEXT', '待朗读文本为空');
  }

  return withEdgeConcurrencyLimit(async () => {
    throwIfAborted(signal);
    const proxyConfig = resolveEffectiveProxy('https://speech.platform.bing.com', process.env);
    const proxyKey = buildProxyCacheKey(proxyConfig);

    let lastError: unknown;
    let excludeRoute: EdgeRouteMode | undefined;

    // 最多两轮：第 1 轮优先复用活长连接或错峰竞速；若旧连接断连则清除路由记忆并在第 2 轮跳过旧池直接双路竞速
    for (let round = 0; round < 2; round += 1) {
      throwIfAborted(signal);
      let acquired: { session: EdgePooledSession; reused: boolean } | null = null;
      try {
        acquired = await acquireEdgeSession(
          voice,
          proxyConfig,
          proxyKey,
          excludeRoute,
          round > 0,
          signal
        );
        const buf = await synthesizeOnEdgeSession(acquired.session, escaped, signal);
        if (proxyConfig && proxyKey) {
          preferredEdgeRoute = {
            route: acquired.session.route,
            proxyKey,
            expiresAt: Date.now() + EDGE_ROUTE_PREF_TTL_MS,
          };
        }
        checkinEdgeSession(acquired.session);
        return buf;
      } catch (err) {
        if (acquired) {
          const failedRoute = acquired.session.route;
          const wasReused = acquired.reused;
          closeEdgeSession(acquired.session);
          if (isTtsAbortError(err) || signal?.aborted) {
            throw createAbortError();
          }
          lastError = err;
          if (wasReused) {
            // 复用连接失败时清除旧路由记忆，下一轮跳过旧池并走无偏见双路竞速，避免死磕故障路由
            preferredEdgeRoute = null;
            excludeRoute = undefined;
            continue;
          }
          if (proxyConfig && proxyKey && !excludeRoute) {
            preferredEdgeRoute = null;
            excludeRoute = failedRoute;
            continue;
          }
          break;
        }
        if (isTtsAbortError(err) || signal?.aborted) {
          throw createAbortError();
        }
        lastError = err;
        break;
      }
    }

    if (lastError instanceof TtsError) {
      throw lastError;
    }
    const rawMsg = lastError instanceof Error ? lastError.message : String(lastError);
    const isTimeout = /timeout|超时/i.test(rawMsg);
    const proxyTip = proxyConfig ? `（代理 ${proxyConfig.rawMaskedUrl}）` : '（未检测到系统代理）';
    throw new TtsError(
      isTimeout ? 'EDGE_TIMEOUT' : 'EDGE_NETWORK',
      `Edge 语音连接失败${proxyTip}：${rawMsg.slice(0, 140)}`
    );
  }, signal);
}

/** 为云端 HTTPS 请求获取可复用的长连接代理 Agent，代理地址、凭据变更或关闭时自动销毁旧池。 */
function getReusableCloudProxyAgent(endpoint: string): https.Agent | undefined {
  const proxy = resolveEffectiveProxy(endpoint, process.env);
  if (!proxy) {
    // 若并非因本地回环/NO_PROXY 绕过，说明系统代理已关闭，主动销毁旧长连接池释放套接字
    if (!shouldBypassProxy(endpoint, process.env.NO_PROXY ?? process.env.no_proxy ?? '')) {
      resetCloudProxyAgentCache();
    }
    return undefined;
  }

  const cacheKey = buildProxyCacheKey(proxy);
  if (cloudProxyAgentCache && cloudProxyAgentCache.cacheKey === cacheKey) {
    return cloudProxyAgentCache.agent;
  }
  resetCloudProxyAgentCache();
  const options = {
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: 4,
    timeoutMs: CLOUD_HTTPS_HANDSHAKE_TIMEOUT_MS,
  };
  const agent =
    proxy.protocol === 'socks5'
      ? new Socks5HttpsAgent(proxy, options)
      : new HttpConnectHttpsAgent(proxy, options);
  cloudProxyAgentCache = { cacheKey, agent };
  return agent;
}

/** 经指定代理 Agent 执行单次 HTTPS POST JSON 请求（带墙钟硬超时、取消中止与旧 keep-alive 连接识别）。 */
function sendHttpsPostViaAgentOnce(
  parsed: URL,
  headers: Record<string, string>,
  bodyJson: string,
  timeoutMs: number,
  agent: https.Agent,
  signal?: AbortSignal
): Promise<{ status: number; contentType: string; buffer: Buffer }> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let gotResponse = false;
    /** 清理墙钟硬超时器与外部取消监听。 */
    const cleanup = () => {
      clearTimeout(hardTimer);
      signal?.removeEventListener('abort', onAbort);
    };
    /** 幂等结束请求 Promise 并清理资源。 */
    const finishResolve = (val: { status: number; contentType: string; buffer: Buffer }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    /** 幂等拒绝请求 Promise 并附带是否可安全重试（复用旧连接在收到响应前断开）标记。 */
    const finishReject = (err: Error, retryableStaleSocket = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (retryableStaleSocket) {
        Object.assign(err, { retryableStaleSocket: true });
      }
      reject(err);
    };

    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': Buffer.byteLength(bodyJson, 'utf8'),
        },
        agent,
        timeout: timeoutMs,
      },
      (res) => {
        gotResponse = true;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | Uint8Array) => chunks.push(Buffer.from(chunk)));
        res.on('error', (err) => finishReject(err));
        res.on('end', () => {
          finishResolve({
            status: res.statusCode ?? 0,
            contentType: String(res.headers['content-type'] ?? ''),
            buffer: Buffer.concat(chunks),
          });
        });
      }
    );

    /** 收到外部取消信号时立即销毁在途 HTTPS 请求。 */
    const onAbort = () => {
      const abortErr = createAbortError();
      try {
        req.destroy(abortErr);
      } catch {
        // ignore
      }
      finishReject(abortErr);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const hardTimer = setTimeout(() => {
      const timeoutErr = new Error('云端 TTS 请求超时');
      try {
        req.destroy(timeoutErr);
      } catch {
        // ignore
      }
      finishReject(timeoutErr);
    }, timeoutMs);

    req.on('timeout', () => {
      const timeoutErr = new Error('云端 TTS 请求超时');
      req.destroy(timeoutErr);
      finishReject(timeoutErr);
    });
    req.on('error', (err) => {
      const isStaleKeepAlive = !gotResponse && Boolean(req.reusedSocket) && !isTtsAbortError(err);
      finishReject(err, isStaleKeepAlive);
    });
    req.write(bodyJson);
    req.end();
  });
}

/** 在 HTTPS 且存在系统代理时经零依赖代理 Agent 发送 POST JSON 请求（带硬超时、取消中止与旧连接自愈）。 */
async function postJsonWithOptionalProxy(
  endpoint: string,
  headers: Record<string, string>,
  bodyJson: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ status: number; contentType: string; buffer: Buffer }> {
  throwIfAborted(signal);
  const parsed = new URL(endpoint);
  const agent = parsed.protocol === 'https:' ? getReusableCloudProxyAgent(endpoint) : undefined;
  if (!agent) {
    const fetchSignal = signal
      ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
      : AbortSignal.timeout(timeoutMs);
    const resp = await fetch(endpoint, {
      method: 'POST',
      signal: fetchSignal,
      headers,
      body: bodyJson,
    });
    const arr = await resp.arrayBuffer();
    return {
      status: resp.status,
      contentType: resp.headers.get('content-type') || '',
      buffer: Buffer.from(arr),
    };
  }

  try {
    return await sendHttpsPostViaAgentOnce(parsed, headers, bodyJson, timeoutMs, agent, signal);
  } catch (err) {
    if (isTtsAbortError(err) || signal?.aborted) {
      throw createAbortError();
    }
    if ((err as { retryableStaleSocket?: boolean } | null)?.retryableStaleSocket) {
      return sendHttpsPostViaAgentOnce(parsed, headers, bodyJson, timeoutMs, agent, signal);
    }
    throw err;
  }
}

/** 调用 OpenAI 兼容的云端 TTS 接口合成高清英文 MP3 音频。 */
async function synthesizeWithCloudOpenAI(
  text: string,
  settings: AppSettings,
  voiceOverride?: string,
  signal?: AbortSignal
): Promise<{ buffer: Buffer; mimeType: 'audio/mpeg'; voice: string }> {
  const { endpoint, apiKey, model, voice } = resolveEffectiveCloudOpenAiConfig(
    settings,
    voiceOverride
  );

  let resp: { status: number; contentType: string; buffer: Buffer };
  try {
    resp = await postJsonWithOptionalProxy(
      endpoint,
      {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      JSON.stringify({
        model,
        voice,
        input: text,
        response_format: 'mp3',
      }),
      CLOUD_TTS_TIMEOUT_MS,
      signal
    );
  } catch (err) {
    if (isTtsAbortError(err) || signal?.aborted) {
      throw createAbortError();
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new TtsError('CLOUD_HTTP_ERROR', `云端 OpenAI TTS 请求异常：${msg.slice(0, 160)}`);
  }

  if (resp.status < 200 || resp.status >= 300) {
    const detail = resp.buffer.toString('utf8').slice(0, 180);
    throw new TtsError(
      'CLOUD_HTTP_ERROR',
      `云端 OpenAI TTS 接口失败（HTTP ${resp.status}）：${detail}`
    );
  }

  if (!isValidMp3Buffer(resp.buffer)) {
    throw new TtsError('CLOUD_BAD_AUDIO', '云端 OpenAI TTS 返回空音频或无效 MP3 数据');
  }
  return { buffer: resp.buffer, mimeType: 'audio/mpeg', voice };
}

/** 从 Gemini Interactions 或旧版 generateContent 响应中提取最后一条音频载荷。 */
function extractGeminiAudioPayload(parsed: {
  steps?: Array<{
    type?: string;
    content?: Array<{ type?: string; data?: string; mime_type?: string }>;
  }>;
  candidates?: Array<{
    content?: {
      parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }>;
    };
  }>;
}): { data: string; mimeType: string } | null {
  if (Array.isArray(parsed.steps)) {
    let matched: { data: string; mimeType: string } | null = null;
    for (const step of parsed.steps) {
      if (step?.type !== 'model_output' || !Array.isArray(step.content)) continue;
      for (const item of step.content) {
        if (item?.type === 'audio' && typeof item.data === 'string' && item.data.trim()) {
          matched = {
            data: item.data,
            mimeType: (item.mime_type || 'audio/wav').toLowerCase(),
          };
        }
      }
    }
    if (matched) return matched;
  }

  const inlineData = parsed.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)
    ?.inlineData;
  if (inlineData?.data) {
    return {
      data: inlineData.data,
      mimeType: (inlineData.mimeType || 'audio/L16;rate=24000').toLowerCase(),
    };
  }
  return null;
}

/** 调用 Gemini 原生 TTS（gemini-3.8-flash-lite-tts Interactions REST）并输出标准 WAV。 */
export async function synthesizeWithCloudGemini(
  text: string,
  settings: AppSettings,
  voiceOverride?: string,
  signal?: AbortSignal
): Promise<{ buffer: Buffer; mimeType: 'audio/wav'; voice: string }> {
  const apiKey = settings.geminiApiKey.trim();
  if (!apiKey) {
    throw new TtsError(
      'CLOUD_NOT_CONFIGURED',
      'Gemini 原生 TTS 需要先在设置中填写 Gemini API Key。'
    );
  }

  const voice = voiceOverride?.trim() || settings.geminiTtsVoice?.trim() || 'Kore';
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions';

  let resp: { status: number; contentType: string; buffer: Buffer };
  try {
    resp = await postJsonWithOptionalProxy(
      endpoint,
      {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      JSON.stringify({
        model: GEMINI_TTS_MODEL,
        store: false,
        input: [
          {
            type: 'user_input',
            content: [
              {
                type: 'text',
                text,
                annotations: [
                  {
                    type: 'speech_metadata',
                    style: 'clear, natural, standard English pronunciation',
                  },
                ],
              },
            ],
          },
        ],
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [{ voice }],
        },
      }),
      CLOUD_TTS_TIMEOUT_MS,
      signal
    );
  } catch (err) {
    if (isTtsAbortError(err) || signal?.aborted) {
      throw createAbortError();
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new TtsError('CLOUD_HTTP_ERROR', `Gemini TTS 请求异常：${msg.slice(0, 160)}`);
  }

  if (resp.status < 200 || resp.status >= 300) {
    const detail = resp.buffer.toString('utf8').slice(0, 180);
    throw new TtsError('CLOUD_HTTP_ERROR', `Gemini TTS 接口失败（HTTP ${resp.status}）：${detail}`);
  }

  let parsed: Parameters<typeof extractGeminiAudioPayload>[0];
  try {
    parsed = JSON.parse(resp.buffer.toString('utf8')) as Parameters<
      typeof extractGeminiAudioPayload
    >[0];
  } catch {
    throw new TtsError('CLOUD_BAD_AUDIO', 'Gemini TTS 返回了无法解析的 JSON 响应');
  }

  const audioPayload = extractGeminiAudioPayload(parsed);
  if (!audioPayload) {
    throw new TtsError('CLOUD_BAD_AUDIO', 'Gemini TTS 未返回有效音频数据');
  }

  const rawAudio = Buffer.from(audioPayload.data, 'base64');
  const wavBuffer = isValidWavBuffer(rawAudio)
    ? rawAudio
    : wrapPcm16ToWav(rawAudio, parsePcmSampleRate(audioPayload.mimeType, 24000));

  if (!isValidWavBuffer(wavBuffer) || wavBuffer.length < 200) {
    throw new TtsError('CLOUD_BAD_AUDIO', 'Gemini TTS 音频数据长度异常');
  }
  return { buffer: wavBuffer, mimeType: 'audio/wav', voice };
}

/** 定位 macOS Apple 签名的 swift 解释器与 scripts/mac-tts.swift 脚本路径（保留 Siri/Gryphon 神经语音访问权限）。 */
export function resolveMacTtsRunner(): { swiftBin: string; scriptPath: string } | null {
  if (process.platform !== 'darwin') {
    return null;
  }

  const swiftCandidates = [
    path.join(getResourcesDir(), 'scripts', 'mac-tts.swift'),
    path.resolve(process.cwd(), 'scripts', 'mac-tts.swift'),
  ];
  const scriptPath = swiftCandidates.find((candidate) => fsSync.existsSync(candidate));
  if (!scriptPath) {
    return null;
  }

  const swiftBin = fsSync.existsSync('/usr/bin/swift') ? '/usr/bin/swift' : 'swift';
  return { swiftBin, scriptPath };
}

interface MacDaemonRawVoice {
  id: string;
  name: string;
  lang: string;
  quality?: string;
}

interface MacDaemonResponse {
  id: number;
  ok: boolean;
  voices?: MacDaemonRawVoice[];
  bytes?: number;
  error?: string;
}

interface MacDaemonPending {
  id: number;
  resolve: (resp: MacDaemonResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let macDaemonChild: ChildProcessWithoutNullStreams | null = null;
let macDaemonScriptPath = '';
let macDaemonStdoutBuf = '';
let macDaemonNextId = 1;
let macDaemonPending: MacDaemonPending | null = null;
const macDaemonQueue: Array<() => void> = [];
let macDaemonBusy = false;
let macDaemonIdleTimer: ReturnType<typeof setTimeout> | null = null;
let macDaemonExitHookRegistered = false;

/** 切换 macOS 常驻子进程及其 stdio 管道的 ref/unref 状态，确保空闲时不阻塞进程退出。 */
function setMacDaemonRefState(child: ChildProcessWithoutNullStreams, active: boolean): void {
  const streams = [child.stdin, child.stdout, child.stderr] as Array<{
    ref?: () => void;
    unref?: () => void;
  }>;
  if (active) {
    child.ref();
    for (const st of streams) st?.ref?.();
  } else {
    child.unref();
    for (const st of streams) st?.unref?.();
  }
}

/** 优雅关闭并清理 macOS 常驻语音合成子进程。 */
export function closeMacTtsDaemon(): void {
  if (macDaemonIdleTimer) {
    clearTimeout(macDaemonIdleTimer);
    macDaemonIdleTimer = null;
  }
  const child = macDaemonChild;
  macDaemonChild = null;
  macDaemonScriptPath = '';
  macDaemonStdoutBuf = '';
  if (macDaemonPending) {
    const p = macDaemonPending;
    macDaemonPending = null;
    clearTimeout(p.timer);
    p.reject(new Error('macOS 离线语音守护进程已关闭'));
  }
  if (child && !child.killed) {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
}

/** 刷新 macOS 常驻语音守护进程的空闲自动回收定时器。 */
function scheduleMacDaemonIdleClose(): void {
  if (macDaemonIdleTimer) {
    clearTimeout(macDaemonIdleTimer);
    macDaemonIdleTimer = null;
  }
  if (!macDaemonChild || macDaemonBusy || macDaemonQueue.length > 0) return;
  setMacDaemonRefState(macDaemonChild, false);
  macDaemonIdleTimer = setTimeout(() => {
    closeMacTtsDaemon();
  }, MAC_DAEMON_IDLE_TTL_MS);
  macDaemonIdleTimer.unref?.();
}

/** 按需懒启动 macOS 常驻 Swift 守护进程（保留 /usr/bin/swift Apple 签名权限且避免每句重编译）。 */
function ensureMacTtsDaemon(runner: {
  swiftBin: string;
  scriptPath: string;
}): ChildProcessWithoutNullStreams {
  if (macDaemonChild && !macDaemonChild.killed && macDaemonScriptPath === runner.scriptPath) {
    return macDaemonChild;
  }
  closeMacTtsDaemon();

  const child = spawn(runner.swiftBin, [runner.scriptPath, '--daemon'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  macDaemonChild = child;
  macDaemonScriptPath = runner.scriptPath;
  macDaemonStdoutBuf = '';

  if (!macDaemonExitHookRegistered) {
    macDaemonExitHookRegistered = true;
    process.once('exit', () => {
      closeMacTtsDaemon();
    });
  }

  child.stdout.on('data', (chunk: Buffer) => {
    if (macDaemonChild !== child) return;
    macDaemonStdoutBuf += chunk.toString('utf8');
    let nl = macDaemonStdoutBuf.indexOf('\n');
    while (nl !== -1) {
      const line = macDaemonStdoutBuf.slice(0, nl).trim();
      macDaemonStdoutBuf = macDaemonStdoutBuf.slice(nl + 1);
      if (line && macDaemonPending) {
        try {
          const parsed = JSON.parse(line) as MacDaemonResponse;
          if (parsed.id === macDaemonPending.id) {
            const p = macDaemonPending;
            macDaemonPending = null;
            clearTimeout(p.timer);
            p.resolve(parsed);
          }
        } catch {
          // 忽略非 JSON 调试输出
        }
      }
      nl = macDaemonStdoutBuf.indexOf('\n');
    }
  });

  child.stderr.on('data', () => {
    // 消费 stderr 防止管道缓冲写满阻塞子进程
  });

  /** 清理意外退出的守护进程并通知当前在途请求失败。 */
  const handleExit = (reason: string) => {
    if (macDaemonChild !== child) return;
    macDaemonChild = null;
    macDaemonScriptPath = '';
    macDaemonStdoutBuf = '';
    if (macDaemonIdleTimer) {
      clearTimeout(macDaemonIdleTimer);
      macDaemonIdleTimer = null;
    }
    if (macDaemonPending) {
      const p = macDaemonPending;
      macDaemonPending = null;
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
  };

  child.once('error', (err) => handleExit(`macOS 离线语音进程异常：${err.message}`));
  child.once('exit', (code) => handleExit(`macOS 离线语音进程退出（code=${code ?? -1}）`));

  return child;
}

/** 串行向 macOS 常驻语音守护进程发送单条 JSONL 指令并等待响应，支持排队期间响应 AbortSignal 立即出队。 */
async function sendMacDaemonCommand(
  runner: { swiftBin: string; scriptPath: string },
  payload: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<MacDaemonResponse> {
  throwIfAborted(signal);
  if (macDaemonBusy) {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      /** 轮到当前守护命令执行时移除取消监听并放行。 */
      const onGrant = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      /** 排队等待期间若客户端已取消，立即从串行队列摘除，避免废弃请求堵住新选段。 */
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = macDaemonQueue.indexOf(onGrant);
        if (idx !== -1) {
          macDaemonQueue.splice(idx, 1);
        }
        reject(createAbortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      macDaemonQueue.push(onGrant);
    });
    throwIfAborted(signal);
  }
  macDaemonBusy = true;
  if (macDaemonIdleTimer) {
    clearTimeout(macDaemonIdleTimer);
    macDaemonIdleTimer = null;
  }
  try {
    const child = ensureMacTtsDaemon(runner);
    setMacDaemonRefState(child, true);
    const id = macDaemonNextId;
    macDaemonNextId += 1;

    const commandPromise = new Promise<MacDaemonResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (macDaemonPending?.id === id) {
          macDaemonPending = null;
        }
        closeMacTtsDaemon();
        reject(new Error('macOS 离线高清语音守护进程响应超时'));
      }, timeoutMs);

      macDaemonPending = { id, resolve, reject, timer };
      try {
        child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (err) {
        if (macDaemonPending?.id === id) {
          macDaemonPending = null;
        }
        clearTimeout(timer);
        closeMacTtsDaemon();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    // 防止外层调用方因 AbortSignal 提前返回时出现未处理的底层命令拒绝
    commandPromise.catch(() => {});
    return await raceWithAbort(commandPromise, signal);
  } finally {
    // 仅在底层守护进程已回复（macDaemonPending 清空）或已退出时立即释放串行锁，防止与未完成指令交错
    /** 等待当前已发出的守护指令自然落袋后再唤醒队列中下一条任务，维持 JSONL 协议严格串行。 */
    const releaseLock = () => {
      macDaemonBusy = false;
      const next = macDaemonQueue.shift();
      if (next) {
        next();
      } else {
        scheduleMacDaemonIdleClose();
      }
    };
    if (!macDaemonPending) {
      releaseLock();
    } else {
      const origResolve = macDaemonPending.resolve;
      const origReject = macDaemonPending.reject;
      macDaemonPending.resolve = (resp) => {
        try {
          origResolve(resp);
        } finally {
          releaseLock();
        }
      };
      macDaemonPending.reject = (err) => {
        try {
          origReject(err);
        } finally {
          releaseLock();
        }
      };
    }
  }
}

/** 将 mac-tts 输出的原始语音条目映射为统一 TtsVoiceOption 列表。 */
function mapMacRawVoices(parsed: MacDaemonRawVoice[]): TtsVoiceOption[] {
  return parsed
    .filter((item) => item && typeof item.id === 'string' && item.id.trim())
    .map((item) => {
      const matchAlias = item.id.match(/gryphon-neural_([A-Za-z]+)_/);
      const displayName = matchAlias
        ? `${matchAlias[1]}（${item.name || '系统增强'}）`
        : item.name || item.id;
      return {
        id: item.id,
        label: `${displayName} · ${item.lang || 'en'} 离线${item.quality === 'premium' ? '高阶' : '增强'}`,
        accent: item.lang || 'en-US',
        quality: item.quality === 'premium' ? 'premium' : 'enhanced',
        provider: 'mac_neural',
      };
    });
}

/** 枚举本机 macOS 可用的 Enhanced/Premium 离线高清英语语音（带 10 分钟缓存与单飞去重）。 */
export async function listMacEnhancedVoices(forceRefresh = false): Promise<TtsVoiceOption[]> {
  if (process.platform !== 'darwin') return [];
  const now = Date.now();
  if (!forceRefresh && macVoicesCache && macVoicesCache.expiresAt > now) {
    return macVoicesCache.voices;
  }
  if (!forceRefresh && macVoicesInFlight) {
    return macVoicesInFlight;
  }

  /** 执行单次本机语音枚举（优先复用常驻守护进程，异常时回落一次性 --list）。 */
  const loader = (async (): Promise<TtsVoiceOption[]> => {
    let voices: TtsVoiceOption[] = [];
    try {
      const runner = resolveMacTtsRunner();
      if (runner) {
        let loaded = false;
        try {
          const resp = await sendMacDaemonCommand(runner, { cmd: 'list' }, 15000);
          if (resp.ok && Array.isArray(resp.voices)) {
            voices = mapMacRawVoices(resp.voices);
            loaded = true;
          }
        } catch {
          // 守护进程异常时回退到一次性 CLI 枚举
        }
        if (!loaded) {
          const { stdout } = await execFileAsync(runner.swiftBin, [runner.scriptPath, '--list'], {
            timeout: 15000,
            maxBuffer: 1024 * 1024,
          });
          const parsed = JSON.parse(stdout) as MacDaemonRawVoice[];
          if (Array.isArray(parsed)) {
            voices = mapMacRawVoices(parsed);
          }
        }
      }
    } catch {
      voices = [];
    }

    macVoicesCache = {
      expiresAt: Date.now() + MAC_VOICES_CACHE_TTL_MS,
      voices,
    };
    return voices;
  })();

  if (!forceRefresh) {
    macVoicesInFlight = loader;
  }
  try {
    return await loader;
  } finally {
    if (macVoicesInFlight === loader) {
      macVoicesInFlight = null;
    }
  }
}

/** 调用 macOS 原生 AVSpeechSynthesizer 离线合成 Enhanced/Premium WAV 音频（优先走常驻守护进程亚秒级响应）。 */
async function synthesizeWithMacNeural(
  text: string,
  settings: AppSettings,
  voiceOverride?: string,
  rate?: number,
  signal?: AbortSignal
): Promise<{ buffer: Buffer; mimeType: 'audio/wav'; voice: string }> {
  throwIfAborted(signal);
  if (process.platform !== 'darwin') {
    throw new TtsError('MAC_UNAVAILABLE', 'macOS 离线高清人声仅支持 macOS 系统。');
  }
  const runner = resolveMacTtsRunner();
  if (!runner) {
    throw new TtsError('MAC_UNAVAILABLE', '本机未找到 scripts/mac-tts.swift 离线高清语音脚本。');
  }

  const available = await listMacEnhancedVoices();
  throwIfAborted(signal);
  if (available.length === 0) {
    throw new TtsError('MAC_UNAVAILABLE', '本机尚未检测到 macOS Enhanced/Premium 英语高清语音。');
  }

  const requested = voiceOverride?.trim() || settings.macTtsVoice?.trim() || '';
  const selected = available.find((v) => v.id === requested) ?? available[0];
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'syntaxdesk-mac-tts-'));
  const textFile = path.join(tmpDir, 'input.txt');
  const outFile = path.join(tmpDir, 'output.wav');
  const validRate =
    typeof rate === 'number' && Number.isFinite(rate) && rate >= 0.5 && rate <= 2.0
      ? rate
      : undefined;

  try {
    let synthDone = false;
    try {
      const daemonResp = await sendMacDaemonCommand(
        runner,
        {
          cmd: 'synth',
          voice: selected.id,
          text,
          out: outFile,
          ...(validRate !== undefined ? { rate: validRate } : {}),
        },
        20000,
        signal
      );
      if (daemonResp.ok) {
        synthDone = true;
      } else if (daemonResp.error) {
        throw new Error(daemonResp.error);
      }
    } catch (daemonErr) {
      if (isTtsAbortError(daemonErr) || signal?.aborted) {
        throw createAbortError();
      }
      // 常驻守护进程异常时自动降级到单次 CLI 模式确保可用
    }

    if (!synthDone) {
      throwIfAborted(signal);
      await fs.writeFile(textFile, text, 'utf8');
      const args = [
        runner.scriptPath,
        '--voice',
        selected.id,
        '--text-file',
        textFile,
        '--out',
        outFile,
      ];
      if (validRate !== undefined) {
        args.push('--rate', String(validRate));
      }
      await execFileAsync(runner.swiftBin, args, {
        timeout: 25000,
        maxBuffer: 1024 * 1024,
        signal,
      });
    }

    throwIfAborted(signal);
    const wavBuf = await fs.readFile(outFile);
    if (!isValidWavBuffer(wavBuf) || wavBuf.length < 200) {
      throw new TtsError('MAC_SYNTH_FAILED', 'macOS 离线高清语音未生成有效 WAV 文件。');
    }
    return { buffer: wavBuf, mimeType: 'audio/wav', voice: selected.id };
  } catch (err) {
    if (isTtsAbortError(err) || signal?.aborted) {
      throw createAbortError();
    }
    if (err instanceof TtsError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new TtsError('MAC_SYNTH_FAILED', `macOS 离线高清合成失败：${msg.slice(0, 140)}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** 构造单个引擎对应的语音缓存 Key 与后缀名。 */
function buildCacheSpec(
  engine: ActiveTtsEngine,
  text: string,
  settings: AppSettings,
  voice: string,
  rate?: number
): { cacheKey: string; ext: 'mp3' | 'wav'; mimeType: 'audio/mpeg' | 'audio/wav' } {
  const isWav = engine === 'cloud_gemini' || engine === 'mac_neural';
  const model =
    engine === 'cloud_openai'
      ? settings.cloudTtsModel.trim() || 'tts-1'
      : engine === 'cloud_gemini'
        ? GEMINI_TTS_MODEL
        : engine === 'mac_neural'
          ? 'avspeech-enhanced'
          : 'edge';
  const ratePart = engine === 'mac_neural' && typeof rate === 'number' ? rate.toFixed(2) : '1.00';
  const cacheKey = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        v: TTS_FORMAT_VERSION,
        engine,
        voice,
        model,
        rate: ratePart,
        text,
      })
    )
    .digest('hex');
  return {
    cacheKey,
    ext: isWav ? 'wav' : 'mp3',
    mimeType: isWav ? 'audio/wav' : 'audio/mpeg',
  };
}

/** 判断单个云端 TTS 通道是否已具备有效合规配置（不抛错）。 */
function isCloudEngineConfigured(
  engine: 'cloud_openai' | 'cloud_gemini',
  settings: AppSettings
): boolean {
  if (engine === 'cloud_gemini') {
    return Boolean(settings.geminiApiKey.trim());
  }
  try {
    resolveEffectiveCloudOpenAiConfig(settings);
    return true;
  } catch {
    return false;
  }
}

/** 判断云端配置是否可作为 hybrid_saving 下的合规 L2 回落通道（优先所选通道，未配置时自动检测另一家）。 */
export function getConfiguredCloudFallbackEngine(
  settings: AppSettings
): 'cloud_openai' | 'cloud_gemini' | null {
  if (!settings.ttsFallbackToCloud) return null;
  const preferred: 'cloud_openai' | 'cloud_gemini' =
    settings.cloudTtsProvider === 'gemini' ? 'cloud_gemini' : 'cloud_openai';
  const secondary: 'cloud_openai' | 'cloud_gemini' =
    preferred === 'cloud_gemini' ? 'cloud_openai' : 'cloud_gemini';

  if (isCloudEngineConfigured(preferred, settings)) return preferred;
  if (isCloudEngineConfigured(secondary, settings)) return secondary;
  return null;
}

/** 返回单个引擎默认选中的主播 ID。 */
function resolveDefaultVoiceForEngine(
  engine: ActiveTtsEngine,
  settings: AppSettings,
  voiceOverride?: string
): string {
  if (voiceOverride?.trim()) return voiceOverride.trim();
  if (engine === 'cloud_openai') return settings.cloudTtsVoice.trim() || 'alloy';
  if (engine === 'cloud_gemini') return settings.geminiTtsVoice?.trim() || 'Kore';
  if (engine === 'mac_neural') return settings.macTtsVoice?.trim() || '';
  return settings.edgeTtsVoice.trim() || 'en-US-AriaNeural';
}

/** 内部依赖注入接口（仅供单元测试隔离网络与本机二进制）。 */
export interface SynthesizeDeps {
  edge?: (text: string, voice: string, signal?: AbortSignal) => Promise<Buffer>;
  cloudOpenAi?: (
    text: string,
    settings: AppSettings,
    voiceOverride?: string,
    signal?: AbortSignal
  ) => Promise<{ buffer: Buffer; mimeType: 'audio/mpeg'; voice: string }>;
  cloudGemini?: (
    text: string,
    settings: AppSettings,
    voiceOverride?: string,
    signal?: AbortSignal
  ) => Promise<{ buffer: Buffer; mimeType: 'audio/wav'; voice: string }>;
  macNeural?: (
    text: string,
    settings: AppSettings,
    voiceOverride?: string,
    rate?: number,
    signal?: AbortSignal
  ) => Promise<{ buffer: Buffer; mimeType: 'audio/wav'; voice: string }>;
  listMacVoices?: () => Promise<TtsVoiceOption[]>;
}

/** 执行单引擎缓存读取 + 同 key in-flight 去重（带引用计数安全取消）+ 原子写盘。 */
async function executeSingleEngine(
  engine: ActiveTtsEngine,
  clippedText: string,
  settings: AppSettings,
  voiceOverride: string | undefined,
  rate: number | undefined,
  deps?: SynthesizeDeps,
  signal?: AbortSignal
): Promise<SynthesisResult> {
  throwIfAborted(signal);
  const voiceHint = resolveDefaultVoiceForEngine(engine, settings, voiceOverride);
  const { cacheKey, ext, mimeType } = buildCacheSpec(engine, clippedText, settings, voiceHint, rate);
  const cacheFile = path.join(getCacheDir(), `${cacheKey}.${ext}`);

  try {
    const existing = await fs.readFile(cacheFile);
    if (isValidAudioBuffer(existing, mimeType)) {
      return {
        buffer: existing,
        mimeType,
        cached: true,
        engine,
        voice: voiceHint,
      };
    }
  } catch {
    // 缓存未命中
  }

  throwIfAborted(signal);

  let entry = inFlightRequests.get(cacheKey);
  if (!entry) {
    const controller = new AbortController();
    const taskSignal = controller.signal;
    /** 发起单次实际 TTS 合成并在校验魔数后原子写入磁盘缓存。 */
    const task = (async (): Promise<SynthesisResult> => {
      let buffer: Buffer;
      let actualVoice = voiceHint;
      if (engine === 'edge') {
        const fn = deps?.edge ?? synthesizeWithEdge;
        try {
          buffer = await fn(clippedText, voiceHint, taskSignal);
          resetEdgeCircuit();
        } catch (err) {
          const isEmptyText = err instanceof TtsError && err.code === 'EMPTY_TEXT';
          if (!isEmptyText && !isTtsAbortError(err)) {
            const errMsg = err instanceof Error ? err.message : String(err);
            recordEdgeCircuitFailure(errMsg);
          }
          throw err;
        }
      } else if (engine === 'cloud_openai') {
        const fn = deps?.cloudOpenAi ?? synthesizeWithCloudOpenAI;
        const out = await fn(clippedText, settings, voiceOverride, taskSignal);
        buffer = out.buffer;
        actualVoice = out.voice;
      } else if (engine === 'cloud_gemini') {
        const fn = deps?.cloudGemini ?? synthesizeWithCloudGemini;
        const out = await fn(clippedText, settings, voiceOverride, taskSignal);
        buffer = out.buffer;
        actualVoice = out.voice;
      } else {
        const fn = deps?.macNeural ?? synthesizeWithMacNeural;
        const out = await fn(clippedText, settings, voiceOverride, rate, taskSignal);
        buffer = out.buffer;
        actualVoice = out.voice;
      }

      await writeAudioCacheAtomic(cacheFile, buffer, mimeType);
      return {
        buffer,
        mimeType,
        cached: false,
        engine,
        voice: actualVoice,
      };
    })();

    const createdEntry: InFlightSynthesisEntry = {
      promise: task,
      controller,
      waiters: 0,
      settled: false,
    };
    inFlightRequests.set(cacheKey, createdEntry);
    // 清理登记并吞掉派生 Promise 的拒绝，避免所有调用方取消或主任务失败时产生未处理拒绝告警
    task
      .finally(() => {
        createdEntry.settled = true;
        if (inFlightRequests.get(cacheKey) === createdEntry) {
          inFlightRequests.delete(cacheKey);
        }
      })
      .catch(() => {});
    entry = createdEntry;
  }

  entry.waiters += 1;
  try {
    return await raceWithAbort(entry.promise, signal);
  } finally {
    entry.waiters -= 1;
    // 仅当同一 cacheKey 的全部活跃等待者都退出且任务仍在运行时，才安全中止底层合成并释放槽位
    if (entry.waiters <= 0 && !entry.settled) {
      if (inFlightRequests.get(cacheKey) === entry) {
        inFlightRequests.delete(cacheKey);
      }
      entry.controller.abort();
    }
  }
}

/** 合成英文朗读音频（显式指定 engine 时精准直呼；常规模式下按 L1 → L2 → L3 自动回落并启用服务端 Edge 熔断）。 */
export async function synthesizeSpeech(
  rawText: string,
  settings: AppSettings,
  override?: {
    engine?: ActiveTtsEngine;
    voice?: string;
    rate?: number;
    forceRetry?: boolean;
    signal?: AbortSignal;
  },
  deps?: SynthesizeDeps
): Promise<SynthesisResult> {
  const signal = override?.signal;
  throwIfAborted(signal);
  const text = rawText.replace(/\s+/g, ' ').trim();
  if (!text) {
    throw new TtsError('EMPTY_TEXT', '待朗读文本为空');
  }
  const clipped = text.length > MAX_TTS_CHARS ? text.slice(0, MAX_TTS_CHARS) : text;

  if (override?.forceRetry) {
    resetSystemProxyCache();
    resetCloudProxyAgentCache();
    resetEdgeCircuit();
    resetEdgeConnectionPool();
  }

  // 若调用方显式锁定引擎（如设置页单引擎试听或测试），直接执行不静默切换
  if (override?.engine) {
    return executeSingleEngine(
      override.engine,
      clipped,
      settings,
      override.voice,
      override.rate,
      deps,
      signal
    );
  }

  const macVoicesFn = deps?.listMacVoices ?? listMacEnhancedVoices;
  let macEnhancedCached: boolean | null = null;
  /** 按需懒查本机是否存在 macOS 离线高清英语语音，避免正常走 Edge/云端或命中缓存时无谓阻塞。 */
  const resolveHasMacEnhanced = async (): Promise<boolean> => {
    if (macEnhancedCached !== null) return macEnhancedCached;
    const voices = await macVoicesFn().catch(() => []);
    macEnhancedCached = voices.length > 0;
    return macEnhancedCached;
  };

  const primaryChain: ActiveTtsEngine[] = [];
  if (settings.engineMode === 'cloud_hq') {
    const cloudPrimary: ActiveTtsEngine =
      settings.cloudTtsProvider === 'gemini' ? 'cloud_gemini' : 'cloud_openai';
    primaryChain.push(cloudPrimary, 'edge');
  } else {
    primaryChain.push('edge');
    const cloudFallback = getConfiguredCloudFallbackEngine(settings);
    if (cloudFallback) primaryChain.push(cloudFallback);
  }

  const errors: string[] = [];
  const hasNonEdgeInPrimary = primaryChain.some((item) => item !== 'edge');
  for (let i = 0; i < primaryChain.length; i += 1) {
    throwIfAborted(signal);
    const engine = primaryChain[i];
    // 存在其他兜底通道且 Edge 处于熔断冷却期时，毫秒级跳过 Edge 直走 L2/L3 避免每句重复超时
    if (engine === 'edge' && !override?.forceRetry && isEdgeCircuitOpen()) {
      const hasFallback = hasNonEdgeInPrimary || (await resolveHasMacEnhanced());
      if (hasFallback) {
        const remainSec = Math.max(1, Math.ceil((edgeCircuitOpenUntil - Date.now()) / 1000));
        errors.push(`Edge 暂处熔断冷却（剩余 ${remainSec} 秒）`);
        continue;
      }
    }
    // 仅给主引擎透传前端显式选中的 voiceOverride，避免把 Edge 主播名传给 Gemini/macOS
    const voiceForStep = i === 0 ? override?.voice : undefined;
    try {
      const result = await executeSingleEngine(
        engine,
        clipped,
        settings,
        voiceForStep,
        override?.rate,
        deps,
        signal
      );
      if (errors.length > 0) {
        return {
          ...result,
          fallbackReason: `${errors[0]}，已自动切换至 ${formatEngineDisplayName(engine)}`,
        };
      }
      return result;
    } catch (err) {
      if (isTtsAbortError(err) || signal?.aborted) {
        throw createAbortError();
      }
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(msg);
    }
  }

  throwIfAborted(signal);
  // 主链均不可用时，按需回落至 L3 macOS 离线高清语音
  if (await resolveHasMacEnhanced()) {
    try {
      const result = await executeSingleEngine(
        'mac_neural',
        clipped,
        settings,
        undefined,
        override?.rate,
        deps,
        signal
      );
      if (errors.length > 0) {
        return {
          ...result,
          fallbackReason: `${errors[0]}，已自动切换至 ${formatEngineDisplayName('mac_neural')}`,
        };
      }
      return result;
    } catch (err) {
      if (isTtsAbortError(err) || signal?.aborted) {
        throw createAbortError();
      }
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(msg);
    }
  }

  throw new TtsError(
    'ALL_ENGINES_FAILED',
    errors.length > 0 ? errors[errors.length - 1] : '所有高清语音引擎均暂不可用'
  );
}

/** 返回引擎面向用户的简体中文可读名称。 */
function formatEngineDisplayName(engine: ActiveTtsEngine): string {
  if (engine === 'edge') return 'Edge 神经语音';
  if (engine === 'cloud_openai') return '云端 OpenAI TTS';
  if (engine === 'cloud_gemini') return 'Gemini 原生 TTS';
  return 'macOS 离线高清语音';
}

/** 执行一键语音引擎健康体检（脱敏代理状态、Edge 特殊字符实测、云端安全配置、macOS 离线语音与缓存统计）。 */
export async function diagnoseTts(settings: AppSettings): Promise<TtsDiagnoseResult> {
  // 用户主动发起体检时立即刷新系统代理探测并复位 Edge 熔断器与连接池
  resetSystemProxyCache();
  resetCloudProxyAgentCache();
  resetEdgeCircuit();
  resetEdgeConnectionPool();
  const proxy = detectSystemProxyInfo('https://speech.platform.bing.com');
  const checks: TtsDiagnoseCheck[] = [];
  let cloudConfigWarning: string | undefined;

  // 1) Edge 96k 含 XML 特殊字符实时合成体检
  const edgeStart = Date.now();
  try {
    const edgeVoice = settings.edgeTtsVoice.trim() || 'en-US-AriaNeural';
    const buf = await synthesizeWithEdge('R&D clarity check <ok>.', edgeVoice);
    checks.push({
      engine: 'edge',
      label: 'Edge 96kbps 神经语音',
      status: 'ok',
      latencyMs: Date.now() - edgeStart,
      message: `合成成功（${buf.length} 字节，${proxy.enabled ? `走代理 ${proxy.maskedUrl}` : '直连'}）`,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    checks.push({
      engine: 'edge',
      label: 'Edge 96kbps 神经语音',
      status: 'error',
      latencyMs: Date.now() - edgeStart,
      message: msg,
      hint: proxy.enabled
        ? '已检测到系统代理，请确认代理节点可正常访问 speech.platform.bing.com。'
        : '未检测到系统代理，若处于受限网络请先开启系统代理或配置 HTTPS_PROXY。',
    });
  }

  // 2) 云端 OpenAI 兼容 TTS 静态安全体检（不发真实扣费请求）
  try {
    const resolved = resolveEffectiveCloudOpenAiConfig(settings);
    const origin = extractHttpOrigin(resolved.endpoint);
    checks.push({
      engine: 'cloud_openai',
      label: '云端 OpenAI 兼容 TTS',
      status: 'ok',
      message: `配置有效（端点 ${origin || resolved.endpoint}，模型 ${resolved.model}）`,
    });
  } catch (err) {
    const ttsErr = err instanceof TtsError ? err : null;
    const msg = err instanceof Error ? err.message : String(err);
    if (ttsErr?.code === 'CLOUD_UNSUPPORTED_ENDPOINT') {
      cloudConfigWarning = msg;
    }
    checks.push({
      engine: 'cloud_openai',
      label: '云端 OpenAI 兼容 TTS',
      status: ttsErr?.code === 'CLOUD_UNSUPPORTED_ENDPOINT' || ttsErr?.code === 'CLOUD_KEY_ORIGIN_MISMATCH' ? 'warn' : 'unavailable',
      message: msg,
      hint:
        ttsErr?.code === 'CLOUD_UNSUPPORTED_ENDPOINT'
          ? 'DeepSeek / Ollama / 通义等纯文本端点不支持语音接口，如需使用请单独填写 Cloud TTS 地址与 Key。'
          : undefined,
    });
  }

  // 3) Gemini 原生 TTS 配置体检
  if (settings.geminiApiKey.trim()) {
    checks.push({
      engine: 'cloud_gemini',
      label: 'Gemini 原生 TTS',
      status: 'ok',
      message: `已检测到 Gemini API Key（模型 ${GEMINI_TTS_MODEL}，默认音色 ${settings.geminiTtsVoice?.trim() || 'Kore'}）`,
    });
  } else {
    checks.push({
      engine: 'cloud_gemini',
      label: 'Gemini 原生 TTS',
      status: 'unavailable',
      message: '未配置 Gemini API Key',
    });
  }

  // 4) macOS 离线 Enhanced 高清语音体检
  const macEnhancedVoices = await listMacEnhancedVoices(true);
  if (process.platform !== 'darwin') {
    checks.push({
      engine: 'mac_neural',
      label: 'macOS 离线高清语音',
      status: 'unavailable',
      message: '仅在 macOS 桌面环境可用',
    });
  } else if (macEnhancedVoices.length > 0) {
    checks.push({
      engine: 'mac_neural',
      label: 'macOS 离线高清语音',
      status: 'ok',
      message: `已发现 ${macEnhancedVoices.length} 个离线高清英语语音（首选：${macEnhancedVoices[0].id}）`,
    });
  } else {
    checks.push({
      engine: 'mac_neural',
      label: 'macOS 离线高清语音',
      status: 'warn',
      message: '未检测到系统 Enhanced/Premium 英语高清语音',
      hint: '可在「系统设置 → 辅助功能 → 朗读内容 → 系统声音 → 管理声音」中下载英语增强版语音。',
    });
  }

  const cache = await getCacheStats();
  const edgeOk = checks.some((c) => c.engine === 'edge' && c.status === 'ok');
  const macOk = checks.some((c) => c.engine === 'mac_neural' && c.status === 'ok');
  const activeCloudEngine =
    settings.cloudTtsProvider === 'gemini' ? 'cloud_gemini' : 'cloud_openai';
  const activeCloudOk =
    settings.engineMode === 'cloud_hq' &&
    checks.some((c) => c.engine === activeCloudEngine && c.status === 'ok');

  return {
    ok: edgeOk || macOk || activeCloudOk,
    checkedAt: new Date().toISOString(),
    proxy,
    checks,
    macEnhancedVoices,
    cache,
    cloudConfigWarning,
  };
}
