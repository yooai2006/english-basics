import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const itemGroups = {
  patterns: 'P',
  words: 'W',
  sentences: 'S',
  explanations: 'E',
};
const statuses = ['draft', 'reviewed', 'approved'];
const lessonLabel = (number) => String(number).padStart(2, '0');
const isLessonNumber = (number) => Number.isInteger(number) && number >= 1 && number <= 99;
const normalize = (value) => value.trim().toLowerCase();
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const asArray = (value) => Array.isArray(value) ? value : [];
const token = /^\p{L}+$/u;

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (isObject(value)) {
    return '{' + Object.keys(value).sort().map((key) =>
      JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function hashItem({ status, review, ...content }) {
  return createHash('sha256').update(canonicalJson(content)).digest('hex');
}

function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) {
    return false;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function isHttps(value) {
  if (!isText(value) || !/^https:\/\/[^\s/]+/i.test(value) || /\s/.test(value)) return false;
  return URL.canParse(value) && new URL(value).protocol === 'https:';
}

export async function loadLessons(root) {
  const directory = join(root, 'content', 'lessons');
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    return error.code === 'ENOENT' ? [] : [{ file: 'content/lessons', error: '강의 폴더를 읽을 수 없습니다.' }];
  }

  return Promise.all(names.filter((name) => /\.json$/i.test(name)).sort().map(async (name) => {
    const file = 'content/lessons/' + name;
    let content;
    try {
      content = await readFile(join(directory, name), 'utf8');
    } catch {
      return { file, error: '파일을 읽을 수 없습니다.' };
    }
    try {
      return { file, lesson: JSON.parse(content) };
    } catch {
      return { file, error: 'JSON 문법이 올바르지 않습니다.' };
    }
  }));
}

function checkObject(value, fields, report, location = '', optional = []) {
  if (!isObject(value)) {
    report((location || '강의 내용') + '은(는) 객체여야 합니다.');
    return false;
  }
  const prefix = location ? location + '.' : '';
  for (const key of Object.keys(value)) {
    if (!fields.includes(key) && !optional.includes(key)) report('모르는 필드 ' + prefix + key);
  }
  for (const key of fields) {
    if (!Object.hasOwn(value, key)) report('필수 필드 누락 ' + prefix + key);
  }
  return true;
}

function checkText(value, field, report, visible = false) {
  if (!isText(value)) {
    report(field + '은(는) 비어 있지 않은 문자열이어야 합니다.');
    return false;
  }
  if (visible && /toeic|토익/i.test(value)) report(field + '에 금지된 표현이 있습니다.');
  return true;
}

function checkArray(value, field, report, { min = 0, exact } = {}) {
  if (!Array.isArray(value)) {
    report(field + '은(는) 배열이어야 합니다.');
    return [];
  }
  if (exact !== undefined && value.length !== exact) report(field + ' 항목은 정확히 ' + exact + '개여야 합니다.');
  if (value.length < min) report(field + ' 항목이 ' + min + '개 이상이어야 합니다.');
  return value;
}

function checkReview(item, sources, report) {
  if (!Object.hasOwn(item, 'review') && item.status === 'draft') return;
  const review = item.review;
  if (!checkObject(review, ['draftModel', 'reviewModel', 'reviewedOn', 'sourceIds', 'changes', 'sha256'], report, 'review')) {
    return;
  }
  const hasDraftModel = checkText(review.draftModel, 'review.draftModel', report);
  const hasReviewModel = checkText(review.reviewModel, 'review.reviewModel', report);
  if (hasDraftModel && hasReviewModel && normalize(review.draftModel) === normalize(review.reviewModel)) {
    report('초안 AI와 검수 AI가 같습니다.');
  }
  if (!isDate(review.reviewedOn)) report('review.reviewedOn에 실제 날짜를 YYYY-MM-DD 형식으로 입력해야 합니다.');
  const min = item.status === 'draft' ? 0 : 1;
  for (const id of checkArray(review.sourceIds, 'review.sourceIds', report, { min })) {
    if (checkText(id, 'review.sourceIds 원소', report) && !sources.has(id)) report('없는 자료 참조 ' + id);
  }
  for (const change of checkArray(review.changes, 'review.changes', report)) {
    checkText(change, 'review.changes 원소', report);
  }
  if (typeof review.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(review.sha256)) {
    report('review.sha256에 64자리 소문자 SHA-256이 필요합니다.');
  } else if (review.sha256 !== hashItem(item)) {
    report('검수 해시가 현재 내용과 다릅니다.');
  }
}

function checkArrangement(arrangement, answer, report) {
  if (!checkObject(arrangement, ['firstWord', 'tiles'], report, 'arrangement')) return;
  const firstWord = arrangement.firstWord;
  const tiles = checkArray(arrangement.tiles, 'arrangement.tiles', report);
  for (const [field, value] of [
    ['arrangement.firstWord', firstWord],
    ...tiles.map((tile, index) => ['arrangement.tiles[' + index + ']', tile]),
  ]) {
    if (checkText(value, field, report, true) && !token.test(value)) {
      report(field + '에는 문장부호나 공백 없는 단어 하나만 쓸 수 있습니다.');
    }
  }
  if (!answer) return;
  if (firstWord !== answer[0]) report('고정 첫 단어가 정답 문장의 첫 단어와 다릅니다.');
  const rest = answer.slice(1);
  const counts = new Map();
  for (const word of rest) counts.set(word, (counts.get(word) ?? 0) + 1);
  for (const tile of tiles) counts.set(tile, (counts.get(tile) ?? 0) - 1);
  if ([...counts.values()].some((count) => count !== 0)) report('타일의 단어 또는 개수가 정답과 다릅니다.');
  if (rest.length >= 2 && tiles.length === rest.length && tiles.every((tile, index) => tile === rest[index])) {
    report('타일 순서가 정답과 같습니다.');
  }
}

const itemFields = {
  patterns: ['form', 'description'],
  words: ['english', 'partOfSpeech', 'meaning'],
  sentences: ['english', 'meaning', 'patternId', 'arrangement'],
  explanations: ['sentenceId', 'text'],
};

export function validateLessons(files) {
  const errors = [];
  const counts = { draft: 0, reviewed: 0, approved: 0 };
  const lessons = [];
  const lessonNumbers = new Map();
  const seenIds = new Map();
  const seenWords = new Map();
  const seenMeanings = new Map();
  const seenSentences = new Map();
  const vocabulary = new Set();
  if (!files.length) errors.push('content/lessons · (강의) · 강의 JSON 파일이 없습니다.');

  function remember(seen, value, label, location, report) {
    if (seen.has(value)) report(label + ' 중복 (처음 나온 곳 ' + seen.get(value) + ')');
    else seen.set(value, location);
  }

  for (const { file, lesson, error } of files) {
    const report = (reason, id = '(강의)') => errors.push(file + ' · ' + id + ' · ' + reason);
    if (error) {
      report(error);
      continue;
    }
    if (!checkObject(lesson, ['number', 'title', 'functionWords', 'sources', ...Object.keys(itemGroups)], report)) continue;
    checkText(lesson.title, 'title', report, true);
    if (!isLessonNumber(lesson.number)) {
      report('강의 번호는 1~99 사이의 정수여야 합니다.');
    } else {
      const label = lessonLabel(lesson.number);
      if (file.split('/').at(-1) !== label + '.json') report('파일명과 강의 번호가 일치하지 않습니다.', 'L' + label);
      remember(lessonNumbers, lesson.number, '강의 번호', file, (reason) => report(reason, 'L' + label));
    }
    lessons.push({ file, lesson });
  }

  const lastNumber = Math.max(0, ...lessonNumbers.keys());
  for (let number = 1; number <= lastNumber; number++) {
    if (!lessonNumbers.has(number)) {
      const label = lessonLabel(number);
      errors.push('content/lessons/' + label + '.json · L' + label + ' · 강의 번호가 빠졌습니다.');
    }
  }

  const order = ({ lesson }) => isLessonNumber(lesson.number) ? lesson.number : 0;
  lessons.sort((a, b) => order(a) - order(b));
  for (const { file, lesson } of lessons) {
    const prefix = 'L' + lessonLabel(isLessonNumber(lesson.number) ? lesson.number : 0) + '-';
    const report = (reason, id = '(강의)') => errors.push(file + ' · ' + id + ' · ' + reason);
    const sources = new Set();
    for (const [index, source] of checkArray(lesson.sources, 'sources', report).entries()) {
      const id = isText(source?.id) ? source.id : 'sources[' + index + ']';
      const issue = (reason) => report(reason, id);
      if (!checkObject(source, ['id', 'title', 'url', 'checkedOn'], issue)) continue;
      if (checkText(source.id, 'id', issue)) {
        if (!source.id.startsWith(prefix + 'R-') || !/^L\d{2}-R-[A-Z][A-Z0-9]*$/.test(source.id)) {
          issue('자료 ID 형식이 올바르지 않습니다.');
        }
        remember(seenIds, source.id, 'ID', file + ' ' + id, issue);
        sources.add(source.id);
      }
      checkText(source.title, 'title', issue);
      if (!isHttps(source.url)) issue('url에 올바른 HTTPS URL을 입력해야 합니다.');
      if (!isDate(source.checkedOn)) issue('checkedOn에 실제 날짜를 YYYY-MM-DD 형식으로 입력해야 합니다.');
    }

    for (const word of checkArray(lesson.functionWords, 'functionWords', report)) {
      if (checkText(word, 'functionWords 원소', report, true)) {
        if (!token.test(word.trim())) report('functionWords 배열에는 단어를 하나씩 입력해야 합니다.');
        else vocabulary.add(normalize(word));
      }
    }

    const patternUses = new Map();
    const explanationCounts = new Map();
    const sizes = { patterns: { min: 1 }, words: { exact: 15 }, sentences: { exact: 8 } };
    for (const [group, kind] of Object.entries(itemGroups)) {
      for (const [index, item] of checkArray(lesson[group], group, report, sizes[group]).entries()) {
        const id = isText(item?.id) ? item.id : group + '[' + index + ']';
        const issue = (reason) => report(reason, id);
        const location = file + ' ' + id;
        if (!checkObject(item, ['id', 'status', ...itemFields[group]], issue, '', ['review'])) continue;
        const validId = typeof item.id === 'string' && item.id.startsWith(prefix + kind)
          && /^L\d{2}-[PWSE](?!00)\d{2}$/.test(item.id);
        if (!validId) issue('항목 ID 형식 또는 강의 번호가 올바르지 않습니다.');
        if (isText(item.id)) remember(seenIds, item.id, 'ID', location, issue);
        if (statuses.includes(item.status)) counts[item.status]++;
        else issue('status는 draft, reviewed, approved 중 하나여야 합니다.');
        checkReview(item, sources, issue);

        if (group === 'patterns') {
          checkText(item.form, 'form', issue, true);
          checkText(item.description, 'description', issue, true);
          if (validId) patternUses.set(item.id, 0);
        } else if (group === 'words') {
          if (checkText(item.english, 'english', issue, true)) {
            const word = normalize(item.english);
            remember(seenWords, word, '단어', location, issue);
            vocabulary.add(word);
          }
          checkText(item.partOfSpeech, 'partOfSpeech', issue, true);
          if (checkText(item.meaning, 'meaning', issue, true)) {
            remember(seenMeanings, normalize(item.meaning), '단어 뜻', location, issue);
          }
        } else if (group === 'sentences') {
          if (validId) explanationCounts.set(item.id, 0);
          if (checkText(item.patternId, 'patternId', issue)) {
            if (!patternUses.has(item.patternId)) issue('없는 문장 형태 참조 ' + item.patternId);
            else patternUses.set(item.patternId, patternUses.get(item.patternId) + 1);
          }

          let answer;
          if (checkText(item.english, 'english', issue, true)) {
            const sentence = item.english.trim();
            remember(seenSentences, normalize(sentence).replace(/\s+/g, ' '), '문장', location, issue);
            if (!/^\p{L}+(?:[ \t]+\p{L}+)*[.?]$/u.test(sentence)) {
              issue('문장은 단어와 끝 문장부호(. 또는 ?)로 이루어져야 합니다.');
            } else {
              answer = sentence.slice(0, -1).split(/[ \t]+/);
              for (const word of new Set(answer.map(normalize))) {
                if (!vocabulary.has(word)) issue('아직 배우지 않은 단어 ' + word);
              }
            }
          }
          checkText(item.meaning, 'meaning', issue, true);
          checkArrangement(item.arrangement, answer, issue);
        } else {
          checkText(item.text, 'text', issue, true);
          if (checkText(item.sentenceId, 'sentenceId', issue)) {
            if (!explanationCounts.has(item.sentenceId)) issue('없는 문장 참조 ' + item.sentenceId);
            else explanationCounts.set(item.sentenceId, explanationCounts.get(item.sentenceId) + 1);
          }
        }
      }
    }
    for (const [id, uses] of patternUses) {
      if (!uses) report('어떤 문장에서도 사용하지 않는 문장 형태입니다.', id);
    }
    for (const [id, total] of explanationCounts) {
      if (total !== 1) report('문장마다 설명이 정확히 하나여야 합니다. 현재 ' + total + '개입니다.', id);
    }
  }

  return { errors, counts, lessons };
}

export async function exportContent(root, { errors, lessons }) {
  const directory = join(root, 'dist');
  const target = join(directory, 'content.json');
  const messages = [];
  const exported = [];
  let excludedLesson;
  if (!errors.length) {
    for (const { file, lesson } of lessons) {
      if (excludedLesson !== undefined) {
        messages.push(file + ' · 앞선 ' + excludedLesson + '강이 빠져 제외합니다.');
        continue;
      }
      const pending = Object.keys(itemGroups).flatMap((group) =>
        lesson[group].filter((item) => item.status !== 'approved'));
      if (pending.length) {
        messages.push(file + ' · 승인 대기 항목으로 강의 전체를 제외합니다. ' +
          pending.map(({ id, status }) => id + '(' + status + ')').join(', '));
        excludedLesson = lesson.number;
        continue;
      }
      const { number, title, functionWords } = lesson;
      const publicLesson = { number, title, functionWords };
      for (const group of Object.keys(itemGroups)) {
        publicLesson[group] = lesson[group].map(({ status, review, ...item }) => item);
      }
      exported.push(publicLesson);
    }
  }

  if (!exported.length) {
    await removeIfPresent(target);
    if (!errors.length) messages.push('내보낼 강의가 없습니다.');
    return { count: 0, messages };
  }

  await mkdir(directory, { recursive: true });
  const temporary = join(directory, 'content.' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, JSON.stringify({ lessons: exported }, null, 2) + '\n', { flag: 'wx' });
    await rename(temporary, target);
  } finally {
    await removeIfPresent(temporary);
  }
  return { count: exported.length, messages };
}

async function removeIfPresent(file) {
  try {
    await unlink(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
