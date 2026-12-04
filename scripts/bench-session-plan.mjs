import { performance } from 'node:perf_hooks';
import { buildSessionPlan } from '../shared/learning.ts';
import { indexContentWords, selectDueReviews, selectNextLesson } from '../shared/review.ts';
import { canFillReviewOptionsFromDueWords } from '../worker/db.ts';

const WORD_COUNT = 4000;
const WORDS_PER_LESSON = 20;
const LESSON_COUNT = WORD_COUNT / WORDS_PER_LESSON;
const TODAY = '2026-12-01';
const WARMUP_RUNS = 5;
const BENCH_RUNS = 25;

function makeSeededRandom(initialSeed = 1) {
  let seed = initialSeed;
  return () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
}

function makeSyntheticContent() {
  const lessons = [];
  for (let l = 1; l <= LESSON_COUNT; l++) {
    const lessonCode = `L${String(l).padStart(3, '0')}`;
    const words = [];
    for (let w = 1; w <= WORDS_PER_LESSON; w++) {
      const idx = (l - 1) * WORDS_PER_LESSON + w;
      words.push({
        id: `${lessonCode}-W${String(w).padStart(2, '0')}`,
        english: `word${idx}`,
        meaning: `뜻${idx}`,
      });
    }
    lessons.push({
      number: l,
      title: `${l}강`,
      words,
      patterns: [],
      sentences: [],
      explanations: [],
    });
  }
  return { lessons };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const content = makeSyntheticContent();
const completedLessons = new Set(content.lessons.map((l) => l.number));
const dueWordProgress = content.lessons.flatMap((lesson) =>
  lesson.words.map((word, index) => ({
    wordId: word.id,
    stage: index % 4,
    mastered: false,
    nextReviewDay: TODAY,
    reviewCount: index % 2,
  })),
);

function runFullPlan(seed) {
  const contentWords = indexContentWords(content);
  const allWords = [...contentWords.values()];
  const due = selectDueReviews(dueWordProgress, contentWords, TODAY);
  const nextLessonCandidate = selectNextLesson(content.lessons, completedLessons);
  const lessonForSession = due.skipNewLesson ? null : nextLessonCandidate;

  const t0 = performance.now();
  const canFill = canFillReviewOptionsFromDueWords(due.selected, due.allDueWords);
  const t1 = performance.now();

  const plan = buildSessionPlan({
    reviews: due.selected,
    lesson: lessonForSession,
    pools: {
      dueWords: due.allDueWords,
      learnedWords: [],
      allWords,
    },
    random: makeSeededRandom(seed),
  });
  const t2 = performance.now();

  return {
    canFill,
    stepCount: plan.steps.length,
    checkMs: t1 - t0,
    buildMs: t2 - t1,
  };
}

for (let i = 0; i < WARMUP_RUNS; i++) {
  runFullPlan(i + 1);
}

const totalSamples = [];
const checkSamples = [];
const buildSamples = [];
let lastCanFill = false;
let lastStepCount = 0;

for (let i = 0; i < BENCH_RUNS; i++) {
  const start = performance.now();
  const res = runFullPlan(100 + i);
  const totalMs = performance.now() - start;
  totalSamples.push(totalMs);
  checkSamples.push(res.checkMs);
  buildSamples.push(res.buildMs);
  lastCanFill = res.canFill;
  lastStepCount = res.stepCount;
}

console.log(
  `words=${WORD_COUNT} due=${dueWordProgress.length} selected=${lastStepCount} canFill=${lastCanFill} runs=${BENCH_RUNS}`,
);
console.log(`canFillReviewOptionsFromDueWords median: ${median(checkSamples).toFixed(3)} ms`);
console.log(`buildSessionPlan median:                 ${median(buildSamples).toFixed(3)} ms`);
console.log(`total session plan median:               ${median(totalSamples).toFixed(3)} ms`);
