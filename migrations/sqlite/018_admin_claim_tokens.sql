-- Single-use expiring first-boot admin welcome claim tokens (SQLite, local dev/tests only).
-- Keep in step with migrations/postgres/018_admin_claim_tokens.sql.

CREATE TABLE admin_claim_tokens (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient_email  TEXT NOT NULL,
  recipient_name   TEXT,
  token_sha256     TEXT NOT NULL UNIQUE,
  expires_at       TEXT NOT NULL,
  used_at          TEXT,
  revoked_at       TEXT,
  sent_at          TEXT,
  reason           TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_admin_claim_tokens_expires ON admin_claim_tokens (expires_at);
CREATE INDEX idx_admin_claim_tokens_created ON admin_claim_tokens (created_at DESC);
