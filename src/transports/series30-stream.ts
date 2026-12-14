/**
 * @module src/transports/series30-stream
 *
 * The DoorKing Series-30 raw byte-stream protocol DoorKing32 speaks over "Network" (TCP, e.g. a 1830-185) and
 * "RS-232 Direct" links (its CStreamSocket session), checked byte for byte against research/DoorKing32.exe.c:
 *   session  FUN_004cdd60 (142869), timers FUN_004ce350, handshake FUN_004c9ed0 ('X'/'G'/'I'), FUN_004ca740 ('A'),
 *   FUN_004c9ac0 (config check), FUN_004c8a20 ('F' clock), FUN_004c8f80 (stamps / 'H'), FUN_004c8e60 ('E' abort),
 *   pulls FUN_004cd5e0/FUN_004cd190 ('B') and FUN_004cc440/FUN_004cad10 ('C'), send FUN_004cdc30/FUN_004cdaa0/
 *   FUN_004cd840/FUN_004cd700/FUN_004cd470/FUN_004cd060/FUN_004cc2b0 ('D'),
 *   relays FUN_004f2960/FUN_004f2680 ('K') and FUN_004f24a0/FUN_004f1c20/FUN_004f1f50 ('M'/'P'/'R'/'T').
 *
 * Platform-agnostic on purpose (Uint8Array and timers only, no Node imports) so the web page can mirror it over the
 * browser Web Serial API. The caller provides the link as a ByteStream.
 */

import { relayCommandLetter } from './link-target.ts';

/** A raw duplex byte link to the gate (TCP socket, serial port, Web Serial port, or a test double). */
export interface ByteStream {
  /** Resolves with 1..count bytes as soon as any are available, or an empty array after timeoutMs (0 = only what is buffered). */
  read(count: number, timeoutMs: number): Promise<Uint8Array>;
  write(data: Uint8Array): Promise<void>;
  /** Waits durationMs, then discards everything received so far. */
  drain(durationMs: number): Promise<void>;
  close(): Promise<void>;
}

/** Opens a fresh link (each session attempt uses its own, as DoorKing32 does). */
export type StreamFactory = () => Promise<ByteStream>;

/**
 * Timers, defaulting to DoorKing32's "RS232 Communications" registry defaults (FUN_004ce350) and the waits hard-coded in
 * the session functions. Tests shrink them.
 */
export interface Series30Timing {
  /** Pre-flush: Sleep(1000) then read whatever is waiting, until nothing comes (FUN_004cdd60). */
  preFlushMs: number;
  /** HandshakeTimer (0x1178): the wait between 'X' wake-ups and while collecting the 'G'/'A' replies. */
  handshakeMs: number;
  /** CommunicationTimer (0x117c): the poll interval for single-byte acks and the send's chunk pacing. */
  commMs: number;
  /** RetryTimeout (0x1174, 5 s): how long the handshake polls (RetryTimeout*1000/timer tries). */
  retryTimeoutMs: number;
  /** A pull gives up when nothing arrives for this long (10000/CommunicationTimer polls). */
  idleTimeoutMs: number;
  /** Relay calls: wait then drain after connecting (FUN_004f1ff0 Sleep(250)). */
  relayPreFlushMs: number;
  /** SetRelays: pause between the command letter and the 3 packed bytes (Sleep(50)). */
  relaySetDelayMs: number;
  /** Relay reply wait (TCP: 60 polls of 500 ms). */
  relayResponseMs: number;
  /** How long the 131,072-byte image takes on a 9600-baud board link (10 bits a byte): the least wait for the final 'X'. */
  sendWireMs: number;
  /** After the 'E' abort byte, before closing (FUN_004c8e60 Sleep(500)). */
  abortDelayMs: number;
  /** SessionRetryLimit (3): connection attempts per session. */
  sessionRetries: number;
}

const S30_IMAGE_SIZE_BYTES = 0x20000;
export const DEFAULT_SERIES30_TIMING: Readonly<Series30Timing> = Object.freeze({
  preFlushMs: 1000, handshakeMs: 100, commMs: 400, retryTimeoutMs: 5000, idleTimeoutMs: 10_000,
  relayPreFlushMs: 250, relaySetDelayMs: 50, relayResponseMs: 30_000, sendWireMs: Math.floor((S30_IMAGE_SIZE_BYTES * 10) / 9600) * 1000, abortDelayMs: 500, sessionRetries: 3,
});

/**
 * A protocol failure; retryable = false for answers another attempt cannot change (wrong master code, wrong board).
 * code names a failure the caller acts on ('BOARD_CHANGED_OUT_OF_BAND').
 */
export class Series30Error extends Error {
  readonly retryable: boolean;
  readonly code?: string;
  constructor(message: string, retryable = true, code?: string) {
    super(message);
    this.name = 'Series30Error';
    this.retryable = retryable;
    if (code !== undefined) this.code = code;
  }
}

/** Command and reply bytes. */
export const S30 = Object.freeze({
  A: 0x41, B: 0x42, C: 0x43, D: 0x44, E: 0x45, F: 0x46, G: 0x47, H: 0x48, I: 0x49, K: 0x4b,
  M: 0x4d, O: 0x4f, P: 0x50, R: 0x52, T: 0x54, X: 0x58, Y: 0x59, Z: 0x5a,
});

/** The board image ('B' pull / 'D' send): names 64000, 0xFF gap 0x1380, phone 0x7580, cards 0x7d00 (FULLHTTP.BIN layout). */
export const S30_IMAGE_SIZE = S30_IMAGE_SIZE_BYTES;
export const S30_NAMES_LEN = 64000;
export const S30_GAP_LEN = 0x1380;
export const S30_PHONE_LEN = 0x7580;
export const S30_CARDS_LEN = 0x7d00;
/** The 'C' pull: TMP.BIN = rcv_out.bin (10000 x 10-byte ring + 6-byte trailer). */
export const S30_TRANSACTIONS_SIZE = 100_006;
/** The names header sent in four pieces (3 x 0x400 + 0x380) before the paced body. */
export const S30_HEADER_LEN = 0xf80;
const CHUNK = 0x400;
const HEADER_TAIL = 0x380;
const STAMP1_OFFSET = 0x15;
const STAMP2_OFFSET = 0x19;
const DEFAULT_FIRMWARE_RANGE: readonly [number, number] = [0x1f, 0x32];
/** A 'G' reply that was not exactly 9 bytes is replaced by this "no board info" marker (FUN_004c9ed0). */
const NO_BOARD_INFO = 0x3b;
/** The send's completion status frame (FUN_004cc2b0): 22+ bytes with 0x16 at offset 16 (accepted like the final 'X'). */
const STATUS_FRAME_LEN = 22;
const STATUS_FRAME_MARK = 0x16;
export const RELAY_COUNT = 19;

/** What the handshake learned about the board. */
export interface Series30BoardInfo {
  /** The 9 'G' bytes (byte 0 = protocol level, 1..4 stamp 1, 5..8 stamp 2), or the 0x3b marker + zeros. */
  board: Uint8Array;
  /** The 12 'A' bytes (0..3 master/'AAAA', 4..6 memory end, 10 MemPLUS/APB, 11 firmware). */
  config: Uint8Array;
  /** 'G' answered with board info (protocol 0x50-0x59, which takes the master code by 'I'). */
  hasBoardInfo: boolean;
  /** Board's last download stamps (names.bin 0x15 / 0x19, Unix seconds little-endian); 0 without board info. */
  stamp1: number;
  stamp2: number;
  firmware: number;
  /** Directory capacity: (memory end - 0xF80) / 20 (FUN_004c9ac0). */
  capacity: number;
}

/** Options shared by the session calls. */
export interface Series30Options {
  masterCode: string;
  timing?: Partial<Series30Timing>;
  onStatus?: (line: string) => void;
  /** The time sent with 'F' (DoorKing32 sends the PC's local time). */
  now?: () => Date;
  /** Expected directory capacity; checked against the 'A' reply when given (FUN_004c9ac0 "*MEMORY SIZE ERROR*"). */
  expectedCapacity?: number;
  /** Optional abort signal to cancel an in-flight transfer cleanly (sends 'E' before closing). */
  signal?: AbortSignal;
  /** Firmware bytes ('A' reply byte 11) the gate's family accepts, inclusive; defaults to Series 30's 0x1f-0x32. */
  firmwareRange?: readonly [number, number];
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Series30Error('Transfer aborted', false);
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(new Series30Error('Transfer aborted', false)); return; }
  const delay = Math.max(0, ms);
  let timer: ReturnType<typeof setTimeout>;
  const onAbort = () => {
    clearTimeout(timer);
    reject(new Series30Error('Transfer aborted', false));
  };
  timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    resolve();
  }, delay);
  signal?.addEventListener('abort', onAbort, { once: true });
});
const timingOf = (timing?: Partial<Series30Timing>): Series30Timing => ({ ...DEFAULT_SERIES30_TIMING, ...timing });
const polls = (totalMs: number, stepMs: number): number => Math.max(1, Math.floor(totalMs / Math.max(1, stepMs)));
const one = (byte: number): Uint8Array => Uint8Array.of(byte);
const hex = (byte: number): string => `0x${byte.toString(16).padStart(2, '0')}`;
const u32le = (bytes: Uint8Array, at: number): number =>
  (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
const putU32le = (bytes: Uint8Array, at: number, value: number): void => {
  bytes[at] = value & 0xff; bytes[at + 1] = (value >>> 8) & 0xff; bytes[at + 2] = (value >>> 16) & 0xff; bytes[at + 3] = (value >>> 24) & 0xff;
};

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

/**
 * The master code as the four binary digit bytes 'I' sends (and a pre-0x50 board echoes in its 'A' reply).
 *
 * @param code - 4-digit master code.
 * @returns The digit values 0-9.
 * @throws Series30Error when the code is not 4 digits.
 */
export function masterCodeBytes(code: string): Uint8Array {
  if (!/^\d{4}$/.test(code)) throw new Series30Error('Master code must be 4 digits', false);
  return Uint8Array.from([...code].map((digit) => digit.charCodeAt(0) - 0x30));
}

const bcd = (value: number): number => (((Math.floor(value / 10) % 10) << 4) | (value % 10));

/**
 * The six 'F' clock bytes (FUN_004c8a20): minute BCD, 12-hour BCD with flags (0x80 set, 0x20 = PM, 0x10 = tens digit;
 * midnight 0x92, noon 0xB2), day BCD, month BCD, weekday 1-7 (Sunday = 1), two-digit year BCD.
 *
 * @param date - The time to set (its local fields are used).
 * @returns The 6 bytes that follow 'F'.
 */
export function encodeClock(date: Date): Uint8Array {
  const hour24 = date.getHours();
  const pm = hour24 >= 12;
  const hour12 = hour24 % 12 || 12;
  const hour = 0x80 | (pm ? 0x20 : 0) | (hour12 >= 10 ? 0x10 : 0) | (hour12 % 10);
  return Uint8Array.of(bcd(date.getMinutes()), hour, bcd(date.getDate()), bcd(date.getMonth() + 1), date.getDay() + 1, bcd(date.getFullYear() % 100));
}

/**
 * The SetRelays command byte (FUN_004f1c20, see relayCommandLetter): 'M', 'P', 'R' or 'T'.
 *
 * @param current - 19 relay codes now.
 * @param desired - 19 relay codes wanted.
 * @returns The command byte.
 */
export function relayCommand(current: string, desired: string): number {
  return S30[relayCommandLetter(current, desired)];
}

/**
 * Packs 19 relay codes into the 3 wire bytes (FUN_004f1f50): byte 2 bits 0x20/0x40/0x80 = relays 0-2, byte 1 bits
 * 0x01..0x80 = relays 3-10, byte 0 bits 0x01..0x80 = relays 11-18; sent byte 0 first. Only '1' sets a bit.
 *
 * @param codes - 19 relay codes.
 * @returns The 3 bytes.
 */
export function packRelays(codes: string): Uint8Array {
  if (codes.length !== RELAY_COUNT) throw new Series30Error(`Relay states must be ${RELAY_COUNT} characters`, false);
  const out = new Uint8Array(3);
  for (let relay = 0; relay < RELAY_COUNT; relay++) {
    if (codes[relay] !== '1') continue;
    if (relay < 3) out[2] |= 0x20 << relay;
    else if (relay < 11) out[1] |= 1 << (relay - 3);
    else out[0] |= 1 << (relay - 11);
  }
  return out;
}

/**
 * Unpacks the 3 'K' reply bytes into 19 '0'/'1' relay codes (FUN_004f2680, the inverse of packRelays).
 *
 * @param bytes - The 3 bytes as received.
 * @returns 19 relay codes.
 */
export function unpackRelays(bytes: Uint8Array): string {
  if (bytes.length !== 3) throw new Series30Error(`Relay status must be 3 bytes (got ${bytes.length})`);
  let codes = '';
  for (let relay = 0; relay < RELAY_COUNT; relay++) {
    const bit = relay < 3 ? bytes[2] & (0x20 << relay) : relay < 11 ? bytes[1] & (1 << (relay - 3)) : bytes[0] & (1 << (relay - 11));
    codes += bit ? '1' : '0';
  }
  return codes;
}

/**
 * Reads exactly count bytes, failing when nothing arrives for idleMs.
 *
 * @param stream - The link.
 * @param count - Bytes wanted.
 * @param idleMs - Longest silence allowed.
 * @param [onBytes] - Called with the running total.
 * @returns The bytes.
 * @throws Series30Error on silence.
 */
async function readExactly(stream: ByteStream, count: number, idleMs: number, onBytes?: (total: number) => void, signal?: AbortSignal): Promise<Uint8Array> {
  const out = new Uint8Array(count);
  let got = 0;
  while (got < count) {
    checkAborted(signal);
    const part = await stream.read(Math.min(CHUNK, count - got), idleMs);
    checkAborted(signal);
    if (!part.length) throw new Series30Error(`Timed out after ${got.toLocaleString('en-US')} of ${count.toLocaleString('en-US')} bytes`);
    out.set(part.subarray(0, count - got), got);
    got += Math.min(part.length, count - got);
    onBytes?.(got);
  }
  return out;
}

/** Pre-flush (FUN_004cdd60): read and drop whatever arrives until a quiet preFlushMs window. */
async function preFlush(stream: ByteStream, t: Series30Timing, log: (line: string) => void, signal?: AbortSignal): Promise<void> {
  for (let round = 0; round < 30; round++) {
    checkAborted(signal);
    const junk = await stream.read(CHUNK, t.preFlushMs);
    checkAborted(signal);
    if (!junk.length) return;
    log(`Pre-flushed ${junk.length} bytes`);
  }
  throw new Series30Error('The gate link keeps sending data; it never went quiet');
}

/**
 * Wakes the board ('X' until the last byte read back is 'X', every handshakeMs for retryTimeoutMs) then sends cmd.
 */
async function wakeAndSend(stream: ByteStream, cmd: number, t: Series30Timing, signal?: AbortSignal): Promise<void> {
  const tries = polls(t.retryTimeoutMs, t.handshakeMs);
  for (let i = 0; i <= tries; i++) {
    checkAborted(signal);
    await stream.write(one(S30.X));
    const reply = await stream.read(CHUNK, t.handshakeMs);
    checkAborted(signal);
    if (reply.length && reply[reply.length - 1] === S30.X) {
      await stream.write(one(cmd));
      return;
    }
  }
  throw new Series30Error(`The gate did not answer the wake-up X (before ${String.fromCharCode(cmd)})`);
}

/**
 * Collects a 'G'/'A' reply: leading 'X' echoes are skipped, then polls until at least want bytes came.
 *
 * @returns The bytes after the leading 'X's (may be shorter or longer than want).
 */
async function collectReply(stream: ByteStream, want: number, t: Series30Timing, signal?: AbortSignal): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let skipping = true;
  let got = 0;
  const deadline = Date.now() + t.retryTimeoutMs;
  const ceiling = polls(t.retryTimeoutMs, t.handshakeMs) + 1 + want * 4;
  for (let i = 0; i < ceiling && got < want && Date.now() <= deadline; i++) {
    checkAborted(signal);
    let part = await stream.read(CHUNK, t.handshakeMs);
    checkAborted(signal);
    if (skipping) {
      const first = part.findIndex((byte) => byte !== S30.X);
      if (first < 0) continue;
      skipping = false;
      part = part.subarray(first);
    }
    parts.push(part);
    got += part.length;
  }
  return concat(parts);
}

/** Polls (commMs) for the single-byte 'X' acknowledgement. */
async function expectX(stream: ByteStream, t: Series30Timing, what: string, retryable = true, signal?: AbortSignal): Promise<void> {
  const tries = polls(t.retryTimeoutMs, t.commMs);
  for (let i = 0; i <= tries; i++) {
    checkAborted(signal);
    const reply = await stream.read(1, t.commMs);
    checkAborted(signal);
    if (!reply.length) continue;
    if (reply[0] === S30.X) return;
    throw new Series30Error(`${what}: the gate answered ${hex(reply[0])} instead of X`, retryable);
  }
  throw new Series30Error(`Failed to receive the X for ${what}`);
}

/**
 * The session handshake after the pre-flush: 'X'/'G' board info, 'I' master code (boards 0x50-0x59), 'X'/'A' config,
 * config checks (FUN_004c9ac0), 'F' clock, then the stamp-level check (FUN_004c8f80).
 *
 * @param stream - The link.
 * @param options - Master code, timers, clock.
 * @returns What the board reported.
 * @throws Series30Error when the board refuses or does not answer.
 */
export async function handshake(stream: ByteStream, options: Series30Options): Promise<Series30BoardInfo> {
  const t = timingOf(options.timing);
  const { signal } = options;
  checkAborted(signal);
  const digits = masterCodeBytes(options.masterCode);
  await wakeAndSend(stream, S30.G, t, signal);
  const g = await collectReply(stream, 9, t, signal);
  const board = g.length === 9 ? g : Uint8Array.of(NO_BOARD_INFO, 0, 0, 0, 0, 0, 0, 0, 0);
  const takesI = board[0] >= 0x50 && board[0] <= 0x59;
  if (takesI) {
    await stream.write(concat([one(S30.I), digits]));
    await expectX(stream, t, "'I' send master code", false, signal);
  }
  await wakeAndSend(stream, S30.A, t, signal);
  const config = await collectReply(stream, 12, t, signal);
  if (config.length !== 12) throw new Series30Error(`The gate's configuration reply was ${config.length} bytes, expected 12`);
  const echoed = board[0] < 0x50 ? digits : Uint8Array.of(S30.A, S30.A, S30.A, S30.A);
  if (!echoed.every((byte, i) => config[i] === byte)) throw new Series30Error('The gate rejected the master code', false);
  const firmware = config[11];
  const [lo, hi] = options.firmwareRange ?? DEFAULT_FIRMWARE_RANGE;
  if (firmware < lo || firmware > hi) {
    throw new Series30Error(`The board in the field is not compatible (firmware ${hex(firmware)}; this gate needs ${hex(lo)}-${hex(hi)})`, false);
  }
  const capacity = Math.floor((((config[4] << 16) | (config[5] << 8) | config[6]) - S30_HEADER_LEN) / 20);
  if (options.expectedCapacity !== undefined && capacity !== options.expectedCapacity) {
    throw new Series30Error(`Memory size error: the board holds ${capacity} directory entries, expected ${options.expectedCapacity}`, false);
  }
  await stream.write(concat([one(S30.F), encodeClock((options.now ?? (() => new Date()))())]));
  await expectX(stream, t, 'timestamp', true, signal);
  if (board[0] !== NO_BOARD_INFO && (board[0] < 0x3c || board[0] > 0x59)) {
    throw new Series30Error(`The board in the field is not compatible (protocol ${hex(board[0])})`, false);
  }
  const hasBoardInfo = board[0] !== NO_BOARD_INFO;
  return {
    board, config, hasBoardInfo, firmware, capacity,
    stamp1: hasBoardInfo ? u32le(board, 1) : 0, stamp2: hasBoardInfo ? u32le(board, 5) : 0,
  };
}

/** Clean end: 'X' then close. */
async function endClean(stream: ByteStream, sendX = true): Promise<void> {
  try { if (sendX) await stream.write(one(S30.X)); } finally { await stream.close(); }
}

/** Abort (FUN_004c8e60): 'E', a pause, then close; errors are swallowed. */
async function abortStream(stream: ByteStream, t: Series30Timing): Promise<void> {
  try {
    await stream.write(one(S30.E));
    await sleep(t.abortDelayMs);
  } catch { /* link already gone */ }
  await stream.close().catch(() => {});
}

/**
 * One session with retries: each attempt connects, pre-flushes, shakes hands and runs body. A failure sends 'E' and
 * retries (up to sessionRetries attempts) unless it is not retryable.
 */
async function runSession<T>(connect: StreamFactory, options: Series30Options,
  body: (stream: ByteStream, info: Series30BoardInfo, t: Series30Timing) => Promise<{ value: T; sentX?: boolean }>): Promise<T> {
  const t = timingOf(options.timing);
  const log = options.onStatus ?? (() => {});
  const { signal } = options;
  checkAborted(signal);
  masterCodeBytes(options.masterCode);
  let lastError: Error = new Series30Error('No session attempt was made');
  for (let attempt = 1; attempt <= Math.max(1, t.sessionRetries); attempt++) {
    let stream: ByteStream | null = null;
    try {
      checkAborted(signal);
      if (attempt > 1) log(`Retrying (attempt ${attempt} of ${t.sessionRetries})`);
      stream = await connect();
      await preFlush(stream, t, log, signal);
      const info = await handshake(stream, { ...options, timing: t });
      const maskedConfig = info.config.length >= 4
        ? `** ** ** ** ${[...info.config.subarray(4)].map(hex).join(' ')}`.trim()
        : [...info.config].map(() => '**').join(' ');
      log(`Board ${[...info.board].map(hex).join(' ')}; config ${maskedConfig}`);
      const { value, sentX } = await body(stream, info, t);
      await endClean(stream, !sentX);
      return value;
    } catch (err) {
      lastError = err as Error;
      log(`Error: ${lastError.message}`);
      if (stream) await abortStream(stream, t);
      if (signal?.aborted) break;
      const retryable = !(lastError instanceof Series30Error) || lastError.retryable;
      const status = (lastError as { status?: number }).status;
      if (!retryable || (status !== undefined && status !== 502)) break;
    }
  }
  throw lastError;
}

/**
 * Pulls the whole board image ('B', 131,072 bytes, then 'X').
 *
 * @param connect - Opens the link.
 * @param options - Master code, timers, progress.
 * @returns The image (FULLHTTP.BIN layout).
 */
export async function pullResidentsImage(connect: StreamFactory, options: Series30Options): Promise<Uint8Array> {
  const log = options.onStatus ?? (() => {});
  return runSession(connect, options, async (stream, _info, t) => {
    await stream.write(one(S30.B));
    log('Receiving the board image');
    let step = 0;
    const image = await readExactly(stream, S30_IMAGE_SIZE, t.idleTimeoutMs, (total) => {
      if (total >= (step + 1) * 32_768) { step = Math.floor(total / 32_768); log(`Received ${total.toLocaleString('en-US')} bytes`); }
    }, options.signal);
    await stream.write(one(S30.X));
    return { value: image, sentX: true };
  });
}

/**
 * Pulls the transaction buffer ('C', 100,006 bytes TMP.BIN = rcv_out.bin, then 'X').
 *
 * @param connect - Opens the link.
 * @param options - Master code, timers, progress.
 * @returns The rcv_out.bin bytes.
 */
export async function pullTransactionsImage(connect: StreamFactory, options: Series30Options): Promise<Uint8Array> {
  const log = options.onStatus ?? (() => {});
  return runSession(connect, options, async (stream, _info, t) => {
    await stream.write(one(S30.C));
    log('Receiving transactions');
    const data = await readExactly(stream, S30_TRANSACTIONS_SIZE, t.idleTimeoutMs, undefined, options.signal);
    await stream.write(one(S30.X));
    return { value: data, sentX: true };
  });
}

/** Options of a send. */
export interface Series30SendOptions extends Series30Options {
  /** Download stamp 1 (Unix seconds) written at names 0x15; defaults to the time the send starts. */
  stamp1?: number;
  /**
   * The download stamps the board should still report (those of the last pull); a board that reports others was
   * programmed elsewhere and is not overwritten. null or absent skips the check.
   */
  expectedStamps?: { stamp1: number; stamp2: number } | null;
  /** Invoked once when the send begins writing the 'D' command and image body (after handshake & stamp checks). */
  onBodyStart?: () => void;
}

const BOARD_CHANGED_OUT_OF_BAND = 'BOARD_CHANGED_OUT_OF_BAND';

const isBlankStampPair = (stamp1: number, stamp2: number): boolean =>
  (stamp1 === 0 && stamp2 === 0) || (stamp1 === 0xffffffff && stamp2 === 0xffffffff);

/** Throws BOARD_CHANGED_OUT_OF_BAND when the board reports download stamps other than the expected ones. */
function checkExpectedStamps(info: Series30BoardInfo, expected: { stamp1: number; stamp2: number } | null | undefined): void {
  if (!expected || !info.hasBoardInfo || isBlankStampPair(info.stamp1, info.stamp2)) return;
  if (info.stamp1 === expected.stamp1 && info.stamp2 === expected.stamp2) return;
  throw new Series30Error('This system was programmed from another PC since the last pull. Pull residents first, or send again and choose to overwrite.',
    false, BOARD_CHANGED_OUT_OF_BAND);
}

/** What a send did: 'sent' (all data and the final 'X'), or 'resumed' (a retry found the data already there and sent 'H'). */
export interface Series30SendResult { outcome: 'sent' | 'resumed'; stamp1: number; stamp2: number; firmware: number }

/**
 * Byte ranges in `names.bin` that `sendResidentsImage` intentionally overwrites on the wire:
 * `[0x15, 0x1D)` (download stamps 1 and 2) and, on firmware `!== 0x32`, `[0xC00, 0xF80)` (0xFF header tail).
 * Pass to `verifySend(..., { ignore: series30VerifyIgnore(firmware) })` so check-pull verification ignores only those ranges.
 */
export function series30VerifyIgnore(firmware?: number): Record<string, Array<[number, number]>> {
  return {
    'names.bin': [
      [STAMP1_OFFSET, STAMP2_OFFSET + 4],
      ...(firmware !== 0x32 ? [[3 * CHUNK, S30_HEADER_LEN] as [number, number]] : []),
    ],
  };
}

/**
 * Sends the whole board image ('D'), as DoorKing32: header piece 0 with stamp 1 at 0x15 and stamp 2 (now) at 0x19,
 * pieces 1-2, piece 3 (image 0xC00-0xF80 on firmware 0x32, else 0xFF), then the names body, 0xFF pad (4992), phone
 * and cards in 1 KB chunks paced at CommunicationTimer, each preceded by an 'E' check; then waits for the final 'X'.
 * A retry after a complete transmission whose stamps the board already reports sends 'H' instead (FUN_004c8f80).
 * Before the first 'D', a board whose download stamps differ from options.expectedStamps is refused.
 *
 * @param connect - Opens the link.
 * @param image - The 131,072-byte image (FULLHTTP.BIN layout).
 * @param options - Master code, stamps, timers, progress.
 * @returns The outcome, firmware byte, and the stamps written.
 * @throws Series30Error when the board aborts or does not confirm, or code BOARD_CHANGED_OUT_OF_BAND on a stamp mismatch.
 */
export async function sendResidentsImage(connect: StreamFactory, image: Uint8Array, options: Series30SendOptions): Promise<Series30SendResult> {
  if (image.length !== S30_IMAGE_SIZE) throw new Series30Error(`A send needs a ${S30_IMAGE_SIZE}-byte image (got ${image.length})`, false);
  const log = options.onStatus ?? (() => {});
  const { signal } = options;
  const nowSeconds = () => Math.floor((options.now ?? (() => new Date()))().getTime() / 1000);
  const stamp1 = options.stamp1 ?? nowSeconds();
  let transmitted: { stamp2: number } | null = null;
  let wroteD = false;
  return runSession<Series30SendResult>(connect, options, async (stream, info, t) => {
    if (transmitted && info.hasBoardInfo && info.stamp1 === stamp1 && info.stamp2 === transmitted.stamp2) {
      await stream.write(one(S30.H));
      await sleep(t.commMs, signal);
      log('The gate already holds this send');
      return { value: { outcome: 'resumed' as const, stamp1, stamp2: transmitted.stamp2, firmware: info.firmware }, sentX: true };
    }
    // After this send's first 'D' the board may report the stamps that attempt wrote in header piece 0.
    if (!wroteD) checkExpectedStamps(info, options.expectedStamps);
    const stamp2 = nowSeconds();
    const firstD = !wroteD;
    await stream.write(one(S30.D));
    wroteD = true;
    if (firstD) options.onBodyStart?.();
    const header = image.slice(0, CHUNK);
    putU32le(header, STAMP1_OFFSET, stamp1);
    putU32le(header, STAMP2_OFFSET, stamp2);
    const tail = info.firmware === 0x32 ? image.subarray(3 * CHUNK, S30_HEADER_LEN) : new Uint8Array(HEADER_TAIL).fill(0xff);
    for (const piece of [header, image.subarray(CHUNK, 2 * CHUNK), image.subarray(2 * CHUNK, 3 * CHUNK), tail]) {
      checkAborted(signal);
      await stream.write(piece);
      await sleep(t.commMs, signal);
    }
    const started = Date.now();
    const phoneStart = S30_NAMES_LEN + S30_GAP_LEN;
    const sections: [string, Uint8Array][] = [
      ['names', image.subarray(S30_HEADER_LEN, S30_NAMES_LEN)],
      ['pad', new Uint8Array(S30_GAP_LEN).fill(0xff)],
      ['phone', image.subarray(phoneStart, phoneStart + S30_PHONE_LEN)],
      ['cards', image.subarray(phoneStart + S30_PHONE_LEN, S30_IMAGE_SIZE)],
    ];
    for (const [name, data] of sections) {
      for (let at = 0; at < data.length; at += CHUNK) {
        checkAborted(signal);
        const check = await stream.read(CHUNK, 0);
        if (check.includes(S30.E)) throw new Series30Error(`The gate aborted the send (E) during ${name}`);
        const sentAt = Date.now();
        await stream.write(data.subarray(at, Math.min(at + CHUNK, data.length)));
        await sleep(Math.max(10, t.commMs - (Date.now() - sentAt)), signal);
      }
      log(`Sent ${name}`);
    }
    transmitted = { stamp2 };
    const budgetMs = Math.max(t.retryTimeoutMs, t.sendWireMs + t.retryTimeoutMs - (Date.now() - started));
    const deadline = Date.now() + budgetMs;
    let reply: Uint8Array = new Uint8Array(0);
    while (Date.now() <= deadline) {
      checkAborted(signal);
      const part = await stream.read(CHUNK, t.commMs);
      checkAborted(signal);
      if (!part.length) continue;
      reply = concat([reply, part]);
      if (reply[0] === S30.X || (reply.length >= STATUS_FRAME_LEN && reply[16] === STATUS_FRAME_MARK)) {
        return { value: { outcome: 'sent' as const, stamp1, stamp2, firmware: info.firmware }, sentX: true };
      }
      if (reply[0] === S30.E || (reply.length >= STATUS_FRAME_LEN && reply.includes(S30.E))) {
        throw new Series30Error('The gate reported an error (E) after the send');
      }
      if (reply.length > CHUNK) reply = reply.subarray(reply.length - STATUS_FRAME_LEN);
    }
    throw new Series30Error('Failed to receive the final X');
  });
}

/** Relay call options (no master code or handshake: DoorKing32 connects, drains and sends the command). */
export interface Series30RelayOptions { timing?: Partial<Series30Timing>; onStatus?: (line: string) => void; signal?: AbortSignal }

async function relayCall<T>(connect: StreamFactory, options: Series30RelayOptions,
  body: (stream: ByteStream, t: Series30Timing) => Promise<T>): Promise<T> {
  checkAborted(options.signal);
  const t = timingOf(options.timing);
  const stream = await connect();
  try {
    await stream.drain(t.relayPreFlushMs);
    checkAborted(options.signal);
    return await body(stream, t);
  } finally {
    await stream.close().catch(() => {});
  }
}

/**
 * GetRelays ('K'): 3 packed bytes, unpacked to 19 '0'/'1' codes.
 *
 * @param connect - Opens the link.
 * @param [options] - Timers.
 * @returns 19 relay codes (relay 0 first).
 */
export async function getRelayCodes(connect: StreamFactory, options: Series30RelayOptions = {}): Promise<string> {
  return relayCall(connect, options, async (stream, t) => {
    await stream.write(one(S30.K));
    return unpackRelays(await readExactly(stream, 3, t.relayResponseMs, undefined, options.signal));
  });
}

/**
 * SetRelays: command letter ('M'/'P'/'R'/'T' from current vs desired), 50 ms, 3 packed bytes; expects 'O'.
 * '2' (unknown) is sent as off.
 *
 * @param connect - Opens the link.
 * @param current - 19 relay codes now.
 * @param desired - 19 relay codes wanted.
 * @param [options] - Timers.
 * @returns The command letter and the codes sent.
 */
export async function setRelayCodes(connect: StreamFactory, current: string, desired: string,
  options: Series30RelayOptions = {}): Promise<{ command: string; codes: string }> {
  const codes = desired.replaceAll('2', '0');
  const command = relayCommand(current, desired);
  const packed = packRelays(codes);
  return relayCall(connect, options, async (stream, t) => {
    await stream.write(one(command));
    await sleep(t.relaySetDelayMs, options.signal);
    await stream.write(packed);
    const reply = await stream.read(1, t.relayResponseMs);
    checkAborted(options.signal);
    if (!reply.length) throw new Series30Error('Relay response was not received');
    if (reply[0] !== S30.O) throw new Series30Error(`Unrecognized relay response ${hex(reply[0])}`);
    return { command: String.fromCharCode(command), codes };
  });
}
