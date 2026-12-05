-- Unified user authentication, sessions, and scoped agent API tokens (SQLite, local dev/tests only).
-- Keep in step with migrations/postgres/003_auth_and_tokens.sql.

ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN pin_failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (pin_failed_attempts >= 0);
ALTER TABLE users ADD COLUMN pin_locked_until TEXT;
ALTER TABLE users ADD COLUMN last_login_at TEXT;

CREATE TABLE sessions (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  token_sha256           TEXT NOT NULL UNIQUE,
  user_id                INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  batch_pin_verified_at  TEXT,
  expires_at             TEXT NOT NULL,
  created_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_seen_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  user_agent             TEXT,
  ip_address             TEXT
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

CREATE TABLE api_tokens (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  token_prefix  TEXT NOT NULL,
  token_sha256  TEXT NOT NULL UNIQUE,
  scopes        TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(scopes)),
  expires_at    TEXT,
  revoked_at    TEXT,
  last_used_at  TEXT,
  created_by    INTEGER REFERENCES users (id),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX api_tokens_user_idx ON api_tokens (user_id);
