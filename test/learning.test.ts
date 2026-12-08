import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { exportContent, loadLessons, validateLessons } from '../scripts/content.js';
import {
  answerTiles,
  buildGrammarSessionPlan,
  buildPassageEvidenceSegments,
  buildReadingSessionPlan,
  buildSessionPlan,
  deriveSessionProgress,
  groupWords,
  isQuestion,
  parseEvidenceQuote,
  parseSessionPlan,
  passageHasEvidenceMatch,
  questionItemId,
  reviewWordOptions,
  serializeSessionPlan,
  shuffleTiles,
  stepProgress,
  summarizeSession,
  validateAndGradeAnswer,
  wordOptions,
} from '../shared/learning.ts';
import type {
  AppStatePayload,
  GrammarUnitIndex,
  Lesson,
  Question,
  ReadingSetIndex,
  SavedAnswer,
  Sentence,
  SessionPayload,
  VocabPack,
  Word,
} from '../shared/types.ts';
import {
  canConfirmAnswer,
  clientReducer,
  enterActiveSession,
  stepKey,
} from '../src/client.ts';
import type { ActiveClientState, ClientState } from '../src/client.ts';
import { canFillReviewOptionsFromDueWords } from '../worker/db.ts';

const constant = () => 0.99;
const words: Word[] = Array.from({ length: 11 }, (_, i) => ({
  id: 'word-' + i,
  english: 'word ' + i,
  meaning: '뜻 ' + i,
}));
const sentence: Sentence = {
  id: 'sentence-1',
  english: 'I like red apples.',
  meaning: '나는 빨간 사과를 좋아한다.',
  patternId: 'pattern-1',
  arrangement: { firstWord: 'I', tiles: ['apples', 'red', 'like'] },
};
const sample: Lesson = {
  number: 1,
  title: '테스트',
  words: words.slice(0, 5),
  patterns: [{ id: 'pattern-1', form: 'I like', description: '좋아하는 것을 말합니다.' }],
  sentences: [sentence],
  explanations: [{ sentenceId: sentence.id, text: '정답 설명' }],
};

function makeAppState(lesson = sample, random = constant): { appState: AppStatePayload; session: SessionPayload } {
  const plan = buildSessionPlan({
    reviews: [],
    lesson,
    pools: { dueWords: [], learnedWords: [], allWords: lesson.words },
    random,
  });
  const session: SessionPayload = {
    sessionId: 'sess-1',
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
    nextLesson: {
      number: lesson.number,
      title: lesson.title,
      wordCount: lesson.words.length,
      sentenceCount: lesson.sentences.length,
    },
    nextLessonSkippedByReviews: false,
    masteredWordCount: 0,
    completedLessonCount: 0,
    totalLessonCount: 1,
    nextReview: null,
    session,
    logoutUrl: null,
  };
  return { appState, session };
}

function active(state: ClientState): ActiveClientState {
  assert.equal(state.view, 'active');
  return state;
}

function start(lesson = sample, random = constant): ActiveClientState {
  const { appState, session } = makeAppState(lesson, random);
  return active(enterActiveSession(appState, session));
}

function questionAt(state: ActiveClientState): Question {
  const step = state.queue[state.index];
  assert(isQuestion(step));
  return step;
}

function fill(state: ActiveClientState, correct: boolean): ActiveClientState {
  const question = questionAt(state);
  const key = stepKey(state);
  if (question.kind === 'word' || question.kind === 'review') {
    const target =
      question.kind === 'review' && question.direction === 'ko-to-en'
        ? question.word.english
        : question.word.meaning;
    const index = correct
      ? question.options.findIndex((option) => option === target)
      : question.options.findIndex((option) => option !== target);
    return active(clientReducer(state, { type: 'choose', key, index }));
  }
  assert.equal(question.kind, 'sentence');
  const unused = [...question.tiles];
  const tileOrder = correct
    ? answerTiles(question.sentence).map(
        (word) => unused.splice(unused.findIndex(({ text }) => word === text), 1)[0],
      )
    : unused;
  return tileOrder.reduce(
    (current, { id }) => active(clientReducer(current, { type: 'tile', key: stepKey(current), id })),
    state,
  );
}

function confirmAndSave(state: ActiveClientState, answerSeq: number): ActiveClientState {
  const question = questionAt(state);
  const key = stepKey(state);
  const response =
    question.kind === 'sentence' ? [...state.selected] : state.choiceIndex!;
  const graded = validateAndGradeAnswer(question, response);
  assert(graded.valid);
  const saved: SavedAnswer = {
    slot: question.slot,
    answerId: 'ans-' + answerSeq,
    correct: graded.correct,
    answeredAt: 1000 + answerSeq * 1000,
  };
  const nextAnswers = [...state.session.answers, saved];
  const nextDerived = deriveSessionProgress(state.session.plan, nextAnswers);
  const updatedSession: SessionPayload = {
    ...state.session,
    status: nextDerived.completed ? 'completed' : 'active',
    lastActivityAt: saved.answeredAt,
    completedAt: nextDerived.completed ? saved.answeredAt : null,
    durationSeconds: nextDerived.completed ? answerSeq : null,
    answers: nextAnswers,
  };
  let next = active(
    clientReducer(state, {
      type: 'save_start',
      key,
      entryId: state.entryId,
      attempt: { slot: question.slot, answerId: saved.answerId, response },
    }),
  );
  next = active(
    clientReducer(next, {
      type: 'save_ok',
      key,
      entryId: next.entryId,
      answerId: saved.answerId,
      data: {
        correct: graded.correct,
        session: updatedSession,
        nextReview: null,
        completedState: null,
      },
    }),
  );
  return next;
}

type AnswerRule = (id: string, round: ActiveClientState['round']) => boolean;
function finish(initial: ActiveClientState, correct: AnswerRule) {
  let state: ClientState = initial;
  const attempts: { id: string; round: number }[] = [];
  let seq = 1;
  for (let i = 0; state.view === 'active' && i < 150; i++) {
    const step = state.queue[state.index];
    if (isQuestion(step)) {
      const id = questionItemId(step);
      attempts.push({ id, round: state.round });
      const expected = correct(id, state.round);
      state = confirmAndSave(fill(state, expected), seq++);
      assert.equal(state.feedback, expected);
    }
    state = clientReducer(state, { type: 'next', key: stepKey(state) });
  }
  assert.equal(state.view, 'complete');
  return { state, attempts };
}

test('단어를 5개씩 본 뒤 같은 묶음을 섞어 문제로 낸다', () => {
  assert.deepEqual(
    groupWords(words).map((group) => group.length),
    [5, 5, 1],
  );
  const plan = buildSessionPlan({
    reviews: [],
    lesson: { ...sample, words },
    pools: { dueWords: [], learnedWords: [], allWords: words },
    random: () => 0,
  });
  let offset = 0;
  for (const group of groupWords(words)) {
    const cards = plan.steps.slice(offset, offset + group.length);
    const questions = plan.steps.slice(offset + group.length, offset + group.length * 2);
    assert.deepEqual(
      cards.map((step) => step.kind === 'study' && step.word.id),
      group.map(({ id }) => id),
    );
    const ids = questions.map((step) => step.kind === 'word' && step.word.id);
    assert.deepEqual(new Set(ids), new Set(group.map(({ id }) => id)));
    if (group.length > 1) assert.notDeepEqual(ids, group.map(({ id }) => id));
    offset += group.length * 2;
  }
  const started = start();
  assert.deepEqual(stepProgress(started.queue, started.index, started.round), {
    label: '새 단어',
    current: 1,
    total: 10,
  });
});

test('보기는 뜻이 다른 4개이고 정답은 하나다', () => {
  const duplicate = { ...words[0], id: 'duplicate', meaning: ' 뜻 0 ' };
  const options = wordOptions(words[0], [words[0], duplicate, words[1]], words, () => 0.3);
  assert.equal(options.length, 4);
  assert.equal(new Set(options.map((option) => option.trim().toLowerCase())).size, 4);
  assert.equal(options.filter((option) => option === words[0].meaning).length, 1);

  // Review options respect priority: dueWords -> learnedWords -> allWords and deduplicate both English and meaning.
  const target: Word = { id: 'w1', english: 'Apple', meaning: '사과' };
  const sameEng: Word = { id: 'w2', english: ' apple ', meaning: '능금' };
  const sameMeaning: Word = { id: 'w3', english: 'fruit', meaning: ' 사과 ' };
  const duePick: Word = { id: 'w4', english: 'pen', meaning: '펜' };
  const learnedPick: Word = { id: 'w5', english: 'bag', meaning: '가방' };
  const contentPick: Word = { id: 'w6', english: 'desk', meaning: '책상' };
  const reviewOpts = reviewWordOptions(
    target,
    'ko-to-en',
    {
      dueWords: [target, sameEng, sameMeaning, duePick],
      learnedWords: [learnedPick],
      allWords: [contentPick, words[9]],
    },
    () => 0,
  );
  assert.equal(reviewOpts.length, 4);
  assert.equal(reviewOpts.filter((opt) => opt === target.english).length, 1);
  assert(reviewOpts.includes('pen'));
  assert(reviewOpts.includes('bag'));
  assert(!reviewOpts.includes(' apple '));
  assert(!reviewOpts.includes('fruit'));
});

test('같은 난수가 계속 나와도 섞을 수 있는 타일은 정답 순서를 피한다', () => {
  const edge = { ...sentence, arrangement: { firstWord: 'I', tiles: answerTiles(sentence) } };
  let calls = 0;
  const shuffled = shuffleTiles(edge, () => {
    calls++;
    return 0.99;
  });
  assert.equal(calls, 4);
  assert.notDeepEqual(
    shuffled.map(({ text }) => text),
    answerTiles(edge),
  );
  assert.deepEqual(
    shuffled.map(({ text }) => text).sort(),
    answerTiles(edge).sort(),
  );

  let index = 0;
  const random = () => [0, 0.99, 0.99, 0.99][index++ % 4];
  const plan = buildSessionPlan({
    reviews: [],
    lesson: sample,
    pools: { dueWords: [], learnedWords: [], allWords: sample.words },
    random,
  });
  const first = plan.steps.find((step) => step.kind === 'sentence')!;
  const others = plan.retries[`lesson:${sentence.id}`]!;
  for (const attempt of [first, ...others]) {
    assert.equal(attempt.kind, 'sentence');
    assert.notDeepEqual(
      attempt.tiles.map(({ text }) => text),
      answerTiles(sentence),
    );
  }
});

test('타일이 하나이거나 모두 같은 글자면 무한 반복하지 않는다', () => {
  let calls = 0;
  const random = () => {
    assert(++calls < 4);
    return 0.2;
  };
  for (const tiles of [['go'], ['go', 'go', 'go']]) {
    const question = {
      ...sentence,
      english: 'I ' + tiles.join(' ') + '.',
      arrangement: { firstWord: 'I', tiles },
    };
    const shuffled = shuffleTiles(question, random);
    assert.deepEqual(
      shuffled.map(({ text }) => text),
      tiles,
    );
    assert.equal(new Set(shuffled.map(({ id }) => id)).size, tiles.length);
  }
});

test('같은 글자의 타일도 하나씩 고르고 뺄 수 있으며 전부 배열해야 확인할 수 있다', () => {
  const repeated = {
    ...sentence,
    english: 'I really really like apples.',
    arrangement: { firstWord: 'I', tiles: ['apples', 'like', 'really', 'really'] },
  };
  let state = start({ ...sample, sentences: [repeated] });
  let seq = 1;
  while (state.queue[state.index].kind !== 'sentence') {
    const step = state.queue[state.index];
    if (isQuestion(step)) state = confirmAndSave(fill(state, true), seq++);
    state = active(clientReducer(state, { type: 'next', key: stepKey(state) }));
  }
  const question = questionAt(state);
  assert.equal(question.kind, 'sentence');
  const key = stepKey(state);
  const [one, two] = question.tiles.filter(({ text }) => text === 'really');
  state = active(clientReducer(state, { type: 'tile', key, id: one.id }));
  state = active(clientReducer(state, { type: 'tile', key, id: two.id }));
  assert.deepEqual(state.selected, [one.id, two.id]);
  assert.equal(canConfirmAnswer(state), false);
  state = active(clientReducer(state, { type: 'tile', key, id: one.id }));
  assert.deepEqual(state.selected, [two.id]);
  state = active(clientReducer(state, { type: 'tile', key, id: one.id }));
  for (const word of ['like', 'apples']) {
    state = active(
      clientReducer(state, {
        type: 'tile',
        key,
        id: question.tiles.find(({ text }) => text === word)!.id,
      }),
    );
  }
  assert.equal(canConfirmAnswer(state), true);
  // Swapped order of identical-text tiles [two.id, one.id, like, apples] is graded correct.
  const graded = validateAndGradeAnswer(question, state.selected);
  assert.deepEqual(graded, { valid: true, correct: true });
  assert.equal(confirmAndSave(state, seq).feedback, true);
});

test('답변을 잠그고 같은 확인이나 이전 단계의 다음을 다시 처리하지 않는다', () => {
  let state = start();
  for (let i = 0; i < 5; i++) {
    state = active(clientReducer(state, { type: 'next', key: stepKey(state) }));
  }
  const key = stepKey(state);
  assert.equal(clientReducer(state, { type: 'next', key }), state);
  state = confirmAndSave(fill(state, true), 1);
  assert.equal(state.feedback, true);
  assert.equal(canConfirmAnswer(state), false);
  assert.equal(clientReducer(state, { type: 'choose', key, index: 0 }), state);
  assert.equal(state.session.answers.length, 1);
  state = active(clientReducer(state, { type: 'next', key }));
  assert.equal(clientReducer(state, { type: 'next', key }), state);
  assert.equal(clientReducer(state, { type: 'choose', key, index: 0 }), state);
});

test('처음 틀린 문제만 다시 내고, 다시 틀린 문제는 한 번 더 낸다', () => {
  const firstWrong = words[0].id;
  const { state, attempts } = finish(start(), (id, round) =>
    id === firstWrong ? round > 0 : id !== sentence.id,
  );
  assert.deepEqual(
    attempts.filter(({ round }) => round > 0),
    [
      { id: firstWrong, round: 1 },
      { id: sentence.id, round: 1 },
      { id: sentence.id, round: 2 },
    ],
  );
  const summary = summarizeSession(state.session.plan, state.session.answers);
  assert.equal(summary.total, 6);
  assert.equal(summary.accuracy, 67);
  assert.deepEqual(summary.wrong.map(questionItemId), [firstWrong, sentence.id]);
  assert.deepEqual(summary.stillWrong.map(questionItemId), [sentence.id]);
});

test('다시 풀어서 맞혀도 처음 정답률은 그대로다', () => {
  const { state, attempts } = finish(start(), (id, round) => id !== sentence.id || round === 2);
  assert.equal(attempts.length, 8);
  const summary = summarizeSession(state.session.plan, state.session.answers);
  assert.equal(summary.total, 6);
  assert.equal(summary.accuracy, 83);
  assert.deepEqual(summary.wrong.map(questionItemId), [sentence.id]);
  assert.deepEqual(summary.stillWrong, []);
});

test('모두 맞히면 마무리를 건너뛰고 새 세션에서 처음부터 시작한다', () => {
  const { state, attempts } = finish(start(), () => true);
  assert(attempts.every(({ round }) => round === 0));
  assert.deepEqual(summarizeSession(state.session.plan, state.session.answers), {
    total: 6,
    accuracy: 100,
    wrong: [],
    stillWrong: [],
  });
  const restarted = start();
  assert.equal(restarted.index, 0);
  assert.equal(restarted.round, 0);
  assert.deepEqual(restarted.session.answers, []);
  assert.deepEqual(restarted.selected, []);
  assert.equal(restarted.feedback, null);
});

test('실제 1강을 내보내고 새 문장 형태 설명부터 완료까지 진행한다', async (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const temporary = await mkdtemp(join(root, 'test', 'learning-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const result = validateLessons(await loadLessons(root));
  assert.deepEqual(result.errors, []);
  assert((await exportContent(temporary, result)).count >= 1);
  const exported = JSON.parse(await readFile(join(temporary, 'dist', 'content.json'), 'utf8')) as {
    lessons: Lesson[];
  };
  const lesson = exported.lessons.find(({ number }) => number === 1)!;
  const state = start(lesson, () => 0.4);
  const seen = new Set<string>();
  for (const [index, step] of state.queue.entries()) {
    if (step.kind === 'pattern') {
      assert(!seen.has(step.pattern.id));
      seen.add(step.pattern.id);
      const next = state.queue[index + 1];
      assert.equal(next.kind, 'sentence');
      assert.equal(next.sentence.patternId, step.pattern.id);
    }
    if (step.kind === 'sentence') {
      assert(seen.has(step.sentence.patternId));
      assert(step.explanation);
    }
  }
  assert.equal(seen.size, lesson.patterns.length);
  const lastSentence = lesson.sentences.at(-1)!;
  const resultOfLesson = finish(state, (id, round) => id !== lastSentence.id || round > 0);
  assert.equal(resultOfLesson.attempts.filter(({ round }) => round > 0).length, 1);
  const summary = summarizeSession(
    resultOfLesson.state.session.plan,
    resultOfLesson.state.session.answers,
  );
  assert.equal(summary.total, lesson.words.length + lesson.sentences.length);
  assert.deepEqual(summary.wrong.map(questionItemId), [lastSentence.id]);
  assert.deepEqual(summary.stillWrong, []);
});

test('질문 문장에서도 끝 문장부호를 떼고 답 단어를 분리해 채점한다', () => {
  const questionSentence: Sentence = {
    id: 'sentence-q1',
    english: 'Is this my wallet?',
    meaning: '이것은 내 지갑인가요?',
    patternId: 'pattern-1',
    arrangement: { firstWord: 'Is', tiles: ['wallet', 'my', 'this'] },
  };
  assert.deepEqual(answerTiles(questionSentence), ['this', 'my', 'wallet']);
  assert.deepEqual(
    answerTiles({ ...questionSentence, english: '  Do you like apples?  ' }),
    ['you', 'like', 'apples'],
  );
  assert.deepEqual(
    answerTiles({ ...questionSentence, english: 'Watch out!' }),
    ['out'],
  );

  const tiles = shuffleTiles(questionSentence, constant);
  assert.notDeepEqual(
    tiles.map(({ text }) => text),
    ['this', 'my', 'wallet'],
  );
  const questionStep: Question = {
    kind: 'sentence',
    slot: '0:lesson:sentence-q1',
    baseKey: 'lesson:sentence-q1',
    sentence: questionSentence,
    explanation: '질문 문장 설명',
    tiles,
  };
  const correctIds = ['this', 'my', 'wallet'].map(
    (word) => tiles.find(({ text }) => text === word)!.id,
  );
  assert.deepEqual(validateAndGradeAnswer(questionStep, correctIds), {
    valid: true,
    correct: true,
  });
  assert.deepEqual(validateAndGradeAnswer(questionStep, [...correctIds].reverse()), {
    valid: true,
    correct: false,
  });
});

test('canFillReviewOptionsFromDueWords는 정규화 빈도 한 번 집계로 3개 보기 보장 여부를 판단하고 부족 시 false를 반환한다', () => {
  const mk = (id: string, english: string, meaning: string): Word => ({ id, english, meaning });

  // Empty selected -> always true.
  assert.equal(canFillReviewOptionsFromDueWords([], []), true);

  // 3 distinct words -> each target leaves only 2 distractors -> false.
  const three = [mk('w1', 'a', '1'), mk('w2', 'b', '2'), mk('w3', 'c', '3')];
  assert.equal(
    canFillReviewOptionsFromDueWords(three.map((word) => ({ word })), three),
    false,
  );

  // 4 distinct words -> each target leaves 3 isolated distractors -> true.
  const four = [...three, mk('w4', 'd', '4')];
  assert.equal(
    canFillReviewOptionsFromDueWords(four.map((word) => ({ word })), four),
    true,
  );

  // 5 distinct words -> fast path (>= 5 globally isolated) -> true.
  const five = [...four, mk('w5', 'e', '5')];
  assert.equal(
    canFillReviewOptionsFromDueWords(five.map((word) => ({ word })), five),
    true,
  );

  // Case/whitespace normalization collisions: 4 words where 2 share normalized meaning -> only 2 isolated -> false.
  const dupMeaning = [
    mk('w1', 'Apple', ' 사과 '),
    mk('w2', 'fruit', '사과'),
    mk('w3', 'pen', '펜'),
    mk('w4', 'bag', '가방'),
  ];
  assert.equal(
    canFillReviewOptionsFromDueWords([{ word: dupMeaning[0] }], dupMeaning),
    false,
  );

  // 5 words where 2 share normalized english and 3 are isolated:
  // - targeting one of the colliding words leaves 3 isolated distractors -> true
  // - targeting one of the isolated words leaves only 2 isolated distractors -> conservative false
  const partialCollision = [
    mk('w1', 'Run', '달리다'),
    mk('w2', ' run ', '운영하다'),
    mk('w3', 'pen', '펜'),
    mk('w4', 'bag', '가방'),
    mk('w5', 'desk', '책상'),
  ];
  assert.equal(
    canFillReviewOptionsFromDueWords([{ word: partialCollision[0] }], partialCollision),
    true,
  );
  assert.equal(
    canFillReviewOptionsFromDueWords([{ word: partialCollision[2] }], partialCollision),
    false,
  );
  // 7 distinct words -> fast path (>= 7 mutually disjoint pairs) -> true.
  const seven = [
    ...five,
    mk('w6', 'f', '6'),
    mk('w7', 'g', '7'),
  ];
  assert.equal(
    canFillReviewOptionsFromDueWords([{ word: seven[0] }], seven),
    true,
  );

  // 7 words with heavy collisions (only 2 disjoint pairs) -> falls back and returns false.
  const collidingSeven = [
    mk('c1', 'run', '달리다'),
    mk('c2', 'run', '운영하다'),
    mk('c3', 'run', '흐르다'),
    mk('c4', 'run', '작동하다'),
    mk('c5', 'run', '출마하다'),
    mk('c6', 'pen', '펜'),
    mk('c7', 'pen', '우리'),
  ];
  assert.equal(
    canFillReviewOptionsFromDueWords([{ word: collidingSeven[0] }], collidingSeven),
    false,
  );
});

test('Phase 2b: 단어 팩 세션은 복습→새 단어(5개씩, 문장 배열 없음)→마무리로 구성되고, 오답 보기와 plan_json v1/v2 호환을 지킨다', () => {
  const packWords: Word[] = Array.from({ length: 20 }, (_, i) => ({
    id: `V001-W${String(i + 1).padStart(2, '0')}`,
    english: `schedule${i + 1}`,
    partOfSpeech: '명사',
    meaning: `일정 ${i + 1}`,
    collocation: `on schedule${i + 1}`,
    example: {
      en: `The team met on schedule${i + 1}.`,
      ko: `팀은 일정 ${i + 1}대로 만났다.`,
    },
  }));
  const pack: VocabPack = {
    packId: 'V001',
    stage: 2,
    topic: '일정과 회의 기초',
    words: packWords,
  };
  const reviewWord: Word = {
    id: 'L01-W01',
    english: 'student',
    partOfSpeech: '명사',
    meaning: '학생',
  };

  const plan = buildSessionPlan({
    reviews: [
      {
        progress: {
          wordId: reviewWord.id,
          stage: 0,
          mastered: false,
          nextReviewDay: '2026-12-01',
          reviewCount: 0,
        },
        word: reviewWord,
      },
    ],
    lesson: null,
    vocabPack: pack,
    pools: {
      dueWords: [reviewWord],
      learnedWords: [],
      allWords: [reviewWord, ...packWords],
    },
    random: () => 0.25,
  });

  assert.equal(plan.planVersion, 2);
  assert.equal(plan.lesson, null);
  assert.deepEqual(plan.vocabPack, {
    packId: 'V001',
    stage: 2,
    topic: '일정과 회의 기초',
    wordIds: packWords.map((w) => w.id),
  });
  // 1 review + 20 study + 20 word = 41 steps, 문장 배열·문장 형태 없음
  assert.equal(plan.steps.length, 41);
  assert.equal(plan.steps[0].kind, 'review');
  assert.equal(plan.steps.some((s) => s.kind === 'sentence' || s.kind === 'pattern'), false);
  assert.equal(plan.steps.filter((s) => s.kind === 'study').length, 20);
  assert.equal(plan.steps.filter((s) => s.kind === 'word').length, 20);

  // 2개뿐인 소규모 팩에서도 기존 단어 풀에서 오답 보기를 채워 4지선다를 보장한다
  const tinyPack: VocabPack = {
    packId: 'V002',
    stage: 2,
    topic: '소규모 팩',
    words: packWords.slice(0, 2),
  };
  const tinyPlan = buildSessionPlan({
    reviews: [],
    lesson: null,
    vocabPack: tinyPack,
    pools: { dueWords: [], learnedWords: [], allWords: [...words, ...tinyPack.words] },
    random: () => 0.3,
  });
  const tinyWordQuestions = tinyPlan.steps.filter((s) => s.kind === 'word');
  assert.equal(tinyWordQuestions.length, 2);
  for (const q of tinyWordQuestions) {
    assert.equal(q.options.length, 4);
    assert.equal(new Set(q.options).size, 4);
    assert.equal(q.options.includes(q.word.meaning), true);
  }

  // plan_json v2 직렬화·역직렬화는 무손실이며 단어를 사전으로 중복 제거한다
  const serializedV2 = serializeSessionPlan(plan);
  const rawV2 = JSON.parse(serializedV2) as { planVersion: number; words: Record<string, Word> };
  assert.equal(rawV2.planVersion, 2);
  assert.equal(Object.keys(rawV2.words).length, 21);
  assert.deepEqual(parseSessionPlan(serializedV2), plan);

  // 구버전 v1 plan_json(planVersion·vocabPack 필드 없음)도 그대로 복원된다
  const legacyPlan = buildSessionPlan({
    reviews: [],
    lesson: sample,
    pools: { dueWords: [], learnedWords: [], allWords: sample.words },
    random: constant,
  });
  const legacyV1Json = JSON.stringify({
    lesson: legacyPlan.lesson,
    steps: legacyPlan.steps,
    retries: legacyPlan.retries,
  });
  const parsedV1 = parseSessionPlan(legacyV1Json);
  assert.equal(parsedV1.planVersion, 1);
  assert.equal(parsedV1.vocabPack, null);
  assert.deepEqual(parsedV1.lesson, legacyPlan.lesson);
  assert.deepEqual(parsedV1.steps, legacyPlan.steps);
  assert.deepEqual(parsedV1.retries, legacyPlan.retries);
});

test('Phase 2b 리뷰 7: 기존 1~20강 단어 문제는 팩 단어 풀을 오답 후보로 쓰지 않고 f1fb654 고정 기대값과 같은 보기를 만든다', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const validated = validateLessons(await loadLessons(root));
  assert.deepEqual(validated.errors, []);
  const lessons: Lesson[] = (validated.lessons as unknown as { lesson: Lesson }[]).map(({ lesson }) => ({
    number: lesson.number,
    title: lesson.title,
    words: lesson.words,
    patterns: lesson.patterns,
    sentences: lesson.sentences,
    explanations: lesson.explanations,
  }));
  const lesson1 = lessons.find((l) => l.number === 1)!;
  const lesson2 = lessons.find((l) => l.number === 2)!;
  const lessonWords = lessons.flatMap((l) => l.words);
  const packWords: Word[] = Array.from({ length: 20 }, (_, i) => ({
    id: `V001-W${String(i + 1).padStart(2, '0')}`,
    english: `packonly${i + 1}`,
    partOfSpeech: '명사',
    meaning: `팩전용뜻${i + 1}`,
  }));

  function makePrng(initialSeed = 42) {
    let seed = initialSeed;
    return () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
  }

  // 1) lesson 1 plan (without pack words in pool vs with pack words passed to pools.allWords):
  //    lesson word questions must never draw distractors from pools.allWords.
  const planWithoutPackPool = buildSessionPlan({
    reviews: [],
    lesson: lesson1,
    pools: { dueWords: [], learnedWords: [], allWords: lessonWords },
    random: makePrng(42),
  });
  const planWithPackPool = buildSessionPlan({
    reviews: [],
    lesson: lesson1,
    pools: { dueWords: [], learnedWords: [], allWords: [...lessonWords, ...packWords] },
    random: makePrng(42),
  });
  assert.deepEqual(planWithPackPool.steps, planWithoutPackPool.steps);
  assert.deepEqual(planWithPackPool.retries, planWithoutPackPool.retries);

  // 2) lesson 2 with 1 due review word (forces fallback to pools.allWords):
  //    lesson-only pool produces deterministic f1fb654-identical options with zero pack words.
  const reviewWord = lesson1.words[0];
  const lesson2Plan = buildSessionPlan({
    reviews: [
      {
        progress: {
          wordId: reviewWord.id,
          stage: 0,
          mastered: false,
          nextReviewDay: '2026-12-02',
          reviewCount: 0,
        },
        word: reviewWord,
      },
    ],
    lesson: lesson2,
    pools: { dueWords: [reviewWord], learnedWords: [reviewWord], allWords: lessonWords },
    random: makePrng(42),
  });
  const firstStep = lesson2Plan.steps[0];
  assert.equal(firstStep.kind, 'review');
  assert.equal(firstStep.options.length, 4);
  assert.equal(firstStep.options.includes(reviewWord.meaning), true);
  assert.equal(
    firstStep.options.some((opt) => opt.startsWith('팩전용뜻')),
    false,
  );
  // Fixed golden expectation for constant random=0.25 with lesson-only 300-word pool (f1fb654 identical).
  const fixedPlan = buildSessionPlan({
    reviews: [
      {
        progress: {
          wordId: reviewWord.id,
          stage: 0,
          mastered: false,
          nextReviewDay: '2026-12-02',
          reviewCount: 0,
        },
        word: reviewWord,
      },
    ],
    lesson: lesson2,
    pools: { dueWords: [reviewWord], learnedWords: [reviewWord], allWords: lessonWords },
    random: () => 0.25,
  });
  const fixedReview = fixedPlan.steps[0];
  assert.equal(fixedReview.kind, 'review');
  assert.deepEqual(fixedReview.options, [
    lessonWords[298].meaning,
    lessonWords[74].meaning,
    lessonWords[0].meaning,
    lessonWords[75].meaning,
  ]);
});

test('Phase 3a: 문법·독해 세션 계획(planVersion 3) 직렬화·역직렬화, 서버 색인 채점, 근거 문장(evidenceQuotes) 강조 매칭을 검증한다', () => {
  const g01: GrammarUnitIndex = {
    unitId: 'G01',
    stage: 2,
    title: '명사 자리',
    grammarTag: 'noun-position',
    chunk: 'grammar/stage2.json',
    cardIds: ['G01-C01'],
    questions: [
      { id: 'G01-Q01', answerIndex: 1, optionCount: 4, grammarTag: 'noun-position' },
      { id: 'G01-Q02', answerIndex: 2, optionCount: 4, grammarTag: 'noun-position' },
    ],
  };
  const g02: GrammarUnitIndex = {
    unitId: 'G02',
    stage: 2,
    title: '동사 시제',
    grammarTag: 'verb-tense',
    chunk: 'grammar/stage2.json',
    cardIds: ['G02-C01'],
    questions: [{ id: 'G02-Q01', answerIndex: 3, optionCount: 4, grammarTag: 'verb-tense' }],
  };

  const grammarPlan = buildGrammarSessionPlan({
    dueReviews: [{ unit: g01, question: g01.questions[0] }],
    unit: g02,
  });
  assert.equal(grammarPlan.planVersion, 3);
  assert.equal(grammarPlan.sessionType, 'grammar');
  assert.deepEqual(
    grammarPlan.steps.map((s) => s.kind),
    ['grammar-question', 'grammar-card', 'grammar-question'],
  );
  // 직렬화된 plan_json에 answerIndex가 절대 들어가지 않는다.
  const serializedGrammar = serializeSessionPlan(grammarPlan);
  assert.equal(serializedGrammar.includes('answerIndex'), false);
  const parsedGrammar = parseSessionPlan(serializedGrammar);
  assert.deepEqual(parsedGrammar, grammarPlan);
  assert.equal(stepProgress(parsedGrammar.steps, 0, 0).label, '문법 복습');
  assert.equal(stepProgress(parsedGrammar.steps, 1, 0).label, '개념 카드');
  assert.equal(stepProgress(parsedGrammar.steps, 2, 0).label, '문법 문제');

  // 서버 색인 채점
  const answerKey = new Map<string, number>([
    ['G01-Q01', 1],
    ['G02-Q01', 3],
  ]);
  const firstQ = parsedGrammar.steps[0];
  assert(isQuestion(firstQ));
  assert.deepEqual(validateAndGradeAnswer(firstQ, 1, answerKey), {
    valid: true,
    correct: true,
    correctIndex: 1,
  });
  assert.deepEqual(validateAndGradeAnswer(firstQ, 0, answerKey), {
    valid: true,
    correct: false,
    correctIndex: 1,
  });
  assert.deepEqual(validateAndGradeAnswer(firstQ, 4, answerKey), { valid: false });
  assert.deepEqual(validateAndGradeAnswer(firstQ, 1), { valid: false });

  // 독해 Part 6 (blankNumber 정렬) + 복습 문항 선출제
  const r6: ReadingSetIndex = {
    setId: 'R6-001',
    part: 6,
    stage: 2,
    passageType: 'single',
    chunk: 'reading/part6-stage2.json',
    questions: [
      { id: 'R6-001-Q02', blankNumber: 2, questionType: 'vocab', answerIndex: 1, optionCount: 4 },
      { id: 'R6-001-Q01', blankNumber: 1, questionType: 'grammar', answerIndex: 0, optionCount: 4 },
    ],
  };
  const r7: ReadingSetIndex = {
    setId: 'R7-001',
    part: 7,
    stage: 3,
    passageType: 'double',
    chunk: 'reading/part7-stage3.json',
    questions: [{ id: 'R7-001-Q01', questionType: 'detail', answerIndex: 2, optionCount: 4 }],
  };
  const readingPlan = buildReadingSessionPlan({
    dueReviews: [{ set: r7, question: r7.questions[0] }],
    set: r6,
  });
  assert.equal(readingPlan.planVersion, 3);
  assert.equal(readingPlan.sessionType, 'reading');
  const readingIds = readingPlan.steps.map((s) => (s.kind === 'reading-question' ? s.questionId : ''));
  assert.deepEqual(readingIds, ['R7-001-Q01', 'R6-001-Q01', 'R6-001-Q02']);
  const serializedReading = serializeSessionPlan(readingPlan);
  assert.equal(serializedReading.includes('answerIndex'), false);
  assert.deepEqual(parseSessionPlan(serializedReading), readingPlan);

  // 근거 문장(evidenceQuotes) 파싱 및 지문 강조 세그먼트 생성
  assert.deepEqual(parseEvidenceQuote('Passage 2: the toner is out of stock'), {
    passageIndex: 1,
    text: 'the toner is out of stock',
  });
  assert.deepEqual(parseEvidenceQuote('Plain quote without prefix'), {
    passageIndex: null,
    text: 'Plain quote without prefix',
  });

  const body1 = 'Hello Team,\nPlease deliver the items before 2:00 PM on December 9.';
  const quotes = [
    'Passage 1: please deliver the items before 2:00 pm on december 9',
    'Passage 2: free express shipping',
  ];
  const segs1 = buildPassageEvidenceSegments(body1, 0, quotes);
  assert.equal(segs1.some((s) => s.highlighted && s.text === 'Please deliver the items before 2:00 PM on December 9'), true);
  assert.equal(passageHasEvidenceMatch(body1, 0, quotes), true);
  assert.equal(passageHasEvidenceMatch(body1, 1, quotes), false);
});
