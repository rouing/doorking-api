import { all, decryptBytes, encryptBytes, one, run, transaction, type Store, phoneDigits } from './db.ts';
import { getFamilyAdapter, type GateFamilyAdapter } from './families/index.ts';
import { getGateAuthMeta } from './gate-list.ts';
import {
  deleteWorkingState, describeConflict, diffStates, itemsOf,
  loadWorkingState, rebasePlan, sameItem, saveWorkingState, setConflicts, withItem,
  type Conflict, type ConflictKind, type ItemChange, type RebasePlan, type WorkingState,
} from './gate-state.ts';
import type { BoardFiles } from './types.ts';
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

/** Internal encrypted working-copy secret overlay filename (never exposed in `adapter.cacheFiles` or `/files/:name`). */
const WORKING_SECRETS_FILE = 'secrets1812.json';

/**
 * pulled: the gate's file is stored. A conflict as shown: { kind, key, label, gate, mine } (the two values in words).
 */
type CacheFileStatus =
  | { name: string; cached: false; pulled: boolean }
  | { name: string; cached: true; changedBlocks: number[]; baseTime: Date; savedTime: Date };
export interface ConflictView extends Conflict { gate: string; mine: string }
export interface CacheStatus { exists: boolean; edited: boolean; conflicts: ConflictView[]; files: CacheFileStatus[] }
interface StoredFile { data: Buffer; savedAt: Date }
type Copy = 'pulled' | 'base' | 'working';
type Copies = Record<Copy, Map<string, StoredFile>>;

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
function blockMap(base: Buffer, work: Buffer, blockSize: number, ignore?: Array<[number, number]>): Buffer {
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
  const rows = await all<{ copy: Copy; name: string; data: Buffer; saved_at: string }>(store,
    'SELECT copy, name, data, saved_at FROM gate_files WHERE phone = $1 AND name = ANY($2)', [phoneDigits(phone), [...names]]);
  const out: Copies = { pulled: new Map(), base: new Map(), working: new Map() };
  for (const row of rows) out[row.copy].set(row.name, { data: decryptBytes(store, row.data), savedAt: new Date(row.saved_at) });
  return out;
}

const boardFilesOf = (adapter: GateFamilyAdapter, files: Map<string, StoredFile>): BoardFiles =>
  Object.fromEntries(adapter.cacheFiles.map((name) => [name, files.get(name)!.data]));

const hasAll = (adapter: GateFamilyAdapter, files: Map<string, StoredFile>): boolean =>
  adapter.cacheFiles.every((file) => files.has(file));

interface GateAdapterMeta {
  adapter: GateFamilyAdapter;
  masterCode?: string;
}

async function adapterForGate(store: Store, phone: string): Promise<GateAdapterMeta> {
  const meta = await getGateAuthMeta(store, phone);
  return {
    adapter: getFamilyAdapter(meta?.systemFamily ?? 'series30'),
    masterCode: meta?.masterCode,
  };
}

function normalizeSecrets(raw: Record<string, string> | null | undefined): Record<string, string> | null {
  if (!raw) return null;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

function parseWorkingSecrets(buf: Buffer | undefined): Record<string, string> | null {
  if (!buf?.length) return null;
  try {
    const parsed = JSON.parse(buf.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return normalizeSecrets(parsed as Record<string, string>);
  } catch {
    return null;
  }
}

async function deleteWorkingSecrets(store: Store, phone: string): Promise<void> {
  await run(
    store,
    "DELETE FROM gate_files WHERE phone = $1 AND copy = 'working' AND name = $2",
    [phoneDigits(phone), WORKING_SECRETS_FILE],
  );
}

async function saveWorkingSecrets(
  store: Store,
  phone: string,
  secrets: Record<string, string> | null | undefined,
  savedAt: Date = new Date(),
): Promise<void> {
  const normalized = normalizeSecrets(secrets);
  if (normalized) {
    await putFile(store, phone, 'working', WORKING_SECRETS_FILE, Buffer.from(JSON.stringify(normalized), 'utf8'), savedAt);
  } else {
    await deleteWorkingSecrets(store, phone);
  }
}

/**
 * The base from `gate_files`; working built from base and the working copy's values, with the master code saved with
 * the gate's login (`managed_gates`; for a gate not managed here the base's bytes stay) and any encrypted working-copy
 * secret overlay (`secrets1812.json`). `conflicts`: as stored; `hasWorking`: a working copy exists; `build: false`
 * skips building its files (`working` stays empty).
 */
type Loaded = Copies & {
  adapter: GateFamilyAdapter;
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
  const { adapter, masterCode } = gateMeta ?? await adapterForGate(store, phone);
  const baseNames = names ? [...new Set([...names, ...adapter.cacheFiles])] : [...adapter.cacheFiles];
  const queryNames = adapter.directory.extractWorkingSecrets
    ? [...new Set([...baseNames, WORKING_SECRETS_FILE])]
    : baseNames;
  const files = await loadFiles(store, phone, queryNames);
  const secretRow = adapter.directory.extractWorkingSecrets ? files.working.get(WORKING_SECRETS_FILE) : undefined;
  const workingSecrets = parseWorkingSecrets(secretRow?.data);
  files.working = new Map();
  /** One query after another: store may be a transaction's single connection (no concurrent queries on it). */
  const working = await loadWorkingState(store, phone);
  const hasWorking = Boolean(working && hasAll(adapter, files.base));
  if (working && hasWorking && build) {
    const built = adapter.directory.buildFiles(
      boardFilesOf(adapter, files.base),
      working.state,
      { masterCode, ...(workingSecrets ? { secrets: workingSecrets } : {}) },
    );
    const savedAt = secretRow && secretRow.savedAt > working.savedAt ? secretRow.savedAt : working.savedAt;
    for (const file of adapter.cacheFiles) {
      if (built[file]) files.working.set(file, { data: built[file], savedAt });
    }
  }
  return {
    ...files,
    adapter,
    baseOk: Boolean(working && working.baseOk),
    masterCode,
    workingSecrets,
    conflicts: working ? working.conflicts : [],
    hasWorking,
  };
}

async function putFile(store: Store, phone: string, copy: Copy, name: string, data: Buffer, savedAt: Date = new Date()): Promise<void> {
  await run(store, `INSERT INTO gate_files (phone, copy, name, data, saved_at) VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (phone, copy, name) DO UPDATE SET data = excluded.data, saved_at = excluded.saved_at`,
  [phoneDigits(phone), copy, name, encryptBytes(store, data), savedAt.toISOString()]);
}

function statusOf(copies: Loaded): CacheStatus {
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
  const cached = files.filter((file): file is Extract<CacheFileStatus, { cached: true }> => file.cached);
  return { exists: cached.length > 0, edited: cached.some((file) => file.changedBlocks.length), conflicts: liveConflicts(copies), files };
}

/**
 * The stored conflicts whose item still differs between the working copy and the gate, with both values in words.
 *
 * @param copies - `Loaded` working/base copies.
 * @returns `ConflictView[]` result.
 */
function liveConflicts(copies: Loaded): ConflictView[] {
  if (!copies.conflicts.length || !hasAll(copies.adapter, copies.working) || !hasAll(copies.adapter, copies.base)) return [];
  const [mine, gate] = [
    itemsOf(copies.adapter.directory.decodeWorking(boardFilesOf(copies.adapter, copies.working))),
    itemsOf(copies.adapter.directory.decodeWorking(boardFilesOf(copies.adapter, copies.base))),
  ];
  return copies.conflicts.flatMap((conflict) => {
    const [yours, theirs] = [mine[conflict.kind].get(conflict.key) ?? null, gate[conflict.kind].get(conflict.key) ?? null];
    return sameItem(conflict.kind, yours, theirs) ? [] : [{ ...conflict, ...describeConflict(conflict.kind, theirs, yours) }];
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
  return statusOf(await loadCopies(store, phone));
}

/**
 * Reads a single base file from `gate_files` (the latest residents pull), or `null` when absent.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param name - Lowercase board filename (e.g. `'names.bin'`, `'data1812.bin'`).
 * @returns Promise resolving to the decrypted file buffer, or `null` when not stored.
 */
export async function readBaseFile(store: Store, phone: string, name: string): Promise<Buffer | null> {
  if (name === WORKING_SECRETS_FILE) return null;
  const row = await one<{ data: Buffer }>(
    store,
    "SELECT data FROM gate_files WHERE phone = $1 AND copy = 'base' AND name = $2",
    [phoneDigits(phone), name],
  );
  return row ? decryptBytes(store, row.data) : null;
}

/**
 * The gate's base files as stored (the latest residents pull), keyed by the gate family's cache filenames
 * (`names.bin`/`phone.bin`/`cards.bin` for Series-30, `data1812.bin` for 1812), or `null` when one is missing.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `BoardFiles | null`.
 */
export async function readBaseFiles(store: Store, phone: string): Promise<BoardFiles | null> {
  const { adapter } = await adapterForGate(store, phone);
  const files = await loadFiles(store, phone, adapter.cacheFiles);
  return hasAll(adapter, files.base) ? boardFilesOf(adapter, files.base) : null;
}

/**
 * Makes `files` the base and the working copy their values (no unsent changes, no conflicts, any pending
 * `secrets1812.json` cleared). A missing file drops the working copy. When the files fail the round-trip check,
 * editing stays locked (`baseOk: false`).
 *
 * @param tx - Active database transaction store.
 * @param phone - Gate system phone number (digits or formatted).
 * @param adapter - Hardware family adapter for the gate.
 * @param files - Map of board filenames to stored files.
 */
async function setBase(tx: Store, phone: string, adapter: GateFamilyAdapter, files: Map<string, StoredFile>): Promise<void> {
  for (const name of adapter.cacheFiles) {
    const file = files.get(name);
    if (!file) {
      await run(tx, "DELETE FROM gate_files WHERE phone = $1 AND copy = 'base' AND name = $2", [phoneDigits(phone), name]);
      continue;
    }
    await putFile(tx, phone, 'base', name, file.data, file.savedAt);
  }
  await run(tx, "DELETE FROM gate_files WHERE phone = $1 AND copy IN ('pulled', 'working')", [phoneDigits(phone)]);
  if (!hasAll(adapter, files)) { await deleteWorkingState(tx, phone); return; }
  const board = boardFilesOf(adapter, files);
  await saveWorkingState(tx, phone, adapter.directory.decodeWorking(board), {
    baseOk: adapter.directory.checkRoundTrip(board).ok,
    settingMeta: adapter.settings.settingMetadataByKey,
  });
  await setConflicts(tx, phone, []);
}

const fileMap = (adapter: GateFamilyAdapter, files: BoardFiles, at: Date) => new Map(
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
 * @param [at] - Timestamp (`Date`).
 * @returns Promise resolving to `CacheStatus`.
 */
export async function replaceBase(store: Store, phone: string, files: BoardFiles, at: Date = new Date()): Promise<CacheStatus> {
  await transaction(store, async (tx) => {
    const { adapter } = await adapterForGate(tx, phone);
    await setBase(tx, phone, adapter, fileMap(adapter, files, at));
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
    const { adapter } = await adapterForGate(tx, phone);
    const files = await loadFiles(tx, phone, adapter.cacheFiles);
    if (!files.base.size) throw httpError('No resident files yet. Pull residents from the gate.', 404);
    await setBase(tx, phone, adapter, files.base);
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
  outcome: 'new' | 'unchanged' | 'refreshed' | 'rebased' | 'dropped';
  kept: number; fromGate: number; conflicts: Conflict[];
  notKept: { kind: ConflictKind; key: string; label: string; error: string }[];
  dropped?: { count: number; reason: string };
}

/**
 * Builds the working copy for a rebase: every change at once, else one at a time, leaving out those the files can't
 * take (for example an entry code the gate now gives to someone else). The middle-entry pointer is worked out again
 * when the directory differs from the pull's.
 *
 * @param adapter - Hardware family adapter for the gate.
 * @param base - Base (last-pulled) board files.
 * @param plan - `RebasePlan` value.
 * @param [masterCode] - 4-digit gate master code.
 * @param [secrets] - Pending working-copy secret overlay to preserve across the rebase.
 * @returns `{ state: WorkingState; notKept: PullResult['notKept']; secrets: Record<string, string> | null }` result.
 * @throws Error when the pull itself cannot be built into a working copy.
 */
function buildRebase(
  adapter: GateFamilyAdapter,
  base: BoardFiles,
  plan: RebasePlan,
  masterCode?: string,
  secrets?: Record<string, string> | null,
): { state: WorkingState; notKept: PullResult['notKept']; secrets: Record<string, string> | null } {
  const build = (working: WorkingState, activeSecrets: Record<string, string> | null): {
    state: WorkingState;
    secrets: Record<string, string> | null;
  } => {
    const built = adapter.directory.withPointer(
      base,
      adapter.directory.buildFiles(base, working, { masterCode, ...(activeSecrets ? { secrets: activeSecrets } : {}) }),
    );
    const state = adapter.directory.decodeWorking(built);
    const extracted = normalizeSecrets(adapter.directory.extractWorkingSecrets?.(base, built));
    const rebuilt = adapter.directory.buildFiles(
      base,
      state,
      { masterCode, ...(extracted ? { secrets: extracted } : {}) },
    );
    const diff = adapter.directory.fileDifferences(built, rebuilt);
    if (diff.length) throw new Error(`rebuilding gives different bytes (${diff.map((problem) => problem.file).join(', ')})`);
    return { state, secrets: extracted };
  };
  const put = (working: WorkingState, change: ItemChange) => withItem(working, change.kind, change.key, change.value);
  const initialSecrets = normalizeSecrets(secrets);
  try {
    return { ...build(plan.changes.reduce(put, plan.gate), initialSecrets), notKept: [] };
  } catch { /* keep the changes one by one below */ }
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
    } catch (err) { notKept.push({ kind: change.kind, key: change.key, label: change.label, error: (err as Error).message }); }
  }
  try {
    const final = build(working, activeSecrets);
    return { ...final, notKept };
  } catch (err) {
    throw new Error(`The pull can't be built into a working copy: ${(err as Error).message}`);
  }
}

/**
 * How many items a values patch changes.
 *
 * @param working - Decoded working-copy state before.
 * @param after - Decoded working-copy state after.
 * @returns `number` result.
 */
const patchSize = (working: WorkingState, after: WorkingState): number => {
  const patch = diffStates(working, after);
  return patch ? ['residents', 'cards', 'settings'].reduce((total, key) => total + Object.keys((patch as Record<string, object>)[key] || {}).length, 0) : 0;
};

/**
 * A residents pull: its files become the base (what the gate holds) at once, and the working copy follows. Unsent
 * changes are put back on top of the pull (see `rebasePlan`); when the gate's or the working copy's directory code
 * digits or area-code mode changed, or the pull can't be edited (round-trip check), the gate's version is taken
 * and the changes are dropped. Other files (e.g. `rcv_out.bin`) are ignored. Run it while no edit is being saved.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param files - Map of board filenames to binary buffers (`BoardFiles`).
 * @param [at] - Timestamp (`Date`).
 * @returns Promise resolving to `PullResult & { status: CacheStatus }`.
 */
export async function applyPull(store: Store, phone: string, files: BoardFiles, at: Date = new Date()):
  Promise<PullResult & { status: CacheStatus }> {
  const none = { kept: 0, fromGate: 0, conflicts: [], notKept: [] };
  const result = await transaction(store, async (tx): Promise<PullResult> => {
    const copies = await loadCopies(tx, phone);
    const { adapter } = copies;
    const pulled = fileMap(adapter, files, at);
    if (!hasAll(adapter, pulled) || !hasAll(adapter, copies.base) || !hasAll(adapter, copies.working)) {
      await setBase(tx, phone, adapter, pulled);
      return { outcome: 'new', ...none };
    }
    if (adapter.cacheFiles.every((file) => pulled.get(file)!.data.equals(copies.base.get(file)!.data))) {
      for (const file of adapter.cacheFiles) await putFile(tx, phone, 'base', file, pulled.get(file)!.data, at);
      return { outcome: 'unchanged', ...none };
    }
    if (!statusOf(copies).edited) {
      await setBase(tx, phone, adapter, pulled);
      return { outcome: 'refreshed', ...none };
    }
    const oldBaseFiles = boardFilesOf(adapter, copies.base);
    const board = boardFilesOf(adapter, pulled);
    const mine = (await loadWorkingState(tx, phone))!;
    const oldBase = adapter.directory.decodeWorking(oldBaseFiles);
    const plan = rebasePlan(oldBase, mine.state, adapter.directory.decodeWorking(board), mine.conflicts);
    const locked = !adapter.directory.checkRoundTrip(board).ok;
    if (plan.layoutChanged || locked) {
      const count = patchSize(oldBase, mine.state) + Object.keys(copies.workingSecrets ?? {}).length;
      await setBase(tx, phone, adapter, pulled);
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
    const secretNotKept: PullResult['notKept'] = [];
    let carriedSecrets: Record<string, string> | null = null;
    if (copies.workingSecrets && adapter.directory.extractWorkingSecrets) {
      const gateChangedSecrets = normalizeSecrets(adapter.directory.extractWorkingSecrets(oldBaseFiles, board));
      const keptSecrets: Record<string, string> = {};
      for (const [key, value] of Object.entries(copies.workingSecrets)) {
        if (gateChangedSecrets && key in gateChangedSecrets) {
          if (gateChangedSecrets[key] !== value) {
            secretNotKept.push({
              kind: 'setting',
              key,
              label: adapter.settings.settingMetadataByKey(key)?.name || key,
              error: 'secret changed at the gate',
            });
          }
        } else {
          keptSecrets[key] = value;
        }
      }
      if (Object.keys(keptSecrets).length) carriedSecrets = keptSecrets;
    }
    const built = buildRebase(adapter, board, plan, copies.masterCode, carriedSecrets);
    for (const name of adapter.cacheFiles) await putFile(tx, phone, 'base', name, pulled.get(name)!.data, at);
    await saveWorkingState(tx, phone, built.state, {
      baseOk: true,
      savedAt: mine.savedAt,
      settingMeta: adapter.settings.settingMetadataByKey,
    });
    if (adapter.directory.extractWorkingSecrets) {
      await saveWorkingSecrets(tx, phone, built.secrets, mine.savedAt);
    }
    const notKept = [...built.notKept, ...secretNotKept];
    const skippedKeys = new Set(built.notKept.map((item) => `${item.kind}:${item.key}`));
    const keptPlanChanges = plan.changes.filter((change) => !skippedKeys.has(`${change.kind}:${change.key}`)).length;
    const keptSecretCount = Object.keys(built.secrets ?? {}).length;
    const conflicts = plan.conflicts.filter((conflict) => !notKept.some((skipped) => skipped.kind === conflict.kind && skipped.key === conflict.key));
    await setConflicts(tx, phone, conflicts);
    return { outcome: 'rebased', kept: keptPlanChanges + keptSecretCount, fromGate: plan.fromGate, conflicts, notKept };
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
export async function resolveConflict(store: Store, phone: string, { kind, key, choice }: { kind: unknown; key: unknown; choice: unknown }): Promise<CacheStatus> {
  if (choice !== 'mine' && choice !== 'gate') throw httpError('choice must be "mine" or "gate"', 400);
  return transaction(store, async (tx) => {
    const copies = await loadCopies(tx, phone);
    const { adapter } = copies;
    const conflict = copies.conflicts.find((item) => item.kind === kind && item.key === String(key));
    if (!conflict) throw httpError('There is no such conflict', 404);
    if (choice === 'gate' && hasAll(adapter, copies.working)) {
      const baseBuffers = boardFilesOf(adapter, copies.base);
      const workBuffers = boardFilesOf(adapter, copies.working);
      const gateValue = itemsOf(adapter.directory.decodeWorking(baseBuffers))[conflict.kind].get(conflict.key) ?? null;
      let built: BoardFiles;
      try {
        built = adapter.directory.withPointer(
          workBuffers,
          adapter.directory.buildFiles(
            baseBuffers,
            withItem(adapter.directory.decodeWorking(workBuffers), conflict.kind, conflict.key, gateValue),
            { masterCode: copies.masterCode, ...(copies.workingSecrets ? { secrets: copies.workingSecrets } : {}) },
          ),
        );
      } catch (err) { throw httpError(`Can't take the gate's value: ${(err as Error).message}`, 409); }
      await writeCacheFiles(tx, phone, built);
    }
    await setConflicts(tx, phone, copies.conflicts.filter((other) => other !== conflict));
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
 * `{ data, base, savedTime, baseTime }` for each working-copy file (throws 404 when one is missing).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `CacheFiles`.
 */
export async function readCacheFiles(store: Store, phone: string): Promise<CacheFiles> {
  return filesOf(await loadCopies(store, phone));
}
type CacheFiles = Record<string, { data: Buffer; base: Buffer; savedTime: Date; baseTime: Date }>;
function filesOf(copies: Loaded): CacheFiles {
  return Object.fromEntries(copies.adapter.cacheFiles.map((name) => {
    const work = copies.working.get(name);
    const base = copies.base.get(name);
    if (!work || !base) throw httpError(`${name} is not in the working copy. Pull residents from the gate.`, 404);
    return [name, { data: work.data, base: base.data, savedTime: work.savedAt, baseTime: base.savedAt }];
  }));
}

/**
 * The working copy's files (see `readCacheFiles`) and status (see `cacheStatus`) from one build, making the working
 * copy first when there is none yet (see `ensureCache`).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `{ files: CacheFiles; status: CacheStatus }`.
 */
export async function readCache(store: Store, phone: string): Promise<{ files: CacheFiles; status: CacheStatus }> {
  let copies = await loadCopies(store, phone);
  if (!statusOf(copies).exists) { await resetCache(store, phone); copies = await loadCopies(store, phone); }
  return { files: filesOf(copies), status: statusOf(copies) };
}

/**
 * `{ data, base, savedTime, baseTime }` for one cached file belonging to the gate's family.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param name - Board filename (e.g. `'names.bin'` or `'data1812.bin'`).
 * @returns Promise resolving to `{ data: Buffer; base: Buffer; savedTime: Date; baseTime: Date }`.
 * @throws HTTP 404 error when `name` is not valid for the gate's family or not cached.
 */
export async function readCacheFile(store: Store, phone: string, name: string):
  Promise<{ data: Buffer; base: Buffer; savedTime: Date; baseTime: Date }> {
  const gateMeta = await adapterForGate(store, phone);
  if (!gateMeta.adapter.cacheFiles.includes(name)) {
    throw httpError(`${name} is not in the working copy. Pull residents from the gate.`, 404);
  }
  const copies = await loadCopies(store, phone, [name], { gateMeta });
  const work = copies.working.get(name);
  const base = copies.base.get(name);
  if (!work || !base) throw httpError(`${name} is not in the working copy. Pull residents from the gate.`, 404);
  return { data: work.data, base: base.data, savedTime: work.savedAt, baseTime: base.savedAt };
}

/**
 * Saves working-copy files for the gate's family (unspecified files stay as they are). Each must pass `adapter.sizeOk`
 * (keeping the base file's size, except Series-30 `names.bin` which may switch area-code layout). The files are decoded
 * into the working copy's values (plus encrypted `secrets1812.json` when `adapter.directory.extractWorkingSecrets` is
 * present), which are stored only when the files rebuild from them byte for byte; otherwise nothing is saved (409).
 * Refused (409) while the base failed the round-trip check. Returns the changed blocks.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param files - Map of board filenames to binary buffers (`BoardFiles`).
 * @returns Promise resolving to `Record<string, number[]>`.
 */
export async function writeCacheFiles(store: Store, phone: string, files: BoardFiles): Promise<Record<string, number[]>> {
  return (await saveCacheFiles(store, phone, files)).blocks;
}

/**
 * `writeCacheFiles` that also returns the new status. When all of the gate family's cache files are given, the old
 * working copy isn't built first.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param files - Map of board filenames to binary buffers (`BoardFiles`).
 * @returns Promise resolving to `{ blocks: Record<string, number[]>; status: CacheStatus }`.
 * @throws HTTP 404/409 error on invalid input or conflict.
 */
export async function saveCacheFiles(store: Store, phone: string, files: BoardFiles):
  Promise<{ blocks: Record<string, number[]>; status: CacheStatus }> {
  const gateMeta = await adapterForGate(store, phone);
  const { adapter } = gateMeta;
  const copies = await loadCopies(store, phone, adapter.cacheFiles, {
    build: !adapter.cacheFiles.every((file) => file in files),
    gateMeta,
  });
  for (const name of Object.keys(files)) {
    if (!adapter.cacheFiles.includes(name) || !copies.hasWorking) {
      throw httpError(`${name} is not in the working copy. Pull residents from the gate.`, 404);
    }
  }
  if (!copies.baseOk) {
    throw httpError('Editing is locked for this gate: its last pull could not be rebuilt byte for byte from its values (round-trip check). Nothing was saved.', 409);
  }
  const merged = new Map(copies.working);
  for (const [name, data] of Object.entries(files)) {
    const base = copies.base.get(name)!.data;
    if (!adapter.sizeOk(name, base, data)) throw new Error(`${name} must stay ${base.length} bytes`);
    merged.set(name, { data, savedAt: new Date() });
  }
  const baseFiles = boardFilesOf(adapter, copies.base);
  const want = boardFilesOf(adapter, merged);
  const state = adapter.directory.decodeWorking(want);
  const secrets = normalizeSecrets(adapter.directory.extractWorkingSecrets?.(baseFiles, want));
  let rebuilt: BoardFiles;
  try {
    rebuilt = adapter.directory.buildFiles(
      baseFiles,
      state,
      { masterCode: copies.masterCode, ...(secrets ? { secrets } : {}) },
    );
  } catch (err) {
    throw httpError(`This change can't be stored as gate values (${(err as Error).message}). Nothing was saved.`, 409);
  }
  const diff = adapter.directory.fileDifferences(want, rebuilt);
  if (diff.length) {
    throw httpError(`This change can't be stored as gate values: rebuilding gives different bytes (${diff
      .map((problem) => `${problem.file} ${problem.bytes} at ${problem.offsets.join(' ')}`).join('; ')}). Nothing was saved.`, 409);
  }
  await transaction(store, async (tx) => {
    await saveWorkingState(tx, phone, state, {
      baseOk: true,
      settingMeta: adapter.settings.settingMetadataByKey,
    });
    if (adapter.directory.extractWorkingSecrets) {
      await saveWorkingSecrets(tx, phone, secrets);
    }
  });
  return {
    blocks: Object.fromEntries(adapter.cacheFiles.map((file) => [
      file,
      changed(blockMap(copies.base.get(file)!.data, merged.get(file)!.data, adapter.blockSize)),
    ])),
    status: statusOf({ ...copies, working: merged, workingSecrets: secrets }),
  };
}

/**
 * Saves one working-copy file (see `writeCacheFiles`).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param name - Board filename.
 * @param data - Binary payload.
 * @returns Promise resolving to `{ changedBlocks: number[] }`.
 */
export async function writeCacheFile(store: Store, phone: string, name: string, data: Buffer): Promise<{ changedBlocks: number[] }> {
  return { changedBlocks: (await writeCacheFiles(store, phone, { [name]: data }))[name] };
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
export async function cacheFileData(store: Store, phone: string, name: string): Promise<Buffer | null> {
  const gateMeta = await adapterForGate(store, phone);
  const bin = gateMeta.adapter.cacheFiles.find((file) => file === name || mapName(file) === name);
  if (!bin) return null;
  const copies = await loadCopies(store, phone, [bin], { gateMeta });
  const work = copies.working.get(bin);
  const base = copies.base.get(bin);
  if (!work || !base) return null;
  return name === bin ? work.data : blockMap(base.data, work.data, copies.adapter.blockSize);
}

/**
 * Files and maps (keyed by `.bin` name) for a send. Refused when nothing changed, a file is missing, or conflicts with
 * the gate are still to be decided (`Keep mine` or `Take the gate's`).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `{ files, maps, changedBlocks }`.
 */
export async function prepareSend(store: Store, phone: string) {
  const copies = await loadCopies(store, phone);
  const { adapter } = copies;
  const status = statusOf(copies);
  const fail = (msg: string): never => { throw httpError(msg, 409); };
  if (status.files.some((file) => !file.cached)) fail('The working copy is missing files. Pull residents from the gate.');
  if (status.conflicts.length) {
    fail(`Decide the ${status.conflicts.length} conflict(s) with the gate first (Keep mine or Take the gate's).`);
  }
  if (!status.edited) fail('The working copy has no changes to send.');
  const files: BoardFiles = {};
  const maps: BoardFiles = {};
  const changedBlocks: Record<string, number[]> = {};
  for (const name of adapter.cacheFiles) {
    const data = copies.working.get(name)!.data;
    const base = copies.base.get(name)!.data;
    if (!adapter.sizeOk(name, base, data)) fail(`${name} must stay ${base.length} bytes`);
    const map = blockMap(base, data, adapter.blockSize);
    files[name] = data;
    maps[name] = map;
    changedBlocks[name] = changed(map);
  }
  return { files, maps, changedBlocks };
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
  const { adapter } = await adapterForGate(store, phone);
  const work = sent ? null : await readCacheFiles(store, phone);
  const differentBlocks: Record<string, number[] | 'size differs'> = {};
  for (const name of adapter.cacheFiles) {
    const data = sent ? sent[name] : work![name].data;
    const got = pulled[name];
    if (!data || !got || got.length !== data.length) { differentBlocks[name] = 'size differs'; continue; }
    const blocks = changed(blockMap(data, got, adapter.blockSize, opts?.ignore?.[name]));
    if (blocks.length) differentBlocks[name] = blocks;
  }
  return { matches: !Object.keys(differentBlocks).length, differentBlocks };
}

/**
 * After a send whose check pull holds what was sent: when the working copy is still what was sent, the pull becomes
 * the base and the working copy (`null`, clearing any pending secret overlay); when edits were saved during the send,
 * the pull is applied like any residents pull, so they stay on top as unsent changes (its result). Run it while no edit
 * is being saved.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param pulled - Map of board filenames to pulled buffers (`BoardFiles`).
 * @param sent - Map of board filenames to sent buffers (`BoardFiles`).
 * @returns Promise resolving to `(PullResult & { status: CacheStatus }) | null`.
 */
export async function acceptSentPull(store: Store, phone: string, pulled: BoardFiles, sent: BoardFiles):
  Promise<(PullResult & { status: CacheStatus }) | null> {
  if ((await verifySend(store, phone, sent)).matches) { await replaceBase(store, phone, pulled); return null; }
  return applyPull(store, phone, pulled);
}
