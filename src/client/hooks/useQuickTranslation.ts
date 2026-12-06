import { useEffect, useRef, useState } from 'react';
import type { QuickTranslateMode } from '../../shared/types.js';
import { api } from '../api.js';

export interface QuickTranslationState {
  sourceText: string;
  translatedText: string;
  engine: string;
  cached: boolean;
  loading: boolean;
  error: string | null;
}

/** 选中文本即时速览/翻译 Hook（支持仅本地词典与允许联网翻译切换，带防抖与竞态保护）。 */
export function useQuickTranslation(
  text: string | null | undefined,
  quickTranslateMode: QuickTranslateMode = 'local_only'
) {
  const [state, setState] = useState<QuickTranslationState | null>(null);
  const reqIdRef = useRef(0);

  useEffect(() => {
    const cleaned = (text ?? '').replace(/\s+/g, ' ').trim();
    if (!cleaned) {
      reqIdRef.current += 1;
      setState(null);
      return;
    }

    const currentReqId = ++reqIdRef.current;
    setState({
      sourceText: cleaned,
      translatedText: '',
      engine: '',
      cached: false,
      loading: true,
      error: null,
    });

    const timer = window.setTimeout(async () => {
      try {
        const res = await api.quickTranslate(cleaned);
        if (reqIdRef.current !== currentReqId) return;
        setState({
          sourceText: cleaned,
          translatedText: res.translation,
          engine: res.engine,
          cached: res.cached,
          loading: false,
          error: null,
        });
      } catch (err) {
        if (reqIdRef.current !== currentReqId) return;
        setState({
          sourceText: cleaned,
          translatedText: '',
          engine: '',
          cached: false,
          loading: false,
          error: err instanceof Error ? err.message : '翻译失败',
        });
      }
    }, 180);

    return () => {
      window.clearTimeout(timer);
    };
  }, [text, quickTranslateMode]);

  return state;
}
