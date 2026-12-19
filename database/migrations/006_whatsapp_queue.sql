-- Persistent WhatsApp message queue on top of notification_logs.
-- Safe to run more than once. Does not delete or alter existing rows.
ALTER TABLE notification_logs ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;
ALTER TABLE notification_logs ADD COLUMN IF NOT EXISTS payload JSONB;
ALTER TABLE notification_logs ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE notification_logs ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;
ALTER TABLE notification_logs ADD COLUMN IF NOT EXISTS delivery_status VARCHAR(20);
CREATE INDEX IF NOT EXISTS idx_notification_queue
  ON notification_logs(status, scheduled_at)
  WHERE status IN ('scheduled','failed');
CREATE INDEX IF NOT EXISTS idx_notification_provider_msg
  ON notification_logs(provider_message_id)
  WHERE provider_message_id IS NOT NULL;
