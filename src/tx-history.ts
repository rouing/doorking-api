/**
 * @module src/tx-history
 *
 * Transaction history: every event ever pulled from a gate, oldest first, in the database's `tx_history` table.
 * A transactions pull reads the gate's whole ring buffer (`rcv_out.bin`), which drops its oldest events as new ones
 * arrive. Like DoorKing32's TRANS files, the history keeps them: each pull is matched against the saved tail via the
 * gate family's `dedupKey` and only the events after the overlap are added. Records keep the year inferred when they
 * were first saved (neither Series-30 `10`-byte nor 1812 `13`-byte records store a year). The pulled `rcv_out.bin`
 * itself isn't kept; `tx_pulls` records when the gate was last read. Every record is saved; the reads leave out the
 * ones the family hides (`adapter.transactions.hiddenRawPatterns`).
 */
import { all, one, run, transaction, type Store, phoneDigits } from './db.ts';
import type { RcvRecord } from './board-files.ts';
import { minuteKey } from './camera-log.ts';
import { getFamilyAdapter, series30Adapter } from './families/index.ts';
import { getGateFamily } from './gate-list.ts';
import type { SystemFamily } from './types.ts';

interface TxMerge {
  added: number;
  kept: number;
  gap: boolean;
}

/**
 * The 12-byte Series-30 TransactionBytes marker (24 hex digits, as sent to ReceiveTransactionData) after a
 * transactions pull: bytes 0-1 = uint16 little-endian ring index of the newest record, bytes 2-11 = that record.
 * Delegates to `series30Adapter.transactions.buildTxMarker`; returns `null` when the buffer holds no record.
 *
 * @param buf - The pulled `rcv_out.bin`.
 * @param [prevMarker] - The marker the pull was made with.
 * @returns The new marker, or `null`.
 */
export function buildTxMarker(buf: Buffer, prevMarker?: string | null): string | null {
  return series30Adapter.transactions.buildTxMarker(buf, prevMarker);
}

/**
 * The TransactionBytes marker saved by the gate's last transactions pull, or `null`.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to the marker or `null`.
 */
export async function txLastMarker(store: Store, phone: string): Promise<string | null> {
  const row = await one<{ last_tx_marker: string | null }>(
    store,
    'SELECT last_tx_marker FROM tx_pulls WHERE phone = $1',
    [phoneDigits(phone)],
  );
  return row?.last_tx_marker ?? null;
}

/**
 * Adds a pulled `rcv_out.bin` to the gate's history and records `pulledAt` as its last transactions pull. The pull
 * starts with the oldest events still on the gate, so the longest run at the end of the saved history matching the
 * start of the pull (compared via `adapter.transactions.dedupKey`) is the overlap (`kept`); the rest is added. `gap`:
 * nothing overlapped although history existed, so events may be missing between the two (the buffer wrapped past the
 * last pull) or the gate's buffer was cleared. An incremental pull (IM Server Modem: only the events after the saved
 * marker, possibly none) never reports a gap. `opts.nextMarker`, when not null, becomes the saved TransactionBytes
 * marker; otherwise the saved one is kept.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param buf - Binary board transaction buffer (`rcv_out.bin`).
 * @param [pulledAt] - Timestamp of the pull.
 * @param [opts] - Options object.
 * @param [opts.incremental] - Whether the pull holds only events after the saved marker.
 * @param [opts.nextMarker] - The TransactionBytes marker to save (`null` keeps the saved one).
 * @param [opts.systemFamily] - Optional explicit hardware family (resolved via `getGateFamily` when omitted).
 * @returns Promise resolving to `TxMerge`.
 */
export async function mergeTransactions(
  store: Store,
  phone: string,
  buf: Buffer,
  pulledAt: Date = new Date(),
  opts: { incremental?: boolean; nextMarker?: string | null; systemFamily?: SystemFamily } = {},
): Promise<TxMerge> {
  const phoneKey = phoneDigits(phone);
  const systemFamily: SystemFamily = opts.systemFamily ?? (await getGateFamily(store, phoneKey));
  const adapter = getFamilyAdapter(systemFamily);
  const pulled = adapter.transactions
    .orderPull(buf, pulledAt)
    .filter((rec) => adapter.transactions.hasValidDate(rec));
  const pulledKeys = pulled.map((rec) => adapter.transactions.dedupKey(rec.raw));
  return transaction(store, async (tx) => {
    // One merge per gate at a time: the lock is held until the transaction ends.
    await one(tx, 'SELECT pg_advisory_xact_lock(hashtext($1))', [`tx_history:${phoneKey}`]);
    const tail = (
      await all<{ raw: string }>(
        tx,
        'SELECT raw FROM tx_history WHERE phone = $1 ORDER BY seq DESC LIMIT $2',
        [phoneKey, pulled.length],
      )
    )
      .map((row) => adapter.transactions.dedupKey(row.raw))
      .reverse();
    let kept = 0;
    for (let i = 0; i < tail.length && !kept; i++) {
      const length = tail.length - i;
      let j = 0;
      while (j < length && tail[i + j] === pulledKeys[j]) j++;
      if (j === length) kept = length;
    }
    const fresh = pulled.slice(kept);
    const last = await one<{ seq: number | null }>(
      tx,
      'SELECT MAX(seq) AS seq FROM tx_history WHERE phone = $1',
      [phoneKey],
    );
    const at = new Date().toISOString();
    const first = (last?.seq ?? 0) + 1;
    for (let i = 0; i < fresh.length; i += 1000) {
      const part = fresh.slice(i, i + 1000);
      await run(
        tx,
        `INSERT INTO tx_history (phone, seq, raw, year, added_at)
        SELECT $1::text, s, r, y, $2::timestamptz FROM unnest($3::int[], $4::text[], $5::int[]) AS t(s, r, y)`,
        [
          phoneKey,
          at,
          part.map((_, j) => first + i + j),
          part.map((record) => record.raw),
          part.map((record) => record.year as number),
        ],
      );
    }
    await run(
      tx,
      `INSERT INTO tx_pulls (phone, pulled_at, last_tx_marker) VALUES ($1, $2, $3)
      ON CONFLICT (phone) DO UPDATE SET pulled_at = GREATEST(tx_pulls.pulled_at, excluded.pulled_at),
        last_tx_marker = COALESCE(excluded.last_tx_marker, tx_pulls.last_tx_marker)`,
      [phoneKey, pulledAt.toISOString(), opts.nextMarker ?? null],
    );
    return {
      added: fresh.length,
      kept,
      gap: !opts.incremental && tail.length > 0 && kept === 0 && pulled.length > 0,
    };
  });
}

/**
 * When the gate's transactions were last pulled, or `null`.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `Date | null`.
 */
export async function txPulledAt(store: Store, phone: string): Promise<Date | null> {
  const row = await one<{ pulled_at: string }>(
    store,
    'SELECT pulled_at FROM tx_pulls WHERE phone = $1',
    [phoneDigits(phone)],
  );
  return row ? new Date(row.pulled_at) : null;
}

/**
 * A page of the saved transactions: the newest `limit` (all when not given) older than seq `before`, oldest first, and
 * `next`: the `before` that asks for the page older than this one (`null` when there is none). Hidden records are left
 * out before the limit is applied.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param [options] - Pagination and family options.
 * @param [options.before] - Sequence cursor (returns rows with `seq < before`).
 * @param [options.limit] - Maximum number of rows to return.
 * @param [options.systemFamily] - Optional explicit hardware family (resolved via `getGateFamily` when omitted).
 * @returns Promise resolving to `{ records: RcvRecord[]; next: number | null }`.
 */
export async function readTransactionPage(
  store: Store,
  phone: string,
  {
    before,
    limit,
    systemFamily,
  }: { before?: number; limit?: number; systemFamily?: SystemFamily } = {},
): Promise<{ records: RcvRecord[]; next: number | null }> {
  const phoneKey = phoneDigits(phone);
  const family: SystemFamily = systemFamily ?? (await getGateFamily(store, phoneKey));
  const adapter = getFamilyAdapter(family);
  const rows = await all<{ raw: string; year: number; seq: number }>(
    store,
    `SELECT raw, year, seq FROM tx_history WHERE phone = $1 AND ($2::integer IS NULL OR seq < $2)
      AND NOT (raw LIKE ANY($4::text[])) ORDER BY seq DESC LIMIT $3`,
    [phoneKey, before ?? null, limit ? limit + 1 : null, adapter.transactions.hiddenRawPatterns],
  );
  const more = limit !== undefined && limit > 0 && rows.length > limit;
  if (more) rows.pop();
  rows.reverse();
  return {
    records: rows.map((row) => adapter.transactions.parseRaw(row.raw, row.year)),
    next: more ? (rows[0]?.seq ?? null) : null,
  };
}

/**
 * Reads only the saved `tx_history` records that occurred in the given `YYYYMMDD-HHMM` minute, using the gate
 * family's indexed `minuteRawPrefix` when available. Hidden records are left out.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param minute - Minute key formatted as `YYYYMMDD-HHMM`.
 * @param [opts] - Optional explicit `systemFamily` override.
 * @returns Promise resolving to matching `RcvRecord[]`.
 */
export async function readTransactionsForMinute(
  store: Store,
  phone: string,
  minute: string,
  opts?: { systemFamily?: SystemFamily },
): Promise<RcvRecord[]> {
  if (!/^\d{8}-\d{4}$/.test(minute)) return [];
  const phoneKey = phoneDigits(phone);
  const year = Number(minute.slice(0, 4));
  const month = Number(minute.slice(4, 6));
  const day = Number(minute.slice(6, 8));
  const hour = Number(minute.slice(9, 11));
  const min = Number(minute.slice(11, 13));
  const systemFamily: SystemFamily = opts?.systemFamily ?? (await getGateFamily(store, phoneKey));
  const adapter = getFamilyAdapter(systemFamily);
  const prefix = adapter.transactions.minuteRawPrefix({ month, day, hour, minute: min });
  const rows =
    prefix !== null
      ? await all<{ raw: string; year: number }>(
          store,
          'SELECT raw, year FROM tx_history WHERE phone = $1 AND year = $2 AND raw LIKE $3 AND NOT (raw LIKE ANY($4::text[]))',
          [phoneKey, year, `${prefix}%`, adapter.transactions.hiddenRawPatterns],
        )
      : await all<{ raw: string; year: number }>(
          store,
          'SELECT raw, year FROM tx_history WHERE phone = $1 AND year = $2 AND NOT (raw LIKE ANY($3::text[]))',
          [phoneKey, year, adapter.transactions.hiddenRawPatterns],
        );
  const matched: RcvRecord[] = [];
  for (const row of rows) {
    const rec = adapter.transactions.parseRaw(row.raw, row.year);
    if (
      adapter.transactions.hasValidDate(rec) &&
      minuteKey(adapter.transactions.recordTime(rec)) === minute
    )
      matched.push(rec);
  }
  return matched;
}
