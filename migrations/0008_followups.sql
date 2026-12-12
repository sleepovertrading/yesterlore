-- Personal follow-up questions. A follow-up is written for one person from one of their own answers, so it
-- carries that family's details and must never be offered to anyone else: person_id says whose it is
-- (NULL means a question for everyone), from_answer_id says which answer it grew from.
-- Adds columns only; existing questions are untouched.
ALTER TABLE questions ADD COLUMN person_id INTEGER REFERENCES people(id);
ALTER TABLE questions ADD COLUMN from_answer_id INTEGER REFERENCES answers(id);
ALTER TABLE questions ADD COLUMN created_at TEXT;
CREATE INDEX questions_person ON questions(person_id);
