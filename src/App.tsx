import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { Dispatch, Ref, RefObject } from 'react';
import {
  buildPassageEvidenceSegments,
  isQuestion,
  passageHasEvidenceMatch,
  stepProgress,
  summarizeSession,
} from '../shared/learning.ts';
import {
  CORE_LESSON_COUNT,
  estimateStudySeconds,
  formatGrammarUnitLabel,
  formatReadingPassageTypeLabel,
  formatReadingSetLabel,
  formatVocabPackLabel,
} from '../shared/review.ts';
import type {
  ExportRecordsPayload,
  NextReviewInfo,
  Question,
  SentenceQuestion,
  SessionMode,
  Word,
} from '../shared/types.ts';
import { createFetchApiClient } from './api.ts';
import type { ApiClient } from './api.ts';
import {
  canConfirmAnswer,
  canShowSkipWords,
  canStartNextLesson,
  clientReducer,
  getUnansweredWordQuestions,
  hasUnsavedAnswer,
  initialClientState,
  createExportGuard,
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
} from './client.ts';
import type {
  ActiveClientState,
  ClientAction,
  CompleteClientState,
  HomeClientState,
  SettingsClientState,
} from './client.ts';
import {
  createChunkStore,
  extractSessionChunkPaths,
} from './contentChunks.ts';
import type { ChunkFetcher, ChunkStore } from './contentChunks.ts';
import { createSpeechController, speakableTextForStep } from './speech.ts';
import type { SpeechController } from './speech.ts';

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

function GrammarStemText({ stem }: { stem: string }) {
  return stem.split(/(_____)/g).map((part, index) =>
    part === '_____' ? (
      <span key={index} className="grammar-blank" aria-label="빈칸">
        _____
      </span>
    ) : (
      part
    ),
  );
}

function renderBlankMarkers(text: string, activeBlank: number | null, keyPrefix: string) {
  return text.split(/(\[[1-4]\])/g).map((part, index) => {
    const match = /^\[([1-4])\]$/.exec(part);
    if (!match) return part;
    const num = Number(match[1]);
    const isCurrent = activeBlank === num;
    return (
      <span
        key={`${keyPrefix}-b-${index}`}
        className={isCurrent ? 'blank-marker current' : 'blank-marker'}
      >
        {part}
      </span>
    );
  });
}

function ReadingPassageBody({
  body,
  passageIndex,
  activeBlank,
  evidenceQuotes,
}: {
  body: string;
  passageIndex: number;
  activeBlank: number | null;
  evidenceQuotes: readonly string[];
}) {
  const segments = buildPassageEvidenceSegments(body, passageIndex, evidenceQuotes);
  return (
    <>
      {segments.map((segment, index) => {
        const content =
          activeBlank !== null
            ? renderBlankMarkers(segment.text, activeBlank, `s${index}`)
            : segment.text;
        return segment.highlighted ? (
          <mark key={index} className="evidence-mark">
            {content}
          </mark>
        ) : (
          <span key={index}>{content}</span>
        );
      })}
    </>
  );
}

function formatEstimatedTime(
  reviewCount: number,
  hasLesson: boolean,
  vocabPackWordCount: number = 0,
): string {
  const totalSeconds = estimateStudySeconds(reviewCount, hasLesson, vocabPackWordCount);
  if (totalSeconds <= 0) return '0분';
  if (totalSeconds < 60) return `약 ${totalSeconds}초`;
  return `약 ${Math.round(totalSeconds / 60)}분`;
}

function WordDetails({ word }: { word: Word }) {
  if (!word.collocation && !word.example) return null;
  return (
    <div className="word-extra">
      {word.collocation && (
        <p className="word-collocation">
          <span className="word-extra-label">자주 쓰는 표현</span>{' '}
          <strong lang="en">{word.collocation}</strong>
        </p>
      )}
      {word.example && (
        <div className="word-example">
          <p className="word-example-en">
            <span className="word-extra-label">예문</span>{' '}
            <span lang="en">{word.example.en}</span>
          </p>
          <p className="word-example-ko">{word.example.ko}</p>
        </div>
      )}
    </div>
  );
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

function downloadExportFile(data: ExportRecordsPayload): void {
  const blob = new Blob([JSON.stringify(data, null, 2) + '\n'], {
    type: 'application/json;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = 'english-basics-records.json';
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}

function reloadForLogin(): void {
  window.location.reload();
}

function LoginExpiredBanner({ unsaved }: { unsaved: boolean }) {
  return (
    <div role="alert" className="banner danger">
      <p>로그인이 만료되었어요. 다시 로그인해 주세요.</p>
      {unsaved && <p>다시 로그인하면 저장되지 않은 답이 사라질 수 있어요.</p>}
      <button type="button" className="secondary-btn" onClick={reloadForLogin}>
        다시 로그인
      </button>
    </div>
  );
}

function Home({
  state,
  heading,
  onStart,
  onOpenComplete,
}: {
  state: HomeClientState;
  heading: Ref<HTMLHeadingElement>;
  onStart: (mode?: SessionMode) => void;
  onOpenComplete: () => void;
}) {
  const { appState } = state;
  const activeSession = appState.session?.status === 'active' ? appState.session : null;
  const completedSession = appState.session?.status === 'completed' ? appState.session : null;
  const showTracks = !activeSession && shouldShowPostCoreTracks(appState);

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

  const activeVocabPack = activeSession
    ? activeSession.plan.vocabPack
      ? {
          packId: activeSession.plan.vocabPack.packId,
          stage: activeSession.plan.vocabPack.stage,
          topic: activeSession.plan.vocabPack.topic,
          wordCount: activeSession.plan.vocabPack.wordIds.length,
        }
      : null
    : (appState.nextVocabPack ?? null);

  const activeGrammarUnit = activeSession?.plan.grammarUnit ?? null;
  const activeReadingSet = activeSession?.plan.readingSet ?? null;
  const activeIsGrammar =
    activeSession?.plan.sessionType === 'grammar' || activeGrammarUnit !== null;
  const activeIsReading =
    activeSession?.plan.sessionType === 'reading' || activeReadingSet !== null;

  const hasWorkToday =
    Boolean(activeSession) ||
    appState.dueReviewCount > 0 ||
    appState.nextLesson !== null ||
    (appState.nextVocabPack ?? null) !== null;
  const showNextLessonButton = canStartNextLesson(appState);
  const todayCompletedLessons = appState.todayCompletedLessonCount ?? 0;
  const totalVocabPackCount = appState.totalVocabPackCount ?? 0;
  const completedVocabPackCount = appState.completedVocabPackCount ?? 0;
  const totalGrammarUnitCount = appState.totalGrammarUnitCount ?? 0;
  const completedGrammarUnitCount = appState.completedGrammarUnitCount ?? 0;
  const dueGrammarReviewCount = appState.dueGrammarReviewCount ?? 0;
  const totalReadingSetCount = appState.totalReadingSetCount ?? 0;
  const completedReadingSetCount = appState.completedReadingSetCount ?? 0;
  const dueReadingReviewCount = appState.dueReadingReviewCount ?? 0;

  const showVocabPackProgress =
    totalVocabPackCount > 0 &&
    (appState.nextVocabPack != null ||
      completedVocabPackCount > 0 ||
      appState.completedLessonCount >= CORE_LESSON_COUNT);
  const isVocabPhase =
    completedSession?.plan.vocabPack != null ||
    completedSession?.plan.grammarUnit != null ||
    completedSession?.plan.readingSet != null ||
    appState.nextVocabPack != null ||
    completedVocabPackCount > 0 ||
    showTracks;

  let title = '오늘의 학습';
  let eyebrow = appState.today;
  if (activeSession) {
    if (activeLesson) {
      eyebrow = `${activeLesson.number}강`;
      title = activeLesson.title;
    } else if (activeVocabPack) {
      eyebrow = formatVocabPackLabel(activeVocabPack);
      title = activeVocabPack.topic;
    } else if (activeGrammarUnit) {
      eyebrow = formatGrammarUnitLabel(activeGrammarUnit);
      title = activeGrammarUnit.title;
    } else if (activeIsGrammar) {
      eyebrow = appState.today;
      title = '문법 오답 복습';
    } else if (activeReadingSet) {
      eyebrow = formatReadingSetLabel(activeReadingSet);
      title = `Part ${activeReadingSet.part} 독해`;
    } else if (activeIsReading) {
      eyebrow = appState.today;
      title = '독해 오답 복습';
    } else {
      title = '오늘의 복습';
    }
  } else if (showTracks) {
    title = completedSession ? '오늘 학습을 마쳤어요' : '오늘의 학습';
  } else if (completedSession) {
    title = '오늘 학습을 마쳤어요';
  } else if (!hasWorkToday) {
    title = '오늘 할 학습이 없어요';
  } else if (activeLesson) {
    eyebrow = `${activeLesson.number}강`;
    title = activeLesson.title;
  } else if (activeVocabPack) {
    eyebrow = formatVocabPackLabel(activeVocabPack);
    title = activeVocabPack.topic;
  } else {
    title = '오늘의 복습';
  }

  const showVocabTrack = totalVocabPackCount > 0 || appState.dueReviewCount > 0;
  const canStartVocabTrack =
    appState.nextVocabPack != null ||
    (appState.dueReviewCount > 0 && !completedSession) ||
    (appState.dueReviewCount > 0 &&
      completedSession !== null &&
      (completedSession.plan.sessionType === 'grammar' ||
        completedSession.plan.sessionType === 'reading' ||
        completedSession.plan.grammarUnit != null ||
        completedSession.plan.readingSet != null));
  const showGrammarTrack = totalGrammarUnitCount > 0 || dueGrammarReviewCount > 0;
  const canStartGrammarTrack = appState.nextGrammarUnit != null || dueGrammarReviewCount > 0;
  const showReadingTrack = totalReadingSetCount > 0 || dueReadingReviewCount > 0;
  const canStartReadingTrack = appState.nextReadingSet != null || dueReadingReviewCount > 0;

  return (
    <>
      {state.notice && (
        <div role="status" className="banner info">
          <p>{state.notice}</p>
        </div>
      )}
      {state.authError && <LoginExpiredBanner unsaved={false} />}
      {state.error && (
        <div role="alert" className="banner danger">
          <p>{state.error}</p>
        </div>
      )}
      <section className="panel welcome">
        <p className="eyebrow">{eyebrow}</p>
        <h1 ref={heading} tabIndex={-1}>{title}</h1>

        {showTracks ? (
          <>
            <dl className="lesson-facts">
              {todayCompletedLessons > 0 && (
                <div>
                  <dt>오늘 마친 학습</dt>
                  <dd>{todayCompletedLessons}회</dd>
                </div>
              )}
              <div><dt>익힌 단어</dt><dd>{appState.masteredWordCount}개</dd></div>
              <div><dt>완료한 강의</dt><dd>{appState.completedLessonCount} / {appState.totalLessonCount}강</dd></div>
              <div><dt>다음 단어 복습</dt><dd>{formatNextReview(appState.nextReview)}</dd></div>
            </dl>
            <div className="track-list" role="region" aria-label="학습 영역 선택">
              {showVocabTrack && (
                <div className="track-row">
                  <div className="track-info">
                    <h2>단어 팩</h2>
                    <p className="track-detail">
                      {appState.nextVocabPack
                        ? `${formatVocabPackLabel(appState.nextVocabPack)} · ${appState.nextVocabPack.topic} (${appState.nextVocabPack.wordCount}개)`
                        : appState.dueReviewCount > 0
                          ? `오늘 복습 ${appState.dueReviewCount}개`
                          : '모든 단어 팩을 마쳤어요.'}
                    </p>
                    <p className="track-meta">
                      {appState.dueReviewCount > 0 && appState.nextVocabPack
                        ? `복습 ${appState.dueReviewCount}개 포함 · `
                        : ''}
                      완료 {completedVocabPackCount} / {totalVocabPackCount}팩
                    </p>
                    {appState.totalDueReviewCount > 80 && (
                      <p className="track-note">복습할 단어가 80개를 넘어 복습만 진행해요.</p>
                    )}
                  </div>
                  <button
                    className="primary track-btn"
                    type="button"
                    disabled={state.starting || !canStartVocabTrack}
                    onClick={() => onStart('vocab')}
                  >
                    {state.starting
                      ? '준비 중...'
                      : appState.nextVocabPack
                        ? '단어 팩 시작'
                        : canStartVocabTrack
                          ? '단어 복습 시작'
                          : '완료'}
                  </button>
                </div>
              )}
              {showGrammarTrack && (
                <div className="track-row">
                  <div className="track-info">
                    <h2>문법</h2>
                    <p className="track-detail">
                      {appState.nextGrammarUnit
                        ? `${formatGrammarUnitLabel(appState.nextGrammarUnit)} · ${appState.nextGrammarUnit.title} (${appState.nextGrammarUnit.questionCount}문항)`
                        : dueGrammarReviewCount > 0
                          ? `오늘 오답 복습 ${dueGrammarReviewCount}문항`
                          : '모든 문법 단원을 마쳤어요.'}
                    </p>
                    <p className="track-meta">
                      {dueGrammarReviewCount > 0 && appState.nextGrammarUnit
                        ? `오답 복습 ${dueGrammarReviewCount}문항 먼저 출제 · `
                        : ''}
                      완료 {completedGrammarUnitCount} / {totalGrammarUnitCount}단원
                    </p>
                  </div>
                  <button
                    className="primary track-btn"
                    type="button"
                    disabled={state.starting || !canStartGrammarTrack}
                    onClick={() => onStart('grammar')}
                  >
                    {state.starting
                      ? '준비 중...'
                      : appState.nextGrammarUnit
                        ? '문법 시작'
                        : dueGrammarReviewCount > 0
                          ? '문법 복습 시작'
                          : '완료'}
                  </button>
                </div>
              )}
              {showReadingTrack && (
                <div className="track-row">
                  <div className="track-info">
                    <h2>독해</h2>
                    <p className="track-detail">
                      {appState.nextReadingSet
                        ? `${formatReadingSetLabel(appState.nextReadingSet)} (${appState.nextReadingSet.questionCount}문항)`
                        : dueReadingReviewCount > 0
                          ? `오늘 오답 복습 ${dueReadingReviewCount}문항`
                          : '모든 독해 세트를 마쳤어요.'}
                    </p>
                    <p className="track-meta">
                      {dueReadingReviewCount > 0 && appState.nextReadingSet
                        ? `오답 복습 ${dueReadingReviewCount}문항 먼저 출제 · `
                        : ''}
                      완료 {completedReadingSetCount} / {totalReadingSetCount}세트
                    </p>
                  </div>
                  <button
                    className="primary track-btn"
                    type="button"
                    disabled={state.starting || !canStartReadingTrack}
                    onClick={() => onStart('reading')}
                  >
                    {state.starting
                      ? '준비 중...'
                      : appState.nextReadingSet
                        ? '독해 시작'
                        : dueReadingReviewCount > 0
                          ? '독해 복습 시작'
                          : '완료'}
                  </button>
                </div>
              )}
            </div>
            {completedSession && (
              <div className="track-footer">
                <button
                  className="secondary-btn full-width"
                  type="button"
                  disabled={state.starting}
                  onClick={onOpenComplete}
                >
                  오늘 결과 보기
                </button>
              </div>
            )}
          </>
        ) : completedSession ? (
          <>
            <dl className="lesson-facts">
              {todayCompletedLessons > 0 && (
                <div>
                  <dt>{isVocabPhase ? '오늘 마친 학습' : '오늘 마친 강'}</dt>
                  <dd>{isVocabPhase ? `${todayCompletedLessons}회` : `${todayCompletedLessons}강`}</dd>
                </div>
              )}
              {showNextLessonButton && appState.nextLesson && (
                <div>
                  <dt>다음 강의</dt>
                  <dd>{appState.nextLesson.number}강 · 문장 {appState.nextLesson.sentenceCount}개</dd>
                </div>
              )}
              {showNextLessonButton && !appState.nextLesson && appState.nextVocabPack && (
                <div>
                  <dt>다음 학습</dt>
                  <dd>
                    {formatVocabPackLabel(appState.nextVocabPack)} · 단어 {appState.nextVocabPack.wordCount}개
                  </dd>
                </div>
              )}
              <div><dt>다음 복습일</dt><dd>{formatNextReview(appState.nextReview)}</dd></div>
              <div><dt>익힌 단어</dt><dd>{appState.masteredWordCount}개</dd></div>
              <div><dt>완료한 강의</dt><dd>{appState.completedLessonCount} / {appState.totalLessonCount}강</dd></div>
              {showVocabPackProgress && (
                <div><dt>완료한 단어 팩</dt><dd>{completedVocabPackCount} / {totalVocabPackCount}팩</dd></div>
              )}
            </dl>
            {showNextLessonButton ? (
              <div className="panel-actions">
                <button
                  className="primary"
                  type="button"
                  disabled={state.starting}
                  onClick={() => onStart()}
                >
                  {state.starting
                    ? '준비 중...'
                    : appState.nextLesson
                      ? '다음 강 시작'
                      : '다음 단어 팩 시작'}
                </button>
                <button
                  className="secondary-btn full-width"
                  type="button"
                  disabled={state.starting}
                  onClick={onOpenComplete}
                >
                  오늘 결과 보기
                </button>
              </div>
            ) : (
              <button className="primary" type="button" onClick={onOpenComplete}>
                오늘 결과 보기
              </button>
            )}
          </>
        ) : !hasWorkToday ? (
          <dl className="lesson-facts">
            <div><dt>다음 복습일</dt><dd>{formatNextReview(appState.nextReview)}</dd></div>
            <div><dt>익힌 단어</dt><dd>{appState.masteredWordCount}개</dd></div>
            <div><dt>완료한 강의</dt><dd>{appState.completedLessonCount} / {appState.totalLessonCount}강</dd></div>
            {showVocabPackProgress && (
              <div><dt>완료한 단어 팩</dt><dd>{completedVocabPackCount} / {totalVocabPackCount}팩</dd></div>
            )}
          </dl>
        ) : (
          <>
            <dl className="lesson-facts">
              {!activeIsGrammar && !activeIsReading && (
                <div>
                  <dt>오늘 복습</dt>
                  <dd>
                    {activeReviewCount}개
                    {!activeSession && appState.totalDueReviewCount > activeReviewCount && (
                      <span className="fact-sub"> (전체 {appState.totalDueReviewCount}개)</span>
                    )}
                  </dd>
                </div>
              )}
              {activeLesson && (
                <div><dt>새 강의</dt><dd>{activeLesson.number}강 · 문장 {activeLesson.sentenceCount}개</dd></div>
              )}
              {!activeLesson && activeVocabPack && (
                <div>
                  <dt>다음 학습</dt>
                  <dd>
                    {formatVocabPackLabel(activeVocabPack)} · 단어 {activeVocabPack.wordCount}개
                  </dd>
                </div>
              )}
              {activeIsGrammar && activeSession && (
                <div>
                  <dt>진행 중인 문법</dt>
                  <dd>
                    {activeSession.plan.steps.filter((s) => s.kind === 'grammar-question').length}문항
                  </dd>
                </div>
              )}
              {activeIsReading && activeSession && (
                <div>
                  <dt>진행 중인 독해</dt>
                  <dd>
                    {activeSession.plan.steps.filter((s) => s.kind === 'reading-question').length}문항
                  </dd>
                </div>
              )}
              {!activeIsGrammar && !activeIsReading && (
                <div>
                  <dt>예상 시간</dt>
                  <dd>
                    {formatEstimatedTime(
                      activeReviewCount,
                      activeLesson !== null,
                      activeVocabPack?.wordCount ?? 0,
                    )}
                  </dd>
                </div>
              )}
              <div><dt>익힌 단어</dt><dd>{appState.masteredWordCount}개</dd></div>
              <div><dt>완료한 강의</dt><dd>{appState.completedLessonCount} / {appState.totalLessonCount}강</dd></div>
              {showVocabPackProgress && (
                <div><dt>완료한 단어 팩</dt><dd>{completedVocabPackCount} / {totalVocabPackCount}팩</dd></div>
              )}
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
              onClick={() => onStart()}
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

function DeleteConfirmDialog({
  deleting,
  onConfirm,
  onCancel,
  returnFocusTo,
}: {
  deleting: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  returnFocusTo: RefObject<HTMLButtonElement | null>;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const returnEl = returnFocusTo.current;
    cancelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (!deleting) onCancel();
        return;
      }
      if (event.key === 'Tab') {
        const focusables = [cancelRef.current, confirmRef.current].filter(
          (el): el is HTMLButtonElement => el !== null && !el.disabled,
        );
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey) {
          if (document.activeElement === first || !focusables.includes(document.activeElement as HTMLButtonElement)) {
            event.preventDefault();
            last.focus();
          }
        } else if (
          document.activeElement === last ||
          !focusables.includes(document.activeElement as HTMLButtonElement)
        ) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      returnEl?.focus();
    };
  }, [deleting, onCancel, returnFocusTo]);

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onClick={() => {
        if (!deleting) onCancel();
      }}
    >
      <div
        className="dialog panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id="delete-dialog-title">내 기록을 모두 삭제할까요?</h2>
        <p className="dialog-warn">삭제하면 되돌릴 수 없으며, 모든 기기의 학습 기록이 삭제돼요.</p>
        <p>삭제하기 전에 먼저 기록 내려받기로 백업할 수 있어요.</p>
        <p>삭제된 데이터는 D1 복구 기능에 최대 7일 동안 남을 수 있어요.</p>
        <p>Cloudflare Access 계정과 로그인 기록은 함께 삭제되지 않아요.</p>
        <div className="dialog-actions">
          <button
            ref={cancelRef}
            type="button"
            className="exit"
            disabled={deleting}
            onClick={onCancel}
          >
            취소
          </button>
          <button
            ref={confirmRef}
            type="button"
            className="danger-btn"
            disabled={deleting}
            onClick={onConfirm}
          >
            {deleting ? '삭제 중...' : '기록 삭제'}
          </button>
        </div>
      </div>
    </div>
  );
}

function Settings({
  state,
  heading,
  onExport,
  onDelete,
  onBack,
}: {
  state: SettingsClientState;
  heading: Ref<HTMLHeadingElement>;
  onExport: () => void;
  onDelete: () => Promise<boolean>;
  onBack: () => void;
}) {
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const deleteTriggerRef = useRef<HTMLButtonElement>(null);
  const isDevDb = state.appState.logoutUrl === null;

  return (
    <>
      {state.notice && (
        <div role="status" className="banner info">
          <p>{state.notice}</p>
        </div>
      )}
      {state.authError && <LoginExpiredBanner unsaved={false} />}
      <section className="panel settings">
        <p className="eyebrow">설정 · 안내</p>
        <h1 ref={heading} tabIndex={-1}>학습 기록과 서비스 안내</h1>

        <section className="settings-section">
          <h2>저장하는 정보</h2>
          <p>
            로그인 확인용 사용자 ID, 학습 날짜·상태·시각·문제 구성, 답변 ID·정답 여부·저장 시각,
            단어별 복습 단계와 날짜, 완료한 강의와 학습 시간을 저장해요.
          </p>
          <p>앱의 DB에는 이메일과 고른 답을 저장하지 않아요.</p>
        </section>

        <section className="settings-section">
          <h2>저장 환경과 Cloudflare</h2>
          {isDevDb ? (
            <p>
              현재는 이 PC의 개발용 DB를 사용하고 있어요. 실제 서비스에서는 로그인과 저장에
              Cloudflare를 사용해요.
            </p>
          ) : (
            <p>로그인과 학습 기록 저장에 Cloudflare를 사용해요.</p>
          )}
          <p>
            Cloudflare Access는 이메일과 로그인 기록을 따로 처리하며, 데이터가 한국에만 저장된다고
            보장하지 않아요.
          </p>
          <p>
            Cloudflare에서 사용자를 삭제했다가 다시 추가하면 기존 기록과 연결되지 않을 수 있어요.
          </p>
        </section>

        <section className="settings-section">
          <h2>AI 제작·검수 안내</h2>
          <p>AI로 만들고 AI로 검수했으며, 사람이 전체를 감수하지 않았습니다.</p>
        </section>

        <section className="settings-section">
          <h2>기록 관리</h2>
          <p>내려받은 파일을 다시 불러오는 기능은 없어요.</p>
          {state.exportError && (
            <div role="alert" className="banner danger">
              <p>{state.exportError}</p>
            </div>
          )}
          {state.deleteError && (
            <div role="alert" className="banner danger">
              <p>{state.deleteError}</p>
            </div>
          )}
          <div className="settings-actions">
            <button
              type="button"
              className="secondary-btn"
              disabled={state.exportStatus === 'loading' || state.deleteStatus === 'deleting'}
              onClick={onExport}
            >
              {state.exportStatus === 'loading' ? '내려받는 중...' : '기록 내려받기'}
            </button>
            <button
              ref={deleteTriggerRef}
              type="button"
              className="danger-btn"
              disabled={state.deleteStatus === 'deleting' || state.exportStatus === 'loading'}
              onClick={() => setShowDeleteDialog(true)}
            >
              내 기록 삭제
            </button>
          </div>
        </section>

        {state.appState.logoutUrl && (
          <section className="settings-section">
            <h2>로그아웃</h2>
            <p>로그아웃하면 같은 조직의 다른 Access 앱에서도 로그아웃될 수 있어요.</p>
            <a className="button-link exit" href={state.appState.logoutUrl}>
              로그아웃
            </a>
          </section>
        )}

        <button
          type="button"
          className="primary"
          disabled={state.deleteStatus === 'deleting'}
          onClick={onBack}
        >
          홈으로
        </button>
      </section>

      {showDeleteDialog && (
        <DeleteConfirmDialog
          deleting={state.deleteStatus === 'deleting'}
          returnFocusTo={deleteTriggerRef}
          onCancel={() => setShowDeleteDialog(false)}
          onConfirm={() => {
            void onDelete().then(() => setShowDeleteDialog(false));
          }}
        />
      )}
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
  const locked =
    state.feedback !== null ||
    state.saveStatus !== 'idle' ||
    state.pendingAttempt !== null ||
    state.deletedSyncError !== null;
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

function SkipWordsConfirmDialog({
  wordCount,
  hasSentences,
  onConfirm,
  onCancel,
  returnFocusTo,
}: {
  wordCount: number;
  hasSentences: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  returnFocusTo: RefObject<HTMLButtonElement | null>;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const confirmedRef = useRef(false);

  useEffect(() => {
    const returnEl = returnFocusTo.current;
    cancelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onCancel();
        return;
      }
      if (event.key === 'Tab') {
        const focusables = [cancelRef.current, confirmRef.current].filter(
          (el): el is HTMLButtonElement => el !== null && !el.disabled,
        );
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey) {
          if (
            document.activeElement === first ||
            !focusables.includes(document.activeElement as HTMLButtonElement)
          ) {
            event.preventDefault();
            last.focus();
          }
        } else if (
          document.activeElement === last ||
          !focusables.includes(document.activeElement as HTMLButtonElement)
        ) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (!confirmedRef.current) {
        returnEl?.focus();
      }
    };
  }, [onCancel, returnFocusTo]);

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onClick={onCancel}
    >
      <div
        className="dialog panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="skip-words-dialog-title"
        aria-describedby="skip-words-dialog-desc"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id="skip-words-dialog-title">
          {hasSentences ? '단어 건너뛰고 문장으로' : '새 단어 건너뛰기'}
        </h2>
        <p id="skip-words-dialog-desc">
          {hasSentences
            ? `오늘 새 단어 ${wordCount}개를 아는 것으로 기록하고 문장으로 넘어갈까요? 건너뛴 단어는 내일 복습에 나와요.`
            : `오늘 새 단어 ${wordCount}개를 아는 것으로 기록하고 건너뛸까요? 건너뛴 단어는 내일 복습에 나와요.`}
        </p>
        <div className="dialog-actions">
          <button
            ref={cancelRef}
            type="button"
            className="exit"
            onClick={onCancel}
          >
            취소
          </button>
          <button
            ref={confirmRef}
            type="button"
            className="primary"
            onClick={() => {
              if (confirmedRef.current) return;
              confirmedRef.current = true;
              onConfirm();
            }}
          >
            건너뛰기
          </button>
        </div>
      </div>
    </div>
  );
}

function Study({
  state,
  heading,
  dispatch,
  speech,
  speechAvailable,
  chunkStore,
  chunkVersion,
  chunkError,
  onRetryChunks,
  modalOpen,
  onSubmit,
  onSkipWords,
  onRetryDeletedSync,
}: {
  state: ActiveClientState;
  heading: Ref<HTMLHeadingElement>;
  dispatch: Dispatch<ClientAction>;
  speech: SpeechController;
  speechAvailable: boolean;
  chunkStore: ChunkStore;
  chunkVersion: number;
  chunkError: string | null;
  onRetryChunks: () => void;
  modalOpen: boolean;
  onSubmit: () => void;
  onSkipWords: () => void;
  onRetryDeletedSync: () => void;
}) {
  const { label, current, total } = stepProgress(state.queue, state.index, state.round);
  const key = stepKey(state);
  const step = state.queue[state.index];
  const confirm = useRef<HTMLButtonElement>(null);
  const feedbackRef = useRef<HTMLDivElement>(null);
  const passageSectionRef = useRef<HTMLElement>(null);
  const questionSectionRef = useRef<HTMLElement>(null);
  const actionBar = useRef<HTMLDivElement>(null);
  const lockedAt = useRef<{ key: string; time: number } | null>(null);
  const skipTriggerRef = useRef<HTMLButtonElement>(null);
  const [showSkipDialog, setShowSkipDialog] = useState(false);
  const [passageExpanded, setPassageExpanded] = useState(true);
  const [activePassageIndex, setActivePassageIndex] = useState(0);
  const handleCancelSkipDialog = useCallback(() => setShowSkipDialog(false), []);

  // Re-evaluate chunk lookups whenever chunkVersion increments.
  void chunkVersion;
  const requiredChunk =
    step.kind === 'grammar-card' ||
    step.kind === 'grammar-question' ||
    step.kind === 'reading-question'
      ? step.chunk
      : null;
  const chunkReady = requiredChunk === null || chunkStore.has(requiredChunk);

  const grammarCardData =
    step.kind === 'grammar-card' ? chunkStore.data.grammarCards.get(step.cardId) ?? null : null;
  const grammarQuestionData =
    step.kind === 'grammar-question'
      ? chunkStore.data.grammarQuestions.get(step.questionId) ?? null
      : null;
  const readingQuestionData =
    step.kind === 'reading-question'
      ? chunkStore.data.readingQuestions.get(step.questionId) ?? null
      : null;

  const question = isQuestion(step);
  const answered = state.feedback !== null;
  const inputLocked =
    answered ||
    state.saveStatus !== 'idle' ||
    state.pendingAttempt !== null ||
    state.deletedSyncError !== null ||
    !chunkReady;
  const allowNext = !question || answered;
  const showSkipButton = state.skipStatus === 'idle' && canShowSkipWords(state);
  const skipWordCount = getUnansweredWordQuestions(state.session).length;
  const hasSentences = state.session.plan.steps.some((item) => item.kind === 'sentence');
  const showPartOfSpeech = shouldShowStudyPartOfSpeech(state.session.plan);
  const showSkipArea =
    showSkipButton ||
    state.skipStatus === 'saving' ||
    (state.skipStatus === 'error' && !state.authError);

  const speakable = speechAvailable ? speakableTextForStep(step, answered) : null;
  const promptSpeakable =
    speakable && (step.kind === 'study' || step.kind === 'word' || (step.kind === 'review' && step.direction === 'en-to-ko'))
      ? speakable
      : null;
  const answerSpeakable =
    speakable && answered && (step.kind === 'sentence' || (step.kind === 'review' && step.direction === 'ko-to-en'))
      ? speakable
      : null;

  const readingSetId = step.kind === 'reading-question' ? step.setId : null;
  useEffect(() => {
    setActivePassageIndex(0);
    setPassageExpanded(true);
  }, [readingSetId]);

  useEffect(() => {
    setShowSkipDialog(false);
    speech.stop();
    return () => {
      speech.stop();
    };
  }, [key, speech]);

  const readingEvidenceMatches = useMemo(() => {
    if (step.kind !== 'reading-question' || !readingQuestionData || !answered) return [];
    const quotes = readingQuestionData.question.evidenceQuotes ?? [];
    if (quotes.length === 0) return [];
    return readingQuestionData.set.passages.map((passage, index) =>
      passageHasEvidenceMatch(passage.body, index, quotes),
    );
  }, [step.kind, readingQuestionData, answered]);

  useEffect(() => {
    if (step.kind !== 'reading-question' || !answered) return;
    if (readingEvidenceMatches.some(Boolean)) {
      setPassageExpanded(true);
      if (!readingEvidenceMatches[activePassageIndex]) {
        const firstMatch = readingEvidenceMatches.findIndex(Boolean);
        if (firstMatch >= 0) setActivePassageIndex(firstMatch);
      }
    }
  }, [step.kind, answered, readingEvidenceMatches, activePassageIndex]);

  const instruction =
    step.kind === 'study'
      ? '새 단어 익히기'
      : step.kind === 'pattern'
        ? '새 문장 형태'
        : step.kind === 'grammar-card'
          ? `${step.unitId} · 문법 개념`
          : step.kind === 'grammar-question'
            ? step.isReview
              ? '문법 오답 복습 · 빈칸에 알맞은 표현을 고르세요.'
              : `${step.unitId} · 빈칸에 알맞은 표현을 고르세요.`
            : step.kind === 'reading-question'
              ? step.isReview
                ? `독해 오답 복습 · Part ${step.part}`
                : `${step.setId} · Part ${step.part}${step.part === 7 ? ' · ' + formatReadingPassageTypeLabel(step.passageType) : ''}`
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

  const handlePrimaryAction = useCallback(() => {
    if (!chunkReady) return;
    if (allowNext) {
      if (question && lockedAt.current?.key === key && performance.now() - lockedAt.current.time < 400) {
        return;
      }
      speech.stop();
      dispatch({ type: 'next', key });
      return;
    }
    if (!canConfirmAnswer(state)) return;
    onSubmit();
  }, [chunkReady, allowNext, question, key, speech, dispatch, state, onSubmit]);

  useEffect(() => {
    if (modalOpen || showSkipDialog) return;
    const optionCount =
      step.kind === 'review' || step.kind === 'word'
        ? step.options.length
        : step.kind === 'grammar-question' || step.kind === 'reading-question'
          ? step.optionCount
          : 0;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      if (optionCount > 0 && !inputLocked && event.key >= '1' && event.key <= '4') {
        const idx = Number(event.key) - 1;
        if (idx >= 0 && idx < optionCount) {
          event.preventDefault();
          dispatch({ type: 'choose', key, index: idx });
        }
        return;
      }
      if (event.key === 'Enter') {
        const target = event.target as HTMLElement | null;
        if (target && target.closest('button, a, input, textarea, select, [role="tab"]')) {
          return;
        }
        if (
          state.deletedSyncError !== null ||
          state.skipStatus !== 'idle' ||
          state.skipPendingAttempt !== null ||
          !chunkReady
        ) {
          return;
        }
        if (allowNext || canConfirmAnswer(state)) {
          event.preventDefault();
          handlePrimaryAction();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    modalOpen,
    showSkipDialog,
    step,
    inputLocked,
    dispatch,
    key,
    state,
    chunkReady,
    allowNext,
    handlePrimaryAction,
  ]);

  let buttonText = '확인';
  if (allowNext) buttonText = '다음';
  else if (state.saveStatus === 'saving') buttonText = '저장 중';
  else if (state.saveStatus === 'error') buttonText = '다시 저장';

  const primaryDisabled =
    !chunkReady ||
    state.deletedSyncError !== null ||
    state.skipStatus !== 'idle' ||
    state.skipPendingAttempt !== null ||
    (!allowNext && !canConfirmAnswer(state));

  const renderChoiceFeedback = (
    options: readonly string[],
    explanation: string,
    translation?: string,
    evidenceQuotes?: readonly string[],
  ) => {
    const resolvedIndex = state.correctIndex;
    const correctOption =
      resolvedIndex !== null && resolvedIndex >= 0 && resolvedIndex < options.length
        ? options[resolvedIndex]
        : null;
    return (
      <div ref={feedbackRef} className={state.feedback ? 'feedback correct' : 'feedback incorrect'}>
        <p className="verdict">
          <span aria-hidden="true">{state.feedback ? '✓' : '×'}</span>
          {state.feedback ? '맞았어요' : '틀렸어요'}
        </p>
        {correctOption !== null && resolvedIndex !== null && (
          <p className="answer">
            <span>정답</span>{' '}
            <strong>{resolvedIndex + 1}번</strong>{' '}
            <strong lang="en">{correctOption}</strong>
          </p>
        )}
        {translation && (
          <p className="feedback-detail">
            <span className="word-extra-label">해석</span> {translation}
          </p>
        )}
        <p className="feedback-detail">
          <span className="word-extra-label">해설</span> <MixedText text={explanation} />
        </p>
        {evidenceQuotes && evidenceQuotes.length > 0 && (
          <div className="evidence-box">
            <p className="word-extra-label">지문 근거 (지문에 강조 표시됨)</p>
            <ul>
              {evidenceQuotes.map((quote, idx) => (
                <li key={idx} lang="en">{quote}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  };

  const renderReadingStep = () => {
    if (!chunkReady) {
      return (
        <section className="panel study">
          <h1 ref={heading} tabIndex={-1}>
            {chunkError ? '독해 지문을 불러오지 못했어요' : '문제를 불러오는 중이에요'}
          </h1>
          {chunkError && (
            <>
              <p className="inline-note">{chunkError}</p>
              <button type="button" className="secondary-btn" onClick={onRetryChunks}>
                다시 시도
              </button>
            </>
          )}
        </section>
      );
    }
    if (step.kind !== 'reading-question' || !readingQuestionData) {
      return (
        <section className="panel study">
          <h1 ref={heading} tabIndex={-1}>독해 문항을 찾지 못했어요</h1>
          <p className="inline-note">새로고침하거나 다시 시도해 주세요.</p>
          <button type="button" className="secondary-btn" onClick={onRetryChunks}>
            다시 시도
          </button>
        </section>
      );
    }

    const { set, question: q } = readingQuestionData;
    const safePassageIdx = Math.min(activePassageIndex, Math.max(0, set.passages.length - 1));
    const currentPassage = set.passages[safePassageIdx];
    const quotes = answered ? (q.evidenceQuotes ?? []) : [];

    return (
      <div className="reading-layout">
        <section
          ref={passageSectionRef}
          className="panel reading-passage-panel"
          aria-label="독해 지문"
        >
          <div className="mobile-reading-bar">
            <button
              type="button"
              className="secondary-btn reading-toggle-btn"
              aria-expanded={passageExpanded}
              onClick={() => setPassageExpanded((prev) => !prev)}
            >
              {passageExpanded ? '지문 접기' : '지문 펼치기'}
            </button>
            <button
              type="button"
              className="secondary-btn reading-jump-btn"
              onClick={() => questionSectionRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' })}
            >
              문항으로
            </button>
          </div>
          {set.passages.length > 1 && (
            <div className="reading-tabs" role="tablist" aria-label="지문 선택">
              {set.passages.map((passage, idx) => (
                <button
                  key={idx}
                  type="button"
                  role="tab"
                  aria-selected={safePassageIdx === idx}
                  className={safePassageIdx === idx ? 'reading-tab active' : 'reading-tab'}
                  onClick={() => {
                    setActivePassageIndex(idx);
                    setPassageExpanded(true);
                  }}
                >
                  <span>지문 {idx + 1} · {passage.label}</span>
                  {answered && readingEvidenceMatches[idx] && (
                    <span className="evidence-pill">근거</span>
                  )}
                </button>
              ))}
            </div>
          )}
          <div className={passageExpanded ? 'passage-content' : 'passage-content collapsed-mobile'}>
            <p className="passage-label">{currentPassage.label}</p>
            <h2 className="passage-title" lang="en">{currentPassage.title}</h2>
            {currentPassage.meta && (
              <p className="passage-meta" lang="en">{currentPassage.meta}</p>
            )}
            <div className="passage-body" lang="en">
              <ReadingPassageBody
                body={currentPassage.body}
                passageIndex={safePassageIdx}
                activeBlank={step.part === 6 ? (step.blankNumber ?? null) : null}
                evidenceQuotes={quotes}
              />
            </div>
          </div>
        </section>

        <section
          ref={questionSectionRef}
          className="panel study reading-question-panel"
          aria-label="독해 문항"
        >
          <div className="mobile-question-jump">
            <button
              type="button"
              className="secondary-btn reading-jump-btn"
              onClick={() => {
                setPassageExpanded(true);
                passageSectionRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' });
              }}
            >
              지문 보기
            </button>
          </div>
          <div className="prompt">
            <p className="eyebrow">{instruction}</p>
            <h1 ref={heading} tabIndex={-1} className="question-stem" lang="en">
              {step.part === 6 && step.blankNumber ? `[${step.blankNumber}] ` : ''}
              {q.stem}
            </h1>
          </div>
          <div className="interaction">
            <div className="options options-stack" role="group" aria-label="보기 선택 (1~4 숫자키 사용 가능)">
              {q.options.map((option, idx) => {
                const isCorrectOpt = answered && state.correctIndex === idx;
                const isWrongChosen = answered && state.choiceIndex === idx && !state.feedback;
                const optionClass = isCorrectOpt
                  ? 'option-correct'
                  : isWrongChosen
                    ? 'option-wrong'
                    : undefined;
                return (
                  <button
                    type="button"
                    key={`${step.slot}-${idx}`}
                    className={optionClass}
                    aria-pressed={state.choiceIndex === idx}
                    aria-disabled={inputLocked}
                    onClick={() => dispatch({ type: 'choose', key, index: idx })}
                  >
                    <span className="option-key" aria-hidden="true">{idx + 1}</span>
                    <span lang="en">{option}</span>
                  </button>
                );
              })}
            </div>
          </div>
          <div role="status" aria-atomic="true" className="feedback-space">
            {state.saveStatus === 'error' && !state.authError && (
              <div ref={feedbackRef} className="feedback incorrect">
                <p className="verdict">저장하지 못했어요</p>
                <p>{state.saveErrorMessage ?? '네트워크 상태를 확인한 뒤 다시 저장해 주세요.'}</p>
              </div>
            )}
            {answered && renderChoiceFeedback(q.options, q.explanation, undefined, q.evidenceQuotes)}
          </div>
        </section>
      </div>
    );
  };

  return (
    <>
      {state.notice && (
        <div role="status" className="banner info">
          <p>{state.notice}</p>
        </div>
      )}
      {state.authError && <LoginExpiredBanner unsaved={state.authError.unsaved} />}
      {state.deletedSyncError && (
        <div role="alert" className="banner danger">
          <p>{state.deletedSyncError}</p>
          <button type="button" className="secondary-btn" onClick={onRetryDeletedSync}>
            다시 시도
          </button>
        </div>
      )}
      <div className="progress">
        <div className="progress-label"><span>{label}</span><span>{current} / {total}</span></div>
        <progress aria-label={label + ' 진행률'} value={current} max={total} />
      </div>

      {step.kind === 'reading-question' ? (
        renderReadingStep()
      ) : (step.kind === 'grammar-card' || step.kind === 'grammar-question') && !chunkReady ? (
        <section className="panel study">
          <h1 ref={heading} tabIndex={-1}>
            {chunkError ? '문법 내용을 불러오지 못했어요' : '문제를 불러오는 중이에요'}
          </h1>
          {chunkError && (
            <>
              <p className="inline-note">{chunkError}</p>
              <button type="button" className="secondary-btn" onClick={onRetryChunks}>
                다시 시도
              </button>
            </>
          )}
        </section>
      ) : step.kind === 'grammar-card' ? (
        <section className="panel study">
          {grammarCardData ? (
            <>
              <div className="prompt">
                <p className="eyebrow">{grammarCardData.unit.unitId} · {grammarCardData.unit.title}</p>
                <h1 ref={heading} tabIndex={-1} className="concept-heading">
                  {grammarCardData.card.heading}
                </h1>
              </div>
              <div className="interaction">
                <p className="concept-body"><MixedText text={grammarCardData.card.body} /></p>
                <div className="word-extra">
                  <div className="prompt-row">
                    <p className="word-example-en">
                      <span className="word-extra-label">예문</span>{' '}
                      <span lang="en">{grammarCardData.card.exampleEn}</span>
                    </p>
                    {speechAvailable && (
                      <button
                        type="button"
                        className="speak-btn"
                        onClick={() => speech.speak(grammarCardData.card.exampleEn)}
                      >
                        발음 듣기
                      </button>
                    )}
                  </div>
                  <p className="word-example-ko">{grammarCardData.card.exampleKo}</p>
                </div>
              </div>
            </>
          ) : (
            <>
              <h1 ref={heading} tabIndex={-1}>개념 카드를 찾지 못했어요</h1>
              <button type="button" className="secondary-btn" onClick={onRetryChunks}>
                다시 시도
              </button>
            </>
          )}
        </section>
      ) : step.kind === 'grammar-question' ? (
        <section className="panel study">
          {grammarQuestionData ? (
            <>
              <div className="prompt">
                <p className="eyebrow">
                  {step.isReview
                    ? `문법 오답 복습 · ${grammarQuestionData.unit.unitId}`
                    : `${grammarQuestionData.unit.unitId} · ${grammarQuestionData.unit.title}`}
                </p>
                <h1 ref={heading} tabIndex={-1} className="question-stem" lang="en">
                  <GrammarStemText stem={grammarQuestionData.question.stem} />
                </h1>
              </div>
              <div className="interaction">
                <div className="options options-stack" role="group" aria-label="보기 선택 (1~4 숫자키 사용 가능)">
                  {grammarQuestionData.question.options.map((option, idx) => {
                    const isCorrectOpt = answered && state.correctIndex === idx;
                    const isWrongChosen = answered && state.choiceIndex === idx && !state.feedback;
                    const optionClass = isCorrectOpt
                      ? 'option-correct'
                      : isWrongChosen
                        ? 'option-wrong'
                        : undefined;
                    return (
                      <button
                        type="button"
                        key={`${step.slot}-${idx}`}
                        className={optionClass}
                        aria-pressed={state.choiceIndex === idx}
                        aria-disabled={inputLocked}
                        onClick={() => dispatch({ type: 'choose', key, index: idx })}
                      >
                        <span className="option-key" aria-hidden="true">{idx + 1}</span>
                        <span lang="en">{option}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
              <div role="status" aria-atomic="true" className="feedback-space">
                {state.saveStatus === 'error' && !state.authError && (
                  <div ref={feedbackRef} className="feedback incorrect">
                    <p className="verdict">저장하지 못했어요</p>
                    <p>{state.saveErrorMessage ?? '네트워크 상태를 확인한 뒤 다시 저장해 주세요.'}</p>
                  </div>
                )}
                {answered &&
                  renderChoiceFeedback(
                    grammarQuestionData.question.options,
                    grammarQuestionData.question.explanation,
                    grammarQuestionData.question.translation,
                  )}
              </div>
            </>
          ) : (
            <>
              <h1 ref={heading} tabIndex={-1}>문법 문항을 찾지 못했어요</h1>
              <button type="button" className="secondary-btn" onClick={onRetryChunks}>
                다시 시도
              </button>
            </>
          )}
        </section>
      ) : (
        <section className="panel study">
          <div className="prompt">
            <p className="eyebrow">{instruction}</p>
            <div className="prompt-row">
              {step.kind === 'sentence' ? (
                <h1 ref={heading} tabIndex={-1}>{step.sentence.meaning}</h1>
              ) : step.kind === 'review' && step.direction === 'ko-to-en' ? (
                <h1 ref={heading} tabIndex={-1}>{step.word.meaning}</h1>
              ) : (
                <h1 ref={heading} tabIndex={-1} lang="en">
                  {step.kind === 'pattern' ? step.pattern.form : step.word.english}
                </h1>
              )}
              {promptSpeakable && (
                <button
                  type="button"
                  className="speak-btn"
                  onClick={() => speech.speak(promptSpeakable)}
                >
                  발음 듣기
                </button>
              )}
            </div>
          </div>
          <div className="interaction">
            {step.kind === 'study' && (
              <>
                <p className="meaning">
                  {showPartOfSpeech && step.word.partOfSpeech && (
                    <span className="word-pos">{step.word.partOfSpeech}</span>
                  )}
                  {step.word.meaning}
                </p>
                {showPartOfSpeech && <WordDetails word={step.word} />}
              </>
            )}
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
          {showSkipArea && (
            <div className="skip-words">
              {state.skipStatus === 'saving' ? (
                <div role="status" aria-live="polite">
                  <button type="button" className="secondary-btn" disabled>
                    {state.skipProgress
                      ? `단어 기록 저장 중... (${state.skipProgress.done} / ${state.skipProgress.total})`
                      : '단어 기록 저장 중...'}
                  </button>
                </div>
              ) : state.skipStatus === 'error' ? (
                <div role="alert" className="banner danger skip-error-banner">
                  <p>{state.skipErrorMessage ?? '단어 건너뛰기를 저장하지 못했어요.'}</p>
                  {state.skipProgress && state.skipProgress.done > 0 && (
                    <p>
                      이미 저장된 {state.skipProgress.done}개는 그대로 두고 남은 단어부터 이어서
                      저장해요.
                    </p>
                  )}
                  <button
                    type="button"
                    className="secondary-btn"
                    disabled={state.deletedSyncError !== null}
                    onClick={onSkipWords}
                  >
                    다시 시도
                  </button>
                </div>
              ) : (
                <button
                  ref={skipTriggerRef}
                  type="button"
                  className="secondary-btn"
                  disabled={state.deletedSyncError !== null || state.authError !== null}
                  onClick={() => setShowSkipDialog(true)}
                >
                  {hasSentences ? '단어 건너뛰고 문장으로' : '단어 건너뛰기'}
                </button>
              )}
            </div>
          )}
          <div role="status" aria-atomic="true" className="feedback-space">
            {question && state.saveStatus === 'error' && !state.authError && (
              <div ref={feedbackRef} className="feedback incorrect">
                <p className="verdict">저장하지 못했어요</p>
                <p>{state.saveErrorMessage ?? '네트워크 상태를 확인한 뒤 다시 저장해 주세요.'}</p>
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
                {answerSpeakable && (
                  <button
                    type="button"
                    className="speak-btn"
                    onClick={() => speech.speak(answerSpeakable)}
                  >
                    발음 듣기
                  </button>
                )}
                {step.kind === 'sentence' && <p><MixedText text={step.explanation} /></p>}
                {(step.kind === 'word' || step.kind === 'review') && <WordDetails word={step.word} />}
              </div>
            )}
          </div>
        </section>
      )}
      <div ref={actionBar} className="action-bar">
        <div className={step.kind === 'reading-question' ? 'wrap reading-wrap' : 'wrap'}>
          <button
            ref={confirm}
            className="primary"
            type="button"
            disabled={primaryDisabled}
            onKeyDown={(event) => {
              if (event.repeat) event.preventDefault();
            }}
            onClick={handlePrimaryAction}
          >
            {buttonText}
          </button>
        </div>
      </div>
      {showSkipDialog && showSkipButton && (
        <SkipWordsConfirmDialog
          wordCount={skipWordCount}
          hasSentences={hasSentences}
          returnFocusTo={skipTriggerRef}
          onCancel={handleCancelSkipDialog}
          onConfirm={() => {
            setShowSkipDialog(false);
            speech.stop();
            onSkipWords();
          }}
        />
      )}
    </>
  );
}

function ReviewList({
  questions,
  chunkStore,
}: {
  questions: Question[];
  chunkStore?: ChunkStore;
}) {
  if (!questions.length) return <p className="muted">없어요.</p>;
  const words = questions.filter((q) => q.kind === 'review' || q.kind === 'word');
  const sentences = questions.filter((q) => q.kind === 'sentence');
  const grammarQuestions = questions.filter((q) => q.kind === 'grammar-question');
  const readingQuestions = questions.filter((q) => q.kind === 'reading-question');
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
      {grammarQuestions.length > 0 && (
        <div className="review-group">
          <h3>문법</h3>
          <ul>
            {grammarQuestions.map((q) => {
              const detail = chunkStore?.data.grammarQuestions.get(q.questionId);
              return (
                <li key={q.baseKey}>
                  <strong lang="en">{detail ? detail.question.stem : q.questionId}</strong>
                  {detail && <span>{detail.question.translation}</span>}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {readingQuestions.length > 0 && (
        <div className="review-group">
          <h3>독해</h3>
          <ul>
            {readingQuestions.map((q) => {
              const detail = chunkStore?.data.readingQuestions.get(q.questionId);
              return (
                <li key={q.baseKey}>
                  <strong lang="en">{detail ? detail.question.stem : q.questionId}</strong>
                  <span>{q.setId} · Part {q.part}</span>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </>
  );
}

function Complete({
  state,
  heading,
  chunkStore,
  chunkVersion,
  onStartNext,
  onHome,
}: {
  state: CompleteClientState;
  heading: Ref<HTMLHeadingElement>;
  chunkStore: ChunkStore;
  chunkVersion: number;
  onStartNext: (mode?: SessionMode) => void;
  onHome: () => void;
}) {
  void chunkVersion;
  const { appState, session } = state;
  const summary = useMemo(
    () => summarizeSession(session.plan, session.answers),
    [session.plan, session.answers],
  );
  const isGrammarOrReading =
    session.plan.sessionType === 'grammar' ||
    session.plan.sessionType === 'reading' ||
    session.plan.grammarUnit != null ||
    session.plan.readingSet != null;
  const eyebrow = session.plan.lesson
    ? `${session.plan.lesson.number}강 · ${session.plan.lesson.title}`
    : session.plan.vocabPack
      ? `${formatVocabPackLabel(session.plan.vocabPack)} · ${session.plan.vocabPack.topic}`
      : session.plan.grammarUnit
        ? `${formatGrammarUnitLabel(session.plan.grammarUnit)} · ${session.plan.grammarUnit.title}`
        : session.plan.readingSet
          ? formatReadingSetLabel(session.plan.readingSet)
          : session.plan.sessionType === 'grammar'
            ? `${session.day} · 문법 복습`
            : session.plan.sessionType === 'reading'
              ? `${session.day} · 독해 복습`
              : `${session.day} · 복습`;
  const nextStartMode = nextStartModeForCompletedSession(appState, session);
  const showNextLessonButton = nextStartMode !== null;
  const todayCompletedLessons = appState.todayCompletedLessonCount ?? 0;
  const isVocabPhase =
    isGrammarOrReading ||
    session.plan.vocabPack != null ||
    appState.nextVocabPack != null ||
    (appState.completedVocabPackCount ?? 0) > 0;

  let nextButtonLabel = '다음 강 시작';
  if (state.starting) {
    nextButtonLabel = '준비 중...';
  } else if (nextStartMode === 'grammar') {
    nextButtonLabel = appState.nextGrammarUnit ? '다음 문법 단원 시작' : '문법 복습 시작';
  } else if (nextStartMode === 'reading') {
    nextButtonLabel = appState.nextReadingSet ? '다음 독해 세트 시작' : '독해 복습 시작';
  } else if (!appState.nextLesson) {
    nextButtonLabel = '다음 단어 팩 시작';
  }

  return (
    <>
      {state.notice && (
        <div role="status" className="banner info">
          <p>{state.notice}</p>
        </div>
      )}
      {state.authError && <LoginExpiredBanner unsaved={false} />}
      {state.error && (
        <div role="alert" className="banner danger">
          <p>{state.error}</p>
        </div>
      )}
      <section className="panel complete">
        <p className="eyebrow">{eyebrow}</p>
        <h1 ref={heading} tabIndex={-1}>학습을 마쳤어요</h1>
        <dl className="lesson-facts">
          <div><dt>푼 문제</dt><dd>{summary.total}개</dd></div>
          <div><dt>{isGrammarOrReading ? '정답률' : '첫 답변 정답률'}</dt><dd>{summary.accuracy}%</dd></div>
          <div><dt>학습 시간</dt><dd>{formatDuration(session.durationSeconds)}</dd></div>
          {todayCompletedLessons > 0 && (
            <div>
              <dt>{isVocabPhase ? '오늘 마친 학습' : '오늘 마친 강'}</dt>
              <dd>{isVocabPhase ? `${todayCompletedLessons}회` : `${todayCompletedLessons}강`}</dd>
            </div>
          )}
          {!isGrammarOrReading && (
            <div><dt>다음 복습</dt><dd>{formatNextReview(appState.nextReview)}</dd></div>
          )}
        </dl>
        <section className="review">
          <h2>{isGrammarOrReading ? '틀린 문제' : '처음에 틀린 문제'}</h2>
          <ReviewList questions={summary.wrong} chunkStore={chunkStore} />
          {isGrammarOrReading && summary.wrong.length > 0 && (
            <p className="inline-note">틀린 문항은 내일 복습에 다시 나와요.</p>
          )}
        </section>
        {!isGrammarOrReading && (
          <section className="review">
            <h2>다시 풀어도 틀린 문제</h2>
            <ReviewList questions={summary.stillWrong} chunkStore={chunkStore} />
          </section>
        )}
        {showNextLessonButton ? (
          <div className="panel-actions">
            <button
              type="button"
              className="primary"
              disabled={state.starting}
              onClick={() => onStartNext(nextStartMode ?? undefined)}
            >
              {nextButtonLabel}
            </button>
            <button
              type="button"
              className="secondary-btn full-width"
              disabled={state.starting}
              onClick={onHome}
            >
              홈으로
            </button>
          </div>
        ) : (
          <button type="button" className="primary" onClick={onHome}>홈으로</button>
        )}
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

export function App({
  apiClient,
  speechController,
  chunkFetcher,
}: {
  apiClient?: ApiClient;
  speechController?: SpeechController;
  chunkFetcher?: ChunkFetcher;
}) {
  const api = useMemo(() => apiClient ?? createFetchApiClient(), [apiClient]);
  const speech = useMemo(() => speechController ?? createSpeechController(), [speechController]);
  const chunkStore = useMemo(() => createChunkStore(chunkFetcher), [chunkFetcher]);
  const [chunkVersion, setChunkVersion] = useState(0);
  const [chunkError, setChunkError] = useState<string | null>(null);
  const [chunkRetrySeq, setChunkRetrySeq] = useState(0);
  const [speechAvailable, setSpeechAvailable] = useState(() => speech.getVoice() !== null);
  const [state, dispatch] = useReducer(clientReducer, initialClientState);
  const [showExit, setShowExit] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const requestSeq = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;
  const unmountedRef = useRef(false);
  const exportGuardRef = useRef(createExportGuard());
  const skipInFlightEntryRef = useRef<number | null>(null);

  const activeOrCompleteSession =
    state.view === 'active' || state.view === 'complete' ? state.session : null;
  const sessionIdForChunks = activeOrCompleteSession?.sessionId ?? null;

  useEffect(() => {
    if (!activeOrCompleteSession) {
      setChunkError(null);
      return;
    }
    const paths = extractSessionChunkPaths(activeOrCompleteSession.plan);
    const missing = paths.filter((p) => !chunkStore.has(p));
    if (missing.length === 0) {
      setChunkError(null);
      return;
    }
    let cancelled = false;
    setChunkError(null);
    void chunkStore
      .loadAll(missing)
      .then(() => {
        if (!cancelled) {
          setChunkVersion((v) => v + 1);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setChunkError('학습 콘텐츠를 불러오지 못했어요. 네트워크를 확인한 뒤 다시 시도해 주세요.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [sessionIdForChunks, activeOrCompleteSession, chunkStore, chunkRetrySeq]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      speech.stop();
    };
  }, [speech]);

  useEffect(() => {
    const refreshVoice = () => setSpeechAvailable(speech.getVoice() !== null);
    refreshVoice();
    return speech.subscribe(refreshVoice);
  }, [speech]);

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

  const pageKey =
    state.view === 'active'
      ? stepKey(state)
      : state.view === 'complete'
        ? `complete-${state.session.sessionId}`
        : state.view;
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

  const handleStart = useCallback(
    (mode?: SessionMode) => {
      const current = stateRef.current;
      if ((current.view === 'home' || current.view === 'complete') && current.starting) {
        return Promise.resolve();
      }
      const requestId = nextRequestId();
      return runStartSession(api, dispatch, requestId, () => unmountedRef.current, mode);
    },
    [api, nextRequestId],
  );

  const handleReturnHome = useCallback(() => {
    speech.stop();
    setShowExit(false);
    const requestId = nextRequestId();
    return runReturnHome(api, dispatch, requestId, () => unmountedRef.current);
  }, [api, nextRequestId, speech]);

  const isReadingView =
    state.view === 'active' && state.queue[state.index]?.kind === 'reading-question';

  return (
    <>
      <header className="topbar">
        <div className={isReadingView ? 'wrap reading-wrap topbar-inner' : 'wrap topbar-inner'}>
          <span className="brand">{siteName}</span>
          {state.view === 'home' && (
            <button
              className="exit"
              type="button"
              disabled={state.starting}
              onClick={() => dispatch({ type: 'open_settings' })}
            >
              설정·안내
            </button>
          )}
          {state.view === 'settings' && (
            <button
              className="exit"
              type="button"
              disabled={state.deleteStatus === 'deleting'}
              onClick={() => dispatch({ type: 'close_settings' })}
            >
              홈으로
            </button>
          )}
          {state.view === 'active' && (
            <button className="exit" type="button" onClick={() => setShowExit(true)}>
              나가기
            </button>
          )}
        </div>
      </header>
      <main className={state.view === 'active' ? 'main study-main' : 'main'}>
        <div className={isReadingView ? 'wrap reading-wrap' : 'wrap'}>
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
                로그인이 만료되었어요. 다시 로그인한 뒤 이용해 주세요.
              </p>
              {state.unsaved && (
                <p className="inline-note">다시 로그인하면 저장되지 않은 답이 사라질 수 있어요.</p>
              )}
              <button className="primary" type="button" onClick={reloadForLogin}>
                다시 로그인
              </button>
            </section>
          )}
          {state.view === 'home' && (
            <Home
              state={state}
              heading={heading}
              onStart={(mode) => void handleStart(mode)}
              onOpenComplete={() => dispatch({ type: 'open_complete' })}
            />
          )}
          {state.view === 'settings' && (
            <Settings
              state={state}
              heading={heading}
              onExport={() => {
                const superseded = exportGuardRef.current.begin();
                void runExportRecords(
                  state,
                  api,
                  dispatch,
                  downloadExportFile,
                  () => unmountedRef.current || superseded(),
                );
              }}
              onDelete={() => {
                exportGuardRef.current.invalidate();
                return runDeleteRecords(state, api, dispatch, () => unmountedRef.current);
              }}
              onBack={() => dispatch({ type: 'close_settings' })}
            />
          )}
          {state.view === 'active' && (
            <Study
              state={state}
              heading={heading}
              dispatch={dispatch}
              speech={speech}
              speechAvailable={speechAvailable}
              chunkStore={chunkStore}
              chunkVersion={chunkVersion}
              chunkError={chunkError}
              onRetryChunks={() => setChunkRetrySeq((n) => n + 1)}
              modalOpen={showExit}
              onSubmit={() =>
                void runSubmitAnswer(state, api, dispatch, undefined, {
                  getCurrentState: () => stateRef.current,
                  nextRequestId,
                  isCancelled: () => unmountedRef.current,
                })
              }
              onSkipWords={() => {
                const entryId = state.entryId;
                if (skipInFlightEntryRef.current === entryId) return;
                skipInFlightEntryRef.current = entryId;
                void runSkipWords(state, api, dispatch, undefined, {
                  getCurrentState: () => stateRef.current,
                  nextRequestId,
                  isCancelled: () => unmountedRef.current,
                }).finally(() => {
                  if (skipInFlightEntryRef.current === entryId) {
                    skipInFlightEntryRef.current = null;
                  }
                });
              }}
              onRetryDeletedSync={() =>
                void runSyncAfterDeletedSession(
                  state,
                  api,
                  dispatch,
                  () => unmountedRef.current,
                )
              }
            />
          )}
          {state.view === 'complete' && (
            <Complete
              state={state}
              heading={heading}
              chunkStore={chunkStore}
              chunkVersion={chunkVersion}
              onStartNext={(mode) => void handleStart(mode)}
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
