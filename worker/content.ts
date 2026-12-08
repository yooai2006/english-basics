import rawContent from '../dist/content.json' with { type: 'json' };
import rawWorkerIndex from '../dist/worker-index.json' with { type: 'json' };
import type {
  ContentData,
  GrammarUnitIndex,
  ReadingPassageType,
  ReadingQuestionIndex,
  ReadingSetIndex,
  VocabPack,
} from '../shared/types.ts';

type WorkerIndexVocabEntry = VocabPack & { chunk?: string };

type WorkerIndexReadingPartEntry = {
  setId: string;
  stage: number;
  passageType?: ReadingPassageType;
  chunk: string;
  questions: ReadingQuestionIndex[];
};

type WorkerIndexShape = {
  vocab?: WorkerIndexVocabEntry[];
  grammar?: GrammarUnitIndex[];
  reading?: {
    part6?: WorkerIndexReadingPartEntry[];
    part7?: WorkerIndexReadingPartEntry[];
  };
};

const index = rawWorkerIndex as WorkerIndexShape;
const rawVocab = index.vocab ?? [];
const rawGrammar = index.grammar ?? [];
const rawReadingPart6 = index.reading?.part6 ?? [];
const rawReadingPart7 = index.reading?.part7 ?? [];

const readingSets: ReadingSetIndex[] = [
  ...rawReadingPart6.map((entry) => ({
    setId: entry.setId,
    part: 6 as const,
    stage: entry.stage,
    passageType: entry.passageType ?? ('single' as const),
    chunk: entry.chunk,
    questions: entry.questions,
  })),
  ...rawReadingPart7.map((entry) => ({
    setId: entry.setId,
    part: 7 as const,
    stage: entry.stage,
    passageType: entry.passageType ?? ('single' as const),
    chunk: entry.chunk,
    questions: entry.questions,
  })),
];

export const defaultContent: ContentData = {
  lessons: rawContent.lessons,
  vocabPacks: rawVocab.map(({ packId, stage, topic, words }) => ({
    packId,
    stage,
    topic,
    words,
  })),
  grammarUnits: rawGrammar.map((entry) => ({
    unitId: entry.unitId,
    stage: entry.stage,
    title: entry.title,
    grammarTag: entry.grammarTag,
    chunk: entry.chunk,
    cardIds: entry.cardIds,
    questions: entry.questions,
  })),
  readingSets,
};
