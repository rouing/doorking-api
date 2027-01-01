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
import { trackerIntentFromPrefs } from './cloud-state.ts';
import { getFamilyAdapter, type GateFamilyAdapter } from './families/index.ts';
import { getGateAuthMeta } from './gate-list.ts';
import { capabilitiesFor } from './gate-pull.ts';
import { getPrefs } from './prefs.ts';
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
  { build = true, gateMeta }: { build?: boolean; gateMeta?: GateAdapterMeta } = {},
): Promise<Loaded> {
  const resolvedMeta = gateMeta ?? (await requireAdapterForGate(store, phone));
  const { adapter, masterCode } = resolvedMeta;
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

function statusOf(
  copies: Loaded,
  pending: { portalReconcilePending: boolean; nonBinaryPending: boolean } = NO_CLOUD_PENDING,
): CacheStatus {
  const files = copies.adapter.cacheFiles.map((name): CacheFileStatus => {
    const work = copies.working.get(name);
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
    const { adapter } = await requireAdapterForGate(tx, phone);
    await setBase(tx, phone, adapter, fileMap(adapter, files, at), mode);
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
    const { adapter } = await requireAdapterForGate(tx, phone);
    const files = await loadFiles(tx, phone, adapter.cacheFiles);
    if (!files.base.size)
      throw httpError('No resident files yet. Pull residents from the gate.', 404);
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
): { state: WorkingState; notKept: PullResult['notKept']; secrets: Record<string, string> | null } {
  const build = (
    working: WorkingState,
    activeSecrets: Record<string, string> | null,
  ): {
    state: WorkingState;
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
    return { state, secrets: extracted };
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
): RebasePlan {
  if (verified)
    return rebasePlan(sent, mine, gate, systemFamily, earlier, { keepLayout: true, secrets });
  const left = rebasePlan(oldBase, sent, gate, systemFamily, earlier, { secrets });
  if (left.layoutChanged) return left;
  const leftState = left.changes.reduce(
    (state, change) => withItem(state, change.kind, change.key, change.value),
    gate,
  );
  const later = rebasePlan(sent, mine, leftState, systemFamily, [], { keepLayout: true });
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
    const copies = await loadCopies(tx, phone);
    const { adapter } = copies;
    const pulled = fileMap(adapter, files, at);
    if (
      !hasAll(adapter, pulled) ||
      !hasAll(adapter, copies.base) ||
      !hasAll(adapter, copies.working)
    ) {
      await setBase(tx, phone, adapter, pulled, mode);
      return { outcome: 'new', ...none };
    }
    const oldBaseFiles = boardFilesOf(adapter, copies.base);
    if (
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
      return { outcome: 'unchanged', ...none };
    }
    // After a send, a working copy back at the base's values still undoes what the board now holds.
    if (!sent && !statusOf(copies).edited) {
      await setBase(tx, phone, adapter, pulled, mode);
      return { outcome: 'refreshed', ...none };
    }
    const board = boardFilesOf(adapter, pulled);
    const mine = await loadWorkingState(tx, phone);
    if (!mine) throw new Error('Working copy state missing during pull rebase');
    const oldBase = adapter.directory.decodeWorking(oldBaseFiles, copies.baseMode);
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
            mine.state,
            gateState,
            adapter.family,
            sent.verified,
            mine.conflicts,
            secretChannel,
          )
        : rebasePlan(oldBase, mine.state, gateState, adapter.family, mine.conflicts, {
            secrets: secretChannel,
          });
    const locked = !adapter.directory.checkRoundTrip(board, mode).ok;
    if (plan.layoutChanged || locked) {
      const count =
        lostChanges(
          sent?.verified && sentState ? sentState : oldBase,
          mine.state,
          gateState,
          adapter.family,
        ) +
        Object.keys(plan.carriedSecrets ?? {}).length +
        plan.secretNotKept.length;
      await setBase(tx, phone, adapter, pulled, mode);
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
      await writeCacheFiles(tx, phone, built, state.areaCodeMode);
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
): Promise<Record<string, number[]>> {
  return (await saveCacheFiles(store, phone, files, mode)).blocks;
}

/**
 * `writeCacheFiles` that also returns the new status. When all of the gate family's cache files are given, the old
 * working copy isn't built first.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param files - Map of board filenames to binary buffers (`BoardFiles`).
 * @param mode - The area-code mode of the saved working copy (recorded in `gate_working`).
 * @returns Promise resolving to `{ blocks: Record<string, number[]>; status: CacheStatus }`.
 * @throws HTTP 404/409 error on invalid input or conflict.
 */
export async function saveCacheFiles(
  store: Store,
  phone: string,
  files: BoardFiles,
  mode: AreaCodeMode | null,
): Promise<{ blocks: Record<string, number[]>; status: CacheStatus }> {
  return transaction(store, async (tx) => {
    await one(tx, 'SELECT 1 FROM managed_gates WHERE phone = $1 FOR UPDATE', [phoneDigits(phone)]);
    const gateMeta = await requireAdapterForGate(tx, phone);
    const { adapter } = gateMeta;
    const copies = await loadCopies(tx, phone, adapter.cacheFiles, {
      build: !adapter.cacheFiles.every((file) => file in files),
      gateMeta,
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
    await saveWorkingState(tx, phone, state, {
      baseOk: true,
      settingMeta: (key) => adapter.settings.settingMetadataByKey(key),
    });
    if (adapter.directory.extractWorkingSecrets) {
      await saveWorkingSecrets(tx, phone, secrets);
    }
    return {
      blocks: Object.fromEntries(
        adapter.cacheFiles.flatMap((file): [string, number[]][] => {
          const b = copies.base.get(file);
          const m = merged.get(file);
          return b && m ? [[file, changed(blockMap(b.data, m.data, adapter.blockSize))]] : [];
        }),
      ),
      status: await cacheStatusOf(tx, phone, {
        ...copies,
        working: merged,
        workingMode: state.areaCodeMode,
        workingSecrets: secrets,
      }),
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
  return name === bin ? work.data : blockMap(base.data, work.data, copies.adapter.blockSize);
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
  const status = statusOf(copies);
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
  const files: BoardFiles = {};
  const storedFiles: BoardFiles = {};
  const storedBaseFiles: BoardFiles = {};
  const maps: BoardFiles = {};
  const changedBlocks: Record<string, number[]> = {};
  for (const name of adapter.cacheFiles) {
    const storedEntry = copies.working.get(name);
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
): Promise<(PullResult & { status: CacheStatus }) | null> {
  return transaction(store, async (tx) => {
    await one(tx, 'SELECT 1 FROM managed_gates WHERE phone = $1 FOR UPDATE', [phoneDigits(phone)]);
    const work = await readCacheFiles(tx, phone);
    const stillSent = Object.entries(work).every(
      ([name, file]) => Boolean(sent[name]?.equals(file.data)) && file.mode === sentMode,
    );
    if (stillSent) {
      await replaceBase(tx, phone, pulled, mode);
      return null;
    }
    return applyPull(tx, phone, pulled, mode, undefined, {
      files: sent,
      mode: sentMode,
      verified: true,
    });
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
