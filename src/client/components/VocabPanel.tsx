import { useState, type HTMLAttributes } from 'react';
import { Check, Filter, GripVertical, Loader2, Pencil, Sparkles, Star, Volume2, X } from 'lucide-react';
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
  onLookupWordAI?: (word: VocabItem) => Promise<void>;
  onSaveGlossaryTerm?: (
    word: VocabItem,
    payload: { fullName: string; meaning: string; domain: string }
  ) => Promise<void>;
  lookingUpWordKey?: string | null;
  dragHandleProps?: HTMLAttributes<HTMLElement>;
}

const FILTER_OPTIONS: Array<{ value: VocabFilterLevel; label: string }> = [
  { value: 'all', label: '显示全部单词' },
  { value: 'hide_basic', label: '隐藏超基础功能词' },
  { value: 'hide_zk', label: '隐藏初中以下词汇' },
  { value: 'hide_gk', label: '隐藏高中以下词汇' },
  { value: 'hide_cet4', label: '隐藏四级以下词汇' },
  { value: 'hide_cet6', label: '仅保留考研/雅思/高难词' },
];

/** 阅读页左侧核心生词列表面板：提供考级过滤、学术术语防误读提示、AI 单点查词与手动纠偏。 */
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
  onLookupWordAI,
  onSaveGlossaryTerm,
  lookingUpWordKey,
  dragHandleProps,
}: VocabPanelProps) {
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editFullName, setEditFullName] = useState('');
  const [editMeaning, setEditMeaning] = useState('');
  const [editDomain, setEditDomain] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  /** 打开指定词汇的内联专业释义纠偏编辑器。 */
  const openEditor = (item: VocabItem, cardKey: string) => {
    setEditingKey(cardKey);
    setEditFullName(item.fullName ?? '');
    setEditMeaning(
      item.contextMeaning ??
        (item.difficultyLabel === '未收录' || item.difficultyLabel === '专业术语'
          ? ''
          : item.translation.split('\n')[0] ?? '')
    );
    setEditDomain(item.domain ?? '');
  };

  return (
    <aside className="flex h-full flex-col bg-white/85">
      {/* Header & Controls */}
      <div className="border-b border-stone-200/80 px-4 py-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            {dragHandleProps && (
              <span
                {...dragHandleProps}
                title="拖拽调整词汇栏在主行中的位置"
                className="cursor-grab rounded p-0.5 text-stone-400 hover:bg-stone-100 hover:text-stone-700 active:cursor-grabbing"
              >
                <GripVertical className="h-3.5 w-3.5" />
              </span>
            )}
            <h2 className="truncate text-sm font-semibold text-stone-900">词汇与词形解析</h2>
            <span className="shrink-0 rounded-full bg-stone-100 px-2 py-0.5 text-[11px] font-medium text-stone-600">
              {words.length}
            </span>
          </div>
          {loading && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-amber-600" />}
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

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[140px] flex-1">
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
            const cardKey = `${item.lemma}-${item.word}`;
            const isHighlighted =
              highlightedWord &&
              (highlightedWord.toLowerCase() === item.word.toLowerCase() ||
                highlightedWord.toLowerCase() === item.lemma.toLowerCase());
            const isLookingUp = lookingUpWordKey === cardKey;
            const isUnlistedTerm =
              item.difficultyLabel === '未收录' || item.difficultyLabel === '专业术语';
            const isEditing = editingKey === cardKey;
            const showDictReference =
              Boolean(item.translation) &&
              item.translation !== item.contextMeaning &&
              !isUnlistedTerm;

            return (
              <div
                key={cardKey}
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
                    {item.fullName && (
                      <p className="mt-0.5 text-[11px] font-medium text-sky-800">{item.fullName}</p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-0.5">
                    {onSaveGlossaryTerm && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isEditing) setEditingKey(null);
                          else openEditor(item, cardKey);
                        }}
                        title="编辑/纠偏专业释义并存入本机术语库"
                        className="rounded-md p-1 text-stone-400 hover:bg-stone-100 hover:text-stone-800"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                    )}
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

                {/* Badges: difficulty + pos + verb tense */}
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                      item.source === 'glossary'
                        ? 'bg-amber-100 text-amber-900'
                        : 'bg-stone-100 text-stone-600'
                    }`}
                  >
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

                {/* Domain / AI Context Meaning (Primary to prevent misreading) */}
                {item.contextMeaning ? (
                  <>
                    <div className="mt-2 rounded-lg border border-amber-200/70 bg-amber-50/75 px-2.5 py-1.5 text-xs leading-relaxed font-medium text-amber-950">
                      <span className="mr-1 font-semibold text-amber-800">
                        {item.source === 'glossary' ? '专业术语' : '语境义'}：
                      </span>
                      {item.contextMeaning}
                    </div>
                    {showDictReference && (
                      <p className="mt-1.5 whitespace-pre-line text-[11px] leading-relaxed text-stone-400">
                        通用词典参考：{item.translation}
                      </p>
                    )}
                  </>
                ) : (
                  item.translation && (
                    <p
                      className={`mt-1.5 whitespace-pre-line text-xs leading-relaxed ${
                        isUnlistedTerm ? 'text-stone-500' : 'text-stone-700'
                      }`}
                    >
                      {item.translation}
                    </p>
                  )
                )}

                {item.verbForms && (
                  <p className="mt-1 text-[11px] text-stone-400">{item.verbForms}</p>
                )}

                {/* Quick single-term AI lookup button for unlisted or technical terms */}
                {onLookupWordAI && isUnlistedTerm && !isEditing && (
                  <div className="mt-2 flex items-center justify-end">
                    <button
                      type="button"
                      disabled={isLookingUp}
                      onClick={(e) => {
                        e.stopPropagation();
                        void onLookupWordAI(item);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-medium text-amber-900 transition hover:bg-amber-100 disabled:opacity-50"
                    >
                      {isLookingUp ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Sparkles className="h-3 w-3 text-amber-700" />
                      )}
                      {isLookingUp ? '解析中...' : 'AI 查专业义'}
                    </button>
                  </div>
                )}

                {/* Inline glossary edit form */}
                {isEditing && onSaveGlossaryTerm && (
                  <div
                    onClick={(e) => e.stopPropagation()}
                    className="mt-2.5 space-y-1.5 rounded-lg border border-stone-200 bg-stone-50 p-2.5 text-xs"
                  >
                    <input
                      type="text"
                      value={editFullName}
                      onChange={(e) => setEditFullName(e.target.value)}
                      placeholder="英文全称（可选，如 Large Language Model）"
                      className="w-full rounded border border-stone-200 bg-white px-2 py-1 text-[11px] text-stone-800 outline-none focus:border-amber-500"
                    />
                    <input
                      type="text"
                      value={editMeaning}
                      onChange={(e) => setEditMeaning(e.target.value)}
                      placeholder="精准专业中文释义（必填）"
                      className="w-full rounded border border-stone-200 bg-white px-2 py-1 text-[11px] text-stone-800 outline-none focus:border-amber-500"
                    />
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={editDomain}
                        onChange={(e) => setEditDomain(e.target.value)}
                        placeholder="领域（如 AI / NLP）"
                        className="min-w-0 flex-1 rounded border border-stone-200 bg-white px-2 py-1 text-[11px] text-stone-800 outline-none focus:border-amber-500"
                      />
                      <button
                        type="button"
                        onClick={() => setEditingKey(null)}
                        className="rounded border border-stone-200 bg-white px-2 py-1 text-[11px] text-stone-600 hover:bg-stone-100"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={savingEdit || !editMeaning.trim()}
                        onClick={async () => {
                          setSavingEdit(true);
                          try {
                            await onSaveGlossaryTerm(item, {
                              fullName: editFullName,
                              meaning: editMeaning,
                              domain: editDomain,
                            });
                            setEditingKey(null);
                          } finally {
                            setSavingEdit(false);
                          }
                        }}
                        className="rounded bg-stone-900 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-stone-800 disabled:opacity-45"
                      >
                        {savingEdit ? '保存...' : '存入术语库'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
