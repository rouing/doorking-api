import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import * as dk from '../index.ts';
import { TEST_DB, dropStore, withDir } from './helpers/gate-cache-harness.ts';

function makeKeyFile(dir: string): { keyFile: string; key: Buffer } {
  const key = crypto.randomBytes(32);
  const keyFile = path.join(dir, 'doorking.key');
  fs.writeFileSync(keyFile, key.toString('hex'), { mode: 0o600 });
  return { keyFile, key };
}

test('greenfield openStore seeds schema_migrations 1..5 cleanly and second boot is a no-op', withDir(async (dir: string) => {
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
      ],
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
}));

test('migration 0005 backfills fieldKey on resident diffs and fieldKey+secret on setting diffs', withDir(async (dir: string) => {
  const { keyFile } = makeKeyFile(dir);
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  let store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
  try {
    await dk.createUser(store, { username: 'admin', password: 'TestPassword!234', email: 'admin@example.org', createdBy: 'setup', mustChangePassword: false });
    await dk.registerGate(store, {
      phoneNumber: '5550199', masterCode: '1234', dksUser: 'u', dksPassword: 'p',
      systemFamily: 'series30', connType: 'dks_cellular',
    }, 'admin');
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
          fields: [
            { field: 'Master code', from: '••••', to: '••••' },
          ],
        },
      ],
    };
    await dk.run(store, 'INSERT INTO history (id, phone, data) VALUES ($1, $2, $3::jsonb)', ['evt-legacy-1', '5550199', JSON.stringify(legacyData)]);
    await dk.run(store, 'DELETE FROM schema_migrations WHERE version = 5');
    await dk.closeStore(store);

    store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    const row = await dk.one<{ data: { details: Array<{ fields: Array<{ field: string; fieldKey?: string; secret?: boolean }> }> } }>(
      store,
      'SELECT data FROM history WHERE id = $1',
      ['evt-legacy-1'],
    );
    assert.ok(row);
    const residentFields = row.data.details[0]!.fields;
    assert.deepEqual(residentFields.map((f) => [f.field, f.fieldKey, f.secret]), [
      ['Entry code', 'entryCode', undefined],
      ['Phone', 'phone', undefined],
      ['Device type', 'devType', undefined],
      ['Device number', 'deviceNumber', undefined],
    ]);
    const settingFields = row.data.details[1]!.fields;
    assert.deepEqual(settingFields.map((f) => [f.field, f.fieldKey, f.secret]), [
      ['Master code', 'masterCode', true],
    ]);
  } finally {
    await dropStore(store);
  }
}));

test('migrations 0001..0004 upgrade a legacy database end to end and replay idempotently', withDir(async (dir: string) => {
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
      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        username TEXT NOT NULL,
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
        dk.encryptBytes(cryptoStore, Buffer.from(JSON.stringify({ pin: 'old', deletedKey: 'must-not-resurrect' }), 'utf8')),
        dk.encryptBytes(cryptoStore, Buffer.from(JSON.stringify({ pin: '1234', apiSecret: 'top-secret' }), 'utf8')),
        Buffer.from('not-encrypted-json', 'utf8'),
      ],
    );

    const mimeJson = JSON.stringify({ __dk_mime: 1, text: 'Hello plain', html: '<p>Hello html</p>' });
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
      [Number(arc30.rows[0].id)],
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
    assert.equal(dk.decrypt(store, emails[0].body), 'Hello plain');
    assert.equal(dk.decrypt(store, emails[0].body_html!), '<p>Hello html</p>');
    assert.equal(dk.decrypt(store, emails[1].body), 'Plain only');
    assert.equal(emails[1].body_html, null);

    // 0003: history.what, antiPassBack, board_model, area_code_mode, defaults, bridge FK, and working secrets.
    const historyWhat = await dk.all<{ what: string | null }>(
      store,
      "SELECT data->>'what' AS what FROM history ORDER BY seq",
    );
    assert.deepEqual(historyWhat.map((row) => row.what), ['reset', 'restore']);

    const prefs30 = await dk.one<{ apb: string }>(store, "SELECT data->'gateConfig'->>'antiPassBack' AS apb FROM prefs WHERE phone = '5550130'");
    const prefs31 = await dk.one<{ apb: string }>(store, "SELECT data->'gateConfig'->>'antiPassBack' AS apb FROM prefs WHERE phone = '5550131'");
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
      { id: String(arc30.rows[0].id), area_code_mode: 255 },
      { id: String(arc1812.rows[0].id), area_code_mode: null },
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
      secretRows.map((row) => [row.key, dk.decrypt(store!, row.ciphertext)]),
      [['apiSecret', 'top-secret'], ['pin', '1234']],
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
  } finally {
    await setupPool.end();
    if (store) await dropStore(store);
    else {
      const cleanup = new pg.Pool(TEST_DB);
      await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await cleanup.end();
    }
  }
}));

test('parseInviteData fails closed on malformed JSON, empty email, or missing/unknown kind', () => {
  assert.equal(dk.parseInviteData(''), null);
  assert.equal(dk.parseInviteData('{not json'), null);
  assert.equal(dk.parseInviteData('null'), null);
  assert.equal(dk.parseInviteData('[]'), null);
  assert.equal(dk.parseInviteData(JSON.stringify({ email: '   ', kind: 'staff' })), null);
  assert.equal(dk.parseInviteData(JSON.stringify({ email: 'user@example.com' })), null);
  assert.equal(dk.parseInviteData(JSON.stringify({ email: 'user@example.com', kind: 'admin' })), null);
  assert.deepEqual(
    dk.parseInviteData(JSON.stringify({ email: '  User@Example.COM ', phone: '(555) 010-0199', kind: 'resident' })),
    { email: 'user@example.com', phone: '5550100199', kind: 'resident' },
  );
  assert.deepEqual(
    dk.parseInviteData(JSON.stringify({ email: 'staff@example.com', kind: 'staff' })),
    { email: 'staff@example.com', phone: '', kind: 'staff' },
  );
});

test('queueEmail stores encrypted body and body_html separately and sendQueued clears both', withDir(async (dir: string) => {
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
    assert.equal(dk.decrypt(store, before!.body), 'Plain secret 12345');
    assert.equal(dk.decrypt(store, before!.body_html!), '<p>HTML secret 12345</p>');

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
      [before!.id],
    );
    assert.deepEqual(after, { status: 'sent', body: null, body_html: null });
  } finally {
    await dropStore(store);
  }
}));
