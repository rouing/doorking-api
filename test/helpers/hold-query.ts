/**
 * Holds one store query of a request, so a test can act at an exact point of a send's preparation.
 *
 * @module
 */
import diagnosticsChannel from 'node:diagnostics_channel';
import type * as dk from '../../index.ts';

const LOAD_END = /^SELECT key, value FROM gate_settings WHERE phone = \$1$/;
const TRANSACTION_END = /^(COMMIT|ROLLBACK)$/;

type QueryFn = (sql: string, params?: unknown[]) => Promise<unknown>;
type ConnectCallback = Parameters<dk.Store['pool']['connect']>[0];

/**
 * Counts loads of the gate's copies (a load ends by reading gate_settings), on the pool and inside transactions, and
 * holds one query after the `loads`-th until release() is called. atQuery resolves once that query is waiting.
 *
 * @param store - The server's store.
 * @param loads - How many loads to let through.
 * @param point - `after` holds the first pool query once the load's transaction has ended: the snapshot is taken and the
 *   phone queue is free. `inside` holds the end of that transaction: the request still has the phone queue.
 */
export function holdAfterLoads(
  store: dk.Store,
  loads: number,
  point: 'after' | 'inside' = 'after',
) {
  const { pool } = store;
  const poolQuery = pool.query.bind(pool) as QueryFn;
  const poolConnect = pool.connect.bind(pool);
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const { promise: atQuery, resolve: reached } = Promise.withResolvers<void>();
  let seen = 0;
  let ready = false;
  let held = false;
  const hold = async (): Promise<void> => {
    held = true;
    reached();
    await released;
  };
  const countLoad = (sql: string): boolean => {
    if (!LOAD_END.test(sql)) return false;
    seen += 1;
    return seen === loads;
  };

  pool.query = (async (sql: string, params?: unknown[]) => {
    if (ready && !held && point === 'after') await hold();
    else if (countLoad(sql)) ready = true;
    return poolQuery(sql, params);
  }) as typeof pool.query;

  const connectWatched = async () => {
    const client = await poolConnect();
    const clientQuery = client.query.bind(client) as QueryFn;
    const clientRelease = client.release.bind(client);
    let loadedHere = false;
    client.query = (async (sql: string, params?: unknown[]) => {
      if (countLoad(sql)) loadedHere = true;
      if (!loadedHere || !TRANSACTION_END.test(sql)) return clientQuery(sql, params);
      loadedHere = false;
      if (point === 'inside' && !held) await hold();
      const result = await clientQuery(sql, params);
      ready = true;
      return result;
    }) as typeof client.query;
    client.release = (err) => {
      client.query = clientQuery as typeof client.query;
      client.release = clientRelease;
      clientRelease(err);
    };
    return client;
  };
  // pg's own pool.query() connects with a callback; those queries are watched above.
  pool.connect = ((callback?: ConnectCallback) =>
    callback ? poolConnect(callback) : connectWatched()) as typeof pool.connect;

  return {
    atQuery,
    release,
    restore: () => {
      pool.query = poolQuery as typeof pool.query;
      pool.connect = poolConnect;
    },
  };
}

/**
 * Holds the first query matching `pattern` on `store.pool` until `release()` is called.
 * `atQuery` resolves once that query is blocked before execution.
 */
export function holdQueryMatching(store: dk.Store, pattern: RegExp) {
  const { pool } = store;
  const poolQuery = pool.query.bind(pool) as QueryFn;
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const { promise: atQuery, resolve: reached } = Promise.withResolvers<void>();
  let held = false;

  pool.query = (async (sql: string, params?: unknown[]) => {
    if (!held && typeof sql === 'string' && pattern.test(sql)) {
      held = true;
      reached();
      await released;
    }
    return poolQuery(sql, params);
  }) as typeof pool.query;

  return {
    atQuery,
    release,
    restore: () => {
      release();
      pool.query = poolQuery as typeof pool.query;
    },
  };
}

/**
 * Waits until `arrived()` returns `true` while `pending` stays unsettled, then asserts `pending`
 * has not settled before the caller releases the hold (X-10).
 */
export async function assertStillWaiting<T>(
  pending: Promise<T>,
  label: string,
  arrived: () => Promise<boolean> | boolean,
): Promise<void> {
  let settled = false;
  let settledValue: unknown;
  void pending.then(
    (v) => {
      settled = true;
      settledValue = v;
    },
    (err: unknown) => {
      settled = true;
      settledValue = err;
    },
  );
  let seen = false;
  for (let i = 0; i < 80; i++) {
    if (settled) break;
    if (await arrived()) {
      seen = true;
      break;
    }
    const { promise: tick, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 25);
    await tick;
  }
  if (!seen) {
    throw new Error(
      `${label}: request did not arrive while held (settled=${String(settled)}, value=${JSON.stringify(settledValue)})`,
    );
  }
  if (settled) {
    throw new Error(
      `${label}: request settled before hold was released (value=${JSON.stringify(settledValue)})`,
    );
  }
}

/**
 * Watches `serial(phone)` for a queued waiter arriving behind the currently held task, returning a
 * handle whose `wait(pending, label)` resolves only after arrival and asserts `pending` is still
 * unsettled (X-10). Register the watcher before invoking the competing request.
 */
export function watchPhoneQueueWait(phone: string) {
  let arrived = false;
  const { promise: arrival, resolve: markArrived } = Promise.withResolvers<void>();
  const onWait = (queuedPhone: unknown): void => {
    if (queuedPhone === phone && !arrived) {
      arrived = true;
      markArrived();
    }
  };
  diagnosticsChannel.subscribe('doorking:phone-queue-wait', onWait);
  const unsubscribe = (): void => {
    diagnosticsChannel.unsubscribe('doorking:phone-queue-wait', onWait);
  };
  return {
    async wait<T>(pending: Promise<T>, label: string): Promise<void> {
      let settled = false;
      let settledValue: unknown;
      void pending.then(
        (v) => {
          settled = true;
          settledValue = v;
        },
        (err: unknown) => {
          settled = true;
          settledValue = err;
        },
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const outcome = await Promise.race([
          arrival.then(() => 'arrived' as const),
          pending.then(
            () => 'settled' as const,
            () => 'settled' as const,
          ),
          new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), 2_000);
          }),
        ]);
        if (outcome !== 'arrived') {
          throw new Error(
            `${label}: did not observe phone-queue wait before ${outcome} (value=${JSON.stringify(settledValue)})`,
          );
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (settled) {
          throw new Error(
            `${label}: request settled before hold was released (value=${JSON.stringify(settledValue)})`,
          );
        }
      } finally {
        clearTimeout(timer);
        unsubscribe();
      }
    },
    dispose: unsubscribe,
  };
}
