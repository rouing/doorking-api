/**
 * @module web/jobs/transfers-core
 *
 * Core gate transfer lifecycle: status/SSE emitters, session request builder, job runner, login checks, and relay pulses.
 */
import * as dk from '../../index.ts';
import { endOperationForBindingChange } from '../../src/cloud-operations.ts';
import { BRIDGE_IN_USE } from '../../src/transports/bridge-stream.ts';
import type { GateRole } from '../../src/types.ts';
import type {
  Gate,
  JobEventPayload,
  JobInfo,
  JobState,
  PortalStatus,
  PullSteps,
  SessionRequest,
} from '../context.ts';
import {
  MAX_JOB_LOG,
  mergeDormantNotes,
  normalizeSessionConfig,
  type FrozenSessionConfig,
} from './helpers.ts';
import type { ContextModule } from '../context.ts';
import type { EditingModule } from '../editing.ts';
import type { MailModule } from '../mail.ts';
import type { GateSyncReason, PushModule } from '../push.ts';
import type { SnapshotsModule } from '../snapshots.ts';
import type { WebhooksModule } from '../webhooks.ts';
import { logger, withLogContext } from '../../src/logging.ts';
import type { AlexaNotifier } from './alexa-notifier.ts';
import {
  DELETING_GATE_TEXT,
  EXPIRY_RELEASE_TIMEOUT_MS,
  type AccountHold,
  type LockManager,
} from './lock-manager.ts';

export interface ClaimOwner {
  signal: AbortSignal;
  confirm: () => Promise<void>;
  setSendResult?: (result: JobState['sendResult']) => void;
  addNotes?: (notes: dk.DormantNote[]) => void;
}

export type JobsDeps = ContextModule &
  EditingModule &
  MailModule &
  PushModule &
  SnapshotsModule &
  WebhooksModule & { alexaNotifier?: AlexaNotifier };

export interface PullSendBridge {
  jobStatusFor: (gate: Gate) => {
    available: boolean;
    busyReason?: string;
    percent: number | null;
    phase: string | null;
  };
  finishAdding: (
    gate: Gate,
    job: JobState,
    pullErr: Error | null,
    log: (line: string) => void,
  ) => Promise<boolean>;
  startPull: (
    gate: Gate,
    what: dk.PullKind,
    claim: AccountHold,
    info?: JobInfo,
    steps?: PullSteps,
  ) => Promise<JobState>;
}

function bridgeStickUpdating(
  bridgeLinks: ContextModule['bridgeLinks'],
  deviceId: string | undefined,
): boolean {
  if (!deviceId) return false;
  const live = bridgeLinks?.statusOf(deviceId);
  return Boolean(
    live?.stickUpdate || live?.radio === 'updating' || live?.radio === 'replug_needed',
  );
}

export function isBridgeOffline(
  deps: Pick<ContextModule, 'bridgeLinks' | 'config'>,
  gate: Gate,
): boolean {
  if (gate.connType !== 'serial_bridge') return false;
  if (!deps.config.transports.bridge.enabled) return true;
  if (!gate.bridgeDevice) return true;
  if (bridgeStickUpdating(deps.bridgeLinks, gate.bridgeDevice)) return true;
  if (deps.bridgeLinks?.isReady(gate.bridgeDevice)) return false;
  return !(deps.bridgeLinks?.isInStartupGrace() ?? false);
}

export function createTransfersCore(
  deps: JobsDeps,
  connections: LockManager,
  getPullSend: () => PullSendBridge,
) {
  const {
    alexaNotifier,
    asGate,
    baseCapsOf,
    bridgeLinks,
    capsOf,
    config,
    connTypeChangeRefusal,
    defaults,
    emitGateChanged,
    emitWebhook,
    gateAlert,
    gateEvents,
    logged,
    prefsOf,
    sendGateSyncPush,
    store,
  } = deps;
  const { transportFor } = deps;
  const {
    jobs,
    accountBusyLocal,
    lockKeyOf,
    acquireAccount,
    adoptClaim,
    beginWork,
    clearBuzzTimer,
    currentJob,
    isDeleting,
    releaseAccountAsync,
    requireSameConnection,
    setLeaseExpiryHandler,
    trackBuzzTimer,
    trackWork,
    withAccount,
  } = connections;

  function isBridgeStickUpdating(deviceId: string | undefined): boolean {
    return bridgeStickUpdating(bridgeLinks, deviceId);
  }

  function bridgeOffline(gate: Gate): boolean {
    return isBridgeOffline(deps, gate);
  }

  function publicJobSnapshot(
    source: JobState,
    status: PortalStatus,
    options?: { isAdmin?: boolean },
  ): JobEventPayload {
    const { account: _account, lease: _lease, adminError, adminConflicts, ...job } = source;
    const isAdmin = options?.isAdmin === true;
    return {
      ...job,
      log: isAdmin ? job.log : job.log.map(dk.scrubLinkTargets),
      ...(isAdmin && adminError !== undefined ? { error: adminError } : {}),
      ...(isAdmin && adminConflicts?.length ? { conflicts: adminConflicts } : {}),
      percent: job.state === 'running' ? status.percent : null,
      phase: job.state === 'running' ? status.phase : null,
    };
  }

  function publicJobFor(gate: Gate, options?: { isAdmin?: boolean }): JobEventPayload {
    const current = currentJob(gate.phoneNumber);
    const status = getPullSend().jobStatusFor(gate);
    if (current.state !== 'idle' && !current.adding) {
      return publicJobSnapshot(current, status, options);
    }
    const busyNow = accountBusyLocal(gate);
    const showStatus = busyNow || bridgeOffline(gate);
    return {
      state: 'idle',
      log: [],
      busyElsewhere: busyNow,
      percent: showStatus ? status.percent : null,
      phase: showStatus ? status.phase : null,
      ...(bridgeOffline(gate) ? { linkOffline: true as const } : {}),
    };
  }

  function emitAccountStatus(gate: Gate, status: PortalStatus): void {
    const account = lockKeyOf(gate);
    if (account) gateEvents.emitForAccount(account, gate.phoneNumber, { type: 'status', status });
  }

  function localSyncTag(gate: Pick<dk.GateRecord, 'connType'> | null | undefined): string {
    const fallback = Boolean(gate && !dk.isClientConnType(gate.connType));
    return fallback ? ' (Web Serial on-site fallback)' : ' (Web Serial)';
  }

  function emitJobAndStatus(gate: Gate): void {
    const status = getPullSend().jobStatusFor(gate);
    gateEvents.emit(gate.phoneNumber, { type: 'job', job: publicJobFor(gate), status });
  }

  /**
   * Removes a finished (`done` or `failed`) job so stale errors, conflicts, or recovery actions
   * from a previous binding or connection are no longer served by `GET /job`. Only the exact
   * captured `expected` job instance is removed. Never touches a `running` job or History entries.
   */
  function clearFinishedJob(gate: Gate, expected: JobState): boolean {
    const job = currentJob(gate.phoneNumber);
    if (job.state === 'idle' || job.state === 'running') return false;
    if (job !== expected) return false;
    jobs.delete(gate.phoneNumber);
    return true;
  }

  /**
   * Single settlement path for every committed gate connection, board profile, or DK Cloud binding
   * change. Captures the current job under `withAccount`, runs `commit`, clears only that finished
   * job instance before releasing the claim when `clearJob` is true, and emits the `gate` SSE
   * event plus `job` (if cleared) or `status` (if `emitStatus`) immediately after release.
   */
  interface GateSettlement {
    saved?: dk.GateRecord;
    clearJob?: boolean;
    emitGate?: boolean;
    emitStatus?: boolean;
  }
  type GateConnectionChangeOutcome<T> =
    | { committed: false; value: T }
    | (GateSettlement & {
        committed: true;
        value: T;
        otherGate?: GateSettlement & { gate: Gate };
      });

  async function runGateConnectionChange<T>(
    gate: Gate,
    commit: (claim: AccountHold) => Promise<GateConnectionChangeOutcome<T>>,
    opts?: { also?: Gate; alsoGate?: Gate },
  ): Promise<T> {
    let clearedJob = false;
    let clearedOtherJob = false;
    const finalOutcome = await withAccount(
      gate,
      async (claim) => {
        const staleJob = currentJob(gate.phoneNumber);
        const otherStaleJob = opts?.alsoGate ? currentJob(opts.alsoGate.phoneNumber) : null;
        const result = await commit(claim);
        if (result.committed) {
          if (result.clearJob) {
            const savedGate = result.saved ? asGate(result.saved, gate.role, gate.actor) : gate;
            clearedJob = clearFinishedJob(savedGate, staleJob);
          }
          if (
            result.otherGate?.clearJob &&
            otherStaleJob &&
            result.otherGate.gate.phoneNumber === opts?.alsoGate?.phoneNumber
          ) {
            const otherGate = result.otherGate.saved
              ? asGate(
                  result.otherGate.saved,
                  result.otherGate.gate.role,
                  result.otherGate.gate.actor,
                )
              : result.otherGate.gate;
            clearedOtherJob = clearFinishedJob(otherGate, otherStaleJob);
          }
        }
        return result;
      },
      opts,
    );
    const emitSettled = async (
      baseGate: Gate,
      settlement: GateSettlement,
      didClearJob: boolean,
    ): Promise<void> => {
      const targetGate = settlement.saved
        ? asGate(settlement.saved, baseGate.role, baseGate.actor)
        : baseGate;
      if (settlement.emitGate) {
        await emitGateChanged(baseGate.phoneNumber, settlement.saved).catch(
          logged('server', 'Gate change event not emitted'),
        );
      }
      if (didClearJob) {
        emitJobAndStatus(targetGate);
      } else if (settlement.emitStatus) {
        gateEvents.emit(baseGate.phoneNumber, {
          type: 'status',
          status: getPullSend().jobStatusFor(targetGate),
        });
      }
    };
    if (finalOutcome.committed) {
      await emitSettled(gate, finalOutcome, clearedJob);
      if (finalOutcome.otherGate) {
        await emitSettled(finalOutcome.otherGate.gate, finalOutcome.otherGate, clearedOtherJob);
      }
    }
    return finalOutcome.value;
  }

  setLeaseExpiryHandler(async (phone, failedJob, expiredLease) => {
    let rec: dk.GateRecord | null = null;
    let getGateTimer: ReturnType<typeof setTimeout> | undefined;
    const gateRead = dk.getGate(store, phone).catch((err: unknown) => {
      logger('gate')
        .error`Gate ${phone}: expired lease gate lookup failed: ${(err as Error).message}`;
      return null;
    });
    try {
      rec = await Promise.race([
        gateRead,
        new Promise<null>((resolve) => {
          getGateTimer = setTimeout(() => resolve(null), EXPIRY_RELEASE_TIMEOUT_MS);
          getGateTimer.unref();
        }),
      ]);
    } finally {
      if (getGateTimer) clearTimeout(getGateTimer);
    }
    // Always publish from the explicit failedJob snapshot (never re-read currentJob), even if
    // getGate failed, returned null, or timed out, so old-failed strictly precedes new-running.
    const status: PortalStatus = rec
      ? getPullSend().jobStatusFor(asGate(rec, 'admin', expiredLease.actor))
      : { available: true, percent: null, phase: null };
    gateEvents.emit(phone, {
      type: 'job',
      job: publicJobSnapshot(failedJob, status),
      status,
    });
    trackWork(
      (async () => {
        try {
          const tag = localSyncTag(rec);
          logger('gate')
            .warn`Gate ${phone}: local RS-232 ${expiredLease.what} timed out (phase=${expiredLease.phase}, actor=${expiredLease.actor})`;
          const action =
            expiredLease.what === 'send'
              ? 'send'
              : expiredLease.what === 'relays'
                ? 'relay'
                : 'pull';
          const summary =
            expiredLease.what === 'send'
              ? 'Send to gate failed'
              : expiredLease.what === 'relays'
                ? `Local RS-232 relay command${tag}`
                : `Pulled ${expiredLease.what}${tag}`;
          const expiredSendNotes =
            expiredLease.what === 'send' ? expiredLease.preparedSend?.notes : undefined;
          await dk
            .addEvent(store, phone, {
              user: expiredLease.actor,
              action,
              what: expiredLease.what,
              summary,
              result: 'failed',
              error: failedJob.error,
              ...(expiredSendNotes?.length && { notes: expiredSendNotes }),
            })
            .catch(logged('server', 'History not saved'));
          void sendGateSyncPush(phone, 'job_done');
          if (
            expiredLease.what === 'send' &&
            (expiredLease.phase === 'writing' || expiredLease.phase === 'verifying')
          ) {
            emitWebhook(phone, 'send.failed', {
              actor: expiredLease.actor,
              scheduled: false,
              error: failedJob.error || null,
            });
            await gateAlert(
              phone,
              'Send to gate failed',
              `Started by ${expiredLease.actor}${tag}. Error: ${failedJob.error}`,
              'gateFailures',
            ).catch(logged('email', 'Gate alert not sent'));
          }
        } catch (err) {
          logger('gate')
            .error`Gate ${phone}: expired lease cleanup failed: ${(err as Error).message}`;
        }
      })(),
    );
  });

  /** Broadcasts a relay/status change over SSE (gate + shared DKS account), optionally FCM sync push, and Alexa events. */
  function broadcastRelayChange(
    gate: Gate,
    reason: GateSyncReason | 'buzz_open' = 'relay_changed',
    {
      push = true,
      relays,
      cause,
      recordCause,
      useOpenerCause,
    }: {
      push?: boolean;
      relays?: readonly number[];
      cause?: dk.AlexaChangeCause;
      recordCause?: dk.AlexaChangeCause;
      useOpenerCause?: boolean;
    } = {},
  ): void {
    const status = getPullSend().jobStatusFor(gate);
    gateEvents.emit(gate.phoneNumber, { type: 'status', status });
    gateEvents.emit(gate.phoneNumber, { type: 'relay', reason });
    emitAccountStatus(gate, status);
    if (push && reason !== 'buzz_open') void sendGateSyncPush(gate.phoneNumber, reason);
    alexaNotifier?.notifyRelayState(gate, { relays, cause, recordCause, useOpenerCause });
  }
  /**
   * The gate-match config lives in the gate-scoped prefs (keyed by phone number), set under System Settings.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param what - Transfer kind (`residents`, `transactions`, `send`, or `snapshots`).
   * @param [extra] - Additional text or options.
   * @returns Promise resolving to `SessionRequest`.
   * @throws HTTP 409 error on invalid input or conflict.
   */
  async function sessionRequest(
    gate: Gate,
    what: string,
    extra: dk.SessionOptions = {},
    frozenConfig?: FrozenSessionConfig,
  ): Promise<SessionRequest> {
    const direct = dk.isDirectConnType(gate.connType);
    if (!direct && (!gate.user || !gate.password))
      throw dk.httpError(
        'This gate has no DKS login yet. A gate admin can set it in System Settings → Gate login.',
        409,
      );
    const resolved =
      frozenConfig ??
      normalizeSessionConfig(gate, await prefsOf(gate.phoneNumber), defaults, capsOf(gate));
    return dk.buildSessionRequest(what, {
      siteName: resolved.siteName,
      memorySize: resolved.memorySize,
      areaCodes: resolved.areaCodes,
      antiPassBack: resolved.antiPassBack,
      interface1816: resolved.interface1816,
      dialDelay: resolved.dialDelay,
      modelNumber: resolved.modelNumber,
      memPlus: resolved.memPlus,
      ...extra,
      user: direct ? gate.connType : gate.user,
      password: direct ? gate.connType : gate.password,
      phoneNumber: dk.wirePhoneOf(gate),
      masterCode: gate.masterCode,
      connType: gate.connType,
    });
  }
  /**
   * Starts a gate connection (its DKS account must be free, see busy): the job is claimed at once, then makeRequest() builds the DKS session request and
   * run(log, request) does the work. The job's state and log are read via GET .../job.
   * When it ends, it is recorded in the gate's history (info adds fields to that entry; scheduled: true marks a
   * scheduled transfer). Returns a promise of the finished job.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param what - Transfer kind (`residents`, `transactions`, `send`, or `snapshots`).
   * @param makeRequest - `() => Promise<SessionRequest>` value.
   * @param run - Run.
   * @param [info] - Additional job or audit metadata.
   * @returns Promise resolving to `JobState`.
   */
  function startJob(
    gate: Gate,
    what: string,
    claim: AccountHold,
    makeRequest: () => Promise<SessionRequest>,
    run: (
      log: (line: string) => void,
      request: SessionRequest,
      owner: ClaimOwner,
    ) => Promise<void | {
      sendResult?: NonNullable<JobState['sendResult']>;
      error?: string;
      errorCode?: JobState['errorCode'];
    }>,
    info: JobInfo & { notes?: dk.DormantNote[] } = {},
  ): Promise<JobState> {
    if (isDeleting(gate.phoneNumber)) {
      void releaseAccountAsync(claim, 'failed');
      throw dk.httpError(DELETING_GATE_TEXT, 409);
    }
    if (!capsOf(gate).serverInitiated) {
      void releaseAccountAsync(claim, 'failed');
      throw dk.httpError(dk.LOCAL_SERIAL_ONLY, 409);
    }
    const { signal, confirm, release } = adoptClaim(claim);
    const id = info.id ?? crypto.randomUUID();
    const startedAt = new Date();
    const job: JobState = {
      id,
      state: 'running',
      what,
      phoneNumber: gate.phoneNumber,
      user: gate.actor,
      account: lockKeyOf(gate),
      startedAt,
      log: [],
      ...(info.adding && { adding: true }),
    };
    jobs.delete(gate.phoneNumber); // so the newest job is last (addingJobOf)
    jobs.set(gate.phoneNumber, job);
    const emitJobUpdate = () => {
      if (info.adding) return;
      const status = getPullSend().jobStatusFor(gate);
      gateEvents.emit(gate.phoneNumber, { type: 'job', job: publicJobFor(gate), status });
      emitAccountStatus(gate, status);
    };
    emitJobUpdate();
    /**
     * Each job line also goes to the server log (the job keeps the last MAX_JOB_LOG lines), except a status repeated while the gate is polled.
     */
    let lastLine = '';
    const log = (line: string) => {
      job.log.push(`${new Date().toLocaleTimeString('en-US')}  ${line}`);
      if (job.log.length > MAX_JOB_LOG) job.log.shift(); // the page fetches the whole log every 3 s
      if (line !== lastLine)
        logger('gate')[
          line.startsWith('Error') ? 'error' : 'info'
        ]`Gate ${gate.phoneNumber}: ${line}`;
      lastLine = line;
      emitJobUpdate();
    };
    let runSendResult: JobState['sendResult'] = info.initialSendResult;
    let outcomeError: string | undefined;
    let outcomeErrorCode: JobState['errorCode'];
    let outcomeNotes: dk.DormantNote[] = [];
    const setSendResult = (result: JobState['sendResult']) => {
      runSendResult = result;
    };
    const addNotes = (notes: dk.DormantNote[]) => {
      if (notes.length > 0) outcomeNotes = mergeDormantNotes(outcomeNotes, notes);
    };
    // Every log line of the connection, here and in src/, carries its job id and gate (LogTape context).
    return withLogContext({ job: id.slice(0, 8), gate: gate.phoneNumber, what }, () =>
      (async () => {
        const request = await makeRequest();
        log(
          `Starting ${info.scheduled ? 'scheduled ' : ''}${what === 'send' ? 'send' : `${what} pull`} by ${gate.actor}: ${JSON.stringify(dk.maskRequest(request, gate.user))}`,
        );
        const result = await run(log, request, { signal, confirm, setSendResult, addNotes });
        if (result?.sendResult !== undefined) {
          runSendResult = result.sendResult;
          if (result.error !== undefined) outcomeError = result.error;
          if (result.errorCode !== undefined) outcomeErrorCode = result.errorCode;
        }
      })()
        .then(
          () =>
            null as
              | (Error & {
                  code?: string;
                  recovery?: JobState['recovery'];
                  accountFenceUntil?: string;
                  stoppedBeforeSend?: boolean;
                  conflicts?: JobState['conflicts'];
                  adminMessage?: string;
                  adminConflicts?: JobState['conflicts'];
                })
              | null,
          (err: Error) => {
            const {
              status,
              code,
              recovery,
              accountFenceUntil,
              stoppedBeforeSend,
              conflicts,
              adminMessage,
              adminConflicts,
            } = err as {
              status?: number;
              code?: string;
              recovery?: JobState['recovery'];
              accountFenceUntil?: Date | string;
              stoppedBeforeSend?: boolean;
              conflicts?: unknown;
              adminMessage?: string;
              adminConflicts?: unknown;
            };
            const fenceIso =
              accountFenceUntil instanceof Date
                ? accountFenceUntil.toISOString()
                : typeof accountFenceUntil === 'string'
                  ? accountFenceUntil
                  : undefined;
            const safeConflicts = dk.sanitizeConflicts(conflicts);
            const safeAdminConflicts = dk.sanitizeConflicts(adminConflicts);
            const safe = Object.assign(new Error(dk.scrubLinkTargets(err.message)), {
              status,
              code,
              ...(recovery && { recovery }),
              ...(fenceIso && { accountFenceUntil: fenceIso }),
              ...(stoppedBeforeSend !== undefined && { stoppedBeforeSend }),
              ...(safeConflicts.length > 0 && { conflicts: safeConflicts }),
              ...(typeof adminMessage === 'string' && {
                adminMessage: dk.scrubLinkTargets(adminMessage),
              }),
              ...(safeAdminConflicts.length > 0 && { adminConflicts: safeAdminConflicts }),
            });
            log(`Error: ${safe.message}`);
            return safe;
          },
        )
        .then(async (pullErr) => {
          let added = true;
          let nextState: 'done' | 'failed';
          let nextError: string | undefined;
          let nextAdminError: string | undefined;
          let nextErrorCode: JobState['errorCode'];
          let nextRecovery: JobState['recovery'];
          let nextAccountFenceUntil: string | undefined;
          let nextConflicts: JobState['conflicts'];
          let nextAdminConflicts: JobState['conflicts'];
          if (info.adding) {
            added = await getPullSend().finishAdding(gate, job, pullErr, log);
            nextState = added ? 'done' : 'failed';
          } else if (pullErr) {
            nextError = pullErr.message;
            if (pullErr.adminMessage !== undefined) nextAdminError = pullErr.adminMessage;
            if (dk.isAllowedJobErrorCode(pullErr.code)) {
              nextErrorCode = pullErr.code;
            }
            if (pullErr.recovery) nextRecovery = pullErr.recovery;
            if (pullErr.accountFenceUntil !== undefined) {
              nextAccountFenceUntil = pullErr.accountFenceUntil;
            }
            if (pullErr.stoppedBeforeSend === true) {
              runSendResult = 'stoppedBeforeSend';
            } else if (pullErr.stoppedBeforeSend === false) {
              runSendResult = undefined;
            }
            if (pullErr.conflicts?.length) nextConflicts = pullErr.conflicts;
            if (pullErr.adminConflicts?.length) nextAdminConflicts = pullErr.adminConflicts;
            nextState = 'failed';
          } else {
            if (runSendResult === 'earlierSendArrivedChangesLeft') {
              nextState = 'failed';
              if (outcomeError !== undefined) nextError = outcomeError;
              if (outcomeErrorCode !== undefined) nextErrorCode = outcomeErrorCode;
            } else {
              nextState = 'done';
            }
          }
          // Release DB job + advisory lock + relayCalls before publishing terminal state so a client
          // observing done/failed never hits a transient 409 on the next request.
          const donePostJob = beginWork();
          try {
            await release(nextState);
            if (nextError !== undefined) job.error = nextError;
            if (nextAdminError !== undefined) job.adminError = nextAdminError;
            if (nextErrorCode !== undefined) job.errorCode = nextErrorCode;
            if (nextRecovery !== undefined) job.recovery = nextRecovery;
            if (nextAccountFenceUntil !== undefined) job.accountFenceUntil = nextAccountFenceUntil;
            if (nextConflicts !== undefined) job.conflicts = nextConflicts;
            if (nextAdminConflicts !== undefined) job.adminConflicts = nextAdminConflicts;
            if (what === 'send' && runSendResult !== undefined) job.sendResult = runSendResult;
            job.state = nextState;
            const finishedAt = new Date();
            job.finishedAt = finishedAt;
            emitJobUpdate();
            logger('gate')
              .info`Gate ${gate.phoneNumber}: ${what} ${info.scheduled ? '(scheduled) ' : ''}${job.state} after ${Math.round((finishedAt.getTime() - startedAt.getTime()) / 1000)} s`;
            if (info.adding && !added) return job;
            void sendGateSyncPush(gate.phoneNumber, 'job_done');
            const sendResult = what === 'send' ? job.sendResult : undefined;
            const checkedLastSend =
              sendResult === 'earlierSendArrived' || sendResult === 'earlierSendArrivedChangesLeft';
            if (sendResult === 'earlierSendArrivedChangesLeft' && info.residentSelfService) {
              await gateAlert(
                gate.phoneNumber,
                'Resident changes waiting to send',
                'Resident changes are waiting. Please review and click Send to gate.',
                'residentChanges',
              ).catch(logged('email', 'Resident change alert not sent'));
            } else if (
              what === 'send' &&
              job.state === 'failed' &&
              !info.scheduled &&
              sendResult !== 'earlierSendArrivedChangesLeft'
            ) {
              await gateAlert(
                gate.phoneNumber,
                'Send to gate failed',
                `Started by ${gate.actor}. Error: ${job.error}`,
                'gateFailures',
              ).catch(logged('email', 'Gate alert not sent'));
            }
            if (what === 'send' && job.state === 'done' && !checkedLastSend) {
              if (info.residentSelfService) {
                await gateAlert(
                  gate.phoneNumber,
                  'Resident self-service changes sent to gate',
                  `Resident self-service auto-send completed by ${gate.actor}.`,
                  'residentChanges',
                ).catch(logged('email', 'Resident change alert not sent'));
              } else {
                await gateAlert(
                  gate.phoneNumber,
                  'Changes sent to gate',
                  `${info.scheduled ? 'Scheduled send' : 'Send to gate'} completed by ${gate.actor}.`,
                  'adminAudit',
                ).catch(logged('email', 'Admin audit alert not sent'));
              }
            }
            if (checkedLastSend) {
              emitWebhook(gate.phoneNumber, 'pull.completed', {
                what: 'residents',
                actor: gate.actor,
                scheduled: Boolean(info.scheduled),
                sendResult,
              });
            } else if (what === 'send') {
              emitWebhook(
                gate.phoneNumber,
                job.state === 'done' ? 'send.completed' : 'send.failed',
                {
                  actor: gate.actor,
                  scheduled: Boolean(info.scheduled),
                  error: job.error || null,
                  ...(sendResult !== undefined && { sendResult }),
                },
              );
            } else if (job.state === 'done') {
              emitWebhook(gate.phoneNumber, 'pull.completed', {
                what,
                actor: gate.actor,
                scheduled: Boolean(info.scheduled),
              });
            }
            const {
              adding,
              residentSelfService: _residentSelfService,
              initialSendResult: _initialSendResult,
              details: infoDetails,
              notes: infoNotes,
              ...rest
            } = info;
            const isSendOutcome = what === 'send' || checkedLastSend;
            const historyNotes = isSendOutcome ? mergeDormantNotes(infoNotes, outcomeNotes) : [];
            const action = checkedLastSend || what !== 'send' ? 'pull' : 'send';
            const historyWhat = checkedLastSend ? 'residents' : what;
            const historyResult =
              sendResult === 'earlierSendArrivedChangesLeft' ? 'done' : job.state;
            const failedSend = what === 'send' && historyResult === 'failed';
            const summary =
              sendResult === 'earlierSendArrived'
                ? 'Checked the last send: it had arrived.'
                : sendResult === 'earlierSendArrivedChangesLeft'
                  ? 'Checked the last send: it had arrived. Remaining changes need confirmation.'
                  : sendResult === 'stoppedBeforeSend'
                    ? 'Send stopped before anything was sent'
                    : failedSend
                      ? 'Send to gate failed'
                      : `${what === 'send' ? 'Sent working copy to gate' : `Pulled ${what}`}${info.scheduled ? ' (scheduled)' : ''}${adding ? ' (gate added)' : ''}`;
            const omitDetails = checkedLastSend || failedSend;
            try {
              await dk.addEvent(store, gate.phoneNumber, {
                user: gate.actor,
                action,
                what: historyWhat,
                summary,
                result: historyResult,
                ...(sendResult !== 'earlierSendArrivedChangesLeft' &&
                  job.error && { error: job.error }),
                ...(omitDetails || infoDetails === undefined ? {} : { details: infoDetails }),
                ...(historyNotes.length > 0 && { notes: historyNotes }),
                ...rest,
              });
            } catch (err) {
              logger('server').error`History not saved: ${(err as Error).message}`;
            }
            return job;
          } finally {
            donePostJob();
          }
        }),
    );
  }
  const roleText = (role: GateRole) =>
    role === 'admin'
      ? 'admin'
      : role === 'editor'
        ? 'editor'
        : role === 'resident'
          ? 'resident'
          : 'read only';
  /**
   * A new master code (with the DKS login): checked by a residents pull with it, and saved only when that succeeds.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @returns Promise resolving to `JobState`.
   */
  function startLoginCheck(
    gate: Gate,
    claim: AccountHold,
  ): { jobId: string; done: Promise<JobState> } {
    const jobId = crypto.randomUUID();
    const done = getPullSend().startPull(
      gate,
      'residents',
      claim,
      { id: jobId },
      {
        // Hold rows written after the route's guard are seen here, before any board contact.
        prepare: async () => {
          const stored = await dk.getGate(store, gate.phoneNumber);
          if (stored) {
            const refusal = await connTypeChangeRefusal(stored, gate.connType);
            if (refusal) throw dk.httpError(refusal, 409);
            const dksPhone =
              gate.dksPhone && gate.dksPhone !== gate.phoneNumber ? gate.dksPhone : null;
            const disablingOverlay = stored.dkCloudEnabled && !gate.dkCloudEnabled;
            const bindingChanged = dk.isCloudBindingChanged(stored, {
              dkCloudEnabled: gate.dkCloudEnabled,
              dkCloudEntrySystemId: gate.dkCloudEntrySystemId,
              connType: gate.connType,
              dksPhone,
              masterCode: gate.masterCode,
              dksUser: gate.dksUser,
            });
            await endOperationForBindingChange(store, {
              phone: stored.phoneNumber,
              bindingChanged,
              disablingOverlay,
              actor: gate.actor,
              readOnly: true,
            });
          }
          if (gate.connType === 'serial_bridge') {
            const bridgeRefusal = await dk.bridgeChoiceRefusal(store, gate.bridgeDevice, {
              phone: gate.phoneNumber,
              bridgeEnabled: config.transports.bridge.enabled,
            });
            if (bridgeRefusal)
              throw dk.httpError(bridgeRefusal.error, bridgeRefusal.status, bridgeRefusal.code);
            if (isBridgeStickUpdating(gate.bridgeDevice)) {
              throw dk.httpError(BRIDGE_IN_USE, 409, 'BRIDGE_IN_USE');
            }
          }
        },
        afterPull: async (log) => {
          const before = await dk.getGate(store, gate.phoneNumber);
          const saved = await dk.updateGateLogin(
            store,
            gate.phoneNumber,
            {
              masterCode: gate.masterCode,
              dksUser: gate.dksUser,
              dksPassword: gate.dksPassword,
              connType: gate.connType,
              dksPhone: gate.dksPhone ?? '',
              dkCloudEnabled: gate.dkCloudEnabled,
              dkCloudEntrySystemId: gate.dkCloudEnabled
                ? (gate.dkCloudEntrySystemId ?? null)
                : null,
              netHost: gate.netHost,
              netPort: gate.netPort,
              serialDevice: gate.serialDevice,
              serialBaud: gate.serialBaud,
              bridgeDevice: gate.bridgeDevice,
            },
            { actor: gate.actor },
          );
          await emitGateChanged(gate.phoneNumber, saved).catch(
            logged('server', 'Gate change event not emitted'),
          );
          const codeChanged = !before || before.masterCode !== gate.masterCode;
          const typeChanged = !before || before.connType !== gate.connType;
          const targetChanged =
            !typeChanged &&
            before &&
            (before.netHost !== gate.netHost ||
              before.netPort !== gate.netPort ||
              before.serialDevice !== gate.serialDevice ||
              before.serialBaud !== gate.serialBaud ||
              before.dksPhone !== gate.dksPhone ||
              before.bridgeDevice !== gate.bridgeDevice);
          const typeLabel = dk.CONN_TYPE_META[gate.connType].label;
          const changes = [
            ...(codeChanged ? ['master code'] : []),
            ...(typeChanged ? [`connection type (now ${typeLabel})`] : []),
            ...(targetChanged ? ['connection target'] : []),
          ];
          const what = changes.length ? changes.join(' and ') : 'login';
          log(`New ${what} saved`);
          if (!baseCapsOf(gate).liveRelays) {
            const cancelled = await dk.cancelRelayTimers(store, gate.phoneNumber);
            if (cancelled)
              log(
                `Cancelled ${cancelled} timed relay hold${cancelled === 1 ? '' : 's'} (${typeLabel} has no live relays)`,
              );
          }
          await dk.addEvent(store, gate.phoneNumber, {
            user: gate.actor,
            action: 'login',
            summary: `Changed the gate's ${what}`,
          });
          logger('gates').info`${gate.actor} changed the ${what} of gate ${gate.phoneNumber}`;
          await gateAlert(
            gate.phoneNumber,
            codeChanged ? 'Gate master code changed' : 'Gate connection type changed',
            `${gate.actor} changed the gate's ${what}.`,
            'adminAudit',
          ).catch(logged('email', 'Admin audit alert not sent'));
        },
      },
    );
    return { jobId, done };
  }

  async function revertProvisionalHold(
    gate: Gate,
    relay: number,
    holdRecorded: boolean,
    recordedReleaseAt: string,
    previousHold: dk.RelayHold | null,
    cause: dk.AlexaChangeCause,
  ): Promise<void> {
    if (!holdRecorded) return;
    try {
      const changed = await dk.undoProvisionalRelayHold(
        store,
        gate.phoneNumber,
        relay,
        recordedReleaseAt,
        previousHold,
      );
      if (changed) alexaNotifier?.notifyRelayState(gate, { relays: [relay], cause });
    } catch (undoErr) {
      logger('gate')
        .warn`Gate ${gate.phoneNumber}: provisional relay hold undo failed (safety timer stays armed): ${(undoErr as Error).message}`;
    }
  }

  /**
   * Fail-safe momentary gate pulse ("Buzz Me In"): checks `GetRelays` first (never touching an already-held relay, and
   * refusing HTTP 502 when relay status is unknown `'2'`), persists a `relay_timers` auto-release safety net, sends
   * `SetRelays('1')` using the known current state without waiting on a readback `GetRelays`, and immediately resolves
   * `{ alreadyOpen: false }` while a background task holds the gate's lock slot, waits `pulseSeconds`, releases the
   * relay, clears the safety timer, emits SSE updates, and dispatches a collapsed silent FCM `gate_sync` push.
   *
   * @param gate - Resolved gate record.
   * @param relay - Relay index (`0–18` on Series-30, `0–7` on Series-1812).
   * @param pulseSeconds - Hold duration in seconds before releasing (2–15 s).
   * @returns Promise resolving to `{ alreadyOpen: boolean }`.
   */
  async function pulseRelay(
    gate: Gate,
    relay: number,
    pulseSeconds: number,
    opts?: { notAfter?: number; onDispatched?: () => void; cause?: dk.AlexaChangeCause },
  ): Promise<{ alreadyOpen: boolean }> {
    const caps = capsOf(gate);
    if (!caps.liveRelays) {
      throw Object.assign(dk.liveRelaysError(dk.liveRelaysRefusal(gate, caps)), {
        reason: caps.liveRelaysReason ?? 'connection',
      });
    }
    const seconds = Math.min(15, Math.max(2, Math.round(pulseSeconds || 4)));
    const account = await acquireAccount(gate);
    const { confirm, release } = adoptClaim(account);
    let releaseScheduled = false;
    try {
      await requireSameConnection(gate);
      const current = await transportFor(gate).checkRelays();
      const target = current.find((entry) => entry.relay === relay);
      if (target?.code === '2') {
        throw dk.httpError('Relay status unknown; refusing to pulse', 502);
      }
      try {
        const rec = await dk.reconcileRelayHolds(store, gate.phoneNumber, current);
        if (rec.recorded.length > 0 || rec.removed.length > 0) {
          alexaNotifier?.notifyRelayState(gate, {
            relays: [...rec.recorded, ...rec.removed],
            cause: 'PERIODIC_POLL',
          });
        }
      } catch (err) {
        if (target?.code === '1') {
          throw dk.httpError('Could not reconcile active relay state with the gate.', 502);
        }
        logger('gate')
          .warn`Gate ${gate.phoneNumber}: relay hold reconcile failed before pulse: ${(err as Error).message}`;
      }
      if (target?.code === '1') return { alreadyOpen: true };
      await confirm();
      const safetyRelease = new Date(Date.now() + Math.max(seconds + 20, 30) * 1000);
      const cause: dk.AlexaChangeCause = opts?.cause ?? 'APP_INTERACTION';
      let dispatched = false;
      let holdRecorded = false;
      let recordedReleaseAt = '';
      let previousHold: dk.RelayHold | null = null;
      const beforeOpenDispatch = () => {
        if (opts?.notAfter !== undefined && Date.now() >= opts.notAfter) {
          if (dispatched) {
            throw dk.httpError(
              'Gate relay command timed out after dispatch.',
              504,
              'UNLOCK_UNCONFIRMED',
            );
          }
          throw dk.httpError('Gate relay command timed out before opening.', 504, 'UNLOCK_TIMEOUT');
        }
        if (!dispatched) {
          dispatched = true;
          opts?.onDispatched?.();
        }
      };
      try {
        if (opts?.notAfter !== undefined && Date.now() >= opts.notAfter) {
          throw dk.httpError('Gate relay command timed out before opening.', 504, 'UNLOCK_TIMEOUT');
        }
        const prov = await dk.recordProvisionalRelayHold(
          store,
          gate.phoneNumber,
          relay,
          safetyRelease,
          gate.actor,
        );
        holdRecorded = true;
        recordedReleaseAt = prov.hold.releaseAt ?? safetyRelease.toISOString();
        previousHold = prov.previous;
        // Leave the safety timer armed if controlRelays throws after dispatch: SetRelays may have opened the gate
        // before a timeout, and releasing an already-closed relay 30s later is harmless.
        await transportFor(gate).controlRelays(
          { [relay]: true },
          { knownCurrent: current, verifyAfter: false, beforeOpenDispatch },
        );
      } catch (err) {
        if (!dispatched) {
          await revertProvisionalHold(
            gate,
            relay,
            holdRecorded,
            recordedReleaseAt,
            previousHold,
            cause,
          );
          throw err;
        }
        alexaNotifier?.notifyRelayState(gate, { relays: [relay], cause, recordCause: cause });
        if (opts?.notAfter !== undefined) {
          if ((err as { code?: unknown } | null)?.code === 'UNLOCK_UNCONFIRMED') throw err;
          throw dk.httpError(
            'Gate relay command could not be confirmed after dispatch.',
            504,
            'UNLOCK_UNCONFIRMED',
          );
        }
        throw err;
      }
      releaseScheduled = true;
      broadcastRelayChange(gate, 'buzz_open', {
        push: false,
        relays: [relay],
        cause,
        recordCause: cause,
      });
      const timer = setTimeout(() => {
        void (async () => {
          try {
            await transportFor(gate).controlRelays({ [relay]: false }, { verifyAfter: false });
            await dk.clearRelayHold(store, gate.phoneNumber, relay);
          } catch (err) {
            logger('gate')
              .warn`Gate ${gate.phoneNumber}: Buzz Me In release failed (safety timer stays armed): ${(err as Error).message}`;
          } finally {
            clearBuzzTimer(gate.phoneNumber, timer);
            await release();
            // Always broadcast: on failed release the hold row remains, so Alexa never reports LOCKED.
            broadcastRelayChange(gate, 'buzz_done', { relays: [relay], useOpenerCause: true });
          }
        })();
      }, seconds * 1000);
      trackBuzzTimer(gate.phoneNumber, timer);
      return { alreadyOpen: false };
    } finally {
      if (!releaseScheduled) await release();
    }
  }

  return {
    isBridgeStickUpdating,
    bridgeOffline,
    publicJobFor,
    emitAccountStatus,
    localSyncTag,
    emitJobAndStatus,
    runGateConnectionChange,
    broadcastRelayChange,
    sessionRequest,
    startJob,
    startLoginCheck,
    pulseRelay,
    roleText,
  };
}
export type TransfersCore = ReturnType<typeof createTransfersCore>;
