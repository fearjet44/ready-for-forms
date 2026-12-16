-- Multi-method 2FA: Email OTP codes, WebAuthn Passkeys, and pre-claim email verification (SQLite).
-- Keep in step with migrations/postgres/020_multi_method_mfa.sql.

ALTER TABLE users ADD COLUMN mfa_email_enabled INTEGER NOT NULL DEFAULT 0 CHECK (mfa_email_enabled IN (0, 1));
ALTER TABLE users ADD COLUMN mfa_passkey_count INTEGER NOT NULL DEFAULT 0 CHECK (mfa_passkey_count >= 0);

CREATE TABLE mfa_email_codes (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER REFERENCES users (id) ON DELETE CASCADE,
  email            TEXT NOT NULL,
  purpose          TEXT NOT NULL CHECK (purpose IN ('claim_verify', 'enroll', 'challenge', 'action')),
  code_hash        TEXT NOT NULL,
  salt             TEXT NOT NULL,
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 5,
  expires_at       TEXT NOT NULL,
  used_at          TEXT,
  revoked_at       TEXT,
  proof_sha256     TEXT,
  proof_expires_at TEXT,
  proof_used_at    TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX mfa_email_codes_user_idx ON mfa_email_codes (user_id, purpose, created_at);
CREATE INDEX mfa_email_codes_email_idx ON mfa_email_codes (email, purpose, created_at);
CREATE INDEX mfa_email_codes_proof_idx ON mfa_email_codes (proof_sha256);

CREATE TABLE mfa_passkeys (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  credential_id   TEXT NOT NULL UNIQUE,
  public_key_spki TEXT NOT NULL,
  algorithm       INTEGER NOT NULL,
  sign_count      INTEGER NOT NULL DEFAULT 0,
  transports      TEXT NOT NULL DEFAULT '[]',
  label           TEXT NOT NULL DEFAULT 'Passkey',
  last_used_at    TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX mfa_passkeys_user_idx ON mfa_passkeys (user_id);

CREATE TABLE mfa_webauthn_challenges (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  session_id INTEGER REFERENCES sessions (id) ON DELETE CASCADE,
  purpose    TEXT NOT NULL CHECK (purpose IN ('register', 'authenticate', 'action')),
  challenge  TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX mfa_webauthn_challenges_user_idx ON mfa_webauthn_challenges (user_id, purpose, created_at);
