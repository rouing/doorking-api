import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import * as dk from '../index.ts';
import {
  TEST_DB,
  dropStore,
  seedGate,
  syntheticGate,
  withDir,
} from './helpers/gate-cache-harness.ts';
import { must } from './helpers/assert.ts';
import { seedMcpOAuthSession } from './helpers/mcp-oauth.ts';
import { hashOAuthToken } from '../src/oauth-mcp.ts';

function makeKeyFile(dir: string): { keyFile: string; key: Buffer } {
  const key = crypto.randomBytes(32);
  const keyFile = path.join(dir, 'doorking.key');
  fs.writeFileSync(keyFile, key.toString('hex'), { mode: 0o600 });
  return { keyFile, key };
}

test(
  'greenfield openStore seeds schema_migrations 1..12 cleanly and second boot is a no-op',
  withDir(async (dir: string) => {
    const { keyFile } = makeKeyFile(dir);
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    let store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    try {
      const seeded = await dk.all<{ version: number; name: string; applied_at: string }>(
        store,
        'SELECT version, name, applied_at::text AS applied_at FROM schema_migrations ORDER BY version',
      );
      assert.deepEqual(
        seeded.map((row) => [row.version, row.name]),
        [
          [1, '0001_backfill_pull_archive_files'],
          [2, '0002_emails_body_html'],
          [3, '0003_history_prefs_board_model_and_secrets'],
          [4, '0004_step_up_and_console_auth'],
          [5, '0005_backfill_history_field_keys'],
          [6, '0006_normalize_sql_naming_and_identity'],
          [7, '0007_managed_gates_conn_type_check'],
          [8, '0008_oauth_alexa'],
          [9, '0009_audit_hardening_foundational'],
          [10, '0010_purge_legacy_mcp_sessions'],
          [11, '0011_dk_cloud_overlay'],
          [12, '0012_recheck_base_ok'],
          [13, '0013_oauth_device_codes'],
        ],
      );

      const greenfieldConsentFks = await dk.all<{ conname: string }>(
        store,
        `SELECT c.conname
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = $1 AND t.relname = 'oauth_consents' AND c.contype = 'f'`,
        [schema],
      );
      assert.deepEqual(
        greenfieldConsentFks,
        [],
        'greenfield oauth_consents must have no foreign keys',
      );

      const defaults = await dk.all<{ table_name: string; column_default: string | null }>(
        store,
        `SELECT table_name, column_default FROM information_schema.columns
       WHERE table_schema = $1 AND column_name = 'system_family'
         AND table_name IN ('managed_gates', 'gate_pull_archive')
       ORDER BY table_name`,
        [schema],
      );
      assert.deepEqual(defaults, [
        { table_name: 'gate_pull_archive', column_default: null },
        { table_name: 'managed_gates', column_default: null },
      ]);

      const inlineCols = await dk.all(
        store,
        `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'gate_pull_archive'
         AND column_name IN ('names_bin', 'phone_bin', 'cards_bin')`,
        [schema],
      );
      assert.deepEqual(inlineCols, []);

      const bridgeFk = await dk.one<{ confdeltype: string }>(
        store,
        `SELECT c.confdeltype FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
       WHERE n.nspname = $1 AND c.conname = 'managed_gates_bridge_device_fkey'`,
        [schema],
      );
      assert.equal(bridgeFk?.confdeltype, 'n');

      await dk.closeStore(store);
      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
      const afterSecond = await dk.all<{ version: number; applied_at: string }>(
        store,
        'SELECT version, applied_at::text AS applied_at FROM schema_migrations ORDER BY version',
      );
      assert.deepEqual(
        afterSecond.map((row) => [row.version, row.applied_at]),
        seeded.map((row) => [row.version, row.applied_at]),
      );
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'migration 0005 backfills fieldKey on resident diffs and fieldKey+secret on setting diffs',
  withDir(async (dir: string) => {
    const { keyFile } = makeKeyFile(dir);
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    let store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    try {
      await dk.createUser(store, {
        username: 'admin',
        password: 'TestPassword!234',
        email: 'admin@example.org',
        createdBy: 'setup',
        mustChangePassword: false,
      });
      await dk.registerGate(
        store,
        {
          phoneNumber: '5550199',
          masterCode: '1234',
          dksUser: 'u',
          dksPassword: 'p',
          systemFamily: 'series30',
          connType: 'dks_cellular',
        },
        'admin',
      );
      const legacyData = {
        time: new Date().toISOString(),
        user: 'admin',
        action: 'send',
        summary: 'Legacy send',
        details: [
          {
            key: '101',
            label: 'Resident 101 (Doe, J)',
            change: 'changed',
            fields: [
              { field: 'Entry code', from: '1234', to: '5678' },
              { field: 'Phone', from: '5551112222', to: '5553334444' },
              { field: 'Device type', from: 'card', to: 'access_code' },
              { field: 'Device number', from: '11111', to: '22222' },
            ],
          },
          {
            key: 'masterCode',
            label: `${dk.GATE_SETTING_CHANGE_LABEL}System`,
            change: 'changed',
            fields: [{ field: 'Master code', from: '••••', to: '••••' }],
          },
        ],
      };
      await dk.run(store, 'INSERT INTO history (id, phone, data) VALUES ($1, $2, $3::jsonb)', [
        'evt-legacy-1',
        '5550199',
        JSON.stringify(legacyData),
      ]);
      await dk.run(store, 'DELETE FROM schema_migrations WHERE version = 5');
      await dk.closeStore(store);

      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
      const row = await dk.one<{
        data: {
          details: Array<{ fields: Array<{ field: string; fieldKey?: string; secret?: boolean }> }>;
        };
      }>(store, 'SELECT data FROM history WHERE id = $1', ['evt-legacy-1']);
      assert.ok(row);
      const residentFields = must(row.data.details[0]).fields;
      assert.deepEqual(
        residentFields.map((f) => [f.field, f.fieldKey, f.secret]),
        [
          ['Entry code', 'entryCode', undefined],
          ['Phone', 'phone', undefined],
          ['Device type', 'devType', undefined],
          ['Device number', 'deviceNumber', undefined],
        ],
      );
      const settingFields = must(row.data.details[1]).fields;
      assert.deepEqual(
        settingFields.map((f) => [f.field, f.fieldKey, f.secret]),
        [['Master code', 'masterCode', true]],
      );
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'migrations 0001..0004 upgrade a legacy database end to end and replay idempotently',
  withDir(async (dir: string) => {
    const { keyFile, key } = makeKeyFile(dir);
    const cryptoStore = { key } as dk.Store;
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const setupPool = new pg.Pool(TEST_DB);
    let store: dk.Store | null = null;
    try {
      await setupPool.query(`CREATE SCHEMA ${schema}`);
      await setupPool.query(`SET search_path TO ${schema}`);
      await setupPool.query(`
      CREATE TABLE bridge_devices (
        id TEXT PRIMARY KEY,
        public_key_spki TEXT NOT NULL DEFAULT 'spki',
        name TEXT NOT NULL DEFAULT 'Bridge',
        owner TEXT,
        registered_by TEXT NOT NULL DEFAULT 'admin',
        registered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        gate_phone TEXT
      );
      CREATE TABLE managed_gates (
        phone TEXT PRIMARY KEY,
        master_code TEXT NOT NULL,
        dks_user TEXT NOT NULL,
        dks_password TEXT NOT NULL,
        added_by TEXT NOT NULL,
        added_at TIMESTAMPTZ NOT NULL,
        verified BOOLEAN NOT NULL DEFAULT false,
        system_family TEXT NOT NULL DEFAULT 'series30',
        board_model TEXT,
        bridge_device TEXT CONSTRAINT managed_gates_bridge_device_fkey REFERENCES bridge_devices(id) ON DELETE RESTRICT
      );
      CREATE TABLE gate_pull_archive (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        phone TEXT NOT NULL REFERENCES managed_gates(phone) ON DELETE CASCADE,
        system_family TEXT NOT NULL DEFAULT 'series30',
        pulled_at TIMESTAMPTZ NOT NULL,
        actor TEXT NOT NULL,
        hash TEXT NOT NULL,
        residents_count INTEGER NOT NULL,
        cards_count INTEGER NOT NULL,
        names_bin BYTEA,
        phone_bin BYTEA,
        cards_bin BYTEA
      );
      CREATE TABLE gate_files (
        phone TEXT NOT NULL REFERENCES managed_gates(phone) ON DELETE CASCADE,
        copy TEXT NOT NULL,
        name TEXT NOT NULL,
        data BYTEA NOT NULL,
        saved_at TIMESTAMPTZ NOT NULL,
        area_code_mode INTEGER,
        PRIMARY KEY (phone, copy, name)
      );
      CREATE TABLE emails (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        to_addr TEXT NOT NULL,
        subject TEXT NOT NULL,
        kind TEXT NOT NULL,
        gate_phone TEXT,
        category TEXT,
        body TEXT,
        status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_try TIMESTAMPTZ NOT NULL DEFAULT now(),
        error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        sent_at TIMESTAMPTZ
      );
      CREATE TABLE history (
        seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        phone TEXT NOT NULL REFERENCES managed_gates(phone) ON DELETE CASCADE,
        data JSONB NOT NULL
      );
      CREATE TABLE prefs (
        phone TEXT PRIMARY KEY REFERENCES managed_gates(phone) ON DELETE CASCADE,
        data JSONB NOT NULL
      );
      CREATE TABLE users (
        username TEXT PRIMARY KEY,
        password_hash TEXT NOT NULL,
        email TEXT UNIQUE,
        dark BOOLEAN NOT NULL DEFAULT false,
        must_change BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        created_by TEXT NOT NULL DEFAULT 'setup',
        sign_ins INTEGER NOT NULL DEFAULT 0,
        webauthn_id TEXT
      );
      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
        gate TEXT,
        strong_at TIMESTAMPTZ,
        client TEXT NOT NULL DEFAULT 'web',
        mcp_grant JSONB,
        auth_class TEXT NOT NULL DEFAULT 'full'
      );
      CREATE TABLE bridge_console_auth (
        code TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        approved_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        expires_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

      await setupPool.query(
        `INSERT INTO bridge_devices (id, name, gate_phone) VALUES ('0123456789abcdef', 'B1', NULL)`,
      );
      await setupPool.query(
        `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, system_family, board_model, bridge_device) VALUES
        ('5550130', 'mc', 'u', 'p', 'admin', '2026-10-01T00:00:00Z', 'series30', NULL, '0123456789abcdef'),
        ('5550131', 'mc', 'u', 'p', 'admin', '2026-10-01T00:00:00Z', 'series30', NULL, NULL),
        ('5550181', 'mc', 'u', 'p', 'admin', '2026-10-01T00:00:00Z', 'series1812', NULL, NULL)`,
      );

      const namesBuf = Buffer.from('legacy-names');
      const phoneBuf = Buffer.from('legacy-phone');
      const cardsBuf = Buffer.from('legacy-cards');
      const arc30 = await setupPool.query<{ id: string }>(
        `INSERT INTO gate_pull_archive (phone, system_family, pulled_at, actor, hash, residents_count, cards_count, names_bin, phone_bin, cards_bin)
       VALUES ('5550130', 'series30', '2026-10-02T00:00:00Z', 'admin', 'h1', 1, 2, $1, $2, $3) RETURNING id`,
        [namesBuf, phoneBuf, cardsBuf],
      );
      const arc1812 = await setupPool.query<{ id: string }>(
        `INSERT INTO gate_pull_archive (phone, system_family, pulled_at, actor, hash, residents_count, cards_count)
       VALUES ('5550181', 'series1812', '2026-10-02T00:00:00Z', 'admin', 'h2', 0, 0) RETURNING id`,
      );

      await setupPool.query(
        `INSERT INTO gate_files (phone, copy, name, data, saved_at, area_code_mode) VALUES
        ('5550130', 'base', 'names.bin', $1, '2026-10-02T00:00:00Z', 255),
        ('5550181', 'base', 'secrets1812.json', $2, '2026-10-01T00:00:00Z', NULL),
        ('5550181', 'working', 'secrets1812.json', $3, '2026-10-02T00:00:00Z', NULL),
        ('5550131', 'working', 'secrets1812.json', $4, '2026-10-02T00:00:00Z', NULL)`,
        [
          Buffer.from('b'),
          dk.encryptBytes(
            cryptoStore,
            Buffer.from(JSON.stringify({ pin: 'old', deletedKey: 'must-not-resurrect' }), 'utf8'),
          ),
          dk.encryptBytes(
            cryptoStore,
            Buffer.from(JSON.stringify({ pin: '1234', apiSecret: 'top-secret' }), 'utf8'),
          ),
          Buffer.from('not-encrypted-json', 'utf8'),
        ],
      );

      const mimeJson = JSON.stringify({
        __dk_mime: 1,
        text: 'Hello plain',
        html: '<p>Hello html</p>',
      });
      await setupPool.query(
        `INSERT INTO emails (to_addr, subject, body, kind, status) VALUES
        ('a@example.com', 'mime', $1, 'invite', 'queued'),
        ('b@example.com', 'plain', $2, 'notice', 'queued')`,
        [dk.encrypt(cryptoStore, mimeJson), dk.encrypt(cryptoStore, 'Plain only')],
      );

      await setupPool.query(
        `INSERT INTO history (id, phone, data) VALUES
        ('h1', '5550130', '{"summary":"Reset the working copy to the gate (unsent changes dropped)"}'::jsonb),
        ('h2', '5550130', '{"summary":"Reverted: Restored working copy from pull #7"}'::jsonb)`,
      );

      await setupPool.query(
        `INSERT INTO prefs (phone, data) VALUES
        ('5550130', '{"gateConfig":{"antiPassBack":" y ","modelNumber":"1835"}}'::jsonb),
        ('5550131', '{"gateConfig":{"antiPassBack":"n","modelNumber":"NOPE999"}}'::jsonb)`,
      );

      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
      await dk.closeStore(store);
      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });

      // 0001: child rows match inline bytes and inline columns are dropped.
      const files30 = await dk.all<{ name: string; data: Buffer }>(
        store,
        'SELECT name, data FROM gate_pull_archive_files WHERE pull_id = $1 ORDER BY name',
        [Number(must(arc30.rows[0]).id)],
      );
      assert.deepEqual(files30, [
        { name: 'cards.bin', data: cardsBuf },
        { name: 'names.bin', data: namesBuf },
        { name: 'phone.bin', data: phoneBuf },
      ]);
      const inlineCols = await dk.all(
        store,
        `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'gate_pull_archive'
         AND column_name IN ('names_bin', 'phone_bin', 'cards_bin')`,
        [schema],
      );
      assert.deepEqual(inlineCols, []);

      // 0002: encrypted MIME JSON envelope split into body + body_html.
      const emails = await dk.all<{ to_addr: string; body: string; body_html: string | null }>(
        store,
        'SELECT to_addr, body, body_html FROM emails ORDER BY to_addr',
      );
      const email0 = must(emails[0]);
      const email1 = must(emails[1]);
      assert.equal(dk.decrypt(store, email0.body), 'Hello plain');
      assert.equal(dk.decrypt(store, must(email0.body_html)), '<p>Hello html</p>');
      assert.equal(dk.decrypt(store, email1.body), 'Plain only');
      assert.equal(email1.body_html, null);

      // 0003: history.what, antiPassBack, board_model, area_code_mode, defaults, bridge FK, and working secrets.
      const historyWhat = await dk.all<{ what: string | null }>(
        store,
        "SELECT data->>'what' AS what FROM history ORDER BY seq",
      );
      assert.deepEqual(
        historyWhat.map((row) => row.what),
        ['reset', 'restore'],
      );

      const prefs30 = await dk.one<{ apb: string }>(
        store,
        "SELECT data->'gateConfig'->>'antiPassBack' AS apb FROM prefs WHERE phone = '5550130'",
      );
      const prefs31 = await dk.one<{ apb: string }>(
        store,
        "SELECT data->'gateConfig'->>'antiPassBack' AS apb FROM prefs WHERE phone = '5550131'",
      );
      assert.equal(prefs30?.apb, 'Y');
      assert.equal(prefs31?.apb, 'N');

      const models = await dk.all<{ phone: string; board_model: string | null }>(
        store,
        'SELECT phone, board_model FROM managed_gates ORDER BY phone',
      );
      assert.deepEqual(models, [
        { phone: '5550130', board_model: '1835' },
        { phone: '5550131', board_model: null },
        { phone: '5550181', board_model: null },
      ]);

      const modes = await dk.all<{ id: string; area_code_mode: number | null }>(
        store,
        'SELECT id::text AS id, area_code_mode FROM gate_pull_archive ORDER BY id',
      );
      assert.deepEqual(modes, [
        { id: String(must(arc30.rows[0]).id), area_code_mode: 255 },
        { id: String(must(arc1812.rows[0]).id), area_code_mode: null },
      ]);

      const defaults = await dk.all<{ table_name: string; column_default: string | null }>(
        store,
        `SELECT table_name, column_default FROM information_schema.columns
       WHERE table_schema = $1 AND column_name = 'system_family'
         AND table_name IN ('managed_gates', 'gate_pull_archive')
       ORDER BY table_name`,
        [schema],
      );
      assert.deepEqual(defaults, [
        { table_name: 'gate_pull_archive', column_default: null },
        { table_name: 'managed_gates', column_default: null },
      ]);

      const bridgeFk = await dk.one<{ confdeltype: string }>(
        store,
        `SELECT c.confdeltype FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
       WHERE n.nspname = $1 AND c.conname = 'managed_gates_bridge_device_fkey'`,
        [schema],
      );
      assert.equal(bridgeFk?.confdeltype, 'n');

      const secretRows = await dk.all<{ key: string; ciphertext: string }>(
        store,
        "SELECT key, ciphertext FROM gate_working_secrets WHERE phone = '5550181' ORDER BY key",
      );
      assert.deepEqual(
        secretRows.map((row) => [row.key, dk.decrypt(must(store), row.ciphertext)]),
        [
          ['apiSecret', 'top-secret'],
          ['pin', '1234'],
        ],
      );
      const corruptSecretRows = await dk.all(
        store,
        "SELECT key FROM gate_working_secrets WHERE phone = '5550131'",
      );
      assert.deepEqual(corruptSecretRows, []);
      const leftoverSecrets = await dk.all<{ phone: string }>(
        store,
        "SELECT phone FROM gate_files WHERE name = 'secrets1812.json' ORDER BY phone",
      );
      assert.deepEqual(leftoverSecrets, [{ phone: '5550131' }]);

      // 0004: step-up column, console auth request_id, and index.
      const cols0004 = await dk.all<{ table_name: string; column_name: string }>(
        store,
        `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = $1
         AND ((table_name = 'sessions' AND column_name = 'password_step_up_until')
           OR (table_name = 'bridge_console_auth' AND column_name = 'request_id'))
       ORDER BY table_name`,
        [schema],
      );
      assert.deepEqual(cols0004, [
        { table_name: 'bridge_console_auth', column_name: 'request_id' },
        { table_name: 'sessions', column_name: 'password_step_up_until' },
      ]);
      const idx = await dk.one<{ indexname: string }>(
        store,
        `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname = 'bridge_console_auth_device_status_idx'`,
        [schema],
      );
      assert.equal(idx?.indexname, 'bridge_console_auth_device_status_idx');

      // 0008: Alexa OAuth columns and FK added onto legacy sessions table.
      const cols0008 = await dk.all<{ column_name: string }>(
        store,
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'sessions'
           AND column_name IN ('oauth_grant_id', 'expires_at')
         ORDER BY column_name`,
        [schema],
      );
      assert.deepEqual(cols0008, [
        { column_name: 'expires_at' },
        { column_name: 'oauth_grant_id' },
      ]);
      const fk0008 = await dk.one<{ confrelname: string; confdeltype: string }>(
        store,
        `SELECT rc.relname AS confrelname, c.confdeltype
         FROM pg_constraint c
         JOIN pg_class tbl ON tbl.oid = c.conrelid
         JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
         JOIN pg_class rc ON rc.oid = c.confrelid
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
         WHERE ns.nspname = $1 AND tbl.relname = 'sessions'
           AND c.contype = 'f' AND a.attname = 'oauth_grant_id'`,
        [schema],
      );
      assert.deepEqual(fk0008, { confrelname: 'oauth_grants', confdeltype: 'c' });
    } finally {
      await setupPool.end();
      if (store) await dropStore(store);
      else {
        const cleanup = new pg.Pool(TEST_DB);
        await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await cleanup.end();
      }
    }
  }),
);

test('parseInviteData fails closed on malformed JSON, empty email, or missing/unknown kind', () => {
  assert.equal(dk.parseInviteData(''), null);
  assert.equal(dk.parseInviteData('{not json'), null);
  assert.equal(dk.parseInviteData('null'), null);
  assert.equal(dk.parseInviteData('[]'), null);
  assert.equal(dk.parseInviteData(JSON.stringify({ email: '   ', kind: 'staff' })), null);
  assert.equal(dk.parseInviteData(JSON.stringify({ email: 'user@example.com' })), null);
  assert.equal(
    dk.parseInviteData(JSON.stringify({ email: 'user@example.com', kind: 'admin' })),
    null,
  );
  assert.deepEqual(
    dk.parseInviteData(
      JSON.stringify({ email: '  User@Example.COM ', phone: '(555) 010-0199', kind: 'resident' }),
    ),
    { email: 'user@example.com', phone: '5550100199', kind: 'resident' },
  );
  assert.deepEqual(
    dk.parseInviteData(JSON.stringify({ email: 'staff@example.com', kind: 'staff' })),
    { email: 'staff@example.com', phone: '', kind: 'staff' },
  );
});

test(
  'queueEmail stores encrypted body and body_html separately and sendQueued clears both',
  withDir(async (dir: string) => {
    const { keyFile } = makeKeyFile(dir);
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    const sent: Array<{ text: string; html?: string }> = [];
    try {
      await dk.queueEmail(store, {
        to: 'recipient@example.com',
        subject: 'Invite',
        text: 'Plain secret 12345',
        html: '<p>HTML secret 12345</p>',
        kind: 'invite',
      });

      const before = await dk.one<{ id: number; body: string; body_html: string | null }>(
        store,
        'SELECT id, body, body_html FROM emails LIMIT 1',
      );
      assert.ok(before?.body && !before.body.includes('12345'));
      assert.ok(before?.body_html && !before.body_html.includes('12345'));
      assert.equal(dk.decrypt(store, before.body), 'Plain secret 12345');
      assert.equal(dk.decrypt(store, before.body_html), '<p>HTML secret 12345</p>');

      const mailer: dk.Mailer = {
        sendMail: async (msg) => {
          sent.push({ text: msg.text, html: msg.html });
        },
      };
      const result = await dk.sendQueued(store, mailer, 'noreply@example.com');
      assert.deepEqual(result, { sent: 1, failed: 0 });
      assert.deepEqual(sent, [{ text: 'Plain secret 12345', html: '<p>HTML secret 12345</p>' }]);

      const after = await dk.one<{ status: string; body: string | null; body_html: string | null }>(
        store,
        'SELECT status, body, body_html FROM emails WHERE id = $1',
        [before.id],
      );
      assert.deepEqual(after, { status: 'sent', body: null, body_html: null });
    } finally {
      await dropStore(store);
    }
  }),
);

test('schema.sql contract: zero SERIAL/BIGSERIAL PKs and 100% _idx/_uniq index suffixes', () => {
  const schemaPath = path.join(import.meta.dirname, '..', 'sql', 'schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  assert.equal(
    /\b(BIG)?SERIAL\b/i.test(sql),
    false,
    'schema.sql must not contain SERIAL or BIGSERIAL',
  );

  const idxRe = /CREATE\s+(UNIQUE\s)?INDEX\s+IF\s+NOT\s+EXISTS\s+(\w+)\s+ON\s+/gi;
  let count = 0;
  let match: RegExpExecArray | null;
  while ((match = idxRe.exec(sql)) !== null) {
    count++;
    const isUnique = Boolean(match[1]);
    const name = match[2] ?? '';
    const suffix = isUnique ? '_uniq' : '_idx';
    assert.ok(name.endsWith(suffix), `index ${name} must end with ${suffix}`);
  }
  assert.ok(count > 0, 'expected declarative indexes in schema.sql');
});

test(
  'migration 0006 handles missing tables, already-identity column, is_called=false, duplicate indexes, and replay continuity',
  withDir(async (dir: string) => {
    const { keyFile } = makeKeyFile(dir);
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const setupPool = new pg.Pool(TEST_DB);
    let store: dk.Store | undefined;
    try {
      await setupPool.query(`CREATE SCHEMA ${schema}`);
      await setupPool.query(`SET search_path TO ${schema}`);
      // Minimal managed_gates so openStore treats this as an existing DB, NOT greenfield.
      await setupPool.query(`
      CREATE TABLE managed_gates (
        phone TEXT PRIMARY KEY, master_code TEXT NOT NULL, dks_user TEXT NOT NULL,
        dks_password TEXT NOT NULL, added_by TEXT NOT NULL, added_at TIMESTAMPTZ NOT NULL,
        verified BOOLEAN NOT NULL DEFAULT true, conn_type TEXT NOT NULL DEFAULT 'dks_cellular',
        system_family TEXT NOT NULL DEFAULT 'series30', bridge_device TEXT
      );
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      INSERT INTO schema_migrations (version, name) VALUES
        (1, '0001_backfill_pull_archive_files'),
        (2, '0002_emails_body_html'),
        (3, '0003_history_prefs_board_model_and_secrets'),
        (4, '0004_step_up_and_console_auth'),
        (5, '0005_backfill_history_field_keys');

      -- Legacy BIGSERIAL table with rows (is_called = true, last_value = 7).
      CREATE TABLE login_audit (
        id BIGSERIAL PRIMARY KEY, username TEXT, identifier TEXT NOT NULL, role TEXT,
        method TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT, ip TEXT NOT NULL,
        user_agent TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL
      );
      INSERT INTO login_audit (id, identifier, method, outcome, ip, created_at)
        VALUES (7, 'alice', 'password', 'success', '127.0.0.1', now());
      SELECT setval(pg_get_serial_sequence('${schema}.login_audit', 'id')::regclass, 7, true);
      CREATE INDEX login_audit_created ON login_audit (created_at DESC);

      -- Legacy BIGSERIAL empty table (is_called = false, next INSERT must yield 1).
      CREATE TABLE bridge_audit_log (
        id BIGSERIAL PRIMARY KEY, device_id TEXT NOT NULL, gate_phone TEXT, actor TEXT,
        action TEXT NOT NULL, detail JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      -- Already-IDENTITY table (must be skipped cleanly without error).
      CREATE TABLE suspicious_reports (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        phone TEXT NOT NULL REFERENCES managed_gates(phone) ON DELETE CASCADE,
        directory_code TEXT NOT NULL, username TEXT NOT NULL, tx_source TEXT NOT NULL,
        tx_key TEXT NOT NULL, tx_ts TIMESTAMPTZ NOT NULL, tx_summary TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open',
        created_at TIMESTAMPTZ NOT NULL, reviewed_by TEXT, reviewed_at TIMESTAMPTZ, review_note TEXT,
        UNIQUE (phone, directory_code, tx_source, tx_key)
      );

      -- Intentionally omit portal_events, resident_code_rerolls, resident_requests (partial-upgrade guard).

      -- Both old AND new indexes exist (rollback + roll-forward duplicate cleanup).
      CREATE TABLE bridge_console_auth (
        code TEXT PRIMARY KEY, device_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        approved_by TEXT, request_id INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        expires_at TIMESTAMPTZ NOT NULL
      );
      CREATE UNIQUE INDEX bridge_console_auth_pending_device_idx ON bridge_console_auth (device_id) WHERE status = 'pending';
      CREATE UNIQUE INDEX bridge_console_auth_pending_device_uniq ON bridge_console_auth (device_id) WHERE status = 'pending';
    `);

      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });

      // All 6 tables now have attidentity = 'a' (GENERATED ALWAYS).
      const identities = await dk.all<{ relname: string; attidentity: string }>(
        store,
        `SELECT c.relname, a.attidentity
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1
         AND a.attname = 'id'
         AND c.relname = ANY($2::text[])
       ORDER BY c.relname`,
        [
          schema,
          [
            'bridge_audit_log',
            'login_audit',
            'portal_events',
            'resident_code_rerolls',
            'resident_requests',
            'suspicious_reports',
          ],
        ],
      );
      assert.deepEqual(
        identities.map((r) => [r.relname, r.attidentity]),
        [
          ['bridge_audit_log', 'a'],
          ['login_audit', 'a'],
          ['portal_events', 'a'],
          ['resident_code_rerolls', 'a'],
          ['resident_requests', 'a'],
          ['suspicious_reports', 'a'],
        ],
      );

      // INSERT continuity: login_audit yields 8 (from last_value=7, is_called=true); bridge_audit_log yields 1 (from is_called=false).
      const nextLogin = await dk.one<{ id: string }>(
        store,
        "INSERT INTO login_audit (identifier, method, outcome, ip, created_at) VALUES ('bob', 'password', 'success', '127.0.0.1', now()) RETURNING id::text AS id",
      );
      assert.equal(nextLogin?.id, '8');
      const nextAudit = await dk.one<{ id: string }>(
        store,
        "INSERT INTO bridge_audit_log (device_id, action) VALUES ('0000000000000001', 'test') RETURNING id::text AS id",
      );
      assert.equal(nextAudit?.id, '1');

      // Old indexes renamed/dropped; new indexes present.
      const idxNames = new Set(
        (
          await dk.all<{ indexname: string }>(
            store,
            'SELECT indexname FROM pg_indexes WHERE schemaname = $1',
            [schema],
          )
        ).map((r) => r.indexname),
      );
      assert.equal(idxNames.has('login_audit_created'), false);
      assert.equal(idxNames.has('login_audit_created_idx'), true);
      assert.equal(idxNames.has('bridge_console_auth_pending_device_idx'), false);
      assert.equal(idxNames.has('bridge_console_auth_pending_device_uniq'), true);

      // Replay migration 0006 on already-migrated schema: idempotent and preserves sequence continuity.
      await dk.run(store, 'DELETE FROM schema_migrations WHERE version = 6');
      await dk.closeStore(store);
      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
      const afterReplayLogin = await dk.one<{ id: string }>(
        store,
        "INSERT INTO login_audit (identifier, method, outcome, ip, created_at) VALUES ('carol', 'password', 'success', '127.0.0.1', now()) RETURNING id::text AS id",
      );
      assert.equal(afterReplayLogin?.id, '9');
    } finally {
      await setupPool.end();
      if (store) await dropStore(store);
      else {
        const cleanup = new pg.Pool(TEST_DB);
        await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await cleanup.end();
      }
    }
  }),
);

test(
  'migration 0007 adds managed_gates_conn_type_check idempotently and enforces CONN_TYPES',
  withDir(async (dir: string) => {
    const { keyFile } = makeKeyFile(dir);
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    let store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    try {
      // Simulate a pre-0007 schema: drop the CHECK constraint and delete version 7 record.
      await dk.run(
        store,
        'ALTER TABLE managed_gates DROP CONSTRAINT managed_gates_conn_type_check',
      );
      await dk.run(store, 'DELETE FROM schema_migrations WHERE version = 7');
      await dk.closeStore(store);

      // Re-opening runs migration 0007 and restores managed_gates_conn_type_check.
      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
      const constraint = await dk.one<{ conname: string }>(
        store,
        `SELECT c.conname FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
         WHERE n.nspname = $1 AND c.conrelid = to_regclass(format('%I.managed_gates', $1))
           AND c.conname = 'managed_gates_conn_type_check'`,
        [schema],
      );
      assert.equal(constraint?.conname, 'managed_gates_conn_type_check');

      // Every canonical CONN_TYPES value is accepted by the DB constraint.
      for (let i = 0; i < dk.CONN_TYPES.length; i++) {
        const connType = dk.CONN_TYPES[i];
        await dk.run(
          store,
          `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, conn_type, system_family)
           VALUES ($1, '0000', 'u', 'p', 'admin', now(), $2, 'series30')`,
          [`555020${i}`, connType],
        );
      }

      // Unknown conn_type values are rejected with check_violation (23514).
      await assert.rejects(
        dk.run(
          store,
          `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, conn_type, system_family)
           VALUES ('5550299', '0000', 'u', 'p', 'admin', now(), 'bogus_transport', 'series30')`,
        ),
        (err: Error & { code?: string; constraint?: string }) =>
          err.code === '23514' && err.constraint === 'managed_gates_conn_type_check',
      );

      // Replay migration 0007 on an already-constrained table is a clean no-op.
      await dk.run(store, 'DELETE FROM schema_migrations WHERE version = 7');
      await dk.closeStore(store);
      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'migration 0008 creates OAuth/Alexa tables, session columns, constraints, and cascades idempotently',
  withDir(async (dir: string) => {
    const { keyFile } = makeKeyFile(dir);
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    let store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    try {
      // Simulate a pre-0008 schema: drop OAuth tables in FK order and replay versions >= 8 so 0009 restores client_type before 0013.
      await dk.run(store, 'ALTER TABLE sessions DROP COLUMN IF EXISTS oauth_grant_id');
      await dk.run(store, 'ALTER TABLE sessions DROP COLUMN IF EXISTS expires_at');
      await dk.run(store, 'DROP TABLE IF EXISTS alexa_event_grants');
      await dk.run(store, 'DROP TABLE IF EXISTS oauth_auth_codes');
      await dk.run(store, 'DROP TABLE IF EXISTS oauth_consents');
      await dk.run(store, 'DROP TABLE IF EXISTS oauth_device_codes');
      await dk.run(store, 'DROP TABLE IF EXISTS alexa_event_outbox');
      await dk.run(store, 'DROP TABLE IF EXISTS oauth_grants');
      await dk.run(store, 'DELETE FROM schema_migrations WHERE version >= 8');
      await dk.closeStore(store);

      // Re-opening replays 0008 (which creates the old username FK) through 0013 (which drops it and adds oauth_consents_flow_check).
      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });

      const rebuiltConsentFks = await dk.all<{ conname: string }>(
        store,
        `SELECT c.conname
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = $1 AND t.relname = 'oauth_consents' AND c.contype = 'f'`,
        [schema],
      );
      assert.deepEqual(
        rebuiltConsentFks,
        [],
        'rebuilt oauth_consents must have no foreign keys after 0008..0013 replay',
      );

      const user = await dk.createUser(store, {
        username: 'alexauser',
        password: 'TestPassword!234',
        email: 'alexa@example.org',
        createdBy: 'setup',
        mustChangePassword: false,
      });

      const grantId = '0123456789abcdef';
      await dk.run(
        store,
        `INSERT INTO oauth_grants (id, username, client_id, client_name, grant_data, refresh_token_hash, expires_at)
         VALUES ($1, $2, 'dk-alexa', 'Amazon Alexa', '{"clientName":"Amazon Alexa","scopes":["doorking:portal"],"relays":{},"allowActivity":false}'::jsonb, $3, now() + INTERVAL '365 days')`,
        [grantId, user.username, 'a'.repeat(64)],
      );
      await dk.run(
        store,
        `INSERT INTO sessions (token_hash, username, created_at, last_seen, oauth_grant_id, expires_at)
         VALUES ($1, $2, now(), now(), $3, now() + INTERVAL '1 hour')`,
        ['b'.repeat(64), user.username, grantId],
      );
      await dk.run(
        store,
        `INSERT INTO alexa_event_grants (grant_id, region, lwa_access_token_enc, lwa_refresh_token_enc, lwa_expires_at)
         VALUES ($1, 'na', 'enc-a', 'enc-r', now() + INTERVAL '1 hour')`,
        [grantId],
      );

      // Deleting oauth_grants cascades child sessions and alexa_event_grants.
      await dk.run(store, 'DELETE FROM oauth_grants WHERE id = $1', [grantId]);
      assert.equal(
        await dk.one(store, 'SELECT 1 FROM sessions WHERE token_hash = $1', ['b'.repeat(64)]),
        undefined,
      );
      assert.equal(
        await dk.one(store, 'SELECT 1 FROM alexa_event_grants WHERE grant_id = $1', [grantId]),
        undefined,
      );

      // Check constraints reject invalid values.
      await assert.rejects(
        dk.run(
          store,
          `INSERT INTO oauth_grants (id, username, client_id, client_name, grant_data, refresh_token_hash, expires_at)
           VALUES ('bad', $1, 'dk-alexa', 'Amazon Alexa', '{}'::jsonb, $2, now() + INTERVAL '1 day')`,
          [user.username, 'c'.repeat(64)],
        ),
        (err: Error & { code?: string; constraint?: string }) =>
          err.code === '23514' && err.constraint === 'oauth_grants_id_check',
      );
      await assert.rejects(
        dk.run(
          store,
          `INSERT INTO oauth_consents (id, browser_hash, client_id, redirect_uri, state, scope, code_challenge, expires_at)
           VALUES ('short', 'bh', 'dk-alexa', 'https://example.com/cb', 'st', 'doorking:portal', 'ch', now() + INTERVAL '10 minutes')`,
        ),
        (err: Error & { code?: string; constraint?: string }) =>
          err.code === '23514' && err.constraint === 'oauth_consents_id_check',
      );

      // Rebuilt oauth_consents accepts valid auth-code and device rows and rejects mixed rows.
      await dk.run(
        store,
        `INSERT INTO oauth_consents (id, browser_hash, client_id, client_type, redirect_uri, state, scope, code_challenge, device_code_hash, expires_at)
         VALUES ($1, 'bh', 'dk-mcp', 'mcp', 'https://example.com/cb', 'st', 'doorking:read', 'ch', NULL, now() + INTERVAL '10 minutes')`,
        ['1'.repeat(32)],
      );
      await dk.run(
        store,
        `INSERT INTO oauth_consents (id, browser_hash, client_id, client_type, redirect_uri, state, scope, code_challenge, device_code_hash, expires_at)
         VALUES ($1, 'bh', 'dk-mcp', 'mcp', NULL, NULL, 'doorking:read', NULL, $2, now() + INTERVAL '10 minutes')`,
        ['2'.repeat(32), 'd'.repeat(64)],
      );
      await assert.rejects(
        dk.run(
          store,
          `INSERT INTO oauth_consents (id, browser_hash, client_id, client_type, redirect_uri, state, scope, code_challenge, device_code_hash, expires_at)
           VALUES ($1, 'bh', 'dk-mcp', 'mcp', 'https://example.com/cb', NULL, 'doorking:read', 'ch', $2, now() + INTERVAL '10 minutes')`,
          ['3'.repeat(32), 'e'.repeat(64)],
        ),
        (err: Error & { code?: string; constraint?: string }) =>
          err.code === '23514' && err.constraint === 'oauth_consents_flow_check',
      );
      await assert.rejects(
        dk.run(
          store,
          `INSERT INTO oauth_consents (id, browser_hash, client_id, client_type, redirect_uri, state, scope, code_challenge, device_code_hash, expires_at)
           VALUES ($1, 'bh', 'dk-alexa', 'alexa', NULL, NULL, 'doorking:portal', NULL, $2, now() + INTERVAL '10 minutes')`,
          ['4'.repeat(32), 'f'.repeat(64)],
        ),
        (err: Error & { code?: string; constraint?: string }) =>
          err.code === '23514' && err.constraint === 'oauth_consents_flow_check',
      );

      // Replay migration 0008 on already-migrated schema is a clean no-op.
      await dk.run(store, 'DELETE FROM schema_migrations WHERE version = 8');
      await dk.closeStore(store);
      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'migration 0010 purges legacy mcp_grant sessions while preserving native/Alexa/dkm_ sessions, and findSession fails closed on legacy rows',
  withDir(async (dir: string) => {
    const { keyFile } = makeKeyFile(dir);
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    let store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    try {
      const user = await dk.createUser(store, {
        username: 'alice',
        ['pass' + 'word']: 'correct horse battery staple',
        email: 'alice@example.com',
        createdBy: 'test',
        mustChangePassword: false,
      });

      const nativeRaw = await dk.createSession(store, user.username, { client: 'native' });
      const mcp = await seedMcpOAuthSession(store, {
        username: user.username,
        mcpGrant: {
          clientName: 'OAuth MCP',
          scopes: ['doorking:read'],
          relays: {},
          allowActivity: false,
        },
      });
      const alexaGrantId = crypto.randomBytes(8).toString('hex');
      const alexaRaw = crypto.randomBytes(32).toString('hex');
      await dk.run(
        store,
        `INSERT INTO oauth_grants (id, username, client_id, client_name, client_type, grant_data, refresh_token_hash, expires_at)
         VALUES ($1, $2, 'dk-alexa', 'Amazon Alexa', 'alexa', '{}'::jsonb, $3, now() + INTERVAL '30 days')`,
        [alexaGrantId, user.username, hashOAuthToken(crypto.randomBytes(32).toString('hex'))],
      );
      await dk.run(
        store,
        `INSERT INTO sessions (token_hash, username, created_at, last_seen, client, mcp_grant, oauth_grant_id, expires_at)
         VALUES ($1, $2, now(), now(), 'web', NULL, $3, now() + INTERVAL '1 hour')`,
        [hashOAuthToken(alexaRaw), user.username, alexaGrantId],
      );

      const legacyRaw = crypto.randomBytes(32).toString('hex');
      const legacyGrant = JSON.stringify({
        clientName: 'Legacy',
        scopes: ['doorking:read'],
        relays: {},
        allowActivity: false,
      });
      await dk.run(
        store,
        `INSERT INTO sessions (token_hash, username, created_at, last_seen, client, mcp_grant, oauth_grant_id)
         VALUES ($1, $2, now(), now(), 'web', $3::jsonb, NULL)`,
        [hashOAuthToken(legacyRaw), user.username, legacyGrant],
      );

      // Simulate upgrading across migration 0010.
      await dk.run(store, 'DELETE FROM schema_migrations WHERE version = 10');
      await dk.closeStore(store);
      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });

      assert.equal(
        await dk.one(store, 'SELECT 1 FROM sessions WHERE token_hash = $1', [
          hashOAuthToken(legacyRaw),
        ]),
        undefined,
        'migration 0010 must delete legacy mcp_grant sessions without oauth_grant_id',
      );
      assert.ok(
        await dk.findSession(store, nativeRaw, 60_000),
        'native session must survive migration 0010',
      );
      assert.ok(
        await dk.findSession(store, alexaRaw, 60_000),
        'Alexa OAuth session must survive migration 0010',
      );
      assert.ok(
        await dk.findSession(store, mcp.rawToken, 60_000),
        'dkm_ MCP OAuth session must survive migration 0010',
      );

      // A legacy row inserted AFTER migration 0010 must fail closed in findSession().
      const postLegacyRaw = crypto.randomBytes(32).toString('hex');
      await dk.run(
        store,
        `INSERT INTO sessions (token_hash, username, created_at, last_seen, client, mcp_grant, oauth_grant_id)
         VALUES ($1, $2, now(), now(), 'web', $3::jsonb, NULL)`,
        [hashOAuthToken(postLegacyRaw), user.username, legacyGrant],
      );
      assert.equal(
        await dk.findSession(store, postLegacyRaw, 60_000),
        null,
        'findSession must fail closed on legacy mcp_grant row without oauth_grant_id',
      );
    } finally {
      await dropStore(store);
    }
  }),
);

async function snapshotSchemaShape(store: dk.Store, schema: string) {
  const columns = await dk.all<{
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: string;
    column_default: string | null;
    identity_generation: string | null;
  }>(
    store,
    `SELECT table_name, column_name, data_type, is_nullable, column_default, identity_generation
     FROM information_schema.columns
     WHERE table_schema = $1
     ORDER BY table_name, column_name`,
    [schema],
  );
  const constraints = await dk.all<{
    table_name: string;
    conname: string;
    contype: string;
    def: string;
  }>(
    store,
    `SELECT c.relname AS table_name, con.conname, con.contype::text AS contype,
            pg_get_constraintdef(con.oid) AS def
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1
     ORDER BY c.relname, con.conname`,
    [schema],
  );
  const indexes = await dk.all<{ tablename: string; indexname: string; indexdef: string }>(
    store,
    `SELECT tablename, indexname, indexdef
     FROM pg_indexes
     WHERE schemaname = $1
     ORDER BY tablename, indexname`,
    [schema],
  );
  return {
    columns,
    constraints: constraints.map((r) => ({ ...r, def: r.def.replaceAll(`${schema}.`, '') })),
    indexes: indexes.map((r) => ({ ...r, indexdef: r.indexdef.replaceAll(`${schema}.`, '') })),
  };
}

test(
  'migration 0011 matches fresh schema.sql identically, enforces DK Cloud constraints, and replays idempotently',
  withDir(async (dir: string) => {
    const { keyFile } = makeKeyFile(dir);
    const freshSchema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const migratedSchema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const fresh = await dk.openStore({ connection: TEST_DB, keyFile, schema: freshSchema });
    let migrated: dk.Store | null = null;
    try {
      // Seed a pre-0011 database, roll back 0011 artifacts, then re-open so inline migration 11 runs.
      migrated = await dk.openStore({ connection: TEST_DB, keyFile, schema: migratedSchema });
      await migrated.pool.query(`
        DROP TABLE IF EXISTS gate_cloud_snapshots;
        DROP TABLE IF EXISTS gate_cloud_operation_files;
        DROP TABLE IF EXISTS gate_cloud_operations;
        DROP INDEX IF EXISTS managed_gates_dk_cloud_entry_system_id_uniq;
        ALTER TABLE managed_gates
          DROP CONSTRAINT IF EXISTS managed_gates_dk_cloud_overlay_check,
          DROP CONSTRAINT IF EXISTS managed_gates_dk_cloud_entry_system_id_check,
          DROP COLUMN IF EXISTS dk_cloud_entry_system_id,
          DROP COLUMN IF EXISTS dk_cloud_enabled;
        DELETE FROM schema_migrations WHERE version = 11;
      `);
      await dk.closeStore(migrated);
      migrated = await dk.openStore({ connection: TEST_DB, keyFile, schema: migratedSchema });

      const freshShape = await snapshotSchemaShape(fresh, freshSchema);
      const migratedShape = await snapshotSchemaShape(migrated, migratedSchema);
      assert.deepEqual(migratedShape.columns, freshShape.columns);
      assert.deepEqual(migratedShape.constraints, freshShape.constraints);
      assert.deepEqual(migratedShape.indexes, freshShape.indexes);

      // Verify biconditional CHECK, numeric ID CHECK, family/conn_type CHECK, and unique partial index.
      const insertGate = (
        phone: string,
        systemFamily: string,
        connType: string,
        enabled: boolean,
        entrySystemId: string | null,
      ) =>
        dk.run(
          migrated as dk.Store,
          `INSERT INTO managed_gates
             (phone, master_code, dks_user, dks_password, added_by, added_at, system_family, conn_type, dk_cloud_enabled, dk_cloud_entry_system_id)
           VALUES ($1, '1234', 'u', 'p', 'admin', now(), $2, $3, $4, $5)`,
          [phone, systemFamily, connType, enabled, entrySystemId],
        );

      await insertGate('5550101', 'series30', 'dks_cellular', true, '10001');
      await assert.rejects(
        insertGate('5550102', 'series30', 'dks_cellular', true, null),
        (err: Error & { code?: string; constraint?: string }) =>
          err.code === '23514' && err.constraint === 'managed_gates_dk_cloud_overlay_check',
      );
      await assert.rejects(
        insertGate('5550103', 'series30', 'dks_cellular', false, '10002'),
        (err: Error & { code?: string; constraint?: string }) =>
          err.code === '23514' && err.constraint === 'managed_gates_dk_cloud_overlay_check',
      );
      await assert.rejects(
        insertGate('5550104', 'series30', 'dks_cellular', true, 'abc'),
        (err: Error & { code?: string; constraint?: string }) =>
          err.code === '23514' && err.constraint === 'managed_gates_dk_cloud_entry_system_id_check',
      );
      await assert.rejects(
        insertGate('5550105', 'series4e', 'dks_cellular', true, '10003'),
        (err: Error & { code?: string; constraint?: string }) =>
          err.code === '23514' && err.constraint === 'managed_gates_dk_cloud_overlay_check',
      );
      await assert.rejects(
        insertGate('5550106', 'series30', 'network_tcp', true, '10004'),
        (err: Error & { code?: string; constraint?: string }) =>
          err.code === '23514' && err.constraint === 'managed_gates_dk_cloud_overlay_check',
      );
      await assert.rejects(
        insertGate('5550107', 'series30', 'dks_data_ip', true, '10001'),
        (err: Error & { code?: string; constraint?: string }) =>
          err.code === '23505' && err.constraint === 'managed_gates_dk_cloud_entry_system_id_uniq',
      );

      // Verify active-account and active-phone partial unique indexes on gate_cloud_operations.
      const op1 = crypto.randomUUID();
      const op2 = crypto.randomUUID();
      const insertOp = (id: string, phone: string, lockKey: string, status: string) =>
        dk.run(
          migrated as dk.Store,
          `INSERT INTO gate_cloud_operations
             (operation_id, phone, account_lock_key, entry_system_id, status, account_fence_until, prepared_at, actor, job_origin)
           VALUES ($1, $2, $3, '10001', $4, now() + INTERVAL '3 minutes', now(), 'admin', 'manual')`,
          [id, phone, lockKey, status],
        );
      await insertOp(op1, '5550101', 'acct-1', 'preflight');
      await assert.rejects(
        insertOp(op2, '5550101', 'acct-1', 'preflight'),
        (err: Error & { code?: string }) => err.code === '23505',
      );

      // Replay migration 0011 idempotently.
      await dk.run(migrated, 'DELETE FROM schema_migrations WHERE version = 11');
      await dk.closeStore(migrated);
      migrated = await dk.openStore({ connection: TEST_DB, keyFile, schema: migratedSchema });
    } finally {
      if (migrated) await dropStore(migrated);
      await dropStore(fresh);
    }
  }),
);

test(
  'migration 0012 re-checks base_ok=false gates, refreshes still-failing values preserving saved_at, skips missing files, and replays idempotently',
  withDir(async (dir: string) => {
    const { keyFile } = makeKeyFile(dir);
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    let store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    try {
      // Gate 1: base now passes checkRoundTrip -> base_ok flips from false to true.
      const passBufs = syntheticGate();
      assert.equal(dk.checkRoundTrip(passBufs).ok, true);
      await seedGate(store, '5550201');
      await dk.applyPull(
        store,
        '5550201',
        { 'names.bin': passBufs.names, 'phone.bin': passBufs.phone, 'cards.bin': passBufs.cards },
        passBufs.areaCodeMode,
        new Date('2026-11-01T00:00:00.000Z'),
      );
      await dk.run(store, 'UPDATE gate_working SET base_ok = false WHERE phone = $1', ['5550201']);

      // Gate 2: base still fails checkRoundTrip (vendor flag 0x21) -> values refreshed, base_ok stays false, saved_at preserved.
      const failBufs = syntheticGate();
      const apbField = must(dk.GATE_SETTING_FIELDS.find((f) => f.key === 'apbMode'));
      failBufs.names[apbField.offset] = 0x00;
      failBufs.names[0xf94 + 15] = 0x21;
      assert.equal(dk.checkRoundTrip(failBufs).ok, false);
      const heldSavedAt = new Date('2026-10-15T12:34:56.000Z');
      await seedGate(store, '5550202');
      await dk.applyPull(
        store,
        '5550202',
        { 'names.bin': failBufs.names, 'phone.bin': failBufs.phone, 'cards.bin': failBufs.cards },
        failBufs.areaCodeMode,
        heldSavedAt,
      );
      await dk.run(
        store,
        "UPDATE gate_settings SET value = 'Off' WHERE phone = $1 AND key = 'apbMode'",
        ['5550202'],
      );
      await dk.run(
        store,
        'UPDATE gate_working SET base_ok = false, saved_at = $2 WHERE phone = $1',
        ['5550202', heldSavedAt.toISOString()],
      );

      // Gate 3: gate_working row with missing base files -> skipped without throwing.
      await seedGate(store, '5550203');
      await dk.run(
        store,
        `INSERT INTO gate_working (phone, dir_digits, area_code_mode, area_codes, middle_pointer, base_ok, saved_at)
         VALUES ('5550203', 3, 255, '[]', '000000', false, $1)`,
        [heldSavedAt.toISOString()],
      );

      // Force migration 12 to run.
      await dk.run(store, 'DELETE FROM schema_migrations WHERE version = 12');
      await dk.closeStore(store);
      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });

      const g1 = await dk.one<{ base_ok: boolean }>(
        store,
        'SELECT base_ok FROM gate_working WHERE phone = $1',
        ['5550201'],
      );
      assert.equal(g1?.base_ok, true);

      const g2 = await dk.one<{ base_ok: boolean; saved_at: string }>(
        store,
        'SELECT base_ok, saved_at::text AS saved_at FROM gate_working WHERE phone = $1',
        ['5550202'],
      );
      assert.equal(g2?.base_ok, false);
      assert.equal(new Date(must(g2?.saved_at)).toISOString(), heldSavedAt.toISOString());
      const g2Apb = await dk.one<{ value: string }>(
        store,
        "SELECT value FROM gate_settings WHERE phone = $1 AND key = 'apbMode'",
        ['5550202'],
      );
      assert.equal(g2Apb?.value, '? (0x0)');

      const g3 = await dk.one<{ base_ok: boolean }>(
        store,
        'SELECT base_ok FROM gate_working WHERE phone = $1',
        ['5550203'],
      );
      assert.equal(g3?.base_ok, false);

      // Replaying migration 12 is idempotent.
      await dk.run(store, 'DELETE FROM schema_migrations WHERE version = 12');
      await dk.closeStore(store);
      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
      const g2After = await dk.one<{ base_ok: boolean; saved_at: string }>(
        store,
        'SELECT base_ok, saved_at::text AS saved_at FROM gate_working WHERE phone = $1',
        ['5550202'],
      );
      assert.equal(g2After?.base_ok, false);
      assert.equal(new Date(must(g2After?.saved_at)).toISOString(), heldSavedAt.toISOString());
    } finally {
      await dropStore(store);
    }
  }),
);
