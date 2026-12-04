export type WordExample = {
  en: string;
  ko: string;
};

export type Word = {
  id: string;
  english: string;
  meaning: string;
  partOfSpeech?: string;
  collocation?: string;
  example?: WordExample;
  legacyWordId?: string | null;
  audioKey?: string;
};

export type VocabPack = {
  packId: string;
  stage: number;
  topic: string;
  words: Word[];
};

export type Pattern = {
  id: string;
  form: string;
  description: string;
};

export type Sentence = {
  id: string;
  english: string;
  meaning: string;
  patternId: string;
  arrangement: {
    firstWord: string;
    tiles: string[];
  };
};

export type Lesson = {
  number: number;
  title: string;
  functionWords?: string[];
  words: Word[];
  patterns: Pattern[];
  sentences: Sentence[];
  explanations: { sentenceId: string; text: string }[];
};

export type ContentData = {
  lessons: Lesson[];
  vocabPacks?: VocabPack[];
};

export type Tile = {
  id: number;
  text: string;
};

export type ReviewDirection = 'en-to-ko' | 'ko-to-en';

export type ReviewQuestion = {
  kind: 'review';
  slot: string;
  baseKey: string;
  word: Word;
  direction: ReviewDirection;
  options: string[];
};

export type WordQuestion = {
  kind: 'word';
  slot: string;
  baseKey: string;
  word: Word;
  options: string[];
};

export type SentenceQuestion = {
  kind: 'sentence';
  slot: string;
  baseKey: string;
  sentence: Sentence;
  explanation: string;
  tiles: Tile[];
};

export type Question = ReviewQuestion | WordQuestion | SentenceQuestion;
export type StudyCard = { kind: 'study'; word: Word };
export type PatternCard = { kind: 'pattern'; pattern: Pattern };
export type Step = Question | StudyCard | PatternCard;

export type SessionLessonMeta = {
  number: number;
  title: string;
  wordIds: string[];
  sentenceCount: number;
};

export type SessionVocabPackMeta = {
  packId: string;
  stage: number;
  topic: string;
  wordIds: string[];
};

export type SessionPlan = {
  planVersion?: 1 | 2;
  lesson: SessionLessonMeta | null;
  vocabPack?: SessionVocabPackMeta | null;
  steps: Step[];
  retries: Record<string, [Question, Question]>;
};

export type SavedAnswer = {
  slot: string;
  answerId: string;
  correct: boolean;
  answeredAt: number;
};

export type SessionStatus = 'active' | 'completed' | 'expired';

export type SessionPayload = {
  sessionId: string;
  day: string;
  status: SessionStatus;
  startedAt: number;
  lastActivityAt: number;
  completedAt: number | null;
  durationSeconds: number | null;
  lessonCompletedAt: number | null;
  plan: SessionPlan;
  answers: SavedAnswer[];
};

export type WordProgressRecord = {
  wordId: string;
  stage: number;
  mastered: boolean;
  nextReviewDay: string | null;
  reviewCount: number;
};

export type NextReviewInfo = {
  day: string;
  count: number;
};

export type LessonBrief = {
  number: number;
  title: string;
  wordCount: number;
  sentenceCount: number;
};

export type VocabPackBrief = {
  packId: string;
  stage: number;
  topic: string;
  wordCount: number;
};

export type AppStatePayload = {
  today: string;
  dueReviewCount: number;
  totalDueReviewCount: number;
  nextLesson: LessonBrief | null;
  nextVocabPack?: VocabPackBrief | null;
  nextLessonSkippedByReviews: boolean;
  masteredWordCount: number;
  completedLessonCount: number;
  totalLessonCount: number;
  completedVocabPackCount?: number;
  totalVocabPackCount?: number;
  todayCompletedLessonCount?: number;
  nextReview: NextReviewInfo | null;
  session: SessionPayload | null;
  logoutUrl: string | null;
  /** Opaque per-account value added by the API layer; echoed back on delete. */
  accountKey?: string;
};

export type ExportSessionRecord = {
  sessionId: string;
  day: string;
  status: SessionStatus;
  startedAt: number;
  lastActivityAt: number;
  completedAt: number | null;
  durationSeconds: number | null;
  lessonCompletedAt: number | null;
};

export type ExportAnswerRecord = {
  sessionId: string;
  slot: string;
  answerId: string;
  correct: boolean;
  answeredAt: number;
};

export type ExportWordRecord = {
  wordId: string;
  stage: number;
  mastered: boolean;
  nextReviewDay: string | null;
  reviewCount: number;
};

export type ExportLessonRecord = {
  lessonNumber: number;
  completedAt: number;
};

export type ExportUserSettingsRecord = {
  dailyMinutes: number;
  currentStage: number;
  updatedAt: number;
};

export type ExportUnitProgressRecord = {
  unitType: string;
  unitId: string;
  stage: number;
  completedAt: number;
};

export type ExportItemProgressRecord = {
  itemId: string;
  skill: string;
  tag: string;
  attempts: number;
  correctCount: number;
  reviewStage: number;
  mastered: boolean;
  nextReviewDay: string | null;
  lastAnsweredAt: number;
};

export type ExportMockExamRecord = {
  attemptId: string;
  examId: string;
  mode: 'timed' | 'practice';
  status: 'active' | 'submitted' | 'expired';
  startedAt: number;
  deadlineAt: number;
  submittedAt: number | null;
  lcCorrect: number | null;
  rcCorrect: number | null;
  estLcScore: number | null;
  estRcScore: number | null;
  estTotalScore: number | null;
};

export type ExportMockExamAnswerRecord = {
  attemptId: string;
  questionId: string;
  choiceIndex: number | null;
  flagged: boolean;
  correct: boolean | null;
  updatedAt: number;
};

export type ExportRecordsV1Payload = {
  format: 'english-basics-export';
  version: 1;
  exportedAt: string;
  sessions: ExportSessionRecord[];
  answers: ExportAnswerRecord[];
  words: ExportWordRecord[];
  lessons: ExportLessonRecord[];
};

export type ExportRecordsV2Payload = {
  format: 'english-basics-export';
  version: 2;
  exportedAt: string;
  sessions: ExportSessionRecord[];
  answers: ExportAnswerRecord[];
  words: ExportWordRecord[];
  lessons: ExportLessonRecord[];
  settings: ExportUserSettingsRecord | null;
  units: ExportUnitProgressRecord[];
  items: ExportItemProgressRecord[];
  mockExams: ExportMockExamRecord[];
  mockExamAnswers: ExportMockExamAnswerRecord[];
};

export type ExportRecordsPayload = ExportRecordsV1Payload | ExportRecordsV2Payload;

export type AnswerValue = number | number[];

export type AnswerRequestPayload = {
  sessionId: string;
  slot: string;
  answerId: string;
  response: AnswerValue;
};

export type AnswerResponsePayload = {
  correct: boolean;
  session: SessionPayload;
  nextReview: NextReviewInfo | null;
  completedState: AppStatePayload | null;
};

export type ConflictResponsePayload = {
  error: 'conflict';
  message: string;
  state: AppStatePayload;
};

export type ErrorResponsePayload = {
  error: string;
  message: string;
};
