/**
 * @module web/jobs
 *
 * Gate connections (one at a time per DKS account: DKS Cloud refuses a second session on the same login; gates on
 * different logins run at the same time): pulls, sends, login checks, relay calls and scheduled transfers.
 */
import crypto from 'node:crypto';
import * as dk from '../index.ts';
import type { RecordChange } from '../src/audit.ts';
import type { GateConfig, GateRole, RelayTimer, Schedule, ScheduleAction } from '../src/types.ts';
import { WRITES_1812_DISABLED, type Gate, type JobEventPayload, type JobInfo, type JobState, type LocalSyncLease, type LocalSyncPhase, type LocalSyncWhat, type PortalStatus, type PullSteps, type Reply, type SessionRequest } from './context.ts';
import type { ContextModule } from './context.ts';
import type { EditingModule } from './editing.ts';
import type { MailModule } from './mail.ts';
import type { GateSyncReason, PushModule } from './push.ts';
import type { SnapshotsModule } from './snapshots.ts';
import type { WebhooksModule } from './webhooks.ts';
import { logger, withLogContext } from '../src/logging.ts';

type PreparedSend = Awaited<ReturnType<typeof dk.prepareSend>> & { counts: number[]; preparedAt?: Date };

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_CLIENT_LOG_LINES = 200;
const MAX_CLIENT_LOG_LINE_LEN = 200;
const LOCAL_SYNC_HARD_DEADLINE_MS = 15 * 60_000;
const LOCAL_SYNC_HEARTBEAT_EXTEND_MS = 3 * 60_000;
const LOCAL_SYNC_RELAY_TTL_MS = 60_000;
const LOCAL_SYNC_RELAY_HARD_DEADLINE_MS = 5 * 60_000;
const LOCAL_SYNC_HEARTBEAT_INTERVAL_MS = 30_000;
const CONFIG_MASTER_CODE_RE = /(\bconfig\s+)(?:(?:0x)?[0-9a-f]{2}\s+){3}(?:0x)?[0-9a-f]{2}\b/gi;

/**
 * Strictly decodes a canonical base64 string and verifies its decoded length equals `expectedBytes`.
 * Rejects whitespace, non-base64 characters, wrong padding, and wrong decoded lengths with HTTP 400.
 */
export function decodeStrictBase64(value: unknown, expectedBytes: number, fieldName: string): Buffer {
  if (typeof value !== 'string' || !value.length) {
    throw dk.httpError(`${fieldName} is required`, 400);
  }
  const expectedB64Len = Math.ceil(expectedBytes / 3) * 4;
  if (value.length !== expectedB64Len || !BASE64_RE.test(value)) {
    throw dk.httpError(`${fieldName} must be valid base64 encoding exactly ${expectedBytes} bytes`, 400);
  }
  const buf = Buffer.from(value, 'base64');
  if (buf.length !== expectedBytes || buf.toString('base64') !== value) {
    throw dk.httpError(`${fieldName} must be valid base64 encoding exactly ${expectedBytes} bytes`, 400);
  }
  return buf;
}

/** Unpacks a 131,072-byte FULLHTTP.BIN image, turning format errors into HTTP 400. */
export function unpackFullHttpBinChecked(buf: Buffer): { 'names.bin': Buffer; 'phone.bin': Buffer; 'cards.bin': Buffer } {
  try {
    return dk.unpackFullHttpBin(buf);
  } catch (err) {
    throw dk.httpError((err as Error).message, 400);
  }
}

/** Sanitizes a single client-supplied log or error line (strips control chars, scrubs targets, masks config master-code bytes). */
export function sanitizeClientLine(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return dk.scrubLinkTargets(raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim())
    .replace(CONFIG_MASTER_CODE_RE, '$1** ** ** **')
    .slice(0, MAX_CLIENT_LOG_LINE_LEN);
}

/** Sanitizes client-supplied local-sync log lines (max 200 lines x 200 chars, strips control chars, scrubs targets). */
export function sanitizeClientLog(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw.slice(0, MAX_CLIENT_LOG_LINES)) {
    const cleaned = sanitizeClientLine(item);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

/**
 * The gate connections and what limits them: the current or last connection of each gate, one connection at a time
 * per DKS account (relay calls included), and the shutdown flag.
 *
 * @param deps - Injected module dependencies.
 * @returns Operation result.
 */
function createConnections(deps: ContextModule) {
  const { siteNameOf } = deps;
  const IDLE: JobState = { state: 'idle', log: [] };
  const jobs = new Map<string, JobState>(); // phone -> the gate's current or last connection
  const relayCalls = new Map<string, number>(); // DKS account -> live relay calls running on it
  let leaseExpiryHandler: ((phone: string, failedJob: JobState, lease: LocalSyncLease) => void) | null = null;
  const setLeaseExpiryHandler = (fn: (phone: string, failedJob: JobState, lease: LocalSyncLease) => void): void => {
    leaseExpiryHandler = fn;
  };
  /** The key a gate's connections are serialized on: its DKS login, TCP host:port, serial device, or local-serial:<phone>. */
  const lockKeyOf = dk.lockKeyOf;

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
   * Busy: the gate itself has a connection running (it may use another login, e.g. a login check, or a local-sync lease),
   * or its lock key does.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @returns True when the condition holds.
   */
  const accountBusy = (gate: Gate): boolean => {
    if (currentJob(gate.phoneNumber).state === 'running') return true;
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
   * Acquires the per-account live relay slot (refused 409 if the DKS account is busy).
   * Checked and incremented synchronously before any await so concurrent requests cannot race.
   */
  async function acquireAccount(gate: Gate): Promise<string> {
    if (accountBusy(gate)) throw dk.httpError(await busyMessage(gate), 409);
    const account = lockKeyOf(gate);
    if (account) relayCalls.set(account, (relayCalls.get(account) || 0) + 1);
    return account;
  }
  /** Releases a previously acquired per-account live relay slot. */
  function releaseAccount(account: string): void {
    if (!account) return;
    const remaining = (relayCalls.get(account) || 0) - 1;
    if (remaining > 0) {
      relayCalls.set(account, remaining);
      return;
    }
    relayCalls.delete(account);
  }
  /**
   * Runs a live relay call (GetRelays/SetRelays) on the gate's DKS account; refused (409) while that account is busy.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param fn - Callback function to execute.
   * @returns Promise resolving to `T`.
   * @throws HTTP 409 error on invalid input or conflict.
   */
  async function withAccount<T>(gate: Gate, fn: () => Promise<T>): Promise<T> {
    const account = await acquireAccount(gate);
    try {
      return await fn();
    } finally {
      releaseAccount(account);
    }
  }
  async function busyMessage(gate: Gate): Promise<string> {
    const running = currentJob(gate.phoneNumber).state === 'running' ? currentJob(gate.phoneNumber) : runningOn(lockKeyOf(gate));
    const direct = dk.isDirectConnType(gate.connType);
    const local = dk.isClientConnType(gate.connType);
    if (!running) return `A live relay check is running on this gate's ${direct ? 'connection' : 'DKS login'}. Try again in a moment.`;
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
    acquireAccount, releaseAccount, withAccount, stopNewJobs, isStopping, runningJobs, connectionsIdle,
    hasCriticalLocalSync, cancelNonCriticalLocalSyncs,
    pruneExpiredLease, pruneAllExpiredLeases, setLeaseExpiryHandler,
  };
}
type Connections = ReturnType<typeof createConnections>;

/**
 * Pulls, sends and login checks: each a job on the gate's connection, recorded in its history when it ends.
 *
 * @param deps - Injected module dependencies.
 * @param connections - `Connections` value.
 * @returns Operation result.
 */
function createTransfers(deps: ContextModule & EditingModule & MailModule & PushModule & SnapshotsModule & WebhooksModule, connections: Connections) {
  const { asGate, capsOf, defaults, effectiveRelayLabels, emitWebhook, GATE_CONFIG_KEYS, gateAlert, gateEvents, localSyncLeaseMs, logged, notifyResidentCodeChanged, prefsOf, queueSnapshots, refuseDuplicates, sendGateSyncPush, serial, store } = deps;
  const { transportFor } = deps;
  const { jobs, accountBusy, busyMessage, lockKeyOf, acquireAccount, currentJob, isStopping, pruneAllExpiredLeases, pruneExpiredLease, releaseAccount, setLeaseExpiryHandler } = connections;

  function publicJobFor(gate: Gate): JobEventPayload {
    const { account: _account, lease: _lease, ...job } = currentJob(gate.phoneNumber);
    return job.state !== 'idle' && !job.adding ? job : { state: 'idle', log: [], busyElsewhere: accountBusy(gate) };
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
    const status = jobStatusFor(gate);
    gateEvents.emit(gate.phoneNumber, { type: 'job', job: publicJobFor(gate), status });
  }

  setLeaseExpiryHandler((phone, failedJob, expiredLease) => {
    void (async () => {
      try {
        const rec = await dk.getGate(store, phone);
        if (rec) emitJobAndStatus(asGate(rec, 'admin', expiredLease.actor));
        const tag = localSyncTag(rec);
        logger('gate').warn`Gate ${phone}: local RS-232 ${expiredLease.what} timed out (phase=${expiredLease.phase}, actor=${expiredLease.actor})`;
        const action = expiredLease.what === 'send' ? 'send' : expiredLease.what === 'relays' ? 'relay' : 'pull';
        const summary = expiredLease.what === 'send'
          ? `Sent working copy to gate${tag}`
          : expiredLease.what === 'relays'
            ? `Local RS-232 relay command${tag}`
            : `Pulled ${expiredLease.what}${tag}`;
        await dk.addEvent(store, phone, {
          user: expiredLease.actor,
          action,
          what: expiredLease.what,
          summary,
          result: 'failed',
          error: failedJob.error,
        }).catch(logged('server', 'History not saved'));
        void sendGateSyncPush(phone, 'job_done');
        if (expiredLease.what === 'send' && (expiredLease.phase === 'writing' || expiredLease.phase === 'verifying')) {
          emitWebhook(phone, 'send.failed', { actor: expiredLease.actor, scheduled: false, error: failedJob.error || null });
          await gateAlert(
            phone,
            'Send to gate failed',
            `Started by ${expiredLease.actor}${tag}. Error: ${failedJob.error}`,
            'gateFailures',
          ).catch(logged('email', 'Gate alert not sent'));
        }
      } catch (err) {
        logger('gate').error`Gate ${phone}: expired lease cleanup failed: ${(err as Error).message}`;
      }
    })();
  });

  /** Broadcasts a relay/status change over SSE (gate + shared DKS account) and optionally triggers an FCM sync push. */
  function broadcastRelayChange(gate: Gate, reason: GateSyncReason | 'buzz_open' = 'relay_changed', { push = true }: { push?: boolean } = {}): void {
    const status = jobStatusFor(gate);
    gateEvents.emit(gate.phoneNumber, { type: 'status', status });
    gateEvents.emit(gate.phoneNumber, { type: 'relay', reason });
    emitAccountStatus(gate, status);
    if (push && reason !== 'buzz_open') void sendGateSyncPush(gate.phoneNumber, reason);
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
  async function sessionRequest(gate: Gate, what: string, extra: dk.SessionOptions = {}): Promise<SessionRequest> {
    const direct = dk.isDirectConnType(gate.connType);
    if (!direct && (!gate.user || !gate.password)) throw dk.httpError('This gate has no DKS login yet. A gate admin can set it in System Settings → Gate login.', 409);
    const cfg: Partial<GateConfig> = (await prefsOf(gate.phoneNumber)).gateConfig || {};
    const chosen = Object.fromEntries(GATE_CONFIG_KEYS
      .filter((key) => typeof cfg[key] === 'string' && cfg[key].trim())
      .map((key) => [key, (cfg[key] as string).trim()]));
    // The stock dial delay gives way to the connection type's own default (20 s for IM Server Modem).
    const { dialDelay, ...base } = defaults;
    return dk.buildSessionRequest(what, {
      ...base,
      ...(dialDelay && dialDelay !== dk.GATE_DEFAULTS.dialDelay ? { dialDelay } : {}),
      ...chosen,
      ...extra,
      user: direct ? gate.connType : gate.user, password: direct ? gate.connType : gate.password,
      phoneNumber: dk.wirePhoneOf(gate), masterCode: gate.masterCode, connType: gate.connType,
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
  function startJob(gate: Gate, what: string, makeRequest: () => Promise<SessionRequest>,
    run: (log: (line: string) => void, request: SessionRequest) => Promise<void>, info: JobInfo = {}): Promise<JobState> {
    if (!capsOf(gate).serverInitiated) {
      throw dk.httpError(dk.LOCAL_SERIAL_ONLY, 409);
    }
    const startedAt = new Date();
    const job: JobState = { state: 'running', what, phoneNumber: gate.phoneNumber, user: gate.actor, account: lockKeyOf(gate), startedAt, log: [],
      ...(info.adding && { adding: true }) };
    jobs.delete(gate.phoneNumber); // so the newest job is last (addingJobOf)
    jobs.set(gate.phoneNumber, job);
    const emitJobUpdate = () => {
      if (info.adding) return;
      const status = jobStatusFor(gate);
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
      if (line !== lastLine) logger('gate')[line.startsWith('Error') ? 'error' : 'info']`Gate ${gate.phoneNumber}: ${line}`;
      lastLine = line;
      emitJobUpdate();
    };
    // Every log line of the connection, here and in src/, carries its job id and gate (LogTape context).
    return withLogContext({ job: crypto.randomUUID().slice(0, 8), gate: gate.phoneNumber, what }, () => (async () => {
      const request = await makeRequest();
      log(`Starting ${info.scheduled ? 'scheduled ' : ''}${what === 'send' ? 'send' : `${what} pull`} by ${gate.actor}: ${JSON.stringify(dk.maskRequest(request, gate.user))}`);
      await run(log, request);
    })()
      .then(() => null as Error | null, (err: Error) => {
        const safe = Object.assign(new Error(dk.scrubLinkTargets(err.message)), { status: (err as { status?: number }).status });
        log(`Error: ${safe.message}`);
        return safe;
      })
      .then(async (pullErr) => {
        let added = true;
        if (info.adding) {
          added = await finishAdding(gate, job, pullErr, log);
          job.state = added ? 'done' : 'failed';
        } else if (pullErr) {
          job.error = pullErr.message;
          job.state = 'failed';
        } else {
          job.state = 'done';
        }
        const finishedAt = new Date();
        job.finishedAt = finishedAt;
        emitJobUpdate();
        logger('gate').info`Gate ${gate.phoneNumber}: ${what} ${info.scheduled ? '(scheduled) ' : ''}${job.state} after ${Math.round((finishedAt.getTime() - startedAt.getTime()) / 1000)} s`;
        if (info.adding && !added) return job;
        void sendGateSyncPush(gate.phoneNumber, 'job_done');
        if (what === 'send' && job.state === 'failed' && !info.scheduled) {
          await gateAlert(gate.phoneNumber, 'Send to gate failed', `Started by ${gate.actor}. Error: ${job.error}`, 'gateFailures').catch(logged('email', 'Gate alert not sent'));
        }
        if (what === 'send' && job.state === 'done') {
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
        if (what === 'send') emitWebhook(gate.phoneNumber, job.state === 'done' ? 'send.completed' : 'send.failed', { actor: gate.actor, scheduled: Boolean(info.scheduled), error: job.error || null });
        else if (job.state === 'done') emitWebhook(gate.phoneNumber, 'pull.completed', { what, actor: gate.actor, scheduled: Boolean(info.scheduled) });
        const { adding, residentSelfService: _residentSelfService, ...rest } = info;
        const action = what === 'send' ? 'send' : 'pull';
        const summary = `${what === 'send' ? 'Sent working copy to gate' : `Pulled ${what}`}${info.scheduled ? ' (scheduled)' : ''}${adding ? ' (gate added)' : ''}`;
        try {
          await dk.addEvent(store, gate.phoneNumber, { user: gate.actor, action, what, summary, result: job.state, ...(job.error && { error: job.error }), ...rest });
        } catch (err) { logger('server').error`History not saved: ${(err as Error).message}`; }
        return job;
      }));
  }
  const roleText = (role: GateRole) => (role === 'admin' ? 'admin' : role === 'editor' ? 'editor' : role === 'resident' ? 'resident' : 'read only');
  /**
   * A new master code (with the DKS login): checked by a residents pull with it, and saved only when that succeeds.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @returns Promise resolving to `JobState`.
   */
  function startLoginCheck(gate: Gate): Promise<JobState> {
    return startPull(gate, 'residents', {}, {
      afterPull: async (log) => {
        const before = await dk.getGate(store, gate.phoneNumber);
        await dk.updateGateLogin(store, gate.phoneNumber, {
          masterCode: gate.masterCode, dksUser: gate.dksUser, dksPassword: gate.dksPassword, connType: gate.connType,
          dksPhone: gate.dksPhone ?? '', netHost: gate.netHost, netPort: gate.netPort, serialDevice: gate.serialDevice, serialBaud: gate.serialBaud,
        });
        const codeChanged = !before || before.masterCode !== gate.masterCode;
        const typeChanged = !before || before.connType !== gate.connType;
        const targetChanged = !typeChanged && before && (before.netHost !== gate.netHost || before.netPort !== gate.netPort
          || before.serialDevice !== gate.serialDevice || before.serialBaud !== gate.serialBaud || before.dksPhone !== gate.dksPhone);
        const typeLabel = dk.CONN_TYPE_META[gate.connType].label;
        const changes = [
          ...(codeChanged ? ['master code'] : []),
          ...(typeChanged ? [`connection type (now ${typeLabel})`] : []),
          ...(targetChanged ? ['connection target'] : []),
        ];
        const what = changes.length ? changes.join(' and ') : 'login';
        log(`New ${what} saved`);
        if (!capsOf(gate).liveRelays) {
          const timers = await dk.listRelayTimers(store, gate.phoneNumber);
          for (const timer of timers) await dk.clearRelayTimer(store, gate.phoneNumber, timer.relay);
          if (timers.length) log(`Cancelled ${timers.length} timed relay hold${timers.length === 1 ? '' : 's'} (${typeLabel} has no live relays)`);
        }
        await dk.addEvent(store, gate.phoneNumber, { user: gate.actor, action: 'login', summary: `Changed the gate's ${what}` });
        logger('gates').info`${gate.actor} changed the ${what} of gate ${gate.phoneNumber}`;
        await gateAlert(
          gate.phoneNumber,
          codeChanged ? 'Gate master code changed' : 'Gate connection type changed',
          `${gate.actor} changed the gate's ${what}.`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
      },
    });
  }
  /**
   * The first pull of a gate being added: on success the staged row is confirmed (`verified = true`) and the person
   * adding it becomes its admin. On failure (or if confirmation fails) the staged pending row is deleted (cascading
   * its staged prefs/board rows without touching any verified gate). Runs before `job.state` leaves `'running'`.
   * Returns false when the gate was not added (nothing goes in its History).
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param job - `JobState` value.
   * @param pullErr - Error from the pull, or `null` on pull success.
   * @param log - Callback receiving progress or diagnostic messages.
   * @returns Promise resolving to `true` when the gate was confirmed.
   */
  async function finishAdding(gate: Gate, job: JobState, pullErr: Error | null, log: (line: string) => void): Promise<boolean> {
    if (!pullErr) {
      try {
        await dk.confirmGate(store, gate.phoneNumber, gate.actor);
        log(`Gate added; ${gate.actor} is its admin`);
        logger('gates').info`${gate.actor} added gate ${gate.phoneNumber}`;
        return true;
      } catch (err) {
        job.error = dk.scrubLinkTargets((err as Error).message);
        log(`Error: ${job.error}`);
      }
    } else {
      job.error = pullErr.message;
    }
    try {
      await dk.deletePendingGate(store, gate.phoneNumber);
    } catch (err) {
      logger('gates').error`Cleanup after a failed add of ${gate.phoneNumber}: ${(err as Error).message}`;
    }
    logger('gates').warn`${gate.actor} could not add gate ${gate.phoneNumber}: ${job.error}`;
    return false;
  }
  const MAX_JOB_LOG = 500;
  /**
   * Picks the canonical cache files for `systemFamily` from `files`, or `null` when any required file is missing.
   *
   * @param systemFamily - Hardware family (`'series30'` or `'series1812'`).
   * @param files - Map of board filenames to binary buffers.
   * @returns `dk.BoardFiles | null` result.
   */
  const pickFamilyFiles = (systemFamily: dk.SystemFamily, files: dk.BoardFiles): dk.BoardFiles | null => {
    const adapter = dk.getFamilyAdapter(systemFamily);
    if (!adapter.cacheFiles.every((file) => Buffer.isBuffer(files[file]))) return null;
    return Object.fromEntries(adapter.cacheFiles.map((file) => [file, files[file]]));
  };
  /**
   * Runs the round-trip and rebuild checks on a pull (gate-state.ts; files: the pull, else the gate's stored files) and
   * records them. masterCode: the one the pull used (a gate being added, or a new master code, isn't saved yet), else
   * the saved one. Returns a line for the job log.
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @param [files] - The pull (`BoardFiles`), else the gate's stored base files.
   * @param [masterCode] - Master code used by the pull (needed when adding a gate or testing a new code).
   * @param [systemFamily] - Explicit hardware family (resolved via `getGateFamily` when omitted).
   * @returns Promise resolving to `string`.
   */
  async function recordGateState(
    phone: string,
    files?: dk.BoardFiles | null,
    masterCode?: string,
    systemFamily?: dk.SystemFamily,
  ): Promise<string> {
    const family: dk.SystemFamily = systemFamily ?? await dk.getGateFamily(store, phone);
    const adapter = dk.getFamilyAdapter(family);
    const normalized: dk.BoardFiles | null = files === undefined
      ? await dk.readBaseFiles(store, phone)
      : files;
    if (!normalized) return 'Round-trip check skipped: the pull is missing a file';
    const prefs = await prefsOf(phone);
    const code = masterCode ?? (await dk.getGate(store, phone))?.masterCode;
    const opts = { areaCodeSlots: dk.areaCodeLimit((prefs.gateConfig || {}).areaCodes || defaults.areaCodes), masterCode: code };
    const check = adapter.directory.checkRoundTrip(normalized, opts);
    const rebuild = adapter.directory.checkRebuild(normalized, opts);
    await dk.recordPullCheck(store, phone, new Date(), check, rebuild);
    const line = (check.ok ? 'Round-trip check passed: the files rebuild byte for byte from their values'
      : `Round-trip check FAILED (editing stays locked): ${JSON.stringify(check.problems).slice(0, 500)}`)
      + (rebuild.ok ? '; rebuild from values alone passed' : `; rebuild from values alone differs: ${JSON.stringify(rebuild.problems).slice(0, 500)}`);
    logger('gate').info`Gate ${phone}: ${line}`;
    return line;
  }
  /**
   * Job log lines for what a residents pull did to the working copy (gate-cache.ts applyPull).
   *
   * @param result - Verified operation result.
   * @returns `string[]` result.
   */
  function pullLines(result: dk.PullResult): string[] {
    const plural = (count: number) => (count === 1 ? '' : 's');
    if (result.outcome === 'new') return ['Working copy made from this pull'];
    if (result.outcome === 'unchanged') return ['The gate holds the same data as before'];
    if (result.outcome === 'refreshed') return ['Working copy updated from this pull (it had no unsent changes)'];
    if (result.outcome === 'dropped') {
      return [`Your ${result.dropped!.count} unsent change${plural(result.dropped!.count)} were dropped and the working copy now matches the gate: ${result.dropped!.reason}`];
    }
    return [
      `Working copy updated from this pull: ${result.fromGate} change${plural(result.fromGate)} from the gate taken, ${result.kept} unsent change${plural(result.kept)} kept on top`,
      ...(result.conflicts.length ? [`${result.conflicts.length} conflict${plural(result.conflicts.length)} to decide before sending (changed differently at the gate and here): ${
      result.conflicts.map((conflict) => conflict.label).join('; ')}`] : []),
      ...result.notKept.map((skipped) => `Couldn't keep your change to ${skipped.label} (${skipped.error}); the gate's value is used`),
    ];
  }
  /**
   * Applies a residents pull to the working copy (no edit is saved meanwhile) and logs what happened.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param files - Map of board filenames to binary buffers.
   * @param log - Callback receiving progress or diagnostic messages.
   */
  async function applyResidentsPull(gate: Gate, files: dk.BoardFiles, log: (line: string) => void): Promise<dk.PullResult & { status: dk.CacheStatus }> {
    const result = await serial(gate.phoneNumber, () => dk.applyPull(store, gate.phoneNumber, files));
    for (const line of pullLines(result)) log(line);
    const familyFiles = pickFamilyFiles(gate.systemFamily, files);
    if (familyFiles) {
      await dk.archivePull(store, gate.phoneNumber, familyFiles, { actor: gate.actor, systemFamily: gate.systemFamily })
        .catch(logged('gate', 'Pull archive failed'));
    }
    return result;
  }

  /** Merges pulled transaction bytes into `tx_history`, runs repeated-denied alerting, and logs summary lines. */
  async function handleTransactionsPulled(
    gate: Gate,
    buf: Buffer,
    log: (line: string) => void,
    { incremental = false, prevMarker = null }: { incremental?: boolean; prevMarker?: string | null } = {},
  ): Promise<{ added: number; kept: number; gap: boolean }> {
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const nextMarker = adapter.transactions.buildTxMarker(buf, prevMarker);
    const merged = await dk.mergeTransactions(store, gate.phoneNumber, buf, new Date(), { incremental, nextMarker, systemFamily: gate.systemFamily });
    if (incremental && !merged.added) log('No new events since the last pull');
    log(`Transaction history: ${merged.added} new event${merged.added === 1 ? '' : 's'}, ${merged.kept} already saved`);
    if (merged.gap) log('No overlap with the saved history: events may be missing since the last pull, or the gate\'s buffer was cleared');
    try {
      const alertSettings = dk.normalizeGateAlertSettings((await prefsOf(gate.phoneNumber)).alerts);
      const rule = alertSettings.repeatedDenied;
      if (rule.enabled) {
        const metaKey = `alert:denied:${dk.phoneDigits(gate.phoneNumber)}`;
        const storedTs = await dk.getMeta(store, metaKey);
        const now = Date.now();
        const afterTs = storedTs !== null && Number.isFinite(Number(storedTs))
          ? Number(storedTs)
          : now - rule.windowMinutes * 60_000;
        if (storedTs === null) {
          await dk.setMeta(store, metaKey, String(afterTs));
        }
        const { records } = await dk.readTransactionPage(store, gate.phoneNumber, { limit: 500 });
        const burst = dk.detectRepeatedDeniedCodes(records, rule, afterTs, gate.systemFamily);
        if (burst) {
          await dk.setMeta(store, metaKey, String(burst.lastTs));
          await gateAlert(
            gate.phoneNumber,
            'Repeated denied entry codes',
            `${burst.count} denied entry code attempts within ${rule.windowMinutes} minutes (latest at ${new Date(burst.lastTs).toLocaleString('en-US')}).`,
            'repeatedDenied',
          ).catch(logged('email', 'Repeated denied alert not sent'));
        }
      }
    } catch (err) {
      logger('gate').warn`Gate ${gate.phoneNumber}: repeated-denied check failed: ${(err as Error).message}`;
    }
    return merged;
  }

  /** Commits a verified send check-pull: updates base/working copy, archives pull, marks rerolls synced, and notifies code changes. */
  async function handleSendVerified(
    gate: Gate,
    files: dk.BoardFiles,
    preparedFiles: dk.BoardFiles,
    cutoff: Date,
    log: (line: string) => void,
  ): Promise<(dk.PullResult & { status: dk.CacheStatus }) | null> {
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const beforeCache = await dk.readCacheFiles(store, gate.phoneNumber).catch(() => null);
    const later = await serial(gate.phoneNumber, () => dk.acceptSentPull(store, gate.phoneNumber, files, preparedFiles));
    const familyFiles = pickFamilyFiles(gate.systemFamily, files);
    if (familyFiles) {
      await dk.archivePull(store, gate.phoneNumber, familyFiles, { actor: gate.actor, systemFamily: gate.systemFamily })
        .catch(logged('gate', 'Pull archive failed'));
    }
    await dk.markRerollsSynced(store, gate.phoneNumber, cutoff).catch(logged('gate', 'Could not mark rerolls synced'));
    // Notify any portal-enabled resident whose entryCode changed in this send (Push hides the digits).
    if (beforeCache) {
      try {
        const beforeFiles = dk.extractFiles(adapter, beforeCache, 'base');
        const afterFiles = pickFamilyFiles(gate.systemFamily, preparedFiles);
        if (afterFiles) {
          const beforeState = adapter.directory.decodeWorking(beforeFiles);
          const afterState = adapter.directory.decodeWorking(afterFiles);
          const prevCodes = new Map(beforeState.residents.map((r) => [dk.noteKey(r.directoryCode), r.entryCode]));
          for (const r of afterState.residents) {
            if (r.entryCode !== (prevCodes.get(dk.noteKey(r.directoryCode)) || '')) {
              await notifyResidentCodeChanged(gate.phoneNumber, r.directoryCode, { synced: true });
            }
          }
        }
      } catch (err) { logger('gate').warn`Resident code-change notice skipped: ${(err as Error).message}`; }
    }
    const lines = later ? ['Check passed: the gate holds what was sent. Changes saved while sending:', ...pullLines(later)]
      : ['Check passed: the gate holds the working copy, which now matches the gate.'];
    for (const line of lines) log(line);
    return later;
  }

  /**
   * prepare: runs first, inside the job (the gate's connection is already claimed, so nothing can start in between).
   * steps.prepare runs before the session request is built; steps.afterPull once the files are read, before they are
   * stored (an error in either fails the job).
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param what - Transfer kind (`residents`, `transactions`, `send`, or `snapshots`).
   * @param [info] - Additional job or audit metadata.
   * @param [steps] - Optional pre-request and post-pull hooks.
   * @returns Promise resolving to `JobState`.
   */
  function startPull(gate: Gate, what: dk.PullKind, info: JobInfo = {}, steps: PullSteps = {}): Promise<JobState> {
    const { prepare, afterPull } = steps;
    const pulled = (job: JobState) => { if (what === 'transactions' && job.state === 'done' && !isStopping()) queueSnapshots(gate.phoneNumber, gate.dir); return job; };
    const makeRequest = async () => { await prepare?.(); return sessionRequest(gate, what); };
    return startJob(gate, what, makeRequest, async (log, request) => {
      const incremental = what === 'transactions' && capsOf(gate).incrementalTransactions;
      const prevMarker = incremental ? await dk.txLastMarker(store, gate.phoneNumber) : null;
      const { files, boardInfo } = await transportFor(gate).pull(what, request, {
        onStatus: log, transactionBytes: prevMarker ?? undefined,
      });
      if (boardInfo) await dk.setGateBoardInfo(store, gate.phoneNumber, boardInfo);
      for (const [name, data] of Object.entries(files)) log(`Read ${name} (${data.length} bytes)`);
      await afterPull?.(log);
      if (files['rcv_out.bin'] !== undefined) {
        await handleTransactionsPulled(gate, files['rcv_out.bin'], log, { incremental, prevMarker });
      }
      if (what === 'residents') {
        log(await recordGateState(gate.phoneNumber, pickFamilyFiles(gate.systemFamily, files), gate.masterCode, gate.systemFamily));
        await applyResidentsPull(gate, files, log);
      }
    }, info).then(pulled);
  }
  /**
   * Resident counts for the send session's UserID (DoorKing32 FUN_004f7320: records with FL 0, FL 2).
   * Derived from the working copy's directory via the gate's family adapter (`[0, 0]` on families without SOAP counts).
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @param [systemFamily] - Explicit hardware family (resolved via `getGateFamily` when omitted).
   * @returns Promise resolving to `[residents, vendors]`.
   */
  async function residentCounts(phone: string, systemFamily?: dk.SystemFamily): Promise<[number, number]> {
    const family: dk.SystemFamily = systemFamily ?? await dk.getGateFamily(store, phone);
    const adapter = dk.getFamilyAdapter(family);
    const work = await dk.readCacheFiles(store, phone);
    const files = dk.extractFiles(adapter, work, 'data');
    return adapter.directory.soapResidentCounts?.(files) ?? [0, 0];
  }
  /**
   * Everything a send needs from the working copy; throws (409/404) when it can't be sent.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @returns Promise resolving to `PreparedSend`.
   */
  async function prepareGateSend(gate: Gate): Promise<PreparedSend> {
    const preparedAt = new Date();
    if (gate.systemFamily === 'series30') await refuseDuplicates(gate.phoneNumber);
    return { ...await dk.prepareSend(store, gate.phoneNumber), counts: await residentCounts(gate.phoneNumber, gate.systemFamily), preparedAt };
  }
  /**
   * Sends the working copy, then pulls residents again to check the gate now holds what was sent.
   * Match: the pull becomes the base and the working copy; edits saved while the send ran are kept on top of it (applied
   * like any residents pull). Mismatch: the pull is applied like any residents pull (the changes not on the gate stay
   * unsent) and the differing blocks are logged.
   * prepared: from prepareGateSend, awaited before the busy check so the job is claimed without a gap.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param prepared - From prepareGateSend, awaited before the busy check so the job is claimed without a gap.
   * @param [info] - Additional job or audit metadata.
   * @returns Promise resolving to `JobState`.
   */
  function startSend(gate: Gate, prepared: PreparedSend, info: JobInfo = {}): Promise<JobState> {
    const caps = capsOf(gate);
    if (!caps.writesEnabled) {
      throw dk.httpError(WRITES_1812_DISABLED, 409);
    }
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const cutoff = prepared.preparedAt ?? new Date();
    return startJob(gate, 'send', () => sessionRequest(gate, 'send', { residentCounts: prepared.counts }), async (log, request) => {
      const pullRequest = await sessionRequest(gate, 'residents');
      log(`Changed blocks: ${Object.entries(prepared.changedBlocks).map(([name, b]) => `${name} [${b.join(', ')}]`).join('; ')}`);
      if (caps.fullImageSync) log(`Full board image sync (${adapter.imageSizeBytes.toLocaleString('en-US')} bytes)`);
      const pushed = await transportFor(gate).push(request, { files: prepared.files, maps: prepared.maps, onStatus: log });
      log('Send finished; pulling residents to check');
      const { files, boardInfo } = await transportFor(gate).pull('residents', pullRequest, { onStatus: log });
      if (boardInfo) await dk.setGateBoardInfo(store, gate.phoneNumber, boardInfo);
      log(await recordGateState(gate.phoneNumber, pickFamilyFiles(gate.systemFamily, files), gate.masterCode, gate.systemFamily));
      const check = await dk.verifySend(store, gate.phoneNumber, files, prepared.files, { ignore: pushed.verifyIgnore });
      if (!check.matches) {
        await applyResidentsPull(gate, files, log);
        throw new Error(`Check pull differs from what was sent: ${JSON.stringify(check.differentBlocks)}. What the gate doesn't hold is still unsent.`);
      }
      await handleSendVerified(gate, files, prepared.files, cutoff, log);
    }, {
      ...info,
      details: Object.entries(prepared.changedBlocks).filter(([, b]) => b.length)
        .map(([name, b]) => ({ key: name, label: name, change: 'sent' as RecordChange['change'], fields: [{ field: 'Blocks', from: '', to: b.join(', ') }] })),
    });
  }
  /**
   * Computes a resident-safe live availability + progress `%` snapshot for a gate (or another gate sharing its DKS login).
   *
   * @param what - Transfer kind (`residents`, `transactions`, `send`).
   * @param lines - Current job log lines.
   * @returns Availability and estimated `%` progress.
   */
  function progressForJob(what: string | undefined, lines: string[]): { percent: number; phase: string } {
    const last = lines[lines.length - 1] || '';
    if (what === 'send') {
      if (/check passed|finished/i.test(last)) return { percent: 95, phase: 'Verifying update…' };
      if (/pulling residents to check/i.test(last)) return { percent: 75, phase: 'Verifying gate data…' };
      if (/sending|uploading|transferring|status/i.test(last) || lines.length >= 4) {
        return { percent: Math.min(70, 25 + lines.length * 6), phase: 'Sending changes to gate…' };
      }
      return { percent: 20, phase: 'Preparing gate update…' };
    }
    if (what === 'residents') {
      if (/working copy|read (?:cards\.bin|data1812\.bin)/i.test(last)) return { percent: 85, phase: 'Finishing sync…' };
      if (/read phone\.bin/i.test(last)) return { percent: 65, phase: 'Reading directory…' };
      if (/read names\.bin/i.test(last)) return { percent: 45, phase: 'Reading directory…' };
      return { percent: Math.min(40, 15 + lines.length * 5), phase: 'Syncing with gate…' };
    }
    return { percent: Math.min(85, 20 + lines.length * 10), phase: 'Syncing gate activity…' };
  }

  function jobStatusFor(gate: Gate): { available: boolean; busyReason?: string; percent: number | null; phase?: string } {
    pruneAllExpiredLeases();
    const key = lockKeyOf(gate);
    const busyJob = [...jobs.values()].find((j) => j.state === 'running' && (j.phoneNumber === gate.phoneNumber || (key && j.account === key)));
    if (!busyJob) {
      if (accountBusy(gate)) return { available: false, busyReason: 'relay', percent: 50, phase: 'Gate command in progress…' };
      return { available: true, percent: null };
    }
    if (busyJob.lease) {
      if (busyJob.what === 'relays') {
        return { available: false, busyReason: 'relay', percent: 50, phase: 'Relay command via Web Serial…' };
      }
      const phaseMap: Record<LocalSyncPhase, { percent: number; phase: string }> = {
        connecting: { percent: 15, phase: 'Connecting via Web Serial…' },
        reading: { percent: 50, phase: 'Reading gate via Web Serial…' },
        writing: { percent: 60, phase: 'Writing gate via Web Serial…' },
        verifying: { percent: 85, phase: 'Verifying gate via Web Serial…' },
      };
      const info = phaseMap[busyJob.lease.phase] || { percent: 50, phase: 'Syncing via Web Serial…' };
      return { available: false, busyReason: busyJob.what === 'send' ? 'sending' : 'pulling', ...info };
    }
    const { percent, phase } = progressForJob(busyJob.what, busyJob.log);
    return { available: false, busyReason: busyJob.what === 'send' ? 'sending' : 'pulling', percent, phase };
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
  async function pulseRelay(gate: Gate, relay: number, pulseSeconds: number): Promise<{ alreadyOpen: boolean }> {
    const caps = capsOf(gate);
    if (!caps.liveRelays) {
      throw dk.httpError(dk.liveRelaysUnsupportedMessage(gate.connType, gate.systemFamily), 409);
    }
    const seconds = Math.min(15, Math.max(2, Math.round(pulseSeconds || 4)));
    const account = await acquireAccount(gate);
    let releaseScheduled = false;
    try {
      const current = await transportFor(gate).checkRelays();
      if (current[relay]?.code === '2') {
        throw dk.httpError('Relay status unknown; refusing to pulse', 502);
      }
      if (current[relay]?.code === '1') return { alreadyOpen: true };
      const safetyRelease = new Date(Date.now() + Math.max(seconds + 20, 30) * 1000);
      await dk.setRelayTimer(store, gate.phoneNumber, relay, safetyRelease, gate.actor);
      // Leave the safety timer armed if controlRelays throws: SetRelays may have opened the gate before
      // a cellular timeout, and releasing an already-closed relay 30s later is harmless.
      await transportFor(gate).controlRelays({ [relay]: true }, { knownCurrent: current, verifyAfter: false });
      releaseScheduled = true;
      broadcastRelayChange(gate, 'buzz_open', { push: false });
      void (async () => {
        try {
          await new Promise((resolve) => { setTimeout(resolve, seconds * 1000); });
          await transportFor(gate).controlRelays({ [relay]: false }, { verifyAfter: false });
          await dk.clearRelayTimer(store, gate.phoneNumber, relay);
        } catch (err) {
          logger('gate').warn`Gate ${gate.phoneNumber}: Buzz Me In release failed (safety timer stays armed): ${(err as Error).message}`;
        } finally {
          releaseAccount(account);
          broadcastRelayChange(gate, 'buzz_done');
        }
      })();
      return { alreadyOpen: false };
    } finally {
      if (!releaseScheduled) releaseAccount(account);
    }
  }

  // -----------------------------------------------------------------------------------------------------------------
  // Client-bridged Local RS-232 (Web Serial) lease lifecycle

  function appendJobLog(job: JobState, line: string): void {
    job.log.push(`${new Date().toLocaleTimeString('en-US')}  ${line}`);
    if (job.log.length > MAX_JOB_LOG) job.log.shift();
  }

  function requireActiveLease(phone: string, leaseId: string, session: { user: string; tokenHash: string }): { job: JobState; lease: LocalSyncLease } {
    pruneExpiredLease(phone);
    const job = jobs.get(phone);
    if (!job || job.state !== 'running' || !job.lease || job.lease.leaseId !== leaseId) {
      throw dk.httpError('Local sync lease not found or expired.', 404);
    }
    if (job.lease.actor !== session.user || job.lease.tokenHash !== session.tokenHash) {
      throw dk.httpError('This local sync lease belongs to another session.', 403);
    }
    if (job.lease.completing) {
      throw dk.httpError('This local sync is already completing.', 409);
    }
    return { job, lease: job.lease };
  }

  /** Checks the 10-area-code layout guard (Series-30 'B'/'D' always uses the 64,000-byte 255-area-code layout). */
  async function assert255AreaCodeModeForWebSerial(phone: string): Promise<void> {
    const [base, prefs] = await Promise.all([dk.readBaseFiles(store, phone), prefsOf(phone)]);
    const configured10 = Boolean(prefs.gateConfig?.areaCodes) && dk.areaCodeLimit(prefs.gateConfig?.areaCodes) === 10;
    if ((base && base['names.bin']?.length === dk.NAMES_10_LENGTH) || configured10) {
      throw dk.httpError('This gate uses 10-area-code mode; switch it to 255 area codes in Gate Configuration before using Web Serial.', 409);
    }
  }

  /**
   * Acquires a short-lived local-sync lease on `gate` inside `jobs`, preparing and packing `sendImageB64` for sends.
   * For `what === 'relays'`, masterCode is neither required nor returned and a short 60s TTL is used.
   */
  async function beginLocalSync(
    gate: Gate,
    session: { user: string; tokenHash: string },
    what: LocalSyncWhat,
  ): Promise<{
    leaseId: string;
    what: LocalSyncWhat;
    systemFamily: dk.SystemFamily;
    imageSizeBytes: number;
    expiresAt: string;
    heartbeatMs: number;
    serialBaud: number;
    masterCode?: string;
    sendImageB64?: string;
    changedBlocks?: Record<string, number[]>;
    residentCounts?: number[];
  }> {
    if (isStopping()) throw dk.httpError('The server is restarting. Try again in a moment.', 503);
    const caps = capsOf(gate);
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    if (what === 'relays' && gate.systemFamily === 'series1812') {
      throw dk.httpError('Local serial relay control is not supported on Series 1812 gates.', 409);
    }
    if (what === 'transactions' && gate.systemFamily === 'series1812') {
      throw dk.httpError('Local serial transaction pulls are not supported on Series 1812 gates yet.', 409);
    }
    if (what === 'send' && !caps.writesEnabled) {
      throw dk.httpError(WRITES_1812_DISABLED, 409);
    }
    if (what !== 'relays' && !/^\d{4}$/.test(String(gate.masterCode ?? ''))) {
      throw dk.httpError('This gate has no 4-digit master code. A gate admin can set it in System Settings → Gate login.', 409);
    }
    if (caps.supportsAreaCodes && (what === 'residents' || what === 'send')) {
      await assert255AreaCodeModeForWebSerial(gate.phoneNumber);
    }
    let preparedSend: PreparedSend | undefined;
    let sendImageB64: string | undefined;
    if (what === 'send') {
      preparedSend = await prepareGateSend(gate);
      try {
        const packed = adapter.directory.packLocalSyncImage(preparedSend.files);
        sendImageB64 = packed.toString('base64');
      } catch (err) {
        throw dk.httpError((err as Error).message, 409);
      }
    }
    if (accountBusy(gate)) throw dk.httpError(await busyMessage(gate), 409);
    const now = Date.now();
    const serialBaud = gate.serialBaud ?? dk.DEFAULT_SERIAL_BAUD;
    const defaultTtlMs = what === 'relays'
      ? LOCAL_SYNC_RELAY_TTL_MS
      : what === 'send'
        ? (serialBaud === 9600 ? 9 * 60_000 : 6 * 60_000)
        : 5 * 60_000;
    const ttlMs = localSyncLeaseMs ?? defaultTtlMs;
    const hardDeadline = now + (localSyncLeaseMs
      ? Math.max(localSyncLeaseMs * 3, 1000)
      : what === 'relays'
        ? LOCAL_SYNC_RELAY_HARD_DEADLINE_MS
        : LOCAL_SYNC_HARD_DEADLINE_MS);
    const heartbeatMs = Math.min(LOCAL_SYNC_HEARTBEAT_INTERVAL_MS, Math.max(50, Math.floor(ttlMs / 2)));
    const leaseId = crypto.randomBytes(16).toString('hex');
    const lease: LocalSyncLease = {
      leaseId,
      what,
      actor: session.user,
      tokenHash: session.tokenHash,
      phase: 'connecting',
      createdAt: now,
      expiresAt: Math.min(now + ttlMs, hardDeadline),
      hardDeadline,
      ...(preparedSend && { preparedSend, cutoff: preparedSend.preparedAt ?? new Date(now) }),
    };
    const job: JobState = {
      state: 'running',
      what,
      phoneNumber: gate.phoneNumber,
      user: session.user,
      account: `local-serial:${gate.phoneNumber}`,
      startedAt: new Date(now),
      log: [],
      localSync: true,
      lease,
    };
    const tag = localSyncTag(gate);
    const whatLabel = what === 'send' ? 'send' : what === 'relays' ? 'relay command' : `${what} pull`;
    appendJobLog(job, `Starting local RS-232 ${whatLabel}${tag} by ${session.user}`);
    jobs.delete(gate.phoneNumber);
    jobs.set(gate.phoneNumber, job);
    logger('gate').info`Gate ${gate.phoneNumber}: started local RS-232 ${what} lease by ${session.user}`;
    emitJobAndStatus(gate);
    return {
      leaseId,
      what,
      systemFamily: gate.systemFamily,
      imageSizeBytes: adapter.imageSizeBytes,
      expiresAt: new Date(lease.expiresAt).toISOString(),
      heartbeatMs,
      serialBaud,
      ...(what !== 'relays' && { masterCode: gate.masterCode }),
      ...(sendImageB64 !== undefined && {
        sendImageB64,
        changedBlocks: preparedSend!.changedBlocks,
        residentCounts: preparedSend!.counts,
      }),
    };
  }

  /** Extends an active local-sync lease's sliding TTL, updates its phase, and optionally appends sanitized log line(s). */
  function heartbeatLocalSync(
    gate: Gate,
    session: { user: string; tokenHash: string },
    leaseId: string,
    body: { phase?: LocalSyncPhase; logLine?: string; logLines?: string[] },
  ): { ok: true; expiresAt: string } {
    const { job, lease } = requireActiveLease(gate.phoneNumber, leaseId, session);
    const now = Date.now();
    const extendMs = localSyncLeaseMs ?? (lease.what === 'relays' ? LOCAL_SYNC_RELAY_TTL_MS : LOCAL_SYNC_HEARTBEAT_EXTEND_MS);
    lease.expiresAt = Math.min(now + extendMs, lease.hardDeadline);
    if (body.phase) lease.phase = body.phase;
    const cleaned = sanitizeClientLine(body.logLine);
    if (cleaned) appendJobLog(job, cleaned);
    if (Array.isArray(body.logLines)) {
      for (const rawLine of body.logLines.slice(0, 50)) {
        const line = sanitizeClientLine(rawLine);
        if (line) appendJobLog(job, line);
      }
    }
    emitJobAndStatus(gate);
    return { ok: true, expiresAt: new Date(lease.expiresAt).toISOString() };
  }

  /** Completes an active local-sync lease, committing the pulled/verified binary payload through the standard pipelines. */
  async function completeLocalSync(
    gate: Gate,
    session: { user: string; tokenHash: string },
    leaseId: string,
    body: {
      imageB64?: unknown;
      rcvOutB64?: unknown;
      sendOutcome?: unknown;
      verifiedImageB64?: unknown;
      firmware?: unknown;
      log?: unknown;
    },
  ): Promise<Reply> {
    const { job, lease } = requireActiveLease(gate.phoneNumber, leaseId, session);
    if (lease.what === 'relays') {
      throw dk.httpError('Relay leases must be completed via POST /local-sync/relay-event.', 409);
    }
    lease.completing = true;
    const clientLog = sanitizeClientLog(body.log);
    const tag = localSyncTag(gate);

    // Strictly validate and decode payloads BEFORE mutating any DB or job state; reset completing on 400.
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    let residentsFiles: dk.BoardFiles | null = null;
    let txBuf: Buffer | null = null;
    let sendFirmware: number | undefined;
    try {
      if (lease.what === 'residents') {
        const buf = decodeStrictBase64(body.imageB64, adapter.imageSizeBytes, 'imageB64');
        try {
          residentsFiles = adapter.directory.unpackLocalSyncImage(buf);
        } catch (err) {
          throw dk.httpError((err as Error).message, 400);
        }
      } else if (lease.what === 'transactions') {
        txBuf = decodeStrictBase64(body.rcvOutB64, dk.S30_TRANSACTIONS_SIZE, 'rcvOutB64');
        if (!dk.hasRingTrailer(txBuf)) {
          throw dk.httpError('rcvOutB64 must end with a valid TMP.BIN ring-buffer trailer', 400);
        }
      } else {
        if (body.sendOutcome !== 'sent' && body.sendOutcome !== 'resumed') {
          throw dk.httpError('sendOutcome must be "sent" or "resumed"', 400);
        }
        if (body.firmware !== undefined && body.firmware !== null) {
          if (typeof body.firmware !== 'number' || !Number.isInteger(body.firmware) || body.firmware < 0x1f || body.firmware > 0x32) {
            throw dk.httpError('firmware must be an integer between 0x1f and 0x32', 400);
          }
          sendFirmware = body.firmware;
        }
        const verifiedBuf = decodeStrictBase64(body.verifiedImageB64, adapter.imageSizeBytes, 'verifiedImageB64');
        try {
          residentsFiles = adapter.directory.unpackLocalSyncImage(verifiedBuf);
        } catch (err) {
          throw dk.httpError((err as Error).message, 400);
        }
      }
    } catch (err) {
      lease.completing = false;
      throw err;
    }

    const log = (line: string) => {
      appendJobLog(job, line);
      logger('gate')[line.startsWith('Error') ? 'error' : 'info']`Gate ${gate.phoneNumber}: ${line}`;
    };
    for (const line of clientLog) appendJobLog(job, line);

    try {
      if (lease.what === 'residents') {
        const files = residentsFiles!;
        for (const [name, data] of Object.entries(files)) log(`Read ${name} (${data.length} bytes)`);
        log(await recordGateState(gate.phoneNumber, pickFamilyFiles(gate.systemFamily, files), gate.masterCode, gate.systemFamily));
        const result = await applyResidentsPull(gate, files, log);
        job.state = 'done';
        job.finishedAt = new Date();
        delete job.lease;
        emitJobAndStatus(gate);
        void sendGateSyncPush(gate.phoneNumber, 'job_done');
        emitWebhook(gate.phoneNumber, 'pull.completed', { what: 'residents', actor: gate.actor, scheduled: false, localSync: true });
        const summary = `Pulled residents${tag}`;
        await dk.addEvent(store, gate.phoneNumber, { user: gate.actor, action: 'pull', what: 'residents', summary, result: 'done' })
          .catch(logged('server', 'History not saved'));
        return [200, { ok: true, summary, log: job.log, stats: { conflicts: result.conflicts.length } }];
      }

      if (lease.what === 'transactions') {
        const buf = txBuf!;
        log(`Read rcv_out.bin (${buf.length} bytes)`);
        const merged = await handleTransactionsPulled(gate, buf, log, { incremental: false, prevMarker: null });
        job.state = 'done';
        job.finishedAt = new Date();
        delete job.lease;
        emitJobAndStatus(gate);
        if (!isStopping()) queueSnapshots(gate.phoneNumber, gate.dir);
        void sendGateSyncPush(gate.phoneNumber, 'job_done');
        emitWebhook(gate.phoneNumber, 'pull.completed', { what: 'transactions', actor: gate.actor, scheduled: false, localSync: true });
        const summary = `Pulled transactions${tag}`;
        await dk.addEvent(store, gate.phoneNumber, { user: gate.actor, action: 'pull', what: 'transactions', summary, result: 'done' })
          .catch(logged('server', 'History not saved'));
        return [200, { ok: true, summary, log: job.log, stats: merged }];
      }

      // what === 'send'
      const files = residentsFiles!;
      const prepared = lease.preparedSend!;
      const cutoff = lease.cutoff ?? new Date();
      log(`Changed blocks: ${Object.entries(prepared.changedBlocks).map(([name, b]) => `${name} [${b.join(', ')}]`).join('; ')}`);
      log(`Full board image sync (${adapter.imageSizeBytes.toLocaleString('en-US')} bytes, Web Serial: ${String(body.sendOutcome)})`);
      log(await recordGateState(gate.phoneNumber, pickFamilyFiles(gate.systemFamily, files), gate.masterCode, gate.systemFamily));
      const check = await dk.verifySend(store, gate.phoneNumber, files, prepared.files, {
        ignore: dk.series30VerifyIgnore(sendFirmware),
      });
      if (!check.matches) {
        await applyResidentsPull(gate, files, log);
        const mismatchError = `Check pull differs from what was sent: ${JSON.stringify(check.differentBlocks)}. What the gate doesn't hold is still unsent.`;
        log(`Error: ${mismatchError}`);
        job.state = 'failed';
        job.error = mismatchError;
        job.finishedAt = new Date();
        delete job.lease;
        emitJobAndStatus(gate);
        void sendGateSyncPush(gate.phoneNumber, 'job_done');
        emitWebhook(gate.phoneNumber, 'send.failed', { actor: gate.actor, scheduled: false, localSync: true, error: mismatchError });
        await gateAlert(gate.phoneNumber, 'Send to gate failed', `Started by ${gate.actor}${tag}. Error: ${mismatchError}`, 'gateFailures')
          .catch(logged('email', 'Gate alert not sent'));
        await dk.addEvent(store, gate.phoneNumber, {
          user: gate.actor,
          action: 'send',
          what: 'send',
          summary: `Sent working copy to gate${tag}`,
          result: 'failed',
          error: mismatchError,
        }).catch(logged('server', 'History not saved'));
        return [409, { ok: false, error: mismatchError, differentBlocks: check.differentBlocks }];
      }

      const later = await handleSendVerified(gate, files, prepared.files, cutoff, log);
      job.state = 'done';
      job.finishedAt = new Date();
      delete job.lease;
      emitJobAndStatus(gate);
      void sendGateSyncPush(gate.phoneNumber, 'job_done');
      emitWebhook(gate.phoneNumber, 'send.completed', { actor: gate.actor, scheduled: false, localSync: true, error: null });
      await gateAlert(
        gate.phoneNumber,
        'Changes sent to gate',
        `Send to gate${tag} completed by ${gate.actor}.`,
        'adminAudit',
      ).catch(logged('email', 'Admin audit alert not sent'));
      const summary = `Sent working copy to gate${tag}`;
      const details = Object.entries(prepared.changedBlocks).filter(([, b]) => b.length)
        .map(([name, b]) => ({ key: name, label: name, change: 'sent' as RecordChange['change'], fields: [{ field: 'Blocks', from: '', to: b.join(', ') }] }));
      await dk.addEvent(store, gate.phoneNumber, { user: gate.actor, action: 'send', what: 'send', summary, result: 'done', details })
        .catch(logged('server', 'History not saved'));
      return [200, { ok: true, summary, log: job.log, stats: { conflicts: later ? later.conflicts.length : 0 } }];
    } catch (err) {
      const safeMsg = dk.scrubLinkTargets((err as Error).message);
      log(`Error: ${safeMsg}`);
      job.state = 'failed';
      job.error = safeMsg;
      job.finishedAt = new Date();
      delete job.lease;
      emitJobAndStatus(gate);
      void sendGateSyncPush(gate.phoneNumber, 'job_done');
      const action = lease.what === 'send' ? 'send' : 'pull';
      const summary = lease.what === 'send' ? `Sent working copy to gate${tag}` : `Pulled ${lease.what}${tag}`;
      if (lease.what === 'send') {
        emitWebhook(gate.phoneNumber, 'send.failed', { actor: gate.actor, scheduled: false, localSync: true, error: safeMsg });
        await gateAlert(gate.phoneNumber, 'Send to gate failed', `Started by ${gate.actor}${tag}. Error: ${safeMsg}`, 'gateFailures')
          .catch(logged('email', 'Gate alert not sent'));
      }
      await dk.addEvent(store, gate.phoneNumber, { user: gate.actor, action, what: lease.what, summary, result: 'failed', error: safeMsg })
        .catch(logged('server', 'History not saved'));
      throw err;
    }
  }

  /** Completes an active `what: 'relays'` local-sync lease, logging the relay event, emitting webhook, and broadcasting SSE. */
  async function completeLocalRelay(
    gate: Gate,
    session: { user: string; tokenHash: string },
    leaseId: string,
    payload: { relay: number; on: boolean; command: 'M' | 'P' | 'R' | 'T'; codes: string },
  ): Promise<{ ok: true }> {
    const { job, lease } = requireActiveLease(gate.phoneNumber, leaseId, session);
    if (lease.what !== 'relays') {
      throw dk.httpError('This local sync lease is not a relay lease.', 409);
    }
    lease.completing = true;
    const { relay, on, command, codes } = payload;
    try {
      const labels = await effectiveRelayLabels(gate);
      const label = labels[String(relay)] || `Relay ${relay}`;
      const tag = localSyncTag(gate);
      const summary = `${label} turned ${on ? 'on' : 'off'}${tag}`;
      appendJobLog(job, summary);
      job.state = 'done';
      job.finishedAt = new Date();
      delete job.lease;
      emitJobAndStatus(gate);
      logger('gate').info`Gate ${gate.phoneNumber}: ${summary} by ${session.user} (cmd=${command})`;
      await dk.addEvent(store, gate.phoneNumber, { user: session.user, action: 'relay', summary, result: 'done' })
        .catch(logged('server', 'History not saved'));
      emitWebhook(gate.phoneNumber, 'relay.changed', {
        actor: session.user,
        desired: { [relay]: on },
        releaseAt: null,
        source: 'local_serial',
        command,
        codes,
      });
      broadcastRelayChange(gate, 'relay_changed');
      return { ok: true };
    } catch (err) {
      lease.completing = false;
      throw err;
    }
  }

  /** Aborts/cancels an active local-sync lease cleanly (supports empty-body pagehide keepalive aborts). */
  async function abortLocalSync(
    gate: Gate,
    session: { user: string; tokenHash: string },
    leaseId: string,
    opts: { error?: unknown; log?: unknown } = {},
  ): Promise<{ ok: true }> {
    const { job, lease } = requireActiveLease(gate.phoneNumber, leaseId, session);
    const reason = sanitizeClientLine(opts.error);
    for (const line of sanitizeClientLog(opts.log)) appendJobLog(job, line);
    const sendInDanger = lease.what === 'send' && (lease.phase === 'writing' || lease.phase === 'verifying');
    const failed = Boolean(reason) || sendInDanger;
    const tag = localSyncTag(gate);
    const action = lease.what === 'send' ? 'send' : lease.what === 'relays' ? 'relay' : 'pull';
    const baseSummary = lease.what === 'send'
      ? `Sent working copy to gate${tag}`
      : lease.what === 'relays'
        ? `Local RS-232 relay command${tag}`
        : `Pulled ${lease.what}${tag}`;
    if (failed) {
      const errorText = reason || 'Local RS-232 sync aborted during transfer.';
      appendJobLog(job, `Error: ${errorText}`);
      job.state = 'failed';
      job.error = errorText;
      job.finishedAt = new Date();
      delete job.lease;
      await dk.addEvent(store, gate.phoneNumber, {
        user: gate.actor, action, what: lease.what, summary: baseSummary, result: 'failed', error: errorText,
      }).catch(logged('server', 'History not saved'));
      if (sendInDanger) {
        emitWebhook(gate.phoneNumber, 'send.failed', { actor: gate.actor, scheduled: false, localSync: true, error: errorText });
        await gateAlert(gate.phoneNumber, 'Send to gate failed', `Started by ${gate.actor}${tag}. Error: ${errorText}`, 'gateFailures')
          .catch(logged('email', 'Gate alert not sent'));
      }
    } else {
      jobs.delete(gate.phoneNumber);
      const whatLabel = lease.what === 'send' ? 'send' : lease.what === 'relays' ? 'relay command' : `${lease.what} pull`;
      await dk.addEvent(store, gate.phoneNumber, {
        user: gate.actor, action, what: lease.what, summary: `Cancelled local RS-232 ${whatLabel}${tag}`, result: 'cancelled',
      }).catch(logged('server', 'History not saved'));
    }
    emitJobAndStatus(gate);
    return { ok: true };
  }

  return {
    roleText, startLoginCheck, recordGateState, applyResidentsPull, startPull, residentCounts, prepareGateSend, startSend,
    publicJobFor, jobStatusFor, broadcastRelayChange, pulseRelay,
    beginLocalSync, heartbeatLocalSync, completeLocalSync, completeLocalRelay, abortLocalSync,
  };
}
type Transfers = ReturnType<typeof createTransfers>;

/**
 * Scheduled transfers: due entries queued per DKS account and run one after another.
 *
 * @param deps - Injected module dependencies.
 * @param connections - `Connections` value.
 * @param transfers - `Transfers` value.
 * @returns Operation result.
 */
function createScheduler(deps: ContextModule & PushModule & SnapshotsModule & MailModule, connections: Connections, transfers: Transfers) {
  const { asGate, capsOf, config, effectiveRelayLabels, gateAlert, logged, scheduledSnapshots, store } = deps;
  const { transportFor } = deps;
  const { accountBusy, lockKeyOf, connectionsIdle, isStopping, pruneAllExpiredLeases, withAccount } = connections;
  const { broadcastRelayChange, prepareGateSend, startPull, startSend } = transfers;
  const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const scheduleText = (schedule: Schedule) => `${schedule.enabled ? '' : 'off, '}${schedule.days.map((day) => DAY_NAMES[day]).join(' ')} ${schedule.time}: ${schedule.actions.join(', ')}`;
  /**
   * Scheduled transfers: checked every 30 s and once at startup, so a time missed while the server was stopped
   * runs once. Due entries queue up per DKS account and run one at a time on it, each transfer waiting until the
   * account is free; entries on different accounts run at the same time.
   */
  const SCHEDULE_TICK_MS = config.schedules.checkSeconds * 1000;
  const scheduleQueue: { schedule: Schedule; account: string; now: boolean }[] = []; // now: queued by Run now
  const runningSchedules = new Map<string, Schedule>(); // DKS account -> the entry running on it
  const isScheduleQueued = (id: string): boolean => scheduleQueue.some((queued) => queued.schedule.id === id)
    || [...runningSchedules.values()].some((schedule) => schedule.id === id);
  const scheduleRunningFor = (phone: string): boolean => [...runningSchedules.values()].some((schedule) => schedule.phoneNumber === phone);
  /**
   * Takes the gate's waiting entries off the queue (its stored data is being deleted).
   *
   * @param phone - Gate system phone number (digits or formatted).
   */
  function dropQueuedSchedules(phone: string): void {
    for (let i = scheduleQueue.length - 1; i >= 0; i--) if (scheduleQueue[i].schedule.phoneNumber === phone) scheduleQueue.splice(i, 1);
  }
  const sleep = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
  /**
   * Idle once every running connection and schedule ended (server shutdown).
   *
   * @returns True when the condition holds.
   */
  const jobsIdle = (): boolean => connectionsIdle() && !runningSchedules.size;
  async function queueSchedule(schedule: Schedule, now = false): Promise<boolean> {
    if (isStopping() || isScheduleQueued(schedule.id)) return false;
    const rec = await dk.getGate(store, schedule.phoneNumber);
    if (isStopping() || isScheduleQueued(schedule.id)) return false;
    scheduleQueue.push({ schedule, account: lockKeyOf(rec), now });
    for (const { account } of scheduleQueue) if (!runningSchedules.has(account)) runAccountQueue(account);
    return true;
  }
  let checkingSchedules = false;
  const MAX_TIMER_ATTEMPTS = 10;
  const timerBackoff = new Map<string, { nextTryAt: number; failures: number }>();
  const runningTimers = new Set<string>();

  /** Releases one due relay timer with backoff, retry cap, and 409-busy immunity. */
  async function runOneRelayTimer(timer: RelayTimer): Promise<void> {
    if (isStopping()) return;
    const key = `${timer.phone}:${timer.relay}`;
    if (runningTimers.has(key)) return;
    if (timer.attempts >= MAX_TIMER_ATTEMPTS) return;
    const backoff = timerBackoff.get(key);
    if (backoff && backoff.nextTryAt > Date.now()) return;
    const rec = await dk.getGate(store, timer.phone);
    if (!rec) {
      await dk.clearRelayTimer(store, timer.phone, timer.relay);
      timerBackoff.delete(key);
      return;
    }
    if (!capsOf(rec).liveRelays) {
      await dk.clearRelayTimer(store, timer.phone, timer.relay);
      timerBackoff.delete(key);
      return;
    }
    const gate = asGate(rec, 'admin', 'timer');
    if (accountBusy(gate)) return; // try again on next tick once the DKS login is free
    runningTimers.add(key);
    const labels = await effectiveRelayLabels(gate);
    const label = labels[timer.relay] || `Relay ${timer.relay}`;
    try {
      await withAccount(gate, () => transportFor(gate).controlRelays({ [timer.relay]: false }));
      await dk.clearRelayTimer(store, gate.phoneNumber, timer.relay);
      timerBackoff.delete(key);
      const summary = `${label} auto-released (timed hold ended)`;
      logger('gate').info`Gate ${gate.phoneNumber}: ${summary}`;
      await dk.addEvent(store, gate.phoneNumber, { user: 'app', action: 'relay', summary, result: 'done' });
      broadcastRelayChange(gate, 'relay_changed');
    } catch (err) {
      if ((err as { status?: number }).status === 409) return;
      const message = dk.scrubLinkTargets((err as Error).message);
      const attempts = await dk.recordRelayTimerFailure(store, gate.phoneNumber, timer.relay, message);
      const failures = (timerBackoff.get(key)?.failures || 0) + 1;
      const delayMs = Math.min(30 * 60_000, 30_000 * (2 ** Math.min(failures - 1, 6)));
      timerBackoff.set(key, { nextTryAt: Date.now() + delayMs, failures });
      logger('gate').error`Gate ${gate.phoneNumber}: auto-release of ${label} failed (try ${attempts}): ${message}`;
      if (attempts === 3) {
        await gateAlert(gate.phoneNumber, `Auto-release of ${label} failed`, `The timed hold set by ${timer.setBy} could not release the gate after 3 tries. Error: ${message}`, 'gateFailures').catch(logged('email', 'Gate alert not sent'));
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
    const byGate = new Map<string, RelayTimer[]>();
    for (const timer of due) byGate.set(timer.phone, [...(byGate.get(timer.phone) || []), timer]);
    await Promise.allSettled([...byGate.values()].map(async (timers) => {
      for (const timer of timers) await runOneRelayTimer(timer);
    }));
  }
  async function checkSchedules() {
    if (checkingSchedules || isStopping()) return;
    checkingSchedules = true;
    const now = new Date();
    try {
      pruneAllExpiredLeases(now.getTime());
      void checkRelayTimers().catch(logged('gate', 'Relay timer check failed'));
      for (const sch of await dk.listSchedules(store)) {
        if (!dk.scheduleIsDue(sch, now)) continue;
        await dk.updateScheduleRun(store, sch.id, { lastDue: dk.lastDue(sch, now)!.toISOString() });
        await queueSchedule(sch);
      }
    } catch (err) { logger('schedule').error`Schedule check failed: ${(err as Error).message}`; }
    finally { checkingSchedules = false; }
  }
  /**
   * Runs the account's queued entries one after another.
   *
   * @param account - Normalized (lowercase) DKS Cloud login name.
   */
  async function runAccountQueue(account: string) {
    if (runningSchedules.has(account)) return;
    for (let i = scheduleQueue.findIndex((queued) => queued.account === account); i >= 0 && !isStopping();
      i = scheduleQueue.findIndex((queued) => queued.account === account)) {
      const [{ schedule: queued, now }] = scheduleQueue.splice(i, 1);
      runningSchedules.set(account, queued); // the login is busy from here, also while the schedule is reread
      try {
        /**
         * As it is now: changed while it waited, it runs as changed; deleted (or turned off, unless run now), not at all.
         */
        const schedule = await dk.getSchedule(store, queued.phoneNumber, queued.id).catch(() => queued);
        if (!schedule || (!schedule.enabled && !now)) {
          logger('schedule').info`Gate ${queued.phoneNumber}: schedule ${queued.id} not run (${schedule ? 'turned off' : 'deleted'} while it waited)`;
          continue;
        }
        runningSchedules.set(account, schedule);
        await runSchedule(schedule);
      } finally { runningSchedules.delete(account); }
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
    logger('schedule').info`Gate ${sch.phoneNumber}: schedule ${sch.id} started for ${sch.user} (${sch.actions.join(', ')})`;
    try {
      const rec = await dk.getGate(store, sch.phoneNumber);
      if (!rec) throw new Error('The gate is no longer managed here');
      const gate = asGate(rec, 'admin', sch.user);
      for (const what of dk.SCHEDULE_ACTIONS.filter((action) => sch.actions.includes(action))) {
        const outcome = await runScheduledAction(gate, what, since).catch((err: Error): { error?: string; note?: string } => ({ error: dk.scrubLinkTargets(err.message) }));
        if (outcome.error) errors.push(`${what}: ${outcome.error}`);
        if (outcome.note) notes.push(outcome.note);
      }
    } catch (err) { errors.push(dk.scrubLinkTargets((err as Error).message)); }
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
  async function runScheduledAction(gate: Gate, what: ScheduleAction, since: Date): Promise<{ error?: string; note?: string }> {
    if (isStopping()) return { error: 'not run, the server was stopping' };
    if (what === 'snapshots') return scheduledSnapshots(gate.phoneNumber, gate.dir, since);
    const caps = capsOf(gate);
    if (!caps.serverInitiated) return { note: 'Skipped: Local RS-232 gates require a connected browser' };
    if (what === 'send' && !caps.writesEnabled) return { note: 'Send skipped: 1812 writes are disabled' };
    if (what === 'send' && !(await dk.cacheStatus(store, gate.phoneNumber)).edited) return { note: 'Send skipped: no changes' };
    let prepared: PreparedSend | null = null;
    do {
      while (accountBusy(gate)) await sleep(2000);
      if (what === 'send') prepared = await prepareGateSend(gate);
    } while (accountBusy(gate)); // another connection started on the account while the send was being prepared
    if (isStopping()) return { error: 'not run, the server was stopping' };
    const job = await (what === 'send' ? startSend(gate, prepared!, { scheduled: true }) : startPull(gate, what, { scheduled: true }));
    return job.state === 'failed' ? { error: job.error } : {};
  }
  /**
   * Logs a schedule's run, alerts the gate's admins when it failed, and saves its last result.
   *
   * @param sch - Scheduled transfer entry.
   * @param errors - `string[]` value.
   * @param notes - `string[]` value.
   */
  async function recordScheduleOutcome(sch: Schedule, errors: string[], notes: string[]): Promise<void> {
    logger('schedule')[errors.length ? 'error' : 'info']`Gate ${sch.phoneNumber}: schedule ${sch.id} ${errors.length ? `failed: ${errors.join('; ')}` : 'done'}${notes.length ? ` (${notes.join('; ')})` : ''}`;
    if (errors.length) {
      await gateAlert(sch.phoneNumber, 'Scheduled transfer failed', `Schedule ${sch.days.map((day) => DAY_NAMES[day]).join(' ')} ${sch.time} (${sch.actions.join(', ')}).\nErrors: ${errors.join('; ')}`, 'gateFailures').catch(logged('email', 'Gate alert not sent'));
    }
    try {
      await dk.updateScheduleRun(store, sch.id, {
        lastRun: new Date().toISOString(),
        lastResult: errors.length ? 'failed' : 'done',
        lastError: [...errors, ...notes].join('; ') || null,
      });
    } catch (err) { logger('schedule').error`Schedule result not saved: ${(err as Error).message}`; }
  }

  return { scheduleText, SCHEDULE_TICK_MS, isScheduleQueued, scheduleRunningFor, dropQueuedSchedules, jobsIdle, queueSchedule, checkSchedules, checkRelayTimers };
}

/**
 * Create jobs.
 *
 * @param deps - Injected module dependencies.
 * @returns Operation result.
 */
export function createJobs(deps: ContextModule & EditingModule & MailModule & PushModule & SnapshotsModule & WebhooksModule) {
  const connections = createConnections(deps);
  const transfers = createTransfers(deps, connections);
  const scheduler = createScheduler(deps, connections, transfers);
  const { accountBusy, lockKeyOf, addingJobOf, busy, currentJob, forgetJob, isStopping, pruneExpiredLease, runningJobs, stopNewJobs, withAccount, hasCriticalLocalSync, cancelNonCriticalLocalSyncs } = connections;
  const {
    applyResidentsPull, broadcastRelayChange, prepareGateSend, publicJobFor, recordGateState, residentCounts, roleText,
    startLoginCheck, startPull, startSend, jobStatusFor, pulseRelay,
    beginLocalSync, heartbeatLocalSync, completeLocalSync, completeLocalRelay, abortLocalSync,
  } = transfers;
  return {
    accountBusy, lockKeyOf, addingJobOf, busy, currentJob, forgetJob, isStopping, pruneExpiredLease, runningJobs, stopNewJobs, withAccount,
    hasCriticalLocalSync, cancelNonCriticalLocalSyncs,
    applyResidentsPull, broadcastRelayChange, prepareGateSend, publicJobFor, recordGateState, residentCounts, roleText,
    startLoginCheck, startPull, startSend, jobStatusFor, pulseRelay,
    beginLocalSync, heartbeatLocalSync, completeLocalSync, completeLocalRelay, abortLocalSync, ...scheduler,
  };
}
