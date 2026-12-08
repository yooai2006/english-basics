import type {
  GrammarChunkPayload,
  GrammarClientQuestion,
  GrammarClientUnit,
  GrammarLessonCard,
  ReadingChunkPayload,
  ReadingClientQuestion,
  ReadingClientSet,
  SessionPlan,
} from '../shared/types.ts';

const VALID_CHUNK_PATH = /^(?:grammar\/stage[2-5]|reading\/part[67]-stage[2-5])\.json$/;

export function isValidChunkPath(chunkPath: string): boolean {
  return VALID_CHUNK_PATH.test(chunkPath);
}

export function extractSessionChunkPaths(plan: SessionPlan): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const step of plan.steps) {
    if (
      step.kind === 'grammar-card' ||
      step.kind === 'grammar-question' ||
      step.kind === 'reading-question'
    ) {
      if (isValidChunkPath(step.chunk) && !seen.has(step.chunk)) {
        seen.add(step.chunk);
        paths.push(step.chunk);
      }
    }
  }
  return paths;
}

export type LoadedChunkMap = {
  grammarUnits: Map<string, GrammarClientUnit>;
  grammarCards: Map<string, { unit: GrammarClientUnit; card: GrammarLessonCard }>;
  grammarQuestions: Map<string, { unit: GrammarClientUnit; question: GrammarClientQuestion }>;
  readingSets: Map<string, ReadingClientSet>;
  readingQuestions: Map<string, { set: ReadingClientSet; question: ReadingClientQuestion }>;
};

export function createEmptyLoadedChunks(): LoadedChunkMap {
  return {
    grammarUnits: new Map(),
    grammarCards: new Map(),
    grammarQuestions: new Map(),
    readingSets: new Map(),
    readingQuestions: new Map(),
  };
}

export type ChunkData = GrammarChunkPayload | ReadingChunkPayload;

export type ChunkFetcher = (chunkPath: string) => Promise<ChunkData>;

export async function fetchContentChunk(
  chunkPath: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ChunkData> {
  if (!isValidChunkPath(chunkPath)) {
    throw new Error('올바르지 않은 학습 콘텐츠 경로예요.');
  }
  const res = await fetchImpl(`/content/${chunkPath}`, {
    method: 'GET',
    cache: 'default',
  });
  if (!res.ok) {
    throw new Error('학습 콘텐츠를 불러오지 못했어요.');
  }
  return (await res.json()) as ChunkData;
}

export function mergeChunkIntoMap(
  target: LoadedChunkMap,
  chunkPath: string,
  payload: ChunkData,
): void {
  if (chunkPath.startsWith('grammar/') && 'units' in payload && Array.isArray(payload.units)) {
    for (const unit of payload.units) {
      target.grammarUnits.set(unit.unitId, unit);
      for (const card of unit.lessonCards) {
        target.grammarCards.set(card.id, { unit, card });
      }
      for (const question of unit.questions) {
        target.grammarQuestions.set(question.id, { unit, question });
      }
    }
    return;
  }
  if (chunkPath.startsWith('reading/') && 'sets' in payload && Array.isArray(payload.sets)) {
    for (const set of payload.sets) {
      target.readingSets.set(set.setId, set);
      for (const question of set.questions) {
        target.readingQuestions.set(question.id, { set, question });
      }
    }
  }
}

export function createChunkStore(fetcher: ChunkFetcher = fetchContentChunk) {
  const loadedPaths = new Set<string>();
  const inFlight = new Map<string, Promise<ChunkData>>();
  const data = createEmptyLoadedChunks();

  return {
    data,
    has(chunkPath: string): boolean {
      return loadedPaths.has(chunkPath);
    },
    async load(chunkPath: string): Promise<void> {
      if (loadedPaths.has(chunkPath)) return;
      let pending = inFlight.get(chunkPath);
      if (!pending) {
        pending = fetcher(chunkPath);
        inFlight.set(chunkPath, pending);
      }
      try {
        const payload = await pending;
        mergeChunkIntoMap(data, chunkPath, payload);
        loadedPaths.add(chunkPath);
      } finally {
        inFlight.delete(chunkPath);
      }
    },
    async loadAll(chunkPaths: readonly string[]): Promise<void> {
      await Promise.all(chunkPaths.map((chunkPath) => this.load(chunkPath)));
    },
  };
}

export type ChunkStore = ReturnType<typeof createChunkStore>;
