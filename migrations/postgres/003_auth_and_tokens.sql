-- Unified user authentication, sessions, and scoped agent API tokens (Postgres).

ALTER TABLE users
  ADD COLUMN password_hash TEXT,
  ADD COLUMN pin_failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (pin_failed_attempts >= 0),
  ADD COLUMN pin_locked_until TIMESTAMPTZ,
  ADD COLUMN last_login_at TIMESTAMPTZ;

CREATE TABLE sessions (
  id                     BIGSERIAL PRIMARY KEY,
  token_sha256           TEXT NOT NULL UNIQUE,
  user_id                BIGINT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  batch_pin_verified_at  TIMESTAMPTZ,
  expires_at             TIMESTAMPTZ NOT NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_agent             TEXT,
  ip_address             TEXT
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

CREATE TABLE api_tokens (
  id            BIGSERIAL PRIMARY KEY,
  user_id       BIGINT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  token_prefix  TEXT NOT NULL,
  token_sha256  TEXT NOT NULL UNIQUE,
  scopes        JSONB NOT NULL DEFAULT '[]'::jsonb,
  expires_at    TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ,
  last_used_at  TIMESTAMPTZ,
  created_by    BIGINT REFERENCES users (id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX api_tokens_user_idx ON api_tokens (user_id);
