CREATE TABLE user_settings (
  user_id TEXT PRIMARY KEY NOT NULL CHECK (length(user_id) > 0 AND length(user_id) <= 128),
  daily_minutes INTEGER NOT NULL DEFAULT 60 CHECK (typeof(daily_minutes) = 'integer' AND daily_minutes IN (60, 120)),
  current_stage INTEGER NOT NULL DEFAULT 1 CHECK (typeof(current_stage) = 'integer' AND current_stage BETWEEN 1 AND 5),
  updated_at INTEGER NOT NULL CHECK (typeof(updated_at) = 'integer' AND updated_at >= 0)
);

CREATE TABLE user_sync (
  user_id TEXT PRIMARY KEY NOT NULL CHECK (length(user_id) > 0 AND length(user_id) <= 128),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (typeof(revision) = 'integer' AND revision >= 0)
);

CREATE TABLE unit_progress (
  user_id TEXT NOT NULL CHECK (length(user_id) > 0 AND length(user_id) <= 128),
  unit_type TEXT NOT NULL CHECK (unit_type IN ('vocab', 'grammar', 'reading_p6', 'reading_p7', 'listening_p1', 'listening_p2', 'listening_p3', 'listening_p4')),
  unit_id TEXT NOT NULL CHECK (length(unit_id) > 0 AND length(unit_id) <= 32),
  stage INTEGER NOT NULL CHECK (typeof(stage) = 'integer' AND stage BETWEEN 2 AND 5),
  completed_at INTEGER NOT NULL CHECK (typeof(completed_at) = 'integer' AND completed_at >= 0),
  PRIMARY KEY (user_id, unit_type, unit_id)
);

CREATE INDEX idx_unit_progress_user_stage
  ON unit_progress (user_id, stage, unit_type);

CREATE TABLE item_progress (
  user_id TEXT NOT NULL CHECK (length(user_id) > 0 AND length(user_id) <= 128),
  item_id TEXT NOT NULL CHECK (length(item_id) > 0 AND length(item_id) <= 32),
  skill TEXT NOT NULL CHECK (skill IN ('grammar', 'reading_p6', 'reading_p7', 'listening_p1', 'listening_p2', 'listening_p3', 'listening_p4')),
  tag TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (typeof(attempts) = 'integer' AND attempts >= 0),
  correct_count INTEGER NOT NULL DEFAULT 0 CHECK (typeof(correct_count) = 'integer' AND correct_count >= 0),
  review_stage INTEGER NOT NULL DEFAULT 0 CHECK (typeof(review_stage) = 'integer' AND review_stage BETWEEN 0 AND 2),
  mastered INTEGER NOT NULL DEFAULT 0 CHECK (typeof(mastered) = 'integer' AND mastered IN (0, 1)),
  next_review_day TEXT CHECK (
    (mastered = 0 AND next_review_day IS NOT NULL AND next_review_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
    OR (mastered = 1 AND next_review_day IS NULL)
  ),
  last_answered_at INTEGER NOT NULL CHECK (typeof(last_answered_at) = 'integer' AND last_answered_at >= 0),
  PRIMARY KEY (user_id, item_id)
);

CREATE INDEX idx_item_progress_due
  ON item_progress (user_id, mastered, skill, next_review_day);

CREATE TABLE mock_exams (
  user_id TEXT NOT NULL CHECK (length(user_id) > 0 AND length(user_id) <= 128),
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) > 0 AND length(attempt_id) <= 64),
  exam_id TEXT NOT NULL CHECK (length(exam_id) > 0 AND length(exam_id) <= 32),
  mode TEXT NOT NULL CHECK (mode IN ('timed', 'practice')),
  status TEXT NOT NULL CHECK (status IN ('active', 'submitted', 'expired')),
  started_at INTEGER NOT NULL CHECK (typeof(started_at) = 'integer' AND started_at >= 0),
  deadline_at INTEGER NOT NULL CHECK (typeof(deadline_at) = 'integer' AND deadline_at >= started_at),
  submitted_at INTEGER CHECK (submitted_at IS NULL OR (typeof(submitted_at) = 'integer' AND submitted_at >= 0)),
  lc_correct INTEGER CHECK (lc_correct IS NULL OR (typeof(lc_correct) = 'integer' AND lc_correct >= 0)),
  rc_correct INTEGER CHECK (rc_correct IS NULL OR (typeof(rc_correct) = 'integer' AND rc_correct >= 0)),
  est_lc_score INTEGER CHECK (est_lc_score IS NULL OR (typeof(est_lc_score) = 'integer' AND est_lc_score >= 0)),
  est_rc_score INTEGER CHECK (est_rc_score IS NULL OR (typeof(est_rc_score) = 'integer' AND est_rc_score >= 0)),
  est_total_score INTEGER CHECK (est_total_score IS NULL OR (typeof(est_total_score) = 'integer' AND est_total_score >= 0)),
  PRIMARY KEY (user_id, attempt_id)
);

CREATE UNIQUE INDEX idx_mock_exams_one_active
  ON mock_exams (user_id)
  WHERE status = 'active';

CREATE TABLE mock_exam_answers (
  user_id TEXT NOT NULL CHECK (length(user_id) > 0 AND length(user_id) <= 128),
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) > 0 AND length(attempt_id) <= 64),
  question_id TEXT NOT NULL CHECK (length(question_id) > 0 AND length(question_id) <= 32),
  choice_index INTEGER CHECK (choice_index IS NULL OR (typeof(choice_index) = 'integer' AND choice_index BETWEEN 0 AND 3)),
  flagged INTEGER NOT NULL DEFAULT 0 CHECK (typeof(flagged) = 'integer' AND flagged IN (0, 1)),
  correct INTEGER CHECK (correct IS NULL OR (typeof(correct) = 'integer' AND correct IN (0, 1))),
  updated_at INTEGER NOT NULL CHECK (typeof(updated_at) = 'integer' AND updated_at >= 0),
  PRIMARY KEY (user_id, attempt_id, question_id),
  FOREIGN KEY (user_id, attempt_id) REFERENCES mock_exams (user_id, attempt_id)
);

INSERT OR IGNORE INTO user_sync (user_id, revision)
SELECT user_id, 0
FROM (
  SELECT user_id FROM sessions
  UNION
  SELECT user_id FROM lesson_progress
  UNION
  SELECT user_id FROM word_progress
);
