/**
 * @module web/jobs/local-sync
 *
 * Client-bridged Local RS-232 (Web Serial) lease lifecycle.
 */
import crypto from 'node:crypto';
import * as dk from '../../index.ts';
import type { RecordChange } from '../../src/audit.ts';
import {
  WRITES_1812_DISABLED,
  type Gate,
  type JobState,
  type LocalSyncLease,
  type LocalSyncPhase,
  type LocalSyncWhat,
  type Reply,
} from '../context.ts';
import { logger } from '../../src/logging.ts';
import {
  DELETING_GATE_TEXT,
  RESTARTING_TEXT,
  SERVER_RESTARTING_CODE,
  type LockManager,
} from './lock-manager.ts';
import type { PullSend } from './pull-send.ts';
import type { JobsDeps, TransfersCore } from './transfers-core.ts';
import {
  BOARD_CHANGED_OUT_OF_BAND,
  LOCAL_RELAY_UNCONFIRMED,
  LOCAL_SYNC_HARD_DEADLINE_MS,
  LOCAL_SYNC_HEARTBEAT_EXTEND_MS,
  LOCAL_SYNC_HEARTBEAT_INTERVAL_MS,
  LOCAL_SYNC_RELAY_HARD_DEADLINE_MS,
  LOCAL_SYNC_RELAY_TTL_MS,
  MAX_JOB_LOG,
  decodeStrictBase64,
  namesInWireShape,
  sanitizeClientLine,
  sanitizeClientLog,
  type PreparedSend,
} from './helpers.ts';

export function createLocalSync(
  deps: JobsDeps,
  connections: LockManager,
  core: TransfersCore,
  pullSend: PullSend,
) {
  const {
    alexaNotifier,
    capsOf,
    effectiveRelayLabels,
    emitWebhook,
    gateAlert,
    localSyncLeaseMs,
    logged,
    queueSnapshots,
    sendGateSyncPush,
    store,
  } = deps;
  const {
    jobs,
    accountBusy,
    acquireAccount,
    armLeaseTimer,
    beginWork,
    busyMessage,
    canAdmit,
    claimLocalSyncJob,
    clearLeaseTimer,
    finishLocalSyncJob,
    promoteHoldToLocalSync,
    registerLocalSyncLease,
    isDeleting,
    isLeaseExpiring,
    isStopping,
    pruneExpiredFor,
    pruneExpiredLease,
    releaseAccountAsync,
    requireSameConnection,
  } = connections;
  const { broadcastRelayChange, emitJobAndStatus, localSyncTag } = core;
  const {
    applyFailedCheckPull,
    settleResidentsPull,
    handleSendVerified,
    handleTransactionsPulled,
    pickFamilyFiles,
    prepareGateSend,
    pulledMode,
    recordForceOverwrite,
    recordGateState,
  } = pullSend;

  // -----------------------------------------------------------------------------------------------------------------
  // Client-bridged Local RS-232 (Web Serial) lease lifecycle

  function appendJobLog(job: JobState, line: string): void {
    job.log.push(`${new Date().toLocaleTimeString('en-US')}  ${line}`);
    if (job.log.length > MAX_JOB_LOG) job.log.shift();
  }

  function requireActiveLease(
    phone: string,
    leaseId: string,
    session: { user: string; tokenHash: string },
  ): { job: JobState; lease: LocalSyncLease } {
    void pruneExpiredLease(phone);
    const job = jobs.get(phone);
    if (
      !job ||
      job.state !== 'running' ||
      !job.lease ||
      job.lease.leaseId !== leaseId ||
      isLeaseExpiring(leaseId)
    ) {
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

  function rollbackLeaseCompletion(phone: string, lease: LocalSyncLease): void {
    lease.completing = false;
    armLeaseTimer(phone, lease.expiresAt);
  }

  async function reconcileLocalRelayCodes(
    phone: string,
    relay: number,
    on: boolean,
    codes: string,
    setBy: string,
  ): Promise<{ recorded: number[]; removed: number[] }> {
    const status = [...codes].map((code, index) => ({ relay: index, code }));
    if (!on && status[relay]?.code === '0') await dk.clearRelayHold(store, phone, relay);
    const { recorded, removed } = await dk.reconcileRelayHolds(
      store,
      phone,
      status,
      on ? { relay, setBy } : undefined,
    );
    if (recorded.length || removed.length) {
      logger('gate')
        .info`Gate ${phone}: relay hold record updated from the Web Serial status (recorded: ${recorded.join(', ') || 'none'}; removed: ${removed.join(', ') || 'none'})`;
    }
    return { recorded, removed };
  }

  function notifyOtherReconciledRelays(
    gate: Gate,
    commandedRelay: number,
    reconciled?: { recorded: number[]; removed: number[] },
  ): void {
    if (!reconciled) return;
    const otherRelays = [
      ...new Set(
        [...reconciled.recorded, ...reconciled.removed].filter((r) => r !== commandedRelay),
      ),
    ];
    if (!otherRelays.length) return;
    alexaNotifier?.notifyRelayState(gate, {
      relays: otherRelays,
      cause: 'PERIODIC_POLL',
      recordCause: 'PERIODIC_POLL',
    });
  }

  /**
   * Acquires a short-lived local-sync lease on `gate` inside `jobs`, preparing and packing `sendImageB64` for sends.
   * For `what === 'relays'`, masterCode is neither required nor returned and a short 60s TTL is used.
   */
  async function beginLocalSync(
    gate: Gate,
    session: { user: string; tokenHash: string },
    what: LocalSyncWhat,
    {
      forceOverwrite = false,
      expectedDiffHash,
    }: { forceOverwrite?: boolean; expectedDiffHash?: string } = {},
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
    expectedStamps?: dk.ExpectedStamps;
    firmwareRange?: [number, number];
  }> {
    if (!canAdmit({ kind: 'lease' })) {
      throw dk.httpError(RESTARTING_TEXT, 503, SERVER_RESTARTING_CODE);
    }
    if (isDeleting(gate.phoneNumber)) throw dk.httpError(DELETING_GATE_TEXT, 409);
    const caps = capsOf(gate);
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    if (what === 'relays' && !caps.localRelays) {
      throw dk.httpError(dk.localRelaysRefusal(gate), 409);
    }
    if (what === 'send' && !caps.writesEnabled) {
      throw dk.httpError(WRITES_1812_DISABLED, 409);
    }
    if (what === 'send' && !caps.supportsLocalSerialSend) {
      throw dk.httpError(
        dk.profileUnsupportedMessage(gate, 'supportsLocalSerialSend'),
        409,
        'SEND_UNSUPPORTED_DK_CLOUD',
      );
    }
    if (what !== 'relays' && !/^\d{4}$/.test(String(gate.masterCode ?? ''))) {
      throw dk.httpError(
        'This gate has no 4-digit master code. A gate admin can set it in System Settings → Gate login.',
        409,
      );
    }
    if (what === 'send' && !expectedDiffHash) {
      throw dk.httpError('expectedDiffHash from GET /send is required for what: send', 400);
    }
    // A send claims the gate before it prepares, so no pull, relay call, login save or other send crosses its
    // preparation; the claim ends once the lease is registered, or on a refusal.
    const claim = what === 'send' ? await acquireAccount(gate, { send: true }) : null;
    try {
      let preparedSend: PreparedSend | undefined;
      let sendImageB64: string | undefined;
      let expectedStamps: dk.ExpectedStamps = null;
      if (what === 'send') {
        await requireSameConnection(gate, { boardProfile: true });
        preparedSend = await prepareGateSend(gate, { expectedDiffHash });
        try {
          const packed = adapter.directory.packLocalSyncImage(preparedSend.files);
          sendImageB64 = packed.toString('base64');
        } catch (err) {
          throw dk.httpError((err as Error).message, 409);
        }
        // The browser reads the board's reply, so it runs the download-stamp check itself.
        const baseNames =
          caps.supportsDownloadStamps && !forceOverwrite
            ? (preparedSend.storedBaseFiles['names.bin'] ?? null)
            : null;
        if (baseNames) expectedStamps = dk.readDownloadStamps(baseNames);
      }
      if (!claim) {
        await pruneExpiredFor(gate.phoneNumber, dk.lockKeyOf(gate));
        if (await accountBusy(gate)) throw dk.httpError(await busyMessage(gate), 409);
      }
      const now = Date.now();
      const serialBaud = gate.serialBaud ?? dk.DEFAULT_SERIAL_BAUD;
      const defaultTtlMs =
        what === 'relays'
          ? LOCAL_SYNC_RELAY_TTL_MS
          : what === 'send'
            ? serialBaud === 9600
              ? 9 * 60_000
              : 6 * 60_000
            : 5 * 60_000;
      const ttlMs = localSyncLeaseMs ?? defaultTtlMs;
      const hardDeadline =
        now +
        (localSyncLeaseMs
          ? Math.max(localSyncLeaseMs * 3, 1000)
          : what === 'relays'
            ? LOCAL_SYNC_RELAY_HARD_DEADLINE_MS
            : LOCAL_SYNC_HARD_DEADLINE_MS);
      const heartbeatMs = Math.min(
        LOCAL_SYNC_HEARTBEAT_INTERVAL_MS,
        Math.max(50, Math.floor(ttlMs / 2)),
      );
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
        ...(preparedSend && {
          preparedSend: {
            ...preparedSend,
            maskedRelays: preparedSend.maskedRelays ?? [],
          },
          cutoff: preparedSend.preparedAt,
        }),
      };
      const job: JobState = {
        id: crypto.randomUUID(),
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
      const whatLabel =
        what === 'send' ? 'send' : what === 'relays' ? 'relay command' : `${what} pull`;
      appendJobLog(job, `Starting local RS-232 ${whatLabel}${tag} by ${session.user}`);
      if (claim) {
        await promoteHoldToLocalSync(claim, gate, leaseId, what, lease.expiresAt);
      } else {
        await claimLocalSyncJob(gate, leaseId, what, lease.expiresAt);
      }
      if (what === 'relays') {
        // The lease claims the gate while its record is read again; a refusal puts back the entry it replaced, in its place.
        const previous = jobs.get(gate.phoneNumber);
        if (!registerLocalSyncLease(gate.phoneNumber, job)) {
          await finishLocalSyncJob(leaseId, 'cancelled');
          throw dk.httpError(RESTARTING_TEXT, 503, SERVER_RESTARTING_CODE);
        }
        try {
          await requireSameConnection(gate);
        } catch (err) {
          await finishLocalSyncJob(leaseId, 'cancelled');
          if (previous) jobs.set(gate.phoneNumber, previous);
          else jobs.delete(gate.phoneNumber);
          throw err;
        }
      } else if (!registerLocalSyncLease(gate.phoneNumber, job)) {
        await finishLocalSyncJob(leaseId, 'cancelled');
        throw dk.httpError(RESTARTING_TEXT, 503, SERVER_RESTARTING_CODE);
      }
      armLeaseTimer(gate.phoneNumber, lease.expiresAt);
      logger('gate')
        .info`Gate ${gate.phoneNumber}: started local RS-232 ${what} lease by ${session.user}`;
      emitJobAndStatus(gate);
      if (forceOverwrite) await recordForceOverwrite(gate, tag);
      if (what === 'send' && preparedSend?.maskedRelays?.length) {
        try {
          await dk.markTrackerZeroSent(store, gate.phoneNumber, preparedSend.maskedRelays, leaseId);
        } catch (err) {
          await clearLeaseTimer(gate.phoneNumber, 'cancelled');
          jobs.delete(gate.phoneNumber);
          emitJobAndStatus(gate);
          throw err;
        }
      }
      return {
        leaseId,
        what,
        systemFamily: gate.systemFamily,
        imageSizeBytes: adapter.imageSizeBytes,
        expiresAt: new Date(lease.expiresAt).toISOString(),
        heartbeatMs,
        serialBaud,
        ...(what !== 'relays' && { masterCode: gate.masterCode }),
        ...(sendImageB64 !== undefined &&
          preparedSend && {
            sendImageB64,
            changedBlocks: preparedSend.changedBlocks,
            residentCounts: preparedSend.counts,
          }),
        ...(what === 'send' && { expectedStamps }),
        ...(adapter.firmwareRange && {
          firmwareRange: [adapter.firmwareRange[0], adapter.firmwareRange[1]] as [number, number],
        }),
      };
    } finally {
      if (claim) await releaseAccountAsync(claim);
    }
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
    const extendMs =
      localSyncLeaseMs ??
      (lease.what === 'relays' ? LOCAL_SYNC_RELAY_TTL_MS : LOCAL_SYNC_HEARTBEAT_EXTEND_MS);
    lease.expiresAt = Math.min(now + extendMs, lease.hardDeadline);
    armLeaseTimer(gate.phoneNumber, lease.expiresAt);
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
      boardInfo?: unknown;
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
    let parsedBoardInfo: dk.BoardInfo | null = null;
    try {
      if (body.boardInfo !== undefined && body.boardInfo !== null) {
        parsedBoardInfo = dk.parseBoardInfo(body.boardInfo);
        if (!parsedBoardInfo) throw dk.httpError('Invalid boardInfo payload', 400);
      }
      if (lease.what === 'residents') {
        const buf = decodeStrictBase64(body.imageB64, adapter.imageSizeBytes, 'imageB64');
        try {
          residentsFiles = adapter.directory.unpackLocalSyncImage(buf);
        } catch (err) {
          throw dk.httpError((err as Error).message, 400);
        }
      } else if (lease.what === 'transactions') {
        txBuf = decodeStrictBase64(
          body.rcvOutB64,
          adapter.transactions.localSyncImageSize,
          'rcvOutB64',
        );
        adapter.transactions.validateLocalSyncBuffer(txBuf);
      } else {
        if (body.sendOutcome !== 'sent' && body.sendOutcome !== 'resumed') {
          throw dk.httpError('sendOutcome must be "sent" or "resumed"', 400);
        }
        const range = adapter.firmwareRange;
        if (range && body.firmware !== undefined && body.firmware !== null) {
          const [lo, hi] = range;
          if (
            typeof body.firmware !== 'number' ||
            !Number.isInteger(body.firmware) ||
            body.firmware < lo ||
            body.firmware > hi
          ) {
            throw dk.httpError(
              `firmware must be an integer between 0x${lo.toString(16)} and 0x${hi.toString(16)}`,
              400,
            );
          }
          sendFirmware = body.firmware;
        }
        const verifiedBuf = decodeStrictBase64(
          body.verifiedImageB64,
          adapter.imageSizeBytes,
          'verifiedImageB64',
        );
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
      logger('gate')[
        line.startsWith('Error') ? 'error' : 'info'
      ]`Gate ${gate.phoneNumber}: ${line}`;
    };
    for (const line of clientLog) appendJobLog(job, line);

    const donePostJob = beginWork();
    try {
      if (parsedBoardInfo) await dk.setGateBoardInfo(store, gate.phoneNumber, parsedBoardInfo);
      if (lease.what === 'residents') {
        if (!residentsFiles) throw dk.httpError('Missing residents files.', 400);
        const files = residentsFiles;
        for (const [name, data] of Object.entries(files))
          log(`Read ${name} (${data.length} bytes)`);
        const settled = await settleResidentsPull(gate, files, log, { takeOverUnknown: true });
        await clearLeaseTimer(gate.phoneNumber, 'done');
        job.state = 'done';
        job.finishedAt = new Date();
        delete job.lease;
        emitJobAndStatus(gate);
        void sendGateSyncPush(gate.phoneNumber, 'job_done');
        emitWebhook(gate.phoneNumber, 'pull.completed', {
          what: 'residents',
          actor: gate.actor,
          scheduled: false,
          localSync: true,
        });
        const summary = `Pulled residents${tag}`;
        await dk
          .addEvent(store, gate.phoneNumber, {
            user: gate.actor,
            action: 'pull',
            what: 'residents',
            summary,
            result: 'done',
          })
          .catch(logged('server', 'History not saved'));
        return [
          200,
          {
            ok: true,
            summary,
            log: job.log,
            stats: { conflicts: settled.kind === 'normal' ? settled.result.conflicts.length : 0 },
          },
        ];
      }

      if (lease.what === 'transactions') {
        if (!txBuf) throw dk.httpError('Missing transactions buffer.', 400);
        const buf = txBuf;
        log(`Read ${adapter.transactions.localSyncFileName} (${buf.length} bytes)`);
        const merged = await handleTransactionsPulled(gate, buf, log, {
          incremental: false,
          prevMarker: null,
        });
        await clearLeaseTimer(gate.phoneNumber, 'done');
        job.state = 'done';
        job.finishedAt = new Date();
        delete job.lease;
        emitJobAndStatus(gate);
        if (!isStopping()) void queueSnapshots(gate.phoneNumber, gate.dir);
        void sendGateSyncPush(gate.phoneNumber, 'job_done');
        emitWebhook(gate.phoneNumber, 'pull.completed', {
          what: 'transactions',
          actor: gate.actor,
          scheduled: false,
          localSync: true,
        });
        const summary = `Pulled transactions${tag}`;
        await dk
          .addEvent(store, gate.phoneNumber, {
            user: gate.actor,
            action: 'pull',
            what: 'transactions',
            summary,
            result: 'done',
          })
          .catch(logged('server', 'History not saved'));
        return [200, { ok: true, summary, log: job.log, stats: merged }];
      }

      // what === 'send'
      if (!residentsFiles || !lease.preparedSend)
        throw dk.httpError('Missing send verification data.', 409);
      const files = residentsFiles;
      const prepared = lease.preparedSend;
      const sendNotes = prepared.notes;
      const cutoff = lease.cutoff ?? prepared.preparedAt;
      log(
        `Changed blocks: ${Object.entries(prepared.changedBlocks)
          .map(([name, b]) => `${name} [${b.join(', ')}]`)
          .join('; ')}`,
      );
      log(
        `Full board image sync (${adapter.imageSizeBytes.toLocaleString('en-US')} bytes, Web Serial: ${String(body.sendOutcome)})`,
      );
      const verifyIgnore = adapter.transports.localSyncVerifyIgnore(sendFirmware);
      const check = await dk.verifySend(
        store,
        gate.phoneNumber,
        namesInWireShape(adapter, files),
        namesInWireShape(adapter, prepared.files),
        {
          ignore: verifyIgnore,
        },
      );
      const mode = await pulledMode(gate.phoneNumber, files, {
        mode: prepared.mode,
        verified: check.matches,
        phone: prepared.files['phone.bin'],
      });
      log(
        await recordGateState(
          gate.phoneNumber,
          pickFamilyFiles(gate.systemFamily, files),
          mode,
          gate.masterCode,
          gate.systemFamily,
        ),
      );
      if (!check.matches) {
        const mismatchError = await applyFailedCheckPull(
          gate,
          files,
          mode,
          prepared,
          check.differentBlocks,
          log,
        );
        log(`Error: ${mismatchError}`);
        await clearLeaseTimer(gate.phoneNumber, 'failed');
        job.state = 'failed';
        job.error = mismatchError;
        job.finishedAt = new Date();
        delete job.lease;
        emitJobAndStatus(gate);
        void sendGateSyncPush(gate.phoneNumber, 'job_done');
        emitWebhook(gate.phoneNumber, 'send.failed', {
          actor: gate.actor,
          scheduled: false,
          localSync: true,
          error: mismatchError,
        });
        await gateAlert(
          gate.phoneNumber,
          'Send to gate failed',
          `Started by ${gate.actor}${tag}. Error: ${mismatchError}`,
          'gateFailures',
        ).catch(logged('email', 'Gate alert not sent'));
        await dk
          .addEvent(store, gate.phoneNumber, {
            user: gate.actor,
            action: 'send',
            what: 'send',
            summary: 'Send to gate failed',
            result: 'failed',
            error: mismatchError,
            ...(sendNotes?.length && { notes: sendNotes }),
          })
          .catch(logged('server', 'History not saved'));
        return [
          409,
          {
            ok: false,
            error: mismatchError,
            code: 'VERIFICATION_MISMATCH',
            differentBlocks: check.differentBlocks,
          },
        ];
      }

      const later = await handleSendVerified(
        gate,
        files,
        mode,
        prepared.storedFiles,
        prepared.mode,
        cutoff,
        log,
        prepared.maskedRelays,
      );
      await clearLeaseTimer(gate.phoneNumber, 'done');
      job.state = 'done';
      job.finishedAt = new Date();
      delete job.lease;
      emitJobAndStatus(gate);
      void sendGateSyncPush(gate.phoneNumber, 'job_done');
      emitWebhook(gate.phoneNumber, 'send.completed', {
        actor: gate.actor,
        scheduled: false,
        localSync: true,
        error: null,
      });
      await gateAlert(
        gate.phoneNumber,
        'Changes sent to gate',
        `Send to gate${tag} completed by ${gate.actor}.`,
        'adminAudit',
      ).catch(logged('email', 'Admin audit alert not sent'));
      const summary = `Sent working copy to gate${tag}`;
      const details = Object.entries(prepared.changedBlocks)
        .filter(([, b]) => b.length)
        .map(([name, b]) => ({
          key: name,
          label: name,
          change: 'sent' as RecordChange['change'],
          fields: [{ field: 'Blocks', from: '', to: b.join(', ') }],
        }));
      await dk
        .addEvent(store, gate.phoneNumber, {
          user: gate.actor,
          action: 'send',
          what: 'send',
          summary,
          result: 'done',
          details,
          ...(sendNotes?.length && { notes: sendNotes }),
        })
        .catch(logged('server', 'History not saved'));
      return [
        200,
        {
          ok: true,
          summary,
          log: job.log,
          stats: { conflicts: later ? later.conflicts.length : 0 },
        },
      ];
    } catch (err) {
      await clearLeaseTimer(gate.phoneNumber, 'failed');
      const safeMsg = dk.scrubLinkTargets((err as Error).message);
      const { code, recovery, conflicts } = err as {
        code?: string;
        recovery?: JobState['recovery'];
        conflicts?: unknown;
      };
      const safeConflicts = dk.sanitizeConflicts(conflicts);
      log(`Error: ${safeMsg}`);
      job.state = 'failed';
      job.error = safeMsg;
      if (dk.isAllowedJobErrorCode(code)) job.errorCode = code;
      if (recovery) job.recovery = recovery;
      if (safeConflicts.length > 0) job.conflicts = safeConflicts;
      job.finishedAt = new Date();
      delete job.lease;
      emitJobAndStatus(gate);
      void sendGateSyncPush(gate.phoneNumber, 'job_done');
      const action = lease.what === 'send' ? 'send' : 'pull';
      const summary = lease.what === 'send' ? 'Send to gate failed' : `Pulled ${lease.what}${tag}`;
      if (lease.what === 'send') {
        emitWebhook(gate.phoneNumber, 'send.failed', {
          actor: gate.actor,
          scheduled: false,
          localSync: true,
          error: safeMsg,
        });
        await gateAlert(
          gate.phoneNumber,
          'Send to gate failed',
          `Started by ${gate.actor}${tag}. Error: ${safeMsg}`,
          'gateFailures',
        ).catch(logged('email', 'Gate alert not sent'));
      }
      const failedSendNotes = lease.what === 'send' ? lease.preparedSend?.notes : undefined;
      await dk
        .addEvent(store, gate.phoneNumber, {
          user: gate.actor,
          action,
          what: lease.what,
          summary,
          result: 'failed',
          error: safeMsg,
          ...(failedSendNotes?.length && { notes: failedSendNotes }),
        })
        .catch(logged('server', 'History not saved'));
      throw err;
    } finally {
      donePostJob();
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
      // The hold record follows the event before the job is done, so a failed write leaves the lease open. A confirmed
      // release deletes the relay's row, timed or not, as a release through the server does.
      const reconciled = await reconcileLocalRelayCodes(
        gate.phoneNumber,
        relay,
        on,
        codes,
        session.user,
      );
      const labels = await effectiveRelayLabels(gate);
      const label = labels[String(relay)] || `Relay ${relay}`;
      const tag = localSyncTag(gate);
      const summary = `${label} turned ${on ? 'on' : 'off'}${tag}`;
      const donePostJob = beginWork();
      try {
        await clearLeaseTimer(gate.phoneNumber, 'done');
        appendJobLog(job, summary);
        job.state = 'done';
        job.finishedAt = new Date();
        delete job.lease;
        emitJobAndStatus(gate);
        logger('gate')
          .info`Gate ${gate.phoneNumber}: ${summary} by ${session.user} (cmd=${command})`;
        await dk
          .addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'relay',
            summary,
            result: 'done',
          })
          .catch(logged('server', 'History not saved'));
        emitWebhook(gate.phoneNumber, 'relay.changed', {
          actor: session.user,
          desired: { [relay]: on },
          releaseAt: null,
          source: 'local_serial',
          command,
          codes,
        });
        // Notify other board-reconciled relays first so the commanded relay broadcast never tags them APP_INTERACTION.
        notifyOtherReconciledRelays(gate, relay, reconciled);
        broadcastRelayChange(gate, 'relay_changed', {
          relays: [relay],
          cause: 'APP_INTERACTION',
          ...(on ? { recordCause: 'APP_INTERACTION' } : {}),
        });
        return { ok: true };
      } finally {
        donePostJob();
      }
    } catch (err) {
      rollbackLeaseCompletion(gate.phoneNumber, lease);
      throw err;
    }
  }

  /** Aborts/cancels an active local-sync lease cleanly (supports empty-body pagehide keepalive aborts). */
  async function abortLocalSync(
    gate: Gate,
    session: { user: string; tokenHash: string },
    leaseId: string,
    opts: {
      error?: unknown;
      log?: unknown;
      errorCode?: string;
      unconfirmedRelay?: { relay: number; on: boolean; codes?: string };
    } = {},
  ): Promise<{ ok: true }> {
    const { job, lease } = requireActiveLease(gate.phoneNumber, leaseId, session);
    const isUnconfirmedRelay = opts.errorCode === LOCAL_RELAY_UNCONFIRMED;
    if (isUnconfirmedRelay && lease.what !== 'relays') {
      throw dk.httpError('LOCAL_RELAY_UNCONFIRMED requires a relay lease.', 400);
    }
    const unconfirmedRelay = isUnconfirmedRelay ? opts.unconfirmedRelay : undefined;
    let reconciled: { recorded: number[]; removed: number[] } | undefined;
    if (unconfirmedRelay) {
      lease.completing = true;
      const { relay, on, codes } = unconfirmedRelay;
      try {
        if (codes !== undefined) {
          reconciled = await reconcileLocalRelayCodes(
            gate.phoneNumber,
            relay,
            on,
            codes,
            session.user,
          );
        } else if (on) {
          await dk.recordRelayHold(store, gate.phoneNumber, relay, null, session.user, {
            ifAbsent: true,
          });
        }
      } catch (err) {
        rollbackLeaseCompletion(gate.phoneNumber, lease);
        throw err;
      }
    }
    const reason = sanitizeClientLine(opts.error);
    for (const line of sanitizeClientLog(opts.log)) appendJobLog(job, line);
    const sendInDanger =
      lease.what === 'send' && (lease.phase === 'writing' || lease.phase === 'verifying');
    const failed = Boolean(reason) || sendInDanger || isUnconfirmedRelay;
    const tag = localSyncTag(gate);
    const action = lease.what === 'send' ? 'send' : lease.what === 'relays' ? 'relay' : 'pull';
    const baseSummary =
      lease.what === 'send'
        ? 'Send to gate failed'
        : lease.what === 'relays'
          ? `Local RS-232 relay command${tag}`
          : `Pulled ${lease.what}${tag}`;
    const donePostJob = beginWork();
    try {
      await clearLeaseTimer(gate.phoneNumber, failed ? 'failed' : 'cancelled');
      if (failed) {
        const errorText =
          reason ||
          (isUnconfirmedRelay
            ? 'Local RS-232 relay outcome could not be confirmed.'
            : 'Local RS-232 sync aborted during transfer.');
        appendJobLog(job, `Error: ${errorText}`);
        job.state = 'failed';
        job.error = errorText;
        if (opts.errorCode === BOARD_CHANGED_OUT_OF_BAND) {
          job.errorCode = BOARD_CHANGED_OUT_OF_BAND;
        } else if (isUnconfirmedRelay) {
          job.errorCode = LOCAL_RELAY_UNCONFIRMED;
        }
        job.finishedAt = new Date();
        delete job.lease;
        emitJobAndStatus(gate);
        const abortSendNotes = lease.what === 'send' ? lease.preparedSend?.notes : undefined;
        await dk
          .addEvent(store, gate.phoneNumber, {
            user: gate.actor,
            action,
            what: lease.what,
            summary: baseSummary,
            result: 'failed',
            error: errorText,
            ...(abortSendNotes?.length && { notes: abortSendNotes }),
          })
          .catch(logged('server', 'History not saved'));
        if (sendInDanger) {
          emitWebhook(gate.phoneNumber, 'send.failed', {
            actor: gate.actor,
            scheduled: false,
            localSync: true,
            error: errorText,
          });
          await gateAlert(
            gate.phoneNumber,
            'Send to gate failed',
            `Started by ${gate.actor}${tag}. Error: ${errorText}`,
            'gateFailures',
          ).catch(logged('email', 'Gate alert not sent'));
        }
      } else {
        jobs.delete(gate.phoneNumber);
        emitJobAndStatus(gate);
        const whatLabel =
          lease.what === 'send'
            ? 'send'
            : lease.what === 'relays'
              ? 'relay command'
              : `${lease.what} pull`;
        await dk
          .addEvent(store, gate.phoneNumber, {
            user: gate.actor,
            action,
            what: lease.what,
            summary: `Cancelled local RS-232 ${whatLabel}${tag}`,
            result: 'cancelled',
          })
          .catch(logged('server', 'History not saved'));
      }
      if (isUnconfirmedRelay && unconfirmedRelay) {
        notifyOtherReconciledRelays(gate, unconfirmedRelay.relay, reconciled);
        broadcastRelayChange(gate, 'relay_changed', {
          relays: [unconfirmedRelay.relay],
          cause: 'APP_INTERACTION',
          ...(unconfirmedRelay.on ? { recordCause: 'APP_INTERACTION' } : {}),
        });
      }
      return { ok: true };
    } finally {
      donePostJob();
    }
  }

  return {
    beginLocalSync,
    heartbeatLocalSync,
    completeLocalSync,
    completeLocalRelay,
    abortLocalSync,
  };
}
