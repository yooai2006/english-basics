import rawContent from '../dist/content.json' with { type: 'json' };
import rawWorkerIndex from '../dist/worker-index.json' with { type: 'json' };
import type { ContentData, VocabPack } from '../shared/types.ts';

type WorkerIndexVocabEntry = VocabPack & { chunk?: string };

const rawVocab = (rawWorkerIndex as { vocab?: WorkerIndexVocabEntry[] }).vocab ?? [];

export const defaultContent: ContentData = {
  lessons: rawContent.lessons,
  vocabPacks: rawVocab.map(({ packId, stage, topic, words }) => ({
    packId,
    stage,
    topic,
    words,
  })),
};
