/**
 * @module src/transports/series1812-relays
 *
 * Direct TCP live relay client for DoorKing 1812 Access Plus panels (`RelayCtrl.cpp` protocol,
 * `DKS1812.exe.c:92040-92118, 92570-92605, 93214-93485`). TCP-only (Decision #4a): connects strictly to the IP
 * pinned by `validateNetworkTarget` on default port `1500` (`0x05DC`). Every call opens a fresh socket, sends
 * fire-and-forget `01 0C 03` on teardown, and closes immediately so the panel resumes transaction email alerts.
 */

import net from 'node:net';
import {
  DATA1812_FILE,
  decode1812RelayBytes,
  maxRelaysFromData1812,
  SERIES1812_MAX_RELAYS,
} from '../board-1812.ts';
import type { TransportsConfig } from '../config.ts';
import { httpError } from '../errors.ts';
import { defaultNetPortFor } from './link-target.ts';
import {
  abortProtocolError,
  linkError,
  requireGateMasterCode,
  scrubLinkTargets,
} from './node-stream.ts';
import {
  TCP_CONNECT_TIMEOUT_MS,
  validateNetworkTarget,
  type LookupFn,
  type NetworkTarget,
} from './tcp-stream.ts';

export const RELAY_1812_READ_TIMEOUT_MS = 2_000;
export const RELAY_1812_MAX_RETRIES = 4;

export const RELAY_1812_AUTH_FRAME = Buffer.from([0x01, 0x18, 0x03]);
export const RELAY_1812_STATUS_FRAME = Buffer.from([0x01, 0x10, 0x03]);
export const RELAY_1812_DISCONNECT_FRAME = Buffer.from([0x01, 0x0c, 0x03]);

const CLOSE_FLUSH_MS = 50;

/** Relay state shape matching `GateTransport`'s `RelayStatus`. */
export interface Series1812RelayStatus {
  relay: number;
  code: string;
  state: string;
}

/** Gate fields needed for direct 1812 TCP live relay control. */
export interface Series1812RelayTarget {
  phoneNumber: string;
  netHost?: string;
  netPort?: number;
  masterCode?: string;
}

/** Timing overrides (used by tests to shrink timeouts). */
export interface Series1812RelayTiming {
  connectTimeoutMs?: number;
  readTimeoutMs?: number;
  maxRetries?: number;
}

/** Options supplied by the transport factory or caller. */
export interface Series1812RelayOptions {
  network: TransportsConfig['network'];
  /** Reads `data1812.bin` from the base copy (`copy = 'base'`) to determine `expansionRelayCount` (`0x17C2`). */
  readBaseFile?: (phone: string, name: string) => Promise<Buffer | null>;
  lookup?: LookupFn;
  timing?: Series1812RelayTiming;
  signal?: AbortSignal;
}

/** Matches `GateTransport.controlRelays` options. */
export interface Series1812ControlOptions {
  knownCurrent?: Series1812RelayStatus[];
  verifyAfter?: boolean;
  beforeOpenDispatch?: () => void;
}

/** Matches `GateTransport.controlRelays` return value. */
export interface Series1812ControlResult {
  before: Series1812RelayStatus[];
  settings: string;
  reply: string;
  after: Series1812RelayStatus[];
}

interface RetryBudget {
  retries: number;
  maxRetries: number;
}

class ReadTimeoutError extends Error {
  constructor() {
    super('Timed out waiting for relay reply from gate');
    this.name = 'ReadTimeoutError';
  }
}

// Builds a direct 1812 Hold (`0x01`) or Release (`0x00`) frame for relay index `0..7`.
export function build1812RelayCommandFrame(relay: number, active: boolean): Buffer {
  if (!Number.isInteger(relay) || relay < 0 || relay >= SERIES1812_MAX_RELAYS) {
    throw httpError(`Relay index must be 0..${SERIES1812_MAX_RELAYS - 1} (got ${relay}).`, 400);
  }
  return Buffer.from([0x01, 0x11, 0x05, active ? 0x01 : 0x00, 0x80 >> relay]);
}

// Validates a 7-byte `01 10 03` reply and decodes it with the shared `decode1812RelayBytes` helper; null if malformed.
export function parse1812DirectStatusFrame(
  reply: Uint8Array,
  maxRelays = SERIES1812_MAX_RELAYS,
): Series1812RelayStatus[] | null {
  if (reply.length !== 7) return null;
  if (reply[0] !== 0x10 || reply[1] !== 0x10 || reply[2] !== 0x07) return null;
  if (reply[3] !== reply[5] || reply[4] !== reply[6]) return null;
  return decode1812RelayBytes(reply[3] ?? 0, reply[4] ?? 0, maxRelays).map(
    ({ relay, code, state }) => ({ relay, code, state }),
  );
}

// Resolves total relay count (`2..8`) from base `data1812.bin[0x17C2]`; defaults to `8` (`6` expansion) when missing or invalid.
async function resolveMaxRelays(
  gate: Series1812RelayTarget,
  options: Series1812RelayOptions,
): Promise<number> {
  if (!options.readBaseFile) return SERIES1812_MAX_RELAYS;
  return maxRelaysFromData1812(await options.readBaseFile(gate.phoneNumber, DATA1812_FILE));
}

// Consumes one retry from the shared session budget; returns false once exhausted.
function consumeRetry(budget: RetryBudget): boolean {
  if (budget.retries >= budget.maxRetries) return false;
  budget.retries += 1;
  return true;
}

// Converts a low-level socket error into a `LinkError` with host/IP/port scrubbed from the public message.
function socketFailure(prefix: string, shown: string, err: Error): Error {
  const code = 'code' in err && typeof err.code === 'string' ? err.code : undefined;
  const suffix = code ? ` (${code})` : '';
  return linkError(scrubLinkTargets(`${prefix}${suffix}`), 502, `${shown}: ${err.message}`);
}

// Thin buffered reader/writer over one TCP socket; destroys cleanly on every exit path.
class RelayConnection {
  private readonly socket: net.Socket;
  private readonly shown: string;
  private readonly readTimeoutMs: number;
  private readonly signal?: AbortSignal;
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private failure: Error | null = null;
  private waiter: (() => void) | null = null;

  constructor(socket: net.Socket, shown: string, readTimeoutMs: number, signal?: AbortSignal) {
    this.socket = socket;
    this.shown = shown;
    this.readTimeoutMs = readTimeoutMs;
    this.signal = signal;

    socket.on('data', (chunk: Buffer) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
      this.wake();
    });
    socket.on('error', (err: Error) => {
      if (!this.failure)
        this.failure = socketFailure('The gate relay connection failed', this.shown, err);
      this.closed = true;
      this.wake();
    });
    socket.on('close', () => {
      this.closed = true;
      this.wake();
    });
  }

  private wake(): void {
    const fn = this.waiter;
    this.waiter = null;
    fn?.();
  }

  assertNotAborted(): void {
    if (this.signal?.aborted) throw abortProtocolError(this.signal);
  }

  // Writes a frame immediately; rejects if aborted, closed, or errored (preserving socket for `01 0C 03` teardown).
  write(frame: Uint8Array): Promise<void> {
    if (this.signal?.aborted) return Promise.reject(abortProtocolError(this.signal));
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed || this.socket.destroyed || !this.socket.writable) {
      return Promise.reject(linkError('The gate closed the relay connection', 502, this.shown));
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(abortProtocolError(this.signal as AbortSignal));
    };
    this.signal?.addEventListener('abort', onAbort, { once: true });
    this.socket.write(frame, (err) => {
      if (settled) return;
      settled = true;
      this.signal?.removeEventListener('abort', onAbort);
      if (err) {
        reject(socketFailure('Failed to send relay command to gate', this.shown, err));
        return;
      }
      resolve();
    });
    return promise;
  }

  // Reads exactly `length` bytes, throwing `ReadTimeoutError` if the per-frame timer expires.
  readExact(length: number): Promise<Buffer> {
    if (this.signal?.aborted) {
      return Promise.reject(abortProtocolError(this.signal));
    }
    if (this.buffer.length >= length) {
      const out = this.buffer.subarray(0, length);
      this.buffer = this.buffer.subarray(length);
      return Promise.resolve(out);
    }
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed) {
      return Promise.reject(
        linkError('The gate closed the relay connection before replying', 502, this.shown),
      );
    }

    const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      this.signal?.removeEventListener('abort', onAbort);
      if (this.waiter === onEvent) this.waiter = null;
    };
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => finishError(abortProtocolError(this.signal as AbortSignal));
    const timer = setTimeout(() => finishError(new ReadTimeoutError()), this.readTimeoutMs);
    timer.unref();
    this.signal?.addEventListener('abort', onAbort, { once: true });

    const onEvent = () => {
      if (settled) return;
      if (this.signal?.aborted) {
        finishError(abortProtocolError(this.signal));
        return;
      }
      if (this.buffer.length >= length) {
        settled = true;
        cleanup();
        const out = this.buffer.subarray(0, length);
        this.buffer = this.buffer.subarray(length);
        resolve(out);
        return;
      }
      if (this.failure) {
        finishError(this.failure);
        return;
      }
      if (this.closed) {
        finishError(
          linkError('The gate closed the relay connection before replying', 502, this.shown),
        );
        return;
      }
      this.waiter = onEvent;
    };
    this.waiter = onEvent;
    return promise;
  }

  // Sends fire-and-forget `01 0C 03` (no reply awaited) and destroys the socket immediately on flush or fallback.
  close(): void {
    if (this.socket.destroyed) return;
    try {
      if (this.socket.writable) {
        const fallback = setTimeout(() => this.socket.destroy(), CLOSE_FLUSH_MS);
        fallback.unref();
        this.socket.end(RELAY_1812_DISCONNECT_FRAME, () => {
          clearTimeout(fallback);
          this.socket.destroy();
        });
        return;
      }
    } catch {
      // Ignore write failures during teardown; destroy below.
    }
    this.socket.destroy();
  }
}

// Opens a fresh TCP connection to the SSRF-vetted pinned IP.
function connectRelaySocket(
  target: NetworkTarget,
  connectTimeoutMs: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  if (signal?.aborted) return Promise.reject(abortProtocolError(signal));
  const shown = `${target.ip}:${target.port}`;
  const { promise, resolve, reject } = Promise.withResolvers<net.Socket>();
  const socket = net.createConnection({
    host: target.ip,
    port: target.port,
    family: target.family,
  });
  socket.setNoDelay(true);
  const cleanup = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  };
  const onAbort = () => {
    cleanup();
    socket.destroy();
    reject(abortProtocolError(signal as AbortSignal));
  };
  const timer = setTimeout(() => {
    cleanup();
    socket.destroy();
    reject(linkError('Could not connect to the gate (timed out)', 502, shown));
  }, connectTimeoutMs);
  timer.unref();
  signal?.addEventListener('abort', onAbort, { once: true });
  socket.once('error', (err) => {
    cleanup();
    socket.destroy();
    reject(socketFailure('Could not connect to the gate', shown, err));
  });
  socket.once('connect', () => {
    cleanup();
    socket.removeAllListeners('error');
    resolve(socket);
  });
  return promise;
}

// Validates the target, opens one fresh TCP socket, authenticates with `01 18 03`, runs `fn`, and closes with `01 0C 03`.
async function withRelaySession<T>(
  gate: Series1812RelayTarget,
  options: Series1812RelayOptions,
  fn: (conn: RelayConnection, budget: RetryBudget) => Promise<T>,
): Promise<T> {
  if (options.signal?.aborted) throw abortProtocolError(options.signal);
  const masterCode = Number(requireGateMasterCode(gate.masterCode));
  const port = gate.netPort ?? defaultNetPortFor('series1812');
  const target = await validateNetworkTarget(
    gate.netHost ?? '',
    port,
    options.network,
    options.lookup,
    options.signal,
  );
  const connectTimeoutMs = options.timing?.connectTimeoutMs ?? TCP_CONNECT_TIMEOUT_MS;
  const readTimeoutMs = options.timing?.readTimeoutMs ?? RELAY_1812_READ_TIMEOUT_MS;
  const maxRetries = options.timing?.maxRetries ?? RELAY_1812_MAX_RETRIES;
  const budget: RetryBudget = { retries: 0, maxRetries };

  const socket = await connectRelaySocket(target, connectTimeoutMs, options.signal);
  const conn = new RelayConnection(
    socket,
    `${target.ip}:${target.port}`,
    readTimeoutMs,
    options.signal,
  );
  try {
    await authenticate(conn, masterCode, budget);
    return await fn(conn, budget);
  } finally {
    conn.close();
  }
}

// Sends `01 18 03` and checks big-endian Master Code at reply bytes `8..9`; mismatch is non-retryable.
async function authenticate(
  conn: RelayConnection,
  masterCode: number,
  budget: RetryBudget,
): Promise<void> {
  while (true) {
    await conn.write(RELAY_1812_AUTH_FRAME);
    let reply: Buffer;
    try {
      reply = await conn.readExact(16);
    } catch (err) {
      if (err instanceof ReadTimeoutError && consumeRetry(budget)) continue;
      if (err instanceof ReadTimeoutError) {
        throw linkError('The gate did not respond to the relay login', 502);
      }
      throw err;
    }
    // Bytes 0..7 and 10..15 are not gated without a real 1812 capture or DKS1812.exe.c:92040-92118 confirmation.
    if (reply.length !== 16) {
      if (!consumeRetry(budget)) {
        throw linkError('The gate returned an invalid relay login reply', 502);
      }
      continue;
    }
    const boardCode = ((reply[8] ?? 0) << 8) | (reply[9] ?? 0);
    if (boardCode !== masterCode) {
      throw linkError('Master code mismatch: the gate refused the relay connection', 403);
    }
    return;
  }
}

// Sends `01 10 03` and validates the 7-byte reply using the shared retry budget.
async function readStatus(
  conn: RelayConnection,
  maxRelays: number,
  budget: RetryBudget,
): Promise<Series1812RelayStatus[]> {
  while (true) {
    await conn.write(RELAY_1812_STATUS_FRAME);
    let reply: Buffer;
    try {
      reply = await conn.readExact(7);
    } catch (err) {
      if (err instanceof ReadTimeoutError && consumeRetry(budget)) continue;
      if (err instanceof ReadTimeoutError) {
        throw linkError('The gate did not respond to the relay status request', 502);
      }
      throw err;
    }
    const parsed = parse1812DirectStatusFrame(reply, maxRelays);
    if (parsed) return parsed;
    if (!consumeRetry(budget)) {
      throw linkError('The gate returned an invalid relay status reply', 502);
    }
  }
}

// Sends one Hold/Release command expecting 3-byte ACK `[11, 11, xx]`; on `reply[1] === 0x16` re-polls `01 10 03` and
// succeeds only when the target relay matches `active`, otherwise consumes the shared retry budget and resends.
async function sendRelayCommand(
  conn: RelayConnection,
  relay: number,
  active: boolean,
  maxRelays: number,
  budget: RetryBudget,
  beforeOpenDispatch?: () => void,
): Promise<{ sent: Buffer[]; replies: Buffer[]; status: Series1812RelayStatus[] | null }> {
  const cmdFrame = build1812RelayCommandFrame(relay, active);
  const wantCode = active ? '1' : '0';
  const sent: Buffer[] = [];
  const replies: Buffer[] = [];
  let nextIsStatus = false;

  while (true) {
    conn.assertNotAborted();
    const frame = nextIsStatus ? RELAY_1812_STATUS_FRAME : cmdFrame;
    const expectedLen = nextIsStatus ? 7 : 3;
    if (!nextIsStatus && active) {
      beforeOpenDispatch?.();
      conn.assertNotAborted();
    }
    sent.push(frame);
    await conn.write(frame);

    let reply: Buffer;
    try {
      reply = await conn.readExact(expectedLen);
    } catch (err) {
      if (err instanceof ReadTimeoutError && consumeRetry(budget)) continue;
      if (err instanceof ReadTimeoutError) {
        throw linkError('The gate did not respond to the relay command', 502);
      }
      throw err;
    }
    replies.push(reply);

    if (nextIsStatus) {
      const parsed = parse1812DirectStatusFrame(reply, maxRelays);
      if (!parsed) {
        if (!consumeRetry(budget)) {
          throw linkError('The gate returned an invalid relay status reply', 502);
        }
        continue;
      }
      const target = parsed.find((entry) => entry.relay === relay);
      if (target?.code === wantCode) {
        return { sent, replies, status: parsed };
      }
      if (!consumeRetry(budget)) {
        throw linkError('The gate did not apply the relay command', 502);
      }
      nextIsStatus = false;
      continue;
    }

    if (reply.length === 3 && reply[0] === 0x11 && reply[1] === 0x11) {
      return { sent, replies, status: null };
    }
    if (!consumeRetry(budget)) {
      throw linkError('The gate did not acknowledge the relay command', 502);
    }
    if (reply.length === 3 && reply[0] === 0x11 && reply[1] === 0x16) {
      nextIsStatus = true;
    }
  }
}

// Computes relays whose desired state differs from current state; rejects out-of-range or Unknown relays.
function diffRelayChanges(
  desired: Record<number, boolean>,
  current: Series1812RelayStatus[],
  maxRelays: number,
): Array<{ relay: number; active: boolean }> {
  const changes: Array<{ relay: number; active: boolean }> = [];
  for (const [key, want] of Object.entries(desired)) {
    const relay = Number(key);
    if (!Number.isInteger(relay) || relay < 0 || relay >= maxRelays) {
      throw httpError(`Relay ${key} is out of range for this gate (0..${maxRelays - 1}).`, 400);
    }
    const existing = current.find((entry) => entry.relay === relay);
    if (existing?.code === '2') {
      throw httpError(`Relay ${relay} status is unknown; refusing to change state.`, 502);
    }
    const active = Boolean(want);
    if ((existing?.code === '1') !== active) changes.push({ relay, active });
  }
  return changes;
}

// Executes queued Hold/Release commands and confirms the final state with `01 10 03` unless `verifyAfter` is false.
// When `verifyAfter` is false, never fabricates On/Off: uses a real status read if the final command got one via `0x16`,
// otherwise marks changed relays as `'2'` (`'Unknown'`).
async function applyRelayChanges(
  conn: RelayConnection,
  budget: RetryBudget,
  before: Series1812RelayStatus[],
  changes: Array<{ relay: number; active: boolean }>,
  maxRelays: number,
  verifyAfter: boolean,
  beforeOpenDispatch?: () => void,
): Promise<Series1812ControlResult> {
  if (!changes.length) return { before, settings: '', reply: '', after: before };
  const sent: Buffer[] = [];
  const replies: Buffer[] = [];
  let lastStatus: Series1812RelayStatus[] | null = null;
  for (const change of changes) {
    const result = await sendRelayCommand(
      conn,
      change.relay,
      change.active,
      maxRelays,
      budget,
      beforeOpenDispatch,
    );
    sent.push(...result.sent);
    replies.push(...result.replies);
    lastStatus = result.status;
  }
  const changed = new Set(changes.map((c) => c.relay));
  const after = verifyAfter
    ? await readStatus(conn, maxRelays, budget)
    : (lastStatus ??
      before.map((entry) =>
        changed.has(entry.relay) ? { ...entry, code: '2', state: 'Unknown' } : { ...entry },
      ));
  return {
    before,
    settings: sent.map((f) => f.toString('hex')).join(','),
    reply: replies.map((r) => r.toString('hex')).join(','),
    after,
  };
}

// Reads live relay states from a 1812 panel over a single short-lived direct TCP connection.
export async function checkRelays1812Direct(
  gate: Series1812RelayTarget,
  options: Series1812RelayOptions,
): Promise<Series1812RelayStatus[]> {
  const maxRelays = await resolveMaxRelays(gate, options);
  return withRelaySession(gate, options, (conn, budget) => readStatus(conn, maxRelays, budget));
}

// Holds/releases only relays whose state differs over a single short-lived direct TCP connection.
export async function controlRelays1812Direct(
  gate: Series1812RelayTarget,
  desired: Record<number, boolean>,
  options: Series1812RelayOptions,
  controlOptions: Series1812ControlOptions = {},
): Promise<Series1812ControlResult> {
  const maxRelays = await resolveMaxRelays(gate, options);
  const verifyAfter = controlOptions.verifyAfter !== false;

  if (controlOptions.knownCurrent) {
    const before = controlOptions.knownCurrent;
    const changes = diffRelayChanges(desired, before, maxRelays);
    if (!changes.length) return { before, settings: '', reply: '', after: before };
    return withRelaySession(gate, options, (conn, budget) =>
      applyRelayChanges(
        conn,
        budget,
        before,
        changes,
        maxRelays,
        verifyAfter,
        controlOptions.beforeOpenDispatch,
      ),
    );
  }

  return withRelaySession(gate, options, async (conn, budget) => {
    const before = await readStatus(conn, maxRelays, budget);
    const changes = diffRelayChanges(desired, before, maxRelays);
    return applyRelayChanges(
      conn,
      budget,
      before,
      changes,
      maxRelays,
      verifyAfter,
      controlOptions.beforeOpenDispatch,
    );
  });
}
