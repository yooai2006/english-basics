import { reviewDirection } from './review.ts';
import type {
  Lesson,
  Question,
  ReviewDirection,
  ReviewQuestion,
  SavedAnswer,
  Sentence,
  SentenceQuestion,
  SessionPlan,
  Step,
  Tile,
  Word,
  WordProgressRecord,
  WordQuestion,
} from './types.ts';

const wordGroupSize = 5;
const maxDurationIntervalMs = 120_000;

export function isQuestion(step: Step): step is Question {
  return step.kind === 'review' || step.kind === 'word' || step.kind === 'sentence';
}

export function questionItemId(question: Question): string {
  return question.kind === 'sentence' ? question.sentence.id : question.word.id;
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
): string[] {
  const alternatives = new Map<string, string>();
  const targetMeaning = normalized(word.meaning);
  for (const candidate of group) {
    const meaning = normalized(candidate.meaning);
    if (meaning !== targetMeaning) {
      alternatives.set(meaning, candidate.meaning);
    }
  }
  if (alternatives.size < 3) {
    for (const candidate of lessonWords) {
      const meaning = normalized(candidate.meaning);
      if (meaning !== targetMeaning && !alternatives.has(meaning)) {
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
): { valid: true; correct: boolean } | { valid: false } {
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
  pools: ReviewOptionPools;
  random: () => number;
};

export function buildSessionPlan({
  reviews,
  lesson,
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
  }

  return {
    lesson: lesson
      ? {
          number: lesson.number,
          title: lesson.title,
          wordIds: lesson.words.map((word) => word.id),
          sentenceCount: lesson.sentences.length,
        }
      : null,
    steps,
    retries,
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
  const stageOf = (step: Step): 'review' | 'word' | 'sentence' => {
    if (step.kind === 'review') return 'review';
    if (step.kind === 'study' || step.kind === 'word') return 'word';
    return 'sentence';
  };
  const currentStage = stageOf(currentStep);
  const label = currentStage === 'review' ? '복습' : currentStage === 'word' ? '새 단어' : '문장';
  const stageSteps = queue.filter((step) => stageOf(step) === currentStage);
  const current = queue.slice(0, index + 1).filter((step) => stageOf(step) === currentStage).length;
  return { label, current, total: stageSteps.length };
}
