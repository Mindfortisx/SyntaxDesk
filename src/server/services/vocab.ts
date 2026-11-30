import type { DatabaseSync } from 'node:sqlite';
import type {
  SentenceItem,
  TermGlossaryItem,
  VocabFilterLevel,
  VocabItem,
} from '../../shared/types.js';
import {
  getBookmarkedWordSet,
  getMasteredSet,
  getTermGlossaryMap,
  normalizeTermKey,
} from '../db.js';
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

const UNKNOWN_NOISE_WORDS = new Set([
  'nbsp', 'http', 'https', 'html', 'json', 'yaml', 'toml', 'arxiv',
  'bibtex', 'github', 'email', 'localhost', 'utf8', 'mailto',
]);

const UNKNOWN_ACRONYM_NOISE = new Set([
  'OK', 'AM', 'PM', 'US', 'UK', 'EU', 'UN', 'TV', 'ID', 'IP', 'URL', 'URI',
  'HTTP', 'HTTPS', 'HTML', 'XML', 'CSS', 'JSON', 'YAML', 'TOML', 'PDF',
  'PNG', 'JPG', 'JPEG', 'GIF', 'SVG', 'UTF', 'FAQ', 'README', 'MIT', 'BSD',
  'GNU', 'AGPL', 'GPL', 'ETC', 'FIG', 'FIGS', 'EQ', 'EQS', 'SEC', 'TAB',
  'VOL', 'NO', 'VS', 'IE', 'EG', 'AL', 'II', 'III', 'IV', 'VI', 'VII',
  'VIII', 'IX', 'XI', 'XII',
]);

const ACADEMIC_SUFFIX_RE =
  /(ing|ed|ize|ise|izes|ises|ized|ised|izing|ising|ization|isation|ity|ability|ibility|ment|ness|tion|sion|ous|ive|able|ible|ful|less|ly)$/i;

const ACADEMIC_PREFIXES = [
  'inter', 'super', 'hyper', 'micro', 'macro', 'multi', 'under',
  'over', 'post', 'meta', 'semi', 'anti', 'auto', 'self', 'fine',
  'non', 'pre', 'sub', 'mis', 'out', 're', 'un', 'co', 'de',
];

/** 对单词生成常见英美拼写变体（如 -ize/-ise、-or/-our、-er/-re）。 */
function expandSpellingVariants(wordLower: string): string[] {
  const out = new Set<string>();
  const rules: Array<[RegExp, string]> = [
    [/izing$/, 'ising'],
    [/ising$/, 'izing'],
    [/ized$/, 'ised'],
    [/ised$/, 'ized'],
    [/izes$/, 'ises'],
    [/ises$/, 'izes'],
    [/ize$/, 'ise'],
    [/ise$/, 'ize'],
    [/ization$/, 'isation'],
    [/isation$/, 'ization'],
    [/our$/, 'or'],
    [/or$/, 'our'],
    [/tre$/, 'ter'],
    [/ter$/, 'tre'],
  ];
  for (const [re, rep] of rules) {
    if (re.test(wordLower)) {
      out.add(wordLower.replace(re, rep));
    }
  }
  return Array.from(out);
}

/** 对词典未收录的屈折词进行简单词尾还原候选猜测。 */
function guessFallbackCandidates(wordLower: string): string[] {
  const cands = new Set<string>();
  const pushWithVariants = (w: string) => {
    if (w.length < 2) return;
    cands.add(w);
    for (const v of expandSpellingVariants(w)) cands.add(v);
  };

  for (const v of expandSpellingVariants(wordLower)) pushWithVariants(v);
  if (wordLower.endsWith('ies') && wordLower.length > 4) pushWithVariants(`${wordLower.slice(0, -3)}y`);
  if (wordLower.endsWith('es') && wordLower.length > 3) pushWithVariants(wordLower.slice(0, -2));
  if (wordLower.endsWith('s') && wordLower.length > 3) pushWithVariants(wordLower.slice(0, -1));
  if (wordLower.endsWith('ied') && wordLower.length > 4) pushWithVariants(`${wordLower.slice(0, -3)}y`);
  if (wordLower.endsWith('ed') && wordLower.length > 4) {
    const stem = wordLower.slice(0, -2);
    pushWithVariants(stem);
    pushWithVariants(wordLower.slice(0, -1));
    if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) {
      pushWithVariants(stem.slice(0, -1));
    }
  }
  if (wordLower.endsWith('ing') && wordLower.length > 5) {
    const stem = wordLower.slice(0, -3);
    pushWithVariants(stem);
    pushWithVariants(`${stem}e`);
    if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) {
      pushWithVariants(stem.slice(0, -1));
    }
  }
  return Array.from(cands);
}

/** 生成学术派生词根候选（覆盖 -izing/-ability/-ation/-ity/-ness 等前后缀回退）。 */
function guessAcademicRootCandidates(wordLower: string): string[] {
  const roots = new Set<string>();
  const add = (w: string) => {
    if (w.length >= 3 && w !== wordLower) {
      roots.add(w);
      for (const v of expandSpellingVariants(w)) {
        if (v !== wordLower) roots.add(v);
      }
    }
  };

  const izeMatch = wordLower.match(/^(.{3,}?)(izing|ized|izes|ize|ising|ised|ises|ise)$/);
  if (izeMatch) {
    const stem = izeMatch[1];
    add(`${stem}y`);
    add(stem);
    add(`${stem}e`);
    add(`${stem}ic`);
    add(`${stem}al`);
  }

  const abilMatch = wordLower.match(/^(.{3,}?)(ability|ibility)$/);
  if (abilMatch) {
    const stem = abilMatch[1];
    add(`${stem}able`);
    add(`${stem}ible`);
    add(stem);
    add(`${stem}e`);
    add(`${stem}ate`);
  }

  const tionMatch = wordLower.match(/^(.{3,}?)(ization|isation|ation|ition|tion|sion)$/);
  if (tionMatch) {
    const stem = tionMatch[1];
    add(`${stem}ize`);
    add(`${stem}ise`);
    add(`${stem}ate`);
    add(`${stem}e`);
    add(stem);
    add(`${stem}d`);
    add(`${stem}de`);
  }

  const simpleSuffixes = [
    ['ily', 'y'],
    ['iness', 'y'],
    ['ity', ''],
    ['ity', 'e'],
    ['ness', ''],
    ['ment', ''],
    ['able', ''],
    ['able', 'e'],
    ['ible', ''],
    ['ible', 'e'],
    ['ous', ''],
    ['ous', 'e'],
    ['ive', ''],
    ['ive', 'e'],
    ['ful', ''],
    ['less', ''],
    ['ly', ''],
  ] as const;
  for (const [suf, rep] of simpleSuffixes) {
    if (wordLower.endsWith(suf) && wordLower.length - suf.length >= 3) {
      add(wordLower.slice(0, -suf.length) + rep);
    }
  }

  for (const prefix of ACADEMIC_PREFIXES) {
    if (wordLower.startsWith(prefix) && wordLower.length - prefix.length >= 4) {
      const rest = wordLower.slice(prefix.length);
      add(rest);
      for (const cand of guessFallbackCandidates(rest)) {
        add(cand);
      }
    }
  }

  return Array.from(roots);
}

/** 判断词元是否为有价值的学术缩写（含复数如 LLMs）或驼峰/混合大小写技术术语（如 HotpotQA/LayerNorm）。 */
function isAcademicAcronymOrCompound(rawToken: string): boolean {
  if (/^[A-Z]{2,8}s?$/.test(rawToken)) {
    const baseUpper = rawToken.endsWith('s') ? rawToken.slice(0, -1) : rawToken;
    return !UNKNOWN_ACRONYM_NOISE.has(baseUpper);
  }
  if (/^[A-Z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*s?$/.test(rawToken)) {
    return rawToken.length >= 3;
  }
  if (/^[a-z]+[A-Z][a-zA-Z0-9]*$/.test(rawToken)) {
    return rawToken.length >= 4;
  }
  return false;
}

/** 判断本地词典与词根回退均未命中的词是否为有学习价值的学术/技术生词（保留专业缩写与驼峰术语，过滤普通人名与噪声）。 */
function shouldKeepUnknownAcademicWord(rawToken: string, lower: string): boolean {
  if (isAcademicAcronymOrCompound(rawToken)) return true;
  if (lower.length < 5) return false;
  if (FUNCTION_STOP_WORDS.has(lower) || UNKNOWN_NOISE_WORDS.has(lower)) return false;
  const startsUpper = /^[A-Z]/.test(rawToken);
  if (startsUpper && !ACADEMIC_SUFFIX_RE.test(lower)) return false;
  return !startsUpper || (ACADEMIC_SUFFIX_RE.test(lower) && lower.length >= 6);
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
  const glossaryMap = getTermGlossaryMap(db);

  // 收集含空格或连字符的多词术语用于全句扫描（按长度降序优先匹配更具体术语）
  const multiWordTerms: TermGlossaryItem[] = [];
  const seenGlossaryKeys = new Set<string>();
  for (const item of glossaryMap.values()) {
    if (seenGlossaryKeys.has(item.termKey)) continue;
    seenGlossaryKeys.add(item.termKey);
    if (item.displayTerm.includes(' ') || item.displayTerm.includes('-')) {
      multiWordTerms.push(item);
    }
  }
  multiWordTerms.sort((a, b) => b.displayTerm.length - a.displayTerm.length);

  /** 按归一化键、原文小写及缩写单数变体检索本机术语库。 */
  const lookupGlossary = (rawToken: string): TermGlossaryItem | null => {
    const k1 = normalizeTermKey(rawToken);
    if (glossaryMap.has(k1)) return glossaryMap.get(k1)!;
    const k2 = rawToken.trim().toLowerCase();
    if (glossaryMap.has(k2)) return glossaryMap.get(k2)!;
    if (rawToken.includes('-')) {
      const k3 = rawToken.replace(/-/g, ' ').toLowerCase();
      if (glossaryMap.has(k3)) return glossaryMap.get(k3)!;
    }
    return null;
  };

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
    glossaryEntry?: TermGlossaryItem;
    derivedFromRoot?: string;
    isUnknownFallback?: boolean;
    isAcronymFallback?: boolean;
    count: number;
    sentenceIds: string[];
    exampleSentence: string;
    exampleSentenceId: string;
    verbTense?: string;
  }

  /** 联合精确查询、屈折还原、英美变体与学术派生词根查找词条。 */
  const resolveToken = (
    lower: string
  ): {
    wordEntry: DictRow | null;
    lemma: string;
    lemmaEntry: DictRow | null;
    derivedFromRoot?: string;
  } => {
    const wordEntry = lookupDict(lower);
    if (wordEntry) {
      const parsed = parseExchange(wordEntry.exchange);
      if (parsed.lemma) {
        const l = parsed.lemma;
        return { wordEntry, lemma: l, lemmaEntry: lookupDict(l) ?? wordEntry };
      }
      return { wordEntry, lemma: lower, lemmaEntry: wordEntry };
    }

    for (const cand of guessFallbackCandidates(lower)) {
      const candEntry = lookupDict(cand);
      if (candEntry) {
        return { wordEntry: null, lemma: cand, lemmaEntry: candEntry };
      }
    }

    for (const rootCand of guessAcademicRootCandidates(lower)) {
      const rootEntry = lookupDict(rootCand);
      if (rootEntry) {
        return {
          wordEntry: null,
          lemma: lower,
          lemmaEntry: rootEntry,
          derivedFromRoot: rootCand,
        };
      }
    }

    return { wordEntry: null, lemma: lower, lemmaEntry: null };
  };

  const aggMap = new Map<string, OccurrenceAgg>();

  /** 将单个合规英文词元归并入聚合结果表（优先命中本机专业术语库防误读）。 */
  const processToken = (rawToken: string, sent: SentenceItem, allowHyphenSplit: boolean) => {
    if (!/^[A-Za-z][A-Za-z'-]{1,40}$/.test(rawToken)) return;
    const lower = rawToken.toLowerCase();

    const glossaryHit = lookupGlossary(rawToken);
    if (glossaryHit) {
      const isMastered =
        masteredSet.has(glossaryHit.lemma) ||
        masteredSet.has(glossaryHit.termKey) ||
        masteredSet.has(lower);
      if (!includeMastered && isMastered) return;

      const resolvedDict = resolveToken(lower);
      const key = `glossary::${glossaryHit.termKey}`;
      const existing = aggMap.get(key);
      if (existing) {
        if (!existing.sentenceIds.includes(sent.id)) {
          existing.sentenceIds.push(sent.id);
          existing.count += 1;
        }
      } else {
        aggMap.set(key, {
          displayWord: rawToken,
          lowerWord: lower,
          lemma: glossaryHit.lemma || glossaryHit.termKey,
          wordEntry: resolvedDict.wordEntry,
          lemmaEntry: resolvedDict.lemmaEntry,
          glossaryEntry: glossaryHit,
          count: 1,
          sentenceIds: [sent.id],
          exampleSentence: sent.text,
          exampleSentenceId: sent.id,
        });
      }
      return;
    }

    const resolved = resolveToken(lower);
    if (!resolved.lemmaEntry && allowHyphenSplit && rawToken.includes('-')) {
      const parts = rawToken.split('-').filter((p) => /^[A-Za-z][A-Za-z']{1,30}$/.test(p));
      if (parts.length >= 2) {
        for (const p of parts) {
          processToken(p, sent, false);
        }
        return;
      }
    }

    if (resolved.lemmaEntry) {
      const { wordEntry, lemma, lemmaEntry, derivedFromRoot } = resolved;
      const tags = (lemmaEntry.tag || wordEntry?.tag || '')
        .split(/\s+/)
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);

      if (!passesDifficultyFilter(lemma, tags, lemmaEntry.bnc, lemmaEntry.frq, filterLevel)) {
        return;
      }

      const isMastered = masteredSet.has(lemma) || masteredSet.has(lower);
      if (!includeMastered && isMastered) return;

      const looksVerbEnding = /(ing|ed|izes?|ises?|izing|ising|ized|ised)$/i.test(lower);
      const verb =
        isVerbEntry(
          lemmaEntry.pos || wordEntry?.pos || '',
          lemmaEntry.translation || wordEntry?.translation || '',
          wordEntry?.exchange || lemmaEntry.exchange || ''
        ) || (Boolean(derivedFromRoot) && looksVerbEnding);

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
        if (/^[a-z]/.test(rawToken)) {
          existing.displayWord = rawToken;
        }
      } else {
        aggMap.set(key, {
          displayWord: rawToken,
          lowerWord: lower,
          lemma,
          wordEntry,
          lemmaEntry,
          derivedFromRoot,
          count: 1,
          sentenceIds: [sent.id],
          exampleSentence: sent.text,
          exampleSentenceId: sent.id,
          verbTense: tense,
        });
      }
      return;
    }

    // 本地词典及词根均未命中时，保留高价值学术缩写、驼峰专名与派生学术新词
    if (!shouldKeepUnknownAcademicWord(rawToken, lower)) return;
    if (!includeMastered && masteredSet.has(lower)) return;

    const isAcronym = isAcademicAcronymOrCompound(rawToken);
    const key = `${lower}::${lower}`;
    const existing = aggMap.get(key);
    if (existing) {
      existing.count += 1;
      if (!existing.sentenceIds.includes(sent.id)) {
        existing.sentenceIds.push(sent.id);
      }
      if (/^[a-z]/.test(rawToken) && !isAcronym) {
        existing.displayWord = rawToken;
      }
      return;
    }

    aggMap.set(key, {
      displayWord: rawToken,
      lowerWord: lower,
      lemma: lower,
      wordEntry: null,
      lemmaEntry: null,
      isUnknownFallback: true,
      isAcronymFallback: isAcronym,
      count: 1,
      sentenceIds: [sent.id],
      exampleSentence: sent.text,
      exampleSentenceId: sent.id,
    });
  };

  for (const sent of sentences) {
    // 先扫描多词/连字符专业术语（如 ablation study、inductive bias），避免拆分丢失学科专指义
    for (const term of multiWordTerms) {
      const escaped = term.displayTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`\\b${escaped}\\b`, 'i');
      const match = re.exec(sent.text);
      if (!match) continue;
      const isMastered = masteredSet.has(term.lemma) || masteredSet.has(term.termKey);
      if (!includeMastered && isMastered) continue;

      const key = `glossary::${term.termKey}`;
      const existing = aggMap.get(key);
      if (existing) {
        existing.count += 1;
        if (!existing.sentenceIds.includes(sent.id)) {
          existing.sentenceIds.push(sent.id);
        }
      } else {
        aggMap.set(key, {
          displayWord: match[0],
          lowerWord: term.termKey,
          lemma: term.lemma || term.termKey,
          wordEntry: null,
          lemmaEntry: null,
          glossaryEntry: term,
          count: 1,
          sentenceIds: [sent.id],
          exampleSentence: sent.text,
          exampleSentenceId: sent.id,
        });
      }
    }

    for (const seg of wordSegmenter.segment(sent.text)) {
      if (!seg.isWordLike) continue;
      processToken(seg.segment, sent, true);
    }
  }

  const results: VocabItem[] = [];

  for (const item of aggMap.values()) {
    if (item.glossaryEntry) {
      const g = item.glossaryEntry;
      const dictSurface = item.wordEntry ?? item.lemmaEntry;
      const dictRef = dictSurface?.translation?.trim() ?? '';
      const phonetic = dictSurface?.phonetic
        ? `/${dictSurface.phonetic.replace(/^\/|\/$/g, '')}/`
        : '';

      results.push({
        word: item.displayWord,
        lemma: item.lemma,
        phonetic,
        pos: g.pos || (dictSurface ? formatPos(dictSurface.pos, dictRef) : '术语'),
        fullName: g.fullName || undefined,
        domain: g.domain || undefined,
        translation: dictRef,
        contextMeaning: g.meaning,
        isVerb: false,
        tags: [],
        difficultyLabel: g.domain ? `术语 · ${g.domain}` : '学科术语',
        count: item.count,
        sentenceIds: item.sentenceIds,
        exampleSentence: item.exampleSentence,
        exampleSentenceId: item.exampleSentenceId,
        isMastered:
          masteredSet.has(item.lemma) ||
          masteredSet.has(g.termKey) ||
          masteredSet.has(item.lowerWord),
        isBookmarked:
          bookmarkedSet.has(item.lemma) ||
          bookmarkedSet.has(g.termKey) ||
          bookmarkedSet.has(item.lowerWord),
        source: 'glossary',
      });
      continue;
    }

    if (item.isUnknownFallback) {
      const looksLikeVerb =
        !item.isAcronymFallback && /(ing|ed|izes?|ises?|izing|ising)$/i.test(item.lowerWord);
      results.push({
        word: item.displayWord,
        lemma: item.lemma,
        phonetic: '',
        pos: item.isAcronymFallback ? '术语/缩写' : looksLikeVerb ? 'v./分词' : '',
        translation: item.isAcronymFallback
          ? '学术缩写或专有术语，本地词典暂未收录；点击「AI 查专业义」可结合当前句解析并自动存入本机术语库。'
          : '本地词典暂未收录；点击「AI 查专业义」或右侧「AI 语法精析」可结合上下文解析词义。',
        isVerb: looksLikeVerb,
        tags: [],
        difficultyLabel: item.isAcronymFallback ? '专业术语' : '未收录',
        count: item.count,
        sentenceIds: item.sentenceIds,
        exampleSentence: item.exampleSentence,
        exampleSentenceId: item.exampleSentenceId,
        isMastered: masteredSet.has(item.lemma),
        isBookmarked: bookmarkedSet.has(item.lemma),
        source: 'dict',
      });
      continue;
    }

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
    const phonetic = item.derivedFromRoot ? '' : (surface.phonetic || primary.phonetic);
    const baseTranslation =
      (item.lowerWord !== item.lemma && surface.translation && !surface.translation.includes('的复数')
        ? surface.translation
        : primary.translation) || surface.translation;
    const translation = item.derivedFromRoot
      ? `〔词根 ${item.derivedFromRoot}〕${baseTranslation}`
      : baseTranslation;

    results.push({
      word: item.displayWord,
      lemma: item.lemma,
      phonetic: phonetic ? `/${phonetic.replace(/^\/|\/$/g, '')}/` : '',
      pos: formatPos(primary.pos || surface.pos, baseTranslation),
      translation,
      isVerb: verb || /(ing|ed|izes?|ises?|izing|ising)$/i.test(item.lowerWord),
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
