import { deriveSessionProgress, expectedChoiceAnswer, isQuestion } from '../shared/learning.ts';
import { CORE_LESSON_COUNT } from '../shared/review.ts';
import type {
  AnswerResponsePayload,
  AnswerValue,
  AppStatePayload,
  ExportRecordsPayload,
  SessionMode,
  SessionPayload,
  SessionPlan,
  Step,
  WordQuestion,
} from '../shared/types.ts';
import type { ApiClient } from './api.ts';

export const CONFLICT_NOTICE =
  '다른 기기에서 진행한 내용이 있거나 학습이 만료되어 최신 상태로 바꿨어요.';
export const DELETED_SESSION_NOTICE = '학습 기록이 삭제되어 최신 상태로 바꿨어요.';
export const DELETED_ALL_NOTICE = '모든 학습 기록을 삭제했어요.';

export type PendingAttempt = {
  slot: string;
  answerId: string;
  response: AnswerValue;
};

type ClientMeta = {
  entryId: number;
  pendingLoadId: number | null;
  pendingStartId: number | null;
};

export type ActiveClientState = ClientMeta & {
  view: 'active';
  appState: AppStatePayload;
  session: SessionPayload;
  queue: Step[];
  index: number;
  round: 0 | 1 | 2;
  choiceIndex: number | null;
  selected: number[];
  feedback: boolean | null;
  correctIndex: number | null;
  saveStatus: 'idle' | 'saving' | 'error';
  saveErrorMessage: string | null;
  pendingAttempt: PendingAttempt | null;
  skipStatus: 'idle' | 'saving' | 'error';
  skipErrorMessage: string | null;
  skipPendingAttempt: PendingAttempt | null;
  skipProgress: { done: number; total: number } | null;
  deletedSyncError: string | null;
  notice: string | null;
  authError: { unsaved: boolean } | null;
};

export type HomeClientState = ClientMeta & {
  view: 'home';
  appState: AppStatePayload;
  starting: boolean;
  error: string | null;
  notice: string | null;
  authError: boolean;
};

export type SettingsClientState = ClientMeta & {
  view: 'settings';
  appState: AppStatePayload;
  exportStatus: 'idle' | 'loading' | 'error';
  exportError: string | null;
  deleteStatus: 'idle' | 'deleting' | 'error';
  deleteError: string | null;
  notice: string | null;
  authError: boolean;
};

export type CompleteClientState = ClientMeta & {
  view: 'complete';
  appState: AppStatePayload;
  session: SessionPayload;
  starting: boolean;
  error: string | null;
  notice: string | null;
  authError: boolean;
};

export type ClientState =
  | (ClientMeta & { view: 'loading' })
  | (ClientMeta & { view: 'load_error'; message: string })
  | (ClientMeta & { view: 'auth_required'; unsaved: boolean })
  | HomeClientState
  | SettingsClientState
  | ActiveClientState
  | CompleteClientState;

export type ClientAction =
  | { type: 'load_start'; requestId: number }
  | { type: 'load_ok'; requestId: number; appState: AppStatePayload }
  | { type: 'load_error'; requestId: number; message: string }
  | { type: 'load_unauthorized'; requestId: number }
  | { type: 'home_refresh_start'; requestId: number; homeEntryId: number }
  | { type: 'home_refresh_ok'; requestId: number; homeEntryId: number; appState: AppStatePayload }
  | { type: 'home_refresh_end'; requestId: number; homeEntryId: number }
  | { type: 'start_pending'; requestId: number }
  | { type: 'start_ok'; requestId: number; appState: AppStatePayload }
  | { type: 'start_conflict'; requestId: number; appState: AppStatePayload; message: string }
  | { type: 'start_error'; requestId: number; message: string }
  | { type: 'start_unauthorized'; requestId: number }
  | { type: 'open_settings' }
  | { type: 'close_settings' }
  | { type: 'export_start' }
  | { type: 'export_ok' }
  | { type: 'export_error'; message: string }
  | { type: 'export_unauthorized' }
  | { type: 'delete_start' }
  | { type: 'delete_ok'; appState: AppStatePayload }
  | { type: 'delete_error'; message: string }
  | { type: 'delete_account_changed'; appState: AppStatePayload; message: string }
  | { type: 'delete_unauthorized' }
  | { type: 'open_complete' }
  | { type: 'return_home'; requestId?: number; appState?: AppStatePayload; notice?: string | null }
  | { type: 'dismiss_notice' }
  | ({ key: string } & (
      | { type: 'choose'; index: number }
      | { type: 'tile'; id: number }
      | { type: 'save_start'; entryId: number; attempt: PendingAttempt }
      | { type: 'save_ok'; entryId: number; answerId: string; data: AnswerResponsePayload }
      | { type: 'save_error'; entryId: number; answerId: string; message?: string }
      | {
          type: 'save_conflict';
          entryId: number;
          answerId: string;
          appState: AppStatePayload;
          message: string;
        }
      | { type: 'save_not_found_ok'; entryId: number; answerId: string; appState: AppStatePayload }
      | { type: 'save_not_found_error'; entryId: number; answerId: string; message: string }
      | { type: 'save_not_found_unauthorized'; entryId: number; answerId: string }
      | { type: 'save_unauthorized'; entryId: number; answerId: string }
      | { type: 'skip_words_start'; entryId: number; done: number; total: number }
      | { type: 'skip_words_attempt'; entryId: number; attempt: PendingAttempt }
      | {
          type: 'skip_words_progress';
          entryId: number;
          answerId: string;
          data: AnswerResponsePayload;
          done: number;
          total: number;
        }
      | {
          type: 'skip_words_error';
          entryId: number;
          attempt: PendingAttempt | null;
          message?: string;
        }
      | {
          type: 'skip_words_conflict';
          entryId: number;
          answerId: string;
          appState: AppStatePayload;
          message: string;
        }
      | {
          type: 'skip_words_not_found_ok';
          entryId: number;
          answerId: string;
          appState: AppStatePayload;
        }
      | { type: 'skip_words_not_found_error'; entryId: number; answerId: string; message: string }
      | { type: 'skip_words_not_found_unauthorized'; entryId: number; answerId: string }
      | { type: 'skip_words_unauthorized'; entryId: number; answerId: string }
      | { type: 'skip_words_complete'; entryId: number }
      | { type: 'next' }
    ));

export const initialClientState: ClientState = {
  view: 'loading',
  entryId: 0,
  pendingLoadId: null,
  pendingStartId: null,
};

export function shouldShowStudyPartOfSpeech(plan: SessionPlan): boolean {
  return (plan.vocabPack ?? null) !== null;
}

export function stepKey(state: Pick<ActiveClientState, 'session' | 'round' | 'index'>): string {
  return `${state.session.sessionId}-${state.round}-${state.index}`;
}

export function shouldShowPostCoreTracks(appState: AppStatePayload): boolean {
  if (appState.completedLessonCount < CORE_LESSON_COUNT || appState.nextLesson !== null) {
    return false;
  }
  const hasGrammar =
    (appState.totalGrammarUnitCount ?? 0) > 0 || (appState.dueGrammarReviewCount ?? 0) > 0;
  const hasReading =
    (appState.totalReadingSetCount ?? 0) > 0 || (appState.dueReadingReviewCount ?? 0) > 0;
  return hasGrammar || hasReading;
}

export function nextStartModeForCompletedSession(
  appState: AppStatePayload,
  completedSession?: SessionPayload | null,
): SessionMode | null {
  const session = completedSession ?? appState.session;
  if (!session || session.status !== 'completed') return null;
  if (appState.session?.status === 'active') return null;
  if (session.plan.sessionType === 'grammar' || session.plan.grammarUnit != null) {
    return appState.nextGrammarUnit != null || (appState.dueGrammarReviewCount ?? 0) > 0
      ? 'grammar'
      : null;
  }
  if (session.plan.sessionType === 'reading' || session.plan.readingSet != null) {
    return appState.nextReadingSet != null || (appState.dueReadingReviewCount ?? 0) > 0
      ? 'reading'
      : null;
  }
  return appState.nextLesson !== null || (appState.nextVocabPack ?? null) !== null ? 'vocab' : null;
}

export function canStartNextLesson(
  appState: AppStatePayload,
  completedSession?: SessionPayload | null,
): boolean {
  return nextStartModeForCompletedSession(appState, completedSession) !== null;
}

export function enterActiveSession(
  appState: AppStatePayload,
  session: SessionPayload,
  notice: string | null = null,
  entryId: number = 1,
): ActiveClientState | CompleteClientState {
  const derived = deriveSessionProgress(session.plan, session.answers);
  if (derived.completed || session.status === 'completed') {
    return {
      view: 'complete',
      entryId,
      pendingLoadId: null,
      pendingStartId: null,
      appState,
      session,
      starting: false,
      error: null,
      notice,
      authError: false,
    };
  }
  return {
    view: 'active',
    entryId,
    pendingLoadId: null,
    pendingStartId: null,
    appState,
    session,
    queue: derived.queue,
    index: derived.resumeIndex,
    round: derived.round,
    choiceIndex: null,
    selected: [],
    feedback: null,
    correctIndex: null,
    saveStatus: 'idle',
    saveErrorMessage: null,
    pendingAttempt: null,
    skipStatus: 'idle',
    skipErrorMessage: null,
    skipPendingAttempt: null,
    skipProgress: null,
    deletedSyncError: null,
    notice,
    authError: null,
  };
}

export function getUnansweredWordQuestions(session: SessionPayload): WordQuestion[] {
  const answeredSlots = new Set(session.answers.map((answer) => answer.slot));
  return session.plan.steps.filter(
    (step): step is WordQuestion => step.kind === 'word' && !answeredSlots.has(step.slot),
  );
}

export function correctWordOptionIndex(question: WordQuestion): number {
  return question.options.indexOf(expectedChoiceAnswer(question));
}

export function canShowSkipWords(state: ActiveClientState): boolean {
  if (state.round !== 0) return false;
  const step = state.queue[state.index];
  if (!step || step.kind !== 'study') return false;
  const firstStudyIndex = state.queue.findIndex((item) => item.kind === 'study');
  if (firstStudyIndex === -1 || state.index !== firstStudyIndex) return false;
  const wordQuestions = state.session.plan.steps.filter(
    (item): item is WordQuestion => item.kind === 'word',
  );
  if (wordQuestions.length === 0) return false;
  const answeredSlots = new Set(state.session.answers.map((answer) => answer.slot));
  if (wordQuestions.some((question) => answeredSlots.has(question.slot))) return false;
  if (
    state.session.plan.steps.some(
      (item) => item.kind === 'review' && !answeredSlots.has(item.slot),
    )
  ) {
    return false;
  }
  return true;
}

export function canRunSkipWords(state: ActiveClientState): boolean {
  if (state.skipStatus === 'saving' || state.deletedSyncError !== null) {
    return false;
  }
  if (state.skipStatus === 'error') {
    const answeredSlots = new Set(state.session.answers.map((answer) => answer.slot));
    const hasUnansweredReview = state.session.plan.steps.some(
      (item) => item.kind === 'review' && !answeredSlots.has(item.slot),
    );
    return (
      state.round === 0 &&
      !hasUnansweredReview &&
      getUnansweredWordQuestions(state.session).length > 0
    );
  }
  return canShowSkipWords(state);
}

export function canConfirmAnswer(state: ActiveClientState): boolean {
  if (
    state.feedback !== null ||
    state.saveStatus === 'saving' ||
    state.skipStatus !== 'idle' ||
    state.deletedSyncError !== null
  ) {
    return false;
  }
  if (state.pendingAttempt !== null) return true;
  const step = state.queue[state.index];
  if (!step || !isQuestion(step)) return false;
  if (
    step.kind === 'review' ||
    step.kind === 'word' ||
    step.kind === 'grammar-question' ||
    step.kind === 'reading-question'
  ) {
    return state.choiceIndex !== null;
  }
  return state.selected.length === step.tiles.length;
}

export function hasUnsavedAnswer(state: ActiveClientState): boolean {
  if (state.skipStatus !== 'idle' || state.skipPendingAttempt !== null) return true;
  if (state.feedback !== null) return false;
  const step = state.queue[state.index];
  if (!step || !isQuestion(step)) return false;
  return state.pendingAttempt !== null || state.choiceIndex !== null || state.selected.length > 0;
}

export function buildPendingAttempt(
  state: ActiveClientState,
  generateId: () => string = () => crypto.randomUUID(),
): PendingAttempt | null {
  const step = state.queue[state.index];
  if (!step || !isQuestion(step)) return null;
  if (state.pendingAttempt && state.pendingAttempt.slot === step.slot) {
    return state.pendingAttempt;
  }
  if (
    step.kind === 'review' ||
    step.kind === 'word' ||
    step.kind === 'grammar-question' ||
    step.kind === 'reading-question'
  ) {
    if (state.choiceIndex === null) return null;
    return { slot: step.slot, answerId: generateId(), response: state.choiceIndex };
  }
  if (state.selected.length !== step.tiles.length) return null;
  return { slot: step.slot, answerId: generateId(), response: [...state.selected] };
}

function applyConflictState(
  appState: AppStatePayload,
  message: string,
  nextEntryId: number,
): ClientState {
  const notice = message || CONFLICT_NOTICE;
  if (appState.session?.status === 'active') {
    return enterActiveSession(appState, appState.session, notice, nextEntryId);
  }
  if (appState.session?.status === 'completed') {
    return {
      view: 'complete',
      entryId: nextEntryId,
      pendingLoadId: null,
      pendingStartId: null,
      appState,
      session: appState.session,
      starting: false,
      error: null,
      notice,
      authError: false,
    };
  }
  return {
    view: 'home',
    entryId: nextEntryId,
    pendingLoadId: null,
    pendingStartId: null,
    appState,
    starting: false,
    error: null,
    notice,
    authError: false,
  };
}

function matchesPendingSave(
  state: ActiveClientState,
  action: { key: string; entryId: number; answerId: string },
): boolean {
  return (
    state.entryId === action.entryId &&
    stepKey(state) === action.key &&
    state.saveStatus === 'saving' &&
    state.pendingAttempt !== null &&
    state.pendingAttempt.answerId === action.answerId
  );
}

function matchesEntryAndAnswer(
  state: ActiveClientState,
  action: { key: string; entryId: number; answerId: string },
): boolean {
  return (
    state.entryId === action.entryId &&
    stepKey(state) === action.key &&
    state.pendingAttempt !== null &&
    state.pendingAttempt.answerId === action.answerId
  );
}

function matchesPendingSkip(
  state: ActiveClientState,
  action: { key: string; entryId: number; answerId?: string },
): boolean {
  if (
    state.entryId !== action.entryId ||
    stepKey(state) !== action.key ||
    state.skipStatus !== 'saving'
  ) {
    return false;
  }
  if (action.answerId !== undefined) {
    return (
      state.skipPendingAttempt !== null &&
      state.skipPendingAttempt.answerId === action.answerId
    );
  }
  return true;
}

function matchesSkipEntryAndAnswer(
  state: ActiveClientState,
  action: { key: string; entryId: number; answerId: string },
): boolean {
  return (
    state.entryId === action.entryId &&
    stepKey(state) === action.key &&
    state.skipPendingAttempt !== null &&
    state.skipPendingAttempt.answerId === action.answerId
  );
}

export function clientReducer(state: ClientState, action: ClientAction): ClientState {
  switch (action.type) {
    case 'load_start': {
      if (state.view === 'active' || state.view === 'complete' || state.view === 'settings') {
        return state;
      }
      if (state.view === 'home' && state.starting) return state;
      if (state.view === 'home') {
        return {
          ...state,
          pendingLoadId: action.requestId,
        };
      }
      return {
        view: 'loading',
        entryId: state.entryId,
        pendingLoadId: action.requestId,
        pendingStartId: null,
      };
    }
    case 'load_ok': {
      if (state.pendingLoadId !== action.requestId) return state;
      if (state.view === 'active' || state.view === 'complete' || state.view === 'settings') {
        return state;
      }
      if (state.view === 'home' && state.starting) return state;
      return {
        view: 'home',
        entryId: state.entryId,
        pendingLoadId: null,
        pendingStartId: null,
        appState: action.appState,
        starting: false,
        error: null,
        notice: null,
        authError: false,
      };
    }
    case 'load_error': {
      if (state.pendingLoadId !== action.requestId) return state;
      if (state.view === 'active' || state.view === 'complete' || state.view === 'settings') {
        return state;
      }
      if (state.view === 'home') {
        if (state.starting) return state;
        return {
          ...state,
          pendingLoadId: null,
          error: action.message,
        };
      }
      return {
        view: 'load_error',
        entryId: state.entryId,
        pendingLoadId: null,
        pendingStartId: null,
        message: action.message,
      };
    }
    case 'load_unauthorized': {
      if (state.pendingLoadId !== action.requestId) return state;
      if (state.view === 'active' || state.view === 'complete' || state.view === 'settings') {
        return state;
      }
      return {
        view: 'auth_required',
        entryId: state.entryId,
        pendingLoadId: null,
        pendingStartId: null,
        unsaved: false,
      };
    }
    case 'home_refresh_start': {
      if (state.view !== 'home' || state.starting || state.entryId !== action.homeEntryId) {
        return state;
      }
      return {
        ...state,
        pendingLoadId: action.requestId,
      };
    }
    case 'home_refresh_ok': {
      if (
        state.view !== 'home' ||
        state.starting ||
        state.entryId !== action.homeEntryId ||
        state.pendingLoadId !== action.requestId
      ) {
        return state;
      }
      return {
        ...state,
        pendingLoadId: null,
        appState: action.appState,
      };
    }
    case 'home_refresh_end': {
      if (
        state.view !== 'home' ||
        state.entryId !== action.homeEntryId ||
        state.pendingLoadId !== action.requestId
      ) {
        return state;
      }
      return {
        ...state,
        pendingLoadId: null,
      };
    }
    case 'start_pending':
      if ((state.view !== 'home' && state.view !== 'complete') || state.starting) return state;
      return {
        ...state,
        pendingLoadId: null,
        pendingStartId: action.requestId,
        starting: true,
        error: null,
        notice: null,
        authError: false,
      };
    case 'start_ok': {
      if (
        (state.view !== 'home' && state.view !== 'complete') ||
        state.pendingStartId !== action.requestId
      ) {
        return state;
      }
      const nextEntryId = state.entryId + 1;
      if (action.appState.session?.status === 'active') {
        return enterActiveSession(action.appState, action.appState.session, null, nextEntryId);
      }
      if (action.appState.session?.status === 'completed') {
        return {
          view: 'complete',
          entryId: nextEntryId,
          pendingLoadId: null,
          pendingStartId: null,
          appState: action.appState,
          session: action.appState.session,
          starting: false,
          error: null,
          notice: null,
          authError: false,
        };
      }
      return {
        view: 'home',
        entryId: nextEntryId,
        pendingLoadId: null,
        pendingStartId: null,
        appState: action.appState,
        starting: false,
        error: null,
        notice: null,
        authError: false,
      };
    }
    case 'start_conflict': {
      if (
        (state.view !== 'home' && state.view !== 'complete') ||
        state.pendingStartId !== action.requestId
      ) {
        return state;
      }
      return applyConflictState(action.appState, action.message, state.entryId + 1);
    }
    case 'start_error':
      if (
        (state.view !== 'home' && state.view !== 'complete') ||
        state.pendingStartId !== action.requestId
      ) {
        return state;
      }
      return { ...state, pendingStartId: null, starting: false, error: action.message };
    case 'start_unauthorized':
      if (
        (state.view !== 'home' && state.view !== 'complete') ||
        state.pendingStartId !== action.requestId
      ) {
        return state;
      }
      return { ...state, pendingStartId: null, starting: false, authError: true };
    case 'open_settings': {
      // Only accessible from Home; never open during active study.
      if (state.view !== 'home' || state.starting) return state;
      return {
        view: 'settings',
        entryId: state.entryId + 1,
        pendingLoadId: null,
        pendingStartId: null,
        appState: state.appState,
        exportStatus: 'idle',
        exportError: null,
        deleteStatus: 'idle',
        deleteError: null,
        notice: null,
        authError: false,
      };
    }
    case 'close_settings': {
      if (state.view !== 'settings' || state.deleteStatus === 'deleting') return state;
      return {
        view: 'home',
        entryId: state.entryId + 1,
        pendingLoadId: null,
        pendingStartId: null,
        appState: state.appState,
        starting: false,
        error: null,
        notice: state.notice,
        authError: false,
      };
    }
    case 'export_start':
      if (state.view !== 'settings' || state.exportStatus === 'loading') return state;
      return { ...state, exportStatus: 'loading', exportError: null, authError: false };
    case 'export_ok':
      if (state.view !== 'settings') return state;
      return { ...state, exportStatus: 'idle', exportError: null };
    case 'export_error':
      if (state.view !== 'settings') return state;
      return { ...state, exportStatus: 'error', exportError: action.message };
    case 'export_unauthorized':
      if (state.view !== 'settings') return state;
      return { ...state, exportStatus: 'idle', authError: true };
    case 'delete_start':
      if (state.view !== 'settings' || state.deleteStatus === 'deleting') return state;
      return {
        ...state,
        pendingLoadId: null,
        deleteStatus: 'deleting',
        deleteError: null,
        notice: null,
        authError: false,
      };
    case 'delete_ok':
      if (state.view !== 'settings') return state;
      return {
        ...state,
        entryId: state.entryId + 1,
        pendingLoadId: null,
        appState: action.appState,
        deleteStatus: 'idle',
        deleteError: null,
        notice: DELETED_ALL_NOTICE,
        authError: false,
      };
    case 'delete_account_changed':
      if (state.view !== 'settings') return state;
      return {
        ...state,
        entryId: state.entryId + 1,
        pendingLoadId: null,
        appState: action.appState,
        deleteStatus: 'error',
        deleteError: action.message,
      };
    case 'delete_error':
      if (state.view !== 'settings') return state;
      return {
        ...state,
        deleteStatus: 'error',
        deleteError: action.message,
      };
    case 'delete_unauthorized':
      if (state.view !== 'settings') return state;
      return { ...state, deleteStatus: 'idle', authError: true };
    case 'open_complete':
      if (
        state.view !== 'home' ||
        state.starting ||
        state.appState.session?.status !== 'completed'
      ) {
        return state;
      }
      return {
        view: 'complete',
        entryId: state.entryId + 1,
        pendingLoadId: null,
        pendingStartId: null,
        appState: state.appState,
        session: state.appState.session,
        starting: false,
        error: null,
        notice: null,
        authError: false,
      };
    case 'return_home': {
      const nextAppState =
        action.appState ??
        (state.view === 'home' ||
        state.view === 'active' ||
        state.view === 'complete' ||
        state.view === 'settings'
          ? state.appState
          : null);
      if (!nextAppState) return state;
      return {
        view: 'home',
        entryId: state.entryId + 1,
        pendingLoadId: action.requestId ?? null,
        pendingStartId: null,
        appState: nextAppState,
        starting: false,
        error: null,
        notice: action.notice ?? null,
        authError: false,
      };
    }
    case 'dismiss_notice':
      if (
        state.view === 'active' ||
        state.view === 'home' ||
        state.view === 'complete' ||
        state.view === 'settings'
      ) {
        return { ...state, notice: null };
      }
      return state;
  }

  if (state.view !== 'active' || stepKey(state) !== action.key) return state;
  const step = state.queue[state.index];

  switch (action.type) {
    case 'choose': {
      const optionCount =
        step.kind === 'review' || step.kind === 'word'
          ? step.options.length
          : step.kind === 'grammar-question' || step.kind === 'reading-question'
            ? step.optionCount
            : 0;
      if (
        state.feedback !== null ||
        state.saveStatus !== 'idle' ||
        state.pendingAttempt !== null ||
        state.deletedSyncError !== null ||
        optionCount === 0 ||
        action.index < 0 ||
        action.index >= optionCount
      ) {
        return state;
      }
      return { ...state, choiceIndex: action.index, authError: null };
    }
    case 'tile': {
      if (
        state.feedback !== null ||
        state.saveStatus !== 'idle' ||
        state.pendingAttempt !== null ||
        state.deletedSyncError !== null ||
        step.kind !== 'sentence' ||
        !step.tiles.some(({ id }) => id === action.id)
      ) {
        return state;
      }
      return {
        ...state,
        selected: state.selected.includes(action.id)
          ? state.selected.filter((id) => id !== action.id)
          : [...state.selected, action.id],
        authError: null,
      };
    }
    case 'save_start': {
      if (
        state.entryId !== action.entryId ||
        state.feedback !== null ||
        state.saveStatus === 'saving'
      ) {
        return state;
      }
      return {
        ...state,
        saveStatus: 'saving',
        saveErrorMessage: null,
        deletedSyncError: null,
        pendingAttempt: action.attempt,
        notice: null,
        authError: null,
      };
    }
    case 'save_ok': {
      if (!matchesPendingSave(state, action)) return state;
      const updatedAppState: AppStatePayload = action.data.completedState
        ? action.data.completedState
        : {
            ...state.appState,
            session: action.data.session,
            nextReview: action.data.nextReview ?? state.appState.nextReview,
          };
      return {
        ...state,
        appState: updatedAppState,
        session: action.data.session,
        feedback: action.data.correct,
        correctIndex: action.data.correctIndex ?? null,
        saveStatus: 'idle',
        saveErrorMessage: null,
        deletedSyncError: null,
        pendingAttempt: null,
        authError: null,
      };
    }
    case 'save_error':
      if (!matchesPendingSave(state, action)) return state;
      return {
        ...state,
        saveStatus: 'error',
        saveErrorMessage: action.message ?? null,
      };
    case 'save_conflict':
      if (!matchesPendingSave(state, action)) return state;
      return applyConflictState(action.appState, action.message, state.entryId + 1);
    case 'save_not_found_ok': {
      if (!matchesEntryAndAnswer(state, action)) return state;
      return {
        view: 'home',
        entryId: state.entryId + 1,
        pendingLoadId: null,
        pendingStartId: null,
        appState: action.appState,
        starting: false,
        error: null,
        notice: DELETED_SESSION_NOTICE,
        authError: false,
      };
    }
    case 'save_not_found_error': {
      if (!matchesEntryAndAnswer(state, action)) return state;
      return {
        ...state,
        saveStatus: 'idle',
        deletedSyncError: action.message,
      };
    }
    case 'save_not_found_unauthorized': {
      if (!matchesEntryAndAnswer(state, action)) return state;
      return {
        ...state,
        saveStatus: 'idle',
        authError: { unsaved: hasUnsavedAnswer(state) },
      };
    }
    case 'save_unauthorized':
      if (!matchesPendingSave(state, action)) return state;
      return {
        ...state,
        saveStatus: 'error',
        saveErrorMessage: null,
        authError: { unsaved: hasUnsavedAnswer(state) },
      };
    case 'skip_words_start': {
      if (
        state.entryId !== action.entryId ||
        state.skipStatus === 'saving' ||
        state.deletedSyncError !== null
      ) {
        return state;
      }
      return {
        ...state,
        skipStatus: 'saving',
        skipErrorMessage: null,
        skipProgress: { done: action.done, total: action.total },
        deletedSyncError: null,
        notice: null,
        authError: null,
      };
    }
    case 'skip_words_attempt': {
      if (!matchesPendingSkip(state, action)) return state;
      return {
        ...state,
        skipPendingAttempt: action.attempt,
      };
    }
    case 'skip_words_progress': {
      if (!matchesPendingSkip(state, action)) return state;
      const updatedAppState: AppStatePayload = action.data.completedState
        ? action.data.completedState
        : {
            ...state.appState,
            session: action.data.session,
            nextReview: action.data.nextReview ?? state.appState.nextReview,
          };
      return {
        ...state,
        appState: updatedAppState,
        session: action.data.session,
        skipPendingAttempt: null,
        skipProgress: { done: action.done, total: action.total },
      };
    }
    case 'skip_words_error': {
      if (
        !matchesPendingSkip(state, {
          key: action.key,
          entryId: action.entryId,
          answerId: action.attempt?.answerId,
        })
      ) {
        return state;
      }
      return {
        ...state,
        skipStatus: 'error',
        skipErrorMessage: action.message ?? null,
        skipPendingAttempt: action.attempt,
      };
    }
    case 'skip_words_conflict': {
      if (!matchesPendingSkip(state, action)) return state;
      return applyConflictState(action.appState, action.message, state.entryId + 1);
    }
    case 'skip_words_not_found_ok': {
      if (!matchesSkipEntryAndAnswer(state, action)) return state;
      return {
        view: 'home',
        entryId: state.entryId + 1,
        pendingLoadId: null,
        pendingStartId: null,
        appState: action.appState,
        starting: false,
        error: null,
        notice: DELETED_SESSION_NOTICE,
        authError: false,
      };
    }
    case 'skip_words_not_found_error': {
      if (!matchesSkipEntryAndAnswer(state, action)) return state;
      return {
        ...state,
        skipStatus: 'idle',
        deletedSyncError: action.message,
      };
    }
    case 'skip_words_not_found_unauthorized': {
      if (!matchesSkipEntryAndAnswer(state, action)) return state;
      return {
        ...state,
        skipStatus: 'idle',
        authError: { unsaved: hasUnsavedAnswer(state) },
      };
    }
    case 'skip_words_unauthorized': {
      if (!matchesPendingSkip(state, action)) return state;
      return {
        ...state,
        skipStatus: 'error',
        skipErrorMessage: null,
        authError: { unsaved: hasUnsavedAnswer(state) },
      };
    }
    case 'skip_words_complete': {
      if (!matchesPendingSkip(state, action)) return state;
      const derived = deriveSessionProgress(state.session.plan, state.session.answers);
      if (derived.completed || state.session.status === 'completed') {
        return {
          view: 'complete',
          entryId: state.entryId + 1,
          pendingLoadId: null,
          pendingStartId: null,
          appState: state.appState,
          session: state.session,
          starting: false,
          error: null,
          notice: null,
          authError: false,
        };
      }
      return {
        ...state,
        queue: derived.queue,
        index: derived.resumeIndex,
        round: derived.round,
        choiceIndex: null,
        selected: [],
        feedback: null,
        correctIndex: null,
        saveStatus: 'idle',
        saveErrorMessage: null,
        pendingAttempt: null,
        skipStatus: 'idle',
        skipErrorMessage: null,
        skipPendingAttempt: null,
        skipProgress: null,
        deletedSyncError: null,
        authError: null,
      };
    }
    case 'next': {
      if (
        state.skipStatus !== 'idle' ||
        state.skipPendingAttempt !== null ||
        state.deletedSyncError !== null
      ) {
        return state;
      }
      if (isQuestion(step) && state.feedback === null) return state;
      if (!isQuestion(step)) {
        if (state.index + 1 < state.queue.length) {
          return {
            ...state,
            index: state.index + 1,
            choiceIndex: null,
            selected: [],
            feedback: null,
            correctIndex: null,
            saveStatus: 'idle',
            saveErrorMessage: null,
            pendingAttempt: null,
            skipStatus: 'idle',
            skipErrorMessage: null,
            skipPendingAttempt: null,
            skipProgress: null,
            deletedSyncError: null,
            authError: null,
          };
        }
      }
      const derived = deriveSessionProgress(state.session.plan, state.session.answers);
      if (derived.completed || state.session.status === 'completed') {
        return {
          view: 'complete',
          entryId: state.entryId + 1,
          pendingLoadId: null,
          pendingStartId: null,
          appState: state.appState,
          session: state.session,
          starting: false,
          error: null,
          notice: null,
          authError: false,
        };
      }
      return {
        ...state,
        queue: derived.queue,
        index: derived.resumeIndex,
        round: derived.round,
        choiceIndex: null,
        selected: [],
        feedback: null,
        correctIndex: null,
        saveStatus: 'idle',
        saveErrorMessage: null,
        pendingAttempt: null,
        skipStatus: 'idle',
        skipErrorMessage: null,
        skipPendingAttempt: null,
        skipProgress: null,
        deletedSyncError: null,
        authError: null,
      };
    }
  }
}

export async function runLoadState(
  api: ApiClient,
  dispatch: (action: ClientAction) => void,
  requestId: number,
  isCancelled: () => boolean = () => false,
): Promise<void> {
  dispatch({ type: 'load_start', requestId });
  const result = await api.getState();
  if (isCancelled()) return;
  if (result.kind === 'ok') {
    dispatch({ type: 'load_ok', requestId, appState: result.state });
  } else if (result.kind === 'unauthorized') {
    dispatch({ type: 'load_unauthorized', requestId });
  } else {
    dispatch({ type: 'load_error', requestId, message: result.message });
  }
}

export async function runStartSession(
  api: ApiClient,
  dispatch: (action: ClientAction) => void,
  requestId: number,
  isCancelled: () => boolean = () => false,
  mode?: SessionMode,
): Promise<void> {
  dispatch({ type: 'start_pending', requestId });
  const result = await api.startSession(mode);
  if (isCancelled()) return;
  if (result.kind === 'ok') {
    dispatch({ type: 'start_ok', requestId, appState: result.state });
  } else if (result.kind === 'conflict') {
    dispatch({
      type: 'start_conflict',
      requestId,
      appState: result.state,
      message: result.message,
    });
  } else if (result.kind === 'unauthorized') {
    dispatch({ type: 'start_unauthorized', requestId });
  } else {
    dispatch({ type: 'start_error', requestId, message: result.message });
  }
}

export type SubmitAnswerHooks = {
  getCurrentState: () => ClientState;
  nextRequestId: () => number;
  isCancelled?: () => boolean;
};

export async function runReturnHome(
  api: ApiClient,
  dispatch: (action: ClientAction) => void,
  requestId: number,
  isCancelled: () => boolean = () => false,
): Promise<void> {
  dispatch({ type: 'return_home', requestId });
  const result = await api.getState();
  if (isCancelled()) return;
  if (result.kind === 'ok') {
    dispatch({ type: 'load_ok', requestId, appState: result.state });
  } else if (result.kind === 'unauthorized') {
    dispatch({ type: 'load_unauthorized', requestId });
  } else {
    dispatch({ type: 'load_error', requestId, message: result.message });
  }
}

export async function runSyncAfterDeletedSession(
  state: ActiveClientState,
  api: ApiClient,
  dispatch: (action: ClientAction) => void,
  isCancelled: () => boolean = () => false,
): Promise<void> {
  const pending = state.pendingAttempt ?? state.skipPendingAttempt;
  if (!pending) return;
  const isSkip = state.pendingAttempt === null && state.skipPendingAttempt !== null;
  const key = stepKey(state);
  const entryId = state.entryId;
  const answerId = pending.answerId;
  const fresh = await api.getState();
  if (isCancelled()) return;
  if (fresh.kind === 'ok') {
    dispatch({
      type: isSkip ? 'skip_words_not_found_ok' : 'save_not_found_ok',
      key,
      entryId,
      answerId,
      appState: fresh.state,
    });
  } else if (fresh.kind === 'unauthorized') {
    dispatch({
      type: isSkip ? 'skip_words_not_found_unauthorized' : 'save_not_found_unauthorized',
      key,
      entryId,
      answerId,
    });
  } else {
    dispatch({
      type: isSkip ? 'skip_words_not_found_error' : 'save_not_found_error',
      key,
      entryId,
      answerId,
      message: fresh.message,
    });
  }
}

async function refreshHomeAfterLeave(
  api: ApiClient,
  dispatch: (action: ClientAction) => void,
  entryId: number,
  hooks?: SubmitAnswerHooks,
): Promise<void> {
  if (!hooks) return;
  const current = hooks.getCurrentState();
  if (
    hooks.isCancelled?.() ||
    current.entryId === entryId ||
    current.view !== 'home' ||
    current.starting
  ) {
    return;
  }
  const homeEntryId = current.entryId;
  const refreshId = hooks.nextRequestId();
  dispatch({ type: 'home_refresh_start', requestId: refreshId, homeEntryId });
  const fresh = await api.getState();
  if (hooks.isCancelled?.()) return;
  if (fresh.kind === 'ok') {
    dispatch({ type: 'home_refresh_ok', requestId: refreshId, homeEntryId, appState: fresh.state });
  } else {
    dispatch({ type: 'home_refresh_end', requestId: refreshId, homeEntryId });
  }
}

export async function runSkipWords(
  state: ActiveClientState,
  api: ApiClient,
  dispatch: (action: ClientAction) => void,
  generateId: () => string = () => crypto.randomUUID(),
  hooks?: SubmitAnswerHooks,
): Promise<void> {
  if (!canRunSkipWords(state)) return;
  const totalWords = state.session.plan.steps.filter(
    (step): step is WordQuestion => step.kind === 'word',
  ).length;
  const remaining = getUnansweredWordQuestions(state.session);
  if (remaining.length === 0) return;

  const key = stepKey(state);
  const entryId = state.entryId;
  const sessionId = state.session.sessionId;
  let done = totalWords - remaining.length;
  let reusableAttempt = state.skipPendingAttempt;

  dispatch({
    type: 'skip_words_start',
    key,
    entryId,
    done,
    total: totalWords,
  });

  for (const question of remaining) {
    if (hooks?.isCancelled?.()) return;
    if (hooks) {
      const current = hooks.getCurrentState();
      if (
        current.view !== 'active' ||
        current.entryId !== entryId ||
        stepKey(current) !== key
      ) {
        await refreshHomeAfterLeave(api, dispatch, entryId, hooks);
        return;
      }
    }

    const correctIndex = correctWordOptionIndex(question);
    if (correctIndex < 0) {
      dispatch({
        type: 'skip_words_error',
        key,
        entryId,
        attempt: null,
        message: '정답 정보를 찾지 못했어요.',
      });
      return;
    }

    const attempt: PendingAttempt =
      reusableAttempt && reusableAttempt.slot === question.slot
        ? reusableAttempt
        : {
            slot: question.slot,
            answerId: generateId(),
            response: correctIndex,
          };
    reusableAttempt = null;

    dispatch({
      type: 'skip_words_attempt',
      key,
      entryId,
      attempt,
    });

    const result = await api.submitAnswer({
      sessionId,
      slot: attempt.slot,
      answerId: attempt.answerId,
      response: attempt.response,
    });

    if (hooks?.isCancelled?.()) return;

    if (hooks) {
      const current = hooks.getCurrentState();
      if (
        current.view !== 'active' ||
        current.entryId !== entryId ||
        stepKey(current) !== key
      ) {
        if (result.kind !== 'unauthorized') {
          await refreshHomeAfterLeave(api, dispatch, entryId, hooks);
        }
        return;
      }
    }

    switch (result.kind) {
      case 'ok':
        done += 1;
        dispatch({
          type: 'skip_words_progress',
          key,
          entryId,
          answerId: attempt.answerId,
          data: result.data,
          done,
          total: totalWords,
        });
        break;
      case 'conflict':
        dispatch({
          type: 'skip_words_conflict',
          key,
          entryId,
          answerId: attempt.answerId,
          appState: result.state,
          message: result.message,
        });
        return;
      case 'not_found': {
        const fresh = await api.getState();
        if (hooks?.isCancelled?.()) return;
        if (fresh.kind === 'ok') {
          dispatch({
            type: 'skip_words_not_found_ok',
            key,
            entryId,
            answerId: attempt.answerId,
            appState: fresh.state,
          });
        } else if (fresh.kind === 'unauthorized') {
          dispatch({
            type: 'skip_words_not_found_unauthorized',
            key,
            entryId,
            answerId: attempt.answerId,
          });
        } else {
          dispatch({
            type: 'skip_words_not_found_error',
            key,
            entryId,
            answerId: attempt.answerId,
            message: fresh.message,
          });
        }
        return;
      }
      case 'unauthorized':
        dispatch({
          type: 'skip_words_unauthorized',
          key,
          entryId,
          answerId: attempt.answerId,
        });
        return;
      case 'service_unavailable':
      case 'error':
        dispatch({
          type: 'skip_words_error',
          key,
          entryId,
          attempt,
          message: result.message,
        });
        return;
    }
  }

  if (hooks?.isCancelled?.()) return;
  dispatch({
    type: 'skip_words_complete',
    key,
    entryId,
  });
}

export async function runSubmitAnswer(
  state: ActiveClientState,
  api: ApiClient,
  dispatch: (action: ClientAction) => void,
  generateId: () => string = () => crypto.randomUUID(),
  hooks?: SubmitAnswerHooks,
): Promise<void> {
  if (!canConfirmAnswer(state)) return;
  const attempt = buildPendingAttempt(state, generateId);
  if (!attempt) return;
  const key = stepKey(state);
  const entryId = state.entryId;
  dispatch({ type: 'save_start', key, entryId, attempt });

  const result = await api.submitAnswer({
    sessionId: state.session.sessionId,
    slot: attempt.slot,
    answerId: attempt.answerId,
    response: attempt.response,
  });

  if (hooks?.isCancelled?.()) return;

  switch (result.kind) {
    case 'ok':
      dispatch({ type: 'save_ok', key, entryId, answerId: attempt.answerId, data: result.data });
      break;
    case 'conflict':
      dispatch({
        type: 'save_conflict',
        key,
        entryId,
        answerId: attempt.answerId,
        appState: result.state,
        message: result.message,
      });
      break;
    case 'not_found': {
      // Only reload latest state if still on the exact same entry + pending answerId!
      if (hooks) {
        const current = hooks.getCurrentState();
        if (
          current.view !== 'active' ||
          current.entryId !== entryId ||
          stepKey(current) !== key ||
          current.pendingAttempt?.answerId !== attempt.answerId
        ) {
          break;
        }
      }
      const fresh = await api.getState();
      if (hooks?.isCancelled?.()) return;
      if (fresh.kind === 'ok') {
        dispatch({
          type: 'save_not_found_ok',
          key,
          entryId,
          answerId: attempt.answerId,
          appState: fresh.state,
        });
      } else if (fresh.kind === 'unauthorized') {
        dispatch({ type: 'save_not_found_unauthorized', key, entryId, answerId: attempt.answerId });
      } else {
        dispatch({
          type: 'save_not_found_error',
          key,
          entryId,
          answerId: attempt.answerId,
          message: fresh.message,
        });
      }
      return;
    }
    case 'unauthorized':
      dispatch({ type: 'save_unauthorized', key, entryId, answerId: attempt.answerId });
      return;
    case 'service_unavailable':
      dispatch({
        type: 'save_error',
        key,
        entryId,
        answerId: attempt.answerId,
        message: result.message,
      });
      break;
    case 'error':
      dispatch({
        type: 'save_error',
        key,
        entryId,
        answerId: attempt.answerId,
        message: result.message,
      });
      break;
  }

  // If the user exited to Home while this save was in flight and is still on Home, silently refresh Home.
  await refreshHomeAfterLeave(api, dispatch, entryId, hooks);
}

/**
 * Tracks downloads across screen changes. Starting a delete invalidates every download that
 * is still in flight, so a file holding pre-delete records is never saved afterwards —
 * even if the user left Settings and came back (which resets exportStatus).
 */
export function createExportGuard() {
  let generation = 0;
  return {
    begin(): () => boolean {
      const mine = ++generation;
      return () => generation !== mine;
    },
    invalidate(): void {
      generation++;
    },
  };
}

export async function runExportRecords(
  state: SettingsClientState,
  api: ApiClient,
  dispatch: (action: ClientAction) => void,
  saveFile: (data: ExportRecordsPayload) => void,
  isCancelled: () => boolean = () => false,
): Promise<boolean> {
  if (state.exportStatus === 'loading') return false;
  dispatch({ type: 'export_start' });
  const result = await api.exportRecords();
  if (isCancelled()) return false;
  if (result.kind === 'ok') {
    try {
      saveFile(result.data);
      dispatch({ type: 'export_ok' });
      return true;
    } catch {
      dispatch({
        type: 'export_error',
        message: '기록 파일을 저장하지 못했어요. 다시 시도해 주세요.',
      });
      return false;
    }
  }
  if (result.kind === 'unauthorized') {
    dispatch({ type: 'export_unauthorized' });
    return false;
  }
  dispatch({ type: 'export_error', message: result.message });
  return false;
}

export async function runDeleteRecords(
  state: SettingsClientState,
  api: ApiClient,
  dispatch: (action: ClientAction) => void,
  isCancelled: () => boolean = () => false,
): Promise<boolean> {
  // Never delete while a download is in flight: the file would hold records that no longer exist.
  if (state.deleteStatus === 'deleting' || state.exportStatus === 'loading') return false;
  const accountKey = state.appState.accountKey ?? '';
  dispatch({ type: 'delete_start' });
  const result = await api.deleteRecords(accountKey);
  if (isCancelled()) return false;
  if (result.kind === 'ok') {
    dispatch({ type: 'delete_ok', appState: result.state });
    return true;
  }
  if (result.kind === 'account_changed') {
    // Nothing was deleted. Show the signed-in account's current records before any retry.
    const fresh = await api.getState();
    if (isCancelled()) return false;
    if (fresh.kind === 'ok') {
      dispatch({ type: 'delete_account_changed', appState: fresh.state, message: result.message });
    } else if (fresh.kind === 'unauthorized') {
      dispatch({ type: 'delete_unauthorized' });
    } else {
      dispatch({ type: 'delete_error', message: result.message });
    }
    return false;
  }
  if (result.kind === 'unauthorized') {
    dispatch({ type: 'delete_unauthorized' });
    return false;
  }
  dispatch({ type: 'delete_error', message: result.message });
  return false;
}
