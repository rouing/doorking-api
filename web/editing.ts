/**
 * @module web/editing
 *
 * The working copy: gate data views, settings, relays, edits with History, reverts and preferences.
 */
import type { FastifyReply } from 'fastify';
import * as dk from '../index.ts';
import {
  canonicalTrackerIntent,
  publicTrackerSwitches,
  sameTrackerIntent,
  trackerIntentFromPrefs,
  trackerUnsentPatch,
} from '../src/cloud-state.ts';
import type { RcvRecord } from '../src/board-files.ts';
import type { TxRow } from '../src/camera-settings.ts';
import type { BoardBuffers, ResidentEdit } from '../src/residents-edit.ts';
import type { RecordChange } from '../src/audit.ts';
import type { ValuesPatch, WorkingState } from '../src/gate-state.ts';
import type { CacheStatus } from '../src/gate-cache.ts';
import type { FamilyApplySettingsResult } from '../src/families/types.ts';
import type {
  AreaCodeMode,
  BoardFiles,
  DeviceRange,
  GateConfig,
  GatePrefs,
  GateTracker,
  SystemFamily,
  TransactionRow,
} from '../src/types.ts';
import type { Body, Gate, PrefsChange, Reply, Session } from './context.ts';
import {
  checkExpectedRevision,
  computePrefsRevision,
  computeSettingsRevision,
  projectDormancySettings,
} from './jobs/helpers.ts';
import type { ContextModule } from './context.ts';
import { logger } from '../src/logging.ts';
import { attachBoardNotices } from '../src/families/index.ts';

/** The History summary of Reset to gate. */
export const RESET_SUMMARY = 'Reset the working copy to the gate (unsent changes dropped)';
/** The History summary of a pull-archive restore, followed by the pull's id. */
export const RESTORE_SUMMARY_PREFIX = 'Restored working copy from pull #';

/**
 * Transactions from the saved history (see tx-history.ts), with resident names looked up in the working copy's values
 * (gate_residents, gate_cards) by directory code, entry code or card. Card events take their Event Type from the
 * Device Association ranges, as DoorKing32 does. `pulledAt`: the last transactions pull (`null` when never read).
 */
export function loadData(
  pulledAt: Date | null,
  values: WorkingState | null,
  devices: DeviceRange[] | null | undefined,
  history: RcvRecord[] | null | undefined,
  relayLabels: Partial<Record<string, string>> | undefined,
  systemFamily: SystemFamily,
): { transactions: { updated: Date; rows: TransactionRow[] } | null } {
  const effectiveDevices = devices ?? dk.DEFAULT_DEVICE_ASSOCIATION;
  if (!pulledAt) return { transactions: null };
  const txCodec = dk.getFamilyAdapter(systemFamily).transactions;
  interface Who {
    name: string;
    directoryCode: string;
  }
  const by = {
    card: new Map<string | null, Who>(),
    entryCode: new Map<string | null, Who>(),
    directory: new Map<string | null, Who>(),
  };
  for (const resident of values ? values.residents : []) {
    if (resident.entryCode) by.entryCode.set(resident.entryCode, resident);
    if (
      (resident.devType === 'card' || resident.devType === 'transmitter') &&
      resident.deviceNumber
    ) {
      by.card.set(resident.deviceNumber, resident);
    }
    by.directory.set(resident.directoryCode, resident);
  }
  // A card assigned to a code with no directory entry still shows that code (with no name).
  for (const card of values ? values.cards : []) {
    if (card.directoryCode)
      by.card.set(
        card.cardNumber,
        by.directory.get(card.directoryCode) || { name: '', directoryCode: card.directoryCode },
      );
  }
  const rows = (history || [])
    .filter((record) => txCodec.hasValidDate(record))
    .reverse()
    .map((record) => {
      const event = txCodec.decodeEvent(record, relayLabels);
      const who = event.lookup ? by[event.lookup].get(event.number) : null;
      const ts = txCodec.recordTime(record);
      return {
        ts,
        minute: dk.minuteKey(ts), // snapshot folder (see cameras.ts)
        date: `${record.year}-${String(record.month).padStart(2, '0')}-${String(record.day).padStart(2, '0')}`,
        time: txCodec.formatTime(record),
        eventType:
          event.eventType === 'Cards'
            ? dk.deviceNameFor(effectiveDevices, event.number as string)
            : event.eventType,
        number: event.number,
        lookup: event.lookup,
        name: who ? who.name : event.lookup === 'card' && values ? 'Unknown' : event.name,
        access: event.access,
        relay: event.relay,
        relays: txCodec.decodeRelayNumbers(record),
        apb: event.apb,
        directoryCode: who ? who.directoryCode : '',
        camera: dk.footageApplies(event),
        ...(event.emailSent !== undefined && { emailSent: event.emailSent }),
        raw: record.raw,
      };
    });
  return { transactions: { updated: pulledAt, rows } };
}

/**
 * A working copy's files with their area-code mode (`null` on a family without area-code modes, or a base with no
 * recorded mode).
 */
export interface ModedFiles {
  files: BoardFiles;
  mode: AreaCodeMode | null;
}
/**
 * Runs fn (returning [status, body]) after the gate's earlier changes and records what it changed in the working copy.
 * ctx: the working copy before the change; applyToCache(..., ctx) uses it and records the result, so History needn't
 * build the files again.
 */
export interface EditContext {
  systemFamily?: SystemFamily;
  beforeFiles: BoardFiles | null;
  beforeMode: AreaCodeMode | null;
  afterFiles?: BoardFiles;
  afterMode?: AreaCodeMode | null;
  tx: dk.Store;
}

/**
 * Reading and changing the working copy: the pages' data, gate settings, duplicate checks and the board buffers.
 *
 * @param deps - Injected module dependencies.
 * @returns Operation result.
 */
function createWorkingCopy(deps: ContextModule) {
  const { areaCodesFallback, asGate, capsOf, effectiveRelayLabels, prefsOf, store } = deps;
  /**
   * A page of the transaction list (the saved history, tx-history.ts; GET /data), with names from the working copy's
   * values and transactions.next for the older page.
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @param page - `{ before?: number; limit: number }` value.
   * @returns Promise resolving to the operation result.
   */
  const gateData = async (phone: string, page: { before?: number; limit: number }) => {
    const family = dk.getGateFamily(store, phone);
    const [prefs, tx, pulledAt, working, systemFamily, prevBoundaryRow] = await Promise.all([
      prefsOf(phone),
      family.then((f) => dk.readTransactionPage(store, phone, { ...page, systemFamily: f })),
      dk.txPulledAt(store, phone),
      dk.loadWorkingState(store, phone),
      family,
      page.before !== undefined
        ? family.then((boundaryFamily) =>
            dk.one<{ raw: string; year: number }>(
              store,
              'SELECT raw, year FROM tx_history WHERE phone = $1 AND seq >= $2 AND NOT (raw LIKE ANY($3::text[])) ORDER BY seq ASC LIMIT 1',
              [
                dk.phoneDigits(phone),
                page.before,
                dk.getFamilyAdapter(boundaryFamily).transactions.hiddenRawPatterns,
              ],
            ),
          )
        : Promise.resolve(null),
    ]);
    const relayLabels = await effectiveRelayLabels(phone, { systemFamily, prefs });
    const data = loadData(
      pulledAt,
      working && working.state,
      prefs.deviceAssociation,
      tx.records,
      relayLabels,
      systemFamily,
    );
    const hwRows = data.transactions?.rows || [];
    const apbMode = working?.state.settings?.apbMode;
    const apbEnabled = apbMode === 'Passive' || apbMode === 'Active' || apbMode === 'Trap';
    const portalWindow = dk.PORTAL_HOLD_MATCH_WINDOW_MS;

    // Partition portal events cleanly across pages ([oldestHwTs, upperBound)) with no duplicates or gaps,
    // while fetching ±portalWindow boundary events as match anchors for hidePortalHoldNoise.
    let upperBound = Infinity;
    if (prevBoundaryRow) {
      const boundaryCodec = dk.getFamilyAdapter(systemFamily).transactions;
      const parsed = boundaryCodec.parseRaw(prevBoundaryRow.raw, prevBoundaryRow.year);
      if (boundaryCodec.hasValidDate(parsed)) upperBound = boundaryCodec.recordTime(parsed);
    }
    const oldestHwTs =
      tx.next !== null && tx.next !== undefined && hwRows.length
        ? (hwRows[hwRows.length - 1]?.ts ?? -Infinity)
        : -Infinity;
    const hwTimestamps = hwRows.map((r) => r.ts).filter((ts) => ts > 0);
    const minHwTs = hwTimestamps.length ? Math.min(...hwTimestamps) : Infinity;
    const maxHwTs = hwTimestamps.length ? Math.max(...hwTimestamps) : -Infinity;

    const shouldLoadPortal = page.before === undefined || hwRows.length > 0;
    const portalLimit = Math.min(500, Math.max(200, page.limit));
    const afterTs =
      tx.next !== null && tx.next !== undefined && Number.isFinite(minHwTs)
        ? Math.min(oldestHwTs, minHwTs) - portalWindow
        : undefined;
    const beforeTs =
      page.before !== undefined
        ? (Number.isFinite(upperBound) ? Math.max(maxHwTs, upperBound) : maxHwTs) + portalWindow
        : undefined;
    const portalEvents = shouldLoadPortal
      ? await dk.listPortalEvents(store, phone, {
          limit: portalLimit,
          ...(afterTs !== undefined && Number.isFinite(afterTs)
            ? { after: new Date(afterTs).toISOString() }
            : {}),
          ...(beforeTs !== undefined && Number.isFinite(beforeTs)
            ? { before: new Date(beforeTs).toISOString() }
            : {}),
        })
      : [];

    const nameByCode = new Map(
      (working?.state.residents || []).map((r) => [dk.noteKey(r.directoryCode), r.name]),
    );
    const synthetic = portalEvents.map((ev) => dk.portalEventToTxRow(ev, nameByCode, relayLabels));
    if (!data.transactions && !synthetic.length) return { transactions: null, apbEnabled };

    const inPagePortal: TransactionRow[] = [];
    const boundaryPortal: TransactionRow[] = [];
    for (const ev of synthetic) {
      if (ev.ts >= oldestHwTs && ev.ts < upperBound) {
        inPagePortal.push(ev);
      } else {
        boundaryPortal.push(ev);
      }
    }
    const rows = dk.hidePortalHoldNoise(
      [...hwRows, ...inPagePortal].sort((a, b) => b.ts - a.ts),
      relayLabels,
      boundaryPortal,
    );
    const updated =
      data.transactions?.updated ||
      (inPagePortal[0] ? new Date(inPagePortal[0].ts).toISOString() : new Date().toISOString());
    return { transactions: { updated, rows, next: tx.next }, apbEnabled };
  };
  /**
   * Every saved transaction, as the camera code needs it (time, event type, access).
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @returns Computed result.
   */
  const CAMERA_TX_PAGE = 5000;
  const CAMERA_TX_MAX_PAGES = 10;
  const cameraTransactions = async (phone: string): Promise<TxRow[]> => {
    const systemFamily = await dk.getGateFamily(store, phone);
    const txCodec = dk.getFamilyAdapter(systemFamily).transactions;
    const out: TxRow[] = [];
    let before: number | undefined;
    for (let pageIndex = 0; pageIndex < CAMERA_TX_MAX_PAGES; pageIndex++) {
      const page = await dk.readTransactionPage(store, phone, {
        systemFamily,
        before,
        limit: CAMERA_TX_PAGE,
      });
      for (const record of page.records) {
        if (!txCodec.hasValidDate(record)) continue;
        const { eventType, access } = txCodec.decodeEvent(record);
        const relays = txCodec.decodeRelayNumbers(record);
        out.push({
          ts: txCodec.recordTime(record),
          eventType,
          access,
          relay: relays.length ? relays[0] : null,
          ...(relays.length > 1 && { relays }),
        });
      }
      if (page.next === null) break;
      before = page.next;
    }
    return out;
  };
  const TX_PAGE = 2000;
  const TX_PAGE_MAX = 10000;
  const isLockedCloudDisplay = (gate: Gate, caps: dk.GateCapabilities, key: string): boolean =>
    gate.dkCloudEnabled === true && caps.supportsDkCloud && /^displayLine[1-8]$/.test(key);
  type RelayStrikeMeta = Record<
    1 | 2,
    { raw: string; intended: string; effective: string; locked: boolean }
  >;
  const deriveRelayStrikeMeta = (
    settings: readonly dk.GateSetting[],
    caps: Pick<dk.GateCapabilities, 'supportsTracker'>,
    tracker: GateTracker | undefined,
  ): RelayStrikeMeta => {
    const raw1 = settings.find((s) => s.key === 'relay1Time')?.value ?? '0';
    const raw2 = settings.find((s) => s.key === 'relay2Time')?.value ?? '0';
    return {
      1: {
        raw: raw1,
        intended: dk.intendedRelayStrikeTime(1, raw1, caps, tracker),
        effective: dk.effectiveRelayStrikeTime(1, raw1, caps, tracker),
        locked: dk.isTrackerRelayLocked(1, caps, tracker),
      },
      2: {
        raw: raw2,
        intended: dk.intendedRelayStrikeTime(2, raw2, caps, tracker),
        effective: dk.effectiveRelayStrikeTime(2, raw2, caps, tracker),
        locked: dk.isTrackerRelayLocked(2, caps, tracker),
      },
    };
  };
  const derivedSettingsOf = (
    rawSettings: dk.GateSetting[],
    triad: boolean,
    relayMeta: RelayStrikeMeta | null,
  ): dk.GateSetting[] =>
    triad && relayMeta
      ? rawSettings.map((setting) =>
          setting.key === 'relay1Time'
            ? { ...setting, value: relayMeta[1].effective }
            : setting.key === 'relay2Time'
              ? { ...setting, value: relayMeta[2].effective }
              : setting,
        )
      : rawSettings;
  // Covers derived setting values, the relays the gate offers to open, and Series 30/4E Tracker lock state and
  // intended strike times.
  const settingsRevisionFor = (
    systemFamily: SystemFamily,
    triad: boolean,
    derivedSettings: ReadonlyArray<Pick<dk.GateSetting, 'key' | 'value'>>,
    relayMeta: RelayStrikeMeta | null,
    openableRelays: readonly number[],
  ): string => {
    const entries = [
      ...derivedSettings,
      { key: '__openableRelays', value: openableRelays.join(',') },
      ...(triad && relayMeta
        ? ([1, 2] as const).map((relay) => ({
            key: `__trackerLock:${relay}`,
            value: `${relayMeta[relay].locked ? 1 : 0}:${relayMeta[relay].intended}`,
          }))
        : []),
    ];
    return computeSettingsRevision(store.key, systemFamily, entries);
  };
  /**
   * Gate settings are read from and saved to the working copy (see gate-cache.ts); the base copy stays as the
   * gate's values. Nothing is sent to the gate.
   *
   * @param gate - Resolved managed gate record.
   * @returns HTTP `[status, body]` reply tuple.
   */
  async function gateSettings(gate: Gate): Promise<Reply> {
    const { phoneNumber: phone, systemFamily } = gate;
    const boardInfo = gate.boardInfo ?? null;
    const adapter = dk.getFamilyAdapter(systemFamily);
    const triad = adapter.layout === 'series30-triad';
    const settingsFile = adapter.cacheFiles[0];
    if (!settingsFile) throw dk.httpError('Missing settings file for gate family', 500);
    const status = await dk.ensureCache(store, phone);
    const file = await dk.readCacheFile(store, phone, settingsFile);
    const prefs = await prefsOf(phone);
    const hide = (value: string) => '•'.repeat(value.length);
    const baseSettings = adapter.settings.decodeSettings({ [settingsFile]: file.base }, boardInfo);
    const caps = capsOf(gate);
    // The codec names a setting's first required capability; with more than one, clients must see the one this gate lacks.
    const requires = (setting: dk.GateSetting) => {
      const needed = dk.settingRequires(setting.key, setting.group);
      return needed.length > 1
        ? { requires: needed.find((capability) => caps[capability] === false) ?? needed[0] }
        : {};
    };
    const rawSettings = adapter.settings.decodeSettings({ [settingsFile]: file.data }, boardInfo);
    const relayMeta = triad ? deriveRelayStrikeMeta(rawSettings, caps, prefs.tracker) : null;
    const intendedMap = projectDormancySettings(adapter.layout, rawSettings, (setting) => {
      if (triad && relayMeta && setting.key === 'relay1Time') return relayMeta[1].intended;
      if (triad && relayMeta && setting.key === 'relay2Time') return relayMeta[2].intended;
      return undefined;
    });
    const switches = publicTrackerSwitches(prefs.tracker);
    const dormancyCtx: dk.SettingDormancyContext = {
      systemFamily,
      settings: intendedMap,
      capabilities: caps,
      prefs: {
        ...(switches && { tracker: switches }),
        ...(prefs.gateConfig && { gateConfig: prefs.gateConfig }),
      },
    };
    const derivedForRev: Pick<dk.GateSetting, 'key' | 'value'>[] = [];
    const fields = rawSettings.map((setting, i) => {
      const relayNum =
        triad && setting.key === 'relay1Time'
          ? 1
          : triad && setting.key === 'relay2Time'
            ? 2
            : null;
      const rm = relayNum && relayMeta ? relayMeta[relayNum] : null;
      const effectiveValue = rm ? rm.effective : setting.value;
      derivedForRev.push({ key: setting.key, value: effectiveValue });
      const locked =
        isLockedCloudDisplay(gate, caps, setting.key) || rm?.locked ? { editable: false } : {};
      const dormant = setting.secret ? null : dk.settingDormancy(setting.key, dormancyCtx);
      return setting.secret
        ? {
            ...setting,
            ...requires(setting),
            ...locked,
            value: hide(setting.value),
            gate: hide(baseSettings[i]?.value ?? ''),
          }
        : {
            ...setting,
            value: effectiveValue,
            ...requires(setting),
            ...locked,
            ...(dormant && { dormant }),
            gate: baseSettings[i]?.value ?? '',
          };
    });
    const openableRelays = adapter.relays.openableRelays(
      { [settingsFile]: file.base },
      prefs,
      caps,
    );
    return [
      200,
      {
        pulled: file.baseTime,
        saved: file.savedTime,
        cache: status,
        fields,
        notes: dk.collectSettingDormancyNotes(dormancyCtx),
        systemFamily,
        boardInfo: attachBoardNotices(boardInfo, systemFamily),
        openableRelays,
        revision: settingsRevisionFor(
          systemFamily,
          triad,
          derivedForRev,
          relayMeta,
          openableRelays,
        ),
      },
    ];
  }
  /**
   * A save that changes a tone-open digit is refused while two tones share a digit, and one that changes a setting the
   * gate's board does not have (board profile) is refused (409); a value sent back as stored is not a change.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param changes - Map of setting keys to new values.
   * @param cmd - `number[]` value.
   * @returns HTTP `[status, body]` reply tuple.
   */
  async function saveSettings(
    gate: Gate,
    changes: Body,
    cmd?: number[],
    db: dk.Store = store,
    opts?: { expectedRevision?: string },
  ): Promise<
    | [
        200,
        Pick<FamilyApplySettingsResult, 'changed'> & { changedBlocks: number[]; revision: string },
      ]
    | [400 | 409, { error: string }]
  > {
    const phoneKey = dk.phoneDigits(gate.phoneNumber);
    await dk.one(db, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR UPDATE', [phoneKey]);
    const lockedRec = await dk.getGate(db, gate.phoneNumber);
    if (!lockedRec) throw dk.httpError('Gate not found', 404);
    const liveGate = asGate(lockedRec, gate.role, gate.actor);
    const adapter = dk.getFamilyAdapter(liveGate.systemFamily);
    const triad = adapter.layout === 'series30-triad';
    const settingsFile = adapter.cacheFiles[0];
    if (!settingsFile) throw dk.httpError('Missing settings file for gate family', 500);
    const prefsRow = await dk.one<{ data: GatePrefs }>(
      db,
      'SELECT data FROM prefs WHERE phone = $1 FOR UPDATE',
      [phoneKey],
    );
    const prefs: GatePrefs = prefsRow ? prefsRow.data : {};
    const caps = capsOf(liveGate);
    const file = await dk.readCacheFile(db, liveGate.phoneNumber, settingsFile);
    const rawSettings = adapter.settings.decodeSettings({ [settingsFile]: file.data }, null);
    const relayMeta = triad ? deriveRelayStrikeMeta(rawSettings, caps, prefs.tracker) : null;
    const derivedSettings = derivedSettingsOf(rawSettings, triad, relayMeta);
    checkExpectedRevision(
      opts?.expectedRevision,
      settingsRevisionFor(
        liveGate.systemFamily,
        triad,
        derivedSettings,
        relayMeta,
        adapter.relays.openableRelays({ [settingsFile]: file.base }, prefs, caps),
      ),
    );
    const rawChanges: Body = { ...changes };
    const explicitRelays: (1 | 2)[] = [];
    const syntheticChanged: FamilyApplySettingsResult['changed'] = [];
    if (triad && relayMeta) {
      for (const relay of [1, 2] as const) {
        const key = relay === 1 ? 'relay1Time' : 'relay2Time';
        if (!Object.hasOwn(changes, key) || changes[key] === undefined) continue;
        const rawSubmitted = changes[key];
        if (
          rawSubmitted !== null &&
          typeof rawSubmitted !== 'string' &&
          typeof rawSubmitted !== 'number'
        ) {
          continue;
        }
        const submitted = String(rawSubmitted ?? '');
        const meta = relayMeta[relay];
        if (meta.locked) {
          if (submitted === '0') {
            delete rawChanges[key];
            continue;
          }
          return [
            409,
            {
              error: `Relay ${relay} strike time is locked to 0s while Tracker ${relay} is on. Turn Tracker ${relay} off first.`,
            },
          ];
        }
        if (submitted === meta.intended) {
          delete rawChanges[key];
          continue;
        }
        explicitRelays.push(relay);
        if (submitted === '0' && meta.raw === '0') {
          delete rawChanges[key];
          const fieldName =
            rawSettings.find((s) => s.key === key)?.name ?? `Relay ${relay} strike time (seconds)`;
          syntheticChanged.push({ key, name: fieldName, from: meta.intended, to: '0' });
        }
      }
    }
    const { files: updatedFiles, changed: appliedChanged } = adapter.settings.applySettingEdits(
      { [settingsFile]: file.data },
      rawChanges,
      liveGate.boardInfo ?? null,
    );
    const changed = [
      ...appliedChanged.map((item) => {
        if (triad && relayMeta && item.key === 'relay1Time' && relayMeta[1].raw === '0') {
          return { ...item, from: relayMeta[1].intended };
        }
        if (triad && relayMeta && item.key === 'relay2Time' && relayMeta[2].raw === '0') {
          return { ...item, from: relayMeta[2].intended };
        }
        return item;
      }),
      ...syntheticChanged,
    ];
    const buffer = updatedFiles[settingsFile];
    if (!changed.length) return [400, { error: 'No changes to save' }];
    if (!buffer) throw dk.httpError('Updated settings buffer missing', 500);
    for (const { key } of changed) {
      if (isLockedCloudDisplay(liveGate, caps, key)) {
        return [
          409,
          {
            error:
              '8-line display settings cannot be edited while DK Cloud is enabled for this gate.',
          },
        ];
      }
      const meta = adapter.settings.settingMetadataByKey(key);
      const lacking =
        meta && dk.settingRequires(key, meta.grp).find((capability) => caps[capability] === false);
      if (lacking) return [409, { error: dk.profileUnsupportedMessage(liveGate, lacking) }];
    }
    const liveCmd = cmd ?? adapter.relays.commandRelays(prefs);
    adapter.settings.validateToneEdits(
      updatedFiles,
      changed.map((item) => item.key),
      { commandRelays: liveCmd, boardInfo: liveGate.boardInfo ?? null },
    );
    const mirrorChanged = changed.some((item) => item.key === dk.RELAY1_RANGE_TO);
    const maskChanged =
      settingsFile === 'names.bin' && changed.some((item) => dk.UNUSED_MASK_KEYS.has(item.key));
    if (mirrorChanged || maskChanged) {
      const baseNames = (await dk.readBaseFiles(db, liveGate.phoneNumber))?.files[settingsFile];
      if (Buffer.isBuffer(baseNames)) {
        if (mirrorChanged) dk.syncRelay1RangeToMirror(buffer, baseNames);
        if (maskChanged) dk.keepUnusedMasks(buffer, baseNames);
      }
    }
    const changedBlocks =
      (
        await dk.writeCacheFiles(db, liveGate.phoneNumber, { [settingsFile]: buffer }, file.mode, {
          explicitRelays,
        })
      )[settingsFile] ?? [];
    const nextPrefs =
      triad && explicitRelays.length > 0 ? await dk.getPrefs(db, liveGate.phoneNumber) : prefs;
    const nextRawSettings = adapter.settings.decodeSettings({ [settingsFile]: buffer }, null);
    const nextRelayMeta = triad
      ? deriveRelayStrikeMeta(nextRawSettings, caps, nextPrefs.tracker)
      : null;
    const nextDerivedSettings = derivedSettingsOf(nextRawSettings, triad, nextRelayMeta);
    return [
      200,
      {
        changed,
        changedBlocks,
        revision: settingsRevisionFor(
          liveGate.systemFamily,
          triad,
          nextDerivedSettings,
          nextRelayMeta,
          adapter.relays.openableRelays({ [settingsFile]: file.base }, nextPrefs, caps),
        ),
      },
    ];
  }
  /**
   * Residents/vendors read from and saved to the working copy (never the gate). The editor keys on the
   * directory code; the area-code table lets the UI offer existing area codes. Each row carries its local note.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @returns Promise resolving to the operation result.
   */
  async function editorResidents(gate: Gate) {
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const [notes, portals] = await Promise.all([
      dk.getNotes(store, gate.phoneNumber),
      dk.getResidentPortals(store, gate.phoneNumber),
    ]);
    const { files: work, status: cache } = await dk.readCache(store, gate.phoneNumber);
    const primaryFile = adapter.cacheFiles[0];
    const primary = primaryFile ? work[primaryFile] : undefined;
    if (!primary) throw dk.httpError('Missing primary cache file', 500);
    const updated = new Date(
      Math.max(...adapter.cacheFiles.map((name) => work[name]?.savedTime.getTime() ?? 0)),
    );
    const snapshot = adapter.directory.editorSnapshot(
      dk.extractFiles(adapter, work, 'data'),
      dk.extractMode(adapter, work, 'data'),
    );
    const rows = snapshot.rows.map((resident) => {
      const key = dk.noteKey(resident.directoryCode);
      const portal = portals[key];
      return {
        ...resident,
        note: notes[key] || '',
        email: portal?.email || '',
        portalEnabled: Boolean(portal?.enabled),
        portalInvited: Boolean(portal?.invited),
        portalUsername: portal?.username || '',
      };
    });
    return [
      200,
      {
        systemFamily: gate.systemFamily,
        updated,
        rows,
        unassignedCards: snapshot.unassignedCards,
        areaCodes: snapshot.areaCodes,
        emptyCodes: snapshot.emptyCodes,
        dirDigits: snapshot.dirDigits,
        duplicates: snapshot.duplicates,
        grantAccessDigit: snapshot.grantAccessDigit,
        cache,
        pulled: primary.baseTime,
        saved: primary.savedTime,
      },
    ] as const;
  }
  const WORK_FILES: ('names' | 'phone' | 'cards')[] = ['names', 'phone', 'cards'];
  /**
   * The three working-copy buffers (throws when there is no working copy).
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @returns Promise resolving to `BoardBuffers`.
   */
  async function readBuffers(phone: string, db: dk.Store = store): Promise<BoardBuffers> {
    const work = await dk.readCacheFiles(db, phone);
    const names = work['names.bin'];
    const phoneEntry = work['phone.bin'];
    const cards = work['cards.bin'];
    if (!names || !phoneEntry || !cards) throw dk.httpError('Missing Series 30 cache files', 500);
    return {
      names: names.data,
      phone: phoneEntry.data,
      cards: cards.data,
      areaCodeMode: names.mode,
    };
  }
  /**
   * Reads the three working-copy buffers (or takes them from ctx.beforeFiles, as withHistory read them), runs a transform,
   * and saves the result when it changed a file or the area-code mode; ctx.afterFiles gets the result, for History.
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @param transform - `(bufs: BoardBuffers) => BoardBuffers` value.
   * @param [ctx] - `EditContext` value.
   * @returns Promise resolving to `[number, { changed: Record<string, number[]>; cache: CacheStatus }]`.
   */
  async function applyToCache(
    phone: string,
    transform: (bufs: BoardBuffers) => BoardBuffers,
    ctx?: EditContext,
  ): Promise<[number, { changed: Record<string, number[]>; cache: CacheStatus }]> {
    const db = ctx?.tx ?? store;
    const bufs = ctx?.beforeFiles
      ? dk.toBoardBuffers(ctx.beforeFiles, ctx.beforeMode)
      : await readBuffers(phone, db);
    const out = transform(bufs);
    const names = WORK_FILES.filter((file) => !out[file].equals(bufs[file]));
    if (ctx) {
      ctx.afterFiles = dk.fromBoardBuffers(out);
      ctx.afterMode = out.areaCodeMode;
    }
    if (!names.length && out.areaCodeMode === bufs.areaCodeMode)
      return [200, { changed: {}, cache: await dk.cacheStatus(db, phone) }];
    const saved = await dk.saveCacheFiles(
      db,
      phone,
      Object.fromEntries(WORK_FILES.map((file) => [`${file}.bin`, out[file]])),
      out.areaCodeMode,
    );
    return [
      200,
      {
        changed: Object.fromEntries(
          names.map((name) => [`${name}.bin`, saved.blocks[`${name}.bin`] ?? []]),
        ),
        cache: saved.status,
      },
    ];
  }
  /**
   * Family-aware working-copy board files (`BoardFiles`) with their area-code mode, or null when there is no working
   * copy yet (other failures throw).
   */
  async function workingFiles(
    phone: string,
    systemFamily?: SystemFamily,
    db: dk.Store = store,
  ): Promise<ModedFiles | null> {
    const family = systemFamily ?? (await dk.getGateFamily(db, phone));
    const adapter = dk.getFamilyAdapter(family);
    try {
      const work = await dk.readCacheFiles(db, phone);
      return {
        files: dk.extractFiles(adapter, work, 'data'),
        mode: dk.extractMode(adapter, work, 'data'),
      };
    } catch (err) {
      if ((err as { status?: unknown }).status === 404) return null;
      throw err;
    }
  }
  /**
   * The working-copy buffers, or null when there is no working copy yet (other failures are thrown).
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @returns Promise resolving to `BoardBuffers | null`.
   * @throws Error when validation or the underlying operation fails.
   */
  async function workingBuffers(phone: string, db: dk.Store = store): Promise<BoardBuffers | null> {
    try {
      const work = await dk.readCacheFiles(db, phone);
      if (!work['names.bin'] || !work['phone.bin'] || !work['cards.bin']) return null;
      return {
        names: work['names.bin'].data,
        phone: work['phone.bin'].data,
        cards: work['cards.bin'].data,
        areaCodeMode: work['names.bin'].mode,
      };
    } catch (err) {
      if ((err as { status?: unknown }).status === 404) return null;
      throw err;
    }
  }
  /**
   * Options for people's edits: the area-code slot limit from the gate's saved "Area codes" setting, and whether zeros
   * clear the access byte because the board has no security levels.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @returns Computed result.
   */
  const editOpts = async (gate: Gate) => ({
    areaCodeSlots: dk.areaCodeLimit(
      ((await prefsOf(gate.phoneNumber)).gateConfig || {}).areaCodes || areaCodesFallback(gate),
    ),
    zeroAccessIsUnset: capsOf(gate).supportsSecurityLevels === false,
  });
  /**
   * Downloads a working-copy file (.bin, or its change map as .map), built from the database.
   *
   * @param reply - Fastify reply object.
   * @param phone - Gate system phone number (digits or formatted).
   * @param name - Display name or filename.
   * @returns Promise resolving to the operation result.
   */
  async function sendFile(reply: FastifyReply, phone: string, name: string) {
    const data = await dk.cacheFileData(store, phone, name);
    if (!data) return reply.code(404).send({ error: 'File not available' });
    return reply
      .header('Content-Disposition', `attachment; filename="${name}"`)
      .type('application/octet-stream')
      .send(data);
  }
  return {
    gateData,
    cameraTransactions,
    TX_PAGE,
    TX_PAGE_MAX,
    gateSettings,
    saveSettings,
    editorResidents,
    WORK_FILES,
    applyToCache,
    workingFiles,
    workingBuffers,
    editOpts,
    sendFile,
  };
}
type WorkingCopy = ReturnType<typeof createWorkingCopy>;

/**
 * History: what each change did (details, revert data), recording it, notes, and reverting an entry.
 *
 * @param deps - Injected module dependencies.
 * @param working - Decoded working-copy state.
 * @returns Operation result.
 */
function createHistoryLog(deps: ContextModule, working: WorkingCopy) {
  const { capsOf, prefsOf, serial, store } = deps;
  const { workingFiles } = working;
  const PREF_LABELS: Record<string, string> = {
    relayLabels: 'Relay names',
    deviceAssociation: 'Device Association',
    gateConfig: 'Gate configuration',
    features: 'Floors and elevators shown',
    tracker: 'Tracker',
    adminPhone: 'Building manager phone',
    requireStrongAdmin: 'Require strong admin sign-in',
    residentPortal: 'Resident portal',
    alerts: 'Gate alerts',
  };
  /**
   * What changed between two Series-30 working copies, for the history page: residents/vendors by directory code and
   * gate settings by field. Secret settings show as changed without their values.
   *
   * @param before - State or buffer before the change.
   * @param after - State or buffer after the change.
   * @param [opts] - allRows: the whole list, not cut at 200 rows.
   * @returns `RecordChange[]` result.
   */
  function changeDetails(
    before: BoardBuffers,
    after: BoardBuffers,
    opts?: { allRows?: boolean },
  ): RecordChange[] {
    return dk.series30Adapter.directory.changeDetails(
      dk.fromBoardBuffers(before),
      before.areaCodeMode,
      dk.fromBoardBuffers(after),
      after.areaCodeMode,
      opts,
    );
  }
  /**
   * The 409 text for a resident edit that puts data where the gate's board has none (cards, security levels,
   * elevators under a board profile), or null. With `fields` (the edit as requested), an edit that names no field the
   * gate lacks is passed without comparing the copies.
   *
   * @param gate - Resolved managed gate record.
   * @param before - The working copy before the edit.
   * @param after - The working copy after it.
   * @param [fields] - The fields of the request.
   * @returns The refusal text, or null.
   */
  function profileEditRefusal(
    gate: Gate,
    before: BoardBuffers | null | undefined,
    after: BoardBuffers | null | undefined,
    fields?: object,
  ): string | null {
    if (!before || !after) return null;
    const caps = capsOf(gate);
    const guarded = (key: string) => {
      const req = dk.ENTRY_FIELD_REQUIRES[key];
      return req !== undefined && caps[req.requires] === false;
    };
    if (fields && !Object.keys(fields).some(guarded)) return null;
    return dk.profileChangeRefusal(
      gate,
      changeDetails(before, after, { allRows: true }),
      caps,
      dk.blankSecurityLevel(after.names),
      dk.blankEntryCodes(after),
    );
  }
  /**
   * Throws 409 (which rolls back withHistory's transaction) when the edit in `ctx` is refused by profileEditRefusal.
   *
   * @param gate - Resolved managed gate record.
   * @param ctx - The edit's context, after applyToCache.
   * @param [fields] - The fields of the request.
   * @throws HTTP 409 error.
   */
  function refuseProfileEdit(gate: Gate, ctx: EditContext, fields?: object): void {
    if (dk.getFamilyAdapter(gate.systemFamily).layout !== 'series30-triad') return;
    const before = ctx.beforeFiles ? dk.toBoardBuffers(ctx.beforeFiles, ctx.beforeMode) : null;
    const after = ctx.afterFiles ? dk.toBoardBuffers(ctx.afterFiles, ctx.afterMode ?? null) : null;
    const refusal = profileEditRefusal(gate, before, after, fields);
    if (refusal) throw dk.httpError(refusal, 409);
  }
  /**
   * Prefs changes as detail rows. Device Association rows are listed as "Row n".
   *
   * @param options - Options object.
   * @param options.before - State or buffer before the change.
   * @param options.after - State or buffer after the change.
   * @returns `RecordChange[]` result.
   */
  function prefsDetails({ before, after }: PrefsChange): RecordChange[] {
    const flat = (value: unknown): Record<string, unknown> =>
      Array.isArray(value)
        ? Object.fromEntries(
            (value as DeviceRange[]).map((range, i) => [
              `Row ${i + 1}`,
              `${range.name} ${range.from}-${range.to}`,
            ]),
          )
        : value && typeof value === 'object'
          ? (value as Record<string, unknown>)
          : value === undefined || value === null
            ? {}
            : { Enabled: value ? 'Yes' : 'No' };
    return Object.keys(after).map((key) => {
      const was = flat(before[key]);
      const now = flat(after[key]);
      const fields = [...new Set([...Object.keys(was), ...Object.keys(now)])]
        .map((field) => ({ field, from: dk.shown(was[field]), to: dk.shown(now[field]) }))
        .filter((field) => field.from !== field.to);
      return { key, label: PREF_LABELS[key] || key, change: 'changed' as const, fields };
    });
  }
  /**
   * Records a working-copy and/or prefs change in the gate's history, with the patch Revert needs.
   * Nothing is recorded when nothing changed.
   * The working copy's change is stored as values (dk.diffStates: residents, cards, settings and layout, before and
   * after), which Revert undoes.
   *
   * @param session - Authenticated user or API-key session.
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param entry - Resident/vendor entry data or history entry.
   * @param before - State or buffer before the change.
   * @param [prefs] - Gate-scoped preferences object.
   * @param [known] - Map of existing snapshot log entries by minute.
   * @returns Promise resolving to the operation result.
   */
  async function logChange(
    session: Session,
    gate: Gate,
    entry: Record<string, unknown>,
    before: ModedFiles | null,
    prefs: PrefsChange | null = null,
    known?: ModedFiles,
    db: dk.Store = store,
    opts?: {
      deferLog?: (fn: () => void) => void;
      beforePrefs?: GatePrefs;
      afterPrefs?: GatePrefs;
    },
  ) {
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const triad = adapter.layout === 'series30-triad';
    const caps = capsOf(gate);
    const now = known || (await workingFiles(gate.phoneNumber, gate.systemFamily, db));
    const afterPrefs = triad
      ? (opts?.afterPrefs ?? (await dk.getPrefs(db, gate.phoneNumber)))
      : null;
    const beforePrefs = triad ? (opts?.beforePrefs ?? afterPrefs) : null;
    // Diff the intended board view so saving unlocked '0' over a remembered time logs a normal reversible change
    // without private prefs deltas, while switching Tracker creates no fake intended strike-time delta.
    const intendedBeforeFiles =
      triad && before
        ? dk.deriveIntendedBoardFiles(before.files, caps, beforePrefs?.tracker).files
        : before?.files;
    const intendedNowFiles =
      triad && now
        ? dk.deriveIntendedBoardFiles(now.files, caps, afterPrefs?.tracker).files
        : now?.files;
    // A change of area-code mode alone (a blank-table conversion) changes no byte and is still a change.
    const changed = Boolean(
      before &&
      now &&
      intendedBeforeFiles &&
      intendedNowFiles &&
      (before.mode !== now.mode ||
        adapter.cacheFiles.some((file) => {
          const b = intendedBeforeFiles[file];
          const n = intendedNowFiles[file];
          return !b || !n || !b.equals(n);
        })),
    );
    const values =
      changed && before && now && intendedBeforeFiles && intendedNowFiles
        ? dk.diffStates(
            adapter.directory.decodeWorking(intendedBeforeFiles, before.mode),
            adapter.directory.decodeWorking(intendedNowFiles, now.mode),
          )
        : null;
    const effectiveStrikeFields: { field: string; from: string; to: string }[] = [];
    if (
      triad &&
      before &&
      now &&
      prefs &&
      (Object.hasOwn(prefs.before, 'tracker') || Object.hasOwn(prefs.after, 'tracker'))
    ) {
      for (const relay of [1, 2] as const) {
        const rawBefore = dk.readStrikeByte(before.files['names.bin'], relay);
        const rawAfter = dk.readStrikeByte(now.files['names.bin'], relay);
        if (rawBefore === undefined || rawAfter === undefined) continue;
        const effBefore = dk.effectiveRelayStrikeTime(relay, rawBefore, caps, beforePrefs?.tracker);
        const effAfter = dk.effectiveRelayStrikeTime(relay, rawAfter, caps, afterPrefs?.tracker);
        if (effBefore !== effAfter) {
          effectiveStrikeFields.push({
            field: `Relay ${relay} strike time (seconds)`,
            from: effBefore,
            to: effAfter,
          });
        }
      }
    }
    if (!changed && !prefs && !effectiveStrikeFields.length) return null;
    const details = [
      ...(changed && before && now && intendedBeforeFiles && intendedNowFiles
        ? adapter.directory.changeDetails(
            intendedBeforeFiles,
            before.mode,
            intendedNowFiles,
            now.mode,
          )
        : []),
      ...(prefs ? prefsDetails(prefs) : []),
      ...(effectiveStrikeFields.length
        ? [
            {
              key: 'settings',
              label: 'Gate settings',
              change: 'changed' as const,
              fields: effectiveStrikeFields,
            },
          ]
        : []),
    ];
    const event = await dk.addEvent(db, gate.phoneNumber, {
      user: session.user,
      action: 'change',
      ...entry,
      details,
      ...(values && { values }),
      ...(prefs && { prefs }),
    });
    const valueKeys = values ? Object.keys(values) : [];
    const writeLog = () => {
      const label =
        typeof entry.summary === 'string' && entry.summary
          ? entry.summary
          : typeof entry.action === 'string' && entry.action
            ? entry.action
            : 'change';
      logger('change').info`${
        `Gate ${gate.phoneNumber}: ${label} by ${session.user}` +
        `${valueKeys.length ? ` (${valueKeys.join(', ')})` : ''}`
      }`;
    };
    if (opts?.deferLog) opts.deferLog(writeLog);
    else writeLog();
    return event;
  }
  /**
   * Runs an edit in the gate's queue and one transaction, and records it in History.
   *
   * @param session - Authenticated user or API-key session.
   * @param gate - Resolved managed gate record.
   * @param entry - The History entry's fields.
   * @param fn - The edit.
   * @param [claim] - Taken in the gate's queue before the transaction: a reply refuses the edit, a function is called
   *   once the transaction has ended.
   * @returns HTTP `[status, body]` reply tuple.
   */
  function withHistory<R extends Reply>(
    session: Session,
    gate: Gate,
    entry: Record<string, unknown>,
    fn: (ctx: EditContext) => R | Promise<R>,
  ): Promise<R>;
  function withHistory(
    session: Session,
    gate: Gate,
    entry: Record<string, unknown>,
    fn: (ctx: EditContext) => Reply | Promise<Reply>,
    claim: () => Reply | (() => void),
  ): Promise<Reply>;
  function withHistory(
    session: Session,
    gate: Gate,
    entry: Record<string, unknown>,
    fn: (ctx: EditContext) => Reply | Promise<Reply>,
    claim?: () => Reply | (() => void),
  ): Promise<Reply> {
    return serial(gate.phoneNumber, async () => {
      const held = claim?.();
      if (held && typeof held !== 'function') return held;
      const afterCommit: (() => void)[] = [];
      try {
        const result = await dk.transaction(store, async (tx) => {
          const beforePrefs = await dk.getPrefs(tx, gate.phoneNumber);
          const working = await workingFiles(gate.phoneNumber, gate.systemFamily, tx);
          const ctx: EditContext = {
            systemFamily: gate.systemFamily,
            beforeFiles: working?.files ?? null,
            beforeMode: working?.mode ?? null,
            tx,
          };
          const out = await fn(ctx);
          if (out[0] < 300) {
            const known = ctx.afterFiles
              ? { files: ctx.afterFiles, mode: ctx.afterMode ?? null }
              : undefined;
            const was = ctx.beforeFiles ? { files: ctx.beforeFiles, mode: ctx.beforeMode } : null;
            await logChange(session, gate, entry, was, null, known, tx, {
              deferLog: (fn) => afterCommit.push(fn),
              beforePrefs,
            });
          }
          return out;
        });
        for (const fn of afterCommit) fn();
        return result;
      } finally {
        if (typeof held === 'function') held();
      }
    });
  }
  const pick = (obj: Record<string, unknown>, keys: string[]) =>
    Object.fromEntries(keys.map((key) => [key, obj[key] ?? null]));
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const LATER_CHANGE = 'a later change touched the same data. Revert that change first.';
  const workingCopyOf = (before: ModedFiles | null): ModedFiles => {
    if (!before) throw dk.httpError('There is no working copy. Pull residents from the gate.', 409);
    return before;
  };
  /**
   * The working-copy files with a values patch undone (only those that change), and the area-code mode of the
   * rebuilt state.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param before - State or files before the change.
   * @param values - Decoded working-copy values.
   * @returns Promise resolving to `{ files: BoardFiles; mode: AreaCodeMode }`.
   * @throws HTTP 409 error on invalid input or conflict.
   */
  async function filesWithValuesUndone(
    gate: Gate,
    before: ModedFiles,
    values: ValuesPatch,
    curPrefs: GatePrefs,
    tx: dk.Store = store,
  ): Promise<{ files: BoardFiles; mode: AreaCodeMode; revertedUnlockedRelays: (1 | 2)[] }> {
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const triad = adapter.layout === 'series30-triad';
    const caps = capsOf(gate);
    const currentFiles = triad
      ? dk.deriveIntendedBoardFiles(before.files, caps, curPrefs.tracker).files
      : before.files;
    const currentState = adapter.directory.decodeWorking(currentFiles, before.mode);
    const undone = dk.undoValues(currentState, values);
    if (!undone) throw dk.httpError(`Cannot revert: ${LATER_CHANGE}`, 409);
    const revertedUnlockedRelays: (1 | 2)[] = [];
    const preservedRawRelays: (1 | 2)[] = [];
    if (triad) {
      for (const relay of [1, 2] as const) {
        const key = relay === 1 ? 'relay1Time' : 'relay2Time';
        const curIntended = currentState.settings[key] ?? '0';
        const targetIntended = undone.settings[key] ?? '0';
        const isReverted =
          values.settings && Object.hasOwn(values.settings, key) && targetIntended !== curIntended;
        if (!isReverted) {
          preservedRawRelays.push(relay);
          continue;
        }
        if (!dk.isTrackerRelayLocked(relay, caps, curPrefs.tracker)) {
          revertedUnlockedRelays.push(relay);
          continue;
        }
        if (targetIntended === '0' && curIntended !== '0') {
          throw dk.httpError(
            `Relay ${relay} strike time is locked to 0s while Tracker ${relay} is on. Turn Tracker ${relay} off first.`,
            409,
          );
        }
      }
    }
    const work = await dk.readCacheFiles(tx, gate.phoneNumber);
    const baseFiles = dk.extractFiles(adapter, work, 'base');
    const baseMode = dk.extractMode(adapter, work, 'base');
    const workingSecrets = adapter.directory.extractWorkingSecrets
      ? (await dk.loadWorkingSecrets(tx, gate.phoneNumber)).secrets
      : null;
    let built: BoardFiles;
    try {
      built = adapter.directory.buildFiles(baseFiles, baseMode, undone, {
        masterCode: gate.masterCode,
        ...(workingSecrets ? { secrets: workingSecrets } : {}),
      });
    } catch (err) {
      throw dk.httpError(`Cannot revert: ${(err as Error).message}`, 409);
    }
    // Preserve raw strike-time bytes for relays whose intended time was not reverted (so reverting unrelated fields
    // never clobbers raw '0' under a remembered time).
    if (triad && preservedRawRelays.length > 0 && built['names.bin'] && before.files['names.bin']) {
      const nextNames = Buffer.from(built['names.bin']);
      const prevNames = before.files['names.bin'];
      for (const relay of preservedRawRelays) {
        const offset = dk.TRACKER_STRIKE_OFFSETS[relay];
        if (offset < nextNames.length && offset < prevNames.length) {
          nextNames[offset] = prevNames[offset] ?? 0;
        }
      }
      built = { ...built, 'names.bin': nextNames };
    }
    const files: BoardFiles = {};
    for (const name of adapter.cacheFiles) {
      const next = built[name];
      const prev = before.files[name];
      if (next && (!prev || !next.equals(prev))) files[name] = next;
    }
    return { files, mode: undone.areaCodeMode, revertedUnlockedRelays };
  }
  /**
   * The prefs change that undoes `change` (refused when a later change touched the same prefs).
   * Compares and restores only public Tracker switches, ignoring server-only marker fields.
   */
  function prefsUndoFrom(curPrefs: GatePrefs, change: PrefsChange): PrefsChange {
    const project = (obj: Record<string, unknown>): Record<string, unknown> => {
      if (!Object.hasOwn(obj, 'tracker')) return obj;
      const switches = publicTrackerSwitches(
        obj.tracker as Partial<GateTracker> | null | undefined,
      );
      return { ...obj, tracker: switches ?? null };
    };
    const nowProjected = project({ ...curPrefs });
    const afterProjected = project(change.after);
    const beforeProjected = project(change.before);
    const keys = Object.keys(change.after);
    if (keys.some((key) => !same(nowProjected[key], afterProjected[key]))) {
      throw dk.httpError(
        `Cannot revert ${keys.map((key) => PREF_LABELS[key] || key).join(', ')}: ${LATER_CHANGE}`,
        409,
      );
    }
    return { before: afterProjected, after: beforeProjected };
  }
  /**
   * Undoes one history entry in the working copy (and prefs) only; the gate changes on the next Send.
   * Refused when a later change touched the same values or prefs, or for frozen pre-2026-11-12 byte-patch rows (409).
   */
  async function revertEvent(
    session: Session,
    gate: Gate,
    id: string,
    claim?: () => Reply | (() => void),
  ): Promise<Reply> {
    const { event: entry, revertedBy: done } = await dk.historyEvent(store, gate.phoneNumber, id);
    if (!entry) return [404, { error: 'History entry not found' }];
    if (!entry.values && !entry.prefs) {
      if (entry.files)
        return [
          409,
          {
            error:
              'This older history entry uses a legacy patch format and can no longer be reverted.',
          },
        ];
      return [400, { error: 'This entry has nothing to revert' }];
    }
    if (done)
      return [
        409,
        { error: `Already reverted by ${typeof done.user === 'string' ? done.user : ''}` },
      ];
    const phoneKey = dk.phoneDigits(gate.phoneNumber);
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const triad = adapter.layout === 'series30-triad';
    const rawValues = entry.values as ValuesPatch | undefined;
    const rawPrefsChange = entry.prefs as PrefsChange | undefined;
    const prelimPrefs = rawPrefsChange
      ? prefsUndoFrom(await prefsOf(gate.phoneNumber), rawPrefsChange)
      : null;
    if (gate.role !== 'admin' && prelimPrefs) {
      const touchesAdminOnly = (['requireStrongAdmin', 'residentPortal', 'alerts'] as const).some(
        (key) => !same(prelimPrefs.before[key], prelimPrefs.after[key]),
      );
      if (touchesAdminOnly) {
        throw dk.httpError(
          'Admin access is required to revert security, alert, or portal preferences.',
          403,
        );
      }
    }
    const prelimBefore = await workingFiles(gate.phoneNumber, gate.systemFamily);
    const wholeCopy =
      Boolean(rawValues?.layout?.dirDigits) ||
      Boolean(
        rawValues?.layout?.areaCodeMode &&
        prelimBefore &&
        rawValues.layout.areaCodeMode[0] !== prelimBefore.mode,
      ) ||
      entry.what === 'reset' ||
      entry.what === 'restore';
    const held = wholeCopy ? claim?.() : undefined;
    if (held && typeof held !== 'function') return held;
    const afterCommit: (() => void)[] = [];
    try {
      const { event, cache } = await dk.transaction(store, async (tx) => {
        await dk.one(tx, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR UPDATE', [
          phoneKey,
        ]);
        const curRow = await dk.one<{ data: GatePrefs }>(
          tx,
          'SELECT data FROM prefs WHERE phone = $1 FOR UPDATE',
          [phoneKey],
        );
        const curPrefs: GatePrefs = curRow ? curRow.data : {};
        const caps = capsOf(gate);
        const before = await workingFiles(gate.phoneNumber, gate.systemFamily, tx);
        const prefs = rawPrefsChange ? prefsUndoFrom(curPrefs, rawPrefsChange) : null;
        // For pre-Stage-3 entries that changed a Tracker switch and its strike time together, ignore the stored
        // strike-time pair and let the switch rule handle it.
        let effectiveValues: ValuesPatch | null = rawValues ?? null;
        if (
          triad &&
          effectiveValues?.settings &&
          prefs &&
          (Object.hasOwn(prefs.before, 'tracker') || Object.hasOwn(prefs.after, 'tracker'))
        ) {
          const swBefore = publicTrackerSwitches(
            prefs.before.tracker as Partial<GateTracker> | null | undefined,
          );
          const swAfter = publicTrackerSwitches(
            prefs.after.tracker as Partial<GateTracker> | null | undefined,
          );
          const nextSettings = { ...effectiveValues.settings };
          for (const relay of [1, 2] as const) {
            const key = relay === 1 ? 'relay1Time' : 'relay2Time';
            const swKey = relay === 1 ? 'tracker1' : 'tracker2';
            const activeBefore = Boolean(swBefore?.enabled && swBefore[swKey]);
            const activeAfter = Boolean(swAfter?.enabled && swAfter[swKey]);
            if (activeBefore !== activeAfter && Object.hasOwn(nextSettings, key)) {
              delete nextSettings[key];
            }
          }
          const copy: ValuesPatch = { ...effectiveValues };
          if (Object.keys(nextSettings).length > 0) copy.settings = nextSettings;
          else delete copy.settings;
          effectiveValues = Object.keys(copy).length > 0 ? copy : null;
        }
        const valued = effectiveValues
          ? await filesWithValuesUndone(gate, workingCopyOf(before), effectiveValues, curPrefs, tx)
          : null;
        const restored: BoardFiles = { ...valued?.files };
        const restoredMode = valued ? valued.mode : (before?.mode ?? null);
        const modeChanged = Boolean(before && restoredMode !== before.mode);
        const revertedUnlockedRelays =
          triad && valued?.revertedUnlockedRelays.length
            ? valued.revertedUnlockedRelays
            : undefined;
        if (Object.keys(restored).length || modeChanged || revertedUnlockedRelays) {
          await dk.writeCacheFiles(
            tx,
            gate.phoneNumber,
            restored,
            restoredMode,
            revertedUnlockedRelays ? { explicitRelays: revertedUnlockedRelays } : undefined,
          );
        }
        if (prefs) {
          const patch: Record<string, unknown> = Object.fromEntries(
            Object.entries(prefs.after).map(([k, v]) => [k, v ?? undefined]),
          );
          if (Object.hasOwn(prefs.after, 'tracker')) {
            const targetSwitches = publicTrackerSwitches(
              prefs.after.tracker as Partial<GateTracker> | null | undefined,
            );
            const reconciled = await dk.reconcileTrackerOnSwitch(
              tx,
              gate.phoneNumber,
              targetSwitches,
              caps,
            );
            patch.tracker = reconciled.tracker;
            Object.assign(patch, trackerUnsentPatch(curPrefs.tracker, reconciled.tracker));
          }
          await dk.setPrefs(tx, gate.phoneNumber, patch);
        }
        const ev = await logChange(
          session,
          gate,
          {
            action: 'revert',
            revertOf: id,
            summary: `Reverted: ${typeof entry.summary === 'string' ? entry.summary : ''}`,
            ...((entry.what === 'reset' || entry.what === 'restore') && { what: entry.what }),
          },
          before,
          prefs,
          undefined,
          tx,
          { deferLog: (fn) => afterCommit.push(fn), beforePrefs: curPrefs },
        );
        return { event: ev, cache: await dk.cacheStatus(tx, gate.phoneNumber) };
      });
      for (const fn of afterCommit) fn();
      return [200, { id: event && event.id, cache }];
    } finally {
      if (typeof held === 'function') held();
    }
  }
  /**
   * Saves (or, blank, clears) the local note of a directory code and records the change in history.
   *
   * @param session - Authenticated user or API-key session.
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param code - Directory code, HTTP status code, or verification code.
   * @param note - `unknown` value.
   * @param [why] - Why.
   * @returns Promise resolving to `string`.
   */
  async function saveNote(
    session: Session,
    gate: Gate,
    code: string,
    note: unknown,
    why = '',
    db: dk.Store = store,
  ): Promise<string> {
    const before = await dk.getNote(db, gate.phoneNumber, code);
    const after = await dk.setNote(db, gate.phoneNumber, code, note, session.user);
    if (before !== after) {
      const summary = `${after ? 'Changed' : 'Cleared'} the note for directory code ${code}${why}`;
      await dk.addEvent(db, gate.phoneNumber, {
        user: session.user,
        action: 'note',
        summary,
        details: [
          {
            key: code,
            label: `Directory code ${code}`,
            change: 'changed',
            fields: [{ field: 'Note', from: before, to: after }],
          },
        ],
      });
      logger('change').info`Gate ${gate.phoneNumber}: ${summary} by ${session.user}`;
    }
    return after;
  }
  /**
   * After an entry is deleted or its code removed, its note goes too.
   *
   * @param session - Authenticated user or API-key session.
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param code - Directory code, HTTP status code, or verification code.
   * @param out - HTTP `[status, body]` reply from the delete operation.
   * @returns HTTP `[status, body]` reply tuple.
   */
  async function dropNote(
    session: Session,
    gate: Gate,
    code: string,
    out: Reply,
    db: dk.Store = store,
  ): Promise<Reply> {
    if (out[0] < 300) await saveNote(session, gate, code, '', ' (entry deleted)', db);
    return out;
  }
  /**
   * Computes human-readable From -> To changes between the gate's base copy (last pull) and the current working copy.
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @param [opts] - allRows: the whole list, not cut at 200 rows.
   * @returns Promise resolving to the list of unsent `RecordChange[]` items.
   */
  async function workingCopyDiff(
    phone: string,
    opts?: { allRows?: boolean },
  ): Promise<RecordChange[]> {
    const family = await dk.getGateFamily(store, phone);
    const adapter = dk.getFamilyAdapter(family);
    const files = await dk.readCacheFiles(store, phone);
    const base = dk.extractFiles(adapter, files, 'base');
    const current = dk.extractFiles(adapter, files, 'data');
    return adapter.directory.changeDetails(
      base,
      dk.extractMode(adapter, files, 'base'),
      current,
      dk.extractMode(adapter, files, 'data'),
      opts,
    );
  }
  return {
    PREF_LABELS,
    changeDetails,
    profileEditRefusal,
    refuseProfileEdit,
    logChange,
    withHistory,
    pick,
    same,
    revertEvent,
    saveNote,
    dropNote,
    workingCopyDiff,
  };
}

/**
 * Saving the gate's preferences, including an Area codes change that converts the working copy.
 *
 * @param deps - Injected module dependencies.
 * @param working - Decoded working-copy state.
 * @returns Operation result.
 */
function createPrefsEditor(deps: ContextModule, working: WorkingCopy) {
  const {
    AREA_CODE_SETTINGS,
    areaCodesFallback,
    capsOf,
    GATE_CONFIG_KEYS,
    objectField,
    openableRelaysFor,
    store,
  } = deps;
  const { applyToCache, WORK_FILES, workingBuffers } = working;
  /**
   * Validates and saves gate-scoped prefs. was: the saved prefs. Returns [status, merged prefs].
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param body - Parsed JSON request body.
   * @param was - The saved prefs.
   * @returns HTTP `[status, body]` reply tuple.
   * @throws Error when validation or the underlying operation fails.
   */
  async function savePrefs(
    gate: Gate,
    body: Body,
    was: GatePrefs,
    tx: dk.Store = store,
    opts?: { expectedRevision?: string },
  ): Promise<Reply> {
    checkExpectedRevision(opts?.expectedRevision, computePrefsRevision(store.key, was));
    const caps = capsOf(gate);
    const prefs: Partial<GatePrefs> = {};
    if (body.adminPhone !== undefined)
      prefs.adminPhone = dk.bodyText(body.adminPhone, 'adminPhone').trim().slice(0, 30);
    if (body.requireStrongAdmin !== undefined) {
      if (gate.role !== 'admin')
        throw dk.httpError('Only a gate admin can change admin security policy.', 403);
      if (typeof body.requireStrongAdmin === 'boolean')
        prefs.requireStrongAdmin = body.requireStrongAdmin;
    }
    if (body.residentPortal !== undefined && gate.role !== 'admin') {
      throw dk.httpError('Only a gate admin can change Resident Portal settings.', 403);
    }
    if (body.alerts !== undefined) {
      if (gate.role !== 'admin')
        throw dk.httpError('Only a gate admin can change gate alert settings.', 403);
      const rawAlerts = objectField(body, 'alerts');
      if (!rawAlerts) throw dk.httpError('Gate alert settings must be an object');
      const existingAlerts = dk.normalizeGateAlertSettings(was.alerts);
      const mergedAlerts: Record<string, unknown> = { ...existingAlerts, ...rawAlerts };
      if (
        rawAlerts.repeatedDenied &&
        typeof rawAlerts.repeatedDenied === 'object' &&
        !Array.isArray(rawAlerts.repeatedDenied)
      ) {
        const rd = rawAlerts.repeatedDenied as Record<string, unknown>;
        const checkedRd: Record<string, unknown> = { ...rd };
        if (rd.threshold !== undefined && rd.threshold !== null) {
          checkedRd.threshold = dk.bodyInt(rd.threshold, 'threshold', {
            min: 2,
            max: 20,
            message: 'Repeated denied threshold must be an integer between 2 and 20',
          });
        } else {
          delete checkedRd.threshold;
        }
        if (rd.windowMinutes !== undefined && rd.windowMinutes !== null) {
          checkedRd.windowMinutes = dk.bodyInt(rd.windowMinutes, 'windowMinutes', {
            min: 1,
            max: 120,
            message: 'Repeated denied window must be an integer between 1 and 120 minutes',
          });
        } else {
          delete checkedRd.windowMinutes;
        }
        mergedAlerts.repeatedDenied = {
          ...existingAlerts.repeatedDenied,
          ...checkedRd,
        };
      }
      prefs.alerts = dk.normalizeGateAlertSettings(mergedAlerts);
    }
    const features = objectField(body, 'features');
    if (features) {
      prefs.features = {
        floors:
          features.floors !== undefined
            ? features.floors !== false
            : was.features?.floors !== false,
        elevators:
          features.elevators !== undefined
            ? features.elevators !== false
            : was.features?.elevators !== false,
      };
    }
    const tracker = objectField(body, 'tracker');
    const mergedTracker = tracker
      ? (() => {
          const wasSwitches = publicTrackerSwitches(was.tracker) ?? {
            enabled: false,
            tracker1: false,
            tracker2: false,
          };
          const tracker1 =
            tracker.tracker1 !== undefined ? tracker.tracker1 === true : wasSwitches.tracker1;
          const tracker2 =
            tracker.tracker2 !== undefined ? tracker.tracker2 === true : wasSwitches.tracker2;
          const enabled =
            tracker.enabled !== undefined ? tracker.enabled === true : wasSwitches.enabled;
          return { enabled, tracker1, tracker2 };
        })()
      : null;
    // Without Tracker, a request that leaves it as stored changes nothing, one that turns it off is saved as with
    // Tracker, and any other is refused.
    let trackerChange = Boolean(mergedTracker);
    if (!caps.supportsTracker && body.tracker !== undefined) {
      const incoming = canonicalTrackerIntent(
        mergedTracker ?? { enabled: false, tracker1: false, tracker2: false },
      );
      if (sameTrackerIntent(incoming, trackerIntentFromPrefs(was))) trackerChange = false;
      else if (incoming.enabled)
        throw dk.httpError(dk.profileUnsupportedMessage(gate, 'supportsTracker'), 409);
    }
    const trackerSwitches = mergedTracker && trackerChange ? mergedTracker : null;
    if (trackerSwitches) prefs.tracker = trackerSwitches;
    if (body.residentPortal !== undefined) {
      const rawPortal = objectField(body, 'residentPortal');
      const checkedPortal: Record<string, unknown> = rawPortal ? { ...rawPortal } : {};
      if (rawPortal) {
        if (rawPortal.pulseSeconds !== undefined && rawPortal.pulseSeconds !== null) {
          checkedPortal.pulseSeconds = dk.bodyInt(rawPortal.pulseSeconds, 'pulseSeconds');
        } else {
          delete checkedPortal.pulseSeconds;
        }
        if (rawPortal.maxRerollsPerDay !== undefined && rawPortal.maxRerollsPerDay !== null) {
          checkedPortal.maxRerollsPerDay = dk.bodyInt(
            rawPortal.maxRerollsPerDay,
            'maxRerollsPerDay',
          );
        } else {
          delete checkedPortal.maxRerollsPerDay;
        }
        if (rawPortal.buzzRelays !== undefined && rawPortal.buzzRelays !== null) {
          if (!Array.isArray(rawPortal.buzzRelays)) {
            throw dk.httpError('buzzRelays must be a list of relay numbers', 400);
          }
          for (const item of rawPortal.buzzRelays) {
            dk.bodyInt(item, 'buzzRelays');
          }
        } else {
          delete checkedPortal.buzzRelays;
        }
      }
      prefs.residentPortal = dk.normalizeResidentPortalPrefs(
        { ...(was.residentPortal || {}), ...checkedPortal },
        gate.systemFamily,
        await openableRelaysFor(gate, { ...was, ...prefs }, tx),
      );
    }
    /**
     * Only the relays given change (the Relays page saves one name at a time). Relays 0-2 always; Tracker relays
     * 3-18 only when named. On families whose relay labels live on the board (Series 1812), any relayLabels
     * payload is refused 409 pointing to PUT /settings.
     */
    const labelsOnBoard = dk.getFamilyAdapter(gate.systemFamily).relays.labelsNeedWorkingFiles;
    if (labelsOnBoard && body.relayLabels !== undefined) {
      throw dk.httpError(
        'Relay names for this gate are stored on the board. Update them via PUT /settings instead.',
        409,
      );
    }
    const relayLabels = objectField(body, 'relayLabels');
    if (relayLabels) {
      const merged: Record<string, unknown> = { ...(was.relayLabels || {}), ...relayLabels };
      const labelEntries: [string, string][] = Array.from(
        { length: 19 },
        (_, relay): [string, string] => {
          const key = String(relay);
          const raw = merged[key];
          const text = typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : '';
          return [key, text.trim().slice(0, 24)];
        },
      ).filter(([k, v]) => Number(k) <= 2 || v);
      prefs.relayLabels = Object.fromEntries(labelEntries);
    }
    if (body.deviceAssociation !== undefined) {
      prefs.deviceAssociation = dk.normalizeDeviceAssociation(body.deviceAssociation);
    }
    const gateConfig = objectField(body, 'gateConfig');
    if (gateConfig) {
      const existingAreaCodes = String(was.gateConfig?.areaCodes ?? '')
        .trim()
        .slice(0, 40);
      if (!caps.supportsAreaCodes && gateConfig.areaCodes !== undefined) {
        const incomingAreaCodes = (
          typeof gateConfig.areaCodes === 'string'
            ? gateConfig.areaCodes
            : typeof gateConfig.areaCodes === 'number'
              ? String(gateConfig.areaCodes)
              : ''
        )
          .trim()
          .slice(0, 40);
        if (incomingAreaCodes !== existingAreaCodes) {
          throw dk.httpError(dk.profileUnsupportedMessage(gate, 'supportsAreaCodes'), 409);
        }
      }
      const nextGateConfig = gateConfigFrom(
        caps.supportsAreaCodes ? gateConfig : { ...gateConfig, areaCodes: existingAreaCodes },
        was.gateConfig,
      );
      if (antiPassBackOn(nextGateConfig) && !antiPassBackOn(was.gateConfig) && !caps.supportsApb) {
        throw dk.httpError(dk.profileUnsupportedMessage(gate, 'supportsApb'), 409);
      }
      prefs.gateConfig = nextGateConfig;
    }
    return dk.transaction(tx, async (db) => {
      if (gateConfig && caps.supportsAreaCodes && gateConfig.areaCodes !== undefined) {
        // A blank setting converts to the fallback, so the fallback is what the board must be able to hold.
        const setting = prefs.gateConfig?.areaCodes || areaCodesFallback(gate);
        const wasSetting = dk.toText(was.gateConfig?.areaCodes).trim() || areaCodesFallback(gate);
        const mode = dk.areaCodeLimit(setting);
        if (mode !== dk.areaCodeLimit(wasSetting) && !caps.areaCodeModes.includes(mode)) {
          throw dk.httpError(`This gate's board cannot be set to ${setting}`, 409);
        }
        await applyAreaCodeSetting(gate.phoneNumber, setting, db);
      }
      if (trackerSwitches) {
        const reconciled = await dk.reconcileTrackerOnSwitch(
          db,
          gate.phoneNumber,
          trackerSwitches,
          caps,
        );
        prefs.tracker = reconciled.tracker;
        Object.assign(prefs, trackerUnsentPatch(was.tracker, reconciled.tracker));
      } else if (was.tracker) {
        prefs.tracker = dk.normalizeTracker(was.tracker);
      }
      const saved = await dk.setPrefs(db, gate.phoneNumber, prefs);
      return [200, saved];
    });
  }
  /**
   * The gate configuration's values from a request, trimmed (each up to 40 characters), with Anti-Pass Back upper-cased.
   * Throws 400 on a bad Area codes value.
   *
   * @param raw - Raw unparsed input.
   * @returns `Record<string, string>` result.
   * @throws HTTP 400 error on invalid input or conflict.
   */
  function gateConfigFrom(
    raw: Record<string, unknown>,
    base?: Partial<GateConfig>,
  ): Record<string, string> {
    const cfg = Object.fromEntries(
      GATE_CONFIG_KEYS.map((key) => [
        key,
        raw[key] !== undefined ? configValue(raw[key], key) : configValue(base?.[key]),
      ]),
    );
    cfg.antiPassBack = (cfg.antiPassBack ?? '').toUpperCase();
    if (cfg.areaCodes && !AREA_CODE_SETTINGS.includes(cfg.areaCodes)) {
      throw dk.httpError(`Area codes must be ${AREA_CODE_SETTINGS.join(' or ')}`);
    }
    return cfg;
  }
  /**
   * Converts the working copy to the names.bin/phone.bin layout of the "Area codes" setting (see
   * convertAreaCodeMode). Returns the working copy before, when a file or its area-code mode changed (else null); throws
   * 409 when it can't convert.
   * "10 Area Codes" needs 10 or fewer area codes in use. On a gate whose base names.bin is 63,104 bytes a 10-mode result
   * is stored in that length too, because the working copy must rebuild from its base byte for byte.
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @param setting - `string` value.
   * @returns Promise resolving to `BoardBuffers | null`.
   * @throws HTTP 409 error on invalid input or conflict.
   */
  async function applyAreaCodeSetting(
    phone: string,
    setting: string,
    tx: dk.Store = store,
  ): Promise<BoardBuffers | null> {
    const before = await workingBuffers(phone, tx);
    if (!before) return null; // no working copy yet
    const ctx: EditContext = {
      beforeFiles: dk.fromBoardBuffers(before),
      beforeMode: before.areaCodeMode,
      tx,
    };
    const baseIs10Length =
      (await dk.readBaseFiles(tx, phone))?.files['names.bin']?.length === dk.NAMES_10_LENGTH;
    const inBaseLength = (bufs: BoardBuffers): BoardBuffers =>
      baseIs10Length && bufs.areaCodeMode === 10 && bufs.names.length === dk.FULLHTTP_NAMES_LEN
        ? { ...bufs, names: dk.namesFromWire(bufs.names, dk.NAMES_10_LENGTH) }
        : bufs;
    try {
      await applyToCache(
        phone,
        (bufs) => inBaseLength(dk.convertAreaCodeMode(bufs, dk.areaCodeLimit(setting))),
        ctx,
      );
    } catch (err) {
      throw dk.httpError((err as Error).message, 409);
    }
    const afterFiles = ctx.afterFiles;
    const afterMode = ctx.afterMode ?? null;
    return afterFiles &&
      (afterMode !== before.areaCodeMode ||
        WORK_FILES.some((file) => {
          const next = afterFiles[`${file}.bin`];
          return !next || !next.equals(before[file]);
        }))
      ? before
      : null;
  }
  return { savePrefs, gateConfigFrom, applyAreaCodeSetting };
}

/** A gate-configuration value as it is stored: trimmed, cut to 40 characters, and trimmed again. */
const configValue = (raw: unknown, field?: string): string =>
  (field ? dk.bodyText(raw, field) : dk.toText(raw)).trim().slice(0, 40).trim();

// Whether a normalized gate configuration has Anti-Pass Back enabled.
export const antiPassBackOn = (cfg: { antiPassBack?: unknown } | undefined): boolean =>
  cfg?.antiPassBack === 'Y';

/**
 * Create editing.
 *
 * @param deps - Injected module dependencies.
 * @returns Operation result.
 */
export function createEditing(deps: ContextModule) {
  const working = createWorkingCopy(deps);
  const history = createHistoryLog(deps, working);
  const prefs = createPrefsEditor(deps, working);
  const {
    applyToCache,
    cameraTransactions,
    editOpts,
    editorResidents,
    gateData,
    gateSettings,
    saveSettings,
    sendFile,
    TX_PAGE,
    TX_PAGE_MAX,
    workingBuffers,
    workingFiles,
  } = working;
  const {
    changeDetails,
    dropNote,
    logChange,
    pick,
    PREF_LABELS,
    profileEditRefusal,
    refuseProfileEdit,
    revertEvent,
    same,
    saveNote,
    withHistory,
    workingCopyDiff,
  } = history;
  const { applyAreaCodeSetting, gateConfigFrom, savePrefs } = prefs;

  /** Transforms a gate's working-copy files inside `withHistory` via its family adapter and saves changed files. */
  async function applyFilesToCache(
    phone: string,
    systemFamily: SystemFamily,
    transform: (
      files: BoardFiles,
      mode: AreaCodeMode | null,
    ) => { files: BoardFiles; mode: AreaCodeMode | null },
    ctx: EditContext,
  ): Promise<[number, { changed: Record<string, number[]>; cache: CacheStatus }]> {
    const adapter = dk.getFamilyAdapter(systemFamily);
    const db = ctx.tx;
    let beforeFiles = ctx.beforeFiles;
    let beforeMode = ctx.beforeMode;
    if (!beforeFiles || !adapter.cacheFiles.every((name) => Buffer.isBuffer(beforeFiles?.[name]))) {
      const work = await dk.readCacheFiles(db, phone);
      beforeFiles = dk.extractFiles(adapter, work, 'data');
      beforeMode = dk.extractMode(adapter, work, 'data');
    }
    const out = transform(beforeFiles, beforeMode);
    const changedNames = adapter.cacheFiles.filter((name) => {
      const next = out.files[name];
      const prev = beforeFiles[name];
      return !next || !prev || !next.equals(prev);
    });
    ctx.afterFiles = out.files;
    ctx.afterMode = out.mode;
    if (!changedNames.length && out.mode === beforeMode) {
      return [200, { changed: {}, cache: await dk.cacheStatus(db, phone) }];
    }
    const saved = await dk.saveCacheFiles(db, phone, out.files, out.mode);
    return [
      200,
      {
        changed: Object.fromEntries(changedNames.map((name) => [name, saved.blocks[name] ?? []])),
        cache: saved.status,
      },
    ];
  }

  /** Applies a resident edit inside `withHistory` via the gate's family adapter (shared by staff, portal, and account phone sync). */
  async function editResidentInCache(
    phone: string,
    directoryCode: string,
    fields: Omit<ResidentEdit, 'directoryCode'>,
    opts: Awaited<ReturnType<typeof editOpts>>,
    ctx: EditContext,
  ): Promise<Reply> {
    const family = ctx.systemFamily ?? (await dk.getGateFamily(ctx.tx, phone));
    const adapter = dk.getFamilyAdapter(family);
    return applyFilesToCache(
      phone,
      family,
      (files, mode) => adapter.directory.updateResident(files, mode, directoryCode, fields, opts),
      ctx,
    );
  }

  /** Renders and sends a pre-filled `ResidentInstructions.pdf` with a sanitized Content-Disposition filename. */
  async function sendInstructionsPdf(
    reply: FastifyReply,
    info: {
      residentName: string;
      directoryCode: string;
      entryCode: string;
      adminPhone: string;
      grantAccessDigit: string;
    },
  ) {
    const pdf = await dk.fillResidentInstructionsPdf(info);
    const slug = [info.directoryCode, info.residentName]
      .filter(Boolean)
      .join('-')
      .replace(/[^A-Za-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40);
    const filename = slug ? `ResidentInstructions-${slug}.pdf` : 'ResidentInstructions.pdf';
    return reply
      .code(200)
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `attachment; filename="${filename}"`)
      .send(Buffer.from(pdf));
  }

  return {
    gateData,
    cameraTransactions,
    TX_PAGE,
    TX_PAGE_MAX,
    gateSettings,
    saveSettings,
    editorResidents,
    saveNote,
    dropNote,
    applyToCache,
    applyFilesToCache,
    editResidentInCache,
    sendInstructionsPdf,
    PREF_LABELS,
    workingFiles,
    workingBuffers,
    changeDetails,
    profileEditRefusal,
    refuseProfileEdit,
    logChange,
    withHistory,
    pick,
    same,
    revertEvent,
    savePrefs,
    gateConfigFrom,
    applyAreaCodeSetting,
    editOpts,
    sendFile,
    workingCopyDiff,
  };
}

export type EditingModule = ReturnType<typeof createEditing>;
