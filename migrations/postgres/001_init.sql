-- Ready 4 Forms initial schema (Postgres).

CREATE TABLE users (
  id            BIGSERIAL PRIMARY KEY,
  email         TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'pilot' CHECK (role IN ('admin', 'pilot', 'mechanic', 'viewer')),
  pin_hash      TEXT,
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_lower_key ON users (lower(email));

-- Mirrors the file-based registry (forms/<id>/form.json) so submissions can
-- reference the exact form version and template they were rendered from.
CREATE TABLE forms (
  id               TEXT PRIMARY KEY,
  title            TEXT NOT NULL,
  version          INTEGER NOT NULL DEFAULT 1,
  template_sha256  TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE submissions (
  id               BIGSERIAL PRIMARY KEY,
  form_id          TEXT NOT NULL REFERENCES forms (id),
  form_version     INTEGER NOT NULL,
  template_sha256  TEXT NOT NULL,
  user_id          BIGINT REFERENCES users (id),
  tail             TEXT,
  status           TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('draft', 'submitted', 'emailed', 'void')),
  data             JSONB NOT NULL DEFAULT '{}'::jsonb,
  pdf_sha256       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX submissions_form_created_idx ON submissions (form_id, created_at DESC);
CREATE INDEX submissions_tail_created_idx ON submissions (tail, created_at DESC);

-- One counter row per scope ('global' or a tail number). Allocation is
-- UPDATE ... RETURNING on this row inside a transaction, so the row lock
-- serializes concurrent allocators and a rolled-back transaction leaves no gap.
CREATE TABLE serial_scopes (
  scope         TEXT PRIMARY KEY CHECK (scope <> ''),
  prefix        TEXT NOT NULL DEFAULT '',
  padding       INTEGER NOT NULL DEFAULT 5 CHECK (padding BETWEEN 0 AND 12),
  start_number  BIGINT NOT NULL DEFAULT 1 CHECK (start_number >= 0),
  next_number   BIGINT NOT NULL CHECK (next_number >= start_number),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every issued number, forever. Voiding keeps the row (and the number).
CREATE TABLE serials (
  id             BIGSERIAL PRIMARY KEY,
  scope          TEXT NOT NULL REFERENCES serial_scopes (scope),
  number         BIGINT NOT NULL CHECK (number >= 0),
  formatted      TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'void')),
  submission_id  BIGINT REFERENCES submissions (id),
  issued_by      BIGINT REFERENCES users (id),
  issued_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  voided_at      TIMESTAMPTZ,
  voided_by      BIGINT REFERENCES users (id),
  void_reason    TEXT,
  CONSTRAINT serials_scope_number_key UNIQUE (scope, number),
  CONSTRAINT serials_void_consistent CHECK ((status = 'void') = (voided_at IS NOT NULL))
);
CREATE INDEX serials_submission_idx ON serials (submission_id);

CREATE FUNCTION serials_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'serials are permanent; void instead of deleting' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.scope <> OLD.scope OR NEW.number <> OLD.number OR NEW.formatted <> OLD.formatted THEN
    RAISE EXCEPTION 'serial scope/number/formatted are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status = 'void' AND NEW.status <> 'void' THEN
    RAISE EXCEPTION 'voided serials cannot be reinstated' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER serials_guard BEFORE UPDATE OR DELETE ON serials FOR EACH ROW EXECUTE FUNCTION serials_guard();

-- Append-only audit trail (AC 120-78A record integrity groundwork for M1).
CREATE TABLE audit_log (
  id             BIGSERIAL PRIMARY KEY,
  occurred_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_user_id  BIGINT REFERENCES users (id),
  action         TEXT NOT NULL,
  entity_type    TEXT NOT NULL,
  entity_id      TEXT,
  details        JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_log_entity_idx ON audit_log (entity_type, entity_id, id);

CREATE FUNCTION audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = 'integrity_constraint_violation';
END;
$$;
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
