import { addDays, isSessionExpired, kstDay } from '../shared/date.ts';
import {
  buildGrammarSessionPlan,
  buildReadingSessionPlan,
  buildSessionPlan,
  computeStudyDurationSeconds,
  deriveSessionProgress,
  findQuestionBySlot,
  normalized,
  parseSessionPlan,
  serializeSessionPlan,
  validateAndGradeAnswer,
} from '../shared/learning.ts';
import {
  applyItemReviewResult,
  applyReviewResult,
  compareGrammarUnits,
  compareReadingSets,
  CORE_LESSON_COUNT,
  hasCompletedCoreLessons,
  indexContentWords,
  indexLessonWords,
  MAX_DAILY_REVIEWS,
  selectDueItemReviews,
  selectDueReviews,
  selectNextGrammarUnit,
  selectNextLesson,
  selectNextReadingSet,
  selectNextVocabPackWithExemptions,
  toGrammarUnitBrief,
  toLessonBrief,
  toReadingSetBrief,
  toVocabPackBrief,
} from '../shared/review.ts';
import type { ResolvedVocabPackSelection } from '../shared/review.ts';
import type {
  AnswerRequestPayload,
  AnswerResponsePayload,
  AppStatePayload,
  ContentData,
  ExportAnswerRecord,
  ExportItemProgressRecord,
  ExportLessonRecord,
  ExportMockExamAnswerRecord,
  ExportMockExamRecord,
  ExportRecordsV2Payload,
  ExportSessionRecord,
  ExportUnitProgressRecord,
  ExportUserSettingsRecord,
  ExportWordRecord,
  GrammarQuestionIndex,
  GrammarUnitIndex,
  ItemProgressRecord,
  ItemSkill,
  NextReviewInfo,
  ReadingQuestionIndex,
  ReadingSetIndex,
  SavedAnswer,
  SessionMode,
  SessionPayload,
  SessionPlan,
  SessionStatus,
  VocabPack,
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
  completed_at: number;
};

type UnitProgressRow = {
  unit_type?: string;
  unit_id: string;
  stage: number;
  completed_at: number;
};

type ItemProgressRow = {
  item_id: string;
  skill: string;
  tag: string;
  attempts: number;
  correct_count: number;
  review_stage: number;
  mastered: number;
  next_review_day: string | null;
  last_answered_at: number;
};

type CountRow = {
  count: number;
};

type NextFutureReviewRow = {
  next_review_day: string;
  count: number;
};

type UserSyncRow = {
  revision: number;
};

type HasRecordsRow = {
  has_records: number;
};

const SELECT_SESSION_COLUMNS =
  'session_id, day, status, version, plan_json, started_at, last_activity_at, completed_at, duration_seconds, lesson_completed_at';

const ASSERT_WORD_PROGRESS_UPDATED_SQL =
  "INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) SELECT NULL, NULL, 0, 0, '0000-00-00', 0 WHERE changes() <> 1";

const ASSERT_WORD_PROGRESS_ABSENT_SQL =
  "INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) SELECT NULL, NULL, 0, 0, '0000-00-00', 0 WHERE EXISTS (SELECT 1 FROM word_progress WHERE user_id = ? AND word_id = ?)";

const ASSERT_SESSION_UPDATED_SQL =
  "INSERT INTO sessions (user_id, session_id, day, status, version, plan_json, started_at, last_activity_at) SELECT NULL, NULL, '0000-00-00', 'active', 0, '{}', 0, 0 WHERE changes() <> 1";

const ASSERT_USER_SYNC_UPDATED_SQL =
  "INSERT INTO user_sync (user_id, revision) SELECT '', -1 WHERE changes() <> 1";

const ASSERT_ITEM_PROGRESS_UPDATED_SQL =
  "INSERT INTO item_progress (user_id, item_id, skill, tag, attempts, correct_count, review_stage, mastered, next_review_day, last_answered_at) SELECT NULL, NULL, 'grammar', '', 0, 0, 0, 0, '0000-00-00', 0 WHERE changes() <> 1";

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

function toItemProgress(row: ItemProgressRow): ItemProgressRecord {
  return {
    itemId: row.item_id,
    skill: row.skill === 'reading' ? 'reading' : 'grammar',
    tag: row.tag,
    attempts: row.attempts,
    correctCount: row.correct_count,
    reviewStage: row.review_stage,
    mastered: row.mastered === 1,
    nextReviewDay: row.next_review_day,
    lastAnsweredAt: row.last_answered_at,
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
  return parseSessionPlan(planJson);
}

type SnapshotData = {
  today: string;
  activeRow: SessionRow | null;
  todayLatestCompleted: SessionRow | null;
  todayHasCompletedWordSession: boolean;
  todayCompletedLessonCount: number;
  answersBySession: Map<string, SavedAnswer[]>;
  dueWordProgress: WordProgressRecord[];
  dueItemProgress: ItemProgressRecord[];
  masteredWordCount: number;
  nextFutureReview: { day: string; count: number } | null;
  lessonRows: LessonProgressRow[];
  completedLessons: Set<number>;
  vocabUnitRows: UnitProgressRow[];
  completedVocabPacks: Set<string>;
  completedGrammarUnits: Set<string>;
  completedReadingSets: Set<string>;
  existingLegacyWordIds: Set<string>;
  syncRevision: number | null;
  hasExistingRecords: boolean;
};

type ContentIndex = {
  contentWords: Map<string, Word>;
  lessonWords: Map<string, Word>;
  allWords: Word[];
  lessonWordList: Word[];
  contentWordIdsJson: string;
  lessonWordIdsJson: string;
  vocabLegacyWordIdsJson: string | null;
  sortedVocabPacks: VocabPack[];
  sortedGrammarUnits: GrammarUnitIndex[];
  sortedReadingSets: ReadingSetIndex[];
  grammarQuestionLookup: Map<string, { unit: GrammarUnitIndex; question: GrammarQuestionIndex }>;
  readingQuestionLookup: Map<string, { set: ReadingSetIndex; question: ReadingQuestionIndex }>;
  answerKeyLookup: Map<string, number>;
};

const contentIndexCache = new WeakMap<ContentData, ContentIndex>();

function getContentIndex(content: ContentData): ContentIndex {
  const cached = contentIndexCache.get(content);
  if (cached) return cached;

  const lessonWords = indexLessonWords(content);
  const contentWords = indexContentWords(content);
  const lessonWordList = [...lessonWords.values()];
  const allWords = [...contentWords.values()];
  const contentWordIdsJson = JSON.stringify([...contentWords.keys()]);
  const lessonWordIdsJson = JSON.stringify([...lessonWords.keys()]);

  const legacyIdSet = new Set<string>();
  const vocabPacks = content.vocabPacks ?? [];
  const sortedVocabPacks = [...vocabPacks].sort((a, b) =>
    a.packId < b.packId ? -1 : a.packId > b.packId ? 1 : 0,
  );
  for (const pack of sortedVocabPacks) {
    for (const word of pack.words) {
      if (typeof word.legacyWordId === 'string' && word.legacyWordId.length > 0) {
        legacyIdSet.add(word.legacyWordId);
      }
    }
  }
  const vocabLegacyWordIdsJson =
    legacyIdSet.size > 0 ? JSON.stringify([...legacyIdSet]) : null;

  const sortedGrammarUnits = [...(content.grammarUnits ?? [])]
    .filter((unit) => unit.questions.length > 0)
    .sort(compareGrammarUnits);
  const sortedReadingSets = [...(content.readingSets ?? [])]
    .filter((set) => set.questions.length > 0)
    .sort(compareReadingSets);

  const grammarQuestionLookup = new Map<
    string,
    { unit: GrammarUnitIndex; question: GrammarQuestionIndex }
  >();
  const readingQuestionLookup = new Map<
    string,
    { set: ReadingSetIndex; question: ReadingQuestionIndex }
  >();
  const answerKeyLookup = new Map<string, number>();

  for (const unit of sortedGrammarUnits) {
    for (const question of unit.questions) {
      grammarQuestionLookup.set(question.id, { unit, question });
      answerKeyLookup.set(question.id, question.answerIndex);
    }
  }
  for (const set of sortedReadingSets) {
    for (const question of set.questions) {
      readingQuestionLookup.set(question.id, { set, question });
      answerKeyLookup.set(question.id, question.answerIndex);
    }
  }

  const index: ContentIndex = {
    contentWords,
    lessonWords,
    allWords,
    lessonWordList,
    contentWordIdsJson,
    lessonWordIdsJson,
    vocabLegacyWordIdsJson,
    sortedVocabPacks,
    sortedGrammarUnits,
    sortedReadingSets,
    grammarQuestionLookup,
    readingQuestionLookup,
    answerKeyLookup,
  };
  contentIndexCache.set(content, index);
  return index;
}

export function canFillReviewOptionsFromDueWords(
  selected: readonly { word: Word }[],
  allDueWords: readonly Word[],
): boolean {
  if (selected.length === 0) return true;
  if (allDueWords.length < 3) return false;

  // Fast path: 7 mutually-disjoint (normalized english, normalized meaning) pairs guarantee
  // 3 distractors for any target under any greedy pick order (target + 2 picks block at most 6 pairs).
  if (allDueWords.length >= 7) {
    const seenEnglish = new Set<string>();
    const seenMeaning = new Set<string>();
    let disjointCount = 0;
    for (let i = 0; i < allDueWords.length; i++) {
      const word = allDueWords[i];
      const english = normalized(word.english);
      const meaning = normalized(word.meaning);
      if (!seenEnglish.has(english) && !seenMeaning.has(meaning)) {
        seenEnglish.add(english);
        seenMeaning.add(meaning);
        disjointCount++;
        if (disjointCount >= 7) {
          return true;
        }
      }
    }
  }

  const englishCounts = new Map<string, number>();
  const meaningCounts = new Map<string, number>();
  const normalizedDue = new Array<{ english: string; meaning: string }>(allDueWords.length);

  for (let i = 0; i < allDueWords.length; i++) {
    const word = allDueWords[i];
    const english = normalized(word.english);
    const meaning = normalized(word.meaning);
    normalizedDue[i] = { english, meaning };
    englishCounts.set(english, (englishCounts.get(english) ?? 0) + 1);
    meaningCounts.set(meaning, (meaningCounts.get(meaning) ?? 0) + 1);
  }

  // A globally isolated candidate shares neither normalized english nor meaning with any other due word,
  // so no greedy distractor choice can block it. Any target word can collide with at most 2 isolated candidates
  // (1 by english, 1 by meaning), so >= 5 isolated candidates guarantee 3 distractors for every target.
  let totalIsolated = 0;
  let isolatedByEnglish: Map<string, string> | null = null;
  let isolatedMeanings: Set<string> | null = null;

  for (let i = 0; i < normalizedDue.length; i++) {
    const pair = normalizedDue[i];
    if (englishCounts.get(pair.english) === 1 && meaningCounts.get(pair.meaning) === 1) {
      totalIsolated++;
      if (totalIsolated >= 5) {
        return true;
      }
      if (!isolatedByEnglish) {
        isolatedByEnglish = new Map();
        isolatedMeanings = new Set();
      }
      isolatedByEnglish.set(pair.english, pair.meaning);
      isolatedMeanings!.add(pair.meaning);
    }
  }

  if (totalIsolated < 3) return false;

  for (const { word } of selected) {
    const targetEnglish = normalized(word.english);
    const targetMeaning = normalized(word.meaning);
    let blocked = 0;
    const matchedMeaning = isolatedByEnglish!.get(targetEnglish);
    if (matchedMeaning !== undefined) {
      blocked++;
    }
    if (isolatedMeanings!.has(targetMeaning) && matchedMeaning !== targetMeaning) {
      blocked++;
    }
    if (totalIsolated - blocked < 3) return false;
  }

  return true;
}

function snapshotStatements(
  db: D1Database,
  userId: string,
  today: string,
  contentIndex: ContentIndex,
): D1PreparedStatement[] {
  const contentWordIdsJson = contentIndex.contentWordIdsJson;
  const statements: D1PreparedStatement[] = [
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
        'SELECT word_id, stage, mastered, next_review_day, review_count FROM word_progress WHERE user_id = ? AND mastered = 0 AND next_review_day <= ? ORDER BY next_review_day ASC, word_id ASC',
      )
      .bind(userId, today),
    db
      .prepare('SELECT COUNT(*) AS count FROM word_progress WHERE user_id = ? AND mastered = 1')
      .bind(userId),
    db
      .prepare(
        `SELECT next_review_day, COUNT(*) AS count
         FROM word_progress
         WHERE user_id = ? AND mastered = 0
           AND next_review_day = (
             SELECT next_review_day
             FROM word_progress
             WHERE user_id = ? AND mastered = 0 AND next_review_day > ?
               AND word_id IN (SELECT value FROM json_each(?))
             ORDER BY next_review_day ASC
             LIMIT 1
           )
           AND word_id IN (SELECT value FROM json_each(?))
         GROUP BY next_review_day`,
      )
      .bind(userId, userId, today, contentWordIdsJson, contentWordIdsJson),
    db
      .prepare('SELECT lesson_number, completed_at FROM lesson_progress WHERE user_id = ?')
      .bind(userId),
    db
      .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
      .bind(userId),
    db
      .prepare(
        `SELECT (
           EXISTS (SELECT 1 FROM sessions WHERE user_id = ?)
           OR EXISTS (SELECT 1 FROM lesson_progress WHERE user_id = ?)
           OR EXISTS (SELECT 1 FROM word_progress WHERE user_id = ?)
           OR EXISTS (SELECT 1 FROM unit_progress WHERE user_id = ?)
           OR EXISTS (SELECT 1 FROM item_progress WHERE user_id = ?)
         ) AS has_records`,
      )
      .bind(userId, userId, userId, userId, userId),
    db
      .prepare(
        "SELECT unit_type, unit_id, stage, completed_at FROM unit_progress WHERE user_id = ? AND unit_type IN ('vocab', 'grammar', 'reading') ORDER BY unit_type ASC, unit_id ASC",
      )
      .bind(userId),
    db
      .prepare(
        "SELECT item_id, skill, tag, attempts, correct_count, review_stage, mastered, next_review_day, last_answered_at FROM item_progress WHERE user_id = ? AND mastered = 0 AND skill IN ('grammar', 'reading') AND next_review_day <= ? ORDER BY next_review_day ASC, item_id ASC",
      )
      .bind(userId, today),
  ];

  if (contentIndex.vocabLegacyWordIdsJson !== null) {
    statements.push(
      db
        .prepare(
          `SELECT word_id
           FROM word_progress
           WHERE user_id = ?
             AND word_id IN (SELECT value FROM json_each(?))
             AND (
               SELECT COUNT(*)
               FROM lesson_progress
               WHERE user_id = ? AND lesson_number BETWEEN 1 AND ?
             ) = ?`,
        )
        .bind(
          userId,
          contentIndex.vocabLegacyWordIdsJson,
          userId,
          CORE_LESSON_COUNT,
          CORE_LESSON_COUNT,
        ),
    );
  }

  return statements;
}

function parseSnapshotResults(
  results: D1Result<Record<string, unknown>>[],
  offset: number,
  today: string,
  hasLegacyQuery: boolean,
): SnapshotData {
  const sessionRows = results[offset].results as unknown as SessionRow[];
  const answerRows = results[offset + 1].results as unknown as AnswerRow[];
  const dueWordRows = results[offset + 2].results as unknown as WordProgressRow[];
  const masteredCountRow =
    (results[offset + 3].results[0] as unknown as CountRow | undefined) ?? null;
  const nextFutureRow =
    (results[offset + 4].results[0] as unknown as NextFutureReviewRow | undefined) ?? null;
  const lessonRows = results[offset + 5].results as unknown as LessonProgressRow[];
  const syncRow =
    (results[offset + 6].results[0] as unknown as UserSyncRow | undefined) ?? null;
  const hasRecordsRow =
    (results[offset + 7].results[0] as unknown as HasRecordsRow | undefined) ?? null;
  const unitRows = results[offset + 8].results as unknown as UnitProgressRow[];
  const dueItemRows = results[offset + 9].results as unknown as ItemProgressRow[];
  const legacyWordRows = hasLegacyQuery
    ? (results[offset + 10].results as unknown as { word_id: string }[])
    : [];

  const vocabUnitRows: UnitProgressRow[] = [];
  const completedVocabPacks = new Set<string>();
  const completedGrammarUnits = new Set<string>();
  const completedReadingSets = new Set<string>();
  for (const row of unitRows) {
    const unitType = row.unit_type ?? 'vocab';
    if (unitType === 'vocab') {
      vocabUnitRows.push(row);
      completedVocabPacks.add(row.unit_id);
    } else if (unitType === 'grammar') {
      completedGrammarUnits.add(row.unit_id);
    } else if (unitType === 'reading') {
      completedReadingSets.add(row.unit_id);
    }
  }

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
  const todayHasCompletedWordSession = todayCompletedRows.some((row) => {
    const parsed = parsePlan(row.plan_json);
    return (
      parsed.sessionType !== 'grammar' &&
      parsed.sessionType !== 'reading' &&
      parsed.grammarUnit == null &&
      parsed.readingSet == null
    );
  });
  const todayCompletedLessonCount = sessionRows.filter(
    (row) => row.day === today && row.lesson_completed_at !== null,
  ).length;

  return {
    today,
    activeRow,
    todayLatestCompleted,
    todayHasCompletedWordSession,
    todayCompletedLessonCount,
    answersBySession,
    dueWordProgress: dueWordRows.map(toWordProgress),
    dueItemProgress: dueItemRows.map(toItemProgress),
    masteredWordCount: Number(masteredCountRow?.count ?? 0),
    nextFutureReview:
      nextFutureRow && nextFutureRow.next_review_day
        ? { day: nextFutureRow.next_review_day, count: Number(nextFutureRow.count) }
        : null,
    lessonRows,
    completedLessons: new Set(lessonRows.map((row) => row.lesson_number)),
    vocabUnitRows,
    completedVocabPacks,
    completedGrammarUnits,
    completedReadingSets,
    existingLegacyWordIds: new Set(legacyWordRows.map((row) => row.word_id)),
    syncRevision: syncRow ? syncRow.revision : null,
    hasExistingRecords: Number(hasRecordsRow?.has_records ?? 0) === 1,
  };
}

async function readSnapshot(
  db: D1Database,
  userId: string,
  content: ContentData,
  nowMs: number,
): Promise<SnapshotData> {
  const today = kstDay(nowMs);
  const contentIndex = getContentIndex(content);
  const results = await db.batch(snapshotStatements(db, userId, today, contentIndex));
  return parseSnapshotResults(results, 0, today, contentIndex.vocabLegacyWordIdsJson !== null);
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

function computeNextReviewFromSummary(
  dueCount: number,
  nextFutureReview: { day: string; count: number } | null,
  today: string,
  deferDueToTomorrow: boolean,
): NextReviewInfo | null {
  if (dueCount > 0) {
    if (!deferDueToTomorrow) {
      return { day: today, count: Math.min(dueCount, MAX_DAILY_REVIEWS) };
    }
    const tomorrow = addDays(today, 1);
    const tomorrowCount =
      nextFutureReview && nextFutureReview.day === tomorrow ? nextFutureReview.count : 0;
    return {
      day: tomorrow,
      count: Math.min(dueCount + tomorrowCount, MAX_DAILY_REVIEWS),
    };
  }
  if (!nextFutureReview) return null;
  return {
    day: nextFutureReview.day,
    count: Math.min(nextFutureReview.count, MAX_DAILY_REVIEWS),
  };
}

function resolveVocabPackSelection(
  content: ContentData,
  contentIndex: ContentIndex,
  completedLessons: ReadonlySet<number>,
  completedVocabPacks: ReadonlySet<string>,
  existingLegacyWordIds: ReadonlySet<string>,
): ResolvedVocabPackSelection {
  if (
    contentIndex.sortedVocabPacks.length === 0 ||
    !hasCompletedCoreLessons(completedLessons)
  ) {
    return { autoExemptPacks: [], nextPack: null };
  }
  if (selectNextLesson(content.lessons, completedLessons) !== null) {
    return { autoExemptPacks: [], nextPack: null };
  }
  return selectNextVocabPackWithExemptions(
    contentIndex.sortedVocabPacks,
    completedVocabPacks,
    existingLegacyWordIds,
  );
}

function buildAppStateFromSnapshot(
  snapshot: SnapshotData,
  content: ContentData,
  visibleSession: SessionPayload | null,
  logoutUrl: string | null,
): AppStatePayload {
  const contentIndex = getContentIndex(content);
  const due = selectDueReviews(snapshot.dueWordProgress, contentIndex.contentWords, snapshot.today);
  const nextLessonCandidate = selectNextLesson(content.lessons, snapshot.completedLessons);
  const vocabSelection = resolveVocabPackSelection(
    content,
    contentIndex,
    snapshot.completedLessons,
    snapshot.completedVocabPacks,
    snapshot.existingLegacyWordIds,
  );
  const nextVocabPackCandidate = vocabSelection.nextPack;
  const nextLesson =
    due.skipNewLesson || !nextLessonCandidate ? null : toLessonBrief(nextLessonCandidate);
  const nextVocabPack =
    due.skipNewLesson || !nextVocabPackCandidate
      ? null
      : toVocabPackBrief(nextVocabPackCandidate);
  const deferDueToTomorrow =
    snapshot.todayHasCompletedWordSession && nextLesson === null && nextVocabPack === null;
  const nextReview = computeNextReviewFromSummary(
    due.totalDueCount,
    snapshot.nextFutureReview,
    snapshot.today,
    deferDueToTomorrow,
  );

  let completedVocabPackCount = 0;
  for (const pack of contentIndex.sortedVocabPacks) {
    if (snapshot.completedVocabPacks.has(pack.packId)) {
      completedVocabPackCount++;
    }
  }

  const postCoreUnlocked =
    hasCompletedCoreLessons(snapshot.completedLessons) && nextLessonCandidate === null;
  const nextGrammarCandidate = postCoreUnlocked
    ? selectNextGrammarUnit(contentIndex.sortedGrammarUnits, snapshot.completedGrammarUnits)
    : null;
  const excludeGrammarIds = nextGrammarCandidate
    ? new Set(nextGrammarCandidate.questions.map((q) => q.id))
    : undefined;
  const dueGrammar = postCoreUnlocked
    ? selectDueItemReviews(
        snapshot.dueItemProgress,
        'grammar',
        contentIndex.grammarQuestionLookup,
        snapshot.today,
        excludeGrammarIds,
      )
    : { totalDueCount: 0, selected: [] };

  let completedGrammarUnitCount = 0;
  for (const unit of contentIndex.sortedGrammarUnits) {
    if (snapshot.completedGrammarUnits.has(unit.unitId)) {
      completedGrammarUnitCount++;
    }
  }

  const nextReadingCandidate = postCoreUnlocked
    ? selectNextReadingSet(contentIndex.sortedReadingSets, snapshot.completedReadingSets)
    : null;
  const excludeReadingIds = nextReadingCandidate
    ? new Set(nextReadingCandidate.questions.map((q) => q.id))
    : undefined;
  const dueReading = postCoreUnlocked
    ? selectDueItemReviews(
        snapshot.dueItemProgress,
        'reading',
        contentIndex.readingQuestionLookup,
        snapshot.today,
        excludeReadingIds,
      )
    : { totalDueCount: 0, selected: [] };

  let completedReadingSetCount = 0;
  for (const set of contentIndex.sortedReadingSets) {
    if (snapshot.completedReadingSets.has(set.setId)) {
      completedReadingSetCount++;
    }
  }

  return {
    today: snapshot.today,
    dueReviewCount: due.selected.length,
    totalDueReviewCount: due.totalDueCount,
    nextLesson,
    nextVocabPack,
    nextGrammarUnit: nextGrammarCandidate ? toGrammarUnitBrief(nextGrammarCandidate) : null,
    nextReadingSet: nextReadingCandidate ? toReadingSetBrief(nextReadingCandidate) : null,
    nextLessonSkippedByReviews:
      due.skipNewLesson && (nextLessonCandidate !== null || nextVocabPackCandidate !== null),
    masteredWordCount: snapshot.masteredWordCount,
    completedLessonCount: snapshot.completedLessons.size,
    totalLessonCount: content.lessons.length,
    completedVocabPackCount,
    totalVocabPackCount: contentIndex.sortedVocabPacks.length,
    completedGrammarUnitCount,
    totalGrammarUnitCount: contentIndex.sortedGrammarUnits.length,
    dueGrammarReviewCount: dueGrammar.selected.length,
    completedReadingSetCount,
    totalReadingSetCount: contentIndex.sortedReadingSets.length,
    dueReadingReviewCount: dueReading.selected.length,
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
  const snapshot = await readSnapshot(db, userId, content, nowMs);
  return buildAppStateFromSnapshot(
    snapshot,
    content,
    selectVisibleSession(snapshot, nowMs),
    logoutUrl,
  );
}

function snapshotHasExistingRecords(snapshot: SnapshotData): boolean {
  return snapshot.hasExistingRecords;
}

function snapshotChanged(before: SnapshotData, after: SnapshotData): boolean {
  return (
    before.syncRevision !== after.syncRevision ||
    before.hasExistingRecords !== after.hasExistingRecords ||
    before.activeRow?.session_id !== after.activeRow?.session_id ||
    before.activeRow?.version !== after.activeRow?.version ||
    before.activeRow?.status !== after.activeRow?.status ||
    before.todayLatestCompleted?.session_id !== after.todayLatestCompleted?.session_id ||
    before.completedLessons.size !== after.completedLessons.size ||
    before.completedVocabPacks.size !== after.completedVocabPacks.size ||
    before.completedGrammarUnits.size !== after.completedGrammarUnits.size ||
    before.completedReadingSets.size !== after.completedReadingSets.size ||
    before.existingLegacyWordIds.size !== after.existingLegacyWordIds.size ||
    before.masteredWordCount !== after.masteredWordCount ||
    before.dueWordProgress.length !== after.dueWordProgress.length ||
    before.dueItemProgress.length !== after.dueItemProgress.length
  );
}

function buildRevisionLockStatement(
  db: D1Database,
  userId: string,
  snapshot: SnapshotData,
): D1PreparedStatement {
  const expiredPrev = snapshot.activeRow;
  const expectedRevision = snapshot.syncRevision;

  if (expectedRevision !== null) {
    if (expiredPrev) {
      return db
        .prepare(
          `UPDATE user_sync
           SET revision = revision + 1
           WHERE user_id = ? AND revision = ?
             AND EXISTS (
               SELECT 1 FROM sessions
               WHERE user_id = ? AND session_id = ? AND status = 'active' AND version = ?
             )`,
        )
        .bind(
          userId,
          expectedRevision,
          userId,
          expiredPrev.session_id,
          expiredPrev.version,
        );
    }
    return db
      .prepare('UPDATE user_sync SET revision = revision + 1 WHERE user_id = ? AND revision = ?')
      .bind(userId, expectedRevision);
  }
  if (expiredPrev) {
    return db
      .prepare(
        `INSERT INTO user_sync (user_id, revision)
         SELECT ?, 1
         WHERE NOT EXISTS (SELECT 1 FROM user_sync WHERE user_id = ?)
           AND EXISTS (
             SELECT 1 FROM sessions
             WHERE user_id = ? AND session_id = ? AND status = 'active' AND version = ?
           )`,
      )
      .bind(userId, userId, userId, expiredPrev.session_id, expiredPrev.version);
  }
  if (snapshotHasExistingRecords(snapshot)) {
    return db
      .prepare(
        `INSERT INTO user_sync (user_id, revision)
         SELECT ?, 1
         WHERE NOT EXISTS (SELECT 1 FROM user_sync WHERE user_id = ?)
           AND (
             EXISTS (SELECT 1 FROM sessions WHERE user_id = ?)
             OR EXISTS (SELECT 1 FROM lesson_progress WHERE user_id = ?)
             OR EXISTS (SELECT 1 FROM word_progress WHERE user_id = ?)
             OR EXISTS (SELECT 1 FROM unit_progress WHERE user_id = ?)
             OR EXISTS (SELECT 1 FROM item_progress WHERE user_id = ?)
           )`,
      )
      .bind(userId, userId, userId, userId, userId, userId, userId);
  }
  return db
    .prepare(
      `INSERT INTO user_sync (user_id, revision)
       SELECT ?, 1
       WHERE NOT EXISTS (SELECT 1 FROM user_sync WHERE user_id = ?)
         AND NOT EXISTS (SELECT 1 FROM sessions WHERE user_id = ?)
         AND NOT EXISTS (SELECT 1 FROM lesson_progress WHERE user_id = ?)
         AND NOT EXISTS (SELECT 1 FROM word_progress WHERE user_id = ?)
         AND NOT EXISTS (SELECT 1 FROM unit_progress WHERE user_id = ?)
         AND NOT EXISTS (SELECT 1 FROM item_progress WHERE user_id = ?)`,
    )
    .bind(userId, userId, userId, userId, userId, userId, userId);
}

function withRecordedAutoExemptPacks(
  snapshot: SnapshotData,
  autoExemptPacks: readonly VocabPack[],
): SnapshotData {
  if (autoExemptPacks.length === 0) return snapshot;
  const completedVocabPacks = new Set(snapshot.completedVocabPacks);
  for (const pack of autoExemptPacks) {
    completedVocabPacks.add(pack.packId);
  }
  return {
    ...snapshot,
    completedVocabPacks,
  };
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
  mode: SessionMode = 'vocab',
): Promise<StartSessionResult> {
  const snapshot = await readSnapshot(db, userId, content, nowMs);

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

  const contentIndex = getContentIndex(content);
  const nextLessonCandidate = selectNextLesson(content.lessons, snapshot.completedLessons);
  const postCoreUnlocked =
    hasCompletedCoreLessons(snapshot.completedLessons) && nextLessonCandidate === null;

  let plan: SessionPlan;
  let autoExemptPacks: VocabPack[] = [];

  if (mode === 'grammar' || mode === 'reading') {
    const visible = snapshot.todayLatestCompleted
      ? toSessionPayload(
          snapshot.todayLatestCompleted,
          parsePlan(snapshot.todayLatestCompleted.plan_json),
          snapshot.answersBySession.get(snapshot.todayLatestCompleted.session_id) ?? [],
        )
      : null;

    if (!postCoreUnlocked) {
      return {
        kind: 'ok',
        state: buildAppStateFromSnapshot(snapshot, content, visible, logoutUrl),
      };
    }

    if (mode === 'grammar') {
      const nextGrammarUnit = selectNextGrammarUnit(
        contentIndex.sortedGrammarUnits,
        snapshot.completedGrammarUnits,
      );
      const excludeIds = nextGrammarUnit
        ? new Set(nextGrammarUnit.questions.map((q) => q.id))
        : undefined;
      const dueGrammar = selectDueItemReviews(
        snapshot.dueItemProgress,
        'grammar',
        contentIndex.grammarQuestionLookup,
        snapshot.today,
        excludeIds,
      );
      if (dueGrammar.selected.length === 0 && !nextGrammarUnit) {
        return {
          kind: 'ok',
          state: buildAppStateFromSnapshot(snapshot, content, visible, logoutUrl),
        };
      }
      plan = buildGrammarSessionPlan({
        dueReviews: dueGrammar.selected.map(({ entry }) => entry),
        unit: nextGrammarUnit,
      });
    } else {
      const nextReadingSet = selectNextReadingSet(
        contentIndex.sortedReadingSets,
        snapshot.completedReadingSets,
      );
      const excludeIds = nextReadingSet
        ? new Set(nextReadingSet.questions.map((q) => q.id))
        : undefined;
      const dueReading = selectDueItemReviews(
        snapshot.dueItemProgress,
        'reading',
        contentIndex.readingQuestionLookup,
        snapshot.today,
        excludeIds,
      );
      if (dueReading.selected.length === 0 && !nextReadingSet) {
        return {
          kind: 'ok',
          state: buildAppStateFromSnapshot(snapshot, content, visible, logoutUrl),
        };
      }
      plan = buildReadingSessionPlan({
        dueReviews: dueReading.selected.map(({ entry }) => entry),
        set: nextReadingSet,
      });
    }
  } else {
    // 2. Determine reviews and next lesson or vocab pack for today from the current snapshot.
    const due = selectDueReviews(snapshot.dueWordProgress, contentIndex.contentWords, snapshot.today);
    const vocabSelection = resolveVocabPackSelection(
      content,
      contentIndex,
      snapshot.completedLessons,
      snapshot.completedVocabPacks,
      snapshot.existingLegacyWordIds,
    );
    const lessonForSession = due.skipNewLesson ? null : nextLessonCandidate;
    const vocabPackForSession = due.skipNewLesson ? null : vocabSelection.nextPack;
    autoExemptPacks = due.skipNewLesson ? [] : vocabSelection.autoExemptPacks;
    const hasNewUnitForSession = lessonForSession !== null || vocabPackForSession !== null;
    const shouldCreateSession = snapshot.todayHasCompletedWordSession
      ? hasNewUnitForSession
      : due.selected.length > 0 || hasNewUnitForSession;

    // If no new session is needed, still persist any fully-exempt vocab packs under revision lock.
    if (!shouldCreateSession) {
      const visible = snapshot.todayLatestCompleted
        ? toSessionPayload(
            snapshot.todayLatestCompleted,
            parsePlan(snapshot.todayLatestCompleted.plan_json),
            snapshot.answersBySession.get(snapshot.todayLatestCompleted.session_id) ?? [],
          )
        : null;
      if (autoExemptPacks.length === 0) {
        return {
          kind: 'ok',
          state: buildAppStateFromSnapshot(snapshot, content, visible, logoutUrl),
        };
      }

      const exemptStatements: D1PreparedStatement[] = [
        buildRevisionLockStatement(db, userId, snapshot),
        db.prepare(ASSERT_USER_SYNC_UPDATED_SQL),
        ...autoExemptPacks.map((pack) =>
          db
            .prepare(
              "INSERT INTO unit_progress (user_id, unit_type, unit_id, stage, completed_at) VALUES (?, 'vocab', ?, ?, ?) ON CONFLICT(user_id, unit_type, unit_id) DO NOTHING",
            )
            .bind(userId, pack.packId, pack.stage, nowMs),
        ),
      ];
      try {
        await db.batch(exemptStatements);
      } catch (error) {
        if (!isConstraintError(error)) {
          throw error;
        }
        const nextSnapshot = await readSnapshot(db, userId, content, nowMs);
        if (!snapshotChanged(snapshot, nextSnapshot)) {
          throw error;
        }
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

      return {
        kind: 'ok',
        state: buildAppStateFromSnapshot(
          withRecordedAutoExemptPacks(snapshot, autoExemptPacks),
          content,
          visible,
          logoutUrl,
        ),
      };
    }

    // Only include vocab pack words in distractor pools once core lessons 1~20 are completed.
    const vocabStageUnlocked = hasCompletedCoreLessons(snapshot.completedLessons);
    const reviewOptionWordsMap = vocabStageUnlocked
      ? contentIndex.contentWords
      : contentIndex.lessonWords;
    const reviewOptionWordIdsJson = vocabStageUnlocked
      ? contentIndex.contentWordIdsJson
      : contentIndex.lessonWordIdsJson;
    const optionAllWords = vocabStageUnlocked
      ? contentIndex.allWords
      : contentIndex.lessonWordList;

    // Only read learned content word IDs when today's due words alone cannot guarantee 3 review distractors.
    const learnedWords: Word[] = [];
    if (!canFillReviewOptionsFromDueWords(due.selected, due.allDueWords)) {
      const learnedRows = await db
        .prepare(
          `SELECT word_id
           FROM word_progress
           WHERE user_id = ?
             AND word_id IN (SELECT value FROM json_each(?))
           ORDER BY word_id ASC`,
        )
        .bind(userId, reviewOptionWordIdsJson)
        .all<{ word_id: string }>();
      for (const row of learnedRows.results) {
        const word = reviewOptionWordsMap.get(row.word_id);
        if (word) learnedWords.push(word);
      }
    }

    plan = buildSessionPlan({
      reviews: due.selected,
      lesson: lessonForSession,
      vocabPack: vocabPackForSession,
      pools: {
        dueWords: due.allDueWords,
        learnedWords,
        allWords: optionAllWords,
      },
      random,
    });
  }
  const planJson = serializeSessionPlan(plan);
  const sessionId = crypto.randomUUID();
  const expiredPrev = snapshot.activeRow;

  // Optimistic lock via user_sync.revision (creating the row at revision 1 when absent).
  // A revision mismatch or concurrent delete makes the first statement modify 0 rows cleanly,
  // so subsequent WHERE changes() = 1 writes become no-ops and we distinguish races (409) from DB errors (500).
  const statements: D1PreparedStatement[] = [buildRevisionLockStatement(db, userId, snapshot)];

  if (expiredPrev) {
    statements.push(
      db
        .prepare(
          `UPDATE sessions
           SET status = 'expired', version = version + 1
           WHERE user_id = ? AND session_id = ? AND status = 'active' AND version = ?
             AND changes() = 1`,
        )
        .bind(userId, expiredPrev.session_id, expiredPrev.version),
    );
  }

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

  for (const pack of autoExemptPacks) {
    statements.push(
      db
        .prepare(
          `INSERT INTO unit_progress (user_id, unit_type, unit_id, stage, completed_at)
           SELECT ?, 'vocab', ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM sessions WHERE user_id = ? AND session_id = ?)
           ON CONFLICT(user_id, unit_type, unit_id) DO NOTHING`,
        )
        .bind(userId, pack.packId, pack.stage, nowMs, userId, sessionId),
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
    const nextSnapshot = await readSnapshot(db, userId, content, nowMs);
    if (!snapshotChanged(snapshot, nextSnapshot)) {
      // Nothing actually changed in DB -> surface the real error as 500.
      throw error;
    }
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
    const nextSnapshot = await readSnapshot(db, userId, content, nowMs);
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
    state: buildAppStateFromSnapshot(
      withRecordedAutoExemptPacks(snapshot, autoExemptPacks),
      content,
      createdSession,
      logoutUrl,
    ),
  };
}

export type SubmitAnswerResult =
  | { kind: 'ok'; payload: AnswerResponsePayload }
  | { kind: 'not_found' }
  | { kind: 'bad_request'; message: string }
  | { kind: 'conflict'; state: AppStatePayload };

function resolveCorrectIndexForSlot(
  plan: SessionPlan,
  slot: string,
  contentIndex: ContentIndex,
): number | undefined {
  const found = findQuestionBySlot(plan, slot);
  if (!found) return undefined;
  const q = found.question;
  if (q.kind === 'grammar-question' || q.kind === 'reading-question') {
    return contentIndex.answerKeyLookup.get(q.questionId);
  }
  return undefined;
}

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
  const contentIndex = getContentIndex(content);
  const correctIndex = resolveCorrectIndexForSlot(plan, existingAnswer.slot, contentIndex);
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
      ...(correctIndex !== undefined ? { correctIndex } : {}),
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
  const contentIndex = getContentIndex(content);
  const results = await db.batch([
    db
      .prepare(`SELECT ${SELECT_SESSION_COLUMNS} FROM sessions WHERE user_id = ? AND session_id = ?`)
      .bind(userId, sessionId),
    db
      .prepare(
        'SELECT session_id, slot, answer_id, correct, answered_at FROM answers WHERE user_id = ? AND session_id = ? ORDER BY answered_at ASC',
      )
      .bind(userId, sessionId),
    ...snapshotStatements(db, userId, today, contentIndex),
  ]);
  const latestSession = (results[0].results[0] as unknown as SessionRow | undefined) ?? null;
  if (!latestSession) {
    return { kind: 'not_found' };
  }
  const latestAnswers = (results[1].results as unknown as AnswerRow[]).map(toSavedAnswer);
  const snapshot = parseSnapshotResults(
    results,
    2,
    today,
    contentIndex.vocabLegacyWordIdsJson !== null,
  );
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
    db
      .prepare('SELECT revision FROM user_sync WHERE user_id = ?')
      .bind(userId),
  ]);

  const sessionRow = (initialBatch[0].results[0] as unknown as SessionRow | undefined) ?? null;
  const existingById = (initialBatch[1].results[0] as unknown as AnswerRow | undefined) ?? null;
  const savedAnswerRows = initialBatch[2].results as unknown as AnswerRow[];
  const savedAnswers = savedAnswerRows.map(toSavedAnswer);
  const syncRow =
    (initialBatch[3].results[0] as unknown as UserSyncRow | undefined) ?? null;
  const syncRevision = syncRow ? syncRow.revision : null;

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

  const contentIndex = getContentIndex(content);
  const graded = validateAndGradeAnswer(
    currentProgress.nextQuestion,
    req.response,
    contentIndex.answerKeyLookup,
  );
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

  const vocabPack = plan.vocabPack ?? null;
  const grammarUnit = plan.grammarUnit ?? null;
  const readingSet = plan.readingSet ?? null;
  const lessonJustCompleted =
    plan.lesson !== null &&
    sessionRow.lesson_completed_at === null &&
    nextProgress.initialCompleted;
  const vocabPackJustCompleted =
    vocabPack !== null &&
    sessionRow.lesson_completed_at === null &&
    nextProgress.completed;
  const grammarUnitJustCompleted =
    grammarUnit !== null &&
    sessionRow.lesson_completed_at === null &&
    nextProgress.completed;
  const readingSetJustCompleted =
    readingSet !== null &&
    sessionRow.lesson_completed_at === null &&
    nextProgress.completed;
  const sessionJustCompleted = nextProgress.completed;
  const nextStatus: SessionStatus = sessionJustCompleted ? 'completed' : 'active';
  const nextCompletedAt = sessionJustCompleted ? answeredAt : null;
  const nextDurationSeconds = sessionJustCompleted
    ? computeStudyDurationSeconds(
        sessionRow.started_at,
        nextAnswers.map((answer) => answer.answeredAt),
      )
    : null;
  const nextLessonCompletedAt =
    lessonJustCompleted ||
    vocabPackJustCompleted ||
    grammarUnitJustCompleted ||
    readingSetJustCompleted
      ? answeredAt
      : sessionRow.lesson_completed_at;

  const isFirstReview =
    currentProgress.nextQuestion.kind === 'review' && currentProgress.round === 0;
  let reviewWordId: string | null = null;
  let readWordProgress: WordProgressRow | null = null;
  let trackedItemId: string | null = null;
  let readItemProgress: ItemProgressRow | null = null;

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
  } else if (
    currentProgress.nextQuestion.kind === 'grammar-question' ||
    currentProgress.nextQuestion.kind === 'reading-question'
  ) {
    const itemId = currentProgress.nextQuestion.questionId;
    const skill: ItemSkill =
      currentProgress.nextQuestion.kind === 'grammar-question' ? 'grammar' : 'reading';
    const tag =
      currentProgress.nextQuestion.kind === 'grammar-question'
        ? currentProgress.nextQuestion.grammarTag
        : currentProgress.nextQuestion.questionType;
    trackedItemId = itemId;
    const ipRow = await db
      .prepare(
        'SELECT item_id, skill, tag, attempts, correct_count, review_stage, mastered, next_review_day, last_answered_at FROM item_progress WHERE user_id = ? AND item_id = ?',
      )
      .bind(userId, itemId)
      .first<ItemProgressRow>();

    readItemProgress = ipRow;
    const updatedItem = applyItemReviewResult(
      ipRow ? toItemProgress(ipRow) : null,
      itemId,
      skill,
      tag,
      graded.correct,
      kstDay(answeredAt),
      answeredAt,
    );
    if (updatedItem) {
      if (ipRow) {
        statements.push(
          db
            .prepare(
              `UPDATE item_progress
               SET tag = ?, attempts = ?, correct_count = ?, review_stage = ?, mastered = ?, next_review_day = ?, last_answered_at = ?
               WHERE user_id = ? AND item_id = ?
                 AND attempts = ? AND correct_count = ? AND review_stage = ? AND mastered = ? AND next_review_day IS ? AND last_answered_at = ?`,
            )
            .bind(
              updatedItem.tag,
              updatedItem.attempts,
              updatedItem.correctCount,
              updatedItem.reviewStage,
              updatedItem.mastered ? 1 : 0,
              updatedItem.nextReviewDay,
              updatedItem.lastAnsweredAt,
              userId,
              itemId,
              ipRow.attempts,
              ipRow.correct_count,
              ipRow.review_stage,
              ipRow.mastered,
              ipRow.next_review_day,
              ipRow.last_answered_at,
            ),
        );
        statements.push(db.prepare(ASSERT_ITEM_PROGRESS_UPDATED_SQL));
      } else {
        statements.push(
          db
            .prepare(
              `INSERT INTO item_progress (
                user_id, item_id, skill, tag, attempts, correct_count, review_stage, mastered, next_review_day, last_answered_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              userId,
              updatedItem.itemId,
              updatedItem.skill,
              updatedItem.tag,
              updatedItem.attempts,
              updatedItem.correctCount,
              updatedItem.reviewStage,
              updatedItem.mastered ? 1 : 0,
              updatedItem.nextReviewDay,
              updatedItem.lastAnsweredAt,
            ),
        );
      }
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
  } else if (vocabPackJustCompleted && vocabPack) {
    statements.push(
      db
        .prepare(
          "INSERT INTO unit_progress (user_id, unit_type, unit_id, stage, completed_at) VALUES (?, 'vocab', ?, ?, ?)",
        )
        .bind(userId, vocabPack.packId, vocabPack.stage, answeredAt),
    );
    const firstReviewDay = addDays(kstDay(answeredAt), 1);
    for (const wordId of vocabPack.wordIds) {
      statements.push(
        db
          .prepare(
            'INSERT INTO word_progress (user_id, word_id, stage, mastered, next_review_day, review_count) VALUES (?, ?, 0, 0, ?, 0) ON CONFLICT(user_id, word_id) DO NOTHING',
          )
          .bind(userId, wordId, firstReviewDay),
      );
    }
  } else if (grammarUnitJustCompleted && grammarUnit) {
    statements.push(
      db
        .prepare(
          "INSERT INTO unit_progress (user_id, unit_type, unit_id, stage, completed_at) VALUES (?, 'grammar', ?, ?, ?) ON CONFLICT(user_id, unit_type, unit_id) DO NOTHING",
        )
        .bind(userId, grammarUnit.unitId, grammarUnit.stage, answeredAt),
    );
  } else if (readingSetJustCompleted && readingSet) {
    statements.push(
      db
        .prepare(
          "INSERT INTO unit_progress (user_id, unit_type, unit_id, stage, completed_at) VALUES (?, 'reading', ?, ?, ?) ON CONFLICT(user_id, unit_type, unit_id) DO NOTHING",
        )
        .bind(userId, readingSet.setId, readingSet.stage, answeredAt),
    );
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

  if (syncRevision !== null) {
    statements.push(
      db
        .prepare('UPDATE user_sync SET revision = revision + 1 WHERE user_id = ? AND revision = ?')
        .bind(userId, syncRevision),
    );
  } else {
    // Session update above (and ASSERT_SESSION_UPDATED_SQL) already succeeded in this batch,
    // so if user_sync is still absent (e.g., active session created before revision tracking),
    // initialize it at revision 1.
    statements.push(
      db
        .prepare(
          `INSERT INTO user_sync (user_id, revision)
           SELECT ?, 1
           WHERE NOT EXISTS (SELECT 1 FROM user_sync WHERE user_id = ?)`,
        )
        .bind(userId, userId),
    );
  }
  statements.push(db.prepare(ASSERT_USER_SYNC_UPDATED_SQL));

  const completionSnapshotOffset = statements.length;
  const today = kstDay(nowMs);
  const hasLegacyQuery = contentIndex.vocabLegacyWordIdsJson !== null;
  if (sessionJustCompleted) {
    statements.push(...snapshotStatements(db, userId, today, contentIndex));
  }

  let batchResults: D1Result<Record<string, unknown>>[];
  try {
    batchResults = await db.batch(statements);
  } catch (error) {
    if (!isConstraintError(error)) {
      throw error;
    }

    const recheckStatements: D1PreparedStatement[] = [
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
      ...snapshotStatements(db, userId, today, contentIndex),
    ];
    const reviewWordRecheckIndex = reviewWordId !== null ? recheckStatements.length : -1;
    if (reviewWordId !== null) {
      recheckStatements.push(
        db
          .prepare(
            'SELECT word_id, stage, mastered, next_review_day, review_count FROM word_progress WHERE user_id = ? AND word_id = ?',
          )
          .bind(userId, reviewWordId),
      );
    }
    const trackedItemRecheckIndex = trackedItemId !== null ? recheckStatements.length : -1;
    if (trackedItemId !== null) {
      recheckStatements.push(
        db
          .prepare(
            'SELECT item_id, skill, tag, attempts, correct_count, review_stage, mastered, next_review_day, last_answered_at FROM item_progress WHERE user_id = ? AND item_id = ?',
          )
          .bind(userId, trackedItemId),
      );
    }

    const recheck = await db.batch(recheckStatements);
    const savedById = (recheck[0].results[0] as unknown as AnswerRow | undefined) ?? null;
    const latestSession = (recheck[1].results[0] as unknown as SessionRow | undefined) ?? null;
    const latestSessionAnswers = (recheck[2].results as unknown as AnswerRow[]).map(toSavedAnswer);
    const latestSnapshot = parseSnapshotResults(recheck, 3, today, hasLegacyQuery);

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
    const syncRevisionChanged = latestSnapshot.syncRevision !== syncRevision;

    let reviewProgressChanged = false;
    if (reviewWordRecheckIndex >= 0) {
      const latestWpRow =
        (recheck[reviewWordRecheckIndex].results[0] as unknown as WordProgressRow | undefined) ??
        null;
      if (readWordProgress) {
        reviewProgressChanged =
          !latestWpRow ||
          latestWpRow.stage !== readWordProgress.stage ||
          latestWpRow.mastered !== readWordProgress.mastered ||
          latestWpRow.next_review_day !== readWordProgress.next_review_day ||
          latestWpRow.review_count !== readWordProgress.review_count;
      } else {
        reviewProgressChanged = latestWpRow !== null;
      }
    }
    if (!reviewProgressChanged && trackedItemRecheckIndex >= 0) {
      const latestIpRow =
        (recheck[trackedItemRecheckIndex].results[0] as unknown as ItemProgressRow | undefined) ??
        null;
      if (readItemProgress) {
        reviewProgressChanged =
          !latestIpRow ||
          latestIpRow.attempts !== readItemProgress.attempts ||
          latestIpRow.correct_count !== readItemProgress.correct_count ||
          latestIpRow.review_stage !== readItemProgress.review_stage ||
          latestIpRow.mastered !== readItemProgress.mastered ||
          latestIpRow.next_review_day !== readItemProgress.next_review_day ||
          latestIpRow.last_answered_at !== readItemProgress.last_answered_at;
      } else {
        reviewProgressChanged = latestIpRow !== null;
      }
    }

    if (
      answerIdUsedElsewhere ||
      slotNowTaken ||
      sessionChanged ||
      reviewProgressChanged ||
      syncRevisionChanged
    ) {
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
      hasLegacyQuery,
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
      ...(graded.correctIndex !== undefined ? { correctIndex: graded.correctIndex } : {}),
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
): Promise<ExportRecordsV2Payload> {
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

  type ExportSettingsRow = {
    daily_minutes: number;
    current_stage: number;
    updated_at: number;
  };

  type ExportUnitRow = {
    unit_type: string;
    unit_id: string;
    stage: number;
    completed_at: number;
  };

  type ExportItemRow = {
    item_id: string;
    skill: string;
    tag: string;
    attempts: number;
    correct_count: number;
    review_stage: number;
    mastered: number;
    next_review_day: string | null;
    last_answered_at: number;
  };

  type ExportMockExamRow = {
    attempt_id: string;
    exam_id: string;
    mode: 'timed' | 'practice';
    status: 'active' | 'submitted' | 'expired';
    started_at: number;
    deadline_at: number;
    submitted_at: number | null;
    lc_correct: number | null;
    rc_correct: number | null;
    est_lc_score: number | null;
    est_rc_score: number | null;
    est_total_score: number | null;
  };

  type ExportMockExamAnswerRow = {
    attempt_id: string;
    question_id: string;
    choice_index: number | null;
    flagged: number;
    correct: number | null;
    updated_at: number;
  };

  // Single consistent read batch across all 9 exported tables, excluding user_id, plan_json, and internal user_sync.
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
    db
      .prepare(
        'SELECT daily_minutes, current_stage, updated_at FROM user_settings WHERE user_id = ?',
      )
      .bind(userId),
    db
      .prepare(
        'SELECT unit_type, unit_id, stage, completed_at FROM unit_progress WHERE user_id = ? ORDER BY stage ASC, unit_type ASC, unit_id ASC',
      )
      .bind(userId),
    db
      .prepare(
        'SELECT item_id, skill, tag, attempts, correct_count, review_stage, mastered, next_review_day, last_answered_at FROM item_progress WHERE user_id = ? ORDER BY item_id ASC',
      )
      .bind(userId),
    db
      .prepare(
        'SELECT attempt_id, exam_id, mode, status, started_at, deadline_at, submitted_at, lc_correct, rc_correct, est_lc_score, est_rc_score, est_total_score FROM mock_exams WHERE user_id = ? ORDER BY started_at ASC, attempt_id ASC',
      )
      .bind(userId),
    db
      .prepare(
        'SELECT attempt_id, question_id, choice_index, flagged, correct, updated_at FROM mock_exam_answers WHERE user_id = ? ORDER BY attempt_id ASC, question_id ASC',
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

  const settingsRow =
    (results[4].results[0] as unknown as ExportSettingsRow | undefined) ?? null;
  const settings: ExportUserSettingsRecord | null = settingsRow
    ? {
        dailyMinutes: settingsRow.daily_minutes,
        currentStage: settingsRow.current_stage,
        updatedAt: settingsRow.updated_at,
      }
    : null;

  const units: ExportUnitProgressRecord[] = (
    results[5].results as unknown as ExportUnitRow[]
  ).map((row) => ({
    unitType: row.unit_type,
    unitId: row.unit_id,
    stage: row.stage,
    completedAt: row.completed_at,
  }));

  const items: ExportItemProgressRecord[] = (
    results[6].results as unknown as ExportItemRow[]
  ).map((row) => ({
    itemId: row.item_id,
    skill: row.skill,
    tag: row.tag,
    attempts: row.attempts,
    correctCount: row.correct_count,
    reviewStage: row.review_stage,
    mastered: row.mastered === 1,
    nextReviewDay: row.next_review_day,
    lastAnsweredAt: row.last_answered_at,
  }));

  const mockExams: ExportMockExamRecord[] = (
    results[7].results as unknown as ExportMockExamRow[]
  ).map((row) => ({
    attemptId: row.attempt_id,
    examId: row.exam_id,
    mode: row.mode,
    status: row.status,
    startedAt: row.started_at,
    deadlineAt: row.deadline_at,
    submittedAt: row.submitted_at,
    lcCorrect: row.lc_correct,
    rcCorrect: row.rc_correct,
    estLcScore: row.est_lc_score,
    estRcScore: row.est_rc_score,
    estTotalScore: row.est_total_score,
  }));

  const mockExamAnswers: ExportMockExamAnswerRecord[] = (
    results[8].results as unknown as ExportMockExamAnswerRow[]
  ).map((row) => ({
    attemptId: row.attempt_id,
    questionId: row.question_id,
    choiceIndex: row.choice_index,
    flagged: row.flagged === 1,
    correct: row.correct === null ? null : row.correct === 1,
    updatedAt: row.updated_at,
  }));

  return {
    format: 'english-basics-export',
    version: 2,
    exportedAt: new Date(nowMs).toISOString(),
    sessions,
    answers,
    words,
    lessons,
    settings,
    units,
    items,
    mockExams,
    mockExamAnswers,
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
  const contentIndex = getContentIndex(content);
  // Delete all 9 user data tables in FK-safe order, bump (or create) user_sync.revision monotonically,
  // and read post-delete state in ONE atomic batch.
  const results = await db.batch([
    db.prepare('DELETE FROM mock_exam_answers WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM mock_exams WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM answers WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM item_progress WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM unit_progress WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM word_progress WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM lesson_progress WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM user_settings WHERE user_id = ?').bind(userId),
    db
      .prepare(
        `INSERT INTO user_sync (user_id, revision) VALUES (?, 1)
         ON CONFLICT(user_id) DO UPDATE SET revision = revision + 1`,
      )
      .bind(userId),
    ...snapshotStatements(db, userId, today, contentIndex),
  ]);
  const snapshot = parseSnapshotResults(
    results,
    10,
    today,
    contentIndex.vocabLegacyWordIdsJson !== null,
  );
  return buildAppStateFromSnapshot(
    snapshot,
    content,
    selectVisibleSession(snapshot, nowMs),
    logoutUrl,
  );
}
