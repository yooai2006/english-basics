import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addDays, isSessionExpired, kstDay, SIX_HOURS_MS } from '../shared/date.ts';
import { computeStudyDurationSeconds } from '../shared/learning.ts';
import {
  applyReviewResult,
  computeNextReview,
  estimateStudySeconds,
  formatVocabPackLabel,
  hasCompletedCoreLessons,
  indexContentWords,
  newWordProgress,
  reviewDirection,
  selectDueReviews,
  selectNextLesson,
  selectNextVocabPack,
  selectNextVocabPackWithExemptions,
} from '../shared/review.ts';
import type { Lesson, VocabPack, Word, WordProgressRecord } from '../shared/types.ts';

test('복습 정답은 단계 0→1→2→3→4→익힌 단어로 올라가고 간격이 3, 7, 14, 30일이다', () => {
  let progress = newWordProgress('L01-W01', '2026-12-01');
  assert.deepEqual(progress, {
    wordId: 'L01-W01',
    stage: 0,
    mastered: false,
    nextReviewDay: '2026-12-02',
    reviewCount: 0,
  });

  progress = applyReviewResult(progress, true, '2026-12-02');
  assert.deepEqual(progress, {
    wordId: 'L01-W01',
    stage: 1,
    mastered: false,
    nextReviewDay: '2026-12-05',
    reviewCount: 1,
  });

  progress = applyReviewResult(progress, true, '2026-12-05');
  assert.deepEqual(progress, {
    wordId: 'L01-W01',
    stage: 2,
    mastered: false,
    nextReviewDay: '2026-12-12',
    reviewCount: 2,
  });

  progress = applyReviewResult(progress, true, '2026-12-12');
  assert.deepEqual(progress, {
    wordId: 'L01-W01',
    stage: 3,
    mastered: false,
    nextReviewDay: '2026-12-26',
    reviewCount: 3,
  });

  progress = applyReviewResult(progress, true, '2026-12-26');
  assert.deepEqual(progress, {
    wordId: 'L01-W01',
    stage: 4,
    mastered: false,
    nextReviewDay: '2027-01-25',
    reviewCount: 4,
  });

  progress = applyReviewResult(progress, true, '2027-01-25');
  assert.deepEqual(progress, {
    wordId: 'L01-W01',
    stage: 4,
    mastered: true,
    nextReviewDay: null,
    reviewCount: 5,
  });
});

test('복습 오답은 어느 단계에서든 단계 0과 학습일+1일로 돌아가고 복습 횟수가 오른다', () => {
  for (const stage of [0, 1, 2, 3, 4]) {
    const updated = applyReviewResult(
      {
        wordId: 'L01-W01',
        stage,
        mastered: false,
        nextReviewDay: '2026-12-10',
        reviewCount: 3,
      },
      false,
      '2026-12-10',
    );
    assert.deepEqual(updated, {
      wordId: 'L01-W01',
      stage: 0,
      mastered: false,
      nextReviewDay: '2026-12-11',
      reviewCount: 4,
    });
  }
});

test('복습 방향은 횟수가 짝수면 영어→뜻, 홀수면 뜻→영어다', () => {
  assert.equal(reviewDirection(0), 'en-to-ko');
  assert.equal(reviewDirection(1), 'ko-to-en');
  assert.equal(reviewDirection(2), 'en-to-ko');
  assert.equal(reviewDirection(3), 'ko-to-en');
  assert.equal(reviewDirection(4), 'en-to-ko');
});

test('복습 대상은 다음 복습일과 단어 ID 순으로 정렬하고, 80개와 81개 경계와 빠진 콘텐츠를 처리한다', () => {
  const words = new Map<string, Word>();
  const records: WordProgressRecord[] = [];
  for (let i = 1; i <= 81; i++) {
    const id = 'L01-W' + String(i).padStart(2, '0');
    words.set(id, { id, english: 'word' + i, meaning: '뜻' + i });
    records.push({
      wordId: id,
      stage: 0,
      mastered: false,
      nextReviewDay: i <= 5 ? '2026-11-28' : '2026-12-01',
      reviewCount: 0,
    });
  }
  // Future and mastered records are excluded.
  records.push({
    wordId: 'L01-W01',
    stage: 4,
    mastered: true,
    nextReviewDay: null,
    reviewCount: 5,
  });
  records.push({
    wordId: 'L01-W99',
    stage: 0,
    mastered: false,
    nextReviewDay: '2026-11-20', // missing from content!
    reviewCount: 0,
  });

  // 81 valid due words -> select 80, skipNewLesson = true
  const over = selectDueReviews(records, words, '2026-12-01');
  assert.equal(over.totalDueCount, 81);
  assert.equal(over.selected.length, 80);
  assert.equal(over.skipNewLesson, true);
  assert.equal(over.selected[0].word.id, 'L01-W01');
  assert.equal(over.selected[4].word.id, 'L01-W05');
  assert.equal(over.selected[5].word.id, 'L01-W06');
  assert(!over.selected.some(({ word }) => word.id === 'L01-W99'));

  // Remove one word from content -> 80 valid due words -> skipNewLesson = false!
  words.delete('L01-W81');
  const exact80 = selectDueReviews(records, words, '2026-12-01');
  assert.equal(exact80.totalDueCount, 80);
  assert.equal(exact80.selected.length, 80);
  assert.equal(exact80.skipNewLesson, false);
});

test('빠진 날이 있어도 학습일 이전 복습 대상을 모두 포함하고 다음 복습일을 계산한다', () => {
  const words = new Map<string, Word>([
    ['L01-W01', { id: 'L01-W01', english: 'a', meaning: '가' }],
    ['L01-W02', { id: 'L01-W02', english: 'b', meaning: '나' }],
    ['L01-W03', { id: 'L01-W03', english: 'c', meaning: '다' }],
  ]);
  const records: WordProgressRecord[] = [
    { wordId: 'L01-W01', stage: 1, mastered: false, nextReviewDay: '2026-11-25', reviewCount: 1 },
    { wordId: 'L01-W02', stage: 1, mastered: false, nextReviewDay: '2026-12-03', reviewCount: 1 },
    { wordId: 'L01-W03', stage: 2, mastered: false, nextReviewDay: '2026-12-03', reviewCount: 2 },
  ];
  const due = selectDueReviews(records, words, '2026-12-01');
  assert.deepEqual(
    due.selected.map(({ word }) => word.id),
    ['L01-W01'],
  );

  const ids = new Set(words.keys());
  // When today's session is completed, overdue words carry to tomorrow (2026-12-02).
  assert.deepEqual(computeNextReview(records, ids, '2026-12-01', true), {
    day: '2026-12-02',
    count: 1,
  });
  // When only future words exist, earliest future date and count are returned.
  assert.deepEqual(computeNextReview(records.slice(1), ids, '2026-12-01', false), {
    day: '2026-12-03',
    count: 2,
  });
});

test('한국 시간 자정 직전·직후와 월말·연말·윤년 날짜를 정확히 계산한다', () => {
  // 2026-12-01 23:59:59.999 KST == 2026-12-01 14:59:59.999 UTC
  assert.equal(kstDay(Date.UTC(2026, 11, 1, 14, 59, 59, 999)), '2026-12-01');
  // 2026-12-02 00:00:00.000 KST == 2026-12-01 15:00:00.000 UTC
  assert.equal(kstDay(Date.UTC(2026, 11, 1, 15, 0, 0, 0)), '2026-12-02');

  // Month-end, year-end, leap years (2024, 2000) and non-leap years (2025, 2100).
  assert.equal(addDays('2026-01-31', 1), '2026-02-01');
  assert.equal(addDays('2026-04-30', 1), '2026-05-01');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2024-02-28', 1), '2024-02-29');
  assert.equal(addDays('2024-02-29', 1), '2024-03-01');
  assert.equal(addDays('2025-02-28', 1), '2025-03-01');
  assert.equal(addDays('2000-02-28', 1), '2000-02-29');
  assert.equal(addDays('2100-02-28', 1), '2100-03-01');
});

test('자정과 6시간 만료 경계 및 학습 시간 구간 상한(120초)을 정확히 계산한다', () => {
  const startMs = Date.UTC(2026, 11, 1, 13, 0, 0); // 2026-12-01 22:00 KST
  const session = { day: '2026-12-01', status: 'active' as const, lastActivityAt: startMs };

  // Same KST day: even after 10 hours, not expired.
  const morningStart = Date.UTC(2026, 11, 1, 0, 0, 0); // 2026-12-01 09:00 KST
  assert.equal(
    isSessionExpired({ day: '2026-12-01', status: 'active', lastActivityAt: morningStart }, morningStart + 10 * 3600_000),
    false,
  );

  // Crossed KST midnight: 6 hours - 1ms is NOT expired; exact 6 hours IS expired.
  assert.equal(isSessionExpired(session, startMs + SIX_HOURS_MS - 1), false);
  assert.equal(isSessionExpired(session, startMs + SIX_HOURS_MS), true);

  // Study duration caps each interval at 120 seconds.
  const duration = computeStudyDurationSeconds(10_000, [25_000, 500_000, 510_000]);
  // 15s + min(475s, 120s) + 10s = 145s
  assert.equal(duration, 145);
});

test('다음 새 강의는 아직 마치지 않은 강의 중 번호가 가장 작은 것이다', () => {
  const lessons: Lesson[] = [
    { number: 2, title: '2강', words: [], patterns: [], sentences: [], explanations: [] },
    { number: 1, title: '1강', words: [], patterns: [], sentences: [], explanations: [] },
    { number: 3, title: '3강', words: [], patterns: [], sentences: [], explanations: [] },
  ];
  assert.equal(selectNextLesson(lessons, new Set())?.number, 1);
  assert.equal(selectNextLesson(lessons, new Set([1]))?.number, 2);
  assert.equal(selectNextLesson(lessons, new Set([1, 2, 3])), null);
});

test('다음 복습 수는 밀린 단어를 포함해 하루 상한 80개를 넘지 않는다', () => {
  const contentWordIds = new Set<string>();
  const records: WordProgressRecord[] = [];
  // 30 overdue words (2026-11-30) + 65 words scheduled for tomorrow (2026-12-02) = 95 words due on 2026-12-02.
  for (let i = 1; i <= 95; i++) {
    const id = 'L01-W' + String(i).padStart(2, '0');
    contentWordIds.add(id);
    records.push({
      wordId: id,
      stage: 0,
      mastered: false,
      nextReviewDay: i <= 30 ? '2026-11-30' : '2026-12-02',
      reviewCount: 0,
    });
  }
  assert.deepEqual(computeNextReview(records, contentWordIds, '2026-12-01', true), {
    day: '2026-12-02',
    count: 80,
  });
  // When total due on next review day is under 80 (30 overdue + 40 tomorrow = 70), exact count 70 is returned.
  assert.deepEqual(computeNextReview(records.slice(0, 70), contentWordIds, '2026-12-01', true), {
    day: '2026-12-02',
    count: 70,
  });
});

test('Phase 2b: 단어 팩은 packId 순으로 다음 팩을 고르고, 단계 표기·단어 색인·예상 시간을 정확히 계산한다', () => {
  const mkPack = (packId: string, stage: number, wordCount = 2): VocabPack => ({
    packId,
    stage,
    topic: `주제 ${packId}`,
    words: Array.from({ length: wordCount }, (_, i) => ({
      id: `${packId}-W0${i + 1}`,
      english: `${packId.toLowerCase()}w${i + 1}`,
      partOfSpeech: '명사',
      meaning: `${packId} 뜻 ${i + 1}`,
      collocation: `use ${packId.toLowerCase()}w${i + 1}`,
      example: { en: `We used ${packId.toLowerCase()}w${i + 1} today.`, ko: `${packId} 예문 ${i + 1}.` },
    })),
  });

  const unsorted: VocabPack[] = [
    mkPack('V010', 3),
    mkPack('V002', 2),
    mkPack('V001', 2),
    mkPack('V000', 2, 0), // 빈 팩은 건너뜀
  ];

  assert.equal(selectNextVocabPack(unsorted, new Set())?.packId, 'V001');
  assert.equal(selectNextVocabPack(unsorted, new Set(['V001']))?.packId, 'V002');
  assert.equal(selectNextVocabPack(unsorted, new Set(['V001', 'V002']))?.packId, 'V010');
  assert.equal(selectNextVocabPack(unsorted, new Set(['V001', 'V002', 'V010'])), null);

  // indexContentWords는 기존 강의 단어와 단어 팩 단어를 모두 색인한다.
  const lesson: Lesson = {
    number: 1,
    title: '1강',
    words: [{ id: 'L01-W01', english: 'student', meaning: '학생' }],
    patterns: [],
    sentences: [],
    explanations: [],
  };
  const indexed = indexContentWords({ lessons: [lesson], vocabPacks: [unsorted[2]] });
  assert.equal(indexed.get('L01-W01')?.english, 'student');
  assert.equal(indexed.get('V001-W01')?.collocation, 'use v001w1');

  // 단계 표기(금지어 없음)
  const labels = [
    formatVocabPackLabel({ packId: 'V001', stage: 2 }),
    formatVocabPackLabel({ packId: 'V050', stage: 3 }),
    formatVocabPackLabel({ packId: 'V120', stage: 4 }),
    formatVocabPackLabel({ packId: 'V185', stage: 5 }),
  ];
  assert.deepEqual(labels, [
    '단어 팩 V001 · 1단계(500 목표)',
    '단어 팩 V050 · 2단계(700 목표)',
    '단어 팩 V120 · 3단계(850 목표)',
    '단어 팩 V185 · 4단계(실전 마무리)',
  ]);
  for (const label of labels) {
    assert.doesNotMatch(label, /toeic|토익/i);
  }

  // 단어 팩 예상 시간: 20단어 = 15분(900초), 복습 10개 포함 = 1020초
  assert.equal(estimateStudySeconds(0, false, 20), 900);
  assert.equal(estimateStudySeconds(10, false, 20), 1020);
});

test('Phase 2b 리뷰 2·5: hasCompletedCoreLessons는 1~20강 전부 완료만 허용하고, selectNextVocabPackWithExemptions는 전부·일부 면제 팩을 구분한다', () => {
  // 1~20강 전부 완료 여부 검증
  const oneToNineteen = new Set(Array.from({ length: 19 }, (_, i) => i + 1));
  const oneToTwenty = new Set(Array.from({ length: 20 }, (_, i) => i + 1));
  const missingTwentyWithExtra = new Set([...oneToNineteen, 21]);
  const missingOne = new Set(Array.from({ length: 19 }, (_, i) => i + 2));

  assert.equal(hasCompletedCoreLessons(new Set()), false);
  assert.equal(hasCompletedCoreLessons(oneToNineteen), false);
  assert.equal(hasCompletedCoreLessons(missingTwentyWithExtra), false);
  assert.equal(hasCompletedCoreLessons(missingOne), false);
  assert.equal(hasCompletedCoreLessons(oneToTwenty), true);

  // 전부 면제 / 일부 면제 / 비면제 팩 구분
  const v001: VocabPack = {
    packId: 'V001',
    stage: 2,
    topic: '전부 면제 팩',
    words: [
      { id: 'V001-W01', english: 'student', meaning: '학생', legacyWordId: 'L01-W01' },
      { id: 'V001-W02', english: 'teacher', meaning: '선생님', legacyWordId: 'L01-W02' },
    ],
  };
  const v002: VocabPack = {
    packId: 'V002',
    stage: 2,
    topic: '일부 면제 팩',
    words: [
      { id: 'V002-W01', english: 'book', meaning: '책', legacyWordId: 'L01-W03' },
      { id: 'V002-W02', english: 'agenda', meaning: '안건', legacyWordId: null },
    ],
  };
  const v003: VocabPack = {
    packId: 'V003',
    stage: 3,
    topic: '비면제 팩',
    words: [{ id: 'V003-W01', english: 'invoice', meaning: '청구서', legacyWordId: null }],
  };

  const existingLegacy = new Set(['L01-W01', 'L01-W02', 'L01-W03']);
  const sel1 = selectNextVocabPackWithExemptions([v003, v002, v001], new Set(), existingLegacy);
  assert.deepEqual(
    sel1.autoExemptPacks.map((p) => p.packId),
    ['V001'],
  );
  assert.equal(sel1.nextPack?.packId, 'V002');
  assert.deepEqual(
    sel1.nextPack?.words.map((w) => w.id),
    ['V002-W02'],
  );

  // 남은 팩이 전부 면제되면 autoExemptPacks에 모이고 nextPack은 null이다.
  const selAllExempt = selectNextVocabPackWithExemptions([v001], new Set(), existingLegacy);
  assert.deepEqual(
    selAllExempt.autoExemptPacks.map((p) => p.packId),
    ['V001'],
  );
  assert.equal(selAllExempt.nextPack, null);

  // 이미 완료된 팩은 autoExemptPacks에 다시 넣지 않는다.
  const selAfterV1 = selectNextVocabPackWithExemptions([v001, v002], new Set(['V001']), existingLegacy);
  assert.deepEqual(selAfterV1.autoExemptPacks, []);
  assert.equal(selAfterV1.nextPack?.packId, 'V002');
  assert.deepEqual(
    selAfterV1.nextPack?.words.map((w) => w.id),
    ['V002-W02'],
  );
});
