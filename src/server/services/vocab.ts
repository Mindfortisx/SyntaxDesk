import type { DatabaseSync } from 'node:sqlite';
import type { SentenceItem, VocabFilterLevel, VocabItem } from '../../shared/types.js';
import { getBookmarkedWordSet, getMasteredSet } from '../db.js';
import { seedCoreWordsIfEmpty } from './dictImport.js';

interface DictRow {
  word: string;
  phonetic: string;
  definition: string;
  translation: string;
  pos: string;
  collins: number;
  oxford: number;
  tag: string;
  bnc: number;
  frq: number;
  exchange: string;
}

const wordSegmenter = new Intl.Segmenter('en', { granularity: 'word' });

const FUNCTION_STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'nor', 'so', 'yet', 'for',
  'in', 'on', 'at', 'to', 'of', 'with', 'by', 'from', 'as', 'into',
  'over', 'under', 'after', 'before', 'between', 'among', 'through',
  'during', 'without', 'about', 'against', 'across', 'around', 'out',
  'up', 'down', 'off', 'near', 'per', 'via',
  'i', 'me', 'my', 'mine', 'we', 'us', 'our', 'ours',
  'you', 'your', 'yours', 'he', 'him', 'his', 'she', 'her', 'hers',
  'it', 'its', 'they', 'them', 'their', 'theirs',
  'this', 'that', 'these', 'those', 'who', 'whom', 'whose', 'which', 'what',
  'where', 'when', 'why', 'how', 'if', 'whether', 'while', 'although', 'though',
  'because', 'since', 'until', 'unless', 'than',
  'be', 'am', 'is', 'are', 'was', 'were', 'been', 'being',
  'have', 'has', 'had', 'having', 'do', 'does', 'did', 'doing', 'done',
  'will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must',
  'not', 'no', 'yes', 'very', 'more', 'most', 'much', 'many', 'some', 'any',
  'all', 'both', 'each', 'every', 'other', 'another', 'such', 'only', 'also',
  'just', 'now', 'then', 'here', 'there', 'too', 'even', 'still', 'already',
  'well', 'far', 'often', 'always', 'never', 'ever', 'however', 'therefore',
  'one', 'two', 'three', 'first', 'second', 'new', 'good', 'great', 'make',
  'take', 'get', 'give', 'go', 'come', 'see', 'know', 'think', 'say', 'use',
  'like', 'become', 'became', 'later', 'rather',
]);

const SKIP_MODAL_ADVERBS = new Set([
  'not', "n't", 'never', 'always', 'often', 'increasingly', 'gradually',
  'already', 'still', 'also', 'just', 'only', 'soon', 'later', 'initially',
  'completely', 'effectively', 'far', 'more', 'simultaneously', 'merely',
  'really', 'actually', 'usually', 'sometimes', 'recently', 'currently',
]);

const TAG_LABELS: Array<{ key: string; label: string }> = [
  { key: 'gre', label: 'GRE' },
  { key: 'toefl', label: '托福' },
  { key: 'ielts', label: '雅思' },
  { key: 'ky', label: '考研' },
  { key: 'cet6', label: '六级' },
  { key: 'cet4', label: '四级' },
  { key: 'gk', label: '高考' },
  { key: 'zk', label: '中考' },
];

/** 解析 ECDICT 的 exchange 词形变化字段（如原型 0:word、过去式 p 等）。 */
function parseExchange(exchange: string): {
  lemma?: string;
  lemmaForms?: string;
  forms: Record<string, string>;
} {
  const forms: Record<string, string> = {};
  let lemma: string | undefined;
  let lemmaForms: string | undefined;

  if (!exchange) return { forms };

  for (const part of exchange.split('/')) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!val) continue;
    if (key === '0') lemma = val.toLowerCase();
    else if (key === '1') lemmaForms = val;
    else forms[key] = val;
  }

  return { lemma, lemmaForms, forms };
}

/** 按考试标签与词频生成面向中文学习者的词汇难度标签（如 雅思/考研/四级）。 */
function formatDifficultyLabel(tags: string[], bnc: number, collins: number): string {
  for (const item of TAG_LABELS) {
    if (tags.includes(item.key)) return item.label;
  }
  if (collins >= 1 && collins <= 2) return '进阶';
  if (bnc > 8000) return '高阶';
  if (bnc > 0 && bnc <= 2000) return '高频';
  return '通用';
}

/** 根据用户设定的考级过滤档位判断词汇是否应当保留展示。 */
export function passesDifficultyFilter(
  lemma: string,
  tags: string[],
  bnc: number,
  frq: number,
  filterLevel: VocabFilterLevel
): boolean {
  if (filterLevel === 'all') return true;
  if (FUNCTION_STOP_WORDS.has(lemma)) return false;

  /** 判断词条是否包含指定考级标签。 */
  const has = (t: string) => tags.includes(t);
  const highestNonBasic =
    has('gk') || has('cet4') || has('cet6') || has('ky') || has('ielts') || has('toefl') || has('gre');
  const freqRank = Math.min(bnc > 0 ? bnc : 999999, frq > 0 ? frq : 999999);

  if (filterLevel === 'hide_basic') {
    if (has('zk') && !highestNonBasic && freqRank <= 1500) return false;
    return true;
  }

  if (filterLevel === 'hide_zk') {
    if (has('zk') && !highestNonBasic) return false;
    if (tags.length === 0 && freqRank <= 1200) return false;
    return true;
  }

  if (filterLevel === 'hide_gk') {
    const aboveGk = has('cet4') || has('cet6') || has('ky') || has('ielts') || has('toefl') || has('gre');
    if ((has('zk') || has('gk')) && !aboveGk) return false;
    if (tags.length === 0 && freqRank <= 2500) return false;
    return true;
  }

  if (filterLevel === 'hide_cet4') {
    const aboveCet4 = has('cet6') || has('ky') || has('ielts') || has('toefl') || has('gre');
    if ((has('zk') || has('gk') || has('cet4')) && !aboveCet4) return false;
    if (tags.length === 0 && freqRank <= 4500) return false;
    return true;
  }

  if (filterLevel === 'hide_cet6') {
    const aboveCet6 = has('ky') || has('ielts') || has('toefl') || has('gre');
    if ((has('zk') || has('gk') || has('cet4') || has('cet6')) && !aboveCet6) return false;
    if (tags.length === 0 && freqRank <= 7000) return false;
    return true;
  }

  return true;
}

/** 结合词性标签、释义前缀与词形变化判断词条是否包含动词用法。 */
function isVerbEntry(pos: string, translation: string, exchange: string): boolean {
  if (/(^|\/)(v|vt|vi):/i.test(pos)) return true;
  if (/(^|\n)\s*(v|vt|vi)\./i.test(translation)) return true;
  if (/(^|\/)[pdi3]:/.test(exchange)) return true;
  if (/1:[^/]*[pdi3]/.test(exchange)) return true;
  return false;
}

/** 将英文句子按词边界切分为小写单词序列，用于上下文窗口判别。 */
function tokenizeWordsLower(text: string): string[] {
  const tokens: string[] = [];
  for (const seg of wordSegmenter.segment(text)) {
    if (seg.isWordLike && /[a-zA-Z]/.test(seg.segment)) {
      tokens.push(seg.segment.toLowerCase());
    }
  }
  return tokens;
}

/** 基于词形与前文助动词/情态词窗口初判动词在当前句中的时态与语态。 */
export function inferVerbTenseInSentence(
  wordLower: string,
  lemma: string,
  sentenceText: string,
  wordEntryExchange: string,
  lemmaEntryExchange: string
): string | undefined {
  const { lemmaForms } = parseExchange(wordEntryExchange);
  const { forms: lemmaMap } = parseExchange(lemmaEntryExchange);

  const tokens = tokenizeWordsLower(sentenceText);
  const idx = tokens.indexOf(wordLower);
  const prevWindow: string[] = [];
  if (idx > 0) {
    for (let i = Math.max(0, idx - 4); i < idx; i += 1) {
      if (!SKIP_MODAL_ADVERBS.has(tokens[i])) {
        prevWindow.push(tokens[i]);
      }
    }
  }

  const prev1 = prevWindow[prevWindow.length - 1] ?? '';
  const prev2 = prevWindow[prevWindow.length - 2] ?? '';
  const tailPair = `${prev2} ${prev1}`.trim();

  const isPastParticiple =
    (lemmaForms?.includes('d') ?? false) || lemmaMap.d?.toLowerCase() === wordLower;
  const isPastSimple =
    (lemmaForms?.includes('p') ?? false) || lemmaMap.p?.toLowerCase() === wordLower;
  const isPresentParticiple =
    (lemmaForms?.includes('i') ?? false) || lemmaMap.i?.toLowerCase() === wordLower;
  const isThirdSingular =
    (lemmaForms?.includes('3') ?? false) || lemmaMap['3']?.toLowerCase() === wordLower;
  const isBase = wordLower === lemma;

  if (isPastParticiple) {
    if (tailPair === 'had been') return '过去完成时 · 被动语态';
    if (tailPair === 'has been' || tailPair === 'have been') return '现在完成时 · 被动语态';
    if (
      (prev1 === 'be' &&
        ['will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must'].includes(prev2))
    ) {
      return '将来 / 情态 · 被动语态';
    }
    if (prev1 === 'had') return '过去完成时';
    if (prev1 === 'has' || prev1 === 'have') return '现在完成时';
    if (prev1 === 'am' || prev1 === 'is' || prev1 === 'are') return '一般现在时 · 被动语态';
    if (prev1 === 'was' || prev1 === 'were') return '一般过去时 · 被动语态';
    if (prev1 === 'be' || prev1 === 'been' || prev1 === 'being') return '被动语态 / 过去分词';
    if (!isPastSimple) return '过去分词（完成/被动/定语）';
  }

  if (isPastSimple) {
    if (prev1 === 'did') return '一般过去时';
    return '一般过去时';
  }

  if (isPresentParticiple) {
    if (tailPair === 'has been' || tailPair === 'have been') return '现在完成进行时';
    if (tailPair === 'had been') return '过去完成进行时';
    if (prev1 === 'am' || prev1 === 'is' || prev1 === 'are') return '现在进行时';
    if (prev1 === 'was' || prev1 === 'were') return '过去进行时';
    return '现在分词 / 动名词';
  }

  if (isThirdSingular) {
    return '一般现在时（第三人称单数）';
  }

  if (isBase) {
    if (prev1 === 'will' || prev1 === 'shall') return '一般将来时';
    if (['would', 'could', 'should', 'can', 'may', 'might', 'must'].includes(prev1)) {
      return `情态动词（${prev1}）+ 原型`;
    }
    if (prev1 === 'to') return '不定式（to do）';
    return '动词原型 / 一般现在时';
  }

  return undefined;
}

/** 将动词的过去式、过去分词、现在分词与三单形式格式化为展示摘要。 */
function formatVerbForms(exchange: string): string | undefined {
  const { forms } = parseExchange(exchange);
  const parts: string[] = [];
  if (forms.p) parts.push(`过去式 ${forms.p}`);
  if (forms.d) parts.push(`过去分词 ${forms.d}`);
  if (forms.i) parts.push(`现在分词 ${forms.i}`);
  if (forms['3']) parts.push(`三单 ${forms['3']}`);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/** 对词典未收录的屈折词进行简单词尾还原候选猜测。 */
function guessFallbackCandidates(wordLower: string): string[] {
  const cands: string[] = [];
  if (wordLower.endsWith('ies') && wordLower.length > 4) cands.push(`${wordLower.slice(0, -3)}y`);
  if (wordLower.endsWith('es') && wordLower.length > 3) cands.push(wordLower.slice(0, -2));
  if (wordLower.endsWith('s') && wordLower.length > 3) cands.push(wordLower.slice(0, -1));
  if (wordLower.endsWith('ied') && wordLower.length > 4) cands.push(`${wordLower.slice(0, -3)}y`);
  if (wordLower.endsWith('ed') && wordLower.length > 4) {
    cands.push(wordLower.slice(0, -2), wordLower.slice(0, -1));
  }
  if (wordLower.endsWith('ing') && wordLower.length > 5) {
    const stem = wordLower.slice(0, -3);
    cands.push(stem, `${stem}e`);
    if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) {
      cands.push(stem.slice(0, -1));
    }
  }
  return cands;
}

/** 提取或规范化词汇的中文简明词性缩写（如 n. v. adj.）。 */
function formatPos(rawPos: string, translation: string): string {
  if (translation) {
    const posMatches = translation.match(/\b(n|v|vt|vi|a|adj|adv|prep|conj|pron|art|num)\./gi);
    if (posMatches && posMatches.length > 0) {
      return Array.from(new Set(posMatches.map((m) => m.toLowerCase()))).slice(0, 3).join(' ');
    }
  }
  if (!rawPos) return '';
  return rawPos
    .split('/')
    .map((p) => p.split(':')[0])
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => (p === 'a' ? 'adj.' : p === 'r' ? 'adv.' : `${p}.`))
    .join(' ');
}

/** 从本地 ECDICT 词典提取句群中的生词与动词时态，自动过滤已掌握词并标注收藏状态。 */
export function extractLocalVocab(
  db: DatabaseSync,
  sentences: SentenceItem[],
  filterLevel: VocabFilterLevel,
  includeMastered = false
): VocabItem[] {
  seedCoreWordsIfEmpty(db);

  const masteredSet = getMasteredSet(db);
  const bookmarkedSet = getBookmarkedWordSet(db);

  const queryStmt = db.prepare(
    `SELECT word, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange
     FROM dictionary WHERE word = ?`
  );

  const dictCache = new Map<string, DictRow | null>();
  /** 带进程内 Map 缓存的单次 SQLite 词典查询辅助函数。 */
  const lookupDict = (w: string): DictRow | null => {
    const key = w.toLowerCase();
    if (dictCache.has(key)) return dictCache.get(key)!;
    const row = (queryStmt.get(key) as DictRow | undefined) ?? null;
    dictCache.set(key, row);
    return row;
  };

  interface OccurrenceAgg {
    displayWord: string;
    lowerWord: string;
    lemma: string;
    wordEntry: DictRow | null;
    lemmaEntry: DictRow | null;
    count: number;
    sentenceIds: string[];
    exampleSentence: string;
    exampleSentenceId: string;
    verbTense?: string;
  }

  const aggMap = new Map<string, OccurrenceAgg>();

  for (const sent of sentences) {
    for (const seg of wordSegmenter.segment(sent.text)) {
      if (!seg.isWordLike) continue;
      const rawToken = seg.segment;
      if (!/^[A-Za-z][A-Za-z'-]{1,40}$/.test(rawToken)) continue;
      const lower = rawToken.toLowerCase();

      let wordEntry = lookupDict(lower);
      let lemma = lower;
      let lemmaEntry = wordEntry;

      if (wordEntry) {
        const parsed = parseExchange(wordEntry.exchange);
        if (parsed.lemma) {
          lemma = parsed.lemma;
          lemmaEntry = lookupDict(lemma) ?? wordEntry;
        }
      } else {
        for (const cand of guessFallbackCandidates(lower)) {
          const candEntry = lookupDict(cand);
          if (candEntry) {
            lemma = cand;
            lemmaEntry = candEntry;
            break;
          }
        }
      }

      if (!lemmaEntry) continue;

      const tags = (lemmaEntry.tag || wordEntry?.tag || '')
        .split(/\s+/)
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);

      if (!passesDifficultyFilter(lemma, tags, lemmaEntry.bnc, lemmaEntry.frq, filterLevel)) {
        continue;
      }

      const isMastered = masteredSet.has(lemma) || masteredSet.has(lower);
      if (!includeMastered && isMastered) continue;

      const verb = isVerbEntry(
        lemmaEntry.pos || wordEntry?.pos || '',
        lemmaEntry.translation || wordEntry?.translation || '',
        wordEntry?.exchange || lemmaEntry.exchange || ''
      );

      const tense = verb
        ? inferVerbTenseInSentence(
            lower,
            lemma,
            sent.text,
            wordEntry?.exchange ?? '',
            lemmaEntry.exchange ?? ''
          )
        : undefined;

      const key = `${lemma}::${lower}`;
      const existing = aggMap.get(key);
      if (existing) {
        existing.count += 1;
        if (!existing.sentenceIds.includes(sent.id)) {
          existing.sentenceIds.push(sent.id);
        }
        if (!existing.verbTense && tense) {
          existing.verbTense = tense;
        }
      } else {
        aggMap.set(key, {
          displayWord: rawToken,
          lowerWord: lower,
          lemma,
          wordEntry,
          lemmaEntry,
          count: 1,
          sentenceIds: [sent.id],
          exampleSentence: sent.text,
          exampleSentenceId: sent.id,
          verbTense: tense,
        });
      }
    }
  }

  const results: VocabItem[] = [];
  for (const item of aggMap.values()) {
    const primary = item.lemmaEntry!;
    const surface = item.wordEntry ?? primary;
    const tags = (primary.tag || surface.tag || '')
      .split(/\s+/)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    const verb = isVerbEntry(
      primary.pos || surface.pos,
      primary.translation || surface.translation,
      surface.exchange || primary.exchange
    );
    const phonetic = surface.phonetic || primary.phonetic;
    const translation =
      (item.lowerWord !== item.lemma && surface.translation && !surface.translation.includes('的复数')
        ? surface.translation
        : primary.translation) || surface.translation;

    results.push({
      word: item.displayWord,
      lemma: item.lemma,
      phonetic: phonetic ? `/${phonetic.replace(/^\/|\/$/g, '')}/` : '',
      pos: formatPos(primary.pos || surface.pos, translation),
      translation,
      isVerb: verb,
      verbTense: item.verbTense,
      verbForms: verb ? formatVerbForms(primary.exchange) : undefined,
      tags,
      difficultyLabel: formatDifficultyLabel(tags, primary.bnc, primary.collins),
      count: item.count,
      sentenceIds: item.sentenceIds,
      exampleSentence: item.exampleSentence,
      exampleSentenceId: item.exampleSentenceId,
      isMastered: masteredSet.has(item.lemma) || masteredSet.has(item.lowerWord),
      isBookmarked: bookmarkedSet.has(item.lemma) || bookmarkedSet.has(item.lowerWord),
      source: 'dict',
    });
  }

  return results;
}
