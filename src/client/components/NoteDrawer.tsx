import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
} from 'react';
import {
  Check,
  ChevronDown,
  Columns2,
  Download,
  ExternalLink,
  Eye,
  GripVertical,
  Heading3,
  ListTodo,
  Loader2,
  MapPin,
  NotebookPen,
  PanelBottom,
  PenLine,
  Quote,
  Rows2,
} from 'lucide-react';
import {
  DEFAULT_SHORTCUT_TOGGLE_NOTES,
  formatShortcutDisplay,
  matchesShortcut,
} from '../../shared/shortcuts.js';
import type { NotesDock } from '../../shared/workbenchLayout.js';
import { api } from '../api.js';
import { useMarkdownSplitSync } from '../hooks/useMarkdownSplitSync.js';
import {
  appendMarkdownBlock,
  insertWebPageMarkerAtCursor,
  renderSafeMarkdownWithLines,
  upsertWebPageMarker,
} from '../utils/markdown.js';

export interface NoteDrawerHandle {
  appendSnippet: (markdown: string, toastLabel?: string) => void;
  open: () => void;
  close: () => void;
  toggle: () => void;
  flushSave: () => Promise<void>;
}

interface NoteDrawerProps {
  documentId: string;
  documentTitle: string;
  sourceUrl?: string;
  toggleShortcut?: string;
  dock?: NotesDock;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  onChangeDock?: (dock: NotesDock) => void;
  panelHeaderDragProps?: HTMLAttributes<HTMLElement>;
  currentWebPage?: { url: string; title: string } | null;
  onNavigateWebUrl?: (url: string) => void;
  onDragHeightChange?: (dragging: boolean) => void;
  onOpenNotesLibrary?: (noteId?: string) => void;
  onDrawerStateChange?: (state: { visible: boolean; charCount: number }) => void;
}

type ViewMode = 'edit' | 'split' | 'preview';
type SaveStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

interface NoteSnapshot {
  noteId: string | null;
  title: string;
  content: string;
  dirty: boolean;
  documentId: string;
  documentTitle: string;
  sourceUrl: string;
}

/** 根据关联文档或网页标题生成默认阅读笔记标题。 */
function defaultNoteTitle(documentTitle: string): string {
  const clean = documentTitle.trim();
  return clean ? `${clean} - 阅读笔记` : '阅读笔记';
}

/** 支持底部抽屉与左右侧栏停靠自适应（侧栏自动切上下分栏）、光标同步与网页连续路标的 Markdown 笔记本。 */
export const NoteDrawer = forwardRef<NoteDrawerHandle, NoteDrawerProps>(function NoteDrawer(
  {
    documentId,
    documentTitle,
    sourceUrl = '',
    toggleShortcut = DEFAULT_SHORTCUT_TOGGLE_NOTES,
    dock = 'bottom',
    expanded: controlledExpanded,
    onExpandedChange,
    onChangeDock,
    panelHeaderDragProps,
    currentWebPage = null,
    onNavigateWebUrl,
    onDragHeightChange,
    onOpenNotesLibrary,
    onDrawerStateChange,
  },
  ref
) {
  const isSideDock = dock === 'left' || dock === 'right';
  const [internalExpanded, setInternalExpanded] = useState(false);
  const isControlled = controlledExpanded !== undefined;
  const expanded = isControlled ? controlledExpanded : internalExpanded;

  const setExpanded = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const targetVal = typeof next === 'function' ? next(expanded) : next;
      if (!isControlled) setInternalExpanded(targetVal);
      onExpandedChange?.(targetVal);
    },
    [expanded, isControlled, onExpandedChange]
  );

  const [height, setHeight] = useState(260);
  const [sideSplitRatio, setSideSplitRatio] = useState(0.52);
  const [viewMode, setViewMode] = useState<ViewMode>('split');

  const [noteId, setNoteId] = useState<string | null>(null);
  const [title, setTitle] = useState(() => defaultNoteTitle(documentTitle));
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const previewContainerRef = useRef<HTMLDivElement | null>(null);
  const sideBodyRef = useRef<HTMLDivElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);
  const creatingPromiseRef = useRef<Promise<string | null> | null>(null);
  const mountedRef = useRef(true);
  const sourceUrlRef = useRef(sourceUrl);
  const lastTrackedWebUrlRef = useRef(currentWebPage?.url ?? '');

  sourceUrlRef.current = sourceUrl;

  const snapshotRef = useRef<NoteSnapshot>({
    noteId: null,
    title: defaultNoteTitle(documentTitle),
    content: '',
    dirty: false,
    documentId,
    documentTitle,
    sourceUrl,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** 展示笔记栏轻提示消息并在 2.2 秒后自动隐藏。 */
  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) setToastMsg(null);
    }, 2200);
  }, []);

  /** 将当前未保存的笔记草稿快照持久化到后端，支持卸载时 keepalive 发送。 */
  const persistSnapshot = useCallback(async (snap: NoteSnapshot, keepalive = false) => {
    if (!snap.dirty) return snap.noteId;
    if (!snap.noteId && !snap.content.trim()) {
      return null;
    }

    /** 判断正在保存的快照是否仍属于当前展示中的文档，防止切文串写状态。 */
    const activeDocMatches = () =>
      mountedRef.current && snapshotRef.current.documentId === snap.documentId;

    if (activeDocMatches()) {
      setSaveStatus('saving');
      setSaveError(null);
    }

    try {
      let savedId = snap.noteId;
      if (!savedId) {
        if (!creatingPromiseRef.current) {
          creatingPromiseRef.current = api
            .createNote({
              title: snap.title,
              content: snap.content,
              documentId: snap.documentId,
              documentTitle: snap.documentTitle,
              sourceUrl: snap.sourceUrl,
              reuseExisting: true,
            })
            .then(({ note }) => note.id)
            .finally(() => {
              creatingPromiseRef.current = null;
            });
        }
        savedId = await creatingPromiseRef.current;
      } else if (keepalive) {
        await fetch(`/api/notes/${encodeURIComponent(savedId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: snap.title,
            content: snap.content,
            documentTitle: snap.documentTitle,
            sourceUrl: snap.sourceUrl,
          }),
          keepalive: true,
        });
      } else {
        await api.updateNote(savedId, {
          title: snap.title,
          content: snap.content,
          documentTitle: snap.documentTitle,
          sourceUrl: snap.sourceUrl,
        });
      }

      if (activeDocMatches()) {
        snapshotRef.current.noteId = savedId;
        if (
          snapshotRef.current.content === snap.content &&
          snapshotRef.current.title === snap.title
        ) {
          snapshotRef.current.dirty = false;
          setSaveStatus('saved');
        }
        setNoteId(savedId);
      }
      return savedId;
    } catch (err) {
      if (activeDocMatches()) {
        setSaveStatus('error');
        setSaveError(err instanceof Error ? err.message : '自动保存失败');
      }
      return snap.noteId;
    }
  }, []);

  const scheduleSave = useCallback(
    (delayMs = 600) => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        void persistSnapshot({ ...snapshotRef.current });
      }, delayMs);
    },
    [persistSnapshot]
  );

  /** 立即冲刷待保存草稿（停靠方位切换或跳转原文前调用，保证零丢字）。 */
  const flushSaveNow = useCallback(async () => {
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (snapshotRef.current.dirty && snapshotRef.current.content.trim()) {
      await persistSnapshot({ ...snapshotRef.current });
    }
  }, [persistSnapshot]);

  // 仅当核心归属键 documentId 变化时才重新加载笔记，网页子页翻页不打断当前笔记上下文
  useEffect(() => {
    const seq = ++loadSeqRef.current;

    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }

    const prev = snapshotRef.current;
    if (prev.documentId !== documentId && prev.dirty && prev.content.trim()) {
      void persistSnapshot({ ...prev });
    }

    const initialSourceUrl = sourceUrlRef.current;
    const nextDefaultTitle = defaultNoteTitle(documentTitle);
    snapshotRef.current = {
      noteId: null,
      title: nextDefaultTitle,
      content: '',
      dirty: false,
      documentId,
      documentTitle,
      sourceUrl: initialSourceUrl,
    };
    lastTrackedWebUrlRef.current = initialSourceUrl;

    setNoteId(null);
    setTitle(nextDefaultTitle);
    setContent('');
    setSaveStatus('idle');
    setSaveError(null);
    setLoading(true);

    api
      .getNoteForDocument(documentId, initialSourceUrl)
      .then(({ note }) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        if (note) {
          snapshotRef.current = {
            noteId: note.id,
            title: note.title,
            content: note.content,
            dirty: false,
            documentId,
            documentTitle: note.documentTitle || documentTitle,
            sourceUrl: note.sourceUrl || initialSourceUrl,
          };
          setNoteId(note.id);
          setTitle(note.title);
          setContent(note.content);
          setSaveStatus('saved');
        }
      })
      .catch(() => {
        // 找不到旧笔记时保持干净空草稿
      })
      .finally(() => {
        if (mountedRef.current && loadSeqRef.current === seq) {
          setLoading(false);
        }
      });
  }, [documentId, persistSnapshot]);

  // 同步文档标题与最新子页 URL 元信息但不触发笔记清空
  useEffect(() => {
    snapshotRef.current.documentTitle = documentTitle;
    snapshotRef.current.sourceUrl = sourceUrl;
    if (!snapshotRef.current.noteId && !snapshotRef.current.dirty) {
      const nextDefault = defaultNoteTitle(documentTitle);
      snapshotRef.current.title = nextDefault;
      setTitle(nextDefault);
    }
  }, [documentTitle, sourceUrl]);

  // 组件卸载前抢存尚未落盘的修改
  useEffect(() => {
    return () => {
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
      }
      const snap = snapshotRef.current;
      if (snap.dirty && snap.content.trim()) {
        void persistSnapshot({ ...snap }, true);
      }
    };
  }, [persistSnapshot]);

  const applyContentChange = useCallback(
    (nextContent: string, delayMs = 600) => {
      setContent(nextContent);
      snapshotRef.current.content = nextContent;
      snapshotRef.current.dirty = true;
      setSaveStatus('dirty');
      scheduleSave(delayMs);
    },
    [scheduleSave]
  );

  const applyTitleChange = useCallback(
    (nextTitle: string) => {
      setTitle(nextTitle);
      snapshotRef.current.title = nextTitle;
      snapshotRef.current.dirty = true;
      setSaveStatus('dirty');
      scheduleSave(600);
    },
    [scheduleSave]
  );

  // 原网页伴读翻页时：若当前已有笔记正文且切到了新子页，自动插入或原地更新末尾空路标防刷屏
  useEffect(() => {
    const nextUrl = currentWebPage?.url?.trim() || '';
    if (!nextUrl || loading) return;
    if (snapshotRef.current.documentId !== documentId) return;
    if (nextUrl === lastTrackedWebUrlRef.current) return;

    lastTrackedWebUrlRef.current = nextUrl;
    const currentText = snapshotRef.current.content;
    if (!currentText.trim()) return;

    const result = upsertWebPageMarker(currentText, {
      title: currentWebPage?.title || nextUrl,
      url: nextUrl,
    });
    if (result.action === 'inserted' || result.action === 'updated') {
      applyContentChange(result.content, 450);
    }
  }, [applyContentChange, currentWebPage?.title, currentWebPage?.url, documentId, loading]);

  /** 切换笔记栏展开与收起状态。 */
  const toggleDrawer = useCallback(() => {
    setExpanded((prev) => !prev);
  }, [setExpanded]);

  // 监听全局快捷键配置以一键显隐笔记栏
  useEffect(() => {
    if (!toggleShortcut) return;
    /** 捕获快捷键并切换笔记本可见状态。 */
    const onKeyDown = (e: KeyboardEvent) => {
      if (matchesShortcut(e, toggleShortcut)) {
        e.preventDefault();
        e.stopPropagation();
        toggleDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [toggleDrawer, toggleShortcut]);

  useEffect(() => {
    if (expanded) {
      if (viewMode !== 'preview') {
        window.requestAnimationFrame(() => {
          textareaRef.current?.focus();
        });
      }
    } else {
      textareaRef.current?.blur();
    }
  }, [expanded, viewMode]);

  useImperativeHandle(
    ref,
    () => ({
      /** 展开显示笔记栏。 */
      open() {
        setExpanded(true);
      },
      /** 隐藏收起笔记栏。 */
      close() {
        setExpanded(false);
      },
      /** 切换笔记栏显示与隐藏状态。 */
      toggle() {
        toggleDrawer();
      },
      /** 切换布局或离页前强制保存当前待保存草稿。 */
      async flushSave() {
        await flushSaveNow();
      },
      /** 展开笔记栏并向当前文档笔记末尾追加摘录 Markdown 片段。 */
      appendSnippet(markdown: string, toastLabel = '已添加到本文笔记') {
        setExpanded(true);
        if (viewMode === 'preview') {
          setViewMode('split');
        }
        const merged = appendMarkdownBlock(snapshotRef.current.content, markdown);
        applyContentChange(merged, 120);
        showToast(toastLabel);
        window.requestAnimationFrame(() => {
          const ta = textareaRef.current;
          if (ta) {
            ta.scrollTop = ta.scrollHeight;
            ta.focus();
            ta.setSelectionRange(ta.value.length, ta.value.length);
          }
        });
      },
    }),
    [applyContentChange, flushSaveNow, setExpanded, showToast, toggleDrawer, viewMode]
  );

  /** 启动底部抽屉顶部手柄拖拽，实时调整底部笔记栏高度。 */
  const handleBottomHeightDragStart = (startY: number) => {
    const startHeight = height;
    onDragHeightChange?.(true);

    /** 根据鼠标纵向位移计算限制范围后的抽屉新高度。 */
    const onMove = (ev: MouseEvent) => {
      const delta = startY - ev.clientY;
      const maxH = Math.max(220, Math.min(540, window.innerHeight - 220));
      const next = Math.max(180, Math.min(maxH, startHeight + delta));
      setHeight(next);
    };

    /** 结束高度拖拽并清理全局鼠标事件监听。 */
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      onDragHeightChange?.(false);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  /** 侧栏模式下启动上下分栏横向分隔条拖拽，实时调节编辑区/预览区上下占比。 */
  const handleSideSplitDragStart = (startY: number) => {
    const bodyEl = sideBodyRef.current;
    const totalH = Math.max(240, bodyEl?.clientHeight ?? 480);
    const startRatio = sideSplitRatio;
    onDragHeightChange?.(true);

    /** 根据纵向位移实时调整上下分栏比例（限制在 25% ~ 75%）。 */
    const onMove = (ev: MouseEvent) => {
      const delta = ev.clientY - startY;
      const next = Math.max(0.25, Math.min(0.75, startRatio + delta / totalH));
      setSideSplitRatio(next);
    };

    /** 鼠标抬起时释放上下分栏拖拽状态与事件屏蔽遮罩。 */
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      onDragHeightChange?.(false);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  /** 在当前光标位置快捷插入 Markdown 语法前缀（引用、标题或待办）。 */
  const insertPrefixAtCursor = (prefix: string) => {
    if (viewMode === 'preview') setViewMode('split');
    const ta = textareaRef.current;
    const current = snapshotRef.current.content;
    if (!ta) {
      applyContentChange(`${current}${current.endsWith('\n') || !current ? '' : '\n'}${prefix}`);
      return;
    }
    const start = ta.selectionStart ?? current.length;
    const end = ta.selectionEnd ?? current.length;
    const needNewline = start > 0 && current[start - 1] !== '\n';
    const insertion = `${needNewline ? '\n' : ''}${prefix}`;
    const next = `${current.slice(0, start)}${insertion}${current.slice(end)}`;
    applyContentChange(next);
    window.requestAnimationFrame(() => {
      ta.focus();
      const pos = start + insertion.length;
      ta.setSelectionRange(pos, pos);
    });
  };

  /** 手动在当前光标位置插入当前网页的可点击路标锚点。 */
  const handleInsertCurrentPageMarker = () => {
    if (!currentWebPage?.url) return;
    if (viewMode === 'preview') setViewMode('split');
    const ta = textareaRef.current;
    const current = snapshotRef.current.content;
    const cursorPos = ta ? ta.selectionStart ?? current.length : current.length;
    const res = insertWebPageMarkerAtCursor(current, cursorPos, {
      title: currentWebPage.title || currentWebPage.url,
      url: currentWebPage.url,
    });
    applyContentChange(res.content, 200);
    lastTrackedWebUrlRef.current = currentWebPage.url;
    showToast('已标记当前网页位置');
    window.requestAnimationFrame(() => {
      const targetTa = textareaRef.current;
      if (targetTa) {
        targetTa.focus();
        targetTa.setSelectionRange(res.nextCursor, res.nextCursor);
      }
    });
  };

  /** 先刷新落库未保存修改，再将本文笔记导出为 .md 文件。 */
  const handleExportCurrent = async () => {
    let idToExport = snapshotRef.current.noteId;
    if (snapshotRef.current.dirty && snapshotRef.current.content.trim()) {
      idToExport = await persistSnapshot({ ...snapshotRef.current });
    }
    if (!idToExport) {
      showToast('请先写点内容再导出');
      return;
    }
    try {
      await api.exportNotes({
        id: idToExport,
        filenameHint: snapshotRef.current.title,
      });
      showToast('已导出 Markdown');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出失败');
    }
  };

  const renderedHtml = useMemo(() => renderSafeMarkdownWithLines(content), [content]);
  const charCount = content.trim().length;

  const { syncFromEditorCursor, handlePreviewClick } = useMarkdownSplitSync({
    textareaRef,
    previewRef: previewContainerRef,
    content,
    enabled: expanded && viewMode === 'split',
    onNavigateWebUrl,
  });

  useEffect(() => {
    onDrawerStateChange?.({ visible: expanded, charCount });
  }, [expanded, charCount, onDrawerStateChange]);

  if (!expanded && !isSideDock) {
    return null;
  }

  if (isSideDock && !expanded) {
    return null;
  }

  /** 渲染通用的自动保存状态提示标签。 */
  const renderStatusBadge = () => {
    if (toastMsg) {
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-100 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800">
          <Check className="h-3 w-3" />
          {toastMsg}
        </span>
      );
    }
    if (saveStatus === 'saving') {
      return <span className="shrink-0 text-[11px] text-stone-500">保存中...</span>;
    }
    if (saveStatus === 'saved') {
      return (
        <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-emerald-700">
          <Check className="h-3 w-3" />
          已保存
        </span>
      );
    }
    if (saveStatus === 'dirty') {
      return <span className="shrink-0 text-[11px] text-amber-700">待保存</span>;
    }
    if (saveStatus === 'error') {
      return (
        <span className="shrink-0 text-[11px] text-rose-600" title={saveError ?? undefined}>
          保存失败
        </span>
      );
    }
    return null;
  };

  /** 渲染编辑/分栏/预览模式切换胶囊（侧栏态自动标注并切换为上下分栏图标）。 */
  const renderViewModeTabs = () => {
    const SplitIcon = isSideDock ? Rows2 : Columns2;
    const splitLabel = isSideDock ? '上下分栏' : '分栏';
    return (
      <div className="flex items-center rounded-lg border border-stone-200 bg-white p-0.5 text-[11px]">
        <button
          type="button"
          onClick={() => setViewMode('edit')}
          className={`flex items-center gap-1 rounded px-2 py-0.5 font-medium transition ${
            viewMode === 'edit' ? 'bg-stone-900 text-white' : 'text-stone-600 hover:bg-stone-100'
          }`}
        >
          <PenLine className="h-3 w-3" />
          编辑
        </button>
        <button
          type="button"
          onClick={() => setViewMode('split')}
          className={`flex items-center gap-1 rounded px-2 py-0.5 font-medium transition ${
            viewMode === 'split' ? 'bg-stone-900 text-white' : 'text-stone-600 hover:bg-stone-100'
          }`}
        >
          <SplitIcon className="h-3 w-3" />
          {splitLabel}
        </button>
        <button
          type="button"
          onClick={() => setViewMode('preview')}
          className={`flex items-center gap-1 rounded px-2 py-0.5 font-medium transition ${
            viewMode === 'preview'
              ? 'bg-stone-900 text-white'
              : 'text-stone-600 hover:bg-stone-100'
          }`}
        >
          <Eye className="h-3 w-3" />
          预览
        </button>
      </div>
    );
  };

  return (
    <section
      style={isSideDock ? undefined : { height }}
      className={
        isSideDock
          ? 'relative flex h-full w-full flex-col bg-white'
          : 'relative z-20 flex shrink-0 flex-col border-t border-stone-200 bg-white shadow-[0_-2px_10px_rgba(0,0,0,0.03)]'
      }
    >
      {/* 仅底部抽屉展示顶部高度调节拖柄 */}
      {!isSideDock && (
        <div
          onMouseDown={(e) => {
            e.preventDefault();
            handleBottomHeightDragStart(e.clientY);
          }}
          title="上下拖拽调节笔记区高度"
          className="flex h-1.5 w-full cursor-row-resize items-center justify-center bg-stone-100/80 transition hover:bg-amber-300/70"
        >
          <span className="h-0.5 w-10 rounded-full bg-stone-300" />
        </div>
      )}

      {/* Header：侧栏窄宽自动切换多行紧凑排布，底部宽条保持单行 */}
      {isSideDock ? (
        <div className="shrink-0 space-y-2 border-b border-stone-200/80 bg-stone-50/85 px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              {panelHeaderDragProps && (
                <span
                  {...panelHeaderDragProps}
                  title="拖拽调整笔记本栏在主行中的位置"
                  className="cursor-grab rounded p-0.5 text-stone-400 hover:bg-stone-200/70 hover:text-stone-700 active:cursor-grabbing"
                >
                  <GripVertical className="h-3.5 w-3.5" />
                </span>
              )}
              <NotebookPen className="h-3.5 w-3.5 shrink-0 text-amber-700" />
              <span className="truncate text-xs font-semibold text-stone-800">本文笔记</span>
              {loading && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-stone-400" />}
              {renderStatusBadge()}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {onChangeDock && (
                <button
                  type="button"
                  onClick={() => onChangeDock('bottom')}
                  title="停靠回底部宽条模式"
                  className="inline-flex items-center gap-1 rounded-md border border-stone-200 bg-white px-1.5 py-0.5 text-[11px] font-medium text-stone-600 hover:bg-stone-100 hover:text-stone-900"
                >
                  <PanelBottom className="h-3 w-3" />
                  置底
                </button>
              )}
              <button
                type="button"
                onClick={() => setExpanded(false)}
                title={
                  toggleShortcut
                    ? `隐藏笔记栏 (${formatShortcutDisplay(toggleShortcut)})`
                    : '隐藏笔记栏'
                }
                className="inline-flex items-center gap-0.5 rounded-md border border-stone-200 bg-white px-1.5 py-0.5 text-[11px] font-medium text-stone-600 hover:bg-stone-100"
              >
                <ChevronDown className="h-3 w-3" />
                收起
              </button>
            </div>
          </div>

          <input
            type="text"
            value={title}
            onChange={(e) => applyTitleChange(e.target.value)}
            placeholder="输入笔记标题..."
            className="w-full rounded-md border border-stone-200 bg-white px-2.5 py-1 text-xs font-medium text-stone-800 outline-none focus:border-amber-600"
          />

          <div className="flex flex-wrap items-center justify-between gap-1.5">
            {renderViewModeTabs()}

            <div className="flex flex-wrap items-center gap-1">
              {currentWebPage?.url && (
                <button
                  type="button"
                  onClick={handleInsertCurrentPageMarker}
                  title="在光标处插入当前网页路标锚点（点击可直跳）"
                  className="inline-flex items-center gap-0.5 rounded-md border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-900 hover:bg-amber-100"
                >
                  <MapPin className="h-3 w-3 text-amber-700" />
                  标页
                </button>
              )}
              <button
                type="button"
                onClick={() => insertPrefixAtCursor('> ')}
                title="插入引用块"
                className="rounded border border-stone-200 bg-white p-1 text-stone-600 hover:bg-stone-100"
              >
                <Quote className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => insertPrefixAtCursor('### ')}
                title="插入小标题"
                className="rounded border border-stone-200 bg-white p-1 text-stone-600 hover:bg-stone-100"
              >
                <Heading3 className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => insertPrefixAtCursor('- [ ] ')}
                title="插入待办清单"
                className="rounded border border-stone-200 bg-white p-1 text-stone-600 hover:bg-stone-100"
              >
                <ListTodo className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={handleExportCurrent}
                title="导出本文笔记为 .md"
                className="rounded border border-stone-200 bg-white p-1 text-stone-600 hover:bg-stone-100"
              >
                <Download className="h-3 w-3" />
              </button>
              {onOpenNotesLibrary && (
                <button
                  type="button"
                  onClick={() => onOpenNotesLibrary(noteId ?? undefined)}
                  title="在全局笔记库中管理"
                  className="rounded border border-stone-200 bg-white p-1 text-stone-600 hover:bg-stone-100"
                >
                  <ExternalLink className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-stone-100 bg-stone-50/85 px-3">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex items-center gap-1.5 px-1 text-xs font-semibold text-stone-800">
              <NotebookPen className="h-3.5 w-3.5 text-amber-700" />
              <span>本文笔记</span>
            </div>

            <input
              type="text"
              value={title}
              onChange={(e) => applyTitleChange(e.target.value)}
              placeholder="输入笔记标题..."
              className="w-56 max-w-[28vw] rounded-md border border-stone-200 bg-white px-2 py-0.5 text-xs font-medium text-stone-800 outline-none focus:border-amber-600"
            />

            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-stone-400" />}
            {renderStatusBadge()}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {currentWebPage?.url && (
              <button
                type="button"
                onClick={handleInsertCurrentPageMarker}
                title="在光标处插入当前网页路标锚点（点击可直跳）"
                className="flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-900 hover:bg-amber-100"
              >
                <MapPin className="h-3 w-3 text-amber-700" />
                <span>标记当前页</span>
              </button>
            )}

            <div className="hidden items-center gap-0.5 rounded-lg border border-stone-200 bg-white p-0.5 md:flex">
              <button
                type="button"
                onClick={() => insertPrefixAtCursor('> ')}
                title="插入引用块"
                className="rounded p-1 text-stone-600 hover:bg-stone-100 hover:text-stone-900"
              >
                <Quote className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => insertPrefixAtCursor('### ')}
                title="插入小标题"
                className="rounded p-1 text-stone-600 hover:bg-stone-100 hover:text-stone-900"
              >
                <Heading3 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => insertPrefixAtCursor('- [ ] ')}
                title="插入待办清单"
                className="rounded p-1 text-stone-600 hover:bg-stone-100 hover:text-stone-900"
              >
                <ListTodo className="h-3.5 w-3.5" />
              </button>
            </div>

            {renderViewModeTabs()}

            <button
              type="button"
              onClick={handleExportCurrent}
              title="导出本文笔记为 .md"
              className="flex items-center gap-1 rounded-lg border border-stone-200 bg-white px-2 py-1 text-[11px] font-medium text-stone-700 hover:bg-stone-100"
            >
              <Download className="h-3 w-3" />
              <span className="hidden sm:inline">导出 .md</span>
            </button>

            {onOpenNotesLibrary && (
              <button
                type="button"
                onClick={() => onOpenNotesLibrary(noteId ?? undefined)}
                title="在全局笔记库中管理"
                className="flex items-center gap-1 rounded-lg border border-stone-200 bg-white px-2 py-1 text-[11px] font-medium text-stone-700 hover:bg-stone-100"
              >
                <ExternalLink className="h-3 w-3" />
                <span className="hidden sm:inline">笔记库</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setExpanded(false)}
              title={
                toggleShortcut
                  ? `隐藏笔记栏 (${formatShortcutDisplay(toggleShortcut)})`
                  : '隐藏笔记栏'
              }
              className="flex items-center gap-1 rounded-lg border border-stone-200 bg-white px-2 py-1 text-[11px] font-medium text-stone-700 hover:bg-stone-100"
            >
              <ChevronDown className="h-3 w-3 text-stone-500" />
              <span>隐藏</span>
              {toggleShortcut && (
                <kbd className="rounded bg-stone-100 px-1 py-0.2 font-sans text-[10px] text-stone-500">
                  {formatShortcutDisplay(toggleShortcut)}
                </kbd>
              )}
            </button>
          </div>
        </div>
      )}

      {/* Editor / Preview Body：底部宽条左右平分，侧栏停靠自动上下分栏并带拖拽条 */}
      <div
        ref={sideBodyRef}
        className={`flex min-h-0 flex-1 overflow-hidden bg-[#faf7f2] ${
          isSideDock ? 'flex-col' : 'flex-row'
        }`}
      >
        {viewMode !== 'preview' && (
          <div
            style={
              isSideDock && viewMode === 'split'
                ? { height: `${Math.round(sideSplitRatio * 100)}%` }
                : undefined
            }
            className={`flex min-h-0 flex-col ${
              isSideDock && viewMode === 'split'
                ? 'shrink-0'
                : viewMode === 'split'
                  ? 'flex-1 border-r border-stone-200'
                  : 'flex-1'
            }`}
          >
            <textarea
              ref={textareaRef}
              value={content}
              onChange={(e) => {
                applyContentChange(e.target.value);
                syncFromEditorCursor(true);
              }}
              onKeyUp={() => syncFromEditorCursor(true)}
              onClick={() => syncFromEditorCursor(true)}
              onSelect={() => syncFromEditorCursor(true)}
              onFocus={() => syncFromEditorCursor(false)}
              placeholder="在此用 Markdown 记录技术原理、长难句拆解或阅读心得（支持分栏光标跟随与自动保存）..."
              className="thin-scroll h-full w-full resize-none bg-white px-4 py-3 font-mono text-xs leading-relaxed text-stone-800 outline-none placeholder:text-stone-400"
            />
          </div>
        )}

        {isSideDock && viewMode === 'split' && (
          <div
            onMouseDown={(e) => {
              e.preventDefault();
              handleSideSplitDragStart(e.clientY);
            }}
            title="上下拖拽调整编辑区与预览区占比"
            className="flex h-1.5 w-full shrink-0 cursor-row-resize items-center justify-center border-y border-stone-200/90 bg-stone-100/90 transition hover:bg-amber-300/70"
          >
            <span className="h-0.5 w-8 rounded-full bg-stone-300" />
          </div>
        )}

        {viewMode !== 'edit' && (
          <div
            ref={previewContainerRef}
            onClick={handlePreviewClick}
            className="thin-scroll min-h-0 flex-1 overflow-y-auto bg-[#faf7f2] px-5 py-3"
          >
            {content.trim() ? (
              <div
                className="note-markdown"
                dangerouslySetInnerHTML={{ __html: renderedHtml }}
              />
            ) : (
              <div className="flex h-full items-center justify-center text-center text-xs leading-relaxed text-stone-400">
                Markdown 实时预览区：输入内容、划选原文「摘录笔记」或转存 AI 语法解析即可呈现
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
});
