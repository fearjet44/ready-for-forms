-- Multi-method 2FA: Email OTP codes, WebAuthn Passkeys, and pre-claim email verification (Postgres).
-- Keep in step with migrations/sqlite/020_multi_method_mfa.sql.

ALTER TABLE users
  ADD COLUMN mfa_email_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN mfa_passkey_count INTEGER NOT NULL DEFAULT 0 CHECK (mfa_passkey_count >= 0);

CREATE TABLE mfa_email_codes (
  id               BIGSERIAL PRIMARY KEY,
  user_id          BIGINT REFERENCES users (id) ON DELETE CASCADE,
  email            TEXT NOT NULL,
  purpose          TEXT NOT NULL CHECK (purpose IN ('claim_verify', 'enroll', 'challenge', 'action')),
  code_hash        TEXT NOT NULL,
  salt             TEXT NOT NULL,
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 5,
  expires_at       TIMESTAMPTZ NOT NULL,
  used_at          TIMESTAMPTZ,
  revoked_at       TIMESTAMPTZ,
  proof_sha256     TEXT,
  proof_expires_at TIMESTAMPTZ,
  proof_used_at    TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX mfa_email_codes_user_idx ON mfa_email_codes (user_id, purpose, created_at);
CREATE INDEX mfa_email_codes_email_idx ON mfa_email_codes (email, purpose, created_at);
CREATE INDEX mfa_email_codes_proof_idx ON mfa_email_codes (proof_sha256);

CREATE TABLE mfa_passkeys (
  id              BIGSERIAL PRIMARY KEY,
  user_id         BIGINT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  credential_id   TEXT NOT NULL UNIQUE,
  public_key_spki TEXT NOT NULL,
  algorithm       INTEGER NOT NULL,
  sign_count      BIGINT NOT NULL DEFAULT 0,
  transports      TEXT NOT NULL DEFAULT '[]',
  label           TEXT NOT NULL DEFAULT 'Passkey',
  last_used_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX mfa_passkeys_user_idx ON mfa_passkeys (user_id);

CREATE TABLE mfa_webauthn_challenges (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  session_id BIGINT REFERENCES sessions (id) ON DELETE CASCADE,
  purpose    TEXT NOT NULL CHECK (purpose IN ('register', 'authenticate', 'action')),
  challenge  TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX mfa_webauthn_challenges_user_idx ON mfa_webauthn_challenges (user_id, purpose, created_at);
