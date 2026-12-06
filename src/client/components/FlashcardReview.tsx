import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  RotateCcw,
  Sparkles,
  Volume2,
} from 'lucide-react';
import { getIntervalPreview } from '../../shared/srsMath.js';
import type { AppSettings, BookmarkItem, ReviewRating } from '../../shared/types.js';
import { api } from '../api.js';
import { useSpeech } from '../hooks/useSpeech.js';

interface FlashcardReviewProps {
  settings: AppSettings;
  onJumpToSentence: (documentId: string, sentenceId: string) => void;
  onReviewed: () => Promise<void> | void;
}

const RATING_BUTTONS: Array<{
  id: ReviewRating;
  keyHint: string;
  label: string;
  cls: string;
}> = [
  {
    id: 'again',
    keyHint: '1',
    label: '重来',
    cls: 'border-rose-200 bg-rose-50 text-rose-800 hover:bg-rose-100',
  },
  {
    id: 'hard',
    keyHint: '2',
    label: '困难',
    cls: 'border-amber-200 bg-amber-50 text-amber-900 hover:bg-amber-100',
  },
  {
    id: 'good',
    keyHint: '3',
    label: '良好',
    cls: 'border-sky-200 bg-sky-50 text-sky-900 hover:bg-sky-100',
  },
  {
    id: 'easy',
    keyHint: '4',
    label: '简单',
    cls: 'border-emerald-200 bg-emerald-50 text-emerald-900 hover:bg-emerald-100',
  },
];

/** 基于 SM-2 遗忘曲线的闪卡自测复习组件。 */
export function FlashcardReview({
  settings,
  onJumpToSentence,
  onReviewed,
}: FlashcardReviewProps) {
  const [queueMode, setQueueMode] = useState<'due' | 'all'>('due');
  const [kindFilter, setKindFilter] = useState<'all' | 'word' | 'grammar'>('all');
  const [queue, setQueue] = useState<BookmarkItem[]>([]);
  const [index, setIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [showContextHint, setShowContextHint] = useState(true);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [sessionReviewed, setSessionReviewed] = useState(0);

  const speech = useSpeech({ settings });

  /** 加载待复习卡片队列并重置当前轮次索引。 */
  const loadQueue = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    setSubmitError(null);
    try {
      const res = await api.getDueReviews({
        mode: queueMode,
        kind: kindFilter === 'all' ? undefined : kindFilter,
        limit: 80,
      });
      setQueue(res.items);
      setIndex(0);
      setFlipped(false);
      setSessionReviewed(0);
    } catch (err) {
      setQueue([]);
      setLoadError(err instanceof Error ? err.message : '复习队列加载失败，请稍后重试。');
    } finally {
      setLoading(false);
    }
  }, [queueMode, kindFilter]);

  useEffect(() => {
    loadQueue();
  }, [loadQueue]);

  const currentCard = queue[index] ?? null;

  const intervalPreview = useMemo(() => {
    if (!currentCard) return null;
    return getIntervalPreview(currentCard);
  }, [currentCard]);

  const handleRate = useCallback(
    async (rating: ReviewRating) => {
      if (!currentCard || submitting) return;
      setSubmitting(true);
      setSubmitError(null);
      try {
        const res = await api.submitReview(currentCard.id, rating);
        setSessionReviewed((c) => c + 1);
        await onReviewed();

        if (rating === 'again') {
          // Put card back at the end of current session queue for immediate re-drill
          setQueue((prev) => [...prev, res.bookmark]);
        }
        setIndex((i) => i + 1);
        setFlipped(false);
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : '提交复习结果失败，请重试。');
      } finally {
        setSubmitting(false);
      }
    },
    [currentCard, submitting, onReviewed]
  );

  // 绑定键盘快捷键：Space 翻卡，1-4 评分
  useEffect(() => {
    /** 处理闪卡界面的空格翻面与数字评分快捷键。 */
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (!currentCard) return;

      if (e.code === 'Space') {
        e.preventDefault();
        if (!flipped) setFlipped(true);
      } else if (flipped) {
        if (e.key === '1') handleRate('again');
        else if (e.key === '2') handleRate('hard');
        else if (e.key === '3') handleRate('good');
        else if (e.key === '4') handleRate('easy');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentCard, flipped, handleRate]);

  return (
    <div className="space-y-5">
      {/* Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-stone-200 bg-white px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-xl bg-stone-100 p-1 text-xs font-medium">
            {[
              { id: 'due', label: '今日到期队列（SM-2）' },
              { id: 'all', label: '自由复习全部收藏' },
            ].map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setQueueMode(m.id as 'due' | 'all')}
                className={`rounded-lg px-3 py-1.5 transition ${
                  queueMode === m.id
                    ? 'bg-white text-stone-900 shadow-2xs'
                    : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>

          <div className="flex rounded-xl bg-stone-100 p-1 text-xs font-medium">
            {[
              { id: 'all', label: '全部' },
              { id: 'word', label: '仅单词' },
              { id: 'grammar', label: '仅语法' },
            ].map((k) => (
              <button
                key={k.id}
                type="button"
                onClick={() => setKindFilter(k.id as 'all' | 'word' | 'grammar')}
                className={`rounded-lg px-2.5 py-1.5 transition ${
                  kindFilter === k.id
                    ? 'bg-white text-stone-900 shadow-2xs'
                    : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                {k.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => setShowContextHint((v) => !v)}
            className="flex items-center gap-1 rounded-lg border border-stone-200 px-2.5 py-1.5 text-stone-600 hover:bg-stone-50"
          >
            {showContextHint ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
            {showContextHint ? '正面显示原句提示' : '正面隐藏原句'}
          </button>
          <button
            type="button"
            onClick={loadQueue}
            className="flex items-center gap-1 rounded-lg border border-stone-200 px-2.5 py-1.5 text-stone-600 hover:bg-stone-50"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            刷新队列
          </button>
        </div>
      </div>

      {/* Main Flashcard Stage */}
      {loading ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-stone-200 bg-white py-20 text-xs text-stone-500">
          <Loader2 className="mb-2 h-6 w-6 animate-spin text-amber-600" />
          正在准备今日记忆队列...
        </div>
      ) : loadError ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50/70 p-10 text-center shadow-2xs">
          <AlertCircle className="mx-auto mb-3 h-10 w-10 text-rose-600" />
          <h3 className="text-base font-bold text-stone-900">复习队列加载失败</h3>
          <p className="mt-1.5 text-xs text-rose-700">{loadError}</p>
          <button
            type="button"
            onClick={() => void loadQueue()}
            className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-stone-900 px-4 py-2 text-xs font-medium text-white hover:bg-stone-800"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            重新加载
          </button>
        </div>
      ) : !currentCard ? (
        <div className="rounded-2xl border border-stone-200 bg-white p-12 text-center shadow-2xs">
          <CheckCircle2 className="mx-auto mb-3 h-10 w-10 text-emerald-600" />
          <h3 className="text-base font-bold text-stone-900">
            {sessionReviewed > 0
              ? `太棒了！本轮已完成 ${sessionReviewed} 次复习`
              : queueMode === 'due'
                ? '今日到期复习卡片已全部清空'
                : '当前筛选下暂无可复习的收藏卡片'}
          </h3>
          <p className="mt-1.5 text-xs text-stone-500">
            {queueMode === 'due'
              ? '系统已根据 SM-2 记忆曲线安排好下次复习时间，也可以随时切换为「自由复习全部收藏」继续巩固。'
              : '去精读文章并点击单词或语法点旁的星标，即可加入你的记忆库。'}
          </p>
          {queueMode === 'due' && (
            <button
              type="button"
              onClick={() => setQueueMode('all')}
              className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-stone-900 px-4 py-2 text-xs font-medium text-white hover:bg-stone-800"
            >
              <Sparkles className="h-3.5 w-3.5 text-amber-400" />
              切换到自由复习全部收藏
            </button>
          )}
        </div>
      ) : (
        <div className="mx-auto max-w-2xl">
          {/* Progress header */}
          <div className="mb-2 flex items-center justify-between text-xs text-stone-500">
            <span>
              第 {index + 1} / {queue.length} 张 · 本轮已完成 {sessionReviewed} 次
            </span>
            <span>
              已连续记忆 {currentCard.srsRepetitions} 次 · 难度因子 {currentCard.srsEase.toFixed(2)}
            </span>
          </div>

          <div className="overflow-hidden rounded-2xl border border-stone-200 bg-white shadow-sm">
            {/* Card Front */}
            <div className="p-7">
              <div className="mb-4 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span
                    className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${
                      currentCard.kind === 'word'
                        ? 'bg-sky-100 text-sky-800'
                        : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {currentCard.kind === 'word' ? '单词记忆卡' : '语法理解卡'}
                  </span>
                  {currentCard.verbInfo && (
                    <span className="rounded bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-900">
                      {currentCard.verbInfo}
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() =>
                    speech.speakSingleText(
                      currentCard.kind === 'word'
                        ? currentCard.keyText
                        : currentCard.sentenceText
                    )
                  }
                  className="flex items-center gap-1 rounded-lg border border-stone-200 px-2.5 py-1 text-xs text-stone-700 hover:bg-stone-100"
                >
                  <Volume2 className="h-3.5 w-3.5 text-amber-700" />
                  听发音
                </button>
              </div>

              <div className="text-center py-4">
                <h3 className="text-2xl font-bold tracking-tight text-stone-950">
                  {currentCard.title}
                </h3>
                {currentCard.phonetic && (
                  <p className="mt-1.5 font-mono text-sm text-stone-500">
                    {currentCard.phonetic}
                  </p>
                )}
              </div>

              {showContextHint && currentCard.sentenceText && (
                <div className="mt-4 rounded-xl bg-stone-50 px-4 py-3 text-center">
                  <p className="font-reading text-sm leading-relaxed text-stone-700">
                    {currentCard.sentenceText}
                  </p>
                </div>
              )}
            </div>

            {/* Flip Trigger OR Card Back */}
            {!flipped ? (
              <div className="border-t border-stone-100 bg-stone-50/70 p-4 text-center">
                <button
                  type="button"
                  onClick={() => setFlipped(true)}
                  className="w-full rounded-xl bg-stone-900 py-3 text-sm font-semibold text-white transition hover:bg-stone-800"
                >
                  点击显示释义与解析（快捷键 Space）
                </button>
              </div>
            ) : (
              <div className="border-t border-stone-200 bg-[#fcfaf6] p-6 space-y-4">
                <div>
                  <div className="mb-1 text-[11px] font-semibold text-stone-500">释义 / 语法详解</div>
                  <p className="whitespace-pre-line text-sm leading-relaxed text-stone-900">
                    {currentCard.content}
                  </p>
                </div>

                {currentCard.note && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50/60 px-3.5 py-2.5 text-xs text-amber-950">
                    <span className="font-semibold">个人笔记：</span>
                    {currentCard.note}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-stone-500">
                  <span>来源：《{currentCard.documentTitle}》</span>
                  {currentCard.sentenceId ? (
                    <button
                      type="button"
                      onClick={() =>
                        onJumpToSentence(currentCard.documentId, currentCard.sentenceId)
                      }
                      className="inline-flex items-center gap-1 rounded-lg border border-stone-200 bg-white px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100"
                    >
                      <ExternalLink className="h-3 w-3" />
                      回原文查看
                    </button>
                  ) : (
                    <span
                      title="原文已被编辑删除或存在多个相同句子，无法唯一定位"
                      className="inline-flex items-center rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1 text-xs text-stone-400"
                    >
                      无法定位原句
                    </span>
                  )}
                </div>

                {/* SM-2 Rating Buttons */}
                <div className="pt-2">
                  {submitError && (
                    <div className="mb-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-center text-xs text-rose-700">
                      {submitError}
                    </div>
                  )}
                  <div className="mb-2 text-center text-[11px] text-stone-500">
                    回忆准确度自评（键盘快捷键 1 / 2 / 3 / 4）
                  </div>
                  <div className="grid grid-cols-4 gap-2">
                    {RATING_BUTTONS.map((btn) => (
                      <button
                        key={btn.id}
                        type="button"
                        disabled={submitting}
                        onClick={() => handleRate(btn.id)}
                        className={`flex flex-col items-center rounded-xl border px-2 py-2.5 transition disabled:opacity-50 ${btn.cls}`}
                      >
                        <span className="text-xs font-bold">
                          {btn.keyHint}. {btn.label}
                        </span>
                        <span className="mt-0.5 text-[10px] opacity-80">
                          {intervalPreview ? intervalPreview[btn.id] : ''}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
