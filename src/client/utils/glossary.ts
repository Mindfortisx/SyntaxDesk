import type { TermGlossaryItem, VocabItem } from '../../shared/types.js';

/** 将新增或更新的术语库词条就地合并回前端词汇列表状态。 */
export function applyGlossaryTermToWords(
  prev: VocabItem[],
  target: VocabItem,
  term: TermGlossaryItem
): VocabItem[] {
  const targetKey = target.word.toLowerCase();
  return prev.map((w) => {
    const match =
      (w.word.toLowerCase() === targetKey && w.lemma === target.lemma) ||
      w.lemma === term.lemma ||
      w.lemma === term.termKey;
    if (!match) return w;
    return {
      ...w,
      pos: term.pos || w.pos,
      fullName: term.fullName || undefined,
      domain: term.domain || undefined,
      contextMeaning: term.meaning,
      difficultyLabel: term.domain ? `术语 · ${term.domain}` : '学科术语',
      source: 'glossary',
    };
  });
}

/** 提取当前选中/聚焦文本中命中的专业术语或 AI 语境释义，用于在免 AI 翻译卡片旁提示防误读。 */
export function extractGlossaryHintsForText(
  words: VocabItem[],
  text: string | null | undefined
): Array<{ term: string; fullName?: string; meaning: string }> {
  const cleaned = text?.trim();
  if (!cleaned || words.length === 0) return [];

  const hints: Array<{ term: string; fullName?: string; meaning: string }> = [];
  const seen = new Set<string>();

  for (const w of words) {
    if (!w.contextMeaning) continue;
    if (w.source !== 'glossary' && w.source !== 'ai' && w.source !== 'merged') continue;
    const key = (w.lemma || w.word).toLowerCase();
    if (seen.has(key)) continue;

    const escaped = w.word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\b${escaped}\\b`, 'i').test(cleaned)) {
      seen.add(key);
      hints.push({
        term: w.word,
        fullName: w.fullName,
        meaning: w.contextMeaning,
      });
      if (hints.length >= 4) break;
    }
  }
  return hints;
}
