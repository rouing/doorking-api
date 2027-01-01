/**
 * @module src/transports/dk-cloud-session
 *
 * Single per-operation sidecar session owning all operation-scoped HTTP calls and monotonic
 * progress state (`applied_steps`, `apply_completed`, and whether completion has already been
 * persisted). Every answer carrying `appliedSteps` or `applyCompleted` is merged and persisted
 * before the method returns, so partial `/lease` and repeated `/apply` answers are never lost,
 * and an already-persisted completion is never re-written.
 */

import {
  CloudOperationStateError,
  markTransmitting,
  recordAppliedSteps,
  recordApplyCompleted,
  recordTransmitEvidence,
  type CloudEvidence,
} from '../cloud-operations.ts';
import type {
  CloudSidecarClient,
  OperationCardNotesResponse,
  OperationLeaseResponse,
} from '../cloud-sidecar-client.ts';
import type {
  AppliedStepRecord,
  CancelOperationResponse,
  CloudStep,
  DkCloudCredentials,
  GateBinding,
  OperationAcceptedResponse,
  OperationProjectionResponse,
  PlannedOwnerBefore,
  SidecarOperationState,
} from '../cloud-wire.ts';
import { markDbError, type Store } from '../db.ts';

interface AppliedProgressState {
  steps: AppliedStepRecord[];
  sig: string;
  applyCompletedObserved: boolean;
  applyCompletedPersisted: boolean;
}

interface TransmitEvidenceState {
  sendTriggered: boolean;
  dataCommSessionId: string | null;
  dataCommSessionIdPersisted: string | null;
  transmitCompletedObserved: boolean;
  transmitCompletedPersisted: boolean;
}

interface OperationProgressSnapshot {
  steps: AppliedStepRecord[];
  applyCompletedObserved: boolean;
  sendTriggered: boolean;
  dataCommSessionId: string | null;
  transmitCompletedObserved: boolean;
}

type CloudOperationSessionStatus = 'preflight' | 'applying' | 'transmit_pending' | 'transmitting';

type CloudSessionClient = Pick<
  CloudSidecarClient,
  | 'startPreflight'
  | 'getOperation'
  | 'getProjection'
  | 'startCardNotes'
  | 'getCardNotes'
  | 'apply'
  | 'transmit'
  | 'renewLease'
  | 'cancel'
>;

interface SessionCallOptions {
  ignoreStateError?: boolean;
}

interface CancellableSessionCallOptions extends SessionCallOptions {
  signal?: AbortSignal;
}

function appliedStepsSignature(steps: readonly AppliedStepRecord[]): string {
  return steps.map((s) => `${s.stepId}:${s.status}`).join('|');
}

/**
 * Pure monotonic step merge: preserves existing order, appends unseen steps, and never downgrades
 * an `applied` step back to `indeterminate`.
 */
function mergeAppliedSteps(
  recorded: readonly AppliedStepRecord[],
  reported: readonly AppliedStepRecord[],
): AppliedStepRecord[] {
  if (reported.length === 0) return [...recorded];
  if (recorded.length === 0) return [...reported];
  const byId = new Map<string, AppliedStepRecord>();
  const order: string[] = [];
  for (const step of recorded) {
    byId.set(step.stepId, step);
    order.push(step.stepId);
  }
  for (const step of reported) {
    const prev = byId.get(step.stepId);
    if (!prev) {
      byId.set(step.stepId, step);
      order.push(step.stepId);
    } else if (prev.status !== 'applied' || step.status === 'applied') {
      byId.set(step.stepId, step);
    }
  }
  return order
    .map((id) => byId.get(id))
    .filter((step): step is AppliedStepRecord => step !== undefined);
}

/**
 * Pure monotonic merge for progress persistence. Writes `completed` only when
 * `apply_completed` has not yet been persisted; once persisted, subsequent new steps use `steps`
 * so `recordApplyCompleted` is never re-issued redundantly.
 */
function mergeAppliedProgress(
  current: AppliedProgressState,
  incomingSteps: readonly AppliedStepRecord[],
  incomingCompleted: boolean,
): { next: AppliedProgressState; write: 'none' | 'steps' | 'completed' } {
  const merged = mergeAppliedSteps(current.steps, incomingSteps);
  const sig = appliedStepsSignature(merged);
  const applyCompletedObserved = current.applyCompletedObserved || incomingCompleted;
  const stepsChanged = merged.length > 0 && sig !== current.sig;
  const needPersistCompleted = applyCompletedObserved && !current.applyCompletedPersisted;
  const next: AppliedProgressState = {
    steps: merged,
    sig,
    applyCompletedObserved,
    applyCompletedPersisted: current.applyCompletedPersisted,
  };
  if (!stepsChanged && !needPersistCompleted) return { next, write: 'none' };
  return { next, write: needPersistCompleted ? 'completed' : 'steps' };
}

/** Per-operation facade that owns all operation-scoped sidecar calls and progress persistence. */
export interface CloudOperationSession {
  readonly operationId: string;
  setStatus: (status: CloudOperationSessionStatus) => void;
  status: () => CloudOperationSessionStatus;
  sawStateConflict: () => boolean;
  snapshot: () => OperationProgressSnapshot;
  mergeEvidence: (evidence: CloudEvidence) => CloudEvidence;
  startPreflight: (input: {
    operationId: string;
    credentials: DkCloudCredentials;
    binding: GateBinding;
    gridReadTimeoutMs: number;
    grantUntil: number;
  }) => Promise<OperationAcceptedResponse>;
  get: (opts?: SessionCallOptions) => Promise<SidecarOperationState>;
  projection: (
    phase: 'preflight' | 'applied',
    opts?: { signal?: AbortSignal },
  ) => Promise<OperationProjectionResponse>;
  startCardNotes: (
    phase: 'preflight_ready' | 'applied',
    owners: ReadonlyArray<{ tab: 'resident' | 'vendor'; directoryCode: string }>,
    ownerTimeoutMs: number,
    grantUntil: number,
    opts?: CancellableSessionCallOptions,
  ) => Promise<OperationAcceptedResponse>;
  getCardNotes: (
    phase: 'preflight_ready' | 'applied',
    opts?: CancellableSessionCallOptions,
  ) => Promise<OperationCardNotesResponse>;
  apply: (
    input: {
      credentials: DkCloudCredentials;
      binding: GateBinding;
      owners: PlannedOwnerBefore[];
      steps: CloudStep[];
      transferMode: 'delta' | 'full';
      stepTimeoutMs: number;
      grantUntil: number;
    },
    opts?: SessionCallOptions,
  ) => Promise<OperationAcceptedResponse>;
  transmit: (
    input: {
      credentials: DkCloudCredentials;
      binding: GateBinding;
      transferMode: 'delta' | 'full';
      deadlineAt: Date;
      settleDeadlineAt: Date;
      grantUntil: number;
    },
    opts?: SessionCallOptions,
  ) => Promise<OperationAcceptedResponse>;
  lease: (
    grantUntil: number,
    opts?: CancellableSessionCallOptions,
  ) => Promise<OperationLeaseResponse>;
  cancel: (opts?: SessionCallOptions) => Promise<CancelOperationResponse>;
  /** Best-effort sidecar cancel after a DB error or failed settlement; does not touch progress state. */
  cancelBestEffort: () => Promise<void>;
}

/** Inputs to {@link createCloudOperationSession}. */
export interface CreateCloudOperationSessionInput {
  store: Store;
  client: CloudSessionClient;
  operationId: string;
  initialStatus: CloudOperationSessionStatus;
  initialSteps?: readonly AppliedStepRecord[];
  initialApplyCompleted?: boolean;
  initialSendTriggered?: boolean;
  initialDataCommSessionId?: string | null;
  initialTransmitCompleted?: boolean;
}

/**
 * Creates one {@link CloudOperationSession} initialized from the operation's current DB row.
 * Callers must pass the session (never the raw client) into downstream polling, lease renewal,
 * card-note reading, cancellation, and recovery helpers.
 */
export function createCloudOperationSession(
  input: CreateCloudOperationSessionInput,
): CloudOperationSession {
  const { store, client, operationId } = input;
  let status: CloudOperationSessionStatus = input.initialStatus;
  const initialSteps = input.initialSteps ? [...input.initialSteps] : [];
  const initialCompleted = input.initialApplyCompleted === true;
  let progress: AppliedProgressState = {
    steps: initialSteps,
    sig: appliedStepsSignature(initialSteps),
    applyCompletedObserved: initialCompleted,
    applyCompletedPersisted: initialCompleted,
  };
  const initialDataCommId = input.initialDataCommSessionId ?? null;
  const initialTransmitDone = input.initialTransmitCompleted === true;
  let transmitState: TransmitEvidenceState = {
    sendTriggered: input.initialSendTriggered === true || input.initialStatus === 'transmitting',
    dataCommSessionId: initialDataCommId,
    dataCommSessionIdPersisted: initialDataCommId,
    transmitCompletedObserved: initialTransmitDone,
    transmitCompletedPersisted: initialTransmitDone,
  };
  let stateConflictSeen = false;

  const persistDbWrite = async (fn: () => Promise<void>, opts?: SessionCallOptions) => {
    try {
      await fn();
    } catch (err) {
      if (err instanceof CloudOperationStateError) {
        if (opts?.ignoreStateError) {
          stateConflictSeen = true;
          return false;
        }
        throw err;
      }
      throw markDbError(err);
    }
    return true;
  };

  const ingest = async (
    incomingSteps: readonly AppliedStepRecord[],
    incomingCompleted: boolean,
    opts?: SessionCallOptions,
    incomingTransmit?: {
      phase?: string;
      sendTriggered?: boolean;
      dataCommSessionId?: string | null;
    },
  ): Promise<void> => {
    const merged = mergeAppliedProgress(progress, incomingSteps, incomingCompleted);
    // Always merge answers in memory; persist to DB only while in `applying`.
    if (status === 'applying' && merged.write !== 'none') {
      const ok = await persistDbWrite(async () => {
        if (merged.write === 'completed') {
          await recordApplyCompleted(store, operationId, merged.next.steps);
          progress = { ...merged.next, applyCompletedPersisted: true };
        } else {
          await recordAppliedSteps(store, operationId, merged.next.steps);
          progress = merged.next;
        }
      }, opts);
      if (!ok) return;
    } else {
      progress = merged.next;
    }

    if (!incomingTransmit) return;
    // On POST /transmit 202 the sidecar sets phase='transmitting' before #btnOK is clicked;
    // only explicit sendTriggered=true or phase='transmit_complete' proves the send started.
    const nextTriggered =
      transmitState.sendTriggered ||
      incomingTransmit.sendTriggered === true ||
      incomingTransmit.phase === 'transmit_complete';
    const nextDataCommId =
      transmitState.dataCommSessionId ??
      (incomingTransmit.dataCommSessionId ? incomingTransmit.dataCommSessionId : null);
    const nextTransmitDone =
      transmitState.transmitCompletedObserved || incomingTransmit.phase === 'transmit_complete';
    const nextState: TransmitEvidenceState = {
      sendTriggered: nextTriggered,
      dataCommSessionId: nextDataCommId,
      dataCommSessionIdPersisted: transmitState.dataCommSessionIdPersisted,
      transmitCompletedObserved: nextTransmitDone,
      transmitCompletedPersisted: transmitState.transmitCompletedPersisted,
    };

    if (status === 'transmit_pending' && nextTriggered) {
      await persistDbWrite(async () => {
        await markTransmitting(store, operationId, {
          dataCommSessionId: nextDataCommId,
          transmitCompleted: nextTransmitDone,
        });
        status = 'transmitting';
        transmitState = {
          ...nextState,
          dataCommSessionIdPersisted: nextDataCommId,
          transmitCompletedPersisted: nextTransmitDone,
        };
      }, opts);
      return;
    }

    if (status === 'transmitting') {
      const newReceipt =
        nextDataCommId !== null && transmitState.dataCommSessionIdPersisted === null;
      const newDone = nextTransmitDone && !transmitState.transmitCompletedPersisted;
      if (newReceipt || newDone) {
        await persistDbWrite(async () => {
          await recordTransmitEvidence(store, operationId, {
            dataCommSessionId: nextDataCommId,
            transmitCompleted: nextTransmitDone,
          });
          transmitState = {
            ...nextState,
            dataCommSessionIdPersisted: nextDataCommId,
            transmitCompletedPersisted: nextTransmitDone,
          };
        }, opts);
        return;
      }
    }

    transmitState = nextState;
  };

  return {
    operationId,
    setStatus: (nextStatus) => {
      status = nextStatus;
      if (nextStatus === 'transmitting') {
        transmitState = { ...transmitState, sendTriggered: true };
      }
    },
    status: () => status,
    sawStateConflict: () => stateConflictSeen,
    snapshot: () => ({
      steps: [...progress.steps],
      applyCompletedObserved: progress.applyCompletedObserved,
      sendTriggered: transmitState.sendTriggered,
      dataCommSessionId: transmitState.dataCommSessionId,
      transmitCompletedObserved: transmitState.transmitCompletedObserved,
    }),
    mergeEvidence: (evidence) => {
      const mergedSteps = mergeAppliedSteps(progress.steps, evidence.appliedSteps ?? []);
      const dataCommSessionId =
        transmitState.dataCommSessionId ?? evidence.dataCommSessionId ?? null;
      const transmitCompleted =
        transmitState.transmitCompletedObserved ||
        (evidence.kind === 'authoritative'
          ? evidence.phase === 'transmit_complete'
          : evidence.transmitCompleted === true);
      if (evidence.kind === 'authoritative') {
        const phase =
          transmitCompleted &&
          (status === 'transmit_pending' || status === 'transmitting') &&
          evidence.phase !== 'transmit_complete'
            ? 'transmit_complete'
            : evidence.phase;
        return {
          ...evidence,
          phase,
          appliedSteps: mergedSteps,
          applyCompleted: progress.applyCompletedObserved || evidence.applyCompleted === true,
          sendTriggered:
            transmitState.sendTriggered || evidence.sendTriggered === true
              ? true
              : evidence.sendTriggered,
          dataCommSessionId,
        };
      }
      return {
        ...evidence,
        appliedSteps: mergedSteps,
        dataCommSessionId,
        transmitCompleted,
        evidenceComplete: evidence.evidenceComplete === true || transmitCompleted,
      };
    },
    startPreflight: (payload) => client.startPreflight(payload),
    get: async (opts) => {
      const res = await client.getOperation(operationId);
      await ingest(res.appliedSteps, res.applyCompleted === true || res.phase === 'applied', opts, {
        phase: res.phase,
        sendTriggered: res.sendTriggered,
        dataCommSessionId: res.dataCommSessionId,
      });
      return res;
    },
    projection: (phase, opts) => client.getProjection(operationId, phase, opts),
    startCardNotes: async (phase, owners, ownerTimeoutMs, grantUntil, opts) => {
      const res = await client.startCardNotes(
        operationId,
        phase,
        owners,
        ownerTimeoutMs,
        grantUntil,
        opts?.signal ? { signal: opts.signal } : undefined,
      );
      await ingest(res.appliedSteps, res.applyCompleted === true || res.phase === 'applied', opts, {
        phase: res.phase,
      });
      return res;
    },
    getCardNotes: async (phase, opts) => {
      const res = await client.getCardNotes(
        operationId,
        phase,
        opts?.signal ? { signal: opts.signal } : undefined,
      );
      await ingest(res.appliedSteps, res.applyCompleted === true || res.phase === 'applied', opts, {
        phase: res.phase,
      });
      return res;
    },
    apply: async (payload, opts) => {
      const res = await client.apply(operationId, payload);
      await ingest(res.appliedSteps, res.applyCompleted === true || res.phase === 'applied', opts, {
        phase: res.phase,
      });
      return res;
    },
    transmit: async (payload, opts) => {
      const res = await client.transmit(operationId, payload);
      await ingest(res.appliedSteps, res.applyCompleted === true || res.phase === 'applied', opts, {
        phase: res.phase,
      });
      return res;
    },
    lease: async (grantUntil, opts) => {
      const res = await client.renewLease(
        operationId,
        grantUntil,
        opts?.signal ? { signal: opts.signal } : undefined,
      );
      await ingest(res.appliedSteps, res.applyCompleted === true || res.phase === 'applied', opts, {
        phase: res.phase,
      });
      return res;
    },
    cancel: async (opts) => {
      const res = await client.cancel(operationId);
      await ingest(res.appliedSteps, res.applyCompleted === true, opts, {
        phase: res.phase,
      });
      return res;
    },
    cancelBestEffort: async () => {
      await client.cancel(operationId).catch(() => {});
    },
  };
}
