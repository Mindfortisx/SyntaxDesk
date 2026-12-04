import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Code2,
  Copy,
  Crop,
  Eye,
  FileText,
  Image as ImageIcon,
  Loader2,
  NotebookPen,
  RefreshCw,
  ScanText,
  Settings2,
  Sparkles,
  Table2,
  Terminal,
  X,
} from 'lucide-react';
import type { RegionOcrMode, RegionOcrResult } from '../../shared/types.js';
import { renderSafeMarkdown } from '../utils/markdown.js';

export interface RegionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RegionSnapshot {
  imageBase64: string;
  width: number;
  height: number;
}

interface WebRegionOcrOverlayProps {
  selecting: boolean;
  snapshot: RegionSnapshot | null;
  activeMode: RegionOcrMode;
  result: RegionOcrResult | null;
  loading: boolean;
  error: string | null;
  shortcutLabel?: string;
  onCancelSelect: () => void;
  onCompleteSelect: (rect: RegionRect) => void;
  onStartReselect: () => void;
  onCloseResult: () => void;
  onChangeMode: (mode: RegionOcrMode) => void;
  onRefreshMode: () => void;
  onSendToWorkbench: (text: string) => void;
  onInsertToNote: (markdown: string, modeLabel: string) => void;
  onOpenSettings: () => void;
}

interface ModeOption {
  id: RegionOcrMode;
  label: string;
  shortDesc: string;
}

const MODE_OPTIONS: ModeOption[] = [
  { id: 'fast-text', label: '极速提字', shortDesc: '离线免费' },
  { id: 'ai-table', label: 'AI 表格', shortDesc: 'Markdown 表' },
  { id: 'ai-log', label: 'AI 日志', shortDesc: '代码块+解析' },
  { id: 'ai-figure', label: 'AI 图解', shortDesc: '架构/公式' },
];

/** 渲染与模式对应的微型图标。 */
function renderModeIcon(mode: RegionOcrMode) {
  if (mode === 'fast-text') return <FileText className="h-3 w-3" />;
  if (mode === 'ai-table') return <Table2 className="h-3 w-3" />;
  if (mode === 'ai-log') return <Terminal className="h-3 w-3" />;
  return <Sparkles className="h-3 w-3" />;
}

/** 获取识别模式对应的可读中文名称。 */
export function getRegionOcrModeLabel(mode: RegionOcrMode): string {
  return MODE_OPTIONS.find((item) => item.id === mode)?.label || '区域识图';
}

/** 原网页伴读「框选区域识图」交互遮罩与识别结果浮窗卡片。 */
export function WebRegionOcrOverlay({
  selecting,
  snapshot,
  activeMode,
  result,
  loading,
  error,
  shortcutLabel,
  onCancelSelect,
  onCompleteSelect,
  onStartReselect,
  onCloseResult,
  onChangeMode,
  onRefreshMode,
  onSendToWorkbench,
  onInsertToNote,
  onOpenSettings,
}: WebRegionOcrOverlayProps) {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const resultContentRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const [dragRect, setDragRect] = useState<RegionRect | null>(null);
  const [tooSmallTip, setTooSmallTip] = useState(false);

  const [showImagePreview, setShowImagePreview] = useState(false);
  const [viewRawMarkdown, setViewRawMarkdown] = useState(false);
  const [copied, setCopied] = useState(false);
  const [sentNotice, setSentNotice] = useState(false);

  // 重置新一次框选时的局部辅助状态
  useEffect(() => {
    if (!selecting) {
      dragStartRef.current = null;
      setDragRect(null);
      setTooSmallTip(false);
    }
  }, [selecting]);

  useEffect(() => {
    setViewRawMarkdown(false);
    setCopied(false);
    setSentNotice(false);
  }, [snapshot, activeMode]);

  // Esc 快捷键退出框选
  useEffect(() => {
    if (!selecting) return;
    /** 响应 Esc 按键取消网页框选识图。 */
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancelSelect();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [selecting, onCancelSelect]);

  /** 将屏幕指针坐标映射为遮罩容器内部的安全像素坐标。 */
  const toLocalPoint = useCallback((clientX: number, clientY: number) => {
    const el = overlayRef.current;
    if (!el) return { x: 0, y: 0 };
    const bounds = el.getBoundingClientRect();
    const x = Math.max(0, Math.min(bounds.width, clientX - bounds.left));
    const y = Math.max(0, Math.min(bounds.height, clientY - bounds.top));
    return { x, y };
  }, []);

  // 监听拖拽过程中的移动与释放事件
  useEffect(() => {
    if (!selecting) return;

    /** 拖拽过程中实时更新选区框坐标。 */
    const onMouseMove = (e: MouseEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      const cur = toLocalPoint(e.clientX, e.clientY);
      setDragRect({
        x: Math.min(start.x, cur.x),
        y: Math.min(start.y, cur.y),
        width: Math.abs(cur.x - start.x),
        height: Math.abs(cur.y - start.y),
      });
    };

    /** 松开鼠标时结算选区，过小则提示重框，达标则触发截图识别。 */
    const onMouseUp = (e: MouseEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      dragStartRef.current = null;
      const cur = toLocalPoint(e.clientX, e.clientY);
      const rect: RegionRect = {
        x: Math.round(Math.min(start.x, cur.x)),
        y: Math.round(Math.min(start.y, cur.y)),
        width: Math.round(Math.abs(cur.x - start.x)),
        height: Math.round(Math.abs(cur.y - start.y)),
      };
      setDragRect(null);
      if (rect.width < 12 || rect.height < 12) {
        setTooSmallTip(true);
        return;
      }
      setTooSmallTip(false);
      onCompleteSelect(rect);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [onCompleteSelect, selecting, toLocalPoint]);

  const renderedMarkdownHtml = useMemo(() => {
    if (!result?.markdown || activeMode === 'fast-text') return '';
    return renderSafeMarkdown(result.markdown);
  }, [activeMode, result?.markdown]);

  /** 复制当前识图结果（优先复制当前视图中的文本或 Markdown）。 */
  const handleCopy = async () => {
    const content =
      activeMode === 'fast-text'
        ? result?.text || ''
        : viewRawMarkdown
          ? result?.markdown || ''
          : result?.markdown || result?.text || '';
    if (!content.trim()) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard denial
    }
  };

  /** 将局部划选文字或完整识别文本送入左右伴读栏进行提词/翻译/语法解析。 */
  const handleSend = () => {
    if (!result) return;
    let selectedText = '';
    const sel = window.getSelection();
    if (
      sel &&
      sel.rangeCount > 0 &&
      resultContentRef.current &&
      resultContentRef.current.contains(sel.anchorNode)
    ) {
      selectedText = sel.toString().trim();
    }
    const payload = selectedText || result.text.trim() || result.markdown.trim();
    if (!payload) return;
    onSendToWorkbench(payload);
    setSentNotice(true);
    window.setTimeout(() => setSentNotice(false), 1500);
  };

  if (selecting) {
    return (
      <div
        ref={overlayRef}
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          setTooSmallTip(false);
          const pt = toLocalPoint(e.clientX, e.clientY);
          dragStartRef.current = pt;
          setDragRect({ x: pt.x, y: pt.y, width: 0, height: 0 });
        }}
        className="absolute inset-0 z-30 cursor-crosshair select-none overflow-hidden bg-slate-900/15"
      >
        {/* 未拖拽时提供轻微提示遮罩，拖拽后由选区四周阴影挖空高亮 */}
        {dragRect && (
          <div
            style={{
              left: `${dragRect.x}px`,
              top: `${dragRect.y}px`,
              width: `${dragRect.width}px`,
              height: `${dragRect.height}px`,
              boxShadow: '0 0 0 9999px rgba(15, 23, 42, 0.28)',
            }}
            className="pointer-events-none absolute rounded border-2 border-amber-400 bg-transparent"
          >
            {dragRect.width >= 36 && dragRect.height >= 20 && (
              <span className="absolute -bottom-6 left-0 rounded bg-stone-900/90 px-1.5 py-0.5 font-mono text-[10px] text-white shadow">
                {Math.round(dragRect.width)} × {Math.round(dragRect.height)}
              </span>
            )}
          </div>
        )}

        <div
          onMouseDown={(e) => e.stopPropagation()}
          className="absolute top-3 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full border border-stone-200/80 bg-white/95 px-3.5 py-1.5 text-xs text-stone-700 shadow-lg backdrop-blur-sm"
        >
          <Crop className="h-3.5 w-3.5 text-amber-600" />
          <span>
            {tooSmallTip
              ? '选区过小，请按住鼠标左键拖拽框出完整文字、表格或日志区域'
              : '拖拽框选网页中的图片、表格或日志（松手后默认离线极速提字）'}
          </span>
          {shortcutLabel && (
            <kbd className="hidden rounded bg-stone-100 px-1.5 py-0.5 font-sans text-[10px] text-stone-500 sm:inline">
              {shortcutLabel}
            </kbd>
          )}
          <button
            type="button"
            onClick={onCancelSelect}
            className="ml-1 rounded-full bg-stone-100 px-2 py-0.5 text-[11px] font-medium text-stone-600 hover:bg-stone-200"
          >
            取消 (Esc)
          </button>
        </div>
      </div>
    );
  }

  if (!snapshot) return null;

  const hasTextResult = Boolean(result && (result.text.trim() || result.markdown.trim()));

  return (
    <div className="absolute right-3 bottom-3 z-30 flex max-h-[72%] w-[min(470px,calc(100%-24px))] flex-col overflow-hidden rounded-2xl border border-stone-200 bg-white/95 shadow-2xl backdrop-blur-sm">
      {/* 卡片顶栏 */}
      <div className="flex items-center justify-between gap-2 border-b border-stone-200 bg-[#faf7f2] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <ScanText className="h-4 w-4 shrink-0 text-amber-700" />
          <span className="text-xs font-semibold text-stone-900">区域识图</span>
          {result?.engineLabel && !loading && (
            <span className="truncate rounded-full bg-amber-100/80 px-2 py-0.5 text-[10px] font-medium text-amber-900">
              {result.engineLabel}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setShowImagePreview((v) => !v)}
            title="查看/收起框选截图原图"
            className={`flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition ${
              showImagePreview
                ? 'bg-amber-100 text-amber-900'
                : 'text-stone-600 hover:bg-stone-200/70'
            }`}
          >
            <ImageIcon className="h-3 w-3" />
            原图
          </button>
          <button
            type="button"
            onClick={onStartReselect}
            className="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-stone-700 hover:bg-stone-200/70"
          >
            <Crop className="h-3 w-3" />
            重框
          </button>
          <button
            type="button"
            onClick={onCloseResult}
            title="关闭识图面板"
            className="rounded-lg p-1 text-stone-500 hover:bg-stone-200/70 hover:text-stone-800"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* 免重框模式切换条 */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-stone-100 bg-stone-50/70 px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-1">
          {MODE_OPTIONS.map((option) => {
            const active = activeMode === option.id;
            return (
              <button
                key={option.id}
                type="button"
                disabled={loading}
                onClick={() => onChangeMode(option.id)}
                title={option.shortDesc}
                className={`flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition disabled:opacity-60 ${
                  active
                    ? 'bg-stone-900 text-white shadow-sm'
                    : 'border border-stone-200 bg-white text-stone-700 hover:border-amber-300 hover:bg-amber-50/60'
                }`}
              >
                {renderModeIcon(option.id)}
                <span>{option.label}</span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          disabled={loading}
          onClick={onRefreshMode}
          title="重新识别当前模式"
          className="rounded-lg border border-stone-200 bg-white p-1 text-stone-600 hover:bg-stone-100 disabled:opacity-50"
        >
          <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* 可选原图预览区 */}
      {showImagePreview && (
        <div className="border-b border-stone-200 bg-stone-100/80 p-2">
          <img
            src={`data:image/png;base64,${snapshot.imageBase64}`}
            alt="框选区域截图"
            className="mx-auto max-h-36 rounded-lg border border-stone-300 object-contain shadow-sm"
          />
        </div>
      )}

      {/* 结果主体内容区 */}
      <div ref={resultContentRef} className="min-h-[120px] flex-1 overflow-y-auto px-3.5 py-3">
        {loading ? (
          <div className="flex h-28 flex-col items-center justify-center gap-2 text-xs text-stone-500">
            <Loader2 className="h-5 w-5 animate-spin text-amber-600" />
            <span>
              {activeMode === 'fast-text'
                ? '正在通过离线 Vision 极速提取文字…'
                : `正在调用视觉模型进行${getRegionOcrModeLabel(activeMode)}…`}
            </span>
          </div>
        ) : error ? (
          <div className="rounded-xl border border-rose-200 bg-rose-50/80 p-3 text-xs text-rose-800">
            <p className="leading-relaxed">{error}</p>
            <div className="mt-2.5 flex items-center gap-2">
              <button
                type="button"
                onClick={onOpenSettings}
                className="flex items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-[11px] font-medium text-stone-800 shadow-sm ring-1 ring-rose-200 hover:bg-stone-50"
              >
                <Settings2 className="h-3 w-3" />
                检查模型设置
              </button>
              <button
                type="button"
                onClick={onRefreshMode}
                className="rounded-lg px-2 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-100"
              >
                重试
              </button>
            </div>
          </div>
        ) : result ? (
          <div className="space-y-2">
            {result.note && (
              <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-2.5 py-1.5 text-[11px] text-amber-900">
                {result.note}
              </div>
            )}

            {activeMode !== 'fast-text' && result.markdown.trim() && (
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setViewRawMarkdown((v) => !v)}
                  className="flex items-center gap-1 rounded-md border border-stone-200 bg-stone-50 px-2 py-0.5 text-[10px] font-medium text-stone-600 hover:bg-stone-100"
                >
                  {viewRawMarkdown ? (
                    <>
                      <Eye className="h-3 w-3" />
                      渲染视图
                    </>
                  ) : (
                    <>
                      <Code2 className="h-3 w-3" />
                      Markdown 源码
                    </>
                  )}
                </button>
              </div>
            )}

            {!hasTextResult ? (
              <p className="py-4 text-center text-xs text-stone-400">
                未检测到可提取文字，可尝试「重框」放大区域或切换到 AI 模式。
              </p>
            ) : activeMode === 'fast-text' || viewRawMarkdown ? (
              <pre className="select-text whitespace-pre-wrap break-words rounded-xl border border-stone-200 bg-stone-50/70 p-2.5 font-mono text-[12px] leading-relaxed text-stone-800">
                {activeMode === 'fast-text' ? result.text : result.markdown}
              </pre>
            ) : (
              <div
                className="note-markdown select-text text-xs leading-relaxed text-stone-800"
                dangerouslySetInnerHTML={{ __html: renderedMarkdownHtml }}
              />
            )}
          </div>
        ) : null}
      </div>

      {/* 底部联动操作栏 */}
      <div className="flex items-center justify-between gap-2 border-t border-stone-200 bg-[#faf7f2] px-3 py-2">
        <span className="truncate text-[10px] text-stone-500">
          可直接鼠标划选上方任意片段后再送入伴读
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={loading || !hasTextResult}
            onClick={() => void handleCopy()}
            className="flex items-center gap-1 rounded-lg border border-stone-200 bg-white px-2 py-1 text-[11px] font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-45"
          >
            {copied ? (
              <>
                <Check className="h-3 w-3 text-emerald-600" />
                已复制
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" />
                复制
              </>
            )}
          </button>
          <button
            type="button"
            disabled={loading || !hasTextResult}
            onClick={() =>
              result &&
              onInsertToNote(
                result.markdown.trim() || result.text.trim(),
                getRegionOcrModeLabel(activeMode)
              )
            }
            className="flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-45"
          >
            <NotebookPen className="h-3 w-3" />
            插入笔记
          </button>
          <button
            type="button"
            disabled={loading || !hasTextResult}
            onClick={handleSend}
            className="flex items-center gap-1 rounded-lg bg-stone-900 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-stone-800 disabled:opacity-45"
          >
            {sentNotice ? (
              <>
                <Check className="h-3 w-3 text-emerald-400" />
                已送入
              </>
            ) : (
              <>
                <Sparkles className="h-3 w-3 text-amber-300" />
                送入左右伴读
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
