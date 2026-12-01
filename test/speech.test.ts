import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Step } from '../shared/types.ts';
import {
  createSpeechController,
  isLocalEnglishVoice,
  selectLocalEnglishVoice,
  speakableTextForStep,
} from '../src/speech.ts';
import type { SpeechSynthesisLike, SpeechUtteranceLike, SpeechVoiceLike } from '../src/speech.ts';

function makeVoice(overrides: Partial<SpeechVoiceLike>): SpeechVoiceLike {
  return {
    lang: 'en-US',
    localService: true,
    name: 'Local English',
    voiceURI: 'local-en-us',
    default: false,
    ...overrides,
  };
}

test('기기 안에서 처리되는 영어 음성(localService === true)만 선택한다', () => {
  const remoteEn = makeVoice({ localService: false, name: 'Remote EN', voiceURI: 'remote-en' });
  const localKo = makeVoice({ lang: 'ko-KR', localService: true, name: 'Local KO', voiceURI: 'ko' });
  const invalidLang = makeVoice({ lang: 'enx', localService: true, name: 'Bad', voiceURI: 'bad' });
  const localGb = makeVoice({ lang: 'en-GB', localService: true, name: 'Local GB', voiceURI: 'gb' });
  const localUnderscore = makeVoice({ lang: 'en_US', localService: true, name: 'Local US', voiceURI: 'us' });

  assert.equal(isLocalEnglishVoice(remoteEn), false);
  assert.equal(isLocalEnglishVoice(localKo), false);
  assert.equal(isLocalEnglishVoice(invalidLang), false);
  assert.equal(isLocalEnglishVoice(localGb), true);
  assert.equal(isLocalEnglishVoice(localUnderscore), true);

  assert.equal(selectLocalEnglishVoice([remoteEn, localKo, invalidLang]), null);
  assert.equal(selectLocalEnglishVoice([remoteEn, localGb, localUnderscore])?.voiceURI, 'us');
  assert.equal(selectLocalEnglishVoice([remoteEn, localGb])?.voiceURI, 'gb');
});

test('음성 없음·늦게 준비됨·바뀜을 처리하고, 자동 재생 없이 누를 때만 직전 음성을 멈추고 재생한다', () => {
  let voices: SpeechVoiceLike[] = [];
  const spoken: SpeechUtteranceLike[] = [];
  let cancelCount = 0;
  let listener: (() => void) | null = null;
  const triggerVoicesChanged = () => {
    listener?.();
  };

  const synth: SpeechSynthesisLike = {
    getVoices: () => voices,
    speak: (utterance) => {
      spoken.push(utterance);
    },
    cancel: () => {
      cancelCount++;
    },
    addEventListener: (_type, fn) => {
      listener = fn;
    },
    removeEventListener: (_type, fn) => {
      if (listener === fn) listener = null;
    },
  };
  const makeUtterance = (text: string): SpeechUtteranceLike => ({ text, lang: '', voice: null });

  const controller = createSpeechController(synth, makeUtterance);
  let changeNotifications = 0;
  const unsubscribe = controller.subscribe(() => {
    changeNotifications++;
  });

  // No voices initially -> unavailable, no auto-play!
  assert.equal(controller.getVoice(), null);
  assert.equal(spoken.length, 0);
  assert.equal(controller.speak('apple'), false);
  assert.equal(spoken.length, 0);

  // Voices arrive late via voiceschanged.
  const localVoice = makeVoice({ lang: 'en-US', localService: true, voiceURI: 'v1' });
  voices = [localVoice];
  triggerVoicesChanged();
  assert.equal(changeNotifications, 1);
  assert.equal(controller.getVoice()?.voiceURI, 'v1');
  // Still NO auto-play!
  assert.equal(spoken.length, 0);

  // Explicit click speaks with utterance.voice assigned directly and cancels previous speech first.
  assert.equal(controller.speak('apple'), true);
  assert.equal(cancelCount, 2); // once on failed speak attempt + once before this speak
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, 'apple');
  assert.equal(spoken[0].voice, localVoice);
  assert.equal(spoken[0].lang, 'en-US');

  // Stop when moving to next question or leaving.
  controller.stop();
  assert.equal(cancelCount, 3);

  // Voice list changes to remote-only -> speak refuses right before speaking!
  voices = [makeVoice({ lang: 'en-US', localService: false, voiceURI: 'remote' })];
  triggerVoicesChanged();
  assert.equal(changeNotifications, 2);
  assert.equal(controller.getVoice(), null);
  assert.equal(controller.speak('apple'), false);
  assert.equal(spoken.length, 1);

  unsubscribe();
  assert.equal(listener, null);

  // Unsupported browser (null synth) fails gracefully without throwing.
  const unsupported = createSpeechController(null, null);
  assert.equal(unsupported.getVoice(), null);
  assert.equal(unsupported.speak('apple'), false);
  unsupported.stop();
});

test('정답을 미리 알려 주지 않는다: 단어 카드·영어→뜻은 바로, 뜻→영어·문장 배열은 결과 뒤에만, 문장 형태는 미표시', () => {
  const word = { id: 'L01-W01', english: 'student', meaning: '학생' };
  const sentence = {
    id: 'L01-S01',
    english: 'I am a student.',
    meaning: '나는 학생입니다.',
    patternId: 'L01-P01',
    arrangement: { firstWord: 'I', tiles: ['student', 'a', 'am'] },
  };

  const studyStep: Step = { kind: 'study', word };
  const wordStep: Step = { kind: 'word', slot: '0:lesson:L01-W01', baseKey: 'lesson:L01-W01', word, options: ['학생'] };
  const reviewEnKo: Step = {
    kind: 'review',
    slot: '0:review:L01-W01',
    baseKey: 'review:L01-W01',
    word,
    direction: 'en-to-ko',
    options: ['학생'],
  };
  const reviewKoEn: Step = {
    kind: 'review',
    slot: '0:review:L01-W01',
    baseKey: 'review:L01-W01',
    word,
    direction: 'ko-to-en',
    options: ['student'],
  };
  const sentenceStep: Step = {
    kind: 'sentence',
    slot: '0:lesson:L01-S01',
    baseKey: 'lesson:L01-S01',
    sentence,
    explanation: '설명',
    tiles: [{ id: 0, text: 'am' }],
  };
  const patternStep: Step = {
    kind: 'pattern',
    pattern: { id: 'L01-P01', form: 'I am', description: '설명' },
  };

  assert.equal(speakableTextForStep(studyStep, false), 'student');
  assert.equal(speakableTextForStep(wordStep, false), 'student');
  assert.equal(speakableTextForStep(reviewEnKo, false), 'student');

  // Must NOT speak answer before feedback!
  assert.equal(speakableTextForStep(reviewKoEn, false), null);
  assert.equal(speakableTextForStep(reviewKoEn, true), 'student');
  assert.equal(speakableTextForStep(sentenceStep, false), null);
  assert.equal(speakableTextForStep(sentenceStep, true), 'I am a student.');

  // Pattern cards never show pronunciation button.
  assert.equal(speakableTextForStep(patternStep, false), null);
  assert.equal(speakableTextForStep(patternStep, true), null);
});
