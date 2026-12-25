import type { PDFDocumentProxy } from 'pdfjs-dist/types/src/display/api.js';

export interface PdfResolvedDestination {
  pageNumber: number;
  destTop: number | null;
}

export interface PdfLinkBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type PdfLinkActionType = 'NextPage' | 'PrevPage' | 'FirstPage' | 'LastPage' | 'GoBack';

const SAFE_EXTERNAL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:']);
const VALID_NAMED_ACTIONS = new Set<PdfLinkActionType>([
  'NextPage',
  'PrevPage',
  'FirstPage',
  'LastPage',
  'GoBack',
]);

/** 校验并清洗 PDF 外部链接，仅允许 https / http / mailto 安全协议。 */
export function extractSafePdfExternalUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const cleaned = rawUrl.replace(/[\u0000-\u001F\u007F]+/g, '').trim();
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (!SAFE_EXTERNAL_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/** 从 PDF 显式跳转目标数组中提取段内纵坐标（XYZ / FitH / FitBH / FitR）。 */
export function extractPdfDestTop(explicitDest: unknown[]): number | null {
  if (explicitDest.length < 3) return null;
  const modeObj = explicitDest[1] as { name?: string } | string | null | undefined;
  const mode = typeof modeObj === 'string' ? modeObj : modeObj?.name;
  let candidate: unknown = null;
  if (mode === 'XYZ') {
    candidate = explicitDest[3];
  } else if (mode === 'FitH' || mode === 'FitBH') {
    candidate = explicitDest[2];
  } else if (mode === 'FitR') {
    candidate = explicitDest[5];
  }
  return typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : null;
}

/** 将 PDF 链接注释的 quadPoints 或 rect 转换为视口像素热区矩形列表。 */
export function computePdfLinkBoxes(
  ann: { rect?: number[]; quadPoints?: ArrayLike<number> },
  convertPoint: (x: number, y: number) => number[]
): PdfLinkBox[] {
  const boxes: PdfLinkBox[] = [];
  const qp = ann.quadPoints;

  if (qp && qp.length >= 8 && qp.length % 8 === 0) {
    for (let i = 0; i < qp.length; i += 8) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let j = 0; j < 8; j += 2) {
        const pt = convertPoint(qp[i + j], qp[i + j + 1]);
        const vx = pt[0] ?? 0;
        const vy = pt[1] ?? 0;
        if (vx < minX) minX = vx;
        if (vy < minY) minY = vy;
        if (vx > maxX) maxX = vx;
        if (vy > maxY) maxY = vy;
      }
      const width = maxX - minX;
      const height = maxY - minY;
      if (width >= 2 && height >= 2) {
        boxes.push({ left: minX, top: minY, width, height });
      }
    }
    if (boxes.length > 0) return boxes;
  }

  const rect = ann.rect;
  if (Array.isArray(rect) && rect.length >= 4) {
    const p1 = convertPoint(rect[0], rect[1]);
    const p2 = convertPoint(rect[2], rect[3]);
    const left = Math.min(p1[0] ?? 0, p2[0] ?? 0);
    const top = Math.min(p1[1] ?? 0, p2[1] ?? 0);
    const width = Math.abs((p2[0] ?? 0) - (p1[0] ?? 0));
    const height = Math.abs((p2[1] ?? 0) - (p1[1] ?? 0));
    if (width >= 2 && height >= 2) {
      boxes.push({ left, top, width, height });
    }
  }

  return boxes;
}

/** 解析 PDF 命名目标或显式目标数组为 1-based 页码与段内纵坐标。 */
export async function resolvePdfDestination(
  pdfDoc: PDFDocumentProxy,
  dest: unknown
): Promise<PdfResolvedDestination | null> {
  if (!dest) return null;
  let explicitDest: unknown = dest;
  if (typeof explicitDest === 'string') {
    explicitDest = await pdfDoc.getDestination(explicitDest);
  }
  if (!Array.isArray(explicitDest) || explicitDest.length === 0) {
    return null;
  }

  let pageNumber: number | null = null;
  const pageRef = explicitDest[0];
  if (typeof pageRef === 'number' && Number.isFinite(pageRef)) {
    pageNumber = Math.floor(pageRef) + 1;
  } else if (pageRef && typeof pageRef === 'object') {
    try {
      const idx = await pdfDoc.getPageIndex(
        pageRef as Parameters<PDFDocumentProxy['getPageIndex']>[0]
      );
      pageNumber = idx + 1;
    } catch {
      pageNumber = null;
    }
  }

  if (!pageNumber || pageNumber < 1 || pageNumber > pdfDoc.numPages) {
    return null;
  }

  return {
    pageNumber,
    destTop: extractPdfDestTop(explicitDest),
  };
}

/** 规范识别 PDF 链接注释中的标准命名翻页/回退动作。 */
export function normalizePdfNamedAction(action: unknown): PdfLinkActionType | null {
  if (typeof action !== 'string') return null;
  const trimmed = action.trim() as PdfLinkActionType;
  return VALID_NAMED_ACTIONS.has(trimmed) ? trimmed : null;
}
