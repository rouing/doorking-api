/**
 * @module web/jobs/pull-send
 *
 * Gate pulls, sends, verification, round-trip recording, and job progress reporting.
 */
import crypto from 'node:crypto';
import * as dk from '../../index.ts';
import {
  clearBoardWaitingForUser,
  getActiveGateOperation,
  getUnresolvedGateTransmission,
  loadOperationFiles,
  markTransmitUnknown,
  settleVerifyMismatch,
  type CloudOperationRecord,
} from '../../src/cloud-operations.ts';
import {
  BRIDGE_PULL_UNSAFE,
  BRIDGE_TRIGGER_MODE,
  scanBridgeImageForTrigger,
} from '../../src/transports/bridge-stream.ts';
import type { RecordChange } from '../../src/audit.ts';
import type { VerifyCloudSendResult } from '../../src/cloud-codec.ts';
import type { CloudConflictItem } from '../../src/types.ts';
import {
  WRITES_1812_DISABLED,
  type Gate,
  type JobInfo,
  type JobState,
  type LocalSyncPhase,
  type PhoneQueueHold,
  type PullSteps,
} from '../context.ts';
import { logger } from '../../src/logging.ts';
import type { AccountHold, LockManager } from './lock-manager.ts';
import type { JobsDeps, TransfersCore } from './transfers-core.ts';
import {
  MEMORY_CHIPS_FIELD,
  OUT_OF_BAND_NOTICE,
  SEND_PREVIEW_CHANGED_CODE,
  SEND_PREVIEW_CHANGED_MESSAGE,
  collectSendDormancyNotes,
  computeSendDiffHash,
  namesInWireShape,
  normalizeSessionConfig,
  sendBlockersText,
  stampsDiffer,
  type PreparedSend,
} from './helpers.ts';

export function createPullSend(deps: JobsDeps, connections: LockManager, core: TransfersCore) {
  const {
    applyAreaCodeSetting,
    areaCodesFallback,
    asGate,
    baseCapsOf,
    capsOf,
    defaults,
    gateAlert,
    logged,
    notifyResidentCodeChanged,
    prefsOf,
    queueSnapshots,
    serial,
    store,
    workingBuffers,
  } = deps;
  const { transportFor } = deps;
  const { accountBusyLocal, isStopping, jobs, lockKeyOf } = connections;
  const { bridgeOffline, sessionRequest, startJob } = core;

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
  async function finishAdding(
    gate: Gate,
    job: JobState,
    pullErr: Error | null,
    log: (line: string) => void,
  ): Promise<boolean> {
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
      logger('gates')
        .error`Cleanup after a failed add of ${gate.phoneNumber}: ${(err as Error).message}`;
    }
    logger('gates').warn`${gate.actor} could not add gate ${gate.phoneNumber}: ${job.error}`;
    return false;
  }
  /**
   * Picks the canonical cache files for `systemFamily` from `files`, or `null` when any required file is missing.
   *
   * @param systemFamily - Hardware family (`'series30'` or `'series1812'`).
   * @param files - Map of board filenames to binary buffers.
   * @returns `dk.BoardFiles | null` result.
   */
  const pickFamilyFiles = (
    systemFamily: dk.SystemFamily,
    files: dk.BoardFiles,
  ): dk.BoardFiles | null => {
    const adapter = dk.getFamilyAdapter(systemFamily);
    const picked: dk.BoardFiles = {};
    for (const file of adapter.cacheFiles) {
      const buf = files[file];
      if (!Buffer.isBuffer(buf)) return null;
      picked[file] = buf;
    }
    return picked;
  };
  /**
   * Runs the round-trip and rebuild checks on a pull (gate-state.ts; files: the pull, else the gate's stored files) and
   * records them. masterCode: the one the pull used (a gate being added, or a new master code, isn't saved yet), else
   * the saved one. Returns a line for the job log.
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @param files - The pull (`BoardFiles`), else (`undefined`) the gate's stored base files.
   * @param mode - The pull's area-code mode (see `pulledMode`); the stored base is read with its own.
   * @param [masterCode] - Master code used by the pull (needed when adding a gate or testing a new code).
   * @param [systemFamily] - Explicit hardware family (resolved via `getGateFamily` when omitted).
   * @returns Promise resolving to `string`.
   */
  async function recordGateState(
    phone: string,
    files: dk.BoardFiles | null | undefined,
    mode: dk.AreaCodeMode | null,
    masterCode?: string,
    systemFamily?: dk.SystemFamily,
    tx?: dk.Store,
  ): Promise<string> {
    const db = tx ?? store;
    const family: dk.SystemFamily = systemFamily ?? (await dk.getGateFamily(db, phone));
    const adapter = dk.getFamilyAdapter(family);
    const normalized =
      files === undefined ? await dk.readBaseFiles(db, phone) : files && { files, mode };
    if (!normalized) return 'Round-trip check skipped: the pull is missing a file';
    const prefs = tx ? await dk.getPrefs(tx, phone) : await prefsOf(phone);
    const code = masterCode ?? (await dk.getGate(db, phone))?.masterCode;
    const opts = {
      areaCodeSlots: dk.areaCodeLimit(
        (prefs.gateConfig || {}).areaCodes || areaCodesFallback({ systemFamily: family }),
      ),
      masterCode: code,
    };
    const check = adapter.directory.checkRoundTrip(normalized.files, normalized.mode, opts);
    const rebuild = adapter.directory.checkRebuild(normalized.files, normalized.mode, opts);
    await dk.recordPullCheck(db, phone, new Date(), check, rebuild);
    const line =
      (check.ok
        ? 'Round-trip check passed: the files rebuild byte for byte from their values'
        : `Round-trip check FAILED (editing stays locked): ${JSON.stringify(check.problems).slice(0, 500)}`) +
      (rebuild.ok
        ? '; rebuild from values alone passed'
        : `; rebuild from values alone differs: ${JSON.stringify(rebuild.problems).slice(0, 500)}`);
    logger('gate').info`Gate ${phone}: ${line}`;
    return line;
  }
  /**
   * The area-code mode of a pulled image (gate-cache.ts pulledAreaCodeMode), worked out once per pull before it is
   * stored. sent: on the check pull of a send, the mode that was sent, whether the check verified and the uploaded
   * phone.bin. The gate's effective area-code setting decides where nothing else does.
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @param files - The pulled files.
   * @param [sent] - The send this pull checks.
   * @returns Promise resolving to the mode (`null` on a family without area-code modes).
   */
  async function pulledMode(
    phone: string,
    files: dk.BoardFiles,
    sent?: { mode: dk.AreaCodeMode | null; verified: boolean; phone?: Buffer },
    tx?: dk.Store,
  ): Promise<dk.AreaCodeMode | null> {
    const db = tx ?? store;
    const prefs = tx ? await dk.getPrefs(tx, phone) : await prefsOf(phone);
    const configured = dk.areaCodeLimit(
      (prefs.gateConfig || {}).areaCodes ||
        areaCodesFallback({ systemFamily: await dk.getGateFamily(db, phone) }),
    );
    return dk.pulledAreaCodeMode(db, phone, files, { sent, configured });
  }
  /**
   * History entry for a send started with forceOverwrite. The override acts only where this server or the browser
   * checks the board's download stamps (direct links and Web Serial); elsewhere the entry says it had no effect.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param [tag] - Connection label of a Web Serial send (localSyncTag).
   */
  async function recordForceOverwrite(gate: Gate, tag = ''): Promise<void> {
    const checked =
      capsOf(gate).supportsDownloadStamps &&
      (dk.isDirectConnType(gate.connType) || dk.isClientConnType(gate.connType));
    const summary = checked
      ? `Overwrite chosen${tag}: the send skips the check for changes made from another PC`
      : `Overwrite chosen${tag}: no effect on this connection type`;
    await dk
      .addEvent(store, gate.phoneNumber, {
        user: gate.actor,
        action: 'send',
        what: 'send',
        summary,
        forceOverwrite: true,
      })
      .catch(logged('server', 'History not saved'));
  }
  const plural = (count: number) => (count === 1 ? '' : 's');
  const droppedChanges = ({ count }: NonNullable<dk.PullResult['dropped']>) =>
    count
      ? `Your ${count} unsent change${count === 1 ? ' was' : 's were'} dropped`
      : 'None of your unsent changes to residents, cards or settings were lost';
  const droppedLine = (dropped: NonNullable<dk.PullResult['dropped']>) =>
    `${droppedChanges(dropped)} and the working copy now matches the gate: ${dropped.reason}`;
  /**
   * Job log lines for what a residents pull did to the working copy (gate-cache.ts applyPull).
   *
   * @param result - Verified operation result.
   * @returns `string[]` result.
   */
  function pullLines(result: dk.PullResult): string[] {
    if (result.outcome === 'new') return ['Working copy made from this pull'];
    if (result.outcome === 'unchanged') return ['The gate holds the same data as before'];
    if (result.outcome === 'refreshed')
      return ['Working copy updated from this pull (it had no unsent changes)'];
    if (result.outcome === 'held')
      return ['Check pull held: base, working copy, and concurrent edits were left unchanged'];
    if (result.outcome === 'dropped' && result.dropped) return [droppedLine(result.dropped)];
    return [
      `Working copy updated from this pull: ${result.fromGate} change${plural(result.fromGate)} from the gate taken, ${result.kept} unsent change${plural(result.kept)} kept on top`,
      ...(result.conflicts.length
        ? [
            `${result.conflicts.length} conflict${plural(result.conflicts.length)} to decide before sending (changed differently at the gate and here): ${result.conflicts
              .map((conflict) => conflict.label)
              .join('; ')}`,
          ]
        : []),
      ...result.notKept.map(
        (skipped) =>
          `Couldn't keep your change to ${skipped.label} (${skipped.error}); the gate's value is used`,
      ),
    ];
  }
  /**
   * Applies a residents pull to the working copy (no edit is saved meanwhile) and logs what happened. When the pull
   * replaces a base whose download stamps differ, a notice goes to the job log and History (nothing else changes).
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param files - Map of board filenames to binary buffers.
   * @param mode - The pull's area-code mode (see `pulledMode`).
   * @param log - Callback receiving progress or diagnostic messages.
   * @param [options] - outOfBandNotice: false for the check pull of a send, whose stamps that send wrote; sent: what
   * that send uploaded (see `dk.applyPull`).
   */
  async function writePullSideEffects(
    gate: Gate,
    files: dk.BoardFiles,
    mode: dk.AreaCodeMode | null,
    programmedElsewhere: boolean,
    log: (line: string) => void,
  ): Promise<void> {
    if (programmedElsewhere) {
      log(OUT_OF_BAND_NOTICE);
      await dk
        .addEvent(store, gate.phoneNumber, {
          user: gate.actor,
          action: 'pull',
          what: 'residents',
          summary: OUT_OF_BAND_NOTICE,
        })
        .catch(logged('server', 'History not saved'));
    }
    const check = dk.profileCheck(gate, files['names.bin']);
    if (check.state === 'mismatch' && check.chip !== null) {
      const notice = dk.profileMismatchNotice(
        gate,
        check.chip,
        MEMORY_CHIPS_FIELD.type.decode(Buffer.of(check.chip)),
      );
      log(notice);
      await dk
        .addEvent(store, gate.phoneNumber, {
          user: gate.actor,
          action: 'pull',
          what: 'residents',
          summary: notice,
        })
        .catch(logged('server', 'History not saved'));
    }
    const familyFiles = pickFamilyFiles(gate.systemFamily, files);
    if (familyFiles) {
      await dk
        .archivePull(store, gate.phoneNumber, familyFiles, {
          actor: gate.actor,
          systemFamily: gate.systemFamily,
          mode,
        })
        .catch(logged('gate', 'Pull archive failed'));
    }
  }
  async function applyResidentsPullLocked(
    hold: PhoneQueueHold,
    gate: Gate,
    files: dk.BoardFiles,
    mode: dk.AreaCodeMode | null,
    log: (line: string) => void,
    {
      outOfBandNotice = true,
      sent,
      tx,
      afterCommit,
      clearBoardWaitingOperationId,
    }: {
      outOfBandNotice?: boolean;
      sent?: dk.SentCopy;
      tx?: dk.Store;
      afterCommit?: (() => Promise<void>)[];
      clearBoardWaitingOperationId?: string;
    } = {},
  ): Promise<dk.PullResult & { status: dk.CacheStatus }> {
    if (hold.phone !== gate.phoneNumber) {
      throw new Error('Phone queue hold does not match gate phone number');
    }
    if (!tx && clearBoardWaitingOperationId) {
      const committedCallbacks: (() => Promise<void>)[] = [];
      const result = await dk.transaction(store, async (innerTx) => {
        const res = await applyResidentsPullLocked(hold, gate, files, mode, log, {
          outOfBandNotice,
          sent,
          tx: innerTx,
          afterCommit: committedCallbacks,
        });
        await clearBoardWaitingForUser(innerTx, clearBoardWaitingOperationId);
        return res;
      });
      for (const cb of committedCallbacks) await cb();
      return result;
    }
    const db = tx ?? store;
    const checkStamps = outOfBandNotice && capsOf(gate).supportsDownloadStamps;
    const before = checkStamps
      ? await dk.readBaseFile(
          db,
          gate.phoneNumber,
          'names.bin',
          dk.getFamilyAdapter(gate.systemFamily),
        )
      : null;
    const result = await dk.applyPull(db, gate.phoneNumber, files, mode, undefined, sent);
    const programmedElsewhere = before !== null && stampsDiffer(before, files['names.bin']);
    for (const line of pullLines(result)) log(line);
    const runSideEffects = () => writePullSideEffects(gate, files, mode, programmedElsewhere, log);
    if (afterCommit) afterCommit.push(runSideEffects);
    else await runSideEffects();
    return result;
  }
  function applyResidentsPull(
    gate: Gate,
    files: dk.BoardFiles,
    mode: dk.AreaCodeMode | null,
    log: (line: string) => void,
    options: {
      outOfBandNotice?: boolean;
      sent?: dk.SentCopy;
      clearBoardWaitingOperationId?: string;
    } = {},
  ): Promise<dk.PullResult & { status: dk.CacheStatus }> {
    return serial(gate.phoneNumber, (hold) =>
      applyResidentsPullLocked(hold, gate, files, mode, log, options),
    );
  }
  /**
   * Applies the check pull of a send that did not verify (see `applyResidentsPull` with `sent`) and returns the send's
   * error. When the pull dropped the unsent changes (a layout change, or a pull whose round-trip check failed), the
   * error says so, and a working copy left in another area-code mode than the gate's Area codes setting is converted to
   * it again, as saving that setting does, so the conversion is unsent once more (not while editing is locked). A
   * History entry records a drop that lost a change or left the setting converted again or to be saved again. Nothing
   * here throws past the error it returns, except the pull itself.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param files - The check pull.
   * @param mode - Its area-code mode (see `pulledMode`).
   * @param sent - What the send uploaded (`prepareSend`'s `storedFiles` and `mode`).
   * @param differentBlocks - The blocks the check found different.
   * @param log - Callback receiving progress or diagnostic messages.
   * @returns Promise resolving to the send's error text.
   */
  async function applyFailedCheckPull(
    gate: Gate,
    files: dk.BoardFiles,
    mode: dk.AreaCodeMode | null,
    sent: Pick<PreparedSend, 'storedFiles' | 'mode' | 'maskedRelays'>,
    differentBlocks: Awaited<ReturnType<typeof dk.verifySend>>['differentBlocks'],
    log: (line: string) => void,
  ): Promise<string> {
    const head = `Check pull differs from what was sent: ${JSON.stringify(differentBlocks)}.`;
    const result = await applyResidentsPull(gate, files, mode, log, {
      outOfBandNotice: false,
      sent: {
        files: sent.storedFiles,
        mode: sent.mode,
        verified: false,
        ...(sent.maskedRelays?.length && { maskedRelays: sent.maskedRelays }),
      },
    });
    if (result.outcome !== 'dropped' || !result.dropped)
      return `${head} What the gate doesn't hold is still unsent.`;
    const dropped = result.dropped;
    let named = '';
    let converted = false;
    let refusal = '';
    if (capsOf(gate).supportsAreaCodes) {
      try {
        // The gate's queue, as PUT prefs runs the conversion; no task in it waits for this job.
        converted = await serial(gate.phoneNumber, async () => {
          // A pull that failed its round-trip check locks editing: nothing can be saved, this conversion neither.
          if ((await dk.loadWorkingState(store, gate.phoneNumber))?.baseOk === false) return false;
          const setting =
            String((await prefsOf(gate.phoneNumber)).gateConfig?.areaCodes ?? '').trim() ||
            areaCodesFallback(gate);
          named = setting && ` (${setting})`;
          const work = await workingBuffers(gate.phoneNumber);
          if (
            !work ||
            dk.namesLayout(work.names, work.areaCodeMode).areaCodeMode === dk.areaCodeLimit(setting)
          )
            return false;
          await applyAreaCodeSetting(gate.phoneNumber, setting);
          return true;
        });
      } catch (err) {
        refusal = (err as Error).message;
      }
    }
    if (converted)
      log(
        `Working copy converted to the Area codes setting${named} again; the conversion is unsent`,
      );
    if (refusal)
      log(`Couldn't convert the working copy to the Area codes setting${named} again: ${refusal}`);
    const outcome = converted
      ? `${droppedChanges(dropped)}: ${dropped.reason}. The working copy now matches the gate except for the Area codes setting${named}, which was converted again and is unsent.`
      : `${droppedLine(dropped)}.${
          refusal
            ? ` The Area codes setting${named} no longer matches the gate's files and must be saved again. ${refusal.replace(/\.?$/, '.')}`
            : ''
        }`;
    if (dropped.count || converted || refusal) {
      await dk
        .addEvent(store, gate.phoneNumber, {
          user: gate.actor,
          action: 'send',
          what: 'send',
          summary: `Check after the send failed. ${outcome}`,
        })
        .catch(logged('server', 'History not saved'));
    }
    return `${head} ${outcome}`;
  }

  /** Merges pulled transaction bytes into `tx_history`, runs repeated-denied alerting, and logs summary lines. */
  async function handleTransactionsPulled(
    gate: Gate,
    buf: Buffer,
    log: (line: string) => void,
    {
      incremental = false,
      prevMarker = null,
    }: { incremental?: boolean; prevMarker?: string | null } = {},
  ): Promise<{ added: number; kept: number; gap: boolean }> {
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const nextMarker = adapter.transactions.buildTxMarker(buf, prevMarker);
    const merged = await dk.mergeTransactions(store, gate.phoneNumber, buf, new Date(), {
      incremental,
      nextMarker,
      systemFamily: gate.systemFamily,
    });
    if (incremental && !merged.added) log('No new events since the last pull');
    log(
      `Transaction history: ${merged.added} new event${merged.added === 1 ? '' : 's'}, ${merged.kept} already saved`,
    );
    if (merged.gap)
      log(
        "No overlap with the saved history: events may be missing since the last pull, or the gate's buffer was cleared",
      );
    try {
      const alertSettings = dk.normalizeGateAlertSettings((await prefsOf(gate.phoneNumber)).alerts);
      const rule = alertSettings.repeatedDenied;
      if (rule.enabled) {
        const metaKey = `alert:denied:${dk.phoneDigits(gate.phoneNumber)}`;
        const storedTs = await dk.getMeta(store, metaKey);
        const now = Date.now();
        const afterTs =
          storedTs !== null && Number.isFinite(Number(storedTs))
            ? Number(storedTs)
            : now - rule.windowMinutes * 60_000;
        if (storedTs === null) {
          await dk.setMeta(store, metaKey, String(afterTs));
        }
        const { records } = await dk.readTransactionPage(store, gate.phoneNumber, {
          limit: 500,
          systemFamily: gate.systemFamily,
        });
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
      logger('gate')
        .warn`Gate ${gate.phoneNumber}: repeated-denied check failed: ${(err as Error).message}`;
    }
    return merged;
  }

  /** Best-effort post-verify archive and resident entry-code change notifications. */
  async function finalizeVerifiedEffects(
    gate: Gate,
    files: dk.BoardFiles,
    mode: dk.AreaCodeMode | null,
    storedFiles: dk.BoardFiles,
    sentMode: dk.AreaCodeMode | null,
    beforeCache: Awaited<ReturnType<typeof dk.readCacheFiles>> | null,
    later: (dk.PullResult & { status: dk.CacheStatus }) | null,
    log: (line: string) => void,
  ): Promise<void> {
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const familyFiles = pickFamilyFiles(gate.systemFamily, files);
    if (familyFiles) {
      await dk
        .archivePull(store, gate.phoneNumber, familyFiles, {
          actor: gate.actor,
          systemFamily: gate.systemFamily,
          mode,
        })
        .catch(logged('gate', 'Pull archive failed'));
    }
    // Notify any portal-enabled resident whose entryCode changed in this send (Push hides the digits).
    const afterFiles = beforeCache ? pickFamilyFiles(gate.systemFamily, storedFiles) : null;
    if (beforeCache && afterFiles) {
      try {
        const beforeFiles = dk.extractFiles(adapter, beforeCache, 'base');
        const beforeState = adapter.directory.decodeWorking(
          beforeFiles,
          dk.extractMode(adapter, beforeCache, 'base'),
        );
        const afterState = adapter.directory.decodeWorking(afterFiles, sentMode);
        const prevCodes = new Map(
          beforeState.residents.map((r) => [dk.noteKey(r.directoryCode), r.entryCode]),
        );
        for (const r of afterState.residents) {
          const key = dk.noteKey(r.directoryCode);
          if (r.entryCode !== (prevCodes.get(key) || '')) {
            await notifyResidentCodeChanged(gate.phoneNumber, r.directoryCode, {
              synced: true,
              verifiedEntryCode: r.entryCode,
            });
          }
        }
      } catch (err) {
        logger('gate').warn`Resident code-change notice skipped: ${(err as Error).message}`;
      }
    }
    const lines = later
      ? [
          'Check passed: the gate holds what was sent. Changes saved while sending:',
          ...pullLines(later),
        ]
      : ['Check passed: the gate holds the working copy, which now matches the gate.'];
    for (const line of lines) log(line);
    if (later?.outcome === 'dropped' && later.dropped?.count) {
      await dk
        .addEvent(store, gate.phoneNumber, {
          user: gate.actor,
          action: 'send',
          what: 'send',
          summary: `Check after the send passed. ${droppedLine(later.dropped)}.`,
        })
        .catch(logged('server', 'History not saved'));
    }
  }

  /**
   * Commits a verified send check-pull: updates base/working copy, archives pull, marks rerolls synced, and notifies code
   * changes. mode: the check pull's area-code mode; storedFiles and sentMode: the working copy that was sent. A pull
   * that drops edits saved during the send (it failed its round-trip check) is recorded in History when one was lost.
   */
  async function handleSendVerified(
    gate: Gate,
    files: dk.BoardFiles,
    mode: dk.AreaCodeMode | null,
    storedFiles: dk.BoardFiles,
    sentMode: dk.AreaCodeMode | null,
    cutoff: Date,
    log: (line: string) => void,
    maskedRelays?: readonly dk.TrackerMaskedRelay[],
  ): Promise<(dk.PullResult & { status: dk.CacheStatus }) | null> {
    const beforeCache = await dk.readCacheFiles(store, gate.phoneNumber).catch(() => null);
    const later = await serial(gate.phoneNumber, () =>
      dk.acceptSentPull(
        store,
        gate.phoneNumber,
        files,
        mode,
        storedFiles,
        sentMode,
        maskedRelays?.length ? { maskedRelays } : undefined,
      ),
    );
    await dk
      .markRerollsSynced(store, gate.phoneNumber, cutoff)
      .catch(logged('gate', 'Could not mark rerolls synced'));
    await finalizeVerifiedEffects(
      gate,
      files,
      mode,
      storedFiles,
      sentMode,
      beforeCache,
      later,
      log,
    );
    return later;
  }

  /**
   * Unified residents-pull settlement path for SOAP pulls, Web Serial pulls, and `verifying` recovery.
   * Always checks `getActiveGateOperation` regardless of `gate.dkCloudEnabled` when no explicit
   * operation is supplied: refuses active operations with `409 CLOUD_OPERATION_ACTIVE`, settles
   * `transmit_unknown` (or explicit `verifying`), and fails with `CLOUD_PARTIAL_APPLY` (`retry`) on mismatch.
   */
  async function settleResidentsPull(
    gate: Gate,
    files: dk.BoardFiles,
    log: (line: string) => void,
    options: {
      operation?: CloudOperationRecord;
      expectedStatus?: 'verifying' | 'transmit_unknown' | 'verify_mismatch';
      transmitWarning?: string;
      deferMismatchError?: boolean;
      takeOverUnknown?: boolean;
      precomputedVerify?: VerifyCloudSendResult;
      precomputedWorkingFiles?: dk.BoardFiles;
    } = {},
  ): Promise<
    | {
        kind: 'settled';
        ok: true;
        resolvedMode: dk.AreaCodeMode;
        trackerUnproven?: boolean;
      }
    | {
        kind: 'settled';
        ok: false;
        resolvedMode: dk.AreaCodeMode;
        reason?: string;
        conflicts: CloudConflictItem[];
      }
    | {
        kind: 'normal';
        mode: dk.AreaCodeMode | null;
        result: dk.PullResult & { status: dk.CacheStatus };
      }
  > {
    let operation = options.operation ?? null;
    let expectedStatus = options.expectedStatus;
    if (!operation) {
      const activeOp = await getActiveGateOperation(store, gate.phoneNumber);
      if (activeOp && activeOp.status !== 'transmit_unknown') {
        throw dk.httpError(
          'A DK Cloud send is currently active on this gate. Wait for it to finish before pulling residents.',
          409,
          'CLOUD_OPERATION_ACTIVE',
        );
      }
      if (activeOp?.status === 'transmit_unknown') {
        operation = activeOp;
        expectedStatus = 'transmit_unknown';
      }
    }
    let precomputedVerify = options.precomputedVerify;
    let precomputedWorkingFiles = options.precomputedWorkingFiles;
    let clearWaitingOpId: string | undefined;
    if (!operation && gate.dkCloudEntrySystemId) {
      const unresolved = await getUnresolvedGateTransmission(
        store,
        gate.phoneNumber,
        gate.dkCloudEntrySystemId,
      );
      const waitingForUser = unresolved?.errorDetail?.boardWaitingForUser === true;
      const isAcceptedTrackerMismatch =
        unresolved?.errorDetail?.reason === 'tracker_transmit_unproven';
      if (
        unresolved?.status === 'verify_mismatch' &&
        (waitingForUser || !isAcceptedTrackerMismatch)
      ) {
        const adapter = dk.getFamilyAdapter(gate.systemFamily);
        const [frozenWorkingFiles, prefs] = await Promise.all([
          isAcceptedTrackerMismatch
            ? Promise.resolve(null)
            : loadOperationFiles(store, unresolved.operationId, 'working'),
          prefsOf(gate.phoneNumber),
        ]);
        const areaCodeSlots = dk.areaCodeLimit(
          (prefs.gateConfig || {}).areaCodes || areaCodesFallback(gate),
        );
        const currentBase =
          waitingForUser && !options.takeOverUnknown
            ? await dk.readBaseFiles(store, gate.phoneNumber)
            : null;
        const boardMatch = dk.classifyPulledBoard({
          pulledFiles: files,
          workingFiles: isAcceptedTrackerMismatch ? null : frozenWorkingFiles,
          workingMode: isAcceptedTrackerMismatch ? null : unresolved.workingMode,
          currentBaseFiles: currentBase?.files ?? null,
          currentBaseMode: currentBase?.mode ?? null,
          decodeWorking: (pulled, mode) => adapter.directory.decodeWorking(pulled, mode),
          modeEvidence: (pulled) => adapter.directory.modeEvidence?.(pulled) ?? null,
          checkRoundTrip: (pulled, mode) =>
            adapter.directory.checkRoundTrip(pulled, mode, {
              areaCodeSlots,
              masterCode: gate.masterCode,
            }),
        });
        if (boardMatch.kind === 'matches_working' && frozenWorkingFiles) {
          operation = unresolved;
          expectedStatus = 'verify_mismatch';
          precomputedVerify = boardMatch.verify;
          precomputedWorkingFiles = frozenWorkingFiles;
        } else if (waitingForUser && !options.takeOverUnknown) {
          if (boardMatch.kind === 'matches_current_base') {
            const mode = await pulledMode(gate.phoneNumber, files);
            log('Scheduled pull matched the current base; leaving waiting changes untouched.');
            return {
              kind: 'normal',
              mode,
              result: {
                outcome: 'unchanged',
                kept: 0,
                fromGate: 0,
                conflicts: [],
                notKept: [],
                status: await dk.cacheStatus(store, gate.phoneNumber),
              },
            };
          }
          log('Check pull held: base, working copy, and concurrent edits were left unchanged');
          throw new dk.DkCloudOperationError(
            'CLOUD_PARTIAL_APPLY',
            'Check pull held because the gate holds changes waiting for manual review. Base, working copy, and concurrent edits were left unchanged.',
            {
              recovery: 'check_pull',
              conflicts: boardMatch.kind === 'third_state' ? boardMatch.conflicts : [],
              operationId: unresolved.operationId,
            },
          );
        } else if (waitingForUser) {
          clearWaitingOpId = unresolved.operationId;
        }
      }
    }
    if (!operation) {
      const mode = await pulledMode(gate.phoneNumber, files);
      log(
        await recordGateState(
          gate.phoneNumber,
          pickFamilyFiles(gate.systemFamily, files),
          mode,
          gate.masterCode,
          gate.systemFamily,
        ),
      );
      const result = await applyResidentsPull(
        gate,
        files,
        mode,
        log,
        clearWaitingOpId ? { clearBoardWaitingOperationId: clearWaitingOpId } : {},
      );
      return { kind: 'normal', mode, result };
    }
    const targetOp = operation;
    const targetStatus =
      expectedStatus ?? (targetOp.status === 'verifying' ? 'verifying' : 'transmit_unknown');
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const prefs = await prefsOf(gate.phoneNumber);
    const beforeCache = await dk.readCacheFiles(store, gate.phoneNumber).catch(() => null);
    const settled = await serial(gate.phoneNumber, () =>
      dk.settleCloudVerification({
        store,
        operation: targetOp,
        expectedStatus: targetStatus,
        pulledFiles: files,
        ...(precomputedVerify && { precomputedVerify }),
        ...(precomputedWorkingFiles && { precomputedWorkingFiles }),
        decodeWorking: (pulled, mode) => adapter.directory.decodeWorking(pulled, mode),
        modeEvidence: (pulled) => adapter.directory.modeEvidence?.(pulled) ?? null,
        checkRoundTrip: (pulled, mode) =>
          adapter.directory.checkRoundTrip(pulled, mode, {
            areaCodeSlots: dk.areaCodeLimit(
              (prefs.gateConfig || {}).areaCodes || areaCodesFallback(gate),
            ),
            masterCode: gate.masterCode,
          }),
        onVerified: async (tx, resolvedMode, frozenWorkingFiles, frozenWorkingMode) => {
          const accepted = await dk.acceptSentPull(
            tx,
            targetOp.phone,
            files,
            resolvedMode,
            frozenWorkingFiles,
            frozenWorkingMode,
            targetOp.maskedRelays.length ? { maskedRelays: targetOp.maskedRelays } : undefined,
          );
          await dk.markRerollsSynced(tx, targetOp.phone, targetOp.preparedAt);
          return accepted;
        },
        onHold: async (tx, resolvedMode) => {
          await dk.applyPull(tx, targetOp.phone, files, resolvedMode, undefined, undefined, {
            hold: true,
          });
        },
      }),
    );
    if (!settled.ok && options.takeOverUnknown && targetStatus === 'transmit_unknown') {
      const mode = await pulledMode(gate.phoneNumber, files);
      log(
        await recordGateState(
          gate.phoneNumber,
          pickFamilyFiles(gate.systemFamily, files),
          mode,
          gate.masterCode,
          gate.systemFamily,
        ),
      );
      log('Taking over pulled board from the previous unclear send as the new base');
      const result = await applyResidentsPull(gate, files, mode, log, {
        clearBoardWaitingOperationId: targetOp.operationId,
      });
      return { kind: 'normal', mode, result };
    }
    log(
      await recordGateState(
        gate.phoneNumber,
        pickFamilyFiles(gate.systemFamily, files),
        settled.resolvedMode,
        gate.masterCode,
        gate.systemFamily,
      ),
    );
    if (settled.ok) {
      await finalizeVerifiedEffects(
        gate,
        files,
        settled.resolvedMode,
        settled.frozenWorkingFiles,
        settled.frozenWorkingMode,
        beforeCache,
        settled.later,
        log,
      );
      if (settled.trackerUnproven) {
        log('Board data matched, but Tracker settings were not confirmed sent');
        if (options.deferMismatchError) {
          return {
            kind: 'settled',
            ok: true,
            resolvedMode: settled.resolvedMode,
            trackerUnproven: true,
          };
        }
        throw new dk.DkCloudOperationError(
          'CLOUD_PARTIAL_APPLY',
          options.transmitWarning
            ? `${options.transmitWarning} Board data matched, but we could not confirm whether the Tracker settings were sent. Check the gate in DK Cloud or pull residents again later.`
            : 'Board data matched, but we could not confirm whether DK Cloud finished sending the Tracker settings. Check the gate in DK Cloud or send again.',
          {
            recovery: options.transmitWarning ? 'check_pull' : 'retry',
            operationId: targetOp.operationId,
          },
        );
      }
      return { kind: 'settled', ok: true, resolvedMode: settled.resolvedMode };
    }
    log('Check pull held: base, working copy, and concurrent edits were left unchanged');
    if (options.deferMismatchError) {
      return {
        kind: 'settled',
        ok: false,
        resolvedMode: settled.resolvedMode,
        reason: settled.reason,
        conflicts: settled.conflicts,
      };
    }
    throw new dk.DkCloudOperationError(
      'CLOUD_PARTIAL_APPLY',
      options.transmitWarning
        ? `${options.transmitWarning} The gate did not match the prepared changes. Check the gate or pull residents again later.`
        : 'Check pull did not match the prepared DK Cloud send. Base, working copy, and concurrent edits were left unchanged.',
      {
        recovery: options.transmitWarning ? 'check_pull' : 'retry',
        conflicts: settled.conflicts,
        operationId: targetOp.operationId,
      },
    );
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
  function startPull(
    gate: Gate,
    what: dk.PullKind,
    claim: AccountHold,
    info: JobInfo = {},
    steps: PullSteps = {},
  ): Promise<JobState> {
    const { prepare, afterPull } = steps;
    const pulled = (job: JobState) => {
      if (what === 'transactions' && job.state === 'done' && !isStopping())
        void queueSnapshots(gate.phoneNumber, gate.dir);
      return job;
    };
    const makeRequest = async () => {
      if (
        what === 'residents' &&
        !info.adding &&
        gate.connType === 'serial_bridge' &&
        BRIDGE_TRIGGER_MODE === 'stream'
      ) {
        const base = await dk.readBaseFiles(store, gate.phoneNumber);
        if (base?.files['names.bin'] && base.files['phone.bin'] && base.files['cards.bin']) {
          const image = dk.packFullHttpBin(
            base.files as { 'names.bin': Buffer; 'phone.bin': Buffer; 'cards.bin': Buffer },
          );
          if (scanBridgeImageForTrigger(image, 'stream')) {
            throw dk.httpError(BRIDGE_PULL_UNSAFE, 409);
          }
        }
      }
      await prepare?.();
      return sessionRequest(gate, what);
    };
    return startJob(
      gate,
      what,
      claim,
      makeRequest,
      async (log, request, owner) => {
        const incremental = what === 'transactions' && capsOf(gate).incrementalTransactions;
        const prevMarker = incremental ? await dk.txLastMarker(store, gate.phoneNumber) : null;
        await owner.confirm();
        const { files, boardInfo } = await transportFor(gate).pull(what, request, {
          onStatus: log,
          transactionBytes: prevMarker ?? undefined,
          signal: owner.signal,
        });
        await owner.confirm();
        if (boardInfo) await dk.setGateBoardInfo(store, gate.phoneNumber, boardInfo);
        for (const [name, data] of Object.entries(files))
          log(`Read ${name} (${data.length} bytes)`);
        await afterPull?.(log);
        if (files['rcv_out.bin'] !== undefined) {
          await handleTransactionsPulled(gate, files['rcv_out.bin'], log, {
            incremental,
            prevMarker,
          });
        }
        if (what === 'residents') {
          if (!info.adding) {
            await settleResidentsPull(gate, files, log, { takeOverUnknown: !info.scheduled });
          } else {
            const mode = await pulledMode(gate.phoneNumber, files);
            log(
              await recordGateState(
                gate.phoneNumber,
                pickFamilyFiles(gate.systemFamily, files),
                mode,
                gate.masterCode,
                gate.systemFamily,
              ),
            );
            await applyResidentsPull(gate, files, mode, log);
          }
        }
      },
      info,
    ).then(pulled);
  }
  /**
   * Everything a send needs from the working copy; throws (409) when it can't be sent, also while an unsent change
   * or the gate configuration needs what the gate's board profile removes (sendBlockers: the record rows, then
   * Anti-Pass Back, Tracker and the working copy's area-code mode), unless only a preview is asked for.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param [opts] - preview: report sendBlockers instead of refusing.
   * @returns Promise resolving to `PreparedSend`.
   */
  async function prepareGateSend(
    gate: Gate,
    { preview = false, expectedDiffHash }: { preview?: boolean; expectedDiffHash?: string } = {},
  ): Promise<PreparedSend> {
    // Order: account claim (when held) -> serial(phone) -> REPEATABLE READ READ ONLY snapshot (no row locks, no network calls).
    // All reads (gate row, prefs, pending cloud state, board files, change list) share one committed revision.
    return serial(gate.phoneNumber, () =>
      dk.transaction(
        store,
        async (tx) => {
          const preparedAt = new Date();
          const freshGate = await dk.getGate(tx, gate.phoneNumber);
          if (!freshGate) throw dk.httpError('Gate not found', 404);
          const liveGate = asGate(freshGate, gate.role, gate.actor);
          const adapter = dk.getFamilyAdapter(liveGate.systemFamily);
          const triad = adapter.layout === 'series30-triad';
          const caps = capsOf(liveGate);
          const transport = dk.isClientConnType(liveGate.connType) ? null : transportFor(liveGate);
          const prefs = await dk.getPrefs(tx, liveGate.phoneNumber);
          const sessionConfig = normalizeSessionConfig(liveGate, prefs, defaults, caps);
          const prepared: dk.TransportSendPlan = transport?.planSend
            ? await transport.planSend({
                store: tx,
                phone: liveGate.phoneNumber,
                caps,
                prefs,
                preview,
                prepareSend: dk.prepareSend,
                decodeWorking: (files, mode) => adapter.directory.decodeWorking(files, mode),
                preparedAt,
              })
            : {
                ...(await dk.prepareSend(tx, liveGate.phoneNumber)),
                sendBlockers: [],
                preparedAt,
              };
          const { storedFiles, storedBaseFiles, mode, baseMode } = prepared;
          const workingBufs = triad ? dk.toBoardBuffers(storedFiles, mode) : null;
          dk.refuseDuplicates(adapter, storedFiles, mode);
          const namesBuf = storedFiles['names.bin'];
          const baseNamesBuf = storedBaseFiles['names.bin'];
          const blankLevel = triad && namesBuf ? dk.blankSecurityLevel(namesBuf) : '';
          const blankCodes = workingBufs ? dk.blankEntryCodes(workingBufs) : new Set<string>();
          const changes = adapter.directory.changeDetails(
            storedBaseFiles,
            baseMode,
            storedFiles,
            mode,
          );
          const recordBlockers = triad
            ? dk.sendBlockers(
                liveGate,
                adapter.directory.changeDetails(storedBaseFiles, baseMode, storedFiles, mode, {
                  allRows: true,
                }),
                caps,
                blankLevel,
                blankCodes,
              )
            : [];
          // A History revert, an archive restore or a conflict decision is not refused, so the gate configuration it brings
          // back is tested here: the stored values (not the defaults), and an area-code mode only when it is not the base's.
          const configBlockers: dk.SendBlocker[] = [];
          const pushConfigBlocker = (
            capability: keyof dk.GateCapabilities,
            change: RecordChange,
          ) => {
            configBlockers.push({
              source: 'board_profile',
              code: 'SEND_BLOCKED_PROFILE',
              change,
              message: dk.profileUnsupportedMessage(liveGate, capability),
            });
          };
          if (triad) {
            const baseCaps = baseCapsOf(liveGate);
            if (baseCaps.supportsTracker && !caps.supportsTracker && prefs.tracker?.enabled) {
              pushConfigBlocker('supportsTracker', {
                key: 'tracker',
                label: 'Tracker',
                change: 'changed',
                fields: [{ field: 'Tracker', from: '', to: 'On' }],
              });
            }
            const workingAreaCodes = namesBuf ? dk.namesLayout(namesBuf, mode).areaCodeMode : null;
            const baseAreaCodes = baseNamesBuf
              ? dk.namesLayout(baseNamesBuf, baseMode).areaCodeMode
              : null;
            if (workingAreaCodes === null || baseAreaCodes === null)
              throw dk.httpError('Missing names.bin in gate cache', 409);
            if (
              workingAreaCodes !== baseAreaCodes &&
              !caps.areaCodeModes.includes(workingAreaCodes)
            ) {
              pushConfigBlocker('areaCodeModes', {
                key: 'areaCodeMode',
                label: 'Area-code mode of the working copy',
                change: 'changed',
                fields: [
                  {
                    field: 'Area codes',
                    from: String(baseAreaCodes),
                    to: String(workingAreaCodes),
                  },
                ],
              });
            }
          }
          const cloudBlockers = prepared.sendBlockers;
          // Single assembly point for all send blockers before refusal or preview.
          const sendBlockers: dk.SendBlocker[] = [
            ...recordBlockers,
            ...configBlockers,
            ...cloudBlockers,
          ];
          const diffHash = computeSendDiffHash(store.key, {
            files: prepared.files,
            baseFiles: storedBaseFiles,
            mode,
            baseMode,
            gate: liveGate,
            sessionConfig,
            cloud: prepared.cloud,
          });
          if (expectedDiffHash && diffHash !== expectedDiffHash) {
            throw dk.httpError(SEND_PREVIEW_CHANGED_MESSAGE, 409, SEND_PREVIEW_CHANGED_CODE);
          }
          if (sendBlockers.length && !preview) {
            const code =
              recordBlockers.length || configBlockers.length
                ? 'SEND_BLOCKED_PROFILE'
                : cloudBlockers.some((b) => b.code === 'CLOUD_OPERATION_FENCED')
                  ? 'CLOUD_OPERATION_FENCED'
                  : 'SEND_UNSUPPORTED_DK_CLOUD';
            throw dk.httpError(
              sendBlockersText(recordBlockers, configBlockers, cloudBlockers),
              409,
              code,
            );
          }
          const intendedFiles = prepared.intendedFiles ?? storedFiles;
          const maskedRelays: dk.TrackerMaskedRelay[] = prepared.maskedRelays ?? [];
          const notes = collectSendDormancyNotes({
            systemFamily: liveGate.systemFamily,
            adapter,
            intendedFiles,
            baseFiles: storedBaseFiles,
            caps,
            prefs,
          });
          const counts = adapter.directory.soapResidentCounts?.(storedFiles, mode) ?? [0, 0];
          return {
            ...prepared,
            intendedFiles,
            maskedRelays,
            connType: liveGate.connType,
            counts,
            preparedAt,
            sendBlockers,
            changes,
            sessionConfig,
            diffHash,
            ...(notes.length > 0 && { notes }),
            ...(prepared.cloud && { cloud: prepared.cloud }),
          };
        },
        { isolation: 'REPEATABLE READ', readOnly: true },
      ),
    );
  }
  /**
   * Sends the working copy, then pulls residents again to check the gate now holds what was sent.
   * Match: the pull becomes the base and the working copy; edits saved while the send ran are kept on top of it (worked
   * out against what was sent, see `dk.applyPull`). Mismatch: the pull becomes the base, the changes not on the gate stay
   * unsent with the edits saved meanwhile on top (unless a layout change drops them, see `applyFailedCheckPull`), and the
   * differing blocks are logged.
   * prepared: from prepareGateSend, called under the gate's claim (acquireAccount), which is released once this returns.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param prepared - From prepareGateSend, called under the gate's claim.
   * @param [info] - Additional job or audit metadata.
   * @param [options] - forceOverwrite: a direct send skips the download-stamp check (recorded in History).
   * @returns Promise resolving to `JobState`.
   */
  function startSend(
    gate: Gate,
    prepared: PreparedSend,
    claim: AccountHold,
    info: JobInfo = {},
    { forceOverwrite = false }: { forceOverwrite?: boolean } = {},
  ): Promise<JobState> {
    const caps = capsOf(gate);
    if (!caps.writesEnabled) {
      throw dk.httpError(WRITES_1812_DISABLED, 409);
    }
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const checkFiles = adapter.cacheFiles.every((name) =>
      Buffer.isBuffer(prepared.storedFiles[name]),
    )
      ? prepared.storedFiles
      : prepared.files;
    if (adapter.cacheFiles.every((name) => Buffer.isBuffer(checkFiles[name]))) {
      dk.refuseDuplicates(adapter, checkFiles, prepared.mode);
    }
    const cutoff = prepared.preparedAt;
    // The upload session states the mode of the files it uploads; the check pull keeps the gate's setting.
    return startJob(
      gate,
      'send',
      claim,
      () =>
        sessionRequest(
          gate,
          'send',
          {
            residentCounts: prepared.counts,
            ...(prepared.mode !== null && { areaCodes: `${prepared.mode} Area Codes` }),
          },
          prepared.sessionConfig,
        ),
      async (log, request, owner) => {
        const pullRequest = await sessionRequest(gate, 'residents', {}, prepared.sessionConfig);
        const transport = transportFor(gate);
        let activePrepared = prepared;
        const confirmedDiffHash = prepared.diffHash;
        const isCloudSend = Boolean(activePrepared.cloud);
        const attemptId = crypto.randomUUID();
        let settleUnknownOperation: dk.PushOptions['settleUnknownOperation'];
        if (isCloudSend) {
          const entrySystemId = activePrepared.cloud?.entrySystemId ?? '';
          const activeOp = await getActiveGateOperation(store, gate.phoneNumber);
          const unresolvedTx =
            entrySystemId !== ''
              ? await getUnresolvedGateTransmission(store, gate.phoneNumber, entrySystemId)
              : null;
          const candidateOp = activeOp?.status === 'transmit_unknown' ? activeOp : unresolvedTx;
          const checkOpStatus: 'transmit_unknown' | 'verify_mismatch' | null =
            candidateOp &&
            (candidateOp.status === 'transmit_unknown' || candidateOp.status === 'verify_mismatch')
              ? candidateOp.status
              : null;
          const checkOp = checkOpStatus ? candidateOp : null;
          if (checkOp && checkOpStatus) {
            if (
              checkOpStatus === 'transmit_unknown' &&
              checkOp.accountFenceUntil.getTime() > Date.now()
            ) {
              throw new dk.DkCloudOperationError(
                'CLOUD_STATE_CONFLICT',
                `A DK Cloud operation is currently active on this DKS account. Try again after ${dk.formatFenceRetryTime(checkOp.accountFenceUntil)}.`,
                {
                  status: 409,
                  recovery: 'check_pull',
                  operationId: checkOp.operationId,
                  accountFenceUntil: checkOp.accountFenceUntil,
                },
              );
            }
            log('Checking what the gate holds first.');
            await owner.confirm();
            let checkFiles: dk.BoardFiles;
            let checkBoardInfo: dk.BoardInfo | undefined;
            try {
              const pulled = await transport.pull('residents', pullRequest, {
                onStatus: log,
                signal: owner.signal,
              });
              checkFiles = pulled.files;
              checkBoardInfo = pulled.boardInfo;
            } catch (err) {
              const rawErrMsg = dk.scrubLinkTargets(
                err instanceof Error ? err.message : String(err),
              );
              const msg = dk.isConnectionFailure(err)
                ? 'Could not reach the gate to check the last send. Nothing was changed and nothing was sent. Try again when the gate can be reached.'
                : `Could not check what the gate holds (${rawErrMsg}). Nothing was changed and nothing was sent. ${dk.UNKNOWN_OUTCOME_ADVICE}`;
              log(msg);
              throw new dk.DkCloudOperationError(
                checkOpStatus === 'transmit_unknown'
                  ? 'CLOUD_TRANSMIT_UNKNOWN'
                  : 'CLOUD_PARTIAL_APPLY',
                msg,
                {
                  recovery: 'check_pull',
                  operationId: checkOp.operationId,
                  ...(checkOpStatus === 'transmit_unknown' && {
                    accountFenceUntil: checkOp.accountFenceUntil,
                  }),
                  cause: err,
                },
              );
            }
            await owner.confirm();
            if (checkBoardInfo) {
              await dk.setGateBoardInfo(store, gate.phoneNumber, checkBoardInfo);
            }
            const [frozenBaseFiles, frozenWorkingFiles, prefs] = await Promise.all([
              loadOperationFiles(store, checkOp.operationId, 'base'),
              loadOperationFiles(store, checkOp.operationId, 'working'),
              prefsOf(gate.phoneNumber),
            ]);
            const areaCodeSlots = dk.areaCodeLimit(
              (prefs.gateConfig || {}).areaCodes || areaCodesFallback(gate),
            );
            // A tracker_transmit_unproven verify_mismatch already accepted its board files into currentBase;
            // re-matching workingFiles would deadlock because a board pull cannot supply Tracker transmit proof.
            const isAcceptedTrackerMismatch =
              checkOpStatus === 'verify_mismatch' &&
              checkOp.errorDetail?.reason === 'tracker_transmit_unproven';
            const boardMatch = dk.classifyPulledBoard({
              pulledFiles: checkFiles,
              workingFiles: isAcceptedTrackerMismatch ? null : frozenWorkingFiles,
              workingMode: isAcceptedTrackerMismatch ? null : checkOp.workingMode,
              baseFiles: frozenBaseFiles,
              baseMode: checkOp.baseMode,
              currentBaseFiles: activePrepared.storedBaseFiles,
              currentBaseMode: activePrepared.baseMode,
              decodeWorking: (pulled, mode) => adapter.directory.decodeWorking(pulled, mode),
              modeEvidence: (pulled) => adapter.directory.modeEvidence?.(pulled) ?? null,
              checkRoundTrip: (pulled, mode) =>
                adapter.directory.checkRoundTrip(pulled, mode, {
                  areaCodeSlots,
                  masterCode: gate.masterCode,
                }),
            });
            if (boardMatch.kind === 'matches_working') {
              const preCheck = await settleResidentsPull(gate, checkFiles, log, {
                operation: checkOp,
                expectedStatus: checkOpStatus,
                deferMismatchError: true,
                precomputedVerify: boardMatch.verify,
                precomputedWorkingFiles: frozenWorkingFiles,
              });
              if (preCheck.kind === 'settled' && preCheck.ok && preCheck.trackerUnproven) {
                throw new dk.DkCloudOperationError(
                  'CLOUD_PARTIAL_APPLY',
                  'Board data matched, but we could not confirm whether DK Cloud finished sending the Tracker settings. Check the gate in DK Cloud or send again.',
                  { recovery: 'retry', operationId: checkOp.operationId },
                );
              }
              const afterStatus = await dk.cacheStatus(store, gate.phoneNumber);
              if (
                !afterStatus.edited &&
                !afterStatus.portalReconcilePending &&
                !afterStatus.nonBinaryPending
              ) {
                log('Checked the last send: it had arrived. Nothing more to send.');
                return { sendResult: 'earlierSendArrived' };
              }
              log('Checked the last send: it had arrived. Remaining changes need confirmation.');
              return {
                sendResult: 'earlierSendArrivedChangesLeft',
                error:
                  'The last send had arrived. Please check the remaining changes and press Send again.',
                errorCode: 'CLOUD_STATE_CONFLICT',
              };
            }
            if (boardMatch.kind === 'third_state') {
              const preserveTrackerReason = isAcceptedTrackerMismatch;
              await settleVerifyMismatch(store, {
                operationId: checkOp.operationId,
                phone: checkOp.phone,
                expectedStatus: checkOpStatus,
                errorCode: 'CLOUD_PARTIAL_APPLY',
                errorDetail: {
                  recovery: preserveTrackerReason ? 'retry' : 'check_pull',
                  reason: preserveTrackerReason
                    ? 'tracker_transmit_unproven'
                    : (boardMatch.reason ?? 'third_state'),
                  boardWaitingForUser: true,
                },
              });
              const diffSummary = dk.formatBoardDiffSummary(boardMatch.conflicts);
              log('The gate holds different changes than expected. Nothing was sent.');
              throw new dk.DkCloudOperationError(
                'CLOUD_PARTIAL_APPLY',
                `The gate holds changes that match neither the previous base nor the last send (${diffSummary}). Pull residents to review and resolve them before sending.`,
                {
                  recovery: 'check_pull',
                  conflicts: boardMatch.conflicts,
                  operationId: checkOp.operationId,
                },
              );
            }
            log(
              boardMatch.kind === 'matches_base'
                ? 'The gate still holds the old data. Continuing with the send.'
                : 'The gate matches your current base. Continuing with the send.',
            );
            activePrepared = await prepareGateSend(gate, { expectedDiffHash: confirmedDiffHash });
            if (checkOp.status === 'transmit_unknown') {
              settleUnknownOperation = {
                operationId: checkOp.operationId,
                errorCode: 'CLOUD_PARTIAL_APPLY',
                errorDetail: { recovery: 'retry', reason: boardMatch.kind },
              };
            }
          }
        }
        log(
          `Changed blocks: ${Object.entries(activePrepared.changedBlocks)
            .map(([name, b]) => `${name} [${b.join(', ')}]`)
            .join('; ')}`,
        );
        if (caps.fullImageSync)
          log(`Full board image sync (${adapter.imageSizeBytes.toLocaleString('en-US')} bytes)`);
        if (forceOverwrite && !isCloudSend) await recordForceOverwrite(gate);
        // Check lease before starting the board write. Ordinary sends never receive signal so an
        // in-progress write cannot be aborted; DK Cloud uses signal for read-only card-notes polls
        // and to stop lease renewals / polling on a lost job claim.
        await owner.confirm();
        // The stamps of the base the files were built from: a pull that replaced the base since then must not let them pass.
        const baseNames = caps.supportsDownloadStamps
          ? (activePrepared.storedBaseFiles['names.bin'] ?? null)
          : null;
        const maskedRelays = activePrepared.maskedRelays ?? [];
        if (!isCloudSend && maskedRelays.length) {
          await dk.markTrackerZeroSent(store, gate.phoneNumber, maskedRelays, attemptId);
        }
        // Clear the pre-push default before entering push() so untyped errors after writes begin
        // never falsely claim stoppedBeforeSend; explicit preflight and zero-write exits restore it.
        owner.setSendResult?.(undefined);
        const pushed = await transport.push(request, {
          files: activePrepared.files,
          maps: activePrepared.maps,
          onStatus: log,
          onNotes: (notes) => owner.addNotes?.(notes),
          oldSendStamp: baseNames ? dk.oldSendStamp(baseNames) : '',
          expectedStamps: baseNames && !forceOverwrite ? dk.readDownloadStamps(baseNames) : null,
          ...(isCloudSend && {
            forceOverwrite,
            actor: gate.actor,
            jobOrigin: info.jobOrigin ?? (info.scheduled ? 'schedule' : 'web'),
            confirmOwner: owner.confirm,
            signal: owner.signal,
            plan: activePrepared,
            ...(settleUnknownOperation && { settleUnknownOperation }),
            markTrackerZeroSent: (tx, opId) =>
              dk.markTrackerZeroSent(tx, gate.phoneNumber, maskedRelays, opId),
            retireTrackerZeroSent: (tx, opId) =>
              dk.retireTrackerZeroSent(tx, gate.phoneNumber, opId),
          }),
        });
        log(
          pushed.transmitWarning
            ? 'Send ended without confirmation from DoorKing. Reading the gate to check.'
            : 'Send finished; pulling residents to check',
        );
        await owner.confirm();
        let files: dk.BoardFiles;
        let boardInfo: dk.BoardInfo | undefined;
        try {
          const pulled = await transport.pull('residents', pullRequest, {
            onStatus: log,
            signal: owner.signal,
          });
          files = pulled.files;
          boardInfo = pulled.boardInfo;
        } catch (err) {
          if (pushed.cloudOperation) {
            let recorded = true;
            let fenceUntil: Date | undefined;
            try {
              const updatedOp = await markTransmitUnknown(
                store,
                pushed.cloudOperation.operationId,
                'verifying',
                'CLOUD_TRANSMIT_UNKNOWN',
                { recovery: 'check_pull' },
                {
                  evidenceComplete: true,
                  applyCompleted: true,
                  releaseAccountFence: pushed.transmitTerminalRowEnded === true,
                },
              );
              fenceUntil = updatedOp.accountFenceUntil;
            } catch (dbErr) {
              recorded = false;
              const reason = dbErr instanceof Error ? dbErr.message : String(dbErr);
              logger('gate')
                .warn`Gate ${gate.phoneNumber}: failed to record transmit_unknown for ${pushed.cloudOperation.operationId}: ${reason}`;
            }
            const pullErrMsg = dk.scrubLinkTargets(
              err instanceof Error ? err.message : String(err),
            );
            const pullConnectionFailed = dk.isConnectionFailure(err);
            const pullFailMsg =
              pushed.transmitConnectionFailed && pullConnectionFailed
                ? `DoorKing could not reach the gate, so the change is probably not on the gate yet. It is saved in DK Cloud. ${dk.UNKNOWN_OUTCOME_ADVICE}`
                : pushed.transmitWarning
                  ? `${pushed.transmitWarning} ${dk.UNKNOWN_OUTCOME_ADVICE}`
                  : `Send finished, but checking the gate failed (${pullErrMsg}). ${dk.UNKNOWN_OUTCOME_ADVICE}`;
            throw new dk.DkCloudOperationError(
              'CLOUD_TRANSMIT_UNKNOWN',
              recorded ? pullFailMsg : `${pullFailMsg} (The unknown result could not be saved.)`,
              {
                recovery: 'check_pull',
                operationId: pushed.cloudOperation.operationId,
                ...(fenceUntil && { accountFenceUntil: fenceUntil }),
                cause: err,
              },
            );
          }
          throw err;
        }
        await owner.confirm();
        const nextBoardInfo = boardInfo ?? pushed.boardInfo;
        if (nextBoardInfo) await dk.setGateBoardInfo(store, gate.phoneNumber, nextBoardInfo);
        if (pushed.cloudOperation) {
          await settleResidentsPull(gate, files, log, {
            operation: pushed.cloudOperation,
            expectedStatus: 'verifying',
            ...(pushed.transmitWarning !== undefined && {
              transmitWarning: pushed.transmitWarning,
            }),
          });
          return { sendResult: 'sent' };
        }
        const check = await dk.verifySend(
          store,
          gate.phoneNumber,
          namesInWireShape(adapter, files),
          namesInWireShape(adapter, prepared.files),
          {
            ignore: pushed.verifyIgnore ?? adapter.transports.defaultSendVerifyIgnore?.(),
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
        if (!check.matches)
          throw new Error(
            await applyFailedCheckPull(
              gate,
              files,
              mode,
              activePrepared,
              check.differentBlocks,
              log,
            ),
          );
        await handleSendVerified(
          gate,
          files,
          mode,
          activePrepared.storedFiles,
          activePrepared.mode,
          cutoff,
          log,
          activePrepared.maskedRelays,
        );
        return undefined;
      },
      {
        ...info,
        ...(prepared.notes?.length && { notes: prepared.notes }),
        ...(prepared.cloud && { initialSendResult: 'stoppedBeforeSend' as const }),
        details: Object.entries(prepared.changedBlocks)
          .filter(([, b]) => b.length)
          .map(([name, b]) => ({
            key: name,
            label: name,
            change: 'sent' as RecordChange['change'],
            fields: [{ field: 'Blocks', from: '', to: b.join(', ') }],
          })),
      },
    );
  }
  /**
   * Computes a resident-safe live availability + progress `%` snapshot for a gate (or another gate sharing its DKS login).
   *
   * @param what - Transfer kind (`residents`, `transactions`, `send`).
   * @param lines - Current job log lines.
   * @returns Availability and estimated `%` progress.
   */
  function progressForJob(
    what: string | undefined,
    lines: string[],
  ): { percent: number; phase: string } {
    const last = lines[lines.length - 1] || '';
    if (what === 'send') {
      if (/check passed|finished/i.test(last)) return { percent: 95, phase: 'Verifying update…' };
      if (/pulling residents to check/i.test(last))
        return { percent: 75, phase: 'Verifying gate data…' };
      if (/sending|uploading|transferring|status/i.test(last) || lines.length >= 4) {
        return { percent: Math.min(70, 25 + lines.length * 6), phase: 'Sending changes to gate…' };
      }
      return { percent: 20, phase: 'Preparing gate update…' };
    }
    if (what === 'residents') {
      if (/working copy|read (?:cards\.bin|data1812\.bin)/i.test(last))
        return { percent: 85, phase: 'Finishing sync…' };
      if (/read phone\.bin/i.test(last)) return { percent: 65, phase: 'Reading directory…' };
      if (/read names\.bin/i.test(last)) return { percent: 45, phase: 'Reading directory…' };
      return { percent: Math.min(40, 15 + lines.length * 5), phase: 'Syncing with gate…' };
    }
    return { percent: Math.min(85, 20 + lines.length * 10), phase: 'Syncing gate activity…' };
  }

  function jobStatusFor(gate: Gate): {
    available: boolean;
    busyReason?: string;
    percent: number | null;
    phase: string | null;
  } {
    const key = lockKeyOf(gate);
    const busyJob = [...jobs.values()].find(
      (j) =>
        j.state === 'running' && (j.phoneNumber === gate.phoneNumber || (key && j.account === key)),
    );
    if (!busyJob) {
      if (accountBusyLocal(gate))
        return {
          available: false,
          busyReason: 'relay',
          percent: 50,
          phase: 'Gate command in progress…',
        };
      if (bridgeOffline(gate))
        return { available: false, busyReason: 'offline', percent: null, phase: 'Gate offline' };
      return { available: true, percent: null, phase: null };
    }
    if (busyJob.lease) {
      if (busyJob.what === 'relays') {
        return {
          available: false,
          busyReason: 'relay',
          percent: 50,
          phase: 'Relay command via Web Serial…',
        };
      }
      const phaseMap: Record<LocalSyncPhase, { percent: number; phase: string }> = {
        connecting: { percent: 15, phase: 'Connecting via Web Serial…' },
        reading: { percent: 50, phase: 'Reading gate via Web Serial…' },
        writing: { percent: 60, phase: 'Writing gate via Web Serial…' },
        verifying: { percent: 85, phase: 'Verifying gate via Web Serial…' },
      };
      const info = phaseMap[busyJob.lease.phase] || {
        percent: 50,
        phase: 'Syncing via Web Serial…',
      };
      return {
        available: false,
        busyReason: busyJob.what === 'send' ? 'sending' : 'pulling',
        ...info,
      };
    }
    const { percent, phase } = progressForJob(busyJob.what, busyJob.log);
    return {
      available: false,
      busyReason: busyJob.what === 'send' ? 'sending' : 'pulling',
      percent,
      phase,
    };
  }

  return {
    finishAdding,
    pickFamilyFiles,
    recordForceOverwrite,
    applyFailedCheckPull,
    handleTransactionsPulled,
    handleSendVerified,
    settleResidentsPull,
    recordGateState,
    pulledMode,
    applyResidentsPull,
    applyResidentsPullLocked,
    startPull,
    prepareGateSend,
    startSend,
    jobStatusFor,
  };
}
export type PullSend = ReturnType<typeof createPullSend>;
