import { Check, Filter, Loader2, Star, Volume2, X } from 'lucide-react';
import type { VocabFilterLevel, VocabItem } from '../../shared/types.js';

interface VocabPanelProps {
  words: VocabItem[];
  loading: boolean;
  filterLevel: VocabFilterLevel;
  onChangeFilter: (level: VocabFilterLevel) => void;
  includeMastered: boolean;
  onToggleIncludeMastered: () => void;
  selectionLabel: string | null;
  onClearSelection: () => void;
  highlightedWord: string | null;
  onSelectWord: (word: VocabItem) => void;
  onSpeakWord: (word: string) => void;
  onBookmarkWord: (word: VocabItem) => void;
  onMarkMastered: (word: VocabItem) => void;
}

const FILTER_OPTIONS: Array<{ value: VocabFilterLevel; label: string }> = [
  { value: 'all', label: '显示全部单词' },
  { value: 'hide_basic', label: '隐藏超基础功能词' },
  { value: 'hide_zk', label: '隐藏初中以下词汇' },
  { value: 'hide_gk', label: '隐藏高中以下词汇' },
  { value: 'hide_cet4', label: '隐藏四级以下词汇' },
  { value: 'hide_cet6', label: '仅保留考研/雅思/高难词' },
];

/** 阅读页左侧核心生词列表面板：提供考级过滤、动词时态高亮、发音与收藏/已掌握操作。 */
export function VocabPanel({
  words,
  loading,
  filterLevel,
  onChangeFilter,
  includeMastered,
  onToggleIncludeMastered,
  selectionLabel,
  onClearSelection,
  highlightedWord,
  onSelectWord,
  onSpeakWord,
  onBookmarkWord,
  onMarkMastered,
}: VocabPanelProps) {
  return (
    <aside className="flex h-full flex-col border-r border-stone-200 bg-white/85">
      {/* Header & Controls */}
      <div className="border-b border-stone-200/80 px-4 py-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-stone-900">词汇与词形解析</h2>
            <span className="rounded-full bg-stone-100 px-2 py-0.5 text-[11px] font-medium text-stone-600">
              {words.length}
            </span>
          </div>
          {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-600" />}
        </div>

        {selectionLabel && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-900">
            <span className="truncate font-medium">选中联动：{selectionLabel}</span>
            <button
              type="button"
              onClick={onClearSelection}
              className="flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-amber-800 hover:bg-amber-100"
            >
              <X className="h-3 w-3" />
              返回
            </button>
          </div>
        )}

        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Filter className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-stone-400" />
            <select
              value={filterLevel}
              onChange={(e) => onChangeFilter(e.target.value as VocabFilterLevel)}
              className="w-full rounded-lg border border-stone-200 bg-stone-50 py-1.5 pr-2 pl-7 text-xs text-stone-700 outline-none focus:border-amber-500 focus:bg-white"
            >
              {FILTER_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={onToggleIncludeMastered}
            title="切换是否显示已掌握词"
            className={`shrink-0 rounded-lg border px-2 py-1.5 text-[11px] font-medium transition ${
              includeMastered
                ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                : 'border-stone-200 bg-stone-50 text-stone-600 hover:bg-stone-100'
            }`}
          >
            {includeMastered ? '含已掌握' : '已过滤熟词'}
          </button>
        </div>
      </div>

      {/* Word List */}
      <div className="thin-scroll flex-1 space-y-2.5 overflow-y-auto p-3">
        {words.length === 0 ? (
          <div className="rounded-xl border border-dashed border-stone-200 p-6 text-center text-xs leading-relaxed text-stone-500">
            {loading
              ? '正在从本地词典提取词汇...'
              : '当前范围与难度过滤下暂无待展示生词，可调低过滤等级或在文章中划选任意片段。'}
          </div>
        ) : (
          words.map((item) => {
            const isHighlighted =
              highlightedWord &&
              (highlightedWord.toLowerCase() === item.word.toLowerCase() ||
                highlightedWord.toLowerCase() === item.lemma.toLowerCase());
            return (
              <div
                key={`${item.lemma}-${item.word}`}
                onClick={() => onSelectWord(item)}
                className={`cursor-pointer rounded-xl border p-3 transition ${
                  isHighlighted
                    ? 'border-amber-400 bg-amber-50/70 shadow-xs'
                    : 'border-stone-200/80 bg-white hover:border-stone-300'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-baseline gap-1.5">
                      <span className="text-[15px] font-bold text-stone-900">{item.word}</span>
                      {item.word.toLowerCase() !== item.lemma.toLowerCase() && (
                        <span className="text-xs text-stone-500">→ {item.lemma}</span>
                      )}
                      {item.phonetic && (
                        <span className="font-mono text-xs text-stone-500">{item.phonetic}</span>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSpeakWord(item.word);
                      }}
                      title="单词发音"
                      className="rounded-md p-1 text-stone-500 hover:bg-stone-100 hover:text-stone-900"
                    >
                      <Volume2 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onBookmarkWord(item);
                      }}
                      title={item.isBookmarked ? '已收藏' : '收藏到生词本'}
                      className={`rounded-md p-1 transition ${
                        item.isBookmarked
                          ? 'text-amber-500 hover:bg-amber-50'
                          : 'text-stone-400 hover:bg-stone-100 hover:text-amber-600'
                      }`}
                    >
                      <Star className={`h-3.5 w-3.5 ${item.isBookmarked ? 'fill-amber-400' : ''}`} />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onMarkMastered(item);
                      }}
                      title={item.isMastered ? '已掌握（在设置可恢复）' : '标为已掌握，后续不再提示'}
                      className={`rounded-md p-1 transition ${
                        item.isMastered
                          ? 'bg-emerald-50 text-emerald-700'
                          : 'text-stone-400 hover:bg-emerald-50 hover:text-emerald-700'
                      }`}
                    >
                      <Check className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Badges: difficulty + verb tense */}
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  <span className="rounded bg-stone-100 px-1.5 py-0.5 text-[10px] font-medium text-stone-600">
                    {item.difficultyLabel}
                  </span>
                  {item.pos && (
                    <span className="rounded bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-700">
                      {item.pos}
                    </span>
                  )}
                  {item.isVerb && item.verbTense && (
                    <span className="rounded bg-amber-100/90 px-1.5 py-0.5 text-[10px] font-medium text-amber-900">
                      {item.verbTense}
                    </span>
                  )}
                  {item.count > 1 && (
                    <span className="text-[10px] text-stone-400">×{item.count}</span>
                  )}
                </div>

                {/* Meanings */}
                {item.contextMeaning && (
                  <p className="mt-2 rounded-lg bg-amber-50/60 px-2 py-1 text-xs leading-relaxed font-medium text-amber-950">
                    语境义：{item.contextMeaning}
                  </p>
                )}
                {item.translation && (
                  <p className="mt-1.5 whitespace-pre-line text-xs leading-relaxed text-stone-700">
                    {item.translation}
                  </p>
                )}
                {item.verbForms && (
                  <p className="mt-1 text-[11px] text-stone-400">{item.verbForms}</p>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
