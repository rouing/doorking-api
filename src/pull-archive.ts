/**
 * @module src/pull-archive
 *
 * Point-in-time archive of residents pulls. Stores encrypted board files in the normalized child table
 * `gate_pull_archive_files(pull_id, name, data)` keyed by hardware family (`names.bin`/`phone.bin`/`cards.bin`
 * for `series30`/`series4e`, `data1812.bin` for `series1812`). Keeps up to the newest 50 distinct pulls per gate.
 */
import crypto from 'node:crypto';
import {
  all,
  decryptBytes,
  encryptBytes,
  one,
  phoneDigits,
  run,
  transaction,
  type Store,
} from './db.ts';
import { getFamilyAdapter } from './families/index.ts';
import { getGateFamily } from './gate-list.ts';
import {
  isSystemFamily,
  type AreaCodeMode,
  type BoardFiles,
  type PullArchiveEntry,
  type SystemFamily,
} from './types.ts';

const MAX_ARCHIVED_PULLS = 50;

interface ArchiveMetaRow {
  id: number;
  system_family: SystemFamily;
  pulled_at: string;
  actor: string;
  residents_count: number;
  cards_count: number;
}

interface ArchiveFullRow extends ArchiveMetaRow {
  area_code_mode: AreaCodeMode | null;
}

const fromRow = (row: ArchiveMetaRow): PullArchiveEntry => ({
  id: Number(row.id),
  pulledAt: row.pulled_at,
  actor: row.actor,
  residentsCount: row.residents_count,
  cardsCount: row.cards_count,
});

function buffersHash(cacheFiles: readonly string[], files: BoardFiles): string {
  const hash = crypto.createHash('sha256');
  // Hash strictly in canonical adapter.cacheFiles order (preserving legacy Series-30 SHA-256 continuity).
  for (const name of cacheFiles) {
    const buf = files[name];
    if (!buf) throw new Error(`Missing required archive file: ${name}`);
    hash.update(buf);
  }
  return hash.digest('hex');
}

/**
 * Archives a pulled set of board files for `phone` unless the newest archived entry already has identical bytes and
 * the same area-code mode. Automatically prunes entries older than `MAX_ARCHIVED_PULLS`.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param files - Pulled board buffers (`BoardFiles` keyed by lowercase cache filename).
 * @param options - Archive metadata.
 * @param options.actor - Username or actor that initiated the pull.
 * @param [options.at] - Pull timestamp (defaults to now).
 * @param [options.systemFamily] - Optional explicit hardware family (resolved via `getGateFamily` when omitted).
 * @param options.mode - The pull's area-code mode (`null` on a family without area-code modes).
 * @returns Promise resolving to the new `PullArchiveEntry`, or `null` when unchanged from the previous snapshot.
 * @throws Error when any required `adapter.cacheFiles` buffer is missing from `files`.
 */
export async function archivePull(
  store: Store,
  phone: string,
  files: BoardFiles,
  {
    actor,
    at = new Date(),
    systemFamily,
    mode,
  }: { actor: string; at?: Date; systemFamily?: SystemFamily; mode: AreaCodeMode | null },
): Promise<PullArchiveEntry | null> {
  const phoneKey = phoneDigits(phone);

  return transaction(store, async (tx) => {
    const resolvedFamily: SystemFamily = systemFamily ?? (await getGateFamily(tx, phoneKey));
    const adapter = getFamilyAdapter(resolvedFamily);
    const missing = adapter.cacheFiles.filter((name) => !Buffer.isBuffer(files[name]));
    if (missing.length) {
      throw new Error(
        `Cannot archive ${resolvedFamily} pull: missing required file(s): ${missing.join(', ')}`,
      );
    }
    const hash = buffersHash(adapter.cacheFiles, files);
    const latest = await one<{ hash: string; area_code_mode: AreaCodeMode | null }>(
      tx,
      'SELECT hash, area_code_mode FROM gate_pull_archive WHERE phone = $1 ORDER BY id DESC LIMIT 1',
      [phoneKey],
    );
    if (latest && latest.hash === hash && (latest.area_code_mode ?? null) === (mode ?? null))
      return null;
    const { residentsCount, cardsCount } = adapter.directory.summaryCounts(files, mode);
    const inserted = await one<ArchiveMetaRow>(
      tx,
      `INSERT INTO gate_pull_archive
      (phone, system_family, pulled_at, actor, hash, residents_count, cards_count, area_code_mode)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING id, system_family, pulled_at, actor, residents_count, cards_count`,
      [phoneKey, resolvedFamily, at.toISOString(), actor, hash, residentsCount, cardsCount, mode],
    );
    if (!inserted) throw new Error('Failed to insert pull archive entry');
    for (const name of adapter.cacheFiles) {
      const buf = files[name];
      if (!buf) throw new Error(`Missing required archive file: ${name}`);
      await run(
        tx,
        'INSERT INTO gate_pull_archive_files (pull_id, name, data) VALUES ($1, $2, $3)',
        [inserted.id, name, encryptBytes(tx, buf)],
      );
    }
    await run(
      tx,
      `DELETE FROM gate_pull_archive WHERE phone = $1 AND id NOT IN (
      SELECT id FROM gate_pull_archive WHERE phone = $1 ORDER BY id DESC LIMIT $2
    )`,
      [phoneKey, MAX_ARCHIVED_PULLS],
    );
    return fromRow(inserted);
  });
}

/**
 * Lists archived residents pulls for a gate, newest first (metadata only).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `PullArchiveEntry[]`.
 */
export async function listPullArchive(store: Store, phone: string): Promise<PullArchiveEntry[]> {
  const rows = await all<ArchiveMetaRow>(
    store,
    'SELECT id, system_family, pulled_at, actor, residents_count, cards_count FROM gate_pull_archive WHERE phone = $1 ORDER BY id DESC',
    [phoneDigits(phone)],
  );
  return rows.map(fromRow);
}

/**
 * Loads and decrypts one archived residents pull for `phone`.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param id - Archived pull numeric ID.
 * @returns Promise resolving to `{ entry, systemFamily, files, mode }` (`BoardFiles` and their recorded area-code mode,
 *   `null` when not recorded), or `null` when not found.
 */
export async function readPullArchive(
  store: Store,
  phone: string,
  id: number,
): Promise<{
  entry: PullArchiveEntry;
  systemFamily: SystemFamily;
  files: BoardFiles;
  mode: AreaCodeMode | null;
} | null> {
  if (!Number.isInteger(id) || id < 1) return null;
  const row = await one<ArchiveFullRow>(
    store,
    `SELECT id, system_family, pulled_at, actor, residents_count, cards_count, area_code_mode
      FROM gate_pull_archive WHERE phone = $1 AND id = $2`,
    [phoneDigits(phone), id],
  );
  if (!row) return null;
  if (!isSystemFamily(row.system_family))
    throw new Error(`Invalid pull archive system_family: ${String(row.system_family)}`);
  const systemFamily: SystemFamily = row.system_family;
  const childRows = await all<{ name: string; data: Buffer }>(
    store,
    'SELECT name, data FROM gate_pull_archive_files WHERE pull_id = $1',
    [row.id],
  );
  if (childRows.length === 0) return null;

  const files: BoardFiles = {};
  for (const child of childRows) files[child.name] = decryptBytes(store, child.data);

  return { entry: fromRow(row), systemFamily, files, mode: row.area_code_mode };
}
