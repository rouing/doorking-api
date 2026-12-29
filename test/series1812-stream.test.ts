import assert from 'node:assert/strict';
import { must } from './helpers/assert.ts';
import test from 'node:test';
import {
  DATA1812_BLOCK_SIZE,
  DATA1812_SIZE,
  TROUBLESHOOTING_OFFSET,
  TROUBLESHOOTING_SIZE,
} from '../src/board-1812.ts';
import {
  S1812,
  S1812_AUTH_BLOCK_NETWORK,
  S1812_AUTH_BLOCK_SERIAL,
  S1812_TX_BASE_ADDR,
  S1812_TX_END_ADDR,
  S1812_TX_SIZE,
  Series1812Error,
  checksum1812,
  encodeClock1812,
  encodeFrame1812,
  handshake1812,
  pullResidents1812,
  pullTransactions1812,
  sendResidents1812,
  series1812VerifyIgnore,
  type Series1812Timing,
} from '@rouing/doorking-protocol/series1812';
import type { ByteStream } from '@rouing/doorking-protocol/series30';

const FAST: Partial<Series1812Timing> = {
  preFlushMs: 1,
  frameTimeoutMs: 50,
  clockTimeoutMs: 50,
  resetDelayMs: 0,
  disconnectDelayMs: 0,
  writePollDelayMs: 0,
  blockRetries: 4,
  clockRetries: 4,
  sessionRetries: 3,
};

interface MockBoardConfig {
  boardAscii?: string;
  masterCode?: number;
  dataImage?: Uint8Array;
  txImage?: Uint8Array;
  tail?: Uint8Array;
  /** Number of `0x14` busy replies before `0x15` done on each `0x12` poll cycle. */
  busyPollsPerBlock?: number;
  onChecksum?: (ctx: { addr: number; opCount: number; lastBlock: Uint8Array }) => number | null;
  onReadBlock?: (ctx: {
    addr: number;
    phase: string;
    opCount: number;
    seq: number;
  }) => 'ok' | 'nak' | 'bad_len';
  onWriteBlock?: (ctx: { addr: number; opCount: number; payload: Uint8Array }) => 'ok' | 'nak';
  onPollWrite?: (ctx: { addr: number; pollInBlock: number; totalPolls: number }) => number;
  onQueryAddr?: (ctx: {
    addr: number;
    mode: 'none' | 'data' | 'tx' | 'send';
    opCount: number;
  }) => number;
  onSetClock?: (ctx: {
    payload: Uint8Array;
    attempt: number;
  }) => number | { replyOp: number; advanceMs?: number };
  onReset?: (ctx: { resetAttempt: number }) => 'ok' | 'timeout' | 'bad_len' | 'stray_byte';
  onAdvanceClock?: (ms: number) => void;
  onReadTimeout?: (timeoutMs: number) => void;
}

interface MockBoardState {
  stream: ByteStream;
  commands: Array<{ op: number; seq: number; payload: Uint8Array }>;
  receivedData: Uint8Array;
  committedBlocks: number;
  resets: number;
  drains: number;
  strayBytesDrained: number;
  closed: boolean;
  disconnected: boolean;
  clockPayloads: Uint8Array[];
  addrSeeks: number[];
  authReadSizes: number[];
}

// Disassembly-faithful DoorKing 1812 board simulator (`DKS1812.exe`: FUN_0049cb60, FUN_00490920, FUN_0049ff10).
function makeMockBoard(cfg: MockBoardConfig = {}): MockBoardState {
  const boardAscii = cfg.boardAscii ?? '1971015AA';
  const masterCode = cfg.masterCode ?? 1234;
  const dataImage = cfg.dataImage
    ? new Uint8Array(cfg.dataImage)
    : new Uint8Array(DATA1812_SIZE).fill(0xff);
  dataImage[0] = masterCode & 0xff;
  dataImage[1] = (masterCode >> 8) & 0xff;
  const txImage = cfg.txImage
    ? new Uint8Array(cfg.txImage)
    : new Uint8Array(S1812_TX_SIZE).fill(0xff);
  const tail = cfg.tail
    ? new Uint8Array(cfg.tail)
    : new Uint8Array(TROUBLESHOOTING_SIZE).fill(0x42);

  const rxQueue: number[] = [];
  const commands: Array<{ op: number; seq: number; payload: Uint8Array }> = [];
  const clockPayloads: Uint8Array[] = [];
  const addrSeeks: number[] = [];
  const authReadSizes: number[] = [];

  let addr = 0;
  let phase: 'handshake' | 'auth_seek' | 'auth_mode' | 'auth_read' | 'auth_trailing' | 'ready' =
    'handshake';
  let authBlockLen = S1812_AUTH_BLOCK_NETWORK;
  let mode: 'none' | 'data' | 'tx' | 'send' = 'none';
  let lastBlock: Uint8Array = new Uint8Array(DATA1812_BLOCK_SIZE);
  let stagedWriteBlock: Uint8Array | null = null;
  let checksumCalls = 0;
  let writeCalls = 0;
  let queryCalls = 0;
  let clockAttempts = 0;
  let readCalls = 0;
  let pollInBlock = 0;
  let totalPolls = 0;
  let clockAccepted = false;

  const state: MockBoardState = {
    stream: null as unknown as ByteStream,
    commands,
    receivedData: new Uint8Array(DATA1812_SIZE),
    committedBlocks: 0,
    resets: 0,
    drains: 0,
    strayBytesDrained: 0,
    closed: false,
    disconnected: false,
    clockPayloads,
    addrSeeks,
    authReadSizes,
  };

  const push = (bytes: number[] | Uint8Array) => {
    for (const b of bytes) rxQueue.push(b);
  };

  const pushFrame = (seq: number, op: number, payload: number[] | Uint8Array = []) => {
    push([seq, op, 3 + payload.length]);
    if (payload.length) push(payload);
  };

  const handleWrite = (data: Uint8Array) => {
    if (data.length === 3 && data[0] === 0x0f && data[1] === 0x0f && data[2] === 0x0f) {
      state.resets++;
      stagedWriteBlock = null;
      const behavior = cfg.onReset ? cfg.onReset({ resetAttempt: state.resets }) : 'ok';
      if (behavior === 'timeout') return;
      if (behavior === 'bad_len') {
        pushFrame(0x0f, S1812.CHECKSUM, [0x00]); // 4 bytes != expected 5
        return;
      }
      const sum = checksum1812(lastBlock);
      pushFrame(0x0f, S1812.CHECKSUM, [(sum >> 8) & 0xff, sum & 0xff]);
      if (behavior === 'stray_byte') push([0xee]);
      return;
    }

    const seq = must(data[0]);
    const op = must(data[1]);
    const totalLen = must(data[2]);
    assert.equal(
      totalLen,
      data.length,
      `Frame length byte ${totalLen} must equal buffer length ${data.length}`,
    );
    const payload = data.subarray(3);
    commands.push({ op, seq, payload: new Uint8Array(payload) });

    if (op === S1812.HANDSHAKE) {
      phase = 'auth_seek';
      const asciiBytes = Array.from(boardAscii, (ch) => ch.charCodeAt(0));
      pushFrame(seq, S1812.HANDSHAKE, asciiBytes);
      return;
    }
    if (op === S1812.SET_ADDR) {
      addr = (must(payload[0]) << 8) | must(payload[1]);
      addrSeeks.push(addr);
      if (phase === 'auth_seek' && addr === 0) phase = 'auth_mode';
      pushFrame(seq, S1812.SET_ADDR);
      return;
    }
    if (op === S1812.NETWORK_AUTH) {
      assert.equal(phase, 'auth_mode', '0x04 network auth must follow 0x09 00 00');
      authBlockLen = S1812_AUTH_BLOCK_NETWORK;
      phase = 'auth_read';
      pushFrame(seq, S1812.NETWORK_AUTH);
      return;
    }
    if (op === S1812.SERIAL_AUTH) {
      if (phase === 'auth_mode') {
        authBlockLen = S1812_AUTH_BLOCK_SERIAL;
        phase = 'auth_read';
        pushFrame(seq, S1812.SERIAL_AUTH);
        return;
      }
      if (phase === 'auth_trailing') {
        phase = 'ready';
        pushFrame(seq, S1812.SERIAL_AUTH);
        return;
      }
      assert.fail(`Unexpected 0x02 in phase ${phase}`);
    }
    if (op === S1812.RECEIVE_DATA) {
      assert.equal(phase, 'ready', '0x03 must occur after trailing 0x02 auth ACK');
      mode = 'data';
      pushFrame(seq, S1812.RECEIVE_DATA);
      return;
    }
    if (op === S1812.RECEIVE_TX) {
      assert.equal(phase, 'ready', '0x06 must occur after trailing 0x02 auth ACK');
      mode = 'tx';
      pushFrame(seq, S1812.RECEIVE_TX);
      return;
    }
    if (op === S1812.SEND_DATA) {
      assert.equal(phase, 'ready', '0x05 must occur after trailing 0x02 auth ACK');
      mode = 'send';
      pushFrame(seq, S1812.SEND_DATA);
      return;
    }
    if (op === S1812.QUERY_ADDR) {
      queryCalls++;
      const reported = cfg.onQueryAddr
        ? cfg.onQueryAddr({ addr, mode, opCount: queryCalls })
        : addr;
      pushFrame(seq, S1812.QUERY_ADDR, [(reported >> 8) & 0xff, reported & 0xff]);
      return;
    }
    if (op === S1812.READ_BLOCK) {
      readCalls++;
      const fault = cfg.onReadBlock
        ? cfg.onReadBlock({ addr, phase, opCount: readCalls, seq })
        : 'ok';
      if (fault === 'nak') {
        pushFrame(seq, S1812.NAK);
        return;
      }
      if (fault === 'bad_len') {
        pushFrame(seq, S1812.READ_BLOCK, [0x01, 0x02]);
        return;
      }
      const len = phase === 'auth_read' ? authBlockLen : DATA1812_BLOCK_SIZE;
      if (phase === 'auth_read') authReadSizes.push(len);
      const src = mode === 'tx' ? txImage : dataImage;
      const offset = mode === 'tx' ? addr - S1812_TX_BASE_ADDR : addr;
      lastBlock = new Uint8Array(src.subarray(offset, offset + len));
      addr += len;
      if (phase === 'auth_read') phase = 'auth_trailing';
      pushFrame(seq, S1812.READ_BLOCK, lastBlock);
      return;
    }
    if (op === S1812.WRITE_BLOCK) {
      assert.equal(payload.length, DATA1812_BLOCK_SIZE);
      writeCalls++;
      const fault = cfg.onWriteBlock
        ? cfg.onWriteBlock({ addr, opCount: writeCalls, payload })
        : 'ok';
      if (fault === 'nak') {
        pushFrame(seq, S1812.NAK);
        return;
      }
      stagedWriteBlock = new Uint8Array(payload);
      lastBlock = stagedWriteBlock;
      pushFrame(seq, S1812.WRITE_BLOCK);
      return;
    }
    if (op === S1812.CHECKSUM) {
      checksumCalls++;
      const override = cfg.onChecksum
        ? cfg.onChecksum({ addr, opCount: checksumCalls, lastBlock })
        : null;
      const sum = override ?? checksum1812(lastBlock);
      pushFrame(seq, S1812.CHECKSUM, [(sum >> 8) & 0xff, sum & 0xff]);
      return;
    }
    if (op === S1812.COMMIT_BLOCK) {
      assert.ok(stagedWriteBlock, '0x01 commit requires a prior 0x0E block');
      state.receivedData.set(stagedWriteBlock, addr);
      addr += DATA1812_BLOCK_SIZE;
      stagedWriteBlock = null;
      pollInBlock = 0;
      state.committedBlocks++;
      pushFrame(seq, S1812.COMMIT_BLOCK);
      return;
    }
    if (op === S1812.POLL_WRITE) {
      pollInBlock++;
      totalPolls++;
      const busyLimit = cfg.busyPollsPerBlock ?? 0;
      const statusOp = cfg.onPollWrite
        ? cfg.onPollWrite({ addr, pollInBlock, totalPolls })
        : pollInBlock <= busyLimit
          ? S1812.WRITE_BUSY
          : S1812.WRITE_DONE;
      pushFrame(seq, statusOp);
      return;
    }
    if (op === S1812.TROUBLESHOOTING) {
      pushFrame(seq, S1812.TROUBLESHOOTING, tail);
      return;
    }
    if (op === S1812.SET_CLOCK) {
      clockAttempts++;
      clockPayloads.push(new Uint8Array([op, ...payload]));
      const outcome = cfg.onSetClock
        ? cfg.onSetClock({ payload, attempt: clockAttempts })
        : S1812.CLOCK_ACK;
      const replyOp = typeof outcome === 'number' ? outcome : outcome.replyOp;
      const advanceMs = typeof outcome === 'number' ? 0 : (outcome.advanceMs ?? 0);
      if (advanceMs > 0) cfg.onAdvanceClock?.(advanceMs);
      if (replyOp === S1812.CLOCK_ACK && advanceMs <= 1000) clockAccepted = true;
      pushFrame(seq, replyOp);
      return;
    }
    if (op === S1812.FINALIZE) {
      assert.equal(
        clockAccepted,
        true,
        '0x21 finalize must only be sent AFTER 0x07 Set Clock gets 0x0B',
      );
      pushFrame(seq, S1812.FINALIZE);
      return;
    }
    if (op === S1812.DISCONNECT) {
      state.disconnected = true;
    }
  };

  state.stream = {
    async read(count: number, timeoutMs: number): Promise<Uint8Array> {
      cfg.onReadTimeout?.(timeoutMs);
      if (rxQueue.length === 0) return new Uint8Array(0);
      const take = Math.min(count, rxQueue.length);
      return Uint8Array.from(rxQueue.splice(0, take));
    },
    async write(data: Uint8Array): Promise<void> {
      handleWrite(data);
    },
    async drain(_durationMs: number): Promise<void> {
      state.drains++;
      state.strayBytesDrained += rxQueue.length;
      rxQueue.length = 0;
    },
    async close(): Promise<void> {
      state.closed = true;
    },
  };

  return state;
}

function makePatternBuffer(length: number, seed: number): Uint8Array {
  const buf = new Uint8Array(length);
  for (let i = 0; i < length; i++) buf[i] = (i * 37 + seed) & 0xff;
  return buf;
}

test('encodeFrame1812 uses [seq, op, payload.length + 3, ...payload] matching FUN_0041dff0', () => {
  assert.deepEqual([...encodeFrame1812(1, S1812.HANDSHAKE)], [0x01, 0x17, 0x03]);
  assert.deepEqual(
    [...encodeFrame1812(2, S1812.SET_ADDR, Uint8Array.of(0x33, 0x00))],
    [0x02, 0x09, 0x05, 0x33, 0x00],
  );
  const block64 = new Uint8Array(64).fill(0xab);
  const frame67 = encodeFrame1812(0xfe, S1812.WRITE_BLOCK, block64);
  assert.equal(frame67.length, 67);
  assert.equal(frame67[0], 0xfe);
  assert.equal(frame67[1], 0x0e);
  assert.equal(frame67[2], 0x43);
});

test('auth follows FUN_0049cb60: 0x17 -> 0x09 00 00 -> 0x04(72B)/0x02(64B) -> 0x0D -> 0x0F -> trailing 0x02 and wire seq starts at 2', async () => {
  const netBoard = makeMockBoard({ boardAscii: '1971012AA', masterCode: 4321 });
  const netInfo = await handshake1812(netBoard.stream, {
    masterCode: '4321',
    mode: 'network',
    timing: FAST,
  });
  assert.deepEqual(netInfo, { boardId: 1971, fwRev: 12, compatSuffix: 'AA' });
  assert.deepEqual(
    netBoard.commands.map((c) => c.op),
    [
      S1812.HANDSHAKE,
      S1812.SET_ADDR,
      S1812.NETWORK_AUTH,
      S1812.READ_BLOCK,
      S1812.CHECKSUM,
      S1812.SERIAL_AUTH,
    ],
  );
  // FUN_0041dff0 writes DAT_00606f8f + 1 (counter starts at 1 -> first wire seq = 2)
  assert.deepEqual(
    netBoard.commands.map((c) => c.seq),
    [2, 3, 4, 5, 6, 7],
  );
  assert.deepEqual(netBoard.authReadSizes, [S1812_AUTH_BLOCK_NETWORK]);

  const serBoard = makeMockBoard({ boardAscii: '1974021AA', masterCode: 7 });
  const serInfo = await handshake1812(serBoard.stream, {
    masterCode: '0007',
    mode: 'serial',
    timing: FAST,
  });
  assert.deepEqual(serInfo, { boardId: 1974, fwRev: 21, compatSuffix: 'AA' });
  assert.deepEqual(
    serBoard.commands.map((c) => c.op),
    [
      S1812.HANDSHAKE,
      S1812.SET_ADDR,
      S1812.SERIAL_AUTH,
      S1812.READ_BLOCK,
      S1812.CHECKSUM,
      S1812.SERIAL_AUTH,
    ],
  );
  assert.deepEqual(serBoard.authReadSizes, [S1812_AUTH_BLOCK_SERIAL]);
});

test('Master Code enforces 4 digits (G3-13) and unknown Board ID / LE mismatch are non-retryable', async () => {
  let connects = 0;
  for (const bad of ['123', '12345', 'abcd', '']) {
    await assert.rejects(
      pullResidents1812(
        async () => {
          connects++;
          return makeMockBoard().stream;
        },
        { masterCode: bad, timing: FAST },
      ),
      (err: unknown) =>
        err instanceof Series1812Error && !err.retryable && /4 digits/i.test(err.message),
    );
  }
  assert.equal(connects, 0);

  await assert.rejects(
    pullResidents1812(
      async () => {
        connects++;
        return makeMockBoard({ boardAscii: '1999001XX' }).stream;
      },
      { masterCode: '1234', timing: FAST },
    ),
    (err: unknown) =>
      err instanceof Series1812Error &&
      !err.retryable &&
      /compatibility code "XX"/.test(err.message),
  );
  assert.equal(connects, 1);

  await assert.rejects(
    pullResidents1812(
      async () => {
        connects++;
        return makeMockBoard({ boardAscii: '1971015AB' }).stream;
      },
      { masterCode: '1234', timing: FAST },
    ),
    (err: unknown) =>
      err instanceof Series1812Error &&
      !err.retryable &&
      /compatibility code "AB"/.test(err.message),
  );
  assert.equal(connects, 2);

  await assert.rejects(
    pullResidents1812(
      async () => {
        connects++;
        return makeMockBoard({ boardAscii: '19A4015AA' }).stream;
      },
      { masterCode: '1234', timing: FAST },
    ),
    (err: unknown) =>
      err instanceof Series1812Error &&
      !err.retryable &&
      /Invalid 1812 system ID/.test(err.message),
  );
  assert.equal(connects, 3);

  await assert.rejects(
    pullResidents1812(
      async () => {
        connects++;
        return makeMockBoard({ masterCode: 9876 }).stream;
      },
      { masterCode: '1234', timing: FAST },
    ),
    (err: unknown) =>
      err instanceof Series1812Error && !err.retryable && /master code/i.test(err.message),
  );
  assert.equal(connects, 4);
});

test('pullResidents1812 receives exact 6,144 B via 0x03 + 0x19 tail, then 0x07 Set Clock -> 0x21 finalize -> 0x0C', async () => {
  const image = makePatternBuffer(DATA1812_SIZE, 11);
  image[0] = 0xd2;
  image[1] = 0x04;
  const tail = makePatternBuffer(TROUBLESHOOTING_SIZE, 99);
  const board = makeMockBoard({ dataImage: image, tail, masterCode: 1234 });

  const result = await pullResidents1812(async () => board.stream, {
    masterCode: '1234',
    timing: FAST,
    now: () => new Date(2026, 11, 19, 10, 30, 0),
  });

  assert.equal(result.data.length, DATA1812_SIZE);
  assert.deepEqual(result.boardInfo, { boardId: 1971, fwRev: 15, compatSuffix: 'AA' });

  const expected = new Uint8Array(image);
  expected.set(tail, TROUBLESHOOTING_OFFSET);
  assert.deepEqual(result.data, expected);
  const ops = board.commands.map((c) => c.op);
  assert.ok(ops.indexOf(S1812.TROUBLESHOOTING) < ops.indexOf(S1812.SET_CLOCK));
  assert.ok(ops.indexOf(S1812.SET_CLOCK) < ops.indexOf(S1812.FINALIZE));
  assert.ok(ops.indexOf(S1812.FINALIZE) < ops.indexOf(S1812.DISCONNECT));
  assert.equal(board.disconnected, true);
  assert.equal(board.closed, true);
});

test('pullTransactions1812 seeks to 0x3300 and receives exact 6,528 B RCV_OUT.BIN (end 0x4C80), then 0x07 -> 0x21', async () => {
  const txImage = makePatternBuffer(S1812_TX_SIZE, 77);
  const board = makeMockBoard({ txImage, masterCode: 1234 });

  const result = await pullTransactions1812(async () => board.stream, {
    masterCode: '1234',
    timing: FAST,
  });

  assert.equal(result.data.length, S1812_TX_SIZE);
  assert.deepEqual(result.data, txImage);
  assert.ok(board.addrSeeks.includes(S1812_TX_BASE_ADDR));
  const ops = board.commands.map((c) => c.op);
  assert.ok(ops.indexOf(S1812.SET_CLOCK) < ops.indexOf(S1812.FINALIZE));
  assert.equal(board.disconnected, true);
  assert.equal(board.closed, true);
});

test('sendResidents1812 runs 0x0E -> 0x0F -> 0x01 commit -> 0x12 poll (0x14 busy -> 0x15 done), skips 0x01 on bad checksum, and handles 0x16 NAK', async () => {
  const image = makePatternBuffer(DATA1812_SIZE, 23);
  image[0] = 0xd2;
  image[1] = 0x04;
  let injectedNak = false;
  let injectedBadSum = false;
  let sawCommitAfterBadSum = false;
  let lastChecksumWasBad = false;

  const board = makeMockBoard({
    masterCode: 1234,
    busyPollsPerBlock: 2,
    onWriteBlock: ({ opCount }) => {
      if (!injectedNak && opCount === 5) {
        injectedNak = true;
        return 'nak';
      }
      return 'ok';
    },
    onChecksum: ({ opCount }) => {
      if (!injectedBadSum && opCount === 12) {
        injectedBadSum = true;
        lastChecksumWasBad = true;
        return 0xbeef;
      }
      lastChecksumWasBad = false;
      return null;
    },
  });

  const origWrite = board.stream.write.bind(board.stream);
  board.stream.write = async (data) => {
    if (lastChecksumWasBad && data.length === 3 && data[1] === S1812.COMMIT_BLOCK) {
      sawCommitAfterBadSum = true;
    }
    return origWrite(data);
  };

  const result = await sendResidents1812(async () => board.stream, image, {
    masterCode: '1234',
    timing: FAST,
  });

  assert.equal(result.outcome, 'sent');
  assert.deepEqual(board.receivedData, image);
  assert.equal(board.committedBlocks, 96);
  assert.equal(injectedNak, true);
  assert.equal(injectedBadSum, true);
  assert.equal(
    sawCommitAfterBadSum,
    false,
    '0x01 commit must never be sent after a checksum mismatch',
  );
  assert.ok(board.resets >= 1, 'bad checksum must trigger [0F,0F,0F] error recovery');
  // Verify exact block sequence on a normal block: 0x0E -> 0x0F -> 0x01 -> 0x12 -> 0x12 -> 0x12
  const ops = board.commands.map((c) => c.op);
  const firstWrite = ops.indexOf(S1812.WRITE_BLOCK);
  assert.deepEqual(ops.slice(firstWrite, firstWrite + 6), [
    S1812.WRITE_BLOCK,
    S1812.CHECKSUM,
    S1812.COMMIT_BLOCK,
    S1812.POLL_WRITE,
    S1812.POLL_WRITE,
    S1812.POLL_WRITE,
  ]);
  assert.ok(ops.indexOf(S1812.SET_CLOCK) < ops.indexOf(S1812.FINALIZE));
  assert.equal(board.disconnected, true);
});

test('inbound reply validation resets counter to 1 (next wire seq = 2) on 0x16 NAK and length mismatch, and wraps 0xFF -> 2 (FUN_004916d0/FUN_0041dff0)', async () => {
  const image = makePatternBuffer(DATA1812_SIZE, 19);
  image[0] = 0xd2;
  image[1] = 0x04;
  let injectedNak = false;
  let injectedBadLen = false;
  let seqAfterNak = -1;
  let seqAfterBadLen = -1;
  let watchNextAfterNak = false;
  let watchNextAfterBadLen = false;

  const board = makeMockBoard({
    dataImage: image,
    masterCode: 1234,
    onReadBlock: ({ opCount, phase, seq }) => {
      if (watchNextAfterNak) {
        seqAfterNak = seq;
        watchNextAfterNak = false;
      }
      if (watchNextAfterBadLen) {
        seqAfterBadLen = seq;
        watchNextAfterBadLen = false;
      }
      if (phase === 'ready' && !injectedNak && opCount === 4) {
        injectedNak = true;
        watchNextAfterNak = true;
        return 'nak';
      }
      if (phase === 'ready' && !injectedBadLen && opCount === 8) {
        injectedBadLen = true;
        watchNextAfterBadLen = true;
        return 'bad_len';
      }
      return 'ok';
    },
  });

  const result = await pullResidents1812(async () => board.stream, {
    masterCode: '1234',
    timing: FAST,
  });

  assert.equal(injectedNak, true);
  assert.equal(injectedBadLen, true);
  assert.equal(seqAfterNak, 2, '0x16 NAK must reset DAT_00606f8f to 1 (next wire seq = 2)');
  assert.ok(board.resets >= 1, 'length mismatch must trigger [0F,0F,0F] error recovery');
  assert.ok(seqAfterBadLen >= 2);
  assert.deepEqual(
    result.data.subarray(0, TROUBLESHOOTING_OFFSET),
    image.subarray(0, TROUBLESHOOTING_OFFSET),
  );

  // Verify wire seq wrap 0xFF -> 2 on a full 96-block send (> 400 frames across 0x0E/0x0F/0x01/0x12).
  const wrapImage = makePatternBuffer(DATA1812_SIZE, 3);
  wrapImage[0] = 0xd2;
  wrapImage[1] = 0x04;
  const wrapBoard = makeMockBoard({ masterCode: 1234 });
  await sendResidents1812(async () => wrapBoard.stream, wrapImage, {
    masterCode: '1234',
    timing: FAST,
  });
  const seqs = wrapBoard.commands.map((c) => c.seq);
  const ffIndex = seqs.indexOf(0xff);
  assert.ok(ffIndex > 0, 'full send must reach wire seq 0xFF (counter 0xFE)');
  assert.equal(seqs[ffIndex + 1], 2, 'wire seq must wrap 0xFF -> 2 (counter 0xFE -> 1)');
  assert.ok(!seqs.includes(0) && !seqs.includes(1), 'wire seq must stay in 2..0xFF');
});

test('10-block address check follows FUN_004a15e0 (0x09 <expected> then 0x08; on mismatch rewind 10 blocks and 0x09 <rewound>)', async () => {
  const image = makePatternBuffer(DATA1812_SIZE, 5);
  image[0] = 0xd2;
  image[1] = 0x04;
  let droppedOnce = false;
  const board = makeMockBoard({
    dataImage: image,
    masterCode: 1234,
    onQueryAddr: ({ addr }) => {
      if (!droppedOnce && addr === 10 * DATA1812_BLOCK_SIZE) {
        droppedOnce = true;
        return addr - DATA1812_BLOCK_SIZE;
      }
      return addr;
    },
  });

  const result = await pullResidents1812(async () => board.stream, {
    masterCode: '1234',
    timing: FAST,
  });

  assert.equal(droppedOnce, true);
  assert.deepEqual(
    result.data.subarray(0, TROUBLESHOOTING_OFFSET),
    image.subarray(0, TROUBLESHOOTING_OFFSET),
  );
  // Verify 0x09 <0x0280> immediately preceded the first 0x08 check, followed by 0x09 <0x0000> rewind.
  const firstQueryIdx = board.commands.findIndex((c) => c.op === S1812.QUERY_ADDR);
  const prevCmd = must(board.commands[firstQueryIdx - 1]);
  const nextCmd = must(board.commands[firstQueryIdx + 1]);
  assert.equal(prevCmd.op, S1812.SET_ADDR);
  assert.deepEqual([...prevCmd.payload], [0x02, 0x80]);
  assert.equal(nextCmd.op, S1812.SET_ADDR);
  assert.deepEqual([...nextCmd.payload], [0x00, 0x00]);
});

test('end-of-transfer address mismatch rewinds 6 blocks for data1812.bin and 2 blocks for RCV_OUT.BIN', async () => {
  const image = makePatternBuffer(DATA1812_SIZE, 33);
  image[0] = 0xd2;
  image[1] = 0x04;
  let dataEndMissed = false;
  const dataBoard = makeMockBoard({
    dataImage: image,
    masterCode: 1234,
    onQueryAddr: ({ addr }) => {
      if (!dataEndMissed && addr === DATA1812_SIZE) {
        dataEndMissed = true;
        return DATA1812_SIZE - DATA1812_BLOCK_SIZE;
      }
      return addr;
    },
  });
  await pullResidents1812(async () => dataBoard.stream, { masterCode: '1234', timing: FAST });
  assert.equal(dataEndMissed, true);
  assert.ok(
    dataBoard.addrSeeks.includes(90 * DATA1812_BLOCK_SIZE),
    'expected 6-block rewind to block 90 (0x1680)',
  );

  const txImage = makePatternBuffer(S1812_TX_SIZE, 44);
  let txEndMissed = false;
  const txBoard = makeMockBoard({
    txImage,
    masterCode: 1234,
    onQueryAddr: ({ addr }) => {
      if (!txEndMissed && addr === S1812_TX_END_ADDR) {
        txEndMissed = true;
        return S1812_TX_END_ADDR - DATA1812_BLOCK_SIZE;
      }
      return addr;
    },
  });
  await pullTransactions1812(async () => txBoard.stream, { masterCode: '1234', timing: FAST });
  assert.equal(txEndMissed, true);
  assert.ok(
    txBoard.addrSeeks.includes(S1812_TX_BASE_ADDR + 100 * DATA1812_BLOCK_SIZE),
    'expected 2-block rewind to block 100 (0x4C00)',
  );
});

test('encodeClock1812 encodes exact 8-byte vectors for hour=0, hour=12, and PM hour', () => {
  assert.deepEqual(
    [...encodeClock1812(new Date(2026, 2, 1, 0, 5, 0))],
    [0x07, 0x00, 0x05, 0x00, 3, 1, 26, 1],
  );
  assert.deepEqual(
    [...encodeClock1812(new Date(2026, 6, 4, 12, 34, 0))],
    [0x07, 0x12, 0x34, 0x01, 7, 4, 26, 7],
  );
  assert.deepEqual(
    [...encodeClock1812(new Date(2026, 11, 19, 15, 59, 0))],
    [0x07, 0x03, 0x59, 0x01, 12, 19, 26, 7],
  );
});

test('0x07 Set Clock retries on non-0x0B reply and sends 0x21 only after 0x0B succeeds', async () => {
  let attempts = 0;
  const board = makeMockBoard({
    masterCode: 1234,
    onSetClock: ({ attempt }) => {
      attempts = attempt;
      return attempt < 3 ? 0x15 : S1812.CLOCK_ACK;
    },
  });

  await pullTransactions1812(async () => board.stream, {
    masterCode: '1234',
    timing: FAST,
    now: () => new Date(2026, 11, 19, 0, 45, 0),
  });

  assert.equal(attempts, 3);
  assert.equal(board.clockPayloads.length, 3);
  assert.deepEqual([...must(board.clockPayloads[0])], [0x07, 0x00, 0x45, 0x00, 12, 19, 26, 7]);
  assert.equal(board.commands.filter((c) => c.op === S1812.FINALIZE).length, 1);
});

test('AbortSignal aborts mid-transfer and disconnects cleanly without retry', async () => {
  const controller = new AbortController();
  const board = makeMockBoard({
    masterCode: 1234,
    onReadBlock: ({ opCount }) => {
      if (opCount === 5) controller.abort();
      return 'ok';
    },
  });

  await assert.rejects(
    pullResidents1812(async () => board.stream, {
      masterCode: '1234',
      timing: FAST,
      signal: controller.signal,
    }),
    (err: unknown) =>
      err instanceof Series1812Error && !err.retryable && /abort/i.test(err.message),
  );
  assert.equal(board.closed, true);
});

test('[0F,0F,0F] resync reads 5-byte 0x0F reply, retries on failure, and drains stray bytes before 0x09 (FUN_004a0d00)', async () => {
  const image = makePatternBuffer(DATA1812_SIZE, 61);
  image[0] = 0xd2;
  image[1] = 0x04;
  let injectedBadSum = false;
  const board = makeMockBoard({
    dataImage: image,
    masterCode: 1234,
    onChecksum: ({ opCount }) => {
      if (!injectedBadSum && opCount === 5) {
        injectedBadSum = true;
        return 0xdead;
      }
      return null;
    },
    onReset: ({ resetAttempt }) => {
      if (resetAttempt === 1) return 'bad_len'; // forces a second [0F,0F,0F] attempt
      return 'stray_byte'; // leaves 0xEE trailing byte that must be drained before 0x09
    },
  });

  const result = await pullResidents1812(async () => board.stream, {
    masterCode: '1234',
    timing: FAST,
  });

  assert.equal(injectedBadSum, true);
  assert.equal(
    board.resets,
    2,
    'resync must retry [0F,0F,0F] until a valid 5-byte 0x0F reply arrives',
  );
  assert.ok(board.drains >= 2);
  assert.equal(
    board.strayBytesDrained,
    1,
    'stray byte after 5-byte 0x0F resync reply must be drained before 0x09',
  );
  assert.deepEqual(
    result.data.subarray(0, TROUBLESHOOTING_OFFSET),
    image.subarray(0, TROUBLESHOOTING_OFFSET),
  );
});

test('0x07 Set Clock reads with frameTimeoutMs so a late 0x0B (1100 ms) is consumed, triggers 1 retry, then sends 0x21 (FUN_0049ff10)', async () => {
  let attempts = 0;
  let fakeNow = 1_700_000_000_000;
  const clockReadTimeouts: number[] = [];
  const origPerfNow = performance.now.bind(performance);
  performance.now = () => fakeNow;

  try {
    const board = makeMockBoard({
      masterCode: 1234,
      onAdvanceClock: (ms) => {
        fakeNow += ms;
      },
      onReadTimeout: (timeoutMs) => {
        if (attempts > 0) clockReadTimeouts.push(timeoutMs);
      },
      onSetClock: ({ attempt }) => {
        attempts = attempt;
        if (attempt === 1) return { replyOp: S1812.CLOCK_ACK, advanceMs: 1100 };
        return { replyOp: S1812.CLOCK_ACK, advanceMs: 10 };
      },
    });

    await pullTransactions1812(async () => board.stream, {
      masterCode: '1234',
      timing: { ...FAST, frameTimeoutMs: 2000, clockTimeoutMs: 1000 },
      now: () => new Date(2026, 11, 19, 14, 15, 0),
    });

    assert.equal(attempts, 2, 'late 0x0B at 1100 ms must trigger exactly one retry');
    assert.equal(
      clockReadTimeouts[0],
      2000,
      '0x07 reply must be read with frameTimeoutMs (2000), not clockTimeoutMs (1000)',
    );
    assert.equal(board.clockPayloads.length, 2);
    assert.equal(board.commands.filter((c) => c.op === S1812.FINALIZE).length, 1);
    assert.equal(board.disconnected, true);
  } finally {
    performance.now = origPerfNow;
  }
});

test('series1812VerifyIgnore reuses VERIFY_IGNORE_1812 range', () => {
  assert.deepEqual(series1812VerifyIgnore(), { 'data1812.bin': [[0x17d4, 0x17e9]] });
});
