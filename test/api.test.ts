import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { FetchImplementation, JWK } from 'jose';
import { getPlatformProxy } from 'wrangler';
import { SIX_HOURS_MS } from '../shared/date.ts';
import { answerTiles, deriveSessionProgress, isQuestion } from '../shared/learning.ts';
import type {
  AnswerResponsePayload,
  AnswerValue,
  AppStatePayload,
  ConflictResponsePayload,
  ContentData,
  ExportRecordsPayload,
  Lesson,
  Question,
} from '../shared/types.ts';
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

function responseForQuestion(question: Question, correct: boolean): AnswerValue {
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
  const emptyBody = (await emptyRes.json()) as ExportRecordsPayload;
  assert.deepEqual(emptyBody, {
    format: 'english-basics-export',
    version: 1,
    exportedAt: '2026-12-01T01:00:00.000Z',
    sessions: [],
    answers: [],
    words: [],
    lessons: [],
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

  const parsed = JSON.parse(rawText) as ExportRecordsPayload;
  assert.equal(parsed.format, 'english-basics-export');
  assert.equal(parsed.version, 1);
  assert.equal(parsed.sessions.length, 1);
  assert.equal(parsed.sessions[0].sessionId, sA.sessionId);
  assert.equal(parsed.answers.length, 1);
  assert.equal(parsed.answers[0].slot, qA.slot);
  assert.equal(parsed.words.length, 1);
  assert.equal(parsed.lessons.length, 1);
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

  // (5) Empty state: session start read -> delete -> write => valid (equivalent to delete then start: 200 + 1 fresh session)!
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
    assert.equal(startRes.status, 200);
    const body = (await startRes.json()) as AppStatePayload;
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

    // Swap stage & review_count between L01-W01 and L01-W02 right before write batch:
    // COUNT(*) = 2, SUM(stage) = 1, SUM(review_count) = 1, SUM(mastered) = 0 — ALL IDENTICAL, ONLY CONTENT DIFFERS!
    const swapContentBeforeStart = createInterceptedDb(h.rawDb, async (batchIndex) => {
      if (batchIndex === 2) {
        await h.rawDb.batch([
          h.rawDb
            .prepare('UPDATE word_progress SET stage = 0, review_count = 0 WHERE user_id = ? AND word_id = ?')
            .bind('user-a', 'L01-W01'),
          h.rawDb
            .prepare('UPDATE word_progress SET stage = 1, review_count = 1 WHERE user_id = ? AND word_id = ?')
            .bind('user-a', 'L01-W02'),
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
