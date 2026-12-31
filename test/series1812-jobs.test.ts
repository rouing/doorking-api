// Run with: node --test test/series1812-jobs.test.ts
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import * as dk from '../index.ts';
import {
  blankData1812,
  DATA1812_FILE,
  RESIDENT_DEVICE_OFF,
  RESIDENT_DIR_CODE_OFF,
  slotOffset1812,
} from '../src/board-1812.ts';
import { addEntry1812 } from '../src/residents-1812.ts';
import { encrypt } from '../src/db.ts';
import type { Schedule } from '../src/types.ts';
import { createGateEventBus, type Gate, type SnapRun } from '../web/context.ts';
import { createJobs } from '../web/jobs.ts';
import type { JobsDeps } from '../web/jobs/transfers-core.ts';

function makeFakeStore(
  gateRow: Record<string, unknown>,
  timers: Map<string, Record<string, unknown>>,
  ops: string[],
  scheduleRuns: Array<{ sql: string; params: unknown[] }> = [],
  onScheduleRecorded?: () => void,
) {
  const store = {
    key: crypto.randomBytes(32),
    db: {
      query: async (sql: string, params: unknown[] = []) => {
        if (/^SELECT \* FROM managed_gates WHERE phone = \$1/i.test(sql)) {
          return {
            rows: params[0] === gateRow.phone ? [gateRow] : [],
            rowCount: params[0] === gateRow.phone ? 1 : 0,
          };
        }
        if (/^SELECT \* FROM schedules WHERE phone = \$1 AND id = \$2/i.test(sql)) {
          return {
            rows: [
              {
                id: params[1],
                phone: params[0],
                username: 'admin',
                data: {
                  name: 'Nightly',
                  enabled: true,
                  actions: ['send'],
                  days: [0, 1, 2, 3, 4, 5, 6],
                  time: '03:00',
                  timeZone: 'UTC',
                },
                created_at: new Date().toISOString(),
                last_due: null,
                last_run: null,
                last_result: null,
                last_error: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (/^UPDATE schedules SET /i.test(sql)) {
          scheduleRuns.push({ sql, params });
          onScheduleRecorded?.();
          return { rows: [], rowCount: 1 };
        }
        if (/^INSERT INTO relay_timers/i.test(sql)) {
          if (
            /VALUES \(\$1, \$2, NULL, \$3, \$4, 0, NULL\) ON CONFLICT \(phone, relay\) DO NOTHING/i.test(
              sql,
            )
          ) {
            const [phone, relay, set_by, created_at] = params;
            const key = `${String(phone)}:${String(relay)}`;
            if (timers.has(key)) return { rows: [], rowCount: 0 };
            timers.set(key, {
              phone,
              relay,
              release_at: null,
              set_by,
              created_at,
              attempts: 0,
              last_error: null,
            });
            return { rows: [], rowCount: 1 };
          }
          const [phone, relay, release_at, set_by, created_at] = params;
          ops.push(`arm:${String(relay)}`);
          timers.set(`${String(phone)}:${String(relay)}`, {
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
        if (/^UPDATE relay_timers SET/i.test(sql)) {
          const key = `${String(params[0])}:${String(params[1])}`;
          const row = timers.get(key);
          if (!row || row.release_at !== params[2]) return { rows: [], rowCount: 0 };
          if (/release_at = \$4/i.test(sql)) {
            timers.set(key, {
              ...row,
              release_at: params[3],
              set_by: params[4],
              created_at: params[5],
              attempts: params[6],
              last_error: params[7],
            });
          }
          return { rows: [], rowCount: 1 };
        }
        if (/^SELECT \* FROM relay_timers WHERE phone = \$1 AND relay = \$2/i.test(sql)) {
          const row = timers.get(`${String(params[0])}:${String(params[1])}`);
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        if (/^SELECT \* FROM relay_timers WHERE release_at <= \$1/i.test(sql)) {
          const cutoff = Date.parse(dk.toText(params[0] ?? new Date().toISOString()));
          const rows = [...timers.values()].filter(
            (row) => row.release_at && Date.parse(dk.toText(row.release_at)) <= cutoff,
          );
          return { rows, rowCount: rows.length };
        }
        if (/^SELECT \* FROM relay_timers WHERE phone = \$1/i.test(sql)) {
          const rows = [...timers.values()].filter((row) => row.phone === params[0]);
          return { rows, rowCount: rows.length };
        }
        if (
          /^DELETE FROM relay_timers WHERE phone = \$1 AND relay = \$2 AND release_at IS NULL/i.test(
            sql,
          )
        ) {
          const key = `${String(params[0])}:${String(params[1])}`;
          const row = timers.get(key);
          if (!row || row.release_at !== null) return { rows: [], rowCount: 0 };
          timers.delete(key);
          ops.push(`clear:${String(params[1])}`);
          return { rows: [], rowCount: 1 };
        }
        if (
          /^DELETE FROM relay_timers WHERE phone = \$1 AND relay = \$2 AND release_at = \$3/i.test(
            sql,
          )
        ) {
          const key = `${String(params[0])}:${String(params[1])}`;
          const row = timers.get(key);
          if (!row || row.release_at !== params[2]) return { rows: [], rowCount: 0 };
          timers.delete(key);
          ops.push(`clear:${String(params[1])}`);
          return { rows: [], rowCount: 1 };
        }
        if (/^DELETE FROM relay_timers WHERE phone = \$1 AND relay = \$2/i.test(sql)) {
          const existed = timers.delete(`${String(params[0])}:${String(params[1])}`);
          if (existed) ops.push(`clear:${String(params[1])}`);
          return { rows: [], rowCount: existed ? 1 : 0 };
        }
        return { rows: [], rowCount: 0 };
      },
    },
  };
  return store;
}

function make1812Gate(connType: dk.ConnType, phone = '5550182'): Gate {
  return {
    phoneNumber: phone,
    systemFamily: 'series1812',
    connType,
    boardInfo: null,
    boardModel: null,
    boardRevision: null,
    memPlus: null,
    dkCloudEnabled: false,
    masterCode: '1234',
    dksUser: 'dksuser',
    dksPassword: 'pw',
    netHost: 'gate.example.com',
    netPort: 1500,
    user: 'dksuser',
    password: 'pw',
    role: 'admin',
    actor: 'alice',
    dir: '/tmp/test-1812',
    addedBy: 'admin',
    addedAt: new Date().toISOString(),
  };
}

function make1812Row(store: { key: Buffer }, gate: Gate): Record<string, unknown> {
  return {
    phone: gate.phoneNumber,
    system_family: 'series1812',
    conn_type: gate.connType,
    master_code: encrypt(store as unknown as dk.Store, '1234'),
    dks_user: gate.dksUser ?? '',
    dks_password: encrypt(store as unknown as dk.Store, 'pw'),
    net_host: gate.netHost ?? null,
    net_port: gate.netPort ?? null,
    added_by: 'admin',
    added_at: gate.addedAt,
  };
}

function makeFakeTransport(
  ops: string[],
  relayStates: string[],
  controlLog: Array<{ desired: Record<number, boolean>; opts?: unknown }>,
  onControlHold?: () => void,
) {
  const buildStatus = () =>
    relayStates.map((code, relay) => ({
      relay,
      code,
      state: code === '1' ? 'On' : code === '2' ? 'Unknown' : 'Off',
    }));
  return {
    kind: 'soap' as const,
    pull: async () => ({ files: {} }),
    push: async () => ({ status: 'OK' }),
    checkRelays: async () => {
      ops.push('check');
      return buildStatus();
    },
    controlRelays: async (desired: Record<number, boolean>, opts?: { verifyAfter?: boolean }) => {
      controlLog.push({ desired, opts });
      const before = buildStatus();
      for (const [key, on] of Object.entries(desired)) {
        ops.push(`control:${key}:${on ? 'hold' : 'release'}`);
        relayStates[Number(key)] = on ? '1' : '0';
        if (on) onControlHold?.();
      }
      // When verifyAfter is false, return unverified unknown states to ensure pulseRelay never depends on fabricated `after`.
      const after =
        opts?.verifyAfter === false
          ? relayStates.map((_, relay) => ({ relay, code: '2', state: 'Unknown' }))
          : buildStatus();
      return { before, settings: '', reply: 'OK', after };
    },
  };
}

function makeHarness(
  connType: dk.ConnType,
  {
    enable1812Writes = false,
    initialStates = Array<string>(8).fill('0'),
    pgLocks,
    onControlHold,
  }: {
    enable1812Writes?: boolean;
    initialStates?: string[];
    pgLocks?: dk.PgLockPool;
    onControlHold?: () => void;
  } = {},
) {
  const ops: string[] = [];
  const timers = new Map<string, Record<string, unknown>>();
  const scheduleRuns: Array<{ sql: string; params: unknown[] }> = [];
  const scheduleRecorded = Promise.withResolvers<void>();
  const controlLog: Array<{ desired: Record<number, boolean>; opts?: unknown }> = [];
  const gate = make1812Gate(connType);
  const gateRow: Record<string, unknown> = {};
  const store = makeFakeStore(gateRow, timers, ops, scheduleRuns, () => scheduleRecorded.resolve());
  Object.assign(gateRow, make1812Row(store, gate));
  const transport = makeFakeTransport(ops, initialStates, controlLog, onControlHold);
  const gateEvents = createGateEventBus();

  const jobs = createJobs({
    asGate: (_rec: dk.GateRecord, role: dk.GateRole, actor: string) => ({ ...gate, role, actor }),
    baseCapsOf: (g: Gate) =>
      dk.capabilitiesFor(
        { connType: g.connType, systemFamily: g.systemFamily },
        { enable1812Writes },
      ),
    capsOf: (g: Gate) =>
      dk.capabilitiesFor(
        { connType: g.connType, systemFamily: g.systemFamily },
        { enable1812Writes },
      ),
    client: () => ({}) as dk.DksCloudClient,
    effectiveRelayLabels: async () => ({ 3: 'Service Gate' }),
    transportFor: () => transport,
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
    sendGateSyncPush: async () => {},
    serial: async <T>(_phone: string, fn: () => Promise<T>) => fn(),
    siteNameOf: async () => 'Test 1812 Gate',
    ...(pgLocks ? { pgLocks } : {}),
    store: store as unknown as dk.Store,
  } as unknown as JobsDeps);

  return {
    jobs,
    gate,
    ops,
    timers,
    controlLog,
    initialStates,
    gateEvents,
    scheduleRuns,
    scheduleRecorded: scheduleRecorded.promise,
  };
}

for (const connType of ['dks_cellular', 'network_tcp'] as const) {
  test(`pulseRelay (${connType}): arms relay_timers BEFORE Hold, releases after pulse, clears timer`, async () => {
    const { jobs, gate, ops, timers, controlLog, gateEvents } = makeHarness(connType);
    try {
      const done = Promise.withResolvers<void>();
      const unsub = gateEvents.subscribe(gate.phoneNumber, (event) => {
        if (event.type === 'relay' && event.reason === 'buzz_done') done.resolve();
      });
      try {
        const res = await jobs.pulseRelay(gate, 3, 2);
        assert.deepEqual(res, { alreadyOpen: false });
        assert.equal(timers.has(`${gate.phoneNumber}:3`), true);
        assert.deepEqual(ops.slice(0, 3), ['check', 'arm:3', 'control:3:hold']);
        assert.equal(
          (controlLog[0]?.opts as { verifyAfter?: boolean } | undefined)?.verifyAfter,
          false,
        );

        await done.promise;
        assert.equal(jobs.jobsIdle(), true);
        assert.equal(timers.has(`${gate.phoneNumber}:3`), false);
        assert.deepEqual(ops, ['check', 'arm:3', 'control:3:hold', 'control:3:release', 'clear:3']);
      } finally {
        unsub();
      }
    } finally {
      gateEvents.closeAll();
    }
  });
}

test('pulseRelay (series1812): refuses unknown relay code 2 with 502 and skips already-open code 1', async () => {
  const unknown = makeHarness('network_tcp', {
    initialStates: ['0', '0', '2', '0', '0', '0', '0', '0'],
  });
  try {
    await assert.rejects(
      () => unknown.jobs.pulseRelay(unknown.gate, 2, 2),
      (err: Error & { status?: number }) => err.status === 502,
    );
    assert.equal(unknown.timers.size, 0);
    assert.equal(unknown.controlLog.length, 0);
  } finally {
    unknown.gateEvents.closeAll();
  }

  const open = makeHarness('dks_cellular', {
    initialStates: ['0', '1', '0', '0', '0', '0', '0', '0'],
  });
  try {
    assert.deepEqual(await open.jobs.pulseRelay(open.gate, 1, 2), { alreadyOpen: true });
    assert.equal(open.timers.size, 1);
    const hold = open.timers.get(`${open.gate.phoneNumber}:1`);
    assert.equal(hold?.release_at, null);
    assert.equal(hold?.set_by, dk.RELAY_HOLD_SEEN_ON_BOARD);
    assert.equal(open.controlLog.length, 0);
  } finally {
    open.gateEvents.closeAll();
  }
});

test('checkRelayTimers (series1812): releases a leftover expired hold from a crash between Hold and Release', async () => {
  const { jobs, gate, ops, timers, gateEvents } = makeHarness('network_tcp', {
    initialStates: ['0', '0', '0', '1', '0', '0', '0', '0'],
  });
  try {
    const expired = new Date(Date.now() - 60_000).toISOString();
    timers.set(`${gate.phoneNumber}:3`, {
      phone: gate.phoneNumber,
      relay: 3,
      release_at: expired,
      set_by: 'alice',
      created_at: expired,
      attempts: 0,
      last_error: null,
    });
    await jobs.checkRelayTimers();
    assert.equal(timers.has(`${gate.phoneNumber}:3`), false);
    assert.deepEqual(ops, ['control:3:release', 'clear:3']);
  } finally {
    gateEvents.closeAll();
  }
});

test('startSend (series1812): throws 409 synchronously when writes disabled and queues nothing', () => {
  const { jobs, gate, gateEvents } = makeHarness('network_tcp', { enable1812Writes: false });
  try {
    let threw: (Error & { status?: number }) | null = null;
    try {
      void jobs.startSend(
        gate,
        {
          connType: 'network_tcp',
          files: {},
          storedFiles: {},
          storedBaseFiles: {},
          maps: {},
          mode: null,
          baseMode: null,
          changedBlocks: {},
          counts: [0, 0],
          preparedAt: new Date(),
          sendBlockers: [],
          changes: [],
          sessionConfig: {
            siteName: '',
            memorySize: '1000',
            areaCodes: '255 Area Codes',
            antiPassBack: 'N',
            interface1816: 'N',
            dialDelay: '0',
            modelNumber: '1812',
            memPlus: 'Y',
          },
          diffHash: '0'.repeat(64),
        },
        [],
      );
    } catch (err) {
      threw = err as Error & { status?: number };
    }
    assert.ok(threw, 'expected synchronous throw');
    assert.equal(threw.status, 409);
    assert.equal(jobs.jobsIdle(), true);
  } finally {
    gateEvents.closeAll();
  }
});

test('startSend (series1812): refuses duplicate devices and directory codes synchronously with 409 when writes enabled', () => {
  const { jobs, gate, gateEvents } = makeHarness('network_tcp', { enable1812Writes: true });
  try {
    let dupDev = blankData1812();
    dupDev = addEntry1812(dupDev, {
      slotIndex: 0,
      name: 'Alice',
      devType: 'card',
      deviceNumber: '42001',
      relayMode: 'momentary',
    });
    dupDev = addEntry1812(dupDev, {
      slotIndex: 1,
      name: 'Bob',
      devType: 'card',
      deviceNumber: '42002',
      relayMode: 'momentary',
    });
    dupDev.copy(
      dupDev,
      slotOffset1812(1) + RESIDENT_DEVICE_OFF,
      slotOffset1812(0) + RESIDENT_DEVICE_OFF,
      slotOffset1812(0) + RESIDENT_DEVICE_OFF + 3,
    );

    assert.throws(
      () =>
        jobs.startSend(
          gate,
          {
            connType: 'network_tcp',
            files: { [DATA1812_FILE]: dupDev },
            storedFiles: { [DATA1812_FILE]: dupDev },
            storedBaseFiles: { [DATA1812_FILE]: blankData1812() },
            maps: {},
            mode: null,
            baseMode: null,
            changedBlocks: { [DATA1812_FILE]: [0] },
            counts: [0, 0],
            preparedAt: new Date(),
            sendBlockers: [],
            changes: [],
            sessionConfig: {
              siteName: '',
              memorySize: '1000',
              areaCodes: '255 Area Codes',
              antiPassBack: 'N',
              interface1816: 'N',
              dialDelay: '0',
              modelNumber: '1812',
              memPlus: 'Y',
            },
            diffHash: '0'.repeat(64),
          },
          [],
        ),
      (err: Error & { status?: number }) =>
        err.status === 409 && /Fix these before sending:.*card 42001/i.test(err.message),
    );
    assert.equal(jobs.jobsIdle(), true);

    let dupDir = blankData1812();
    dupDir = addEntry1812(dupDir, {
      slotIndex: 0,
      name: 'Alice',
      devType: 'card',
      deviceNumber: '42001',
      relayMode: 'momentary',
    });
    dupDir = addEntry1812(dupDir, {
      slotIndex: 1,
      name: 'Bob',
      devType: 'card',
      deviceNumber: '42002',
      relayMode: 'momentary',
    });
    dupDir[slotOffset1812(1) + RESIDENT_DIR_CODE_OFF] = 1; // force duplicate DirCode 01

    assert.throws(
      () =>
        jobs.startSend(
          gate,
          {
            connType: 'network_tcp',
            files: { [DATA1812_FILE]: dupDir },
            storedFiles: { [DATA1812_FILE]: dupDir },
            storedBaseFiles: { [DATA1812_FILE]: blankData1812() },
            maps: {},
            mode: null,
            baseMode: null,
            changedBlocks: { [DATA1812_FILE]: [0] },
            counts: [0, 0],
            preparedAt: new Date(),
            sendBlockers: [],
            changes: [],
            sessionConfig: {
              siteName: '',
              memorySize: '1000',
              areaCodes: '255 Area Codes',
              antiPassBack: 'N',
              interface1816: 'N',
              dialDelay: '0',
              modelNumber: '1812',
              memPlus: 'Y',
            },
            diffHash: '0'.repeat(64),
          },
          [],
        ),
      (err: Error & { status?: number }) =>
        err.status === 409 && /Fix these before sending:.*Directory code 01/i.test(err.message),
    );
    assert.equal(jobs.jobsIdle(), true);
  } finally {
    gateEvents.closeAll();
  }
});

for (const connType of ['dks_cellular', 'network_tcp'] as const) {
  test(`queueSchedule (${connType}): skips send cleanly when 1812 writes are disabled`, async () => {
    const { jobs, gate, ops, gateEvents, scheduleRuns, scheduleRecorded } = makeHarness(connType, {
      enable1812Writes: false,
    });
    try {
      const schedule: Schedule = {
        id: 'sch-1',
        phoneNumber: gate.phoneNumber,
        user: 'admin',
        enabled: true,
        actions: ['send'],
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '03:00',
        nextRun: null,
        lastDue: null,
        lastRun: null,
        lastResult: null,
        lastError: null,
        createdAt: new Date().toISOString(),
      };
      await jobs.queueSchedule(schedule, true);
      await scheduleRecorded;
      assert.ok(
        scheduleRuns.some((entry) =>
          entry.params.some((param) =>
            String(param).includes('Send skipped: 1812 writes are disabled'),
          ),
        ),
      );
      assert.deepEqual(ops, []);
    } finally {
      gateEvents.closeAll();
    }
  });
}

test('pulseRelay (series1812): adopts claim before Hold so advisory lease abort inside controlRelays(true) does not fail', async () => {
  const controller = new AbortController();
  const fakePgLocks = {
    acquire: async (keys: string | readonly string[]) => ({
      keys: typeof keys === 'string' ? [keys] : keys,
      signal: controller.signal,
      release: async () => {},
    }),
  } as unknown as dk.PgLockPool;
  const { jobs, gate, ops, timers, gateEvents } = makeHarness('network_tcp', {
    pgLocks: fakePgLocks,
    onControlHold: () => controller.abort(new Error('advisory lock lost')),
  });
  try {
    const done = Promise.withResolvers<void>();
    const unsub = gateEvents.subscribe(gate.phoneNumber, (event) => {
      if (event.type === 'relay' && event.reason === 'buzz_done') done.resolve();
    });
    try {
      const res = await jobs.pulseRelay(gate, 3, 2);
      assert.deepEqual(res, { alreadyOpen: false });
      await done.promise;
      assert.equal(jobs.jobsIdle(), true);
      assert.equal(timers.has(`${gate.phoneNumber}:3`), false);
      assert.deepEqual(ops, ['check', 'arm:3', 'control:3:hold', 'control:3:release', 'clear:3']);
    } finally {
      unsub();
    }
  } finally {
    gateEvents.closeAll();
  }
});
