import { addDays } from './date.ts';
import type {
  ContentData,
  GrammarUnitBrief,
  GrammarUnitIndex,
  ItemProgressRecord,
  ItemSkill,
  Lesson,
  LessonBrief,
  NextReviewInfo,
  ReadingPassageType,
  ReadingSetBrief,
  ReadingSetIndex,
  ReviewDirection,
  VocabPack,
  VocabPackBrief,
  Word,
  WordProgressRecord,
} from './types.ts';

export const REVIEW_INTERVALS = [1, 3, 7, 14, 30] as const;
export const CORE_LESSON_COUNT = 20;
export const MAX_DAILY_REVIEWS = 80;
export const MAX_DAILY_ITEM_REVIEWS = 10;
export const REVIEW_SECONDS_PER_WORD = 12;
export const NEW_LESSON_MINUTES = 26;
export const NEW_VOCAB_SECONDS_PER_WORD = 45;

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

export function indexLessonWords(content: ContentData): Map<string, Word> {
  const map = new Map<string, Word>();
  for (const lesson of content.lessons) {
    for (const word of lesson.words) {
      map.set(word.id, word);
    }
  }
  return map;
}

export function indexContentWords(content: ContentData): Map<string, Word> {
  const map = indexLessonWords(content);
  for (const pack of content.vocabPacks ?? []) {
    for (const word of pack.words) {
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
  let isSorted = true;
  let prevDay = '';
  let prevId = '';
  for (const progress of wordProgress) {
    if (progress.mastered || progress.nextReviewDay === null) continue;
    if (progress.nextReviewDay > today) continue;
    const word = contentWords.get(progress.wordId);
    if (!word) continue;
    const day = progress.nextReviewDay;
    const id = progress.wordId;
    if (due.length > 0 && (day < prevDay || (day === prevDay && id < prevId))) {
      isSorted = false;
    }
    prevDay = day;
    prevId = id;
    due.push({ progress, word });
  }
  if (!isSorted) {
    due.sort((a, b) => {
      const dayDiff = compareAscii(a.progress.nextReviewDay!, b.progress.nextReviewDay!);
      if (dayDiff !== 0) return dayDiff;
      return compareAscii(a.progress.wordId, b.progress.wordId);
    });
  }
  return {
    totalDueCount: due.length,
    selected: due.slice(0, MAX_DAILY_REVIEWS),
    allDueWords: due.map(({ word }) => word),
    skipNewLesson: due.length > MAX_DAILY_REVIEWS,
  };
}

export function hasCompletedCoreLessons(completedLessonNumbers: ReadonlySet<number>): boolean {
  for (let lessonNumber = 1; lessonNumber <= CORE_LESSON_COUNT; lessonNumber++) {
    if (!completedLessonNumbers.has(lessonNumber)) {
      return false;
    }
  }
  return true;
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

export function selectNextVocabPack(
  packs: readonly VocabPack[],
  completedPackIds: ReadonlySet<string>,
): VocabPack | null {
  const sorted = [...packs].sort((a, b) => compareAscii(a.packId, b.packId));
  for (const pack of sorted) {
    if (pack.words.length > 0 && !completedPackIds.has(pack.packId)) {
      return pack;
    }
  }
  return null;
}

export type ResolvedVocabPackSelection = {
  autoExemptPacks: VocabPack[];
  nextPack: VocabPack | null;
};

function isSortedByPackId(packs: readonly VocabPack[]): boolean {
  for (let i = 1; i < packs.length; i++) {
    if (packs[i - 1].packId > packs[i].packId) return false;
  }
  return true;
}

export function selectNextVocabPackWithExemptions(
  packs: readonly VocabPack[],
  completedPackIds: ReadonlySet<string>,
  existingLegacyWordIds: ReadonlySet<string>,
): ResolvedVocabPackSelection {
  const ordered = isSortedByPackId(packs)
    ? packs
    : [...packs].sort((a, b) => compareAscii(a.packId, b.packId));
  const autoExemptPacks: VocabPack[] = [];
  for (const pack of ordered) {
    if (pack.words.length === 0 || completedPackIds.has(pack.packId)) {
      continue;
    }
    if (existingLegacyWordIds.size === 0) {
      return { autoExemptPacks, nextPack: pack };
    }
    const remainingWords = pack.words.filter(
      (word) => !word.legacyWordId || !existingLegacyWordIds.has(word.legacyWordId),
    );
    if (remainingWords.length === 0) {
      autoExemptPacks.push(pack);
      continue;
    }
    return {
      autoExemptPacks,
      nextPack: remainingWords.length === pack.words.length ? pack : { ...pack, words: remainingWords },
    };
  }
  return { autoExemptPacks, nextPack: null };
}

export function toVocabPackBrief(
  pack: VocabPack,
  wordCount: number = pack.words.length,
): VocabPackBrief {
  return {
    packId: pack.packId,
    stage: pack.stage,
    topic: pack.topic,
    wordCount,
  };
}

export function formatVocabStageLabel(stage: number): string {
  switch (stage) {
    case 2:
      return '1단계(500 목표)';
    case 3:
      return '2단계(700 목표)';
    case 4:
      return '3단계(850 목표)';
    case 5:
      return '4단계(실전 마무리)';
    default:
      return `${stage}단계`;
  }
}

export function formatVocabPackLabel(pack: Pick<VocabPackBrief, 'packId' | 'stage'>): string {
  return `단어 팩 ${pack.packId} · ${formatVocabStageLabel(pack.stage)}`;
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

export function applyItemReviewResult(
  existing: ItemProgressRecord | null,
  itemId: string,
  skill: ItemSkill,
  tag: string,
  correct: boolean,
  answerDay: string,
  answeredAt: number,
): ItemProgressRecord | null {
  if (!existing) {
    if (correct) return null;
    return {
      itemId,
      skill,
      tag,
      attempts: 1,
      correctCount: 0,
      reviewStage: 0,
      mastered: false,
      nextReviewDay: addDays(answerDay, REVIEW_INTERVALS[0]),
      lastAnsweredAt: answeredAt,
    };
  }
  const attempts = existing.attempts + 1;
  if (!correct) {
    return {
      itemId: existing.itemId,
      skill: existing.skill,
      tag,
      attempts,
      correctCount: existing.correctCount,
      reviewStage: 0,
      mastered: false,
      nextReviewDay: addDays(answerDay, REVIEW_INTERVALS[0]),
      lastAnsweredAt: answeredAt,
    };
  }
  const correctCount = existing.correctCount + 1;
  if (existing.nextReviewDay !== null && answerDay < existing.nextReviewDay) {
    return {
      itemId: existing.itemId,
      skill: existing.skill,
      tag,
      attempts,
      correctCount,
      reviewStage: existing.reviewStage,
      mastered: existing.mastered,
      nextReviewDay: existing.nextReviewDay,
      lastAnsweredAt: answeredAt,
    };
  }
  if (existing.reviewStage >= REVIEW_INTERVALS.length - 1) {
    return {
      itemId: existing.itemId,
      skill: existing.skill,
      tag,
      attempts,
      correctCount,
      reviewStage: REVIEW_INTERVALS.length - 1,
      mastered: true,
      nextReviewDay: null,
      lastAnsweredAt: answeredAt,
    };
  }
  const nextStage = existing.reviewStage + 1;
  return {
    itemId: existing.itemId,
    skill: existing.skill,
    tag,
    attempts,
    correctCount,
    reviewStage: nextStage,
    mastered: false,
    nextReviewDay: addDays(answerDay, REVIEW_INTERVALS[nextStage]),
    lastAnsweredAt: answeredAt,
  };
}

export function compareGrammarUnits(a: GrammarUnitIndex, b: GrammarUnitIndex): number {
  return compareAscii(a.unitId, b.unitId);
}

export function selectNextGrammarUnit(
  units: readonly GrammarUnitIndex[],
  completedUnitIds: ReadonlySet<string>,
): GrammarUnitIndex | null {
  const sorted = [...units].sort(compareGrammarUnits);
  for (const unit of sorted) {
    if (unit.questions.length > 0 && !completedUnitIds.has(unit.unitId)) {
      return unit;
    }
  }
  return null;
}

export function compareReadingSets(a: ReadingSetIndex, b: ReadingSetIndex): number {
  if (a.stage !== b.stage) return a.stage - b.stage;
  if (a.part !== b.part) return a.part - b.part;
  return compareAscii(a.setId, b.setId);
}

export function selectNextReadingSet(
  sets: readonly ReadingSetIndex[],
  completedSetIds: ReadonlySet<string>,
): ReadingSetIndex | null {
  const sorted = [...sets].sort(compareReadingSets);
  for (const set of sorted) {
    if (set.questions.length > 0 && !completedSetIds.has(set.setId)) {
      return set;
    }
  }
  return null;
}

export type DueItemReviewSelection<T> = {
  totalDueCount: number;
  selected: { progress: ItemProgressRecord; entry: T }[];
};

export function selectDueItemReviews<T>(
  items: readonly ItemProgressRecord[],
  skill: ItemSkill,
  lookup: ReadonlyMap<string, T>,
  today: string,
  excludeIds?: ReadonlySet<string>,
): DueItemReviewSelection<T> {
  const due: { progress: ItemProgressRecord; entry: T }[] = [];
  for (const item of items) {
    if (item.skill !== skill || item.mastered || item.nextReviewDay === null) continue;
    if (item.nextReviewDay > today) continue;
    if (excludeIds && excludeIds.has(item.itemId)) continue;
    const entry = lookup.get(item.itemId);
    if (!entry) continue;
    due.push({ progress: item, entry });
  }
  due.sort((a, b) => {
    const dayDiff = compareAscii(a.progress.nextReviewDay!, b.progress.nextReviewDay!);
    if (dayDiff !== 0) return dayDiff;
    return compareAscii(a.progress.itemId, b.progress.itemId);
  });
  return {
    totalDueCount: due.length,
    selected: due.slice(0, MAX_DAILY_ITEM_REVIEWS),
  };
}

export function toGrammarUnitBrief(unit: GrammarUnitIndex): GrammarUnitBrief {
  return {
    unitId: unit.unitId,
    stage: unit.stage,
    title: unit.title,
    grammarTag: unit.grammarTag,
    cardCount: unit.cardIds.length,
    questionCount: unit.questions.length,
  };
}

export function toReadingSetBrief(set: ReadingSetIndex): ReadingSetBrief {
  return {
    setId: set.setId,
    part: set.part,
    stage: set.stage,
    passageType: set.passageType,
    questionCount: set.questions.length,
  };
}

export function formatGrammarUnitLabel(unit: Pick<GrammarUnitBrief, 'unitId' | 'stage'>): string {
  return `문법 ${unit.unitId} · ${formatVocabStageLabel(unit.stage)}`;
}

export function formatReadingPassageTypeLabel(passageType: ReadingPassageType): string {
  switch (passageType) {
    case 'double':
      return '이중 지문';
    case 'triple':
      return '삼중 지문';
    default:
      return '단일 지문';
  }
}

export function formatReadingSetLabel(
  set: Pick<ReadingSetBrief, 'setId' | 'part' | 'stage' | 'passageType'>,
): string {
  const partLabel =
    set.part === 6
      ? 'Part 6'
      : `Part 7 (${formatReadingPassageTypeLabel(set.passageType)})`;
  return `독해 ${set.setId} · ${partLabel} · ${formatVocabStageLabel(set.stage)}`;
}

export function estimateStudySeconds(
  reviewCount: number,
  hasLesson: boolean,
  vocabPackWordCount: number = 0,
): number {
  return (
    reviewCount * REVIEW_SECONDS_PER_WORD +
    (hasLesson ? NEW_LESSON_MINUTES * 60 : vocabPackWordCount * NEW_VOCAB_SECONDS_PER_WORD)
  );
}
