export type Word = { id: string; english: string; meaning: string };
export type Pattern = { id: string; form: string; description: string };
export type Sentence = {
  id: string;
  english: string;
  meaning: string;
  patternId: string;
  arrangement: { firstWord: string; tiles: string[] };
};
export type Lesson = {
  number: number;
  title: string;
  words: Word[];
  patterns: Pattern[];
  sentences: Sentence[];
  explanations: { sentenceId: string; text: string }[];
};

export type Tile = { id: number; text: string };
export type WordQuestion = { kind: 'word'; word: Word; options: string[] };
export type SentenceQuestion = {
  kind: 'sentence';
  sentence: Sentence;
  explanation: string;
  tiles: Tile[];
};
export type Question = WordQuestion | SentenceQuestion;
type Step = Question | { kind: 'study'; word: Word } | { kind: 'pattern'; pattern: Pattern };
export type Result = { question: Question; correct: boolean };
type Session = { steps: Step[]; retries: Map<string, [Question, Question]> };

export type Active = {
  view: 'active';
  session: Session;
  queue: Step[];
  index: number;
  round: 0 | 1 | 2;
  choice: string | null;
  selected: number[];
  feedback: boolean | null;
  initial: Result[];
  repeated: Result[];
};
type Complete = { view: 'complete'; initial: Result[]; repeated: Result[] };
export type State = { view: 'home' } | Active | Complete;
export type Action =
  | { type: 'start'; session: Session }
  | { type: 'home' }
  | ({ key: string } & (
    { type: 'choose'; value: string } | { type: 'tile'; id: number } |
    { type: 'confirm' } | { type: 'next' }
  ));

const wordGroupSize = 5;
export const home: State = { view: 'home' };
export const stepKey = ({ round, index }: Active) => round + '-' + index;
export const questionId = (question: Question) => question.kind === 'word' ? question.word.id : question.sentence.id;

export function groupWords(words: Word[]): Word[][] {
  const groups: Word[][] = [];
  for (let start = 0; start < words.length; start += wordGroupSize) {
    groups.push(words.slice(start, start + wordGroupSize));
  }
  return groups;
}

function shuffle<T>(values: readonly T[], random: () => number): T[] {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

const normalized = (text: string) => text.trim().toLowerCase();

export function wordOptions(word: Word, group: Word[], lessonWords: Word[], random: () => number): string[] {
  const alternatives = new Map<string, string>();
  for (const candidate of group) {
    if (normalized(word.meaning) !== normalized(candidate.meaning)) {
      alternatives.set(normalized(candidate.meaning), candidate.meaning);
    }
  }
  if (alternatives.size < 3) {
    for (const candidate of lessonWords) {
      const meaning = normalized(candidate.meaning);
      if (meaning !== normalized(word.meaning) && !alternatives.has(meaning)) {
        alternatives.set(meaning, candidate.meaning);
      }
    }
  }
  return shuffle([word.meaning, ...shuffle([...alternatives.values()], random).slice(0, 3)], random);
}

export function answerTiles(sentence: Sentence): string[] {
  return sentence.english.trim().slice(0, -1).split(/\s+/).slice(1);
}

function matchesTiles(tiles: readonly Tile[], answer: readonly string[]): boolean {
  return tiles.length === answer.length && tiles.every(({ text }, index) => text === answer[index]);
}

export function shuffleTiles(sentence: Sentence, random: () => number): Tile[] {
  const tiles = sentence.arrangement.tiles.map((text, id) => ({ id, text }));
  const answer = answerTiles(sentence);
  const shuffled = shuffle(tiles, random);
  if (!matchesTiles(shuffled, answer)) return shuffled;

  const firstDifferent = shuffled.findIndex(({ text }) => text !== shuffled[0].text);
  if (firstDifferent < 0) return shuffled;
  const again = shuffle(shuffled, random);
  if (!matchesTiles(again, answer)) return again;

  // Keep the question unsolved even when the random source keeps giving the same order.
  [again[0], again[firstDifferent]] = [again[firstDifferent], again[0]];
  return again;
}

export function createSession(lesson: Lesson, random: () => number): Session {
  const steps: Step[] = [];
  const retries = new Map<string, [Question, Question]>();
  const groups = groupWords(lesson.words);
  const patterns = new Map(lesson.patterns.map((pattern) => [pattern.id, pattern]));
  const explanations = new Map(lesson.explanations.map(({ sentenceId, text }) => [sentenceId, text]));
  const seenPatterns = new Set<string>();

  function addQuestion(make: () => Question) {
    const question = make();
    steps.push(question);
    retries.set(questionId(question), [make(), make()]);
  }

  for (const group of groups) {
    for (const word of group) steps.push({ kind: 'study', word });
    for (const word of shuffle(group, random)) {
      addQuestion(() => ({ kind: 'word', word, options: wordOptions(word, group, lesson.words, random) }));
    }
  }
  for (const sentence of lesson.sentences) {
    const pattern = patterns.get(sentence.patternId);
    if (pattern && !seenPatterns.has(pattern.id)) {
      steps.push({ kind: 'pattern', pattern });
      seenPatterns.add(pattern.id);
    }
    const explanation = explanations.get(sentence.id) ?? '';
    addQuestion(() => ({ kind: 'sentence', sentence, explanation, tiles: shuffleTiles(sentence, random) }));
  }
  return { steps, retries };
}

const blank = { choice: null, selected: [], feedback: null };

export function canConfirm(state: Active): boolean {
  if (state.feedback !== null) return false;
  const step = state.queue[state.index];
  if (step.kind === 'word') return state.choice !== null;
  return step.kind === 'sentence' && state.selected.length === step.tiles.length;
}

export function learningReducer(state: State, action: Action): State {
  if (action.type === 'home') return home;
  if (action.type === 'start') {
    if (state.view !== 'home') return state;
    return {
      view: 'active', session: action.session, queue: action.session.steps, round: 0, index: 0,
      initial: [], repeated: [], ...blank,
    };
  }
  if (state.view !== 'active' || stepKey(state) !== action.key) return state;

  const step = state.queue[state.index];
  switch (action.type) {
    case 'choose':
      if (state.feedback !== null || step.kind !== 'word' || !step.options.includes(action.value)) return state;
      return { ...state, choice: action.value };
    case 'tile':
      if (state.feedback !== null || step.kind !== 'sentence' || !step.tiles.some(({ id }) => id === action.id)) return state;
      return {
        ...state,
        selected: state.selected.includes(action.id)
          ? state.selected.filter((id) => id !== action.id)
          : [...state.selected, action.id],
      };
    case 'confirm': {
      if ((step.kind !== 'word' && step.kind !== 'sentence') || !canConfirm(state)) return state;
      const correct = step.kind === 'word'
        ? state.choice === step.word.meaning
        : matchesTiles(state.selected.map((id) => step.tiles.find((tile) => tile.id === id)!), answerTiles(step.sentence));
      const result = { question: step, correct };
      return state.round === 0
        ? { ...state, feedback: correct, initial: [...state.initial, result] }
        : { ...state, feedback: correct, repeated: [...state.repeated, result] };
    }
    case 'next': {
      if ((step.kind === 'word' || step.kind === 'sentence') && state.feedback === null) return state;
      if (state.index + 1 < state.queue.length) return { ...state, ...blank, index: state.index + 1 };
      const round = state.round;
      if (round === 0 || round === 1) {
        const results = round === 0 ? state.initial : state.repeated;
        const failed = results.filter(({ correct }) => !correct).map(({ question }) => questionId(question));
        const queue = failed.flatMap((id) => state.session.retries.get(id)?.[round] ?? []);
        if (queue.length) return { ...state, ...blank, queue, index: 0, round: round === 0 ? 1 : 2 };
      }
      return { view: 'complete', initial: state.initial, repeated: state.repeated };
    }
  }
}

export function progress(state: Active) {
  if (state.round) {
    return { label: '마무리 · 다시 풀기 ' + state.round + '차', current: state.index + 1, total: state.queue.length };
  }
  const isWord = (step: Step) => step.kind === 'word' || step.kind === 'study';
  const wordStage = isWord(state.queue[state.index]);
  const steps = state.queue.filter((step) => isWord(step) === wordStage);
  const current = state.queue.slice(0, state.index + 1).filter((step) => isWord(step) === wordStage).length;
  return { label: wordStage ? '새 단어' : '문장', current, total: steps.length };
}

export function summarize({ initial, repeated }: Complete) {
  const wrong = initial.filter(({ correct }) => !correct).map(({ question }) => question);
  const lastAttempts = new Map(repeated.map((result) => [questionId(result.question), result]));
  return {
    total: initial.length,
    accuracy: initial.length ? Math.round((initial.length - wrong.length) / initial.length * 100) : 0,
    wrong,
    stillWrong: wrong.filter((question) => lastAttempts.get(questionId(question))?.correct === false),
  };
}
