import { Award, CalendarCheck, Flame, Layers } from 'lucide-react';
import type { ReviewStats } from '../../shared/types.js';

interface ReviewStatsPanelProps {
  stats: ReviewStats;
}

/** 复习中心 14 天学习柱状图与核心指标统计面板组件。 */
export function ReviewStatsPanel({ stats }: ReviewStatsPanelProps) {
  const maxDayCount = Math.max(1, ...stats.dailyHistory.map((d) => d.count));
  const masteredPct =
    stats.totalBookmarks > 0
      ? Math.round((stats.masteredBookmarksCount / stats.totalBookmarks) * 100)
      : 0;
  const wordPct =
    stats.totalBookmarks > 0
      ? Math.round((stats.wordBookmarks / stats.totalBookmarks) * 100)
      : 50;

  return (
    <div className="space-y-6">
      {/* KPI Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-2xs">
          <div className="flex items-center justify-between text-xs text-stone-500">
            <span>今日待复习</span>
            <Layers className="h-4 w-4 text-amber-600" />
          </div>
          <div className="mt-2 text-2xl font-bold text-stone-900">{stats.dueTodayCount}</div>
          <p className="mt-1 text-[11px] text-stone-500">
            共 {stats.totalBookmarks} 张收藏卡片（词 {stats.wordBookmarks} / 语法 {stats.grammarBookmarks}）
          </p>
        </div>

        <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-2xs">
          <div className="flex items-center justify-between text-xs text-stone-500">
            <span>今日已完成复习</span>
            <CalendarCheck className="h-4 w-4 text-sky-600" />
          </div>
          <div className="mt-2 text-2xl font-bold text-stone-900">{stats.reviewedTodayCount}</div>
          <p className="mt-1 text-[11px] text-stone-500">次记忆巩固打卡</p>
        </div>

        <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-2xs">
          <div className="flex items-center justify-between text-xs text-stone-500">
            <span>连续打卡天数</span>
            <Flame className="h-4 w-4 text-orange-500" />
          </div>
          <div className="mt-2 text-2xl font-bold text-stone-900">{stats.streakDays} 天</div>
          <p className="mt-1 text-[11px] text-stone-500">每天几分钟持续抵抗遗忘曲线</p>
        </div>

        <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-2xs">
          <div className="flex items-center justify-between text-xs text-stone-500">
            <span>已掌握积累</span>
            <Award className="h-4 w-4 text-emerald-600" />
          </div>
          <div className="mt-2 text-2xl font-bold text-stone-900">
            {stats.masteredVocabCount + stats.masteredBookmarksCount}
          </div>
          <p className="mt-1 text-[11px] text-stone-500">
            已掌握词表 {stats.masteredVocabCount} 词 · 稳固卡片 {stats.masteredBookmarksCount} 张
          </p>
        </div>
      </div>

      {/* 14-day Trend Bar Chart */}
      <div className="rounded-2xl border border-stone-200 bg-white p-6 shadow-2xs">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-stone-900">近 14 天复习趋势</h3>
            <p className="text-xs text-stone-500">每日完成的闪卡复习次数统计</p>
          </div>
          <div className="flex items-center gap-3 text-[11px] text-stone-500">
            <span className="flex items-center gap-1">
              <span className="inline-block h-2.5 w-2.5 rounded-xs bg-amber-500" />
              记住 / 巩固
            </span>
            <span className="flex items-center gap-1">
              <span className="inline-block h-2.5 w-2.5 rounded-xs bg-rose-400" />
              重来
            </span>
          </div>
        </div>

        <div className="flex h-44 items-end gap-2 pt-4">
          {stats.dailyHistory.map((day) => {
            const totalPct = day.count > 0 ? Math.max(8, Math.round((day.count / maxDayCount) * 100)) : 3;
            const passRatio = day.count > 0 ? (day.passCount / day.count) * 100 : 100;
            return (
              <div
                key={day.date}
                title={`${day.date}：总计 ${day.count} 次（记住 ${day.passCount} / 重来 ${day.againCount}）`}
                className="group flex flex-1 flex-col items-center gap-1.5"
              >
                <span className="text-[10px] font-medium text-stone-500 opacity-0 transition group-hover:opacity-100">
                  {day.count}
                </span>
                <div className="flex h-32 w-full items-end justify-center">
                  <div
                    style={{ height: `${totalPct}%` }}
                    className={`flex w-full max-w-[26px] flex-col overflow-hidden rounded-t-md ${
                      day.count === 0 ? 'bg-stone-100' : ''
                    }`}
                  >
                    {day.count > 0 && (
                      <>
                        {day.againCount > 0 && (
                          <div
                            style={{ height: `${100 - passRatio}%` }}
                            className="w-full bg-rose-400"
                          />
                        )}
                        <div
                          style={{ height: `${passRatio}%` }}
                          className="w-full bg-amber-500"
                        />
                      </>
                    )}
                  </div>
                </div>
                <span className="text-[10px] text-stone-400">{day.date.slice(5)}</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Composition & Mastery Breakdown */}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="rounded-2xl border border-stone-200 bg-white p-5">
          <div className="mb-2 flex items-center justify-between text-xs font-semibold text-stone-800">
            <span>收藏内容构成</span>
            <span className="text-stone-500">
              单词 {stats.wordBookmarks} · 语法 {stats.grammarBookmarks}
            </span>
          </div>
          <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-amber-100">
            <div className="h-full bg-sky-500 transition-all" style={{ width: `${wordPct}%` }} />
          </div>
        </div>

        <div className="rounded-2xl border border-stone-200 bg-white p-5">
          <div className="mb-2 flex items-center justify-between text-xs font-semibold text-stone-800">
            <span>卡片长期稳固率（复习间隔 ≥ 21 天）</span>
            <span className="text-emerald-700">{masteredPct}%</span>
          </div>
          <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-stone-100">
            <div
              className="h-full bg-emerald-500 transition-all"
              style={{ width: `${masteredPct}%` }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
