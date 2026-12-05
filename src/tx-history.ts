/**
 * @module src/tx-history
 *
 * Transaction history: every event ever pulled from a gate, oldest first, in the database's tx_history table.
 * A transactions pull reads the gate's whole ring buffer (rcv_out.bin), which drops its oldest events as new ones
 * arrive. Like DoorKing32's TRANS files, the history keeps them: each pull is matched against the saved tail and
 * only the events after the overlap are added. Records keep the year inferred when they were first saved (the
 * board stores no year). The pulled rcv_out.bin itself isn't kept; tx_pulls records when the gate was last read.
 */
import { all, one, run, transaction, type Store, phoneDigits } from './db.ts';
import { allFF, hasRingTrailer, hasValidDate, orderRcvOut, parseRcvOut, recordTime, type RcvRecord } from './board-files.ts';
import { minuteKey } from './camera-log.ts';

interface TxMerge { added: number; kept: number; gap: boolean }

const RECORD_SIZE = 10;
const RING_RECORDS = 10000;

/**
 * The 12-byte TransactionBytes marker (24 hex digits, as sent to ReceiveTransactionData) after a transactions pull:
 * bytes 0-1 = uint16 little-endian ring index of the newest record, bytes 2-11 = that record. For a TMP.BIN ring
 * buffer the index comes from the trailer's next write address; for an incremental (N x 10 bytes) pull it is the
 * previous marker's index advanced by the records received (or the last record's position when there was none).
 * Null when the buffer holds no record, so the saved marker is kept.
 *
 * @param buf - The pulled rcv_out.bin.
 * @param [prevMarker] - The marker the pull was made with.
 * @returns The new marker, or null.
 */
export function buildTxMarker(buf: Buffer, prevMarker?: string | null): string | null {
  let index: number;
  let record: Buffer;
  if (hasRingTrailer(buf)) {
    const trailer = buf.subarray(buf.length - 6);
    const count = (buf.length - 6) / RECORD_SIZE;
    const next = (trailer.readUIntBE(3, 3) - 0xa0000) / RECORD_SIZE;
    if (!Number.isInteger(next) || next < 0 || next > count) return null;
    if (next === 0 && trailer[2] !== 0x99) return null;
    index = (next - 1 + count) % count;
    record = buf.subarray(index * RECORD_SIZE, (index + 1) * RECORD_SIZE);
    if (allFF(record)) return null;
  } else {
    const records: Buffer[] = [];
    for (let offset = 0; offset + RECORD_SIZE <= buf.length; offset += RECORD_SIZE) {
      const rec = buf.subarray(offset, offset + RECORD_SIZE);
      if (!allFF(rec)) records.push(rec);
    }
    if (!records.length) return null;
    record = records[records.length - 1];
    const prev = prevMarker && /^[0-9a-f]{24}$/i.test(prevMarker) ? Buffer.from(prevMarker, 'hex').readUInt16LE(0) : null;
    index = prev !== null && prev < RING_RECORDS && !/^0{24}$/.test(prevMarker!)
      ? (prev + records.length) % RING_RECORDS
      : (records.length - 1) % RING_RECORDS;
  }
  const marker = Buffer.alloc(12);
  marker.writeUInt16LE(index, 0);
  record.copy(marker, 2);
  return marker.toString('hex').toUpperCase();
}

/**
 * The TransactionBytes marker saved by the gate's last transactions pull, or null.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to the marker or null.
 */
export async function txLastMarker(store: Store, phone: string): Promise<string | null> {
  const row = await one<{ last_tx_marker: string | null }>(store, 'SELECT last_tx_marker FROM tx_pulls WHERE phone = $1', [phoneDigits(phone)]);
  return row?.last_tx_marker ?? null;
}

/**
 * Adds a pulled rcv_out.bin to the gate's history and records pulledAt as its last transactions pull. The pull starts
 * with the oldest events still on the gate, so the longest run at the end of the saved history that equals the start
 * of the pull is the overlap (kept); the rest is added. gap: nothing overlapped although history existed, so events
 * may be missing between the two (the buffer wrapped past the last pull) or the gate's buffer was cleared.
 * An incremental pull (IM Server Modem: only the events after the saved marker, possibly none) never reports a gap.
 * opts.nextMarker, when not null, becomes the saved TransactionBytes marker; otherwise the saved one is kept.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param buf - Binary board file buffer.
 * @param [pulledAt] - Timestamp of the last pull, or `null`.
 * @param [opts] - Options object.
 * @param [opts.incremental] - Whether the pull holds only events after the saved marker.
 * @param [opts.nextMarker] - The TransactionBytes marker to save (null keeps the saved one).
 * @returns Promise resolving to `TxMerge`.
 */
export async function mergeTransactions(store: Store, phone: string, buf: Buffer, pulledAt: Date = new Date(),
  opts: { incremental?: boolean; nextMarker?: string | null } = {}): Promise<TxMerge> {
  const phoneKey = phoneDigits(phone);
  const pulled = orderRcvOut(buf, pulledAt).filter(hasValidDate);
  return transaction(store, async (tx) => {
    // One merge per gate at a time: the lock is held until the transaction ends.
    await one(tx, 'SELECT pg_advisory_xact_lock(hashtext($1))', [`tx_history:${phoneKey}`]);
    const tail = (await all<{ raw: string }>(tx, 'SELECT raw FROM tx_history WHERE phone = $1 ORDER BY seq DESC LIMIT $2',
      [phoneKey, pulled.length])).map((row) => row.raw).reverse();
    let kept = 0;
    for (let i = 0; i < tail.length && !kept; i++) {
      const length = tail.length - i;
      let j = 0;
      while (j < length && tail[i + j] === pulled[j].raw) j++;
      if (j === length) kept = length;
    }
    const fresh = pulled.slice(kept);
    const last = await one<{ seq: number | null }>(tx, 'SELECT MAX(seq) AS seq FROM tx_history WHERE phone = $1', [phoneKey]);
    const at = new Date().toISOString();
    const first = (last!.seq ?? 0) + 1;
    for (let i = 0; i < fresh.length; i += 1000) {
      const part = fresh.slice(i, i + 1000);
      await run(tx, `INSERT INTO tx_history (phone, seq, raw, year, added_at)
        SELECT $1::text, s, r, y, $2::timestamptz FROM unnest($3::int[], $4::text[], $5::int[]) AS t(s, r, y)`,
      [phoneKey, at, part.map((_, j) => first + i + j), part.map((record) => record.raw), part.map((record) => record.year as number)]);
    }
    await run(tx, `INSERT INTO tx_pulls (phone, pulled_at, last_tx_marker) VALUES ($1, $2, $3)
      ON CONFLICT (phone) DO UPDATE SET pulled_at = GREATEST(tx_pulls.pulled_at, excluded.pulled_at),
        last_tx_marker = COALESCE(excluded.last_tx_marker, tx_pulls.last_tx_marker)`,
    [phoneKey, pulledAt.toISOString(), opts.nextMarker ?? null]);
    return { added: fresh.length, kept, gap: !opts.incremental && tail.length > 0 && kept === 0 && pulled.length > 0 };
  });
}

/**
 * When the gate's transactions were last pulled, or null.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `Date | null`.
 */
export async function txPulledAt(store: Store, phone: string): Promise<Date | null> {
  const row = await one<{ pulled_at: string }>(store, 'SELECT pulled_at FROM tx_pulls WHERE phone = $1', [phoneDigits(phone)]);
  return row ? new Date(row.pulled_at) : null;
}

/**
 * A page of the saved transactions: the newest `limit` (all when not given) older than seq `before`, oldest first, and
 * next: the `before` that asks for the page older than this one (null when there is none).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param [options] - Options object.
 * @param [options.before] - State or buffer before the change.
 * @param [options.limit] - Maximum number of rows to return.
 * @returns Promise resolving to `{ records: RcvRecord[]; next: number | null }`.
 */
export async function readTransactionPage(store: Store, phone: string, { before, limit }: { before?: number; limit?: number } = {}):
  Promise<{ records: RcvRecord[]; next: number | null }> {
  const rows = await all<{ raw: string; year: number; seq: number }>(store,
    'SELECT raw, year, seq FROM tx_history WHERE phone = $1 AND ($2::integer IS NULL OR seq < $2) ORDER BY seq DESC LIMIT $3',
    [phoneDigits(phone), before ?? null, limit ? limit + 1 : null]);
  const more = Boolean(limit) && rows.length > limit!;
  if (more) rows.pop();
  rows.reverse();
  return { records: rows.map((row) => ({ ...parseRcvOut(Buffer.from(row.raw, 'hex'))[0], year: row.year })), next: more ? rows[0].seq : null };
}

/** Reads only the saved `tx_history` records that occurred in the given `YYYYMMDD-HHMM` minute. */
export async function readTransactionsForMinute(store: Store, phone: string, minute: string): Promise<RcvRecord[]> {
  if (!/^\d{8}-\d{4}$/.test(minute)) return [];
  const year = Number(minute.slice(0, 4));
  const mmdd = minute.slice(4, 8);
  const mm = minute.slice(11, 13);
  const rows = await all<{ raw: string; year: number }>(
    store,
    'SELECT raw, year FROM tx_history WHERE phone = $1 AND year = $2 AND raw LIKE $3',
    [phoneDigits(phone), year, `${mmdd}__${mm}%`],
  );
  const matched: RcvRecord[] = [];
  for (const row of rows) {
    const rec: RcvRecord = { ...parseRcvOut(Buffer.from(row.raw, 'hex'))[0], year: row.year };
    if (hasValidDate(rec) && minuteKey(recordTime(rec)) === minute) matched.push(rec);
  }
  return matched;
}

