import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_SHORTCUT_TOGGLE_LEFT_SIDEBAR,
  DEFAULT_SHORTCUT_TOGGLE_RIGHT_SIDEBAR,
  DEFAULT_SHORTCUT_TOGGLE_SIDEBARS,
  matchesShortcut,
} from '../../shared/shortcuts.js';
import type { AppSettings } from '../../shared/types.js';
import {
  computePanePixelWidths,
  DEFAULT_WORKBENCH_LAYOUT,
  getSidePaneGroups,
  movePaneInOrder,
  normalizeLayoutState,
  resizeAdjacentPanes,
  setNotesDockMode,
  stepPaneInOrder,
  type ArticleWidthMode,
  type NotesDock,
  type SidePaneId,
  type WorkbenchLayoutState,
  type WorkbenchPaneId,
} from '../../shared/workbenchLayout.js';

const STORAGE_KEY = 'syntaxdesk:workbench-layout:v1';

/** 从浏览器 localStorage 安全读取已持久化的工作台布局配置。 */
function loadSavedLayout(): WorkbenchLayoutState {
  if (typeof window === 'undefined') return normalizeLayoutState(null);
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return normalizeLayoutState(null);
    return normalizeLayoutState(JSON.parse(raw));
  } catch {
    return normalizeLayoutState(null);
  }
}

interface UseWorkbenchLayoutOptions {
  settings: AppSettings;
  notesOpen: boolean;
  onBeforeDockChange?: () => Promise<void> | void;
  onEnsureNotesExpanded?: () => void;
}

/** 统一管理四栏排布顺序、笔记停靠位置、双向折叠动效、自适应比例拖拽与快捷控制。 */
export function useWorkbenchLayout({
  settings,
  notesOpen,
  onBeforeDockChange,
  onEnsureNotesExpanded,
}: UseWorkbenchLayoutOptions) {
  const [layout, setLayout] = useState<WorkbenchLayoutState>(() => loadSavedLayout());
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1440
  );
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [isResizing, setIsResizing] = useState(false);
  const [draggingPaneId, setDraggingPaneId] = useState<WorkbenchPaneId | null>(null);
  const [dragOverPaneId, setDragOverPaneId] = useState<WorkbenchPaneId | null>(null);

  const dragSessionRef = useRef<{
    leftId: WorkbenchPaneId;
    rightId: WorkbenchPaneId;
    startX: number;
    startWidths: Record<SidePaneId, number>;
    visiblePanes: WorkbenchPaneId[];
  } | null>(null);

  // 持久化工作台布局偏好
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
    } catch {
      // 忽略私密模式或配额限制异常
    }
  }, [layout]);

  // 实时跟踪主行容器宽度，确保不同分辨率与窗口缩放下比例自适应重算
  useEffect(() => {
    const updateWidth = () => {
      const el = containerRef.current;
      const w = el ? el.clientWidth : window.innerWidth;
      if (w > 0) setContainerWidth(w);
    };
    updateWidth();

    if (typeof ResizeObserver !== 'undefined' && containerRef.current) {
      const ro = new ResizeObserver((entries) => {
        for (const entry of entries) {
          if (entry.contentRect.width > 0) {
            setContainerWidth(Math.round(entry.contentRect.width));
          }
        }
      });
      ro.observe(containerRef.current);
      return () => ro.disconnect();
    }

    window.addEventListener('resize', updateWidth);
    return () => window.removeEventListener('resize', updateWidth);
  }, []);

  const sideGroups = useMemo(() => getSidePaneGroups(layout.rowOrder), [layout.rowOrder]);

  const computed = useMemo(
    () =>
      computePanePixelWidths({
        containerWidth,
        rowOrder: layout.rowOrder,
        ratios: layout.ratios,
        leftCollapsed: layout.leftCollapsed,
        rightCollapsed: layout.rightCollapsed,
        notesOpen,
        notesDock: layout.notesDock,
      }),
    [
      containerWidth,
      layout.leftCollapsed,
      layout.notesDock,
      layout.ratios,
      layout.rightCollapsed,
      layout.rowOrder,
      notesOpen,
    ]
  );

  /** 判断右侧或左侧当前是否还有未折叠的活动面板（考虑侧停靠笔记是否已展开）。 */
  const hasLeftSidePanes = useMemo(
    () => sideGroups.leftPanes.some((id) => id !== 'notes' || (layout.notesDock === 'left' && notesOpen)),
    [layout.notesDock, notesOpen, sideGroups.leftPanes]
  );
  const hasRightSidePanes = useMemo(
    () => sideGroups.rightPanes.some((id) => id !== 'notes' || (layout.notesDock === 'right' && notesOpen)),
    [layout.notesDock, notesOpen, sideGroups.rightPanes]
  );

  const bothSidebarsCollapsed =
    (!hasLeftSidePanes || layout.leftCollapsed) && (!hasRightSidePanes || layout.rightCollapsed);

  /** 一键隐藏/显示阅读栏左右两侧的全部辅助面板（双向滑出与推入）。 */
  const toggleBothSidebars = useCallback(() => {
    setLayout((prev) => {
      const groups = getSidePaneGroups(prev.rowOrder);
      const hasLeft = groups.leftPanes.some((id) => id !== 'notes' || (prev.notesDock === 'left' && notesOpen));
      const hasRight = groups.rightPanes.some((id) => id !== 'notes' || (prev.notesDock === 'right' && notesOpen));
      if (!hasLeft && !hasRight) return prev;
      const shouldExpand =
        (!hasLeft || prev.leftCollapsed) && (!hasRight || prev.rightCollapsed);
      return {
        ...prev,
        leftCollapsed: hasLeft ? !shouldExpand : prev.leftCollapsed,
        rightCollapsed: hasRight ? !shouldExpand : prev.rightCollapsed,
      };
    });
  }, [notesOpen]);

  /** 切换阅读栏左侧栏群折叠状态。 */
  const toggleLeftSidebar = useCallback(() => {
    setLayout((prev) => ({ ...prev, leftCollapsed: !prev.leftCollapsed }));
  }, []);

  /** 切换阅读栏右侧栏群折叠状态。 */
  const toggleRightSidebar = useCallback(() => {
    setLayout((prev) => ({ ...prev, rightCollapsed: !prev.rightCollapsed }));
  }, []);

  /** 当笔记栏停靠在左侧或右侧且处于折叠状态时，自动展开其所在侧栏。 */
  const revealNotesSide = useCallback(() => {
    setLayout((prev) => {
      if (prev.notesDock === 'bottom') return prev;
      const groups = getSidePaneGroups(prev.rowOrder);
      if (groups.leftPanes.includes('notes') && prev.leftCollapsed) {
        return { ...prev, leftCollapsed: false };
      }
      if (groups.rightPanes.includes('notes') && prev.rightCollapsed) {
        return { ...prev, rightCollapsed: false };
      }
      return prev;
    });
  }, []);

  // 注册全局快捷键：一键隐藏双侧栏、单独隐藏左/右侧栏区
  useEffect(() => {
    const toggleBothKey =
      settings.shortcutToggleSidebars === undefined
        ? DEFAULT_SHORTCUT_TOGGLE_SIDEBARS
        : settings.shortcutToggleSidebars;
    const toggleLeftKey =
      settings.shortcutToggleLeftSidebar === undefined
        ? DEFAULT_SHORTCUT_TOGGLE_LEFT_SIDEBAR
        : settings.shortcutToggleLeftSidebar;
    const toggleRightKey =
      settings.shortcutToggleRightSidebar === undefined
        ? DEFAULT_SHORTCUT_TOGGLE_RIGHT_SIDEBAR
        : settings.shortcutToggleRightSidebar;

    /** 响应侧栏收放全局快捷键（兼容与文本输入共存，Mod+组合键可随处触发）。 */
    const onKeyDown = (e: KeyboardEvent) => {
      if (toggleBothKey && matchesShortcut(e, toggleBothKey)) {
        e.preventDefault();
        e.stopPropagation();
        toggleBothSidebars();
        return;
      }
      if (toggleLeftKey && matchesShortcut(e, toggleLeftKey)) {
        e.preventDefault();
        e.stopPropagation();
        toggleLeftSidebar();
        return;
      }
      if (toggleRightKey && matchesShortcut(e, toggleRightKey)) {
        e.preventDefault();
        e.stopPropagation();
        toggleRightSidebar();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    settings.shortcutToggleLeftSidebar,
    settings.shortcutToggleRightSidebar,
    settings.shortcutToggleSidebars,
    toggleBothSidebars,
    toggleLeftSidebar,
    toggleRightSidebar,
  ]);

  // 监听分隔条拖拽时的鼠标移动与抬起
  useEffect(() => {
    /** 拖动过程中依据起始面板宽度实时重算相邻比例。 */
    const onMove = (e: MouseEvent) => {
      const session = dragSessionRef.current;
      if (!session) return;
      const deltaX = e.clientX - session.startX;
      setLayout((prev) => ({
        ...prev,
        ratios: resizeAdjacentPanes({
          leftId: session.leftId,
          rightId: session.rightId,
          deltaX,
          containerWidth,
          ratios: prev.ratios,
          startWidths: session.startWidths,
          visiblePanes: session.visiblePanes,
        }),
      }));
    };

    /** 抬起鼠标结束分隔条缩放拖拽。 */
    const onUp = () => {
      if (!dragSessionRef.current) return;
      dragSessionRef.current = null;
      setIsResizing(false);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [containerWidth]);

  /** 启动指定相邻分隔条的宽度拖拽调整。 */
  const startSplitterDrag = useCallback(
    (leftId: WorkbenchPaneId, rightId: WorkbenchPaneId, startX: number) => {
      dragSessionRef.current = {
        leftId,
        rightId,
        startX,
        startWidths: { ...computed.widths },
        visiblePanes: [...computed.visiblePanes],
      };
      setIsResizing(true);
    },
    [computed.visiblePanes, computed.widths]
  );

  /** 直接调换两个面板在主行中的相对位置。 */
  const movePane = useCallback((fromId: WorkbenchPaneId, toId: WorkbenchPaneId) => {
    setLayout((prev) => ({
      ...prev,
      rowOrder: movePaneInOrder(prev.rowOrder, fromId, toId),
    }));
  }, []);

  /** 向左或向右微调指定面板在主行中的次序。 */
  const stepPane = useCallback((paneId: WorkbenchPaneId, delta: -1 | 1) => {
    setLayout((prev) => ({
      ...prev,
      rowOrder: stepPaneInOrder(prev.rowOrder, paneId, delta),
    }));
  }, []);

  /** 切换笔记栏停靠位置（底部抽屉 / 左侧栏 / 右侧栏），切换前先落盘保护草稿。 */
  const changeNotesDock = useCallback(
    async (nextDock: NotesDock) => {
      await onBeforeDockChange?.();
      setLayout((prev) => setNotesDockMode(prev, nextDock));
      if (nextDock !== 'bottom') {
        onEnsureNotesExpanded?.();
      }
    },
    [onBeforeDockChange, onEnsureNotesExpanded]
  );

  /** 应用工作台预设排布方案，如需侧边笔记则同步自动展开笔记面板。 */
  const applyPreset = useCallback(
    async (applyFn: (cur: WorkbenchLayoutState) => WorkbenchLayoutState) => {
      await onBeforeDockChange?.();
      let needOpenNotes = false;
      setLayout((prev) => {
        const next = applyFn(prev);
        if (next.notesDock !== 'bottom') needOpenNotes = true;
        return next;
      });
      if (needOpenNotes) {
        onEnsureNotesExpanded?.();
      }
    },
    [onBeforeDockChange, onEnsureNotesExpanded]
  );

  /** 设置纯净阅读区正文排版的宽度模式（舒适 / 宽幅 / 满屏）。 */
  const setArticleWidthMode = useCallback((articleWidthMode: ArticleWidthMode) => {
    setLayout((prev) => ({ ...prev, articleWidthMode }));
  }, []);

  /** 一键还原默认经典三栏与底部笔记抽屉布局。 */
  const resetLayout = useCallback(async () => {
    await onBeforeDockChange?.();
    setLayout({
      ...DEFAULT_WORKBENCH_LAYOUT,
      rowOrder: [...DEFAULT_WORKBENCH_LAYOUT.rowOrder],
      ratios: { ...DEFAULT_WORKBENCH_LAYOUT.ratios },
    });
  }, [onBeforeDockChange]);

  return {
    layout,
    containerRef,
    containerWidth,
    sideGroups,
    widths: computed.widths,
    visiblePanes: computed.visiblePanes,
    autoCollapsedPanes: computed.autoCollapsedPanes,
    hasLeftSidePanes,
    hasRightSidePanes,
    bothSidebarsCollapsed,
    isResizing,
    draggingPaneId,
    setDraggingPaneId,
    dragOverPaneId,
    setDragOverPaneId,
    startSplitterDrag,
    toggleBothSidebars,
    toggleLeftSidebar,
    toggleRightSidebar,
    revealNotesSide,
    movePane,
    stepPane,
    changeNotesDock,
    applyPreset,
    setArticleWidthMode,
    resetLayout,
  };
}
