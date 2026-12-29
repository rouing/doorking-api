// Run with: node --test test/bridge-ota.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import * as dk from '../index.ts';
import {
  closeStore,
  connectionSettings,
  createCameraRunner,
  loadConfig,
  openStore,
  type Store,
} from '../index.ts';
import { Application } from '../web/app.ts';
import { createBridges } from '../web/bridges.ts';
import type { BridgesDeps } from '../web/bridges/helpers.ts';
import { must } from './helpers/assert.ts';
import {
  BRIDGE_OTA_MAX_BYTES,
  BridgeOtaTokenRegistry,
  BridgeOtaTracker,
  BridgeOtaValidationError,
  BridgeOtaVariantMismatchError,
  assertOtaVariantMatch,
  buildOtaStartPayload,
  clearGithubOtaCache,
  consumeOtaToken,
  createOtaRelease,
  deleteOtaRelease,
  fetchGithubAppBridgeBinary,
  fetchGithubLatestBridgeRelease,
  fetchGithubMergedBridgeBinary,
  getOtaRelease,
  importGithubBridgeRelease,
  isAllowedGithubAssetUrl,
  issueOtaToken,
  listOtaReleases,
  otaArtifactPathFor,
  parseBoardVariant,
  resolveBridgeOtaRelease,
  revokeOtaTokensForDevice,
  validatePqSig,
} from '../src/bridge-ota.ts';

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = loadConfig({ args: [] });
    return connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as {
      database?: Record<string, unknown>;
    };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-testdb-'));
    try {
      const f = path.join(tmp, 'config.json');
      fs.writeFileSync(f, JSON.stringify({ database: raw.database || {} }), { mode: 0o600 });
      const { database } = loadConfig({ file: f, env: {}, args: [] });
      return connectionSettings(database, database.testName);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}
const TEST_DB = testConnection();

async function withTestStore(
  fn: (ctx: { store: Store; mediaDir: string }) => Promise<void>,
): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-bridge-ota-'));
  const schema = `test_ota_${crypto.randomBytes(6).toString('hex')}`;
  const keyFile = path.join(tmpDir, 'db.key');
  const mediaDir = path.join(tmpDir, 'media');
  const store = await openStore({ connection: TEST_DB, keyFile, schema });
  try {
    await fn({ store, mediaDir });
  } finally {
    await store.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await closeStore(store);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('DB-10: parseBoardVariant validates strictly p4-eth | p4-wifi6 | p4-nano', () => {
  assert.equal(parseBoardVariant('p4-eth'), 'p4-eth');
  assert.equal(parseBoardVariant('p4-wifi6'), 'p4-wifi6');
  assert.equal(parseBoardVariant('p4-nano'), 'p4-nano');

  for (const bad of [undefined, null, '', 'esp32-s3', 'p4', 'P4-ETH', 123, {}]) {
    assert.throws(
      () => parseBoardVariant(bad),
      (err: BridgeOtaValidationError) =>
        err instanceof BridgeOtaValidationError &&
        err.status === 400 &&
        err.code === 'BRIDGE_OTA_INVALID_VARIANT' &&
        err.field === 'boardVariant',
    );
  }
});

test('SB-34: assertOtaVariantMatch refuses cross-variant and null/missing with 409 BRIDGE_OTA_VARIANT_MISMATCH', () => {
  assert.doesNotThrow(() => assertOtaVariantMatch('p4-eth', 'p4-eth'));
  assert.doesNotThrow(() => assertOtaVariantMatch('p4-wifi6', 'p4-wifi6'));
  assert.doesNotThrow(() => assertOtaVariantMatch('p4-nano', 'p4-nano'));

  assert.throws(
    () => assertOtaVariantMatch('p4-nano', 'p4-wifi6'),
    (err: BridgeOtaVariantMismatchError) =>
      err instanceof BridgeOtaVariantMismatchError &&
      err.status === 409 &&
      err.code === 'BRIDGE_OTA_VARIANT_MISMATCH' &&
      err.deviceVariant === 'p4-nano' &&
      err.releaseVariant === 'p4-wifi6',
  );

  assert.throws(
    () => assertOtaVariantMatch('p4-eth', 'p4-wifi6'),
    (err: BridgeOtaVariantMismatchError) =>
      err instanceof BridgeOtaVariantMismatchError &&
      err.status === 409 &&
      err.code === 'BRIDGE_OTA_VARIANT_MISMATCH' &&
      err.deviceVariant === 'p4-eth' &&
      err.releaseVariant === 'p4-wifi6',
  );

  assert.throws(
    () => assertOtaVariantMatch('p4-wifi6', 'p4-eth'),
    (err: BridgeOtaVariantMismatchError) =>
      err instanceof BridgeOtaVariantMismatchError &&
      err.status === 409 &&
      err.code === 'BRIDGE_OTA_VARIANT_MISMATCH' &&
      err.deviceVariant === 'p4-wifi6' &&
      err.releaseVariant === 'p4-eth',
  );

  for (const missing of [null, undefined, '']) {
    assert.throws(
      () => assertOtaVariantMatch(missing, 'p4-eth'),
      (err: BridgeOtaVariantMismatchError) =>
        err instanceof BridgeOtaVariantMismatchError &&
        err.status === 409 &&
        err.code === 'BRIDGE_OTA_VARIANT_MISMATCH',
    );
  }
});

test('RC-24 / Round 4 C-1/G-3: buildOtaStartPayload returns exact keys with and without pqSig', () => {
  const sha = 'a'.repeat(64);
  const baseRelease = {
    id: 'rel_1_8_0_eth',
    version: '1.8.0',
    boardVariant: 'p4-eth' as const,
    sha256: sha,
    sizeBytes: 123456,
    pqSig: null,
  };
  const token = 'f'.repeat(64);

  const withoutPq = buildOtaStartPayload(baseRelease, token);
  assert.deepEqual(Object.keys(withoutPq).sort(), [
    'boardVariant',
    'otaToken',
    'releaseId',
    'sha256',
    'size',
    'version',
  ]);
  assert.equal('pqSig' in withoutPq, false);
  assert.deepEqual(withoutPq, {
    releaseId: 'rel_1_8_0_eth',
    version: '1.8.0',
    boardVariant: 'p4-eth',
    sha256: sha,
    size: 123456,
    otaToken: token,
  });

  const pqSig = { alg: 'ML-DSA-65', keyId: 'k1', sigB64: 'AQIDBA==' };
  const withPq = buildOtaStartPayload({ ...baseRelease, boardVariant: 'p4-wifi6', pqSig }, token);
  assert.deepEqual(Object.keys(withPq).sort(), [
    'boardVariant',
    'otaToken',
    'pqSig',
    'releaseId',
    'sha256',
    'size',
    'version',
  ]);
  assert.deepEqual(withPq.pqSig, pqSig);
  assert.equal(withPq.boardVariant, 'p4-wifi6');
});

test('SB-31: otaToken scoping, expiry, single-use, and device revocation', () => {
  let nowMs = 1_700_000_000_000;
  const registry = new BridgeOtaTokenRegistry(() => nowMs);

  const tok1 = registry.issue('dev_aaa', 'rel_1', '555-123-4567');
  assert.match(tok1, /^[0-9a-f]{64}$/);

  // Wrong releaseId is rejected without consuming the token.
  assert.equal(registry.consume(tok1, 'rel_other'), null);
  assert.deepEqual(registry.consume(tok1, 'rel_1'), {
    deviceId: 'dev_aaa',
    releaseId: 'rel_1',
    gatePhone: '5551234567',
  });
  // Single-use: second consume returns null.
  assert.equal(registry.consume(tok1, 'rel_1'), null);

  // Expiry check.
  const tokExp = registry.issue('dev_aaa', 'rel_1', '5551234567', 5_000);
  nowMs += 5_000;
  assert.equal(registry.consume(tokExp, 'rel_1'), null);

  // Device revocation removes only that device's tokens.
  const tokA1 = registry.issue('dev_aaa', 'rel_1');
  const tokA2 = registry.issue('dev_aaa', 'rel_2');
  const tokB1 = registry.issue('dev_bbb', 'rel_1', '5559990000');
  assert.equal(registry.revokeForDevice('dev_aaa'), 2);
  assert.equal(registry.consume(tokA1, 'rel_1'), null);
  assert.equal(registry.consume(tokA2, 'rel_2'), null);
  assert.deepEqual(registry.consume(tokB1, 'rel_1'), {
    deviceId: 'dev_bbb',
    releaseId: 'rel_1',
    gatePhone: '5559990000',
  });

  // Module-level helpers work identically.
  const mTok = issueOtaToken('dev_mod', 'rel_mod', '5550001111');
  assert.match(mTok, /^[0-9a-f]{64}$/);
  assert.equal(consumeOtaToken(mTok, 'wrong_rel'), null);
  assert.deepEqual(consumeOtaToken(mTok, 'rel_mod'), {
    deviceId: 'dev_mod',
    releaseId: 'rel_mod',
    gatePhone: '5550001111',
  });
  assert.equal(consumeOtaToken(mTok, 'rel_mod'), null);

  const mTokRev = issueOtaToken('dev_mod_2', 'rel_mod');
  assert.equal(revokeOtaTokensForDevice('dev_mod_2'), 1);
  assert.equal(consumeOtaToken(mTokRev, 'rel_mod'), null);
});

test('AC-35 / DB-9 / DB-10: artifact path safety, > 4 MiB & validation rejections, DB persistence & variant filtering', async () => {
  // Path traversal & invalid releaseId prevention.
  for (const badId of ['../evil', 'a/b', 'a\\b', '', 'x'.repeat(65), 'rel with space']) {
    assert.throws(
      () => otaArtifactPathFor('/tmp/media', badId),
      (err: BridgeOtaValidationError) =>
        err.status === 400 && err.code === 'BRIDGE_OTA_INVALID_RELEASE_ID',
    );
  }
  const safePath = otaArtifactPathFor('/tmp/media', 'rel_1-8_0');
  assert.equal(safePath, path.resolve('/tmp/media', 'bridge-ota', 'rel_1-8_0.bin'));

  await withTestStore(async ({ store, mediaDir }) => {
    const ethBin = Buffer.from('ESP32-P4-ETH-IMAGE-PAYLOAD');
    const ethSha = crypto.createHash('sha256').update(ethBin).digest('hex');
    const wifiBin = Buffer.from('ESP32-P4-WIFI6-IMAGE-PAYLOAD');
    const pqSig = { alg: 'ML-DSA-65', keyId: 'key-2026', sigB64: 'c2lnbmF0dXJl' };

    // Reject > 4 MiB (4_194_305 bytes) and 0 bytes.
    const tooBig = Buffer.alloc(BRIDGE_OTA_MAX_BYTES + 1, 0xaa);
    await assert.rejects(
      createOtaRelease(store, {
        boardVariant: 'p4-eth',
        version: '1.8.0',
        binary: tooBig,
        uploadedBy: 'admin@example.com',
        mediaDir,
      }),
      (err: BridgeOtaValidationError) =>
        err.status === 400 && err.code === 'BRIDGE_OTA_INVALID_SIZE',
    );
    await assert.rejects(
      createOtaRelease(store, {
        boardVariant: 'p4-eth',
        version: '1.8.0',
        binary: Buffer.alloc(0),
        uploadedBy: 'admin@example.com',
        mediaDir,
      }),
      (err: BridgeOtaValidationError) =>
        err.status === 400 && err.code === 'BRIDGE_OTA_INVALID_SIZE',
    );

    // Reject missing/invalid version and SHA-256 mismatch.
    await assert.rejects(
      createOtaRelease(store, {
        boardVariant: 'p4-eth',
        version: 'x'.repeat(33),
        binary: ethBin,
        uploadedBy: 'admin@example.com',
        mediaDir,
      }),
      (err: BridgeOtaValidationError) =>
        err.status === 400 && err.code === 'BRIDGE_OTA_INVALID_VERSION',
    );
    await assert.rejects(
      createOtaRelease(store, {
        boardVariant: 'p4-eth',
        version: '1.8.0',
        binary: ethBin,
        sha256: '0'.repeat(64),
        uploadedBy: 'admin@example.com',
        mediaDir,
      }),
      (err: BridgeOtaValidationError) =>
        err.status === 400 && err.code === 'BRIDGE_OTA_SHA256_MISMATCH',
    );

    // Reject invalid variant on create.
    await assert.rejects(
      createOtaRelease(store, {
        boardVariant: 'esp32-s3',
        version: '1.8.0',
        binary: ethBin,
        uploadedBy: 'admin@example.com',
        mediaDir,
      }),
      (err: BridgeOtaValidationError) =>
        err.status === 400 && err.code === 'BRIDGE_OTA_INVALID_VARIANT',
    );

    // Reject caller-supplied release IDs (server-generated IDs only).
    await assert.rejects(
      createOtaRelease(store, {
        id: 'rel_caller_supplied',
        boardVariant: 'p4-eth',
        version: '1.8.0',
        binary: ethBin,
        uploadedBy: 'admin@example.com',
        mediaDir,
      }),
      (err: BridgeOtaValidationError) =>
        err.status === 400 && err.code === 'BRIDGE_OTA_INVALID_RELEASE_ID',
    );

    // Create p4-eth and p4-wifi6 releases with server-generated IDs.
    const relEth = await createOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '1.8.0',
      binary: ethBin,
      sha256: ethSha,
      notes: 'Ethernet release',
      uploadedBy: 'admin@example.com',
      mediaDir,
    });
    assert.match(relEth.id, /^ota_[0-9a-f]{32}$/);
    assert.equal(relEth.boardVariant, 'p4-eth');
    assert.equal(relEth.sha256, ethSha);
    assert.equal(relEth.sizeBytes, ethBin.length);
    assert.equal(relEth.pqSig, null);
    assert.equal(relEth.uploadedBy, 'admin@example.com');
    assert.equal(fs.readFileSync(relEth.filePath).equals(ethBin), true);

    const relWifi = await createOtaRelease(store, {
      boardVariant: 'p4-wifi6',
      version: '1.8.0',
      binary: wifiBin,
      pqSig,
      uploadedBy: 'admin@example.com',
      mediaDir,
    });
    assert.equal(relWifi.boardVariant, 'p4-wifi6');
    assert.deepEqual(relWifi.pqSig, pqSig);

    const nanoBin = Buffer.from('ESP32-P4-NANO-BIN-V1');
    const relNano = await createOtaRelease(store, {
      boardVariant: 'p4-nano',
      version: '1.8.0',
      binary: nanoBin,
      uploadedBy: 'admin@example.com',
      mediaDir,
    });
    assert.equal(relNano.boardVariant, 'p4-nano');

    // getOtaRelease & listOtaReleases with ?boardVariant= filter.
    const fetched = await getOtaRelease(store, relEth.id);
    assert.ok(fetched);
    assert.equal(fetched.id, relEth.id);
    assert.equal(await getOtaRelease(store, '../bad'), null);

    const allReleases = await listOtaReleases(store);
    assert.equal(allReleases.length, 3);

    const ethOnly = await listOtaReleases(store, { boardVariant: 'p4-eth' });
    assert.deepEqual(
      ethOnly.map((r) => r.id),
      [relEth.id],
    );

    const wifiOnly = await listOtaReleases(store, { boardVariant: 'p4-wifi6' });
    assert.deepEqual(
      wifiOnly.map((r) => r.id),
      [relWifi.id],
    );

    const nanoOnly = await listOtaReleases(store, { boardVariant: 'p4-nano' });
    assert.deepEqual(
      nanoOnly.map((r) => r.id),
      [relNano.id],
    );

    await assert.rejects(
      listOtaReleases(store, { boardVariant: 'bad-variant' }),
      (err: BridgeOtaValidationError) =>
        err.status === 400 && err.code === 'BRIDGE_OTA_INVALID_VARIANT',
    );

    // Delete release removes row and artifact.
    assert.equal(
      await deleteOtaRelease(store, relEth.id, { gatePhone: null, isServerAdmin: true }),
      true,
    );
    assert.equal(await getOtaRelease(store, relEth.id), null);
    assert.equal(fs.existsSync(relEth.filePath), false);
  });
});

test('DC-25: BridgeOtaTracker tracks starting -> downloading -> verifying -> rebooting -> succeeded / failed / aborted', () => {
  let tick = 1_700_000_000_000;
  const tracker = new BridgeOtaTracker(() => new Date((tick += 1000)));
  const deviceId = '0123456789abcdef';

  assert.equal(tracker.get(deviceId), null);

  const s1 = tracker.markStarting(deviceId, {
    id: 'rel_1',
    version: '1.8.0',
    boardVariant: 'p4-eth',
    sizeBytes: 1000,
  });
  assert.equal(s1.state, 'starting');
  assert.equal(s1.boardVariant, 'p4-eth');
  assert.equal(s1.bytes, 0);
  assert.equal(s1.total, 1000);

  const s2 = tracker.handleProgress(deviceId, {
    releaseId: 'rel_1',
    bytesWritten: 400,
    totalBytes: 1000,
    percent: 40,
  });
  assert.equal(s2.state, 'downloading');
  assert.equal(s2.bytes, 400);
  assert.equal(s2.percent, 40);
  assert.equal(s2.version, '1.8.0');
  assert.equal(s2.boardVariant, 'p4-eth');

  const s3 = tracker.handleProgress(deviceId, {
    releaseId: 'rel_1',
    bytesWritten: 1000,
    totalBytes: 1000,
    percent: 100,
  });
  assert.equal(s3.state, 'verifying');
  assert.equal(s3.percent, 100);

  const s4 = tracker.handleResult(deviceId, {
    releaseId: 'rel_1',
    ok: true,
    restarting: true,
  });
  assert.equal(s4.state, 'rebooting');
  assert.equal(s4.restarting, true);
  assert.equal(s4.error, null);

  const s5 = tracker.markRebooted(deviceId);
  assert.ok(s5);
  assert.equal(s5.state, 'succeeded');
  assert.equal(s5.restarting, false);

  // Failure transition.
  tracker.markStarting(deviceId, {
    id: 'rel_2',
    version: '1.8.1',
    boardVariant: 'p4-eth',
    sizeBytes: 2000,
  });
  const sFail = tracker.handleResult(deviceId, {
    releaseId: 'rel_2',
    ok: false,
    error: 'ota_sha256_mismatch',
  });
  assert.equal(sFail.state, 'failed');
  assert.equal(sFail.error, 'ota_sha256_mismatch');

  // Abort transition via ota_result and markAborted.
  const sAbortFrame = tracker.handleResult(deviceId, {
    releaseId: 'rel_2',
    ok: false,
    error: 'ota_aborted',
  });
  assert.equal(sAbortFrame.state, 'aborted');
  assert.equal(sAbortFrame.error, 'ota_aborted');

  const sAbortManual = tracker.markAborted(deviceId, 'rel_2');
  assert.equal(sAbortManual.state, 'aborted');

  tracker.reset(deviceId);
  assert.equal(tracker.get(deviceId), null);
});

test('G-12: validatePqSig enforces printable ASCII bounds and strict base64 length', () => {
  assert.equal(validatePqSig(undefined), null);
  assert.equal(validatePqSig(null), null);
  assert.deepEqual(validatePqSig({ alg: 'ML-DSA-65', keyId: 'k1', sigB64: 'AQIDBA==' }), {
    alg: 'ML-DSA-65',
    keyId: 'k1',
    sigB64: 'AQIDBA==',
  });

  for (const bad of [
    { alg: 'bad\x01alg', keyId: 'k1', sigB64: 'AQIDBA==' },
    { alg: 'a'.repeat(65), keyId: 'k1', sigB64: 'AQIDBA==' },
    { alg: 'ML-DSA-65', keyId: 'bad\x7fkey', sigB64: 'AQIDBA==' },
    { alg: 'ML-DSA-65', keyId: 'k1', sigB64: 'not_base64!' },
    { alg: 'ML-DSA-65', keyId: 'k1', sigB64: 'ABC' },
    { alg: 'ML-DSA-65', keyId: 'k1', sigB64: 'ABCDE' },
  ]) {
    assert.throws(
      () => validatePqSig(bad),
      (err: BridgeOtaValidationError) =>
        err.status === 400 && err.code === 'BRIDGE_OTA_INVALID_PQ_SIG',
    );
  }
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('No port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

test('G-1 / G-8: GET /api/bridge/v1/ota/:releaseId accepts Authorization: Bearer <otaToken> and rejects query tokens', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-ota-http-'));
  const schema = `test_ota_http_${crypto.randomBytes(6).toString('hex')}`;
  const host = 'ota.example.test';
  const cfgPath = path.join(dir, 'config.json');
  const listenPort = await freePort();
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      server: {
        port: listenPort,
        host: '127.0.0.1',
        publicHost: host,
        trustProxy: false,
      },
      transports: {
        bridge: { enabled: true },
      },
      paths: {
        media: path.join(dir, 'media'),
        logs: path.join(dir, 'logs'),
      },
    }),
    { mode: 0o600 },
  );

  const config = loadConfig({ file: cfgPath, env: {}, args: [] });
  const app = new Application({
    config,
    storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
    cameras: createCameraRunner({}),
    mailer: null,
  });
  await app.start();
  const { store, modules } = app as unknown as {
    store: Store;
    modules: { bridges: ReturnType<typeof createBridges> };
  };
  const port = app.port();

  try {
    const gatePhone = '5550001111';
    const keys = generateDeviceKeyPair();
    await dk.run(
      store,
      `INSERT INTO users (username, password_hash, dark, must_change, created_at, created_by, sign_ins)
       VALUES ($1, 'hash', false, false, now(), 'test', 0)
       ON CONFLICT (username) DO NOTHING`,
      ['admin@example.test'],
    );
    await dk.run(
      store,
      `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, system_family)
       VALUES ($1, 'enc', 'dks', 'enc', 'admin@example.test', NOW(), 'series30')
       ON CONFLICT (phone) DO NOTHING`,
      [gatePhone],
    );
    await dk.registerBridgeDevice(store, {
      id: keys.deviceId,
      spkiBase64: keys.publicKeySpkiBase64,
      name: 'OTA HTTP Test Bridge',
      owner: 'admin@example.test',
      gatePhone,
      boardVariant: 'p4-eth',
      keySource: 'nvs_sw',
      firmware: '1.8.0',
    });

    const bin = Buffer.from('ESP32-P4-OTA-HTTP-INTEGRATION-IMAGE');
    const release = await createOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '1.9.0',
      binary: bin,
      uploadedBy: 'admin@example.test',
      mediaDir: path.join(dir, 'media'),
    });

    const token = modules.bridges.otaTokens.issue(keys.deviceId, release.id, gatePhone);
    const baseUrl = `http://127.0.0.1:${port}/api/bridge/v1/ota/${release.id}`;

    // Query-string fallback must be rejected (G-8).
    const queryRes = await fetch(`${baseUrl}?otaToken=${token}`, {
      headers: { Host: host },
    });
    assert.equal(queryRes.status, 401);

    // W2A1-18: wrong releaseId must NOT burn the token.
    const wrongRelRes = await fetch(
      `http://127.0.0.1:${port}/api/bridge/v1/ota/ota_wrong_release`,
      {
        headers: {
          Host: host,
          Authorization: `Bearer ${token}`,
        },
      },
    );
    assert.equal(wrongRelRes.status, 401);

    // Bearer token must still succeed with the right releaseId (G-1, W2A1-18).
    const okRes = await fetch(baseUrl, {
      headers: {
        Host: host,
        Authorization: `Bearer ${token}`,
      },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('content-type'), 'application/octet-stream');
    assert.equal(okRes.headers.get('content-length'), String(bin.length));
    assert.equal(okRes.headers.get('x-dks-ota-sha256'), release.sha256);
    const body = Buffer.from(await okRes.arrayBuffer());
    assert.equal(body.equals(bin), true);

    // Single-use token is consumed after successful download.
    const replayRes = await fetch(baseUrl, {
      headers: {
        Host: host,
        Authorization: `Bearer ${token}`,
      },
    });
    assert.equal(replayRes.status, 401);

    // W2A1-18: bridge WebSocket disconnect revokes any outstanding otaToken.
    const ws = new WebSocket(`ws://127.0.0.1:${port}${dk.BRIDGE_WS_PATH}`, {
      headers: {
        Host: host,
        Authorization: `DKS-Bridge ${keys.deviceId}`,
      },
    });
    const welcomed = Promise.withResolvers<void>();
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      const msg = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
      if (msg.type === 'challenge') {
        ws.send(
          JSON.stringify({
            type: 'auth',
            v: 1,
            deviceId: keys.deviceId,
            publicKey: keys.publicKeySpkiBase64,
            signature: signAuthPayload({
              privateKey: keys.privateKey,
              host,
              deviceId: keys.deviceId,
              nonce: String(msg.nonce),
            }),
          }),
        );
      } else if (msg.type === 'welcome') {
        welcomed.resolve();
      }
    });
    ws.on('error', (err) => welcomed.reject(err));
    await welcomed.promise;
    const dcToken = modules.bridges.otaTokens.issue(keys.deviceId, release.id, gatePhone);
    const closed = Promise.withResolvers<void>();
    ws.once('close', () => closed.resolve());
    ws.close();
    await closed.promise;
    // Poll for the server-side WS close handler to revoke the token without a fixed sleep.
    for (let i = 0; i < 50 && modules.bridges.otaTokens.size > 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(modules.bridges.otaTokens.consume(dcToken, release.id), null);
  } finally {
    await app.stop();
    await store.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GitHub OTA: isAllowedGithubAssetUrl enforces HTTPS and GitHub hostnames', () => {
  assert.equal(
    isAllowedGithubAssetUrl(
      'https://github.com/rouing/doorking-lora-bridge/releases/download/v1.0.0/ota-manifest.json',
    ),
    true,
  );
  assert.equal(
    isAllowedGithubAssetUrl(
      'https://api.github.com/repos/rouing/doorking-lora-bridge/releases/latest',
    ),
    true,
  );
  assert.equal(
    isAllowedGithubAssetUrl(
      'https://objects.githubusercontent.com/github-production-release-asset/123',
    ),
    true,
  );
  assert.equal(
    isAllowedGithubAssetUrl('https://release-assets.githubusercontent.com/asset.bin'),
    true,
  );

  for (const bad of [
    'http://github.com/rouing/repo/releases/download/v1/ota-manifest.json',
    'https://evil.com/ota-manifest.json',
    'https://evilgithubusercontent.com/ota-manifest.json',
    'https://169.254.169.254/latest/meta-data/',
    'file:///etc/passwd',
    'not-a-url',
    '',
  ]) {
    assert.equal(isAllowedGithubAssetUrl(bad), false, `expected disallowed: ${bad}`);
  }
});

function makeMockGithubFetch(opts: {
  release: Record<string, unknown>;
  assets: Record<string, Buffer | string>;
  onCall?: (url: string) => void;
}): typeof fetch {
  return async (input: string | URL | Request) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    opts.onCall?.(url);
    if (url.includes('/releases/latest') || url.includes('/releases/tags/')) {
      return new Response(JSON.stringify(opts.release), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    for (const [key, payload] of Object.entries(opts.assets)) {
      if (url.endsWith(`/${key}`) || url === key) {
        const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
        return new Response(new Uint8Array(body), {
          status: 200,
          headers: { 'content-length': String(body.length) },
        });
      }
    }
    return new Response('Not Found', { status: 404 });
  };
}

test('GitHub OTA: fetchGithubLatestBridgeRelease parses manifest, caches, refreshes, and marks alreadyImported', async () => {
  clearGithubOtaCache();
  await withTestStore(async ({ store, mediaDir }) => {
    const ethBin = Buffer.from('GITHUB-ETH-BIN-V2');
    const wifiBin = Buffer.from('GITHUB-WIFI-BIN-V2');
    const nanoBin = Buffer.from('GITHUB-NANO-BIN-V2');
    const ethSha = crypto.createHash('sha256').update(ethBin).digest('hex');
    const wifiSha = crypto.createHash('sha256').update(wifiBin).digest('hex');
    const nanoSha = crypto.createHash('sha256').update(nanoBin).digest('hex');
    const pqSig = { alg: 'ML-DSA-65', keyId: 'gh-key-1', sigB64: 'AQIDBA==' };

    const manifest = {
      version: '2.1.0',
      variants: {
        'p4-eth': {
          boardVariant: 'p4-eth',
          ota: 'bridge-p4-eth.bin',
          size: ethBin.length,
          sha256: ethSha,
          pqSig: null,
        },
        'p4-wifi6': {
          boardVariant: 'p4-wifi6',
          ota: 'bridge-p4-wifi6.bin',
          size: wifiBin.length,
          sha256: wifiSha,
          pqSig,
        },
        'p4-nano': {
          boardVariant: 'p4-nano',
          ota: 'bridge-p4-nano.bin',
          size: nanoBin.length,
          sha256: nanoSha,
          pqSig: null,
        },
      },
    };

    const existingEth = await createOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '2.1.0',
      binary: ethBin,
      sha256: ethSha,
      uploadedBy: 'admin@example.test',
      source: 'github',
      mediaDir,
    });

    let apiCalls = 0;
    const mockFetch = makeMockGithubFetch({
      release: {
        tag_name: 'v2.1.0',
        html_url: 'https://github.com/rouing/doorking-lora-bridge/releases/tag/v2.1.0',
        published_at: '2026-12-01T12:00:00Z',
        body: 'Release v2.1.0 notes',
        assets: [
          {
            name: 'ota-manifest.json',
            browser_download_url: 'https://objects.githubusercontent.com/v2.1.0/ota-manifest.json',
          },
        ],
      },
      assets: {
        'ota-manifest.json': JSON.stringify(manifest),
      },
      onCall: (url) => {
        if (url.includes('/releases/latest')) apiCalls++;
      },
    });

    const first = await fetchGithubLatestBridgeRelease(store, { fetchImpl: mockFetch });
    assert.equal(apiCalls, 1);
    assert.equal(first.tag, 'v2.1.0');
    assert.equal(first.version, '2.1.0');
    assert.equal(first.notes, 'Release v2.1.0 notes');
    assert.ok(Array.isArray(first.variants));
    assert.equal(first.variants.length, 3);
    const ethVariant = first.variants.find((v) => v.boardVariant === 'p4-eth');
    const wifiVariant = first.variants.find((v) => v.boardVariant === 'p4-wifi6');
    const nanoVariant = first.variants.find((v) => v.boardVariant === 'p4-nano');
    assert.equal(nanoVariant?.version, '2.1.0');
    assert.equal(nanoVariant?.filename, 'bridge-p4-nano.bin');
    assert.equal(nanoVariant?.alreadyImported, false);
    assert.equal(ethVariant?.version, '2.1.0');
    assert.equal(ethVariant?.filename, 'bridge-p4-eth.bin');
    assert.equal(ethVariant?.alreadyImported, true);
    assert.equal(ethVariant?.releaseId, existingEth.id);
    assert.equal(wifiVariant?.version, '2.1.0');
    assert.equal(wifiVariant?.filename, 'bridge-p4-wifi6.bin');
    assert.equal(wifiVariant?.alreadyImported, false);
    assert.equal(wifiVariant?.releaseId, null);
    assert.deepEqual(wifiVariant?.pqSig, pqSig);

    // Second call uses 5-min cache.
    const second = await fetchGithubLatestBridgeRelease(store, { fetchImpl: mockFetch });
    assert.equal(apiCalls, 1);
    assert.equal(second.version, '2.1.0');

    // refresh: true bypasses cache.
    const refreshed = await fetchGithubLatestBridgeRelease(store, {
      refresh: true,
      fetchImpl: mockFetch,
    });
    assert.equal(apiCalls, 2);
    assert.equal(refreshed.version, '2.1.0');
  });
});

test('GitHub OTA: importGithubBridgeRelease verifies SHA-256 + SHA256SUMS, deduplicates, filters variant, and rejects tampered/disallowed', async () => {
  clearGithubOtaCache();
  await withTestStore(async ({ store, mediaDir }) => {
    const ethBin = Buffer.from('GITHUB-IMPORT-ETH-V3');
    const wifiBin = Buffer.from('GITHUB-IMPORT-WIFI-V3');
    const ethSha = crypto.createHash('sha256').update(ethBin).digest('hex');
    const wifiSha = crypto.createHash('sha256').update(wifiBin).digest('hex');

    const manifest = {
      version: '3.0.0',
      variants: {
        'p4-eth': {
          boardVariant: 'p4-eth',
          ota: 'bridge-p4-eth.bin',
          size: ethBin.length,
          sha256: ethSha,
        },
        'p4-wifi6': {
          boardVariant: 'p4-wifi6',
          ota: 'bridge-p4-wifi6.bin',
          size: wifiBin.length,
          sha256: wifiSha,
        },
      },
    };
    const sha256Sums = `${ethSha}  bridge-p4-eth.bin\n${wifiSha}  bridge-p4-wifi6.bin\n`;

    const baseRelease = {
      tag_name: 'v3.0.0',
      body: 'Release 3.0.0',
      assets: [
        {
          name: 'ota-manifest.json',
          browser_download_url:
            'https://github.com/rouing/doorking-lora-bridge/releases/download/v3.0.0/ota-manifest.json',
        },
        {
          name: 'SHA256SUMS',
          browser_download_url:
            'https://github.com/rouing/doorking-lora-bridge/releases/download/v3.0.0/SHA256SUMS',
        },
        {
          name: 'bridge-p4-eth.bin',
          browser_download_url: 'https://objects.githubusercontent.com/v3.0.0/bridge-p4-eth.bin',
        },
        {
          name: 'bridge-p4-wifi6.bin',
          browser_download_url: 'https://objects.githubusercontent.com/v3.0.0/bridge-p4-wifi6.bin',
        },
      ],
    };

    const goodFetch = makeMockGithubFetch({
      release: baseRelease,
      assets: {
        'ota-manifest.json': JSON.stringify(manifest),
        SHA256SUMS: sha256Sums,
        'bridge-p4-eth.bin': ethBin,
        'bridge-p4-wifi6.bin': wifiBin,
      },
    });

    // Import only p4-eth first.
    const ethOnlyRes = await importGithubBridgeRelease(store, 'admin@example.test', {
      tag: 'v3.0.0',
      boardVariant: 'p4-eth',
      fetchImpl: goodFetch,
      mediaDir,
    });
    assert.equal(ethOnlyRes.tag, 'v3.0.0');
    assert.equal(ethOnlyRes.version, '3.0.0');
    assert.equal(ethOnlyRes.imported.length, 1);
    const ethImported = must(ethOnlyRes.imported[0]);
    assert.equal(ethImported.boardVariant, 'p4-eth');
    assert.equal(ethImported.sha256, ethSha);
    assert.equal(ethOnlyRes.skipped.length, 0);

    // Import all variants: p4-eth is deduplicated into skipped, p4-wifi6 is imported.
    const allRes = await importGithubBridgeRelease(store, 'admin@example.test', {
      fetchImpl: goodFetch,
      mediaDir,
    });
    assert.equal(allRes.imported.length, 1);
    assert.equal(must(allRes.imported[0]).boardVariant, 'p4-wifi6');
    assert.equal(allRes.skipped.length, 1);
    const skipped0 = must(allRes.skipped[0]);
    assert.equal(skipped0.boardVariant, 'p4-eth');
    assert.equal(skipped0.id, ethImported.id);

    // Tampered binary SHA-256 is rejected.
    const tamperedFetch = makeMockGithubFetch({
      release: {
        ...baseRelease,
        tag_name: 'v3.0.1',
      },
      assets: {
        'ota-manifest.json': JSON.stringify({
          version: '3.0.1',
          variants: {
            'p4-eth': {
              boardVariant: 'p4-eth',
              ota: 'bridge-p4-eth.bin',
              size: ethBin.length,
              sha256: 'f'.repeat(64),
            },
          },
        }),
        SHA256SUMS: `${'f'.repeat(64)}  bridge-p4-eth.bin\n`,
        'bridge-p4-eth.bin': ethBin,
      },
    });
    await assert.rejects(
      importGithubBridgeRelease(store, 'admin@example.test', {
        fetchImpl: tamperedFetch,
        mediaDir,
      }),
      (err: BridgeOtaValidationError) =>
        err instanceof BridgeOtaValidationError && err.code === 'BRIDGE_OTA_SHA256_MISMATCH',
    );

    // Non-GitHub asset URL is rejected (SSRF protection).
    const ssrfFetch = makeMockGithubFetch({
      release: {
        tag_name: 'v3.0.2',
        assets: [
          {
            name: 'ota-manifest.json',
            browser_download_url:
              'https://github.com/rouing/doorking-lora-bridge/releases/download/v3.0.2/ota-manifest.json',
          },
          {
            name: 'SHA256SUMS',
            browser_download_url:
              'https://github.com/rouing/doorking-lora-bridge/releases/download/v3.0.2/SHA256SUMS',
          },
          {
            name: 'bridge-p4-eth.bin',
            browser_download_url: 'https://169.254.169.254/bridge-p4-eth.bin',
          },
        ],
      },
      assets: {
        'ota-manifest.json': JSON.stringify({
          version: '3.0.2',
          variants: {
            'p4-eth': {
              boardVariant: 'p4-eth',
              ota: 'bridge-p4-eth.bin',
              size: ethBin.length,
              sha256: '0'.repeat(64),
            },
          },
        }),
        SHA256SUMS: `${'0'.repeat(64)}  bridge-p4-eth.bin\n`,
      },
    });
    await assert.rejects(
      importGithubBridgeRelease(store, 'admin@example.test', { fetchImpl: ssrfFetch, mediaDir }),
      (err: BridgeOtaValidationError) =>
        err instanceof BridgeOtaValidationError && err.code === 'BRIDGE_OTA_DISALLOWED_URL',
    );
  });
});

test('GitHub OTA: fetchGithubMergedBridgeBinary verifies SHA256SUMS and rejects mismatches, missing assets, and invalid variants', async () => {
  const ethMerged = Buffer.from('ESP32-P4-ETH-MERGED-FLASH-IMAGE');
  const ethSha = crypto.createHash('sha256').update(ethMerged).digest('hex');
  const wifiMerged = Buffer.from('ESP32-P4-WIFI6-MERGED-FLASH-IMAGE');
  const wifiSha = crypto.createHash('sha256').update(wifiMerged).digest('hex');

  // 1. Valid SHA256SUMS match (with leading ./ and * prefixes)
  const goodFetch = makeMockGithubFetch({
    release: {
      tag_name: 'v2.4.0',
      assets: [
        {
          name: 'SHA256SUMS',
          browser_download_url:
            'https://github.com/rouing/doorking-lora-bridge/releases/download/v2.4.0/SHA256SUMS',
        },
        {
          name: 'dks-bridge-p4-eth-merged.bin',
          browser_download_url:
            'https://objects.githubusercontent.com/v2.4.0/dks-bridge-p4-eth-merged.bin',
        },
        {
          name: 'dks-bridge-p4-wifi6-merged.bin',
          browser_download_url:
            'https://objects.githubusercontent.com/v2.4.0/dks-bridge-p4-wifi6-merged.bin',
        },
      ],
    },
    assets: {
      SHA256SUMS: `${ethSha}  ./dks-bridge-p4-eth-merged.bin\n${wifiSha} *dks-bridge-p4-wifi6-merged.bin\n`,
      'dks-bridge-p4-eth-merged.bin': ethMerged,
      'dks-bridge-p4-wifi6-merged.bin': wifiMerged,
    },
  });

  const ethRes = await fetchGithubMergedBridgeBinary({ variant: 'p4-eth', fetchImpl: goodFetch });
  assert.equal(ethRes.version, '2.4.0');
  assert.equal(ethRes.tag, 'v2.4.0');
  assert.equal(ethRes.variant, 'p4-eth');
  assert.equal(ethRes.filename, 'dks-bridge-p4-eth-merged.bin');
  assert.equal(ethRes.sha256, ethSha);
  assert.equal(ethRes.bytes.equals(ethMerged), true);

  const wifiRes = await fetchGithubMergedBridgeBinary({
    variant: 'p4-wifi6',
    tag: 'v2.4.0',
    fetchImpl: goodFetch,
  });
  assert.equal(wifiRes.sha256, wifiSha);
  assert.equal(wifiRes.bytes.equals(wifiMerged), true);

  // 2. Checksum mismatch rejected
  const mismatchFetch = makeMockGithubFetch({
    release: {
      tag_name: 'v2.4.0',
      assets: [
        {
          name: 'SHA256SUMS',
          browser_download_url:
            'https://github.com/rouing/doorking-lora-bridge/releases/download/v2.4.0/SHA256SUMS',
        },
        {
          name: 'dks-bridge-p4-eth-merged.bin',
          browser_download_url:
            'https://objects.githubusercontent.com/v2.4.0/dks-bridge-p4-eth-merged.bin',
        },
      ],
    },
    assets: {
      SHA256SUMS: `${'0'.repeat(64)}  dks-bridge-p4-eth-merged.bin\n`,
      'dks-bridge-p4-eth-merged.bin': ethMerged,
    },
  });
  await assert.rejects(
    fetchGithubMergedBridgeBinary({ variant: 'p4-eth', fetchImpl: mismatchFetch }),
    (err: BridgeOtaValidationError) =>
      err instanceof BridgeOtaValidationError && err.code === 'BRIDGE_OTA_CHECKSUM_MISMATCH',
  );

  // 3. Missing checksum entry in SHA256SUMS rejected
  const missingSumEntryFetch = makeMockGithubFetch({
    release: {
      tag_name: 'v2.4.0',
      assets: [
        {
          name: 'SHA256SUMS',
          browser_download_url:
            'https://github.com/rouing/doorking-lora-bridge/releases/download/v2.4.0/SHA256SUMS',
        },
        {
          name: 'dks-bridge-p4-eth-merged.bin',
          browser_download_url:
            'https://objects.githubusercontent.com/v2.4.0/dks-bridge-p4-eth-merged.bin',
        },
      ],
    },
    assets: {
      SHA256SUMS: `${wifiSha}  dks-bridge-p4-wifi6-merged.bin\n`,
      'dks-bridge-p4-eth-merged.bin': ethMerged,
    },
  });
  await assert.rejects(
    fetchGithubMergedBridgeBinary({ variant: 'p4-eth', fetchImpl: missingSumEntryFetch }),
    (err: BridgeOtaValidationError) =>
      err instanceof BridgeOtaValidationError && err.code === 'BRIDGE_OTA_CHECKSUM_MISSING',
  );

  // 4. Missing asset rejected
  const missingAssetFetch = makeMockGithubFetch({
    release: {
      tag_name: 'v2.4.0',
      assets: [
        {
          name: 'SHA256SUMS',
          browser_download_url:
            'https://github.com/rouing/doorking-lora-bridge/releases/download/v2.4.0/SHA256SUMS',
        },
      ],
    },
    assets: {
      SHA256SUMS: `${ethSha}  dks-bridge-p4-eth-merged.bin\n`,
    },
  });
  await assert.rejects(
    fetchGithubMergedBridgeBinary({ variant: 'p4-nano', fetchImpl: missingAssetFetch }),
    (err: BridgeOtaValidationError) =>
      err instanceof BridgeOtaValidationError && err.code === 'BRIDGE_OTA_MISSING_ASSET',
  );

  // 5. Invalid variant rejected
  await assert.rejects(
    fetchGithubMergedBridgeBinary({ variant: 'esp32-s3' as never, fetchImpl: goodFetch }),
    (err: BridgeOtaValidationError) =>
      err instanceof BridgeOtaValidationError && err.code === 'BRIDGE_OTA_INVALID_VARIANT',
  );
});

test('GitHub OTA: fetchGithubAppBridgeBinary verifies SHA256SUMS and rejects mismatches, missing assets, and invalid variants', async () => {
  const ethApp = Buffer.from('ESP32-P4-ETH-APP-ONLY-IMAGE');
  const ethSha = crypto.createHash('sha256').update(ethApp).digest('hex');
  const nanoApp = Buffer.from('ESP32-P4-NANO-APP-ONLY-IMAGE');
  const nanoSha = crypto.createHash('sha256').update(nanoApp).digest('hex');

  // 1. Valid SHA256SUMS match (latest and explicit version)
  const goodFetch = makeMockGithubFetch({
    release: {
      tag_name: 'v2.5.0',
      assets: [
        {
          name: 'SHA256SUMS',
          browser_download_url:
            'https://github.com/rouing/doorking-lora-bridge/releases/download/v2.5.0/SHA256SUMS',
        },
        {
          name: 'dks-bridge-p4-eth.bin',
          browser_download_url:
            'https://objects.githubusercontent.com/v2.5.0/dks-bridge-p4-eth.bin',
        },
        {
          name: 'dks-bridge-p4-nano.bin',
          browser_download_url:
            'https://objects.githubusercontent.com/v2.5.0/dks-bridge-p4-nano.bin',
        },
      ],
    },
    assets: {
      SHA256SUMS: `${ethSha}  ./dks-bridge-p4-eth.bin\n${nanoSha} *dks-bridge-p4-nano.bin\n`,
      'dks-bridge-p4-eth.bin': ethApp,
      'dks-bridge-p4-nano.bin': nanoApp,
    },
  });

  const ethRes = await fetchGithubAppBridgeBinary('p4-eth', undefined, { fetchImpl: goodFetch });
  assert.equal(ethRes.version, '2.5.0');
  assert.equal(ethRes.boardVariant, 'p4-eth');
  assert.equal(ethRes.filename, 'dks-bridge-p4-eth.bin');
  assert.equal(ethRes.sha256, ethSha);
  assert.equal(ethRes.bytes.equals(ethApp), true);

  const nanoRes = await fetchGithubAppBridgeBinary('p4-nano', '2.5.0', { fetchImpl: goodFetch });
  assert.equal(nanoRes.version, '2.5.0');
  assert.equal(nanoRes.boardVariant, 'p4-nano');
  assert.equal(nanoRes.filename, 'dks-bridge-p4-nano.bin');
  assert.equal(nanoRes.sha256, nanoSha);
  assert.equal(nanoRes.bytes.equals(nanoApp), true);

  // 2. Checksum mismatch rejected
  const mismatchFetch = makeMockGithubFetch({
    release: {
      tag_name: 'v2.5.0',
      assets: [
        {
          name: 'SHA256SUMS',
          browser_download_url:
            'https://github.com/rouing/doorking-lora-bridge/releases/download/v2.5.0/SHA256SUMS',
        },
        {
          name: 'dks-bridge-p4-eth.bin',
          browser_download_url:
            'https://objects.githubusercontent.com/v2.5.0/dks-bridge-p4-eth.bin',
        },
      ],
    },
    assets: {
      SHA256SUMS: `${'0'.repeat(64)}  dks-bridge-p4-eth.bin\n`,
      'dks-bridge-p4-eth.bin': ethApp,
    },
  });
  await assert.rejects(
    fetchGithubAppBridgeBinary('p4-eth', undefined, { fetchImpl: mismatchFetch }),
    (err: BridgeOtaValidationError) =>
      err instanceof BridgeOtaValidationError && err.code === 'BRIDGE_OTA_CHECKSUM_MISMATCH',
  );

  // 3. Invalid variant rejected
  await assert.rejects(
    fetchGithubAppBridgeBinary('esp32-s3' as never, undefined, { fetchImpl: goodFetch }),
    (err: BridgeOtaValidationError) =>
      err instanceof BridgeOtaValidationError && err.code === 'BRIDGE_OTA_INVALID_VARIANT',
  );
});

function generateDeviceKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  return {
    deviceId: dk.deviceIdOf(spkiDer),
    publicKeySpkiBase64: spkiDer.toString('base64'),
    privateKey,
  };
}

function signAuthPayload(opts: {
  privateKey: crypto.KeyObject;
  host: string;
  deviceId: string;
  nonce: string;
}): string {
  const input = Buffer.from(dk.authSigningInput(opts.host, opts.deviceId, opts.nonce), 'utf8');
  return crypto.sign('sha256', input, opts.privateKey).toString('base64');
}

test('bridge console ota_request: protocol schema, resolveBridgeOtaRelease, and WebSocket flow (latest, specific version, unknown version, busy/rate-limit)', async () => {
  // 1. Protocol schema validation
  assert.deepEqual(
    dk.parseDeviceMessage(JSON.stringify({ type: 'ota_request', version: 'latest' })),
    {
      kind: 'ota_request',
      msg: { type: 'ota_request', version: 'latest' },
    },
  );
  assert.deepEqual(
    dk.parseDeviceMessage(JSON.stringify({ type: 'ota_request', version: 'v1.15.0' })),
    {
      kind: 'ota_request',
      msg: { type: 'ota_request', version: 'v1.15.0' },
    },
  );
  assert.equal(
    dk.parseDeviceMessage(JSON.stringify({ type: 'ota_request', version: '' })).kind,
    'invalid',
  );
  assert.equal(
    dk.parseDeviceMessage(JSON.stringify({ type: 'ota_request', version: 'x'.repeat(33) })).kind,
    'invalid',
  );
  assert.equal(
    dk.parseDeviceMessage(JSON.stringify({ type: 'ota_request', version: 'latest', extra: 1 }))
      .kind,
    'invalid',
  );

  clearGithubOtaCache();
  await withTestStore(async ({ store, mediaDir }) => {
    const bin114 = Buffer.from('ESP32-P4-ETH-V1.14.0');
    const bin115 = Buffer.from('ESP32-P4-ETH-V1.15.0');
    const bin116 = Buffer.from('ESP32-P4-ETH-V1.16.0');
    const sha115 = crypto.createHash('sha256').update(bin115).digest('hex');
    const sha116 = crypto.createHash('sha256').update(bin116).digest('hex');

    // Seed 1.14.0 in DB as fallback for 'latest' when GitHub is unreachable
    const dbRel114 = await createOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '1.14.0',
      binary: bin114,
      uploadedBy: 'admin@example.test',
      mediaDir,
    });

    // GitHub unreachable fallback for 'latest'
    const failingFetch = (async () =>
      new Response('Service Unavailable', { status: 503 })) as typeof fetch;
    const fallbackLatest = await resolveBridgeOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: 'latest',
      mediaDir,
      fetchImpl: failingFetch,
    });
    assert.equal(fallbackLatest?.id, dbRel114.id);

    // Mock GitHub serving /releases/latest (v1.16.0) and /releases/tags/v1.15.0 (v1.15.0)
    const githubFetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v1.16.0',
            assets: [
              {
                name: 'ota-manifest.json',
                browser_download_url:
                  'https://objects.githubusercontent.com/v1.16.0/ota-manifest.json',
              },
              {
                name: 'SHA256SUMS',
                browser_download_url: 'https://objects.githubusercontent.com/v1.16.0/SHA256SUMS',
              },
              {
                name: 'bridge-p4-eth.bin',
                browser_download_url:
                  'https://objects.githubusercontent.com/v1.16.0/bridge-p4-eth.bin',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/releases/tags/v1.15.0')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v1.15.0',
            assets: [
              {
                name: 'ota-manifest.json',
                browser_download_url:
                  'https://objects.githubusercontent.com/v1.15.0/ota-manifest.json',
              },
              {
                name: 'SHA256SUMS',
                browser_download_url: 'https://objects.githubusercontent.com/v1.15.0/SHA256SUMS',
              },
              {
                name: 'bridge-p4-eth.bin',
                browser_download_url:
                  'https://objects.githubusercontent.com/v1.15.0/bridge-p4-eth.bin',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1.16.0/ota-manifest.json')) {
        return new Response(
          JSON.stringify({
            version: '1.16.0',
            variants: {
              'p4-eth': {
                boardVariant: 'p4-eth',
                ota: 'bridge-p4-eth.bin',
                size: bin116.length,
                sha256: sha116,
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1.16.0/SHA256SUMS')) {
        const sums = Buffer.from(`${sha116}  bridge-p4-eth.bin\n`, 'utf8');
        return new Response(new Uint8Array(sums), {
          status: 200,
          headers: { 'content-length': String(sums.length) },
        });
      }
      if (url.endsWith('/v1.16.0/bridge-p4-eth.bin')) {
        return new Response(new Uint8Array(bin116), {
          status: 200,
          headers: { 'content-length': String(bin116.length) },
        });
      }
      if (url.endsWith('/v1.15.0/ota-manifest.json')) {
        return new Response(
          JSON.stringify({
            version: '1.15.0',
            variants: {
              'p4-eth': {
                boardVariant: 'p4-eth',
                ota: 'bridge-p4-eth.bin',
                size: bin115.length,
                sha256: sha115,
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1.15.0/SHA256SUMS')) {
        const sums = Buffer.from(`${sha115}  bridge-p4-eth.bin\n`, 'utf8');
        return new Response(new Uint8Array(sums), {
          status: 200,
          headers: { 'content-length': String(sums.length) },
        });
      }
      if (url.endsWith('/v1.15.0/bridge-p4-eth.bin')) {
        return new Response(new Uint8Array(bin115), {
          status: 200,
          headers: { 'content-length': String(bin115.length) },
        });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    // Precedence (A2-05, A3-01): active global row beats GitHub fetch for 'latest'.
    const localPreferred = await resolveBridgeOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: 'latest',
      mediaDir,
      fetchImpl: githubFetch,
    });
    assert.equal(localPreferred?.id, dbRel114.id);

    // Unknown version returns null
    const unknownRes = await resolveBridgeOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '99.99.99',
      mediaDir,
      fetchImpl: githubFetch,
    });
    assert.equal(unknownRes, null);

    // WebSocket integration tests
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-ota-ws-cfg-'));
    const cfgPath = path.join(cfgDir, 'config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        server: { publicHost: 'hub.example.com' },
        transports: { bridge: { enabled: true } },
      }),
      { mode: 0o600 },
    );
    const bridgeLinks = dk.createBridgeLinks();
    const config = dk.loadConfig({ file: cfgPath, env: {}, args: [] });

    const bridges = createBridges({
      bridgeLinks,
      config,
      gateAlert: async () => {},
      logged: () => () => {},
      PUBLIC_HOST: 'hub.example.com',
      ROOT: mediaDir,
      store,
      isPublicHost: (host: string) => host === 'hub.example.com',
      otaFetch: githubFetch,
      withBridgeLock: async <T>(_deviceId: string, fn: () => Promise<T>): Promise<T> => fn(),
    } as unknown as BridgesDeps);

    const server = http.createServer();
    server.on('upgrade', (req, socket, head) => {
      void bridges.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    async function registerDevice(
      keys: ReturnType<typeof generateDeviceKeyPair>,
      gatePhone: string,
    ) {
      await dk.run(
        store,
        `INSERT INTO users (username, password_hash, dark, must_change, created_at, created_by, sign_ins)
         VALUES ($1, 'hash', false, false, now(), 'test', 0)
         ON CONFLICT (username) DO NOTHING`,
        ['admin@example.test'],
      );
      await dk.run(
        store,
        `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, system_family)
         VALUES ($1, 'enc', 'dks', 'enc', 'admin@example.test', NOW(), 'series30')
         ON CONFLICT (phone) DO NOTHING`,
        [gatePhone],
      );
      await dk.registerBridgeDevice(store, {
        id: keys.deviceId,
        spkiBase64: keys.publicKeySpkiBase64,
        name: `Bridge ${keys.deviceId.slice(0, 4)}`,
        owner: 'admin@example.test',
        gatePhone,
        boardVariant: 'p4-eth',
        keySource: 'nvs_sw',
        firmware: '1.14.0',
      });
    }

    async function connectBridge(keys: ReturnType<typeof generateDeviceKeyPair>): Promise<{
      ws: WebSocket;
      nextMsg: () => Promise<Record<string, unknown>>;
    }> {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${dk.BRIDGE_WS_PATH}`, {
        headers: {
          Host: 'hub.example.com',
          Authorization: `DKS-Bridge ${keys.deviceId}`,
        },
      });
      const queue: Record<string, unknown>[] = [];
      const waiters: Array<(msg: Record<string, unknown>) => void> = [];
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const buf = Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data);
        const msg = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
        const waiter = waiters.shift();
        if (waiter) waiter(msg);
        else queue.push(msg);
      });
      const nextMsg = () =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const queued = queue.shift();
          if (queued) {
            resolve(queued);
            return;
          }
          const timer = setTimeout(
            () => reject(new Error('Timed out waiting for WS message')),
            5000,
          );
          waiters.push((msg) => {
            clearTimeout(timer);
            resolve(msg);
          });
        });

      const challenge = await nextMsg();
      assert.equal(challenge.type, 'challenge');
      ws.send(
        JSON.stringify({
          type: 'auth',
          v: 1,
          deviceId: keys.deviceId,
          publicKey: keys.publicKeySpkiBase64,
          signature: signAuthPayload({
            privateKey: keys.privateKey,
            host: 'hub.example.com',
            deviceId: keys.deviceId,
            nonce: challenge.nonce as string,
          }),
        }),
      );
      const welcome = await nextMsg();
      assert.equal(welcome.type, 'welcome');

      ws.send(
        JSON.stringify({
          type: 'hello',
          protocol: 1,
          firmware: '1.14.0',
          board: 'ESP32-P4-ETH',
          boardVariant: 'p4-eth',
          chipRev: '1',
          keySource: 'nvs_sw',
          link: 'ethernet',
          serialReady: true,
          serialBaud: 9600,
          linked: true,
          localUserGen: 0,
          features: ['ota'],
        }),
      );
      // Wait for hello to be processed by BridgeLinks
      for (
        let i = 0;
        i < 40 && !bridgeLinks.statusOf(keys.deviceId)?.features.includes('ota');
        i++
      ) {
        await new Promise((r) => setTimeout(r, 15));
      }
      return { ws, nextMsg };
    }

    try {
      // Quarantine the seeded 1.14.0 row so step (2) yields no active global release and 'latest' fresh-imports 1.16.0 from GitHub.
      await dk.run(store, 'UPDATE bridge_ota_releases SET quarantined_at = now() WHERE id = $1', [
        dbRel114.id,
      ]);

      // Case A: 'latest' auto-pulls 1.16.0 from GitHub, sends ack + ota_start, writes audit log, and rate-limits repeat
      const keysA = generateDeviceKeyPair();
      await registerDevice(keysA, '5551110001');
      const connA = await connectBridge(keysA);

      connA.ws.send(JSON.stringify({ type: 'ota_request', version: 'latest' }));
      const ackA = await connA.nextMsg();
      assert.equal(ackA.type, 'ota_request_ack');
      assert.equal(ackA.ok, true);
      assert.equal(ackA.version, '1.16.0');
      assert.ok(typeof ackA.releaseId === 'string' && ackA.releaseId.length > 0);

      const adminCmdA = await connA.nextMsg();
      assert.equal(adminCmdA.type, 'admin');
      assert.equal(adminCmdA.op, 'ota_start');
      assert.equal(adminCmdA.releaseId, ackA.releaseId);
      assert.equal(adminCmdA.version, '1.16.0');
      assert.equal(adminCmdA.boardVariant, 'p4-eth');
      assert.equal(adminCmdA.sha256, sha116);
      assert.match(String(adminCmdA.otaToken), /^[0-9a-f]{64}$/);
      assert.equal(bridges.otaTracker.get(keysA.deviceId)?.state, 'starting');

      connA.ws.send(
        JSON.stringify({
          type: 'admin_result',
          id: adminCmdA.id,
          ok: true,
          accepted: true,
          releaseId: ackA.releaseId,
        }),
      );

      // Wait briefly for audit log write
      let auditEntries: Awaited<ReturnType<typeof dk.listBridgeAudit>> = [];
      for (let i = 0; i < 40; i++) {
        auditEntries = await dk.listBridgeAudit(store, keysA.deviceId);
        if (auditEntries.length > 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(auditEntries.length, 1);
      const audit0 = must(auditEntries[0]);
      assert.equal(audit0.action, 'ota_start');
      assert.equal(audit0.actor, 'bridge_console');
      assert.equal(audit0.detail?.version, '1.16.0');

      // Immediate second request hits per-device 10s rate limit
      connA.ws.send(JSON.stringify({ type: 'ota_request', version: 'latest' }));
      const rateAck = await connA.nextMsg();
      assert.deepEqual(rateAck, { type: 'ota_request_ack', ok: false, error: 'rate_limited' });
      connA.ws.terminate();

      // Case B: specific version 'v1.15.0' auto-pulls tag v1.15.0 from GitHub
      const keysB = generateDeviceKeyPair();
      await registerDevice(keysB, '5551110002');
      const connB = await connectBridge(keysB);

      connB.ws.send(JSON.stringify({ type: 'ota_request', version: 'v1.15.0' }));
      const ackB = await connB.nextMsg();
      assert.equal(ackB.type, 'ota_request_ack');
      assert.equal(ackB.ok, true);
      assert.equal(ackB.version, '1.15.0');
      const adminCmdB = await connB.nextMsg();
      assert.equal(adminCmdB.type, 'admin');
      assert.equal(adminCmdB.op, 'ota_start');
      assert.equal(adminCmdB.sha256, sha115);
      connB.ws.send(
        JSON.stringify({
          type: 'admin_result',
          id: adminCmdB.id,
          ok: true,
          accepted: true,
          releaseId: ackB.releaseId,
        }),
      );
      connB.ws.terminate();

      // Case C: unknown version returns release_not_found
      const keysC = generateDeviceKeyPair();
      await registerDevice(keysC, '5551110003');
      const connC = await connectBridge(keysC);
      connC.ws.send(JSON.stringify({ type: 'ota_request', version: '99.99.99' }));
      const ackC = await connC.nextMsg();
      assert.deepEqual(ackC, { type: 'ota_request_ack', ok: false, error: 'release_not_found' });
      connC.ws.terminate();

      // Case D: busy when OTA is already in progress
      const keysD = generateDeviceKeyPair();
      await registerDevice(keysD, '5551110004');
      const connD = await connectBridge(keysD);
      bridges.otaTracker.markStarting(keysD.deviceId, dbRel114);
      connD.ws.send(JSON.stringify({ type: 'ota_request', version: '1.14.0' }));
      const ackD = await connD.nextMsg();
      assert.deepEqual(ackD, { type: 'ota_request_ack', ok: false, error: 'busy' });
      connD.ws.terminate();
    } finally {
      bridges.closeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(cfgDir, { recursive: true, force: true });
    }
  });
});

test('GitHub OTA: private repo token authenticates API + asset.url, follows 302 without Authorization, and rejects disallowed redirect host', async () => {
  const prevToken = process.env.BRIDGE_OTA_GITHUB_TOKEN;
  process.env.BRIDGE_OTA_GITHUB_TOKEN = 'ghp_test_private_token';
  clearGithubOtaCache();

  try {
    await withTestStore(async ({ store, mediaDir }) => {
      const ethBin = Buffer.from('PRIVATE-GITHUB-ETH-BIN-V4');
      const ethSha = crypto.createHash('sha256').update(ethBin).digest('hex');
      const manifest = {
        version: '4.0.0',
        variants: {
          'p4-eth': {
            boardVariant: 'p4-eth',
            ota: 'bridge-p4-eth.bin',
            size: ethBin.length,
            sha256: ethSha,
          },
        },
      };

      const releasePayload = {
        tag_name: 'v4.0.0',
        assets: [
          {
            name: 'ota-manifest.json',
            url: 'https://api.github.com/repos/rouing/doorking-lora-bridge/releases/assets/101',
            browser_download_url:
              'https://github.com/rouing/doorking-lora-bridge/releases/download/v4.0.0/ota-manifest.json',
          },
          {
            name: 'SHA256SUMS',
            url: 'https://api.github.com/repos/rouing/doorking-lora-bridge/releases/assets/103',
            browser_download_url:
              'https://github.com/rouing/doorking-lora-bridge/releases/download/v4.0.0/SHA256SUMS',
          },
          {
            name: 'bridge-p4-eth.bin',
            url: 'https://api.github.com/repos/rouing/doorking-lora-bridge/releases/assets/102',
            browser_download_url:
              'https://github.com/rouing/doorking-lora-bridge/releases/download/v4.0.0/bridge-p4-eth.bin',
          },
        ],
      };

      const calls: Array<{ url: string; headers: Headers; redirect: RequestInit['redirect'] }> = [];
      const privateFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        calls.push({ url, headers, redirect: init?.redirect });

        if (url.includes('/releases/latest')) {
          assert.equal(headers.get('authorization'), 'Bearer ghp_test_private_token');
          return new Response(JSON.stringify(releasePayload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (
          url === 'https://api.github.com/repos/rouing/doorking-lora-bridge/releases/assets/101'
        ) {
          assert.equal(headers.get('accept'), 'application/octet-stream');
          assert.equal(headers.get('authorization'), 'Bearer ghp_test_private_token');
          assert.equal(init?.redirect, 'manual');
          return new Response(null, {
            status: 302,
            headers: {
              location: 'https://objects.githubusercontent.com/private/v4.0.0/ota-manifest.json',
            },
          });
        }
        if (url === 'https://objects.githubusercontent.com/private/v4.0.0/ota-manifest.json') {
          assert.equal(headers.has('authorization'), false);
          const body = Buffer.from(JSON.stringify(manifest), 'utf8');
          return new Response(new Uint8Array(body), {
            status: 200,
            headers: { 'content-length': String(body.length) },
          });
        }
        if (
          url === 'https://api.github.com/repos/rouing/doorking-lora-bridge/releases/assets/102'
        ) {
          assert.equal(headers.get('accept'), 'application/octet-stream');
          assert.equal(headers.get('authorization'), 'Bearer ghp_test_private_token');
          assert.equal(init?.redirect, 'manual');
          return new Response(null, {
            status: 302,
            headers: {
              location: 'https://objects.githubusercontent.com/private/v4.0.0/bridge-p4-eth.bin',
            },
          });
        }
        if (
          url === 'https://api.github.com/repos/rouing/doorking-lora-bridge/releases/assets/103'
        ) {
          assert.equal(headers.get('accept'), 'application/octet-stream');
          assert.equal(headers.get('authorization'), 'Bearer ghp_test_private_token');
          assert.equal(init?.redirect, 'manual');
          return new Response(null, {
            status: 302,
            headers: {
              location: 'https://objects.githubusercontent.com/private/v4.0.0/SHA256SUMS',
            },
          });
        }
        if (url === 'https://objects.githubusercontent.com/private/v4.0.0/SHA256SUMS') {
          assert.equal(headers.has('authorization'), false);
          const body = Buffer.from(`${ethSha}  bridge-p4-eth.bin\n`, 'utf8');
          return new Response(new Uint8Array(body), {
            status: 200,
            headers: { 'content-length': String(body.length) },
          });
        }
        if (url === 'https://objects.githubusercontent.com/private/v4.0.0/bridge-p4-eth.bin') {
          assert.equal(headers.has('authorization'), false);
          return new Response(new Uint8Array(ethBin), {
            status: 200,
            headers: { 'content-length': String(ethBin.length) },
          });
        }
        return new Response('Not Found', { status: 404 });
      }) as typeof fetch;

      const latest = await fetchGithubLatestBridgeRelease(store, {
        refresh: true,
        fetchImpl: privateFetch,
      });
      assert.equal(latest.tag, 'v4.0.0');
      assert.equal(latest.version, '4.0.0');
      assert.equal(latest.variants.length, 1);
      assert.equal(must(latest.variants[0]).sha256, ethSha);

      const imported = await importGithubBridgeRelease(store, 'admin@example.test', {
        fetchImpl: privateFetch,
        mediaDir,
      });
      assert.equal(imported.version, '4.0.0');
      assert.equal(imported.imported.length, 1);
      const imp0 = must(imported.imported[0]);
      assert.equal(imp0.boardVariant, 'p4-eth');
      assert.equal(imp0.sha256, ethSha);

      // Verify 302 Location pointing to a disallowed host is rejected.
      const disallowedRedirectFetch = (async (input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/releases/latest')) {
          return new Response(JSON.stringify(releasePayload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (
          url === 'https://api.github.com/repos/rouing/doorking-lora-bridge/releases/assets/101'
        ) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example.com/ota-manifest.json' },
          });
        }
        return new Response('Not Found', { status: 404 });
      }) as typeof fetch;

      await assert.rejects(
        fetchGithubLatestBridgeRelease(store, {
          refresh: true,
          fetchImpl: disallowedRedirectFetch,
        }),
        (err: BridgeOtaValidationError) =>
          err instanceof BridgeOtaValidationError && err.code === 'BRIDGE_OTA_DISALLOWED_URL',
      );
      await assert.rejects(
        importGithubBridgeRelease(store, 'admin@example.test', {
          fetchImpl: disallowedRedirectFetch,
          mediaDir,
        }),
        (err: BridgeOtaValidationError) =>
          err instanceof BridgeOtaValidationError && err.code === 'BRIDGE_OTA_DISALLOWED_URL',
      );
    });
  } finally {
    if (prevToken === undefined) {
      delete process.env.BRIDGE_OTA_GITHUB_TOKEN;
    } else {
      process.env.BRIDGE_OTA_GITHUB_TOKEN = prevToken;
    }
    clearGithubOtaCache();
  }
});

test('W2A1-19: gate-scoped deleteOtaRelease denies server admins deleting global or other gate releases', async () => {
  await withTestStore(async ({ store, mediaDir }) => {
    await dk.run(
      store,
      `INSERT INTO users (username, password_hash, dark, must_change, created_at, created_by, sign_ins)
       VALUES ('admin@example.test', 'hash', false, false, now(), 'test', 0)
       ON CONFLICT (username) DO NOTHING`,
    );
    await dk.run(
      store,
      `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, system_family)
       VALUES ('5551110001', 'enc', 'dks', 'enc', 'admin@example.test', NOW(), 'series30'),
              ('5551110002', 'enc', 'dks', 'enc', 'admin@example.test', NOW(), 'series30')
       ON CONFLICT (phone) DO NOTHING`,
    );

    const relGlobal = await createOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '2.0.0',
      binary: Buffer.from('GLOBAL-BIN'),
      uploadedBy: 'admin@example.test',
      mediaDir,
    });
    const relGateA = await createOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '2.0.1',
      binary: Buffer.from('GATE-A-BIN'),
      uploadedBy: 'admin@example.test',
      gatePhone: '5551110001',
      source: 'custom',
      mediaDir,
    });
    const relGateB = await createOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '2.0.2',
      binary: Buffer.from('GATE-B-BIN'),
      uploadedBy: 'admin@example.test',
      gatePhone: '5551110002',
      source: 'custom',
      mediaDir,
    });

    // Server admin through Gate A's scope cannot delete global or Gate B releases (returns false -> 404).
    assert.equal(
      await deleteOtaRelease(store, relGlobal.id, { gatePhone: '5551110001', isServerAdmin: true }),
      false,
    );
    assert.equal(
      await deleteOtaRelease(store, relGateB.id, { gatePhone: '5551110001', isServerAdmin: true }),
      false,
    );
    assert.ok(await getOtaRelease(store, relGlobal.id));
    assert.ok(await getOtaRelease(store, relGateB.id, { gatePhone: '5551110002' }));

    // Non-server-admin through Gate A's scope still gets 403 SERVER_ADMIN_REQUIRED.
    const isServerAdminRequired = (err: unknown): boolean =>
      err instanceof Error &&
      'status' in err &&
      err.status === 403 &&
      'code' in err &&
      err.code === 'SERVER_ADMIN_REQUIRED';
    await assert.rejects(
      deleteOtaRelease(store, relGlobal.id, { gatePhone: '5551110001', isServerAdmin: false }),
      isServerAdminRequired,
    );
    await assert.rejects(
      deleteOtaRelease(store, relGateB.id, { gatePhone: '5551110001', isServerAdmin: false }),
      isServerAdminRequired,
    );

    // Server admin through Gate A's scope CAN delete Gate A's own custom release.
    assert.equal(
      await deleteOtaRelease(store, relGateA.id, { gatePhone: '5551110001', isServerAdmin: true }),
      true,
    );
    // Unscoped server admin CAN delete global release.
    assert.equal(
      await deleteOtaRelease(store, relGlobal.id, { gatePhone: null, isServerAdmin: true }),
      true,
    );
  });
});

test('W2A1-19 (HTTP): DELETE /api/gates/:gateA/bridges/ota/releases/:id returns 404 for server admin on global and Gate B releases', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-ota-del-http-'));
  const schema = `test_ota_del_${crypto.randomBytes(6).toString('hex')}`;
  const host = 'ota-del.example.test';
  const cfgPath = path.join(dir, 'config.json');
  const listenPort = await freePort();
  const mediaDir = path.join(dir, 'media');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      server: { port: listenPort, host: '127.0.0.1', publicHost: host, trustProxy: false },
      transports: { bridge: { enabled: true } },
      paths: { media: mediaDir, logs: path.join(dir, 'logs') },
    }),
    { mode: 0o600 },
  );

  const config = loadConfig({ file: cfgPath, env: {}, args: [] });
  const app = new Application({
    config,
    storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
    cameras: createCameraRunner({}),
    mailer: null,
  });
  await app.start();
  const { store } = app as unknown as { store: Store };
  const port = app.port();

  try {
    const pw = 'synthetic test passphrase!';
    await dk.createUser(store, {
      username: 'serveradmin',
      password: pw,
      email: 'serveradmin@example.test',
      createdBy: 'setup',
      mustChangePassword: false,
      isServerAdmin: true,
    });
    assert.equal((await dk.getUser(store, 'serveradmin'))?.isServerAdmin, true);

    for (const phone of ['5551110001', '5551110002']) {
      await dk.registerGate(
        store,
        {
          phoneNumber: phone,
          systemFamily: 'series30',
          connType: 'local_serial',
          masterCode: '1234',
          dksUser: '',
          dksPassword: '',
        },
        'serveradmin',
      );
    }

    const relGlobal = await createOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '3.0.0',
      binary: Buffer.from('GLOBAL-HTTP-BIN'),
      uploadedBy: 'serveradmin',
      mediaDir,
    });
    const relGateA = await createOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '3.0.1',
      binary: Buffer.from('GATE-A-HTTP-BIN'),
      uploadedBy: 'serveradmin',
      gatePhone: '5551110001',
      source: 'custom',
      mediaDir,
    });
    const relGateB = await createOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '3.0.2',
      binary: Buffer.from('GATE-B-HTTP-BIN'),
      uploadedBy: 'serveradmin',
      gatePhone: '5551110002',
      source: 'custom',
      mediaDir,
    });

    const loginRes = await fetch(`http://127.0.0.1:${port}/api/session`, {
      method: 'POST',
      headers: { Host: host, 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: 'serveradmin', password: pw }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');

    const stepUpRes = await fetch(`http://127.0.0.1:${port}/api/me/step-up`, {
      method: 'POST',
      headers: { Host: host, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pw }),
    });
    assert.equal(stepUpRes.status, 200);

    // Through Gate A's DELETE route, even a server admin gets 404 for global and Gate B releases.
    const delGlobalViaA = await fetch(
      `http://127.0.0.1:${port}/api/gates/5551110001/bridges/ota/releases/${relGlobal.id}`,
      { method: 'DELETE', headers: { Host: host, Cookie: cookie } },
    );
    assert.equal(delGlobalViaA.status, 404, await delGlobalViaA.clone().text());
    assert.ok(await getOtaRelease(store, relGlobal.id));

    const delGateBViaA = await fetch(
      `http://127.0.0.1:${port}/api/gates/5551110001/bridges/ota/releases/${relGateB.id}`,
      { method: 'DELETE', headers: { Host: host, Cookie: cookie } },
    );
    assert.equal(delGateBViaA.status, 404, await delGateBViaA.clone().text());
    assert.ok(await getOtaRelease(store, relGateB.id, { gatePhone: '5551110002' }));

    // Same server admin CAN delete Gate A's own custom release via Gate A's route.
    const delGateAViaA = await fetch(
      `http://127.0.0.1:${port}/api/gates/5551110001/bridges/ota/releases/${relGateA.id}`,
      { method: 'DELETE', headers: { Host: host, Cookie: cookie } },
    );
    assert.equal(delGateAViaA.status, 200);
    assert.equal(await getOtaRelease(store, relGateA.id, { gatePhone: '5551110001' }), null);

    // Same session CAN delete the global release through the unscoped admin route.
    const delGlobalAdmin = await fetch(
      `http://127.0.0.1:${port}/api/admin/bridge-ota/releases/${relGlobal.id}`,
      { method: 'DELETE', headers: { Host: host, Cookie: cookie } },
    );
    assert.equal(delGlobalAdmin.status, 200);
    assert.equal(await getOtaRelease(store, relGlobal.id), null);
  } finally {
    await app.stop();
    await store.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W2A1-20: resolveBridgeOtaRelease picks highest version for latest even when older version imported later', async () => {
  await withTestStore(async ({ store, mediaDir }) => {
    const rel110 = await createOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '1.10.0',
      binary: Buffer.from('V1-10-0'),
      uploadedBy: 'admin@example.test',
      mediaDir,
    });
    const rel19 = await createOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '1.9.0',
      binary: Buffer.from('V1-9-0'),
      uploadedBy: 'admin@example.test',
      mediaDir,
    });
    assert.notEqual(rel110.id, rel19.id);

    const latest = await resolveBridgeOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: 'latest',
      mediaDir,
    });
    assert.equal(latest?.version, '1.10.0');
    assert.equal(latest?.id, rel110.id);

    // Gate-scoped custom releases also use numeric version ordering (and prefer final over prerelease).
    await dk.run(
      store,
      `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, system_family)
       VALUES ('5551110099', 'enc', 'dks', 'enc', 'admin@example.test', NOW(), 'series30')
       ON CONFLICT (phone) DO NOTHING`,
    );
    const custom210 = await createOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '2.10.0',
      binary: Buffer.from('C-2-10-0'),
      uploadedBy: 'admin@example.test',
      gatePhone: '5551110099',
      source: 'custom',
      mediaDir,
    });
    await createOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '2.10.0-rc1',
      binary: Buffer.from('C-2-10-0-RC1'),
      uploadedBy: 'admin@example.test',
      gatePhone: '5551110099',
      source: 'custom',
      mediaDir,
    });
    await createOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: '2.9.0',
      binary: Buffer.from('C-2-9-0'),
      uploadedBy: 'admin@example.test',
      gatePhone: '5551110099',
      source: 'custom',
      mediaDir,
    });
    const customLatest = await resolveBridgeOtaRelease(store, {
      boardVariant: 'p4-eth',
      version: 'latest',
      gatePhone: '5551110099',
      mediaDir,
    });
    assert.equal(customLatest?.id, custom210.id);
  });
});
