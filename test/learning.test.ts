import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { exportContent, loadLessons, validateLessons } from '../scripts/content.js';
import {
  answerTiles, canConfirm, createSession, groupWords, home, learningReducer, progress, questionId,
  shuffleTiles, stepKey, summarize, wordOptions,
} from '../src/learning.ts';
import type { Action, Active, Lesson, Question, Sentence, State, Word } from '../src/learning.ts';

const constant = () => 0.99;
const words: Word[] = Array.from({ length: 11 }, (_, i) => ({
  id: 'word-' + i, english: 'word ' + i, meaning: '뜻 ' + i,
}));
const sentence: Sentence = {
  id: 'sentence-1', english: 'I like red apples.', meaning: '나는 빨간 사과를 좋아한다.',
  patternId: 'pattern-1', arrangement: { firstWord: 'I', tiles: ['apples', 'red', 'like'] },
};
const sample: Lesson = {
  number: 1, title: '테스트', words: words.slice(0, 5),
  patterns: [{ id: 'pattern-1', form: 'I like', description: '좋아하는 것을 말합니다.' }],
  sentences: [sentence], explanations: [{ sentenceId: sentence.id, text: '정답 설명' }],
};

function active(state: State): Active {
  assert.equal(state.view, 'active');
  return state;
}

function start(lesson = sample, random = constant): Active {
  return active(learningReducer(home, { type: 'start', session: createSession(lesson, random) }));
}

type StepAction = { type: 'choose'; value: string } | { type: 'tile'; id: number } |
  { type: 'confirm' } | { type: 'next' };
function apply(state: Active, action: StepAction): State {
  return learningReducer(state, { ...action, key: stepKey(state) });
}

function questionAt(state: Active): Question {
  const question = state.queue[state.index];
  assert(question.kind === 'word' || question.kind === 'sentence');
  return question;
}

function fill(state: Active, correct: boolean): Active {
  const question = questionAt(state);
  if (question.kind === 'word') {
    const value = correct ? question.word.meaning : question.options.find((option) => option !== question.word.meaning)!;
    return active(apply(state, { type: 'choose', value }));
  }
  const unused = [...question.tiles];
  const tileOrder = correct
    ? answerTiles(question.sentence).map((word) => unused.splice(unused.findIndex(({ text }) => word === text), 1)[0])
    : unused;
  return tileOrder.reduce((current, { id }) => active(apply(current, { type: 'tile', id })), state);
}

type AnswerRule = (id: string, round: Active['round']) => boolean;
function finish(initial: State, correct: AnswerRule) {
  let state = initial;
  const attempts: { id: string; round: number }[] = [];
  for (let i = 0; state.view === 'active' && i < 150; i++) {
    const step = state.queue[state.index];
    if (step.kind === 'word' || step.kind === 'sentence') {
      const id = questionId(step);
      attempts.push({ id, round: state.round });
      const expected = correct(id, state.round);
      state = active(apply(fill(state, expected), { type: 'confirm' }));
      assert.equal(state.feedback, expected);
    }
    state = apply(state, { type: 'next' });
  }
  assert.equal(state.view, 'complete');
  return { state, attempts };
}

test('단어를 5개씩 본 뒤 같은 묶음을 섞어 문제로 낸다', () => {
  assert.deepEqual(groupWords(words).map((group) => group.length), [5, 5, 1]);
  const session = createSession({ ...sample, words }, () => 0);
  let offset = 0;
  for (const group of groupWords(words)) {
    const cards = session.steps.slice(offset, offset + group.length);
    const questions = session.steps.slice(offset + group.length, offset + group.length * 2);
    assert.deepEqual(cards.map((step) => step.kind === 'study' && step.word.id), group.map(({ id }) => id));
    const ids = questions.map((step) => step.kind === 'word' && step.word.id);
    assert.deepEqual(new Set(ids), new Set(group.map(({ id }) => id)));
    if (group.length > 1) assert.notDeepEqual(ids, group.map(({ id }) => id));
    offset += group.length * 2;
  }
  assert.deepEqual(progress(start()), { label: '새 단어', current: 1, total: 10 });
});

test('보기는 뜻이 다른 4개이고 정답은 하나다', () => {
  const duplicate = { ...words[0], id: 'duplicate', meaning: ' 뜻 0 ' };
  const options = wordOptions(words[0], [words[0], duplicate, words[1]], words, () => 0.3);
  assert.equal(options.length, 4);
  assert.equal(new Set(options.map((option) => option.trim().toLowerCase())).size, 4);
  assert.equal(options.filter((option) => option === words[0].meaning).length, 1);
});

test('같은 난수가 계속 나와도 섞을 수 있는 타일은 정답 순서를 피한다', () => {
  const edge = { ...sentence, arrangement: { firstWord: 'I', tiles: answerTiles(sentence) } };
  let calls = 0;
  const shuffled = shuffleTiles(edge, () => { calls++; return 0.99; });
  assert.equal(calls, 4);
  assert.notDeepEqual(shuffled.map(({ text }) => text), answerTiles(edge));
  assert.deepEqual(shuffled.map(({ text }) => text).sort(), answerTiles(edge).sort());

  let index = 0;
  const random = () => [0, 0.99, 0.99, 0.99][index++ % 4];
  const session = createSession(sample, random);
  const first = session.steps.find((step) => step.kind === 'sentence')!;
  const others = session.retries.get(sentence.id)!;
  for (const attempt of [first, ...others]) {
    assert.equal(attempt.kind, 'sentence');
    assert.notDeepEqual(attempt.tiles.map(({ text }) => text), answerTiles(sentence));
  }
});

test('타일이 하나이거나 모두 같은 글자면 무한 반복하지 않는다', () => {
  let calls = 0;
  const random = () => {
    assert(++calls < 4);
    return 0.2;
  };
  for (const tiles of [['go'], ['go', 'go', 'go']]) {
    const question = { ...sentence, english: 'I ' + tiles.join(' ') + '.', arrangement: { firstWord: 'I', tiles } };
    const shuffled = shuffleTiles(question, random);
    assert.deepEqual(shuffled.map(({ text }) => text), tiles);
    assert.equal(new Set(shuffled.map(({ id }) => id)).size, tiles.length);
  }
});

test('같은 글자의 타일도 하나씩 고르고 뺄 수 있으며 전부 배열해야 확인할 수 있다', () => {
  const repeated = { ...sentence, english: 'I really really like apples.',
    arrangement: { firstWord: 'I', tiles: ['apples', 'like', 'really', 'really'] } };
  let state = start({ ...sample, sentences: [repeated] });
  while (state.queue[state.index].kind !== 'sentence') {
    const step = state.queue[state.index];
    if (step.kind === 'word') state = active(apply(fill(state, true), { type: 'confirm' }));
    state = active(apply(state, { type: 'next' }));
  }
  const question = questionAt(state);
  assert.equal(question.kind, 'sentence');
  const [one, two] = question.tiles.filter(({ text }) => text === 'really');
  state = active(apply(state, { type: 'tile', id: one.id }));
  state = active(apply(state, { type: 'tile', id: two.id }));
  assert.deepEqual(state.selected, [one.id, two.id]);
  assert.equal(canConfirm(state), false);
  assert.equal(apply(state, { type: 'confirm' }), state);
  state = active(apply(state, { type: 'tile', id: one.id }));
  assert.deepEqual(state.selected, [two.id]);
  state = active(apply(state, { type: 'tile', id: one.id }));
  for (const word of ['like', 'apples']) {
    state = active(apply(state, { type: 'tile', id: question.tiles.find(({ text }) => text === word)!.id }));
  }
  assert.equal(canConfirm(state), true);
  assert.equal(active(apply(state, { type: 'confirm' })).feedback, true);
});

test('답변을 잠그고 같은 확인이나 이전 단계의 다음을 다시 처리하지 않는다', () => {
  let state = start();
  for (let i = 0; i < 5; i++) state = active(apply(state, { type: 'next' }));
  const key = stepKey(state);
  const confirm: Action = { type: 'confirm', key };
  const next: Action = { type: 'next', key };
  assert.equal(learningReducer(state, next), state);
  state = active(learningReducer(fill(state, true), confirm));
  const question = questionAt(state);
  assert.equal(question.kind, 'word');
  assert.equal(learningReducer(state, confirm), state);
  assert.equal(apply(state, { type: 'choose', value: question.options[0] }), state);
  assert.equal(state.initial.length, 1);
  state = active(learningReducer(state, next));
  assert.equal(learningReducer(state, next), state);
  assert.equal(learningReducer(state, confirm), state);
});

test('처음 틀린 문제만 다시 내고, 다시 틀린 문제는 한 번 더 낸다', () => {
  const firstWrong = words[0].id;
  const { state, attempts } = finish(start(), (id, round) =>
    id === firstWrong ? round > 0 : id !== sentence.id);
  assert.deepEqual(attempts.filter(({ round }) => round > 0), [
    { id: firstWrong, round: 1 }, { id: sentence.id, round: 1 }, { id: sentence.id, round: 2 },
  ]);
  const summary = summarize(state);
  assert.equal(summary.total, 6);
  assert.equal(summary.accuracy, 67);
  assert.deepEqual(summary.wrong.map(questionId), [firstWrong, sentence.id]);
  assert.deepEqual(summary.stillWrong.map(questionId), [sentence.id]);
});

test('다시 풀어서 맞혀도 처음 정답률은 그대로다', () => {
  const { state, attempts } = finish(start(), (id, round) => id !== sentence.id || round === 2);
  assert.equal(attempts.length, 8);
  const summary = summarize(state);
  assert.equal(summary.total, 6);
  assert.equal(summary.accuracy, 83);
  assert.deepEqual(summary.wrong.map(questionId), [sentence.id]);
  assert.deepEqual(summary.stillWrong, []);
});

test('모두 맞히면 마무리를 건너뛰고 다시 시작할 때 기록을 비운다', () => {
  const { state, attempts } = finish(start(), () => true);
  assert(attempts.every(({ round }) => round === 0));
  assert.deepEqual(summarize(state), { total: 6, accuracy: 100, wrong: [], stillWrong: [] });
  const restarted = active(learningReducer(learningReducer(state, { type: 'home' }),
    { type: 'start', session: createSession(sample, constant) }));
  assert.equal(restarted.index, 0);
  assert.equal(restarted.round, 0);
  assert.deepEqual(restarted.initial, []);
  assert.deepEqual(restarted.repeated, []);
  assert.deepEqual(restarted.selected, []);
  assert.equal(restarted.feedback, null);
  assert.equal(learningReducer(restarted, { type: 'home' }), home);
});

test('실제 1강을 내보내고 새 문장 형태 설명부터 완료까지 진행한다', async (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const temporary = await mkdtemp(join(root, 'test', 'learning-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const result = validateLessons(await loadLessons(root));
  assert.deepEqual(result.errors, []);
  assert((await exportContent(temporary, result)).count >= 1);
  const exported = JSON.parse(await readFile(join(temporary, 'dist', 'content.json'), 'utf8')) as { lessons: Lesson[] };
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
  assert.equal(summarize(resultOfLesson.state).total, lesson.words.length + lesson.sentences.length);
  assert.deepEqual(summarize(resultOfLesson.state).wrong.map(questionId), [lastSentence.id]);
  assert.deepEqual(summarize(resultOfLesson.state).stillWrong, []);
});
