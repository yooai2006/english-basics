export type StatusCounts = {
  draft: number;
  reviewed: number;
  approved: number;
};

export type ContentType =
  | 'lessons'
  | 'vocab'
  | 'grammar'
  | 'reading_p6'
  | 'reading_p7'
  | 'listening_p1'
  | 'listening_p2'
  | 'listening_p3'
  | 'listening_p4'
  | 'exams';

export type LoadedLessonFile = {
  file: string;
  lesson?: Record<string, unknown>;
  error?: string;
};

export type LoadedPrivateFile = {
  file: string;
  data?: Record<string, unknown>;
  error?: string;
};

export type LoadedPrivateContent = {
  exists: boolean;
  dir: string;
  groups: Record<Exclude<ContentType, 'lessons'>, LoadedPrivateFile[]>;
  audioManifest: Record<string, unknown> | null;
  audioManifestError: string | null;
  audioFileStats: Map<string, { exists: boolean; size: number; unsafePath?: boolean }>;
  dirError: string | null;
};

export type ValidationResult = {
  errors: string[];
  counts: StatusCounts;
  lessons: { file: string; lesson: Record<string, unknown> }[];
};

export type FullValidationResult = ValidationResult & {
  warnings: string[];
  typeCounts: Record<ContentType, StatusCounts>;
  privateContent: Record<Exclude<ContentType, 'lessons'>, { file: string; data: Record<string, unknown> }[]>;
  audioCheck: { skipped: boolean; reason?: string; checked: number };
};

export type ExportResult = {
  count: number;
  messages: string[];
  privateCounts: Record<string, number>;
  chunkFiles: string[];
};

export const itemGroups: {
  patterns: 'P';
  words: 'W';
  sentences: 'S';
  explanations: 'E';
};

export const contentTypes: ContentType[];

export function hashItem(item: Record<string, unknown>): string;
export function resolvePrivateContentDir(root: string, env?: Record<string, string | undefined>): string;
export function exampleContainsHeadword(exampleEn: string, headword: string): boolean;
export function loadLessons(root: string): Promise<LoadedLessonFile[]>;
export function loadPrivateContent(privateDir: string): Promise<LoadedPrivateContent>;
export function loadAllContent(
  root: string,
  env?: Record<string, string | undefined>,
): Promise<{ lessonFiles: LoadedLessonFile[]; privateData: LoadedPrivateContent }>;
export function validateLessons(files: LoadedLessonFile[]): ValidationResult;
export function validateAllContent(
  lessonFiles: LoadedLessonFile[],
  privateData?: LoadedPrivateContent | null,
): FullValidationResult;
export function exportContent(
  root: string,
  result: ValidationResult | FullValidationResult,
): Promise<ExportResult>;
export function findItemsById(
  lessonFiles: LoadedLessonFile[],
  privateData: LoadedPrivateContent | null,
  targetId: string,
): Record<string, unknown>[];
