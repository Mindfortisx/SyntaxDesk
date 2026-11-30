import type { IntervalPreview, ReviewRating } from './types.js';

/** 卡片当前的 SM-2 记忆状态输入。 */
interface Sm2StateInput {
  srsInterval: number;
  srsRepetitions: number;
  srsEase: number;
  srsLapses: number;
}

/** 经 SM-2 调度计算后的下一次记忆状态输出。 */
interface Sm2StateOutput extends Sm2StateInput {
  srsNextReviewAt: string;
  srsLastReviewedAt: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const TEN_MIN_MS = 10 * 60 * 1000;

/** 根据用户自评等级计算卡片下一次 SM-2 间隔、难度系数与复习时间。 */
export function computeSm2NextState(
  current: Sm2StateInput,
  rating: ReviewRating,
  now = new Date()
): Sm2StateOutput {
  const ease = Number.isFinite(current.srsEase) ? current.srsEase : 2.5;
  const rep = Math.max(0, Math.floor(current.srsRepetitions || 0));
  const interval = Math.max(0, Math.floor(current.srsInterval || 0));
  const lapses = Math.max(0, Math.floor(current.srsLapses || 0));
  const nowIso = now.toISOString();

  if (rating === 'again') {
    return {
      srsRepetitions: 0,
      srsInterval: 0,
      srsEase: Math.max(1.3, Number((ease - 0.2).toFixed(2))),
      srsLapses: lapses + 1,
      srsLastReviewedAt: nowIso,
      srsNextReviewAt: new Date(now.getTime() + TEN_MIN_MS).toISOString(),
    };
  }

  let nextInterval = 1;
  let nextEase = ease;

  if (rating === 'hard') {
    nextInterval = rep === 0 ? 1 : rep === 1 ? 3 : Math.max(1, Math.round(interval * 1.2));
    nextEase = Math.max(1.3, Number((ease - 0.15).toFixed(2)));
  } else if (rating === 'good') {
    nextInterval = rep === 0 ? 1 : rep === 1 ? 6 : Math.max(1, Math.round(interval * ease));
  } else {
    // easy
    nextInterval = rep === 0 ? 4 : rep === 1 ? 10 : Math.max(2, Math.round(interval * ease * 1.3));
    nextEase = Math.min(3.0, Number((ease + 0.15).toFixed(2)));
  }

  return {
    srsRepetitions: rep + 1,
    srsInterval: nextInterval,
    srsEase: nextEase,
    srsLapses: lapses,
    srsLastReviewedAt: nowIso,
    srsNextReviewAt: new Date(now.getTime() + nextInterval * DAY_MS).toISOString(),
  };
}

/** 将间隔天数格式化为中文可读倒计时标签。 */
function formatIntervalDaysLabel(days: number): string {
  if (days <= 0) return '10 分钟后';
  if (days === 1) return '1 天后';
  if (days < 30) return `${days} 天后`;
  const months = Math.round((days / 30) * 10) / 10;
  return `${months} 个月后`;
}

/** 生成卡片四个复习评分按钮各自对应的下次复习间隔预览。 */
export function getIntervalPreview(current: Sm2StateInput, now = new Date()): IntervalPreview {
  return {
    again: formatIntervalDaysLabel(computeSm2NextState(current, 'again', now).srsInterval),
    hard: formatIntervalDaysLabel(computeSm2NextState(current, 'hard', now).srsInterval),
    good: formatIntervalDaysLabel(computeSm2NextState(current, 'good', now).srsInterval),
    easy: formatIntervalDaysLabel(computeSm2NextState(current, 'easy', now).srsInterval),
  };
}
