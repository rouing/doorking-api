// Run with: node --test api/test/wave1-prefs-locks.test.ts
// Wave 1 Track 1B: LockManager unification, armed lease expiry timers, buzz timer drain,
// withGateDelete concurrency guard, transactional PUT /prefs nested merge, conditional 1812
// relayLabels 409, scheduler getSchedule DB failure skip, and GET /settings boardInfo.notices.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as dk from '../index.ts';
import {
  ANSWER_ON_RINGS_OFFSET,
  blankData1812,
  DATA1812_FILE,
  EMAIL_SMTP_PORT_OFFSET,
  encodeMasterCode1812,
  EXPANSION_RELAY_COUNT_OFFSET,
  HANG_UP_OFFSET,
  NUMBER_RINGS_OFFSET,
  RELAY_COUNT,
  RELAY_STRIDE,
  RELAY_TONE_NONE,
  RELAYS_OFFSET,
  STRIKE_TIME_MIN_OFFSET,
  STRIKE_TIME_TRIES_OFFSET,
  SYSTEM_ATT_NUM_OFFSET,
  TALK_TIME_OFFSET,
} from '../src/board-1812.ts';
import type { Modules } from '../web/modules.ts';
import type { Gate, JobState, LocalSyncLease } from '../web/context.ts';
import { createLockManager, DELETING_GATE_TEXT } from '../web/jobs/lock-manager.ts';
import { createScheduler } from '../web/jobs/scheduler.ts';
import type { Transfers } from '../web/jobs/transfers.ts';
import { GATE_A, PW, signIn, syntheticGate, withServer } from './helpers/gate-cache-harness.ts';
import { must } from './helpers/assert.ts';

type CallFn = (
  method: string,
  route: string,
  opts?: { body?: unknown; cookie?: string },
) => Promise<{ status: number; body: Record<string, unknown>; cookie: string }>;
interface ServerCtx {
  app: { modules: Modules };
  store: dk.Store;
  call: CallFn;
}

function makeTestGate(phoneNumber = '5550100'): Gate {
  return {
    phoneNumber,
    systemFamily: 'series30',
    connType: 'dks_cellular',
    masterCode: '1234',
    dksUser: 'testuser',
    dksPassword: 'secret',
    dksPhone: '',
    netHost: '',
    netPort: undefined,
    serialDevice: '',
    serialBaud: undefined,
    bridgeDevice: '',
    boardModel: null,
    boardRevision: null,
    memPlus: null,
    dkCloudEnabled: false,
    addedBy: 'alice',
    addedAt: '2026-12-01T00:00:00.000Z',
    boardInfo: null,
    role: 'admin',
    actor: 'alice',
    user: 'alice',
    password: '',
    dir: '/tmp/dk-wave1-test',
  };
}

function make1812Image(): Buffer {
  const buf = blankData1812();
  buf.fill(0, 0x000b, 0x0049);
  buf.fill(0, 0x0110, 0x0239);
  buf.fill(0, 0x023b, 0x0270);
  buf.fill(0, 0x02d1, 0x0321);
  buf.fill(0, 0x0321, 0x053d);
  buf.fill(0, 0x053d, 0x06c1);
  buf.fill(0, 0x178d, 0x17d2);
  encodeMasterCode1812(buf, '1234');
  buf[TALK_TIME_OFFSET] = 60;
  buf[NUMBER_RINGS_OFFSET] = 4;
  buf[HANG_UP_OFFSET] = 3;
  buf[ANSWER_ON_RINGS_OFFSET] = 2;
  buf[SYSTEM_ATT_NUM_OFFSET] = 5;
  buf[STRIKE_TIME_TRIES_OFFSET] = 3;
  buf[STRIKE_TIME_MIN_OFFSET] = 2;
  buf.writeUInt16LE(587, EMAIL_SMTP_PORT_OFFSET);
  buf[EXPANSION_RELAY_COUNT_OFFSET] = 2;
  for (let i = 0; i < RELAY_COUNT; i++) {
    const off = RELAYS_OFFSET + i * RELAY_STRIDE;
    buf[off + 0x0f] = 5;
    buf[off + 0x10] = RELAY_TONE_NONE;
    buf[off + 0x11] = RELAY_TONE_NONE;
    buf[off + 0x12] = RELAY_TONE_NONE;
    buf[off + 0x13] = RELAY_TONE_NONE;
  }
  buf.write('Main Gate', RELAYS_OFFSET, 'ascii');
  buf.write('Pedestrian', RELAYS_OFFSET + RELAY_STRIDE, 'ascii');
  return buf;
}

function makeFakeLockDeps() {
  return {
    siteNameOf: async () => '',
    store: {} as dk.Store,
  };
}

test('LockManager: pure reads do not mutate expired leases; armed timer expires once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
  const lm = createLockManager(makeFakeLockDeps());
  const gate = makeTestGate('5550101');
  const expired: { phone: string; state: string; leaseId: string }[] = [];
  lm.setLeaseExpiryHandler((phone, failedJob, lease) => {
    expired.push({ phone, state: failedJob.state, leaseId: lease.leaseId });
  });

  const lease: LocalSyncLease = {
    leaseId: 'lease-1',
    actor: 'alice',
    tokenHash: 'hash',
    what: 'residents',
    phase: 'reading',
    createdAt: Date.now() - 5000,
    expiresAt: Date.now() + 1000,
    hardDeadline: Date.now() + 60_000,
  };
  const job: JobState = {
    state: 'running',
    phoneNumber: gate.phoneNumber,
    account: lm.lockKeyOf(gate),
    localSync: true,
    lease,
    log: [],
  };
  lm.jobs.set(gate.phoneNumber, job);

  // Advance clock past expiry without arming: pure reads treat expired lease as not busy without mutating the job map.
  t.mock.timers.tick(1500);
  assert.equal(lm.currentJob(gate.phoneNumber).state, 'running');
  assert.equal(await lm.accountBusy(gate), false);
  assert.equal(lm.jobs.get(gate.phoneNumber)?.state, 'running');
  assert.equal(expired.length, 0);

  // Armed expiry timer fires once and clears the lease.
  lm.armLeaseTimer(gate.phoneNumber, Date.now() + 500);
  t.mock.timers.tick(500);
  await lm.pruneExpiredLease(gate.phoneNumber);
  assert.deepEqual(expired, [{ phone: gate.phoneNumber, state: 'failed', leaseId: 'lease-1' }]);
  assert.equal(lm.currentJob(gate.phoneNumber).state, 'failed');
  assert.equal(lm.currentJob(gate.phoneNumber).lease, undefined);
  assert.equal(await lm.accountBusy(gate), false);

  // clearLeaseTimer prevents expiry for a fresh lease.
  const lease2: LocalSyncLease = { ...lease, leaseId: 'lease-2', expiresAt: Date.now() + 500 };
  lm.jobs.set(gate.phoneNumber, {
    state: 'running',
    phoneNumber: gate.phoneNumber,
    account: lm.lockKeyOf(gate),
    localSync: true,
    lease: lease2,
    log: [],
  });
  lm.armLeaseTimer(gate.phoneNumber, lease2.expiresAt);
  await lm.clearLeaseTimer(gate.phoneNumber);
  t.mock.timers.tick(1000);
  assert.equal(lm.currentJob(gate.phoneNumber).state, 'running');
  assert.equal(expired.length, 1);
  lm.forgetJob(gate.phoneNumber);
});

test('LockManager: withGateDelete blocks concurrent acquire/delete/hold and cleans up on throw', async () => {
  const lm = createLockManager(makeFakeLockDeps());
  const gate = makeTestGate('5550102');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const deleting = lm.withGateDelete(gate, async () => {
    entered.resolve();
    await release.promise;
    return 'deleted';
  });
  await entered.promise;

  assert.equal(lm.isDeleting(gate.phoneNumber), true);
  assert.equal(await lm.accountBusy(gate), true);
  assert.deepEqual(lm.holdUnlessSending(gate), [409, { error: DELETING_GATE_TEXT }]);
  await assert.rejects(
    () => lm.acquireAccount(gate),
    (err: Error & { status?: number }) => err.status === 409,
  );
  await assert.rejects(
    () => lm.withGateDelete(gate, async () => 'dup'),
    (err: Error & { status?: number }) => err.status === 409,
  );

  release.resolve();
  assert.equal(await deleting, 'deleted');
  assert.equal(lm.isDeleting(gate.phoneNumber), false);
  assert.equal(await lm.accountBusy(gate), false);

  await assert.rejects(
    () =>
      lm.withGateDelete(gate, async () => {
        throw new Error('boom');
      }),
    /boom/,
  );
  assert.equal(lm.isDeleting(gate.phoneNumber), false);
  assert.equal(await lm.accountBusy(gate), false);
});

test('LockManager: buzz timer tracking keeps connectionsIdle false until cleared', () => {
  const lm = createLockManager(makeFakeLockDeps());
  assert.equal(lm.connectionsIdle(), true);
  const timer = setTimeout(() => {}, 10_000);
  timer.unref();
  lm.trackBuzzTimer('5550103', timer);
  assert.equal(lm.activeBuzzTimers(), 1);
  assert.equal(lm.connectionsIdle(), false);
  lm.clearBuzzTimer('5550103', timer);
  clearTimeout(timer);
  assert.equal(lm.activeBuzzTimers(), 0);
  assert.equal(lm.connectionsIdle(), true);
});

test('scheduler: skips queued schedule when getSchedule throws on DB failure', async () => {
  const phone = '5550104';
  const lm = createLockManager(makeFakeLockDeps());
  const gate = makeTestGate(phone);
  let ran = false;
  const scheduleReadFailed = Promise.withResolvers<void>();
  const fakeStore = {
    pool: {
      query: async (sql: string) => {
        if (/FROM managed_gates/i.test(sql)) {
          return {
            rows: [
              {
                phone,
                system_family: 'series30',
                conn_type: 'dks_cellular',
                master_code: dk.encrypt(fakeStore as unknown as dk.Store, '1234'),
                dks_user: 'testuser',
                dks_password: dk.encrypt(fakeStore as unknown as dk.Store, 'secret'),
                dks_phone: '',
                net_host: '',
                net_port: null,
                serial_device: '',
                serial_baud: null,
                bridge_device: '',
                board_model: null,
                board_revision: null,
                mem_plus: null,
              },
            ],
          };
        }
        if (/FROM schedules/i.test(sql)) {
          scheduleReadFailed.resolve();
          throw new Error('simulated db read error');
        }
        return { rows: [] };
      },
    },
    db: null as unknown,
    key: Buffer.alloc(32),
    schema: 'public',
  };
  fakeStore.db = fakeStore.pool;

  const sched = createScheduler(
    {
      asGate: () => gate,
      baseCapsOf: () => ({ serverInitiated: true }) as never,
      bridgeLinks: { connected: () => false, onReady: () => {} } as never,
      capsOf: () => ({ serverInitiated: true }) as never,
      config: { schedules: { checkSeconds: 60 }, dks: { enable1812Writes: false } } as never,
      effectiveRelayLabels: async () => ({}),
      gateAlert: async () => {},
      gateEvents: { emit: () => {} } as never,
      logged: () => () => {},
      scheduledSnapshots: async () => {
        ran = true;
        return {};
      },
      store: fakeStore as unknown as dk.Store,
      transportFor: () => ({}) as never,
    } as never,
    lm,
    {
      broadcastRelayChange: () => {},
      jobStatusFor: () => ({ available: true, percent: null, phase: null }),
      prepareGateSend: async () => ({}),
      publicJobFor: () => ({ state: 'idle', log: [] }),
      startPull: async () => {
        ran = true;
        return {} as JobState;
      },
      startSend: async () => {
        ran = true;
        return {} as JobState;
      },
    } as unknown as Transfers,
  );

  const queued = await sched.queueSchedule(
    {
      id: 'sch-1',
      phoneNumber: phone,
      enabled: true,
      action: 'pull_residents',
      days: [1],
      time: '09:00',
      timezone: 'UTC',
      lastRunAt: null,
      lastResult: null,
    } as never,
    true,
  );
  assert.equal(queued, true);
  await scheduleReadFailed.promise;
  // Flush microtasks after the rejected getSchedule so finally clears runningSchedules.
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(ran, false);
  assert.equal(lm.runningSchedules.size, 0);
});

test(
  'PUT /prefs nested key-by-key merge, explicit clear, and atomic rollback on mid-tx DB failure',
  withServer(async ({ store, call }: ServerCtx) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const syn = syntheticGate();
    await dk.applyPull(
      store,
      GATE_A.phoneNumber,
      { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
      255,
      new Date('2026-12-01T10:00:00Z'),
    );
    const cookie = await signIn(call, 'alice', PW);

    const first = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
      cookie,
      body: {
        gateConfig: {
          siteName: 'North Entry',
          memorySize: '64K',
          areaCodes: '255 Area Codes',
          antiPassBack: 'N',
          interface1816: 'N',
        },
        features: { floors: true, elevators: false },
        tracker: { enabled: true, tracker1: true, tracker2: false },
        alerts: {
          extraRecipients: [{ email: 'ops@example.org', categories: ['gateFailures'] }],
          repeatedDenied: { enabled: true, threshold: 5, windowMinutes: 10 },
        },
      },
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));

    // Partial update preserves omitted nested keys and clears siteName with explicit "".
    const patch = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
      cookie,
      body: {
        gateConfig: { siteName: '' },
        features: { floors: false },
        tracker: { tracker2: true },
        alerts: { repeatedDenied: { threshold: 8 } },
      },
    });
    assert.equal(patch.status, 200, JSON.stringify(patch.body));
    const cfg = patch.body.gateConfig as Record<string, unknown>;
    const alerts = patch.body.alerts as Record<string, unknown>;
    const repeated = alerts.repeatedDenied as Record<string, unknown>;
    assert.equal(cfg.siteName, '');
    assert.equal(cfg.memorySize, '64K');
    assert.equal(cfg.areaCodes, '255 Area Codes');
    assert.deepEqual(patch.body.features, { floors: false, elevators: false });
    assert.deepEqual(patch.body.tracker, { enabled: true, tracker1: true, tracker2: true });
    assert.deepEqual(alerts.extraRecipients, [
      { email: 'ops@example.org', categories: ['gateFailures'] },
    ]);
    assert.equal(repeated.enabled, true);
    assert.equal(repeated.threshold, 8);
    assert.equal(repeated.windowMinutes, 10);

    // Force a mid-transaction DB failure when writing history so area-code conversion + prefs roll back together.
    const historyBefore = await dk.listHistory(store, GATE_A.phoneNumber);
    const namesBefore = await dk.readCacheFile(store, GATE_A.phoneNumber, 'names.bin');
    const origConnect = store.pool.connect.bind(store.pool);
    let injected = false;
    let patchedClient: { restore: () => void } | null = null;
    store.pool.connect = ((cb?: unknown) => {
      if (typeof cb === 'function') {
        return (origConnect as (callback: unknown) => unknown)(cb);
      }
      return origConnect().then((client) => {
        const origQuery = client.query.bind(client);
        patchedClient = {
          restore: () => {
            client.query = origQuery;
          },
        };
        client.query = ((...args: unknown[]) => {
          const sql = args[0];
          if (!injected && typeof sql === 'string' && /INSERT INTO history/i.test(sql)) {
            injected = true;
            return Promise.reject(new Error('simulated history write failure'));
          }
          return Reflect.apply(origQuery, client, args) as unknown;
        }) as typeof client.query;
        return client;
      });
    }) as typeof store.pool.connect;
    try {
      const fail = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
        cookie,
        body: {
          gateConfig: { siteName: 'Should Roll Back', areaCodes: '10 Area Codes' },
          features: { floors: true },
        },
      });
      assert.equal(fail.status, 500, JSON.stringify(fail.body));
    } finally {
      store.pool.connect = origConnect;
      (patchedClient as { restore: () => void } | null)?.restore();
    }
    assert.equal(injected, true);
    const prefsAfter = await dk.getPrefs(store, GATE_A.phoneNumber);
    assert.equal(prefsAfter.gateConfig?.siteName, '');
    assert.equal(prefsAfter.gateConfig?.areaCodes, '255 Area Codes');
    assert.equal(prefsAfter.features?.floors, false);
    const namesAfter = await dk.readCacheFile(store, GATE_A.phoneNumber, 'names.bin');
    assert.ok(namesAfter.data.equals(namesBefore.data));
    assert.equal((await dk.listHistory(store, GATE_A.phoneNumber)).length, historyBefore.length);
  }),
);

test(
  'Series 1812 PUT /prefs enforces unconditional relayLabels 409 and GET /settings includes boardInfo',
  withServer(async ({ store, call }: ServerCtx) => {
    const phone = '5550189';
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      { ...GATE_A, phoneNumber: phone, systemFamily: 'series1812' },
      'alice',
    );
    await dk.applyPull(
      store,
      phone,
      { [DATA1812_FILE]: make1812Image() },
      null,
      new Date('2026-12-01T10:00:00Z'),
    );
    const cookie = await signIn(call, 'alice', PW);

    const settings = await call('GET', `/api/gates/${phone}/settings`, { cookie });
    assert.equal(settings.status, 200, JSON.stringify(settings.body));
    assert.equal(settings.body.boardInfo, null);

    const prefs = await call('GET', `/api/gates/${phone}/prefs`, { cookie });
    assert.equal(prefs.status, 200, JSON.stringify(prefs.body));

    // Echoing current effective labels is unconditionally rejected with 409.
    const echoed = await call('PUT', `/api/gates/${phone}/prefs`, {
      cookie,
      body: { relayLabels: prefs.body.relayLabels },
    });
    assert.equal(echoed.status, 409, JSON.stringify(echoed.body));
    assert.match(String(echoed.body.error), /PUT \/settings/i);

    // Modifying any relay label on 1812 via PUT /prefs is rejected with 409 pointing to PUT /settings.
    const currentLabels = prefs.body.relayLabels as Record<string, string>;
    const modified = await call('PUT', `/api/gates/${phone}/prefs`, {
      cookie,
      body: { relayLabels: { ...currentLabels, '0': 'Changed Label' } },
    });
    assert.equal(modified.status, 409, JSON.stringify(modified.body));
    assert.match(String(modified.body.error), /PUT \/settings/i);

    // Explicit null relayLabels on 1812 via PUT /prefs is also rejected with 409.
    const nulled = await call('PUT', `/api/gates/${phone}/prefs`, {
      cookie,
      body: { relayLabels: null },
    });
    assert.equal(nulled.status, 409, JSON.stringify(nulled.body));
    assert.match(String(nulled.body.error), /PUT \/settings/i);
  }),
);

test(
  'prefsReply omits legacy gateConfig.modelNumber without altering stored row or logging a gateConfig change',
  withServer(async ({ store, call }: ServerCtx) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const syn = syntheticGate();
    await dk.applyPull(
      store,
      GATE_A.phoneNumber,
      { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
      255,
      new Date('2026-12-01T10:00:00Z'),
    );
    await store.pool.query(
      `INSERT INTO prefs (phone, data) VALUES ($1, $2::jsonb) ON CONFLICT (phone) DO UPDATE SET data = excluded.data`,
      [
        GATE_A.phoneNumber,
        JSON.stringify({
          gateConfig: { siteName: 'Legacy Gate', modelNumber: '1833/1835/1837/1838' },
        }),
      ],
    );
    const cookie = await signIn(call, 'alice', PW);

    const got = await call('GET', `/api/gates/${GATE_A.phoneNumber}/prefs`, { cookie });
    assert.equal(got.status, 200, JSON.stringify(got.body));
    const gotConfig = got.body.gateConfig as Record<string, unknown>;
    assert.equal(gotConfig.siteName, 'Legacy Gate');
    assert.equal('modelNumber' in gotConfig, false);
    assert.equal('areaCodes' in gotConfig, false);

    const put = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
      cookie,
      body: { features: { floors: true } },
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const putConfig = put.body.gateConfig as Record<string, unknown>;
    assert.equal(putConfig.siteName, 'Legacy Gate');
    assert.equal('modelNumber' in putConfig, false);
    assert.equal('areaCodes' in putConfig, false);

    const history = await dk.listHistory(store, GATE_A.phoneNumber);
    assert.equal(history.length, 1);
    assert.doesNotMatch(must(history[0]).summary, /gate config/i);
    const rawHistory = await dk.one<{
      prefs: { before?: { gateConfig?: unknown }; after?: { gateConfig?: unknown } } | null;
    }>(
      store,
      "SELECT data->'prefs' AS prefs FROM history WHERE phone = $1 ORDER BY seq DESC LIMIT 1",
      [dk.phoneDigits(GATE_A.phoneNumber)],
    );
    assert.equal(rawHistory?.prefs?.before?.gateConfig, undefined);
    assert.equal(rawHistory?.prefs?.after?.gateConfig, undefined);

    const stored = await dk.getPrefs(store, GATE_A.phoneNumber);
    assert.equal((stored.gateConfig as Record<string, unknown>).modelNumber, '1833/1835/1837/1838');
  }),
);

test(
  'POST /delete-data rejects 409 while gate lock is held and succeeds after release',
  withServer(async ({ app, store, call }: ServerCtx) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const cookie = await signIn(call, 'alice', PW);
    assert.equal(
      (await call('POST', '/api/me/step-up', { cookie, body: { password: PW } })).status,
      200,
    );
    const gate = {
      ...must(await dk.getGate(store, GATE_A.phoneNumber)),
      role: 'admin' as const,
      actor: 'alice',
      user: 'alice',
      password: '',
      dir: '/tmp/dk-del',
    };

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const lockPromise = app.modules.jobs.withAccount(gate, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;

    try {
      const busyRes = await call('POST', `/api/gates/${GATE_A.phoneNumber}/delete-data`, {
        cookie,
        body: { confirm: true },
      });
      assert.equal(busyRes.status, 409, JSON.stringify(busyRes.body));
    } finally {
      release.resolve();
      await lockPromise;
    }

    const okRes = await call('POST', `/api/gates/${GATE_A.phoneNumber}/delete-data`, {
      cookie,
      body: { confirm: true },
    });
    assert.equal(okRes.status, 200, JSON.stringify(okRes.body));
  }),
);

test('LockManager: withGateDelete coordinates bidirectionally with withBridgeLock on owned bridges', async () => {
  const lm = createLockManager(makeFakeLockDeps());
  const gate = makeTestGate('5550199');
  const bridgeId = 'bridge-owned-1';

  // Bridge lock held -> withGateDelete refuses 409.
  const bridgeEntered = Promise.withResolvers<void>();
  const bridgeRelease = Promise.withResolvers<void>();
  const bridgeTask = lm.withBridgeLock(bridgeId, async () => {
    bridgeEntered.resolve();
    await bridgeRelease.promise;
    return 'bridge-done';
  });
  await bridgeEntered.promise;
  await assert.rejects(
    () => lm.withGateDelete(gate, async () => 'deleted', [bridgeId]),
    (err: Error & { status?: number }) => err.status === 409,
  );
  bridgeRelease.resolve();
  assert.equal(await bridgeTask, 'bridge-done');

  // Gate delete held -> withBridgeLock on owned bridge refuses 409.
  const delEntered = Promise.withResolvers<void>();
  const delRelease = Promise.withResolvers<void>();
  const delTask = lm.withGateDelete(gate, async () => {
    delEntered.resolve();
    await delRelease.promise;
    return 'deleted';
  }, [bridgeId]);
  await delEntered.promise;
  await assert.rejects(
    () => lm.withBridgeLock(bridgeId, async () => 'nope'),
    (err: Error & { status?: number }) => err.status === 409,
  );
  delRelease.resolve();
  assert.equal(await delTask, 'deleted');

  // Both released -> both can run again.
  assert.equal(await lm.withBridgeLock(bridgeId, async () => 'ok'), 'ok');
});
