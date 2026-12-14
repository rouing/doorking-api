/**
 * @module src/transports/node-stream
 *
 * Adapts a Node duplex (TCP socket, serialport) to the buffered ByteStream the Series-30 engine reads from.
 */

import { httpError } from '../errors.ts';
import { logger } from '../logging.ts';
import type { ByteStream } from './series30-stream.ts';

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

/** An HttpError whose message is safe for any gate user; detail (the target) is for admins and the server log. */
export type LinkError = Error & { status: number; detail?: string };

/**
 * A direct-link error: message without the host, address, port or device (job logs, history and non-admins see it),
 * detail with them (logged here; shown to gate admins only).
 *
 * @param message - Safe message.
 * @param status - HTTP status.
 * @param [detail] - The target and low-level cause.
 * @returns The error.
 */
export function linkError(message: string, status: number, detail?: string): LinkError {
  if (detail) logger('gate').warn`${message} [${detail}]`;
  return Object.assign(httpError(message, status), detail ? { detail } : {});
}

/**
 * A low-level link failure (socket or port error) as a safe error: its code, never the message (which can name the
 * address or device).
 *
 * @param err - The duplex error.
 * @returns The safe error.
 */
const linkFailure = (err: Error): LinkError => {
  if (typeof (err as { status?: unknown }).status === 'number') return err as LinkError;
  const code = (err as { code?: string }).code;
  return linkError(`The gate connection failed${code ? ` (${code})` : ''}`, 502, err.message);
};

/**
 * Wraps a duplex: incoming data is queued (bounded by MAX_BUFFER_BYTES); read() takes from the queue or waits for more.
 *
 * @param duplex - The open link.
 * @param closeFn - Closes it.
 * @param [opMs] - Write timeout, and the read wait when read() is given no valid timeout.
 * @returns The ByteStream.
 */
export function byteStreamOf(duplex: DuplexLike, closeFn: () => Promise<void>, opMs = 15_000): ByteStream {
  let chunks: Uint8Array[] = [];
  let bufferedBytes = 0;
  let failure: Error | null = null;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  let waiter: (() => void) | null = null;
  const pendingWrites = new Set<(err: Error) => void>();
  const wake = () => { const w = waiter; waiter = null; w?.(); };
  const failWrites = (err: Error) => { for (const reject of [...pendingWrites]) reject(err); };
  const closedError = () => new Error('The gate closed the connection');
  duplex.on('data', (chunk) => {
    if (failure) return;
    chunks.push(chunk);
    bufferedBytes += chunk.length;
    if (bufferedBytes > MAX_BUFFER_BYTES) {
      failure = new Error('Gate stream exceeded receive buffer limit');
      chunks = [];
      bufferedBytes = 0;
      failWrites(failure);
      duplex.destroy?.();
    }
    wake();
  });
  duplex.on('error', (err) => { failure ??= linkFailure(err); failWrites(failure); wake(); });
  duplex.on('close', () => { closed = true; failWrites(failure ?? closedError()); wake(); });
  const take = (count: number): Uint8Array => {
    const out = new Uint8Array(Math.min(count, bufferedBytes));
    let at = 0;
    while (at < out.length) {
      const head = chunks[0];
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
    async read(count, timeoutMs) {
      const waitMs = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : opMs;
      if (!bufferedBytes && waitMs > 0 && !failure && !closed) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => { waiter = null; resolve(); }, waitMs);
          timer.unref?.();
          waiter = () => { clearTimeout(timer); resolve(); };
        });
      }
      if (bufferedBytes) return take(count);
      if (failure) throw failure;
      if (closed) throw closedError();
      return new Uint8Array(0);
    },
    async write(data) {
      if (failure) throw failure;
      if (closed) throw closedError();
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settle = (err?: Error | null) => {
          if (!pendingWrites.delete(fail)) return;
          clearTimeout(timer);
          if (err) reject(err); else resolve();
        };
        const fail = (err: Error) => settle(err);
        pendingWrites.add(fail);
        timer = setTimeout(() => {
          settle(new Error('Timed out writing to the gate'));
          duplex.destroy?.();
        }, opMs);
        timer.unref?.();
        duplex.write(data, (err) => settle(err ? linkFailure(err) : null));
      });
    },
    async drain(durationMs) {
      await new Promise((resolve) => { setTimeout(resolve, durationMs); });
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
