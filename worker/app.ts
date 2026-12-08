import type {
  AnswerRequestPayload,
  AnswerValue,
  AppStatePayload,
  ContentData,
  SessionMode,
} from '../shared/types.ts';
import type { WorkerEnv } from './d1.ts';
import {
  deleteAllUserRecords,
  exportUserRecords,
  getAppState,
  startOrResumeSession,
  submitAnswer,
} from './db.ts';

const MAX_BODY_BYTES = 4096;
const SAFE_ID_PATTERN = /^[A-Za-z0-9:_-]{1,64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DELETE_CONFIRM_TOKEN = 'DELETE_MY_RECORDS';
const ACCOUNT_KEY_PATTERN = /^[0-9a-f]{32}$/;

// Opaque per-account value. The client echoes it back on destructive requests so a
// confirmation shown to one account cannot be applied after the browser switches accounts.
export async function accountKeyFor(userId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`english-basics:account:v1:${userId}`),
  );
  return Array.from(new Uint8Array(digest).slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

function withAccount(state: AppStatePayload, accountKey: string): AppStatePayload {
  return { ...state, accountKey };
}

export type AuthResult =
  | { ok: true; userId: string }
  | { ok: false; status: 401 | 503 }
  | string
  | null;

export type AppOptions = {
  authenticate: (request: Request, env: WorkerEnv) => Promise<AuthResult> | AuthResult;
  allowedOrigins: readonly string[] | ((request: Request) => readonly string[]);
  content: ContentData;
  logoutUrl?: string | null;
  now?: () => number;
  random?: () => number;
};

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      ...extraHeaders,
    },
  });
}

function isAllowedOrigin(request: Request, allowed: AppOptions['allowedOrigins']): boolean {
  const origin = request.headers.get('Origin');
  if (!origin || origin === 'null') return false;
  const list = typeof allowed === 'function' ? allowed(request) : allowed;
  return list.includes(origin);
}

function isJsonContentType(request: Request): boolean {
  const header = request.headers.get('Content-Type');
  if (!header) return false;
  const mediaType = header.split(';', 1)[0].trim().toLowerCase();
  return mediaType === 'application/json';
}

async function readLimitedBody(
  request: Request,
): Promise<{ ok: true; text: string } | { ok: false; status: 413 }> {
  const declared = request.headers.get('Content-Length');
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
      return { ok: false, status: 413 };
    }
  }
  if (!request.body) {
    return { ok: true, text: '' };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseAnswerPayload(raw: unknown): AnswerRequestPayload | null {
  if (!isPlainObject(raw)) return null;
  const { sessionId, slot, answerId, response } = raw;
  if (typeof sessionId !== 'string' || !SAFE_ID_PATTERN.test(sessionId)) return null;
  if (typeof slot !== 'string' || !SAFE_ID_PATTERN.test(slot)) return null;
  if (typeof answerId !== 'string' || !UUID_PATTERN.test(answerId)) return null;
  const normalizedAnswerId = answerId.toLowerCase();

  let parsedResponse: AnswerValue;
  if (typeof response === 'number' && Number.isInteger(response)) {
    parsedResponse = response;
  } else if (
    Array.isArray(response) &&
    response.every((item) => typeof item === 'number' && Number.isInteger(item))
  ) {
    parsedResponse = response;
  } else {
    return null;
  }

  return { sessionId, slot, answerId: normalizedAnswerId, response: parsedResponse };
}

function parseDeletePayload(raw: unknown): { accountKey: string } | null {
  if (!isPlainObject(raw)) return null;
  const keys = Object.keys(raw).sort();
  if (keys.length !== 2 || keys[0] !== 'accountKey' || keys[1] !== 'confirm') return null;
  if (raw.confirm !== DELETE_CONFIRM_TOKEN) return null;
  if (typeof raw.accountKey !== 'string' || !ACCOUNT_KEY_PATTERN.test(raw.accountKey)) return null;
  return { accountKey: raw.accountKey };
}

function parseStartSessionMode(raw: unknown): SessionMode | null {
  if (!isPlainObject(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length === 0) return 'vocab';
  if (keys.length !== 1 || keys[0] !== 'mode') return null;
  const mode = raw.mode;
  if (mode === 'vocab' || mode === 'grammar' || mode === 'reading') {
    return mode;
  }
  return null;
}

function resolveAuthResult(raw: AuthResult): { ok: true; userId: string } | { ok: false; status: 401 | 503 } {
  if (typeof raw === 'string') {
    return raw.length > 0 && raw.length <= 128
      ? { ok: true, userId: raw }
      : { ok: false, status: 401 };
  }
  if (raw === null) {
    return { ok: false, status: 401 };
  }
  if (raw.ok) {
    return typeof raw.userId === 'string' && raw.userId.length > 0 && raw.userId.length <= 128
      ? { ok: true, userId: raw.userId }
      : { ok: false, status: 401 };
  }
  return { ok: false, status: raw.status === 503 ? 503 : 401 };
}

const ROUTE_METHODS: Record<string, 'GET' | 'POST'> = {
  '/api/state': 'GET',
  '/api/export': 'GET',
  '/api/session': 'POST',
  '/api/answer': 'POST',
  '/api/delete': 'POST',
};

export function createApp(options: AppOptions) {
  const getNow = options.now ?? (() => Date.now());
  const getRandom = options.random ?? Math.random;
  const logoutUrl = options.logoutUrl ?? null;

  return {
    async fetch(request: Request, env: WorkerEnv): Promise<Response> {
      try {
        // 1. Authenticate FIRST before touching DB.
        const auth = resolveAuthResult(await options.authenticate(request, env));
        if (!auth.ok) {
          if (auth.status === 503) {
            return jsonResponse(
              {
                error: 'service_unavailable',
                message: '로그인을 확인할 수 없어요. 잠시 후 다시 시도해 주세요.',
              },
              503,
            );
          }
          return jsonResponse({ error: 'unauthorized', message: '로그인이 필요해요.' }, 401);
        }
        const userId = auth.userId;
        const accountKey = await accountKeyFor(userId);

        const url = new URL(request.url);
        const path = url.pathname;
        const method = request.method.toUpperCase();

        // 2. Route & Method allow-list.
        const expectedMethod = Object.hasOwn(ROUTE_METHODS, path) ? ROUTE_METHODS[path] : null;
        if (!expectedMethod) {
          return jsonResponse({ error: 'not_found', message: '요청한 경로를 찾을 수 없어요.' }, 404);
        }

        if (method !== expectedMethod) {
          return jsonResponse(
            { error: 'method_not_allowed', message: '허용되지 않는 요청 방식이에요.' },
            405,
            { Allow: expectedMethod },
          );
        }

        // 3. GET endpoints
        if (path === '/api/state') {
          const state = await getAppState(env.DB, userId, options.content, getNow(), logoutUrl);
          return jsonResponse(withAccount(state, accountKey), 200);
        }

        if (path === '/api/export') {
          const exported = await exportUserRecords(env.DB, userId, getNow());
          return jsonResponse(exported, 200, {
            'Content-Disposition': 'attachment; filename="english-basics-records.json"',
          });
        }

        // 4. POST security checks: Origin, Content-Type, 4KB body limit.
        if (!isAllowedOrigin(request, options.allowedOrigins)) {
          return jsonResponse({ error: 'forbidden', message: '허용되지 않은 출처의 요청이에요.' }, 403);
        }
        if (!isJsonContentType(request)) {
          return jsonResponse(
            { error: 'unsupported_media_type', message: 'JSON 요청만 처리할 수 있어요.' },
            415,
          );
        }

        const bodyResult = await readLimitedBody(request);
        if (!bodyResult.ok) {
          return jsonResponse(
            { error: 'payload_too_large', message: '요청 크기가 너무 커요.' },
            413,
          );
        }

        if (path === '/api/session') {
          let mode: SessionMode = 'vocab';
          if (bodyResult.text.trim() !== '') {
            let parsed: unknown;
            try {
              parsed = JSON.parse(bodyResult.text);
            } catch {
              return jsonResponse({ error: 'bad_request', message: '올바른 JSON 형식이 아니에요.' }, 400);
            }
            const parsedMode = parseStartSessionMode(parsed);
            if (!parsedMode) {
              return jsonResponse({ error: 'bad_request', message: '요청 본문이 올바르지 않아요.' }, 400);
            }
            mode = parsedMode;
          }
          const result = await startOrResumeSession(
            env.DB,
            userId,
            options.content,
            getNow(),
            getRandom,
            logoutUrl,
            mode,
          );
          if (result.kind === 'conflict') {
            return jsonResponse(
              {
                error: 'conflict',
                message: '다른 기기에서 진행한 내용이 있거나 기록이 바뀌어 최신 상태로 바꿨어요.',
                state: withAccount(result.state, accountKey),
              },
              409,
            );
          }
          return jsonResponse(withAccount(result.state, accountKey), 200);
        }

        if (path === '/api/delete') {
          let parsedBody: unknown;
          try {
            parsedBody = JSON.parse(bodyResult.text);
          } catch {
            return jsonResponse({ error: 'bad_request', message: '올바른 JSON 형식이 아니에요.' }, 400);
          }
          const deletePayload = parseDeletePayload(parsedBody);
          if (!deletePayload) {
            return jsonResponse({ error: 'bad_request', message: '삭제 확인 값이 올바르지 않아요.' }, 400);
          }
          // Checked before any DB access: the confirmation must belong to the signed-in account.
          if (deletePayload.accountKey !== accountKey) {
            return jsonResponse(
              {
                error: 'account_changed',
                message: '로그인한 계정이 바뀌어 삭제하지 않았어요. 현재 계정의 기록을 확인한 뒤 다시 시도해 주세요.',
              },
              409,
            );
          }
          const state = await deleteAllUserRecords(
            env.DB,
            userId,
            options.content,
            getNow(),
            logoutUrl,
          );
          return jsonResponse(withAccount(state, accountKey), 200);
        }

        // 5. POST /api/answer
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(bodyResult.text);
        } catch {
          return jsonResponse({ error: 'bad_request', message: '올바른 JSON 형식이 아니에요.' }, 400);
        }
        const answerPayload = parseAnswerPayload(parsedBody);
        if (!answerPayload) {
          return jsonResponse({ error: 'bad_request', message: '답변 요청 값이 올바르지 않아요.' }, 400);
        }

        const result = await submitAnswer(
          env.DB,
          userId,
          options.content,
          answerPayload,
          getNow(),
          logoutUrl,
        );
        switch (result.kind) {
          case 'ok':
            return jsonResponse(
              {
                ...result.payload,
                completedState: result.payload.completedState
                  ? withAccount(result.payload.completedState, accountKey)
                  : null,
              },
              200,
            );
          case 'not_found':
            return jsonResponse({ error: 'not_found', message: '학습을 찾을 수 없어요.' }, 404);
          case 'bad_request':
            return jsonResponse({ error: 'bad_request', message: result.message }, 400);
          case 'conflict':
            return jsonResponse(
              {
                error: 'conflict',
                message: '다른 기기에서 진행한 내용이 있거나 학습이 만료되어 최신 상태로 바꿨어요.',
                state: withAccount(result.state, accountKey),
              },
              409,
            );
        }
      } catch {
        return jsonResponse({ error: 'internal_error', message: '서버 오류가 발생했어요.' }, 500);
      }
    },
  };
}
