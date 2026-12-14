-- Three additions, all adding only:
-- 1. Recording for someone else: answers.recorded_by is the signed-in relative who made the recording or typed
--    the words when it was not the teller themselves (NULL when the teller did it).
-- 2. Asking a relative a question: questions.asked_by is the relative who wrote a question for person_id.
-- 3. Photos on stories. Like recordings, a photo's file is never deleted: "remove" sets removed_at and hides it.
ALTER TABLE answers ADD COLUMN recorded_by INTEGER REFERENCES people(id);
ALTER TABLE questions ADD COLUMN asked_by INTEGER REFERENCES people(id);
CREATE TABLE photos (
  id INTEGER PRIMARY KEY,
  answer_id INTEGER NOT NULL REFERENCES answers(id),
  person_id INTEGER NOT NULL REFERENCES people(id),
  family_id INTEGER NOT NULL REFERENCES families(id),
  added_by INTEGER NOT NULL REFERENCES people(id),
  photo_key TEXT NOT NULL UNIQUE,
  photo_type TEXT NOT NULL,
  photo_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  removed_at TEXT
);
CREATE INDEX photos_answer ON photos(answer_id);
CREATE INDEX photos_family ON photos(family_id);
