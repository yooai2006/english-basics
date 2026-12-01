import { deriveSessionProgress, isQuestion } from '../shared/learning.ts';
import type {
  AnswerResponsePayload,
  AnswerValue,
  AppStatePayload,
  SessionPayload,
  Step,
} from '../shared/types.ts';
import type { ApiClient } from './api.ts';

export const CONFLICT_NOTICE =
  '다른 기기에서 진행한 내용이 있거나 학습이 만료되어 최신 상태로 바꿨어요.';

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
  saveStatus: 'idle' | 'saving' | 'error';
  pendingAttempt: PendingAttempt | null;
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

export type CompleteClientState = ClientMeta & {
  view: 'complete';
  appState: AppStatePayload;
  session: SessionPayload;
  notice: string | null;
};

export type ClientState =
  | (ClientMeta & { view: 'loading' })
  | (ClientMeta & { view: 'load_error'; message: string })
  | (ClientMeta & { view: 'auth_required'; unsaved: boolean })
  | HomeClientState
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
  | { type: 'start_error'; requestId: number; message: string }
  | { type: 'start_unauthorized'; requestId: number }
  | { type: 'open_complete' }
  | { type: 'return_home'; requestId?: number; appState?: AppStatePayload }
  | { type: 'dismiss_notice' }
  | ({ key: string } & (
      | { type: 'choose'; index: number }
      | { type: 'tile'; id: number }
      | { type: 'save_start'; entryId: number; attempt: PendingAttempt }
      | { type: 'save_ok'; entryId: number; answerId: string; data: AnswerResponsePayload }
      | { type: 'save_error'; entryId: number; answerId: string }
      | {
          type: 'save_conflict';
          entryId: number;
          answerId: string;
          appState: AppStatePayload;
          message: string;
        }
      | { type: 'save_unauthorized'; entryId: number; answerId: string }
      | { type: 'next' }
    ));

export const initialClientState: ClientState = {
  view: 'loading',
  entryId: 0,
  pendingLoadId: null,
  pendingStartId: null,
};

export function stepKey(state: Pick<ActiveClientState, 'session' | 'round' | 'index'>): string {
  return `${state.session.sessionId}-${state.round}-${state.index}`;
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
      notice,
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
    saveStatus: 'idle',
    pendingAttempt: null,
    notice,
    authError: null,
  };
}

export function canConfirmAnswer(state: ActiveClientState): boolean {
  if (state.feedback !== null || state.saveStatus === 'saving') return false;
  if (state.pendingAttempt !== null) return true;
  const step = state.queue[state.index];
  if (!step || !isQuestion(step)) return false;
  if (step.kind === 'review' || step.kind === 'word') return state.choiceIndex !== null;
  return state.selected.length === step.tiles.length;
}

export function hasUnsavedAnswer(state: ActiveClientState): boolean {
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
  if (step.kind === 'review' || step.kind === 'word') {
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
      notice,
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

export function clientReducer(state: ClientState, action: ClientAction): ClientState {
  switch (action.type) {
    case 'load_start': {
      // Never pull user out of an active/complete study screen on a background load.
      if (state.view === 'active' || state.view === 'complete') return state;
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
      if (state.view === 'active' || state.view === 'complete') return state;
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
      if (state.view === 'active' || state.view === 'complete') return state;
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
      if (state.view === 'active' || state.view === 'complete') return state;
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
      if (state.view !== 'home') return state;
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
      if (state.view !== 'home' || state.pendingStartId !== action.requestId) return state;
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
          notice: null,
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
    case 'start_error':
      if (state.view !== 'home' || state.pendingStartId !== action.requestId) return state;
      return { ...state, pendingStartId: null, starting: false, error: action.message };
    case 'start_unauthorized':
      if (state.view !== 'home' || state.pendingStartId !== action.requestId) return state;
      return { ...state, pendingStartId: null, starting: false, authError: true };
    case 'open_complete':
      if (state.view !== 'home' || state.appState.session?.status !== 'completed') return state;
      return {
        view: 'complete',
        entryId: state.entryId + 1,
        pendingLoadId: null,
        pendingStartId: null,
        appState: state.appState,
        session: state.appState.session,
        notice: null,
      };
    case 'return_home': {
      const nextAppState =
        action.appState ??
        (state.view === 'home' || state.view === 'active' || state.view === 'complete'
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
        notice: null,
        authError: false,
      };
    }
    case 'dismiss_notice':
      if (state.view === 'active' || state.view === 'home' || state.view === 'complete') {
        return { ...state, notice: null };
      }
      return state;
  }

  if (state.view !== 'active' || stepKey(state) !== action.key) return state;
  const step = state.queue[state.index];

  switch (action.type) {
    case 'choose': {
      if (
        state.feedback !== null ||
        state.saveStatus !== 'idle' ||
        state.pendingAttempt !== null ||
        (step.kind !== 'review' && step.kind !== 'word') ||
        action.index < 0 ||
        action.index >= step.options.length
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
      if (state.entryId !== action.entryId || state.feedback !== null || state.saveStatus === 'saving') {
        return state;
      }
      return {
        ...state,
        saveStatus: 'saving',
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
        saveStatus: 'idle',
        pendingAttempt: null,
        authError: null,
      };
    }
    case 'save_error':
      if (!matchesPendingSave(state, action)) return state;
      return {
        ...state,
        saveStatus: 'error',
      };
    case 'save_conflict':
      if (!matchesPendingSave(state, action)) return state;
      return applyConflictState(action.appState, action.message, state.entryId + 1);
    case 'save_unauthorized':
      if (!matchesPendingSave(state, action)) return state;
      return {
        ...state,
        saveStatus: 'error',
        authError: { unsaved: hasUnsavedAnswer(state) },
      };
    case 'next': {
      if (isQuestion(step) && state.feedback === null) return state;
      if (!isQuestion(step)) {
        if (state.index + 1 < state.queue.length) {
          return {
            ...state,
            index: state.index + 1,
            choiceIndex: null,
            selected: [],
            feedback: null,
            saveStatus: 'idle',
            pendingAttempt: null,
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
          notice: null,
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
        saveStatus: 'idle',
        pendingAttempt: null,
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
): Promise<void> {
  dispatch({ type: 'start_pending', requestId });
  const result = await api.startSession();
  if (result.kind === 'ok') {
    dispatch({ type: 'start_ok', requestId, appState: result.state });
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
  // Immediately exit active view (bumping entryId) so any in-flight save cannot affect screen.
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
    case 'unauthorized':
      dispatch({ type: 'save_unauthorized', key, entryId, answerId: attempt.answerId });
      return;
    case 'error':
      dispatch({ type: 'save_error', key, entryId, answerId: attempt.answerId });
      break;
  }

  // If the user exited to Home while this save was in flight and is still on Home, silently refresh Home.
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
