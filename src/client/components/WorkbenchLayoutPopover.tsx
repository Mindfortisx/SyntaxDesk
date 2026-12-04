import { useEffect, useRef } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Columns3,
  GripVertical,
  PanelBottom,
  PanelLeft,
  PanelRight,
  RotateCcw,
} from 'lucide-react';
import {
  PANE_LABELS,
  WORKBENCH_PRESETS,
  type ArticleWidthMode,
  type NotesDock,
  type WorkbenchLayoutState,
  type WorkbenchPreset,
  type WorkbenchPaneId,
} from '../../shared/workbenchLayout.js';

interface WorkbenchLayoutPopoverProps {
  open: boolean;
  onClose: () => void;
  layout: WorkbenchLayoutState;
  onApplyPreset: (applyFn: WorkbenchPreset['apply']) => void | Promise<void>;
  onStepPane: (paneId: WorkbenchPaneId, delta: -1 | 1) => void;
  onMovePane: (fromId: WorkbenchPaneId, toId: WorkbenchPaneId) => void;
  onChangeNotesDock: (dock: NotesDock) => void | Promise<void>;
  onChangeArticleWidth?: (mode: ArticleWidthMode) => void;
  onResetLayout: () => void | Promise<void>;
}

/** 展示并调整四栏排放顺序、预设方案、笔记停靠位置与正文宽幅的工作台布局弹层。 */
export function WorkbenchLayoutPopover({
  open,
  onClose,
  layout,
  onApplyPreset,
  onStepPane,
  onMovePane,
  onChangeNotesDock,
  onChangeArticleWidth,
  onResetLayout,
}: WorkbenchLayoutPopoverProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    /** 点击弹层外部或按下 Esc 时自动关闭布局菜单。 */
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-layout-trigger="true"]')) return;
      if (boxRef.current && !boxRef.current.contains(target)) {
        onClose();
      }
    };
    /** 按 Esc 关闭布局弹层。 */
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [onClose, open]);

  if (!open) return null;

  return (
    <div
      ref={boxRef}
      className="absolute top-9 right-0 z-40 w-[340px] rounded-2xl border border-stone-200 bg-white p-3.5 shadow-xl"
    >
      <div className="mb-2.5 flex items-center justify-between">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-stone-900">
          <Columns3 className="h-3.5 w-3.5 text-amber-700" />
          <span>自定义工作台排布</span>
        </div>
        <button
          type="button"
          onClick={() => void onResetLayout()}
          className="inline-flex items-center gap-1 rounded-md border border-stone-200 px-2 py-0.5 text-[11px] font-medium text-stone-600 hover:bg-stone-100 hover:text-stone-900"
        >
          <RotateCcw className="h-3 w-3" />
          恢复默认
        </button>
      </div>

      {/* 常用排布预设 */}
      <div className="mb-3">
        <div className="mb-1.5 text-[11px] font-medium text-stone-500">快捷预设</div>
        <div className="grid grid-cols-2 gap-1.5">
          {WORKBENCH_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => void onApplyPreset(preset.apply)}
              title={preset.description}
              className="rounded-lg border border-stone-200 bg-stone-50/70 px-2.5 py-1.5 text-left transition hover:border-amber-400 hover:bg-amber-50/70"
            >
              <div className="text-[11px] font-semibold text-stone-900">{preset.label}</div>
              <div className="mt-0.5 truncate text-[10px] text-stone-500">{preset.description}</div>
            </button>
          ))}
        </div>
      </div>

      {/* 主行从左到右排放顺序（支持拖拽或点箭头调序） */}
      <div className="mb-3">
        <div className="mb-1.5 flex items-center justify-between text-[11px] text-stone-500">
          <span className="font-medium">主行面板从左到右顺序</span>
          <span className="text-[10px] text-stone-400">可拖拽或点箭头调序</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {layout.rowOrder.map((paneId, idx) => (
            <div
              key={paneId}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData('text/plain', paneId);
                e.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
              }}
              onDrop={(e) => {
                e.preventDefault();
                const from = e.dataTransfer.getData('text/plain') as WorkbenchPaneId;
                if (from) onMovePane(from, paneId);
              }}
              className={`flex flex-1 min-w-[70px] cursor-grab flex-col items-center gap-1 rounded-xl border px-1.5 py-1.5 text-center transition active:cursor-grabbing ${
                paneId === 'reader'
                  ? 'border-amber-300 bg-amber-50/80 text-amber-950'
                  : 'border-stone-200 bg-stone-50 text-stone-800'
              }`}
            >
              <div className="flex items-center gap-0.5 text-[11px] font-semibold">
                <GripVertical className="h-3 w-3 text-stone-400" />
                <span>{PANE_LABELS[paneId]}</span>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={idx === 0}
                  onClick={() => onStepPane(paneId, -1)}
                  title="向左移动一格"
                  className="rounded border border-stone-200 bg-white p-0.5 text-stone-600 hover:bg-stone-100 disabled:opacity-35"
                >
                  <ArrowLeft className="h-2.5 w-2.5" />
                </button>
                <button
                  type="button"
                  disabled={idx === layout.rowOrder.length - 1}
                  onClick={() => onStepPane(paneId, 1)}
                  title="向右移动一格"
                  className="rounded border border-stone-200 bg-white p-0.5 text-stone-600 hover:bg-stone-100 disabled:opacity-35"
                >
                  <ArrowRight className="h-2.5 w-2.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* 笔记栏停靠方位（侧栏会自动改为上下分栏） */}
      <div className={onChangeArticleWidth ? 'mb-3' : ''}>
        <div className="mb-1.5 flex items-center justify-between text-[11px] text-stone-500">
          <span className="font-medium">笔记栏停靠位置</span>
          <span className="text-[10px] text-stone-400">侧栏自动上下分栏</span>
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          {[
            { id: 'bottom' as const, label: '底部抽屉', Icon: PanelBottom },
            { id: 'left' as const, label: '左侧栏', Icon: PanelLeft },
            { id: 'right' as const, label: '右侧栏', Icon: PanelRight },
          ].map(({ id, label, Icon }) => {
            const active = layout.notesDock === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => void onChangeNotesDock(id)}
                className={`flex items-center justify-center gap-1 rounded-lg border py-1.5 text-[11px] font-medium transition ${
                  active
                    ? 'border-amber-400 bg-amber-50 text-amber-950'
                    : 'border-stone-200 bg-white text-stone-700 hover:bg-stone-50'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 纯净阅读正文排版宽幅切换 */}
      {onChangeArticleWidth && (
        <div>
          <div className="mb-1.5 text-[11px] font-medium text-stone-500">纯净正文宽度</div>
          <div className="grid grid-cols-3 gap-1.5">
            {[
              { id: 'comfort' as const, label: '舒适窄栏' },
              { id: 'wide' as const, label: '宽幅阅读' },
              { id: 'full' as const, label: '铺满中栏' },
            ].map((item) => {
              const active = layout.articleWidthMode === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onChangeArticleWidth(item.id)}
                  className={`rounded-lg border py-1.5 text-[11px] font-medium transition ${
                    active
                      ? 'border-stone-900 bg-stone-900 text-white'
                      : 'border-stone-200 bg-white text-stone-700 hover:bg-stone-50'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
