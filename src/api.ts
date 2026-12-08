import type {
  AnswerRequestPayload,
  AnswerResponsePayload,
  AppStatePayload,
  ConflictResponsePayload,
  ExportRecordsPayload,
  SessionMode,
} from '../shared/types.ts';

export const SAVE_TIMEOUT_MS = 10_000;
export const DELETE_CONFIRM_VALUE = 'DELETE_MY_RECORDS';
export const SERVICE_UNAVAILABLE_MESSAGE =
  '로그인을 확인할 수 없어요. 잠시 후 다시 시도해 주세요.';
export const DELETE_UNCERTAIN_MESSAGE =
  '삭제됐는지 확인하지 못했어요. 잠시 후 다시 시도해 주세요.';

export type StateApiResult =
  | { kind: 'ok'; state: AppStatePayload }
  | { kind: 'unauthorized' }
  | { kind: 'service_unavailable'; message: string }
  | { kind: 'error'; message: string };

export type StartSessionApiResult =
  | { kind: 'ok'; state: AppStatePayload }
  | { kind: 'conflict'; message: string; state: AppStatePayload }
  | { kind: 'unauthorized' }
  | { kind: 'service_unavailable'; message: string }
  | { kind: 'error'; message: string };

export type AnswerApiResult =
  | { kind: 'ok'; data: AnswerResponsePayload }
  | { kind: 'conflict'; message: string; state: AppStatePayload }
  | { kind: 'not_found' }
  | { kind: 'unauthorized' }
  | { kind: 'service_unavailable'; message: string }
  | { kind: 'error'; message: string };

export type ExportApiResult =
  | { kind: 'ok'; data: ExportRecordsPayload }
  | { kind: 'unauthorized' }
  | { kind: 'service_unavailable'; message: string }
  | { kind: 'error'; message: string };

export type DeleteApiResult =
  | { kind: 'ok'; state: AppStatePayload }
  | { kind: 'unauthorized' }
  | { kind: 'service_unavailable'; message: string }
  | { kind: 'uncertain'; message: string }
  | { kind: 'account_changed'; message: string }
  | { kind: 'error'; message: string };

export const ACCOUNT_CHANGED_MESSAGE =
  '로그인한 계정이 바뀌어 삭제하지 않았어요. 현재 계정의 기록을 확인한 뒤 다시 시도해 주세요.';

export interface ApiClient {
  getState(): Promise<StateApiResult>;
  startSession(mode?: SessionMode): Promise<StartSessionApiResult>;
  submitAnswer(payload: AnswerRequestPayload): Promise<AnswerApiResult>;
  exportRecords(): Promise<ExportApiResult>;
  deleteRecords(accountKey: string): Promise<DeleteApiResult>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isNullableNonNegativeInteger(value: unknown): value is number | null {
  return value === null || isNonNegativeInteger(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNullableBoolean(value: unknown): value is boolean | null {
  return value === null || typeof value === 'boolean';
}

function isValidExportUserSettings(value: unknown): boolean {
  if (value === null) return true;
  if (!isPlainObject(value)) return false;
  return (
    isNonNegativeInteger(value.dailyMinutes) &&
    isNonNegativeInteger(value.currentStage) &&
    isNonNegativeInteger(value.updatedAt)
  );
}

function isValidExportUnitProgress(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.unitType === 'string' &&
    typeof value.unitId === 'string' &&
    isNonNegativeInteger(value.stage) &&
    isNonNegativeInteger(value.completedAt)
  );
}

function isValidExportItemProgress(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.itemId === 'string' &&
    typeof value.skill === 'string' &&
    typeof value.tag === 'string' &&
    isNonNegativeInteger(value.attempts) &&
    isNonNegativeInteger(value.correctCount) &&
    isNonNegativeInteger(value.reviewStage) &&
    typeof value.mastered === 'boolean' &&
    isNullableString(value.nextReviewDay) &&
    isNonNegativeInteger(value.lastAnsweredAt)
  );
}

function isValidExportMockExam(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.attemptId === 'string' &&
    typeof value.examId === 'string' &&
    (value.mode === 'timed' || value.mode === 'practice') &&
    (value.status === 'active' || value.status === 'submitted' || value.status === 'expired') &&
    isNonNegativeInteger(value.startedAt) &&
    isNonNegativeInteger(value.deadlineAt) &&
    isNullableNonNegativeInteger(value.submittedAt) &&
    isNullableNonNegativeInteger(value.lcCorrect) &&
    isNullableNonNegativeInteger(value.rcCorrect) &&
    isNullableNonNegativeInteger(value.estLcScore) &&
    isNullableNonNegativeInteger(value.estRcScore) &&
    isNullableNonNegativeInteger(value.estTotalScore)
  );
}

function isValidExportMockExamAnswer(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.attemptId === 'string' &&
    typeof value.questionId === 'string' &&
    isNullableNonNegativeInteger(value.choiceIndex) &&
    typeof value.flagged === 'boolean' &&
    isNullableBoolean(value.correct) &&
    isNonNegativeInteger(value.updatedAt)
  );
}

export function isValidExportRecordsPayload(value: unknown): value is ExportRecordsPayload {
  if (!isPlainObject(value)) return false;
  const record = value;
  const hasBaseFields =
    record.format === 'english-basics-export' &&
    typeof record.exportedAt === 'string' &&
    Array.isArray(record.sessions) &&
    Array.isArray(record.answers) &&
    Array.isArray(record.words) &&
    Array.isArray(record.lessons);
  if (!hasBaseFields) return false;
  if (record.version === 1) return true;
  if (record.version === 2) {
    return (
      isValidExportUserSettings(record.settings) &&
      Array.isArray(record.units) &&
      record.units.every(isValidExportUnitProgress) &&
      Array.isArray(record.items) &&
      record.items.every(isValidExportItemProgress) &&
      Array.isArray(record.mockExams) &&
      record.mockExams.every(isValidExportMockExam) &&
      Array.isArray(record.mockExamAnswers) &&
      record.mockExamAnswers.every(isValidExportMockExamAnswer)
    );
  }
  return false;
}

type JsonFetchResult = {
  type: ResponseType | undefined;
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
    const res = await fetchImpl(input, {
      ...init,
      redirect: 'manual',
      signal: controller.signal,
    });
    if (res.type === 'opaqueredirect') {
      return { type: res.type, status: res.status, ok: false, body: null };
    }
    if (!parseStatuses.includes(res.status)) {
      if (res.body && typeof res.body.cancel === 'function') {
        void res.body.cancel().catch(() => {});
      }
      return { type: res.type, status: res.status, ok: res.ok, body: null };
    }
    const body: unknown = await res.json();
    return { type: res.type, status: res.status, ok: res.ok, body };
  })();

  void workPromise.catch(() => {});

  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function isLoginExpiredResponse(res: JsonFetchResult): boolean {
  return res.type === 'opaqueredirect' || res.status === 401;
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
        if (isLoginExpiredResponse(res)) return { kind: 'unauthorized' };
        if (res.status === 503) {
          return { kind: 'service_unavailable', message: SERVICE_UNAVAILABLE_MESSAGE };
        }
        if (!res.ok) return { kind: 'error', message: '학습 상태를 불러오지 못했어요.' };
        return { kind: 'ok', state: res.body as AppStatePayload };
      } catch {
        return { kind: 'error', message: '학습 상태를 불러오지 못했어요.' };
      }
    },

    async startSession(mode?: SessionMode): Promise<StartSessionApiResult> {
      try {
        const body = mode && mode !== 'vocab' ? JSON.stringify({ mode }) : '{}';
        const res = await fetchJsonWithTimeout(
          fetchImpl,
          '/api/session',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            cache: 'no-store',
          },
          timeoutMs,
          [200, 409],
        );
        if (isLoginExpiredResponse(res)) return { kind: 'unauthorized' };
        if (res.status === 503) {
          return { kind: 'service_unavailable', message: SERVICE_UNAVAILABLE_MESSAGE };
        }
        if (res.status === 409) {
          const body = res.body as ConflictResponsePayload;
          return {
            kind: 'conflict',
            message:
              body.message ||
              '다른 기기에서 진행한 내용이 있거나 기록이 바뀌어 최신 상태로 바꿨어요.',
            state: body.state,
          };
        }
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
        if (isLoginExpiredResponse(res)) return { kind: 'unauthorized' };
        if (res.status === 503) {
          return { kind: 'service_unavailable', message: SERVICE_UNAVAILABLE_MESSAGE };
        }
        if (res.status === 404) {
          return { kind: 'not_found' };
        }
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

    async exportRecords(): Promise<ExportApiResult> {
      try {
        const res = await fetchJsonWithTimeout(
          fetchImpl,
          '/api/export',
          { method: 'GET', cache: 'no-store' },
          timeoutMs,
          [200],
        );
        if (isLoginExpiredResponse(res)) return { kind: 'unauthorized' };
        if (res.status === 503) {
          return { kind: 'service_unavailable', message: SERVICE_UNAVAILABLE_MESSAGE };
        }
        if (!res.ok || !isValidExportRecordsPayload(res.body)) {
          return { kind: 'error', message: '기록을 내려받지 못했어요. 잠시 후 다시 시도해 주세요.' };
        }
        return { kind: 'ok', data: res.body };
      } catch {
        return { kind: 'error', message: '기록을 내려받지 못했어요. 잠시 후 다시 시도해 주세요.' };
      }
    },

    async deleteRecords(accountKey: string): Promise<DeleteApiResult> {
      try {
        const res = await fetchJsonWithTimeout(
          fetchImpl,
          '/api/delete',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ confirm: DELETE_CONFIRM_VALUE, accountKey }),
            cache: 'no-store',
          },
          timeoutMs,
          [200],
        );
        if (isLoginExpiredResponse(res)) return { kind: 'unauthorized' };
        if (res.status === 503) {
          return { kind: 'service_unavailable', message: SERVICE_UNAVAILABLE_MESSAGE };
        }
        if (res.status === 409) {
          return { kind: 'account_changed', message: ACCOUNT_CHANGED_MESSAGE };
        }
        if (!res.ok) {
          return { kind: 'error', message: '기록을 삭제하지 못했어요. 잠시 후 다시 시도해 주세요.' };
        }
        return { kind: 'ok', state: res.body as AppStatePayload };
      } catch {
        return { kind: 'uncertain', message: DELETE_UNCERTAIN_MESSAGE };
      }
    },
  };
}
