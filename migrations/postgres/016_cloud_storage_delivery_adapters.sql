-- Widen delivery_destinations and delivery_jobs adapter constraints for cloud storage adapters (Postgres).

ALTER TABLE delivery_destinations
  DROP CONSTRAINT IF EXISTS delivery_destinations_adapter_check,
  ADD CONSTRAINT delivery_destinations_adapter_check
    CHECK (adapter IN ('email', 'webhook', 's3', 'dropbox', 'google_drive', 'microsoft_graph', 'box'));

ALTER TABLE delivery_jobs
  DROP CONSTRAINT IF EXISTS delivery_jobs_adapter_check,
  ADD CONSTRAINT delivery_jobs_adapter_check
    CHECK (adapter IN ('email', 'webhook', 's3', 'dropbox', 'google_drive', 'microsoft_graph', 'box'));
