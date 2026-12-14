-- One-time guest / external signer form links and per-form opt-in toggle (Postgres).

ALTER TABLE forms ADD COLUMN guest_signing_enabled BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE guest_invites (
  id                    BIGSERIAL PRIMARY KEY,
  token_sha256          TEXT NOT NULL UNIQUE,
  token_prefix          TEXT NOT NULL,
  form_id               TEXT NOT NULL REFERENCES forms (id) ON DELETE CASCADE,
  prefill_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
  locked_fields_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
  serial_line           TEXT,
  recipient_name        TEXT,
  recipient_email       TEXT,
  require_email_code    BOOLEAN NOT NULL DEFAULT FALSE,
  email_code_sha256     TEXT,
  email_code_expires_at TIMESTAMPTZ,
  email_code_attempts   INTEGER NOT NULL DEFAULT 0 CHECK (email_code_attempts >= 0),
  email_verified_at     TIMESTAMPTZ,
  signer_name           TEXT,
  expires_at            TIMESTAMPTZ NOT NULL,
  consumed_at           TIMESTAMPTZ,
  revoked_at            TIMESTAMPTZ,
  created_by_user_id    BIGINT REFERENCES users (id) ON DELETE SET NULL,
  submission_id         BIGINT REFERENCES submissions (id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX guest_invites_form_idx ON guest_invites (form_id, created_at DESC, id DESC);
CREATE INDEX guest_invites_expires_idx ON guest_invites (expires_at);
CREATE INDEX guest_invites_created_idx ON guest_invites (created_at DESC, id DESC);
CREATE INDEX guest_invites_submission_idx ON guest_invites (submission_id) WHERE submission_id IS NOT NULL;
