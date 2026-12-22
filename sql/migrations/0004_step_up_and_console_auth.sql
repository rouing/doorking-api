-- Migration 0004: add sessions.password_step_up_until, bridge_console_auth.request_id, and device/status index.
DO $$
BEGIN
  IF to_regclass(format('%I.sessions', current_schema())) IS NOT NULL THEN
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS password_step_up_until TIMESTAMPTZ;
  END IF;
  IF to_regclass(format('%I.bridge_console_auth', current_schema())) IS NOT NULL THEN
    ALTER TABLE bridge_console_auth ADD COLUMN IF NOT EXISTS request_id INTEGER;
    CREATE INDEX IF NOT EXISTS bridge_console_auth_device_status_idx ON bridge_console_auth (device_id, status);
    WITH ranked AS (
      SELECT code, ROW_NUMBER() OVER (PARTITION BY device_id ORDER BY created_at DESC, code DESC) AS rn
      FROM bridge_console_auth
      WHERE status = 'pending'
    )
    UPDATE bridge_console_auth b
    SET status = 'expired'
    FROM ranked r
    WHERE b.code = r.code AND r.rn > 1;
    CREATE UNIQUE INDEX IF NOT EXISTS bridge_console_auth_pending_device_idx ON bridge_console_auth (device_id) WHERE status = 'pending';
  END IF;
END $$;
