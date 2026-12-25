import type { SentenceItem } from '../../shared/types.js';

const ABBR_PLACEHOLDER = '\uE000';
const ABBR_PATTERNS = [
  /\b(e\.g|i\.e|vs|etc|Dr|Mr|Mrs|Ms|Prof|Sr|Jr|St|No|Fig|Eq|Vol|Inc|Ltd|Co|Corp|U\.S|U\.K|et al)\./g,
];

/** 规范化从 PDF 或富文本层划选的英文文本：合并行末连字符断词并折叠多余空白。 */
export function normalizePdfSelectionText(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/([A-Za-z])-\s*\n\s*([a-z])/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 在浏览器端按英文缩写与小数点保护规则将划选或页面文本切分为稳定 SentenceItem 列表。 */
export function splitSelectionIntoSentences(
  rawText: string,
  prefix = 'sel'
): SentenceItem[] {
  const cleaned = normalizePdfSelectionText(rawText);
  if (!cleaned) return [];

  let masked = cleaned;
  for (const regex of ABBR_PATTERNS) {
    masked = masked.replace(regex, (match) => match.slice(0, -1) + ABBR_PLACEHOLDER);
  }
  masked = masked.replace(/(\d)\.(\d)/g, `$1${ABBR_PLACEHOLDER}$2`);
  masked = masked.replace(/\.\.\./g, `${ABBR_PLACEHOLDER}${ABBR_PLACEHOLDER}${ABBR_PLACEHOLDER}`);

  let rawSegments: string[] = [];
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
    for (const part of segmenter.segment(masked)) {
      const restored = part.segment.replaceAll(ABBR_PLACEHOLDER, '.').trim();
      if (restored) rawSegments.push(restored);
    }
  } else {
    rawSegments = masked
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.replaceAll(ABBR_PLACEHOLDER, '.').trim())
      .filter(Boolean);
  }

  const merged: string[] = [];
  for (const seg of rawSegments) {
    if (merged.length > 0 && /^[\W_]{1,4}$/.test(seg)) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}${seg}`;
    } else {
      merged.push(seg);
    }
  }

  return merged.map((text, idx) => ({
    id: `${prefix}-s${idx + 1}`,
    blockId: prefix,
    text,
  }));
}
