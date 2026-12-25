import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpCircle,
  BookMarked,
  BookOpenCheck,
  Compass,
  Globe,
  Library,
  NotebookPen,
  Settings,
} from 'lucide-react';
import type {
  AppNavTab,
  AppSettings,
  DictStats,
  DocWebPoint,
  DocumentDetail,
  DocumentSummary,
  NoteItem,
  UpdateCheckResult,
  WebScrollPoint,
} from '../shared/types.js';
import { api } from './api.js';
import { BookmarksView } from './components/BookmarksView.js';
import { LibraryView } from './components/LibraryView.js';
import { NotesLibraryView } from './components/NotesLibraryView.js';
import { OnboardingModal } from './components/OnboardingModal.js';
import { ReaderView } from './components/ReaderView.js';
import { SettingsView } from './components/SettingsView.js';
import { UpdateModal } from './components/UpdateModal.js';
import { WebBrowserReader } from './components/WebBrowserReader.js';

/** 去掉网页网址末尾的 #hash 锚点片段，用于客户端去重统计已读网页数。 */
function normalizeWebVisitUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    const idx = url.indexOf('#');
    return idx >= 0 ? url.slice(0, idx) : url;
  }
}

/** SyntaxDesk 顶层应用组件：管理全局导航、阅读记忆恢复、新手向导、书架数据与全局设置。 */
export function App() {
  const isDesktop = typeof window !== 'undefined' && Boolean(window.syntaxdeskDesktop?.isElectron);
  const [tab, setTab] = useState<AppNavTab>('library');
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [activeDoc, setActiveDoc] = useState<DocumentDetail | null>(null);
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
  const [webSession, setWebSession] = useState<{ url: string; linkedDoc: DocumentDetail | null }>({
    url: '',
    linkedDoc: null,
  });
  const [webScrollMap, setWebScrollMap] = useState<Record<string, WebScrollPoint>>({});
  const [docWebMap, setDocWebMap] = useState<Record<string, DocWebPoint>>({});
  const docWebMapRef = useRef<Record<string, DocWebPoint>>({});
  docWebMapRef.current = docWebMap;
  const [focusSentenceId, setFocusSentenceId] = useState<string | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [serverPlatform, setServerPlatform] = useState<string>('');
  const [appVersion, setAppVersion] = useState<string>('0.1.10');
  const [dueCount, setDueCount] = useState<number>(0);
  const [dictStats, setDictStats] = useState<DictStats>({
    totalCount: 0,
    taggedCount: 0,
    source: 'empty',
  });
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [showUpdateModal, setShowUpdateModal] = useState(false);
  const [sessionReady, setSessionReady] = useState(false);
  const onboardingCheckedRef = useRef(false);
  const updateAutoCheckedRef = useRef(false);
  const updateTimerRef = useRef<number | null>(null);

  /** 拉取书架中的所有文档摘要列表。 */
  const refreshDocuments = useCallback(async () => {
    const res = await api.listDocuments();
    setDocuments(res.documents);
    return res.documents;
  }, []);

  /** 刷新工作台配置、本地词典统计、服务器平台标识与当前版本号。 */
  const refreshSettings = useCallback(async () => {
    const res = await api.getSettings();
    setSettings(res.settings);
    setDictStats(res.dict);
    if (res.platform) {
      setServerPlatform(res.platform);
    }
    if (res.appVersion) {
      setAppVersion(res.appVersion);
    }
    return res.settings;
  }, []);

  /** 刷新顶栏显示今日待复习卡片徽标数量。 */
  const refreshDueCount = useCallback(async () => {
    try {
      const { stats } = await api.getReviewStats();
      setDueCount(stats.dueTodayCount);
    } catch {
      // ignore
    }
  }, []);

  const openDocument = useCallback(
    async (id: string, sentenceId: string | null = null) => {
      if (id.startsWith('web:')) {
        const url = id.slice(4);
        if (isDesktop && /^https?:\/\//i.test(url)) {
          setWebSession({ url, linkedDoc: null });
          setTab('web');
        }
        return;
      }

      const { document } = await api.getDocument(id);
      if (
        isDesktop &&
        !sentenceId &&
        document.sourceType === 'url' &&
        /^https?:\/\//i.test(document.sourceRef)
      ) {
        const savedPoint = docWebMapRef.current[document.id];
        const targetUrl =
          savedPoint?.url && /^https?:\/\//i.test(savedPoint.url)
            ? savedPoint.url
            : document.sourceRef;
        setWebSession({ url: targetUrl, linkedDoc: document });
        setActiveDoc(document);
        setTab('web');
        return;
      }

      setActiveDoc(document);
      setFocusSentenceId(sentenceId);
      setTab('reader');
    },
    [isDesktop]
  );

  useEffect(() => {
    const docParam = new URLSearchParams(window.location.search).get('doc');
    if (docParam) {
      const cleanUrl = window.location.pathname + window.location.hash;
      window.history.replaceState({}, '', cleanUrl);
    }

    Promise.all([refreshDocuments(), refreshSettings(), api.getReadingSession().catch(() => null)])
      .then(async ([docs, loadedSettings, sessionRes]) => {
        if (loadedSettings && !onboardingCheckedRef.current) {
          onboardingCheckedRef.current = true;
          if (!loadedSettings.onboardingCompleted) {
            setShowOnboarding(true);
          }
        }
        if (loadedSettings && !updateAutoCheckedRef.current) {
          updateAutoCheckedRef.current = true;
          const lastCheckMs = loadedSettings.lastUpdateCheckAt
            ? Date.parse(loadedSettings.lastUpdateCheckAt)
            : Number.NaN;
          const shouldAutoCheck =
            !Number.isFinite(lastCheckMs) || Date.now() - lastCheckMs >= 24 * 60 * 60 * 1000;
          if (shouldAutoCheck) {
            updateTimerRef.current = window.setTimeout(() => {
              api
                .checkUpdate(false)
                .then((res) => {
                  setSettings((prev) =>
                    prev ? { ...prev, lastUpdateCheckAt: res.checkedAt } : prev
                  );
                  if (res.hasUpdate) {
                    setUpdateInfo(res);
                  }
                })
                .catch(() => {
                  // 静默检查失败时不打扰用户正常阅读
                });
            }, 2500);
          }
        }
        if (sessionRes?.session?.webScrollMap) {
          setWebScrollMap(sessionRes.session.webScrollMap);
        }
        if (sessionRes?.session?.docWebMap) {
          docWebMapRef.current = sessionRes.session.docWebMap;
          setDocWebMap(sessionRes.session.docWebMap);
        }

        if (docParam) {
          await openDocument(docParam).catch(() => {});
          return;
        }

        const sess = sessionRes?.session;
        if (sess?.tab === 'reader' && sess.documentId && docs.some((d) => d.id === sess.documentId)) {
          await openDocument(sess.documentId).catch(() => {});
        } else if (isDesktop && sess?.tab === 'web' && sess.webUrl && /^https?:\/\//i.test(sess.webUrl)) {
          const matchedDoc = docs.find((d) => {
            if (d.sourceType !== 'url') return false;
            if (d.sourceRef === sess.webUrl) return true;
            return sessionRes?.session?.docWebMap?.[d.id]?.url === sess.webUrl;
          });
          if (matchedDoc) {
            await openDocument(matchedDoc.id).catch(() => {});
          } else {
            setWebSession({ url: sess.webUrl, linkedDoc: null });
            setTab('web');
          }
        }
      })
      .finally(() => {
        setSessionReady(true);
      });

    void refreshDueCount();
    return () => {
      if (updateTimerRef.current !== null) {
        window.clearTimeout(updateTimerRef.current);
        updateTimerRef.current = null;
      }
    };
  }, [isDesktop, refreshDocuments, refreshSettings, refreshDueCount, openDocument]);

  // 会话就绪后，持续将当前阅读标签、文章 ID 或网页地址同步至 SQLite 供重启直达恢复
  useEffect(() => {
    if (!sessionReady) return;
    api
      .saveReadingSession({
        tab,
        documentId: activeDoc?.id ?? null,
        webUrl: webSession.url,
      })
      .catch(() => {});
  }, [sessionReady, tab, activeDoc?.id, webSession.url]);

  useEffect(() => {
    /** 应用退出前抢存当前所处页面与文档会话位置。 */
    const onBeforeUnload = () => {
      if (!sessionReady) return;
      void api.saveReadingSessionKeepalive({
        tab,
        documentId: activeDoc?.id ?? null,
        webUrl: webSession.url,
      });
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [sessionReady, tab, activeDoc?.id, webSession.url]);

  /** 持久化更新全局设置并同步到顶部状态。 */
  const handleSaveSettings = async (partial: Partial<AppSettings>) => {
    const { settings: updated } = await api.saveSettings(partial);
    setSettings(updated);
  };

  /** 当文档被编辑或快照同步后刷新当前阅读对象与书架列表。 */
  const handleDocumentUpdated = async (updated: DocumentDetail) => {
    setActiveDoc((prev) => (prev?.id === updated.id ? updated : prev));
    await refreshDocuments();
  };

  /** 当书架文档被删除时，同步清理已打开的阅读状态或原网页伴读缓存网址。 */
  const handleDocumentDeleted = useCallback((deletedId: string, deletedSourceRef?: string) => {
    setActiveDoc((prev) => (prev?.id === deletedId ? null : prev));
    setTab((prevTab) => (prevTab === 'reader' ? 'library' : prevTab));
    setDocWebMap((prev) => {
      if (!(deletedId in prev)) return prev;
      const next = { ...prev };
      delete next[deletedId];
      docWebMapRef.current = next;
      return next;
    });
    setWebSession((prev) => {
      const matchedDoc = prev.linkedDoc?.id === deletedId;
      const matchedUrl =
        Boolean(deletedSourceRef) && Boolean(prev.url) && prev.url === deletedSourceRef;
      if (matchedDoc || matchedUrl) {
        return { url: '', linkedDoc: null };
      }
      return prev;
    });
  }, []);

  /** 切换至全局笔记库并聚焦到指定笔记 ID。 */
  const handleOpenNotesLibrary = useCallback((noteId?: string) => {
    setActiveNoteId(noteId ?? null);
    setTab('notes');
  }, []);

  /** 从全局笔记或页面锚点直接打开原网页伴读并定位目标子页。 */
  const handleOpenNoteWebUrl = useCallback(
    async (rawUrl: string) => {
      const url = rawUrl.trim();
      if (!url || !/^https?:\/\//i.test(url)) return;
      if (!isDesktop) {
        window.open(url, '_blank', 'noopener,noreferrer');
        return;
      }

      let matchedSummary: DocumentSummary | undefined;
      try {
        const targetHost = new URL(url).hostname.toLowerCase();
        matchedSummary = documents.find((d) => {
          if (d.sourceType !== 'url') return false;
          try {
            return new URL(d.sourceRef).hostname.toLowerCase() === targetHost;
          } catch {
            return d.sourceRef === url;
          }
        });
      } catch {
        // ignore
      }

      let linkedDoc: DocumentDetail | null = null;
      if (matchedSummary) {
        try {
          const res = await api.getDocument(matchedSummary.id);
          linkedDoc = res.document;
        } catch {
          linkedDoc = null;
        }
      }
      setWebSession({ url, linkedDoc });
      setTab('web');
    },
    [documents, isDesktop]
  );

  /** 从全局笔记回跳至原英文文章或原网页伴读来源。 */
  const handleJumpToNoteSource = useCallback(
    async (note: NoteItem) => {
      const isWebKey =
        note.documentId?.startsWith('web:') || note.documentId?.startsWith('web-site:');
      if (note.documentId && !isWebKey) {
        try {
          await openDocument(note.documentId);
          return;
        } catch {
          // Document may have been deleted; fall back to sourceUrl below if available
        }
      }
      const url = note.documentId?.startsWith('web:')
        ? note.documentId.slice(4)
        : note.sourceUrl;
      if (url && /^https?:\/\//i.test(url)) {
        await handleOpenNoteWebUrl(url);
      }
    },
    [handleOpenNoteWebUrl, openDocument]
  );

  /** 记录原网页伴读的当前网址滚动位置到本地及会话记忆表。 */
  const handleWebScrollSave = useCallback((url: string, scrollY: number, scrollRatio: number) => {
    const now = new Date().toISOString();
    setWebScrollMap((prev) => ({
      ...prev,
      [url]: { scrollY, scrollRatio, updatedAt: now },
    }));
    api
      .saveReadingSession({
        tab: 'web',
        webUrl: url,
        webScrollUpdate: { url, scrollY, scrollRatio },
      })
      .catch(() => {});
  }, []);

  /** 记录书架网页文档最近访问的子页面 URL、标题、已读页集合、整站估算页数与滚动记忆点。 */
  const handleDocWebUpdate = useCallback(
    (
      documentId: string,
      url: string,
      scrollY: number,
      scrollRatio: number,
      pageTitle?: string,
      totalPages?: number
    ) => {
      if (!documentId || !/^https?:\/\//i.test(url)) return;
      const now = new Date().toISOString();
      const normalizedUrl = normalizeWebVisitUrl(url);
      const cleanTitle = typeof pageTitle === 'string' ? pageTitle.trim().slice(0, 200) : '';
      const cleanTotalPages =
        typeof totalPages === 'number' && Number.isFinite(totalPages) && totalPages >= 2
          ? Math.min(5000, Math.round(totalPages))
          : 0;
      setDocWebMap((prev) => {
        const prevDoc = prev[documentId];
        const visitedSet = new Set<string>(
          prevDoc?.visitedUrls && prevDoc.visitedUrls.length > 0
            ? prevDoc.visitedUrls
            : prevDoc?.url
              ? [normalizeWebVisitUrl(prevDoc.url)]
              : []
        );
        visitedSet.add(normalizedUrl);
        const samePage = prevDoc ? normalizeWebVisitUrl(prevDoc.url) === normalizedUrl : false;
        const nextTitle = cleanTitle || (samePage ? prevDoc?.pageTitle || '' : '');
        const nextTotalPages = Math.max(prevDoc?.totalPages ?? 0, cleanTotalPages);
        const point: DocWebPoint = {
          url,
          scrollY,
          scrollRatio,
          ...(nextTitle ? { pageTitle: nextTitle } : {}),
          visitedUrls: Array.from(visitedSet).slice(-200),
          ...(nextTotalPages >= 2 ? { totalPages: nextTotalPages } : {}),
          updatedAt: now,
        };
        const next = { ...prev, [documentId]: point };
        docWebMapRef.current = next;
        return next;
      });
      api
        .saveReadingSession({
          docWebUpdate: {
            documentId,
            url,
            scrollY,
            scrollRatio,
            pageTitle: cleanTitle || undefined,
            totalPages: cleanTotalPages >= 2 ? cleanTotalPages : undefined,
          },
        })
        .catch(() => {});
    },
    []
  );

  /** 打开内置示范精读文章（若用户未删除则直接打开）。 */
  const handleOpenSampleDocument = useCallback(async () => {
    const docs = documents.length > 0 ? documents : await refreshDocuments();
    const target = docs.find((d) => d.id === 'sample-deep-reading') ?? docs[0];
    if (target) {
      await openDocument(target.id);
    }
  }, [documents, refreshDocuments, openDocument]);

  return (
    <div className="min-h-screen bg-[#faf7f2] text-stone-900">
      {/* Global Top Bar */}
      <header className="sticky top-0 z-30 flex h-[52px] items-center justify-between border-b border-stone-200 bg-white/95 px-5 backdrop-blur-xs">
        <div className="flex items-center gap-6">
          <button
            type="button"
            onClick={() => setTab('library')}
            className="flex items-center gap-2 text-left"
          >
            <img
              src="/favicon.svg"
              alt="SyntaxDesk"
              className="h-7 w-7 rounded-lg shadow-xs ring-1 ring-stone-200/80"
            />
            <span className="text-base font-bold tracking-tight text-stone-900">SyntaxDesk</span>
            <span className="hidden rounded-md bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 sm:inline">
              技术·学术英文精读
            </span>
          </button>

          <nav className="flex items-center gap-1 text-xs font-medium">
            <button
              type="button"
              onClick={() => setTab('library')}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition ${
                tab === 'library'
                  ? 'bg-stone-900 text-white'
                  : 'text-stone-600 hover:bg-stone-100 hover:text-stone-900'
              }`}
            >
              <Library className="h-3.5 w-3.5" />
              书架
            </button>
            <button
              type="button"
              onClick={() => setTab('web')}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition ${
                tab === 'web'
                  ? 'bg-stone-900 text-white'
                  : 'text-stone-600 hover:bg-stone-100 hover:text-stone-900'
              }`}
            >
              <Globe className="h-3.5 w-3.5" />
              原网页伴读
            </button>
            {activeDoc && (
              <button
                type="button"
                onClick={() => setTab('reader')}
                className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition ${
                  tab === 'reader'
                    ? 'bg-stone-900 text-white'
                    : 'text-stone-600 hover:bg-stone-100 hover:text-stone-900'
                }`}
              >
                <BookOpenCheck className="h-3.5 w-3.5" />
                正在阅读
              </button>
            )}
            <button
              type="button"
              onClick={() => handleOpenNotesLibrary()}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition ${
                tab === 'notes'
                  ? 'bg-stone-900 text-white'
                  : 'text-stone-600 hover:bg-stone-100 hover:text-stone-900'
              }`}
            >
              <NotebookPen className="h-3.5 w-3.5" />
              笔记库
            </button>
            <button
              type="button"
              onClick={() => {
                refreshDueCount();
                setTab('bookmarks');
              }}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition ${
                tab === 'bookmarks'
                  ? 'bg-stone-900 text-white'
                  : 'text-stone-600 hover:bg-stone-100 hover:text-stone-900'
              }`}
            >
              <BookMarked className="h-3.5 w-3.5" />
              复习中心
              {dueCount > 0 && (
                <span className="rounded-full bg-amber-500 px-1.5 py-0.2 text-[10px] font-bold text-white">
                  {dueCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setTab('settings')}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition ${
                tab === 'settings'
                  ? 'bg-stone-900 text-white'
                  : 'text-stone-600 hover:bg-stone-100 hover:text-stone-900'
              }`}
            >
              <Settings className="h-3.5 w-3.5" />
              设置
            </button>
          </nav>
        </div>

        <div className="hidden items-center gap-2.5 text-[11px] text-stone-500 md:flex">
          <span>本地词典：{dictStats.totalCount.toLocaleString()} 词</span>
          {settings && (
            <span className="rounded-md bg-stone-100 px-2 py-0.5 text-stone-600">
              {settings.llmProvider === 'gemini'
                ? `Gemini · ${settings.geminiModel}`
                : `${settings.openaiModel}`}
            </span>
          )}
          {updateInfo?.hasUpdate &&
            updateInfo.latestVersion !== settings?.skippedUpdateVersion && (
              <button
                type="button"
                onClick={() => setShowUpdateModal(true)}
                className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-semibold text-amber-900 transition hover:border-amber-400 hover:bg-amber-100"
              >
                <ArrowUpCircle className="h-3.5 w-3.5 text-amber-600" />
                发现新版 v{updateInfo.latestVersion}
              </button>
            )}
          <button
            type="button"
            onClick={() => setShowOnboarding(true)}
            className="inline-flex items-center gap-1 rounded-lg border border-stone-200 bg-stone-50 px-2 py-1 text-[11px] font-medium text-stone-700 hover:border-amber-400 hover:bg-amber-50 hover:text-amber-900"
          >
            <Compass className="h-3 w-3 text-amber-600" />
            新手指南
          </button>
        </div>
      </header>

      {/* Main Content */}
      {tab === 'library' && (
        <LibraryView
          documents={documents}
          docWebMap={docWebMap}
          onOpenDocument={(id) => openDocument(id)}
          onRefreshDocuments={async () => {
            await refreshDocuments();
          }}
          onDocumentUpdated={handleDocumentUpdated}
          onDocumentDeleted={handleDocumentDeleted}
        />
      )}

      {tab === 'reader' && activeDoc && settings && (
        <ReaderView
          document={activeDoc}
          settings={settings}
          focusSentenceId={focusSentenceId}
          onBackToLibrary={() => {
            refreshDocuments();
            setTab('library');
          }}
          onOpenSettings={() => setTab('settings')}
          onUpdateSettings={handleSaveSettings}
          onDocumentUpdated={handleDocumentUpdated}
          onSwitchToWebView={
            isDesktop
              ? (url, doc) => {
                  setWebSession({ url, linkedDoc: doc });
                  setTab('web');
                }
              : undefined
          }
          onOpenNotesLibrary={handleOpenNotesLibrary}
        />
      )}

      {tab === 'web' && settings && (
        isDesktop ? (
          <WebBrowserReader
            initialUrl={webSession.url}
            linkedDoc={webSession.linkedDoc}
            settings={settings}
            webScrollMap={webScrollMap}
            docWebPoint={
              webSession.linkedDoc ? (docWebMap[webSession.linkedDoc.id] ?? null) : null
            }
            onWebUrlChange={(nextUrl) =>
              setWebSession((prev) => ({ ...prev, url: nextUrl }))
            }
            onWebScrollSave={handleWebScrollSave}
            onDocWebUpdate={handleDocWebUpdate}
            onBackToLibrary={() => {
              refreshDocuments();
              setTab('library');
            }}
            onOpenSettings={() => setTab('settings')}
            onUpdateSettings={handleSaveSettings}
            onDocumentSaved={handleDocumentUpdated}
            onSwitchToPureReader={(doc) => {
              setActiveDoc(doc);
              setFocusSentenceId(null);
              setTab('reader');
            }}
            onOpenNotesLibrary={handleOpenNotesLibrary}
          />
        ) : (
          <div className="mx-auto max-w-2xl px-6 py-16">
            <div className="rounded-2xl border border-stone-200 bg-white p-8 shadow-sm">
              <div className="mb-3 inline-flex items-center gap-2 rounded-lg bg-amber-100 px-2.5 py-1 text-xs font-semibold text-amber-900">
                <Globe className="h-3.5 w-3.5" />
                原网页伴读模式（桌面端专属）
              </div>
              <h2 className="text-lg font-bold text-stone-900">
                请在桌面端运行以使用「100% 原网页显示 + 点击 Next 翻页」
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-stone-600">
                普通浏览器标签页出于跨域和安全策略限制无法内嵌任意外部网页。在项目目录执行以下命令启动
                SyntaxDesk 桌面版（或直接打开桌面安装包），即可在中间栏直接浏览真实网页并自动联动左右两栏：
              </p>
              <pre className="mt-4 overflow-x-auto rounded-xl bg-stone-900 p-4 font-mono text-xs text-amber-300">
                pnpm desktop
              </pre>
              <button
                type="button"
                onClick={() => setTab('library')}
                className="mt-5 rounded-xl bg-stone-900 px-4 py-2 text-xs font-medium text-white hover:bg-stone-800"
              >
                返回书架
              </button>
            </div>
          </div>
        )
      )}

      {tab === 'notes' && (
        <NotesLibraryView
          initialNoteId={activeNoteId}
          onJumpToSource={handleJumpToNoteSource}
          onOpenWebUrl={handleOpenNoteWebUrl}
        />
      )}

      {tab === 'bookmarks' && settings && (
        <BookmarksView
          settings={settings}
          onJumpToSentence={(docId, sentId) => openDocument(docId, sentId)}
          onStatsChanged={refreshDueCount}
        />
      )}

      {tab === 'settings' && settings && (
        <SettingsView
          settings={settings}
          dictStats={dictStats}
          platform={serverPlatform}
          appVersion={appVersion}
          onSaveSettings={handleSaveSettings}
          onRefreshDictStats={async () => {
            await refreshSettings();
          }}
          onOpenOnboarding={() => setShowOnboarding(true)}
          onOpenUpdateModal={(info) => {
            setUpdateInfo(info);
            setShowUpdateModal(true);
            setSettings((prev) => (prev ? { ...prev, lastUpdateCheckAt: info.checkedAt } : prev));
          }}
          onUpdateCheckCompleted={(checkedAt) => {
            setSettings((prev) => (prev ? { ...prev, lastUpdateCheckAt: checkedAt } : prev));
          }}
        />
      )}

      {settings && (
        <OnboardingModal
          open={showOnboarding}
          settings={settings}
          dictStats={dictStats}
          onSaveSettings={handleSaveSettings}
          onRefreshDictStats={async () => {
            await refreshSettings();
          }}
          onOpenSampleDocument={handleOpenSampleDocument}
          onClose={() => setShowOnboarding(false)}
        />
      )}

      <UpdateModal
        open={showUpdateModal}
        updateInfo={updateInfo}
        isDesktop={isDesktop}
        platform={serverPlatform}
        onSkipVersion={async (version) => {
          await handleSaveSettings({ skippedUpdateVersion: version });
        }}
        onClose={() => setShowUpdateModal(false)}
      />
    </div>
  );
}
