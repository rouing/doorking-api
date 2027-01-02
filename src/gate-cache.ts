import {
  all,
  decrypt,
  decryptBytes,
  encrypt,
  encryptBytes,
  one,
  run,
  transaction,
  type Store,
  phoneDigits,
} from './db.ts';
import { getCloudPendingSendState } from './cloud-operations.ts';
import { trackerIntentFromPrefs, type TrackerIntent } from './cloud-state.ts';
import { getFamilyAdapter, type GateFamilyAdapter } from './families/index.ts';
import { getGateAuthMeta } from './gate-list.ts';
import { capabilitiesFor } from './gate-pull.ts';
import { getPrefs } from './prefs.ts';
import { applyGateSettings } from './gate-settings.ts';
import {
  deleteWorkingState,
  describeConflict,
  itemsOf,
  loadWorkingState,
  rebasePlan,
  sameItem,
  saveWorkingState,
  setConflicts,
  withItem,
  type Conflict,
  type ConflictKind,
  type ItemChange,
  type RebasePlan,
  type SecretRebaseChannel,
  type WorkingState,
} from './gate-state.ts';
import { logger } from './logging.ts';
import type {
  AreaCodeMode,
  BoardFiles,
  BoardModel,
  BoardRevision,
  ConnType,
  GateCapabilities,
  GatePrefs,
  GateTracker,
  MemPlus,
  SystemFamily,
} from './types.ts';
import { httpError } from './errors.ts';

/**
 * The gate's working copy. Nothing here talks to the gate.
 * gate_files (encrypted: names.bin / data1812.bin hold secrets) keeps per gate and file the base: the latest
 * residents pull, i.e. what the gate holds (rcv_out.bin isn't kept: its events go into tx_history, see tx-history.ts).
 * The working copy itself is values in tables (gate_residents, gate_cards, gate_settings, gate_working; see
 * gate-state.ts). Its board files are built from base + values via the gate's `GateFamilyAdapter` whenever they are
 * read; a write is decoded into values and stored only when the files rebuild from them byte for byte. A file's change
 * map (one byte per family block: 128 B for Series-30, 64 B for 1812) is worked out from base and working copy.
 * Each residents pull becomes the base at once (applyPull); unsent changes are put back on top of it, and items both
 * sides changed differently become conflicts that must be decided before a send.
 */
export const CACHE_FILES = ['names.bin', 'phone.bin', 'cards.bin'];

/**
 * pulled: the gate's file is stored. A conflict as shown: { kind, key, label, gate, mine } (the two values in words).
 */
type CacheFileStatus =
  | { name: string; cached: false; pulled: boolean }
  | { name: string; cached: true; changedBlocks: number[]; baseTime: Date; savedTime: Date };
export interface ConflictView extends Conflict {
  gate: string;
  mine: string;
}
export interface CacheStatus {
  exists: boolean;
  edited: boolean;
  portalReconcilePending: boolean;
  nonBinaryPending: boolean;
  conflicts: ConflictView[];
  files: CacheFileStatus[];
}

export type TrackerMaskedRelay = 1 | 2;

export interface DerivedBoardFiles {
  files: BoardFiles;
  maskedRelays: TrackerMaskedRelay[];
}

export const TRACKER_STRIKE_OFFSETS: Readonly<Record<1 | 2, number>> = { 1: 0x04, 2: 0x05 };

const TRACKER_RELAYS = {
  1: {
    offset: TRACKER_STRIKE_OFFSETS[1],
    settingKey: 'relay1Time',
    switchKey: 'tracker1',
    prevKey: 'prevTime1',
    zeroKey: 'zeroSent1',
  },
  2: {
    offset: TRACKER_STRIKE_OFFSETS[2],
    settingKey: 'relay2Time',
    switchKey: 'tracker2',
    prevKey: 'prevTime2',
    zeroKey: 'zeroSent2',
  },
} as const;

const TRACKER_KEYS: readonly (keyof GateTracker)[] = [
  'enabled',
  'tracker1',
  'tracker2',
  'prevTime1',
  'prevTime2',
  'zeroSent1',
  'zeroSent2',
];

function sameTracker(a: GateTracker | undefined, b: GateTracker | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return TRACKER_KEYS.every((key) => a[key] === b[key]);
}

export function readStrikeByte(names: Buffer | undefined, relay: 1 | 2): string | undefined {
  const offset = TRACKER_RELAYS[relay].offset;
  return names && names.length > offset ? String(names[offset]) : undefined;
}

/** Returns whether relay `1` or `2` is currently locked to `'0'` by an active Tracker switch. */
export function isTrackerRelayLocked(
  relay: 1 | 2,
  caps: Pick<GateCapabilities, 'supportsTracker'>,
  tracker?: GateTracker | null,
): boolean {
  return Boolean(
    caps.supportsTracker &&
    tracker?.enabled === true &&
    tracker[TRACKER_RELAYS[relay].switchKey] === true,
  );
}

/**
 * Returns relay `1` or `2`'s intended strike time: raw working value if non-zero, otherwise the
 * remembered `prevTimeN` when it still counts (`locked || Boolean(zeroSentN)`), else `'0'`.
 */
export function intendedRelayStrikeTime(
  relay: 1 | 2,
  rawTime: string,
  caps: Pick<GateCapabilities, 'supportsTracker'>,
  tracker?: GateTracker | null,
): string {
  if (rawTime !== '0') return rawTime;
  const { prevKey, zeroKey } = TRACKER_RELAYS[relay];
  const counts = isTrackerRelayLocked(relay, caps, tracker) || Boolean(tracker?.[zeroKey]);
  const prev = tracker?.[prevKey];
  return counts && typeof prev === 'string' && prev.length > 0 && prev !== '0' ? prev : '0';
}

/** Returns relay `1` or `2`'s effective strike time: `'0'` while locked, else its intended time. */
export function effectiveRelayStrikeTime(
  relay: 1 | 2,
  rawTime: string,
  caps: Pick<GateCapabilities, 'supportsTracker'>,
  tracker?: GateTracker | null,
): string {
  return isTrackerRelayLocked(relay, caps, tracker)
    ? '0'
    : intendedRelayStrikeTime(relay, rawTime, caps, tracker);
}

function deriveBoardFiles(
  files: BoardFiles,
  caps: Pick<GateCapabilities, 'supportsTracker'>,
  tracker: GateTracker | null | undefined,
  effective: boolean,
): DerivedBoardFiles {
  const names = files['names.bin'];
  if (!Buffer.isBuffer(names) || names.length <= TRACKER_STRIKE_OFFSETS[2]) {
    return { files, maskedRelays: [] };
  }
  const maskedRelays: TrackerMaskedRelay[] = [];
  let cloned: Buffer | null = null;
  for (const relay of [1, 2] as const) {
    const { offset } = TRACKER_RELAYS[relay];
    const rawByte = names[offset] ?? 0;
    const rawTime = String(rawByte);
    const intended = intendedRelayStrikeTime(relay, rawTime, caps, tracker);
    const nextTime = effective ? effectiveRelayStrikeTime(relay, rawTime, caps, tracker) : intended;
    if (effective && isTrackerRelayLocked(relay, caps, tracker) && intended !== '0') {
      maskedRelays.push(relay);
    }
    const nextNum = Number(nextTime);
    if (Number.isInteger(nextNum) && nextNum >= 0 && nextNum <= 255 && nextNum !== rawByte) {
      cloned ??= Buffer.from(names);
      cloned[offset] = nextNum;
    }
  }
  return cloned
    ? { files: { ...files, 'names.bin': cloned }, maskedRelays }
    : { files, maskedRelays };
}

/**
 * Derives effective board files for send/status/still-sent checks without mutating inputs.
 * On Series 30 and Series 4E `names.bin`, locked relays become `0` (and are returned in
 * `maskedRelays` when masking a non-zero intended time); unlocked relays with a counting
 * remembered time restore that intended time.
 */
export function deriveEffectiveBoardFiles(
  files: BoardFiles,
  caps: Pick<GateCapabilities, 'supportsTracker'>,
  tracker?: GateTracker | null,
): DerivedBoardFiles {
  return deriveBoardFiles(files, caps, tracker, true);
}

/**
 * Derives intended board files (for History diffs, Settings display, and pull merges) without
 * mutating inputs. On Series 30 and Series 4E `names.bin`, raw `'0'` is replaced by the counting
 * remembered time when present.
 */
export function deriveIntendedBoardFiles(
  files: BoardFiles,
  caps: Pick<GateCapabilities, 'supportsTracker'>,
  tracker?: GateTracker | null,
): { files: BoardFiles } {
  return { files: deriveBoardFiles(files, caps, tracker, false).files };
}

/** Keeps `prevTimeN` by the stored switch, not board support: a board without Tracker may still need it. */
export function normalizeTracker(tracker: GateTracker | undefined): GateTracker | undefined {
  if (!tracker) return undefined;
  const out: GateTracker = {};
  if (tracker.enabled !== undefined) out.enabled = tracker.enabled;
  if (tracker.tracker1 !== undefined) out.tracker1 = tracker.tracker1;
  if (tracker.tracker2 !== undefined) out.tracker2 = tracker.tracker2;
  for (const relay of [1, 2] as const) {
    const { switchKey, prevKey, zeroKey } = TRACKER_RELAYS[relay];
    const zero = tracker[zeroKey];
    const prev = tracker[prevKey];
    if (typeof zero === 'string' && zero.length > 0) out[zeroKey] = zero;
    const switchOn = out.enabled === true && out[switchKey] === true;
    if ((switchOn || out[zeroKey]) && typeof prev === 'string' && prev.length > 0 && prev !== '0') {
      out[prevKey] = prev;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

async function lockPrefsRow(tx: Store, phone: string): Promise<GatePrefs | null> {
  const row = await one<{ data: GatePrefs }>(
    tx,
    'SELECT data FROM prefs WHERE phone = $1 FOR UPDATE',
    [phoneDigits(phone)],
  );
  return row ? row.data : null;
}

async function persistTrackerIfChanged(
  tx: Store,
  phone: string,
  oldPrefs: GatePrefs | null,
  nextTracker: GateTracker | undefined,
): Promise<void> {
  if (sameTracker(oldPrefs?.tracker, nextTracker)) return;
  await run(
    tx,
    'INSERT INTO prefs (phone, data) VALUES ($1, $2) ON CONFLICT (phone) DO UPDATE SET data = excluded.data',
    [phoneDigits(phone), JSON.stringify({ ...(oldPrefs ?? {}), tracker: nextTracker })],
  );
}

async function writeRawRelayTimes(
  tx: Store,
  phone: string,
  copies: Loaded,
  writes: Record<string, string>,
): Promise<boolean> {
  if (!Object.keys(writes).length || !copies.hasWorking) return false;
  const namesEntry = copies.working.get('names.bin');
  if (!namesEntry) return false;
  const patched = applyGateSettings(namesEntry.data, writes, { restore: true }).buffer;
  if (patched.equals(namesEntry.data)) return false;
  const want: BoardFiles = {
    ...boardFilesOf(copies.adapter, copies.working),
    'names.bin': patched,
  };
  const state = copies.adapter.directory.decodeWorking(want, copies.workingMode);
  await saveWorkingState(tx, phone, state, {
    baseOk: copies.baseOk,
    settingMeta: (key) => copies.adapter.settings.settingMetadataByKey(key),
  });
  return true;
}

function capsForMeta(meta: GateAdapterMeta): GateCapabilities {
  return capabilitiesFor(
    {
      connType: meta.connType,
      systemFamily: meta.systemFamily,
      boardModel: meta.boardModel,
      boardRevision: meta.boardRevision,
      memPlus: meta.memPlus,
      dkCloudEnabled: meta.dkCloudEnabled,
    },
    { enable1812Writes: false },
  );
}

/**
 * Marks masked Tracker relays as possibly holding our derived `'0'` under `attemptId`.
 * Locks `managed_gates` first, recomputes each relay's current `intended` time from the locked
 * raw working-copy and `prefs` rows (never writing the frozen masked time), and keeps any
 * pre-existing `zeroSentN` id.
 */
export async function markTrackerZeroSent(
  tx: Store,
  phone: string,
  maskedRelays: readonly TrackerMaskedRelay[],
  attemptId: string,
): Promise<void> {
  if (!maskedRelays.length) return;
  await transaction(tx, async (db) => {
    await one(db, 'SELECT 1 FROM managed_gates WHERE phone = $1 FOR UPDATE', [phoneDigits(phone)]);
    const gateMeta = await adapterForGate(db, phone);
    if (!gateMeta || gateMeta.adapter.layout !== 'series30-triad') return;
    const oldPrefs = await lockPrefsRow(db, phone);
    const caps = capsForMeta(gateMeta);
    const copies = await loadCopies(db, phone, ['names.bin'], {
      gateMeta,
      caps,
      tracker: oldPrefs?.tracker,
    });
    const rawNames = copies.working.get('names.bin')?.data;
    if (!rawNames) return;
    const next: GateTracker = { ...(oldPrefs?.tracker ?? {}) };
    for (const relay of new Set(maskedRelays)) {
      const { prevKey, zeroKey } = TRACKER_RELAYS[relay];
      const rawTime = readStrikeByte(rawNames, relay);
      if (rawTime === undefined) continue;
      const intended = intendedRelayStrikeTime(relay, rawTime, caps, oldPrefs?.tracker);
      if (intended === '0') continue;
      next[prevKey] = intended;
      if (!next[zeroKey]) next[zeroKey] = attemptId;
    }
    await persistTrackerIfChanged(db, phone, oldPrefs, normalizeTracker(next));
  });
}

/**
 * Retires `zeroSentN` markers owned by `attemptId` (for proven zero-write DK Cloud settlements).
 * Leaves markers owned by other attempts untouched; for unlocked relays, re-applies the switch-off
 * rules without that marker.
 */
export async function retireTrackerZeroSent(
  tx: Store,
  phone: string,
  attemptId: string,
): Promise<void> {
  await transaction(tx, async (db) => {
    await one(db, 'SELECT 1 FROM managed_gates WHERE phone = $1 FOR UPDATE', [phoneDigits(phone)]);
    const gateMeta = await adapterForGate(db, phone);
    if (!gateMeta || gateMeta.adapter.layout !== 'series30-triad') return;
    const oldPrefs = await lockPrefsRow(db, phone);
    const stored = oldPrefs?.tracker;
    if (!stored) return;
    const caps = capsForMeta(gateMeta);
    const ownsMarker = stored.zeroSent1 === attemptId || stored.zeroSent2 === attemptId;
    if (!ownsMarker) {
      await persistTrackerIfChanged(db, phone, oldPrefs, normalizeTracker(stored));
      return;
    }
    const copies = await loadCopies(db, phone, ['names.bin'], {
      gateMeta,
      caps,
      tracker: stored,
    });
    const baseNames = copies.base.get('names.bin')?.data;
    const rawNames = copies.working.get('names.bin')?.data;
    const next: GateTracker = { ...stored };
    const rawWrites: Record<string, string> = {};
    for (const relay of [1, 2] as const) {
      const { prevKey, zeroKey, settingKey } = TRACKER_RELAYS[relay];
      if (next[zeroKey] !== attemptId) continue;
      delete next[zeroKey];
      if (isTrackerRelayLocked(relay, caps, next)) continue;
      const baseTime = readStrikeByte(baseNames, relay);
      const rawTime = readStrikeByte(rawNames, relay);
      const prev = next[prevKey];
      if (baseTime === '0' && typeof prev === 'string' && prev.length > 0 && prev !== '0') {
        next[zeroKey] = 'base';
      } else {
        if (
          rawTime === '0' &&
          baseTime !== undefined &&
          baseTime !== '0' &&
          typeof prev === 'string' &&
          prev.length > 0 &&
          prev !== '0'
        ) {
          rawWrites[settingKey] = prev;
        }
        delete next[prevKey];
      }
    }
    if (Object.keys(rawWrites).length) {
      await writeRawRelayTimes(db, phone, copies, rawWrites);
    }
    await persistTrackerIfChanged(db, phone, oldPrefs, normalizeTracker(next));
  });
}

/**
 * Computes the next stored `GateTracker` object for a Tracker switch save or revert-to-unset
 * (`nextSwitches === undefined`), applying all §2.4 switch-on, switch-off, pre-upgrade raw restore,
 * and stale leftover cleanup rules. The caller persists the returned `tracker` (omitting `tracker`
 * when `undefined`) in the same transaction.
 */
export async function reconcileTrackerOnSwitch(
  tx: Store,
  phone: string,
  nextSwitches: TrackerIntent | undefined,
  caps: Pick<GateCapabilities, 'supportsTracker'>,
): Promise<{ tracker: GateTracker | undefined; rawModified: boolean }> {
  return transaction(tx, async (db) => {
    await one(db, 'SELECT 1 FROM managed_gates WHERE phone = $1 FOR UPDATE', [phoneDigits(phone)]);
    const gateMeta = await adapterForGate(db, phone);
    const oldPrefs = await lockPrefsRow(db, phone);
    const stored = oldPrefs?.tracker;
    const next: GateTracker = nextSwitches
      ? {
          enabled: nextSwitches.enabled,
          tracker1: nextSwitches.tracker1,
          tracker2: nextSwitches.tracker2,
        }
      : {};
    const copies =
      gateMeta && gateMeta.adapter.layout === 'series30-triad'
        ? await loadCopies(db, phone, ['names.bin'], { gateMeta, caps, tracker: stored })
        : null;
    const baseNames = copies?.base.get('names.bin')?.data;
    const rawNames = copies?.working.get('names.bin')?.data;
    const rawWrites: Record<string, string> = {};
    for (const relay of [1, 2] as const) {
      const { switchKey, prevKey, zeroKey, settingKey } = TRACKER_RELAYS[relay];
      const wasLocked = isTrackerRelayLocked(relay, caps, stored);
      const nowLocked = isTrackerRelayLocked(relay, caps, next);
      const storedSwitchWasOn = stored?.enabled === true && stored[switchKey] === true;
      const nextSwitchIsOn = next.enabled === true && next[switchKey] === true;
      const prev = stored?.[prevKey];
      const zero = stored?.[zeroKey];
      const hasPrev = typeof prev === 'string' && prev.length > 0 && prev !== '0';
      const hasZero = typeof zero === 'string' && zero.length > 0;
      const rawTime = readStrikeByte(rawNames, relay);
      const baseTime = readStrikeByte(baseNames, relay);
      if (!wasLocked && nowLocked) {
        const intended =
          rawTime !== undefined
            ? intendedRelayStrikeTime(relay, rawTime, caps, stored)
            : hasPrev && hasZero
              ? prev
              : '0';
        const chosen =
          intended !== '0'
            ? intended
            : baseTime !== undefined && baseTime !== '0'
              ? baseTime
              : undefined;
        if (chosen) next[prevKey] = chosen;
        if (hasZero) next[zeroKey] = zero;
      } else if (wasLocked && nowLocked) {
        if (hasPrev) next[prevKey] = prev;
        if (hasZero) next[zeroKey] = zero;
      } else if (wasLocked && !nowLocked) {
        const keep =
          rawTime === undefined ? prev : intendedRelayStrikeTime(relay, rawTime, caps, stored);
        if (hasZero) {
          if (keep && keep !== '0') next[prevKey] = keep;
          next[zeroKey] = zero;
        } else if (baseTime === '0') {
          if (keep && keep !== '0') {
            next[prevKey] = keep;
            next[zeroKey] = 'base';
          }
        } else if (hasPrev && rawTime === '0' && baseTime !== undefined && baseTime !== '0') {
          rawWrites[settingKey] = prev;
        }
      } else if (hasZero) {
        if (hasPrev) next[prevKey] = prev;
        next[zeroKey] = zero;
      } else if (
        storedSwitchWasOn &&
        !nextSwitchIsOn &&
        hasPrev &&
        rawTime === '0' &&
        baseTime !== undefined &&
        baseTime !== '0'
      ) {
        // Pre-upgrade recovery when turning off a stored Tracker switch on a board without Tracker.
        rawWrites[settingKey] = prev;
      }
    }
    const rawModified =
      copies && Object.keys(rawWrites).length
        ? await writeRawRelayTimes(db, phone, copies, rawWrites)
        : false;
    return { tracker: normalizeTracker(next), rawModified };
  });
}

function nextTrackerAfterPull(
  stored: GateTracker | undefined,
  pulledNames: Buffer | undefined,
  caps: Pick<GateCapabilities, 'supportsTracker'>,
  sent?: SentCopy,
): GateTracker | undefined {
  if (!stored) return undefined;
  const next: GateTracker = { ...stored };
  const sentMasked = new Set<TrackerMaskedRelay>(sent?.maskedRelays ?? []);
  for (const relay of [1, 2] as const) {
    const { prevKey, zeroKey } = TRACKER_RELAYS[relay];
    const pulledTime = readStrikeByte(pulledNames, relay);
    const locked = isTrackerRelayLocked(relay, caps, next);
    if (sent?.verified && !locked && !sentMasked.has(relay)) {
      delete next[prevKey];
      delete next[zeroKey];
      continue;
    }
    if (pulledTime !== undefined && pulledTime !== '0') {
      delete next[zeroKey];
    }
  }
  return normalizeTracker(next);
}

function nextTrackerAfterRawWrite(
  stored: GateTracker | undefined,
  prevNames: Buffer | undefined,
  nextNames: Buffer | undefined,
  caps: Pick<GateCapabilities, 'supportsTracker'>,
): GateTracker | undefined {
  if (!stored && !prevNames) return undefined;
  const next: GateTracker = { ...(stored ?? {}) };
  for (const relay of [1, 2] as const) {
    if (!isTrackerRelayLocked(relay, caps, stored)) continue;
    const { prevKey } = TRACKER_RELAYS[relay];
    const prevRaw = readStrikeByte(prevNames, relay);
    const nextRaw = readStrikeByte(nextNames, relay);
    if (prevRaw === undefined || nextRaw !== '0') continue;
    const prevIntended = intendedRelayStrikeTime(relay, prevRaw, caps, stored);
    if (prevIntended !== '0') next[prevKey] = prevIntended;
  }
  return normalizeTracker(next);
}
interface StoredFile {
  data: Buffer;
  savedAt: Date;
}
type Copy = 'pulled' | 'base' | 'working';
/** The stored files by copy; `baseMode`: the base's recorded area-code mode (`null`: not recorded). */
type Copies = Record<Copy, Map<string, StoredFile>> & { baseMode: AreaCodeMode | null };

const mapName = (name: string) => name.replace(/\.bin$/, '.map');

function isIgnoredOffset(offset: number, ignore?: Array<[number, number]>): boolean {
  if (!ignore?.length) return false;
  for (const [start, end] of ignore) {
    if (offset >= start && offset < end) return true;
  }
  return false;
}

/**
 * Block map (one byte per `blockSize`-byte block: 128 B for Series-30, 64 B for 1812).
 *
 * @param base - Base (last-pulled) file buffer.
 * @param work - Working-copy file buffer.
 * @param blockSize - Family block size in bytes.
 * @param [ignore] - Half-open byte ranges `[start, end)` to exclude from block comparisons.
 * @returns `Buffer` change map (1 = changed block).
 */
function blockMap(
  base: Buffer,
  work: Buffer,
  blockSize: number,
  ignore?: Array<[number, number]>,
): Buffer {
  const map = Buffer.alloc(Math.ceil(work.length / blockSize));
  for (let i = 0; i < work.length; i++) {
    if (work[i] !== base[i] && !isIgnoredOffset(i, ignore)) map[Math.floor(i / blockSize)] = 1;
  }
  return map;
}
const changed = (map: Buffer): number[] => [...map.keys()].filter((i) => map[i]);

/**
 * The stored files (copies as kept in `gate_files`).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param names - Filenames to load from `gate_files`.
 * @returns Promise resolving to `Copies`.
 */
async function loadFiles(store: Store, phone: string, names: readonly string[]): Promise<Copies> {
  const rows = await all<{
    copy: Copy;
    name: string;
    data: Buffer;
    saved_at: string;
    area_code_mode: AreaCodeMode | null;
  }>(
    store,
    'SELECT copy, name, data, saved_at, area_code_mode FROM gate_files WHERE phone = $1 AND name = ANY($2)',
    [phoneDigits(phone), [...names]],
  );
  const out: Copies = { pulled: new Map(), base: new Map(), working: new Map(), baseMode: null };
  for (const row of rows) {
    out[row.copy].set(row.name, {
      data: decryptBytes(store, row.data),
      savedAt: new Date(row.saved_at),
    });
    // Every row of a copy carries the same mode.
    if (row.copy === 'base' && row.area_code_mode !== null) out.baseMode = row.area_code_mode;
  }
  return out;
}

/**
 * The area-code mode a stored copy is read with: its recorded mode, or for a copy with none what the reader detects
 * (what the files state, else 255). `null` on a family without area-code modes.
 *
 * @param adapter - Hardware family adapter for the gate.
 * @param files - The copy's files.
 * @param recorded - The copy's recorded mode.
 * @returns The mode, or `null`.
 */
function modeReadAs(
  adapter: GateFamilyAdapter,
  files: BoardFiles,
  recorded: AreaCodeMode | null,
): AreaCodeMode | null {
  if (recorded !== null || !adapter.directory.modeEvidence) return recorded;
  return adapter.directory.modeEvidence(files) ?? 255;
}

const boardFilesOf = (adapter: GateFamilyAdapter, files: Map<string, StoredFile>): BoardFiles =>
  Object.fromEntries(
    adapter.cacheFiles.flatMap((name): [string, Buffer][] => {
      const entry = files.get(name);
      return entry ? [[name, entry.data]] : [];
    }),
  );

const hasAll = (adapter: GateFamilyAdapter, files: Map<string, StoredFile>): boolean =>
  adapter.cacheFiles.every((file) => files.has(file));

interface GateAdapterMeta {
  adapter: GateFamilyAdapter;
  systemFamily: SystemFamily;
  masterCode?: string;
  connType: ConnType;
  boardModel: BoardModel | null;
  boardRevision: BoardRevision | null;
  memPlus: MemPlus | null;
  dkCloudEnabled: boolean;
  dkCloudEntrySystemId: string | null;
}

async function adapterForGate(store: Store, phone: string): Promise<GateAdapterMeta | null> {
  const meta = await getGateAuthMeta(store, phone);
  if (!meta) return null;
  return {
    adapter: getFamilyAdapter(meta.systemFamily),
    systemFamily: meta.systemFamily,
    masterCode: meta.masterCode,
    connType: meta.connType,
    boardModel: meta.boardModel,
    boardRevision: meta.boardRevision,
    memPlus: meta.memPlus,
    dkCloudEnabled: meta.dkCloudEnabled,
    dkCloudEntrySystemId: meta.dkCloudEntrySystemId,
  };
}

async function requireAdapterForGate(store: Store, phone: string): Promise<GateAdapterMeta> {
  const meta = await adapterForGate(store, phone);
  if (!meta) throw new Error(`Gate ${phoneDigits(phone)} not found`);
  return meta;
}

function normalizeSecrets(
  raw: Record<string, string> | null | undefined,
): Record<string, string> | null {
  if (!raw) return null;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

// Reads encrypted per-key working-copy secret overrides from `gate_working_secrets`.
export async function loadWorkingSecrets(
  store: Store,
  phone: string,
): Promise<{ secrets: Record<string, string> | null; savedAt: Date | null }> {
  const rows = await all<{ key: string; ciphertext: string; saved_at: string }>(
    store,
    'SELECT key, ciphertext, saved_at FROM gate_working_secrets WHERE phone = $1 ORDER BY key',
    [phoneDigits(phone)],
  );
  if (!rows.length) return { secrets: null, savedAt: null };
  const secrets: Record<string, string> = {};
  let latest: Date | null = null;
  for (const row of rows) {
    secrets[row.key] = decrypt(store, row.ciphertext);
    const ts = new Date(row.saved_at);
    if (!latest || ts > latest) latest = ts;
  }
  return { secrets, savedAt: latest };
}

// Deletes all pending working-copy secret rows for `phone`.
export async function deleteWorkingSecrets(store: Store, phone: string): Promise<void> {
  await run(store, 'DELETE FROM gate_working_secrets WHERE phone = $1', [phoneDigits(phone)]);
}

// Replaces encrypted working-copy secret rows for `phone` in `gate_working_secrets` (each value encrypted with `store.key`).
export async function saveWorkingSecrets(
  store: Store,
  phone: string,
  secrets: Record<string, string> | null | undefined,
  savedAt: Date = new Date(),
): Promise<void> {
  const phoneKey = phoneDigits(phone);
  const normalized = normalizeSecrets(secrets);
  await transaction(store, async (tx) => {
    await deleteWorkingSecrets(tx, phoneKey);
    if (!normalized) return;
    const iso = savedAt.toISOString();
    for (const [key, value] of Object.entries(normalized)) {
      await run(
        tx,
        `INSERT INTO gate_working_secrets (phone, key, ciphertext, saved_at)
         VALUES ($1, $2, $3, $4)`,
        [phoneKey, key, encrypt(tx, value), iso],
      );
    }
  });
}

/**
 * The base from `gate_files`; working built from base and the working copy's values, with the master code saved with
 * the gate's login (`managed_gates`; for a gate not managed here the base's bytes stay) and any encrypted working-copy
 * secrets from `gate_working_secrets`. `conflicts`: as stored; `hasWorking`: a working copy exists; `build: false`
 * skips building its files (`working` stays empty). `workingMode`: the working copy's recorded area-code mode
 * (`gate_working.area_code_mode`), `null` without a working copy.
 */
type Loaded = Copies & {
  workingMode: AreaCodeMode | null;
  adapter: GateFamilyAdapter;
  gateMeta: GateAdapterMeta;
  caps: Pick<GateCapabilities, 'supportsTracker'>;
  tracker: GateTracker | undefined;
  baseOk: boolean;
  masterCode?: string;
  workingSecrets: Record<string, string> | null;
  conflicts: Conflict[];
  hasWorking: boolean;
};

async function loadCopies(
  store: Store,
  phone: string,
  names?: readonly string[],
  opts: {
    build?: boolean;
    gateMeta?: GateAdapterMeta;
    caps?: Pick<GateCapabilities, 'supportsTracker'>;
    tracker?: GateTracker | undefined;
  } = {},
): Promise<Loaded> {
  const { build = true, gateMeta } = opts;
  const resolvedMeta = gateMeta ?? (await requireAdapterForGate(store, phone));
  const { adapter, masterCode } = resolvedMeta;
  const caps = opts.caps ?? capsForMeta(resolvedMeta);
  const tracker =
    'tracker' in opts
      ? opts.tracker
      : adapter.layout === 'series30-triad'
        ? (await getPrefs(store, phone)).tracker
        : undefined;
  const queryNames = names
    ? [...new Set([...names, ...adapter.cacheFiles])]
    : [...adapter.cacheFiles];
  const files = await loadFiles(store, phone, queryNames);
  const loadedSecrets = adapter.directory.extractWorkingSecrets
    ? await loadWorkingSecrets(store, phone)
    : { secrets: null, savedAt: null };
  const workingSecrets = loadedSecrets.secrets;
  files.working = new Map();
  /** One query after another: store may be a transaction's single connection (no concurrent queries on it). */
  const working = await loadWorkingState(store, phone);
  const hasWorking = Boolean(working && hasAll(adapter, files.base));
  if (working && hasWorking && build) {
    const built = adapter.directory.buildFiles(
      boardFilesOf(adapter, files.base),
      files.baseMode,
      working.state,
      { masterCode, ...(workingSecrets ? { secrets: workingSecrets } : {}) },
    );
    const savedAt =
      loadedSecrets.savedAt && loadedSecrets.savedAt > working.savedAt
        ? loadedSecrets.savedAt
        : working.savedAt;
    for (const file of adapter.cacheFiles) {
      if (built[file]) files.working.set(file, { data: built[file], savedAt });
    }
  }
  return {
    ...files,
    workingMode: working ? working.state.areaCodeMode : null,
    adapter,
    gateMeta: resolvedMeta,
    caps,
    tracker,
    baseOk: Boolean(working && working.baseOk),
    masterCode,
    workingSecrets,
    conflicts: working ? working.conflicts : [],
    hasWorking,
  };
}

async function putFile(
  store: Store,
  phone: string,
  copy: Copy,
  name: string,
  data: Buffer,
  mode: AreaCodeMode | null,
  savedAt: Date = new Date(),
): Promise<void> {
  await run(
    store,
    `INSERT INTO gate_files (phone, copy, name, data, saved_at, area_code_mode) VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (phone, copy, name) DO UPDATE SET data = excluded.data, saved_at = excluded.saved_at, area_code_mode = excluded.area_code_mode`,
    [phoneDigits(phone), copy, name, encryptBytes(store, data), savedAt.toISOString(), mode],
  );
}

const NO_CLOUD_PENDING = { portalReconcilePending: false, nonBinaryPending: false };

async function cloudPendingFlags(
  store: Store,
  phone: string,
  meta: GateAdapterMeta,
): Promise<{ portalReconcilePending: boolean; nonBinaryPending: boolean }> {
  if (!meta.dkCloudEnabled || !meta.dkCloudEntrySystemId) {
    return NO_CLOUD_PENDING;
  }
  const caps = capabilitiesFor(
    {
      connType: meta.connType,
      systemFamily: meta.systemFamily,
      boardModel: meta.boardModel,
      boardRevision: meta.boardRevision,
      memPlus: meta.memPlus,
      dkCloudEnabled: true,
    },
    { enable1812Writes: false },
  );
  const prefs = caps.supportsTracker ? await getPrefs(store, phone) : null;
  const pending = await getCloudPendingSendState(store, phone, meta.dkCloudEntrySystemId, {
    overlayEnabled: true,
    supportsTracker: caps.supportsTracker,
    savedTracker: trackerIntentFromPrefs(prefs),
    trackerUnsent: prefs?.trackerUnsent === true,
    includeTransmitUnknown: true,
  });
  return {
    portalReconcilePending: pending.portalReconcilePending,
    nonBinaryPending: pending.nonBinaryPending,
  };
}

function effectiveWorking(copies: Loaded): {
  map: Map<string, StoredFile>;
  maskedRelays: TrackerMaskedRelay[];
} {
  if (copies.adapter.layout !== 'series30-triad') {
    return { map: copies.working, maskedRelays: [] };
  }
  const workNames = copies.working.get('names.bin');
  if (!workNames) return { map: copies.working, maskedRelays: [] };
  const derived = deriveEffectiveBoardFiles(
    { 'names.bin': workNames.data },
    copies.caps,
    copies.tracker,
  );
  const nextNames = derived.files['names.bin'];
  if (!nextNames || nextNames === workNames.data) {
    return { map: copies.working, maskedRelays: derived.maskedRelays };
  }
  const map = new Map(copies.working);
  map.set('names.bin', { data: nextNames, savedAt: workNames.savedAt });
  return { map, maskedRelays: derived.maskedRelays };
}

function intendedWorkingEdited(copies: Loaded, mineState: WorkingState): boolean {
  for (const name of copies.adapter.cacheFiles) {
    const base = copies.base.get(name)?.data;
    const work = copies.working.get(name)?.data;
    if (!base || !work) return true;
    let cmp = work;
    if (
      copies.adapter.layout === 'series30-triad' &&
      name === 'names.bin' &&
      work.length > TRACKER_STRIKE_OFFSETS[2]
    ) {
      let cloned: Buffer | null = null;
      for (const relay of [1, 2] as const) {
        const { offset, settingKey } = TRACKER_RELAYS[relay];
        const val = Number(mineState.settings[settingKey] ?? work[offset]);
        if (Number.isInteger(val) && val >= 0 && val <= 255 && val !== work[offset]) {
          cloned ??= Buffer.from(work);
          cloned[offset] = val;
        }
      }
      if (cloned) cmp = cloned;
    }
    if (!base.equals(cmp)) return true;
  }
  return false;
}

function statusOf(
  copies: Loaded,
  pending: { portalReconcilePending: boolean; nonBinaryPending: boolean } = NO_CLOUD_PENDING,
  effectiveMap?: Map<string, StoredFile>,
): CacheStatus {
  const effective = effectiveMap ?? effectiveWorking(copies).map;
  const files = copies.adapter.cacheFiles.map((name): CacheFileStatus => {
    const work = effective.get(name);
    const base = copies.base.get(name);
    if (!work || !base) return { name, cached: false, pulled: Boolean(base) };
    return {
      name,
      cached: true,
      changedBlocks: changed(blockMap(base.data, work.data, copies.adapter.blockSize)),
      baseTime: base.savedAt,
      savedTime: work.savedAt,
    };
  });
  const cached = files.filter(
    (file): file is Extract<CacheFileStatus, { cached: true }> => file.cached,
  );
  return {
    exists: cached.length > 0,
    edited: cached.some((file) => file.changedBlocks.length),
    portalReconcilePending: pending.portalReconcilePending,
    nonBinaryPending: pending.nonBinaryPending,
    conflicts: liveConflicts(copies),
    files,
  };
}

async function cacheStatusOf(store: Store, phone: string, copies: Loaded): Promise<CacheStatus> {
  return statusOf(copies, await cloudPendingFlags(store, phone, copies.gateMeta));
}

/**
 * The stored conflicts whose item still differs between the working copy and the gate, with both values in words.
 *
 * @param copies - `Loaded` working/base copies.
 * @returns `ConflictView[]` result.
 */
function liveConflicts(copies: Loaded): ConflictView[] {
  if (
    !copies.conflicts.length ||
    !hasAll(copies.adapter, copies.working) ||
    !hasAll(copies.adapter, copies.base)
  )
    return [];
  const [mine, gate] = [
    itemsOf(
      copies.adapter.directory.decodeWorking(
        boardFilesOf(copies.adapter, copies.working),
        copies.workingMode,
      ),
      copies.adapter.family,
    ),
    itemsOf(
      copies.adapter.directory.decodeWorking(
        boardFilesOf(copies.adapter, copies.base),
        copies.baseMode,
      ),
      copies.adapter.family,
    ),
  ];
  return copies.conflicts.flatMap((conflict) => {
    const [yours, theirs] = [
      mine[conflict.kind].get(conflict.key) ?? null,
      gate[conflict.kind].get(conflict.key) ?? null,
    ];
    return sameItem(conflict.kind, yours, theirs)
      ? []
      : [{ ...conflict, ...describeConflict(conflict.kind, theirs, yours) }];
  });
}

/**
 * Per file: whether it is cached and the changed blocks; whether anything is unsent; the conflicts to decide.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `CacheStatus`.
 */
export async function cacheStatus(store: Store, phone: string): Promise<CacheStatus> {
  return cacheStatusOf(store, phone, await loadCopies(store, phone));
}

/**
 * Reads a single base file from `gate_files` (the latest residents pull), or `null` when absent.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param name - Lowercase board filename (e.g. `'names.bin'`, `'data1812.bin'`).
 * @returns Promise resolving to the decrypted file buffer, or `null` when not stored.
 */
export async function readBaseFile(
  store: Store,
  phone: string,
  name: string,
  adapter?: GateFamilyAdapter,
): Promise<Buffer | null> {
  const resolved = adapter ?? (await adapterForGate(store, phone))?.adapter;
  if (!resolved || !resolved.cacheFiles.includes(name)) return null;
  const row = await one<{ data: Buffer }>(
    store,
    "SELECT data FROM gate_files WHERE phone = $1 AND copy = 'base' AND name = $2",
    [phoneDigits(phone), name],
  );
  return row ? decryptBytes(store, row.data) : null;
}

/**
 * The gate's base files as stored (the latest residents pull), keyed by the gate family's cache filenames
 * (`names.bin`/`phone.bin`/`cards.bin` for Series-30, `data1812.bin` for 1812), with their recorded area-code mode,
 * or `null` when one is missing.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `{ files, mode } | null`.
 */
export async function readBaseFiles(
  store: Store,
  phone: string,
): Promise<{ files: BoardFiles; mode: AreaCodeMode | null } | null> {
  const meta = await adapterForGate(store, phone);
  if (!meta) return null;
  const { adapter } = meta;
  const files = await loadFiles(store, phone, adapter.cacheFiles);
  return hasAll(adapter, files.base)
    ? { files: boardFilesOf(adapter, files.base), mode: files.baseMode }
    : null;
}

/**
 * Makes `files` the base and the working copy their values (no unsent changes, no conflicts, any pending
 * `gate_working_secrets` cleared). A missing file drops the working copy. When the files fail the round-trip check,
 * editing stays locked (`baseOk: false`).
 *
 * @param tx - Active database transaction store.
 * @param phone - Gate system phone number (digits or formatted).
 * @param adapter - Hardware family adapter for the gate.
 * @param files - Map of board filenames to stored files.
 * @param mode - The files' area-code mode, recorded with the base and given to the working copy.
 */
async function setBase(
  tx: Store,
  phone: string,
  adapter: GateFamilyAdapter,
  files: Map<string, StoredFile>,
  mode: AreaCodeMode | null,
): Promise<void> {
  for (const name of adapter.cacheFiles) {
    const file = files.get(name);
    if (!file) {
      await run(tx, "DELETE FROM gate_files WHERE phone = $1 AND copy = 'base' AND name = $2", [
        phoneDigits(phone),
        name,
      ]);
      continue;
    }
    await putFile(tx, phone, 'base', name, file.data, mode, file.savedAt);
  }
  await run(tx, "DELETE FROM gate_files WHERE phone = $1 AND copy IN ('pulled', 'working')", [
    phoneDigits(phone),
  ]);
  await deleteWorkingSecrets(tx, phone);
  if (!hasAll(adapter, files)) {
    await deleteWorkingState(tx, phone);
    return;
  }
  const board = boardFilesOf(adapter, files);
  await saveWorkingState(tx, phone, adapter.directory.decodeWorking(board, mode), {
    baseOk: adapter.directory.checkRoundTrip(board, mode).ok,
    settingMeta: (key) => adapter.settings.settingMetadataByKey(key),
  });
  await setConflicts(tx, phone, []);
}

const fileMap = (adapter: GateFamilyAdapter, files: BoardFiles, at: Date) =>
  new Map(
    Object.entries(files)
      .filter(([name]) => adapter.cacheFiles.includes(name.toLowerCase()))
      .map(([name, data]) => [name.toLowerCase(), { data, savedAt: at }]),
  );

async function preserveLockedStrikeTimesOnRawWrite(
  tx: Store,
  phone: string,
  gateMeta: GateAdapterMeta,
  nextNames: Buffer | undefined,
): Promise<void> {
  if (gateMeta.adapter.layout !== 'series30-triad') return;
  const oldPrefs = await lockPrefsRow(tx, phone);
  const caps = capsForMeta(gateMeta);
  if (
    !isTrackerRelayLocked(1, caps, oldPrefs?.tracker) &&
    !isTrackerRelayLocked(2, caps, oldPrefs?.tracker)
  ) {
    return;
  }
  const copies = await loadCopies(tx, phone, ['names.bin'], {
    gateMeta,
    caps,
    tracker: oldPrefs?.tracker,
  });
  await persistTrackerIfChanged(
    tx,
    phone,
    oldPrefs,
    nextTrackerAfterRawWrite(
      oldPrefs?.tracker,
      copies.working.get('names.bin')?.data,
      nextNames,
      caps,
    ),
  );
}

/**
 * Makes pulled files the base and the working copy (unsent changes and pending secret edits are dropped), as after a
 * send the gate confirmed.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param files - Map of board filenames to binary buffers (`BoardFiles`).
 * @param mode - The files' area-code mode.
 * @param [at] - Timestamp (`Date`).
 * @returns Promise resolving to `CacheStatus`.
 */
export async function replaceBase(
  store: Store,
  phone: string,
  files: BoardFiles,
  mode: AreaCodeMode | null,
  at: Date = new Date(),
): Promise<CacheStatus> {
  await transaction(store, async (tx) => {
    await one(tx, 'SELECT phone FROM managed_gates WHERE phone = $1 FOR UPDATE', [
      phoneDigits(phone),
    ]);
    const gateMeta = await requireAdapterForGate(tx, phone);
    const { adapter } = gateMeta;
    const pulledMap = fileMap(adapter, files, at);
    await preserveLockedStrikeTimesOnRawWrite(
      tx,
      phone,
      gateMeta,
      pulledMap.get('names.bin')?.data,
    );
    await setBase(tx, phone, adapter, pulledMap, mode);
  });
  return cacheStatus(store, phone);
}

/**
 * Reset to gate: drops the unsent changes, pending secret edits, and conflicts; the working copy becomes the gate's
 * files again.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `CacheStatus`.
 */
export async function resetCache(store: Store, phone: string): Promise<CacheStatus> {
  await transaction(store, async (tx) => {
    await one(tx, 'SELECT phone FROM managed_gates WHERE phone = $1 FOR UPDATE', [
      phoneDigits(phone),
    ]);
    const gateMeta = await requireAdapterForGate(tx, phone);
    const { adapter } = gateMeta;
    const files = await loadFiles(tx, phone, adapter.cacheFiles);
    if (!files.base.size)
      throw httpError('No resident files yet. Pull residents from the gate.', 404);
    await preserveLockedStrikeTimesOnRawWrite(
      tx,
      phone,
      gateMeta,
      files.base.get('names.bin')?.data,
    );
    await setBase(tx, phone, adapter, files.base, files.baseMode);
  });
  return cacheStatus(store, phone);
}

/**
 * What a residents pull did to the working copy. `outcome`: `new` (no working copy before), `unchanged` (the gate holds
 * the same files), `refreshed` (no unsent changes: the working copy is the pull), `rebased` (unsent changes put back on
 * top of the pull), `dropped` (unsent changes dropped: reason). `kept`: changes put back; `fromGate`: items the gate
 * changed that the working copy now shows; `conflicts`: items both changed differently (the working copy's value kept);
 * `notKept`: changes that couldn't be put back (the gate's value kept), with why.
 */
export interface PullResult {
  outcome: 'new' | 'unchanged' | 'refreshed' | 'rebased' | 'dropped' | 'held';
  kept: number;
  fromGate: number;
  conflicts: Conflict[];
  notKept: { kind: ConflictKind; key: string; label: string; error: string }[];
  dropped?: { count: number; reason: string };
}

/**
 * What a send uploaded, for the check pull of that send: `prepareSend`'s `storedFiles` and `mode`; `verified`: the
 * check found it on the board.
 */
export interface SentCopy {
  files: BoardFiles;
  mode: AreaCodeMode | null;
  verified: boolean;
  /** Relays whose effective `'0'` masked a non-zero intended time when sent. */
  maskedRelays?: readonly TrackerMaskedRelay[];
}

/**
 * Builds the working copy for a rebase: every change at once, else one at a time, leaving out those the files can't
 * take (for example an entry code the gate now gives to someone else). The middle-entry pointer is worked out again
 * when the directory differs from the pull's.
 *
 * @param adapter - Hardware family adapter for the gate.
 * @param base - Base (last-pulled) board files.
 * @param baseMode - Their area-code mode.
 * @param plan - `RebasePlan` value.
 * @param [masterCode] - 4-digit gate master code.
 * @param [secrets] - Pending working-copy secret overlay to preserve across the rebase.
 * @returns `{ state: WorkingState; notKept: PullResult['notKept']; secrets: Record<string, string> | null }` result.
 * @throws Error when the pull itself cannot be built into a working copy.
 */
function buildRebase(
  adapter: GateFamilyAdapter,
  base: BoardFiles,
  baseMode: AreaCodeMode | null,
  plan: RebasePlan,
  masterCode?: string,
  secrets?: Record<string, string> | null,
): {
  state: WorkingState;
  files: BoardFiles;
  notKept: PullResult['notKept'];
  secrets: Record<string, string> | null;
} {
  const build = (
    working: WorkingState,
    activeSecrets: Record<string, string> | null,
  ): {
    state: WorkingState;
    files: BoardFiles;
    secrets: Record<string, string> | null;
  } => {
    const built = adapter.directory.withPointer(
      base,
      baseMode,
      adapter.directory.buildFiles(base, baseMode, working, {
        masterCode,
        ...(activeSecrets ? { secrets: activeSecrets } : {}),
      }),
      working.areaCodeMode,
    );
    const state = adapter.directory.decodeWorking(built, working.areaCodeMode);
    const extracted = normalizeSecrets(adapter.directory.extractWorkingSecrets?.(base, built));
    const rebuilt = adapter.directory.buildFiles(base, baseMode, state, {
      masterCode,
      ...(extracted ? { secrets: extracted } : {}),
    });
    const diff = adapter.directory.fileDifferences(built, rebuilt);
    if (diff.length)
      throw new Error(
        `rebuilding gives different bytes (${diff.map((problem) => problem.file).join(', ')})`,
      );
    return { state, files: built, secrets: extracted };
  };
  const put = (working: WorkingState, change: ItemChange) =>
    withItem(working, change.kind, change.key, change.value);
  const initialSecrets = normalizeSecrets(secrets);
  try {
    return { ...build(plan.changes.reduce(put, plan.gate), initialSecrets), notKept: [] };
  } catch (err) {
    logger('cache')
      .debug`Rebase fast-path failed, falling back to per-item application: ${(err as Error).message}`;
  }
  const notKept: PullResult['notKept'] = [];
  let activeSecrets = initialSecrets;
  if (activeSecrets) {
    try {
      build(plan.gate, activeSecrets);
    } catch (err) {
      for (const key of Object.keys(activeSecrets)) {
        notKept.push({
          kind: 'setting',
          key,
          label: adapter.settings.settingMetadataByKey(key)?.name || key,
          error: (err as Error).message,
        });
      }
      activeSecrets = null;
    }
  }
  let working = plan.gate;
  for (const change of plan.changes) {
    const next = put(working, change);
    try {
      build(next, activeSecrets);
      working = next;
    } catch (err) {
      notKept.push({
        kind: change.kind,
        key: change.key,
        label: change.label,
        error: (err as Error).message,
      });
    }
  }
  try {
    const final = build(working, activeSecrets);
    return { ...final, notKept };
  } catch (err) {
    throw new Error(`The pull can't be built into a working copy: ${(err as Error).message}`, {
      cause: err,
    });
  }
}

/**
 * How many items the unsent changes (from -> mine) give a value the gate does not hold: what replacing the working copy
 * by the gate's loses. Residents are compared with the gate's only when it has the working copy's directory code
 * digits; otherwise their codes name other entries, and every resident change is lost.
 *
 * @param from - Decoded state the unsent changes were made on.
 * @param mine - Decoded working-copy state.
 * @param gate - Decoded state of the pull.
 * @returns `number` result.
 */
function lostChanges(
  from: WorkingState,
  mine: WorkingState,
  gate: WorkingState,
  systemFamily: SystemFamily,
): number {
  const [was, yours, theirs] = [
    itemsOf(from, systemFamily),
    itemsOf(mine, systemFamily),
    itemsOf(gate, systemFamily),
  ];
  let count = 0;
  for (const kind of ['resident', 'card', 'setting'] as const) {
    const comparable = kind !== 'resident' || gate.dirDigits === mine.dirDigits;
    for (const key of new Set([...was[kind].keys(), ...yours[kind].keys()])) {
      const value = yours[kind].get(key) ?? null;
      if (sameItem(kind, value, was[kind].get(key) ?? null)) continue;
      if (!comparable || !sameItem(kind, value, theirs[kind].get(key) ?? null)) count++;
    }
  }
  return count;
}

/**
 * The rebase plan of a send's check pull. What the send left is the pull, plus, when the check did not verify, the
 * sent changes the board did not take (as an ordinary pull of the copy that was sent would keep them). On top of that
 * goes every item the working copy changed after the send was prepared, also one put back to its value before the
 * send; a directory code digits or area-code mode saved meanwhile stays unsent. `fromGate` counts the items the gate
 * changed that the working copy now shows.
 *
 * @param oldBase - The base the send was prepared on.
 * @param sent - The working copy that was sent.
 * @param mine - The working copy now.
 * @param gate - The check pull.
 * @param verified - Whether the check found what was sent on the board.
 * @param earlier - The stored conflicts.
 * @returns `RebasePlan` result.
 */
function sentRebasePlan(
  oldBase: WorkingState,
  sent: WorkingState,
  mine: WorkingState,
  gate: WorkingState,
  systemFamily: SystemFamily,
  verified: boolean,
  earlier: Conflict[],
  secrets?: SecretRebaseChannel,
  maskedRelays?: readonly TrackerMaskedRelay[],
): RebasePlan {
  if (verified)
    return rebasePlan(sent, mine, gate, systemFamily, earlier, { keepLayout: true, secrets });
  const rawLeft = rebasePlan(oldBase, sent, gate, systemFamily, earlier, { secrets });
  if (rawLeft.layoutChanged) return rawLeft;
  const derivedZeroKeys: Record<string, true> = {};
  for (const relay of maskedRelays ?? []) {
    derivedZeroKeys[TRACKER_RELAYS[relay].settingKey] = true;
  }
  const hasDerivedZero = Boolean(maskedRelays?.length);
  const left: RebasePlan = hasDerivedZero
    ? {
        ...rawLeft,
        changes: rawLeft.changes.filter(
          (change) => !(change.kind === 'setting' && derivedZeroKeys[change.key]),
        ),
        conflicts: rawLeft.conflicts.filter(
          (conflict) => !(conflict.kind === 'setting' && derivedZeroKeys[conflict.key]),
        ),
      }
    : rawLeft;
  const leftState = left.changes.reduce(
    (state, change) => withItem(state, change.kind, change.key, change.value),
    gate,
  );
  let laterSent = sent;
  if (hasDerivedZero) {
    let nextSentSettings: Record<string, string> | null = null;
    for (const relay of maskedRelays ?? []) {
      const { settingKey } = TRACKER_RELAYS[relay];
      if (gate.settings[settingKey] === '0') continue;
      nextSentSettings ??= { ...sent.settings };
      const baseVal = oldBase.settings[settingKey];
      if (baseVal === undefined) delete nextSentSettings[settingKey];
      else nextSentSettings[settingKey] = baseVal;
    }
    if (nextSentSettings) laterSent = { ...sent, settings: nextSentSettings };
  }
  const later = rebasePlan(laterSent, mine, leftState, systemFamily, [], { keepLayout: true });
  if (later.layoutChanged) return later;
  const keyOf = (item: { kind: ConflictKind; key: string }) => `${item.kind}:${item.key}`;
  const redone = new Set(later.changes.map(keyOf));
  const conflicted = new Set(left.conflicts.map(keyOf));
  return {
    gate: { ...later.gate, residents: gate.residents, cards: gate.cards, settings: gate.settings },
    changes: [...left.changes.filter((change) => !redone.has(keyOf(change))), ...later.changes],
    conflicts: [
      ...left.conflicts,
      ...later.conflicts.filter((conflict) => !conflicted.has(keyOf(conflict))),
    ],
    fromGate: later.fromGate,
    layoutChanged: false,
    carriedSecrets: left.carriedSecrets,
    secretNotKept: left.secretNotKept,
  };
}

/**
 * A residents pull: its files become the base (what the gate holds) at once, and the working copy follows. Unsent
 * changes are put back on top of the pull (see `rebasePlan`); when the gate's or the working copy's directory code
 * digits or area-code mode changed, or the pull can't be edited (round-trip check), the gate's version is taken
 * and the changes are dropped. Other files (e.g. `rcv_out.bin`) are ignored. The pull's area-code mode is recorded with
 * the base, and the working copy gets it whenever it is rebuilt from the pull; a pull with the base's bytes is
 * `unchanged` only when its mode is the one the base was read with. Run it while no edit is being saved.
 * The check pull of a send passes what was sent (`sent`): the unsent changes are then worked out as `sentRebasePlan`
 * says, so an edit saved while the send ran stays on top even when it puts an item back to its value before the send,
 * and a directory code digits or area-code mode saved meanwhile stays a pending conversion. Pending secrets from
 * `gate_working_secrets` are reconciled in the same `rebasePlan` call as a redacted channel.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param files - Map of board filenames to binary buffers (`BoardFiles`).
 * @param mode - The pull's area-code mode (see `pulledAreaCodeMode`).
 * @param [at] - Timestamp (`Date`).
 * @param [sent] - What the send this pull checks uploaded, and whether the check found it on the board.
 * @returns Promise resolving to `PullResult & { status: CacheStatus }`.
 */
export async function applyPull(
  store: Store,
  phone: string,
  files: BoardFiles,
  mode: AreaCodeMode | null,
  at: Date = new Date(),
  sent?: SentCopy,
  options?: { hold?: boolean },
): Promise<PullResult & { status: CacheStatus }> {
  const none = { kept: 0, fromGate: 0, conflicts: [], notKept: [] };
  if (options?.hold) {
    return { outcome: 'held', ...none, status: await cacheStatus(store, phone) };
  }
  const result = await transaction(store, async (tx): Promise<PullResult> => {
    await one(tx, 'SELECT phone FROM managed_gates WHERE phone = $1 FOR UPDATE', [
      phoneDigits(phone),
    ]);
    const gateMeta = await requireAdapterForGate(tx, phone);
    const oldPrefs =
      gateMeta.adapter.layout === 'series30-triad' ? await lockPrefsRow(tx, phone) : null;
    const caps = capsForMeta(gateMeta);
    const copies = await loadCopies(tx, phone, undefined, {
      gateMeta,
      caps,
      tracker: oldPrefs?.tracker,
    });
    const { adapter } = copies;
    const pulled = fileMap(adapter, files, at);
    const pulledNames = pulled.get('names.bin')?.data;
    const oldBaseFiles = boardFilesOf(adapter, copies.base);
    const oldBaseNames = copies.base.get('names.bin')?.data;
    const rawWorkingNames = copies.working.get('names.bin')?.data;
    const reconcilePullTracker = async (preserveRaw = false, nextWorkingNames = pulledNames) => {
      if (adapter.layout !== 'series30-triad') return;
      const trackerForPull = preserveRaw
        ? nextTrackerAfterRawWrite(oldPrefs?.tracker, rawWorkingNames, nextWorkingNames, caps)
        : oldPrefs?.tracker;
      await persistTrackerIfChanged(
        tx,
        phone,
        oldPrefs,
        nextTrackerAfterPull(trackerForPull, pulledNames, caps, sent),
      );
    };
    if (
      !hasAll(adapter, pulled) ||
      !hasAll(adapter, copies.base) ||
      !hasAll(adapter, copies.working)
    ) {
      await setBase(tx, phone, adapter, pulled, mode);
      await reconcilePullTracker(true);
      return { outcome: 'new', ...none };
    }
    const hasCountedRememberedZero =
      adapter.layout === 'series30-triad' &&
      ([1, 2] as const).some((relay) => {
        const rawTime = readStrikeByte(rawWorkingNames, relay);
        const baseTime = readStrikeByte(oldBaseNames, relay);
        if (rawTime !== '0' || !baseTime || baseTime === '0') return false;
        return intendedRelayStrikeTime(relay, '0', caps, oldPrefs?.tracker) !== '0';
      });
    if (
      !hasCountedRememberedZero &&
      adapter.cacheFiles.every((file) => {
        const p = pulled.get(file);
        const b = copies.base.get(file);
        return Boolean(p && b && p.data.equals(b.data));
      }) &&
      mode === modeReadAs(adapter, oldBaseFiles, copies.baseMode)
    ) {
      for (const file of adapter.cacheFiles) {
        const entry = pulled.get(file);
        if (entry) await putFile(tx, phone, 'base', file, entry.data, mode, at);
      }
      await reconcilePullTracker();
      return { outcome: 'unchanged', ...none };
    }
    const board = boardFilesOf(adapter, pulled);
    const mine = await loadWorkingState(tx, phone);
    if (!mine) throw new Error('Working copy state missing during pull rebase');
    let mineState = mine.state;
    if (adapter.layout === 'series30-triad' && rawWorkingNames) {
      let nextSettings: Record<string, string> | null = null;
      for (const relay of [1, 2] as const) {
        const { settingKey } = TRACKER_RELAYS[relay];
        const rawTime = readStrikeByte(rawWorkingNames, relay);
        if (rawTime === undefined) continue;
        const baseTime = readStrikeByte(oldBaseNames, relay);
        const rebaseTime =
          !sent && baseTime === '0' && rawTime === '0'
            ? '0'
            : intendedRelayStrikeTime(relay, rawTime, caps, oldPrefs?.tracker);
        if (rebaseTime !== (mineState.settings[settingKey] ?? rawTime)) {
          nextSettings ??= { ...mineState.settings };
          nextSettings[settingKey] = rebaseTime;
        }
      }
      if (nextSettings) mineState = { ...mineState, settings: nextSettings };
    }
    // After a send, a working copy back at the base's values still undoes what the board now holds.
    if (!sent && !intendedWorkingEdited(copies, mineState)) {
      await setBase(tx, phone, adapter, pulled, mode);
      await reconcilePullTracker(true);
      return { outcome: 'refreshed', ...none };
    }
    const oldBase = adapter.directory.decodeWorking(oldBaseFiles, copies.baseMode);
    let rebaseBase = oldBase;
    let rebaseEarlier = mine.conflicts;
    if (!sent && adapter.layout === 'series30-triad') {
      let nextBaseSettings: Record<string, string> | null = null;
      const dropKeys = new Set<string>();
      for (const relay of [1, 2] as const) {
        const { settingKey, zeroKey } = TRACKER_RELAYS[relay];
        const gateTime = readStrikeByte(pulledNames, relay);
        const baseTime = readStrikeByte(oldBaseNames, relay);
        const intended = mineState.settings[settingKey] ?? readStrikeByte(rawWorkingNames, relay);
        const counts =
          isTrackerRelayLocked(relay, caps, oldPrefs?.tracker) ||
          Boolean(oldPrefs?.tracker?.[zeroKey]);
        if (
          gateTime === '0' &&
          counts &&
          baseTime !== undefined &&
          intended !== undefined &&
          intended !== baseTime
        ) {
          nextBaseSettings ??= { ...oldBase.settings };
          nextBaseSettings[settingKey] = '0';
          dropKeys.add(settingKey);
        }
      }
      if (nextBaseSettings) {
        rebaseBase = { ...oldBase, settings: nextBaseSettings };
        rebaseEarlier = rebaseEarlier.filter(
          (conflict) => !(conflict.kind === 'setting' && dropKeys.has(conflict.key)),
        );
      }
    }
    const gateState = adapter.directory.decodeWorking(board, mode);
    const sentState = sent ? adapter.directory.decodeWorking(sent.files, sent.mode) : undefined;
    const secretChannel: SecretRebaseChannel | undefined = adapter.directory.extractWorkingSecrets
      ? {
          mine: copies.workingSecrets,
          gate: normalizeSecrets(adapter.directory.extractWorkingSecrets(oldBaseFiles, board)),
          sent: sent
            ? normalizeSecrets(adapter.directory.extractWorkingSecrets(oldBaseFiles, sent.files))
            : null,
          oldSent: sent
            ? normalizeSecrets(adapter.directory.extractWorkingSecrets(sent.files, oldBaseFiles))
            : null,
        }
      : undefined;
    const plan =
      sent && sentState
        ? sentRebasePlan(
            oldBase,
            sentState,
            mineState,
            gateState,
            adapter.family,
            sent.verified,
            mine.conflicts,
            secretChannel,
            sent.maskedRelays,
          )
        : rebasePlan(rebaseBase, mineState, gateState, adapter.family, rebaseEarlier, {
            secrets: secretChannel,
          });
    const locked = !adapter.directory.checkRoundTrip(board, mode).ok;
    if (plan.layoutChanged || locked) {
      const count =
        lostChanges(
          sent?.verified && sentState ? sentState : oldBase,
          mineState,
          gateState,
          adapter.family,
        ) +
        Object.keys(plan.carriedSecrets ?? {}).length +
        plan.secretNotKept.length;
      await setBase(tx, phone, adapter, pulled, mode);
      await reconcilePullTracker(true);
      return {
        outcome: 'dropped',
        ...none,
        dropped: {
          count,
          reason: locked
            ? "the new pull can't be edited (its round-trip check failed)"
            : 'the directory code digits or the area-code mode changed, at the gate or in the working copy',
        },
      };
    }
    const built = buildRebase(adapter, board, mode, plan, copies.masterCode, plan.carriedSecrets);
    for (const name of adapter.cacheFiles) {
      const entry = pulled.get(name);
      if (entry) await putFile(tx, phone, 'base', name, entry.data, mode, at);
    }
    await saveWorkingState(tx, phone, built.state, {
      baseOk: true,
      savedAt: mine.savedAt,
      settingMeta: (key) => adapter.settings.settingMetadataByKey(key),
    });
    if (adapter.directory.extractWorkingSecrets) {
      await saveWorkingSecrets(tx, phone, built.secrets, mine.savedAt);
    }
    await reconcilePullTracker(true, built.files['names.bin']);
    const notKept = [...built.notKept, ...plan.secretNotKept];
    const skippedKeys = new Set(built.notKept.map((item) => `${item.kind}:${item.key}`));
    // A change saved during a send that puts an item back to what the board now holds is no unsent change.
    const gateItems = itemsOf(gateState, adapter.family);
    const keptPlanChanges = plan.changes.filter(
      (change) =>
        !skippedKeys.has(`${change.kind}:${change.key}`) &&
        !sameItem(change.kind, change.value, gateItems[change.kind].get(change.key) ?? null),
    ).length;
    const keptSecretCount = Object.keys(built.secrets ?? {}).length;
    // A conversion kept on top (see sentRebasePlan) is one unsent change.
    const keptLayout = Number(
      built.state.areaCodeMode !== gateState.areaCodeMode ||
        built.state.dirDigits !== gateState.dirDigits,
    );
    const conflicts = plan.conflicts.filter(
      (conflict) =>
        !notKept.some((skipped) => skipped.kind === conflict.kind && skipped.key === conflict.key),
    );
    await setConflicts(tx, phone, conflicts);
    return {
      outcome: 'rebased',
      kept: keptPlanChanges + keptSecretCount + keptLayout,
      fromGate: plan.fromGate,
      conflicts,
      notKept,
    };
  });
  return { ...result, status: await cacheStatus(store, phone) };
}

/**
 * Decides a conflict: `mine` keeps the working copy's value; `gate` takes the gate's (saved like any edit). Returns the
 * status.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param options - Conflict resolution options.
 * @param options.kind - Conflict kind (`'resident' | 'card' | 'setting'`).
 * @param options.key - Conflicted item key.
 * @param options.choice - `'mine'` or `'gate'`.
 * @returns Promise resolving to `CacheStatus`.
 * @throws HTTP 400/404/409 error on invalid input or conflict.
 */
export async function resolveConflict(
  store: Store,
  phone: string,
  { kind, key, choice }: { kind: unknown; key: unknown; choice: unknown },
): Promise<CacheStatus> {
  if (choice !== 'mine' && choice !== 'gate')
    throw httpError('choice must be "mine" or "gate"', 400);
  if (typeof key !== 'string') throw httpError('key must be a string', 400);
  return transaction(store, async (tx) => {
    const copies = await loadCopies(tx, phone);
    const { adapter } = copies;
    const conflict = copies.conflicts.find((item) => item.kind === kind && item.key === key);
    if (!conflict) throw httpError('There is no such conflict', 404);
    if (choice === 'gate' && hasAll(adapter, copies.working)) {
      const baseBuffers = boardFilesOf(adapter, copies.base);
      const workBuffers = boardFilesOf(adapter, copies.working);
      const gateValue =
        itemsOf(adapter.directory.decodeWorking(baseBuffers, copies.baseMode), adapter.family)[
          conflict.kind
        ].get(conflict.key) ?? null;
      const state = withItem(
        adapter.directory.decodeWorking(workBuffers, copies.workingMode),
        conflict.kind,
        conflict.key,
        gateValue,
      );
      let built: BoardFiles;
      try {
        built = adapter.directory.withPointer(
          workBuffers,
          copies.workingMode,
          adapter.directory.buildFiles(baseBuffers, copies.baseMode, state, {
            masterCode: copies.masterCode,
            ...(copies.workingSecrets ? { secrets: copies.workingSecrets } : {}),
          }),
          state.areaCodeMode,
        );
      } catch (err) {
        throw httpError(`Can't take the gate's value: ${(err as Error).message}`, 409);
      }
      const explicitRelays =
        conflict.kind === 'setting'
          ? conflict.key === 'relay1Time'
            ? ([1] as const)
            : conflict.key === 'relay2Time'
              ? ([2] as const)
              : undefined
          : undefined;
      await writeCacheFiles(
        tx,
        phone,
        built,
        state.areaCodeMode,
        explicitRelays ? { explicitRelays } : undefined,
      );
    }
    await setConflicts(
      tx,
      phone,
      copies.conflicts.filter((other) => other !== conflict),
    );
    return cacheStatus(tx, phone);
  });
}

/**
 * Makes the working copy when there is none yet.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `CacheStatus`.
 */
export async function ensureCache(store: Store, phone: string): Promise<CacheStatus> {
  const status = await cacheStatus(store, phone);
  return status.exists ? status : resetCache(store, phone);
}

/**
 * `{ data, base, savedTime, baseTime, mode, baseMode }` for each working-copy file (throws 404 when one is missing);
 * `mode` and `baseMode` are the area-code modes of the working copy and the base.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `CacheFiles`.
 */
export async function readCacheFiles(store: Store, phone: string): Promise<CacheFiles> {
  return filesOf(await loadCopies(store, phone));
}
interface CacheFile {
  data: Buffer;
  base: Buffer;
  savedTime: Date;
  baseTime: Date;
  mode: AreaCodeMode | null;
  baseMode: AreaCodeMode | null;
}
type CacheFiles = Record<string, CacheFile>;
function filesOf(copies: Loaded): CacheFiles {
  return Object.fromEntries(
    copies.adapter.cacheFiles.map((name) => [name, cacheFileOf(copies, name)]),
  );
}
function cacheFileOf(copies: Loaded, name: string): CacheFile {
  const work = copies.working.get(name);
  const base = copies.base.get(name);
  if (!work || !base)
    throw httpError(`${name} is not in the working copy. Pull residents from the gate.`, 404);
  return {
    data: work.data,
    base: base.data,
    savedTime: work.savedAt,
    baseTime: base.savedAt,
    mode: copies.workingMode,
    baseMode: copies.baseMode,
  };
}

/**
 * The working copy's files (see `readCacheFiles`) and status (see `cacheStatus`) from one build, making the working
 * copy first when there is none yet (see `ensureCache`).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `{ files: CacheFiles; status: CacheStatus }`.
 */
export async function readCache(
  store: Store,
  phone: string,
): Promise<{ files: CacheFiles; status: CacheStatus }> {
  let copies = await loadCopies(store, phone);
  if (!statusOf(copies).exists) {
    await resetCache(store, phone);
    copies = await loadCopies(store, phone);
  }
  return { files: filesOf(copies), status: await cacheStatusOf(store, phone, copies) };
}

/**
 * `{ data, base, savedTime, baseTime, mode, baseMode }` for one cached file belonging to the gate's family.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param name - Board filename (e.g. `'names.bin'` or `'data1812.bin'`).
 * @returns Promise resolving to the file's `CacheFile` entry.
 * @throws HTTP 404 error when `name` is not valid for the gate's family or not cached.
 */
export async function readCacheFile(store: Store, phone: string, name: string): Promise<CacheFile> {
  const gateMeta = await requireAdapterForGate(store, phone);
  if (!gateMeta.adapter.cacheFiles.includes(name)) {
    throw httpError(`${name} is not in the working copy. Pull residents from the gate.`, 404);
  }
  return cacheFileOf(await loadCopies(store, phone, [name], { gateMeta }), name);
}

/**
 * Saves working-copy files for the gate's family (unspecified files stay as they are). Each must pass `adapter.sizeOk`
 * (keeping the base file's size, except Series-30 `names.bin` which may switch area-code layout). The files are decoded
 * into the working copy's values (plus encrypted `gate_working_secrets` when `adapter.directory.extractWorkingSecrets` is
 * present), which are stored only when the files rebuild from them byte for byte; otherwise nothing is saved (409).
 * Refused (409) while the base failed the round-trip check. Returns the changed blocks.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param files - Map of board filenames to binary buffers (`BoardFiles`).
 * @param mode - The area-code mode of the saved working copy.
 * @returns Promise resolving to `Record<string, number[]>`.
 */
export async function writeCacheFiles(
  store: Store,
  phone: string,
  files: BoardFiles,
  mode: AreaCodeMode | null,
  options?: { explicitRelays?: readonly (1 | 2)[] },
): Promise<Record<string, number[]>> {
  return (await saveCacheFiles(store, phone, files, mode, options)).blocks;
}

/**
 * `writeCacheFiles` that also returns the new status. When all of the gate family's cache files are given, the old
 * working copy isn't built first.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param files - Map of board filenames to binary buffers (`BoardFiles`).
 * @param mode - The area-code mode of the saved working copy (recorded in `gate_working`).
 * @param [options] - Optional `explicitRelays` whose unlocked Tracker markers should be dropped.
 * @returns Promise resolving to `{ blocks: Record<string, number[]>; status: CacheStatus }`.
 * @throws HTTP 404/409 error on invalid input or conflict.
 */
export async function saveCacheFiles(
  store: Store,
  phone: string,
  files: BoardFiles,
  mode: AreaCodeMode | null,
  options?: { explicitRelays?: readonly (1 | 2)[] },
): Promise<{ blocks: Record<string, number[]>; status: CacheStatus }> {
  return transaction(store, async (tx) => {
    await one(tx, 'SELECT 1 FROM managed_gates WHERE phone = $1 FOR UPDATE', [phoneDigits(phone)]);
    const gateMeta = await requireAdapterForGate(tx, phone);
    const { adapter } = gateMeta;
    const oldPrefs = adapter.layout === 'series30-triad' ? await lockPrefsRow(tx, phone) : null;
    const caps = capsForMeta(gateMeta);
    const hasLockedRelay =
      adapter.layout === 'series30-triad' &&
      (isTrackerRelayLocked(1, caps, oldPrefs?.tracker) ||
        isTrackerRelayLocked(2, caps, oldPrefs?.tracker));
    const copies = await loadCopies(tx, phone, adapter.cacheFiles, {
      build: !adapter.cacheFiles.every((file) => file in files) || hasLockedRelay,
      gateMeta,
      caps,
      tracker: oldPrefs?.tracker,
    });
    for (const name of Object.keys(files)) {
      if (!adapter.cacheFiles.includes(name) || !copies.hasWorking) {
        throw httpError(`${name} is not in the working copy. Pull residents from the gate.`, 404);
      }
    }
    if (!copies.baseOk) {
      throw httpError(
        'Editing is locked for this gate: its last pull could not be rebuilt byte for byte from its values (round-trip check). Nothing was saved.',
        409,
      );
    }
    const merged = new Map(copies.working);
    for (const [name, data] of Object.entries(files)) {
      const baseEntry = copies.base.get(name);
      if (!baseEntry) throw new Error(`Missing base file ${name}`);
      const base = baseEntry.data;
      if (!adapter.sizeOk(name, base, data))
        throw new Error(`${name} must stay ${base.length} bytes`);
      merged.set(name, { data, savedAt: new Date() });
    }
    const baseFiles = boardFilesOf(adapter, copies.base);
    const want = boardFilesOf(adapter, merged);
    const state = adapter.directory.decodeWorking(want, mode);
    const secrets = normalizeSecrets(adapter.directory.extractWorkingSecrets?.(baseFiles, want));
    let rebuilt: BoardFiles;
    try {
      rebuilt = adapter.directory.buildFiles(baseFiles, copies.baseMode, state, {
        masterCode: copies.masterCode,
        ...(secrets ? { secrets } : {}),
      });
    } catch (err) {
      throw httpError(
        `This change can't be stored as gate values (${(err as Error).message}). Nothing was saved.`,
        409,
      );
    }
    const diff = adapter.directory.fileDifferences(want, rebuilt);
    if (diff.length) {
      throw httpError(
        `This change can't be stored as gate values: rebuilding gives different bytes (${diff
          .map((problem) => `${problem.file} ${problem.bytes} at ${problem.offsets.join(' ')}`)
          .join('; ')}). Nothing was saved.`,
        409,
      );
    }
    let nextTracker = oldPrefs?.tracker;
    if (adapter.layout === 'series30-triad') {
      nextTracker = nextTrackerAfterRawWrite(
        oldPrefs?.tracker,
        copies.working.get('names.bin')?.data,
        merged.get('names.bin')?.data,
        caps,
      );
      if (options?.explicitRelays?.length && nextTracker) {
        const dropped: GateTracker = { ...nextTracker };
        for (const relay of options.explicitRelays) {
          if (isTrackerRelayLocked(relay, caps, oldPrefs?.tracker)) continue;
          const { prevKey, zeroKey } = TRACKER_RELAYS[relay];
          delete dropped[prevKey];
          delete dropped[zeroKey];
        }
        nextTracker = normalizeTracker(dropped);
      }
      await persistTrackerIfChanged(tx, phone, oldPrefs, nextTracker);
    }
    await saveWorkingState(tx, phone, state, {
      baseOk: true,
      settingMeta: (key) => adapter.settings.settingMetadataByKey(key),
    });
    if (adapter.directory.extractWorkingSecrets) {
      await saveWorkingSecrets(tx, phone, secrets);
    }
    const nextCopies: Loaded = {
      ...copies,
      tracker: nextTracker,
      working: merged,
      workingMode: state.areaCodeMode,
      workingSecrets: secrets,
    };
    const effective = effectiveWorking(nextCopies).map;
    return {
      blocks: Object.fromEntries(
        adapter.cacheFiles.flatMap((file): [string, number[]][] => {
          const b = copies.base.get(file);
          const m = effective.get(file);
          return b && m ? [[file, changed(blockMap(b.data, m.data, adapter.blockSize))]] : [];
        }),
      ),
      status: statusOf(
        nextCopies,
        await cloudPendingFlags(tx, phone, nextCopies.gateMeta),
        effective,
      ),
    };
  });
}

/**
 * Saves one working-copy file (see `writeCacheFiles`).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param name - Board filename.
 * @param data - Binary payload.
 * @param mode - The area-code mode of the saved working copy.
 * @returns Promise resolving to `{ changedBlocks: number[] }`.
 */
export async function writeCacheFile(
  store: Store,
  phone: string,
  name: string,
  data: Buffer,
  mode: AreaCodeMode | null,
): Promise<{ changedBlocks: number[] }> {
  return {
    changedBlocks: (await writeCacheFiles(store, phone, { [name]: data }, mode))[name] ?? [],
  };
}

/**
 * A working-copy file (`.bin`) or its change map (`.map`) for download, or `null`.
 * Only serves filenames belonging to the gate's `systemFamily` (`names/phone/cards` for Series-30, `data1812` for 1812).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param name - Requested `.bin` or `.map` filename.
 * @returns Promise resolving to `Buffer | null`.
 */
export async function cacheFileData(
  store: Store,
  phone: string,
  name: string,
): Promise<Buffer | null> {
  const gateMeta = await adapterForGate(store, phone);
  if (!gateMeta) return null;
  const bin = gateMeta.adapter.cacheFiles.find((file) => file === name || mapName(file) === name);
  if (!bin) return null;
  const copies = await loadCopies(store, phone, [bin], { gateMeta });
  const work = copies.working.get(bin);
  const base = copies.base.get(bin);
  if (!work || !base) return null;
  const eff = effectiveWorking(copies).map.get(bin) ?? work;
  if (name === bin) return eff.data;
  return blockMap(base.data, eff.data, copies.adapter.blockSize);
}

/**
 * Files and maps (keyed by `.bin` name) for a send, and the working copy's area-code mode. Refused when no byte
 * changed, a file is missing, or conflicts with the gate are still to be decided (`Keep mine` or `Take the gate's`).
 * `toSend`, when given, turns the base and the working bytes of each file into the shape the connection carries,
 * before the size test and the change map; `files` are then the bytes to send and `storedFiles` the working copy
 * as stored (the same buffers without `toSend`). `storedBaseFiles` and `baseMode` are the base copy as stored and its
 * recorded area-code mode, from the same read, so what a send checks is what it sends.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param [toSend] - `(name, bytes, copy, mode) => Buffer`; `mode` is the copy's recorded area-code mode.
 * @returns Promise resolving to `{ files, maps, changedBlocks, mode, storedFiles, storedBaseFiles, baseMode }`.
 */
export async function prepareSend(
  store: Store,
  phone: string,
  toSend?: (
    name: string,
    bytes: Buffer,
    copy: 'base' | 'working',
    mode: AreaCodeMode | null,
  ) => Buffer,
  options?: { allowUnedited?: boolean },
) {
  const copies = await loadCopies(store, phone);
  const { adapter } = copies;
  const effective = effectiveWorking(copies);
  const status = statusOf(copies, NO_CLOUD_PENDING, effective.map);
  const fail = (msg: string, code?: string): never => {
    throw httpError(msg, 409, code);
  };
  if (status.files.some((file) => !file.cached))
    fail(
      'The working copy is missing files. Pull residents from the gate.',
      'SEND_BLOCKED_MISSING_FILES',
    );
  if (status.conflicts.length) {
    fail(
      `Decide the ${status.conflicts.length} conflict(s) with the gate first (Keep mine or Take the gate's).`,
      'SEND_BLOCKED_CONFLICTS',
    );
  }
  if (!status.edited && !options?.allowUnedited)
    fail('The working copy has no changes to send.', 'NO_PENDING_CHANGES');
  const rawWorkingBoard = boardFilesOf(adapter, copies.working);
  const intendedFiles =
    adapter.layout === 'series30-triad'
      ? deriveIntendedBoardFiles(rawWorkingBoard, copies.caps, copies.tracker).files
      : rawWorkingBoard;
  const files: BoardFiles = {};
  const storedFiles: BoardFiles = {};
  const storedBaseFiles: BoardFiles = {};
  const maps: BoardFiles = {};
  const changedBlocks: Record<string, number[]> = {};
  for (const name of adapter.cacheFiles) {
    const storedEntry = effective.map.get(name);
    const storedBaseEntry = copies.base.get(name);
    if (!storedEntry || !storedBaseEntry) throw new Error(`Missing working copy file ${name}`);
    const stored = storedEntry.data;
    const storedBase = storedBaseEntry.data;
    const data = toSend ? toSend(name, stored, 'working', copies.workingMode) : stored;
    const base = toSend ? toSend(name, storedBase, 'base', copies.baseMode) : storedBase;
    if (!adapter.sizeOk(name, base, data)) fail(`${name} must stay ${base.length} bytes`);
    const map = blockMap(base, data, adapter.blockSize);
    files[name] = data;
    storedFiles[name] = stored;
    storedBaseFiles[name] = storedBase;
    maps[name] = map;
    changedBlocks[name] = changed(map);
  }
  return {
    files,
    maps,
    changedBlocks,
    mode: copies.workingMode,
    storedFiles,
    storedBaseFiles,
    baseMode: copies.baseMode,
    intendedFiles,
    maskedRelays: effective.maskedRelays,
  };
}

/**
 * Compares files pulled after a send with the working copy, or with `sent` (the files that were sent) when given.
 * `differentBlocks` lists the changed family blocks (128 B on Series-30, 64 B on 1812) per file.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param pulled - Map of board filenames to pulled buffers.
 * @param [sent] - Map of board filenames to the buffers that were sent.
 * @param [opts] - Optional half-open byte ranges per file to ignore during block comparison.
 * @returns Promise resolving to `{ matches, differentBlocks }`.
 */
export async function verifySend(
  store: Store,
  phone: string,
  pulled: Record<string, Buffer | undefined>,
  sent?: BoardFiles,
  opts?: { ignore?: Record<string, Array<[number, number]>> },
) {
  const { adapter } = await requireAdapterForGate(store, phone);
  const work = sent ? null : await readCacheFiles(store, phone);
  const differentBlocks: Record<string, number[] | 'size differs'> = {};
  for (const name of adapter.cacheFiles) {
    const data = sent ? sent[name] : work?.[name]?.data;
    const got = pulled[name];
    if (!data || !got || got.length !== data.length) {
      differentBlocks[name] = 'size differs';
      continue;
    }
    const blocks = changed(blockMap(data, got, adapter.blockSize, opts?.ignore?.[name]));
    if (blocks.length) differentBlocks[name] = blocks;
  }
  return { matches: !Object.keys(differentBlocks).length, differentBlocks };
}

/**
 * After a send whose check pull holds what was sent: when the working copy is still what was sent (its bytes and its
 * area-code mode), the pull becomes the base and the working copy (`null`, clearing any pending secret overlay); when
 * edits were saved during the send, the pull becomes the base and those edits, worked out against what was sent, stay
 * on top as unsent changes (`applyPull` with `sent`; its result). Run it while no edit is being saved.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param pulled - Map of board filenames to pulled buffers (`BoardFiles`).
 * @param mode - The pull's area-code mode.
 * @param sent - Map of board filenames to sent buffers (`BoardFiles`).
 * @param sentMode - The area-code mode of the working copy that was sent (`prepareSend`).
 * @returns Promise resolving to `(PullResult & { status: CacheStatus }) | null`.
 */
export async function acceptSentPull(
  store: Store,
  phone: string,
  pulled: BoardFiles,
  mode: AreaCodeMode | null,
  sent: BoardFiles,
  sentMode: AreaCodeMode | null,
  options?: { maskedRelays?: readonly TrackerMaskedRelay[] },
): Promise<(PullResult & { status: CacheStatus }) | null> {
  return transaction(store, async (tx) => {
    await one(tx, 'SELECT 1 FROM managed_gates WHERE phone = $1 FOR UPDATE', [phoneDigits(phone)]);
    const gateMeta = await requireAdapterForGate(tx, phone);
    const { adapter } = gateMeta;
    const oldPrefs = adapter.layout === 'series30-triad' ? await lockPrefsRow(tx, phone) : null;
    const caps = capsForMeta(gateMeta);
    const copies = await loadCopies(tx, phone, undefined, {
      gateMeta,
      caps,
      tracker: oldPrefs?.tracker,
    });
    const effective = effectiveWorking(copies).map;
    const stillSent =
      copies.hasWorking &&
      adapter.cacheFiles.every((name) => {
        const file = effective.get(name);
        return Boolean(file && sent[name]?.equals(file.data)) && copies.workingMode === sentMode;
      });
    const sentCopy: SentCopy = {
      files: sent,
      mode: sentMode,
      verified: true,
      ...(options?.maskedRelays && { maskedRelays: options.maskedRelays }),
    };
    if (stillSent) {
      const pulledMap = fileMap(adapter, pulled, new Date());
      const pulledNames = pulledMap.get('names.bin')?.data;
      let trackerForPull = oldPrefs?.tracker;
      if (adapter.layout === 'series30-triad') {
        trackerForPull = nextTrackerAfterRawWrite(
          trackerForPull,
          copies.working.get('names.bin')?.data,
          pulledNames,
          caps,
        );
        trackerForPull = nextTrackerAfterPull(trackerForPull, pulledNames, caps, sentCopy);
      }
      await setBase(tx, phone, adapter, pulledMap, mode);
      if (adapter.layout === 'series30-triad') {
        await persistTrackerIfChanged(tx, phone, oldPrefs, trackerForPull);
      }
      return null;
    }
    return applyPull(tx, phone, pulled, mode, undefined, sentCopy);
  });
}

/**
 * The area-code mode of a pulled image, worked out once per pull before it is stored. `null` on a family without
 * area-code modes. Otherwise the first rule that decides:
 *   1. what the image states itself;
 *   2. on the check pull of a send (`from.sent`) whose base has a recorded mode or states one, when the check verified
 *      or the pulled phone.bin is the uploaded one byte for byte and differs from the base's: the mode that was sent;
 *   3. where the gate has a base: the base's recorded mode, else what the base states;
 *   4. otherwise (no base, or a base stored before modes were recorded that states nothing): `from.configured`, the
 *      gate's effective area-code setting.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param files - The pulled files.
 * @param from - The send this pull checks (`sent`), and the gate's effective area-code setting (`configured`).
 * @returns Promise resolving to the mode, or `null`.
 */
export async function pulledAreaCodeMode(
  store: Store,
  phone: string,
  files: BoardFiles,
  from: {
    sent?: { mode: AreaCodeMode | null; verified: boolean; phone?: Buffer };
    configured: AreaCodeMode;
  },
): Promise<AreaCodeMode | null> {
  const { adapter } = await requireAdapterForGate(store, phone);
  if (!adapter.directory.modeEvidence) return null;
  const stated = adapter.directory.modeEvidence(files);
  if (stated !== null) return stated;
  const stored = await loadFiles(store, phone, adapter.cacheFiles);
  const base = hasAll(adapter, stored.base) ? boardFilesOf(adapter, stored.base) : null;
  const baseMode = base ? (stored.baseMode ?? adapter.directory.modeEvidence(base)) : null;
  const { sent } = from;
  if (sent && baseMode !== null && sent.mode !== null) {
    const pulledPhone = files['phone.bin'];
    const basePhone = base?.['phone.bin'];
    const phoneSent = Boolean(
      sent.phone && pulledPhone?.equals(sent.phone) && basePhone && !pulledPhone.equals(basePhone),
    );
    if (sent.verified || phoneSent) return sent.mode;
  }
  return baseMode ?? from.configured;
}
