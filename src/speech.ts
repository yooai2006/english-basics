import type { Step } from '../shared/types.ts';

const ENGLISH_LANG_PATTERN = /^en(?:[-_][a-z0-9]+)*$/i;

export type SpeechVoiceLike = {
  lang: string;
  localService: boolean;
  name: string;
  voiceURI: string;
  default?: boolean;
};

export type SpeechUtteranceLike = {
  text: string;
  lang: string;
  voice: SpeechVoiceLike | null;
};

export type SpeechSynthesisLike = {
  getVoices(): readonly SpeechVoiceLike[];
  speak(utterance: SpeechUtteranceLike): void;
  cancel(): void;
  addEventListener?: (type: 'voiceschanged', listener: () => void) => void;
  removeEventListener?: (type: 'voiceschanged', listener: () => void) => void;
  onvoiceschanged?: (() => void) | null;
};

export function isLocalEnglishVoice(voice: SpeechVoiceLike): boolean {
  return (
    voice.localService === true &&
    typeof voice.lang === 'string' &&
    ENGLISH_LANG_PATTERN.test(voice.lang.trim())
  );
}

export function selectLocalEnglishVoice(
  voices: readonly SpeechVoiceLike[],
): SpeechVoiceLike | null {
  const candidates = voices.filter(isLocalEnglishVoice);
  if (candidates.length === 0) return null;
  const preferredDefault = candidates.find(
    (voice) => voice.default && /^en[-_]us$/i.test(voice.lang.trim()),
  );
  if (preferredDefault) return preferredDefault;
  const preferredUs = candidates.find((voice) => /^en[-_]us$/i.test(voice.lang.trim()));
  if (preferredUs) return preferredUs;
  const anyDefault = candidates.find((voice) => voice.default);
  return anyDefault ?? candidates[0];
}

export function speakableTextForStep(step: Step, feedbackShown: boolean): string | null {
  switch (step.kind) {
    case 'study':
    case 'word':
      return step.word.english;
    case 'review':
      if (step.direction === 'en-to-ko') return step.word.english;
      return feedbackShown ? step.word.english : null;
    case 'sentence':
      return feedbackShown ? step.sentence.english : null;
    case 'pattern':
    case 'grammar-card':
    case 'grammar-question':
    case 'reading-question':
      return null;
  }
}

export type SpeechController = {
  getVoice(): SpeechVoiceLike | null;
  speak(text: string): boolean;
  stop(): void;
  subscribe(onChange: () => void): () => void;
};

function getBrowserSpeech(): {
  synth: SpeechSynthesisLike | null;
  createUtterance: ((text: string) => SpeechUtteranceLike) | null;
} {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return { synth: null, createUtterance: null };
  }
  const UtteranceCtor = window.SpeechSynthesisUtterance;
  if (typeof UtteranceCtor !== 'function') {
    return { synth: null, createUtterance: null };
  }
  return {
    synth: window.speechSynthesis as unknown as SpeechSynthesisLike,
    createUtterance: (text: string) =>
      new UtteranceCtor(text) as unknown as SpeechUtteranceLike,
  };
}

export function createSpeechController(
  synthOverride?: SpeechSynthesisLike | null,
  utteranceFactory?: ((text: string) => SpeechUtteranceLike) | null,
): SpeechController {
  const browser = synthOverride === undefined ? getBrowserSpeech() : null;
  const synth = synthOverride === undefined ? (browser?.synth ?? null) : synthOverride;
  const makeUtterance =
    utteranceFactory !== undefined ? utteranceFactory : (browser?.createUtterance ?? null);

  function getVoice(): SpeechVoiceLike | null {
    if (!synth || !makeUtterance) return null;
    try {
      return selectLocalEnglishVoice(synth.getVoices());
    } catch {
      return null;
    }
  }

  function stop(): void {
    if (!synth) return;
    try {
      synth.cancel();
    } catch {
      // Speech errors must not disrupt study flow.
    }
  }

  function speak(text: string): boolean {
    if (!synth || !makeUtterance) return false;
    const trimmed = text.trim();
    if (!trimmed) return false;
    stop();
    try {
      const currentVoices = synth.getVoices();
      const voice = selectLocalEnglishVoice(currentVoices);
      if (!voice) return false;
      // Re-verify right before speak that the chosen voice is present and local.
      const verified = currentVoices.find(
        (candidate) =>
          candidate.localService === true &&
          candidate.voiceURI === voice.voiceURI &&
          candidate.name === voice.name &&
          candidate.lang === voice.lang,
      );
      if (!verified) return false;
      const utterance = makeUtterance(trimmed);
      utterance.voice = verified;
      utterance.lang = verified.lang;
      synth.speak(utterance);
      return true;
    } catch {
      return false;
    }
  }

  function subscribe(onChange: () => void): () => void {
    if (!synth) return () => {};
    if (typeof synth.addEventListener === 'function' && typeof synth.removeEventListener === 'function') {
      synth.addEventListener('voiceschanged', onChange);
      return () => {
        synth.removeEventListener?.('voiceschanged', onChange);
      };
    }
    const previous = synth.onvoiceschanged ?? null;
    synth.onvoiceschanged = () => {
      previous?.();
      onChange();
    };
    return () => {
      if (synth.onvoiceschanged) synth.onvoiceschanged = previous;
    };
  }

  return { getVoice, speak, stop, subscribe };
}
