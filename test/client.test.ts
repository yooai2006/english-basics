import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildGrammarSessionPlan,
  buildReadingSessionPlan,
  buildSessionPlan,
  validateAndGradeAnswer,
} from '../shared/learning.ts';
import type {
  AnswerRequestPayload,
  AppStatePayload,
  ExportRecordsPayload,
  ExportRecordsV2Payload,
  GrammarChunkPayload,
  GrammarUnitIndex,
  Lesson,
  ReadingChunkPayload,
  ReadingSetIndex,
  SessionMode,
  SessionPayload,
  VocabPack,
  Word,
  WordProgressRecord,
  WordQuestion,
} from '../shared/types.ts';
import {
  createFetchApiClient,
  DELETE_UNCERTAIN_MESSAGE,
  isValidExportRecordsPayload,
  SERVICE_UNAVAILABLE_MESSAGE,
} from '../src/api.ts';
import type { AnswerApiResult, ApiClient, DeleteApiResult, StateApiResult } from '../src/api.ts';
import {
  canConfirmAnswer,
  canShowSkipWords,
  canStartNextLesson,
  clientReducer,
  createExportGuard,
  CONFLICT_NOTICE,
  DELETED_ALL_NOTICE,
  DELETED_SESSION_NOTICE,
  enterActiveSession,
  hasUnsavedAnswer,
  initialClientState,
  nextStartModeForCompletedSession,
  runDeleteRecords,
  runExportRecords,
  runLoadState,
  runReturnHome,
  runSkipWords,
  runStartSession,
  runSubmitAnswer,
  runSyncAfterDeletedSession,
  shouldShowPostCoreTracks,
  shouldShowStudyPartOfSpeech,
  stepKey,
} from '../src/client.ts';
import {
  createChunkStore,
  extractSessionChunkPaths,
  isValidChunkPath,
} from '../src/contentChunks.ts';
import type {
  ActiveClientState,
  ClientAction,
  ClientState,
  CompleteClientState,
  SettingsClientState,
} from '../src/client.ts';

const words: Word[] = Array.from({ length: 6 }, (_, i) => ({
  id: 'L01-W0' + (i + 1),
  english: 'word' + (i + 1),
  meaning: '뜻' + (i + 1),
}));

const sampleLesson: Lesson = {
  number: 1,
  title: '1강',
  words,
  patterns: [{ id: 'L01-P01', form: 'I am', description: '설명' }],
  sentences: [
    {
      id: 'L01-S01',
      english: 'I am word1.',
      meaning: '나는 뜻1이다.',
      patternId: 'L01-P01',
      arrangement: { firstWord: 'I', tiles: ['word1', 'am'] },
    },
  ],
  explanations: [{ sentenceId: 'L01-S01', text: '설명' }],
};

function makeStateWithSession(answers: SessionPayload['answers'] = []): AppStatePayload {
  const plan = buildSessionPlan({
    reviews: [],
    lesson: sampleLesson,
    pools: { dueWords: [], learnedWords: [], allWords: words },
    random: () => 0.5,
  });
  return {
    today: '2026-12-01',
    dueReviewCount: 0,
    totalDueReviewCount: 0,
    nextLesson: { number: 1, title: '1강', wordCount: 6, sentenceCount: 1 },
    nextLessonSkippedByReviews: false,
    masteredWordCount: 0,
    completedLessonCount: 0,
    totalLessonCount: 1,
    nextReview: null,
    logoutUrl: null,
    session: {
      sessionId: 'sess-ui-1',
      day: '2026-12-01',
      status: 'active',
      startedAt: 1000,
      lastActivityAt: 1000,
      completedAt: null,
      durationSeconds: null,
      lessonCompletedAt: null,
      plan,
      answers,
    },
  };
}

function makeMockApi(overrides: Partial<ApiClient>): ApiClient {
  return {
    async getState() {
      return { kind: 'error', message: 'unused' };
    },
    async startSession() {
      return { kind: 'error', message: 'unused' };
    },
    async submitAnswer() {
      return { kind: 'error', message: 'unused' };
    },
    async exportRecords() {
      return { kind: 'error', message: 'unused' };
    },
    async deleteRecords() {
      return { kind: 'error', message: 'unused' };
    },
    ...overrides,
  };
}

function advanceToFirstQuestion(appState: AppStatePayload, entryId = 1): ActiveClientState {
  let state: ClientState = enterActiveSession(appState, appState.session!, null, entryId);
  assert.equal(state.view, 'active');
  while (state.queue[state.index].kind === 'study' || state.queue[state.index].kind === 'pattern') {
    state = clientReducer(state, { type: 'next', key: stepKey(state) });
    assert.equal(state.view, 'active');
  }
  return state;
}

test('저장된 뒤에만 결과를 표시하고, 실패 후 재시도할 때 같은 answerId와 같은 답을 보낸다', async () => {
  const appState = makeStateWithSession();
  let state: ClientState = advanceToFirstQuestion(appState);
  assert.equal(state.view, 'active');

  const key = stepKey(state);
  state = clientReducer(state, { type: 'choose', key, index: 1 });
  assert.equal(state.view, 'active');
  assert.equal(hasUnsavedAnswer(state), true);

  const sentPayloads: AnswerRequestPayload[] = [];
  let resolveSecond!: (value: AnswerApiResult) => void;
  let callCount = 0;

  const api = makeMockApi({
    async getState() {
      return { kind: 'ok', state: appState };
    },
    async startSession() {
      return { kind: 'ok', state: appState };
    },
    submitAnswer(payload) {
      sentPayloads.push(payload);
      callCount++;
      if (callCount === 1) {
        return Promise.resolve({ kind: 'error', message: '저장하지 못했어요.' });
      }
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    },
  });

  let idCounter = 0;
  const dispatch = (action: ClientAction) => {
    state = clientReducer(state, action);
  };
  const current = (): ClientState => state;

  await runSubmitAnswer(state, api, dispatch, () => `00000000-0000-4000-8000-00000000000${++idCounter}`);
  assert.equal(state.view, 'active');
  assert.equal(state.feedback, null);
  assert.equal(state.saveStatus, 'error');
  assert.equal(state.pendingAttempt?.answerId, '00000000-0000-4000-8000-000000000001');
  assert.equal(state.pendingAttempt?.response, 1);

  assert.equal(clientReducer(state, { type: 'next', key }), state);
  assert.equal(clientReducer(state, { type: 'choose', key, index: 2 }), state);

  const retryPromise = runSubmitAnswer(
    state,
    api,
    dispatch,
    () => `00000000-0000-4000-8000-00000000000${++idCounter}`,
  );
  assert.equal(state.view, 'active');
  assert.equal(state.saveStatus, 'saving');
  assert.equal(state.feedback, null);
  assert.equal(sentPayloads.length, 2);
  assert.equal(sentPayloads[1].answerId, sentPayloads[0].answerId);
  assert.deepEqual(sentPayloads[1].response, sentPayloads[0].response);

  const updatedSession: SessionPayload = {
    ...state.session,
    answers: [
      {
        slot: sentPayloads[1].slot,
        answerId: sentPayloads[1].answerId,
        correct: true,
        answeredAt: 2000,
      },
    ],
  };
  resolveSecond({
    kind: 'ok',
    data: {
      correct: true,
      session: updatedSession,
      nextReview: null,
      completedState: null,
    },
  });
  await retryPromise;
  assert.equal(state.view, 'active');
  assert.equal(state.saveStatus, 'idle');
  assert.equal(state.feedback, true);
  assert.equal(state.pendingAttempt, null);
  assert.equal(hasUnsavedAnswer(state), false);
});

test('409 응답을 받으면 최신 상태로 교체하고 안내 문구를 표시한다', async () => {
  const initial = makeStateWithSession();
  let state: ClientState = advanceToFirstQuestion(initial);
  assert.equal(state.view, 'active');
  state = clientReducer(state, { type: 'choose', key: stepKey(state), index: 0 });
  assert.equal(state.view, 'active');

  const firstStep = initial.session!.plan.steps[5];
  assert.equal(firstStep.kind, 'word');
  const synced = makeStateWithSession([
    { slot: firstStep.slot, answerId: crypto.randomUUID(), correct: true, answeredAt: 1500 },
  ]);

  const api = makeMockApi({
    async getState() {
      return { kind: 'ok', state: synced };
    },
    async startSession() {
      return { kind: 'ok', state: synced };
    },
    async submitAnswer() {
      return { kind: 'conflict', message: CONFLICT_NOTICE, state: synced };
    },
  });

  await runSubmitAnswer(state, api, (action) => {
    state = clientReducer(state, action);
  });

  assert.equal(state.view, 'active');
  assert.equal(state.notice, CONFLICT_NOTICE);
  assert.equal(state.index, 6);
  assert.equal(state.feedback, null);
  assert.equal(state.pendingAttempt, null);
});

test('409로 세션이 만료된 상태를 받으면 홈으로 이동하고 안내를 표시한다', () => {
  const initial = makeStateWithSession();
  let state = advanceToFirstQuestion(initial);
  const key = stepKey(state);
  const answerId = crypto.randomUUID();
  state = clientReducer(state, {
    type: 'save_start',
    key,
    entryId: state.entryId,
    attempt: { slot: '0:lesson:L01-W01', answerId, response: 0 },
  }) as ActiveClientState;
  const expiredState: AppStatePayload = { ...initial, session: null };
  const next = clientReducer(state, {
    type: 'save_conflict',
    key,
    entryId: state.entryId,
    answerId,
    appState: expiredState,
    message: CONFLICT_NOTICE,
  });
  assert.equal(next.view, 'home');
  assert.equal(next.notice, CONFLICT_NOTICE);
});

test('다시 열면 마지막 답변 바로 뒤의 단어 카드나 문장 형태 설명부터 이어 본다', () => {
  const initial = makeStateWithSession();
  const steps = initial.session!.plan.steps;

  const group1Questions = steps.slice(5, 10);
  const group1Answers = group1Questions.map((step, i) => {
    assert.equal(step.kind, 'word');
    return { slot: step.slot, answerId: crypto.randomUUID(), correct: true, answeredAt: 1000 + i };
  });

  const afterGroup1 = enterActiveSession(initial, { ...initial.session!, answers: group1Answers });
  assert.equal(afterGroup1.view, 'active');
  assert.equal(afterGroup1.index, 10);
  assert.equal(afterGroup1.queue[afterGroup1.index].kind, 'study');

  const word6Question = steps[11];
  assert.equal(word6Question.kind, 'word');
  const afterWords = enterActiveSession(initial, {
    ...initial.session!,
    answers: [
      ...group1Answers,
      { slot: word6Question.slot, answerId: crypto.randomUUID(), correct: true, answeredAt: 2000 },
    ],
  });
  assert.equal(afterWords.view, 'active');
  assert.equal(afterWords.index, 12);
  assert.equal(afterWords.queue[afterWords.index].kind, 'pattern');
});

test('처음 불러오기 실패와 401 응답은 빈 기록이나 완료로 표시하지 않는다', () => {
  const loading = clientReducer(initialClientState, { type: 'load_start', requestId: 1 });
  const loadFailed = clientReducer(loading, {
    type: 'load_error',
    requestId: 1,
    message: '네트워크 오류',
  });
  assert.equal(loadFailed.view, 'load_error');

  const unauthInitial = clientReducer(loading, { type: 'load_unauthorized', requestId: 1 });
  assert.equal(unauthInitial.view, 'auth_required');

  const initial = makeStateWithSession();
  let state: ClientState = advanceToFirstQuestion(initial);
  const key = stepKey(state);
  state = clientReducer(state, { type: 'choose', key, index: 0 });
  assert.equal(state.view, 'active');
  const answerId = crypto.randomUUID();
  state = clientReducer(state, {
    type: 'save_start',
    key,
    entryId: state.entryId,
    attempt: { slot: '0:lesson:L01-W01', answerId, response: 0 },
  });
  assert.equal(state.view, 'active');
  const unauthSaving = clientReducer(state, {
    type: 'save_unauthorized',
    key,
    entryId: state.entryId,
    answerId,
  });
  assert.equal(unauthSaving.view, 'active');
  assert.deepEqual(unauthSaving.authError, { unsaved: true });
  // Answer save got 404, then the follow-up state reload got 401: the answer is still unsaved.
  const unauthAfterNotFound = clientReducer(state, {
    type: 'save_not_found_unauthorized',
    key,
    entryId: state.entryId,
    answerId,
  });
  assert.equal(unauthAfterNotFound.view, 'active');
  assert.deepEqual(unauthAfterNotFound.authError, { unsaved: true });
});

test('6. 응답 헤더 이후 본문이 멈춰도 제한 시간 안에 중단되어 세 API(200·409 포함) 모두 복구된다', async () => {
  function stalledBodyFetch(status: number): { fetchImpl: typeof fetch; isAborted: () => boolean } {
    let aborted = false;
    const fetchImpl: typeof fetch = (_input, init) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      const fakeResponse = {
        status,
        ok: status >= 200 && status < 300,
        body: null,
        json: () => new Promise<unknown>(() => {}),
      } as unknown as Response;
      return Promise.resolve(fakeResponse);
    };
    return { fetchImpl, isAborted: () => aborted };
  }

  // getState 200 stalled body
  const s1 = stalledBodyFetch(200);
  const c1 = createFetchApiClient(s1.fetchImpl, 25);
  assert.equal((await c1.getState()).kind, 'error');
  assert.equal(s1.isAborted(), true);

  // startSession 200 stalled body
  const s2 = stalledBodyFetch(200);
  const c2 = createFetchApiClient(s2.fetchImpl, 25);
  assert.equal((await c2.startSession()).kind, 'error');
  assert.equal(s2.isAborted(), true);

  // submitAnswer 200 stalled body -> client enters saveStatus='error' and can retry with same answerId!
  const s3 = stalledBodyFetch(200);
  const c3 = createFetchApiClient(s3.fetchImpl, 25);
  const appState = makeStateWithSession();
  let state: ClientState = advanceToFirstQuestion(appState);
  state = clientReducer(state, { type: 'choose', key: stepKey(state), index: 0 });
  assert.equal(state.view, 'active');
  const fixedId = crypto.randomUUID();
  await runSubmitAnswer(
    state,
    c3,
    (action) => {
      state = clientReducer(state, action);
    },
    () => fixedId,
  );
  assert.equal(s3.isAborted(), true);
  assert.equal(state.view, 'active');
  assert.equal(state.saveStatus, 'error');
  assert.equal(state.feedback, null);
  assert.equal(state.pendingAttempt?.answerId, fixedId);

  // submitAnswer 409 stalled body
  const s4 = stalledBodyFetch(409);
  const c4 = createFetchApiClient(s4.fetchImpl, 25);
  const r409 = await c4.submitAnswer({
    sessionId: 'sess-ui-1',
    slot: '0:lesson:L01-W01',
    answerId: crypto.randomUUID(),
    response: 0,
  });
  assert.equal(r409.kind, 'error');
  assert.equal(s4.isAborted(), true);
});

test('7. 나갔다가 같은 문제로 돌아오면 이전 저장 응답은 모두 무시되고 새 저장은 409로 정상 동기화된다', async () => {
  const initial = makeStateWithSession();
  let state: ClientState = advanceToFirstQuestion(initial, 1);
  const dispatch = (action: ClientAction) => {
    state = clientReducer(state, action);
  };
  const current = (): ClientState => state;

  assert.equal(state.view, 'active');
  const firstStep = state.queue[state.index];
  assert.equal(firstStep.kind, 'word');

  // Choose option 0 and begin slow save A.
  state = clientReducer(state, { type: 'choose', key: stepKey(state), index: 0 });
  assert.equal(state.view, 'active');

  let resolveOldSave!: (res: AnswerApiResult) => void;
  let getStateCalls = 0;
  let submitCalls = 0;
  const syncedAfterA = makeStateWithSession([
    { slot: firstStep.slot, answerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', correct: true, answeredAt: 2000 },
  ]);

  const api = makeMockApi({
    async getState() {
      getStateCalls++;
      // Return initial state (before A commits or as stale snapshot before A arrives).
      return { kind: 'ok', state: initial };
    },
    async startSession() {
      return { kind: 'ok', state: initial };
    },
    submitAnswer() {
      submitCalls++;
      if (submitCalls === 1) {
        return new Promise((resolve) => {
          resolveOldSave = resolve;
        });
      }
      // Second save arrives after server already saved A -> server responds 409 with latest state!
      return Promise.resolve({
        kind: 'conflict',
        message: CONFLICT_NOTICE,
        state: syncedAfterA,
      });
    },
  });

  const oldSavePromise = runSubmitAnswer(
    state,
    api,
    dispatch,
    () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  );
  assert.equal(state.view, 'active');
  assert.equal(state.saveStatus, 'saving');

  // User confirms Exit -> immediately leaves active view and refreshes state from server!
  await runReturnHome(api, dispatch, 10);
  assert.equal(current().view, 'home');
  assert.equal(getStateCalls, 1);

  // User clicks Continue -> re-enters the EXACT SAME question with a new entryId!
  await runStartSession(api, dispatch, 11);
  let reentered = current();
  assert.equal(reentered.view, 'active');
  while (reentered.queue[reentered.index].kind === 'study' || reentered.queue[reentered.index].kind === 'pattern') {
    reentered = clientReducer(reentered, { type: 'next', key: stepKey(reentered) });
    assert.equal(reentered.view, 'active');
  }
  state = reentered;
  assert.equal(reentered.index, 5);

  // User picks a NEW choice (index 2).
  const newKey = stepKey(reentered);
  state = clientReducer(reentered, { type: 'choose', key: newKey, index: 2 });
  const chosen = current();
  assert.equal(chosen.view, 'active');
  assert.equal(chosen.choiceIndex, 2);

  // Old save A now resolves with 200 -> MUST BE IGNORED!
  resolveOldSave({
    kind: 'ok',
    data: {
      correct: true,
      session: syncedAfterA.session!,
      nextReview: null,
      completedState: null,
    },
  });
  await oldSavePromise;
  const afterOld = current();
  assert.equal(afterOld.view, 'active');
  assert.equal(afterOld.feedback, null);
  assert.equal(afterOld.choiceIndex, 2);
  assert.equal(afterOld.notice, null);

  // Also verify stale error / conflict / unauthorized with old entryId or wrong answerId are ignored!
  const staleEntry = afterOld.entryId - 1;
  assert.equal(
    clientReducer(afterOld, {
      type: 'save_error',
      key: newKey,
      entryId: staleEntry,
      answerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    }),
    afterOld,
  );
  assert.equal(
    clientReducer(afterOld, {
      type: 'save_conflict',
      key: newKey,
      entryId: staleEntry,
      answerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      appState: syncedAfterA,
      message: CONFLICT_NOTICE,
    }),
    afterOld,
  );
  assert.equal(
    clientReducer(afterOld, {
      type: 'save_unauthorized',
      key: newKey,
      entryId: staleEntry,
      answerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    }),
    afterOld,
  );

  // Now user submits choice 2 (new answerId B) -> receives 409 from server and syncs cleanly to next question!
  await runSubmitAnswer(
    afterOld,
    api,
    dispatch,
    () => 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  );
  const afterNew = current();
  assert.equal(afterNew.view, 'active');
  assert.equal(afterNew.notice, CONFLICT_NOTICE);
  assert.equal(afterNew.index, 6);
});

test('8. StrictMode나 늦게 온 초기 조회는 학습 화면을 홈으로 되돌리지 않고 다시 시도는 정상 동작한다', async () => {
  const homeState = makeStateWithSession();
  let state: ClientState = initialClientState;
  const dispatch = (action: ClientAction) => {
    state = clientReducer(state, action);
  };
  const current = (): ClientState => state;

  let resolveFirstLoad!: (res: StateApiResult) => void;
  let resolveSecondLoad!: (res: StateApiResult) => void;
  let loadCount = 0;

  const api = makeMockApi({
    getState() {
      loadCount++;
      if (loadCount === 1) {
        return new Promise((resolve) => {
          resolveFirstLoad = resolve;
        });
      }
      if (loadCount === 2) {
        return new Promise((resolve) => {
          resolveSecondLoad = resolve;
        });
      }
      if (loadCount === 3) {
        return Promise.resolve({ kind: 'error', message: '일시 오류' });
      }
      return Promise.resolve({ kind: 'ok', state: homeState });
    },
    async startSession() {
      return { kind: 'ok', state: homeState };
    },
  });

  // Mount 1 starts load #1 (StrictMode cleans it up by setting cancelled1 = true, OR even without cancellation!)
  let cancelled1 = false;
  const load1 = runLoadState(api, dispatch, 1, () => cancelled1);
  cancelled1 = true;

  // Mount 2 starts load #2 and finishes quickly.
  const load2 = runLoadState(api, dispatch, 2, () => false);
  resolveSecondLoad({ kind: 'ok', state: homeState });
  await load2;
  assert.equal(current().view, 'home');

  // User starts study -> enters active view!
  await runStartSession(api, dispatch, 3);
  assert.equal(current().view, 'active');

  // Late load #1 resolves now -> ignored via cleanup!
  resolveFirstLoad({ kind: 'ok', state: homeState });
  await load1;
  assert.equal(current().view, 'active');

  // Even if an uncancelled stale load_ok arrives directly while in active view -> reducer ignores it!
  const afterStaleDispatch = clientReducer(current(), {
    type: 'load_ok',
    requestId: 1,
    appState: homeState,
  });
  assert.equal(afterStaleDispatch.view, 'active');

  // Retry from load_error works cleanly!
  let retryState: ClientState = initialClientState;
  const retryDispatch = (action: ClientAction) => {
    retryState = clientReducer(retryState, action);
  };
  const currentRetry = (): ClientState => retryState;
  await runLoadState(api, retryDispatch, 10);
  assert.equal(currentRetry().view, 'load_error');
  await runLoadState(api, retryDispatch, 11);
  assert.equal(currentRetry().view, 'home');
});

test('2. 마지막 답 저장 중 나가면 저장 완료(성공·실패·409) 후 홈에 그대로 있을 때만 조용히 최신 상태를 다시 조회한다', async () => {
  const activeAppState = makeStateWithSession();
  const completedSession: SessionPayload = {
    ...activeAppState.session!,
    status: 'completed',
    completedAt: 3000,
    durationSeconds: 12,
  };
  const completedAppState: AppStatePayload = {
    ...activeAppState,
    session: completedSession,
    nextReview: { day: '2026-12-02', count: 15 },
  };

  // (a) Save settles with ok / error / conflict while still on Home -> silently refreshes Home to latest state without applying save response directly!
  for (const outcome of ['ok', 'error', 'conflict'] as const) {
    let state: ClientState = advanceToFirstQuestion(activeAppState, 1);
    const dispatch = (action: ClientAction) => {
      state = clientReducer(state, action);
    };
    const current = (): ClientState => state;
    let seq = 100;
    const nextRequestId = () => ++seq;

    state = clientReducer(state, { type: 'choose', key: stepKey(state), index: 0 });
    assert.equal(state.view, 'active');

    let resolveSave!: (res: AnswerApiResult) => void;
    let getStateCall = 0;
    const api = makeMockApi({
      async getState() {
        getStateCall++;
        // Call 1 (during exit): returns stale active state before save completes.
        // Call 2 (after save settles): returns latest completed state!
        return { kind: 'ok', state: getStateCall === 1 ? activeAppState : completedAppState };
      },
      async startSession() {
        return { kind: 'ok', state: activeAppState };
      },
      submitAnswer() {
        return new Promise((resolve) => {
          resolveSave = resolve;
        });
      },
    });

    const savePromise = runSubmitAnswer(
      state,
      api,
      dispatch,
      () => crypto.randomUUID(),
      { getCurrentState: current, nextRequestId },
    );

    await runReturnHome(api, dispatch, nextRequestId());
    const homeBeforeSettle = current();
    assert.equal(homeBeforeSettle.view, 'home');
    assert.equal(homeBeforeSettle.appState.session?.status, 'active');
    assert.equal(getStateCall, 1);

    if (outcome === 'ok') {
      resolveSave({
        kind: 'ok',
        data: {
          correct: true,
          session: completedSession,
          nextReview: completedAppState.nextReview,
          completedState: completedAppState,
        },
      });
    } else if (outcome === 'error') {
      resolveSave({ kind: 'error', message: '저장하지 못했어요.' });
    } else {
      resolveSave({ kind: 'conflict', message: CONFLICT_NOTICE, state: completedAppState });
    }

    await savePromise;
    const homeAfterSettle = current();
    assert.equal(homeAfterSettle.view, 'home');
    assert.equal(homeAfterSettle.notice, null); // Save response itself never injected conflict banner or changed view!
    assert.equal(homeAfterSettle.appState.session?.status, 'completed');
    assert.equal(getStateCall, 2);
  }

  // (b) If user already started a new session before save settles (or while background refresh is in flight) -> screen is NOT reverted!
  {
    let state: ClientState = advanceToFirstQuestion(activeAppState, 1);
    const dispatch = (action: ClientAction) => {
      state = clientReducer(state, action);
    };
    const current = (): ClientState => state;
    let seq = 200;
    const nextRequestId = () => ++seq;

    state = clientReducer(state, { type: 'choose', key: stepKey(state), index: 0 });
    assert.equal(state.view, 'active');

    let resolveSave!: (res: AnswerApiResult) => void;
    let resolveBgRefresh!: (res: StateApiResult) => void;
    let getStateCall = 0;
    const api = makeMockApi({
      getState() {
        getStateCall++;
        if (getStateCall === 1) return Promise.resolve({ kind: 'ok', state: activeAppState });
        return new Promise((resolve) => {
          resolveBgRefresh = resolve;
        });
      },
      async startSession() {
        return { kind: 'ok', state: activeAppState };
      },
      submitAnswer() {
        return new Promise((resolve) => {
          resolveSave = resolve;
        });
      },
    });

    const savePromise = runSubmitAnswer(
      state,
      api,
      dispatch,
      () => crypto.randomUUID(),
      { getCurrentState: current, nextRequestId },
    );

    await runReturnHome(api, dispatch, nextRequestId());
    assert.equal(current().view, 'home');

    // Save settles -> triggers background refresh (which stays pending).
    resolveSave({
      kind: 'ok',
      data: {
        correct: true,
        session: completedSession,
        nextReview: completedAppState.nextReview,
        completedState: completedAppState,
      },
    });
    // Wait a microtask tick for background refresh to start.
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(getStateCall, 2);

    // User clicks Start before background refresh finishes -> enters active view!
    await runStartSession(api, dispatch, nextRequestId());
    assert.equal(current().view, 'active');

    // Background refresh now finishes -> MUST NOT revert active view to home!
    resolveBgRefresh({ kind: 'ok', state: completedAppState });
    await savePromise;
    assert.equal(current().view, 'active');
  }

  // (c) If app unmounts before save settles -> no refresh call and no state change!
  {
    let state: ClientState = advanceToFirstQuestion(activeAppState, 1);
    const dispatch = (action: ClientAction) => {
      state = clientReducer(state, action);
    };
    const current = (): ClientState => state;
    let seq = 300;
    const nextRequestId = () => ++seq;
    let unmounted = false;

    state = clientReducer(state, { type: 'choose', key: stepKey(state), index: 0 });
    assert.equal(state.view, 'active');

    let resolveSave!: (res: AnswerApiResult) => void;
    let getStateCall = 0;
    const api = makeMockApi({
      async getState() {
        getStateCall++;
        return { kind: 'ok', state: activeAppState };
      },
      async startSession() {
        return { kind: 'ok', state: activeAppState };
      },
      submitAnswer() {
        return new Promise((resolve) => {
          resolveSave = resolve;
        });
      },
    });

    const savePromise = runSubmitAnswer(
      state,
      api,
      dispatch,
      () => crypto.randomUUID(),
      { getCurrentState: current, nextRequestId, isCancelled: () => unmounted },
    );

    await runReturnHome(api, dispatch, nextRequestId());
    assert.equal(getStateCall, 1);
    unmounted = true;

    resolveSave({ kind: 'error', message: 'fail' });
    await savePromise;
    assert.equal(getStateCall, 1);
    assert.equal(current().view, 'home');
  }

  // (d) If background refresh fails -> already-displayed Home is NOT replaced with an error screen or error banner!
  {
    let state: ClientState = advanceToFirstQuestion(activeAppState, 1);
    const dispatch = (action: ClientAction) => {
      state = clientReducer(state, action);
    };
    const current = (): ClientState => state;
    let seq = 400;
    const nextRequestId = () => ++seq;

    state = clientReducer(state, { type: 'choose', key: stepKey(state), index: 0 });
    assert.equal(state.view, 'active');

    let resolveSave!: (res: AnswerApiResult) => void;
    let getStateCall = 0;
    const api = makeMockApi({
      async getState() {
        getStateCall++;
        if (getStateCall === 1) return { kind: 'ok', state: activeAppState };
        return { kind: 'error', message: '네트워크 오류' };
      },
      async startSession() {
        return { kind: 'ok', state: activeAppState };
      },
      submitAnswer() {
        return new Promise((resolve) => {
          resolveSave = resolve;
        });
      },
    });

    const savePromise = runSubmitAnswer(
      state,
      api,
      dispatch,
      () => crypto.randomUUID(),
      { getCurrentState: current, nextRequestId },
    );

    await runReturnHome(api, dispatch, nextRequestId());
    assert.equal(current().view, 'home');

    resolveSave({ kind: 'error', message: '저장 실패' });
    await savePromise;
    const finalHome = current();
    assert.equal(finalHome.view, 'home');
    assert.equal(finalHome.error, null);
    assert.equal(getStateCall, 2);
  }
});

test('3단계 화면 로직: opaqueredirect·401·503·네트워크 오류 구분과 redirect: manual 적용', async () => {
  const seenRedirects: (RequestRedirect | undefined)[] = [];
  let mode: 'opaqueredirect' | '401' | '503' | 'network' | 'timeout' = 'opaqueredirect';

  const fetchImpl: typeof fetch = (_input, init) => {
    seenRedirects.push(init?.redirect);
    if (mode === 'network') return Promise.reject(new TypeError('network down'));
    if (mode === 'timeout') return new Promise<Response>(() => {});
    if (mode === 'opaqueredirect') {
      return Promise.resolve({
        type: 'opaqueredirect',
        status: 0,
        ok: false,
        body: null,
        json: async () => ({}),
      } as unknown as Response);
    }
    const status = mode === '401' ? 401 : 503;
    return Promise.resolve({
      type: 'basic',
      status,
      ok: false,
      body: null,
      json: async () => ({}),
    } as unknown as Response);
  };

  const client = createFetchApiClient(fetchImpl, 25);

  // opaqueredirect -> unauthorized (로그인 만료) across all 5 APIs!
  mode = 'opaqueredirect';
  assert.equal((await client.getState()).kind, 'unauthorized');
  assert.equal((await client.startSession()).kind, 'unauthorized');
  assert.equal(
    (await client.submitAnswer({ sessionId: 's', slot: '0:w', answerId: crypto.randomUUID(), response: 0 })).kind,
    'unauthorized',
  );
  assert.equal((await client.exportRecords()).kind, 'unauthorized');
  assert.equal((await client.deleteRecords("0".repeat(32))).kind, 'unauthorized');
  assert(seenRedirects.every((r) => r === 'manual'));

  // 401 -> unauthorized
  mode = '401';
  assert.equal((await client.getState()).kind, 'unauthorized');

  // 503 -> service_unavailable (NOT unauthorized!)
  mode = '503';
  assert.deepEqual(await client.getState(), {
    kind: 'service_unavailable',
    message: SERVICE_UNAVAILABLE_MESSAGE,
  });
  assert.deepEqual(
    await client.submitAnswer({ sessionId: 's', slot: '0:w', answerId: crypto.randomUUID(), response: 0 }),
    { kind: 'service_unavailable', message: SERVICE_UNAVAILABLE_MESSAGE },
  );
  assert.deepEqual(await client.deleteRecords("0".repeat(32)), {
    kind: 'service_unavailable',
    message: SERVICE_UNAVAILABLE_MESSAGE,
  });

  // Network error & timeout -> error (or uncertain on delete), NOT unauthorized!
  mode = 'network';
  assert.equal((await client.getState()).kind, 'error');
  assert.deepEqual(await client.deleteRecords("0".repeat(32)), {
    kind: 'uncertain',
    message: DELETE_UNCERTAIN_MESSAGE,
  });

  mode = 'timeout';
  assert.deepEqual(await client.deleteRecords("0".repeat(32)), {
    kind: 'uncertain',
    message: DELETE_UNCERTAIN_MESSAGE,
  });

  // Verify 503 during submitAnswer does NOT set authError (does not tell user to re-login).
  const initial = makeStateWithSession();
  let activeState: ClientState = advanceToFirstQuestion(initial, 1);
  activeState = clientReducer(activeState, { type: 'choose', key: stepKey(activeState), index: 0 });
  assert.equal(activeState.view, 'active');
  mode = '503';
  await runSubmitAnswer(activeState, client, (action) => {
    activeState = clientReducer(activeState, action);
  });
  assert.equal(activeState.view, 'active');
  assert.equal(activeState.authError, null);
  assert.equal(activeState.saveStatus, 'error');
  assert.equal(activeState.saveErrorMessage, SERVICE_UNAVAILABLE_MESSAGE);
});

test('3단계 화면 로직: 답변 저장이 404면 최신 상태를 불러와 홈으로 이동하고, 조회 실패 시 다시 시도를 보여 준다', async () => {
  const initial = makeStateWithSession();
  const emptyAfterDelete: AppStatePayload = {
    ...initial,
    session: null,
    completedLessonCount: 0,
    masteredWordCount: 0,
  };

  // (a) 404 followed by successful getState -> goes Home with deleted notice!
  {
    let state: ClientState = advanceToFirstQuestion(initial, 1);
    const dispatch = (action: ClientAction) => {
      state = clientReducer(state, action);
    };
    const current = (): ClientState => state;
    state = clientReducer(state, { type: 'choose', key: stepKey(state), index: 0 });
    assert.equal(state.view, 'active');

    const api = makeMockApi({
      async submitAnswer() {
        return { kind: 'not_found' };
      },
      async getState() {
        return { kind: 'ok', state: emptyAfterDelete };
      },
    });

    await runSubmitAnswer(state, api, dispatch, () => crypto.randomUUID(), {
      getCurrentState: current,
      nextRequestId: () => 1,
    });
    const after = current();
    assert.equal(after.view, 'home');
    assert.equal(after.notice, DELETED_SESSION_NOTICE);
    assert.equal(after.appState.session, null);
  }

  // (b) 404 followed by failed getState -> NOT stuck in 'saving', shows deletedSyncError, retry succeeds!
  {
    let state: ClientState = advanceToFirstQuestion(initial, 1);
    const dispatch = (action: ClientAction) => {
      state = clientReducer(state, action);
    };
    const current = (): ClientState => state;
    state = clientReducer(state, { type: 'choose', key: stepKey(state), index: 0 });
    assert.equal(state.view, 'active');

    let getCalls = 0;
    const api = makeMockApi({
      async submitAnswer() {
        return { kind: 'not_found' };
      },
      async getState() {
        getCalls++;
        if (getCalls === 1) return { kind: 'error', message: '상태 조회 실패' };
        return { kind: 'ok', state: emptyAfterDelete };
      },
    });

    await runSubmitAnswer(state, api, dispatch, () => crypto.randomUUID(), {
      getCurrentState: current,
      nextRequestId: () => 1,
    });
    const stuckCheck = current();
    assert.equal(stuckCheck.view, 'active');
    assert.equal(stuckCheck.saveStatus, 'idle');
    assert.equal(stuckCheck.deletedSyncError, '상태 조회 실패');

    await runSyncAfterDeletedSession(stuckCheck, api, dispatch);
    const recovered = current();
    assert.equal(recovered.view, 'home');
    assert.equal(recovered.notice, DELETED_SESSION_NOTICE);
  }

  // (c) Stale 404 from previous entryId is ignored!
  {
    let state: ClientState = advanceToFirstQuestion(initial, 1);
    const dispatch = (action: ClientAction) => {
      state = clientReducer(state, action);
    };
    const current = (): ClientState => state;
    state = clientReducer(state, { type: 'choose', key: stepKey(state), index: 0 });
    assert.equal(state.view, 'active');

    let resolve404!: (res: AnswerApiResult) => void;
    let getCalls = 0;
    const api = makeMockApi({
      submitAnswer() {
        return new Promise((resolve) => {
          resolve404 = resolve;
        });
      },
      async getState() {
        getCalls++;
        return { kind: 'ok', state: initial };
      },
      async startSession() {
        return { kind: 'ok', state: initial };
      },
    });

    const p = runSubmitAnswer(state, api, dispatch, () => crypto.randomUUID(), {
      getCurrentState: current,
      nextRequestId: () => 10,
    });
    await runReturnHome(api, dispatch, 11);
    await runStartSession(api, dispatch, 12);
    assert.equal(current().view, 'active');
    const callsBefore = getCalls;

    resolve404({ kind: 'not_found' });
    await p;
    assert.equal(current().view, 'active');
    assert.equal(getCalls, callsBefore);
  }
});

test('3단계 화면 로직: 기록 삭제(성공·실패·시간 초과·중복 클릭·늦은 조회 무시) 및 기록 내려받기 형식 검증', async () => {
  const withData = makeStateWithSession();
  const emptyState: AppStatePayload = { ...withData, session: null };

  // Settings cannot be opened during active study, only from Home.
  const activeState = advanceToFirstQuestion(withData, 1);
  assert.equal(clientReducer(activeState, { type: 'open_settings' }), activeState);

  // Open settings from Home.
  let state: ClientState = clientReducer(
    clientReducer(initialClientState, { type: 'load_start', requestId: 1 }),
    { type: 'load_ok', requestId: 1, appState: withData },
  );
  state = clientReducer(state, { type: 'open_settings' });
  assert.equal(state.view, 'settings');

  // 1. Export: invalid format/version MUST NOT save file!
  const badExportFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ format: 'wrong', version: 99, exportedAt: '2026-12-01T00:00:00Z' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  const badExportClient = createFetchApiClient(badExportFetch, 50);
  let savedCount = 0;
  const dispatch = (action: ClientAction) => {
    state = clientReducer(state, action);
  };
  const current = (): ClientState => state;

  const badOk = await runExportRecords(
    current() as SettingsClientState,
    badExportClient,
    dispatch,
    () => {
      savedCount++;
    },
  );
  assert.equal(badOk, false);
  assert.equal(savedCount, 0);
  assert.equal((current() as SettingsClientState).exportStatus, 'error');

  // Valid export saves file!
  const validPayload: ExportRecordsPayload = {
    format: 'english-basics-export',
    version: 1,
    exportedAt: '2026-12-01T00:00:00.000Z',
    sessions: [],
    answers: [],
    words: [],
    lessons: [],
  };
  const goodExportFetch: typeof fetch = async () =>
    new Response(JSON.stringify(validPayload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  const goodOk = await runExportRecords(
    current() as SettingsClientState,
    createFetchApiClient(goodExportFetch, 50),
    dispatch,
    (data) => {
      assert.deepEqual(data, validPayload);
      savedCount++;
    },
  );
  assert.equal(goodOk, true);
  assert.equal(savedCount, 1);

  // 2. Delete: uncertain/timeout error keeps existing state intact and informs user!
  const uncertainApi = makeMockApi({
    async deleteRecords() {
      return { kind: 'uncertain', message: DELETE_UNCERTAIN_MESSAGE };
    },
  });
  const delFail = await runDeleteRecords(current() as SettingsClientState, uncertainApi, dispatch);
  assert.equal(delFail, false);
  const afterUncertain = current() as SettingsClientState;
  assert.equal(afterUncertain.deleteStatus, 'error');
  assert.equal(afterUncertain.deleteError, DELETE_UNCERTAIN_MESSAGE);
  assert.equal(afterUncertain.appState.session?.sessionId, withData.session?.sessionId);

  // 3. Delete: prevents double click while in flight, updates state only after 200, and ignores late pre-delete load!
  let resolveDelete!: (res: DeleteApiResult) => void;
  let deleteCalls = 0;
  const slowDeleteApi = makeMockApi({
    deleteRecords() {
      deleteCalls++;
      return new Promise((resolve) => {
        resolveDelete = resolve;
      });
    },
  });
  const p1 = runDeleteRecords(current() as SettingsClientState, slowDeleteApi, dispatch);
  assert.equal((current() as SettingsClientState).deleteStatus, 'deleting');
  // Second click while deleting is ignored!
  const p2 = await runDeleteRecords(current() as SettingsClientState, slowDeleteApi, dispatch);
  assert.equal(p2, false);
  assert.equal(deleteCalls, 1);
  // Cannot close settings while deleting!
  assert.equal(clientReducer(current(), { type: 'close_settings' }).view, 'settings');

  // Server confirms delete 200 -> state updated + notice shown!
  resolveDelete({ kind: 'ok', state: emptyState });
  assert.equal(await p1, true);
  const afterDelete = current() as SettingsClientState;
  assert.equal(afterDelete.appState.session, null);
  assert.equal(afterDelete.notice, DELETED_ALL_NOTICE);

  // Late pre-delete load_ok cannot resurrect deleted records!
  state = clientReducer(afterDelete, { type: 'close_settings' });
  assert.equal(state.view, 'home');
  const afterLateLoad = clientReducer(state, {
    type: 'load_ok',
    requestId: 1,
    appState: withData,
  });
  assert.equal(afterLateLoad.view, 'home');
  assert.equal(afterLateLoad.appState.session, null);
});

test('기록 삭제: 확인한 계정 값을 보내고, 계정이 바뀌면 삭제하지 않은 채 현재 계정 상태로 바꾼다', async () => {
  const keyA = 'a'.repeat(32);
  const keyB = 'b'.repeat(32);
  const stateA: AppStatePayload = { ...makeStateWithSession(), accountKey: keyA };
  const stateB: AppStatePayload = { ...makeStateWithSession(), session: null, accountKey: keyB };

  let state: ClientState = clientReducer(
    clientReducer(initialClientState, { type: 'load_start', requestId: 1 }),
    { type: 'load_ok', requestId: 1, appState: stateA },
  );
  state = clientReducer(state, { type: 'open_settings' });
  const dispatch = (action: ClientAction) => {
    state = clientReducer(state, action);
  };

  // The request carries the key of the account whose records were on screen.
  const sentKeys: string[] = [];
  const api = makeMockApi({
    async deleteRecords(accountKey) {
      sentKeys.push(accountKey);
      return { kind: 'account_changed', message: '계정이 바뀌었어요' };
    },
    async getState() {
      return { kind: 'ok', state: stateB };
    },
  });
  assert.equal(await runDeleteRecords(state as SettingsClientState, api, dispatch), false);
  assert.deepEqual(sentKeys, [keyA]);
  const after = state as SettingsClientState;
  assert.equal(after.view, 'settings');
  assert.equal(after.deleteStatus, 'error');
  assert.equal(after.deleteError, '계정이 바뀌었어요');
  assert.equal(after.notice, null);
  assert.equal(after.appState.accountKey, keyB);

  // A retry now confirms for the new account.
  const ok = makeMockApi({
    async deleteRecords(accountKey) {
      sentKeys.push(accountKey);
      return { kind: 'ok', state: stateB };
    },
  });
  assert.equal(await runDeleteRecords(state as SettingsClientState, ok, dispatch), true);
  assert.deepEqual(sentKeys, [keyA, keyB]);

  // The fetch client maps 409 to account_changed and sends the key in the body.
  let sentBody = '';
  const fetch409: typeof fetch = async (_url, init) => {
    sentBody = String(init?.body);
    return new Response(JSON.stringify({ error: 'account_changed', message: 'x' }), {
      status: 409,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const result = await createFetchApiClient(fetch409, 50).deleteRecords(keyA);
  assert.equal(result.kind, 'account_changed');
  assert.deepEqual(JSON.parse(sentBody), { confirm: 'DELETE_MY_RECORDS', accountKey: keyA });
});

test('기록 삭제: 내려받는 중에는 삭제를 시작하지 않는다', async () => {
  let state: ClientState = clientReducer(
    clientReducer(initialClientState, { type: 'load_start', requestId: 1 }),
    { type: 'load_ok', requestId: 1, appState: { ...makeStateWithSession(), accountKey: 'a'.repeat(32) } },
  );
  state = clientReducer(state, { type: 'open_settings' });
  state = clientReducer(state, { type: 'export_start' });
  assert.equal((state as SettingsClientState).exportStatus, 'loading');
  let calls = 0;
  const api = makeMockApi({
    async deleteRecords() {
      calls++;
      return { kind: 'error', message: 'unused' };
    },
  });
  assert.equal(
    await runDeleteRecords(state as SettingsClientState, api, (a) => {
      state = clientReducer(state, a);
    }),
    false,
  );
  assert.equal(calls, 0);
  assert.equal((state as SettingsClientState).deleteStatus, 'idle');
});

test('기록 삭제: 설정을 나갔다 들어와 삭제해도 진행 중이던 내려받기 파일은 저장되지 않는다', async () => {
  const appState: AppStatePayload = { ...makeStateWithSession(), accountKey: 'a'.repeat(32) };
  let state: ClientState = clientReducer(
    clientReducer(initialClientState, { type: 'load_start', requestId: 1 }),
    { type: 'load_ok', requestId: 1, appState },
  );
  state = clientReducer(state, { type: 'open_settings' });
  const dispatch = (a: ClientAction) => {
    state = clientReducer(state, a);
  };
  const guard = createExportGuard();

  let resolveExport!: (r: Awaited<ReturnType<ApiClient['exportRecords']>>) => void;
  const api = makeMockApi({
    exportRecords: () => new Promise((r) => (resolveExport = r)),
    async deleteRecords() {
      return { kind: 'ok', state: { ...appState, session: null } };
    },
  });
  let saved = 0;
  const superseded = guard.begin();
  const exporting = runExportRecords(state as SettingsClientState, api, dispatch, () => saved++, superseded);

  // Leave Settings and come back: exportStatus resets, so the delete button is enabled again.
  state = clientReducer(state, { type: 'close_settings' });
  state = clientReducer(state, { type: 'open_settings' });
  assert.equal((state as SettingsClientState).exportStatus, 'idle');

  guard.invalidate();
  assert.equal(await runDeleteRecords(state as SettingsClientState, api, dispatch), true);

  resolveExport({
    kind: 'ok',
    data: {
      format: 'english-basics-export',
      version: 1,
      exportedAt: '2026-12-01T00:00:00.000Z',
      sessions: [],
      answers: [],
      words: [],
      lessons: [],
    },
  });
  assert.equal(await exporting, false);
  assert.equal(saved, 0);

  // A download started after the delete still works.
  const fresh = guard.begin();
  assert.equal(fresh(), false);
});

function makeStateWithReviewsAndLesson(
  reviewCount: number,
  lesson: Lesson | null = sampleLesson,
  answers: SessionPayload['answers'] = [],
): AppStatePayload {
  const reviewWords: Word[] = Array.from({ length: reviewCount }, (_, i) => ({
    id: 'L00-W0' + (i + 1),
    english: 'rev' + (i + 1),
    meaning: '복습뜻' + (i + 1),
  }));
  const reviews: Array<{ progress: WordProgressRecord; word: Word }> = reviewWords.map((word) => ({
    word,
    progress: {
      wordId: word.id,
      stage: 0,
      mastered: false,
      nextReviewDay: '2026-12-01',
      reviewCount: 0,
    },
  }));
  const plan = buildSessionPlan({
    reviews,
    lesson,
    pools: {
      dueWords: reviewWords,
      learnedWords: reviewWords,
      allWords: [...reviewWords, ...words],
    },
    random: () => 0.5,
  });
  return {
    today: '2026-12-01',
    dueReviewCount: reviewCount,
    totalDueReviewCount: reviewCount,
    nextLesson: lesson
      ? {
          number: lesson.number,
          title: lesson.title,
          wordCount: lesson.words.length,
          sentenceCount: lesson.sentences.length,
        }
      : null,
    nextLessonSkippedByReviews: false,
    masteredWordCount: 0,
    completedLessonCount: 0,
    totalLessonCount: 1,
    nextReview: null,
    logoutUrl: null,
    session: {
      sessionId: 'sess-skip-1',
      day: '2026-12-01',
      status: 'active',
      startedAt: 1000,
      lastActivityAt: 1000,
      completedAt: null,
      durationSeconds: null,
      lessonCompletedAt: null,
      plan,
      answers,
    },
  };
}

test('단어 건너뛰기(1)(5): 정답 option index로 plan 순서대로 하나씩 전송하고 완료 후 첫 pattern 단계로 이동한다', async () => {
  const baseWithReview = makeStateWithReviewsAndLesson(1);
  const reviewStep = baseWithReview.session!.plan.steps[0];
  assert.equal(reviewStep.kind, 'review');

  // Review is already answered; user lands on the first study card.
  const reviewAnswer = {
    slot: reviewStep.slot,
    answerId: '00000000-0000-4000-8000-000000000000',
    correct: true,
    answeredAt: 1500,
  };
  const appState = makeStateWithReviewsAndLesson(1, sampleLesson, [reviewAnswer]);
  let state: ClientState = enterActiveSession(appState, appState.session!);
  const current = (): ClientState => state;
  assert.equal(state.view, 'active');
  assert.equal(state.queue[state.index].kind, 'study');
  assert.equal(canShowSkipWords(state), true);

  const expectedWordQuestions = state.session.plan.steps.filter(
    (step): step is WordQuestion => step.kind === 'word',
  );
  assert.equal(expectedWordQuestions.length, 6);

  const sentPayloads: AnswerRequestPayload[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  let serverAnswers = [...appState.session!.answers];
  let resolveFirst!: (value: AnswerApiResult) => void;

  const api = makeMockApi({
    submitAnswer(payload) {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      sentPayloads.push(payload);

      const question = expectedWordQuestions[sentPayloads.length - 1];
      const graded = validateAndGradeAnswer(question, payload.response);
      assert.deepEqual(graded, { valid: true, correct: true });

      serverAnswers = [
        ...serverAnswers,
        {
          slot: payload.slot,
          answerId: payload.answerId,
          correct: true,
          answeredAt: 2000 + sentPayloads.length,
        },
      ];

      if (sentPayloads.length === 1) {
        return new Promise<AnswerApiResult>((resolve) => {
          resolveFirst = (res) => {
            inFlight -= 1;
            resolve(res);
          };
        });
      }
      inFlight -= 1;
      return Promise.resolve({
        kind: 'ok',
        data: {
          correct: true,
          session: { ...appState.session!, answers: serverAnswers },
          nextReview: null,
          completedState: null,
        },
      });
    },
  });

  let idSeq = 0;
  const genId = () => `10000000-0000-4000-8000-${String(++idSeq).padStart(12, '0')}`;
  const dispatch = (action: ClientAction) => {
    state = clientReducer(state, action);
  };

  const skipPromise = runSkipWords(state, api, dispatch, genId);
  const whileSaving = current();
  assert.equal(whileSaving.view, 'active');
  assert.equal(whileSaving.skipStatus, 'saving');
  assert.equal(hasUnsavedAnswer(whileSaving), true);
  assert.equal(sentPayloads.length, 1);

  // Duplicate trigger while saving must be ignored.
  await runSkipWords(whileSaving, api, dispatch, genId);
  assert.equal(sentPayloads.length, 1);

  // Cannot advance with next while saving.
  assert.equal(clientReducer(whileSaving, { type: 'next', key: stepKey(whileSaving) }), whileSaving);

  // Finish the first request so remaining 5 proceed strictly sequentially.
  resolveFirst({
    kind: 'ok',
    data: {
      correct: true,
      session: { ...appState.session!, answers: serverAnswers },
      nextReview: null,
      completedState: null,
    },
  });
  await skipPromise;

  assert.equal(maxConcurrent, 1);
  assert.deepEqual(
    sentPayloads.map((p) => p.slot),
    expectedWordQuestions.map((q) => q.slot),
  );
  assert.equal(new Set(sentPayloads.map((p) => p.answerId)).size, expectedWordQuestions.length);

  // Moves directly to the first pattern card and clears skip status.
  const doneState = current();
  assert.equal(doneState.view, 'active');
  assert.equal(doneState.round, 0);
  assert.equal(doneState.skipStatus, 'idle');
  assert.equal(doneState.skipErrorMessage, null);
  assert.equal(doneState.skipPendingAttempt, null);
  assert.equal(doneState.skipProgress, null);
  assert.equal(hasUnsavedAnswer(doneState), false);
  const firstPatternIndex = doneState.session.plan.steps.findIndex((step) => step.kind === 'pattern');
  assert.equal(doneState.index, firstPatternIndex);
  assert.equal(doneState.queue[doneState.index].kind, 'pattern');

  // Reloading / resuming on another device lands on the exact same first pattern card.
  const resumed = enterActiveSession(doneState.appState, doneState.session);
  assert.equal(resumed.view, 'active');
  assert.equal(resumed.index, firstPatternIndex);
  assert.equal(resumed.queue[resumed.index].kind, 'pattern');
});

test('단어 건너뛰기(2): 중간 실패 시 멈추고 이미 저장된 답은 유지하며, 다시 시도하면 남은 것부터 이어서 전송한다', async () => {
  const appState = makeStateWithSession();
  let state: ClientState = enterActiveSession(appState, appState.session!);
  const current = (): ClientState => state;
  assert.equal(state.view, 'active');

  const wordQuestions = state.session.plan.steps.filter(
    (step): step is WordQuestion => step.kind === 'word',
  );
  assert.equal(wordQuestions.length, 6);

  const sentPayloads: AnswerRequestPayload[] = [];
  let savedAnswers: SessionPayload['answers'] = [];
  let shouldFailThird = true;

  const api = makeMockApi({
    async submitAnswer(payload) {
      sentPayloads.push(payload);
      if (shouldFailThird && payload.slot === wordQuestions[2].slot) {
        shouldFailThird = false;
        return { kind: 'service_unavailable', message: SERVICE_UNAVAILABLE_MESSAGE };
      }
      savedAnswers = [
        ...savedAnswers,
        {
          slot: payload.slot,
          answerId: payload.answerId,
          correct: true,
          answeredAt: 3000 + sentPayloads.length,
        },
      ];
      return {
        kind: 'ok',
        data: {
          correct: true,
          session: { ...appState.session!, answers: savedAnswers },
          nextReview: null,
          completedState: null,
        },
      };
    },
  });

  let idSeq = 0;
  const genId = () => `20000000-0000-4000-8000-${String(++idSeq).padStart(12, '0')}`;
  const dispatch = (action: ClientAction) => {
    state = clientReducer(state, action);
  };

  // First run: W1, W2 succeed, W3 fails with 503 -> stops before W4..W6.
  await runSkipWords(state, api, dispatch, genId);
  const failedState = current();
  assert.equal(failedState.view, 'active');
  assert.equal(failedState.skipStatus, 'error');
  assert.equal(failedState.skipErrorMessage, SERVICE_UNAVAILABLE_MESSAGE);
  assert.equal(failedState.authError, null);
  assert.deepEqual(failedState.skipProgress, { done: 2, total: 6 });
  assert.equal(failedState.session.answers.length, 2);
  assert.deepEqual(
    sentPayloads.map((p) => p.slot),
    wordQuestions.slice(0, 3).map((q) => q.slot),
  );
  const failedThirdAnswerId = sentPayloads[2].answerId;

  // Retry: sends only remaining W3..W6 (does NOT resend W1, W2), reuses failed W3 answerId, new IDs for W4..W6.
  await runSkipWords(failedState, api, dispatch, genId);
  const retriedState = current();
  assert.equal(retriedState.view, 'active');
  assert.equal(retriedState.skipStatus, 'idle');
  assert.equal(retriedState.queue[retriedState.index].kind, 'pattern');
  assert.equal(retriedState.session.answers.length, 6);

  const retryPayloads = sentPayloads.slice(3);
  assert.deepEqual(
    retryPayloads.map((p) => p.slot),
    wordQuestions.slice(2).map((q) => q.slot),
  );
  assert.equal(retryPayloads[0].answerId, failedThirdAnswerId);
  assert.equal(new Set(retryPayloads.map((p) => p.answerId)).size, 4);
});

test('단어 건너뛰기(3): 401·409·404와 저장 중 화면 이탈을 기존 저장 규칙대로 처리한다', async () => {
  // (a) 401 on 2nd word -> stops, preserves 1st saved word, shows login expired with unsaved: true.
  {
    const appState = makeStateWithSession();
    let state: ClientState = enterActiveSession(appState, appState.session!);
    const current = (): ClientState => state;
    assert.equal(state.view, 'active');
    const wordQuestions = state.session.plan.steps.filter(
      (step): step is WordQuestion => step.kind === 'word',
    );
    const sent: AnswerRequestPayload[] = [];
    const api = makeMockApi({
      async submitAnswer(payload) {
        sent.push(payload);
        if (sent.length === 1) {
          return {
            kind: 'ok',
            data: {
              correct: true,
              session: {
                ...appState.session!,
                answers: [
                  { slot: payload.slot, answerId: payload.answerId, correct: true, answeredAt: 2000 },
                ],
              },
              nextReview: null,
              completedState: null,
            },
          };
        }
        return { kind: 'unauthorized' };
      },
    });
    await runSkipWords(state, api, (action) => {
      state = clientReducer(state, action);
    });
    const after401 = current();
    assert.equal(sent.length, 2);
    assert.equal(sent[0].slot, wordQuestions[0].slot);
    assert.equal(sent[1].slot, wordQuestions[1].slot);
    assert.equal(after401.view, 'active');
    assert.equal(after401.session.answers.length, 1);
    assert.equal(after401.skipStatus, 'error');
    assert.deepEqual(after401.authError, { unsaved: true });
  }

  // (b) 409 on 2nd word -> stops and replaces with latest state + conflict notice.
  {
    const appState = makeStateWithSession();
    let state: ClientState = enterActiveSession(appState, appState.session!);
    const current = (): ClientState => state;
    assert.equal(state.view, 'active');
    const wordQuestions = state.session.plan.steps.filter(
      (step): step is WordQuestion => step.kind === 'word',
    );
    const syncedFromOtherDevice = makeStateWithSession([
      { slot: wordQuestions[0].slot, answerId: crypto.randomUUID(), correct: true, answeredAt: 2000 },
      { slot: wordQuestions[1].slot, answerId: crypto.randomUUID(), correct: true, answeredAt: 2100 },
    ]);
    let calls = 0;
    const api = makeMockApi({
      async submitAnswer(payload) {
        calls += 1;
        if (calls === 1) {
          return {
            kind: 'ok',
            data: {
              correct: true,
              session: {
                ...appState.session!,
                answers: [
                  { slot: payload.slot, answerId: payload.answerId, correct: true, answeredAt: 2000 },
                ],
              },
              nextReview: null,
              completedState: null,
            },
          };
        }
        return { kind: 'conflict', message: CONFLICT_NOTICE, state: syncedFromOtherDevice };
      },
    });
    await runSkipWords(state, api, (action) => {
      state = clientReducer(state, action);
    });
    const after409 = current();
    assert.equal(calls, 2);
    assert.equal(after409.view, 'active');
    assert.equal(after409.notice, CONFLICT_NOTICE);
    assert.equal(after409.skipStatus, 'idle');
    assert.equal(after409.session.answers.length, 2);
    assert.equal(after409.queue[after409.index].kind, 'word');
    assert.equal(canShowSkipWords(after409), false);

    // 409 with expired session -> moves to Home with conflict notice.
    let expiredState: ClientState = enterActiveSession(appState, appState.session!);
    const currentExpired = (): ClientState => expiredState;
    assert.equal(expiredState.view, 'active');
    const expiredApi = makeMockApi({
      async submitAnswer() {
        return { kind: 'conflict', message: CONFLICT_NOTICE, state: { ...appState, session: null } };
      },
    });
    await runSkipWords(expiredState, expiredApi, (action) => {
      expiredState = clientReducer(expiredState, action);
    });
    const afterExpired = currentExpired();
    assert.equal(afterExpired.view, 'home');
    assert.equal(afterExpired.notice, CONFLICT_NOTICE);
  }

  // (c) 404 -> reloads state and navigates to Home with deleted notice; if reload fails, retry recovers.
  {
    const appState = makeStateWithSession();
    const emptyAfterDelete: AppStatePayload = { ...appState, session: null };
    let state: ClientState = enterActiveSession(appState, appState.session!);
    const current = (): ClientState => state;
    assert.equal(state.view, 'active');
    let getCalls = 0;
    const api = makeMockApi({
      async submitAnswer() {
        return { kind: 'not_found' };
      },
      async getState() {
        getCalls += 1;
        if (getCalls === 1) return { kind: 'error', message: '조회 실패' };
        return { kind: 'ok', state: emptyAfterDelete };
      },
    });
    const dispatch = (action: ClientAction) => {
      state = clientReducer(state, action);
    };
    await runSkipWords(state, api, dispatch);
    const afterNotFoundErr = current();
    assert.equal(afterNotFoundErr.view, 'active');
    assert.equal(afterNotFoundErr.skipStatus, 'idle');
    assert.equal(afterNotFoundErr.deletedSyncError, '조회 실패');

    await runSyncAfterDeletedSession(afterNotFoundErr, api, dispatch);
    const afterRecover = current();
    assert.equal(afterRecover.view, 'home');
    assert.equal(afterRecover.notice, DELETED_SESSION_NOTICE);
  }

  // (d) Leaving to Home while skipping stops remaining requests and silently refreshes Home.
  {
    const appState = makeStateWithSession();
    let state: ClientState = enterActiveSession(appState, appState.session!, null, 1);
    const dispatch = (action: ClientAction) => {
      state = clientReducer(state, action);
    };
    const current = (): ClientState => state;
    let seq = 500;
    const nextRequestId = () => ++seq;

    let resolveSecond!: (res: AnswerApiResult) => void;
    let submitCalls = 0;
    let getStateCalls = 0;
    const wordQuestions = appState.session!.plan.steps.filter(
      (step): step is WordQuestion => step.kind === 'word',
    );
    const updatedAfterTwo = makeStateWithSession([
      { slot: wordQuestions[0].slot, answerId: crypto.randomUUID(), correct: true, answeredAt: 2000 },
      { slot: wordQuestions[1].slot, answerId: crypto.randomUUID(), correct: true, answeredAt: 2100 },
    ]);

    const api = makeMockApi({
      async getState() {
        getStateCalls += 1;
        return { kind: 'ok', state: getStateCalls === 1 ? appState : updatedAfterTwo };
      },
      submitAnswer(payload) {
        submitCalls += 1;
        if (submitCalls === 1) {
          return Promise.resolve({
            kind: 'ok',
            data: {
              correct: true,
              session: {
                ...appState.session!,
                answers: [
                  { slot: payload.slot, answerId: payload.answerId, correct: true, answeredAt: 2000 },
                ],
              },
              nextReview: null,
              completedState: null,
            },
          });
        }
        return new Promise((resolve) => {
          resolveSecond = resolve;
        });
      },
    });

    assert.equal(state.view, 'active');
    const skipPromise = runSkipWords(state, api, dispatch, () => crypto.randomUUID(), {
      getCurrentState: current,
      nextRequestId,
    });
    // Wait for first request to resolve and second request to start.
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(submitCalls, 2);

    // User exits to Home while 2nd request is in flight.
    await runReturnHome(api, dispatch, nextRequestId());
    assert.equal(current().view, 'home');
    assert.equal(getStateCalls, 1);

    resolveSecond({
      kind: 'ok',
      data: {
        correct: true,
        session: updatedAfterTwo.session!,
        nextReview: null,
        completedState: null,
      },
    });
    await skipPromise;

    // Must NOT have sent word #3..#6, and Home must be silently refreshed!
    assert.equal(submitCalls, 2);
    assert.equal(getStateCalls, 2);
    const finalState = current();
    assert.equal(finalState.view, 'home');
    assert.equal(finalState.appState.session?.answers.length, 2);
  }
});

test('단어 건너뛰기(4): 새 단어 첫 study 카드가 처음 보일 때만 버튼이 보이고, 그 외 조건에서는 숨긴다', () => {
  // 1. Lesson without reviews: visible on 1st study card, hidden on 2nd study card and word question.
  const noReviewApp = makeStateWithSession();
  let state = enterActiveSession(noReviewApp, noReviewApp.session!) as ActiveClientState;
  assert.equal(state.queue[state.index].kind, 'study');
  assert.equal(canShowSkipWords(state), true);

  // Move to 2nd study card -> hidden!
  state = clientReducer(state, { type: 'next', key: stepKey(state) }) as ActiveClientState;
  assert.equal(state.queue[state.index].kind, 'study');
  assert.equal(canShowSkipWords(state), false);

  // Advance to 1st word question -> hidden!
  const atWordQuestion = advanceToFirstQuestion(noReviewApp);
  assert.equal(atWordQuestion.queue[atWordQuestion.index].kind, 'word');
  assert.equal(canShowSkipWords(atWordQuestion), false);

  // 2. After solving group 1 words, landing on group 2's first study card -> hidden!
  const steps = noReviewApp.session!.plan.steps;
  const group1Answers = steps.slice(5, 10).map((step, i) => {
    assert.equal(step.kind, 'word');
    return { slot: step.slot, answerId: crypto.randomUUID(), correct: true, answeredAt: 1000 + i };
  });
  const atGroup2Study = enterActiveSession(noReviewApp, {
    ...noReviewApp.session!,
    answers: group1Answers,
  }) as ActiveClientState;
  assert.equal(atGroup2Study.queue[atGroup2Study.index].kind, 'study');
  assert.equal(canShowSkipWords(atGroup2Study), false);

  // 3. Even if index were 0, if any word question is already answered -> hidden!
  const firstWord = steps[5];
  assert.equal(firstWord.kind, 'word');
  const withOneWordAnswered: ActiveClientState = {
    ...(enterActiveSession(noReviewApp, noReviewApp.session!) as ActiveClientState),
    session: {
      ...noReviewApp.session!,
      answers: [
        { slot: firstWord.slot, answerId: crypto.randomUUID(), correct: true, answeredAt: 1000 },
      ],
    },
  };
  assert.equal(canShowSkipWords(withOneWordAnswered), false);

  // 4. Pattern card & sentence question -> hidden!
  const allWordAnswers = steps
    .filter((step): step is WordQuestion => step.kind === 'word')
    .map((q, i) => ({
      slot: q.slot,
      answerId: crypto.randomUUID(),
      correct: true,
      answeredAt: 2000 + i,
    }));
  const atPattern = enterActiveSession(noReviewApp, {
    ...noReviewApp.session!,
    answers: allWordAnswers,
  }) as ActiveClientState;
  assert.equal(atPattern.queue[atPattern.index].kind, 'pattern');
  assert.equal(canShowSkipWords(atPattern), false);

  const atSentence = clientReducer(atPattern, { type: 'next', key: stepKey(atPattern) }) as ActiveClientState;
  assert.equal(atSentence.queue[atSentence.index].kind, 'sentence');
  assert.equal(canShowSkipWords(atSentence), false);

  // 5. Session with reviews: hidden during review, visible on 1st study card once review is answered!
  const withReviewApp = makeStateWithReviewsAndLesson(1);
  const atReview = enterActiveSession(withReviewApp, withReviewApp.session!) as ActiveClientState;
  assert.equal(atReview.queue[atReview.index].kind, 'review');
  assert.equal(canShowSkipWords(atReview), false);

  const reviewStep = withReviewApp.session!.plan.steps[0];
  assert.equal(reviewStep.kind, 'review');
  const afterReview = enterActiveSession(withReviewApp, {
    ...withReviewApp.session!,
    answers: [
      { slot: reviewStep.slot, answerId: crypto.randomUUID(), correct: true, answeredAt: 1500 },
    ],
  }) as ActiveClientState;
  assert.equal(afterReview.queue[afterReview.index].kind, 'study');
  assert.equal(canShowSkipWords(afterReview), true);

  // 6. Review-only session (no lesson) -> hidden!
  const reviewOnlyApp = makeStateWithReviewsAndLesson(1, null);
  const atReviewOnly = enterActiveSession(reviewOnlyApp, reviewOnlyApp.session!) as ActiveClientState;
  assert.equal(canShowSkipWords(atReviewOnly), false);

  // 7. Retry round 1 -> hidden!
  const sentenceStep = steps.find((step) => step.kind === 'sentence');
  assert.ok(sentenceStep && sentenceStep.kind === 'sentence');
  const atRound1 = enterActiveSession(noReviewApp, {
    ...noReviewApp.session!,
    answers: [
      ...allWordAnswers,
      { slot: sentenceStep.slot, answerId: crypto.randomUUID(), correct: false, answeredAt: 3000 },
    ],
  }) as ActiveClientState;
  assert.equal(atRound1.round, 1);
  assert.equal(canShowSkipWords(atRound1), false);
});

test('하루 여러 강 화면 버튼 조건: 오늘 학습을 마치고 다음 강이 있을 때만 다음 강 시작을 허용한다', () => {
  const base = makeStateWithSession();
  const completedSession: SessionPayload = {
    ...base.session!,
    status: 'completed',
    completedAt: 2000,
    durationSeconds: 30,
    lessonCompletedAt: 2000,
  };
  const nextLesson2 = { number: 2, title: '2강', wordCount: 6, sentenceCount: 1 };

  // Home with no session yet -> false (uses 시작하기, not 다음 강 시작).
  assert.equal(canStartNextLesson({ ...base, session: null, nextLesson: nextLesson2 }), false);

  // Home with active session -> false (uses 이어하기).
  assert.equal(canStartNextLesson({ ...base, nextLesson: nextLesson2 }), false);

  // Home with completed session AND nextLesson present -> true.
  const completedWithNext: AppStatePayload = {
    ...base,
    session: completedSession,
    nextLesson: nextLesson2,
    completedLessonCount: 1,
    totalLessonCount: 2,
    todayCompletedLessonCount: 1,
  };
  assert.equal(canStartNextLesson(completedWithNext), true);

  // Home with completed session AND no next lesson -> false (shows completed notice only).
  assert.equal(canStartNextLesson({ ...completedWithNext, nextLesson: null }), false);

  // Home with completed session AND next lesson skipped due to >80 reviews -> false.
  assert.equal(
    canStartNextLesson({
      ...completedWithNext,
      nextLesson: null,
      nextLessonSkippedByReviews: true,
    }),
    false,
  );

  // Complete view with completed session AND nextLesson present -> true.
  assert.equal(canStartNextLesson(completedWithNext, completedSession), true);

  // Complete view after midnight (yesterday's session completed, today has no session yet, nextLesson present) -> true.
  assert.equal(
    canStartNextLesson(
      { ...completedWithNext, today: '2026-12-02', session: null },
      completedSession,
    ),
    true,
  );

  // Complete view with no next lesson -> false.
  assert.equal(canStartNextLesson({ ...completedWithNext, nextLesson: null }, completedSession), false);

  // Complete view if another active session already exists in appState -> false.
  assert.equal(
    canStartNextLesson({ ...base, nextLesson: nextLesson2 }, completedSession),
    false,
  );
});

test('하루 여러 강: 홈과 완료 화면에서 다음 강 시작(성공·409 충돌·오류·401 로그인 만료)을 처리한다', async () => {
  const base = makeStateWithSession();
  const completedLesson1: SessionPayload = {
    ...base.session!,
    sessionId: 'sess-lesson-1',
    status: 'completed',
    completedAt: 2000,
    durationSeconds: 30,
    lessonCompletedAt: 2000,
  };
  const activeLesson2: SessionPayload = {
    ...base.session!,
    sessionId: 'sess-lesson-2',
    status: 'active',
    answers: [],
  };
  const completedAppState: AppStatePayload = {
    ...base,
    completedLessonCount: 1,
    totalLessonCount: 2,
    todayCompletedLessonCount: 1,
    nextLesson: { number: 2, title: '2강', wordCount: 6, sentenceCount: 1 },
    session: completedLesson1,
  };
  const startedLesson2AppState: AppStatePayload = {
    ...completedAppState,
    session: activeLesson2,
  };

  function makeCompleteView(): CompleteClientState {
    const home = clientReducer(
      clientReducer(initialClientState, { type: 'load_start', requestId: 1 }),
      { type: 'load_ok', requestId: 1, appState: completedAppState },
    );
    const complete = clientReducer(home, { type: 'open_complete' });
    assert.equal(complete.view, 'complete');
    return complete;
  }

  // 1. From Home (completed Lesson 1) -> clicking 다음 강 시작 enters Lesson 2 active view.
  {
    let state: ClientState = clientReducer(
      clientReducer(initialClientState, { type: 'load_start', requestId: 1 }),
      { type: 'load_ok', requestId: 1, appState: completedAppState },
    );
    const current = (): ClientState => state;
    const api = makeMockApi({
      async startSession() {
        return { kind: 'ok', state: startedLesson2AppState };
      },
    });
    await runStartSession(api, (action) => {
      state = clientReducer(state, action);
    }, 2);
    const after = current();
    assert.equal(after.view, 'active');
    if (after.view !== 'active') throw new Error('expected active view');
    assert.equal(after.session.sessionId, 'sess-lesson-2');
  }

  // 2. From Complete screen -> clicking 다음 강 시작 enters Lesson 2 active view.
  {
    let state: ClientState = makeCompleteView();
    const current = (): ClientState => state;
    const api = makeMockApi({
      async startSession() {
        return { kind: 'ok', state: startedLesson2AppState };
      },
    });
    await runStartSession(api, (action) => {
      state = clientReducer(state, action);
    }, 10);
    const after = current();
    assert.equal(after.view, 'active');
    if (after.view !== 'active') throw new Error('expected active view');
    assert.equal(after.session.sessionId, 'sess-lesson-2');
  }

  // 3. From Complete screen -> 409 conflict with another device's active Lesson 2 enters that active session with notice.
  {
    let state: ClientState = makeCompleteView();
    const current = (): ClientState => state;
    const api = makeMockApi({
      async startSession() {
        return { kind: 'conflict', message: CONFLICT_NOTICE, state: startedLesson2AppState };
      },
    });
    await runStartSession(api, (action) => {
      state = clientReducer(state, action);
    }, 11);
    const after = current();
    assert.equal(after.view, 'active');
    if (after.view !== 'active') throw new Error('expected active view');
    assert.equal(after.session.sessionId, 'sess-lesson-2');
    assert.equal(after.notice, CONFLICT_NOTICE);
  }

  // 4. From Complete screen -> 409 conflict after delete moves to Home with notice.
  {
    let state: ClientState = makeCompleteView();
    const current = (): ClientState => state;
    const api = makeMockApi({
      async startSession() {
        return {
          kind: 'conflict',
          message: CONFLICT_NOTICE,
          state: { ...completedAppState, session: null, completedLessonCount: 0, todayCompletedLessonCount: 0 },
        };
      },
    });
    await runStartSession(api, (action) => {
      state = clientReducer(state, action);
    }, 12);
    const after = current();
    assert.equal(after.view, 'home');
    if (after.view !== 'home') throw new Error('expected home view');
    assert.equal(after.appState.session, null);
    assert.equal(after.notice, CONFLICT_NOTICE);
  }

  // 5. From Complete screen -> network error keeps Complete view with error message and re-enables button.
  {
    let state: ClientState = makeCompleteView();
    const current = (): ClientState => state;
    const api = makeMockApi({
      async startSession() {
        return { kind: 'error', message: '학습을 시작하지 못했어요.' };
      },
    });
    await runStartSession(api, (action) => {
      state = clientReducer(state, action);
    }, 13);
    const after = current();
    assert.equal(after.view, 'complete');
    if (after.view !== 'complete') throw new Error('expected complete view');
    assert.equal(after.starting, false);
    assert.equal(after.error, '학습을 시작하지 못했어요.');
    assert.equal(after.authError, false);
  }

  // 6. From Complete screen -> 401 unauthorized keeps Complete view with authError: true.
  {
    let state: ClientState = makeCompleteView();
    const current = (): ClientState => state;
    const api = makeMockApi({
      async startSession() {
        return { kind: 'unauthorized' };
      },
    });
    await runStartSession(api, (action) => {
      state = clientReducer(state, action);
    }, 14);
    const after = current();
    assert.equal(after.view, 'complete');
    if (after.view !== 'complete') throw new Error('expected complete view');
    assert.equal(after.starting, false);
    assert.equal(after.authError, true);
  }
});

test('Phase 1a 클라이언트 기록 내려받기: v1·v2(settings null/값 포함) 응답을 검증하고 v2 응답이 파일 저장까지 이어진다', async () => {
  const withData = makeStateWithSession();
  let state: ClientState = clientReducer(
    clientReducer(initialClientState, { type: 'load_start', requestId: 1 }),
    { type: 'load_ok', requestId: 1, appState: withData },
  );
  state = clientReducer(state, { type: 'open_settings' });
  const dispatch = (action: ClientAction) => {
    state = clientReducer(state, action);
  };
  const current = (): SettingsClientState => {
    if (state.view !== 'settings') throw new Error('expected settings view');
    return state;
  };

  // 1. Valid v2 payload with populated settings and v2 arrays saves file cleanly.
  const v2Populated: ExportRecordsV2Payload = {
    format: 'english-basics-export',
    version: 2,
    exportedAt: '2026-12-03T00:00:00.000Z',
    sessions: [],
    answers: [],
    words: [],
    lessons: [],
    settings: { dailyMinutes: 120, currentStage: 2, updatedAt: 1700000 },
    units: [{ unitType: 'grammar', unitId: 'G01', stage: 2, completedAt: 1700100 }],
    items: [
      {
        itemId: 'G01-Q01',
        skill: 'grammar',
        tag: 'noun-position',
        attempts: 2,
        correctCount: 1,
        reviewStage: 1,
        mastered: false,
        nextReviewDay: '2026-12-10',
        lastAnsweredAt: 1700200,
      },
    ],
    mockExams: [
      {
        attemptId: 'att-1',
        examId: 'M00-half',
        mode: 'timed',
        status: 'submitted',
        startedAt: 1700300,
        deadlineAt: 1703900,
        submittedAt: 1703500,
        lcCorrect: 42,
        rcCorrect: 40,
        estLcScore: 210,
        estRcScore: 200,
        estTotalScore: 410,
      },
    ],
    mockExamAnswers: [
      {
        attemptId: 'att-1',
        questionId: 'M00-Q001',
        choiceIndex: 2,
        flagged: true,
        correct: true,
        updatedAt: 1703400,
      },
    ],
  };

  const savedFiles: ExportRecordsPayload[] = [];
  const okPopulated = await runExportRecords(
    current(),
    createFetchApiClient(
      async () =>
        new Response(JSON.stringify(v2Populated), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      50,
    ),
    dispatch,
    (data) => {
      savedFiles.push(data);
    },
  );
  assert.equal(okPopulated, true);
  assert.equal(current().exportStatus, 'idle');
  assert.equal(savedFiles.length, 1);
  assert.deepEqual(savedFiles[0], v2Populated);

  // 2. Valid v2 payload with settings: null also saves file cleanly.
  const v2Empty: ExportRecordsV2Payload = {
    format: 'english-basics-export',
    version: 2,
    exportedAt: '2026-12-03T00:00:00.000Z',
    sessions: [],
    answers: [],
    words: [],
    lessons: [],
    settings: null,
    units: [],
    items: [],
    mockExams: [],
    mockExamAnswers: [],
  };
  const okEmpty = await runExportRecords(
    current(),
    createFetchApiClient(
      async () =>
        new Response(JSON.stringify(v2Empty), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      50,
    ),
    dispatch,
    (data) => {
      savedFiles.push(data);
    },
  );
  assert.equal(okEmpty, true);
  assert.deepEqual(savedFiles[1], v2Empty);

  // 3. Invalid v2 payloads (missing/wrong v2 fields, invalid settings, unsupported version) are rejected and do NOT save.
  const invalidPayloads: unknown[] = [
    { ...v2Empty, version: 3 },
    { ...v2Empty, settings: undefined },
    { ...v2Empty, settings: [] },
    { ...v2Empty, settings: { dailyMinutes: '60', currentStage: 1, updatedAt: 1 } },
    { ...v2Empty, settings: { dailyMinutes: 60, currentStage: 1 } },
    { ...v2Empty, units: 'not-array' },
    { ...v2Empty, items: null },
    { ...v2Empty, mockExams: {} },
    { ...v2Empty, mockExamAnswers: undefined },
  ];
  for (const invalid of invalidPayloads) {
    assert.equal(isValidExportRecordsPayload(invalid), false);
    const savedBefore: number = savedFiles.length;
    const ok = await runExportRecords(
      current(),
      createFetchApiClient(
        async () =>
          new Response(JSON.stringify(invalid), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        50,
      ),
      dispatch,
      (data) => {
        savedFiles.push(data);
      },
    );
    assert.equal(ok, false);
    assert.equal(savedFiles.length, savedBefore);
    assert.equal(current().exportStatus, 'error');
  }
});

test('Phase 1a 2차 리뷰 3: v2 기록 검증이 units·items·mockExams·mockExamAnswers의 잘못된 원소와 settings 비정수 필드를 거부한다', async () => {
  const baseV2: ExportRecordsV2Payload = {
    format: 'english-basics-export',
    version: 2,
    exportedAt: '2026-12-04T00:00:00.000Z',
    sessions: [],
    answers: [],
    words: [],
    lessons: [],
    settings: { dailyMinutes: 60, currentStage: 1, updatedAt: 1700000 },
    units: [{ unitType: 'grammar', unitId: 'G01', stage: 2, completedAt: 1700100 }],
    items: [
      {
        itemId: 'G01-Q01',
        skill: 'grammar',
        tag: 'tense',
        attempts: 3,
        correctCount: 3,
        reviewStage: 2,
        mastered: true,
        nextReviewDay: null,
        lastAnsweredAt: 1700200,
      },
    ],
    mockExams: [
      {
        attemptId: 'att-active',
        examId: 'M01',
        mode: 'practice',
        status: 'active',
        startedAt: 1700300,
        deadlineAt: 1707500,
        submittedAt: null,
        lcCorrect: null,
        rcCorrect: null,
        estLcScore: null,
        estRcScore: null,
        estTotalScore: null,
      },
    ],
    mockExamAnswers: [
      {
        attemptId: 'att-active',
        questionId: 'M01-Q001',
        choiceIndex: null,
        flagged: false,
        correct: null,
        updatedAt: 1700400,
      },
    ],
  };

  // Valid v2 payload with nullable fields (mastered item, active mockExam, unanswered mockExamAnswer) is accepted.
  assert.equal(isValidExportRecordsPayload(baseV2), true);

  const validUnit = baseV2.units[0];
  const validItem = baseV2.items[0];
  const validExam = baseV2.mockExams[0];
  const validAnswer = baseV2.mockExamAnswers[0];

  const invalidCases: { label: string; payload: unknown }[] = [
    // settings invalid fields
    { label: 'settings float dailyMinutes', payload: { ...baseV2, settings: { dailyMinutes: 60.5, currentStage: 1, updatedAt: 1 } } },
    { label: 'settings negative currentStage', payload: { ...baseV2, settings: { dailyMinutes: 60, currentStage: -1, updatedAt: 1 } } },
    { label: 'settings string updatedAt', payload: { ...baseV2, settings: { dailyMinutes: 60, currentStage: 1, updatedAt: 'bad' } } },
    // units invalid elements
    { label: 'units null element', payload: { ...baseV2, units: [null] } },
    { label: 'units missing unitId', payload: { ...baseV2, units: [{ ...validUnit, unitId: 123 }] } },
    { label: 'units float stage', payload: { ...baseV2, units: [{ ...validUnit, stage: 2.5 }] } },
    { label: 'units negative completedAt', payload: { ...baseV2, units: [{ ...validUnit, completedAt: -10 }] } },
    // items invalid elements
    { label: 'items null element', payload: { ...baseV2, items: [null] } },
    { label: 'items numeric mastered', payload: { ...baseV2, items: [{ ...validItem, mastered: 1 }] } },
    { label: 'items invalid nextReviewDay', payload: { ...baseV2, items: [{ ...validItem, nextReviewDay: 20261204 }] } },
    { label: 'items negative attempts', payload: { ...baseV2, items: [{ ...validItem, attempts: -1 }] } },
    { label: 'items string lastAnsweredAt', payload: { ...baseV2, items: [{ ...validItem, lastAnsweredAt: '100' }] } },
    // mockExams invalid elements
    { label: 'mockExams null element', payload: { ...baseV2, mockExams: [null] } },
    { label: 'mockExams invalid mode', payload: { ...baseV2, mockExams: [{ ...validExam, mode: 'untimed' }] } },
    { label: 'mockExams invalid status', payload: { ...baseV2, mockExams: [{ ...validExam, status: 'completed' }] } },
    { label: 'mockExams float startedAt', payload: { ...baseV2, mockExams: [{ ...validExam, startedAt: 1.2 }] } },
    { label: 'mockExams string estTotalScore', payload: { ...baseV2, mockExams: [{ ...validExam, estTotalScore: '500' }] } },
    // mockExamAnswers invalid elements
    { label: 'mockExamAnswers null element', payload: { ...baseV2, mockExamAnswers: [null] } },
    { label: 'mockExamAnswers numeric flagged', payload: { ...baseV2, mockExamAnswers: [{ ...validAnswer, flagged: 0 }] } },
    { label: 'mockExamAnswers numeric correct', payload: { ...baseV2, mockExamAnswers: [{ ...validAnswer, correct: 1 }] } },
    { label: 'mockExamAnswers negative choiceIndex', payload: { ...baseV2, mockExamAnswers: [{ ...validAnswer, choiceIndex: -1 }] } },
    { label: 'mockExamAnswers missing updatedAt', payload: { ...baseV2, mockExamAnswers: [{ ...validAnswer, updatedAt: undefined }] } },
  ];

  for (const { label, payload } of invalidCases) {
    assert.equal(isValidExportRecordsPayload(payload), false, `Expected rejection for ${label}`);
  }

  // Also verify createFetchApiClient rejects a payload with invalid array element (e.g. units: [null]).
  const client = createFetchApiClient(
    async () =>
      new Response(JSON.stringify({ ...baseV2, units: [null] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    50,
  );
  const res = await client.exportRecords();
  assert.equal(res.kind, 'error');
});

test('Phase 2b: 단어 팩 완료 후 다음 팩 시작 허용, 단어 건너뛰기(문장 없이 바로 완료), 화면 문구 금지어 없음을 확인한다', async () => {
  const packWords: Word[] = Array.from({ length: 5 }, (_, i) => ({
    id: `V001-W0${i + 1}`,
    english: `packword${i + 1}`,
    partOfSpeech: '명사',
    meaning: `팩 뜻 ${i + 1}`,
    collocation: `good packword${i + 1}`,
    example: {
      en: `We checked packword${i + 1} carefully.`,
      ko: `우리는 팩 뜻 ${i + 1} 항목을 주의 깊게 확인했다.`,
    },
  }));
  const pack: VocabPack = {
    packId: 'V001',
    stage: 2,
    topic: '기초 업무 어휘',
    words: packWords,
  };
  const plan = buildSessionPlan({
    reviews: [],
    lesson: null,
    vocabPack: pack,
    pools: { dueWords: [], learnedWords: [], allWords: [...words, ...packWords] },
    random: () => 0.4,
  });

  const activeSession: SessionPayload = {
    sessionId: 'sess-vocab-1',
    day: '2026-12-01',
    status: 'active',
    startedAt: 1000,
    lastActivityAt: 1000,
    completedAt: null,
    durationSeconds: null,
    lessonCompletedAt: null,
    plan,
    answers: [],
  };
  const appState: AppStatePayload = {
    today: '2026-12-01',
    dueReviewCount: 0,
    totalDueReviewCount: 0,
    nextLesson: null,
    nextVocabPack: { packId: 'V001', stage: 2, topic: '기초 업무 어휘', wordCount: 5 },
    nextLessonSkippedByReviews: false,
    masteredWordCount: 300,
    completedLessonCount: 20,
    totalLessonCount: 20,
    completedVocabPackCount: 0,
    totalVocabPackCount: 2,
    todayCompletedLessonCount: 0,
    nextReview: null,
    session: activeSession,
    logoutUrl: null,
  };

  let state: ClientState = enterActiveSession(appState, activeSession);
  assert.equal(state.view, 'active');
  assert.equal(canShowSkipWords(state), true);

  // 단어 팩에서 "단어 건너뛰기"를 실행하면 5문항을 모두 정답 전송한 뒤 바로 완료 화면으로 넘어간다.
  let savedAnswers: SessionPayload['answers'] = [];
  const wordQuestions = plan.steps.filter((s): s is WordQuestion => s.kind === 'word');
  const api = makeMockApi({
    async submitAnswer(payload: AnswerRequestPayload) {
      const q = wordQuestions.find((item) => item.slot === payload.slot)!;
      const graded = validateAndGradeAnswer(q, payload.response);
      assert.equal(graded.valid, true);
      assert.equal(graded.correct, true);
      savedAnswers = [
        ...savedAnswers,
        { slot: payload.slot, answerId: payload.answerId, correct: true, answeredAt: 2000 + savedAnswers.length * 100 },
      ];
      const completed = savedAnswers.length === wordQuestions.length;
      const updatedSession: SessionPayload = {
        ...activeSession,
        status: completed ? 'completed' : 'active',
        completedAt: completed ? 2500 : null,
        durationSeconds: completed ? 1 : null,
        lessonCompletedAt: completed ? 2500 : null,
        answers: savedAnswers,
      };
      const completedState: AppStatePayload | null = completed
        ? {
            ...appState,
            nextVocabPack: { packId: 'V002', stage: 2, topic: '다음 팩', wordCount: 20 },
            completedVocabPackCount: 1,
            todayCompletedLessonCount: 1,
            session: updatedSession,
          }
        : null;
      return {
        kind: 'ok',
        data: {
          correct: true,
          session: updatedSession,
          nextReview: { day: '2026-12-02', count: 5 },
          completedState,
        },
      };
    },
  });

  let seq = 0;
  const dispatch = (action: ClientAction) => {
    state = clientReducer(state, action);
  };
  const current = (): ClientState => state;
  await runSkipWords(
    state,
    api,
    dispatch,
    () => `30000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
  );
  const doneState = current();
  assert.equal(doneState.view, 'complete');
  assert.equal(canStartNextLesson(doneState.appState, doneState.session), true);

  // 다음 팩이 없으면 다음 시작 버튼이 숨겨진다.
  assert.equal(
    canStartNextLesson({ ...doneState.appState, nextVocabPack: null }, doneState.session),
    false,
  );

  // UI 소스(src/App.tsx)에 금지 표현이 없는지 검증한다.
  const appSource = await readFile(fileURLToPath(new URL('../src/App.tsx', import.meta.url)), 'utf8');
  assert.doesNotMatch(appSource, /toeic|토익/i);
  assert.match(appSource, /formatVocabPackLabel/);
  assert.match(appSource, /word-collocation/);
  assert.match(appSource, /word-example-en/);
  assert.match(appSource, /word-example-ko/);
});

test('Phase 2b 리뷰 7: 품사 표시는 단어 팩 학습 세션에만 적용되고 기존 1~20강 세션에는 표시되지 않는다', async () => {
  const lessonPlan = buildSessionPlan({
    reviews: [],
    lesson: sampleLesson,
    pools: { dueWords: [], learnedWords: [], allWords: sampleLesson.words },
    random: () => 0.4,
  });
  const reviewOnlyPlan = buildSessionPlan({
    reviews: [
      {
        progress: {
          wordId: sampleLesson.words[0].id,
          stage: 0,
          mastered: false,
          nextReviewDay: '2026-12-01',
          reviewCount: 0,
        },
        word: sampleLesson.words[0],
      },
    ],
    lesson: null,
    vocabPack: null,
    pools: { dueWords: [sampleLesson.words[0]], learnedWords: [], allWords: sampleLesson.words },
    random: () => 0.4,
  });
  const vocabPackPlan = buildSessionPlan({
    reviews: [],
    lesson: null,
    vocabPack: {
      packId: 'V001',
      stage: 2,
      topic: '기초 업무 어휘',
      words: [
        {
          id: 'V001-W01',
          english: 'agenda',
          partOfSpeech: '명사',
          meaning: '안건',
          collocation: 'meeting agenda',
          example: { en: 'Please check the meeting agenda.', ko: '회의 안건을 확인해 주세요.' },
        },
      ],
    },
    pools: { dueWords: [], learnedWords: [], allWords: sampleLesson.words },
    random: () => 0.4,
  });

  // 기존 1~20강과 복습 전용 세션은 품사 배지를 표시하지 않고, 단어 팩 세션에서만 표시한다.
  assert.equal(shouldShowStudyPartOfSpeech(lessonPlan), false);
  assert.equal(shouldShowStudyPartOfSpeech(reviewOnlyPlan), false);
  assert.equal(shouldShowStudyPartOfSpeech(vocabPackPlan), true);

  // App.tsx의 study 카드 품사 표시가 shouldShowStudyPartOfSpeech로 제어되는지 확인한다.
  const appSource = await readFile(fileURLToPath(new URL('../src/App.tsx', import.meta.url)), 'utf8');
  assert.match(appSource, /const showPartOfSpeech = shouldShowStudyPartOfSpeech\(state\.session\.plan\);/);
  assert.match(appSource, /\{showPartOfSpeech && step\.word\.partOfSpeech && \(/);
});

test('Phase 3a: 3개 학습 트랙 노출/숨김, 문법·독해 클라이언트 상태·correctIndex·정적 청크 로더 검증 및 금지어 부재 확인', async () => {
  const basePostCore: AppStatePayload = {
    today: '2026-12-08',
    dueReviewCount: 0,
    totalDueReviewCount: 0,
    nextLesson: null,
    nextVocabPack: { packId: 'V001', stage: 2, topic: '어휘 1', wordCount: 20 },
    nextGrammarUnit: null,
    nextReadingSet: null,
    nextLessonSkippedByReviews: false,
    masteredWordCount: 300,
    completedLessonCount: 20,
    totalLessonCount: 20,
    completedVocabPackCount: 0,
    totalVocabPackCount: 1,
    completedGrammarUnitCount: 0,
    totalGrammarUnitCount: 0,
    dueGrammarReviewCount: 0,
    completedReadingSetCount: 0,
    totalReadingSetCount: 0,
    dueReadingReviewCount: 0,
    todayCompletedLessonCount: 0,
    nextReview: null,
    session: null,
    logoutUrl: null,
  };

  // 문법·독해 콘텐츠가 없으면 기존 단일 흐름(3개 트랙 숨김)으로 동작한다.
  assert.equal(shouldShowPostCoreTracks(basePostCore), false);
  // 20강 미완료면 문법·독해가 있어도 트랙을 숨긴다.
  assert.equal(
    shouldShowPostCoreTracks({
      ...basePostCore,
      completedLessonCount: 19,
      nextLesson: { number: 20, title: '20강', wordCount: 15, sentenceCount: 8 },
      totalGrammarUnitCount: 2,
    }),
    false,
  );
  // 20강 완료 + 문법 또는 독해 콘텐츠가 있으면 3개 트랙을 보여 준다.
  assert.equal(shouldShowPostCoreTracks({ ...basePostCore, totalGrammarUnitCount: 2 }), true);
  assert.equal(shouldShowPostCoreTracks({ ...basePostCore, totalReadingSetCount: 2 }), true);

  // startSession(mode) 요청 본문 검증 ('grammar' / 'reading'은 mode 전송, 'vocab'/생략은 '{}')
  const seenBodies: string[] = [];
  const fetchClient = createFetchApiClient((async (_url: string, init?: RequestInit) => {
    seenBodies.push(String(init?.body ?? ''));
    return new Response(JSON.stringify(basePostCore), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch);
  await fetchClient.startSession();
  await fetchClient.startSession('vocab');
  await fetchClient.startSession('grammar');
  await fetchClient.startSession('reading');
  assert.deepEqual(seenBodies, ['{}', '{}', '{"mode":"grammar"}', '{"mode":"reading"}']);

  // 문법 세션: 개념 카드 → 문항 선택 → 저장 시 correctIndex 반영 → 완료 후 다음 문법 단원 시작 허용
  const g01: GrammarUnitIndex = {
    unitId: 'G01',
    stage: 2,
    title: '명사 자리',
    grammarTag: 'noun-position',
    chunk: 'grammar/stage2.json',
    cardIds: ['G01-C01'],
    questions: [{ id: 'G01-Q01', answerIndex: 1, optionCount: 4, grammarTag: 'noun-position' }],
  };
  const gPlan = buildGrammarSessionPlan({ dueReviews: [], unit: g01 });
  const gSession: SessionPayload = {
    sessionId: 'sess-g-1',
    day: '2026-12-08',
    status: 'active',
    startedAt: 1000,
    lastActivityAt: 1000,
    completedAt: null,
    durationSeconds: null,
    lessonCompletedAt: null,
    plan: gPlan,
    answers: [],
  };
  const gAppState: AppStatePayload = {
    ...basePostCore,
    totalGrammarUnitCount: 2,
    nextGrammarUnit: {
      unitId: 'G01',
      stage: 2,
      title: '명사 자리',
      grammarTag: 'noun-position',
      cardCount: 1,
      questionCount: 1,
    },
    session: gSession,
  };

  let state: ClientState = enterActiveSession(gAppState, gSession);
  assert.equal(state.view, 'active');
  assert.equal(state.queue[state.index].kind, 'grammar-card');
  // 개념 카드에서 다음으로 이동
  state = clientReducer(state, { type: 'next', key: stepKey(state) });
  assert.equal(state.view, 'active');
  assert.equal(state.queue[state.index].kind, 'grammar-question');
  assert.equal(canConfirmAnswer(state), false);

  state = clientReducer(state, { type: 'choose', key: stepKey(state), index: 0 });
  assert.equal(state.view, 'active');
  assert.equal(canConfirmAnswer(state), true);

  let startModeSeen: SessionMode | undefined;
  const mockApi = makeMockApi({
    async startSession(mode?: SessionMode) {
      startModeSeen = mode;
      return { kind: 'ok', state: gAppState };
    },
    async submitAnswer(payload: AnswerRequestPayload) {
      const doneSession: SessionPayload = {
        ...gSession,
        status: 'completed',
        completedAt: 2000,
        durationSeconds: 1,
        lessonCompletedAt: 2000,
        answers: [{ slot: payload.slot, answerId: payload.answerId, correct: false, answeredAt: 2000 }],
      };
      return {
        kind: 'ok',
        data: {
          correct: false,
          correctIndex: 1,
          session: doneSession,
          nextReview: null,
          completedState: {
            ...gAppState,
            completedGrammarUnitCount: 1,
            nextGrammarUnit: {
              unitId: 'G02',
              stage: 2,
              title: '동사 시제',
              grammarTag: 'verb-tense',
              cardCount: 1,
              questionCount: 4,
            },
            session: doneSession,
          },
        },
      };
    },
  });

  const dispatch = (action: ClientAction) => {
    state = clientReducer(state, action);
  };
  await runSubmitAnswer(state, mockApi, dispatch, () => '40000000-0000-4000-8000-000000000001');
  assert.equal(state.view, 'active');
  assert.equal(state.feedback, false);
  assert.equal(state.correctIndex, 1);

  state = clientReducer(state, { type: 'next', key: stepKey(state) });
  assert.equal(state.view, 'complete');
  assert.equal(nextStartModeForCompletedSession(state.appState, state.session), 'grammar');
  await runStartSession(mockApi, dispatch, 99, () => false, 'grammar');
  assert.equal(startModeSeen, 'grammar');

  // 청크 로더: 안전한 경로만 허용하고 문법·독해 청크를 캐시한다.
  assert.equal(isValidChunkPath('grammar/stage2.json'), true);
  assert.equal(isValidChunkPath('reading/part7-stage4.json'), true);
  assert.equal(isValidChunkPath('../secret.json'), false);
  assert.equal(isValidChunkPath('grammar/stage9.json'), false);

  const rSet: ReadingSetIndex = {
    setId: 'R7-001',
    part: 7,
    stage: 3,
    passageType: 'double',
    chunk: 'reading/part7-stage3.json',
    questions: [{ id: 'R7-001-Q01', questionType: 'detail', answerIndex: 0, optionCount: 4 }],
  };
  const rPlan = buildReadingSessionPlan({ dueReviews: [], set: rSet });
  assert.deepEqual(extractSessionChunkPaths(rPlan), ['reading/part7-stage3.json']);

  let fetchCalls = 0;
  const store = createChunkStore(async (path) => {
    fetchCalls++;
    if (path === 'grammar/stage2.json') {
      const payload: GrammarChunkPayload = {
        stage: 2,
        units: [
          {
            unitId: 'G01',
            stage: 2,
            title: '명사 자리',
            grammarTag: 'noun-position',
            lessonCards: [
              { id: 'G01-C01', heading: '개념', body: '설명', exampleEn: 'A plan.', exampleKo: '계획.' },
            ],
            questions: [
              {
                id: 'G01-Q01',
                stem: 'The _____ is ready.',
                options: ['a', 'b', 'c', 'd'],
                translation: '해석',
                explanation: '해설',
                grammarTag: 'noun-position',
              },
            ],
          },
        ],
      };
      return payload;
    }
    const payload: ReadingChunkPayload = {
      part: 7,
      stage: 3,
      sets: [
        {
          setId: 'R7-001',
          part: 7,
          stage: 3,
          passageType: 'double',
          passages: [
            { label: '이메일', title: 'P1', body: 'Body 1' },
            { label: '안내', title: 'P2', body: 'Body 2' },
          ],
          questions: [
            {
              id: 'R7-001-Q01',
              questionType: 'detail',
              stem: 'Q1?',
              options: ['1', '2', '3', '4'],
              explanation: '해설',
              evidenceQuotes: ['Passage 1: Body 1'],
            },
          ],
        },
      ],
    };
    return payload;
  });

  await store.loadAll(['grammar/stage2.json', 'reading/part7-stage3.json']);
  await store.load('grammar/stage2.json'); // 캐시 재사용
  assert.equal(fetchCalls, 2);
  assert.equal(store.data.grammarCards.get('G01-C01')?.card.heading, '개념');
  assert.equal(store.data.readingQuestions.get('R7-001-Q01')?.set.passages.length, 2);

  // 모든 신규 화면/공유 파일에 금지 표현(/toeic|토익/i)이 없음을 확인
  for (const rel of ['../src/App.tsx', '../src/client.ts', '../src/contentChunks.ts', '../shared/review.ts']) {
    const src = await readFile(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    assert.doesNotMatch(src, /toeic|토익/i, `${rel}에 금지어 발견`);
  }
});
