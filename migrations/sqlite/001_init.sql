-- Ready 4 Forms initial schema (SQLite, local dev/tests only).
-- Keep in step with migrations/postgres/001_init.sql.

CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'pilot' CHECK (role IN ('admin', 'pilot', 'mechanic', 'viewer')),
  pin_hash      TEXT,
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX users_email_lower_key ON users (lower(email));

CREATE TABLE forms (
  id               TEXT PRIMARY KEY,
  title            TEXT NOT NULL,
  version          INTEGER NOT NULL DEFAULT 1,
  template_sha256  TEXT NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE submissions (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  form_id          TEXT NOT NULL REFERENCES forms (id),
  form_version     INTEGER NOT NULL,
  template_sha256  TEXT NOT NULL,
  user_id          INTEGER REFERENCES users (id),
  tail             TEXT,
  status           TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('draft', 'submitted', 'emailed', 'void')),
  data             TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data)),
  pdf_sha256       TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX submissions_form_created_idx ON submissions (form_id, created_at DESC);
CREATE INDEX submissions_tail_created_idx ON submissions (tail, created_at DESC);

CREATE TABLE serial_scopes (
  scope         TEXT PRIMARY KEY CHECK (scope <> ''),
  prefix        TEXT NOT NULL DEFAULT '',
  padding       INTEGER NOT NULL DEFAULT 5 CHECK (padding BETWEEN 0 AND 12),
  start_number  INTEGER NOT NULL DEFAULT 1 CHECK (start_number >= 0),
  next_number   INTEGER NOT NULL CHECK (next_number >= start_number),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE serials (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  scope          TEXT NOT NULL REFERENCES serial_scopes (scope),
  number         INTEGER NOT NULL CHECK (number >= 0),
  formatted      TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'void')),
  submission_id  INTEGER REFERENCES submissions (id),
  issued_by      INTEGER REFERENCES users (id),
  issued_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  voided_at      TEXT,
  voided_by      INTEGER REFERENCES users (id),
  void_reason    TEXT,
  CONSTRAINT serials_scope_number_key UNIQUE (scope, number),
  CONSTRAINT serials_void_consistent CHECK ((status = 'void') = (voided_at IS NOT NULL))
);
CREATE INDEX serials_submission_idx ON serials (submission_id);

CREATE TRIGGER serials_no_delete BEFORE DELETE ON serials
BEGIN
  SELECT RAISE(ABORT, 'serials are permanent; void instead of deleting');
END;

CREATE TRIGGER serials_immutable BEFORE UPDATE ON serials
WHEN NEW.scope <> OLD.scope OR NEW.number <> OLD.number OR NEW.formatted <> OLD.formatted
BEGIN
  SELECT RAISE(ABORT, 'serial scope/number/formatted are immutable');
END;

CREATE TRIGGER serials_no_reinstate BEFORE UPDATE ON serials
WHEN OLD.status = 'void' AND NEW.status <> 'void'
BEGIN
  SELECT RAISE(ABORT, 'voided serials cannot be reinstated');
END;

CREATE TABLE audit_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  actor_user_id  INTEGER REFERENCES users (id),
  action         TEXT NOT NULL,
  entity_type    TEXT NOT NULL,
  entity_id      TEXT,
  details        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details))
);
CREATE INDEX audit_log_entity_idx ON audit_log (entity_type, entity_id, id);

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
