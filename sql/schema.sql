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
-- Canonical schema: every table, column, constraint, and index is declared inline with IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, password_hash TEXT NOT NULL, email TEXT UNIQUE,
  dark BOOLEAN NOT NULL, must_change BOOLEAN NOT NULL, created_at TIMESTAMPTZ NOT NULL, created_by TEXT NOT NULL,
  last_sign_in TIMESTAMPTZ, sign_ins INTEGER NOT NULL, webauthn_id TEXT, pending_email TEXT, phone TEXT,
  notify_access BOOLEAN NOT NULL DEFAULT true, notify_alerts BOOLEAN NOT NULL DEFAULT true,
  hidden_relays JSONB NOT NULL DEFAULT '{}'::jsonb, alert_prefs JSONB, reset_at TIMESTAMPTZ);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_uniq ON users (LOWER(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_webauthn_id_uniq ON users (webauthn_id) WHERE webauthn_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS bridge_devices (
  id TEXT PRIMARY KEY CONSTRAINT bridge_devices_id_check CHECK (id ~ '^[0-9a-f]{16}$'),
  public_key_spki TEXT NOT NULL, name TEXT NOT NULL, owner TEXT REFERENCES users ON DELETE SET NULL,
  registered_by TEXT NOT NULL, registered_at TIMESTAMPTZ NOT NULL, revoked_at TIMESTAMPTZ, revoked_by TEXT,
  firmware TEXT, last_seen_at TIMESTAMPTZ,
  board_variant TEXT CONSTRAINT bridge_devices_board_variant_check CHECK (board_variant IN ('p4-eth', 'p4-wifi6', 'p4-nano')),
  key_source TEXT CONSTRAINT bridge_devices_key_source_check CHECK (key_source IN ('ecdsa_efuse', 'nvs_sw')),
  radio_settings JSONB, radio_settings_at TIMESTAMPTZ,
  radio_settings_source TEXT CONSTRAINT bridge_devices_radio_source_check CHECK (radio_settings_source IN ('read', 'set')),
  gate_phone TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS bridge_devices_owner ON bridge_devices (owner) WHERE owner IS NOT NULL;
ALTER TABLE bridge_devices ADD COLUMN IF NOT EXISTS radio_settings JSONB;
ALTER TABLE bridge_devices ADD COLUMN IF NOT EXISTS radio_settings_at TIMESTAMPTZ;
ALTER TABLE bridge_devices ADD COLUMN IF NOT EXISTS radio_settings_source TEXT
  CONSTRAINT bridge_devices_radio_source_check CHECK (radio_settings_source IN ('read', 'set'));
ALTER TABLE bridge_devices ADD COLUMN IF NOT EXISTS board_variant TEXT
  CONSTRAINT bridge_devices_board_variant_check CHECK (board_variant IN ('p4-eth', 'p4-wifi6', 'p4-nano'));
ALTER TABLE bridge_devices ADD COLUMN IF NOT EXISTS key_source TEXT
  CONSTRAINT bridge_devices_key_source_check CHECK (key_source IN ('ecdsa_efuse', 'nvs_sw'));
DO $$
DECLARE
  con RECORD;
BEGIN
  FOR con IN SELECT conname FROM pg_constraint
    WHERE conrelid = to_regclass('bridge_devices') AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%board_variant%' AND pg_get_constraintdef(oid) NOT LIKE '%''p4-nano''%'
  LOOP
    EXECUTE format('ALTER TABLE bridge_devices DROP CONSTRAINT %I', con.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass('bridge_devices') AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%board_variant%' AND pg_get_constraintdef(oid) LIKE '%''p4-nano''%') THEN
    ALTER TABLE bridge_devices
      ADD CONSTRAINT bridge_devices_board_variant_check CHECK (board_variant IN ('p4-eth', 'p4-wifi6', 'p4-nano'));
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS managed_gates (phone TEXT PRIMARY KEY, master_code TEXT NOT NULL, dks_user TEXT NOT NULL,
  dks_password TEXT NOT NULL, added_by TEXT NOT NULL, added_at TIMESTAMPTZ NOT NULL,
  verified BOOLEAN NOT NULL DEFAULT true, conn_type TEXT NOT NULL DEFAULT 'dks_cellular',
  system_family TEXT NOT NULL DEFAULT 'series30'
    CONSTRAINT managed_gates_system_family_check CHECK (system_family IN ('series30', 'series4e', 'series1812')),
  board_info JSONB,
  board_model TEXT, board_revision TEXT, mem_plus TEXT,
  dks_phone TEXT, net_host TEXT, net_port INTEGER, serial_device TEXT, serial_baud INTEGER,
  bridge_device TEXT CONSTRAINT managed_gates_bridge_device_fkey REFERENCES bridge_devices(id) ON DELETE RESTRICT);
ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS conn_type TEXT NOT NULL DEFAULT 'dks_cellular';
ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS system_family TEXT NOT NULL DEFAULT 'series30'
  CONSTRAINT managed_gates_system_family_check CHECK (system_family IN ('series30', 'series4e', 'series1812'));
ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS board_info JSONB;
ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS dks_phone TEXT;
ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS net_host TEXT;
ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS net_port INTEGER;
ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS serial_device TEXT;
ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS serial_baud INTEGER;
ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS board_model TEXT;
ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS board_revision TEXT;
ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS mem_plus TEXT;
ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS bridge_device TEXT
  CONSTRAINT managed_gates_bridge_device_fkey REFERENCES bridge_devices(id) ON DELETE RESTRICT;
-- A gate's active bridge is cleared (not blocked) when the bridge row is forgotten.
ALTER TABLE managed_gates DROP CONSTRAINT IF EXISTS managed_gates_bridge_device_fkey;
ALTER TABLE managed_gates ADD CONSTRAINT managed_gates_bridge_device_fkey FOREIGN KEY (bridge_device) REFERENCES bridge_devices(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS managed_gates_bridge_device_uniq ON managed_gates (bridge_device) WHERE bridge_device IS NOT NULL;
ALTER TABLE bridge_devices ADD COLUMN IF NOT EXISTS gate_phone TEXT;
UPDATE bridge_devices b SET gate_phone = g.phone FROM managed_gates g WHERE g.bridge_device = b.id AND b.gate_phone IS NULL;
DELETE FROM bridge_devices WHERE gate_phone IS NULL;
ALTER TABLE bridge_devices DROP CONSTRAINT IF EXISTS bridge_devices_gate_phone_fkey;
ALTER TABLE bridge_devices ADD CONSTRAINT bridge_devices_gate_phone_fkey FOREIGN KEY (gate_phone) REFERENCES managed_gates(phone) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE bridge_devices ALTER COLUMN gate_phone SET NOT NULL;
CREATE INDEX IF NOT EXISTS bridge_devices_gate_phone_idx ON bridge_devices (gate_phone);
CREATE TABLE IF NOT EXISTS bridge_local_users (
  device_id TEXT PRIMARY KEY REFERENCES bridge_devices(id) ON DELETE CASCADE,
  username TEXT NOT NULL,
  salt_hex TEXT NOT NULL,
  verifier_hex TEXT NOT NULL,
  password_enc TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  revealed_at TIMESTAMPTZ,
  pending_reroll BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS bridge_audit_log (
  id BIGSERIAL PRIMARY KEY,
  device_id TEXT NOT NULL,
  gate_phone TEXT,
  actor TEXT,
  action TEXT NOT NULL,
  detail JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS bridge_audit_log_device_created_idx ON bridge_audit_log (device_id, created_at DESC);
CREATE TABLE IF NOT EXISTS bridge_console_auth (
  code TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  approved_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS bridge_ota_releases (
  id TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  board_variant TEXT NOT NULL CONSTRAINT bridge_ota_releases_board_variant_check CHECK (board_variant IN ('p4-eth', 'p4-wifi6', 'p4-nano')),
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  file_path TEXT NOT NULL,
  pq_sig JSONB,
  uploaded_by TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE bridge_ota_releases ADD COLUMN IF NOT EXISTS board_variant TEXT NOT NULL DEFAULT 'p4-eth'
  CONSTRAINT bridge_ota_releases_board_variant_check CHECK (board_variant IN ('p4-eth', 'p4-wifi6', 'p4-nano'));
ALTER TABLE bridge_ota_releases ALTER COLUMN board_variant DROP DEFAULT;
DO $$
DECLARE
  con RECORD;
BEGIN
  FOR con IN SELECT conname FROM pg_constraint
    WHERE conrelid = to_regclass('bridge_ota_releases') AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%board_variant%' AND pg_get_constraintdef(oid) NOT LIKE '%''p4-nano''%'
  LOOP
    EXECUTE format('ALTER TABLE bridge_ota_releases DROP CONSTRAINT %I', con.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass('bridge_ota_releases') AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%board_variant%' AND pg_get_constraintdef(oid) LIKE '%''p4-nano''%') THEN
    ALTER TABLE bridge_ota_releases
      ADD CONSTRAINT bridge_ota_releases_board_variant_check CHECK (board_variant IN ('p4-eth', 'p4-wifi6', 'p4-nano'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS bridge_ota_releases_variant_created_idx ON bridge_ota_releases (board_variant, created_at DESC);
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
  seq INTEGER NOT NULL,
  raw TEXT NOT NULL,
  year INTEGER NOT NULL, added_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (phone, seq));
CREATE INDEX IF NOT EXISTS tx_history_phone_year ON tx_history (phone, year, raw text_pattern_ops);
CREATE TABLE IF NOT EXISTS tx_pulls (
  phone TEXT PRIMARY KEY CONSTRAINT tx_pulls_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  pulled_at TIMESTAMPTZ NOT NULL, last_tx_marker TEXT);
ALTER TABLE tx_pulls ADD COLUMN IF NOT EXISTS last_tx_marker TEXT;
CREATE TABLE IF NOT EXISTS gate_files (
  phone TEXT NOT NULL CONSTRAINT gate_files_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  copy TEXT NOT NULL CHECK (copy IN ('pulled', 'base', 'working')),
  name TEXT NOT NULL, data BYTEA NOT NULL, saved_at TIMESTAMPTZ NOT NULL,
  area_code_mode INTEGER CONSTRAINT gate_files_area_code_mode_check CHECK (area_code_mode IN (10, 255)),
  PRIMARY KEY (phone, copy, name));
ALTER TABLE gate_files ADD COLUMN IF NOT EXISTS area_code_mode INTEGER CONSTRAINT gate_files_area_code_mode_check CHECK (area_code_mode IN (10, 255));
CREATE TABLE IF NOT EXISTS gate_residents (
  phone TEXT NOT NULL CONSTRAINT gate_residents_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  seq INTEGER NOT NULL, directory_code TEXT NOT NULL,
  type TEXT NOT NULL, name TEXT NOT NULL, hidden BOOLEAN NOT NULL, area_code TEXT NOT NULL, phone_number TEXT NOT NULL,
  entry_code TEXT NOT NULL, security_level INTEGER, floor INTEGER, elevator_ref INTEGER, entry_offset INTEGER,
  record_offset INTEGER, slot_meta JSONB, PRIMARY KEY (phone, seq));
ALTER TABLE gate_residents ADD COLUMN IF NOT EXISTS slot_meta JSONB;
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
  strong_at TIMESTAMPTZ, client TEXT NOT NULL DEFAULT 'web', mcp_grant JSONB,
  auth_class TEXT NOT NULL DEFAULT 'full' CHECK (auth_class IN ('full', 'social_resident')));
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS auth_class TEXT NOT NULL DEFAULT 'full' CHECK (auth_class IN ('full', 'social_resident'));
CREATE INDEX IF NOT EXISTS sessions_username ON sessions (username);
CREATE INDEX IF NOT EXISTS sessions_gate ON sessions (gate) WHERE gate IS NOT NULL;
CREATE TABLE IF NOT EXISTS gate_sso_providers (
  id              TEXT PRIMARY KEY,
  phone           TEXT NOT NULL CONSTRAINT gate_sso_providers_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  issuer          TEXT NOT NULL,
  client_id       TEXT NOT NULL,
  client_secret   TEXT NOT NULL,
  allowed_domains JSONB NOT NULL DEFAULT '[]'::jsonb,
  auto_create     BOOLEAN NOT NULL DEFAULT false,
  role_map        JSONB NOT NULL DEFAULT '{}'::jsonb,
  strong_acrs     JSONB NOT NULL DEFAULT '[]'::jsonb,
  max_age_hours   DOUBLE PRECISION NOT NULL DEFAULT 0,
  passwords       BOOLEAN NOT NULL DEFAULT true,
  default_for_new BOOLEAN NOT NULL DEFAULT false,
  show_on_login   BOOLEAN NOT NULL DEFAULT false,
  native_google   BOOLEAN NOT NULL DEFAULT false,
  enabled         BOOLEAN NOT NULL DEFAULT true,
  tested_at       TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gate_sso_providers_phone_idx ON gate_sso_providers (phone);
CREATE TABLE IF NOT EXISTS gate_access (phone TEXT NOT NULL REFERENCES managed_gates ON DELETE CASCADE,
  username TEXT NOT NULL REFERENCES users ON DELETE CASCADE, role TEXT NOT NULL CHECK (role IN ('admin', 'editor', 'readonly', 'resident')),
  granted_by TEXT NOT NULL, granted_at TIMESTAMPTZ NOT NULL,
  sso_provider_id TEXT CONSTRAINT gate_access_sso_provider_id_fkey REFERENCES gate_sso_providers(id) ON DELETE SET NULL,
  sso_mode TEXT NOT NULL DEFAULT 'off' CONSTRAINT gate_access_sso_mode_check CHECK (sso_mode IN ('off', 'optional', 'required')),
  CONSTRAINT gate_access_staff_sso_check CHECK ((sso_mode = 'off' AND sso_provider_id IS NULL) OR role <> 'resident'),
  PRIMARY KEY (phone, username));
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
-- Single sign-on: a provider identity (gate_sso_providers id + the provider's permanent subject) linked to an account.
CREATE TABLE IF NOT EXISTS user_identities (provider TEXT NOT NULL, subject TEXT NOT NULL,
  username TEXT NOT NULL REFERENCES users ON DELETE CASCADE, email TEXT NOT NULL, linked_at TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ, last_claims JSONB, PRIMARY KEY (provider, subject));
CREATE INDEX IF NOT EXISTS user_identities_username ON user_identities (username);
-- Resident social login: server-wide consumer OAuth/OIDC identities linked to resident-portal users.
CREATE TABLE IF NOT EXISTS user_social_identities (
  provider     TEXT NOT NULL,
  subject      TEXT NOT NULL,
  username     TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  email        TEXT NOT NULL DEFAULT '',
  linked_at    TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX IF NOT EXISTS user_social_identities_username ON user_social_identities (username);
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
  kind TEXT NOT NULL, gate_phone TEXT REFERENCES managed_gates(phone) ON DELETE SET NULL, category TEXT,
  body TEXT, status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'failed')), attempts INTEGER NOT NULL,
  next_try TIMESTAMPTZ NOT NULL, error TEXT, created_at TIMESTAMPTZ NOT NULL, sent_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS emails_due ON emails (status, next_try);
CREATE INDEX IF NOT EXISTS emails_gate_phone_id ON emails (gate_phone, id DESC) WHERE gate_phone IS NOT NULL;
CREATE TABLE IF NOT EXISTS relay_timers (
  phone TEXT NOT NULL CONSTRAINT relay_timers_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  relay INTEGER NOT NULL, release_at TIMESTAMPTZ,
  set_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  PRIMARY KEY (phone, relay));
CREATE INDEX IF NOT EXISTS relay_timers_due ON relay_timers (release_at);
ALTER TABLE relay_timers ALTER COLUMN release_at DROP NOT NULL;
CREATE TABLE IF NOT EXISTS gate_pull_archive (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone TEXT NOT NULL CONSTRAINT gate_pull_archive_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  system_family TEXT NOT NULL DEFAULT 'series30'
    CONSTRAINT gate_pull_archive_system_family_check CHECK (system_family IN ('series30', 'series4e', 'series1812')),
  pulled_at TIMESTAMPTZ NOT NULL, actor TEXT NOT NULL, hash TEXT NOT NULL,
  residents_count INTEGER NOT NULL, cards_count INTEGER NOT NULL,
  names_bin BYTEA, phone_bin BYTEA, cards_bin BYTEA,
  area_code_mode INTEGER CONSTRAINT gate_pull_archive_area_code_mode_check CHECK (area_code_mode IN (10, 255)));
ALTER TABLE gate_pull_archive ADD COLUMN IF NOT EXISTS system_family TEXT NOT NULL DEFAULT 'series30'
  CONSTRAINT gate_pull_archive_system_family_check CHECK (system_family IN ('series30', 'series4e', 'series1812'));
-- A database made before Series 4E keeps its older system_family CHECK through the ADD COLUMN lines above. Replace
-- each CHECK on system_family that lacks 'series4e' (by the name PostgreSQL gave it), then add the named one unless the
-- table already has a CHECK with 'series4e'. Only the tables of this connection's schema (search_path) are looked at.
DO $$
DECLARE
  tbl TEXT;
  con RECORD;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['managed_gates', 'gate_pull_archive'] LOOP
    FOR con IN SELECT conname FROM pg_constraint
      WHERE conrelid = to_regclass(tbl) AND contype = 'c'
        AND pg_get_constraintdef(oid) LIKE '%system_family%' AND pg_get_constraintdef(oid) NOT LIKE '%''series4e''%'
    LOOP
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', tbl, con.conname);
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid = to_regclass(tbl) AND contype = 'c'
        AND pg_get_constraintdef(oid) LIKE '%system_family%' AND pg_get_constraintdef(oid) LIKE '%''series4e''%') THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (system_family IN (''series30'', ''series4e'', ''series1812''))',
        tbl, tbl || '_system_family_check');
    END IF;
  END LOOP;
END $$;
ALTER TABLE gate_pull_archive ALTER COLUMN names_bin DROP NOT NULL;
ALTER TABLE gate_pull_archive ALTER COLUMN phone_bin DROP NOT NULL;
ALTER TABLE gate_pull_archive ALTER COLUMN cards_bin DROP NOT NULL;
ALTER TABLE gate_pull_archive ADD COLUMN IF NOT EXISTS area_code_mode INTEGER CONSTRAINT gate_pull_archive_area_code_mode_check CHECK (area_code_mode IN (10, 255));
CREATE TABLE IF NOT EXISTS gate_pull_archive_files (
  pull_id BIGINT NOT NULL REFERENCES gate_pull_archive(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  data BYTEA NOT NULL,
  PRIMARY KEY (pull_id, name));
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
  token TEXT NOT NULL UNIQUE, label TEXT NOT NULL DEFAULT 'Android', created_at TIMESTAMPTZ NOT NULL, last_used_at TIMESTAMPTZ,
  session_hash TEXT REFERENCES sessions(token_hash) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS fcm_tokens_username ON fcm_tokens (username);
CREATE INDEX IF NOT EXISTS fcm_tokens_session_hash ON fcm_tokens (session_hash) WHERE session_hash IS NOT NULL;
CREATE TABLE IF NOT EXISTS biometric_keys (id TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  public_key_spki TEXT NOT NULL, label TEXT NOT NULL DEFAULT 'Android', created_at TIMESTAMPTZ NOT NULL, last_used_at TIMESTAMPTZ,
  session_hash TEXT REFERENCES sessions(token_hash) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS biometric_keys_username ON biometric_keys (username);
CREATE UNIQUE INDEX IF NOT EXISTS biometric_keys_public_key_uniq ON biometric_keys (public_key_spki);
CREATE INDEX IF NOT EXISTS biometric_keys_session_hash ON biometric_keys (session_hash) WHERE session_hash IS NOT NULL;
CREATE TABLE IF NOT EXISTS gate_logos (
  phone TEXT PRIMARY KEY REFERENCES managed_gates(phone) ON DELETE CASCADE,
  token TEXT UNIQUE,
  slug TEXT UNIQUE,
  mime TEXT,
  bytes BYTEA,
  dark_token TEXT UNIQUE,
  dark_mime TEXT,
  dark_bytes BYTEA,
  banner_token TEXT UNIQUE,
  banner_mime TEXT,
  banner_bytes BYTEA,
  banner_dark_token TEXT UNIQUE,
  banner_dark_mime TEXT,
  banner_dark_bytes BYTEA,
  logo_mode TEXT NOT NULL DEFAULT 'with_name' CHECK (logo_mode IN ('with_name', 'replace_name')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE gate_logos ALTER COLUMN token DROP NOT NULL;
ALTER TABLE gate_logos ALTER COLUMN mime DROP NOT NULL;
ALTER TABLE gate_logos ALTER COLUMN bytes DROP NOT NULL;
ALTER TABLE gate_logos ADD COLUMN IF NOT EXISTS dark_token TEXT UNIQUE;
ALTER TABLE gate_logos ADD COLUMN IF NOT EXISTS dark_mime TEXT;
ALTER TABLE gate_logos ADD COLUMN IF NOT EXISTS dark_bytes BYTEA;
ALTER TABLE gate_logos ADD COLUMN IF NOT EXISTS banner_token TEXT UNIQUE;
ALTER TABLE gate_logos ADD COLUMN IF NOT EXISTS banner_mime TEXT;
ALTER TABLE gate_logos ADD COLUMN IF NOT EXISTS banner_bytes BYTEA;
ALTER TABLE gate_logos ADD COLUMN IF NOT EXISTS banner_dark_token TEXT UNIQUE;
ALTER TABLE gate_logos ADD COLUMN IF NOT EXISTS banner_dark_mime TEXT;
ALTER TABLE gate_logos ADD COLUMN IF NOT EXISTS banner_dark_bytes BYTEA;
CREATE INDEX IF NOT EXISTS gate_logos_slug_idx ON gate_logos(slug) WHERE slug IS NOT NULL;
CREATE TABLE IF NOT EXISTS gate_domains (
  phone TEXT PRIMARY KEY REFERENCES managed_gates(phone) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  verify_token TEXT NOT NULL,
  record_type TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  verified_at TIMESTAMPTZ,
  last_checked_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS gate_domains_verified_domain_uniq
  ON gate_domains (LOWER(domain)) WHERE status = 'verified';
CREATE TABLE IF NOT EXISTS gate_email_settings (
  phone         TEXT PRIMARY KEY REFERENCES managed_gates(phone) ON DELETE CASCADE,
  mode          TEXT NOT NULL DEFAULT 'default' CHECK (mode IN ('default', 'smtp')),
  from_name     TEXT NOT NULL DEFAULT '',
  reply_to      TEXT NOT NULL DEFAULT '',
  smtp_host     TEXT NOT NULL DEFAULT '',
  smtp_port     INTEGER NOT NULL DEFAULT 587,
  smtp_security TEXT NOT NULL DEFAULT 'starttls' CHECK (smtp_security IN ('smtps', 'starttls', 'auto')),
  smtp_user     TEXT NOT NULL DEFAULT '',
  smtp_password TEXT NOT NULL DEFAULT '',
  from_address  TEXT NOT NULL DEFAULT '',
  tested_at     TIMESTAMPTZ,
  updated_by    TEXT NOT NULL DEFAULT '',
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
