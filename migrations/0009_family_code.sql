-- Signing in from any device: a family access code (then tap your name), and an optional password per person.
-- access_code is the code as shown ("maple-river-4827"); access_key is the same with only letters and digits,
-- used to look a family up however the code is typed. pass_hash is a salted PBKDF2 hash, never the password.
-- Adds columns only. Like links and recovery codes, the access code is a key and stays out of the daily copy.
ALTER TABLE families ADD COLUMN access_code TEXT;
ALTER TABLE families ADD COLUMN access_key TEXT;
CREATE UNIQUE INDEX families_access_key ON families(access_key) WHERE access_key IS NOT NULL;
ALTER TABLE people ADD COLUMN pass_hash TEXT;
