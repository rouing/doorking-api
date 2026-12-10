/**
 * @module web/editing
 *
 * The working copy: gate data views, settings, relays, edits with History, reverts and preferences.
 */
import type { FastifyReply } from 'fastify';
import * as dk from '../index.ts';
import type { RcvRecord } from '../src/board-files.ts';
import type { TxRow } from '../src/camera-settings.ts';
import type { BoardBuffers, ResidentEdit } from '../src/residents-edit.ts';
import type { Patch, RecordChange } from '../src/audit.ts';
import type { ValuesPatch, WorkingState } from '../src/gate-state.ts';
import type { CacheStatus } from '../src/gate-cache.ts';
import type { GateSetting } from '../src/gate-settings.ts';
import type { BoardFiles, DeviceRange, GatePrefs, GateTracker, SystemFamily, TransactionRow } from '../src/types.ts';
import type { Body, Gate, PrefsChange, Reply, Session } from './context.ts';
import type { ContextModule } from './context.ts';
import { logger } from '../src/logging.ts';

/**
 * Transactions from the saved history (see tx-history.ts), with resident names looked up in the working copy's values
 * (gate_residents, gate_cards) by directory code, entry code or card. Card events take their Event Type from the
 * Device Association ranges, as DoorKing32 does. `pulledAt`: the last transactions pull (`null` when never read).
 */
export function loadData(
  pulledAt: Date | null,
  values: WorkingState | null,
  devices: DeviceRange[] | null | undefined = dk.DEFAULT_DEVICE_ASSOCIATION,
  history?: RcvRecord[] | null,
  relayLabels?: Partial<Record<string, string>>,
  systemFamily: SystemFamily = 'series30',
): { transactions: { updated: Date; rows: TransactionRow[] } | null } {
  if (!pulledAt) return { transactions: null };
  const txCodec = dk.getFamilyAdapter(systemFamily).transactions;
  type Who = { name: string; directoryCode: string };
  const by = { card: new Map<string | null, Who>(), entryCode: new Map<string | null, Who>(), directory: new Map<string | null, Who>() };
  for (const resident of values ? values.residents : []) {
    if (resident.entryCode) by.entryCode.set(resident.entryCode, resident);
    by.directory.set(resident.directoryCode, resident);
  }
  // A card assigned to a code with no directory entry still shows that code (with no name).
  for (const card of values ? values.cards : []) {
    if (card.directoryCode) by.card.set(card.cardNumber, by.directory.get(card.directoryCode) || { name: '', directoryCode: card.directoryCode });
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
        time: `${record.hour}:${String(record.minute).padStart(2, '0')} ${record.pm ? 'PM' : 'AM'}`,
        eventType: event.eventType === 'Cards' ? dk.deviceNameFor(devices, event.number as string) : event.eventType,
        number: event.number,
        lookup: event.lookup,
        name: who ? who.name : event.lookup === 'card' && values ? 'Unknown' : event.name,
        access: event.access,
        relay: event.relay,
        relays: txCodec.decodeRelayNumbers(record),
        apb: event.apb,
        directoryCode: who ? who.directoryCode : '',
        camera: dk.footageApplies(event),
        raw: record.raw,
      };
    });
  return { transactions: { updated: pulledAt, rows } };
}

/**
 * Runs fn (returning [status, body]) after the gate's earlier changes and records what it changed in the working copy.
 * ctx: the working copy before the change; applyToCache(..., ctx) uses it and records the result, so History needn't
 * build the files again.
 */
interface EditContext { before: BoardBuffers | null; after?: BoardBuffers; beforeFiles?: BoardFiles | null; afterFiles?: BoardFiles; tx: dk.Store }

/**
 * The gate's relay rules: which relays are Tracker command relays and tone clashes.
 *
 * @param deps - Injected module dependencies.
 * @returns Operation result.
 */
function createRelayRules(deps: ContextModule) {
  const { prefsOf, store } = deps;
  const TONE_NAMES: Record<string, string> = { ToneMomentary: 'Momentary', ToneHold: 'Hold', ToneRelease: 'Release', ToneHold1Hr: 'Hold 1 Hr' };
  /**
   * Tracker command relays: relay 1 with Tracker 1, relay 2 with Tracker 2 (their row is locked on the Relays page).
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @param [systemFamily] - Hardware family (resolved from `managed_gates` when omitted).
   * @returns Promise resolving to `number[]`.
   */
  async function commandRelays(phone: string, systemFamily?: SystemFamily): Promise<number[]> {
    const family = systemFamily ?? await dk.getGateFamily(store, phone);
    return dk.getFamilyAdapter(family).relays.commandRelays(await prefsOf(phone));
  }
  /**
   * Tone-open digits used by more than one tone of relays 0-2, e.g. "3 (Relay 0 Momentary, Relay 1 Hold)".
   * Relays in `skip` are left out.
   *
   * @param settings - Settings map or configuration.
   * @param skip - `number[]` value.
   * @returns `string[]` result.
   */
  function toneConflicts(settings: GateSetting[], skip: number[]): string[] {
    const uses = new Map<string, string[]>();
    for (const setting of settings) {
      const match = /^relay(\d)(Tone\w+)$/.exec(setting.key);
      if (!match || !setting.value || skip.includes(Number(match[1]))) continue;
      uses.set(setting.value, [...(uses.get(setting.value) || []), `Relay ${match[1]} ${TONE_NAMES[match[2]] || match[2]}`]);
    }
    return [...uses].filter(([, list]) => list.length > 1).map(([code, list]) => `${code} (${list.join(', ')})`);
  }
  return { commandRelays, toneConflicts };
}
type RelayRules = ReturnType<typeof createRelayRules>;

/**
 * Reading and changing the working copy: the pages' data, gate settings, duplicate checks and the board buffers.
 *
 * @param deps - Injected module dependencies.
 * @param relays - `RelayRules` value.
 * @returns Operation result.
 */
function createWorkingCopy(deps: ContextModule, relays: RelayRules) {
  const { defaults, effectiveRelayLabels, prefsOf, store } = deps;
  const { toneConflicts } = relays;
  /**
   * A page of the transaction list (the saved history, tx-history.ts; GET /data), with names from the working copy's
   * values and transactions.next for the older page.
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @param page - `{ before?: number; limit: number }` value.
   * @returns Promise resolving to the operation result.
   */
  const gateData = async (phone: string, page: { before?: number; limit: number }) => {
    const [prefs, tx, pulledAt, working, systemFamily, prevBoundaryRow] = await Promise.all([
      prefsOf(phone), dk.readTransactionPage(store, phone, page),
      dk.txPulledAt(store, phone), dk.loadWorkingState(store, phone),
      dk.getGateFamily(store, phone),
      page.before != null
        ? dk.one<{ raw: string; year: number }>(
          store,
          'SELECT raw, year FROM tx_history WHERE phone = $1 AND seq >= $2 ORDER BY seq ASC LIMIT 1',
          [dk.phoneDigits(phone), page.before],
        )
        : Promise.resolve(null),
    ]);
    const relayLabels = await effectiveRelayLabels(phone, { systemFamily, prefs });
    const data = loadData(pulledAt, working && working.state, prefs.deviceAssociation, tx.records, relayLabels, systemFamily);
    const hwRows = data.transactions?.rows || [];
    const apbEnabled = Boolean(working?.state.settings?.apbMode && working.state.settings.apbMode !== 'Off');
    const portalWindow = dk.PORTAL_HOLD_MATCH_WINDOW_MS;

    // Partition portal events cleanly across pages ([oldestHwTs, upperBound)) with no duplicates or gaps,
    // while fetching ±portalWindow boundary events as match anchors for hidePortalHoldNoise.
    let upperBound = Infinity;
    if (prevBoundaryRow) {
      const boundaryCodec = dk.getFamilyAdapter(systemFamily).transactions;
      const parsed = boundaryCodec.parseRaw(prevBoundaryRow.raw, prevBoundaryRow.year);
      if (boundaryCodec.hasValidDate(parsed)) upperBound = boundaryCodec.recordTime(parsed);
    }
    const oldestHwTs = tx.next != null && hwRows.length ? hwRows[hwRows.length - 1].ts : -Infinity;
    const hwTimestamps = hwRows.map((r) => r.ts).filter((ts) => ts > 0);
    const minHwTs = hwTimestamps.length ? Math.min(...hwTimestamps) : Infinity;
    const maxHwTs = hwTimestamps.length ? Math.max(...hwTimestamps) : -Infinity;

    const shouldLoadPortal = page.before == null || hwRows.length > 0;
    const portalLimit = Math.min(500, Math.max(200, page.limit));
    const afterTs = tx.next != null && Number.isFinite(minHwTs) ? Math.min(oldestHwTs, minHwTs) - portalWindow : undefined;
    const beforeTs = page.before != null
      ? (Number.isFinite(upperBound) ? Math.max(maxHwTs, upperBound) : maxHwTs) + portalWindow
      : undefined;
    const portalEvents = shouldLoadPortal
      ? await dk.listPortalEvents(store, phone, {
        limit: portalLimit,
        ...(afterTs !== undefined && Number.isFinite(afterTs) ? { after: new Date(afterTs).toISOString() } : {}),
        ...(beforeTs !== undefined && Number.isFinite(beforeTs) ? { before: new Date(beforeTs).toISOString() } : {}),
      })
      : [];

    const nameByCode = new Map((working?.state.residents || []).map((r) => [dk.noteKey(r.directoryCode), r.name]));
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
    const updated = data.transactions?.updated || (inPagePortal[0] ? new Date(inPagePortal[0].ts).toISOString() : new Date().toISOString());
    return { transactions: { updated, rows, next: tx.next }, apbEnabled };
  };
  /**
   * Every saved transaction, as the camera code needs it (time, event type, access).
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @returns Computed result.
   */
  const cameraTransactions = async (phone: string): Promise<TxRow[]> => {
    const [page, systemFamily] = await Promise.all([dk.readTransactionPage(store, phone), dk.getGateFamily(store, phone)]);
    const txCodec = dk.getFamilyAdapter(systemFamily).transactions;
    return page.records.filter((record) => txCodec.hasValidDate(record)).map((record) => {
      const { eventType, access } = txCodec.decodeEvent(record);
      const relays = txCodec.decodeRelayNumbers(record);
      return {
        ts: txCodec.recordTime(record),
        eventType,
        access,
        relay: relays.length ? relays[0] : null,
        ...(relays.length > 1 && { relays }),
      };
    });
  };
  const TX_PAGE = 2000;
  const TX_PAGE_MAX = 10000;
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
    const settingsFile = adapter.cacheFiles[0];
    const status = await dk.ensureCache(store, phone);
    const file = await dk.readCacheFile(store, phone, settingsFile);
    const hide = (value: string) => '•'.repeat(value.length);
    const baseSettings = adapter.settings.decodeSettings({ [settingsFile]: file.base });
    const fields = adapter.settings.decodeSettings({ [settingsFile]: file.data }).map((setting, i) => (setting.secret
      ? { ...setting, value: hide(setting.value), gate: hide(baseSettings[i]?.value ?? '') }
      : { ...setting, gate: baseSettings[i]?.value ?? '' }));
    return [200, {
      pulled: file.baseTime,
      saved: file.savedTime,
      cache: status,
      fields,
      systemFamily,
      boardInfo,
    }];
  }
  /**
   * A save that changes a tone-open digit is refused while two tones share a digit.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param changes - Map of setting keys to new values.
   * @param cmd - `number[]` value.
   * @returns HTTP `[status, body]` reply tuple.
   */
  async function saveSettings(gate: Gate, changes: Body, cmd: number[], db: dk.Store = store): Promise<Reply> {
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const settingsFile = adapter.cacheFiles[0];
    const file = await dk.readCacheFile(db, gate.phoneNumber, settingsFile);
    const { files: updatedFiles, changed } = adapter.settings.applySettingEdits({ [settingsFile]: file.data }, changes);
    const buffer = updatedFiles[settingsFile]!;
    if (!changed.length) return [400, { error: 'No changes to save' }];
    if (gate.systemFamily === 'series30' && Object.keys(changes).some((key) => /^relay\dTone/.test(key))) {
      const clash = toneConflicts(adapter.settings.decodeSettings({ [settingsFile]: buffer }), cmd);
      if (clash.length) return [400, { error: `Each tone-open digit can be used only once. Used more than once: ${clash.join('; ')}` }];
    }
    const { changedBlocks } = await dk.writeCacheFile(db, gate.phoneNumber, settingsFile, buffer);
    return [200, { changed, changedBlocks }];
  }
  /**
   * Refuses (409) a send while the working copy has a directory code, entry code or card held by more than one entry.
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @throws HTTP 409 error on invalid input or conflict.
   */
  async function refuseDuplicates(phone: string): Promise<void> {
    const dups = dk.findDuplicates(await readBuffers(phone));
    if (dups.length) {
      throw dk.httpError(`Fix these before sending: ${dups.map((duplicate) => duplicate.text).join('; ')}`, 409);
    }
  }
  /**
   * Residents/vendors read from and saved to the working copy (never the gate). The editor keys on the
   * directory code; the area-code table lets the UI offer existing area codes. Each row carries its local note.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @returns Promise resolving to the operation result.
   */
  async function editorResidents(gate: Gate) {
    const [notes, portals] = await Promise.all([dk.getNotes(store, gate.phoneNumber), dk.getResidentPortals(store, gate.phoneNumber)]);
    const { files: work, status: cache } = await dk.readCache(store, gate.phoneNumber);
    const names = work['names.bin'];
    const updated = new Date(Math.max(...Object.values(work).map((file) => file.savedTime.getTime())));
    const { rows: baseRows, unassignedCards } = dk.residentRows({ names: names.data, phone: work['phone.bin'].data, cards: work['cards.bin'].data });
    const rows = baseRows.map((resident) => {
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
    const areaCodes = dk.areaCodeUsage(names.data, work['phone.bin'].data);
    const emptyCodes = dk.emptySlots(names.data);
    const dirDigits = dk.namesDirDigits(names.data);
    const duplicates = dk.findDuplicates({ names: names.data, phone: work['phone.bin'].data, cards: work['cards.bin'].data });
    const toneField = dk.decodeGateSettings(names.data).find((field) => field.key === 'relay0ToneMomentary');
    const grantAccessDigit = toneField && toneField.value ? toneField.value : '9';
    return [200, { updated, rows, unassignedCards, areaCodes, emptyCodes, dirDigits, duplicates, grantAccessDigit, cache, pulled: names.baseTime, saved: names.savedTime }] as const;
  }
  const WORK_FILES: (keyof BoardBuffers)[] = ['names', 'phone', 'cards'];
  /**
   * The three working-copy buffers (throws when there is no working copy).
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @returns Promise resolving to `BoardBuffers`.
   */
  async function readBuffers(phone: string, db: dk.Store = store): Promise<BoardBuffers> {
    const work = await dk.readCacheFiles(db, phone);
    return { names: work['names.bin'].data, phone: work['phone.bin'].data, cards: work['cards.bin'].data };
  }
  /**
   * Reads the three working-copy buffers (or takes them from ctx.before, as withHistory read them), runs a transform,
   * and saves the result when it changed anything; ctx.after gets the result, for History.
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @param transform - `(bufs: BoardBuffers) => BoardBuffers` value.
   * @param [ctx] - `EditContext` value.
   * @returns Promise resolving to `[number, { changed: Record<string, number[]>; cache: CacheStatus }]`.
   */
  async function applyToCache(phone: string, transform: (bufs: BoardBuffers) => BoardBuffers, ctx?: EditContext):
    Promise<[number, { changed: Record<string, number[]>; cache: CacheStatus }]> {
    const db = ctx?.tx ?? store;
    const bufs = ctx?.before || await readBuffers(phone, db);
    const out = transform(bufs);
    const names = WORK_FILES.filter((file) => !out[file].equals(bufs[file]));
    if (ctx) ctx.after = out;
    if (!names.length) return [200, { changed: {}, cache: await dk.cacheStatus(db, phone) }];
    const saved = await dk.saveCacheFiles(db, phone, Object.fromEntries(WORK_FILES.map((file) => [`${file}.bin`, out[file]])));
    return [200, { changed: Object.fromEntries(names.map((name) => [`${name}.bin`, saved.blocks[`${name}.bin`]])), cache: saved.status }];
  }
  /**
   * Family-aware working-copy board files (`BoardFiles`), or null when there is no working copy yet (other failures throw).
   */
  async function workingFiles(phone: string, systemFamily?: SystemFamily, db: dk.Store = store): Promise<BoardFiles | null> {
    const family = systemFamily ?? await dk.getGateFamily(db, phone);
    const adapter = dk.getFamilyAdapter(family);
    try {
      const work = await dk.readCacheFiles(db, phone);
      return dk.extractFiles(adapter, work, 'data');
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
      return { names: work['names.bin'].data, phone: work['phone.bin'].data, cards: work['cards.bin'].data };
    } catch (err) {
      if ((err as { status?: unknown }).status === 404) return null;
      throw err;
    }
  }
  /**
   * Area-code slot limit from the gate's saved "Area codes" setting.
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @returns Computed result.
   */
  const editOpts = async (gate: Gate) => ({
    areaCodeSlots: dk.areaCodeLimit(((await prefsOf(gate.phoneNumber)).gateConfig || {}).areaCodes || defaults.areaCodes),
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
  return { gateData, cameraTransactions, TX_PAGE, TX_PAGE_MAX, gateSettings, saveSettings, refuseDuplicates, editorResidents, WORK_FILES, applyToCache, workingFiles, workingBuffers, editOpts, sendFile };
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
  const { prefsOf, serial, store } = deps;
  const { WORK_FILES, workingBuffers, workingFiles } = working;
  const PREF_LABELS: Record<string, string> = { relayLabels: 'Relay names', deviceAssociation: 'Device Association', gateConfig: 'Gate configuration',
    features: 'Floors and elevators shown', tracker: 'Tracker', adminPhone: 'Building manager phone', requireStrongAdmin: 'Require strong admin sign-in',
    residentPortal: 'Resident portal', alerts: 'Gate alerts' };
  /**
   * What changed between two Series-30 working copies, for the history page: residents/vendors by directory code and
   * gate settings by field. Secret settings show as changed without their values.
   *
   * @param before - State or buffer before the change.
   * @param after - State or buffer after the change.
   * @returns `RecordChange[]` result.
   */
  function changeDetails(before: BoardBuffers, after: BoardBuffers): RecordChange[] {
    return dk.series30Adapter.directory.changeDetails(dk.fromBoardBuffers(before), dk.fromBoardBuffers(after));
  }
  const toBoardFiles = (bufs: BoardBuffers | BoardFiles | null | undefined): BoardFiles | null => {
    if (!bufs) return null;
    if ('names' in bufs && Buffer.isBuffer((bufs as BoardBuffers).names)) {
      return dk.fromBoardBuffers(bufs as BoardBuffers);
    }
    return bufs as BoardFiles;
  };
  /**
   * Prefs changes as detail rows. Device Association rows are listed as "Row n".
   *
   * @param options - Options object.
   * @param options.before - State or buffer before the change.
   * @param options.after - State or buffer after the change.
   * @returns `RecordChange[]` result.
   */
  function prefsDetails({ before, after }: PrefsChange): RecordChange[] {
    const flat = (value: unknown): Record<string, unknown> => (Array.isArray(value)
      ? Object.fromEntries((value as DeviceRange[]).map((range, i) => [`Row ${i + 1}`, `${range.name} ${range.from}-${range.to}`]))
      : value && typeof value === 'object' ? value as Record<string, unknown>
      : value === undefined || value === null ? {} : { Enabled: value ? 'Yes' : 'No' });
    return Object.keys(after).map((key) => {
      const was = flat(before[key]);
      const now = flat(after[key]);
      const fields = [...new Set([...Object.keys(was), ...Object.keys(now)])]
        .map((field) => ({ field, from: String(was[field] ?? ''), to: String(now[field] ?? '') }))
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
  async function logChange(session: Session, gate: Gate, entry: Record<string, unknown>, before: BoardBuffers | BoardFiles | null, prefs: PrefsChange | null = null,
    known?: BoardBuffers | BoardFiles, db: dk.Store = store) {
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const beforeFiles = toBoardFiles(before);
    const afterFiles = toBoardFiles(known) || await workingFiles(gate.phoneNumber, gate.systemFamily, db);
    const changed = Boolean(beforeFiles && afterFiles && adapter.cacheFiles.some((file) => !beforeFiles[file]!.equals(afterFiles[file]!)));
    const values = changed ? dk.diffStates(adapter.directory.decodeWorking(beforeFiles!), adapter.directory.decodeWorking(afterFiles!)) : null;
    if (!changed && !prefs) return null;
    const details = [...(changed ? adapter.directory.changeDetails(beforeFiles!, afterFiles!) : []), ...(prefs ? prefsDetails(prefs) : [])];
    const event = await dk.addEvent(db, gate.phoneNumber, {
      user: session.user, action: 'change', ...entry, details, ...(values && { values }), ...(prefs && { prefs }),
    });
    logger('change').info`${`Gate ${gate.phoneNumber}: ${String(entry.summary || entry.action || 'change')} by ${session.user}`
      + `${values ? ` (${Object.keys(values).join(', ')})` : ''}`}`;
    return event;
  }
  function withHistory(session: Session, gate: Gate, entry: Record<string, unknown>, fn: (ctx: EditContext) => Reply | Promise<Reply>): Promise<Reply> {
    return serial(gate.phoneNumber, () => dk.transaction(store, async (tx) => {
      const beforeFiles = await workingFiles(gate.phoneNumber, gate.systemFamily, tx);
      const before = gate.systemFamily === 'series30' && beforeFiles ? dk.toBoardBuffers(beforeFiles) : null;
      const ctx: EditContext = { before, beforeFiles, tx };
      const out = await fn(ctx);
      if (out[0] < 300) {
        const known = ctx.afterFiles ?? (ctx.after ? dk.fromBoardBuffers(ctx.after) : undefined);
        await logChange(session, gate, entry, ctx.beforeFiles ?? ctx.before, null, known, tx);
      }
      return out;
    }));
  }
  const pick = (obj: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((key) => [key, obj[key] ?? null]));
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const LATER_CHANGE = 'a later change touched the same data. Revert that change first.';
  const workingCopyOf = (before: BoardBuffers | null): BoardBuffers => {
    if (!before) throw dk.httpError('There is no working copy. Pull residents from the gate.', 409);
    return before;
  };
  /**
   * The working-copy files with a values patch undone (only those that change).
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param before - State or buffer before the change.
   * @param values - Decoded working-copy values.
   * @returns Promise resolving to `Record<string, Buffer>`.
   * @throws HTTP 409 error on invalid input or conflict.
   */
  async function filesWithValuesUndone(gate: Gate, before: BoardBuffers, values: ValuesPatch): Promise<Record<string, Buffer>> {
    const undone = dk.undoValues(dk.decodeWorking(before), values);
    if (!undone) throw dk.httpError(`Cannot revert: ${LATER_CHANGE}`, 409);
    const work = await dk.readCacheFiles(store, gate.phoneNumber);
    let built: BoardBuffers;
    try {
      built = dk.buildFiles({ names: work['names.bin'].base, phone: work['phone.bin'].base, cards: work['cards.bin'].base }, undone,
        { masterCode: gate.masterCode });
    } catch (err) { throw dk.httpError(`Cannot revert: ${(err as Error).message}`, 409); }
    return Object.fromEntries(WORK_FILES.filter((file) => !built[file].equals(before[file])).map((file) => [`${file}.bin`, built[file]]));
  }
  /**
   * Entries from before 2026-11-12 carry byte patches of the files instead.
   *
   * @param before - State or buffer before the change.
   * @param patches - `Record<string, Patch>` value.
   * @returns `Record<string, Buffer>` result.
   */
  function filesWithPatchesUndone(before: BoardBuffers, patches: Record<string, Patch>): Record<string, Buffer> {
    return Object.fromEntries(Object.entries(patches).map(([name, patch]) => {
      const buffer = dk.undoPatch(before[name.replace(/\.bin$/, '') as keyof BoardBuffers], patch);
      if (!buffer) throw dk.httpError(`Cannot revert ${name}: ${LATER_CHANGE}`, 409);
      return [name, buffer];
    }));
  }
  /**
   * The prefs change that undoes change (refused when a later change touched the same prefs).
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param change - Preference change `{ before, after }` to undo.
   * @returns Promise resolving to `PrefsChange`.
   * @throws HTTP 400 error on invalid input or conflict.
   */
  async function prefsUndo(gate: Gate, change: PrefsChange): Promise<PrefsChange> {
    const now: Record<string, unknown> = { ...await prefsOf(gate.phoneNumber) };
    const keys = Object.keys(change.after);
    if (keys.some((key) => !same(now[key], change.after[key]))) {
      throw dk.httpError(`Cannot revert ${keys.map((key) => PREF_LABELS[key] || key).join(', ')}: ${LATER_CHANGE}`, 409);
    }
    return { before: change.after, after: change.before };
  }
  /**
   * Undoes one history entry in the working copy (and prefs) only; the gate changes on the next Send.
   * Refused when a later change touched the same bytes or prefs.
   *
   * @param session - Authenticated user or API-key session.
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param id - Unique record identifier.
   * @returns HTTP `[status, body]` reply tuple.
   */
  async function revertEvent(session: Session, gate: Gate, id: string): Promise<Reply> {
    const { event: entry, revertedBy: done } = await dk.historyEvent(store, gate.phoneNumber, id);
    if (!entry) return [404, { error: 'History entry not found' }];
    if (!entry.values && !entry.files && !entry.prefs) return [400, { error: 'This entry has nothing to revert' }];
    if (done) return [409, { error: `Already reverted by ${done.user}` }];
    const before = await workingBuffers(gate.phoneNumber);
    const patches = (entry.files || {}) as Record<string, Patch>;
    const restored: Record<string, Buffer> = {
      ...(entry.values ? await filesWithValuesUndone(gate, workingCopyOf(before), entry.values as ValuesPatch) : {}),
      ...(Object.keys(patches).length ? filesWithPatchesUndone(workingCopyOf(before), patches) : {}),
    };
    const prefs = entry.prefs ? await prefsUndo(gate, entry.prefs as PrefsChange) : null;
    if (gate.role !== 'admin' && prefs) {
      const touchesAdminOnly = (['requireStrongAdmin', 'residentPortal', 'alerts'] as const).some(
        (key) => !same(prefs.before[key], prefs.after[key]),
      );
      if (touchesAdminOnly) {
        throw dk.httpError('Admin access is required to revert security, alert, or portal preferences.', 403);
      }
    }
    const { event, cache } = await dk.transaction(store, async (tx) => {
      if (Object.keys(restored).length) await dk.writeCacheFiles(tx, gate.phoneNumber, restored);
      if (prefs) {
        await dk.setPrefs(tx, gate.phoneNumber, Object.fromEntries(Object.entries(prefs.after).map(([k, v]) => [k, v ?? undefined])));
      }
      const ev = await logChange(session, gate, { action: 'revert', revertOf: id, summary: `Reverted: ${entry.summary}` }, before, prefs, undefined, tx);
      return { event: ev, cache: await dk.cacheStatus(tx, gate.phoneNumber) };
    });
    return [200, { id: event && event.id, cache }];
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
  async function saveNote(session: Session, gate: Gate, code: string, note: unknown, why = '', db: dk.Store = store): Promise<string> {
    const before = await dk.getNote(db, gate.phoneNumber, code);
    const after = await dk.setNote(db, gate.phoneNumber, code, note, session.user);
    if (before !== after) {
      const summary = `${after ? 'Changed' : 'Cleared'} the note for directory code ${code}${why}`;
      await dk.addEvent(db, gate.phoneNumber, {
        user: session.user, action: 'note', summary,
        details: [{ key: code, label: `Directory code ${code}`, change: 'changed', fields: [{ field: 'Note', from: before, to: after }] }],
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
  async function dropNote(session: Session, gate: Gate, code: string, out: Reply, db: dk.Store = store): Promise<Reply> {
    if (out[0] < 300) await saveNote(session, gate, code, '', ' (entry deleted)', db);
    return out;
  }
  /**
   * Computes human-readable From -> To changes between the gate's base copy (last pull) and the current working copy.
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @returns Promise resolving to the list of unsent `RecordChange[]` items.
   */
  async function workingCopyDiff(phone: string): Promise<RecordChange[]> {
    const family = await dk.getGateFamily(store, phone);
    const adapter = dk.getFamilyAdapter(family);
    const files = await dk.readCacheFiles(store, phone);
    const base = dk.extractFiles(adapter, files, 'base');
    const current = dk.extractFiles(adapter, files, 'data');
    return adapter.directory.changeDetails(base, current);
  }
  return { PREF_LABELS, changeDetails, logChange, withHistory, pick, same, revertEvent, saveNote, dropNote, workingCopyDiff };
}

/**
 * Saving the gate's preferences, including an Area codes change that converts the working copy.
 *
 * @param deps - Injected module dependencies.
 * @param working - Decoded working-copy state.
 * @returns Operation result.
 */
function createPrefsEditor(deps: ContextModule, working: WorkingCopy) {
  const { AREA_CODE_SETTINGS, capsOf, defaults, GATE_CONFIG_KEYS, logged, objectField, store } = deps;
  const { applyToCache, WORK_FILES, workingBuffers } = working;
  const normalizeTracker = (raw: Partial<GateTracker> | Body | undefined): GateTracker => {
    const enabled = raw?.enabled === true;
    const time = (value: unknown) => (/^\d{1,3}$/.test(String(value)) && Number(value) <= 255 ? String(Number(value)) : undefined);
    return {
      enabled,
      tracker1: enabled && raw?.tracker1 === true,
      tracker2: enabled && raw?.tracker2 === true,
      prevTime1: enabled ? time(raw?.prevTime1) : undefined,
      prevTime2: enabled ? time(raw?.prevTime2) : undefined,
    };
  };
  /**
   * Validates and saves gate-scoped prefs. was: the saved prefs. Returns [status, merged prefs].
   *
   * @param gate - Resolved managed gate record with role and DKS credentials.
   * @param body - Parsed JSON request body.
   * @param was - The saved prefs.
   * @returns HTTP `[status, body]` reply tuple.
   * @throws Error when validation or the underlying operation fails.
   */
  async function savePrefs(gate: Gate, body: Body, was: GatePrefs): Promise<Reply> {
    const caps = capsOf(gate);
    const prefs: Partial<GatePrefs> = {};
    if (body.adminPhone !== undefined) prefs.adminPhone = String(body.adminPhone ?? '').trim().slice(0, 30);
    if (body.requireStrongAdmin !== undefined) {
      if (gate.role !== 'admin') throw dk.httpError('Only a gate admin can change admin security policy.', 403);
      if (typeof body.requireStrongAdmin === 'boolean') prefs.requireStrongAdmin = body.requireStrongAdmin;
    }
    if (body.residentPortal !== undefined) {
      if (gate.role !== 'admin') throw dk.httpError('Only a gate admin can change Resident Portal settings.', 403);
      prefs.residentPortal = dk.normalizeResidentPortalPrefs(
        { ...(was.residentPortal || {}), ...(objectField(body, 'residentPortal') || {}) },
        gate.systemFamily,
      );
    }
    if (body.alerts !== undefined) {
      if (gate.role !== 'admin') throw dk.httpError('Only a gate admin can change gate alert settings.', 403);
      const rawAlerts = objectField(body, 'alerts');
      if (!rawAlerts) throw dk.httpError('Gate alert settings must be an object');
      const existingAlerts = dk.normalizeGateAlertSettings(was.alerts);
      const mergedAlerts: Record<string, unknown> = { ...existingAlerts, ...rawAlerts };
      if (rawAlerts.repeatedDenied && typeof rawAlerts.repeatedDenied === 'object' && !Array.isArray(rawAlerts.repeatedDenied)) {
        mergedAlerts.repeatedDenied = { ...existingAlerts.repeatedDenied, ...(rawAlerts.repeatedDenied as Record<string, unknown>) };
      }
      prefs.alerts = dk.normalizeGateAlertSettings(mergedAlerts);
    }
    const features = objectField(body, 'features');
    if (features) prefs.features = { floors: features.floors !== false, elevators: features.elevators !== false };
    const tracker = objectField(body, 'tracker');
    let restoreRelayTimes: Record<string, string> | null = null;
    if (!caps.supportsTracker) {
      if (body.tracker !== undefined) {
        const incoming = normalizeTracker(tracker ?? undefined);
        const existing = normalizeTracker(was.tracker);
        if (JSON.stringify(incoming) !== JSON.stringify(existing)) {
          throw dk.httpError('Tracker expansion is not supported on Series 1812 gates', 409);
        }
      }
    } else if (tracker) {
      const normalized = normalizeTracker(tracker);
      if (!normalized.enabled) {
        const restore: Record<string, string> = {};
        if (was.tracker?.tracker1 && was.tracker.prevTime1) restore.relay1Time = was.tracker.prevTime1;
        if (was.tracker?.tracker2 && was.tracker.prevTime2) restore.relay2Time = was.tracker.prevTime2;
        if (Object.keys(restore).length) restoreRelayTimes = restore;
      }
      prefs.tracker = normalized;
    }
    /**
     * Only the relays given change (the Relays page saves one name at a time). Relays 0-2 always; Tracker relays
     * 3-18 only when named. On Series 1812, relay names live on the board (`PUT /settings`), so submitted
     * `relayLabels` are silently dropped/ignored here (R4-1) and never persisted or diffed.
     */
    const relayLabels = objectField(body, 'relayLabels');
    if (relayLabels && gate.systemFamily !== 'series1812') {
      const merged: Record<string, unknown> = { ...(was.relayLabels || {}), ...relayLabels };
      prefs.relayLabels = Object.fromEntries(Array.from({ length: 19 }, (_, relay) => String(relay))
        .map((key) => [key, String(merged[key] ?? '').trim().slice(0, 24)])
        .filter(([k, v]) => Number(k) <= 2 || v));
    }
    if (body.deviceAssociation !== undefined) {
      prefs.deviceAssociation = dk.normalizeDeviceAssociation(body.deviceAssociation);
    }
    let undo: BoardBuffers | null = null; // the working copy before an area-code conversion
    const gateConfig = objectField(body, 'gateConfig');
    if (gateConfig) {
      if (!caps.supportsAreaCodes) {
        const existingAreaCodes = String(was.gateConfig?.areaCodes ?? '').trim().slice(0, 40);
        if (gateConfig.areaCodes !== undefined) {
          const incomingAreaCodes = String(gateConfig.areaCodes ?? '').trim().slice(0, 40);
          if (incomingAreaCodes !== existingAreaCodes) {
            throw dk.httpError('Area-code table is not supported on Series 1812 gates', 409);
          }
        }
        prefs.gateConfig = gateConfigFrom({ ...gateConfig, areaCodes: existingAreaCodes });
      } else {
        prefs.gateConfig = gateConfigFrom(gateConfig);
        undo = await applyAreaCodeSetting(gate.phoneNumber, prefs.gateConfig.areaCodes || defaults.areaCodes);
      }
    }
    try {
      const saved = await dk.setPrefs(store, gate.phoneNumber, prefs);
      if (caps.supportsTracker && restoreRelayTimes) {
        await (async () => {
          const names = await dk.readCacheFile(store, gate.phoneNumber, 'names.bin');
          const { buffer, changed } = dk.applyGateSettings(names.data, restoreRelayTimes);
          if (changed.length) await dk.writeCacheFile(store, gate.phoneNumber, 'names.bin', buffer);
        })().catch(logged('change', `Gate ${gate.phoneNumber}: tracker relay strike time restore skipped`));
      }
      return [200, saved];
    } catch (err) { // the prefs weren't saved: put the working copy back, so it matches the saved Area codes setting
      if (undo) {
        await dk.saveCacheFiles(store, gate.phoneNumber, { 'names.bin': undo.names, 'phone.bin': undo.phone, 'cards.bin': undo.cards })
          .catch(logged('change', `Gate ${gate.phoneNumber}: area-code conversion not undone`));
      }
      throw err;
    }
  }
  /**
   * The gate configuration's values from a request (each up to 40 characters). Throws 400 on a bad Area codes value.
   *
   * @param raw - Raw unparsed input.
   * @returns `Record<string, string>` result.
   * @throws HTTP 400 error on invalid input or conflict.
   */
  function gateConfigFrom(raw: Record<string, unknown>): Record<string, string> {
    const cfg = Object.fromEntries(GATE_CONFIG_KEYS.map((key) => [key, String(raw[key] ?? '').slice(0, 40)]));
    if (cfg.areaCodes && !AREA_CODE_SETTINGS.includes(cfg.areaCodes)) {
      throw dk.httpError(`Area codes must be ${AREA_CODE_SETTINGS.join(' or ')}`);
    }
    return cfg;
  }
  /**
   * Converts the working copy to the names.bin/phone.bin layout of the "Area codes" setting (see
   * convertAreaCodeMode). Returns the working copy before, when it changed (else null); throws 409 when it can't convert.
   * "10 Area Codes" needs 10 or fewer area codes in use.
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @param setting - `string` value.
   * @returns Promise resolving to `BoardBuffers | null`.
   * @throws HTTP 409 error on invalid input or conflict.
   */
  async function applyAreaCodeSetting(phone: string, setting: string): Promise<BoardBuffers | null> {
    const before = await workingBuffers(phone);
    if (!before) return null; // no working copy yet
    const ctx: EditContext = { before, tx: store };
    try {
      await applyToCache(phone, (bufs) => dk.convertAreaCodeMode(bufs, dk.areaCodeLimit(setting)), ctx);
    } catch (err) { throw dk.httpError((err as Error).message, 409); }
    const after = ctx.after;
    return after && WORK_FILES.some((file) => !after[file].equals(before[file])) ? before : null;
  }
  return { savePrefs, gateConfigFrom };
}

/**
 * Create editing.
 *
 * @param deps - Injected module dependencies.
 * @returns Operation result.
 */
export function createEditing(deps: ContextModule) {
  const relays = createRelayRules(deps);
  const working = createWorkingCopy(deps, relays);
  const history = createHistoryLog(deps, working);
  const prefs = createPrefsEditor(deps, working);
  const { commandRelays } = relays;
  const { applyToCache, cameraTransactions, editOpts, editorResidents, gateData, gateSettings, refuseDuplicates, saveSettings, sendFile, TX_PAGE, TX_PAGE_MAX, workingBuffers, workingFiles } = working;
  const { changeDetails, dropNote, logChange, pick, PREF_LABELS, revertEvent, same, saveNote, withHistory, workingCopyDiff } = history;
  const { gateConfigFrom, savePrefs } = prefs;
  /** Applies a resident edit + shown rule + tidyBoard inside `applyToCache` (shared by staff, portal, and account phone sync). */
  function editResidentInCache(
    phone: string,
    directoryCode: string,
    fields: Omit<ResidentEdit, 'directoryCode'>,
    opts: Awaited<ReturnType<typeof editOpts>>,
    ctx: EditContext,
  ): Promise<Reply> {
    const preserveHidden = typeof fields.hidden === 'boolean';
    return applyToCache(
      phone,
      (bufs) => dk.tidyBoard(
        dk.applyShownRule(dk.applyResidentEdit(bufs, { ...fields, directoryCode }, opts), directoryCode, { preserveHidden }),
      ),
      ctx,
    );
  }

  /** Renders and sends a pre-filled `ResidentInstructions.pdf` with a sanitized Content-Disposition filename. */
  async function sendInstructionsPdf(
    reply: FastifyReply,
    info: { residentName: string; directoryCode: string; entryCode: string; adminPhone: string; grantAccessDigit: string },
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

  return { gateData, cameraTransactions, TX_PAGE, TX_PAGE_MAX, gateSettings, saveSettings, commandRelays, refuseDuplicates, editorResidents, saveNote, dropNote, applyToCache, editResidentInCache, sendInstructionsPdf, PREF_LABELS, workingFiles, workingBuffers, changeDetails, logChange, withHistory, pick, same, revertEvent, savePrefs, gateConfigFrom, editOpts, sendFile, workingCopyDiff };
}

export type EditingModule = ReturnType<typeof createEditing>;
