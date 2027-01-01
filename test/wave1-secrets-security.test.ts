// Run with: node --test test/wave1-secrets-security.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import * as dk from '../index.ts';
import { createAuth } from '../web/auth.ts';
import { createBridges } from '../web/bridges.ts';
import type { ContextModule } from '../web/context.ts';
import { isBlockedIp } from '../src/net-safety.ts';
import { checkWebhookUrl } from '../src/webhooks.ts';
import type { SendChange } from '../src/types.ts';
import { withStore, syntheticGate, GATE_A, PW, T1 } from './helpers/gate-cache-harness.ts';
import { must } from './helpers/assert.ts';

const BRIDGE_DEVICE_ID = 'aa'.repeat(16);

test('SSRF isBlockedIp fails closed on non-IPs and checkWebhookUrl rejects credentials and IPv6 zone IDs', () => {
  assert.equal(isBlockedIp(''), true);
  assert.equal(isBlockedIp('not-an-ip'), true);
  assert.equal(isBlockedIp('fe80::1%eth0'), true);
  assert.equal(isBlockedIp('127.0.0.1'), true);
  assert.equal(isBlockedIp('93.184.216.34'), false);

  assert.throws(() => checkWebhookUrl('https://u:p@example.com/hook'), /embedded credentials/i);
  assert.throws(() => checkWebhookUrl('https://user@example.com/hook'), /embedded credentials/i);
  assert.throws(
    () => checkWebhookUrl('https://[fe80::1%25eth0]/hook'),
    /zone identifier|valid https:\/\//i,
  );
  assert.equal(checkWebhookUrl('https://example.com/hook'), 'https://example.com/hook');
});

test('liveRelaysError carries LIVE_RELAYS_UNAVAILABLE and liveRelaysRefusal reflects systemFamily', () => {
  const err = dk.liveRelaysError('Relay control unavailable');
  assert.equal(err.status, 409);
  assert.equal(err.code, 'LIVE_RELAYS_UNAVAILABLE');

  const caps = dk.capabilitiesFor(
    { connType: 'local_serial', systemFamily: 'series1812' },
    { enable1812Writes: false },
  );
  assert.equal(caps.liveRelays, false);
  const msg = dk.liveRelaysRefusal({ connType: 'local_serial', systemFamily: 'series1812' }, caps);
  assert.match(msg, /1812/);
  const caps4e = dk.capabilitiesFor(
    { connType: 'dks_cellular', systemFamily: 'series4e' },
    { enable1812Writes: false },
  );
  assert.equal(caps4e.liveRelays, false);
  const msg4e = dk.liveRelaysRefusal(
    { connType: 'dks_cellular', systemFamily: 'series4e' },
    caps4e,
  );
  assert.match(msg4e, /4E|1838|1835|1837/i);
});

test(
  'encrypted gate_working_secrets stays encrypted in DB, rebases cleanly, and never touches gate_settings or gate_files',
  withStore(async (store: dk.Store) => {
    await dk.createUser(store, { username: 'admin1', password: PW, createdBy: 't' });
    await dk.registerGate(store, { ...GATE_A, systemFamily: 'series1812' }, 'admin1');
    const testCode = '123456';
    await dk.saveWorkingSecrets(store, GATE_A.phoneNumber, { masterCode: testCode }, new Date(T1));

    const rawRows = await dk.all<{ key: string; ciphertext: string }>(
      store,
      'SELECT key, ciphertext FROM gate_working_secrets WHERE phone = $1',
      [dk.phoneDigits(GATE_A.phoneNumber)],
    );
    assert.equal(rawRows.length, 1);
    const rawRow = must(rawRows[0]);
    assert.equal(rawRow.key, 'masterCode');
    assert.ok(!rawRow.ciphertext.includes(testCode), 'secret must be encrypted at rest');

    const loaded = await dk.loadWorkingSecrets(store, GATE_A.phoneNumber);
    assert.equal(loaded.secrets?.masterCode, testCode);

    const settingsRows = await dk.all<{ key: string; value: string }>(
      store,
      'SELECT key, value FROM gate_settings WHERE phone = $1',
      [dk.phoneDigits(GATE_A.phoneNumber)],
    );
    assert.ok(settingsRows.every((r) => !String(r.value).includes(testCode)));

    const secretFiles = await dk.all<{ name: string }>(
      store,
      "SELECT name FROM gate_files WHERE phone = $1 AND name = 'secrets1812.json'",
      [dk.phoneDigits(GATE_A.phoneNumber)],
    );
    assert.equal(secretFiles.length, 0);

    const baseState: dk.WorkingState = {
      dirDigits: 3,
      areaCodeMode: 10,
      areaCodes: [],
      middlePointer: '',
      residents: [],
      cards: [],
      settings: {},
    };
    const plan = dk.rebasePlan(baseState, baseState, baseState, 'series1812', [], {
      secrets: { mine: { masterCode: testCode }, gate: null },
    });
    assert.equal(plan.carriedSecrets?.masterCode, testCode);
    assert.equal(Object.keys(plan.gate.settings).length, 0);
    assert.ok(!JSON.stringify(plan.changes).includes(testCode));
  }),
);

test('series30Adapter changeDetails emits fieldKey and secret: true for secret settings', () => {
  const gate = syntheticGate();
  const namesBefore = Buffer.from(gate.names);
  const namesAfter = Buffer.from(gate.names);
  // Series-30 masterCode is 4 raw digit bytes (0..9, 0x0a='0') at offset 0x00.
  Buffer.from([1, 2, 3, 4]).copy(namesBefore, 0);
  Buffer.from([5, 6, 7, 8]).copy(namesAfter, 0);
  const before = { 'names.bin': namesBefore, 'phone.bin': gate.phone, 'cards.bin': gate.cards };
  const after = { 'names.bin': namesAfter, 'phone.bin': gate.phone, 'cards.bin': gate.cards };
  const mode = gate.areaCodeMode ?? 255;
  const details: SendChange[] = dk.series30Adapter.directory.changeDetails(
    before,
    mode,
    after,
    mode,
  );
  const mc = details.find((item) => item.key === 'masterCode');
  assert.ok(mc, 'expected masterCode change entry');
  assert.equal(mc.fields.length, 1);
  const mcField = must(mc.fields[0]);
  assert.equal(mcField.fieldKey, 'masterCode');
  assert.equal(mcField.secret, true);
  assert.equal(mcField.from, '••••');
  assert.equal(mcField.to, '••••');
});

test(
  'bridge_console_auth pending -> approve/deny lifecycle is SQL-only with request_id persisted',
  withStore(async (store: dk.Store) => {
    const sent: Array<{ deviceId: string; msg: Record<string, unknown> }> = [];
    const bridgeLinks = {
      isOnline: () => true,
      sendControl: (deviceId: string, msg: Record<string, unknown>) => {
        sent.push({ deviceId, msg });
        return true;
      },
      adminCall: async () => ({}),
      statusOf: () => null,
      hasActiveSession: () => false,
      isBridgeAdminInFlight: () => false,
      attach: () => null,
      handleControlMessage: () => {},
      handleError: () => {},
      setEventSink: () => {},
    };
    const bridges = createBridges({
      store,
      bridgeLinks,
      logged: () => () => {},
      PUBLIC_HOST: 'example.test',
    } as unknown as Parameters<typeof createBridges>[0]);

    assert.equal('consoleChallenges' in bridges, false);

    const created = await dk.createConsoleAuth(store, BRIDGE_DEVICE_ID, 300, 42);
    assert.equal(created.requestId, 42);
    const row = await dk.getConsoleAuth(store, created.code);
    assert.equal(row?.status, 'pending');
    assert.equal(row?.requestId, 42);

    const approved = await dk.approveConsoleAuth(store, created.code, 'admin1');
    assert.equal(approved.status, 'approved');
    assert.equal(approved.requestId, 42);
    const res = await bridges.resolveConsoleAuthChallenge(created.code, {
      status: 'approved',
      user: 'admin1',
      gates: [],
    });
    assert.equal(res.sent, true);
    assert.equal(sent.length, 1);
    assert.equal(must(sent[0]).msg.id, 42);
    assert.equal(must(sent[0]).msg.status, 'approved');

    const deniedChallenge = await dk.createConsoleAuth(store, BRIDGE_DEVICE_ID, 300, 43);
    const denied = await dk.denyConsoleAuth(store, deniedChallenge.code, 'admin1');
    assert.equal(denied.status, 'denied');
    assert.equal(denied.requestId, 43);
    await bridges.resolveConsoleAuthChallenge(deniedChallenge.code, { status: 'denied' });
    assert.equal(must(sent[1]).msg.id, 43);
    assert.equal(must(sent[1]).msg.status, 'denied');
  }),
);

function authDeps(store: dk.Store): ContextModule {
  return {
    store,
    config: {
      server: { internalHosts: [], customDomains: { enabled: false }, sso: [] },
      security: { nativeSessionIdleDays: 30, nativeSessionMaxDays: 90 },
      android: { sha256CertFingerprints: [] },
      auth: { passkey: {} },
      session: { idleMs: 60_000, maxAgeMs: 600_000 },
    },
    gateEvents: { on: () => () => {}, emit: () => {} },
    IDLE_MS: 60_000,
    MAX_AGE_MS: 600_000,
    MAX_FAILED_SIGN_INS: 10,
    PORT: 0,
    PUBLIC_HOSTS: [],
    SIGN_IN_WINDOW_MS: 60_000,
    STEP_UP_MS: 300_000,
    socialFlowsOptions: { providers: [] },
    ssoFlowsOptions: { providers: [] },
  } as unknown as ContextModule;
}

test(
  'sessions.password_step_up_until persists and clears directly in PostgreSQL',
  withStore(async (store: dk.Store) => {
    await dk.createUser(store, { username: 'user1', password: PW, createdBy: 't' });
    const token = await dk.createSession(store, 'user1');
    const initial = await dk.findSession(store, token, 60_000);
    assert.ok(initial);
    assert.equal(initial.passwordStepUpUntil, null);

    const auth = createAuth(authDeps(store));

    const now = Date.now();
    await auth.markPasswordStepUp(initial.tokenHash, now);
    const afterMark = await dk.findSession(store, token, 60_000);
    assert.ok(afterMark?.passwordStepUpUntil && afterMark.passwordStepUpUntil > now);

    await auth.clearPasswordStepUp(initial.tokenHash);
    const afterClear = await dk.findSession(store, token, 60_000);
    assert.equal(afterClear?.passwordStepUpUntil, null);
  }),
);

test(
  'verifySseAuth returns false for 401/403/404 and propagates transient DB errors',
  withStore(async (store: dk.Store) => {
    await dk.createUser(store, { username: 'resident1', password: PW, createdBy: 't' });
    await dk.registerGate(store, GATE_A, 'resident1');
    const token = await dk.createSession(store, 'resident1', { client: 'native' });
    const auth = createAuth(authDeps(store));

    const req = {
      headers: { authorization: `Bearer ${auth.NATIVE_SESSION_PREFIX}${token}` },
    } as Parameters<typeof auth.verifySseAuth>[0];
    const gate = {
      phoneNumber: GATE_A.phoneNumber,
      role: 'admin',
    } as Parameters<typeof auth.verifySseAuth>[1];

    const denied = await auth.verifySseAuth(req, gate, async () => {
      throw dk.httpError('Access revoked', 403);
    });
    assert.equal(denied, false);

    const dbErr = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    await assert.rejects(
      () =>
        auth.verifySseAuth(req, gate, async () => {
          throw dbErr;
        }),
      /connection reset/,
    );

    // Role changed since stream open must fail closed without waiting for verifyAccess.
    const changedGate = {
      phoneNumber: GATE_A.phoneNumber,
      role: 'readonly',
    } as Parameters<typeof auth.verifySseAuth>[1];
    assert.equal(await auth.verifySseAuth(req, changedGate), false);
  }),
);
