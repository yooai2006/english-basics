import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { Dispatch, Ref, RefObject } from 'react';
import { isQuestion, stepProgress, summarizeSession } from '../shared/learning.ts';
import { estimateStudySeconds } from '../shared/review.ts';
import type {
  AppStatePayload,
  NextReviewInfo,
  Question,
  SentenceQuestion,
  SessionPayload,
} from '../shared/types.ts';
import { createFetchApiClient } from './api.ts';
import type { ApiClient } from './api.ts';
import {
  canConfirmAnswer,
  clientReducer,
  hasUnsavedAnswer,
  initialClientState,
  runLoadState,
  runReturnHome,
  runStartSession,
  runSubmitAnswer,
  stepKey,
} from './client.ts';
import type { ActiveClientState, ClientAction, HomeClientState } from './client.ts';

const siteName = '영어 왕초보';

function topMargin() {
  const value = Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop);
  return Number.isFinite(value) ? value : 16;
}

function MixedText({ text }: { text: string }) {
  return text.split(/([A-Za-z]+(?:[ /'-][A-Za-z]+)*)/g).map((part, index) =>
    index % 2 ? <span key={index} lang="en">{part}</span> : part,
  );
}

function formatEstimatedTime(reviewCount: number, hasLesson: boolean): string {
  const totalSeconds = estimateStudySeconds(reviewCount, hasLesson);
  if (totalSeconds <= 0) return '0분';
  if (totalSeconds < 60) return `약 ${totalSeconds}초`;
  return `약 ${Math.round(totalSeconds / 60)}분`;
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return '0초';
  if (seconds < 60) return `${seconds}초`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return secs === 0 ? `${mins}분` : `${mins}분 ${secs}초`;
}

function formatNextReview(nextReview: NextReviewInfo | null): string {
  if (!nextReview) return '예정된 복습 없음';
  return `${nextReview.day} (${nextReview.count}개)`;
}

function Home({
  state,
  heading,
  onStart,
  onOpenComplete,
}: {
  state: HomeClientState;
  heading: Ref<HTMLHeadingElement>;
  onStart: () => void;
  onOpenComplete: () => void;
}) {
  const { appState } = state;
  const activeSession = appState.session?.status === 'active' ? appState.session : null;
  const completedSession = appState.session?.status === 'completed' ? appState.session : null;

  const activeReviewCount = activeSession
    ? activeSession.plan.steps.filter((step) => step.kind === 'review').length
    : appState.dueReviewCount;
  const activeLesson = activeSession
    ? activeSession.plan.lesson
      ? {
          number: activeSession.plan.lesson.number,
          title: activeSession.plan.lesson.title,
          wordCount: activeSession.plan.lesson.wordIds.length,
          sentenceCount: activeSession.plan.lesson.sentenceCount,
        }
      : null
    : appState.nextLesson;

  const hasWorkToday = Boolean(activeSession) || appState.dueReviewCount > 0 || appState.nextLesson !== null;

  let title = '오늘의 학습';
  let eyebrow = appState.today;
  if (completedSession) {
    title = '오늘 학습을 마쳤어요';
  } else if (!hasWorkToday) {
    title = '오늘 할 학습이 없어요';
  } else if (activeLesson) {
    eyebrow = `${activeLesson.number}강`;
    title = activeLesson.title;
  } else {
    title = '오늘의 복습';
  }

  return (
    <>
      {state.notice && (
        <div role="status" className="banner info">
          <p>{state.notice}</p>
        </div>
      )}
      {state.authError && (
        <div role="alert" className="banner danger">
          <p>로그인이 필요해요. 다시 로그인해 주세요.</p>
        </div>
      )}
      {state.error && (
        <div role="alert" className="banner danger">
          <p>{state.error}</p>
        </div>
      )}
      <section className="panel welcome">
        <p className="eyebrow">{eyebrow}</p>
        <h1 ref={heading} tabIndex={-1}>{title}</h1>

        {completedSession ? (
          <>
            <dl className="lesson-facts">
              <div><dt>다음 복습일</dt><dd>{formatNextReview(appState.nextReview)}</dd></div>
              <div><dt>익힌 단어</dt><dd>{appState.masteredWordCount}개</dd></div>
              <div><dt>완료한 강의</dt><dd>{appState.completedLessonCount} / {appState.totalLessonCount}강</dd></div>
            </dl>
            <button className="primary" type="button" onClick={onOpenComplete}>
              오늘 결과 보기
            </button>
          </>
        ) : !hasWorkToday ? (
          <dl className="lesson-facts">
            <div><dt>다음 복습일</dt><dd>{formatNextReview(appState.nextReview)}</dd></div>
            <div><dt>익힌 단어</dt><dd>{appState.masteredWordCount}개</dd></div>
            <div><dt>완료한 강의</dt><dd>{appState.completedLessonCount} / {appState.totalLessonCount}강</dd></div>
          </dl>
        ) : (
          <>
            <dl className="lesson-facts">
              <div>
                <dt>오늘 복습</dt>
                <dd>
                  {activeReviewCount}개
                  {!activeSession && appState.totalDueReviewCount > activeReviewCount && (
                    <span className="fact-sub"> (전체 {appState.totalDueReviewCount}개)</span>
                  )}
                </dd>
              </div>
              {activeLesson && (
                <>
                  <div><dt>새 강의</dt><dd>{activeLesson.number}강 · 문장 {activeLesson.sentenceCount}개</dd></div>
                </>
              )}
              <div>
                <dt>예상 시간</dt>
                <dd>{formatEstimatedTime(activeReviewCount, activeLesson !== null)}</dd>
              </div>
              <div><dt>익힌 단어</dt><dd>{appState.masteredWordCount}개</dd></div>
              <div><dt>완료한 강의</dt><dd>{appState.completedLessonCount} / {appState.totalLessonCount}강</dd></div>
            </dl>
            {!activeSession && appState.totalDueReviewCount > 80 && (
              <p className="inline-note">
                복습할 단어가 80개를 넘어 오늘은 복습만 진행해요.
              </p>
            )}
            <button
              className="primary"
              type="button"
              disabled={state.starting}
              onClick={onStart}
            >
              {state.starting ? '준비 중...' : activeSession ? '이어하기' : '시작하기'}
            </button>
          </>
        )}
      </section>
      <aside className="notices" aria-label="학습 안내">
        <p>AI로 만들고 AI로 검수했으며, 사람이 전체를 감수하지 않았습니다.</p>
      </aside>
    </>
  );
}

function Arrangement({
  step,
  state,
  onTile,
  confirm,
}: {
  step: SentenceQuestion;
  state: ActiveClientState;
  onTile: (id: number) => void;
  confirm: RefObject<HTMLButtonElement | null>;
}) {
  const available = useRef(new Map<number, HTMLButtonElement>());
  const pendingFocus = useRef<number | 'confirm' | null>(null);
  const locked = state.feedback !== null || state.saveStatus !== 'idle' || state.pendingAttempt !== null;
  const selected = state.selected.map((id) => step.tiles.find((tile) => tile.id === id)!);

  useLayoutEffect(() => {
    if (pendingFocus.current === 'confirm') confirm.current?.focus();
    else if (pendingFocus.current !== null) available.current.get(pendingFocus.current)?.focus();
    pendingFocus.current = null;
  }, [state.selected, confirm]);

  return (
    <div className="arrangement">
      <div className="answer-line" role="group" aria-label="배열한 단어">
        <span className="tile fixed">
          <span lang="en">{step.sentence.arrangement.firstWord}</span><span className="sr-only"> 고정</span>
        </span>
        {selected.map(({ id, text }) => (
          <button
            key={id}
            type="button"
            className="tile"
            aria-disabled={locked}
            onClick={() => {
              if (locked) return;
              pendingFocus.current = id;
              onTile(id);
            }}
          >
            <span lang="en">{text}</span><span className="sr-only"> 빼기</span>
          </button>
        ))}
      </div>
      <div className="tile-bank" role="group" aria-label="선택할 단어">
        {step.tiles.map(({ id, text }, index) => {
          const used = state.selected.includes(id);
          return (
            <button
              key={id}
              type="button"
              className={'tile' + (used ? ' used' : '')}
              aria-hidden={used || undefined}
              tabIndex={used ? -1 : undefined}
              aria-disabled={locked || used}
              ref={(node) => {
                if (node) available.current.set(id, node);
                else available.current.delete(id);
              }}
              onClick={() => {
                if (locked || used) return;
                const inOrder = [...step.tiles.slice(index + 1), ...step.tiles.slice(0, index)];
                pendingFocus.current = inOrder.find((tile) => !state.selected.includes(tile.id))?.id ?? 'confirm';
                onTile(id);
              }}
            >
              <span lang="en">{text}</span><span className="sr-only"> 넣기</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Study({
  state,
  heading,
  dispatch,
  onSubmit,
}: {
  state: ActiveClientState;
  heading: Ref<HTMLHeadingElement>;
  dispatch: Dispatch<ClientAction>;
  onSubmit: () => void;
}) {
  const { label, current, total } = stepProgress(state.queue, state.index, state.round);
  const key = stepKey(state);
  const step = state.queue[state.index];
  const confirm = useRef<HTMLButtonElement>(null);
  const feedbackRef = useRef<HTMLDivElement>(null);
  const actionBar = useRef<HTMLDivElement>(null);
  const lockedAt = useRef<{ key: string; time: number } | null>(null);

  const question = isQuestion(step);
  const answered = state.feedback !== null;
  const inputLocked = answered || state.saveStatus !== 'idle' || state.pendingAttempt !== null;
  const allowNext = !question || answered;

  const instruction =
    step.kind === 'study'
      ? '새 단어 익히기'
      : step.kind === 'pattern'
        ? '새 문장 형태'
        : step.kind === 'sentence'
          ? '쉼표 없이 한 문장을 완성하세요'
          : step.kind === 'review' && step.direction === 'ko-to-en'
            ? '알맞은 영어를 고르세요.'
            : '알맞은 뜻을 고르세요.';

  useLayoutEffect(() => {
    if (!question || !answered) {
      lockedAt.current = null;
      return;
    }
    if (lockedAt.current?.key !== key) {
      lockedAt.current = { key, time: performance.now() };
    }
    const node = feedbackRef.current;
    if (!node) return;
    const barTop = actionBar.current?.getBoundingClientRect().top ?? window.innerHeight;
    const rect = node.getBoundingClientRect();
    const top = topMargin();
    const bottom = 16;
    const available = barTop - top - bottom;
    if (rect.height > available) {
      window.scrollBy({ top: rect.top - top, behavior: 'auto' });
    } else if (rect.bottom > barTop - bottom) {
      window.scrollBy({ top: rect.bottom - (barTop - bottom), behavior: 'auto' });
    } else if (rect.top < top) {
      window.scrollBy({ top: rect.top - top, behavior: 'auto' });
    }
  }, [key, question, answered]);

  let buttonText = '확인';
  if (allowNext) buttonText = '다음';
  else if (state.saveStatus === 'saving') buttonText = '저장 중';
  else if (state.saveStatus === 'error') buttonText = '다시 저장';

  return (
    <>
      {state.notice && (
        <div role="status" className="banner info">
          <p>{state.notice}</p>
        </div>
      )}
      {state.authError && (
        <div role="alert" className="banner danger">
          <p>로그인이 필요해요. 다시 로그인해 주세요.</p>
          {state.authError.unsaved && <p>저장되지 않은 답이 있어요.</p>}
        </div>
      )}
      <div className="progress">
        <div className="progress-label"><span>{label}</span><span>{current} / {total}</span></div>
        <progress aria-label={label + ' 진행률'} value={current} max={total} />
      </div>
      <section className="panel study">
        <div className="prompt">
          <p className="eyebrow">{instruction}</p>
          {step.kind === 'sentence' ? (
            <h1 ref={heading} tabIndex={-1}>{step.sentence.meaning}</h1>
          ) : step.kind === 'review' && step.direction === 'ko-to-en' ? (
            <h1 ref={heading} tabIndex={-1}>{step.word.meaning}</h1>
          ) : (
            <h1 ref={heading} tabIndex={-1} lang="en">
              {step.kind === 'pattern' ? step.pattern.form : step.word.english}
            </h1>
          )}
        </div>
        <div className="interaction">
          {step.kind === 'study' && <p className="meaning">{step.word.meaning}</p>}
          {step.kind === 'pattern' && <p className="meaning"><MixedText text={step.pattern.description} /></p>}
          {(step.kind === 'review' || step.kind === 'word') && (
            <div
              className="options"
              role="group"
              aria-label={step.kind === 'review' && step.direction === 'ko-to-en' ? '영어 보기' : '뜻 보기'}
            >
              {step.options.map((option, idx) => (
                <button
                  type="button"
                  key={`${step.slot}-${idx}`}
                  aria-pressed={state.choiceIndex === idx}
                  aria-disabled={inputLocked}
                  onClick={() => dispatch({ type: 'choose', key, index: idx })}
                >
                  {step.kind === 'review' && step.direction === 'ko-to-en' ? (
                    <span lang="en">{option}</span>
                  ) : (
                    option
                  )}
                </button>
              ))}
            </div>
          )}
          {step.kind === 'sentence' && (
            <Arrangement
              key={key}
              step={step}
              state={state}
              confirm={confirm}
              onTile={(id) => dispatch({ type: 'tile', key, id })}
            />
          )}
        </div>
        <div role="status" aria-atomic="true" className="feedback-space">
          {question && state.saveStatus === 'error' && !state.authError && (
            <div ref={feedbackRef} className="feedback incorrect">
              <p className="verdict">저장하지 못했어요</p>
              <p>네트워크 상태를 확인한 뒤 다시 저장해 주세요.</p>
            </div>
          )}
          {question && answered && (
            <div ref={feedbackRef} className={state.feedback ? 'feedback correct' : 'feedback incorrect'}>
              <p className="verdict">
                <span aria-hidden="true">{state.feedback ? '✓' : '×'}</span>
                {state.feedback ? '맞았어요' : '틀렸어요'}
              </p>
              <p className="answer">
                <span>정답</span>{' '}
                {step.kind === 'sentence' ? (
                  <strong lang="en">{step.sentence.english}</strong>
                ) : step.kind === 'review' && step.direction === 'ko-to-en' ? (
                  <strong lang="en">{step.word.english}</strong>
                ) : (
                  step.word.meaning
                )}
              </p>
              {step.kind === 'sentence' && <p><MixedText text={step.explanation} /></p>}
            </div>
          )}
        </div>
      </section>
      <div ref={actionBar} className="action-bar">
        <div className="wrap">
          <button
            ref={confirm}
            className="primary"
            type="button"
            disabled={!allowNext && !canConfirmAnswer(state)}
            onKeyDown={(event) => {
              if (event.repeat) event.preventDefault();
            }}
            onClick={() => {
              if (allowNext) {
                if (question && lockedAt.current?.key === key && performance.now() - lockedAt.current.time < 400) {
                  return;
                }
                dispatch({ type: 'next', key });
                return;
              }
              if (!canConfirmAnswer(state)) return;
              onSubmit();
            }}
          >
            {buttonText}
          </button>
        </div>
      </div>
    </>
  );
}

function ReviewList({ questions }: { questions: Question[] }) {
  if (!questions.length) return <p className="muted">없어요.</p>;
  const words = questions.filter((q) => q.kind === 'review' || q.kind === 'word');
  const sentences = questions.filter((q) => q.kind === 'sentence');
  return (
    <>
      {words.length > 0 && (
        <div className="review-group">
          <h3>단어</h3>
          <ul>
            {words.map((q) => (
              <li key={q.baseKey}>
                <strong lang="en">{q.word.english}</strong> · {q.word.meaning}
              </li>
            ))}
          </ul>
        </div>
      )}
      {sentences.length > 0 && (
        <div className="review-group">
          <h3>문장</h3>
          <ul>
            {sentences.map(({ baseKey, sentence }) => (
              <li key={baseKey}>
                <strong lang="en">{sentence.english}</strong>
                <span>{sentence.meaning}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function Complete({
  appState,
  session,
  notice,
  heading,
  onHome,
}: {
  appState: AppStatePayload;
  session: SessionPayload;
  notice: string | null;
  heading: Ref<HTMLHeadingElement>;
  onHome: () => void;
}) {
  const summary = useMemo(
    () => summarizeSession(session.plan, session.answers),
    [session.plan, session.answers],
  );
  const eyebrow = session.plan.lesson
    ? `${session.plan.lesson.number}강 · ${session.plan.lesson.title}`
    : `${session.day} · 복습`;

  return (
    <>
      {notice && (
        <div role="status" className="banner info">
          <p>{notice}</p>
        </div>
      )}
      <section className="panel complete">
        <p className="eyebrow">{eyebrow}</p>
        <h1 ref={heading} tabIndex={-1}>학습을 마쳤어요</h1>
        <dl className="lesson-facts">
          <div><dt>푼 문제</dt><dd>{summary.total}개</dd></div>
          <div><dt>첫 답변 정답률</dt><dd>{summary.accuracy}%</dd></div>
          <div><dt>학습 시간</dt><dd>{formatDuration(session.durationSeconds)}</dd></div>
          <div><dt>다음 복습</dt><dd>{formatNextReview(appState.nextReview)}</dd></div>
        </dl>
        <section className="review">
          <h2>처음에 틀린 문제</h2>
          <ReviewList questions={summary.wrong} />
        </section>
        <section className="review">
          <h2>다시 풀어도 틀린 문제</h2>
          <ReviewList questions={summary.stillWrong} />
        </section>
        <button type="button" className="primary" onClick={onHome}>홈으로</button>
      </section>
    </>
  );
}

function ExitDialog({
  unsaved,
  onConfirm,
  onCancel,
}: {
  unsaved: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onCancel]);

  return (
    <div className="dialog-backdrop" role="presentation" onClick={onCancel}>
      <div
        className="dialog panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="exit-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id="exit-dialog-title">학습에서 나갈까요?</h2>
        <p>지금까지 저장된 답은 남아 있어 나중에 이어서 할 수 있어요.</p>
        {unsaved && (
          <p className="dialog-warn">저장되지 않은 답이 있어 나가면 사라질 수 있어요.</p>
        )}
        <div className="dialog-actions">
          <button ref={cancelRef} type="button" className="exit" onClick={onCancel}>
            계속 풀기
          </button>
          <button type="button" className="primary" onClick={onConfirm}>
            나가기
          </button>
        </div>
      </div>
    </div>
  );
}

export function App({ apiClient }: { apiClient?: ApiClient }) {
  const api = useMemo(() => apiClient ?? createFetchApiClient(), [apiClient]);
  const [state, dispatch] = useReducer(clientReducer, initialClientState);
  const [showExit, setShowExit] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const requestSeq = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;
  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const nextRequestId = useCallback(() => {
    requestSeq.current += 1;
    return requestSeq.current;
  }, []);

  const loadState = useCallback(
    (isCancelled: () => boolean = () => false) => {
      const requestId = nextRequestId();
      return runLoadState(api, dispatch, requestId, isCancelled);
    },
    [api, nextRequestId],
  );

  useEffect(() => {
    let cancelled = false;
    void loadState(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [loadState]);

  const pageKey = state.view === 'active' ? stepKey(state) : state.view;
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
    const el = heading.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const top = topMargin();
    const bar = document.querySelector('.action-bar');
    const limit = bar ? bar.getBoundingClientRect().top - 16 : window.innerHeight - 16;
    const rect = el.getBoundingClientRect();
    if (rect.bottom > limit) {
      window.scrollBy({ top: Math.min(rect.top - top, rect.bottom - limit), behavior: 'auto' });
    }
  }, [pageKey]);

  const handleStart = useCallback(() => {
    const requestId = nextRequestId();
    return runStartSession(api, dispatch, requestId);
  }, [api, nextRequestId]);

  const handleReturnHome = useCallback(() => {
    setShowExit(false);
    const requestId = nextRequestId();
    return runReturnHome(api, dispatch, requestId, () => unmountedRef.current);
  }, [api, nextRequestId]);

  return (
    <>
      <header className="topbar">
        <div className="wrap topbar-inner">
          <span className="brand">{siteName}</span>
          {state.view === 'active' && (
            <button className="exit" type="button" onClick={() => setShowExit(true)}>
              나가기
            </button>
          )}
        </div>
      </header>
      <main className={state.view === 'active' ? 'main study-main' : 'main'}>
        <div className="wrap">
          {state.view === 'loading' && (
            <section className="panel">
              <h1 ref={heading} tabIndex={-1}>불러오는 중이에요</h1>
            </section>
          )}
          {state.view === 'load_error' && (
            <section className="panel">
              <h1 ref={heading} tabIndex={-1}>학습 상태를 불러오지 못했어요</h1>
              <p className="inline-note">{state.message}</p>
              <button className="primary" type="button" onClick={() => void loadState()}>
                다시 시도
              </button>
            </section>
          )}
          {state.view === 'auth_required' && (
            <section className="panel">
              <h1 ref={heading} tabIndex={-1}>다시 로그인해 주세요</h1>
              <p className="inline-note">
                로그인이 필요해요. 다시 로그인한 뒤 이용해 주세요.
              </p>
              {state.unsaved && (
                <p className="inline-note">저장되지 않은 답이 있어요.</p>
              )}
            </section>
          )}
          {state.view === 'home' && (
            <Home
              state={state}
              heading={heading}
              onStart={() => void handleStart()}
              onOpenComplete={() => dispatch({ type: 'open_complete' })}
            />
          )}
          {state.view === 'active' && (
            <Study
              state={state}
              heading={heading}
              dispatch={dispatch}
              onSubmit={() =>
                void runSubmitAnswer(state, api, dispatch, undefined, {
                  getCurrentState: () => stateRef.current,
                  nextRequestId,
                  isCancelled: () => unmountedRef.current,
                })
              }
            />
          )}
          {state.view === 'complete' && (
            <Complete
              appState={state.appState}
              session={state.session}
              notice={state.notice}
              heading={heading}
              onHome={() => void handleReturnHome()}
            />
          )}
        </div>
      </main>
      {showExit && state.view === 'active' && (
        <ExitDialog
          unsaved={hasUnsavedAnswer(state)}
          onCancel={() => setShowExit(false)}
          onConfirm={() => void handleReturnHome()}
        />
      )}
    </>
  );
}
