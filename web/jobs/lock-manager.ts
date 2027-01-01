/**
 * @module web/jobs/lock-manager
 *
 * Unified gate lock manager: connection registry, per-account serialization locks,
 * deleting guards, armed local-sync lease expiry timers, buzz timer tracking,
 * snapshot refresh tracking, and running schedule tracking.
 */
import crypto from 'node:crypto';
import * as dk from '../../index.ts';
import { markDbError } from '../../src/db.ts';
import type { Schedule } from '../../src/types.ts';
import type { ContextModule, Gate, JobState, LocalSyncLease, Reply } from '../context.ts';
import {
  SEND_RUNNING_TEXT,
  SEND_STARTING_TEXT,
  STALE_SEND_TEXT,
  type AccountHold,
} from './helpers.ts';

export type { AccountHold } from './helpers.ts';

export const DELETING_GATE_TEXT = "This gate's data is being deleted. Try again in a moment.";
export const RESTARTING_TEXT = 'The server is restarting. Try again in a moment.';
export const SERVER_RESTARTING_CODE = 'SERVER_RESTARTING';

export type AdmissionPhase = 'open' | 'usbDrain' | 'closed';
export type AdmissionRequest =
  | { kind: 'http' }
  | { kind: 'key' }
  | { kind: 'lease' }
  | { kind: 'usb_inflight'; phone: string; leaseId?: string; isRelayEvent?: boolean };

const DEFAULT_JOB_LEASE_MS = 5 * 60_000;
export const EXPIRY_RELEASE_TIMEOUT_MS = 5_000;

async function awaitBounded(
  work: Promise<void>,
  timeoutMs = EXPIRY_RELEASE_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class JobConflictError extends Error {}
class CloudFenceConflictError extends Error {
  readonly scope: 'account' | 'gate';
  readonly code = 'CLOUD_OPERATION_FENCED';
  constructor(scope: 'account' | 'gate', message: string) {
    super(message);
    this.scope = scope;
  }
}

const isBusyLockError = (err: unknown): boolean =>
  err instanceof JobConflictError ||
  err instanceof CloudFenceConflictError ||
  (typeof err === 'object' && err !== null && 'code' in err && err.code === '55P03');

interface HoldMeta {
  jobIds: string[];
  leaseMs: number;
  leaseExpiresAt: number;
  heartbeat?: ReturnType<typeof setInterval>;
  pgLease?: dk.PgLockLease;
  handedOver?: boolean;
  released?: boolean;
  releasePromise?: Promise<void>;
  controller?: AbortController;
  lostReason?: Error;
}

/**
 * The gate connections and what limits them: the current or last connection of each gate, one connection at a time
 * per DKS account (relay calls included), armed local-sync lease expiry timers, buzz auto-release timers,
 * snapshot refreshes, running schedules, per-gate deleting guards, and the shutdown flag.
 *
 * @param deps - Injected module dependencies.
 * @returns Unified gate lock manager.
 */
export function createLockManager(
  deps: Pick<ContextModule, 'siteNameOf' | 'store'> & { pgLocks?: dk.PgLockPool },
) {
  const { pgLocks, siteNameOf, store } = deps;
  const workerId = crypto.randomUUID();
  const hasDb = Boolean(
    store && typeof store === 'object' && 'pool' in store && store.pool !== null,
  );
  const holdMetas = new WeakMap<AccountHold, HoldMeta>();
  const localSyncJobIds = new Map<string, string>(); // leaseId -> gate_jobs.id
  const expiringLeases = new Map<string, Promise<void>>(); // leaseId -> in-flight expiry release
  const expiringPhones = new Map<string, Promise<void>>(); // phone -> in-flight expiry release + handler
  const pendingWork = new Set<symbol>();
  const isLeaseExpiring = (leaseId: string): boolean => expiringLeases.has(leaseId);
  /** The gate values updateGateLogin stores. */
  const CONNECTION_FIELDS = [
    'connType',
    'masterCode',
    'dksUser',
    'dksPassword',
    'dksPhone',
    'dkCloudEnabled',
    'dkCloudEntrySystemId',
    'netHost',
    'netPort',
    'serialDevice',
    'serialBaud',
    'bridgeDevice',
  ] as const;
  /** The board profile inputs a Gate login save stores (setGateBoardProfile). */
  const PROFILE_FIELDS = ['boardModel', 'boardRevision', 'memPlus'] as const;
  const IDLE: JobState = { state: 'idle', log: [] };
  const jobs = new Map<string, JobState>(); // phone -> the gate's current or last connection
  const relayCalls = new Map<string, number>(); // lock key, gate:<phone>, send:<phone>, or bridge:<id> -> holders
  const snapRefreshes = new Map<string, Promise<unknown>>(); // phone -> last single-picture refresh
  const runningSchedules = new Map<string, Schedule>(); // lock key -> schedule running on it
  const deletingGates = new Set<string>(); // normalized phone -> delete-data in progress
  const leaseTimers = new Map<string, ReturnType<typeof setTimeout>>(); // phone -> armed expiry timer
  const buzzTimers = new Map<string, Set<ReturnType<typeof setTimeout>>>(); // phone -> active buzz auto-release timers
  let leaseExpiryHandler:
    ((phone: string, failedJob: JobState, lease: LocalSyncLease) => void | Promise<void>) | null =
    null;
  const setLeaseExpiryHandler = (
    fn: (phone: string, failedJob: JobState, lease: LocalSyncLease) => void | Promise<void>,
  ): void => {
    leaseExpiryHandler = fn;
  };
  /** The key a gate's connections are serialized on: its DKS login, TCP host:port, serial device, or local-serial:<phone>. */
  const lockKeyOf = dk.lockKeyOf;
  const deleteKeyOf = (phone: string): string => dk.phoneDigits(phone) || phone;
  /**
   * The gate's own key in relayCalls, held with its lock key so the lock covers a gate whose lock key is empty or
   * changes while it is held. Its prefix is not one lockKeyOf makes.
   */
  const gateKeyOf = (gate: Gate): string => `gate:${gate.phoneNumber}`;
  /** The key in relayCalls a send's claim holds besides the gate's lock, from before it prepares until its job or lease is registered. */
  const sendKeyOf = (gate: Gate): string => `send:${gate.phoneNumber}`;

  const isDeleting = (phone: string): boolean => deletingGates.has(deleteKeyOf(phone));
  let admissionPhase: AdmissionPhase = 'open';
  const isCriticalLeaseTarget = (
    phone: string,
    leaseId?: string,
    isRelayEvent?: boolean,
  ): boolean => {
    const digits = dk.phoneDigits(phone);
    let job = jobs.get(phone);
    if (!job && digits) {
      for (const [k, candidate] of jobs.entries()) {
        if (dk.phoneDigits(k) === digits) {
          job = candidate;
          break;
        }
      }
    }
    if (!job || !isCriticalLocalLease(job)) return false;
    if (isRelayEvent) return true;
    return Boolean(leaseId && job.lease?.leaseId === leaseId);
  };
  /** Single synchronous admission decision shared by HTTP, key reservation, and lease registration. */
  const canAdmit = (req: AdmissionRequest): boolean => {
    if (admissionPhase === 'open') return true;
    if (admissionPhase === 'closed') return false;
    return (
      req.kind === 'usb_inflight' && isCriticalLeaseTarget(req.phone, req.leaseId, req.isRelayEvent)
    );
  };
  const assertAdmissionOpen = (kind: 'key' | 'lease' = 'key'): void => {
    if (!canAdmit({ kind })) {
      throw dk.httpError(RESTARTING_TEXT, 503, SERVER_RESTARTING_CODE);
    }
  };
  /** Single synchronous admission-check + key-reservation boundary used by every claim path. */
  const reserveKeys = (keys: readonly string[]): void => {
    assertAdmissionOpen('key');
    for (const key of keys) relayCalls.set(key, (relayCalls.get(key) || 0) + 1);
  };
  /** Registers a local-sync lease in `jobs` only if admission is open in the same turn. */
  const registerLocalSyncLease = (phone: string, job: JobState): boolean => {
    if (!canAdmit({ kind: 'lease' })) return false;
    jobs.delete(phone);
    jobs.set(phone, job);
    return true;
  };

  /** Marks synchronous start of trailing DB/cleanup work; call the returned function in `finally` with zero microtask lag. */
  function beginWork(): () => void {
    const token = Symbol();
    pendingWork.add(token);
    return () => {
      pendingWork.delete(token);
    };
  }

  function trackWork(work: Promise<unknown>): void {
    const done = beginWork();
    void work.then(done, done);
  }

  async function claimGateJobKeys(
    lockKeys: readonly string[],
    opts: {
      phone: string | null;
      kind: string;
      state: 'running' | 'leased';
      leaseMs: number;
      recoveryOperationId?: string;
      allowTransmitUnknown?: boolean;
    },
  ): Promise<string[]> {
    if (!hasDb) return [];
    const sorted = [...new Set(lockKeys.filter(Boolean))].sort();
    if (!sorted.length) return [];
    const phoneDigitsOrNull = opts.phone ? dk.phoneDigits(opts.phone) || null : null;
    const isSendOrBinding =
      opts.kind === 'send' || opts.kind === 'local_sync:send' || opts.kind === 'binding';
    const allowUnknownOnSend = Boolean(opts.allowTransmitUnknown && opts.kind === 'send');
    const recoveryOpId = opts.recoveryOperationId ?? null;
    return dk.transaction(store, async (tx) => {
      // Two-level DK Cloud operation fence inside the claim transaction (§2.5.2).
      const accountFenced = await dk.one<{
        operation_id: string;
        account_fence_until: Date | string;
      }>(
        tx,
        `SELECT operation_id, account_fence_until FROM gate_cloud_operations
         WHERE account_lock_key = ANY($1::text[])
           AND status IN ('preflight', 'applying', 'transmit_pending', 'transmitting', 'verifying', 'transmit_unknown')
           AND account_fence_until > now()
           AND ($2::uuid IS NULL OR operation_id <> $2::uuid)
         ORDER BY account_fence_until DESC
         LIMIT 1`,
        [sorted, recoveryOpId],
      );
      if (accountFenced) {
        throw new CloudFenceConflictError(
          'account',
          `A DK Cloud operation is currently active on this DKS account. Try again after ${dk.formatFenceRetryTime(accountFenced.account_fence_until)}.`,
        );
      }
      if (isSendOrBinding && phoneDigitsOrNull) {
        const gateFenced = await dk.one<{ operation_id: string }>(
          tx,
          `SELECT operation_id FROM gate_cloud_operations
           WHERE phone = $1
             AND (
               status IN ('preflight', 'applying', 'transmit_pending', 'transmitting', 'verifying')
               OR (NOT $3::boolean AND status = 'transmit_unknown')
             )
             AND ($2::uuid IS NULL OR operation_id <> $2::uuid)
           LIMIT 1`,
          [phoneDigitsOrNull, recoveryOpId, allowUnknownOnSend],
        );
        if (gateFenced) {
          throw new CloudFenceConflictError(
            'gate',
            'A DK Cloud operation is active or awaiting verification on this gate.',
          );
        }
      }
      await dk.run(
        tx,
        `UPDATE gate_jobs
         SET state = 'cancelled', updated_at = now(), locked_until = NULL, locked_by = NULL
         WHERE lock_key = ANY($1::text[])
           AND state IN ('running', 'leased')
           AND locked_until IS NOT NULL
           AND locked_until < now()`,
        [sorted],
      );
      const ids: string[] = [];
      for (const lockKey of sorted) {
        const id = crypto.randomUUID();
        const row = await dk.one<{ id: string }>(
          tx,
          `INSERT INTO gate_jobs (id, phone, lock_key, kind, state, locked_until, locked_by)
           VALUES ($1, (SELECT phone FROM managed_gates WHERE phone = $2), $3, $4, $5, now() + ($6 * interval '1 millisecond'), $7)
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [id, phoneDigitsOrNull, lockKey, opts.kind, opts.state, opts.leaseMs, workerId],
        );
        if (!row) throw new JobConflictError('Gate job lock conflict');
        ids.push(row.id);
      }
      return ids;
    });
  }

  async function finishGateJobIds(
    ids: readonly string[],
    state: 'done' | 'failed' | 'cancelled' = 'done',
  ): Promise<void> {
    if (!hasDb || !ids.length) return;
    await dk
      .run(
        store,
        `UPDATE gate_jobs
         SET state = $2, updated_at = now(), locked_until = NULL, locked_by = NULL
         WHERE id = ANY($1::text[]) AND state IN ('running', 'leased') AND locked_by = $3`,
        [ids, state, workerId],
      )
      .catch(() => {});
  }

  async function renewGateJobIds(ids: readonly string[], leaseMs: number): Promise<boolean> {
    if (!hasDb || !ids.length) return true;
    const updated = await dk.run(
      store,
      `UPDATE gate_jobs
       SET locked_until = now() + ($2 * interval '1 millisecond'), updated_at = now()
       WHERE id = ANY($1::text[]) AND state IN ('running', 'leased') AND locked_by = $3`,
      [ids, leaseMs, workerId],
    );
    return updated === ids.length;
  }

  async function hasActiveDbJob(lockKeys: readonly string[]): Promise<boolean> {
    if (!hasDb || !lockKeys.length) return false;
    const row = await dk.one<{ x: number }>(
      store,
      `SELECT 1 AS x FROM gate_jobs
       WHERE lock_key = ANY($1::text[])
         AND state IN ('running', 'leased')
         AND (locked_until IS NULL OR locked_until >= now())
       LIMIT 1`,
      [lockKeys],
    );
    return Boolean(row);
  }

  function buildRenewalError(prefix: string, err: unknown): Error {
    const detail = err instanceof Error ? `: ${err.message}` : '';
    return markDbError(
      new Error(`${prefix}${detail}`, err instanceof Error ? { cause: err } : undefined),
    );
  }

  function abortClaim(meta: HoldMeta, reason: Error): void {
    meta.lostReason = reason;
    if (meta.controller && !meta.controller.signal.aborted) {
      meta.controller.abort(reason);
    }
  }

  function startJobHeartbeat(meta: HoldMeta, leaseMs = DEFAULT_JOB_LEASE_MS) {
    if (!hasDb || !meta.jobIds.length) return undefined;
    const intervalMs = Math.max(1000, Math.floor(leaseMs / 3));
    meta.leaseMs = leaseMs;
    const interval = setInterval(() => {
      if (meta.released || !meta.jobIds.length) return;
      const attemptAt = Date.now();
      const renewal = renewGateJobIds(meta.jobIds, leaseMs);
      trackWork(renewal);
      void renewal.then(
        (ok) => {
          if (meta.released) return;
          if (!ok) {
            abortClaim(meta, new Error('Gate job lease was lost'));
            return;
          }
          meta.leaseExpiresAt = Math.max(meta.leaseExpiresAt, attemptAt + leaseMs);
        },
        (err: unknown) => {
          if (meta.released) return;
          if (Date.now() + intervalMs >= meta.leaseExpiresAt) {
            abortClaim(meta, buildRenewalError('Gate job lease renewal failed before expiry', err));
          }
        },
      );
    }, intervalMs);
    interval.unref();
    return interval;
  }

  function finishLocalSyncJob(
    leaseId: string,
    state: 'done' | 'failed' | 'cancelled' = 'done',
  ): Promise<void> {
    const jobId = localSyncJobIds.get(leaseId);
    if (!jobId) return Promise.resolve();
    localSyncJobIds.delete(leaseId);
    const work = finishGateJobIds([jobId], state);
    trackWork(work);
    return work;
  }

  async function claimLocalSyncJob(
    gate: Gate,
    leaseId: string,
    what: string,
    expiresAt: number,
  ): Promise<void> {
    assertAdmissionOpen();
    if (!hasDb) return;
    await pruneExpiredFor(gate.phoneNumber);
    const leaseMs = Math.max(1000, expiresAt - Date.now());
    // Local RS-232 Web Serial talks to the gate's own serial port; lock only the gate key, never a shared DKS account.
    const lockKey = gateKeyOf(gate);
    try {
      const ids = await claimGateJobKeys([lockKey], {
        phone: gate.phoneNumber,
        kind: `local_sync:${what}`,
        state: 'leased',
        leaseMs,
      });
      if (ids[0]) localSyncJobIds.set(leaseId, ids[0]);
    } catch (err) {
      if (isBusyLockError(err)) throw dk.httpError(await busyMessage(gate), 409);
      throw err;
    }
  }

  /** Atomically transfers one claimed `gate_jobs` row from an `acquireAccount` hold into a persistent local-sync lease. */
  async function promoteHoldToLocalSync(
    hold: AccountHold,
    gate: Gate,
    leaseId: string,
    what: string,
    expiresAt: number,
  ): Promise<void> {
    const meta = holdMetas.get(hold);
    if (!hasDb || !meta || !meta.jobIds.length) return;
    const lockKey = gateKeyOf(gate);
    const leaseMs = Math.max(1000, expiresAt - Date.now());
    const row = await dk.one<{ id: string }>(
      store,
      `UPDATE gate_jobs
       SET kind = $2, state = 'leased', locked_until = now() + ($3 * interval '1 millisecond'), updated_at = now()
       WHERE id = ANY($1::text[]) AND lock_key = $4 AND state = 'running' AND locked_by = $5
       RETURNING id`,
      [meta.jobIds, `local_sync:${what}`, leaseMs, lockKey, workerId],
    );
    if (row) {
      localSyncJobIds.set(leaseId, row.id);
      meta.jobIds = meta.jobIds.filter((id) => id !== row.id);
    }
  }

  /** Clears any armed lease expiry timer for `phone` and, when `finishState` is given, returns the DB release promise. */
  function clearLeaseTimer(
    phone: string,
    finishState?: 'done' | 'failed' | 'cancelled',
  ): Promise<void> {
    const timer = leaseTimers.get(phone);
    if (timer) {
      clearTimeout(timer);
      leaseTimers.delete(phone);
    }
    if (finishState) {
      const leaseId = jobs.get(phone)?.lease?.leaseId;
      if (leaseId) return finishLocalSyncJob(leaseId, finishState);
    }
    return Promise.resolve();
  }

  /** Arms an unref'd expiry timer for `phone`'s local-sync lease (re-arming on timer jitter). */
  function armLeaseTimer(phone: string, expiresAt: number): void {
    void clearLeaseTimer(phone);
    const leaseId = jobs.get(phone)?.lease?.leaseId;
    if (leaseId && expiringLeases.has(leaseId)) return;
    if (leaseId) {
      const jobId = localSyncJobIds.get(leaseId);
      if (jobId) {
        const leaseMs = Math.max(1000, expiresAt - Date.now());
        trackWork(renewGateJobIds([jobId], leaseMs));
      }
    }
    const delay = Math.max(0, expiresAt - Date.now());
    const timer = setTimeout(() => {
      leaseTimers.delete(phone);
      const job = jobs.get(phone);
      if (
        !job ||
        job.state !== 'running' ||
        !job.lease ||
        job.lease.completing ||
        expiringLeases.has(job.lease.leaseId)
      ) {
        return;
      }
      if (job.lease.expiresAt > Date.now()) {
        armLeaseTimer(phone, job.lease.expiresAt);
        return;
      }
      void pruneExpiredLease(phone, Date.now());
    }, delay);
    timer.unref();
    leaseTimers.set(phone, timer);
  }

  /** Registers an active buzz auto-release timer so shutdown drains it cleanly. */
  function trackBuzzTimer(phone: string, timer: ReturnType<typeof setTimeout>): void {
    let set = buzzTimers.get(phone);
    if (!set) {
      set = new Set();
      buzzTimers.set(phone, set);
    }
    set.add(timer);
  }

  /** Removes a completed buzz auto-release timer from shutdown tracking. */
  function clearBuzzTimer(phone: string, timer: ReturnType<typeof setTimeout>): void {
    const set = buzzTimers.get(phone);
    if (!set) return;
    set.delete(timer);
    if (!set.size) buzzTimers.delete(phone);
  }

  const activeBuzzTimers = (): number => {
    let count = 0;
    for (const set of buzzTimers.values()) count += set.size;
    return count;
  };

  // Pure predicate: true when a running local-sync lease has passed its expiry deadline (and is not completing).
  const isLeaseExpired = (job: JobState, now = Date.now()): boolean =>
    Boolean(
      job.state === 'running' && job.lease && !job.lease.completing && job.lease.expiresAt <= now,
    );

  // Pure predicate: true when `job` is actively running (excluding expired leases whose timer has not fired yet).
  const isActivelyRunning = (job: JobState, now = Date.now()): boolean =>
    job.state === 'running' && !isLeaseExpired(job, now);

  /**
   * Expires a timed-out local-sync lease on `phone`, waiting for the durable `gate_jobs` release
   * (bounded by `EXPIRY_RELEASE_TIMEOUT_MS`) before publishing the failed job and firing the expiry hook once.
   */
  function pruneExpiredLease(phone: string, now = Date.now()): Promise<void> {
    // Check phone barrier before !job.lease so fresh callers arriving after failed.lease is
    // removed still wait until the handler emits the old job's failed SSE event.
    const existingPhone = expiringPhones.get(phone);
    if (existingPhone) return existingPhone;
    const job = jobs.get(phone);
    if (!job || !job.lease) return Promise.resolve();
    const expiredLease = job.lease;
    const existing = expiringLeases.get(expiredLease.leaseId);
    if (existing) return existing;
    if (!isLeaseExpired(job, now)) return Promise.resolve();
    void clearLeaseTimer(phone);
    const releaseWork = finishLocalSyncJob(expiredLease.leaseId, 'cancelled');
    const work = (async () => {
      await awaitBounded(releaseWork);
      if (
        jobs.get(phone) !== job ||
        job.state !== 'running' ||
        job.lease?.leaseId !== expiredLease.leaseId
      ) {
        return;
      }
      const error = 'Local RS-232 browser sync timed out (disconnected before completing).';
      const failed: JobState = {
        ...job,
        state: 'failed',
        error,
        finishedAt: new Date(now),
        log: [...job.log, `${new Date(now).toLocaleTimeString('en-US')}  Error: ${error}`].slice(
          -500,
        ),
      };
      delete failed.lease;
      jobs.set(phone, failed);
      if (leaseExpiryHandler) {
        // Wait for the handler's bounded snapshot emit before releasing waiters
        // so the expired job's failed SSE event always precedes any successor's running event.
        const emitted = Promise.resolve(leaseExpiryHandler(phone, failed, expiredLease)).catch(
          () => {},
        );
        // Keep the outer guard slightly above the handler's own inner bound to avoid timer-order coupling.
        await awaitBounded(emitted, EXPIRY_RELEASE_TIMEOUT_MS + 500);
      }
    })().finally(() => {
      expiringLeases.delete(expiredLease.leaseId);
      expiringPhones.delete(phone);
    });
    expiringLeases.set(expiredLease.leaseId, work);
    expiringPhones.set(phone, work);
    trackWork(work);
    return work;
  }

  // Finalizes and awaits any expired or expiring lease on `phone` or sharing `account` before lock checks.
  async function pruneExpiredFor(phone: string, account?: string): Promise<void> {
    const now = Date.now();
    const pending: Promise<void>[] = [pruneExpiredLease(phone, now)];
    if (account) {
      for (const [otherPhone, job] of jobs.entries()) {
        if (
          otherPhone !== phone &&
          job.account === account &&
          (isLeaseExpired(job, now) || expiringPhones.has(otherPhone))
        ) {
          pending.push(pruneExpiredLease(otherPhone, now));
        }
      }
    }
    await Promise.all(pending);
  }

  // Pure read: expiry is driven by armed timers (and mutating lock/lease entry points).
  const currentJob = (phone: string): JobState => jobs.get(phone) || IDLE;

  /**
   * Pure read: the running connection on a lock key, if any (excludes expired local-sync leases).
   *
   * @param account - Normalized lock key.
   * @returns `JobState | undefined` result.
   */
  const runningOn = (account: string): JobState | undefined => {
    if (!account) return undefined;
    const now = Date.now();
    return [...jobs.values()].find((job) => job.account === account && isActivelyRunning(job, now));
  };

  /**
   * Pure read: busy when the gate is being deleted, has an active connection running (excluding expired leases),
   * has a relay call or lock held, or its lock key does.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @returns True when the condition holds.
   */
  const accountBusyLocal = (gate: Gate): boolean => {
    if (isDeleting(gate.phoneNumber)) return true;
    if (isActivelyRunning(currentJob(gate.phoneNumber))) return true;
    if (relayCalls.get(gateKeyOf(gate))) return true;
    const key = lockKeyOf(gate);
    if (!key) return false;
    return Boolean(runningOn(key)) || Boolean(relayCalls.get(key));
  };

  const accountBusy = async (gate: Gate, opts?: { send?: boolean }): Promise<boolean> => {
    if (accountBusyLocal(gate)) return true;
    const gateKey = gateKeyOf(gate);
    if (await hasActiveDbJob([gateKey])) return true;
    if (!hasDb) return false;
    const phoneKey = dk.phoneDigits(gate.phoneNumber) || null;
    const key = lockKeyOf(gate);
    const fenceKeys = [gateKey, ...(key ? [key] : [])];
    const fenced = await dk.one<{ x: number }>(
      store,
      `SELECT 1 AS x FROM gate_cloud_operations
       WHERE status IN ('preflight', 'applying', 'transmit_pending', 'transmitting', 'verifying', 'transmit_unknown')
         AND (
           (account_lock_key = ANY($1::text[]) AND account_fence_until > now())
           OR ($2::boolean AND phone = $3)
         )
       LIMIT 1`,
      [fenceKeys, Boolean(opts?.send), phoneKey],
    );
    if (fenced) return true;
    if (!key) return false;
    const row = await dk.one<{ x: number }>(
      store,
      `SELECT 1 AS x FROM gate_jobs
       WHERE lock_key = $1
         AND state IN ('running', 'leased')
         AND (locked_until IS NULL OR locked_until >= now())
         AND NOT (kind LIKE 'local_sync:%' AND phone IS DISTINCT FROM $2)
       LIMIT 1`,
      [key, phoneKey],
    );
    return Boolean(row);
  };

  /**
   * Pure read: the gate a user is adding (its first pull), or null.
   *
   * @param user - Local account username (or actor name for audit logs).
   * @returns `JobState | null` result.
   */
  const addingJobOf = (user: string): JobState | null =>
    [...jobs.values()].reverse().find((job) => job.adding && job.user === user) || null;

  /**
   * Forgets the gate's last connection and clears any armed lease timer (its stored data was deleted).
   *
   * @param phone - Gate system phone number (digits or formatted).
   */
  function forgetJob(phone: string): void {
    void clearLeaseTimer(phone, 'cancelled');
    jobs.delete(phone);
  }

  /**
   * Checks both in-process state and unexpired `gate_jobs` rows across processes.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @returns Promise resolving to `Reply | null`.
   */
  const busy = async (gate: Gate): Promise<Reply | null> =>
    (await accountBusy(gate)) ? [409, { error: await busyMessage(gate) }] : null;

  function decRelayKeys(hold: AccountHold): void {
    for (const key of hold) {
      const remaining = (relayCalls.get(key) || 0) - 1;
      if (remaining > 0) relayCalls.set(key, remaining);
      else relayCalls.delete(key);
    }
  }

  function releaseAccountAsync(
    hold: AccountHold,
    state: 'done' | 'failed' | 'cancelled' = 'done',
  ): Promise<void> {
    const meta = holdMetas.get(hold);
    if (!meta) {
      decRelayKeys(hold);
      return Promise.resolve();
    }
    if (meta.released) return meta.releasePromise ?? Promise.resolve();
    meta.released = true;
    decRelayKeys(hold);
    clearInterval(meta.heartbeat);
    const work = (async () => {
      await finishGateJobIds(meta.jobIds, state);
      if (meta.pgLease) await meta.pgLease.release().catch(() => {});
    })();
    meta.releasePromise = work;
    trackWork(work);
    return work;
  }

  /**
   * Transfers ownership of a claim from `withAccount` (or caller) to a running job. Releases the advisory-lock PG
   * connection immediately so `gate_jobs` owns job-length exclusion with zero held PG connections. Returns an
   * AbortSignal for `gate_jobs` lease loss, a live `confirm()` renewal check, and an idempotent release function.
   */
  function adoptClaim(claim: AccountHold): {
    signal: AbortSignal;
    confirm: () => Promise<void>;
    release: (state?: 'done' | 'failed' | 'cancelled') => Promise<void>;
  } {
    const meta = holdMetas.get(claim);
    const controller = new AbortController();
    if (meta) {
      if (meta.pgLease?.signal.aborted) {
        const reason =
          meta.pgLease.signal.reason instanceof Error
            ? meta.pgLease.signal.reason
            : new Error('Advisory lock lost');
        meta.lostReason = reason;
        controller.abort(reason);
        void releaseAccountAsync(claim, 'failed');
        throw reason;
      }
      meta.handedOver = true;
      meta.controller = controller;
      if (meta.lostReason) {
        controller.abort(meta.lostReason);
      }
      if (meta.pgLease) {
        const pgLease = meta.pgLease;
        meta.pgLease = undefined;
        trackWork(pgLease.release().catch(() => {}));
      }
    }
    const confirm = async (): Promise<void> => {
      if (controller.signal.aborted) {
        throw controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new Error('Gate job lease was lost');
      }
      if (!meta || !hasDb || !meta.jobIds.length) return;
      if (meta.released) {
        const reason = new Error('Gate job lease was already released');
        abortClaim(meta, reason);
        throw reason;
      }
      const attemptAt = Date.now();
      let ok: boolean;
      try {
        ok = await renewGateJobIds(meta.jobIds, meta.leaseMs);
      } catch (err) {
        const reason = buildRenewalError('Gate job lease confirmation failed', err);
        abortClaim(meta, reason);
        throw reason;
      }
      if (!ok) {
        const reason = new Error('Gate job lease was lost');
        abortClaim(meta, reason);
        throw reason;
      }
      meta.leaseExpiresAt = Math.max(meta.leaseExpiresAt, attemptAt + meta.leaseMs);
    };
    return {
      signal: controller.signal,
      confirm,
      release: (state = 'done') => releaseAccountAsync(claim, state),
    };
  }

  /**
   * Counts one holder on the gate's own key and, when it has one, on its lock key (refused 409 while accountBusy).
   * Checked and incremented with no await in between, then backed by `gate_jobs` + `pgLocks` when available.
   */
  async function acquireAccount(
    gate: Gate,
    {
      send = false,
      also,
      alsoGate,
      kind,
      recoveryOperationId,
      allowTransmitUnknown,
    }: {
      send?: boolean;
      also?: Gate;
      alsoGate?: Gate;
      kind?: string;
      recoveryOperationId?: string;
      allowTransmitUnknown?: boolean;
    } = {},
  ): Promise<AccountHold> {
    assertAdmissionOpen();
    const account = lockKeyOf(gate);
    const alsoAccount = also ? lockKeyOf(also) : '';
    const alsoGateAccount = alsoGate ? lockKeyOf(alsoGate) : '';
    await pruneExpiredFor(gate.phoneNumber, account);
    if (also) await pruneExpiredFor(also.phoneNumber, alsoAccount);
    if (alsoGate) await pruneExpiredFor(alsoGate.phoneNumber, alsoGateAccount);
    if (accountBusyLocal(gate)) throw dk.httpError(await busyMessage(gate), 409);
    if (alsoGate && accountBusyLocal(alsoGate)) {
      throw dk.httpError(await busyMessage(alsoGate), 409);
    }
    if (
      also &&
      alsoAccount &&
      alsoAccount !== account &&
      (runningOn(alsoAccount) || relayCalls.get(alsoAccount))
    ) {
      throw dk.httpError(await busyMessage(also), 409);
    }
    const holdSet = new Set<string>([gateKeyOf(gate)]);
    if (account) holdSet.add(account);
    if (alsoAccount) holdSet.add(alsoAccount);
    if (alsoGate) holdSet.add(gateKeyOf(alsoGate));
    if (alsoGateAccount) holdSet.add(alsoGateAccount);
    if (send) holdSet.add(sendKeyOf(gate));
    const hold: AccountHold = [...holdSet];
    reserveKeys(hold);
    let jobIds: string[] = [];
    let pgLease: dk.PgLockLease | undefined;
    try {
      jobIds = await claimGateJobKeys(hold, {
        phone: gate.phoneNumber,
        kind: kind ?? (send ? 'send' : 'account'),
        state: 'running',
        leaseMs: DEFAULT_JOB_LEASE_MS,
        recoveryOperationId,
        allowTransmitUnknown,
      });
      if (pgLocks) {
        pgLease = await pgLocks.acquire(hold);
      }
    } catch (err) {
      decRelayKeys(hold);
      await finishGateJobIds(jobIds, 'failed');
      if (err instanceof CloudFenceConflictError) {
        throw dk.httpError(err.message, 409, err.code);
      }
      if (isBusyLockError(err)) throw dk.httpError(await busyMessage(gate), 409);
      throw err;
    }
    const meta: HoldMeta = {
      jobIds,
      pgLease,
      leaseMs: DEFAULT_JOB_LEASE_MS,
      leaseExpiresAt: Date.now() + DEFAULT_JOB_LEASE_MS,
    };
    meta.heartbeat = startJobHeartbeat(meta);
    holdMetas.set(hold, meta);
    return hold;
  }

  /** Acquires a recovery claim bound to one cloud `operationId`, bypassing only that operation's own fence. */
  function acquireRecoveryClaim(gate: Gate, operationId: string): Promise<AccountHold> {
    return acquireAccount(gate, {
      kind: 'cloud_recovery',
      recoveryOperationId: operationId,
    });
  }

  /** Takes one holder off each key of a hold acquireAccount returned, and releases DB job/advisory locks asynchronously. */
  function releaseAccount(hold: AccountHold): void {
    void releaseAccountAsync(hold, 'done');
  }

  /**
   * Marks `gate` as deleting and holds its gate, lock, and owned bridge keys before `fn` deletes rows/sockets.
   * Refuses 409 if the gate is already deleting, busy, or has a bridge operation running.
   */
  async function withGateDelete<T>(
    gate: Gate,
    fn: () => Promise<T>,
    bridgeIds: readonly string[] = [],
  ): Promise<T> {
    assertAdmissionOpen();
    const dkey = deleteKeyOf(gate.phoneNumber);
    if (deletingGates.has(dkey)) throw dk.httpError(DELETING_GATE_TEXT, 409);
    await pruneExpiredFor(gate.phoneNumber, lockKeyOf(gate));
    if (accountBusyLocal(gate)) throw dk.httpError(await busyMessage(gate), 409);
    const bridgeKeys = [...new Set(bridgeIds.filter(Boolean).map((id) => `bridge:${id}`))];
    for (const bkey of bridgeKeys) {
      if (runningOn(bkey) || relayCalls.get(bkey)) throw dk.bridgeAdminFailure('session_open');
    }
    const account = lockKeyOf(gate);
    const hold: AccountHold = [gateKeyOf(gate), ...(account ? [account] : []), ...bridgeKeys];
    reserveKeys(hold);
    deletingGates.add(dkey);
    let jobIds: string[] = [];
    let pgLease: dk.PgLockLease | undefined;
    try {
      jobIds = await claimGateJobKeys(hold, {
        phone: gate.phoneNumber,
        kind: 'delete',
        state: 'running',
        leaseMs: DEFAULT_JOB_LEASE_MS,
      });
      if (pgLocks) {
        pgLease = await pgLocks.acquire(hold);
      }
      const meta: HoldMeta = {
        jobIds,
        pgLease,
        leaseMs: DEFAULT_JOB_LEASE_MS,
        leaseExpiresAt: Date.now() + DEFAULT_JOB_LEASE_MS,
      };
      meta.heartbeat = startJobHeartbeat(meta);
      holdMetas.set(hold, meta);
    } catch (err) {
      decRelayKeys(hold);
      deletingGates.delete(dkey);
      await finishGateJobIds(jobIds, 'failed');
      if (err instanceof CloudFenceConflictError) {
        throw dk.httpError(err.message, 409, err.code);
      }
      if (isBusyLockError(err)) throw dk.httpError(await busyMessage(gate), 409);
      throw err;
    }
    let failed = false;
    try {
      return await fn();
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      await releaseAccountAsync(hold, failed ? 'failed' : 'done');
      deletingGates.delete(dkey);
    }
  }

  /** Runs `fn` while holding an already-acquired `claim`, releasing it in `finally` unless adopted. */
  async function runWithClaim<T>(claim: AccountHold, fn: () => Promise<T>): Promise<T> {
    let failed = false;
    try {
      return await fn();
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      if (!holdMetas.get(claim)?.handedOver) {
        await releaseAccountAsync(claim, failed ? 'failed' : 'done');
      }
    }
  }

  /**
   * Runs a live relay call (GetRelays/SetRelays) on the gate's DKS account; refused (409) while that account is busy.
   */
  async function withAccount<T>(
    gate: Gate,
    fn: (claim: AccountHold) => Promise<T>,
    opts: { send?: boolean; also?: Gate; alsoGate?: Gate; allowTransmitUnknown?: boolean } = {},
  ): Promise<T> {
    const claim = await acquireAccount(gate, opts);
    return runWithClaim(claim, () => fn(claim));
  }

  /**
   * Coordinates with running gate jobs targeting `deviceId` (`SB-20`): refuses with `BRIDGE_IN_USE` (409)
   * while a pull/send/relay job holds `bridge:<deviceId>`, and holds `bridge:<deviceId>` for the duration.
   */
  async function withBridgeLock<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
    const key = `bridge:${deviceId}`;
    if (runningOn(key) || relayCalls.get(key)) {
      throw dk.bridgeAdminFailure('session_open');
    }
    const hold: AccountHold = [key];
    reserveKeys(hold);
    let jobIds: string[] = [];
    let pgLease: dk.PgLockLease | undefined;
    try {
      jobIds = await claimGateJobKeys(hold, {
        phone: null,
        kind: 'bridge_admin',
        state: 'running',
        leaseMs: DEFAULT_JOB_LEASE_MS,
      });
      if (pgLocks) {
        pgLease = await pgLocks.acquire(hold);
      }
      const meta: HoldMeta = {
        jobIds,
        pgLease,
        leaseMs: DEFAULT_JOB_LEASE_MS,
        leaseExpiresAt: Date.now() + DEFAULT_JOB_LEASE_MS,
      };
      meta.heartbeat = startJobHeartbeat(meta);
      holdMetas.set(hold, meta);
    } catch (err) {
      decRelayKeys(hold);
      await finishGateJobIds(jobIds, 'failed');
      if (isBusyLockError(err)) throw dk.bridgeAdminFailure('session_open');
      throw err;
    }
    let failed = false;
    try {
      return await fn();
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      await releaseAccountAsync(hold, failed ? 'failed' : 'done');
    }
  }

  /**
   * For a change that replaces the working copy as a whole (Reset to gate, a pull-archive restore, some History
   * reverts), refused (409) while deleting or while a send of the gate is claimed or runs.
   * Otherwise holds the gate's own key until release is called.
   */
  function holdUnlessSending(gate: Gate, text = SEND_RUNNING_TEXT): Reply | (() => void) {
    if (!canAdmit({ kind: 'key' })) {
      return [503, { error: RESTARTING_TEXT, code: SERVER_RESTARTING_CODE }];
    }
    if (isDeleting(gate.phoneNumber)) return [409, { error: DELETING_GATE_TEXT }];
    if (relayCalls.get(sendKeyOf(gate))) return [409, { error: text }];
    void pruneExpiredLease(gate.phoneNumber);
    const job = currentJob(gate.phoneNumber);
    if (isActivelyRunning(job) && job.what === 'send') return [409, { error: text }];
    const key = gateKeyOf(gate);
    reserveKeys([key]);
    return () => releaseAccount([key]);
  }

  /**
   * Re-reads the gate: false when the row is gone or a login save changed the gate's connection or (with boardProfile)
   * its board profile since the given record was read.
   */
  async function sameConnection(
    gate: Gate,
    { boardProfile = false }: { boardProfile?: boolean } = {},
    known?: dk.GateRecord | null,
  ): Promise<boolean> {
    const stored = known === undefined ? await dk.getGate(store, gate.phoneNumber) : known;
    const fields = boardProfile ? [...CONNECTION_FIELDS, ...PROFILE_FIELDS] : CONNECTION_FIELDS;
    return stored !== null && fields.every((key) => (stored[key] ?? null) === (gate[key] ?? null));
  }

  /**
   * Inside the gate's lock, refuses a request that was given the record before a login save changed the gate's
   * connection or, with boardProfile, its board profile.
   */
  async function requireSameConnection(
    gate: Gate,
    opts: { boardProfile?: boolean } = {},
    known?: dk.GateRecord | null,
  ): Promise<void> {
    if (!(await sameConnection(gate, opts, known)))
      throw dk.httpError(opts.boardProfile ? STALE_SEND_TEXT : relayBusyText(gate), 409);
  }

  /** The busy text while no connection runs (a live relay call holds the account); it does not read the job map. */
  function relayBusyText(gate: Gate): string {
    const linkWord =
      dk.isDirectConnType(gate.connType) || dk.isClientConnType(gate.connType)
        ? 'connection'
        : 'DKS login';
    return `A live relay check is running on this gate's ${linkWord}. Try again in a moment.`;
  }

  async function busyMessage(gate: Gate): Promise<string> {
    if (isDeleting(gate.phoneNumber)) return DELETING_GATE_TEXT;
    const gateJob = currentJob(gate.phoneNumber);
    const running = isActivelyRunning(gateJob) ? gateJob : runningOn(lockKeyOf(gate));
    const direct = dk.isDirectConnType(gate.connType);
    const local = dk.isClientConnType(gate.connType);
    if (!running) return relayCalls.get(sendKeyOf(gate)) ? SEND_STARTING_TEXT : relayBusyText(gate);
    if (running.phoneNumber === gate.phoneNumber) {
      return running.localSync
        ? 'A Local RS-232 (Web Serial) sync is already running on this gate'
        : 'A gate connection is already running';
    }
    const other =
      (await siteNameOf(running.phoneNumber ?? '')) ||
      `the gate ending ${String(running.phoneNumber).slice(-4)}`;
    return `A gate connection is already running for ${other}, which uses the same ${direct || local ? 'gate connection' : 'DKS login'}`;
  }

  /** Server shutdown phase 1: stop new work, allow only already-critical browser USB sends. */
  const stopNewJobs = (): void => {
    if (admissionPhase === 'open') admissionPhase = 'usbDrain';
  };
  /** Server shutdown phase 2: close admission completely before the final producer-idle check. */
  const closeAdmission = (): void => {
    admissionPhase = 'closed';
  };
  const getAdmissionPhase = (): AdmissionPhase => admissionPhase;
  const isStopping = (): boolean => admissionPhase !== 'open';
  const isCriticalLocalLease = (job: JobState): boolean =>
    Boolean(
      isActivelyRunning(job) &&
      job.localSync &&
      job.lease &&
      (Boolean(job.lease.completing) ||
        (job.lease.what !== 'relays' &&
          (job.lease.phase === 'writing' || job.lease.phase === 'verifying'))),
    );

  /** Pure read: true while any local-sync lease is in EEPROM-write, post-write verify, or mid-commit completion. */
  const hasCriticalLocalSync = (): boolean => [...jobs.values()].some(isCriticalLocalLease);

  /** Immediately finalizes non-critical local-sync leases (connecting/reading/relays) so shutdown never blocks on them. */
  function cancelNonCriticalLocalSyncs(): void {
    const now = Date.now();
    for (const [phone, job] of jobs.entries()) {
      if (job.state !== 'running' || !job.localSync || !job.lease) continue;
      if (isCriticalLocalLease(job)) continue;
      void clearLeaseTimer(phone, 'cancelled');
      job.state = 'failed';
      job.error = 'Server restarting';
      job.finishedAt = new Date(now);
      job.log.push(`${new Date(now).toLocaleTimeString('en-US')}  Error: Server restarting`);
      if (job.log.length > 500) job.log.shift();
      delete job.lease;
    }
  }

  /**
   * Pure read: running connections relevant to shutdown (server-side jobs plus critical local-sync leases).
   *
   * @returns `JobState[]` result.
   */
  const runningJobs = (): JobState[] =>
    [...jobs.values()].filter(
      (job) => isActivelyRunning(job) && (!job.localSync || isCriticalLocalLease(job)),
    );

  const connectionsIdle = (): boolean =>
    !runningJobs().length &&
    !hasCriticalLocalSync() &&
    !relayCalls.size &&
    !pendingWork.size &&
    !activeBuzzTimers() &&
    !runningSchedules.size;

  return {
    jobs,
    snapRefreshes,
    runningSchedules,
    lockKeyOf,
    currentJob,
    accountBusy,
    accountBusyLocal,
    addingJobOf,
    forgetJob,
    busy,
    busyMessage,
    acquireAccount,
    acquireRecoveryClaim,
    releaseAccount,
    releaseAccountAsync,
    adoptClaim,
    claimLocalSyncJob,
    promoteHoldToLocalSync,
    finishLocalSyncJob,
    runWithClaim,
    withAccount,
    withBridgeLock,
    withGateDelete,
    isDeleting,
    holdUnlessSending,
    sameConnection,
    requireSameConnection,
    canAdmit,
    registerLocalSyncLease,
    admissionPhase: getAdmissionPhase,
    stopNewJobs,
    closeAdmission,
    isStopping,
    runningJobs,
    connectionsIdle,
    hasCriticalLocalSync,
    cancelNonCriticalLocalSyncs,
    armLeaseTimer,
    clearLeaseTimer,
    beginWork,
    trackWork,
    trackBuzzTimer,
    clearBuzzTimer,
    activeBuzzTimers,
    isLeaseExpiring,
    pruneExpiredFor,
    pruneExpiredLease,
    setLeaseExpiryHandler,
  };
}
export type LockManager = ReturnType<typeof createLockManager>;
