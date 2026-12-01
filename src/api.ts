import type {
  AnswerRequestPayload,
  AnswerResponsePayload,
  AppStatePayload,
  ConflictResponsePayload,
} from '../shared/types.ts';

export const SAVE_TIMEOUT_MS = 10_000;

export type StateApiResult =
  | { kind: 'ok'; state: AppStatePayload }
  | { kind: 'unauthorized' }
  | { kind: 'error'; message: string };

export type AnswerApiResult =
  | { kind: 'ok'; data: AnswerResponsePayload }
  | { kind: 'conflict'; message: string; state: AppStatePayload }
  | { kind: 'unauthorized' }
  | { kind: 'error'; message: string };

export interface ApiClient {
  getState(): Promise<StateApiResult>;
  startSession(): Promise<StateApiResult>;
  submitAnswer(payload: AnswerRequestPayload): Promise<AnswerApiResult>;
}

type JsonFetchResult = {
  status: number;
  ok: boolean;
  body: unknown;
};

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  input: string,
  init: RequestInit,
  timeoutMs: number,
  parseStatuses: readonly number[],
): Promise<JsonFetchResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Request timed out'));
    }, timeoutMs);
  });

  const workPromise = (async (): Promise<JsonFetchResult> => {
    const res = await fetchImpl(input, { ...init, signal: controller.signal });
    if (!parseStatuses.includes(res.status)) {
      if (res.body && typeof res.body.cancel === 'function') {
        void res.body.cancel().catch(() => {});
      }
      return { status: res.status, ok: res.ok, body: null };
    }
    const body: unknown = await res.json();
    return { status: res.status, ok: res.ok, body };
  })();

  // Prevent unhandled rejection if workPromise rejects after timeoutPromise wins.
  void workPromise.catch(() => {});

  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createFetchApiClient(
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = SAVE_TIMEOUT_MS,
): ApiClient {
  return {
    async getState(): Promise<StateApiResult> {
      try {
        const res = await fetchJsonWithTimeout(
          fetchImpl,
          '/api/state',
          { method: 'GET', cache: 'no-store' },
          timeoutMs,
          [200],
        );
        if (res.status === 401) return { kind: 'unauthorized' };
        if (!res.ok) return { kind: 'error', message: '학습 상태를 불러오지 못했어요.' };
        return { kind: 'ok', state: res.body as AppStatePayload };
      } catch {
        return { kind: 'error', message: '학습 상태를 불러오지 못했어요.' };
      }
    },

    async startSession(): Promise<StateApiResult> {
      try {
        const res = await fetchJsonWithTimeout(
          fetchImpl,
          '/api/session',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
            cache: 'no-store',
          },
          timeoutMs,
          [200],
        );
        if (res.status === 401) return { kind: 'unauthorized' };
        if (!res.ok) return { kind: 'error', message: '학습을 시작하지 못했어요.' };
        return { kind: 'ok', state: res.body as AppStatePayload };
      } catch {
        return { kind: 'error', message: '학습을 시작하지 못했어요.' };
      }
    },

    async submitAnswer(payload: AnswerRequestPayload): Promise<AnswerApiResult> {
      try {
        const res = await fetchJsonWithTimeout(
          fetchImpl,
          '/api/answer',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            cache: 'no-store',
          },
          timeoutMs,
          [200, 409],
        );
        if (res.status === 401) return { kind: 'unauthorized' };
        if (res.status === 409) {
          const body = res.body as ConflictResponsePayload;
          return {
            kind: 'conflict',
            message:
              body.message ||
              '다른 기기에서 진행한 내용이 있거나 학습이 만료되어 최신 상태로 바꿨어요.',
            state: body.state,
          };
        }
        if (!res.ok) {
          return { kind: 'error', message: '저장하지 못했어요.' };
        }
        return { kind: 'ok', data: res.body as AnswerResponsePayload };
      } catch {
        return { kind: 'error', message: '저장하지 못했어요.' };
      }
    },
  };
}
