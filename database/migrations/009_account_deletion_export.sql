ALTER TABLE gyms ADD COLUMN IF NOT EXISTS deletion_requested_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deletion_scheduled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_export_at TIMESTAMPTZ;
INSERT INTO schema_migrations(version) VALUES ('009_account_deletion_export') ON CONFLICT DO NOTHING;
