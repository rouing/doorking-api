/**
 * @module src/cloud-operations
 *
 * Durable PostgreSQL store for staged DK Cloud overlay operations (`gate_cloud_operations`),
 * encrypted board file snapshots (`gate_cloud_operation_files` via `encryptBytes`/`decryptBytes`),
 * and admin-only portal snapshots (`gate_cloud_snapshots`, retention `N=10` per gate).
 *
 * Every state transition enforces its exact §2.5.2 source status in both the TypeScript API
 * and a conditional `WHERE operation_id = $1 AND status = $expected` SQL update.
 */

import { addEvent } from './audit.ts';
import { computeToggledTrackerRanges } from './cloud-codec.ts';
import { canonicalTrackerIntent, sameTrackerIntent, type TrackerIntent } from './cloud-state.ts';
import type {
  AppliedStepRecord,
  CarriedNotes,
  CloudStep,
  DaysOfWeek,
  OperationPhase,
  PortalContent,
  SystemMessageConfig,
} from './cloud-wire.ts';
import {
  all,
  decryptBytes,
  encryptBytes,
  one,
  phoneDigits,
  run,
  transaction,
  type Store,
} from './db.ts';
import { httpError } from './errors.ts';
import type { AreaCodeMode, BoardFiles } from './types.ts';

/** All durable statuses permitted by `gate_cloud_operations_status_check`. */
export type CloudOperationStatus =
  | 'preflight'
  | 'applying'
  | 'transmit_pending'
  | 'transmitting'
  | 'verifying'
  | 'transmit_unknown'
  | 'partial_apply'
  | 'verify_mismatch'
  | 'verified'
  | 'conflict'
  | 'failed'
  | 'cancelled'
  | 'abandoned';

/** In-flight statuses that hold the sidecar operation and require active recovery. */
export const ACTIVE_CLOUD_OPERATION_STATUSES = [
  'preflight',
  'applying',
  'transmit_pending',
  'transmitting',
  'verifying',
] as const;

/** Statuses that block sends, Web Serial Send, and binding edits on a gate. */
export const SEND_BLOCKING_CLOUD_OPERATION_STATUSES = [
  ...ACTIVE_CLOUD_OPERATION_STATUSES,
  'transmit_unknown',
] as const;

/** Default number of portal snapshots retained per gate. */
export const DEFAULT_SNAPSHOT_RETENTION = 10;

/** Operation file roles stored encrypted in `gate_cloud_operation_files`. */
export type CloudOperationFileRole = 'base' | 'working' | 'pulled';

/** Snapshot reasons persisted in `gate_cloud_snapshots`. */
export type CloudSnapshotReason = 'pre_apply' | 'pre_overwrite';

/** Hydrated durable operation record. */
export interface CloudOperationRecord {
  operationId: string;
  phone: string;
  accountLockKey: string;
  entrySystemId: string;
  status: CloudOperationStatus;
  transferMode: 'delta' | 'full' | null;
  forceOverwrite: boolean;
  accountFenceUntil: Date;
  preparedAt: Date;
  actor: string;
  jobOrigin: string;
  baseMode: AreaCodeMode | null;
  workingMode: AreaCodeMode | null;
  nonBinaryIntent: TrackerIntent | null;
  maskedRelays: (1 | 2)[];
  stepPlan: CloudStep[];
  appliedSteps: AppliedStepRecord[];
  /** Admin-only portal owner and card notes retained across unfinished operations; cleared with `step_plan` on `verified`. */
  carriedNotes: CarriedNotes;
  /** Tracker state before the current unfinished writer chain began; cleared on `verified`. */
  beforeChainTracker: TrackerIntent | null;
  /** True once authoritative sidecar or board-pull evidence was stored for this operation. */
  evidenceComplete: boolean;
  /** True once the sidecar authoritatively finished apply (never cleared by later loss of contact). */
  applyCompleted: boolean;
  /** True once the sidecar authoritatively confirmed `transmit_complete`. Set once and never cleared. */
  transmitCompleted: boolean;
  dataCommSessionId: string | null;
  errorCode: string | null;
  errorDetail: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Snapshot metadata returned by list queries (omits full projection JSONB). */
export interface CloudSnapshotSummary {
  id: string;
  phone: string;
  operationId: string;
  entrySystemId: string;
  reason: CloudSnapshotReason;
  createdAt: Date;
}

/** Full admin-only portal snapshot including its allowlisted content projection. */
export interface CloudSnapshotRecord extends CloudSnapshotSummary {
  projection: PortalContent;
}

/** Evidence gathered from the sidecar (authoritative) or lost/expired state (incomplete). */
export type CloudEvidence =
  | {
      kind: 'authoritative';
      /** Phase reported by the sidecar (`GET /operations/:id` or `/cancel`). */
      phase: OperationPhase;
      appliedSteps: AppliedStepRecord[];
      /** Whether `#btnOK` was clicked/dispatched on the portal. */
      sendTriggered?: boolean;
      /** Authoritative sidecar `applyCompleted` flag. */
      applyCompleted?: boolean;
      dataCommSessionId?: string | null;
      errorCode?: string | null;
      errorDetail?: Record<string, unknown> | null;
    }
  | {
      kind: 'lost';
      reason: 'sidecar_lost' | 'sidecar_unreachable' | 'fence_expired';
      appliedSteps?: AppliedStepRecord[];
      dataCommSessionId?: string | null;
      transmitCompleted?: boolean;
      evidenceComplete?: boolean;
      errorCode?: string | null;
      errorDetail?: Record<string, unknown> | null;
    };

/** Input for {@link settleFromEvidence}. */
export interface SettleFromEvidenceInput {
  operationId: string;
  /** Expected durable status for conditional transition. */
  expectedStatus: 'preflight' | 'applying' | 'transmit_pending' | 'transmitting';
  evidence: CloudEvidence;
  /** Account fence deadline for `transmit_pending` / `transmitting` when advancing out of `applying`. */
  transmitFenceUntil?: Date;
  /** Marks `apply_completed = true` monotonically when authoritative apply completion was observed. */
  applyCompleted?: boolean;
  /** Invoked inside the `settleZeroWrite` transaction only when the zero-write transition succeeds. */
  retireTrackerZeroSent?: (tx: Store, attemptId: string) => Promise<void>;
}

/** Input for {@link endOperationForBindingChange}. */
export interface BindingChangeInput {
  phone: string;
  /** True when the login change alters the gate's DK Cloud binding. */
  bindingChanged: boolean;
  /** True when this login change turns DK Cloud off. */
  disablingOverlay: boolean;
  /** Actor written to History when abandoning an expired `transmit_unknown` operation. */
  actor?: string;
  /** Clock override for deterministic tests. */
  now?: Date;
  /** When true, checks and throws without mutating the database. */
  readOnly?: boolean;
}

/** Outcome of {@link endOperationForBindingChange}. */
export interface BindingChangeResult {
  abandonedOperationId: string | null;
  expiredActiveOperationId: string | null;
  expiredActiveStatus: CloudOperationStatus | null;
}

/** Pending send state derived from the latest writer and last verified Tracker intent. */
export interface CloudPendingSendState {
  latestWriter: CloudOperationRecord | null;
  portalReconcilePending: boolean;
  lastVerifiedTracker: TrackerIntent | null;
  nonBinaryPending: boolean;
  pendingRepairOperationId: string | null;
  repairTrackerTarget: TrackerIntent | null;
}

/** Thrown when a conditional status transition does not match the row's current status/guard. */
export class CloudOperationStateError extends Error {
  readonly operationId: string;
  readonly expectedStatuses: readonly CloudOperationStatus[];
  readonly actualStatus: CloudOperationStatus | null;

  constructor(
    operationId: string,
    expectedStatuses: readonly CloudOperationStatus[],
    actualStatus: CloudOperationStatus | null,
    detail?: string,
  ) {
    const suffix = detail ? ` (${detail})` : '';
    super(
      `Illegal cloud operation transition for ${operationId}: expected [${expectedStatuses.join(', ')}], got ${actualStatus ?? 'missing'}${suffix}.`,
    );
    this.name = new.target.name;
    this.operationId = operationId;
    this.expectedStatuses = expectedStatuses;
    this.actualStatus = actualStatus;
  }
}

/** Thrown when creating a `preflight` operation violates an active account/gate fence or PK. */
export class CloudOperationConflictError extends Error {
  readonly scope: 'account' | 'gate' | 'operation_id';

  constructor(scope: 'account' | 'gate' | 'operation_id', message: string) {
    super(message);
    this.name = new.target.name;
    this.scope = scope;
  }
}

interface OperationRow {
  operation_id: string;
  phone: string;
  account_lock_key: string;
  entry_system_id: string;
  status: CloudOperationStatus;
  transfer_mode: 'delta' | 'full' | null;
  force_overwrite: boolean;
  account_fence_until: Date | string;
  prepared_at: Date | string;
  actor: string;
  job_origin: string;
  base_mode: number | null;
  working_mode: number | null;
  non_binary_intent: unknown;
  step_plan: unknown;
  applied_steps: unknown;
  carried_notes: unknown;
  before_chain_tracker: unknown;
  evidence_complete: boolean;
  apply_completed: boolean;
  transmit_completed: boolean;
  data_comm_session_id: string | null;
  error_code: string | null;
  error_detail: Record<string, unknown> | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface SnapshotSummaryRow {
  id: string;
  phone: string;
  operation_id: string;
  entry_system_id: string;
  reason: CloudSnapshotReason;
  created_at: Date | string;
}

interface SnapshotFullRow extends SnapshotSummaryRow {
  projection: PortalContent;
}

const OPERATION_COLUMNS = `operation_id, phone, account_lock_key, entry_system_id, status,
  transfer_mode, force_overwrite, account_fence_until, prepared_at, actor, job_origin,
  base_mode, working_mode, non_binary_intent, step_plan, applied_steps, carried_notes,
  before_chain_tracker, evidence_complete, apply_completed, transmit_completed,
  data_comm_session_id, error_code, error_detail, created_at, updated_at`;

const SNAPSHOT_SUMMARY_COLUMNS =
  'id::text, phone, operation_id, entry_system_id, reason, created_at';

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function parseTrackerIntent(raw: unknown): TrackerIntent | null {
  if (raw === null || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.enabled === 'boolean' &&
    typeof obj.tracker1 === 'boolean' &&
    typeof obj.tracker2 === 'boolean'
  ) {
    return canonicalTrackerIntent({
      enabled: obj.enabled,
      tracker1: obj.tracker1,
      tracker2: obj.tracker2,
    });
  }
  return null;
}

function parseMaskedRelays(raw: unknown): (1 | 2)[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const relays = (raw as Record<string, unknown>).maskedRelays;
  if (!Array.isArray(relays)) return [];
  return relays.filter((r): r is 1 | 2 => r === 1 || r === 2);
}

function serializeTrackerIntent(intent: TrackerIntent | null | undefined): Record<string, boolean> {
  if (!intent) return {};
  return { ...canonicalTrackerIntent(intent) };
}

function parseStringRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

function parseCarriedNotes(raw: unknown): CarriedNotes {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { owners: {}, devices: {} };
  }
  const obj = raw as Record<string, unknown>;
  return {
    owners: parseStringRecord(obj.owners),
    devices: parseStringRecord(obj.devices),
  };
}

function mapOperationRow(row: OperationRow): CloudOperationRecord {
  return {
    operationId: row.operation_id,
    phone: row.phone,
    accountLockKey: row.account_lock_key,
    entrySystemId: row.entry_system_id,
    status: row.status,
    transferMode: row.transfer_mode,
    forceOverwrite: row.force_overwrite,
    accountFenceUntil: toDate(row.account_fence_until),
    preparedAt: toDate(row.prepared_at),
    actor: row.actor,
    jobOrigin: row.job_origin,
    baseMode: row.base_mode === 10 || row.base_mode === 255 ? row.base_mode : null,
    workingMode: row.working_mode === 10 || row.working_mode === 255 ? row.working_mode : null,
    nonBinaryIntent: parseTrackerIntent(row.non_binary_intent),
    maskedRelays: parseMaskedRelays(row.non_binary_intent),
    stepPlan: Array.isArray(row.step_plan) ? (row.step_plan as CloudStep[]) : [],
    appliedSteps: Array.isArray(row.applied_steps)
      ? (row.applied_steps as AppliedStepRecord[])
      : [],
    carriedNotes: parseCarriedNotes(row.carried_notes),
    beforeChainTracker: parseTrackerIntent(row.before_chain_tracker),
    evidenceComplete: row.evidence_complete === true,
    applyCompleted: row.apply_completed === true,
    transmitCompleted: row.transmit_completed === true,
    dataCommSessionId: row.data_comm_session_id,
    errorCode: row.error_code,
    errorDetail: row.error_detail,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function mapSnapshotSummary(row: SnapshotSummaryRow): CloudSnapshotSummary {
  return {
    id: row.id,
    phone: row.phone,
    operationId: row.operation_id,
    entrySystemId: row.entry_system_id,
    reason: row.reason,
    createdAt: toDate(row.created_at),
  };
}

function mapSnapshotFull(row: SnapshotFullRow): CloudSnapshotRecord {
  return {
    ...mapSnapshotSummary(row),
    projection: row.projection,
  };
}

function pickDays(days: DaysOfWeek): DaysOfWeek {
  return {
    sun: days.sun,
    mon: days.mon,
    tue: days.tue,
    wed: days.wed,
    thu: days.thu,
    fri: days.fri,
    sat: days.sat,
  };
}

function pickBoolByIndex(record: Record<number, boolean>): Record<number, boolean> {
  const out: Record<number, boolean> = {};
  for (const [key, value] of Object.entries(record)) {
    if (/^\d+$/.test(key)) out[Number(key)] = value;
  }
  return out;
}

function pickSystemMessage(msg: SystemMessageConfig): SystemMessageConfig {
  return {
    mode: msg.mode,
    singleLineMessage: msg.singleLineMessage,
    singleLineInstructions: msg.singleLineInstructions,
    eightLineMessages: [
      msg.eightLineMessages[0],
      msg.eightLineMessages[1],
      msg.eightLineMessages[2],
      msg.eightLineMessages[3],
    ],
    eightLineInstructions: [
      msg.eightLineInstructions[0],
      msg.eightLineInstructions[1],
      msg.eightLineInstructions[2],
      msg.eightLineInstructions[3],
    ],
  };
}

/**
 * Explicit allowlist projecting a portal reading into storable {@link PortalContent}.
 * Called only by {@link beginApplying} so neither master codes nor sibling systems can enter snapshots.
 */
export function toPortalSnapshot(projection: PortalContent): PortalContent {
  const securityLevels: PortalContent['securityLevels'] = {};
  for (const [key, sec] of Object.entries(projection.securityLevels)) {
    const floors: PortalContent['securityLevels'][string]['floors'] = {};
    for (const [floorKey, floor] of Object.entries(sec.floors)) {
      if (/^\d+$/.test(floorKey)) {
        floors[Number(floorKey)] = { label: floor.label, enabled: floor.enabled };
      }
    }
    securityLevels[key] = {
      level: sec.level,
      timeZone: sec.timeZone,
      ...(sec.timeZoneLabel !== undefined ? { timeZoneLabel: sec.timeZoneLabel } : {}),
      ...(sec.isHolidayMode !== undefined ? { isHolidayMode: sec.isHolidayMode } : {}),
      description: sec.description,
      beginTime: sec.beginTime,
      endTime: sec.endTime,
      days: pickDays(sec.days),
      relays: pickBoolByIndex(sec.relays),
      floors,
    };
  }

  const matrix: PortalContent['relayElevator']['matrix'] = {};
  for (const [relayKey, row] of Object.entries(projection.relayElevator.matrix)) {
    if (/^\d+$/.test(relayKey)) {
      matrix[Number(relayKey)] = pickBoolByIndex(row);
    }
  }

  return {
    residents: projection.residents.map((r) => ({
      id: r.id,
      name: r.name,
      hide: r.hide,
      areaCode: r.areaCode,
      phone: r.phone,
      directoryCode: r.directoryCode,
      entryCode: r.entryCode,
      securityLevel: r.securityLevel,
      deviceType: r.deviceType,
      device: r.device,
      multiDevice: r.multiDevice,
      floor: r.floor,
      elevatorRefno: String(r.elevatorRefno),
      notes: r.notes,
      extraDevices: r.extraDevices,
      cards: r.cards.map((c) => ({ device: c.device, notes: c.notes })),
    })),
    vendors: projection.vendors.map((v) => ({
      id: v.id,
      name: v.name,
      directoryCode: v.directoryCode,
      entryCode: v.entryCode,
      securityLevel: v.securityLevel,
      deviceType: v.deviceType,
      device: v.device,
      multiDevice: v.multiDevice,
      floor: v.floor,
      elevatorRefno: String(v.elevatorRefno),
      notes: v.notes,
      extraDevices: v.extraDevices,
      cards: v.cards.map((c) => ({ device: c.device, notes: c.notes })),
    })),
    residentSettings: {
      residentHeader: projection.residentSettings.residentHeader,
      vendorHeader: projection.residentSettings.vendorHeader,
    },
    systemInfo: {
      memory: projection.systemInfo.memory,
      talkTime: projection.systemInfo.talkTime,
      digitsInDirCode: projection.systemInfo.digitsInDirCode,
      antiPassBackEnabled: projection.systemInfo.antiPassBackEnabled,
      serviceType: projection.systemInfo.serviceType,
      modelNumber: projection.systemInfo.modelNumber,
      areaCodes: projection.systemInfo.areaCodes,
      areaCodesOptions: [...projection.systemInfo.areaCodesOptions],
      dialFirst: projection.systemInfo.dialFirst,
      relays: projection.systemInfo.relays.map((r) => ({
        relayIndex: r.relayIndex,
        momentary: r.momentary,
        hold: r.hold,
        release: r.release,
        hold1Hr: r.hold1Hr,
        postal: r.postal,
        rotary: r.rotary,
        entryCodeFrom: r.entryCodeFrom,
        entryCodeTo: r.entryCodeTo,
      })),
      transactionsEnabled: projection.systemInfo.transactionsEnabled,
      interfaceWith: projection.systemInfo.interfaceWith,
      trackerEnabled: projection.systemInfo.trackerEnabled,
      multipleSystems: projection.systemInfo.multipleSystems,
      baudRate: projection.systemInfo.baudRate,
      timeZone: projection.systemInfo.timeZone,
    },
    holdOpen: projection.holdOpen.map((slot) => ({
      slot: slot.slot,
      beginTime: slot.beginTime,
      endTime: slot.endTime,
      days: pickDays(slot.days),
      relays: pickBoolByIndex(slot.relays),
    })),
    securityLevels,
    antiPassBack: {
      mode: projection.antiPassBack.mode,
      modeOptions: [...projection.antiPassBack.modeOptions],
      recordFacilityCounterEvery: projection.antiPassBack.recordFacilityCounterEvery,
      recordFacilityCounterEveryOptions: [
        ...projection.antiPassBack.recordFacilityCounterEveryOptions,
      ],
      relaysIn: pickBoolByIndex(projection.antiPassBack.relaysIn),
      relaysOut: pickBoolByIndex(projection.antiPassBack.relaysOut),
      resyncAllDevices: projection.antiPassBack.resyncAllDevices,
      enableResyncList: projection.antiPassBack.enableResyncList,
      resyncList: [
        projection.antiPassBack.resyncList[0],
        projection.antiPassBack.resyncList[1],
        projection.antiPassBack.resyncList[2],
        projection.antiPassBack.resyncList[3],
        projection.antiPassBack.resyncList[4],
      ],
      resetFacilityCounter: projection.antiPassBack.resetFacilityCounter,
      facilityCounter: projection.antiPassBack.facilityCounter,
      enableScheduledResyncAll: projection.antiPassBack.enableScheduledResyncAll,
      scheduledResyncDays: pickDays(projection.antiPassBack.scheduledResyncDays),
      scheduledResyncTime: projection.antiPassBack.scheduledResyncTime,
    },
    relaysConfig: {
      relays: projection.relaysConfig.relays.map((r) => ({
        index: r.index,
        header: r.header,
        holdOpen: r.holdOpen,
        description: r.description,
        time: r.time,
      })),
      tracker1Available: projection.relaysConfig.tracker1Available,
      tracker1Enabled: projection.relaysConfig.tracker1Enabled,
      tracker2Available: projection.relaysConfig.tracker2Available,
      tracker2Enabled: projection.relaysConfig.tracker2Enabled,
    },
    deviceAssociations: projection.deviceAssociations.map((entry) => ({
      index: entry.index,
      device: entry.device,
      from: entry.from,
      to: entry.to,
    })),
    facilityCodes: {
      enabled: projection.facilityCodes.enabled,
      codes: projection.facilityCodes.codes.map((code) => ({
        index: code.index,
        value: code.value,
      })),
    },
    holidays: {
      holidaysForSecurityLevels: projection.holidays.holidaysForSecurityLevels,
      holidays: projection.holidays.holidays.map((holiday) => ({
        seq: holiday.seq,
        name: holiday.name,
        month: holiday.month,
        day: holiday.day,
      })),
    },
    systemMessage: pickSystemMessage(projection.systemMessage),
    relayElevator: { matrix },
    elevatorReferences: projection.elevatorReferences.map((ref) => ({
      index: ref.index,
      text: ref.text,
      elevators: pickBoolByIndex(ref.elevators),
    })),
    fetchedAt: projection.fetchedAt,
  };
}

function pgErrorInfo(err: unknown): { code?: string; constraint?: string } {
  if (err === null || typeof err !== 'object') return {};
  const rec = err as { code?: unknown; constraint?: unknown };
  return {
    code: typeof rec.code === 'string' ? rec.code : undefined,
    constraint: typeof rec.constraint === 'string' ? rec.constraint : undefined,
  };
}

async function throwTransitionError(
  store: Store,
  operationId: string,
  expectedStatuses: readonly CloudOperationStatus[],
  detail?: string,
): Promise<never> {
  const existing = await one<{ status: CloudOperationStatus }>(
    store,
    'SELECT status FROM gate_cloud_operations WHERE operation_id = $1',
    [operationId],
  );
  throw new CloudOperationStateError(
    operationId,
    expectedStatuses,
    existing?.status ?? null,
    detail,
  );
}

/** Input for creating a new operation in `preflight`. */
export interface CreatePreflightInput {
  operationId: string;
  phone: string;
  accountLockKey: string;
  entrySystemId: string;
  forceOverwrite?: boolean;
  /** `preflight` deadline; stored as `account_fence_until`. */
  accountFenceUntil: Date;
  preparedAt?: Date;
  actor: string;
  jobOrigin: string;
  baseMode?: AreaCodeMode | null;
  workingMode?: AreaCodeMode | null;
  nonBinaryIntent?: TrackerIntent | null;
  /** Atomically transitions this `transmit_unknown` op to `verify_mismatch` before inserting `preflight`. */
  settleUnknownOperation?: {
    operationId: string;
    errorCode?: string | null;
    errorDetail?: Record<string, unknown> | null;
  };
}

/**
 * Inserts a new `gate_cloud_operations` row in `preflight`.
 * Throws {@link CloudOperationConflictError} if the account or gate already has an active fence.
 */
export async function createPreflightOperation(
  store: Store,
  input: CreatePreflightInput,
): Promise<CloudOperationRecord> {
  const preparedAt = input.preparedAt ?? new Date();
  const phone = phoneDigits(input.phone);
  return transaction(store, async (tx) => {
    const gate = await one<{
      dk_cloud_enabled: boolean | null;
      dk_cloud_entry_system_id: string | null;
    }>(
      tx,
      'SELECT dk_cloud_enabled, dk_cloud_entry_system_id FROM managed_gates WHERE phone = $1 FOR KEY SHARE',
      [phone],
    );
    if (
      !gate ||
      gate.dk_cloud_enabled !== true ||
      gate.dk_cloud_entry_system_id !== input.entrySystemId
    ) {
      throw new CloudOperationConflictError(
        'gate',
        'Gate DK Cloud binding changed before the operation could start.',
      );
    }
    if (input.settleUnknownOperation) {
      await transitionToVerifyMismatch(tx, {
        operationId: input.settleUnknownOperation.operationId,
        phone,
        expectedStatus: 'transmit_unknown',
        errorCode: input.settleUnknownOperation.errorCode,
        errorDetail: input.settleUnknownOperation.errorDetail,
      });
    }
    let row: OperationRow | undefined;
    try {
      row = await one<OperationRow>(
        tx,
        `INSERT INTO gate_cloud_operations (
          operation_id, phone, account_lock_key, entry_system_id, status,
          force_overwrite, account_fence_until, prepared_at, actor, job_origin,
          base_mode, working_mode, non_binary_intent
        ) VALUES ($1, $2, $3, $4, 'preflight', $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
        RETURNING ${OPERATION_COLUMNS}`,
        [
          input.operationId,
          phone,
          input.accountLockKey,
          input.entrySystemId,
          Boolean(input.forceOverwrite),
          input.accountFenceUntil.toISOString(),
          preparedAt.toISOString(),
          input.actor,
          input.jobOrigin,
          input.baseMode ?? null,
          input.workingMode ?? null,
          JSON.stringify(serializeTrackerIntent(input.nonBinaryIntent)),
        ],
      );
    } catch (err) {
      const info = pgErrorInfo(err);
      if (info.code === '23505') {
        if (info.constraint === 'gate_cloud_operations_active_account_uniq') {
          throw new CloudOperationConflictError(
            'account',
            'Another DK Cloud operation is active on this DKS account.',
          );
        }
        if (info.constraint === 'gate_cloud_operations_active_phone_uniq') {
          throw new CloudOperationConflictError(
            'gate',
            'Another DK Cloud operation is active or awaiting verification on this gate.',
          );
        }
        throw new CloudOperationConflictError(
          'operation_id',
          'A DK Cloud operation with this operationId already exists.',
        );
      }
      throw err;
    }
    if (!row) {
      throw new Error('Failed to insert gate_cloud_operations row.');
    }
    return mapOperationRow(row);
  });
}

/** Input for transitioning `preflight -> applying` in one atomic transaction. */
export interface BeginApplyingInput {
  operationId: string;
  transferMode: 'delta' | 'full';
  accountFenceUntil: Date;
  preparedAt: Date;
  actor: string;
  jobOrigin: string;
  baseMode: AreaCodeMode | null;
  workingMode: AreaCodeMode | null;
  nonBinaryIntent: TrackerIntent | null;
  maskedRelays?: readonly (1 | 2)[];
  stepPlan: CloudStep[];
  /** Admin-only carried owner and device notes computed via `carryNotes(live, previous)`. */
  carriedNotes?: CarriedNotes;
  /** Tracker state from before the unfinished writer chain began. */
  beforeChainTracker?: TrackerIntent | null;
  baseFiles: BoardFiles;
  workingFiles: BoardFiles;
  snapshot: {
    reason: CloudSnapshotReason;
    projection: PortalContent;
  };
  retention?: number;
  /** Optional hook executed inside the same transaction (for example overwrite History and Tracker zeroSent mark). */
  onCommit?: (tx: Store, snapshot: CloudSnapshotSummary) => Promise<void>;
}

/** Locks the parent `managed_gates` row before `gate_cloud_operations` to match write-side lock order. */
async function lockGateForOperation(tx: Store, operationId: string): Promise<string | null> {
  const opMeta = await one<{ phone: string }>(
    tx,
    'SELECT phone FROM gate_cloud_operations WHERE operation_id = $1',
    [operationId],
  );
  if (opMeta) {
    await one(tx, 'SELECT 1 FROM managed_gates WHERE phone = $1 FOR UPDATE', [opMeta.phone]);
  }
  return opMeta?.phone ?? null;
}

/**
 * Transitions `preflight -> applying` in a single transaction, committing frozen intent,
 * encrypted `base`/`working` board files, and an admin-only portal snapshot (retention 10).
 */
export async function beginApplying(
  store: Store,
  input: BeginApplyingInput,
): Promise<{ operation: CloudOperationRecord; snapshot: CloudSnapshotSummary }> {
  const retention = input.retention ?? DEFAULT_SNAPSHOT_RETENTION;
  return transaction(store, async (tx) => {
    await lockGateForOperation(tx, input.operationId);
    const row = await one<OperationRow>(
      tx,
      `UPDATE gate_cloud_operations
       SET status = 'applying',
           transfer_mode = $2,
           account_fence_until = GREATEST(account_fence_until, $3::timestamptz),
           prepared_at = $4,
           actor = $5,
           job_origin = $6,
           base_mode = $7,
           working_mode = $8,
           non_binary_intent = $9::jsonb,
           step_plan = $10::jsonb,
           carried_notes = $11::jsonb,
           before_chain_tracker = $12::jsonb,
           error_code = NULL,
           error_detail = NULL,
           updated_at = now()
       WHERE operation_id = $1 AND status = 'preflight'
       RETURNING ${OPERATION_COLUMNS}`,
      [
        input.operationId,
        input.transferMode,
        input.accountFenceUntil.toISOString(),
        input.preparedAt.toISOString(),
        input.actor,
        input.jobOrigin,
        input.baseMode,
        input.workingMode,
        JSON.stringify(
          input.nonBinaryIntent && input.maskedRelays?.length
            ? {
                ...serializeTrackerIntent(input.nonBinaryIntent),
                maskedRelays: [...input.maskedRelays],
              }
            : serializeTrackerIntent(input.nonBinaryIntent),
        ),
        JSON.stringify(input.stepPlan),
        JSON.stringify(input.carriedNotes ?? { owners: {}, devices: {} }),
        JSON.stringify(serializeTrackerIntent(input.beforeChainTracker)),
      ],
    );
    if (!row) {
      return throwTransitionError(tx, input.operationId, ['preflight']);
    }

    await saveOperationFiles(tx, input.operationId, 'base', input.baseFiles);
    await saveOperationFiles(tx, input.operationId, 'working', input.workingFiles);

    const snapshotContent = toPortalSnapshot(input.snapshot.projection);
    const snapshotRow = await one<SnapshotSummaryRow>(
      tx,
      `INSERT INTO gate_cloud_snapshots (phone, operation_id, entry_system_id, reason, projection)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING ${SNAPSHOT_SUMMARY_COLUMNS}`,
      [
        row.phone,
        input.operationId,
        row.entry_system_id,
        input.snapshot.reason,
        JSON.stringify(snapshotContent),
      ],
    );
    if (!snapshotRow) {
      throw new Error('Failed to insert gate_cloud_snapshots row.');
    }

    await pruneGateCloudSnapshots(tx, row.phone, retention);
    const snapshot = mapSnapshotSummary(snapshotRow);
    if (input.onCommit) {
      await input.onCommit(tx, snapshot);
    }
    return { operation: mapOperationRow(row), snapshot };
  });
}

/** Transitions `preflight -> conflict` (zero portal writes). */
export function markPreflightConflict(
  store: Store,
  operationId: string,
  errorCode: string,
  errorDetail?: Record<string, unknown> | null,
): Promise<CloudOperationRecord> {
  return transitionWithError(store, operationId, ['preflight'], 'conflict', errorCode, errorDetail);
}

/** Transitions `preflight -> failed` (zero portal writes). */
export function markPreflightFailed(
  store: Store,
  operationId: string,
  errorCode: string,
  errorDetail?: Record<string, unknown> | null,
): Promise<CloudOperationRecord> {
  return transitionWithError(store, operationId, ['preflight'], 'failed', errorCode, errorDetail);
}

/** Transitions `preflight -> cancelled` (cancel or lost state; zero portal writes). */
export function cancelPreflight(
  store: Store,
  operationId: string,
  errorCode = 'OPERATION_CANCELLED',
  errorDetail?: Record<string, unknown> | null,
): Promise<CloudOperationRecord> {
  return transitionWithError(
    store,
    operationId,
    ['preflight'],
    'cancelled',
    errorCode,
    errorDetail,
  );
}

const NO_APPLIED_STEPS_REGRESSION_SQL = (param: string): string => `(
  ${param}::jsonb IS NULL OR (
    jsonb_array_length(${param}::jsonb) >= jsonb_array_length(applied_steps)
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(applied_steps) AS prev
      WHERE NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(${param}::jsonb) AS next
        WHERE next->>'stepId' = prev->>'stepId'
          AND (prev->>'status' <> 'applied' OR next->>'status' = 'applied')
      )
    )
  )
)`;

/**
 * Monotonically extends `account_fence_until` so the database fence always covers an async
 * `card-notes` read deadline before `POST /operations/:id/card-notes` is sent.
 */
export async function extendOperationFence(
  store: Store,
  operationId: string,
  expectedStatus: 'preflight' | 'applying' | 'transmit_pending' | 'transmitting',
  accountFenceUntil: Date,
): Promise<CloudOperationRecord> {
  const row = await one<OperationRow>(
    store,
    `UPDATE gate_cloud_operations
     SET account_fence_until = GREATEST(account_fence_until, $3::timestamptz),
         updated_at = now()
     WHERE operation_id = $1 AND status = $2
     RETURNING ${OPERATION_COLUMNS}`,
    [operationId, expectedStatus, accountFenceUntil.toISOString()],
  );
  if (!row) {
    return throwTransitionError(store, operationId, [expectedStatus]);
  }
  return mapOperationRow(row);
}

/** Records confirmed/indeterminate applied step progress monotonically while in `applying`. */
export async function recordAppliedSteps(
  store: Store,
  operationId: string,
  appliedSteps: AppliedStepRecord[],
): Promise<CloudOperationRecord> {
  const row = await one<OperationRow>(
    store,
    `UPDATE gate_cloud_operations
     SET applied_steps = $2::jsonb,
         updated_at = now()
     WHERE operation_id = $1
       AND status = 'applying'
       AND ${NO_APPLIED_STEPS_REGRESSION_SQL('$2')}
     RETURNING ${OPERATION_COLUMNS}`,
    [operationId, JSON.stringify(appliedSteps)],
  );
  if (!row) {
    return throwTransitionError(store, operationId, ['applying'], 'applied_steps must not regress');
  }
  return mapOperationRow(row);
}

/**
 * Atomically records authoritative apply completion (`apply_completed = TRUE`,
 * `evidence_complete = TRUE`) together with the final applied step list while in `applying`.
 * Never regresses `applied_steps` or clears either flag.
 */
export async function recordApplyCompleted(
  store: Store,
  operationId: string,
  appliedSteps: AppliedStepRecord[],
): Promise<CloudOperationRecord> {
  const row = await one<OperationRow>(
    store,
    `UPDATE gate_cloud_operations
     SET applied_steps = $2::jsonb,
         apply_completed = TRUE,
         evidence_complete = TRUE,
         updated_at = now()
     WHERE operation_id = $1
       AND status = 'applying'
       AND ${NO_APPLIED_STEPS_REGRESSION_SQL('$2')}
     RETURNING ${OPERATION_COLUMNS}`,
    [operationId, JSON.stringify(appliedSteps)],
  );
  if (!row) {
    return throwTransitionError(store, operationId, ['applying'], 'applied_steps must not regress');
  }
  return mapOperationRow(row);
}

/** Transitions `applying -> transmit_pending` after post-apply projection verification succeeds. */
export async function markTransmitPending(
  store: Store,
  operationId: string,
  input: { accountFenceUntil: Date; appliedSteps?: AppliedStepRecord[] },
): Promise<CloudOperationRecord> {
  const row = await one<OperationRow>(
    store,
    `UPDATE gate_cloud_operations
     SET status = 'transmit_pending',
         account_fence_until = GREATEST(account_fence_until, $2::timestamptz),
         applied_steps = COALESCE($3::jsonb, applied_steps),
         apply_completed = TRUE,
         evidence_complete = TRUE,
         error_code = NULL,
         error_detail = NULL,
         updated_at = now()
     WHERE operation_id = $1
       AND status = 'applying'
       AND ${NO_APPLIED_STEPS_REGRESSION_SQL('$3')}
     RETURNING ${OPERATION_COLUMNS}`,
    [
      operationId,
      input.accountFenceUntil.toISOString(),
      input.appliedSteps ? JSON.stringify(input.appliedSteps) : null,
    ],
  );
  if (!row) {
    return throwTransitionError(
      store,
      operationId,
      ['applying'],
      input.appliedSteps ? 'applied_steps must not regress' : undefined,
    );
  }
  return mapOperationRow(row);
}

/**
 * Maps an authoritative sidecar result or lost/expired state to the durable database transition
 * for both live sends and recovery. Stores `evidence_complete` and `apply_completed` in
 * dedicated columns (never `error_detail`). Both flags are monotonic (never cleared by loss of contact).
 */
export async function settleFromEvidence(
  store: Store,
  input: SettleFromEvidenceInput,
): Promise<CloudOperationRecord> {
  const { operationId, expectedStatus, evidence, transmitFenceUntil } = input;
  const baseDetail = evidence.errorDetail ? { ...evidence.errorDetail } : {};

  if (expectedStatus === 'preflight') {
    if (evidence.kind === 'lost') {
      return cancelPreflight(
        store,
        operationId,
        evidence.errorCode ??
          (evidence.reason === 'sidecar_lost' ? 'OPERATION_LOST' : 'SIDECAR_UNREACHABLE'),
        { ...baseDetail, reason: evidence.reason },
      );
    }
    const detail = { ...baseDetail };
    if (evidence.phase === 'failed') {
      if (evidence.errorCode === 'CLOUD_STATE_CONFLICT') {
        return markPreflightConflict(store, operationId, evidence.errorCode, detail);
      }
      return markPreflightFailed(
        store,
        operationId,
        evidence.errorCode ?? 'PREFLIGHT_FAILED',
        detail,
      );
    }
    return cancelPreflight(
      store,
      operationId,
      evidence.errorCode ??
        (evidence.phase === 'cancelled' ? 'OPERATION_CANCELLED' : 'OPERATION_INTERRUPTED'),
      detail,
    );
  }

  if (expectedStatus === 'applying') {
    if (evidence.kind === 'lost') {
      return markPartialApply(store, operationId, {
        appliedSteps:
          evidence.appliedSteps && evidence.appliedSteps.length > 0
            ? evidence.appliedSteps
            : undefined,
        evidenceComplete: false,
        applyCompleted: input.applyCompleted === true,
        errorCode: evidence.errorCode ?? 'CLOUD_PARTIAL_APPLY',
        errorDetail: {
          recovery: 'retry',
          ...baseDetail,
          reason: evidence.reason,
        },
      });
    }
    const detail = { ...baseDetail };
    if (evidence.phase === 'applied' && transmitFenceUntil) {
      return markTransmitPending(store, operationId, {
        accountFenceUntil: transmitFenceUntil,
        appliedSteps: evidence.appliedSteps,
      });
    }
    const applyCompleted =
      evidence.applyCompleted === true ||
      evidence.phase === 'applied' ||
      input.applyCompleted === true;
    if (evidence.appliedSteps.length === 0) {
      return settleZeroWrite(
        store,
        operationId,
        'applying',
        evidence.phase,
        evidence.errorCode,
        'APPLY_FAILED',
        detail,
        true,
        input.retireTrackerZeroSent,
      );
    }
    return markPartialApply(store, operationId, {
      appliedSteps: evidence.appliedSteps,
      evidenceComplete: true,
      applyCompleted,
      errorCode: evidence.errorCode ?? 'CLOUD_PARTIAL_APPLY',
      errorDetail: { recovery: 'retry', ...detail },
    });
  }

  if (expectedStatus === 'transmit_pending') {
    if (evidence.kind === 'lost') {
      return markTransmitUnknown(
        store,
        operationId,
        'transmit_pending',
        evidence.errorCode ?? 'CLOUD_TRANSMIT_UNKNOWN',
        {
          recovery: 'check_pull',
          ...baseDetail,
          reason: evidence.reason,
        },
        {
          evidenceComplete:
            evidence.evidenceComplete === true || evidence.transmitCompleted === true,
          applyCompleted: false,
          transmitCompleted: evidence.transmitCompleted === true,
          dataCommSessionId: evidence.dataCommSessionId ?? null,
        },
      );
    }
    if (evidence.sendTriggered === true) {
      if (
        evidence.phase === 'transmit_complete' ||
        evidence.phase === 'failed' ||
        evidence.phase === 'cancelled'
      ) {
        return transaction(store, async (tx) => {
          await markTransmitting(tx, operationId, {
            dataCommSessionId: evidence.dataCommSessionId,
            accountFenceUntil: transmitFenceUntil,
            transmitCompleted: evidence.phase === 'transmit_complete',
          });
          return markVerifying(tx, operationId, {
            dataCommSessionId: evidence.dataCommSessionId,
            evidenceComplete: true,
            transmitCompleted: evidence.phase === 'transmit_complete',
            errorCode: evidence.errorCode ?? null,
            errorDetail: baseDetail,
          });
        });
      }
      return markTransmitting(store, operationId, {
        dataCommSessionId: evidence.dataCommSessionId,
        accountFenceUntil: transmitFenceUntil,
      });
    }
    if (evidence.sendTriggered === false) {
      if (evidence.appliedSteps.length === 0) {
        return settleZeroWrite(
          store,
          operationId,
          'transmit_pending',
          evidence.phase,
          evidence.errorCode,
          'TRANSMIT_FAILED',
          baseDetail,
          true,
          input.retireTrackerZeroSent,
        );
      }
      return markTransmitNotTriggered(
        store,
        operationId,
        evidence.errorCode ?? 'CLOUD_PARTIAL_APPLY',
        { recovery: 'retry', ...baseDetail },
      );
    }
    return markTransmitUnknown(
      store,
      operationId,
      'transmit_pending',
      evidence.errorCode ?? 'CLOUD_TRANSMIT_UNKNOWN',
      { recovery: 'check_pull', ...baseDetail },
      { evidenceComplete: false, applyCompleted: false },
    );
  }

  // expectedStatus === 'transmitting'
  if (evidence.kind === 'lost') {
    if (evidence.transmitCompleted === true) {
      return markVerifying(store, operationId, {
        dataCommSessionId: evidence.dataCommSessionId ?? null,
        evidenceComplete: true,
        transmitCompleted: true,
        errorCode: null,
        errorDetail: { ...baseDetail, reason: evidence.reason },
      });
    }
    return markTransmitUnknown(
      store,
      operationId,
      'transmitting',
      evidence.errorCode ?? 'CLOUD_TRANSMIT_UNKNOWN',
      {
        recovery: 'check_pull',
        ...baseDetail,
        reason: evidence.reason,
      },
      {
        evidenceComplete: evidence.evidenceComplete === true,
        applyCompleted: false,
        transmitCompleted: false,
        dataCommSessionId: evidence.dataCommSessionId ?? null,
      },
    );
  }
  return markVerifying(store, operationId, {
    dataCommSessionId: evidence.dataCommSessionId,
    evidenceComplete: true,
    transmitCompleted: evidence.phase === 'transmit_complete',
    errorCode: evidence.errorCode ?? null,
    errorDetail: baseDetail,
  });
}

/**
 * Enforces the binding-change operation-settlement rules under the caller's `managed_gates` row lock.
 * When `readOnly` is true, returns/throws the decision without mutating the database.
 */
export async function endOperationForBindingChange(
  store: Store,
  input: BindingChangeInput,
): Promise<BindingChangeResult> {
  const none: BindingChangeResult = {
    abandonedOperationId: null,
    expiredActiveOperationId: null,
    expiredActiveStatus: null,
  };
  if (!input.bindingChanged) return none;

  const digits = phoneDigits(input.phone);
  const op = await getActiveGateOperation(store, digits);
  if (!op) return none;

  const now = input.now ?? new Date();
  if (op.accountFenceUntil.getTime() > now.getTime()) {
    throw httpError(
      'A DK Cloud send is active or waiting to settle on this gate. Try again once it finishes.',
      409,
      'CLOUD_OPERATION_ACTIVE',
    );
  }

  // Active preflight / applying past its fence: apply the §2.5.2 lost-state rule and continue.
  if (op.status === 'preflight' || op.status === 'applying') {
    if (!input.readOnly) {
      await settleFromEvidence(store, {
        operationId: op.operationId,
        expectedStatus: op.status,
        evidence: { kind: 'lost', reason: 'fence_expired' },
      });
    }
    return {
      abandonedOperationId: null,
      expiredActiveOperationId: op.operationId,
      expiredActiveStatus: op.status === 'preflight' ? 'cancelled' : 'partial_apply',
    };
  }

  if (
    op.status !== 'transmit_unknown' &&
    op.status !== 'transmit_pending' &&
    op.status !== 'transmitting' &&
    op.status !== 'verifying'
  ) {
    throw new CloudOperationStateError(
      op.operationId,
      SEND_BLOCKING_CLOUD_OPERATION_STATUSES,
      op.status,
      'unexpected status returned by getActiveGateOperation',
    );
  }

  if (!input.disablingOverlay) {
    throw httpError(
      'A DK Cloud send is waiting to settle on this gate. Pull residents first.',
      409,
      'CLOUD_OPERATION_ACTIVE',
    );
  }
  const wasActive = op.status !== 'transmit_unknown';
  if (!input.readOnly) {
    if (op.status !== 'transmit_unknown') {
      await markTransmitUnknown(
        store,
        op.operationId,
        op.status,
        'CLOUD_TRANSMIT_UNKNOWN',
        { recovery: 'check_pull', reason: 'fence_expired' },
        { evidenceComplete: false, applyCompleted: false },
      );
    }
    await abandonOperation(store, op.operationId, {
      now,
      errorCode: 'CLOUD_ABANDONED_BY_DISABLE',
      errorDetail: { reason: 'disable' },
    });
    await addEvent(store, digits, {
      user: input.actor ?? 'system',
      action: 'login',
      summary: `Disabled DK Cloud (abandoned pending operation ${op.operationId})`,
    });
  }
  return {
    abandonedOperationId: op.operationId,
    expiredActiveOperationId: wasActive ? op.operationId : null,
    expiredActiveStatus: wasActive ? 'abandoned' : null,
  };
}

/** Transitions `applying -> partial_apply` (failure, post-apply mismatch, cancel, or lost state). */
export async function markPartialApply(
  store: Store,
  operationId: string,
  input: {
    appliedSteps?: AppliedStepRecord[];
    evidenceComplete?: boolean;
    applyCompleted?: boolean;
    errorCode?: string | null;
    errorDetail?: Record<string, unknown> | null;
  } = {},
): Promise<CloudOperationRecord> {
  const row = await one<OperationRow>(
    store,
    `UPDATE gate_cloud_operations
     SET status = 'partial_apply',
         applied_steps = COALESCE($2::jsonb, applied_steps),
         evidence_complete = evidence_complete OR $5,
         apply_completed = apply_completed OR $6,
         error_code = $3,
         error_detail = $4::jsonb,
         updated_at = now()
     WHERE operation_id = $1
       AND status = 'applying'
       AND ${NO_APPLIED_STEPS_REGRESSION_SQL('$2')}
     RETURNING ${OPERATION_COLUMNS}`,
    [
      operationId,
      input.appliedSteps ? JSON.stringify(input.appliedSteps) : null,
      input.errorCode ?? null,
      input.errorDetail ? JSON.stringify(input.errorDetail) : null,
      input.evidenceComplete === true,
      input.applyCompleted === true,
    ],
  );
  if (!row) {
    return throwTransitionError(
      store,
      operationId,
      ['applying'],
      input.appliedSteps ? 'applied_steps must not regress' : undefined,
    );
  }
  return mapOperationRow(row);
}

/** Transitions `transmit_pending -> partial_apply` when transmit is proven not to have triggered after >=1 step. */
export async function markTransmitNotTriggered(
  store: Store,
  operationId: string,
  errorCode: string,
  errorDetail?: Record<string, unknown> | null,
): Promise<CloudOperationRecord> {
  const row = await one<OperationRow>(
    store,
    `UPDATE gate_cloud_operations
     SET status = 'partial_apply',
         evidence_complete = TRUE,
         apply_completed = TRUE,
         error_code = $2,
         error_detail = $3::jsonb,
         updated_at = now()
     WHERE operation_id = $1
       AND status = 'transmit_pending'
       AND jsonb_array_length(applied_steps) > 0
     RETURNING ${OPERATION_COLUMNS}`,
    [operationId, errorCode, errorDetail ? JSON.stringify(errorDetail) : null],
  );
  if (!row) {
    return throwTransitionError(
      store,
      operationId,
      ['transmit_pending'],
      'applied_steps must be non-empty',
    );
  }
  return mapOperationRow(row);
}

/** Transitions `transmit_pending -> transmitting` once the sidecar reports `sendTriggered = true`. */
export async function markTransmitting(
  store: Store,
  operationId: string,
  input: {
    dataCommSessionId?: string | null;
    accountFenceUntil?: Date;
    /** Set once to `true` when the sidecar already confirmed `transmit_complete`. */
    transmitCompleted?: boolean;
  } = {},
): Promise<CloudOperationRecord> {
  const done = input.transmitCompleted === true;
  const row = await one<OperationRow>(
    store,
    `UPDATE gate_cloud_operations
     SET status = 'transmitting',
         data_comm_session_id = COALESCE(data_comm_session_id, $2),
         account_fence_until = COALESCE($3, account_fence_until),
         transmit_completed = transmit_completed OR $4,
         evidence_complete = evidence_complete OR $4,
         updated_at = now()
     WHERE operation_id = $1 AND status = 'transmit_pending'
     RETURNING ${OPERATION_COLUMNS}`,
    [
      operationId,
      input.dataCommSessionId ?? null,
      input.accountFenceUntil ? input.accountFenceUntil.toISOString() : null,
      done,
    ],
  );
  if (!row) {
    return throwTransitionError(store, operationId, ['transmit_pending']);
  }
  return mapOperationRow(row);
}

/**
 * Monotonically persists a newly matched SessionLog `SessionID` (never the Send page receipt)
 * or `transmit_complete` flag while staying in `transmitting`.
 */
export async function recordTransmitEvidence(
  store: Store,
  operationId: string,
  input: { dataCommSessionId?: string | null; transmitCompleted?: boolean } = {},
): Promise<CloudOperationRecord> {
  const done = input.transmitCompleted === true;
  const row = await one<OperationRow>(
    store,
    `UPDATE gate_cloud_operations
     SET data_comm_session_id = COALESCE(data_comm_session_id, $2),
         transmit_completed = transmit_completed OR $3,
         evidence_complete = evidence_complete OR $3,
         updated_at = now()
     WHERE operation_id = $1 AND status = 'transmitting'
     RETURNING ${OPERATION_COLUMNS}`,
    [operationId, input.dataCommSessionId ?? null, done],
  );
  if (!row) {
    return throwTransitionError(store, operationId, ['transmitting']);
  }
  return mapOperationRow(row);
}

/** Transitions `transmitting -> verifying` on any transmit finish (including transmit errors). */
export async function markVerifying(
  store: Store,
  operationId: string,
  input: {
    dataCommSessionId?: string | null;
    /** Set once to `true` when the sidecar reported authoritative transmit completion or stop. */
    evidenceComplete?: boolean;
    /** Set once to `true` when the sidecar confirmed `transmit_complete`; never cleared. */
    transmitCompleted?: boolean;
    errorCode?: string | null;
    errorDetail?: Record<string, unknown> | null;
  } = {},
): Promise<CloudOperationRecord> {
  const row = await one<OperationRow>(
    store,
    `UPDATE gate_cloud_operations
     SET status = 'verifying',
         data_comm_session_id = COALESCE(data_comm_session_id, $2),
         evidence_complete = evidence_complete OR $6,
         transmit_completed = transmit_completed OR $5,
         error_code = $3,
         error_detail = $4::jsonb,
         updated_at = now()
     WHERE operation_id = $1 AND status = 'transmitting'
     RETURNING ${OPERATION_COLUMNS}`,
    [
      operationId,
      input.dataCommSessionId ?? null,
      input.errorCode ?? null,
      input.errorDetail ? JSON.stringify(input.errorDetail) : null,
      input.transmitCompleted === true,
      input.evidenceComplete === true,
    ],
  );
  if (!row) {
    return throwTransitionError(store, operationId, ['transmitting']);
  }
  return mapOperationRow(row);
}

/**
 * Transitions `transmit_pending | transmitting | verifying -> transmit_unknown`
 * (lost state in transmit phases, or failed check-pull in `verifying`).
 */
export async function markTransmitUnknown(
  store: Store,
  operationId: string,
  expectedStatus: 'transmit_pending' | 'transmitting' | 'verifying',
  errorCode = 'CLOUD_TRANSMIT_UNKNOWN',
  errorDetail?: Record<string, unknown> | null,
  evidence?: {
    evidenceComplete?: boolean;
    applyCompleted?: boolean;
    transmitCompleted?: boolean;
    dataCommSessionId?: string | null;
    /** Ends `account_fence_until` immediately when DoorKing ended a matched row and the sidecar released the account. */
    releaseAccountFence?: boolean;
  },
): Promise<CloudOperationRecord> {
  const row = await one<OperationRow>(
    store,
    `UPDATE gate_cloud_operations
     SET status = 'transmit_unknown',
         evidence_complete = evidence_complete OR COALESCE($5::boolean, FALSE),
         apply_completed = apply_completed OR COALESCE($6::boolean, FALSE),
         transmit_completed = transmit_completed OR COALESCE($7::boolean, FALSE),
         data_comm_session_id = COALESCE(data_comm_session_id, $8),
         account_fence_until = CASE WHEN $9 THEN LEAST(account_fence_until, now()) ELSE account_fence_until END,
         error_code = $3,
         error_detail = $4::jsonb,
         updated_at = now()
     WHERE operation_id = $1 AND status = $2
     RETURNING ${OPERATION_COLUMNS}`,
    [
      operationId,
      expectedStatus,
      errorCode,
      errorDetail ? JSON.stringify(errorDetail) : null,
      evidence?.evidenceComplete ?? null,
      evidence?.applyCompleted ?? null,
      evidence?.transmitCompleted ?? null,
      evidence?.dataCommSessionId ?? null,
      evidence?.releaseAccountFence === true,
    ],
  );
  if (!row) {
    return throwTransitionError(store, operationId, [expectedStatus]);
  }
  return mapOperationRow(row);
}

/** Input for single-transaction verified settlement (`verifying | transmit_unknown | verify_mismatch -> verified`). */
export interface SettleVerifiedInput {
  operationId: string;
  phone: string;
  expectedStatus: 'verifying' | 'transmit_unknown' | 'verify_mismatch';
  /** Snapshot retention applied when closing the chain (defaults to `DEFAULT_SNAPSHOT_RETENTION`). */
  retention?: number;
  /** Runs inside the same transaction (for example `acceptSentPull` + `markRerollsSynced`). */
  onSettle?: (tx: Store, operation: CloudOperationRecord) => Promise<void>;
}

/**
 * Transitions `verifying | transmit_unknown | verify_mismatch -> verified` in one transaction only when the
 * operation's Tracker intent is proven (absent, equal to the last verified intent, or backed by
 * stored `transmitCompleted: true` evidence). When Tracker intent is unproven, runs `onSettle` so
 * matching board data still counts as checked and settles `verify_mismatch`
 * (`CLOUD_PARTIAL_APPLY`) without `boardWaitingForUser`. Prunes encrypted files and `step_plan` on `verified`.
 */
export async function settleVerified(
  store: Store,
  input: SettleVerifiedInput,
): Promise<CloudOperationRecord> {
  const digits = phoneDigits(input.phone);
  return transaction(store, async (tx) => {
    await one(tx, 'SELECT 1 FROM managed_gates WHERE phone = $1 FOR UPDATE', [digits]);
    const current = await one<OperationRow>(
      tx,
      `SELECT ${OPERATION_COLUMNS}
       FROM gate_cloud_operations
       WHERE operation_id = $1 AND phone = $2 AND status = $3`,
      [input.operationId, digits, input.expectedStatus],
    );
    if (!current) {
      return throwTransitionError(tx, input.operationId, [input.expectedStatus]);
    }
    const currentOp = mapOperationRow(current);
    const trackerIntent = currentOp.nonBinaryIntent;
    const transmitCompleted = currentOp.transmitCompleted;
    const needsTrackerProof =
      trackerIntent !== null &&
      !transmitCompleted &&
      (operationChangesTracker(currentOp) ||
        (await unfinishedChainChangesTracker(tx, digits, currentOp.entrySystemId, {
          excludeOperationId: currentOp.operationId,
        })));
    const provenOnGate = needsTrackerProof
      ? await getProvenTrackerIntent(tx, digits, currentOp.entrySystemId, {
          excludeOperationId: currentOp.operationId,
        })
      : null;
    const trackerProven = !needsTrackerProof || sameTrackerIntent(trackerIntent, provenOnGate);

    if (!trackerProven) {
      const mismatchDetail = {
        recovery: 'retry',
        reason: 'tracker_transmit_unproven',
      };
      const operation = await transitionToVerifyMismatch(tx, {
        operationId: input.operationId,
        phone: digits,
        expectedStatus: input.expectedStatus,
        errorCode: 'CLOUD_PARTIAL_APPLY',
        errorDetail: mismatchDetail,
      });
      if (input.onSettle) {
        await input.onSettle(tx, operation);
      }
      return operation;
    }

    // Without transmit proof, an operation that did not touch Tracker still settles verified,
    // but clears non_binary_intent so it never serves as proof of an unconfirmed Tracker state.
    const clearUnconfirmedIntent =
      trackerIntent !== null && !transmitCompleted && !needsTrackerProof;
    const row = await one<OperationRow>(
      tx,
      `UPDATE gate_cloud_operations
       SET status = 'verified',
           evidence_complete = TRUE,
           non_binary_intent = CASE WHEN $4 THEN '{}'::jsonb ELSE non_binary_intent END,
           error_code = NULL,
           error_detail = NULL,
           updated_at = now()
       WHERE operation_id = $1 AND phone = $2 AND status = $3
       RETURNING ${OPERATION_COLUMNS}`,
      [input.operationId, digits, input.expectedStatus, clearUnconfirmedIntent],
    );
    if (!row) {
      return throwTransitionError(tx, input.operationId, [input.expectedStatus]);
    }
    const operation = mapOperationRow(row);
    if (input.onSettle) {
      await input.onSettle(tx, operation);
    }

    await run(
      tx,
      `DELETE FROM gate_cloud_operation_files
       WHERE operation_id IN (
         SELECT operation_id FROM gate_cloud_operations
         WHERE phone = $1
           AND entry_system_id = $2
           AND (created_at, prepared_at, operation_id) <= (
             SELECT created_at, prepared_at, operation_id
             FROM gate_cloud_operations
             WHERE operation_id = $3::uuid
           )
           AND (
             operation_id = $3
             OR status NOT IN (
               'preflight', 'applying', 'transmit_pending', 'transmitting', 'verifying', 'transmit_unknown'
             )
           )
       )`,
      [digits, row.entry_system_id, input.operationId],
    );
    const closedRows = await all<OperationRow>(
      tx,
      `SELECT ${OPERATION_COLUMNS}
       FROM gate_cloud_operations
       WHERE phone = $1
         AND entry_system_id = $2
         AND status = 'verify_mismatch'
         AND non_binary_intent <> '{}'::jsonb
         AND (created_at, prepared_at, operation_id) <= (
           SELECT created_at, prepared_at, operation_id
           FROM gate_cloud_operations
           WHERE operation_id = $3::uuid
         )`,
      [digits, row.entry_system_id, input.operationId],
    );
    const spuriousMismatchIds = closedRows
      .map(mapOperationRow)
      .filter((op) => op.beforeChainTracker !== null && !operationChangesTracker(op))
      .map((op) => op.operationId);
    if (spuriousMismatchIds.length > 0) {
      await run(
        tx,
        `UPDATE gate_cloud_operations
         SET non_binary_intent = '{}'::jsonb
         WHERE operation_id = ANY($1::uuid[])`,
        [spuriousMismatchIds],
      );
    }
    await run(
      tx,
      `UPDATE gate_cloud_operations
       SET step_plan = '[]'::jsonb,
           carried_notes = '{"owners":{},"devices":{}}'::jsonb,
           before_chain_tracker = '{}'::jsonb
       WHERE phone = $1
         AND entry_system_id = $2
         AND (created_at, prepared_at, operation_id) <= (
           SELECT created_at, prepared_at, operation_id
           FROM gate_cloud_operations
           WHERE operation_id = $3::uuid
         )
         AND (
           operation_id = $3
           OR status NOT IN (
             'preflight', 'applying', 'transmit_pending', 'transmitting', 'verifying', 'transmit_unknown'
           )
         )
         AND (
           step_plan <> '[]'::jsonb
           OR carried_notes <> '{"owners":{},"devices":{}}'::jsonb
           OR before_chain_tracker <> '{}'::jsonb
         )`,
      [digits, row.entry_system_id, input.operationId],
    );
    // Reconcile snapshot retention when a chain closes so unprotected rows are pruned immediately.
    await pruneGateCloudSnapshots(tx, digits, input.retention ?? DEFAULT_SNAPSHOT_RETENTION);
    return operation;
  });
}

async function transitionToVerifyMismatch(
  tx: Store,
  input: {
    operationId: string;
    phone: string;
    expectedStatus: 'verifying' | 'transmit_unknown' | 'verify_mismatch';
    errorCode?: string | null;
    errorDetail?: Record<string, unknown> | null;
  },
): Promise<CloudOperationRecord> {
  const digits = phoneDigits(input.phone);
  await one(tx, 'SELECT 1 FROM managed_gates WHERE phone = $1 FOR UPDATE', [digits]);
  const row = await one<OperationRow>(
    tx,
    `UPDATE gate_cloud_operations
     SET status = 'verify_mismatch',
         evidence_complete = TRUE,
         apply_completed = TRUE,
         error_code = $4,
         error_detail = $5::jsonb,
         updated_at = now()
     WHERE operation_id = $1 AND phone = $2 AND status = $3
     RETURNING ${OPERATION_COLUMNS}`,
    [
      input.operationId,
      digits,
      input.expectedStatus,
      input.errorCode ?? null,
      input.errorDetail ? JSON.stringify(input.errorDetail) : null,
    ],
  );
  if (!row) {
    return throwTransitionError(tx, input.operationId, [input.expectedStatus]);
  }
  return mapOperationRow(row);
}

/** Clears `error_detail.boardWaitingForUser` inside the caller's transaction after manual takeover. */
export async function clearBoardWaitingForUser(tx: Store, operationId: string): Promise<void> {
  await run(
    tx,
    `UPDATE gate_cloud_operations
     SET error_detail = COALESCE(error_detail, '{}'::jsonb) - 'boardWaitingForUser',
         updated_at = now()
     WHERE operation_id = $1
       AND status = 'verify_mismatch'
       AND error_detail ? 'boardWaitingForUser'`,
    [operationId],
  );
}

/** Input for recording a held check-pull mismatch (`verifying | transmit_unknown | verify_mismatch -> verify_mismatch`). */
export interface SettleVerifyMismatchInput {
  operationId: string;
  phone: string;
  expectedStatus: 'verifying' | 'transmit_unknown' | 'verify_mismatch';
  errorCode?: string | null;
  errorDetail?: Record<string, unknown> | null;
  /** Runs inside the same transaction (for example `applyPull` in hold mode). */
  onHold?: (tx: Store, operation: CloudOperationRecord) => Promise<void>;
}

/**
 * Transitions `verifying | transmit_unknown | verify_mismatch -> verify_mismatch` in one transaction.
 */
export async function settleVerifyMismatch(
  store: Store,
  input: SettleVerifyMismatchInput,
): Promise<CloudOperationRecord> {
  return transaction(store, async (tx) => {
    const operation = await transitionToVerifyMismatch(tx, input);
    if (input.onHold) {
      await input.onHold(tx, operation);
    }
    return operation;
  });
}

/**
 * Transitions `transmit_unknown -> abandoned` once `account_fence_until <= now`
 * (used when disabling DK Cloud overlay after the account fence expires).
 */
export async function abandonOperation(
  store: Store,
  operationId: string,
  input: {
    now?: Date;
    errorCode?: string | null;
    errorDetail?: Record<string, unknown> | null;
  } = {},
): Promise<CloudOperationRecord> {
  const now = input.now ?? new Date();
  const row = await one<OperationRow>(
    store,
    `UPDATE gate_cloud_operations
     SET status = 'abandoned',
         error_code = $3,
         error_detail = $4::jsonb,
         updated_at = now()
     WHERE operation_id = $1
       AND status = 'transmit_unknown'
       AND account_fence_until <= $2
     RETURNING ${OPERATION_COLUMNS}`,
    [
      operationId,
      now.toISOString(),
      input.errorCode ?? null,
      input.errorDetail ? JSON.stringify(input.errorDetail) : null,
    ],
  );
  if (!row) {
    return throwTransitionError(
      store,
      operationId,
      ['transmit_unknown'],
      'account_fence_until has not expired',
    );
  }
  return mapOperationRow(row);
}

/** Encrypts and inserts immutable board files for `beginApplying` / `settleVerifyMismatch`. */
async function saveOperationFiles(
  store: Store,
  operationId: string,
  role: CloudOperationFileRole,
  files: BoardFiles,
): Promise<void> {
  for (const [name, data] of Object.entries(files)) {
    await run(
      store,
      `INSERT INTO gate_cloud_operation_files (operation_id, role, name, data)
       VALUES ($1, $2, $3, $4)`,
      [operationId, role, name, encryptBytes(store, data)],
    );
  }
}

/** Loads and decrypts stored board files for an operation role. */
export async function loadOperationFiles(
  store: Store,
  operationId: string,
  role: CloudOperationFileRole,
): Promise<BoardFiles> {
  const rows = await all<{ name: string; data: Buffer }>(
    store,
    'SELECT name, data FROM gate_cloud_operation_files WHERE operation_id = $1 AND role = $2 ORDER BY name',
    [operationId, role],
  );
  const out: BoardFiles = {};
  for (const row of rows) {
    out[row.name] = decryptBytes(store, row.data);
  }
  return out;
}

const PROTECTED_SNAPSHOT_SQL = `(
  EXISTS (
    SELECT 1 FROM (
      SELECT DISTINCT ON (entry_system_id) operation_id, status
      FROM gate_cloud_operations
      WHERE phone = $1
        AND status IN ('partial_apply', 'verify_mismatch', 'abandoned', 'verified')
      ORDER BY entry_system_id, created_at DESC, prepared_at DESC, operation_id DESC
    ) lw
    WHERE lw.status <> 'verified'
      AND lw.operation_id = s.operation_id
  )
  OR EXISTS (
    SELECT 1 FROM gate_cloud_operations active
    WHERE active.operation_id = s.operation_id
      AND active.status IN ('preflight', 'applying', 'transmit_pending', 'transmitting', 'verifying')
  )
)`;

/**
 * Keeps the newest `retention` snapshots for `phone` without deleting any operation row
 * or the snapshot of any binding's unfinished latest writer (`partial_apply`, `verify_mismatch`,
 * or `abandoned` when it is newer than the last `verified` operation).
 */
export async function pruneGateCloudSnapshots(
  store: Store,
  phone: string,
  retention = DEFAULT_SNAPSHOT_RETENTION,
): Promise<number> {
  const keep = Math.max(0, Math.floor(retention));
  return run(
    store,
    `DELETE FROM gate_cloud_snapshots s
     WHERE s.phone = $1
       AND s.id IN (
         SELECT id FROM gate_cloud_snapshots
         WHERE phone = $1
         ORDER BY created_at DESC, id DESC
         OFFSET $2
       )
       AND NOT ${PROTECTED_SNAPSHOT_SQL}`,
    [phoneDigits(phone), keep],
  );
}

/**
 * Lists every stored portal snapshot for `phone`, newest first (metadata only).
 * Pruning alone decides which snapshots remain stored.
 */
export async function listCloudSnapshots(
  store: Store,
  phone: string,
): Promise<CloudSnapshotSummary[]> {
  const rows = await all<SnapshotSummaryRow>(
    store,
    `SELECT ${SNAPSHOT_SUMMARY_COLUMNS}
     FROM gate_cloud_snapshots
     WHERE phone = $1
     ORDER BY created_at DESC, id DESC`,
    [phoneDigits(phone)],
  );
  return rows.map(mapSnapshotSummary);
}

const MAX_PG_BIGINT = 9223372036854775807n;

/** Fetches one retained portal snapshot scoped to `phone`, or `null` if not found or outside bigint range. */
export async function getCloudSnapshot(
  store: Store,
  phone: string,
  id: string | number,
): Promise<CloudSnapshotRecord | null> {
  const idText = String(id);
  if (!/^\d+$/.test(idText)) return null;
  const idBigInt = BigInt(idText);
  if (idBigInt < 1n || idBigInt > MAX_PG_BIGINT) return null;
  const row = await one<SnapshotFullRow>(
    store,
    `SELECT ${SNAPSHOT_SUMMARY_COLUMNS}, projection
     FROM gate_cloud_snapshots
     WHERE phone = $1 AND id = $2::bigint`,
    [phoneDigits(phone), idText],
  );
  return row ? mapSnapshotFull(row) : null;
}

/** Fetches the portal snapshot captured for `operationId` scoped to `phone`, or `null` if none exists. */
export async function getCloudSnapshotByOperation(
  store: Store,
  phone: string,
  operationId: string,
): Promise<CloudSnapshotRecord | null> {
  const row = await one<SnapshotFullRow>(
    store,
    `SELECT ${SNAPSHOT_SUMMARY_COLUMNS}, projection
     FROM gate_cloud_snapshots
     WHERE phone = $1 AND operation_id = $2::uuid
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [phoneDigits(phone), operationId],
  );
  return row ? mapSnapshotFull(row) : null;
}

/** Fetches a single operation record by `operationId`. */
export async function getCloudOperation(
  store: Store,
  operationId: string,
): Promise<CloudOperationRecord | null> {
  const row = await one<OperationRow>(
    store,
    `SELECT ${OPERATION_COLUMNS} FROM gate_cloud_operations WHERE operation_id = $1`,
    [operationId],
  );
  return row ? mapOperationRow(row) : null;
}

/** Returns the active or `transmit_unknown` operation currently blocking sends on `phone`. */
export async function getActiveGateOperation(
  store: Store,
  phone: string,
): Promise<CloudOperationRecord | null> {
  const row = await one<OperationRow>(
    store,
    `SELECT ${OPERATION_COLUMNS}
     FROM gate_cloud_operations
     WHERE phone = $1
       AND status IN ('preflight', 'applying', 'transmit_pending', 'transmitting', 'verifying', 'transmit_unknown')
     ORDER BY created_at DESC
     LIMIT 1`,
    [phoneDigits(phone)],
  );
  return row ? mapOperationRow(row) : null;
}

/** Lists active in-flight operations (`preflight..verifying`) requiring boot or tick recovery. */
export async function listActiveCloudOperations(store: Store): Promise<CloudOperationRecord[]> {
  const rows = await all<OperationRow>(
    store,
    `SELECT ${OPERATION_COLUMNS}
     FROM gate_cloud_operations
     WHERE status IN ('preflight', 'applying', 'transmit_pending', 'transmitting', 'verifying')
     ORDER BY created_at ASC, operation_id ASC`,
  );
  return rows.map(mapOperationRow);
}

/**
 * Selects the newest unresolved gate transmission on `(phone, entrySystemId)`
 * (`transmit_unknown` or `verify_mismatch` with no newer `verified` operation).
 * A newer `partial_apply` or `abandoned` operation does not close an earlier unresolved transmission.
 */
export async function getUnresolvedGateTransmission(
  store: Store,
  phone: string,
  entrySystemId: string,
): Promise<CloudOperationRecord | null> {
  const row = await one<OperationRow>(
    store,
    `WITH last_verified AS (
       SELECT created_at, prepared_at, operation_id
       FROM gate_cloud_operations
       WHERE phone = $1
         AND entry_system_id = $2
         AND status = 'verified'
       ORDER BY created_at DESC, prepared_at DESC, operation_id DESC
       LIMIT 1
     )
     SELECT ${OPERATION_COLUMNS}
     FROM gate_cloud_operations o
     WHERE o.phone = $1
       AND o.entry_system_id = $2
       AND o.status IN ('transmit_unknown', 'verify_mismatch')
       AND (
         NOT EXISTS (SELECT 1 FROM last_verified)
         OR (o.created_at, o.prepared_at, o.operation_id) > (
           SELECT created_at, prepared_at, operation_id FROM last_verified
         )
       )
     ORDER BY o.created_at DESC, o.prepared_at DESC, o.operation_id DESC
     LIMIT 1`,
    [phoneDigits(phone), entrySystemId],
  );
  return row ? mapOperationRow(row) : null;
}

/**
 * Selects the newest latest-writer operation on `(phone, entrySystemId)`
 * (`partial_apply`, `verify_mismatch`, `abandoned`, or `verified`, plus `transmit_unknown`
 * when `options.includeTransmitUnknown` is true), ignoring zero-write rows.
 */
export async function getLatestWriterOperation(
  store: Store,
  phone: string,
  entrySystemId: string,
  options?: { includeTransmitUnknown?: boolean },
): Promise<CloudOperationRecord | null> {
  const statuses = options?.includeTransmitUnknown
    ? ['partial_apply', 'verify_mismatch', 'abandoned', 'verified', 'transmit_unknown']
    : ['partial_apply', 'verify_mismatch', 'abandoned', 'verified'];
  const row = await one<OperationRow>(
    store,
    `SELECT ${OPERATION_COLUMNS}
     FROM gate_cloud_operations
     WHERE phone = $1
       AND entry_system_id = $2
       AND status = ANY($3::text[])
     ORDER BY created_at DESC, prepared_at DESC, operation_id DESC
     LIMIT 1`,
    [phoneDigits(phone), entrySystemId, statuses],
  );
  return row ? mapOperationRow(row) : null;
}

function operationChangesTracker(
  op: Pick<CloudOperationRecord, 'stepPlan' | 'nonBinaryIntent' | 'beforeChainTracker'>,
): boolean {
  if (computeToggledTrackerRanges(op.stepPlan).length > 0) return true;
  if (op.nonBinaryIntent === null) return false;
  return (
    op.beforeChainTracker === null || !sameTrackerIntent(op.nonBinaryIntent, op.beforeChainTracker)
  );
}

async function unfinishedChainChangesTracker(
  store: Store,
  phone: string,
  entrySystemId: string,
  options?: { excludeOperationId?: string },
): Promise<boolean> {
  const rows = await all<OperationRow>(
    store,
    `WITH last_verified AS (
       SELECT created_at, prepared_at, operation_id
       FROM gate_cloud_operations
       WHERE phone = $1
         AND entry_system_id = $2
         AND status = 'verified'
       ORDER BY created_at DESC, prepared_at DESC, operation_id DESC
       LIMIT 1
     )
     SELECT ${OPERATION_COLUMNS}
     FROM gate_cloud_operations o
     WHERE o.phone = $1
       AND o.entry_system_id = $2
       AND ($3::uuid IS NULL OR o.operation_id <> $3::uuid)
       AND o.status IN (
         'partial_apply',
         'verify_mismatch',
         'abandoned',
         'transmit_unknown',
         'transmit_pending',
         'transmitting',
         'verifying'
       )
       AND (
         NOT EXISTS (SELECT 1 FROM last_verified)
         OR (o.created_at, o.prepared_at, o.operation_id) >
            (SELECT lv.created_at, lv.prepared_at, lv.operation_id FROM last_verified lv)
       )`,
    [phoneDigits(phone), entrySystemId, options?.excludeOperationId ?? null],
  );
  return rows.some((row) => operationChangesTracker(mapOperationRow(row)));
}

const KNOWN_NO_TRACKER_STATUSES: Readonly<Record<string, true>> = {
  verify_mismatch: true,
  transmit_unknown: true,
  verifying: true,
  transmitting: true,
  transmit_pending: true,
};

/** The proven Tracker intent, and whether any earlier operation may have changed Tracker on the gate. */
async function queryProvenTrackerState(
  store: Store,
  phone: string,
  entrySystemId: string,
  options?: { excludeOperationId?: string },
): Promise<{ intent: TrackerIntent | null; hasDecidingRow: boolean }> {
  const rows = await all<OperationRow & { has_newer_verified: boolean }>(
    store,
    `SELECT ${OPERATION_COLUMNS},
            EXISTS (
              SELECT 1
              FROM gate_cloud_operations v
              WHERE v.phone = gate_cloud_operations.phone
                AND v.entry_system_id = $3
                AND v.status = 'verified'
                AND ($2::uuid IS NULL OR v.operation_id <> $2::uuid)
                AND (v.created_at, v.prepared_at, v.operation_id) >
                    (gate_cloud_operations.created_at, gate_cloud_operations.prepared_at, gate_cloud_operations.operation_id)
            ) AS has_newer_verified
     FROM gate_cloud_operations
     WHERE phone = $1
       AND ($2::uuid IS NULL OR operation_id <> $2::uuid)
       AND status IN (
         'transmit_pending',
         'transmitting',
         'verifying',
         'transmit_unknown',
         'verify_mismatch',
         'abandoned',
         'verified'
       )
       AND (
         entry_system_id <> $3
         OR status <> 'verified'
         OR (
           non_binary_intent <> '{}'::jsonb
           AND jsonb_typeof(non_binary_intent->'enabled') = 'boolean'
           AND jsonb_typeof(non_binary_intent->'tracker1') = 'boolean'
           AND jsonb_typeof(non_binary_intent->'tracker2') = 'boolean'
         )
       )
     ORDER BY created_at DESC, prepared_at DESC, operation_id DESC`,
    [phoneDigits(phone), options?.excludeOperationId ?? null, entrySystemId],
  );
  for (const raw of rows) {
    const op = mapOperationRow(raw);
    const closedCleanMismatch =
      raw.has_newer_verified &&
      op.entrySystemId === entrySystemId &&
      op.status === 'verify_mismatch' &&
      op.nonBinaryIntent === null &&
      op.beforeChainTracker === null &&
      op.stepPlan.length === 0;
    const knownNoTrackerMismatch =
      op.entrySystemId === entrySystemId &&
      KNOWN_NO_TRACKER_STATUSES[op.status] === true &&
      op.beforeChainTracker !== null &&
      !operationChangesTracker(op) &&
      !(await unfinishedChainChangesTracker(store, phone, entrySystemId, {
        excludeOperationId: op.operationId,
      }));
    if (closedCleanMismatch || knownNoTrackerMismatch) {
      continue;
    }
    if (op.status !== 'verified' || op.entrySystemId !== entrySystemId) {
      return { intent: null, hasDecidingRow: true };
    }
    return { intent: op.nonBinaryIntent, hasDecidingRow: true };
  }
  return { intent: null, hasDecidingRow: false };
}

/**
 * Returns the Tracker intent currently proven on the gate for `phone` when bound to
 * `entrySystemId`, or `null` if unproven. Finds the newest operation that may have
 * reached the gate across all bindings of `phone` (including `transmit_pending`), skipping only
 * `verified` sends on `entrySystemId` that left Tracker as found (`non_binary_intent = {}`),
 * and returns the intent only when that newest deciding row is `verified` on `entrySystemId`.
 */
export async function getProvenTrackerIntent(
  store: Store,
  phone: string,
  entrySystemId: string,
  options?: { excludeOperationId?: string },
): Promise<TrackerIntent | null> {
  return (await queryProvenTrackerState(store, phone, entrySystemId, options)).intent;
}

/**
 * Computes `nonBinaryPending`:
 * true when an unfinished operation needs Tracker repair (`trackerRepairPending`),
 * or when `savedTracker` is non-null and either differs from a known `lastVerifiedTracker`
 * or (with no verified intent) `trackerUnsent` is set, `savedTracker.enabled` is true,
 * or an earlier operation left Tracker unproven (`hasTrackerHistory`).
 */
export function computeNonBinaryPending(
  savedTracker: TrackerIntent | null,
  lastVerifiedTracker: TrackerIntent | null,
  options: {
    overlayEnabled: boolean;
    supportsTracker: boolean;
    hasTrackerHistory?: boolean;
    trackerUnsent?: boolean;
    trackerRepairPending?: boolean;
  },
): boolean {
  if (!options.overlayEnabled || !options.supportsTracker) return false;
  if (options.trackerRepairPending) return true;
  if (savedTracker === null) return false;
  if (lastVerifiedTracker !== null) {
    return !sameTrackerIntent(savedTracker, lastVerifiedTracker);
  }
  return (
    Boolean(options.trackerUnsent) || savedTracker.enabled || Boolean(options.hasTrackerHistory)
  );
}

/**
 * Loads `portalReconcilePending`, `nonBinaryPending`, and pending repair metadata
 * for the current `(phone, entrySystemId)` binding.
 */
export async function getCloudPendingSendState(
  store: Store,
  phone: string,
  entrySystemId: string,
  options: {
    overlayEnabled: boolean;
    supportsTracker: boolean;
    savedTracker: TrackerIntent | null;
    trackerUnsent?: boolean;
    includeTransmitUnknown?: boolean;
  },
): Promise<CloudPendingSendState> {
  // Sequential queries: callers run this inside a single-connection REPEATABLE READ transaction.
  const latestWriter = await getLatestWriterOperation(store, phone, entrySystemId, {
    includeTransmitUnknown: options.includeTransmitUnknown,
  });
  const proven = await queryProvenTrackerState(store, phone, entrySystemId);
  const lastVerifiedTracker = proven.intent;
  const unfinished =
    latestWriter !== null && latestWriter.status !== 'verified' ? latestWriter : null;
  const portalReconcilePending = unfinished !== null;
  const repairTrackerTarget = unfinished
    ? (lastVerifiedTracker ?? unfinished.beforeChainTracker)
    : null;
  const target = options.savedTracker ?? repairTrackerTarget;
  const trackerRepairPending =
    unfinished !== null &&
    (computeToggledTrackerRanges(unfinished.stepPlan).length > 0 ||
      (unfinished.nonBinaryIntent !== null &&
        !sameTrackerIntent(unfinished.nonBinaryIntent, target)));
  const nonBinaryPending = computeNonBinaryPending(options.savedTracker, lastVerifiedTracker, {
    ...options,
    hasTrackerHistory: proven.hasDecidingRow,
    trackerRepairPending,
  });
  return {
    latestWriter,
    portalReconcilePending,
    lastVerifiedTracker,
    nonBinaryPending,
    pendingRepairOperationId: unfinished ? unfinished.operationId : null,
    repairTrackerTarget,
  };
}

async function transitionWithError(
  store: Store,
  operationId: string,
  expectedStatuses: readonly CloudOperationStatus[],
  nextStatus: CloudOperationStatus,
  errorCode: string,
  errorDetail?: Record<string, unknown> | null,
): Promise<CloudOperationRecord> {
  const row = await one<OperationRow>(
    store,
    `UPDATE gate_cloud_operations
     SET status = $3,
         error_code = $4,
         error_detail = $5::jsonb,
         updated_at = now()
     WHERE operation_id = $1 AND status = ANY($2::text[])
     RETURNING ${OPERATION_COLUMNS}`,
    [
      operationId,
      [...expectedStatuses],
      nextStatus,
      errorCode,
      errorDetail ? JSON.stringify(errorDetail) : null,
    ],
  );
  if (!row) {
    return throwTransitionError(store, operationId, expectedStatuses);
  }
  return mapOperationRow(row);
}

function settleZeroWrite(
  store: Store,
  operationId: string,
  expectedStatus: 'applying' | 'transmit_pending',
  phase: OperationPhase,
  errorCode: string | null | undefined,
  defaultFailedCode: string,
  errorDetail: Record<string, unknown>,
  evidenceComplete: boolean,
  retireTrackerZeroSent?: (tx: Store, attemptId: string) => Promise<void>,
): Promise<CloudOperationRecord> {
  if (phase === 'failed') {
    const nextStatus = errorCode === 'CLOUD_STATE_CONFLICT' ? 'conflict' : 'failed';
    return transitionZeroWrite(
      store,
      operationId,
      expectedStatus,
      nextStatus,
      errorCode ?? defaultFailedCode,
      errorDetail,
      evidenceComplete,
      retireTrackerZeroSent,
    );
  }
  return transitionZeroWrite(
    store,
    operationId,
    expectedStatus,
    'cancelled',
    errorCode ?? (phase === 'cancelled' ? 'OPERATION_CANCELLED' : 'OPERATION_INTERRUPTED'),
    errorDetail,
    evidenceComplete,
    retireTrackerZeroSent,
  );
}

async function transitionZeroWrite(
  store: Store,
  operationId: string,
  expectedStatus: 'applying' | 'transmit_pending',
  nextStatus: 'conflict' | 'failed' | 'cancelled',
  errorCode: string,
  errorDetail?: Record<string, unknown> | null,
  evidenceComplete = false,
  retireTrackerZeroSent?: (tx: Store, attemptId: string) => Promise<void>,
): Promise<CloudOperationRecord> {
  return transaction(store, async (tx) => {
    await lockGateForOperation(tx, operationId);
    const row = await one<OperationRow>(
      tx,
      `UPDATE gate_cloud_operations
       SET status = $3,
           evidence_complete = $6,
           error_code = $4,
           error_detail = $5::jsonb,
           updated_at = now()
       WHERE operation_id = $1
         AND status = $2
         AND jsonb_array_length(applied_steps) = 0
       RETURNING ${OPERATION_COLUMNS}`,
      [
        operationId,
        expectedStatus,
        nextStatus,
        errorCode,
        errorDetail ? JSON.stringify(errorDetail) : null,
        evidenceComplete,
      ],
    );
    if (!row) {
      return throwTransitionError(tx, operationId, [expectedStatus], 'applied_steps must be empty');
    }
    if (retireTrackerZeroSent) {
      await retireTrackerZeroSent(tx, operationId);
    }
    return mapOperationRow(row);
  });
}
