import { useEffect, useRef, type HTMLAttributes, type ReactNode, type RefObject } from 'react';
import { PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen } from 'lucide-react';
import {
  MIN_PANE_WIDTH,
  PANE_LABELS,
  type SidePaneId,
  type WorkbenchLayoutState,
  type WorkbenchPaneId,
} from '../../shared/workbenchLayout.js';

interface WorkbenchStageProps {
  containerRef: RefObject<HTMLDivElement | null>;
  layout: WorkbenchLayoutState;
  sideGroups: { leftPanes: SidePaneId[]; rightPanes: SidePaneId[] };
  widths: Record<SidePaneId, number>;
  visiblePanes: WorkbenchPaneId[];
  autoCollapsedPanes: SidePaneId[];
  hasLeftSidePanes: boolean;
  hasRightSidePanes: boolean;
  isResizing: boolean;
  draggingPaneId: WorkbenchPaneId | null;
  dragOverPaneId: WorkbenchPaneId | null;
  onStartSplitterDrag: (leftId: WorkbenchPaneId, rightId: WorkbenchPaneId, startX: number) => void;
  onToggleLeftSidebar: () => void;
  onToggleRightSidebar: () => void;
  onSetDraggingPaneId: (id: WorkbenchPaneId | null) => void;
  onSetDragOverPaneId: (id: WorkbenchPaneId | null) => void;
  onMovePane: (fromId: WorkbenchPaneId, toId: WorkbenchPaneId) => void;
  renderVocab: (dragHandleProps: HTMLAttributes<HTMLElement>) => ReactNode;
  renderReader: () => ReactNode;
  renderGrammar: (dragHandleProps: HTMLAttributes<HTMLElement>) => ReactNode;
  renderNotes: (dragHandleProps: HTMLAttributes<HTMLElement>) => ReactNode;
}

/** 统一主行弹性工作台舞台：零销毁重排四栏顺序、双向平移折叠动效、相邻分隔条拖拽与边缘把手。 */
export function WorkbenchStage({
  containerRef,
  layout,
  sideGroups,
  widths,
  visiblePanes,
  autoCollapsedPanes,
  hasLeftSidePanes,
  hasRightSidePanes,
  isResizing,
  draggingPaneId,
  dragOverPaneId,
  onStartSplitterDrag,
  onToggleLeftSidebar,
  onToggleRightSidebar,
  onSetDraggingPaneId,
  onSetDragOverPaneId,
  onMovePane,
  renderVocab,
  renderReader,
  renderGrammar,
  renderNotes,
}: WorkbenchStageProps) {
  const leftSet = new Set(sideGroups.leftPanes);
  const sidePaneRefs = useRef<Partial<Record<SidePaneId, HTMLDivElement | null>>>({});

  // 侧栏收起后，若当前键盘焦点仍停留在不可见侧栏内部，主动移出焦点防止 Tab 迷失
  useEffect(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) return;
    for (const id of ['vocab', 'grammar', 'notes'] as const) {
      if (widths[id] <= 0 && sidePaneRefs.current[id]?.contains(active)) {
        active.blur();
        break;
      }
    }
  }, [widths]);

  /** 生成辅助面板顶部拖拽把手所需事件属性。 */
  const makeDragHandleProps = (paneId: SidePaneId): HTMLAttributes<HTMLElement> => ({
    draggable: true,
    onDragStart: (e) => {
      e.dataTransfer.setData('text/plain', paneId);
      e.dataTransfer.effectAllowed = 'move';
      onSetDraggingPaneId(paneId);
    },
    onDragEnd: () => {
      onSetDraggingPaneId(null);
      onSetDragOverPaneId(null);
    },
  });

  /** 生成各主行面板槽位的拖放接收属性，支持直接拖至任意面板完成换位。 */
  const makeDropZoneProps = (paneId: WorkbenchPaneId): HTMLAttributes<HTMLDivElement> => ({
    onDragOver: (e) => {
      if (!draggingPaneId || draggingPaneId === paneId) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (dragOverPaneId !== paneId) {
        onSetDragOverPaneId(paneId);
      }
    },
    onDragLeave: () => {
      if (dragOverPaneId === paneId) {
        onSetDragOverPaneId(null);
      }
    },
    onDrop: (e) => {
      e.preventDefault();
      const from = (e.dataTransfer.getData('text/plain') || draggingPaneId) as WorkbenchPaneId;
      if (from && from !== paneId) {
        onMovePane(from, paneId);
      }
      onSetDraggingPaneId(null);
      onSetDragOverPaneId(null);
    },
  });

  /** 渲染指定辅助侧栏的动画外壳（向右/向左各自方向退场推入，拖动期间关闭动画保证跟手）。 */
  const renderSidePaneSlot = (paneId: SidePaneId, content: ReactNode) => {
    const orderIdx = layout.rowOrder.indexOf(paneId);
    if (orderIdx === -1) return null;
    const isLeftGroup = leftSet.has(paneId);
    const width = widths[paneId];
    const isHidden = width <= 0;

    return (
      <div
        key={paneId}
        ref={(el) => {
          sidePaneRefs.current[paneId] = el;
        }}
        {...makeDropZoneProps(paneId)}
        inert={isHidden}
        aria-hidden={isHidden}
        style={{
          width,
          order: orderIdx * 2,
        }}
        className={`relative h-full shrink-0 overflow-hidden ${
          isHidden ? 'pointer-events-none invisible' : ''
        } ${
          isResizing ? '' : 'transition-[width] duration-200 ease-out'
        }`}
      >
        <div
          style={{ minWidth: MIN_PANE_WIDTH[paneId] }}
          className={`h-full w-full ${
            isResizing ? '' : 'transition-transform duration-200 ease-out'
          } ${
            isHidden
              ? isLeftGroup
                ? '-translate-x-full'
                : 'translate-x-full'
              : 'translate-x-0'
          } ${dragOverPaneId === paneId ? 'ring-2 ring-inset ring-amber-400' : ''}`}
        >
          {content}
        </div>
      </div>
    );
  };

  const readerOrderIdx = layout.rowOrder.indexOf('reader');

  return (
    <div ref={containerRef} className="relative flex min-h-0 flex-1 overflow-hidden">
      {renderSidePaneSlot('vocab', renderVocab(makeDragHandleProps('vocab')))}

      <div
        key="reader"
        {...makeDropZoneProps('reader')}
        style={{ order: Math.max(0, readerOrderIdx) * 2 }}
        className={`relative flex min-w-[320px] flex-1 overflow-hidden ${
          dragOverPaneId === 'reader' ? 'ring-2 ring-inset ring-amber-400' : ''
        }`}
      >
        {renderReader()}
      </div>

      {renderSidePaneSlot('grammar', renderGrammar(makeDragHandleProps('grammar')))}

      {layout.notesDock !== 'bottom' &&
        renderSidePaneSlot('notes', renderNotes(makeDragHandleProps('notes')))}

      {/* 相邻可见面板之间的动态可拖拽分隔条（提供清晰 1px 边界） */}
      {visiblePanes.slice(0, -1).map((leftId, idx) => {
        const rightId = visiblePanes[idx + 1];
        const leftRowIdx = layout.rowOrder.indexOf(leftId);
        return (
          <div
            key={`splitter-${leftId}-${rightId}`}
            style={{ order: leftRowIdx * 2 + 1 }}
            onMouseDown={(e) => {
              e.preventDefault();
              onStartSplitterDrag(leftId, rightId, e.clientX);
            }}
            title={`拖拽调整「${PANE_LABELS[leftId]}」与「${PANE_LABELS[rightId]}」宽度`}
            className="z-10 w-1 shrink-0 cursor-col-resize border-l border-stone-200/90 bg-transparent transition hover:bg-amber-400/75"
          />
        );
      })}

      {/* 极窄窗口四栏同开自动降级提示条 */}
      {autoCollapsedPanes.length > 0 && (
        <div className="pointer-events-none absolute top-2 left-1/2 z-30 -translate-x-1/2 rounded-full border border-amber-300 bg-amber-50/95 px-3 py-1 text-[11px] font-medium text-amber-900 shadow-sm">
          当前窗口较窄，已自动临时收起「{autoCollapsedPanes.map((id) => PANE_LABELS[id]).join('、')}
          」以保证阅读视野
        </div>
      )}

      {/* 左边缘独立折叠/展开把手 */}
      {hasLeftSidePanes && (
        <button
          type="button"
          onClick={onToggleLeftSidebar}
          title={layout.leftCollapsed ? '从左侧推入展开侧栏' : '向左收起左侧栏区'}
          className="absolute top-1/2 left-0 z-30 flex h-11 w-4.5 -translate-y-1/2 items-center justify-center rounded-r-lg border border-l-0 border-stone-200/90 bg-white/90 text-stone-500 shadow-xs backdrop-blur-xs transition hover:w-5.5 hover:border-amber-300 hover:bg-amber-50 hover:text-amber-800"
        >
          {layout.leftCollapsed ? (
            <PanelLeftOpen className="h-3.5 w-3.5" />
          ) : (
            <PanelLeftClose className="h-3.5 w-3.5" />
          )}
        </button>
      )}

      {/* 右边缘独立折叠/展开把手 */}
      {hasRightSidePanes && (
        <button
          type="button"
          onClick={onToggleRightSidebar}
          title={layout.rightCollapsed ? '从右侧推入展开侧栏' : '向右收起右侧栏区'}
          className="absolute top-1/2 right-0 z-30 flex h-11 w-4.5 -translate-y-1/2 items-center justify-center rounded-l-lg border border-r-0 border-stone-200/90 bg-white/90 text-stone-500 shadow-xs backdrop-blur-xs transition hover:w-5.5 hover:border-amber-300 hover:bg-amber-50 hover:text-amber-800"
        >
          {layout.rightCollapsed ? (
            <PanelRightOpen className="h-3.5 w-3.5" />
          ) : (
            <PanelRightClose className="h-3.5 w-3.5" />
          )}
        </button>
      )}
    </div>
  );
}
