/**
 * @module test/helpers/ordered-race
 *
 * Ordered PostgreSQL row-lock race helpers for deadlock and concurrency tests.
 * Uses a dedicated holder connection and `pg_blocking_pids` waiter verification so both racing
 * operations start in a deterministic order behind a held lock.
 */
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import * as dk from '../../index.ts';
import { must } from './assert.ts';

/** Fails if any settled promise rejected with PostgreSQL deadlock (`40P01`). */
export function assertNoDeadlock(results: PromiseSettledResult<unknown>[]): void {
  for (const r of results) {
    if (r.status !== 'rejected') continue;
    const reason: unknown = r.reason;
    const code =
      typeof reason === 'object' && reason !== null && 'code' in reason ? reason.code : undefined;
    assert.notEqual(
      code,
      '40P01',
      `unexpected deadlock: ${reason instanceof Error ? reason.message : JSON.stringify(reason)}`,
    );
  }
}

/** Polls `pg_stat_activity` until at least `expected` active backends are transitively blocked by `holderPid`. */
export async function waitForLockWaiters(
  store: dk.Store,
  holderPid: number,
  expected: number,
): Promise<void> {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const row = await dk.one<{ n: number }>(
      store,
      `WITH RECURSIVE blocked(pid) AS (
         SELECT pid
         FROM pg_stat_activity
         WHERE datname = current_database()
           AND state = 'active'
           AND $1 = ANY(pg_blocking_pids(pid))
         UNION
         SELECT a.pid
         FROM pg_stat_activity a
         JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid))
         WHERE a.datname = current_database()
           AND a.state = 'active'
       )
       SELECT COUNT(*)::int AS n FROM blocked WHERE pid <> $1`,
      [holderPid],
    );
    if (Number(row?.n ?? 0) >= expected) return;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${expected} lock waiter(s) behind pid ${holderPid}`);
}

/**
 * Holds `lockSql` in a dedicated transaction, starts `startFirst` and waits until it blocks,
 * starts `startSecond` and waits until both block, then commits and returns both settled results.
 * Asserts neither operation deadlocked (`40P01`).
 */
export async function runOrderedRace<A, B>(
  store: dk.Store,
  lockSql: string,
  lockParams: unknown[],
  startFirst: () => Promise<A>,
  startSecond: () => Promise<B>,
): Promise<{ first: PromiseSettledResult<A>; second: PromiseSettledResult<B> }> {
  const holder = await store.pool.connect();
  let p1: Promise<A> | undefined;
  let p2: Promise<B> | undefined;
  let committed = false;
  let phase: 'wait1' | 'wait2' | 'done' = 'wait1';
  const watch = (label: string, p: Promise<unknown>) =>
    p.then(
      () => {
        if (phase !== 'done') {
          throw new Error(`${label} resolved early during ${phase}`);
        }
      },
      (e: unknown) => {
        if (phase !== 'done') {
          throw new Error(`${label} rejected early during ${phase}: ${String(e)}`);
        }
      },
    );
  try {
    await holder.query('BEGIN');
    const holderPid = Number(
      must((await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]).pid,
    );
    await holder.query(lockSql, lockParams);

    p1 = startFirst();
    const guard1 = watch('first', p1);
    await Promise.race([waitForLockWaiters(store, holderPid, 1), guard1]);

    phase = 'wait2';
    p2 = startSecond();
    const guard2 = watch('second', p2);
    await Promise.race([waitForLockWaiters(store, holderPid, 2), guard1, guard2]);

    phase = 'done';
    await holder.query('COMMIT');
    committed = true;
    const [first, second] = await Promise.allSettled([p1, p2]);
    assertNoDeadlock([first, second]);
    return { first, second };
  } finally {
    phase = 'done';
    if (!committed) await holder.query('ROLLBACK').catch(() => {});
    holder.release();
    if (p1) await p1.catch(() => {});
    if (p2) await p2.catch(() => {});
  }
}
