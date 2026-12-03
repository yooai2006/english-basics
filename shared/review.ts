import { addDays } from './date.ts';
import type {
  ContentData,
  Lesson,
  LessonBrief,
  NextReviewInfo,
  ReviewDirection,
  Word,
  WordProgressRecord,
} from './types.ts';

export const REVIEW_INTERVALS = [1, 3, 7, 14, 30] as const;
export const MAX_DAILY_REVIEWS = 80;
export const REVIEW_SECONDS_PER_WORD = 12;
export const NEW_LESSON_MINUTES = 26;

export function reviewDirection(reviewCount: number): ReviewDirection {
  return reviewCount % 2 === 0 ? 'en-to-ko' : 'ko-to-en';
}

export function newWordProgress(wordId: string, learningDay: string): WordProgressRecord {
  return {
    wordId,
    stage: 0,
    mastered: false,
    nextReviewDay: addDays(learningDay, REVIEW_INTERVALS[0]),
    reviewCount: 0,
  };
}

export function applyReviewResult(
  progress: WordProgressRecord,
  correct: boolean,
  learningDay: string,
): WordProgressRecord {
  const nextCount = progress.reviewCount + 1;
  if (!correct) {
    return {
      wordId: progress.wordId,
      stage: 0,
      mastered: false,
      nextReviewDay: addDays(learningDay, REVIEW_INTERVALS[0]),
      reviewCount: nextCount,
    };
  }
  if (progress.stage >= 4) {
    return {
      wordId: progress.wordId,
      stage: 4,
      mastered: true,
      nextReviewDay: null,
      reviewCount: nextCount,
    };
  }
  const nextStage = progress.stage + 1;
  return {
    wordId: progress.wordId,
    stage: nextStage,
    mastered: false,
    nextReviewDay: addDays(learningDay, REVIEW_INTERVALS[nextStage]),
    reviewCount: nextCount,
  };
}

export function indexContentWords(content: ContentData): Map<string, Word> {
  const map = new Map<string, Word>();
  for (const lesson of content.lessons) {
    for (const word of lesson.words) {
      map.set(word.id, word);
    }
  }
  return map;
}

export type DueReviewSelection = {
  totalDueCount: number;
  selected: { progress: WordProgressRecord; word: Word }[];
  allDueWords: Word[];
  skipNewLesson: boolean;
};

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function selectDueReviews(
  wordProgress: readonly WordProgressRecord[],
  contentWords: ReadonlyMap<string, Word>,
  today: string,
): DueReviewSelection {
  const due: { progress: WordProgressRecord; word: Word }[] = [];
  for (const progress of wordProgress) {
    if (progress.mastered || progress.nextReviewDay === null) continue;
    if (progress.nextReviewDay > today) continue;
    const word = contentWords.get(progress.wordId);
    if (!word) continue;
    due.push({ progress, word });
  }
  due.sort((a, b) => {
    const dayDiff = compareAscii(a.progress.nextReviewDay!, b.progress.nextReviewDay!);
    if (dayDiff !== 0) return dayDiff;
    return compareAscii(a.progress.wordId, b.progress.wordId);
  });
  return {
    totalDueCount: due.length,
    selected: due.slice(0, MAX_DAILY_REVIEWS),
    allDueWords: due.map(({ word }) => word),
    skipNewLesson: due.length > MAX_DAILY_REVIEWS,
  };
}

export function selectNextLesson(
  lessons: readonly Lesson[],
  completedLessonNumbers: ReadonlySet<number>,
): Lesson | null {
  const sorted = [...lessons].sort((a, b) => a.number - b.number);
  for (const lesson of sorted) {
    if (!completedLessonNumbers.has(lesson.number)) {
      return lesson;
    }
  }
  return null;
}

export function toLessonBrief(lesson: Lesson): LessonBrief {
  return {
    number: lesson.number,
    title: lesson.title,
    wordCount: lesson.words.length,
    sentenceCount: lesson.sentences.length,
  };
}

export function computeNextReview(
  wordProgress: readonly WordProgressRecord[],
  contentWordIds: ReadonlySet<string>,
  today: string,
  deferDueToTomorrow: boolean,
): NextReviewInfo | null {
  const minPossibleDay = deferDueToTomorrow ? addDays(today, 1) : today;
  let earliestDay: string | null = null;
  const effectiveDays: string[] = [];

  for (const wp of wordProgress) {
    if (wp.mastered || wp.nextReviewDay === null) continue;
    if (!contentWordIds.has(wp.wordId)) continue;
    const effective = wp.nextReviewDay < minPossibleDay ? minPossibleDay : wp.nextReviewDay;
    effectiveDays.push(effective);
    if (earliestDay === null || effective < earliestDay) {
      earliestDay = effective;
    }
  }

  if (earliestDay === null) return null;
  let count = 0;
  for (const day of effectiveDays) {
    if (day === earliestDay) count++;
  }
  return { day: earliestDay, count: Math.min(count, MAX_DAILY_REVIEWS) };
}

export function estimateStudySeconds(reviewCount: number, hasLesson: boolean): number {
  return reviewCount * REVIEW_SECONDS_PER_WORD + (hasLesson ? NEW_LESSON_MINUTES * 60 : 0);
}
