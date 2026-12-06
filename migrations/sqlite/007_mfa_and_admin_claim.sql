-- First-install admin claim, TOTP MFA secret/counter, pending MFA sessions, and single-use recovery codes (SQLite).

ALTER TABLE users ADD COLUMN mfa_secret TEXT;
ALTER TABLE users ADD COLUMN mfa_counter INTEGER NOT NULL DEFAULT -1;

ALTER TABLE sessions ADD COLUMN mfa_verified INTEGER NOT NULL DEFAULT 0 CHECK (mfa_verified IN (0, 1));
ALTER TABLE sessions ADD COLUMN mfa_pending TEXT;
ALTER TABLE sessions ADD COLUMN mfa_pending_expires TEXT;

CREATE TABLE mfa_recovery_codes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,
  used_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX mfa_recovery_codes_user_idx ON mfa_recovery_codes (user_id);
CREATE UNIQUE INDEX mfa_recovery_codes_user_hash_idx ON mfa_recovery_codes (user_id, code_hash);
