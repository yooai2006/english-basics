export type LoadedLessonFile = {
  file: string;
  lesson?: Record<string, unknown>;
  error?: string;
};

export type ValidationResult = {
  errors: string[];
  counts: { draft: number; reviewed: number; approved: number };
  lessons: { file: string; lesson: Record<string, unknown> }[];
};

export function loadLessons(root: string): Promise<LoadedLessonFile[]>;
export function validateLessons(files: LoadedLessonFile[]): ValidationResult;
export function exportContent(
  root: string,
  result: ValidationResult,
): Promise<{ count: number; messages: string[] }>;
