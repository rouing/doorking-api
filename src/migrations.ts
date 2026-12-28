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
];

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
