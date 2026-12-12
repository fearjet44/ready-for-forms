-- Single-use agent registration invite codes (SQLite, local dev/tests only).
-- Keep in step with migrations/postgres/014_agent_invites.sql.

CREATE TABLE agent_invites (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  code_sha256           TEXT NOT NULL UNIQUE,
  code_prefix           TEXT NOT NULL,
  scopes_json           TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(scopes_json)),
  label                 TEXT NOT NULL CHECK (trim(label) <> ''),
  target_user_id        INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_by_user_id    INTEGER REFERENCES users (id) ON DELETE SET NULL,
  expires_at            TEXT NOT NULL,
  consumed_at           TEXT,
  consumed_agent_name   TEXT,
  revoked_at            TEXT,
  issued_token_id       INTEGER REFERENCES api_tokens (id) ON DELETE SET NULL,
  token_expires_in_days INTEGER CHECK (token_expires_in_days IS NULL OR (token_expires_in_days >= 1 AND token_expires_in_days <= 3650)),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX agent_invites_expires_idx ON agent_invites (expires_at);
CREATE INDEX agent_invites_created_idx ON agent_invites (created_at DESC, id DESC);
