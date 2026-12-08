import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { FetchImplementation, JWK } from 'jose';
import { getPlatformProxy } from 'wrangler';
import { exportContent, hashItem, loadAllContent, validateAllContent } from '../scripts/content.js';
import { SIX_HOURS_MS } from '../shared/date.ts';
import {
  answerTiles,
  buildPassageEvidenceSegments,
  buildSessionPlan,
  deriveSessionProgress,
  isQuestion,
} from '../shared/learning.ts';
import { indexContentWords, selectDueReviews, selectNextLesson } from '../shared/review.ts';
import type {
  AnswerResponsePayload,
  AnswerValue,
  AppStatePayload,
  ConflictResponsePayload,
  ContentData,
  ExportRecordsPayload,
  ExportRecordsV2Payload,
  GrammarChunkPayload,
  GrammarUnitIndex,
  Lesson,
  Question,
  ReadingChunkPayload,
  ReadingSetIndex,
  VocabPack,
  Word,
  WordProgressRecord,
} from '../shared/types.ts';
import { createFetchApiClient } from '../src/api.ts';
import { clientReducer, initialClientState, runExportRecords } from '../src/client.ts';
import type { ClientAction, ClientState, SettingsClientState } from '../src/client.ts';
import { accountKeyFor, createApp } from '../worker/app.ts';
import { createAccessAuthenticator } from '../worker/auth.ts';
import type { D1Database, D1PreparedStatement, D1Result, WorkerEnv } from '../worker/d1.ts';
import devWorker from '../worker/dev.ts';
import prodWorker from '../worker/index.ts';

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const USER_A_KEY = await accountKeyFor('user-a');
const USER_A_DELETE_BODY = JSON.stringify({ confirm: 'DELETE_MY_RECORDS', accountKey: USER_A_KEY });
const ALLOWED_ORIGIN = 'http://127.0.0.1:5173';

function makeLesson(lessonNumber: number): Lesson {
  const prefix = `L${String(lessonNumber).padStart(2, '0')}`;
  const words = Array.from({ length: 15 }, (_, index) => {
    const n = String(index + 1).padStart(2, '0');
    return {
      id: `${prefix}-W${n}`,
      english: `l${lessonNumber}word${index + 1}`,
      partOfSpeech: '명사',
      meaning: `${lessonNumber}강 뜻 ${index + 1}`,
    };
  });
  const patterns = [
    { id: `${prefix}-P01`, form: 'I see', description: '설명 1' },
    { id: `${prefix}-P02`, form: 'You have', description: '설명 2' },
  ];
  const sentences = Array.from({ length: 8 }, (_, index) => {
    const n = String(index + 1).padStart(2, '0');
    const w = words[index];
    const first = index < 4 ? 'I' : 'You';
    const verb = index < 4 ? 'see' : 'have';
    return {
      id: `${prefix}-S${n}`,
      english: `${first} ${verb} ${w.english}.`,
      meaning: `${lessonNumber}강 문장 ${index + 1}`,
      patternId: index < 4 ? `${prefix}-P01` : `${prefix}-P02`,
      arrangement: { firstWord: first, tiles: [w.english, verb] },
    };
  });
  const explanations = sentences.map((sentence) => ({
    sentenceId: sentence.id,
    text: `${sentence.id} 설명`,
  }));
  return {
    number: lessonNumber,
    title: `${lessonNumber}강 제목`,
    functionWords: ['I', 'You', 'see', 'have'],
    patterns,
    words,
    sentences,
    explanations,
  };
}

function makeContent(lessonCount: number): ContentData {
  return {
    lessons: Array.from({ length: lessonCount }, (_, i) => makeLesson(i + 1)),
  };
}

type DbMetrics = {
  calls: number;
  batchCalls: number;
  rowsRead: number;
  rowsWritten: number;
};

function wrapDbWithMetrics(rawDb: D1Database): { db: D1Database; metrics: DbMetrics } {
  const metrics: DbMetrics = { calls: 0, batchCalls: 0, rowsRead: 0, rowsWritten: 0 };

  function recordResult(result: D1Result<unknown> | null | undefined) {
    if (!result || !result.meta) return;
    metrics.rowsRead += result.meta.rows_read ?? 0;
    metrics.rowsWritten += result.meta.rows_written ?? 0;
  }

  const stmtMap = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

  function wrapStatement(stmt: D1PreparedStatement): D1PreparedStatement {
    const wrapped: D1PreparedStatement = {
      bind(...values: unknown[]) {
        return wrapStatement(stmt.bind(...values));
      },
      async first<T = Record<string, unknown>>() {
        metrics.calls++;
        const allRes = await stmt.all<T>();
        recordResult(allRes);
        return allRes.results[0] ?? null;
      },
      async all<T = Record<string, unknown>>() {
        metrics.calls++;
        const res = await stmt.all<T>();
        recordResult(res);
        return res;
      },
      async run<T = Record<string, unknown>>() {
        metrics.calls++;
        const res = await stmt.run<T>();
        recordResult(res);
        return res;
      },
    };
    stmtMap.set(wrapped, stmt);
    return wrapped;
  }

  const db: D1Database = {
    prepare(query: string) {
      return wrapStatement(rawDb.prepare(query));
    },
    async batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]) {
      metrics.calls++;
      metrics.batchCalls++;
      const unwrapped = statements.map((s) => stmtMap.get(s) ?? s);
      const results = await rawDb.batch<T>(unwrapped);
      for (const res of results) recordResult(res);
      return results;
    },
    exec(query: string) {
      metrics.calls++;
      return rawDb.exec(query);
    },
  };
  return { db, metrics };
}

function createInterceptedDb(
  rawDb: D1Database,
  onBeforeBatch: (batchIndex: number, statements: D1PreparedStatement[]) => Promise<void> | void,
): D1Database {
  let batchIndex = 0;
  return {
    prepare: (sql) => rawDb.prepare(sql),
    exec: (sql) => rawDb.exec(sql),
    async batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]) {
      batchIndex++;
      await onBeforeBatch(batchIndex, statements);
      return rawDb.batch<T>(statements);
    },
  };
}

async function applyMigrationFile(db: D1Database, filename: string) {
  const sql = await readFile(join(ROOT, 'migrations', filename), 'utf8');
  const withoutComments = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
  const statements = withoutComments
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  await db.batch(statements.map((statement) => db.prepare(statement)));
}

async function applyMigrations(db: D1Database) {
  const files = (await readdir(join(ROOT, 'migrations')))
    .filter((name) => name.endsWith('.sql'))
    .sort();
  for (const file of files) {
    await applyMigrationFile(db, file);
  }
}

async function createTestHarness(options?: {
  content?: ContentData;
  initialNow?: number;
  userId?: string | null;
}) {
  const proxy = await getPlatformProxy<WorkerEnv>({
    configPath: join(ROOT, 'wrangler.dev.jsonc'),
    persist: false,
  });
  await applyMigrations(proxy.env.DB);
  const { db, metrics } = wrapDbWithMetrics(proxy.env.DB);

  let currentNow = options?.initialNow ?? Date.UTC(2026, 11, 1, 1, 0, 0); // 2026-12-01 10:00 KST
  let currentUser: string | null = options?.userId !== undefined ? options.userId : 'user-a';
  const content = options?.content ?? makeContent(2);

  let seed = 1;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  const app = createApp({
    authenticate: () => currentUser,
    allowedOrigins: [ALLOWED_ORIGIN],
    content,
    now: () => currentNow,
    random,
  });

  const env: WorkerEnv = { DB: db };

  function buildRequest(
    path: string,
    init?: {
      method?: string;
      body?: string;
      origin?: string | null;
      contentType?: string | null;
      headers?: Record<string, string>;
    },
  ) {
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    if (method === 'POST') {
      if (init?.origin !== null) headers.set('Origin', init?.origin ?? ALLOWED_ORIGIN);
      if (init?.contentType !== null) headers.set('Content-Type', init?.contentType ?? 'application/json');
    }
    return new Request(`http://127.0.0.1:8787${path}`, {
      method,
      headers,
      body: method === 'POST' ? (init?.body ?? '{}') : undefined,
    });
  }

  function request(
    path: string,
    init?: {
      method?: string;
      body?: string;
      origin?: string | null;
      contentType?: string | null;
      headers?: Record<string, string>;
      customDb?: D1Database;
    },
  ) {
    const targetEnv: WorkerEnv = init?.customDb ? { DB: init.customDb } : env;
    return app.fetch(buildRequest(path, init), targetEnv);
  }

  return {
    app,
    env,
    rawDb: proxy.env.DB,
    metrics,
    setNow(ms: number) {
      currentNow = ms;
    },
    advance(ms: number) {
      currentNow += ms;
    },
    setUser(user: string | null) {
      currentUser = user;
    },
    buildRequest,
    request,
    async dispose() {
      await proxy.dispose();
    },
  };
}

function responseForQuestion(
  question: Question,
  correct: boolean,
  answerKey?: ReadonlyMap<string, number>,
): AnswerValue {
  if (question.kind === 'grammar-question' || question.kind === 'reading-question') {
    const answerIndex = answerKey?.get(question.questionId);
    assert(answerIndex !== undefined, `missing answerIndex for ${question.questionId}`);
    return correct ? answerIndex : (answerIndex + 1) % question.optionCount;
  }
  if (question.kind === 'sentence') {
    const target = answerTiles(question.sentence);
    const pool = [...question.tiles];
    if (correct) {
      return target.map((text) => pool.splice(pool.findIndex((t) => t.text === text), 1)[0].id);
    }
    return [...question.tiles.map((t) => t.id)].reverse();
  }
  const expected =
    question.kind === 'review' && question.direction === 'ko-to-en'
      ? question.word.english
      : question.word.meaning;
  const idx = question.options.findIndex((opt) => (correct ? opt === expected : opt !== expected));
  assert(idx >= 0);
  return idx;
}

test('첫날부터 다음 날 복습, 이어하기, 강의 완료 시점, 마무리 최대 2번 전체 흐름', async (t) => {
  const h = await createTestHarness({ content: makeContent(2) });
  t.after(() => h.dispose());

  const state1Res = await h.request('/api/state');
  assert.equal(state1Res.status, 200);
  assert.equal(state1Res.headers.get('Cache-Control'), 'no-store');
  const state1 = (await state1Res.json()) as AppStatePayload;
  assert.equal(state1.today, '2026-12-01');
  assert.equal(state1.dueReviewCount, 0);
  assert.equal(state1.nextLesson?.number, 1);
  assert.equal(state1.session, null);

  const startRes = await h.request('/api/session', { method: 'POST' });
  assert.equal(startRes.status, 200);
  const started = (await startRes.json()) as AppStatePayload;
  assert(started.session);
  const sessionId = started.session.sessionId;
  const originalPlanJson = JSON.stringify(started.session.plan);

  let currentSession = started.session;
  const firstQuestion = currentSession.plan.steps.find(isQuestion)!;
  const firstWrongKey = firstQuestion.baseKey;

  for (let i = 0; i < 3; i++) {
    h.advance(5_000);
    const derived = deriveSessionProgress(currentSession.plan, currentSession.answers);
    assert(derived.nextQuestion);
    const makeCorrect = derived.nextQuestion.baseKey !== firstWrongKey;
    const ansRes = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId,
        slot: derived.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(derived.nextQuestion, makeCorrect),
      }),
    });
    assert.equal(ansRes.status, 200);
    const data = (await ansRes.json()) as AnswerResponsePayload;
    assert.equal(data.correct, makeCorrect);
    currentSession = data.session;
  }

  const reloadRes = await h.request('/api/state');
  const reloaded = (await reloadRes.json()) as AppStatePayload;
  assert.equal(reloaded.session?.sessionId, sessionId);
  assert.equal(JSON.stringify(reloaded.session?.plan), originalPlanJson);
  assert.equal(reloaded.session?.answers.length, 3);

  const lpBefore = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM lesson_progress WHERE user_id = ?')
    .bind('user-a')
    .first<{ c: number }>();
  assert.equal(lpBefore?.c, 0);

  while (true) {
    const derived = deriveSessionProgress(currentSession.plan, currentSession.answers);
    if (derived.initialCompleted) break;
    assert(derived.nextQuestion);
    h.advance(3_000);
    const ansRes = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId,
        slot: derived.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(derived.nextQuestion, true),
      }),
    });
    assert.equal(ansRes.status, 200);
    currentSession = ((await ansRes.json()) as AnswerResponsePayload).session;
  }

  assert.equal(currentSession.status, 'active');
  assert(currentSession.lessonCompletedAt !== null);
  const lpAfter = await h.rawDb
    .prepare('SELECT lesson_number FROM lesson_progress WHERE user_id = ?')
    .bind('user-a')
    .all<{ lesson_number: number }>();
  assert.deepEqual(lpAfter.results, [{ lesson_number: 1 }]);
  const wpCount = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM word_progress WHERE user_id = ? AND stage = 0 AND next_review_day = ?')
    .bind('user-a', '2026-12-02')
    .first<{ c: number }>();
  assert.equal(wpCount?.c, 15);

  for (const expectedRound of [1, 2] as const) {
    const derived = deriveSessionProgress(currentSession.plan, currentSession.answers);
    assert.equal(derived.round, expectedRound);
    assert(derived.nextQuestion);
    h.advance(200_000);
    const ansRes = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId,
        slot: derived.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(derived.nextQuestion, false),
      }),
    });
    assert.equal(ansRes.status, 200);
    const data = (await ansRes.json()) as AnswerResponsePayload;
    currentSession = data.session;
    if (expectedRound === 2) {
      assert.equal(currentSession.status, 'completed');
      assert.deepEqual(data.nextReview, { day: '2026-12-02', count: 15 });
    }
  }

  h.setNow(Date.UTC(2026, 11, 2, 1, 0, 0));
  const day2StartRes = await h.request('/api/session', { method: 'POST' });
  const day2State = (await day2StartRes.json()) as AppStatePayload;
  assert(day2State.session);
  assert.equal(day2State.session.day, '2026-12-02');
  assert.equal(day2State.session.plan.lesson?.number, 2);
  const reviewSteps = day2State.session.plan.steps.filter((s) => s.kind === 'review');
  assert.equal(reviewSteps.length, 15);
  assert(reviewSteps.every((s) => s.kind === 'review' && s.direction === 'en-to-ko'));

  let day2Session = day2State.session;
  const firstReviewWordId = reviewSteps[0].kind === 'review' ? reviewSteps[0].word.id : '';
  const secondReviewWordId = reviewSteps[1].kind === 'review' ? reviewSteps[1].word.id : '';

  while (day2Session.status !== 'completed') {
    const derived = deriveSessionProgress(day2Session.plan, day2Session.answers);
    assert(derived.nextQuestion);
    const shouldFail =
      derived.round === 0 &&
      derived.nextQuestion.kind === 'review' &&
      derived.nextQuestion.word.id === firstReviewWordId;
    h.advance(2_000);
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: day2Session.sessionId,
        slot: derived.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(derived.nextQuestion, !shouldFail),
      }),
    });
    assert.equal(res.status, 200);
    day2Session = ((await res.json()) as AnswerResponsePayload).session;
  }

  const wp1 = await h.rawDb
    .prepare('SELECT stage, mastered, next_review_day, review_count FROM word_progress WHERE user_id = ? AND word_id = ?')
    .bind('user-a', firstReviewWordId)
    .first<{ stage: number; mastered: number; next_review_day: string; review_count: number }>();
  assert.deepEqual(wp1, { stage: 0, mastered: 0, next_review_day: '2026-12-03', review_count: 1 });

  const wp2 = await h.rawDb
    .prepare('SELECT stage, mastered, next_review_day, review_count FROM word_progress WHERE user_id = ? AND word_id = ?')
    .bind('user-a', secondReviewWordId)
    .first<{ stage: number; mastered: number; next_review_day: string; review_count: number }>();
  assert.deepEqual(wp2, { stage: 1, mastered: 0, next_review_day: '2026-12-05', review_count: 1 });

  h.setNow(Date.UTC(2026, 11, 3, 1, 0, 0));
  const day3Res = await h.request('/api/session', { method: 'POST' });
  const day3 = (await day3Res.json()) as AppStatePayload;
  assert.equal(day3.session?.plan.lesson, null);
  const firstReviewDay3 = day3.session?.plan.steps.find(
    (s) => s.kind === 'review' && s.word.id === firstReviewWordId,
  );
  assert(firstReviewDay3 && firstReviewDay3.kind === 'review');
  assert.equal(firstReviewDay3.direction, 'ko-to-en');
});

test('할 일이 없으면 세션을 만들지 않고, 콘텐츠에서 빠진 단어는 80개 계산 전에 제외한다', async (t) => {
  const content = makeContent(6);
  const h = await createTestHarness({ content });
  t.after(() => h.dispose());

  for (let n = 1; n <= 6; n++) {
    await h.rawDb
      .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
      .bind('user-a', n, 1000)
      .run();
  }
  await h.rawDb
    .prepare('INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 1, 0, ?, 1)')
    .bind('user-a', 'L01-W01', '2026-12-05')
    .run();

  const startNothing = await h.request('/api/session', { method: 'POST' });
  const nothingState = (await startNothing.json()) as AppStatePayload;
  assert.equal(nothingState.session, null);
  assert.deepEqual(nothingState.nextReview, { day: '2026-12-05', count: 1 });
  const sessionCount = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?')
    .bind('user-a')
    .first<{ c: number }>();
  assert.equal(sessionCount?.c, 0);

  await h.rawDb
    .prepare('DELETE FROM lesson_progress WHERE user_id = ? AND lesson_number = 6')
    .bind('user-a')
    .run();
  await h.rawDb.prepare('DELETE FROM word_progress WHERE user_id = ?').bind('user-a').run();

  const allWords = content.lessons.slice(0, 5).flatMap((l) => l.words).concat(content.lessons[5].words.slice(0, 5));
  assert.equal(allWords.length, 80);
  for (const w of allWords) {
    await h.rawDb
      .prepare('INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)')
      .bind('user-a', w.id, '2026-12-01')
      .run();
  }
  await h.rawDb
    .prepare('INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)')
    .bind('user-a', 'L99-W01', '2026-11-01')
    .run();

  const stateRes = await h.request('/api/state');
  const state = (await stateRes.json()) as AppStatePayload;
  assert.equal(state.totalDueReviewCount, 80);
  assert.equal(state.dueReviewCount, 80);
  assert.equal(state.nextLesson?.number, 6);
  const missingRow = await h.rawDb
    .prepare('SELECT word_id FROM word_progress WHERE user_id = ? AND word_id = ?')
    .bind('user-a', 'L99-W01')
    .first<{ word_id: string }>();
  assert.equal(missingRow?.word_id, 'L99-W01');
});

test('자정 6시간 직전과 정확히 6시간 만료, GET 무쓰기, 만료 후 강의 처음부터 다시 시작', async (t) => {
  const startAt = Date.UTC(2026, 11, 1, 13, 0, 0);
  const h = await createTestHarness({ content: makeContent(1), initialNow: startAt });
  t.after(() => h.dispose());

  await h.rawDb
    .prepare('INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)')
    .bind('user-a', 'L01-W01', '2026-12-01')
    .run();

  const started = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
  const s1 = started.session!;
  const reviewQ = s1.plan.steps[0];
  assert.equal(reviewQ.kind, 'review');

  const beforeExpiry = startAt + SIX_HOURS_MS - 1;
  h.setNow(beforeExpiry);
  const beforeExpiryAnswerId = crypto.randomUUID();
  const ansRes = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: s1.sessionId,
      slot: reviewQ.slot,
      answerId: beforeExpiryAnswerId,
      response: responseForQuestion(reviewQ, true),
    }),
  });
  assert.equal(ansRes.status, 200);

  h.setNow(beforeExpiry + SIX_HOURS_MS);
  const writesBeforeGet = h.metrics.rowsWritten;
  const getAfterExpiry = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(getAfterExpiry.session, null);
  assert.equal(h.metrics.rowsWritten, writesBeforeGet);

  const rawStatus = await h.rawDb
    .prepare('SELECT status FROM sessions WHERE user_id = ? AND session_id = ?')
    .bind('user-a', s1.sessionId)
    .first<{ status: string }>();
  assert.equal(rawStatus?.status, 'active');

  const nextDerived = deriveSessionProgress(s1.plan, [
    { slot: reviewQ.slot, answerId: beforeExpiryAnswerId, correct: true, answeredAt: beforeExpiry },
  ]);
  const lateAns = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: s1.sessionId,
      slot: nextDerived.expectedSlot,
      answerId: crypto.randomUUID(),
      response: responseForQuestion(nextDerived.nextQuestion!, true),
    }),
  });
  assert.equal(lateAns.status, 409);

  const replayAfterExpiry = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: s1.sessionId,
      slot: reviewQ.slot,
      answerId: beforeExpiryAnswerId,
      response: responseForQuestion(reviewQ, true),
    }),
  });
  assert.equal(replayAfterExpiry.status, 200);

  const day2 = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
  assert(day2.session);
  assert.notEqual(day2.session.sessionId, s1.sessionId);
  assert.equal(day2.session.day, '2026-12-02');
  assert.equal(day2.session.plan.lesson?.number, 1);
  assert.equal(day2.session.plan.steps.filter((s) => s.kind === 'review').length, 0);

  const expiredRow = await h.rawDb
    .prepare('SELECT status, version FROM sessions WHERE user_id = ? AND session_id = ?')
    .bind('user-a', s1.sessionId)
    .first<{ status: string; version: number }>();
  assert.equal(expiredRow?.status, 'expired');
  assert.equal(expiredRow?.version, 2);
});

test('동시 요청, 중복 answerId, 순서 오류, 이전 버전 저장 시도 차단', async (t) => {
  const h = await createTestHarness({ content: makeContent(1) });
  t.after(() => h.dispose());

  const [sRes1, sRes2] = await Promise.all([
    h.request('/api/session', { method: 'POST' }),
    h.request('/api/session', { method: 'POST' }),
  ]);
  assert([200, 409].includes(sRes1.status));
  assert([200, 409].includes(sRes2.status));
  assert(sRes1.status === 200 || sRes2.status === 200);
  const sA =
    sRes1.status === 200
      ? ((await sRes1.json()) as AppStatePayload)
      : ((await sRes1.json()) as ConflictResponsePayload).state;
  const sB =
    sRes2.status === 200
      ? ((await sRes2.json()) as AppStatePayload)
      : ((await sRes2.json()) as ConflictResponsePayload).state;
  assert.equal(sA.session?.sessionId, sB.session?.sessionId);
  const concurrentFirstSessions = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?')
    .bind('user-a')
    .first<{ c: number }>();
  assert.equal(concurrentFirstSessions?.c, 1);

  const session = sA.session!;
  const questions = session.plan.steps.filter(isQuestion);
  const q0 = questions[0];
  const q1 = questions[1];

  const ooo = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: q1.slot,
      answerId: crypto.randomUUID(),
      response: responseForQuestion(q1, true),
    }),
  });
  assert.equal(ooo.status, 409);
  const oooBody = (await ooo.json()) as ConflictResponsePayload;
  assert.equal(oooBody.state.session?.sessionId, session.sessionId);

  const sameId = crypto.randomUUID();
  const [same1, same2] = await Promise.all([
    h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: q0.slot,
        answerId: sameId,
        response: responseForQuestion(q0, true),
      }),
    }),
    h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: q0.slot,
        answerId: sameId,
        response: responseForQuestion(q0, true),
      }),
    }),
  ]);
  assert.equal(same1.status, 200);
  assert.equal(same2.status, 200);

  const reuseDiffSlot = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: q1.slot,
      answerId: sameId,
      response: responseForQuestion(q1, true),
    }),
  });
  assert.equal(reuseDiffSlot.status, 409);

  const [diff1, diff2] = await Promise.all([
    h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: q1.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q1, true),
      }),
    }),
    h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: q1.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q1, false),
      }),
    }),
  ]);
  assert.deepEqual([diff1.status, diff2.status].sort(), [200, 409]);

  // Stale session version between read and write -> batch aborts via changes() <> 1, rolls back answer, returns 409.
  const beforeStale = ((await (await h.request('/api/state')).json()) as AppStatePayload).session!;
  const staleQ = deriveSessionProgress(beforeStale.plan, beforeStale.answers).nextQuestion!;
  const staleAnswerId = crypto.randomUUID();
  const racingDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
    if (batchIndex === 2) {
      await h.rawDb
        .prepare('UPDATE sessions SET version = version + 1 WHERE user_id = ? AND session_id = ?')
        .bind('user-a', beforeStale.sessionId)
        .run();
    }
  });
  const staleRes = await h.request('/api/answer', {
    method: 'POST',
    customDb: racingDb,
    body: JSON.stringify({
      sessionId: beforeStale.sessionId,
      slot: staleQ.slot,
      answerId: staleAnswerId,
      response: responseForQuestion(staleQ, true),
    }),
  });
  assert.equal(staleRes.status, 409);
  const staleSaved = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM answers WHERE user_id = ? AND answer_id = ?')
    .bind('user-a', staleAnswerId)
    .first<{ c: number }>();
  assert.equal(staleSaved?.c, 0);
});

test('1. 같은 답 재전송 중 원 요청이 끼어들어도 409가 아니라 저장된 결과를 200으로 돌려준다', async (t) => {
  const h = await createTestHarness({ content: makeContent(1) });
  t.after(() => h.dispose());

  const session = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  const q0 = session.plan.steps.find(isQuestion)!;
  const sharedId = crypto.randomUUID();
  const payload = JSON.stringify({
    sessionId: session.sessionId,
    slot: q0.slot,
    answerId: sharedId,
    response: responseForQuestion(q0, true),
  });

  // Intercept: verify submitAnswer does ONE read batch (zero detached .all() calls before write) and commit original request before write batch!
  let detachedAllCalls = 0;
  let replayBatchCount = 0;
  const rawStmtMap = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  function wrapStmtForReplay(rawStmt: D1PreparedStatement): D1PreparedStatement {
    const wrapped: D1PreparedStatement = {
      bind(...values: unknown[]) {
        return wrapStmtForReplay(rawStmt.bind(...values));
      },
      first: <T = Record<string, unknown>>() => rawStmt.first<T>(),
      run: <T = Record<string, unknown>>() => rawStmt.run<T>(),
      async all<T = Record<string, unknown>>() {
        detachedAllCalls++;
        await h.request('/api/answer', { method: 'POST', body: payload });
        return rawStmt.all<T>();
      },
    };
    rawStmtMap.set(wrapped, rawStmt);
    return wrapped;
  }
  const interceptedDb: D1Database = {
    prepare: (sql) => wrapStmtForReplay(h.rawDb.prepare(sql)),
    exec: (sql) => h.rawDb.exec(sql),
    async batch<T = Record<string, unknown>>(stmts: D1PreparedStatement[]) {
      replayBatchCount++;
      if (replayBatchCount === 2) {
        // Original request commits between replay's read batch and write batch!
        const origRes = await h.request('/api/answer', { method: 'POST', body: payload });
        assert.equal(origRes.status, 200);
      }
      return h.rawDb.batch<T>(stmts.map((s) => rawStmtMap.get(s) ?? s));
    },
  };

  const replayRes = await h.request('/api/answer', {
    method: 'POST',
    customDb: interceptedDb,
    body: payload,
  });
  assert.equal(replayRes.status, 200);
  const body = (await replayRes.json()) as AnswerResponsePayload;
  assert.equal(body.correct, true);
  assert.equal(body.session.answers.length, 1);
  assert.equal(body.session.answers[0].answerId, sharedId);
  assert.equal(detachedAllCalls, 0);
});

test('2. 기존 단어 기록이 있어도 강의를 마칠 수 있고, 상태 변화 없는 제약 오류는 500이 된다', async (t) => {
  const h = await createTestHarness({ content: makeContent(1) });
  t.after(() => h.dispose());

  // Pre-seed L01-W01 with existing progress (stage=2, next_review_day='2026-12-10', review_count=3).
  await h.rawDb
    .prepare(
      'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 2, 0, ?, 3)',
    )
    .bind('user-a', 'L01-W01', '2026-12-10')
    .run();

  let session = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  assert.equal(session.plan.lesson?.number, 1);

  // Answer every question of Lesson 1 correctly -> MUST succeed with 200 (not repeated 409!).
  while (session.status !== 'completed') {
    const derived = deriveSessionProgress(session.plan, session.answers);
    assert(derived.nextQuestion);
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: derived.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(derived.nextQuestion, true),
      }),
    });
    assert.equal(res.status, 200);
    session = ((await res.json()) as AnswerResponsePayload).session;
  }

  // Existing L01-W01 record MUST remain untouched, while the other 14 words are newly added!
  const existingWp = await h.rawDb
    .prepare('SELECT stage, mastered, next_review_day, review_count FROM word_progress WHERE user_id = ? AND word_id = ?')
    .bind('user-a', 'L01-W01')
    .first<{ stage: number; mastered: number; next_review_day: string; review_count: number }>();
  assert.deepEqual(existingWp, {
    stage: 2,
    mastered: 0,
    next_review_day: '2026-12-10',
    review_count: 3,
  });
  const totalWp = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM word_progress WHERE user_id = ?')
    .bind('user-a')
    .first<{ c: number }>();
  assert.equal(totalWp?.c, 15);

  // 2b. Constraint error with ZERO state change in DB MUST return 500 (not 409 and not silent retry)!
  h.setUser('user-constraint');
  await h.rawDb
    .prepare(
      "CREATE TRIGGER fail_insert_session_constraint BEFORE INSERT ON sessions WHEN NEW.user_id = 'user-constraint' BEGIN SELECT RAISE(ABORT, 'NOT NULL constraint failed: sessions.status'); END",
    )
    .run();
  const failedStart = await h.request('/api/session', { method: 'POST' });
  assert.equal(failedStart.status, 500);
  await h.rawDb.prepare('DROP TRIGGER fail_insert_session_constraint').run();

  const okStart = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  const q0 = okStart.plan.steps.find(isQuestion)!;
  await h.rawDb
    .prepare(
      "CREATE TRIGGER fail_update_session_constraint BEFORE UPDATE ON sessions WHEN NEW.user_id = 'user-constraint' BEGIN SELECT RAISE(ABORT, 'NOT NULL constraint failed: sessions.version'); END",
    )
    .run();
  const failedAns = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: okStart.sessionId,
      slot: q0.slot,
      answerId: crypto.randomUUID(),
      response: responseForQuestion(q0, true),
    }),
  });
  assert.equal(failedAns.status, 500);
  await h.rawDb.prepare('DROP TRIGGER fail_update_session_constraint').run();
});

test('3. 조회·이어하기·재전송·409는 단일 읽기 batch를 쓰고, 자정 이후 완료한 이전 날짜 학습도 올바르게 돌려준다', async (t) => {
  const startAt = Date.UTC(2026, 11, 1, 13, 0, 0); // 2026-12-01 22:00 KST
  const h = await createTestHarness({ content: makeContent(2), initialNow: startAt });
  t.after(() => h.dispose());

  let session = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  const q0 = session.plan.steps.find(isQuestion)!;
  const firstAnsId = crypto.randomUUID();
  assert.equal(
    (await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: q0.slot,
        answerId: firstAnsId,
        response: responseForQuestion(q0, true),
      }),
    })).status,
    200,
  );

  // Verify GET /api/state, POST /api/session (resume), and active idempotent replay each execute ONLY 1 DB batch!
  for (const check of [
    () => h.request('/api/state'),
    () => h.request('/api/session', { method: 'POST' }),
    () =>
      h.request('/api/answer', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: session.sessionId,
          slot: q0.slot,
          answerId: firstAnsId,
          response: responseForQuestion(q0, true),
        }),
      }),
  ]) {
    const beforeBatches = h.metrics.batchCalls;
    const beforeCalls = h.metrics.calls;
    const res = await check();
    assert.equal(res.status, 200);
    assert.equal(h.metrics.batchCalls - beforeBatches, 1);
    assert.equal(h.metrics.calls - beforeCalls, 1);
  }

  // Verify 409 returns consistent state from a single read batch (1 initial batch + 1 getAppState batch, no split queries).
  const before409Calls = h.metrics.calls;
  const before409Batches = h.metrics.batchCalls;
  const res409 = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: q0.slot,
      answerId: crypto.randomUUID(),
      response: responseForQuestion(q0, true),
    }),
  });
  assert.equal(res409.status, 409);
  assert.equal(h.metrics.batchCalls - before409Batches, 2);
  assert.equal(h.metrics.calls - before409Calls, 2);

  // Cross midnight (2026-12-02 01:00 KST, within 6h) and finish the 2026-12-01 session!
  h.setNow(Date.UTC(2026, 11, 1, 16, 0, 0));
  session = ((await (await h.request('/api/state')).json()) as AppStatePayload).session!;
  let lastAnswerId = '';
  let lastSlot = '';
  let lastResponse: AnswerValue = 0;
  let finalData: AnswerResponsePayload | null = null;

  while (session.status !== 'completed') {
    const derived = deriveSessionProgress(session.plan, session.answers);
    assert(derived.nextQuestion);
    lastAnswerId = crypto.randomUUID();
    lastSlot = derived.expectedSlot!;
    lastResponse = responseForQuestion(derived.nextQuestion, true);
    h.advance(1_000);
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: lastSlot,
        answerId: lastAnswerId,
        response: lastResponse,
      }),
    });
    assert.equal(res.status, 200);
    finalData = (await res.json()) as AnswerResponsePayload;
    session = finalData.session;
  }

  assert(finalData);
  assert.equal(finalData.session.day, '2026-12-01');
  assert.equal(finalData.session.status, 'completed');
  assert.deepEqual(finalData.nextReview, { day: '2026-12-02', count: 15 });
  assert.equal(finalData.completedState?.completedLessonCount, 1);
  assert.equal(finalData.completedState?.today, '2026-12-02');

  // Replaying final answerId after midnight returns consistent completed session + nextReview from ONE batch.
  const replayCompletedRes = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: lastSlot,
      answerId: lastAnswerId,
      response: lastResponse,
    }),
  });
  assert.equal(replayCompletedRes.status, 200);
  const replayCompleted = (await replayCompletedRes.json()) as AnswerResponsePayload;
  assert.equal(replayCompleted.session.day, '2026-12-01');
  assert.equal(replayCompleted.session.status, 'completed');
  assert.equal(replayCompleted.session.answers.length, finalData.session.answers.length);
  assert.deepEqual(replayCompleted.nextReview, { day: '2026-12-02', count: 15 });

  // Subsequent GET /api/state shows today (2026-12-02) ready with 15 due reviews + Lesson 2.
  const todayState = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(todayState.today, '2026-12-02');
  assert.equal(todayState.session, null);
  assert.equal(todayState.dueReviewCount, 15);
  assert.equal(todayState.nextLesson?.number, 2);
});

test('4. 복습 기록이나 세션 행이 없어 0행 UPDATE가 되면 같은 batch의 답변도 모두 취소된다', async (t) => {
  const h = await createTestHarness({ content: makeContent(1) });
  t.after(() => h.dispose());

  // Seed 1 due review word.
  await h.rawDb
    .prepare('INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)')
    .bind('user-a', 'L01-W01', '2026-12-01')
    .run();

  const session = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  const reviewQ = session.plan.steps[0];
  assert.equal(reviewQ.kind, 'review');

  // 4a. Delete word_progress row right before write batch -> 0-row UPDATE word_progress aborts ENTIRE batch (no orphan answer!).
  const missingWpAnswerId = crypto.randomUUID();
  const deleteWpBeforeWrite = createInterceptedDb(h.rawDb, async (batchIndex) => {
    if (batchIndex === 2) {
      await h.rawDb
        .prepare('DELETE FROM word_progress WHERE user_id = ? AND word_id = ?')
        .bind('user-a', reviewQ.word.id)
        .run();
    }
  });
  const missingWpRes = await h.request('/api/answer', {
    method: 'POST',
    customDb: deleteWpBeforeWrite,
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: reviewQ.slot,
      answerId: missingWpAnswerId,
      response: responseForQuestion(reviewQ, true),
    }),
  });
  assert.equal(missingWpRes.status, 409);
  const orphanAnswers = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM answers WHERE user_id = ? AND answer_id = ?')
    .bind('user-a', missingWpAnswerId)
    .first<{ c: number }>();
  assert.equal(orphanAnswers?.c, 0);
  const verAfterMissingWp = await h.rawDb
    .prepare('SELECT version FROM sessions WHERE user_id = ? AND session_id = ?')
    .bind('user-a', session.sessionId)
    .first<{ version: number }>();
  assert.equal(verAfterMissingWp?.version, 0);

  // 4b. Restore word_progress, then expire session right before write batch -> 0-row UPDATE sessions aborts ENTIRE batch (both answer & word_progress rolled back!).
  await h.rawDb
    .prepare('INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)')
    .bind('user-a', 'L01-W01', '2026-12-01')
    .run();
  const expiredSessAnswerId = crypto.randomUUID();
  const expireSessionBeforeWrite = createInterceptedDb(h.rawDb, async (batchIndex) => {
    if (batchIndex === 2) {
      await h.rawDb
        .prepare("UPDATE sessions SET status = 'expired' WHERE user_id = ? AND session_id = ?")
        .bind('user-a', session.sessionId)
        .run();
    }
  });
  const expiredSessRes = await h.request('/api/answer', {
    method: 'POST',
    customDb: expireSessionBeforeWrite,
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: reviewQ.slot,
      answerId: expiredSessAnswerId,
      response: responseForQuestion(reviewQ, true),
    }),
  });
  assert.equal(expiredSessRes.status, 409);
  const orphanExpiredAnswers = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM answers WHERE user_id = ? AND answer_id = ?')
    .bind('user-a', expiredSessAnswerId)
    .first<{ c: number }>();
  assert.equal(orphanExpiredAnswers?.c, 0);
  const wpStillUntouched1 = await h.rawDb
    .prepare('SELECT review_count FROM word_progress WHERE user_id = ? AND word_id = ?')
    .bind('user-a', 'L01-W01')
    .first<{ review_count: number }>();
  assert.equal(wpStillUntouched1?.review_count, 0);

  // 4c. Restore active status, then delete session row right before write batch -> entire batch aborts (0 answers, word_progress unchanged!).
  await h.rawDb
    .prepare("UPDATE sessions SET status = 'active' WHERE user_id = ? AND session_id = ?")
    .bind('user-a', session.sessionId)
    .run();
  const missingSessAnswerId = crypto.randomUUID();
  const deleteSessionBeforeWrite = createInterceptedDb(h.rawDb, async (batchIndex) => {
    if (batchIndex === 2) {
      await h.rawDb
        .prepare('DELETE FROM sessions WHERE user_id = ? AND session_id = ?')
        .bind('user-a', session.sessionId)
        .run();
    }
  });
  const missingSessRes = await h.request('/api/answer', {
    method: 'POST',
    customDb: deleteSessionBeforeWrite,
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: reviewQ.slot,
      answerId: missingSessAnswerId,
      response: responseForQuestion(reviewQ, true),
    }),
  });
  assert.equal(missingSessRes.status, 404);
  const orphanSessAnswers = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM answers WHERE user_id = ? AND answer_id = ?')
    .bind('user-a', missingSessAnswerId)
    .first<{ c: number }>();
  assert.equal(orphanSessAnswers?.c, 0);
  const wpStillUntouched2 = await h.rawDb
    .prepare('SELECT review_count FROM word_progress WHERE user_id = ? AND word_id = ?')
    .bind('user-a', 'L01-W01')
    .first<{ review_count: number }>();
  assert.equal(wpStillUntouched2?.review_count, 0);
});

test('5. answerId가 UUID가 아니면 400을 돌려주고 crypto.randomUUID()는 통과한다', async (t) => {
  const h = await createTestHarness({ content: makeContent(1) });
  t.after(() => h.dispose());

  const session = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  const q0 = session.plan.steps.find(isQuestion)!;

  for (const badId of ['', 'ans-1', 'not-a-uuid', '12345678-1234-1234-1234-12345678901z']) {
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: q0.slot,
        answerId: badId,
        response: responseForQuestion(q0, true),
      }),
    });
    assert.equal(res.status, 400, `Expected 400 for non-UUID answerId=${JSON.stringify(badId)}`);
  }

  const goodRes = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: q0.slot,
      answerId: crypto.randomUUID(),
      response: responseForQuestion(q0, true),
    }),
  });
  assert.equal(goodRes.status, 200);
});

test('1-복습삭제. 복습 기록이 삭제된 경우: (a) 읽은 뒤 삭제 후 재답변, (b) 처음부터 없음 완료, (c) 없는 상태 후 생성 경합', async (t) => {
  // (a) & (b): Record deleted after initial read -> 409 (0 answers) -> retry with new ID -> 200 & advances, and session can finish without recreating deleted record!
  {
    const h = await createTestHarness({ content: makeContent(1) });
    t.after(() => h.dispose());

    await h.rawDb
      .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
      .bind('user-a', 1, 500)
      .run();
    for (const wordId of ['L01-W01', 'L01-W02']) {
      await h.rawDb
        .prepare(
          'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)',
        )
        .bind('user-a', wordId, '2026-12-01')
        .run();
    }

    const session = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
    const r0 = session.plan.steps[0];
    const r1 = session.plan.steps[1];
    assert.equal(r0.kind, 'review');
    assert.equal(r1.kind, 'review');

    // (a) Delete L01-W01 right before write batch -> 409 and 0 answers saved.
    const firstId = crypto.randomUUID();
    const deleteBeforeWrite = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        await h.rawDb
          .prepare('DELETE FROM word_progress WHERE user_id = ? AND word_id = ?')
          .bind('user-a', r0.word.id)
          .run();
      }
    });
    const res409 = await h.request('/api/answer', {
      method: 'POST',
      customDb: deleteBeforeWrite,
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: r0.slot,
        answerId: firstId,
        response: responseForQuestion(r0, true),
      }),
    });
    assert.equal(res409.status, 409);
    const ansAfter409 = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM answers WHERE user_id = ?')
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(ansAfter409?.c, 0);

    // Retry with new ID -> record is already absent at read time -> 200, advances to r1, record stays absent!
    const retryRes = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: r0.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(r0, true),
      }),
    });
    assert.equal(retryRes.status, 200);
    const afterR0 = ((await retryRes.json()) as AnswerResponsePayload).session;
    assert.equal(deriveSessionProgress(afterR0.plan, afterR0.answers).expectedSlot, r1.slot);
    const stillMissingR0 = await h.rawDb
      .prepare('SELECT word_id FROM word_progress WHERE user_id = ? AND word_id = ?')
      .bind('user-a', r0.word.id)
      .first<{ word_id: string }>();
    assert.equal(stillMissingR0, null);

    // (b) Delete L01-W02 BEFORE answering -> session finishes cleanly to status='completed' without recreating either deleted row!
    await h.rawDb
      .prepare('DELETE FROM word_progress WHERE user_id = ? AND word_id = ?')
      .bind('user-a', r1.word.id)
      .run();
    const finishRes = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: r1.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(r1, true),
      }),
    });
    assert.equal(finishRes.status, 200);
    const finished = ((await finishRes.json()) as AnswerResponsePayload).session;
    assert.equal(finished.status, 'completed');
    const wpRemaining = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM word_progress WHERE user_id = ?')
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(wpRemaining?.c, 0);
  }

  // (c) Read as absent, then row is created before write batch -> 409, answer/version/new row all untouched; next attempt updates the new row!
  {
    const h = await createTestHarness({ content: makeContent(1) });
    t.after(() => h.dispose());

    await h.rawDb
      .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
      .bind('user-a', 1, 500)
      .run();
    await h.rawDb
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)',
      )
      .bind('user-a', 'L01-W01', '2026-12-01')
      .run();

    const session = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
    const r0 = session.plan.steps[0];
    assert.equal(r0.kind, 'review');

    // Delete L01-W01 before initial read so submitAnswer reads wpRow = null.
    await h.rawDb
      .prepare('DELETE FROM word_progress WHERE user_id = ? AND word_id = ?')
      .bind('user-a', r0.word.id)
      .run();

    // Right before write batch, re-create L01-W01 with distinct values -> ASSERT_WORD_PROGRESS_ABSENT_SQL must abort batch -> 409!
    const recreateBeforeWrite = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        await h.rawDb
          .prepare(
            'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 2, 0, ?, 3)',
          )
          .bind('user-a', r0.word.id, '2026-12-08')
          .run();
      }
    });

    const raceRes = await h.request('/api/answer', {
      method: 'POST',
      customDb: recreateBeforeWrite,
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: r0.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(r0, true),
      }),
    });
    assert.equal(raceRes.status, 409);

    const ansCount = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM answers WHERE user_id = ?')
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(ansCount?.c, 0);
    const sessVer = await h.rawDb
      .prepare('SELECT version FROM sessions WHERE user_id = ? AND session_id = ?')
      .bind('user-a', session.sessionId)
      .first<{ version: number }>();
    assert.equal(sessVer?.version, 0);
    const wpUntouched = await h.rawDb
      .prepare('SELECT stage, mastered, next_review_day, review_count FROM word_progress WHERE user_id = ? AND word_id = ?')
      .bind('user-a', r0.word.id)
      .first<{ stage: number; mastered: number; next_review_day: string; review_count: number }>();
    assert.deepEqual(wpUntouched, {
      stage: 2,
      mastered: 0,
      next_review_day: '2026-12-08',
      review_count: 3,
    });

    // Answering again now reads the recreated row and updates it normally (stage 2 -> 3, +14d -> 2026-12-15, count 3 -> 4)!
    const followUp = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: r0.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(r0, true),
      }),
    });
    assert.equal(followUp.status, 200);
    const wpUpdated = await h.rawDb
      .prepare('SELECT stage, mastered, next_review_day, review_count FROM word_progress WHERE user_id = ? AND word_id = ?')
      .bind('user-a', r0.word.id)
      .first<{ stage: number; mastered: number; next_review_day: string; review_count: number }>();
    assert.deepEqual(wpUpdated, {
      stage: 3,
      mastered: 0,
      next_review_day: '2026-12-15',
      review_count: 4,
    });
  }
});

test('3-UUID대소문자. 소문자로 저장 후 대문자로 같은 문제 재전송은 200(1행), 다른 문제는 409다', async (t) => {
  const h = await createTestHarness({ content: makeContent(1) });
  t.after(() => h.dispose());

  const session = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  const questions = session.plan.steps.filter(isQuestion);
  const q0 = questions[0];
  const q1 = questions[1];

  const lowerId = crypto.randomUUID().toLowerCase();
  const upperId = lowerId.toUpperCase();
  assert.notEqual(lowerId, upperId);

  const first = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: q0.slot,
      answerId: lowerId,
      response: responseForQuestion(q0, true),
    }),
  });
  assert.equal(first.status, 200);

  // Resend same question with UPPERCASE UUID -> 200 and still 1 row in answers!
  const replayUpper = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: q0.slot,
      answerId: upperId,
      response: responseForQuestion(q0, true),
    }),
  });
  assert.equal(replayUpper.status, 200);
  const rows = await h.rawDb
    .prepare('SELECT answer_id FROM answers WHERE user_id = ?')
    .bind('user-a')
    .all<{ answer_id: string }>();
  assert.deepEqual(rows.results, [{ answer_id: lowerId }]);

  // Reuse UPPERCASE UUID on a DIFFERENT question -> 409!
  const otherSlotUpper = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: q1.slot,
      answerId: upperId,
      response: responseForQuestion(q1, true),
    }),
  });
  assert.equal(otherSlotUpper.status, 409);
});

test('10a. 만료 경합(순서 고정): 늦은 답이 먼저 저장되면 새 학습 생성은 기존 학습을 이어받는다', async (t) => {
  const startAt = Date.UTC(2026, 11, 1, 13, 0, 0);
  const h = await createTestHarness({ content: makeContent(1), initialNow: startAt });
  t.after(() => h.dispose());

  await h.rawDb
    .prepare('INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)')
    .bind('user-a', 'L01-W01', '2026-12-01')
    .run();

  const s1 = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  const reviewQ = s1.plan.steps[0];
  assert.equal(reviewQ.kind, 'review');

  const appBefore = createApp({
    authenticate: () => 'user-a',
    allowedOrigins: [ALLOWED_ORIGIN],
    content: makeContent(1),
    now: () => startAt + SIX_HOURS_MS - 1,
    random: () => 0.3,
  });
  const appAtExpiry = createApp({
    authenticate: () => 'user-a',
    allowedOrigins: [ALLOWED_ORIGIN],
    content: makeContent(1),
    now: () => startAt + SIX_HOURS_MS,
    random: () => 0.3,
  });

  // Pause POST /api/session right before its write batch (batch #2) and run the late answer to completion first!
  let lateAnsRes!: Response;
  const sessionDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
    if (batchIndex === 2) {
      lateAnsRes = await appBefore.fetch(
        new Request('http://127.0.0.1:8787/api/answer', {
          method: 'POST',
          headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: s1.sessionId,
            slot: reviewQ.slot,
            answerId: crypto.randomUUID(),
            response: responseForQuestion(reviewQ, true),
          }),
        }),
        { DB: h.rawDb },
      );
    }
  });

  const newSessRes = await appAtExpiry.fetch(
    new Request('http://127.0.0.1:8787/api/session', {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
      body: '{}',
    }),
    { DB: sessionDb },
  );

  assert.equal(lateAnsRes.status, 200);
  assert.equal(newSessRes.status, 409);
  const newSessConflict = (await newSessRes.json()) as ConflictResponsePayload;
  assert.equal(newSessConflict.state.session?.sessionId, s1.sessionId);
  assert.equal(newSessConflict.state.session?.status, 'active');

  const sessions = await h.rawDb
    .prepare('SELECT session_id, status FROM sessions WHERE user_id = ?')
    .bind('user-a')
    .all<{ session_id: string; status: string }>();
  assert.deepEqual(sessions.results, [{ session_id: s1.sessionId, status: 'active' }]);

  const ansCount = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM answers WHERE user_id = ?')
    .bind('user-a')
    .first<{ c: number }>();
  assert.equal(ansCount?.c, 1);

  const wp = await h.rawDb
    .prepare('SELECT review_count FROM word_progress WHERE user_id = ? AND word_id = ?')
    .bind('user-a', 'L01-W01')
    .first<{ review_count: number }>();
  assert.equal(wp?.review_count, 1);
});

test('10b. 만료 경합(순서 고정): 새 학습이 먼저 저장되면 늦은 답은 409가 되고 복습이 중복 반영되지 않는다', async (t) => {
  const startAt = Date.UTC(2026, 11, 1, 13, 0, 0);
  const h = await createTestHarness({ content: makeContent(1), initialNow: startAt });
  t.after(() => h.dispose());

  await h.rawDb
    .prepare('INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)')
    .bind('user-a', 'L01-W01', '2026-12-01')
    .run();

  const s1 = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  const reviewQ = s1.plan.steps[0];
  assert.equal(reviewQ.kind, 'review');

  const appBefore = createApp({
    authenticate: () => 'user-a',
    allowedOrigins: [ALLOWED_ORIGIN],
    content: makeContent(1),
    now: () => startAt + SIX_HOURS_MS - 1,
    random: () => 0.3,
  });
  const appAtExpiry = createApp({
    authenticate: () => 'user-a',
    allowedOrigins: [ALLOWED_ORIGIN],
    content: makeContent(1),
    now: () => startAt + SIX_HOURS_MS,
    random: () => 0.3,
  });

  // Pause POST /api/answer right before its write batch (batch #2) and run POST /api/session to completion first!
  let newSessRes!: Response;
  const answerDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
    if (batchIndex === 2) {
      newSessRes = await appAtExpiry.fetch(
        new Request('http://127.0.0.1:8787/api/session', {
          method: 'POST',
          headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
          body: '{}',
        }),
        { DB: h.rawDb },
      );
    }
  });

  const lateAnsRes = await appBefore.fetch(
    new Request('http://127.0.0.1:8787/api/answer', {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: s1.sessionId,
        slot: reviewQ.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(reviewQ, true),
      }),
    }),
    { DB: answerDb },
  );

  assert.equal(newSessRes.status, 200);
  const newSessBody = (await newSessRes.json()) as AppStatePayload;
  const s2Id = newSessBody.session?.sessionId;
  assert(s2Id && s2Id !== s1.sessionId);

  assert.equal(lateAnsRes.status, 409);
  const conflictBody = (await lateAnsRes.json()) as ConflictResponsePayload;
  assert.equal(conflictBody.state.session?.sessionId, s2Id);

  const sessions = await h.rawDb
    .prepare('SELECT session_id, status FROM sessions WHERE user_id = ? ORDER BY day ASC')
    .bind('user-a')
    .all<{ session_id: string; status: string }>();
  assert.deepEqual(sessions.results, [
    { session_id: s1.sessionId, status: 'expired' },
    { session_id: s2Id, status: 'active' },
  ]);

  const ansCount = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM answers WHERE user_id = ?')
    .bind('user-a')
    .first<{ c: number }>();
  assert.equal(ansCount?.c, 0);

  const wp = await h.rawDb
    .prepare('SELECT review_count FROM word_progress WHERE user_id = ? AND word_id = ?')
    .bind('user-a', 'L01-W01')
    .first<{ review_count: number }>();
  assert.equal(wp?.review_count, 0);
});

test('10c. 만료 경합(동시 실행): 두 요청을 동시에 보내도 새 학습 응답이 성공하고 복습이 중복 반영되지 않는다', async (t) => {
  const startAt = Date.UTC(2026, 11, 1, 13, 0, 0);
  const h = await createTestHarness({ content: makeContent(1), initialNow: startAt });
  t.after(() => h.dispose());

  await h.rawDb
    .prepare('INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)')
    .bind('user-a', 'L01-W01', '2026-12-01')
    .run();

  const day1 = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
  const s1 = day1.session!;
  const reviewQ = s1.plan.steps[0];
  assert.equal(reviewQ.kind, 'review');

  const appBefore = createApp({
    authenticate: () => 'user-a',
    allowedOrigins: [ALLOWED_ORIGIN],
    content: makeContent(1),
    now: () => startAt + SIX_HOURS_MS - 1,
    random: () => 0.3,
  });
  const appAtExpiry = createApp({
    authenticate: () => 'user-a',
    allowedOrigins: [ALLOWED_ORIGIN],
    content: makeContent(1),
    now: () => startAt + SIX_HOURS_MS,
    random: () => 0.3,
  });

  const [ansRes, newSessionRes] = await Promise.all([
    appBefore.fetch(
      new Request('http://127.0.0.1:8787/api/answer', {
        method: 'POST',
        headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: s1.sessionId,
          slot: reviewQ.slot,
          answerId: crypto.randomUUID(),
          response: responseForQuestion(reviewQ, true),
        }),
      }),
      h.env,
    ),
    appAtExpiry.fetch(
      new Request('http://127.0.0.1:8787/api/session', {
        method: 'POST',
        headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
        body: '{}',
      }),
      h.env,
    ),
  ]);

  const wp = await h.rawDb
    .prepare('SELECT review_count FROM word_progress WHERE user_id = ? AND word_id = ?')
    .bind('user-a', 'L01-W01')
    .first<{ review_count: number }>();

  if (ansRes.status === 200) {
    assert([200, 409].includes(newSessionRes.status));
    const newSessState =
      newSessionRes.status === 200
        ? ((await newSessionRes.json()) as AppStatePayload)
        : ((await newSessionRes.json()) as ConflictResponsePayload).state;
    assert.equal(wp?.review_count, 1);
    assert.equal(newSessState.session?.sessionId, s1.sessionId);
  } else {
    assert.equal(ansRes.status, 409);
    assert.equal(newSessionRes.status, 200);
    const newSessBody = (await newSessionRes.json()) as AppStatePayload;
    assert.equal(wp?.review_count, 0);
    assert(newSessBody.session && newSessBody.session.sessionId !== s1.sessionId);
  }
});

test('11. batch 마지막 문장이 실패하면 전체가 취소되고 같은 UUID로 재시도하면 성공한다', async (t) => {
  // Independent fresh DB with 1 due review word (L01-W01) + 1 uncompleted lesson (2강) to verify rollback of ALL 5 changes:
  // answers, review word_progress UPDATE, lesson_progress INSERT, new words INSERT, and sessions UPDATE!
  const h = await createTestHarness({ content: makeContent(2) });
  t.after(() => h.dispose());

  await h.rawDb
    .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
    .bind('user-a', 1, 500)
    .run();
  await h.rawDb
    .prepare(
      'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)',
    )
    .bind('user-a', 'L01-W01', '2026-12-01')
    .run();
  await h.rawDb
    .prepare(
      "CREATE TRIGGER fail_forced_last_stmt BEFORE INSERT ON lesson_progress WHEN NEW.user_id = '__forced_last_stmt__' BEGIN SELECT RAISE(ABORT, 'forced_last_stmt_failure'); END",
    )
    .run();

  let session = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  const questions = session.plan.steps.filter(isQuestion);
  const reviewQ = questions[0];
  assert.equal(reviewQ.kind, 'review');

  function makeAppendFailingLastDb() {
    let batchCount = 0;
    let failedError: unknown = null;
    let appendedAtIndex = -1;
    const db: D1Database = {
      prepare: (sql) => h.rawDb.prepare(sql),
      exec: (sql) => h.rawDb.exec(sql),
      async batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]) {
        batchCount++;
        if (batchCount === 2) {
          appendedAtIndex = statements.length;
          const failingLast = h.rawDb.prepare(
            "INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES ('__forced_last_stmt__', 1, 0)",
          );
          try {
            return await h.rawDb.batch<T>([...statements, failingLast]);
          } catch (error) {
            failedError = error;
            throw error;
          }
        }
        return h.rawDb.batch<T>(statements);
      },
    };
    return {
      db,
      getFailedError: () => failedError,
      getAppendedAtIndex: () => appendedAtIndex,
    };
  }

  function errorText(err: unknown): string {
    let text = '';
    let cur: unknown = err;
    for (let i = 0; i < 4 && cur !== null && cur !== undefined; i++) {
      if (cur instanceof Error) text += ' ' + cur.message;
      else if (typeof cur === 'object' && 'message' in cur && typeof cur.message === 'string') {
        text += ' ' + cur.message;
      } else text += ' ' + String(cur);
      cur = typeof cur === 'object' && 'cause' in cur ? (cur as { cause?: unknown }).cause : undefined;
    }
    return text;
  }

  // Case A: Review answer batch (answers INSERT + word_progress UPDATE + sessions UPDATE + appended failing LAST statement)
  const reviewAnsId = crypto.randomUUID();
  const reviewFailHook = makeAppendFailingLastDb();
  const failedReview = await h.request('/api/answer', {
    method: 'POST',
    customDb: reviewFailHook.db,
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: reviewQ.slot,
      answerId: reviewAnsId,
      response: responseForQuestion(reviewQ, true),
    }),
  });
  assert.equal(failedReview.status, 500);
  assert(reviewFailHook.getAppendedAtIndex() >= 5);
  assert(errorText(reviewFailHook.getFailedError()).includes('forced_last_stmt_failure'));

  // Verify COMPLETE rollback of answers, word_progress review update, and sessions version!
  const rbReviewAns = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM answers WHERE user_id = ? AND answer_id = ?')
    .bind('user-a', reviewAnsId)
    .first<{ c: number }>();
  const rbReviewWp = await h.rawDb
    .prepare('SELECT stage, next_review_day, review_count FROM word_progress WHERE user_id = ? AND word_id = ?')
    .bind('user-a', 'L01-W01')
    .first<{ stage: number; next_review_day: string; review_count: number }>();
  const rbReviewVer = await h.rawDb
    .prepare('SELECT version FROM sessions WHERE user_id = ? AND session_id = ?')
    .bind('user-a', session.sessionId)
    .first<{ version: number }>();
  assert.equal(rbReviewAns?.c, 0);
  assert.deepEqual(rbReviewWp, { stage: 0, next_review_day: '2026-12-01', review_count: 0 });
  assert.equal(rbReviewVer?.version, 0);

  // Retry review with EXACT SAME UUID -> 200!
  const retriedReview = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: reviewQ.slot,
      answerId: reviewAnsId,
      response: responseForQuestion(reviewQ, true),
    }),
  });
  assert.equal(retriedReview.status, 200);
  session = ((await retriedReview.json()) as AnswerResponsePayload).session;

  // Advance through Lesson 2 up to the final question.
  for (let i = 1; i < questions.length - 1; i++) {
    const q = questions[i];
    const r = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: q.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q, true),
      }),
    });
    assert.equal(r.status, 200);
    session = ((await r.json()) as AnswerResponsePayload).session;
  }

  // Case B: Final lesson answer batch (answers INSERT + lesson_progress INSERT + 15 new word_progress INSERTs + sessions completion UPDATE + snapshot SELECTs + appended failing LAST statement)
  const lastQ = questions[questions.length - 1];
  const lastAnswerId = crypto.randomUUID();
  const verBeforeLast = await h.rawDb
    .prepare('SELECT version FROM sessions WHERE user_id = ? AND session_id = ?')
    .bind('user-a', session.sessionId)
    .first<{ version: number }>();
  const finalFailHook = makeAppendFailingLastDb();

  const failedLast = await h.request('/api/answer', {
    method: 'POST',
    customDb: finalFailHook.db,
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: lastQ.slot,
      answerId: lastAnswerId,
      response: responseForQuestion(lastQ, true),
    }),
  });
  assert.equal(failedLast.status, 500);
  assert(finalFailHook.getAppendedAtIndex() >= 20);
  assert(errorText(finalFailHook.getFailedError()).includes('forced_last_stmt_failure'));

  // Verify COMPLETE rollback of answers, lesson_progress (Lesson 2), 15 new words, and session completion!
  const rolledBackAns = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM answers WHERE user_id = ? AND answer_id = ?')
    .bind('user-a', lastAnswerId)
    .first<{ c: number }>();
  const rolledBackLesson2 = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM lesson_progress WHERE user_id = ? AND lesson_number = 2')
    .bind('user-a')
    .first<{ c: number }>();
  const rolledBackWords = await h.rawDb
    .prepare("SELECT COUNT(*) AS c FROM word_progress WHERE user_id = ? AND word_id LIKE 'L02-%'")
    .bind('user-a')
    .first<{ c: number }>();
  const rolledBackSess = await h.rawDb
    .prepare('SELECT status, version FROM sessions WHERE user_id = ? AND session_id = ?')
    .bind('user-a', session.sessionId)
    .first<{ status: string; version: number }>();
  assert.equal(rolledBackAns?.c, 0);
  assert.equal(rolledBackLesson2?.c, 0);
  assert.equal(rolledBackWords?.c, 0);
  assert.deepEqual(rolledBackSess, { status: 'active', version: verBeforeLast?.version });

  // Retry final answer with EXACT SAME UUID -> 200 and ALL changes commit together!
  const retriedLast = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: lastQ.slot,
      answerId: lastAnswerId,
      response: responseForQuestion(lastQ, true),
    }),
  });
  assert.equal(retriedLast.status, 200);
  const completedPayload = (await retriedLast.json()) as AnswerResponsePayload;
  assert.equal(completedPayload.session.status, 'completed');

  const committedLesson2 = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM lesson_progress WHERE user_id = ? AND lesson_number = 2')
    .bind('user-a')
    .first<{ c: number }>();
  const committedWords = await h.rawDb
    .prepare("SELECT COUNT(*) AS c FROM word_progress WHERE user_id = ? AND word_id LIKE 'L02-%'")
    .bind('user-a')
    .first<{ c: number }>();
  assert.equal(committedLesson2?.c, 1);
  assert.equal(committedWords?.c, 15);

  const replayCompleted = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: session.sessionId,
      slot: lastQ.slot,
      answerId: lastAnswerId,
      response: responseForQuestion(lastQ, true),
    }),
  });
  assert.equal(replayCompleted.status, 200);
});

test('보안: 401 DB 미조회, 사용자 분리, Origin/Content-Type/4KB/입력 검증, 405/404, 실제 서비스 시작 파일 401과 dev-user 미포함', async (t) => {
  const h = await createTestHarness({ content: makeContent(1), userId: null });
  t.after(() => h.dispose());

  const callsBefore = h.metrics.calls;
  const unauthRes = await h.request('/api/state');
  assert.equal(unauthRes.status, 401);
  assert.equal(h.metrics.calls, callsBefore);
  assert.equal(unauthRes.headers.get('Access-Control-Allow-Origin'), null);

  h.setUser('user-a');
  const sA = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  const qA = sA.plan.steps.find(isQuestion)!;
  const sharedAnswerId = crypto.randomUUID();
  const saveA = await h.request('/api/answer', {
    method: 'POST',
    headers: { 'X-User-Id': 'user-b' },
    body: JSON.stringify({
      userId: 'user-b',
      sessionId: sA.sessionId,
      slot: qA.slot,
      answerId: sharedAnswerId,
      response: responseForQuestion(qA, true),
    }),
  });
  assert.equal(saveA.status, 200);

  h.setUser('user-b');
  const stateB = (await (await h.request('/api/state?userId=user-a', {
    headers: { 'X-User-Id': 'user-a' },
  })).json()) as AppStatePayload;
  assert.equal(stateB.session, null);

  const crossRes = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: sA.sessionId,
      slot: qA.slot,
      answerId: crypto.randomUUID(),
      response: 0,
    }),
  });
  assert.equal(crossRes.status, 404);

  const sB = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  const qB = sB.plan.steps.find(isQuestion)!;
  const saveB = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: sB.sessionId,
      slot: qB.slot,
      answerId: sharedAnswerId,
      response: responseForQuestion(qB, true),
    }),
  });
  assert.equal(saveB.status, 200);

  assert.equal((await h.request('/api/session', { method: 'POST', origin: null })).status, 403);
  assert.equal((await h.request('/api/session', { method: 'POST', origin: 'https://evil.example' })).status, 403);
  assert.equal((await h.request('/api/session', { method: 'POST', origin: 'null' })).status, 403);

  assert.equal((await h.request('/api/session', { method: 'POST', contentType: null })).status, 415);
  assert.equal((await h.request('/api/session', { method: 'POST', contentType: 'text/plain' })).status, 415);

  const hugeBody = JSON.stringify({ padding: 'x'.repeat(5000) });
  assert.equal((await h.request('/api/answer', { method: 'POST', body: hugeBody })).status, 413);
  const lyingReq = new Request('http://127.0.0.1:8787/api/answer', {
    method: 'POST',
    headers: {
      Origin: ALLOWED_ORIGIN,
      'Content-Type': 'application/json',
      'Content-Length': '10',
    },
    body: hugeBody,
  });
  assert.equal((await h.app.fetch(lyingReq, h.env)).status, 413);

  assert.equal((await h.request('/api/answer', { method: 'POST', body: '{bad' })).status, 400);
  const nextQ = deriveSessionProgress(sB.plan, [
    { slot: qB.slot, answerId: sharedAnswerId, correct: true, answeredAt: 1000 },
  ]).nextQuestion!;
  assert.equal(
    (await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: sB.sessionId,
        slot: nextQ.slot,
        answerId: crypto.randomUUID(),
        response: 99,
      }),
    })).status,
    400,
  );
  assert.equal(
    (await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: sB.sessionId,
        slot: nextQ.slot,
        answerId: crypto.randomUUID(),
        response: 'not-a-number',
      }),
    })).status,
    400,
  );

  let bSession = ((await (await h.request('/api/state')).json()) as AppStatePayload).session!;
  while (true) {
    const d = deriveSessionProgress(bSession.plan, bSession.answers);
    assert(d.nextQuestion);
    if (d.nextQuestion.kind === 'sentence') break;
    const r = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: bSession.sessionId,
        slot: d.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(d.nextQuestion, true),
      }),
    });
    assert.equal(r.status, 200);
    bSession = ((await r.json()) as AnswerResponsePayload).session;
  }
  const sentenceQ = deriveSessionProgress(bSession.plan, bSession.answers).nextQuestion!;
  assert.equal(sentenceQ.kind, 'sentence');
  for (const badTiles of [[0], [0, 0], [0, 999]]) {
    assert.equal(
      (await h.request('/api/answer', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: bSession.sessionId,
          slot: sentenceQ.slot,
          answerId: crypto.randomUUID(),
          response: badTiles,
        }),
      })).status,
      400,
    );
  }

  const m405 = await h.request('/api/state', { method: 'POST' });
  assert.equal(m405.status, 405);
  assert.equal(m405.headers.get('Allow'), 'GET');
  assert.equal((await h.request('/api/session', { method: 'GET' })).status, 405);
  assert.equal((await h.request('/api/nope', { method: 'GET' })).status, 404);

  const nonLocalDev = await devWorker.fetch(
    new Request('https://example.com/api/state'),
    h.env,
  );
  assert.equal(nonLocalDev.status, 403);

  const prodLocal = await prodWorker.fetch(
    new Request('http://localhost:8787/api/state', {
      headers: { 'X-User-Id': 'dev-user' },
    }),
    h.env,
  );
  assert.equal(prodLocal.status, 401);

  const outDir = await mkdtemp(join(ROOT, 'test', 'prod-bundle-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  await execFileAsync(
    'wrangler',
    ['deploy', '--dry-run', '--outdir', outDir, '--config', join(ROOT, 'wrangler.jsonc')],
    {
      cwd: ROOT,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    },
  );
  const files = await readdir(outDir);
  assert(files.length > 0);
  for (const file of files) {
    if (!file.endsWith('.js') && !file.endsWith('.mjs')) continue;
    const bundleText = await readFile(join(outDir, file), 'utf8');
    assert(!bundleText.includes('dev-user'), `Production bundle ${file} must not contain dev-user`);
  }
});

test('사용량: 복습 80개와 새 강의가 있는 하루가 쓰기 2,000행·읽기 100,000행 이하이다', async (t) => {
  const content = makeContent(7);
  const h = await createTestHarness({ content });
  t.after(() => h.dispose());

  for (let n = 1; n <= 6; n++) {
    await h.rawDb
      .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
      .bind('user-a', n, 1000)
      .run();
  }
  const dueWords = content.lessons.slice(0, 6).flatMap((l) => l.words).slice(0, 80);
  for (const w of dueWords) {
    await h.rawDb
      .prepare('INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)')
      .bind('user-a', w.id, '2026-12-01')
      .run();
  }

  h.metrics.rowsRead = 0;
  h.metrics.rowsWritten = 0;

  assert.equal((await h.request('/api/state')).status, 200);
  const startState = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
  let session = startState.session!;
  assert.equal(session.plan.steps.filter((s) => s.kind === 'review').length, 80);
  assert.equal(session.plan.lesson?.number, 7);

  let answered = 0;
  while (session.status !== 'completed') {
    const derived = deriveSessionProgress(session.plan, session.answers);
    assert(derived.nextQuestion);
    h.advance(2_000);
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: derived.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(derived.nextQuestion, true),
      }),
    });
    assert.equal(res.status, 200);
    session = ((await res.json()) as AnswerResponsePayload).session;
    answered++;
  }

  assert.equal(answered, 80 + 15 + 8);
  console.log(
    `[D1 usage: 80 reviews + 1 new lesson] rows_read=${h.metrics.rowsRead}, rows_written=${h.metrics.rowsWritten}`,
  );
  assert(
    h.metrics.rowsWritten <= 2000,
    `Expected rows_written <= 2000, got ${h.metrics.rowsWritten}`,
  );
  assert(
    h.metrics.rowsRead <= 100000,
    `Expected rows_read <= 100000, got ${h.metrics.rowsRead}`,
  );
});

test('3단계 Access JWT 연동: 유효한 RS256 토큰으로 소문자 sub 저장, logoutUrl 구분, 이메일 미저장', async (t) => {
  const h = await createTestHarness({ content: makeContent(1) });
  t.after(() => h.dispose());

  const teamDomain = 'https://example-team.cloudflareaccess.com';
  const policyAud = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const subUpper = 'AABBCCDD-1122-4334-8556-778899AABBCC';
  const nowMs = Date.UTC(2026, 11, 1, 1, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);

  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const publicJwk: JWK = { ...(await exportJWK(publicKey)), kid: 'k-1', alg: 'RS256', use: 'sig' };
  const fetchImpl: FetchImplementation = async () =>
    new Response(JSON.stringify({ keys: [publicJwk] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

  const token = await new SignJWT({
    iss: teamDomain,
    aud: [policyAud],
    sub: subUpper,
    type: 'app',
    email: 'private-example@example.test',
    exp: nowSec + 300,
    nbf: nowSec - 10,
    iat: nowSec - 10,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'k-1' })
    .sign(privateKey);

  const accessApp = createApp({
    authenticate: createAccessAuthenticator({ fetchImpl, now: () => nowMs }),
    allowedOrigins: (req) => [new URL(req.url).origin],
    content: makeContent(1),
    logoutUrl: '/cdn-cgi/access/logout',
    now: () => nowMs,
    random: () => 0.3,
  });

  const env: WorkerEnv = { DB: h.rawDb, TEAM_DOMAIN: teamDomain, POLICY_AUD: policyAud };
  const stateRes = await accessApp.fetch(
    new Request('https://app.example/api/state', {
      headers: { 'Cf-Access-Jwt-Assertion': token },
    }),
    env,
  );
  assert.equal(stateRes.status, 200);
  const stateText = await stateRes.text();
  assert(!stateText.includes('private-example@example.test'));
  const state = JSON.parse(stateText) as AppStatePayload;
  assert.equal(state.logoutUrl, '/cdn-cgi/access/logout');

  const startRes = await accessApp.fetch(
    new Request('https://app.example/api/session', {
      method: 'POST',
      headers: {
        Origin: 'https://app.example',
        'Content-Type': 'application/json',
        'Cf-Access-Jwt-Assertion': token,
      },
      body: '{}',
    }),
    env,
  );
  assert.equal(startRes.status, 200);

  const stored = await h.rawDb
    .prepare('SELECT user_id FROM sessions')
    .all<{ user_id: string }>();
  assert.deepEqual(stored.results, [{ user_id: subUpper.toLowerCase() }]);

  // Dev worker returns logoutUrl: null.
  const devState = (await (
    await devWorker.fetch(new Request('http://127.0.0.1:8787/api/state'), { DB: h.rawDb })
  ).json()) as AppStatePayload;
  assert.equal(devState.logoutUrl, null);
});

test('3단계 기록 내려받기: 사용자 분리, 민감·원문 필드 제외, 빈 기록, 단일 batch, 헤더와 405', async (t) => {
  const h = await createTestHarness({ content: makeContent(1) });
  t.after(() => h.dispose());

  // Non-GET -> 405
  const postExport = await h.request('/api/export', { method: 'POST' });
  assert.equal(postExport.status, 405);
  assert.equal(postExport.headers.get('Allow'), 'GET');

  // Empty user -> 200 with empty arrays & required headers.
  const emptyRes = await h.request('/api/export');
  assert.equal(emptyRes.status, 200);
  assert.equal(
    emptyRes.headers.get('Content-Disposition'),
    'attachment; filename="english-basics-records.json"',
  );
  assert.equal(emptyRes.headers.get('Cache-Control'), 'no-store');
  const emptyBody = (await emptyRes.json()) as ExportRecordsV2Payload;
  assert.deepEqual(emptyBody, {
    format: 'english-basics-export',
    version: 2,
    exportedAt: '2026-12-01T01:00:00.000Z',
    sessions: [],
    answers: [],
    words: [],
    lessons: [],
    settings: null,
    units: [],
    items: [],
    mockExams: [],
    mockExamAnswers: [],
  });

  // Create data for user-a and user-b.
  const sA = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  const qA = sA.plan.steps.find(isQuestion)!;
  assert.equal(
    (await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: sA.sessionId,
        slot: qA.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(qA, true),
      }),
    })).status,
    200,
  );
  await h.rawDb
    .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, 1, 1234)')
    .bind('user-a')
    .run();
  await h.rawDb
    .prepare(
      'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 1, 0, ?, 1)',
    )
    .bind('user-a', 'L01-W01', '2026-12-04')
    .run();

  h.setUser('user-b');
  const sB = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  assert(sB.sessionId !== sA.sessionId);

  // Export for user-a uses exactly ONE read batch and excludes user-b, user_id, plan_json!
  h.setUser('user-a');
  const batchesBefore = h.metrics.batchCalls;
  const callsBefore = h.metrics.calls;
  const expRes = await h.request('/api/export');
  assert.equal(expRes.status, 200);
  assert.equal(h.metrics.batchCalls - batchesBefore, 1);
  assert.equal(h.metrics.calls - callsBefore, 1);

  const rawText = await expRes.text();
  assert(!rawText.includes('user-a'));
  assert(!rawText.includes('user-b'));
  assert(!rawText.includes(sB.sessionId));
  assert(!rawText.includes('plan_json'));
  assert(!rawText.includes('planJson'));
  assert(!rawText.includes('l1word1')); // No content text from plan_json!

  const parsed = JSON.parse(rawText) as ExportRecordsV2Payload;
  assert.equal(parsed.format, 'english-basics-export');
  assert.equal(parsed.version, 2);
  assert.equal(parsed.sessions.length, 1);
  assert.equal(parsed.sessions[0].sessionId, sA.sessionId);
  assert.equal(parsed.answers.length, 1);
  assert.equal(parsed.answers[0].slot, qA.slot);
  assert.equal(parsed.words.length, 1);
  assert.equal(parsed.lessons.length, 1);
  assert.equal(parsed.settings, null);
  assert.deepEqual(parsed.units, []);
  assert.deepEqual(parsed.items, []);
  assert.deepEqual(parsed.mockExams, []);
  assert.deepEqual(parsed.mockExamAnswers, []);
});

test('3단계 기록 삭제: 사용자 분리, 네 테이블 삭제, 마지막 문장 실패 시 롤백, 재실행, 입력·Origin 검증, 삭제 후 재시작과 404', async (t) => {
  const h = await createTestHarness({ content: makeContent(1) });
  t.after(() => h.dispose());

  // Validation checks on POST /api/delete
  assert.equal((await h.request('/api/delete', { method: 'GET' })).status, 405);
  assert.equal(
    (await h.request('/api/delete', {
      method: 'POST',
      origin: 'https://evil.example',
      body: USER_A_DELETE_BODY,
    })).status,
    403,
  );
  assert.equal(
    (await h.request('/api/delete', {
      method: 'POST',
      contentType: 'text/plain',
      body: USER_A_DELETE_BODY,
    })).status,
    415,
  );
  assert.equal(
    (await h.request('/api/delete', {
      method: 'POST',
      body: JSON.stringify({ confirm: 'WRONG' }),
    })).status,
    400,
  );
  assert.equal(
    (await h.request('/api/delete', {
      method: 'POST',
      body: JSON.stringify({ confirm: 'DELETE_MY_RECORDS', accountKey: USER_A_KEY, extra: true }),
    })).status,
    400,
  );

  // Seed all 4 tables for BOTH user-a and user-b.
  const sA = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  const qA = sA.plan.steps.find(isQuestion)!;
  const oldAnswerIdA = crypto.randomUUID();
  assert.equal(
    (await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: sA.sessionId,
        slot: qA.slot,
        answerId: oldAnswerIdA,
        response: responseForQuestion(qA, true),
      }),
    })).status,
    200,
  );
  await h.rawDb
    .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, 1, 100)')
    .bind('user-a')
    .run();
  await h.rawDb
    .prepare('INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)')
    .bind('user-a', 'L01-W01', '2026-12-02')
    .run();

  h.setUser('user-b');
  const sB = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  const qB = sB.plan.steps.find(isQuestion)!;
  assert.equal(
    (await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: sB.sessionId,
        slot: qB.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(qB, true),
      }),
    })).status,
    200,
  );
  await h.rawDb
    .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, 1, 100)')
    .bind('user-b')
    .run();
  await h.rawDb
    .prepare('INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)')
    .bind('user-b', 'L01-W01', '2026-12-02')
    .run();

  // If the last statement of delete batch fails -> ALL 4 tables roll back!
  h.setUser('user-a');
  await h.rawDb
    .prepare(
      "CREATE TRIGGER fail_delete_last BEFORE INSERT ON lesson_progress WHEN NEW.user_id = '__fail_del__' BEGIN SELECT RAISE(ABORT, 'delete_last_failed'); END",
    )
    .run();
  const failDeleteDb: D1Database = {
    prepare: (sql) => h.rawDb.prepare(sql),
    exec: (sql) => h.rawDb.exec(sql),
    async batch<T = Record<string, unknown>>(stmts: D1PreparedStatement[]) {
      const failingLast = h.rawDb.prepare(
        "INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES ('__fail_del__', 1, 0)",
      );
      return h.rawDb.batch<T>([...stmts, failingLast]);
    },
  };
  const failedDelRes = await h.request('/api/delete', {
    method: 'POST',
    customDb: failDeleteDb,
    body: USER_A_DELETE_BODY,
  });
  assert.equal(failedDelRes.status, 500);
  for (const table of ['answers', 'sessions', 'word_progress', 'lesson_progress']) {
    const c = await h.rawDb
      .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE user_id = ?`)
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(c?.c, 1, `Expected ${table} to roll back on delete failure`);
  }

  // Real delete succeeds -> all 4 tables empty for user-a, all 4 tables intact for user-b!
  const delRes = await h.request('/api/delete', {
    method: 'POST',
    body: USER_A_DELETE_BODY,
  });
  assert.equal(delRes.status, 200);
  const delState = (await delRes.json()) as AppStatePayload;
  assert.equal(delState.session, null);
  assert.equal(delState.completedLessonCount, 0);
  assert.equal(delState.masteredWordCount, 0);

  for (const table of ['answers', 'sessions', 'word_progress', 'lesson_progress']) {
    const cA = await h.rawDb
      .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE user_id = ?`)
      .bind('user-a')
      .first<{ c: number }>();
    const cB = await h.rawDb
      .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE user_id = ?`)
      .bind('user-b')
      .first<{ c: number }>();
    assert.equal(cA?.c, 0, `Expected ${table} empty for user-a`);
    assert.equal(cB?.c, 1, `Expected ${table} preserved for user-b`);
  }

  // Deleting again when already empty still returns 200!
  const delAgain = await h.request('/api/delete', {
    method: 'POST',
    body: USER_A_DELETE_BODY,
  });
  assert.equal(delAgain.status, 200);

  // Sending old answerId to deleted session returns 404 (same as another user's session!).
  const replayDeleted = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: sA.sessionId,
      slot: qA.slot,
      answerId: oldAnswerIdA,
      response: responseForQuestion(qA, true),
    }),
  });
  const otherUserSess = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: sB.sessionId,
      slot: qB.slot,
      answerId: crypto.randomUUID(),
      response: responseForQuestion(qB, true),
    }),
  });
  assert.equal(replayDeleted.status, 404);
  assert.equal(otherUserSess.status, 404);
  assert.deepEqual(await replayDeleted.json(), await otherUserSess.json());

  // Can start fresh from Lesson 1 after delete!
  const freshStart = await h.request('/api/session', { method: 'POST' });
  assert.equal(freshStart.status, 200);
  const freshState = (await freshStart.json()) as AppStatePayload;
  assert.equal(freshState.session?.plan.lesson?.number, 1);
});

test('3단계 삭제 동시 요청(순서 고정) 및 개수·합계가 같고 내용만 다른 경우 학습 시작 취소', async (t) => {
  async function assertAllTablesEmpty(db: D1Database, userId: string) {
    for (const table of ['answers', 'sessions', 'word_progress', 'lesson_progress']) {
      const c = await db
        .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE user_id = ?`)
        .bind(userId)
        .first<{ c: number }>();
      assert.equal(c?.c, 0, `Expected ${table} to be empty for ${userId}`);
    }
  }

  // (1) Answer: read -> delete -> write => answer returns 404 (FK caught), ALL 4 tables stay 0 rows!
  {
    const h = await createTestHarness({ content: makeContent(1) });
    t.after(() => h.dispose());

    const s = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
    const q0 = s.plan.steps.find(isQuestion)!;
    const deleteBeforeAnswerWrite = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        const del = await h.request('/api/delete', {
          method: 'POST',
          body: USER_A_DELETE_BODY,
        });
        assert.equal(del.status, 200);
      }
    });
    const ansRes = await h.request('/api/answer', {
      method: 'POST',
      customDb: deleteBeforeAnswerWrite,
      body: JSON.stringify({
        sessionId: s.sessionId,
        slot: q0.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q0, true),
      }),
    });
    assert.equal(ansRes.status, 404);
    await assertAllTablesEmpty(h.rawDb, 'user-a');
  }

  // (2) Answer: write -> delete => answer commits first, then delete wipes ALL 4 tables!
  {
    const h = await createTestHarness({ content: makeContent(1) });
    t.after(() => h.dispose());

    const s = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
    const q0 = s.plan.steps.find(isQuestion)!;
    const ansRes = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: s.sessionId,
        slot: q0.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q0, true),
      }),
    });
    assert.equal(ansRes.status, 200);
    const delRes = await h.request('/api/delete', {
      method: 'POST',
      body: USER_A_DELETE_BODY,
    });
    assert.equal(delRes.status, 200);
    await assertAllTablesEmpty(h.rawDb, 'user-a');
  }

  // (3) Session start (with existing records): read -> delete -> write => 409, ALL 4 tables stay 0 rows!
  {
    const h = await createTestHarness({ content: makeContent(2) });
    t.after(() => h.dispose());

    await h.rawDb
      .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, 1, 500)')
      .bind('user-a')
      .run();
    await h.rawDb
      .prepare('INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)')
      .bind('user-a', 'L01-W01', '2026-12-01')
      .run();

    const deleteBeforeStartWrite = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        const del = await h.request('/api/delete', {
          method: 'POST',
          body: USER_A_DELETE_BODY,
        });
        assert.equal(del.status, 200);
      }
    });
    const startRes = await h.request('/api/session', {
      method: 'POST',
      customDb: deleteBeforeStartWrite,
    });
    assert.equal(startRes.status, 409);
    await assertAllTablesEmpty(h.rawDb, 'user-a');
  }

  // (4) Session start: write -> delete => all 4 tables empty!
  {
    const h = await createTestHarness({ content: makeContent(1) });
    t.after(() => h.dispose());

    assert.equal((await h.request('/api/session', { method: 'POST' })).status, 200);
    assert.equal(
      (await h.request('/api/delete', {
        method: 'POST',
        body: USER_A_DELETE_BODY,
      })).status,
      200,
    );
    await assertAllTablesEmpty(h.rawDb, 'user-a');
  }

  // (5) Empty state: session start read -> delete (creates user_sync revision 1) -> pre-delete write returns 409,
  // and subsequent fresh start succeeds with 200 + Lesson 1!
  {
    const h = await createTestHarness({ content: makeContent(1) });
    t.after(() => h.dispose());

    const deleteBeforeEmptyStart = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        assert.equal(
          (await h.request('/api/delete', {
            method: 'POST',
            body: USER_A_DELETE_BODY,
          })).status,
          200,
        );
      }
    });
    const startRes = await h.request('/api/session', {
      method: 'POST',
      customDb: deleteBeforeEmptyStart,
    });
    assert.equal(startRes.status, 409);
    await assertAllTablesEmpty(h.rawDb, 'user-a');

    const freshStartRes = await h.request('/api/session', { method: 'POST' });
    assert.equal(freshStartRes.status, 200);
    const body = (await freshStartRes.json()) as AppStatePayload;
    assert.equal(body.session?.plan.lesson?.number, 1);
  }

  // (6) Same counts & same sums, DIFFERENT content in word_progress -> session start MUST abort (409) and create 0 sessions!
  {
    const h = await createTestHarness({ content: makeContent(2) });
    t.after(() => h.dispose());

    await h.rawDb
      .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, 1, 500)')
      .bind('user-a')
      .run();
    await h.rawDb
      .prepare('INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 1, 0, ?, 1)')
      .bind('user-a', 'L01-W01', '2026-12-01')
      .run();
    await h.rawDb
      .prepare('INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)')
      .bind('user-a', 'L01-W02', '2026-12-01')
      .run();
    await h.rawDb
      .prepare('INSERT INTO user_sync (user_id, revision) VALUES (?, 0)')
      .bind('user-a')
      .run();

    // Swap stage & review_count between L01-W01 and L01-W02 right before write batch (bumping user_sync.revision):
    // COUNT(*) = 2, SUM(stage) = 1, SUM(review_count) = 1, SUM(mastered) = 0 — ALL IDENTICAL, ONLY CONTENT + REVISION DIFFER!
    const swapContentBeforeStart = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        await h.rawDb.batch([
          h.rawDb
            .prepare('UPDATE word_progress SET stage = 0, review_count = 0 WHERE user_id = ? AND word_id = ?')
            .bind('user-a', 'L01-W01'),
          h.rawDb
            .prepare('UPDATE word_progress SET stage = 1, review_count = 1 WHERE user_id = ? AND word_id = ?')
            .bind('user-a', 'L01-W02'),
          h.rawDb
            .prepare('UPDATE user_sync SET revision = revision + 1 WHERE user_id = ?')
            .bind('user-a'),
        ]);
      }
    });

    const startRes = await h.request('/api/session', {
      method: 'POST',
      customDb: swapContentBeforeStart,
    });
    assert.equal(startRes.status, 409);
    const sessCount = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?')
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(sessCount?.c, 0);
  }
});

test('3단계 기록 삭제: 확인 창을 연 계정과 로그인한 계정이 다르면 DB를 건드리지 않고 409', async (t) => {
  const h = await createTestHarness({ content: makeContent(1) });
  t.after(() => h.dispose());

  // Each account sees its own opaque key in every state response.
  h.setUser('user-a');
  const stateA = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(stateA.accountKey, USER_A_KEY);
  assert.match(stateA.accountKey!, /^[0-9a-f]{32}$/);
  assert(!JSON.stringify(stateA).includes('user-a'));
  const sessionA = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
  assert.equal(sessionA.accountKey, USER_A_KEY);

  h.setUser('user-b');
  const stateB = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.notEqual(stateB.accountKey, USER_A_KEY);
  await h.request('/api/session', { method: 'POST' });

  // Browser switched to user-b, but the dialog was opened while user-a was signed in.
  const callsBefore = h.metrics.calls;
  const batchesBefore = h.metrics.batchCalls;
  const res = await h.request('/api/delete', { method: 'POST', body: USER_A_DELETE_BODY });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { error: string }).error, 'account_changed');
  assert.equal(h.metrics.calls, callsBefore);
  assert.equal(h.metrics.batchCalls, batchesBefore);
  for (const user of ['user-a', 'user-b']) {
    const c = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?')
      .bind(user)
      .first<{ c: number }>();
    assert.equal(c?.c, 1, `${user} sessions must survive`);
  }

  // Missing or malformed account keys are rejected outright.
  for (const body of [
    { confirm: 'DELETE_MY_RECORDS' },
    { confirm: 'DELETE_MY_RECORDS', accountKey: '' },
    { confirm: 'DELETE_MY_RECORDS', accountKey: USER_A_KEY.toUpperCase() },
    { confirm: 'DELETE_MY_RECORDS', accountKey: 42 },
  ]) {
    assert.equal(
      (await h.request('/api/delete', { method: 'POST', body: JSON.stringify(body) })).status,
      400,
    );
  }

  // The current account's own confirmation still works.
  const ok = await h.request('/api/delete', {
    method: 'POST',
    body: JSON.stringify({ confirm: 'DELETE_MY_RECORDS', accountKey: stateB.accountKey }),
  });
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as AppStatePayload).accountKey, stateB.accountKey);
});

async function completeCurrentSession(
  h: Awaited<ReturnType<typeof createTestHarness>>,
  initialSession: NonNullable<AppStatePayload['session']>,
): Promise<AnswerResponsePayload> {
  let session = initialSession;
  let lastPayload: AnswerResponsePayload | null = null;
  while (session.status !== 'completed') {
    const derived = deriveSessionProgress(session.plan, session.answers);
    assert(derived.nextQuestion);
    h.advance(2_000);
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: derived.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(derived.nextQuestion, true),
      }),
    });
    assert.equal(res.status, 200);
    lastPayload = (await res.json()) as AnswerResponsePayload;
    session = lastPayload.session;
  }
  assert(lastPayload);
  return lastPayload;
}

test('0002 마이그레이션: 기존 네 테이블 행을 그대로 보존하고 외래 키·진행 중 1개·일반 인덱스를 유지하며 같은 날 두 행을 허용한다', async (t) => {
  const proxy = await getPlatformProxy<WorkerEnv>({
    configPath: join(ROOT, 'wrangler.dev.jsonc'),
    persist: false,
  });
  t.after(() => proxy.dispose());
  const db = proxy.env.DB;

  await applyMigrationFile(db, '0001_init.sql');

  // Seed existing rows across all 4 tables for 2 users before running 0002.
  await db.batch([
    db
      .prepare(
        `INSERT INTO sessions (
          user_id, session_id, day, status, version, plan_json,
          started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind('user-a', 'sess-a1', '2026-12-01', 'completed', 4, '{"lesson":{"number":1}}', 1000, 1500, 1500, 50, 1400),
    db
      .prepare(
        `INSERT INTO sessions (
          user_id, session_id, day, status, version, plan_json,
          started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind('user-a', 'sess-a2', '2026-12-02', 'active', 1, '{"lesson":{"number":2}}', 2000, 2100, null, null, null),
    db
      .prepare(
        `INSERT INTO sessions (
          user_id, session_id, day, status, version, plan_json,
          started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind('user-b', 'sess-b1', '2026-12-01', 'expired', 2, '{"lesson":{"number":1}}', 3000, 3200, null, null, null),
    db
      .prepare(
        'INSERT INTO answers (user_id, session_id, slot, answer_id, correct, answered_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind('user-a', 'sess-a1', '0:lesson:L01-W01', '11111111-1111-4111-8111-111111111111', 1, 1100),
    db
      .prepare(
        'INSERT INTO answers (user_id, session_id, slot, answer_id, correct, answered_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind('user-a', 'sess-a2', '0:lesson:L02-W01', '22222222-2222-4222-8222-222222222222', 0, 2100),
    db
      .prepare(
        'INSERT INTO answers (user_id, session_id, slot, answer_id, correct, answered_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind('user-b', 'sess-b1', '0:lesson:L01-W01', '33333333-3333-4333-8333-333333333333', 1, 3100),
    db
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind('user-a', 'L01-W01', 1, 0, '2026-12-05', 1),
    db
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind('user-b', 'L01-W01', 4, 1, null, 5),
    db
      .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
      .bind('user-a', 1, 1400),
    db
      .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
      .bind('user-b', 1, 3050),
  ]);

  const readAllTables = async () => ({
    sessions: (
      await db.prepare('SELECT * FROM sessions ORDER BY user_id ASC, session_id ASC').all()
    ).results,
    answers: (
      await db.prepare('SELECT * FROM answers ORDER BY user_id ASC, session_id ASC, slot ASC').all()
    ).results,
    words: (
      await db.prepare('SELECT * FROM word_progress ORDER BY user_id ASC, word_id ASC').all()
    ).results,
    lessons: (
      await db
        .prepare('SELECT * FROM lesson_progress ORDER BY user_id ASC, lesson_number ASC')
        .all()
    ).results,
  });

  const before = await readAllTables();

  // Before 0002: same (user_id, day) is rejected by UNIQUE (user_id, day).
  await assert.rejects(
    () =>
      db
        .prepare(
          `INSERT INTO sessions (
            user_id, session_id, day, status, version, plan_json,
            started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at
          ) VALUES (?, ?, ?, 'completed', 0, '{}', 1600, 1700, 1700, 10, 1700)`,
        )
        .bind('user-a', 'sess-a1-dup-before', '2026-12-01')
        .run(),
  );

  // Apply 0002 migration in a single batch transaction (matching D1 migrations).
  await applyMigrationFile(db, '0002_multiple_sessions_per_day.sql');

  // All 4 tables must preserve exact rows and contents.
  const after = await readAllTables();
  assert.deepEqual(after, before);

  // Zero foreign key violations and no leftover staging tables.
  const fkCheck = await db.prepare('PRAGMA foreign_key_check').all();
  assert.deepEqual(fkCheck.results, []);
  const tables = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('sessions_new', 'answers_backup')")
    .all<{ name: string }>();
  assert.deepEqual(tables.results, []);

  // Required indexes exist.
  const indexes = await db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions' ORDER BY name ASC",
    )
    .all<{ name: string }>();
  const indexNames = indexes.results.map((row) => row.name);
  assert(indexNames.includes('idx_sessions_user_day'));
  assert(indexNames.includes('idx_sessions_one_active_per_user'));

  // Foreign key answers -> sessions is still enforced after rebuild.
  await assert.rejects(
    () =>
      db
        .prepare(
          'INSERT INTO answers (user_id, session_id, slot, answer_id, correct, answered_at) VALUES (?, ?, ?, ?, 1, 5000)',
        )
        .bind('user-a', 'missing-session', '0:lesson:L01-W01', '44444444-4444-4444-8444-444444444444')
        .run(),
  );

  // After 0002: same user and same day can store multiple completed sessions and answers referencing them.
  await db
    .prepare(
      `INSERT INTO sessions (
        user_id, session_id, day, status, version, plan_json,
        started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at
      ) VALUES (?, ?, ?, 'completed', 0, '{"lesson":{"number":2}}', 1600, 1700, 1700, 10, 1700)`,
    )
    .bind('user-a', 'sess-a1-second', '2026-12-01')
    .run();
  await db
    .prepare(
      'INSERT INTO answers (user_id, session_id, slot, answer_id, correct, answered_at) VALUES (?, ?, ?, ?, 1, 1650)',
    )
    .bind('user-a', 'sess-a1-second', '0:lesson:L02-W01', '55555555-5555-4555-8555-555555555555')
    .run();

  const sameDayCount = await db
    .prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ? AND day = ?')
    .bind('user-a', '2026-12-01')
    .first<{ c: number }>();
  assert.equal(sameDayCount?.c, 2);

  // Unique partial index still blocks a 2nd active session for the same user.
  await assert.rejects(
    () =>
      db
        .prepare(
          `INSERT INTO sessions (
            user_id, session_id, day, status, version, plan_json,
            started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at
          ) VALUES (?, ?, ?, 'active', 0, '{}', 2500, 2500, NULL, NULL, NULL)`,
        )
        .bind('user-a', 'sess-a-second-active', '2026-12-02')
        .run(),
  );
});

test('하루 여러 강: 같은 날 두 번째 학습 생성, 상태 응답 기준(진행 중 우선·없으면 마지막 완료), 오늘 마친 강 수, 다음 강 없으면 생성 안 함, 내려받기 포함', async (t) => {
  const h = await createTestHarness({ content: makeContent(2) });
  t.after(() => h.dispose());

  // 1. Complete Lesson 1 on 2026-12-01.
  const start1 = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
  assert(start1.session);
  const s1 = start1.session;
  assert.equal(s1.plan.lesson?.number, 1);
  assert.equal(start1.todayCompletedLessonCount, 0);

  const done1 = await completeCurrentSession(h, s1);
  assert.equal(done1.session.status, 'completed');
  assert.equal(done1.completedState?.todayCompletedLessonCount, 1);
  assert.equal(done1.completedState?.nextLesson?.number, 2);

  const stateAfter1 = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(stateAfter1.session?.sessionId, s1.sessionId);
  assert.equal(stateAfter1.session?.status, 'completed');
  assert.equal(stateAfter1.nextLesson?.number, 2);
  assert.equal(stateAfter1.todayCompletedLessonCount, 1);
  assert.equal(stateAfter1.completedLessonCount, 1);

  // 2. Start Lesson 2 on the EXACT SAME day (2026-12-01).
  h.advance(10_000);
  const start2Res = await h.request('/api/session', { method: 'POST', body: '{}' });
  assert.equal(start2Res.status, 200);
  const start2 = (await start2Res.json()) as AppStatePayload;
  assert(start2.session);
  const s2 = start2.session;
  assert.notEqual(s2.sessionId, s1.sessionId);
  assert.equal(s2.day, '2026-12-01');
  assert.equal(s2.status, 'active');
  assert.equal(s2.plan.lesson?.number, 2);
  // Words learned in Lesson 1 today have next_review_day = tomorrow, so 0 due reviews today.
  assert.equal(s2.plan.steps.filter((step) => step.kind === 'review').length, 0);

  // 3. While s2 is active, GET /api/state returns the active session (not s1) and POST /api/session resumes s2.
  const whileActive = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(whileActive.session?.sessionId, s2.sessionId);
  assert.equal(whileActive.session?.status, 'active');
  assert.equal(whileActive.todayCompletedLessonCount, 1);

  const resume2 = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
  assert.equal(resume2.session?.sessionId, s2.sessionId);
  assert.equal(resume2.session?.status, 'active');

  // 4. Complete Lesson 2 on the SAME day -> GET /api/state returns today's LAST completed session (s2), count = 2.
  const done2 = await completeCurrentSession(h, s2);
  assert.equal(done2.session.status, 'completed');
  assert.equal(done2.completedState?.session?.sessionId, s2.sessionId);
  assert.equal(done2.completedState?.todayCompletedLessonCount, 2);
  assert.equal(done2.completedState?.nextLesson, null);
  assert.deepEqual(done2.nextReview, { day: '2026-12-02', count: 30 });

  const stateAfter2 = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(stateAfter2.session?.sessionId, s2.sessionId);
  assert.equal(stateAfter2.session?.status, 'completed');
  assert.equal(stateAfter2.todayCompletedLessonCount, 2);
  assert.equal(stateAfter2.completedLessonCount, 2);
  assert.equal(stateAfter2.nextLesson, null);

  // 5. With no next lesson left, POST /api/session does NOT create a 3rd session.
  const noNextRes = await h.request('/api/session', { method: 'POST' });
  assert.equal(noNextRes.status, 200);
  const noNextState = (await noNextRes.json()) as AppStatePayload;
  assert.equal(noNextState.session?.sessionId, s2.sessionId);
  assert.equal(noNextState.session?.status, 'completed');

  const sessCount = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?')
    .bind('user-a')
    .first<{ c: number }>();
  assert.equal(sessCount?.c, 2);

  // 6. Export includes BOTH sessions from the same day.
  const exported = (await (await h.request('/api/export')).json()) as ExportRecordsPayload;
  assert.equal(exported.sessions.length, 2);
  assert.deepEqual(
    exported.sessions.map((row) => ({ sessionId: row.sessionId, day: row.day, status: row.status })),
    [
      { sessionId: s1.sessionId, day: '2026-12-01', status: 'completed' },
      { sessionId: s2.sessionId, day: '2026-12-01', status: 'completed' },
    ],
  );
  assert.equal(exported.lessons.length, 2);
  assert.equal(exported.words.length, 30);
});

test('하루 여러 강 동시성: 첫 학습 동시 시작·동시 다음 강 시작(1개만 생성·막힌 쪽 409)·마친 강 재시작 방지·삭제와 겹침', async (t) => {
  // (1) First session of the day: two concurrent starts (deterministic race) -> only 1 session created, blocked side gets 409 with latest state.
  {
    const h = await createTestHarness({ content: makeContent(2) });
    t.after(() => h.dispose());

    let winnerRes!: Response;
    const blockedDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        winnerRes = await h.request('/api/session', { method: 'POST' });
      }
    });

    const blockedRes = await h.request('/api/session', { method: 'POST', customDb: blockedDb });
    assert.equal(winnerRes.status, 200);
    assert.equal(blockedRes.status, 409);

    const winnerState = (await winnerRes.json()) as AppStatePayload;
    const blockedBody = (await blockedRes.json()) as ConflictResponsePayload;
    assert(winnerState.session);
    assert.equal(blockedBody.state.session?.sessionId, winnerState.session.sessionId);
    assert.equal(blockedBody.state.session?.status, 'active');

    const count = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?')
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(count?.c, 1);
  }

  // (2) Two devices concurrently click "다음 강 시작" -> only 1 new session created, blocked side gets 409 with that active session.
  {
    const h = await createTestHarness({ content: makeContent(3) });
    t.after(() => h.dispose());

    const s1 = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
    await completeCurrentSession(h, s1);

    let winnerRes!: Response;
    const blockedDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        winnerRes = await h.request('/api/session', { method: 'POST' });
      }
    });

    const blockedRes = await h.request('/api/session', { method: 'POST', customDb: blockedDb });
    assert.equal(winnerRes.status, 200);
    assert.equal(blockedRes.status, 409);

    const winnerState = (await winnerRes.json()) as AppStatePayload;
    const blockedBody = (await blockedRes.json()) as ConflictResponsePayload;
    assert(winnerState.session);
    assert.notEqual(winnerState.session.sessionId, s1.sessionId);
    assert.equal(winnerState.session.plan.lesson?.number, 2);
    assert.equal(blockedBody.state.session?.sessionId, winnerState.session.sessionId);
    assert.equal(blockedBody.state.session?.status, 'active');

    const count = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?')
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(count?.c, 2);

    // A later POST /api/session while Lesson 2 is active resumes it without creating a 3rd session.
    const resumeRes = await h.request('/api/session', { method: 'POST' });
    assert.equal(resumeRes.status, 200);
    const resumeState = (await resumeRes.json()) as AppStatePayload;
    assert.equal(resumeState.session?.sessionId, winnerState.session.sessionId);
    const countAfterResume = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?')
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(countAfterResume?.c, 2);
  }

  // (3) Already-finished lesson is never recreated:
  //     (a) in-flight start raced with completing Lesson 2 -> 409 with completed Lesson 2 (no duplicate Lesson 2)
  //     (b) late start arriving right after Lesson 2 finished -> creates Lesson 3 based on latest lesson_progress
  {
    const h = await createTestHarness({ content: makeContent(3) });
    t.after(() => h.dispose());

    const s1 = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
    await completeCurrentSession(h, s1);

    let s2Id = '';
    const staleNextStartDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        const s2 = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
        assert.equal(s2.plan.lesson?.number, 2);
        s2Id = s2.sessionId;
        await completeCurrentSession(h, s2);
      }
    });

    const staleRes = await h.request('/api/session', { method: 'POST', customDb: staleNextStartDb });
    assert.equal(staleRes.status, 409);
    const staleBody = (await staleRes.json()) as ConflictResponsePayload;
    assert.equal(staleBody.state.session?.sessionId, s2Id);
    assert.equal(staleBody.state.session?.status, 'completed');
    assert.equal(staleBody.state.nextLesson?.number, 3);

    const countBefore3 = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?')
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(countBefore3?.c, 2);

    // Late POST /api/session after Lesson 2 completed creates Lesson 3 (never Lesson 2 again).
    const start3Res = await h.request('/api/session', { method: 'POST' });
    assert.equal(start3Res.status, 200);
    const start3 = (await start3Res.json()) as AppStatePayload;
    assert.equal(start3.session?.plan.lesson?.number, 3);
    assert.equal(start3.session?.status, 'active');
  }

  // (4) Overlapping "다음 강 시작" and POST /api/delete -> no deleted records are ever resurrected.
  {
    const h = await createTestHarness({ content: makeContent(2) });
    t.after(() => h.dispose());

    const s1 = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
    await completeCurrentSession(h, s1);

    const deleteBeforeNextStartWrite = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        const del = await h.request('/api/delete', {
          method: 'POST',
          body: USER_A_DELETE_BODY,
        });
        assert.equal(del.status, 200);
      }
    });

    const startRes = await h.request('/api/session', {
      method: 'POST',
      customDb: deleteBeforeNextStartWrite,
    });
    assert.equal(startRes.status, 409);
    const conflictBody = (await startRes.json()) as ConflictResponsePayload;
    assert.equal(conflictBody.state.session, null);
    assert.equal(conflictBody.state.completedLessonCount, 0);

    for (const table of ['answers', 'sessions', 'word_progress', 'lesson_progress']) {
      const c = await h.rawDb
        .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE user_id = ?`)
        .bind('user-a')
        .first<{ c: number }>();
      assert.equal(c?.c, 0, `Expected ${table} to remain empty after overlapping delete`);
    }
  }
});

test('작은 문제 1: 빈 기록에서 동시 시작 두 건과 삭제가 겹쳐도 500 대신 409와 최신 빈 상태를 반환하고 삭제 기록을 부활시키지 않는다', async (t) => {
  const h = await createTestHarness({ content: makeContent(2) });
  t.after(() => h.dispose());

  let batchCountSeen = 0;
  let bSessionId = '';
  const racedDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
    batchCountSeen = batchIndex;
    if (batchIndex === 2) {
      // After A read empty DB (batch 1) and before A writes (batch 2), B creates the first session.
      const resB = await h.request('/api/session', { method: 'POST' });
      assert.equal(resB.status, 200);
      const stateB = (await resB.json()) as AppStatePayload;
      assert(stateB.session);
      bSessionId = stateB.session.sessionId;
    } else if (batchIndex === 3) {
      // After A's conditional write inserted 0 rows and before A re-reads (batch 3), delete wipes all records.
      const delRes = await h.request('/api/delete', {
        method: 'POST',
        body: USER_A_DELETE_BODY,
      });
      assert.equal(delRes.status, 200);
    }
  });

  const resA = await h.request('/api/session', { method: 'POST', customDb: racedDb });
  assert.equal(batchCountSeen, 3);
  assert.notEqual(bSessionId, '');
  assert.equal(resA.status, 409);

  const conflictBody = (await resA.json()) as ConflictResponsePayload;
  assert.equal(conflictBody.error, 'conflict');
  assert.equal(conflictBody.state.session, null);
  assert.equal(conflictBody.state.completedLessonCount, 0);
  assert.equal(conflictBody.state.todayCompletedLessonCount, 0);

  for (const table of ['answers', 'sessions', 'word_progress', 'lesson_progress']) {
    const c = await h.rawDb
      .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE user_id = ?`)
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(c?.c, 0, `Expected ${table} to remain empty after delete`);
  }

  // Subsequent fresh start succeeds cleanly with 1 active Lesson 1 session.
  const freshRes = await h.request('/api/session', { method: 'POST' });
  assert.equal(freshRes.status, 200);
  const freshState = (await freshRes.json()) as AppStatePayload;
  assert.equal(freshState.session?.plan.lesson?.number, 1);
  assert.equal(freshState.session?.status, 'active');
  const sessionCount = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?')
    .bind('user-a')
    .first<{ c: number }>();
  assert.equal(sessionCount?.c, 1);
});

test('작은 문제 2: 같은 날 2강에서 오답을 내고 첫 답을 모두 저장해 마무리 중일 때도 todayCompletedLessonCount가 2다', async (t) => {
  const h = await createTestHarness({ content: makeContent(2) });
  t.after(() => h.dispose());

  // 1. Finish Lesson 1 completely on 2026-12-01.
  const s1 = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
  await completeCurrentSession(h, s1);

  // 2. Start Lesson 2 on the same day, answer the first question wrong, and finish all remaining round-0 questions.
  h.advance(5_000);
  const start2 = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
  assert(start2.session);
  let s2 = start2.session;
  assert.equal(s2.plan.lesson?.number, 2);

  const firstQuestion = s2.plan.steps.find(isQuestion);
  assert(firstQuestion);
  const wrongKey = firstQuestion.baseKey;

  while (true) {
    const derived = deriveSessionProgress(s2.plan, s2.answers);
    if (derived.initialCompleted) break;
    assert(derived.nextQuestion);
    h.advance(2_000);
    const makeCorrect = derived.nextQuestion.baseKey !== wrongKey;
    const ansRes = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: s2.sessionId,
        slot: derived.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(derived.nextQuestion, makeCorrect),
      }),
    });
    assert.equal(ansRes.status, 200);
    s2 = ((await ansRes.json()) as AnswerResponsePayload).session;
  }

  // Lesson 2 is now completed (lesson_completed_at set) while session is still active in 마무리 (round 1).
  assert.equal(s2.status, 'active');
  assert(s2.lessonCompletedAt !== null);
  assert.equal(deriveSessionProgress(s2.plan, s2.answers).round, 1);

  const duringRetryState = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(duringRetryState.completedLessonCount, 2);
  assert.equal(duringRetryState.todayCompletedLessonCount, 2);
  assert.equal(duringRetryState.session?.sessionId, s2.sessionId);
  assert.equal(duringRetryState.session?.status, 'active');

  const resumedDuringRetry = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
  assert.equal(resumedDuringRetry.todayCompletedLessonCount, 2);

  // Finishing 마무리 keeps todayCompletedLessonCount at 2 (no double count).
  const done2 = await completeCurrentSession(h, s2);
  assert.equal(done2.session.status, 'completed');
  assert.equal(done2.completedState?.completedLessonCount, 2);
  assert.equal(done2.completedState?.todayCompletedLessonCount, 2);
});

test('작은 문제 3: 복습 81개 중 80개를 마친 뒤 다음 강이 있으면 nextReview가 오늘 남은 1개를 안내하고, 다음 강이 없으면 내일로 안내한다', async (t) => {
  // (a) 7-lesson content with Lessons 1..6 completed and 81 due reviews on 2026-12-01 -> Lesson 7 remains.
  {
    const content = makeContent(7);
    const h = await createTestHarness({ content });
    t.after(() => h.dispose());

    for (let n = 1; n <= 6; n++) {
      await h.rawDb
        .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
        .bind('user-a', n, 1000)
        .run();
    }
    const dueWords = content.lessons.slice(0, 6).flatMap((l) => l.words).slice(0, 81);
    assert.equal(dueWords.length, 81);
    for (const w of dueWords) {
      await h.rawDb
        .prepare(
          'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)',
        )
        .bind('user-a', w.id, '2026-12-01')
        .run();
    }

    const start1 = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    assert(start1.session);
    assert.equal(start1.session.plan.lesson, null);
    assert.equal(start1.session.plan.steps.filter((s) => s.kind === 'review').length, 80);

    const done1 = await completeCurrentSession(h, start1.session);
    assert.equal(done1.session.status, 'completed');
    assert.equal(done1.completedState?.dueReviewCount, 1);
    assert.equal(done1.completedState?.nextLesson?.number, 7);
    assert.deepEqual(done1.nextReview, { day: '2026-12-01', count: 1 });
    assert.deepEqual(done1.completedState?.nextReview, { day: '2026-12-01', count: 1 });

    const stateAfter80 = (await (await h.request('/api/state')).json()) as AppStatePayload;
    assert.equal(stateAfter80.dueReviewCount, 1);
    assert.equal(stateAfter80.nextLesson?.number, 7);
    assert.deepEqual(stateAfter80.nextReview, { day: '2026-12-01', count: 1 });

    // Starting the next lesson on the same day immediately includes that remaining 1 review + Lesson 7.
    const start2 = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    assert(start2.session);
    assert.equal(start2.session.day, '2026-12-01');
    assert.equal(start2.session.plan.lesson?.number, 7);
    assert.equal(start2.session.plan.steps.filter((s) => s.kind === 'review').length, 1);

    const done2 = await completeCurrentSession(h, start2.session);
    assert.deepEqual(done2.nextReview, { day: '2026-12-02', count: 15 });
  }

  // (b) 6-lesson content with ALL 6 lessons completed and 81 due reviews -> no next lesson today, so remaining 1 defers to tomorrow.
  {
    const content = makeContent(6);
    const h = await createTestHarness({ content });
    t.after(() => h.dispose());

    for (let n = 1; n <= 6; n++) {
      await h.rawDb
        .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
        .bind('user-a', n, 1000)
        .run();
    }
    const dueWords = content.lessons.flatMap((l) => l.words).slice(0, 81);
    assert.equal(dueWords.length, 81);
    for (const w of dueWords) {
      await h.rawDb
        .prepare(
          'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)',
        )
        .bind('user-a', w.id, '2026-12-01')
        .run();
    }

    const start1 = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    assert(start1.session);
    const done1 = await completeCurrentSession(h, start1.session);
    assert.equal(done1.completedState?.dueReviewCount, 1);
    assert.equal(done1.completedState?.nextLesson, null);
    assert.deepEqual(done1.nextReview, { day: '2026-12-02', count: 1 });
    assert.deepEqual(done1.completedState?.nextReview, { day: '2026-12-02', count: 1 });

    const stateAfter80 = (await (await h.request('/api/state')).json()) as AppStatePayload;
    assert.deepEqual(stateAfter80.nextReview, { day: '2026-12-02', count: 1 });

    const noNext = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    assert.equal(noNext.session?.sessionId, start1.session.sessionId);
    assert.equal(noNext.session?.status, 'completed');
  }
});

test('Phase 1a: 0003 마이그레이션은 기존 데이터를 보존하고 기존 사용자 user_sync를 revision 0으로 초기화하며 새 6개 테이블 제약을 유지한다', async (t) => {
  const proxy = await getPlatformProxy<WorkerEnv>({
    configPath: join(ROOT, 'wrangler.dev.jsonc'),
    persist: false,
  });
  t.after(() => proxy.dispose());
  const db = proxy.env.DB;

  await applyMigrationFile(db, '0001_init.sql');
  await applyMigrationFile(db, '0002_multiple_sessions_per_day.sql');

  // Seed existing users across sessions, lesson_progress, and word_progress (including users present in only one table).
  await db.batch([
    db
      .prepare(
        `INSERT INTO sessions (
          user_id, session_id, day, status, version, plan_json,
          started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind('user-a', 'sess-a1', '2026-12-01', 'completed', 3, '{"lesson":{"number":1}}', 1000, 1500, 1500, 50, 1400),
    db
      .prepare(
        'INSERT INTO answers (user_id, session_id, slot, answer_id, correct, answered_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind('user-a', 'sess-a1', '0:lesson:L01-W01', '11111111-1111-4111-8111-111111111111', 1, 1100),
    db
      .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
      .bind('user-a', 1, 1400),
    db
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind('user-a', 'L01-W01', 1, 0, '2026-12-05', 1),
    db
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind('user-word-only', 'L01-W02', 4, 1, null, 5),
    db
      .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
      .bind('user-lesson-only', 2, 2000),
  ]);

  const readExistingTables = async () => ({
    sessions: (
      await db.prepare('SELECT * FROM sessions ORDER BY user_id ASC, session_id ASC').all()
    ).results,
    answers: (
      await db.prepare('SELECT * FROM answers ORDER BY user_id ASC, session_id ASC, slot ASC').all()
    ).results,
    words: (
      await db.prepare('SELECT * FROM word_progress ORDER BY user_id ASC, word_id ASC').all()
    ).results,
    lessons: (
      await db
        .prepare('SELECT * FROM lesson_progress ORDER BY user_id ASC, lesson_number ASC')
        .all()
    ).results,
  });

  const before = await readExistingTables();

  await applyMigrationFile(db, '0003_expand_curriculum.sql');

  // 1. Existing 4 tables are untouched.
  const after = await readExistingTables();
  assert.deepEqual(after, before);

  // 2. Foreign key integrity holds.
  const fkCheck = await db.prepare('PRAGMA foreign_key_check').all();
  assert.deepEqual(fkCheck.results, []);

  // 3. Existing users from sessions, lesson_progress, and word_progress are initialized in user_sync at revision 0.
  const syncRows = await db
    .prepare('SELECT user_id, revision FROM user_sync ORDER BY user_id ASC')
    .all<{ user_id: string; revision: number }>();
  assert.deepEqual(syncRows.results, [
    { user_id: 'user-a', revision: 0 },
    { user_id: 'user-lesson-only', revision: 0 },
    { user_id: 'user-word-only', revision: 0 },
  ]);

  // 4. All 6 new tables and 3 new indexes exist.
  const newTables = await db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table'
         AND name IN ('user_settings', 'user_sync', 'unit_progress', 'item_progress', 'mock_exams', 'mock_exam_answers')
       ORDER BY name ASC`,
    )
    .all<{ name: string }>();
  assert.deepEqual(
    newTables.results.map((r) => r.name),
    ['item_progress', 'mock_exam_answers', 'mock_exams', 'unit_progress', 'user_settings', 'user_sync'],
  );

  const newIndexes = await db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'index'
         AND name IN ('idx_unit_progress_user_stage', 'idx_item_progress_due', 'idx_mock_exams_one_active')
       ORDER BY name ASC`,
    )
    .all<{ name: string }>();
  assert.deepEqual(
    newIndexes.results.map((r) => r.name),
    ['idx_item_progress_due', 'idx_mock_exams_one_active', 'idx_unit_progress_user_stage'],
  );

  // 5. Key constraints on the new tables are enforced (including NOT NULL on user_settings/user_sync user_id).
  await assert.rejects(() =>
    db
      .prepare(
        'INSERT INTO user_settings (user_id, daily_minutes, current_stage, updated_at) VALUES (NULL, 60, 1, 100)',
      )
      .run(),
  );
  await assert.rejects(() =>
    db
      .prepare('INSERT INTO user_sync (user_id, revision) VALUES (NULL, 0)')
      .run(),
  );
  await assert.rejects(() =>
    db
      .prepare('INSERT INTO user_settings (user_id, daily_minutes, current_stage, updated_at) VALUES (?, 90, 1, 100)')
      .bind('user-a')
      .run(),
  );
  await assert.rejects(() =>
    db
      .prepare(
        `INSERT INTO item_progress (
          user_id, item_id, skill, tag, attempts, correct_count, review_stage, mastered, next_review_day, last_answered_at
        ) VALUES (?, ?, 'grammar', 'tense', 1, 0, 0, 0, NULL, 100)`,
      )
      .bind('user-a', 'G01-Q01')
      .run(),
  );
  await assert.rejects(() =>
    db
      .prepare(
        'INSERT INTO mock_exam_answers (user_id, attempt_id, question_id, choice_index, flagged, correct, updated_at) VALUES (?, ?, ?, 1, 0, NULL, 100)',
      )
      .bind('user-a', 'missing-attempt', 'M01-Q001')
      .run(),
  );
  await db
    .prepare(
      `INSERT INTO mock_exams (
        user_id, attempt_id, exam_id, mode, status, started_at, deadline_at
      ) VALUES (?, ?, 'M01', 'timed', 'active', 1000, 8200)`,
    )
    .bind('user-a', 'att-1')
    .run();
  await assert.rejects(() =>
    db
      .prepare(
        `INSERT INTO mock_exams (
          user_id, attempt_id, exam_id, mode, status, started_at, deadline_at
        ) VALUES (?, ?, 'M02', 'timed', 'active', 1500, 8700)`,
      )
      .bind('user-a', 'att-2')
      .run(),
  );

  // 6. Strict typeof(...) = 'integer' constraints reject text/real values across all 6 new tables (while nullable integer columns still accept NULL).
  await assert.rejects(() =>
    db
      .prepare("INSERT INTO user_settings (user_id, daily_minutes, current_stage, updated_at) VALUES (?, 60, 1, 'bad')")
      .bind('user-int-check')
      .run(),
  );
  await assert.rejects(() =>
    db
      .prepare("INSERT INTO user_settings (user_id, daily_minutes, current_stage, updated_at) VALUES (?, 'bad', 1, 100)")
      .bind('user-int-check')
      .run(),
  );
  await assert.rejects(() =>
    db
      .prepare('INSERT INTO user_settings (user_id, daily_minutes, current_stage, updated_at) VALUES (?, 60, 1.5, 100)')
      .bind('user-int-check')
      .run(),
  );
  await assert.rejects(() =>
    db
      .prepare("INSERT INTO user_sync (user_id, revision) VALUES (?, 'bad')")
      .bind('user-int-check')
      .run(),
  );
  await assert.rejects(() =>
    db
      .prepare("INSERT INTO unit_progress (user_id, unit_type, unit_id, stage, completed_at) VALUES (?, 'grammar', 'G01', 2, 'bad')")
      .bind('user-int-check')
      .run(),
  );
  await assert.rejects(() =>
    db
      .prepare(
        `INSERT INTO item_progress (
          user_id, item_id, skill, tag, attempts, correct_count, review_stage, mastered, next_review_day, last_answered_at
        ) VALUES (?, 'G01-Q01', 'grammar', 'tense', 1, 0, 0, 0, '2026-12-05', 'bad')`,
      )
      .bind('user-int-check')
      .run(),
  );
  await assert.rejects(() =>
    db
      .prepare(
        `INSERT INTO mock_exams (
          user_id, attempt_id, exam_id, mode, status, started_at, deadline_at, submitted_at
        ) VALUES (?, 'att-bad-sub', 'M01', 'timed', 'submitted', 1000, 8200, 'bad')`,
      )
      .bind('user-int-check')
      .run(),
  );
  await assert.rejects(() =>
    db
      .prepare(
        `INSERT INTO mock_exam_answers (
          user_id, attempt_id, question_id, choice_index, flagged, correct, updated_at
        ) VALUES (?, 'att-1', 'M01-Q001', 'bad', 0, NULL, 100)`,
      )
      .bind('user-a')
      .run(),
  );
  // Nullable integer columns in mock_exam_answers still accept NULL.
  await db
    .prepare(
      `INSERT INTO mock_exam_answers (
        user_id, attempt_id, question_id, choice_index, flagged, correct, updated_at
      ) VALUES (?, 'att-1', 'M01-Q001', NULL, 0, NULL, 100)`,
    )
    .bind('user-a')
    .run();
});

test('Phase 1a: user_sync.revision 낙관적 잠금은 같은 revision 동시 쓰기(세션 시작·답 제출)에서 한쪽을 409로 차단하고 신규 사용자는 자동 생성한다', async (t) => {
  // (1) Brand new user without user_sync row: first write creates user_sync(revision=1), answers increment revision monotonically.
  {
    const h = await createTestHarness({ content: makeContent(2) });
    t.after(() => h.dispose());

    const beforeSync = await h.rawDb
      .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
      .bind('user-a')
      .first<{ revision: number }>();
    assert.equal(beforeSync, null);

    const startRes = await h.request('/api/session', { method: 'POST' });
    assert.equal(startRes.status, 200);
    const session = ((await startRes.json()) as AppStatePayload).session!;

    const afterStart = await h.rawDb
      .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
      .bind('user-a')
      .first<{ revision: number }>();
    assert.equal(afterStart?.revision, 1);

    const q0 = session.plan.steps.find(isQuestion)!;
    const ansRes = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: q0.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q0, true),
      }),
    });
    assert.equal(ansRes.status, 200);

    const afterAns = await h.rawDb
      .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
      .bind('user-a')
      .first<{ revision: number }>();
    assert.equal(afterAns?.revision, 2);
  }

  // (2) Two writes sharing the same revision on POST /api/session -> first succeeds (revision 0 -> 1), second fails with 409.
  {
    const h = await createTestHarness({ content: makeContent(2) });
    t.after(() => h.dispose());

    await h.rawDb
      .prepare('INSERT INTO user_sync (user_id, revision) VALUES (?, 0)')
      .bind('user-a')
      .run();

    let winnerRes!: Response;
    const racingStartDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        winnerRes = await h.request('/api/session', { method: 'POST' });
      }
    });

    const loserRes = await h.request('/api/session', {
      method: 'POST',
      customDb: racingStartDb,
    });
    assert.equal(winnerRes.status, 200);
    assert.equal(loserRes.status, 409);

    const winnerState = (await winnerRes.json()) as AppStatePayload;
    const loserBody = (await loserRes.json()) as ConflictResponsePayload;
    assert.equal(loserBody.error, 'conflict');
    assert.equal(loserBody.state.session?.sessionId, winnerState.session?.sessionId);

    const revAfter = await h.rawDb
      .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
      .bind('user-a')
      .first<{ revision: number }>();
    assert.equal(revAfter?.revision, 1);
    const sessCount = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?')
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(sessCount?.c, 1);
  }

  // (3) Same revision conflict on POST /api/answer (user_sync.revision bumped between read and write without changing sessions.version) -> 409 and full rollback.
  {
    const h = await createTestHarness({ content: makeContent(1) });
    t.after(() => h.dispose());

    const session = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
    const q0 = session.plan.steps.find(isQuestion)!;
    const answerId = crypto.randomUUID();

    const bumpedRevDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        await h.rawDb
          .prepare('UPDATE user_sync SET revision = revision + 1 WHERE user_id = ?')
          .bind('user-a')
          .run();
      }
    });

    const res = await h.request('/api/answer', {
      method: 'POST',
      customDb: bumpedRevDb,
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: q0.slot,
        answerId,
        response: responseForQuestion(q0, true),
      }),
    });
    assert.equal(res.status, 409);
    const conflict = (await res.json()) as ConflictResponsePayload;
    assert.equal(conflict.error, 'conflict');
    assert.equal(conflict.state.session?.sessionId, session.sessionId);
    assert.equal(conflict.state.session?.answers.length, 0);

    // Entire write batch was rolled back: 0 answers, session version still 0, revision stayed at 2 (from the concurrent bump).
    const ansCount = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM answers WHERE user_id = ? AND answer_id = ?')
      .bind('user-a', answerId)
      .first<{ c: number }>();
    assert.equal(ansCount?.c, 0);
    const sessVer = await h.rawDb
      .prepare('SELECT version FROM sessions WHERE user_id = ? AND session_id = ?')
      .bind('user-a', session.sessionId)
      .first<{ version: number }>();
    assert.equal(sessVer?.version, 0);
    const rev = await h.rawDb
      .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
      .bind('user-a')
      .first<{ revision: number }>();
    assert.equal(rev?.revision, 2);
  }
});

test('Phase 1a: 4,000행 word_progress에서도 상태 조회·세션 시작·답변 제출이 정상 동작하고 전체 행을 매번 읽지 않는다', async (t) => {
  const content = makeContent(3);
  const h = await createTestHarness({ content });
  t.after(() => h.dispose());

  // Seed user-a with 4,000 word_progress rows:
  // - 20 due today (2026-12-01, valid content words from Lessons 1 & 2)
  // - 2,480 future (20 on 2026-12-03, rest spread across 2026-12-04..2027-01-02)
  // - 1,500 mastered (mastered = 1, next_review_day = NULL)
  await h.rawDb.batch([
    h.rawDb
      .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, 1, 1000)')
      .bind('user-a'),
    h.rawDb
      .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, 2, 2000)')
      .bind('user-a'),
    h.rawDb
      .prepare('INSERT INTO user_sync (user_id, revision) VALUES (?, 0)')
      .bind('user-a'),
  ]);

  const dueIds = [
    ...content.lessons[0].words.map((w) => w.id),
    ...content.lessons[1].words.slice(0, 5).map((w) => w.id),
  ];
  assert.equal(dueIds.length, 20);

  const futureDays = Array.from({ length: 30 }, (_, idx) => {
    const d = new Date(Date.UTC(2026, 11, 3 + idx));
    return d.toISOString().slice(0, 10);
  });

  type SeedRow = [string, number, number, string | null, number];
  const seedRows: SeedRow[] = [];
  for (const id of dueIds) {
    seedRows.push([id, 1, 0, '2026-12-01', 1]);
  }
  for (let i = 0; i < 2480; i++) {
    const wordId =
      i < 10
        ? content.lessons[1].words[5 + i].id
        : `V${String(Math.floor(i / 20) + 1).padStart(3, '0')}-W${String((i % 20) + 1).padStart(2, '0')}`;
    const day = i < 20 ? futureDays[0] : futureDays[1 + ((i - 20) % (futureDays.length - 1))];
    seedRows.push([wordId, 2, 0, day, 2]);
  }
  for (let i = 0; i < 1500; i++) {
    seedRows.push([`M${String(i + 1).padStart(4, '0')}`, 4, 1, null, 5]);
  }
  assert.equal(seedRows.length, 4000);

  for (let offset = 0; offset < seedRows.length; offset += 500) {
    const chunk = seedRows.slice(offset, offset + 500);
    await h.rawDb.batch(
      chunk.map(([wordId, stage, mastered, nextReviewDay, reviewCount]) =>
        h.rawDb
          .prepare(
            'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .bind('user-a', wordId, stage, mastered, nextReviewDay, reviewCount),
      ),
    );
  }

  const totalRows = await h.rawDb
    .prepare('SELECT COUNT(*) AS c FROM word_progress WHERE user_id = ?')
    .bind('user-a')
    .first<{ c: number }>();
  assert.equal(totalRows?.c, 4000);

  // 1. GET /api/state on 4,000 rows: accurate counts and far fewer rows read than full 4,000-row scan.
  h.metrics.rowsRead = 0;
  h.metrics.rowsWritten = 0;
  const stateRes = await h.request('/api/state');
  assert.equal(stateRes.status, 200);
  const state = (await stateRes.json()) as AppStatePayload;
  assert.equal(state.dueReviewCount, 20);
  assert.equal(state.totalDueReviewCount, 20);
  assert.equal(state.masteredWordCount, 1500);
  assert.equal(state.completedLessonCount, 2);
  assert.equal(state.nextLesson?.number, 3);
  assert.deepEqual(state.nextReview, { day: '2026-12-01', count: 20 });
  assert.equal(h.metrics.rowsWritten, 0);
  assert(
    h.metrics.rowsRead < 2500,
    `Expected GET /api/state to avoid scanning all 4,000 word_progress rows, got rowsRead=${h.metrics.rowsRead}`,
  );

  // 2. POST /api/session on 4,000 rows: creates session with 20 reviews + Lesson 3 and bumps revision to 1.
  h.metrics.rowsRead = 0;
  const startRes = await h.request('/api/session', { method: 'POST' });
  assert.equal(startRes.status, 200);
  const started = (await startRes.json()) as AppStatePayload;
  assert(started.session);
  assert.equal(started.session.plan.steps.filter((s) => s.kind === 'review').length, 20);
  assert.equal(started.session.plan.lesson?.number, 3);
  assert(
    h.metrics.rowsRead < 2500,
    `Expected POST /api/session to avoid scanning all 4,000 word_progress rows, got rowsRead=${h.metrics.rowsRead}`,
  );

  const revAfterStart = await h.rawDb
    .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
    .bind('user-a')
    .first<{ revision: number }>();
  assert.equal(revAfterStart?.revision, 1);

  // 3. Answering the first review question succeeds and bumps revision to 2.
  const firstQ = started.session.plan.steps.find(isQuestion)!;
  const ansRes = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: started.session.sessionId,
      slot: firstQ.slot,
      answerId: crypto.randomUUID(),
      response: responseForQuestion(firstQ, true),
    }),
  });
  assert.equal(ansRes.status, 200);
  const revAfterAnswer = await h.rawDb
    .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
    .bind('user-a')
    .first<{ revision: number }>();
  assert.equal(revAfterAnswer?.revision, 2);

  // 4. Future-only users with 4,000 rows:
  // (a) Non-content future rows are ignored for nextReview (returns null), while masteredWordCount still counts all mastered rows.
  h.setUser('user-b');
  const futureSeed: SeedRow[] = [];
  for (let i = 0; i < 3900; i++) {
    const day = i < 12 ? '2026-12-03' : futureDays[1 + ((i - 12) % (futureDays.length - 1))];
    futureSeed.push([`F${String(i + 1).padStart(4, '0')}`, 1, 0, day, 1]);
  }
  for (let i = 0; i < 100; i++) {
    futureSeed.push([`FM${String(i + 1).padStart(3, '0')}`, 4, 1, null, 5]);
  }
  for (let offset = 0; offset < futureSeed.length; offset += 500) {
    const chunk = futureSeed.slice(offset, offset + 500);
    await h.rawDb.batch(
      chunk.map(([wordId, stage, mastered, nextReviewDay, reviewCount]) =>
        h.rawDb
          .prepare(
            'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .bind('user-b', wordId, stage, mastered, nextReviewDay, reviewCount),
      ),
    );
  }
  const nonContentFutureState = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(nonContentFutureState.dueReviewCount, 0);
  assert.equal(nonContentFutureState.masteredWordCount, 100);
  assert.equal(nonContentFutureState.nextReview, null);

  // (b) 4,000 rows with earlier non-content words (2026-12-02) + 12 valid content words & 3 non-content words on 2026-12-03 + 3,880 later rows:
  // nextReview skips non-content words and returns { day: '2026-12-03', count: 12 } without full scan.
  h.setUser('user-c');
  const mixedFutureSeed: SeedRow[] = [];
  for (let i = 0; i < 5; i++) {
    mixedFutureSeed.push([`ORPHAN-EARLY-${i + 1}`, 1, 0, '2026-12-02', 1]);
  }
  for (const w of content.lessons[0].words.slice(0, 12)) {
    mixedFutureSeed.push([w.id, 1, 0, '2026-12-03', 1]);
  }
  for (let i = 0; i < 3; i++) {
    mixedFutureSeed.push([`ORPHAN-SAME-${i + 1}`, 1, 0, '2026-12-03', 1]);
  }
  for (let i = 0; i < 3880; i++) {
    const day = futureDays[1 + (i % (futureDays.length - 1))];
    mixedFutureSeed.push([`FC${String(i + 1).padStart(4, '0')}`, 1, 0, day, 1]);
  }
  for (let i = 0; i < 100; i++) {
    mixedFutureSeed.push([`FMC${String(i + 1).padStart(3, '0')}`, 4, 1, null, 5]);
  }
  assert.equal(mixedFutureSeed.length, 4000);
  for (let offset = 0; offset < mixedFutureSeed.length; offset += 500) {
    const chunk = mixedFutureSeed.slice(offset, offset + 500);
    await h.rawDb.batch(
      chunk.map(([wordId, stage, mastered, nextReviewDay, reviewCount]) =>
        h.rawDb
          .prepare(
            'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .bind('user-c', wordId, stage, mastered, nextReviewDay, reviewCount),
      ),
    );
  }
  h.metrics.rowsRead = 0;
  const futureState = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(futureState.dueReviewCount, 0);
  assert.equal(futureState.masteredWordCount, 100);
  assert.deepEqual(futureState.nextReview, { day: '2026-12-03', count: 12 });
  assert(
    h.metrics.rowsRead < 500,
    `Expected future-only 4,000-row state to read < 500 rows, got rowsRead=${h.metrics.rowsRead}`,
  );
});

test('Phase 1a: export v2에 새 테이블이 포함되고 클라이언트 파일 저장까지 이어지며, 전체 삭제 후 9개 데이터 테이블은 비고 user_sync는 revision+1로 남는다', async (t) => {
  const h = await createTestHarness({ content: makeContent(1) });
  t.after(() => h.dispose());

  const USER_DATA_TABLES = [
    'mock_exam_answers',
    'mock_exams',
    'answers',
    'sessions',
    'item_progress',
    'unit_progress',
    'word_progress',
    'lesson_progress',
    'user_settings',
  ] as const;

  async function seedAllTables(userId: string, suffix: string) {
    h.setUser(userId);
    const s = ((await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload).session!;
    const q = s.plan.steps.find(isQuestion)!;
    assert.equal(
      (await h.request('/api/answer', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: s.sessionId,
          slot: q.slot,
          answerId: crypto.randomUUID(),
          response: responseForQuestion(q, true),
        }),
      })).status,
      200,
    );
    await h.rawDb.batch([
      h.rawDb
        .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, 1, 1000)')
        .bind(userId),
      h.rawDb
        .prepare(
          'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 1, 0, ?, 1)',
        )
        .bind(userId, 'L01-W01', '2026-12-04'),
      h.rawDb
        .prepare(
          'INSERT INTO user_settings (user_id, daily_minutes, current_stage, updated_at) VALUES (?, 120, 2, 1700000)',
        )
        .bind(userId),
      h.rawDb
        .prepare(
          'INSERT INTO unit_progress (user_id, unit_type, unit_id, stage, completed_at) VALUES (?, ?, ?, 2, 1700100)',
        )
        .bind(userId, 'grammar', `G01-${suffix}`),
      h.rawDb
        .prepare(
          `INSERT INTO item_progress (
            user_id, item_id, skill, tag, attempts, correct_count, review_stage, mastered, next_review_day, last_answered_at
          ) VALUES (?, ?, 'grammar', 'noun-position', 2, 1, 1, 0, '2026-12-10', 1700200)`,
        )
        .bind(userId, `G01-Q01-${suffix}`),
      h.rawDb
        .prepare(
          `INSERT INTO mock_exams (
            user_id, attempt_id, exam_id, mode, status, started_at, deadline_at, submitted_at, lc_correct, rc_correct, est_lc_score, est_rc_score, est_total_score
          ) VALUES (?, ?, 'M00-half', 'timed', 'submitted', 1700300, 1703900, 1703500, 42, 40, 210, 200, 410)`,
        )
        .bind(userId, `attempt-${suffix}`),
      h.rawDb
        .prepare(
          `INSERT INTO mock_exam_answers (
            user_id, attempt_id, question_id, choice_index, flagged, correct, updated_at
          ) VALUES (?, ?, 'M00-Q001', 2, 1, 1, 1703400)`,
        )
        .bind(userId, `attempt-${suffix}`),
    ]);
  }

  await seedAllTables('user-a', 'a');
  await seedAllTables('user-b', 'b');

  // 1. Export v2 for user-a: single batch, includes all 9 exported tables, excludes user-b, user_id, and user_sync.
  h.setUser('user-a');
  const batchesBefore = h.metrics.batchCalls;
  const callsBefore = h.metrics.calls;
  const expRes = await h.request('/api/export');
  assert.equal(expRes.status, 200);
  assert.equal(h.metrics.batchCalls - batchesBefore, 1);
  assert.equal(h.metrics.calls - callsBefore, 1);

  const expText = await expRes.text();
  assert(!expText.includes('user-a'));
  assert(!expText.includes('user-b'));
  assert(!expText.includes('attempt-b'));
  assert(!expText.includes('G01-b'));
  assert(!expText.includes('user_sync'));
  assert(!expText.includes('revision'));

  const exported = JSON.parse(expText) as ExportRecordsV2Payload;
  assert.equal(exported.format, 'english-basics-export');
  assert.equal(exported.version, 2);
  assert.equal(exported.sessions.length, 1);
  assert.equal(exported.answers.length, 1);
  assert.equal(exported.words.length, 1);
  assert.equal(exported.lessons.length, 1);
  assert.deepEqual(exported.settings, {
    dailyMinutes: 120,
    currentStage: 2,
    updatedAt: 1700000,
  });
  assert.deepEqual(exported.units, [
    { unitType: 'grammar', unitId: 'G01-a', stage: 2, completedAt: 1700100 },
  ]);
  assert.deepEqual(exported.items, [
    {
      itemId: 'G01-Q01-a',
      skill: 'grammar',
      tag: 'noun-position',
      attempts: 2,
      correctCount: 1,
      reviewStage: 1,
      mastered: false,
      nextReviewDay: '2026-12-10',
      lastAnsweredAt: 1700200,
    },
  ]);
  assert.deepEqual(exported.mockExams, [
    {
      attemptId: 'attempt-a',
      examId: 'M00-half',
      mode: 'timed',
      status: 'submitted',
      startedAt: 1700300,
      deadlineAt: 1703900,
      submittedAt: 1703500,
      lcCorrect: 42,
      rcCorrect: 40,
      estLcScore: 210,
      estRcScore: 200,
      estTotalScore: 410,
    },
  ]);
  assert.deepEqual(exported.mockExamAnswers, [
    {
      attemptId: 'attempt-a',
      questionId: 'M00-Q001',
      choiceIndex: 2,
      flagged: true,
      correct: true,
      updatedAt: 1703400,
    },
  ]);

  // 1b. Client createFetchApiClient + runExportRecords accepts the real server v2 response and saves the file.
  {
    const currentAppState = (await (await h.request('/api/state')).json()) as AppStatePayload;
    let clientState: ClientState = clientReducer(
      clientReducer(initialClientState, { type: 'load_start', requestId: 1 }),
      { type: 'load_ok', requestId: 1, appState: currentAppState },
    );
    clientState = clientReducer(clientState, { type: 'open_settings' });
    const dispatch = (action: ClientAction) => {
      clientState = clientReducer(clientState, action);
    };
    const saved: ExportRecordsPayload[] = [];
    const client = createFetchApiClient((input, init) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
      return h.request(path, { method: init?.method });
    }, 5_000);
    const savedOk = await runExportRecords(
      clientState as SettingsClientState,
      client,
      dispatch,
      (data) => {
        saved.push(data);
      },
    );
    assert.equal(savedOk, true);
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], exported);
  }

  // 2. Delete failure rolls back ALL 9 data tables and user_sync.revision atomically.
  const revBeforeDelete = (
    await h.rawDb
      .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
      .bind('user-a')
      .first<{ revision: number }>()
  )!.revision;
  await h.rawDb
    .prepare(
      "CREATE TRIGGER fail_delete_v2_last BEFORE INSERT ON lesson_progress WHEN NEW.user_id = '__fail_del_v2__' BEGIN SELECT RAISE(ABORT, 'delete_v2_last_failed'); END",
    )
    .run();
  const failDeleteDb: D1Database = {
    prepare: (sql) => h.rawDb.prepare(sql),
    exec: (sql) => h.rawDb.exec(sql),
    async batch<T = Record<string, unknown>>(stmts: D1PreparedStatement[]) {
      const failingLast = h.rawDb.prepare(
        "INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES ('__fail_del_v2__', 1, 0)",
      );
      return h.rawDb.batch<T>([...stmts, failingLast]);
    },
  };
  const failedDel = await h.request('/api/delete', {
    method: 'POST',
    customDb: failDeleteDb,
    body: USER_A_DELETE_BODY,
  });
  assert.equal(failedDel.status, 500);
  for (const table of USER_DATA_TABLES) {
    const c = await h.rawDb
      .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE user_id = ?`)
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(c?.c, 1, `Expected ${table} to roll back on delete failure`);
  }
  const revAfterFailedDelete = await h.rawDb
    .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
    .bind('user-a')
    .first<{ revision: number }>();
  assert.equal(revAfterFailedDelete?.revision, revBeforeDelete);

  // 3. Real delete wipes ALL 9 data tables (in FK-safe order) and bumps user_sync.revision by 1 for user-a, preserving user-b.
  const delRes = await h.request('/api/delete', {
    method: 'POST',
    body: USER_A_DELETE_BODY,
  });
  assert.equal(delRes.status, 200);
  for (const table of USER_DATA_TABLES) {
    const cA = await h.rawDb
      .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE user_id = ?`)
      .bind('user-a')
      .first<{ c: number }>();
    const cB = await h.rawDb
      .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE user_id = ?`)
      .bind('user-b')
      .first<{ c: number }>();
    assert.equal(cA?.c, 0, `Expected ${table} empty for user-a after delete`);
    assert.equal(cB?.c, 1, `Expected ${table} preserved for user-b after delete`);
  }
  const revAfterDeleteA = await h.rawDb
    .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
    .bind('user-a')
    .first<{ revision: number }>();
  const revAfterDeleteB = await h.rawDb
    .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
    .bind('user-b')
    .first<{ revision: number }>();
  assert.equal(revAfterDeleteA?.revision, revBeforeDelete + 1);
  assert.equal(revAfterDeleteB?.revision, revBeforeDelete);

  const fkCheck = await h.rawDb.prepare('PRAGMA foreign_key_check').all();
  assert.deepEqual(fkCheck.results, []);

  // 4. Post-delete export v2 returns empty payload for user-a and still excludes user_sync.
  const emptyExportRes = await h.request('/api/export');
  const emptyExportText = await emptyExportRes.text();
  assert(!emptyExportText.includes('user_sync'));
  assert(!emptyExportText.includes('revision'));
  const emptyExport = JSON.parse(emptyExportText) as ExportRecordsV2Payload;
  assert.equal(emptyExport.version, 2);
  assert.equal(emptyExport.settings, null);
  assert.deepEqual(emptyExport.units, []);
  assert.deepEqual(emptyExport.items, []);
  assert.deepEqual(emptyExport.mockExams, []);
  assert.deepEqual(emptyExport.mockExamAnswers, []);

  // 5. Deleting a user without a user_sync row creates user_sync at revision 1.
  h.setUser('user-no-sync');
  const noSyncKey = await accountKeyFor('user-no-sync');
  const delNoSync = await h.request('/api/delete', {
    method: 'POST',
    body: JSON.stringify({ confirm: 'DELETE_MY_RECORDS', accountKey: noSyncKey }),
  });
  assert.equal(delNoSync.status, 200);
  const noSyncRev = await h.rawDb
    .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
    .bind('user-no-sync')
    .first<{ revision: number }>();
  assert.equal(noSyncRev?.revision, 1);
});

test('Phase 1a 리뷰 2: 전체 삭제 뒤 같은 횟수를 다시 써도 revision이 되돌아가지 않고, user_sync 없이 과거 만료 세션만 있을 때도 빈 계정으로 취급하지 않는다', async (t) => {
  // Scenario A: Finish Lesson 1 on Day 1 (revision reaches 24), pause Day 2 POST /api/session before write,
  // delete all records, then finish Lesson 1 again on Day 2 (24 more writes -> revision 49, never back to 24).
  // Resuming the stale pre-delete POST /api/session MUST return 409 and NOT insert stale 15-review session.
  {
    const h = await createTestHarness({ content: makeContent(2) });
    t.after(() => h.dispose());

    const day1Start = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    assert(day1Start.session);
    await completeCurrentSession(h, day1Start.session);

    const revAfterDay1 = (
      await h.rawDb
        .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
        .bind('user-a')
        .first<{ revision: number }>()
    )!.revision;
    assert.equal(revAfterDay1, 24);

    // Move to Day 2 (2026-12-02): 15 Lesson 1 words are due for review.
    h.setNow(Date.UTC(2026, 11, 2, 1, 0, 0));

    let revAfterDelete = -1;
    let revAfterRelearn = -1;
    const staleStartDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        // Delete all records -> user_sync stays and bumps from 24 to 25.
        const delRes = await h.request('/api/delete', {
          method: 'POST',
          body: USER_A_DELETE_BODY,
        });
        assert.equal(delRes.status, 200);
        revAfterDelete = (
          await h.rawDb
            .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
            .bind('user-a')
            .first<{ revision: number }>()
        )!.revision;

        // Re-complete Lesson 1 on Day 2 (exact same 24 writes -> revision 49).
        const freshStart = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
        assert(freshStart.session);
        assert.equal(freshStart.session.plan.steps.filter((s) => s.kind === 'review').length, 0);
        await completeCurrentSession(h, freshStart.session);
        revAfterRelearn = (
          await h.rawDb
            .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
            .bind('user-a')
            .first<{ revision: number }>()
        )!.revision;
      }
    });

    const staleRes = await h.request('/api/session', {
      method: 'POST',
      customDb: staleStartDb,
    });
    assert.equal(revAfterDelete, 25);
    assert.equal(revAfterRelearn, 49);
    assert.equal(staleRes.status, 409);

    const conflict = (await staleRes.json()) as ConflictResponsePayload;
    assert.equal(conflict.error, 'conflict');
    assert.equal(conflict.state.dueReviewCount, 0);
    assert.equal(conflict.state.completedLessonCount, 1);
    assert.equal(conflict.state.session?.status, 'completed');

    const activeCount = await h.rawDb
      .prepare("SELECT COUNT(*) AS c FROM sessions WHERE user_id = ? AND status = 'active'")
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(activeCount?.c, 0);
    const totalSessions = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?')
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(totalSessions?.c, 1);
    const finalRev = await h.rawDb
      .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
      .bind('user-a')
      .first<{ revision: number }>();
    assert.equal(finalRev?.revision, 49);
  }

  // Scenario B1: User has NO user_sync row and ONLY a past expired session -> racing with POST /api/delete returns 409.
  {
    const h = await createTestHarness({ content: makeContent(2) });
    t.after(() => h.dispose());

    await h.rawDb
      .prepare(
        `INSERT INTO sessions (
          user_id, session_id, day, status, version, plan_json,
          started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at
        ) VALUES (?, ?, '2026-11-30', 'expired', 0, '{"lesson":null,"steps":[],"retries":{}}', 1000, 1000, NULL, NULL, NULL)`,
      )
      .bind('user-a', 'past-expired-1')
      .run();

    const racedDeleteDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        const delRes = await h.request('/api/delete', {
          method: 'POST',
          body: USER_A_DELETE_BODY,
        });
        assert.equal(delRes.status, 200);
      }
    });

    const startRes = await h.request('/api/session', {
      method: 'POST',
      customDb: racedDeleteDb,
    });
    assert.equal(startRes.status, 409);
    const conflict = (await startRes.json()) as ConflictResponsePayload;
    assert.equal(conflict.state.session, null);

    const sessionCount = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?')
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(sessionCount?.c, 0);
    const syncRow = await h.rawDb
      .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
      .bind('user-a')
      .first<{ revision: number }>();
    assert.equal(syncRow?.revision, 1);
  }

  // Scenario B2: Even if the past expired session is removed without inserting user_sync,
  // snapshotHasExistingRecords treats the past expired session as non-empty so the write still fails with 409.
  {
    const h = await createTestHarness({ content: makeContent(2) });
    t.after(() => h.dispose());

    await h.rawDb
      .prepare(
        `INSERT INTO sessions (
          user_id, session_id, day, status, version, plan_json,
          started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at
        ) VALUES (?, ?, '2026-11-30', 'expired', 0, '{"lesson":null,"steps":[],"retries":{}}', 1000, 1000, NULL, NULL, NULL)`,
      )
      .bind('user-a', 'past-expired-2')
      .run();

    const rawDeleteDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        await h.rawDb
          .prepare('DELETE FROM sessions WHERE user_id = ?')
          .bind('user-a')
          .run();
      }
    });

    const startRes = await h.request('/api/session', {
      method: 'POST',
      customDb: rawDeleteDb,
    });
    assert.equal(startRes.status, 409);

    const sessionCount = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?')
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(sessionCount?.c, 0);
    const syncRow = await h.rawDb
      .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
      .bind('user-a')
      .first<{ revision: number }>();
    assert.equal(syncRow, null);
  }
});

test('Phase 1a 리뷰 3: 콘텐츠에 없는 word_id는 다음 복습일·개수·내일 이월 계산에서 제외된다', async (t) => {
  // 6 lessons completed (90 words), 81 due on 2026-12-01 -> complete 80 reviews -> 1 valid due word remains and defers to 2026-12-02.
  const content = makeContent(6);
  const h = await createTestHarness({ content });
  t.after(() => h.dispose());

  for (let n = 1; n <= 6; n++) {
    await h.rawDb
      .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
      .bind('user-a', n, 1000)
      .run();
  }
  const allContentWords = content.lessons.flatMap((l) => l.words);
  const dueWords = allContentWords.slice(0, 81);
  const tomorrowValidWords = allContentWords.slice(81, 83); // 2 valid words scheduled for tomorrow (2026-12-02)
  for (const w of dueWords) {
    await h.rawDb
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)',
      )
      .bind('user-a', w.id, '2026-12-01')
      .run();
  }
  // Seed 5 non-content words on 2026-12-02 and 2 valid content words on 2026-12-02.
  for (let i = 0; i < 5; i++) {
    await h.rawDb
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 1, 0, ?, 1)',
      )
      .bind('user-a', `REMOVED-TOMORROW-${i + 1}`, '2026-12-02')
      .run();
  }
  for (const w of tomorrowValidWords) {
    await h.rawDb
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 1, 0, ?, 1)',
      )
      .bind('user-a', w.id, '2026-12-02')
      .run();
  }

  const start1 = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
  assert(start1.session);
  const done1 = await completeCurrentSession(h, start1.session);

  // 1 deferred valid word + 2 valid tomorrow words = 3 (5 non-content words on 2026-12-02 must NOT inflate rollover).
  assert.deepEqual(done1.nextReview, { day: '2026-12-02', count: 3 });
  assert.deepEqual(done1.completedState?.nextReview, { day: '2026-12-02', count: 3 });

  const stateWithValidTomorrow = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.deepEqual(stateWithValidTomorrow.nextReview, { day: '2026-12-02', count: 3 });

  // Remove the 2 valid tomorrow words so only the 5 non-content tomorrow words remain -> rollover count drops to 1.
  for (const w of tomorrowValidWords) {
    await h.rawDb
      .prepare('DELETE FROM word_progress WHERE user_id = ? AND word_id = ?')
      .bind('user-a', w.id)
      .run();
  }
  const stateOnlyOrphanTomorrow = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.deepEqual(stateOnlyOrphanTomorrow.nextReview, { day: '2026-12-02', count: 1 });
});

test('Phase 1a 리뷰 5: 오늘 복습 후보만으로 보기를 채울 수 없을 때 복습 오답 보기가 이전(word_progress 기반 learnedWords)과 동일하다', async (t) => {
  const content = makeContent(3);
  const h = await createTestHarness({ content });
  t.after(() => h.dispose());

  // Lesson 1 is completed in lesson_progress, but only 2 of its words exist in word_progress.
  // Lesson 2 is NOT completed, yet 4 of its words exist in word_progress with future review dates.
  // Also include a non-content word in word_progress.
  // Today has only 1 due review (L01-W01), so dueWords alone cannot fill 3 distractors.
  await h.rawDb.batch([
    h.rawDb
      .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, 1, 1000)')
      .bind('user-a'),
    h.rawDb
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)',
      )
      .bind('user-a', 'L01-W01', '2026-12-01'),
    h.rawDb
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 1, 0, ?, 1)',
      )
      .bind('user-a', 'L01-W02', '2026-12-10'),
    h.rawDb
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 1, 0, ?, 1)',
      )
      .bind('user-a', 'L02-W01', '2026-12-10'),
    h.rawDb
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 2, 0, ?, 2)',
      )
      .bind('user-a', 'L02-W02', '2026-12-12'),
    h.rawDb
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 4, 1, NULL, 5)',
      )
      .bind('user-a', 'L02-W03',),
    h.rawDb
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 1, 0, ?, 1)',
      )
      .bind('user-a', 'L02-W04', '2026-12-15'),
    h.rawDb
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 1, 0, ?, 1)',
      )
      .bind('user-a', 'ORPHAN-W01', '2026-12-10'),
  ]);

  // Compute expected legacy plan using the exact same seeded PRNG as createTestHarness and full word_progress.
  const allWpRows = (
    await h.rawDb
      .prepare(
        'SELECT word_id, stage, mastered, next_review_day, review_count FROM word_progress WHERE user_id = ?',
      )
      .bind('user-a')
      .all<{
        word_id: string;
        stage: number;
        mastered: number;
        next_review_day: string | null;
        review_count: number;
      }>()
  ).results;
  const legacyWordProgress: WordProgressRecord[] = allWpRows.map((row) => ({
    wordId: row.word_id,
    stage: row.stage,
    mastered: row.mastered === 1,
    nextReviewDay: row.next_review_day,
    reviewCount: row.review_count,
  }));
  const contentWords = indexContentWords(content);
  const legacyLearnedWords: Word[] = [];
  for (const wp of legacyWordProgress) {
    const word = contentWords.get(wp.wordId);
    if (word) legacyLearnedWords.push(word);
  }
  const legacyDue = selectDueReviews(legacyWordProgress, contentWords, '2026-12-01');
  const legacyLesson = selectNextLesson(content.lessons, new Set([1]));
  let seed = 1;
  const legacyRandom = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  const expectedLegacyPlan = buildSessionPlan({
    reviews: legacyDue.selected,
    lesson: legacyLesson,
    pools: {
      dueWords: legacyDue.allDueWords,
      learnedWords: legacyLearnedWords,
      allWords: [...contentWords.values()],
    },
    random: legacyRandom,
  });

  const startRes = await h.request('/api/session', { method: 'POST' });
  assert.equal(startRes.status, 200);
  const started = (await startRes.json()) as AppStatePayload;
  assert(started.session);

  // Entire session plan (including review distractor options) must match legacy behavior identically.
  assert.deepEqual(started.session.plan, expectedLegacyPlan);

  // Confirm the distractors came exclusively from actual word_progress words (L01-W02, L02-W01..W04), not missing Lesson 1 words.
  const reviewStep = started.session.plan.steps[0];
  assert.equal(reviewStep.kind, 'review');
  const allowedMeanings = new Set(legacyLearnedWords.map((w) => w.meaning));
  for (const option of reviewStep.options) {
    assert(allowedMeanings.has(option), `Unexpected distractor option outside word_progress: ${option}`);
  }
});

test('Phase 1a 2차 리뷰 1: user_sync 행 없이 만들어진 활성 세션에서 첫 답변·재시도·연속 답변이 모두 200으로 정상 처리되고 경합 시 409로 롤백된다', async (t) => {
  // (1) Active session without user_sync row -> resume (200), first answer (200, revision=1), idempotent retry (200, revision=1), second answer (200, revision=2).
  {
    const h = await createTestHarness({ content: makeContent(2) });
    t.after(() => h.dispose());

    const startRes = await h.request('/api/session', { method: 'POST' });
    assert.equal(startRes.status, 200);
    const session = ((await startRes.json()) as AppStatePayload).session!;

    // Simulate an active session created by the legacy Worker after 0003 migration (no user_sync row).
    await h.rawDb
      .prepare('DELETE FROM user_sync WHERE user_id = ?')
      .bind('user-a')
      .run();
    const syncDeleted = await h.rawDb
      .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
      .bind('user-a')
      .first<{ revision: number }>();
    assert.equal(syncDeleted, null);

    // Resuming the active session succeeds (200) and keeps user_sync absent until the first write.
    const resumeRes = await h.request('/api/session', { method: 'POST' });
    assert.equal(resumeRes.status, 200);
    const resumed = (await resumeRes.json()) as AppStatePayload;
    assert.equal(resumed.session?.sessionId, session.sessionId);

    const questions = session.plan.steps.filter(isQuestion);
    const [q0, q1] = questions;
    assert(q0 && q1);

    // First answer creates user_sync(revision=1) in the same atomic batch after session update succeeds.
    const answerId0 = crypto.randomUUID();
    const firstBody = JSON.stringify({
      sessionId: session.sessionId,
      slot: q0.slot,
      answerId: answerId0,
      response: responseForQuestion(q0, true),
    });
    const ans0Res = await h.request('/api/answer', { method: 'POST', body: firstBody });
    assert.equal(ans0Res.status, 200);
    const ans0 = (await ans0Res.json()) as AnswerResponsePayload;
    assert.equal(ans0.correct, true);
    assert.equal(ans0.session.answers.length, 1);

    const revAfterFirst = await h.rawDb
      .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
      .bind('user-a')
      .first<{ revision: number }>();
    assert.equal(revAfterFirst?.revision, 1);

    // Idempotent retry of the same first answer succeeds (200) and keeps revision at 1.
    const retry0Res = await h.request('/api/answer', { method: 'POST', body: firstBody });
    assert.equal(retry0Res.status, 200);
    const retry0 = (await retry0Res.json()) as AnswerResponsePayload;
    assert.equal(retry0.correct, true);
    assert.equal(retry0.session.answers.length, 1);

    const revAfterRetry = await h.rawDb
      .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
      .bind('user-a')
      .first<{ revision: number }>();
    assert.equal(revAfterRetry?.revision, 1);

    // Subsequent second answer increments revision to 2 and persists cleanly.
    const answerId1 = crypto.randomUUID();
    const ans1Res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: q1.slot,
        answerId: answerId1,
        response: responseForQuestion(q1, true),
      }),
    });
    assert.equal(ans1Res.status, 200);
    const ans1 = (await ans1Res.json()) as AnswerResponsePayload;
    assert.equal(ans1.correct, true);
    assert.equal(ans1.session.answers.length, 2);

    const revAfterSecond = await h.rawDb
      .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
      .bind('user-a')
      .first<{ revision: number }>();
    assert.equal(revAfterSecond?.revision, 2);
  }

  // (2) If user_sync is absent when read and concurrently inserted before the answer batch runs -> 409 and full rollback.
  {
    const h = await createTestHarness({ content: makeContent(1) });
    t.after(() => h.dispose());

    const startRes = await h.request('/api/session', { method: 'POST' });
    assert.equal(startRes.status, 200);
    const session = ((await startRes.json()) as AppStatePayload).session!;
    await h.rawDb
      .prepare('DELETE FROM user_sync WHERE user_id = ?')
      .bind('user-a')
      .run();

    const q0 = session.plan.steps.find(isQuestion)!;
    const answerId = crypto.randomUUID();
    const racedSyncDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        await h.rawDb
          .prepare('INSERT INTO user_sync (user_id, revision) VALUES (?, 1)')
          .bind('user-a')
          .run();
      }
    });

    const res = await h.request('/api/answer', {
      method: 'POST',
      customDb: racedSyncDb,
      body: JSON.stringify({
        sessionId: session.sessionId,
        slot: q0.slot,
        answerId,
        response: responseForQuestion(q0, true),
      }),
    });
    assert.equal(res.status, 409);

    const ansCount = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM answers WHERE user_id = ? AND answer_id = ?')
      .bind('user-a', answerId)
      .first<{ c: number }>();
    assert.equal(ansCount?.c, 0);
    const sessVer = await h.rawDb
      .prepare('SELECT version FROM sessions WHERE user_id = ? AND session_id = ?')
      .bind('user-a', session.sessionId)
      .first<{ version: number }>();
    assert.equal(sessVer?.version, 0);
  }
});

function makeVocabPackFixture(
  packId: string,
  stage: number,
  wordCount: number,
  status: 'approved' | 'draft' | 'reviewed' = 'approved',
) {
  const num = Number(packId.slice(1));
  const sourceId = `${packId}-R-01`;
  const words = Array.from({ length: wordCount }, (_, index) => {
    const n = String(index + 1).padStart(2, '0');
    const english = `pack${num}term${n}`;
    const base: Record<string, unknown> = {
      id: `${packId}-W${n}`,
      english,
      partOfSpeech: '명사',
      meaning: `팩${num} 뜻 ${index + 1}`,
      sourceList: 'NGSL',
      sourceRank: num * 100 + index + 1,
      legacyWordId: null,
      collocation: `check ${english}`,
      example: {
        en: `The team checked ${english} before lunch.`,
        ko: `팀은 점심 전에 팩${num} 뜻 ${index + 1} 항목을 확인했다.`,
      },
      audioKey: `vocab/${packId}-W${n}.mp3`,
      status,
    };
    if (status !== 'draft') {
      base.reviewMode = 'auto';
      base.review = {
        draftModel: 'dummy-draft-model',
        reviewModel: 'auto-check',
        reviewedOn: '2026-12-03',
        sourceIds: [sourceId],
        changes: [],
        sha256: hashItem(base),
      };
    }
    return base;
  });

  return {
    packId,
    stage,
    topic: `${packId} 업무 어휘`,
    license: 'CC-BY-SA-4.0',
    sources: [
      {
        id: sourceId,
        title: `${packId} 가짜 어휘 목록`,
        url: `https://example.test/${packId.toLowerCase()}`,
        checkedOn: '2026-12-03',
      },
    ],
    words,
  };
}

test('Phase 2b: 20강 완료 계정이 fixture 단어 팩(V001→V002) 시작·답변·마무리·unit_progress 기록·같은 날 두 번째 팩·미승인 팩 제외·복습(1→3일)과 export/delete를 통과한다', async (t) => {
  const tmpRoot = await mkdtemp(join(ROOT, 'test', 'tmp-phase2b-'));
  const tmpPriv = await mkdtemp(join(ROOT, 'test', 'tmp-phase2b-priv-'));
  t.after(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
    await rm(tmpPriv, { recursive: true, force: true });
  });

  // 실제 1~20강 + 1b 비공개 fixture(V001) + 승인된 20단어 팩(V002) + 미승인 팩(V003) 내보내기
  await cp(join(ROOT, 'content', 'lessons'), join(tmpRoot, 'content', 'lessons'), { recursive: true });
  await cp(join(ROOT, 'test', 'fixtures', 'content-private'), tmpPriv, { recursive: true });
  await writeFile(
    join(tmpPriv, 'vocab', 'V002.json'),
    JSON.stringify(makeVocabPackFixture('V002', 2, 20, 'approved'), null, 2),
  );
  await writeFile(
    join(tmpPriv, 'vocab', 'V003.json'),
    JSON.stringify(makeVocabPackFixture('V003', 3, 20, 'reviewed'), null, 2),
  );

  const loaded = await loadAllContent(tmpRoot, { EB_CONTENT_DIR: tmpPriv });
  const validated = validateAllContent(loaded.lessonFiles, loaded.privateData);
  assert.deepEqual(validated.errors, []);
  const exported = await exportContent(tmpRoot, validated);
  assert.equal(exported.count, 20);

  const exportedContentJson = JSON.parse(
    await readFile(join(tmpRoot, 'dist', 'content.json'), 'utf8'),
  ) as { lessons: Lesson[] };
  const exportedWorkerIndex = JSON.parse(
    await readFile(join(tmpRoot, 'dist', 'worker-index.json'), 'utf8'),
  ) as { vocab: VocabPack[] };

  // 미승인 V003은 Worker 색인에서 제외되고 V001, V002만 packId 순으로 들어간다.
  assert.deepEqual(
    exportedWorkerIndex.vocab.map((p) => p.packId),
    ['V001', 'V002'],
  );

  const content: ContentData = {
    lessons: exportedContentJson.lessons,
    vocabPacks: exportedWorkerIndex.vocab,
  };

  const h = await createTestHarness({ content });
  t.after(() => h.dispose());

  // 1~20강 완료 및 기존 1강 단어 L01-W01(student)의 word_progress 시드(미래 복습일)
  await h.rawDb.batch([
    ...Array.from({ length: 20 }, (_, i) =>
      h.rawDb
        .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
        .bind('user-a', i + 1, 1000 + i),
    ),
    h.rawDb
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 2, 0, ?, 2)',
      )
      .bind('user-a', 'L01-W01', '2026-12-10'),
    h.rawDb
      .prepare('INSERT INTO user_sync (user_id, revision) VALUES (?, 0)')
      .bind('user-a'),
  ]);

  // 1. 홈 상태: 20강 완료 -> 다음 학습은 V001(legacyWordId L01-W01 자동 면제 -> 1단어 V001-W02)
  const state1 = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(state1.completedLessonCount, 20);
  assert.equal(state1.totalLessonCount, 20);
  assert.equal(state1.nextLesson, null);
  assert.deepEqual(state1.nextVocabPack, {
    packId: 'V001',
    stage: 2,
    topic: '테스트용 가짜 단어 팩',
    wordCount: 1,
  });
  assert.equal(state1.completedVocabPackCount, 0);
  assert.equal(state1.totalVocabPackCount, 2);

  // 2. V001 세션 시작: planVersion 2, 문장 배열 없음, 오답 보기는 기존 단어 포함 4개
  const startV1Res = await h.request('/api/session', { method: 'POST' });
  assert.equal(startV1Res.status, 200);
  const startV1 = (await startV1Res.json()) as AppStatePayload;
  const sessV1 = startV1.session!;
  assert.equal(sessV1.plan.planVersion, 2);
  assert.equal(sessV1.plan.lesson, null);
  assert.deepEqual(sessV1.plan.vocabPack, {
    packId: 'V001',
    stage: 2,
    topic: '테스트용 가짜 단어 팩',
    wordIds: ['V001-W02'],
  });
  assert.equal(sessV1.plan.steps.some((s) => s.kind === 'sentence' || s.kind === 'pattern'), false);

  const qV1 = sessV1.plan.steps.find(isQuestion)!;
  assert.equal(qV1.kind, 'word');
  assert.equal(qV1.word.id, 'V001-W02');
  assert.equal(qV1.word.collocation, 'free sample');
  assert.equal(qV1.word.example?.en, 'We checked two samples in this dummy test.');
  assert.equal(qV1.word.example?.ko, '우리는 이 가짜 테스트에서 표본 두 개를 확인했다.');
  assert.equal(qV1.options.length, 4);
  assert.equal(new Set(qV1.options).size, 4);

  // DB의 plan_json은 v2 경량 형식(words 사전 포함)으로 저장된다.
  const rawPlanRow = await h.rawDb
    .prepare('SELECT plan_json FROM sessions WHERE user_id = ? AND session_id = ?')
    .bind('user-a', sessV1.sessionId)
    .first<{ plan_json: string }>();
  const parsedRawPlan = JSON.parse(rawPlanRow!.plan_json) as {
    planVersion: number;
    words: Record<string, Word>;
  };
  assert.equal(parsedRawPlan.planVersion, 2);
  assert.equal(parsedRawPlan.words['V001-W02'].collocation, 'free sample');

  // 3. 오답 후 마무리(1차) 정답으로 V001 완료 -> unit_progress + word_progress 기록 확인
  h.advance(10_000);
  const wrongRes = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: sessV1.sessionId,
      slot: qV1.slot,
      answerId: crypto.randomUUID(),
      response: responseForQuestion(qV1, false),
    }),
  });
  assert.equal(wrongRes.status, 200);
  const wrongBody = (await wrongRes.json()) as AnswerResponsePayload;
  assert.equal(wrongBody.correct, false);
  assert.equal(wrongBody.session.status, 'active');
  // 단어 팩은 마무리(다시 풀기)가 끝날 때까지 완료 기록(unit_progress·word_progress·lessonCompletedAt)을 남기지 않는다.
  assert.equal(wrongBody.session.lessonCompletedAt, null);

  const unitRowsMid = await h.rawDb
    .prepare("SELECT unit_type, unit_id, stage FROM unit_progress WHERE user_id = ? AND unit_type = 'vocab'")
    .bind('user-a')
    .all<{ unit_type: string; unit_id: string; stage: number }>();
  assert.deepEqual(unitRowsMid.results, []);

  const wpRowsMid = await h.rawDb
    .prepare("SELECT word_id FROM word_progress WHERE user_id = ? AND word_id = 'V001-W02'")
    .bind('user-a')
    .all<{ word_id: string }>();
  assert.deepEqual(wpRowsMid.results, []);

  const retryQ = deriveSessionProgress(wrongBody.session.plan, wrongBody.session.answers).nextQuestion!;
  h.advance(10_000);
  const rightRes = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: sessV1.sessionId,
      slot: retryQ.slot,
      answerId: crypto.randomUUID(),
      response: responseForQuestion(retryQ, true),
    }),
  });
  assert.equal(rightRes.status, 200);
  const rightBody = (await rightRes.json()) as AnswerResponsePayload;
  assert.equal(rightBody.correct, true);
  assert.equal(rightBody.session.status, 'completed');
  assert(rightBody.session.lessonCompletedAt !== null);
  assert.equal(rightBody.completedState?.completedVocabPackCount, 1);
  assert.equal(rightBody.completedState?.todayCompletedLessonCount, 1);
  assert.equal(rightBody.completedState?.nextVocabPack?.packId, 'V002');
  assert.equal(rightBody.completedState?.nextVocabPack?.wordCount, 20);

  const unitRowsAfter = await h.rawDb
    .prepare("SELECT unit_type, unit_id, stage FROM unit_progress WHERE user_id = ? AND unit_type = 'vocab'")
    .bind('user-a')
    .all<{ unit_type: string; unit_id: string; stage: number }>();
  assert.deepEqual(unitRowsAfter.results, [{ unit_type: 'vocab', unit_id: 'V001', stage: 2 }]);

  // V001-W02만 word_progress에 추가되고 legacy 중복 V001-W01은 추가되지 않았다.
  const v1WpRows = await h.rawDb
    .prepare("SELECT word_id, stage, mastered, next_review_day, review_count FROM word_progress WHERE user_id = ? AND word_id LIKE 'V001-%'")
    .bind('user-a')
    .all<{ word_id: string; stage: number; mastered: number; next_review_day: string; review_count: number }>();
  assert.deepEqual(v1WpRows.results, [
    { word_id: 'V001-W02', stage: 0, mastered: 0, next_review_day: '2026-12-02', review_count: 0 },
  ]);

  // 4. 같은 날 두 번째 팩(V002, 20단어) 시작 및 완료
  const startV2Res = await h.request('/api/session', { method: 'POST' });
  assert.equal(startV2Res.status, 200);
  const startV2 = (await startV2Res.json()) as AppStatePayload;
  let sessV2 = startV2.session!;
  assert.notEqual(sessV2.sessionId, sessV1.sessionId);
  assert.equal(sessV2.plan.vocabPack?.packId, 'V002');
  assert.equal(sessV2.plan.steps.filter((s) => s.kind === 'study').length, 20);
  assert.equal(sessV2.plan.steps.filter((s) => s.kind === 'word').length, 20);
  assert.equal(sessV2.plan.steps.some((s) => s.kind === 'sentence'), false);

  let lastV2Body: AnswerResponsePayload | null = null;
  while (sessV2.status === 'active') {
    const derived = deriveSessionProgress(sessV2.plan, sessV2.answers);
    assert(derived.nextQuestion);
    h.advance(5_000);
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: sessV2.sessionId,
        slot: derived.nextQuestion.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(derived.nextQuestion, true),
      }),
    });
    assert.equal(res.status, 200);
    lastV2Body = (await res.json()) as AnswerResponsePayload;
    sessV2 = lastV2Body.session;
  }
  assert.equal(sessV2.status, 'completed');
  assert.equal(lastV2Body?.completedState?.completedVocabPackCount, 2);
  assert.equal(lastV2Body?.completedState?.todayCompletedLessonCount, 2);
  // 미승인 V003은 제외되었으므로 다음 팩이 없다.
  assert.equal(lastV2Body?.completedState?.nextVocabPack, null);

  // 같은 날 추가 POST /api/session은 새 빈 세션을 만들지 않고 완료 세션을 돌려준다.
  const extraStart = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
  assert.equal(extraStart.session?.sessionId, sessV2.sessionId);
  assert.equal(extraStart.session?.status, 'completed');

  const allUnits = await h.rawDb
    .prepare("SELECT unit_id, stage FROM unit_progress WHERE user_id = ? AND unit_type = 'vocab' ORDER BY unit_id ASC")
    .bind('user-a')
    .all<{ unit_id: string; stage: number }>();
  assert.deepEqual(allUnits.results, [
    { unit_id: 'V001', stage: 2 },
    { unit_id: 'V002', stage: 2 },
  ]);

  // 5. 다음 날(2026-12-02) 팩 단어 21개가 기존 복습 규칙(1→3일)으로 복습 큐에 올라온다.
  h.setNow(Date.UTC(2026, 11, 2, 1, 0, 0)); // 2026-12-02 10:00 KST
  const nextDayState = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(nextDayState.today, '2026-12-02');
  assert.equal(nextDayState.dueReviewCount, 21);
  assert.equal(nextDayState.nextVocabPack, null);

  const reviewStart = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
  const reviewSession = reviewStart.session!;
  assert.equal(reviewSession.plan.lesson, null);
  assert.equal(reviewSession.plan.vocabPack, null);
  const firstReviewQ = reviewSession.plan.steps.find(isQuestion)!;
  assert.equal(firstReviewQ.kind, 'review');
  assert.equal(firstReviewQ.word.id, 'V001-W02');
  assert.equal(firstReviewQ.word.collocation, 'free sample');

  const reviewAns = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: reviewSession.sessionId,
      slot: firstReviewQ.slot,
      answerId: crypto.randomUUID(),
      response: responseForQuestion(firstReviewQ, true),
    }),
  });
  assert.equal(reviewAns.status, 200);
  const updatedWp = await h.rawDb
    .prepare('SELECT stage, next_review_day, review_count FROM word_progress WHERE user_id = ? AND word_id = ?')
    .bind('user-a', 'V001-W02')
    .first<{ stage: number; next_review_day: string; review_count: number }>();
  assert.deepEqual(updatedWp, { stage: 1, next_review_day: '2026-12-05', review_count: 1 });

  // 6. export v2에 unit_progress 포함 & delete로 깔끔히 삭제
  const expRes = await h.request('/api/export');
  assert.equal(expRes.status, 200);
  const expData = (await expRes.json()) as ExportRecordsV2Payload;
  assert.deepEqual(
    expData.units.map((u) => [u.unitType, u.unitId, u.stage]),
    [
      ['vocab', 'V001', 2],
      ['vocab', 'V002', 2],
    ],
  );

  const delRes = await h.request('/api/delete', { method: 'POST', body: USER_A_DELETE_BODY });
  assert.equal(delRes.status, 200);
  const afterDel = (await delRes.json()) as AppStatePayload;
  assert.equal(afterDel.completedVocabPackCount, 0);
  assert.equal(afterDel.completedLessonCount, 0);
  assert.equal(afterDel.nextLesson?.number, 1);
  assert.equal(afterDel.nextVocabPack, null);
});

test('Phase 2b: 승인된 단어 팩이 없으면 20강 완료 후 기존과 같게 복습 전용으로 동작하고, 복습 80개 초과 시 단어 팩도 건너뛴다', async (t) => {
  // (1) 승인된 팩 없음 -> 20강 완료 후 복습 전용
  {
    const content = makeContent(20);
    const h = await createTestHarness({ content });
    t.after(() => h.dispose());

    await h.rawDb.batch([
      ...Array.from({ length: 20 }, (_, i) =>
        h.rawDb
          .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
          .bind('user-a', i + 1, 1000 + i),
      ),
      h.rawDb
        .prepare(
          'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)',
        )
        .bind('user-a', 'L01-W01', '2026-12-01'),
    ]);

    const state = (await (await h.request('/api/state')).json()) as AppStatePayload;
    assert.equal(state.nextLesson, null);
    assert.equal(state.nextVocabPack, null);
    assert.equal(state.totalVocabPackCount, 0);
    assert.equal(state.dueReviewCount, 1);

    const started = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    assert(started.session);
    assert.equal(started.session.plan.lesson, null);
    assert.equal(started.session.plan.vocabPack, null);
    assert.equal(started.session.plan.steps.length, 1);
    assert.equal(started.session.plan.steps[0].kind, 'review');

    const q = started.session.plan.steps[0] as Question;
    const ans = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: started.session.sessionId,
        slot: q.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q, true),
      }),
    });
    assert.equal(ans.status, 200);
    const done = (await ans.json()) as AnswerResponsePayload;
    assert.equal(done.session.status, 'completed');
    assert.equal(done.completedState?.nextLesson, null);
    assert.equal(done.completedState?.nextVocabPack, null);

    // 다음 날 복습도 없고 팩도 없으면 session: null
    h.setNow(Date.UTC(2026, 11, 2, 1, 0, 0));
    const emptyStart = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    assert.equal(emptyStart.session, null);
  }

  // (2) 복습 81개 초과 시 승인된 단어 팩이 있어도 80개 복습만 진행
  {
    const base = makeContent(20);
    const v001 = makeVocabPackFixture('V001', 2, 20, 'approved');
    const content: ContentData = {
      lessons: base.lessons,
      vocabPacks: [
        {
          packId: v001.packId,
          stage: v001.stage,
          topic: v001.topic,
          words: v001.words as unknown as Word[],
        },
      ],
    };
    const h = await createTestHarness({ content });
    t.after(() => h.dispose());

    const dueWords = base.lessons.flatMap((l) => l.words).slice(0, 81);
    await h.rawDb.batch([
      ...Array.from({ length: 20 }, (_, i) =>
        h.rawDb
          .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
          .bind('user-a', i + 1, 1000 + i),
      ),
      ...dueWords.map((w) =>
        h.rawDb
          .prepare(
            'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)',
          )
          .bind('user-a', w.id, '2026-12-01'),
      ),
    ]);

    const state = (await (await h.request('/api/state')).json()) as AppStatePayload;
    assert.equal(state.dueReviewCount, 80);
    assert.equal(state.totalDueReviewCount, 81);
    assert.equal(state.nextVocabPack, null);
    assert.equal(state.nextLessonSkippedByReviews, true);

    const started = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    assert.equal(started.session?.plan.vocabPack, null);
    assert.equal(started.session?.plan.steps.length, 80);
    assert(started.session?.plan.steps.every((s) => s.kind === 'review'));
  }
});

test('Phase 2b: 진행 중인 구버전(v1) plan_json 세션이 그대로 이어지고 완료 후 단어 팩(v2)과 revision 잠금이 정상 동작한다', async (t) => {
  const base = makeContent(20);
  const v001 = makeVocabPackFixture('V001', 2, 5, 'approved');
  const content: ContentData = {
    lessons: base.lessons,
    vocabPacks: [
      {
        packId: v001.packId,
        stage: v001.stage,
        topic: v001.topic,
        words: v001.words as unknown as Word[],
      },
    ],
  };
  const h = await createTestHarness({ content });
  t.after(() => h.dispose());

  // 1~19강 완료 상태
  await h.rawDb.batch(
    Array.from({ length: 19 }, (_, i) =>
      h.rawDb
        .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
        .bind('user-a', i + 1, 1000 + i),
    ),
  );

  // 배포 직전 구버전 v1 형식(planVersion·vocabPack·words 사전 없음)으로 진행 중인 20강 세션 시드
  const lesson20 = base.lessons[19];
  const generated20 = buildSessionPlan({
    reviews: [],
    lesson: lesson20,
    pools: { dueWords: [], learnedWords: [], allWords: lesson20.words },
    random: () => 0.4,
  });
  const legacyV1PlanJson = JSON.stringify({
    lesson: generated20.lesson,
    steps: generated20.steps,
    retries: generated20.retries,
  });
  assert.equal(legacyV1PlanJson.includes('planVersion'), false);
  assert.equal(legacyV1PlanJson.includes('vocabPack'), false);

  const firstQ = generated20.steps.find(isQuestion)!;
  const legacySessionId = 'legacy-v1-sess-20';
  const startedAt = Date.UTC(2026, 11, 1, 0, 30, 0);
  await h.rawDb.batch([
    h.rawDb
      .prepare(
        `INSERT INTO sessions (
          user_id, session_id, day, status, version, plan_json,
          started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at
        ) VALUES (?, ?, '2026-12-01', 'active', 1, ?, ?, ?, NULL, NULL, NULL)`,
      )
      .bind('user-a', legacySessionId, legacyV1PlanJson, startedAt, startedAt + 5000),
    h.rawDb
      .prepare(
        'INSERT INTO answers (user_id, session_id, slot, answer_id, correct, answered_at) VALUES (?, ?, ?, ?, 1, ?)',
      )
      .bind('user-a', legacySessionId, firstQ.slot, crypto.randomUUID(), startedAt + 5000),
    h.rawDb
      .prepare('INSERT INTO user_sync (user_id, revision) VALUES (?, 2)')
      .bind('user-a'),
  ]);

  // 1. GET /api/state와 POST /api/session 모두 구버전 v1 세션을 그대로 이어 준다.
  const state = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(state.session?.sessionId, legacySessionId);
  assert.equal(state.session?.plan.planVersion, 1);
  assert.equal(state.session?.plan.lesson?.number, 20);
  assert.equal(state.session?.plan.vocabPack, null);
  assert.equal(state.session?.answers.length, 1);

  const resumed = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
  assert.equal(resumed.session?.sessionId, legacySessionId);
  assert.equal(resumed.session?.plan.planVersion, 1);

  // 2. 구버전 세션의 남은 문제를 모두 풀어 20강을 완료하면 V001이 다음 학습으로 이어진다.
  let current = resumed.session!;
  let completedBody: AnswerResponsePayload | null = null;
  while (current.status === 'active') {
    const derived = deriveSessionProgress(current.plan, current.answers);
    assert(derived.nextQuestion);
    h.advance(3_000);
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: current.sessionId,
        slot: derived.nextQuestion.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(derived.nextQuestion, true),
      }),
    });
    assert.equal(res.status, 200);
    completedBody = (await res.json()) as AnswerResponsePayload;
    current = completedBody.session;
  }
  assert.equal(current.status, 'completed');
  assert.equal(completedBody?.completedState?.completedLessonCount, 20);
  assert.equal(completedBody?.completedState?.nextLesson, null);
  assert.equal(completedBody?.completedState?.nextVocabPack?.packId, 'V001');

  // 3. 새 세션을 시작하면 v2 형식 단어 팩 V001 세션이 생성된다.
  const startPack = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
  const packSession = startPack.session!;
  assert.equal(packSession.plan.planVersion, 2);
  assert.equal(packSession.plan.vocabPack?.packId, 'V001');

  // 4. 단어 팩 마지막 답 제출 시 user_sync revision 충돌이 나면 409이고 unit_progress는 기록되지 않는다.
  let packCur = packSession;
  while (true) {
    const derived = deriveSessionProgress(packCur.plan, packCur.answers);
    assert(derived.nextQuestion);
    const remainingQuestions = packCur.plan.steps.filter(
      (s) => isQuestion(s) && !packCur.answers.some((a) => a.slot === s.slot),
    );
    if (remainingQuestions.length === 1) {
      const racedDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
        if (batchIndex === 2) {
          await h.rawDb
            .prepare('UPDATE user_sync SET revision = revision + 1 WHERE user_id = ?')
            .bind('user-a')
            .run();
        }
      });
      const conflictRes = await h.request('/api/answer', {
        method: 'POST',
        customDb: racedDb,
        body: JSON.stringify({
          sessionId: packCur.sessionId,
          slot: derived.nextQuestion.slot,
          answerId: crypto.randomUUID(),
          response: responseForQuestion(derived.nextQuestion, true),
        }),
      });
      assert.equal(conflictRes.status, 409);
      const unitCount = await h.rawDb
        .prepare("SELECT COUNT(*) AS c FROM unit_progress WHERE user_id = ? AND unit_type = 'vocab'")
        .bind('user-a')
        .first<{ c: number }>();
      assert.equal(unitCount?.c, 0);
      break;
    }
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: packCur.sessionId,
        slot: derived.nextQuestion.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(derived.nextQuestion, true),
      }),
    });
    assert.equal(res.status, 200);
    packCur = ((await res.json()) as AnswerResponsePayload).session;
  }
});

test('Phase 2b 리뷰 2: 전부 면제되는 팩은 출제하지 않고 revision 잠금 아래 unit_progress로 기록하며 다음 팩으로 넘어가고 기존 SRS 행을 유지한다', async (t) => {
  const base = makeContent(20);
  const packV1: VocabPack = {
    packId: 'V001',
    stage: 2,
    topic: '전부 면제 팩',
    words: [
      {
        id: 'V001-W01',
        english: 'l1word1',
        partOfSpeech: '명사',
        meaning: '1강 뜻 1',
        legacyWordId: 'L01-W01',
        collocation: 'use l1word1',
        example: { en: 'We used l1word1 yesterday.', ko: '어제 사용했다.' },
      },
      {
        id: 'V001-W02',
        english: 'l1word2',
        partOfSpeech: '명사',
        meaning: '1강 뜻 2',
        legacyWordId: 'L01-W02',
        collocation: 'use l1word2',
        example: { en: 'We used l1word2 yesterday.', ko: '어제 사용했다.' },
      },
    ],
  };
  const packV2: VocabPack = {
    packId: 'V002',
    stage: 2,
    topic: '일부 면제 팩',
    words: [
      {
        id: 'V002-W01',
        english: 'l1word3',
        partOfSpeech: '명사',
        meaning: '1강 뜻 3',
        legacyWordId: 'L01-W03',
        collocation: 'use l1word3',
        example: { en: 'We used l1word3 yesterday.', ko: '어제 사용했다.' },
      },
      {
        id: 'V002-W02',
        english: 'agenda',
        partOfSpeech: '명사',
        meaning: '안건',
        legacyWordId: null,
        collocation: 'meeting agenda',
        example: { en: 'Please check the meeting agenda.', ko: '회의 안건을 확인하세요.' },
      },
    ],
  };

  // (1) V001 전부 면제 + V002 일부 면제 -> 홈·세션 시작 모두 V001을 건너뛰고 V002의 남은 단어만 출제한다.
  {
    const h = await createTestHarness({
      content: { lessons: base.lessons, vocabPacks: [packV1, packV2] },
    });
    t.after(() => h.dispose());

    await h.rawDb.batch([
      ...Array.from({ length: 20 }, (_, i) =>
        h.rawDb
          .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
          .bind('user-a', i + 1, 1000 + i),
      ),
      h.rawDb
        .prepare(
          'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 2, 0, ?, 2)',
        )
        .bind('user-a', 'L01-W01', '2026-12-10'),
      h.rawDb
        .prepare(
          'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 4, 1, NULL, 5)',
        )
        .bind('user-a', 'L01-W02'),
      h.rawDb
        .prepare(
          'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 1, 0, ?, 1)',
        )
        .bind('user-a', 'L01-W03', '2026-12-08'),
      h.rawDb
        .prepare('INSERT INTO user_sync (user_id, revision) VALUES (?, 3)')
        .bind('user-a'),
    ]);

    const writesBeforeGet = h.metrics.rowsWritten;
    const state = (await (await h.request('/api/state')).json()) as AppStatePayload;
    assert.equal(h.metrics.rowsWritten, writesBeforeGet);
    assert.deepEqual(state.nextVocabPack, {
      packId: 'V002',
      stage: 2,
      topic: '일부 면제 팩',
      wordCount: 1,
    });

    const startRes = await h.request('/api/session', { method: 'POST' });
    assert.equal(startRes.status, 200);
    const started = (await startRes.json()) as AppStatePayload;
    assert.equal(started.session?.plan.vocabPack?.packId, 'V002');
    assert.deepEqual(started.session?.plan.vocabPack?.wordIds, ['V002-W02']);
    assert.equal(started.completedVocabPackCount, 1);

    // V001은 unit_progress에 완료 기록됐고, 기존 SRS 행은 그대로이며 V001-W* 행은 생성되지 않았다.
    const unitRows = await h.rawDb
      .prepare("SELECT unit_id, stage FROM unit_progress WHERE user_id = ? AND unit_type = 'vocab' ORDER BY unit_id ASC")
      .bind('user-a')
      .all<{ unit_id: string; stage: number }>();
    assert.deepEqual(unitRows.results, [{ unit_id: 'V001', stage: 2 }]);

    const wpRows = await h.rawDb
      .prepare('SELECT word_id, stage, mastered, next_review_day, review_count FROM word_progress WHERE user_id = ? ORDER BY word_id ASC')
      .bind('user-a')
      .all<{ word_id: string; stage: number; mastered: number; next_review_day: string | null; review_count: number }>();
    assert.deepEqual(wpRows.results, [
      { word_id: 'L01-W01', stage: 2, mastered: 0, next_review_day: '2026-12-10', review_count: 2 },
      { word_id: 'L01-W02', stage: 4, mastered: 1, next_review_day: null, review_count: 5 },
      { word_id: 'L01-W03', stage: 1, mastered: 0, next_review_day: '2026-12-08', review_count: 1 },
    ]);
  }

  // (2) 남은 팩이 전부 면제되고 복습도 없을 때: revision 충돌 시 409이고 unit_progress 미기록, 정상 요청 시 unit_progress 기록 후 session: null.
  {
    const h = await createTestHarness({
      content: { lessons: base.lessons, vocabPacks: [packV1] },
    });
    t.after(() => h.dispose());

    await h.rawDb.batch([
      ...Array.from({ length: 20 }, (_, i) =>
        h.rawDb
          .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
          .bind('user-a', i + 1, 1000 + i),
      ),
      h.rawDb
        .prepare(
          'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 2, 0, ?, 2)',
        )
        .bind('user-a', 'L01-W01', '2026-12-10'),
      h.rawDb
        .prepare(
          'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 4, 1, NULL, 5)',
        )
        .bind('user-a', 'L01-W02'),
      h.rawDb
        .prepare('INSERT INTO user_sync (user_id, revision) VALUES (?, 5)')
        .bind('user-a'),
    ]);

    const state = (await (await h.request('/api/state')).json()) as AppStatePayload;
    assert.equal(state.nextVocabPack, null);

    // revision 충돌 시 409를 반환하고 unit_progress를 쓰지 않는다.
    const racedDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        await h.rawDb
          .prepare('UPDATE user_sync SET revision = revision + 1 WHERE user_id = ?')
          .bind('user-a')
          .run();
      }
    });
    const conflictRes = await h.request('/api/session', { method: 'POST', customDb: racedDb });
    assert.equal(conflictRes.status, 409);
    const unitsAfterConflict = await h.rawDb
      .prepare("SELECT unit_id FROM unit_progress WHERE user_id = ? AND unit_type = 'vocab'")
      .bind('user-a')
      .all<{ unit_id: string }>();
    assert.deepEqual(unitsAfterConflict.results, []);

    // 정상 요청 시 V001을 unit_progress 완료로 기록하고 빈 세션을 만들지 않는다.
    const okRes = await h.request('/api/session', { method: 'POST' });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as AppStatePayload;
    assert.equal(okBody.session, null);
    assert.equal(okBody.nextVocabPack, null);
    assert.equal(okBody.completedVocabPackCount, 1);

    const unitsAfterOk = await h.rawDb
      .prepare("SELECT unit_id, stage FROM unit_progress WHERE user_id = ? AND unit_type = 'vocab'")
      .bind('user-a')
      .all<{ unit_id: string; stage: number }>();
    assert.deepEqual(unitsAfterOk.results, [{ unit_id: 'V001', stage: 2 }]);
  }
});

test('Phase 2b 리뷰 3: 단어 팩은 마무리 도중 만료되면 완료되지 않아 같은 팩이 다시 출제되고, 기존 1~20강 완료 시점은 유지된다', async (t) => {
  const base = makeContent(20);
  const v001 = makeVocabPackFixture('V001', 2, 1, 'approved');
  const v002 = makeVocabPackFixture('V002', 2, 1, 'approved');
  const content: ContentData = {
    lessons: base.lessons,
    vocabPacks: [
      { packId: v001.packId, stage: v001.stage, topic: v001.topic, words: v001.words as unknown as Word[] },
      { packId: v002.packId, stage: v002.stage, topic: v002.topic, words: v002.words as unknown as Word[] },
    ],
  };

  // (1) 단어 팩: 1차 오답 후 마무리 전에 만료 -> unit_progress 미기록, 다음 날 V001이 다시 출제됨
  {
    const h = await createTestHarness({ content });
    t.after(() => h.dispose());

    await h.rawDb.batch(
      Array.from({ length: 20 }, (_, i) =>
        h.rawDb
          .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
          .bind('user-a', i + 1, 1000 + i),
      ),
    );

    const start1 = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    const sess1 = start1.session!;
    assert.equal(sess1.plan.vocabPack?.packId, 'V001');
    const q1 = sess1.plan.steps.find(isQuestion)!;

    const wrongRes = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: sess1.sessionId,
        slot: q1.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q1, false),
      }),
    });
    assert.equal(wrongRes.status, 200);
    const wrongBody = (await wrongRes.json()) as AnswerResponsePayload;
    assert.equal(wrongBody.session.status, 'active');
    assert.equal(wrongBody.session.lessonCompletedAt, null);

    // 다음 날 자정 + 6시간 이상 경과해 세션 만료
    h.setNow(Date.UTC(2026, 11, 2, 1, 0, 0));
    const unitRows = await h.rawDb
      .prepare("SELECT unit_id FROM unit_progress WHERE user_id = ? AND unit_type = 'vocab'")
      .bind('user-a')
      .all<{ unit_id: string }>();
    assert.deepEqual(unitRows.results, []);

    const start2 = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    assert.equal(start2.session?.plan.vocabPack?.packId, 'V001');
    assert.notEqual(start2.session?.sessionId, sess1.sessionId);
  }

  // (2) 기존 1~20강: 마지막 문장 1차 오답으로 마무리가 남아 있어도 lesson_progress는 기존처럼 라운드 0 종료 시점에 기록된다.
  {
    const h = await createTestHarness({ content });
    t.after(() => h.dispose());

    const started = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    let sess = started.session!;
    const round0Questions = sess.plan.steps.filter(isQuestion);
    for (let i = 0; i < round0Questions.length; i++) {
      const q = round0Questions[i];
      const isLast = i === round0Questions.length - 1;
      // 마지막 문항은 확실한 오답을 보낸다(2타일 문장은 shuffleTiles가 오답 순서를 보장하므로 q.tiles 그대로 제출).
      const response = isLast
        ? q.kind === 'sentence'
          ? q.tiles.map((tile) => tile.id)
          : responseForQuestion(q, false)
        : responseForQuestion(q, true);
      const res = await h.request('/api/answer', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: sess.sessionId,
          slot: q.slot,
          answerId: crypto.randomUUID(),
          response,
        }),
      });
      assert.equal(res.status, 200);
      const ansBody = (await res.json()) as AnswerResponsePayload;
      assert.equal(ansBody.correct, !isLast);
      sess = ansBody.session;
    }
    assert.equal(sess.status, 'active');
    assert(sess.lessonCompletedAt !== null);
    const lessonRow = await h.rawDb
      .prepare('SELECT lesson_number FROM lesson_progress WHERE user_id = ?')
      .bind('user-a')
      .all<{ lesson_number: number }>();
    assert.deepEqual(lessonRow.results, [{ lesson_number: 1 }]);
  }
});

test('Phase 2b 리뷰 4: 마지막 답 커밋 직후 추가 조회 실패 및 삭제 경합에서도 500 없이 일관된 완료 응답을 반환한다', async (t) => {
  const base = makeContent(20);
  const v001 = makeVocabPackFixture('V001', 2, 1, 'approved');
  const packV2: VocabPack = {
    packId: 'V002',
    stage: 2,
    topic: '면제 단어 포함 다음 팩',
    words: [
      {
        id: 'V002-W01',
        english: 'l1word1',
        partOfSpeech: '명사',
        meaning: '1강 뜻 1',
        legacyWordId: 'L01-W01',
        collocation: 'use l1word1',
        example: { en: 'We used l1word1 today.', ko: '오늘 사용했다.' },
      },
      {
        id: 'V002-W02',
        english: 'deadline',
        partOfSpeech: '명사',
        meaning: '마감일',
        legacyWordId: null,
        collocation: 'meet a deadline',
        example: { en: 'We will meet the deadline tomorrow.', ko: '내일 마감일을 지킬 것이다.' },
      },
    ],
  };
  const content: ContentData = {
    lessons: base.lessons,
    vocabPacks: [
      { packId: v001.packId, stage: v001.stage, topic: v001.topic, words: v001.words as unknown as Word[] },
      packV2,
    ],
  };

  async function setupReadyV1Session(h: Awaited<ReturnType<typeof createTestHarness>>) {
    await h.rawDb.batch([
      ...Array.from({ length: 20 }, (_, i) =>
        h.rawDb
          .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
          .bind('user-a', i + 1, 1000 + i),
      ),
      h.rawDb
        .prepare(
          'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 2, 0, ?, 2)',
        )
        .bind('user-a', 'L01-W01', '2026-12-10'),
    ]);
    const started = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    return started.session!;
  }

  // (1) 커밋 배치 이후 어떤 DB 조회가 호출되더라도 실패하도록 주입 -> 추가 조회 자체가 없으므로 200 성공
  {
    const h = await createTestHarness({ content });
    t.after(() => h.dispose());
    const sess = await setupReadyV1Session(h);
    const q = sess.plan.steps.find(isQuestion)!;

    let rawBatchCount = 0;
    let rawCommitDone = false;
    const strictPostCommitDb: D1Database = {
      prepare(sql: string) {
        if (rawCommitDone) {
          throw new Error('post-commit read failure');
        }
        return h.rawDb.prepare(sql);
      },
      async batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]) {
        if (rawCommitDone) {
          throw new Error('post-commit batch failure');
        }
        rawBatchCount++;
        const res = await h.rawDb.batch<T>(statements);
        if (rawBatchCount === 2) {
          rawCommitDone = true;
        }
        return res;
      },
      exec(sql: string) {
        if (rawCommitDone) throw new Error('post-commit exec failure');
        return h.rawDb.exec(sql);
      },
    };

    const ansRes = await h.request('/api/answer', {
      method: 'POST',
      customDb: strictPostCommitDb,
      body: JSON.stringify({
        sessionId: sess.sessionId,
        slot: q.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q, true),
      }),
    });
    assert.equal(ansRes.status, 200);
    assert.equal(rawBatchCount, 2);
    const body = (await ansRes.json()) as AnswerResponsePayload;
    assert.equal(body.session.status, 'completed');
    assert.equal(body.completedState?.completedVocabPackCount, 1);
    assert.deepEqual(body.completedState?.nextVocabPack, {
      packId: 'V002',
      stage: 2,
      topic: '면제 단어 포함 다음 팩',
      wordCount: 1,
    });
  }

  // (2) 커밋 배치 직후 동시 삭제가 모든 테이블을 지워도 완료 응답 스냅샷과 면제 단어 수가 일관된다.
  {
    const h = await createTestHarness({ content });
    t.after(() => h.dispose());
    const sess = await setupReadyV1Session(h);
    const q = sess.plan.steps.find(isQuestion)!;

    let batchCount = 0;
    const deleteAfterCommitDb: D1Database = {
      prepare: (sql) => h.rawDb.prepare(sql),
      exec: (sql) => h.rawDb.exec(sql),
      async batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]) {
        batchCount++;
        const res = await h.rawDb.batch<T>(statements);
        if (batchCount === 2) {
          // 커밋 직후 다른 요청이 계정의 모든 기록을 삭제하는 경합 재현
          await h.rawDb.batch([
            h.rawDb.prepare('DELETE FROM answers WHERE user_id = ?').bind('user-a'),
            h.rawDb.prepare('DELETE FROM sessions WHERE user_id = ?').bind('user-a'),
            h.rawDb.prepare('DELETE FROM unit_progress WHERE user_id = ?').bind('user-a'),
            h.rawDb.prepare('DELETE FROM word_progress WHERE user_id = ?').bind('user-a'),
            h.rawDb.prepare('DELETE FROM lesson_progress WHERE user_id = ?').bind('user-a'),
          ]);
        }
        return res;
      },
    };

    const ansRes = await h.request('/api/answer', {
      method: 'POST',
      customDb: deleteAfterCommitDb,
      body: JSON.stringify({
        sessionId: sess.sessionId,
        slot: q.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q, true),
      }),
    });
    assert.equal(ansRes.status, 200);
    const body = (await ansRes.json()) as AnswerResponsePayload;
    assert.equal(body.session.status, 'completed');
    assert.equal(body.completedState?.completedLessonCount, 20);
    assert.equal(body.completedState?.completedVocabPackCount, 1);
    assert.deepEqual(body.completedState?.nextVocabPack, {
      packId: 'V002',
      stage: 2,
      topic: '면제 단어 포함 다음 팩',
      wordCount: 1,
    });
  }
});

test('Phase 2b 리뷰 5: 공개된 강의가 19개뿐이거나 1~20강 중 미완료가 있으면 홈과 세션 시작 모두 단어 팩을 열지 않는다', async (t) => {
  const v001 = makeVocabPackFixture('V001', 2, 5, 'approved');
  const vocabPacks: VocabPack[] = [
    { packId: v001.packId, stage: v001.stage, topic: v001.topic, words: v001.words as unknown as Word[] },
  ];

  // (1) 공개된 강의가 1~19강뿐이고 사용자가 1~19강을 마쳐도 20강 미완료이므로 단어 팩이 열리지 않는다.
  {
    const base19 = makeContent(19);
    const h = await createTestHarness({
      content: { lessons: base19.lessons, vocabPacks },
    });
    t.after(() => h.dispose());

    await h.rawDb.batch(
      Array.from({ length: 19 }, (_, i) =>
        h.rawDb
          .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
          .bind('user-a', i + 1, 1000 + i),
      ),
    );

    const state = (await (await h.request('/api/state')).json()) as AppStatePayload;
    assert.equal(state.completedLessonCount, 19);
    assert.equal(state.nextLesson, null);
    assert.equal(state.nextVocabPack, null);
    assert.equal(state.nextLessonSkippedByReviews, false);

    const started = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    assert.equal(started.session, null);
    assert.equal(started.nextVocabPack, null);

    // 복습 단어가 있어도 복습 전용 세션만 열리고 단어 팩은 포함되지 않는다.
    await h.rawDb
      .prepare(
        'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)',
      )
      .bind('user-a', 'L01-W01', '2026-12-01')
      .run();
    const reviewStart = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    assert(reviewStart.session);
    assert.equal(reviewStart.session.plan.lesson, null);
    assert.equal(reviewStart.session.plan.vocabPack, null);
    assert.equal(reviewStart.session.plan.steps.length, 1);
    assert.equal(reviewStart.session.plan.steps[0].kind, 'review');
  }

  // (2) 1~19강 + 21강(총 20행이지만 20강 누락)일 때도 팩을 열지 않고 20강을 진행한다.
  {
    const base20 = makeContent(20);
    const h = await createTestHarness({
      content: { lessons: base20.lessons, vocabPacks },
    });
    t.after(() => h.dispose());

    await h.rawDb.batch([
      ...Array.from({ length: 19 }, (_, i) =>
        h.rawDb
          .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
          .bind('user-a', i + 1, 1000 + i),
      ),
      h.rawDb
        .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
        .bind('user-a', 21, 2000),
    ]);

    const state = (await (await h.request('/api/state')).json()) as AppStatePayload;
    assert.equal(state.nextLesson?.number, 20);
    assert.equal(state.nextVocabPack, null);

    const started = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    assert.equal(started.session?.plan.lesson?.number, 20);
    assert.equal(started.session?.plan.vocabPack, null);
  }
});

test('Phase 2b 리뷰 7: 1~20강 세션은 승인된 단어 팩이 있어도 팩 단어를 오답 후보로 쓰지 않고 같은 난수에서 f1fb654와 같은 계획을 만든다', async (t) => {
  const base = makeContent(20);
  const v001 = makeVocabPackFixture('V001', 2, 20, 'approved');
  const v002 = makeVocabPackFixture('V002', 3, 20, 'approved');
  const vocabPacks: VocabPack[] = [
    { packId: v001.packId, stage: v001.stage, topic: v001.topic, words: v001.words as unknown as Word[] },
    { packId: v002.packId, stage: v002.stage, topic: v002.topic, words: v002.words as unknown as Word[] },
  ];

  async function startLesson2WithScarceReview(content: ContentData) {
    const h = await createTestHarness({ content });
    t.after(() => h.dispose());
    // 1강만 완료하고 복습·학습 이력 단어가 1개뿐이어서 reviewWordOptions가 allWords 폴백을 반드시 타는 상황
    await h.rawDb.batch([
      h.rawDb
        .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
        .bind('user-a', 1, 1000),
      h.rawDb
        .prepare(
          'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0)',
        )
        .bind('user-a', 'L01-W01', '2026-12-01'),
    ]);
    const started = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    return started.session!;
  }

  const sessWithoutPacks = await startLesson2WithScarceReview({ lessons: base.lessons });
  const sessWithPacks = await startLesson2WithScarceReview({ lessons: base.lessons, vocabPacks });

  // 같은 난수에서 1~20강 세션의 단계·보기·마무리 재출제가 팩 유무와 무관하게 완전히 같고 f1fb654 고정 기대값과 일치한다.
  assert.deepEqual(sessWithPacks.plan.steps, sessWithoutPacks.plan.steps);
  assert.deepEqual(sessWithPacks.plan.retries, sessWithoutPacks.plan.retries);
  assert.equal(sessWithPacks.plan.lesson?.number, 2);
  assert.equal(sessWithPacks.plan.vocabPack, null);
  const firstReviewStep = sessWithPacks.plan.steps[0];
  assert.equal(firstReviewStep.kind, 'review');
  assert.deepEqual(firstReviewStep.options, ['10강 뜻 3', '16강 뜻 2', '11강 뜻 9', '1강 뜻 1']);

  // 어떤 복습·단어 문항 및 마무리 보기에도 단어 팩 단어(팩1 뜻 / 팩2 뜻)가 섞이지 않는다.
  const packMeanings = new Set(vocabPacks.flatMap((p) => p.words.map((w) => w.meaning)));
  const packEnglish = new Set(vocabPacks.flatMap((p) => p.words.map((w) => w.english)));
  const allQuestions: Question[] = [
    ...sessWithPacks.plan.steps.filter(isQuestion),
    ...Object.values(sessWithPacks.plan.retries).flat(),
  ];
  for (const q of allQuestions) {
    if (q.kind === 'review' || q.kind === 'word') {
      for (const opt of q.options) {
        assert.equal(packMeanings.has(opt), false, `팩 뜻이 1~20강 보기에 섞임: ${opt}`);
        assert.equal(packEnglish.has(opt), false, `팩 영어가 1~20강 보기에 섞임: ${opt}`);
      }
    }
  }
});

test('Phase 2b 2차 리뷰 2: 자정을 넘겨 단어 팩 마무리를 제출하면 새 단어의 첫 복습일이 완료일 다음 날로 계산되어 완료 당일 복습에 나오지 않는다', async (t) => {
  const base = makeContent(20);
  const v001 = makeVocabPackFixture('V001', 2, 1, 'approved');
  const content: ContentData = {
    lessons: base.lessons,
    vocabPacks: [
      { packId: v001.packId, stage: v001.stage, topic: v001.topic, words: v001.words as unknown as Word[] },
    ],
  };

  // KST 2026-12-01 23:59:00 = UTC 2026-12-01 14:59:00
  const kst2359 = Date.UTC(2026, 11, 1, 14, 59, 0);
  // KST 2026-12-02 00:01:00 = UTC 2026-12-01 15:01:00
  const kst0001 = Date.UTC(2026, 11, 1, 15, 1, 0);
  // KST 2026-12-03 09:00:00 = UTC 2026-12-03 00:00:00
  const kstNextDay = Date.UTC(2026, 11, 3, 0, 0, 0);

  const h = await createTestHarness({ content, initialNow: kst2359 });
  t.after(() => h.dispose());

  await h.rawDb.batch(
    Array.from({ length: 20 }, (_, i) =>
      h.rawDb
        .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
        .bind('user-a', i + 1, 1000 + i),
    ),
  );

  const started = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
  const sess = started.session!;
  assert.equal(sess.day, '2026-12-01');
  assert.equal(sess.plan.vocabPack?.packId, 'V001');

  // KST 23:59 첫 풀이: 오답을 제출해 마무리(라운드 1)로 진입
  const q1 = sess.plan.steps.find(isQuestion)!;
  const wrongRes = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: sess.sessionId,
      slot: q1.slot,
      answerId: crypto.randomUUID(),
      response: responseForQuestion(q1, false),
    }),
  });
  assert.equal(wrongRes.status, 200);
  const wrongBody = (await wrongRes.json()) as AnswerResponsePayload;
  assert.equal(wrongBody.session.status, 'active');
  assert.equal(wrongBody.session.lessonCompletedAt, null);

  // KST 00:01 마무리 제출로 팩 완료
  h.setNow(kst0001);
  const retryQ = deriveSessionProgress(wrongBody.session.plan, wrongBody.session.answers).nextQuestion!;
  const rightRes = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: sess.sessionId,
      slot: retryQ.slot,
      answerId: crypto.randomUUID(),
      response: responseForQuestion(retryQ, true),
    }),
  });
  assert.equal(rightRes.status, 200);
  const rightBody = (await rightRes.json()) as AnswerResponsePayload;
  assert.equal(rightBody.session.status, 'completed');
  assert.equal(rightBody.completedState?.today, '2026-12-02');
  assert.equal(rightBody.completedState?.dueReviewCount, 0);
  assert.equal(rightBody.completedState?.totalDueReviewCount, 0);

  const wpRows = await h.rawDb
    .prepare('SELECT word_id, next_review_day FROM word_progress WHERE user_id = ? ORDER BY word_id ASC')
    .bind('user-a')
    .all<{ word_id: string; next_review_day: string | null }>();
  assert.deepEqual(wpRows.results, [{ word_id: 'V001-W01', next_review_day: '2026-12-03' }]);

  const stateSameDay = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(stateSameDay.today, '2026-12-02');
  assert.equal(stateSameDay.dueReviewCount, 0);
  assert.equal(stateSameDay.totalDueReviewCount, 0);
  assert.equal(stateSameDay.nextReview?.day, '2026-12-03');

  // 완료일 다음 날(2026-12-03)에는 정상적으로 복습 대상에 포함된다.
  h.setNow(kstNextDay);
  const stateNextDay = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(stateNextDay.today, '2026-12-03');
  assert.equal(stateNextDay.dueReviewCount, 1);
  assert.equal(stateNextDay.totalDueReviewCount, 1);
});

test('Phase 2b 2차 리뷰 3: 완료한 팩 중 일부가 공개 목록에서 빠져도 완료 이력은 유지하고 화면 완료 팩 수는 공개된 팩 ID와 일치하는 건만 센다', async (t) => {
  const base = makeContent(20);
  const v001 = makeVocabPackFixture('V001', 2, 1, 'approved');
  // V001, V002를 모두 완료한 뒤 V002가 부분 승인으로 공개 목록에서 빠진 상태
  const content: ContentData = {
    lessons: base.lessons,
    vocabPacks: [
      { packId: v001.packId, stage: v001.stage, topic: v001.topic, words: v001.words as unknown as Word[] },
    ],
  };

  const h = await createTestHarness({ content });
  t.after(() => h.dispose());

  await h.rawDb.batch([
    ...Array.from({ length: 20 }, (_, i) =>
      h.rawDb
        .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
        .bind('user-a', i + 1, 1000 + i),
    ),
    h.rawDb
      .prepare("INSERT INTO unit_progress (user_id, unit_type, unit_id, stage, completed_at) VALUES (?, 'vocab', 'V001', 2, 2000)")
      .bind('user-a'),
    h.rawDb
      .prepare("INSERT INTO unit_progress (user_id, unit_type, unit_id, stage, completed_at) VALUES (?, 'vocab', 'V002', 2, 2001)")
      .bind('user-a'),
  ]);

  const state = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(state.completedVocabPackCount, 1);
  assert.equal(state.totalVocabPackCount, 1);

  // DB 완료 이력은 삭제되지 않고 그대로 보존된다.
  const unitRows = await h.rawDb
    .prepare("SELECT unit_id FROM unit_progress WHERE user_id = ? AND unit_type = 'vocab' ORDER BY unit_id ASC")
    .bind('user-a')
    .all<{ unit_id: string }>();
  assert.deepEqual(
    unitRows.results.map((r) => r.unit_id),
    ['V001', 'V002'],
  );
});

async function exportPrivateFixtureToTemp(
  t: { after: (fn: () => Promise<void> | void) => void },
  mutatePrivateDir?: (privDir: string) => Promise<void>,
) {
  const workDir = await mkdtemp(join(ROOT, 'test', 'tmp-phase3a-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const privDir = join(workDir, 'private');
  await cp(join(ROOT, 'content'), join(workDir, 'content'), { recursive: true });
  await cp(join(ROOT, 'test', 'fixtures', 'content-private'), privDir, { recursive: true });
  if (mutatePrivateDir) {
    await mutatePrivateDir(privDir);
  }
  const loaded = await loadAllContent(workDir, { EB_CONTENT_DIR: privDir });
  const validated = validateAllContent(loaded.lessonFiles, loaded.privateData);
  assert.deepEqual(validated.errors, []);
  const exp = await exportContent(workDir, validated);
  assert.equal(exp.count, 20);

  const rawContent = JSON.parse(await readFile(join(workDir, 'dist', 'content.json'), 'utf8')) as {
    lessons: Lesson[];
  };
  const rawWorkerIndex = JSON.parse(
    await readFile(join(workDir, 'dist', 'worker-index.json'), 'utf8'),
  ) as {
    vocab: (VocabPack & { chunk?: string })[];
    grammar: GrammarUnitIndex[];
    reading: {
      part6: Omit<ReadingSetIndex, 'part'>[];
      part7: Omit<ReadingSetIndex, 'part'>[];
    };
  };

  const readingSets: ReadingSetIndex[] = [
    ...rawWorkerIndex.reading.part6.map((entry) => ({ ...entry, part: 6 as const })),
    ...rawWorkerIndex.reading.part7.map((entry) => ({ ...entry, part: 7 as const })),
  ];
  const content: ContentData = {
    lessons: rawContent.lessons,
    vocabPacks: rawWorkerIndex.vocab.map(({ packId, stage, topic, words }) => ({
      packId,
      stage,
      topic,
      words,
    })),
    grammarUnits: rawWorkerIndex.grammar,
    readingSets,
  };
  const answerKey = new Map<string, number>();
  for (const unit of content.grammarUnits ?? []) {
    for (const q of unit.questions) answerKey.set(q.id, q.answerIndex);
  }
  for (const set of content.readingSets ?? []) {
    for (const q of set.questions) answerKey.set(q.id, q.answerIndex);
  }
  return { workDir, content, answerKey };
}

async function seedCompletedCoreLessons(db: D1Database, userId = 'user-a') {
  await db.batch(
    Array.from({ length: 20 }, (_, i) =>
      db
        .prepare('INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)')
        .bind(userId, i + 1, 1000 + i),
    ),
  );
}

test('Phase 3a: fixture 문법 세션(G01→G02 카드·서버 채점·완료·unit_progress)과 독해 세션(Part 6·Part 7 이중 지문 순서·근거 데이터·정답 사전 미노출)', async (t) => {
  const { workDir, content, answerKey } = await exportPrivateFixtureToTemp(t);

  // 정적 청크에 answerIndex가 없고, 지문·근거·해설·번역은 포함돼 있는지 검증
  const grammarChunk = JSON.parse(
    await readFile(join(workDir, 'build', 'content', 'grammar', 'stage2.json'), 'utf8'),
  ) as GrammarChunkPayload;
  assert.equal(JSON.stringify(grammarChunk).includes('answerIndex'), false);
  assert.deepEqual(
    grammarChunk.units.map((u) => u.unitId),
    ['G01', 'G02'],
  );

  const r6Stage2 = JSON.parse(
    await readFile(join(workDir, 'build', 'content', 'reading', 'part6-stage2.json'), 'utf8'),
  ) as ReadingChunkPayload;
  const r7Stage4 = JSON.parse(
    await readFile(join(workDir, 'build', 'content', 'reading', 'part7-stage4.json'), 'utf8'),
  ) as ReadingChunkPayload;
  assert.equal(JSON.stringify(r6Stage2).includes('answerIndex'), false);
  assert.equal(JSON.stringify(r7Stage4).includes('answerIndex'), false);

  const h = await createTestHarness({ content });
  t.after(() => h.dispose());

  // 20강 완료 전에는 문법·독해가 열리지 않고 mode='grammar' 요청도 새 세션을 만들지 않는다.
  const preState = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(preState.nextGrammarUnit, null);
  assert.equal(preState.nextReadingSet, null);
  const preGrammarStart = (await (
    await h.request('/api/session', { method: 'POST', body: JSON.stringify({ mode: 'grammar' }) })
  ).json()) as AppStatePayload;
  assert.equal(preGrammarStart.session, null);

  // 20강 완료 후 홈 상태: 단어 팩 V001, 문법 G01, 독해 R6-001(stage 2 -> part6) 노출
  await seedCompletedCoreLessons(h.rawDb);
  const stateRes = await h.request('/api/state');
  const stateText = await stateRes.text();
  assert.equal(stateText.includes('answerIndex'), false, '답 제출 전 /api/state 응답에 정답이 있으면 안 된다');
  const state = JSON.parse(stateText) as AppStatePayload;
  assert.equal(state.nextVocabPack?.packId, 'V001');
  assert.equal(state.nextGrammarUnit?.unitId, 'G01');
  assert.equal(state.totalGrammarUnitCount, 2);
  assert.equal(state.nextReadingSet?.setId, 'R6-001');
  assert.equal(state.totalReadingSetCount, 4);

  // 1) 문법 G01 시작: 응답 텍스트에 answerIndex 없음, 개념 카드 → 4문항 순서
  const g1StartRes = await h.request('/api/session', {
    method: 'POST',
    body: JSON.stringify({ mode: 'grammar' }),
  });
  assert.equal(g1StartRes.status, 200);
  const g1StartText = await g1StartRes.text();
  assert.equal(g1StartText.includes('answerIndex'), false, '답 제출 전 /api/session 응답에 정답이 있으면 안 된다');
  const g1Start = JSON.parse(g1StartText) as AppStatePayload;
  const g1Session = g1Start.session!;
  assert.equal(g1Session.plan.planVersion, 3);
  assert.equal(g1Session.plan.grammarUnit?.unitId, 'G01');
  assert.deepEqual(
    g1Session.plan.steps.map((s) => s.kind),
    ['grammar-card', 'grammar-question', 'grammar-question', 'grammar-question', 'grammar-question'],
  );

  // G01 4문항을 서버 색인으로 채점하며 완료 -> unit_progress('grammar', 'G01', 2) 기록 & 다음 단원 G02
  let curSession = g1Session;
  let lastCompletedState: AppStatePayload | null = null;
  while (true) {
    const derived = deriveSessionProgress(curSession.plan, curSession.answers);
    if (derived.completed) break;
    const q = derived.nextQuestion!;
    assert.equal(q.kind, 'grammar-question');
    h.advance(2_000);
    const ansRes = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: curSession.sessionId,
        slot: derived.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q, true, answerKey),
      }),
    });
    assert.equal(ansRes.status, 200);
    const ansBody = (await ansRes.json()) as AnswerResponsePayload;
    assert.equal(ansBody.correct, true);
    assert.equal(ansBody.correctIndex, answerKey.get(q.questionId));
    curSession = ansBody.session;
    lastCompletedState = ansBody.completedState;
  }
  assert.equal(curSession.status, 'completed');
  assert.equal(lastCompletedState?.completedGrammarUnitCount, 1);
  assert.equal(lastCompletedState?.nextGrammarUnit?.unitId, 'G02');

  const gUnitRows = await h.rawDb
    .prepare("SELECT unit_type, unit_id, stage FROM unit_progress WHERE user_id = ? AND unit_type = 'grammar'")
    .bind('user-a')
    .all<{ unit_type: string; unit_id: string; stage: number }>();
  assert.deepEqual(gUnitRows.results, [{ unit_type: 'grammar', unit_id: 'G01', stage: 2 }]);

  // 다음 문법 단원 G02 시작 확인
  const g2Start = (await (
    await h.request('/api/session', { method: 'POST', body: JSON.stringify({ mode: 'grammar' }) })
  ).json()) as AppStatePayload;
  assert.equal(g2Start.session?.plan.grammarUnit?.unitId, 'G02');
  // G02 완료
  curSession = g2Start.session!;
  while (true) {
    const derived = deriveSessionProgress(curSession.plan, curSession.answers);
    if (derived.completed) break;
    const q = derived.nextQuestion!;
    h.advance(2_000);
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: curSession.sessionId,
        slot: derived.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q, true, answerKey),
      }),
    });
    curSession = ((await res.json()) as AnswerResponsePayload).session;
  }

  // 2) 독해 세션: stage → part6/part7 → setId 순서(R6-001 → R6-002 → R7-001 → R7-002)로 완료
  const expectedReadingOrder: { setId: string; part: 6 | 7; stage: number }[] = [
    { setId: 'R6-001', part: 6, stage: 2 },
    { setId: 'R6-002', part: 6, stage: 3 },
    { setId: 'R7-001', part: 7, stage: 3 },
    { setId: 'R7-002', part: 7, stage: 4 },
  ];

  for (const expected of expectedReadingOrder) {
    const rStartRes = await h.request('/api/session', {
      method: 'POST',
      body: JSON.stringify({ mode: 'reading' }),
    });
    const rStartText = await rStartRes.text();
    assert.equal(rStartText.includes('answerIndex'), false);
    const rStart = JSON.parse(rStartText) as AppStatePayload;
    const rSession = rStart.session!;
    assert.equal(rSession.plan.planVersion, 3);
    assert.equal(rSession.plan.readingSet?.setId, expected.setId);
    assert.equal(rSession.plan.readingSet?.part, expected.part);
    assert.equal(rSession.plan.readingSet?.stage, expected.stage);

    curSession = rSession;
    while (true) {
      const derived = deriveSessionProgress(curSession.plan, curSession.answers);
      if (derived.completed) break;
      const q = derived.nextQuestion!;
      assert.equal(q.kind, 'reading-question');
      h.advance(2_000);
      const ansRes = await h.request('/api/answer', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: curSession.sessionId,
          slot: derived.expectedSlot,
          answerId: crypto.randomUUID(),
          response: responseForQuestion(q, true, answerKey),
        }),
      });
      assert.equal(ansRes.status, 200);
      const ansBody = (await ansRes.json()) as AnswerResponsePayload;
      assert.equal(ansBody.correct, true);
      assert.equal(ansBody.correctIndex, answerKey.get(q.questionId));
      curSession = ansBody.session;
    }
    assert.equal(curSession.status, 'completed');
  }

  // R7-002 이중 지문 정적 청크의 evidenceQuotes가 두 지문에 정확히 강조 매칭되는지 검증
  const r702Set = r7Stage4.sets.find((s) => s.setId === 'R7-002')!;
  assert.equal(r702Set.passages.length, 2);
  const q3 = r702Set.questions.find((q) => q.id === 'R7-002-Q03')!;
  const p1Highlight = buildPassageEvidenceSegments(r702Set.passages[0].body, 0, q3.evidenceQuotes ?? []);
  const p2Highlight = buildPassageEvidenceSegments(r702Set.passages[1].body, 1, q3.evidenceQuotes ?? []);
  assert.equal(p1Highlight.some((seg) => seg.highlighted && seg.text.includes('4 black toner cartridges')), true);
  assert.equal(p2Highlight.some((seg) => seg.highlighted && seg.text.includes('temporarily out of stock')), true);

  const rUnitRows = await h.rawDb
    .prepare("SELECT unit_type, unit_id, stage FROM unit_progress WHERE user_id = ? AND unit_type = 'reading' ORDER BY stage ASC, unit_id ASC")
    .bind('user-a')
    .all<{ unit_type: string; unit_id: string; stage: number }>();
  assert.deepEqual(rUnitRows.results, [
    { unit_type: 'reading', unit_id: 'R6-001', stage: 2 },
    { unit_type: 'reading', unit_id: 'R6-002', stage: 3 },
    { unit_type: 'reading', unit_id: 'R7-001', stage: 3 },
    { unit_type: 'reading', unit_id: 'R7-002', stage: 4 },
  ]);
});

test('Phase 3a: 문법·독해 오답 → item_progress → 다음날 복습 선출제(상한 10·독해 지문 포함) → 1→3→7→14→30일 단계 상승·mastered, export v2 및 전체 삭제', async (t) => {
  const { content, answerKey } = await exportPrivateFixtureToTemp(t);
  // Day 1: 2026-12-01 10:00 KST
  const h = await createTestHarness({ content, initialNow: Date.UTC(2026, 11, 1, 1, 0, 0) });
  t.after(() => h.dispose());
  await seedCompletedCoreLessons(h.rawDb);

  // 1) 문법 G01에서 Q01 오답, Q02~Q04 정답 -> G01-Q01만 item_progress(skill='grammar', tag='dummy-tag', review_stage=0, next_review_day='2026-12-02')
  const g1Start = (await (
    await h.request('/api/session', { method: 'POST', body: JSON.stringify({ mode: 'grammar' }) })
  ).json()) as AppStatePayload;
  let cur = g1Start.session!;
  while (true) {
    const d = deriveSessionProgress(cur.plan, cur.answers);
    if (d.completed) break;
    const q = d.nextQuestion!;
    assert.equal(q.kind, 'grammar-question');
    const makeCorrect = q.questionId !== 'G01-Q01';
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: cur.sessionId,
        slot: d.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q, makeCorrect, answerKey),
      }),
    });
    const body = (await res.json()) as AnswerResponsePayload;
    assert.equal(body.correct, makeCorrect);
    assert.equal(body.correctIndex, answerKey.get(q.questionId));
    cur = body.session;
  }

  // 독해 R6-001에서 Q02 오답 -> R6-001-Q02만 item_progress(skill='reading', tag='vocab', review_stage=0, next_review_day='2026-12-02')
  const r1Start = (await (
    await h.request('/api/session', { method: 'POST', body: JSON.stringify({ mode: 'reading' }) })
  ).json()) as AppStatePayload;
  cur = r1Start.session!;
  while (true) {
    const d = deriveSessionProgress(cur.plan, cur.answers);
    if (d.completed) break;
    const q = d.nextQuestion!;
    assert.equal(q.kind, 'reading-question');
    const makeCorrect = q.questionId !== 'R6-001-Q02';
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: cur.sessionId,
        slot: d.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q, makeCorrect, answerKey),
      }),
    });
    cur = ((await res.json()) as AnswerResponsePayload).session;
  }

  const ipDay1 = await h.rawDb
    .prepare(
      'SELECT item_id, skill, tag, attempts, correct_count, review_stage, mastered, next_review_day FROM item_progress WHERE user_id = ? ORDER BY item_id ASC',
    )
    .bind('user-a')
    .all<Record<string, unknown>>();
  assert.deepEqual(ipDay1.results, [
    {
      item_id: 'G01-Q01',
      skill: 'grammar',
      tag: 'dummy-tag',
      attempts: 1,
      correct_count: 0,
      review_stage: 0,
      mastered: 0,
      next_review_day: '2026-12-02',
    },
    {
      item_id: 'R6-001-Q02',
      skill: 'reading',
      tag: 'vocab',
      attempts: 1,
      correct_count: 0,
      review_stage: 0,
      mastered: 0,
      next_review_day: '2026-12-02',
    },
  ]);

  // 2) 다음 날(2026-12-02): 문법 세션 시작 시 G01-Q01 복습 문항이 G02 개념 카드보다 먼저 출제된다.
  h.setNow(Date.UTC(2026, 11, 2, 1, 0, 0));
  const day2State = (await (await h.request('/api/state')).json()) as AppStatePayload;
  assert.equal(day2State.dueGrammarReviewCount, 1);
  assert.equal(day2State.dueReadingReviewCount, 1);

  const g2Start = (await (
    await h.request('/api/session', { method: 'POST', body: JSON.stringify({ mode: 'grammar' }) })
  ).json()) as AppStatePayload;
  cur = g2Start.session!;
  assert.equal(cur.plan.steps[0].kind, 'grammar-question');
  assert.equal(cur.plan.steps[0].isReview, true);
  assert.equal(cur.plan.steps[0].questionId, 'G01-Q01');
  assert.equal(cur.plan.steps[1].kind, 'grammar-card');

  // G01-Q01 복습 정답 + G02 전부 정답 완료 -> G01-Q01 review_stage=1, next_review_day='2026-12-05'(+3일)
  while (true) {
    const d = deriveSessionProgress(cur.plan, cur.answers);
    if (d.completed) break;
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: cur.sessionId,
        slot: d.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(d.nextQuestion!, true, answerKey),
      }),
    });
    cur = ((await res.json()) as AnswerResponsePayload).session;
  }

  // 독해 복습(R6-001-Q02)은 원래 지문(setId='R6-001', chunk='reading/part6-stage2.json') 정보와 함께 선출제된다.
  const r2Start = (await (
    await h.request('/api/session', { method: 'POST', body: JSON.stringify({ mode: 'reading' }) })
  ).json()) as AppStatePayload;
  cur = r2Start.session!;
  assert.equal(cur.plan.steps[0].kind, 'reading-question');
  assert.equal(cur.plan.steps[0].isReview, true);
  assert.equal(cur.plan.steps[0].questionId, 'R6-001-Q02');
  assert.equal(cur.plan.steps[0].setId, 'R6-001');
  assert.equal(cur.plan.steps[0].chunk, 'reading/part6-stage2.json');
  assert.equal(cur.plan.steps[1].kind, 'reading-question');
  assert.equal(cur.plan.steps[1].isReview, false);
  assert.equal(cur.plan.steps[1].setId, 'R6-002');

  while (true) {
    const d = deriveSessionProgress(cur.plan, cur.answers);
    if (d.completed) break;
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: cur.sessionId,
        slot: d.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(d.nextQuestion!, true, answerKey),
      }),
    });
    cur = ((await res.json()) as AnswerResponsePayload).session;
  }

  // 3) G01-Q01 나머지 단계(1→2→3→4→mastered: 12-05, 12-12, 12-26, 01-25) 완주 확인
  const reviewDays = [
    Date.UTC(2026, 11, 5, 1, 0, 0),  // stage 1 -> 2 (+7일: 2026-12-12)
    Date.UTC(2026, 11, 12, 1, 0, 0), // stage 2 -> 3 (+14일: 2026-12-26)
    Date.UTC(2026, 11, 26, 1, 0, 0), // stage 3 -> 4 (+30일: 2027-01-25)
    Date.UTC(2027, 0, 25, 1, 0, 0),  // stage 4 -> mastered=1, next_review_day=NULL
  ];
  for (const ts of reviewDays) {
    h.setNow(ts);
    const revStart = (await (
      await h.request('/api/session', { method: 'POST', body: JSON.stringify({ mode: 'grammar' }) })
    ).json()) as AppStatePayload;
    cur = revStart.session!;
    assert.equal(cur.plan.grammarUnit, null); // 모든 단원 완료 후 복습 전용 문법 세션
    assert.equal(cur.plan.steps.length, 1);
    const q = cur.plan.steps[0];
    assert(q.kind === 'grammar-question' && q.questionId === 'G01-Q01');
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: cur.sessionId,
        slot: q.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q, true, answerKey),
      }),
    });
    cur = ((await res.json()) as AnswerResponsePayload).session;
    assert.equal(cur.status, 'completed');
  }

  const masteredRow = await h.rawDb
    .prepare(
      'SELECT review_stage, mastered, next_review_day, attempts, correct_count FROM item_progress WHERE user_id = ? AND item_id = ?',
    )
    .bind('user-a', 'G01-Q01')
    .first<Record<string, unknown>>();
  assert.deepEqual(masteredRow, {
    review_stage: 4,
    mastered: 1,
    next_review_day: null,
    attempts: 6,
    correct_count: 5,
  });

  // 4) export v2에 grammar/reading unit_progress 및 item_progress 포함, 전체 삭제 시 깔끔히 제거됨
  const exported = (await (await h.request('/api/export')).json()) as ExportRecordsV2Payload;
  assert.equal(exported.version, 2);
  assert.equal(exported.units.some((u) => u.unitType === 'grammar' && u.unitId === 'G01'), true);
  assert.equal(exported.units.some((u) => u.unitType === 'reading' && u.unitId === 'R6-001'), true);
  assert.equal(exported.items.some((i) => i.itemId === 'G01-Q01' && i.skill === 'grammar' && i.mastered), true);
  assert.equal(exported.items.some((i) => i.itemId === 'R6-001-Q02' && i.skill === 'reading' && i.reviewStage === 1), true);

  const delRes = await h.request('/api/delete', { method: 'POST', body: USER_A_DELETE_BODY });
  assert.equal(delRes.status, 200);
  const exportedAfterDel = (await (await h.request('/api/export')).json()) as ExportRecordsV2Payload;
  assert.deepEqual(exportedAfterDel.units, []);
  assert.deepEqual(exportedAfterDel.items, []);
});

test('Phase 3a: 미승인 항목 제외, 콘텐츠 없을 때 기존 동작 유지, 진행 중인 기존 v1/v2 세션 이어하기 및 revision 잠금', async (t) => {
  // (1) 미승인 항목 제외: G02 전부 draft, R6-002 Q01 reviewed -> G01만 문법 노출, R6-002 제외
  {
    const { content } = await exportPrivateFixtureToTemp(t, async (privDir) => {
      const g02Path = join(privDir, 'grammar', 'G02.json');
      const g02 = JSON.parse(await readFile(g02Path, 'utf8'));
      for (const q of g02.questions) q.status = 'draft';
      await writeFile(g02Path, JSON.stringify(g02, null, 2));

      const r602Path = join(privDir, 'reading', 'part6', 'R6-002.json');
      const r602 = JSON.parse(await readFile(r602Path, 'utf8'));
      r602.questions[0].status = 'reviewed';
      await writeFile(r602Path, JSON.stringify(r602, null, 2));
    });
    const h = await createTestHarness({ content });
    t.after(() => h.dispose());
    await seedCompletedCoreLessons(h.rawDb);

    const state = (await (await h.request('/api/state')).json()) as AppStatePayload;
    assert.equal(state.totalGrammarUnitCount, 1);
    assert.equal(state.nextGrammarUnit?.unitId, 'G01');
    assert.equal(state.totalReadingSetCount, 3);
    assert.equal(state.nextReadingSet?.setId, 'R6-001');
  }

  // (2) 문법·독해 콘텐츠가 없을 때 기존 동작 유지 (20강 완료 계정은 단어 팩만 노출)
  {
    const base = makeContent(20);
    const v001 = makeVocabPackFixture('V001', 2, 2, 'approved');
    const h = await createTestHarness({
      content: {
        lessons: base.lessons,
        vocabPacks: [
          { packId: v001.packId, stage: v001.stage, topic: v001.topic, words: v001.words as unknown as Word[] },
        ],
      },
    });
    t.after(() => h.dispose());
    await seedCompletedCoreLessons(h.rawDb);

    const state = (await (await h.request('/api/state')).json()) as AppStatePayload;
    assert.equal(state.nextVocabPack?.packId, 'V001');
    assert.equal(state.totalGrammarUnitCount, 0);
    assert.equal(state.nextGrammarUnit, null);
    assert.equal(state.totalReadingSetCount, 0);
    assert.equal(state.nextReadingSet, null);

    // grammar/reading 요청은 세션을 만들지 않고, 기본 요청은 V001 단어 팩 세션을 연다.
    const emptyGrammar = (await (
      await h.request('/api/session', { method: 'POST', body: JSON.stringify({ mode: 'grammar' }) })
    ).json()) as AppStatePayload;
    assert.equal(emptyGrammar.session, null);

    const vocabStart = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    assert.equal(vocabStart.session?.plan.vocabPack?.packId, 'V001');
    assert.equal(vocabStart.session?.plan.planVersion, 2);
  }

  // (3) 진행 중인 기존 v1 강의 세션과 v2 단어 팩 세션 이어하기 + 문법 답안 저장 시 revision 잠금(409)
  {
    const { content, answerKey } = await exportPrivateFixtureToTemp(t);
    const h = await createTestHarness({ content });
    t.after(() => h.dispose());

    // 기존 v1 plan_json 세션 직접 삽입 (planVersion 필드 없음)
    const legacyPlanV1 = buildSessionPlan({
      reviews: [],
      lesson: content.lessons[0],
      pools: { dueWords: [], learnedWords: [], allWords: content.lessons[0].words },
      random: () => 0.3,
    });
    const rawV1Json = JSON.stringify({
      lesson: legacyPlanV1.lesson,
      steps: legacyPlanV1.steps,
      retries: legacyPlanV1.retries,
    });
    const nowMs = Date.UTC(2026, 11, 1, 1, 0, 0);
    await h.rawDb
      .prepare(
        `INSERT INTO sessions (
          user_id, session_id, day, status, version, plan_json,
          started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at
        ) VALUES (?, 'legacy-v1-sess', '2026-12-01', 'active', 0, ?, ?, ?, NULL, NULL, NULL)`,
      )
      .bind('user-a', rawV1Json, nowMs, nowMs)
      .run();

    const resumedV1 = (await (await h.request('/api/session', { method: 'POST' })).json()) as AppStatePayload;
    assert.equal(resumedV1.session?.sessionId, 'legacy-v1-sess');
    assert.equal(resumedV1.session?.plan.planVersion, 1);
    assert.equal(resumedV1.session?.plan.lesson?.number, 1);

    // v1 세션 만료 처리 후 20강 완료 + 문법 세션 시작 + revision 충돌 시 409 및 item_progress/unit_progress 미기록
    await h.rawDb
      .prepare("UPDATE sessions SET status = 'expired' WHERE user_id = ? AND session_id = 'legacy-v1-sess'")
      .bind('user-a')
      .run();
    await seedCompletedCoreLessons(h.rawDb);

    const gStart = (await (
      await h.request('/api/session', { method: 'POST', body: JSON.stringify({ mode: 'grammar' }) })
    ).json()) as AppStatePayload;
    const gSess = gStart.session!;
    const firstQ = deriveSessionProgress(gSess.plan, gSess.answers).nextQuestion!;

    const racedDb = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        await h.rawDb
          .prepare('UPDATE user_sync SET revision = revision + 1 WHERE user_id = ?')
          .bind('user-a')
          .run();
      }
    });
    const conflictRes = await h.request('/api/answer', {
      method: 'POST',
      customDb: racedDb,
      body: JSON.stringify({
        sessionId: gSess.sessionId,
        slot: firstQ.slot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(firstQ, false, answerKey),
      }),
    });
    assert.equal(conflictRes.status, 409);
    const ipCount = await h.rawDb
      .prepare('SELECT COUNT(*) AS c FROM item_progress WHERE user_id = ?')
      .bind('user-a')
      .first<{ c: number }>();
    assert.equal(ipCount?.c, 0);
  }
});

test('Phase 3a: 23:55 문법 세션 시작 → 00:05 오답 → 같은 날 06:06 재시작 후 정답 시 복습 단계·예정일이 유지된다', async (t) => {
  const { content, answerKey } = await exportPrivateFixtureToTemp(t);
  // 2026-12-01 23:55 KST = 2026-12-01 14:55 UTC
  const startMs = Date.UTC(2026, 11, 1, 14, 55, 0);
  const h = await createTestHarness({ content, initialNow: startMs });
  t.after(() => h.dispose());
  await seedCompletedCoreLessons(h.rawDb);

  const firstStart = (await (
    await h.request('/api/session', { method: 'POST', body: JSON.stringify({ mode: 'grammar' }) })
  ).json()) as AppStatePayload;
  const firstSession = firstStart.session!;
  assert.equal(firstSession.day, '2026-12-01');
  assert.equal(firstSession.plan.grammarUnit?.unitId, 'G01');

  // 2026-12-02 00:05 KST = 2026-12-01 15:05 UTC: 첫 문항 오답 -> next_review_day='2026-12-03', review_stage=0
  const wrongMs = Date.UTC(2026, 11, 1, 15, 5, 0);
  h.setNow(wrongMs);
  const firstProgress = deriveSessionProgress(firstSession.plan, firstSession.answers);
  const firstQ = firstProgress.nextQuestion!;
  assert.equal(firstQ.kind, 'grammar-question');
  assert.equal(firstQ.questionId, 'G01-Q01');
  const wrongRes = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: firstSession.sessionId,
      slot: firstProgress.expectedSlot,
      answerId: crypto.randomUUID(),
      response: responseForQuestion(firstQ, false, answerKey),
    }),
  });
  assert.equal(wrongRes.status, 200);

  // 2026-12-02 06:06 KST = 2026-12-01 21:06 UTC: 6시간 이상 경과 + 날짜 변경으로 이전 세션 만료 -> 새 문법 세션(G01) 시작 후 첫 문항 정답
  const retryMs = Date.UTC(2026, 11, 1, 21, 6, 0);
  h.setNow(retryMs);
  const secondStart = (await (
    await h.request('/api/session', { method: 'POST', body: JSON.stringify({ mode: 'grammar' }) })
  ).json()) as AppStatePayload;
  const secondSession = secondStart.session!;
  assert.notEqual(secondSession.sessionId, firstSession.sessionId);
  assert.equal(secondSession.day, '2026-12-02');
  assert.equal(secondSession.plan.grammarUnit?.unitId, 'G01');

  const secondProgress = deriveSessionProgress(secondSession.plan, secondSession.answers);
  const retryQ = secondProgress.nextQuestion!;
  assert.equal(retryQ.kind, 'grammar-question');
  assert.equal(retryQ.questionId, 'G01-Q01');
  const correctRes = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: secondSession.sessionId,
      slot: secondProgress.expectedSlot,
      answerId: crypto.randomUUID(),
      response: responseForQuestion(retryQ, true, answerKey),
    }),
  });
  assert.equal(correctRes.status, 200);

  const row = await h.rawDb
    .prepare(
      'SELECT item_id, attempts, correct_count, review_stage, mastered, next_review_day, last_answered_at FROM item_progress WHERE user_id = ? AND item_id = ?',
    )
    .bind('user-a', 'G01-Q01')
    .first<Record<string, unknown>>();
  assert.deepEqual(row, {
    item_id: 'G01-Q01',
    attempts: 2,
    correct_count: 1,
    review_stage: 0,
    mastered: 0,
    next_review_day: '2026-12-03',
    last_answered_at: retryMs,
  });

  // 예정일 당일(2026-12-03)에는 복습 정답 시 단계 0→1(+3일)로 정상 상승한다.
  // 먼저 2026-12-02 세션을 완료 처리해 둔다.
  let cur = ((await correctRes.json()) as AnswerResponsePayload).session;
  while (true) {
    const d = deriveSessionProgress(cur.plan, cur.answers);
    if (d.completed) break;
    const q = d.nextQuestion!;
    const res = await h.request('/api/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: cur.sessionId,
        slot: d.expectedSlot,
        answerId: crypto.randomUUID(),
        response: responseForQuestion(q, true, answerKey),
      }),
    });
    assert.equal(res.status, 200);
    cur = ((await res.json()) as AnswerResponsePayload).session;
  }

  // 2026-12-03 10:00 KST = 2026-12-03 01:00 UTC
  const dueMs = Date.UTC(2026, 11, 3, 1, 0, 0);
  h.setNow(dueMs);
  const dueStart = (await (
    await h.request('/api/session', { method: 'POST', body: JSON.stringify({ mode: 'grammar' }) })
  ).json()) as AppStatePayload;
  const dueSession = dueStart.session!;
  const dueProgress = deriveSessionProgress(dueSession.plan, dueSession.answers);
  const dueQ = dueProgress.nextQuestion!;
  assert.equal(dueQ.kind, 'grammar-question');
  assert.equal(dueQ.questionId, 'G01-Q01');
  const dueRes = await h.request('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: dueSession.sessionId,
      slot: dueProgress.expectedSlot,
      answerId: crypto.randomUUID(),
      response: responseForQuestion(dueQ, true, answerKey),
    }),
  });
  assert.equal(dueRes.status, 200);

  const rowAfterDue = await h.rawDb
    .prepare(
      'SELECT item_id, attempts, correct_count, review_stage, mastered, next_review_day, last_answered_at FROM item_progress WHERE user_id = ? AND item_id = ?',
    )
    .bind('user-a', 'G01-Q01')
    .first<Record<string, unknown>>();
  assert.deepEqual(rowAfterDue, {
    item_id: 'G01-Q01',
    attempts: 3,
    correct_count: 2,
    review_stage: 1,
    mastered: 0,
    next_review_day: '2026-12-06',
    last_answered_at: dueMs,
  });
});
