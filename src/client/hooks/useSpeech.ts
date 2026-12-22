import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppSettings, SentenceItem, TtsStatusEngine } from '../../shared/types.js';
import { api } from '../api.js';

export const TTS_PREFETCH_LIMIT = 24;
export const TTS_CIRCUIT_FAIL_THRESHOLD = 2;
export const TTS_CIRCUIT_COOLDOWN_MS = 60_000;
export const LONG_SELECTION_SPLIT_THRESHOLD = 400;
export const SELECTION_FAST_SPLIT_MIN_TRIGGER_LEN = 80;
export const SELECTION_FAST_SPLIT_MAX_LEN = 320;
export const BROWSER_CHUNK_MAX_LEN = 180;

const ELOQUENCE_OR_NOVELTY_PATTERN =
  /\b(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Deranged|Eddy|Eloquence|Flo|Fred|Good News|Grandma|Grandpa|Hysterical|Jacques|Jester|Junior|Kathy|Organ|Princess|Ralph|Reed|Rocko|Sandy|Shelley|Superstar|Trinoids|Whisper|Wobble|Zarvox)\b/i;

export interface NeuralAudioResult {
  blob: Blob;
  engine: Exclude<TtsStatusEngine, 'browser'>;
  voice: string;
  cached: boolean;
  fallbackReason?: string;
  contentType: string;
}

export interface TtsPrefetchCache<T> {
  get: (key: string) => Promise<T> | undefined;
  getOrLoad: (
    key: string,
    loader: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal
  ) => Promise<T>;
  clear: () => void;
  size: () => number;
  keys: () => string[];
}

interface TtsPrefetchEntry<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

/** 构造标准前端 AbortError 实例，避免跨会话取消信号污染时误判状态。 */
function createClientAbortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

/** 创建带引用计数安全取消、失败自动剔除与 LRU 上限淘汰的预取 Promise 缓存。 */
export function createTtsPrefetchCache<T>(
  maxEntries = TTS_PREFETCH_LIMIT
): TtsPrefetchCache<T> {
  const map = new Map<string, TtsPrefetchEntry<T>>();

  /** 读取命中缓存条目并刷新其在 LRU 顺序中的位置。 */
  const getEntry = (key: string): TtsPrefetchEntry<T> | undefined => {
    const existing = map.get(key);
    if (!existing) return undefined;
    map.delete(key);
    map.set(key, existing);
    return existing;
  };

  /** 读取命中缓存的底层 Promise 并刷新其在 LRU 顺序中的位置。 */
  const get = (key: string): Promise<T> | undefined => {
    return getEntry(key)?.promise;
  };

  /** 优先复用已有预取任务；支持按调用方 AbortSignal 独立取消并在无活跃等待者时同步淘汰脏条目。 */
  const getOrLoad = (
    key: string,
    loader: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> => {
    if (signal?.aborted) {
      return Promise.reject(createClientAbortError());
    }

    let entry = getEntry(key);
    if (!entry) {
      const controller = new AbortController();
      const created: TtsPrefetchEntry<T> = {
        promise: undefined as unknown as Promise<T>,
        controller,
        waiters: 0,
        settled: false,
      };
      let loaderPromise: Promise<T>;
      try {
        loaderPromise = Promise.resolve(loader(controller.signal));
      } catch (syncErr) {
        loaderPromise = Promise.reject(syncErr);
      }
      const rawPromise = loaderPromise.then(
        (value) => {
          created.settled = true;
          return value;
        },
        (err) => {
          created.settled = true;
          if (map.get(key) === created) {
            map.delete(key);
          }
          throw err;
        }
      );
      // 避免所有等待者取消并触发 controller.abort() 后出现未处理拒绝告警
      rawPromise.catch(() => {});
      created.promise = rawPromise;
      entry = created;

      map.set(key, entry);
      while (map.size > maxEntries) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = map.get(oldestKey);
        map.delete(oldestKey);
        if (oldest && !oldest.settled && oldest.waiters <= 0) {
          oldest.controller.abort();
        }
      }
    }

    if (entry.settled || !signal) {
      if (!entry.settled) {
        const currentEntry = entry;
        currentEntry.waiters += 1;
        /** 释放无取消信号调用方的在途引用计数。 */
        const releaseWaiter = () => {
          currentEntry.waiters = Math.max(0, currentEntry.waiters - 1);
        };
        currentEntry.promise.then(releaseWaiter, releaseWaiter);
      }
      return entry.promise;
    }

    const activeEntry = entry;
    activeEntry.waiters += 1;
    return new Promise<T>((resolve, reject) => {
      let done = false;
      /** 当前调用方取消时立即释放等待计数；若无其余等待者则同步移除未完成条目并中止底层请求。 */
      const onAbort = () => {
        if (done) return;
        done = true;
        activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
        if (activeEntry.waiters <= 0 && !activeEntry.settled) {
          if (map.get(key) === activeEntry) {
            map.delete(key);
          }
          activeEntry.controller.abort();
        }
        reject(createClientAbortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });

      activeEntry.promise.then(
        (value) => {
          if (done) return;
          done = true;
          signal.removeEventListener('abort', onAbort);
          activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
          resolve(value);
        },
        (err) => {
          if (done) return;
          done = true;
          signal.removeEventListener('abort', onAbort);
          activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
          reject(err);
        }
      );
    });
  };

  /** 清空当前所有预取缓存条目并中止仍在途中的请求。 */
  const clear = () => {
    for (const entry of map.values()) {
      if (!entry.settled) {
        entry.controller.abort();
      }
    }
    map.clear();
  };

  /** 返回当前缓存条目数量。 */
  const size = () => map.size;

  /** 返回当前按 LRU 由旧到新排列的缓存键列表。 */
  const keys = () => Array.from(map.keys());

  return { get, getOrLoad, clear, size, keys };
}

/** 将内部 TTS 引擎标识映射为界面展示用的简明中文标签。 */
export function formatEngineLabel(engine: TtsStatusEngine): string {
  switch (engine) {
    case 'cloud_openai':
      return 'OpenAI 云端 TTS';
    case 'cloud_gemini':
      return 'Gemini 云端 TTS';
    case 'mac_neural':
      return 'macOS 高清离线';
    case 'edge':
      return 'Edge 神经语音';
    case 'browser':
    default:
      return '浏览器离线语音';
  }
}

/** 对浏览器本地语音合成声线打分：优先清晰自然英文声线并过滤 Eloquence / 搞笑声线。 */
export function scoreBrowserVoice(voice: {
  name: string;
  lang: string;
  localService?: boolean;
}): number {
  if (ELOQUENCE_OR_NOVELTY_PATTERN.test(voice.name)) {
    return -1000;
  }

  let score = 0;
  const lang = (voice.lang || '').toLowerCase();
  if (lang === 'en-us' || lang === 'en-gb') score += 25;
  else if (lang.startsWith('en')) score += 12;
  else score -= 50;

  if (/\bpremium\b/i.test(voice.name)) score += 120;
  if (/\bnatural\b/i.test(voice.name)) score += 110;
  if (/\bneural\b/i.test(voice.name)) score += 105;
  if (/\benhanced\b/i.test(voice.name)) score += 95;
  if (/microsoft\b.*\bonline\b/i.test(voice.name)) score += 100;
  if (/google us english|google uk english/i.test(voice.name)) score += 85;
  else if (/\bgoogle\b/i.test(voice.name)) score += 70;
  if (/\b(siri|nora|ava|allison|serena|samantha|daniel|karen|moira|tessa)\b/i.test(voice.name)) {
    score += 20;
  }
  if (/super-compact|\bcompact\b/i.test(voice.name)) {
    score -= 40;
  }

  return score;
}

/** 筛选并按自然度得分降序排列浏览器英文声线列表。 */
export function pickPreferredBrowserVoices<
  T extends { name: string; lang: string; localService?: boolean },
>(allVoices: T[]): T[] {
  const english = allVoices.filter((v) => (v.lang || '').toLowerCase().startsWith('en'));
  const base = english.length > 0 ? english : allVoices;
  const filtered = base.filter((v) => !ELOQUENCE_OR_NOVELTY_PATTERN.test(v.name));
  const pool = filtered.length > 0 ? filtered : base;
  return [...pool].sort((a, b) => scoreBrowserVoice(b) - scoreBrowserVoice(a));
}

/** 将超长文本按标点或空白切分为适合浏览器 SpeechSynthesis 稳定播放的短分段。 */
export function splitBrowserUtteranceChunks(
  text: string,
  maxLen = BROWSER_CHUNK_MAX_LEN
): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  if (normalized.length <= maxLen) return [normalized];

  const chunks: string[] = [];
  let rest = normalized;
  while (rest.length > maxLen) {
    const windowStr = rest.slice(0, maxLen + 1);
    let cut = -1;
    for (const pattern of [/[.!?。！？;；]\s+/g, /[,，:：]\s+/g, /\s+/g]) {
      let match: RegExpExecArray | null;
      let lastIdx = -1;
      while ((match = pattern.exec(windowStr)) !== null) {
        if (match.index + match[0].length >= Math.floor(maxLen * 0.45)) {
          lastIdx = match.index + match[0].length;
        }
      }
      if (lastIdx > 0) {
        cut = lastIdx;
        break;
      }
    }
    if (cut <= 0) cut = maxLen;
    const part = rest.slice(0, cut).trim();
    if (part) chunks.push(part);
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/** 将长划选英文按句拆分为队列条目，便于首句秒播并后台预取后续句子。 */
export function splitLongSpeechText(
  text: string,
  maxChunkLen = LONG_SELECTION_SPLIT_THRESHOLD
): SentenceItem[] {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];

  const rawSentences: string[] = [];
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
    for (const seg of segmenter.segment(normalized)) {
      const part = seg.segment.trim();
      if (part) rawSentences.push(part);
    }
  } else {
    const matched = normalized.match(/[^.!?]+[.!?]*/g) ?? [normalized];
    for (const item of matched) {
      const part = item.trim();
      if (part) rawSentences.push(part);
    }
  }

  const finalParts: string[] = [];
  for (const sent of rawSentences) {
    if (sent.length <= maxChunkLen) {
      finalParts.push(sent);
    } else {
      finalParts.push(...splitBrowserUtteranceChunks(sent, maxChunkLen));
    }
  }

  return finalParts.map((part, idx) => ({
    id: `sel-tts-${idx + 1}`,
    blockId: 'sel-tts',
    text: part,
  }));
}

/** 判断划选文本是否应拆句队列化播报（多句段落或超长单句优先拆句，实现首句秒播+后台预取）。 */
export function splitSelectionForFastStart(text: string): SentenceItem[] | null {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= SELECTION_FAST_SPLIT_MIN_TRIGGER_LEN) {
    return null;
  }
  const items = splitLongSpeechText(cleaned, SELECTION_FAST_SPLIT_MAX_LEN);
  return items.length >= 2 ? items : null;
}

/** 构造仅用于设置页试听与诊断的最小安全配置覆写对象。 */
export function buildPreviewSettingsOverride(
  s?: Partial<AppSettings>
): Partial<AppSettings> | undefined {
  if (!s) return undefined;
  return {
    engineMode: s.engineMode,
    hybridTtsEngine: s.hybridTtsEngine,
    edgeTtsVoice: s.edgeTtsVoice,
    cloudTtsProvider: s.cloudTtsProvider,
    cloudTtsBaseUrl: s.cloudTtsBaseUrl,
    cloudTtsApiKey: s.cloudTtsApiKey,
    cloudTtsModel: s.cloudTtsModel,
    cloudTtsVoice: s.cloudTtsVoice,
    geminiTtsVoice: s.geminiTtsVoice,
    ttsFallbackToCloud: s.ttsFallbackToCloud,
    macTtsVoice: s.macTtsVoice,
    llmProvider: s.llmProvider,
    openaiBaseUrl: s.openaiBaseUrl,
    openaiApiKey: s.openaiApiKey,
    geminiApiKey: s.geminiApiKey,
  };
}

/** 判断异常是否来源于主动 Abort 取消请求。 */
function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: string }).name === 'AbortError';
}

interface UseSpeechConfig {
  settings?: Partial<AppSettings>;
  initialRate?: number;
  initialVoice?: string;
  /** 仅设置页试听时置为 true，日常朗读绝不传含明文 Key 的 settingsOverride。 */
  overrideForPreview?: boolean;
}

/** 多引擎英语语音朗读 Hook：支持会话防竞态、LRU 预取、60s 熔断冷却与 L4 浏览器优选兜底。 */
export function useSpeech(config?: UseSpeechConfig | number, legacyInitialVoice = '') {
  const normalizedConfig: UseSpeechConfig =
    typeof config === 'number'
      ? { initialRate: config, initialVoice: legacyInitialVoice }
      : (config ?? {});

  const settings = normalizedConfig.settings;
  const overrideForPreview = Boolean(normalizedConfig.overrideForPreview);
  const initialRate = normalizedConfig.initialRate ?? settings?.speechRate ?? 1.0;
  const initialVoice = normalizedConfig.initialVoice ?? settings?.speechVoice ?? '';

  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [selectedVoiceURI, setSelectedVoiceURI] = useState<string>(initialVoice);
  const [rate, setRate] = useState<number>(initialRate);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [activeSentenceId, setActiveSentenceId] = useState<string | null>(null);
  const [actualEngine, setActualEngine] = useState<TtsStatusEngine>('browser');
  const [activeEngineLabel, setActiveEngineLabel] = useState<string>('浏览器离线语音');
  const [lastFallbackReason, setLastFallbackReason] = useState<string | null>(null);
  const [circuitOpen, setCircuitOpen] = useState(false);

  const sessionIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const queueRef = useRef<SentenceItem[]>([]);
  const indexRef = useRef<number>(0);
  const rateRef = useRef<number>(rate);
  const voiceRef = useRef<string>(selectedVoiceURI);
  const settingsRef = useRef<Partial<AppSettings> | undefined>(settings);
  const overrideForPreviewRef = useRef<boolean>(overrideForPreview);

  const consecutiveFailuresRef = useRef(0);
  const circuitOpenUntilRef = useRef(0);
  const forceRetryNextRef = useRef(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const prefetchRef = useRef<TtsPrefetchCache<NeuralAudioResult>>(
    createTtsPrefetchCache<NeuralAudioResult>(TTS_PREFETCH_LIMIT)
  );

  rateRef.current = rate;
  voiceRef.current = selectedVoiceURI;
  settingsRef.current = settings;
  overrideForPreviewRef.current = overrideForPreview;

  /** 计算当前设置偏好的后端神经语音引擎；纯浏览器模式返回 null。 */
  const getPreferredNeuralEngine = useCallback((): Exclude<TtsStatusEngine, 'browser'> | null => {
    const s = settingsRef.current;
    if (!s) return null;
    if (s.engineMode === 'cloud_hq') {
      return s.cloudTtsProvider === 'gemini' ? 'cloud_gemini' : 'cloud_openai';
    }
    if (s.engineMode === 'hybrid_saving' && s.hybridTtsEngine !== 'browser') {
      return 'edge';
    }
    return null;
  }, []);

  /** 判断神经语音熔断器是否仍在冷却期内，并同步状态标记。 */
  const isCircuitCoolingDown = useCallback((): boolean => {
    const cooling = Date.now() < circuitOpenUntilRef.current;
    if (!cooling && circuitOpenUntilRef.current !== 0) {
      circuitOpenUntilRef.current = 0;
      consecutiveFailuresRef.current = 0;
      setCircuitOpen(false);
    }
    return cooling;
  }, []);

  /** 记录一次神经语音成功结果并重置熔断计数。 */
  const recordNeuralSuccess = useCallback(() => {
    consecutiveFailuresRef.current = 0;
    circuitOpenUntilRef.current = 0;
    setCircuitOpen(false);
  }, []);

  /** 记录一次非取消类失败，连续失败达到阈值时开启 60 秒熔断冷却。 */
  const recordNeuralFailure = useCallback((reason: string): string => {
    consecutiveFailuresRef.current += 1;
    if (consecutiveFailuresRef.current >= TTS_CIRCUIT_FAIL_THRESHOLD) {
      circuitOpenUntilRef.current = Date.now() + TTS_CIRCUIT_COOLDOWN_MS;
      setCircuitOpen(true);
      return `${reason}；已临时切换浏览器离线语音 60 秒，可点击「重试高清语音」立即恢复`;
    }
    return reason;
  }, []);

  useEffect(() => {
    setRate(initialRate);
    if (audioRef.current) {
      audioRef.current.playbackRate = initialRate;
    }
  }, [initialRate]);

  useEffect(() => {
    if (initialVoice) setSelectedVoiceURI(initialVoice);
  }, [initialVoice]);

  // 引擎、音色、云端通道或鉴权地址变更时清空旧预取缓存并刷新默认展示标签
  useEffect(() => {
    prefetchRef.current.clear();
    const neural = getPreferredNeuralEngine();
    if (!neural) {
      setActualEngine('browser');
      setActiveEngineLabel(formatEngineLabel('browser'));
    } else if (!isCircuitCoolingDown()) {
      setActualEngine(neural);
      setActiveEngineLabel(formatEngineLabel(neural));
    }
  }, [
    settings?.engineMode,
    settings?.hybridTtsEngine,
    settings?.edgeTtsVoice,
    settings?.cloudTtsProvider,
    settings?.cloudTtsVoice,
    settings?.cloudTtsModel,
    settings?.cloudTtsBaseUrl,
    settings?.cloudTtsApiKey,
    settings?.geminiTtsVoice,
    settings?.geminiApiKey,
    settings?.openaiApiKey,
    settings?.openaiBaseUrl,
    settings?.llmProvider,
    settings?.macTtsVoice,
    settings?.ttsFallbackToCloud,
    getPreferredNeuralEngine,
    isCircuitCoolingDown,
  ]);

  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;

    /** 读取浏览器内置语音合成声音列表并按自然度优选英文主播。 */
    const loadVoices = () => {
      const all = window.speechSynthesis.getVoices();
      const sorted = pickPreferredBrowserVoices(all);
      setVoices(sorted);
      if (!voiceRef.current && sorted.length > 0) {
        setSelectedVoiceURI(sorted[0].voiceURI);
      }
    };

    loadVoices();
    window.speechSynthesis.onvoiceschanged = loadVoices;
    return () => {
      window.speechSynthesis.onvoiceschanged = null;
    };
  }, []);

  /** 暂停当前音频播放、解除事件监听并释放临时 ObjectURL 内存。 */
  const cleanupAudio = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.onplay = null;
      audioRef.current.onended = null;
      audioRef.current.onerror = null;
      audioRef.current.src = '';
      audioRef.current = null;
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
  }, []);

  /** 立即作废当前朗读会话、取消在途请求并清空队列与播放态。 */
  const stop = useCallback(() => {
    sessionIdRef.current += 1;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    queueRef.current = [];
    indexRef.current = 0;
    cleanupAudio();
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    setIsLoadingAudio(false);
    setIsSpeaking(false);
    setIsPaused(false);
    setActiveSentenceId(null);
  }, [cleanupAudio]);

  useEffect(() => stop, [stop]);

  /** 手动重置前后端熔断冷却与降级提示，允许用户立即重试高清神经语音。 */
  const retryNeural = useCallback(() => {
    consecutiveFailuresRef.current = 0;
    circuitOpenUntilRef.current = 0;
    forceRetryNextRef.current = true;
    setCircuitOpen(false);
    setLastFallbackReason(null);
    prefetchRef.current.clear();
    const preferred = getPreferredNeuralEngine();
    if (preferred) {
      setActualEngine(preferred);
      setActiveEngineLabel(formatEngineLabel(preferred));
    }
  }, [getPreferredNeuralEngine]);

  /** 根据 URI 或自然度评分挑选最清晰的浏览器内置英文声线。 */
  const pickVoice = useCallback((voiceURI: string) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return null;
    const all = window.speechSynthesis.getVoices();
    const exact = all.find((v) => v.voiceURI === voiceURI);
    if (exact) return exact;
    const sorted = pickPreferredBrowserVoices(all);
    return sorted[0] ?? null;
  }, []);

  /** 解析指定引擎对应的当前主播音色 ID。 */
  const resolveVoiceForEngine = useCallback(
    (engine: Exclude<TtsStatusEngine, 'browser'>): string => {
      const s = settingsRef.current;
      if (engine === 'cloud_gemini') return s?.geminiTtsVoice || 'Kore';
      if (engine === 'cloud_openai') return s?.cloudTtsVoice || 'alloy';
      if (engine === 'mac_neural') return s?.macTtsVoice || '';
      return s?.edgeTtsVoice || 'en-US-AriaNeural';
    },
    []
  );

  /** 通过带 LRU 与失败剔除的缓存拉取神经语音音频流，省略 engine 以启用服务端 L1→L2→L3 自动兜底链。 */
  const fetchAudioResult = useCallback(
    (
      text: string,
      engine: Exclude<TtsStatusEngine, 'browser'>,
      signal: AbortSignal
    ): Promise<NeuralAudioResult> => {
      const s = settingsRef.current;
      const voice = resolveVoiceForEngine(engine);
      const shouldForceRetry = forceRetryNextRef.current;
      if (shouldForceRetry) {
        forceRetryNextRef.current = false;
      }
      /** 发起单次 TTS 音频请求，试听模式下才附带安全配置覆写，手动重试时透传 forceRetry 重置后端熔断器。 */
      const runFetch = (reqSignal: AbortSignal) =>
        api.speakNeural(
          {
            text,
            voice,
            ...(shouldForceRetry ? { forceRetry: true } : {}),
            settingsOverride: overrideForPreviewRef.current
              ? buildPreviewSettingsOverride(s)
              : undefined,
          },
          reqSignal
        );

      // 设置页试听或手动强制重试时直连请求，避免命中旧缓存
      if (overrideForPreviewRef.current || shouldForceRetry) {
        return runFetch(signal);
      }

      const cacheKey = `${engine}::${voice}::${s?.macTtsVoice ?? ''}::${s?.ttsFallbackToCloud ? '1' : '0'}::${text}`;
      return prefetchRef.current.getOrLoad(cacheKey, runFetch, signal);
    },
    [resolveVoiceForEngine]
  );

  /** 使用浏览器内置 Web Speech 分段稳定朗读文本，规避 Chromium 长句超时卡死。 */
  const playWithBrowserUtterance = useCallback(
    (
      text: string,
      sessionId: number,
      onStartCb: () => void,
      onFinishCb: () => void
    ) => {
      if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
        if (sessionIdRef.current === sessionId) onFinishCb();
        return;
      }
      const chunks = splitBrowserUtteranceChunks(text, BROWSER_CHUNK_MAX_LEN);
      if (chunks.length === 0) {
        if (sessionIdRef.current === sessionId) onFinishCb();
        return;
      }

      window.speechSynthesis.cancel();
      const selectedVoice = pickVoice(voiceRef.current);
      let chunkIdx = 0;
      let started = false;

      /** 串行播报下一个浏览器语音分段。 */
      const speakChunk = () => {
        if (sessionIdRef.current !== sessionId) return;
        const part = chunks[chunkIdx];
        if (!part) {
          onFinishCb();
          return;
        }
        const utter = new SpeechSynthesisUtterance(part);
        utter.lang = selectedVoice?.lang || 'en-US';
        utter.rate = rateRef.current;
        if (selectedVoice) utter.voice = selectedVoice;

        let chunkSettled = false;
        /** 幂等推进当前分段至下一段或完成回调。 */
        const settleChunk = () => {
          if (chunkSettled || sessionIdRef.current !== sessionId) return;
          chunkSettled = true;
          chunkIdx += 1;
          speakChunk();
        };

        utter.onstart = () => {
          if (sessionIdRef.current !== sessionId) return;
          if (!started) {
            started = true;
            onStartCb();
          }
        };
        utter.onend = settleChunk;
        utter.onerror = settleChunk;
        window.speechSynthesis.speak(utter);
      };

      speakChunk();
    },
    [pickVoice]
  );

  /** 使用 HTMLAudioElement 播放服务端合成的音频 Blob，并加幂等锁防双重回调。 */
  const playBlobAudio = useCallback(
    (
      blob: Blob,
      sessionId: number,
      onStartCb: () => void,
      onFinishCb: () => void,
      onErrCb: (reason: string) => void
    ) => {
      cleanupAudio();
      const url = URL.createObjectURL(blob);
      audioUrlRef.current = url;
      const audio = new Audio(url);
      audio.playbackRate = rateRef.current;
      audioRef.current = audio;

      let settled = false;
      /** 幂等处理音频解码或播放失败，避免 onerror 与 play().catch 双重触发。 */
      const failOnce = (reason: string) => {
        if (settled || sessionIdRef.current !== sessionId) return;
        settled = true;
        cleanupAudio();
        onErrCb(reason);
      };

      audio.onplay = () => {
        if (sessionIdRef.current !== sessionId) return;
        onStartCb();
      };
      audio.onended = () => {
        if (settled || sessionIdRef.current !== sessionId) return;
        settled = true;
        cleanupAudio();
        onFinishCb();
      };
      audio.onerror = () => {
        failOnce('音频解码失败，已自动切换至浏览器离线语音');
      };

      audio.play().catch((err) => {
        const msg = err instanceof Error ? err.message : '音频播放受阻';
        failOnce(`音频播放失败（${msg}），已自动切换至浏览器离线语音`);
      });
    },
    [cleanupAudio]
  );

  /** 执行浏览器降级朗读并同步界面上的实际引擎与原因提示。 */
  const fallbackToBrowser = useCallback(
    (
      text: string,
      sessionId: number,
      reason: string,
      onStartCb: () => void,
      onFinishCb: () => void
    ) => {
      if (sessionIdRef.current !== sessionId) return;
      setIsLoadingAudio(false);
      setActualEngine('browser');
      setActiveEngineLabel('浏览器语音（降级）');
      setLastFallbackReason(reason);
      playWithBrowserUtterance(text, sessionId, onStartCb, onFinishCb);
    },
    [playWithBrowserUtterance]
  );

  /** 顺序推进并朗读当前队列中的下一条英文句子。 */
  const speakNextInQueue = useCallback(
    (sessionId: number, signal: AbortSignal) => {
      if (sessionIdRef.current !== sessionId) return;
      const item = queueRef.current[indexRef.current];
      if (!item) {
        setIsLoadingAudio(false);
        setIsSpeaking(false);
        setIsPaused(false);
        setActiveSentenceId(null);
        return;
      }

      /** 播放完成当前句子后推进至下一句。 */
      const advance = () => {
        if (sessionIdRef.current !== sessionId) return;
        indexRef.current += 1;
        speakNextInQueue(sessionId, signal);
      };

      const neural = getPreferredNeuralEngine();
      if (!neural) {
        setIsLoadingAudio(false);
        setActualEngine('browser');
        setActiveEngineLabel(formatEngineLabel('browser'));
        setLastFallbackReason(null);
        playWithBrowserUtterance(
          item.text,
          sessionId,
          () => {
            setIsSpeaking(true);
            setIsPaused(false);
            setActiveSentenceId(item.id);
          },
          advance
        );
        return;
      }

      if (isCircuitCoolingDown()) {
        fallbackToBrowser(
          item.text,
          sessionId,
          '高清语音连续异常，正在 60 秒冷却期内自动使用浏览器离线语音（可点击「重试高清语音」）',
          () => {
            setIsSpeaking(true);
            setIsPaused(false);
            setActiveSentenceId(item.id);
          },
          advance
        );
        return;
      }

      setIsLoadingAudio(true);
      setIsSpeaking(true);
      setIsPaused(false);
      setActiveSentenceId(item.id);
      setActualEngine(neural);
      setActiveEngineLabel(formatEngineLabel(neural));

      // 优先全速拉取当前句，拿到音频开播后再静默预取下一句，避免第 2 句抢占连接/带宽拖慢首音
      fetchAudioResult(item.text, neural, signal)
        .then((res) => {
          if (sessionIdRef.current !== sessionId) return;
          recordNeuralSuccess();
          setIsLoadingAudio(false);
          setActualEngine(res.engine);
          setActiveEngineLabel(formatEngineLabel(res.engine));
          setLastFallbackReason(res.fallbackReason ?? null);

          const nextItem = queueRef.current[indexRef.current + 1];
          if (nextItem) {
            fetchAudioResult(nextItem.text, neural, signal).catch(() => {});
          }

          playBlobAudio(
            res.blob,
            sessionId,
            () => {
              setIsSpeaking(true);
              setIsPaused(false);
              setActiveSentenceId(item.id);
            },
            advance,
            (errReason) => {
              const reason = recordNeuralFailure(errReason);
              fallbackToBrowser(
                item.text,
                sessionId,
                reason,
                () => setActiveSentenceId(item.id),
                advance
              );
            }
          );
        })
        .catch((err) => {
          if (sessionIdRef.current !== sessionId || (isAbortError(err) && signal.aborted)) return;
          const baseMsg = err instanceof Error ? err.message : '高清语音请求失败';
          const reason = recordNeuralFailure(baseMsg);
          fallbackToBrowser(
            item.text,
            sessionId,
            reason,
            () => setActiveSentenceId(item.id),
            advance
          );
        });
    },
    [
      fallbackToBrowser,
      fetchAudioResult,
      getPreferredNeuralEngine,
      isCircuitCoolingDown,
      playBlobAudio,
      playWithBrowserUtterance,
      recordNeuralFailure,
      recordNeuralSuccess,
    ]
  );

  /** 启动多句连读队列并创建新的会话 ID 与 AbortController。 */
  const speakSentences = useCallback(
    (sentences: SentenceItem[], startIndex = 0) => {
      stop();
      if (sentences.length === 0) return;
      const sessionId = sessionIdRef.current;
      const controller = new AbortController();
      abortControllerRef.current = controller;
      queueRef.current = sentences;
      indexRef.current = Math.max(0, Math.min(startIndex, sentences.length - 1));
      speakNextInQueue(sessionId, controller.signal);
    },
    [speakNextInQueue, stop]
  );

  /** 朗读单个词句；多句选段或超长单句自动拆句并走连读预取通道，显著缩短首音等待。 */
  const speakSingleText = useCallback(
    (text: string) => {
      const cleaned = text.trim();
      if (!cleaned) return;
      const fastSplitItems = splitSelectionForFastStart(cleaned);
      if (fastSplitItems) {
        speakSentences(fastSplitItems, 0);
        return;
      }

      stop();
      const sessionId = sessionIdRef.current;
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const neural = getPreferredNeuralEngine();
      if (!neural) {
        setIsLoadingAudio(false);
        setActualEngine('browser');
        setActiveEngineLabel(formatEngineLabel('browser'));
        setLastFallbackReason(null);
        playWithBrowserUtterance(
          cleaned,
          sessionId,
          () => {
            setIsSpeaking(true);
            setIsPaused(false);
          },
          () => {
            setIsSpeaking(false);
            setIsPaused(false);
          }
        );
        return;
      }

      if (isCircuitCoolingDown()) {
        fallbackToBrowser(
          cleaned,
          sessionId,
          '高清语音连续异常，正在 60 秒冷却期内自动使用浏览器离线语音（可点击「重试高清语音」）',
          () => {
            setIsSpeaking(true);
            setIsPaused(false);
          },
          () => {
            setIsSpeaking(false);
            setIsPaused(false);
          }
        );
        return;
      }

      setIsLoadingAudio(true);
      setIsSpeaking(true);
      setIsPaused(false);
      setActualEngine(neural);
      setActiveEngineLabel(formatEngineLabel(neural));

      fetchAudioResult(cleaned, neural, controller.signal)
        .then((res) => {
          if (sessionIdRef.current !== sessionId) return;
          recordNeuralSuccess();
          setIsLoadingAudio(false);
          setActualEngine(res.engine);
          setActiveEngineLabel(formatEngineLabel(res.engine));
          setLastFallbackReason(res.fallbackReason ?? null);
          playBlobAudio(
            res.blob,
            sessionId,
            () => {
              setIsSpeaking(true);
              setIsPaused(false);
            },
            () => {
              setIsSpeaking(false);
              setIsPaused(false);
            },
            (errReason) => {
              const reason = recordNeuralFailure(errReason);
              fallbackToBrowser(
                cleaned,
                sessionId,
                reason,
                () => {
                  setIsSpeaking(true);
                  setIsPaused(false);
                },
                () => {
                  setIsSpeaking(false);
                  setIsPaused(false);
                }
              );
            }
          );
        })
        .catch((err) => {
          if (
            sessionIdRef.current !== sessionId ||
            (isAbortError(err) && controller.signal.aborted)
          ) {
            return;
          }
          const baseMsg = err instanceof Error ? err.message : '高清语音请求失败';
          const reason = recordNeuralFailure(baseMsg);
          fallbackToBrowser(
            cleaned,
            sessionId,
            reason,
            () => {
              setIsSpeaking(true);
              setIsPaused(false);
            },
            () => {
              setIsSpeaking(false);
              setIsPaused(false);
            }
          );
        });
    },
    [
      fallbackToBrowser,
      fetchAudioResult,
      getPreferredNeuralEngine,
      isCircuitCoolingDown,
      playBlobAudio,
      playWithBrowserUtterance,
      recordNeuralFailure,
      recordNeuralSuccess,
      speakSentences,
      stop,
    ]
  );

  /** 切换当前朗读音频或系统合成器的暂停/继续状态。 */
  const togglePause = useCallback(() => {
    if (!isSpeaking) return;
    if (audioRef.current) {
      if (audioRef.current.paused) {
        audioRef.current.play().catch(() => {});
        setIsPaused(false);
      } else {
        audioRef.current.pause();
        setIsPaused(true);
      }
      return;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      if (window.speechSynthesis.paused) {
        window.speechSynthesis.resume();
        setIsPaused(false);
      } else {
        window.speechSynthesis.pause();
        setIsPaused(true);
      }
    }
  }, [isSpeaking]);

  /** 实时调节全局语音朗读倍速。 */
  const changeRate = useCallback((nextRate: number) => {
    rateRef.current = nextRate;
    setRate(nextRate);
    if (audioRef.current) {
      audioRef.current.playbackRate = nextRate;
    }
  }, []);

  const supported =
    typeof window !== 'undefined' &&
    ('speechSynthesis' in window || 'Audio' in window);

  return {
    supported,
    voices,
    selectedVoiceURI,
    setSelectedVoiceURI,
    rate,
    setRate: changeRate,
    isSpeaking,
    isPaused,
    isLoadingAudio,
    activeSentenceId,
    actualEngine,
    activeEngineLabel,
    lastFallbackReason,
    circuitOpen,
    retryNeural,
    speakSingleText,
    speakSentences,
    togglePause,
    stop,
  };
}
