/**
 * @module src/rate-limit
 *
 * PostgreSQL-backed rate limiting built on `rate-limiter-flexible` (`RateLimiterPostgres`) sharing the
 * `rate_limit_buckets` table with explicit per-limiter `keyPrefix` values and periodic sweep cleanup.
 */
import crypto from 'node:crypto';
import ipaddr from 'ipaddr.js';
import type pg from 'pg';
import { RateLimiterPostgres, RateLimiterRes } from 'rate-limiter-flexible';
import { run, type Store } from './db.ts';
import { httpError } from './errors.ts';
import { logger } from './logging.ts';

export const RATE_LIMIT_TABLE = 'rate_limit_buckets';

export interface PgRateLimiterOptions {
  keyPrefix: string;
  points: number;
  duration: number;
  blockDuration?: number;
  failClosed?: boolean;
  schemaName?: string;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSec: number;
  remainingPoints: number;
}

export interface PgRateLimiter {
  consume(key: string, points?: number): Promise<RateLimitResult>;
  delete(key: string): Promise<boolean>;
  reward(key: string): Promise<void>;
}

/**
 * Normalizes a client IP for rate-limit keys: unwraps IPv4-mapped IPv6 (`::ffff:1.2.3.4` -> `1.2.3.4`), masks
 * IPv6 addresses to their `/64` prefix (`2001:db8:1:2::/64`), and falls back safely on invalid strings.
 */
export function normalizeRateLimitIp(rawIp: string): string {
  const trimmed = String(rawIp ?? '').trim();
  if (!trimmed) return 'unknown';
  const unbracketed =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  try {
    if (!ipaddr.isValid(unbracketed)) return unbracketed.slice(0, 64);
    const parsed = ipaddr.parse(unbracketed);
    if (parsed instanceof ipaddr.IPv4) return parsed.toString();
    if (parsed.isIPv4MappedAddress()) return parsed.toIPv4Address().toString();
    const masked = new ipaddr.IPv6([
      parsed.parts[0] ?? 0,
      parsed.parts[1] ?? 0,
      parsed.parts[2] ?? 0,
      parsed.parts[3] ?? 0,
      0,
      0,
      0,
      0,
    ]);
    return `${masked.toRFC5952String()}/64`;
  } catch {
    return unbracketed.slice(0, 64);
  }
}

/** Builds a normalized per-address rate-limit key using `normalizeRateLimitIp`. */
export function addressRateKey(prefix: string, ip: string): string {
  return `${prefix}:${normalizeRateLimitIp(ip)}`;
}

const MAX_RAW_KEY_LEN = 128;

/**
 * Creates a PostgreSQL-backed rate limiter on `rate_limit_buckets` with automatic background timer disabled
 * (`clearExpiredByTimeout: false`; call `sweepExpiredRateLimits` from a scheduled loop instead).
 */
export function createPgRateLimiter(pool: pg.Pool, opts: PgRateLimiterOptions): PgRateLimiter {
  // Keep stored key well under VARCHAR(255) even when combined with keyPrefix.
  const bucketKey = (rawKey: string): string =>
    rawKey.length > MAX_RAW_KEY_LEN
      ? `h:${crypto.createHash('sha256').update(rawKey).digest('hex')}`
      : rawKey;

  const limiter = new RateLimiterPostgres({
    storeClient: pool,
    storeType: 'pool',
    tableName: RATE_LIMIT_TABLE,
    tableCreated: true,
    clearExpiredByTimeout: false,
    keyPrefix: opts.keyPrefix,
    points: opts.points,
    duration: opts.duration,
    ...(opts.schemaName ? { schemaName: opts.schemaName } : {}),
    ...(opts.blockDuration !== undefined ? { blockDuration: opts.blockDuration } : {}),
  });

  const handleDbError = (err: unknown): void => {
    const msg = err instanceof Error ? err.message : String(err);
    if (opts.failClosed === true) {
      logger('server').error`Rate limiter "${opts.keyPrefix}" unavailable (fail-closed): ${msg}`;
      throw httpError('Service temporarily unavailable', 503, 'RATE_LIMIT_UNAVAILABLE');
    }
    logger('server').warn`Rate limiter "${opts.keyPrefix}" unavailable (fail-open): ${msg}`;
  };

  return {
    async consume(key: string, points = 1): Promise<RateLimitResult> {
      try {
        const res = await limiter.consume(bucketKey(key), points);
        return {
          allowed: true,
          retryAfterSec: 0,
          remainingPoints: Math.max(0, res.remainingPoints),
        };
      } catch (err) {
        if (err instanceof RateLimiterRes) {
          return {
            allowed: false,
            retryAfterSec: Math.max(1, Math.ceil(err.msBeforeNext / 1000)),
            remainingPoints: 0,
          };
        }
        handleDbError(err);
        return { allowed: true, retryAfterSec: 0, remainingPoints: opts.points };
      }
    },

    async delete(key: string): Promise<boolean> {
      try {
        return await limiter.delete(bucketKey(key));
      } catch (err) {
        handleDbError(err);
        return false;
      }
    },

    async reward(key: string): Promise<void> {
      try {
        await pool.query(
          'UPDATE rate_limit_buckets SET points = GREATEST(0, points - 1) WHERE key = $1 AND expire > $2',
          [`${opts.keyPrefix}:${bucketKey(key)}`, Date.now()],
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger('server').warn`Rate limiter "${opts.keyPrefix}" reward failed: ${msg}`;
      }
    },
  };
}

/**
 * Deletes expired rows from `rate_limit_buckets`. `RateLimiterPostgres` stores `expire` in epoch milliseconds.
 */
export async function sweepExpiredRateLimits(store: Store): Promise<number> {
  return run(store, 'DELETE FROM rate_limit_buckets WHERE expire IS NOT NULL AND expire <= $1', [
    Date.now(),
  ]);
}
