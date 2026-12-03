import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { hashItem, itemGroups, validateLessons } from '../scripts/content.js';

const cli = fileURLToPath(new URL('../scripts/cli.js', import.meta.url));
const fixture = JSON.parse(await readFile(new URL('../content/lessons/01.json', import.meta.url), 'utf8'));
const groups = Object.keys(itemGroups);
const items = (lesson) => groups.flatMap((group) => lesson[group]);
const label = (number) => String(number).padStart(2, '0');
const file = (lesson) => 'content/lessons/' + label(lesson.number) + '.json';

function validate(...lessons) {
  return validateLessons(lessons.map((lesson) => ({ file: file(lesson), lesson })));
}

function refresh(item) {
  item.review.sha256 = hashItem(item);
}

function assertErrors(result, ...expected) {
  for (const pattern of expected) assert.match(result.errors.join('\n'), pattern);
}

function updateSentence(sentence, english, ...tiles) {
  sentence.english = english;
  sentence.arrangement = { firstWord: english.split(' ')[0], tiles };
  refresh(sentence);
}

function makeLesson(number = 1, status = 'reviewed') {
  const lesson = structuredClone(fixture);
  lesson.number = number;
  if (number !== 1) {
    // 뒤 강의도 1강의 기능어를 사용하고 새 단어와 문장을 추가한다.
    const move = (id) => id.replace(/^L01-/, 'L' + label(number) + '-');
    lesson.title = number + '강';
    lesson.functionWords = [];
    const replacements = new Map();
    for (const word of lesson.words) {
      const extra = ['next', 'later'][number - 2];
      replacements.set(word.english, extra + word.english);
      word.english = replacements.get(word.english);
      word.meaning = extra + ' ' + word.meaning;
    }
    const substitute = (text) => text.replace(/[a-z]+/gi, (word) => replacements.get(word) ?? word);
    for (const sentence of lesson.sentences) {
      sentence.english = substitute(sentence.english);
      sentence.patternId = move(sentence.patternId);
      sentence.arrangement.tiles = sentence.arrangement.tiles.map(substitute);
    }
    for (const explanation of lesson.explanations) {
      explanation.sentenceId = move(explanation.sentenceId);
    }
    for (const source of lesson.sources) source.id = move(source.id);
    for (const item of items(lesson)) {
      item.id = move(item.id);
      item.review.sourceIds = item.review.sourceIds.map(move);
      refresh(item);
    }
  }
  for (const item of items(lesson)) item.status = status;
  return lesson;
}

async function workspace(t, ...lessons) {
  const root = await mkdtemp(fileURLToPath(new URL('./tmp-', import.meta.url)));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'content', 'lessons'), { recursive: true });
  for (const lesson of lessons) await writeFile(join(root, file(lesson)), JSON.stringify(lesson));
  return root;
}

function run(root, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

async function withOldExport(root) {
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'dist', 'content.json'), '{}');
}

test('원본 1강과 상태 집계가 유효하며 검수 기록 없는 초안도 허용한다', async (t) => {
  const lesson = makeLesson();
  assert.deepEqual(validate(lesson).errors, []);
  assert.deepEqual(validate(lesson).counts, { draft: 0, reviewed: 34, approved: 0 });
  lesson.words[0].status = 'draft';
  delete lesson.words[0].review;
  const root = await workspace(t, lesson);
  const path = join(root, file(lesson));
  const before = await readFile(path, 'utf8');

  const check = run(root, 'check');
  assert.equal(check.status, 0);
  assert.match(check.stdout, /draft 1개 · reviewed 33개 · approved 0개/);
  const hash = run(root, 'hash', 'L01-W01');
  assert.equal(hash.status, 0);
  assert.equal(hash.stdout, hashItem(lesson.words[0]) + '\n');
  assert.equal(await readFile(path, 'utf8'), before);
  await assert.rejects(stat(join(root, 'dist')), { code: 'ENOENT' });
});

test('1. JSON 문법과 다른 파일의 오류를 모두 출력하고 실패한다', async (t) => {
  const lesson = makeLesson();
  delete lesson.words[0].partOfSpeech;
  lesson.words[0].meaning = ' \t ';
  lesson.words[0].meen = '학생';
  lesson.words[1].english = 123;
  const root = await workspace(t, lesson);
  await writeFile(join(root, 'content/lessons/02.json'), '{');

  const result = run(root, 'check');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /02\.json · \(강의\) · JSON 문법/);
  assert.match(result.stderr, /01\.json · L01-W01 · 필수 필드 누락 partOfSpeech/);
  assert.match(result.stderr, /L01-W01 · meaning.*비어 있지 않은 문자열/);
  assert.match(result.stderr, /L01-W01 · 모르는 필드 meen/);
  assert.match(result.stderr, /L01-W02 · english.*문자열/);
});

test('1. ID 형식, 중복 ID, 파일명, 강의 번호 중복과 누락을 검사한다', () => {
  const first = makeLesson();
  first.words[1].id = first.words[0].id;
  first.words[2].id = 'L02-W3';
  const second = makeLesson(2);
  assertErrors(validateLessons([
    { file: file(first), lesson: first },
    { file: 'content/lessons/03.json', lesson: second },
    { file: 'content/lessons/02.json', lesson: second },
    { file: 'content/lessons/04.json', lesson: { ...makeLesson(3), number: 4 } },
  ]), /L01-W01 · ID 중복/, /L02-W3 · 항목 ID 형식/, /03\.json · L02 · 파일명/, /L02 · 강의 번호 중복/, /03\.json · L03 · 강의 번호가 빠졌습니다/);
});

test('1. 강의 파일이 없으면 검사에 실패한다', async (t) => {
  const root = await workspace(t);
  const result = run(root, 'check');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /강의 JSON 파일이 없습니다/);
});

test('2. 단어와 문장 개수, 최소 문장 형태 수, 미사용 형태, 설명 개수를 검사한다', () => {
  const lesson = makeLesson();
  lesson.words.pop();
  lesson.sentences.splice(4);
  lesson.explanations[1].sentenceId = lesson.explanations[0].sentenceId;
  assertErrors(validate(lesson), /words 항목은 정확히 15개/, /sentences 항목은 정확히 8개/,
    /L01-P03 · 어떤 문장에서도 사용하지 않는/, /L01-S01 · .*2개입니다/, /L01-S02 · .*0개입니다/);
  lesson.patterns = [];
  assertErrors(validate(lesson), /patterns 항목이 1개 이상/);
});

test('3. 강의 사이의 단어, 뜻, 문장 중복을 공백과 대소문자를 무시하고 검사한다', () => {
  const earlier = makeLesson();
  const later = makeLesson(2);
  later.words[0].english = ' STUDENT ';
  later.words[0].meaning = ' 학생 ';
  later.sentences[0].english = ' I AM A STUDENT. ';
  assertErrors(validate(earlier, later), /L02-W01 · 단어 중복/, /L02-W01 · 단어 뜻 중복/, /L02-S01 · 문장 중복/);
});

test('4. 앞 강의의 단어와 기능어를 허용하고 뒤 강의 단어와 부분 일치를 거부한다', () => {
  const earlier = makeLesson();
  const later = makeLesson(2);
  updateSentence(later.sentences[0], 'I am a teacher.', 'teacher', 'a', 'am');
  assert.deepEqual(validate(later, earlier).errors, []);
  updateSentence(earlier.sentences[0], 'I am a nextstudent.', 'nextstudent', 'a', 'am');
  updateSentence(earlier.sentences[6], 'This is a pencil.', 'pencil', 'a', 'is');
  assertErrors(validate(earlier, later), /L01-S01 · 아직 배우지 않은 단어 nextstudent/,
    /L01-S07 · 아직 배우지 않은 단어 pencil/);
});

test('5. 문장 부호와 고정 첫 단어, 타일 누락·추가·부호·순서를 검사한다', () => {
  const lesson = makeLesson();
  lesson.sentences[0].arrangement.tiles.pop();
  lesson.sentences[1].arrangement.tiles.push('an');
  updateSentence(lesson.sentences[2], 'You are a writer.', 'are', 'a', 'writer');
  lesson.sentences[3].arrangement.firstWord = 'This';
  lesson.sentences[4].arrangement.tiles[0] += '.';
  updateSentence(lesson.sentences[5], 'This is my wallet!', 'wallet', 'my', 'is');
  updateSentence(lesson.sentences[6], 'This, is a camera.', 'camera', 'a', 'is');
  assertErrors(validate(lesson), /L01-S01 · 타일의 단어 또는 개수/, /L01-S02 · 타일의 단어 또는 개수/,
    /L01-S03 · 타일 순서가 정답/, /L01-S04 · 고정 첫 단어/, /L01-S05 · arrangement.tiles\[0\].*문장부호/,
    /L01-S06 · 문장은 단어와 끝 문장부호/, /L01-S07 · 문장은 단어와 끝 문장부호/);
});

test('5. 물음표로 끝나는 질문 문장을 허용하고 느낌표·쉼표·아포스트로피를 거부한다', () => {
  const validLesson = makeLesson();
  updateSentence(validLesson.sentences[5], 'Is this my wallet?', 'wallet', 'my', 'this');
  assert.deepEqual(validate(validLesson).errors, []);

  const invalidLesson = makeLesson();
  updateSentence(invalidLesson.sentences[0], 'I am a student!', 'student', 'a', 'am');
  updateSentence(invalidLesson.sentences[1], 'I, am an actor.', 'actor', 'an', 'am');
  updateSentence(invalidLesson.sentences[2], "You're a writer.", 'writer', 'a');
  assertErrors(validate(invalidLesson),
    /L01-S01 · 문장은 단어와 끝 문장부호/,
    /L01-S02 · 문장은 단어와 끝 문장부호/,
    /L01-S03 · 문장은 단어와 끝 문장부호/);
});

test('5. 정답에 반복된 단어는 타일의 정확한 반복 횟수로 검사한다', () => {
  const lesson = makeLesson();
  lesson.functionWords.push('have', 'very', 'big');
  const sentence = lesson.sentences[0];
  updateSentence(sentence, 'I have a very very big bag.', 'bag', 'very', 'big', 'very', 'a', 'have');
  assert.deepEqual(validate(lesson).errors, []);
  sentence.arrangement.tiles[1] = 'big';
  refresh(sentence);
  assertErrors(validate(lesson), /L01-S01 · 타일의 단어 또는 개수/);
});

test('6. 참조가 실제로 존재하는지, 검수 자료가 하나 이상인지 검사한다', () => {
  const lesson = makeLesson();
  lesson.sentences[0].patternId = 'L01-P99';
  lesson.explanations[0].sentenceId = 'L01-S99';
  lesson.words[0].review.sourceIds = ['L01-R-G99'];
  lesson.words[1].status = 'approved';
  lesson.words[1].review.sourceIds = [];
  assertErrors(validate(lesson), /L01-S01 · 없는 문장 형태 참조 L01-P99/,
    /L01-E01 · 없는 문장 참조 L01-S99/, /L01-W01 · 없는 자료 참조 L01-R-G99/,
    /L01-W02 · review.sourceIds 항목이 1개 이상/);
});

test('6. 자료 URL과 윤년을 포함한 실제 날짜를 검사한다', () => {
  const lesson = makeLesson();
  lesson.sources[0].checkedOn = '2024-02-29';
  assert.deepEqual(validate(lesson).errors, []);
  lesson.sources[0].checkedOn = '2026-04-31';
  lesson.sources[1].url = 'http://example.test';
  lesson.words[0].review.reviewedOn = '2026-02-29';
  assertErrors(validate(lesson), /L01-R-W01 · checkedOn에 실제 날짜/,
    /L01-R-W02 · url에 올바른 HTTPS/, /L01-W01 · review.reviewedOn에 실제 날짜/);
});

test('7. 검수 기록 누락, 같은 모델, 검수 후 내용 변경을 검사한다', () => {
  const lesson = makeLesson();
  delete lesson.patterns[0].review;
  lesson.words[0].status = 'approved';
  delete lesson.words[0].review.changes;
  lesson.words[1].review.reviewModel = ' GEMINI-4-NEON-MEDIUM ';
  lesson.explanations[0].text += ' 설명을 덧붙입니다.';
  assertErrors(validate(lesson), /L01-P01 · review은\(는\) 객체/,
    /L01-W01 · 필수 필드 누락 review.changes/, /L01-W02 · 초안 AI와 검수 AI가 같습니다/,
    /L01-E01 · 검수 해시가 현재 내용과 다릅니다/);
});

test('7. 해시는 객체 키 순서와 검수 정보에 독립적이고 배열 순서에는 민감하다', () => {
  const original = makeLesson().sentences[0];
  const reordered = Object.fromEntries(Object.entries(original).reverse());
  reordered.arrangement = { tiles: original.arrangement.tiles, firstWord: original.arrangement.firstWord };
  reordered.status = 'approved';
  delete reordered.review;
  assert.equal(hashItem(reordered), original.review.sha256);
  reordered.arrangement.tiles = [...original.arrangement.tiles].reverse();
  assert.notEqual(hashItem(reordered), original.review.sha256);
});

test('8. 공개 제목, 설명, 단어, 뜻과 문장의 금지 표현을 검사한다', () => {
  const lesson = makeLesson();
  lesson.title = 'ToEiC';
  lesson.patterns[0].description = '토익';
  lesson.words[0].english = 'TOEIC';
  lesson.words[1].meaning = '토익';
  lesson.sentences[0].english = 'I am a TOEIC student.';
  lesson.sentences[1].meaning = '토익';
  lesson.explanations[0].text = 'toeic';
  assertErrors(validate(lesson), /title에 금지된 표현/, /L01-P01 · description에 금지된 표현/,
    /L01-W01 · english에 금지된 표현/, /L01-W02 · meaning에 금지된 표현/,
    /L01-S01 · english에 금지된 표현/, /L01-S02 · meaning에 금지된 표현/, /L01-E01 · text에 금지된 표현/);
});

test('내보내기에 모두 승인된 강의를 넣고 내부 정보를 뺀다', async (t) => {
  const first = makeLesson(1, 'approved');
  const second = makeLesson(2, 'approved');
  const root = await workspace(t, first, second);

  const result = run(root, 'export');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /2개 강의/);
  const output = JSON.parse(await readFile(join(root, 'dist', 'content.json'), 'utf8'));
  assert.deepEqual(output.lessons, [first, second].map(({ sources, ...lesson }) => {
    for (const group of groups) {
      lesson[group] = lesson[group].map(({ status, review, ...item }) => item);
    }
    return lesson;
  }));
});

test('내보내기는 일부만 승인된 강의와 뒤 강의를 통째로 제외한다', async (t) => {
  const first = makeLesson(1, 'approved');
  const second = makeLesson(2, 'approved');
  const third = makeLesson(3, 'approved');
  second.words[0].status = 'reviewed';
  const root = await workspace(t, first, second, third);
  const result = run(root, 'export');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /02\.json.*L02-W01\(reviewed\)/);
  assert.match(result.stdout, /03\.json.*앞선 2강/);
  const output = JSON.parse(await readFile(join(root, 'dist', 'content.json'), 'utf8'));
  assert.deepEqual(output.lessons.map(({ number }) => number), [1]);
});

test('첫 강의가 승인되지 않으면 뒤 강의도 미출력하고 예전 결과를 삭제한다', async (t) => {
  const first = makeLesson();
  const second = makeLesson(2, 'approved');
  const root = await workspace(t, first, second);
  await withOldExport(root);

  const result = run(root, 'export');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /02\.json.*앞선 1강/);
  assert.match(result.stdout, /내보낼 강의가 없습니다/);
  await assert.rejects(stat(join(root, 'dist', 'content.json')), { code: 'ENOENT' });
});

test('검사를 통과한 승인 강의가 있어도 다른 강의 검사에 실패하면 예전 결과를 삭제한다', async (t) => {
  const first = makeLesson(1, 'approved');
  const second = makeLesson(2);
  second.words[0].meaning = '';
  const root = await workspace(t, first, second);
  await withOldExport(root);

  const result = run(root, 'export');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /02\.json · L02-W01 · meaning/);
  await assert.rejects(stat(join(root, 'dist', 'content.json')), { code: 'ENOENT' });
});
