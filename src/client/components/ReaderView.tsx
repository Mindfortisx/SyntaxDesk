import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Columns3,
  FileText,
  Globe,
  Info,
  Loader2,
  Maximize2,
  Minimize2,
  NotebookPen,
  Paperclip,
  Pause,
  Pencil,
  Play,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import type {
  AnalysisMode,
  AppSettings,
  DocumentBlock,
  DocumentDetail,
  SentenceGrammar,
  SentenceItem,
  TtsVoicesResponse,
  VocabFilterLevel,
  VocabItem,
} from '../../shared/types.js';
import {
  DEFAULT_SHORTCUT_TOGGLE_SIDEBARS,
  formatShortcutDisplay,
} from '../../shared/shortcuts.js';
import { api } from '../api.js';
import { isLocalLlmConfigured } from '../constants/llmPresets.js';
import { useQuickTranslation } from '../hooks/useQuickTranslation.js';
import { useSpeech } from '../hooks/useSpeech.js';
import { useWorkbenchLayout } from '../hooks/useWorkbenchLayout.js';
import { applyGlossaryTermToWords, extractGlossaryHintsForText } from '../utils/glossary.js';
import { formatGrammarNoteSnippet, formatQuoteSnippet } from '../utils/markdown.js';
import { ArticlePane, type TextSelectionPayload } from './ArticlePane.js';
import { EditDocumentModal } from './EditDocumentModal.js';
import { GrammarPanel } from './GrammarPanel.js';
import { NoteDrawer, type NoteDrawerHandle } from './NoteDrawer.js';
import { RichOriginalPane } from './RichOriginalPane.js';
import { VocabPanel } from './VocabPanel.js';
import { WorkbenchLayoutPopover } from './WorkbenchLayoutPopover.js';
import { WorkbenchStage } from './WorkbenchStage.js';

const LazyPdfDocumentPane = lazy(() =>
  import('./PdfDocumentPane.js').then((mod) => ({ default: mod.PdfDocumentPane }))
);

interface ReaderViewProps {
  document: DocumentDetail;
  settings: AppSettings;
  focusSentenceId: string | null;
  onBackToLibrary: () => void;
  onOpenSettings: () => void;
  onUpdateSettings: (partial: Partial<AppSettings>) => Promise<void>;
  onDocumentUpdated: (doc: DocumentDetail) => Promise<void> | void;
  onSwitchToWebView?: (url: string, doc: DocumentDetail) => void;
  onOpenNotesLibrary?: (noteId?: string) => void;
}

const MODE_DESCRIPTIONS: Array<{
  id: AnalysisMode;
  name: string;
  desc: string;
}> = [
  {
    id: 'light_ondemand',
    name: '轻量默认 + 按需深度',
    desc: '打开即本地词典秒出左栏难词（零 AI 费用）；点击段落/句子或划选时，按需触发 AI 语法详解。',
  },
  {
    id: 'scroll_stream',
    name: '随滚随析',
    desc: '自动追踪当前屏幕正在阅读的段落，左栏随滚动切换当前屏词汇，右栏队列流式加载语法详解。',
  },
  {
    id: 'full_preanalyze',
    name: '整页全量预分析',
    desc: '后台按段落批次顺序预分析当前章全部句子并实时落盘缓存，支持随时暂停与继续。',
  },
  {
    id: 'selection_only',
    name: '纯划选 / 点击触发',
    desc: '默认保持左右栏安静清爽，仅在你鼠标划选或主动点击某句时加载对应词汇与语法。',
  },
];

/** 判断当前是否已配置对应大模型厂商的 API Key（本地模型端点免填 Key）。 */
function hasConfiguredLlmKey(settings: AppSettings): boolean {
  if (isLocalLlmConfigured(settings)) return true;
  return settings.llmProvider === 'gemini'
    ? Boolean(settings.geminiApiKey.trim())
    : Boolean(settings.openaiApiKey.trim());
}

/** 纯净三栏精读工作台主组件：协调左栏词汇、中栏文章、右栏语法语音与底部笔记抽屉。 */
export function ReaderView({
  document,
  settings,
  focusSentenceId,
  onBackToLibrary,
  onOpenSettings,
  onUpdateSettings,
  onDocumentUpdated,
  onSwitchToWebView,
  onOpenNotesLibrary,
}: ReaderViewProps) {
  const chapters = document.chapters ?? [];
  const hasChapters = chapters.length > 1;

  const originalExt = (document.originalFileExt || '').toLowerCase();
  const canViewOriginal = Boolean(
    document.hasOriginalFile && originalExt && originalExt !== '.txt'
  );
  const isPdfOriginal = canViewOriginal && originalExt === '.pdf';
  const isLegacyFileWithoutOriginal =
    document.sourceType === 'file' &&
    !document.hasOriginalFile &&
    /\.(pdf|docx|epub|html?|md|markdown)$/i.test(document.sourceRef);

  const isBookmarkJumpToCleanSentence = Boolean(
    focusSentenceId &&
      !focusSentenceId.startsWith('pdf-page:') &&
      !focusSentenceId.startsWith('rich-ch:')
  );

  const [viewMode, setViewMode] = useState<'original' | 'clean'>(() =>
    canViewOriginal && !isBookmarkJumpToCleanSentence ? 'original' : 'clean'
  );
  const [originalSentences, setOriginalSentences] = useState<SentenceItem[]>([]);
  const [originalSourceHint, setOriginalSourceHint] = useState<string>('');
  const [attachingOriginal, setAttachingOriginal] = useState(false);
  const attachInputRef = useRef<HTMLInputElement | null>(null);
  const prevDocIdRef = useRef(document.id);
  const prevHasOriginalRef = useRef(canViewOriginal);

  useEffect(() => {
    const docChanged = prevDocIdRef.current !== document.id;
    const justAttached = !prevHasOriginalRef.current && canViewOriginal;
    prevDocIdRef.current = document.id;
    prevHasOriginalRef.current = canViewOriginal;

    if (docChanged) {
      setOriginalSentences([]);
      setOriginalSourceHint('');
      setViewMode(canViewOriginal && !isBookmarkJumpToCleanSentence ? 'original' : 'clean');
    } else if (justAttached) {
      setViewMode('original');
    } else if (!canViewOriginal && viewMode === 'original') {
      setViewMode('clean');
    }
  }, [document.id, canViewOriginal, isBookmarkJumpToCleanSentence, viewMode]);

  const effectiveViewMode: 'original' | 'clean' =
    canViewOriginal && viewMode === 'original' ? 'original' : 'clean';

  const findChapterIndexForSentence = useCallback(
    (sid: string | null): number => {
      if (!sid || !hasChapters) return 0;
      const bIdx = document.blocks.findIndex((b) => b.sentences.some((s) => s.id === sid));
      if (bIdx < 0) return 0;
      const cIdx = chapters.findIndex(
        (ch) => bIdx >= ch.startBlockIndex && bIdx <= ch.endBlockIndex
      );
      return cIdx >= 0 ? cIdx : 0;
    },
    [document.blocks, chapters, hasChapters]
  );

  const [chapterIndex, setChapterIndex] = useState<number>(() =>
    findChapterIndexForSentence(focusSentenceId || document.lastSentenceId)
  );

  useEffect(() => {
    setChapterIndex(findChapterIndexForSentence(focusSentenceId || document.lastSentenceId));
  }, [document.id, focusSentenceId, document.lastSentenceId, findChapterIndexForSentence]);

  const currentChapterBlocks = useMemo<DocumentBlock[]>(() => {
    if (!hasChapters) return document.blocks;
    const ch = chapters[chapterIndex] ?? chapters[0];
    if (!ch) return document.blocks;
    return document.blocks.slice(ch.startBlockIndex, ch.endBlockIndex + 1);
  }, [hasChapters, chapters, chapterIndex, document.blocks]);

  const chapterSentences = useMemo<SentenceItem[]>(() => {
    const list: SentenceItem[] = [];
    for (const block of currentChapterBlocks) {
      for (const s of block.sentences) {
        list.push(s);
      }
    }
    return list;
  }, [currentChapterBlocks]);

  const activeSentencePool = useMemo<SentenceItem[]>(() => {
    if (effectiveViewMode === 'original' && originalSentences.length > 0) {
      return originalSentences;
    }
    return chapterSentences;
  }, [effectiveViewMode, originalSentences, chapterSentences]);

  const [filterLevel, setFilterLevel] = useState<VocabFilterLevel>(settings.defaultVocabFilter);
  const [includeMastered, setIncludeMastered] = useState(false);

  const [activeSentence, setActiveSentence] = useState<SentenceItem | null>(() => {
    if (focusSentenceId) {
      return (
        document.blocks
          .flatMap((b) => b.sentences)
          .find((s) => s.id === focusSentenceId) ?? null
      );
    }
    return null;
  });
  const [selection, setSelection] = useState<TextSelectionPayload | null>(null);
  const [highlightedWord, setHighlightedWord] = useState<string | null>(null);
  const [visibleBlockIds, setVisibleBlockIds] = useState<string[]>([]);

  const [words, setWords] = useState<VocabItem[]>([]);
  const [vocabLoading, setVocabLoading] = useState(false);
  const [lookingUpWordKey, setLookingUpWordKey] = useState<string | null>(null);
  const [aiWordsByWord, setAiWordsByWord] = useState<Map<string, VocabItem>>(new Map());

  const [grammarMap, setGrammarMap] = useState<Map<string, SentenceGrammar>>(new Map());
  const [selectionGrammar, setSelectionGrammar] = useState<SentenceGrammar[]>([]);
  const [grammarLoading, setGrammarLoading] = useState(false);
  const [grammarError, setGrammarError] = useState<string | null>(null);
  const [bookmarkedGrammarKeys, setBookmarkedGrammarKeys] = useState<Set<string>>(new Set());

  const [preanalyzePaused, setPreanalyzePaused] = useState(false);
  const [preanalyzeRunning, setPreanalyzeRunning] = useState(false);
  const noteDrawerRef = useRef<NoteDrawerHandle | null>(null);
  const [notesExpanded, setNotesExpanded] = useState(false);
  const [noteDrawerState, setNoteDrawerState] = useState({ visible: false, charCount: 0 });
  const noteShortcutLabel = formatShortcutDisplay(settings.shortcutToggleNotes);
  const sidebarsShortcutLabel = formatShortcutDisplay(
    settings.shortcutToggleSidebars === undefined
      ? DEFAULT_SHORTCUT_TOGGLE_SIDEBARS
      : settings.shortcutToggleSidebars
  );
  const docSourceUrl = /^https?:\/\//i.test(document.sourceRef) ? document.sourceRef : '';
  const [restoredNotice, setRestoredNotice] = useState<string | null>(null);
  const restoredNoticeTimerRef = useRef<number | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(() => {
    const key = `rc_notice_${document.id}`;
    const msg = window.sessionStorage.getItem(key);
    if (msg) window.sessionStorage.removeItem(key);
    return msg;
  });

  const [showModeMenu, setShowModeMenu] = useState(false);
  const [showLayoutMenu, setShowLayoutMenu] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);

  const workbench = useWorkbenchLayout({
    settings,
    notesOpen: notesExpanded,
    onBeforeDockChange: () => noteDrawerRef.current?.flushSave(),
    onEnsureNotesExpanded: () => setNotesExpanded(true),
  });

  const speech = useSpeech({ settings });
  const [ttsVoices, setTtsVoices] = useState<TtsVoicesResponse | null>(null);

  useEffect(() => {
    let active = true;
    api
      .getTtsVoices()
      .then((res) => {
        if (active) setTtsVoices(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // 按当前生效引擎联动右侧音色选择器与持久化字段
  const voiceControl = useMemo(() => {
    if (settings.engineMode === 'cloud_hq') {
      if (settings.cloudTtsProvider === 'gemini') {
        const currentId = settings.geminiTtsVoice || 'Kore';
        const list =
          ttsVoices?.cloudGeminiVoices && ttsVoices.cloudGeminiVoices.length > 0
            ? ttsVoices.cloudGeminiVoices
            : [{ id: currentId, label: currentId, accent: 'US' }];
        return {
          options: list,
          label: '音色选择（Gemini 云端）',
          value: currentId,
          onSelect: (voiceId: string) => void onUpdateSettings({ geminiTtsVoice: voiceId }),
        };
      }
      const currentOpenAi = settings.cloudTtsVoice || 'alloy';
      const rawOpenAi = ttsVoices?.cloudOpenAiVoices ?? ttsVoices?.cloudVoices ?? [];
      const openAiList =
        rawOpenAi.length > 0
          ? rawOpenAi
          : [{ id: currentOpenAi, label: currentOpenAi, accent: 'US' }];
      return {
        options: openAiList,
        label: '音色选择（OpenAI 云端）',
        value: currentOpenAi,
        onSelect: (voiceId: string) => void onUpdateSettings({ cloudTtsVoice: voiceId }),
      };
    }
    if (settings.hybridTtsEngine !== 'browser') {
      const currentEdge = settings.edgeTtsVoice || 'en-US-AriaNeural';
      const rawEdge = ttsVoices?.edgeVoices ?? [];
      const edgeList =
        rawEdge.length > 0
          ? rawEdge
          : [{ id: currentEdge, label: currentEdge, accent: 'US' }];
      return {
        options: edgeList,
        label: '音色选择（Edge 神经）',
        value: currentEdge,
        onSelect: (voiceId: string) => void onUpdateSettings({ edgeTtsVoice: voiceId }),
      };
    }
    return {
      options: undefined,
      label: '音色选择（浏览器离线）',
      value: speech.selectedVoiceURI,
      onSelect: undefined,
    };
  }, [
    settings.engineMode,
    settings.hybridTtsEngine,
    settings.cloudTtsProvider,
    settings.geminiTtsVoice,
    settings.cloudTtsVoice,
    settings.edgeTtsVoice,
    speech.selectedVoiceURI,
    ttsVoices,
    onUpdateSettings,
  ]);
  const quickTranslation = useQuickTranslation(
    selection?.text || activeSentence?.text || null,
    settings.quickTranslateMode ?? 'local_only'
  );
  const glossaryHints = useMemo(
    () => extractGlossaryHintsForText(words, quickTranslation?.sourceText),
    [words, quickTranslation?.sourceText]
  );

  useEffect(() => {
    setFilterLevel(settings.defaultVocabFilter);
  }, [settings.defaultVocabFilter]);

  useEffect(() => {
    if (focusSentenceId) {
      if (focusSentenceId.startsWith('pdf-page:') || focusSentenceId.startsWith('rich-ch:')) {
        return;
      }
      const target =
        document.blocks
          .flatMap((b) => b.sentences)
          .find((s) => s.id === focusSentenceId) ?? null;
      setActiveSentence(target);
      if (!target) {
        setRestoredNotice('原收藏句子在当前正文中已无法定位（可能已被修改或删除）');
      }
    }
  }, [focusSentenceId, document.blocks]);

  /** 切换章节并重置当前选区与临时高亮焦点。 */
  const handleSelectChapter = (idx: number) => {
    const clamped = Math.max(0, Math.min(chapters.length - 1, idx));
    setChapterIndex(clamped);
    setSelection(null);
    setSelectionGrammar([]);
    setActiveSentence(null);
    setVisibleBlockIds([]);
    speech.stop();
  };

  useEffect(() => {
    api
      .listBookmarks({ kind: 'grammar' })
      .then(({ bookmarks }) => {
        setBookmarkedGrammarKeys(new Set(bookmarks.map((b) => b.keyText)));
      })
      .catch(() => {});
  }, [document.id]);

  // Sentences currently visible in viewport (for scroll_stream mode)
  const visibleSentences = useMemo<SentenceItem[]>(() => {
    if (visibleBlockIds.length === 0) {
      return currentChapterBlocks.slice(0, 3).flatMap((b) => b.sentences);
    }
    const visibleSet = new Set(visibleBlockIds);
    return currentChapterBlocks
      .filter((b) => visibleSet.has(b.id))
      .flatMap((b) => b.sentences);
  }, [visibleBlockIds, currentChapterBlocks]);

  // Determine which sentences the left panel focuses on
  const targetSentences = useMemo<SentenceItem[]>(() => {
    if (selection) return selection.sentences;
    if (activeSentence) return [activeSentence];
    if (settings.analysisMode === 'selection_only') return [];
    if (effectiveViewMode === 'original') return originalSentences;
    if (settings.analysisMode === 'scroll_stream') return visibleSentences;
    return chapterSentences;
  }, [
    selection,
    activeSentence,
    settings.analysisMode,
    effectiveViewMode,
    originalSentences,
    visibleSentences,
    chapterSentences,
  ]);

  const selectionLabel = useMemo(() => {
    if (selection) {
      const preview =
        selection.text.length > 24 ? `${selection.text.slice(0, 24)}...` : selection.text;
      return `划选「${preview}」`;
    }
    if (activeSentence) {
      return `已选单句（${activeSentence.text.slice(0, 20)}...）`;
    }
    if (effectiveViewMode === 'original' && originalSourceHint) {
      return `原文档 · ${originalSourceHint}`;
    }
    if (settings.analysisMode === 'scroll_stream') {
      return `随滚定位（当前屏幕 ${visibleSentences.length} 句）`;
    }
    return null;
  }, [
    selection,
    activeSentence,
    effectiveViewMode,
    originalSourceHint,
    settings.analysisMode,
    visibleSentences.length,
  ]);

  const mergeWithCachedAiWords = useCallback(
    (localList: VocabItem[]): VocabItem[] => {
      if (aiWordsByWord.size === 0) return localList;
      return localList.map((lw) => {
        const ai = aiWordsByWord.get(lw.word.toLowerCase()) ?? aiWordsByWord.get(lw.lemma.toLowerCase());
        if (!ai) return lw;
        return {
          ...lw,
          contextMeaning: ai.contextMeaning ?? lw.contextMeaning,
          verbTense: ai.verbTense ?? lw.verbTense,
          pos: ai.pos || lw.pos,
          source: 'merged',
        };
      });
    },
    [aiWordsByWord]
  );

  /** 刷新当前阅读段落或划选区对应的左栏本地词典生词列表。 */
  const refreshLocalVocab = useCallback(async () => {
    if (targetSentences.length === 0) {
      setWords([]);
      return;
    }
    setVocabLoading(true);
    try {
      const res = await api.analyzeLocalVocab(targetSentences, filterLevel, includeMastered);
      setWords(mergeWithCachedAiWords(res.words));
    } finally {
      setVocabLoading(false);
    }
  }, [targetSentences, filterLevel, includeMastered, mergeWithCachedAiWords]);

  useEffect(() => {
    refreshLocalVocab();
  }, [refreshLocalVocab]);

  const recordAiOutputs = useCallback(
    (sentences: SentenceGrammar[], analyzedWords: VocabItem[]) => {
      setGrammarMap((prev) => {
        const next = new Map(prev);
        for (const sg of sentences) {
          next.set(sg.sentenceId, sg);
        }
        return next;
      });
      if (analyzedWords.length > 0) {
        setAiWordsByWord((prev) => {
          const next = new Map(prev);
          for (const w of analyzedWords) {
            if (w.contextMeaning || w.source === 'merged' || w.source === 'ai') {
              next.set(w.word.toLowerCase(), w);
            }
          }
          return next;
        });
      }
    },
    []
  );

  // Top-bar button: progressive batch analysis of current chapter (5 sentences per click)
  const runChapterBatchAnalysis = useCallback(
    async (forceRefresh = false) => {
      setSelection(null);
      setActiveSentence(null);
      setSelectionGrammar([]);

      const pool =
        effectiveViewMode === 'original'
          ? activeSentencePool
          : settings.analysisMode === 'scroll_stream'
            ? visibleSentences
            : chapterSentences;
      const unanalyzed = pool.filter((s) => !grammarMap.has(s.id));
      const sents = forceRefresh
        ? (() => {
            const already = pool.filter((s) => grammarMap.has(s.id));
            return already.length > 0 ? already.slice(-5) : pool.slice(0, 5);
          })()
        : unanalyzed.slice(0, 5);

      if (sents.length === 0) {
        setGrammarError('当前章节句子已全部精析完成，点击右栏 ↻ 按钮可重新解析。');
        return;
      }

      setGrammarLoading(true);
      setGrammarError(null);
      try {
        const res = await api.analyzeDeep({
          documentId: document.id,
          scope: `ch-${chapterIndex}:${sents.map((s) => s.id).join(',')}`,
          sentences: sents,
          filterLevel,
          forceRefresh,
        });
        recordAiOutputs(res.sentences, res.words);
        setWords(res.words);
      } catch (err) {
        setGrammarError(err instanceof Error ? err.message : 'AI 分析失败');
      } finally {
        setGrammarLoading(false);
      }
    },
    [
      settings.analysisMode,
      effectiveViewMode,
      activeSentencePool,
      visibleSentences,
      chapterSentences,
      grammarMap,
      document.id,
      chapterIndex,
      filterLevel,
      recordAiOutputs,
    ]
  );

  // Right-panel button: focused on user selection or clicked sentence only
  const runSelectionAnalysis = useCallback(
    async (forceRefresh = false) => {
      if (!selection && !activeSentence) {
        if (forceRefresh && grammarMap.size > 0) {
          await runChapterBatchAnalysis(true);
          return;
        }
        setGrammarError(
          '请先在文章中划选英文内容或点击某一句，再点「AI 语法精析」；如需按批精析全文，请点击顶部「AI 精析前5句」。'
        );
        return;
      }

      const sents = selection ? selection.sentences : [activeSentence!];
      const scope = selection ? 'selection' : activeSentence!.id;

      setGrammarLoading(true);
      setGrammarError(null);
      try {
        const res = await api.analyzeDeep({
          documentId: document.id,
          scope,
          sentences: sents,
          filterLevel,
          forceRefresh,
        });
        setSelectionGrammar(res.sentences);
        if (!selection && activeSentence) {
          recordAiOutputs(res.sentences, res.words);
        } else {
          recordAiOutputs([], res.words);
        }
        setWords(res.words);
      } catch (err) {
        setGrammarError(err instanceof Error ? err.message : 'AI 分析失败');
      } finally {
        setGrammarLoading(false);
      }
    },
    [
      selection,
      activeSentence,
      grammarMap.size,
      runChapterBatchAnalysis,
      document.id,
      filterLevel,
      recordAiOutputs,
    ]
  );

  const analyzedChapterCount = useMemo(
    () => activeSentencePool.filter((s) => grammarMap.has(s.id)).length,
    [activeSentencePool, grammarMap]
  );

  const topBatchLabel = useMemo(() => {
    if (activeSentencePool.length === 0 || analyzedChapterCount === 0) return 'AI 精析前5句';
    if (analyzedChapterCount < activeSentencePool.length) {
      return `AI 精析下5句 (${analyzedChapterCount}/${activeSentencePool.length})`;
    }
    return `${effectiveViewMode === 'original' ? '当前已析' : '本章已析'} (${analyzedChapterCount}/${activeSentencePool.length})`;
  }, [activeSentencePool.length, analyzedChapterCount, effectiveViewMode]);

  // Mode: scroll_stream — background queue for visible unanalyzed sentences
  const llmConfigured = hasConfiguredLlmKey(settings);
  const scrollInFlightRef = useRef(false);

  // 新用户首次打开内置示范文章且未配置 Key 时，自动选定首句并展示内置离线精析样例
  useEffect(() => {
    if (document.id !== 'sample-deep-reading' || llmConfigured) return;
    if (grammarMap.size > 0 || activeSentence || selection) return;
    const firstSent =
      currentChapterBlocks.find((b) => b.type !== 'h1')?.sentences[0] ?? chapterSentences[0];
    if (!firstSent) return;
    setActiveSentence(firstSent);
    api
      .analyzeDeep({
        documentId: document.id,
        scope: firstSent.id,
        sentences: [firstSent],
        filterLevel,
      })
      .then((res) => {
        recordAiOutputs(res.sentences, res.words);
      })
      .catch(() => {});
  }, [document.id, llmConfigured, chapterSentences, grammarMap.size, activeSentence, selection, filterLevel, recordAiOutputs]);

  useEffect(() => {
    if (settings.analysisMode !== 'scroll_stream') return;
    if (!llmConfigured || selection || activeSentence) return;
    if (visibleSentences.length === 0) return;

    const pending = visibleSentences.filter((s) => !grammarMap.has(s.id)).slice(0, 4);
    if (pending.length === 0) return;

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      if (cancelled || scrollInFlightRef.current) return;
      scrollInFlightRef.current = true;
      setGrammarLoading(true);
      try {
        const res = await api.analyzeDeep({
          documentId: document.id,
          scope: `scroll:${pending.map((p) => p.id).join(',')}`,
          sentences: pending,
          filterLevel,
        });
        if (!cancelled) {
          recordAiOutputs(res.sentences, res.words);
        }
      } catch (err) {
        if (!cancelled) {
          setGrammarError(err instanceof Error ? err.message : '随滚解析失败');
        }
      } finally {
        scrollInFlightRef.current = false;
        if (!cancelled) setGrammarLoading(false);
      }
    }, 650);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    settings.analysisMode,
    llmConfigured,
    selection,
    activeSentence,
    visibleSentences,
    grammarMap,
    document.id,
    filterLevel,
    recordAiOutputs,
  ]);

  // Mode: full_preanalyze — batch sequential pre-analysis of current chapter
  useEffect(() => {
    if (settings.analysisMode !== 'full_preanalyze') {
      setPreanalyzeRunning(false);
      return;
    }
    if (!llmConfigured || preanalyzePaused) {
      setPreanalyzeRunning(false);
      return;
    }

    const unanalyzed = chapterSentences.filter((s) => !grammarMap.has(s.id));
    if (unanalyzed.length === 0) {
      setPreanalyzeRunning(false);
      return;
    }

    let cancelled = false;
    setPreanalyzeRunning(true);

    (async () => {
      const BATCH_SIZE = 4;
      for (let i = 0; i < unanalyzed.length; i += BATCH_SIZE) {
        if (cancelled) break;
        const batch = unanalyzed.slice(i, i + BATCH_SIZE);
        try {
          const res = await api.analyzeDeep({
            documentId: document.id,
            scope: `pre:${batch.map((b) => b.id).join(',')}`,
            sentences: batch,
            filterLevel,
          });
          if (!cancelled) {
            recordAiOutputs(res.sentences, res.words);
          }
        } catch (err) {
          if (!cancelled) {
            setGrammarError(err instanceof Error ? err.message : '预分析中断');
          }
          break;
        }
      }
      if (!cancelled) setPreanalyzeRunning(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [
    settings.analysisMode,
    llmConfigured,
    preanalyzePaused,
    chapterSentences,
    document.id,
    filterLevel,
    recordAiOutputs,
    // Intentionally omit grammarMap so each batch update doesn't tear down and restart the loop
  ]);

  const preanalyzedCount = useMemo(
    () => chapterSentences.filter((s) => grammarMap.has(s.id)).length,
    [chapterSentences, grammarMap]
  );

  const displayedGrammar = useMemo<SentenceGrammar[]>(() => {
    if (selection) {
      return selectionGrammar;
    }
    if (activeSentence) {
      if (selectionGrammar.length > 0) return selectionGrammar;
      const hit = grammarMap.get(activeSentence.id);
      return hit ? [hit] : [];
    }
    const sents =
      settings.analysisMode === 'scroll_stream' ? visibleSentences : chapterSentences;
    const list: SentenceGrammar[] = [];
    for (const s of sents) {
      const hit = grammarMap.get(s.id);
      if (hit) list.push(hit);
    }
    if (list.length > 0) return list;
    return Array.from(grammarMap.values());
  }, [
    selection,
    selectionGrammar,
    activeSentence,
    settings.analysisMode,
    visibleSentences,
    chapterSentences,
    grammarMap,
  ]);

  const targetDescription = useMemo(() => {
    if (selection) return `当前范围：鼠标选中片段（${selection.sentences.length} 句）`;
    if (activeSentence) return '当前范围：已点击单句';
    if (settings.analysisMode === 'scroll_stream') {
      return `随滚随析：当前可视 ${visibleSentences.length} 句`;
    }
    if (settings.analysisMode === 'full_preanalyze') {
      return `全量预分析进度：${preanalyzedCount}/${chapterSentences.length} 句`;
    }
    return '当前范围：按需解析（点击句/划选或点右侧精析）';
  }, [
    selection,
    activeSentence,
    settings.analysisMode,
    visibleSentences.length,
    preanalyzedCount,
    chapterSentences.length,
  ]);

  /** 将划选英文原文作为引用块摘录到底部本文笔记（支持附带页码或章节来源标注）。 */
  const handleQuoteSelection = (text: string, sourceHint?: string) => {
    const titleWithHint = sourceHint ? `${document.title} · ${sourceHint}` : document.title;
    noteDrawerRef.current?.appendSnippet(
      formatQuoteSnippet({
        text,
        documentTitle: titleWithHint,
        sourceUrl: docSourceUrl,
      }),
      '已摘录原文到笔记'
    );
  };

  /** 将 PDF 区域识图生成的 Markdown 片段插入底部本文笔记。 */
  const handleInsertOcrToNote = (markdown: string, modeLabel: string, pageNumber: number) => {
    noteDrawerRef.current?.appendSnippet(
      markdown,
      `已将第 ${pageNumber} 页「${modeLabel}」插入笔记`
    );
  };

  /** 为升级前导入的历史文档补绑本地原始文件，补绑完成后自动切至原文档视图。 */
  const handleAttachOriginalFile = async (file: File | undefined) => {
    if (!file) return;
    setAttachingOriginal(true);
    setGrammarError(null);
    try {
      const { document: updated } = await api.attachOriginalFile(document.id, file);
      await onDocumentUpdated(updated);
      setViewMode('original');
      handleRestoredPosition('已成功关联原文件，已切换至原文档视图');
    } catch (err) {
      setGrammarError(err instanceof Error ? err.message : '关联原文件失败');
    } finally {
      setAttachingOriginal(false);
      if (attachInputRef.current) attachInputRef.current.value = '';
    }
  };

  /** 将选中文本及其免 AI 即时译文一并摘录到底部本文笔记。 */
  const handleQuoteQuickTranslation = (sourceText: string, translatedText: string) => {
    noteDrawerRef.current?.appendSnippet(
      formatQuoteSnippet({
        text: sourceText,
        translation: translatedText,
        documentTitle: document.title,
        sourceUrl: docSourceUrl,
      }),
      '已摘录译文到笔记'
    );
  };

  /** 将 AI 句式结构、语法点与固定搭配转存到底部本文笔记。 */
  const handleSaveGrammarToNote = (sg: SentenceGrammar) => {
    noteDrawerRef.current?.appendSnippet(
      formatGrammarNoteSnippet(sg, {
        documentTitle: document.title,
        sourceUrl: docSourceUrl,
      }),
      '已转存 AI 语法解析到笔记'
    );
  };

  /** 收藏左侧核心生词到复习中心并高亮已收藏状态。 */
  const handleBookmarkWord = async (word: VocabItem) => {
    await api.addBookmark({
      kind: 'word',
      keyText: word.word.toLowerCase(),
      lemma: word.lemma,
      phonetic: word.phonetic,
      verbInfo: word.isVerb && word.verbTense ? word.verbTense : null,
      title: `${word.word}${word.word.toLowerCase() !== word.lemma ? ` (${word.lemma})` : ''}`,
      content: [word.contextMeaning ? `语境：${word.contextMeaning}` : '', word.translation]
        .filter(Boolean)
        .join('\n'),
      sentenceText: word.exampleSentence,
      documentId: document.id,
      documentTitle: document.title,
      sentenceId: word.exampleSentenceId,
    });
    setWords((prev) =>
      prev.map((w) =>
        w.lemma === word.lemma && w.word === word.word ? { ...w, isBookmarked: true } : w
      )
    );
  };

  /** 将生词标为已掌握并在左栏即时隐藏或更新状态。 */
  const handleMarkMastered = async (word: VocabItem) => {
    await api.addMastered(word.lemma, word.word);
    if (includeMastered) {
      setWords((prev) =>
        prev.map((w) => (w.lemma === word.lemma ? { ...w, isMastered: true } : w))
      );
    } else {
      setWords((prev) => prev.filter((w) => w.lemma !== word.lemma));
    }
  };

  /** 单点结合原句调用 AI 查询未收录词或专业缩写的学科含义并沉淀至本机术语库。 */
  const handleLookupWordAI = async (word: VocabItem) => {
    const cardKey = `${word.lemma}-${word.word}`;
    setLookingUpWordKey(cardKey);
    setGrammarError(null);
    try {
      const { term } = await api.lookupTermAI({
        word: word.word,
        sentenceText: word.exampleSentence,
      });
      setWords((prev) => applyGlossaryTermToWords(prev, word, term));
      setHighlightedWord(word.word);
    } catch (err) {
      setGrammarError(err instanceof Error ? err.message : 'AI 查词失败');
    } finally {
      setLookingUpWordKey(null);
    }
  };

  /** 手动编辑并保存专业词汇的精准学科释义至本机术语库，永久防误读。 */
  const handleSaveGlossaryTerm = async (
    word: VocabItem,
    payload: { fullName: string; meaning: string; domain: string }
  ) => {
    const { term } = await api.saveGlossaryTerm({
      termKey: word.lemma || word.word,
      displayTerm: word.word,
      lemma: word.lemma,
      fullName: payload.fullName,
      pos: word.pos,
      meaning: payload.meaning,
      domain: payload.domain,
    });
    setWords((prev) => applyGlossaryTermToWords(prev, word, term));
  };

  /** 收藏句子主干、语法点或固定短语到复习中心。 */
  const handleBookmarkGrammar = async (item: {
    keyText: string;
    title: string;
    content: string;
    sentenceText: string;
    sentenceId: string;
  }) => {
    await api.addBookmark({
      kind: 'grammar',
      keyText: item.keyText,
      title: item.title,
      content: item.content,
      sentenceText: item.sentenceText,
      documentId: document.id,
      documentTitle: document.title,
      sentenceId: item.sentenceId,
    });
    setBookmarkedGrammarKeys((prev) => new Set(prev).add(item.keyText));
  };

  /** 同步保存当前文章阅读进度百分比、最后停留句子与滚动坐标。 */
  const handleProgressChange = useCallback(
    (ratio: number, sentenceId: string | null, scrollY?: number, immediate?: boolean) => {
      if (immediate) {
        api.updateProgressKeepalive(document.id, ratio, sentenceId, scrollY);
      } else {
        api.updateProgress(document.id, ratio, sentenceId, scrollY).catch(() => {});
      }
    },
    [document.id]
  );

  /** 短暂展示阅读记忆恢复提示条并于 2.6 秒后自动收起。 */
  const handleRestoredPosition = useCallback((msg: string) => {
    setRestoredNotice(msg);
    if (restoredNoticeTimerRef.current) window.clearTimeout(restoredNoticeTimerRef.current);
    restoredNoticeTimerRef.current = window.setTimeout(() => {
      setRestoredNotice(null);
    }, 2600);
  }, []);

  const currentModeInfo =
    MODE_DESCRIPTIONS.find((m) => m.id === settings.analysisMode) ?? MODE_DESCRIPTIONS[0];

  return (
    <div className="flex h-[calc(100vh-52px)] flex-col overflow-hidden">
      {/* Sub-header toolbar */}
      <div className="relative z-20 flex flex-wrap items-center justify-between gap-3 border-b border-stone-200 bg-white px-4 py-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={onBackToLibrary}
            className="flex shrink-0 items-center gap-1 rounded-lg border border-stone-200 px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            书架
          </button>
          <h1 className="truncate text-sm font-semibold text-stone-900">{document.title}</h1>
          <span className="hidden shrink-0 text-xs text-stone-400 sm:inline">
            {document.wordCount} 词 · {document.sentenceCount} 句
          </span>
          {canViewOriginal && (
            <div
              className="flex shrink-0 items-center rounded-lg border border-stone-200 bg-stone-100 p-0.5 text-xs"
              role="group"
              aria-label="阅读视图切换"
            >
              <button
                type="button"
                onClick={() => {
                  setSelection(null);
                  setSelectionGrammar([]);
                  setActiveSentence(null);
                  setViewMode('original');
                }}
                className={`flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition ${
                  effectiveViewMode === 'original'
                    ? 'bg-white text-stone-900 shadow-xs'
                    : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                <FileText className="h-3 w-3" />
                原文档
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelection(null);
                  setSelectionGrammar([]);
                  setActiveSentence(null);
                  setViewMode('clean');
                }}
                className={`flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition ${
                  effectiveViewMode === 'clean'
                    ? 'bg-white text-stone-900 shadow-xs'
                    : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                纯净精读
              </button>
            </div>
          )}

          {isLegacyFileWithoutOriginal && (
            <>
              <input
                ref={attachInputRef}
                type="file"
                accept=".pdf,.docx,.epub,.html,.htm,.md,.markdown"
                className="hidden"
                onChange={(e) => void handleAttachOriginalFile(e.target.files?.[0])}
              />
              <button
                type="button"
                disabled={attachingOriginal}
                onClick={() => attachInputRef.current?.click()}
                title="此为旧版本导入的文档，重新选择本地原文件后即可启用原文档阅读（保留全部笔记与生词）"
                className="flex shrink-0 items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-60"
              >
                {attachingOriginal ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Paperclip className="h-3 w-3" />
                )}
                关联原文件
              </button>
            </>
          )}

          {effectiveViewMode === 'clean' && (
            <button
              type="button"
              onClick={() => setShowEditModal(true)}
              title="编辑当前文档标题或正文"
              className="flex shrink-0 items-center gap-1 rounded-lg border border-stone-200 px-2 py-1 text-xs text-stone-600 hover:bg-stone-100 hover:text-stone-900"
            >
              <Pencil className="h-3 w-3" />
              编辑
            </button>
          )}
          {onSwitchToWebView && /^https?:\/\//i.test(document.sourceRef) && (
            <button
              type="button"
              onClick={() => onSwitchToWebView(document.sourceRef, document)}
              title="切换回原网页浏览器视图"
              className="flex shrink-0 items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100"
            >
              <Globe className="h-3 w-3" />
              原网页视图
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {/* Quick analysis mode selector */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setShowModeMenu((v) => !v)}
              className="flex items-center gap-1.5 rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100"
            >
              <Info className="h-3.5 w-3.5 text-amber-700" />
              模式：{currentModeInfo.name}
            </button>

            {showModeMenu && (
              <div className="absolute top-9 right-0 z-30 w-80 rounded-xl border border-stone-200 bg-white p-2 shadow-xl">
                <div className="mb-1.5 px-2 py-1 text-[11px] font-semibold text-stone-500">
                  分析节奏模式切换（含详细说明）
                </div>
                <div className="space-y-1">
                  {MODE_DESCRIPTIONS.map((m) => {
                    const active = settings.analysisMode === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={async () => {
                          setPreanalyzePaused(false);
                          await onUpdateSettings({ analysisMode: m.id });
                          setShowModeMenu(false);
                        }}
                        className={`w-full rounded-lg p-2 text-left transition ${
                          active ? 'bg-amber-50 ring-1 ring-amber-300' : 'hover:bg-stone-50'
                        }`}
                      >
                        <div className="flex items-center justify-between text-xs font-semibold text-stone-900">
                          <span>{m.name}</span>
                          {active && <span className="text-[10px] text-amber-700">当前</span>}
                        </div>
                        <p className="mt-0.5 text-[11px] leading-relaxed text-stone-500">{m.desc}</p>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={workbench.toggleBothSidebars}
            title={
              sidebarsShortcutLabel
                ? `一键隐藏 / 显示双侧栏 (${sidebarsShortcutLabel})`
                : '一键隐藏 / 显示双侧栏'
            }
            className={`flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium transition ${
              workbench.bothSidebarsCollapsed
                ? 'border-amber-300 bg-amber-50 text-amber-900'
                : 'border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
            }`}
          >
            {workbench.bothSidebarsCollapsed ? (
              <Minimize2 className="h-3.5 w-3.5 text-amber-700" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5 text-stone-600" />
            )}
            <span className="hidden sm:inline">
              {workbench.bothSidebarsCollapsed ? '恢复侧栏' : '专注'}
            </span>
          </button>

          <div className="relative">
            <button
              type="button"
              data-layout-trigger="true"
              onClick={() => setShowLayoutMenu((v) => !v)}
              title="自定义词汇/阅读/语法/笔记四栏排放位置与宽幅"
              className={`flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium transition ${
                showLayoutMenu
                  ? 'border-amber-300 bg-amber-50 text-amber-900'
                  : 'border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
              }`}
            >
              <Columns3 className="h-3.5 w-3.5 text-amber-700" />
              <span className="hidden sm:inline">布局</span>
            </button>

            <WorkbenchLayoutPopover
              open={showLayoutMenu}
              onClose={() => setShowLayoutMenu(false)}
              layout={workbench.layout}
              onApplyPreset={workbench.applyPreset}
              onStepPane={workbench.stepPane}
              onMovePane={workbench.movePane}
              onChangeNotesDock={workbench.changeNotesDock}
              onChangeArticleWidth={workbench.setArticleWidthMode}
              onResetLayout={workbench.resetLayout}
            />
          </div>

          <button
            type="button"
            onClick={() => {
              const notesSideCollapsed =
                (workbench.layout.notesDock === 'left' && workbench.layout.leftCollapsed) ||
                (workbench.layout.notesDock === 'right' && workbench.layout.rightCollapsed);
              if (notesExpanded && notesSideCollapsed) {
                workbench.revealNotesSide();
                return;
              }
              noteDrawerRef.current?.toggle();
            }}
            title={
              noteShortcutLabel
                ? `显示/隐藏笔记栏 (${noteShortcutLabel})`
                : '显示/隐藏笔记栏'
            }
            className={`flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium transition ${
              noteDrawerState.visible
                ? 'border-amber-300 bg-amber-50 text-amber-900'
                : 'border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
            }`}
          >
            <NotebookPen className="h-3.5 w-3.5 text-amber-700" />
            <span>笔记</span>
            {noteDrawerState.charCount > 0 && (
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
            )}
            {noteShortcutLabel && (
              <kbd className="hidden rounded bg-white/80 px-1 py-0.2 font-sans text-[10px] text-stone-500 ring-1 ring-stone-200 sm:inline">
                {noteShortcutLabel}
              </kbd>
            )}
          </button>

          <button
            type="button"
            onClick={() =>
              speech.isSpeaking ? speech.stop() : speech.speakSentences(activeSentencePool, 0)
            }
            className="hidden items-center gap-1 rounded-lg bg-stone-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-stone-800 md:flex"
          >
            {speech.isSpeaking ? (
              <>
                <Square className="h-3 w-3" />
                停止朗读
              </>
            ) : (
              <>
                <Play className="h-3 w-3" />
                {effectiveViewMode === 'original'
                  ? isPdfOriginal
                    ? '朗读本页'
                    : '朗读当前'
                  : hasChapters
                    ? '朗读本章'
                    : '全文连读'}
              </>
            )}
          </button>

          <button
            type="button"
            disabled={
              grammarLoading ||
              activeSentencePool.length === 0 ||
              analyzedChapterCount >= activeSentencePool.length
            }
            onClick={() => runChapterBatchAnalysis(false)}
            className="hidden items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-55 lg:flex"
          >
            <Sparkles className="h-3 w-3" />
            {topBatchLabel}
          </button>
        </div>
      </div>

      {/* 首次操作速览轻提示 */}
      {!settings.readerTipsDismissed && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200/80 bg-amber-50/75 px-4 py-1.5 text-[11px] text-amber-950">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="font-semibold text-amber-900">快速上手：</span>
            <span>① 点击任意句子 → 左看音标词性、右看句法拆解</span>
            <span>② 鼠标划选片段 → 局部翻译与摘录</span>
            <span>③ 按 <kbd className="rounded border border-amber-300 bg-white px-1 font-mono text-[10px]">{noteShortcutLabel || '⌘J'}</kbd> → 呼出随读笔记抽屉</span>
          </div>
          <button
            type="button"
            onClick={() => onUpdateSettings({ readerTipsDismissed: true })}
            className="rounded px-1.5 py-0.5 text-[11px] font-medium text-amber-800 hover:bg-amber-200/50"
          >
            知道了
          </button>
        </div>
      )}

      {/* Optional Chapter / Pre-analyze / Import Notice Strip */}
      {((effectiveViewMode === 'clean' && hasChapters) || settings.analysisMode === 'full_preanalyze' || importNotice || restoredNotice || (settings.analysisMode === 'scroll_stream' && !llmConfigured)) && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-200/80 bg-amber-50/45 px-4 py-1.5 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            {effectiveViewMode === 'clean' && hasChapters && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={chapterIndex <= 0}
                  onClick={() => handleSelectChapter(chapterIndex - 1)}
                  className="rounded border border-stone-300 bg-white p-1 text-stone-700 hover:bg-stone-100 disabled:opacity-40"
                  title="上一章"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <select
                  value={chapterIndex}
                  onChange={(e) => handleSelectChapter(Number(e.target.value))}
                  className="max-w-[260px] rounded-lg border border-stone-300 bg-white px-2 py-1 text-xs font-medium text-stone-800 outline-none focus:border-amber-600"
                >
                  {chapters.map((ch, idx) => (
                    <option key={ch.id} value={idx}>
                      {idx + 1}/{chapters.length} · {ch.title}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={chapterIndex >= chapters.length - 1}
                  onClick={() => handleSelectChapter(chapterIndex + 1)}
                  className="rounded border border-stone-300 bg-white p-1 text-stone-700 hover:bg-stone-100 disabled:opacity-40"
                  title="下一章"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {importNotice && (
              <span className="flex items-center gap-1.5 rounded-md bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                {importNotice}
                <button
                  type="button"
                  onClick={() => setImportNotice(null)}
                  className="text-emerald-600 hover:text-emerald-900"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            )}

            {restoredNotice && (
              <span className="rounded-md bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-800">
                {restoredNotice}
              </span>
            )}
          </div>

          {settings.analysisMode === 'full_preanalyze' && (
            <div className="flex items-center gap-2.5">
              {!llmConfigured ? (
                <span className="text-[11px] text-amber-900">
                  未配置大模型 Key，仅展示本地词典与语音；
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    className="ml-1 font-semibold underline"
                  >
                    去配置 Key 开启全量预分析
                  </button>
                </span>
              ) : (
                <>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] font-medium text-stone-700">
                      全量预分析：{preanalyzedCount}/{chapterSentences.length} 句
                    </span>
                    <div className="h-1.5 w-24 overflow-hidden rounded-full bg-stone-200">
                      <div
                        className="h-full bg-amber-600 transition-all"
                        style={{
                          width: `${
                            chapterSentences.length > 0
                              ? Math.round((preanalyzedCount / chapterSentences.length) * 100)
                              : 0
                          }%`,
                        }}
                      />
                    </div>
                  </div>
                  {preanalyzedCount < chapterSentences.length && (
                    <button
                      type="button"
                      onClick={() => setPreanalyzePaused((p) => !p)}
                      className="flex items-center gap-1 rounded border border-stone-300 bg-white px-2 py-0.5 text-[11px] font-medium text-stone-800 hover:bg-stone-100"
                    >
                      {preanalyzePaused || !preanalyzeRunning ? (
                        <>
                          <Play className="h-3 w-3" />
                          继续
                        </>
                      ) : (
                        <>
                          <Pause className="h-3 w-3" />
                          暂停
                        </>
                      )}
                    </button>
                  )}
                </>
              )}
            </div>
          )}

          {settings.analysisMode === 'scroll_stream' && !llmConfigured && (
            <span className="text-[11px] text-amber-900">
              随滚随析已定位当前屏幕词汇；
              <button type="button" onClick={onOpenSettings} className="ml-1 font-semibold underline">
                配置 API Key 后可随滚自动生成语法详解
              </button>
            </span>
          )}
        </div>
      )}

      {/* 弹性工作台主体：支持四栏自由排布、双向滑动折叠与底部/侧栏自动适应笔记本 */}
      <WorkbenchStage
        containerRef={workbench.containerRef}
        layout={workbench.layout}
        sideGroups={workbench.sideGroups}
        widths={workbench.widths}
        visiblePanes={workbench.visiblePanes}
        autoCollapsedPanes={workbench.autoCollapsedPanes}
        hasLeftSidePanes={workbench.hasLeftSidePanes}
        hasRightSidePanes={workbench.hasRightSidePanes}
        isResizing={workbench.isResizing}
        draggingPaneId={workbench.draggingPaneId}
        dragOverPaneId={workbench.dragOverPaneId}
        onStartSplitterDrag={workbench.startSplitterDrag}
        onToggleLeftSidebar={workbench.toggleLeftSidebar}
        onToggleRightSidebar={workbench.toggleRightSidebar}
        onSetDraggingPaneId={workbench.setDraggingPaneId}
        onSetDragOverPaneId={workbench.setDragOverPaneId}
        onMovePane={workbench.movePane}
        renderVocab={(dragHandleProps) => (
          <VocabPanel
            words={words}
            loading={vocabLoading}
            filterLevel={filterLevel}
            onChangeFilter={setFilterLevel}
            includeMastered={includeMastered}
            onToggleIncludeMastered={() => setIncludeMastered((v) => !v)}
            selectionLabel={selectionLabel}
            onClearSelection={() => {
              setSelection(null);
              setSelectionGrammar([]);
              setActiveSentence(null);
              setGrammarError(null);
              window.getSelection()?.removeAllRanges();
            }}
            highlightedWord={highlightedWord}
            onSelectWord={(w) =>
              setHighlightedWord((prev) => (prev === w.word ? null : w.word))
            }
            onSpeakWord={(w) => speech.speakSingleText(w)}
            onBookmarkWord={handleBookmarkWord}
            onMarkMastered={handleMarkMastered}
            onLookupWordAI={handleLookupWordAI}
            onSaveGlossaryTerm={handleSaveGlossaryTerm}
            lookingUpWordKey={lookingUpWordKey}
            dragHandleProps={dragHandleProps}
          />
        )}
        renderReader={() => (
          <div className="h-full w-full min-w-0">
            {effectiveViewMode === 'original' && isPdfOriginal ? (
              <Suspense
                fallback={
                  <div className="flex h-full items-center justify-center gap-2 bg-stone-100 text-xs text-stone-500">
                    <Loader2 className="h-5 w-5 animate-spin text-amber-600" />
                    <span>正在初始化 PDF 阅读引擎...</span>
                  </div>
                }
              >
                <LazyPdfDocumentPane
                  documentId={document.id}
                  documentTitle={document.title}
                  rawUrl={api.getDocumentRawUrl(document.id)}
                  highlightedWord={highlightedWord}
                  lastSavedSentenceId={focusSentenceId || document.lastSentenceId}
                  initialScrollY={focusSentenceId ? 0 : document.lastScrollY ?? 0}
                  initialProgressRatio={focusSentenceId ? 0 : document.progressRatio ?? 0}
                  onRestoredPosition={handleRestoredPosition}
                  onTextSelection={(payload) => {
                    setSelection(payload);
                    setSelectionGrammar([]);
                    setGrammarError(null);
                    setActiveSentence(null);
                  }}
                  onSpeakSelection={(text) => speech.speakSingleText(text)}
                  onDeepAnalyzeSelection={() => runSelectionAnalysis(false)}
                  onQuoteSelection={handleQuoteSelection}
                  onInsertOcrToNote={handleInsertOcrToNote}
                  onOpenSettings={onOpenSettings}
                  onProgressChange={handleProgressChange}
                  onVisiblePageSentencesChange={(pageNum, sents) => {
                    setOriginalSentences(sents);
                    setOriginalSourceHint(`第 ${pageNum} 页`);
                  }}
                />
              </Suspense>
            ) : effectiveViewMode === 'original' ? (
              <RichOriginalPane
                documentId={document.id}
                highlightedWord={highlightedWord}
                lastSavedSentenceId={focusSentenceId || document.lastSentenceId}
                initialScrollY={focusSentenceId ? 0 : document.lastScrollY ?? 0}
                initialProgressRatio={focusSentenceId ? 0 : document.progressRatio ?? 0}
                widthMode={workbench.layout.articleWidthMode}
                onRestoredPosition={handleRestoredPosition}
                onTextSelection={(payload) => {
                  setSelection(payload);
                  setSelectionGrammar([]);
                  setGrammarError(null);
                  setActiveSentence(null);
                }}
                onSpeakSelection={(text) => speech.speakSingleText(text)}
                onDeepAnalyzeSelection={() => runSelectionAnalysis(false)}
                onQuoteSelection={handleQuoteSelection}
                onProgressChange={handleProgressChange}
                onActiveSentencesChange={(sents, chapTitle) => {
                  setOriginalSentences(sents);
                  setOriginalSourceHint(chapTitle || '保真视图');
                }}
              />
            ) : (
              <ArticlePane
                documentId={document.id}
                blocks={currentChapterBlocks}
                activeSentenceId={activeSentence?.id ?? null}
                speakingSentenceId={speech.activeSentenceId}
                highlightedWord={highlightedWord}
                lastSavedSentenceId={focusSentenceId || document.lastSentenceId}
                initialScrollY={focusSentenceId ? 0 : document.lastScrollY ?? 0}
                initialProgressRatio={focusSentenceId ? 0 : document.progressRatio ?? 0}
                onRestoredPosition={handleRestoredPosition}
                onSelectSentence={(sent) => {
                  setSelection(null);
                  setSelectionGrammar([]);
                  setGrammarError(null);
                  setActiveSentence(sent);
                }}
                onTextSelection={(payload) => {
                  setSelection(payload);
                  setSelectionGrammar([]);
                  setGrammarError(null);
                  setActiveSentence(null);
                }}
                onSpeakSelection={(text) => speech.speakSingleText(text)}
                onDeepAnalyzeSelection={() => runSelectionAnalysis(false)}
                onQuoteSelection={handleQuoteSelection}
                onProgressChange={handleProgressChange}
                onVisibleBlockIdsChange={setVisibleBlockIds}
                widthMode={workbench.layout.articleWidthMode}
              />
            )}
          </div>
        )}
        renderGrammar={(dragHandleProps) => (
          <GrammarPanel
            grammarItems={displayedGrammar}
            loading={grammarLoading}
            errorMsg={grammarError}
            targetDescription={targetDescription}
            canAnalyze={activeSentencePool.length > 0}
            hasSelectionOrFocus={Boolean(selection || activeSentence)}
            onAnalyzeCurrent={(force) => runSelectionAnalysis(Boolean(force))}
            analyzeButtonLabel={
              selection ? 'AI 精析选中' : activeSentence ? 'AI 精析此句' : 'AI 语法精析'
            }
            onOpenSettings={onOpenSettings}
            onBookmarkGrammar={handleBookmarkGrammar}
            bookmarkedKeys={bookmarkedGrammarKeys}
            speechSupported={speech.supported}
            engineLabel={speech.activeEngineLabel}
            actualEngine={speech.actualEngine}
            isLoadingAudio={speech.isLoadingAudio}
            lastFallbackReason={speech.lastFallbackReason}
            onRetryNeural={speech.retryNeural}
            voices={speech.voices}
            selectedVoiceURI={speech.selectedVoiceURI}
            onSelectVoice={(uri) => {
              speech.setSelectedVoiceURI(uri);
              void onUpdateSettings({ speechVoice: uri });
            }}
            voiceOptions={voiceControl.options}
            voiceSelectorLabel={voiceControl.label}
            selectedEngineVoice={voiceControl.value}
            onSelectEngineVoice={voiceControl.onSelect}
            rate={speech.rate}
            onChangeRate={(r) => {
              speech.setRate(r);
              void onUpdateSettings({ speechRate: r });
            }}
            isSpeaking={speech.isSpeaking}
            isPaused={speech.isPaused}
            onSpeakAll={() => speech.speakSentences(activeSentencePool, 0)}
            onSpeakTarget={() => {
              if (selection) speech.speakSingleText(selection.text);
              else if (activeSentence) speech.speakSentences([activeSentence], 0);
            }}
            onTogglePause={speech.togglePause}
            onStopSpeech={speech.stop}
            onSpeakSentence={(s) => speech.speakSentences([s], 0)}
            quickTranslation={quickTranslation}
            quickTranslateMode={settings.quickTranslateMode ?? 'local_only'}
            onToggleQuickTranslateMode={(next) => onUpdateSettings({ quickTranslateMode: next })}
            glossaryHints={glossaryHints}
            onQuoteQuickTranslation={handleQuoteQuickTranslation}
            onSaveGrammarToNote={handleSaveGrammarToNote}
            dragHandleProps={dragHandleProps}
            onClickGrammarSentence={(sid) => {
              const found = chapterSentences.find((s) => s.id === sid);
              if (found) {
                setSelection(null);
                setActiveSentence(found);
              }
            }}
          />
        )}
        renderNotes={(dragHandleProps) => (
          <NoteDrawer
            ref={noteDrawerRef}
            documentId={document.id}
            documentTitle={document.title}
            sourceUrl={docSourceUrl}
            toggleShortcut={settings.shortcutToggleNotes}
            dock={workbench.layout.notesDock}
            expanded={notesExpanded}
            onExpandedChange={(open) => {
              setNotesExpanded(open);
              if (open) workbench.revealNotesSide();
            }}
            onChangeDock={workbench.changeNotesDock}
            panelHeaderDragProps={dragHandleProps}
            onOpenNotesLibrary={onOpenNotesLibrary}
            onDrawerStateChange={setNoteDrawerState}
          />
        )}
      />

      {workbench.layout.notesDock === 'bottom' && (
        <NoteDrawer
          ref={noteDrawerRef}
          documentId={document.id}
          documentTitle={document.title}
          sourceUrl={docSourceUrl}
          toggleShortcut={settings.shortcutToggleNotes}
          dock="bottom"
          expanded={notesExpanded}
          onExpandedChange={(open) => {
            setNotesExpanded(open);
            if (open) workbench.revealNotesSide();
          }}
          onChangeDock={workbench.changeNotesDock}
          onOpenNotesLibrary={onOpenNotesLibrary}
          onDrawerStateChange={setNoteDrawerState}
        />
      )}

      {showEditModal && (
        <EditDocumentModal
          document={document}
          onClose={() => setShowEditModal(false)}
          onSaved={async (updated) => {
            setSelection(null);
            setActiveSentence(null);
            setHighlightedWord(null);
            setGrammarMap(new Map());
            setAiWordsByWord(new Map());
            await onDocumentUpdated(updated);
          }}
        />
      )}
    </div>
  );
}
