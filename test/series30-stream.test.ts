// Series-30 raw byte-stream protocol against an in-memory simulated board.

import test from 'node:test';
import assert from 'node:assert/strict';
import { must } from './helpers/assert.ts';
import {
  S30,
  S30_IMAGE_SIZE,
  S30_TRANSACTIONS_SIZE,
  Series30Error,
  encodeClock,
  getRelayCodes,
  masterCodeBytes,
  packRelays,
  pullResidentsImage,
  pullTransactionsImage,
  relayCommand,
  sendResidentsImage,
  setRelayCodes,
  unpackRelays,
  type ByteStream,
  type Series30Timing,
} from '@rouing/doorking-protocol/series30';
import { SERIAL_BRIDGE_TIMING } from '../src/transports/bridge-stream.ts';

const FAST: Partial<Series30Timing> = {
  preFlushMs: 1,
  handshakeMs: 1,
  commMs: 1,
  retryTimeoutMs: 20,
  idleTimeoutMs: 20,
  relayPreFlushMs: 1,
  relaySetDelayMs: 1,
  relayResponseMs: 20,
  sendWireMs: 1,
  abortDelayMs: 1,
  sessionRetries: 3,
};

const pattern = (size: number, seed: number): Uint8Array =>
  Uint8Array.from({ length: size }, (_, i) => (i * 31 + seed * 7 + (i >> 8)) & 0xff);
const sendPattern = (seed: number): Uint8Array => {
  const buf = pattern(S30_IMAGE_SIZE, seed);
  buf.fill(0xff, 0xc00, 0xf80);
  return buf;
};
const u32 = (bytes: Uint8Array, at: number): number =>
  (must(bytes[at]) |
    (must(bytes[at + 1]) << 8) |
    (must(bytes[at + 2]) << 16) |
    (must(bytes[at + 3]) << 24)) >>>
  0;

/** A Series-30 board: answers each host write per the DoorKing32 wire protocol and records everything. */
class SimBoard {
  protocol = 0x50;
  masterCode = '1234';
  firmware = 0x31;
  memoryEnd = 0xf80 + 20 * 3000;
  stamp1 = 0;
  stamp2 = 0;
  image = pattern(S30_IMAGE_SIZE, 1);
  transactions = pattern(S30_TRANSACTIONS_SIZE, 2);
  relays = '0'.repeat(19);
  /** Send 'E' once this many 'D' payload bytes arrived (once). */
  abortSendAt: number | null = null;
  /** Take the whole 'D' payload but stay silent instead of the final 'X' (once). */
  dropFinalX = false;
  /** Never answer the wake-up 'X'. */
  silent = false;
  /** Answer the final 'X' (or finalReply) this long after the last payload byte. */
  finalDelayMs = 0;
  /** Instead of the final 'X', answer these bytes (once). */
  finalReply: number[] | null = null;
  /** Hand out at most this many bytes per read (a slow RS-232 link). */
  readLimit = Infinity;
  /** With abortSendAt, prefix the 'E' with these bytes (E not first in the chunk). */
  abortPrefix: number[] = [];
  /** Answer 'G' with one byte instead of nine (no board info); the 'A' reply then echoes the master code. */
  noBoardInfo = false;
  /** Report the stamps of header piece 0 as soon as it arrives, even when the send is aborted later. */
  takesHeaderStamps = false;
  connects = 0;
  /** Every byte the host wrote, per connection. */
  wire: number[][] = [];
  clock: number[] = [];
  received: Uint8Array | null = null;

  connect = async (): Promise<ByteStream> => {
    this.connects++;
    const log: number[] = [];
    this.wire.push(log);
    let inbox: number[] = [];
    let inboxHead = 0;
    let mode:
      | { kind: 'idle' }
      | { kind: 'collect'; cmd: number; need: number; got: number[] }
      | { kind: 'recv'; got: number } = { kind: 'idle' };
    let payload = new Uint8Array(S30_IMAGE_SIZE);
    const push = (...bytes: number[]) => {
      for (const byte of bytes) inbox.push(byte);
    };
    const onByte = (byte: number) => {
      if (mode.kind === 'collect') {
        mode.got.push(byte);
        if (mode.got.length < mode.need) return;
        const { cmd, got } = mode;
        mode = { kind: 'idle' };
        if (cmd === S30.I) push(S30.X);
        else if (cmd === S30.F) {
          this.clock = got;
          push(S30.X);
        } else {
          this.relays = unpackRelays(Uint8Array.from(got));
          push(S30.O);
        }
        return;
      }
      if (mode.kind === 'recv') {
        payload[mode.got++] = byte;
        if (this.takesHeaderStamps && mode.got === 0x1d) {
          this.stamp1 = u32(payload, 0x15);
          this.stamp2 = u32(payload, 0x19);
        }
        if (this.abortSendAt !== null && mode.got === this.abortSendAt) {
          this.abortSendAt = null;
          push(...this.abortPrefix, S30.E);
        }
        if (mode.got < S30_IMAGE_SIZE) return;
        mode = { kind: 'idle' };
        this.received = payload;
        this.stamp1 = u32(payload, 0x15);
        this.stamp2 = u32(payload, 0x19);
        const reply = this.finalReply ?? [S30.X];
        this.finalReply = null;
        if (this.dropFinalX) this.dropFinalX = false;
        else if (this.finalDelayMs) setTimeout(() => push(...reply), this.finalDelayMs);
        else push(...reply);
        return;
      }
      switch (byte) {
        case S30.X:
          if (!this.silent) push(S30.X);
          break;
        case S30.G: {
          if (this.noBoardInfo) {
            push(this.protocol);
            break;
          }
          const g = new Uint8Array(9);
          g[0] = this.protocol;
          new DataView(g.buffer).setUint32(1, this.stamp1, true);
          new DataView(g.buffer).setUint32(5, this.stamp2, true);
          push(...g);
          break;
        }
        case S30.I:
          mode = { kind: 'collect', cmd: S30.I, need: 4, got: [] };
          break;
        case S30.A: {
          const echoesCode = this.noBoardInfo || this.protocol < 0x50;
          const ok = echoesCode
            ? [...masterCodeBytes(this.masterCode)]
            : [S30.A, S30.A, S30.A, S30.A];
          const sentCode = this.lastCode;
          const head = echoesCode || sentCode === this.masterCode ? ok : [9, 9, 9, 9];
          push(
            ...head,
            (this.memoryEnd >> 16) & 0xff,
            (this.memoryEnd >> 8) & 0xff,
            this.memoryEnd & 0xff,
            0,
            0,
            0,
            0,
            this.firmware,
          );
          break;
        }
        case S30.F:
          mode = { kind: 'collect', cmd: S30.F, need: 6, got: [] };
          break;
        case S30.B:
          for (const byte of this.image) inbox.push(byte);
          break;
        case S30.C:
          for (const byte of this.transactions) inbox.push(byte);
          break;
        case S30.D:
          payload = new Uint8Array(S30_IMAGE_SIZE);
          mode = { kind: 'recv', got: 0 };
          break;
        case S30.K:
          push(...packRelays(this.relays));
          break;
        case S30.M:
        case S30.P:
        case S30.R:
        case S30.T:
          mode = { kind: 'collect', cmd: byte, need: 3, got: [] };
          break;
        case S30.Y:
          push(S30.Z);
          break;
        default:
          break;
      }
    };
    return {
      read: async (count, ms) => {
        if (inboxHead >= inbox.length && ms > 0)
          await new Promise((resolve) => {
            setTimeout(resolve, ms);
          });
        const avail = inbox.length - inboxHead;
        const take = Math.min(avail, count, this.readLimit);
        const out = new Uint8Array(take);
        for (let i = 0; i < take; i++) out[i] = must(inbox[inboxHead + i]);
        inboxHead += take;
        if (inboxHead >= inbox.length) {
          inbox = [];
          inboxHead = 0;
        }
        await Promise.resolve();
        return out;
      },
      write: async (data) => {
        log.push(...data);
        if (data[0] === S30.I && data.length === 5) this.lastCode = [...data.subarray(1)].join('');
        for (const byte of data) onByte(byte);
      },
      async drain() {
        inbox = [];
        inboxHead = 0;
      },
      async close() {},
    };
  };

  lastCode = '';
}

/** The command letters the host sent outside bulk payloads (handshake/command trace). */
const commands = (bytes: number[]): string =>
  bytes
    .filter((b) => b >= 0x41 && b <= 0x5a)
    .map((b) => String.fromCharCode(b))
    .join('');

test('encodeClock: minute, 12-hour BCD with 0x80 / PM 0x20 / tens 0x10 flags, day, month, weekday (Sunday 1), year', () => {
  assert.deepEqual(
    [...encodeClock(new Date(2026, 11, 6, 0, 5))],
    [0x05, 0x92, 0x06, 0x12, 1, 0x26],
  );
  assert.equal(encodeClock(new Date(2026, 0, 1, 12, 0))[1], 0xb2);
  assert.equal(encodeClock(new Date(2026, 0, 1, 21, 7))[1], 0xa9);
  assert.equal(encodeClock(new Date(2026, 0, 1, 10, 59))[1], 0x90);
  assert.deepEqual(
    [...encodeClock(new Date(2025, 8, 30, 23, 45))],
    [0x45, 0xb1, 0x30, 0x09, 3, 0x25],
  );
});

test('relay packing: relays 0-2 in byte 2 bits 0x20-0x80, 3-10 in byte 1, 11-18 in byte 0; M/P/R/T commands', () => {
  const only = (relay: number) => [...packRelays('0'.repeat(relay) + '1' + '0'.repeat(18 - relay))];
  assert.deepEqual(only(0), [0, 0, 0x20]);
  assert.deepEqual(only(2), [0, 0, 0x80]);
  assert.deepEqual(only(3), [0, 0x01, 0]);
  assert.deepEqual(only(10), [0, 0x80, 0]);
  assert.deepEqual(only(11), [0x01, 0, 0]);
  assert.deepEqual(only(18), [0x80, 0, 0]);
  const codes = '1010011001110001011';
  assert.equal(unpackRelays(packRelays(codes)), codes);
  assert.equal(unpackRelays(Uint8Array.of(0x1f, 0, 0xff)), '111' + '0'.repeat(8) + '11111000');
  const base = '0'.repeat(19);
  const set = (relay: number) => base.slice(0, relay) + '1' + base.slice(relay + 1);
  assert.equal(relayCommand(base, base), S30.M);
  assert.equal(relayCommand(base, set(1)), S30.M);
  assert.equal(relayCommand(base, set(3)), S30.R);
  assert.equal(relayCommand(base, set(11)), S30.P);
  assert.equal(relayCommand(base, set(4).slice(0, 12) + '1' + base.slice(13)), S30.T);
  assert.deepEqual([...masterCodeBytes('0907')], [0, 9, 0, 7]);
  assert.throws(() => masterCodeBytes('12a4'), Series30Error);
});

test("pull residents: pre-flush, X/G board info, I + binary master code, X/A config 'AAAA', F clock, B image, X", async () => {
  const board = new SimBoard();
  const lines: string[] = [];
  const image = await pullResidentsImage(board.connect, {
    masterCode: '1234',
    timing: FAST,
    onStatus: (l) => lines.push(l),
    now: () => new Date(2026, 11, 6, 13, 30),
  });
  assert.deepEqual(image, board.image);
  assert.equal(board.connects, 1);
  const wire = must(board.wire[0]);
  assert.deepEqual(wire.slice(0, 7), [S30.X, S30.G, S30.I, 1, 2, 3, 4]);
  assert.deepEqual(wire.slice(7), [
    S30.X,
    S30.A,
    S30.F,
    0x30,
    0xa1,
    0x06,
    0x12,
    1,
    0x26,
    S30.B,
    S30.X,
  ]);
  assert.deepEqual(board.clock, [0x30, 0xa1, 0x06, 0x12, 1, 0x26]);
  assert.ok(lines.some((l) => l.startsWith('Board 0x50')));
});

test("pull residents on a pre-0x50 board: no 'I'; the 'A' reply echoes the master code digits", async () => {
  const board = new SimBoard();
  board.protocol = 0x45;
  await pullResidentsImage(board.connect, { masterCode: '1234', timing: FAST });
  const wire = must(board.wire[0]);
  assert.deepEqual(wire.slice(0, 5), [S30.X, S30.G, S30.X, S30.A, S30.F]);
  assert.deepEqual(wire.slice(11), [S30.B, S30.X]);
  board.masterCode = '4321';
  await assert.rejects(
    pullResidentsImage(board.connect, { masterCode: '1234', timing: FAST }),
    /rejected the master code/,
  );
});

test("a wrong master code or an incompatible board is not retried, and the host aborts with 'E'", async () => {
  const board = new SimBoard();
  await assert.rejects(
    pullResidentsImage(board.connect, { masterCode: '9999', timing: FAST }),
    (err: Series30Error) => err.retryable === false && /rejected the master code/.test(err.message),
  );
  assert.equal(board.connects, 1);
  assert.equal(must(board.wire[0]).at(-1), S30.E);
  const old = new SimBoard();
  old.firmware = 0x10;
  await assert.rejects(
    pullResidentsImage(old.connect, { masterCode: '1234', timing: FAST }),
    /not compatible \(firmware 0x10/,
  );
  assert.equal(old.connects, 1);
  const small = new SimBoard();
  await assert.rejects(
    pullResidentsImage(small.connect, { masterCode: '1234', timing: FAST, expectedCapacity: 1000 }),
    /3000 directory entries, expected 1000/,
  );
});

test('a board that never answers the wake-up is retried sessionRetries times, each ending with E', async () => {
  const board = new SimBoard();
  board.silent = true;
  await assert.rejects(
    pullTransactionsImage(board.connect, { masterCode: '1234', timing: FAST }),
    /did not answer the wake-up X/,
  );
  assert.equal(board.connects, 3);
  for (const wire of board.wire) assert.equal(wire.at(-1), S30.E);
});

test("pull transactions: 'C' returns the 100,006-byte TMP.BIN, then 'X'", async () => {
  const board = new SimBoard();
  const data = await pullTransactionsImage(board.connect, { masterCode: '1234', timing: FAST });
  assert.deepEqual(data, board.transactions);
  assert.equal(commands(must(board.wire[0])).slice(-2), 'CX');
});

test("send residents: 'D', header with stamps at 0x15/0x19, 0xFF piece 3 (firmware < 0x32), names, 0xFF pad, phone, cards; final X", async () => {
  const board = new SimBoard();
  const image = sendPattern(5);
  const result = await sendResidentsImage(board.connect, image, {
    masterCode: '1234',
    timing: FAST,
    stamp1: 0x11223344,
    now: () => new Date(1_800_000_000_000),
  });
  assert.deepEqual(result, {
    outcome: 'sent',
    stamp1: 0x11223344,
    stamp2: 1_800_000_000,
    firmware: 0x31,
  });
  const got = must(board.received);
  assert.equal(u32(got, 0x15), 0x11223344);
  assert.equal(u32(got, 0x19), 1_800_000_000);
  assert.deepEqual(got.subarray(0, 0x15), image.subarray(0, 0x15));
  assert.deepEqual(got.subarray(0x1d, 0xc00), image.subarray(0x1d, 0xc00));
  assert.ok(got.subarray(0xc00, 0xf80).every((b) => b === 0xff));
  assert.deepEqual(got.subarray(0xf80, 64000), image.subarray(0xf80, 64000));
  assert.ok(got.subarray(64000, 64000 + 0x1380).every((b) => b === 0xff));
  assert.deepEqual(got.subarray(64000 + 0x1380), image.subarray(64000 + 0x1380));
  // FUN_004cc2b0: the board's final 'X' ends the session; the host sends nothing after the last cards byte.
  const w0 = must(board.wire[0]);
  assert.equal(w0[w0.length - 1 - S30_IMAGE_SIZE], S30.D);
  assert.deepEqual(w0.slice(-4), [...image.subarray(S30_IMAGE_SIZE - 4)]);
  await assert.rejects(
    sendResidentsImage(board.connect, pattern(S30_IMAGE_SIZE, 5), {
      masterCode: '1234',
      timing: FAST,
    }),
    (err: unknown) => err instanceof Series30Error && err.code === 'UNSUPPORTED_FIRMWARE_TAIL',
  );
});

test('send residents on firmware 0x32 includes image 0xC00-0xF80 in header piece 3', async () => {
  const board = new SimBoard();
  board.firmware = 0x32;
  const image = pattern(S30_IMAGE_SIZE, 6);
  await sendResidentsImage(board.connect, image, { masterCode: '1234', timing: FAST });
  assert.deepEqual(must(board.received).subarray(0xc00, 0xf80), image.subarray(0xc00, 0xf80));
});

test("an 'E' from the board mid-send fails the attempt (host sends 'E') and the retry sends everything again", async () => {
  const board = new SimBoard();
  board.abortSendAt = 0xf80 + 5 * 0x400;
  const image = sendPattern(7);
  const lines: string[] = [];
  const result = await sendResidentsImage(board.connect, image, {
    masterCode: '1234',
    timing: FAST,
    onStatus: (l) => lines.push(l),
  });
  assert.equal(result.outcome, 'sent');
  assert.equal(board.connects, 2);
  assert.equal(must(board.wire[0]).at(-1), S30.E);
  assert.ok(lines.some((l) => /aborted the send \(E\) during names/.test(l)));
  assert.deepEqual(must(board.received).subarray(0xf80, 64000), image.subarray(0xf80, 64000));
});

test("a retry after a full transmission whose stamps the board reports sends 'H' instead of resending", async () => {
  const board = new SimBoard();
  board.dropFinalX = true;
  const image = sendPattern(8);
  // A fixed clock: the 'F' clock bytes are on the wire, and minute 44 is BCD 0x44, the byte of 'D'.
  const result = await sendResidentsImage(board.connect, image, {
    masterCode: '1234',
    timing: { ...FAST, retryTimeoutMs: 1 },
    stamp1: 1234567,
    now: sendNow,
  });
  assert.equal(result.outcome, 'resumed');
  assert.equal(result.stamp1, 1234567);
  assert.equal(board.connects, 2);
  const second = must(board.wire[1]);
  assert.ok(second.includes(S30.H));
  assert.ok(!second.includes(S30.D));
  assert.equal(second.length < 64, true);
  assert.equal(second.at(-1), S30.H, "no trailing 'X' after 'H'");
});

test("relays: no handshake or master code; 'K' reads 3 bytes, set sends the M/P/R/T letter then 3 packed bytes and expects 'O'", async () => {
  const board = new SimBoard();
  board.relays = '1' + '0'.repeat(18);
  assert.equal(await getRelayCodes(board.connect, { timing: FAST }), board.relays);
  assert.deepEqual(board.wire[0], [S30.K], "GetRelays closes without a trailing 'X'");
  const wanted = '1' + '0'.repeat(10) + '1' + '0'.repeat(7);
  const { command, codes } = await setRelayCodes(board.connect, board.relays, wanted, {
    timing: FAST,
  });
  assert.equal(command, 'P');
  assert.equal(codes, wanted);
  assert.deepEqual(
    board.wire[1],
    [S30.P, 0x01, 0x00, 0x20],
    "SetRelays closes without a trailing 'X'",
  );
  assert.equal(board.relays, wanted);
  const unknown = await setRelayCodes(board.connect, wanted, '2' + wanted.slice(1), {
    timing: FAST,
  });
  assert.equal(unknown.codes[0], '0');
  assert.equal(unknown.command, 'M');
});

test("relays: a reply other than 'O' is refused and the link is closed without a trailing 'E' or 'X'", async () => {
  const board = new SimBoard();
  const connect = async (): Promise<ByteStream> => {
    const stream = await board.connect();
    return {
      ...stream,
      read: async (count, ms) => {
        const r = await stream.read(count, ms);
        return r.length ? Uint8Array.of(0x3f) : r;
      },
    };
  };
  let closed = 0;
  const counted = async (): Promise<ByteStream> => {
    const stream = await connect();
    return {
      ...stream,
      close: async () => {
        closed++;
      },
    };
  };
  await assert.rejects(
    setRelayCodes(counted, '0'.repeat(19), '1'.repeat(19), { timing: FAST }),
    /Unrecognized relay response 0x3f/,
  );
  assert.deepEqual(board.wire[0], [S30.T, 0xff, 0xff, 0xe0]);
  assert.equal(closed, 1);
});

test("send: an 'E' anywhere in the board's mid-send chunk aborts the attempt", async () => {
  const board = new SimBoard();
  board.abortSendAt = 0xf80 + 3 * 0x400;
  board.abortPrefix = [0x00, 0x11];
  const lines: string[] = [];
  const result = await sendResidentsImage(board.connect, sendPattern(9), {
    masterCode: '1234',
    timing: FAST,
    onStatus: (l) => lines.push(l),
  });
  assert.equal(result.outcome, 'sent');
  assert.equal(board.connects, 2);
  assert.ok(lines.some((l) => /aborted the send \(E\) during names/.test(l)));
});

test("send: DoorKing32's 22-byte status frame (0x16 at offset 16) completes the send like the final 'X'", async () => {
  const board = new SimBoard();
  const frame = Array.from({ length: 22 }, (_, i) => (i === 16 ? 0x16 : 0x30 + i));
  board.finalReply = frame;
  const result = await sendResidentsImage(board.connect, sendPattern(10), {
    masterCode: '1234',
    timing: FAST,
  });
  assert.equal(result.outcome, 'sent');
  assert.equal(board.connects, 1);
  assert.notEqual(must(board.wire[0]).at(-1), S30.X);
});

test("send: an 'E' instead of the final 'X' fails the attempt at once", async () => {
  const board = new SimBoard();
  board.finalReply = [S30.E];
  const lines: string[] = [];
  const timing = { ...FAST, retryTimeoutMs: 5_000, sessionRetries: 1 };
  const started = Date.now();
  await assert.rejects(
    sendResidentsImage(board.connect, sendPattern(11), {
      masterCode: '1234',
      timing,
      onStatus: (l) => lines.push(l),
    }),
    /reported an error \(E\) after the send/,
  );
  assert.ok(Date.now() - started < 4_000);
});

test("send: the final 'X' wait is at least retryTimeoutMs even when the expected wire time has already passed", async () => {
  const board = new SimBoard();
  board.finalDelayMs = 150;
  const result = await sendResidentsImage(board.connect, sendPattern(12), {
    masterCode: '1234',
    timing: { ...FAST, retryTimeoutMs: 400, sessionRetries: 1 },
  });
  assert.equal(result.outcome, 'sent');
});

test('handshake replies fragmented to one byte per read are collected by wall clock, not a read count', async () => {
  const board = new SimBoard();
  board.readLimit = 1;
  // 5 reads of 50 ms would cover only 5 of the 12 'A' bytes; the reply is collected until the 200 ms deadline.
  const data = await pullTransactionsImage(board.connect, {
    masterCode: '1234',
    timing: { ...FAST, handshakeMs: 50, retryTimeoutMs: 200, idleTimeoutMs: 200 },
  });
  assert.deepEqual(data, board.transactions);
  assert.equal(board.connects, 1);
});

test('firmwareRange: the family range is enforced inclusively, the default stays 0x1f-0x32, and a refusal is not retried', async () => {
  const pull = (firmware: number, firmwareRange?: readonly [number, number]) => {
    const board = new SimBoard();
    board.firmware = firmware;
    return {
      board,
      run: pullResidentsImage(board.connect, {
        masterCode: '1234',
        timing: FAST,
        ...(firmwareRange ? { firmwareRange } : {}),
      }),
    };
  };
  for (const firmware of [0x15, 0x1e])
    assert.deepEqual(await pull(firmware, [0x15, 0x1e]).run, new SimBoard().image);
  for (const firmware of [0x14, 0x1f]) {
    const { board, run } = pull(firmware, [0x15, 0x1e]);
    await assert.rejects(
      run,
      (err: Series30Error) =>
        err.retryable === false &&
        err.message ===
          `The board in the field is not compatible (firmware 0x${firmware.toString(16)}; this gate needs 0x15-0x1e)`,
    );
    assert.equal(board.connects, 1);
  }
  await assert.rejects(
    pull(0x1e).run,
    (err: Series30Error) =>
      err.message ===
      'The board in the field is not compatible (firmware 0x1e; this gate needs 0x1f-0x32)',
  );
});

const STAMPED = { stamp1: 1_700_000_000, stamp2: 1_700_000_500 };
const sendNow = () => new Date(2026, 11, 6, 13, 30);
const stampedBoard = (stamp1: number, stamp2: number): SimBoard => {
  const board = new SimBoard();
  board.stamp1 = stamp1;
  board.stamp2 = stamp2;
  return board;
};

test('expectedStamps: a board that still reports the expected stamps is sent to', async () => {
  const board = stampedBoard(STAMPED.stamp1, STAMPED.stamp2);
  const result = await sendResidentsImage(board.connect, sendPattern(13), {
    masterCode: '1234',
    timing: FAST,
    expectedStamps: STAMPED,
  });
  assert.equal(result.outcome, 'sent');
  assert.equal(board.connects, 1);
  assert.ok(board.received);
});

test("expectedStamps: either stamp differing refuses with BOARD_CHANGED_OUT_OF_BAND, not retried, no 'D' on the wire", async () => {
  for (const [stamp1, stamp2] of [
    [STAMPED.stamp1, STAMPED.stamp2 + 1],
    [STAMPED.stamp1 + 1, STAMPED.stamp2],
  ] as const) {
    const board = stampedBoard(stamp1, stamp2);
    await assert.rejects(
      sendResidentsImage(board.connect, sendPattern(14), {
        masterCode: '1234',
        timing: FAST,
        now: sendNow,
        expectedStamps: STAMPED,
      }),
      (err: Series30Error) =>
        err instanceof Series30Error &&
        err.code === 'BOARD_CHANGED_OUT_OF_BAND' &&
        err.retryable === false &&
        err.message ===
          'This system was programmed from another PC since the last pull. Pull residents first, or send again and choose to overwrite.',
    );
    assert.equal(board.connects, 1);
    assert.equal(board.received, null);
    // The whole handshake, clock set included, ran; then only the abort 'E'.
    assert.deepEqual(board.wire[0], [
      S30.X,
      S30.G,
      S30.I,
      1,
      2,
      3,
      4,
      S30.X,
      S30.A,
      S30.F,
      0x30,
      0xa1,
      0x06,
      0x12,
      1,
      0x26,
      S30.E,
    ]);
    assert.deepEqual([board.stamp1, board.stamp2], [stamp1, stamp2]);
  }
});

test('expectedStamps: no check when null or absent, when the board stamps are blank, or when the board gives no board info', async () => {
  const cases: Array<{
    name: string;
    board: SimBoard;
    expectedStamps?: { stamp1: number; stamp2: number } | null;
  }> = [
    { name: 'null', board: stampedBoard(1, 2), expectedStamps: null },
    { name: 'absent', board: stampedBoard(1, 2) },
    { name: 'blank 0/0', board: stampedBoard(0, 0), expectedStamps: STAMPED },
    {
      name: 'blank 0xFFFFFFFF',
      board: stampedBoard(0xffffffff, 0xffffffff),
      expectedStamps: STAMPED,
    },
  ];
  const noInfo = stampedBoard(1, 2);
  noInfo.noBoardInfo = true;
  cases.push({ name: 'no board info', board: noInfo, expectedStamps: STAMPED });
  for (const { name, board, expectedStamps } of cases) {
    const result = await sendResidentsImage(board.connect, sendPattern(15), {
      masterCode: '1234',
      timing: FAST,
      ...(expectedStamps !== undefined ? { expectedStamps } : {}),
    });
    assert.equal(result.outcome, 'sent', name);
    assert.equal(board.connects, 1, name);
  }
  assert.ok(
    !commands(must(noInfo.wire[0]).slice(0, 4)).includes('I'),
    'the no-board-info board took no master code by I',
  );
});

test("expectedStamps: the resume case still sends 'H' though the board now reports this send's stamps", async () => {
  const board = stampedBoard(STAMPED.stamp1, STAMPED.stamp2);
  board.dropFinalX = true;
  const result = await sendResidentsImage(board.connect, sendPattern(16), {
    masterCode: '1234',
    timing: { ...FAST, retryTimeoutMs: 1 },
    stamp1: 1234567,
    now: sendNow,
    expectedStamps: STAMPED,
  });
  assert.equal(result.outcome, 'resumed');
  assert.equal(board.connects, 2);
  assert.notEqual(board.stamp2, STAMPED.stamp2);
  assert.equal(must(board.wire[1]).at(-1), S30.H);
  assert.ok(!must(board.wire[1]).includes(S30.D));
});

test('expectedStamps: after an attempt aborted past header piece 0, the retry sends though the board reports the new stamps', async () => {
  const board = stampedBoard(STAMPED.stamp1, STAMPED.stamp2);
  board.takesHeaderStamps = true;
  board.abortSendAt = 0xf80 + 2 * 0x400;
  const image = sendPattern(17);
  const result = await sendResidentsImage(board.connect, image, {
    masterCode: '1234',
    timing: FAST,
    stamp1: 1234567,
    expectedStamps: STAMPED,
  });
  assert.equal(result.outcome, 'sent');
  assert.equal(board.connects, 2);
  assert.equal(must(board.wire[0]).at(-1), S30.E);
  const w1 = must(board.wire[1]);
  assert.equal(w1[w1.length - 1 - S30_IMAGE_SIZE], S30.D);
  assert.deepEqual(must(board.received).subarray(0xf80, 64000), image.subarray(0xf80, 64000));
  assert.equal(board.stamp1, 1234567);
});

test('onBodyStart (UD-B9): fires once on first body write, not on stamp mismatch or wire callers without it', async () => {
  const board = stampedBoard(STAMPED.stamp1, STAMPED.stamp2);
  board.takesHeaderStamps = true;
  board.abortSendAt = 0xf80 + 2 * 0x400;
  let calls = 0;
  await sendResidentsImage(board.connect, sendPattern(18), {
    masterCode: '1234',
    timing: FAST,
    expectedStamps: STAMPED,
    onBodyStart: () => {
      calls++;
    },
  });
  assert.equal(calls, 1);

  // Stamp mismatch aborts before 'D', so onBodyStart does not fire.
  const mismatchBoard = stampedBoard(STAMPED.stamp1, STAMPED.stamp2 + 1);
  let mismatchCalls = 0;
  await assert.rejects(
    sendResidentsImage(mismatchBoard.connect, sendPattern(19), {
      masterCode: '1234',
      timing: FAST,
      expectedStamps: STAMPED,
      onBodyStart: () => {
        mismatchCalls++;
      },
    }),
  );
  assert.equal(mismatchCalls, 0);

  // Wire callers omitting onBodyStart work unchanged.
  const wireBoard = stampedBoard(STAMPED.stamp1, STAMPED.stamp2);
  const wireRes = await sendResidentsImage(wireBoard.connect, sendPattern(20), {
    masterCode: '1234',
    timing: FAST,
    expectedStamps: STAMPED,
  });
  assert.equal(wireRes.outcome, 'sent');
});

test('SimBoard over simulated slow half-duplex link (scaled 250 ms RTT, echo loss, 1920 B/s) passes with SERIAL_BRIDGE_TIMING', async () => {
  // Verify exact TC-1 SERIAL_BRIDGE_TIMING budgets for a 250 ms RTT / 1920 B/s LoRa link.
  assert.equal(SERIAL_BRIDGE_TIMING.preFlushMs, 1500);
  assert.equal(SERIAL_BRIDGE_TIMING.handshakeMs, 400);
  assert.equal(SERIAL_BRIDGE_TIMING.commMs, 400);
  assert.equal(SERIAL_BRIDGE_TIMING.retryTimeoutMs, 10_000);
  assert.equal(SERIAL_BRIDGE_TIMING.idleTimeoutMs, 20_000);
  assert.equal(SERIAL_BRIDGE_TIMING.relayPreFlushMs, 500);
  assert.equal(SERIAL_BRIDGE_TIMING.relaySetDelayMs, 50);
  assert.equal(SERIAL_BRIDGE_TIMING.relayResponseMs, 30_000);
  assert.equal(SERIAL_BRIDGE_TIMING.sendWireMs, 204_000);
  assert.equal(SERIAL_BRIDGE_TIMING.abortDelayMs, 3000);
  assert.equal(SERIAL_BRIDGE_TIMING.sessionRetries, 3);
  assert.ok(SERIAL_BRIDGE_TIMING.handshakeMs > 250);
  assert.ok(SERIAL_BRIDGE_TIMING.commMs > 250);

  // Scale TC-1 timers and link delays down by 100x so the test exercises the exact
  // half-duplex ratios in real wall-clock time (~150 ms) with zero mock-timer churn.
  const SCALE = 100;
  const SCALED_TIMING: Series30Timing = {
    preFlushMs: Math.max(1, Math.round(SERIAL_BRIDGE_TIMING.preFlushMs / SCALE)),
    handshakeMs: Math.max(1, Math.round(SERIAL_BRIDGE_TIMING.handshakeMs / SCALE)),
    commMs: Math.max(1, Math.round(SERIAL_BRIDGE_TIMING.commMs / SCALE)),
    retryTimeoutMs: Math.max(1, Math.round(SERIAL_BRIDGE_TIMING.retryTimeoutMs / SCALE)),
    idleTimeoutMs: Math.max(1, Math.round(SERIAL_BRIDGE_TIMING.idleTimeoutMs / SCALE)),
    relayPreFlushMs: Math.max(1, Math.round(SERIAL_BRIDGE_TIMING.relayPreFlushMs / SCALE)),
    relaySetDelayMs: Math.max(1, Math.round(SERIAL_BRIDGE_TIMING.relaySetDelayMs / SCALE)),
    relayResponseMs: Math.max(1, Math.round(SERIAL_BRIDGE_TIMING.relayResponseMs / SCALE)),
    sendWireMs: Math.max(1, Math.round(SERIAL_BRIDGE_TIMING.sendWireMs / SCALE)),
    abortDelayMs: Math.max(1, Math.round(SERIAL_BRIDGE_TIMING.abortDelayMs / SCALE)),
    sessionRetries: SERIAL_BRIDGE_TIMING.sessionRetries,
  };

  const board = new SimBoard();
  board.readLimit = 1024;
  const RTT_MS = 2;
  let dropOneWakeEcho = true;
  const sleep = (ms: number) =>
    new Promise<void>((r) => {
      setTimeout(r, ms);
    });

  const slowHalfDuplexConnect = async (): Promise<ByteStream> => {
    const inner = await board.connect();
    let turnPending = false;
    return {
      async write(data: Uint8Array) {
        turnPending = true;
        if (data.length >= 256) await sleep(1);
        await inner.write(data);
        // Simulate losing the very first wake-up 'X' echo on the radio link.
        if (dropOneWakeEcho && data.length === 1 && data[0] === S30.X) {
          dropOneWakeEcho = false;
          await inner.drain(0);
        }
      },
      async read(count: number, timeoutMs: number) {
        if (timeoutMs === 0) return inner.read(count, 0);
        if (turnPending) {
          turnPending = false;
          if (RTT_MS > timeoutMs) return new Uint8Array(0);
          await sleep(RTT_MS);
          return inner.read(count, Math.max(1, timeoutMs - RTT_MS));
        }
        return inner.read(count, timeoutMs);
      },
      async drain(ms: number) {
        await sleep(Math.min(ms, 5));
        return inner.drain(0);
      },
      close: () => inner.close(),
    };
  };

  // 1. Pull residents (handshake with lost echo + 128 KB download).
  const pulled = await pullResidentsImage(slowHalfDuplexConnect, {
    masterCode: '1234',
    timing: SCALED_TIMING,
  });
  assert.equal(Buffer.compare(pulled, board.image), 0);

  // 2. Send residents (handshake + 128 KB upload).
  const nextImage = sendPattern(99);
  const sent = await sendResidentsImage(slowHalfDuplexConnect, nextImage, {
    masterCode: '1234',
    timing: SCALED_TIMING,
  });
  assert.equal(sent.outcome, 'sent');
  assert.equal(
    Buffer.compare(must(board.received).subarray(0xf80, 64000), nextImage.subarray(0xf80, 64000)),
    0,
  );

  // 3. Relays (set + get).
  const wanted = '1' + '0'.repeat(18);
  const setRes = await setRelayCodes(slowHalfDuplexConnect, board.relays, wanted, {
    timing: SCALED_TIMING,
  });
  assert.equal(setRes.codes, wanted);
  const getRes = await getRelayCodes(slowHalfDuplexConnect, { timing: SCALED_TIMING });
  assert.equal(getRes, wanted);
});
