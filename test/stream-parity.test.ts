// Wire-byte and error parity test between api/src/transports/series30-stream.ts and web-ui/src/serial/series30-stream.ts.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as apiStream from '../src/transports/series30-stream.ts';
import type { ByteStream, Series30Timing } from '../src/transports/series30-stream.ts';

type StreamModule = typeof apiStream;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_STREAM_PATH = path.join(ROOT, '..', 'web-ui', 'src', 'serial', 'series30-stream.ts');
const HAS_WEB_STREAM = fs.existsSync(WEB_STREAM_PATH);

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

const FIXED_NOW = () => new Date('2026-01-02T03:04:05.000Z');
const FIXED_STAMP1 = 1_767_323_000;

const pattern = (size: number, seed: number): Uint8Array =>
  Uint8Array.from({ length: size }, (_, i) => (i * 31 + seed * 7 + (i >> 8)) & 0xff);

const readU32le = (bytes: Uint8Array, at: number): number =>
  (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;

interface ParityBoardOpts {
  protocol?: number;
  masterCode?: string;
  firmware?: number;
  stamp1?: number;
  stamp2?: number;
  dropFinalXOnce?: boolean;
  abortSendAt?: number | null;
  takesHeaderStamps?: boolean;
}

class ParityBoard {
  readonly protocol: number;
  readonly masterCode: string;
  readonly firmware: number;
  stamp1: number;
  stamp2: number;
  readonly image = pattern(apiStream.S30_IMAGE_SIZE, 1);
  readonly transactions = pattern(apiStream.S30_TRANSACTIONS_SIZE, 2);
  dropFinalXOnce: boolean;
  abortSendAt: number | null;
  readonly takesHeaderStamps: boolean;
  connects = 0;
  readonly wire: number[][] = [];
  received: Uint8Array | null = null;
  private lastCode = '';

  constructor(opts: ParityBoardOpts = {}) {
    this.protocol = opts.protocol ?? 0x55;
    this.masterCode = opts.masterCode ?? '1234';
    this.firmware = opts.firmware ?? 0x31;
    this.stamp1 = opts.stamp1 ?? 100;
    this.stamp2 = opts.stamp2 ?? 200;
    this.dropFinalXOnce = opts.dropFinalXOnce ?? false;
    this.abortSendAt = opts.abortSendAt ?? null;
    this.takesHeaderStamps = opts.takesHeaderStamps ?? false;
  }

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
    let payload = new Uint8Array(apiStream.S30_IMAGE_SIZE);
    const { S30, S30_IMAGE_SIZE } = apiStream;
    const digits = apiStream.masterCodeBytes(this.masterCode);
    const push = (...bytes: number[]) => { for (const b of bytes) inbox.push(b); };

    const onByte = (byte: number) => {
      if (mode.kind === 'collect') {
        mode.got.push(byte);
        if (mode.got.length < mode.need) return;
        const { cmd, got } = mode;
        mode = { kind: 'idle' };
        if (cmd === S30.I) {
          this.lastCode = got.map((d) => String.fromCharCode(0x30 + d)).join('');
          push(S30.X);
          return;
        }
        if (cmd === S30.F) {
          push(S30.X);
        }
        return;
      }
      if (mode.kind === 'recv') {
        payload[mode.got++] = byte;
        if (this.takesHeaderStamps && mode.got === 0x1d) {
          this.stamp1 = readU32le(payload, 0x15);
          this.stamp2 = readU32le(payload, 0x19);
        }
        if (this.abortSendAt !== null && mode.got === this.abortSendAt) {
          this.abortSendAt = null;
          push(S30.E);
        }
        if (mode.got < S30_IMAGE_SIZE) return;
        mode = { kind: 'idle' };
        this.received = payload;
        this.stamp1 = readU32le(payload, 0x15);
        this.stamp2 = readU32le(payload, 0x19);
        if (this.dropFinalXOnce) {
          this.dropFinalXOnce = false;
          return;
        }
        push(S30.X);
        return;
      }
      if (byte === S30.X) { push(S30.X); return; }
      if (byte === S30.G) {
        const g = new Uint8Array(9);
        g[0] = this.protocol;
        new DataView(g.buffer).setUint32(1, this.stamp1, true);
        new DataView(g.buffer).setUint32(5, this.stamp2, true);
        push(...g);
        return;
      }
      if (byte === S30.I) { mode = { kind: 'collect', cmd: S30.I, need: 4, got: [] }; return; }
      if (byte === S30.A) {
        const echoesCode = this.protocol < 0x50;
        const ok = echoesCode ? [...digits] : [S30.A, S30.A, S30.A, S30.A];
        const head = echoesCode || this.lastCode === this.masterCode ? ok : [9, 9, 9, 9];
        const memEnd = 0xf80 + 20 * 3000;
        push(...head, (memEnd >> 16) & 0xff, (memEnd >> 8) & 0xff, memEnd & 0xff, 0, 0, 0, 0, this.firmware);
        return;
      }
      if (byte === S30.F) { mode = { kind: 'collect', cmd: S30.F, need: 6, got: [] }; return; }
      if (byte === S30.B) { for (const b of this.image) inbox.push(b); return; }
      if (byte === S30.C) { for (const b of this.transactions) inbox.push(b); return; }
      if (byte === S30.D) { payload = new Uint8Array(S30_IMAGE_SIZE); mode = { kind: 'recv', got: 0 }; }
    };

    return {
      async read(count: number, timeoutMs: number): Promise<Uint8Array> {
        const deadline = Date.now() + timeoutMs;
        while (inboxHead >= inbox.length && Date.now() < deadline) {
          // Real 1 ms poll yields to the event loop during stream idle timeout.
          const { promise, resolve } = Promise.withResolvers<void>();
          setTimeout(resolve, 1);
          await promise;
        }
        if (inboxHead >= inbox.length) return new Uint8Array(0);
        const end = Math.min(inbox.length, inboxHead + count);
        const out = Uint8Array.from(inbox.slice(inboxHead, end));
        inboxHead = end;
        if (inboxHead === inbox.length) { inbox = []; inboxHead = 0; }
        return out;
      },
      async write(data: Uint8Array): Promise<void> {
        for (const b of data) {
          log.push(b);
          onByte(b);
        }
      },
      async drain(durationMs: number): Promise<void> {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, durationMs);
        await promise;
        inbox = [];
        inboxHead = 0;
      },
      async close(): Promise<void> {},
    };
  };
}

let cachedWebStream: StreamModule | null = null;
async function loadWebStream(): Promise<StreamModule> {
  if (!cachedWebStream) {
    // Dynamic import required because the sibling web-ui repo is optional in standalone api checkouts.
    cachedWebStream = (await import(pathToFileURL(WEB_STREAM_PATH).href)) as StreamModule;
  }
  return cachedWebStream;
}

interface CapturedOutcome<T> {
  ok: boolean;
  value?: T;
  error?: { name: string; message: string; retryable?: boolean; code?: string };
  wire: number[][];
  connects: number;
  received: Uint8Array | null;
}

async function runBoth<T>(
  opts: ParityBoardOpts,
  fn: (mod: StreamModule, board: ParityBoard) => Promise<T>,
): Promise<{ api: CapturedOutcome<T>; web: CapturedOutcome<T> }> {
  const webMod = await loadWebStream();
  const runOne = async (mod: StreamModule): Promise<CapturedOutcome<T>> => {
    const board = new ParityBoard(opts);
    try {
      const value = await fn(mod, board);
      return { ok: true, value, wire: board.wire, connects: board.connects, received: board.received };
    } catch (err) {
      if (err instanceof mod.Series30Error) {
        return {
          ok: false,
          error: { name: err.name, message: err.message, retryable: err.retryable, code: err.code },
          wire: board.wire,
          connects: board.connects,
          received: board.received,
        };
      }
      throw err;
    }
  };
  return { api: await runOne(apiStream), web: await runOne(webMod) };
}

test('parity: residents pull (B) and transactions pull (C)', { skip: HAS_WEB_STREAM ? false : 'web-ui/ is not beside api/' }, async () => {
  const res = await runBoth({}, (mod, board) =>
    mod.pullResidentsImage(board.connect, { masterCode: '1234', timing: FAST, now: FIXED_NOW }),
  );
  assert.equal(res.api.ok, true);
  assert.equal(res.web.ok, true);
  assert.deepEqual(res.web.value, res.api.value);
  assert.deepEqual(res.web.wire, res.api.wire);

  const tx = await runBoth({}, (mod, board) =>
    mod.pullTransactionsImage(board.connect, { masterCode: '1234', timing: FAST, now: FIXED_NOW }),
  );
  assert.equal(tx.api.ok, true);
  assert.equal(tx.web.ok, true);
  assert.deepEqual(tx.web.value, tx.api.value);
  assert.deepEqual(tx.web.wire, tx.api.wire);
});

test('parity: send (D) and resume (H)', { skip: HAS_WEB_STREAM ? false : 'web-ui/ is not beside api/' }, async () => {
  const sendImage = pattern(apiStream.S30_IMAGE_SIZE, 9);
  const sent = await runBoth({ stamp1: 100, stamp2: 200 }, (mod, board) =>
    mod.sendResidentsImage(board.connect, sendImage, {
      masterCode: '1234',
      timing: FAST,
      now: FIXED_NOW,
      stamp1: FIXED_STAMP1,
      expectedStamps: { stamp1: 100, stamp2: 200 },
    }),
  );
  assert.equal(sent.api.ok, true);
  assert.equal(sent.web.ok, true);
  assert.deepEqual(sent.web.value, sent.api.value);
  assert.deepEqual(sent.web.wire, sent.api.wire);
  assert.deepEqual(sent.web.received, sent.api.received);

  const resumed = await runBoth({ stamp1: 100, stamp2: 200, dropFinalXOnce: true }, (mod, board) =>
    mod.sendResidentsImage(board.connect, sendImage, {
      masterCode: '1234',
      timing: FAST,
      now: FIXED_NOW,
      stamp1: FIXED_STAMP1,
      expectedStamps: { stamp1: 100, stamp2: 200 },
    }),
  );
  assert.equal(resumed.api.ok, true);
  assert.equal(resumed.web.ok, true);
  assert.equal(resumed.api.value?.outcome, 'resumed');
  assert.deepEqual(resumed.web.value, resumed.api.value);
  assert.deepEqual(resumed.web.wire, resumed.api.wire);
  assert.deepEqual(resumed.web.received, resumed.api.received);
});

test('parity: stamp mismatch refuses with BOARD_CHANGED_OUT_OF_BAND and writes no D', { skip: HAS_WEB_STREAM ? false : 'web-ui/ is not beside api/' }, async () => {
  const sendImage = pattern(apiStream.S30_IMAGE_SIZE, 5);
  const out = await runBoth({ stamp1: 555, stamp2: 666 }, (mod, board) =>
    mod.sendResidentsImage(board.connect, sendImage, {
      masterCode: '1234',
      timing: FAST,
      now: FIXED_NOW,
      stamp1: FIXED_STAMP1,
      expectedStamps: { stamp1: 100, stamp2: 200 },
    }),
  );
  assert.equal(out.api.ok, false);
  assert.equal(out.web.ok, false);
  assert.equal(out.api.error?.code, 'BOARD_CHANGED_OUT_OF_BAND');
  assert.equal(out.api.error?.retryable, false);
  assert.deepEqual(out.web.error, out.api.error);
  assert.equal(out.api.connects, 1);
  assert.equal(out.web.connects, 1);
  assert.equal(out.api.wire[0].includes(apiStream.S30.D), false);
  assert.equal(out.web.wire[0].includes(apiStream.S30.D), false);
  assert.deepEqual(out.web.wire, out.api.wire);
});

test('parity: firmware outside default and custom [0x15, 0x1e] ranges', { skip: HAS_WEB_STREAM ? false : 'web-ui/ is not beside api/' }, async () => {
  const defaultRefused = await runBoth({ firmware: 0x1e }, (mod, board) =>
    mod.pullResidentsImage(board.connect, { masterCode: '1234', timing: FAST, now: FIXED_NOW }),
  );
  assert.equal(defaultRefused.api.ok, false);
  assert.equal(defaultRefused.web.ok, false);
  assert.deepEqual(defaultRefused.web.error, defaultRefused.api.error);
  assert.deepEqual(defaultRefused.web.wire, defaultRefused.api.wire);

  const customLowRefused = await runBoth({ firmware: 0x14 }, (mod, board) =>
    mod.pullResidentsImage(board.connect, {
      masterCode: '1234',
      timing: FAST,
      now: FIXED_NOW,
      firmwareRange: [0x15, 0x1e],
    }),
  );
  assert.equal(customLowRefused.api.ok, false);
  assert.equal(customLowRefused.web.ok, false);
  assert.deepEqual(customLowRefused.web.error, customLowRefused.api.error);
  assert.deepEqual(customLowRefused.web.wire, customLowRefused.api.wire);

  const customHighRefused = await runBoth({ firmware: 0x1f }, (mod, board) =>
    mod.pullResidentsImage(board.connect, {
      masterCode: '1234',
      timing: FAST,
      now: FIXED_NOW,
      firmwareRange: [0x15, 0x1e],
    }),
  );
  assert.equal(customHighRefused.api.ok, false);
  assert.equal(customHighRefused.web.ok, false);
  assert.deepEqual(customHighRefused.web.error, customHighRefused.api.error);
  assert.deepEqual(customHighRefused.web.wire, customHighRefused.api.wire);

  const customAccepted = await runBoth({ firmware: 0x1e }, (mod, board) =>
    mod.pullResidentsImage(board.connect, {
      masterCode: '1234',
      timing: FAST,
      now: FIXED_NOW,
      firmwareRange: [0x15, 0x1e],
    }),
  );
  assert.equal(customAccepted.api.ok, true);
  assert.equal(customAccepted.web.ok, true);
  assert.deepEqual(customAccepted.web.value, customAccepted.api.value);
  assert.deepEqual(customAccepted.web.wire, customAccepted.api.wire);
});

test('parity: send aborted after header piece 0 skips stamp check on retry and succeeds', { skip: HAS_WEB_STREAM ? false : 'web-ui/ is not beside api/' }, async () => {
  const sendImage = pattern(apiStream.S30_IMAGE_SIZE, 12);
  const out = await runBoth(
    { stamp1: 100, stamp2: 200, abortSendAt: 0x400, takesHeaderStamps: true },
    (mod, board) =>
      mod.sendResidentsImage(board.connect, sendImage, {
        masterCode: '1234',
        timing: FAST,
        now: FIXED_NOW,
        stamp1: FIXED_STAMP1,
        expectedStamps: { stamp1: 100, stamp2: 200 },
      }),
  );
  assert.equal(out.api.ok, true);
  assert.equal(out.web.ok, true);
  assert.equal(out.api.connects, 2);
  assert.equal(out.web.connects, 2);
  assert.equal(out.api.value?.outcome, 'sent');
  assert.deepEqual(out.web.value, out.api.value);
  assert.deepEqual(out.web.wire, out.api.wire);
  assert.deepEqual(out.web.received, out.api.received);
});
