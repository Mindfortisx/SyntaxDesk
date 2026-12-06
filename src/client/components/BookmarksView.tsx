import { useCallback, useEffect, useState } from 'react';
import {
  BarChart3,
  BookMarked,
  BookOpen,
  Download,
  ExternalLink,
  Layers,
  Search,
  Trash2,
  Volume2,
} from 'lucide-react';
import type { AppSettings, BookmarkItem, ReviewStats } from '../../shared/types.js';
import { api } from '../api.js';
import { useSpeech } from '../hooks/useSpeech.js';
import { FlashcardReview } from './FlashcardReview.js';
import { ReviewStatsPanel } from './ReviewStatsPanel.js';

interface BookmarksViewProps {
  settings: AppSettings;
  onJumpToSentence: (documentId: string, sentenceId: string) => void;
  onStatsChanged?: () => Promise<void> | void;
}

type CenterSubTab = 'flashcards' | 'list' | 'stats';

/** 根据收藏卡片的 SM-2 记忆状态生成复习状态标签与徽章样式。 */
function formatSrsBadge(item: BookmarkItem): { text: string; cls: string } {
  const nowIso = new Date().toISOString();
  if (item.srsInterval >= 21) {
    return {
      text: `已稳固 · 间隔 ${item.srsInterval} 天`,
      cls: 'bg-emerald-50 text-emerald-700',
    };
  }
  if (item.srsNextReviewAt <= nowIso) {
    return {
      text: item.srsRepetitions === 0 ? '新卡片 · 待首次复习' : '今日待复习',
      cls: 'bg-amber-50 text-amber-800',
    };
  }
  return {
    text: `间隔 ${item.srsInterval} 天`,
    cls: 'bg-stone-100 text-stone-600',
  };
}

/** 复习中心与生词语法收藏本主视图组件。 */
export function BookmarksView({
  settings,
  onJumpToSentence,
  onStatsChanged,
}: BookmarksViewProps) {
  const [subTab, setSubTab] = useState<CenterSubTab>('flashcards');
  const [kindFilter, setKindFilter] = useState<'all' | 'word' | 'grammar'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'due' | 'mastered'>('all');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<BookmarkItem[]>([]);
  const [stats, setStats] = useState<ReviewStats | null>(null);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [exporting, setExporting] = useState<'markdown' | 'anki' | null>(null);

  const speech = useSpeech({ settings });

  /** 加载当前筛选条件下的收藏词汇与句式卡片列表。 */
  const loadList = useCallback(async () => {
    const res = await api.listBookmarks({
      kind: kindFilter === 'all' ? undefined : kindFilter,
      status: statusFilter,
      q: query.trim() || undefined,
    });
    setItems(res.bookmarks);
  }, [kindFilter, statusFilter, query]);

  /** 刷新复习统计概览与记忆趋势数据。 */
  const loadStats = useCallback(async () => {
    const res = await api.getReviewStats();
    setStats(res.stats);
  }, []);

  useEffect(() => {
    loadList();
  }, [loadList]);

  useEffect(() => {
    loadStats();
  }, [loadStats]);

  /** 并行刷新收藏列表、统计面板和顶栏待复习角标数量。 */
  const syncAll = async () => {
    await Promise.all([loadList(), loadStats()]);
    await onStatsChanged?.();
  };

  /** 保存单条收藏卡片的个人记忆备注。 */
  const handleSaveNote = async (id: string) => {
    await api.updateBookmarkNote(id, noteDraft);
    setEditingNoteId(null);
    await loadList();
  };

  /** 删除指定收藏条目并刷新统计计数。 */
  const handleDelete = async (id: string) => {
    await api.deleteBookmark(id);
    await syncAll();
  };

  /** 按当前筛选条件导出收藏本为 Markdown 或 Anki TSV。 */
  const handleExport = async (format: 'markdown' | 'anki') => {
    setExporting(format);
    try {
      await api.exportBookmarks({
        format,
        kind: kindFilter === 'all' ? undefined : kindFilter,
        status: statusFilter,
        q: query.trim() || undefined,
      });
    } finally {
      setExporting(null);
    }
  };

  return (
    <div className="mx-auto max-w-5xl px-6 py-8">
      {/* Header & Sub-tabs */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-stone-900">复习中心与收藏本</h2>
          <p className="mt-1 text-xs text-stone-500">
            SM-2 遗忘曲线闪卡自测、收藏上下文回跳、Markdown 与 Anki 卡片导出
          </p>
        </div>

        <div className="flex rounded-xl border border-stone-200 bg-white p-1 text-xs font-medium shadow-2xs">
          <button
            type="button"
            onClick={() => setSubTab('flashcards')}
            className={`flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 transition ${
              subTab === 'flashcards'
                ? 'bg-stone-900 text-white'
                : 'text-stone-600 hover:text-stone-900'
            }`}
          >
            <Layers className="h-3.5 w-3.5" />
            闪卡复习
            {stats && stats.dueTodayCount > 0 && (
              <span className="rounded-full bg-amber-500 px-1.5 py-0.2 text-[10px] font-bold text-white">
                {stats.dueTodayCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setSubTab('list')}
            className={`flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 transition ${
              subTab === 'list'
                ? 'bg-stone-900 text-white'
                : 'text-stone-600 hover:text-stone-900'
            }`}
          >
            <BookMarked className="h-3.5 w-3.5" />
            收藏本管理
          </button>
          <button
            type="button"
            onClick={() => setSubTab('stats')}
            className={`flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 transition ${
              subTab === 'stats'
                ? 'bg-stone-900 text-white'
                : 'text-stone-600 hover:text-stone-900'
            }`}
          >
            <BarChart3 className="h-3.5 w-3.5" />
            学习统计
          </button>
        </div>
      </div>

      {subTab === 'flashcards' && (
        <FlashcardReview
          settings={settings}
          onJumpToSentence={onJumpToSentence}
          onReviewed={syncAll}
        />
      )}

      {subTab === 'stats' && stats && <ReviewStatsPanel stats={stats} />}

      {subTab === 'list' && (
        <>
          {/* Filters & Export */}
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex rounded-xl border border-stone-200 bg-white p-1 text-xs font-medium">
                {[
                  { id: 'all', label: '全部类型' },
                  { id: 'word', label: '单词' },
                  { id: 'grammar', label: '语法/短语' },
                ].map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setKindFilter(tab.id as 'all' | 'word' | 'grammar')}
                    className={`rounded-lg px-2.5 py-1.5 transition ${
                      kindFilter === tab.id
                        ? 'bg-stone-900 text-white'
                        : 'text-stone-600 hover:text-stone-900'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <select
                value={statusFilter}
                onChange={(e) =>
                  setStatusFilter(e.target.value as 'all' | 'due' | 'mastered')
                }
                className="rounded-xl border border-stone-200 bg-white px-3 py-2 text-xs font-medium text-stone-700 outline-none focus:border-amber-500"
              >
                <option value="all">全部复习状态</option>
                <option value="due">今日待复习</option>
                <option value="mastered">已稳固掌握 (≥21天)</option>
              </select>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={exporting !== null || items.length === 0}
                onClick={() => handleExport('markdown')}
                className="flex items-center gap-1 rounded-xl border border-stone-200 bg-white px-3 py-2 text-xs font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" />
                {exporting === 'markdown' ? '导出中...' : '导出 Markdown'}
              </button>
              <button
                type="button"
                disabled={exporting !== null || items.length === 0}
                onClick={() => handleExport('anki')}
                className="flex items-center gap-1 rounded-xl border border-stone-200 bg-white px-3 py-2 text-xs font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5 text-amber-700" />
                {exporting === 'anki' ? '导出中...' : '导出 Anki (.tsv)'}
              </button>
            </div>
          </div>

          <div className="relative mb-5">
            <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-stone-400" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索单词、语法点、原句或个人笔记..."
              className="w-full rounded-xl border border-stone-200 bg-white py-2 pr-3 pl-9 text-sm outline-none focus:border-amber-500"
            />
          </div>

          {items.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-stone-300 bg-white/70 p-12 text-center text-sm text-stone-500">
              暂无匹配的收藏记录。在阅读页点击单词卡或语法点旁的星标即可收藏。
            </div>
          ) : (
            <div className="space-y-3">
              {items.map((item) => {
                const srsBadge = formatSrsBadge(item);
                return (
                  <div
                    key={item.id}
                    className="rounded-2xl border border-stone-200 bg-white p-5 shadow-2xs"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${
                              item.kind === 'word'
                                ? 'bg-sky-100 text-sky-800'
                                : 'bg-amber-100 text-amber-800'
                            }`}
                          >
                            {item.kind === 'word' ? '单词' : '语法'}
                          </span>
                          <h3 className="text-base font-bold text-stone-900">{item.title}</h3>
                          {item.phonetic && (
                            <span className="font-mono text-xs text-stone-500">{item.phonetic}</span>
                          )}
                          {item.verbInfo && (
                            <span className="rounded bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-900">
                              {item.verbInfo}
                            </span>
                          )}
                          <span className={`rounded px-2 py-0.5 text-[11px] font-medium ${srsBadge.cls}`}>
                            {srsBadge.text}
                          </span>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            speech.speakSingleText(
                              item.kind === 'word' ? item.keyText : item.sentenceText
                            )
                          }
                          title="发音/朗读"
                          className="rounded-lg border border-stone-200 p-1.5 text-stone-600 hover:bg-stone-100"
                        >
                          <Volume2 className="h-3.5 w-3.5" />
                        </button>
                        {item.sentenceId ? (
                          <button
                            type="button"
                            onClick={() => onJumpToSentence(item.documentId, item.sentenceId)}
                            className="flex items-center gap-1 rounded-lg border border-stone-200 px-2.5 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100"
                          >
                            <ExternalLink className="h-3 w-3" />
                            回原文
                          </button>
                        ) : (
                          <span
                            title="原文已被编辑删除或存在多个相同句子，无法唯一定位；下方已保留原句摘录"
                            className="inline-flex items-center rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1.5 text-xs text-stone-400"
                          >
                            无法定位原句
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => handleDelete(item.id)}
                          title="移除收藏"
                          className="rounded-lg p-1.5 text-stone-400 hover:bg-rose-50 hover:text-rose-600"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </div>

                    <p className="mt-2.5 whitespace-pre-line text-sm leading-relaxed text-stone-800">
                      {item.content}
                    </p>

                    {item.sentenceText && (
                      <div className="mt-3 rounded-xl bg-stone-50 px-3.5 py-2.5 text-xs leading-relaxed text-stone-600">
                        <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-stone-400">
                          <BookOpen className="h-3 w-3" />
                          来源：《{item.documentTitle}》
                        </div>
                        <p className="font-reading text-stone-800">{item.sentenceText}</p>
                      </div>
                    )}

                    {/* Note editing */}
                    <div className="mt-3">
                      {editingNoteId === item.id ? (
                        <div className="flex gap-2">
                          <input
                            type="text"
                            value={noteDraft}
                            onChange={(e) => setNoteDraft(e.target.value)}
                            placeholder="写下你的理解或记忆技巧..."
                            className="flex-1 rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs outline-none focus:border-amber-500"
                          />
                          <button
                            type="button"
                            onClick={() => handleSaveNote(item.id)}
                            className="rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-medium text-white"
                          >
                            保存笔记
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingNoteId(null)}
                            className="rounded-lg border border-stone-200 px-2.5 py-1.5 text-xs text-stone-600"
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingNoteId(item.id);
                            setNoteDraft(item.note);
                          }}
                          className="text-xs text-stone-500 hover:text-amber-700"
                        >
                          {item.note ? `笔记：${item.note}（点击编辑）` : '+ 添加个人复习笔记'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
