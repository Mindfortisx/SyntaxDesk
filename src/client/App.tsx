import { useCallback, useEffect, useState } from 'react';
import { BookMarked, BookOpenCheck, Globe, Library, NotebookPen, Settings } from 'lucide-react';
import type {
  AppSettings,
  DictStats,
  DocumentDetail,
  DocumentSummary,
  NoteItem,
} from '../shared/types.js';
import { api } from './api.js';
import { BookmarksView } from './components/BookmarksView.js';
import { LibraryView } from './components/LibraryView.js';
import { NotesLibraryView } from './components/NotesLibraryView.js';
import { ReaderView } from './components/ReaderView.js';
import { SettingsView } from './components/SettingsView.js';
import { WebBrowserReader } from './components/WebBrowserReader.js';

type NavTab = 'library' | 'reader' | 'web' | 'notes' | 'bookmarks' | 'settings';

/** SyntaxDesk 顶层应用组件：管理全局导航、书架数据、阅读器状态与全局设置。 */
export function App() {
  const isDesktop = typeof window !== 'undefined' && Boolean(window.syntaxdeskDesktop?.isElectron);
  const [tab, setTab] = useState<NavTab>('library');
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [activeDoc, setActiveDoc] = useState<DocumentDetail | null>(null);
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
  const [webSession, setWebSession] = useState<{ url: string; linkedDoc: DocumentDetail | null }>({
    url: '',
    linkedDoc: null,
  });
  const [focusSentenceId, setFocusSentenceId] = useState<string | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [serverPlatform, setServerPlatform] = useState<string>('');
  const [dueCount, setDueCount] = useState<number>(0);
  const [dictStats, setDictStats] = useState<DictStats>({
    totalCount: 0,
    taggedCount: 0,
    source: 'empty',
  });

  const refreshDocuments = useCallback(async () => {
    const res = await api.listDocuments();
    setDocuments(res.documents);
  }, []);

  const refreshSettings = useCallback(async () => {
    const res = await api.getSettings();
    setSettings(res.settings);
    setDictStats(res.dict);
    if (res.platform) {
      setServerPlatform(res.platform);
    }
  }, []);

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
        setWebSession({ url: document.sourceRef, linkedDoc: document });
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
    refreshDocuments();
    refreshSettings();
    refreshDueCount();

    const docParam = new URLSearchParams(window.location.search).get('doc');
    if (docParam) {
      const cleanUrl = window.location.pathname + window.location.hash;
      window.history.replaceState({}, '', cleanUrl);
      openDocument(docParam).catch(() => {});
    }
  }, [refreshDocuments, refreshSettings, refreshDueCount, openDocument]);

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

  const handleOpenNotesLibrary = useCallback((noteId?: string) => {
    setActiveNoteId(noteId ?? null);
    setTab('notes');
  }, []);

  const handleJumpToNoteSource = useCallback(
    async (note: NoteItem) => {
      if (note.documentId && !note.documentId.startsWith('web:')) {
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
        if (isDesktop) {
          setWebSession({ url, linkedDoc: null });
          setTab('web');
        } else {
          window.open(url, '_blank', 'noopener,noreferrer');
        }
      }
    },
    [isDesktop, openDocument]
  );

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
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-stone-900 text-amber-400">
              <BookOpenCheck className="h-4 w-4" />
            </div>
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

        <div className="hidden items-center gap-3 text-[11px] text-stone-500 md:flex">
          <span>本地词典：{dictStats.totalCount.toLocaleString()} 词</span>
          {settings && (
            <span className="rounded-md bg-stone-100 px-2 py-0.5 text-stone-600">
              {settings.llmProvider === 'gemini'
                ? `Gemini · ${settings.geminiModel}`
                : `${settings.openaiModel}`}
            </span>
          )}
        </div>
      </header>

      {/* Main Content */}
      {tab === 'library' && (
        <LibraryView
          documents={documents}
          onOpenDocument={(id) => openDocument(id)}
          onRefreshDocuments={refreshDocuments}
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
          onSaveSettings={handleSaveSettings}
          onRefreshDictStats={refreshSettings}
        />
      )}
    </div>
  );
}
