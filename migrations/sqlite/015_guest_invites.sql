-- One-time guest / external signer form links and per-form opt-in toggle (SQLite, local dev/tests only).
-- Keep in step with migrations/postgres/015_guest_invites.sql.

ALTER TABLE forms ADD COLUMN guest_signing_enabled INTEGER NOT NULL DEFAULT 0 CHECK (guest_signing_enabled IN (0, 1));

CREATE TABLE guest_invites (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  token_sha256          TEXT NOT NULL UNIQUE,
  token_prefix          TEXT NOT NULL,
  form_id               TEXT NOT NULL REFERENCES forms (id) ON DELETE CASCADE,
  prefill_json          TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(prefill_json)),
  locked_fields_json    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(locked_fields_json)),
  serial_line           TEXT,
  recipient_name        TEXT,
  recipient_email       TEXT,
  require_email_code    INTEGER NOT NULL DEFAULT 0 CHECK (require_email_code IN (0, 1)),
  email_code_sha256     TEXT,
  email_code_expires_at TEXT,
  email_code_attempts   INTEGER NOT NULL DEFAULT 0 CHECK (email_code_attempts >= 0),
  email_verified_at     TEXT,
  signer_name           TEXT,
  expires_at            TEXT NOT NULL,
  consumed_at           TEXT,
  revoked_at            TEXT,
  created_by_user_id    INTEGER REFERENCES users (id) ON DELETE SET NULL,
  submission_id         INTEGER REFERENCES submissions (id) ON DELETE SET NULL,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX guest_invites_form_idx ON guest_invites (form_id, created_at DESC, id DESC);
CREATE INDEX guest_invites_expires_idx ON guest_invites (expires_at);
CREATE INDEX guest_invites_created_idx ON guest_invites (created_at DESC, id DESC);
CREATE INDEX guest_invites_submission_idx ON guest_invites (submission_id) WHERE submission_id IS NOT NULL;
