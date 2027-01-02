/**
 * @module src/migrations
 *
 * Schema bootstrap and numbered, advisory-locked migrations applied by `openStore()` (src/db.ts).
 * Greenfield databases run `sql/schema.sql` and seed all registered baseline versions. Existing databases execute each
 * pending migration in its own advisory-locked transaction, re-checking `schema_migrations` after acquiring the lock.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GATE_SETTING_CHANGE_LABEL, SERIES30_MODELS, SERIES4E_MODELS } from './board-profiles.ts';
import { all, decrypt, decryptBytes, encrypt, one, run, transaction, type Store } from './db.ts';
import { logger } from './logging.ts';
import type { BoardModel, SystemFamily } from './types.ts';

const MIGRATIONS_DIR = new URL('../sql/migrations/', import.meta.url);
// eslint-disable-next-line security/detect-non-literal-fs-filename -- repo-bundled migration SQL resolved from import.meta.url
const MIGRATION_0001_SQL = fs.readFileSync(
  fileURLToPath(new URL('0001_backfill_pull_archive_files.sql', MIGRATIONS_DIR)),
  'utf8',
);
// eslint-disable-next-line security/detect-non-literal-fs-filename -- repo-bundled migration SQL resolved from import.meta.url
const MIGRATION_0004_SQL = fs.readFileSync(
  fileURLToPath(new URL('0004_step_up_and_console_auth.sql', MIGRATIONS_DIR)),
  'utf8',
);

const ADVISORY_LOCK_SQL =
  "SELECT pg_advisory_xact_lock(hashtext('doorking_migrations:' || current_schema()))";
const CREATE_SCHEMA_MIGRATIONS_SQL = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;

const RESET_SUMMARY = 'Reset the working copy to the gate (unsent changes dropped)';
const RESTORE_SUMMARY_PREFIX = 'Restored working copy from pull #';

const VALID_MODELS_BY_FAMILY: Record<SystemFamily, Map<string, BoardModel>> = {
  series30: new Map(SERIES30_MODELS.map((entry) => [entry.model.toLowerCase(), entry.model])),
  series4e: new Map(SERIES4E_MODELS.map((entry) => [entry.model.toLowerCase(), entry.model])),
  series1812: new Map(),
};

interface Migration {
  version: number;
  name: string;
  apply: (tx: Store) => Promise<void>;
}

async function tableExists(tx: Store, name: string): Promise<boolean> {
  const row = await one<{ reg: string | null }>(
    tx,
    "SELECT to_regclass(format('%I.%I', current_schema(), $1::text)) AS reg",
    [name],
  );
  return Boolean(row?.reg);
}

// Migration 0002: split legacy encrypted `{__dk_mime:1}` JSON envelopes into `emails.body` and `emails.body_html`.
async function migrateEmailsBodyHtml(tx: Store): Promise<void> {
  if (!(await tableExists(tx, 'emails'))) return;
  await tx.db.query('ALTER TABLE emails ADD COLUMN IF NOT EXISTS body_html TEXT');
  const rows = await all<{ id: number; body: string }>(
    tx,
    "SELECT id, body FROM emails WHERE status = 'queued' AND body IS NOT NULL",
  );
  for (const row of rows) {
    const plaintext = decrypt(tx, row.body);
    if (!plaintext.startsWith('{"__dk_mime":1')) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(plaintext) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      parsed.__dk_mime !== 1 ||
      typeof parsed.text !== 'string' ||
      typeof parsed.html !== 'string'
    ) {
      continue;
    }
    await run(tx, 'UPDATE emails SET body = $2, body_html = $3 WHERE id = $1', [
      row.id,
      encrypt(tx, parsed.text),
      encrypt(tx, parsed.html),
    ]);
  }
}

// Legacy DDL catch-up for pre-migration databases so schema.sql indexes and constraints apply cleanly.
async function upgradeLegacyColumnsAndConstraints(tx: Store): Promise<void> {
  if (await tableExists(tx, 'bridge_devices')) {
    await tx.db.query(`
      ALTER TABLE bridge_devices ADD COLUMN IF NOT EXISTS radio_settings JSONB;
      ALTER TABLE bridge_devices ADD COLUMN IF NOT EXISTS radio_settings_at TIMESTAMPTZ;
      ALTER TABLE bridge_devices ADD COLUMN IF NOT EXISTS radio_settings_source TEXT
        CONSTRAINT bridge_devices_radio_source_check CHECK (radio_settings_source IN ('read', 'set'));
      ALTER TABLE bridge_devices ADD COLUMN IF NOT EXISTS board_variant TEXT
        CONSTRAINT bridge_devices_board_variant_check CHECK (board_variant IN ('p4-eth', 'p4-wifi6', 'p4-nano'));
      ALTER TABLE bridge_devices ADD COLUMN IF NOT EXISTS key_source TEXT
        CONSTRAINT bridge_devices_key_source_check CHECK (key_source IN ('ecdsa_efuse', 'nvs_sw'));
      ALTER TABLE bridge_devices ADD COLUMN IF NOT EXISTS gate_phone TEXT;
      DO $$
      DECLARE
        con RECORD;
      BEGIN
        FOR con IN SELECT conname FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.bridge_devices', current_schema())) AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%board_variant%' AND pg_get_constraintdef(oid) NOT LIKE '%''p4-nano''%'
        LOOP
          EXECUTE format('ALTER TABLE bridge_devices DROP CONSTRAINT %I', con.conname);
        END LOOP;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.bridge_devices', current_schema())) AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%board_variant%' AND pg_get_constraintdef(oid) LIKE '%''p4-nano''%') THEN
          ALTER TABLE bridge_devices
            ADD CONSTRAINT bridge_devices_board_variant_check CHECK (board_variant IN ('p4-eth', 'p4-wifi6', 'p4-nano'));
        END IF;
      END $$;
    `);
  }

  await tx.db.query(`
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
    ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS bridge_device TEXT;
    ALTER TABLE managed_gates ALTER COLUMN system_family DROP DEFAULT;
  `);

  if (await tableExists(tx, 'bridge_devices')) {
    await tx.db.query(`
      ALTER TABLE managed_gates DROP CONSTRAINT IF EXISTS managed_gates_bridge_device_fkey;
      ALTER TABLE managed_gates ADD CONSTRAINT managed_gates_bridge_device_fkey
        FOREIGN KEY (bridge_device) REFERENCES bridge_devices(id) ON DELETE SET NULL;
      UPDATE bridge_devices b SET gate_phone = g.phone FROM managed_gates g WHERE g.bridge_device = b.id AND b.gate_phone IS NULL;
    `);
    const orphanedBridges = await all<{ id: string }>(
      tx,
      'DELETE FROM bridge_devices WHERE gate_phone IS NULL RETURNING id',
    );
    if (orphanedBridges.length > 0) {
      logger('server')
        .warn`Migration 0003: removed ${orphanedBridges.length} orphaned bridge_devices row(s) with NULL gate_phone`;
    }
    await tx.db.query(`
      ALTER TABLE bridge_devices DROP CONSTRAINT IF EXISTS bridge_devices_gate_phone_fkey;
      ALTER TABLE bridge_devices ADD CONSTRAINT bridge_devices_gate_phone_fkey
        FOREIGN KEY (gate_phone) REFERENCES managed_gates(phone) ON DELETE CASCADE ON UPDATE CASCADE;
      ALTER TABLE bridge_devices ALTER COLUMN gate_phone SET NOT NULL;
    `);
  }

  if (await tableExists(tx, 'bridge_ota_releases')) {
    await tx.db.query(`
      ALTER TABLE bridge_ota_releases ADD COLUMN IF NOT EXISTS board_variant TEXT NOT NULL DEFAULT 'p4-eth'
        CONSTRAINT bridge_ota_releases_board_variant_check CHECK (board_variant IN ('p4-eth', 'p4-wifi6', 'p4-nano'));
      ALTER TABLE bridge_ota_releases ALTER COLUMN board_variant DROP DEFAULT;
      DO $$
      DECLARE
        con RECORD;
      BEGIN
        FOR con IN SELECT conname FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.bridge_ota_releases', current_schema())) AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%board_variant%' AND pg_get_constraintdef(oid) NOT LIKE '%''p4-nano''%'
        LOOP
          EXECUTE format('ALTER TABLE bridge_ota_releases DROP CONSTRAINT %I', con.conname);
        END LOOP;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.bridge_ota_releases', current_schema())) AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%board_variant%' AND pg_get_constraintdef(oid) LIKE '%''p4-nano''%') THEN
          ALTER TABLE bridge_ota_releases
            ADD CONSTRAINT bridge_ota_releases_board_variant_check CHECK (board_variant IN ('p4-eth', 'p4-wifi6', 'p4-nano'));
        END IF;
      END $$;
    `);
  }

  if (await tableExists(tx, 'tx_pulls')) {
    await tx.db.query('ALTER TABLE tx_pulls ADD COLUMN IF NOT EXISTS last_tx_marker TEXT');
  }
  if (await tableExists(tx, 'gate_residents')) {
    await tx.db.query('ALTER TABLE gate_residents ADD COLUMN IF NOT EXISTS slot_meta JSONB');
  }
  if (await tableExists(tx, 'sessions')) {
    await tx.db.query(
      "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS auth_class TEXT NOT NULL DEFAULT 'full' CHECK (auth_class IN ('full', 'social_resident'))",
    );
  }
  if (await tableExists(tx, 'relay_timers')) {
    await tx.db.query('ALTER TABLE relay_timers ALTER COLUMN release_at DROP NOT NULL');
  }
  if (await tableExists(tx, 'gate_logos')) {
    await tx.db.query(`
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
    `);
  }
  if (await tableExists(tx, 'gate_pull_archive')) {
    await tx.db.query(`
      ALTER TABLE gate_pull_archive ADD COLUMN IF NOT EXISTS system_family TEXT NOT NULL DEFAULT 'series30'
        CONSTRAINT gate_pull_archive_system_family_check CHECK (system_family IN ('series30', 'series4e', 'series1812'));
      ALTER TABLE gate_pull_archive ALTER COLUMN system_family DROP DEFAULT;
      ALTER TABLE gate_pull_archive ADD COLUMN IF NOT EXISTS area_code_mode INTEGER;
    `);
  }
  if (await tableExists(tx, 'gate_files')) {
    await tx.db.query('ALTER TABLE gate_files ADD COLUMN IF NOT EXISTS area_code_mode INTEGER');
  }

  // Upgrade any pre-Series-4E system_family CHECK constraint on managed_gates and gate_pull_archive.
  await tx.db.query(`
    DO $$
    DECLARE
      tbl TEXT;
      con RECORD;
    BEGIN
      FOREACH tbl IN ARRAY ARRAY['managed_gates', 'gate_pull_archive'] LOOP
        IF to_regclass(format('%I.%I', current_schema(), tbl)) IS NULL THEN
          CONTINUE;
        END IF;
        FOR con IN SELECT conname FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.%I', current_schema(), tbl)) AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%system_family%' AND pg_get_constraintdef(oid) NOT LIKE '%area_code_mode%'
            AND pg_get_constraintdef(oid) NOT LIKE '%''series4e''%'
        LOOP
          EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', tbl, con.conname);
        END LOOP;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.%I', current_schema(), tbl)) AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%system_family%' AND pg_get_constraintdef(oid) NOT LIKE '%area_code_mode%'
            AND pg_get_constraintdef(oid) LIKE '%''series4e''%') THEN
          EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (system_family IN (''series30'', ''series4e'', ''series1812''))',
            tbl, tbl || '_system_family_check');
        END IF;
      END LOOP;
    END $$;
  `);
}

// Migration 0003: backfill history.what, antiPassBack, board_model, area_code_mode, legacy DDL, and working secrets.
async function migrateHistoryPrefsBoardModelAndSecrets(tx: Store): Promise<void> {
  await upgradeLegacyColumnsAndConstraints(tx);

  await tx.db.query(`CREATE TABLE IF NOT EXISTS gate_working_secrets (
    phone TEXT NOT NULL CONSTRAINT gate_working_secrets_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
    key TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    saved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (phone, key)
  )`);

  if (await tableExists(tx, 'history')) {
    await run(
      tx,
      `UPDATE history
       SET data = jsonb_set(data, '{what}', CASE
         WHEN regexp_replace(COALESCE(data->>'summary', ''), '^(Reverted: )+', '') = $1 THEN '"reset"'::jsonb
         ELSE '"restore"'::jsonb
       END)
       WHERE COALESCE(data->>'what', '') = ''
         AND (
           regexp_replace(COALESCE(data->>'summary', ''), '^(Reverted: )+', '') = $1
           OR starts_with(regexp_replace(COALESCE(data->>'summary', ''), '^(Reverted: )+', ''), $2)
         )`,
      [RESET_SUMMARY, RESTORE_SUMMARY_PREFIX],
    );
  }

  if (await tableExists(tx, 'prefs')) {
    await run(
      tx,
      `UPDATE prefs
       SET data = jsonb_set(data, '{gateConfig,antiPassBack}', to_jsonb(UPPER(BTRIM(data->'gateConfig'->>'antiPassBack'))))
       WHERE jsonb_typeof(data->'gateConfig'->'antiPassBack') = 'string'
         AND UPPER(BTRIM(data->'gateConfig'->>'antiPassBack')) IN ('Y', 'N')
         AND data->'gateConfig'->>'antiPassBack' <> UPPER(BTRIM(data->'gateConfig'->>'antiPassBack'))`,
    );

    const modelRows = await all<{
      phone: string;
      system_family: SystemFamily;
      model_number: string;
    }>(
      tx,
      `SELECT g.phone, g.system_family, p.data->'gateConfig'->>'modelNumber' AS model_number
       FROM managed_gates g
       JOIN prefs p ON p.phone = g.phone
       WHERE g.board_model IS NULL
         AND jsonb_typeof(p.data->'gateConfig'->'modelNumber') = 'string'
         AND BTRIM(p.data->'gateConfig'->>'modelNumber') <> ''`,
    );
    for (const row of modelRows) {
      const normalized = VALID_MODELS_BY_FAMILY[row.system_family]?.get(
        row.model_number.trim().toLowerCase(),
      );
      if (!normalized) {
        logger('server')
          .warn`Migration 0003: leaving board_model NULL for gate ${row.phone} (${row.system_family}) with unknown modelNumber "${row.model_number}"`;
        continue;
      }
      await run(
        tx,
        'UPDATE managed_gates SET board_model = $2 WHERE phone = $1 AND board_model IS NULL',
        [row.phone, normalized],
      );
    }
  }

  if (await tableExists(tx, 'gate_pull_archive')) {
    await run(
      tx,
      "UPDATE gate_pull_archive SET area_code_mode = NULL WHERE system_family = 'series1812' AND area_code_mode IS NOT NULL",
    );
    const hasWorking = await tableExists(tx, 'gate_working');
    const hasFiles = await tableExists(tx, 'gate_files');
    const hasPrefs = await tableExists(tx, 'prefs');
    const workingExpr = hasWorking
      ? '(SELECT gw.area_code_mode FROM gate_working gw WHERE gw.phone = gpa.phone AND gw.area_code_mode IN (10, 255))'
      : 'NULL';
    const fileExpr = hasFiles
      ? `(SELECT gf.area_code_mode FROM gate_files gf WHERE gf.phone = gpa.phone AND gf.area_code_mode IN (10, 255)
          ORDER BY CASE gf.copy WHEN 'working' THEN 0 WHEN 'base' THEN 1 ELSE 2 END, gf.saved_at DESC LIMIT 1)`
      : 'NULL';
    const prefsExpr = hasPrefs
      ? `(SELECT CASE WHEN p.data->'gateConfig'->>'areaCodes' = '255 Area Codes' THEN 255
                      WHEN p.data->'gateConfig'->>'areaCodes' = '10 Area Codes' THEN 10
                      ELSE NULL END
          FROM prefs p WHERE p.phone = gpa.phone)`
      : 'NULL';
    await run(
      tx,
      `UPDATE gate_pull_archive gpa
       SET area_code_mode = COALESCE(${workingExpr}, ${fileExpr}, ${prefsExpr}, 10)
       WHERE gpa.system_family IN ('series30', 'series4e')
         AND (gpa.area_code_mode IS NULL OR gpa.area_code_mode NOT IN (10, 255))`,
    );
    await tx.db.query(`
      ALTER TABLE gate_pull_archive DROP CONSTRAINT IF EXISTS gate_pull_archive_area_code_mode_check;
      ALTER TABLE gate_pull_archive ADD CONSTRAINT gate_pull_archive_area_code_mode_check CHECK (
        (system_family = 'series1812' AND area_code_mode IS NULL)
        OR (system_family IN ('series30', 'series4e') AND area_code_mode IN (10, 255))
      );
    `);
  }

  if (await tableExists(tx, 'gate_files')) {
    await tx.db.query(`
      ALTER TABLE gate_files DROP CONSTRAINT IF EXISTS gate_files_area_code_mode_check;
      ALTER TABLE gate_files ADD CONSTRAINT gate_files_area_code_mode_check
        CHECK (area_code_mode IS NULL OR area_code_mode IN (10, 255));
    `);

    const secretRows = await all<{ phone: string; copy: string; data: Buffer }>(
      tx,
      `SELECT DISTINCT ON (phone) phone, copy, data FROM gate_files
       WHERE name = 'secrets1812.json'
       ORDER BY phone, CASE copy WHEN 'working' THEN 0 WHEN 'base' THEN 1 ELSE 2 END, saved_at DESC`,
    );
    const migratedSecretPhones: string[] = [];
    for (const row of secretRows) {
      let decoded: unknown;
      try {
        decoded = JSON.parse(decryptBytes(tx, row.data).toString('utf8'));
      } catch (err) {
        logger('server')
          .warn`Migration 0003: skipping corrupt secrets1812.json (${row.copy}) for gate ${row.phone}: ${(err as Error).message}`;
        continue;
      }
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
        logger('server')
          .warn`Migration 0003: skipping non-object secrets1812.json (${row.copy}) for gate ${row.phone}`;
        continue;
      }
      for (const [key, value] of Object.entries(decoded as Record<string, unknown>)) {
        if (typeof value !== 'string') continue;
        await run(
          tx,
          `INSERT INTO gate_working_secrets (phone, key, ciphertext, saved_at)
           VALUES ($1, $2, $3, now())
           ON CONFLICT (phone, key) DO UPDATE SET ciphertext = excluded.ciphertext, saved_at = now()`,
          [row.phone, key, encrypt(tx, value)],
        );
      }
      migratedSecretPhones.push(row.phone);
    }
    if (migratedSecretPhones.length > 0) {
      await run(tx, "DELETE FROM gate_files WHERE name = 'secrets1812.json' AND phone = ANY($1)", [
        migratedSecretPhones,
      ]);
    }
  }
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: '0001_backfill_pull_archive_files',
    apply: async (tx) => {
      await tx.db.query(MIGRATION_0001_SQL);
    },
  },
  {
    version: 2,
    name: '0002_emails_body_html',
    apply: migrateEmailsBodyHtml,
  },
  {
    version: 3,
    name: '0003_history_prefs_board_model_and_secrets',
    apply: migrateHistoryPrefsBoardModelAndSecrets,
  },
  {
    version: 4,
    name: '0004_step_up_and_console_auth',
    apply: async (tx) => {
      await tx.db.query(MIGRATION_0004_SQL);
    },
  },
  {
    version: 5,
    name: '0005_backfill_history_field_keys',
    apply: migrateBackfillHistoryFieldKeys,
  },
  {
    version: 6,
    name: '0006_normalize_sql_naming_and_identity',
    apply: async (tx) => {
      await tx.db.query(MIGRATION_0006_SQL);
    },
  },
  {
    version: 7,
    name: '0007_managed_gates_conn_type_check',
    apply: async (tx) => {
      await tx.db.query(MIGRATION_0007_SQL);
    },
  },
  {
    version: 8,
    name: '0008_oauth_alexa',
    apply: migrateOAuthAlexa,
  },
  {
    version: 9,
    name: '0009_audit_hardening_foundational',
    apply: migrateAuditHardeningFoundational,
  },
  {
    version: 10,
    name: '0010_purge_legacy_mcp_sessions',
    apply: async (tx) => {
      if (!(await tableExists(tx, 'sessions'))) return;
      await run(tx, 'DELETE FROM sessions WHERE mcp_grant IS NOT NULL AND oauth_grant_id IS NULL');
    },
  },
  {
    version: 11,
    name: '0011_dk_cloud_overlay',
    apply: async (tx) => {
      await tx.db.query(MIGRATION_0011_SQL);
    },
  },
  {
    version: 12,
    name: '0012_recheck_base_ok',
    apply: migrateRecheckBaseOk,
  },
  {
    version: 13,
    name: '0013_oauth_device_codes',
    apply: migrateOAuthDeviceCodes,
  },
];

const MIGRATION_0013_DEVICE_CODES_SQL = `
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
`;

const MIGRATION_0013_CONSENTS_SQL = `
ALTER TABLE oauth_consents
  ALTER COLUMN redirect_uri DROP NOT NULL,
  ALTER COLUMN code_challenge DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS device_code_hash TEXT,
  DROP CONSTRAINT IF EXISTS oauth_consents_username_fkey;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass(format('%I.oauth_consents', current_schema()))
      AND conname = 'oauth_consents_flow_check'
  ) THEN
    ALTER TABLE oauth_consents
      ADD CONSTRAINT oauth_consents_flow_check CHECK (
        (device_code_hash IS NOT NULL AND client_type = 'mcp' AND redirect_uri IS NULL AND code_challenge IS NULL)
        OR (device_code_hash IS NULL AND redirect_uri IS NOT NULL AND code_challenge IS NOT NULL)
      );
  END IF;
END $$;
`;

// RFC 8628 device authorization codes and FK-free oauth_consents supporting both auth-code and device flows.
// Guard each table separately because the final schema.sql pass creates missing tables but never alters existing ones.
async function migrateOAuthDeviceCodes(tx: Store): Promise<void> {
  if ((await tableExists(tx, 'users')) && (await tableExists(tx, 'oauth_grants'))) {
    await tx.db.query(MIGRATION_0013_DEVICE_CODES_SQL);
  }
  if (await tableExists(tx, 'oauth_consents')) {
    await tx.db.query(MIGRATION_0013_CONSENTS_SQL);
  }
}

// Re-checks stored bases marked `base_ok = false` after codec round-trip fixes.
async function migrateRecheckBaseOk(tx: Store): Promise<void> {
  if (!(await tableExists(tx, 'gate_working')) || !(await tableExists(tx, 'managed_gates'))) return;
  const rows = await all<{ phone: string; saved_at: Date | string }>(
    tx,
    'SELECT phone, saved_at FROM gate_working WHERE base_ok = false',
  );
  if (!rows.length) return;
  const [{ readBaseFiles }, { saveWorkingState }, { getFamilyAdapter }] = await Promise.all([
    import('./gate-cache.ts'),
    import('./gate-state.ts'),
    import('./families/index.ts'),
  ]);
  for (const { phone, saved_at } of rows) {
    const base = await readBaseFiles(tx, phone);
    if (!base) continue;
    const gate = await one<{ system_family: SystemFamily }>(
      tx,
      'SELECT system_family FROM managed_gates WHERE phone = $1',
      [phone],
    );
    if (!gate) continue;
    const adapter = getFamilyAdapter(gate.system_family);
    // Still-failing gates are refreshed too: only setBase writes base_ok = false and saves are refused while locked,
    // so working rows are just the old decoded base (e.g. apbMode 0x00 stored as "Off" before raw-token decoding).
    const working = adapter.directory.decodeWorking(base.files, base.mode);
    await saveWorkingState(tx, phone, working, {
      baseOk: adapter.directory.checkRoundTrip(base.files, base.mode).ok,
      savedAt: saved_at instanceof Date ? saved_at : new Date(saved_at),
      settingMeta: (key) => adapter.settings.settingMetadataByKey(key),
    });
  }
}

const MIGRATION_0011_SQL = `
DO $$
DECLARE
  v_schema TEXT := current_schema();
  v_reg REGCLASS := to_regclass(format('%I.managed_gates', v_schema));
BEGIN
  IF v_reg IS NOT NULL THEN
    ALTER TABLE managed_gates
      ADD COLUMN IF NOT EXISTS dk_cloud_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS dk_cloud_entry_system_id TEXT;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = v_reg AND conname = 'managed_gates_dk_cloud_entry_system_id_check'
    ) THEN
      ALTER TABLE managed_gates
        ADD CONSTRAINT managed_gates_dk_cloud_entry_system_id_check
        CHECK (dk_cloud_entry_system_id IS NULL OR dk_cloud_entry_system_id ~ '^[0-9]{1,12}$');
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = v_reg AND conname = 'managed_gates_dk_cloud_overlay_check'
    ) THEN
      ALTER TABLE managed_gates
        ADD CONSTRAINT managed_gates_dk_cloud_overlay_check
        CHECK (
          dk_cloud_enabled = (dk_cloud_entry_system_id IS NOT NULL)
          AND (
            NOT dk_cloud_enabled OR (
              system_family = 'series30'
              AND conn_type IN ('dks_cellular', 'dks_data_ip', 'dks_voip', 'im_server_modem')
            )
          )
        );
    END IF;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS managed_gates_dk_cloud_entry_system_id_uniq
  ON managed_gates (dk_cloud_entry_system_id)
  WHERE dk_cloud_entry_system_id IS NOT NULL;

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
`;

// Backfills `fieldKey` (and `secret` on gate-setting diffs) on historical `history.data->'details'` entries.
async function migrateBackfillHistoryFieldKeys(tx: Store): Promise<void> {
  if (!(await tableExists(tx, 'history'))) return;
  const rows = await all<{ id: string; data: Record<string, unknown> }>(
    tx,
    "SELECT id, data FROM history WHERE jsonb_typeof(data->'details') = 'array'",
  );
  if (rows.length === 0) return;

  const [
    { RESIDENT_FIELD_LABELS },
    { RESIDENT_1812_FIELD_LABELS },
    { GATE_SETTING_FIELDS },
    { settingFields1812 },
  ] = await Promise.all([
    import('./gate-state.ts'),
    import('./families/series1812.ts'),
    import('./gate-settings.ts'),
    import('./settings-1812.ts'),
  ]);

  const residentKeyByLabel = new Map<string, string>();
  for (const [key, label] of [
    ...Object.entries(RESIDENT_FIELD_LABELS),
    ...Object.entries(RESIDENT_1812_FIELD_LABELS),
  ]) {
    residentKeyByLabel.set(label, key);
  }
  const settingMetaByName = new Map<string, { key: string; secret: boolean }>();
  for (const field of [...GATE_SETTING_FIELDS, ...settingFields1812()]) {
    if (!settingMetaByName.has(field.name)) {
      settingMetaByName.set(field.name, { key: field.key, secret: Boolean(field.secret) });
    }
  }

  for (const row of rows) {
    const details = row.data.details;
    if (!Array.isArray(details)) continue;
    let changed = false;
    for (const entry of details) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const change = entry as Record<string, unknown>;
      const fields = change.fields;
      if (!Array.isArray(fields)) continue;
      const isSetting =
        typeof change.label === 'string' && change.label.startsWith(GATE_SETTING_CHANGE_LABEL);
      for (const rawField of fields) {
        if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) continue;
        const field = rawField as Record<string, unknown>;
        if (typeof field.fieldKey === 'string' && field.fieldKey.length > 0) continue;
        if (typeof field.field !== 'string') continue;
        const meta = isSetting ? settingMetaByName.get(field.field) : undefined;
        if (isSetting && !meta) continue;
        const residentKey = isSetting ? undefined : residentKeyByLabel.get(field.field);
        const resolvedMeta = meta ?? (residentKey ? undefined : settingMetaByName.get(field.field));
        if (resolvedMeta) {
          field.fieldKey = resolvedMeta.key;
          field.secret = resolvedMeta.secret;
          changed = true;
        } else if (residentKey) {
          field.fieldKey = residentKey;
          changed = true;
        }
      }
    }
    if (changed) {
      await run(tx, 'UPDATE history SET data = $2::jsonb WHERE id = $1', [
        row.id,
        JSON.stringify(row.data),
      ]);
    }
  }
}

const MIGRATION_0006_SQL = `
DO $$
DECLARE
  v_schema TEXT := current_schema();
  v_tbl TEXT;
  v_rel regclass;
  v_attidentity "char";
  v_old_seq TEXT;
  v_new_seq TEXT;
  v_last_value BIGINT;
  v_is_called BOOLEAN;
  v_pair RECORD;
  v_old_exists BOOLEAN;
  v_new_exists BOOLEAN;
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY[
    'bridge_audit_log',
    'portal_events',
    'resident_code_rerolls',
    'resident_requests',
    'suspicious_reports',
    'login_audit'
  ] LOOP
    v_rel := to_regclass(format('%I.%I', v_schema, v_tbl));
    IF v_rel IS NULL THEN
      CONTINUE;
    END IF;
    SELECT a.attidentity INTO v_attidentity
      FROM pg_attribute a
     WHERE a.attrelid = v_rel AND a.attname = 'id' AND NOT a.attisdropped;
    -- Skip already-IDENTITY columns ('a' / 'd') or tables lacking an id column.
    IF v_attidentity IS DISTINCT FROM '' THEN
      CONTINUE;
    END IF;

    EXECUTE format('LOCK TABLE %I.%I IN ACCESS EXCLUSIVE MODE', v_schema, v_tbl);

    v_old_seq := pg_get_serial_sequence(format('%I.%I', v_schema, v_tbl), 'id');
    IF v_old_seq IS NOT NULL THEN
      EXECUTE format('SELECT last_value, is_called FROM %s', v_old_seq)
        INTO v_last_value, v_is_called;
    END IF;

    EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN id DROP DEFAULT', v_schema, v_tbl);
    IF v_old_seq IS NOT NULL THEN
      EXECUTE format('DROP SEQUENCE IF EXISTS %s', v_old_seq);
    END IF;
    EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY', v_schema, v_tbl);

    IF v_old_seq IS NOT NULL THEN
      v_new_seq := pg_get_serial_sequence(format('%I.%I', v_schema, v_tbl), 'id');
      PERFORM setval(v_new_seq::regclass, v_last_value, v_is_called);
    END IF;
  END LOOP;

  FOR v_pair IN
    SELECT old_name, new_name FROM (VALUES
      ('bridge_devices_owner', 'bridge_devices_owner_idx'),
      ('bridge_console_auth_pending_device_idx', 'bridge_console_auth_pending_device_uniq'),
      ('history_phone', 'history_phone_idx'),
      ('schedules_phone', 'schedules_phone_idx'),
      ('snapshots_phone_active', 'snapshots_phone_active_idx'),
      ('tx_history_phone_year', 'tx_history_phone_year_idx'),
      ('gate_residents_phone_code', 'gate_residents_phone_code_idx'),
      ('gate_cards_phone_code', 'gate_cards_phone_code_idx'),
      ('sessions_username', 'sessions_username_idx'),
      ('sessions_gate', 'sessions_gate_idx'),
      ('gate_access_username', 'gate_access_username_idx'),
      ('api_keys_phone', 'api_keys_phone_idx'),
      ('passkeys_username', 'passkeys_username_idx'),
      ('user_identities_username', 'user_identities_username_idx'),
      ('user_social_identities_username', 'user_social_identities_username_idx'),
      ('push_subscriptions_username', 'push_subscriptions_username_idx'),
      ('resident_portal_username', 'resident_portal_username_idx'),
      ('portal_events_phone_ts', 'portal_events_phone_ts_idx'),
      ('portal_events_unit_ts', 'portal_events_unit_ts_idx'),
      ('resident_code_rerolls_unit', 'resident_code_rerolls_unit_idx'),
      ('resident_requests_phone', 'resident_requests_phone_idx'),
      ('resident_requests_username', 'resident_requests_username_idx'),
      ('suspicious_reports_phone', 'suspicious_reports_phone_idx'),
      ('login_audit_created', 'login_audit_created_idx'),
      ('login_audit_username', 'login_audit_username_idx'),
      ('email_tokens_username', 'email_tokens_username_idx'),
      ('emails_due', 'emails_due_idx'),
      ('emails_gate_phone_id', 'emails_gate_phone_id_idx'),
      ('relay_timers_due', 'relay_timers_due_idx'),
      ('gate_pull_archive_phone', 'gate_pull_archive_phone_idx'),
      ('webhooks_phone', 'webhooks_phone_idx'),
      ('webhook_deliveries_due', 'webhook_deliveries_due_idx'),
      ('webhook_deliveries_webhook', 'webhook_deliveries_webhook_idx'),
      ('webhook_deliveries_phone_id', 'webhook_deliveries_phone_id_idx'),
      ('fcm_tokens_username', 'fcm_tokens_username_idx'),
      ('fcm_tokens_session_hash', 'fcm_tokens_session_hash_idx'),
      ('biometric_keys_username', 'biometric_keys_username_idx'),
      ('biometric_keys_session_hash', 'biometric_keys_session_hash_idx')
    ) AS t(old_name, new_name)
  LOOP
    SELECT EXISTS (
      SELECT 1 FROM pg_indexes WHERE schemaname = v_schema AND indexname = v_pair.old_name
    ) INTO v_old_exists;
    SELECT EXISTS (
      SELECT 1 FROM pg_indexes WHERE schemaname = v_schema AND indexname = v_pair.new_name
    ) INTO v_new_exists;
    IF v_old_exists AND NOT v_new_exists THEN
      EXECUTE format('ALTER INDEX %I.%I RENAME TO %I', v_schema, v_pair.old_name, v_pair.new_name);
    ELSIF v_old_exists AND v_new_exists THEN
      EXECUTE format('DROP INDEX %I.%I', v_schema, v_pair.old_name);
    END IF;
  END LOOP;
END $$;
`;

// Adds managed_gates_conn_type_check matching protocol CONN_TYPES on existing schemas (idempotent).
const MIGRATION_0007_SQL = `
DO $$
DECLARE
  v_schema TEXT := current_schema();
  v_reg REGCLASS := to_regclass(format('%I.managed_gates', v_schema));
BEGIN
  IF v_reg IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = v_reg AND conname = 'managed_gates_conn_type_check'
  ) THEN
    EXECUTE format(
      'ALTER TABLE %I.managed_gates ADD CONSTRAINT managed_gates_conn_type_check CHECK (conn_type IN (%L, %L, %L, %L, %L, %L, %L, %L))',
      v_schema,
      'dks_cellular', 'dks_data_ip', 'dks_voip', 'im_server_modem',
      'network_tcp', 'rs232', 'serial_bridge', 'local_serial'
    );
  END IF;
END $$;
`;

// First-class OAuth 2.0 grants, consents, codes, Alexa Event Gateway tokens, and explicit session expiry.
const MIGRATION_0008_SQL = `
CREATE TABLE IF NOT EXISTS oauth_grants (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  client_type TEXT NOT NULL DEFAULT 'alexa',
  auth_class TEXT NOT NULL DEFAULT 'full',
  grant_data JSONB NOT NULL,
  refresh_token_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT oauth_grants_id_check CHECK (id ~ '^[0-9a-f]{16}$'),
  CONSTRAINT oauth_grants_client_type_check CHECK (client_type IN ('alexa')),
  CONSTRAINT oauth_grants_auth_class_check CHECK (auth_class IN ('full', 'social_resident'))
);
CREATE UNIQUE INDEX IF NOT EXISTS oauth_grants_refresh_token_hash_uniq ON oauth_grants (refresh_token_hash);
CREATE INDEX IF NOT EXISTS oauth_grants_username_idx ON oauth_grants (username);
CREATE INDEX IF NOT EXISTS oauth_grants_expires_idx ON oauth_grants (expires_at);

CREATE TABLE IF NOT EXISTS oauth_consents (
  id TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  state TEXT NOT NULL,
  scope TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  username TEXT REFERENCES users(username) ON DELETE CASCADE,
  session_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT oauth_consents_id_check CHECK (id ~ '^[0-9a-f]{32}$')
);
CREATE INDEX IF NOT EXISTS oauth_consents_expires_idx ON oauth_consents (expires_at);
CREATE INDEX IF NOT EXISTS oauth_consents_username_idx ON oauth_consents (username) WHERE username IS NOT NULL;

CREATE TABLE IF NOT EXISTS oauth_auth_codes (
  code_hash TEXT PRIMARY KEY,
  username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  auth_class TEXT NOT NULL DEFAULT 'full',
  grant_data JSONB NOT NULL,
  grant_id TEXT REFERENCES oauth_grants(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CONSTRAINT oauth_auth_codes_auth_class_check CHECK (auth_class IN ('full', 'social_resident'))
);
CREATE INDEX IF NOT EXISTS oauth_auth_codes_expires_idx ON oauth_auth_codes (expires_at);
CREATE INDEX IF NOT EXISTS oauth_auth_codes_username_idx ON oauth_auth_codes (username);

CREATE TABLE IF NOT EXISTS alexa_event_grants (
  grant_id TEXT PRIMARY KEY REFERENCES oauth_grants(id) ON DELETE CASCADE,
  region TEXT NOT NULL,
  lwa_access_token_enc TEXT NOT NULL,
  lwa_refresh_token_enc TEXT NOT NULL,
  lwa_expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT alexa_event_grants_region_check CHECK (region IN ('na', 'eu', 'fe'))
);

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS oauth_grant_id TEXT REFERENCES oauth_grants(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS sessions_oauth_grant_id_idx
  ON sessions (oauth_grant_id) WHERE oauth_grant_id IS NOT NULL;
`;

async function migrateOAuthAlexa(tx: Store): Promise<void> {
  if (!(await tableExists(tx, 'users')) || !(await tableExists(tx, 'sessions'))) return;
  await tx.db.query(MIGRATION_0008_SQL);
}

const MIGRATION_0009_RATE_LIMIT_AND_OAUTH_CLIENTS_SQL = `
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

CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  key VARCHAR(255) PRIMARY KEY,
  points INTEGER NOT NULL DEFAULT 0,
  expire BIGINT
);
CREATE INDEX IF NOT EXISTS rate_limit_buckets_expire_idx
  ON rate_limit_buckets (expire) WHERE expire IS NOT NULL;
`;

const MIGRATION_0009_GATE_SHARE_INVITES_SQL = `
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
`;

const MIGRATION_0009_GATE_JOBS_SQL = `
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
`;

const MIGRATION_0009_SCHEDULE_RUNS_SQL = `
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
`;

const MIGRATION_0009_ALEXA_OUTBOX_SQL = `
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
`;

// Migration 0009: multi-tenant isolation (R-1=B), Postgres coordination/leases/rate-limits (R-2=B),
// native MCP OAuth 2.1 AS & session freshness (R-3=B), and closed-enum CHECKs + FK indexes (M-10).
// Every table mutation has its own `tableExists` guard so partial legacy schemas upgrade cleanly.
async function migrateAuditHardeningFoundational(tx: Store): Promise<void> {
  await tx.db.query(MIGRATION_0009_RATE_LIMIT_AND_OAUTH_CLIENTS_SQL);

  const hasManagedGates = await tableExists(tx, 'managed_gates');
  const hasUsers = await tableExists(tx, 'users');
  const hasApiKeys = await tableExists(tx, 'api_keys');

  if (hasUsers) {
    await tx.db.query(
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS is_server_admin BOOLEAN NOT NULL DEFAULT false',
    );
    // Fail-closed single-founder promotion: only promote an unambiguous sole `created_by = 'setup'` user
    // when no user has literal username `'setup'` and no server admin exists yet.
    await tx.db.query(`
      UPDATE users
      SET is_server_admin = true
      WHERE created_by = 'setup'
        AND NOT EXISTS (SELECT 1 FROM users WHERE is_server_admin = true)
        AND NOT EXISTS (SELECT 1 FROM users WHERE username = 'setup')
        AND (SELECT count(*) FROM users WHERE created_by = 'setup') = 1
    `);
  }

  if (hasManagedGates && hasUsers && hasApiKeys) {
    await tx.db.query(MIGRATION_0009_GATE_SHARE_INVITES_SQL);
  }

  if (await tableExists(tx, 'bridge_console_auth')) {
    await tx.db.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.bridge_console_auth', current_schema()))
            AND conname = 'bridge_console_auth_status_check'
        ) THEN
          ALTER TABLE bridge_console_auth
            ADD CONSTRAINT bridge_console_auth_status_check
            CHECK (status IN ('pending', 'approved', 'denied', 'expired'));
        END IF;
      END $$;
    `);
  }

  if (await tableExists(tx, 'bridge_ota_releases')) {
    if (hasManagedGates) {
      await tx.db.query(
        'ALTER TABLE bridge_ota_releases ADD COLUMN IF NOT EXISTS gate_phone TEXT REFERENCES managed_gates(phone) ON DELETE CASCADE ON UPDATE CASCADE',
      );
    } else {
      await tx.db.query('ALTER TABLE bridge_ota_releases ADD COLUMN IF NOT EXISTS gate_phone TEXT');
    }
    await tx.db.query(
      "ALTER TABLE bridge_ota_releases ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'custom'",
    );
    await tx.db.query(
      'ALTER TABLE bridge_ota_releases ADD COLUMN IF NOT EXISTS quarantined_at TIMESTAMPTZ',
    );
    await tx.db.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.bridge_ota_releases', current_schema()))
            AND conname = 'bridge_ota_releases_source_check'
        ) THEN
          ALTER TABLE bridge_ota_releases
            ADD CONSTRAINT bridge_ota_releases_source_check
            CHECK (source IN ('github', 'custom'));
        END IF;
      END $$;
    `);
    // One-time quarantine of all pre-0009 releases so legacy custom uploads are never silently global-trusted.
    await tx.db.query(
      'UPDATE bridge_ota_releases SET quarantined_at = now() WHERE quarantined_at IS NULL',
    );
    await tx.db.query(
      'CREATE INDEX IF NOT EXISTS bridge_ota_releases_gate_variant_created_idx ON bridge_ota_releases (gate_phone, board_variant, created_at DESC) WHERE quarantined_at IS NULL',
    );
    await tx.db.query(
      "CREATE UNIQUE INDEX IF NOT EXISTS bridge_ota_releases_global_github_sha_uniq ON bridge_ota_releases (board_variant, sha256) WHERE gate_phone IS NULL AND source = 'github' AND quarantined_at IS NULL",
    );
  }

  if (hasManagedGates) {
    await tx.db.query(MIGRATION_0009_GATE_JOBS_SQL);
  }

  if (hasManagedGates && (await tableExists(tx, 'schedules'))) {
    await tx.db.query(MIGRATION_0009_SCHEDULE_RUNS_SQL);
  }

  if (await tableExists(tx, 'snapshots')) {
    await tx.db.query(`
      ALTER TABLE snapshots
        ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS locked_by TEXT;
      CREATE INDEX IF NOT EXISTS snapshots_lease_idx
        ON snapshots (phone, locked_until) WHERE status <> 'removed';
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.snapshots', current_schema()))
            AND conname = 'snapshots_status_check'
        ) THEN
          ALTER TABLE snapshots
            ADD CONSTRAINT snapshots_status_check
            CHECK (status IN ('done', 'partial', 'failed', 'removed'));
        END IF;
      END $$;
    `);
  }

  if (await tableExists(tx, 'oauth_grants')) {
    await tx.db.query(`
      ALTER TABLE oauth_grants
        ADD COLUMN IF NOT EXISTS resource TEXT,
        ADD COLUMN IF NOT EXISTS origin TEXT,
        ADD COLUMN IF NOT EXISTS strong_at TIMESTAMPTZ;
      ALTER TABLE oauth_grants DROP CONSTRAINT IF EXISTS oauth_grants_client_type_check;
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.oauth_grants', current_schema()))
            AND conname = 'oauth_grants_client_type_check'
        ) THEN
          ALTER TABLE oauth_grants
            ADD CONSTRAINT oauth_grants_client_type_check
            CHECK (client_type IN ('alexa', 'mcp'));
        END IF;
      END $$;
    `);
    if (hasManagedGates) {
      await tx.db.query(MIGRATION_0009_ALEXA_OUTBOX_SQL);
    }
  }

  if (await tableExists(tx, 'oauth_consents')) {
    await tx.db.query(`
      ALTER TABLE oauth_consents
        ADD COLUMN IF NOT EXISTS client_type TEXT NOT NULL DEFAULT 'alexa',
        ADD COLUMN IF NOT EXISTS resource TEXT,
        ADD COLUMN IF NOT EXISTS origin TEXT;
      ALTER TABLE oauth_consents ALTER COLUMN state DROP NOT NULL;
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.oauth_consents', current_schema()))
            AND conname = 'oauth_consents_client_type_check'
        ) THEN
          ALTER TABLE oauth_consents
            ADD CONSTRAINT oauth_consents_client_type_check
            CHECK (client_type IN ('alexa', 'mcp'));
        END IF;
      END $$;
    `);
  }

  if (await tableExists(tx, 'oauth_auth_codes')) {
    await tx.db.query(`
      ALTER TABLE oauth_auth_codes
        ADD COLUMN IF NOT EXISTS client_type TEXT NOT NULL DEFAULT 'alexa',
        ADD COLUMN IF NOT EXISTS resource TEXT,
        ADD COLUMN IF NOT EXISTS origin TEXT,
        ADD COLUMN IF NOT EXISTS strong_at TIMESTAMPTZ;
      CREATE INDEX IF NOT EXISTS oauth_auth_codes_grant_id_idx
        ON oauth_auth_codes (grant_id) WHERE grant_id IS NOT NULL;
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.oauth_auth_codes', current_schema()))
            AND conname = 'oauth_auth_codes_client_type_check'
        ) THEN
          ALTER TABLE oauth_auth_codes
            ADD CONSTRAINT oauth_auth_codes_client_type_check
            CHECK (client_type IN ('alexa', 'mcp'));
        END IF;
      END $$;
    `);
  }

  if (await tableExists(tx, 'sessions')) {
    await tx.db.query('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS signed_in_at TIMESTAMPTZ');
    await tx.db.query('UPDATE sessions SET signed_in_at = created_at WHERE signed_in_at IS NULL');
  }

  if (await tableExists(tx, 'gate_access')) {
    await tx.db.query(
      'CREATE INDEX IF NOT EXISTS gate_access_sso_provider_id_idx ON gate_access (sso_provider_id) WHERE sso_provider_id IS NOT NULL',
    );
  }

  if (await tableExists(tx, 'resident_requests')) {
    await tx.db.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.resident_requests', current_schema()))
            AND conname = 'resident_requests_status_check'
        ) THEN
          ALTER TABLE resident_requests
            ADD CONSTRAINT resident_requests_status_check
            CHECK (status IN ('pending', 'approved', 'rejected'));
        END IF;
      END $$;
    `);
  }

  if (await tableExists(tx, 'suspicious_reports')) {
    await tx.db.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.suspicious_reports', current_schema()))
            AND conname = 'suspicious_reports_status_check'
        ) THEN
          ALTER TABLE suspicious_reports
            ADD CONSTRAINT suspicious_reports_status_check
            CHECK (status IN ('open', 'resolved'));
        END IF;
      END $$;
    `);
  }

  if (await tableExists(tx, 'login_audit')) {
    if (hasManagedGates) {
      await tx.db.query(
        'ALTER TABLE login_audit ADD COLUMN IF NOT EXISTS gate_phone TEXT REFERENCES managed_gates(phone) ON DELETE SET NULL ON UPDATE CASCADE',
      );
    } else {
      await tx.db.query('ALTER TABLE login_audit ADD COLUMN IF NOT EXISTS gate_phone TEXT');
    }
    await tx.db.query(
      'CREATE INDEX IF NOT EXISTS login_audit_gate_created_idx ON login_audit (gate_phone, created_at DESC) WHERE gate_phone IS NOT NULL',
    );
    await tx.db.query("UPDATE login_audit SET outcome = 'success' WHERE outcome = 'ok'");
    await tx.db.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.login_audit', current_schema()))
            AND conname = 'login_audit_outcome_check'
        ) THEN
          ALTER TABLE login_audit
            ADD CONSTRAINT login_audit_outcome_check
            CHECK (outcome IN ('success', 'failed', 'rate_limited'));
        END IF;
      END $$;
    `);
  }

  if (await tableExists(tx, 'emails')) {
    await tx.db.query(`
      ALTER TABLE emails
        ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS locked_by TEXT;
      CREATE INDEX IF NOT EXISTS emails_queued_lease_idx
        ON emails (status, next_try, locked_until) WHERE status = 'queued';
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.emails', current_schema()))
            AND conname = 'emails_kind_check'
        ) THEN
          UPDATE emails
            SET kind = 'access'
            WHERE kind NOT IN ('security', 'access', 'alert', 'invite', 'welcome', 'verify', 'reset', 'share_invite');
          ALTER TABLE emails
            ADD CONSTRAINT emails_kind_check
            CHECK (kind IN ('security', 'access', 'alert', 'invite', 'welcome', 'verify', 'reset', 'share_invite'));
        END IF;
      END $$;
    `);
  }

  if (await tableExists(tx, 'relay_timers')) {
    await tx.db.query(`
      ALTER TABLE relay_timers
        ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS locked_by TEXT;
      CREATE INDEX IF NOT EXISTS relay_timers_due_lease_idx
        ON relay_timers (release_at, locked_until) WHERE release_at IS NOT NULL;
    `);
  }

  if (await tableExists(tx, 'webhook_deliveries')) {
    await tx.db.query(`
      ALTER TABLE webhook_deliveries
        ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS locked_by TEXT;
      CREATE INDEX IF NOT EXISTS webhook_deliveries_queued_lease_idx
        ON webhook_deliveries (status, next_try, locked_until) WHERE status = 'queued';
    `);
  }

  if (await tableExists(tx, 'gate_domains')) {
    await tx.db.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.gate_domains', current_schema()))
            AND conname = 'gate_domains_status_check'
        ) THEN
          ALTER TABLE gate_domains
            ADD CONSTRAINT gate_domains_status_check
            CHECK (status IN ('pending', 'verified'));
        END IF;
      END $$;
    `);
  }
}

// Applies declarative schema.sql and pending numbered migrations, serialized per PostgreSQL schema.
export async function runMigrations(store: Store, schemaSql: string): Promise<void> {
  const isGreenfield = await transaction(store, async (tx) => {
    await run(tx, ADVISORY_LOCK_SQL);
    const existing = await one<{ reg: string | null }>(
      tx,
      "SELECT to_regclass(format('%I.managed_gates', current_schema())) AS reg",
    );
    if (existing?.reg === null) {
      await tx.db.query(schemaSql);
      for (const migration of MIGRATIONS) {
        await run(
          tx,
          'INSERT INTO schema_migrations (version, name) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING',
          [migration.version, migration.name],
        );
      }
      return true;
    }
    await tx.db.query(CREATE_SCHEMA_MIGRATIONS_SQL);
    return false;
  });
  if (isGreenfield) return;

  for (const migration of MIGRATIONS) {
    await transaction(store, async (tx) => {
      await run(tx, ADVISORY_LOCK_SQL);
      const alreadyApplied = await one(tx, 'SELECT 1 FROM schema_migrations WHERE version = $1', [
        migration.version,
      ]);
      if (alreadyApplied) return;
      await migration.apply(tx);
      await run(
        tx,
        'INSERT INTO schema_migrations (version, name) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING',
        [migration.version, migration.name],
      );
    });
  }

  // Ensure any new tables or indexes declared in schema.sql exist after legacy upgrades complete.
  await transaction(store, async (tx) => {
    await run(tx, ADVISORY_LOCK_SQL);
    await tx.db.query(schemaSql);
    await tx.db.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.managed_gates', current_schema())) AND conname = 'managed_gates_bridge_device_fkey'
        ) THEN
          ALTER TABLE managed_gates ADD CONSTRAINT managed_gates_bridge_device_fkey
            FOREIGN KEY (bridge_device) REFERENCES bridge_devices(id) ON DELETE SET NULL;
        END IF;
      END $$;
    `);
  });
}
