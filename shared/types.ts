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

export type GrammarQuestionIndex = {
  id: string;
  answerIndex: number;
  optionCount: number;
  grammarTag: string;
};

export type GrammarUnitIndex = {
  unitId: string;
  stage: number;
  title: string;
  grammarTag: string;
  chunk: string;
  cardIds: string[];
  questions: GrammarQuestionIndex[];
};

export type ReadingPassageType = 'single' | 'double' | 'triple';

export type ReadingQuestionIndex = {
  id: string;
  blankNumber?: number;
  questionType: string;
  answerIndex: number;
  optionCount: number;
};

export type ReadingSetIndex = {
  setId: string;
  part: 6 | 7;
  stage: number;
  passageType: ReadingPassageType;
  chunk: string;
  questions: ReadingQuestionIndex[];
};

export type GrammarLessonCard = {
  id: string;
  heading: string;
  body: string;
  exampleEn: string;
  exampleKo: string;
};

export type GrammarClientQuestion = {
  id: string;
  stem: string;
  options: string[];
  translation: string;
  explanation: string;
  grammarTag: string;
  vocabRefs?: string[];
};

export type GrammarClientUnit = {
  unitId: string;
  stage: number;
  title: string;
  grammarTag: string;
  lessonCards: GrammarLessonCard[];
  questions: GrammarClientQuestion[];
};

export type GrammarChunkPayload = {
  stage: number;
  units: GrammarClientUnit[];
};

export type ReadingPassage = {
  label: string;
  title: string;
  meta?: string | null;
  body: string;
};

export type ReadingClientQuestion = {
  id: string;
  blankNumber?: number;
  questionType: string;
  stem: string;
  options: string[];
  explanation: string;
  evidenceQuotes?: string[];
};

export type ReadingClientSet = {
  setId: string;
  part: 6 | 7;
  stage: number;
  passageType: ReadingPassageType;
  passages: ReadingPassage[];
  questions: ReadingClientQuestion[];
};

export type ReadingChunkPayload = {
  part: 6 | 7;
  stage: number;
  sets: ReadingClientSet[];
};

export type ContentData = {
  lessons: Lesson[];
  vocabPacks?: VocabPack[];
  grammarUnits?: GrammarUnitIndex[];
  readingSets?: ReadingSetIndex[];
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

export type SessionMode = 'vocab' | 'grammar' | 'reading';

export type GrammarCardStep = {
  kind: 'grammar-card';
  unitId: string;
  cardId: string;
  chunk: string;
};

export type GrammarQuestionStep = {
  kind: 'grammar-question';
  slot: string;
  baseKey: string;
  unitId: string;
  questionId: string;
  optionCount: number;
  grammarTag: string;
  chunk: string;
  isReview: boolean;
};

export type ReadingQuestionStep = {
  kind: 'reading-question';
  slot: string;
  baseKey: string;
  setId: string;
  part: 6 | 7;
  passageType: ReadingPassageType;
  questionId: string;
  blankNumber?: number;
  questionType: string;
  optionCount: number;
  chunk: string;
  isReview: boolean;
};

export type Question =
  | ReviewQuestion
  | WordQuestion
  | SentenceQuestion
  | GrammarQuestionStep
  | ReadingQuestionStep;
export type StudyCard = { kind: 'study'; word: Word };
export type PatternCard = { kind: 'pattern'; pattern: Pattern };
export type Step = Question | StudyCard | PatternCard | GrammarCardStep;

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

export type SessionGrammarUnitMeta = {
  unitId: string;
  stage: number;
  title: string;
  grammarTag: string;
  chunk: string;
  cardIds: string[];
  questionIds: string[];
};

export type SessionReadingSetMeta = {
  setId: string;
  part: 6 | 7;
  stage: number;
  passageType: ReadingPassageType;
  chunk: string;
  questionIds: string[];
};

export type SessionPlan = {
  planVersion?: 1 | 2 | 3;
  sessionType?: SessionMode;
  lesson: SessionLessonMeta | null;
  vocabPack?: SessionVocabPackMeta | null;
  grammarUnit?: SessionGrammarUnitMeta | null;
  readingSet?: SessionReadingSetMeta | null;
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

export type ItemSkill = 'grammar' | 'reading';

export type ItemProgressRecord = {
  itemId: string;
  skill: ItemSkill;
  tag: string;
  attempts: number;
  correctCount: number;
  reviewStage: number;
  mastered: boolean;
  nextReviewDay: string | null;
  lastAnsweredAt: number;
};

export type VocabPackBrief = {
  packId: string;
  stage: number;
  topic: string;
  wordCount: number;
};

export type GrammarUnitBrief = {
  unitId: string;
  stage: number;
  title: string;
  grammarTag: string;
  cardCount: number;
  questionCount: number;
};

export type ReadingSetBrief = {
  setId: string;
  part: 6 | 7;
  stage: number;
  passageType: ReadingPassageType;
  questionCount: number;
};

export type AppStatePayload = {
  today: string;
  dueReviewCount: number;
  totalDueReviewCount: number;
  nextLesson: LessonBrief | null;
  nextVocabPack?: VocabPackBrief | null;
  nextGrammarUnit?: GrammarUnitBrief | null;
  nextReadingSet?: ReadingSetBrief | null;
  nextLessonSkippedByReviews: boolean;
  masteredWordCount: number;
  completedLessonCount: number;
  totalLessonCount: number;
  completedVocabPackCount?: number;
  totalVocabPackCount?: number;
  completedGrammarUnitCount?: number;
  totalGrammarUnitCount?: number;
  dueGrammarReviewCount?: number;
  completedReadingSetCount?: number;
  totalReadingSetCount?: number;
  dueReadingReviewCount?: number;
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
  correctIndex?: number;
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
