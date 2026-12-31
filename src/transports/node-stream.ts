/**
 * @module src/transports/node-stream
 *
 * Adapts a Node duplex (TCP socket, serialport) to the buffered ByteStream the Series-30 engine reads from.
 */

import ipaddr from 'ipaddr.js';
import { httpError } from '../errors.ts';
import { logger } from '../logging.ts';
import type { ByteStream } from '@rouing/doorking-protocol/series30';
import { ProtocolError } from '@rouing/doorking-protocol/stream-utils';

export const abortProtocolError = (signal: AbortSignal): ProtocolError =>
  new ProtocolError('Operation aborted', false, { code: 'ABORTED', cause: signal.reason });

/** The parts of a Node duplex the adapter needs (net.Socket and SerialPort both qualify). */
export interface DuplexLike {
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  write(data: Uint8Array, callback: (err?: Error | null) => void): unknown;
  destroy?(err?: Error): unknown;
}

/** The most a link may buffer unread: well above the 131,072-byte board image plus protocol overhead. */
export const MAX_BUFFER_BYTES = 256 * 1024;

// Linear-time (star-height 1, non-overlapping) patterns for bracketed/bare IPv6, IPv4[:port], hostname:port, and serial paths.
const BRACKETED_IPV6_RE = /\[([0-9a-f]{0,4}:[0-9a-f:.]*)\]:\d+|\[([0-9a-f]{0,4}:[0-9a-f:.]*)\]/gi;
const BARE_IPV6_CANDIDATE_RE = /(?<![a-z0-9_.-])(?:[0-9a-f]{1,4}:|::)[0-9a-f:.]*(?![a-z0-9_.-])/gi;
const LINK_TARGET_RE =
  /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}:\d{1,5}\b|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|\b[a-z0-9-]+\.[a-z0-9.-]+:\d{1,5}\b|\/dev\/[\w./-]+|\bCOM\d+\b/gi;
const MAX_IPV6_LEN = 45; // full IPv4-mapped IPv6 literal
const MAX_IPV6_WITH_PORT_LEN = 51; // 45-char IPv4-mapped IPv6 + ":65535"

// Returns true when a bare colon-separated token is a valid IPv6 literal (optionally followed by `:port`).
function isBareIpv6Target(token: string): boolean {
  if (token.length > MAX_IPV6_WITH_PORT_LEN) return false;
  if (ipaddr.IPv6.isValid(token)) return true;
  const colon = token.lastIndexOf(':');
  if (colon <= 0) return false;
  const port = token.slice(colon + 1);
  if (!/^\d{1,5}$/.test(port)) return false;
  return ipaddr.IPv6.isValid(token.slice(0, colon));
}

// Removes IP addresses, host:port pairs and serial device paths from a message (job logs, history and non-admin replies).
export function scrubLinkTargets(message: string): string {
  return String(message ?? '')
    .replace(BRACKETED_IPV6_RE, (match, withPort?: string, bare?: string) => {
      const inner = withPort ?? bare ?? '';
      return inner.length <= MAX_IPV6_LEN && ipaddr.IPv6.isValid(inner) ? '[gate address]' : match;
    })
    .replace(BARE_IPV6_CANDIDATE_RE, (match) =>
      isBareIpv6Target(match) ? '[gate address]' : match,
    )
    .replace(LINK_TARGET_RE, '[gate address]');
}

// Validates a gate's stored 4-digit decimal Master Code (`^\d{4}$`, matching `checkMasterCode`); throws 409 if missing/invalid.
export function requireGateMasterCode(raw: unknown): string {
  const code = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
  if (!/^\d{4}$/.test(code)) {
    throw httpError(
      'This gate has no 4-digit master code. A gate admin can set it in System Settings → Gate login.',
      409,
    );
  }
  return code;
}

/** Internal transport error codes carried on `LinkError.linkCode` (never `.code`; only `gateCallFailure` publishes an allow-listed subset). */
export type LinkErrorCode =
  | 'WRITE_TIMEOUT'
  | 'CONNECTION_CLOSED'
  | 'RECEIVE_BUFFER_OVERFLOW'
  | 'SOCKET_ERROR'
  | 'BRIDGE_DISCONNECTED'
  | 'BRIDGE_OFFLINE'
  | 'BRIDGE_NOT_READY'
  | 'BRIDGE_NO_ACK'
  | 'BRIDGE_FAULT'
  | 'BRIDGE_SESSION_OPEN'
  | 'BRIDGE_IN_USE'
  | 'BRIDGE_BUSY'
  | 'BRIDGE_RADIO_UPDATE_MODE';

/** An HttpError whose message is safe for any gate user; detail (the target) is for admins and the server log. */
export type LinkError = Error & { status: number; detail?: string; linkCode?: LinkErrorCode };

/**
 * A direct-link error: message without the host, address, port or device (job logs, history and non-admins see it),
 * detail with them (logged here; shown to gate admins only).
 *
 * @param message - Safe message.
 * @param status - HTTP status.
 * @param [detail] - The target and low-level cause.
 * @param [linkCode] - Internal transport classification (only `gateCallFailure` publishes an allow-listed subset).
 * @returns The error.
 */
export function linkError(
  message: string,
  status: number,
  detail?: string,
  linkCode?: LinkErrorCode,
  cause?: unknown,
): LinkError {
  if (detail) logger('gate').warn`${message} [${detail}]`;
  const options = cause !== undefined ? { cause } : undefined;
  const err = new ProtocolError(message, status === 502, options);
  // ProtocolError's class field initializes own property `code: undefined`; drop it so `'code' in err` stays false.
  if (err.code === undefined) Reflect.deleteProperty(err, 'code');
  return Object.assign(err, { status }, detail ? { detail } : {}, linkCode ? { linkCode } : {});
}

/**
 * A low-level link failure (socket or port error) as a safe error: its code, never the message (which can name the
 * address or device).
 *
 * @param err - The duplex error.
 * @returns The safe error.
 */
const linkFailure = (err: Error): LinkError => {
  if ('status' in err && typeof err.status === 'number') {
    if (!('linkCode' in err) || typeof err.linkCode !== 'string') {
      return Object.assign(err as LinkError, { linkCode: 'SOCKET_ERROR' as const });
    }
    return err as LinkError;
  }
  const code = 'code' in err && typeof err.code === 'string' ? err.code : undefined;
  return linkError(
    `The gate connection failed${code ? ` (${code})` : ''}`,
    502,
    err.message,
    'SOCKET_ERROR',
  );
};

/**
 * Wraps a duplex: incoming data is queued (bounded by MAX_BUFFER_BYTES); read() takes from the queue or waits for more.
 *
 * @param duplex - The open link.
 * @param closeFn - Closes it.
 * @param [opMs] - Write timeout, and the read wait when read() is given no valid timeout.
 * @returns The ByteStream.
 */
export function byteStreamOf(
  duplex: DuplexLike,
  closeFn: () => Promise<void>,
  opMs = 15_000,
): ByteStream {
  let chunks: Uint8Array[] = [];
  let bufferedBytes = 0;
  let failure: Error | null = null;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  let waiter: (() => void) | null = null;
  const pendingWrites = new Set<(err: Error) => void>();
  const wake = () => {
    const w = waiter;
    waiter = null;
    w?.();
  };
  const failWrites = (err: Error) => {
    for (const reject of [...pendingWrites]) reject(err);
  };
  const closedError = () =>
    linkError('The gate closed the connection', 502, undefined, 'CONNECTION_CLOSED');
  duplex.on('data', (chunk) => {
    if (failure) return;
    chunks.push(chunk);
    bufferedBytes += chunk.length;
    if (bufferedBytes > MAX_BUFFER_BYTES) {
      failure = linkError(
        'Gate stream exceeded receive buffer limit',
        502,
        undefined,
        'RECEIVE_BUFFER_OVERFLOW',
      );
      chunks = [];
      bufferedBytes = 0;
      failWrites(failure);
      duplex.destroy?.();
    }
    wake();
  });
  duplex.on('error', (err) => {
    failure ??= linkFailure(err);
    failWrites(failure);
    wake();
  });
  duplex.on('close', () => {
    closed = true;
    failWrites(failure ?? closedError());
    wake();
  });
  const take = (count: number): Uint8Array => {
    const out = new Uint8Array(Math.min(count, bufferedBytes));
    let at = 0;
    while (at < out.length) {
      const head = chunks[0];
      if (!head) break;
      const used = Math.min(head.length, out.length - at);
      out.set(head.subarray(0, used), at);
      at += used;
      if (used === head.length) chunks.shift();
      else chunks[0] = head.subarray(used);
    }
    bufferedBytes -= out.length;
    return out;
  };
  return {
    async read(count, timeoutMs, signal) {
      if (signal?.aborted) throw abortProtocolError(signal);
      const waitMs = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : opMs;
      if (!bufferedBytes && waitMs > 0 && !failure && !closed) {
        const { promise, resolve, reject } = Promise.withResolvers<void>();
        const onAbort = () => {
          clearTimeout(timer);
          waiter = null;
          reject(abortProtocolError(signal as AbortSignal));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          waiter = null;
          resolve();
        }, waitMs);
        timer.unref?.();
        waiter = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        await promise;
      }
      if (bufferedBytes) return take(count);
      if (failure) throw failure;
      if (closed) throw closedError();
      return new Uint8Array(0);
    },
    async write(data, signal) {
      if (signal?.aborted) throw abortProtocolError(signal);
      if (failure) throw failure;
      if (closed) throw closedError();
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const onAbort = () => {
        settle(abortProtocolError(signal as AbortSignal));
        duplex.destroy?.();
      };
      const settle = (err?: Error | null) => {
        if (!pendingWrites.delete(fail)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };
      const fail = (err: Error) => settle(err);
      pendingWrites.add(fail);
      const timer = setTimeout(() => {
        settle(linkError('Timed out writing to the gate', 502, undefined, 'WRITE_TIMEOUT'));
        duplex.destroy?.();
      }, opMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      duplex.write(data, (err) => settle(err ? linkFailure(err) : null));
      await promise;
    },
    async drain(durationMs) {
      await new Promise((resolve) => {
        setTimeout(resolve, durationMs);
      });
      chunks = [];
      bufferedBytes = 0;
    },
    async close() {
      if (!closed) {
        closed = true;
        failWrites(closedError());
        wake();
      }
      closePromise ??= closeFn().catch(() => {});
      await closePromise;
    },
  };
}
