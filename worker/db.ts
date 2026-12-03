import { addDays, isSessionExpired, kstDay } from '../shared/date.ts';
import {
  buildSessionPlan,
  computeStudyDurationSeconds,
  deriveSessionProgress,
  findQuestionBySlot,
  validateAndGradeAnswer,
} from '../shared/learning.ts';
import {
  applyReviewResult,
  computeNextReview,
  indexContentWords,
  selectDueReviews,
  selectNextLesson,
  toLessonBrief,
} from '../shared/review.ts';
import type {
  AnswerRequestPayload,
  AnswerResponsePayload,
  AppStatePayload,
  ContentData,
  ExportAnswerRecord,
  ExportLessonRecord,
  ExportRecordsPayload,
  ExportSessionRecord,
  ExportWordRecord,
  SavedAnswer,
  SessionPayload,
  SessionPlan,
  SessionStatus,
  Word,
  WordProgressRecord,
} from '../shared/types.ts';
import type { D1Database, D1PreparedStatement, D1Result } from './d1.ts';

type SessionRow = {
  session_id: string;
  day: string;
  status: SessionStatus;
  version: number;
  plan_json: string;
  started_at: number;
  last_activity_at: number;
  completed_at: number | null;
  duration_seconds: number | null;
  lesson_completed_at: number | null;
};

type SessionMetaRow = {
  session_id: string;
  day: string;
  status: SessionStatus;
  version: number;
  started_at: number;
  last_activity_at: number;
  completed_at: number | null;
  lesson_completed_at: number | null;
};

type AnswerRow = {
  session_id: string;
  slot: string;
  answer_id: string;
  correct: number;
  answered_at: number;
};

type WordProgressRow = {
  word_id: string;
  stage: number;
  mastered: number;
  next_review_day: string | null;
  review_count: number;
};

type LessonProgressRow = {
  lesson_number: number;
  completed_at: number;
};

const SELECT_SESSION_COLUMNS =
  'session_id, day, status, version, plan_json, started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at';

const SELECT_SESSION_META_COLUMNS =
  'session_id, day, status, version, started_at, last_activity_at, completed_at, lesson_completed_at';

const ASSERT_WORD_PROGRESS_UPDATED_SQL =
  "INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) SELECT NULL, NULL, 0, 0, '0000-00-00', 0 WHERE changes() <> 1";

const ASSERT_WORD_PROGRESS_ABSENT_SQL =
  "INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) SELECT NULL, NULL, 0, 0, '0000-00-00', 0 WHERE EXISTS (SELECT 1 FROM word_progress WHERE user_id = ? AND word_id = ?)";

const ASSERT_SESSION_UPDATED_SQL =
  "INSERT INTO sessions (user_id, session_id, day, status, version, plan_json, started_at, last_activity_at) SELECT NULL, NULL, '0000-00-00', 'active', 0, '{}', 0, 0 WHERE changes() <> 1";

const SNAPSHOT_DIGESTS_MATCH_SQL = `(
  SELECT COALESCE(
    group_concat(
      session_id || '|' || day || '|' || status || '|' || version || '|' || started_at || '|' || last_activity_at || '|' || COALESCE(completed_at, '') || '|' || COALESCE(lesson_completed_at, ''),
      char(10)
      ORDER BY day ASC, session_id ASC
    ),
    ''
  )
  FROM sessions WHERE user_id = ?
) = ?
AND (
  SELECT COALESCE(
    group_concat(
      lesson_number || '|' || completed_at,
      char(10)
      ORDER BY lesson_number ASC
    ),
    ''
  )
  FROM lesson_progress WHERE user_id = ?
) = ?
AND (
  SELECT COALESCE(
    group_concat(
      word_id || '|' || stage || '|' || mastered || '|' || COALESCE(next_review_day, '') || '|' || review_count,
      char(10)
      ORDER BY word_id ASC
    ),
    ''
  )
  FROM word_progress WHERE user_id = ?
) = ?`;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isConstraintError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && current !== undefined; depth++) {
    const message =
      current instanceof Error
        ? current.message
        : typeof current === 'object' && 'message' in current && typeof current.message === 'string'
          ? current.message
          : typeof current === 'string'
            ? current
            : '';
    if (message.includes('SQLITE_CONSTRAINT') || message.includes('constraint failed')) {
      return true;
    }
    current =
      typeof current === 'object' && 'cause' in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return false;
}

function toWordProgress(row: WordProgressRow): WordProgressRecord {
  return {
    wordId: row.word_id,
    stage: row.stage,
    mastered: row.mastered === 1,
    nextReviewDay: row.next_review_day,
    reviewCount: row.review_count,
  };
}

function toSavedAnswer(row: AnswerRow): SavedAnswer {
  return {
    slot: row.slot,
    answerId: row.answer_id,
    correct: row.correct === 1,
    answeredAt: row.answered_at,
  };
}

function toSessionPayload(
  row: SessionRow,
  plan: SessionPlan,
  answers: SavedAnswer[],
): SessionPayload {
  return {
    sessionId: row.session_id,
    day: row.day,
    status: row.status,
    startedAt: row.started_at,
    lastActivityAt: row.last_activity_at,
    completedAt: row.completed_at,
    durationSeconds: row.duration_seconds,
    lessonCompletedAt: row.lesson_completed_at,
    plan,
    answers,
  };
}

function isRowExpired(row: SessionRow, nowMs: number): boolean {
  return isSessionExpired(
    { day: row.day, status: row.status, lastActivityAt: row.last_activity_at },
    nowMs,
  );
}

function parsePlan(planJson: string): SessionPlan {
  return JSON.parse(planJson) as SessionPlan;
}

type SnapshotData = {
  today: string;
  activeRow: SessionRow | null;
  todayLatestCompleted: SessionRow | null;
  todayCompletedLessonCount: number;
  answersBySession: Map<string, SavedAnswer[]>;
  wordProgress: WordProgressRecord[];
  lessonRows: LessonProgressRow[];
  completedLessons: Set<number>;
  allSessions: SessionMetaRow[];
};

function snapshotStatements(
  db: D1Database,
  userId: string,
  today: string,
  includeAllSessions: boolean,
): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `SELECT ${SELECT_SESSION_COLUMNS} FROM sessions WHERE user_id = ? AND (status = 'active' OR day = ?) ORDER BY COALESCE(completed_at, last_activity_at) DESC, started_at DESC, rowid DESC`,
      )
      .bind(userId, today),
    db
      .prepare(
        "SELECT session_id, slot, answer_id, correct, answered_at FROM answers WHERE user_id = ? AND session_id IN (SELECT session_id FROM sessions WHERE user_id = ? AND (status = 'active' OR day = ?)) ORDER BY answered_at ASC",
      )
      .bind(userId, userId, today),
    db
      .prepare(
        'SELECT word_id, stage, mastered, next_review_day, review_count FROM word_progress WHERE user_id = ?',
      )
      .bind(userId),
    db
      .prepare('SELECT lesson_number, completed_at FROM lesson_progress WHERE user_id = ?')
      .bind(userId),
  ];
  if (includeAllSessions) {
    stmts.push(
      db
        .prepare(
          `SELECT ${SELECT_SESSION_META_COLUMNS} FROM sessions WHERE user_id = ? ORDER BY day ASC, session_id ASC`,
        )
        .bind(userId),
    );
  }
  return stmts;
}

function parseSnapshotResults(
  results: D1Result<Record<string, unknown>>[],
  offset: number,
  today: string,
  includeAllSessions: boolean,
): SnapshotData {
  const sessionRows = results[offset].results as unknown as SessionRow[];
  const answerRows = results[offset + 1].results as unknown as AnswerRow[];
  const wordRows = results[offset + 2].results as unknown as WordProgressRow[];
  const lessonRows = results[offset + 3].results as unknown as LessonProgressRow[];
  const allSessions = includeAllSessions
    ? (results[offset + 4].results as unknown as SessionMetaRow[])
    : [];

  const answersBySession = new Map<string, SavedAnswer[]>();
  for (const row of answerRows) {
    let list = answersBySession.get(row.session_id);
    if (!list) {
      list = [];
      answersBySession.set(row.session_id, list);
    }
    list.push(toSavedAnswer(row));
  }

  const activeRow = sessionRows.find((row) => row.status === 'active') ?? null;
  const todayCompletedRows = sessionRows.filter(
    (row) => row.day === today && row.status === 'completed',
  );
  const todayLatestCompleted = todayCompletedRows[0] ?? null;
  const todayCompletedLessonCount = sessionRows.filter(
    (row) => row.day === today && row.lesson_completed_at !== null,
  ).length;

  return {
    today,
    activeRow,
    todayLatestCompleted,
    todayCompletedLessonCount,
    answersBySession,
    wordProgress: wordRows.map(toWordProgress),
    lessonRows,
    completedLessons: new Set(lessonRows.map((row) => row.lesson_number)),
    allSessions,
  };
}

async function readSnapshot(
  db: D1Database,
  userId: string,
  nowMs: number,
  includeAllSessions: boolean,
): Promise<SnapshotData> {
  const today = kstDay(nowMs);
  const results = await db.batch(snapshotStatements(db, userId, today, includeAllSessions));
  return parseSnapshotResults(results, 0, today, includeAllSessions);
}

function selectVisibleSession(snapshot: SnapshotData, nowMs: number): SessionPayload | null {
  let targetRow: SessionRow | null = null;
  if (snapshot.activeRow && !isRowExpired(snapshot.activeRow, nowMs)) {
    targetRow = snapshot.activeRow;
  } else if (snapshot.todayLatestCompleted) {
    targetRow = snapshot.todayLatestCompleted;
  }
  if (!targetRow) return null;
  const answers = snapshot.answersBySession.get(targetRow.session_id) ?? [];
  return toSessionPayload(targetRow, parsePlan(targetRow.plan_json), answers);
}

function buildAppStateFromSnapshot(
  snapshot: SnapshotData,
  content: ContentData,
  visibleSession: SessionPayload | null,
  logoutUrl: string | null,
): AppStatePayload {
  const contentWords = indexContentWords(content);
  const contentWordIds = new Set(contentWords.keys());
  const due = selectDueReviews(snapshot.wordProgress, contentWords, snapshot.today);
  const nextLessonCandidate = selectNextLesson(content.lessons, snapshot.completedLessons);
  const nextLesson =
    due.skipNewLesson || !nextLessonCandidate ? null : toLessonBrief(nextLessonCandidate);
  const deferDueToTomorrow = snapshot.todayLatestCompleted !== null && nextLesson === null;
  const nextReview = computeNextReview(
    snapshot.wordProgress,
    contentWordIds,
    snapshot.today,
    deferDueToTomorrow,
  );
  const masteredWordCount = snapshot.wordProgress.filter((wp) => wp.mastered).length;

  return {
    today: snapshot.today,
    dueReviewCount: due.selected.length,
    totalDueReviewCount: due.totalDueCount,
    nextLesson,
    nextLessonSkippedByReviews: due.skipNewLesson && nextLessonCandidate !== null,
    masteredWordCount,
    completedLessonCount: snapshot.completedLessons.size,
    totalLessonCount: content.lessons.length,
    todayCompletedLessonCount: snapshot.todayCompletedLessonCount,
    nextReview,
    session: visibleSession,
    logoutUrl,
  };
}

export async function getAppState(
  db: D1Database,
  userId: string,
  content: ContentData,
  nowMs: number,
  logoutUrl: string | null = null,
): Promise<AppStatePayload> {
  const snapshot = await readSnapshot(db, userId, nowMs, false);
  return buildAppStateFromSnapshot(
    snapshot,
    content,
    selectVisibleSession(snapshot, nowMs),
    logoutUrl,
  );
}

function sessionsContentDigest(rows: readonly SessionMetaRow[]): string {
  const sorted = [...rows].sort((a, b) => {
    const dayCmp = compareAscii(a.day, b.day);
    if (dayCmp !== 0) return dayCmp;
    return compareAscii(a.session_id, b.session_id);
  });
  return sorted
    .map(
      (r) =>
        `${r.session_id}|${r.day}|${r.status}|${r.version}|${r.started_at}|${r.last_activity_at}|${r.completed_at ?? ''}|${r.lesson_completed_at ?? ''}`,
    )
    .join('\n');
}

function lessonsContentDigest(rows: readonly LessonProgressRow[]): string {
  const sorted = [...rows].sort((a, b) => a.lesson_number - b.lesson_number);
  return sorted.map((r) => `${r.lesson_number}|${r.completed_at}`).join('\n');
}

function wordsContentDigest(rows: readonly WordProgressRecord[]): string {
  const sorted = [...rows].sort((a, b) => compareAscii(a.wordId, b.wordId));
  return sorted
    .map(
      (w) =>
        `${w.wordId}|${w.stage}|${w.mastered ? 1 : 0}|${w.nextReviewDay ?? ''}|${w.reviewCount}`,
    )
    .join('\n');
}

function snapshotChanged(before: SnapshotData, after: SnapshotData): boolean {
  return (
    sessionsContentDigest(before.allSessions) !== sessionsContentDigest(after.allSessions) ||
    lessonsContentDigest(before.lessonRows) !== lessonsContentDigest(after.lessonRows) ||
    wordsContentDigest(before.wordProgress) !== wordsContentDigest(after.wordProgress)
  );
}

export type StartSessionResult =
  | { kind: 'ok'; state: AppStatePayload }
  | { kind: 'conflict'; state: AppStatePayload };

export async function startOrResumeSession(
  db: D1Database,
  userId: string,
  content: ContentData,
  nowMs: number,
  random: () => number,
  logoutUrl: string | null = null,
): Promise<StartSessionResult> {
  const snapshot = await readSnapshot(db, userId, nowMs, true);

  // 1. If there is a live (non-expired) active session, resume it from the same snapshot.
  if (snapshot.activeRow && !isRowExpired(snapshot.activeRow, nowMs)) {
    const answers = snapshot.answersBySession.get(snapshot.activeRow.session_id) ?? [];
    const session = toSessionPayload(
      snapshot.activeRow,
      parsePlan(snapshot.activeRow.plan_json),
      answers,
    );
    return {
      kind: 'ok',
      state: buildAppStateFromSnapshot(snapshot, content, session, logoutUrl),
    };
  }

  // 2. Determine reviews and next lesson for today from the current snapshot.
  const contentWords = indexContentWords(content);
  const allWords: Word[] = [...contentWords.values()];
  const learnedWords: Word[] = [];
  for (const wp of snapshot.wordProgress) {
    const word = contentWords.get(wp.wordId);
    if (word) learnedWords.push(word);
  }
  const due = selectDueReviews(snapshot.wordProgress, contentWords, snapshot.today);
  const nextLessonCandidate = selectNextLesson(content.lessons, snapshot.completedLessons);
  const lessonForSession = due.skipNewLesson ? null : nextLessonCandidate;

  // If today already has a completed session, only create another session when a next lesson is available.
  if (snapshot.todayLatestCompleted) {
    if (lessonForSession === null) {
      const visible = toSessionPayload(
        snapshot.todayLatestCompleted,
        parsePlan(snapshot.todayLatestCompleted.plan_json),
        snapshot.answersBySession.get(snapshot.todayLatestCompleted.session_id) ?? [],
      );
      return {
        kind: 'ok',
        state: buildAppStateFromSnapshot(snapshot, content, visible, logoutUrl),
      };
    }
  } else if (due.selected.length === 0 && lessonForSession === null) {
    return {
      kind: 'ok',
      state: buildAppStateFromSnapshot(snapshot, content, null, logoutUrl),
    };
  }

  const plan = buildSessionPlan({
    reviews: due.selected,
    lesson: lessonForSession,
    pools: {
      dueWords: due.allDueWords,
      learnedWords,
      allWords,
    },
    random,
  });
  const planJson = JSON.stringify(plan);
  const sessionId = crypto.randomUUID();
  const expiredPrev = snapshot.activeRow;

  // Compute exact expected content digests for the pre-write snapshot.
  const expectedSessionsDigest = sessionsContentDigest(snapshot.allSessions);
  const expectedLessonsDigest = lessonsContentDigest(snapshot.lessonRows);
  const expectedWordsDigest = wordsContentDigest(snapshot.wordProgress);

  const statements: D1PreparedStatement[] = [];
  if (expiredPrev) {
    // Expire the previous session only when all 3 tables still match the read snapshot.
    statements.push(
      db
        .prepare(
          `UPDATE sessions
           SET status = 'expired', version = version + 1
           WHERE user_id = ? AND session_id = ? AND status = 'active' AND version = ?
             AND ${SNAPSHOT_DIGESTS_MATCH_SQL}`,
        )
        .bind(
          userId,
          expiredPrev.session_id,
          expiredPrev.version,
          userId,
          expectedSessionsDigest,
          userId,
          expectedLessonsDigest,
          userId,
          expectedWordsDigest,
        ),
    );
    // Insert the new session only when the guarded expire above updated 1 row in this batch.
    statements.push(
      db
        .prepare(
          `INSERT INTO sessions (
            user_id, session_id, day, status, version, plan_json,
            started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at
          )
          SELECT ?, ?, ?, 'active', 0, ?, ?, ?, NULL, NULL, NULL
          WHERE changes() = 1`,
        )
        .bind(userId, sessionId, snapshot.today, planJson, nowMs, nowMs),
    );
  } else {
    // Verify EXACT contents (not just counts/sums) of sessions, lesson_progress, and word_progress in 12 bindings total.
    // A snapshot mismatch inserts 0 rows cleanly rather than throwing a constraint error, so even if a delete
    // restores the DB to the same empty state before re-read, we still distinguish race abort (409) from DB errors (500).
    statements.push(
      db
        .prepare(
          `INSERT INTO sessions (
            user_id, session_id, day, status, version, plan_json,
            started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at
          )
          SELECT ?, ?, ?, 'active', 0, ?, ?, ?, NULL, NULL, NULL
          WHERE ${SNAPSHOT_DIGESTS_MATCH_SQL}`,
        )
        .bind(
          userId,
          sessionId,
          snapshot.today,
          planJson,
          nowMs,
          nowMs,
          userId,
          expectedSessionsDigest,
          userId,
          expectedLessonsDigest,
          userId,
          expectedWordsDigest,
        ),
    );
  }

  const createdCheckIndex = statements.length;
  statements.push(
    db
      .prepare('SELECT 1 AS created FROM sessions WHERE user_id = ? AND session_id = ?')
      .bind(userId, sessionId),
  );

  let batchResults: D1Result<Record<string, unknown>>[];
  try {
    batchResults = await db.batch(statements);
  } catch (error) {
    if (!isConstraintError(error)) {
      throw error;
    }
    const nextSnapshot = await readSnapshot(db, userId, nowMs, true);
    if (!snapshotChanged(snapshot, nextSnapshot)) {
      // Nothing actually changed in DB -> surface the real error as 500.
      throw error;
    }
    // A concurrent request changed sessions/lessons/words (concurrent start, completion, or delete):
    // cancel this creation and return 409 with the latest visible state.
    return {
      kind: 'conflict',
      state: buildAppStateFromSnapshot(
        nextSnapshot,
        content,
        selectVisibleSession(nextSnapshot, nowMs),
        logoutUrl,
      ),
    };
  }

  if (batchResults[createdCheckIndex].results.length !== 1) {
    const nextSnapshot = await readSnapshot(db, userId, nowMs, false);
    return {
      kind: 'conflict',
      state: buildAppStateFromSnapshot(
        nextSnapshot,
        content,
        selectVisibleSession(nextSnapshot, nowMs),
        logoutUrl,
      ),
    };
  }

  const createdSession: SessionPayload = {
    sessionId,
    day: snapshot.today,
    status: 'active',
    startedAt: nowMs,
    lastActivityAt: nowMs,
    completedAt: null,
    durationSeconds: null,
    lessonCompletedAt: null,
    plan,
    answers: [],
  };
  return {
    kind: 'ok',
    state: buildAppStateFromSnapshot(snapshot, content, createdSession, logoutUrl),
  };
}

export type SubmitAnswerResult =
  | { kind: 'ok'; payload: AnswerResponsePayload }
  | { kind: 'not_found' }
  | { kind: 'bad_request'; message: string }
  | { kind: 'conflict'; state: AppStatePayload };

function buildIdempotentPayloadFromConsistentData(
  sessionRow: SessionRow,
  sessionAnswers: SavedAnswer[],
  existingAnswer: AnswerRow,
  snapshot: SnapshotData | null,
  content: ContentData,
  nowMs: number,
  logoutUrl: string | null,
): SubmitAnswerResult {
  const plan = parsePlan(sessionRow.plan_json);
  const session = toSessionPayload(sessionRow, plan, sessionAnswers);
  const completedState =
    sessionRow.status === 'completed' && snapshot
      ? buildAppStateFromSnapshot(
          snapshot,
          content,
          selectVisibleSession(snapshot, nowMs),
          logoutUrl,
        )
      : null;
  return {
    kind: 'ok',
    payload: {
      correct: existingAnswer.correct === 1,
      session,
      nextReview: completedState?.nextReview ?? null,
      completedState,
    },
  };
}

async function readIdempotentCompleted(
  db: D1Database,
  userId: string,
  content: ContentData,
  sessionId: string,
  existingAnswer: AnswerRow,
  nowMs: number,
  logoutUrl: string | null,
): Promise<SubmitAnswerResult> {
  const today = kstDay(nowMs);
  const results = await db.batch([
    db
      .prepare(`SELECT ${SELECT_SESSION_COLUMNS} FROM sessions WHERE user_id = ? AND session_id = ?`)
      .bind(userId, sessionId),
    db
      .prepare(
        'SELECT session_id, slot, answer_id, correct, answered_at FROM answers WHERE user_id = ? AND session_id = ? ORDER BY answered_at ASC',
      )
      .bind(userId, sessionId),
    ...snapshotStatements(db, userId, today, false),
  ]);
  const latestSession = (results[0].results[0] as unknown as SessionRow | undefined) ?? null;
  if (!latestSession) {
    return { kind: 'not_found' };
  }
  const latestAnswers = (results[1].results as unknown as AnswerRow[]).map(toSavedAnswer);
  const snapshot = parseSnapshotResults(results, 2, today, false);
  return buildIdempotentPayloadFromConsistentData(
    latestSession,
    latestAnswers,
    existingAnswer,
    snapshot,
    content,
    nowMs,
    logoutUrl,
  );
}

export async function submitAnswer(
  db: D1Database,
  userId: string,
  content: ContentData,
  req: AnswerRequestPayload,
  nowMs: number,
  logoutUrl: string | null = null,
): Promise<SubmitAnswerResult> {
  const initialBatch = await db.batch([
    db
      .prepare(`SELECT ${SELECT_SESSION_COLUMNS} FROM sessions WHERE user_id = ? AND session_id = ?`)
      .bind(userId, req.sessionId),
    db
      .prepare(
        'SELECT session_id, slot, answer_id, correct, answered_at FROM answers WHERE user_id = ? AND answer_id = ?',
      )
      .bind(userId, req.answerId),
    db
      .prepare(
        'SELECT session_id, slot, answer_id, correct, answered_at FROM answers WHERE user_id = ? AND session_id = ? ORDER BY answered_at ASC',
      )
      .bind(userId, req.sessionId),
  ]);

  const sessionRow = (initialBatch[0].results[0] as unknown as SessionRow | undefined) ?? null;
  const existingById = (initialBatch[1].results[0] as unknown as AnswerRow | undefined) ?? null;
  const savedAnswerRows = initialBatch[2].results as unknown as AnswerRow[];
  const savedAnswers = savedAnswerRows.map(toSavedAnswer);

  if (!sessionRow) {
    return { kind: 'not_found' };
  }

  const matchedExisting =
    existingById ?? savedAnswerRows.find((row) => row.answer_id === req.answerId) ?? null;
  if (matchedExisting) {
    if (matchedExisting.session_id === req.sessionId && matchedExisting.slot === req.slot) {
      if (sessionRow.status === 'completed') {
        return readIdempotentCompleted(
          db,
          userId,
          content,
          sessionRow.session_id,
          matchedExisting,
          nowMs,
          logoutUrl,
        );
      }
      return buildIdempotentPayloadFromConsistentData(
        sessionRow,
        savedAnswers,
        matchedExisting,
        null,
        content,
        nowMs,
        logoutUrl,
      );
    }
    return { kind: 'conflict', state: await getAppState(db, userId, content, nowMs, logoutUrl) };
  }

  if (sessionRow.status !== 'active' || isRowExpired(sessionRow, nowMs)) {
    return { kind: 'conflict', state: await getAppState(db, userId, content, nowMs, logoutUrl) };
  }

  const plan = parsePlan(sessionRow.plan_json);
  const slotInfo = findQuestionBySlot(plan, req.slot);
  if (!slotInfo) {
    return { kind: 'bad_request', message: '올바르지 않은 문제 자리입니다.' };
  }

  const currentProgress = deriveSessionProgress(plan, savedAnswers);
  if (
    savedAnswers.some((answer) => answer.slot === req.slot) ||
    currentProgress.expectedSlot !== req.slot ||
    !currentProgress.nextQuestion
  ) {
    return { kind: 'conflict', state: await getAppState(db, userId, content, nowMs, logoutUrl) };
  }

  const graded = validateAndGradeAnswer(currentProgress.nextQuestion, req.response);
  if (!graded.valid) {
    return { kind: 'bad_request', message: '답변 형식이 올바르지 않습니다.' };
  }

  const answeredAt = Math.max(sessionRow.last_activity_at, nowMs);
  const newAnswer: SavedAnswer = {
    slot: req.slot,
    answerId: req.answerId,
    correct: graded.correct,
    answeredAt,
  };
  const nextAnswers = [...savedAnswers, newAnswer];
  const nextProgress = deriveSessionProgress(plan, nextAnswers);

  const lessonJustCompleted =
    plan.lesson !== null &&
    sessionRow.lesson_completed_at === null &&
    nextProgress.initialCompleted;
  const sessionJustCompleted = nextProgress.completed;
  const nextStatus: SessionStatus = sessionJustCompleted ? 'completed' : 'active';
  const nextCompletedAt = sessionJustCompleted ? answeredAt : null;
  const nextDurationSeconds = sessionJustCompleted
    ? computeStudyDurationSeconds(
        sessionRow.started_at,
        nextAnswers.map((answer) => answer.answeredAt),
      )
    : null;
  const nextLessonCompletedAt = lessonJustCompleted ? answeredAt : sessionRow.lesson_completed_at;

  const isFirstReview =
    currentProgress.nextQuestion.kind === 'review' && currentProgress.round === 0;
  let reviewWordId: string | null = null;
  let readWordProgress: WordProgressRow | null = null;

  const statements: D1PreparedStatement[] = [];

  statements.push(
    db
      .prepare(
        'INSERT INTO answers (user_id, session_id, slot, answer_id, correct, answered_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind(userId, req.sessionId, req.slot, req.answerId, graded.correct ? 1 : 0, answeredAt),
  );

  if (isFirstReview && currentProgress.nextQuestion.kind === 'review') {
    const wordId = currentProgress.nextQuestion.word.id;
    reviewWordId = wordId;
    const wpRow = await db
      .prepare(
        'SELECT word_id, stage, mastered, next_review_day, review_count FROM word_progress WHERE user_id = ? AND word_id = ?',
      )
      .bind(userId, wordId)
      .first<WordProgressRow>();

    readWordProgress = wpRow;
    if (wpRow) {
      const updatedWp = applyReviewResult(toWordProgress(wpRow), graded.correct, sessionRow.day);
      statements.push(
        db
          .prepare(
            `UPDATE word_progress
             SET stage = ?, mastered = ?, next_review_day = ?, review_count = ?
             WHERE user_id = ? AND word_id = ?
               AND stage = ? AND mastered = ? AND next_review_day IS ? AND review_count = ?`,
          )
          .bind(
            updatedWp.stage,
            updatedWp.mastered ? 1 : 0,
            updatedWp.nextReviewDay,
            updatedWp.reviewCount,
            userId,
            wordId,
            wpRow.stage,
            wpRow.mastered,
            wpRow.next_review_day,
            wpRow.review_count,
          ),
      );
      statements.push(db.prepare(ASSERT_WORD_PROGRESS_UPDATED_SQL));
    } else {
      statements.push(db.prepare(ASSERT_WORD_PROGRESS_ABSENT_SQL).bind(userId, wordId));
    }
  }

  if (lessonJustCompleted && plan.lesson) {
    statements.push(
      db
        .prepare(
          'INSERT INTO lesson_progress (user_id, lesson_number, completed_at) VALUES (?, ?, ?)',
        )
        .bind(userId, plan.lesson.number, answeredAt),
    );
    const firstReviewDay = addDays(sessionRow.day, 1);
    for (const wordId of plan.lesson.wordIds) {
      statements.push(
        db
          .prepare(
            'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0) ON CONFLICT(user_id, word_id) DO NOTHING',
          )
          .bind(userId, wordId, firstReviewDay),
      );
    }
  }

  statements.push(
    db
      .prepare(
        `UPDATE sessions
         SET
           version = version + 1,
           status = ?,
           last_activity_at = ?,
           completed_at = ?,
           duration_seconds = ?,
           lesson_completed_at = ?
         WHERE user_id = ? AND session_id = ? AND status = 'active' AND version = ?`,
      )
      .bind(
        nextStatus,
        answeredAt,
        nextCompletedAt,
        nextDurationSeconds,
        nextLessonCompletedAt,
        userId,
        req.sessionId,
        sessionRow.version,
      ),
  );
  statements.push(db.prepare(ASSERT_SESSION_UPDATED_SQL));

  const completionSnapshotOffset = statements.length;
  const today = kstDay(nowMs);
  if (sessionJustCompleted) {
    statements.push(...snapshotStatements(db, userId, today, false));
  }

  let batchResults: D1Result<Record<string, unknown>>[];
  try {
    batchResults = await db.batch(statements);
  } catch (error) {
    if (!isConstraintError(error)) {
      throw error;
    }

    const recheck = await db.batch([
      db
        .prepare(
          'SELECT session_id, slot, answer_id, correct, answered_at FROM answers WHERE user_id = ? AND answer_id = ?',
        )
        .bind(userId, req.answerId),
      db
        .prepare(`SELECT ${SELECT_SESSION_COLUMNS} FROM sessions WHERE user_id = ? AND session_id = ?`)
        .bind(userId, req.sessionId),
      db
        .prepare(
          'SELECT session_id, slot, answer_id, correct, answered_at FROM answers WHERE user_id = ? AND session_id = ? ORDER BY answered_at ASC',
        )
        .bind(userId, req.sessionId),
      ...snapshotStatements(db, userId, today, false),
    ]);
    const savedById = (recheck[0].results[0] as unknown as AnswerRow | undefined) ?? null;
    const latestSession = (recheck[1].results[0] as unknown as SessionRow | undefined) ?? null;
    const latestSessionAnswers = (recheck[2].results as unknown as AnswerRow[]).map(toSavedAnswer);
    const latestSnapshot = parseSnapshotResults(recheck, 3, today, false);

    // If the session itself was deleted (including FK constraint error on answers), return 404 (not 500 or 409).
    if (!latestSession) {
      return { kind: 'not_found' };
    }

    if (savedById && savedById.session_id === req.sessionId && savedById.slot === req.slot) {
      return buildIdempotentPayloadFromConsistentData(
        latestSession,
        latestSessionAnswers,
        savedById,
        latestSnapshot,
        content,
        nowMs,
        logoutUrl,
      );
    }

    const answerIdUsedElsewhere = savedById !== null;
    const slotNowTaken = latestSessionAnswers.some((answer) => answer.slot === req.slot);
    const sessionChanged =
      latestSession.version !== sessionRow.version ||
      latestSession.status !== sessionRow.status;

    let reviewProgressChanged = false;
    if (reviewWordId !== null) {
      const latestWp =
        latestSnapshot.wordProgress.find((wp) => wp.wordId === reviewWordId) ?? null;
      if (readWordProgress) {
        reviewProgressChanged =
          !latestWp ||
          latestWp.stage !== readWordProgress.stage ||
          (latestWp.mastered ? 1 : 0) !== readWordProgress.mastered ||
          latestWp.nextReviewDay !== readWordProgress.next_review_day ||
          latestWp.reviewCount !== readWordProgress.review_count;
      } else {
        reviewProgressChanged = latestWp !== null;
      }
    }

    if (answerIdUsedElsewhere || slotNowTaken || sessionChanged || reviewProgressChanged) {
      return {
        kind: 'conflict',
        state: buildAppStateFromSnapshot(
          latestSnapshot,
          content,
          selectVisibleSession(latestSnapshot, nowMs),
          logoutUrl,
        ),
      };
    }

    throw error;
  }

  const updatedSession: SessionPayload = {
    sessionId: sessionRow.session_id,
    day: sessionRow.day,
    status: nextStatus,
    startedAt: sessionRow.started_at,
    lastActivityAt: answeredAt,
    completedAt: nextCompletedAt,
    durationSeconds: nextDurationSeconds,
    lessonCompletedAt: nextLessonCompletedAt,
    plan,
    answers: nextAnswers,
  };

  let completedState: AppStatePayload | null = null;
  if (sessionJustCompleted) {
    const completionSnapshot = parseSnapshotResults(
      batchResults,
      completionSnapshotOffset,
      today,
      false,
    );
    completedState = buildAppStateFromSnapshot(
      completionSnapshot,
      content,
      selectVisibleSession(completionSnapshot, nowMs),
      logoutUrl,
    );
  }

  return {
    kind: 'ok',
    payload: {
      correct: graded.correct,
      session: updatedSession,
      nextReview: completedState?.nextReview ?? null,
      completedState,
    },
  };
}

export async function exportUserRecords(
  db: D1Database,
  userId: string,
  nowMs: number,
): Promise<ExportRecordsPayload> {
  type ExportSessionRow = {
    session_id: string;
    day: string;
    status: SessionStatus;
    started_at: number;
    last_activity_at: number;
    completed_at: number | null;
    duration_seconds: number | null;
    lesson_completed_at: number | null;
  };

  // Single consistent read batch across all 4 tables, excluding user_id and plan_json.
  const results = await db.batch([
    db
      .prepare(
        'SELECT session_id, day, status, started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at FROM sessions WHERE user_id = ? ORDER BY day ASC, started_at ASC, session_id ASC',
      )
      .bind(userId),
    db
      .prepare(
        'SELECT session_id, slot, answer_id, correct, answered_at FROM answers WHERE user_id = ? ORDER BY answered_at ASC, session_id ASC, slot ASC',
      )
      .bind(userId),
    db
      .prepare(
        'SELECT word_id, stage, mastered, next_review_day, review_count FROM word_progress WHERE user_id = ? ORDER BY word_id ASC',
      )
      .bind(userId),
    db
      .prepare(
        'SELECT lesson_number, completed_at FROM lesson_progress WHERE user_id = ? ORDER BY lesson_number ASC',
      )
      .bind(userId),
  ]);

  const sessions: ExportSessionRecord[] = (
    results[0].results as unknown as ExportSessionRow[]
  ).map((row) => ({
    sessionId: row.session_id,
    day: row.day,
    status: row.status,
    startedAt: row.started_at,
    lastActivityAt: row.last_activity_at,
    completedAt: row.completed_at,
    durationSeconds: row.duration_seconds,
    lessonCompletedAt: row.lesson_completed_at,
  }));

  const answers: ExportAnswerRecord[] = (results[1].results as unknown as AnswerRow[]).map(
    (row) => ({
      sessionId: row.session_id,
      slot: row.slot,
      answerId: row.answer_id,
      correct: row.correct === 1,
      answeredAt: row.answered_at,
    }),
  );

  const words: ExportWordRecord[] = (results[2].results as unknown as WordProgressRow[]).map(
    (row) => ({
      wordId: row.word_id,
      stage: row.stage,
      mastered: row.mastered === 1,
      nextReviewDay: row.next_review_day,
      reviewCount: row.review_count,
    }),
  );

  const lessons: ExportLessonRecord[] = (results[3].results as unknown as LessonProgressRow[]).map(
    (row) => ({
      lessonNumber: row.lesson_number,
      completedAt: row.completed_at,
    }),
  );

  return {
    format: 'english-basics-export',
    version: 1,
    exportedAt: new Date(nowMs).toISOString(),
    sessions,
    answers,
    words,
    lessons,
  };
}

export async function deleteAllUserRecords(
  db: D1Database,
  userId: string,
  content: ContentData,
  nowMs: number,
  logoutUrl: string | null = null,
): Promise<AppStatePayload> {
  const today = kstDay(nowMs);
  // Delete all 4 tables in FK-safe order (answers -> sessions -> word_progress -> lesson_progress) + read post-delete state in ONE atomic batch.
  const results = await db.batch([
    db.prepare('DELETE FROM answers WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM word_progress WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM lesson_progress WHERE user_id = ?').bind(userId),
    ...snapshotStatements(db, userId, today, false),
  ]);
  const snapshot = parseSnapshotResults(results, 4, today, false);
  return buildAppStateFromSnapshot(
    snapshot,
    content,
    selectVisibleSession(snapshot, nowMs),
    logoutUrl,
  );
}
