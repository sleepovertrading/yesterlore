-- Guards in the database itself, so that no later mistake in the code can overwrite or delete what a family
-- has put in. Nothing here changes or removes existing data.

-- 1. The family tree gets a history. Every earlier state of an entry (name, relation, years, birthplace,
--    parents, partner) is filed before it changes, and a folded-in entry is filed whole before it goes.
CREATE TABLE subject_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_id INTEGER NOT NULL,
  family_id INTEGER NOT NULL,
  name TEXT, relation TEXT, born_year INTEGER, died_year INTEGER, birthplace TEXT,
  parent1_id INTEGER, parent2_id INTEGER, partner_id INTEGER, person_id INTEGER,
  why TEXT NOT NULL,                       -- 'changed' or 'folded into another entry'
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX subject_revisions_subject ON subject_revisions(subject_id);

CREATE TRIGGER subjects_file_change BEFORE UPDATE ON subjects
WHEN OLD.name IS NOT NEW.name OR OLD.relation IS NOT NEW.relation OR OLD.born_year IS NOT NEW.born_year
  OR OLD.died_year IS NOT NEW.died_year OR OLD.birthplace IS NOT NEW.birthplace OR OLD.parent1_id IS NOT NEW.parent1_id
  OR OLD.parent2_id IS NOT NEW.parent2_id OR OLD.partner_id IS NOT NEW.partner_id
BEGIN
  INSERT INTO subject_revisions (subject_id, family_id, name, relation, born_year, died_year, birthplace, parent1_id, parent2_id, partner_id, person_id, why)
  VALUES (OLD.id, OLD.family_id, OLD.name, OLD.relation, OLD.born_year, OLD.died_year, OLD.birthplace, OLD.parent1_id, OLD.parent2_id, OLD.partner_id, OLD.person_id, 'changed');
END;

CREATE TRIGGER subjects_file_fold BEFORE DELETE ON subjects
BEGIN
  INSERT INTO subject_revisions (subject_id, family_id, name, relation, born_year, died_year, birthplace, parent1_id, parent2_id, partner_id, person_id, why)
  VALUES (OLD.id, OLD.family_id, OLD.name, OLD.relation, OLD.born_year, OLD.died_year, OLD.birthplace, OLD.parent1_id, OLD.parent2_id, OLD.partner_id, OLD.person_id, 'folded into another entry');
END;

-- 2. Rows that hold people's words, voices and photos can never be deleted, whatever the code asks for.
CREATE TRIGGER answers_never_deleted BEFORE DELETE ON answers
BEGIN SELECT RAISE(ABORT, 'answers are never deleted'); END;
CREATE TRIGGER recordings_never_deleted BEFORE DELETE ON recordings
BEGIN SELECT RAISE(ABORT, 'recordings are never deleted'); END;
CREATE TRIGGER answer_revisions_never_deleted BEFORE DELETE ON answer_revisions
BEGIN SELECT RAISE(ABORT, 'earlier versions are never deleted'); END;
CREATE TRIGGER photos_never_deleted BEFORE DELETE ON photos
BEGIN SELECT RAISE(ABORT, 'photos are never deleted'); END;
CREATE TRIGGER subject_revisions_never_deleted BEFORE DELETE ON subject_revisions
BEGIN SELECT RAISE(ABORT, 'tree history is never deleted'); END;

-- 3. A stored recording or photo can never be pointed at a different file, and an earlier version of the
--    words can never be rewritten.
CREATE TRIGGER recordings_file_fixed BEFORE UPDATE OF audio_key, take, answer_id, person_id, family_id ON recordings
BEGIN SELECT RAISE(ABORT, 'a recording never changes'); END;
CREATE TRIGGER photos_file_fixed BEFORE UPDATE OF photo_key, answer_id, person_id, family_id ON photos
BEGIN SELECT RAISE(ABORT, 'a photo never changes'); END;
CREATE TRIGGER answer_revisions_fixed BEFORE UPDATE ON answer_revisions
BEGIN SELECT RAISE(ABORT, 'earlier versions never change'); END;

-- 4. The words of an answer cannot change unless the version being replaced is already filed. The code files
--    it in the same transaction (saveBody); this refuses any path that forgets to.
CREATE TRIGGER answers_words_filed BEFORE UPDATE OF body ON answers
WHEN OLD.body != '' AND OLD.body IS NOT NEW.body
  AND NOT EXISTS (SELECT 1 FROM answer_revisions v WHERE v.answer_id = OLD.id AND v.body = OLD.body)
BEGIN SELECT RAISE(ABORT, 'the earlier words must be filed before they change'); END;
