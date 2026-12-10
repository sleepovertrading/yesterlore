-- Storage first: every recording and every version of the written words is kept.
-- Nothing in these tables is ever updated in place or deleted by the app.

-- One row per recording. answers.audio_key points at the newest; earlier takes stay here and in the bucket.
CREATE TABLE recordings (
  id INTEGER PRIMARY KEY,
  answer_id INTEGER NOT NULL REFERENCES answers(id),
  person_id INTEGER NOT NULL REFERENCES people(id),
  family_id INTEGER NOT NULL REFERENCES families(id),
  take TEXT NOT NULL UNIQUE,               -- id made on the phone, so a retried upload is never stored twice
  audio_key TEXT NOT NULL UNIQUE,
  audio_type TEXT NOT NULL,
  audio_bytes INTEGER NOT NULL,
  transcript TEXT,                         -- the untouched machine transcript of this recording
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX recordings_answer ON recordings(answer_id);
CREATE INDEX recordings_family ON recordings(family_id);

-- The written words as they stood before each change.
CREATE TABLE answer_revisions (
  id INTEGER PRIMARY KEY,
  answer_id INTEGER NOT NULL REFERENCES answers(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX revisions_answer ON answer_revisions(answer_id);
