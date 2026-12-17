-- The family tree. It hangs on the people a family already has (subjects): when and where each was born, when
-- they died, up to two parents, and a partner. Everything here is optional and can be left blank.
-- Adds columns only.
ALTER TABLE subjects ADD COLUMN born_year INTEGER;
ALTER TABLE subjects ADD COLUMN died_year INTEGER;
ALTER TABLE subjects ADD COLUMN birthplace TEXT;
ALTER TABLE subjects ADD COLUMN parent1_id INTEGER REFERENCES subjects(id);
ALTER TABLE subjects ADD COLUMN parent2_id INTEGER REFERENCES subjects(id);
ALTER TABLE subjects ADD COLUMN partner_id INTEGER REFERENCES subjects(id);
