/**
 * @module web/jobs/scheduler
 *
 * Scheduled gate transfers and relay timer automation.
 */
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import * as dk from '../../index.ts';
import {
  ACTIVE_CLOUD_OPERATION_STATUSES,
  getActiveGateOperation,
  getCloudOperation,
  listActiveCloudOperations,
  type CloudOperationRecord,
} from '../../src/cloud-operations.ts';
import type { RelayTimer, Schedule, ScheduleAction } from '../../src/types.ts';
import type { Gate } from '../context.ts';
import type { ContextModule } from '../context.ts';
import type { MailModule } from '../mail.ts';
import type { PushModule } from '../push.ts';
import type { SnapshotsModule } from '../snapshots.ts';
import {
  BRIDGE_BUSY,
  BRIDGE_TRIGGER_MODE,
  scanBridgeImageForTrigger,
} from '../../src/transports/bridge-stream.ts';
import { logger } from '../../src/logging.ts';
import { SERVER_RESTARTING_CODE, type AccountHold, type LockManager } from './lock-manager.ts';
import type { Transfers } from './transfers.ts';

/**
 * Scheduled transfers: due entries queued per DKS account and run one after another.
 *
 * @param deps - Injected module dependencies.
 * @param connections - Shared unified `LockManager`.
 * @param transfers - `Transfers` value.
 * @returns Operation result.
 */
export function createScheduler(
  deps: ContextModule & PushModule & SnapshotsModule & MailModule,
  connections: LockManager,
  transfers: Transfers,
) {
  const {
    asGate,
    baseCapsOf,
    bridgeLinks,
    capsOf,
    config,
    effectiveRelayLabels,
    gateAlert,
    gateEvents,
    logged,
    scheduledSnapshots,
    store,
  } = deps;
  const { transportFor } = deps;
  const {
    accountBusy,
    acquireAccount,
    acquireRecoveryClaim,
    lockKeyOf,
    connectionsIdle,
    isDeleting,
    isStopping,
    runningSchedules,
    runWithClaim,
    sameConnection,
    trackWork,
    withAccount,
  } = connections;
  const {
    broadcastRelayChange,
    jobStatusFor,
    prepareGateSend,
    publicJobFor,
    settleResidentsPull,
    startPull,
    startSend,
  } = transfers;
  const recoveringCloudAccounts = new Set<string>();
  const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const scheduleText = (schedule: Schedule) =>
    `${schedule.enabled ? '' : 'off, '}${schedule.days.map((day) => DAY_NAMES[day]).join(' ')} ${schedule.time}: ${schedule.actions.join(', ')}`;
  /**
   * Scheduled transfers: checked every 30 s and once at startup, so a time missed while the server was stopped
   * runs once. Due entries queue up per DKS account and run one at a time on it, each transfer waiting until the
   * account is free; entries on different accounts run at the same time.
   */
  const SCHEDULE_TICK_MS = config.schedules.checkSeconds * 1000;
  const scheduleQueue: { schedule: Schedule; account: string; now: boolean }[] = []; // now: queued by Run now
  const isScheduleQueued = (id: string): boolean =>
    scheduleQueue.some((queued) => queued.schedule.id === id) ||
    [...runningSchedules.values()].some((schedule) => schedule.id === id);
  const scheduleRunningFor = (phone: string): boolean =>
    [...runningSchedules.values()].some((schedule) => schedule.phoneNumber === phone);
  /**
   * Takes the gate's waiting entries off the queue (its stored data is being deleted).
   *
   * @param phone - Gate system phone number (digits or formatted).
   */
  function dropQueuedSchedules(phone: string): void {
    for (let i = scheduleQueue.length - 1; i >= 0; i--) {
      const entry = scheduleQueue[i];
      if (entry?.schedule.phoneNumber === phone) {
        scheduleQueue.splice(i, 1);
        trackTask(settleClaim(entry.schedule.id, 'failed'));
      }
    }
  }
  const workerId = crypto.randomUUID();
  const hasDb = Boolean(
    store && typeof store === 'object' && 'pool' in store && store.pool !== null,
  );
  const SCHEDULE_RUN_LEASE_MS = 5 * 60_000;
  const SETTLE_RETRY_ATTEMPTS = 3;
  const SETTLE_RETRY_DELAY_MS = 1_000;
  const trackedTasks = new Set<Promise<void>>();
  function trackTask(work: Promise<void>): void {
    trackedTasks.add(work);
    void work.finally(() => {
      trackedTasks.delete(work);
    });
  }
  const activeRunClaims = new Map<
    string,
    { id: number; heartbeat: ReturnType<typeof setInterval>; lost: boolean; lastRenewedAt: number }
  >();
  /**
   * Idle once every running connection, schedule, queue drain, claim settle, and bridge-ready task ended.
   *
   * @returns True when the condition holds.
   */
  const jobsIdle = (): boolean => connectionsIdle() && !runningSchedules.size && !trackedTasks.size;

  interface ScheduleRunRow {
    id: number;
    schedule_id: string;
    phone: string;
    due_at: Date | string;
  }

  async function settleClaimById(
    runId: number,
    status: 'queued' | 'done' | 'failed',
  ): Promise<void> {
    if (!hasDb) return;
    const sql =
      status === 'queued'
        ? `UPDATE schedule_runs
           SET status = 'queued', locked_until = NULL, locked_by = NULL
           WHERE id = $1 AND locked_by = $2`
        : `UPDATE schedule_runs
           SET status = $2, finished_at = now(), locked_until = NULL, locked_by = NULL
           WHERE id = $1 AND locked_by = $3`;
    const params = status === 'queued' ? [runId, workerId] : [runId, status, workerId];
    await dk.run(store, sql, params).catch(() => {});
  }

  async function verifyRunOwnership(scheduleId: string): Promise<'ok' | 'lost' | 'error'> {
    const claim = activeRunClaims.get(scheduleId);
    if (!claim || !hasDb) return 'ok';
    if (claim.lost) return 'lost';
    try {
      const updated = await dk.run(
        store,
        `UPDATE schedule_runs
         SET locked_until = now() + ($3 * interval '1 millisecond')
         WHERE id = $1 AND locked_by = $2`,
        [claim.id, workerId, SCHEDULE_RUN_LEASE_MS],
      );
      if (activeRunClaims.get(scheduleId) !== claim) return 'lost';
      if (!updated) {
        claim.lost = true;
        return 'lost';
      }
      claim.lastRenewedAt = Date.now();
      return 'ok';
    } catch (err) {
      logger('schedule')
        .error`Schedule ${scheduleId}: failed to renew run lease ${claim.id}: ${(err as Error).message}`;
      if (Date.now() - claim.lastRenewedAt >= SCHEDULE_RUN_LEASE_MS) {
        claim.lost = true;
        return 'lost';
      }
      return 'error';
    }
  }

  function clearActiveClaim(scheduleId: string): { id: number } | undefined {
    const claim = activeRunClaims.get(scheduleId);
    if (!claim) return undefined;
    activeRunClaims.delete(scheduleId);
    clearInterval(claim.heartbeat);
    return claim;
  }

  async function settleClaim(
    scheduleId: string,
    status: 'queued' | 'done' | 'failed',
  ): Promise<void> {
    const claim = clearActiveClaim(scheduleId);
    if (!claim) return;
    await settleClaimById(claim.id, status);
  }

  async function claimDueScheduleRuns(limit = 20): Promise<ScheduleRunRow[]> {
    if (!hasDb) return [];
    const activeIds = [...activeRunClaims.values()].map((claim) => claim.id);
    return dk.all<ScheduleRunRow>(
      store,
      `WITH due AS (
         SELECT id FROM schedule_runs
         WHERE due_at <= now()
           AND (
             (status = 'queued' AND (locked_until IS NULL OR locked_until < now()))
             OR (status = 'running' AND locked_until IS NOT NULL AND locked_until < now())
           )
           AND id <> ALL($4::bigint[])
         ORDER BY due_at, id
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE schedule_runs r
       SET status = 'running',
           locked_by = $2,
           locked_until = now() + ($3 * interval '1 millisecond')
       FROM due
       WHERE r.id = due.id
       RETURNING r.id, r.schedule_id, r.phone, r.due_at`,
      [limit, workerId, SCHEDULE_RUN_LEASE_MS, activeIds],
    );
  }

  async function enqueueDurableScheduleRun(sch: Schedule, dueAt: Date): Promise<boolean> {
    if (!hasDb) {
      await dk.updateScheduleRun(store, sch.id, { lastDue: dueAt.toISOString() });
      return true;
    }
    // H-12 / A2-01: insert durable schedule_runs BEFORE advancing schedules.last_due.
    return dk.transaction(store, async (tx) => {
      const inserted = await dk.one<{ id: number }>(
        tx,
        `INSERT INTO schedule_runs (schedule_id, phone, due_at, status)
         VALUES ($1, $2, $3, 'queued')
         ON CONFLICT (schedule_id, due_at) DO NOTHING
         RETURNING id`,
        [sch.id, dk.phoneDigits(sch.phoneNumber), dueAt.toISOString()],
      );
      await dk.run(
        tx,
        `UPDATE schedules
         SET last_due = GREATEST(COALESCE(last_due, $2::timestamptz), $2::timestamptz)
         WHERE id = $1`,
        [sch.id, dueAt.toISOString()],
      );
      return Boolean(inserted);
    });
  }

  async function queueSchedule(schedule: Schedule, now = false, runId?: number): Promise<boolean> {
    if (isStopping() || isDeleting(schedule.phoneNumber) || isScheduleQueued(schedule.id)) {
      return false;
    }
    const rec = await dk.getGate(store, schedule.phoneNumber);
    if (isStopping() || isDeleting(schedule.phoneNumber) || isScheduleQueued(schedule.id)) {
      return false;
    }
    if (runId !== undefined) {
      const heartbeat = setInterval(
        () => {
          trackWork(
            verifyRunOwnership(schedule.id).then((status) => {
              if (status === 'lost') clearInterval(heartbeat);
            }),
          );
        },
        Math.max(1000, Math.floor(SCHEDULE_RUN_LEASE_MS / 3)),
      );
      heartbeat.unref();
      activeRunClaims.set(schedule.id, {
        id: runId,
        heartbeat,
        lost: false,
        lastRenewedAt: Date.now(),
      });
    }
    scheduleQueue.push({ schedule, account: lockKeyOf(rec), now });
    for (const { account } of scheduleQueue)
      if (!runningSchedules.has(account)) trackTask(runAccountQueue(account));
    return true;
  }
  let checkingSchedules = false;
  const TIMER_ALERT_REPEAT_MS = 24 * 3600_000;
  const timerBackoff = new Map<string, { nextTryAt: number; failures: number }>();
  const timerAlertAt = new Map<string, number>();
  const runningTimers = new Set<string>();

  async function bridgeTimerUnusableReason(
    rec: dk.GateRecord,
  ): Promise<{ reason: string; silent?: boolean } | null> {
    if (!config.transports.bridge.enabled) {
      return {
        reason:
          'serial bridge connections are turned off on this server. The relay is released once they are turned on again.',
      };
    }
    if (!rec.bridgeDevice) {
      return {
        reason:
          'this gate has no bridge device. Choose one in System Settings → Gate login; the relay is released as soon as that bridge is connected.',
      };
    }
    const bridgeRow = await dk.getBridgeDevice(store, rec.bridgeDevice);
    if (!bridgeRow || bridgeRow.revoked_at !== null) {
      return {
        reason:
          "this gate's bridge device was revoked. Choose a replacement in System Settings → Gate login; the relay is released as soon as it is connected.",
      };
    }
    const live = bridgeLinks?.statusOf(rec.bridgeDevice);
    if (live?.stickUpdate || live?.radio === 'updating' || live?.radio === 'replug_needed') {
      return {
        reason:
          "the gate's bridge is updating its radio stick. It will be released as soon as the update ends.",
      };
    }
    if (!bridgeLinks?.isReady(rec.bridgeDevice)) {
      if (bridgeLinks?.isInStartupGrace()) return { reason: '', silent: true };
      return {
        reason:
          "the gate's bridge device is offline. It will be released as soon as the bridge reconnects.",
      };
    }
    return null;
  }

  /**
   * Releases one due relay timer with backoff and 409-busy immunity (never abandoned). The release is sent only while
   * the relay's row still holds the time that was due; a hold renewed or a timer cancelled in the meantime is left alone,
   * and a failure is counted only against that timer. The row is deleted under the gate's lock, so a hold recorded
   * after the release cannot lose its row.
   */
  async function runOneRelayTimer(timer: RelayTimer): Promise<void> {
    if (isStopping()) return;
    const key = `${timer.phone}:${timer.relay}`;
    const alertKey = `${timer.phone}:${timer.relay}:${timer.releaseAt}`;
    if (runningTimers.has(key)) return;
    const backoff = timerBackoff.get(key);
    if (backoff && backoff.nextTryAt > Date.now()) return;
    const rec = await dk.getGate(store, timer.phone);
    if (!rec) {
      await dk.clearRelayHold(store, timer.phone, timer.relay);
      timerBackoff.delete(key);
      timerAlertAt.delete(alertKey);
      return;
    }
    if (!baseCapsOf(rec).liveRelays) {
      // Not released: the hold stays recorded, without its timer.
      await dk.cancelRelayTimers(store, timer.phone, timer.relay);
      timerBackoff.delete(key);
      timerAlertAt.delete(alertKey);
      return;
    }
    const gate = asGate(rec, 'admin', 'timer');
    const labels = await effectiveRelayLabels(gate);
    const label = labels[timer.relay] || `Relay ${timer.relay}`;
    if (rec.connType === 'serial_bridge') {
      const unusable = await bridgeTimerUnusableReason(rec);
      if (unusable) {
        if (!unusable.silent) {
          const now = Date.now();
          const lastAlert = timerAlertAt.get(alertKey);
          if (lastAlert === undefined || now - lastAlert >= TIMER_ALERT_REPEAT_MS) {
            timerAlertAt.set(alertKey, now);
            await gateAlert(
              gate.phoneNumber,
              'Relay release waiting for the bridge',
              `${label} is due to be released but ${unusable.reason}`,
              'gateFailures',
            ).catch(logged('email', 'Gate alert not sent'));
          }
        }
        return;
      }
    }
    if (await accountBusy(gate)) return; // try again on next tick once the DKS login is free
    runningTimers.add(key);
    const leased = hasDb;
    const heartbeat = leased
      ? setInterval(() => {
          trackWork(
            dk.renewRelayTimerLease(store, gate.phoneNumber, timer.relay, workerId).catch(() => {}),
          );
        }, 20_000)
      : null;
    heartbeat?.unref();
    let leaseSettled = false;
    try {
      const sent = await withAccount(gate, async () => {
        const row = (await dk.listRelayHolds(store, gate.phoneNumber)).find(
          (hold) => hold.relay === timer.relay,
        );
        if (!row || row.releaseAt !== timer.releaseAt) return false;
        await transportFor(gate).controlRelays({ [timer.relay]: false });
        if (leased) {
          leaseSettled = await dk.clearRelayTimerWithLease(
            store,
            gate.phoneNumber,
            timer.relay,
            workerId,
            timer.releaseAt,
          );
        } else {
          await dk.clearRelayHold(store, gate.phoneNumber, timer.relay);
        }
        return true;
      });
      if (!sent) return;
      timerBackoff.delete(key);
      timerAlertAt.delete(alertKey);
      if (!leased || leaseSettled) {
        const summary = `${label} auto-released (timed hold ended)`;
        logger('gate').info`Gate ${gate.phoneNumber}: ${summary}`;
        await dk.addEvent(store, gate.phoneNumber, {
          user: 'app',
          action: 'relay',
          summary,
          result: 'done',
        });
      }
      // Always broadcast when the relay moved, even if another worker reclaimed the timer lease.
      broadcastRelayChange(gate, 'relay_changed', { relays: [timer.relay], useOpenerCause: true });
    } catch (err) {
      const status = (err as { status?: number }).status;
      const code = (err as { code?: unknown }).code;
      if (status === 409 || code === SERVER_RESTARTING_CODE) return;
      if (gate.connType === 'serial_bridge' && (err as Error).message === BRIDGE_BUSY) return;
      const message = dk.scrubLinkTargets((err as Error).message);
      const attempts = leased
        ? await dk.recordRelayTimerFailureWithLease(
            store,
            gate.phoneNumber,
            timer.relay,
            timer.releaseAt,
            message,
            workerId,
          )
        : await dk.recordRelayTimerFailure(
            store,
            gate.phoneNumber,
            timer.relay,
            timer.releaseAt,
            message,
          );
      if (!attempts) return;
      const failures = (timerBackoff.get(key)?.failures || 0) + 1;
      const delayMs = Math.min(30 * 60_000, 30_000 * 2 ** Math.min(failures - 1, 6));
      timerBackoff.set(key, { nextTryAt: Date.now() + delayMs, failures });
      logger('gate')
        .error`Gate ${gate.phoneNumber}: auto-release of ${label} failed (try ${attempts}): ${message}`;
      const now = Date.now();
      if (attempts === 3) {
        timerAlertAt.set(alertKey, now);
        await gateAlert(
          gate.phoneNumber,
          `Auto-release of ${label} failed`,
          `The timed hold set by ${timer.setBy} could not release the gate after 3 tries. Error: ${message} The server keeps trying, at most every 30 minutes, until it is released or the timer is cancelled.`,
          'gateFailures',
        ).catch(logged('email', 'Gate alert not sent'));
      } else if (attempts > 3) {
        const lastAlert = timerAlertAt.get(alertKey);
        if (lastAlert === undefined || now - lastAlert >= TIMER_ALERT_REPEAT_MS) {
          timerAlertAt.set(alertKey, now);
          await gateAlert(
            gate.phoneNumber,
            `Auto-release of ${label} still failing`,
            `The timed hold set by ${timer.setBy} has not been released after ${attempts} tries since ${timer.releaseAt}. The server keeps trying, at most every 30 minutes, until it is released or the timer is cancelled. Error: ${message}`,
            'gateFailures',
          ).catch(logged('email', 'Gate alert not sent'));
        }
      }
    } finally {
      clearInterval(heartbeat ?? undefined);
      runningTimers.delete(key);
    }
  }

  /** Releases any live relays whose timed hold-open (`relay_timers`) has expired, concurrently per gate. */
  async function checkRelayTimers(): Promise<void> {
    if (isStopping()) return;
    const due = hasDb
      ? await dk.claimDueRelayTimers(store, workerId)
      : await dk.dueRelayTimers(store);
    const dueKeys = new Set(due.map((t) => `${t.phone}:${t.relay}`));
    for (const key of timerBackoff.keys()) if (!dueKeys.has(key)) timerBackoff.delete(key);
    const dueAlertKeys = new Set(due.map((t) => `${t.phone}:${t.relay}:${t.releaseAt}`));
    for (const key of timerAlertAt.keys()) if (!dueAlertKeys.has(key)) timerAlertAt.delete(key);
    const byGate = new Map<string, RelayTimer[]>();
    for (const timer of due) byGate.set(timer.phone, [...(byGate.get(timer.phone) || []), timer]);
    await Promise.allSettled(
      [...byGate.values()].map(async (timers) => {
        for (const timer of timers) {
          try {
            await runOneRelayTimer(timer);
          } finally {
            if (hasDb) {
              await dk
                .releaseRelayTimerLease(store, timer.phone, timer.relay, workerId)
                .catch(() => {});
            }
          }
        }
      }),
    );
  }

  bridgeLinks?.onReady((deviceId) => {
    if (isStopping()) return;
    const task = (async () => {
      try {
        const row = await dk.one<{ phone: string }>(
          store,
          'SELECT phone FROM managed_gates WHERE bridge_device = $1',
          [deviceId],
        );
        if (!row || isStopping()) return;
        const rec = await dk.getGate(store, row.phone);
        if (!rec || isStopping()) return;
        const prefix = `${rec.phoneNumber}:`;
        for (const key of timerBackoff.keys()) {
          if (key.startsWith(prefix)) timerBackoff.delete(key);
        }
        const gate = asGate(rec, 'admin', 'bridge');
        gateEvents.emit(rec.phoneNumber, {
          type: 'job',
          job: publicJobFor(gate),
          status: jobStatusFor(gate),
        });
        await checkRelayTimers();
      } catch (err) {
        logger('gate').error`Bridge ready handler failed (${deviceId}): ${(err as Error).message}`;
      }
    })();
    trackTask(task);
  });

  async function recoverOneOperation(op: CloudOperationRecord): Promise<void> {
    const rec = await dk.getGate(store, op.phone);
    if (!rec) return;
    const gate = deps.asGate(rec, 'admin', op.actor);
    let claim: AccountHold;
    try {
      claim = await acquireRecoveryClaim(gate, op.operationId);
    } catch (err) {
      const status =
        typeof err === 'object' && err !== null && 'status' in err ? err.status : undefined;
      const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
      if (status === 409 || code === SERVER_RESTARTING_CODE) {
        return;
      }
      throw err;
    }
    await runWithClaim(claim, async () => {
      const fresh = await getCloudOperation(store, op.operationId);
      if (
        !fresh ||
        !(ACTIVE_CLOUD_OPERATION_STATUSES as readonly string[]).includes(fresh.status)
      ) {
        return;
      }
      await dk.recoverCloudOperation({
        store,
        operation: fresh,
        client: deps.cloudSidecar,
        retireTrackerZeroSent: (tx, opId) => dk.retireTrackerZeroSent(tx, fresh.phone, opId),
        verifyWithSoapPull: async (verifyingOp) => {
          const transport = transportFor(gate);
          const pullReq = await transfers.sessionRequest(gate, 'residents');
          const { files } = await transport.pull('residents', pullReq);
          try {
            await settleResidentsPull(
              gate,
              files,
              (line: string) => logger('gate').info`Gate ${gate.phoneNumber}: ${line}`,
              { operation: verifyingOp, expectedStatus: 'verifying' },
            );
          } catch (err) {
            if (err instanceof dk.DkCloudOperationError && err.code === 'CLOUD_PARTIAL_APPLY') {
              return;
            }
            throw err;
          }
        },
      });
    });
  }

  /** Recovers one account's active DK Cloud operations sequentially without ever re-triggering transmit. */
  async function recoverAccountOperations(
    accountKey: string,
    ops: readonly CloudOperationRecord[],
  ): Promise<void> {
    try {
      for (const op of ops) {
        if (isStopping()) break;
        try {
          await recoverOneOperation(op);
        } catch (err) {
          logger('gate')
            .error`DK Cloud recovery failed for ${op.operationId}: ${(err as Error).message}`;
        }
      }
    } finally {
      recoveringCloudAccounts.delete(accountKey);
    }
  }

  /**
   * Scans active DK Cloud operations and spawns one tracked recovery task per account so recovery
   * never blocks relay timers or unrelated accounts, and shutdown drains it via `jobsIdle()`.
   */
  async function recoverCloudOperations(): Promise<void> {
    if (isStopping()) return;
    let active;
    try {
      active = await listActiveCloudOperations(store);
    } catch (err) {
      logger('gate').error`DK Cloud recovery scan failed: ${(err as Error).message}`;
      return;
    }
    if (isStopping()) return;
    const byAccount = new Map<string, CloudOperationRecord[]>();
    for (const op of active) {
      const accountKey = op.accountLockKey || `gate:${op.phone}`;
      if (recoveringCloudAccounts.has(accountKey)) continue;
      const list = byAccount.get(accountKey);
      if (list) list.push(op);
      else byAccount.set(accountKey, [op]);
    }
    for (const [accountKey, ops] of byAccount) {
      if (isStopping()) break;
      recoveringCloudAccounts.add(accountKey);
      trackTask(recoverAccountOperations(accountKey, ops));
    }
  }

  async function checkSchedules() {
    if (checkingSchedules || isStopping()) return;
    checkingSchedules = true;
    const now = new Date();
    try {
      trackTask(recoverCloudOperations().catch(logged('gate', 'DK Cloud recovery failed')));
      await checkRelayTimers().catch(logged('gate', 'Relay timer check failed'));
      for (const sch of await dk.listSchedules(store)) {
        if (!dk.scheduleIsDue(sch, now)) continue;
        const dueAt = dk.lastDue(sch, now);
        if (!dueAt) continue;
        const enqueued = await enqueueDurableScheduleRun(sch, dueAt);
        if (!hasDb && enqueued) {
          await queueSchedule(sch);
        }
      }
      if (hasDb) {
        const claimed = await claimDueScheduleRuns();
        for (const runRow of claimed) {
          let sch: Schedule | null;
          try {
            sch = await dk.getSchedule(store, runRow.phone, runRow.schedule_id);
          } catch (err) {
            logger('schedule')
              .error`Gate ${runRow.phone}: schedule ${runRow.schedule_id} requeued (failed to read schedule: ${(err as Error).message})`;
            await settleClaimById(runRow.id, 'queued');
            continue;
          }
          if (isStopping()) {
            await settleClaimById(runRow.id, 'queued');
            continue;
          }
          if (!sch || !sch.enabled || isDeleting(runRow.phone)) {
            await settleClaimById(runRow.id, 'failed');
            continue;
          }
          const queued = await queueSchedule(sch, false, runRow.id);
          if (!queued) {
            await settleClaimById(runRow.id, isDeleting(runRow.phone) ? 'failed' : 'queued');
          }
        }
      }
    } catch (err) {
      logger('schedule').error`Schedule check failed: ${(err as Error).message}`;
    } finally {
      checkingSchedules = false;
    }
  }
  async function drainQueuedSchedules(): Promise<void> {
    while (scheduleQueue.length > 0) {
      const leftover = scheduleQueue.shift();
      if (leftover) await settleClaim(leftover.schedule.id, 'queued');
    }
  }

  /**
   * Runs the account's queued entries one after another.
   *
   * @param account - Normalized (lowercase) DKS Cloud login name.
   */
  async function runAccountQueue(account: string) {
    if (runningSchedules.has(account)) return;
    for (
      let i = scheduleQueue.findIndex((queued) => queued.account === account);
      i >= 0 && !isStopping();
      i = scheduleQueue.findIndex((queued) => queued.account === account)
    ) {
      const [entry] = scheduleQueue.splice(i, 1);
      if (!entry) continue;
      const { schedule: queued, now } = entry;
      runningSchedules.set(account, queued); // the login is busy from here, also while the schedule is reread
      let settleStatus: 'queued' | 'done' | 'failed' = 'queued';
      let startedAction = false;
      try {
        if (isStopping()) continue;
        if (isDeleting(queued.phoneNumber)) {
          settleStatus = 'failed';
          logger('schedule')
            .info`Gate ${queued.phoneNumber}: schedule ${queued.id} skipped (gate data being deleted)`;
          continue;
        }
        /**
         * As it is now: changed while it waited, it runs as changed; deleted (or turned off, unless run now), not at all.
         * On DB failure, log and requeue instead of running a potentially stale or deleted schedule.
         */
        let schedule: Schedule | null;
        try {
          schedule = await dk.getSchedule(store, queued.phoneNumber, queued.id);
        } catch (err) {
          logger('schedule')
            .error`Gate ${queued.phoneNumber}: schedule ${queued.id} requeued (failed to re-read schedule: ${(err as Error).message})`;
          continue;
        }
        if (isStopping()) continue;
        if (!schedule || (!schedule.enabled && !now)) {
          settleStatus = 'failed';
          logger('schedule')
            .info`Gate ${queued.phoneNumber}: schedule ${queued.id} not run (${schedule ? 'turned off' : 'deleted'} while it waited)`;
          continue;
        }
        runningSchedules.set(account, schedule);
        await runSchedule(schedule, () => {
          startedAction = true;
        });
      } finally {
        if (!startedAction || settleStatus !== 'queued') {
          await settleClaim(queued.id, settleStatus);
        } else {
          // Never requeue a run after an action has started; only drop local tracking.
          clearActiveClaim(queued.id);
        }
        if (isStopping()) await drainQueuedSchedules();
        runningSchedules.delete(account);
      }
    }
    if (isStopping()) await drainQueuedSchedules();
  }

  type ActionResult = 'not_started' | 'requeue' | { error?: string; note?: string };

  async function checkBeforeAction(
    gate: Gate,
    scheduleId: string,
  ): Promise<'not_started' | 'requeue' | { error: string } | null> {
    if (isStopping()) return 'not_started';
    if (isDeleting(gate.phoneNumber)) return { error: "not run, the gate's data is being deleted" };
    const ownership = await verifyRunOwnership(scheduleId);
    if (ownership === 'lost' || ownership === 'error') return 'requeue';
    if (isStopping()) return 'not_started';
    if (isDeleting(gate.phoneNumber)) return { error: "not run, the gate's data is being deleted" };
    return null;
  }

  async function runWithScheduledClaim(
    gate: Gate,
    scheduleId: string,
    send: boolean,
    action: (claim: AccountHold) => Promise<ActionResult>,
  ): Promise<ActionResult> {
    for (;;) {
      const blocked = await checkBeforeAction(gate, scheduleId);
      if (blocked) return blocked;
      if (await accountBusy(gate, { send })) {
        if (send && (await getActiveGateOperation(store, gate.phoneNumber))) {
          return {
            note: 'Send skipped: a DK Cloud operation is active or awaiting verification on this gate',
          };
        }
        await delay(2000);
        continue;
      }
      const recheck = await checkBeforeAction(gate, scheduleId);
      if (recheck) return recheck;
      let claim: AccountHold;
      try {
        claim = await acquireAccount(gate, { send });
      } catch (err) {
        if (
          send &&
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          err.code === 'CLOUD_OPERATION_FENCED' &&
          (await getActiveGateOperation(store, gate.phoneNumber))
        ) {
          return {
            note: 'Send skipped: a DK Cloud operation is active or awaiting verification on this gate',
          };
        }
        if (typeof err === 'object' && err !== null && 'status' in err && err.status === 409) {
          await delay(2000);
          continue;
        }
        throw err;
      }
      return runWithClaim(claim, async () => {
        const postClaim = await checkBeforeAction(gate, scheduleId);
        if (postClaim) return postClaim;
        return action(claim);
      });
    }
  }

  /**
   * Runs an entry's transfers in SCHEDULE_ACTIONS order with the gate's DKS login. A failed transfer does
   * not stop the others; the entry's last result lists every error. Send is skipped when the working copy has
   * no changes. Snapshots do not use the gate connection.
   *
   * @param sch - Scheduled transfer entry.
   * @param onStart - Called immediately when the first transfer or snapshot run is invoked.
   * @throws Error when validation or the underlying operation fails.
   */
  async function runSchedule(sch: Schedule, onStart: () => void) {
    const errors: string[] = [];
    const notes: string[] = [];
    const since = new Date();
    logger('schedule')
      .info`Gate ${sch.phoneNumber}: schedule ${sch.id} started for ${sch.user} (${sch.actions.join(', ')})`;
    let startedAction = false;
    const markStarted = () => {
      startedAction = true;
      onStart();
    };
    try {
      if (isStopping()) return;
      const rec = await dk.getGate(store, sch.phoneNumber);
      if (isStopping()) return;
      if (!rec) throw new Error('The gate is no longer managed here');
      const gate = asGate(rec, 'admin', sch.user);
      for (const what of dk.SCHEDULE_ACTIONS.filter((action) => sch.actions.includes(action))) {
        const outcome = await runScheduledAction(gate, what, since, sch.id, markStarted).catch(
          (err: Error): ActionResult => ({
            error: dk.scrubLinkTargets(err.message),
          }),
        );
        if (outcome === 'not_started') {
          if (!startedAction) return;
          errors.push(`${what}: not run, the server was stopping`);
          break;
        }
        if (outcome === 'requeue') {
          if (!startedAction) return;
          errors.push(`${what}: not run, run lease could not be verified`);
          break;
        }
        if (outcome.error && !startedAction && isStopping()) return;
        if (outcome.error) errors.push(`${what}: ${outcome.error}`);
        if (outcome.note) notes.push(outcome.note);
      }
    } catch (err) {
      if (!startedAction && isStopping()) return;
      errors.push(dk.scrubLinkTargets((err as Error).message));
    }
    await recordScheduleOutcome(sch, errors, notes);
  }
  /**
   * One transfer of a schedule (snapshots don't use the gate connection; the others wait until the account is free).
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param what - Transfer kind (`residents`, `transactions`, `send`, or `snapshots`).
   * @param since - Lower-bound timestamp.
   * @param scheduleId - Schedule ID owning the active `schedule_runs` claim, if any.
   * @param onStart - Called immediately when the underlying transfer or snapshot run is invoked.
   * @returns Promise resolving to an action result or sentinel.
   */
  async function runScheduledAction(
    gate: Gate,
    what: ScheduleAction,
    since: Date,
    scheduleId: string,
    onStart: () => void,
  ): Promise<ActionResult> {
    const pre = await checkBeforeAction(gate, scheduleId);
    if (pre) return pre;
    if (what === 'snapshots') {
      onStart();
      return scheduledSnapshots(gate.phoneNumber, gate.dir, since);
    }
    const caps = capsOf(gate);
    if (!caps.serverInitiated)
      return { note: 'Skipped: Local RS-232 gates require a connected browser' };
    if (what === 'send' && !caps.writesEnabled)
      return { note: 'Send skipped: 1812 writes are disabled' };
    if (what === 'send') {
      const status = await dk.cacheStatus(store, gate.phoneNumber);
      if (!status.edited && !status.portalReconcilePending && !status.nonBinaryPending) {
        return { note: 'Send skipped: no changes' };
      }
      if (await getActiveGateOperation(store, gate.phoneNumber)) {
        return {
          note: 'Send skipped: a DK Cloud operation is active or awaiting verification on this gate',
        };
      }
    }
    if (gate.connType === 'serial_bridge') {
      const live = gate.bridgeDevice ? bridgeLinks?.statusOf(gate.bridgeDevice) : null;
      if (live?.stickUpdate || live?.radio === 'updating' || live?.radio === 'replug_needed') {
        return { note: "Skipped: the gate's bridge was updating its radio stick" };
      }
      if (
        !config.transports.bridge.enabled ||
        !gate.bridgeDevice ||
        (!bridgeLinks?.isReady(gate.bridgeDevice) && !(bridgeLinks?.isInStartupGrace() ?? false))
      ) {
        return { note: "Skipped: the gate's bridge device was offline" };
      }
    }
    if (what !== 'send') {
      return runWithScheduledClaim(gate, scheduleId, false, async (claim) => {
        onStart();
        const pulled = await startPull(gate, what, claim, { scheduled: true });
        return pulled.state === 'failed' ? { error: pulled.error } : {};
      });
    }
    return runWithScheduledClaim(gate, scheduleId, true, async (claim) => {
      if (!(await sameConnection(gate, { boardProfile: true }))) {
        return {
          note: "Send skipped: the gate's connection or board profile changed while the schedule ran",
        };
      }
      const prepared = await prepareGateSend(gate, { preview: true });
      const beforeSend = await checkBeforeAction(gate, scheduleId);
      if (beforeSend) return beforeSend;
      if (prepared.sendBlockers.length) {
        const messages = [...new Set(prepared.sendBlockers.map((b) => b.message))];
        const shown = messages.slice(0, 10).join(' ');
        const more = messages.length > 10 ? ` (and ${messages.length - 10} more)` : '';
        return {
          note: `Send skipped: ${shown}${more}`,
        };
      }
      if (gate.connType === 'serial_bridge' && BRIDGE_TRIGGER_MODE === 'stream') {
        const image = dk.packFullHttpBin(
          prepared.files as { 'names.bin': Buffer; 'phone.bin': Buffer; 'cards.bin': Buffer },
        );
        if (scanBridgeImageForTrigger(image)) {
          return {
            note: "Send skipped: the directory contains a byte sequence that the gate's radio link cannot carry",
          };
        }
      }
      onStart();
      const job = await startSend(gate, prepared, claim, { scheduled: true });
      if (job.sendResult === 'earlierSendArrivedChangesLeft') return { note: job.error };
      return job.state === 'failed' ? { error: job.error } : {};
    });
  }
  async function settleClaimAndSummary(
    scheduleId: string,
    status: 'done' | 'failed',
    lastError: string | null,
  ): Promise<boolean> {
    const claim = activeRunClaims.get(scheduleId);
    if (!claim) return false;
    try {
      for (let attempt = 1; attempt <= SETTLE_RETRY_ATTEMPTS; attempt++) {
        try {
          const updatedRows = await dk.run(
            store,
            `WITH settled AS (
               UPDATE schedule_runs
               SET status = $2, finished_at = now(), locked_until = NULL, locked_by = NULL
               WHERE id = $1 AND locked_by = $3
               RETURNING schedule_id
             )
             UPDATE schedules s
             SET last_run = now(), last_result = $2, last_error = $4
             FROM settled WHERE s.id = settled.schedule_id`,
            [claim.id, status, workerId, lastError],
          );
          return updatedRows === 1;
        } catch (err) {
          logger('schedule')
            .error`Schedule ${scheduleId}: failed to settle run ${claim.id} (attempt ${attempt}/${SETTLE_RETRY_ATTEMPTS}): ${(err as Error).message}`;
          if (attempt < SETTLE_RETRY_ATTEMPTS) await delay(SETTLE_RETRY_DELAY_MS);
        }
      }
      return false;
    } finally {
      clearInterval(claim.heartbeat);
      if (activeRunClaims.get(scheduleId) === claim) activeRunClaims.delete(scheduleId);
    }
  }

  /**
   * Logs a schedule's run, alerts the gate's admins when it failed, and saves its last result.
   *
   * @param sch - Scheduled transfer entry.
   * @param errors - `string[]` value.
   * @param notes - `string[]` value.
   */
  async function recordScheduleOutcome(
    sch: Schedule,
    errors: string[],
    notes: string[],
  ): Promise<void> {
    const status: 'done' | 'failed' = errors.length ? 'failed' : 'done';
    const lastError = [...errors, ...notes].join('; ') || null;
    const claim = activeRunClaims.get(sch.id);
    if (claim && hasDb) {
      if (!(await settleClaimAndSummary(sch.id, status, lastError))) return;
    } else {
      clearActiveClaim(sch.id);
      try {
        await dk.updateScheduleRun(store, sch.id, {
          lastRun: new Date().toISOString(),
          lastResult: status,
          lastError,
        });
      } catch (err) {
        logger('schedule').error`Schedule result not saved: ${(err as Error).message}`;
      }
    }
    logger('schedule')[
      errors.length ? 'error' : 'info'
    ]`Gate ${sch.phoneNumber}: schedule ${sch.id} ${errors.length ? `failed: ${errors.join('; ')}` : 'done'}${notes.length ? ` (${notes.join('; ')})` : ''}`;
    if (errors.length) {
      await gateAlert(
        sch.phoneNumber,
        'Scheduled transfer failed',
        `Schedule ${sch.days.map((day) => DAY_NAMES[day]).join(' ')} ${sch.time} (${sch.actions.join(', ')}).\nErrors: ${errors.join('; ')}`,
        'gateFailures',
      ).catch(logged('email', 'Gate alert not sent'));
    }
  }

  return {
    scheduleText,
    SCHEDULE_TICK_MS,
    isScheduleQueued,
    scheduleRunningFor,
    dropQueuedSchedules,
    jobsIdle,
    queueSchedule,
    checkSchedules,
    recoverCloudOperations,
    checkRelayTimers,
  };
}
