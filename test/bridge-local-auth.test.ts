// Run with: node --test test/bridge-local-auth.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as dk from '../index.ts';

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8')) as {
      database?: Record<string, unknown>;
    };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-testdb-'));
    try {
      const f = path.join(tmp, 'config.json');
      fs.writeFileSync(f, JSON.stringify({ database: raw.database || {} }), { mode: 0o600 });
      const { database } = dk.loadConfig({ file: f, env: {}, args: [] });
      return dk.connectionSettings(database, database.testName);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

const TEST_DB = testConnection();

async function withTempStore(fn: (store: dk.Store) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-local-auth-'));
  const keyFile = path.join(dir, 'db.key');
  const schema = `test_bla_${crypto.randomBytes(6).toString('hex')}`;
  const store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
  try {
    await fn(store);
  } finally {
    await store.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await dk.closeStore(store);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function seedGateAndBridge(store: dk.Store, gatePhone = '5551234567', deviceId = '0123456789abcdef'): Promise<{ gatePhone: string; deviceId: string }> {
  await dk.run(
    store,
    `INSERT INTO users (username, password_hash, dark, must_change, created_at, created_by, sign_ins)
     VALUES ('alice', 'hash', false, false, NOW(), 'setup', 0)
     ON CONFLICT (username) DO NOTHING`,
  );
  await dk.run(
    store,
    `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at)
     VALUES ($1, 'enc', 'dks', 'enc', 'alice', NOW())`,
    [gatePhone],
  );
  await dk.registerBridgeDevice(store, {
    id: deviceId,
    spkiBase64: Buffer.from('test-spki').toString('base64'),
    name: 'North Gate Bridge',
    owner: 'alice',
    gatePhone,
    boardVariant: 'p4-eth',
    keySource: 'ecdsa_efuse',
    firmware: '1.0.0',
  });
  return { gatePhone, deviceId };
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let res = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) res = (res * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return res;
}

test('SRP6a ESP_NG_3072 verifier is 384 bytes, 1 < v < N, and deterministic', () => {
  const nBytes = Buffer.from(dk.SRP_N_3072_HEX, 'hex');
  assert.equal(nBytes.length, 384);
  assert.equal(dk.SRP_G, 5n);

  const salt = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const v1 = dk.computeSrpVerifier('breakglass', 'TestPass12345678', salt);
  const v2 = dk.computeSrpVerifier('breakglass', 'TestPass12345678', salt);
  assert.equal(v1.length, 384);
  assert.deepEqual(v1, v2);

  const vBig = BigInt(`0x${v1.toString('hex')}`);
  assert.ok(vBig > 1n && vBig < dk.SRP_N_3072, 'verifier must satisfy 1 < v < N');

  // Independent reference calculation matching ESP-IDF esp_srp
  const inner = crypto.createHash('sha512').update('breakglass:TestPass12345678', 'utf8').digest();
  const xHex = crypto.createHash('sha512').update(Buffer.concat([salt, inner])).digest('hex');
  const expected = modPow(5n, BigInt(`0x${xHex}`), dk.SRP_N_3072);
  assert.equal(vBig, expected);

  // Different username or password changes verifier
  const vOtherUser = dk.computeSrpVerifier('other', 'TestPass12345678', salt);
  assert.notDeepEqual(v1, vOtherUser);
});

test('generateBreakGlassCredential & generateLocalAuthGrant produce valid SRP6a credentials', () => {
  const bg = dk.generateBreakGlassCredential();
  assert.equal(bg.username, 'breakglass');
  assert.equal(bg.password.length, 16);
  assert.equal(bg.salt.length, 16);
  assert.equal(bg.verifier.length, 384);
  assert.deepEqual(bg.verifier, dk.computeSrpVerifier(bg.username, bg.password, bg.salt));

  const grant = dk.generateLocalAuthGrant('alice');
  assert.equal(grant.username, 'alice');
  assert.equal(grant.ttlS, 300);
  assert.equal(grant.salt.length, 16);
  assert.equal(grant.verifier.length, 384);
  assert.ok(grant.grantId.length >= 16);
  assert.ok(Date.parse(grant.expiresAt) > Date.now());
  assert.deepEqual(grant.verifier, dk.computeSrpVerifier(grant.username, grant.password, grant.salt));

  assert.equal(dk.generateLocalAuthGrant('alice', 5).ttlS, 30);
  assert.equal(dk.generateLocalAuthGrant('alice', 9999).ttlS, 600);
});

test('DB-6 encrypted round-trip, reveal sets pending_reroll + writes DB-7 audit, and reroll resets', async () => {
  await withTempStore(async (store) => {
    const { gatePhone, deviceId } = await seedGateAndBridge(store);

    const created = await dk.ensureBreakGlassUser(store, deviceId);
    assert.equal(created.deviceId, deviceId);
    assert.equal(created.username, 'breakglass');
    assert.equal(created.generation, 1);
    assert.equal(created.pendingReroll, false);
    assert.equal(created.revealedAt, null);
    assert.equal(created.password.length, 16);

    // Ensure DB stores encrypted password, never plaintext
    const rawRow = await dk.one<{ password_enc: string; salt_hex: string; verifier_hex: string }>(
      store,
      'SELECT password_enc, salt_hex, verifier_hex FROM bridge_local_users WHERE device_id = $1',
      [deviceId],
    );
    assert.ok(rawRow);
    assert.ok(rawRow.password_enc.startsWith('v1:'));
    assert.ok(!rawRow.password_enc.includes(created.password));
    assert.equal(dk.decrypt(store, rawRow.password_enc), created.password);

    // Idempotent ensure returns same credential
    const fetched = await dk.ensureBreakGlassUser(store, deviceId);
    assert.equal(fetched.password, created.password);
    assert.equal(fetched.generation, 1);

    // Reveal marks revealed_at + pending_reroll and writes DB-7 audit
    const revealed = await dk.revealBreakGlassUser(store, deviceId, 'alice', gatePhone);
    assert.equal(revealed.password, created.password);
    assert.equal(revealed.pendingReroll, true);
    assert.ok(revealed.revealedAt !== null);

    const auditAfterReveal = await dk.listBridgeAudit(store, deviceId, 10);
    assert.equal(auditAfterReveal[0]?.action, 'local_user_revealed');
    assert.equal(auditAfterReveal[0]?.actor, 'alice');
    assert.equal(auditAfterReveal[0]?.gatePhone, gatePhone);

    // Reroll increments generation, rotates secret, clears pending_reroll + revealed_at, writes DB-7 audit
    const rerolled = await dk.rerollBreakGlassUser(store, deviceId);
    assert.equal(rerolled.generation, 2);
    assert.equal(rerolled.pendingReroll, false);
    assert.equal(rerolled.revealedAt, null);
    assert.notEqual(rerolled.password, created.password);
    assert.notEqual(rerolled.saltHex, created.saltHex);
    assert.notEqual(rerolled.verifierHex, created.verifierHex);

    const auditAfterReroll = await dk.listBridgeAudit(store, deviceId, 10);
    assert.equal(auditAfterReroll[0]?.action, 'local_user_rotated');
    assert.equal((auditAfterReroll[0]?.detail as { generation?: number } | null)?.generation, 2);
  });
});

test('DB-8 console auth creation, normalization, approval, denial, and expiry', async () => {
  await withTempStore(async (store) => {
    const { deviceId } = await seedGateAndBridge(store);

    // Create + approve (with hyphenated lowercase input normalization)
    const req1 = await dk.createConsoleAuth(store, deviceId, 300);
    assert.match(req1.code, /^[0-9A-HJKMNP-TV-Z]{8}$/);
    assert.equal(req1.status, 'pending');
    assert.equal(req1.approvedBy, null);

    const hyphenated = `${req1.code.slice(0, 4).toLowerCase()}-${req1.code.slice(4).toLowerCase()}`;
    const fetched1 = await dk.getConsoleAuth(store, hyphenated);
    assert.equal(fetched1?.code, req1.code);
    assert.equal(fetched1?.status, 'pending');

    const approved = await dk.approveConsoleAuth(store, hyphenated, 'alice');
    assert.equal(approved.status, 'approved');
    assert.equal(approved.approvedBy, 'alice');

    await assert.rejects(() => dk.denyConsoleAuth(store, req1.code, 'alice'), { status: 409 });

    // Create + deny
    const req2 = await dk.createConsoleAuth(store, deviceId, 300);
    const denied = await dk.denyConsoleAuth(store, req2.code, 'alice');
    assert.equal(denied.status, 'denied');
    assert.equal(denied.approvedBy, 'alice');

    await assert.rejects(() => dk.approveConsoleAuth(store, req2.code, 'alice'), { status: 409 });

    // Expiry handling
    const req3 = await dk.createConsoleAuth(store, deviceId, 300);
    await dk.run(store, `UPDATE bridge_console_auth SET expires_at = NOW() - INTERVAL '5 seconds' WHERE code = $1`, [req3.code]);
    const expired = await dk.getConsoleAuth(store, req3.code);
    assert.equal(expired?.status, 'expired');

    const req4 = await dk.createConsoleAuth(store, deviceId, 300);
    await dk.run(store, `UPDATE bridge_console_auth SET expires_at = NOW() - INTERVAL '5 seconds' WHERE code = $1`, [req4.code]);
    await assert.rejects(() => dk.approveConsoleAuth(store, req4.code, 'alice'), { status: 410 });
  });
});
