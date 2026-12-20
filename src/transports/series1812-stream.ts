/**
 * @module src/transports/series1812-stream
 *
 * The DoorKing 1812 Access Plus framed byte-stream protocol (`MainFrm.cpp` in `DKS1812.exe.c`):
 *   framing  [seq, op, payload.length + 3, ...payload] (`FUN_0041dff0`; `[0F, 0F, 0F]` recovery resets `seq = 1`),
 *   reply    `FUN_004916d0`: validate `reply[2] === expectedLen`; `reply[1] === 0x16` or length mismatch resets `seq = 1`,
 *   auth     `FUN_0049cb60`: `0x17` 12-B handshake, `0x09 00 00`, `0x02` (serial) / `0x04` (network), `0x0D` first block
 *            (`0x48` = 72 B on network, `0x40` = 64 B on serial) + `0x0F` checksum, uint16 LE Master Code check, trailing `0x02`,
 *   data     `FUN_0049de70` (`0x03` receive 96 x 64 B, end `0x1800` + `0x19` 21-B tail -> `+0x17D4`),
 *            `FUN_0049dc30` + `FUN_00490920` (`0x05` send 96 x `0x0E` 64 B -> 3-B reply -> `0x0F` checksum -> `0x01` commit ->
 *            `0x12` poll until `0x15` done, looping on `0x14` busy),
 *   tx       `FUN_0049e430` (`0x06` + `0x09 33 00` + 102 x 64 B, end `0x4C80`),
 *   finish   `FUN_0049ff10` (all 3 transfers): `0x07` Set Clock (8 bytes incl. opcode, `reply[1] === 0x0B` within 1000 ms,
 *            up to 4 tries) -> `0x21` finalize; `FUN_00490680` `0x0C` disconnect.
 *
 * Platform-agnostic (Uint8Array, TextDecoder, and timers only; no Node imports) so `web-ui/` can mirror it over the
 * browser Web Serial API. The caller provides the link as a ByteStream.
 */

import {
  DATA1812_BLOCK_COUNT,
  DATA1812_BLOCK_SIZE,
  DATA1812_SIZE,
  TROUBLESHOOTING_OFFSET,
  TROUBLESHOOTING_SIZE,
  VERIFY_IGNORE_1812,
} from '../board-1812.ts';
import type { BoardInfo } from '../types.ts';
import type { ByteStream, StreamFactory } from './series30-stream.ts';

/** Stream-specific wire geometry not duplicated from `board-1812.ts`. */
export const S1812_TX_BASE_ADDR = 0x3300;
export const S1812_TX_BLOCKS = 102;
export const S1812_TX_SIZE = S1812_TX_BLOCKS * DATA1812_BLOCK_SIZE; // 6,528
export const S1812_TX_END_ADDR = S1812_TX_BASE_ADDR + S1812_TX_SIZE; // 0x4C80
export const S1812_AUTH_BLOCK_SERIAL = 0x40; // 64 bytes (`FUN_0049cb60` `local_ac = 0x40`)
export const S1812_AUTH_BLOCK_NETWORK = 0x48; // 72 bytes (`FUN_0049cb60` `if (DAT_00606f90 != 0) local_ac = 0x48`)

export const S1812 = Object.freeze({
  COMMIT_BLOCK: 0x01,
  SERIAL_AUTH: 0x02,
  RECEIVE_DATA: 0x03,
  NETWORK_AUTH: 0x04,
  SEND_DATA: 0x05,
  RECEIVE_TX: 0x06,
  SET_CLOCK: 0x07,
  QUERY_ADDR: 0x08,
  SET_ADDR: 0x09,
  CLOCK_ACK: 0x0b,
  DISCONNECT: 0x0c,
  READ_BLOCK: 0x0d,
  WRITE_BLOCK: 0x0e,
  CHECKSUM: 0x0f,
  POLL_WRITE: 0x12,
  WRITE_BUSY: 0x14,
  WRITE_DONE: 0x15,
  NAK: 0x16,
  HANDSHAKE: 0x17,
  TROUBLESHOOTING: 0x19,
  FINALIZE: 0x21,
});

const HEADER_LEN = 3;
const ACK_REPLY_LEN = 3;
const CHECKSUM_REPLY_LEN = 5;
const ADDR_REPLY_LEN = 5;
const HANDSHAKE_REPLY_LEN = 12;
// System ID seen on 1812 Access Plus boards (1970-010); other IDs only log a warning. The compatibility code must be `AA`.
const KNOWN_SYSTEM_ID_1812 = 1971;
const COMPAT_SUFFIX_1812 = 'AA';
const CLOCK_REPLY_LEN = 3;
const TAIL_REPLY_LEN = HEADER_LEN + TROUBLESHOOTING_SIZE;

const CHECK_INTERVAL_BLOCKS = 10;
const DATA_END_REWIND_BLOCKS = 6;
const TX_END_REWIND_BLOCKS = 2;
const MAX_REWINDS = 5;
const HANDSHAKE_RETRIES = 5;
const AUTH_RETRIES = 3;
const BLOCK_NAK_RETRIES = 8;
const COMMIT_NAK_RETRIES = 10;
const CHECKSUM_TIMEOUT_RETRIES = 3;
const CHECKSUM_NAK_RETRIES = 10;
const WRITE_POLL_ATTEMPTS = 4;
const RESYNC_RETRIES = 5;

const SEQ_MIN = 0x01;
const SEQ_MAX = 0xfe;
const RESET_FRAME = Uint8Array.of(0x0f, 0x0f, 0x0f);
const READ_CHUNK = 0x400;

/** Timers and retry budgets for the 1812 direct stream. Tests shrink them. */
export interface Series1812Timing {
  preFlushMs: number;
  frameTimeoutMs: number;
  clockTimeoutMs: number;
  resetDelayMs: number;
  disconnectDelayMs: number;
  writePollDelayMs: number;
  blockRetries: number;
  clockRetries: number;
  sessionRetries: number;
}

export const DEFAULT_SERIES1812_TIMING: Readonly<Series1812Timing> = Object.freeze({
  preFlushMs: 250,
  frameTimeoutMs: 2000,
  clockTimeoutMs: 1000,
  resetDelayMs: 50,
  disconnectDelayMs: 50,
  writePollDelayMs: 10,
  blockRetries: 10,
  clockRetries: 4,
  sessionRetries: 3,
});

/** Protocol error; `retryable = false` stops session retries (wrong Master Code, unknown Board ID, abort). */
export class Series1812Error extends Error {
  readonly retryable: boolean;
  readonly code?: string;
  constructor(message: string, retryable = true, code?: string) {
    super(message);
    this.name = 'Series1812Error';
    this.retryable = retryable;
    if (code !== undefined) this.code = code;
  }
}

export type Series1812LinkMode = 'serial' | 'network';

export interface Series1812Options {
  masterCode: string;
  /** Selects `0x04` (network, default) or `0x02` (serial/modem) auth mode. */
  mode?: Series1812LinkMode;
  timing?: Partial<Series1812Timing>;
  onStatus?: (line: string) => void;
  now?: () => Date;
  signal?: AbortSignal;
}

export interface Series1812PullResult {
  data: Uint8Array;
  boardInfo: BoardInfo;
}

export interface Series1812SendResult {
  outcome: 'sent';
  boardInfo: BoardInfo;
}

interface ReplyFrame {
  ok: boolean;
  nak: boolean;
  lengthMismatch: boolean;
  frame: Uint8Array;
}

const bcd = (value: number): number => ((Math.floor(value / 10) % 10) << 4) | (value % 10);
const hex = (byte: number): string => `0x${byte.toString(16).padStart(2, '0')}`;

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Series1812Error('Transfer aborted', false);
}

// ES2023-safe abortable delay (avoids ES2024 Promise.withResolvers for web-ui portability).
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Series1812Error('Transfer aborted', false));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Series1812Error('Transfer aborted', false));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Validates a 4-digit decimal Master Code (`^\d{4}$`, matching `checkMasterCode` in `gate-list.ts`).
function parseMasterCode(code: string): number {
  if (!/^\d{4}$/.test(code)) throw new Series1812Error('Master code must be 4 digits', false);
  return Number(code);
}

// Computes the 16-bit additive checksum sent and verified by opcode `0x0F` (`FUN_00490920`).
export function checksum1812(data: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < data.length; i++) sum = (sum + data[i]) & 0xffff;
  return sum;
}

// Encodes the exact 8-byte `0x07` Set Clock payload (`hour === 0` stays `0x00`; `hour > 12` subtracts 12; `FUN_0049ff10`).
export function encodeClock1812(date: Date): Uint8Array {
  const hour24 = date.getHours();
  const pm = hour24 >= 12 ? 1 : 0;
  const hour12 = hour24 > 12 ? hour24 - 12 : hour24;
  return Uint8Array.of(
    S1812.SET_CLOCK,
    bcd(hour12),
    bcd(date.getMinutes()),
    pm,
    date.getMonth() + 1,
    date.getDate(),
    date.getFullYear() % 2000,
    date.getDay() + 1,
  );
}

// Encodes an outbound 1812 frame `[seq, op, totalLen, ...payload]` where `totalLen = 3 + payload.length` (`FUN_0041dff0`).
export function encodeFrame1812(seq: number, op: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const totalLen = HEADER_LEN + payload.length;
  const frame = new Uint8Array(totalLen);
  frame[0] = seq;
  frame[1] = op;
  frame[2] = totalLen;
  if (payload.length) frame.set(payload, HEADER_LEN);
  return frame;
}

// Parses the 12-byte `0x17` handshake reply into `BoardInfo`. Mirrors DoorKing's own check: any 4-digit system ID is
// accepted (the caller logs a warning for IDs other than 1971) but the compatibility code must be `AA` (non-retryable).
export function parseHandshake1812(reply: Uint8Array): BoardInfo {
  if (reply.length !== HANDSHAKE_REPLY_LEN) {
    throw new Series1812Error(`Expected ${HANDSHAKE_REPLY_LEN}-byte handshake reply, got ${reply.length}`);
  }
  const ascii = new TextDecoder('latin1').decode(reply.subarray(HEADER_LEN, HANDSHAKE_REPLY_LEN));
  const boardId = Number(ascii.slice(0, 4));
  if (!/^[1-9]\d{3}$/.test(ascii.slice(0, 4))) {
    throw new Series1812Error(`Invalid 1812 system ID "${ascii.slice(0, 4)}"`, false);
  }

  const fwText = ascii.slice(4, 7);
  const fwRev = Number(fwText);
  if (!/^\d{3}$/.test(fwText) || !Number.isInteger(fwRev)) {
    throw new Series1812Error(`Invalid 1812 firmware revision "${fwText}"`, false);
  }
  const compatSuffix = ascii.slice(7, 9);
  if (compatSuffix !== COMPAT_SUFFIX_1812) {
    throw new Series1812Error(`Board reports compatibility code "${compatSuffix}" (expected "${COMPAT_SUFFIX_1812}")`, false);
  }
  return { boardId, fwRev, compatSuffix };
}

// Byte ranges overwritten by the board's live `0x19` diagnostic tail, excluded during post-send verification.
export function series1812VerifyIgnore(): Record<string, Array<[number, number]>> {
  return {
    'data1812.bin': VERIFY_IGNORE_1812.map(([start, end]) => [start, end]),
  };
}

// Reads exactly `count` bytes from `stream`, failing with Series1812Error on timeout or abort.
async function readExact(stream: ByteStream, count: number, timeoutMs: number, signal?: AbortSignal): Promise<Uint8Array> {
  const out = new Uint8Array(count);
  let got = 0;
  while (got < count) {
    checkAborted(signal);
    const part = await stream.read(count - got, timeoutMs);
    checkAborted(signal);
    if (!part.length) {
      throw new Series1812Error(`Timed out after ${got} of ${count} bytes`);
    }
    const take = Math.min(part.length, count - got);
    out.set(part.subarray(0, take), got);
    got += take;
  }
  return out;
}

// Drops stale bytes until the link stays quiet for `preFlushMs`.
async function preFlush(stream: ByteStream, t: Series1812Timing, log: (line: string) => void, signal?: AbortSignal): Promise<void> {
  for (let round = 0; round < 30; round++) {
    checkAborted(signal);
    const junk = await stream.read(READ_CHUNK, t.preFlushMs);
    checkAborted(signal);
    if (!junk.length) return;
    log(`Pre-flushed ${junk.length} bytes`);
  }
  throw new Series1812Error('The gate link keeps sending data; it never went quiet');
}

/**
 * Tracks `DAT_00606f8f` (`1..0xFE`, wrapping `0xFE -> 1`), writes `counter + 1` (`2..0xFF`) as outbound `frame[0]`
 * (`FUN_0041dff0`), and validates inbound `reply[2]` / `reply[1] === 0x16` without checking inbound `frame[0]` (`FUN_004916d0`).
 */
class FrameSession {
  readonly stream: ByteStream;
  readonly timing: Series1812Timing;
  readonly signal?: AbortSignal;
  seqCounter = SEQ_MIN;

  constructor(stream: ByteStream, timing: Series1812Timing, signal?: AbortSignal) {
    this.stream = stream;
    this.timing = timing;
    this.signal = signal;
  }

  async sendFrame(op: number, payload?: Uint8Array): Promise<number> {
    checkAborted(this.signal);
    const wireSeq = this.seqCounter + 1;
    await this.stream.write(encodeFrame1812(wireSeq, op, payload));
    return wireSeq;
  }

  // Reads a framed reply and validates per `FUN_004916d0`: `reply[2] === expectedLen`, `reply[1] === 0x16` resets counter to `1`.
  async readReply(expectedLen: number, timeoutMs = this.timing.frameTimeoutMs): Promise<ReplyFrame> {
    const header = await readExact(this.stream, HEADER_LEN, timeoutMs, this.signal);
    const statusOp = header[1];
    const wireLen = header[2];
    const extraLen = wireLen > HEADER_LEN ? wireLen - HEADER_LEN : 0;
    const frame = new Uint8Array(HEADER_LEN + extraLen);
    frame.set(header, 0);
    if (extraLen > 0) {
      const rest = await readExact(this.stream, extraLen, timeoutMs, this.signal);
      frame.set(rest, HEADER_LEN);
    }

    if (statusOp === S1812.NAK) {
      this.seqCounter = SEQ_MIN;
      return { ok: false, nak: true, lengthMismatch: false, frame };
    }
    if (wireLen !== expectedLen) {
      this.seqCounter = SEQ_MIN;
      return { ok: false, nak: false, lengthMismatch: true, frame };
    }
    this.seqCounter = this.seqCounter >= SEQ_MAX ? SEQ_MIN : this.seqCounter + 1;
    return { ok: true, nak: false, lengthMismatch: false, frame };
  }

  // Sends `[0F, 0F, 0F]` error recovery (`FUN_004a0d00:107740-107810` + `FUN_0041dff0`): resets counter to `1` before
  // each send, reads the 5-byte `0x0F` resync reply (`DAT_0060b754 = 5`), retries up to 5 times, and drains stray bytes
  // before the caller's `0x09 <addr>` seek.
  async resetSequence(): Promise<void> {
    for (let attempt = 0; attempt < RESYNC_RETRIES; attempt++) {
      checkAborted(this.signal);
      this.seqCounter = SEQ_MIN;
      await this.stream.write(RESET_FRAME);
      try {
        const reply = await this.readReply(CHECKSUM_REPLY_LEN);
        if (reply.ok) {
          await this.stream.drain(this.timing.resetDelayMs);
          checkAborted(this.signal);
          return;
        }
      } catch (err) {
        if (this.signal?.aborted || (err instanceof Series1812Error && !err.retryable)) throw err;
      }
      await this.stream.drain(this.timing.resetDelayMs);
    }
    throw new Series1812Error('Failed to resync with the phone system with Checksum command');
  }

  // Sends a single-command frame and reads a reply of `expectedLen`, retrying on `0x16` NAK (up to `maxAttempts`).
  async exchange(op: number, payload: Uint8Array | undefined, expectedLen: number, maxAttempts = 4): Promise<Uint8Array> {
    let lastError: Error = new Series1812Error(`Command ${hex(op)} failed`);
    for (let attempt = 1; attempt <= Math.max(1, maxAttempts); attempt++) {
      try {
        await this.sendFrame(op, payload);
        const reply = await this.readReply(expectedLen);
        if (reply.ok) return reply.frame;
        if (reply.nak) {
          lastError = new Series1812Error(`Command ${hex(op)} received NAK (0x16)`);
          continue;
        }
        lastError = new Series1812Error(`Command ${hex(op)} length mismatch (expected ${expectedLen}, got ${reply.frame[2]})`);
        throw lastError;
      } catch (err) {
        if (this.signal?.aborted || (err instanceof Series1812Error && !err.retryable)) throw err;
        lastError = err as Error;
        if (attempt >= maxAttempts) throw lastError;
      }
    }
    throw lastError;
  }

  async setAddress(addr: number): Promise<void> {
    const payload = Uint8Array.of((addr >> 8) & 0xff, addr & 0xff);
    await this.exchange(S1812.SET_ADDR, payload, ACK_REPLY_LEN, 4);
  }

  async queryAddress(): Promise<number> {
    const reply = await this.exchange(S1812.QUERY_ADDR, undefined, ADDR_REPLY_LEN, 5);
    return (reply[3] << 8) | reply[4];
  }

  // Runs `0x0F` checksum check per `FUN_00490920` (`LAB_00490b74`): retries timeout up to 3x and `0x16` NAK up to 10x.
  async verifyChecksum(payload: Uint8Array): Promise<boolean> {
    let timeouts = 0;
    let naks = 0;
    while (true) {
      checkAborted(this.signal);
      let reply: ReplyFrame;
      try {
        await this.sendFrame(S1812.CHECKSUM);
        reply = await this.readReply(CHECKSUM_REPLY_LEN);
      } catch (err) {
        if (this.signal?.aborted || (err instanceof Series1812Error && !err.retryable)) throw err;
        timeouts++;
        if (timeouts >= CHECKSUM_TIMEOUT_RETRIES) return false;
        continue;
      }
      if (reply.nak) {
        naks++;
        if (naks >= CHECKSUM_NAK_RETRIES) return false;
        continue;
      }
      if (!reply.ok) {
        timeouts++;
        if (timeouts >= CHECKSUM_TIMEOUT_RETRIES) return false;
        continue;
      }
      const boardSum = (reply.frame[3] << 8) | reply.frame[4];
      return boardSum === checksum1812(payload);
    }
  }

  // Reads one block of `blockLen` bytes via `0x0D` and validates its `0x0F` checksum (`FUN_00490920(..., 1)`).
  async readBlockWithChecksum(blockLen: number): Promise<Uint8Array | null> {
    const expectedLen = HEADER_LEN + blockLen;
    let payload: Uint8Array | null = null;
    for (let attempt = 0; attempt < BLOCK_NAK_RETRIES; attempt++) {
      checkAborted(this.signal);
      await this.sendFrame(S1812.READ_BLOCK);
      const reply = await this.readReply(expectedLen);
      if (reply.ok) {
        payload = reply.frame.subarray(HEADER_LEN, expectedLen);
        break;
      }
      if (!reply.nak) return null;
    }
    if (!payload) return null;
    return (await this.verifyChecksum(payload)) ? payload : null;
  }

  // Writes one 64-B block via `0x0E`, verifies `0x0F` checksum, commits via `0x01`, and polls `0x12` until `0x15` (`FUN_00490920(..., 0)`).
  async writeBlockWithCommit(payload: Uint8Array): Promise<boolean> {
    let wrote = false;
    for (let attempt = 0; attempt < BLOCK_NAK_RETRIES; attempt++) {
      checkAborted(this.signal);
      await this.sendFrame(S1812.WRITE_BLOCK, payload);
      const reply = await this.readReply(ACK_REPLY_LEN);
      if (reply.ok) {
        wrote = true;
        break;
      }
      if (!reply.nak) return false;
    }
    if (!wrote) return false;
    if (!(await this.verifyChecksum(payload))) return false;

    let committed = false;
    for (let attempt = 0; attempt < COMMIT_NAK_RETRIES; attempt++) {
      checkAborted(this.signal);
      await this.sendFrame(S1812.COMMIT_BLOCK);
      const reply = await this.readReply(ACK_REPLY_LEN);
      if (reply.ok) {
        committed = true;
        break;
      }
      if (!reply.nak) return false;
    }
    if (!committed) return false;

    for (let poll = 0; poll < WRITE_POLL_ATTEMPTS; poll++) {
      checkAborted(this.signal);
      await this.sendFrame(S1812.POLL_WRITE);
      const reply = await this.readReply(ACK_REPLY_LEN);
      if (reply.ok && reply.frame[1] === S1812.WRITE_DONE) return true;
      if (reply.ok && reply.frame[1] === S1812.WRITE_BUSY && this.timing.writePollDelayMs > 0) {
        await sleep(this.timing.writePollDelayMs, this.signal);
      }
    }
    return false;
  }

  // Sends `0x0C` disconnect (`FUN_00490680`) and closes the underlying stream.
  async disconnect(): Promise<void> {
    try {
      await this.sendFrame(S1812.DISCONNECT);
      if (this.timing.disconnectDelayMs > 0) await sleep(this.timing.disconnectDelayMs);
    } catch { /* link already gone */ }
    await this.stream.close().catch(() => {});
  }
}

// Performs `0x17` handshake, then `0x09 00 00` -> `0x02`/`0x04` -> `0x0D` (`0x48` net / `0x40` serial) + `0x0F` -> Master Code LE -> trailing `0x02` (`FUN_0049cb60`).
async function authenticateSession(frame: FrameSession, options: Series1812Options): Promise<BoardInfo> {
  const expectedCode = parseMasterCode(options.masterCode);
  const log = options.onStatus ?? (() => {});
  const isSerial = options.mode === 'serial';
  const authOp = isSerial ? S1812.SERIAL_AUTH : S1812.NETWORK_AUTH;
  const authBlockLen = isSerial ? S1812_AUTH_BLOCK_SERIAL : S1812_AUTH_BLOCK_NETWORK;

  let info: BoardInfo | null = null;
  let lastHandshakeError: Error = new Series1812Error('Handshake failed');
  for (let attempt = 0; attempt < HANDSHAKE_RETRIES; attempt++) {
    try {
      await frame.sendFrame(S1812.HANDSHAKE);
      const reply = await frame.readReply(HANDSHAKE_REPLY_LEN);
      if (reply.ok && reply.frame[HEADER_LEN] !== 0x00) {
        info = parseHandshake1812(reply.frame);
        break;
      }
      lastHandshakeError = reply.nak
        ? new Series1812Error('Handshake received NAK (0x16)')
        : new Series1812Error(`Invalid handshake reply (len=${reply.frame[2]})`);
    } catch (err) {
      if (frame.signal?.aborted || (err instanceof Series1812Error && !err.retryable)) throw err;
      lastHandshakeError = err as Error;
    }
  }
  if (!info) throw lastHandshakeError;
  log(`Board ${info.boardId} fw ${String(info.fwRev).padStart(3, '0')}${info.compatSuffix}`);
  if (info.boardId !== KNOWN_SYSTEM_ID_1812) log(`Warning: system ID ${info.boardId} is not the known ${KNOWN_SYSTEM_ID_1812}; continuing as DoorKing's own software does`);

  let lastAuthError: Error = new Series1812Error('Master code authentication failed');
  for (let attempt = 0; attempt < AUTH_RETRIES; attempt++) {
    try {
      await frame.setAddress(0x0000);
      await frame.exchange(authOp, undefined, ACK_REPLY_LEN, 2);
      const firstBlock = await frame.readBlockWithChecksum(authBlockLen);
      if (!firstBlock) {
        lastAuthError = new Series1812Error('Failed to read initial auth block');
        continue;
      }
      const boardCode = firstBlock[0] | (firstBlock[1] << 8);
      if (boardCode !== expectedCode) {
        throw new Series1812Error('The gate rejected the master code', false);
      }
      await frame.exchange(S1812.SERIAL_AUTH, undefined, ACK_REPLY_LEN, 2);
      return info;
    } catch (err) {
      if (frame.signal?.aborted || (err instanceof Series1812Error && !err.retryable)) throw err;
      lastAuthError = err as Error;
    }
  }
  throw lastAuthError;
}

// Runs `FUN_0049ff10` (all 3 transfers): `0x07` Set Clock FIRST (`reply[1] === 0x0B` within `clockTimeoutMs`, up to 4 tries), then `0x21` finalize.
async function setClockAndFinalize(frame: FrameSession, options: Series1812Options): Promise<void> {
  const log = options.onStatus ?? (() => {});
  const clockBytes = encodeClock1812((options.now ?? (() => new Date()))());
  const op = clockBytes[0];
  const payload = clockBytes.subarray(1);
  let lastError: Error = new Series1812Error('Set Clock failed');

  for (let attempt = 1; attempt <= Math.max(1, frame.timing.clockRetries); attempt++) {
    try {
      const startedAt = Date.now();
      await frame.sendFrame(op, payload);
      // `FUN_0049ff10:107418-107426`: wait with the full frame read timeout so a late 0x0B is consumed, then check < 1001 ms.
      const reply = await frame.readReply(CLOCK_REPLY_LEN, frame.timing.frameTimeoutMs);
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs > frame.timing.clockTimeoutMs) {
        lastError = new Series1812Error(`Set Clock reply exceeded ${frame.timing.clockTimeoutMs} ms`);
        continue;
      }
      if (reply.ok && reply.frame[1] === S1812.CLOCK_ACK) {
        await frame.exchange(S1812.FINALIZE, undefined, ACK_REPLY_LEN, 2);
        log('Clock updated');
        return;
      }
      lastError = new Series1812Error(`Unexpected Set Clock reply opcode ${hex(reply.frame[1])}`);
    } catch (err) {
      if (frame.signal?.aborted || (err instanceof Series1812Error && !err.retryable)) throw err;
      lastError = err as Error;
    }
  }
  throw lastError;
}

// Shared block-transfer loop: error recovery (`[0F,0F,0F]` + `0x09`), 10-block `0x08`/`0x09` rewind, and end-of-transfer rewind.
async function transferBlocks(
  frame: FrameSession,
  params: {
    startOp: number;
    baseAddr: number;
    blockCount: number;
    endRewindBlocks: number;
    label: string;
    log: (line: string) => void;
    transferOne: (blockIndex: number) => Promise<boolean>;
  },
): Promise<void> {
  const { startOp, baseAddr, blockCount, endRewindBlocks, label, log, transferOne } = params;
  const expectedEndAddr = baseAddr + blockCount * DATA1812_BLOCK_SIZE;

  await frame.exchange(startOp, undefined, ACK_REPLY_LEN, 5);
  await frame.setAddress(baseAddr);

  let block = 0;
  let recoveries = 0;
  let rewinds = 0;

  while (true) {
    checkAborted(frame.signal);
    if (block < blockCount) {
      let ok = false;
      try {
        ok = await transferOne(block);
      } catch (err) {
        if (frame.signal?.aborted || (err instanceof Series1812Error && !err.retryable)) throw err;
      }

      if (!ok) {
        recoveries++;
        if (recoveries > frame.timing.blockRetries) {
          throw new Series1812Error(`Failed transferring ${label} block ${block} after ${recoveries} recoveries`);
        }
        await frame.resetSequence();
        await frame.setAddress(baseAddr + block * DATA1812_BLOCK_SIZE);
        continue;
      }

      block++;

      if (block % CHECK_INTERVAL_BLOCKS === 0) {
        const expected = baseAddr + block * DATA1812_BLOCK_SIZE;
        // `FUN_004a15e0:107919-107943`: sends `0x09 <expected>` then verifies via `0x08`; on mismatch rewinds 10 blocks and re-seeks.
        await frame.setAddress(expected);
        const actual = await frame.queryAddress();
        if (actual !== expected) {
          rewinds++;
          if (rewinds > MAX_REWINDS) {
            throw new Series1812Error(`Address mismatch during ${label} (expected ${hex(expected)}, got ${hex(actual)})`);
          }
          block = Math.max(0, block - CHECK_INTERVAL_BLOCKS);
          log(`Address mismatch during ${label}; rewinding to block ${block}`);
          await frame.setAddress(baseAddr + block * DATA1812_BLOCK_SIZE);
          continue;
        }
      }

      if (block < blockCount) continue;
    }

    const endAddr = await frame.queryAddress();
    if (endAddr === expectedEndAddr) {
      log(`Transferred ${label} (${blockCount * DATA1812_BLOCK_SIZE} bytes)`);
      return;
    }
    rewinds++;
    if (rewinds > MAX_REWINDS) {
      throw new Series1812Error(`End address mismatch on ${label} (expected ${hex(expectedEndAddr)}, got ${hex(endAddr)})`);
    }
    block = Math.max(0, block - endRewindBlocks);
    log(`End address mismatch on ${label}; rewinding ${endRewindBlocks} blocks`);
    await frame.setAddress(baseAddr + block * DATA1812_BLOCK_SIZE);
  }
}

// Opens a session, pre-flushes, authenticates, runs `body`, and always sends `0x0C` disconnect and closes the stream.
async function runSession<T>(
  connect: StreamFactory,
  options: Series1812Options,
  body: (frame: FrameSession, info: BoardInfo) => Promise<T>,
): Promise<T> {
  const t: Series1812Timing = { ...DEFAULT_SERIES1812_TIMING, ...options.timing };
  const log = options.onStatus ?? (() => {});
  checkAborted(options.signal);
  parseMasterCode(options.masterCode);

  let lastError: Error = new Series1812Error('No session attempt was made');
  for (let attempt = 1; attempt <= Math.max(1, t.sessionRetries); attempt++) {
    let frame: FrameSession | null = null;
    try {
      checkAborted(options.signal);
      if (attempt > 1) log(`Retrying (attempt ${attempt} of ${t.sessionRetries})`);
      const stream = await connect();
      frame = new FrameSession(stream, t, options.signal);
      await preFlush(stream, t, log, options.signal);
      const info = await authenticateSession(frame, options);
      const result = await body(frame, info);
      await frame.disconnect();
      return result;
    } catch (err) {
      lastError = err as Error;
      log(`Error: ${lastError.message}`);
      if (frame) await frame.disconnect();
      if (options.signal?.aborted) break;
      const retryable = !(lastError instanceof Series1812Error) || lastError.retryable;
      const status = 'status' in lastError && typeof lastError.status === 'number' ? lastError.status : undefined;
      if (!retryable || (status !== undefined && status !== 502)) break;
    }
  }
  throw lastError;
}

// Runs only the `0x17` handshake and `0x09 00 00` -> `0x02`/`0x04` -> `0x0D` + `0x0F` -> `0x02` auth on an already-open stream.
export async function handshake1812(stream: ByteStream, options: Series1812Options): Promise<BoardInfo> {
  const frame = new FrameSession(stream, { ...DEFAULT_SERIES1812_TIMING, ...options.timing }, options.signal);
  return authenticateSession(frame, options);
}

// Pulls `data1812.bin` (6,144 B via `0x03`) plus the 21-byte `0x19` Troubleshooting tail at `+0x17D4`, then sets clock and finalizes (`0x21`).
export async function pullResidents1812(connect: StreamFactory, options: Series1812Options): Promise<Series1812PullResult> {
  const log = options.onStatus ?? (() => {});
  return runSession(connect, options, async (frame, boardInfo) => {
    const data = new Uint8Array(DATA1812_SIZE);
    await transferBlocks(frame, {
      startOp: S1812.RECEIVE_DATA,
      baseAddr: 0x0000,
      blockCount: DATA1812_BLOCK_COUNT,
      endRewindBlocks: DATA_END_REWIND_BLOCKS,
      label: 'data1812.bin',
      log,
      transferOne: async (blockIndex) => {
        const block = await frame.readBlockWithChecksum(DATA1812_BLOCK_SIZE);
        if (!block) return false;
        data.set(block, blockIndex * DATA1812_BLOCK_SIZE);
        return true;
      },
    });
    const tailReply = await frame.exchange(S1812.TROUBLESHOOTING, undefined, TAIL_REPLY_LEN, 3);
    data.set(tailReply.subarray(HEADER_LEN, HEADER_LEN + TROUBLESHOOTING_SIZE), TROUBLESHOOTING_OFFSET);
    await setClockAndFinalize(frame, options);
    return { data, boardInfo };
  });
}

// Pulls `RCV_OUT.BIN` (6,528 B via `0x06` starting at `0x3300`), verifies end address `0x4C80`, then sets clock and finalizes (`0x21`).
export async function pullTransactions1812(connect: StreamFactory, options: Series1812Options): Promise<Series1812PullResult> {
  const log = options.onStatus ?? (() => {});
  return runSession(connect, options, async (frame, boardInfo) => {
    const data = new Uint8Array(S1812_TX_SIZE);
    await transferBlocks(frame, {
      startOp: S1812.RECEIVE_TX,
      baseAddr: S1812_TX_BASE_ADDR,
      blockCount: S1812_TX_BLOCKS,
      endRewindBlocks: TX_END_REWIND_BLOCKS,
      label: 'RCV_OUT.BIN',
      log,
      transferOne: async (blockIndex) => {
        const block = await frame.readBlockWithChecksum(DATA1812_BLOCK_SIZE);
        if (!block) return false;
        data.set(block, blockIndex * DATA1812_BLOCK_SIZE);
        return true;
      },
    });
    await setClockAndFinalize(frame, options);
    return { data, boardInfo };
  });
}

// Sends `data1812.bin` (6,144 B via `0x05`: per block `0x0E` -> `0x0F` -> `0x01` commit -> `0x12` poll until `0x15`), then sets clock and finalizes (`0x21`).
export async function sendResidents1812(
  connect: StreamFactory,
  image: Uint8Array,
  options: Series1812Options,
): Promise<Series1812SendResult> {
  if (image.length !== DATA1812_SIZE) {
    throw new Series1812Error(`A send needs a ${DATA1812_SIZE}-byte data1812.bin image (got ${image.length})`, false);
  }
  const log = options.onStatus ?? (() => {});
  return runSession(connect, options, async (frame, boardInfo) => {
    await transferBlocks(frame, {
      startOp: S1812.SEND_DATA,
      baseAddr: 0x0000,
      blockCount: DATA1812_BLOCK_COUNT,
      endRewindBlocks: DATA_END_REWIND_BLOCKS,
      label: 'data1812.bin',
      log,
      transferOne: (blockIndex) =>
        frame.writeBlockWithCommit(image.subarray(blockIndex * DATA1812_BLOCK_SIZE, (blockIndex + 1) * DATA1812_BLOCK_SIZE)),
    });
    await setClockAndFinalize(frame, options);
    return { outcome: 'sent', boardInfo };
  });
}
