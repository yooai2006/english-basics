import { performance } from 'node:perf_hooks';
import {
  buildSessionPlan,
  parseSessionPlan,
  serializeSessionPlan,
} from '../shared/learning.ts';
import {
  hasCompletedCoreLessons,
  indexContentWords,
  selectDueReviews,
  selectNextLesson,
  selectNextVocabPackWithExemptions,
} from '../shared/review.ts';
import { canFillReviewOptionsFromDueWords, startOrResumeSession } from '../worker/db.ts';

const LESSON_COUNT = 20;
const WORDS_PER_LESSON = 15;
const PACK_COUNT = 185;
const WORDS_PER_PACK = 20;
const WORD_COUNT = LESSON_COUNT * WORDS_PER_LESSON + PACK_COUNT * WORDS_PER_PACK; // 4,000
const TODAY = '2026-12-01';
const NOW_MS = Date.UTC(2026, 11, 1, 1, 0, 0); // 2026-12-01 10:00 KST
const WARMUP_RUNS = 5;
const BENCH_RUNS = 31;
const MAX_MEDIAN_MS = 5.0;

function makeSeededRandom(initialSeed = 1) {
  let seed = initialSeed;
  return () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
}

function makeSyntheticContent() {
  const lessons = [];
  const lessonWordIds = [];
  let idx = 0;
  for (let l = 1; l <= LESSON_COUNT; l++) {
    const lessonCode = `L${String(l).padStart(2, '0')}`;
    const words = [];
    for (let w = 1; w <= WORDS_PER_LESSON; w++) {
      idx++;
      const id = `${lessonCode}-W${String(w).padStart(2, '0')}`;
      lessonWordIds.push(id);
      words.push({
        id,
        english: `word${idx}`,
        partOfSpeech: '명사',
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

  const vocabPacks = [];
  for (let p = 1; p <= PACK_COUNT; p++) {
    const packId = `V${String(p).padStart(3, '0')}`;
    const stage = p <= 45 ? 2 : p <= 115 ? 3 : 4;
    const words = [];
    for (let w = 1; w <= WORDS_PER_PACK; w++) {
      idx++;
      // V184: all 20 words linked to legacyWordIds (fully exempt when user completed core lessons)
      // V185: first 5 words linked to legacyWordIds (partially exempt: 15 remaining)
      let legacyWordId = null;
      if (p === PACK_COUNT - 1) {
        legacyWordId = lessonWordIds[w - 1];
      } else if (p === PACK_COUNT && w <= 5) {
        legacyWordId = lessonWordIds[WORDS_PER_PACK + w - 1];
      }
      words.push({
        id: `${packId}-W${String(w).padStart(2, '0')}`,
        english: `word${idx}`,
        partOfSpeech: '명사',
        meaning: `뜻${idx}`,
        collocation: `use word${idx}`,
        example: {
          en: `The team checked word${idx} before the meeting.`,
          ko: `팀은 회의 전에 뜻${idx} 항목을 확인했다.`,
        },
        legacyWordId,
        audioKey: `vocab/${packId}-W${String(w).padStart(2, '0')}.mp3`,
      });
    }
    vocabPacks.push({
      packId,
      stage,
      topic: `주제 ${p}`,
      words,
    });
  }

  return {
    content: { lessons, vocabPacks },
    exemptLegacyIds: lessonWordIds.slice(0, WORDS_PER_PACK + 5),
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const { content, exemptLegacyIds } = makeSyntheticContent();
const contentWordsCached = indexContentWords(content);
const allWordsCached = [...contentWordsCached.values()];
const completedLessons = new Set(content.lessons.map((l) => l.number));
const completedLessonRows = content.lessons.map((l) => ({
  lesson_number: l.number,
  completed_at: 1000 + l.number,
}));

const completedThroughV183 = new Set(
  content.vocabPacks.slice(0, PACK_COUNT - 2).map((p) => p.packId),
);
const completedThroughV184 = new Set(
  content.vocabPacks.slice(0, PACK_COUNT - 1).map((p) => p.packId),
);

const allContentWordIds = [
  ...content.lessons.flatMap((lesson) => lesson.words.map((word) => word.id)),
  ...content.vocabPacks.flatMap((pack) => pack.words.map((word) => word.id)),
];

function makeDueProgress(wordIds) {
  return wordIds.map((wordId, index) => ({
    wordId,
    stage: index % 4,
    mastered: false,
    nextReviewDay: TODAY,
    reviewCount: index % 2,
  }));
}

function toDueDbRows(dueProgress) {
  return dueProgress.map((wp) => ({
    word_id: wp.wordId,
    stage: wp.stage,
    mastered: wp.mastered ? 1 : 0,
    next_review_day: wp.nextReviewDay,
    review_count: wp.reviewCount,
  }));
}

const backlogDueProgress = makeDueProgress(allContentWordIds);
const normalDueProgress = makeDueProgress(allContentWordIds.slice(0, 80));
const scarceDueProgress = makeDueProgress(allContentWordIds.slice(0, 2));
const learnedWordIdRows = allContentWordIds.map((word_id) => ({ word_id }));
const exemptLegacyIdSet = new Set(exemptLegacyIds);

function createMemoryD1({ dueRows, completedPacksSet, legacyWordIds, learnedRows }) {
  const vocabUnitRows = [...completedPacksSet].map((unit_id) => ({
    unit_type: 'vocab',
    unit_id,
    stage: 2,
    completed_at: 2000,
  }));
  const legacyRows = legacyWordIds.map((word_id) => ({ word_id }));
  const snapshotResults = [
    { results: [], success: true }, // sessions
    { results: [], success: true }, // answers
    { results: dueRows, success: true }, // dueWordRows
    { results: [{ count: 0 }], success: true }, // masteredCount
    { results: [], success: true }, // nextFutureReview
    { results: completedLessonRows, success: true }, // lessonRows
    { results: [{ revision: 10 }], success: true }, // user_sync
    { results: [{ has_records: 1 }], success: true }, // has_records
    { results: vocabUnitRows, success: true }, // unit_progress
    { results: [], success: true }, // dueItemProgress
    { results: legacyRows, success: true }, // existingLegacyWordIds
  ];

  let batchCall = 0;
  const stats = { learnedQueries: 0, autoExemptInserts: 0 };

  function makeStatement(sql) {
    const stmt = {
      sql,
      bind() {
        return stmt;
      },
      async first() {
        return null;
      },
      async all() {
        if (sql.includes('FROM word_progress')) {
          stats.learnedQueries++;
          return { results: learnedRows, success: true };
        }
        return { results: [], success: true };
      },
      async run() {
        return { results: [], success: true };
      },
    };
    return stmt;
  }

  const db = {
    prepare(sql) {
      return makeStatement(sql);
    },
    async batch(statements) {
      batchCall++;
      if (batchCall === 1) {
        return snapshotResults;
      }
      for (const stmt of statements) {
        if (stmt.sql && stmt.sql.includes('INSERT INTO unit_progress')) {
          stats.autoExemptInserts++;
        }
      }
      return statements.map((_, index) => ({
        results: index === statements.length - 1 ? [{ created: 1 }] : [],
        success: true,
      }));
    },
    async exec() {
      return { count: 0, duration: 0 };
    },
  };

  return { db, stats };
}

function runPlanScenario({ dueWordProgress, completedVocabPacks, existingLegacyIds, learnedWordIds }, seed) {
  const due = selectDueReviews(dueWordProgress, contentWordsCached, TODAY);
  const nextLessonCandidate = selectNextLesson(content.lessons, completedLessons);
  const vocabSelection =
    nextLessonCandidate === null && hasCompletedCoreLessons(completedLessons)
      ? selectNextVocabPackWithExemptions(content.vocabPacks, completedVocabPacks, existingLegacyIds)
      : { autoExemptPacks: [], nextPack: null };
  const lessonForSession = due.skipNewLesson ? null : nextLessonCandidate;
  const vocabPackForSession = due.skipNewLesson ? null : vocabSelection.nextPack;

  const t0 = performance.now();
  const canFill = canFillReviewOptionsFromDueWords(due.selected, due.allDueWords);
  const learnedWords = [];
  if (!canFill) {
    for (const wordId of learnedWordIds) {
      const word = contentWordsCached.get(wordId);
      if (word) learnedWords.push(word);
    }
  }
  const t1 = performance.now();

  const plan = buildSessionPlan({
    reviews: due.selected,
    lesson: lessonForSession,
    vocabPack: vocabPackForSession,
    pools: {
      dueWords: due.allDueWords,
      learnedWords,
      allWords: allWordsCached,
    },
    random: makeSeededRandom(seed),
  });
  const t2 = performance.now();

  const serialized = serializeSessionPlan(plan);
  const parsed = parseSessionPlan(serialized);
  const t3 = performance.now();

  return {
    canFill,
    stepCount: parsed.steps.length,
    packId: parsed.vocabPack?.packId ?? null,
    packWordCount: parsed.vocabPack?.wordIds.length ?? 0,
    autoExemptCount: vocabSelection.autoExemptPacks.length,
    planBytes: serialized.length,
    checkMs: t1 - t0,
    buildMs: t2 - t1,
    codecMs: t3 - t2,
  };
}

function benchmarkPlan(label, input) {
  for (let i = 0; i < WARMUP_RUNS; i++) {
    runPlanScenario(input, i + 1);
  }
  const totalSamples = [];
  const checkSamples = [];
  const buildSamples = [];
  const codecSamples = [];
  let last = null;

  for (let i = 0; i < BENCH_RUNS; i++) {
    const start = performance.now();
    const res = runPlanScenario(input, 100 + i);
    const totalMs = performance.now() - start;
    totalSamples.push(totalMs);
    checkSamples.push(res.checkMs);
    buildSamples.push(res.buildMs);
    codecSamples.push(res.codecMs);
    last = res;
  }

  const totalMedian = median(totalSamples);
  console.log(
    `[plan:${label}] words=${WORD_COUNT} due=${input.dueWordProgress.length} steps=${last.stepCount} pack=${last.packId ?? 'none'}(${last.packWordCount}) exemptSkipped=${last.autoExemptCount} planBytes=${last.planBytes} canFill=${last.canFill} runs=${BENCH_RUNS}`,
  );
  console.log(`  canFill(+learned map) median:        ${median(checkSamples).toFixed(3)} ms`);
  console.log(`  buildSessionPlan median:             ${median(buildSamples).toFixed(3)} ms`);
  console.log(`  serialize+parse plan_json v2 median: ${median(codecSamples).toFixed(3)} ms`);
  console.log(`  total session plan median:           ${totalMedian.toFixed(3)} ms`);
  return { totalMedian, last };
}

async function benchmarkWorkerStart(label, input) {
  const dueRows = toDueDbRows(input.dueWordProgress);
  const legacyWordIds = [...input.existingLegacyIds];

  for (let i = 0; i < WARMUP_RUNS; i++) {
    const { db } = createMemoryD1({
      dueRows,
      completedPacksSet: input.completedVocabPacks,
      legacyWordIds,
      learnedRows: learnedWordIdRows,
    });
    await startOrResumeSession(db, 'bench-user', content, NOW_MS, makeSeededRandom(i + 1));
  }

  const totalSamples = [];
  let lastResult = null;
  let lastStats = null;

  for (let i = 0; i < BENCH_RUNS; i++) {
    const { db, stats } = createMemoryD1({
      dueRows,
      completedPacksSet: input.completedVocabPacks,
      legacyWordIds,
      learnedRows: learnedWordIdRows,
    });
    const start = performance.now();
    const res = await startOrResumeSession(
      db,
      'bench-user',
      content,
      NOW_MS,
      makeSeededRandom(200 + i),
    );
    const totalMs = performance.now() - start;
    totalSamples.push(totalMs);
    lastResult = res;
    lastStats = stats;
  }

  if (lastResult?.kind !== 'ok' || !lastResult.state.session) {
    throw new Error(`Worker start benchmark ${label} failed to create session`);
  }

  const totalMedian = median(totalSamples);
  const session = lastResult.state.session;
  console.log(
    `[worker-start:${label}] words=${WORD_COUNT} due=${input.dueWordProgress.length} steps=${session.plan.steps.length} pack=${session.plan.vocabPack?.packId ?? 'none'}(${session.plan.vocabPack?.wordIds.length ?? 0}) learnedQueries=${lastStats.learnedQueries} autoExemptWrites=${lastStats.autoExemptInserts} runs=${BENCH_RUNS}`,
  );
  console.log(`  startOrResumeSession (memory D1) median: ${totalMedian.toFixed(3)} ms`);
  return { totalMedian, session, stats: lastStats };
}

const scenarios = [
  {
    label: 'backlog-4000',
    input: {
      dueWordProgress: backlogDueProgress,
      completedVocabPacks: completedThroughV183,
      existingLegacyIds: new Set(),
      learnedWordIds: allContentWordIds,
    },
    expectCanFill: true,
    expectLearnedQueries: 0,
    expectPackId: null,
    expectPackWords: 0,
    expectAutoExempt: 0,
  },
  {
    label: 'reviews80+pack20',
    input: {
      dueWordProgress: normalDueProgress,
      completedVocabPacks: completedThroughV184,
      existingLegacyIds: new Set(),
      learnedWordIds: allContentWordIds,
    },
    expectCanFill: true,
    expectLearnedQueries: 0,
    expectPackId: 'V185',
    expectPackWords: 20,
    expectAutoExempt: 0,
  },
  {
    label: 'scarce-reviews+exempt-pack',
    input: {
      dueWordProgress: scarceDueProgress,
      completedVocabPacks: completedThroughV183,
      existingLegacyIds: exemptLegacyIdSet,
      learnedWordIds: allContentWordIds,
    },
    expectCanFill: false,
    expectLearnedQueries: 1,
    expectPackId: 'V185',
    expectPackWords: 15,
    expectAutoExempt: 1,
  },
];

const results = [];
for (const scenario of scenarios) {
  const planRes = benchmarkPlan(scenario.label, scenario.input);
  if (planRes.last.canFill !== scenario.expectCanFill) {
    throw new Error(`${scenario.label}: expected canFill=${scenario.expectCanFill}, got ${planRes.last.canFill}`);
  }
  if (planRes.last.packId !== scenario.expectPackId || planRes.last.packWordCount !== scenario.expectPackWords) {
    throw new Error(
      `${scenario.label}: expected pack ${scenario.expectPackId}(${scenario.expectPackWords}), got ${planRes.last.packId}(${planRes.last.packWordCount})`,
    );
  }
  if (planRes.last.autoExemptCount !== scenario.expectAutoExempt) {
    throw new Error(
      `${scenario.label}: expected autoExemptCount=${scenario.expectAutoExempt}, got ${planRes.last.autoExemptCount}`,
    );
  }

  const workerRes = await benchmarkWorkerStart(scenario.label, scenario.input);
  if (workerRes.stats.learnedQueries !== scenario.expectLearnedQueries) {
    throw new Error(
      `worker:${scenario.label}: expected learnedQueries=${scenario.expectLearnedQueries}, got ${workerRes.stats.learnedQueries}`,
    );
  }
  if (
    (workerRes.session.plan.vocabPack?.packId ?? null) !== scenario.expectPackId ||
    (workerRes.session.plan.vocabPack?.wordIds.length ?? 0) !== scenario.expectPackWords
  ) {
    throw new Error(
      `worker:${scenario.label}: expected pack ${scenario.expectPackId}(${scenario.expectPackWords}), got ${workerRes.session.plan.vocabPack?.packId}(${workerRes.session.plan.vocabPack?.wordIds.length})`,
    );
  }
  if (workerRes.stats.autoExemptInserts !== scenario.expectAutoExempt) {
    throw new Error(
      `worker:${scenario.label}: expected autoExemptInserts=${scenario.expectAutoExempt}, got ${workerRes.stats.autoExemptInserts}`,
    );
  }

  results.push({
    label: scenario.label,
    planMs: planRes.totalMedian,
    workerMs: workerRes.totalMedian,
  });
}

const failures = results.filter((r) => r.planMs > MAX_MEDIAN_MS || r.workerMs > MAX_MEDIAN_MS);
const summary = results
  .map((r) => `${r.label}: plan=${r.planMs.toFixed(3)}ms/worker=${r.workerMs.toFixed(3)}ms`)
  .join(', ');

if (failures.length > 0) {
  console.error(`FAIL: median exceeded ${MAX_MEDIAN_MS} ms (${summary})`);
  process.exitCode = 1;
} else {
  console.log(`PASS: 4,000-word medians <= ${MAX_MEDIAN_MS.toFixed(1)} ms (${summary})`);
}
