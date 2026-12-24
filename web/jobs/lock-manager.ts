/**
 * @module web/jobs/lock-manager
 *
 * Unified gate lock manager: connection registry, per-account serialization locks,
 * deleting guards, armed local-sync lease expiry timers, buzz timer tracking,
 * snapshot refresh tracking, and running schedule tracking.
 */
import * as dk from '../../index.ts';
import type { Schedule } from '../../src/types.ts';
import type { ContextModule, Gate, JobState, LocalSyncLease, Reply } from '../context.ts';
import {
  SEND_RUNNING_TEXT,
  SEND_STARTING_TEXT,
  STALE_SEND_TEXT,
  type AccountHold,
} from './helpers.ts';

export const DELETING_GATE_TEXT = "This gate's data is being deleted. Try again in a moment.";

/**
 * The gate connections and what limits them: the current or last connection of each gate, one connection at a time
 * per DKS account (relay calls included), armed local-sync lease expiry timers, buzz auto-release timers,
 * snapshot refreshes, running schedules, per-gate deleting guards, and the shutdown flag.
 *
 * @param deps - Injected module dependencies.
 * @returns Unified gate lock manager.
 */
export function createLockManager(deps: Pick<ContextModule, 'siteNameOf' | 'store'>) {
  const { siteNameOf, store } = deps;
  /** The gate values updateGateLogin stores. */
  const CONNECTION_FIELDS = [
    'connType',
    'masterCode',
    'dksUser',
    'dksPassword',
    'dksPhone',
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
    ((phone: string, failedJob: JobState, lease: LocalSyncLease) => void) | null = null;
  const setLeaseExpiryHandler = (
    fn: (phone: string, failedJob: JobState, lease: LocalSyncLease) => void,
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

  /** Clears any armed lease expiry timer for `phone`. */
  function clearLeaseTimer(phone: string): void {
    const timer = leaseTimers.get(phone);
    if (!timer) return;
    clearTimeout(timer);
    leaseTimers.delete(phone);
  }

  /** Arms an unref'd expiry timer for `phone`'s local-sync lease (re-arming on timer jitter). */
  function armLeaseTimer(phone: string, expiresAt: number): void {
    clearLeaseTimer(phone);
    const delay = Math.max(0, expiresAt - Date.now());
    const timer = setTimeout(() => {
      leaseTimers.delete(phone);
      const job = jobs.get(phone);
      if (!job || job.state !== 'running' || !job.lease || job.lease.completing) return;
      if (job.lease.expiresAt > Date.now()) {
        armLeaseTimer(phone, job.lease.expiresAt);
        return;
      }
      pruneExpiredLease(phone, Date.now());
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

  /** Expires a timed-out local-sync lease on `phone`, transitioning it to failed and invoking the expiry hook once. */
  function pruneExpiredLease(phone: string, now = Date.now()): void {
    const job = jobs.get(phone);
    if (!job || !isLeaseExpired(job, now)) return;
    if (!job.lease) return;
    clearLeaseTimer(phone);
    const expiredLease = job.lease;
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
    leaseExpiryHandler?.(phone, failed, expiredLease);
  }

  // Finalizes any expired lease on `phone` or sharing `account` before mutating lock-acquisition checks.
  function pruneExpiredFor(phone: string, account?: string): void {
    const now = Date.now();
    pruneExpiredLease(phone, now);
    if (!account) return;
    for (const [otherPhone, job] of jobs.entries()) {
      if (job.account === account && isLeaseExpired(job, now)) pruneExpiredLease(otherPhone, now);
    }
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
  const accountBusy = (gate: Gate): boolean => {
    if (isDeleting(gate.phoneNumber)) return true;
    if (isActivelyRunning(currentJob(gate.phoneNumber))) return true;
    if (relayCalls.get(gateKeyOf(gate))) return true;
    const key = lockKeyOf(gate);
    if (!key) return false;
    return Boolean(runningOn(key)) || Boolean(relayCalls.get(key));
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
    clearLeaseTimer(phone);
    jobs.delete(phone);
  }

  /**
   * Checked and acted on without awaiting in between, so two requests can't both start a connection on one account.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @returns Promise resolving to `Reply | null`.
   */
  const busy = (gate: Gate): Promise<Reply> | null =>
    accountBusy(gate) ? busyMessage(gate).then((error): Reply => [409, { error }]) : null;

  /**
   * Counts one holder on the gate's own key and, when it has one, on its lock key (refused 409 while accountBusy).
   * Checked and incremented with no await in between, so concurrent requests cannot race.
   * send: the claim of a send, which also holds the gate's send key (see holdUnlessSending).
   */
  async function acquireAccount(
    gate: Gate,
    { send = false, also }: { send?: boolean; also?: Gate } = {},
  ): Promise<AccountHold> {
    const account = lockKeyOf(gate);
    const alsoAccount = also ? lockKeyOf(also) : '';
    pruneExpiredFor(gate.phoneNumber, account);
    if (also) pruneExpiredFor(also.phoneNumber, alsoAccount);
    if (accountBusy(gate)) throw dk.httpError(await busyMessage(gate), 409);
    if (
      also &&
      alsoAccount &&
      alsoAccount !== account &&
      (runningOn(alsoAccount) || relayCalls.get(alsoAccount))
    ) {
      throw dk.httpError(await busyMessage(also), 409);
    }
    const hold = [
      gateKeyOf(gate),
      ...(account ? [account] : []),
      ...(alsoAccount && alsoAccount !== account ? [alsoAccount] : []),
      ...(send ? [sendKeyOf(gate)] : []),
    ];
    for (const key of hold) relayCalls.set(key, (relayCalls.get(key) || 0) + 1);
    return hold;
  }

  /** Takes one holder off each key of a hold acquireAccount returned, and drops a key with none left. */
  function releaseAccount(hold: AccountHold): void {
    for (const key of hold) {
      const remaining = (relayCalls.get(key) || 0) - 1;
      if (remaining > 0) relayCalls.set(key, remaining);
      else relayCalls.delete(key);
    }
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
    const dkey = deleteKeyOf(gate.phoneNumber);
    if (deletingGates.has(dkey)) throw dk.httpError(DELETING_GATE_TEXT, 409);
    pruneExpiredFor(gate.phoneNumber, lockKeyOf(gate));
    if (accountBusy(gate)) throw dk.httpError(await busyMessage(gate), 409);
    const bridgeKeys = [...new Set(bridgeIds.filter(Boolean).map((id) => `bridge:${id}`))];
    for (const bkey of bridgeKeys) {
      if (runningOn(bkey) || relayCalls.get(bkey)) throw dk.bridgeAdminFailure('session_open');
    }
    deletingGates.add(dkey);
    const account = lockKeyOf(gate);
    const hold = [gateKeyOf(gate), ...(account ? [account] : []), ...bridgeKeys];
    for (const key of hold) relayCalls.set(key, (relayCalls.get(key) || 0) + 1);
    try {
      return await fn();
    } finally {
      releaseAccount(hold);
      deletingGates.delete(dkey);
    }
  }

  /**
   * Runs a live relay call (GetRelays/SetRelays) on the gate's DKS account; refused (409) while that account is busy.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param fn - Callback function to execute.
   * @param [opts] - send: fn prepares a send and registers its job (see acquireAccount).
   * @returns Promise resolving to `T`.
   * @throws HTTP 409 error on invalid input or conflict.
   */
  async function withAccount<T>(
    gate: Gate,
    fn: () => Promise<T>,
    opts: { send?: boolean; also?: Gate } = {},
  ): Promise<T> {
    const account = await acquireAccount(gate, opts);
    try {
      return await fn();
    } finally {
      releaseAccount(account);
    }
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
    relayCalls.set(key, (relayCalls.get(key) || 0) + 1);
    try {
      return await fn();
    } finally {
      releaseAccount([key]);
    }
  }

  /**
   * For a change that replaces the working copy as a whole (Reset to gate, a pull-archive restore, some History
   * reverts), refused (409) while deleting or while a send of the gate is claimed or runs.
   * Otherwise holds the gate's own key until release is called.
   */
  function holdUnlessSending(gate: Gate, text = SEND_RUNNING_TEXT): Reply | (() => void) {
    if (isDeleting(gate.phoneNumber)) return [409, { error: DELETING_GATE_TEXT }];
    if (relayCalls.get(sendKeyOf(gate))) return [409, { error: text }];
    pruneExpiredLease(gate.phoneNumber);
    const job = currentJob(gate.phoneNumber);
    if (isActivelyRunning(job) && job.what === 'send') return [409, { error: text }];
    const key = gateKeyOf(gate);
    relayCalls.set(key, (relayCalls.get(key) || 0) + 1);
    return () => releaseAccount([key]);
  }

  /**
   * Re-reads the gate: false when the row is gone or a login save changed the gate's connection or (with boardProfile)
   * its board profile since the given record was read.
   */
  async function sameConnection(
    gate: Gate,
    { boardProfile = false }: { boardProfile?: boolean } = {},
  ): Promise<boolean> {
    const stored = await dk.getGate(store, gate.phoneNumber);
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
  ): Promise<void> {
    if (!(await sameConnection(gate, opts)))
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

  /** Server shutdown: no new connection, schedule, or buzz starts. */
  let stopping = false;
  const stopNewJobs = (): void => {
    stopping = true;
  };
  const isStopping = (): boolean => stopping;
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
      clearLeaseTimer(phone);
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
    !activeBuzzTimers() &&
    !runningSchedules.size;

  return {
    jobs,
    snapRefreshes,
    runningSchedules,
    lockKeyOf,
    currentJob,
    accountBusy,
    addingJobOf,
    forgetJob,
    busy,
    busyMessage,
    acquireAccount,
    releaseAccount,
    withAccount,
    withBridgeLock,
    withGateDelete,
    isDeleting,
    holdUnlessSending,
    sameConnection,
    requireSameConnection,
    stopNewJobs,
    isStopping,
    runningJobs,
    connectionsIdle,
    hasCriticalLocalSync,
    cancelNonCriticalLocalSyncs,
    armLeaseTimer,
    clearLeaseTimer,
    trackBuzzTimer,
    clearBuzzTimer,
    activeBuzzTimers,
    pruneExpiredLease,
    setLeaseExpiryHandler,
  };
}
export type LockManager = ReturnType<typeof createLockManager>;
