import { useLayoutEffect, useReducer, useRef } from 'react';
import type { Dispatch, Ref, RefObject } from 'react';
import {
  canConfirm, createSession, home, learningReducer, progress, stepKey, summarize,
} from './learning';
import type { Action, Active, Lesson, Question, SentenceQuestion } from './learning';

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

function Home({ lesson, heading, start }: { lesson: Lesson; heading: Ref<HTMLHeadingElement>; start: () => void }) {
  return (
    <>
      <section className="panel welcome">
        <p className="eyebrow">{lesson.number}강</p>
        <h1 ref={heading} tabIndex={-1}>{lesson.title}</h1>
        <dl className="lesson-facts">
          <div><dt>새 단어</dt><dd>{lesson.words.length}개</dd></div>
          <div><dt>문장</dt><dd>{lesson.sentences.length}개</dd></div>
          <div><dt>예상 시간</dt><dd>약 26분</dd></div>
        </dl>
        <button className="primary" type="button" onClick={start}>시작하기</button>
      </section>
      <aside className="notices" aria-label="학습 안내">
        <p>이 화면에서는 학습 기록이 저장되지 않아요. 새로고침하면 처음부터 시작해요.</p>
        <p>AI로 만들고 AI로 검수했으며, 사람이 전체를 감수하지 않았습니다.</p>
      </aside>
    </>
  );
}

function Arrangement({ step, state, onTile, confirm }: {
  step: SentenceQuestion;
  state: Active;
  onTile: (id: number) => void;
  confirm: RefObject<HTMLButtonElement | null>;
}) {
  const available = useRef(new Map<number, HTMLButtonElement>());
  const pendingFocus = useRef<number | 'confirm' | null>(null);
  const locked = state.feedback !== null;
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
          <button key={id} type="button" className="tile" aria-disabled={locked} onClick={() => {
            if (locked) return;
            pendingFocus.current = id;
            onTile(id);
          }}>
            <span lang="en">{text}</span><span className="sr-only"> 빼기</span>
          </button>
        ))}
      </div>
      <div className="tile-bank" role="group" aria-label="선택할 단어">
        {step.tiles.map(({ id, text }, index) => {
          const used = state.selected.includes(id);
          return (
            <button key={id} type="button" className={'tile' + (used ? ' used' : '')}
              aria-hidden={used || undefined} tabIndex={used ? -1 : undefined} aria-disabled={locked || used}
              ref={(node) => {
                if (node) available.current.set(id, node);
                else available.current.delete(id);
              }}
              onClick={() => {
                if (locked || used) return;
                const inOrder = [...step.tiles.slice(index + 1), ...step.tiles.slice(0, index)];
                pendingFocus.current = inOrder.find((tile) => !state.selected.includes(tile.id))?.id ?? 'confirm';
                onTile(id);
              }}>
              <span lang="en">{text}</span><span className="sr-only"> 넣기</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Study({ state, heading, dispatch }: { state: Active; heading: Ref<HTMLHeadingElement>; dispatch: Dispatch<Action> }) {
  const { label, current, total } = progress(state);
  const key = stepKey(state);
  const step = state.queue[state.index];
  const confirm = useRef<HTMLButtonElement>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const actionBar = useRef<HTMLDivElement>(null);
  const lockedAt = useRef<{ key: string; time: number } | null>(null);
  const question = step.kind === 'word' || step.kind === 'sentence';
  const locked = state.feedback !== null;
  const allowNext = !question || locked;
  const instruction = {
    study: '새 단어 익히기',
    word: '알맞은 뜻을 고르세요.',
    pattern: '새 문장 형태',
    sentence: '쉼표 없이 한 문장을 완성하세요',
  }[step.kind];

  useLayoutEffect(() => {
    if (!question || !locked) {
      lockedAt.current = null;
      return;
    }
    if (lockedAt.current?.key !== key) {
      lockedAt.current = { key, time: performance.now() };
    }
    const node = feedback.current;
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
  }, [key, question, locked]);

  return (
    <>
      <div className="progress">
        <div className="progress-label"><span>{label}</span><span>{current} / {total}</span></div>
        <progress aria-label={label + ' 진행률'} value={current} max={total} />
      </div>
      <section className="panel study">
        <div className="prompt">
          <p className="eyebrow">{instruction}</p>
          {step.kind === 'sentence'
            ? <h1 ref={heading} tabIndex={-1}>{step.sentence.meaning}</h1>
            : <h1 ref={heading} tabIndex={-1} lang="en">
                {step.kind === 'pattern' ? step.pattern.form : step.word.english}
              </h1>}
        </div>
        <div className="interaction">
          {step.kind === 'study' && <p className="meaning">{step.word.meaning}</p>}
          {step.kind === 'pattern' && <p className="meaning"><MixedText text={step.pattern.description} /></p>}
          {step.kind === 'word' && (
            <div className="options" role="group" aria-label="뜻 보기">
              {step.options.map((option) => (
                <button type="button" key={option} aria-pressed={state.choice === option} aria-disabled={locked}
                  onClick={() => dispatch({ type: 'choose', key, value: option })}>{option}</button>
              ))}
            </div>
          )}
          {step.kind === 'sentence' && (
            <Arrangement key={key} step={step} state={state} confirm={confirm}
              onTile={(id) => dispatch({ type: 'tile', key, id })} />
          )}
        </div>
        <div role="status" aria-atomic="true" className="feedback-space">
          {question && locked && (
            <div ref={feedback} className={state.feedback ? 'feedback correct' : 'feedback incorrect'}>
              <p className="verdict"><span aria-hidden="true">{state.feedback ? '✓' : '×'}</span>
                {state.feedback ? '맞았어요' : '틀렸어요'}
              </p>
              <p className="answer"><span>정답</span>{' '}
                {step.kind === 'word' ? step.word.meaning : <strong lang="en">{step.sentence.english}</strong>}
              </p>
              {step.kind === 'sentence' && <p><MixedText text={step.explanation} /></p>}
            </div>
          )}
        </div>
      </section>
      <div ref={actionBar} className="action-bar">
        <div className="wrap">
          <button ref={confirm} className="primary" type="button" disabled={!allowNext && !canConfirm(state)}
            onKeyDown={(event) => { if (event.repeat) event.preventDefault(); }}
            onClick={() => {
              if (allowNext) {
                if (question && lockedAt.current?.key === key && performance.now() - lockedAt.current.time < 400) return;
                dispatch({ type: 'next', key });
                return;
              }
              if (!canConfirm(state)) return;
              dispatch({ type: 'confirm', key });
            }}>
            {allowNext ? '다음' : '확인'}
          </button>
        </div>
      </div>
    </>
  );
}

function ReviewList({ questions }: { questions: Question[] }) {
  if (!questions.length) return <p className="muted">없어요.</p>;
  const words = questions.filter((question) => question.kind === 'word');
  const sentences = questions.filter((question) => question.kind === 'sentence');
  return (
    <>
      {words.length > 0 && (
        <div className="review-group">
          <h3>단어</h3>
          <ul>{words.map(({ word }) => <li key={word.id}><strong lang="en">{word.english}</strong> · {word.meaning}</li>)}</ul>
        </div>
      )}
      {sentences.length > 0 && (
        <div className="review-group">
          <h3>문장</h3>
          <ul>{sentences.map(({ sentence }) => (
            <li key={sentence.id}><strong lang="en">{sentence.english}</strong><span>{sentence.meaning}</span></li>
          ))}</ul>
        </div>
      )}
    </>
  );
}

export function App({ lesson }: { lesson?: Lesson }) {
  const [state, dispatch] = useReducer(learningReducer, home);
  const summary = state.view === 'complete' ? summarize(state) : null;
  const heading = useRef<HTMLHeadingElement>(null);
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
  const returnHome = () => dispatch({ type: 'home' });

  return (
    <>
      <header className="topbar">
        <div className="wrap topbar-inner">
          <span className="brand">{siteName}</span>
          {state.view === 'active' && (
            <button className="exit" type="button" onClick={() => {
              if (window.confirm('나가면 지금까지의 진행 내용이 사라져요. 나갈까요?')) returnHome();
            }}>나가기</button>
          )}
        </div>
      </header>
      <main className={lesson && state.view === 'active' ? 'main study-main' : 'main'}>
        <div className="wrap">
          {!lesson && <section className="panel"><h1 ref={heading} tabIndex={-1}>1강을 불러올 수 없어요.</h1></section>}
          {lesson && state.view === 'home' && (
            <Home lesson={lesson} heading={heading}
              start={() => dispatch({ type: 'start', session: createSession(lesson, Math.random) })} />
          )}
          {lesson && state.view === 'active' && <Study state={state} dispatch={dispatch} heading={heading} />}
          {lesson && summary && (
            <section className="panel complete">
              <p className="eyebrow">{lesson.number}강 · {lesson.title}</p>
              <h1 ref={heading} tabIndex={-1}>학습을 마쳤어요</h1>
              <dl className="lesson-facts">
                <div><dt>푼 문제</dt><dd>{summary.total}개</dd></div>
                <div><dt>첫 답변 정답률</dt><dd>{summary.accuracy}%</dd></div>
              </dl>
              <section className="review">
                <h2>처음에 틀린 문제</h2>
                <ReviewList questions={summary.wrong} />
              </section>
              <section className="review">
                <h2>다시 풀어도 틀린 문제</h2>
                <ReviewList questions={summary.stillWrong} />
              </section>
              <button type="button" className="primary" onClick={returnHome}>홈으로</button>
            </section>
          )}
        </div>
      </main>
    </>
  );
}
