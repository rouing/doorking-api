/**
 * @module web/jobs/pull-send
 *
 * Gate pulls, sends, verification, round-trip recording, and job progress reporting.
 */
import * as dk from '../../index.ts';
import {
  BRIDGE_PULL_UNSAFE,
  BRIDGE_TRIGGER_MODE,
  scanBridgeImageForTrigger,
} from '../../src/transports/bridge-stream.ts';
import type { RecordChange } from '../../src/audit.ts';
import {
  WRITES_1812_DISABLED,
  type Gate,
  type JobInfo,
  type JobState,
  type LocalSyncPhase,
  type PullSteps,
} from '../context.ts';
import { antiPassBackOn } from '../editing.ts';
import { logger } from '../../src/logging.ts';
import type { AccountHold, LockManager } from './lock-manager.ts';
import type { JobsDeps, TransfersCore } from './transfers-core.ts';
import {
  MEMORY_CHIPS_FIELD,
  OUT_OF_BAND_NOTICE,
  namesForNonIpSend,
  namesInWireShape,
  profileBlockersText,
  stampsDiffer,
  type PreparedSend,
} from './helpers.ts';

export function createPullSend(deps: JobsDeps, connections: LockManager, core: TransfersCore) {
  const {
    applyAreaCodeSetting,
    areaCodesFallback,
    baseCapsOf,
    capsOf,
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
  ): Promise<string> {
    const family: dk.SystemFamily = systemFamily ?? (await dk.getGateFamily(store, phone));
    const adapter = dk.getFamilyAdapter(family);
    const normalized =
      files === undefined ? await dk.readBaseFiles(store, phone) : files && { files, mode };
    if (!normalized) return 'Round-trip check skipped: the pull is missing a file';
    const prefs = await prefsOf(phone);
    const code = masterCode ?? (await dk.getGate(store, phone))?.masterCode;
    const opts = {
      areaCodeSlots: dk.areaCodeLimit(
        (prefs.gateConfig || {}).areaCodes || areaCodesFallback({ systemFamily: family }),
      ),
      masterCode: code,
    };
    const check = adapter.directory.checkRoundTrip(normalized.files, normalized.mode, opts);
    const rebuild = adapter.directory.checkRebuild(normalized.files, normalized.mode, opts);
    await dk.recordPullCheck(store, phone, new Date(), check, rebuild);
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
  ): Promise<dk.AreaCodeMode | null> {
    const configured = dk.areaCodeLimit(
      ((await prefsOf(phone)).gateConfig || {}).areaCodes ||
        areaCodesFallback({ systemFamily: await dk.getGateFamily(store, phone) }),
    );
    return dk.pulledAreaCodeMode(store, phone, files, { sent, configured });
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
  async function applyResidentsPull(
    gate: Gate,
    files: dk.BoardFiles,
    mode: dk.AreaCodeMode | null,
    log: (line: string) => void,
    { outOfBandNotice = true, sent }: { outOfBandNotice?: boolean; sent?: dk.SentCopy } = {},
  ): Promise<dk.PullResult & { status: dk.CacheStatus }> {
    const checkStamps = outOfBandNotice && capsOf(gate).supportsDownloadStamps;
    const { result, programmedElsewhere } = await serial(gate.phoneNumber, async () => {
      const before = checkStamps
        ? await dk.readBaseFile(
            store,
            gate.phoneNumber,
            'names.bin',
            dk.getFamilyAdapter(gate.systemFamily),
          )
        : null;
      return {
        result: await dk.applyPull(store, gate.phoneNumber, files, mode, undefined, sent),
        programmedElsewhere: before !== null && stampsDiffer(before, files['names.bin']),
      };
    });
    for (const line of pullLines(result)) log(line);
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
    return result;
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
    sent: Pick<PreparedSend, 'storedFiles' | 'mode'>,
    differentBlocks: Awaited<ReturnType<typeof dk.verifySend>>['differentBlocks'],
    log: (line: string) => void,
  ): Promise<string> {
    const head = `Check pull differs from what was sent: ${JSON.stringify(differentBlocks)}.`;
    const result = await applyResidentsPull(gate, files, mode, log, {
      outOfBandNotice: false,
      sent: { files: sent.storedFiles, mode: sent.mode, verified: false },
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
  ): Promise<(dk.PullResult & { status: dk.CacheStatus }) | null> {
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const beforeCache = await dk.readCacheFiles(store, gate.phoneNumber).catch(() => null);
    const later = await serial(gate.phoneNumber, () =>
      dk.acceptSentPull(store, gate.phoneNumber, files, mode, storedFiles, sentMode),
    );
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
    await dk
      .markRerollsSynced(store, gate.phoneNumber, cutoff)
      .catch(logged('gate', 'Could not mark rerolls synced'));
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
          if (r.entryCode !== (prevCodes.get(dk.noteKey(r.directoryCode)) || '')) {
            await notifyResidentCodeChanged(gate.phoneNumber, r.directoryCode, { synced: true });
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
      },
      info,
    ).then(pulled);
  }
  /**
   * Everything a send needs from the working copy; throws (409) when it can't be sent, also while an unsent change
   * or the gate configuration needs what the gate's board profile removes (profileBlockers: the record rows, then
   * Anti-Pass Back, Tracker and the working copy's area-code mode), unless only a preview is asked for.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param [opts] - preview: report profileBlockers instead of refusing.
   * @returns Promise resolving to `PreparedSend`.
   */
  async function prepareGateSend(
    gate: Gate,
    { preview = false }: { preview?: boolean } = {},
  ): Promise<PreparedSend> {
    const preparedAt = new Date();
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const triad = adapter.layout === 'series30-triad';
    const toSend = dk.NON_IP_DKS_CONN_TYPES.includes(gate.connType) ? namesForNonIpSend : undefined;
    const prepared = await dk.prepareSend(store, gate.phoneNumber, toSend);
    // Every check computed from the gate's files comes from the read whose bytes are sent: edits are not saved under the
    // gate's lock, so an edit saved meanwhile must not change what is checked without changing what is sent.
    const { storedFiles, storedBaseFiles, mode, baseMode } = prepared;
    const workingBufs = triad ? dk.toBoardBuffers(storedFiles, mode) : null;
    dk.refuseDuplicates(adapter, storedFiles, mode);
    const namesBuf = storedFiles['names.bin'];
    const baseNamesBuf = storedBaseFiles['names.bin'];
    const blankLevel = triad && namesBuf ? dk.blankSecurityLevel(namesBuf) : '';
    const blankCodes = workingBufs ? dk.blankEntryCodes(workingBufs) : new Set<string>();
    const caps = capsOf(gate);
    const recordBlockers = triad
      ? dk.profileBlockers(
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
    const configBlockers: { row: RecordChange; capability: keyof dk.GateCapabilities }[] = [];
    if (triad) {
      const baseCaps = baseCapsOf(gate);
      const prefs = await prefsOf(gate.phoneNumber);
      if (baseCaps.supportsApb && !caps.supportsApb && antiPassBackOn(prefs.gateConfig)) {
        configBlockers.push({
          capability: 'supportsApb',
          row: {
            key: 'antiPassBack',
            label: 'Gate configuration',
            change: 'changed',
            fields: [{ field: 'Anti-Pass Back', from: '', to: 'Y' }],
          },
        });
      }
      if (baseCaps.supportsTracker && !caps.supportsTracker && prefs.tracker?.enabled) {
        configBlockers.push({
          capability: 'supportsTracker',
          row: {
            key: 'tracker',
            label: 'Tracker',
            change: 'changed',
            fields: [{ field: 'Tracker', from: '', to: 'On' }],
          },
        });
      }
      const workingAreaCodes = namesBuf ? dk.namesLayout(namesBuf, mode).areaCodeMode : null;
      const baseAreaCodes = baseNamesBuf
        ? dk.namesLayout(baseNamesBuf, baseMode).areaCodeMode
        : null;
      if (workingAreaCodes === null || baseAreaCodes === null)
        throw dk.httpError('Missing names.bin in gate cache', 409);
      if (workingAreaCodes !== baseAreaCodes && !caps.areaCodeModes.includes(workingAreaCodes)) {
        configBlockers.push({
          capability: 'areaCodeModes',
          row: {
            key: 'areaCodeMode',
            label: 'Area-code mode of the working copy',
            change: 'changed',
            fields: [
              { field: 'Area codes', from: String(baseAreaCodes), to: String(workingAreaCodes) },
            ],
          },
        });
      }
    }
    const profileBlockers = [...recordBlockers, ...configBlockers.map(({ row }) => row)];
    if (profileBlockers.length && !preview) {
      throw dk.httpError(
        profileBlockersText(gate, recordBlockers, configBlockers, caps, blankLevel, blankCodes),
        409,
        'SEND_BLOCKED_PROFILE',
      );
    }
    const counts = adapter.directory.soapResidentCounts?.(storedFiles, mode) ?? [0, 0];
    return { ...prepared, counts, preparedAt, profileBlockers };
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
    const cutoff = prepared.preparedAt ?? new Date();
    // The upload session states the mode of the files it uploads; the check pull keeps the gate's setting.
    return startJob(
      gate,
      'send',
      claim,
      () =>
        sessionRequest(gate, 'send', {
          residentCounts: prepared.counts,
          ...(prepared.mode !== null && { areaCodes: `${prepared.mode} Area Codes` }),
        }),
      async (log, request, owner) => {
        const pullRequest = await sessionRequest(gate, 'residents');
        log(
          `Changed blocks: ${Object.entries(prepared.changedBlocks)
            .map(([name, b]) => `${name} [${b.join(', ')}]`)
            .join('; ')}`,
        );
        if (caps.fullImageSync)
          log(`Full board image sync (${adapter.imageSizeBytes.toLocaleString('en-US')} bytes)`);
        if (forceOverwrite) await recordForceOverwrite(gate);
        // Check lease before starting the board write, and never pass signal into push() so an in-progress write cannot be aborted.
        await owner.confirm();
        // The stamps of the base the files were built from: a pull that replaced the base since then must not let them pass.
        const baseNames = caps.supportsDownloadStamps
          ? (prepared.storedBaseFiles['names.bin'] ?? null)
          : null;
        const pushed = await transportFor(gate).push(request, {
          files: prepared.files,
          maps: prepared.maps,
          onStatus: log,
          oldSendStamp: baseNames ? dk.oldSendStamp(baseNames) : '',
          expectedStamps: baseNames && !forceOverwrite ? dk.readDownloadStamps(baseNames) : null,
        });
        log('Send finished; pulling residents to check');
        await owner.confirm();
        const { files, boardInfo } = await transportFor(gate).pull('residents', pullRequest, {
          onStatus: log,
          signal: owner.signal,
        });
        await owner.confirm();
        const nextBoardInfo = boardInfo ?? pushed.boardInfo;
        if (nextBoardInfo) await dk.setGateBoardInfo(store, gate.phoneNumber, nextBoardInfo);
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
            await applyFailedCheckPull(gate, files, mode, prepared, check.differentBlocks, log),
          );
        await handleSendVerified(
          gate,
          files,
          mode,
          prepared.storedFiles,
          prepared.mode,
          cutoff,
          log,
        );
      },
      {
        ...info,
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
    recordGateState,
    pulledMode,
    applyResidentsPull,
    startPull,
    prepareGateSend,
    startSend,
    jobStatusFor,
  };
}
export type PullSend = ReturnType<typeof createPullSend>;
