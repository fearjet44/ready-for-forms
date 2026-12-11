-- Pluggable Delivery Destinations, Durable Outbox Jobs, Download Tokens, and Batch Completion (Postgres).

ALTER TABLE batches
  ADD COLUMN completed_at TIMESTAMPTZ,
  ADD COLUMN completed_by BIGINT REFERENCES users (id) ON DELETE SET NULL;

CREATE TABLE delivery_destinations (
  id                BIGSERIAL PRIMARY KEY,
  name              TEXT NOT NULL CHECK (btrim(name) <> ''),
  adapter           TEXT NOT NULL CHECK (adapter IN ('email', 'webhook')),
  scope_type        TEXT NOT NULL CHECK (scope_type IN ('org', 'form', 'batch')),
  form_id           TEXT REFERENCES forms (id) ON DELETE CASCADE,
  events            JSONB NOT NULL DEFAULT '["form.signed"]'::jsonb,
  enabled           BOOLEAN NOT NULL DEFAULT TRUE,
  config            JSONB NOT NULL DEFAULT '{}'::jsonb,
  secret_encrypted  TEXT,
  secret_hint       TEXT,
  created_by        BIGINT REFERENCES users (id) ON DELETE SET NULL,
  updated_by        BIGINT REFERENCES users (id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT delivery_destinations_scope_form_check CHECK ((scope_type = 'form') = (form_id IS NOT NULL))
);

CREATE INDEX delivery_destinations_scope_idx
  ON delivery_destinations (scope_type, form_id)
  WHERE enabled = TRUE;

CREATE TABLE delivery_jobs (
  id                BIGSERIAL PRIMARY KEY,
  destination_id    BIGINT REFERENCES delivery_destinations (id) ON DELETE SET NULL,
  destination_name  TEXT NOT NULL,
  adapter           TEXT NOT NULL CHECK (adapter IN ('email', 'webhook')),
  event_type        TEXT NOT NULL CHECK (event_type IN ('form.signed', 'batch.completed', 'delivery.test')),
  entity_type       TEXT NOT NULL CHECK (entity_type IN ('submission', 'batch', 'destination')),
  entity_id         BIGINT,
  form_id           TEXT,
  idempotency_key   TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'succeeded', 'failed', 'dead')),
  attempts          INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts      INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  next_attempt_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_at         TIMESTAMPTZ,
  locked_by         TEXT,
  completed_at      TIMESTAMPTZ,
  last_error        TEXT,
  response_status   INTEGER,
  external_id       TEXT,
  payload_meta      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by        BIGINT REFERENCES users (id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX delivery_jobs_due_idx
  ON delivery_jobs (next_attempt_at, id)
  WHERE status IN ('pending', 'failed');

CREATE INDEX delivery_jobs_entity_idx
  ON delivery_jobs (entity_type, entity_id, id DESC);

CREATE INDEX delivery_jobs_dest_idx
  ON delivery_jobs (destination_id, id DESC);

CREATE INDEX delivery_jobs_form_idx
  ON delivery_jobs (form_id, id DESC);

CREATE TABLE delivery_download_tokens (
  id                  BIGSERIAL PRIMARY KEY,
  token_sha256        TEXT NOT NULL UNIQUE,
  job_id              BIGINT REFERENCES delivery_jobs (id) ON DELETE CASCADE,
  entity_type         TEXT NOT NULL CHECK (entity_type IN ('submission', 'batch')),
  entity_id           BIGINT NOT NULL,
  expires_at          TIMESTAMPTZ NOT NULL,
  download_count      INTEGER NOT NULL DEFAULT 0 CHECK (download_count >= 0),
  last_downloaded_at  TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX delivery_download_tokens_expires_idx
  ON delivery_download_tokens (expires_at);
