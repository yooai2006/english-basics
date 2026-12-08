PRAGMA defer_foreign_keys = true;

CREATE TABLE unit_progress_new (
  user_id TEXT NOT NULL CHECK (length(user_id) > 0 AND length(user_id) <= 128),
  unit_type TEXT NOT NULL CHECK (unit_type IN ('vocab', 'grammar', 'reading', 'reading_p6', 'reading_p7', 'listening_p1', 'listening_p2', 'listening_p3', 'listening_p4')),
  unit_id TEXT NOT NULL CHECK (length(unit_id) > 0 AND length(unit_id) <= 32),
  stage INTEGER NOT NULL CHECK (typeof(stage) = 'integer' AND stage BETWEEN 2 AND 5),
  completed_at INTEGER NOT NULL CHECK (typeof(completed_at) = 'integer' AND completed_at >= 0),
  PRIMARY KEY (user_id, unit_type, unit_id)
);

INSERT INTO unit_progress_new (user_id, unit_type, unit_id, stage, completed_at)
SELECT user_id, unit_type, unit_id, stage, completed_at
FROM unit_progress;

DROP TABLE unit_progress;
ALTER TABLE unit_progress_new RENAME TO unit_progress;

CREATE INDEX idx_unit_progress_user_stage
  ON unit_progress (user_id, stage, unit_type);

CREATE TABLE item_progress_new (
  user_id TEXT NOT NULL CHECK (length(user_id) > 0 AND length(user_id) <= 128),
  item_id TEXT NOT NULL CHECK (length(item_id) > 0 AND length(item_id) <= 32),
  skill TEXT NOT NULL CHECK (skill IN ('grammar', 'reading', 'reading_p6', 'reading_p7', 'listening_p1', 'listening_p2', 'listening_p3', 'listening_p4')),
  tag TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (typeof(attempts) = 'integer' AND attempts >= 0),
  correct_count INTEGER NOT NULL DEFAULT 0 CHECK (typeof(correct_count) = 'integer' AND correct_count >= 0),
  review_stage INTEGER NOT NULL DEFAULT 0 CHECK (typeof(review_stage) = 'integer' AND review_stage BETWEEN 0 AND 4),
  mastered INTEGER NOT NULL DEFAULT 0 CHECK (typeof(mastered) = 'integer' AND mastered IN (0, 1)),
  next_review_day TEXT CHECK (
    (mastered = 0 AND next_review_day IS NOT NULL AND next_review_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
    OR (mastered = 1 AND next_review_day IS NULL)
  ),
  last_answered_at INTEGER NOT NULL CHECK (typeof(last_answered_at) = 'integer' AND last_answered_at >= 0),
  PRIMARY KEY (user_id, item_id)
);

INSERT INTO item_progress_new (
  user_id, item_id, skill, tag, attempts, correct_count, review_stage, mastered, next_review_day, last_answered_at
)
SELECT
  user_id, item_id, skill, tag, attempts, correct_count, review_stage, mastered, next_review_day, last_answered_at
FROM item_progress;

DROP TABLE item_progress;
ALTER TABLE item_progress_new RENAME TO item_progress;

CREATE INDEX idx_item_progress_due
  ON item_progress (user_id, mastered, skill, next_review_day);
