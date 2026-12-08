import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  exampleContainsHeadword,
  hashItem,
  itemGroups,
  loadAllContent,
  loadPrivateContent,
  validateAllContent,
  validateLessons,
} from '../scripts/content.js';

const cli = fileURLToPath(new URL('../scripts/cli.js', import.meta.url));
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const privateFixtureDir = fileURLToPath(new URL('./fixtures/content-private', import.meta.url));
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

// --- Phase 1b: 다유형 비공개 콘텐츠 검사 및 분할 내보내기 ---

function runWithEnv(root, envOverrides, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...envOverrides },
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

async function copyPrivateFixture(t) {
  const dir = await mkdtemp(fileURLToPath(new URL('./tmp-private-', import.meta.url)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(privateFixtureDir, dir, { recursive: true });
  return dir;
}

function collectJsonFiles(dir) {
  return (async function walk(current) {
    const entries = await readdir(current, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) files.push(...(await walk(full)));
      else if (entry.name.endsWith('.json')) files.push(full);
    }
    return files;
  })(dir);
}

function findForbiddenKeys(value, forbiddenKeys, path = '') {
  const hits = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      hits.push(...findForbiddenKeys(item, forbiddenKeys, path + '[' + index + ']'));
    });
  } else if (value !== null && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      const next = path ? path + '.' + key : key;
      if (forbiddenKeys.has(key)) hits.push(next);
      hits.push(...findForbiddenKeys(nested, forbiddenKeys, next));
    }
  }
  return hits;
}

function refreshPrivateItems(data) {
  for (const listKey of ['words', 'lessonCards', 'questions']) {
    if (!Array.isArray(data?.[listKey])) continue;
    for (const item of data[listKey]) {
      if (item?.review && typeof item.review === 'object') {
        item.review.sha256 = hashItem(item);
      }
    }
  }
}

async function loadClonedPrivateFixture() {
  return loadPrivateContent(privateFixtureDir);
}

test('Phase 1b: 비공개 fixture 전체가 EB_CONTENT_DIR로 검사·해시 통과하고 유형별 상태를 출력한다', async () => {
  const loaded = await loadAllContent(repoRoot, { EB_CONTENT_DIR: privateFixtureDir });
  const result = validateAllContent(loaded.lessonFiles, loaded.privateData);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.audioCheck.skipped, true);

  const check = runWithEnv(repoRoot, { EB_CONTENT_DIR: privateFixtureDir }, 'check');
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /lessons: draft 0개 · reviewed 0개 · approved 680개/);
  assert.match(check.stdout, /vocab: draft 0개 · reviewed 0개 · approved 2개/);
  assert.match(check.stdout, /grammar: draft 0개 · reviewed 0개 · approved 10개/);
  assert.match(check.stdout, /reading_p6: draft 0개 · reviewed 0개 · approved 8개/);
  assert.match(check.stdout, /reading_p7: draft 0개 · reviewed 0개 · approved 8개/);
  assert.match(check.stdout, /listening_p1: draft 0개 · reviewed 0개 · approved 1개/);
  assert.match(check.stdout, /listening_p2: draft 0개 · reviewed 0개 · approved 3개/);
  assert.match(check.stdout, /listening_p3: draft 0개 · reviewed 0개 · approved 3개/);
  assert.match(check.stdout, /listening_p4: draft 0개 · reviewed 0개 · approved 3개/);
  assert.match(check.stdout, /exams: draft 0개 · reviewed 0개 · approved 7개/);
  assert.match(check.stdout, /오디오 검사 건너뜀/);
  assert.match(check.stdout, /검사 통과/);

  const hash = runWithEnv(repoRoot, { EB_CONTENT_DIR: privateFixtureDir }, 'hash', 'V001-W01');
  assert.equal(hash.status, 0, hash.stderr);
  assert.match(hash.stdout, /^[0-9a-f]{64}\n$/);
});

test('Phase 1b: EB_CONTENT_DIR이 없거나 비어 있어도 1~20강만으로 check와 export가 동작한다', async (t) => {
  const root = await workspace(t, makeLesson(1, 'approved'));
  const missingDir = join(root, 'does-not-exist');
  const emptyDir = await mkdtemp(fileURLToPath(new URL('./tmp-empty-', import.meta.url)));
  t.after(() => rm(emptyDir, { recursive: true, force: true }));

  for (const dir of [missingDir, emptyDir]) {
    const check = runWithEnv(root, { EB_CONTENT_DIR: dir }, 'check');
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /vocab: draft 0개 · reviewed 0개 · approved 0개/);
    assert.match(check.stdout, /검사 통과/);

    const exp = runWithEnv(root, { EB_CONTENT_DIR: dir }, 'export');
    assert.equal(exp.status, 0, exp.stderr);
    const workerIndex = JSON.parse(await readFile(join(root, 'dist', 'worker-index.json'), 'utf8'));
    assert.equal(workerIndex.lessons.length, 1);
    assert.deepEqual(workerIndex.vocab, []);
    const manifest = JSON.parse(await readFile(join(root, 'build', 'content', 'manifest.json'), 'utf8'));
    assert.equal(manifest.version, 1);
  }
});

test('Phase 1b 실패: ID 형식 오류, 파일명 불일치, 공개·비공개 전역 ID 중복을 거부한다', async () => {
  const lessonFiles = [{ file: file(makeLesson(1, 'approved')), lesson: makeLesson(1, 'approved') }];
  const priv = await loadClonedPrivateFixture();

  priv.groups.vocab[0].data.words[0].id = 'V001-W00';
  priv.groups.grammar[0].data.lessonCards[0].id = 'L01-W01';
  priv.groups.reading_p6[0].data.questions[0].id = 'R6-001-Q0';
  priv.groups.listening_p1[0].file = 'listening/part1/L1-999.json';
  priv.groups.exams[0].data.questions[0].id = 'M01-Q001';

  const result = validateAllContent(lessonFiles, priv);
  assertErrors(
    result,
    /V001-W00 · 단어 ID 형식/,
    /L01-W01 · ID 중복/,
    /R6-001-Q0 · 독해 문항 ID 형식/,
    /L1-001 · 파일명과 setId/,
    /M01-Q001 · 모의고사 문항 ID 형식/,
  );
});

test('Phase 1b 실패: status/review 형식 오류와 SHA-256 불일치를 거부하고 review 없는 draft는 허용한다', async () => {
  const lessonFiles = [{ file: file(makeLesson(1, 'approved')), lesson: makeLesson(1, 'approved') }];
  const priv = await loadClonedPrivateFixture();

  const vocabWord = priv.groups.vocab[0].data.words[1];
  vocabWord.status = 'draft';
  delete vocabWord.review;
  assert.deepEqual(validateAllContent(lessonFiles, priv).errors, []);

  priv.groups.vocab[0].data.words[0].reviewMode = 'invalid-mode';
  priv.groups.grammar[0].data.questions[0].status = 'unknown';
  priv.groups.grammar[0].data.questions[1].review.reviewModel = 'DUMMY-DRAFT-MODEL';
  priv.groups.reading_p7[0].data.questions[0].explanation += ' 수정됨';
  delete priv.groups.listening_p4[0].data.questions[0].review;

  const result = validateAllContent(lessonFiles, priv);
  assertErrors(
    result,
    /V001-W01 · reviewMode/,
    /G01-Q01 · status는 draft, reviewed, approved/,
    /G01-Q02 · 초안 AI와 검수 AI가 같습니다/,
    /R7-001-Q01 · 검수 해시가 현재 내용과 다릅니다/,
    /L4-001-Q01 · review은\(는\) 객체/,
  );
});

test('Phase 1b 실패: 금지어(/toeic|토익/i)는 sources.url만 예외이고 나머지 모든 필드에서 거부한다', async () => {
  const lessonFiles = [{ file: file(makeLesson(1, 'approved')), lesson: makeLesson(1, 'approved') }];
  const priv = await loadClonedPrivateFixture();

  priv.groups.vocab[0].data.sources[0].title = '토익 어휘집';
  priv.groups.grammar[0].data.questions[0].stem = 'The TOEIC test has _____ here.';
  priv.groups.reading_p7[0].data.passages[0].body = 'Dummy 토익 body.';
  priv.groups.listening_p3[0].data.script[0].text = 'Welcome to Toeic dummy.';
  priv.groups.exams[0].data.title = '가짜 토익 시험';
  refreshPrivateItems(priv.groups.grammar[0].data);

  const result = validateAllContent(lessonFiles, priv);
  assertErrors(
    result,
    /V001-R-01 · title에 금지된 표현/,
    /G01-Q01 · stem에 금지된 표현/,
    /passages\[0\]\.body에 금지된 표현/,
    /script\[0\]\.text에 금지된 표현/,
    /M00-half\.json · \(모의고사\) · title에 금지된 표현/,
  );
  assert.doesNotMatch(result.errors.join('\n'), /url.*금지된 표현/);
});

test('Phase 1b 실패: 객관식 보기 수(Part 2는 3개, 나머지 4개), answerIndex 범위, 보기 중복을 검사한다', async () => {
  const lessonFiles = [{ file: file(makeLesson(1, 'approved')), lesson: makeLesson(1, 'approved') }];
  const priv = await loadClonedPrivateFixture();

  priv.groups.listening_p2[0].data.questions[0].options.push('extra4');
  priv.groups.listening_p2[0].data.questions[1].answerIndex = 3;
  priv.groups.grammar[0].data.questions[0].options.pop();
  priv.groups.grammar[0].data.questions[1].answerIndex = 4;
  priv.groups.reading_p7[0].data.questions[0].options = ['Same Opt', '  same   opt ', 'optC', 'optD'];
  refreshPrivateItems(priv.groups.listening_p2[0].data);
  refreshPrivateItems(priv.groups.grammar[0].data);
  refreshPrivateItems(priv.groups.reading_p7[0].data);

  const result = validateAllContent(lessonFiles, priv);
  assertErrors(
    result,
    /L2-001-Q01 · options 항목은 정확히 3개/,
    /L2-001-Q02 · answerIndex는 0~2/,
    /G01-Q01 · options 항목은 정확히 4개/,
    /G01-Q02 · answerIndex는 0~3/,
    /R7-001-Q01 · 보기 중복: options\[1\]/,
  );
});

test('Phase 1b 실패: 문법 빈칸(_____)이 0개·2개·잘못된 길이면 거부한다', async () => {
  const lessonFiles = [{ file: file(makeLesson(1, 'approved')), lesson: makeLesson(1, 'approved') }];
  const priv = await loadClonedPrivateFixture();

  priv.groups.grammar[0].data.questions[0].stem = 'Dummy sentence with no blank at all.';
  priv.groups.grammar[0].data.questions[1].stem = 'Dummy _____ and _____ two blanks.';
  priv.groups.grammar[0].data.questions[2].stem = 'Dummy ___ short blank.';
  refreshPrivateItems(priv.groups.grammar[0].data);

  const result = validateAllContent(lessonFiles, priv);
  assertErrors(
    result,
    /G01-Q01 · 문법 빈칸\(_____\)은 정확히 1개/,
    /G01-Q02 · 문법 빈칸\(_____\)은 정확히 1개/,
    /G01-Q03 · 문법 빈칸\(_____\)은 정확히 1개/,
  );
});

test('Phase 1b 실패: Part 6 본문 [1]~[4] 표식과 문항 수 불일치를 거부한다', async () => {
  const lessonFiles = [{ file: file(makeLesson(1, 'approved')), lesson: makeLesson(1, 'approved') }];
  const priv = await loadClonedPrivateFixture();

  priv.groups.reading_p6[0].data.passages[0].body = 'Dummy [1] and [2] and [2] and [5].';
  priv.groups.reading_p6[0].data.questions.pop();
  priv.groups.reading_p6[0].data.questions[1].blankNumber = 1;
  refreshPrivateItems(priv.groups.reading_p6[0].data);

  const result = validateAllContent(lessonFiles, priv);
  assertErrors(
    result,
    /Part 6 본문에 \[1\]~\[4\] 외의 표식/,
    /Part 6 본문에 \[2\] 표식이 정확히 1개/,
    /Part 6 본문에 \[3\] 표식이 정확히 1개/,
    /Part 6 본문에 \[4\] 표식이 정확히 1개/,
    /Part 6 본문 표식\(\[1\]~\[4\]\)과 문항 수가 일치하지 않습니다/,
    /R6-001-Q02 · Part 6 blankNumber 중복: 1/,
  );
});

test('Phase 1b 경고: 정답 위치 분포가 파일 단위 15~35% 밖이면 오류 없이 경고를 낸다', async () => {
  const lessonFiles = [{ file: file(makeLesson(1, 'approved')), lesson: makeLesson(1, 'approved') }];
  const priv = await loadClonedPrivateFixture();

  for (const q of priv.groups.grammar[0].data.questions) q.answerIndex = 0;
  priv.groups.listening_p2[0].data.questions[2].answerIndex = 0;
  refreshPrivateItems(priv.groups.grammar[0].data);
  refreshPrivateItems(priv.groups.listening_p2[0].data);

  const result = validateAllContent(lessonFiles, priv);
  assert.deepEqual(result.errors, []);
  assert.match(result.warnings.join('\n'), /G01\.json · \(정답 편향\)/);
  assert.match(result.warnings.join('\n'), /L2-001\.json · \(정답 편향\)/);
});

test('Phase 1b 실패: 단어 팩 표제어 중복, 기존 1~20강 중복(legacyWordId 검증), 예문 표제어 포함과 vocabRefs를 검사한다', async () => {
  const lessonFiles = [{ file: file(makeLesson(1, 'approved')), lesson: makeLesson(1, 'approved') }];
  const priv = await loadClonedPrivateFixture();

  assert.equal(exampleContainsHeadword('We planned the meeting carefully.', 'plan'), true);
  assert.equal(exampleContainsHeadword('She went to the office early.', 'go'), true);
  assert.equal(exampleContainsHeadword('The team checked the report.', 'schedule'), false);

  // 1) 기존 1강 단어 'student'에 legacyWordId 누락
  priv.groups.vocab[0].data.words[0].legacyWordId = null;
  // 2) 새 단어 'sample'에 엉뚱한 legacyWordId 지정 + 예문에 표제어 누락
  priv.groups.vocab[0].data.words[1].legacyWordId = 'L01-W02';
  priv.groups.vocab[0].data.words[1].example.en = 'We checked two items in this dummy test.';
  // 3) 같은 팩 내 표제어 중복 + 없는 vocabRefs 참조
  const dupWord = structuredClone(priv.groups.vocab[0].data.words[1]);
  dupWord.id = 'V001-W03';
  dupWord.audioKey = 'vocab/V001-W03.mp3';
  dupWord.meaning = '다른 가짜 뜻';
  dupWord.legacyWordId = null;
  dupWord.example.en = 'We checked one sample in this dummy test.';
  priv.groups.vocab[0].data.words.push(dupWord);
  priv.groups.grammar[0].data.questions[0].vocabRefs = ['V999-W99'];
  refreshPrivateItems(priv.groups.vocab[0].data);
  refreshPrivateItems(priv.groups.grammar[0].data);

  const result = validateAllContent(lessonFiles, priv);
  assertErrors(
    result,
    /V001-W01 · 기존 1~20강 단어와 중복.*L01-W01/,
    /V001-W02 · legacyWordId\(L01-W02\)가 다른 기존 단어/,
    /V001-W02 · example\.en에 표제어\(sample\)가 포함/,
    /V001-W03 · 표제어 중복/,
    /G01-Q01 · 없는 단어 참조 vocabRefs: V999-W99/,
  );
});

test('Phase 1b 실패: 듣기 audioKey 형식, script 화자·억양 형식, Part 1 imageKey/sceneChecklist를 검사한다', async () => {
  const lessonFiles = [{ file: file(makeLesson(1, 'approved')), lesson: makeLesson(1, 'approved') }];
  const priv = await loadClonedPrivateFixture();

  priv.groups.listening_p1[0].data.audioKey = '../evil.mp3';
  priv.groups.listening_p1[0].data.imageKey = 'bad/path.jpg';
  priv.groups.listening_p1[0].data.sceneChecklist = [];
  priv.groups.listening_p3[0].data.script[0].speaker = 'Speaker1';
  priv.groups.listening_p3[0].data.script[1].voice = 'en-US-male';
  priv.groups.listening_p4[0].data.translation.push({ speaker: 'W', text: '추가 대사' });

  const result = validateAllContent(lessonFiles, priv);
  assertErrors(
    result,
    /L1-001\.json · \(듣기 세트\) · audioKey 형식/,
    /L1-001\.json · \(듣기 세트\) · Part 1 imageKey 형식/,
    /L1-001\.json · \(듣기 세트\) · sceneChecklist 항목이 1개 이상/,
    /L3-001\.json · \(듣기 세트\) · script\[0\]\.speaker 형식/,
    /L3-001\.json · \(듣기 세트\) · script\[1\]\.voice가 accentProfile에 없습니다/,
    /L3-001\.json · \(듣기 세트\) · Part 3 대화\(script\)에는 서로 다른 화자가 2명 이상/,
    /L4-001\.json · \(듣기 세트\) · script와 translation의 대사 수가 일치하지 않습니다/,
  );
});

test('Phase 1b 오디오: audio-manifest.json이 있을 때만 실재·크기·길이를 검사하고 통과·실패를 구분한다', async (t) => {
  const root = await workspace(t, makeLesson(1, 'approved'));
  const privDir = await copyPrivateFixture(t);

  const audioKeys = [
    ['vocab/V001-W01.mp3', 2.5],
    ['vocab/V001-W02.mp3', 2.5],
    ['listening/L1-001.mp3', 18],
    ['listening/L2-001.mp3', 15],
    ['listening/L3-001.mp3', 36],
    ['listening/L4-001.mp3', 30],
    ['exams/M00-half-p2-01.mp3', 12],
  ];
  const dummyBytes = Buffer.alloc(3000, 0x41);
  const manifest = {};
  for (const [key, durationSec] of audioKeys) {
    const target = join(privDir, key);
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, dummyBytes);
    manifest[key] = {
      sha256: 'a'.repeat(64),
      durationSec,
      bytes: dummyBytes.length,
    };
  }
  await writeFile(join(privDir, 'audio-manifest.json'), JSON.stringify(manifest, null, 2));

  const ok = runWithEnv(root, { EB_CONTENT_DIR: privDir }, 'check');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /오디오 검사 완료 \(7개\)/);

  // 실패 사례: 파일 누락, 길이 범위 초과, 매니페스트 누락
  await rm(join(privDir, 'listening/L1-001.mp3'));
  manifest['listening/L3-001.mp3'].durationSec = 999;
  delete manifest['vocab/V001-W02.mp3'];
  await writeFile(join(privDir, 'audio-manifest.json'), JSON.stringify(manifest, null, 2));

  const bad = runWithEnv(root, { EB_CONTENT_DIR: privDir }, 'check');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /오디오 파일이 존재하지 않습니다: listening\/L1-001\.mp3/);
  assert.match(bad.stderr, /오디오 길이\(999초\)가 허용 범위/);
  assert.match(bad.stderr, /audio-manifest\.json에 오디오 항목이 없습니다: vocab\/V001-W02\.mp3/);
});

test('Phase 1b 내보내기: 경량 Worker 색인과 정적 청크로 분할하고, 정적 청크에 answerIndex·정답·미승인 항목이 없다', async (t) => {
  const root = await workspace(t, makeLesson(1, 'approved'));
  const privDir = await copyPrivateFixture(t);

  // V001-W02는 draft, R7-001-Q04는 reviewed로 바꿔 승인 필터링 검증
  const vocabPath = join(privDir, 'vocab', 'V001.json');
  const vocabJson = JSON.parse(await readFile(vocabPath, 'utf8'));
  vocabJson.words[1].status = 'draft';
  await writeFile(vocabPath, JSON.stringify(vocabJson, null, 2));

  const r7Path = join(privDir, 'reading', 'part7', 'R7-001.json');
  const r7Json = JSON.parse(await readFile(r7Path, 'utf8'));
  r7Json.questions[3].status = 'reviewed';
  await writeFile(r7Path, JSON.stringify(r7Json, null, 2));

  const exp = runWithEnv(root, { EB_CONTENT_DIR: privDir }, 'export');
  assert.equal(exp.status, 0, exp.stderr);
  assert.match(exp.stdout, /dist\/worker-index\.json/);
  assert.match(exp.stdout, /build\/content\//);

  // 1) dist/content.json은 기존 1~20강 형식 그대로 유지
  const legacy = JSON.parse(await readFile(join(root, 'dist', 'content.json'), 'utf8'));
  assert.equal(legacy.lessons.length, 1);
  assert.equal(legacy.lessons[0].number, 1);

  // 2) dist/worker-index.json은 승인 항목의 정답 인덱스만 경량 보관(부분 승인 단어 팩 V001은 통째로 제외)
  const workerIndex = JSON.parse(await readFile(join(root, 'dist', 'worker-index.json'), 'utf8'));
  assert.equal(workerIndex.vocab.length, 0);
  assert.match(exp.stdout, /vocab\/V001\.json · 승인 대기 단어로 팩 전체를 제외합니다/);
  assert.equal(workerIndex.grammar[0].questions[0].answerIndex, 0);
  assert.equal(workerIndex.grammar[0].questions[1].answerIndex, 1);
  assert.equal(workerIndex.reading.part6[0].questions.length, 4);
  assert.equal(workerIndex.reading.part7.some((set) => set.setId === 'R7-001'), false); // R7-001은 미승인 문항으로 세트 제외
  assert.equal(workerIndex.reading.part7.some((set) => set.setId === 'R7-002'), true);
  assert.equal(workerIndex.listening.part2[0].questions[0].optionCount, 3);
  assert.equal(workerIndex.exams[0].questions.length, 7);
  // 경량 색인에 본문·대본이 들어가지 않음
  assert.equal(Object.hasOwn(workerIndex.reading.part6[0], 'passages'), false);
  assert.equal(Object.hasOwn(workerIndex.listening.part3[0], 'script'), false);

  // 3) build/content/ 정적 청크 전수 검사: answerIndex·정답·내부 검수 메타 절대 미포함
  const chunkFiles = await collectJsonFiles(join(root, 'build', 'content'));
  assert(chunkFiles.length >= 8);
  const forbiddenChunkKeys = new Set([
    'answerIndex',
    'answer',
    'correctIndex',
    'correctAnswer',
    'status',
    'review',
    'reviewMode',
    'sceneChecklist',
  ]);
  for (const chunkPath of chunkFiles) {
    const parsed = JSON.parse(await readFile(chunkPath, 'utf8'));
    const leaks = findForbiddenKeys(parsed, forbiddenChunkKeys);
    assert.deepEqual(leaks, [], chunkPath + '에 금지 키 누출: ' + leaks.join(', '));
  }

  // 정적 청크에 화면용 본문(보기·해설·지문·대본)은 포함되고 미승인·부분 승인 세트는 제외됨
  await assert.rejects(stat(join(root, 'build', 'content', 'vocab', 'stage2.json')), { code: 'ENOENT' });
  const grammarChunk = JSON.parse(await readFile(join(root, 'build', 'content', 'grammar', 'stage2.json'), 'utf8'));
  assert.equal(grammarChunk.units[0].questions[0].options.length, 4);
  assert.ok(grammarChunk.units[0].questions[0].explanation);
  await assert.rejects(stat(join(root, 'build', 'content', 'reading', 'part7-stage3.json')), { code: 'ENOENT' });

  // Vite build가 참조하는 dist/content-chunks/도 동일하게 생성됨
  const distManifest = JSON.parse(await readFile(join(root, 'dist', 'content-chunks', 'manifest.json'), 'utf8'));
  const buildManifest = JSON.parse(await readFile(join(root, 'build', 'content', 'manifest.json'), 'utf8'));
  assert.deepEqual(distManifest, buildManifest);
});

test('Phase 1b 실패: 모의고사 section/part 불일치·Part 5 빈칸 오류·잘못된 legacyWordId와 내보내기 실패 시 산출물 삭제를 검사한다', async (t) => {
  const lessonFiles = [{ file: file(makeLesson(1, 'approved')), lesson: makeLesson(1, 'approved') }];
  const priv = await loadClonedPrivateFixture();

  priv.groups.vocab[0].data.words[0].legacyWordId = 'L01-W02';
  priv.groups.exams[0].data.questions[0].section = 'RC';
  priv.groups.exams[0].data.questions[3].part = 5;
  delete priv.groups.exams[0].data.questions[3].passageIds;
  delete priv.groups.exams[0].data.questions[3].blankNumber;
  priv.groups.exams[0].data.questions[3].stem = 'No blank in exam part 5 question.';
  refreshPrivateItems(priv.groups.vocab[0].data);
  refreshPrivateItems(priv.groups.exams[0].data);

  const result = validateAllContent(lessonFiles, priv);
  assertErrors(
    result,
    /V001-W01 · legacyWordId가 기존 1~20강 단어 ID\(L01-W01\)와 일치하지 않습니다/,
    /M00-Q001 · section\(RC\)과 part\(2\) 조합이 올바르지 않습니다/,
    /M00-Q004 · 문법 빈칸\(_____\)은 정확히 1개/,
  );

  // 내보내기 성공 후 비공개 콘텐츠를 깨뜨리고 다시 export하면 기존 산출물을 모두 지운다
  const root = await workspace(t, makeLesson(1, 'approved'));
  const privDir = await copyPrivateFixture(t);
  const okExport = runWithEnv(root, { EB_CONTENT_DIR: privDir }, 'export');
  assert.equal(okExport.status, 0, okExport.stderr);

  const gPath = join(privDir, 'grammar', 'G01.json');
  const gJson = JSON.parse(await readFile(gPath, 'utf8'));
  gJson.questions[0].stem = 'Broken blank stem.';
  await writeFile(gPath, JSON.stringify(gJson, null, 2));

  const badExport = runWithEnv(root, { EB_CONTENT_DIR: privDir }, 'export');
  assert.equal(badExport.status, 1);
  await assert.rejects(stat(join(root, 'dist', 'content.json')), { code: 'ENOENT' });
  await assert.rejects(stat(join(root, 'dist', 'worker-index.json')), { code: 'ENOENT' });
  await assert.rejects(stat(join(root, 'dist', 'content-chunks')), { code: 'ENOENT' });
  await assert.rejects(stat(join(root, 'build', 'content')), { code: 'ENOENT' });
});

test('Phase 2b: 승인된 단어 팩만 packId 순으로 Worker 색인에 들어가고 품사·collocation·example을 포함하며 미승인 팩은 제외한다', async (t) => {
  const root = await workspace(t, makeLesson(1, 'approved'));
  const privDir = await copyPrivateFixture(t);

  // V002: 모든 단어가 미승인(draft/reviewed) -> Worker 색인과 정적 청크에서 통째로 제외
  const v002 = {
    packId: 'V002',
    stage: 2,
    topic: '미승인 가짜 단어 팩',
    license: 'CC-BY-SA-4.0',
    sources: [
      { id: 'V002-R-01', title: '가짜 출처', url: 'https://example.test/v002', checkedOn: '2026-12-03' },
    ],
    words: [
      {
        id: 'V002-W01',
        english: 'budget',
        partOfSpeech: '명사',
        meaning: '예산',
        sourceList: 'NGSL',
        sourceRank: 50,
        legacyWordId: null,
        collocation: 'annual budget',
        example: { en: 'We reviewed the annual budget today.', ko: '우리는 오늘 연간 예산을 검토했다.' },
        audioKey: 'vocab/V002-W01.mp3',
        status: 'draft',
      },
      {
        id: 'V002-W02',
        english: 'contract',
        partOfSpeech: '명사',
        meaning: '계약서',
        sourceList: 'TSL',
        sourceRank: 60,
        legacyWordId: null,
        collocation: 'sign a contract',
        example: { en: 'They signed a contract this morning.', ko: '그들은 오늘 아침 계약서에 서명했다.' },
        audioKey: 'vocab/V002-W02.mp3',
        status: 'reviewed',
        reviewMode: 'auto',
        review: {
          draftModel: 'dummy-draft-model',
          reviewModel: 'auto-check',
          reviewedOn: '2026-12-03',
          sourceIds: ['V002-R-01'],
          changes: [],
          sha256: '',
        },
      },
    ],
  };
  refreshPrivateItems(v002);

  // V003: 승인된 단어 팩 -> V001 다음에 packId 순으로 들어가고 품사·collocation·example을 포함
  const v003 = {
    packId: 'V003',
    stage: 3,
    topic: '일정과 보고',
    license: 'CC-BY-SA-4.0',
    sources: [
      { id: 'V003-R-01', title: '가짜 출처', url: 'https://example.test/v003', checkedOn: '2026-12-03' },
    ],
    words: [
      {
        id: 'V003-W01',
        english: 'agenda',
        partOfSpeech: '명사',
        meaning: '안건, 의제',
        sourceList: 'TSL',
        sourceRank: 70,
        legacyWordId: null,
        collocation: 'meeting agenda',
        example: { en: 'Please read the meeting agenda carefully.', ko: '회의 안건을 주의 깊게 읽어 주세요.' },
        audioKey: 'vocab/V003-W01.mp3',
        status: 'approved',
        reviewMode: 'sample-sol',
        review: {
          draftModel: 'dummy-draft-model',
          reviewModel: 'dummy-review-model',
          reviewedOn: '2026-12-03',
          sourceIds: ['V003-R-01'],
          changes: [],
          sha256: '',
        },
      },
    ],
  };
  refreshPrivateItems(v003);

  await writeFile(join(privDir, 'vocab', 'V002.json'), JSON.stringify(v002, null, 2));
  await writeFile(join(privDir, 'vocab', 'V003.json'), JSON.stringify(v003, null, 2));

  const exp = runWithEnv(root, { EB_CONTENT_DIR: privDir }, 'export');
  assert.equal(exp.status, 0, exp.stderr);
  assert.match(exp.stdout, /vocab\/V002\.json · 승인된 단어가 없어 제외합니다/);

  const workerIndex = JSON.parse(await readFile(join(root, 'dist', 'worker-index.json'), 'utf8'));
  assert.deepEqual(workerIndex.vocab.map((p) => p.packId), ['V001', 'V003']);
  assert.equal(workerIndex.vocab[0].words[0].partOfSpeech, '명사');
  assert.equal(workerIndex.vocab[0].words[0].collocation, 'new student');
  assert.deepEqual(workerIndex.vocab[0].words[0].example, {
    en: 'The dummy student reads a short note.',
    ko: '가짜 예시 학생이 짧은 메모를 읽는다.',
  });
  assert.equal(workerIndex.vocab[1].stage, 3);
  assert.equal(workerIndex.vocab[1].words[0].collocation, 'meeting agenda');

  // 정적 청크에도 V002는 없고 V001(stage2), V003(stage3)만 있음
  const stage2Chunk = JSON.parse(await readFile(join(root, 'build', 'content', 'vocab', 'stage2.json'), 'utf8'));
  assert.deepEqual(stage2Chunk.packs.map((p) => p.packId), ['V001']);
  const stage3Chunk = JSON.parse(await readFile(join(root, 'build', 'content', 'vocab', 'stage3.json'), 'utf8'));
  assert.deepEqual(stage3Chunk.packs.map((p) => p.packId), ['V003']);
});

test('Phase 2b 리뷰 1: 일부 단어만 승인된 팩은 check에서 경고를 표시하고 export에서 통째로 제외한다', async (t) => {
  const root = await workspace(t, makeLesson(1, 'approved'));
  const privDir = await copyPrivateFixture(t);

  // V001: 2개 중 1개만 approved (부분 승인) -> check 경고 + export 통째로 제외
  const v001Path = join(privDir, 'vocab', 'V001.json');
  const v001 = JSON.parse(await readFile(v001Path, 'utf8'));
  v001.words[1].status = 'reviewed';
  refreshPrivateItems(v001);
  await writeFile(v001Path, JSON.stringify(v001, null, 2));

  // V002: 전부 draft (미승인 팩) -> check 부분 승인 경고 없음 + export 제외
  const v002 = {
    packId: 'V002',
    stage: 2,
    topic: '전부 미승인 팩',
    license: 'CC-BY-SA-4.0',
    sources: [
      { id: 'V002-R-01', title: '가짜 출처', url: 'https://example.test/v002', checkedOn: '2026-12-03' },
    ],
    words: [
      {
        id: 'V002-W01',
        english: 'budget',
        partOfSpeech: '명사',
        meaning: '예산',
        sourceList: 'NGSL',
        sourceRank: 50,
        legacyWordId: null,
        collocation: 'annual budget',
        example: { en: 'We reviewed the annual budget today.', ko: '우리는 오늘 연간 예산을 검토했다.' },
        audioKey: 'vocab/V002-W01.mp3',
        status: 'draft',
      },
    ],
  };

  // V003: 모든 단어가 approved -> 경고 없이 정상 내보내기
  const v003 = {
    packId: 'V003',
    stage: 3,
    topic: '전부 승인 팩',
    license: 'CC-BY-SA-4.0',
    sources: [
      { id: 'V003-R-01', title: '가짜 출처', url: 'https://example.test/v003', checkedOn: '2026-12-03' },
    ],
    words: [
      {
        id: 'V003-W01',
        english: 'agenda',
        partOfSpeech: '명사',
        meaning: '안건, 의제',
        sourceList: 'TSL',
        sourceRank: 70,
        legacyWordId: null,
        collocation: 'meeting agenda',
        example: { en: 'Please read the meeting agenda carefully.', ko: '회의 안건을 주의 깊게 읽어 주세요.' },
        audioKey: 'vocab/V003-W01.mp3',
        status: 'approved',
        reviewMode: 'auto',
        review: {
          draftModel: 'dummy-draft-model',
          reviewModel: 'auto-check',
          reviewedOn: '2026-12-03',
          sourceIds: ['V003-R-01'],
          changes: [],
          sha256: '',
        },
      },
    ],
  };
  refreshPrivateItems(v003);

  await writeFile(join(privDir, 'vocab', 'V002.json'), JSON.stringify(v002, null, 2));
  await writeFile(join(privDir, 'vocab', 'V003.json'), JSON.stringify(v003, null, 2));

  // check는 오류 없이 통과하되 부분 승인 팩 V001에 경고를 표시한다.
  const chk = runWithEnv(root, { EB_CONTENT_DIR: privDir }, 'check');
  assert.equal(chk.status, 0, chk.stderr);
  assert.match(chk.stderr, /경고: vocab\/V001\.json · \(부분 승인\) · 승인된 단어 1\/2개만 있어 내보내기에서 팩 전체가 제외됩니다\. V001-W02\(reviewed\)/);
  assert.doesNotMatch(chk.stderr, /V002\.json · \(부분 승인\)/);
  assert.doesNotMatch(chk.stderr, /V003\.json · \(부분 승인\)/);

  // export는 V001(부분 승인)과 V002(미승인)를 모두 제외하고 전부 승인된 V003만 내보낸다.
  const exp = runWithEnv(root, { EB_CONTENT_DIR: privDir }, 'export');
  assert.equal(exp.status, 0, exp.stderr);
  assert.match(exp.stdout, /vocab\/V001\.json · 승인 대기 단어로 팩 전체를 제외합니다\. V001-W02\(reviewed\)/);
  assert.match(exp.stdout, /vocab\/V002\.json · 승인된 단어가 없어 제외합니다/);

  const workerIndex = JSON.parse(await readFile(join(root, 'dist', 'worker-index.json'), 'utf8'));
  assert.deepEqual(workerIndex.vocab.map((p) => p.packId), ['V003']);
  await assert.rejects(stat(join(root, 'build', 'content', 'vocab', 'stage2.json')), { code: 'ENOENT' });
  const stage3Chunk = JSON.parse(await readFile(join(root, 'build', 'content', 'vocab', 'stage3.json'), 'utf8'));
  assert.deepEqual(stage3Chunk.packs.map((p) => p.packId), ['V003']);
});

test('Phase 3a: 문법·독해 fixture 정렬(G01→G02, stage→part6/part7→setId), 미승인 문항/단원 제외, 정적 청크 정답 미노출을 검증한다', async (t) => {
  const root = await workspace(t, makeLesson(1, 'approved'));
  const privDir = await copyPrivateFixture(t);

  // G02의 Q04를 draft로 변경 -> 승인된 Q01~Q03만 내보내고 Q04는 제외
  const g02Path = join(privDir, 'grammar', 'G02.json');
  const g02 = JSON.parse(await readFile(g02Path, 'utf8'));
  g02.questions[3].status = 'draft';
  await writeFile(g02Path, JSON.stringify(g02, null, 2));

  // R6-002의 Q01을 reviewed로 변경 -> Part 6 세트 전체 제외
  const r602Path = join(privDir, 'reading', 'part6', 'R6-002.json');
  const r602 = JSON.parse(await readFile(r602Path, 'utf8'));
  r602.questions[0].status = 'reviewed';
  await writeFile(r602Path, JSON.stringify(r602, null, 2));

  const exp = runWithEnv(root, { EB_CONTENT_DIR: privDir }, 'export');
  assert.equal(exp.status, 0, exp.stderr);

  const workerIndex = JSON.parse(await readFile(join(root, 'dist', 'worker-index.json'), 'utf8'));
  assert.deepEqual(workerIndex.grammar.map((u) => u.unitId), ['G01', 'G02']);
  assert.deepEqual(workerIndex.grammar[1].questions.map((q) => q.id), ['G02-Q01', 'G02-Q02', 'G02-Q03']);
  assert.deepEqual(workerIndex.reading.part6.map((s) => s.setId), ['R6-001']);
  assert.deepEqual(workerIndex.reading.part7.map((s) => s.setId), ['R7-001', 'R7-002']);

  // 정적 청크에 answerIndex가 전혀 없고, R7-002 이중 지문과 evidenceQuotes가 포함됨
  const grammarChunk = JSON.parse(await readFile(join(root, 'build', 'content', 'grammar', 'stage2.json'), 'utf8'));
  assert.equal(findForbiddenKeys(grammarChunk, new Set(['answerIndex', 'status', 'review'])).length, 0);
  assert.deepEqual(grammarChunk.units.map((u) => u.unitId), ['G01', 'G02']);
  assert.equal(grammarChunk.units[1].questions.length, 3);

  const r7Stage4Chunk = JSON.parse(await readFile(join(root, 'build', 'content', 'reading', 'part7-stage4.json'), 'utf8'));
  assert.equal(findForbiddenKeys(r7Stage4Chunk, new Set(['answerIndex', 'status', 'review'])).length, 0);
  assert.equal(r7Stage4Chunk.sets[0].setId, 'R7-002');
  assert.equal(r7Stage4Chunk.sets[0].passages.length, 2);
  assert.equal(r7Stage4Chunk.sets[0].questions[2].evidenceQuotes.length, 2);
});

