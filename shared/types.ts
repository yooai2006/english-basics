export type Word = {
  id: string;
  english: string;
  meaning: string;
  partOfSpeech?: string;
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

export type SessionPlan = {
  lesson: SessionLessonMeta | null;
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

export type AppStatePayload = {
  today: string;
  dueReviewCount: number;
  totalDueReviewCount: number;
  nextLesson: LessonBrief | null;
  nextLessonSkippedByReviews: boolean;
  masteredWordCount: number;
  completedLessonCount: number;
  totalLessonCount: number;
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

export type ExportRecordsPayload = {
  format: 'english-basics-export';
  version: 1;
  exportedAt: string;
  sessions: ExportSessionRecord[];
  answers: ExportAnswerRecord[];
  words: ExportWordRecord[];
  lessons: ExportLessonRecord[];
};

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
