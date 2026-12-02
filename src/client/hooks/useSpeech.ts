import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppSettings, SentenceItem } from '../../shared/types.js';
import { api } from '../api.js';

interface UseSpeechConfig {
  settings?: Partial<AppSettings>;
  initialRate?: number;
  initialVoice?: string;
}

/** 多引擎英语语音朗读 Hook：支持 Edge 神经语音、云端 TTS、预取缓冲与浏览器降级。 */
export function useSpeech(config?: UseSpeechConfig | number, legacyInitialVoice = '') {
  const normalizedConfig: UseSpeechConfig =
    typeof config === 'number'
      ? { initialRate: config, initialVoice: legacyInitialVoice }
      : (config ?? {});

  const settings = normalizedConfig.settings;
  const initialRate = normalizedConfig.initialRate ?? settings?.speechRate ?? 1.0;
  const initialVoice = normalizedConfig.initialVoice ?? settings?.speechVoice ?? '';

  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [selectedVoiceURI, setSelectedVoiceURI] = useState<string>(initialVoice);
  const [rate, setRate] = useState<number>(initialRate);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [activeSentenceId, setActiveSentenceId] = useState<string | null>(null);
  const [activeEngineLabel, setActiveEngineLabel] = useState<string>('浏览器语音');

  const queueRef = useRef<SentenceItem[]>([]);
  const indexRef = useRef<number>(0);
  const cancelledRef = useRef<boolean>(false);
  const rateRef = useRef<number>(rate);
  const voiceRef = useRef<string>(selectedVoiceURI);
  const settingsRef = useRef<Partial<AppSettings> | undefined>(settings);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const prefetchRef = useRef<Map<string, Promise<Blob>>>(new Map());

  rateRef.current = rate;
  voiceRef.current = selectedVoiceURI;
  settingsRef.current = settings;

  /** 判断当前设置是否应当使用神经语音引擎并返回对应引擎名。 */
  const shouldUseNeural = useCallback((): 'edge' | 'cloud_openai' | null => {
    const s = settingsRef.current;
    if (!s) return null;
    if (s.engineMode === 'cloud_hq') return 'cloud_openai';
    if (s.engineMode === 'hybrid_saving' && s.hybridTtsEngine !== 'browser') return 'edge';
    return null;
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

  useEffect(() => {
    const neural = shouldUseNeural();
    if (neural === 'cloud_openai') setActiveEngineLabel('云端高清 TTS');
    else if (neural === 'edge') setActiveEngineLabel('Edge 神经语音');
    else setActiveEngineLabel('浏览器离线语音');
  }, [settings?.engineMode, settings?.hybridTtsEngine, shouldUseNeural]);

  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;

    /** 读取浏览器内置语音合成声音列表并优选英文主播。 */
    const loadVoices = () => {
      const all = window.speechSynthesis.getVoices();
      const english = all.filter((v) => v.lang.toLowerCase().startsWith('en'));
      const list = english.length > 0 ? english : all;
      setVoices(list);
      if (!voiceRef.current && list.length > 0) {
        const preferred =
          list.find((v) => /Samantha|Daniel|Google US English|Karen|Alex/i.test(v.name)) ??
          list[0];
        if (preferred) setSelectedVoiceURI(preferred.voiceURI);
      }
    };

    loadVoices();
    window.speechSynthesis.onvoiceschanged = loadVoices;
    return () => {
      window.speechSynthesis.onvoiceschanged = null;
    };
  }, []);

  /** 暂停当前音频播放并释放临时 ObjectURL 内存。 */
  const cleanupAudio = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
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

  /** 立即停止所有朗读队列并重置播放态与句内高亮。 */
  const stop = useCallback(() => {
    cancelledRef.current = true;
    queueRef.current = [];
    indexRef.current = 0;
    prefetchRef.current.clear();
    cleanupAudio();
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    setIsSpeaking(false);
    setIsPaused(false);
    setActiveSentenceId(null);
  }, [cleanupAudio]);

  useEffect(() => stop, [stop]);

  /** 根据 URI 或默认英文语种挑选浏览器内置语音合成发音人。 */
  const pickVoice = useCallback((voiceURI: string) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return null;
    const all = window.speechSynthesis.getVoices();
    return (
      all.find((v) => v.voiceURI === voiceURI) ??
      all.find((v) => v.lang.toLowerCase().startsWith('en')) ??
      null
    );
  }, []);

  const fetchAudioBlob = useCallback(
    (text: string, engine: 'edge' | 'cloud_openai'): Promise<Blob> => {
      const s = settingsRef.current;
      const voice =
        engine === 'cloud_openai'
          ? s?.cloudTtsVoice || 'alloy'
          : s?.edgeTtsVoice || 'en-US-AriaNeural';
      const cacheKey = `${engine}::${voice}::${text}`;
      const existing = prefetchRef.current.get(cacheKey);
      if (existing) return existing;

      const promise = api
        .speakNeural({
          text,
          engine,
          voice,
          settingsOverride: s,
        })
        .then((res) => res.blob);

      prefetchRef.current.set(cacheKey, promise);
      return promise;
    },
    []
  );

  const playWithBrowserUtterance = useCallback(
    (text: string, onStartCb: () => void, onFinishCb: () => void) => {
      if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
        onFinishCb();
        return;
      }
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = 'en-US';
      utter.rate = rateRef.current;
      const voice = pickVoice(voiceRef.current);
      if (voice) utter.voice = voice;

      utter.onstart = () => {
        if (!cancelledRef.current) onStartCb();
      };
      utter.onend = () => {
        if (!cancelledRef.current) onFinishCb();
      };
      utter.onerror = () => {
        if (!cancelledRef.current) onFinishCb();
      };
      window.speechSynthesis.speak(utter);
    },
    [pickVoice]
  );

  const playBlobAudio = useCallback(
    (blob: Blob, onStartCb: () => void, onFinishCb: () => void, onErrCb: () => void) => {
      cleanupAudio();
      const url = URL.createObjectURL(blob);
      audioUrlRef.current = url;
      const audio = new Audio(url);
      audio.playbackRate = rateRef.current;
      audioRef.current = audio;

      audio.onplay = () => {
        if (!cancelledRef.current) onStartCb();
      };
      audio.onended = () => {
        if (!cancelledRef.current) onFinishCb();
      };
      audio.onerror = () => {
        if (!cancelledRef.current) onErrCb();
      };

      audio.play().catch(() => {
        if (!cancelledRef.current) onErrCb();
      });
    },
    [cleanupAudio]
  );

  const speakSingleText = useCallback(
    (text: string) => {
      stop();
      const cleaned = text.trim();
      if (!cleaned) return;
      cancelledRef.current = false;

      const neural = shouldUseNeural();
      if (!neural) {
        setActiveEngineLabel('浏览器离线语音');
        playWithBrowserUtterance(
          cleaned,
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

      setIsSpeaking(true);
      setIsPaused(false);
      setActiveEngineLabel(neural === 'cloud_openai' ? '云端高清 TTS' : 'Edge 神经语音');

      fetchAudioBlob(cleaned, neural)
        .then((blob) => {
          if (cancelledRef.current) return;
          playBlobAudio(
            blob,
            () => {
              setIsSpeaking(true);
              setIsPaused(false);
            },
            () => {
              setIsSpeaking(false);
              setIsPaused(false);
            },
            () => {
              setActiveEngineLabel('浏览器语音（降级）');
              playWithBrowserUtterance(
                cleaned,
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
        .catch(() => {
          if (cancelledRef.current) return;
          setActiveEngineLabel('浏览器语音（降级）');
          playWithBrowserUtterance(
            cleaned,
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
    [fetchAudioBlob, playBlobAudio, playWithBrowserUtterance, shouldUseNeural, stop]
  );

  /** 顺序推进并朗读队列中的下一条英文句子。 */
  const speakNextInQueue = useCallback(() => {
    if (cancelledRef.current) return;
    const item = queueRef.current[indexRef.current];
    if (!item) {
      setIsSpeaking(false);
      setIsPaused(false);
      setActiveSentenceId(null);
      return;
    }

    /** 播放下一句朗读队列中的句子。 */
    const advance = () => {
      if (cancelledRef.current) return;
      indexRef.current += 1;
      speakNextInQueue();
    };

    const neural = shouldUseNeural();
    if (!neural) {
      setActiveEngineLabel('浏览器离线语音');
      playWithBrowserUtterance(
        item.text,
        () => {
          setIsSpeaking(true);
          setIsPaused(false);
          setActiveSentenceId(item.id);
        },
        advance
      );
      return;
    }

    setIsSpeaking(true);
    setIsPaused(false);
    setActiveSentenceId(item.id);
    setActiveEngineLabel(neural === 'cloud_openai' ? '云端高清 TTS' : 'Edge 神经语音');

    // Prefetch next sentence audio in background
    const nextItem = queueRef.current[indexRef.current + 1];
    if (nextItem) {
      fetchAudioBlob(nextItem.text, neural).catch(() => {});
    }

    fetchAudioBlob(item.text, neural)
      .then((blob) => {
        if (cancelledRef.current) return;
        playBlobAudio(
          blob,
          () => {
            setIsSpeaking(true);
            setIsPaused(false);
            setActiveSentenceId(item.id);
          },
          advance,
          () => {
            setActiveEngineLabel('浏览器语音（降级）');
            playWithBrowserUtterance(
              item.text,
              () => setActiveSentenceId(item.id),
              advance
            );
          }
        );
      })
      .catch(() => {
        if (cancelledRef.current) return;
        setActiveEngineLabel('浏览器语音（降级）');
        playWithBrowserUtterance(
          item.text,
          () => setActiveSentenceId(item.id),
          advance
        );
      });
  }, [fetchAudioBlob, playBlobAudio, playWithBrowserUtterance, shouldUseNeural]);

  const speakSentences = useCallback(
    (sentences: SentenceItem[], startIndex = 0) => {
      stop();
      if (sentences.length === 0) return;

      cancelledRef.current = false;
      queueRef.current = sentences;
      indexRef.current = Math.max(0, Math.min(startIndex, sentences.length - 1));
      speakNextInQueue();
    },
    [speakNextInQueue, stop]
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
    activeSentenceId,
    activeEngineLabel,
    speakSingleText,
    speakSentences,
    togglePause,
    stop,
  };
}
