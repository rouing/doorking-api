// Run with: node --test test/bridge-ota.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { closeStore, connectionSettings, createCameraRunner, loadConfig, openStore, type Store } from '../index.ts';
import { Application } from '../web/app.ts';
import {
  BRIDGE_OTA_MAX_BYTES,
  BridgeOtaTokenRegistry,
  BridgeOtaTracker,
  BridgeOtaValidationError,
  BridgeOtaVariantMismatchError,
  assertOtaVariantMatch,
  buildOtaStartPayload,
  consumeOtaToken,
  createOtaRelease,
  deleteOtaRelease,
  getOtaRelease,
  issueOtaToken,
  listOtaReleases,
  otaArtifactPathFor,
  parseBoardVariant,
  revokeOtaTokensForDevice,
  validatePqSig,
} from '../src/bridge-ota.ts';

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = loadConfig({ args: [] });
    return connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8')) as {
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

async function withTestStore(fn: (ctx: { store: Store; mediaDir: string }) => Promise<void>): Promise<void> {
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

test('DB-10: parseBoardVariant validates strictly p4-eth | p4-wifi6', () => {
  assert.equal(parseBoardVariant('p4-eth'), 'p4-eth');
  assert.equal(parseBoardVariant('p4-wifi6'), 'p4-wifi6');

  for (const bad of [undefined, null, '', 'esp32-s3', 'p4', 'P4-ETH', 123, {}]) {
    assert.throws(
      () => parseBoardVariant(bad),
      (err: BridgeOtaValidationError) =>
        err instanceof BridgeOtaValidationError &&
        err.status === 400 &&
        err.code === 'bridge_ota_invalid_variant' &&
        err.field === 'boardVariant',
    );
  }
});

test('SB-34: assertOtaVariantMatch refuses p4-eth <-> p4-wifi6 and null/missing with 409 bridge_ota_variant_mismatch', () => {
  assert.doesNotThrow(() => assertOtaVariantMatch('p4-eth', 'p4-eth'));
  assert.doesNotThrow(() => assertOtaVariantMatch('p4-wifi6', 'p4-wifi6'));

  assert.throws(
    () => assertOtaVariantMatch('p4-eth', 'p4-wifi6'),
    (err: BridgeOtaVariantMismatchError) =>
      err instanceof BridgeOtaVariantMismatchError &&
      err.status === 409 &&
      err.code === 'bridge_ota_variant_mismatch' &&
      err.deviceVariant === 'p4-eth' &&
      err.releaseVariant === 'p4-wifi6',
  );

  assert.throws(
    () => assertOtaVariantMatch('p4-wifi6', 'p4-eth'),
    (err: BridgeOtaVariantMismatchError) =>
      err instanceof BridgeOtaVariantMismatchError &&
      err.status === 409 &&
      err.code === 'bridge_ota_variant_mismatch' &&
      err.deviceVariant === 'p4-wifi6' &&
      err.releaseVariant === 'p4-eth',
  );

  for (const missing of [null, undefined, '']) {
    assert.throws(
      () => assertOtaVariantMatch(missing, 'p4-eth'),
      (err: BridgeOtaVariantMismatchError) =>
        err instanceof BridgeOtaVariantMismatchError &&
        err.status === 409 &&
        err.code === 'bridge_ota_variant_mismatch',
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

  const tok1 = registry.issue('dev_aaa', 'rel_1');
  assert.match(tok1, /^[0-9a-f]{64}$/);

  // Wrong releaseId is rejected without consuming the token.
  assert.equal(registry.consume(tok1, 'rel_other'), null);
  assert.deepEqual(registry.consume(tok1, 'rel_1'), { deviceId: 'dev_aaa', releaseId: 'rel_1' });
  // Single-use: second consume returns null.
  assert.equal(registry.consume(tok1, 'rel_1'), null);

  // Expiry check.
  const tokExp = registry.issue('dev_aaa', 'rel_1', 5_000);
  nowMs += 5_000;
  assert.equal(registry.consume(tokExp, 'rel_1'), null);

  // Device revocation removes only that device's tokens.
  const tokA1 = registry.issue('dev_aaa', 'rel_1');
  const tokA2 = registry.issue('dev_aaa', 'rel_2');
  const tokB1 = registry.issue('dev_bbb', 'rel_1');
  assert.equal(registry.revokeForDevice('dev_aaa'), 2);
  assert.equal(registry.consume(tokA1, 'rel_1'), null);
  assert.equal(registry.consume(tokA2, 'rel_2'), null);
  assert.deepEqual(registry.consume(tokB1, 'rel_1'), { deviceId: 'dev_bbb', releaseId: 'rel_1' });

  // Module-level helpers work identically.
  const mTok = issueOtaToken('dev_mod', 'rel_mod');
  assert.match(mTok, /^[0-9a-f]{64}$/);
  assert.equal(consumeOtaToken(mTok, 'wrong_rel'), null);
  assert.deepEqual(consumeOtaToken(mTok, 'rel_mod'), { deviceId: 'dev_mod', releaseId: 'rel_mod' });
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
      (err: BridgeOtaValidationError) => err.status === 400 && err.code === 'bridge_ota_invalid_release_id',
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
      (err: BridgeOtaValidationError) => err.status === 400 && err.code === 'bridge_ota_invalid_size',
    );
    await assert.rejects(
      createOtaRelease(store, {
        boardVariant: 'p4-eth',
        version: '1.8.0',
        binary: Buffer.alloc(0),
        uploadedBy: 'admin@example.com',
        mediaDir,
      }),
      (err: BridgeOtaValidationError) => err.status === 400 && err.code === 'bridge_ota_invalid_size',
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
      (err: BridgeOtaValidationError) => err.status === 400 && err.code === 'bridge_ota_invalid_version',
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
      (err: BridgeOtaValidationError) => err.status === 400 && err.code === 'bridge_ota_sha256_mismatch',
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
      (err: BridgeOtaValidationError) => err.status === 400 && err.code === 'bridge_ota_invalid_variant',
    );

    // Create p4-eth and p4-wifi6 releases.
    const relEth = await createOtaRelease(store, {
      id: 'rel_eth_180',
      boardVariant: 'p4-eth',
      version: '1.8.0',
      binary: ethBin,
      sha256: ethSha,
      notes: 'Ethernet release',
      uploadedBy: 'admin@example.com',
      mediaDir,
    });
    assert.equal(relEth.boardVariant, 'p4-eth');
    assert.equal(relEth.sha256, ethSha);
    assert.equal(relEth.sizeBytes, ethBin.length);
    assert.equal(relEth.pqSig, null);
    assert.equal(relEth.uploadedBy, 'admin@example.com');
    assert.equal(fs.readFileSync(relEth.filePath).equals(ethBin), true);

    const relWifi = await createOtaRelease(store, {
      id: 'rel_wifi_180',
      boardVariant: 'p4-wifi6',
      version: '1.8.0',
      binary: wifiBin,
      pqSig,
      uploadedBy: 'admin@example.com',
      mediaDir,
    });
    assert.equal(relWifi.boardVariant, 'p4-wifi6');
    assert.deepEqual(relWifi.pqSig, pqSig);

    // getOtaRelease & listOtaReleases with ?boardVariant= filter.
    const fetched = await getOtaRelease(store, 'rel_eth_180');
    assert.ok(fetched);
    assert.equal(fetched.id, 'rel_eth_180');
    assert.equal(await getOtaRelease(store, '../bad'), null);

    const allReleases = await listOtaReleases(store);
    assert.equal(allReleases.length, 2);

    const ethOnly = await listOtaReleases(store, { boardVariant: 'p4-eth' });
    assert.deepEqual(ethOnly.map((r) => r.id), ['rel_eth_180']);

    const wifiOnly = await listOtaReleases(store, { boardVariant: 'p4-wifi6' });
    assert.deepEqual(wifiOnly.map((r) => r.id), ['rel_wifi_180']);

    await assert.rejects(
      listOtaReleases(store, { boardVariant: 'bad-variant' }),
      (err: BridgeOtaValidationError) => err.status === 400 && err.code === 'bridge_ota_invalid_variant',
    );

    // Delete release removes row and artifact.
    assert.equal(await deleteOtaRelease(store, 'rel_eth_180'), true);
    assert.equal(await getOtaRelease(store, 'rel_eth_180'), null);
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
  tracker.markStarting(deviceId, { id: 'rel_2', version: '1.8.1', boardVariant: 'p4-eth', sizeBytes: 2000 });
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
  assert.deepEqual(
    validatePqSig({ alg: 'ML-DSA-65', keyId: 'k1', sigB64: 'AQIDBA==' }),
    { alg: 'ML-DSA-65', keyId: 'k1', sigB64: 'AQIDBA==' },
  );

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
      (err: BridgeOtaValidationError) => err.status === 400 && err.code === 'bridge_ota_invalid_pq_sig',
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
  fs.writeFileSync(cfgPath, JSON.stringify({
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
  }), { mode: 0o600 });

  const config = loadConfig({ file: cfgPath, env: {}, args: [] });
  const app = new Application({
    config,
    storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
    cameras: createCameraRunner({}),
    mailer: null,
  });
  await app.start();
  const store = (app as unknown as { store: Store }).store;
  const port = app.port();

  try {
    const bin = Buffer.from('ESP32-P4-OTA-HTTP-INTEGRATION-IMAGE');
    const release = await createOtaRelease(store, {
      id: 'rel_http_1',
      boardVariant: 'p4-eth',
      version: '1.9.0',
      binary: bin,
      uploadedBy: 'admin@example.test',
      mediaDir: path.join(dir, 'media'),
    });

    const token = issueOtaToken('0123456789abcdef', release.id);
    const baseUrl = `http://127.0.0.1:${port}/api/bridge/v1/ota/${release.id}`;

    // Query-string fallback must be rejected (G-8).
    const queryRes = await fetch(`${baseUrl}?otaToken=${token}`, {
      headers: { Host: host },
    });
    assert.equal(queryRes.status, 401);

    // Bearer token must reach the OTA handler instead of failing API-key auth (G-1).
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
  } finally {
    await app.stop();
    await store.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
