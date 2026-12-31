/**
 * @module test/dk-cloud-jobs
 *
 * Integration tests for Group E DK Cloud job orchestration against `doorking_test`:
 * - Unified `settleResidentsPull` across SOAP, Web Serial, and `verifying` recovery
 * - Login trial D5 enforcement (`startLoginCheck`)
 * - Non-blocking per-account recovery tracked in `jobsIdle()`
 * - Scheduled pull wait-and-retry when fenced
 * - Direct `getCloudSnapshotByOperation` lookup
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import * as dk from '../index.ts';
import {
  beginApplying,
  createPreflightOperation,
  getCloudOperation,
  getCloudSnapshotByOperation,
  markTransmitPending,
  markTransmitUnknown,
  markTransmitting,
  recordAppliedSteps,
} from '../src/cloud-operations.ts';
import { createCloudSidecarClient } from '../src/cloud-sidecar-client.ts';
import type { AppliedStepRecord, CloudStep, SidecarOperationState } from '../src/cloud-wire.ts';
import { series30Adapter } from '../src/families/index.ts';
import { createJobs } from '../web/jobs.ts';
import { createPhoneQueue, type Gate } from '../web/context.ts';
import { must } from './helpers/assert.ts';
import {
  SYNTH_BINDING,
  SYNTH_CREDS,
  applyBoardSettings,
  buffersToFiles,
  cloneBuffers,
  makeEmptyBuffers,
  makeLivePortal,
  writeRawSettingBytes,
  writeResidentEntry,
} from './helpers/cloud-fixtures.ts';
import { waitForAppIdle, withStore } from './helpers/gate-cache-harness.ts';

const TEST_TOKEN = 'b'.repeat(64);
const GATE_A_PHONE = SYNTH_BINDING.wirePhone;
const GATE_B_PHONE = '5550101';
const ENTRY_A = SYNTH_BINDING.entrySystemId;
const ACCOUNT_A = `dks:${SYNTH_CREDS.username}`;
const ADMIN_USER = 'jobs-admin';
const T0 = new Date('2026-12-30T10:00:00.000Z');
const FUTURE_FENCE = new Date('2099-01-01T00:00:00.000Z');
const PAST_FENCE = new Date('2020-01-01T00:00:00.000Z');

const SAMPLE_STEP: CloudStep = {
  stepId: 'step-1',
  kind: 'update_holidays',
  config: { holidaysForSecurityLevels: false, holidays: [] },
  expectedBefore: { holidaysForSecurityLevels: false, holidays: [] },
};

const APPLIED_STEP: AppliedStepRecord = {
  stepId: 'step-1',
  kind: 'update_holidays',
  status: 'applied',
  at: T0.toISOString(),
};

function makeSynthBuffers(talkTime = '1:00') {
  let bufs = makeEmptyBuffers(255);
  writeRawSettingBytes(bufs, 0, [1, 2, 3, 4]);
  const baseSettings: Record<string, string> = { talkTime };
  for (let lvl = 2; lvl <= 30; lvl++) {
    for (const tz of [1, 2, 3, 4] as const) {
      baseSettings[`sec${lvl}tz${tz}Relays`] = '0'.repeat(19);
      baseSettings[`sec${lvl}tz${tz}Floors`] = '';
    }
  }
  bufs = applyBoardSettings(bufs, baseSettings);
  writeResidentEntry(bufs, 0, { code: '101', name: 'ALICE', phone: '5550100', cards: [504] });
  writeResidentEntry(bufs, 1, { code: '900', name: 'PLUMBER', vendor: true });
  return bufs;
}

async function seedUser(store: dk.Store): Promise<void> {
  await dk.createUser(store, {
    username: ADMIN_USER,
    password: 'TestPassword!234',
    createdBy: 'test',
    mustChangePassword: false,
  });
}

async function seedGate(
  store: dk.Store,
  opts: {
    phone: string;
    dksUser: string;
    masterCode?: string;
    dkCloudEnabled?: boolean;
    dkCloudEntrySystemId?: string;
  },
): Promise<dk.GateRecord> {
  return dk.registerGate(
    store,
    {
      phoneNumber: opts.phone,
      systemFamily: 'series30',
      connType: 'dks_cellular',
      masterCode: opts.masterCode ?? SYNTH_BINDING.masterCode,
      dksUser: opts.dksUser,
      dksPassword: SYNTH_CREDS.password,
      dkCloudEnabled: opts.dkCloudEnabled ?? false,
      ...(opts.dkCloudEnabled
        ? { dkCloudEntrySystemId: opts.dkCloudEntrySystemId ?? ENTRY_A }
        : {}),
    },
    ADMIN_USER,
  );
}

function asGate(rec: dk.GateRecord, role: Gate['role'] = 'admin', actor = ADMIN_USER): Gate {
  return {
    ...rec,
    role,
    actor,
    user: rec.dksUser,
    password: rec.dksPassword,
    dir: '',
  };
}

function makeFakeJobs(
  store: dk.Store,
  opts: {
    transportFor: (gate: Gate) => dk.GateTransport;
    cloudSidecar?: ReturnType<typeof createCloudSidecarClient> | null;
  },
) {
  const serial = createPhoneQueue();
  const baseCapsOf = (
    gate: Pick<Gate, 'connType' | 'systemFamily' | 'boardModel' | 'boardRevision' | 'memPlus'>,
  ) =>
    dk.capabilitiesFor(
      {
        connType: gate.connType,
        systemFamily: gate.systemFamily,
        boardModel: gate.boardModel,
        boardRevision: gate.boardRevision,
        memPlus: gate.memPlus,
        dkCloudEnabled: false,
      },
      { enable1812Writes: true },
    );
  const capsOf = (
    gate: Pick<
      Gate,
      'connType' | 'systemFamily' | 'boardModel' | 'boardRevision' | 'memPlus' | 'dkCloudEnabled'
    >,
  ) =>
    dk.capabilitiesFor(
      {
        connType: gate.connType,
        systemFamily: gate.systemFamily,
        boardModel: gate.boardModel,
        boardRevision: gate.boardRevision,
        memPlus: gate.memPlus,
        dkCloudEnabled: gate.dkCloudEnabled,
      },
      { enable1812Writes: true },
    );
  const deps = {
    store,
    serial,
    asGate,
    baseCapsOf,
    capsOf,
    prefsOf: (phone: string) => dk.getPrefs(store, phone),
    siteNameOf: async () => 'Synthetic Gate',
    areaCodesFallback: () => '255 Area Codes',
    applyAreaCodeSetting: async () => {},
    workingBuffers: async (phone: string) => {
      const files = await dk.readBaseFiles(store, phone);
      return files ? dk.toBoardBuffers(files.files, files.mode) : null;
    },
    connTypeChangeRefusal: async () => null,
    defaults: {},
    GATE_CONFIG_KEYS: [],
    effectiveRelayLabels: async () => ({}),
    emitGateChanged: async () => {},
    emitWebhook: () => {},
    gateAlert: async () => {},
    gateEvents: { emit: () => {}, emitForAccount: () => {} },
    logged: () => () => {},
    notifyResidentCodeChanged: async () => {},
    queueSnapshots: async () => {},
    scheduledSnapshots: async () => ({}),
    sendGateSyncPush: async () => {},
    transportFor: opts.transportFor,
    cloudSidecar: opts.cloudSidecar ?? null,
    bridgeLinks: undefined,
    localSyncLeaseMs: 60_000,
    config: {
      dks: { enable1812Writes: true, sendOldStamp: true },
      schedules: { checkSeconds: 60 },
      transports: { bridge: { enabled: false } },
    },
  };
  return createJobs(deps as unknown as Parameters<typeof createJobs>[0]);
}

function makeFakeTransport(overrides: Partial<dk.GateTransport> = {}): dk.GateTransport {
  return {
    kind: 'soap',
    pull: async () => ({ files: buffersToFiles(makeSynthBuffers('1:00')) }),
    push: async () => ({ status: 'ok' }),
    checkRelays: async () => [],
    controlRelays: async (desired) => ({
      before: Object.keys(desired).map((r) => ({ relay: Number(r), code: '1', state: 'on' })),
      settings: '000',
      reply: 'ok',
      after: Object.keys(desired).map((r) => ({ relay: Number(r), code: '0', state: 'off' })),
    }),
    ...overrides,
  };
}

async function seedTransmitUnknownOperation(
  store: dk.Store,
  opts: {
    phone: string;
    accountLockKey: string;
    entrySystemId: string;
    baseBufs: ReturnType<typeof makeSynthBuffers>;
    workingBufs: ReturnType<typeof makeSynthBuffers>;
    fenceUntil: Date;
    preparedAt?: Date;
  },
) {
  const opId = crypto.randomUUID();
  const preparedAt = opts.preparedAt ?? T0;
  await createPreflightOperation(store, {
    operationId: opId,
    phone: opts.phone,
    accountLockKey: opts.accountLockKey,
    entrySystemId: opts.entrySystemId,
    forceOverwrite: false,
    actor: ADMIN_USER,
    jobOrigin: 'web',
    preparedAt,
    accountFenceUntil: opts.fenceUntil,
  });
  await beginApplying(store, {
    operationId: opId,
    transferMode: 'delta',
    accountFenceUntil: opts.fenceUntil,
    preparedAt,
    actor: ADMIN_USER,
    jobOrigin: 'web',
    baseMode: 255,
    workingMode: 255,
    nonBinaryIntent: null,
    stepPlan: [SAMPLE_STEP],
    baseFiles: buffersToFiles(opts.baseBufs),
    workingFiles: buffersToFiles(opts.workingBufs),
    snapshot: {
      reason: 'pre_apply',
      projection: makeLivePortal(),
    },
  });
  await recordAppliedSteps(store, opId, [APPLIED_STEP]);
  await markTransmitPending(store, opId, { accountFenceUntil: opts.fenceUntil });
  await markTransmitting(store, opId, {
    dataCommSessionId: 'dcs-1',
    accountFenceUntil: opts.fenceUntil,
  });
  return markTransmitUnknown(
    store,
    opId,
    'transmitting',
    'CLOUD_TRANSMIT_UNKNOWN',
    { recovery: 'check_pull' },
    { evidenceComplete: true, applyCompleted: true },
  );
}

async function withFakeSidecar(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: Record<string, unknown>,
  ) => Promise<void> | void,
  fn: (client: ReturnType<typeof createCloudSidecarClient>) => Promise<void>,
): Promise<void> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      Promise.resolve(handler(req, res, body)).catch((err: Error) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'INTERNAL', message: err.message } }));
        }
      });
    });
  });
  const listened = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listened.resolve());
  await listened.promise;
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    const client = createCloudSidecarClient({
      sidecarUrl: `http://127.0.0.1:${addr.port}`,
      sidecarToken: TEST_TOKEN,
      timeoutMs: 5_000,
    });
    await fn(client);
  } finally {
    const closed = Promise.withResolvers<void>();
    server.close((err) => (err ? closed.reject(err) : closed.resolve()));
    await closed.promise;
  }
}

test(
  'Web Serial pull settles a matching unknown send',
  withStore(async (store) => {
    await seedUser(store);
    const rec = await seedGate(store, {
      phone: GATE_A_PHONE,
      dksUser: SYNTH_CREDS.username,
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_A,
    });
    const baseBufs = makeSynthBuffers('1:00');
    const workingBufs = makeSynthBuffers('1:30');
    await dk.applyPull(store, rec.phoneNumber, buffersToFiles(baseBufs), 255);
    await dk.writeCacheFiles(store, rec.phoneNumber, buffersToFiles(workingBufs), 255);
    const op = await seedTransmitUnknownOperation(store, {
      phone: rec.phoneNumber,
      accountLockKey: ACCOUNT_A,
      entrySystemId: ENTRY_A,
      baseBufs: cloneBuffers(baseBufs),
      workingBufs: cloneBuffers(workingBufs),
      fenceUntil: PAST_FENCE,
    });
    // Pass dkCloudEnabled: false on the gate record to prove settlement ignores the flag.
    const gate = asGate({ ...rec, dkCloudEnabled: false, dkCloudEntrySystemId: undefined });
    const jobs = makeFakeJobs(store, { transportFor: () => makeFakeTransport() });
    const session = { user: ADMIN_USER, tokenHash: 'tok-1' };
    const begun = await jobs.beginLocalSync(gate, session, 'residents');
    const imageB64 = series30Adapter.directory
      .packLocalSyncImage(buffersToFiles(workingBufs))
      .toString('base64');
    const [status, body] = await jobs.completeLocalSync(gate, session, begun.leaseId, {
      imageB64,
    });
    assert.equal(status, 200);
    assert.equal((body as { ok: boolean }).ok, true);
    const updatedOp = await getCloudOperation(store, op.operationId);
    assert.equal(must(updatedOp).status, 'verified');
    const cache = await dk.cacheStatus(store, rec.phoneNumber);
    assert.equal(cache.edited, false);
    const storedBase = must(await dk.readBaseFiles(store, rec.phoneNumber));
    assert.equal(storedBase.files['names.bin']?.[0x10], 90);
    assert.ok(await getCloudSnapshotByOperation(store, rec.phoneNumber, op.operationId));
  }),
);

test(
  'Web Serial mismatch keeps base and edits',
  withStore(async (store) => {
    await seedUser(store);
    const rec = await seedGate(store, {
      phone: GATE_A_PHONE,
      dksUser: SYNTH_CREDS.username,
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_A,
    });
    const baseBufs = makeSynthBuffers('1:00');
    const workingBufs = makeSynthBuffers('1:30');
    const mismatchedBufs = makeSynthBuffers('1:15');
    await dk.applyPull(store, rec.phoneNumber, buffersToFiles(baseBufs), 255);
    await dk.writeCacheFiles(store, rec.phoneNumber, buffersToFiles(workingBufs), 255);
    const op = await seedTransmitUnknownOperation(store, {
      phone: rec.phoneNumber,
      accountLockKey: ACCOUNT_A,
      entrySystemId: ENTRY_A,
      baseBufs: cloneBuffers(baseBufs),
      workingBufs: cloneBuffers(workingBufs),
      fenceUntil: PAST_FENCE,
    });
    const gate = asGate(rec);
    const jobs = makeFakeJobs(store, { transportFor: () => makeFakeTransport() });
    const session = { user: ADMIN_USER, tokenHash: 'tok-2' };
    const begun = await jobs.beginLocalSync(gate, session, 'residents');
    const imageB64 = series30Adapter.directory
      .packLocalSyncImage(buffersToFiles(mismatchedBufs))
      .toString('base64');
    await assert.rejects(
      () => jobs.completeLocalSync(gate, session, begun.leaseId, { imageB64 }),
      (err: unknown) => {
        assert.ok(err instanceof dk.DkCloudOperationError);
        assert.equal(err.code, 'CLOUD_PARTIAL_APPLY');
        assert.equal(err.recovery, 'retry');
        return true;
      },
    );
    const updatedOp = must(await getCloudOperation(store, op.operationId));
    assert.equal(updatedOp.status, 'verify_mismatch');
    assert.equal(updatedOp.errorCode, 'CLOUD_PARTIAL_APPLY');
    assert.equal(updatedOp.errorDetail?.recovery, 'retry');
    const job = jobs.currentJob(gate.phoneNumber);
    assert.equal(job.state, 'failed');
    assert.equal(job.errorCode, 'CLOUD_PARTIAL_APPLY', job.error);
    assert.equal(job.recovery, 'retry', job.error);
    const cached = await dk.readCacheFiles(store, rec.phoneNumber);
    assert.equal(cached['names.bin']?.base[0x10], 60);
    assert.equal(cached['names.bin']?.data[0x10], 90);
  }),
);

test(
  'SOAP mismatch job ends failed with retry',
  withStore(async (store) => {
    await seedUser(store);
    const rec = await seedGate(store, {
      phone: GATE_A_PHONE,
      dksUser: SYNTH_CREDS.username,
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_A,
    });
    const baseBufs = makeSynthBuffers('1:00');
    const workingBufs = makeSynthBuffers('1:30');
    const mismatchedBufs = makeSynthBuffers('1:15');
    await dk.applyPull(store, rec.phoneNumber, buffersToFiles(baseBufs), 255);
    await dk.writeCacheFiles(store, rec.phoneNumber, buffersToFiles(workingBufs), 255);
    const op = await seedTransmitUnknownOperation(store, {
      phone: rec.phoneNumber,
      accountLockKey: ACCOUNT_A,
      entrySystemId: ENTRY_A,
      baseBufs: cloneBuffers(baseBufs),
      workingBufs: cloneBuffers(workingBufs),
      fenceUntil: PAST_FENCE,
    });
    // Also prove SOAP settlement ignores gate.dkCloudEnabled.
    const gate = asGate({ ...rec, dkCloudEnabled: false, dkCloudEntrySystemId: undefined });
    const jobs = makeFakeJobs(store, {
      transportFor: () =>
        makeFakeTransport({
          pull: async () => ({ files: buffersToFiles(mismatchedBufs) }),
        }),
    });
    const claim = await jobs.acquireAccount(gate);
    const job = await jobs.startPull(gate, 'residents', claim);
    assert.equal(job.state, 'failed');
    assert.equal(job.errorCode, 'CLOUD_PARTIAL_APPLY', job.error);
    assert.equal(job.recovery, 'retry', job.error);
    const updatedOp = must(await getCloudOperation(store, op.operationId));
    assert.equal(updatedOp.status, 'verify_mismatch');
    const cached = await dk.readCacheFiles(store, rec.phoneNumber);
    assert.equal(cached['names.bin']?.base[0x10], 60);
    assert.equal(cached['names.bin']?.data[0x10], 90);
  }),
);

test(
  'disable plus master-code change leaves sends usable',
  withStore(async (store) => {
    await seedUser(store);
    const rec = await seedGate(store, {
      phone: GATE_A_PHONE,
      dksUser: SYNTH_CREDS.username,
      masterCode: '1234',
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_A,
    });
    const baseBufs = makeSynthBuffers('1:00');
    await dk.applyPull(store, rec.phoneNumber, buffersToFiles(baseBufs), 255);
    const op = await seedTransmitUnknownOperation(store, {
      phone: rec.phoneNumber,
      accountLockKey: ACCOUNT_A,
      entrySystemId: ENTRY_A,
      baseBufs: cloneBuffers(baseBufs),
      workingBufs: cloneBuffers(baseBufs),
      fenceUntil: PAST_FENCE,
    });
    const trial: Gate = {
      ...asGate(rec),
      masterCode: '5678',
      dkCloudEnabled: false,
      dkCloudEntrySystemId: undefined,
    };
    const jobs = makeFakeJobs(store, { transportFor: () => makeFakeTransport() });
    const claim = await jobs.acquireAccount(asGate(rec), { also: trial });
    const started = jobs.startLoginCheck(trial, claim);
    assert.equal(typeof started.jobId, 'string');
    const job = await started.done;
    assert.equal(job.id, started.jobId);
    assert.equal(job.state, 'done', job.error);
    const saved = must(await dk.getGate(store, rec.phoneNumber));
    assert.equal(saved.masterCode, '5678');
    assert.equal(saved.dkCloudEnabled, false);
    assert.equal(saved.dkCloudEntrySystemId, undefined);
    const updatedOp = must(await getCloudOperation(store, op.operationId));
    assert.equal(updatedOp.status, 'abandoned');
    assert.equal(updatedOp.errorCode, 'CLOUD_ABANDONED_BY_DISABLE');
    const sendClaim = await jobs.acquireAccount(asGate(saved), { send: true });
    jobs.releaseAccount(sendClaim);
  }),
);

test(
  'failed trial keeps the binding and operation',
  withStore(async (store) => {
    await seedUser(store);
    const rec = await seedGate(store, {
      phone: GATE_A_PHONE,
      dksUser: SYNTH_CREDS.username,
      masterCode: '1234',
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_A,
    });
    const baseBufs = makeSynthBuffers('1:00');
    const op = await seedTransmitUnknownOperation(store, {
      phone: rec.phoneNumber,
      accountLockKey: ACCOUNT_A,
      entrySystemId: ENTRY_A,
      baseBufs: cloneBuffers(baseBufs),
      workingBufs: cloneBuffers(baseBufs),
      fenceUntil: PAST_FENCE,
    });
    const trial: Gate = {
      ...asGate(rec),
      masterCode: '9999',
      dkCloudEnabled: false,
      dkCloudEntrySystemId: undefined,
    };
    const jobs = makeFakeJobs(store, {
      transportFor: () =>
        makeFakeTransport({
          pull: async () => {
            throw new Error('Bad master code');
          },
        }),
    });
    const claim = await jobs.acquireAccount(asGate(rec), { also: trial });
    const started = jobs.startLoginCheck(trial, claim);
    assert.equal(typeof started.jobId, 'string');
    const job = await started.done;
    assert.equal(job.id, started.jobId);
    assert.equal(job.state, 'failed');
    const saved = must(await dk.getGate(store, rec.phoneNumber));
    assert.equal(saved.masterCode, '1234');
    assert.equal(saved.dkCloudEnabled, true);
    assert.equal(saved.dkCloudEntrySystemId, ENTRY_A);
    const updatedOp = must(await getCloudOperation(store, op.operationId));
    assert.equal(updatedOp.status, 'transmit_unknown');
  }),
);

test("slow recovery does not delay another gate's relay release", async () => {
  const gateARecoveryStarted = Promise.withResolvers<void>();
  const releaseGateARecovery = Promise.withResolvers<void>();
  let relayBReleasedAt: number | null = null;

  await withFakeSidecar(
    async (req, res) => {
      if (req.method === 'GET' && req.url?.startsWith('/internal/v1/operations/')) {
        const opId = req.url.split('/').pop() ?? '';
        gateARecoveryStarted.resolve();
        await releaseGateARecovery.promise;
        const body: SidecarOperationState = {
          operationId: opId,
          phase: 'cancelled',
          progress: { completed: 0, total: 0 },
          appliedSteps: [],
          dataCommSessionId: null,
          sendTriggered: false,
          activeSendSlots: [],
          applyCompleted: false,
          terminalStatus: 'cancelled',
          grantUntil: null,
          error: null,
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'OPERATION_NOT_FOUND', message: 'not found' }));
    },
    async (client) => {
      await withStore(async (store) => {
        await seedUser(store);
        const gateA = await seedGate(store, {
          phone: GATE_A_PHONE,
          dksUser: SYNTH_CREDS.username,
          dkCloudEnabled: true,
          dkCloudEntrySystemId: ENTRY_A,
        });
        const gateB = await seedGate(store, {
          phone: GATE_B_PHONE,
          dksUser: 'synth-user-02',
          dkCloudEnabled: false,
        });
        const opId = crypto.randomUUID();
        await createPreflightOperation(store, {
          operationId: opId,
          phone: gateA.phoneNumber,
          accountLockKey: ACCOUNT_A,
          entrySystemId: ENTRY_A,
          forceOverwrite: false,
          actor: ADMIN_USER,
          jobOrigin: 'web',
          preparedAt: T0,
          accountFenceUntil: FUTURE_FENCE,
        });
        await dk.recordRelayHold(
          store,
          gateB.phoneNumber,
          0,
          new Date(Date.now() - 5_000),
          ADMIN_USER,
        );
        const jobs = makeFakeJobs(store, {
          cloudSidecar: client,
          transportFor: (gate) =>
            makeFakeTransport({
              checkRelays: async () => [{ relay: 0, code: '1', state: 'on' }],
              controlRelays: async () => {
                if (gate.phoneNumber === gateB.phoneNumber) {
                  relayBReleasedAt = Date.now();
                }
                return {
                  before: [{ relay: 0, code: '1', state: 'on' }],
                  settings: '0',
                  reply: 'ok',
                  after: [{ relay: 0, code: '0', state: 'off' }],
                };
              },
            }),
        });
        await jobs.checkSchedules();
        await gateARecoveryStarted.promise;
        assert.notEqual(relayBReleasedAt, null, 'Gate B relay must release while Gate A recovers');
        assert.equal(jobs.jobsIdle(), false, 'jobsIdle must stay false while recovery runs');
        const remainingTimers = await dk.dueRelayTimers(store);
        assert.equal(remainingTimers.length, 0);
        releaseGateARecovery.resolve();
        await waitForAppIdle({ jobs });
        const settledOp = must(await getCloudOperation(store, opId));
        assert.equal(settledOp.status, 'cancelled');
      })();
    },
  );
});

test(
  'scheduled pull waits when fenced',
  withStore(async (store) => {
    await seedUser(store);
    const rec = await seedGate(store, {
      phone: GATE_A_PHONE,
      dksUser: SYNTH_CREDS.username,
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_A,
    });
    const opId = crypto.randomUUID();
    await createPreflightOperation(store, {
      operationId: opId,
      phone: rec.phoneNumber,
      accountLockKey: ACCOUNT_A,
      entrySystemId: ENTRY_A,
      forceOverwrite: false,
      actor: ADMIN_USER,
      jobOrigin: 'web',
      preparedAt: T0,
      accountFenceUntil: new Date(Date.now() + 900),
    });
    const schedule = must(
      await dk.saveSchedule(store, rec.phoneNumber, ADMIN_USER, {
        enabled: true,
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['transactions'],
      }),
    );
    let pullCalls = 0;
    const jobs = makeFakeJobs(store, {
      transportFor: () =>
        makeFakeTransport({
          pull: async () => {
            pullCalls += 1;
            return { files: { 'rcv_out.bin': Buffer.alloc(0) } };
          },
        }),
    });
    assert.equal(await jobs.queueSchedule(schedule, true), true);
    await waitForAppIdle({ jobs }, { timeoutMs: 8_000 });
    const updated = must(await dk.getSchedule(store, rec.phoneNumber, schedule.id));
    assert.equal(pullCalls, 1, `lastError=${updated.lastError ?? 'null'}`);
    assert.equal(updated.lastResult, 'done', `lastError=${updated.lastError ?? 'null'}`);
    assert.equal(updated.lastError, null);
  }),
);
