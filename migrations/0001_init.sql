CREATE TABLE sessions (
  user_id TEXT NOT NULL CHECK (length(user_id) > 0 AND length(user_id) <= 128),
  session_id TEXT NOT NULL CHECK (length(session_id) > 0 AND length(session_id) <= 64),
  day TEXT NOT NULL CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'expired')),
  version INTEGER NOT NULL CHECK (version >= 0),
  plan_json TEXT NOT NULL CHECK (length(plan_json) > 0),
  started_at INTEGER NOT NULL CHECK (started_at >= 0),
  last_activity_at INTEGER NOT NULL CHECK (last_activity_at >= started_at),
  completed_at INTEGER CHECK (
    (status = 'completed' AND completed_at IS NOT NULL AND completed_at >= started_at)
    OR (status <> 'completed' AND completed_at IS NULL)
  ),
  duration_seconds INTEGER CHECK (
    (status = 'completed' AND duration_seconds IS NOT NULL AND duration_seconds >= 0)
    OR (status <> 'completed' AND duration_seconds IS NULL)
  ),
  lesson_completed_at INTEGER CHECK (lesson_completed_at IS NULL OR lesson_completed_at >= started_at),
  PRIMARY KEY (user_id, session_id),
  UNIQUE (user_id, day)
);

CREATE UNIQUE INDEX idx_sessions_one_active_per_user
  ON sessions (user_id)
  WHERE status = 'active';

CREATE TABLE answers (
  user_id TEXT NOT NULL CHECK (length(user_id) > 0 AND length(user_id) <= 128),
  session_id TEXT NOT NULL CHECK (length(session_id) > 0 AND length(session_id) <= 64),
  slot TEXT NOT NULL CHECK (length(slot) > 0 AND length(slot) <= 64),
  answer_id TEXT NOT NULL CHECK (length(answer_id) > 0 AND length(answer_id) <= 64),
  correct INTEGER NOT NULL CHECK (correct IN (0, 1)),
  answered_at INTEGER NOT NULL CHECK (answered_at >= 0),
  PRIMARY KEY (user_id, session_id, slot),
  UNIQUE (user_id, answer_id),
  FOREIGN KEY (user_id, session_id) REFERENCES sessions (user_id, session_id)
);

CREATE TABLE word_progress (
  user_id TEXT NOT NULL CHECK (length(user_id) > 0 AND length(user_id) <= 128),
  word_id TEXT NOT NULL CHECK (length(word_id) > 0 AND length(word_id) <= 32),
  stage INTEGER NOT NULL CHECK (stage BETWEEN 0 AND 4),
  mastered INTEGER NOT NULL CHECK (mastered IN (0, 1)),
  next_review_day TEXT CHECK (
    (mastered = 0 AND next_review_day IS NOT NULL AND next_review_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
    OR (mastered = 1 AND next_review_day IS NULL)
  ),
  review_count INTEGER NOT NULL CHECK (review_count >= 0),
  PRIMARY KEY (user_id, word_id)
);

CREATE INDEX idx_word_progress_due
  ON word_progress (user_id, mastered, next_review_day, word_id);

CREATE TABLE lesson_progress (
  user_id TEXT NOT NULL CHECK (length(user_id) > 0 AND length(user_id) <= 128),
  lesson_number INTEGER NOT NULL CHECK (lesson_number BETWEEN 1 AND 99),
  completed_at INTEGER NOT NULL CHECK (completed_at >= 0),
  PRIMARY KEY (user_id, lesson_number)
);
