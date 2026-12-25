import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  List,
  Loader2,
  Maximize2,
  MousePointerClick,
  MoveHorizontal,
  NotebookPen,
  ScanText,
  Sparkles,
  TextSelect,
  Undo2,
  Volume2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist/types/src/display/api.js';
import type {
  RegionOcrMode,
  RegionOcrResult,
  SentenceItem,
} from '../../shared/types.js';
import { api } from '../api.js';
import {
  computePdfLinkBoxes,
  extractSafePdfExternalUrl,
  normalizePdfNamedAction,
  resolvePdfDestination,
  type PdfLinkActionType,
  type PdfLinkBox,
} from '../utils/pdfLinks.js';
import {
  analyzePdfPageTextQuality,
  buildPdfPageGeometryIndex,
  findDomWordRectsInTextLayer,
  findPdfSentenceAtPoint,
  findPdfWordAtPoint,
  mergeClientRectsToPageLocal,
  registerPdfTextLayerSelection,
  resolveDomWordAtPoint,
  type PdfPageGeometryIndex,
  type PdfTextQuality,
  type PdfVisualRect,
  type RawPdfTextItem,
} from '../utils/pdfTextSelection.js';
import {
  normalizePdfSelectionText,
  splitSelectionIntoSentences,
} from '../utils/textSelection.js';
import type { TextSelectionPayload } from './ArticlePane.js';
import {
  WebRegionOcrOverlay,
  getRegionOcrModeLabel,
  type RegionRect,
  type RegionSnapshot,
} from './WebRegionOcrOverlay.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfOutlineNode {
  title: string;
  pageNumber: number | null;
  destTop: number | null;
  children: PdfOutlineNode[];
}

interface PdfLinkRenderItem {
  key: string;
  box: PdfLinkBox;
  kind: 'external' | 'internal' | 'action';
  url?: string;
  dest?: unknown;
  action?: PdfLinkActionType;
  title: string;
}

interface PdfJumpHistoryEntry {
  page: number;
  scrollTop: number;
}

interface PdfPageMetrics {
  width: number;
  height: number;
}

interface PdfDocumentPaneProps {
  documentId: string;
  documentTitle: string;
  rawUrl: string;
  highlightedWord: string | null;
  lastSavedSentenceId: string | null;
  initialScrollY?: number;
  initialProgressRatio?: number;
  onRestoredPosition?: (notice: string) => void;
  onTextSelection: (payload: TextSelectionPayload) => void;
  onSpeakSelection: (text: string) => void;
  onDeepAnalyzeSelection: () => void;
  onQuoteSelection?: (text: string, sourceHint?: string) => void;
  onInsertOcrToNote?: (markdown: string, modeLabel: string, pageNumber: number) => void;
  onOpenSettings?: () => void;
  onProgressChange: (
    ratio: number,
    sentenceId: string | null,
    scrollY?: number,
    immediate?: boolean
  ) => void;
  onVisiblePageSentencesChange?: (pageNumber: number, sentences: SentenceItem[]) => void;
}

type PdfFitMode = 'width' | 'page' | 'manual';
type PdfInteractionMode = 'select' | 'sentence';

interface PdfLockedHighlight {
  pageNumber: number;
  kind: 'sentence' | 'word' | 'selection';
  rects: PdfVisualRect[];
}

const MIN_SCALE = 0.5;
const MAX_SCALE = 3.0;
const ZOOM_STEP = 0.2;
const PAGE_GAP = 16;

/** 从持久化记忆锚点（pdf-page:N）解析上次停留页码。 */
function parseSavedPdfPage(marker: string | null | undefined): number | null {
  if (!marker) return null;
  const m = marker.match(/^pdf-page:(\d+)$/);
  if (!m) return null;
  const page = Number(m[1]);
  return Number.isInteger(page) && page >= 1 ? page : null;
}

/** 递归解析 PDF 书签大纲及其对应的 1-based 目标页码与段内纵坐标。 */
async function resolvePdfOutline(
  pdfDoc: PDFDocumentProxy,
  items: Awaited<ReturnType<PDFDocumentProxy['getOutline']>>
): Promise<PdfOutlineNode[]> {
  if (!items || items.length === 0) return [];
  const result: PdfOutlineNode[] = [];
  for (const item of items) {
    let pageNumber: number | null = null;
    let destTop: number | null = null;
    try {
      const resolved = await resolvePdfDestination(pdfDoc, item.dest);
      if (resolved) {
        pageNumber = resolved.pageNumber;
        destTop = resolved.destTop;
      }
    } catch {
      pageNumber = null;
      destTop = null;
    }
    const children =
      item.items && item.items.length > 0 ? await resolvePdfOutline(pdfDoc, item.items) : [];
    result.push({
      title: item.title?.trim() || '未命名章节',
      pageNumber,
      destTop,
      children,
    });
  }
  return result;
}

/** 从多行句子矩形中挑选垂直距离点击点最近的那一行作为悬浮操作条锚点。 */
function pickClosestRectToY(rects: PdfVisualRect[], targetY: number): PdfVisualRect {
  let best = rects[0];
  let bestDist = Infinity;
  for (const r of rects) {
    const cy = r.top + r.height / 2;
    const dist = Math.abs(cy - targetY);
    if (dist < bestDist) {
      bestDist = dist;
      best = r;
    }
  }
  return best;
}

/** 将 PDF 区域识图结果按模式整理为标准 Markdown 片段。 */
function formatPdfOcrMarkdown(
  result: RegionOcrResult,
  mode: RegionOcrMode,
  pageNum: number,
  documentTitle?: string
): string {
  const titlePrefix = documentTitle?.trim() ? `《${documentTitle.trim()}》 ` : '';
  const header = `> 📷 **${titlePrefix}PDF 第 ${pageNum} 页 · ${getRegionOcrModeLabel(mode)}**`;
  if (mode === 'fast-text') {
    const body = (result.text || result.markdown || '').trim();
    const quoted = body
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join('\n');
    return `${header}\n${quoted}`;
  }
  const md = (result.markdown || result.text || '').trim();
  return `${header}\n\n${md}`;
}

/** 判断浏览器当前是否存在非折叠的文字选区（避免拖选文字时误触发链接跳转）。 */
function hasActiveTextSelection(): boolean {
  const sel = window.getSelection();
  return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
}

/** 渲染单个 PDF 页面的画布、几何高亮层、透明文字选择层与可点击链接注释热区层。 */
function PdfPageCanvas({
  pdfDoc,
  pageNumber,
  scale,
  width,
  height,
  shouldRender,
  highlightedWord,
  interactionMode,
  lockedHighlight,
  registerPageEl,
  registerCanvasEl,
  onGeometryReady,
  onSelectSentence,
  onSelectWord,
  onActivateLink,
}: {
  pdfDoc: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  width: number;
  height: number;
  shouldRender: boolean;
  highlightedWord: string | null;
  interactionMode: PdfInteractionMode;
  lockedHighlight: PdfLockedHighlight | null;
  registerPageEl: (page: number, el: HTMLDivElement | null) => void;
  registerCanvasEl: (page: number, el: HTMLCanvasElement | null) => void;
  onGeometryReady: (page: number, index: PdfPageGeometryIndex) => void;
  onSelectSentence: (page: number, text: string, rects: PdfVisualRect[], clientRect: DOMRect) => void;
  onSelectWord: (page: number, word: string, rects: PdfVisualRect[], clientRect: DOMRect) => void;
  onActivateLink: (item: PdfLinkRenderItem) => void;
}) {
  const pageContainerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const geoIndexRef = useRef<PdfPageGeometryIndex | null>(null);
  const [rendering, setRendering] = useState(false);
  const [links, setLinks] = useState<PdfLinkRenderItem[]>([]);
  const [hoverRects, setHoverRects] = useState<PdfVisualRect[]>([]);
  const [geoReadyTick, setGeoReadyTick] = useState(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    const textLayerEl = textLayerRef.current;
    if (!canvas || !textLayerEl) return;

    if (!shouldRender) {
      // 离屏释放 Canvas 缓冲、TextLayer、几何索引与链接热区，控制长篇论文内存占用
      canvas.width = 0;
      canvas.height = 0;
      textLayerEl.innerHTML = '';
      geoIndexRef.current = null;
      setHoverRects([]);
      setLinks([]);
      setRendering(false);
      return;
    }

    let cancelled = false;
    let renderTask: RenderTask | null = null;
    let textLayerInstance: pdfjsLib.TextLayer | null = null;
    let unregisterSelection: (() => void) | null = null;

    setRendering(true);

    (async () => {
      let page: PDFPageProxy | null = null;
      try {
        page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;

        const viewport = page.getViewport({ scale });
        const dpr = Math.min(window.devicePixelRatio || 1, 2.5);

        canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
        canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;

        renderTask = page.render({
          canvas,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
          background: 'rgb(255,255,255)',
        });
        await renderTask.promise;
        if (cancelled) return;

        // 对齐官方 TextLayerBuilder 使用 streamTextContent 提升字符与排版还原度
        const textStream = page.streamTextContent({
          includeMarkedContent: true,
          disableNormalization: true,
        });
        if (cancelled) return;

        textLayerEl.innerHTML = '';
        textLayerEl.style.width = `${viewport.width}px`;
        textLayerEl.style.height = `${viewport.height}px`;
        textLayerEl.style.setProperty('--total-scale-factor', String(viewport.scale));
        textLayerEl.style.setProperty('--scale-round-x', '1px');
        textLayerEl.style.setProperty('--scale-round-y', '1px');

        textLayerInstance = new pdfjsLib.TextLayer({
          textContentSource: textStream,
          container: textLayerEl,
          viewport,
        });
        await textLayerInstance.render();
        if (cancelled) return;

        unregisterSelection = registerPdfTextLayerSelection(textLayerEl);

        // 构建双栏感知的视觉句子与碎词合并几何索引
        try {
          const textContent = await page.getTextContent();
          if (cancelled) return;
          const rawItems: RawPdfTextItem[] = [];
          for (const it of textContent.items) {
            if (!('str' in it)) continue;
            rawItems.push({
              str: it.str,
              width: it.width ?? 0,
              height: it.height ?? 0,
              transform: (it.transform as number[]) ?? [1, 0, 0, 1, 0, 0],
              hasEOL: it.hasEOL,
            });
          }
          const geoIndex = buildPdfPageGeometryIndex({
            pageNumber,
            items: rawItems,
            pageWidth: viewport.width,
            pageHeight: viewport.height,
            mapItemRect: (item) => {
              const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
              const fontH = Math.max(4, Math.hypot(tx[2], tx[3]) || item.height * viewport.scale);
              const itemW = Math.max(0, item.width * viewport.scale);
              const x = tx[4];
              const baselineY = tx[5];
              return {
                left: x,
                top: baselineY - fontH * 0.85,
                width: itemW,
                height: fontH * 1.1,
              };
            },
          });
          geoIndexRef.current = geoIndex;
          setGeoReadyTick((v) => v + 1);
          onGeometryReady(pageNumber, geoIndex);
        } catch {
          geoIndexRef.current = null;
        }

        try {
          const annotations = await page.getAnnotations({ intent: 'display' });
          if (cancelled) return;
          const nextLinks: PdfLinkRenderItem[] = [];
          annotations.forEach((rawAnn: Record<string, unknown>, annIdx: number) => {
            if (rawAnn?.subtype !== 'Link') return;
            const boxes = computePdfLinkBoxes(
              {
                rect: rawAnn.rect as number[] | undefined,
                quadPoints: rawAnn.quadPoints as ArrayLike<number> | undefined,
              },
              (x, y) => viewport.convertToViewportPoint(x, y)
            );
            if (boxes.length === 0) return;

            const safeUrl = extractSafePdfExternalUrl(rawAnn.url ?? rawAnn.unsafeUrl);
            const namedAction = normalizePdfNamedAction(rawAnn.action);

            if (safeUrl) {
              boxes.forEach((box, boxIdx) => {
                nextLinks.push({
                  key: `${pageNumber}-${annIdx}-${boxIdx}`,
                  box,
                  kind: 'external',
                  url: safeUrl,
                  title: `打开外部链接：${safeUrl}`,
                });
              });
            } else if (rawAnn.dest) {
              boxes.forEach((box, boxIdx) => {
                nextLinks.push({
                  key: `${pageNumber}-${annIdx}-${boxIdx}`,
                  box,
                  kind: 'internal',
                  dest: rawAnn.dest,
                  title: '点击跳转到文档对应位置',
                });
              });
            } else if (namedAction) {
              const actionLabels: Record<PdfLinkActionType, string> = {
                NextPage: '跳转到下一页',
                PrevPage: '跳转到上一页',
                FirstPage: '跳转到首页',
                LastPage: '跳转到末页',
                GoBack: '返回上一阅读位置',
              };
              boxes.forEach((box, boxIdx) => {
                nextLinks.push({
                  key: `${pageNumber}-${annIdx}-${boxIdx}`,
                  box,
                  kind: 'action',
                  action: namedAction,
                  title: actionLabels[namedAction],
                });
              });
            }
          });
          setLinks(nextLinks);
        } catch {
          if (!cancelled) setLinks([]);
        }
      } catch (err) {
        if (!cancelled) {
          const name = (err as { name?: string })?.name;
          if (name !== 'RenderingCancelledException') {
            // 忽略单页取消，其余错误保持占位稳定
          }
        }
      } finally {
        if (!cancelled) setRendering(false);
      }
    })();

    return () => {
      cancelled = true;
      unregisterSelection?.();
      unregisterSelection = null;
      geoIndexRef.current = null;
      setHoverRects([]);
      setLinks([]);
      try {
        renderTask?.cancel();
      } catch {
        // ignore
      }
      try {
        textLayerInstance?.cancel();
      } catch {
        // ignore
      }
    };
  }, [pdfDoc, pageNumber, scale, shouldRender]);

  const vocabHitRects = useMemo<PdfVisualRect[]>(() => {
    const target = highlightedWord?.trim().toLowerCase();
    if (!target || target.length < 2 || !shouldRender) return [];
    const textLayerEl = textLayerRef.current;
    const containerEl = pageContainerRef.current;
    if (textLayerEl && containerEl) {
      const domHits = findDomWordRectsInTextLayer(
        textLayerEl,
        containerEl.getBoundingClientRect(),
        target
      );
      if (domHits.length > 0) return domHits;
    }
    const geo = geoIndexRef.current;
    if (!geo) return [];
    const hits: PdfVisualRect[] = [];
    for (const w of geo.words) {
      if (w.normalized === target) {
        hits.push(w.rect);
      }
    }
    return hits;
  }, [highlightedWord, geoReadyTick, shouldRender]);

  /** 将鼠标事件坐标转换为当前 PDF 页面内的局部 CSS 像素坐标。 */
  const toLocalCoords = (clientX: number, clientY: number) => {
    const el = pageContainerRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top, pageRect: rect };
  };

  /** 鼠标移动时在点句模式或按住 Ctrl/⌘ 时预览完整视觉句高亮框。 */
  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const geo = geoIndexRef.current;
    if (!geo || (interactionMode !== 'sentence' && !e.metaKey && !e.ctrlKey)) {
      if (hoverRects.length > 0) setHoverRects([]);
      return;
    }
    if (interactionMode !== 'sentence' && (e.target as HTMLElement | null)?.closest('.pdf-link-hotspot')) {
      if (hoverRects.length > 0) setHoverRects([]);
      return;
    }
    const local = toLocalCoords(e.clientX, e.clientY);
    if (!local) return;
    const hit = findPdfSentenceAtPoint(geo, local.x, local.y);
    setHoverRects(hit ? hit.rects : []);
  };

  /** 在点句模式或按住 Ctrl/⌘ 单击时精准锁定并选中完整双栏感知英文句。 */
  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const geo = geoIndexRef.current;
    if (!geo) return;
    const isSentenceMode = interactionMode === 'sentence';
    if (!isSentenceMode && !e.metaKey && !e.ctrlKey) return;
    if (!isSentenceMode) {
      if (hasActiveTextSelection()) return;
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.closest('.pdf-link-hotspot')) return;
    }

    const local = toLocalCoords(e.clientX, e.clientY);
    if (!local) return;
    const hit = findPdfSentenceAtPoint(geo, local.x, local.y);
    if (!hit) return;

    if (isSentenceMode) {
      window.getSelection()?.removeAllRanges();
    }
    const anchorLine = pickClosestRectToY(hit.rects, local.y);
    const anchorRect = new DOMRect(
      local.pageRect.left + anchorLine.left,
      local.pageRect.top + anchorLine.top,
      anchorLine.width,
      anchorLine.height
    );
    onSelectSentence(pageNumber, hit.text, hit.rects, anchorRect);
  };

  /** 双击时优先基于真实 DOM Range.getClientRects() 精准选中单词（误差 < 1px），失败回退几何索引。 */
  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const local = toLocalCoords(e.clientX, e.clientY);
    if (!local) return;

    const domHit = resolveDomWordAtPoint(
      textLayerRef.current,
      local.pageRect,
      e.clientX,
      e.clientY
    );
    if (domHit && domHit.rects.length > 0) {
      window.getSelection()?.removeAllRanges();
      const first = domHit.rects[0];
      const anchorRect = new DOMRect(
        local.pageRect.left + first.left,
        local.pageRect.top + first.top,
        first.width,
        first.height
      );
      onSelectWord(pageNumber, domHit.word, domHit.rects, anchorRect);
      return;
    }

    const geo = geoIndexRef.current;
    if (!geo) return;
    const hit = findPdfWordAtPoint(geo, local.x, local.y);
    if (!hit) return;

    window.getSelection()?.removeAllRanges();
    const anchorRect = new DOMRect(
      local.pageRect.left + hit.rect.left,
      local.pageRect.top + hit.rect.top,
      hit.rect.width,
      hit.rect.height
    );
    onSelectWord(pageNumber, hit.word, [hit.rect], anchorRect);
  };

  const pageLocked =
    lockedHighlight && lockedHighlight.pageNumber === pageNumber ? lockedHighlight : null;

  return (
    <div
      ref={(el) => {
        pageContainerRef.current = el;
        registerPageEl(pageNumber, el);
      }}
      data-pdf-page={pageNumber}
      style={{
        width: `${width}px`,
        height: `${height}px`,
        ['--total-scale-factor' as string]: String(scale),
        ['--scale-round-x' as string]: '1px',
        ['--scale-round-y' as string]: '1px',
      }}
      onMouseMove={handleMouseMove}
      onMouseLeave={() => {
        if (hoverRects.length > 0) setHoverRects([]);
      }}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      className={`relative mx-auto shrink-0 overflow-hidden rounded-sm bg-white shadow-sm ring-1 ring-stone-300/85${
        interactionMode === 'sentence' ? ' pdf-page-sentence-mode' : ''
      }`}
    >
      <canvas
        ref={(el) => {
          canvasRef.current = el;
          registerCanvasEl(pageNumber, el);
        }}
        className="block"
      />
      {(hoverRects.length > 0 || pageLocked || vocabHitRects.length > 0) && (
        <div className="pdf-geometry-layer">
          {vocabHitRects.map((r, idx) => (
            <div
              key={`vocab-${idx}`}
              className="pdf-vocab-hit"
              style={{
                left: `${r.left}px`,
                top: `${r.top}px`,
                width: `${r.width}px`,
                height: `${r.height}px`,
              }}
            />
          ))}
          {hoverRects.map((r, idx) => (
            <div
              key={`hover-${idx}`}
              className="pdf-sentence-hover"
              style={{
                left: `${r.left}px`,
                top: `${r.top}px`,
                width: `${r.width}px`,
                height: `${r.height}px`,
              }}
            />
          ))}
          {pageLocked?.rects.map((r, idx) => (
            <div
              key={`lock-${pageLocked.kind}-${idx}`}
              className={
                pageLocked.kind === 'word'
                  ? 'pdf-word-active'
                  : pageLocked.kind === 'selection'
                    ? 'pdf-selection-active'
                    : 'pdf-sentence-active'
              }
              style={{
                left: `${r.left}px`,
                top: `${r.top}px`,
                width: `${r.width}px`,
                height: `${r.height}px`,
              }}
            />
          ))}
        </div>
      )}
      <div
        ref={textLayerRef}
        className={`pdf-text-layer${interactionMode === 'sentence' ? ' cursor-pointer' : ''}`}
      />
      {links.length > 0 && interactionMode !== 'sentence' && (
        <div className="pdf-link-layer">
          {links.map((item) => (
            <a
              key={item.key}
              className="pdf-link-hotspot"
              draggable={false}
              style={{
                left: `${item.box.left}px`,
                top: `${item.box.top}px`,
                width: `${item.box.width}px`,
                height: `${item.box.height}px`,
              }}
              href={item.kind === 'external' ? item.url : '#'}
              target={item.kind === 'external' ? '_blank' : undefined}
              rel={item.kind === 'external' ? 'noopener noreferrer' : undefined}
              title={item.title}
              aria-label={item.title}
              onClick={(e) => {
                if (item.kind === 'external') {
                  if (hasActiveTextSelection()) {
                    e.preventDefault();
                  }
                  return;
                }
                e.preventDefault();
                e.stopPropagation();
                if (hasActiveTextSelection()) return;
                onActivateLink(item);
              }}
            />
          ))}
        </div>
      )}
      {rendering && (
        <div className="pointer-events-none absolute top-2 right-2 flex items-center gap-1 rounded bg-white/85 px-1.5 py-0.5 text-[10px] text-stone-500 shadow-xs">
          <Loader2 className="h-3 w-3 animate-spin" />
          渲染第 {pageNumber} 页
        </div>
      )}
    </div>
  );
}

/** 递归渲染 PDF 内嵌目录树条目。 */
function OutlineList({
  nodes,
  depth,
  onJump,
}: {
  nodes: PdfOutlineNode[];
  depth: number;
  onJump: (page: number, destTop: number | null) => void;
}) {
  return (
    <ul className="space-y-0.5">
      {nodes.map((node, idx) => (
        <li key={`${depth}-${idx}-${node.title}`}>
          <button
            type="button"
            disabled={!node.pageNumber}
            onClick={() => node.pageNumber && onJump(node.pageNumber, node.destTop)}
            style={{ paddingLeft: `${8 + depth * 12}px` }}
            className="flex w-full items-center justify-between gap-2 rounded-lg py-1.5 pr-2 text-left text-xs text-stone-700 transition hover:bg-amber-50 hover:text-amber-900 disabled:opacity-45"
          >
            <span className="truncate">{node.title}</span>
            {node.pageNumber && (
              <span className="shrink-0 font-mono text-[10px] text-stone-400">
                {node.pageNumber}
              </span>
            )}
          </button>
          {node.children.length > 0 && (
            <OutlineList nodes={node.children} depth={depth + 1} onJump={onJump} />
          )}
        </li>
      ))}
    </ul>
  );
}

/** 原版高清 PDF 阅读器组件：支持双栏保真渲染、透明划选三栏联动、目录/缩放/跳页、记忆续读与框选识图 OCR。 */
export function PdfDocumentPane({
  documentId,
  documentTitle,
  rawUrl,
  highlightedWord,
  lastSavedSentenceId,
  initialScrollY = 0,
  initialProgressRatio = 0,
  onRestoredPosition,
  onTextSelection,
  onSpeakSelection,
  onDeepAnalyzeSelection,
  onQuoteSelection,
  onInsertOcrToNote,
  onOpenSettings,
  onProgressChange,
  onVisiblePageSentencesChange,
}: PdfDocumentPaneProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pageElsRef = useRef(new Map<number, HTMLDivElement>());
  const canvasElsRef = useRef(new Map<number, HTMLCanvasElement>());
  const pageTextCacheRef = useRef(new Map<number, SentenceItem[]>());
  const latestProgressRef = useRef<{
    ratio: number;
    page: number;
    scrollY: number;
    dirty: boolean;
  }>({
    ratio: initialProgressRatio,
    page: parseSavedPdfPage(lastSavedSentenceId) ?? 1,
    scrollY: initialScrollY,
    dirty: false,
  });
  const restoredKeyRef = useRef('');
  const onProgressRef = useRef(onProgressChange);
  onProgressRef.current = onProgressChange;
  const onRestoredRef = useRef(onRestoredPosition);
  onRestoredRef.current = onRestoredPosition;
  const onPageSentencesRef = useRef(onVisiblePageSentencesChange);
  onPageSentencesRef.current = onVisiblePageSentencesChange;

  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [baseMetrics, setBaseMetrics] = useState<PdfPageMetrics>({ width: 612, height: 792 });
  const [pageMetricsMap, setPageMetricsMap] = useState<Record<number, PdfPageMetrics>>({});
  const [outline, setOutline] = useState<PdfOutlineNode[]>([]);
  const [showOutline, setShowOutline] = useState(false);

  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [fitMode, setFitMode] = useState<PdfFitMode>('width');
  const [interactionMode, setInteractionMode] = useState<PdfInteractionMode>('select');
  const [manualScale, setManualScale] = useState(1.2);
  const [autoScale, setAutoScale] = useState(1.1);
  const [currentPage, setCurrentPage] = useState(1);
  const currentPageRef = useRef(1);
  currentPageRef.current = currentPage;
  const [pageInput, setPageInput] = useState('1');
  const [renderedPages, setRenderedPages] = useState<Set<number>>(() => new Set([1, 2]));
  const [jumpBackStack, setJumpBackStack] = useState<PdfJumpHistoryEntry[]>([]);
  const [lockedHighlight, setLockedHighlight] = useState<PdfLockedHighlight | null>(null);
  const [pageQualityMap, setPageQualityMap] = useState<Record<number, PdfTextQuality>>({});
  const [dismissedQualityPages, setDismissedQualityPages] = useState<Set<number>>(() => new Set());
  const dragStartedInScrollRef = useRef(false);
  const pointerDownPosRef = useRef<{ x: number; y: number; detail: number }>({
    x: 0,
    y: 0,
    detail: 1,
  });
  const lastExplicitSelectAtRef = useRef(0);

  const [floatingBar, setFloatingBar] = useState<{
    text: string;
    page: number;
    top: number;
    left: number;
  } | null>(null);

  // 框选区域识图 OCR 状态
  const [ocrSelecting, setOcrSelecting] = useState(false);
  const [ocrSnapshot, setOcrSnapshot] = useState<RegionSnapshot | null>(null);
  const [ocrActiveMode, setOcrActiveMode] = useState<RegionOcrMode>('fast-text');
  const [ocrResult, setOcrResult] = useState<RegionOcrResult | null>(null);
  const [ocrCache, setOcrCache] = useState<Partial<Record<RegionOcrMode, RegionOcrResult>>>({});
  const [ocrLoading, setOcrLoading] = useState(false);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [ocrPageNumber, setOcrPageNumber] = useState(1);

  const effectiveScale = fitMode === 'manual' ? manualScale : autoScale;

  /** 注册或注销单页占位容器引用。 */
  const registerPageEl = useCallback((page: number, el: HTMLDivElement | null) => {
    if (el) pageElsRef.current.set(page, el);
    else pageElsRef.current.delete(page);
  }, []);

  /** 注册或注销单页 Canvas 引用（供框选识图直接高清裁切）。 */
  const registerCanvasEl = useCallback((page: number, el: HTMLCanvasElement | null) => {
    if (el) canvasElsRef.current.set(page, el);
    else canvasElsRef.current.delete(page);
  }, []);

  // 加载原始 PDF 文件
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErrorMsg(null);
    setPdfDoc(null);
    setNumPages(0);
    setOutline([]);
    setPageMetricsMap({});
    pageTextCacheRef.current.clear();
    setRenderedPages(new Set([1, 2]));
    setJumpBackStack([]);
    setLockedHighlight(null);
    setPageQualityMap({});
    setDismissedQualityPages(new Set());
    restoredKeyRef.current = '';

    const loadingTask = pdfjsLib.getDocument({
      url: rawUrl,
      cMapUrl: '/api/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/api/pdfjs/standard_fonts/',
      verbosity: 0,
    });

    loadingTask.promise
      .then(async (doc) => {
        if (cancelled) {
          return;
        }
        const firstPage = await doc.getPage(1);
        const vp = firstPage.getViewport({ scale: 1 });
        if (cancelled) {
          return;
        }
        setBaseMetrics({ width: vp.width, height: vp.height });
        setPageMetricsMap({ 1: { width: vp.width, height: vp.height } });
        setNumPages(doc.numPages);
        setPdfDoc(doc);
        setLoading(false);

        doc
          .getOutline()
          .then((raw) => resolvePdfOutline(doc, raw))
          .then((nodes) => {
            if (!cancelled) setOutline(nodes);
          })
          .catch(() => {});
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : 'PDF 原文件加载失败';
        setErrorMsg(msg);
        setLoading(false);
      });

    return () => {
      cancelled = true;
      void loadingTask.destroy().catch(() => {});
    };
  }, [rawUrl, documentId]);

  // 依据容器尺寸自适应计算「适合宽度」/「适合整页」缩放比
  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl || fitMode === 'manual') return;

    let timer: number | null = null;
    /** 按当前中栏可用宽高重新计算 PDF 缩放比例。 */
    const computeScale = () => {
      const w = Math.max(240, scrollEl.clientWidth - 40);
      const h = Math.max(280, scrollEl.clientHeight - 40);
      const next =
        fitMode === 'page'
          ? Math.min(w / baseMetrics.width, h / baseMetrics.height)
          : w / baseMetrics.width;
      const clamped = Math.max(MIN_SCALE, Math.min(MAX_SCALE, Number(next.toFixed(3))));
      setAutoScale((prev) => (Math.abs(prev - clamped) > 0.01 ? clamped : prev));
    };

    computeScale();
    const ro = new ResizeObserver(() => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(computeScale, 150);
    });
    ro.observe(scrollEl);
    return () => {
      if (timer) window.clearTimeout(timer);
      ro.disconnect();
    };
  }, [fitMode, baseMetrics.width, baseMetrics.height, loading]);

  // 异步补齐非首页的实际页面宽高，防止横竖混排 PDF 滚动尺寸跳变
  useEffect(() => {
    if (!pdfDoc || numPages <= 1) return;
    let cancelled = false;
    (async () => {
      const updates: Record<number, PdfPageMetrics> = {};
      const limit = Math.min(numPages, 200);
      for (let p = 2; p <= limit; p += 1) {
        if (cancelled) return;
        try {
          const page = await pdfDoc.getPage(p);
          const vp = page.getViewport({ scale: 1 });
          if (
            Math.abs(vp.width - baseMetrics.width) > 1 ||
            Math.abs(vp.height - baseMetrics.height) > 1
          ) {
            updates[p] = { width: vp.width, height: vp.height };
          }
        } catch {
          // 忽略单页元数据异常
        }
      }
      if (!cancelled && Object.keys(updates).length > 0) {
        setPageMetricsMap((prev) => ({ ...prev, ...updates }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pdfDoc, numPages, baseMetrics.width, baseMetrics.height]);

  // 虚拟化懒渲染：只渲染进入缓冲视口的页面及其前后邻页
  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl || numPages === 0) return;

    const visibleSet = new Set<number>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const pageNum = Number((entry.target as HTMLElement).dataset.pdfPage);
          if (!Number.isInteger(pageNum) || pageNum < 1) continue;
          if (entry.isIntersecting) visibleSet.add(pageNum);
          else visibleSet.delete(pageNum);
        }
        const nextSet = new Set<number>();
        visibleSet.forEach((p) => {
          for (let d = -1; d <= 1; d += 1) {
            const np = p + d;
            if (np >= 1 && np <= numPages) nextSet.add(np);
          }
        });
        if (nextSet.size === 0) {
          nextSet.add(Math.max(1, Math.min(numPages, currentPageRef.current)));
        }
        setRenderedPages((prev) => {
          if (prev.size === nextSet.size && [...prev].every((v) => nextSet.has(v))) {
            return prev;
          }
          return nextSet;
        });
      },
      { root: scrollEl, rootMargin: '700px 0px', threshold: 0.01 }
    );

    pageElsRef.current.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [numPages, effectiveScale]);

  /** 接收单页双栏几何索引：更新页面文本质量，并向当前浏览页同步有序句子列表。 */
  const handleGeometryReady = useCallback((pageNum: number, index: PdfPageGeometryIndex) => {
    setPageQualityMap((prev) =>
      prev[pageNum] === index.quality ? prev : { ...prev, [pageNum]: index.quality }
    );
    const orderedSents: SentenceItem[] = index.sentences.map((s) => ({
      id: s.id,
      blockId: `pdf-p${pageNum}`,
      text: s.text,
    }));
    if (orderedSents.length > 0) {
      pageTextCacheRef.current.set(pageNum, orderedSents);
      if (currentPageRef.current === pageNum) {
        onPageSentencesRef.current?.(pageNum, orderedSents);
      }
    }
  }, []);

  // 按需提取当前停留页文字并切句汇报给左栏词典联动（几何索引未就绪时走快速文本层兜底）
  useEffect(() => {
    if (!pdfDoc || currentPage < 1 || currentPage > numPages) return;
    const cached = pageTextCacheRef.current.get(currentPage);
    if (cached) {
      onPageSentencesRef.current?.(currentPage, cached);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const page = await pdfDoc.getPage(currentPage);
        const content = await page.getTextContent();
        if (cancelled) return;
        const rawItems: RawPdfTextItem[] = [];
        for (const item of content.items) {
          if (!('str' in item)) continue;
          rawItems.push({
            str: item.str,
            width: item.width ?? 0,
            height: item.height ?? 0,
            transform: (item.transform as number[]) ?? [1, 0, 0, 1, 0, 0],
          });
        }
        const q = analyzePdfPageTextQuality(rawItems);
        setPageQualityMap((prev) =>
          prev[currentPage] === q ? prev : { ...prev, [currentPage]: q }
        );
        const text = rawItems.map((item) => item.str).join(' ');
        const sentences = splitSelectionIntoSentences(text, `pdf-p${currentPage}`);
        pageTextCacheRef.current.set(currentPage, sentences);
        if (!cancelled && currentPageRef.current === currentPage) {
          onPageSentencesRef.current?.(currentPage, sentences);
        }
      } catch {
        // 忽略单页文本层提取失败
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [pdfDoc, currentPage, numPages]);

  /** 跳转到指定 1-based 页码，可选段内纵坐标精准定位并记录返回上一位置历史。 */
  const jumpToPage = useCallback(
    (
      targetPage: number,
      behavior: ScrollBehavior = 'smooth',
      options?: { destTop?: number | null; recordHistory?: boolean }
    ) => {
      if (numPages === 0) return;
      const clamped = Math.max(1, Math.min(numPages, Math.round(targetPage)));
      const el = pageElsRef.current.get(clamped);
      const scrollEl = scrollRef.current;

      if (options?.recordHistory && scrollEl) {
        const currentScrollTop = scrollEl.scrollTop;
        const targetOffsetTop = el ? Math.max(0, el.offsetTop - 16) : currentScrollTop;
        const isDifferent = clamped !== currentPage || Math.abs(targetOffsetTop - currentScrollTop) > 24;
        if (isDifferent) {
          setJumpBackStack((prev) => [
            ...prev.slice(-19),
            { page: currentPage, scrollTop: currentScrollTop },
          ]);
        }
      }

      setCurrentPage(clamped);
      setPageInput(String(clamped));
      setRenderedPages((prev) => {
        const next = new Set(prev);
        for (let d = -1; d <= 1; d += 1) {
          const np = clamped + d;
          if (np >= 1 && np <= numPages) next.add(np);
        }
        return next;
      });

      if (!el || !scrollEl) return;

      const destTop = options?.destTop;
      if (destTop !== null && destTop !== undefined && pdfDoc) {
        void pdfDoc
          .getPage(clamped)
          .then((pageObj) => {
            const vp = pageObj.getViewport({ scale: effectiveScale });
            const rawY = vp.convertToViewportPoint(0, destTop)[1];
            const clampedOffsetY = Number.isFinite(rawY)
              ? Math.max(0, Math.min(el.offsetHeight, rawY))
              : 0;
            scrollEl.scrollTo({
              top: Math.max(0, el.offsetTop + clampedOffsetY - 24),
              behavior,
            });
          })
          .catch(() => {
            scrollEl.scrollTo({ top: Math.max(0, el.offsetTop - 16), behavior });
          });
      } else {
        scrollEl.scrollTo({ top: Math.max(0, el.offsetTop - 16), behavior });
      }
    },
    [numPages, currentPage, pdfDoc, effectiveScale]
  );

  /** 返回链接或目录跳转前的上一阅读位置。 */
  const handleJumpBack = useCallback(() => {
    setJumpBackStack((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      const scrollEl = scrollRef.current;
      if (scrollEl) {
        scrollEl.scrollTo({ top: Math.max(0, last.scrollTop), behavior: 'smooth' });
      }
      setCurrentPage(last.page);
      setPageInput(String(last.page));
      return prev.slice(0, -1);
    });
  }, []);

  /** 响应 PDF 内链或标准命名动作点击并执行安全跳转。 */
  const handleActivatePdfLink = useCallback(
    (item: PdfLinkRenderItem) => {
      if (item.kind === 'internal' && pdfDoc) {
        void resolvePdfDestination(pdfDoc, item.dest)
          .then((resolved) => {
            if (!resolved) return;
            jumpToPage(resolved.pageNumber, 'smooth', {
              destTop: resolved.destTop,
              recordHistory: true,
            });
          })
          .catch(() => {});
        return;
      }
      if (item.kind === 'action' && item.action) {
        if (item.action === 'GoBack') {
          handleJumpBack();
        } else if (item.action === 'NextPage') {
          jumpToPage(currentPage + 1, 'smooth', { recordHistory: true });
        } else if (item.action === 'PrevPage') {
          jumpToPage(currentPage - 1, 'smooth', { recordHistory: true });
        } else if (item.action === 'FirstPage') {
          jumpToPage(1, 'smooth', { recordHistory: true });
        } else if (item.action === 'LastPage') {
          jumpToPage(numPages, 'smooth', { recordHistory: true });
        }
      }
    },
    [pdfDoc, jumpToPage, handleJumpBack, currentPage, numPages]
  );

  // 首次就绪后恢复上次阅读页码或滚动坐标
  useEffect(() => {
    if (!pdfDoc || numPages === 0) return;
    const restoreKey = `${documentId}::${numPages}::${lastSavedSentenceId ?? ''}::${Math.round(initialScrollY)}`;
    if (restoredKeyRef.current === restoreKey) return;
    restoredKeyRef.current = restoreKey;

    const raf = window.requestAnimationFrame(() => {
      const savedPage = parseSavedPdfPage(lastSavedSentenceId);
      const scrollEl = scrollRef.current;
      if (!scrollEl) return;

      if (savedPage && savedPage > 1 && savedPage <= numPages) {
        jumpToPage(savedPage, 'auto');
        onRestoredRef.current?.(`已自动续读至第 ${savedPage} 页`);
      } else if (initialScrollY > 24) {
        const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
        scrollEl.scrollTop = Math.min(maxScroll, initialScrollY);
        onRestoredRef.current?.('已自动续读至上次阅读位置');
      } else if (initialProgressRatio > 0.02) {
        const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
        if (maxScroll > 0) {
          scrollEl.scrollTop = maxScroll * Math.min(1, initialProgressRatio);
          onRestoredRef.current?.('已自动续读至上次阅读位置');
        }
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [pdfDoc, numPages, documentId, lastSavedSentenceId, initialScrollY, initialProgressRatio, jumpToPage]);

  // 滚动检测当前主页面并防抖保存阅读记忆
  const progressTimerRef = useRef<number | null>(null);
  /** 响应滚动事件，更新当前主显示页码并防抖上报进度。 */
  const handleScroll = () => {
    const scrollEl = scrollRef.current;
    if (!scrollEl || numPages === 0) return;

    const viewportCenter = scrollEl.scrollTop + scrollEl.clientHeight * 0.35;
    let detectedPage = currentPage;
    for (let p = 1; p <= numPages; p += 1) {
      const el = pageElsRef.current.get(p);
      if (!el) continue;
      if (el.offsetTop <= viewportCenter && el.offsetTop + el.offsetHeight + PAGE_GAP >= viewportCenter) {
        detectedPage = p;
        break;
      }
    }
    if (detectedPage !== currentPage) {
      setCurrentPage(detectedPage);
      setPageInput(String(detectedPage));
    }

    const maxScroll = scrollEl.scrollHeight - scrollEl.clientHeight;
    const ratio = maxScroll <= 0 ? 1 : Math.min(1, Math.max(0, scrollEl.scrollTop / maxScroll));
    latestProgressRef.current = {
      ratio,
      page: detectedPage,
      scrollY: scrollEl.scrollTop,
      dirty: true,
    };

    if (progressTimerRef.current) window.clearTimeout(progressTimerRef.current);
    progressTimerRef.current = window.setTimeout(() => {
      const snap = latestProgressRef.current;
      snap.dirty = false;
      onProgressRef.current(snap.ratio, `pdf-page:${snap.page}`, snap.scrollY, false);
    }, 350);
  };

  useEffect(() => {
    /** 页面卸载前通过 keepalive 通道抢存最后 PDF 阅读页与滚动位置。 */
    const onBeforeUnload = () => {
      const snap = latestProgressRef.current;
      if (snap.dirty) {
        onProgressRef.current(snap.ratio, `pdf-page:${snap.page}`, snap.scrollY, true);
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      if (progressTimerRef.current) window.clearTimeout(progressTimerRef.current);
      if (latestProgressRef.current.dirty) {
        const snap = latestProgressRef.current;
        snap.dirty = false;
        onProgressRef.current(snap.ratio, `pdf-page:${snap.page}`, snap.scrollY, true);
      }
    };
  }, [documentId]);

  /** 依据目标矩形计算悬浮操作条位置并钳制在可视滚动区内，通知左右栏联动。 */
  const emitSelectionAndFloatBar = useCallback(
    (cleaned: string, pageNum: number, targetRect: DOMRect) => {
      const scrollEl = scrollRef.current;
      if (!scrollEl) return;
      const containerRect = scrollEl.getBoundingClientRect();
      const rawTop = targetRect.top - containerRect.top + scrollEl.scrollTop - 44;
      const minTop = scrollEl.scrollTop + 10;
      const maxTop = Math.max(minTop, scrollEl.scrollTop + scrollEl.clientHeight - 48);
      const top = Math.max(minTop, Math.min(maxTop, rawTop));
      const left = Math.max(
        16,
        Math.min(scrollEl.clientWidth - 330, targetRect.left - containerRect.left + targetRect.width / 2 - 155)
      );
      const sentences = splitSelectionIntoSentences(cleaned, `pdf-p${pageNum}-sel`);
      setFloatingBar({ text: cleaned, page: pageNum, top, left });
      onTextSelection({
        text: cleaned,
        sentences:
          sentences.length > 0
            ? sentences
            : [{ id: `pdf-p${pageNum}-sel-1`, blockId: `pdf-p${pageNum}`, text: cleaned }],
        rect: { top, left },
      });
    },
    [onTextSelection]
  );

  /** 结算浏览器在 PDF TextLayer 上的自由划选文本并持久化原文荧光底色。 */
  const finalizeBrowserSelection = useCallback(() => {
    if (ocrSelecting) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      return;
    }

    const rawText = sel.toString();
    const cleaned = normalizePdfSelectionText(rawText);
    if (cleaned.length < 2 || !/[A-Za-z]/.test(cleaned)) {
      return;
    }

    const range = sel.getRangeAt(0);
    const scrollEl = scrollRef.current;
    if (!scrollEl || !scrollEl.contains(range.commonAncestorContainer)) {
      return;
    }

    const startEl =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? (range.startContainer as HTMLElement)
        : range.startContainer.parentElement;
    const pageWrapper = startEl?.closest<HTMLElement>('[data-pdf-page]');
    const pageNum = Number(pageWrapper?.dataset.pdfPage) || currentPageRef.current;

    if (pageWrapper) {
      const mergedRects = mergeClientRectsToPageLocal(
        range.getClientRects(),
        pageWrapper.getBoundingClientRect()
      );
      if (mergedRects.length > 0) {
        setLockedHighlight({ pageNumber: pageNum, kind: 'selection', rects: mergedRects });
      }
    }
    emitSelectionAndFloatBar(cleaned, pageNum, range.getBoundingClientRect());
  }, [ocrSelecting, emitSelectionAndFloatBar]);

  /** 统一处理鼠标抬起：严防双击/点句被异步清理误杀，并支持拖出页边距结算划选。 */
  const handlePointerRelease = useCallback(
    (clientX: number, clientY: number, detail: number, hasModifier: boolean) => {
      if (!dragStartedInScrollRef.current) return;
      dragStartedInScrollRef.current = false;

      const downPos = pointerDownPosRef.current;
      const moveDist = Math.hypot(clientX - downPos.x, clientY - downPos.y);
      const effectiveDetail = Math.max(detail, downPos.detail);

      // 双击/三击交给 handleDoubleClick 接管，仅在未命中几何词框时回退到原生选区结算
      if (effectiveDetail >= 2) {
        const snapTs = lastExplicitSelectAtRef.current;
        window.setTimeout(() => {
          if (lastExplicitSelectAtRef.current === snapTs) {
            finalizeBrowserSelection();
          }
        }, 40);
        return;
      }

      if (interactionMode === 'sentence') {
        return;
      }

      const snapTs = lastExplicitSelectAtRef.current;
      window.setTimeout(() => {
        if (lastExplicitSelectAtRef.current !== snapTs || performance.now() - lastExplicitSelectAtRef.current < 120) {
          return;
        }
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed) {
          if (!hasModifier && moveDist < 4) {
            setFloatingBar(null);
            setLockedHighlight(null);
          }
          return;
        }
        finalizeBrowserSelection();
      }, 0);
    },
    [interactionMode, finalizeBrowserSelection]
  );

  // 监听全局 mouseup，避免拖选滑出 PDF 纸张边缘后丢失悬浮操作条与底色高亮
  useEffect(() => {
    /** 鼠标在窗口任意位置抬起时结算本容器发起的划选动作。 */
    const onWindowMouseUp = (e: MouseEvent) => {
      handlePointerRelease(e.clientX, e.clientY, e.detail, e.metaKey || e.ctrlKey);
    };
    window.addEventListener('mouseup', onWindowMouseUp);
    return () => window.removeEventListener('mouseup', onWindowMouseUp);
  }, [handlePointerRelease]);

  /** 响应几何点句选中并锁定高亮条。 */
  const handleSelectGeoSentence = useCallback(
    (pageNum: number, text: string, rects: PdfVisualRect[], clientRect: DOMRect) => {
      lastExplicitSelectAtRef.current = performance.now();
      setLockedHighlight({ pageNumber: pageNum, kind: 'sentence', rects });
      emitSelectionAndFloatBar(text, pageNum, clientRect);
    },
    [emitSelectionAndFloatBar]
  );

  /** 响应双击完整拼词命中并锁定精确词框高亮。 */
  const handleSelectGeoWord = useCallback(
    (pageNum: number, word: string, rects: PdfVisualRect[], clientRect: DOMRect) => {
      lastExplicitSelectAtRef.current = performance.now();
      setLockedHighlight({ pageNumber: pageNum, kind: 'word', rects });
      emitSelectionAndFloatBar(word, pageNum, clientRect);
    },
    [emitSelectionAndFloatBar]
  );

  /** 执行指定模式的区域识图请求并缓存结果。 */
  const executeRegionOcr = useCallback(
    async (snapshot: RegionSnapshot, mode: RegionOcrMode, force = false) => {
      if (!force && ocrCache[mode]) {
        setOcrResult(ocrCache[mode]!);
        setOcrError(null);
        return;
      }
      setOcrLoading(true);
      setOcrError(null);
      try {
        const res = await api.recognizeRegion({
          imageBase64: snapshot.imageBase64,
          mode,
        });
        setOcrCache((prev) => ({ ...prev, [mode]: res }));
        setOcrResult(res);
      } catch (err) {
        setOcrError(err instanceof Error ? err.message : '区域识图失败');
      } finally {
        setOcrLoading(false);
      }
    },
    [ocrCache]
  );

  /** 根据框选屏幕矩形从可见 PDF Canvas 直接裁切高清 PNG 图像并启动识图。 */
  const handleCompleteOcrSelect = useCallback(
    (rect: RegionRect) => {
      setOcrSelecting(false);
      const viewportEl = viewportRef.current;
      if (!viewportEl) return;
      const vpRect = viewportEl.getBoundingClientRect();

      // 计算选区与各可见页 Canvas 的交集并合成至离屏画布
      const selLeft = vpRect.left + rect.x;
      const selTop = vpRect.top + rect.y;
      const selRight = selLeft + rect.width;
      const selBottom = selTop + rect.height;

      const hits: Array<{
        page: number;
        canvas: HTMLCanvasElement;
        interLeft: number;
        interTop: number;
        interRight: number;
        interBottom: number;
        cRect: DOMRect;
      }> = [];

      canvasElsRef.current.forEach((canvas, page) => {
        if (canvas.width === 0 || canvas.height === 0) return;
        const cRect = canvas.getBoundingClientRect();
        const interLeft = Math.max(selLeft, cRect.left);
        const interTop = Math.max(selTop, cRect.top);
        const interRight = Math.min(selRight, cRect.right);
        const interBottom = Math.min(selBottom, cRect.bottom);
        if (interRight - interLeft > 4 && interBottom - interTop > 4) {
          hits.push({ page, canvas, interLeft, interTop, interRight, interBottom, cRect });
        }
      });

      if (hits.length === 0) {
        setOcrError('所选区域未覆盖任何已渲染 PDF 页面，请重新框选。');
        return;
      }

      const firstHit = hits[0];
      const pixelRatio = Math.min(
        2,
        firstHit.canvas.width / Math.max(1, firstHit.cRect.width)
      );
      const maxDim = 2000;
      const rawOutW = Math.max(1, Math.round(rect.width * pixelRatio));
      const rawOutH = Math.max(1, Math.round(rect.height * pixelRatio));
      const downscale = Math.min(1, maxDim / Math.max(rawOutW, rawOutH));
      const outW = Math.max(1, Math.round(rawOutW * downscale));
      const outH = Math.max(1, Math.round(rawOutH * downscale));

      const offscreen = document.createElement('canvas');
      offscreen.width = outW;
      offscreen.height = outH;
      const ctx = offscreen.getContext('2d');
      if (!ctx) return;

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, outW, outH);
      const drawScaleX = outW / rect.width;
      const drawScaleY = outH / rect.height;

      for (const hit of hits) {
        const sx = ((hit.interLeft - hit.cRect.left) / hit.cRect.width) * hit.canvas.width;
        const sy = ((hit.interTop - hit.cRect.top) / hit.cRect.height) * hit.canvas.height;
        const sw = ((hit.interRight - hit.interLeft) / hit.cRect.width) * hit.canvas.width;
        const sh = ((hit.interBottom - hit.interTop) / hit.cRect.height) * hit.canvas.height;
        const dx = (hit.interLeft - selLeft) * drawScaleX;
        const dy = (hit.interTop - selTop) * drawScaleY;
        const dw = (hit.interRight - hit.interLeft) * drawScaleX;
        const dh = (hit.interBottom - hit.interTop) * drawScaleY;
        ctx.drawImage(hit.canvas, sx, sy, sw, sh, dx, dy, dw, dh);
      }

      const imageBase64 = offscreen.toDataURL('image/png');
      const snapshot: RegionSnapshot = { imageBase64, width: outW, height: outH };
      setOcrPageNumber(firstHit.page);
      setOcrSnapshot(snapshot);
      setOcrActiveMode('fast-text');
      setOcrCache({});
      setOcrResult(null);
      setOcrError(null);
      void executeRegionOcr(snapshot, 'fast-text', true);
    },
    [executeRegionOcr]
  );

  const pageNumbers = useMemo(
    () => Array.from({ length: numPages }, (_, i) => i + 1),
    [numPages]
  );

  /** 提交页码输入框跳转。 */
  const handlePageSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const num = Number(pageInput);
    if (Number.isFinite(num) && num >= 1) {
      jumpToPage(num);
    } else {
      setPageInput(String(currentPage));
    }
  };

  /** 手动放大或缩小 PDF 显示比例。 */
  const adjustZoom = (delta: number) => {
    const next = Math.max(MIN_SCALE, Math.min(MAX_SCALE, Number((effectiveScale + delta).toFixed(2))));
    setFitMode('manual');
    setManualScale(next);
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-stone-200/65">
      {/* PDF 顶部轻工具条 */}
      <div className="z-20 flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 bg-white/95 px-3 py-1.5 text-xs backdrop-blur-xs">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={outline.length === 0}
            onClick={() => setShowOutline((v) => !v)}
            title={outline.length > 0 ? '展开/收起 PDF 书签目录' : '此 PDF 未内嵌书签目录'}
            className={`flex items-center gap-1 rounded-lg border px-2 py-1 font-medium transition disabled:opacity-45 ${
              showOutline
                ? 'border-amber-300 bg-amber-50 text-amber-900'
                : 'border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
            }`}
          >
            <List className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">目录</span>
          </button>

          <div className="flex items-center gap-1 rounded-lg border border-stone-200 bg-stone-50 px-1 py-0.5">
            <button
              type="button"
              disabled={currentPage <= 1 || numPages === 0}
              onClick={() => jumpToPage(currentPage - 1)}
              title="上一页"
              className="rounded p-0.5 text-stone-600 hover:bg-stone-200/70 disabled:opacity-35"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <form onSubmit={handlePageSubmit} className="flex items-center gap-1">
              <input
                type="text"
                inputMode="numeric"
                value={pageInput}
                onChange={(e) => setPageInput(e.target.value)}
                onBlur={() => setPageInput(String(currentPage))}
                aria-label="当前页码"
                className="w-10 rounded border border-stone-200 bg-white px-1 py-0.5 text-center font-mono text-[11px] text-stone-800 outline-none focus:border-amber-500"
              />
              <span className="font-mono text-[11px] text-stone-500">/ {numPages || '-'}</span>
            </form>
            <button
              type="button"
              disabled={currentPage >= numPages || numPages === 0}
              onClick={() => jumpToPage(currentPage + 1)}
              title="下一页"
              className="rounded p-0.5 text-stone-600 hover:bg-stone-200/70 disabled:opacity-35"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {jumpBackStack.length > 0 && (
            <button
              type="button"
              onClick={handleJumpBack}
              title={`返回跳转前的第 ${jumpBackStack[jumpBackStack.length - 1].page} 页`}
              className="flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-800 transition hover:bg-amber-100"
            >
              <Undo2 className="h-3 w-3" />
              <span>返回第 {jumpBackStack[jumpBackStack.length - 1].page} 页</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <div className="flex items-center gap-0.5 rounded-lg border border-stone-200 bg-stone-50 p-0.5">
            <button
              type="button"
              onClick={() => adjustZoom(-ZOOM_STEP)}
              title="缩小"
              className="rounded p-1 text-stone-600 hover:bg-stone-200/70"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <span className="min-w-[44px] text-center font-mono text-[11px] text-stone-700">
              {Math.round(effectiveScale * 100)}%
            </span>
            <button
              type="button"
              onClick={() => adjustZoom(ZOOM_STEP)}
              title="放大"
              className="rounded p-1 text-stone-600 hover:bg-stone-200/70"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => setFitMode('width')}
            title="适合宽度"
            className={`flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
              fitMode === 'width'
                ? 'border-amber-300 bg-amber-50 text-amber-900'
                : 'border-stone-200 bg-stone-50 text-stone-600 hover:bg-stone-100'
            }`}
          >
            <MoveHorizontal className="h-3.5 w-3.5" />
            <span className="hidden md:inline">适宽</span>
          </button>

          <button
            type="button"
            onClick={() => setFitMode('page')}
            title="适合整页"
            className={`flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
              fitMode === 'page'
                ? 'border-amber-300 bg-amber-50 text-amber-900'
                : 'border-stone-200 bg-stone-50 text-stone-600 hover:bg-stone-100'
            }`}
          >
            <Maximize2 className="h-3.5 w-3.5" />
            <span className="hidden md:inline">整页</span>
          </button>

          <div
            className="flex items-center rounded-lg border border-stone-200 bg-stone-100 p-0.5 text-[11px]"
            role="group"
            aria-label="PDF 选词模式"
          >
            <button
              type="button"
              onClick={() => {
                setInteractionMode('select');
                setLockedHighlight(null);
              }}
              title="自由划选模式：防飞选锚定，同时支持双击完整选词、按住 Ctrl/⌘ 点击选整句"
              className={`flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition ${
                interactionMode === 'select'
                  ? 'bg-white text-stone-900 shadow-xs'
                  : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              <TextSelect className="h-3 w-3" />
              <span className="hidden sm:inline">划选</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setInteractionMode('sentence');
                setFloatingBar(null);
                window.getSelection()?.removeAllRanges();
              }}
              title="点句精读模式：鼠标悬停预览整句，单击直接精准选中完整英文句（双栏绝不串行）"
              className={`flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition ${
                interactionMode === 'sentence'
                  ? 'bg-sky-600 text-white shadow-xs'
                  : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              <MousePointerClick className="h-3 w-3" />
              <span className="hidden sm:inline">点句</span>
            </button>
          </div>

          <button
            type="button"
            disabled={loading || !pdfDoc}
            onClick={() => {
              setFloatingBar(null);
              setOcrSelecting((v) => !v);
            }}
            title="框选 PDF 任意区域进行离线极速提字、AI 表格、AI 日志或 AI 图解识别"
            className={`flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-45 ${
              ocrSelecting
                ? 'border-amber-500 bg-amber-500 text-white'
                : 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
            }`}
          >
            <ScanText className="h-3.5 w-3.5" />
            <span>{ocrSelecting ? '取消框选' : '识图'}</span>
          </button>
        </div>
      </div>

      {/* 扫描件或编码乱码页自动兜底提示条 */}
      {!loading &&
        !errorMsg &&
        (pageQualityMap[currentPage] === 'empty' || pageQualityMap[currentPage] === 'garbled') &&
        !dismissedQualityPages.has(currentPage) && (
          <div className="z-10 flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-950">
            <div className="flex items-center gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
              <span>
                第 {currentPage} 页
                {pageQualityMap[currentPage] === 'empty'
                  ? '未检测到可选文本层（可能是扫描件或纯图页）'
                  : '文本层编码异常（可能存在乱码或缺失字形映射）'}
                ，推荐使用框选识图精准提取。
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setFloatingBar(null);
                  setOcrSelecting(true);
                }}
                className="rounded-md bg-amber-600 px-2.5 py-0.5 font-medium text-white hover:bg-amber-700"
              >
                框选识图 OCR
              </button>
              <button
                type="button"
                onClick={() =>
                  setDismissedQualityPages((prev) => new Set(prev).add(currentPage))
                }
                title="忽略本页提示"
                className="rounded p-0.5 text-amber-700 hover:bg-amber-200/60"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

      {/* PDF 主体视口（含目录侧栏与框选识图浮层） */}
      <div ref={viewportRef} className="relative flex min-h-0 flex-1 overflow-hidden">
        {showOutline && outline.length > 0 && (
          <aside className="thin-scroll z-10 flex w-60 shrink-0 flex-col border-r border-stone-200 bg-white/95">
            <div className="flex items-center justify-between border-b border-stone-100 px-3 py-2 text-xs font-semibold text-stone-800">
              <span>文档目录</span>
              <button
                type="button"
                onClick={() => setShowOutline(false)}
                className="rounded p-0.5 text-stone-400 hover:bg-stone-100 hover:text-stone-700"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="thin-scroll flex-1 overflow-y-auto p-2">
              <OutlineList
                nodes={outline}
                depth={0}
                onJump={(page, destTop) =>
                  jumpToPage(page, 'smooth', { destTop, recordHistory: true })
                }
              />
            </div>
          </aside>
        )}

        <div
          ref={scrollRef}
          onMouseDown={(e) => {
            if (interactionMode !== 'sentence' && (e.target as HTMLElement | null)?.closest('.pdf-link-hotspot')) {
              return;
            }
            dragStartedInScrollRef.current = true;
            pointerDownPosRef.current = { x: e.clientX, y: e.clientY, detail: e.detail };
          }}
          onMouseUp={(e) => {
            handlePointerRelease(e.clientX, e.clientY, e.detail, e.metaKey || e.ctrlKey);
          }}
          onScroll={handleScroll}
          className="thin-scroll relative flex-1 overflow-auto px-4 py-5"
        >
          {floatingBar && (
            <div
              style={{ top: floatingBar.top, left: floatingBar.left }}
              onMouseDown={(e) => e.preventDefault()}
              className="absolute z-30 flex items-center gap-1 rounded-xl border border-stone-700 bg-stone-900 px-2 py-1 text-xs text-white shadow-lg"
            >
              <button
                type="button"
                onClick={() => onSpeakSelection(floatingBar.text)}
                className="flex items-center gap-1 rounded-lg px-2 py-1 hover:bg-stone-800"
              >
                <Volume2 className="h-3.5 w-3.5 text-amber-400" />
                朗读选中
              </button>
              <span className="h-3.5 w-px bg-stone-700" />
              <button
                type="button"
                onClick={onDeepAnalyzeSelection}
                className="flex items-center gap-1 rounded-lg px-2 py-1 hover:bg-stone-800"
              >
                <Sparkles className="h-3.5 w-3.5 text-sky-400" />
                AI 精析选中
              </button>
              {onQuoteSelection && (
                <>
                  <span className="h-3.5 w-px bg-stone-700" />
                  <button
                    type="button"
                    onClick={() => {
                      onQuoteSelection(floatingBar.text, `第 ${floatingBar.page} 页`);
                      setFloatingBar(null);
                    }}
                    className="flex items-center gap-1 rounded-lg px-2 py-1 hover:bg-stone-800"
                  >
                    <NotebookPen className="h-3.5 w-3.5 text-emerald-400" />
                    摘录笔记
                  </button>
                </>
              )}
            </div>
          )}

          {loading && (
            <div className="flex h-full min-h-[260px] flex-col items-center justify-center gap-2 text-xs text-stone-600">
              <Loader2 className="h-6 w-6 animate-spin text-amber-600" />
              <span>正在加载原版 PDF 文档...</span>
            </div>
          )}

          {!loading && errorMsg && (
            <div className="mx-auto mt-12 max-w-md rounded-2xl border border-rose-200 bg-rose-50 p-6 text-center text-xs leading-relaxed text-rose-700">
              <p className="font-semibold">原版 PDF 加载失败</p>
              <p className="mt-1">{errorMsg}</p>
            </div>
          )}

          {!loading && !errorMsg && pdfDoc && (
            <div className="mx-auto flex flex-col items-center gap-4 pb-16">
              {pageNumbers.map((pageNum) => {
                const metrics = pageMetricsMap[pageNum] ?? baseMetrics;
                return (
                  <PdfPageCanvas
                    key={pageNum}
                    pdfDoc={pdfDoc}
                    pageNumber={pageNum}
                    scale={effectiveScale}
                    width={metrics.width * effectiveScale}
                    height={metrics.height * effectiveScale}
                    shouldRender={renderedPages.has(pageNum)}
                    highlightedWord={highlightedWord}
                    interactionMode={interactionMode}
                    lockedHighlight={lockedHighlight}
                    registerPageEl={registerPageEl}
                    registerCanvasEl={registerCanvasEl}
                    onGeometryReady={handleGeometryReady}
                    onSelectSentence={handleSelectGeoSentence}
                    onSelectWord={handleSelectGeoWord}
                    onActivateLink={handleActivatePdfLink}
                  />
                );
              })}
            </div>
          )}
        </div>

        {/* 复用原网页框选区域识图浮层，直接对 PDF 高清 Canvas 裁图 OCR */}
        <WebRegionOcrOverlay
          selecting={ocrSelecting}
          snapshot={ocrSnapshot}
          activeMode={ocrActiveMode}
          result={ocrResult}
          loading={ocrLoading}
          error={ocrError}
          onCancelSelect={() => setOcrSelecting(false)}
          onCompleteSelect={handleCompleteOcrSelect}
          onStartReselect={() => setOcrSelecting(true)}
          onCloseResult={() => {
            setOcrSnapshot(null);
            setOcrResult(null);
            setOcrError(null);
          }}
          onChangeMode={(mode) => {
            setOcrActiveMode(mode);
            if (ocrSnapshot) {
              void executeRegionOcr(ocrSnapshot, mode, false);
            }
          }}
          onRefreshMode={() => {
            if (ocrSnapshot) {
              void executeRegionOcr(ocrSnapshot, ocrActiveMode, true);
            }
          }}
          onSendToWorkbench={(text) => {
            const cleaned = normalizePdfSelectionText(text);
            if (!cleaned) return;
            const sents = splitSelectionIntoSentences(cleaned, `pdf-ocr-p${ocrPageNumber}`);
            onTextSelection({
              text: cleaned,
              sentences: sents,
              rect: { top: 24, left: 24 },
            });
          }}
          onInsertToNote={(markdown, modeLabel) => {
            if (!onInsertOcrToNote) return;
            const formatted = ocrResult
              ? formatPdfOcrMarkdown(ocrResult, ocrActiveMode, ocrPageNumber, documentTitle)
              : `> 📷 **《${documentTitle}》 PDF 第 ${ocrPageNumber} 页 · ${modeLabel}**\n\n${markdown}`;
            onInsertOcrToNote(formatted, modeLabel, ocrPageNumber);
          }}
          onOpenSettings={() => onOpenSettings?.()}
        />
      </div>
    </div>
  );
}
