-- Single-use agent registration invite codes (Postgres).

CREATE TABLE agent_invites (
  id                    BIGSERIAL PRIMARY KEY,
  code_sha256           TEXT NOT NULL UNIQUE,
  code_prefix           TEXT NOT NULL,
  scopes_json           JSONB NOT NULL DEFAULT '[]'::jsonb,
  label                 TEXT NOT NULL CHECK (btrim(label) <> ''),
  target_user_id        BIGINT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_by_user_id    BIGINT REFERENCES users (id) ON DELETE SET NULL,
  expires_at            TIMESTAMPTZ NOT NULL,
  consumed_at           TIMESTAMPTZ,
  consumed_agent_name   TEXT,
  revoked_at            TIMESTAMPTZ,
  issued_token_id       BIGINT REFERENCES api_tokens (id) ON DELETE SET NULL,
  token_expires_in_days INTEGER CHECK (token_expires_in_days IS NULL OR (token_expires_in_days >= 1 AND token_expires_in_days <= 3650)),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX agent_invites_expires_idx ON agent_invites (expires_at);
CREATE INDEX agent_invites_created_idx ON agent_invites (created_at DESC, id DESC);
