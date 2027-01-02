-- DoorKing Gate Manager: PostgreSQL declarative schema (tables, constraints, and indexes).
--
-- Applied on startup by src/migrations.ts (runMigrations via openStore) alongside numbered data migrations in
-- sql/migrations/. Every statement is idempotent (IF NOT EXISTS), with a single DO $$ guard for the circular foreign
-- key between bridge_devices(gate_phone) and managed_gates(bridge_device).
--
-- No rows are seeded: accounts, gates, and the encryption key are created by the app and CLI. Table docs: docs/DB.md.

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, password_hash TEXT NOT NULL, email TEXT UNIQUE,
  dark BOOLEAN NOT NULL, must_change BOOLEAN NOT NULL, created_at TIMESTAMPTZ NOT NULL, created_by TEXT NOT NULL,
  last_sign_in TIMESTAMPTZ, sign_ins INTEGER NOT NULL, webauthn_id TEXT, pending_email TEXT, phone TEXT,
  notify_access BOOLEAN NOT NULL DEFAULT true, notify_alerts BOOLEAN NOT NULL DEFAULT true,
  hidden_relays JSONB NOT NULL DEFAULT '{}'::jsonb, alert_prefs JSONB, reset_at TIMESTAMPTZ,
  is_server_admin BOOLEAN NOT NULL DEFAULT false);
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
CREATE INDEX IF NOT EXISTS bridge_devices_owner_idx ON bridge_devices (owner) WHERE owner IS NOT NULL;
CREATE INDEX IF NOT EXISTS bridge_devices_gate_phone_idx ON bridge_devices (gate_phone);
CREATE TABLE IF NOT EXISTS managed_gates (phone TEXT PRIMARY KEY, master_code TEXT NOT NULL, dks_user TEXT NOT NULL,
  dks_password TEXT NOT NULL, added_by TEXT NOT NULL, added_at TIMESTAMPTZ NOT NULL,
  verified BOOLEAN NOT NULL DEFAULT true,
  conn_type TEXT NOT NULL DEFAULT 'dks_cellular'
    CONSTRAINT managed_gates_conn_type_check CHECK (
      conn_type IN (
        'dks_cellular', 'dks_data_ip', 'dks_voip', 'im_server_modem',
        'network_tcp', 'rs232', 'serial_bridge', 'local_serial'
      )
    ),
  system_family TEXT NOT NULL
    CONSTRAINT managed_gates_system_family_check CHECK (system_family IN ('series30', 'series4e', 'series1812')),
  board_info JSONB,
  board_model TEXT, board_revision TEXT, mem_plus TEXT,
  dks_phone TEXT, net_host TEXT, net_port INTEGER, serial_device TEXT, serial_baud INTEGER,
  bridge_device TEXT CONSTRAINT managed_gates_bridge_device_fkey REFERENCES bridge_devices(id) ON DELETE SET NULL,
  dk_cloud_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  dk_cloud_entry_system_id TEXT
    CONSTRAINT managed_gates_dk_cloud_entry_system_id_check CHECK (
      dk_cloud_entry_system_id IS NULL OR dk_cloud_entry_system_id ~ '^[0-9]{1,12}$'
    ),
  CONSTRAINT managed_gates_dk_cloud_overlay_check CHECK (
    dk_cloud_enabled = (dk_cloud_entry_system_id IS NOT NULL)
    AND (
      NOT dk_cloud_enabled OR (
        system_family = 'series30'
        AND conn_type IN ('dks_cellular', 'dks_data_ip', 'dks_voip', 'im_server_modem')
      )
    )
  ));
CREATE UNIQUE INDEX IF NOT EXISTS managed_gates_bridge_device_uniq ON managed_gates (bridge_device) WHERE bridge_device IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS managed_gates_dk_cloud_entry_system_id_uniq
  ON managed_gates (dk_cloud_entry_system_id)
  WHERE dk_cloud_entry_system_id IS NOT NULL;
-- Circular FK: bridge_devices is created before managed_gates so managed_gates.bridge_device can reference it inline.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass(format('%I.bridge_devices', current_schema())) AND conname = 'bridge_devices_gate_phone_fkey'
  ) THEN
    ALTER TABLE bridge_devices
      ADD CONSTRAINT bridge_devices_gate_phone_fkey
      FOREIGN KEY (gate_phone) REFERENCES managed_gates(phone) ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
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
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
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
  status TEXT NOT NULL DEFAULT 'pending'
    CONSTRAINT bridge_console_auth_status_check CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  approved_by TEXT,
  request_id INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS bridge_console_auth_device_status_idx ON bridge_console_auth (device_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS bridge_console_auth_pending_device_uniq ON bridge_console_auth (device_id) WHERE status = 'pending';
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
  gate_phone TEXT REFERENCES managed_gates(phone) ON DELETE CASCADE ON UPDATE CASCADE,
  source TEXT NOT NULL DEFAULT 'custom'
    CONSTRAINT bridge_ota_releases_source_check CHECK (source IN ('github', 'custom')),
  quarantined_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS bridge_ota_releases_variant_created_idx ON bridge_ota_releases (board_variant, created_at DESC);
CREATE INDEX IF NOT EXISTS bridge_ota_releases_gate_variant_created_idx
  ON bridge_ota_releases (gate_phone, board_variant, created_at DESC) WHERE quarantined_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS bridge_ota_releases_global_github_sha_uniq
  ON bridge_ota_releases (board_variant, sha256) WHERE gate_phone IS NULL AND source = 'github' AND quarantined_at IS NULL;
CREATE TABLE IF NOT EXISTS prefs (
  phone TEXT PRIMARY KEY CONSTRAINT prefs_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  data JSONB NOT NULL);
CREATE TABLE IF NOT EXISTS history (seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, id TEXT NOT NULL UNIQUE,
  phone TEXT NOT NULL CONSTRAINT history_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  data JSONB NOT NULL);
CREATE INDEX IF NOT EXISTS history_phone_idx ON history (phone, seq);
CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY,
  phone TEXT NOT NULL CONSTRAINT schedules_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  username TEXT NOT NULL, data JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL, last_due TIMESTAMPTZ, last_run TIMESTAMPTZ,
  last_result TEXT, last_error TEXT);
CREATE INDEX IF NOT EXISTS schedules_phone_idx ON schedules (phone);
CREATE TABLE IF NOT EXISTS schedule_runs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  phone TEXT NOT NULL REFERENCES managed_gates(phone) ON DELETE CASCADE ON UPDATE CASCADE,
  due_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CONSTRAINT schedule_runs_status_check CHECK (status IN ('queued', 'running', 'done', 'failed')),
  locked_until TIMESTAMPTZ,
  locked_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  UNIQUE (schedule_id, due_at)
);
CREATE INDEX IF NOT EXISTS schedule_runs_due_idx ON schedule_runs (due_at, id) WHERE status = 'queued';
CREATE TABLE IF NOT EXISTS gate_jobs (
  id TEXT PRIMARY KEY,
  phone TEXT REFERENCES managed_gates(phone) ON DELETE SET NULL ON UPDATE CASCADE,
  lock_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL
    CONSTRAINT gate_jobs_state_check CHECK (state IN ('running', 'leased', 'done', 'failed', 'cancelled')),
  log TEXT NOT NULL DEFAULT '',
  locked_until TIMESTAMPTZ,
  locked_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS gate_jobs_active_lock_key_uniq
  ON gate_jobs (lock_key) WHERE state IN ('running', 'leased');
CREATE INDEX IF NOT EXISTS gate_jobs_phone_state_idx
  ON gate_jobs (phone, state) WHERE state IN ('running', 'leased');
CREATE TABLE IF NOT EXISTS cameras (
  phone TEXT PRIMARY KEY CONSTRAINT cameras_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  data JSONB NOT NULL, password TEXT NOT NULL, saved_by TEXT NOT NULL, saved_at TIMESTAMPTZ NOT NULL);
CREATE TABLE IF NOT EXISTS snapshots (
  phone TEXT NOT NULL CONSTRAINT snapshots_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  minute TEXT NOT NULL,
  status TEXT NOT NULL
    CONSTRAINT snapshots_status_check CHECK (status IN ('done', 'partial', 'failed', 'removed')),
  files JSONB NOT NULL, error TEXT, attempts INTEGER NOT NULL, at TIMESTAMPTZ NOT NULL, shifts JSONB,
  video_attempts INTEGER NOT NULL DEFAULT 0, short JSONB,
  locked_until TIMESTAMPTZ, locked_by TEXT,
  PRIMARY KEY (phone, minute));
CREATE INDEX IF NOT EXISTS snapshots_phone_active_idx ON snapshots (phone) WHERE status <> 'removed';
CREATE INDEX IF NOT EXISTS snapshots_lease_idx ON snapshots (phone, locked_until) WHERE status <> 'removed';
CREATE TABLE IF NOT EXISTS notes (
  phone TEXT NOT NULL CONSTRAINT notes_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  code TEXT NOT NULL, note TEXT NOT NULL,
  saved_by TEXT NOT NULL, saved_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (phone, code));
CREATE TABLE IF NOT EXISTS tx_history (
  phone TEXT NOT NULL CONSTRAINT tx_history_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  raw TEXT NOT NULL,
  year INTEGER NOT NULL, added_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (phone, seq));
CREATE INDEX IF NOT EXISTS tx_history_phone_year_idx ON tx_history (phone, year, raw text_pattern_ops);
CREATE TABLE IF NOT EXISTS tx_pulls (
  phone TEXT PRIMARY KEY CONSTRAINT tx_pulls_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  pulled_at TIMESTAMPTZ NOT NULL, last_tx_marker TEXT);
CREATE TABLE IF NOT EXISTS gate_files (
  phone TEXT NOT NULL CONSTRAINT gate_files_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  copy TEXT NOT NULL CHECK (copy IN ('pulled', 'base', 'working')),
  name TEXT NOT NULL, data BYTEA NOT NULL, saved_at TIMESTAMPTZ NOT NULL,
  area_code_mode INTEGER CONSTRAINT gate_files_area_code_mode_check CHECK (area_code_mode IS NULL OR area_code_mode IN (10, 255)),
  PRIMARY KEY (phone, copy, name));
CREATE TABLE IF NOT EXISTS gate_residents (
  phone TEXT NOT NULL CONSTRAINT gate_residents_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  seq INTEGER NOT NULL, directory_code TEXT NOT NULL,
  type TEXT NOT NULL, name TEXT NOT NULL, hidden BOOLEAN NOT NULL, area_code TEXT NOT NULL, phone_number TEXT NOT NULL,
  entry_code TEXT NOT NULL, security_level INTEGER, floor INTEGER, elevator_ref INTEGER, entry_offset INTEGER,
  record_offset INTEGER, slot_meta JSONB, PRIMARY KEY (phone, seq));
CREATE INDEX IF NOT EXISTS gate_residents_phone_code_idx ON gate_residents (phone, directory_code);
CREATE TABLE IF NOT EXISTS gate_cards (
  phone TEXT NOT NULL CONSTRAINT gate_cards_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  slot INTEGER NOT NULL, card_number TEXT NOT NULL,
  directory_code TEXT, raw_code TEXT, PRIMARY KEY (phone, slot));
CREATE INDEX IF NOT EXISTS gate_cards_phone_code_idx ON gate_cards (phone, directory_code, slot);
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
CREATE TABLE IF NOT EXISTS gate_working_secrets (
  phone TEXT NOT NULL CONSTRAINT gate_working_secrets_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  key TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  saved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (phone, key));
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  redirect_uris JSONB NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none'
    CONSTRAINT oauth_clients_auth_method_check CHECK (token_endpoint_auth_method = 'none'),
  grant_types JSONB NOT NULL DEFAULT '["authorization_code","refresh_token"]'::jsonb,
  response_types JSONB NOT NULL DEFAULT '["code"]'::jsonb,
  scope TEXT,
  registered_origin TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS oauth_clients_last_used_idx
  ON oauth_clients (COALESCE(last_used_at, created_at));
CREATE TABLE IF NOT EXISTS oauth_grants (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  client_type TEXT NOT NULL DEFAULT 'alexa',
  auth_class TEXT NOT NULL DEFAULT 'full',
  grant_data JSONB NOT NULL,
  refresh_token_hash TEXT NOT NULL,
  resource TEXT,
  origin TEXT,
  strong_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT oauth_grants_id_check CHECK (id ~ '^[0-9a-f]{16}$'),
  CONSTRAINT oauth_grants_client_type_check CHECK (client_type IN ('alexa', 'mcp')),
  CONSTRAINT oauth_grants_auth_class_check CHECK (auth_class IN ('full', 'social_resident'))
);
CREATE UNIQUE INDEX IF NOT EXISTS oauth_grants_refresh_token_hash_uniq ON oauth_grants (refresh_token_hash);
CREATE INDEX IF NOT EXISTS oauth_grants_username_idx ON oauth_grants (username);
CREATE INDEX IF NOT EXISTS oauth_grants_expires_idx ON oauth_grants (expires_at);
CREATE TABLE IF NOT EXISTS oauth_device_codes (
  device_code_hash TEXT PRIMARY KEY,
  user_code_hash TEXT NOT NULL,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  origin TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CONSTRAINT oauth_device_codes_status_check
      CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
  interval_seconds INTEGER NOT NULL DEFAULT 5
    CONSTRAINT oauth_device_codes_interval_check
      CHECK (interval_seconds >= 5 AND interval_seconds <= 60),
  last_poll_at TIMESTAMPTZ,
  username TEXT REFERENCES users(username) ON DELETE CASCADE,
  auth_class TEXT
    CONSTRAINT oauth_device_codes_auth_class_check
      CHECK (auth_class IS NULL OR auth_class IN ('full', 'social_resident')),
  strong_at TIMESTAMPTZ,
  grant_data JSONB,
  grant_id TEXT REFERENCES oauth_grants(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS oauth_device_codes_user_code_hash_uniq
  ON oauth_device_codes (user_code_hash);
CREATE INDEX IF NOT EXISTS oauth_device_codes_expires_idx
  ON oauth_device_codes (expires_at);
CREATE INDEX IF NOT EXISTS oauth_device_codes_username_idx
  ON oauth_device_codes (username) WHERE username IS NOT NULL;
CREATE INDEX IF NOT EXISTS oauth_device_codes_client_id_idx
  ON oauth_device_codes (client_id);
CREATE INDEX IF NOT EXISTS oauth_device_codes_grant_id_idx
  ON oauth_device_codes (grant_id) WHERE grant_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS oauth_consents (
  id TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_type TEXT NOT NULL DEFAULT 'alexa',
  redirect_uri TEXT,
  state TEXT,
  scope TEXT NOT NULL,
  code_challenge TEXT,
  device_code_hash TEXT,
  resource TEXT,
  origin TEXT,
  username TEXT,
  session_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT oauth_consents_id_check CHECK (id ~ '^[0-9a-f]{32}$'),
  CONSTRAINT oauth_consents_client_type_check CHECK (client_type IN ('alexa', 'mcp')),
  CONSTRAINT oauth_consents_flow_check CHECK (
    (device_code_hash IS NOT NULL AND client_type = 'mcp' AND redirect_uri IS NULL AND code_challenge IS NULL)
    OR (device_code_hash IS NULL AND redirect_uri IS NOT NULL AND code_challenge IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS oauth_consents_expires_idx ON oauth_consents (expires_at);
CREATE INDEX IF NOT EXISTS oauth_consents_username_idx ON oauth_consents (username) WHERE username IS NOT NULL;
CREATE TABLE IF NOT EXISTS oauth_auth_codes (
  code_hash TEXT PRIMARY KEY,
  username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  client_type TEXT NOT NULL DEFAULT 'alexa',
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  auth_class TEXT NOT NULL DEFAULT 'full',
  grant_data JSONB NOT NULL,
  grant_id TEXT REFERENCES oauth_grants(id) ON DELETE SET NULL,
  resource TEXT,
  origin TEXT,
  strong_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CONSTRAINT oauth_auth_codes_client_type_check CHECK (client_type IN ('alexa', 'mcp')),
  CONSTRAINT oauth_auth_codes_auth_class_check CHECK (auth_class IN ('full', 'social_resident'))
);
CREATE INDEX IF NOT EXISTS oauth_auth_codes_expires_idx ON oauth_auth_codes (expires_at);
CREATE INDEX IF NOT EXISTS oauth_auth_codes_username_idx ON oauth_auth_codes (username);
CREATE INDEX IF NOT EXISTS oauth_auth_codes_grant_id_idx ON oauth_auth_codes (grant_id) WHERE grant_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS alexa_event_grants (
  grant_id TEXT PRIMARY KEY REFERENCES oauth_grants(id) ON DELETE CASCADE,
  region TEXT NOT NULL,
  lwa_access_token_enc TEXT NOT NULL,
  lwa_refresh_token_enc TEXT NOT NULL,
  lwa_expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT alexa_event_grants_region_check CHECK (region IN ('na', 'eu', 'fe'))
);
CREATE TABLE IF NOT EXISTS alexa_event_outbox (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  phone TEXT NOT NULL REFERENCES managed_gates(phone) ON DELETE CASCADE ON UPDATE CASCADE,
  relay INTEGER NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CONSTRAINT alexa_event_outbox_status_check CHECK (status IN ('queued', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_try TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until TIMESTAMPTZ,
  locked_by TEXT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS alexa_event_outbox_due_idx
  ON alexa_event_outbox (next_try, id) WHERE status = 'queued';
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL, signed_in_at TIMESTAMPTZ, last_seen TIMESTAMPTZ NOT NULL,
  gate TEXT CONSTRAINT sessions_gate_fkey REFERENCES managed_gates(phone) ON DELETE SET NULL,
  strong_at TIMESTAMPTZ, password_step_up_until TIMESTAMPTZ,
  client TEXT NOT NULL DEFAULT 'web', mcp_grant JSONB,
  auth_class TEXT NOT NULL DEFAULT 'full' CHECK (auth_class IN ('full', 'social_resident')),
  oauth_grant_id TEXT REFERENCES oauth_grants(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS sessions_username_idx ON sessions (username);
CREATE INDEX IF NOT EXISTS sessions_gate_idx ON sessions (gate) WHERE gate IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_oauth_grant_id_idx ON sessions (oauth_grant_id) WHERE oauth_grant_id IS NOT NULL;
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
CREATE INDEX IF NOT EXISTS gate_access_username_idx ON gate_access (username);
CREATE INDEX IF NOT EXISTS gate_access_sso_provider_id_idx
  ON gate_access (sso_provider_id) WHERE sso_provider_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, phone TEXT NOT NULL REFERENCES managed_gates ON DELETE CASCADE,
  name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin', 'editor', 'readonly')), secret_hash TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ, last_used_at TIMESTAMPTZ,
  scopes JSONB);
CREATE INDEX IF NOT EXISTS api_keys_phone_idx ON api_keys (phone);
CREATE UNIQUE INDEX IF NOT EXISTS api_keys_secret_hash_uniq ON api_keys (secret_hash);
CREATE TABLE IF NOT EXISTS gate_share_invites (
  id TEXT PRIMARY KEY CONSTRAINT gate_share_invites_id_check CHECK (id ~ '^[0-9a-f]{32}$'),
  phone TEXT NOT NULL REFERENCES managed_gates(phone) ON DELETE CASCADE ON UPDATE CASCADE,
  target_username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  role TEXT NOT NULL CONSTRAINT gate_share_invites_role_check CHECK (role IN ('admin', 'editor', 'readonly', 'resident')),
  portal_code TEXT,
  invited_by_kind TEXT NOT NULL CONSTRAINT gate_share_invites_invited_by_kind_check CHECK (invited_by_kind IN ('user', 'api_key')),
  invited_by_user TEXT REFERENCES users(username) ON DELETE SET NULL,
  invited_by_api_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
  invited_by_label TEXT NOT NULL CONSTRAINT gate_share_invites_invited_by_label_check CHECK (length(trim(invited_by_label)) > 0),
  status TEXT NOT NULL DEFAULT 'pending'
    CONSTRAINT gate_share_invites_status_check CHECK (status IN ('pending', 'accepted', 'declined', 'revoked', 'expired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ,
  CONSTRAINT gate_share_invites_inviter_check CHECK (
    (invited_by_kind = 'user' AND invited_by_api_key_id IS NULL)
    OR (invited_by_kind = 'api_key' AND invited_by_user IS NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS gate_share_invites_pending_uniq
  ON gate_share_invites (phone, target_username, COALESCE(portal_code, '')) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS gate_share_invites_target_pending_idx
  ON gate_share_invites (target_username, expires_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS gate_share_invites_invited_by_user_idx
  ON gate_share_invites (invited_by_user) WHERE invited_by_user IS NOT NULL;
CREATE INDEX IF NOT EXISTS gate_share_invites_invited_by_api_key_idx
  ON gate_share_invites (invited_by_api_key_id) WHERE invited_by_api_key_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  rp_id TEXT NOT NULL, public_key BYTEA NOT NULL, counter BIGINT NOT NULL, transports JSONB, name TEXT NOT NULL,
  device_type TEXT NOT NULL, backed_up BOOLEAN NOT NULL, created_at TIMESTAMPTZ NOT NULL, last_used_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS passkeys_username_idx ON passkeys (username);
CREATE TABLE IF NOT EXISTS user_identities (provider TEXT NOT NULL, subject TEXT NOT NULL,
  username TEXT NOT NULL REFERENCES users ON DELETE CASCADE, email TEXT NOT NULL, linked_at TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ, last_claims JSONB, PRIMARY KEY (provider, subject));
CREATE INDEX IF NOT EXISTS user_identities_username_idx ON user_identities (username);
CREATE TABLE IF NOT EXISTS user_social_identities (
  provider     TEXT NOT NULL,
  subject      TEXT NOT NULL,
  username     TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  email        TEXT NOT NULL DEFAULT '',
  linked_at    TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX IF NOT EXISTS user_social_identities_username_idx ON user_social_identities (username);
CREATE TABLE IF NOT EXISTS push_subscriptions (id TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL, label TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL, last_used_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS push_subscriptions_username_idx ON push_subscriptions (username);
CREATE TABLE IF NOT EXISTS resident_portal (
  phone TEXT NOT NULL CONSTRAINT resident_portal_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  code TEXT NOT NULL, email TEXT NOT NULL DEFAULT '',
  enabled BOOLEAN NOT NULL DEFAULT FALSE, username TEXT REFERENCES users ON DELETE SET NULL, updated_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (phone, code));
CREATE INDEX IF NOT EXISTS resident_portal_username_idx ON resident_portal (username);
CREATE TABLE IF NOT EXISTS portal_events (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone TEXT NOT NULL CONSTRAINT portal_events_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  directory_code TEXT NOT NULL,
  username TEXT NOT NULL, relay INTEGER NOT NULL, event_type TEXT NOT NULL DEFAULT 'Portal Open',
  access TEXT NOT NULL DEFAULT 'Admit', ts TIMESTAMPTZ NOT NULL, result TEXT NOT NULL, error TEXT);
CREATE INDEX IF NOT EXISTS portal_events_phone_ts_idx ON portal_events (phone, ts DESC);
CREATE INDEX IF NOT EXISTS portal_events_unit_ts_idx ON portal_events (phone, directory_code, ts DESC);
CREATE TABLE IF NOT EXISTS resident_code_rerolls (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone TEXT NOT NULL CONSTRAINT resident_code_rerolls_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  directory_code TEXT NOT NULL,
  username TEXT NOT NULL, old_code TEXT NOT NULL, new_code TEXT NOT NULL, synced_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL);
CREATE INDEX IF NOT EXISTS resident_code_rerolls_unit_idx ON resident_code_rerolls (phone, directory_code, created_at DESC);
CREATE TABLE IF NOT EXISTS resident_requests (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone TEXT NOT NULL CONSTRAINT resident_requests_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  directory_code TEXT NOT NULL,
  username TEXT NOT NULL REFERENCES users ON DELETE CASCADE, kind TEXT NOT NULL, payload JSONB NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending'
    CONSTRAINT resident_requests_status_check CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL,
  reviewed_by TEXT, reviewed_at TIMESTAMPTZ, review_note TEXT);
CREATE INDEX IF NOT EXISTS resident_requests_phone_idx ON resident_requests (phone, status, created_at DESC);
CREATE INDEX IF NOT EXISTS resident_requests_username_idx ON resident_requests (username);
CREATE TABLE IF NOT EXISTS suspicious_reports (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone TEXT NOT NULL CONSTRAINT suspicious_reports_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  directory_code TEXT NOT NULL,
  username TEXT NOT NULL, tx_source TEXT NOT NULL, tx_key TEXT NOT NULL, tx_ts TIMESTAMPTZ NOT NULL,
  tx_summary TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open'
    CONSTRAINT suspicious_reports_status_check CHECK (status IN ('open', 'resolved')),
  created_at TIMESTAMPTZ NOT NULL, reviewed_by TEXT, reviewed_at TIMESTAMPTZ, review_note TEXT,
  UNIQUE (phone, directory_code, tx_source, tx_key));
CREATE INDEX IF NOT EXISTS suspicious_reports_phone_idx ON suspicious_reports (phone, status, created_at DESC);
CREATE TABLE IF NOT EXISTS login_audit (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, username TEXT, identifier TEXT NOT NULL, role TEXT,
  method TEXT NOT NULL,
  outcome TEXT NOT NULL
    CONSTRAINT login_audit_outcome_check CHECK (outcome IN ('success', 'failed', 'rate_limited')),
  reason TEXT, ip TEXT NOT NULL, user_agent TEXT NOT NULL DEFAULT '',
  gate_phone TEXT REFERENCES managed_gates(phone) ON DELETE SET NULL ON UPDATE CASCADE,
  created_at TIMESTAMPTZ NOT NULL);
CREATE INDEX IF NOT EXISTS login_audit_created_idx ON login_audit (created_at DESC);
CREATE INDEX IF NOT EXISTS login_audit_username_idx ON login_audit (username, created_at DESC);
CREATE INDEX IF NOT EXISTS login_audit_gate_created_idx ON login_audit (gate_phone, created_at DESC) WHERE gate_phone IS NOT NULL;
CREATE TABLE IF NOT EXISTS email_tokens (token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('verify', 'reset', 'invite')),
  username TEXT NOT NULL REFERENCES users ON DELETE CASCADE, data TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL);
CREATE INDEX IF NOT EXISTS email_tokens_username_idx ON email_tokens (username, kind);
CREATE TABLE IF NOT EXISTS emails (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, to_addr TEXT NOT NULL, subject TEXT NOT NULL,
  kind TEXT NOT NULL
    CONSTRAINT emails_kind_check CHECK (kind IN ('security', 'access', 'alert', 'invite', 'welcome', 'verify', 'reset', 'share_invite')),
  gate_phone TEXT REFERENCES managed_gates(phone) ON DELETE SET NULL, category TEXT,
  body TEXT, body_html TEXT, status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'failed')), attempts INTEGER NOT NULL,
  next_try TIMESTAMPTZ NOT NULL, locked_until TIMESTAMPTZ, locked_by TEXT,
  error TEXT, created_at TIMESTAMPTZ NOT NULL, sent_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS emails_due_idx ON emails (status, next_try);
CREATE INDEX IF NOT EXISTS emails_queued_lease_idx ON emails (status, next_try, locked_until) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS emails_gate_phone_id_idx ON emails (gate_phone, id DESC) WHERE gate_phone IS NOT NULL;
CREATE TABLE IF NOT EXISTS relay_timers (
  phone TEXT NOT NULL CONSTRAINT relay_timers_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  relay INTEGER NOT NULL, release_at TIMESTAMPTZ,
  set_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  locked_until TIMESTAMPTZ, locked_by TEXT,
  PRIMARY KEY (phone, relay));
CREATE INDEX IF NOT EXISTS relay_timers_due_idx ON relay_timers (release_at);
CREATE INDEX IF NOT EXISTS relay_timers_due_lease_idx ON relay_timers (release_at, locked_until) WHERE release_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS gate_pull_archive (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone TEXT NOT NULL CONSTRAINT gate_pull_archive_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  system_family TEXT NOT NULL
    CONSTRAINT gate_pull_archive_system_family_check CHECK (system_family IN ('series30', 'series4e', 'series1812')),
  pulled_at TIMESTAMPTZ NOT NULL, actor TEXT NOT NULL, hash TEXT NOT NULL,
  residents_count INTEGER NOT NULL, cards_count INTEGER NOT NULL,
  area_code_mode INTEGER,
  CONSTRAINT gate_pull_archive_area_code_mode_check CHECK (
    (system_family = 'series1812' AND area_code_mode IS NULL)
    OR (system_family IN ('series30', 'series4e') AND area_code_mode IN (10, 255))
  ));
CREATE TABLE IF NOT EXISTS gate_pull_archive_files (
  pull_id BIGINT NOT NULL REFERENCES gate_pull_archive(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  data BYTEA NOT NULL,
  PRIMARY KEY (pull_id, name));
CREATE INDEX IF NOT EXISTS gate_pull_archive_phone_idx ON gate_pull_archive (phone, id DESC);
CREATE TABLE IF NOT EXISTS webhooks (id TEXT PRIMARY KEY,
  phone TEXT NOT NULL CONSTRAINT webhooks_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
  name TEXT NOT NULL, url TEXT NOT NULL,
  secret TEXT NOT NULL, events JSONB NOT NULL, enabled BOOLEAN NOT NULL DEFAULT true, created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL);
CREATE INDEX IF NOT EXISTS webhooks_phone_idx ON webhooks (phone);
CREATE TABLE IF NOT EXISTS webhook_deliveries (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES webhooks ON DELETE CASCADE, phone TEXT NOT NULL, event TEXT NOT NULL,
  payload TEXT, status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'failed')), attempts INTEGER NOT NULL,
  next_try TIMESTAMPTZ NOT NULL, locked_until TIMESTAMPTZ, locked_by TEXT,
  last_status INTEGER, last_error TEXT, created_at TIMESTAMPTZ NOT NULL, sent_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS webhook_deliveries_due_idx ON webhook_deliveries (status, next_try);
CREATE INDEX IF NOT EXISTS webhook_deliveries_queued_lease_idx
  ON webhook_deliveries (status, next_try, locked_until) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS webhook_deliveries_webhook_idx ON webhook_deliveries (webhook_id);
CREATE INDEX IF NOT EXISTS webhook_deliveries_phone_id_idx ON webhook_deliveries (phone, id DESC);
CREATE TABLE IF NOT EXISTS fcm_tokens (id TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE, label TEXT NOT NULL DEFAULT 'Android', created_at TIMESTAMPTZ NOT NULL, last_used_at TIMESTAMPTZ,
  session_hash TEXT REFERENCES sessions(token_hash) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS fcm_tokens_username_idx ON fcm_tokens (username);
CREATE INDEX IF NOT EXISTS fcm_tokens_session_hash_idx ON fcm_tokens (session_hash) WHERE session_hash IS NOT NULL;
CREATE TABLE IF NOT EXISTS biometric_keys (id TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  public_key_spki TEXT NOT NULL, label TEXT NOT NULL DEFAULT 'Android', created_at TIMESTAMPTZ NOT NULL, last_used_at TIMESTAMPTZ,
  session_hash TEXT REFERENCES sessions(token_hash) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS biometric_keys_username_idx ON biometric_keys (username);
CREATE UNIQUE INDEX IF NOT EXISTS biometric_keys_public_key_uniq ON biometric_keys (public_key_spki);
CREATE INDEX IF NOT EXISTS biometric_keys_session_hash_idx ON biometric_keys (session_hash) WHERE session_hash IS NOT NULL;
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
CREATE INDEX IF NOT EXISTS gate_logos_slug_idx ON gate_logos(slug) WHERE slug IS NOT NULL;
CREATE TABLE IF NOT EXISTS gate_domains (
  phone TEXT PRIMARY KEY REFERENCES managed_gates(phone) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  verify_token TEXT NOT NULL,
  record_type TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CONSTRAINT gate_domains_status_check CHECK (status IN ('pending', 'verified')),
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
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  key VARCHAR(255) PRIMARY KEY,
  points INTEGER NOT NULL DEFAULT 0,
  expire BIGINT
);
CREATE INDEX IF NOT EXISTS rate_limit_buckets_expire_idx
  ON rate_limit_buckets (expire) WHERE expire IS NOT NULL;
CREATE TABLE IF NOT EXISTS gate_cloud_operations (
  operation_id UUID PRIMARY KEY,
  phone TEXT NOT NULL REFERENCES managed_gates(phone) ON DELETE CASCADE,
  account_lock_key TEXT NOT NULL,
  entry_system_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'preflight',
    'applying',
    'transmit_pending',
    'transmitting',
    'verifying',
    'transmit_unknown',
    'partial_apply',
    'verify_mismatch',
    'verified',
    'conflict',
    'failed',
    'cancelled',
    'abandoned'
  )),
  transfer_mode TEXT CHECK (transfer_mode IN ('delta', 'full')),
  force_overwrite BOOLEAN NOT NULL DEFAULT FALSE,
  account_fence_until TIMESTAMPTZ NOT NULL,
  prepared_at TIMESTAMPTZ NOT NULL,
  actor TEXT NOT NULL,
  job_origin TEXT NOT NULL,
  base_mode INTEGER CHECK (base_mode IS NULL OR base_mode IN (10, 255)),
  working_mode INTEGER CHECK (working_mode IS NULL OR working_mode IN (10, 255)),
  non_binary_intent JSONB NOT NULL DEFAULT '{}'::jsonb,
  step_plan JSONB NOT NULL DEFAULT '[]'::jsonb,
  applied_steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  carried_notes JSONB NOT NULL DEFAULT '{"owners":{},"devices":{}}'::jsonb,
  before_chain_tracker JSONB NOT NULL DEFAULT '{}'::jsonb,
  evidence_complete BOOLEAN NOT NULL DEFAULT FALSE,
  apply_completed BOOLEAN NOT NULL DEFAULT FALSE,
  transmit_completed BOOLEAN NOT NULL DEFAULT FALSE,
  data_comm_session_id TEXT,
  error_code TEXT,
  error_detail JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS gate_cloud_operations_active_account_uniq
  ON gate_cloud_operations (account_lock_key)
  WHERE status IN ('preflight', 'applying', 'transmit_pending', 'transmitting', 'verifying');
CREATE UNIQUE INDEX IF NOT EXISTS gate_cloud_operations_active_phone_uniq
  ON gate_cloud_operations (phone)
  WHERE status IN ('preflight', 'applying', 'transmit_pending', 'transmitting', 'verifying', 'transmit_unknown');
CREATE INDEX IF NOT EXISTS gate_cloud_operations_phone_created_idx
  ON gate_cloud_operations (phone, created_at DESC);
CREATE TABLE IF NOT EXISTS gate_cloud_operation_files (
  operation_id UUID NOT NULL REFERENCES gate_cloud_operations(operation_id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('base', 'working', 'pulled')),
  name TEXT NOT NULL,
  data BYTEA NOT NULL,
  PRIMARY KEY (operation_id, role, name)
);
CREATE TABLE IF NOT EXISTS gate_cloud_snapshots (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone TEXT NOT NULL REFERENCES managed_gates(phone) ON DELETE CASCADE,
  operation_id UUID NOT NULL REFERENCES gate_cloud_operations(operation_id) ON DELETE CASCADE,
  entry_system_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('pre_apply', 'pre_overwrite')),
  projection JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gate_cloud_snapshots_phone_created_idx
  ON gate_cloud_snapshots (phone, created_at DESC);
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
