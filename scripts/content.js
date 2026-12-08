import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

export const itemGroups = {
  patterns: 'P',
  words: 'W',
  sentences: 'S',
  explanations: 'E',
};

export const contentTypes = [
  'lessons',
  'vocab',
  'grammar',
  'reading_p6',
  'reading_p7',
  'listening_p1',
  'listening_p2',
  'listening_p3',
  'listening_p4',
  'exams',
];

const privateSubdirs = [
  ['vocab', ['vocab']],
  ['grammar', ['grammar']],
  ['reading_p6', ['reading', 'part6']],
  ['reading_p7', ['reading', 'part7']],
  ['listening_p1', ['listening', 'part1']],
  ['listening_p2', ['listening', 'part2']],
  ['listening_p3', ['listening', 'part3']],
  ['listening_p4', ['listening', 'part4']],
  ['exams', ['exams']],
];

const statuses = ['draft', 'reviewed', 'approved'];
const reviewModes = ['auto', 'sample-sol', 'full-sol'];
const sourceLists = ['NGSL', 'TSL'];
const part6QuestionTypes = ['grammar', 'vocab', 'sentence-insert'];
const passageTypes = { single: 1, double: 2, triple: 3 };
const forbiddenPattern = /toeic|토익/i;
const speakerPattern = /^(?:W|M|W[1-9]|M[1-9]|N)$/;
const voicePattern = /^en-(?:US|GB|AU)-(?:male|female)(?:-[a-z0-9]+)?$/;
const vocabAudioKeyPattern = /^vocab\/V(?!000)\d{3}-W(?!00)\d{2}\.mp3$/;
const listeningAudioKeyPattern = /^listening\/L[1-4]-(?!000)\d{3}\.mp3$/;
const listeningQuestionAudioKeyPattern = /^listening\/L[1-4]-(?!000)\d{3}-Q(?!00)\d{2}\.mp3$/;
const examAudioKeyPattern = /^(?:exams\/M\d{2}(?:-half)?-[A-Za-z0-9-]+\.mp3|listening\/L[1-4]-(?!000)\d{3}\.mp3)$/;
const part1ImageKeyPattern = /^assets\/part1-images\/L1-(?!000)\d{3}\.(?:svg|webp|png)$/;
const examImageKeyPattern = /^(?:assets\/part1-images\/L1-(?!000)\d{3}\.(?:svg|webp|png)|assets\/exams\/M\d{2}(?:-half)?-[A-Za-z0-9-]+\.(?:svg|webp|png))$/;
const audioDurationBounds = {
  vocab: [0.5, 30],
  listening_p1: [12, 30],
  listening_p2: [5, 25],
  listening_p3: [25, 70],
  listening_p4: [20, 70],
};

const irregularForms = new Map([
  ['be', ['am', 'is', 'are', 'was', 'were', 'been', 'being']],
  ['have', ['has', 'had', 'having']],
  ['do', ['does', 'did', 'done', 'doing']],
  ['go', ['goes', 'went', 'gone', 'going']],
  ['make', ['made', 'makes', 'making']],
  ['take', ['took', 'taken', 'takes', 'taking']],
  ['come', ['came', 'comes', 'coming']],
  ['see', ['saw', 'seen', 'sees', 'seeing']],
  ['get', ['got', 'gotten', 'gets', 'getting']],
  ['give', ['gave', 'given', 'gives', 'giving']],
  ['find', ['found', 'finds', 'finding']],
  ['think', ['thought', 'thinks', 'thinking']],
  ['tell', ['told', 'tells', 'telling']],
  ['become', ['became', 'becomes', 'becoming']],
  ['show', ['shown', 'showed', 'shows', 'showing']],
  ['leave', ['left', 'leaves', 'leaving']],
  ['feel', ['felt', 'feels', 'feeling']],
  ['put', ['puts', 'putting']],
  ['bring', ['brought', 'brings', 'bringing']],
  ['begin', ['began', 'begun', 'begins', 'beginning']],
  ['keep', ['kept', 'keeps', 'keeping']],
  ['hold', ['held', 'holds', 'holding']],
  ['write', ['wrote', 'written', 'writes', 'writing']],
  ['stand', ['stood', 'stands', 'standing']],
  ['hear', ['heard', 'hears', 'hearing']],
  ['let', ['lets', 'letting']],
  ['mean', ['meant', 'means', 'meaning']],
  ['set', ['sets', 'setting']],
  ['meet', ['met', 'meets', 'meeting']],
  ['run', ['ran', 'runs', 'running']],
  ['pay', ['paid', 'pays', 'paying']],
  ['sit', ['sat', 'sits', 'sitting']],
  ['speak', ['spoke', 'spoken', 'speaks', 'speaking']],
  ['lie', ['lay', 'lain', 'lies', 'lying']],
  ['lead', ['led', 'leads', 'leading']],
  ['read', ['reads', 'reading']],
  ['grow', ['grew', 'grown', 'grows', 'growing']],
  ['lose', ['lost', 'loses', 'losing']],
  ['fall', ['fell', 'fallen', 'falls', 'falling']],
  ['send', ['sent', 'sends', 'sending']],
  ['build', ['built', 'builds', 'building']],
  ['understand', ['understood', 'understands', 'understanding']],
  ['draw', ['drew', 'drawn', 'draws', 'drawing']],
  ['break', ['broke', 'broken', 'breaks', 'breaking']],
  ['spend', ['spent', 'spends', 'spending']],
  ['cut', ['cuts', 'cutting']],
  ['rise', ['rose', 'risen', 'rises', 'rising']],
  ['drive', ['drove', 'driven', 'drives', 'driving']],
  ['buy', ['bought', 'buys', 'buying']],
  ['wear', ['wore', 'worn', 'wears', 'wearing']],
  ['choose', ['chose', 'chosen', 'chooses', 'choosing']],
  ['sell', ['sold', 'sells', 'selling']],
  ['teach', ['taught', 'teaches', 'teaching']],
  ['catch', ['caught', 'catches', 'catching']],
  ['win', ['won', 'wins', 'winning']],
  ['fly', ['flew', 'flown', 'flies', 'flying']],
  ['know', ['knew', 'known', 'knows', 'knowing']],
  ['say', ['said', 'says', 'saying']],
  ['good', ['better', 'best']],
  ['bad', ['worse', 'worst']],
  ['child', ['children']],
  ['person', ['people']],
  ['man', ['men']],
  ['woman', ['women']],
  ['foot', ['feet']],
  ['tooth', ['teeth']],
  ['analysis', ['analyses']],
  ['basis', ['bases']],
  ['crisis', ['crises']],
  ['criterion', ['criteria']],
  ['datum', ['data']],
  ['medium', ['media']],
]);

const lessonLabel = (number) => String(number).padStart(2, '0');
const isLessonNumber = (number) => Number.isInteger(number) && number >= 1 && number <= 99;
const isStage = (value) => Number.isInteger(value) && value >= 2 && value <= 5;
const normalize = (value) => value.trim().toLowerCase();
const normalizeSpaces = (value) => normalize(value).replace(/\s+/g, ' ');
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const emptyStatusCounts = () => ({ draft: 0, reviewed: 0, approved: 0 });
const token = /^\p{L}+$/u;

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (isObject(value)) {
    return '{' + Object.keys(value).sort().map((key) =>
      JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function hashItem({ status, review, reviewMode, ...content }) {
  return createHash('sha256').update(canonicalJson(content)).digest('hex');
}

export function resolvePrivateContentDir(root, env = process.env) {
  const configured = typeof env?.EB_CONTENT_DIR === 'string' ? env.EB_CONTENT_DIR.trim() : '';
  return configured ? resolve(root, configured) : resolve(root, '..', 'english-basics-content');
}

function safeSubpath(baseDir, relativeKey) {
  if (!isText(relativeKey) || relativeKey.includes('\0') || relativeKey.includes('\\') || relativeKey.startsWith('/')) {
    return null;
  }
  const segments = relativeKey.split('/');
  if (segments.some((part) => part === '' || part === '.' || part === '..')) return null;
  const base = resolve(baseDir);
  const target = resolve(base, relativeKey);
  if (!target.startsWith(base + sep)) return null;
  return target;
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

function createEmptyPrivateGroups() {
  const groups = {};
  for (const [type] of privateSubdirs) groups[type] = [];
  return groups;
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

function collectAudioKeysFromRaw(groups) {
  const keys = new Set();
  for (const { data } of groups.vocab) {
    if (Array.isArray(data?.words)) {
      for (const word of data.words) {
        if (typeof word?.audioKey === 'string') keys.add(word.audioKey);
      }
    }
  }
  for (const type of ['listening_p1', 'listening_p2', 'listening_p3', 'listening_p4']) {
    for (const { data } of groups[type]) {
      if (typeof data?.audioKey === 'string') keys.add(data.audioKey);
      if (Array.isArray(data?.questions)) {
        for (const q of data.questions) {
          if (typeof q?.audioKey === 'string') keys.add(q.audioKey);
        }
      }
    }
  }
  for (const { data } of groups.exams) {
    if (Array.isArray(data?.audioSets)) {
      for (const set of data.audioSets) {
        if (typeof set?.audioKey === 'string') keys.add(set.audioKey);
      }
    }
    if (Array.isArray(data?.questions)) {
      for (const q of data.questions) {
        if (typeof q?.audioKey === 'string') keys.add(q.audioKey);
      }
    }
  }
  return keys;
}

export async function loadPrivateContent(privateDir) {
  const groups = createEmptyPrivateGroups();
  const baseResult = {
    exists: false,
    dir: privateDir,
    groups,
    audioManifest: null,
    audioManifestError: null,
    audioFileStats: new Map(),
    dirError: null,
  };

  let rootStats;
  try {
    rootStats = await stat(privateDir);
  } catch (error) {
    if (error.code === 'ENOENT') return baseResult;
    return { ...baseResult, dirError: '비공개 콘텐츠 폴더를 읽을 수 없습니다.' };
  }
  if (!rootStats.isDirectory()) {
    return { ...baseResult, dirError: 'EB_CONTENT_DIR 경로가 디렉토리가 아닙니다.' };
  }
  baseResult.exists = true;

  for (const [type, segments] of privateSubdirs) {
    const dir = join(privateDir, ...segments);
    const relPrefix = segments.join('/');
    let names;
    try {
      names = await readdir(dir);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      groups[type].push({ file: relPrefix, error: '폴더를 읽을 수 없습니다.' });
      continue;
    }

    const jsonNames = names
      .filter((name) => /\.json$/i.test(name))
      .filter((name) => !(type === 'vocab' && name === 'sources-license.json'))
      .sort();

    groups[type] = await Promise.all(jsonNames.map(async (name) => {
      const file = relPrefix + '/' + name;
      let raw;
      try {
        raw = await readFile(join(dir, name), 'utf8');
      } catch {
        return { file, error: '파일을 읽을 수 없습니다.' };
      }
      try {
        return { file, data: JSON.parse(raw) };
      } catch {
        return { file, error: 'JSON 문법이 올바르지 않습니다.' };
      }
    }));
  }

  const manifestPath = join(privateDir, 'audio-manifest.json');
  try {
    const rawManifest = await readFile(manifestPath, 'utf8');
    try {
      baseResult.audioManifest = JSON.parse(rawManifest);
    } catch {
      baseResult.audioManifestError = 'audio-manifest.json의 JSON 문법이 올바르지 않습니다.';
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      baseResult.audioManifestError = 'audio-manifest.json을 읽을 수 없습니다.';
    }
  }

  if (isObject(baseResult.audioManifest)) {
    const keys = collectAudioKeysFromRaw(groups);
    for (const key of Object.keys(baseResult.audioManifest)) keys.add(key);
    await Promise.all([...keys].map(async (key) => {
      const target = safeSubpath(privateDir, key);
      if (!target) {
        baseResult.audioFileStats.set(key, { exists: false, size: 0, unsafePath: true });
        return;
      }
      try {
        const info = await stat(target);
        baseResult.audioFileStats.set(key, { exists: info.isFile(), size: info.size });
      } catch {
        baseResult.audioFileStats.set(key, { exists: false, size: 0 });
      }
    }));
  }

  return baseResult;
}

export async function loadAllContent(root, env = process.env) {
  const privateDir = resolvePrivateContentDir(root, env);
  const [lessonFiles, privateData] = await Promise.all([
    loadLessons(root),
    loadPrivateContent(privateDir),
  ]);
  return { lessonFiles, privateData };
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
  if (visible && forbiddenPattern.test(value)) report(field + '에 금지된 표현이 있습니다.');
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

function checkReview(item, sources, report, { checkForbidden = false } = {}) {
  if (!Object.hasOwn(item, 'review') && item.status === 'draft') return;
  const review = item.review;
  if (!checkObject(review, ['draftModel', 'reviewModel', 'reviewedOn', 'sourceIds', 'changes', 'sha256'], report, 'review')) {
    return;
  }
  const hasDraftModel = checkText(review.draftModel, 'review.draftModel', report, checkForbidden);
  const hasReviewModel = checkText(review.reviewModel, 'review.reviewModel', report, checkForbidden);
  if (hasDraftModel && hasReviewModel && normalize(review.draftModel) === normalize(review.reviewModel)) {
    report('초안 AI와 검수 AI가 같습니다.');
  }
  if (!isDate(review.reviewedOn)) report('review.reviewedOn에 실제 날짜를 YYYY-MM-DD 형식으로 입력해야 합니다.');
  const min = item.status === 'draft' ? 0 : 1;
  for (const id of checkArray(review.sourceIds, 'review.sourceIds', report, { min })) {
    if (checkText(id, 'review.sourceIds 원소', report, checkForbidden) && !sources.has(id)) report('없는 자료 참조 ' + id);
  }
  for (const change of checkArray(review.changes, 'review.changes', report)) {
    checkText(change, 'review.changes 원소', report, checkForbidden);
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
  const counts = emptyStatusCounts();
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

function buildInflections(word) {
  const base = normalize(word);
  const forms = new Set([base]);
  const irregular = irregularForms.get(base);
  if (irregular) {
    for (const form of irregular) forms.add(form);
  }
  forms.add(base + 's');
  forms.add(base + 'es');
  forms.add(base + 'ed');
  forms.add(base + 'd');
  forms.add(base + 'ing');
  forms.add(base + 'er');
  forms.add(base + 'est');
  forms.add(base + 'ly');
  if (base.endsWith('e') && base.length > 1) {
    const stem = base.slice(0, -1);
    forms.add(stem + 'ing');
    forms.add(stem + 'ed');
    forms.add(stem + 'er');
    forms.add(stem + 'est');
    forms.add(stem + 'es');
  }
  if (/[bcdfghjklmnpqrstvwxyz]y$/.test(base) && base.length > 1) {
    const stem = base.slice(0, -1);
    forms.add(stem + 'ies');
    forms.add(stem + 'ied');
    forms.add(stem + 'ier');
    forms.add(stem + 'iest');
    forms.add(stem + 'ily');
  }
  if (base.endsWith('ie') && base.length > 2) {
    forms.add(base.slice(0, -2) + 'ying');
  }
  if (base.endsWith('ic') && base.length > 2) {
    forms.add(base + 'ked');
    forms.add(base + 'king');
  }
  if (/[aeiou][bcdfghjklmnpqrstvz]$/.test(base) && base.length >= 3) {
    const doubled = base + base.at(-1);
    forms.add(doubled + 'ed');
    forms.add(doubled + 'ing');
    forms.add(doubled + 'er');
    forms.add(doubled + 'est');
  }
  return forms;
}

export function exampleContainsHeadword(exampleEn, headword) {
  if (!isText(exampleEn) || !isText(headword)) return false;
  const rawTokens = exampleEn.toLowerCase().match(/[a-z]+(?:'[a-z]+)?/g) ?? [];
  const tokenSet = new Set();
  for (const item of rawTokens) {
    tokenSet.add(item);
    if (item.endsWith("'s")) tokenSet.add(item.slice(0, -2));
  }
  const parts = headword.toLowerCase().match(/[a-z]+/g) ?? [];
  if (!parts.length) return false;
  return parts.every((part) => {
    const forms = buildInflections(part);
    for (const form of forms) {
      if (tokenSet.has(form)) return true;
    }
    return false;
  });
}

function checkPrivateSources(sourcesValue, idPrefix, idPattern, seenIds, file, report, remember) {
  const sources = new Set();
  for (const [index, source] of checkArray(sourcesValue, 'sources', report).entries()) {
    const id = isText(source?.id) ? source.id : 'sources[' + index + ']';
    const issue = (reason) => report(reason, id);
    if (!checkObject(source, ['id', 'title', 'url', 'checkedOn'], issue)) continue;
    if (checkText(source.id, 'id', issue, true)) {
      if (!source.id.startsWith(idPrefix + '-R-') || !idPattern.test(source.id)) {
        issue('자료 ID 형식이 올바르지 않습니다.');
      }
      remember(seenIds, source.id, 'ID', file + ' ' + id, issue);
      sources.add(source.id);
    }
    checkText(source.title, 'title', issue, true);
    // sources.url만 금지어(/toeic|토익/i) 검사 예외
    if (!isHttps(source.url)) issue('url에 올바른 HTTPS URL을 입력해야 합니다.');
    if (!isDate(source.checkedOn)) issue('checkedOn에 실제 날짜를 YYYY-MM-DD 형식으로 입력해야 합니다.');
  }
  return sources;
}

function checkMultipleChoice(question, expectedOptionCount, report) {
  const options = checkArray(question.options, 'options', report, { exact: expectedOptionCount });
  const seenOptions = new Set();
  for (const [index, option] of options.entries()) {
    if (checkText(option, 'options[' + index + ']', report, true)) {
      const normalized = normalizeSpaces(option);
      if (seenOptions.has(normalized)) {
        report('보기 중복: options[' + index + ']');
      } else {
        seenOptions.add(normalized);
      }
    }
  }
  if (!Number.isInteger(question.answerIndex) || question.answerIndex < 0 || question.answerIndex >= expectedOptionCount) {
    report('answerIndex는 0~' + (expectedOptionCount - 1) + ' 사이의 정수여야 합니다.');
    return null;
  }
  return question.answerIndex;
}

function checkGrammarBlank(stem, report) {
  const blanks = stem.match(/_{3,}/g) ?? [];
  if (blanks.length !== 1 || blanks[0] !== '_____') {
    report('문법 빈칸(_____)은 정확히 1개여야 합니다.');
  }
}

function checkAnswerBias(file, biasGroups, warnings) {
  const letters = ['A', 'B', 'C', 'D'];
  for (const [optionCount, indices] of biasGroups.entries()) {
    if (indices.length < optionCount) continue;
    const freq = Array(optionCount).fill(0);
    for (const idx of indices) freq[idx]++;
    const ratios = freq.map((count) => count / indices.length);
    if (ratios.some((ratio) => ratio < 0.15 || ratio > 0.35)) {
      const summary = ratios.map((ratio, i) => letters[i] + '=' + (ratio * 100).toFixed(1) + '%').join(', ');
      warnings.push(file + ' · (정답 편향) · 정답 위치 분포가 권장 범위(15~35%) 밖입니다: ' + summary);
    }
  }
}

function checkScriptAndTranslation(container, part, report) {
  const allowedVoices = new Set();
  const profile = checkArray(container.accentProfile, 'accentProfile', report, { min: 1 });
  for (const [index, voice] of profile.entries()) {
    if (checkText(voice, 'accentProfile[' + index + ']', report, true)) {
      if (!voicePattern.test(voice)) {
        report('accentProfile[' + index + '] 형식이 올바르지 않습니다. (예: en-US-female)');
      } else {
        allowedVoices.add(voice);
      }
    }
  }

  const script = checkArray(container.script, 'script', report, { min: 1 });
  const scriptSpeakers = [];
  const distinctSpeakers = new Set();
  for (const [index, turn] of script.entries()) {
    const loc = 'script[' + index + ']';
    if (!checkObject(turn, ['speaker', 'voice', 'text'], report, loc)) continue;
    if (checkText(turn.speaker, loc + '.speaker', report, true)) {
      if (!speakerPattern.test(turn.speaker)) {
        report(loc + '.speaker 형식이 올바르지 않습니다. (W, M, W1~W9, M1~M9, N)');
      } else {
        scriptSpeakers.push(turn.speaker);
        distinctSpeakers.add(turn.speaker);
      }
    }
    if (checkText(turn.voice, loc + '.voice', report, true)) {
      if (!voicePattern.test(turn.voice)) {
        report(loc + '.voice 형식이 올바르지 않습니다. (예: en-GB-female)');
      } else if (allowedVoices.size && !allowedVoices.has(turn.voice)) {
        report(loc + '.voice가 accentProfile에 없습니다: ' + turn.voice);
      }
    }
    checkText(turn.text, loc + '.text', report, true);
  }
  if (part === 3 && distinctSpeakers.size < 2) {
    report('Part 3 대화(script)에는 서로 다른 화자가 2명 이상이어야 합니다.');
  }

  const translation = checkArray(container.translation, 'translation', report, { min: 1 });
  const translationSpeakers = [];
  for (const [index, turn] of translation.entries()) {
    const loc = 'translation[' + index + ']';
    if (!checkObject(turn, ['speaker', 'text'], report, loc)) continue;
    if (checkText(turn.speaker, loc + '.speaker', report, true)) {
      if (!speakerPattern.test(turn.speaker)) {
        report(loc + '.speaker 형식이 올바르지 않습니다. (W, M, W1~W9, M1~M9, N)');
      } else {
        translationSpeakers.push(turn.speaker);
      }
    }
    checkText(turn.text, loc + '.text', report, true);
  }
  if (script.length && translation.length) {
    if (script.length !== translation.length) {
      report('script와 translation의 대사 수가 일치하지 않습니다.');
    } else if (
      scriptSpeakers.length === script.length &&
      translationSpeakers.length === translation.length &&
      scriptSpeakers.some((sp, i) => sp !== translationSpeakers[i])
    ) {
      report('script와 translation의 화자 순서가 일치하지 않습니다.');
    }
  }
}

function checkPassages(passagesValue, report, { requireId = false } = {}) {
  const passages = checkArray(passagesValue, 'passages', report, { min: 1 });
  const byId = new Map();
  const requiredFields = requireId ? ['id', 'label', 'title', 'body'] : ['label', 'title', 'body'];
  for (const [index, passage] of passages.entries()) {
    const loc = 'passages[' + index + ']';
    if (!checkObject(passage, requiredFields, report, loc, ['meta'])) continue;
    if (requireId && checkText(passage.id, loc + '.id', report, true)) {
      if (byId.has(passage.id)) report(loc + '.id 중복: ' + passage.id);
      else byId.set(passage.id, passage);
    }
    checkText(passage.label, loc + '.label', report, true);
    checkText(passage.title, loc + '.title', report, true);
    checkText(passage.body, loc + '.body', report, true);
    if (Object.hasOwn(passage, 'meta') && passage.meta !== null) {
      checkText(passage.meta, loc + '.meta', report, true);
    }
  }
  return { passages, byId };
}

function checkPart6BodyMarkers(body, questions, report) {
  const markerCounts = new Map();
  for (const match of body.matchAll(/\[(\d+)\]/g)) {
    const num = Number(match[1]);
    markerCounts.set(num, (markerCounts.get(num) ?? 0) + 1);
  }
  const expected = [1, 2, 3, 4];
  const invalidMarkers = [...markerCounts.keys()].filter((num) => !expected.includes(num));
  if (invalidMarkers.length) {
    report('Part 6 본문에 [1]~[4] 외의 표식이 있습니다: ' + invalidMarkers.map((n) => '[' + n + ']').join(', '));
  }
  for (const num of expected) {
    const count = markerCounts.get(num) ?? 0;
    if (count !== 1) {
      report('Part 6 본문에 [' + num + '] 표식이 정확히 1개 있어야 합니다. 현재 ' + count + '개입니다.');
    }
  }
  if (questions.length !== 4) {
    report('Part 6 본문 표식([1]~[4])과 문항 수가 일치하지 않습니다. 현재 ' + questions.length + '문항입니다.');
  }
  const seenBlanks = new Set();
  for (const q of questions) {
    const qId = isText(q?.id) ? q.id : '(문항)';
    if (!Number.isInteger(q?.blankNumber) || q.blankNumber < 1 || q.blankNumber > 4) {
      report('Part 6 blankNumber는 1~4 사이의 정수여야 합니다.', qId);
    } else if (seenBlanks.has(q.blankNumber)) {
      report('Part 6 blankNumber 중복: ' + q.blankNumber, qId);
    } else {
      seenBlanks.add(q.blankNumber);
    }
  }
}

export function validateAllContent(lessonFiles, privateData = null) {
  const lessonResult = validateLessons(lessonFiles);
  const errors = [...lessonResult.errors];
  const warnings = [];
  const typeCounts = {};
  for (const type of contentTypes) typeCounts[type] = emptyStatusCounts();
  typeCounts.lessons = { ...lessonResult.counts };

  const seenIds = new Map();
  const legacyByWord = new Map();
  const legacyById = new Map();
  const legacyMeanings = new Map();
  const allWordIds = new Set();

  for (const { file, lesson } of lessonResult.lessons) {
    if (Array.isArray(lesson.sources)) {
      for (const source of lesson.sources) {
        if (isText(source?.id)) seenIds.set(source.id, file + ' ' + source.id);
      }
    }
    for (const group of Object.keys(itemGroups)) {
      if (!Array.isArray(lesson[group])) continue;
      for (const item of lesson[group]) {
        if (isText(item?.id)) seenIds.set(item.id, file + ' ' + item.id);
        if (group === 'words' && isText(item?.id) && isText(item?.english) && isText(item?.meaning)) {
          const normEn = normalize(item.english);
          const normKo = normalize(item.meaning);
          legacyByWord.set(normEn, item.id);
          legacyById.set(item.id, { english: normEn, meaning: normKo });
          legacyMeanings.set(normKo, item.id);
          allWordIds.add(item.id);
        }
      }
    }
  }

  const privateContent = createEmptyPrivateGroups();
  if (privateData?.dirError) {
    errors.push('(비공개 콘텐츠) · (폴더) · ' + privateData.dirError);
  }

  function remember(seen, value, label, location, report) {
    if (seen.has(value)) report(label + ' 중복 (처음 나온 곳 ' + seen.get(value) + ')');
    else seen.set(value, location);
  }

  const groups = privateData?.groups ?? createEmptyPrivateGroups();
  const seenVocabWords = new Map();
  const seenVocabMeanings = new Map();
  const seenLegacyLinks = new Map();
  const vocabRefChecks = [];
  const audioRefs = [];

  // 1. Vocab packs
  for (const { file, data, error } of groups.vocab) {
    const report = (reason, id = '(단어 팩)') => errors.push(file + ' · ' + id + ' · ' + reason);
    if (error) {
      report(error);
      continue;
    }
    if (!checkObject(data, ['packId', 'stage', 'topic', 'license', 'sources', 'words'], report)) continue;
    const validPackId = isText(data.packId) && /^V(?!000)\d{3}$/.test(data.packId);
    if (!validPackId) {
      report('packId는 V001~V999 형식이어야 합니다.');
    } else {
      if (file.split('/').at(-1) !== data.packId + '.json') {
        report('파일명과 packId가 일치하지 않습니다.', data.packId);
      }
      remember(seenIds, data.packId, 'ID', file, (reason) => report(reason, data.packId));
    }
    if (!isStage(data.stage)) report('stage는 2~5 사이의 정수여야 합니다.');
    checkText(data.topic, 'topic', report, true);
    checkText(data.license, 'license', report, true);

    const sources = checkPrivateSources(
      data.sources,
      validPackId ? data.packId : 'V000',
      /^V(?!000)\d{3}-R-[A-Z0-9][A-Z0-9-]*$/,
      seenIds,
      file,
      report,
      remember,
    );

    const words = checkArray(data.words, 'words', report, { min: 1 });
    for (const [index, word] of words.entries()) {
      const id = isText(word?.id) ? word.id : 'words[' + index + ']';
      const issue = (reason) => report(reason, id);
      const location = file + ' ' + id;
      if (!checkObject(
        word,
        ['id', 'english', 'partOfSpeech', 'meaning', 'sourceList', 'sourceRank', 'legacyWordId', 'collocation', 'example', 'audioKey', 'status'],
        issue,
        '',
        ['reviewMode', 'review'],
      )) continue;

      const validId = typeof word.id === 'string' && validPackId
        && word.id.startsWith(data.packId + '-W')
        && /^V(?!000)\d{3}-W(?!00)\d{2}$/.test(word.id);
      if (!validId) issue('단어 ID 형식이 올바르지 않습니다. (예: V001-W01)');
      if (isText(word.id)) {
        remember(seenIds, word.id, 'ID', location, issue);
        allWordIds.add(word.id);
      }

      if (statuses.includes(word.status)) typeCounts.vocab[word.status]++;
      else issue('status는 draft, reviewed, approved 중 하나여야 합니다.');
      if (Object.hasOwn(word, 'reviewMode') && !reviewModes.includes(word.reviewMode)) {
        issue('reviewMode는 auto, sample-sol, full-sol 중 하나여야 합니다.');
      }
      checkReview(word, sources, issue, { checkForbidden: true });

      const hasEnglish = checkText(word.english, 'english', issue, true);
      checkText(word.partOfSpeech, 'partOfSpeech', issue, true);
      const hasMeaning = checkText(word.meaning, 'meaning', issue, true);
      if (!sourceLists.includes(word.sourceList)) issue('sourceList는 NGSL 또는 TSL이어야 합니다.');
      if (!Number.isInteger(word.sourceRank) || word.sourceRank < 1) {
        issue('sourceRank는 1 이상의 정수여야 합니다.');
      }
      checkText(word.collocation, 'collocation', issue, true);

      let validLegacyLink = false;
      if (word.legacyWordId !== null && (typeof word.legacyWordId !== 'string' || !/^L\d{2}-W(?!00)\d{2}$/.test(word.legacyWordId))) {
        issue('legacyWordId는 null 또는 L01-W01 형식이어야 합니다.');
      }
      if (hasEnglish) {
        const normEn = normalize(word.english);
        remember(seenVocabWords, normEn, '표제어', location, issue);
        const expectedLegacyId = legacyByWord.get(normEn);
        if (expectedLegacyId) {
          if (word.legacyWordId === null) {
            issue('기존 1~20강 단어와 중복됩니다. legacyWordId를 ' + expectedLegacyId + '(으)로 연결해야 합니다.');
          } else if (word.legacyWordId !== expectedLegacyId) {
            issue('legacyWordId가 기존 1~20강 단어 ID(' + expectedLegacyId + ')와 일치하지 않습니다.');
          } else {
            validLegacyLink = true;
            remember(seenLegacyLinks, word.legacyWordId, 'legacyWordId', location, issue);
          }
        } else if (word.legacyWordId !== null) {
          if (!legacyById.has(word.legacyWordId)) {
            issue('없는 기존 1~20강 단어 참조 legacyWordId: ' + word.legacyWordId);
          } else {
            issue('legacyWordId(' + word.legacyWordId + ')가 다른 기존 단어와 연결되어 있습니다.');
          }
        }
      }

      if (hasMeaning) {
        const normKo = normalize(word.meaning);
        remember(seenVocabMeanings, normKo, '단어 뜻', location, issue);
        const existingLessonWordId = legacyMeanings.get(normKo);
        if (existingLessonWordId && (!validLegacyLink || word.legacyWordId !== existingLessonWordId)) {
          issue('단어 뜻이 기존 1~20강 단어(' + existingLessonWordId + ')와 중복됩니다.');
        }
      }

      if (checkObject(word.example, ['en', 'ko'], issue, 'example')) {
        const hasEn = checkText(word.example.en, 'example.en', issue, true);
        checkText(word.example.ko, 'example.ko', issue, true);
        if (hasEn) {
          const trimmed = word.example.en.trim();
          if (!/[.?!]$/.test(trimmed)) {
            issue('example.en은 문장부호(., ?, !)로 끝나야 합니다.');
          }
          const wordCount = trimmed.split(/\s+/).length;
          if (wordCount < 4 || wordCount > 18) {
            issue('example.en은 4~18단어여야 합니다. 현재 ' + wordCount + '단어입니다.');
          }
          if (hasEnglish && !exampleContainsHeadword(trimmed, word.english)) {
            issue('example.en에 표제어(' + word.english + ')가 포함되어야 합니다.');
          }
        }
      }

      if (checkText(word.audioKey, 'audioKey', issue, true)) {
        if (!vocabAudioKeyPattern.test(word.audioKey) || (validId && word.audioKey !== 'vocab/' + word.id + '.mp3')) {
          issue('audioKey 형식이 올바르지 않습니다. (예: vocab/' + (validId ? word.id : 'V001-W01') + '.mp3)');
        } else {
          audioRefs.push({ file, id, audioKey: word.audioKey, kind: 'vocab' });
        }
      }
    }
    const approvedCount = words.filter((word) => word?.status === 'approved').length;
    if (approvedCount > 0 && approvedCount < words.length) {
      const pending = words
        .map((word, idx) => ({
          id: isText(word?.id) ? word.id : 'words[' + idx + ']',
          status: word?.status,
        }))
        .filter(({ status }) => status !== 'approved');
      warnings.push(
        file + ' · (부분 승인) · 승인된 단어 ' + approvedCount + '/' + words.length +
        '개만 있어 내보내기에서 팩 전체가 제외됩니다. ' +
        pending.map(({ id, status }) => id + '(' + status + ')').join(', '),
      );
    }
    privateContent.vocab.push({ file, data });
  }

  // 2. Grammar units
  for (const { file, data, error } of groups.grammar) {
    const report = (reason, id = '(문법 단원)') => errors.push(file + ' · ' + id + ' · ' + reason);
    if (error) {
      report(error);
      continue;
    }
    if (!checkObject(data, ['unitId', 'stage', 'title', 'grammarTag', 'sources', 'lessonCards', 'questions'], report)) continue;
    const validUnitId = isText(data.unitId) && /^G(?!00)\d{2}$/.test(data.unitId);
    if (!validUnitId) {
      report('unitId는 G01~G99 형식이어야 합니다.');
    } else {
      if (file.split('/').at(-1) !== data.unitId + '.json') {
        report('파일명과 unitId가 일치하지 않습니다.', data.unitId);
      }
      remember(seenIds, data.unitId, 'ID', file, (reason) => report(reason, data.unitId));
    }
    if (!isStage(data.stage)) report('stage는 2~5 사이의 정수여야 합니다.');
    checkText(data.title, 'title', report, true);
    checkText(data.grammarTag, 'grammarTag', report, true);

    const sources = checkPrivateSources(
      data.sources,
      validUnitId ? data.unitId : 'G00',
      /^G(?!00)\d{2}-R-[A-Z0-9][A-Z0-9-]*$/,
      seenIds,
      file,
      report,
      remember,
    );

    const cards = checkArray(data.lessonCards, 'lessonCards', report, { min: 1 });
    for (const [index, card] of cards.entries()) {
      const id = isText(card?.id) ? card.id : 'lessonCards[' + index + ']';
      const issue = (reason) => report(reason, id);
      if (!checkObject(card, ['id', 'heading', 'body', 'exampleEn', 'exampleKo', 'status'], issue, '', ['review'])) continue;
      const validId = typeof card.id === 'string' && validUnitId
        && card.id.startsWith(data.unitId + '-C')
        && /^G(?!00)\d{2}-C(?!00)\d{2}$/.test(card.id);
      if (!validId) issue('개념 카드 ID 형식이 올바르지 않습니다. (예: G01-C01)');
      if (isText(card.id)) remember(seenIds, card.id, 'ID', file + ' ' + id, issue);
      if (statuses.includes(card.status)) typeCounts.grammar[card.status]++;
      else issue('status는 draft, reviewed, approved 중 하나여야 합니다.');
      checkReview(card, sources, issue, { checkForbidden: true });
      checkText(card.heading, 'heading', issue, true);
      checkText(card.body, 'body', issue, true);
      checkText(card.exampleEn, 'exampleEn', issue, true);
      checkText(card.exampleKo, 'exampleKo', issue, true);
    }

    const biasGroups = new Map([[4, []]]);
    const questions = checkArray(data.questions, 'questions', report, { min: 1 });
    for (const [index, q] of questions.entries()) {
      const id = isText(q?.id) ? q.id : 'questions[' + index + ']';
      const issue = (reason) => report(reason, id);
      if (!checkObject(
        q,
        ['id', 'stem', 'options', 'answerIndex', 'translation', 'explanation', 'grammarTag', 'status'],
        issue,
        '',
        ['vocabRefs', 'review'],
      )) continue;
      const validId = typeof q.id === 'string' && validUnitId
        && q.id.startsWith(data.unitId + '-Q')
        && /^G(?!00)\d{2}-Q(?!00)\d{2}$/.test(q.id);
      if (!validId) issue('문법 문항 ID 형식이 올바르지 않습니다. (예: G01-Q01)');
      if (isText(q.id)) remember(seenIds, q.id, 'ID', file + ' ' + id, issue);
      if (statuses.includes(q.status)) typeCounts.grammar[q.status]++;
      else issue('status는 draft, reviewed, approved 중 하나여야 합니다.');
      checkReview(q, sources, issue, { checkForbidden: true });

      if (checkText(q.stem, 'stem', issue, true)) checkGrammarBlank(q.stem, issue);
      const ans = checkMultipleChoice(q, 4, issue);
      if (ans !== null) biasGroups.get(4).push(ans);
      checkText(q.translation, 'translation', issue, true);
      checkText(q.explanation, 'explanation', issue, true);
      checkText(q.grammarTag, 'grammarTag', issue, true);
      if (Object.hasOwn(q, 'vocabRefs')) {
        const refs = checkArray(q.vocabRefs, 'vocabRefs', issue);
        vocabRefChecks.push({ file, id, refs });
      }
    }
    checkAnswerBias(file, biasGroups, warnings);
    privateContent.grammar.push({ file, data });
  }

  // 3. Reading Part 6 & Part 7
  for (const part of [6, 7]) {
    const type = part === 6 ? 'reading_p6' : 'reading_p7';
    const setIdRegex = part === 6 ? /^R6-(?!000)\d{3}$/ : /^R7-(?!000)\d{3}$/;
    const sourceIdRegex = part === 6 ? /^R6-(?!000)\d{3}-R-[A-Z0-9][A-Z0-9-]*$/ : /^R7-(?!000)\d{3}-R-[A-Z0-9][A-Z0-9-]*$/;
    const qIdRegex = part === 6 ? /^R6-(?!000)\d{3}-Q(?!00)\d{2}$/ : /^R7-(?!000)\d{3}-Q(?!00)\d{2}$/;

    for (const { file, data, error } of groups[type]) {
      const report = (reason, id = '(독해 세트)') => errors.push(file + ' · ' + id + ' · ' + reason);
      if (error) {
        report(error);
        continue;
      }
      const requiredTop = part === 7
        ? ['setId', 'part', 'stage', 'passageType', 'passages', 'questions', 'sources']
        : ['setId', 'part', 'stage', 'passages', 'questions', 'sources'];
      const optionalTop = part === 7 ? [] : ['passageType'];
      if (!checkObject(data, requiredTop, report, '', optionalTop)) continue;

      const validSetId = isText(data.setId) && setIdRegex.test(data.setId);
      if (!validSetId) {
        report('setId는 R' + part + '-001~R' + part + '-999 형식이어야 합니다.');
      } else {
        if (file.split('/').at(-1) !== data.setId + '.json') {
          report('파일명과 setId가 일치하지 않습니다.', data.setId);
        }
        remember(seenIds, data.setId, 'ID', file, (reason) => report(reason, data.setId));
      }
      if (data.part !== part) report('part는 ' + part + '이어야 합니다.');
      if (!isStage(data.stage)) report('stage는 2~5 사이의 정수여야 합니다.');

      const sources = checkPrivateSources(
        data.sources,
        validSetId ? data.setId : 'R' + part + '-000',
        sourceIdRegex,
        seenIds,
        file,
        report,
        remember,
      );

      const { passages } = checkPassages(data.passages, report);
      if (part === 7) {
        if (!Object.hasOwn(passageTypes, data.passageType)) {
          report('passageType은 single, double, triple 중 하나여야 합니다.');
        } else if (passages.length !== passageTypes[data.passageType]) {
          report('passageType(' + data.passageType + ')에 맞는 passages 개수는 ' + passageTypes[data.passageType] + '개여야 합니다.');
        }
      } else {
        if (Object.hasOwn(data, 'passageType') && data.passageType !== 'single') {
          report('Part 6 passageType은 single이어야 합니다.');
        }
        if (passages.length !== 1) {
          report('Part 6 passages 항목은 정확히 1개여야 합니다.');
        }
      }

      const biasGroups = new Map([[4, []]]);
      const questions = checkArray(data.questions, 'questions', report, { min: 1 });
      if (part === 6 && passages.length === 1 && isText(passages[0]?.body)) {
        checkPart6BodyMarkers(passages[0].body, questions, report);
      }

      for (const [index, q] of questions.entries()) {
        const id = isText(q?.id) ? q.id : 'questions[' + index + ']';
        const issue = (reason) => report(reason, id);
        const reqQ = part === 6
          ? ['id', 'blankNumber', 'questionType', 'stem', 'options', 'answerIndex', 'explanation', 'status']
          : ['id', 'questionType', 'stem', 'options', 'answerIndex', 'explanation', 'status'];
        if (!checkObject(q, reqQ, issue, '', ['evidenceQuotes', 'review'])) continue;

        const validId = typeof q.id === 'string' && validSetId
          && q.id.startsWith(data.setId + '-Q')
          && qIdRegex.test(q.id);
        if (!validId) issue('독해 문항 ID 형식이 올바르지 않습니다. (예: R' + part + '-001-Q01)');
        if (isText(q.id)) remember(seenIds, q.id, 'ID', file + ' ' + id, issue);
        if (statuses.includes(q.status)) typeCounts[type][q.status]++;
        else issue('status는 draft, reviewed, approved 중 하나여야 합니다.');
        checkReview(q, sources, issue, { checkForbidden: true });

        if (part === 6) {
          if (!part6QuestionTypes.includes(q.questionType)) {
            issue('Part 6 questionType은 grammar, vocab, sentence-insert 중 하나여야 합니다.');
          }
        } else {
          checkText(q.questionType, 'questionType', issue, true);
        }
        checkText(q.stem, 'stem', issue, true);
        const ans = checkMultipleChoice(q, 4, issue);
        if (ans !== null) biasGroups.get(4).push(ans);
        checkText(q.explanation, 'explanation', issue, true);
        if (Object.hasOwn(q, 'evidenceQuotes')) {
          for (const [qi, quote] of checkArray(q.evidenceQuotes, 'evidenceQuotes', issue).entries()) {
            checkText(quote, 'evidenceQuotes[' + qi + ']', issue, true);
          }
        }
      }
      checkAnswerBias(file, biasGroups, warnings);
      privateContent[type].push({ file, data });
    }
  }

  // 4. Listening Part 1~4
  for (const part of [1, 2, 3, 4]) {
    const type = 'listening_p' + part;
    const optionCount = part === 2 ? 3 : 4;
    const setIdRegex = new RegExp('^L' + part + '-(?!000)\\d{3}$');
    const sourceIdRegex = new RegExp('^L' + part + '-(?!000)\\d{3}-R-[A-Z0-9][A-Z0-9-]*$');
    const qIdRegex = new RegExp('^L' + part + '-(?!000)\\d{3}-Q(?!00)\\d{2}$');

    for (const { file, data, error } of groups[type]) {
      const report = (reason, id = '(듣기 세트)') => errors.push(file + ' · ' + id + ' · ' + reason);
      if (error) {
        report(error);
        continue;
      }
      const requiredTop = part === 1
        ? ['setId', 'part', 'stage', 'accentProfile', 'audioKey', 'durationSec', 'imageKey', 'sceneChecklist', 'script', 'translation', 'questions']
        : ['setId', 'part', 'stage', 'accentProfile', 'audioKey', 'durationSec', 'script', 'translation', 'questions'];
      const optionalTop = part === 1 ? ['visual', 'sources'] : ['visual', 'sources', 'imageKey', 'sceneChecklist'];
      if (!checkObject(data, requiredTop, report, '', optionalTop)) continue;

      const validSetId = isText(data.setId) && setIdRegex.test(data.setId);
      if (!validSetId) {
        report('setId는 L' + part + '-001~L' + part + '-999 형식이어야 합니다.');
      } else {
        if (file.split('/').at(-1) !== data.setId + '.json') {
          report('파일명과 setId가 일치하지 않습니다.', data.setId);
        }
        remember(seenIds, data.setId, 'ID', file, (reason) => report(reason, data.setId));
      }
      if (data.part !== part) report('part는 ' + part + '이어야 합니다.');
      if (!isStage(data.stage)) report('stage는 2~5 사이의 정수여야 합니다.');

      const sources = Object.hasOwn(data, 'sources')
        ? checkPrivateSources(
          data.sources,
          validSetId ? data.setId : 'L' + part + '-000',
          sourceIdRegex,
          seenIds,
          file,
          report,
          remember,
        )
        : new Set();

      if (typeof data.durationSec !== 'number' || !Number.isFinite(data.durationSec) || data.durationSec <= 0) {
        report('durationSec는 0보다 큰 숫자여야 합니다.');
      }

      if (checkText(data.audioKey, 'audioKey', report, true)) {
        if (!listeningAudioKeyPattern.test(data.audioKey) || (validSetId && data.audioKey !== 'listening/' + data.setId + '.mp3')) {
          report('audioKey 형식이 올바르지 않습니다. (예: listening/' + (validSetId ? data.setId : 'L' + part + '-001') + '.mp3)');
        } else {
          audioRefs.push({
            file,
            id: validSetId ? data.setId : '(듣기 세트)',
            audioKey: data.audioKey,
            kind: type,
            expectedDurationSec: typeof data.durationSec === 'number' ? data.durationSec : undefined,
          });
        }
      }

      if (part === 1) {
        if (checkText(data.imageKey, 'imageKey', report, true)) {
          if (!part1ImageKeyPattern.test(data.imageKey) || (validSetId && !data.imageKey.startsWith('assets/part1-images/' + data.setId + '.'))) {
            report('Part 1 imageKey 형식이 올바르지 않습니다. (예: assets/part1-images/' + (validSetId ? data.setId : 'L1-001') + '.svg)');
          }
        }
        for (const [ci, item] of checkArray(data.sceneChecklist, 'sceneChecklist', report, { min: 1 }).entries()) {
          checkText(item, 'sceneChecklist[' + ci + ']', report, true);
        }
      }

      if (Object.hasOwn(data, 'visual') && data.visual !== null) {
        if (!isObject(data.visual)) {
          report('visual은 null 또는 객체여야 합니다.');
        } else {
          for (const [k, v] of Object.entries(data.visual)) {
            if (typeof v === 'string' && forbiddenPattern.test(v)) {
              report('visual.' + k + '에 금지된 표현이 있습니다.');
            }
          }
        }
      }

      checkScriptAndTranslation(data, part, report);

      const biasGroups = new Map([[optionCount, []]]);
      const questions = checkArray(data.questions, 'questions', report, { min: 1 });
      for (const [index, q] of questions.entries()) {
        const id = isText(q?.id) ? q.id : 'questions[' + index + ']';
        const issue = (reason) => report(reason, id);
        if (!checkObject(q, ['id', 'stem', 'options', 'answerIndex', 'explanation', 'status'], issue, '', ['audioKey', 'review'])) continue;

        const validId = typeof q.id === 'string' && validSetId
          && q.id.startsWith(data.setId + '-Q')
          && qIdRegex.test(q.id);
        if (!validId) issue('듣기 문항 ID 형식이 올바르지 않습니다. (예: L' + part + '-001-Q01)');
        if (isText(q.id)) remember(seenIds, q.id, 'ID', file + ' ' + id, issue);
        if (statuses.includes(q.status)) typeCounts[type][q.status]++;
        else issue('status는 draft, reviewed, approved 중 하나여야 합니다.');
        checkReview(q, sources, issue, { checkForbidden: true });

        checkText(q.stem, 'stem', issue, true);
        const ans = checkMultipleChoice(q, optionCount, issue);
        if (ans !== null) biasGroups.get(optionCount).push(ans);
        checkText(q.explanation, 'explanation', issue, true);

        if (Object.hasOwn(q, 'audioKey')) {
          if (checkText(q.audioKey, 'audioKey', issue, true)) {
            if (!listeningQuestionAudioKeyPattern.test(q.audioKey) || (validId && q.audioKey !== 'listening/' + q.id + '.mp3')) {
              issue('문항 audioKey 형식이 올바르지 않습니다. (예: listening/' + (validId ? q.id : 'L' + part + '-001-Q01') + '.mp3)');
            } else {
              audioRefs.push({ file, id, audioKey: q.audioKey, kind: type });
            }
          }
        }
      }
      checkAnswerBias(file, biasGroups, warnings);
      privateContent[type].push({ file, data });
    }
  }

  // 5. Exams
  for (const { file, data, error } of groups.exams) {
    const report = (reason, id = '(모의고사)') => errors.push(file + ' · ' + id + ' · ' + reason);
    if (error) {
      report(error);
      continue;
    }
    if (!checkObject(
      data,
      ['examId', 'title', 'stage', 'mode', 'durationMinutes', 'sources', 'questions'],
      report,
      '',
      ['passages', 'audioSets'],
    )) continue;

    const validExamId = isText(data.examId) && /^(?:M\d{2}-half|M(?!00)\d{2})$/.test(data.examId);
    const examPrefix = validExamId ? data.examId.slice(0, 3) : 'M00';
    if (!validExamId) {
      report('examId는 M00-half 또는 M01~M99 형식이어야 합니다.');
    } else {
      if (file.split('/').at(-1) !== data.examId + '.json') {
        report('파일명과 examId가 일치하지 않습니다.', data.examId);
      }
      remember(seenIds, data.examId, 'ID', file, (reason) => report(reason, data.examId));
    }
    checkText(data.title, 'title', report, true);
    if (!isStage(data.stage)) report('stage는 2~5 사이의 정수여야 합니다.');
    if (!['half', 'full'].includes(data.mode)) report('mode는 half 또는 full이어야 합니다.');
    if (!Number.isInteger(data.durationMinutes) || data.durationMinutes <= 0) {
      report('durationMinutes는 1 이상의 정수여야 합니다.');
    }

    const sources = checkPrivateSources(
      data.sources,
      validExamId ? data.examId : 'M00',
      /^M\d{2}(?:-half)?-R-[A-Z0-9][A-Z0-9-]*$/,
      seenIds,
      file,
      report,
      remember,
    );

    const passagesById = Object.hasOwn(data, 'passages')
      ? checkPassages(data.passages, report, { requireId: true }).byId
      : new Map();

    const audioSetsById = new Map();
    if (Object.hasOwn(data, 'audioSets')) {
      for (const [index, set] of checkArray(data.audioSets, 'audioSets', report).entries()) {
        const loc = 'audioSets[' + index + ']';
        if (!checkObject(
          set,
          ['id', 'part', 'accentProfile', 'audioKey', 'durationSec', 'script', 'translation'],
          report,
          loc,
          ['visual', 'imageKey', 'sceneChecklist'],
        )) continue;
        if (checkText(set.id, loc + '.id', report, true)) {
          if (audioSetsById.has(set.id)) report(loc + '.id 중복: ' + set.id);
          else audioSetsById.set(set.id, set);
        }
        if (![1, 2, 3, 4].includes(set.part)) {
          report(loc + '.part는 1~4 중 하나여야 합니다.');
        }
        if (typeof set.durationSec !== 'number' || !Number.isFinite(set.durationSec) || set.durationSec <= 0) {
          report(loc + '.durationSec는 0보다 큰 숫자여야 합니다.');
        }
        if (checkText(set.audioKey, loc + '.audioKey', report, true)) {
          if (!examAudioKeyPattern.test(set.audioKey)) {
            report(loc + '.audioKey 형식이 올바르지 않습니다.');
          } else if ([1, 2, 3, 4].includes(set.part)) {
            audioRefs.push({
              file,
              id: isText(set.id) ? set.id : loc,
              audioKey: set.audioKey,
              kind: 'listening_p' + set.part,
              expectedDurationSec: typeof set.durationSec === 'number' ? set.durationSec : undefined,
            });
          }
        }
        if (set.part === 1) {
          if (checkText(set.imageKey, loc + '.imageKey', report, true) && !examImageKeyPattern.test(set.imageKey)) {
            report(loc + '.imageKey 형식이 올바르지 않습니다.');
          }
          for (const [ci, item] of checkArray(set.sceneChecklist, loc + '.sceneChecklist', report, { min: 1 }).entries()) {
            checkText(item, loc + '.sceneChecklist[' + ci + ']', report, true);
          }
        }
        checkScriptAndTranslation(set, set.part, (reason) => report(reason, isText(set.id) ? set.id : loc));
      }
    }

    const biasGroups = new Map([[3, []], [4, []]]);
    const part6Groups = new Map();
    const questions = checkArray(data.questions, 'questions', report, { min: 1 });
    for (const [index, q] of questions.entries()) {
      const id = isText(q?.id) ? q.id : 'questions[' + index + ']';
      const issue = (reason) => report(reason, id);
      if (!checkObject(
        q,
        ['id', 'section', 'part', 'stem', 'options', 'answerIndex', 'explanation', 'status'],
        issue,
        '',
        ['grammarTag', 'questionType', 'translation', 'passageIds', 'audioSetId', 'audioKey', 'imageKey', 'sceneChecklist', 'blankNumber', 'evidenceQuotes', 'vocabRefs', 'review'],
      )) continue;

      const validId = typeof q.id === 'string' && validExamId
        && q.id.startsWith(examPrefix + '-Q')
        && /^M\d{2}-Q(?!000)\d{3}$/.test(q.id);
      if (!validId) issue('모의고사 문항 ID 형식이 올바르지 않습니다. (예: ' + examPrefix + '-Q001)');
      if (isText(q.id)) remember(seenIds, q.id, 'ID', file + ' ' + id, issue);
      if (statuses.includes(q.status)) typeCounts.exams[q.status]++;
      else issue('status는 draft, reviewed, approved 중 하나여야 합니다.');
      checkReview(q, sources, issue, { checkForbidden: true });

      const validSection = q.section === 'LC' || q.section === 'RC';
      if (!validSection) issue('section은 LC 또는 RC여야 합니다.');
      const validPart = (q.section === 'LC' && [1, 2, 3, 4].includes(q.part))
        || (q.section === 'RC' && [5, 6, 7].includes(q.part));
      if (validSection && !validPart) {
        issue('section(' + q.section + ')과 part(' + q.part + ') 조합이 올바르지 않습니다.');
      }

      const expectedOptionCount = q.part === 2 ? 3 : 4;
      const hasStem = checkText(q.stem, 'stem', issue, true);
      if (hasStem && q.part === 5) checkGrammarBlank(q.stem, issue);
      const ans = checkMultipleChoice(q, expectedOptionCount, issue);
      if (ans !== null) biasGroups.get(expectedOptionCount).push(ans);
      checkText(q.explanation, 'explanation', issue, true);

      if (Object.hasOwn(q, 'grammarTag')) checkText(q.grammarTag, 'grammarTag', issue, true);
      if (Object.hasOwn(q, 'questionType')) checkText(q.questionType, 'questionType', issue, true);
      if (Object.hasOwn(q, 'translation')) checkText(q.translation, 'translation', issue, true);
      if (Object.hasOwn(q, 'passageIds')) {
        const pIds = checkArray(q.passageIds, 'passageIds', issue, { min: 1 });
        for (const pId of pIds) {
          if (checkText(pId, 'passageIds 원소', issue, true) && !passagesById.has(pId)) {
            issue('없는 지문 참조 ' + pId);
          }
        }
        if (q.part === 6 && pIds.length === 1 && passagesById.has(pIds[0])) {
          const list = part6Groups.get(pIds[0]) ?? [];
          list.push(q);
          part6Groups.set(pIds[0], list);
        }
      }
      if (Object.hasOwn(q, 'audioSetId')) {
        if (checkText(q.audioSetId, 'audioSetId', issue, true) && !audioSetsById.has(q.audioSetId)) {
          issue('없는 오디오 세트 참조 ' + q.audioSetId);
        }
      }
      if (Object.hasOwn(q, 'audioKey')) {
        if (checkText(q.audioKey, 'audioKey', issue, true)) {
          if (!examAudioKeyPattern.test(q.audioKey)) {
            issue('audioKey 형식이 올바르지 않습니다.');
          } else if ([1, 2, 3, 4].includes(q.part)) {
            audioRefs.push({ file, id, audioKey: q.audioKey, kind: 'listening_p' + q.part });
          }
        }
      }
      if (Object.hasOwn(q, 'imageKey')) {
        if (checkText(q.imageKey, 'imageKey', issue, true) && !examImageKeyPattern.test(q.imageKey)) {
          issue('imageKey 형식이 올바르지 않습니다.');
        }
      }
      if (Object.hasOwn(q, 'sceneChecklist')) {
        for (const [ci, item] of checkArray(q.sceneChecklist, 'sceneChecklist', issue, { min: 1 }).entries()) {
          checkText(item, 'sceneChecklist[' + ci + ']', issue, true);
        }
      }
      if (Object.hasOwn(q, 'evidenceQuotes')) {
        for (const [qi, quote] of checkArray(q.evidenceQuotes, 'evidenceQuotes', issue).entries()) {
          checkText(quote, 'evidenceQuotes[' + qi + ']', issue, true);
        }
      }
      if (Object.hasOwn(q, 'vocabRefs')) {
        const refs = checkArray(q.vocabRefs, 'vocabRefs', issue);
        vocabRefChecks.push({ file, id, refs });
      }
    }

    for (const [passageId, groupQuestions] of part6Groups) {
      const passage = passagesById.get(passageId);
      if (isText(passage?.body)) {
        checkPart6BodyMarkers(passage.body, groupQuestions, (reason, id = passageId) => report(reason, id));
      }
    }
    checkAnswerBias(file, biasGroups, warnings);
    privateContent.exams.push({ file, data });
  }

  // 6. Cross-reference check for vocabRefs
  for (const { file, id, refs } of vocabRefChecks) {
    for (const ref of refs) {
      if (!isText(ref)) {
        errors.push(file + ' · ' + id + ' · vocabRefs 원소는 비어 있지 않은 문자열이어야 합니다.');
      } else if (!allWordIds.has(ref)) {
        errors.push(file + ' · ' + id + ' · 없는 단어 참조 vocabRefs: ' + ref);
      }
    }
  }

  // 7. Audio manifest check (only when audio-manifest.json is present)
  let audioCheck = { skipped: true, reason: 'audio-manifest.json 없음', checked: 0 };
  if (privateData?.audioManifestError) {
    audioCheck = { skipped: false, checked: 0 };
    errors.push('audio-manifest.json · (오디오) · ' + privateData.audioManifestError);
  } else if (privateData && privateData.audioManifest !== null) {
    audioCheck = { skipped: false, checked: 0 };
    const manifest = privateData.audioManifest;
    const stats = privateData.audioFileStats ?? new Map();
    if (!isObject(manifest)) {
      errors.push('audio-manifest.json · (오디오) · 최상위 값은 객체여야 합니다.');
    } else {
      for (const { file, id, audioKey, kind, expectedDurationSec } of audioRefs) {
        audioCheck.checked++;
        const report = (reason) => errors.push(file + ' · ' + id + ' · ' + reason);
        if (!Object.hasOwn(manifest, audioKey)) {
          report('audio-manifest.json에 오디오 항목이 없습니다: ' + audioKey);
          continue;
        }
        const entry = manifest[audioKey];
        if (!checkObject(entry, ['sha256', 'durationSec', 'bytes'], report, 'audio-manifest[' + audioKey + ']', ['speaker', 'accent'])) {
          continue;
        }
        if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
          report('audio-manifest[' + audioKey + '].sha256에 64자리 소문자 SHA-256이 필요합니다.');
        }
        if (!Number.isInteger(entry.bytes) || entry.bytes <= 2048) {
          report('audio-manifest[' + audioKey + '].bytes는 2048바이트보다 큰 정수여야 합니다.');
        }
        const bounds = audioDurationBounds[kind];
        if (typeof entry.durationSec !== 'number' || !Number.isFinite(entry.durationSec) || entry.durationSec <= 0) {
          report('audio-manifest[' + audioKey + '].durationSec는 0보다 큰 숫자여야 합니다.');
        } else if (bounds && (entry.durationSec < bounds[0] || entry.durationSec > bounds[1])) {
          report('오디오 길이(' + entry.durationSec + '초)가 허용 범위(' + bounds[0] + '~' + bounds[1] + '초) 밖입니다: ' + audioKey);
        } else if (expectedDurationSec !== undefined && Math.abs(entry.durationSec - expectedDurationSec) > 0.5) {
          report('오디오 길이가 audio-manifest(' + entry.durationSec + '초)와 일치하지 않습니다: ' + audioKey);
        }

        const fileInfo = stats.get(audioKey);
        if (!fileInfo?.exists) {
          report('오디오 파일이 존재하지 않습니다: ' + audioKey);
        } else if (fileInfo.size <= 2048) {
          report('오디오 파일 크기가 너무 작습니다(<=2048바이트): ' + audioKey);
        } else if (Number.isInteger(entry.bytes) && fileInfo.size !== entry.bytes) {
          report('오디오 파일 크기(' + fileInfo.size + ')가 audio-manifest(' + entry.bytes + ')와 다릅니다: ' + audioKey);
        }
      }
    }
  }

  const counts = emptyStatusCounts();
  for (const type of contentTypes) {
    counts.draft += typeCounts[type].draft;
    counts.reviewed += typeCounts[type].reviewed;
    counts.approved += typeCounts[type].approved;
  }

  return {
    errors,
    warnings,
    counts,
    typeCounts,
    lessons: lessonResult.lessons,
    privateContent,
    audioCheck,
  };
}

function stripItemMeta({ status, review, reviewMode, ...rest }) {
  return rest;
}

function stripQuestionForClient({ status, review, answerIndex, sceneChecklist, ...rest }) {
  return rest;
}

function buildSplitExportArtifacts(exportedLessons, privateContent, messages) {
  const workerIndex = {
    version: 1,
    lessons: exportedLessons.map((lesson) => ({
      number: lesson.number,
      title: lesson.title,
      wordIds: lesson.words.map(({ id }) => id),
      sentenceIds: lesson.sentences.map(({ id }) => id),
    })),
    vocab: [],
    grammar: [],
    reading: { part6: [], part7: [] },
    listening: { part1: [], part2: [], part3: [], part4: [] },
    exams: [],
  };

  const privateCounts = {
    vocab: 0,
    grammar: 0,
    reading_p6: 0,
    reading_p7: 0,
    listening_p1: 0,
    listening_p2: 0,
    listening_p3: 0,
    listening_p4: 0,
    exams: 0,
  };

  const chunks = new Map();
  const manifestChunks = {
    vocab: [],
    grammar: [],
    reading: { part6: [], part7: [] },
    listening: { part1: [], part2: [], part3: [], part4: [] },
    exams: [],
  };

  if (!privateContent) {
    chunks.set('manifest.json', { version: 1, chunks: manifestChunks });
    return { workerIndex, chunks, privateCounts };
  }

  // Vocab packs: require whole pack approved, grouped by stage, ordered by packId
  const vocabByStage = new Map();
  const sortedVocab = [...privateContent.vocab].sort((a, b) =>
    a.data.packId < b.data.packId ? -1 : a.data.packId > b.data.packId ? 1 : 0);
  for (const { file, data } of sortedVocab) {
    const pending = data.words.filter((word) => word.status !== 'approved');
    if (pending.length === data.words.length) {
      messages.push(file + ' · 승인된 단어가 없어 제외합니다.');
      continue;
    }
    if (pending.length) {
      messages.push(
        file + ' · 승인 대기 단어로 팩 전체를 제외합니다. ' +
        pending.map(({ id, status }) => id + '(' + status + ')').join(', '),
      );
      continue;
    }
    const approvedWords = data.words;
    const chunkPath = 'vocab/stage' + data.stage + '.json';
    const stagePacks = vocabByStage.get(data.stage) ?? [];
    stagePacks.push({
      packId: data.packId,
      stage: data.stage,
      topic: data.topic,
      license: data.license,
      words: approvedWords.map(stripItemMeta),
    });
    vocabByStage.set(data.stage, stagePacks);
    workerIndex.vocab.push({
      packId: data.packId,
      stage: data.stage,
      topic: data.topic,
      chunk: chunkPath,
      words: approvedWords.map(({ id, english, partOfSpeech, meaning, legacyWordId, collocation, example, audioKey }) => ({
        id,
        english,
        partOfSpeech,
        meaning,
        legacyWordId,
        collocation,
        example,
        audioKey,
      })),
    });
    privateCounts.vocab += approvedWords.length;
  }
  for (const stage of [...vocabByStage.keys()].sort((a, b) => a - b)) {
    const chunkPath = 'vocab/stage' + stage + '.json';
    chunks.set(chunkPath, { stage, packs: vocabByStage.get(stage) });
    manifestChunks.vocab.push(chunkPath);
  }

  // Grammar units: group approved cards/questions by stage, ordered by unitId
  const grammarByStage = new Map();
  const sortedGrammar = [...privateContent.grammar].sort((a, b) =>
    a.data.unitId < b.data.unitId ? -1 : a.data.unitId > b.data.unitId ? 1 : 0);
  for (const { file, data } of sortedGrammar) {
    const approvedCards = data.lessonCards.filter((card) => card.status === 'approved');
    const approvedQuestions = data.questions.filter((q) => q.status === 'approved');
    if (!approvedCards.length && !approvedQuestions.length) {
      messages.push(file + ' · 승인된 문법 항목이 없어 제외합니다.');
      continue;
    }
    if (!approvedQuestions.length) {
      messages.push(file + ' · 승인된 문법 문항이 없어 제외합니다.');
      continue;
    }
    const chunkPath = 'grammar/stage' + data.stage + '.json';
    const stageUnits = grammarByStage.get(data.stage) ?? [];
    stageUnits.push({
      unitId: data.unitId,
      stage: data.stage,
      title: data.title,
      grammarTag: data.grammarTag,
      lessonCards: approvedCards.map(stripItemMeta),
      questions: approvedQuestions.map(stripQuestionForClient),
    });
    grammarByStage.set(data.stage, stageUnits);
    workerIndex.grammar.push({
      unitId: data.unitId,
      stage: data.stage,
      title: data.title,
      grammarTag: data.grammarTag,
      chunk: chunkPath,
      cardIds: approvedCards.map(({ id }) => id),
      questions: approvedQuestions.map(({ id, answerIndex, options, grammarTag }) => ({
        id,
        answerIndex,
        optionCount: options.length,
        grammarTag,
      })),
    });
    privateCounts.grammar += approvedCards.length + approvedQuestions.length;
  }
  for (const stage of [...grammarByStage.keys()].sort((a, b) => a - b)) {
    const chunkPath = 'grammar/stage' + stage + '.json';
    chunks.set(chunkPath, { stage, units: grammarByStage.get(stage) });
    manifestChunks.grammar.push(chunkPath);
  }

  // Reading Part 6 & Part 7: require whole set approved
  for (const part of [6, 7]) {
    const type = 'reading_p' + part;
    const partKey = 'part' + part;
    const byStage = new Map();
    const sortedReading = [...privateContent[type]].sort((a, b) => {
      if (a.data.stage !== b.data.stage) return a.data.stage - b.data.stage;
      return a.data.setId < b.data.setId ? -1 : a.data.setId > b.data.setId ? 1 : 0;
    });
    for (const { file, data } of sortedReading) {
      const pending = data.questions.filter((q) => q.status !== 'approved');
      if (pending.length) {
        messages.push(file + ' · 승인 대기 문항으로 세트 전체를 제외합니다. ' +
          pending.map(({ id, status }) => id + '(' + status + ')').join(', '));
        continue;
      }
      const chunkPath = 'reading/' + partKey + '-stage' + data.stage + '.json';
      const sets = byStage.get(data.stage) ?? [];
      sets.push({
        setId: data.setId,
        part: data.part,
        stage: data.stage,
        passageType: data.passageType ?? 'single',
        passages: data.passages,
        questions: data.questions.map(stripQuestionForClient),
      });
      byStage.set(data.stage, sets);
      workerIndex.reading[partKey].push({
        setId: data.setId,
        stage: data.stage,
        passageType: data.passageType ?? 'single',
        chunk: chunkPath,
        questions: data.questions.map((q) => ({
          id: q.id,
          ...(part === 6 ? { blankNumber: q.blankNumber } : {}),
          questionType: q.questionType,
          answerIndex: q.answerIndex,
          optionCount: q.options.length,
        })),
      });
      privateCounts[type] += data.questions.length;
    }
    for (const stage of [...byStage.keys()].sort((a, b) => a - b)) {
      const chunkPath = 'reading/' + partKey + '-stage' + stage + '.json';
      chunks.set(chunkPath, { part, stage, sets: byStage.get(stage) });
      manifestChunks.reading[partKey].push(chunkPath);
    }
  }

  // Listening Part 1~4: require whole set approved
  for (const part of [1, 2, 3, 4]) {
    const type = 'listening_p' + part;
    const partKey = 'part' + part;
    const byStage = new Map();
    const sortedReading = [...privateContent[type]].sort((a, b) => {
      if (a.data.stage !== b.data.stage) return a.data.stage - b.data.stage;
      return a.data.setId < b.data.setId ? -1 : a.data.setId > b.data.setId ? 1 : 0;
    });
    for (const { file, data } of sortedReading) {
      const pending = data.questions.filter((q) => q.status !== 'approved');
      if (pending.length) {
        messages.push(file + ' · 승인 대기 문항으로 세트 전체를 제외합니다. ' +
          pending.map(({ id, status }) => id + '(' + status + ')').join(', '));
        continue;
      }
      const chunkPath = 'listening/' + partKey + '-stage' + data.stage + '.json';
      const sets = byStage.get(data.stage) ?? [];
      const { sources: _sources, sceneChecklist: _checklist, ...restSet } = data;
      sets.push({
        ...restSet,
        questions: data.questions.map(stripQuestionForClient),
      });
      byStage.set(data.stage, sets);
      workerIndex.listening[partKey].push({
        setId: data.setId,
        stage: data.stage,
        audioKey: data.audioKey,
        durationSec: data.durationSec,
        chunk: chunkPath,
        questions: data.questions.map((q) => ({
          id: q.id,
          answerIndex: q.answerIndex,
          optionCount: q.options.length,
          ...(q.audioKey ? { audioKey: q.audioKey } : {}),
        })),
      });
      privateCounts[type] += data.questions.length;
    }
    for (const stage of [...byStage.keys()].sort((a, b) => a - b)) {
      const chunkPath = 'listening/' + partKey + '-stage' + stage + '.json';
      chunks.set(chunkPath, { part, stage, sets: byStage.get(stage) });
      manifestChunks.listening[partKey].push(chunkPath);
    }
  }

  // Exams: require whole exam approved
  for (const { file, data } of privateContent.exams) {
    const pending = data.questions.filter((q) => q.status !== 'approved');
    if (pending.length) {
      messages.push(file + ' · 승인 대기 문항으로 모의고사 전체를 제외합니다. ' +
        pending.map(({ id, status }) => id + '(' + status + ')').join(', '));
      continue;
    }
    const chunkPath = 'exams/' + data.examId + '.json';
    const clientExam = {
      examId: data.examId,
      title: data.title,
      stage: data.stage,
      mode: data.mode,
      durationMinutes: data.durationMinutes,
      ...(data.passages ? { passages: data.passages } : {}),
      ...(data.audioSets
        ? {
            audioSets: data.audioSets.map(({ sceneChecklist: _checklist, ...restAudioSet }) => restAudioSet),
          }
        : {}),
      questions: data.questions.map(stripQuestionForClient),
    };
    chunks.set(chunkPath, clientExam);
    manifestChunks.exams.push(chunkPath);
    workerIndex.exams.push({
      examId: data.examId,
      title: data.title,
      stage: data.stage,
      mode: data.mode,
      durationMinutes: data.durationMinutes,
      chunk: chunkPath,
      questions: data.questions.map((q) => ({
        id: q.id,
        section: q.section,
        part: q.part,
        answerIndex: q.answerIndex,
        optionCount: q.options.length,
      })),
    });
    privateCounts.exams += data.questions.length;
  }

  chunks.set('manifest.json', { version: 1, chunks: manifestChunks });
  return { workerIndex, chunks, privateCounts };
}

async function writeJsonAtomically(targetPath, data) {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const temporary = join(dir, '.' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
    await rename(temporary, targetPath);
  } finally {
    await removeIfPresent(temporary);
  }
}

async function writeChunkDirectory(targetDir, chunks) {
  const parent = dirname(targetDir);
  await mkdir(parent, { recursive: true });
  const staging = join(parent, '.chunks-' + randomUUID() + '.tmp');
  try {
    await mkdir(staging, { recursive: true });
    for (const [relativePath, payload] of chunks.entries()) {
      const fullPath = safeSubpath(staging, relativePath);
      if (!fullPath) throw new Error('안전하지 않은 청크 경로: ' + relativePath);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, JSON.stringify(payload, null, 2) + '\n', { flag: 'wx' });
    }
    await rm(targetDir, { recursive: true, force: true });
    await rename(staging, targetDir);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function exportContent(root, { errors, lessons, privateContent = null }) {
  const distDir = join(root, 'dist');
  const contentTarget = join(distDir, 'content.json');
  const workerIndexTarget = join(distDir, 'worker-index.json');
  const distChunksDir = join(distDir, 'content-chunks');
  const buildChunksDir = join(root, 'build', 'content');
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
    await removeIfPresent(contentTarget);
    await removeIfPresent(workerIndexTarget);
    await rm(distChunksDir, { recursive: true, force: true });
    await rm(buildChunksDir, { recursive: true, force: true });
    if (!errors.length) messages.push('내보낼 강의가 없습니다.');
    return { count: 0, messages, privateCounts: {}, chunkFiles: [] };
  }

  const { workerIndex, chunks, privateCounts } = buildSplitExportArtifacts(exported, privateContent, messages);

  await writeJsonAtomically(contentTarget, { lessons: exported });
  await writeJsonAtomically(workerIndexTarget, workerIndex);
  await writeChunkDirectory(distChunksDir, chunks);
  await writeChunkDirectory(buildChunksDir, chunks);

  return {
    count: exported.length,
    messages,
    privateCounts,
    chunkFiles: [...chunks.keys()].sort(),
  };
}

export function findItemsById(lessonFiles, privateData, targetId) {
  const matches = [];
  for (const { lesson } of lessonFiles) {
    for (const group of Object.keys(itemGroups)) {
      if (Array.isArray(lesson?.[group])) {
        matches.push(...lesson[group].filter((item) => item?.id === targetId));
      }
    }
  }
  const groups = privateData?.groups;
  if (!groups) return matches;

  for (const { data } of groups.vocab) {
    if (Array.isArray(data?.words)) {
      matches.push(...data.words.filter((item) => item?.id === targetId));
    }
  }
  for (const { data } of groups.grammar) {
    if (Array.isArray(data?.lessonCards)) {
      matches.push(...data.lessonCards.filter((item) => item?.id === targetId));
    }
    if (Array.isArray(data?.questions)) {
      matches.push(...data.questions.filter((item) => item?.id === targetId));
    }
  }
  for (const type of ['reading_p6', 'reading_p7', 'listening_p1', 'listening_p2', 'listening_p3', 'listening_p4', 'exams']) {
    for (const { data } of groups[type]) {
      if (Array.isArray(data?.questions)) {
        matches.push(...data.questions.filter((item) => item?.id === targetId));
      }
    }
  }
  return matches;
}

async function removeIfPresent(file) {
  try {
    await unlink(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
