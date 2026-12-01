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
};

type SessionStatsRow = {
  cnt: number;
  ver_sum: number;
};

const SELECT_SESSION_COLUMNS =
  'session_id, day, status, version, plan_json, started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at';

const ASSERT_WORD_PROGRESS_UPDATED_SQL =
  "INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) SELECT NULL, NULL, 0, 0, '0000-00-00', 0 WHERE changes() <> 1";

const ASSERT_WORD_PROGRESS_ABSENT_SQL =
  "INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) SELECT NULL, NULL, 0, 0, '0000-00-00', 0 WHERE EXISTS (SELECT 1 FROM word_progress WHERE user_id = ? AND word_id = ?)";

const ASSERT_SESSION_UPDATED_SQL =
  "INSERT INTO sessions (user_id, session_id, day, status, version, plan_json, started_at, last_activity_at) SELECT NULL, NULL, '0000-00-00', 'active', 0, '{}', 0, 0 WHERE changes() <> 1";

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
  todayRow: SessionRow | null;
  answersBySession: Map<string, SavedAnswer[]>;
  wordProgress: WordProgressRecord[];
  completedLessons: Set<number>;
  sessionStats: SessionStatsRow;
};

function snapshotStatements(
  db: D1Database,
  userId: string,
  today: string,
  includeStats: boolean,
): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `SELECT ${SELECT_SESSION_COLUMNS} FROM sessions WHERE user_id = ? AND (status = 'active' OR day = ?)`,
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
      .prepare('SELECT lesson_number FROM lesson_progress WHERE user_id = ?')
      .bind(userId),
  ];
  if (includeStats) {
    stmts.push(
      db
        .prepare(
          'SELECT COUNT(*) AS cnt, COALESCE(SUM(version), 0) AS ver_sum FROM sessions WHERE user_id = ?',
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
  includeStats: boolean,
): SnapshotData {
  const sessionRows = results[offset].results as unknown as SessionRow[];
  const answerRows = results[offset + 1].results as unknown as AnswerRow[];
  const wordRows = results[offset + 2].results as unknown as WordProgressRow[];
  const lessonRows = results[offset + 3].results as unknown as LessonProgressRow[];
  const statsRow = includeStats
    ? ((results[offset + 4].results[0] as unknown as SessionStatsRow | undefined) ?? {
        cnt: 0,
        ver_sum: 0,
      })
    : { cnt: 0, ver_sum: 0 };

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
  const todayRow = sessionRows.find((row) => row.day === today) ?? null;

  return {
    today,
    activeRow,
    todayRow,
    answersBySession,
    wordProgress: wordRows.map(toWordProgress),
    completedLessons: new Set(lessonRows.map((row) => row.lesson_number)),
    sessionStats: statsRow,
  };
}

async function readSnapshot(
  db: D1Database,
  userId: string,
  nowMs: number,
  includeStats: boolean,
): Promise<SnapshotData> {
  const today = kstDay(nowMs);
  const results = await db.batch(snapshotStatements(db, userId, today, includeStats));
  return parseSnapshotResults(results, 0, today, includeStats);
}

function selectVisibleSession(snapshot: SnapshotData, nowMs: number): SessionPayload | null {
  let targetRow: SessionRow | null = null;
  if (snapshot.activeRow && !isRowExpired(snapshot.activeRow, nowMs)) {
    targetRow = snapshot.activeRow;
  } else if (snapshot.todayRow && snapshot.todayRow.status === 'completed') {
    targetRow = snapshot.todayRow;
  }
  if (!targetRow) return null;
  const answers = snapshot.answersBySession.get(targetRow.session_id) ?? [];
  return toSessionPayload(targetRow, parsePlan(targetRow.plan_json), answers);
}

function buildAppStateFromSnapshot(
  snapshot: SnapshotData,
  content: ContentData,
  visibleSession: SessionPayload | null,
): AppStatePayload {
  const contentWords = indexContentWords(content);
  const contentWordIds = new Set(contentWords.keys());
  const due = selectDueReviews(snapshot.wordProgress, contentWords, snapshot.today);
  const nextLessonCandidate = selectNextLesson(content.lessons, snapshot.completedLessons);
  const nextLesson =
    due.skipNewLesson || !nextLessonCandidate ? null : toLessonBrief(nextLessonCandidate);
  const todayCompleted = snapshot.todayRow?.status === 'completed';
  const nextReview = computeNextReview(
    snapshot.wordProgress,
    contentWordIds,
    snapshot.today,
    todayCompleted,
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
    nextReview,
    session: visibleSession,
  };
}

export async function getAppState(
  db: D1Database,
  userId: string,
  content: ContentData,
  nowMs: number,
): Promise<AppStatePayload> {
  const snapshot = await readSnapshot(db, userId, nowMs, false);
  return buildAppStateFromSnapshot(snapshot, content, selectVisibleSession(snapshot, nowMs));
}

function wordProgressSignature(wordProgress: readonly WordProgressRecord[]): string {
  let reviewSum = 0;
  let stageSum = 0;
  let masteredSum = 0;
  for (const wp of wordProgress) {
    reviewSum += wp.reviewCount;
    stageSum += wp.stage;
    masteredSum += wp.mastered ? 1 : 0;
  }
  return `${wordProgress.length}:${reviewSum}:${stageSum}:${masteredSum}`;
}

function completedLessonsSignature(lessons: ReadonlySet<number>): string {
  return [...lessons].sort((a, b) => a - b).join(',');
}

function snapshotChanged(before: SnapshotData, after: SnapshotData): boolean {
  if (
    before.sessionStats.cnt !== after.sessionStats.cnt ||
    before.sessionStats.ver_sum !== after.sessionStats.ver_sum
  ) {
    return true;
  }
  if (
    before.activeRow?.session_id !== after.activeRow?.session_id ||
    before.activeRow?.version !== after.activeRow?.version ||
    before.activeRow?.status !== after.activeRow?.status
  ) {
    return true;
  }
  if (
    before.todayRow?.session_id !== after.todayRow?.session_id ||
    before.todayRow?.version !== after.todayRow?.version ||
    before.todayRow?.status !== after.todayRow?.status
  ) {
    return true;
  }
  if (
    completedLessonsSignature(before.completedLessons) !==
    completedLessonsSignature(after.completedLessons)
  ) {
    return true;
  }
  if (wordProgressSignature(before.wordProgress) !== wordProgressSignature(after.wordProgress)) {
    return true;
  }
  return false;
}

export async function startOrResumeSession(
  db: D1Database,
  userId: string,
  content: ContentData,
  nowMs: number,
  random: () => number,
): Promise<AppStatePayload> {
  const maxAttempts = 3;
  let snapshot = await readSnapshot(db, userId, nowMs, true);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // 1. If there is a live (non-expired) active session, resume it from the same snapshot.
    if (snapshot.activeRow && !isRowExpired(snapshot.activeRow, nowMs)) {
      const answers = snapshot.answersBySession.get(snapshot.activeRow.session_id) ?? [];
      const session = toSessionPayload(
        snapshot.activeRow,
        parsePlan(snapshot.activeRow.plan_json),
        answers,
      );
      return buildAppStateFromSnapshot(snapshot, content, session);
    }

    // 2. If today already has a session (e.g. completed), do not create another.
    if (snapshot.todayRow) {
      const visible =
        snapshot.todayRow.status === 'completed'
          ? toSessionPayload(
              snapshot.todayRow,
              parsePlan(snapshot.todayRow.plan_json),
              snapshot.answersBySession.get(snapshot.todayRow.session_id) ?? [],
            )
          : null;
      return buildAppStateFromSnapshot(snapshot, content, visible);
    }

    // 3. Determine reviews and next lesson for today.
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

    if (due.selected.length === 0 && lessonForSession === null) {
      return buildAppStateFromSnapshot(snapshot, content, null);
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

    const expectedSessionSig = `${snapshot.sessionStats.cnt}:${snapshot.sessionStats.ver_sum + (expiredPrev ? 1 : 0)}`;
    const expectedLessonCount = snapshot.completedLessons.size;
    const expectedWordSig = wordProgressSignature(snapshot.wordProgress);

    const statements: D1PreparedStatement[] = [];
    if (expiredPrev) {
      // Expire previous session ONLY if it is still active at the exact version we read.
      statements.push(
        db
          .prepare(
            "UPDATE sessions SET status = 'expired', version = version + 1 WHERE user_id = ? AND session_id = ? AND status = 'active' AND version = ?",
          )
          .bind(userId, expiredPrev.session_id, expiredPrev.version),
      );
      // Immediately verify exactly 1 row was updated; 0 rows aborts the entire batch.
      statements.push(db.prepare(ASSERT_SESSION_UPDATED_SQL));
    }

    statements.push(
      db
        .prepare(
          `INSERT INTO sessions (
            user_id, session_id, day, status, version, plan_json,
            started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at
          ) VALUES (
            ?, ?, ?,
            CASE
              WHEN (SELECT COUNT(*) || ':' || COALESCE(SUM(version), 0) FROM sessions WHERE user_id = ?) = ?
               AND (SELECT COUNT(*) FROM lesson_progress WHERE user_id = ?) = ?
               AND (SELECT COUNT(*) || ':' || COALESCE(SUM(review_count), 0) || ':' || COALESCE(SUM(stage), 0) || ':' || COALESCE(SUM(mastered), 0) FROM word_progress WHERE user_id = ?) = ?
              THEN 'active'
              ELSE NULL
            END,
            0, ?, ?, ?, NULL, NULL, NULL
          )`,
        )
        .bind(
          userId,
          sessionId,
          snapshot.today,
          userId,
          expectedSessionSig,
          userId,
          expectedLessonCount,
          userId,
          expectedWordSig,
          planJson,
          nowMs,
          nowMs,
        ),
    );

    try {
      await db.batch(statements);
    } catch (error) {
      if (!isConstraintError(error)) {
        throw error;
      }
      const nextSnapshot = await readSnapshot(db, userId, nowMs, true);
      if (!snapshotChanged(snapshot, nextSnapshot)) {
        // Nothing actually changed in DB: surface the real error as 500 rather than retrying.
        throw error;
      }
      snapshot = nextSnapshot;
      continue;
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
    return buildAppStateFromSnapshot(snapshot, content, createdSession);
  }

  return buildAppStateFromSnapshot(snapshot, content, selectVisibleSession(snapshot, nowMs));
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
): SubmitAnswerResult {
  const plan = parsePlan(sessionRow.plan_json);
  const session = toSessionPayload(sessionRow, plan, sessionAnswers);
  const completedState =
    sessionRow.status === 'completed' && snapshot
      ? buildAppStateFromSnapshot(snapshot, content, selectVisibleSession(snapshot, nowMs))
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
  );
}

export async function submitAnswer(
  db: D1Database,
  userId: string,
  content: ContentData,
  req: AnswerRequestPayload,
  nowMs: number,
): Promise<SubmitAnswerResult> {
  // Read session, existing answerId, and session answer list in ONE consistent batch.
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

  // Idempotency check FIRST (works even if session is completed or expired).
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
        );
      }
      return buildIdempotentPayloadFromConsistentData(
        sessionRow,
        savedAnswers,
        matchedExisting,
        null,
        content,
        nowMs,
      );
    }
    return { kind: 'conflict', state: await getAppState(db, userId, content, nowMs) };
  }

  // Expired or completed session cannot accept new answers.
  if (sessionRow.status !== 'active' || isRowExpired(sessionRow, nowMs)) {
    return { kind: 'conflict', state: await getAppState(db, userId, content, nowMs) };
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
    return { kind: 'conflict', state: await getAppState(db, userId, content, nowMs) };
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

  // 1. Insert answer WITHOUT OR IGNORE so duplicate aborts entire batch.
  statements.push(
    db
      .prepare(
        'INSERT INTO answers (user_id, session_id, slot, answer_id, correct, answered_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind(userId, req.sessionId, req.slot, req.answerId, graded.correct ? 1 : 0, answeredAt),
  );

  // 2. If round-0 review:
  //    - If word_progress exists, update it conditionally and enforce changes() = 1 right after.
  //    - If word_progress was already deleted, skip update and verify in the same batch that it is still absent.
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

  // 3. If lesson just completed, insert lesson_progress and missing words only (preserving existing word_progress).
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

  // 4. Update sessions ONLY if still active at exact expected version, then enforce changes() = 1.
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

  // 5. If session just completed, append snapshot SELECTs to the SAME batch so completion state is atomic!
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

    // Re-read everything in ONE consistent batch to verify whether a genuine concurrent state change occurred.
    const recheckStmts: D1PreparedStatement[] = [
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
    ];
    const recheck = await db.batch(recheckStmts);
    const savedById = (recheck[0].results[0] as unknown as AnswerRow | undefined) ?? null;
    const latestSession = (recheck[1].results[0] as unknown as SessionRow | undefined) ?? null;
    const latestSessionAnswers = (recheck[2].results as unknown as AnswerRow[]).map(toSavedAnswer);
    const latestSnapshot = parseSnapshotResults(recheck, 3, today, false);

    // 1) Same answerId was already saved for this exact (sessionId, slot) -> 200 idempotent!
    if (savedById && latestSession && savedById.session_id === req.sessionId && savedById.slot === req.slot) {
      return buildIdempotentPayloadFromConsistentData(
        latestSession,
        latestSessionAnswers,
        savedById,
        latestSnapshot,
        content,
        nowMs,
      );
    }

    // 2) Verify an actual concurrent change happened before turning constraint error into 409.
    const answerIdUsedElsewhere = savedById !== null;
    const slotNowTaken = latestSessionAnswers.some((answer) => answer.slot === req.slot);
    const sessionChanged =
      !latestSession ||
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
        ),
      };
    }

    // No actual DB state change detected -> do not mask an unexpected constraint failure as 409!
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
