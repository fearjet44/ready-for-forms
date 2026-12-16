-- Single-use expiring first-boot admin welcome claim tokens (Postgres).
-- Keep in step with migrations/sqlite/018_admin_claim_tokens.sql.

CREATE TABLE admin_claim_tokens (
  id               BIGSERIAL PRIMARY KEY,
  recipient_email  TEXT NOT NULL,
  recipient_name   TEXT,
  token_sha256     TEXT NOT NULL UNIQUE,
  expires_at       TIMESTAMPTZ NOT NULL,
  used_at          TIMESTAMPTZ,
  revoked_at       TIMESTAMPTZ,
  sent_at          TIMESTAMPTZ,
  reason           TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_admin_claim_tokens_expires ON admin_claim_tokens (expires_at);
CREATE INDEX idx_admin_claim_tokens_created ON admin_claim_tokens (created_at DESC);
