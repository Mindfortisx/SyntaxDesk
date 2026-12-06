import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { computeSm2NextState } from '../../shared/srsMath.js';
import type {
  BookmarkItem,
  DailyReviewStat,
  ReviewRating,
  ReviewStats,
} from '../../shared/types.js';
import { getBookmarkById, listBookmarks } from '../db.js';

export { computeSm2NextState };

/** 将 Date 转换为本地时区的 YYYY-MM-DD 日期键。 */
function toLocalDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 按到期队列或全部模式拉取待复习收藏卡片并按应复习时间升序排列。 */
export function listDueBookmarks(
  db: DatabaseSync,
  options?: {
    kind?: 'word' | 'grammar';
    mode?: 'due' | 'all';
    limit?: number;
    now?: Date;
  }
): BookmarkItem[] {
  const nowIso = (options?.now ?? new Date()).toISOString();
  const mode = options?.mode ?? 'due';
  const limit = Math.max(1, Math.min(200, options?.limit ?? 50));

  const all = listBookmarks(db, { kind: options?.kind });
  const filtered =
    mode === 'all' ? all : all.filter((item) => item.srsNextReviewAt <= nowIso);

  filtered.sort((a, b) => a.srsNextReviewAt.localeCompare(b.srsNextReviewAt));
  return filtered.slice(0, limit);
}

/** 在事务中提交单次闪卡评分，更新卡片 SM-2 状态并记录复习日志。 */
export function submitBookmarkReview(
  db: DatabaseSync,
  bookmarkId: string,
  rating: ReviewRating,
  now = new Date()
): { bookmark: BookmarkItem; stats: ReviewStats } {
  const current = getBookmarkById(db, bookmarkId);
  if (!current) {
    throw new Error('收藏卡片不存在');
  }

  const next = computeSm2NextState(
    {
      srsInterval: current.srsInterval,
      srsRepetitions: current.srsRepetitions,
      srsEase: current.srsEase,
      srsLapses: current.srsLapses,
    },
    rating,
    now
  );

  const reviewedDay = toLocalDateKey(now);

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `UPDATE bookmarks
       SET srs_interval = ?, srs_repetitions = ?, srs_ease = ?,
           srs_next_review_at = ?, srs_last_reviewed_at = ?, srs_lapses = ?
       WHERE id = ?`
    ).run(
      next.srsInterval,
      next.srsRepetitions,
      next.srsEase,
      next.srsNextReviewAt,
      next.srsLastReviewedAt,
      next.srsLapses,
      bookmarkId
    );

    db.prepare(
      `INSERT INTO review_logs (
        id, bookmark_id, rating, interval_before, interval_after, reviewed_day, reviewed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      crypto.randomUUID(),
      bookmarkId,
      rating,
      current.srsInterval,
      next.srsInterval,
      reviewedDay,
      next.srsLastReviewedAt
    );

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const updated = getBookmarkById(db, bookmarkId)!;
  return {
    bookmark: updated,
    stats: getReviewStats(db, now),
  };
}

/** 汇总待复习数量、连续打卡天数以及近 14 天的每日复习统计。 */
export function getReviewStats(db: DatabaseSync, now = new Date()): ReviewStats {
  const nowIso = now.toISOString();
  const todayKey = toLocalDateKey(now);

  const summary = db
    .prepare(
      `SELECT
         COUNT(*) AS total_bookmarks,
         SUM(CASE WHEN kind = 'word' THEN 1 ELSE 0 END) AS word_bookmarks,
         SUM(CASE WHEN kind = 'grammar' THEN 1 ELSE 0 END) AS grammar_bookmarks,
         SUM(CASE WHEN srs_next_review_at <= ? THEN 1 ELSE 0 END) AS due_today,
         SUM(CASE WHEN srs_interval >= 21 THEN 1 ELSE 0 END) AS mastered_bookmarks
       FROM bookmarks`
    )
    .get(nowIso) as Record<string, number | null>;

  const masteredVocabRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM mastered_words')
    .get() as { cnt: number };

  const todayLogsRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM review_logs WHERE reviewed_day = ?')
    .get(todayKey) as { cnt: number };

  // Build last 14 days history
  const dayKeys: string[] = [];
  for (let offset = 13; offset >= 0; offset -= 1) {
    const d = new Date(now.getTime() - offset * 24 * 60 * 60 * 1000);
    dayKeys.push(toLocalDateKey(d));
  }
  const oldestKey = dayKeys[0];

  const logRows = db
    .prepare(
      `SELECT reviewed_day,
              COUNT(*) AS total,
              SUM(CASE WHEN rating = 'again' THEN 1 ELSE 0 END) AS again_cnt
       FROM review_logs
       WHERE reviewed_day >= ?
       GROUP BY reviewed_day`
    )
    .all(oldestKey) as Array<{ reviewed_day: string; total: number; again_cnt: number }>;

  const logMap = new Map<string, { total: number; again: number }>();
  for (const r of logRows) {
    logMap.set(r.reviewed_day, { total: Number(r.total), again: Number(r.again_cnt) });
  }

  const dailyHistory: DailyReviewStat[] = dayKeys.map((date) => {
    const hit = logMap.get(date);
    const count = hit?.total ?? 0;
    const againCount = hit?.again ?? 0;
    return {
      date,
      count,
      passCount: Math.max(0, count - againCount),
      againCount,
    };
  });

  // Compute streak days (from today if reviewed today, otherwise from yesterday)
  const distinctDayRows = db
    .prepare('SELECT DISTINCT reviewed_day FROM review_logs ORDER BY reviewed_day DESC')
    .all() as Array<{ reviewed_day: string }>;
  const daySet = new Set(distinctDayRows.map((r) => r.reviewed_day));

  const yesterdayKey = toLocalDateKey(new Date(now.getTime() - 24 * 60 * 60 * 1000));
  let streakDays = 0;
  let startOffset = daySet.has(todayKey) ? 0 : daySet.has(yesterdayKey) ? 1 : -1;

  if (startOffset >= 0) {
    for (let i = startOffset; i < 3650; i += 1) {
      const k = toLocalDateKey(new Date(now.getTime() - i * 24 * 60 * 60 * 1000));
      if (daySet.has(k)) streakDays += 1;
      else break;
    }
  }

  return {
    totalBookmarks: Number(summary.total_bookmarks ?? 0),
    wordBookmarks: Number(summary.word_bookmarks ?? 0),
    grammarBookmarks: Number(summary.grammar_bookmarks ?? 0),
    dueTodayCount: Number(summary.due_today ?? 0),
    reviewedTodayCount: Number(todayLogsRow.cnt ?? 0),
    masteredBookmarksCount: Number(summary.mastered_bookmarks ?? 0),
    masteredVocabCount: Number(masteredVocabRow.cnt ?? 0),
    streakDays,
    dailyHistory,
  };
}

/** 将收藏的生词与语法笔记导出为 Markdown 文档。 */
export function exportBookmarksAsMarkdown(items: BookmarkItem[]): string {
  const words = items.filter((i) => i.kind === 'word');
  const grammars = items.filter((i) => i.kind === 'grammar');
  const lines: string[] = [
    `# SyntaxDesk 生词与语法复习笔记`,
    ``,
    `导出时间：${new Date().toLocaleString('zh-CN')} · 共 ${items.length} 条（单词 ${words.length} / 语法 ${grammars.length}）`,
    ``,
  ];

  /** 按分类追加 Markdown 二级小节。 */
  const appendSection = (heading: string, list: BookmarkItem[]) => {
    if (list.length === 0) return;
    lines.push(`## ${heading}`, ``);
    for (const item of list) {
      const metaParts = [item.phonetic, item.verbInfo].filter(Boolean).join(' · ');
      lines.push(`### ${item.title}${metaParts ? ` \`${metaParts}\`` : ''}`);
      lines.push(``);
      lines.push(item.content.trim());
      if (item.sentenceText) {
        lines.push(``, `> ${item.sentenceText}`);
      }
      if (item.note) {
        lines.push(``, `- **笔记**：${item.note}`);
      }
      lines.push(`- **来源**：《${item.documentTitle}》`, ``);
    }
  };

  appendSection('单词生词', words);
  appendSection('语法与短语', grammars);
  return lines.join('\n');
}

/** 转义技术文本中的 HTML 特殊字符（&、<、>），防止 Anki 在 #html:true 模式下把尖括号解析为标签并吞掉内容。 */
function escapeAnkiHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** 转义 Anki TSV 字段中的制表符与换行符。 */
function escapeAnkiField(raw: string): string {
  return raw
    .replace(/\t/g, ' ')
    .replace(/\r?\n/g, '<br>')
    .trim();
}

/** 将收藏条目导出为带表头指令的 Anki 制表符分隔导入文件。 */
export function exportBookmarksAsAnkiTsv(items: BookmarkItem[]): string {
  const rows: string[] = [
    '#separator:tab',
    '#html:true',
    '#tags column:3',
  ];

  for (const item of items) {
    const frontParts = [`<b>${escapeAnkiHtml(item.title)}</b>`];
    if (item.phonetic) {
      frontParts.push(`<span style="color:#666">${escapeAnkiHtml(item.phonetic)}</span>`);
    }
    if (item.sentenceText) {
      frontParts.push(`<br><br><small>${escapeAnkiHtml(item.sentenceText)}</small>`);
    }

    const backParts = [escapeAnkiHtml(item.content)];
    if (item.verbInfo) backParts.unshift(`[${escapeAnkiHtml(item.verbInfo)}]`);
    if (item.note) backParts.push(`笔记：${escapeAnkiHtml(item.note)}`);
    backParts.push(`来源：《${escapeAnkiHtml(item.documentTitle)}》`);

    const tag = item.kind === 'word' ? 'SyntaxDesk SyntaxDesk::Word' : 'SyntaxDesk SyntaxDesk::Grammar';
    rows.push(
      `${escapeAnkiField(frontParts.join(' '))}\t${escapeAnkiField(backParts.join('\n'))}\t${tag}`
    );
  }

  return rows.join('\n');
}
