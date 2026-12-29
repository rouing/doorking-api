import assert from 'node:assert/strict';
import { must } from './helpers/assert.ts';
import net from 'node:net';
import test from 'node:test';
import {
  DATA1812_BLOCK_COUNT,
  DATA1812_BLOCK_SIZE,
  DATA1812_FILE,
  DATA1812_SIZE,
  EXPANSION_RELAY_COUNT_OFFSET,
  SERIES1812_IMAGE_SIZE,
  TROUBLESHOOTING_SIZE,
} from '../src/board-1812.ts';
import type { TransportsConfig } from '../src/config.ts';
import { series1812Adapter } from '../src/families/series1812.ts';
import { scrubLinkTargets, gateCallFailure } from '../src/transports/index.ts';
import {
  checksum1812,
  encodeFrame1812,
  S1812,
  S1812_AUTH_BLOCK_NETWORK,
  S1812_AUTH_BLOCK_SERIAL,
  type Series1812Timing,
} from '@rouing/doorking-protocol/series1812';
import type { ByteStream } from '@rouing/doorking-protocol/series30';

const FAST_TIMING: Partial<Series1812Timing> = {
  preFlushMs: 0,
  frameTimeoutMs: 250,
  clockTimeoutMs: 250,
  resetDelayMs: 0,
  disconnectDelayMs: 0,
  blockRetries: 1,
  clockRetries: 1,
  sessionRetries: 1,
};

const NETWORK_OPEN: TransportsConfig = {
  network: { enabled: true, allowPrivateIps: true, allowedCidrs: [], allowedPorts: [1040, 1500] },
  serial: { enabled: true, allowedDevices: ['/dev/ttyUSB0'] },
  bridge: { enabled: false, timing: {}, creditWindowBytes: 2048, radioQueries: false },
};

const isHttpStatus =
  (expected: number) =>
  (err: unknown): boolean => {
    const e = err as { status?: number };
    return e?.status === expected;
  };

// Minimal mock 1812 programming stream responding to handshake, auth, pull residents, and clock.
function createMock1812Stream(
  options: {
    masterCode?: number;
    boardId?: number;
    image?: Uint8Array;
    onWrite?: (bytes: Uint8Array) => void;
  } = {},
): {
  stream: ByteStream;
  sentOpcodes: number[];
} {
  const masterCode = options.masterCode ?? 1234;
  const boardId = options.boardId ?? 1971;
  const image =
    options.image ?? new Uint8Array(DATA1812_BLOCK_COUNT * DATA1812_BLOCK_SIZE).fill(0xaa);
  const sentOpcodes: number[] = [];
  let rx = Buffer.alloc(0);
  let addr = 0;
  let inAuth = false;
  let authBlockLen = S1812_AUTH_BLOCK_NETWORK;
  let lastBlock = new Uint8Array(DATA1812_BLOCK_SIZE);

  const pushReply = (seq: number, op: number, payload: Uint8Array = new Uint8Array(0)) => {
    rx = Buffer.concat([rx, encodeFrame1812(seq, op, payload)]);
  };

  const handleFrame = (bytes: Uint8Array) => {
    if (bytes.length === 3 && bytes[0] === 0x0f && bytes[1] === 0x0f && bytes[2] === 0x0f) return;
    const seq = must(bytes[0]);
    const op = must(bytes[1]);
    const payload = bytes.subarray(3);
    sentOpcodes.push(op);

    if (op === S1812.HANDSHAKE) {
      inAuth = true;
      pushReply(seq, op, Buffer.from(`${boardId}500AA`, 'latin1'));
      return;
    }
    if (op === S1812.NETWORK_AUTH) {
      authBlockLen = S1812_AUTH_BLOCK_NETWORK;
      pushReply(seq, op);
      return;
    }
    if (op === S1812.SERIAL_AUTH) {
      if (inAuth && addr === 0) authBlockLen = S1812_AUTH_BLOCK_SERIAL;
      else inAuth = false;
      pushReply(seq, op);
      return;
    }
    if (op === S1812.SET_ADDR) {
      addr = (must(payload[0]) << 8) | must(payload[1]);
      pushReply(seq, op);
      return;
    }
    if (op === S1812.QUERY_ADDR) {
      pushReply(seq, op, Uint8Array.of((addr >> 8) & 0xff, addr & 0xff));
      return;
    }
    if (op === S1812.READ_BLOCK) {
      const blockLen = inAuth ? authBlockLen : DATA1812_BLOCK_SIZE;
      const block = new Uint8Array(blockLen);
      if (addr === 0) {
        block[0] = masterCode & 0xff;
        block[1] = (masterCode >> 8) & 0xff;
      } else {
        block.set(image.subarray(addr, Math.min(addr + blockLen, image.length)));
      }
      addr += blockLen;
      lastBlock = block;
      pushReply(seq, S1812.READ_BLOCK, block);
      return;
    }
    if (op === S1812.RECEIVE_DATA || op === S1812.SEND_DATA) {
      addr = 0;
      pushReply(seq, op);
      return;
    }
    if (op === S1812.TROUBLESHOOTING) {
      pushReply(seq, op, new Uint8Array(TROUBLESHOOTING_SIZE).fill(0x55));
      return;
    }
    if (op === S1812.FINALIZE || op === S1812.DISCONNECT) {
      pushReply(seq, op);
      return;
    }
    if (op === S1812.SET_CLOCK) {
      pushReply(seq, S1812.CLOCK_ACK);
      return;
    }
    if (op === S1812.CHECKSUM) {
      const sum = checksum1812(lastBlock);
      pushReply(seq, op, Uint8Array.of((sum >> 8) & 0xff, sum & 0xff));
      return;
    }
    if (op === S1812.WRITE_BLOCK) {
      lastBlock = new Uint8Array(payload);
      pushReply(seq, op);
      return;
    }
    if (op === S1812.COMMIT_BLOCK) {
      addr = Math.min(DATA1812_SIZE, addr + DATA1812_BLOCK_SIZE);
      pushReply(seq, op);
      return;
    }
    if (op === S1812.POLL_WRITE) {
      pushReply(seq, S1812.WRITE_DONE);
    }
  };

  const stream: ByteStream = {
    async read(count) {
      if (!rx.length) return new Uint8Array(0);
      const take = Math.min(count, rx.length);
      const out = new Uint8Array(rx.subarray(0, take));
      rx = rx.subarray(take);
      return out;
    },
    async write(data) {
      options.onWrite?.(data);
      handleFrame(data);
    },
    async drain() {
      rx = Buffer.alloc(0);
    },
    async close() {},
  };

  return { stream, sentOpcodes };
}

function makeFakeSoap1812Client(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const baseImage = Buffer.alloc(SERIES1812_IMAGE_SIZE, 0x22);
  const client = {
    async startSessionSystem1812Cell() {
      calls.push('startSessionSystem1812Cell');
      return 'SESS1';
    },
    async startSessionSystem1812() {
      calls.push('startSessionSystem1812');
      return 'SESS2';
    },
    async receiveResidentData() {
      calls.push('receiveResidentData');
      return 'OK';
    },
    async receiveTransactionData() {
      calls.push('receiveTransactionData');
      return 'OK';
    },
    async waitForSession() {
      calls.push('waitForSession');
      return { status: 'Complete', success: true };
    },
    async getDataFile(_id: string, name: string) {
      calls.push(`getDataFile:${name}`);
      return baseImage;
    },
    async send1812() {
      calls.push('send1812');
      return 'OK';
    },
    async endSession() {
      calls.push('endSession');
      return 'OK';
    },
    async getRelays1812() {
      calls.push('getRelays1812');
      return '000000008000';
    },
    async setRelays1812(_u: string, _p: string, _ph: string, _mc: string, settings: string) {
      calls.push(`setRelays1812:${settings}`);
      return 'OK';
    },
    ...overrides,
  };
  return { client, calls, baseImage };
}

// ---------------------------------------------------------------------------------------------------------------
// Factory selection by connType

test('createTransport selects SOAP / direct / local_serial refusal / rejects unsupported connTypes for series1812', () => {
  const base = {
    phoneNumber: '5550181',
    systemFamily: 'series1812' as const,
    masterCode: '1234',
    user: 'u',
    password: 'p',
  };
  const deps = { client: () => makeFakeSoap1812Client().client as never };

  assert.equal(
    series1812Adapter.transports.createTransport({ ...base, connType: 'dks_cellular' }, deps).kind,
    'soap',
  );
  assert.equal(
    series1812Adapter.transports.createTransport({ ...base, connType: 'im_server_modem' }, deps)
      .kind,
    'soap',
  );
  assert.equal(
    series1812Adapter.transports.createTransport(
      { ...base, connType: 'network_tcp', netHost: '192.168.1.50' },
      deps,
    ).kind,
    'tcp',
  );
  assert.equal(
    series1812Adapter.transports.createTransport(
      { ...base, connType: 'rs232', serialDevice: '/dev/ttyUSB0' },
      deps,
    ).kind,
    'serial',
  );

  assert.throws(
    () => series1812Adapter.transports.createTransport({ ...base, connType: 'local_serial' }, deps),
    isHttpStatus(409),
  );
  assert.throws(
    () => series1812Adapter.transports.createTransport({ ...base, connType: 'dks_data_ip' }, deps),
    isHttpStatus(400),
  );
  assert.throws(
    () => series1812Adapter.transports.createTransport({ ...base, connType: 'dks_voip' }, deps),
    isHttpStatus(400),
  );
});

// ---------------------------------------------------------------------------------------------------------------
// Defense-in-depth write gating (enable1812Writes = false)

test('Series1812SoapTransport.push rejects 409 before any SOAP call when enable1812Writes is false; pull still works', async () => {
  const { client, calls } = makeFakeSoap1812Client();
  const transport = series1812Adapter.transports.createTransport(
    {
      phoneNumber: '5550181',
      systemFamily: 'series1812',
      connType: 'dks_cellular',
      masterCode: '1234',
      user: 'acct1',
      password: 'pw1',
    },
    { client: () => client, enable1812Writes: false },
  );

  await assert.rejects(
    transport.push({} as never, {
      files: { [DATA1812_FILE]: Buffer.alloc(SERIES1812_IMAGE_SIZE, 0x11) },
    }),
    isHttpStatus(409),
  );
  assert.equal(calls.length, 0, 'no SOAP calls may occur when writes are disabled');

  const pulled = await transport.pull('residents', {} as never);
  assert.equal(must(pulled.files[DATA1812_FILE]).length, SERIES1812_IMAGE_SIZE);
  assert.ok(calls.includes('startSessionSystem1812Cell'));
  assert.ok(calls.includes('getDataFile:data1812.BIN'));
});

test('Series1812SoapTransport ignores Series-30 ,Client suffix in request and builds raw Session1812Params from gate', async () => {
  let seenUserId: unknown;
  const { client } = makeFakeSoap1812Client({
    async startSessionSystem1812Cell(req: { userId?: unknown }) {
      seenUserId = req.userId;
      return 'SESS1';
    },
  });
  const transport = series1812Adapter.transports.createTransport(
    {
      phoneNumber: '5550181',
      systemFamily: 'series1812',
      connType: 'dks_cellular',
      masterCode: '0123',
      user: 'rawuser',
      password: 'pw1',
    },
    { client: () => client, enable1812Writes: false },
  );
  await transport.pull('residents', { userId: 'rawuser,Client' } as never);
  assert.equal(seenUserId, 'rawuser');
});

test('Series1812DirectTransport.push rejects 409 before opening socket or writing bytes when enable1812Writes is false', async () => {
  let opened = 0;
  let bytesWritten = 0;
  const transport = series1812Adapter.transports.createTransport(
    {
      phoneNumber: '5550181',
      systemFamily: 'series1812',
      connType: 'network_tcp',
      netHost: '192.168.1.50',
      masterCode: '1234',
    },
    {
      client: () => ({}) as never,
      transports: NETWORK_OPEN,
      enable1812Writes: false,
      hooks: {
        openStream: async () => {
          opened += 1;
          const { stream } = createMock1812Stream({
            onWrite: (data) => {
              bytesWritten += data.length;
            },
          });
          return stream;
        },
        series1812Timing: FAST_TIMING,
      },
    },
  );

  await assert.rejects(
    transport.push({} as never, {
      files: { [DATA1812_FILE]: Buffer.alloc(SERIES1812_IMAGE_SIZE, 0x33) },
    }),
    isHttpStatus(409),
  );
  assert.equal(opened, 0, 'must not open a stream when writes are disabled');
  assert.equal(bytesWritten, 0, 'must write zero bytes when writes are disabled');

  const pulled = await transport.pull('residents', {} as never);
  assert.equal(must(pulled.files[DATA1812_FILE]).length, SERIES1812_IMAGE_SIZE);
  assert.equal(pulled.boardInfo?.boardId, 1971);
  assert.equal(opened, 1);
  assert.ok(bytesWritten > 0);
});

// ---------------------------------------------------------------------------------------------------------------
// Serial flow control (rtscts: false for 1812)

test('Series1812DirectTransport opens RS-232 serial port with rtscts: false', async () => {
  const captured: { opts?: Record<string, unknown> } = {};
  class FakeSerialPort {
    constructor(options: Record<string, unknown>) {
      captured.opts = options;
    }
    open(cb: (err?: Error | null) => void) {
      cb(new Error('port busy'));
    }
    on() {
      return this;
    }
    once() {
      return this;
    }
    removeListener() {
      return this;
    }
    write(_d: Uint8Array, cb?: (err?: Error | null) => void) {
      cb?.();
      return true;
    }
    close(cb: () => void) {
      cb();
    }
  }
  const transport = series1812Adapter.transports.createTransport(
    {
      phoneNumber: '5550181',
      systemFamily: 'series1812',
      connType: 'rs232',
      serialDevice: '/dev/ttyUSB0',
      serialBaud: 19200,
      masterCode: '1234',
    },
    {
      client: () => ({}) as never,
      transports: NETWORK_OPEN,
      hooks: {
        realpath: async (p) => p,
        serialLoader: async () => FakeSerialPort,
      },
    },
  );
  await assert.rejects(transport.pull('residents', {} as never), isHttpStatus(502));
  assert.equal(
    captured.opts?.rtscts,
    false,
    '1812 direct RS-232 must disable RTS/CTS flow control',
  );
});

// ---------------------------------------------------------------------------------------------------------------
// Live relays through SOAP & Direct transports

test('Series1812SoapTransport relay check/control and unsupported connType refusal', async () => {
  const base = Buffer.alloc(SERIES1812_IMAGE_SIZE, 0);
  base[EXPANSION_RELAY_COUNT_OFFSET] = 2; // 2 built-in + 2 expansion = 4 relays
  const { client, calls } = makeFakeSoap1812Client();
  const cell = series1812Adapter.transports.createTransport(
    {
      phoneNumber: '5550181',
      systemFamily: 'series1812',
      connType: 'dks_cellular',
      masterCode: '1234',
      user: 'acct1',
      password: 'pw1',
    },
    {
      client: () => client,
      readBaseFile: async () => base,
    },
  );
  const status = await cell.checkRelays();
  assert.equal(status.length, 4);
  assert.deepEqual(status[0], { relay: 0, code: '1', state: 'On' });
  await cell.controlRelays({ 0: false }, { knownCurrent: status, verifyAfter: false });
  assert.ok(calls.includes('setRelays1812:0080000000'));

  const modem = series1812Adapter.transports.createTransport(
    {
      phoneNumber: '5550181',
      systemFamily: 'series1812',
      connType: 'im_server_modem',
      masterCode: '1234',
      user: 'acct1',
      password: 'pw1',
    },
    { client: () => client },
  );
  await assert.rejects(modem.checkRelays(), isHttpStatus(409));
  await assert.rejects(modem.controlRelays({ 0: true }), isHttpStatus(409));
});

test('Series1812DirectTransport live relays over TCP and scrubbed errors for non-admins', async () => {
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      if (chunk.length === 3 && chunk[1] === 0x18) {
        const reply = Buffer.alloc(16, 0);
        reply[0] = 0x18;
        reply[1] = 0x18;
        reply[2] = 0x10;
        reply[8] = (1234 >> 8) & 0xff;
        reply[9] = 1234 & 0xff;
        socket.write(reply);
      } else if (chunk.length === 3 && chunk[1] === 0x10) {
        socket.write(Buffer.from([0x10, 0x10, 0x07, 0x80, 0x00, 0x80, 0x00]));
      } else if (chunk.length === 5 && chunk[1] === 0x11) {
        socket.write(Buffer.from([0x11, 0x11, 0x00]));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  const origCreateConnection = net.createConnection;
  net.createConnection = ((options: net.NetConnectOpts) =>
    origCreateConnection({
      ...(typeof options === 'object' ? options : {}),
      host: '127.0.0.1',
      port,
    })) as typeof net.createConnection;

  try {
    const transport = series1812Adapter.transports.createTransport(
      {
        phoneNumber: '5550181',
        systemFamily: 'series1812',
        connType: 'network_tcp',
        netHost: '93.184.216.34',
        netPort: 1500,
        masterCode: '1234',
      },
      {
        client: () => ({}) as never,
        transports: NETWORK_OPEN,
        hooks: {
          series1812RelayTiming: { connectTimeoutMs: 500, readTimeoutMs: 500, maxRetries: 1 },
        },
      },
    );
    const status = await transport.checkRelays();
    assert.equal(status.length, 8);
    assert.deepEqual(status[0], { relay: 0, code: '1', state: 'On' });

    const rs232 = series1812Adapter.transports.createTransport(
      {
        phoneNumber: '5550181',
        systemFamily: 'series1812',
        connType: 'rs232',
        serialDevice: '/dev/ttyUSB0',
        masterCode: '1234',
      },
      { client: () => ({}) as never, transports: NETWORK_OPEN },
    );
    await assert.rejects(rs232.checkRelays(), isHttpStatus(409));
  } finally {
    net.createConnection = origCreateConnection;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // Non-admin error scrubbing removes IP, port, and serial device paths.
  assert.equal(
    scrubLinkTargets('connect ECONNREFUSED 192.168.1.50:1500'),
    'connect ECONNREFUSED [gate address]',
  );
  const failed = gateCallFailure(
    Object.assign(new Error('Could not connect to 192.168.1.50:1500'), {
      status: 502,
      detail: '192.168.1.50:1500: ECONNREFUSED',
    }),
    { admin: false },
  );
  assert.equal(failed.status, 502);
  assert.ok(!failed.error.includes('192.168.1.50'));
  assert.ok(!failed.error.includes('1500'));
});
