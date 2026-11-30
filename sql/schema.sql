-- DoorKing Gate Manager: PostgreSQL schema (tables and indexes).
--
-- The single source of the schema: the server applies this file every time it opens the database (src/db.ts
-- openStore), and `node cli.ts db-setup` uses it to set up a new database. Every statement is idempotent
-- (IF NOT EXISTS), so running it again on an existing database only adds what is missing and never removes data.
--
-- By hand, as the app's login, on a database it owns:
--   psql -h 127.0.0.1 -U doorking -d doorking -v ON_ERROR_STOP=1 -f sql/schema.sql
--
-- No rows are seeded: accounts (hashed passwords), gates (encrypted master codes, filled by a DKS pull) and the
-- encryption key are created by the app and the CLI. Table and column meanings: docs/DB.md.
-- Changing the schema: add tables/columns here with IF NOT EXISTS; for a new column on an existing table put it in
-- the CREATE TABLE (new databases) and add an ALTER TABLE ... ADD COLUMN IF NOT EXISTS at the end (older ones).

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, password_hash TEXT NOT NULL, email TEXT UNIQUE,
  dark BOOLEAN NOT NULL, must_change BOOLEAN NOT NULL, created_at TIMESTAMPTZ NOT NULL, created_by TEXT NOT NULL,
  last_sign_in TIMESTAMPTZ, sign_ins INTEGER NOT NULL, webauthn_id TEXT, pending_email TEXT, phone TEXT,
  notify_access BOOLEAN NOT NULL DEFAULT true, notify_alerts BOOLEAN NOT NULL DEFAULT true,
  hidden_relays JSONB NOT NULL DEFAULT '{}'::jsonb);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_uniq ON users (LOWER(email)) WHERE email IS NOT NULL;
CREATE TABLE IF NOT EXISTS managed_gates (phone TEXT PRIMARY KEY, master_code TEXT NOT NULL, dks_user TEXT NOT NULL,
  dks_password TEXT NOT NULL, added_by TEXT NOT NULL, added_at TIMESTAMPTZ NOT NULL,
  verified BOOLEAN NOT NULL DEFAULT true);
CREATE TABLE IF NOT EXISTS prefs (
  phone TEXT PRIMARY KEY CONSTRAINT prefs_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  data JSONB NOT NULL);
CREATE TABLE IF NOT EXISTS history (seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, id TEXT NOT NULL UNIQUE,
  phone TEXT NOT NULL CONSTRAINT history_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  data JSONB NOT NULL);
CREATE INDEX IF NOT EXISTS history_phone ON history (phone, seq);
CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY,
  phone TEXT NOT NULL CONSTRAINT schedules_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  username TEXT NOT NULL, data JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL, last_due TIMESTAMPTZ, last_run TIMESTAMPTZ,
  last_result TEXT, last_error TEXT);
CREATE INDEX IF NOT EXISTS schedules_phone ON schedules (phone);
CREATE TABLE IF NOT EXISTS cameras (
  phone TEXT PRIMARY KEY CONSTRAINT cameras_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  data JSONB NOT NULL, password TEXT NOT NULL, saved_by TEXT NOT NULL, saved_at TIMESTAMPTZ NOT NULL);
CREATE TABLE IF NOT EXISTS snapshots (
  phone TEXT NOT NULL CONSTRAINT snapshots_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  minute TEXT NOT NULL, status TEXT NOT NULL,
  files JSONB NOT NULL, error TEXT, attempts INTEGER NOT NULL, at TIMESTAMPTZ NOT NULL, shifts JSONB,
  video_attempts INTEGER NOT NULL DEFAULT 0, short JSONB, PRIMARY KEY (phone, minute));
CREATE INDEX IF NOT EXISTS snapshots_phone_active ON snapshots (phone) WHERE status <> 'removed';
CREATE TABLE IF NOT EXISTS notes (
  phone TEXT NOT NULL CONSTRAINT notes_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  code TEXT NOT NULL, note TEXT NOT NULL,
  saved_by TEXT NOT NULL, saved_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (phone, code));
CREATE TABLE IF NOT EXISTS tx_history (
  phone TEXT NOT NULL CONSTRAINT tx_history_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  seq INTEGER NOT NULL, raw TEXT NOT NULL,
  year INTEGER NOT NULL, added_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (phone, seq));
CREATE TABLE IF NOT EXISTS tx_pulls (
  phone TEXT PRIMARY KEY CONSTRAINT tx_pulls_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  pulled_at TIMESTAMPTZ NOT NULL);
CREATE TABLE IF NOT EXISTS gate_files (
  phone TEXT NOT NULL CONSTRAINT gate_files_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  copy TEXT NOT NULL CHECK (copy IN ('pulled', 'base', 'working')),
  name TEXT NOT NULL, data BYTEA NOT NULL, saved_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (phone, copy, name));
CREATE TABLE IF NOT EXISTS gate_residents (
  phone TEXT NOT NULL CONSTRAINT gate_residents_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  seq INTEGER NOT NULL, directory_code TEXT NOT NULL,
  type TEXT NOT NULL, name TEXT NOT NULL, hidden BOOLEAN NOT NULL, area_code TEXT NOT NULL, phone_number TEXT NOT NULL,
  entry_code TEXT NOT NULL, security_level INTEGER, floor INTEGER, elevator_ref INTEGER, entry_offset INTEGER,
  record_offset INTEGER, PRIMARY KEY (phone, seq));
CREATE INDEX IF NOT EXISTS gate_residents_phone_code ON gate_residents (phone, directory_code);
CREATE TABLE IF NOT EXISTS gate_cards (
  phone TEXT NOT NULL CONSTRAINT gate_cards_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  slot INTEGER NOT NULL, card_number TEXT NOT NULL,
  directory_code TEXT, raw_code TEXT, PRIMARY KEY (phone, slot));
CREATE INDEX IF NOT EXISTS gate_cards_phone_code ON gate_cards (phone, directory_code, slot);
CREATE TABLE IF NOT EXISTS gate_settings (
  phone TEXT NOT NULL CONSTRAINT gate_settings_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  key TEXT NOT NULL, grp TEXT NOT NULL, name TEXT NOT NULL,
  value TEXT NOT NULL, PRIMARY KEY (phone, key));
CREATE TABLE IF NOT EXISTS gate_state (
  phone TEXT PRIMARY KEY CONSTRAINT gate_state_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  pulled_at TIMESTAMPTZ NOT NULL, checked_at TIMESTAMPTZ NOT NULL,
  round_trip_ok BOOLEAN NOT NULL, problems JSONB NOT NULL, rebuild_ok BOOLEAN, rebuild_problems JSONB);
CREATE TABLE IF NOT EXISTS gate_working (
  phone TEXT PRIMARY KEY CONSTRAINT gate_working_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  dir_digits INTEGER NOT NULL, area_code_mode INTEGER NOT NULL,
  area_codes JSONB NOT NULL, middle_pointer TEXT NOT NULL, base_ok BOOLEAN NOT NULL, saved_at TIMESTAMPTZ NOT NULL, extra JSONB,
  sizes JSONB, conflicts JSONB NOT NULL DEFAULT '[]');
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL, last_seen TIMESTAMPTZ NOT NULL,
  gate TEXT CONSTRAINT sessions_gate_fkey REFERENCES managed_gates(phone) ON DELETE SET NULL,
  strong_at TIMESTAMPTZ, client TEXT NOT NULL DEFAULT 'web', mcp_grant JSONB);
CREATE INDEX IF NOT EXISTS sessions_username ON sessions (username);
CREATE INDEX IF NOT EXISTS sessions_gate ON sessions (gate) WHERE gate IS NOT NULL;
CREATE TABLE IF NOT EXISTS gate_access (phone TEXT NOT NULL REFERENCES managed_gates ON DELETE CASCADE,
  username TEXT NOT NULL REFERENCES users ON DELETE CASCADE, role TEXT NOT NULL CHECK (role IN ('admin', 'editor', 'readonly', 'resident')),
  granted_by TEXT NOT NULL, granted_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (phone, username));
CREATE INDEX IF NOT EXISTS gate_access_username ON gate_access (username);
CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, phone TEXT NOT NULL REFERENCES managed_gates ON DELETE CASCADE,
  name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin', 'editor', 'readonly')), secret_hash TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ, last_used_at TIMESTAMPTZ,
  scopes JSONB);
CREATE INDEX IF NOT EXISTS api_keys_phone ON api_keys (phone);
CREATE UNIQUE INDEX IF NOT EXISTS api_keys_secret_hash_uniq ON api_keys (secret_hash);
CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  rp_id TEXT NOT NULL, public_key BYTEA NOT NULL, counter BIGINT NOT NULL, transports JSONB, name TEXT NOT NULL,
  device_type TEXT NOT NULL, backed_up BOOLEAN NOT NULL, created_at TIMESTAMPTZ NOT NULL, last_used_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS passkeys_username ON passkeys (username);
-- Single sign-on: a provider identity (config.json sso.providers id + the provider's permanent subject) linked to an account.
CREATE TABLE IF NOT EXISTS user_identities (provider TEXT NOT NULL, subject TEXT NOT NULL,
  username TEXT NOT NULL REFERENCES users ON DELETE CASCADE, email TEXT NOT NULL, linked_at TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ, last_claims JSONB, PRIMARY KEY (provider, subject));
CREATE INDEX IF NOT EXISTS user_identities_username ON user_identities (username);
CREATE TABLE IF NOT EXISTS push_subscriptions (id TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL, label TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL, last_used_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS push_subscriptions_username ON push_subscriptions (username);
CREATE TABLE IF NOT EXISTS resident_portal (
  phone TEXT NOT NULL CONSTRAINT resident_portal_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  code TEXT NOT NULL, email TEXT NOT NULL DEFAULT '',
  enabled BOOLEAN NOT NULL DEFAULT FALSE, username TEXT REFERENCES users ON DELETE SET NULL, updated_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (phone, code));
CREATE INDEX IF NOT EXISTS resident_portal_username ON resident_portal (username);
CREATE TABLE IF NOT EXISTS portal_events (id BIGSERIAL PRIMARY KEY,
  phone TEXT NOT NULL CONSTRAINT portal_events_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  directory_code TEXT NOT NULL,
  username TEXT NOT NULL, relay INTEGER NOT NULL, event_type TEXT NOT NULL DEFAULT 'Portal Open',
  access TEXT NOT NULL DEFAULT 'Admit', ts TIMESTAMPTZ NOT NULL, result TEXT NOT NULL, error TEXT);
CREATE INDEX IF NOT EXISTS portal_events_phone_ts ON portal_events (phone, ts DESC);
CREATE INDEX IF NOT EXISTS portal_events_unit_ts ON portal_events (phone, directory_code, ts DESC);
CREATE TABLE IF NOT EXISTS resident_code_rerolls (id BIGSERIAL PRIMARY KEY,
  phone TEXT NOT NULL CONSTRAINT resident_code_rerolls_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  directory_code TEXT NOT NULL,
  username TEXT NOT NULL, old_code TEXT NOT NULL, new_code TEXT NOT NULL, synced_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL);
CREATE INDEX IF NOT EXISTS resident_code_rerolls_unit ON resident_code_rerolls (phone, directory_code, created_at DESC);
CREATE TABLE IF NOT EXISTS resident_requests (id BIGSERIAL PRIMARY KEY,
  phone TEXT NOT NULL CONSTRAINT resident_requests_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  directory_code TEXT NOT NULL,
  username TEXT NOT NULL REFERENCES users ON DELETE CASCADE, kind TEXT NOT NULL, payload JSONB NOT NULL,
  note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ NOT NULL,
  reviewed_by TEXT, reviewed_at TIMESTAMPTZ, review_note TEXT);
CREATE INDEX IF NOT EXISTS resident_requests_phone ON resident_requests (phone, status, created_at DESC);
CREATE INDEX IF NOT EXISTS resident_requests_username ON resident_requests (username);
CREATE TABLE IF NOT EXISTS suspicious_reports (id BIGSERIAL PRIMARY KEY,
  phone TEXT NOT NULL CONSTRAINT suspicious_reports_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  directory_code TEXT NOT NULL,
  username TEXT NOT NULL, tx_source TEXT NOT NULL, tx_key TEXT NOT NULL, tx_ts TIMESTAMPTZ NOT NULL,
  tx_summary TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open',
  created_at TIMESTAMPTZ NOT NULL, reviewed_by TEXT, reviewed_at TIMESTAMPTZ, review_note TEXT,
  UNIQUE (phone, directory_code, tx_source, tx_key));
CREATE INDEX IF NOT EXISTS suspicious_reports_phone ON suspicious_reports (phone, status, created_at DESC);
CREATE TABLE IF NOT EXISTS login_audit (id BIGSERIAL PRIMARY KEY, username TEXT, identifier TEXT NOT NULL, role TEXT,
  method TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT, ip TEXT NOT NULL, user_agent TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL);
CREATE INDEX IF NOT EXISTS login_audit_created ON login_audit (created_at DESC);
CREATE INDEX IF NOT EXISTS login_audit_username ON login_audit (username, created_at DESC);
CREATE TABLE IF NOT EXISTS email_tokens (token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('verify', 'reset', 'invite')),
  username TEXT NOT NULL REFERENCES users ON DELETE CASCADE, data TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL);
CREATE INDEX IF NOT EXISTS email_tokens_username ON email_tokens (username, kind);
CREATE TABLE IF NOT EXISTS emails (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, to_addr TEXT NOT NULL, subject TEXT NOT NULL,
  kind TEXT NOT NULL, body TEXT, status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'failed')), attempts INTEGER NOT NULL,
  next_try TIMESTAMPTZ NOT NULL, error TEXT, created_at TIMESTAMPTZ NOT NULL, sent_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS emails_due ON emails (status, next_try);
CREATE TABLE IF NOT EXISTS relay_timers (
  phone TEXT NOT NULL CONSTRAINT relay_timers_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  relay INTEGER NOT NULL, release_at TIMESTAMPTZ NOT NULL,
  set_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  PRIMARY KEY (phone, relay));
CREATE INDEX IF NOT EXISTS relay_timers_due ON relay_timers (release_at);
CREATE TABLE IF NOT EXISTS gate_pull_archive (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone TEXT NOT NULL CONSTRAINT gate_pull_archive_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  pulled_at TIMESTAMPTZ NOT NULL, actor TEXT NOT NULL, hash TEXT NOT NULL,
  residents_count INTEGER NOT NULL, cards_count INTEGER NOT NULL,
  names_bin BYTEA NOT NULL, phone_bin BYTEA NOT NULL, cards_bin BYTEA NOT NULL);
CREATE INDEX IF NOT EXISTS gate_pull_archive_phone ON gate_pull_archive (phone, id DESC);
CREATE TABLE IF NOT EXISTS webhooks (id TEXT PRIMARY KEY,
  phone TEXT NOT NULL CONSTRAINT webhooks_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  name TEXT NOT NULL, url TEXT NOT NULL,
  secret TEXT NOT NULL, events JSONB NOT NULL, enabled BOOLEAN NOT NULL DEFAULT true, created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL);
CREATE INDEX IF NOT EXISTS webhooks_phone ON webhooks (phone);
CREATE TABLE IF NOT EXISTS webhook_deliveries (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES webhooks ON DELETE CASCADE, phone TEXT NOT NULL, event TEXT NOT NULL,
  payload TEXT, status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'failed')), attempts INTEGER NOT NULL,
  next_try TIMESTAMPTZ NOT NULL, last_status INTEGER, last_error TEXT, created_at TIMESTAMPTZ NOT NULL, sent_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS webhook_deliveries_due ON webhook_deliveries (status, next_try);
CREATE INDEX IF NOT EXISTS webhook_deliveries_webhook ON webhook_deliveries (webhook_id);
CREATE INDEX IF NOT EXISTS webhook_deliveries_phone_id ON webhook_deliveries (phone, id DESC);
CREATE TABLE IF NOT EXISTS fcm_tokens (id TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE, label TEXT NOT NULL DEFAULT 'Android', created_at TIMESTAMPTZ NOT NULL, last_used_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS fcm_tokens_username ON fcm_tokens (username);
CREATE TABLE IF NOT EXISTS biometric_keys (id TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  public_key_spki TEXT NOT NULL, label TEXT NOT NULL DEFAULT 'Android', created_at TIMESTAMPTZ NOT NULL, last_used_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS biometric_keys_username ON biometric_keys (username);
CREATE UNIQUE INDEX IF NOT EXISTS biometric_keys_public_key_uniq ON biometric_keys (public_key_spki);

-- Upgrades of databases made before these columns existed.
ALTER TABLE users ADD COLUMN IF NOT EXISTS webauthn_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_email TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_access BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_alerts BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS hidden_relays JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE gate_cards ADD COLUMN IF NOT EXISTS raw_code TEXT;
ALTER TABLE gate_working ADD COLUMN IF NOT EXISTS area_codes JSONB NOT NULL DEFAULT '[]';
ALTER TABLE gate_working ADD COLUMN IF NOT EXISTS middle_pointer TEXT NOT NULL DEFAULT 'ffffff';
ALTER TABLE gate_working ADD COLUMN IF NOT EXISTS extra JSONB;
ALTER TABLE gate_working ADD COLUMN IF NOT EXISTS sizes JSONB;
ALTER TABLE gate_working ADD COLUMN IF NOT EXISTS conflicts JSONB NOT NULL DEFAULT '[]';
ALTER TABLE gate_state ADD COLUMN IF NOT EXISTS rebuild_ok BOOLEAN;
ALTER TABLE gate_state ADD COLUMN IF NOT EXISTS rebuild_problems JSONB;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS strong_at TIMESTAMPTZ;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS client TEXT NOT NULL DEFAULT 'web';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS mcp_grant JSONB;
ALTER TABLE user_identities ADD COLUMN IF NOT EXISTS last_claims JSONB;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS scopes JSONB;
ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS verified BOOLEAN NOT NULL DEFAULT true;
DROP TABLE IF EXISTS gates, credentials, sign_ins;
CREATE UNIQUE INDEX IF NOT EXISTS users_webauthn_id_uniq ON users (webauthn_id) WHERE webauthn_id IS NOT NULL;
DROP INDEX IF EXISTS resident_portal_email;
DO $$ BEGIN
  ALTER TABLE gate_access DROP CONSTRAINT IF EXISTS gate_access_role_check;
  ALTER TABLE gate_access ADD CONSTRAINT gate_access_role_check CHECK (role IN ('admin', 'editor', 'readonly', 'resident'));
  ALTER TABLE api_keys DROP CONSTRAINT IF EXISTS api_keys_role_check;
  ALTER TABLE api_keys ADD CONSTRAINT api_keys_role_check CHECK (role IN ('admin', 'editor', 'readonly'));
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'schedules'::regclass AND contype = 'f' AND conname = 'schedules_phone_fkey') THEN
    ALTER TABLE schedules ADD CONSTRAINT schedules_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'cameras'::regclass AND contype = 'f' AND conname = 'cameras_phone_fkey') THEN
    ALTER TABLE cameras ADD CONSTRAINT cameras_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sessions'::regclass AND contype = 'f' AND conname = 'sessions_gate_fkey') THEN
    ALTER TABLE sessions ADD CONSTRAINT sessions_gate_fkey FOREIGN KEY (gate) REFERENCES managed_gates(phone) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'resident_portal'::regclass AND contype = 'f' AND conname = 'resident_portal_phone_fkey') THEN
    ALTER TABLE resident_portal ADD CONSTRAINT resident_portal_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'resident_requests'::regclass AND contype = 'f' AND conname = 'resident_requests_phone_fkey') THEN
    ALTER TABLE resident_requests ADD CONSTRAINT resident_requests_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'relay_timers'::regclass AND contype = 'f' AND conname = 'relay_timers_phone_fkey') THEN
    ALTER TABLE relay_timers ADD CONSTRAINT relay_timers_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'webhooks'::regclass AND contype = 'f' AND conname = 'webhooks_phone_fkey') THEN
    ALTER TABLE webhooks ADD CONSTRAINT webhooks_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'portal_events'::regclass AND contype = 'f' AND conname = 'portal_events_phone_fkey') THEN
    ALTER TABLE portal_events ADD CONSTRAINT portal_events_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'resident_code_rerolls'::regclass AND contype = 'f' AND conname = 'resident_code_rerolls_phone_fkey') THEN
    ALTER TABLE resident_code_rerolls ADD CONSTRAINT resident_code_rerolls_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'suspicious_reports'::regclass AND contype = 'f' AND conname = 'suspicious_reports_phone_fkey') THEN
    ALTER TABLE suspicious_reports ADD CONSTRAINT suspicious_reports_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'notes'::regclass AND contype = 'f' AND conname = 'notes_phone_fkey') THEN
    ALTER TABLE notes ADD CONSTRAINT notes_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'history'::regclass AND contype = 'f' AND conname = 'history_phone_fkey') THEN
    ALTER TABLE history ADD CONSTRAINT history_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'snapshots'::regclass AND contype = 'f' AND conname = 'snapshots_phone_fkey') THEN
    ALTER TABLE snapshots ADD CONSTRAINT snapshots_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'prefs'::regclass AND contype = 'f' AND conname = 'prefs_phone_fkey') THEN
    ALTER TABLE prefs ADD CONSTRAINT prefs_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'tx_history'::regclass AND contype = 'f' AND conname = 'tx_history_phone_fkey') THEN
    ALTER TABLE tx_history ADD CONSTRAINT tx_history_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'tx_pulls'::regclass AND contype = 'f' AND conname = 'tx_pulls_phone_fkey') THEN
    ALTER TABLE tx_pulls ADD CONSTRAINT tx_pulls_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'gate_files'::regclass AND contype = 'f' AND conname = 'gate_files_phone_fkey') THEN
    ALTER TABLE gate_files ADD CONSTRAINT gate_files_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'gate_residents'::regclass AND contype = 'f' AND conname = 'gate_residents_phone_fkey') THEN
    ALTER TABLE gate_residents ADD CONSTRAINT gate_residents_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'gate_cards'::regclass AND contype = 'f' AND conname = 'gate_cards_phone_fkey') THEN
    ALTER TABLE gate_cards ADD CONSTRAINT gate_cards_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'gate_settings'::regclass AND contype = 'f' AND conname = 'gate_settings_phone_fkey') THEN
    ALTER TABLE gate_settings ADD CONSTRAINT gate_settings_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'gate_state'::regclass AND contype = 'f' AND conname = 'gate_state_phone_fkey') THEN
    ALTER TABLE gate_state ADD CONSTRAINT gate_state_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'gate_working'::regclass AND contype = 'f' AND conname = 'gate_working_phone_fkey') THEN
    ALTER TABLE gate_working ADD CONSTRAINT gate_working_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'gate_pull_archive'::regclass AND contype = 'f' AND conname = 'gate_pull_archive_phone_fkey') THEN
    ALTER TABLE gate_pull_archive ADD CONSTRAINT gate_pull_archive_phone_fkey FOREIGN KEY (phone) REFERENCES managed_gates(phone) ON DELETE CASCADE;
  END IF;
END $$;
