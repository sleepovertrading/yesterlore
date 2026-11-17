-- Yesterlore stage 1: families, people (personal-link sign-in), daily prompts, answers with audio, phone notifications.
CREATE TABLE families (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE people (
  id INTEGER PRIMARY KEY,
  family_id INTEGER NOT NULL REFERENCES families(id),
  name TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  token TEXT NOT NULL UNIQUE,              -- the secret in the personal link /k/<token>
  tz TEXT NOT NULL DEFAULT 'America/New_York',
  notify_hour INTEGER NOT NULL DEFAULT 9,  -- local hour for the daily reminder
  last_notified TEXT,                      -- local date of the last reminder sent
  last_seen TEXT,
  removed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX people_family ON people(family_id);

CREATE TABLE questions (
  id INTEGER PRIMARY KEY,
  track TEXT NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'seed',
  active INTEGER NOT NULL DEFAULT 1
);

-- One question per person per local day.
CREATE TABLE prompts (
  id INTEGER PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people(id),
  day TEXT NOT NULL,
  question_id INTEGER NOT NULL REFERENCES questions(id),
  status TEXT NOT NULL DEFAULT 'open',     -- open | answered | skipped
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (person_id, day)
);

-- Questions a person swapped away; not offered again until everything else has been asked.
CREATE TABLE passed (
  person_id INTEGER NOT NULL REFERENCES people(id),
  question_id INTEGER NOT NULL REFERENCES questions(id),
  day TEXT NOT NULL,
  PRIMARY KEY (person_id, question_id)
);

CREATE TABLE answers (
  id INTEGER PRIMARY KEY,
  prompt_id INTEGER NOT NULL UNIQUE REFERENCES prompts(id),
  person_id INTEGER NOT NULL REFERENCES people(id),
  family_id INTEGER NOT NULL REFERENCES families(id),
  question_id INTEGER NOT NULL REFERENCES questions(id),
  day TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',           -- the answer as the storyteller left it (typed or corrected)
  transcript TEXT,                         -- the untouched machine transcript of the recording
  audio_key TEXT,                          -- object in the AUDIO bucket
  audio_type TEXT,
  audio_bytes INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX answers_person ON answers(person_id, day);
CREATE INDEX answers_family ON answers(family_id, day);

CREATE TABLE push_subs (
  id INTEGER PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people(id),
  endpoint TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX push_person ON push_subs(person_id);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
