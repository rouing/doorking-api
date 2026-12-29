/**
 * @module src/pg-locks
 *
 * Dedicated PostgreSQL session advisory-lock pool (never shares the query pool), with deterministic SHA-256
 * key-pair hashing, sorted multi-key acquisition on one checked-out client, AsyncLocalStorage non-reentrancy
 * guard, AbortSignal on connection loss, forced client destruction on unlock error, and bounded drain on close.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import pg from 'pg';
import { type Store } from './db.ts';
import { logger } from './logging.ts';

export const DEFAULT_LOCK_POOL_SIZE = 16;
export const DEFAULT_LOCK_CONNECTION_TIMEOUT_MS = 10_000;
export const DEFAULT_LOCK_WAIT_TIMEOUT_MS = 10_000;
export const DEFAULT_LOCK_DRAIN_TIMEOUT_MS = 10_000;

const heldLockKeys = new AsyncLocalStorage<ReadonlySet<string>>();

export interface PgLockLease {
  readonly keys: readonly string[];
  readonly signal: AbortSignal;
  release(): Promise<void>;
}

export interface PgLockAcquireOptions {
  signal?: AbortSignal;
}

export interface PgLockPoolOptions {
  max?: number;
  connectionTimeoutMillis?: number;
  lockTimeoutMs?: number;
  drainTimeoutMs?: number;
  onError?: (err: Error) => void;
}

export type PgLockPoolSource = Store | { connection: pg.PoolConfig; schema?: string };

export interface PgLockPool {
  readonly pool: pg.Pool;
  readonly schema: string;
  readonly activeCount: number;
  /** Acquires a manual lease. Use `withLock()` for AsyncLocalStorage non-reentrancy enforcement. */
  acquire(keys: string | readonly string[], opts?: PgLockAcquireOptions): Promise<PgLockLease>;
  withLock<T>(
    keys: string | readonly string[],
    fn: (lease: PgLockLease) => Promise<T>,
    opts?: PgLockAcquireOptions,
  ): Promise<T>;
  close(drainTimeoutMs?: number): Promise<void>;
}

interface InternalLease extends PgLockLease {
  forceDestroy(reason: Error): void;
}

/**
 * Hashes `schema + ':' + key` via SHA-256 to a deterministic pair of signed 32-bit integers for PostgreSQL
 * two-key advisory locks (`pg_advisory_lock(k1, k2)`).
 */
export function advisoryLockKeyPair(schema: string, key: string): [number, number] {
  const digest = crypto.createHash('sha256').update(`${schema}:${key}`).digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

function normalizeKeys(keys: string | readonly string[]): string[] {
  const raw = typeof keys === 'string' ? [keys] : keys;
  const sorted = [...new Set(raw)].sort();
  if (!sorted.length) throw new Error('At least one advisory lock key is required');
  for (const key of sorted) {
    if (!key) throw new Error('Advisory lock key must be non-empty');
  }
  return sorted;
}

function assertNotReentrant(keys: readonly string[]): void {
  const held = heldLockKeys.getStore();
  if (!held) return;
  for (const key of keys) {
    if (held.has(key)) {
      throw new Error(`Reentrant advisory lock acquisition attempted for key "${key}"`);
    }
  }
}

function openDedicatedPool(source: PgLockPoolSource, opts: PgLockPoolOptions): pg.Pool {
  const overrides: pg.PoolConfig = {
    max: opts.max ?? DEFAULT_LOCK_POOL_SIZE,
    connectionTimeoutMillis: opts.connectionTimeoutMillis ?? DEFAULT_LOCK_CONNECTION_TIMEOUT_MS,
    // Session advisory locks sit idle in non-tx connections during long transfers; disable query/idle-tx timeouts.
    statement_timeout: 0,
    idle_in_transaction_session_timeout: 0,
    lock_timeout: opts.lockTimeoutMs ?? DEFAULT_LOCK_WAIT_TIMEOUT_MS,
    application_name: 'doorking-locks',
  };
  if ('pool' in source) {
    if (!source.createPool) {
      throw new Error(
        'Store does not expose createPool; pass connection config to createPgLockPool',
      );
    }
    return source.createPool(overrides);
  }
  const schema = source.schema || 'public';
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`Invalid schema name ${schema}`);
  return new pg.Pool({
    ...source.connection,
    ...overrides,
    ...(schema !== 'public' && { options: `-c search_path=${schema}` }),
  });
}

async function unlockPairs(
  client: pg.PoolClient,
  pairs: readonly (readonly [number, number])[],
): Promise<boolean> {
  let broken = false;
  for (let i = pairs.length - 1; i >= 0; i--) {
    const pair = pairs[i];
    if (!pair) continue;
    try {
      const res = await client.query<{ ok: boolean }>('SELECT pg_advisory_unlock($1, $2) AS ok', [
        pair[0],
        pair[1],
      ]);
      if (res.rows[0]?.ok !== true) broken = true;
    } catch {
      broken = true;
      break;
    }
  }
  return broken;
}

/**
 * Creates a dedicated PostgreSQL session advisory-lock pool isolated from the application's query pool.
 */
export function createPgLockPool(
  source: PgLockPoolSource,
  opts: PgLockPoolOptions = {},
): PgLockPool {
  const schema = source.schema || 'public';
  const defaultDrainMs = opts.drainTimeoutMs ?? DEFAULT_LOCK_DRAIN_TIMEOUT_MS;
  const onError =
    opts.onError ??
    ((error: Error) => logger('server').error`Advisory lock pool error: ${error.message}`);
  const pool = openDedicatedPool(source, opts);
  pool.on('error', onError);

  const pendingLeases = new Set<InternalLease>();
  const activeLeases = new Set<InternalLease>();
  const drainWaiters = new Set<() => void>();
  let closed = false;

  const notifyDrained = (): void => {
    if (activeLeases.size > 0) return;
    for (const resolve of drainWaiters) resolve();
    drainWaiters.clear();
  };

  async function acquire(
    keys: string | readonly string[],
    acquireOpts?: PgLockAcquireOptions,
  ): Promise<PgLockLease> {
    if (closed) throw new Error('Advisory lock pool is closing');
    const sorted = normalizeKeys(keys);
    assertNotReentrant(sorted);
    if (acquireOpts?.signal?.aborted) {
      throw acquireOpts.signal.reason instanceof Error
        ? acquireOpts.signal.reason
        : new Error('Advisory lock acquisition aborted');
    }

    let client: pg.PoolClient;
    try {
      client = await pool.connect();
    } catch (err) {
      if (err instanceof Error && err.message === 'timeout exceeded when trying to connect') {
        (err as Error & { code?: string }).code = '55P03';
      }
      throw err;
    }
    if (closed) {
      client.release(true);
      throw new Error('Advisory lock pool is closing');
    }
    const controller = new AbortController();
    const acquiredPairs: [number, number][] = [];
    let broken = false;
    let released = false;
    let releasePromise: Promise<void> | null = null;

    const detachListeners = (): void => {
      client.removeListener('error', onClientError);
      client.removeListener('end', onClientEnd);
    };

    const onClientError = (err: Error): void => {
      broken = true;
      if (!released && !controller.signal.aborted) controller.abort(err);
    };
    const onClientEnd = (): void => {
      broken = true;
      if (!released && !controller.signal.aborted) {
        controller.abort(new Error('Advisory lock connection ended'));
      }
    };
    client.on('error', onClientError);
    client.on('end', onClientEnd);

    const finalizeClient = (destroy: boolean): void => {
      if (released) return;
      released = true;
      detachListeners();
      pendingLeases.delete(lease);
      activeLeases.delete(lease);
      client.release(destroy ? true : undefined);
      notifyDrained();
    };

    const release = (): Promise<void> => {
      if (releasePromise) return releasePromise;
      releasePromise = (async () => {
        if (released) return;
        const unlockBroken = broken ? true : await unlockPairs(client, acquiredPairs);
        if (unlockBroken && !controller.signal.aborted) {
          controller.abort(new Error('Advisory lock release failed'));
        }
        finalizeClient(broken || unlockBroken);
      })();
      return releasePromise;
    };

    const lease: InternalLease = {
      keys: sorted,
      signal: controller.signal,
      release,
      forceDestroy(reason: Error): void {
        broken = true;
        if (!controller.signal.aborted) controller.abort(reason);
        finalizeClient(true);
      },
    };

    const assertUsable = (): void => {
      if (closed) throw new Error('Advisory lock pool is closing');
      if (acquireOpts?.signal?.aborted) {
        throw acquireOpts.signal.reason instanceof Error
          ? acquireOpts.signal.reason
          : new Error('Advisory lock acquisition aborted');
      }
      if (broken) {
        throw controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new Error('Advisory lock connection lost');
      }
    };

    pendingLeases.add(lease);
    try {
      for (const key of sorted) {
        // shortcut: caller abort is checked between lock acquisitions, not via pg_cancel_backend; upgrade if callers need sub-second wait cancellation
        assertUsable();
        const pair = advisoryLockKeyPair(schema, key);
        await client.query('SELECT pg_advisory_lock($1, $2)', [pair[0], pair[1]]);
        acquiredPairs.push(pair);
        assertUsable();
      }
    } catch (err) {
      const unlockBroken = broken ? true : await unlockPairs(client, acquiredPairs);
      finalizeClient(broken || unlockBroken);
      throw err;
    }

    pendingLeases.delete(lease);
    activeLeases.add(lease);
    return lease;
  }

  async function withLock<T>(
    keys: string | readonly string[],
    fn: (lease: PgLockLease) => Promise<T>,
    acquireOpts?: PgLockAcquireOptions,
  ): Promise<T> {
    const lease = await acquire(keys, acquireOpts);
    const nextHeld = new Set(heldLockKeys.getStore());
    for (const key of lease.keys) nextHeld.add(key);
    try {
      return await heldLockKeys.run(nextHeld, () => fn(lease));
    } finally {
      await lease.release();
    }
  }

  async function close(drainTimeoutMs = defaultDrainMs): Promise<void> {
    closed = true;
    const closeReason = new Error('Advisory lock pool is closing');
    for (const lease of [...pendingLeases]) lease.forceDestroy(closeReason);
    if (activeLeases.size > 0 && drainTimeoutMs > 0) {
      const { promise, resolve } = Promise.withResolvers<void>();
      drainWaiters.add(resolve);
      const timer = setTimeout(() => {
        drainWaiters.delete(resolve);
        resolve();
      }, drainTimeoutMs);
      timer.unref();
      try {
        await promise;
      } finally {
        clearTimeout(timer);
      }
    }
    if (pendingLeases.size > 0 || activeLeases.size > 0) {
      const reason = new Error('Advisory lock pool drain timeout exceeded');
      for (const lease of [...pendingLeases]) lease.forceDestroy(reason);
      for (const lease of [...activeLeases]) lease.forceDestroy(reason);
    }
    await pool.end();
  }

  return {
    pool,
    schema,
    get activeCount(): number {
      return activeLeases.size;
    },
    acquire,
    withLock,
    close,
  };
}
