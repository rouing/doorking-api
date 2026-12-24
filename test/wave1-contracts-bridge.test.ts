// Run with: node --test test/wave1-contracts-bridge.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as dk from '../index.ts';
import type { Store } from '../src/db.ts';
import { BRIDGE_URL_HOST_MAX } from '@rouing/doorking-protocol/bridge-host';
import {
  BRIDGE_HOST_MAX_LEN,
  ConfigGetResultSchema,
  ConfigSetParamsSchema,
  StatusGetResultSchema,
  isValidBridgeHost,
} from '../src/bridge-protocol.ts';
import { checkConfigSet } from '../src/bridge-admin.ts';
import { must } from './helpers/assert.ts';
import {
  createSession,
  findSession,
  listUserSessions,
  revokeUserSession,
  sessionExpiryIso,
  sessionIdOf,
  sweepSessions,
} from '../src/users.ts';
import { GATE_A, PW, signIn, withServer, withStore } from './helpers/gate-cache-harness.ts';

test('DC-1 bridge-protocol: host/URL bounds, extraction, and strict validation', () => {
  assert.strictEqual(BRIDGE_URL_HOST_MAX, 128);
  assert.strictEqual(BRIDGE_HOST_MAX_LEN, 131);

  assert.strictEqual(isValidBridgeHost('bridge.example.test'), true);
  assert.strictEqual(isValidBridgeHost('bridge.example.test:443'), true);
  assert.strictEqual(isValidBridgeHost('bridge.example.test:8443'), false);
  assert.strictEqual(isValidBridgeHost('bad..host.test'), false);
  assert.strictEqual(isValidBridgeHost('a'.repeat(BRIDGE_HOST_MAX_LEN + 1)), false);

  const validStatus = {
    firmware: '1.7.0',
    idf: 'v6.1.1',
    boardVariant: 'p4-eth',
    chipRev: 'v3.1',
    keySource: 'ecdsa_efuse',
    features: ['admin'],
    flashEncryptionEnabled: true,
    nvsEncrypted: true,
    uptimeS: 10,
    resetReason: 'power_on',
    crash: null,
    heap: { internalFree: 100000, internalMinFree: 90000, psramFree: 1000000 },
    stacks: { main: 2048 },
    network: {
      link: 'ethernet',
      ethLinkUp: true,
      ipv4Mode: 'dhcp',
      ipv4: '10.0.0.5',
      gateway: '10.0.0.1',
      dns: '10.0.0.1',
    },
    server: { host: 'bridge.example.test', state: 'connected' },
    serial: {
      ready: true,
      baud: 19200,
      usbVid: '1a86',
      usbPid: '55d3',
      rxBytes: 0,
      txBytes: 0,
      dropped: 0,
    },
    radio: { state: 'ok', profileVerified: true, lastResult: null },
    config: { configured: true, linked: true, lastChange: 'none' },
    clock: { floorSet: true, lastServerTimeAt: '2026-12-15T00:00:00Z' },
  };
  assert.ok(StatusGetResultSchema.safeParse(validStatus).success);
  assert.ok(
    !StatusGetResultSchema.safeParse({
      ...validStatus,
      serial: { ...validStatus.serial, usbVid: 0x1a86 },
    }).success,
    'integer usbVid must be rejected',
  );
  assert.ok(
    !StatusGetResultSchema.safeParse({
      ...validStatus,
      serial: { ...validStatus.serial, usbPid: 0x55d3 },
    }).success,
    'integer usbPid must be rejected',
  );
  assert.ok(
    !StatusGetResultSchema.safeParse({
      ...validStatus,
      server: { url: 'wss://bridge.example.test/api/bridge/v1', state: 'connected' },
    }).success,
    'server.url without server.host must be rejected',
  );

  assert.ok(ConfigSetParamsSchema.safeParse({ serverHost: 'bridge.example.test' }).success);
  assert.ok(
    !ConfigGetResultSchema.safeParse({
      hostname: 'dks-bridge',
      ethUseStatic: false,
      ethIp: '',
      ethNetmask: '',
      ethGateway: '',
      ethDns: '',
      serverUrl: 'wss://bridge.example.test/api/bridge/v1',
      configured: true,
    }).success,
    'ConfigGetResult without serverHost must be rejected',
  );
});

test('DC-1 bridge-admin: checkConfigSet validates serverHost and rejects serverUrl', () => {
  const fromHost = checkConfigSet({ serverHost: 'bridge.example.test' });
  assert.deepStrictEqual(fromHost, { serverHost: 'bridge.example.test' });

  assert.throws(
    () => checkConfigSet({ serverUrl: 'wss://bridge.example.test/api/bridge/v1' }),
    (e: dk.BridgeAdminError) => e.status === 400,
  );
  assert.throws(
    () => checkConfigSet({ serverHost: 'bridge.example.test:8443' }),
    (e: dk.BridgeAdminError) => e.status === 400 && e.field === 'serverHost',
  );
});

const sha256 = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');

test('users: wear session lifecycle, sessionIdOf, expiry, list, revoke, and sweep', async () => {
  await withStore(async (store: Store) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    const webTok = await createSession(store, 'alice', { client: 'web' });
    const wearTok = await createSession(store, 'alice', { client: 'wear' });

    const timeouts = {
      idleMs: 60_000,
      maxAgeMs: 120_000,
      nativeIdleMs: 600_000,
      nativeMaxAgeMs: 1_200_000,
    };
    const foundWear = await findSession(
      store,
      wearTok,
      timeouts.idleMs,
      timeouts.maxAgeMs,
      timeouts.nativeIdleMs,
      timeouts.nativeMaxAgeMs,
    );
    assert.ok(foundWear);
    assert.strictEqual(foundWear.client, 'wear');
    assert.strictEqual(foundWear.passwordStepUpUntil, null);

    const listed = await listUserSessions(store, 'alice', {
      ...timeouts,
      currentTokenHash: sha256(webTok),
    });
    assert.strictEqual(listed.length, 2);
    const wearEntry = listed.find((s) => s.id === sessionIdOf(wearTok));
    assert.ok(wearEntry);
    assert.strictEqual(wearEntry.client, 'wear');
    assert.strictEqual(wearEntry.current, false);

    const now = Date.now();
    const webExp = Date.parse(
      sessionExpiryIso({ client: 'web', createdAt: now, lastSeen: now }, timeouts),
    );
    const wearExp = Date.parse(
      sessionExpiryIso({ client: 'wear', createdAt: now, lastSeen: now }, timeouts),
    );
    assert.ok(wearExp > webExp);

    assert.strictEqual(await revokeUserSession(store, 'alice', 'not-a-valid-id'), false);
    assert.strictEqual(await revokeUserSession(store, 'alice', sessionIdOf(wearTok)), true);
    assert.strictEqual(
      await findSession(
        store,
        wearTok,
        timeouts.idleMs,
        timeouts.maxAgeMs,
        timeouts.nativeIdleMs,
        timeouts.nativeMaxAgeMs,
      ),
      null,
    );

    const staleWear = await createSession(store, 'alice', { client: 'wear' });
    await store.db.query('UPDATE sessions SET last_seen = $2 WHERE token_hash = $1', [
      sha256(staleWear),
      new Date(now - 700_000).toISOString(),
    ]);
    await sweepSessions(
      store,
      timeouts.idleMs,
      timeouts.maxAgeMs,
      timeouts.nativeIdleMs,
      timeouts.nativeMaxAgeMs,
    );
    assert.strictEqual(
      await findSession(
        store,
        staleWear,
        timeouts.idleMs,
        timeouts.maxAgeMs,
        timeouts.nativeIdleMs,
        timeouts.nativeMaxAgeMs,
      ),
      null,
    );
  })();
});

interface TestServerCtx {
  store: Store;
  call: (
    method: string,
    path: string,
    opts?: { cookie?: string; body?: unknown },
  ) => Promise<{ status: number; body: Record<string, unknown>; cookie: string }>;
}

test('HTTP contracts: session expiresAt, watch-token, /api/me/sessions, gate-capabilities fallback, data filters', async () => {
  await withServer(async ({ store, call }: TestServerCtx) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const cookie = await signIn(call, 'alice', PW);

    const sessRes = await call('GET', '/api/session', { cookie });
    assert.strictEqual(sessRes.status, 200);
    assert.ok(
      typeof sessRes.body.expiresAt === 'string' &&
        !Number.isNaN(Date.parse(sessRes.body.expiresAt)),
    );
    assert.ok('bridgeHost' in (sessRes.body.transports as Record<string, unknown>));

    const watchRes = await call('POST', '/api/session/watch-token', { cookie, body: {} });
    assert.strictEqual(watchRes.status, 200);
    assert.ok(String(watchRes.body.token).startsWith('dks_'));
    assert.match(String(watchRes.body.sessionId), /^[0-9a-f]{16}$/);
    assert.ok(typeof watchRes.body.expiresAt === 'string');

    const mintRes = await call('POST', '/api/session/mint-bearer', {
      cookie,
      body: { clientName: 'TestBot', scopes: ['doorking:read'] },
    });
    assert.strictEqual(mintRes.status, 200);
    assert.ok(String(mintRes.body.token).startsWith('dks_'));
    assert.ok(
      typeof mintRes.body.expiresAt === 'string' &&
        !Number.isNaN(Date.parse(mintRes.body.expiresAt)),
    );

    const sessionsRes = await call('GET', '/api/me/sessions', { cookie });
    assert.strictEqual(sessionsRes.status, 200);
    const listedSessions = sessionsRes.body.sessions as Array<{ id: string; client: string }>;
    assert.ok(listedSessions.some((s) => s.id === watchRes.body.sessionId && s.client === 'wear'));

    const delRes = await call('DELETE', `/api/me/sessions/${dk.toText(watchRes.body.sessionId)}`, {
      cookie,
    });
    assert.strictEqual(delRes.status, 200);
    const remainingSessions = delRes.body.sessions as Array<{ id: string }>;
    assert.ok(!remainingSessions.some((s) => s.id === watchRes.body.sessionId));

    const capsFallback = await call(
      'GET',
      '/api/gate-capabilities?systemFamily=series1812&connType=dks_cloud&fallbackConnType=true',
      { cookie },
    );
    assert.strictEqual(capsFallback.status, 200);
    assert.ok(capsFallback.body.connType);
    assert.ok(capsFallback.body.capabilities);

    const badDate = await call('GET', `/api/gates/${GATE_A.phoneNumber}/data?from=not-a-date`, {
      cookie,
    });
    assert.strictEqual(badDate.status, 400);

    const pulseNoGrant = await call('POST', `/api/gates/${GATE_A.phoneNumber}/relays/99/pulse`, {
      cookie,
      body: {},
    });
    assert.strictEqual(pulseNoGrant.status, 400);

    const loginRes = await call('GET', `/api/gates/${GATE_A.phoneNumber}/login`, { cookie });
    assert.strictEqual(loginRes.status, 200);
    assert.strictEqual(loginRes.body.boardInfo, null);
  })();
});

test('GET /api/gates/:phone/data: filtered cursor pagination returns working next cursor and strict cardNumber lookup', async () => {
  await withServer(async ({ store, call }: TestServerCtx) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const cookie = await signIn(call, 'alice', PW);

    // Series-30 10-byte record: [monthBCD, dayBCD, hourBCD|0x40(Admit), minBCD, type, numHi, numLo, relay(0x12=R0), 0, 0]
    const phoneKey = dk.phoneDigits(GATE_A.phoneNumber);
    await store.db.query('INSERT INTO tx_pulls (phone, pulled_at) VALUES ($1, now())', [phoneKey]);
    const records: Array<{ seq: number; type: number; numHex: string; minute: number }> = [
      { seq: 1, type: 0x02, numHex: '1234', minute: 0x10 }, // card 01234
      { seq: 2, type: 0x00, numHex: '1234', minute: 0x11 }, // directory 1234 (must NOT match cardNumber)
      { seq: 3, type: 0x02, numHex: '1234', minute: 0x12 }, // card 01234
      { seq: 4, type: 0x01, numHex: '1234', minute: 0x13 }, // entryCode 1234 (must NOT match cardNumber)
      { seq: 5, type: 0x02, numHex: '1234', minute: 0x14 }, // card 01234
    ];
    for (const rec of records) {
      const buf = Buffer.from([
        0x06,
        0x15,
        0x10 | 0x40,
        rec.minute,
        rec.type,
        0x00,
        0x00,
        0x12,
        0x00,
        0x00,
      ]);
      if (rec.type === 0x02) buf.writeUInt16BE(Number(rec.numHex), 5);
      else Buffer.from(rec.numHex, 'hex').copy(buf, 5);
      await store.db.query(
        'INSERT INTO tx_history (phone, seq, raw, year, added_at) VALUES ($1, $2, $3, 2026, now())',
        [phoneKey, rec.seq, buf.toString('hex')],
      );
    }

    const page1 = await call(
      'GET',
      `/api/gates/${GATE_A.phoneNumber}/data?cardNumber=01234&limit=1`,
      { cookie },
    );
    assert.strictEqual(page1.status, 200);
    const tx1 = page1.body.transactions as {
      rows: Array<{ lookup: string; number: string }>;
      next: number | null;
    };
    assert.strictEqual(tx1.rows.length, 1);
    assert.strictEqual(must(tx1.rows[0]).lookup, 'card');
    assert.strictEqual(must(tx1.rows[0]).number, '01234');
    assert.ok(
      typeof tx1.next === 'number',
      `expected numeric next cursor, got ${String(tx1.next)}`,
    );

    const page2 = await call(
      'GET',
      `/api/gates/${GATE_A.phoneNumber}/data?cardNumber=01234&limit=1&before=${tx1.next}`,
      { cookie },
    );
    assert.strictEqual(page2.status, 200);
    const tx2 = page2.body.transactions as {
      rows: Array<{ lookup: string; number: string }>;
      next: number | null;
    };
    assert.strictEqual(tx2.rows.length, 1);
    assert.strictEqual(must(tx2.rows[0]).lookup, 'card');
    assert.ok(
      typeof tx2.next === 'number',
      `expected numeric next cursor on page 2, got ${String(tx2.next)}`,
    );

    const page3 = await call(
      'GET',
      `/api/gates/${GATE_A.phoneNumber}/data?cardNumber=01234&limit=1&before=${tx2.next}`,
      { cookie },
    );
    assert.strictEqual(page3.status, 200);
    const tx3 = page3.body.transactions as {
      rows: Array<{ lookup: string; number: string }>;
      next: number | null;
    };
    assert.strictEqual(tx3.rows.length, 1);
    assert.strictEqual(must(tx3.rows[0]).lookup, 'card');
    assert.strictEqual(tx3.next, null);

    // W2-1: query must not match entryCode numbers or skew pagination cursors.
    const matchCode = await call(
      'GET',
      `/api/gates/${GATE_A.phoneNumber}/data?query=1234&limit=1`,
      { cookie },
    );
    const missCode = await call('GET', `/api/gates/${GATE_A.phoneNumber}/data?query=9999&limit=1`, {
      cookie,
    });
    assert.strictEqual(matchCode.status, 200);
    assert.strictEqual(missCode.status, 200);
    const matchTx = matchCode.body.transactions as {
      rows: Array<{ lookup: string; number: string }>;
      next: number | null;
    };
    const missTx = missCode.body.transactions as {
      rows: Array<{ lookup: string; number: string }>;
      next: number | null;
    };
    assert.ok(matchTx.rows.every((r) => r.lookup !== 'entryCode'));
    assert.strictEqual(matchTx.rows.length, 1);
    assert.strictEqual(must(matchTx.rows[0]).lookup, 'card');
    // Insert an exclusive entryCode (4321) row to verify matching vs non-matching queries yield identical rows and next cursor.
    const exclusiveEntry = Buffer.from([
      0x06,
      0x15,
      0x10 | 0x40,
      0x15,
      0x01,
      0x43,
      0x21,
      0x12,
      0x00,
      0x00,
    ]);
    await store.db.query(
      'INSERT INTO tx_history (phone, seq, raw, year, added_at) VALUES ($1, $2, $3, 2026, now())',
      [phoneKey, 6, exclusiveEntry.toString('hex')],
    );
    const eqHit = await call('GET', `/api/gates/${GATE_A.phoneNumber}/data?query=4321&limit=2`, {
      cookie,
    });
    const eqMiss = await call('GET', `/api/gates/${GATE_A.phoneNumber}/data?query=8765&limit=2`, {
      cookie,
    });
    assert.strictEqual(eqHit.status, 200);
    assert.strictEqual(eqMiss.status, 200);
    const eqHitTx = eqHit.body.transactions as { rows: unknown[]; next: number | null };
    assert.deepStrictEqual(eqHitTx, eqMiss.body.transactions);
    assert.strictEqual(eqHitTx.rows.length, 0);
    assert.strictEqual(missTx.rows.length, 0);
  })();
});
