/**
 * Wave 2 Round 2 regression tests for scheduler ownership, shutdown draining,
 * single-process self-reclaim prevention, and unified pull/send 409 acquisition retry.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as dk from '../index.ts';
import type { Gate, JobState } from '../web/context.ts';
import { createLockManager, type AccountHold, type LockManager } from '../web/jobs/lock-manager.ts';
import type { PreparedSend } from '../web/jobs/helpers.ts';
import { createScheduler } from '../web/jobs/scheduler.ts';
import type { Transfers } from '../web/jobs/transfers.ts';
import { must } from './helpers/assert.ts';
import {
  GATE_A,
  PHONE,
  setTalkTime,
  syntheticGate,
  withStore,
} from './helpers/gate-cache-harness.ts';

function makeGate(phone = PHONE): Gate {
  return {
    phoneNumber: phone,
    systemFamily: 'series30',
    connType: 'dks_cellular',
    masterCode: '1234',
    dksUser: GATE_A.dksUser,
    dksPassword: GATE_A.dksPassword,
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
    boardInfo: null,
    addedBy: 'sched-admin',
    addedAt: '2026-01-01T00:00:00.000Z',
    dir: '',
    role: 'admin',
    actor: 'sched-admin',
    user: GATE_A.dksUser,
    password: GATE_A.dksPassword,
  };
}

// Polls jobsIdle/runningSchedules because createScheduler exposes no completion event and waits on timers/promises delay(2000).
async function waitFor(pred: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for: ${label}`);
    const tick = Promise.withResolvers<void>();
    setTimeout(tick.resolve, 20);
    await tick.promise;
  }
}

async function seedGateAndUser(store: dk.Store): Promise<void> {
  await dk.createUser(store, {
    username: 'sched-admin',
    password: 'TestPassword!234',
    createdBy: 'test',
    mustChangePassword: false,
  });
  await dk.registerGate(store, GATE_A, 'sched-admin');
}

interface HarnessOptions {
  store: dk.Store;
  lm?: LockManager;
  onStartPull?: (gate: Gate) => Promise<JobState>;
  onStartSend?: (gate: Gate) => Promise<JobState>;
  onPrepareSend?: (gate: Gate) => Promise<PreparedSend>;
}

function makeSchedulerHarness(opts: HarnessOptions) {
  const gate = makeGate();
  const lm =
    opts.lm ?? createLockManager({ siteNameOf: async () => 'Test Gate', store: opts.store });
  const alerts: string[] = [];
  let pullCalls = 0;
  let sendCalls = 0;

  const sched = createScheduler(
    {
      asGate: (rec: dk.GateRecord, role: Gate['role'], actor: string): Gate => ({
        ...rec,
        dir: '',
        role,
        actor,
        user: rec.dksUser,
        password: rec.dksPassword,
      }),
      baseCapsOf: () => ({ serverInitiated: true, writesEnabled: true, liveRelays: true }) as never,
      bridgeLinks: undefined,
      capsOf: () => ({ serverInitiated: true, writesEnabled: true, liveRelays: true }) as never,
      config: {
        schedules: { checkSeconds: 60 },
        transports: { bridge: { enabled: false } },
      } as never,
      effectiveRelayLabels: async () => ({}),
      gateAlert: async (_phone: string, title: string) => {
        alerts.push(title);
      },
      gateEvents: { emit: () => {} } as never,
      logged: () => () => {},
      scheduledSnapshots: async () => ({}),
      store: opts.store,
      transportFor: () => ({}) as never,
    } as never,
    lm,
    {
      broadcastRelayChange: () => {},
      jobStatusFor: () => ({ available: true, percent: null, phase: null }),
      prepareGateSend: async (g: Gate) =>
        opts.onPrepareSend
          ? opts.onPrepareSend(g)
          : ({
              files: {},
              storedFiles: {},
              counts: {},
              mode: 255,
              sendBlockers: [],
            } as unknown as PreparedSend),
      publicJobFor: () => ({ state: 'idle', log: [] }),
      startPull: async (g: Gate, _what: dk.PullKind, claim: AccountHold) => {
        pullCalls += 1;
        const adopted = lm.adoptClaim(claim);
        try {
          return opts.onStartPull ? await opts.onStartPull(g) : { state: 'done', log: [] };
        } finally {
          await adopted.release('done');
        }
      },
      startSend: async (g: Gate, _prepared: PreparedSend, claim: AccountHold) => {
        sendCalls += 1;
        const adopted = lm.adoptClaim(claim);
        try {
          return opts.onStartSend ? await opts.onStartSend(g) : { state: 'done', log: [] };
        } finally {
          await adopted.release('done');
        }
      },
    } as unknown as Transfers,
  );

  return {
    gate,
    lm,
    sched,
    alerts,
    counts: () => ({ pullCalls, sendCalls }),
  };
}

function wrapStoreQueries(
  store: dk.Store,
  intercept: (sql: string, runOrig: () => Promise<unknown>) => Promise<unknown>,
): dk.Store {
  const origQuery = store.db.query.bind(store.db);
  const wrappedDb = Object.create(store.db) as typeof store.db;
  wrappedDb.query = ((...args: unknown[]) => {
    const runOrig = () => Reflect.apply(origQuery, store.db, args) as Promise<unknown>;
    const sql = args[0];
    return typeof sql === 'string' ? intercept(sql, runOrig) : runOrig();
  }) as typeof store.db.query;
  return { ...store, db: wrappedDb };
}

async function insertDueRun(store: dk.Store, scheduleId: string, offsetMs = 0): Promise<number> {
  const dueAt = new Date(Date.now() - 60_000 - offsetMs).toISOString();
  const row = must(
    await dk.one<{ id: number }>(
      store,
      `INSERT INTO schedule_runs (schedule_id, phone, due_at, status)
       VALUES ($1, $2, $3, 'queued')
       RETURNING id`,
      [scheduleId, PHONE, dueAt],
    ),
  );
  return row.id;
}

test(
  'stopping while account is held leaves both queued runs queued, unlocked, with no alert',
  withStore(async (store) => {
    await seedGateAndUser(store);
    const sch1 = must(
      await dk.saveSchedule(store, PHONE, 'sched-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['residents'],
        enabled: true,
      }),
    );
    const sch2 = must(
      await dk.saveSchedule(store, PHONE, 'sched-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:01',
        actions: ['transactions'],
        enabled: true,
      }),
    );
    const runId1 = await insertDueRun(store, sch1.id, 2_000);
    const runId2 = await insertDueRun(store, sch2.id, 1_000);

    const { gate, lm, sched, alerts, counts } = makeSchedulerHarness({ store });
    const hold = await lm.acquireAccount(gate);
    await sched.checkSchedules();
    await waitFor(() => lm.runningSchedules.size === 1, 'first schedule running on account');
    lm.stopNewJobs();
    await lm.releaseAccountAsync(hold, 'done');
    await waitFor(() => sched.jobsIdle(), 'scheduler drained after stop');

    const rows = await dk.all<{
      id: string;
      status: string;
      locked_by: string | null;
      locked_until: string | null;
    }>(
      store,
      'SELECT id, status, locked_by, locked_until FROM schedule_runs WHERE id = ANY($1::bigint[]) ORDER BY id',
      [[runId1, runId2]],
    );
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.status, 'queued');
      assert.equal(row.locked_by, null);
      assert.equal(row.locked_until, null);
    }
    assert.equal(alerts.length, 0);
    assert.deepEqual(counts(), { pullCalls: 0, sendCalls: 0 });
  }),
);

test(
  'jobsIdle stays false until the last paused leftover queue settlement completes',
  withStore(async (store) => {
    await seedGateAndUser(store);
    const sch1 = must(
      await dk.saveSchedule(store, PHONE, 'sched-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['residents'],
        enabled: true,
      }),
    );
    const sch2 = must(
      await dk.saveSchedule(store, PHONE, 'sched-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:01',
        actions: ['transactions'],
        enabled: true,
      }),
    );
    await insertDueRun(store, sch1.id, 2_000);
    await insertDueRun(store, sch2.id, 1_000);

    const settleStarted = Promise.withResolvers<void>();
    const releaseSettle = Promise.withResolvers<void>();
    let queuedSettleCount = 0;
    const wrappedStore = wrapStoreQueries(store, (sql, runOrig) => {
      if (sql.includes('UPDATE schedule_runs') && sql.includes("SET status = 'queued'")) {
        queuedSettleCount += 1;
        if (queuedSettleCount === 2) {
          settleStarted.resolve();
          return releaseSettle.promise.then(runOrig);
        }
      }
      return runOrig();
    });

    const { gate, lm, sched, alerts } = makeSchedulerHarness({ store: wrappedStore });
    const hold = await lm.acquireAccount(gate);
    await sched.checkSchedules();
    await waitFor(() => lm.runningSchedules.size === 1, 'first schedule running on account');
    lm.stopNewJobs();
    await lm.releaseAccountAsync(hold, 'done');
    await settleStarted.promise;
    assert.equal(sched.jobsIdle(), false, 'jobsIdle must stay false while last settle runs');
    assert.equal(lm.runningSchedules.size > 0, true, 'runningSchedules held during drain');
    releaseSettle.resolve();
    await waitFor(() => sched.jobsIdle(), 'jobsIdle true once last settle completes');
    assert.equal(alerts.length, 0);
  }),
);

test(
  'paused worker A starts no transfer and writes no summary after worker B completes the run',
  withStore(async (store) => {
    await seedGateAndUser(store);
    const sch = must(
      await dk.saveSchedule(store, PHONE, 'sched-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['residents'],
        enabled: true,
      }),
    );
    const runId = await insertDueRun(store, sch.id);

    const workerAPaused = Promise.withResolvers<void>();
    const resumeWorkerA = Promise.withResolvers<void>();
    let workerASummaryWrites = 0;

    const storeA = wrapStoreQueries(store, (sql, runOrig) => {
      if (sql.includes('UPDATE schedules') && sql.includes('last_result')) {
        workerASummaryWrites += 1;
      }
      return runOrig();
    });

    const lmA = createLockManager({ siteNameOf: async () => 'Test Gate', store: storeA });
    const origAccountBusyA = lmA.accountBusy;
    const pausedLmA: LockManager = {
      ...lmA,
      accountBusy: async (g) => {
        workerAPaused.resolve();
        await resumeWorkerA.promise;
        return origAccountBusyA(g);
      },
    };
    const workerA = makeSchedulerHarness({ store: storeA, lm: pausedLmA });
    const workerB = makeSchedulerHarness({ store });

    await workerA.sched.checkSchedules();
    await workerAPaused.promise;

    await dk.run(
      store,
      `UPDATE schedule_runs SET locked_until = now() - interval '10 seconds' WHERE id = $1`,
      [runId],
    );

    await workerB.sched.checkSchedules();
    await waitFor(() => workerB.sched.jobsIdle(), 'worker B finished schedule run');
    assert.deepEqual(workerB.counts(), { pullCalls: 1, sendCalls: 0 });

    const afterB = must(
      await dk.one<{ last_run: string | null; last_result: string | null }>(
        store,
        'SELECT last_run, last_result FROM schedules WHERE id = $1',
        [sch.id],
      ),
    );
    assert.equal(afterB.last_result, 'done');

    resumeWorkerA.resolve();
    await waitFor(() => workerA.sched.jobsIdle(), 'worker A stopped after losing lease');

    assert.deepEqual(workerA.counts(), { pullCalls: 0, sendCalls: 0 });
    assert.equal(workerA.alerts.length, 0);
    assert.equal(workerASummaryWrites, 0);

    const afterA = must(
      await dk.one<{ last_run: string | null; last_result: string | null }>(
        store,
        'SELECT last_run, last_result FROM schedules WHERE id = $1',
        [sch.id],
      ),
    );
    assert.equal(afterA.last_result, 'done');
    assert.equal(afterA.last_run, afterB.last_run);
  }),
);

test(
  'expired lease of an active run in the same process executes strictly once',
  withStore(async (store) => {
    await seedGateAndUser(store);
    const sch = must(
      await dk.saveSchedule(store, PHONE, 'sched-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['residents'],
        enabled: true,
      }),
    );
    const runId = await insertDueRun(store, sch.id);

    const pullStarted = Promise.withResolvers<void>();
    const finishPull = Promise.withResolvers<void>();
    const { sched, alerts, counts } = makeSchedulerHarness({
      store,
      onStartPull: async () => {
        pullStarted.resolve();
        await finishPull.promise;
        return { state: 'done', log: [] };
      },
    });

    await sched.checkSchedules();
    await pullStarted.promise;
    assert.equal(counts().pullCalls, 1);

    await dk.run(
      store,
      `UPDATE schedule_runs SET locked_until = now() - interval '10 seconds' WHERE id = $1`,
      [runId],
    );

    await sched.checkSchedules();
    finishPull.resolve();
    await waitFor(() => sched.jobsIdle(), 'active run completed');

    assert.deepEqual(counts(), { pullCalls: 1, sendCalls: 0 });
    assert.equal(alerts.length, 0);
    const row = must(
      await dk.one<{ status: string }>(store, 'SELECT status FROM schedule_runs WHERE id = $1', [
        runId,
      ]),
    );
    assert.equal(row.status, 'done');
  }),
);

test(
  'scheduled send retries and succeeds when the account is taken between busy check and claim',
  withStore(async (store) => {
    await seedGateAndUser(store);
    const syn = syntheticGate();
    await dk.applyPull(
      store,
      PHONE,
      { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
      255,
      new Date('2026-12-01T10:00:00Z'),
    );
    await setTalkTime(store, 60);
    assert.equal((await dk.cacheStatus(store, PHONE)).edited, true);

    const sch = must(
      await dk.saveSchedule(store, PHONE, 'sched-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['send'],
        enabled: true,
      }),
    );
    const runId = await insertDueRun(store, sch.id);

    const baseLm = createLockManager({ siteNameOf: async () => 'Test Gate', store });
    let acquireCalls = 0;
    const lm: LockManager = {
      ...baseLm,
      acquireAccount: async (g, opts) => {
        acquireCalls += 1;
        if (acquireCalls === 1) throw dk.httpError('Account just became busy', 409);
        return baseLm.acquireAccount(g, opts);
      },
    };
    const { sched, alerts, counts } = makeSchedulerHarness({ store, lm });

    await sched.checkSchedules();
    await waitFor(() => sched.jobsIdle(), 'scheduled send retried and finished');

    assert.equal(acquireCalls, 2);
    assert.deepEqual(counts(), { pullCalls: 0, sendCalls: 1 });
    assert.equal(alerts.length, 0);
    const row = must(
      await dk.one<{ status: string }>(store, 'SELECT status FROM schedule_runs WHERE id = $1', [
        runId,
      ]),
    );
    assert.equal(row.status, 'done');
  }),
);

test(
  '409 thrown by prepareGateSend fails the scheduled send instead of retrying',
  withStore(async (store) => {
    await seedGateAndUser(store);
    const syn = syntheticGate();
    await dk.applyPull(
      store,
      PHONE,
      { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
      255,
      new Date('2026-12-01T10:00:00Z'),
    );
    await setTalkTime(store, 60);

    const sch = must(
      await dk.saveSchedule(store, PHONE, 'sched-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['send'],
        enabled: true,
      }),
    );
    const runId = await insertDueRun(store, sch.id);

    let prepareCalls = 0;
    const { sched, alerts, counts } = makeSchedulerHarness({
      store,
      onPrepareSend: async () => {
        prepareCalls += 1;
        throw dk.httpError('Directory changed during prepare', 409);
      },
    });

    await sched.checkSchedules();
    await waitFor(() => sched.jobsIdle(), 'scheduled send failed on prepare 409');

    assert.equal(prepareCalls, 1);
    assert.deepEqual(counts(), { pullCalls: 0, sendCalls: 0 });
    assert.equal(alerts.length, 1);
    const row = must(
      await dk.one<{ status: string }>(store, 'SELECT status FROM schedule_runs WHERE id = $1', [
        runId,
      ]),
    );
    assert.equal(row.status, 'failed');
  }),
);

test(
  'stop arriving during the post-claim ownership renewal prevents the transfer and requeues the run',
  withStore(async (store) => {
    await seedGateAndUser(store);
    const sch = must(
      await dk.saveSchedule(store, PHONE, 'sched-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['residents'],
        enabled: true,
      }),
    );
    const runId = await insertDueRun(store, sch.id);

    const renewalPaused = Promise.withResolvers<void>();
    const resumeRenewal = Promise.withResolvers<void>();
    let claimed = false;
    let pausedOnce = false;
    const wrappedStore = wrapStoreQueries(store, (sql, runOrig) => {
      if (
        claimed &&
        !pausedOnce &&
        sql.includes('UPDATE schedule_runs') &&
        sql.includes('SET locked_until = now()')
      ) {
        pausedOnce = true;
        renewalPaused.resolve();
        return resumeRenewal.promise.then(runOrig);
      }
      return runOrig();
    });

    const baseLm = createLockManager({ siteNameOf: async () => 'Test Gate', store: wrappedStore });
    const lm: LockManager = {
      ...baseLm,
      acquireAccount: async (g, opts) => {
        const hold = await baseLm.acquireAccount(g, opts);
        claimed = true;
        return hold;
      },
    };
    const { sched, alerts, counts } = makeSchedulerHarness({ store: wrappedStore, lm });
    await sched.checkSchedules();
    await renewalPaused.promise;
    assert.equal(claimed, true);
    lm.stopNewJobs();
    resumeRenewal.resolve();
    await waitFor(() => sched.jobsIdle(), 'scheduler stopped after post-claim renewal');

    assert.deepEqual(counts(), { pullCalls: 0, sendCalls: 0 });
    assert.equal(alerts.length, 0);
    const row = must(
      await dk.one<{ status: string; locked_by: string | null; locked_until: string | null }>(
        store,
        'SELECT status, locked_by, locked_until FROM schedule_runs WHERE id = $1',
        [runId],
      ),
    );
    assert.equal(row.status, 'queued');
    assert.equal(row.locked_by, null);
    assert.equal(row.locked_until, null);
  }),
);

test(
  'transient final settle failure retries without requeuing or executing the schedule twice',
  withStore(async (store) => {
    await seedGateAndUser(store);
    const sch = must(
      await dk.saveSchedule(store, PHONE, 'sched-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['residents'],
        enabled: true,
      }),
    );
    const runId = await insertDueRun(store, sch.id);

    let settleAttempts = 0;
    let queuedSettles = 0;
    const firstSettleFailed = Promise.withResolvers<void>();
    const wrappedStore = wrapStoreQueries(store, (sql, runOrig) => {
      if (sql.includes('UPDATE schedule_runs') && sql.includes("SET status = 'queued'")) {
        queuedSettles += 1;
      }
      if (sql.includes('WITH settled AS') && sql.includes('UPDATE schedule_runs')) {
        settleAttempts += 1;
        if (settleAttempts === 1) {
          return dk
            .run(
              store,
              `UPDATE schedule_runs SET locked_until = now() - interval '10 seconds' WHERE id = $1`,
              [runId],
            )
            .then(() => {
              firstSettleFailed.resolve();
              throw new Error('transient settle failure');
            });
        }
      }
      return runOrig();
    });

    const { sched, alerts, counts } = makeSchedulerHarness({ store: wrappedStore });
    await sched.checkSchedules();
    await firstSettleFailed.promise;
    // Run another tick while recordScheduleOutcome waits to retry the failed settle.
    await sched.checkSchedules();
    await waitFor(() => sched.jobsIdle(), 'retried settle finished');

    assert.equal(settleAttempts, 2);
    assert.equal(queuedSettles, 0);
    assert.deepEqual(counts(), { pullCalls: 1, sendCalls: 0 });
    assert.equal(alerts.length, 0);

    const runRow = must(
      await dk.one<{ status: string; locked_by: string | null; locked_until: string | null }>(
        store,
        'SELECT status, locked_by, locked_until FROM schedule_runs WHERE id = $1',
        [runId],
      ),
    );
    assert.equal(runRow.status, 'done');
    assert.equal(runRow.locked_by, null);
    assert.equal(runRow.locked_until, null);

    const schRow = must(
      await dk.one<{ last_result: string | null }>(
        store,
        'SELECT last_result FROM schedules WHERE id = $1',
        [sch.id],
      ),
    );
    assert.equal(schRow.last_result, 'done');
  }),
);

test(
  'transient final settle failure on a failed pull retries once, sends one alert, and marks run failed',
  withStore(async (store) => {
    await seedGateAndUser(store);
    const sch = must(
      await dk.saveSchedule(store, PHONE, 'sched-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['residents'],
        enabled: true,
      }),
    );
    const runId = await insertDueRun(store, sch.id);

    let settleAttempts = 0;
    let queuedSettles = 0;
    const firstSettleFailed = Promise.withResolvers<void>();
    const wrappedStore = wrapStoreQueries(store, (sql, runOrig) => {
      if (sql.includes('UPDATE schedule_runs') && sql.includes("SET status = 'queued'")) {
        queuedSettles += 1;
      }
      if (sql.includes('WITH settled AS') && sql.includes('UPDATE schedule_runs')) {
        settleAttempts += 1;
        if (settleAttempts === 1) {
          return dk
            .run(
              store,
              `UPDATE schedule_runs SET locked_until = now() - interval '10 seconds' WHERE id = $1`,
              [runId],
            )
            .then(() => {
              firstSettleFailed.resolve();
              throw new Error('transient settle failure');
            });
        }
      }
      return runOrig();
    });

    const { sched, alerts, counts } = makeSchedulerHarness({
      store: wrappedStore,
      onStartPull: async () => ({ state: 'failed', log: [], error: 'board offline' }),
    });
    await sched.checkSchedules();
    await firstSettleFailed.promise;
    await sched.checkSchedules();
    await waitFor(() => sched.jobsIdle(), 'retried failed settle finished');

    assert.equal(settleAttempts, 2);
    assert.equal(queuedSettles, 0);
    assert.deepEqual(counts(), { pullCalls: 1, sendCalls: 0 });
    assert.equal(alerts.length, 1);

    const runRow = must(
      await dk.one<{ status: string; locked_by: string | null; locked_until: string | null }>(
        store,
        'SELECT status, locked_by, locked_until FROM schedule_runs WHERE id = $1',
        [runId],
      ),
    );
    assert.equal(runRow.status, 'failed');
    assert.equal(runRow.locked_by, null);
    assert.equal(runRow.locked_until, null);

    const schRow = must(
      await dk.one<{ last_result: string | null; last_error: string | null }>(
        store,
        'SELECT last_result, last_error FROM schedules WHERE id = $1',
        [sch.id],
      ),
    );
    assert.equal(schRow.last_result, 'failed');
    assert.match(schRow.last_error ?? '', /board offline/);
  }),
);

test(
  'fenced final settle updating 0 rows emits no alert and leaves stolen summary untouched',
  withStore(async (store) => {
    await seedGateAndUser(store);
    const sch = must(
      await dk.saveSchedule(store, PHONE, 'sched-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['residents'],
        enabled: true,
      }),
    );
    const runId = await insertDueRun(store, sch.id);
    const otherWorkerRun = new Date('2026-12-20T12:00:00.000Z').toISOString();

    const { sched, alerts, counts } = makeSchedulerHarness({
      store,
      onStartPull: async () => {
        await dk.run(
          store,
          `UPDATE schedule_runs
           SET status = 'done', finished_at = now(), locked_by = NULL, locked_until = NULL
           WHERE id = $1`,
          [runId],
        );
        await dk.run(
          store,
          `UPDATE schedules
           SET last_run = $2, last_result = 'done', last_error = NULL
           WHERE id = $1`,
          [sch.id, otherWorkerRun],
        );
        return { state: 'failed', log: [], error: 'stale worker failure' };
      },
    });

    await sched.checkSchedules();
    await waitFor(() => sched.jobsIdle(), 'stale worker finished');

    assert.deepEqual(counts(), { pullCalls: 1, sendCalls: 0 });
    assert.equal(alerts.length, 0);

    const schRow = must(
      await dk.one<{
        last_run: Date | string | null;
        last_result: string | null;
        last_error: string | null;
      }>(store, 'SELECT last_run, last_result, last_error FROM schedules WHERE id = $1', [sch.id]),
    );
    assert.equal(schRow.last_result, 'done');
    assert.equal(schRow.last_error, null);
    assert.equal(
      schRow.last_run instanceof Date ? schRow.last_run.toISOString() : schRow.last_run,
      otherWorkerRun,
    );
  }),
);

test(
  'non-409 acquireAccount rejection while stopping requeues without alerts or summary',
  withStore(async (store) => {
    await seedGateAndUser(store);
    const sch = must(
      await dk.saveSchedule(store, PHONE, 'sched-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['residents'],
        enabled: true,
      }),
    );
    const runId = await insertDueRun(store, sch.id);

    const acquireStarted = Promise.withResolvers<void>();
    const rejectAcquire = Promise.withResolvers<never>();
    const baseLm = createLockManager({ siteNameOf: async () => 'Test Gate', store });
    const lm: LockManager = {
      ...baseLm,
      acquireAccount: async () => {
        acquireStarted.resolve();
        return rejectAcquire.promise;
      },
    };
    const { sched, alerts, counts } = makeSchedulerHarness({ store, lm });

    await sched.checkSchedules();
    await acquireStarted.promise;
    lm.stopNewJobs();
    rejectAcquire.reject(new Error('account backend unavailable'));
    await waitFor(() => sched.jobsIdle(), 'scheduler requeued after acquire rejection on stop');

    assert.deepEqual(counts(), { pullCalls: 0, sendCalls: 0 });
    assert.equal(alerts.length, 0);

    const runRow = must(
      await dk.one<{ status: string; locked_by: string | null; locked_until: string | null }>(
        store,
        'SELECT status, locked_by, locked_until FROM schedule_runs WHERE id = $1',
        [runId],
      ),
    );
    assert.equal(runRow.status, 'queued');
    assert.equal(runRow.locked_by, null);
    assert.equal(runRow.locked_until, null);

    const schRow = must(
      await dk.one<{ last_run: string | null; last_result: string | null }>(
        store,
        'SELECT last_run, last_result FROM schedules WHERE id = $1',
        [sch.id],
      ),
    );
    assert.equal(schRow.last_run, null);
    assert.equal(schRow.last_result, null);
  }),
);

test(
  'prepareGateSend rejection while stopping requeues without alerts or summary',
  withStore(async (store) => {
    await seedGateAndUser(store);
    const syn = syntheticGate();
    await dk.applyPull(
      store,
      PHONE,
      { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
      255,
      new Date('2026-12-01T10:00:00Z'),
    );
    await setTalkTime(store, 60);

    const sch = must(
      await dk.saveSchedule(store, PHONE, 'sched-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['send'],
        enabled: true,
      }),
    );
    const runId = await insertDueRun(store, sch.id);

    const prepareStarted = Promise.withResolvers<void>();
    const rejectPrepare = Promise.withResolvers<never>();
    const { lm, sched, alerts, counts } = makeSchedulerHarness({
      store,
      onPrepareSend: async () => {
        prepareStarted.resolve();
        return rejectPrepare.promise;
      },
    });

    await sched.checkSchedules();
    await prepareStarted.promise;
    lm.stopNewJobs();
    rejectPrepare.reject(new Error('prepare failed during shutdown'));
    await waitFor(() => sched.jobsIdle(), 'scheduler requeued after prepare rejection on stop');

    assert.deepEqual(counts(), { pullCalls: 0, sendCalls: 0 });
    assert.equal(alerts.length, 0);

    const runRow = must(
      await dk.one<{ status: string; locked_by: string | null; locked_until: string | null }>(
        store,
        'SELECT status, locked_by, locked_until FROM schedule_runs WHERE id = $1',
        [runId],
      ),
    );
    assert.equal(runRow.status, 'queued');
    assert.equal(runRow.locked_by, null);
    assert.equal(runRow.locked_until, null);

    const schRow = must(
      await dk.one<{ last_run: string | null; last_result: string | null }>(
        store,
        'SELECT last_run, last_result FROM schedules WHERE id = $1',
        [sch.id],
      ),
    );
    assert.equal(schRow.last_run, null);
    assert.equal(schRow.last_result, null);
  }),
);
