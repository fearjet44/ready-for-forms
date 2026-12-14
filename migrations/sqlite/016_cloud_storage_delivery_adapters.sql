-- Widen delivery_destinations and delivery_jobs adapter constraints for cloud storage adapters (SQLite).
-- Keep in step with migrations/postgres/016_cloud_storage_delivery_adapters.sql.
--
-- SQLite cannot alter CHECK constraints in place, so delivery_destinations and delivery_jobs
-- are rebuilt via the 12-step procedure with foreign-key verification.
-- sqlite:rebuild-foreign-keys

CREATE TABLE delivery_destinations_new (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  name              TEXT NOT NULL CHECK (trim(name) <> ''),
  adapter           TEXT NOT NULL CHECK (adapter IN ('email', 'webhook', 's3', 'dropbox', 'google_drive', 'microsoft_graph', 'box')),
  scope_type        TEXT NOT NULL CHECK (scope_type IN ('org', 'form', 'batch')),
  form_id           TEXT REFERENCES forms (id) ON DELETE CASCADE,
  events            TEXT NOT NULL DEFAULT '["form.signed"]' CHECK (json_valid(events)),
  enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  config            TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config)),
  secret_encrypted  TEXT,
  secret_hint       TEXT,
  created_by        INTEGER REFERENCES users (id) ON DELETE SET NULL,
  updated_by        INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT delivery_destinations_scope_form_check CHECK ((scope_type = 'form') = (form_id IS NOT NULL))
);

INSERT INTO delivery_destinations_new (
  id, name, adapter, scope_type, form_id, events, enabled, config,
  secret_encrypted, secret_hint, created_by, updated_by, created_at, updated_at
)
SELECT
  id, name, adapter, scope_type, form_id, events, enabled, config,
  secret_encrypted, secret_hint, created_by, updated_by, created_at, updated_at
FROM delivery_destinations;

DROP TABLE delivery_destinations;
ALTER TABLE delivery_destinations_new RENAME TO delivery_destinations;

CREATE INDEX delivery_destinations_scope_idx
  ON delivery_destinations (scope_type, form_id)
  WHERE enabled = 1;

CREATE TABLE delivery_jobs_new (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  destination_id    INTEGER REFERENCES delivery_destinations (id) ON DELETE SET NULL,
  destination_name  TEXT NOT NULL,
  adapter           TEXT NOT NULL CHECK (adapter IN ('email', 'webhook', 's3', 'dropbox', 'google_drive', 'microsoft_graph', 'box')),
  event_type        TEXT NOT NULL CHECK (event_type IN ('form.signed', 'batch.completed', 'delivery.test')),
  entity_type       TEXT NOT NULL CHECK (entity_type IN ('submission', 'batch', 'destination')),
  entity_id         INTEGER,
  form_id           TEXT,
  idempotency_key   TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'succeeded', 'failed', 'dead')),
  attempts          INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts      INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  next_attempt_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  locked_at         TEXT,
  locked_by         TEXT,
  completed_at      TEXT,
  last_error        TEXT,
  response_status   INTEGER,
  external_id       TEXT,
  payload_meta      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_meta)),
  created_by        INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO delivery_jobs_new (
  id, destination_id, destination_name, adapter, event_type, entity_type, entity_id, form_id,
  idempotency_key, status, attempts, max_attempts, next_attempt_at, locked_at, locked_by,
  completed_at, last_error, response_status, external_id, payload_meta, created_by, created_at, updated_at
)
SELECT
  id, destination_id, destination_name, adapter, event_type, entity_type, entity_id, form_id,
  idempotency_key, status, attempts, max_attempts, next_attempt_at, locked_at, locked_by,
  completed_at, last_error, response_status, external_id, payload_meta, created_by, created_at, updated_at
FROM delivery_jobs;

DROP TABLE delivery_jobs;
ALTER TABLE delivery_jobs_new RENAME TO delivery_jobs;

CREATE INDEX delivery_jobs_due_idx
  ON delivery_jobs (next_attempt_at, id)
  WHERE status IN ('pending', 'failed');

CREATE INDEX delivery_jobs_entity_idx
  ON delivery_jobs (entity_type, entity_id, id DESC);

CREATE INDEX delivery_jobs_dest_idx
  ON delivery_jobs (destination_id, id DESC);

CREATE INDEX delivery_jobs_form_idx
  ON delivery_jobs (form_id, id DESC);
