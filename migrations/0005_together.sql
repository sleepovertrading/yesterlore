-- How the stories come together: the people stories are about, direct quotes, and story books.

-- Everyone the family talks about. A member of the family on Yesterlore has person_id set; an ancestor or
-- anyone else who is only talked about does not.
CREATE TABLE subjects (
  id INTEGER PRIMARY KEY,
  family_id INTEGER NOT NULL REFERENCES families(id),
  name TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT '',        -- a short note, such as "Guido's grandmother"
  person_id INTEGER REFERENCES people(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX subjects_family ON subjects(family_id);
CREATE UNIQUE INDEX subjects_member ON subjects(person_id) WHERE person_id IS NOT NULL;

-- Which answers are about which people. source: 'ai' found by reading the answer, 'person' added by hand,
-- 'no' means someone said this answer is not about them, so reading it again will not add them back.
CREATE TABLE mentions (
  answer_id INTEGER NOT NULL REFERENCES answers(id),
  subject_id INTEGER NOT NULL REFERENCES subjects(id),
  source TEXT NOT NULL DEFAULT 'ai',
  PRIMARY KEY (answer_id, subject_id)
);
CREATE INDEX mentions_subject ON mentions(subject_id);

-- Sentences lifted word for word from an answer. Each is checked against the answer before it is stored.
CREATE TABLE quotes (
  id INTEGER PRIMARY KEY,
  answer_id INTEGER NOT NULL REFERENCES answers(id),
  family_id INTEGER NOT NULL REFERENCES families(id),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX quotes_answer ON quotes(answer_id);
CREATE INDEX quotes_family ON quotes(family_id);

-- When an answer was last read for people and quotes. Read again whenever the answer changes after this.
ALTER TABLE answers ADD COLUMN tagged_at TEXT;

-- Story books written from the family's answers. Books are kept; writing a new one never replaces an old one.
CREATE TABLE books (
  id INTEGER PRIMARY KEY,
  family_id INTEGER NOT NULL REFERENCES families(id),
  created_by INTEGER NOT NULL REFERENCES people(id),
  title TEXT NOT NULL,
  options TEXT NOT NULL,                    -- JSON: length, audience, theme, person
  outline TEXT NOT NULL,                    -- JSON: the planned chapters and the answers each draws on
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX books_family ON books(family_id);

CREATE TABLE book_chapters (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id),
  n INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (book_id, n)
);
