import { reviewDirection } from './review.ts';
import type {
  GrammarCardStep,
  GrammarQuestionIndex,
  GrammarQuestionStep,
  GrammarUnitIndex,
  Lesson,
  Question,
  ReadingQuestionIndex,
  ReadingQuestionStep,
  ReadingSetIndex,
  ReviewDirection,
  ReviewQuestion,
  SavedAnswer,
  Sentence,
  SentenceQuestion,
  SessionGrammarUnitMeta,
  SessionLessonMeta,
  SessionMode,
  SessionPlan,
  SessionReadingSetMeta,
  SessionVocabPackMeta,
  Step,
  Tile,
  VocabPack,
  Word,
  WordProgressRecord,
  WordQuestion,
} from './types.ts';

const wordGroupSize = 5;
const maxDurationIntervalMs = 120_000;

export function isQuestion(step: Step): step is Question {
  return (
    step.kind === 'review' ||
    step.kind === 'word' ||
    step.kind === 'sentence' ||
    step.kind === 'grammar-question' ||
    step.kind === 'reading-question'
  );
}

export function questionItemId(question: Question): string {
  if (question.kind === 'sentence') return question.sentence.id;
  if (question.kind === 'grammar-question' || question.kind === 'reading-question') {
    return question.questionId;
  }
  return question.word.id;
}

export function makeSlot(round: 0 | 1 | 2, baseKey: string): string {
  return `${round}:${baseKey}`;
}

export function groupWords(words: readonly Word[]): Word[][] {
  const groups: Word[][] = [];
  for (let start = 0; start < words.length; start += wordGroupSize) {
    groups.push(words.slice(start, start + wordGroupSize));
  }
  return groups;
}

export function shuffle<T>(values: readonly T[], random: () => number): T[] {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export const normalized = (text: string): string => text.trim().toLowerCase();

export function wordOptions(
  word: Word,
  group: readonly Word[],
  lessonWords: readonly Word[],
  random: () => number,
  fallbackWords: readonly Word[] = [],
): string[] {
  const alternatives = new Map<string, string>();
  const targetMeaning = normalized(word.meaning);
  const targetEnglish = normalized(word.english);
  for (const candidate of group) {
    const meaning = normalized(candidate.meaning);
    if (meaning !== targetMeaning && normalized(candidate.english) !== targetEnglish) {
      alternatives.set(meaning, candidate.meaning);
    }
  }
  if (alternatives.size < 3) {
    for (const candidate of lessonWords) {
      const meaning = normalized(candidate.meaning);
      if (
        meaning !== targetMeaning &&
        normalized(candidate.english) !== targetEnglish &&
        !alternatives.has(meaning)
      ) {
        alternatives.set(meaning, candidate.meaning);
      }
    }
  }
  if (alternatives.size < 3 && fallbackWords.length > 0) {
    // Lazy partial Fisher-Yates: samples distractors from pack + existing lesson words in O(1) expected steps.
    const swapped = new Map<number, number>();
    for (let i = fallbackWords.length - 1; i >= 0 && alternatives.size < 3; i--) {
      const j = Math.floor(random() * (i + 1));
      const idxJ = swapped.get(j) ?? j;
      if (j !== i) {
        swapped.set(j, swapped.get(i) ?? i);
      }
      const candidate = fallbackWords[idxJ];
      const meaning = normalized(candidate.meaning);
      if (
        meaning !== targetMeaning &&
        normalized(candidate.english) !== targetEnglish &&
        !alternatives.has(meaning)
      ) {
        alternatives.set(meaning, candidate.meaning);
      }
    }
  }
  return shuffle([word.meaning, ...shuffle([...alternatives.values()], random).slice(0, 3)], random);
}

export type ReviewOptionPools = {
  dueWords: readonly Word[];
  learnedWords: readonly Word[];
  allWords: readonly Word[];
};

export function reviewWordOptions(
  word: Word,
  direction: ReviewDirection,
  pools: ReviewOptionPools,
  random: () => number,
): string[] {
  const picked: Word[] = [];
  const usedEnglish = new Set<string>([normalized(word.english)]);
  const usedMeaning = new Set<string>([normalized(word.meaning)]);

  for (const pool of [pools.dueWords, pools.learnedWords, pools.allWords]) {
    if (picked.length >= 3) break;
    if (pool.length === 0) continue;
    // Lazy partial Fisher-Yates: samples uniformly without replacement and stops once 3 distractors are found.
    const swapped = new Map<number, number>();
    for (let i = pool.length - 1; i >= 0 && picked.length < 3; i--) {
      const j = Math.floor(random() * (i + 1));
      const idxJ = swapped.get(j) ?? j;
      if (j !== i) {
        swapped.set(j, swapped.get(i) ?? i);
      }
      const candidate = pool[idxJ];
      const eng = normalized(candidate.english);
      const mean = normalized(candidate.meaning);
      if (usedEnglish.has(eng) || usedMeaning.has(mean)) continue;
      usedEnglish.add(eng);
      usedMeaning.add(mean);
      picked.push(candidate);
    }
  }

  const label = (item: Word) => (direction === 'en-to-ko' ? item.meaning : item.english);
  return shuffle([label(word), ...picked.map(label)], random);
}

export function answerTiles(sentence: Sentence): string[] {
  return sentence.english.trim().replace(/\p{P}+$/u, '').trim().split(/\s+/).slice(1);
}

export function matchesTiles(tiles: readonly Tile[], answer: readonly string[]): boolean {
  return tiles.length === answer.length && tiles.every(({ text }, index) => text === answer[index]);
}

export function shuffleTiles(sentence: Sentence, random: () => number): Tile[] {
  const tiles = sentence.arrangement.tiles.map((text, id) => ({ id, text }));
  const answer = answerTiles(sentence);
  const shuffled = shuffle(tiles, random);
  if (!matchesTiles(shuffled, answer)) return shuffled;

  const firstDifferent = shuffled.findIndex(({ text }) => text !== shuffled[0].text);
  if (firstDifferent < 0) return shuffled;
  const again = shuffle(shuffled, random);
  if (!matchesTiles(again, answer)) return again;

  // Keep the question unsolved even when the random source keeps giving the same order.
  [again[0], again[firstDifferent]] = [again[firstDifferent], again[0]];
  return again;
}

export function expectedChoiceAnswer(question: ReviewQuestion | WordQuestion): string {
  if (question.kind === 'review' && question.direction === 'ko-to-en') {
    return question.word.english;
  }
  return question.word.meaning;
}

export function validateAndGradeAnswer(
  question: Question,
  response: unknown,
  answerKeyLookup?: ReadonlyMap<string, number>,
): { valid: true; correct: boolean; correctIndex?: number } | { valid: false } {
  if (question.kind === 'grammar-question' || question.kind === 'reading-question') {
    if (typeof response !== 'number' || !Number.isInteger(response)) return { valid: false };
    if (response < 0 || response >= question.optionCount) return { valid: false };
    const expected = answerKeyLookup?.get(question.questionId);
    if (
      expected === undefined ||
      !Number.isInteger(expected) ||
      expected < 0 ||
      expected >= question.optionCount
    ) {
      return { valid: false };
    }
    return {
      valid: true,
      correct: response === expected,
      correctIndex: expected,
    };
  }
  if (question.kind === 'review' || question.kind === 'word') {
    if (typeof response !== 'number' || !Number.isInteger(response)) return { valid: false };
    if (response < 0 || response >= question.options.length) return { valid: false };
    return {
      valid: true,
      correct: question.options[response] === expectedChoiceAnswer(question),
    };
  }
  if (!Array.isArray(response) || response.length !== question.tiles.length) {
    return { valid: false };
  }
  const tileById = new Map<number, Tile>(question.tiles.map((tile) => [tile.id, tile]));
  const seen = new Set<number>();
  const ordered: Tile[] = [];
  for (const value of response) {
    if (typeof value !== 'number' || !Number.isInteger(value)) return { valid: false };
    if (seen.has(value)) return { valid: false };
    const tile = tileById.get(value);
    if (!tile) return { valid: false };
    seen.add(value);
    ordered.push(tile);
  }
  return {
    valid: true,
    correct: matchesTiles(ordered, answerTiles(question.sentence)),
  };
}

export type BuildSessionPlanInput = {
  reviews: readonly { progress: WordProgressRecord; word: Word }[];
  lesson: Lesson | null;
  vocabPack?: VocabPack | null;
  pools: ReviewOptionPools;
  random: () => number;
};

export function buildSessionPlan({
  reviews,
  lesson,
  vocabPack = null,
  pools,
  random,
}: BuildSessionPlanInput): SessionPlan {
  const steps: Step[] = [];
  const retries: Record<string, [Question, Question]> = {};

  function addQuestion(baseKey: string, make: (round: 0 | 1 | 2) => Question) {
    const first = make(0);
    steps.push(first);
    retries[baseKey] = [make(1), make(2)];
  }

  for (const { progress, word } of reviews) {
    const direction = reviewDirection(progress.reviewCount);
    const baseKey = `review:${word.id}`;
    addQuestion(baseKey, (round): ReviewQuestion => ({
      kind: 'review',
      slot: makeSlot(round, baseKey),
      baseKey,
      word,
      direction,
      options: reviewWordOptions(word, direction, pools, random),
    }));
  }

  if (lesson) {
    const groups = groupWords(lesson.words);
    const patterns = new Map(lesson.patterns.map((pattern) => [pattern.id, pattern]));
    const explanations = new Map(lesson.explanations.map(({ sentenceId, text }) => [sentenceId, text]));
    const seenPatterns = new Set<string>();

    for (const group of groups) {
      for (const word of group) {
        steps.push({ kind: 'study', word });
      }
      for (const word of shuffle(group, random)) {
        const baseKey = `lesson:${word.id}`;
        addQuestion(baseKey, (round): WordQuestion => ({
          kind: 'word',
          slot: makeSlot(round, baseKey),
          baseKey,
          word,
          options: wordOptions(word, group, lesson.words, random),
        }));
      }
    }

    for (const sentence of lesson.sentences) {
      const pattern = patterns.get(sentence.patternId);
      if (pattern && !seenPatterns.has(pattern.id)) {
        steps.push({ kind: 'pattern', pattern });
        seenPatterns.add(pattern.id);
      }
      const explanation = explanations.get(sentence.id) ?? '';
      const baseKey = `lesson:${sentence.id}`;
      addQuestion(baseKey, (round): SentenceQuestion => ({
        kind: 'sentence',
        slot: makeSlot(round, baseKey),
        baseKey,
        sentence,
        explanation,
        tiles: shuffleTiles(sentence, random),
      }));
    }
  } else if (vocabPack && vocabPack.words.length > 0) {
    const groups = groupWords(vocabPack.words);
    for (const group of groups) {
      for (const word of group) {
        steps.push({ kind: 'study', word });
      }
      for (const word of shuffle(group, random)) {
        const baseKey = `vocab:${word.id}`;
        addQuestion(baseKey, (round): WordQuestion => ({
          kind: 'word',
          slot: makeSlot(round, baseKey),
          baseKey,
          word,
          options: wordOptions(word, group, vocabPack.words, random, pools.allWords),
        }));
      }
    }
  }

  const activeVocabPack = !lesson && vocabPack && vocabPack.words.length > 0 ? vocabPack : null;

  return {
    planVersion: 2,
    lesson: lesson
      ? {
          number: lesson.number,
          title: lesson.title,
          wordIds: lesson.words.map((word) => word.id),
          sentenceCount: lesson.sentences.length,
        }
      : null,
    vocabPack: activeVocabPack
      ? {
          packId: activeVocabPack.packId,
          stage: activeVocabPack.stage,
          topic: activeVocabPack.topic,
          wordIds: activeVocabPack.words.map((word) => word.id),
        }
      : null,
    steps,
    retries,
  };
}

export type GrammarReviewPlanItem = {
  unit: GrammarUnitIndex;
  question: GrammarQuestionIndex;
};

export type BuildGrammarSessionPlanInput = {
  dueReviews: readonly GrammarReviewPlanItem[];
  unit: GrammarUnitIndex | null;
};

export function buildGrammarSessionPlan({
  dueReviews,
  unit,
}: BuildGrammarSessionPlanInput): SessionPlan {
  const steps: Step[] = [];

  for (const { unit: reviewUnit, question } of dueReviews) {
    const baseKey = `grammar-review:${question.id}`;
    const step: GrammarQuestionStep = {
      kind: 'grammar-question',
      slot: makeSlot(0, baseKey),
      baseKey,
      unitId: reviewUnit.unitId,
      questionId: question.id,
      optionCount: question.optionCount,
      grammarTag: question.grammarTag,
      chunk: reviewUnit.chunk,
      isReview: true,
    };
    steps.push(step);
  }

  if (unit) {
    for (const cardId of unit.cardIds) {
      const cardStep: GrammarCardStep = {
        kind: 'grammar-card',
        unitId: unit.unitId,
        cardId,
        chunk: unit.chunk,
      };
      steps.push(cardStep);
    }
    for (const question of unit.questions) {
      const baseKey = `grammar:${question.id}`;
      const questionStep: GrammarQuestionStep = {
        kind: 'grammar-question',
        slot: makeSlot(0, baseKey),
        baseKey,
        unitId: unit.unitId,
        questionId: question.id,
        optionCount: question.optionCount,
        grammarTag: question.grammarTag,
        chunk: unit.chunk,
        isReview: false,
      };
      steps.push(questionStep);
    }
  }

  return {
    planVersion: 3,
    sessionType: 'grammar',
    lesson: null,
    vocabPack: null,
    grammarUnit: unit
      ? {
          unitId: unit.unitId,
          stage: unit.stage,
          title: unit.title,
          grammarTag: unit.grammarTag,
          chunk: unit.chunk,
          cardIds: [...unit.cardIds],
          questionIds: unit.questions.map((q) => q.id),
        }
      : null,
    readingSet: null,
    steps,
    retries: {},
  };
}

export type ReadingReviewPlanItem = {
  set: ReadingSetIndex;
  question: ReadingQuestionIndex;
};

export type BuildReadingSessionPlanInput = {
  dueReviews: readonly ReadingReviewPlanItem[];
  set: ReadingSetIndex | null;
};

export function buildReadingSessionPlan({
  dueReviews,
  set,
}: BuildReadingSessionPlanInput): SessionPlan {
  const steps: Step[] = [];

  for (const { set: reviewSet, question } of dueReviews) {
    const baseKey = `reading-review:${question.id}`;
    const step: ReadingQuestionStep = {
      kind: 'reading-question',
      slot: makeSlot(0, baseKey),
      baseKey,
      setId: reviewSet.setId,
      part: reviewSet.part,
      passageType: reviewSet.passageType,
      questionId: question.id,
      ...(question.blankNumber !== undefined ? { blankNumber: question.blankNumber } : {}),
      questionType: question.questionType,
      optionCount: question.optionCount,
      chunk: reviewSet.chunk,
      isReview: true,
    };
    steps.push(step);
  }

  if (set) {
    const orderedQuestions =
      set.part === 6
        ? [...set.questions].sort((a, b) => (a.blankNumber ?? 0) - (b.blankNumber ?? 0))
        : set.questions;
    for (const question of orderedQuestions) {
      const baseKey = `reading:${question.id}`;
      const questionStep: ReadingQuestionStep = {
        kind: 'reading-question',
        slot: makeSlot(0, baseKey),
        baseKey,
        setId: set.setId,
        part: set.part,
        passageType: set.passageType,
        questionId: question.id,
        ...(question.blankNumber !== undefined ? { blankNumber: question.blankNumber } : {}),
        questionType: question.questionType,
        optionCount: question.optionCount,
        chunk: set.chunk,
        isReview: false,
      };
      steps.push(questionStep);
    }
  }

  return {
    planVersion: 3,
    sessionType: 'reading',
    lesson: null,
    vocabPack: null,
    grammarUnit: null,
    readingSet: set
      ? {
          setId: set.setId,
          part: set.part,
          stage: set.stage,
          passageType: set.passageType,
          chunk: set.chunk,
          questionIds: set.questions.map((q) => q.id),
        }
      : null,
    steps,
    retries: {},
  };
}

type CompactStudyStep = { kind: 'study'; wordId: string };
type CompactWordQuestion = {
  kind: 'word';
  slot: string;
  baseKey: string;
  wordId: string;
  options: string[];
};
type CompactReviewQuestion = {
  kind: 'review';
  slot: string;
  baseKey: string;
  wordId: string;
  direction: ReviewDirection;
  options: string[];
};
type CompactQuestion =
  | CompactReviewQuestion
  | CompactWordQuestion
  | SentenceQuestion
  | GrammarQuestionStep
  | ReadingQuestionStep;
type CompactStep = CompactQuestion | CompactStudyStep | Extract<Step, { kind: 'pattern' }> | GrammarCardStep;

type StoredSessionPlanV2 = {
  planVersion: 2;
  lesson: SessionLessonMeta | null;
  vocabPack: SessionVocabPackMeta | null;
  words: Record<string, Word>;
  steps: CompactStep[];
  retries: Record<string, [CompactQuestion, CompactQuestion]>;
};

type StoredSessionPlanV3 = {
  planVersion: 3;
  sessionType: SessionMode;
  lesson: null;
  vocabPack: null;
  grammarUnit: SessionGrammarUnitMeta | null;
  readingSet: SessionReadingSetMeta | null;
  steps: Step[];
  retries: Record<string, [Question, Question]>;
};

function isV3Plan(plan: SessionPlan): boolean {
  return (
    plan.planVersion === 3 ||
    plan.sessionType === 'grammar' ||
    plan.sessionType === 'reading' ||
    plan.grammarUnit != null ||
    plan.readingSet != null
  );
}

function compactStep(step: Step, words: Record<string, Word>): CompactStep {
  if (step.kind === 'study') {
    words[step.word.id] = step.word;
    return { kind: 'study', wordId: step.word.id };
  }
  if (step.kind === 'word') {
    words[step.word.id] = step.word;
    return {
      kind: 'word',
      slot: step.slot,
      baseKey: step.baseKey,
      wordId: step.word.id,
      options: step.options,
    };
  }
  if (step.kind === 'review') {
    words[step.word.id] = step.word;
    return {
      kind: 'review',
      slot: step.slot,
      baseKey: step.baseKey,
      wordId: step.word.id,
      direction: step.direction,
      options: step.options,
    };
  }
  return step;
}

function hydrateStep(raw: Record<string, unknown>, words: Record<string, Word>): Step {
  if (raw.kind === 'study') {
    const word = (raw.word as Word | undefined) ?? words[raw.wordId as string];
    return { kind: 'study', word };
  }
  if (raw.kind === 'word') {
    const word = (raw.word as Word | undefined) ?? words[raw.wordId as string];
    return {
      kind: 'word',
      slot: raw.slot as string,
      baseKey: raw.baseKey as string,
      word,
      options: raw.options as string[],
    };
  }
  if (raw.kind === 'review') {
    const word = (raw.word as Word | undefined) ?? words[raw.wordId as string];
    return {
      kind: 'review',
      slot: raw.slot as string,
      baseKey: raw.baseKey as string,
      word,
      direction: raw.direction as ReviewDirection,
      options: raw.options as string[],
    };
  }
  return raw as unknown as Step;
}

export function serializeSessionPlan(plan: SessionPlan): string {
  if (isV3Plan(plan)) {
    const storedV3: StoredSessionPlanV3 = {
      planVersion: 3,
      sessionType: plan.sessionType ?? (plan.readingSet ? 'reading' : 'grammar'),
      lesson: null,
      vocabPack: null,
      grammarUnit: plan.grammarUnit ?? null,
      readingSet: plan.readingSet ?? null,
      steps: plan.steps,
      retries: plan.retries,
    };
    return JSON.stringify(storedV3);
  }
  const words: Record<string, Word> = {};
  const steps = plan.steps.map((step) => compactStep(step, words));
  const retries: Record<string, [CompactQuestion, CompactQuestion]> = {};
  for (const [baseKey, [r1, r2]] of Object.entries(plan.retries)) {
    retries[baseKey] = [
      compactStep(r1, words) as CompactQuestion,
      compactStep(r2, words) as CompactQuestion,
    ];
  }
  const stored: StoredSessionPlanV2 = {
    planVersion: 2,
    lesson: plan.lesson,
    vocabPack: plan.vocabPack ?? null,
    words,
    steps,
    retries,
  };
  return JSON.stringify(stored);
}

export function parseSessionPlan(planJson: string): SessionPlan {
  const raw = JSON.parse(planJson) as Record<string, unknown>;
  if (raw.planVersion === 3) {
    const rawSessionType = raw.sessionType;
    const sessionType: SessionMode =
      rawSessionType === 'reading'
        ? 'reading'
        : rawSessionType === 'grammar'
          ? 'grammar'
          : raw.readingSet != null
            ? 'reading'
            : 'grammar';
    return {
      planVersion: 3,
      sessionType,
      lesson: null,
      vocabPack: null,
      grammarUnit: (raw.grammarUnit as SessionGrammarUnitMeta | null | undefined) ?? null,
      readingSet: (raw.readingSet as SessionReadingSetMeta | null | undefined) ?? null,
      steps: Array.isArray(raw.steps) ? (raw.steps as Step[]) : [],
      retries:
        raw.retries && typeof raw.retries === 'object' && !Array.isArray(raw.retries)
          ? (raw.retries as Record<string, [Question, Question]>)
          : {},
    };
  }
  if (raw.planVersion === 2) {
    const words =
      raw.words && typeof raw.words === 'object' && !Array.isArray(raw.words)
        ? (raw.words as Record<string, Word>)
        : {};
    const rawSteps = Array.isArray(raw.steps) ? (raw.steps as Record<string, unknown>[]) : [];
    const steps = rawSteps.map((item) => hydrateStep(item, words));
    const retries: Record<string, [Question, Question]> = {};
    if (raw.retries && typeof raw.retries === 'object' && !Array.isArray(raw.retries)) {
      for (const [baseKey, pair] of Object.entries(raw.retries as Record<string, unknown>)) {
        if (Array.isArray(pair) && pair.length === 2) {
          retries[baseKey] = [
            hydrateStep(pair[0] as Record<string, unknown>, words) as Question,
            hydrateStep(pair[1] as Record<string, unknown>, words) as Question,
          ];
        }
      }
    }
    return {
      planVersion: 2,
      lesson: (raw.lesson as SessionLessonMeta | null | undefined) ?? null,
      vocabPack: (raw.vocabPack as SessionVocabPackMeta | null | undefined) ?? null,
      steps,
      retries,
    };
  }

  // Legacy v1 plan_json (pre-Phase 2b): steps and retries embed full Word objects directly, no vocabPack field.
  return {
    planVersion: 1,
    lesson: (raw.lesson as SessionLessonMeta | null | undefined) ?? null,
    vocabPack: null,
    steps: Array.isArray(raw.steps) ? (raw.steps as Step[]) : [],
    retries:
      raw.retries && typeof raw.retries === 'object' && !Array.isArray(raw.retries)
        ? (raw.retries as Record<string, [Question, Question]>)
        : {},
  };
}

export function findQuestionBySlot(
  plan: SessionPlan,
  slot: string,
): { question: Question; round: 0 | 1 | 2 } | null {
  for (const step of plan.steps) {
    if (isQuestion(step) && step.slot === slot) {
      return { question: step, round: 0 };
    }
  }
  for (const pair of Object.values(plan.retries)) {
    if (pair[0].slot === slot) return { question: pair[0], round: 1 };
    if (pair[1].slot === slot) return { question: pair[1], round: 2 };
  }
  return null;
}

export type AnswerResult = {
  question: Question;
  correct: boolean;
};

export type DerivedProgress = {
  completed: boolean;
  initialCompleted: boolean;
  round: 0 | 1 | 2;
  queue: Step[];
  resumeIndex: number;
  nextQuestion: Question | null;
  expectedSlot: string | null;
  initialResults: AnswerResult[];
  repeatedResults: AnswerResult[];
};

export function deriveSessionProgress(
  plan: SessionPlan,
  answers: readonly SavedAnswer[],
): DerivedProgress {
  const answerMap = new Map<string, SavedAnswer>(answers.map((answer) => [answer.slot, answer]));
  const initialResults: AnswerResult[] = [];
  const repeatedResults: AnswerResult[] = [];

  let firstUnansweredStepIndex = -1;
  let lastAnsweredStepIndex = -1;

  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i];
    if (!isQuestion(step)) continue;
    const saved = answerMap.get(step.slot);
    if (saved) {
      initialResults.push({ question: step, correct: saved.correct });
      lastAnsweredStepIndex = i;
    } else if (firstUnansweredStepIndex === -1) {
      firstUnansweredStepIndex = i;
    }
  }

  if (firstUnansweredStepIndex !== -1) {
    const nextQuestion = plan.steps[firstUnansweredStepIndex] as Question;
    const resumeIndex = lastAnsweredStepIndex === -1 ? 0 : Math.min(lastAnsweredStepIndex + 1, firstUnansweredStepIndex);
    return {
      completed: false,
      initialCompleted: false,
      round: 0,
      queue: plan.steps,
      resumeIndex,
      nextQuestion,
      expectedSlot: nextQuestion.slot,
      initialResults,
      repeatedResults,
    };
  }

  // Round 0 complete -> build Round 1 queue from wrong round-0 questions.
  const round1Queue: Question[] = [];
  for (const result of initialResults) {
    if (!result.correct) {
      const retry = plan.retries[result.question.baseKey]?.[0];
      if (retry) round1Queue.push(retry);
    }
  }

  if (round1Queue.length === 0) {
    return {
      completed: true,
      initialCompleted: true,
      round: 0,
      queue: plan.steps,
      resumeIndex: plan.steps.length,
      nextQuestion: null,
      expectedSlot: null,
      initialResults,
      repeatedResults,
    };
  }

  for (let i = 0; i < round1Queue.length; i++) {
    const question = round1Queue[i];
    const saved = answerMap.get(question.slot);
    if (saved) {
      repeatedResults.push({ question, correct: saved.correct });
    } else {
      return {
        completed: false,
        initialCompleted: true,
        round: 1,
        queue: round1Queue,
        resumeIndex: i,
        nextQuestion: question,
        expectedSlot: question.slot,
        initialResults,
        repeatedResults,
      };
    }
  }

  // Round 1 complete -> build Round 2 queue from wrong round-1 questions.
  const round2Queue: Question[] = [];
  for (const question of round1Queue) {
    const saved = answerMap.get(question.slot);
    if (saved && !saved.correct) {
      const retry = plan.retries[question.baseKey]?.[1];
      if (retry) round2Queue.push(retry);
    }
  }

  if (round2Queue.length === 0) {
    return {
      completed: true,
      initialCompleted: true,
      round: 1,
      queue: round1Queue,
      resumeIndex: round1Queue.length,
      nextQuestion: null,
      expectedSlot: null,
      initialResults,
      repeatedResults,
    };
  }

  for (let i = 0; i < round2Queue.length; i++) {
    const question = round2Queue[i];
    const saved = answerMap.get(question.slot);
    if (saved) {
      repeatedResults.push({ question, correct: saved.correct });
    } else {
      return {
        completed: false,
        initialCompleted: true,
        round: 2,
        queue: round2Queue,
        resumeIndex: i,
        nextQuestion: question,
        expectedSlot: question.slot,
        initialResults,
        repeatedResults,
      };
    }
  }

  return {
    completed: true,
    initialCompleted: true,
    round: 2,
    queue: round2Queue,
    resumeIndex: round2Queue.length,
    nextQuestion: null,
    expectedSlot: null,
    initialResults,
    repeatedResults,
  };
}

export function computeStudyDurationSeconds(
  startedAtMs: number,
  answerTimestampsMs: readonly number[],
): number {
  const sorted = [...answerTimestampsMs].sort((a, b) => a - b);
  let totalMs = 0;
  let prev = startedAtMs;
  for (const timestamp of sorted) {
    const delta = Math.max(0, Math.min(timestamp - prev, maxDurationIntervalMs));
    totalMs += delta;
    if (timestamp > prev) prev = timestamp;
  }
  return Math.round(totalMs / 1000);
}

export type SessionSummary = {
  total: number;
  accuracy: number;
  wrong: Question[];
  stillWrong: Question[];
};

export function summarizeSession(
  plan: SessionPlan,
  answers: readonly SavedAnswer[],
): SessionSummary {
  const { initialResults, repeatedResults } = deriveSessionProgress(plan, answers);
  const wrong = initialResults.filter(({ correct }) => !correct).map(({ question }) => question);
  const lastAttempts = new Map<string, AnswerResult>();
  for (const result of repeatedResults) {
    lastAttempts.set(result.question.baseKey, result);
  }
  const total = initialResults.length;
  return {
    total,
    accuracy: total ? Math.round(((total - wrong.length) / total) * 100) : 0,
    wrong,
    stillWrong: wrong.filter((question) => lastAttempts.get(question.baseKey)?.correct === false),
  };
}

export function stepProgress(
  queue: readonly Step[],
  index: number,
  round: 0 | 1 | 2,
): { label: string; current: number; total: number } {
  if (round > 0) {
    return {
      label: `마무리 · 다시 풀기 ${round}차`,
      current: index + 1,
      total: queue.length,
    };
  }
  const currentStep = queue[index];
  type ProgressStage =
    | 'review'
    | 'word'
    | 'sentence'
    | 'grammar-review'
    | 'grammar-card'
    | 'grammar-question'
    | 'reading-review'
    | 'reading-question';
  const stageOf = (step: Step): ProgressStage => {
    if (step.kind === 'review') return 'review';
    if (step.kind === 'study' || step.kind === 'word') return 'word';
    if (step.kind === 'grammar-card') return 'grammar-card';
    if (step.kind === 'grammar-question') {
      return step.isReview ? 'grammar-review' : 'grammar-question';
    }
    if (step.kind === 'reading-question') {
      return step.isReview ? 'reading-review' : 'reading-question';
    }
    return 'sentence';
  };
  const stageLabel: Record<ProgressStage, string> = {
    review: '복습',
    word: '새 단어',
    sentence: '문장',
    'grammar-review': '문법 복습',
    'grammar-card': '개념 카드',
    'grammar-question': '문법 문제',
    'reading-review': '독해 복습',
    'reading-question': '독해 문제',
  };
  const currentStage = stageOf(currentStep);
  const label = stageLabel[currentStage];
  const stageSteps = queue.filter((step) => stageOf(step) === currentStage);
  const current = queue.slice(0, index + 1).filter((step) => stageOf(step) === currentStage).length;
  return { label, current, total: stageSteps.length };
}

export type ParsedEvidenceQuote = {
  passageIndex: number | null;
  text: string;
};

export type EvidenceSegment = {
  text: string;
  highlighted: boolean;
};

const EVIDENCE_PASSAGE_PREFIX = /^(?:Passage|지문)\s*(\d+)\s*:\s*(.+)$/i;

export function parseEvidenceQuote(quote: string): ParsedEvidenceQuote {
  const trimmed = quote.trim();
  const match = EVIDENCE_PASSAGE_PREFIX.exec(trimmed);
  if (match) {
    const passageNumber = Number(match[1]);
    if (Number.isInteger(passageNumber) && passageNumber >= 1) {
      return {
        passageIndex: passageNumber - 1,
        text: match[2].trim(),
      };
    }
  }
  return { passageIndex: null, text: trimmed };
}

function normalizeWithIndexMap(input: string): {
  lower: string;
  origStarts: number[];
  origEnds: number[];
} {
  let normalizedText = '';
  const origStarts: number[] = [];
  const origEnds: number[] = [];
  let i = 0;
  while (i < input.length) {
    if (/\s/.test(input[i])) {
      const start = i;
      while (i < input.length && /\s/.test(input[i])) i++;
      if (normalizedText.length > 0) {
        normalizedText += ' ';
        origStarts.push(start);
        origEnds.push(i);
      }
    } else {
      normalizedText += input[i].toLowerCase();
      origStarts.push(i);
      origEnds.push(i + 1);
      i++;
    }
  }
  while (normalizedText.endsWith(' ')) {
    normalizedText = normalizedText.slice(0, -1);
    origStarts.pop();
    origEnds.pop();
  }
  return { lower: normalizedText, origStarts, origEnds };
}

export function buildPassageEvidenceSegments(
  body: string,
  passageIndex: number,
  evidenceQuotes: readonly string[],
): EvidenceSegment[] {
  if (!body) return [];
  if (!evidenceQuotes.length) return [{ text: body, highlighted: false }];

  const ranges: { start: number; end: number }[] = [];
  const normalizedBody = normalizeWithIndexMap(body);

  for (const rawQuote of evidenceQuotes) {
    const parsed = parseEvidenceQuote(rawQuote);
    if (parsed.passageIndex !== null && parsed.passageIndex !== passageIndex) continue;
    const normQuote = parsed.text.replace(/\s+/g, ' ').trim().toLowerCase();
    if (!normQuote) continue;

    let searchFrom = 0;
    while (searchFrom <= normalizedBody.lower.length - normQuote.length) {
      const pos = normalizedBody.lower.indexOf(normQuote, searchFrom);
      if (pos === -1) break;
      const start = normalizedBody.origStarts[pos];
      const end = normalizedBody.origEnds[pos + normQuote.length - 1];
      if (start !== undefined && end !== undefined && end > start) {
        ranges.push({ start, end });
      }
      searchFrom = pos + normQuote.length;
    }
  }

  if (ranges.length === 0) return [{ text: body, highlighted: false }];

  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) {
      if (range.end > last.end) last.end = range.end;
    } else {
      merged.push({ ...range });
    }
  }

  const segments: EvidenceSegment[] = [];
  let cursor = 0;
  for (const range of merged) {
    if (range.start > cursor) {
      segments.push({ text: body.slice(cursor, range.start), highlighted: false });
    }
    segments.push({ text: body.slice(range.start, range.end), highlighted: true });
    cursor = range.end;
  }
  if (cursor < body.length) {
    segments.push({ text: body.slice(cursor), highlighted: false });
  }
  return segments;
}

export function passageHasEvidenceMatch(
  body: string,
  passageIndex: number,
  evidenceQuotes: readonly string[],
): boolean {
  return buildPassageEvidenceSegments(body, passageIndex, evidenceQuotes).some(
    (segment) => segment.highlighted,
  );
}
