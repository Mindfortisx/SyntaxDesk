import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  Columns2,
  Download,
  Eye,
  FileText,
  Globe,
  Loader2,
  NotebookPen,
  PenLine,
  Plus,
  Search,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import type { NoteItem } from '../../shared/types.js';
import { api } from '../api.js';
import { useMarkdownSplitSync } from '../hooks/useMarkdownSplitSync.js';
import {
  createNoteDraftCoordinator,
  extractMarkdownExcerpt,
  renderSafeMarkdownWithLines,
  type NoteDraftCoordinatorState,
  type NoteDraftSnapshot,
} from '../utils/markdown.js';

interface NotesLibraryViewProps {
  initialNoteId?: string | null;
  onJumpToSource: (note: NoteItem) => void;
  onOpenWebUrl?: (url: string) => void;
}

type ScopeFilter = 'all' | 'doc' | 'standalone';
type ViewMode = 'edit' | 'split' | 'preview';

/** 将 ISO 时间戳截取格式化为分钟级列表展示标签。 */
function formatDateLabel(iso: string): string {
  return iso.slice(0, 16).replace('T', ' ');
}

/** 全局学习笔记库视图：支持检索筛选、新建自由笔记、标签管理、双栏同步跟随与导出。 */
export function NotesLibraryView({
  initialNoteId,
  onJumpToSource,
  onOpenWebUrl,
}: NotesLibraryViewProps) {
  const [scope, setScope] = useState<ScopeFilter>('all');
  const [queryInput, setQueryInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [tagInput, setTagInput] = useState('');

  const [viewMode, setViewMode] = useState<ViewMode>('split');
  const [isCompactSplit, setIsCompactSplit] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const previewContainerRef = useRef<HTMLDivElement | null>(null);
  const splitWrapperRef = useRef<HTMLDivElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const [, setStateTick] = useState(0);

  /** 初始化与笔记库视图生命周期绑定的草稿保存协调器。 */
  const coordinatorRef = useRef<ReturnType<typeof createNoteDraftCoordinator> | null>(null);
  if (!coordinatorRef.current) {
    coordinatorRef.current = createNoteDraftCoordinator({
      initialSelectedId: initialNoteId ?? null,
      isMounted: () => mountedRef.current,
      listNotes: (params) => api.listNotes(params),
      updateNote: async (id, input, options) => {
        if (options?.keepalive) {
          const res = await fetch(`/api/notes/${encodeURIComponent(id)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(input),
            keepalive: true,
          });
          if (!res.ok) {
            const payload = (await res.json().catch(() => ({}))) as { error?: string };
            throw new Error(payload.error || `保存失败（HTTP ${res.status}）`);
          }
          return (await res.json()) as { note: NoteItem };
        }
        return api.updateNote(id, input);
      },
      onStateChange: (_next: NoteDraftCoordinatorState) => {
        if (mountedRef.current) {
          setStateTick((t) => t + 1);
        }
      },
    });
  }
  const coordinator = coordinatorRef.current;
  const viewState = coordinator.getState();
  const { notes, loading, selectedId, selectedNote, draft, saveStatus, saveError } = viewState;
  const draftTitle = draft?.title ?? '';
  const draftContent = draft?.content ?? '';
  const draftTags = draft?.tags ?? [];

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 监测编辑主体容器宽度，窄窗口时自动切上下分栏避免左右强平分挤压
  useEffect(() => {
    const el = splitWrapperRef.current;
    if (!el) return;
    /** 根据实际可用宽度切换左右分栏或上下分栏布局。 */
    const updateSplitOrientation = () => {
      setIsCompactSplit(el.clientWidth > 0 && el.clientWidth < 640);
    };
    updateSplitOrientation();

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateSplitOrientation);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', updateSplitOrientation);
    return () => window.removeEventListener('resize', updateSplitOrientation);
  }, []);

  // Debounce search query
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(queryInput.trim());
    }, 200);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  /** 立即清理待执行防抖定时器并冲刷未落库草稿，返回是否成功落库。 */
  const flushPendingSave = useCallback(
    async (keepalive = false): Promise<boolean> => {
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      return coordinator.flushSave(keepalive);
    },
    [coordinator]
  );

  /** 防抖调度全局笔记编辑区 600ms 后的自动保存任务。 */
  const scheduleSave = useCallback(() => {
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void coordinator.flushSave();
    }, 600);
  }, [coordinator]);

  const fetchNotes = useCallback(
    async (preferredId?: string | null) => {
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      await coordinator.refreshNotes({
        scope,
        query: debouncedQuery || undefined,
        preferredId,
      });
    },
    [coordinator, scope, debouncedQuery]
  );

  useEffect(() => {
    void fetchNotes(initialNoteId ?? undefined);
  }, [fetchNotes, initialNoteId]);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const snap = coordinator.getState().draft;
      if (snap?.dirty) {
        void coordinator.persistSnapshot(snap, true);
      }
    };
  }, [coordinator]);

  /** 切换选中笔记前先将上一篇未保存草稿落库；保存失败时阻止切换以保护草稿。 */
  const handleSelectNote = async (note: NoteItem) => {
    if (note.id === selectedId) return;
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const switched = await coordinator.selectNote(note);
    if (switched) {
      setConfirmDeleteId(null);
    }
  };

  /** 新建一篇独立自由笔记并聚焦右侧正文编辑框（当前有保存失败草稿时阻止丢稿切换）。 */
  const handleCreateStandaloneNote = async () => {
    if (creating) return;
    setCreating(true);
    try {
      const savedOk = await flushPendingSave();
      if (!savedOk) return;
      const { note } = await api.createNote({
        title: '新建学习笔记',
        content: '',
      });
      if (!mountedRef.current) return;
      setScope('all');
      setQueryInput('');
      setDebouncedQuery('');
      coordinator.applyCreatedNote(note);
      window.requestAnimationFrame(() => {
        editorRef.current?.focus();
      });
    } finally {
      if (mountedRef.current) setCreating(false);
    }
  };

  /** 局部更新笔记草稿的标题、正文或标签并调度防抖自动保存。 */
  const updateDraftFields = (partial: Partial<Pick<NoteDraftSnapshot, 'title' | 'content' | 'tags'>>) => {
    coordinator.updateDraftFields(partial);
    scheduleSave();
  };

  /** 为当前笔记添加一个去重后的自定义标签。 */
  const handleAddTag = () => {
    const clean = tagInput.trim();
    if (!clean || !draft) return;
    if (draftTags.some((t) => t.toLowerCase() === clean.toLowerCase())) {
      setTagInput('');
      return;
    }
    const nextTags = [...draftTags, clean];
    setTagInput('');
    updateDraftFields({ tags: nextTags });
  };

  /** 从当前笔记移除指定标签。 */
  const handleRemoveTag = (tagToRemove: string) => {
    const nextTags = draftTags.filter((t) => t !== tagToRemove);
    updateDraftFields({ tags: nextTags });
  };

  /** 删除指定笔记并自动切换选中列表中的下一条。 */
  const handleDeleteNote = async (id: string) => {
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    await api.deleteNote(id);
    if (!mountedRef.current) return;
    setConfirmDeleteId(null);
    coordinator.applyDeletedNote(id);
  };

  /** 将当前选中的单篇笔记导出为 .md 文件。 */
  const handleExportSingle = async () => {
    if (!selectedNote) return;
    const savedOk = await flushPendingSave();
    if (!savedOk) return;
    await api.exportNotes({
      id: selectedNote.id,
      filenameHint: draftTitle || selectedNote.title,
    });
  };

  /** 将当前筛选范围下的全部笔记合并导出为 .md 文件。 */
  const handleExportAll = async () => {
    const savedOk = await flushPendingSave();
    if (!savedOk) return;
    await api.exportNotes({
      scope,
      q: debouncedQuery || undefined,
    });
  };

  const renderedHtml = useMemo(() => renderSafeMarkdownWithLines(draftContent), [draftContent]);

  const { syncFromEditorCursor, handlePreviewClick } = useMarkdownSplitSync({
    textareaRef: editorRef,
    previewRef: previewContainerRef,
    content: draftContent,
    enabled: Boolean(selectedNote) && viewMode === 'split',
    onNavigateWebUrl: async (url) => {
      const savedOk = await flushPendingSave();
      if (!savedOk) return;
      onOpenWebUrl?.(url);
    },
  });

  return (
    <div className="flex h-[calc(100vh-52px)] overflow-hidden bg-[#faf7f2]">
      {/* Left Sidebar: Search + Filter + List */}
      <aside className="flex w-[320px] shrink-0 flex-col border-r border-stone-200 bg-white">
        <div className="space-y-2.5 border-b border-stone-200 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-sm font-bold text-stone-900">
              <NotebookPen className="h-4 w-4 text-amber-700" />
              <span>全局笔记库</span>
              <span className="rounded-md bg-stone-100 px-1.5 py-0.5 text-[10px] font-semibold text-stone-600">
                {notes.length}
              </span>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={creating}
                onClick={handleCreateStandaloneNote}
                className="flex items-center gap-1 rounded-lg bg-stone-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-stone-800 disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                新建笔记
              </button>
              <button
                type="button"
                onClick={handleExportAll}
                title="导出当前列表全部笔记为 Markdown"
                className="rounded-lg border border-stone-200 p-1.5 text-stone-600 hover:bg-stone-100 hover:text-stone-900"
              >
                <Download className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2 rounded-xl border border-stone-200 bg-stone-50 px-2.5 py-1.5 focus-within:border-amber-600 focus-within:bg-white">
            <Search className="h-3.5 w-3.5 shrink-0 text-stone-400" />
            <input
              type="text"
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              placeholder="搜索标题、正文、原文或标签..."
              className="w-full bg-transparent text-xs text-stone-800 outline-none placeholder:text-stone-400"
            />
            {queryInput && (
              <button
                type="button"
                onClick={() => setQueryInput('')}
                className="text-stone-400 hover:text-stone-700"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1 text-[11px]">
            {(
              [
                { id: 'all', label: '全部' },
                { id: 'doc', label: '文章/网页笔记' },
                { id: 'standalone', label: '自由笔记' },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={async () => {
                  await flushPendingSave();
                  setScope(item.id);
                }}
                className={`rounded-lg px-2.5 py-1 font-medium transition ${
                  scope === item.id
                    ? 'bg-amber-100 text-amber-900'
                    : 'text-stone-600 hover:bg-stone-100'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="thin-scroll flex-1 divide-y divide-stone-100 overflow-y-auto">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-xs text-stone-500">
              <Loader2 className="h-4 w-4 animate-spin" />
              加载笔记中...
            </div>
          ) : notes.length === 0 ? (
            <div className="px-6 py-12 text-center text-xs leading-relaxed text-stone-500">
              <p className="font-medium text-stone-700">暂无匹配笔记</p>
              <p className="mt-1.5">
                点击右上角「新建笔记」记录自由笔记，或在阅读文章/网页时点击底部「本文笔记」及「摘录笔记」。
              </p>
            </div>
          ) : (
            notes.map((n) => {
              const active = n.id === selectedId;
              const isWeb = Boolean(n.documentId?.startsWith('web:') || n.sourceUrl);
              return (
                <button
                  key={n.id}
                  type="button"
                  onClick={() => handleSelectNote(n)}
                  className={`w-full px-3.5 py-3 text-left transition ${
                    active ? 'bg-amber-50/85 ring-1 ring-inset ring-amber-200' : 'hover:bg-stone-50'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="line-clamp-1 text-xs font-semibold text-stone-900">
                      {n.title}
                    </h3>
                    <span className="shrink-0 text-[10px] text-stone-400">
                      {n.updatedAt.slice(5, 10)}
                    </span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-stone-500">
                    {extractMarkdownExcerpt(n.content)}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {n.documentId ? (
                      <span className="inline-flex max-w-[180px] items-center gap-1 truncate rounded bg-stone-100 px-1.5 py-0.5 text-[10px] text-stone-600">
                        {isWeb ? (
                          <Globe className="h-2.5 w-2.5 shrink-0 text-sky-600" />
                        ) : (
                          <FileText className="h-2.5 w-2.5 shrink-0 text-amber-700" />
                        )}
                        <span className="truncate">{n.documentTitle || n.sourceUrl || '关联文档'}</span>
                      </span>
                    ) : (
                      <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">
                        自由笔记
                      </span>
                    )}
                    {n.tags.slice(0, 2).map((t) => (
                      <span
                        key={t}
                        className="rounded bg-amber-100/70 px-1.5 py-0.5 text-[10px] text-amber-900"
                      >
                        #{t}
                      </span>
                    ))}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Right Main Editor / Preview Workspace */}
      <main className="flex min-w-0 flex-1 flex-col">
        {!selectedNote ? (
          <div className="flex flex-1 flex-col items-center justify-center px-8 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-100 text-amber-800">
              <NotebookPen className="h-6 w-6" />
            </div>
            <h2 className="text-base font-bold text-stone-900">SyntaxDesk 学习笔记库</h2>
            <p className="mt-2 max-w-md text-xs leading-relaxed text-stone-500">
              每篇文章与网页的随读笔记、划选原文摘录、AI 语法解析转存以及自由技术笔记都会自动汇集于此，支持实时 Markdown 编辑预览与一键导出为 `.md`。
            </p>
            <button
              type="button"
              onClick={handleCreateStandaloneNote}
              className="mt-5 flex items-center gap-1.5 rounded-xl bg-stone-900 px-4 py-2 text-xs font-medium text-white hover:bg-stone-800"
            >
              <Plus className="h-3.5 w-3.5" />
              新建第一篇自由笔记
            </button>
          </div>
        ) : (
          <>
            {/* Note Top Toolbar */}
            <div className="space-y-2 border-b border-stone-200 bg-white px-5 py-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <input
                  type="text"
                  value={draftTitle}
                  onChange={(e) => updateDraftFields({ title: e.target.value })}
                  placeholder="输入笔记标题..."
                  className="min-w-[200px] flex-1 bg-transparent text-base font-bold text-stone-900 outline-none placeholder:text-stone-400"
                />

                <div className="flex flex-wrap items-center gap-2">
                  {saveStatus === 'saving' ? (
                    <span className="text-[11px] text-stone-500">保存中...</span>
                  ) : saveStatus === 'saved' ? (
                    <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700">
                      <Check className="h-3 w-3" />
                      已保存
                    </span>
                  ) : saveStatus === 'dirty' ? (
                    <span className="text-[11px] text-amber-700">待保存</span>
                  ) : saveStatus === 'error' ? (
                    <span className="inline-flex items-center gap-1.5 text-[11px] text-rose-600" title={saveError ?? undefined}>
                      <span>{saveError ? `保存失败：${saveError}` : '保存失败'}</span>
                      <button
                        type="button"
                        onClick={() => void flushPendingSave()}
                        className="rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 font-medium text-rose-700 hover:bg-rose-100"
                      >
                        重试保存
                      </button>
                    </span>
                  ) : null}

                  <div className="flex items-center rounded-lg border border-stone-200 bg-stone-50 p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setViewMode('edit')}
                      className={`flex items-center gap-1 rounded px-2 py-1 font-medium transition ${
                        viewMode === 'edit'
                          ? 'bg-stone-900 text-white'
                          : 'text-stone-600 hover:bg-stone-100'
                      }`}
                    >
                      <PenLine className="h-3 w-3" />
                      编辑
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode('split')}
                      className={`hidden items-center gap-1 rounded px-2 py-1 font-medium transition md:flex ${
                        viewMode === 'split'
                          ? 'bg-stone-900 text-white'
                          : 'text-stone-600 hover:bg-stone-100'
                      }`}
                    >
                      <Columns2 className="h-3 w-3" />
                      分栏
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode('preview')}
                      className={`flex items-center gap-1 rounded px-2 py-1 font-medium transition ${
                        viewMode === 'preview'
                          ? 'bg-stone-900 text-white'
                          : 'text-stone-600 hover:bg-stone-100'
                      }`}
                    >
                      <Eye className="h-3 w-3" />
                      预览
                    </button>
                  </div>

                  {(selectedNote.documentId || selectedNote.sourceUrl) && (
                    <button
                      type="button"
                      onClick={async () => {
                        const savedOk = await flushPendingSave();
                        if (!savedOk) return;
                        onJumpToSource(selectedNote);
                      }}
                      className="flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100"
                    >
                      <ArrowUpRight className="h-3.5 w-3.5" />
                      回原文
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={handleExportSingle}
                    className="flex items-center gap-1 rounded-lg border border-stone-200 bg-white px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100"
                  >
                    <Download className="h-3.5 w-3.5" />
                    导出 .md
                  </button>

                  {confirmDeleteId === selectedNote.id ? (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleDeleteNote(selectedNote.id)}
                        className="rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-700"
                      >
                        确认删除
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="rounded-lg border border-stone-200 px-2 py-1 text-xs text-stone-600 hover:bg-stone-100"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(selectedNote.id)}
                      title="删除笔记"
                      className="rounded-lg border border-stone-200 p-1.5 text-stone-500 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>

              {/* Tags & Meta Row */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-500">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Tag className="h-3 w-3 text-stone-400" />
                  {draftTags.map((t) => (
                    <span
                      key={t}
                      className="inline-flex items-center gap-1 rounded-md bg-amber-100/75 px-2 py-0.5 text-[11px] font-medium text-amber-900"
                    >
                      #{t}
                      <button
                        type="button"
                        onClick={() => handleRemoveTag(t)}
                        className="text-amber-700 hover:text-amber-950"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </span>
                  ))}
                  <input
                    type="text"
                    value={tagInput}
                    onChange={(e) => setTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddTag();
                      }
                    }}
                    placeholder="+ 添加标签回车"
                    className="w-28 rounded border border-dashed border-stone-300 bg-stone-50 px-2 py-0.5 text-[11px] text-stone-700 outline-none focus:border-amber-600 focus:bg-white"
                  />
                </div>

                <div className="flex items-center gap-3 text-[11px] text-stone-400">
                  {selectedNote.documentTitle && (
                    <span className="max-w-[260px] truncate">
                      来源：{selectedNote.documentTitle}
                    </span>
                  )}
                  <span>更新于 {formatDateLabel(selectedNote.updatedAt)}</span>
                </div>
              </div>
            </div>

            {/* Editor & Markdown Preview Split */}
            <div
              ref={splitWrapperRef}
              className={`flex min-h-0 flex-1 overflow-hidden ${
                isCompactSplit ? 'flex-col' : 'flex-row'
              }`}
            >
              {viewMode !== 'preview' && (
                <div
                  className={`flex min-h-0 flex-1 flex-col ${
                    viewMode === 'split'
                      ? isCompactSplit
                        ? 'border-b border-stone-200'
                        : 'border-r border-stone-200'
                      : ''
                  }`}
                >
                  <textarea
                    ref={editorRef}
                    value={draftContent}
                    onChange={(e) => {
                      updateDraftFields({ content: e.target.value });
                      syncFromEditorCursor(true);
                    }}
                    onKeyUp={() => syncFromEditorCursor(true)}
                    onClick={() => syncFromEditorCursor(true)}
                    onSelect={() => syncFromEditorCursor(true)}
                    onFocus={() => syncFromEditorCursor(false)}
                    placeholder="开始使用 Markdown 撰写技术笔记、语法总结或阅读体会（支持分栏光标跟随）..."
                    className="thin-scroll h-full w-full resize-none bg-white px-6 py-5 font-mono text-sm leading-relaxed text-stone-800 outline-none placeholder:text-stone-400"
                  />
                </div>
              )}

              {viewMode !== 'edit' && (
                <div
                  ref={previewContainerRef}
                  onClick={handlePreviewClick}
                  className="thin-scroll min-h-0 flex-1 overflow-y-auto bg-[#faf7f2] px-7 py-5"
                >
                  {draftContent.trim() ? (
                    <div
                      className="note-markdown mx-auto max-w-3xl"
                      dangerouslySetInnerHTML={{ __html: renderedHtml }}
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center text-xs text-stone-400">
                      {isCompactSplit ? '下方' : '右侧'}将实时预览 Markdown 排版效果
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </main>
    </div>
  );
}
