/**
 * @module src/transports/dk-cloud
 *
 * Composed DK Cloud SOAP-overlay transport (`DkCloudOverlayTransport`) implementing the
 * durable async staged send lifecycle (§2.1):
 * `preflight -> applying (frozen intent + snapshot TX) -> post-apply verification ->
 * transmit_pending -> transmitting -> verifying -> single-TX settlement or hold mode`.
 *
 * Any non-202 command response or lost/ambiguous status resolves through `resolveCommand()`,
 * and both live sends and recovery persist transitions through `settleFromEvidence()`.
 * Pulls, transactions, and live relays delegate directly to the inner SOAP transport.
 * DK Cloud never falls back to a SOAP Send.
 */
import crypto from 'node:crypto';
import { addEvent } from '../audit.ts';
import { decodeGateSettings } from '../gate-settings.ts';
import { blankSecurityLevel, type BoardBuffers } from '../residents-edit.ts';
import {
  carryNotes,
  checkPortalConflicts,
  cloudPortalSendBlockers,
  cloudSendBlockers,
  collectCloudDormancyNotes,
  expectedPortalAfter,
  mergeCardNotes,
  nextBeforeChainTracker,
  ownersNeedingCardNotes,
  ownersWithKnownCardNotes,
  planCloudSteps,
  resolveTrackerTarget,
  verifyCloudSend,
  verifyPostApplyIntent,
  type PendingReplay,
  type VerifyCloudSendResult,
} from '../cloud-codec.ts';
import {
  CloudOperationConflictError,
  CloudOperationStateError,
  beginApplying,
  createPreflightOperation,
  extendOperationFence,
  getActiveGateOperation,
  getCloudOperation,
  getCloudPendingSendState,
  getCloudSnapshotByOperation,
  getUnresolvedGateTransmission,
  loadOperationFiles,
  markPreflightConflict,
  markTransmitUnknown,
  markVerifying,
  settleFromEvidence,
  settleVerified,
  settleVerifyMismatch,
  type CloudEvidence,
  type CloudOperationRecord,
} from '../cloud-operations.ts';
import {
  CloudSidecarError,
  CloudSidecarLostStateError,
  type CloudSidecarClient,
  type OperationCardNotesResponse,
} from '../cloud-sidecar-client.ts';
import { createCloudOperationSession, type CloudOperationSession } from './dk-cloud-session.ts';
import {
  PORTAL_LABELS,
  portalTrackerOf,
  projectBoardToCloudState,
  sameTrackerIntent,
  trackerIntentFromPrefs,
  type PortalVocabulary,
  type TrackerIntent,
} from '../cloud-state.ts';
import { getPrefs, setPrefs } from '../prefs.ts';
import type {
  AppliedStepRecord,
  CarriedNotes,
  OperationPhase,
  PortalContent,
  SidecarOperationState,
} from '../cloud-wire.ts';
import {
  DEFAULT_CLOUD_LEASE_FENCE_MARGIN_MS,
  computeCloudPhaseDeadlines,
  computeLeaseGrantWindow,
  type CloudWebConfig,
} from '../config.ts';
import { isDbError, markDbError, type Store } from '../db.ts';
import type { WorkingState } from '../gate-state.ts';
import { logger, redactSecretText } from '../logging.ts';
import type {
  AreaCodeMode,
  BoardFiles,
  CloudConflictItem,
  CloudRecoveryAction,
  DormantNote,
  GateCapabilities,
  GatePrefs,
  JobErrorCode,
  SendBlocker,
} from '../types.ts';
import type { GateTransport, PushOptions, PushResult, TransportGate } from './index.ts';
import { lockKeyOf, wirePhoneOf } from './index.ts';
import { scrubLinkTargets } from './node-stream.ts';

const DEFAULT_POLL_INTERVAL_MS = 500;
const TRANSMIT_WAIT_HEARTBEAT_MS = 30_000;
const MAX_TRANSMIT_LOG_LINES = 100;
const MAX_TRANSMIT_LOG_LINE_CHARS = 300;
/** Plain-English guidance appended to every unknown-outcome DK Cloud send error. */
export const UNKNOWN_OUTCOME_ADVICE =
  'Pull residents shows what the gate holds. A later send reads the gate first.';
const TRANSMIT_NO_ROW_UNKNOWN_MSG = `DoorKing accepted the send, but the result is unknown (no final log entry arrived in time). ${UNKNOWN_OUTCOME_ADVICE}`;
const TRANSMIT_RUNNING_UNKNOWN_MSG = `DoorKing accepted the send, but the result is unknown (DoorKing did not finish in time). ${UNKNOWN_OUTCOME_ADVICE}`;
const CONNECTION_FAILURE_RE = /Failure\s*\(\s*Connection\s*\)/i;
const PULL_CONNECTION_FAILURE_RE =
  /Failure\s*\(\s*Connection\s*\)|could not connect|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ECONNRESET|timed out|is not open/i;

/** Returns `true` when an error looks like a connection or transport reachability failure. */
export function isConnectionFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : '';
  return PULL_CONNECTION_FAILURE_RE.test(`${code} ${msg}`);
}

function hasAcceptanceEvidence(
  state: Pick<SidecarOperationState, 'sendReceiptId' | 'dataCommSessionId'> | null | undefined,
): boolean {
  return (
    state !== null &&
    state !== undefined &&
    (state.sendReceiptId !== null || state.dataCommSessionId !== null)
  );
}

function boundLogLine(raw: string): string {
  const safe = redactSecretText(raw.trim());
  return safe.length > MAX_TRANSMIT_LOG_LINE_CHARS
    ? safe.slice(0, MAX_TRANSMIT_LOG_LINE_CHARS)
    : safe;
}

function isSessionLogNumber(raw: string): boolean {
  return (
    raw.length > 0 &&
    raw.length <= 18 &&
    /^[\d-]+$/.test(raw) &&
    !raw.startsWith('-') &&
    !raw.endsWith('-') &&
    !raw.includes('--')
  );
}

function lastTextLine(raw: string | null | undefined): string {
  if (!raw) return '';
  const lines = raw
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return boundLogLine(lines.at(-1) ?? '');
}

/** Reports new DoorKing SessionLog lines (redacted, bounded, deduplicated) and waiting heartbeats. */
function createTransmitProgressReporter(
  onStatus: ((line: string) => void) | undefined,
  now: () => number,
): (state: SidecarOperationState) => void {
  if (!onStatus) return () => {};
  const seenLines = new Set<string>();
  let emittedLines = 0;
  let overflowNoted = false;
  let waitStartedAt: number | null = null;
  let lastHeartbeatAt: number | null = null;
  let matchedStartedAt: number | null = null;
  let matchedHeartbeatAt: number | null = null;
  let hasSessionText = false;

  return (state) => {
    const accepted = hasAcceptanceEvidence(state);
    if ((accepted || state.sendTriggered) && state.dataCommSessionId === null) {
      const ts = now();
      if (waitStartedAt === null) {
        waitStartedAt = ts;
        lastHeartbeatAt = ts;
        onStatus(
          accepted
            ? 'DoorKing accepted the send. Waiting for DoorKing log…'
            : 'Send was started; DoorKing has not confirmed it yet. Waiting for DoorKing log…',
        );
      } else if (lastHeartbeatAt !== null && ts - lastHeartbeatAt >= TRANSMIT_WAIT_HEARTBEAT_MS) {
        lastHeartbeatAt = ts;
        const elapsedSec = Math.round((ts - waitStartedAt) / 1000);
        onStatus(`Still waiting for DoorKing (${elapsedSec} s)`);
      }
      return;
    }

    if (state.dataCommSessionId !== null && !hasSessionText) {
      if (!state.sessionLog || state.sessionLog.trim() === '') {
        if (state.terminalStatus !== null) return;
        const ts = now();
        if (matchedStartedAt === null) {
          matchedStartedAt = ts;
          matchedHeartbeatAt = ts;
          const safeSessionId = state.dataCommSessionId.trim();
          onStatus(
            isSessionLogNumber(safeSessionId)
              ? `DoorKing is sending the data to the gate (session ${safeSessionId}).`
              : 'DoorKing is sending the data to the gate.',
          );
        } else if (
          matchedHeartbeatAt !== null &&
          ts - matchedHeartbeatAt >= TRANSMIT_WAIT_HEARTBEAT_MS
        ) {
          matchedHeartbeatAt = ts;
          const elapsedSec = Math.round((ts - matchedStartedAt) / 1000);
          onStatus(`DoorKing is still sending (${elapsedSec} s).`);
        }
        return;
      }
      hasSessionText = true;
    }

    if (!state.sessionLog) return;
    const lines = state.sessionLog.split(/\r\n|\r|\n/);
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (trimmed === '' || seenLines.has(trimmed)) continue;
      if (emittedLines >= MAX_TRANSMIT_LOG_LINES) {
        if (!overflowNoted) {
          overflowNoted = true;
          onStatus('… (further DoorKing log lines omitted)');
        }
        return;
      }
      seenLines.add(trimmed);
      emittedLines += 1;
      onStatus(boundLogLine(trimmed));
    }
  };
}

/** Marks genuine database failures while leaving logical state mismatches unmarked. */
async function runDb<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof CloudOperationStateError) throw err;
    throw markDbError(err);
  }
}

/** True when an error from a session call came from DB/state persistence rather than HTTP. */
function isSessionFatalError(err: unknown): boolean {
  return isDbError(err) || err instanceof CloudOperationStateError;
}

const CONFLICT_KINDS: Record<CloudConflictItem['kind'], true> = {
  resident: true,
  vendor: true,
  card: true,
  setting: true,
  schedule: true,
};

const ALLOWED_ERROR_CODES: Record<JobErrorCode, true> = {
  BOARD_CHANGED_OUT_OF_BAND: true,
  LOCAL_RELAY_UNCONFIRMED: true,
  CLOUD_STATE_CONFLICT: true,
  CLOUD_PARTIAL_APPLY: true,
  CLOUD_TRANSMIT_UNKNOWN: true,
};

type CommandKind = 'preflight' | 'apply' | 'transmit';

const PREVIOUS_PHASE: Record<CommandKind, OperationPhase | null> = {
  preflight: null,
  apply: 'preflight_ready',
  transmit: 'applied',
};

const TARGET_PHASES: Record<CommandKind, Partial<Record<OperationPhase, true>>> = {
  preflight: { preflight_ready: true, failed: true, cancelled: true },
  apply: { applied: true, failed: true, cancelled: true },
  transmit: { transmit_complete: true, failed: true, cancelled: true },
};

/** Typed error surfaced by DK Cloud sends and recovery with allowlisted code, recovery, and sanitized conflicts. */
export class DkCloudOperationError extends Error {
  readonly code: JobErrorCode | 'CLOUD_WEB_UNAVAILABLE';
  readonly status: number;
  readonly recovery?: CloudRecoveryAction;
  readonly conflicts?: CloudConflictItem[];
  readonly adminMessage?: string;
  readonly adminConflicts?: CloudConflictItem[];
  readonly operationId?: string;
  readonly accountFenceUntil?: Date;

  constructor(
    code: JobErrorCode | 'CLOUD_WEB_UNAVAILABLE',
    message: string,
    options: {
      status?: number;
      recovery?: CloudRecoveryAction;
      conflicts?: CloudConflictItem[];
      adminMessage?: string;
      adminConflicts?: CloudConflictItem[];
      operationId?: string;
      accountFenceUntil?: Date;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = code;
    this.status = options.status ?? (code === 'CLOUD_WEB_UNAVAILABLE' ? 503 : 409);
    this.recovery = options.recovery;
    this.conflicts = options.conflicts ? sanitizeConflicts(options.conflicts) : undefined;
    this.adminMessage = options.adminMessage;
    this.adminConflicts = options.adminConflicts
      ? sanitizeConflicts(options.adminConflicts)
      : undefined;
    this.operationId = options.operationId;
    this.accountFenceUntil = options.accountFenceUntil;
  }
}

function isConfirmedStoppedBeforeSend(op: CloudOperationRecord | null): boolean {
  if (!op) return false;
  // Preflight cancellations (including lost contact) cannot write to the portal; only confirmed
  // terminal non-partial outcomes with zero applied steps and no transmit prove zero writes.
  return (
    (op.status === 'failed' || op.status === 'cancelled' || op.status === 'conflict') &&
    op.appliedSteps.length === 0 &&
    !op.transmitCompleted
  );
}

function attachStoppedBeforeSend(err: unknown, stopped: boolean): void {
  if (typeof err === 'object' && err !== null) {
    Object.assign(err, { stoppedBeforeSend: stopped });
  }
}

/** Shape returned by `gate-cache.ts`'s `prepareSend()`, injected so `src/transports/**` never imports `gate-cache.ts`. */
export interface PreparedSendFiles {
  files: BoardFiles;
  maps: BoardFiles;
  changedBlocks: Record<string, number[]>;
  mode: AreaCodeMode | null;
  storedFiles: BoardFiles;
  storedBaseFiles: BoardFiles;
  baseMode: AreaCodeMode | null;
  intendedFiles?: BoardFiles;
  maskedRelays?: (1 | 2)[];
}

/** Callback wrapping `gate-cache.ts`'s `prepareSend()`. */
export type PrepareSendFn = (
  store: Store,
  phone: string,
  toSend?: (
    name: string,
    bytes: Buffer,
    copy: 'base' | 'working',
    mode: AreaCodeMode | null,
  ) => Buffer,
  options?: { allowUnedited?: boolean },
) => Promise<PreparedSendFiles>;

/** Callback wrapping `adapter.directory.decodeWorking()`. */
export type DecodeWorkingFn = (files: BoardFiles, mode: AreaCodeMode | null) => WorkingState;

/** Dependencies required to execute staged DK Cloud overlay sends. */
export interface DkCloudTransportDeps {
  config: CloudWebConfig;
  store: Store;
  client: CloudSidecarClient | null;
  /** Decodes family board files into plain `WorkingState` (injected from the family adapter). */
  decodeWorking: DecodeWorkingFn;
  /** Optional portal label vocabulary override (defaults to `PORTAL_LABELS`; any `null` label refuses sends that need it). */
  vocab?: PortalVocabulary;
  /** Polling cadence for async sidecar operations (default 500 ms; tests shorten this). */
  pollIntervalMs?: number;
  /** Clock seam for deterministic deadline tests. */
  now?: () => number;
}

/** DK Cloud metadata computed during `planSend` and consumed by preview/diffHash/push. */
export interface CloudSendMeta {
  entrySystemId: string;
  portalReconcilePending: boolean;
  nonBinaryPending: boolean;
  pendingRepairOperationId: string | null;
  latestWriterStatus: string | null;
  lastVerifiedTracker: TrackerIntent | null;
  savedTracker: TrackerIntent | null;
  repairTrackerTarget?: TrackerIntent | null;
  checkGateFirst?: boolean;
  accountFenceUntil?: string;
  clockWarning: boolean;
  capabilities?: GateCapabilities;
}

/** Plan returned by `GateTransport.planSend()`. */
export interface TransportSendPlan extends PreparedSendFiles {
  /** Timestamp captured before reading board files; used for reroll sync cutoff. */
  preparedAt: Date;
  sendBlockers: SendBlocker[];
  cloud?: CloudSendMeta;
}

/** Inputs passed to `GateTransport.planSend()`. */
export interface TransportPlanSendContext {
  store: Store;
  phone: string;
  caps: GateCapabilities;
  prefs: GatePrefs;
  preview?: boolean;
  /** Optional pre-read timestamp captured before reading working-copy files. */
  preparedAt?: Date;
  /** Injected `gate-cache.ts` `prepareSend` so transports stay below the cache layer. */
  prepareSend: PrepareSendFn;
  /** Injected `adapter.directory.decodeWorking` so transports stay below the family registry. */
  decodeWorking: DecodeWorkingFn;
}

/** Formats an account fence expiration in the server's local time form for refusal messages. */
export function formatFenceRetryTime(until: Date | string): string {
  const date = until instanceof Date ? until : new Date(until);
  if (Number.isNaN(date.getTime())) return 'the active operation ends';
  return date.toLocaleString('en-US');
}

/** Outcome of comparing a pulled board against an operation's prepared board and stored base. */
export type PulledBoardMatch =
  | { kind: 'matches_working'; verify: VerifyCloudSendResult }
  | { kind: 'matches_base' }
  | { kind: 'matches_current_base' }
  | { kind: 'third_state'; reason?: string; conflicts: CloudConflictItem[] };

function hasBoardTriad(files: BoardFiles): boolean {
  return (
    Buffer.isBuffer(files['names.bin']) &&
    Buffer.isBuffer(files['phone.bin']) &&
    Buffer.isBuffer(files['cards.bin'])
  );
}

/** Formats sanitized conflict entries into a short plain-English summary. */
export function formatBoardDiffSummary(conflicts: readonly CloudConflictItem[]): string {
  if (conflicts.length === 0) return 'board contents differ';
  const shown = conflicts.slice(0, 5).map((item) => {
    const code = item.directoryCode?.trim();
    const subject = code ? `${item.kind} ${code}` : item.kind;
    return item.fields.length > 0 ? `${subject} (${item.fields.join(', ')})` : subject;
  });
  const more = conflicts.length > 5 ? `, and ${conflicts.length - 5} more` : '';
  return `${shown.join('; ')}${more}`;
}

/**
 * Classifies a pulled board against an operation's prepared working board, stored pre-send base,
 * and (optionally) the current stored base. Uses `verifyCloudSend` so only download stamps and
 * non-board-managed fields are ignored.
 */
export function classifyPulledBoard(input: {
  pulledFiles: BoardFiles;
  workingFiles?: BoardFiles | null;
  workingMode?: AreaCodeMode | null;
  baseFiles?: BoardFiles | null;
  baseMode?: AreaCodeMode | null;
  currentBaseFiles?: BoardFiles | null;
  currentBaseMode?: AreaCodeMode | null;
  decodeWorking: DecodeWorkingFn;
  modeEvidence: (files: BoardFiles) => AreaCodeMode | null;
  checkRoundTrip: (files: BoardFiles, mode: AreaCodeMode) => { ok: boolean; problems: unknown[] };
}): PulledBoardMatch {
  const verifyAgainst = (expectedFiles: BoardFiles, expectedMode: AreaCodeMode) =>
    verifyCloudSend({
      pulledFiles: input.pulledFiles,
      frozenWorkingFiles: expectedFiles,
      frozenWorkingMode: expectedMode,
      decodeWorking: input.decodeWorking,
      modeEvidence: input.modeEvidence,
      checkRoundTrip: input.checkRoundTrip,
    });
  let workingCheck: VerifyCloudSendResult | null = null;
  if (
    input.workingFiles &&
    hasBoardTriad(input.workingFiles) &&
    input.workingMode !== null &&
    input.workingMode !== undefined
  ) {
    workingCheck = verifyAgainst(input.workingFiles, input.workingMode);
    if (workingCheck.ok) {
      return { kind: 'matches_working', verify: workingCheck };
    }
  }
  let baseCheck: VerifyCloudSendResult | null = null;
  if (
    input.baseFiles &&
    hasBoardTriad(input.baseFiles) &&
    input.baseMode !== null &&
    input.baseMode !== undefined
  ) {
    baseCheck = verifyAgainst(input.baseFiles, input.baseMode);
    if (baseCheck.ok) {
      return { kind: 'matches_base' };
    }
  }
  if (
    input.currentBaseFiles &&
    hasBoardTriad(input.currentBaseFiles) &&
    input.currentBaseMode !== null &&
    input.currentBaseMode !== undefined
  ) {
    if (verifyAgainst(input.currentBaseFiles, input.currentBaseMode).ok) {
      return { kind: 'matches_current_base' };
    }
  }
  const fallback = baseCheck ?? workingCheck;
  return {
    kind: 'third_state',
    reason: fallback?.reason,
    conflicts: sanitizeConflicts(fallback?.conflicts ?? []),
  };
}

/** Sanitizes conflict items to `{ kind, directoryCode?, fields }` only (never portal IDs, values, or notes). */
export function sanitizeConflicts(raw: unknown): CloudConflictItem[] {
  if (!Array.isArray(raw)) return [];
  const out: CloudConflictItem[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const kind = rec.kind;
    if (typeof kind !== 'string' || !Object.hasOwn(CONFLICT_KINDS, kind)) {
      continue;
    }
    const fields = Array.isArray(rec.fields)
      ? rec.fields.filter((f): f is string => typeof f === 'string' && f.length > 0)
      : [];
    const entry: CloudConflictItem = {
      kind: kind as CloudConflictItem['kind'],
      fields,
    };
    if (typeof rec.directoryCode === 'string') {
      entry.directoryCode = rec.directoryCode;
    }
    out.push(entry);
  }
  return out;
}

/** Returns `true` if `code` is an allowlisted `JobErrorCode`. */
export function isAllowedJobErrorCode(code: unknown): code is JobErrorCode {
  return typeof code === 'string' && Object.hasOwn(ALLOWED_ERROR_CODES, code);
}

function toBoardBuffers(files: BoardFiles, mode: AreaCodeMode | null): BoardBuffers {
  const names = files['names.bin'];
  const phone = files['phone.bin'];
  const cards = files['cards.bin'];
  if (!names || !phone || !cards) {
    throw new Error('DK Cloud send requires names.bin, phone.bin, and cards.bin');
  }
  return { names, phone, cards, areaCodeMode: mode };
}

function trackerPrefs(intent: TrackerIntent | null): GatePrefs | null {
  return intent ? { tracker: { ...intent } } : null;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  timer.unref();
  return promise;
}

type PollResult =
  | { kind: 'reached'; state: SidecarOperationState }
  | { kind: 'lost_404' }
  | { kind: 'unreachable_past_fence'; lastError: unknown }
  | { kind: 'past_fence'; lastState: SidecarOperationState | null };

async function pollOperation(
  session: CloudOperationSession,
  targetPhases: Partial<Record<OperationPhase, true>>,
  fenceUntil: Date,
  options: {
    pollIntervalMs: number;
    now: () => number;
    getFenceMs?: () => number;
    ignoreStateError?: boolean;
    onRenewLeaseIfLow?: (state: SidecarOperationState) => Promise<void>;
    onState?: (state: SidecarOperationState) => void;
  },
): Promise<PollResult> {
  const currentFenceMs = () => options.getFenceMs?.() ?? fenceUntil.getTime();
  for (;;) {
    let state: SidecarOperationState;
    try {
      state = await session.get({ ignoreStateError: options.ignoreStateError });
    } catch (err) {
      if (isSessionFatalError(err)) throw err;
      if (err instanceof CloudSidecarLostStateError) {
        return { kind: 'lost_404' };
      }
      // Never grant more time when the sidecar stops answering; stop at the stored fence.
      if (options.now() >= currentFenceMs()) {
        return { kind: 'unreachable_past_fence', lastError: err };
      }
      await sleep(options.pollIntervalMs);
      continue;
    }
    options.onState?.(state);
    if (session.sawStateConflict()) {
      return { kind: 'reached', state };
    }
    if (Object.hasOwn(targetPhases, state.phase)) {
      return { kind: 'reached', state };
    }
    if (options.now() >= currentFenceMs()) {
      return { kind: 'past_fence', lastState: state };
    }
    // Check expiry BEFORE renewing so a grant that already elapsed is never extended.
    if (options.onRenewLeaseIfLow) {
      try {
        await options.onRenewLeaseIfLow(state);
      } catch (err) {
        if (err instanceof CloudSidecarLostStateError) {
          return { kind: 'lost_404' };
        }
        throw err;
      }
    }
    await sleep(options.pollIntervalMs);
  }
}

type ResolveOutcome =
  | { kind: 'pending'; state: SidecarOperationState | null }
  | { kind: 'evidence'; evidence: CloudEvidence; state: SidecarOperationState | null };

type CancelOutcome =
  { kind: 'retry' } | { kind: 'outcome'; outcome: Extract<ResolveOutcome, { kind: 'evidence' }> };

function commandErrorInfo(
  err: unknown,
): { code: string; detail?: Record<string, unknown> } | undefined {
  if (!(err instanceof CloudSidecarError)) return undefined;
  return {
    code: err.code,
    ...(err.details ? { detail: err.details } : {}),
  };
}

function authoritativeEvidence(
  phase: OperationPhase,
  session: CloudOperationSession,
  state: SidecarOperationState | null,
  overrideError?: { code: string; detail?: Record<string, unknown> },
  overrideSendTriggered?: boolean,
): CloudEvidence {
  const snap = session.snapshot();
  return {
    kind: 'authoritative',
    phase,
    appliedSteps: snap.steps,
    sendTriggered: overrideSendTriggered ?? state?.sendTriggered,
    applyCompleted: snap.applyCompletedObserved,
    dataCommSessionId: state?.dataCommSessionId ?? null,
    errorCode: overrideError?.code ?? state?.error?.code ?? null,
    errorDetail: overrideError?.detail ?? state?.error?.details ?? null,
  };
}

function lostOutcome(
  command: CommandKind,
  reason: 'sidecar_lost' | 'sidecar_unreachable' | 'fence_expired',
  appliedSteps: AppliedStepRecord[],
  state: SidecarOperationState | null,
): Extract<ResolveOutcome, { kind: 'evidence' }> {
  return {
    kind: 'evidence',
    state,
    evidence: {
      kind: 'lost',
      reason,
      appliedSteps,
      errorCode:
        command === 'preflight'
          ? reason === 'sidecar_lost'
            ? 'OPERATION_LOST'
            : 'SIDECAR_UNREACHABLE'
          : undefined,
    },
  };
}

async function tryCancelForEvidence(
  session: CloudOperationSession,
  command: CommandKind,
  state: SidecarOperationState | null,
  overrideError?: { code: string; detail?: Record<string, unknown> },
  overrideSendTriggered?: boolean,
  ignoreStateError?: boolean,
): Promise<CancelOutcome> {
  try {
    await session.cancel({ ignoreStateError });
    const evidence = authoritativeEvidence(
      'cancelled',
      session,
      state,
      overrideError,
      overrideSendTriggered,
    );
    return {
      kind: 'outcome',
      outcome: {
        kind: 'evidence',
        state: state ? { ...state, phase: 'cancelled' } : null,
        evidence,
      },
    };
  } catch (err) {
    if (isSessionFatalError(err)) throw err;
    const snap = session.snapshot();
    if (err instanceof CloudSidecarLostStateError) {
      return {
        kind: 'outcome',
        outcome: lostOutcome(command, 'sidecar_lost', snap.steps, state),
      };
    }
    if (err instanceof CloudSidecarError && err.statusCode === 409) {
      // 409 on cancel means the operation moved forward; GET again and attach.
      return { kind: 'retry' };
    }
    return {
      kind: 'outcome',
      outcome: lostOutcome(command, 'sidecar_unreachable', snap.steps, state),
    };
  }
}

/**
 * Single per-operation lease keeper owning the committed Postgres fence and the `grantUntil`
 * last reported by the sidecar across `preflight`, `card-notes`, and `apply`.
 */
interface OperationLeaseKeeper {
  committedFenceMs: () => number;
  setStatus: (status: 'preflight' | 'applying') => void;
  recordCommittedFence: (fenceMs: number) => number;
  recordReportedGrant: (grantUntil: number | null | undefined) => void;
  commitFence: (targetFenceMs: number) => Promise<number>;
  syncOnPoll: (reportedGrant?: number | null) => Promise<number>;
}

function createOperationLeaseKeeper(input: {
  store: Store;
  session: CloudOperationSession;
  initialStatus: 'preflight' | 'applying';
  initialFenceMs: number;
  grantWindow: { renewThresholdMs: number; grantDurationMs: number };
  now: () => number;
  signal?: AbortSignal;
}): OperationLeaseKeeper {
  const { store, session, grantWindow, now, signal } = input;
  const operationId = session.operationId;
  let status = input.initialStatus;
  let committedFenceMs = input.initialFenceMs;
  let reportedGrantMs: number | null = null;

  const commitFence = async (targetFenceMs: number): Promise<number> => {
    const extended = await runDb(() =>
      extendOperationFence(store, operationId, status, new Date(targetFenceMs)),
    );
    committedFenceMs = Math.max(committedFenceMs, extended.accountFenceUntil.getTime());
    return committedFenceMs;
  };

  const sendLease = async (grantMs: number): Promise<void> => {
    try {
      const renewed = await session.lease(grantMs, { signal });
      reportedGrantMs = renewed.grantUntil;
    } catch (err) {
      // Database/state errors from persisting /lease progress escape immediately.
      if (isSessionFatalError(err)) throw err;
      // 404 propagates so callers settle lost state like a GET 404.
      if (err instanceof CloudSidecarLostStateError) throw err;
      // Aborted claim stops renewal immediately so the operation exits through the normal cleanup.
      if (signal?.aborted) throw err;
      // Other /lease failures are retried on the next poll because reportedGrantMs stays low/behind.
    }
  };

  return {
    committedFenceMs: () => committedFenceMs,
    setStatus: (nextStatus) => {
      status = nextStatus;
    },
    recordCommittedFence: (fenceMs) => {
      committedFenceMs = Math.max(committedFenceMs, fenceMs);
      return committedFenceMs;
    },
    recordReportedGrant: (grantUntil) => {
      if (typeof grantUntil === 'number' && grantUntil > 0) {
        reportedGrantMs = grantUntil;
      }
    },
    commitFence,
    syncOnPoll: async (reportedGrant) => {
      if (typeof reportedGrant === 'number' && reportedGrant > 0) {
        reportedGrantMs = reportedGrant;
      }
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('Gate job lease was lost');
      }
      const currentNow = now();
      if (currentNow >= committedFenceMs) return committedFenceMs;
      // First settle an outstanding committed grant that still has at least the renew threshold left.
      if (
        reportedGrantMs !== null &&
        reportedGrantMs < committedFenceMs &&
        committedFenceMs - currentNow >= grantWindow.renewThresholdMs
      ) {
        await sendLease(committedFenceMs);
        return committedFenceMs;
      }
      const effectiveRemainingMs = (reportedGrantMs ?? committedFenceMs) - currentNow;
      if (effectiveRemainingMs < grantWindow.renewThresholdMs) {
        const targetGrantMs = currentNow + grantWindow.grantDurationMs;
        if (targetGrantMs > committedFenceMs) {
          await commitFence(targetGrantMs);
        }
        await sendLease(committedFenceMs);
      }
      return committedFenceMs;
    },
  };
}

/**
 * Single resolver for any lost, busy, or non-202 answer across `preflight`, `apply`, and
 * `transmit`. Keeps the durable fence held until authoritative evidence, proven lost state
 * (`404`), or `fenceUntil` expiry.
 */
async function resolveCommand(input: {
  session: CloudOperationSession | null;
  command: CommandKind;
  fenceUntil: Date;
  pollIntervalMs: number;
  now: () => number;
  waitUntilFence: boolean;
  ignoreStateError?: boolean;
  onRenewLeaseIfLow?: (fenceMs: number, state: SidecarOperationState) => Promise<number>;
  onState?: (state: SidecarOperationState) => void;
  commandError?: unknown;
  recordedSteps?: AppliedStepRecord[];
}): Promise<ResolveOutcome> {
  const { session, command, fenceUntil, pollIntervalMs, now, waitUntilFence, ignoreStateError } =
    input;
  const previousPhase = PREVIOUS_PHASE[command];
  const targetPhases = TARGET_PHASES[command];
  let fenceMs = fenceUntil.getTime();
  const currentSteps = () => session?.snapshot().steps ?? input.recordedSteps ?? [];
  let commandErrInfo = commandErrorInfo(input.commandError);
  let cancelConflictRetriesPastFence = 0;

  const renewIfLow = async (state: SidecarOperationState): Promise<void> => {
    if (!input.onRenewLeaseIfLow || now() >= fenceMs) return;
    const nextMs = await input.onRenewLeaseIfLow(fenceMs, state);
    fenceMs = Math.max(fenceMs, nextMs);
  };

  if (!session) {
    return now() >= fenceMs
      ? lostOutcome(command, 'sidecar_unreachable', currentSteps(), null)
      : { kind: 'pending', state: null };
  }

  for (;;) {
    // GET the operation (session merges and persists before returning).
    let state: SidecarOperationState;
    try {
      state = await session.get({ ignoreStateError });
    } catch (err) {
      if (isSessionFatalError(err)) throw err;
      if (err instanceof CloudSidecarLostStateError) {
        // 404 means lost state.
        return lostOutcome(command, 'sidecar_lost', currentSteps(), null);
      }
      if (now() >= fenceMs) {
        // Past stored fence, apply the §2.5.2 lost-state rule (never renew on silence).
        return lostOutcome(command, 'fence_expired', currentSteps(), null);
      }
      if (!waitUntilFence) return { kind: 'pending', state: null };
      await sleep(pollIntervalMs);
      continue;
    }

    input.onState?.(state);
    if (session.sawStateConflict()) {
      return { kind: 'pending', state };
    }

    const stillInPrevious = previousPhase !== null && state.phase === previousPhase;
    if (!stillInPrevious) {
      if (Object.hasOwn(targetPhases, state.phase)) {
        return {
          kind: 'evidence',
          state,
          evidence: authoritativeEvidence(state.phase, session, state),
        };
      }
      if (!waitUntilFence && now() < fenceMs) {
        return { kind: 'pending', state };
      }
      if (!waitUntilFence) {
        const shouldCancel = command !== 'transmit' || state.sendTriggered === false;
        if (!shouldCancel) return lostOutcome(command, 'fence_expired', currentSteps(), state);
        const cancelRes = await tryCancelForEvidence(
          session,
          command,
          state,
          undefined,
          command === 'transmit' ? false : undefined,
          ignoreStateError,
        );
        if (cancelRes.kind === 'retry' && cancelConflictRetriesPastFence < 1) {
          cancelConflictRetriesPastFence += 1;
          continue;
        }
        return cancelRes.kind === 'outcome'
          ? cancelRes.outcome
          : lostOutcome(command, 'fence_expired', currentSteps(), state);
      }
      // Operation moved past previous phase: attach, renew if grant is low, and keep polling.
      try {
        await renewIfLow(state);
      } catch (err) {
        if (err instanceof CloudSidecarLostStateError) {
          return lostOutcome(command, 'sidecar_lost', currentSteps(), null);
        }
        throw err;
      }
      const polled = await pollOperation(session, targetPhases, new Date(fenceMs), {
        pollIntervalMs,
        now,
        getFenceMs: () => fenceMs,
        ignoreStateError,
        onRenewLeaseIfLow: renewIfLow,
        onState: input.onState,
      });
      if (polled.kind === 'reached') {
        return {
          kind: 'evidence',
          state: polled.state,
          evidence: authoritativeEvidence(polled.state.phase, session, polled.state),
        };
      }
      if (polled.kind === 'lost_404') {
        return lostOutcome(command, 'sidecar_lost', currentSteps(), null);
      }
      const polledState = polled.kind === 'past_fence' ? polled.lastState : null;
      if (command !== 'transmit' || polledState?.sendTriggered === false) {
        const cancelRes = await tryCancelForEvidence(
          session,
          command,
          polledState,
          undefined,
          command === 'transmit' && polledState?.sendTriggered === false ? false : undefined,
          ignoreStateError,
        );
        if (cancelRes.kind === 'retry' && cancelConflictRetriesPastFence < 1) {
          cancelConflictRetriesPastFence += 1;
          continue;
        }
        if (cancelRes.kind === 'outcome') {
          return cancelRes.outcome;
        }
      }
      return lostOutcome(
        command,
        polled.kind === 'unreachable_past_fence' ? 'sidecar_unreachable' : 'fence_expired',
        currentSteps(),
        polledState,
      );
    }

    // Still in previous phase -> call /cancel (also blocks a late command).
    const cancelRes = await tryCancelForEvidence(
      session,
      command,
      state,
      commandErrInfo,
      command === 'transmit' ? false : undefined,
      ignoreStateError,
    );
    if (cancelRes.kind === 'retry') {
      // 409 on cancel -> GET again and attach.
      commandErrInfo = undefined;
      if (now() >= fenceMs) {
        if (cancelConflictRetriesPastFence >= 1) {
          return lostOutcome(command, 'fence_expired', currentSteps(), state);
        }
        cancelConflictRetriesPastFence += 1;
      }
      continue;
    }
    if (
      cancelRes.outcome.evidence.kind === 'lost' &&
      cancelRes.outcome.evidence.reason !== 'sidecar_lost' &&
      now() < fenceMs
    ) {
      if (!waitUntilFence) return { kind: 'pending', state };
      await sleep(pollIntervalMs);
      continue;
    }
    return cancelRes.outcome;
  }
}

type EndOperationResult =
  | { kind: 'pending'; operation: CloudOperationRecord | null }
  | { kind: 'settled'; operation: CloudOperationRecord; evidence: CloudEvidence };

/**
 * Single termination path for any operation that will send no further command.
 * Cancels the sidecar, waits until the sidecar confirms release, provably loses the operation
 * (`404`), or the database-returned `account_fence_until` passes, and only then settles the row.
 */
async function endOperationBeforeNextCommand(input: {
  store: Store;
  session: CloudOperationSession | null;
  operationId: string;
  expectedStatus: 'preflight' | 'applying' | 'transmit_pending' | 'transmitting';
  command: CommandKind;
  fenceUntil: Date;
  pollIntervalMs: number;
  now: () => number;
  waitUntilFence: boolean;
  recordedSteps?: AppliedStepRecord[];
  state?: SidecarOperationState | null;
  phase?: 'preflight_ready' | 'applied';
  /** Desired settlement evidence once cancel confirms release (preserves refusal/error details). */
  confirmedEvidence?: CloudEvidence;
  /** Preflight conflict to persist via `markPreflightConflict` once cancel confirms release. */
  preflightConflict?: { errorCode: string; errorDetail?: Record<string, unknown> };
  overrideError?: { code: string; detail?: Record<string, unknown> };
  /** Skip `/cancel` when the caller already proved `404` lost state from the sidecar. */
  alreadyLost?: boolean;
  /** Ignore `CloudOperationStateError` if another worker settled the row first (recovery). */
  ignoreStateError?: boolean;
  /** Invoked inside `settleZeroWrite` transaction when this operation proves zero portal writes. */
  retireTrackerZeroSent: ((tx: Store, attemptId: string) => Promise<void>) | undefined;
}): Promise<EndOperationResult> {
  const {
    store,
    session,
    operationId,
    expectedStatus,
    command,
    pollIntervalMs,
    now,
    waitUntilFence,
    phase,
    confirmedEvidence,
    preflightConflict,
    overrideError,
    ignoreStateError,
  } = input;
  const state = input.state ?? null;
  const fenceMs = input.fenceUntil.getTime();
  const currentSteps = () => session?.snapshot().steps ?? input.recordedSteps ?? [];

  const settle = async (evidence: CloudEvidence): Promise<EndOperationResult> => {
    // Steps and completion come strictly from the session; phase/error/trigger metadata stay separate.
    const baseEvidence =
      confirmedEvidence?.kind === 'authoritative' && evidence.kind === 'authoritative'
        ? { ...evidence, ...confirmedEvidence }
        : evidence;
    const finalEvidence = session ? session.mergeEvidence(baseEvidence) : baseEvidence;
    const completedObserved =
      session?.snapshot().applyCompletedObserved === true ||
      (finalEvidence.kind === 'authoritative' && finalEvidence.applyCompleted === true);
    try {
      if (
        preflightConflict &&
        expectedStatus === 'preflight' &&
        finalEvidence.kind === 'authoritative' &&
        finalEvidence.phase === 'cancelled'
      ) {
        const op = await runDb(() =>
          markPreflightConflict(
            store,
            operationId,
            preflightConflict.errorCode,
            preflightConflict.errorDetail,
          ),
        );
        return { kind: 'settled', operation: op, evidence: finalEvidence };
      }
      const op = await runDb(() =>
        settleFromEvidence(store, {
          operationId,
          expectedStatus,
          evidence: finalEvidence,
          ...(completedObserved ? { applyCompleted: true } : {}),
          ...(input.retireTrackerZeroSent
            ? { retireTrackerZeroSent: input.retireTrackerZeroSent }
            : {}),
        }),
      );
      return { kind: 'settled', operation: op, evidence: finalEvidence };
    } catch (err) {
      if (ignoreStateError && err instanceof CloudOperationStateError) {
        return {
          kind: 'pending',
          operation: await runDb(() => getCloudOperation(store, operationId)),
        };
      }
      throw err;
    }
  };

  if (input.alreadyLost) {
    return settle(lostOutcome(command, 'sidecar_lost', currentSteps(), state).evidence);
  }

  if (!session) {
    if (now() < fenceMs && !waitUntilFence) {
      return {
        kind: 'pending',
        operation: await runDb(() => getCloudOperation(store, operationId)),
      };
    }
    return settle(lostOutcome(command, 'sidecar_unreachable', currentSteps(), state).evidence);
  }

  for (;;) {
    const cancelRes = await tryCancelForEvidence(
      session,
      command,
      state,
      overrideError,
      undefined,
      ignoreStateError,
    );
    if (cancelRes.kind === 'outcome') {
      const cancelEvidence = cancelRes.outcome.evidence;
      if (
        cancelEvidence.kind === 'lost' &&
        cancelEvidence.reason === 'sidecar_unreachable' &&
        now() < fenceMs
      ) {
        if (!waitUntilFence) {
          return {
            kind: 'pending',
            operation: await runDb(() => getCloudOperation(store, operationId)),
          };
        }
        await sleep(pollIntervalMs);
        continue;
      }
      return settle(cancelEvidence);
    }

    // 409 on cancel: only session.get() sits inside the sidecar try so DB errors escape directly.
    let current: SidecarOperationState | undefined;
    try {
      current = await session.get({ ignoreStateError });
    } catch (err) {
      if (isSessionFatalError(err)) throw err;
      if (err instanceof CloudSidecarLostStateError) {
        return settle(lostOutcome(command, 'sidecar_lost', currentSteps(), state).evidence);
      }
    }
    if (current && (!phase || current.phase !== phase)) {
      const resolved = await resolveCommand({
        session,
        command,
        fenceUntil: new Date(fenceMs),
        pollIntervalMs,
        now,
        waitUntilFence,
        ignoreStateError,
      });
      if (resolved.kind === 'pending') {
        return {
          kind: 'pending',
          operation: await runDb(() => getCloudOperation(store, operationId)),
        };
      }
      return settle(resolved.evidence);
    }
    if (now() >= fenceMs) {
      return settle(lostOutcome(command, 'fence_expired', currentSteps(), state).evidence);
    }
    if (!waitUntilFence) {
      return {
        kind: 'pending',
        operation: await runDb(() => getCloudOperation(store, operationId)),
      };
    }
    await sleep(pollIntervalMs);
  }
}

type CardNotesReadOutcome =
  | { kind: 'done'; owners: NonNullable<OperationCardNotesResponse['owners']> }
  | { kind: 'failed'; settled: CloudOperationRecord; evidence: CloudEvidence; error: unknown };

/**
 * Runs async `card-notes` reading under the operation's shared {@link OperationLeaseKeeper}:
 * commits the DB fence before `POST /card-notes`, sends `grantUntil`, renews or re-sends
 * via `POST /lease` based on the sidecar's reported `grantUntil`, and stops at the stored fence if
 * polling stops hearing from the sidecar.
 */
async function readCardNotesAsync(input: {
  store: Store;
  session: CloudOperationSession;
  phase: 'preflight_ready' | 'applied';
  expectedStatus: 'preflight' | 'applying';
  owners: ReadonlyArray<{ tab: 'resident' | 'vendor'; directoryCode: string }>;
  ownerTimeoutMs: number;
  grantWindow: { renewThresholdMs: number; grantDurationMs: number };
  leaseKeeper: OperationLeaseKeeper;
  pollIntervalMs: number;
  now: () => number;
  onStatus?: (line: string) => void;
  signal?: AbortSignal;
  retireTrackerZeroSent: ((tx: Store, attemptId: string) => Promise<void>) | undefined;
}): Promise<CardNotesReadOutcome> {
  const {
    store,
    session,
    phase,
    expectedStatus,
    owners,
    ownerTimeoutMs,
    grantWindow: { grantDurationMs },
    leaseKeeper,
    pollIntervalMs,
    now,
    onStatus,
    signal,
  } = input;
  const operationId = session.operationId;
  const command: CommandKind = expectedStatus === 'preflight' ? 'preflight' : 'apply';
  const fenceMs = await leaseKeeper.commitFence(now() + grantDurationMs);

  const failAndEnd = async (
    overrideError?: { code: string; detail?: Record<string, unknown> },
    fallbackErr?: unknown,
    alreadyLost = false,
  ): Promise<CardNotesReadOutcome> => {
    const defaultErr =
      fallbackErr ??
      new CloudSidecarError(
        overrideError?.code === 'SIDECAR_TIMEOUT'
          ? 'Timed out reading DK Cloud card notes.'
          : 'Failed to read DK Cloud card notes.',
        { code: overrideError?.code ?? 'CLOUD_INCOMPLETE_READ' },
      );
    const ended = await endOperationBeforeNextCommand({
      store,
      session,
      operationId,
      expectedStatus,
      command,
      fenceUntil: new Date(leaseKeeper.committedFenceMs()),
      pollIntervalMs,
      now,
      waitUntilFence: true,
      phase,
      overrideError,
      alreadyLost,
      retireTrackerZeroSent: input.retireTrackerZeroSent,
    });
    if (ended.kind !== 'settled') {
      throw new Error('Unexpected pending outcome while ending card-notes read.');
    }
    return {
      kind: 'failed',
      settled: ended.operation,
      evidence: ended.evidence,
      error: defaultErr,
    };
  };

  try {
    await session.startCardNotes(phase, owners, ownerTimeoutMs, fenceMs, { signal });
    leaseKeeper.recordReportedGrant(fenceMs);
  } catch (err) {
    if (isSessionFatalError(err)) throw err;
    if (err instanceof CloudSidecarLostStateError) {
      return failAndEnd(undefined, err, true);
    }
    return failAndEnd(commandErrorInfo(err), err);
  }

  let lastCompleted = -1;
  for (;;) {
    if (signal?.aborted) {
      if (isDbError(signal.reason)) throw signal.reason;
      return failAndEnd({ code: 'OPERATION_CANCELLED' });
    }
    let res: OperationCardNotesResponse;
    try {
      res = await session.getCardNotes(phase, { signal });
    } catch (err) {
      if (isSessionFatalError(err)) throw err;
      if (err instanceof CloudSidecarLostStateError) {
        return failAndEnd(undefined, err, true);
      }
      if (signal?.aborted) {
        if (isDbError(signal.reason)) throw signal.reason;
        return failAndEnd({ code: 'OPERATION_CANCELLED' }, err);
      }
      // Never grant more time when polling stops hearing from the sidecar.
      if (now() >= leaseKeeper.committedFenceMs()) {
        return failAndEnd({ code: 'SIDECAR_TIMEOUT' }, err);
      }
      await sleep(pollIntervalMs);
      continue;
    }

    leaseKeeper.recordReportedGrant(res.grantUntil);
    if (res.completed !== lastCompleted) {
      lastCompleted = res.completed;
      onStatus?.(`Reading DK Cloud card notes (${res.completed}/${res.total})…`);
    }
    if (res.status === 'done') {
      return { kind: 'done', owners: res.owners ?? [] };
    }
    if (res.status === 'failed') {
      return failAndEnd(
        { code: res.error?.code ?? 'CLOUD_INCOMPLETE_READ', detail: res.error?.details },
        new CloudSidecarError(res.error?.message ?? 'Failed to read DK Cloud card notes.', {
          code: res.error?.code ?? 'CLOUD_INCOMPLETE_READ',
          details: res.error?.details,
        }),
      );
    }
    if (now() >= leaseKeeper.committedFenceMs()) {
      return failAndEnd({ code: 'SIDECAR_TIMEOUT' });
    }
    try {
      await leaseKeeper.syncOnPoll(res.grantUntil);
    } catch (err) {
      // Database/state failures always beat an aborted claim signal.
      if (isSessionFatalError(err)) throw err;
      if (err instanceof CloudSidecarLostStateError) {
        return failAndEnd(undefined, err, true);
      }
      if (signal?.aborted) {
        if (isDbError(signal.reason)) throw signal.reason;
        return failAndEnd({ code: 'OPERATION_CANCELLED' }, err);
      }
      throw err;
    }
    await sleep(pollIntervalMs);
  }
}

async function loadPendingRepairContext(
  store: Store,
  phone: string,
  operationId: string | null,
): Promise<{
  pendingReplay: PendingReplay | null;
  previousCarriedNotes: CarriedNotes | null;
  previousBeforeChainTracker: TrackerIntent | null;
}> {
  if (!operationId) {
    return { pendingReplay: null, previousCarriedNotes: null, previousBeforeChainTracker: null };
  }
  const writer = await getCloudOperation(store, operationId);
  if (!writer) {
    return { pendingReplay: null, previousCarriedNotes: null, previousBeforeChainTracker: null };
  }
  const previousCarriedNotes = writer.status === 'verified' ? null : writer.carriedNotes;
  const previousBeforeChainTracker =
    writer.status === 'verified' ? null : writer.beforeChainTracker;
  const snapshot =
    (await getCloudSnapshotByOperation(store, phone, writer.operationId))?.projection ?? null;
  if (!snapshot) {
    return { pendingReplay: null, previousCarriedNotes, previousBeforeChainTracker };
  }
  return {
    pendingReplay: {
      snapshot,
      stepPlan: writer.stepPlan,
      evidence: {
        evidenceComplete: writer.evidenceComplete,
        appliedSteps: writer.appliedSteps,
        applyCompleted:
          writer.status === 'verify_mismatch' ||
          writer.status === 'abandoned' ||
          writer.applyCompleted,
      },
    },
    previousCarriedNotes,
    previousBeforeChainTracker,
  };
}

/** Input to {@link settleCloudVerification}. */
export interface SettleCloudVerificationInput<TLater = unknown> {
  store: Store;
  operation: CloudOperationRecord;
  expectedStatus: 'verifying' | 'transmit_unknown' | 'verify_mismatch';
  pulledFiles: BoardFiles;
  /** Optional already-computed `verifyCloudSend` result and working files to avoid verifying twice. */
  precomputedVerify?: VerifyCloudSendResult;
  precomputedWorkingFiles?: BoardFiles;
  decodeWorking: DecodeWorkingFn;
  modeEvidence: (files: BoardFiles) => AreaCodeMode | null;
  checkRoundTrip: (files: BoardFiles, mode: AreaCodeMode) => { ok: boolean; problems: unknown[] };
  /** Runs inside the settlement transaction when verification succeeds (e.g. `acceptSentPull` + `markRerollsSynced`). */
  onVerified: (
    tx: Store,
    resolvedMode: AreaCodeMode,
    frozenWorkingFiles: BoardFiles,
    frozenWorkingMode: AreaCodeMode,
  ) => Promise<TLater>;
  /** Runs inside the settlement transaction when verification mismatches (e.g. `applyPull(..., { hold: true })`). */
  onHold: (tx: Store, resolvedMode: AreaCodeMode) => Promise<void>;
}

/** Outcome returned by {@link settleCloudVerification}. */
export interface SettleCloudVerificationResult<TLater = unknown> {
  ok: boolean;
  /** True when board files matched and were accepted, but Tracker transmit completion was not proven. */
  trackerUnproven?: boolean;
  resolvedMode: AreaCodeMode;
  reason?: string;
  conflicts: CloudConflictItem[];
  later: TLater | null;
  frozenWorkingFiles: BoardFiles;
  frozenWorkingMode: AreaCodeMode;
}

/**
 * Shared single-transaction settlement for `verifying` and `transmit_unknown` (including
 * recovery and any later residents pull). Uses only the operation's decrypted frozen `working`
 * files and frozen `workingMode`; needs no sidecar or portal projection.
 */
export async function settleCloudVerification<TLater = unknown>(
  input: SettleCloudVerificationInput<TLater>,
): Promise<SettleCloudVerificationResult<TLater>> {
  const frozenWorkingMode = input.operation.workingMode;
  if (frozenWorkingMode === null) {
    throw new DkCloudOperationError(
      'CLOUD_TRANSMIT_UNKNOWN',
      'Could not verify the gate pull because the operation is missing its frozen mode.',
      { recovery: 'check_pull', operationId: input.operation.operationId },
    );
  }
  const frozenWorkingFiles =
    input.precomputedWorkingFiles ??
    (await loadOperationFiles(input.store, input.operation.operationId, 'working'));
  const verify =
    input.precomputedVerify ??
    verifyCloudSend({
      pulledFiles: input.pulledFiles,
      frozenWorkingFiles,
      frozenWorkingMode,
      decodeWorking: input.decodeWorking,
      modeEvidence: input.modeEvidence,
      checkRoundTrip: input.checkRoundTrip,
    });

  if (verify.ok) {
    let later: TLater | null = null;
    const settledOp = await settleVerified(input.store, {
      operationId: input.operation.operationId,
      phone: input.operation.phone,
      expectedStatus: input.expectedStatus,
      onSettle: async (tx, op) => {
        if (op.status === 'verified') {
          const matchedPreflight =
            input.operation.nonBinaryIntent !== null &&
            input.operation.beforeChainTracker !== null &&
            sameTrackerIntent(input.operation.nonBinaryIntent, input.operation.beforeChainTracker)
              ? input.operation.nonBinaryIntent
              : null;
          const confirmedIntent = op.nonBinaryIntent ?? matchedPreflight;
          if (confirmedIntent !== null) {
            const prefs = await getPrefs(tx, op.phone);
            if (
              prefs.trackerUnsent &&
              sameTrackerIntent(trackerIntentFromPrefs(prefs), confirmedIntent)
            ) {
              await setPrefs(tx, op.phone, { trackerUnsent: undefined });
            }
          }
        }
        later = await input.onVerified(
          tx,
          verify.resolvedMode,
          frozenWorkingFiles,
          frozenWorkingMode,
        );
      },
    });
    const trackerUnproven = settledOp.status !== 'verified';
    return {
      ok: true,
      ...(trackerUnproven && { trackerUnproven: true }),
      resolvedMode: verify.resolvedMode,
      ...(trackerUnproven && { reason: 'tracker_transmit_unproven' }),
      conflicts: [],
      later,
      frozenWorkingFiles,
      frozenWorkingMode,
    };
  }

  const conflicts = sanitizeConflicts(verify.conflicts);
  await settleVerifyMismatch(input.store, {
    operationId: input.operation.operationId,
    phone: input.operation.phone,
    expectedStatus: input.expectedStatus,
    errorCode: 'CLOUD_PARTIAL_APPLY',
    errorDetail: {
      recovery: 'retry',
      reason: verify.reason ?? 'state_mismatch',
      conflicts,
      boardWaitingForUser: true,
    },
    onHold: async (tx) => {
      await input.onHold(tx, verify.resolvedMode);
    },
  });
  return {
    ok: false,
    resolvedMode: verify.resolvedMode,
    reason: verify.reason,
    conflicts,
    later: null,
    frozenWorkingFiles,
    frozenWorkingMode,
  };
}

/**
 * Composed Series 30 SOAP-overlay transport for DK Cloud sends.
 * Pulls, transactions, and live relays delegate directly to the inner SOAP transport.
 * DK Cloud never falls back to a SOAP Send.
 */
export class DkCloudOverlayTransport implements GateTransport {
  readonly kind = 'soap' as const;
  private readonly gate: TransportGate;
  private readonly inner: GateTransport;
  private readonly deps: DkCloudTransportDeps | undefined;

  constructor(gate: TransportGate, inner: GateTransport, deps?: DkCloudTransportDeps) {
    this.gate = gate;
    this.inner = inner;
    this.deps = deps;
  }

  /** Pulls delegate directly to the inner SOAP transport (no Chromium). */
  pull(
    what: Parameters<GateTransport['pull']>[0],
    request: Parameters<GateTransport['pull']>[1],
    options?: Parameters<GateTransport['pull']>[2],
  ) {
    return this.inner.pull(what, request, options);
  }

  /** Live relay reads delegate directly to the inner SOAP transport (no Chromium). */
  checkRelays(options?: Parameters<GateTransport['checkRelays']>[0]) {
    return this.inner.checkRelays(options);
  }

  /** Live relay writes delegate directly to the inner SOAP transport (no Chromium). */
  controlRelays(
    desired: Parameters<GateTransport['controlRelays']>[0],
    options?: Parameters<GateTransport['controlRelays']>[1],
  ) {
    return this.inner.controlRelays(desired, options);
  }

  /**
   * Plans a DK Cloud send without running `namesForNonIpSend`. Captures `preparedAt` before
   * reading files, allows unedited sends when `portalReconcilePending` or `nonBinaryPending`
   * is true, and returns typed `dk_cloud` blockers plus pending-repair metadata.
   */
  async planSend(ctx: TransportPlanSendContext): Promise<TransportSendPlan> {
    const preparedAt = ctx.preparedAt ?? new Date();
    const vocab = this.deps?.vocab ?? PORTAL_LABELS;
    const entrySystemId = this.gate.dkCloudEntrySystemId ?? '';
    const savedTracker = trackerIntentFromPrefs(ctx.prefs);
    const activeOp = await getActiveGateOperation(ctx.store, ctx.phone);
    const unresolvedTx =
      entrySystemId !== ''
        ? await getUnresolvedGateTransmission(ctx.store, ctx.phone, entrySystemId)
        : null;
    const pendingState =
      entrySystemId !== ''
        ? await getCloudPendingSendState(ctx.store, ctx.phone, entrySystemId, {
            overlayEnabled: true,
            supportsTracker: ctx.caps.supportsTracker,
            savedTracker,
            trackerUnsent: ctx.prefs.trackerUnsent === true,
            includeTransmitUnknown: activeOp?.status === 'transmit_unknown',
          })
        : {
            latestWriter: null,
            portalReconcilePending: false,
            lastVerifiedTracker: null,
            nonBinaryPending: false,
            pendingRepairOperationId: null,
            repairTrackerTarget: null,
          };

    const checkGateFirst = activeOp?.status === 'transmit_unknown' || unresolvedTx !== null;
    const allowUnedited =
      pendingState.portalReconcilePending || pendingState.nonBinaryPending || checkGateFirst;
    const prepared = await ctx.prepareSend(ctx.store, ctx.phone, undefined, { allowUnedited });
    // Base uses only the last verified Tracker value, never newly saved preferences.
    const baseState = projectBoardToCloudState(
      toBoardBuffers(prepared.storedBaseFiles, prepared.baseMode),
      ctx.decodeWorking(prepared.storedBaseFiles, prepared.baseMode),
      trackerPrefs(pendingState.lastVerifiedTracker),
    );
    const workingState = projectBoardToCloudState(
      toBoardBuffers(prepared.storedFiles, prepared.mode),
      ctx.decodeWorking(prepared.storedFiles, prepared.mode),
      trackerPrefs(savedTracker),
    );
    const blockers = cloudSendBlockers(baseState, workingState, null, vocab);
    const nowMs = this.deps?.now ? this.deps.now() : Date.now();
    const activeFenceDate =
      activeOp?.status === 'transmit_unknown' && activeOp.accountFenceUntil.getTime() > nowMs
        ? activeOp.accountFenceUntil
        : undefined;
    const activeFenceUntil = activeFenceDate?.toISOString();
    if (activeFenceDate) {
      blockers.push({
        source: 'dk_cloud',
        code: 'CLOUD_OPERATION_FENCED',
        message: `A DK Cloud operation is currently active on this DKS account. Try again after ${formatFenceRetryTime(activeFenceDate)}.`,
      });
    }

    return {
      ...prepared,
      preparedAt,
      sendBlockers: blockers,
      cloud: {
        entrySystemId,
        portalReconcilePending: pendingState.portalReconcilePending,
        nonBinaryPending: pendingState.nonBinaryPending,
        pendingRepairOperationId: pendingState.pendingRepairOperationId,
        latestWriterStatus: pendingState.latestWriter?.status ?? null,
        lastVerifiedTracker: pendingState.lastVerifiedTracker,
        savedTracker,
        repairTrackerTarget: pendingState.repairTrackerTarget,
        ...(checkGateFirst && { checkGateFirst: true }),
        ...(activeFenceUntil && { accountFenceUntil: activeFenceUntil }),
        clockWarning: true,
        capabilities: ctx.caps,
      },
    };
  }

  /** Executes the full §2.1 staged async send through `transmit` and enters `verifying`. */
  async push(
    request: Parameters<GateTransport['push']>[0],
    options: PushOptions,
  ): Promise<PushResult> {
    const deps = this.deps;
    if (!deps || !deps.config.enabled || !deps.client) {
      const err = new DkCloudOperationError(
        'CLOUD_WEB_UNAVAILABLE',
        'DK Cloud web sidecar is not configured or is currently unavailable.',
        { status: 503 },
      );
      attachStoppedBeforeSend(err, true);
      throw err;
    }
    const entrySystemId = this.gate.dkCloudEntrySystemId;
    if (!entrySystemId) {
      const err = new DkCloudOperationError(
        'CLOUD_STATE_CONFLICT',
        'DK Cloud Entry System ID is missing for this gate.',
        { status: 409, recovery: 'repair_in_portal' },
      );
      attachStoppedBeforeSend(err, true);
      throw err;
    }
    const plan = options.plan;
    const cloudMeta = plan?.cloud;
    if (!plan || !cloudMeta) {
      throw new Error('DkCloudOverlayTransport.push requires a plan from planSend()');
    }

    const client = deps.client;
    const store = deps.store;
    const vocab = deps.vocab ?? PORTAL_LABELS;
    const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const now = deps.now ?? (() => Date.now());
    const connType = this.gate.connType ?? 'dks_cellular';
    const phone = this.gate.phoneNumber;
    const accountLockKey = lockKeyOf(this.gate);
    const actor = options.actor ?? 'system';
    const jobOrigin = options.jobOrigin ?? 'web';
    const forceOverwrite = Boolean(options.forceOverwrite);
    const preparedAt = plan.preparedAt;
    const binding = {
      entrySystemId,
      wirePhone: wirePhoneOf(this.gate),
      masterCode: this.gate.masterCode ?? String(request.masterCode ?? ''),
    };
    const credentials = {
      username: this.gate.user ?? '',
      password: this.gate.password ?? '',
    };
    const { storedBaseFiles, storedFiles, baseMode, mode: workingMode } = plan;
    const nonBinaryIntent = cloudMeta.savedTracker;
    const blankLevel = storedFiles['names.bin']
      ? blankSecurityLevel(storedFiles['names.bin'])
      : '0';
    // Base Tracker comes strictly from the last verified value, never the pending saved preference.
    const baseState = projectBoardToCloudState(
      toBoardBuffers(storedBaseFiles, baseMode),
      deps.decodeWorking(storedBaseFiles, baseMode),
      trackerPrefs(cloudMeta.lastVerifiedTracker),
    );
    const workingState = projectBoardToCloudState(
      toBoardBuffers(storedFiles, workingMode),
      deps.decodeWorking(storedFiles, workingMode),
      trackerPrefs(nonBinaryIntent),
    );
    const intendedNames = plan.intendedFiles?.['names.bin'];
    const storedNames = storedFiles['names.bin'];
    const preflightNoteSettings: Readonly<Record<string, string>> =
      !intendedNames || (storedNames && intendedNames.equals(storedNames))
        ? workingState.settings
        : Object.fromEntries(
            decodeGateSettings(intendedNames)
              .filter((setting) => !setting.secret)
              .map((setting) => [setting.key, setting.value]),
          );
    const onStatus = options.onStatus;

    // 1. Persist preflight row + start sidecar preflight (202)
    const operationId = crypto.randomUUID();
    const preflightDeadlines = computeCloudPhaseDeadlines(
      deps.config,
      'preflight',
      connType,
      now(),
    );
    let preflightFenceMs: number;
    try {
      const created = await createPreflightOperation(store, {
        operationId,
        phone,
        accountLockKey,
        entrySystemId,
        forceOverwrite,
        accountFenceUntil: preflightDeadlines.accountFenceUntil,
        preparedAt,
        actor,
        jobOrigin,
        baseMode,
        workingMode,
        nonBinaryIntent,
        ...(options.settleUnknownOperation && {
          settleUnknownOperation: options.settleUnknownOperation,
        }),
      });
      preflightFenceMs = created.accountFenceUntil.getTime();
    } catch (err) {
      if (err instanceof CloudOperationConflictError) {
        const conflictErr = new DkCloudOperationError('CLOUD_STATE_CONFLICT', err.message, {
          status: 409,
          recovery: 'retry',
        });
        attachStoppedBeforeSend(conflictErr, true);
        throw conflictErr;
      }
      attachStoppedBeforeSend(err, true);
      throw err;
    }

    // Single try/finally cleanup boundary covering every exit from the first sidecar call
    // through commit of transmit_pending (lost claim, abort, planning error, post-apply error, DB error).
    let handedOff = false;
    let primaryError: unknown;

    const session = createCloudOperationSession({
      store,
      client,
      operationId,
      initialStatus: 'preflight',
    });
    const grantWindow = computeLeaseGrantWindow(deps.config);
    const leaseKeeper = createOperationLeaseKeeper({
      store,
      session,
      initialStatus: 'preflight',
      initialFenceMs: preflightFenceMs,
      grantWindow,
      now,
      signal: options.signal,
    });

    const endPreflight = async (opts: {
      confirmedEvidence?: CloudEvidence;
      preflightConflict?: { errorCode: string; errorDetail?: Record<string, unknown> };
      alreadyLost?: boolean;
    }): Promise<void> => {
      const ended = await endOperationBeforeNextCommand({
        store,
        session,
        operationId,
        expectedStatus: 'preflight',
        command: 'preflight',
        fenceUntil: new Date(leaseKeeper.committedFenceMs()),
        pollIntervalMs,
        now,
        waitUntilFence: true,
        phase: 'preflight_ready',
        retireTrackerZeroSent: undefined,
        ...opts,
      });
      if (ended.kind !== 'settled') {
        throw new Error('Unexpected pending outcome while ending preflight.');
      }
      handedOff = true;
    };

    const syncPreflightLease = async (): Promise<void> => {
      try {
        await leaseKeeper.syncOnPoll();
      } catch (err) {
        if (err instanceof CloudSidecarLostStateError) {
          await endPreflight({ alreadyLost: true });
          throw mapSidecarError(err, 'CLOUD_STATE_CONFLICT', 'retry', operationId);
        }
        throw err;
      }
    };

    try {
      onStatus?.('Checking DK Cloud portal state…');
      let preflightCommandError: unknown;
      try {
        await session.startPreflight({
          operationId,
          credentials,
          binding,
          gridReadTimeoutMs: deps.config.gridReadTimeoutMs,
          grantUntil: leaseKeeper.committedFenceMs(),
        });
        leaseKeeper.recordReportedGrant(leaseKeeper.committedFenceMs());
      } catch (err) {
        preflightCommandError = err;
      }

      const preflightOutcome = await resolveCommand({
        session,
        command: 'preflight',
        fenceUntil: new Date(leaseKeeper.committedFenceMs()),
        pollIntervalMs,
        now,
        waitUntilFence: true,
        commandError: preflightCommandError,
        onRenewLeaseIfLow: (_fenceMs, state) => leaseKeeper.syncOnPoll(state.grantUntil),
      });
      leaseKeeper.recordReportedGrant(preflightOutcome.state?.grantUntil);
      if (preflightOutcome.kind !== 'evidence') {
        throw new Error('Unexpected pending outcome during live preflight resolution.');
      }
      const preflightEvidence = preflightOutcome.evidence;
      if (
        preflightEvidence.kind !== 'authoritative' ||
        preflightEvidence.phase !== 'preflight_ready'
      ) {
        await runDb(() =>
          settleFromEvidence(store, {
            operationId,
            expectedStatus: 'preflight',
            evidence: preflightEvidence,
          }),
        );
        handedOff = true;
        const conflicts = sanitizeConflicts(preflightEvidence.errorDetail?.conflicts);
        const preflightStats =
          preflightEvidence.errorDetail?.reason === 'statistics_count_mismatch'
            ? formatStatisticsMismatchMessages(preflightEvidence.errorDetail, 'preflight')
            : null;
        throw new DkCloudOperationError(
          'CLOUD_STATE_CONFLICT',
          preflightStats?.message ??
            preflightOutcome.state?.error?.message ??
            (preflightEvidence.kind === 'lost'
              ? preflightEvidence.reason === 'sidecar_lost'
                ? 'DK Cloud sidecar lost the operation during preflight. Retry the send.'
                : 'DK Cloud sidecar became unreachable during preflight. Retry the send.'
              : 'DK Cloud preflight failed before any portal write.'),
          {
            recovery: 'retry',
            ...(conflicts.length > 0 && { conflicts }),
            ...(preflightStats ? { adminMessage: preflightStats.adminMessage } : {}),
            operationId,
          },
        );
      }

      let preflightProjection: PortalContent;
      try {
        preflightProjection = (await session.projection('preflight')).projection;
      } catch (err) {
        await endPreflight({
          confirmedEvidence: {
            kind: 'authoritative',
            phase: 'cancelled',
            appliedSteps: [],
            errorCode: errorCodeOf(err),
          },
        });
        throw mapSidecarError(err, 'CLOUD_STATE_CONFLICT', 'retry', operationId);
      }

      // Emit preflight notes as soon as the projection is available, before any conflict/refusal throw.
      const currentPrefs = await runDb(() => getPrefs(store, phone));
      const { tracker: _currentTracker, ...restPrefs } = currentPrefs;
      const notePrefs: GatePrefs = nonBinaryIntent
        ? { ...restPrefs, tracker: { ...nonBinaryIntent } }
        : restPrefs;
      const preflightNotes: DormantNote[] = collectCloudDormancyNotes({
        settings: preflightNoteSettings,
        portal: preflightProjection,
        capabilities: cloudMeta.capabilities,
        prefs: notePrefs,
      });
      if (preflightNotes.length > 0) {
        options.onNotes?.(preflightNotes);
        for (const note of preflightNotes) {
          onStatus?.(note.message);
        }
      }

      // 2. Active send slots, Tracker target, conflict check, and ordered step planning (0 writes)
      const activeSendSlots = preflightOutcome.state?.activeSendSlots ?? [];
      if (activeSendSlots.length > 0) {
        const conflicts: CloudConflictItem[] = [
          { kind: 'schedule', fields: activeSendSlots.map((slot) => `slot_${slot}`) },
        ];
        await endPreflight({
          preflightConflict: {
            errorCode: 'CLOUD_STATE_CONFLICT',
            errorDetail: { recovery: 'repair_in_portal', conflicts },
          },
        });
        throw new DkCloudOperationError(
          'CLOUD_STATE_CONFLICT',
          'DK Cloud portal has an active scheduled send. Wait for it to finish or cancel it in DK Cloud.',
          { recovery: 'repair_in_portal', conflicts, operationId },
        );
      }

      await syncPreflightLease();
      const { pendingReplay, previousCarriedNotes, previousBeforeChainTracker } = await runDb(() =>
        loadPendingRepairContext(store, phone, cloudMeta.pendingRepairOperationId),
      );
      // Compute one Tracker target for blockers, conflicts, planning, post-apply, and proof.
      const resolvedTracker = resolveTrackerTarget({
        saved: cloudMeta.savedTracker,
        proven: cloudMeta.lastVerifiedTracker,
        beforeChain: previousBeforeChainTracker,
        live: portalTrackerOf(preflightProjection),
      });
      const trackerTarget = resolvedTracker.value;
      // Null ONLY when the send left Tracker as it found it (source === 'live').
      const storedTrackerIntent = resolvedTracker.source === 'live' ? null : resolvedTracker.value;

      // Check specific live-portal blockers before checkPortalConflicts so operator guidance is never masked.
      const portalBlockers = cloudPortalSendBlockers(
        baseState,
        workingState,
        preflightProjection,
        vocab,
        trackerTarget,
      );
      if (portalBlockers.length > 0) {
        const first = portalBlockers[0];
        await endPreflight({
          preflightConflict: {
            errorCode: first?.code ?? 'SEND_UNSUPPORTED_DK_CLOUD',
            errorDetail: { recovery: 'repair_in_portal' },
          },
        });
        throw new DkCloudOperationError(
          'CLOUD_STATE_CONFLICT',
          first?.message ?? 'This change cannot be sent through DK Cloud.',
          { recovery: 'repair_in_portal', operationId },
        );
      }

      const conflictCheck = checkPortalConflicts({
        base: baseState,
        working: workingState,
        portal: preflightProjection,
        pendingReplay,
        lastVerifiedTracker: cloudMeta.lastVerifiedTracker,
        trackerTarget,
        blankLevel,
        vocab,
      });
      if (conflictCheck && (conflictCheck.recovery === 'repair_in_portal' || !forceOverwrite)) {
        const conflicts = sanitizeConflicts(conflictCheck.conflicts);
        await endPreflight({
          preflightConflict: {
            errorCode: 'CLOUD_STATE_CONFLICT',
            errorDetail: { recovery: conflictCheck.recovery, conflicts },
          },
        });
        throw new DkCloudOperationError(
          'CLOUD_STATE_CONFLICT',
          conflictCheck.recovery === 'repair_in_portal'
            ? 'DK Cloud portal state must be repaired before sending.'
            : 'DK Cloud portal changed since the last pull. Review conflicts before overwriting.',
          {
            recovery: conflictCheck.recovery,
            conflicts,
            operationId,
          },
        );
      }

      // Pass 1: discover which owners need per-device notes before any write.
      const pass1 = planCloudSteps(baseState, workingState, preflightProjection, {
        latestWriterStatus: cloudMeta.latestWriterStatus,
        blankLevel,
        vocab,
        lastVerifiedTracker: cloudMeta.lastVerifiedTracker,
        trackerTarget,
        carriedNotes: previousCarriedNotes,
      });
      if (pass1.blockers.length > 0) {
        const first = pass1.blockers[0];
        await endPreflight({
          preflightConflict: {
            errorCode: first?.code ?? 'SEND_UNSUPPORTED_DK_CLOUD',
            errorDetail: { recovery: 'repair_in_portal' },
          },
        });
        throw new DkCloudOperationError(
          'CLOUD_STATE_CONFLICT',
          first?.message ?? 'This change cannot be sent through DK Cloud.',
          { recovery: 'repair_in_portal', operationId },
        );
      }

      let mergedPreflight = preflightProjection;
      const preOwners = ownersNeedingCardNotes(pass1.steps, undefined, pass1.owners);
      if (preOwners.length > 0) {
        const noteOutcome = await readCardNotesAsync({
          store,
          session,
          phase: 'preflight_ready',
          expectedStatus: 'preflight',
          owners: preOwners,
          ownerTimeoutMs: deps.config.cardNotesOwnerTimeoutMs,
          grantWindow,
          leaseKeeper,
          pollIntervalMs,
          now,
          onStatus,
          signal: options.signal,
          retireTrackerZeroSent: undefined,
        });
        if (noteOutcome.kind !== 'done') {
          handedOff = true;
          throw mapSidecarError(noteOutcome.error, 'CLOUD_STATE_CONFLICT', 'retry', operationId);
        }
        const merged = mergeCardNotes(preflightProjection, noteOutcome.owners);
        if (merged.conflict) {
          const conflicts = sanitizeConflicts([merged.conflict]);
          await endPreflight({
            preflightConflict: {
              errorCode: 'CLOUD_STATE_CONFLICT',
              errorDetail: { recovery: 'retry', conflicts },
            },
          });
          throw new DkCloudOperationError(
            'CLOUD_STATE_CONFLICT',
            'DK Cloud portal cards changed while reading card notes. Retry the send.',
            { recovery: 'retry', conflicts, operationId },
          );
        }
        mergedPreflight = merged.portal;
      }

      await syncPreflightLease();
      // Carry notes and before-chain Tracker state, then run pass 2.
      const carriedNotes = carryNotes(mergedPreflight, previousCarriedNotes);
      const beforeChainTracker = nextBeforeChainTracker(
        previousBeforeChainTracker,
        portalTrackerOf(mergedPreflight),
      );
      const planned = planCloudSteps(baseState, workingState, mergedPreflight, {
        latestWriterStatus: cloudMeta.latestWriterStatus,
        blankLevel,
        vocab,
        lastVerifiedTracker: cloudMeta.lastVerifiedTracker,
        trackerTarget,
        carriedNotes,
        cardNotesLoaded: true,
      });
      if (planned.blockers.length > 0) {
        const first = planned.blockers[0];
        await endPreflight({
          preflightConflict: {
            errorCode: first?.code ?? 'SEND_UNSUPPORTED_DK_CLOUD',
            errorDetail: { recovery: 'repair_in_portal' },
          },
        });
        throw new DkCloudOperationError(
          'CLOUD_STATE_CONFLICT',
          first?.message ?? 'This change cannot be sent through DK Cloud.',
          { recovery: 'repair_in_portal', operationId },
        );
      }

      // 3. Single transaction: preflight -> applying + frozen intent + carried notes + encrypted files + merged snapshot
      const applyDeadlines = computeCloudPhaseDeadlines(deps.config, 'applying', connType, now());
      await options.confirmOwner?.();
      const applyingTx = await runDb(() =>
        beginApplying(store, {
          operationId,
          transferMode: planned.transferMode,
          accountFenceUntil: applyDeadlines.accountFenceUntil,
          preparedAt,
          actor,
          jobOrigin,
          baseMode,
          workingMode,
          nonBinaryIntent: storedTrackerIntent,
          maskedRelays: plan.maskedRelays,
          stepPlan: planned.steps,
          carriedNotes,
          beforeChainTracker,
          baseFiles: storedBaseFiles,
          workingFiles: storedFiles,
          snapshot: {
            reason: forceOverwrite ? 'pre_overwrite' : 'pre_apply',
            projection: mergedPreflight,
          },
          onCommit:
            forceOverwrite || options.markTrackerZeroSent
              ? async (tx, snapshot) => {
                  if (forceOverwrite) {
                    const clockNote = ' (full send; sets the gate clock)';
                    await addEvent(tx, phone, {
                      user: actor,
                      action: 'send',
                      what: 'send',
                      summary: `Overwrite chosen (DK Cloud): snapshot #${snapshot.id}${clockNote}`,
                      forceOverwrite: true,
                      snapshotId: snapshot.id,
                      transferMode: planned.transferMode,
                    });
                  }
                  if (options.markTrackerZeroSent) {
                    await options.markTrackerZeroSent(tx, operationId);
                  }
                }
              : undefined,
        }),
      );
      session.setStatus('applying');
      leaseKeeper.setStatus('applying');
      const applyFenceMs = leaseKeeper.recordCommittedFence(
        applyingTx.operation.accountFenceUntil.getTime(),
      );

      // 4. Apply steps to portal (202); session persists every answer (partial or complete) before returning.
      onStatus?.(`Applying ${planned.steps.length} change step(s) to DK Cloud…`);
      let applyCommandError: unknown;
      try {
        await session.apply({
          credentials,
          binding,
          owners: planned.owners,
          steps: planned.steps,
          transferMode: planned.transferMode,
          stepTimeoutMs: deps.config.applyStepTimeoutMs,
          grantUntil: applyFenceMs,
        });
        leaseKeeper.recordReportedGrant(applyFenceMs);
      } catch (err) {
        if (isSessionFatalError(err)) throw err;
        applyCommandError = err;
      }

      const applyOutcome = await resolveCommand({
        session,
        command: 'apply',
        fenceUntil: new Date(leaseKeeper.committedFenceMs()),
        pollIntervalMs,
        now,
        waitUntilFence: true,
        commandError: applyCommandError,
        onRenewLeaseIfLow: (_fenceMs, state) => leaseKeeper.syncOnPoll(state.grantUntil),
      });
      leaseKeeper.recordReportedGrant(applyOutcome.state?.grantUntil);
      if (applyOutcome.kind !== 'evidence') {
        throw new Error('Unexpected pending outcome during live apply resolution.');
      }
      const applyEvidence = session.mergeEvidence(applyOutcome.evidence);

      const endApplying = async (
        confirmedEvidence: CloudEvidence,
      ): Promise<CloudOperationRecord> => {
        const ended = await endOperationBeforeNextCommand({
          store,
          session,
          operationId,
          expectedStatus: 'applying',
          command: 'apply',
          fenceUntil: new Date(leaseKeeper.committedFenceMs()),
          pollIntervalMs,
          now,
          waitUntilFence: true,
          state: applyOutcome.state,
          phase: 'applied',
          confirmedEvidence,
          retireTrackerZeroSent: options.retireTrackerZeroSent,
        });
        if (ended.kind !== 'settled') {
          throw new Error('Unexpected pending outcome while ending apply.');
        }
        handedOff = true;
        return ended.operation;
      };

      if (applyEvidence.kind !== 'authoritative' || applyEvidence.phase !== 'applied') {
        const errCode = applyEvidence.errorCode;
        const activeSlots = Array.isArray(applyEvidence.errorDetail?.activeSendSlots)
          ? applyEvidence.errorDetail.activeSendSlots
          : [];
        const plannedRecovery: CloudRecoveryAction =
          errCode === 'CLOUD_STATE_CONFLICT' && activeSlots.length > 0
            ? 'repair_in_portal'
            : 'retry';
        const persistedEvidence: CloudEvidence =
          applyEvidence.kind === 'authoritative' &&
          applyEvidence.appliedSteps.length === 0 &&
          errCode === 'CLOUD_STATE_CONFLICT'
            ? {
                ...applyEvidence,
                errorDetail: { ...(applyEvidence.errorDetail ?? {}), recovery: plannedRecovery },
              }
            : applyEvidence;
        const settledOp = await runDb(() =>
          settleFromEvidence(store, {
            operationId,
            expectedStatus: 'applying',
            evidence: persistedEvidence,
            ...(session.snapshot().applyCompletedObserved ? { applyCompleted: true } : {}),
            ...(options.retireTrackerZeroSent
              ? { retireTrackerZeroSent: options.retireTrackerZeroSent }
              : {}),
          }),
        );
        handedOff = true;
        const applyReason = applyEvidence.errorDetail?.reason;
        const appliedSteps =
          applyEvidence.kind === 'authoritative' ? applyEvidence.appliedSteps : [];
        const panelMessages =
          applyReason === 'unexpected_device_delete_panel'
            ? formatUnexpectedDeletePanelMessages(applyEvidence.errorDetail, appliedSteps)
            : null;
        const statsMessages =
          applyReason === 'statistics_count_mismatch'
            ? formatStatisticsMismatchMessages(
                applyEvidence.errorDetail,
                appliedSteps.length > 0 ? 'post_apply' : 'preflight',
              )
            : null;
        const trackerZeroRelays = planned.steps
          .filter((s) => s.kind === 'update_relays')
          .flatMap((s) => s.relays)
          .filter(
            (r): r is { index: 1 | 2; time: string } =>
              (r.index === 1 || r.index === 2) &&
              r.time === '00' &&
              Boolean(trackerTarget?.enabled) &&
              (r.index === 1
                ? trackerTarget?.tracker1 === true && (baseState.settings.relay1Time ?? '0') !== '0'
                : trackerTarget?.tracker2 === true &&
                  (baseState.settings.relay2Time ?? '0') !== '0'),
          )
          .map((r) => r.index);
        const trackerZeroNote =
          trackerZeroRelays.length > 0
            ? ` Tracker forces Relay ${[...new Set(trackerZeroRelays)].sort().join('/')} strike time to 0; turn Tracker off in settings or save 0 on the DoorKing website.`
            : '';
        const rawConflicts = sanitizeConflicts(applyEvidence.errorDetail?.conflicts);
        const conflicts = panelMessages ? [] : rawConflicts;
        const recovery: CloudRecoveryAction = panelMessages
          ? 'repair_in_portal'
          : settledOp.status === 'partial_apply'
            ? 'retry'
            : plannedRecovery;
        throw nonVerifiedError(settledOp, {
          operationId,
          conflicts,
          recovery,
          ...(panelMessages
            ? {
                adminMessage: panelMessages.adminMessage,
                adminConflicts: panelMessages.adminConflicts,
              }
            : statsMessages
              ? { adminMessage: statsMessages.adminMessage }
              : {}),
          partialMessage:
            panelMessages?.message ??
            statsMessages?.message ??
            (applyEvidence.kind === 'lost'
              ? 'DK Cloud sidecar lost contact during apply. Retry to reconcile the portal.'
              : applyEvidence.phase === 'cancelled'
                ? 'DK Cloud send was cancelled after portal changes were applied. Retry to reconcile.'
                : `DK Cloud applied only part of the changes before failing. Retry to reconcile.${trackerZeroNote}`),
          zeroWriteMessage: (() => {
            if (panelMessages) return panelMessages.message;
            if (statsMessages) return statsMessages.message;
            if (
              applyEvidence.kind === 'authoritative' &&
              applyEvidence.appliedSteps.length === 0 &&
              errCode === 'CLOUD_INCOMPLETE_READ' &&
              applyReason === 'portal_contract_unverified'
            ) {
              return 'DK Cloud cannot complete this change yet because a required portal check is not verified. No changes were sent or saved in DK Cloud.';
            }
            const baseZeroMsg =
              applyOutcome.state?.error?.message ??
              (applyEvidence.kind === 'authoritative' && applyEvidence.phase === 'cancelled'
                ? 'DK Cloud send was cancelled before any portal changes were made.'
                : 'DK Cloud apply failed before any portal write.');
            return `${baseZeroMsg}${trackerZeroNote}`;
          })(),
        });
      }

      // Compute expected post-apply portal once for both card-note targets and verification.
      const expectedPortal = expectedPortalAfter(mergedPreflight, planned.steps);

      // Post-apply comparison against full frozen intent AND expectedPortal BEFORE transmit_pending.
      let rawApplied: PortalContent;
      try {
        rawApplied = (await session.projection('applied')).projection;
      } catch (err) {
        const snap = session.snapshot();
        const hasWrites = snap.steps.length > 0;
        const settled = await endApplying({
          kind: 'authoritative',
          phase: 'failed',
          appliedSteps: snap.steps,
          errorCode: hasWrites ? 'CLOUD_PARTIAL_APPLY' : errorCodeOf(err),
          errorDetail: {
            recovery: 'retry',
            reason: errorCodeOf(err),
          },
        });
        throw nonVerifiedError(settled, {
          operationId,
          partialMessage:
            'Could not read the DK Cloud portal after applying changes. Retry to reconcile.',
          zeroWriteMessage:
            'Could not read the DK Cloud portal after checking changes. Retry to send.',
        });
      }

      let appliedProjection = rawApplied;
      const postOwners = ownersWithKnownCardNotes(expectedPortal);
      if (postOwners.length > 0) {
        const postOutcome = await readCardNotesAsync({
          store,
          session,
          phase: 'applied',
          expectedStatus: 'applying',
          owners: postOwners,
          ownerTimeoutMs: deps.config.cardNotesOwnerTimeoutMs,
          grantWindow,
          leaseKeeper,
          pollIntervalMs,
          now,
          onStatus,
          signal: options.signal,
          retireTrackerZeroSent: options.retireTrackerZeroSent,
        });
        if (postOutcome.kind !== 'done') {
          handedOff = true;
          const conflicts = sanitizeConflicts(
            (postOutcome.evidence.kind === 'authoritative'
              ? postOutcome.evidence.errorDetail?.conflicts
              : undefined) ??
              (postOutcome.error instanceof CloudSidecarError
                ? postOutcome.error.details?.conflicts
                : undefined),
          );
          throw nonVerifiedError(postOutcome.settled, {
            operationId,
            ...(conflicts.length > 0 && { conflicts }),
            partialMessage:
              'Could not read DK Cloud card notes after applying changes. Retry to reconcile.',
            zeroWriteMessage:
              'Could not read DK Cloud card notes after checking changes. Retry to send.',
          });
        }
        const merged = mergeCardNotes(rawApplied, postOutcome.owners);
        if (merged.conflict) {
          const conflicts = sanitizeConflicts([merged.conflict]);
          const snap = session.snapshot();
          const hasWrites = snap.steps.length > 0;
          const settled = await endApplying({
            kind: 'authoritative',
            phase: 'failed',
            appliedSteps: snap.steps,
            errorCode: hasWrites ? 'CLOUD_PARTIAL_APPLY' : 'CLOUD_STATE_CONFLICT',
            errorDetail: {
              recovery: 'retry',
              reason: 'card_notes_mismatch',
              conflicts,
            },
          });
          throw nonVerifiedError(settled, {
            operationId,
            conflicts,
            partialMessage:
              'DK Cloud portal cards changed while verifying card notes. Retry to reconcile.',
            zeroWriteMessage:
              'DK Cloud portal cards changed while verifying card notes. Retry to send.',
          });
        }
        appliedProjection = merged.portal;
      }

      const postCheck = verifyPostApplyIntent(workingState, appliedProjection, {
        blankLevel,
        vocab,
        trackerTarget,
        expectedPortal,
        preflightPortal: mergedPreflight,
        stepPlan: planned.steps,
      });
      if (!postCheck.ok) {
        const conflicts = sanitizeConflicts(postCheck.conflicts);
        const snap = session.snapshot();
        const hasWrites = snap.steps.length > 0;
        const settled = await endApplying({
          kind: 'authoritative',
          phase: 'failed',
          appliedSteps: snap.steps,
          errorCode: hasWrites ? 'CLOUD_PARTIAL_APPLY' : 'CLOUD_STATE_CONFLICT',
          errorDetail: {
            recovery: 'retry',
            reason: postCheck.reason ?? 'post_apply_mismatch',
            conflicts,
          },
        });
        const forcedZeroConflictRelays: number[] = [];
        for (const r of [1, 2] as const) {
          const locked =
            Boolean(trackerTarget?.enabled) &&
            (r === 1 ? trackerTarget?.tracker1 === true : trackerTarget?.tracker2 === true);
          const key = `relay${r}Time`;
          if (
            locked &&
            (baseState.settings[key] ?? '0') !== '0' &&
            conflicts.some((c) => c.kind === 'setting' && c.fields.includes(key))
          ) {
            forcedZeroConflictRelays.push(r);
          }
        }
        const trackerZeroSuffix =
          forcedZeroConflictRelays.length > 0
            ? ` Tracker forces Relay ${forcedZeroConflictRelays.join('/')} strike time to 0; turn Tracker off in settings or save 0 on the DoorKing website.`
            : '';
        throw nonVerifiedError(settled, {
          operationId,
          conflicts,
          partialMessage: `DK Cloud portal did not match the prepared changes after apply. Transmit was stopped.${trackerZeroSuffix}`,
          zeroWriteMessage: `DK Cloud portal did not match the prepared changes. Transmit was stopped before any portal write.${trackerZeroSuffix}`,
        });
      }

      // 5. Commit transmit_pending through settleFromEvidence and trigger portal send
      const transmitDeadlines = computeCloudPhaseDeadlines(
        deps.config,
        'transmit_pending',
        connType,
        now(),
      );
      await options.confirmOwner?.();
      // Pull current cumulative steps/completion from the session right at the transition boundary.
      const txPending = await runDb(() =>
        settleFromEvidence(store, {
          operationId,
          expectedStatus: 'applying',
          evidence: session.mergeEvidence(applyEvidence),
          transmitFenceUntil: transmitDeadlines.accountFenceUntil,
          ...(options.retireTrackerZeroSent
            ? { retireTrackerZeroSent: options.retireTrackerZeroSent }
            : {}),
        }),
      );
      session.setStatus('transmit_pending');
      handedOff = true;
      onStatus?.('Sending changes from DK Cloud to gate…');

      let transmitCommandError: unknown;
      const transmitGrantMs = Math.max(
        txPending.accountFenceUntil.getTime(),
        transmitDeadlines.accountFenceUntil.getTime(),
      );
      try {
        await session.transmit({
          credentials,
          binding,
          transferMode: planned.transferMode,
          deadlineAt: transmitDeadlines.deadlineAt,
          settleDeadlineAt: new Date(
            Math.max(
              transmitDeadlines.deadlineAt.getTime(),
              transmitDeadlines.accountFenceUntil.getTime() - DEFAULT_CLOUD_LEASE_FENCE_MARGIN_MS,
            ),
          ),
          grantUntil: transmitGrantMs,
        });
      } catch (err) {
        if (isSessionFatalError(err)) throw err;
        transmitCommandError = err;
      }

      const reportTransmitProgress = createTransmitProgressReporter(onStatus, now);
      const transmitOutcome = await resolveCommand({
        session,
        command: 'transmit',
        fenceUntil: txPending.accountFenceUntil,
        pollIntervalMs,
        now,
        waitUntilFence: true,
        onState: reportTransmitProgress,
        commandError: transmitCommandError,
      });
      if (transmitOutcome.kind !== 'evidence') {
        throw new Error('Unexpected pending outcome during live transmit resolution.');
      }
      const txEvidence = session.mergeEvidence(transmitOutcome.evidence);
      const matchedSessionLog =
        txEvidence.dataCommSessionId !== null ||
        transmitOutcome.state?.error?.details?.sessionLogMatched === true;
      const terminalRowEnded =
        txEvidence.kind === 'authoritative' &&
        transmitOutcome.state?.terminalStatus !== null &&
        transmitOutcome.state?.grantUntil === null &&
        matchedSessionLog &&
        (txEvidence.phase === 'transmit_complete' ||
          (txEvidence.phase === 'failed' &&
            txEvidence.errorDetail?.reason === 'session_log_failed'));
      const settledTx = await runDb(() =>
        settleFromEvidence(store, {
          operationId,
          expectedStatus: session.status(),
          evidence: txEvidence,
          ...(options.retireTrackerZeroSent
            ? { retireTrackerZeroSent: options.retireTrackerZeroSent }
            : {}),
        }),
      );
      const accepted = hasAcceptanceEvidence(transmitOutcome.state) || matchedSessionLog;
      const unknownMessage = accepted
        ? matchedSessionLog
          ? TRANSMIT_RUNNING_UNKNOWN_MSG
          : TRANSMIT_NO_ROW_UNKNOWN_MSG
        : `Send was started; DoorKing has not confirmed it yet, and the result is unknown. ${UNKNOWN_OUTCOME_ADVICE}`;

      if (settledTx.status === 'transmit_unknown') {
        onStatus?.(unknownMessage);
        throw new DkCloudOperationError('CLOUD_TRANSMIT_UNKNOWN', unknownMessage, {
          recovery: 'check_pull',
          operationId,
          accountFenceUntil: settledTx.accountFenceUntil,
        });
      }
      if (settledTx.status !== 'verifying') {
        throw nonVerifiedError(settledTx, {
          operationId,
          partialMessage: 'DK Cloud did not start the gate transmission. Retry to send.',
          zeroWriteMessage:
            'DK Cloud did not start the gate transmission before any portal write. Retry to send.',
        });
      }
      let transmitWarning: string | undefined;
      let transmitConnectionFailed = false;
      if (txEvidence.kind === 'authoritative' && txEvidence.phase === 'failed') {
        const failReason = txEvidence.errorDetail?.reason;
        const prefix = accepted
          ? 'DoorKing accepted the send, but'
          : 'Send was started; DoorKing has not confirmed it yet, and';
        if (failReason === 'session_log_failed') {
          const detailLastLine =
            typeof txEvidence.errorDetail?.sessionLogLastLine === 'string'
              ? boundLogLine(txEvidence.errorDetail.sessionLogLastLine)
              : '';
          const rawLastLine = detailLastLine || lastTextLine(transmitOutcome.state?.sessionLog);
          transmitConnectionFailed = CONNECTION_FAILURE_RE.test(rawLastLine);
          const lastLine = scrubLinkTargets(rawLastLine);
          transmitWarning = lastLine
            ? `${prefix} reported it failed: ${lastLine}.`
            : `${prefix} reported it failed.`;
        } else if (failReason === 'ambiguous_session_log') {
          transmitWarning = `${prefix} multiple new send entries appeared at the same time; the result is unknown.`;
        } else if (txEvidence.errorCode === 'TIMEOUT') {
          transmitWarning = matchedSessionLog
            ? `${prefix} did not finish in time; the result is unknown.`
            : `${prefix} no final log entry arrived in time; the result is unknown.`;
        } else {
          transmitWarning = `${prefix} the result of the send is unknown.`;
        }
      }

      return {
        status:
          !transmitWarning &&
          txEvidence.kind === 'authoritative' &&
          txEvidence.phase === 'transmit_complete'
            ? 'Complete'
            : 'Verifying',
        operationId,
        cloudOperation: settledTx,
        ...(transmitWarning !== undefined && { transmitWarning }),
        ...(transmitConnectionFailed && { transmitConnectionFailed: true }),
        ...(terminalRowEnded && { transmitTerminalRowEnded: true }),
      };
    } catch (err) {
      primaryError = err;
      throw err;
    } finally {
      if (!handedOff) {
        if (isDbError(primaryError)) {
          // Database failure: cancel the sidecar immediately, but leave the DB row active for recovery.
          await session.cancelBestEffort();
        } else {
          const curStatus = session.status() === 'applying' ? 'applying' : 'preflight';
          try {
            await endOperationBeforeNextCommand({
              store,
              session,
              operationId,
              expectedStatus: curStatus,
              command: curStatus === 'preflight' ? 'preflight' : 'apply',
              fenceUntil: new Date(leaseKeeper.committedFenceMs()),
              pollIntervalMs,
              now,
              waitUntilFence: true,
              phase: curStatus === 'preflight' ? 'preflight_ready' : 'applied',
              retireTrackerZeroSent:
                curStatus === 'applying' ? options.retireTrackerZeroSent : undefined,
            });
          } catch (cleanupErr) {
            // Settlement hit a DB error: log it, still cancel sidecar, and let the original error propagate.
            logger('gate')
              .warn`Gate ${phone}: cleanup failed for DK Cloud operation ${operationId}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`;
            await session.cancelBestEffort();
          }
        }
      }
      if (primaryError !== undefined) {
        if (isDbError(primaryError)) {
          attachStoppedBeforeSend(primaryError, false);
        } else {
          try {
            const finalOp = await getCloudOperation(store, operationId);
            attachStoppedBeforeSend(primaryError, isConfirmedStoppedBeforeSend(finalOp));
          } catch {
            attachStoppedBeforeSend(primaryError, false);
          }
        }
      }
    }
  }
}

/** Factory composing {@link DkCloudOverlayTransport} over an inner SOAP transport. */
export function createDkCloudOverlayTransport(
  gate: TransportGate,
  inner: GateTransport,
  deps?: DkCloudTransportDeps,
): DkCloudOverlayTransport {
  return new DkCloudOverlayTransport(gate, inner, deps);
}

/** Inputs to {@link recoverCloudOperation}. */
export interface RecoverCloudOperationInput {
  store: Store;
  operation: CloudOperationRecord;
  client: CloudSidecarClient | null;
  now?: () => number;
  pollIntervalMs?: number;
  /** Runs a SOAP residents pull + round-trip check when recovering `verifying` (needs no sidecar). */
  verifyWithSoapPull: (operation: CloudOperationRecord) => Promise<void>;
  /** Retires `zeroSentN` markers owned by `attemptId` inside the `settleZeroWrite` transaction. */
  retireTrackerZeroSent: (tx: Store, attemptId: string) => Promise<void>;
}

async function settleRecovery(
  store: Store,
  opId: string,
  expectedStatus: 'preflight' | 'applying' | 'transmit_pending' | 'transmitting',
  evidence: CloudEvidence,
  retireTrackerZeroSent: (tx: Store, attemptId: string) => Promise<void>,
  applyCompleted?: boolean,
): Promise<CloudOperationRecord | null> {
  try {
    return await settleFromEvidence(store, {
      operationId: opId,
      expectedStatus,
      evidence,
      retireTrackerZeroSent,
      ...(applyCompleted ? { applyCompleted: true } : {}),
    });
  } catch (err) {
    if (err instanceof CloudOperationStateError) {
      return getCloudOperation(store, opId);
    }
    throw err;
  }
}

/**
 * Recovers a single active DK Cloud operation at boot or scheduler tick per §2.5.2.
 * Uses `resolveCommand()` and `settleFromEvidence()` exclusively and never triggers a second
 * `POST /transmit`.
 */
export async function recoverCloudOperation(
  input: RecoverCloudOperationInput,
): Promise<CloudOperationRecord | null> {
  const { store, client } = input;
  const now = input.now ?? (() => Date.now());
  const pollIntervalMs = input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const operation = await getCloudOperation(store, input.operation.operationId);
  if (!operation) return null;

  const opId = operation.operationId;
  if (operation.status === 'verifying') {
    try {
      await input.verifyWithSoapPull(operation);
      return await getCloudOperation(store, opId);
    } catch (err) {
      logger('gate')
        .warn`Gate ${operation.phone}: verifying recovery pull failed for ${opId}: ${(err as Error).message}`;
      try {
        return await markTransmitUnknown(
          store,
          opId,
          'verifying',
          'CLOUD_TRANSMIT_UNKNOWN',
          { recovery: 'check_pull' },
          { evidenceComplete: true, applyCompleted: true },
        );
      } catch (stateErr) {
        if (stateErr instanceof CloudOperationStateError) {
          return getCloudOperation(store, opId);
        }
        throw stateErr;
      }
    }
  }

  // When transmit completion is already durable, move straight to verifying and run the check pull.
  if (operation.status === 'transmitting' && operation.transmitCompleted) {
    let verifyingOp: CloudOperationRecord;
    try {
      verifyingOp = await markVerifying(store, opId, {
        dataCommSessionId: operation.dataCommSessionId,
        evidenceComplete: true,
        transmitCompleted: true,
      });
    } catch (stateErr) {
      if (stateErr instanceof CloudOperationStateError) {
        return getCloudOperation(store, opId);
      }
      throw stateErr;
    }
    return recoverCloudOperation({ ...input, operation: verifyingOp });
  }

  if (
    operation.status !== 'preflight' &&
    operation.status !== 'applying' &&
    operation.status !== 'transmit_pending' &&
    operation.status !== 'transmitting'
  ) {
    return operation;
  }

  const command: CommandKind =
    operation.status === 'preflight'
      ? 'preflight'
      : operation.status === 'applying'
        ? 'apply'
        : 'transmit';
  const initialStatus: 'preflight' | 'applying' | 'transmit_pending' | 'transmitting' =
    operation.status;
  const fenceMs = operation.accountFenceUntil.getTime();
  const session = client
    ? createCloudOperationSession({
        store,
        client,
        operationId: opId,
        initialStatus,
        initialSteps: operation.appliedSteps,
        initialApplyCompleted: operation.applyCompleted,
        initialSendTriggered: initialStatus === 'transmitting',
        initialDataCommSessionId: operation.dataCommSessionId,
        initialTransmitCompleted: operation.transmitCompleted,
      })
    : null;

  const outcome = await resolveCommand({
    session,
    command,
    fenceUntil: new Date(fenceMs),
    pollIntervalMs,
    now,
    waitUntilFence: false,
    ignoreStateError: true,
    recordedSteps: operation.appliedSteps,
  });

  if (session?.sawStateConflict() || outcome.kind === 'pending') {
    return getCloudOperation(store, opId);
  }

  const activeStatus = session ? session.status() : initialStatus;
  const recoveryEvidence = session ? session.mergeEvidence(outcome.evidence) : outcome.evidence;
  const recoveryCompleted =
    session?.snapshot().applyCompletedObserved === true || operation.applyCompleted;

  // Recovery never advances preflight_ready -> applying or applying -> transmit; end through the
  // single termination path (keeps the row active until cancel confirms release, 404, or fence expiry).
  const idleStagedPhase =
    recoveryEvidence.kind === 'authoritative' &&
    ((activeStatus === 'preflight' && recoveryEvidence.phase === 'preflight_ready') ||
      (activeStatus === 'applying' && recoveryEvidence.phase === 'applied'));
  if (idleStagedPhase) {
    const ended = await endOperationBeforeNextCommand({
      store,
      session,
      operationId: opId,
      expectedStatus: activeStatus,
      command,
      fenceUntil: new Date(fenceMs),
      pollIntervalMs,
      now,
      waitUntilFence: false,
      recordedSteps: operation.appliedSteps,
      state: outcome.state,
      phase: activeStatus === 'preflight' ? 'preflight_ready' : 'applied',
      confirmedEvidence: recoveryEvidence,
      ignoreStateError: true,
      retireTrackerZeroSent: input.retireTrackerZeroSent,
    });
    return ended.operation;
  }

  const settled = await settleRecovery(
    store,
    opId,
    activeStatus,
    recoveryEvidence,
    input.retireTrackerZeroSent,
    recoveryCompleted,
  );
  if (settled?.status === 'verifying') {
    return recoverCloudOperation({ ...input, operation: settled });
  }
  return settled;
}

function readFiniteCount(
  details: Record<string, unknown> | null | undefined,
  key: string,
): number | null {
  const value = details?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function formatStatisticsMismatchMessages(
  details: Record<string, unknown> | null | undefined,
  stage: 'preflight' | 'post_apply',
): { message: string; adminMessage: string } {
  const pairs: Array<[string, string, string]> = [
    ['residents', 'actualResidents', 'expectedResidents'],
    ['vendors', 'actualVendors', 'expectedVendors'],
    ['devices', 'actualDevices', 'expectedDevices'],
  ];
  const counts: string[] = [];
  for (const [label, actualKey, expectedKey] of pairs) {
    const actual = readFiniteCount(details, actualKey);
    const expected = readFiniteCount(details, expectedKey);
    if (actual !== null && expected !== null) {
      counts.push(`${label} ${actual}/${expected}`);
    }
  }
  const suffix = 'Try again; if this keeps happening, check DoorKing before sending.';
  const baseLead =
    stage === 'post_apply'
      ? "Changes were applied to DK Cloud, but the lists read back do not match DoorKing's own totals."
      : "The lists read from DK Cloud do not match DoorKing's own totals.";
  const adminLead =
    counts.length > 0
      ? stage === 'post_apply'
        ? `Changes were applied to DK Cloud, but the lists read back do not match DoorKing's own totals (${counts.join(', ')}).`
        : `The lists read from DK Cloud do not match DoorKing's own totals (${counts.join(', ')}).`
      : baseLead;
  return {
    message: `${baseLead} ${suffix}`,
    adminMessage: `${adminLead} ${suffix}`,
  };
}

function formatUnexpectedDeletePanelMessages(
  details: Record<string, unknown> | null | undefined,
  appliedSteps: readonly { kind: string; status: string }[],
): { message: string; adminMessage: string; adminConflicts: CloudConflictItem[] } {
  const tab =
    details?.tab === 'vendor' ? 'vendor' : details?.tab === 'resident' ? 'resident' : 'directory';
  const directoryCode = typeof details?.directoryCode === 'string' ? details.directoryCode : '';
  const deviceNumber = typeof details?.deviceNumber === 'string' ? details.deviceNumber : '';
  const stillPresent = details?.stillPresent;
  const hasEarlierWrites =
    appliedSteps.length > 1 ||
    appliedSteps.some((step) => step.status === 'applied' || step.kind !== 'delete_device');
  const targetLabel =
    deviceNumber !== '' && directoryCode !== ''
      ? `card ${deviceNumber} on ${tab} directory code ${directoryCode}`
      : deviceNumber !== ''
        ? `card ${deviceNumber}`
        : `a ${tab} card`;
  const adminConflicts: CloudConflictItem[] =
    directoryCode !== ''
      ? sanitizeConflicts([{ kind: 'card', directoryCode, fields: ['device'] }])
      : [];

  if (!hasEarlierWrites && stillPresent === true) {
    return {
      message:
        'Not sent, nothing changed. DoorKing showed an unexpected confirmation prompt when removing a card, so the deletion was cancelled. Ask a gate administrator to remove the card by hand on the DoorKing website, then pull and retry.',
      adminMessage: `Not sent, nothing changed. Could not remove ${targetLabel} because DoorKing showed an unexpected confirmation prompt; deletion was cancelled and the card is still present. Remove this card by hand on the DoorKing website, then pull and retry.`,
      adminConflicts,
    };
  }
  if (hasEarlierWrites && stillPresent === true) {
    return {
      message:
        'Earlier changes were saved in DK Cloud, but a later card removal was cancelled because DoorKing showed an unexpected confirmation prompt. Ask a gate administrator to remove that card by hand on the DoorKing website, then pull and retry.',
      adminMessage: `Earlier changes were saved in DK Cloud, but ${targetLabel} was not removed because DoorKing showed an unexpected confirmation prompt; deletion was cancelled and the card is still present. Remove this card by hand on the DoorKing website, then pull and retry.`,
      adminConflicts,
    };
  }
  if (stillPresent === false) {
    return {
      message:
        'DoorKing showed an unexpected confirmation prompt when removing a card, and the card is no longer present on read-back. Check the DoorKing website and pull to confirm the gate state.',
      adminMessage: `DoorKing showed an unexpected confirmation prompt when removing ${targetLabel}, and the card is no longer present on read-back. Check the DoorKing website and pull to confirm the gate state.`,
      adminConflicts,
    };
  }
  return {
    message:
      'DoorKing showed an unexpected confirmation prompt when removing a card, and the card state could not be confirmed. Check the DoorKing website, remove the card by hand if needed, then pull and retry.',
    adminMessage: `DoorKing showed an unexpected confirmation prompt when removing ${targetLabel}, and the card state could not be confirmed. Check the DoorKing website, remove the card by hand if needed, then pull and retry.`,
    adminConflicts,
  };
}

function nonVerifiedError(
  settled: CloudOperationRecord,
  options: {
    operationId: string;
    partialMessage: string;
    zeroWriteMessage: string;
    conflicts?: CloudConflictItem[];
    adminMessage?: string;
    adminConflicts?: CloudConflictItem[];
    recovery?: CloudRecoveryAction;
  },
): DkCloudOperationError {
  const isPartial = settled.status === 'partial_apply';
  return new DkCloudOperationError(
    isPartial ? 'CLOUD_PARTIAL_APPLY' : 'CLOUD_STATE_CONFLICT',
    isPartial ? options.partialMessage : options.zeroWriteMessage,
    {
      recovery: options.recovery ?? 'retry',
      ...(options.conflicts && options.conflicts.length > 0 && { conflicts: options.conflicts }),
      ...(options.adminMessage !== undefined && { adminMessage: options.adminMessage }),
      ...(options.adminConflicts &&
        options.adminConflicts.length > 0 && { adminConflicts: options.adminConflicts }),
      operationId: options.operationId,
    },
  );
}

function errorCodeOf(err: unknown): string {
  if (err instanceof CloudSidecarError) return err.code;
  if (err instanceof Error && 'code' in err && typeof err.code === 'string') return err.code;
  return 'SIDECAR_ERROR';
}

function mapSidecarError(
  err: unknown,
  fallbackCode: JobErrorCode,
  recovery: CloudRecoveryAction,
  operationId: string,
): DkCloudOperationError {
  if (err instanceof CloudSidecarError) {
    const conflicts = sanitizeConflicts(err.details?.conflicts);
    return new DkCloudOperationError(fallbackCode, err.message, {
      status: err.statusCode ?? 502,
      recovery,
      ...(conflicts.length > 0 && { conflicts }),
      operationId,
      cause: err,
    });
  }
  return new DkCloudOperationError(
    fallbackCode,
    err instanceof Error ? err.message : 'DK Cloud sidecar error.',
    { recovery, operationId, cause: err },
  );
}
