PRAGMA defer_foreign_keys = true;

CREATE TABLE sessions_new (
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
  PRIMARY KEY (user_id, session_id)
);

INSERT INTO sessions_new (
  user_id,
  session_id,
  day,
  status,
  version,
  plan_json,
  started_at,
  last_activity_at,
  completed_at,
  duration_seconds,
  lesson_completed_at
)
SELECT
  user_id,
  session_id,
  day,
  status,
  version,
  plan_json,
  started_at,
  last_activity_at,
  completed_at,
  duration_seconds,
  lesson_completed_at
FROM sessions;

CREATE TABLE answers_backup (
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  answer_id TEXT NOT NULL,
  correct INTEGER NOT NULL,
  answered_at INTEGER NOT NULL
);

INSERT INTO answers_backup (user_id, session_id, slot, answer_id, correct, answered_at)
SELECT user_id, session_id, slot, answer_id, correct, answered_at
FROM answers;

DROP TABLE answers;
DROP TABLE sessions;

ALTER TABLE sessions_new RENAME TO sessions;

CREATE INDEX idx_sessions_user_day
  ON sessions (user_id, day);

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

INSERT INTO answers (user_id, session_id, slot, answer_id, correct, answered_at)
SELECT user_id, session_id, slot, answer_id, correct, answered_at
FROM answers_backup;

DROP TABLE answers_backup;
