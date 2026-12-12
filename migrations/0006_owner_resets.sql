-- A dated record of every time the site owner makes a new link for a family's organizer.
-- The family's organizers see these in Settings, so a reset can never happen quietly.
-- Holds no link, token or code: only who, which family, and when.
CREATE TABLE owner_actions (
  id INTEGER PRIMARY KEY,
  family_id INTEGER NOT NULL REFERENCES families(id),
  person_id INTEGER NOT NULL REFERENCES people(id),
  action TEXT NOT NULL,                    -- 'reset_link'
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX owner_actions_family ON owner_actions(family_id, id);
