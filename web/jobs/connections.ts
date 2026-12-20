/**
 * @module web/jobs/connections
 *
 * Gate connection registry, per-account serialization locks, and local-sync lease expiry.
 */
import * as dk from '../../index.ts';
import type { Gate, JobState, LocalSyncLease, Reply } from '../context.ts';
import type { ContextModule } from '../context.ts';
import {
  SEND_RUNNING_TEXT,
  SEND_STARTING_TEXT,
  STALE_SEND_TEXT,
  type AccountHold,
} from './helpers.ts';

/**
 * The gate connections and what limits them: the current or last connection of each gate, one connection at a time
 * per DKS account (relay calls included), and the shutdown flag.
 *
 * @param deps - Injected module dependencies.
 * @returns Operation result.
 */
export function createConnections(deps: ContextModule) {
  const { siteNameOf, store } = deps;
  /** The gate values updateGateLogin stores. */
  const CONNECTION_FIELDS = ['connType', 'masterCode', 'dksUser', 'dksPassword', 'dksPhone', 'netHost', 'netPort', 'serialDevice', 'serialBaud', 'bridgeDevice'] as const;
  /** The board profile inputs a Gate login save stores (setGateBoardProfile). */
  const PROFILE_FIELDS = ['boardModel', 'boardRevision', 'memPlus'] as const;
  const IDLE: JobState = { state: 'idle', log: [] };
  const jobs = new Map<string, JobState>(); // phone -> the gate's current or last connection
  const relayCalls = new Map<string, number>(); // lock key, gate:<phone> or send:<phone> -> holders (live relay calls and the gate's lock)
  let leaseExpiryHandler: ((phone: string, failedJob: JobState, lease: LocalSyncLease) => void) | null = null;
  const setLeaseExpiryHandler = (fn: (phone: string, failedJob: JobState, lease: LocalSyncLease) => void): void => {
    leaseExpiryHandler = fn;
  };
  /** The key a gate's connections are serialized on: its DKS login, TCP host:port, serial device, or local-serial:<phone>. */
  const lockKeyOf = dk.lockKeyOf;
  /**
   * The gate's own key in relayCalls, held with its lock key so the lock covers a gate whose lock key is empty or
   * changes while it is held. Its prefix is not one lockKeyOf makes.
   */
  const gateKeyOf = (gate: Gate): string => `gate:${gate.phoneNumber}`;
  /** The key in relayCalls a send's claim holds besides the gate's lock, from before it prepares until its job or lease is registered. */
  const sendKeyOf = (gate: Gate): string => `send:${gate.phoneNumber}`;

  /** Lazily expires a timed-out local-sync lease on `phone`, transitioning it to failed and invoking the expiry hook once. */
  function pruneExpiredLease(phone: string, now = Date.now()): void {
    const job = jobs.get(phone);
    if (!job || job.state !== 'running' || !job.lease || job.lease.completing) return;
    if (now < job.lease.expiresAt) return;
    const expiredLease = job.lease;
    const error = 'Local RS-232 browser sync timed out (disconnected before completing).';
    const failed: JobState = {
      ...job,
      state: 'failed',
      error,
      finishedAt: new Date(now),
      log: [...job.log, `${new Date(now).toLocaleTimeString('en-US')}  Error: ${error}`].slice(-500),
    };
    delete failed.lease;
    jobs.set(phone, failed);
    leaseExpiryHandler?.(phone, failed, expiredLease);
  }

  function pruneAllExpiredLeases(now = Date.now()): void {
    for (const phone of [...jobs.keys()]) pruneExpiredLease(phone, now);
  }

  const currentJob = (phone: string): JobState => {
    pruneExpiredLease(phone);
    return jobs.get(phone) || IDLE;
  };
  /**
   * The running connection on a lock key, if any (includes active local-sync leases).
   *
   * @param account - Normalized lock key.
   * @returns `JobState | undefined` result.
   */
  const runningOn = (account: string): JobState | undefined => {
    if (!account) return undefined;
    pruneAllExpiredLeases();
    return [...jobs.values()].find((job) => job.state === 'running' && job.account === account);
  };
  /**
   * Busy: the gate itself has a connection running (it may use another login, e.g. a login check, or a local-sync lease)
   * or a relay call or lock held, or its lock key does.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @returns True when the condition holds.
   */
  const accountBusy = (gate: Gate): boolean => {
    if (currentJob(gate.phoneNumber).state === 'running') return true;
    if (relayCalls.get(gateKeyOf(gate))) return true;
    const key = lockKeyOf(gate);
    if (!key) return false;
    return Boolean(runningOn(key)) || Boolean(relayCalls.get(key));
  };
  /**
   * The gate a user is adding (its first pull), or null.
   *
   * @param user - Local account username (or actor name for audit logs).
   * @returns `JobState | null` result.
   */
  const addingJobOf = (user: string): JobState | null => {
    pruneAllExpiredLeases();
    return [...jobs.values()].reverse().find((job) => job.adding && job.user === user) || null;
  };
  /**
   * Forgets the gate's last connection (its stored data was deleted).
   *
   * @param phone - Gate system phone number (digits or formatted).
   */
  function forgetJob(phone: string): void {
    jobs.delete(phone);
  }
  /**
   * Checked and acted on without awaiting in between, so two requests can't both start a connection on one account.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @returns Promise resolving to `Reply> | nul`.
   */
  const busy = (gate: Gate): Promise<Reply> | null => (accountBusy(gate)
    ? busyMessage(gate).then((error): Reply => [409, { error }]) : null);
  /**
   * Counts one holder on the gate's own key and, when it has one, on its lock key (refused 409 while accountBusy).
   * Checked and incremented with no await in between, so concurrent requests cannot race.
   * send: the claim of a send, which also holds the gate's send key (see holdUnlessSending).
   */
  async function acquireAccount(gate: Gate, { send = false }: { send?: boolean } = {}): Promise<AccountHold> {
    if (accountBusy(gate)) throw dk.httpError(await busyMessage(gate), 409);
    const account = lockKeyOf(gate);
    const hold = [gateKeyOf(gate), ...(account ? [account] : []), ...(send ? [sendKeyOf(gate)] : [])];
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
   * Runs a live relay call (GetRelays/SetRelays) on the gate's DKS account; refused (409) while that account is busy.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param fn - Callback function to execute.
   * @param [opts] - send: fn prepares a send and registers its job (see acquireAccount).
   * @returns Promise resolving to `T`.
   * @throws HTTP 409 error on invalid input or conflict.
   */
  async function withAccount<T>(gate: Gate, fn: () => Promise<T>, opts: { send?: boolean } = {}): Promise<T> {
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
   * reverts), which an edit saved during a send would keep on top of what the send left: refused (409) while a send of
   * the gate is claimed and being prepared, or runs as its job or Web Serial lease (until that ends). Otherwise the
   * gate's own key is held until the release is called, so no send claims the gate meanwhile and loads the working copy
   * from before the change; the gate's DKS login is not held, and a pull or relay call running is no refusal.
   *
   * @param gate - Resolved managed gate record.
   * @param [text] - The refusal's text.
   * @returns The refusal, or the release.
   */
  function holdUnlessSending(gate: Gate, text = SEND_RUNNING_TEXT): Reply | (() => void) {
    if (relayCalls.get(sendKeyOf(gate))) return [409, { error: text }];
    const job = currentJob(gate.phoneNumber);
    if (job.state === 'running' && job.what === 'send') return [409, { error: text }];
    const key = gateKeyOf(gate);
    relayCalls.set(key, (relayCalls.get(key) || 0) + 1);
    return () => releaseAccount([key]);
  }
  /**
   * Re-reads the gate: false when the row is gone or a login save changed the gate's connection (the nine values
   * updateGateLogin stores) or, with boardProfile (a send), its board profile since the given record was read.
   *
   * @param gate - The gate record the request was given.
   * @param [opts] - boardProfile: also compare the board profile inputs.
   * @returns True when the stored record still has the given record's values.
   */
  async function sameConnection(gate: Gate, { boardProfile = false }: { boardProfile?: boolean } = {}): Promise<boolean> {
    const stored = await dk.getGate(store, gate.phoneNumber);
    const fields = boardProfile ? [...CONNECTION_FIELDS, ...PROFILE_FIELDS] : CONNECTION_FIELDS;
    return stored !== null && fields.every((key) => (stored[key] ?? null) === (gate[key] ?? null));
  }
  /**
   * Inside the gate's lock, refuses a request that was given the record before a login save changed the gate's
   * connection or, with boardProfile, its board profile (see sameConnection).
   *
   * @param gate - The gate record the request was given.
   * @param [opts] - boardProfile: also compare the board profile inputs.
   * @throws HTTP 409 when the row is gone or its values differ (with boardProfile, the stale-send text; otherwise the
   *   busy-account text).
   */
  async function requireSameConnection(gate: Gate, opts: { boardProfile?: boolean } = {}): Promise<void> {
    if (!(await sameConnection(gate, opts))) throw dk.httpError(opts.boardProfile ? STALE_SEND_TEXT : relayBusyText(gate), 409);
  }
  /** The busy text while no connection runs (a live relay call holds the account); it does not read the job map. */
  function relayBusyText(gate: Gate): string {
    const linkWord = dk.isDirectConnType(gate.connType) || dk.isClientConnType(gate.connType) ? 'connection' : 'DKS login';
    return `A live relay check is running on this gate's ${linkWord}. Try again in a moment.`;
  }
  async function busyMessage(gate: Gate): Promise<string> {
    const running = currentJob(gate.phoneNumber).state === 'running' ? currentJob(gate.phoneNumber) : runningOn(lockKeyOf(gate));
    const direct = dk.isDirectConnType(gate.connType);
    const local = dk.isClientConnType(gate.connType);
    if (!running) return relayCalls.get(sendKeyOf(gate)) ? SEND_STARTING_TEXT : relayBusyText(gate);
    if (running.phoneNumber === gate.phoneNumber) {
      return running.localSync ? 'A Local RS-232 (Web Serial) sync is already running on this gate' : 'A gate connection is already running';
    }
    const other = (await siteNameOf(running.phoneNumber ?? '')) || `the gate ending ${String(running.phoneNumber).slice(-4)}`;
    return `A gate connection is already running for ${other}, which uses the same ${direct || local ? 'gate connection' : 'DKS login'}`;
  }
  /** Server shutdown: no new connection or schedule starts. */
  let stopping = false;
  const stopNewJobs = (): void => { stopping = true; };
  const isStopping = (): boolean => stopping;
  const isCriticalLocalLease = (job: JobState): boolean => Boolean(
    job.state === 'running' && job.localSync && job.lease
    && (Boolean(job.lease.completing)
      || (job.lease.what !== 'relays' && (job.lease.phase === 'writing' || job.lease.phase === 'verifying'))),
  );
  /** True while any local-sync lease is in EEPROM-write, post-write verify, or mid-commit completion. */
  const hasCriticalLocalSync = (): boolean => {
    pruneAllExpiredLeases();
    return [...jobs.values()].some(isCriticalLocalLease);
  };
  /** Immediately finalizes non-critical local-sync leases (connecting/reading/relays) so shutdown never blocks on them. */
  function cancelNonCriticalLocalSyncs(): void {
    const now = Date.now();
    for (const job of jobs.values()) {
      if (job.state !== 'running' || !job.localSync || !job.lease) continue;
      if (isCriticalLocalLease(job)) continue;
      job.state = 'failed';
      job.error = 'Server restarting';
      job.finishedAt = new Date(now);
      job.log.push(`${new Date(now).toLocaleTimeString('en-US')}  Error: Server restarting`);
      if (job.log.length > 500) job.log.shift();
      delete job.lease;
    }
  }
  /**
   * Running connections relevant to shutdown: all server-side jobs plus any critical local-sync lease
   * (writing/verifying/completing). Non-critical local-sync leases are excluded.
   *
   * @returns `JobState[]` result.
   */
  const runningJobs = (): JobState[] => {
    pruneAllExpiredLeases();
    return [...jobs.values()].filter((job) => job.state === 'running' && (!job.localSync || isCriticalLocalLease(job)));
  };
  const connectionsIdle = (): boolean => !runningJobs().length && !hasCriticalLocalSync() && !relayCalls.size;
  return {
    jobs, lockKeyOf, currentJob, accountBusy, addingJobOf, forgetJob, busy, busyMessage,
    acquireAccount, releaseAccount, withAccount, withBridgeLock, holdUnlessSending, sameConnection, requireSameConnection, stopNewJobs, isStopping, runningJobs, connectionsIdle,
    hasCriticalLocalSync, cancelNonCriticalLocalSyncs,
    pruneExpiredLease, pruneAllExpiredLeases, setLeaseExpiryHandler,
  };
}
export type Connections = ReturnType<typeof createConnections>;
