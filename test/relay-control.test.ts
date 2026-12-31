// Run with: node --test test/relay-control.test.ts
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import * as dk from '../index.ts';
import { encrypt } from '../src/db.ts';
import { createGateEventBus, type Gate, type GateSseEvent, type SnapRun } from '../web/context.ts';
import { createJobs } from '../web/jobs.ts';
import type { JobsDeps } from '../web/jobs/transfers-core.ts';
import { must } from './helpers/assert.ts';

// Fake DKS client: GetRelays returns `status`, SetRelays records the Settings string.
function fakeClient(status: string, reply = 'OK') {
  const calls: string[] = [];
  return {
    calls,
    getRelays: () => Promise.resolve(status),
    setRelays: (_u: string, _p: string, _ph: string, _m: string, settings: string) => {
      calls.push(settings);
      return Promise.resolve(reply);
    },
  };
}
const cred = {
  user: 'u',
  password: 'p',
  phoneNumber: '1',
  masterCode: 'm',
  retryMs: 1,
  systemFamily: 'series30',
  connType: 'dks_cellular',
} as const;

test('controlRelays: 20-char Settings = mode letter + 19 states; main-board change -> M', async () => {
  const c = fakeClient('0000000000000000000');
  const r = await dk.controlRelays(c, cred, { 1: true });
  assert.strictEqual(r.settings, 'M0100000000000000000');
  assert.strictEqual(r.settings.length, 20);
});

test('controlRelays: untouched relays echo current; unknown (2) sent as 0', async () => {
  const c = fakeClient('2100000000000000000'); // relay0 unknown, relay1 on
  const r = await dk.controlRelays(c, cred, { 2: true });
  // relay0 2->0, relay1 stays 1, relay2 set 1, rest 0, mode M (no bank 3-18 change)
  assert.strictEqual(r.settings, 'M0110000000000000000');
});

test('controlRelays: mode letter reflects which banks change (FUN_004f1c20)', async () => {
  const mode = async (status: string, desired: Record<number, boolean>) =>
    (await dk.controlRelays(fakeClient(status), cred, desired)).settings[0];
  const base = '0000000000000000000';
  assert.strictEqual(await mode(base, { 1: true }), 'M'); // main board only
  assert.strictEqual(await mode(base, { 5: true }), 'R'); // relays 3-10
  assert.strictEqual(await mode(base, { 12: true }), 'P'); // relays 11-18
  assert.strictEqual(await mode(base, { 5: true, 12: true }), 'T'); // both banks
  // Unused Tracker relays reporting unknown (2) are left alone, so they are no change.
  const unknown = '0002222222222222222';
  assert.strictEqual(await mode(unknown, { 1: true }), 'M');
  assert.strictEqual(await mode(unknown, { 5: true }), 'R');
  const sent = await dk.controlRelays(fakeClient(unknown), cred, { 12: true });
  assert.deepStrictEqual([sent.settings[0], sent.settings.slice(1)], ['P', '0000000000001000000']);
});

test('controlRelays: retries on timeout reply, then succeeds', async () => {
  let n = 0;
  const c = {
    getRelays: () => Promise.resolve('0000000000000000000'),
    setRelays: () => {
      n += 1;
      return Promise.resolve(n < 3 ? 'Error: a network timeout error has occurred.' : 'OK');
    },
  };
  const r = await dk.controlRelays(c, cred, { 1: true });
  assert.strictEqual(r.reply, 'OK');
  assert.strictEqual(n, 3);
});

test('controlRelays: knownCurrent + verifyAfter=false runs only 1 SetRelays and 0 GetRelays', async () => {
  let getCalls = 0;
  const setCalls: string[] = [];
  const c = {
    getRelays: () => {
      getCalls += 1;
      return Promise.resolve('0000000000000000000');
    },
    setRelays: (_u: string, _p: string, _ph: string, _m: string, settings: string) => {
      setCalls.push(settings);
      return Promise.resolve('OK');
    },
  };
  const knownCurrent = dk.parseRelayStatus('0000000000000000000');
  const r = await dk.controlRelays(c, cred, { 0: true }, { knownCurrent, verifyAfter: false });
  assert.strictEqual(getCalls, 0);
  assert.deepStrictEqual(setCalls, ['M1000000000000000000']);
  assert.strictEqual(must(r.after[0]).code, '1');
  assert.strictEqual(must(r.after[0]).state, 'On');
  assert.strictEqual(must(r.after[1]).code, '0');
});

test('pulseRelay: returns right after SetRelays OPEN, holds safety timer & busy slot until background close completes', async () => {
  const timers = new Map<string, Record<string, unknown>>();
  let gateRow: Record<string, unknown> | null = null;
  const fakeStore = {
    key: crypto.randomBytes(32),
    db: {
      query: async (sql: string, params: unknown[] = []) => {
        // The gate read of requireSameConnection: the row as the database holds it (master code and DKS password encrypted).
        if (/^SELECT \* FROM managed_gates WHERE phone = \$1/i.test(sql)) {
          return {
            rows: gateRow && params[0] === gateRow.phone ? [gateRow] : [],
            rowCount: gateRow ? 1 : 0,
          };
        }
        if (/^INSERT INTO relay_timers/i.test(sql)) {
          const [phone, relay, release_at, set_by, created_at] = params;
          timers.set(`${dk.toText(phone)}:${dk.toText(relay)}`, {
            phone,
            relay,
            release_at,
            set_by,
            created_at,
            attempts: 0,
            last_error: null,
          });
          return { rows: [], rowCount: 1 };
        }
        if (/^SELECT \* FROM relay_timers WHERE phone = \$1 AND relay = \$2/i.test(sql)) {
          const row = timers.get(`${dk.toText(params[0])}:${dk.toText(params[1])}`);
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        if (/^DELETE FROM relay_timers WHERE phone = \$1 AND relay = \$2/i.test(sql)) {
          const existed = timers.delete(`${dk.toText(params[0])}:${dk.toText(params[1])}`);
          return { rows: [], rowCount: existed ? 1 : 0 };
        }
        return { rows: [], rowCount: 0 };
      },
    },
  };
  const fakeStoreAsStore = fakeStore as unknown as dk.Store;

  let relayState = '0000000000000000000';
  let getCalls = 0;
  const setCalls: string[] = [];
  const fakeDks = {
    getRelays: async () => {
      getCalls += 1;
      return relayState;
    },
    setRelays: async (_u: string, _p: string, _ph: string, _m: string, settings: string) => {
      setCalls.push(settings);
      relayState = settings.slice(1);
      return 'OK';
    },
  };

  const gateEvents = createGateEventBus();
  const seenEvents: GateSseEvent[] = [];
  const syncPushes: Array<{ phone: string; reason: string }> = [];
  const unsub = gateEvents.subscribe('5550100', (ev) => seenEvents.push(ev), {
    account: 'dksuser',
  });

  const jobs = createJobs({
    asGate: () => {
      throw new Error('unused');
    },
    capsOf: (g: Gate) => dk.capabilitiesFor(g, { enable1812Writes: false }),
    client: () => fakeDks as unknown as dk.DksCloudClient,
    effectiveRelayLabels: async () => ({}),
    transportFor: (g: Gate) => dk.createGateTransport(g, { client: () => fakeDks }),
    config: { schedules: { checkSeconds: 30 } } as dk.ServerConfig,
    defaults: {
      siteName: '',
      memorySize: '',
      areaCodes: '',
      modelNumber: '',
      antiPassBack: '',
      interface1816: '',
      dialDelay: '',
    },
    emitWebhook: () => {},
    GATE_CONFIG_KEYS: [],
    gateAlert: async () => ({ emailed: 0, pushed: 0 }),
    gateEvents,
    logged: () => () => {},
    notifyResidentCodeChanged: async () => {},
    prefsOf: async () => ({}),
    queueSnapshots: async () => ({}) as SnapRun,
    scheduledSnapshots: async () => ({}),
    sendGateSyncPush: async (phone: string, reason: string) => {
      syncPushes.push({ phone, reason });
    },
    serial: async <T>(_phone: string, fn: () => Promise<T>) => fn(),
    siteNameOf: async () => 'Test Gate',
    store: fakeStoreAsStore,
  } as unknown as JobsDeps);

  const gate: Gate = {
    phoneNumber: '5550100',
    systemFamily: 'series30',
    connType: 'dks_cellular',
    boardInfo: null,
    boardModel: null,
    boardRevision: null,
    memPlus: null,
    dkCloudEnabled: false,
    masterCode: '1234',
    dksUser: 'dksuser',
    dksPassword: 'pw',
    user: 'dksuser',
    password: 'pw',
    role: 'resident',
    actor: 'alice',
    dir: '/tmp/test-gate',
    addedBy: 'admin',
    addedAt: new Date().toISOString(),
  };

  gateRow = {
    phone: '5550100',
    master_code: encrypt(fakeStoreAsStore, '1234'),
    dks_user: 'dksuser',
    dks_password: encrypt(fakeStoreAsStore, 'pw'),
    system_family: gate.systemFamily,
    conn_type: gate.connType,
    added_by: 'admin',
    added_at: gate.addedAt,
  };

  const startedAt = Date.now();
  const res = await jobs.pulseRelay(gate, 0, 2);
  const elapsedMs = Date.now() - startedAt;

  // Resolved immediately after OPEN (1 GetRelays + 1 SetRelays), well before the 2s hold elapses.
  assert.deepStrictEqual(res, { alreadyOpen: false });
  assert.ok(elapsedMs < 1000, `expected immediate return, got ${elapsedMs}ms`);
  assert.strictEqual(getCalls, 1);
  assert.deepStrictEqual(setCalls, ['M1000000000000000000']);
  assert.strictEqual(timers.has('5550100:0'), true, 'safety timer remains armed while open');
  assert.strictEqual(
    await jobs.accountBusy(gate),
    true,
    'account slot held until background release finishes',
  );
  assert.strictEqual(
    jobs.jobsIdle(),
    false,
    'jobsIdle stays false until background release finishes',
  );

  // Wait for background release to finish (2s pulse + margin).
  const deadline = Date.now() + 4000;
  while (!jobs.jobsIdle() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  unsub();

  assert.strictEqual(jobs.jobsIdle(), true, 'jobsIdle becomes true after background release');
  assert.strictEqual(await jobs.accountBusy(gate), false);
  assert.strictEqual(timers.has('5550100:0'), false, 'safety timer cleared after background close');
  assert.deepStrictEqual(setCalls, ['M1000000000000000000', 'M0000000000000000000']);
  assert.strictEqual(
    getCalls,
    2,
    'only 1 pre-open GetRelays + 1 pre-close GetRelays (0 post-SetRelays readbacks)',
  );
  assert.deepStrictEqual(syncPushes, [{ phone: '5550100', reason: 'buzz_done' }]);
  assert.ok(seenEvents.some((ev) => ev.type === 'relay' && ev.reason === 'buzz_open'));
  assert.ok(seenEvents.some((ev) => ev.type === 'relay' && ev.reason === 'buzz_done'));
  assert.ok(seenEvents.some((ev) => ev.type === 'status' && ev.status.available === true));
});

test('GateEventBus: delivers gate and shared-account events and closes cleanly on shutdown', () => {
  const bus = createGateEventBus();
  const aEvents: GateSseEvent[] = [];
  const bEvents: GateSseEvent[] = [];
  let closedCount = 0;

  bus.subscribe('555-0100', (ev) => aEvents.push(ev), {
    account: 'acct1',
    close: () => {
      closedCount += 1;
    },
  });
  bus.subscribe('555-0200', (ev) => bEvents.push(ev), {
    account: 'acct1',
    close: () => {
      closedCount += 1;
    },
  });

  bus.emit('5550100', { type: 'relay', reason: 'relay_changed' });
  bus.emitForAccount('acct1', '5550100', {
    type: 'status',
    status: { available: false, busyReason: 'relay', percent: 50 },
  });

  assert.strictEqual(aEvents.length, 1);
  assert.strictEqual(must(aEvents[0]).type, 'relay');
  assert.strictEqual(bEvents.length, 1);
  assert.strictEqual(must(bEvents[0]).type, 'status');

  bus.closeAll();
  assert.strictEqual(closedCount, 2);

  // Emitting after closeAll delivers nothing.
  bus.emit('5550100', { type: 'relay', reason: 'buzz_done' });
  assert.strictEqual(aEvents.length, 1);
});

test('commandRelaysOf / allOpenableRelays: Series-30 Tracker relay mapping', () => {
  const trackerPrefs = { tracker: { enabled: true, tracker1: true, tracker2: true } };
  assert.deepStrictEqual(dk.commandRelaysOf(trackerPrefs), [1, 2]);
  assert.deepStrictEqual(dk.allOpenableRelays(null), [0, 1, 2]);
  assert.deepStrictEqual(
    dk.allOpenableRelays(trackerPrefs),
    [0, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18],
  );
});
