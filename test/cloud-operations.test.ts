/**
 * Database tests for `src/cloud-operations.ts`, `src/gate-list.ts` (`updateGateLogin`),
 * and `src/gate-cache.ts` (`cacheStatus`) against `doorking_test`.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { appendTrackerPreviewRow } from '../web/jobs/helpers.ts';
import {
  CloudOperationConflictError,
  CloudOperationStateError,
  type CloudOperationRecord,
  type CloudPendingSendState,
  abandonOperation,
  beginApplying,
  cancelPreflight,
  computeNonBinaryPending,
  createPreflightOperation,
  endOperationForBindingChange,
  getActiveGateOperation,
  getCloudOperation,
  getCloudPendingSendState,
  getCloudSnapshot,
  getProvenTrackerIntent,
  listActiveCloudOperations,
  listCloudSnapshots,
  loadOperationFiles,
  markPartialApply,
  markPreflightConflict,
  markPreflightFailed,
  markTransmitNotTriggered,
  markTransmitPending,
  markTransmitUnknown,
  markTransmitting,
  markVerifying,
  pruneGateCloudSnapshots,
  recordAppliedSteps,
  settleFromEvidence,
  settleVerified,
  settleVerifyMismatch,
} from '../src/cloud-operations.ts';
import { trackerIntentFromPrefs } from '../src/cloud-state.ts';
import type { AppliedStepRecord, CloudStep, PortalContent } from '../src/cloud-wire.ts';
import { all, encrypt, one, run, type Store } from '../src/db.ts';
import { applyPull, cacheStatus } from '../src/gate-cache.ts';
import { getGate, updateGateLogin } from '../src/gate-list.ts';
import { must } from './helpers/assert.ts';
import { syntheticGate, withStore } from './helpers/gate-cache-harness.ts';

const GATE_1_PHONE = '5550100';
const GATE_2_PHONE = '5550101';
const ENTRY_1 = '10001';
const ENTRY_2 = '10002';
const ACCOUNT_A = 'dks:acct-a';
const ACCOUNT_B = 'dks:acct-b';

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

function syntheticContent(): PortalContent {
  const noDays = {
    sun: false,
    mon: false,
    tue: false,
    wed: false,
    thu: false,
    fri: false,
    sat: false,
  };
  return {
    residents: [],
    vendors: [],
    residentSettings: { residentHeader: 'Residents', vendorHeader: 'Vendors' },
    systemInfo: {
      memory: '1000',
      talkTime: '1:00',
      digitsInDirCode: '3',
      antiPassBackEnabled: false,
      serviceType: 'Cellular',
      modelNumber: '1835',
      areaCodes: '10 Area Codes',
      areaCodesOptions: ['10 Area Codes', '255 Area Codes'],
      dialFirst: '',
      relays: [],
      transactionsEnabled: true,
      interfaceWith: false,
      trackerEnabled: false,
      multipleSystems: false,
      baudRate: '9600',
      timeZone: 'Central',
    },
    holdOpen: [],
    securityLevels: {},
    antiPassBack: {
      mode: 'Off',
      modeOptions: ['Off'],
      recordFacilityCounterEvery: 'Off',
      recordFacilityCounterEveryOptions: ['Off'],
      relaysIn: {},
      relaysOut: {},
      resyncAllDevices: false,
      enableResyncList: false,
      resyncList: ['', '', '', '', ''],
      resetFacilityCounter: false,
      facilityCounter: '',
      enableScheduledResyncAll: false,
      scheduledResyncDays: noDays,
      scheduledResyncTime: '',
    },
    relaysConfig: {
      relays: [],
      tracker1Available: false,
      tracker1Enabled: false,
      tracker2Available: false,
      tracker2Enabled: false,
    },
    deviceAssociations: [],
    facilityCodes: { enabled: false, codes: [] },
    holidays: { holidaysForSecurityLevels: false, holidays: [] },
    systemMessage: {
      mode: 'Single Line',
      singleLineMessage: 'WELCOME',
      singleLineInstructions: 'DIAL',
      eightLineMessages: ['', '', '', ''],
      eightLineInstructions: ['', '', '', ''],
    },
    relayElevator: { matrix: {} },
    elevatorReferences: [],
    fetchedAt: T0.toISOString(),
  };
}

async function seedCloudGate(store: Store, phone: string, entrySystemId: string): Promise<void> {
  await run(
    store,
    `INSERT INTO managed_gates (
       phone, master_code, dks_user, dks_password, added_by, added_at,
       conn_type, system_family, dk_cloud_enabled, dk_cloud_entry_system_id
     ) VALUES ($1, $2, 'synth-user', $3, 'admin', $4, 'dks_cellular', 'series30', TRUE, $5)`,
    [phone, encrypt(store, '1234'), encrypt(store, 'synth-pw'), T0.toISOString(), entrySystemId],
  );
}

async function createAndApply(
  store: Store,
  opts: {
    phone?: string;
    entrySystemId?: string;
    accountLockKey?: string;
    fence?: Date;
    tracker?: { enabled: boolean; tracker1: boolean; tracker2: boolean } | null;
    reason?: 'pre_apply' | 'pre_overwrite';
    stepPlan?: CloudStep[];
  } = {},
) {
  const gate = syntheticGate();
  const phone = opts.phone ?? GATE_1_PHONE;
  const entrySystemId = opts.entrySystemId ?? ENTRY_1;
  const opId = crypto.randomUUID();
  await createPreflightOperation(store, {
    operationId: opId,
    phone,
    accountLockKey: opts.accountLockKey ?? ACCOUNT_A,
    entrySystemId,
    accountFenceUntil: opts.fence ?? FUTURE_FENCE,
    preparedAt: T0,
    actor: 'admin',
    jobOrigin: 'manual',
    baseMode: gate.areaCodeMode,
    workingMode: gate.areaCodeMode,
    nonBinaryIntent: opts.tracker ?? null,
  });
  const applied = await beginApplying(store, {
    operationId: opId,
    transferMode: 'delta',
    accountFenceUntil: opts.fence ?? FUTURE_FENCE,
    preparedAt: T0,
    actor: 'admin',
    jobOrigin: 'manual',
    baseMode: gate.areaCodeMode,
    workingMode: gate.areaCodeMode,
    nonBinaryIntent: opts.tracker ?? null,
    stepPlan: opts.stepPlan ?? [SAMPLE_STEP],
    baseFiles: { 'names.bin': gate.names, 'phone.bin': gate.phone, 'cards.bin': gate.cards },
    workingFiles: { 'names.bin': gate.names, 'phone.bin': gate.phone, 'cards.bin': gate.cards },
    snapshot: {
      reason: opts.reason ?? 'pre_apply',
      projection: syntheticContent(),
    },
  });
  return { opId, gate, ...applied };
}

test(
  'covers every §2.5.2 transition row including lost state in each phase and illegal transitions',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);

    // preflight -> conflict / failed / cancelled (lost state or cancel)
    const pConflict = crypto.randomUUID();
    await createPreflightOperation(store, {
      operationId: pConflict,
      phone: GATE_1_PHONE,
      accountLockKey: ACCOUNT_A,
      entrySystemId: ENTRY_1,
      accountFenceUntil: FUTURE_FENCE,
      actor: 'admin',
      jobOrigin: 'manual',
    });
    assert.equal(
      (await markPreflightConflict(store, pConflict, 'CLOUD_STATE_CONFLICT')).status,
      'conflict',
    );
    await assert.rejects(() => cancelPreflight(store, pConflict), CloudOperationStateError);

    const pFailed = crypto.randomUUID();
    await createPreflightOperation(store, {
      operationId: pFailed,
      phone: GATE_1_PHONE,
      accountLockKey: ACCOUNT_A,
      entrySystemId: ENTRY_1,
      accountFenceUntil: FUTURE_FENCE,
      actor: 'admin',
      jobOrigin: 'manual',
    });
    assert.equal((await markPreflightFailed(store, pFailed, 'AUTH_FAILED')).status, 'failed');

    const pCancelled = crypto.randomUUID();
    await createPreflightOperation(store, {
      operationId: pCancelled,
      phone: GATE_1_PHONE,
      accountLockKey: ACCOUNT_A,
      entrySystemId: ENTRY_1,
      accountFenceUntil: PAST_FENCE,
      actor: 'admin',
      jobOrigin: 'manual',
    });
    assert.equal(
      (await cancelPreflight(store, pCancelled, 'OPERATION_NOT_FOUND')).status,
      'cancelled',
    );

    // applying: zero-write conflict/failed/cancelled succeed when no steps exist
    const aConflict = await createAndApply(store);
    assert.equal(
      (
        await settleFromEvidence(store, {
          operationId: aConflict.opId,
          expectedStatus: 'applying',
          evidence: {
            kind: 'authoritative',
            phase: 'failed',
            appliedSteps: [],
            errorCode: 'CLOUD_STATE_CONFLICT',
          },
        })
      ).status,
      'conflict',
    );
    const aFailed = await createAndApply(store);
    assert.equal(
      (
        await settleFromEvidence(store, {
          operationId: aFailed.opId,
          expectedStatus: 'applying',
          evidence: {
            kind: 'authoritative',
            phase: 'failed',
            appliedSteps: [],
            errorCode: 'TIMEOUT',
          },
        })
      ).status,
      'failed',
    );

    const aCancelZero = await createAndApply(store);
    assert.equal(
      (
        await settleFromEvidence(store, {
          operationId: aCancelZero.opId,
          expectedStatus: 'applying',
          evidence: { kind: 'authoritative', phase: 'cancelled', appliedSteps: [] },
        })
      ).status,
      'cancelled',
    );

    // applying: indeterminate -> applied promotion and appending succeed; regressions are rejected
    const aPartial = await createAndApply(store);
    const indeterminateStep: AppliedStepRecord = { ...APPLIED_STEP, status: 'indeterminate' };
    const secondStep: AppliedStepRecord = {
      stepId: 'step-2',
      kind: 'update_holidays',
      status: 'applied',
      at: T0.toISOString(),
    };
    await recordAppliedSteps(store, aPartial.opId, [indeterminateStep]);
    await recordAppliedSteps(store, aPartial.opId, [APPLIED_STEP]);
    await assert.rejects(
      () => recordAppliedSteps(store, aPartial.opId, []),
      CloudOperationStateError,
    );
    await assert.rejects(
      () => recordAppliedSteps(store, aPartial.opId, [indeterminateStep]),
      CloudOperationStateError,
    );
    await assert.rejects(
      () => recordAppliedSteps(store, aPartial.opId, [secondStep]),
      CloudOperationStateError,
    );
    await assert.rejects(
      () => markPartialApply(store, aPartial.opId, { appliedSteps: [] }),
      CloudOperationStateError,
    );
    // Regression attempts must not clear applied_steps or unlock zero-write exits / cancellation
    assert.deepEqual((await getCloudOperation(store, aPartial.opId))?.appliedSteps, [APPLIED_STEP]);
    await assert.rejects(
      () =>
        settleFromEvidence(store, {
          operationId: aPartial.opId,
          expectedStatus: 'applying',
          evidence: { kind: 'authoritative', phase: 'cancelled', appliedSteps: [] },
        }),
      CloudOperationStateError,
    );
    await recordAppliedSteps(store, aPartial.opId, [APPLIED_STEP, secondStep]);
    assert.equal(
      (
        await settleFromEvidence(store, {
          operationId: aPartial.opId,
          expectedStatus: 'applying',
          evidence: {
            kind: 'authoritative',
            phase: 'cancelled',
            appliedSteps: [APPLIED_STEP, secondStep],
          },
        })
      ).status,
      'partial_apply',
    );
    assert.equal((await getCloudOperation(store, aPartial.opId))?.status, 'partial_apply');

    // applying: lost state -> partial_apply
    const aLost = await createAndApply(store, { fence: PAST_FENCE });
    assert.equal(
      (await markPartialApply(store, aLost.opId, { errorCode: 'OPERATION_NOT_FOUND' })).status,
      'partial_apply',
    );

    // transmit_pending -> partial_apply (proven not triggered after >=1 applied step)
    const tpNotTriggered = await createAndApply(store);
    await markTransmitPending(store, tpNotTriggered.opId, {
      accountFenceUntil: FUTURE_FENCE,
      appliedSteps: [APPLIED_STEP],
    });
    assert.equal(
      (await markTransmitNotTriggered(store, tpNotTriggered.opId, 'CLOUD_STATE_CONFLICT')).status,
      'partial_apply',
    );

    // transmit_pending -> transmit_unknown (lost state) -> abandoned (only after fence)
    const tpLost = await createAndApply(store, { fence: FUTURE_FENCE });
    await markTransmitPending(store, tpLost.opId, { accountFenceUntil: FUTURE_FENCE });
    assert.equal(
      (await markTransmitUnknown(store, tpLost.opId, 'transmit_pending', 'OPERATION_NOT_FOUND'))
        .status,
      'transmit_unknown',
    );
    await assert.rejects(
      () => abandonOperation(store, tpLost.opId, { now: T0 }),
      CloudOperationStateError,
    );
    assert.equal(
      (await abandonOperation(store, tpLost.opId, { now: new Date('2099-01-01T00:00:01.000Z') }))
        .status,
      'abandoned',
    );

    // transmitting -> transmit_unknown (lost state) -> verified via next residents pull
    const txLost = await createAndApply(store);
    await markTransmitPending(store, txLost.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, txLost.opId, { dataCommSessionId: 'dc-1' });
    assert.equal(
      (await markTransmitUnknown(store, txLost.opId, 'transmitting', 'OPERATION_NOT_FOUND')).status,
      'transmit_unknown',
    );
    assert.equal(
      (
        await settleVerified(store, {
          operationId: txLost.opId,
          phone: GATE_1_PHONE,
          expectedStatus: 'transmit_unknown',
        })
      ).status,
      'verified',
    );

    // transmitting -> verifying (failure still enters verifying) -> transmit_unknown (pull fails) -> verify_mismatch
    const txVerify = await createAndApply(store);
    await markTransmitPending(store, txVerify.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, txVerify.opId);
    const verifying = await markVerifying(store, txVerify.opId, {
      dataCommSessionId: 'dc-2',
      errorCode: 'TIMEOUT',
    });
    assert.equal(verifying.status, 'verifying');
    assert.equal(verifying.dataCommSessionId, 'dc-2');
    assert.equal(
      (await markTransmitUnknown(store, txVerify.opId, 'verifying', 'PULL_FAILED')).status,
      'transmit_unknown',
    );
    const mismatched = await settleVerifyMismatch(store, {
      operationId: txVerify.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'transmit_unknown',
      errorCode: 'CLOUD_VERIFY_MISMATCH',
    });
    assert.equal(mismatched.status, 'verify_mismatch');

    // verifying -> verified (happy path) and illegal transition out of terminal
    const happy = await createAndApply(store);
    await markTransmitPending(store, happy.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, happy.opId);
    await markVerifying(store, happy.opId);
    const done = await settleVerified(store, {
      operationId: happy.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });
    assert.equal(done.status, 'verified');
    await assert.rejects(() => markPartialApply(store, happy.opId), CloudOperationStateError);
    await assert.rejects(() => markVerifying(store, happy.opId), CloudOperationStateError);
  }),
);

test(
  'enforces concurrent claims on one account and on one gate',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    await seedCloudGate(store, GATE_2_PHONE, ENTRY_2);

    // Two concurrent claims on one account (different phones).
    const acctResults = await Promise.allSettled([
      createPreflightOperation(store, {
        operationId: crypto.randomUUID(),
        phone: GATE_1_PHONE,
        accountLockKey: ACCOUNT_A,
        entrySystemId: ENTRY_1,
        accountFenceUntil: FUTURE_FENCE,
        actor: 'admin',
        jobOrigin: 'manual',
      }),
      createPreflightOperation(store, {
        operationId: crypto.randomUUID(),
        phone: GATE_2_PHONE,
        accountLockKey: ACCOUNT_A,
        entrySystemId: ENTRY_2,
        accountFenceUntil: FUTURE_FENCE,
        actor: 'admin',
        jobOrigin: 'manual',
      }),
    ]);
    const acctOk = acctResults.filter((r) => r.status === 'fulfilled');
    const acctErr = acctResults.filter((r) => r.status === 'rejected');
    assert.equal(acctOk.length, 1);
    assert.equal(acctErr.length, 1);
    assert.ok(acctErr[0]?.reason instanceof CloudOperationConflictError);
    assert.equal(acctErr[0].reason.scope, 'account');
    await cancelPreflight(store, must(acctOk[0]).value.operationId);

    // Two concurrent claims on one gate (different account lock keys).
    const gateResults = await Promise.allSettled([
      createPreflightOperation(store, {
        operationId: crypto.randomUUID(),
        phone: GATE_1_PHONE,
        accountLockKey: ACCOUNT_A,
        entrySystemId: ENTRY_1,
        accountFenceUntil: FUTURE_FENCE,
        actor: 'admin',
        jobOrigin: 'manual',
      }),
      createPreflightOperation(store, {
        operationId: crypto.randomUUID(),
        phone: GATE_1_PHONE,
        accountLockKey: ACCOUNT_B,
        entrySystemId: ENTRY_1,
        accountFenceUntil: FUTURE_FENCE,
        actor: 'admin',
        jobOrigin: 'manual',
      }),
    ]);
    const gateOk = gateResults.filter((r) => r.status === 'fulfilled');
    const gateErr = gateResults.filter((r) => r.status === 'rejected');
    assert.equal(gateOk.length, 1);
    assert.equal(gateErr.length, 1);
    assert.ok(gateErr[0]?.reason instanceof CloudOperationConflictError);
    assert.equal(gateErr[0].reason.scope, 'gate');
  }),
);

test(
  'encrypts stored operation files at rest and rolls back atomic beginApplying / settleVerified hooks',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const secretMarker = Buffer.from('SYNTHETIC-RESIDENT-PLAINTEXT-MARKER', 'utf8');
    const opId = crypto.randomUUID();
    await createPreflightOperation(store, {
      operationId: opId,
      phone: GATE_1_PHONE,
      accountLockKey: ACCOUNT_A,
      entrySystemId: ENTRY_1,
      accountFenceUntil: FUTURE_FENCE,
      actor: 'admin',
      jobOrigin: 'manual',
    });

    // beginApplying rolls back cleanly when onCommit fails.
    await assert.rejects(
      () =>
        beginApplying(store, {
          operationId: opId,
          transferMode: 'full',
          accountFenceUntil: FUTURE_FENCE,
          preparedAt: T0,
          actor: 'admin',
          jobOrigin: 'manual',
          baseMode: 10,
          workingMode: 10,
          nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
          stepPlan: [SAMPLE_STEP],
          baseFiles: { 'names.bin': secretMarker },
          workingFiles: { 'names.bin': secretMarker },
          snapshot: { reason: 'pre_overwrite', projection: syntheticContent() },
          onCommit: async () => {
            throw new Error('history write failed');
          },
        }),
      /history write failed/,
    );
    assert.equal((await getCloudOperation(store, opId))?.status, 'preflight');
    assert.equal((await listCloudSnapshots(store, GATE_1_PHONE)).length, 0);

    // Committing succeeds and stores ciphertext, never plaintext.
    await beginApplying(store, {
      operationId: opId,
      transferMode: 'full',
      accountFenceUntil: FUTURE_FENCE,
      preparedAt: T0,
      actor: 'admin',
      jobOrigin: 'manual',
      baseMode: 10,
      workingMode: 10,
      nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
      stepPlan: [SAMPLE_STEP],
      baseFiles: { 'names.bin': secretMarker },
      workingFiles: { 'names.bin': secretMarker },
      snapshot: { reason: 'pre_overwrite', projection: syntheticContent() },
    });

    const rawRows = await all<{ role: string; data: Buffer }>(
      store,
      'SELECT role, data FROM gate_cloud_operation_files WHERE operation_id = $1',
      [opId],
    );
    assert.equal(rawRows.length, 2);
    for (const row of rawRows) {
      assert.equal(row.data.equals(secretMarker), false);
      assert.equal(row.data.includes(secretMarker), false);
    }
    assert.deepEqual((await loadOperationFiles(store, opId, 'base'))['names.bin'], secretMarker);
    assert.deepEqual((await loadOperationFiles(store, opId, 'working'))['names.bin'], secretMarker);

    // settleVerified rolls back if onSettle throws.
    await markTransmitPending(store, opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, opId);
    await markVerifying(store, opId, {
      transmitCompleted: true,
      evidenceComplete: true,
    });
    await assert.rejects(
      () =>
        settleVerified(store, {
          operationId: opId,
          phone: GATE_1_PHONE,
          expectedStatus: 'verifying',
          onSettle: async () => {
            throw new Error('acceptSentPull failed');
          },
        }),
      /acceptSentPull failed/,
    );
    assert.equal((await getCloudOperation(store, opId))?.status, 'verifying');
    assert.equal(Object.keys(await loadOperationFiles(store, opId, 'working')).length, 1);
  }),
);

test(
  'retains 10 snapshots and verified settlement prunes superseded files and step_plan without deleting rows',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    await seedCloudGate(store, GATE_2_PHONE, ENTRY_2);

    const createdOps: string[] = [];
    for (let i = 0; i < 12; i++) {
      const op = await createAndApply(store, {
        tracker: { enabled: true, tracker1: i === 11, tracker2: false },
      });
      createdOps.push(op.opId);
      if (i < 11) {
        await markPartialApply(store, op.opId, { errorCode: 'PARTIAL' });
      } else {
        await markTransmitPending(store, op.opId, { accountFenceUntil: FUTURE_FENCE });
        await markTransmitting(store, op.opId);
        await markVerifying(store, op.opId, {
          transmitCompleted: true,
          evidenceComplete: true,
        });
      }
    }

    const snapshots = await listCloudSnapshots(store, GATE_1_PHONE);
    assert.equal(snapshots.length, 10);
    assert.equal(snapshots[0]?.operationId, createdOps[11]);
    assert.equal(snapshots[9]?.operationId, createdOps[2]);
    assert.equal(await getCloudSnapshot(store, GATE_2_PHONE, must(snapshots[0]).id), null);
    assert.equal(
      (await getCloudSnapshot(store, GATE_1_PHONE, must(snapshots[0]).id))?.entrySystemId,
      ENTRY_1,
    );

    // An operation on another binding must stay untouched.
    const otherBinding = await createAndApply(store, {
      phone: GATE_2_PHONE,
      entrySystemId: ENTRY_2,
      accountLockKey: ACCOUNT_B,
    });

    await settleVerified(store, {
      operationId: must(createdOps[11]),
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });

    // All 12 operation rows and all 10 retained snapshot rows remain intact.
    const opCount = must(
      await one<{ n: number }>(
        store,
        'SELECT COUNT(*)::int AS n FROM gate_cloud_operations WHERE phone = $1',
        [GATE_1_PHONE],
      ),
    ).n;
    assert.equal(opCount, 12);
    assert.equal((await listCloudSnapshots(store, GATE_1_PHONE)).length, 10);

    // Files and step_plan are cleared for current + earlier superseded ops, while non_binary_intent stays.
    const fileCount = must(
      await one<{ n: number }>(
        store,
        `SELECT COUNT(*)::int AS n FROM gate_cloud_operation_files
         WHERE operation_id IN (SELECT operation_id FROM gate_cloud_operations WHERE phone = $1)`,
        [GATE_1_PHONE],
      ),
    ).n;
    assert.equal(fileCount, 0);
    const nonEmptyPlans = must(
      await one<{ n: number }>(
        store,
        `SELECT COUNT(*)::int AS n FROM gate_cloud_operations
         WHERE phone = $1 AND step_plan <> '[]'::jsonb`,
        [GATE_1_PHONE],
      ),
    ).n;
    assert.equal(nonEmptyPlans, 0);
    assert.deepEqual((await getCloudOperation(store, must(createdOps[11])))?.nonBinaryIntent, {
      enabled: true,
      tracker1: true,
      tracker2: false,
    });

    // Different binding still has its files and step_plan intact.
    assert.equal(Object.keys(await loadOperationFiles(store, otherBinding.opId, 'base')).length, 3);
    assert.equal((await getCloudOperation(store, otherBinding.opId))?.stepPlan.length, 1);
  }),
);

test(
  'latest-writer portalReconcilePending ignores zero-write ops and nonBinaryPending tracks Tracker intent',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const savedTracker = { enabled: true, tracker1: true, tracker2: false };

    // No operations yet: portalReconcilePending=false, nonBinaryPending=true (missing verified value).
    const initial = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker,
    });
    assert.equal(initial.portalReconcilePending, false);
    assert.equal(initial.nonBinaryPending, true);
    assert.equal(
      computeNonBinaryPending(savedTracker, null, { overlayEnabled: false, supportsTracker: true }),
      false,
    );

    // partial_apply sets portalReconcilePending=true.
    const partial = await createAndApply(store, { stepPlan: [SAMPLE_STEP] });
    await markPartialApply(store, partial.opId, { errorCode: 'PARTIAL' });

    // Subsequent zero-write conflict, failed, and cancelled do not hide partial_apply.
    const c = await createAndApply(store);
    await settleFromEvidence(store, {
      operationId: c.opId,
      expectedStatus: 'applying',
      evidence: {
        kind: 'authoritative',
        phase: 'failed',
        appliedSteps: [],
        errorCode: 'CLOUD_STATE_CONFLICT',
      },
    });
    const f = await createAndApply(store);
    await settleFromEvidence(store, {
      operationId: f.opId,
      expectedStatus: 'applying',
      evidence: {
        kind: 'authoritative',
        phase: 'failed',
        appliedSteps: [],
        errorCode: 'FAIL',
      },
    });
    const x = await createAndApply(store);
    await settleFromEvidence(store, {
      operationId: x.opId,
      expectedStatus: 'applying',
      evidence: { kind: 'authoritative', phase: 'cancelled', appliedSteps: [] },
    });

    const afterZeroWrites = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker,
    });
    assert.equal(afterZeroWrites.portalReconcilePending, true);
    assert.equal(afterZeroWrites.pendingRepairOperationId, partial.opId);

    // verified clears portalReconcilePending and matches savedTracker.
    const verifiedOp = await createAndApply(store, { tracker: savedTracker });
    await markTransmitPending(store, verifiedOp.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, verifiedOp.opId);
    await markVerifying(store, verifiedOp.opId, {
      transmitCompleted: true,
      evidenceComplete: true,
    });
    await settleVerified(store, {
      operationId: verifiedOp.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });

    const settled = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker,
    });
    assert.equal(settled.portalReconcilePending, false);
    assert.equal(settled.nonBinaryPending, false);
    assert.equal(settled.pendingRepairOperationId, null);

    // Changed Tracker intent flips nonBinaryPending back to true.
    const changed = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker: { enabled: true, tracker1: false, tracker2: false },
    });
    assert.equal(changed.nonBinaryPending, true);
  }),
);

test(
  'recovery queries distinguish active ops and blocked gates',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    await seedCloudGate(store, GATE_2_PHONE, ENTRY_2);

    const expiredActive = await createAndApply(store, {
      phone: GATE_1_PHONE,
      entrySystemId: ENTRY_1,
      accountLockKey: ACCOUNT_A,
      fence: PAST_FENCE,
    });

    const unknownFuture = await createAndApply(store, {
      phone: GATE_2_PHONE,
      entrySystemId: ENTRY_2,
      accountLockKey: ACCOUNT_B,
      fence: FUTURE_FENCE,
    });
    await markTransmitPending(store, unknownFuture.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitUnknown(store, unknownFuture.opId, 'transmit_pending');

    assert.deepEqual(
      (await listActiveCloudOperations(store)).map((op) => op.operationId),
      [expiredActive.opId],
    );
    assert.equal(
      (await getActiveGateOperation(store, GATE_1_PHONE))?.operationId,
      expiredActive.opId,
    );
    assert.equal(
      (await getActiveGateOperation(store, GATE_2_PHONE))?.operationId,
      unknownFuture.opId,
    );
  }),
);

test(
  'stored snapshot has no master code or sibling system',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const gate = syntheticGate();
    const opId = crypto.randomUUID();
    await createPreflightOperation(store, {
      operationId: opId,
      phone: GATE_1_PHONE,
      accountLockKey: ACCOUNT_A,
      entrySystemId: ENTRY_1,
      accountFenceUntil: FUTURE_FENCE,
      preparedAt: T0,
      actor: 'admin',
      jobOrigin: 'manual',
    });

    // Simulate a dirty wire payload containing masterCode and sibling systems.
    const dirtyWire: PortalContent = JSON.parse(
      JSON.stringify({
        ...syntheticContent(),
        entrySystem: {
          id: ENTRY_1,
          entrySystemName: 'Synthetic Gate',
          masterCode: '9876',
          systemPhone: GATE_1_PHONE,
        },
        scheduledTransfers: {
          systems: [{ id: ENTRY_2, name: 'Sibling Gate', masterCode: '5432' }],
          slots: [],
        },
        unexpectedTopLevel: 'SHOULD_BE_DROPPED',
        residents: [
          {
            id: 'r1',
            name: 'Synth',
            hide: false,
            areaCode: '555',
            phone: '010-0001',
            directoryCode: '001',
            entryCode: '1234',
            securityLevel: '01',
            deviceType: '',
            device: '',
            multiDevice: '',
            floor: '',
            elevatorRefno: '',
            notes: '',
            extraDevices: '',
            cards: [],
            masterCode: 'LEAKED_NESTED_SECRET',
          },
        ],
      }),
    ) as PortalContent;

    const { snapshot } = await beginApplying(store, {
      operationId: opId,
      transferMode: 'delta',
      accountFenceUntil: FUTURE_FENCE,
      preparedAt: T0,
      actor: 'admin',
      jobOrigin: 'manual',
      baseMode: gate.areaCodeMode,
      workingMode: gate.areaCodeMode,
      nonBinaryIntent: null,
      stepPlan: [SAMPLE_STEP],
      baseFiles: { 'names.bin': gate.names },
      workingFiles: { 'names.bin': gate.names },
      snapshot: { reason: 'pre_apply', projection: dirtyWire },
    });

    const raw = must(
      await one<{ raw_json: string }>(
        store,
        'SELECT projection::text AS raw_json FROM gate_cloud_snapshots WHERE id = $1::bigint',
        [snapshot.id],
      ),
    ).raw_json;
    assert.equal(raw.includes('9876'), false);
    assert.equal(raw.includes('5432'), false);
    assert.equal(raw.includes('Sibling Gate'), false);
    assert.equal(raw.includes('LEAKED_NESTED_SECRET'), false);
    assert.equal(raw.includes('SHOULD_BE_DROPPED'), false);
    assert.equal(raw.includes('entrySystem'), false);
    assert.equal(raw.includes('scheduledTransfers'), false);

    const loaded = must(await getCloudSnapshot(store, GATE_1_PHONE, snapshot.id));
    assert.equal('entrySystem' in loaded.projection, false);
    assert.equal('scheduledTransfers' in loaded.projection, false);
    assert.equal(loaded.projection.residents.length, 1);
    assert.equal(loaded.projection.residents[0]?.name, 'Synth');
  }),
);

test(
  "pruning keeps the unfinished writer's snapshot",
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);

    // Unfinished latest writer (partial_apply).
    const writer = await createAndApply(store);
    await markPartialApply(store, writer.opId, { errorCode: 'CLOUD_PARTIAL_APPLY' });

    // 12 subsequent zero-write failures/conflicts/cancels trigger pruning past retention 10.
    for (let i = 0; i < 12; i++) {
      const retry = await createAndApply(store);
      if (i % 3 === 0) {
        await settleFromEvidence(store, {
          operationId: retry.opId,
          expectedStatus: 'applying',
          evidence: {
            kind: 'authoritative',
            phase: 'failed',
            appliedSteps: [],
            errorCode: 'CLOUD_STATE_CONFLICT',
          },
        });
      } else if (i % 3 === 1) {
        await settleFromEvidence(store, {
          operationId: retry.opId,
          expectedStatus: 'applying',
          evidence: {
            kind: 'authoritative',
            phase: 'failed',
            appliedSteps: [],
            errorCode: 'APPLY_FAILED',
          },
        });
      } else {
        await settleFromEvidence(store, {
          operationId: retry.opId,
          expectedStatus: 'applying',
          evidence: { kind: 'authoritative', phase: 'cancelled', appliedSteps: [] },
        });
      }
    }

    const snapshots = await listCloudSnapshots(store, GATE_1_PHONE);
    assert.ok(snapshots.some((s) => s.id === writer.snapshot.id));
    assert.notEqual(await getCloudSnapshot(store, GATE_1_PHONE, writer.snapshot.id), null);

    // Once a newer operation verifies, the old partial_apply snapshot is eligible to be pruned.
    const verified = await createAndApply(store);
    await markTransmitPending(store, verified.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, verified.opId);
    await markVerifying(store, verified.opId);
    await settleVerified(store, {
      operationId: verified.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });
    // Another apply triggers prune with the verified op now as latest writer.
    const later = await createAndApply(store);
    await settleFromEvidence(store, {
      operationId: later.opId,
      expectedStatus: 'applying',
      evidence: { kind: 'authoritative', phase: 'cancelled', appliedSteps: [] },
    });
    assert.equal(await getCloudSnapshot(store, GATE_1_PHONE, writer.snapshot.id), null);
  }),
);

test(
  'zero-step cancel settles cancelled',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);

    const op = await createAndApply(store);
    const settled = await settleFromEvidence(store, {
      operationId: op.opId,
      expectedStatus: 'applying',
      evidence: { kind: 'authoritative', phase: 'cancelled', appliedSteps: [] },
    });
    assert.equal(settled.status, 'cancelled');
    assert.equal(settled.evidenceComplete, true);
    assert.equal(settled.errorDetail?.evidenceComplete, undefined);

    // Authoritative zero-step failure also stays zero-write (never partial_apply).
    const failed = await createAndApply(store);
    const settledFail = await settleFromEvidence(store, {
      operationId: failed.opId,
      expectedStatus: 'applying',
      evidence: {
        kind: 'authoritative',
        phase: 'failed',
        appliedSteps: [],
        errorCode: 'CLOUD_STATE_CONFLICT',
      },
    });
    assert.equal(settledFail.status, 'conflict');
    assert.equal(settledFail.evidenceComplete, true);

    // Lost state in applying becomes partial_apply with evidenceComplete=false even with 0 steps,
    // even if sidecar diagnostic errorDetail claims evidenceComplete/applyCompleted.
    const lost = await createAndApply(store);
    const settledLost = await settleFromEvidence(store, {
      operationId: lost.opId,
      expectedStatus: 'applying',
      evidence: {
        kind: 'lost',
        reason: 'sidecar_lost',
        errorDetail: { evidenceComplete: true, applyCompleted: true },
      },
    });
    assert.equal(settledLost.status, 'partial_apply');
    assert.equal(settledLost.evidenceComplete, false);
    assert.equal(settledLost.applyCompleted, false);

    // Recovery finding the sidecar at phase='applied' sets applyCompleted=true from the phase.
    const recoveredApplied = await createAndApply(store);
    const settledApplied = await settleFromEvidence(store, {
      operationId: recoveredApplied.opId,
      expectedStatus: 'applying',
      evidence: { kind: 'authoritative', phase: 'applied', appliedSteps: [APPLIED_STEP] },
    });
    assert.equal(settledApplied.status, 'partial_apply');
    assert.equal(settledApplied.evidenceComplete, true);
    assert.equal(settledApplied.applyCompleted, true);

    // No-op apply -> transmit_pending -> authoritative sendTriggered=false never becomes partial_apply.
    const noopCancel = await createAndApply(store, { stepPlan: [] });
    await markTransmitPending(store, noopCancel.opId, {
      accountFenceUntil: FUTURE_FENCE,
      appliedSteps: [],
    });
    await assert.rejects(
      () => markTransmitNotTriggered(store, noopCancel.opId, 'CLOUD_PARTIAL_APPLY'),
      CloudOperationStateError,
    );
    const settledNoopCancel = await settleFromEvidence(store, {
      operationId: noopCancel.opId,
      expectedStatus: 'transmit_pending',
      evidence: {
        kind: 'authoritative',
        phase: 'cancelled',
        sendTriggered: false,
        appliedSteps: [],
      },
    });
    assert.equal(settledNoopCancel.status, 'cancelled');
    assert.equal(settledNoopCancel.evidenceComplete, true);

    const noopFail = await createAndApply(store, { stepPlan: [] });
    await markTransmitPending(store, noopFail.opId, {
      accountFenceUntil: FUTURE_FENCE,
      appliedSteps: [],
    });
    const settledNoopFail = await settleFromEvidence(store, {
      operationId: noopFail.opId,
      expectedStatus: 'transmit_pending',
      evidence: {
        kind: 'authoritative',
        phase: 'failed',
        sendTriggered: false,
        appliedSteps: [],
        errorCode: 'TRANSMIT_BLOCKED',
      },
    });
    assert.equal(settledNoopFail.status, 'failed');
    assert.equal(settledNoopFail.evidenceComplete, true);

    const noopConflict = await createAndApply(store, { stepPlan: [] });
    await markTransmitPending(store, noopConflict.opId, {
      accountFenceUntil: FUTURE_FENCE,
      appliedSteps: [],
    });
    const settledNoopConflict = await settleFromEvidence(store, {
      operationId: noopConflict.opId,
      expectedStatus: 'transmit_pending',
      evidence: {
        kind: 'authoritative',
        phase: 'failed',
        sendTriggered: false,
        appliedSteps: [],
        errorCode: 'CLOUD_STATE_CONFLICT',
      },
    });
    assert.equal(settledNoopConflict.status, 'conflict');
    assert.equal(settledNoopConflict.evidenceComplete, true);

    // Non-regression guard: a transmit_pending row with recorded steps rejects zero-step settlement.
    const writtenTp = await createAndApply(store);
    await markTransmitPending(store, writtenTp.opId, {
      accountFenceUntil: FUTURE_FENCE,
      appliedSteps: [APPLIED_STEP],
    });
    await assert.rejects(
      () =>
        settleFromEvidence(store, {
          operationId: writtenTp.opId,
          expectedStatus: 'transmit_pending',
          evidence: {
            kind: 'authoritative',
            phase: 'cancelled',
            sendTriggered: false,
            appliedSteps: [],
          },
        }),
      CloudOperationStateError,
    );
    const settledWrittenTp = await settleFromEvidence(store, {
      operationId: writtenTp.opId,
      expectedStatus: 'transmit_pending',
      evidence: {
        kind: 'authoritative',
        phase: 'cancelled',
        sendTriggered: false,
        appliedSteps: [APPLIED_STEP],
      },
    });
    assert.equal(settledWrittenTp.status, 'partial_apply');
    assert.equal(settledWrittenTp.evidenceComplete, true);
    assert.equal(settledWrittenTp.applyCompleted, true);
  }),
);

test(
  'disabling abandons an expired unknown in the login transaction',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const op = await createAndApply(store, { fence: PAST_FENCE });
    await markTransmitPending(store, op.opId, { accountFenceUntil: PAST_FENCE });
    await markTransmitUnknown(store, op.opId, 'transmit_pending');

    // Disabling while switching connection type in one call abandons and writes History atomically.
    const updated = await updateGateLogin(
      store,
      GATE_1_PHONE,
      { connType: 'network_tcp', netHost: '192.0.2.10', dkCloudEnabled: false },
      { actor: 'gate-admin-1', now: T0 },
    );
    assert.equal(updated.dkCloudEnabled, false);
    assert.equal(updated.dkCloudEntrySystemId, undefined);
    assert.equal(updated.connType, 'network_tcp');
    assert.equal((await getCloudOperation(store, op.opId))?.status, 'abandoned');
    assert.equal(await getActiveGateOperation(store, GATE_1_PHONE), null);

    const historyRows = await all<{ data: Record<string, unknown> }>(
      store,
      'SELECT data FROM history WHERE phone = $1',
      [GATE_1_PHONE],
    );
    assert.equal(historyRows.length, 1);
    const parsed = must(historyRows[0]).data;
    assert.equal(parsed.user, 'gate-admin-1');
    assert.equal(parsed.action, 'login');
    const summary = typeof parsed.summary === 'string' ? parsed.summary : '';
    assert.ok(summary.includes(op.opId));
  }),
);

test(
  'endOperationForBindingChange enforces D5 rows for running fence, expired active op, and unknown staying on',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);

    // Running fence -> 409 CLOUD_OPERATION_ACTIVE.
    const running = await createAndApply(store, { fence: FUTURE_FENCE });
    await assert.rejects(
      () =>
        updateGateLogin(
          store,
          GATE_1_PHONE,
          { dkCloudEnabled: false },
          { actor: 'admin', now: T0 },
        ),
      (err: Error & { status?: number; code?: string }) =>
        err.status === 409 && err.code === 'CLOUD_OPERATION_ACTIVE',
    );
    assert.equal((await getCloudOperation(store, running.opId))?.status, 'applying');

    // Active applying past fence -> settled as partial_apply (lost state) and login proceeds.
    await run(
      store,
      'UPDATE gate_cloud_operations SET account_fence_until = $2 WHERE operation_id = $1',
      [running.opId, PAST_FENCE.toISOString()],
    );
    const afterExpired = await updateGateLogin(
      store,
      GATE_1_PHONE,
      { masterCode: '4321' },
      { actor: 'admin', now: T0 },
    );
    assert.equal(afterExpired.masterCode, '4321');
    assert.equal((await getCloudOperation(store, running.opId))?.status, 'partial_apply');
    assert.equal((await getCloudOperation(store, running.opId))?.evidenceComplete, false);

    // transmit_unknown past fence while DK Cloud stays on -> 409, pull first.
    const unk = await createAndApply(store, { fence: PAST_FENCE });
    await markTransmitPending(store, unk.opId, { accountFenceUntil: PAST_FENCE });
    await markTransmitUnknown(store, unk.opId, 'transmit_pending');
    await assert.rejects(
      () =>
        endOperationForBindingChange(store, {
          phone: GATE_1_PHONE,
          bindingChanged: true,
          disablingOverlay: false,
          now: T0,
          readOnly: true,
        }),
      (err: Error & { status?: number; code?: string }) =>
        err.status === 409 && err.code === 'CLOUD_OPERATION_ACTIVE',
    );
    assert.equal((await getCloudOperation(store, unk.opId))?.status, 'transmit_unknown');
  }),
);

test(
  'null-intent send keeps the earlier verified Tracker',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const firstTracker = { enabled: true, tracker1: true, tracker2: false };

    const first = await createAndApply(store, { tracker: firstTracker });
    await markTransmitPending(store, first.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, first.opId);
    await markVerifying(store, first.opId, {
      transmitCompleted: true,
      errorDetail: { evidenceComplete: true },
    });
    await settleVerified(store, {
      operationId: first.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });

    // Subsequent verified send with null Tracker intent must not erase the earlier verified Tracker.
    const second = await createAndApply(store, { tracker: null });
    await markTransmitPending(store, second.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, second.opId);
    await markVerifying(store, second.opId);
    await settleVerified(store, {
      operationId: second.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });

    const pending = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker: firstTracker,
    });
    assert.deepEqual(pending.lastVerifiedTracker, firstTracker);
    assert.equal(pending.nonBinaryPending, false);
  }),
);

test(
  'cache status reports pending repair while edited is false',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const gate = syntheticGate();
    const names = Buffer.from(gate.names);
    names.set([1, 2, 3, 4], 0);
    names[0x04] = 0; // relay1Time = 0 so Tracker 1 toggle alone leaves derived binary files unedited.
    await applyPull(
      store,
      GATE_1_PHONE,
      { 'names.bin': names, 'phone.bin': gate.phone, 'cards.bin': gate.cards },
      gate.areaCodeMode,
      T0,
    );

    const before = await cacheStatus(store, GATE_1_PHONE);
    assert.equal(before.edited, false);
    assert.equal(before.portalReconcilePending, false);
    assert.equal(before.nonBinaryPending, false);

    // partial_apply sets portalReconcilePending while binary working copy stays unedited.
    const partial = await createAndApply(store);
    await markPartialApply(store, partial.opId, { errorCode: 'CLOUD_PARTIAL_APPLY' });

    const withRepair = await cacheStatus(store, GATE_1_PHONE);
    assert.equal(withRepair.edited, false);
    assert.equal(withRepair.portalReconcilePending, true);
    assert.equal(withRepair.nonBinaryPending, false);

    // Saved Tracker pref differing from verified Tracker sets nonBinaryPending while edited stays false.
    await run(store, 'INSERT INTO prefs (phone, data) VALUES ($1, $2::jsonb)', [
      GATE_1_PHONE,
      JSON.stringify({ tracker: { enabled: true, tracker1: true, tracker2: false } }),
    ]);
    const withTracker = await cacheStatus(store, GATE_1_PHONE);
    assert.equal(withTracker.edited, false);
    assert.equal(withTracker.portalReconcilePending, true);
    assert.equal(withTracker.nonBinaryPending, true);
  }),
);

test(
  'concurrent login change and operation start serialize cleanly',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);

    const results = await Promise.allSettled([
      updateGateLogin(store, GATE_1_PHONE, { dkCloudEnabled: false }, { actor: 'admin', now: T0 }),
      createPreflightOperation(store, {
        operationId: crypto.randomUUID(),
        phone: GATE_1_PHONE,
        accountLockKey: ACCOUNT_A,
        entrySystemId: ENTRY_1,
        accountFenceUntil: FUTURE_FENCE,
        preparedAt: T0,
        actor: 'admin',
        jobOrigin: 'manual',
      }),
    ]);

    const loginRes = must(results[0]);
    const opRes = must(results[1]);
    // Exactly one wins: either disable won (op start rejected) or op start won (disable returned 409).
    assert.notEqual(loginRes.status, opRes.status);
    const gateAfter = must(await getGate(store, GATE_1_PHONE));
    const activeAfter = await getActiveGateOperation(store, GATE_1_PHONE);
    if (loginRes.status === 'fulfilled') {
      assert.equal(gateAfter.dkCloudEnabled, false);
      assert.equal(activeAfter, null);
      assert.equal(opRes.status, 'rejected');
      assert.ok(opRes.reason instanceof CloudOperationConflictError);
    } else {
      assert.equal(gateAfter.dkCloudEnabled, true);
      assert.notEqual(activeAfter, null);
      const reason: unknown = loginRes.reason;
      assert.ok(reason && typeof reason === 'object');
      assert.equal('status' in reason ? reason.status : null, 409);
      assert.equal('code' in reason ? reason.code : null, 'CLOUD_OPERATION_ACTIVE');
    }
  }),
);

test(
  'two concurrent login changes serialize under row lock without losing updates or skipping abandon',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const op = await createAndApply(store, { fence: PAST_FENCE });
    await markTransmitPending(store, op.opId, { accountFenceUntil: PAST_FENCE });
    await markTransmitUnknown(store, op.opId, 'transmit_pending');

    // One disables DK Cloud (abandoning expired unknown); the other updates a disjoint field (dksPassword).
    const [disableRes, otherRes] = await Promise.all([
      updateGateLogin(store, GATE_1_PHONE, { dkCloudEnabled: false }, { actor: 'admin', now: T0 }),
      updateGateLogin(
        store,
        GATE_1_PHONE,
        { dksPassword: 'new-pw-value' },
        { actor: 'admin', now: T0 },
      ),
    ]);
    assert.ok(disableRes);
    assert.ok(otherRes);

    const after = must(await getGate(store, GATE_1_PHONE));
    assert.equal(after.dkCloudEnabled, false);
    assert.equal(after.dksPassword, 'new-pw-value');
    assert.equal((await getCloudOperation(store, op.opId))?.status, 'abandoned');
    const historyRows = await all<{ data: Record<string, unknown> }>(
      store,
      'SELECT data FROM history WHERE phone = $1',
      [GATE_1_PHONE],
    );
    const loginEvents = historyRows.filter((row) => row.data.action === 'login');
    assert.equal(loginEvents.length, 1);
  }),
);

test(
  'U-11 (N R-7): pruneGateCloudSnapshots retains snapshot for active in-flight operation',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const op = await createAndApply(store);
    const deleted = await pruneGateCloudSnapshots(store, GATE_1_PHONE, 0);
    assert.equal(deleted, 0);
    const remaining = await listCloudSnapshots(store, GATE_1_PHONE);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]?.operationId, op.opId);
  }),
);

test(
  'V-1: failed or unknown transmit with changed Tracker intent never settles verified or updates lastVerifiedTracker',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const trackerOn = { enabled: true, tracker1: true, tracker2: false };

    // Case 1: failed transmit after click (sendTriggered: true, phase: 'failed').
    const failedTx = await createAndApply(store, { tracker: trackerOn });
    await markTransmitPending(store, failedTx.opId, { accountFenceUntil: FUTURE_FENCE });
    await settleFromEvidence(store, {
      operationId: failedTx.opId,
      expectedStatus: 'transmit_pending',
      evidence: {
        kind: 'authoritative',
        phase: 'failed',
        appliedSteps: [],
        sendTriggered: true,
        errorCode: 'TRANSMIT_FAILED',
      },
    });
    let onSettleRan = false;
    const settledFailed = await settleVerified(store, {
      operationId: failedTx.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
      onSettle: async () => {
        onSettleRan = true;
      },
    });
    assert.equal(onSettleRan, true);
    assert.equal(settledFailed.status, 'verify_mismatch');
    assert.equal(settledFailed.errorDetail?.reason, 'tracker_transmit_unproven');
    assert.equal(await getProvenTrackerIntent(store, GATE_1_PHONE, ENTRY_1), null);
    const pendingAfterFailed = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker: trackerOn,
    });
    assert.equal(pendingAfterFailed.nonBinaryPending, true);

    // transmit_unknown settled via a later pull keeps board check and leaves Tracker pending without storing pulled files.
    const lostTx = await createAndApply(store, { tracker: trackerOn });
    await markTransmitPending(store, lostTx.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitUnknown(store, lostTx.opId, 'transmit_pending');
    let unknownPullAccepted = false;
    const settledUnknown = await settleVerified(store, {
      operationId: lostTx.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'transmit_unknown',
      onSettle: async () => {
        unknownPullAccepted = true;
      },
    });
    assert.equal(unknownPullAccepted, true);
    assert.equal(settledUnknown.status, 'verify_mismatch');
    assert.equal(await getProvenTrackerIntent(store, GATE_1_PHONE, ENTRY_1), null);

    // Completed transmit with matching Tracker intent settles verified.
    const completedTx = await createAndApply(store, { tracker: trackerOn });
    await markTransmitPending(store, completedTx.opId, { accountFenceUntil: FUTURE_FENCE });
    await settleFromEvidence(store, {
      operationId: completedTx.opId,
      expectedStatus: 'transmit_pending',
      evidence: {
        kind: 'authoritative',
        phase: 'transmit_complete',
        appliedSteps: [],
        sendTriggered: true,
      },
    });
    const verified = await settleVerified(store, {
      operationId: completedTx.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });
    assert.equal(verified.status, 'verified');
    assert.deepEqual(await getProvenTrackerIntent(store, GATE_1_PHONE, ENTRY_1), trackerOn);
  }),
);

test(
  'M-1: exhaustive Tracker intent model over sequences of up to 3 operations',
  withStore(async (store) => {
    const INTENTS = {
      A: { enabled: false, tracker1: false, tracker2: false },
      B: { enabled: true, tracker1: true, tracker2: false },
    } as const;
    type IntentKey = keyof typeof INTENTS;
    type Outcome =
      'completed' | 'uncertain' | 'stopped_before_click' | 'abandoned' | 'pull_fail_then_match';
    const INTENT_KEYS: readonly IntentKey[] = ['A', 'B'];
    const OUTCOMES: readonly Outcome[] = [
      'completed',
      'uncertain',
      'stopped_before_click',
      'abandoned',
      'pull_fail_then_match',
    ];
    const steps: Array<[IntentKey, Outcome]> = [];
    for (const ik of INTENT_KEYS) {
      for (const oc of OUTCOMES) steps.push([ik, oc]);
    }
    const baseFiles = { 'names.bin': syntheticGate().names };
    const snap = syntheticContent();
    let clockMs = T0.getTime();
    const nextTime = () => {
      clockMs += 1_000;
      return new Date(clockMs);
    };

    type ExtendedOutcome = Outcome | 'completed_mismatch' | 'completed_abandoned' | 'null_intent';
    const runOp = async (
      phone: string,
      entryId: string,
      accountKey: string,
      intentKey: IntentKey | null,
      outcome: ExtendedOutcome,
    ) => {
      const opId = crypto.randomUUID();
      const at = nextTime();
      const fence = new Date(at.getTime() + 60_000);
      const intent = intentKey === null ? null : INTENTS[intentKey];
      await createPreflightOperation(store, {
        operationId: opId,
        phone,
        accountLockKey: accountKey,
        entrySystemId: entryId,
        accountFenceUntil: fence,
        actor: 'admin',
        jobOrigin: 'manual',
      });
      await beginApplying(store, {
        operationId: opId,
        transferMode: 'full',
        accountFenceUntil: fence,
        preparedAt: at,
        actor: 'admin',
        jobOrigin: 'manual',
        baseMode: 255,
        workingMode: 255,
        nonBinaryIntent: intent,
        stepPlan: [],
        baseFiles,
        workingFiles: baseFiles,
        snapshot: { reason: 'pre_apply', projection: snap },
      });
      await markTransmitPending(store, opId, { accountFenceUntil: fence });

      if (outcome === 'stopped_before_click') {
        return settleFromEvidence(store, {
          operationId: opId,
          expectedStatus: 'transmit_pending',
          evidence: {
            kind: 'authoritative',
            phase: 'failed',
            appliedSteps: [],
            sendTriggered: false,
            errorCode: 'PRE_CLICK_FAIL',
          },
        });
      }
      if (outcome === 'abandoned') {
        await markTransmitUnknown(store, opId, 'transmit_pending');
        return abandonOperation(store, opId, { now: new Date(fence.getTime() + 1_000) });
      }
      if (outcome === 'completed' || outcome === 'null_intent') {
        await settleFromEvidence(store, {
          operationId: opId,
          expectedStatus: 'transmit_pending',
          evidence: {
            kind: 'authoritative',
            phase: 'transmit_complete',
            appliedSteps: [],
            sendTriggered: true,
          },
        });
        return settleVerified(store, {
          operationId: opId,
          phone,
          expectedStatus: 'verifying',
        });
      }
      if (outcome === 'completed_mismatch') {
        await settleFromEvidence(store, {
          operationId: opId,
          expectedStatus: 'transmit_pending',
          evidence: {
            kind: 'authoritative',
            phase: 'transmit_complete',
            appliedSteps: [],
            sendTriggered: true,
          },
        });
        return settleVerifyMismatch(store, {
          operationId: opId,
          phone,
          expectedStatus: 'verifying',
          errorCode: 'CLOUD_PARTIAL_APPLY',
        });
      }
      if (outcome === 'completed_abandoned') {
        await settleFromEvidence(store, {
          operationId: opId,
          expectedStatus: 'transmit_pending',
          evidence: {
            kind: 'authoritative',
            phase: 'transmit_complete',
            appliedSteps: [],
            sendTriggered: true,
          },
        });
        await markTransmitUnknown(store, opId, 'verifying', 'CLOUD_TRANSMIT_UNKNOWN');
        return abandonOperation(store, opId, { now: new Date(fence.getTime() + 1_000) });
      }
      if (outcome === 'uncertain') {
        await settleFromEvidence(store, {
          operationId: opId,
          expectedStatus: 'transmit_pending',
          evidence: {
            kind: 'authoritative',
            phase: 'failed',
            appliedSteps: [],
            sendTriggered: true,
            errorCode: 'TRANSMIT_FAILED',
          },
        });
        return settleVerified(store, {
          operationId: opId,
          phone,
          expectedStatus: 'verifying',
        });
      }
      // pull_fail_then_match: transmit completed, check-pull failed -> transmit_unknown, then later pull matched.
      await settleFromEvidence(store, {
        operationId: opId,
        expectedStatus: 'transmit_pending',
        evidence: {
          kind: 'authoritative',
          phase: 'transmit_complete',
          appliedSteps: [],
          sendTriggered: true,
        },
      });
      await markTransmitUnknown(store, opId, 'verifying', 'CLOUD_TRANSMIT_UNKNOWN', {
        recovery: 'check_pull',
      });
      return settleVerified(store, {
        operationId: opId,
        phone,
        expectedStatus: 'transmit_unknown',
      });
    };

    const readRows = (phone: string) =>
      all<Record<string, unknown>>(
        store,
        `SELECT operation_id, status, transmit_completed, non_binary_intent, error_code,
                error_detail, step_plan, applied_steps, transfer_mode, account_fence_until,
                prepared_at
         FROM gate_cloud_operations
         WHERE phone = $1
         ORDER BY created_at ASC, prepared_at ASC, operation_id ASC`,
        [phone],
      );

    // Walk all 1,110 sequences as a tree (1,120 ops total), running the 10 top-level branches
    // in parallel on isolated synthetic gates within the test pool's connection limit.
    const failures: string[] = [];
    let sequenceCount = 0;

    const runBranch = async (branchIdx: number) => {
      const phone = `55510${String(branchIdx).padStart(2, '0')}`;
      const entryId = `101${String(branchIdx).padStart(2, '0')}`;
      const accountKey = `dks:m1-${branchIdx}`;
      const firstStep = must(steps[branchIdx]);
      await seedCloudGate(store, phone, entryId);
      await runOp(phone, entryId, accountKey, 'A', 'completed');
      const baselineRows = await readRows(phone);

      const walk = async (
        depth: number,
        prefixLabel: string,
        possible: ReadonlySet<string>,
        priorRows: ReadonlyArray<Record<string, unknown>>,
        step: readonly [IntentKey, Outcome],
      ) => {
        const [ik, oc] = step;
        const label = `${prefixLabel} -> ${ik}:${oc}`;
        const opRes = await runOp(phone, entryId, accountKey, ik, oc);
        try {
          const currentRows = await readRows(phone);
          // Tree-walk soundness: verify the new operation never altered any older operation's row.
          const olderAfter = currentRows.filter((r) => r.operation_id !== opRes.operationId);
          assert.deepEqual(olderAfter, priorRows, `${label}: mutated an older operation row`);

          const nextPossible = new Set(possible);
          if (oc === 'completed' || oc === 'pull_fail_then_match') {
            nextPossible.clear();
            nextPossible.add(ik);
          } else if (oc === 'abandoned') {
            // Under X-1, an abandoned operation always leaves Tracker state unproven until a completed transmit.
            nextPossible.add('?');
            nextPossible.add(ik);
          } else if (oc === 'uncertain') {
            nextPossible.add(ik);
          }
          // stopped_before_click leaves nextPossible unchanged.

          sequenceCount += 1;
          const gateCertainlyMatchesLast = nextPossible.size === 1 && nextPossible.has(ik);
          if (oc === 'completed' || oc === 'pull_fail_then_match') {
            if (opRes.status !== 'verified') {
              failures.push(
                `${label}: completed transmit ended ${opRes.status}, expected verified`,
              );
            }
            const pending = await getCloudPendingSendState(store, phone, entryId, {
              overlayEnabled: true,
              supportsTracker: true,
              savedTracker: INTENTS[ik],
            });
            if (pending.nonBinaryPending) {
              failures.push(`${label}: completed transmit left nonBinaryPending=true`);
            }
          } else {
            if (!gateCertainlyMatchesLast && opRes.status === 'verified') {
              failures.push(
                `${label}: uncertain gate [${[...nextPossible].join(',')}] settled verified`,
              );
            }
            for (const checkKey of INTENT_KEYS) {
              const couldDiffer = !(nextPossible.size === 1 && nextPossible.has(checkKey));
              const pending = await getCloudPendingSendState(store, phone, entryId, {
                overlayEnabled: true,
                supportsTracker: true,
                savedTracker: INTENTS[checkKey],
              });
              if (couldDiffer && !pending.nonBinaryPending) {
                failures.push(
                  `${label}: saved=${checkKey} could differ from [${[...nextPossible].join(',')}] but nonBinaryPending=false`,
                );
              }
              if (!couldDiffer && pending.nonBinaryPending) {
                failures.push(
                  `${label}: saved=${checkKey} definitely matches [${[...nextPossible].join(',')}] but nonBinaryPending=true`,
                );
              }
            }
          }

          if (depth < 3) {
            for (const nextStep of steps) {
              await walk(depth + 1, label, nextPossible, currentRows, nextStep);
            }
          }
        } finally {
          await run(store, 'DELETE FROM gate_cloud_operations WHERE operation_id = $1', [
            opRes.operationId,
          ]);
        }
      };

      await walk(1, 'A:completed', new Set(['A']), baselineRows, firstStep);
    };

    const poolMax = Math.max(1, Math.min(steps.length, store.pool.options.max ?? 10));
    let nextIdx = 0;
    const workers = Array.from({ length: poolMax }, async () => {
      while (nextIdx < steps.length) {
        const idx = nextIdx++;
        await runBranch(idx);
      }
    });
    await Promise.all(workers);

    // Y-6 extensions:
    // 1. Completed transmit with failed board check (verify_mismatch) or abandoned check-pull
    //    must NOT prove Tracker for a subsequent uncertain operation.
    const y6Cases: Array<{
      name: string;
      steps: Array<{ entry: string; intent: IntentKey | null; outcome: ExtendedOutcome }>;
      checkEntry: string;
      saved: IntentKey;
      expectPending: boolean;
      expectLastVerified: boolean;
    }> = [
      {
        name: 'completed_mismatch_then_uncertain_same_intent',
        steps: [
          { entry: '20101', intent: 'A', outcome: 'completed' },
          { entry: '20101', intent: 'B', outcome: 'completed_mismatch' },
          { entry: '20101', intent: 'A', outcome: 'uncertain' },
        ],
        checkEntry: '20101',
        saved: 'A',
        expectPending: true,
        expectLastVerified: false,
      },
      {
        name: 'completed_abandoned_then_uncertain_same_intent',
        steps: [
          { entry: '20102', intent: 'A', outcome: 'completed' },
          { entry: '20102', intent: 'B', outcome: 'completed_abandoned' },
          { entry: '20102', intent: 'A', outcome: 'uncertain' },
        ],
        checkEntry: '20102',
        saved: 'A',
        expectPending: true,
        expectLastVerified: false,
      },
      {
        name: 'completed_mismatch_alone_unproven',
        steps: [
          { entry: '20103', intent: 'A', outcome: 'completed' },
          { entry: '20103', intent: 'B', outcome: 'completed_mismatch' },
        ],
        checkEntry: '20103',
        saved: 'B',
        expectPending: true,
        expectLastVerified: false,
      },
      {
        name: 'completed_abandoned_alone_unproven',
        steps: [
          { entry: '20104', intent: 'A', outcome: 'completed' },
          { entry: '20104', intent: 'B', outcome: 'completed_abandoned' },
        ],
        checkEntry: '20104',
        saved: 'B',
        expectPending: true,
        expectLastVerified: false,
      },
      {
        name: 'binding_change_hides_older_verified',
        steps: [
          { entry: '201051', intent: 'A', outcome: 'completed' },
          { entry: '201052', intent: 'B', outcome: 'completed' },
        ],
        checkEntry: '201051',
        saved: 'A',
        expectPending: true,
        expectLastVerified: false,
      },
      {
        name: 'binding_change_uncertain_after_other_binding',
        steps: [
          { entry: '201061', intent: 'A', outcome: 'completed' },
          { entry: '201062', intent: 'B', outcome: 'completed' },
          { entry: '201061', intent: 'A', outcome: 'uncertain' },
        ],
        checkEntry: '201061',
        saved: 'A',
        expectPending: true,
        expectLastVerified: false,
      },
      {
        name: 'null_intent_preserves_prior_verified',
        steps: [
          { entry: '20107', intent: 'A', outcome: 'completed' },
          { entry: '20107', intent: null, outcome: 'null_intent' },
        ],
        checkEntry: '20107',
        saved: 'A',
        expectPending: false,
        expectLastVerified: true,
      },
      {
        name: 'null_intent_does_not_clear_unproven_mismatch',
        steps: [
          { entry: '20108', intent: 'A', outcome: 'completed' },
          { entry: '20108', intent: 'B', outcome: 'completed_mismatch' },
          { entry: '20108', intent: null, outcome: 'null_intent' },
        ],
        checkEntry: '20108',
        saved: 'A',
        expectPending: true,
        expectLastVerified: false,
      },
      {
        name: 'completed_mismatch_same_intent_then_uncertain',
        steps: [
          { entry: '20109', intent: 'B', outcome: 'completed' },
          { entry: '20109', intent: 'A', outcome: 'completed_mismatch' },
          { entry: '20109', intent: 'A', outcome: 'uncertain' },
        ],
        checkEntry: '20109',
        saved: 'A',
        expectPending: true,
        expectLastVerified: false,
      },
      {
        name: 'completed_abandoned_same_intent_then_uncertain',
        steps: [
          { entry: '20110', intent: 'B', outcome: 'completed' },
          { entry: '20110', intent: 'A', outcome: 'completed_abandoned' },
          { entry: '20110', intent: 'A', outcome: 'uncertain' },
        ],
        checkEntry: '20110',
        saved: 'A',
        expectPending: true,
        expectLastVerified: false,
      },
      // Z-8: operations without a Tracker intent on this and another binding, in all orders.
      {
        name: 'null_intent_other_binding_verified_breaks_proof',
        steps: [
          { entry: '30001', intent: 'A', outcome: 'completed' },
          { entry: '30002', intent: null, outcome: 'null_intent' },
        ],
        checkEntry: '30001',
        saved: 'A',
        expectPending: true,
        expectLastVerified: false,
      },
      {
        name: 'null_intent_other_binding_then_same_binding_null_verified_stays_unproven',
        steps: [
          { entry: '30003', intent: 'A', outcome: 'completed' },
          { entry: '30004', intent: null, outcome: 'null_intent' },
          { entry: '30003', intent: null, outcome: 'null_intent' },
        ],
        checkEntry: '30003',
        saved: 'A',
        expectPending: true,
        expectLastVerified: false,
      },
      {
        name: 'null_intent_other_binding_then_uncertain_same_intent_not_verified',
        steps: [
          { entry: '30005', intent: 'A', outcome: 'completed' },
          { entry: '30006', intent: null, outcome: 'null_intent' },
          { entry: '30005', intent: 'A', outcome: 'uncertain' },
        ],
        checkEntry: '30005',
        saved: 'A',
        expectPending: true,
        expectLastVerified: false,
      },
      {
        name: 'null_intent_same_binding_twice_keeps_proof',
        steps: [
          { entry: '30007', intent: 'A', outcome: 'completed' },
          { entry: '30007', intent: null, outcome: 'null_intent' },
          { entry: '30007', intent: null, outcome: 'null_intent' },
        ],
        checkEntry: '30007',
        saved: 'A',
        expectPending: false,
        expectLastVerified: true,
      },
      {
        name: 'other_binding_null_then_this_binding_proven_then_this_binding_null_keeps_proof',
        steps: [
          { entry: '30009', intent: null, outcome: 'null_intent' },
          { entry: '30008', intent: 'A', outcome: 'completed' },
          { entry: '30008', intent: null, outcome: 'null_intent' },
        ],
        checkEntry: '30008',
        saved: 'A',
        expectPending: false,
        expectLastVerified: true,
      },
      {
        // A null-intent binary send whose board pull matched settles verified with zero Tracker
        // steps, so it could not have changed this binding's switches and preserves A's proof (Z-8).
        name: 'null_intent_same_binding_uncertain_matching_board_keeps_proof',
        steps: [
          { entry: '30010', intent: 'A', outcome: 'completed' },
          { entry: '30010', intent: null, outcome: 'uncertain' },
        ],
        checkEntry: '30010',
        saved: 'A',
        expectPending: false,
        expectLastVerified: true,
      },
      {
        name: 'null_intent_same_binding_mismatch_breaks_proof',
        steps: [
          { entry: '30011', intent: 'A', outcome: 'completed' },
          { entry: '30011', intent: null, outcome: 'completed_mismatch' },
        ],
        checkEntry: '30011',
        saved: 'A',
        expectPending: true,
        expectLastVerified: false,
      },
    ];
    for (let i = 0; i < y6Cases.length; i++) {
      const c = must(y6Cases[i]);
      const phone = `55520${String(i).padStart(2, '0')}`;
      const accountKey = `dks:m1-y6-${i}`;
      await seedCloudGate(store, phone, c.checkEntry);
      let lastOp: CloudOperationRecord | undefined;
      for (const s of c.steps) {
        await run(
          store,
          'UPDATE managed_gates SET dk_cloud_entry_system_id = $2 WHERE phone = $1',
          [phone, s.entry],
        );
        lastOp = await runOp(phone, s.entry, accountKey, s.intent, s.outcome);
      }
      const pending = await getCloudPendingSendState(store, phone, c.checkEntry, {
        overlayEnabled: true,
        supportsTracker: true,
        savedTracker: INTENTS[c.saved],
      });
      if (pending.nonBinaryPending !== c.expectPending) {
        failures.push(
          `Y-6 ${c.name}: nonBinaryPending=${String(pending.nonBinaryPending)}, expected ${String(c.expectPending)}`,
        );
      }
      if (c.expectLastVerified && pending.lastVerifiedTracker === null) {
        failures.push(`Y-6 ${c.name}: expected lastVerifiedTracker to stay proven`);
      }
      if (!c.expectLastVerified && pending.lastVerifiedTracker !== null) {
        failures.push(
          `Y-6 ${c.name}: expected lastVerifiedTracker=null, got ${JSON.stringify(pending.lastVerifiedTracker)}`,
        );
      }
      if (
        (c.name === 'completed_mismatch_then_uncertain_same_intent' ||
          c.name === 'completed_abandoned_then_uncertain_same_intent' ||
          c.name === 'completed_mismatch_same_intent_then_uncertain' ||
          c.name === 'completed_abandoned_same_intent_then_uncertain' ||
          c.name === 'null_intent_other_binding_then_uncertain_same_intent_not_verified' ||
          c.name === 'binding_change_uncertain_after_other_binding') &&
        lastOp?.status === 'verified'
      ) {
        failures.push(`Y-6 ${c.name}: uncertain follow-up op settled verified`);
      }
    }

    // 2. Preference change while an operation is in transmit_pending must report unproven/pending.
    {
      const phone = '5552099';
      const entryId = '20199';
      const accountKey = 'dks:m1-y6-pending';
      await seedCloudGate(store, phone, entryId);
      await runOp(phone, entryId, accountKey, 'A', 'completed');
      const opId = crypto.randomUUID();
      const at = nextTime();
      const fence = new Date(at.getTime() + 60_000);
      await createPreflightOperation(store, {
        operationId: opId,
        phone,
        accountLockKey: accountKey,
        entrySystemId: entryId,
        accountFenceUntil: fence,
        actor: 'admin',
        jobOrigin: 'manual',
      });
      await beginApplying(store, {
        operationId: opId,
        transferMode: 'full',
        accountFenceUntil: fence,
        preparedAt: at,
        actor: 'admin',
        jobOrigin: 'manual',
        baseMode: 255,
        workingMode: 255,
        nonBinaryIntent: INTENTS.B,
        stepPlan: [],
        baseFiles,
        workingFiles: baseFiles,
        snapshot: { reason: 'pre_apply', projection: snap },
      });
      await markTransmitPending(store, opId, { accountFenceUntil: fence });
      const pendingA = await getCloudPendingSendState(store, phone, entryId, {
        overlayEnabled: true,
        supportsTracker: true,
        savedTracker: INTENTS.A,
      });
      if (!pendingA.nonBinaryPending) {
        failures.push(
          'Y-6 transmit_pending_pref_change: saved=A during transmit_pending(B) reported nonBinaryPending=false',
        );
      }
      if (pendingA.lastVerifiedTracker !== null) {
        failures.push(
          'Y-6 transmit_pending_pref_change: lastVerifiedTracker must be null while transmit_pending',
        );
      }

      // Z-8: an in-flight transmit_pending binary send with null intent also breaks proof until verified.
      await run(store, 'DELETE FROM gate_cloud_operations WHERE operation_id = $1', [opId]);
      const opNullId = crypto.randomUUID();
      await createPreflightOperation(store, {
        operationId: opNullId,
        phone,
        accountLockKey: accountKey,
        entrySystemId: entryId,
        accountFenceUntil: fence,
        actor: 'admin',
        jobOrigin: 'manual',
      });
      await beginApplying(store, {
        operationId: opNullId,
        transferMode: 'full',
        accountFenceUntil: fence,
        preparedAt: nextTime(),
        actor: 'admin',
        jobOrigin: 'manual',
        baseMode: 255,
        workingMode: 255,
        nonBinaryIntent: null,
        stepPlan: [],
        baseFiles,
        workingFiles: baseFiles,
        snapshot: { reason: 'pre_apply', projection: snap },
      });
      await markTransmitPending(store, opNullId, { accountFenceUntil: fence });
      const pendingNull = await getCloudPendingSendState(store, phone, entryId, {
        overlayEnabled: true,
        supportsTracker: true,
        savedTracker: INTENTS.A,
      });
      if (!pendingNull.nonBinaryPending || pendingNull.lastVerifiedTracker !== null) {
        failures.push(
          'Z-8 transmit_pending_null_intent: must report unproven while in transmit_pending',
        );
      }
    }

    // 3. BB-3: removed saved setting with an uncertain repair carrying stored target must not verify.
    {
      const phone = '5552100';
      const entryId = '20200';
      const accountKey = 'dks:m1-bb3';
      await seedCloudGate(store, phone, entryId);
      await runOp(phone, entryId, accountKey, 'B', 'completed_mismatch');
      const repairOp = await runOp(phone, entryId, accountKey, 'A', 'uncertain');
      if (repairOp.status === 'verified') {
        failures.push('BB-3 uncertain_repair_with_target: must not settle verified');
      }
      const pendingAfter = await getCloudPendingSendState(store, phone, entryId, {
        overlayEnabled: true,
        supportsTracker: true,
        savedTracker: null,
      });
      if (pendingAfter.lastVerifiedTracker !== null) {
        failures.push(
          `BB-3 uncertain_repair_with_target: lastVerifiedTracker must stay null, got ${JSON.stringify(pendingAfter.lastVerifiedTracker)}`,
        );
      }
    }

    // 4. BB-4: unfinished chain longer than snapshot retention must preserve the original before-chain snapshot value.
    {
      const phone = '5552101';
      const entryId = '20201';
      const accountKey = 'dks:m1-bb4';
      await seedCloudGate(store, phone, entryId);
      const snapOff = structuredClone(snap);
      snapOff.systemInfo.trackerEnabled = false;
      snapOff.relaysConfig.tracker1Enabled = false;
      snapOff.relaysConfig.tracker2Enabled = false;
      const snapOn = structuredClone(snap);
      snapOn.systemInfo.trackerEnabled = true;
      snapOn.relaysConfig.tracker1Enabled = true;
      snapOn.relaysConfig.tracker2Enabled = false;

      let carriedBeforeChain: { enabled: boolean; tracker1: boolean; tracker2: boolean } | null =
        null;
      for (let k = 0; k < 12; k++) {
        const opId = crypto.randomUUID();
        const at = nextTime();
        const fence = new Date(at.getTime() + 60_000);
        await createPreflightOperation(store, {
          operationId: opId,
          phone,
          accountLockKey: accountKey,
          entrySystemId: entryId,
          accountFenceUntil: fence,
          actor: 'admin',
          jobOrigin: 'manual',
        });
        const preflightTracker = k === 0 ? INTENTS.A : INTENTS.B;
        const storedBeforeChain = carriedBeforeChain ?? preflightTracker;
        await beginApplying(store, {
          operationId: opId,
          transferMode: 'delta',
          accountFenceUntil: fence,
          preparedAt: at,
          actor: 'admin',
          jobOrigin: 'manual',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: INTENTS.B,
          stepPlan: [SAMPLE_STEP],
          beforeChainTracker: storedBeforeChain,
          baseFiles,
          workingFiles: baseFiles,
          snapshot: { reason: 'pre_apply', projection: k === 0 ? snapOff : snapOn },
        });
        const partial = await markPartialApply(store, opId, { errorCode: 'PARTIAL' });
        carriedBeforeChain = partial.beforeChainTracker;
      }
      const latest = await getCloudPendingSendState(store, phone, entryId, {
        overlayEnabled: true,
        supportsTracker: true,
        savedTracker: null,
      });
      if (latest.latestWriter?.beforeChainTracker?.enabled !== INTENTS.A.enabled) {
        failures.push(
          `BB-4 chain_longer_than_retention: expected stored origin enabled=${String(INTENTS.A.enabled)}, got ${String(latest.latestWriter?.beforeChainTracker?.enabled)}`,
        );
      }
    }

    assert.equal(sequenceCount, 1110, 'expected all 10 + 100 + 1,000 sequences');
    assert.deepEqual(failures, [], `M-1 found ${failures.length} violation(s)`);
  }),
);

test(
  'Y-1: carried_notes is stored on beginApplying and cleared alongside step_plan on verified',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const opId = crypto.randomUUID();
    const carried = {
      owners: { '101': 'Gate dog on site' },
      devices: { '00508': 'Blue fob' },
    };
    await createPreflightOperation(store, {
      operationId: opId,
      phone: GATE_1_PHONE,
      accountLockKey: ACCOUNT_A,
      entrySystemId: ENTRY_1,
      accountFenceUntil: FUTURE_FENCE,
      actor: 'admin',
      jobOrigin: 'manual',
    });
    await beginApplying(store, {
      operationId: opId,
      transferMode: 'delta',
      accountFenceUntil: FUTURE_FENCE,
      preparedAt: T0,
      actor: 'admin',
      jobOrigin: 'manual',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
      stepPlan: [SAMPLE_STEP],
      carriedNotes: carried,
      baseFiles: { 'names.bin': Buffer.from('a') },
      workingFiles: { 'names.bin': Buffer.from('b') },
      snapshot: { reason: 'pre_apply', projection: syntheticContent() },
    });
    const applying = must(await getCloudOperation(store, opId));
    assert.deepEqual(applying.carriedNotes, carried);
    assert.equal(applying.errorDetail, null);

    await markTransmitPending(store, opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, opId);
    await markVerifying(store, opId, { transmitCompleted: true, evidenceComplete: true });
    await settleVerified(store, {
      operationId: opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });
    const verified = must(await getCloudOperation(store, opId));
    assert.deepEqual(verified.stepPlan, []);
    assert.deepEqual(verified.carriedNotes, { owners: {}, devices: {} });
  }),
);

test(
  'BB-11: listCloudSnapshots shows every stored snapshot and settleVerified prunes when a chain closes',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    // Seed a partial_apply writer on binding A so its snapshot is protected from pruning.
    const protectedWriter = await createAndApply(store, {
      phone: GATE_1_PHONE,
      entrySystemId: ENTRY_1,
      accountLockKey: ACCOUNT_A,
    });
    await markPartialApply(store, protectedWriter.opId, { errorCode: 'PARTIAL' });

    // Rebind to binding B and seed 11 verified operations to push binding A's snapshot past retention 10.
    await run(store, 'UPDATE managed_gates SET dk_cloud_entry_system_id = $2 WHERE phone = $1', [
      GATE_1_PHONE,
      ENTRY_2,
    ]);
    for (let i = 0; i < 11; i++) {
      const other = await createAndApply(store, {
        phone: GATE_1_PHONE,
        entrySystemId: ENTRY_2,
        accountLockKey: ACCOUNT_B,
      });
      await markTransmitPending(store, other.opId, { accountFenceUntil: FUTURE_FENCE });
      await markTransmitting(store, other.opId);
      await markVerifying(store, other.opId, { transmitCompleted: true, evidenceComplete: true });
      await settleVerified(store, {
        operationId: other.opId,
        phone: GATE_1_PHONE,
        expectedStatus: 'verifying',
      });
    }

    const pruned = await pruneGateCloudSnapshots(store, GATE_1_PHONE, 10);
    assert.equal(pruned, 0, 'protected snapshot must not be pruned');
    const listed = await listCloudSnapshots(store, GATE_1_PHONE);
    assert.equal(listed.length, 11, 'listCloudSnapshots must return newest 10 plus protected row');
    assert.ok(
      listed.some((s) => s.operationId === protectedWriter.opId),
      'protected unfinished-writer snapshot must be discoverable in listCloudSnapshots',
    );

    // Rebind back to A and verify a closing send; settleVerified must prune P's now-unprotected snapshot immediately.
    await run(store, 'UPDATE managed_gates SET dk_cloud_entry_system_id = $2 WHERE phone = $1', [
      GATE_1_PHONE,
      ENTRY_1,
    ]);
    const closer = await createAndApply(store, {
      phone: GATE_1_PHONE,
      entrySystemId: ENTRY_1,
      accountLockKey: ACCOUNT_A,
    });
    await markTransmitPending(store, closer.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, closer.opId);
    await markVerifying(store, closer.opId, { transmitCompleted: true, evidenceComplete: true });
    await settleVerified(store, {
      operationId: closer.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });
    const afterClose = await listCloudSnapshots(store, GATE_1_PHONE);
    assert.equal(afterClose.length, 10, 'settleVerified must prune once protection ends');
    assert.equal(
      afterClose.some((s) => s.operationId === protectedWriter.opId),
      false,
    );
  }),
);

test(
  'AA-1: beginApplying and markTransmitPending never shorten an existing account_fence_until',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const opId = crypto.randomUUID();
    const longFence = new Date(Date.now() + 600_000);
    const shorterFence = new Date(Date.now() + 60_000);
    await createPreflightOperation(store, {
      operationId: opId,
      phone: GATE_1_PHONE,
      accountLockKey: ACCOUNT_A,
      entrySystemId: ENTRY_1,
      accountFenceUntil: longFence,
      actor: 'admin',
      jobOrigin: 'manual',
    });
    const applying = await beginApplying(store, {
      operationId: opId,
      transferMode: 'delta',
      accountFenceUntil: shorterFence,
      preparedAt: T0,
      actor: 'admin',
      jobOrigin: 'manual',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
      stepPlan: [SAMPLE_STEP],
      baseFiles: { 'names.bin': Buffer.from('a') },
      workingFiles: { 'names.bin': Buffer.from('b') },
      snapshot: { reason: 'pre_apply', projection: syntheticContent() },
    });
    assert.equal(applying.operation.accountFenceUntil.getTime(), longFence.getTime());

    const txPending = await markTransmitPending(store, opId, { accountFenceUntil: shorterFence });
    assert.equal(txPending.accountFenceUntil.getTime(), longFence.getTime());
  }),
);

test(
  'JJ-6: getCloudSnapshot returns null cleanly for max bigint (9223372036854775807), overflow (9223372036854775808), and 0',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    assert.equal(await getCloudSnapshot(store, GATE_1_PHONE, '0'), null);
    assert.equal(await getCloudSnapshot(store, GATE_1_PHONE, '9223372036854775807'), null);
    assert.equal(await getCloudSnapshot(store, GATE_1_PHONE, '9223372036854775808'), null);
  }),
);

test(
  'persisted Tracker intents canonicalize children to false when master enabled is false',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const staleOff = { enabled: false, tracker1: false, tracker2: true };
    const canonicalOff = { enabled: false, tracker1: false, tracker2: false };
    const opId = crypto.randomUUID();
    await createPreflightOperation(store, {
      operationId: opId,
      phone: GATE_1_PHONE,
      accountLockKey: ACCOUNT_A,
      entrySystemId: ENTRY_1,
      accountFenceUntil: FUTURE_FENCE,
      actor: 'admin',
      jobOrigin: 'manual',
      nonBinaryIntent: staleOff,
    });
    const applying = await beginApplying(store, {
      operationId: opId,
      transferMode: 'delta',
      accountFenceUntil: FUTURE_FENCE,
      preparedAt: T0,
      actor: 'admin',
      jobOrigin: 'manual',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: staleOff,
      beforeChainTracker: staleOff,
      stepPlan: [SAMPLE_STEP],
      baseFiles: { 'names.bin': Buffer.from('a') },
      workingFiles: { 'names.bin': Buffer.from('b') },
      snapshot: { reason: 'pre_apply', projection: syntheticContent() },
    });
    assert.deepEqual(applying.operation.nonBinaryIntent, canonicalOff);
    assert.deepEqual(applying.operation.beforeChainTracker, canonicalOff);
    await markTransmitPending(store, opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, opId);
    await markVerifying(store, opId, { transmitCompleted: true, evidenceComplete: true });
    await settleVerified(store, {
      operationId: opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });
    assert.deepEqual(await getProvenTrackerIntent(store, GATE_1_PHONE, ENTRY_1), canonicalOff);
    assert.equal(
      computeNonBinaryPending(staleOff, canonicalOff, {
        overlayEnabled: true,
        supportsTracker: true,
      }),
      false,
    );
    assert.equal(
      computeNonBinaryPending({ enabled: false, tracker1: true, tracker2: false }, staleOff, {
        overlayEnabled: true,
        supportsTracker: true,
      }),
      false,
    );
  }),
);

test(
  'tracker repair pending covers sequences A (verify_mismatch/abandoned + undo), B (partial before Tracker step), C (verified Off + interrupted retry), and D (resident-only partial)',
  withStore(async (store) => {
    const off = { enabled: false, tracker1: false, tracker2: false };
    const on = { enabled: true, tracker1: true, tracker2: false };
    const trackerOffStep = {
      stepId: 's_tracker_off',
      kind: 'update_system_info' as const,
      data: { trackerEnabled: false },
      expectedBefore: syntheticContent().systemInfo,
    };
    const trackerOnStep = {
      stepId: 's_tracker_on',
      kind: 'update_system_info' as const,
      data: { trackerEnabled: true },
      expectedBefore: syntheticContent().systemInfo,
    };
    const residentStep = {
      stepId: 's_res',
      kind: 'add_resident' as const,
      data: { directoryCode: '102', name: 'BOB' },
    };
    const previewOf = (st: CloudPendingSendState, savedTracker: typeof off | null) =>
      appendTrackerPreviewRow([], {
        nonBinaryPending: st.nonBinaryPending,
        lastVerifiedTracker: st.lastVerifiedTracker,
        savedTracker,
        repairTrackerTarget: st.repairTrackerTarget,
        latestWriterStatus: st.latestWriter?.status ?? null,
      });

    // (A1) verify_mismatch after Tracker On applied, then undo -> saved null, row Not checked yet -> Off
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const a1 = await createAndApply(store, {
      phone: GATE_1_PHONE,
      entrySystemId: ENTRY_1,
      tracker: on,
      stepPlan: [trackerOnStep],
    });
    await run(
      store,
      'UPDATE gate_cloud_operations SET before_chain_tracker = $2::jsonb WHERE operation_id = $1',
      [a1.opId, JSON.stringify(off)],
    );
    await markTransmitPending(store, a1.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, a1.opId);
    await markVerifying(store, a1.opId, { transmitCompleted: false, evidenceComplete: true });
    await settleVerified(store, {
      operationId: a1.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });
    const stA1 = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker: null,
    });
    assert.equal(stA1.latestWriter?.status, 'verify_mismatch');
    assert.equal(stA1.nonBinaryPending, true);
    assert.deepEqual(stA1.repairTrackerTarget, off);
    assert.deepEqual(previewOf(stA1, null), [
      {
        key: 'tracker',
        label: 'Tracker expansion switches',
        change: 'changed',
        fields: [{ field: 'Tracker', from: 'Not checked yet', to: 'Off' }],
      },
    ]);

    // (A2) abandoned after Tracker On applied, then undo -> saved null, row Not checked yet -> Off
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_1_PHONE]);
    const a2 = await createAndApply(store, {
      phone: GATE_1_PHONE,
      entrySystemId: ENTRY_1,
      tracker: on,
      stepPlan: [trackerOnStep],
    });
    await run(
      store,
      'UPDATE gate_cloud_operations SET before_chain_tracker = $2::jsonb WHERE operation_id = $1',
      [a2.opId, JSON.stringify(off)],
    );
    await markTransmitPending(store, a2.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitUnknown(store, a2.opId, 'transmit_pending');
    await abandonOperation(store, a2.opId, { now: new Date(FUTURE_FENCE.getTime() + 1_000) });
    const stA2 = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker: null,
    });
    assert.equal(stA2.latestWriter?.status, 'abandoned');
    assert.equal(stA2.nonBinaryPending, true);
    assert.deepEqual(previewOf(stA2, null), [
      {
        key: 'tracker',
        label: 'Tracker expansion switches',
        change: 'changed',
        fields: [{ field: 'Tracker', from: 'Not checked yet', to: 'Off' }],
      },
    ]);

    // (B) untouched Off, portal On, overwrite failed before Tracker-off step -> retry shows row
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_1_PHONE]);
    const b = await createAndApply(store, {
      phone: GATE_1_PHONE,
      entrySystemId: ENTRY_1,
      tracker: off,
      stepPlan: [residentStep, trackerOffStep],
    });
    await markPartialApply(store, b.opId, { errorCode: 'PARTIAL' });
    const stB = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker: off,
    });
    assert.equal(stB.latestWriter?.status, 'partial_apply');
    assert.equal(stB.nonBinaryPending, true);
    assert.deepEqual(previewOf(stB, off), [
      {
        key: 'tracker',
        label: 'Tracker expansion switches',
        change: 'changed',
        fields: [{ field: 'Tracker', from: 'Not checked yet', to: 'Off' }],
      },
    ]);

    // (C) verified Off, On partial, back to Off + resident, retry interrupted after resident -> row stays
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_1_PHONE]);
    const c0 = await createAndApply(store, {
      phone: GATE_1_PHONE,
      entrySystemId: ENTRY_1,
      tracker: off,
      stepPlan: [residentStep],
    });
    await markTransmitPending(store, c0.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, c0.opId);
    await markVerifying(store, c0.opId, { transmitCompleted: true, evidenceComplete: true });
    await settleVerified(store, {
      operationId: c0.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });
    const c1 = await createAndApply(store, {
      phone: GATE_1_PHONE,
      entrySystemId: ENTRY_1,
      tracker: off,
      stepPlan: [residentStep, trackerOffStep],
    });
    await markPartialApply(store, c1.opId, { errorCode: 'PARTIAL' });
    const stC = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker: off,
    });
    assert.equal(stC.nonBinaryPending, true);
    assert.deepEqual(previewOf(stC, off), [
      {
        key: 'tracker',
        label: 'Tracker expansion switches',
        change: 'changed',
        fields: [{ field: 'Tracker', from: 'Not checked yet', to: 'Off' }],
      },
    ]);

    // (D) resident-only partial_apply, saved unset -> NOT pending, NO row
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_1_PHONE]);
    const d = await createAndApply(store, {
      phone: GATE_1_PHONE,
      entrySystemId: ENTRY_1,
      tracker: null,
      stepPlan: [residentStep],
    });
    await run(
      store,
      'UPDATE gate_cloud_operations SET before_chain_tracker = $2::jsonb WHERE operation_id = $1',
      [d.opId, JSON.stringify(off)],
    );
    await markPartialApply(store, d.opId, { errorCode: 'PARTIAL' });
    const stD = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker: null,
    });
    assert.equal(stD.portalReconcilePending, true);
    assert.equal(stD.nonBinaryPending, false);
    assert.deepEqual(previewOf(stD, null), []);
  }),
);

test(
  'transmit proof required only when op or unfinished chain changed Tracker; stored wrong verify_mismatch clears without Tracker row',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const off = { enabled: false, tracker1: false, tracker2: false };
    const on = { enabled: true, tracker1: true, tracker2: false };
    const residentStep = {
      stepId: 's_res',
      kind: 'add_resident' as const,
      data: { directoryCode: '992', name: 'RESIDENT' },
    };
    const trackerOnStep = {
      stepId: 's_tracker_on',
      kind: 'update_system_info' as const,
      data: { trackerEnabled: true },
      expectedBefore: syntheticContent().systemInfo,
    };
    const previewOf = (st: CloudPendingSendState, savedTracker: typeof off | null) =>
      appendTrackerPreviewRow([], {
        nonBinaryPending: st.nonBinaryPending,
        lastVerifiedTracker: st.lastVerifiedTracker,
        savedTracker,
        repairTrackerTarget: st.repairTrackerTarget,
        latestWriterStatus: st.latestWriter?.status ?? null,
      });

    // 1) Real sequence: one add_resident, saved Off, portal Off, no earlier op, transmitCompleted=false.
    // Matching board settles as verified, and clears non_binary_intent so it never serves as false Tracker proof.
    const realOp = await createAndApply(store, {
      phone: GATE_1_PHONE,
      entrySystemId: ENTRY_1,
      tracker: off,
      stepPlan: [residentStep],
    });
    await run(
      store,
      'UPDATE gate_cloud_operations SET before_chain_tracker = $2::jsonb WHERE operation_id = $1',
      [realOp.opId, JSON.stringify(off)],
    );
    await markTransmitPending(store, realOp.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, realOp.opId);
    await markVerifying(store, realOp.opId, { transmitCompleted: false, evidenceComplete: true });
    const realSettled = await settleVerified(store, {
      operationId: realOp.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });
    assert.equal(realSettled.status, 'verified');
    assert.equal(realSettled.nonBinaryIntent, null);
    assert.equal(await getProvenTrackerIntent(store, GATE_1_PHONE, ENTRY_1), null);
    const afterReal = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker: off,
    });
    assert.equal(afterReal.portalReconcilePending, false);
    assert.equal(afterReal.nonBinaryPending, false);
    assert.deepEqual(previewOf(afterReal, off), []);

    // 2) Same sequence WITH a Tracker step stays verify_mismatch (tracker_transmit_unproven).
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_1_PHONE]);
    const trackedOp = await createAndApply(store, {
      phone: GATE_1_PHONE,
      entrySystemId: ENTRY_1,
      tracker: on,
      stepPlan: [residentStep, trackerOnStep],
    });
    await run(
      store,
      'UPDATE gate_cloud_operations SET before_chain_tracker = $2::jsonb WHERE operation_id = $1',
      [trackedOp.opId, JSON.stringify(off)],
    );
    await markTransmitPending(store, trackedOp.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, trackedOp.opId);
    await markVerifying(store, trackedOp.opId, {
      transmitCompleted: false,
      evidenceComplete: true,
    });
    const trackedSettled = await settleVerified(store, {
      operationId: trackedOp.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });
    assert.equal(trackedSettled.status, 'verify_mismatch');
    assert.equal(trackedSettled.errorDetail?.reason, 'tracker_transmit_unproven');

    // 3) Follow-up resident-only op in the same unfinished chain still requires transmit proof.
    const followOp = await createAndApply(store, {
      phone: GATE_1_PHONE,
      entrySystemId: ENTRY_1,
      tracker: off,
      stepPlan: [residentStep],
    });
    await run(
      store,
      'UPDATE gate_cloud_operations SET before_chain_tracker = $2::jsonb WHERE operation_id = $1',
      [followOp.opId, JSON.stringify(off)],
    );
    await markTransmitPending(store, followOp.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, followOp.opId);
    await markVerifying(store, followOp.opId, { transmitCompleted: false, evidenceComplete: true });
    const followSettled = await settleVerified(store, {
      operationId: followOp.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });
    assert.equal(followSettled.status, 'verify_mismatch');
    assert.equal(followSettled.errorDetail?.reason, 'tracker_transmit_unproven');

    // 4) Stored wrong verify_mismatch (no Tracker step in it or its chain):
    // next preview shows no Tracker row, and next matching send verifies and cleans the gate.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_1_PHONE]);
    const wrongOp = await createAndApply(store, {
      phone: GATE_1_PHONE,
      entrySystemId: ENTRY_1,
      tracker: off,
      stepPlan: [residentStep],
    });
    await run(
      store,
      `UPDATE gate_cloud_operations
       SET status = 'verify_mismatch',
           before_chain_tracker = $2::jsonb,
           error_code = 'CLOUD_PARTIAL_APPLY',
           error_detail = '{"recovery":"check_pull","reason":"state_mismatch"}'::jsonb
       WHERE operation_id = $1`,
      [wrongOp.opId, JSON.stringify(off)],
    );
    const pendingWrong = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker: off,
    });
    assert.equal(pendingWrong.portalReconcilePending, true);
    assert.equal(pendingWrong.nonBinaryPending, false);
    assert.deepEqual(previewOf(pendingWrong, off), []);

    const retryOp = await createAndApply(store, {
      phone: GATE_1_PHONE,
      entrySystemId: ENTRY_1,
      tracker: off,
      stepPlan: [residentStep],
    });
    await run(
      store,
      'UPDATE gate_cloud_operations SET before_chain_tracker = $2::jsonb WHERE operation_id = $1',
      [retryOp.opId, JSON.stringify(off)],
    );
    await markTransmitPending(store, retryOp.opId, { accountFenceUntil: FUTURE_FENCE });
    await markTransmitting(store, retryOp.opId);
    await markVerifying(store, retryOp.opId, { transmitCompleted: false, evidenceComplete: true });
    const retrySettled = await settleVerified(store, {
      operationId: retryOp.opId,
      phone: GATE_1_PHONE,
      expectedStatus: 'verifying',
    });
    assert.equal(retrySettled.status, 'verified');
    const cleanAfter = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker: off,
    });
    assert.equal(cleanAfter.portalReconcilePending, false);
    assert.equal(cleanAfter.nonBinaryPending, false);
    assert.deepEqual(previewOf(cleanAfter, off), []);
  }),
);

test(
  'no Tracker preview row for verify_mismatch + transmit_unknown/verifying/transmitting chain without Tracker steps',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const off = { enabled: false, tracker1: false, tracker2: false };
    const savedWithStaleChild = trackerIntentFromPrefs({
      tracker: {
        enabled: false,
        tracker1: false,
        tracker2: true,
      },
    });
    const addResidentStep: CloudStep = {
      stepId: 'step-add-1',
      kind: 'add_resident',
      data: { name: 'TEST RES', directoryCode: '992', phone: '555-0100' },
    };
    const deleteResidentStep: CloudStep = {
      stepId: 'step-del-1',
      kind: 'delete_resident',
      directoryCode: '992',
    };
    const previewOf = (st: CloudPendingSendState, savedTracker: typeof off | null) =>
      appendTrackerPreviewRow([], {
        nonBinaryPending: st.nonBinaryPending,
        lastVerifiedTracker: st.lastVerifiedTracker,
        savedTracker,
        repairTrackerTarget: st.repairTrackerTarget,
        latestWriterStatus: st.latestWriter?.status ?? null,
      });

    const seedOp = async (
      step: CloudStep,
      beforeChain: typeof off | null,
      targetStatus: 'verify_mismatch' | 'transmit_unknown' | 'verifying' | 'transmitting',
    ) => {
      const created = await createAndApply(store, {
        phone: GATE_1_PHONE,
        entrySystemId: ENTRY_1,
        tracker: off,
        stepPlan: [step],
      });
      await run(
        store,
        'UPDATE gate_cloud_operations SET before_chain_tracker = $2::jsonb WHERE operation_id = $1',
        [created.opId, JSON.stringify(beforeChain ?? {})],
      );
      await markTransmitPending(store, created.opId, { accountFenceUntil: FUTURE_FENCE });
      if (targetStatus === 'transmitting') {
        await markTransmitting(store, created.opId);
        return created.opId;
      }
      await markTransmitting(store, created.opId);
      if (targetStatus === 'verifying') {
        await markVerifying(store, created.opId, {
          transmitCompleted: false,
          evidenceComplete: true,
        });
        return created.opId;
      }
      if (targetStatus === 'transmit_unknown') {
        await markTransmitUnknown(store, created.opId, 'transmitting');
        return created.opId;
      }
      await markVerifying(store, created.opId, {
        transmitCompleted: false,
        evidenceComplete: true,
      });
      await run(
        store,
        `UPDATE gate_cloud_operations
         SET status = 'verify_mismatch',
             error_code = 'CLOUD_PARTIAL_APPLY',
             error_detail = '{"recovery":"check_pull","reason":"state_mismatch"}'::jsonb
         WHERE operation_id = $1`,
        [created.opId],
      );
      return created.opId;
    };

    // Exact two-op history: verify_mismatch (add_resident) followed by transmit_unknown (delete_resident).
    await seedOp(addResidentStep, off, 'verify_mismatch');
    await seedOp(deleteResidentStep, off, 'transmit_unknown');
    const pendingUnknown = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker: savedWithStaleChild,
    });
    assert.equal(pendingUnknown.nonBinaryPending, false);
    assert.deepEqual(previewOf(pendingUnknown, savedWithStaleChild), []);

    // Same rule holds for in-flight verifying and transmitting ops without Tracker steps.
    for (const status of ['verifying', 'transmitting'] as const) {
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_1_PHONE]);
      await seedOp(deleteResidentStep, off, status);
      const pendingInFlight = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
        overlayEnabled: true,
        supportsTracker: true,
        savedTracker: savedWithStaleChild,
      });
      assert.equal(
        pendingInFlight.nonBinaryPending,
        false,
        `expected no Tracker row for ${status}`,
      );
      assert.deepEqual(previewOf(pendingInFlight, savedWithStaleChild), []);
    }

    // Missing before_chain_tracker on the chain still fails closed.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_1_PHONE]);
    await seedOp(addResidentStep, null, 'verify_mismatch');
    await seedOp(deleteResidentStep, off, 'transmit_unknown');
    const pendingMissingOrigin = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker: savedWithStaleChild,
    });
    assert.equal(pendingMissingOrigin.nonBinaryPending, true);
  }),
);

test(
  'master-only Tracker step counts as Tracker-changing in getCloudPendingSendState',
  withStore(async (store) => {
    await seedCloudGate(store, GATE_1_PHONE, ENTRY_1);
    const off = { enabled: false, tracker1: false, tracker2: false };
    const masterOnlyStep: CloudStep = {
      stepId: 'sys_tracker_1',
      kind: 'update_system_info',
      data: { trackerEnabled: true },
      expectedBefore: syntheticContent().systemInfo,
    };
    // Same stopped apply and same saved Tracker choice: only the step decides the result.
    for (const [step, expected] of [
      [SAMPLE_STEP, false],
      [masterOnlyStep, true],
    ] as const) {
      const created = await createAndApply(store, {
        phone: GATE_1_PHONE,
        entrySystemId: ENTRY_1,
        tracker: off,
        stepPlan: [step],
      });
      await markPartialApply(store, created.opId, { errorCode: 'PARTIAL' });
      const pending = await getCloudPendingSendState(store, GATE_1_PHONE, ENTRY_1, {
        overlayEnabled: true,
        supportsTracker: true,
        savedTracker: off,
      });
      assert.equal(pending.nonBinaryPending, expected, step.kind);
    }
  }),
);
