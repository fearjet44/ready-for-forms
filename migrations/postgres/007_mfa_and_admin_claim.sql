-- First-install admin claim, TOTP MFA secret/counter, pending MFA sessions, and single-use recovery codes (Postgres).

ALTER TABLE users
  ADD COLUMN mfa_secret TEXT,
  ADD COLUMN mfa_counter BIGINT NOT NULL DEFAULT -1;

ALTER TABLE sessions
  ADD COLUMN mfa_verified BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN mfa_pending TEXT,
  ADD COLUMN mfa_pending_expires TIMESTAMPTZ;

CREATE TABLE mfa_recovery_codes (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX mfa_recovery_codes_user_idx ON mfa_recovery_codes (user_id);
CREATE UNIQUE INDEX mfa_recovery_codes_user_hash_idx ON mfa_recovery_codes (user_id, code_hash);
