/**
 * @module src/relay-timers
 *
 * The server's record of relay holds (table relay_timers, one row per held relay). A row with `release_at` is also a
 * persisted auto-release timer ("Safe Hold-Open"): the server releases the relay when time expires, even across
 * restarts. A row without one records a hold that has no auto-release.
 */
import { all, one, phoneDigits, run, transaction, type Store } from './db.ts';
import { httpError } from './errors.ts';
import { bodyInt, bodyText } from './text.ts';
import type { RelayHold, RelayTimer } from './types.ts';

const MAX_HOLD_MINUTES = 24 * 60;
const DEFAULT_TIMER_LEASE_MS = 60_000;

/** The set_by of a hold that a status read found on the board (no username or API-key actor can take this form). */
export const RELAY_HOLD_SEEN_ON_BOARD = '(board)';

interface RelayTimerRow {
  phone: string;
  relay: number;
  release_at: string | null;
  set_by: string;
  created_at: string;
  attempts: number;
  last_error: string | null;
}

const holdFromRow = (row: RelayTimerRow): RelayHold => ({
  phone: row.phone,
  relay: row.relay,
  releaseAt: row.release_at,
  setBy: row.set_by,
  createdAt: row.created_at,
  attempts: row.attempts,
  lastError: row.last_error,
});

/** A row read by a query that only returns timed rows. */
const fromRow = (row: RelayTimerRow): RelayTimer => ({
  ...holdFromRow(row),
  releaseAt: row.release_at as string,
});

/**
 * Validates `holdMinutes` (1–1440) or an ISO `releaseAt` timestamp (up to 24 hours from `now`) and returns the release `Date`.
 *
 * @param options - Timing options from the relay request body.
 * @param [options.holdMinutes] - Hold duration in minutes (1–1440).
 * @param [options.releaseAt] - Explicit future ISO timestamp within 24 hours.
 * @param [now] - Reference time in milliseconds.
 * @returns Target release `Date`, or `null` when neither option was provided.
 * @throws HTTP 400 error when the duration or timestamp is out of range.
 */
export function parseHoldDuration(
  { holdMinutes, releaseAt }: { holdMinutes?: unknown; releaseAt?: unknown },
  now = Date.now(),
): Date | null {
  if (holdMinutes !== undefined && holdMinutes !== null) {
    const minutes = bodyInt(holdMinutes, 'holdMinutes', {
      min: 1,
      max: MAX_HOLD_MINUTES,
      message: `holdMinutes must be a whole number from 1 to ${MAX_HOLD_MINUTES}`,
    });
    return new Date(now + minutes * 60000);
  }
  if (releaseAt !== undefined && releaseAt !== null && releaseAt !== '') {
    const parsed = new Date(bodyText(releaseAt, 'releaseAt'));
    const ms = parsed.getTime();
    if (Number.isNaN(ms) || ms <= now + 15000 || ms > now + MAX_HOLD_MINUTES * 60000) {
      throw httpError('releaseAt must be a valid time between 1 minute and 24 hours from now');
    }
    return parsed;
  }
  return null;
}

/**
 * Records that a relay is held: upsert resetting attempts and last_error. With `ifAbsent`, leaves an existing row
 * (and its timer) unchanged.
 */
export async function recordRelayHold(
  store: Store,
  phone: string,
  relay: number,
  releaseAt: Date | null,
  setBy: string,
  opts: { ifAbsent?: boolean } = {},
): Promise<RelayHold> {
  const phoneKey = phoneDigits(phone);
  const values = [
    phoneKey,
    relay,
    releaseAt ? releaseAt.toISOString() : null,
    setBy,
    new Date().toISOString(),
  ];
  if (opts.ifAbsent) {
    await run(
      store,
      `INSERT INTO relay_timers (phone, relay, release_at, set_by, created_at, attempts, last_error)
      VALUES ($1, $2, $3, $4, $5, 0, NULL) ON CONFLICT (phone, relay) DO NOTHING`,
      values,
    );
  } else {
    await run(
      store,
      `INSERT INTO relay_timers (phone, relay, release_at, set_by, created_at, attempts, last_error)
      VALUES ($1, $2, $3, $4, $5, 0, NULL)
      ON CONFLICT (phone, relay) DO UPDATE SET release_at = excluded.release_at, set_by = excluded.set_by,
      created_at = excluded.created_at, attempts = 0, last_error = NULL`,
      values,
    );
  }
  const row = await one<RelayTimerRow>(
    store,
    'SELECT * FROM relay_timers WHERE phone = $1 AND relay = $2',
    [phoneKey, relay],
  );
  if (!row) throw new Error('Failed to load recorded relay hold');
  return holdFromRow(row);
}

/**
 * Atomically snapshots any existing hold row (`SELECT ... FOR UPDATE`) and upserts a new timed
 * hold inside one transaction so a pre-dispatch failure can restore the previous row conditionally.
 */
export async function recordProvisionalRelayHold(
  store: Store,
  phone: string,
  relay: number,
  releaseAt: Date,
  setBy: string,
): Promise<{ hold: RelayHold; previous: RelayHold | null }> {
  const phoneKey = phoneDigits(phone);
  return transaction(store, async (tx) => {
    const prevRow = await one<RelayTimerRow>(
      tx,
      'SELECT * FROM relay_timers WHERE phone = $1 AND relay = $2 FOR UPDATE',
      [phoneKey, relay],
    );
    const previous = prevRow ? holdFromRow(prevRow) : null;
    const hold = await recordRelayHold(tx, phoneKey, relay, releaseAt, setBy);
    return { hold, previous };
  });
}

/**
 * Reverts a provisional hold written by `recordProvisionalRelayHold`, applying only while the row
 * still carries `expectedReleaseAt`. Restores `previous` in full, or deletes the row if there was none.
 */
export async function undoProvisionalRelayHold(
  store: Store,
  phone: string,
  relay: number,
  expectedReleaseAt: string,
  previous: RelayHold | null,
): Promise<boolean> {
  const phoneKey = phoneDigits(phone);
  if (previous === null) {
    return (
      (await run(
        store,
        'DELETE FROM relay_timers WHERE phone = $1 AND relay = $2 AND release_at = $3',
        [phoneKey, relay, expectedReleaseAt],
      )) > 0
    );
  }
  return (
    (await run(
      store,
      `UPDATE relay_timers
      SET release_at = $4, set_by = $5, created_at = $6, attempts = $7, last_error = $8
      WHERE phone = $1 AND relay = $2 AND release_at = $3`,
      [
        phoneKey,
        relay,
        expectedReleaseAt,
        previous.releaseAt,
        previous.setBy,
        previous.createdAt,
        previous.attempts,
        previous.lastError,
      ],
    )) > 0
  );
}

/**
 * Deletes the hold row of one relay, timed or untimed (a release, a confirmed Web Serial release, "Remove record").
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param relay - Relay number (0–18).
 * @returns Promise resolving to `true` if a row existed and was removed.
 */
export async function clearRelayHold(store: Store, phone: string, relay: number): Promise<boolean> {
  return (
    (await run(store, 'DELETE FROM relay_timers WHERE phone = $1 AND relay = $2', [
      phoneDigits(phone),
      relay,
    ])) > 0
  );
}

/**
 * Cancels auto-release timers without releasing anything: timed rows keep their hold (set_by, created_at) and lose
 * release_at; attempts and last_error are reset. Untimed rows are not touched.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param [relay] - One relay (0–18); all of the gate's when omitted.
 * @returns Promise resolving to the number of timers cancelled.
 */
export async function cancelRelayTimers(
  store: Store,
  phone: string,
  relay?: number,
): Promise<number> {
  return run(
    store,
    `UPDATE relay_timers SET release_at = NULL, attempts = 0, last_error = NULL
    WHERE phone = $1 AND release_at IS NOT NULL AND ($2::integer IS NULL OR relay = $2)`,
    [phoneDigits(phone), relay ?? null],
  );
}

/**
 * Lists active auto-release timers for a gate, ordered by relay number (untimed holds are not listed).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `RelayTimer[]`.
 */
export async function listRelayTimers(store: Store, phone: string): Promise<RelayTimer[]> {
  const rows = await all<RelayTimerRow>(
    store,
    'SELECT * FROM relay_timers WHERE phone = $1 AND release_at IS NOT NULL ORDER BY relay',
    [phoneDigits(phone)],
  );
  return rows.map(fromRow);
}

/**
 * Every hold row of a gate, timed or untimed, ordered by relay number.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `RelayHold[]`.
 */
export async function listRelayHolds(store: Store, phone: string): Promise<RelayHold[]> {
  const rows = await all<RelayTimerRow>(
    store,
    'SELECT * FROM relay_timers WHERE phone = $1 ORDER BY relay',
    [phoneDigits(phone)],
  );
  return rows.map(holdFromRow);
}

/**
 * Applies a relay status the server has just read to the hold rows. A relay reported off ('0') loses its untimed row
 * (a timed row stays, so a read never disarms an auto-release). A relay reported on ('1') with no row gets an untimed
 * one, set by madeBy.setBy for the madeBy relay and by RELAY_HOLD_SEEN_ON_BOARD otherwise. Any other code changes
 * nothing.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param status - The status read, one code per relay.
 * @param [madeBy] - The relay this request held, and who held it.
 * @returns Promise resolving to the relays whose row was written and those whose row was removed.
 */
export async function reconcileRelayHolds(
  store: Store,
  phone: string,
  status: readonly { relay: number; code: string }[],
  madeBy?: { relay: number; setBy: string },
): Promise<{ recorded: number[]; removed: number[] }> {
  const phoneKey = phoneDigits(phone);
  const recorded: number[] = [];
  const removed: number[] = [];
  for (const { relay, code } of status) {
    if (code === '0') {
      if (
        await run(
          store,
          'DELETE FROM relay_timers WHERE phone = $1 AND relay = $2 AND release_at IS NULL',
          [phoneKey, relay],
        )
      ) {
        removed.push(relay);
      }
    } else if (code === '1') {
      const setBy = madeBy && madeBy.relay === relay ? madeBy.setBy : RELAY_HOLD_SEEN_ON_BOARD;
      if (
        await run(
          store,
          `INSERT INTO relay_timers (phone, relay, release_at, set_by, created_at, attempts, last_error)
        VALUES ($1, $2, NULL, $3, $4, 0, NULL) ON CONFLICT (phone, relay) DO NOTHING`,
          [phoneKey, relay, setBy, new Date().toISOString()],
        )
      ) {
        recorded.push(relay);
      }
    }
  }
  return { recorded, removed };
}

/**
 * Returns all timers whose `release_at` is at or before `now`.
 *
 * @param store - Database store handle.
 * @param [now] - Reference `Date` (defaults to current time).
 * @returns Promise resolving to due `RelayTimer[]`.
 */
export async function dueRelayTimers(store: Store, now = new Date()): Promise<RelayTimer[]> {
  const rows = await all<RelayTimerRow>(
    store,
    'SELECT * FROM relay_timers WHERE release_at <= $1 ORDER BY release_at',
    [now.toISOString()],
  );
  return rows.map(fromRow);
}

/**
 * Claims all due auto-release timers using `FOR UPDATE SKIP LOCKED` on composite PK `(phone, relay)`.
 */
export async function claimDueRelayTimers(
  store: Store,
  workerId: string,
  leaseMs = DEFAULT_TIMER_LEASE_MS,
): Promise<RelayTimer[]> {
  const rows = await all<RelayTimerRow>(
    store,
    `WITH due AS (
       SELECT phone, relay FROM relay_timers
       WHERE release_at IS NOT NULL
         AND release_at <= now()
         AND (locked_until IS NULL OR locked_until < now())
       ORDER BY release_at, phone, relay
       FOR UPDATE SKIP LOCKED
     )
     UPDATE relay_timers t
     SET locked_by = $1,
         locked_until = now() + ($2 * interval '1 millisecond')
     FROM due
     WHERE t.phone = due.phone AND t.relay = due.relay
     RETURNING t.*`,
    [workerId, leaseMs],
  );
  return rows.map(fromRow);
}

/** Extends a worker's active lease on `(phone, relay)`. Returns `false` if the lease was lost. */
export async function renewRelayTimerLease(
  store: Store,
  phone: string,
  relay: number,
  workerId: string,
  leaseMs = DEFAULT_TIMER_LEASE_MS,
): Promise<boolean> {
  return (
    (await run(
      store,
      `UPDATE relay_timers
       SET locked_until = now() + ($4 * interval '1 millisecond')
       WHERE phone = $1 AND relay = $2 AND locked_by = $3`,
      [phoneDigits(phone), relay, workerId, leaseMs],
    )) > 0
  );
}

/** Releases a worker's lease on `(phone, relay)` without deleting or incrementing attempts. */
export async function releaseRelayTimerLease(
  store: Store,
  phone: string,
  relay: number,
  workerId: string,
): Promise<boolean> {
  return (
    (await run(
      store,
      `UPDATE relay_timers
       SET locked_until = NULL, locked_by = NULL
       WHERE phone = $1 AND relay = $2 AND locked_by = $3`,
      [phoneDigits(phone), relay, workerId],
    )) > 0
  );
}

/**
 * Deletes a completed timer row only while `workerId` still holds the lease (and optionally while `release_at`
 * still matches the claimed due timestamp).
 */
export async function clearRelayTimerWithLease(
  store: Store,
  phone: string,
  relay: number,
  workerId: string,
  releaseAt?: string,
): Promise<boolean> {
  return (
    (await run(
      store,
      `DELETE FROM relay_timers
       WHERE phone = $1 AND relay = $2 AND locked_by = $3
         AND ($4::timestamptz IS NULL OR release_at = $4)`,
      [phoneDigits(phone), relay, workerId, releaseAt ?? null],
    )) > 0
  );
}

/**
 * Records a failed auto-release attempt and clears the worker lease only while `workerId` still owns the row
 * and `release_at` matches. Returns updated `attempts`, or `0` when the lease or timer was superseded.
 */
export async function recordRelayTimerFailureWithLease(
  store: Store,
  phone: string,
  relay: number,
  releaseAt: string,
  error: string,
  workerId: string,
): Promise<number> {
  const row = await one<{ attempts: number }>(
    store,
    `UPDATE relay_timers
     SET attempts = attempts + 1, last_error = $4, locked_until = NULL, locked_by = NULL
     WHERE phone = $1 AND relay = $2 AND release_at = $3 AND locked_by = $5
     RETURNING attempts`,
    [phoneDigits(phone), relay, releaseAt, error.slice(0, 300), workerId],
  );
  return row ? row.attempts : 0;
}

/**
 * Records a failed auto-release attempt against the timer that was due and returns the updated attempt count. A row
 * renewed, cancelled or removed since then is not counted.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param relay - Relay number (0–18).
 * @param releaseAt - The `release_at` of the timer that was due.
 * @param error - Failure message from DKS Cloud.
 * @returns Promise resolving to the new `attempts` count, or 0 when the relay no longer has that timer.
 */
export async function recordRelayTimerFailure(
  store: Store,
  phone: string,
  relay: number,
  releaseAt: string,
  error: string,
): Promise<number> {
  const row = await one<{ attempts: number }>(
    store,
    `UPDATE relay_timers SET attempts = attempts + 1, last_error = $4
      WHERE phone = $1 AND relay = $2 AND release_at = $3 RETURNING attempts`,
    [phoneDigits(phone), relay, releaseAt, error.slice(0, 300)],
  );
  return row ? row.attempts : 0;
}

/**
 * The refusal text for a change that a recorded relay hold blocks: one sentence per hold, then what to do.
 *
 * @param holds - The hold rows that block the change.
 * @param labels - Relay display labels (effectiveRelayLabels).
 * @returns The text of the refusal.
 */
export function relayHoldRefusal(
  holds: readonly Pick<RelayHold, 'relay' | 'setBy'>[],
  labels: Partial<Record<string, string>>,
): string {
  const lines = holds.map(
    ({ relay, setBy }) =>
      `${labels[String(relay)] || `Relay ${relay}`} is recorded as held open (${
        setBy === RELAY_HOLD_SEEN_ON_BOARD ? 'seen held at the gate' : `set by ${setBy}`
      }).`,
  );
  return [
    ...lines,
    'Release it first. If it is not held any more, remove the record in Gate login.',
  ].join(' ');
}
