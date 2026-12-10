-- Many families on one site. A family is started from a single-use invitation made by the site owner,
-- and each family has its own recovery code (only its hash is stored) and its own cap on recording space.
ALTER TABLE families ADD COLUMN recovery_hash TEXT;
ALTER TABLE families ADD COLUMN storage_cap_bytes INTEGER NOT NULL DEFAULT 2147483648;
CREATE INDEX families_recovery ON families(recovery_hash);

CREATE TABLE invites (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,               -- the secret in the invitation link /start/<code>
  note TEXT NOT NULL DEFAULT '',           -- the owner's own reminder of who it is for
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  used_at TEXT,
  family_id INTEGER REFERENCES families(id)
);
