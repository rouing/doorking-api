/**
 * @module web/jobs/scheduler
 *
 * Scheduled gate transfers and relay timer automation.
 */
import * as dk from '../../index.ts';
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
import type { JobState } from '../context.ts';
import { logger } from '../../src/logging.ts';
import type { LockManager } from './lock-manager.ts';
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
    lockKeyOf,
    connectionsIdle,
    isDeleting,
    isStopping,
    runningSchedules,
    sameConnection,
    withAccount,
  } = connections;
  const {
    broadcastRelayChange,
    jobStatusFor,
    prepareGateSend,
    publicJobFor,
    startPull,
    startSend,
  } = transfers;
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
    for (let i = scheduleQueue.length - 1; i >= 0; i--)
      if (scheduleQueue[i]?.schedule.phoneNumber === phone) scheduleQueue.splice(i, 1);
  }
  const sleep = (ms: number) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  /**
   * Idle once every running connection and schedule ended (server shutdown).
   *
   * @returns True when the condition holds.
   */
  const jobsIdle = (): boolean => connectionsIdle() && !runningSchedules.size;
  async function queueSchedule(schedule: Schedule, now = false): Promise<boolean> {
    if (isStopping() || isDeleting(schedule.phoneNumber) || isScheduleQueued(schedule.id))
      return false;
    const rec = await dk.getGate(store, schedule.phoneNumber);
    if (isStopping() || isDeleting(schedule.phoneNumber) || isScheduleQueued(schedule.id))
      return false;
    scheduleQueue.push({ schedule, account: lockKeyOf(rec), now });
    for (const { account } of scheduleQueue)
      if (!runningSchedules.has(account)) void runAccountQueue(account);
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
    if (accountBusy(gate)) return; // try again on next tick once the DKS login is free
    runningTimers.add(key);
    try {
      const sent = await withAccount(gate, async () => {
        const row = (await dk.listRelayHolds(store, gate.phoneNumber)).find(
          (hold) => hold.relay === timer.relay,
        );
        if (!row || row.releaseAt !== timer.releaseAt) return false;
        await transportFor(gate).controlRelays({ [timer.relay]: false });
        await dk.clearRelayHold(store, gate.phoneNumber, timer.relay);
        return true;
      });
      if (!sent) return;
      timerBackoff.delete(key);
      timerAlertAt.delete(alertKey);
      const summary = `${label} auto-released (timed hold ended)`;
      logger('gate').info`Gate ${gate.phoneNumber}: ${summary}`;
      await dk.addEvent(store, gate.phoneNumber, {
        user: 'app',
        action: 'relay',
        summary,
        result: 'done',
      });
      broadcastRelayChange(gate, 'relay_changed', { relays: [timer.relay], useOpenerCause: true });
    } catch (err) {
      if ((err as { status?: number }).status === 409) return;
      if (gate.connType === 'serial_bridge' && (err as Error).message === BRIDGE_BUSY) return;
      const message = dk.scrubLinkTargets((err as Error).message);
      const attempts = await dk.recordRelayTimerFailure(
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
      runningTimers.delete(key);
    }
  }

  /** Releases any live relays whose timed hold-open (`relay_timers`) has expired, concurrently per gate. */
  async function checkRelayTimers(): Promise<void> {
    if (isStopping()) return;
    const due = await dk.dueRelayTimers(store);
    const dueKeys = new Set(due.map((t) => `${t.phone}:${t.relay}`));
    for (const key of timerBackoff.keys()) if (!dueKeys.has(key)) timerBackoff.delete(key);
    const dueAlertKeys = new Set(due.map((t) => `${t.phone}:${t.relay}:${t.releaseAt}`));
    for (const key of timerAlertAt.keys()) if (!dueAlertKeys.has(key)) timerAlertAt.delete(key);
    const byGate = new Map<string, RelayTimer[]>();
    for (const timer of due) byGate.set(timer.phone, [...(byGate.get(timer.phone) || []), timer]);
    await Promise.allSettled(
      [...byGate.values()].map(async (timers) => {
        for (const timer of timers) await runOneRelayTimer(timer);
      }),
    );
  }

  bridgeLinks?.onReady((deviceId) => {
    if (isStopping()) return;
    void (async () => {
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
  });
  async function checkSchedules() {
    if (checkingSchedules || isStopping()) return;
    checkingSchedules = true;
    const now = new Date();
    try {
      void checkRelayTimers().catch(logged('gate', 'Relay timer check failed'));
      for (const sch of await dk.listSchedules(store)) {
        if (!dk.scheduleIsDue(sch, now)) continue;
        const dueAt = dk.lastDue(sch, now);
        if (!dueAt) continue;
        await dk.updateScheduleRun(store, sch.id, { lastDue: dueAt.toISOString() });
        await queueSchedule(sch);
      }
    } catch (err) {
      logger('schedule').error`Schedule check failed: ${(err as Error).message}`;
    } finally {
      checkingSchedules = false;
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
      try {
        if (isDeleting(queued.phoneNumber)) {
          logger('schedule')
            .info`Gate ${queued.phoneNumber}: schedule ${queued.id} skipped (gate data being deleted)`;
          continue;
        }
        /**
         * As it is now: changed while it waited, it runs as changed; deleted (or turned off, unless run now), not at all.
         * On DB failure, log and skip instead of running a potentially stale or deleted schedule.
         */
        let schedule: Schedule | null;
        try {
          schedule = await dk.getSchedule(store, queued.phoneNumber, queued.id);
        } catch (err) {
          logger('schedule')
            .error`Gate ${queued.phoneNumber}: schedule ${queued.id} skipped (failed to re-read schedule: ${(err as Error).message})`;
          continue;
        }
        if (!schedule || (!schedule.enabled && !now)) {
          logger('schedule')
            .info`Gate ${queued.phoneNumber}: schedule ${queued.id} not run (${schedule ? 'turned off' : 'deleted'} while it waited)`;
          continue;
        }
        runningSchedules.set(account, schedule);
        await runSchedule(schedule);
      } finally {
        runningSchedules.delete(account);
      }
    }
  }
  /**
   * Runs an entry's transfers in SCHEDULE_ACTIONS order with the gate's DKS login. A failed transfer does
   * not stop the others; the entry's last result lists every error. Send is skipped when the working copy has
   * no changes. Snapshots do not use the gate connection.
   *
   * @param sch - Scheduled transfer entry.
   * @throws Error when validation or the underlying operation fails.
   */
  async function runSchedule(sch: Schedule) {
    const errors: string[] = [];
    const notes: string[] = [];
    const since = new Date();
    logger('schedule')
      .info`Gate ${sch.phoneNumber}: schedule ${sch.id} started for ${sch.user} (${sch.actions.join(', ')})`;
    try {
      const rec = await dk.getGate(store, sch.phoneNumber);
      if (!rec) throw new Error('The gate is no longer managed here');
      const gate = asGate(rec, 'admin', sch.user);
      for (const what of dk.SCHEDULE_ACTIONS.filter((action) => sch.actions.includes(action))) {
        const outcome = await runScheduledAction(gate, what, since).catch(
          (err: Error): { error?: string; note?: string } => ({
            error: dk.scrubLinkTargets(err.message),
          }),
        );
        if (outcome.error) errors.push(`${what}: ${outcome.error}`);
        if (outcome.note) notes.push(outcome.note);
      }
    } catch (err) {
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
   * @returns Promise resolving to `{ error?: string; note?: string }`.
   */
  async function runScheduledAction(
    gate: Gate,
    what: ScheduleAction,
    since: Date,
  ): Promise<{ error?: string; note?: string }> {
    if (isStopping()) return { error: 'not run, the server was stopping' };
    if (isDeleting(gate.phoneNumber)) return { error: "not run, the gate's data is being deleted" };
    if (what === 'snapshots') return scheduledSnapshots(gate.phoneNumber, gate.dir, since);
    const caps = capsOf(gate);
    if (!caps.serverInitiated)
      return { note: 'Skipped: Local RS-232 gates require a connected browser' };
    if (what === 'send' && !caps.writesEnabled)
      return { note: 'Send skipped: 1812 writes are disabled' };
    if (what === 'send' && !(await dk.cacheStatus(store, gate.phoneNumber)).edited)
      return { note: 'Send skipped: no changes' };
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
    while (accountBusy(gate)) await sleep(2000);
    if (isStopping()) return { error: 'not run, the server was stopping' };
    if (what !== 'send') {
      const pulled = await startPull(gate, what, { scheduled: true });
      return pulled.state === 'failed' ? { error: pulled.error } : {};
    }
    // Claimed with no await since the busy test, and held while the send is prepared; it ends once the job is
    // registered, or on a refusal. The gate record was read when the schedule started.
    const started = await withAccount(
      gate,
      async (): Promise<{ error?: string; note?: string; job?: Promise<JobState> }> => {
        if (!(await sameConnection(gate, { boardProfile: true }))) {
          return {
            note: "Send skipped: the gate's connection or board profile changed while the schedule ran",
          };
        }
        const prepared = await prepareGateSend(gate, { preview: true });
        if (isStopping()) return { error: 'not run, the server was stopping' };
        if (prepared.profileBlockers.length) {
          return {
            note: `Send skipped: ${prepared.profileBlockers.length} unsent change(s) need what this gate's board does not have`,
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
        return { job: startSend(gate, prepared, { scheduled: true }) };
      },
      { send: true },
    );
    if (!started.job) return started;
    const job = await started.job;
    return job.state === 'failed' ? { error: job.error } : {};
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
    try {
      await dk.updateScheduleRun(store, sch.id, {
        lastRun: new Date().toISOString(),
        lastResult: errors.length ? 'failed' : 'done',
        lastError: [...errors, ...notes].join('; ') || null,
      });
    } catch (err) {
      logger('schedule').error`Schedule result not saved: ${(err as Error).message}`;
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
    checkRelayTimers,
  };
}
