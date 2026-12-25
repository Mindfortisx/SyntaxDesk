import { splitSelectionIntoSentences } from './textSelection.js';

export interface PdfVisualRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PdfWordBox {
  word: string;
  normalized: string;
  rect: PdfVisualRect;
  sentenceIndex: number;
}

export interface PdfVisualSentence {
  id: string;
  pageNumber: number;
  text: string;
  rects: PdfVisualRect[];
}

export type PdfTextQuality = 'ok' | 'empty' | 'garbled';

export interface PdfPageGeometryIndex {
  pageNumber: number;
  sentences: PdfVisualSentence[];
  words: PdfWordBox[];
  quality: PdfTextQuality;
  isTwoColumn: boolean;
}

export interface RawPdfTextItem {
  str: string;
  width: number;
  height: number;
  transform: number[];
  hasEOL?: boolean;
}

interface PositionedTextRun {
  str: string;
  rect: PdfVisualRect;
  centerY: number;
}

interface VisualLine {
  top: number;
  bottom: number;
  centerY: number;
  height: number;
  runs: PositionedTextRun[];
}

interface CharPiece {
  start: number;
  end: number;
  pieceText: string;
  rect: PdfVisualRect;
  lineIndex: number;
}

export interface WordRunInput {
  text: string;
  gapBefore: number;
  fontHeight: number;
}

export interface ExpandedWordSegment {
  runIndex: number;
  start: number;
  end: number;
}

export interface ExpandedWordResult {
  word: string;
  segments: ExpandedWordSegment[];
}

const WORD_CHAR_RE = /[A-Za-z0-9'’-]/;
const WORD_EDGE_ALNUM_RE = /[A-Za-z0-9]/;
const NARROW_CHARS = new Set([...'ilIjtf r1.,:;!\'|'.replace(' ', '')]);
const WIDE_CHARS = new Set([...'wmWMGOQD']);

/** 估算比例字体单个字符的相对视觉字宽权重（用于几何回退路径子串切分）。 */
export function estimateCharWidthWeight(ch: string): number {
  if (!ch) return 0;
  if (ch === ' ' || ch === '\u00a0') return 0.45;
  if (NARROW_CHARS.has(ch)) return 0.42;
  if (WIDE_CHARS.has(ch)) return 1.42;
  const code = ch.charCodeAt(0);
  if (code >= 65 && code <= 90) return 1.18;
  if (code > 0x2e80) return 1.8;
  return 0.92;
}

/** 按比例字宽权重计算字符串内 [start, end) 子串的起止宽度占比。 */
export function computeWeightedSliceFractions(
  text: string,
  start: number,
  end: number
): { startFrac: number; endFrac: number } {
  if (!text.length) return { startFrac: 0, endFrac: 1 };
  const clampedStart = Math.max(0, Math.min(text.length, start));
  const clampedEnd = Math.max(clampedStart, Math.min(text.length, end));
  let total = 0;
  let beforeStart = 0;
  let beforeEnd = 0;
  for (let i = 0; i < text.length; i += 1) {
    const w = estimateCharWidthWeight(text[i]);
    total += w;
    if (i < clampedStart) beforeStart += w;
    if (i < clampedEnd) beforeEnd += w;
  }
  if (total <= 0) return { startFrac: 0, endFrac: 1 };
  return { startFrac: beforeStart / total, endFrac: beforeEnd / total };
}

/** 在同一视觉行的紧贴文字片段间扩展出完整英文词边界及各片段字符范围。 */
export function expandWordBoundsInRuns(
  runs: WordRunInput[],
  hitRunIndex: number,
  hitOffset: number
): ExpandedWordResult | null {
  if (hitRunIndex < 0 || hitRunIndex >= runs.length) return null;

  const hitRun = runs[hitRunIndex];
  const baseFontH = Math.max(8, hitRun.fontHeight || 12);

  // 向左、向右扩展所有水平紧贴相连的相邻片段（兼容 kerning / 连字拆分）
  let firstRun = hitRunIndex;
  while (firstRun > 0) {
    const maxGap = Math.max(3, Math.max(baseFontH, runs[firstRun].fontHeight || 12) * 0.25);
    if (runs[firstRun].gapBefore > maxGap) break;
    firstRun -= 1;
  }

  let lastRun = hitRunIndex;
  while (lastRun < runs.length - 1) {
    const nextRun = runs[lastRun + 1];
    const maxGap = Math.max(3, Math.max(baseFontH, nextRun.fontHeight || 12) * 0.25);
    if (nextRun.gapBefore > maxGap) break;
    lastRun += 1;
  }

  let combined = '';
  const mapping: Array<{ runIndex: number; gStart: number; gEnd: number }> = [];
  let hitGlobal = 0;

  for (let i = firstRun; i <= lastRun; i += 1) {
    const gStart = combined.length;
    const txt = runs[i].text;
    combined += txt;
    const gEnd = combined.length;
    mapping.push({ runIndex: i, gStart, gEnd });
    if (i === hitRunIndex) {
      hitGlobal = gStart + Math.max(0, Math.min(txt.length, hitOffset));
    }
  }

  if (!combined) return null;

  // 若点击恰好落在词边缘空白或标点上，允许吸附左右 1 字符内的词字符
  let anchor = -1;
  const candidates = [hitGlobal, hitGlobal - 1, hitGlobal + 1];
  for (const idx of candidates) {
    if (idx >= 0 && idx < combined.length && WORD_CHAR_RE.test(combined[idx])) {
      anchor = idx;
      break;
    }
  }
  if (anchor < 0) return null;

  let wStart = anchor;
  while (wStart > 0 && WORD_CHAR_RE.test(combined[wStart - 1])) {
    wStart -= 1;
  }
  let wEnd = anchor + 1;
  while (wEnd < combined.length && WORD_CHAR_RE.test(combined[wEnd])) {
    wEnd += 1;
  }

  // 剥离首尾孤立的撇号或连字符，保留词内的 Amazon's / hands-on
  while (wStart < wEnd && !WORD_EDGE_ALNUM_RE.test(combined[wStart])) {
    wStart += 1;
  }
  while (wEnd > wStart && !WORD_EDGE_ALNUM_RE.test(combined[wEnd - 1])) {
    wEnd -= 1;
  }

  const word = combined.slice(wStart, wEnd);
  if (!word || !/[A-Za-z]/.test(word)) return null;

  const segments: ExpandedWordSegment[] = [];
  for (const item of mapping) {
    if (item.gEnd <= wStart || item.gStart >= wEnd) continue;
    const segStart = Math.max(0, wStart - item.gStart);
    const segEnd = Math.min(item.gEnd - item.gStart, wEnd - item.gStart);
    if (segEnd > segStart) {
      segments.push({ runIndex: item.runIndex, start: segStart, end: segEnd });
    }
  }

  if (segments.length === 0) return null;
  return { word, segments };
}

const activeTextLayers = new Map<HTMLElement, HTMLDivElement>();
let selectionAbortCtrl: AbortController | null = null;
let pointerDownActive = false;
let previousRange: Range | null = null;

/** 复位单个文本层的 endOfContent 锚点并退出 selecting 拖拽态。 */
function resetTextLayerEnd(endDiv: HTMLDivElement, textLayerEl: HTMLElement): void {
  if (endDiv.parentNode !== textLayerEl || textLayerEl.lastChild !== endDiv) {
    textLayerEl.append(endDiv);
  }
  endDiv.style.width = '';
  endDiv.style.height = '';
  endDiv.style.userSelect = '';
  textLayerEl.classList.remove('selecting');
}

/** 复位所有已注册的 PDF 文本层防飞选锚点。 */
function resetAllTextLayers(): void {
  previousRange = null;
  activeTextLayers.forEach((endDiv, layerEl) => {
    resetTextLayerEnd(endDiv, layerEl);
  });
}

/** 惰性启用全局 selectionchange 监听，复刻 PDF.js 官方防“整页飞选”锚定机制。 */
function ensureGlobalSelectionListener(): void {
  if (selectionAbortCtrl) return;
  const ctrl = new AbortController();
  selectionAbortCtrl = ctrl;
  const { signal } = ctrl;

  document.addEventListener(
    'pointerdown',
    () => {
      pointerDownActive = true;
    },
    { signal }
  );

  document.addEventListener(
    'pointerup',
    () => {
      pointerDownActive = false;
      resetAllTextLayers();
    },
    { signal }
  );

  window.addEventListener(
    'blur',
    () => {
      pointerDownActive = false;
      resetAllTextLayers();
    },
    { signal }
  );

  document.addEventListener(
    'keyup',
    () => {
      if (!pointerDownActive) {
        resetAllTextLayers();
      }
    },
    { signal }
  );

  document.addEventListener(
    'selectionchange',
    () => {
      const selection = document.getSelection();
      if (!selection || selection.rangeCount === 0) {
        resetAllTextLayers();
        return;
      }

      const activeSet = new Set<HTMLElement>();
      for (let i = 0; i < selection.rangeCount; i += 1) {
        const range = selection.getRangeAt(i);
        if (range.collapsed && !pointerDownActive) continue;
        for (const layerEl of activeTextLayers.keys()) {
          if (!activeSet.has(layerEl) && range.intersectsNode(layerEl)) {
            activeSet.add(layerEl);
          }
        }
      }

      activeTextLayers.forEach((endDiv, layerEl) => {
        if (activeSet.has(layerEl)) {
          layerEl.classList.add('selecting');
        } else {
          resetTextLayerEnd(endDiv, layerEl);
        }
      });

      const range = selection.getRangeAt(0);
      if (range.collapsed) return;

      const modifyStart =
        previousRange !== null &&
        (range.compareBoundaryPoints(Range.END_TO_END, previousRange) === 0 ||
          range.compareBoundaryPoints(Range.START_TO_END, previousRange) === 0);

      let anchor: Node | null = modifyStart ? range.startContainer : range.endContainer;
      if (anchor.nodeType === Node.TEXT_NODE) {
        anchor = anchor.parentNode;
      }
      if (!anchor || !(anchor instanceof Element)) {
        previousRange = range.cloneRange();
        return;
      }

      const parentLayer = anchor.closest<HTMLElement>('.pdf-text-layer');
      const endDiv = parentLayer ? activeTextLayers.get(parentLayer) : undefined;
      if (parentLayer && endDiv && anchor.parentElement && anchor !== parentLayer) {
        endDiv.style.width = parentLayer.style.width;
        endDiv.style.height = parentLayer.style.height;
        endDiv.style.userSelect = 'text';
        const refNode = modifyStart ? anchor : anchor.nextSibling;
        if (refNode !== endDiv) {
          anchor.parentElement.insertBefore(endDiv, refNode);
        }
      }
      previousRange = range.cloneRange();
    },
    { signal }
  );
}

/** 为指定 PDF TextLayer 挂载官方级防飞选 endOfContent 守护器并返回卸载函数。 */
export function registerPdfTextLayerSelection(textLayerEl: HTMLElement): () => void {
  const endDiv = document.createElement('div');
  endDiv.className = 'endOfContent';
  textLayerEl.append(endDiv);

  /** 按下鼠标时立即激活 selecting 态，让链接热区层临时让位。 */
  const onMouseDown = () => {
    textLayerEl.classList.add('selecting');
  };
  textLayerEl.addEventListener('mousedown', onMouseDown);
  activeTextLayers.set(textLayerEl, endDiv);
  ensureGlobalSelectionListener();

  return () => {
    textLayerEl.removeEventListener('mousedown', onMouseDown);
    endDiv.remove();
    activeTextLayers.delete(textLayerEl);
    if (activeTextLayers.size === 0 && selectionAbortCtrl) {
      selectionAbortCtrl.abort();
      selectionAbortCtrl = null;
      pointerDownActive = false;
      previousRange = null;
    }
  };
}

/** 诊断单页 PDF 文本层的可读质量（正常 / 空白扫描页 / 编码乱码页）。 */
export function analyzePdfPageTextQuality(items: RawPdfTextItem[]): PdfTextQuality {
  let readableCount = 0;
  let badCount = 0;
  let nonSpaceCount = 0;

  for (const item of items) {
    const str = item.str ?? '';
    for (let i = 0; i < str.length; i += 1) {
      const code = str.charCodeAt(i);
      if (code <= 32 || code === 0x00a0) continue;
      nonSpaceCount += 1;
      const isBad =
        code === 0xfffd ||
        (code >= 0xe000 && code <= 0xf8ff) ||
        (code >= 0x0000 && code <= 0x0008) ||
        code === 0x000b ||
        code === 0x000c ||
        (code >= 0x000e && code <= 0x001f);
      if (isBad) {
        badCount += 1;
      } else if (
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        (code >= 48 && code <= 57) ||
        (code >= 0x4e00 && code <= 0x9fff)
      ) {
        readableCount += 1;
      }
    }
  }

  if (readableCount < 8) return 'empty';
  if (badCount >= 12 || (nonSpaceCount > 0 && badCount / nonSpaceCount > 0.18)) {
    return 'garbled';
  }
  return 'ok';
}

/** 合并两个视觉矩形为最小外接矩形。 */
function unionRect(a: PdfVisualRect, b: PdfVisualRect): PdfVisualRect {
  const left = Math.min(a.left, b.left);
  const top = Math.min(a.top, b.top);
  const right = Math.max(a.left + a.width, b.left + b.width);
  const bottom = Math.max(a.top + a.height, b.top + b.height);
  return { left, top, width: right - left, height: bottom - top };
}

/** 将同一视觉区块内的文字碎片按垂直中心聚合成视觉行。 */
function clusterRunsIntoLines(runs: PositionedTextRun[]): VisualLine[] {
  if (runs.length === 0) return [];
  const sorted = [...runs].sort((a, b) => a.centerY - b.centerY || a.rect.left - b.rect.left);
  const lines: VisualLine[] = [];

  for (const run of sorted) {
    const last = lines[lines.length - 1];
    const minH = last ? Math.min(last.height, run.rect.height) : run.rect.height;
    const sameLine = last && Math.abs(last.centerY - run.centerY) <= Math.max(4, minH * 0.6);
    if (sameLine) {
      last.runs.push(run);
      const nextTop = Math.min(last.top, run.rect.top);
      const nextBottom = Math.max(last.bottom, run.rect.top + run.rect.height);
      last.top = nextTop;
      last.bottom = nextBottom;
      last.height = Math.max(last.height, run.rect.height);
      last.centerY = (nextTop + nextBottom) / 2;
    } else {
      lines.push({
        top: run.rect.top,
        bottom: run.rect.top + run.rect.height,
        centerY: run.centerY,
        height: run.rect.height,
        runs: [run],
      });
    }
  }

  for (const line of lines) {
    line.runs.sort((a, b) => a.rect.left - b.rect.left);
  }
  return lines;
}

/** 将 PDF 原始文本片段按双栏几何布局划分成有序阅读区（顶部全宽 / 左栏 / 右栏 / 底部全宽）。 */
function partitionIntoReadingZones(
  runs: PositionedTextRun[],
  pageWidth: number
): { isTwoColumn: boolean; zones: PositionedTextRun[][] } {
  if (runs.length < 12 || pageWidth <= 0) {
    return { isTwoColumn: false, zones: [runs] };
  }

  const midLeft = pageWidth * 0.42;
  const midRight = pageWidth * 0.58;
  const leftOnly = runs.filter((r) => r.rect.left + r.rect.width <= pageWidth * 0.52);
  const rightOnly = runs.filter((r) => r.rect.left >= pageWidth * 0.48);

  if (leftOnly.length < 5 || rightOnly.length < 5) {
    return { isTwoColumn: false, zones: [runs] };
  }

  // 估算双栏主体纵向区间（排除顶部的跨栏标题和底部的页脚）
  const leftSortedY = leftOnly.map((r) => r.centerY).sort((a, b) => a - b);
  const rightSortedY = rightOnly.map((r) => r.centerY).sort((a, b) => a - b);
  const colStart = Math.max(leftSortedY[0], rightSortedY[0]) - 18;
  const colEnd =
    Math.min(leftSortedY[leftSortedY.length - 1], rightSortedY[rightSortedY.length - 1]) + 18;

  if (colEnd <= colStart + 40) {
    return { isTwoColumn: false, zones: [runs] };
  }

  const spanningInBody = runs.filter(
    (r) =>
      r.centerY >= colStart &&
      r.centerY <= colEnd &&
      r.rect.left < midLeft &&
      r.rect.left + r.rect.width > midRight
  );
  const bodyRunsCount = runs.filter((r) => r.centerY >= colStart && r.centerY <= colEnd).length;
  if (bodyRunsCount === 0 || spanningInBody.length / bodyRunsCount >= 0.2) {
    return { isTwoColumn: false, zones: [runs] };
  }

  const headerRuns: PositionedTextRun[] = [];
  const leftColRuns: PositionedTextRun[] = [];
  const rightColRuns: PositionedTextRun[] = [];
  const footerRuns: PositionedTextRun[] = [];
  const centerX = pageWidth / 2;

  for (const r of runs) {
    if (r.centerY < colStart) {
      headerRuns.push(r);
    } else if (r.centerY > colEnd) {
      footerRuns.push(r);
    } else {
      const rMidX = r.rect.left + r.rect.width / 2;
      if (rMidX < centerX) leftColRuns.push(r);
      else rightColRuns.push(r);
    }
  }

  const zones = [headerRuns, leftColRuns, rightColRuns, footerRuns].filter((z) => z.length > 0);
  return { isTwoColumn: true, zones };
}

/** 计算单个字符区间在对应原始片段集合上的按行合并矩形列表（采用比例字宽加权）。 */
function computeLineMergedRects(
  pieces: CharPiece[],
  rangeStart: number,
  rangeEnd: number
): PdfVisualRect[] {
  const byLine = new Map<number, PdfVisualRect>();

  for (const piece of pieces) {
    if (piece.end <= rangeStart || piece.start >= rangeEnd) continue;
    const pieceLen = Math.max(1, piece.end - piece.start);
    const localStart = Math.max(0, rangeStart - piece.start);
    const localEnd = Math.min(pieceLen, rangeEnd - piece.start);
    const { startFrac, endFrac } = computeWeightedSliceFractions(
      piece.pieceText,
      localStart,
      localEnd
    );

    const subRect: PdfVisualRect = {
      left: piece.rect.left + piece.rect.width * startFrac,
      top: piece.rect.top,
      width: Math.max(2, piece.rect.width * (endFrac - startFrac)),
      height: piece.rect.height,
    };

    const existing = byLine.get(piece.lineIndex);
    if (existing) {
      byLine.set(piece.lineIndex, unionRect(existing, subRect));
    } else {
      byLine.set(piece.lineIndex, subRect);
    }
  }

  return Array.from(byLine.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, rect]) => rect);
}

/** 在给定字符区间内提取完整英文词框（自动合并被 PDF 拆碎的相邻字符片段）。 */
function extractWordBoxesInRange(
  zoneText: string,
  pieces: CharPiece[],
  rangeStart: number,
  rangeEnd: number,
  sentenceIndex: number
): PdfWordBox[] {
  const slice = zoneText.slice(rangeStart, rangeEnd);
  const wordRe = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;
  const words: PdfWordBox[] = [];
  let match: RegExpExecArray | null;

  while ((match = wordRe.exec(slice)) !== null) {
    const word = match[0];
    if (word.length < 1) continue;
    const wStart = rangeStart + match.index;
    const wEnd = wStart + word.length;
    const rects = computeLineMergedRects(pieces, wStart, wEnd);
    if (rects.length === 0) continue;
    let combined = rects[0];
    for (let i = 1; i < rects.length; i += 1) {
      combined = unionRect(combined, rects[i]);
    }
    words.push({
      word,
      normalized: word.toLowerCase(),
      rect: combined,
      sentenceIndex,
    });
  }

  return words;
}

/** 将单个阅读区内的视觉行拼接为无缝文本流（保留碎词合并与连字符跨行还原）。 */
function buildZoneTextAndPieces(
  lines: VisualLine[],
  lineIndexOffset: number
): { text: string; pieces: CharPiece[]; nextLineOffset: number } {
  let text = '';
  const pieces: CharPiece[] = [];
  let lineIdx = lineIndexOffset;

  for (let l = 0; l < lines.length; l += 1) {
    const line = lines[l];
    let lineText = '';
    const linePieces: CharPiece[] = [];

    for (let i = 0; i < line.runs.length; i += 1) {
      const run = line.runs[i];
      const rawStr = run.str;
      if (!rawStr) continue;

      if (i > 0 && lineText.length > 0) {
        const prev = line.runs[i - 1];
        const gap = run.rect.left - (prev.rect.left + prev.rect.width);
        const charW = Math.max(2, prev.rect.width / Math.max(1, prev.str.length));
        const needsSpace =
          gap > charW * 0.28 && !/\s$/.test(lineText) && !/^\s/.test(rawStr);
        if (needsSpace) {
          lineText += ' ';
        }
      }

      const start = lineText.length;
      lineText += rawStr;
      linePieces.push({
        start,
        end: lineText.length,
        pieceText: rawStr,
        rect: run.rect,
        lineIndex: lineIdx,
      });
    }

    const trimmedLeft = lineText.length - lineText.trimStart().length;
    const trimmedLine = lineText.trim();
    if (!trimmedLine) {
      lineIdx += 1;
      continue;
    }

    const isHyphenJoin =
      text.length > 0 &&
      /[A-Za-z]-$/.test(text) &&
      /^[a-z]/.test(trimmedLine);

    if (isHyphenJoin) {
      text = text.slice(0, -1);
    } else if (text.length > 0 && !/\s$/.test(text)) {
      text += ' ';
    }

    const baseOffset = text.length;
    text += trimmedLine;

    for (const lp of linePieces) {
      const shiftedStart = Math.max(0, lp.start - trimmedLeft);
      const shiftedEnd = Math.min(trimmedLine.length, lp.end - trimmedLeft);
      if (shiftedEnd <= shiftedStart) continue;
      pieces.push({
        start: baseOffset + shiftedStart,
        end: baseOffset + shiftedEnd,
        pieceText: trimmedLine.slice(shiftedStart, shiftedEnd),
        rect: lp.rect,
        lineIndex: lp.lineIndex,
      });
    }

    lineIdx += 1;
  }

  return { text, pieces, nextLineOffset: lineIdx };
}

/** 按空白无关方式在全文中顺序查找子句的精确起止下标，兼容连字符或空格差异。 */
function findSentenceSpanInZone(
  zoneText: string,
  sentenceText: string,
  searchFrom: number
): { start: number; end: number } | null {
  const directIdx = zoneText.indexOf(sentenceText, searchFrom);
  if (directIdx >= 0) {
    return { start: directIdx, end: directIdx + sentenceText.length };
  }

  const compactSentence = sentenceText.replace(/\s+/g, '');
  if (!compactSentence) return null;

  let cursor = searchFrom;
  while (cursor < zoneText.length) {
    while (cursor < zoneText.length && /\s/.test(zoneText[cursor])) cursor += 1;
    let zPos = cursor;
    let sPos = 0;
    while (zPos < zoneText.length && sPos < compactSentence.length) {
      if (/\s/.test(zoneText[zPos])) {
        zPos += 1;
        continue;
      }
      if (zoneText[zPos] !== compactSentence[sPos]) break;
      zPos += 1;
      sPos += 1;
    }
    if (sPos === compactSentence.length) {
      return { start: cursor, end: zPos };
    }
    cursor += 1;
  }

  return null;
}

const LIST_ITEM_START_RE = /^(?:[•▪◦‣–—*]|\-\s|\d+[.)]\s|[A-Za-z][.)]\s)/;

/** 提取视觉行拼接后的纯文本前缀，用于识别列表项起始标记。 */
function getVisualLineLeadingText(line: VisualLine): string {
  return line.runs
    .slice(0, 3)
    .map((r) => r.str)
    .join('')
    .trimStart();
}

/** 按垂直段距突变、字号变化与列表项标记将视觉行切分为独立段落块（隔离页眉/标题/要点）。 */
function splitLinesIntoParagraphs(lines: VisualLine[]): VisualLine[][] {
  if (lines.length <= 1) return lines.length === 1 ? [lines] : [];
  const paragraphs: VisualLine[][] = [[lines[0]]];

  for (let i = 1; i < lines.length; i += 1) {
    const prev = lines[i - 1];
    const curr = lines[i];
    const maxH = Math.max(prev.height, curr.height, 6);
    const verticalGap = curr.top - prev.bottom;
    const isGapBreak = verticalGap > maxH * 0.72;
    const isFontSizeBreak = Math.abs(curr.height - prev.height) > maxH * 0.25;
    const isListBreak = LIST_ITEM_START_RE.test(getVisualLineLeadingText(curr));

    if (isGapBreak || isFontSizeBreak || isListBreak) {
      paragraphs.push([curr]);
    } else {
      paragraphs[paragraphs.length - 1].push(curr);
    }
  }

  return paragraphs;
}

/** 构建单页 PDF 的双栏感知视觉句子与碎词合并几何索引。 */
export function buildPdfPageGeometryIndex(options: {
  pageNumber: number;
  items: RawPdfTextItem[];
  pageWidth: number;
  pageHeight: number;
  mapItemRect: (item: RawPdfTextItem) => PdfVisualRect | null;
}): PdfPageGeometryIndex {
  const { pageNumber, items, pageWidth, mapItemRect } = options;
  const quality = analyzePdfPageTextQuality(items);

  const runs: PositionedTextRun[] = [];
  for (const item of items) {
    if (!item.str || !item.str.trim()) continue;
    const rect = mapItemRect(item);
    if (!rect || rect.width <= 0.5 || rect.height <= 0.5) continue;
    runs.push({
      str: item.str,
      rect,
      centerY: rect.top + rect.height / 2,
    });
  }

  if (runs.length === 0) {
    return {
      pageNumber,
      sentences: [],
      words: [],
      quality,
      isTwoColumn: false,
    };
  }

  const { isTwoColumn, zones } = partitionIntoReadingZones(runs, pageWidth);
  const sentences: PdfVisualSentence[] = [];
  const words: PdfWordBox[] = [];
  let lineOffset = 0;

  for (const zoneRuns of zones) {
    const zoneLines = clusterRunsIntoLines(zoneRuns);
    const paragraphs = splitLinesIntoParagraphs(zoneLines);

    for (const paraLines of paragraphs) {
      const built = buildZoneTextAndPieces(paraLines, lineOffset);
      lineOffset = built.nextLineOffset;
      if (!built.text.trim()) continue;

      const splitItems = splitSelectionIntoSentences(
        built.text,
        `pdf-p${pageNumber}-g${sentences.length}`
      );
      let searchCursor = 0;

      for (const sItem of splitItems) {
        const span = findSentenceSpanInZone(built.text, sItem.text, searchCursor);
        if (!span) continue;
        searchCursor = span.end;

        const rects = computeLineMergedRects(built.pieces, span.start, span.end);
        if (rects.length === 0) continue;

        const sentenceIndex = sentences.length;
        sentences.push({
          id: `pdf-p${pageNumber}-sent-${sentenceIndex + 1}`,
          pageNumber,
          text: sItem.text,
          rects,
        });

        const sentenceWords = extractWordBoxesInRange(
          built.text,
          built.pieces,
          span.start,
          span.end,
          sentenceIndex
        );
        words.push(...sentenceWords);
      }
    }
  }

  return {
    pageNumber,
    sentences,
    words,
    quality,
    isTwoColumn,
  };
}

/** 将浏览器选区 getClientRects() 转为页面局部坐标并按行合并为整洁高亮条。 */
export function mergeClientRectsToPageLocal(
  clientRects: ArrayLike<Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>>,
  pageRect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>
): PdfVisualRect[] {
  const localRects: PdfVisualRect[] = [];
  for (let i = 0; i < clientRects.length; i += 1) {
    const r = clientRects[i];
    if (!r || r.width < 1 || r.height < 1) continue;
    const rawLeft = r.left - pageRect.left;
    const rawTop = r.top - pageRect.top;
    const rawRight = rawLeft + r.width;
    const rawBottom = rawTop + r.height;
    const left = Math.max(0, rawLeft);
    const top = Math.max(0, rawTop);
    const right = Math.min(pageRect.width, rawRight);
    const bottom = Math.min(pageRect.height, rawBottom);
    if (right - left < 1 || bottom - top < 1) continue;
    localRects.push({ left, top, width: right - left, height: bottom - top });
  }

  if (localRects.length === 0) return [];
  localRects.sort((a, b) => a.top - b.top || a.left - b.left);

  const merged: PdfVisualRect[] = [];
  for (const r of localRects) {
    const centerY = r.top + r.height / 2;
    let matched = false;
    for (let i = merged.length - 1; i >= 0; i -= 1) {
      const m = merged[i];
      const mCenterY = m.top + m.height / 2;
      const minH = Math.min(m.height, r.height);
      const horizGap = Math.max(0, Math.max(r.left - (m.left + m.width), m.left - (r.left + r.width)));
      if (Math.abs(centerY - mCenterY) <= Math.max(4, minH * 0.6) && horizGap <= 28) {
        merged[i] = unionRect(m, r);
        matched = true;
        break;
      }
    }
    if (!matched) {
      merged.push(r);
    }
  }

  return merged;
}

/** 判断点击坐标是否落在指定矩形（含容差边距）内部。 */
function isPointInRect(rect: PdfVisualRect, x: number, y: number, tol: number): boolean {
  return (
    x >= rect.left - tol &&
    x <= rect.left + rect.width + tol &&
    y >= rect.top - tol &&
    y <= rect.top + rect.height + tol
  );
}

/** 按页面局部像素坐标查找命中的完整英文单词框（优先精确命中再放宽容差）。 */
export function findPdfWordAtPoint(
  index: PdfPageGeometryIndex | null | undefined,
  x: number,
  y: number,
  tolerance = 3.5
): PdfWordBox | null {
  if (!index || index.words.length === 0) return null;
  const exact = index.words.find((w) => isPointInRect(w.rect, x, y, 0));
  if (exact) return exact;
  return index.words.find((w) => isPointInRect(w.rect, x, y, tolerance)) ?? null;
}

interface DomTextNodeEntry {
  node: Text;
  text: string;
  rect: DOMRect;
  centerY: number;
}

/** 收集 PDF TextLayer 中全部有效的非空 Text 节点及其真实屏幕矩形（跳过 endOfContent）。 */
function collectTextLayerEntries(textLayerEl: HTMLElement): DomTextNodeEntry[] {
  const walker = document.createTreeWalker(textLayerEl, NodeFilter.SHOW_TEXT);
  const entries: DomTextNodeEntry[] = [];
  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    const text = textNode.nodeValue ?? '';
    const parent = textNode.parentElement;
    if (text.length > 0 && parent && !parent.classList.contains('endOfContent')) {
      const range = document.createRange();
      range.selectNodeContents(textNode);
      const rect = range.getBoundingClientRect();
      if (rect.width >= 0.5 && rect.height >= 0.5) {
        entries.push({
          node: textNode,
          text,
          rect,
          centerY: rect.top + rect.height / 2,
        });
      }
    }
    current = walker.nextNode();
  }
  return entries;
}

/** 使用浏览器 caret API 获取点击坐标命中的 Text 节点及字符偏移（不支持时回退 Range 测量）。 */
function getCaretOffsetInLine(
  lineEntries: DomTextNodeEntry[],
  clientX: number,
  clientY: number
): { runIndex: number; offset: number } | null {
  const docWithCaret = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };

  let caretNode: Node | null = null;
  let caretOffset = 0;

  if (typeof docWithCaret.caretPositionFromPoint === 'function') {
    const pos = docWithCaret.caretPositionFromPoint(clientX, clientY);
    if (pos) {
      caretNode = pos.offsetNode;
      caretOffset = pos.offset;
    }
  } else if (typeof docWithCaret.caretRangeFromPoint === 'function') {
    const r = docWithCaret.caretRangeFromPoint(clientX, clientY);
    if (r) {
      caretNode = r.startContainer;
      caretOffset = r.startOffset;
    }
  }

  if (caretNode && caretNode.nodeType === Node.TEXT_NODE) {
    const hitIdx = lineEntries.findIndex((e) => e.node === caretNode);
    if (hitIdx >= 0) {
      return { runIndex: hitIdx, offset: caretOffset };
    }
  }

  // 回退：在水平覆盖 clientX 的节点内逐字符测量真实 Range 矩形寻找最近字符
  let bestRunIdx = -1;
  let bestDist = Infinity;
  for (let i = 0; i < lineEntries.length; i += 1) {
    const r = lineEntries[i].rect;
    if (clientX >= r.left - 4 && clientX <= r.right + 4) {
      bestRunIdx = i;
      break;
    }
    const dist = clientX < r.left ? r.left - clientX : clientX - r.right;
    if (dist <= 6 && dist < bestDist) {
      bestDist = dist;
      bestRunIdx = i;
    }
  }
  if (bestRunIdx < 0) return null;

  const target = lineEntries[bestRunIdx];
  const range = document.createRange();
  let chosenOffset = 0;
  let minCharDist = Infinity;
  for (let c = 0; c < target.text.length; c += 1) {
    range.setStart(target.node, c);
    range.setEnd(target.node, c + 1);
    const cr = range.getBoundingClientRect();
    if (cr.width <= 0) continue;
    const cx = cr.left + cr.width / 2;
    const d = Math.abs(clientX - cx);
    if (clientX >= cr.left && clientX <= cr.right) {
      return { runIndex: bestRunIdx, offset: c };
    }
    if (d < minCharDist) {
      minCharDist = d;
      chosenOffset = c;
    }
  }
  return { runIndex: bestRunIdx, offset: chosenOffset };
}

/** 基于真实 DOM Range.getClientRects() 精准定位双击命中的英文单词与像素矩形（误差 < 1px）。 */
export function resolveDomWordAtPoint(
  textLayerEl: HTMLElement | null,
  pageRect: DOMRect,
  clientX: number,
  clientY: number
): { word: string; rects: PdfVisualRect[] } | null {
  if (!textLayerEl) return null;
  const allEntries = collectTextLayerEntries(textLayerEl);
  const lineEntries = allEntries
    .filter((e) => clientY >= e.rect.top - 5 && clientY <= e.rect.bottom + 5)
    .sort((a, b) => a.rect.left - b.rect.left);
  if (lineEntries.length === 0) return null;

  const caret = getCaretOffsetInLine(lineEntries, clientX, clientY);
  if (!caret) return null;

  const runs: WordRunInput[] = lineEntries.map((entry, idx) => ({
    text: entry.text,
    gapBefore: idx === 0 ? 0 : Math.max(0, entry.rect.left - lineEntries[idx - 1].rect.right),
    fontHeight: entry.rect.height,
  }));

  const expanded = expandWordBoundsInRuns(runs, caret.runIndex, caret.offset);
  if (!expanded) return null;

  const clientRects: DOMRect[] = [];
  for (const seg of expanded.segments) {
    const entry = lineEntries[seg.runIndex];
    const range = document.createRange();
    range.setStart(entry.node, seg.start);
    range.setEnd(entry.node, seg.end);
    const list = range.getClientRects();
    for (let i = 0; i < list.length; i += 1) {
      clientRects.push(list[i]);
    }
  }

  const rects = mergeClientRectsToPageLocal(clientRects, pageRect);
  if (rects.length === 0) return null;
  return { word: expanded.word, rects };
}

/** 在 PDF TextLayer 真实 DOM 中精准定位指定目标单词的全部像素高亮框（供左栏点词使用）。 */
export function findDomWordRectsInTextLayer(
  textLayerEl: HTMLElement | null,
  pageRect: DOMRect,
  targetWord: string
): PdfVisualRect[] {
  const cleanTarget = targetWord.trim();
  if (!textLayerEl || cleanTarget.length < 2) return [];

  const entries = collectTextLayerEntries(textLayerEl).sort(
    (a, b) => a.centerY - b.centerY || a.rect.left - b.rect.left
  );
  if (entries.length === 0) return [];

  // 按视觉行聚合并将紧贴片段拼接以匹配跨碎片单词
  const lines: DomTextNodeEntry[][] = [];
  for (const entry of entries) {
    const last = lines[lines.length - 1];
    const lastAvgY = last ? last[0].centerY : 0;
    const minH = last ? Math.min(last[0].rect.height, entry.rect.height) : entry.rect.height;
    if (last && Math.abs(entry.centerY - lastAvgY) <= Math.max(4, minH * 0.6)) {
      last.push(entry);
    } else {
      lines.push([entry]);
    }
  }

  const escaped = cleanTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wordRe = new RegExp(`(?<![A-Za-z0-9'’-])${escaped}(?![A-Za-z0-9'’-])`, 'gi');
  const allRects: PdfVisualRect[] = [];

  for (const line of lines) {
    line.sort((a, b) => a.rect.left - b.rect.left);
    let text = '';
    const map: Array<{ entry: DomTextNodeEntry; gStart: number; gEnd: number }> = [];
    for (let i = 0; i < line.length; i += 1) {
      const entry = line[i];
      if (i > 0) {
        const prev = line[i - 1];
        const gap = entry.rect.left - prev.rect.right;
        const maxGap = Math.max(3, Math.max(prev.rect.height, entry.rect.height) * 0.25);
        if (gap > maxGap && !/\s$/.test(text) && !/^\s/.test(entry.text)) {
          text += ' ';
        }
      }
      const gStart = text.length;
      text += entry.text;
      map.push({ entry, gStart, gEnd: text.length });
    }

    wordRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = wordRe.exec(text)) !== null) {
      const mStart = m.index;
      const mEnd = mStart + m[0].length;
      const segRects: DOMRect[] = [];
      for (const item of map) {
        if (item.gEnd <= mStart || item.gStart >= mEnd) continue;
        const localStart = Math.max(0, mStart - item.gStart);
        const localEnd = Math.min(item.entry.text.length, mEnd - item.gStart);
        if (localEnd <= localStart) continue;
        const range = document.createRange();
        range.setStart(item.entry.node, localStart);
        range.setEnd(item.entry.node, localEnd);
        const list = range.getClientRects();
        for (let k = 0; k < list.length; k += 1) {
          segRects.push(list[k]);
        }
      }
      allRects.push(...mergeClientRectsToPageLocal(segRects, pageRect));
    }
  }

  return allRects;
}

/** 按页面局部像素坐标查找命中的完整英文视觉句（精确避免双栏串行）。 */
export function findPdfSentenceAtPoint(
  index: PdfPageGeometryIndex | null | undefined,
  x: number,
  y: number,
  tolerance = 4.5
): PdfVisualSentence | null {
  if (!index || index.sentences.length === 0) return null;
  for (const sent of index.sentences) {
    if (sent.rects.some((r) => isPointInRect(r, x, y, 0))) {
      return sent;
    }
  }
  for (const sent of index.sentences) {
    if (sent.rects.some((r) => isPointInRect(r, x, y, tolerance))) {
      return sent;
    }
  }
  return null;
}
