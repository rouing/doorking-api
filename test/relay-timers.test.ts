// Run with: node --test test/relay-timers.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { must } from './helpers/assert.ts';
import {
  cancelRelayTimers,
  parseHoldDuration,
  reconcileRelayHolds,
  recordRelayHold,
  recordRelayTimerFailure,
  RELAY_HOLD_SEEN_ON_BOARD,
  relayHoldRefusal,
} from '../src/relay-timers.ts';
import type { Store } from '../src/db.ts';

interface Row {
  phone: string;
  relay: number;
  release_at: string | null;
  set_by: string;
  created_at: string;
  attempts: number;
  last_error: string | null;
}

function fakeRelayStore(): { store: Store; rows: Row[] } {
  const rows: Row[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    const norm = sql.replace(/\s+/g, ' ').trim();
    if (norm.startsWith('INSERT INTO relay_timers')) {
      const existing = (params as [string, number])[0];
      const relay = (params as [string, number])[1];
      const found = rows.find((r) => r.phone === existing && r.relay === relay);
      if (norm.includes('DO NOTHING')) {
        const [phone, r, set_by, created_at] =
          params.length === 4
            ? (params as [string, number, string, string])
            : [params[0] as string, params[1] as number, params[3] as string, params[4] as string];
        const release_at = params.length === 4 ? null : (params[2] as string | null);
        if (!found) {
          rows.push({
            phone,
            relay: r,
            release_at,
            set_by,
            created_at,
            attempts: 0,
            last_error: null,
          });
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      const [phone, r, release_at, set_by, created_at] = params as [
        string,
        number,
        string | null,
        string,
        string,
      ];
      if (found) {
        Object.assign(found, { release_at, set_by, created_at, attempts: 0, last_error: null });
      } else {
        rows.push({
          phone,
          relay: r,
          release_at,
          set_by,
          created_at,
          attempts: 0,
          last_error: null,
        });
      }
      return { rows: [], rowCount: 1 };
    }
    if (norm.startsWith('SELECT * FROM relay_timers WHERE phone = $1 AND relay = $2')) {
      const [phone, relay] = params as [string, number];
      const hit = rows.find((r) => r.phone === phone && r.relay === relay);
      return { rows: hit ? [{ ...hit }] : [], rowCount: hit ? 1 : 0 };
    }
    if (
      norm.startsWith(
        'DELETE FROM relay_timers WHERE phone = $1 AND relay = $2 AND release_at IS NULL',
      )
    ) {
      const [phone, relay] = params as [string, number];
      const idx = rows.findIndex(
        (r) => r.phone === phone && r.relay === relay && r.release_at === null,
      );
      if (idx === -1) return { rows: [], rowCount: 0 };
      rows.splice(idx, 1);
      return { rows: [], rowCount: 1 };
    }
    if (norm.startsWith('UPDATE relay_timers SET release_at = NULL')) {
      const [phone, relay] = params as [string, number | null];
      let count = 0;
      for (const r of rows) {
        if (r.phone === phone && r.release_at !== null && (relay === null || r.relay === relay)) {
          r.release_at = null;
          r.attempts = 0;
          r.last_error = null;
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (norm.startsWith('UPDATE relay_timers SET attempts = attempts + 1')) {
      const [phone, relay, releaseAt, err] = params as [string, number, string, string];
      const hit = rows.find(
        (r) => r.phone === phone && r.relay === relay && r.release_at === releaseAt,
      );
      if (!hit) return { rows: [], rowCount: 0 };
      hit.attempts += 1;
      hit.last_error = err;
      return { rows: [{ attempts: hit.attempts }], rowCount: 1 };
    }
    throw new Error(`Unhandled SQL in fakeRelayStore: ${norm}`);
  };
  return { store: { db: { query } } as unknown as Store, rows };
}

test('parseHoldDuration validates holdMinutes and releaseAt bounds', () => {
  const now = Date.UTC(2026, 5, 1, 12, 0, 0);
  assert.equal(parseHoldDuration({}, now), null);
  assert.equal(parseHoldDuration({ holdMinutes: 15 }, now)?.getTime(), now + 15 * 60_000);
  assert.equal(parseHoldDuration({ holdMinutes: 1440 }, now)?.getTime(), now + 1440 * 60_000);
  assert.throws(() => parseHoldDuration({ holdMinutes: 0 }, now), { status: 400 });
  assert.throws(() => parseHoldDuration({ holdMinutes: 1441 }, now), { status: 400 });
  assert.throws(() => parseHoldDuration({ holdMinutes: 1.5 }, now), { status: 400 });
  for (const bad of ['', '15', true, false, [15], {}]) {
    assert.throws(() => parseHoldDuration({ holdMinutes: bad }, now), { status: 400 });
  }
  assert.throws(() => parseHoldDuration({ releaseAt: new Date(now + 10_000).toISOString() }, now), {
    status: 400,
  });
  assert.throws(
    () => parseHoldDuration({ releaseAt: new Date(now + 25 * 3600_000).toISOString() }, now),
    { status: 400 },
  );
  const future = new Date(now + 30 * 60_000).toISOString();
  assert.equal(parseHoldDuration({ releaseAt: future }, now)?.toISOString(), future);
});

test('reconcileRelayHolds keeps timed holds when board reads off, clears untimed holds, and records unseen active holds', async () => {
  const { store, rows } = fakeRelayStore();
  const future = new Date(Date.now() + 600_000);
  await recordRelayHold(store, '555-1234', 1, future, 'alice');
  await recordRelayHold(store, '555-1234', 2, null, 'bob');

  const out = await reconcileRelayHolds(store, '5551234', [
    { relay: 1, code: '0' },
    { relay: 2, code: '0' },
    { relay: 3, code: '1' },
  ]);
  assert.deepEqual(out, { recorded: [3], removed: [2] });
  assert.equal(rows.find((r) => r.relay === 1)?.release_at, future.toISOString());
  assert.equal(
    rows.find((r) => r.relay === 2),
    undefined,
  );
  assert.equal(rows.find((r) => r.relay === 3)?.set_by, RELAY_HOLD_SEEN_ON_BOARD);
});

test('recordRelayTimerFailure ignores stale releaseAt and cancelRelayTimers clears only timed rows', async () => {
  const { store, rows } = fakeRelayStore();
  const t1 = new Date(Date.now() + 300_000);
  await recordRelayHold(store, '5551234', 1, t1, 'alice');
  assert.equal(
    await recordRelayTimerFailure(
      store,
      '5551234',
      1,
      new Date(Date.now() + 999_000).toISOString(),
      'stale',
    ),
    0,
  );
  assert.equal(await recordRelayTimerFailure(store, '5551234', 1, t1.toISOString(), 'timeout'), 1);
  const row0 = must(rows[0]);
  assert.equal(row0.attempts, 1);
  assert.equal(await cancelRelayTimers(store, '5551234', 1), 1);
  assert.equal(row0.release_at, null);
  assert.equal(row0.attempts, 0);
});

test('relayHoldRefusal formats board-seen and user-initiated holds cleanly', () => {
  const msg = relayHoldRefusal(
    [
      { relay: 0, setBy: RELAY_HOLD_SEEN_ON_BOARD },
      { relay: 1, setBy: 'alice' },
    ],
    { '1': 'North Gate' },
  );
  assert.match(msg, /Relay 0 is recorded as held open \(seen held at the gate\)\./);
  assert.match(msg, /North Gate is recorded as held open \(set by alice\)\./);
  assert.match(msg, /Release it first\./);
});
