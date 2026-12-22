import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookmarkPlus,
  BookOpen,
  Check,
  Columns3,
  Globe,
  Info,
  Loader2,
  Maximize2,
  Minimize2,
  NotebookPen,
  Play,
  RotateCw,
  ScanText,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import type {
  AnalysisMode,
  AppSettings,
  DocWebPoint,
  DocumentDetail,
  RegionOcrMode,
  RegionOcrResult,
  SentenceGrammar,
  SentenceItem,
  TtsVoicesResponse,
  VocabFilterLevel,
  VocabItem,
  WebScrollPoint,
} from '../../shared/types.js';
import { detectAntiBotChallengeText } from '../../shared/antiBot.js';
import {
  DEFAULT_SHORTCUT_REGION_OCR,
  DEFAULT_SHORTCUT_TOGGLE_LEFT_SIDEBAR,
  DEFAULT_SHORTCUT_TOGGLE_RIGHT_SIDEBAR,
  DEFAULT_SHORTCUT_TOGGLE_SIDEBARS,
  formatShortcutDisplay,
  matchesShortcut,
} from '../../shared/shortcuts.js';
import { api } from '../api.js';
import { useQuickTranslation } from '../hooks/useQuickTranslation.js';
import { useSpeech } from '../hooks/useSpeech.js';
import { useWorkbenchLayout } from '../hooks/useWorkbenchLayout.js';
import { applyGlossaryTermToWords, extractGlossaryHintsForText } from '../utils/glossary.js';
import {
  extractNoteSiteKey,
  formatGrammarNoteSnippet,
  formatQuoteSnippet,
} from '../utils/markdown.js';
import type { ElectronWebviewElement } from '../vite-env.d.ts';
import { GrammarPanel } from './GrammarPanel.js';
import { NoteDrawer, type NoteDrawerHandle } from './NoteDrawer.js';
import { VocabPanel } from './VocabPanel.js';
import {
  type RegionRect,
  type RegionSnapshot,
  WebRegionOcrOverlay,
} from './WebRegionOcrOverlay.js';
import { WorkbenchLayoutPopover } from './WorkbenchLayoutPopover.js';
import { WorkbenchStage } from './WorkbenchStage.js';

interface WebBrowserReaderProps {
  initialUrl: string;
  linkedDoc: DocumentDetail | null;
  settings: AppSettings;
  webScrollMap?: Record<string, WebScrollPoint>;
  docWebPoint?: DocWebPoint | null;
  onWebUrlChange?: (url: string) => void;
  onWebScrollSave?: (url: string, scrollY: number, scrollRatio: number) => void;
  onDocWebUpdate?: (
    documentId: string,
    url: string,
    scrollY: number,
    scrollRatio: number,
    pageTitle?: string,
    totalPages?: number
  ) => void;
  onBackToLibrary: () => void;
  onOpenSettings: () => void;
  onUpdateSettings: (partial: Partial<AppSettings>) => Promise<void>;
  onSwitchToPureReader?: (doc: DocumentDetail) => void;
  onDocumentSaved?: (doc: DocumentDetail) => Promise<void> | void;
  onOpenNotesLibrary?: (noteId?: string) => void;
}

interface WebviewPageContentPayload {
  url: string;
  title: string;
  paragraphs: string[];
  siteTotalPages?: number;
}

interface WebviewSelectionPayload {
  text: string;
  contextText: string;
  url: string;
  title: string;
}

const sentenceSegmenter = new Intl.Segmenter('en', { granularity: 'sentence' });

/** 将从 webview 抽取的纯文本段落切分为带唯一 ID 的英文句子数组。 */
function splitParagraphsToSentences(paragraphs: string[]): SentenceItem[] {
  const result: SentenceItem[] = [];
  paragraphs.forEach((p, pIdx) => {
    const cleaned = p.replace(/\s+/g, ' ').trim();
    if (!cleaned) return;
    const blockId = `wp-${pIdx + 1}`;
    let sIdx = 0;
    for (const seg of sentenceSegmenter.segment(cleaned)) {
      const s = seg.segment.trim();
      if (!s || !/[a-zA-Z]/.test(s)) continue;
      sIdx += 1;
      result.push({
        id: `${blockId}-s${sIdx}`,
        blockId,
        text: s,
      });
    }
  });
  return result;
}

/** 补全用户输入网址的默认 https:// 协议前缀。 */
function normalizeUserUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

/** 去掉网址末尾的 #hash 锚点片段，用于模糊匹配同一页面的滚动记忆点。 */
function normalizeWebScrollKey(url: string): string {
  if (!url) return '';
  try {
    const u = new URL(url);
    u.hash = '';
    return u.toString();
  } catch {
    const idx = url.indexOf('#');
    return idx >= 0 ? url.slice(0, idx) : url;
  }
}

/** 桌面端原网页伴读工作台：内嵌真实 Electron webview 浏览器并联动左右两栏与底部笔记抽屉。 */
export function WebBrowserReader({
  initialUrl,
  linkedDoc: initialLinkedDoc,
  settings,
  webScrollMap,
  docWebPoint,
  onWebUrlChange,
  onWebScrollSave,
  onDocWebUpdate,
  onBackToLibrary,
  onOpenSettings,
  onUpdateSettings,
  onSwitchToPureReader,
  onDocumentSaved,
  onOpenNotesLibrary,
}: WebBrowserReaderProps) {
  const webviewRef = useRef<ElectronWebviewElement | null>(null);
  const webviewWrapRef = useRef<HTMLDivElement | null>(null);
  const isDesktop = typeof window !== 'undefined' && Boolean(window.syntaxdeskDesktop?.isElectron);
  const restoredUrlsRef = useRef<Set<string>>(new Set());
  const webScrollMapRef = useRef(webScrollMap);
  webScrollMapRef.current = webScrollMap;
  const docWebPointRef = useRef(docWebPoint);
  docWebPointRef.current = docWebPoint;
  const onWebUrlChangeRef = useRef(onWebUrlChange);
  onWebUrlChangeRef.current = onWebUrlChange;
  const onWebScrollSaveRef = useRef(onWebScrollSave);
  onWebScrollSaveRef.current = onWebScrollSave;
  const onDocWebUpdateRef = useRef(onDocWebUpdate);
  onDocWebUpdateRef.current = onDocWebUpdate;
  // 仅用于控制 <webview> 首次挂载时的 src，避免实时 URL 变动触发 React 重设 src 属性引起 ERR_ABORTED(-3)
  const [webviewInitialSrc, setWebviewInitialSrc] = useState(initialUrl);
  const activeUrlRef = useRef(initialUrl);
  const [linkedDoc, setLinkedDoc] = useState<DocumentDetail | null>(initialLinkedDoc);
  const linkedDocRef = useRef(linkedDoc);
  linkedDocRef.current = linkedDoc;
  const [currentUrl, setCurrentUrl] = useState(initialUrl);
  const [addressInput, setAddressInput] = useState(initialUrl);
  const [pageTitle, setPageTitle] = useState(initialLinkedDoc?.title || initialUrl);
  const pageTitleRef = useRef(pageTitle);
  pageTitleRef.current = pageTitle;
  const latestScrollRef = useRef<{ url: string; scrollY: number; scrollRatio: number }>({
    url: initialUrl,
    scrollY: 0,
    scrollRatio: 0,
  });
  const siteTotalPagesRef = useRef<number | undefined>(docWebPoint?.totalPages);
  if (docWebPoint?.totalPages && docWebPoint.totalPages > (siteTotalPagesRef.current ?? 0)) {
    siteTotalPagesRef.current = docWebPoint.totalPages;
  }
  const [isLoadingPage, setIsLoadingPage] = useState(Boolean(initialUrl));
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);

  const [paragraphs, setParagraphs] = useState<string[]>([]);
  const [webSelection, setWebSelection] = useState<WebviewSelectionPayload | null>(null);
  const [highlightedWord, setHighlightedWord] = useState<string | null>(null);

  const [filterLevel, setFilterLevel] = useState<VocabFilterLevel>(settings.defaultVocabFilter);
  const [includeMastered, setIncludeMastered] = useState(false);
  const [words, setWords] = useState<VocabItem[]>([]);
  const [vocabLoading, setVocabLoading] = useState(false);
  const [lookingUpWordKey, setLookingUpWordKey] = useState<string | null>(null);

  const [pageGrammarMap, setPageGrammarMap] = useState<Map<string, SentenceGrammar>>(new Map());
  const [selectionGrammar, setSelectionGrammar] = useState<SentenceGrammar[]>([]);
  const [grammarLoading, setGrammarLoading] = useState(false);
  const [grammarError, setGrammarError] = useState<string | null>(null);
  const [bookmarkedGrammarKeys, setBookmarkedGrammarKeys] = useState<Set<string>>(new Set());

  const [showModeMenu, setShowModeMenu] = useState(false);
  const [showLayoutMenu, setShowLayoutMenu] = useState(false);
  const [savingSnapshot, setSavingSnapshot] = useState(false);
  const [snapshotNotice, setSnapshotNotice] = useState<string | null>(null);
  const [scrollRestoreNotice, setScrollRestoreNotice] = useState<string | null>(null);
  const restoreNoticeTimerRef = useRef<number | null>(null);
  const docProgressTimerRef = useRef<number | null>(null);
  const latestDocProgressRef = useRef<{ docId: string; scrollY: number; scrollRatio: number } | null>(
    null
  );

  const [isDraggingNoteDrawer, setIsDraggingNoteDrawer] = useState(false);
  const syncedPlaceholderRef = useRef<string | null>(null);
  const noteDrawerRef = useRef<NoteDrawerHandle | null>(null);
  const [notesExpanded, setNotesExpanded] = useState(false);
  const [noteDrawerState, setNoteDrawerState] = useState({ visible: false, charCount: 0 });

  const [isSelectingRegion, setIsSelectingRegion] = useState(false);
  const [regionSnapshot, setRegionSnapshot] = useState<RegionSnapshot | null>(null);
  const [regionMode, setRegionMode] = useState<RegionOcrMode>('fast-text');
  const [regionResultCache, setRegionResultCache] = useState<
    Partial<Record<RegionOcrMode, RegionOcrResult>>
  >({});
  const regionResultCacheRef = useRef(regionResultCache);
  regionResultCacheRef.current = regionResultCache;
  const [regionLoading, setRegionLoading] = useState(false);
  const [regionError, setRegionError] = useState<string | null>(null);
  const regionRequestSeqRef = useRef(0);

  const workbench = useWorkbenchLayout({
    settings,
    notesOpen: notesExpanded,
    onBeforeDockChange: () => noteDrawerRef.current?.flushSave(),
    onEnsureNotesExpanded: () => setNotesExpanded(true),
  });
  const workbenchActionsRef = useRef({
    toggleBothSidebars: workbench.toggleBothSidebars,
    toggleLeftSidebar: workbench.toggleLeftSidebar,
    toggleRightSidebar: workbench.toggleRightSidebar,
    revealNotesSideIfCollapsed: () => {
      if (
        notesExpanded &&
        ((workbench.layout.notesDock === 'left' && workbench.layout.leftCollapsed) ||
          (workbench.layout.notesDock === 'right' && workbench.layout.rightCollapsed))
      ) {
        workbench.revealNotesSide();
        return true;
      }
      return false;
    },
    toggleRegionSelect: () => {
      if (!isDesktop || !webviewInitialSrc) return;
      setIsSelectingRegion((v) => !v);
    },
  });
  workbenchActionsRef.current = {
    toggleBothSidebars: workbench.toggleBothSidebars,
    toggleLeftSidebar: workbench.toggleLeftSidebar,
    toggleRightSidebar: workbench.toggleRightSidebar,
    revealNotesSideIfCollapsed: () => {
      if (
        notesExpanded &&
        ((workbench.layout.notesDock === 'left' && workbench.layout.leftCollapsed) ||
          (workbench.layout.notesDock === 'right' && workbench.layout.rightCollapsed))
      ) {
        workbench.revealNotesSide();
        return true;
      }
      return false;
    },
    toggleRegionSelect: () => {
      if (!isDesktop || !webviewInitialSrc) return;
      setIsSelectingRegion((v) => !v);
    },
  };

  const resolvedSidebarsShortcut =
    settings.shortcutToggleSidebars === undefined
      ? DEFAULT_SHORTCUT_TOGGLE_SIDEBARS
      : settings.shortcutToggleSidebars;
  const resolvedLeftSidebarShortcut =
    settings.shortcutToggleLeftSidebar === undefined
      ? DEFAULT_SHORTCUT_TOGGLE_LEFT_SIDEBAR
      : settings.shortcutToggleLeftSidebar;
  const resolvedRightSidebarShortcut =
    settings.shortcutToggleRightSidebar === undefined
      ? DEFAULT_SHORTCUT_TOGGLE_RIGHT_SIDEBAR
      : settings.shortcutToggleRightSidebar;

  const shortcutsRef = useRef({
    toggleNotes: settings.shortcutToggleNotes,
    toggleSidebars: resolvedSidebarsShortcut,
    toggleLeftSidebar: resolvedLeftSidebarShortcut,
    toggleRightSidebar: resolvedRightSidebarShortcut,
    regionOcr: DEFAULT_SHORTCUT_REGION_OCR,
  });
  const noteShortcutLabel = formatShortcutDisplay(settings.shortcutToggleNotes);
  const sidebarsShortcutLabel = formatShortcutDisplay(resolvedSidebarsShortcut);
  const regionOcrShortcutLabel = formatShortcutDisplay(DEFAULT_SHORTCUT_REGION_OCR);

  /** 将宿主配置的快捷键同步下发给内嵌 webview 预加载脚本。 */
  const syncShortcutsToWebview = useCallback(() => {
    try {
      webviewRef.current?.send('rc:set-shortcuts', shortcutsRef.current);
    } catch {
      // webview 尚未就绪时静默忽略
    }
  }, []);

  useEffect(() => {
    shortcutsRef.current = {
      toggleNotes: settings.shortcutToggleNotes,
      toggleSidebars: resolvedSidebarsShortcut,
      toggleLeftSidebar: resolvedLeftSidebarShortcut,
      toggleRightSidebar: resolvedRightSidebarShortcut,
      regionOcr: DEFAULT_SHORTCUT_REGION_OCR,
    };
    syncShortcutsToWebview();
  }, [
    resolvedLeftSidebarShortcut,
    resolvedRightSidebarShortcut,
    resolvedSidebarsShortcut,
    settings.shortcutToggleNotes,
    syncShortcutsToWebview,
  ]);

  // 宿主聚焦时监听原网页框选识图快捷键（如 Cmd+Shift+X）
  useEffect(() => {
    /** 在宿主页面内响应伴读框选识图快捷键，跳过可编辑输入框以免打断正常打字。 */
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      if (matchesShortcut(e, DEFAULT_SHORTCUT_REGION_OCR)) {
        if (!isDesktop || !webviewInitialSrc) return;
        e.preventDefault();
        e.stopPropagation();
        setIsSelectingRegion((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isDesktop, webviewInitialSrc]);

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
    webSelection?.text || null,
    settings.quickTranslateMode ?? 'local_only'
  );
  const glossaryHints = useMemo(
    () => extractGlossaryHintsForText(words, quickTranslation?.sourceText),
    [words, quickTranslation?.sourceText]
  );

  useEffect(() => {
    setLinkedDoc(initialLinkedDoc);
  }, [initialLinkedDoc]);

  useEffect(() => {
    setFilterLevel(settings.defaultVocabFilter);
  }, [settings.defaultVocabFilter]);

  useEffect(() => {
    if (!initialUrl) {
      activeUrlRef.current = '';
      setWebviewInitialSrc('');
      setCurrentUrl('');
      setAddressInput('');
      setPageTitle('');
      setIsLoadingPage(false);
      setCanGoBack(false);
      setCanGoForward(false);
      setParagraphs([]);
      setWebSelection(null);
      setWords([]);
      setPageGrammarMap(new Map());
      setSelectionGrammar([]);
      setGrammarError(null);
      return;
    }

    const wv = webviewRef.current;
    let liveUrl = '';
    try {
      liveUrl = wv?.getURL?.() || '';
    } catch {
      liveUrl = '';
    }

    // 忽略由 onWebUrlChange 回流引发的相同 URL 重复通知，防止中断正在加载中的导航请求
    if (initialUrl === activeUrlRef.current || initialUrl === liveUrl) {
      return;
    }

    restoredUrlsRef.current.clear();
    activeUrlRef.current = initialUrl;
    setCurrentUrl(initialUrl);
    setAddressInput(initialUrl);
    setPageTitle(initialLinkedDoc?.title || initialUrl);
    setIsLoadingPage(true);

    if (!webviewInitialSrc) {
      setWebviewInitialSrc(initialUrl);
    } else if (wv) {
      wv.loadURL(initialUrl).catch(() => {});
    }
  }, [initialUrl, initialLinkedDoc, webviewInitialSrc]);

  useEffect(() => {
    api
      .listBookmarks({ kind: 'grammar' })
      .then(({ bookmarks }) => {
        setBookmarkedGrammarKeys(new Set(bookmarks.map((b) => b.keyText)));
      })
      .catch(() => {});
  }, []);

  const pageSentences = useMemo(() => splitParagraphsToSentences(paragraphs), [paragraphs]);

  const selectionSentences = useMemo<SentenceItem[]>(() => {
    if (!webSelection) return [];
    const list = splitParagraphsToSentences([webSelection.text]);
    if (list.length > 0) {
      return list.map((s, idx) => ({
        ...s,
        id: `sel-${idx + 1}`,
      }));
    }
    return [{ id: 'sel-1', blockId: 'sel', text: webSelection.text }];
  }, [webSelection]);

  const targetSentences = useMemo<SentenceItem[]>(() => {
    if (webSelection) return selectionSentences;
    if (settings.analysisMode === 'selection_only') return [];
    return pageSentences;
  }, [webSelection, selectionSentences, settings.analysisMode, pageSentences]);

  /** 提取并刷新当前网页可见段落或划选区对应的左栏生词列表。 */
  const refreshVocab = useCallback(async () => {
    if (targetSentences.length === 0) {
      setWords([]);
      return;
    }
    setVocabLoading(true);
    try {
      const res = await api.analyzeLocalVocab(targetSentences, filterLevel, includeMastered);
      setWords(res.words);
    } finally {
      setVocabLoading(false);
    }
  }, [targetSentences, filterLevel, includeMastered]);

  useEffect(() => {
    refreshVocab();
  }, [refreshVocab]);

  const hasActiveUrl = Boolean(webviewInitialSrc);

  // Attach Electron webview lifecycle & IPC listeners when webview is mounted
  useEffect(() => {
    const wv = webviewRef.current;
    if (!hasActiveUrl || !wv) return;

    /** 同步浏览器前进/后退按钮可用状态、当前 URL 与网页标题。 */
    const syncNavState = () => {
      try {
        setCanGoBack(wv.canGoBack());
        setCanGoForward(wv.canGoForward());
        const u = wv.getURL();
        if (u) {
          activeUrlRef.current = u;
          setCurrentUrl(u);
          setAddressInput(u);
        }
        const t = wv.getTitle();
        if (t) setPageTitle(t);
      } catch {
        // webview not yet ready
      }
    };

    /** 标记当前原网页开始加载。 */
    const onStartLoading = () => {
      setIsLoadingPage(true);
      setSnapshotNotice(null);
    };

    /** 为当前加载页面查找匹配的历史滚动记忆点（支持精确匹配、去 #hash 匹配及关联文档保底）。 */
    const findSavedScrollPoint = (targetUrl: string): { scrollY: number; scrollRatio: number } | null => {
      if (!targetUrl) return null;
      const map = webScrollMapRef.current;
      const exact = map?.[targetUrl];
      if (exact && exact.scrollY > 10) {
        return { scrollY: exact.scrollY, scrollRatio: exact.scrollRatio };
      }
      const normTarget = normalizeWebScrollKey(targetUrl);
      if (map) {
        const directNorm = map[normTarget];
        if (directNorm && directNorm.scrollY > 10) {
          return { scrollY: directNorm.scrollY, scrollRatio: directNorm.scrollRatio };
        }
        let bestMatch: WebScrollPoint | null = null;
        for (const [k, v] of Object.entries(map)) {
          if (v && v.scrollY > 10 && normalizeWebScrollKey(k) === normTarget) {
            if (!bestMatch || (v.updatedAt || '').localeCompare(bestMatch.updatedAt || '') > 0) {
              bestMatch = v;
            }
          }
        }
        if (bestMatch) {
          return { scrollY: bestMatch.scrollY, scrollRatio: bestMatch.scrollRatio };
        }
      }
      const docPt = docWebPointRef.current;
      if (docPt && docPt.scrollY > 10 && normalizeWebScrollKey(docPt.url) === normTarget) {
        return { scrollY: docPt.scrollY, scrollRatio: docPt.scrollRatio };
      }
      const currentLinked = linkedDocRef.current;
      if (
        currentLinked &&
        (currentLinked.lastScrollY ?? 0) > 10 &&
        normalizeWebScrollKey(currentLinked.sourceRef) === normTarget
      ) {
        return {
          scrollY: currentLinked.lastScrollY ?? 0,
          scrollRatio: currentLinked.progressRatio ?? 0,
        };
      }
      return null;
    };

    /** 尝试将当前嵌入网页恢复到上次阅读的滚动位置并显示短暂提示。 */
    const tryRestoreScrollForCurrentPage = () => {
      try {
        const liveUrl = wv.getURL() || activeUrlRef.current;
        if (!liveUrl) return;
        const restoreKey = normalizeWebScrollKey(liveUrl) || liveUrl;
        if (restoredUrlsRef.current.has(restoreKey)) return;
        const saved = findSavedScrollPoint(liveUrl);
        if (!saved || saved.scrollY <= 10) return;
        restoredUrlsRef.current.add(restoreKey);
        wv.send('rc:restore-scroll', saved);
        setScrollRestoreNotice('已续读至上次网页位置');
        if (restoreNoticeTimerRef.current) window.clearTimeout(restoreNoticeTimerRef.current);
        restoreNoticeTimerRef.current = window.setTimeout(() => {
          setScrollRestoreNotice(null);
        }, 2600);
      } catch {
        // ignore if webview not ready
      }
    };

    /** DOM 就绪时向嵌入网页下发当前快捷键配置并尝试恢复上次滚动位置。 */
    const onDomReady = () => {
      syncShortcutsToWebview();
      tryRestoreScrollForCurrentPage();
    };

    /** 页面加载完毕后更新导航状态、下发快捷键、恢复上次滚动位置并请求重新提取正文。 */
    const onStopLoading = () => {
      setIsLoadingPage(false);
      syncNavState();
      syncShortcutsToWebview();
      try {
        wv.send('rc:request-content');
      } catch {
        // ignore if not ready
      }
      tryRestoreScrollForCurrentPage();
    };

    /** 网页发生跳转或站内翻页时清理上一页的划选与语法解析状态，并同步书架文档当前子页面记忆。 */
    const onNavigate = (e: Event & { url?: string }) => {
      if (e.url) {
        const prevKey = normalizeWebScrollKey(activeUrlRef.current);
        const nextKey = normalizeWebScrollKey(e.url);
        const switchedPage = Boolean(prevKey && prevKey !== nextKey);
        if (switchedPage) {
          restoredUrlsRef.current.delete(prevKey);
          pageTitleRef.current = '';
        }
        activeUrlRef.current = e.url;
        setCurrentUrl(e.url);
        setAddressInput(e.url);
        onWebUrlChangeRef.current?.(e.url);
        const currentLinked = linkedDocRef.current;
        if (currentLinked) {
          const existing = findSavedScrollPoint(e.url);
          const nextY = existing?.scrollY ?? 0;
          const nextRatio = existing?.scrollRatio ?? 0;
          latestScrollRef.current = { url: e.url, scrollY: nextY, scrollRatio: nextRatio };
          onDocWebUpdateRef.current?.(
            currentLinked.id,
            e.url,
            nextY,
            nextRatio,
            switchedPage ? undefined : pageTitleRef.current || undefined,
            siteTotalPagesRef.current
          );
          latestDocProgressRef.current = {
            docId: currentLinked.id,
            scrollY: nextY,
            scrollRatio: nextRatio,
          };
          if (docProgressTimerRef.current) window.clearTimeout(docProgressTimerRef.current);
          docProgressTimerRef.current = window.setTimeout(() => {
            const latest = latestDocProgressRef.current;
            if (!latest) return;
            api
              .updateProgress(latest.docId, latest.scrollRatio, null, latest.scrollY)
              .catch(() => {});
          }, 250);
        }
      }
      setWebSelection(null);
      setIsSelectingRegion(false);
      setHighlightedWord(null);
      setPageGrammarMap(new Map());
      setSelectionGrammar([]);
      setGrammarError(null);
      try {
        wv.stopFindInPage('clearSelection');
      } catch {
        // ignore
      }
      syncNavState();
    };

    /** 监听网页标题更新事件以刷新伴读标题，并同步记录当前子页面标题到书架记忆。 */
    const onTitleUpdated = (e: Event & { title?: string }) => {
      if (e.title) {
        pageTitleRef.current = e.title;
        setPageTitle(e.title);
        const currentLinked = linkedDocRef.current;
        const activeUrl = activeUrlRef.current;
        if (currentLinked && activeUrl && /^https?:\/\//i.test(activeUrl)) {
          const sameLatest =
            normalizeWebScrollKey(latestScrollRef.current.url) === normalizeWebScrollKey(activeUrl);
          const fallbackPt = sameLatest ? latestScrollRef.current : findSavedScrollPoint(activeUrl);
          onDocWebUpdateRef.current?.(
            currentLinked.id,
            activeUrl,
            fallbackPt?.scrollY ?? 0,
            fallbackPt?.scrollRatio ?? 0,
            e.title,
            siteTotalPagesRef.current
          );
        }
      }
    };

    /** 接收 webview 预加载脚本发回的正文同步、划词与快捷键切换指令。 */
    const onIpcMessage = async (
      e: Event & { channel?: string; args?: unknown[] }
    ) => {
      if (e.channel === 'rc:page-content') {
        const payload = (e.args?.[0] ?? null) as WebviewPageContentPayload | null;
        if (!payload) return;
        if (payload.url) {
          activeUrlRef.current = payload.url;
          setCurrentUrl(payload.url);
          setAddressInput(payload.url);
        }
        const nextParagraphs = Array.isArray(payload.paragraphs) ? payload.paragraphs : [];
        if (payload.title) {
          pageTitleRef.current = payload.title;
          setPageTitle(payload.title);
        }
        if (
          typeof payload.siteTotalPages === 'number' &&
          Number.isFinite(payload.siteTotalPages) &&
          payload.siteTotalPages >= 2
        ) {
          siteTotalPagesRef.current = Math.max(
            siteTotalPagesRef.current ?? 0,
            Math.round(payload.siteTotalPages)
          );
        }
        setParagraphs(nextParagraphs);
        const currentLinked = linkedDocRef.current;
        const syncUrl = payload.url || activeUrlRef.current;
        if (currentLinked && syncUrl && /^https?:\/\//i.test(syncUrl)) {
          const sameLatest =
            normalizeWebScrollKey(latestScrollRef.current.url) === normalizeWebScrollKey(syncUrl);
          const fallbackPt = sameLatest ? latestScrollRef.current : findSavedScrollPoint(syncUrl);
          onDocWebUpdateRef.current?.(
            currentLinked.id,
            syncUrl,
            fallbackPt?.scrollY ?? 0,
            fallbackPt?.scrollRatio ?? 0,
            payload.title || pageTitleRef.current || undefined,
            siteTotalPagesRef.current
          );
        }

        const joinedParagraphs = nextParagraphs.join('\n\n');
        const pageChallengeReason = detectAntiBotChallengeText(joinedParagraphs);
        const englishWordMatches = joinedParagraphs.match(/[A-Za-z]{2,}/g) ?? [];
        const linkedText = linkedDoc ? linkedDoc.blocks.map((b) => b.text).join('\n') : '';
        const linkedNeedsHydrate = Boolean(
          linkedDoc && (linkedDoc.blocks.length === 0 || detectAntiBotChallengeText(linkedText))
        );

        // 仅当原网页已加载出真实英文正文（非 Anubis/Cloudflare 过渡页）时，才回填或自愈更新书架占位快照
        if (
          linkedDoc &&
          linkedNeedsHydrate &&
          syncedPlaceholderRef.current !== linkedDoc.id &&
          !pageChallengeReason &&
          nextParagraphs.length >= 2 &&
          englishWordMatches.length >= 15
        ) {
          syncedPlaceholderRef.current = linkedDoc.id;
          try {
            const { document: updated } = await api.updateDocument(linkedDoc.id, {
              title: linkedDoc.title || payload.title || payload.url,
              sourceRef: payload.url || linkedDoc.sourceRef,
              content: joinedParagraphs,
              format: 'text',
            });
            setLinkedDoc(updated);
            await onDocumentSaved?.(updated);
          } catch {
            // ignore silent snapshot error
          }
        }
      } else if (e.channel === 'rc:selection') {
        const payload = (e.args?.[0] ?? null) as WebviewSelectionPayload | null;
        if (!payload || !payload.text) return;
        setWebSelection(payload);
        setSelectionGrammar([]);
        setGrammarError(null);
      } else if (e.channel === 'rc:toggle-notes') {
        if (!workbenchActionsRef.current.revealNotesSideIfCollapsed()) {
          noteDrawerRef.current?.toggle();
        }
      } else if (e.channel === 'rc:toggle-sidebars') {
        workbenchActionsRef.current.toggleBothSidebars();
      } else if (e.channel === 'rc:toggle-left-sidebar') {
        workbenchActionsRef.current.toggleLeftSidebar();
      } else if (e.channel === 'rc:toggle-right-sidebar') {
        workbenchActionsRef.current.toggleRightSidebar();
      } else if (e.channel === 'rc:start-region-ocr') {
        workbenchActionsRef.current.toggleRegionSelect();
      } else if (e.channel === 'rc:scroll-pos') {
        const payload = (e.args?.[0] ?? null) as {
          url?: string;
          scrollY?: number;
          scrollRatio?: number;
        } | null;
        if (payload?.url && typeof payload.scrollY === 'number') {
          const ratio = payload.scrollRatio ?? 0;
          latestScrollRef.current = { url: payload.url, scrollY: payload.scrollY, scrollRatio: ratio };
          onWebScrollSaveRef.current?.(payload.url, payload.scrollY, ratio);
          const currentLinked = linkedDocRef.current;
          if (currentLinked) {
            onDocWebUpdateRef.current?.(
              currentLinked.id,
              payload.url,
              payload.scrollY,
              ratio,
              pageTitleRef.current || undefined,
              siteTotalPagesRef.current
            );
            latestDocProgressRef.current = {
              docId: currentLinked.id,
              scrollY: payload.scrollY,
              scrollRatio: ratio,
            };
            if (docProgressTimerRef.current) window.clearTimeout(docProgressTimerRef.current);
            docProgressTimerRef.current = window.setTimeout(() => {
              const latest = latestDocProgressRef.current;
              if (!latest) return;
              api
                .updateProgress(latest.docId, latest.scrollRatio, null, latest.scrollY)
                .catch(() => {});
            }, 600);
          }
        }
      }
    };

    wv.addEventListener('dom-ready', onDomReady);
    wv.addEventListener('did-start-loading', onStartLoading);
    wv.addEventListener('did-stop-loading', onStopLoading);
    wv.addEventListener('did-navigate', onNavigate);
    wv.addEventListener('did-navigate-in-page', onNavigate);
    wv.addEventListener('page-title-updated', onTitleUpdated);
    wv.addEventListener('ipc-message', onIpcMessage);

    // 兜底同步：从空欢迎页切换而来时，dom-ready/did-stop-loading 可能早于监听挂载完成
    const fallbackTimer = window.setTimeout(() => {
      syncNavState();
      syncShortcutsToWebview();
      try {
        wv.send('rc:request-content');
        setIsLoadingPage(false);
      } catch {
        // webview 尚未就绪时忽略，由后续生命周期事件接管
      }
      tryRestoreScrollForCurrentPage();
    }, 450);

    return () => {
      window.clearTimeout(fallbackTimer);
      if (docProgressTimerRef.current) {
        window.clearTimeout(docProgressTimerRef.current);
        docProgressTimerRef.current = null;
        const latest = latestDocProgressRef.current;
        if (latest) {
          void api.updateProgressKeepalive(latest.docId, latest.scrollRatio, null, latest.scrollY);
        }
      }
      if (restoreNoticeTimerRef.current) {
        window.clearTimeout(restoreNoticeTimerRef.current);
        restoreNoticeTimerRef.current = null;
      }
      wv.removeEventListener('dom-ready', onDomReady);
      wv.removeEventListener('did-start-loading', onStartLoading);
      wv.removeEventListener('did-stop-loading', onStopLoading);
      wv.removeEventListener('did-navigate', onNavigate);
      wv.removeEventListener('did-navigate-in-page', onNavigate);
      wv.removeEventListener('page-title-updated', onTitleUpdated);
      wv.removeEventListener('ipc-message', onIpcMessage);
    };
  }, [hasActiveUrl, linkedDoc, onDocumentSaved]);

  /** 打开指定英文网页地址（兼容从空欢迎页首次加载与已在浏览页内跳转，避免重复导航中止）。 */
  const navigateToUrl = (rawUrl: string) => {
    const target = normalizeUserUrl(rawUrl);
    if (!target) return;
    const wasEmpty = !webviewInitialSrc;
    activeUrlRef.current = target;
    setParagraphs([]);
    setWebSelection(null);
    setSelectionGrammar([]);
    setGrammarError(null);
    setIsLoadingPage(true);
    setCurrentUrl(target);
    setAddressInput(target);
    onWebUrlChange?.(target);
    if (wasEmpty) {
      setWebviewInitialSrc(target);
    } else if (webviewRef.current) {
      webviewRef.current.loadURL(target).catch(() => {});
    }
  };

  /** 提交顶部地址栏输入的网址并控制 webview 跳转。 */
  const handleNavigateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    navigateToUrl(addressInput);
  };

  /** 点击左侧词汇时在原网页内联动高亮搜索该词。 */
  const handleSelectWord = (word: VocabItem) => {
    const wv = webviewRef.current;
    if (highlightedWord?.toLowerCase() === word.word.toLowerCase()) {
      setHighlightedWord(null);
      try {
        wv?.stopFindInPage('clearSelection');
      } catch {
        // ignore
      }
      return;
    }
    setHighlightedWord(word.word);
    try {
      wv?.findInPage(word.word, { matchCase: false });
    } catch {
      // ignore
    }
  };

  // Top-bar button: progressive page batch analysis (5 sentences per click)
  const runPageBatchAnalysis = useCallback(
    async (forceRefresh = false) => {
      setWebSelection(null);
      setSelectionGrammar([]);

      const unanalyzed = pageSentences.filter((s) => !pageGrammarMap.has(s.id));
      const sents = forceRefresh
        ? (() => {
            const already = pageSentences.filter((s) => pageGrammarMap.has(s.id));
            return already.length > 0 ? already.slice(-5) : pageSentences.slice(0, 5);
          })()
        : unanalyzed.slice(0, 5);

      if (sents.length === 0) {
        if (pageSentences.length === 0) {
          setGrammarError('当前页面尚未提取到英文句子，请等待网页加载完成。');
        } else {
          setGrammarError('当前页面全部句子已完成精析，点击右栏 ↻ 按钮可重新解析。');
        }
        return;
      }

      setGrammarLoading(true);
      setGrammarError(null);
      try {
        const res = await api.analyzeDeep({
          documentId: linkedDoc?.id || `web:${currentUrl}`,
          scope: `web-batch:${currentUrl}:${sents.map((s) => s.id).join(',')}`,
          sentences: sents,
          filterLevel,
          forceRefresh,
        });
        setPageGrammarMap((prev) => {
          const next = new Map(prev);
          for (const sg of res.sentences) {
            next.set(sg.sentenceId, sg);
          }
          return next;
        });
        setWords(res.words);
      } catch (err) {
        setGrammarError(err instanceof Error ? err.message : 'AI 分析失败');
      } finally {
        setGrammarLoading(false);
      }
    },
    [pageSentences, pageGrammarMap, linkedDoc, currentUrl, filterLevel]
  );

  // Right-panel button: focused on current selection only (never conflicts with page 5-sentence batch)
  const runSelectionAnalysis = useCallback(
    async (forceRefresh = false) => {
      if (!webSelection || selectionSentences.length === 0) {
        if (forceRefresh && pageGrammarMap.size > 0) {
          await runPageBatchAnalysis(true);
          return;
        }
        setGrammarError(
          '请先在原网页中划选英文内容再点击「AI 语法精析」；如需按批精析整页，请点击顶部「AI 精析前5句」。'
        );
        return;
      }

      const sents = selectionSentences.slice(0, 6);
      setGrammarLoading(true);
      setGrammarError(null);
      try {
        const res = await api.analyzeDeep({
          documentId: linkedDoc?.id || `web:${currentUrl}`,
          scope: `web-sel:${currentUrl}`,
          sentences: sents,
          filterLevel,
          forceRefresh,
        });
        setSelectionGrammar(res.sentences);
        setWords(res.words);
      } catch (err) {
        setGrammarError(err instanceof Error ? err.message : 'AI 分析失败');
      } finally {
        setGrammarLoading(false);
      }
    },
    [
      webSelection,
      selectionSentences,
      pageGrammarMap.size,
      runPageBatchAnalysis,
      linkedDoc,
      currentUrl,
      filterLevel,
    ]
  );

  const analyzedPageCount = useMemo(
    () => pageSentences.filter((s) => pageGrammarMap.has(s.id)).length,
    [pageSentences, pageGrammarMap]
  );

  const displayedGrammar = useMemo<SentenceGrammar[]>(() => {
    if (webSelection) {
      return selectionGrammar;
    }
    const ordered: SentenceGrammar[] = [];
    for (const s of pageSentences) {
      const hit = pageGrammarMap.get(s.id);
      if (hit) ordered.push(hit);
    }
    return ordered.length > 0 ? ordered : Array.from(pageGrammarMap.values());
  }, [webSelection, selectionGrammar, pageSentences, pageGrammarMap]);

  const topBatchLabel = useMemo(() => {
    if (pageSentences.length === 0 || analyzedPageCount === 0) return 'AI 精析前5句';
    if (analyzedPageCount < pageSentences.length) {
      return `AI 精析下5句 (${analyzedPageCount}/${pageSentences.length})`;
    }
    return `本页已析 (${analyzedPageCount}/${pageSentences.length})`;
  }, [pageSentences.length, analyzedPageCount]);

  const activeDocKey = linkedDoc?.id || `web:${currentUrl}`;

  /** 收藏当前原网页左栏生词到复习中心。 */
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
      documentId: activeDocKey,
      documentTitle: pageTitle || currentUrl,
      sentenceId: word.exampleSentenceId,
    });
    setWords((prev) =>
      prev.map((w) =>
        w.lemma === word.lemma && w.word === word.word ? { ...w, isBookmarked: true } : w
      )
    );
  };

  /** 将当前生词标为已掌握。 */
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

  /** 单点结合原网页句境调用 AI 查询未收录词或专业缩写的学科含义并写入本机术语库。 */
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

  /** 手动保存并纠偏当前网页词汇的专业术语释义至本机术语库。 */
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

  /** 收藏当前网页中 AI 提取的句式结构、语法点或固定搭配。 */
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
      documentId: activeDocKey,
      documentTitle: pageTitle || currentUrl,
      sentenceId: item.sentenceId,
    });
    setBookmarkedGrammarKeys((prev) => new Set(prev).add(item.keyText));
  };

  /** 将当前原网页抽取的正文快照存入或同步更新到书架文档。 */
  const handleSaveSnapshotToShelf = async () => {
    if (paragraphs.length === 0) {
      setSnapshotNotice('当前页尚未提取到正文');
      return;
    }
    const content = paragraphs.join('\n\n');
    const challengeReason = detectAntiBotChallengeText(content);
    if (challengeReason) {
      setSnapshotNotice(`当前页面仍在人机验证中（${challengeReason}），请等正文加载后再存入`);
      return;
    }
    setSavingSnapshot(true);
    setSnapshotNotice(null);
    try {
      if (linkedDoc && linkedDoc.sourceRef === currentUrl) {
        const { document: updated } = await api.updateDocument(linkedDoc.id, {
          title: pageTitle || linkedDoc.title,
          sourceRef: currentUrl,
          content,
          format: 'text',
        });
        setLinkedDoc(updated);
        await onDocumentSaved?.(updated);
        setSnapshotNotice('已同步更新书架快照');
      } else {
        const { document: created } = await api.importText(
          content,
          'text',
          pageTitle || currentUrl
        );
        const { document: updated } = await api.updateDocument(created.id, {
          sourceRef: currentUrl,
        });
        setLinkedDoc(updated);
        await onDocumentSaved?.(updated);
        setSnapshotNotice('已存入书架');
      }
    } catch (err) {
      setSnapshotNotice(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSavingSnapshot(false);
    }
  };

  const selectionLabel = webSelection
    ? `划选「${webSelection.text.length > 22 ? `${webSelection.text.slice(0, 22)}...` : webSelection.text}」`
    : null;

  // 网页伴读翻页保持同一整站/同域连续笔记归属，不再随子页 URL 换页重开空白笔记
  const noteDocumentId = linkedDoc ? linkedDoc.id : extractNoteSiteKey(currentUrl);
  const noteDocumentTitle = linkedDoc?.title || pageTitle || currentUrl;

  /** 将原网页选区英文与免 AI 即时译文摘录到底部本文笔记。 */
  const handleQuoteQuickTranslation = (sourceText: string, translatedText: string) => {
    noteDrawerRef.current?.appendSnippet(
      formatQuoteSnippet({
        text: sourceText,
        translation: translatedText,
        documentTitle: noteDocumentTitle,
        sourceUrl: currentUrl,
      }),
      '已摘录到本文笔记'
    );
  };

  /** 将原网页句子的 AI 语法拆解转存到底部本文笔记。 */
  const handleSaveGrammarToNote = (sg: SentenceGrammar) => {
    noteDrawerRef.current?.appendSnippet(
      formatGrammarNoteSnippet(sg, {
        documentTitle: noteDocumentTitle,
        sourceUrl: currentUrl,
      }),
      '已转存 AI 语法解析到笔记'
    );
  };

  /** 对当前框选截图执行指定模式的文字/表格/日志/图解识别，默认缓存同图多模式结果。 */
  const runRegionRecognition = useCallback(
    async (snap: RegionSnapshot, mode: RegionOcrMode, force = false) => {
      setRegionMode(mode);
      setRegionError(null);
      if (!force && regionResultCacheRef.current[mode]) {
        return;
      }

      const seq = ++regionRequestSeqRef.current;
      setRegionLoading(true);
      try {
        const res = await api.recognizeRegion({
          imageBase64: snap.imageBase64,
          mode,
        });
        if (regionRequestSeqRef.current !== seq) return;
        setRegionResultCache((prev) => ({ ...prev, [mode]: res }));
      } catch (err) {
        if (regionRequestSeqRef.current !== seq) return;
        setRegionError(err instanceof Error ? err.message : '区域识图失败');
      } finally {
        if (regionRequestSeqRef.current === seq) {
          setRegionLoading(false);
        }
      }
    },
    []
  );

  /** 完成选区拖拽后移除遮罩、截取高清选区图并默认触发离线极速提字。 */
  const handleCompleteRegionSelect = useCallback(
    async (rect: RegionRect) => {
      setIsSelectingRegion(false);
      // 等待遮罩卸载并重绘两帧，避免兜底整窗截图误拍到高亮遮罩层
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      );

      let webviewContentsId: number | undefined;
      try {
        const id = webviewRef.current?.getWebContentsId?.();
        if (typeof id === 'number' && Number.isInteger(id)) {
          webviewContentsId = id;
        }
      } catch {
        webviewContentsId = undefined;
      }

      const wrapBounds = webviewWrapRef.current?.getBoundingClientRect();
      const hostRect = wrapBounds
        ? {
            x: Math.max(0, Math.round(wrapBounds.left + rect.x)),
            y: Math.max(0, Math.round(wrapBounds.top + rect.y)),
            width: Math.max(8, Math.round(rect.width)),
            height: Math.max(8, Math.round(rect.height)),
          }
        : undefined;

      try {
        const captured = await window.syntaxdeskDesktop?.captureRegion?.({
          webviewContentsId,
          rect,
          hostRect,
        });
        if (!captured || !captured.imageBase64) {
          setSnapshotNotice('未能截取选区画面，请确认桌面端页面已加载后重试');
          return;
        }
        setRegionSnapshot(captured);
        setRegionResultCache({});
        setRegionError(null);
        await runRegionRecognition(captured, 'fast-text', true);
      } catch (err) {
        setSnapshotNotice(err instanceof Error ? err.message : '选区截图失败');
      }
    },
    [runRegionRecognition]
  );

  /** 将区域识图结果送入左右伴读栏（触发提词、即时翻译、语法精析与朗读）。 */
  const handleSendRegionToWorkbench = useCallback(
    (text: string) => {
      const cleaned = text.trim();
      if (!cleaned) return;
      setWebSelection({
        text: cleaned,
        contextText: cleaned,
        url: currentUrl,
        title: pageTitle || currentUrl,
      });
      setSelectionGrammar([]);
      setGrammarError(null);
    },
    [currentUrl, pageTitle]
  );

  /** 将区域识图提取的正文、Markdown 表格或日志代码块写入当前伴读笔记。 */
  const handleInsertRegionToNote = useCallback(
    (markdown: string, modeLabel: string) => {
      const cleaned = markdown.trim();
      if (!cleaned) return;
      const sourceLink =
        currentUrl && /^https?:\/\//i.test(currentUrl)
          ? `**[区域识图 · ${modeLabel}]**（来源：[${pageTitle || currentUrl}](${currentUrl})）`
          : `**[区域识图 · ${modeLabel}]**`;
      noteDrawerRef.current?.appendSnippet(
        `${sourceLink}\n\n${cleaned}`,
        `已将${modeLabel}结果插入笔记`
      );
      workbenchActionsRef.current.revealNotesSideIfCollapsed();
    },
    [currentUrl, pageTitle]
  );

  const targetDescription = webSelection
    ? `选中内容：划选文本（${selectionSentences.length} 句），点击下方「AI 语法精析」解析所选`
    : analyzedPageCount > 0
      ? `整页精析：已完成 ${analyzedPageCount}/${pageSentences.length} 句（顶部按钮可继续下5句）`
      : `当前页面：${pageTitle || '原网页'}（划选英文可精析选中，或点顶部「AI 精析前5句」）`;

  return (
    <div className="flex h-[calc(100vh-52px)] flex-col overflow-hidden">
      {/* Browser Address & Controls Bar */}
      <div className="relative z-20 flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 bg-white px-3 py-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onBackToLibrary}
            className="flex items-center gap-1 rounded-lg border border-stone-200 px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            书架
          </button>
          <button
            type="button"
            disabled={!canGoBack}
            onClick={() => webviewRef.current?.goBack()}
            title="后退"
            className="rounded-lg border border-stone-200 p-1.5 text-stone-700 hover:bg-stone-100 disabled:opacity-35"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={!canGoForward}
            onClick={() => webviewRef.current?.goForward()}
            title="前进"
            className="rounded-lg border border-stone-200 p-1.5 text-stone-700 hover:bg-stone-100 disabled:opacity-35"
          >
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={!currentUrl}
            onClick={() =>
              isLoadingPage ? webviewRef.current?.stop() : webviewRef.current?.reload()
            }
            title={isLoadingPage ? '停止加载' : '刷新页面'}
            className="rounded-lg border border-stone-200 p-1.5 text-stone-700 hover:bg-stone-100 disabled:opacity-35"
          >
            {isLoadingPage ? (
              <X className="h-3.5 w-3.5 text-rose-600" />
            ) : (
              <RotateCw className="h-3.5 w-3.5" />
            )}
          </button>
        </div>

        {/* Address Bar */}
        <form onSubmit={handleNavigateSubmit} className="min-w-[220px] flex-1">
          <div className="flex items-center gap-2 rounded-xl border border-stone-300 bg-stone-50 px-3 py-1 focus-within:border-amber-600 focus-within:bg-white">
            <Globe className="h-3.5 w-3.5 shrink-0 text-stone-400" />
            <input
              type="text"
              value={addressInput}
              onChange={(e) => setAddressInput(e.target.value)}
              placeholder="输入任意英文网页网址，回车直接打开..."
              className="w-full bg-transparent text-xs text-stone-800 outline-none"
            />
            {isLoadingPage && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-amber-600" />}
          </div>
        </form>

        {/* Right Quick Actions */}
        <div className="flex items-center gap-1.5">
          {scrollRestoreNotice && (
            <span className="flex items-center gap-1 rounded-lg bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-800">
              <Check className="h-3 w-3" />
              {scrollRestoreNotice}
            </span>
          )}
          {snapshotNotice && (
            <span className="flex items-center gap-1 rounded-lg bg-emerald-50 px-2 py-1 text-[11px] text-emerald-700">
              <Check className="h-3 w-3" />
              {snapshotNotice}
            </span>
          )}

          <button
            type="button"
            disabled={savingSnapshot || !currentUrl}
            onClick={handleSaveSnapshotToShelf}
            className="flex items-center gap-1 rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-50"
          >
            <BookmarkPlus className="h-3.5 w-3.5 text-amber-700" />
            {linkedDoc?.sourceRef === currentUrl && currentUrl ? '更新书架快照' : '存入书架'}
          </button>

          {linkedDoc && linkedDoc.blocks.length > 0 && onSwitchToPureReader && (
            <button
              type="button"
              onClick={() => onSwitchToPureReader(linkedDoc)}
              className="flex items-center gap-1 rounded-lg border border-stone-200 px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100"
            >
              <BookOpen className="h-3.5 w-3.5" />
              纯净排版
            </button>
          )}

          <div className="relative">
            <button
              type="button"
              onClick={() => setShowModeMenu((v) => !v)}
              className="flex items-center gap-1 rounded-lg border border-stone-200 bg-stone-50 px-2 py-1 text-xs text-stone-700 hover:bg-stone-100"
            >
              <Info className="h-3.5 w-3.5 text-amber-700" />
              {settings.analysisMode === 'selection_only' ? '纯划选' : '自动词汇'}
            </button>
            {showModeMenu && (
              <div className="absolute top-9 right-0 z-30 w-64 rounded-xl border border-stone-200 bg-white p-2 shadow-xl">
                {[
                  {
                    id: 'light_ondemand' as AnalysisMode,
                    label: '自动提取当前页生词 + 按需语法',
                  },
                  {
                    id: 'selection_only' as AnalysisMode,
                    label: '纯划选模式（仅划选网页文字时解析）',
                  },
                ].map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={async () => {
                      await onUpdateSettings({ analysisMode: m.id });
                      setShowModeMenu(false);
                    }}
                    className={`w-full rounded-lg px-2.5 py-2 text-left text-xs ${
                      settings.analysisMode === m.id
                        ? 'bg-amber-50 font-semibold text-amber-900'
                        : 'text-stone-700 hover:bg-stone-50'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            disabled={!isDesktop || !webviewInitialSrc}
            onClick={() => setIsSelectingRegion((v) => !v)}
            title={
              !isDesktop
                ? '框选区域识图仅支持 SyntaxDesk 桌面版'
                : !webviewInitialSrc
                  ? '请先在伴读工作台打开网页或论文页面'
                  : `框选网页图片/表格/日志识图 (${regionOcrShortcutLabel})`
            }
            className={`flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium transition disabled:opacity-45 ${
              isSelectingRegion
                ? 'border-amber-400 bg-amber-100 text-amber-950 shadow-sm'
                : regionSnapshot
                  ? 'border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                  : 'border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
            }`}
          >
            <ScanText className="h-3.5 w-3.5 text-amber-700" />
            <span className="hidden sm:inline">识图</span>
          </button>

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
              title="自定义词汇/阅读/语法/笔记四栏排放位置"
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
              onResetLayout={workbench.resetLayout}
            />
          </div>

          <button
            type="button"
            onClick={() => {
              if (!workbenchActionsRef.current.revealNotesSideIfCollapsed()) {
                noteDrawerRef.current?.toggle();
              }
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
              speech.isSpeaking ? speech.stop() : speech.speakSentences(pageSentences, 0)
            }
            className="hidden items-center gap-1 rounded-lg bg-stone-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-stone-800 xl:flex"
          >
            {speech.isSpeaking ? (
              <>
                <Square className="h-3 w-3" />
                停止朗读
              </>
            ) : (
              <>
                <Play className="h-3 w-3" />
                朗读本页
              </>
            )}
          </button>

          <button
            type="button"
            disabled={
              grammarLoading ||
              pageSentences.length === 0 ||
              analyzedPageCount >= pageSentences.length
            }
            onClick={() => runPageBatchAnalysis(false)}
            className="flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-55"
          >
            <Sparkles className="h-3 w-3" />
            {topBatchLabel}
          </button>
        </div>
      </div>

      {/* 弹性工作台主体：使用统一 CSS order 零重载保持 webview 原页状态 */}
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
              setWebSelection(null);
              setSelectionGrammar([]);
              setGrammarError(null);
            }}
            highlightedWord={highlightedWord}
            onSelectWord={handleSelectWord}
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
          <div ref={webviewWrapRef} className="relative h-full w-full min-w-0 bg-white">
            {webviewInitialSrc ? (
              <webview
                ref={(el) => {
                  webviewRef.current = el as ElectronWebviewElement | null;
                }}
                src={webviewInitialSrc}
                partition="persist:syntaxdesk-web"
                allowpopups
                className="h-full w-full"
              />
            ) : (
              <div className="flex h-full flex-col items-center justify-center bg-[#faf7f2] px-6 text-center">
                <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-amber-100 text-amber-800">
                  <Globe className="h-7 w-7" />
                </div>
                <h2 className="text-lg font-bold text-stone-900">原网页伴读工作台</h2>
                <p className="mt-2 max-w-md text-xs leading-relaxed text-stone-500">
                  在上方地址栏（或下方输入框）输入任意英文技术文档、论文主页网址即可实时伴读，保留原网页代码、目录与公式，并与左右两栏词典/AI 句法解析联动。
                </p>
                <form
                  onSubmit={handleNavigateSubmit}
                  className="mt-5 flex w-full max-w-lg items-center gap-2"
                >
                  <input
                    type="text"
                    value={addressInput}
                    onChange={(e) => setAddressInput(e.target.value)}
                    placeholder="例如 https://react-lm.github.io/"
                    className="flex-1 rounded-xl border border-stone-300 bg-white px-3.5 py-2.5 text-xs text-stone-800 outline-none focus:border-amber-600"
                  />
                  <button
                    type="submit"
                    className="rounded-xl bg-stone-900 px-4 py-2.5 text-xs font-medium text-white hover:bg-stone-800"
                  >
                    打开网页
                  </button>
                </form>
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2 text-[11px] text-stone-500">
                  <span>快捷试读：</span>
                  {[
                    { label: 'ReAct 论文主页', url: 'https://react-lm.github.io/' },
                    {
                      label: 'MDN JS 指南',
                      url: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide',
                    },
                    { label: 'Python 官方教程', url: 'https://docs.python.org/3/tutorial/' },
                  ].map((sample) => (
                    <button
                      key={sample.url}
                      type="button"
                      onClick={() => navigateToUrl(sample.url)}
                      className="rounded-lg border border-stone-200 bg-white px-2.5 py-1 text-stone-700 hover:border-amber-400 hover:bg-amber-50"
                    >
                      {sample.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {(workbench.isResizing ||
              isDraggingNoteDrawer ||
              Boolean(workbench.draggingPaneId)) && (
              <div
                className={`absolute inset-0 z-40 bg-transparent ${
                  isDraggingNoteDrawer ? 'cursor-row-resize' : 'cursor-col-resize'
                }`}
              />
            )}
            <WebRegionOcrOverlay
              selecting={isSelectingRegion}
              snapshot={regionSnapshot}
              activeMode={regionMode}
              result={regionResultCache[regionMode] ?? null}
              loading={regionLoading}
              error={regionError}
              shortcutLabel={regionOcrShortcutLabel}
              onCancelSelect={() => setIsSelectingRegion(false)}
              onCompleteSelect={(rect) => void handleCompleteRegionSelect(rect)}
              onStartReselect={() => setIsSelectingRegion(true)}
              onCloseResult={() => {
                regionRequestSeqRef.current += 1;
                setRegionSnapshot(null);
                setRegionResultCache({});
                setRegionLoading(false);
                setRegionError(null);
              }}
              onChangeMode={(nextMode) => {
                if (!regionSnapshot) return;
                void runRegionRecognition(regionSnapshot, nextMode, false);
              }}
              onRefreshMode={() => {
                if (!regionSnapshot) return;
                void runRegionRecognition(regionSnapshot, regionMode, true);
              }}
              onSendToWorkbench={handleSendRegionToWorkbench}
              onInsertToNote={handleInsertRegionToNote}
              onOpenSettings={onOpenSettings}
            />
          </div>
        )}
        renderGrammar={(dragHandleProps) => (
          <GrammarPanel
            grammarItems={displayedGrammar}
            loading={grammarLoading}
            errorMsg={grammarError}
            targetDescription={targetDescription}
            canAnalyze={pageSentences.length > 0 || selectionSentences.length > 0}
            hasSelectionOrFocus={Boolean(webSelection)}
            onAnalyzeCurrent={(force) => runSelectionAnalysis(Boolean(force))}
            analyzeButtonLabel={webSelection ? 'AI 精析选中' : 'AI 语法精析'}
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
            onSpeakAll={() => speech.speakSentences(pageSentences, 0)}
            onSpeakTarget={() => {
              if (webSelection) speech.speakSingleText(webSelection.text);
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
              const target =
                selectionSentences.find((s) => s.id === sid) ??
                pageSentences.find((s) => s.id === sid);
              if (target) {
                webviewRef.current?.findInPage(target.text.slice(0, 48), { matchCase: false });
              }
            }}
          />
        )}
        renderNotes={(dragHandleProps) => (
          <NoteDrawer
            ref={noteDrawerRef}
            documentId={noteDocumentId}
            documentTitle={noteDocumentTitle}
            sourceUrl={currentUrl}
            toggleShortcut={settings.shortcutToggleNotes}
            dock={workbench.layout.notesDock}
            expanded={notesExpanded}
            onExpandedChange={(open) => {
              setNotesExpanded(open);
              if (open) workbench.revealNotesSide();
            }}
            onChangeDock={workbench.changeNotesDock}
            panelHeaderDragProps={dragHandleProps}
            currentWebPage={
              currentUrl ? { url: currentUrl, title: pageTitle || currentUrl } : null
            }
            onNavigateWebUrl={navigateToUrl}
            onDragHeightChange={setIsDraggingNoteDrawer}
            onOpenNotesLibrary={onOpenNotesLibrary}
            onDrawerStateChange={setNoteDrawerState}
          />
        )}
      />

      {workbench.layout.notesDock === 'bottom' && (
        <NoteDrawer
          ref={noteDrawerRef}
          documentId={noteDocumentId}
          documentTitle={noteDocumentTitle}
          sourceUrl={currentUrl}
          toggleShortcut={settings.shortcutToggleNotes}
          dock="bottom"
          expanded={notesExpanded}
          onExpandedChange={(open) => {
            setNotesExpanded(open);
            if (open) workbench.revealNotesSide();
          }}
          onChangeDock={workbench.changeNotesDock}
          currentWebPage={
            currentUrl ? { url: currentUrl, title: pageTitle || currentUrl } : null
          }
          onNavigateWebUrl={navigateToUrl}
          onDragHeightChange={setIsDraggingNoteDrawer}
          onOpenNotesLibrary={onOpenNotesLibrary}
          onDrawerStateChange={setNoteDrawerState}
        />
      )}
    </div>
  );
}
