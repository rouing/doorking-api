// Direct TCP live relays for DoorKing 1812 (RelayCtrl.cpp): SSRF pinning, port allowlist, 01 18/10/11/0C framing,
// shared decode1812RelayBytes status decoding, retry budget, timeouts, and teardown on every exit path.

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  build1812RelayCommandFrame,
  checkRelays1812Direct,
  controlRelays1812Direct,
  parse1812DirectStatusFrame,
  RELAY_1812_AUTH_FRAME,
  RELAY_1812_DISCONNECT_FRAME,
  RELAY_1812_STATUS_FRAME,
  type Series1812RelayOptions,
  type Series1812RelayTarget,
} from '../src/transports/series1812-relays.ts';
import type { TransportsConfig } from '../src/config.ts';
import type { LookupFn } from '../src/transports/tcp-stream.ts';
import {
  DATA1812_FILE,
  DATA1812_SIZE,
  EXPANSION_RELAY_COUNT_OFFSET,
  maxRelaysFromData1812,
} from '../src/board-1812.ts';
import { requireGateMasterCode, scrubLinkTargets } from '../src/transports/node-stream.ts';
import { must } from './helpers/assert.ts';

type NetCfg = TransportsConfig['network'];

const TEST_IP = '93.184.216.34';
const TEST_HOST = 'panel.example.test';
const TEST_PORT = 1500;
const MASTER_CODE = '1234'; // 0x04D2
const NET_CFG: NetCfg = {
  enabled: true,
  allowPrivateIps: false,
  allowedCidrs: [],
  allowedPorts: [1040, 1500],
};
const FAST = { connectTimeoutMs: 500, readTimeoutMs: 120, maxRetries: 4 };

const GATE: Series1812RelayTarget = {
  phoneNumber: '5550101812',
  netHost: TEST_IP,
  netPort: TEST_PORT,
  masterCode: MASTER_CODE,
};

function makeAuthReply(code = 1234): Buffer {
  const buf = Buffer.alloc(16, 0);
  buf[0] = 0x18;
  buf[1] = 0x18;
  buf[2] = 0x10;
  buf.writeUInt16BE(code, 8);
  return buf;
}

function makeStatusReply(stateByte: number, errorByte = 0x00): Buffer {
  return Buffer.from([0x10, 0x10, 0x07, stateByte, errorByte, stateByte, errorByte]);
}

function makeAckReply(second = 0x11, third = 0x00): Buffer {
  return Buffer.from([0x11, second, third]);
}

function makeBaseData(expansionCount: number): Buffer {
  const buf = Buffer.alloc(DATA1812_SIZE, 0xff);
  buf[EXPANSION_RELAY_COUNT_OFFSET] = expansionCount;
  return buf;
}

interface RecordedSession {
  frames: Buffer[];
  disconnects: number;
  closed: Promise<void>;
}

interface MockServer {
  sessions: RecordedSession[];
  connectCalls: Array<{ host?: string; port?: number; family?: number }>;
  close: () => Promise<void>;
}

type FrameHandler = (
  frame: Buffer,
  socket: net.Socket,
  session: RecordedSession,
  index: number,
) => void;

// Starts a real loopback TCP server and redirects net.createConnection for TEST_IP to it while keeping
// validateNetworkTarget completely real so SSRF checks and pinned-IP assertions run unmodified.
async function startMockRelayServer(onFrame: FrameHandler): Promise<MockServer> {
  const sessions: RecordedSession[] = [];
  const connectCalls: Array<{ host?: string; port?: number; family?: number }> = [];
  const server = net.createServer((socket) => {
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const session: RecordedSession = { frames: [], disconnects: 0, closed };
    sessions.push(session);

    let pending = Buffer.alloc(0);
    let idx = 0;
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 3) {
        const len = must(pending[2]);
        if (pending.length < len) break;
        const frame = pending.subarray(0, len);
        pending = pending.subarray(len);
        session.frames.push(Buffer.from(frame));
        if (frame.equals(RELAY_1812_DISCONNECT_FRAME)) {
          session.disconnects += 1;
          continue;
        }
        onFrame(frame, socket, session, idx++);
      }
    });
    socket.on('close', () => resolveClosed());
    socket.on('error', () => resolveClosed());
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const realCreate = net.createConnection;
  net.createConnection = (...args: unknown[]) => {
    const opts = args[0] as { host?: string; port?: number; family?: number };
    connectCalls.push({ host: opts.host, port: opts.port, family: opts.family });
    return realCreate({ host: '127.0.0.1', port: addr.port, family: 4 });
  };

  return {
    sessions,
    connectCalls,
    async close() {
      net.createConnection = realCreate;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function defaultOptions(extra: Partial<Series1812RelayOptions> = {}): Series1812RelayOptions {
  return {
    network: NET_CFG,
    timing: FAST,
    ...extra,
  };
}

test('build1812RelayCommandFrame & parse1812DirectStatusFrame encode/validate exact wire bytes', () => {
  assert.deepEqual(
    build1812RelayCommandFrame(0, true),
    Buffer.from([0x01, 0x11, 0x05, 0x01, 0x80]),
  );
  assert.deepEqual(
    build1812RelayCommandFrame(1, false),
    Buffer.from([0x01, 0x11, 0x05, 0x00, 0x40]),
  );
  assert.deepEqual(
    build1812RelayCommandFrame(7, true),
    Buffer.from([0x01, 0x11, 0x05, 0x01, 0x01]),
  );
  assert.throws(() => build1812RelayCommandFrame(8, true), { status: 400 });

  // Built-in relays 0..1 ignore error bits; expansion relay 2 with error bit 0x20 becomes Unknown ('2').
  const parsed = parse1812DirectStatusFrame(makeStatusReply(0x80, 0xa0), 4);
  assert.deepEqual(parsed, [
    { relay: 0, code: '1', state: 'On' },
    { relay: 1, code: '0', state: 'Off' },
    { relay: 2, code: '2', state: 'Unknown' },
    { relay: 3, code: '0', state: 'Off' },
  ]);

  // Malformed headers, length, or mismatched echoed bytes return null.
  assert.equal(parse1812DirectStatusFrame(Buffer.from([0x10, 0x10, 0x07, 0x01, 0x00, 0x01])), null);
  assert.equal(
    parse1812DirectStatusFrame(Buffer.from([0x09, 0x10, 0x07, 0x01, 0x00, 0x01, 0x00])),
    null,
  );
  assert.equal(
    parse1812DirectStatusFrame(Buffer.from([0x10, 0x10, 0x07, 0x01, 0x00, 0x02, 0x00])),
    null,
  );
  assert.equal(
    parse1812DirectStatusFrame(Buffer.from([0x10, 0x10, 0x07, 0x01, 0x00, 0x01, 0x01])),
    null,
  );
});

test('checkRelays1812Direct authenticates BE Master Code, reads status, sends 01 0C 03, and closes', async () => {
  const srv = await startMockRelayServer((frame, socket) => {
    if (frame.equals(RELAY_1812_AUTH_FRAME)) socket.write(makeAuthReply(1234));
    else if (frame.equals(RELAY_1812_STATUS_FRAME)) socket.write(makeStatusReply(0x82, 0x10));
  });
  try {
    const relays = await checkRelays1812Direct(GATE, defaultOptions());
    assert.equal(relays.length, 8);
    assert.deepEqual(relays[0], { relay: 0, code: '1', state: 'On' });
    assert.deepEqual(relays[1], { relay: 1, code: '0', state: 'Off' });
    assert.deepEqual(relays[3], { relay: 3, code: '2', state: 'Unknown' });
    assert.deepEqual(relays[6], { relay: 6, code: '1', state: 'On' });

    assert.equal(srv.connectCalls.length, 1);
    assert.deepEqual(srv.connectCalls[0], { host: TEST_IP, port: TEST_PORT, family: 4 });
    const s0 = must(srv.sessions[0]);
    await s0.closed;
    assert.equal(s0.disconnects, 1);
    assert.deepEqual(s0.frames, [
      RELAY_1812_AUTH_FRAME,
      RELAY_1812_STATUS_FRAME,
      RELAY_1812_DISCONNECT_FRAME,
    ]);
  } finally {
    await srv.close();
  }
});

test('Master Code mismatch is non-retryable (403) and still sends 01 0C 03 and closes', async () => {
  const srv = await startMockRelayServer((frame, socket) => {
    if (frame.equals(RELAY_1812_AUTH_FRAME)) socket.write(makeAuthReply(9999));
  });
  try {
    await assert.rejects(
      checkRelays1812Direct(GATE, defaultOptions()),
      (err: Error & { status?: number }) => {
        assert.equal(err.status, 403);
        assert.match(err.message, /master code mismatch/i);
        return true;
      },
    );
    const s0 = must(srv.sessions[0]);
    await s0.closed;
    assert.equal(s0.disconnects, 1);
    assert.deepEqual(s0.frames, [RELAY_1812_AUTH_FRAME, RELAY_1812_DISCONNECT_FRAME]);
  } finally {
    await srv.close();
  }
});

test('expansionRelayCount is read from readBaseFile (base copy); null or out-of-range defaults to 6 (8 relays)', async () => {
  const srv = await startMockRelayServer((frame, socket) => {
    if (frame.equals(RELAY_1812_AUTH_FRAME)) socket.write(makeAuthReply(1234));
    else if (frame.equals(RELAY_1812_STATUS_FRAME)) socket.write(makeStatusReply(0x00, 0x00));
  });
  try {
    const requested: Array<{ phone: string; name: string }> = [];
    const r2 = await checkRelays1812Direct(
      GATE,
      defaultOptions({
        readBaseFile: async (phone, name) => {
          requested.push({ phone, name });
          return makeBaseData(2);
        },
      }),
    );
    assert.equal(r2.length, 4);
    assert.deepEqual(requested, [{ phone: GATE.phoneNumber, name: DATA1812_FILE }]);

    const rNull = await checkRelays1812Direct(
      GATE,
      defaultOptions({ readBaseFile: async () => null }),
    );
    assert.equal(rNull.length, 8);

    const rOor = await checkRelays1812Direct(
      GATE,
      defaultOptions({ readBaseFile: async () => makeBaseData(0xff) }),
    );
    assert.equal(rOor.length, 8);

    for (const session of srv.sessions) {
      await session.closed;
      assert.equal(session.disconnects, 1);
    }
    assert.equal(srv.sessions.length, 3);
  } finally {
    await srv.close();
  }
});

test('controlRelays1812Direct sends Hold/Release only for differing relays and confirms with follow-up 01 10 03', async () => {
  let stateByte = 0x80; // relay 0 already On, relay 1 Off
  const srv = await startMockRelayServer((frame, socket) => {
    if (frame.equals(RELAY_1812_AUTH_FRAME)) socket.write(makeAuthReply(1234));
    else if (frame.equals(RELAY_1812_STATUS_FRAME)) socket.write(makeStatusReply(stateByte, 0x00));
    else if (frame[1] === 0x11) {
      if (frame[3] === 0x01) stateByte |= must(frame[4]);
      else stateByte &= ~must(frame[4]);
      socket.write(makeAckReply(0x11, 0x00));
    }
  });
  try {
    const result = await controlRelays1812Direct(GATE, { 0: true, 1: true }, defaultOptions());
    assert.equal(must(result.before[0]).code, '1');
    assert.equal(must(result.before[1]).code, '0');
    assert.equal(must(result.after[0]).code, '1');
    assert.equal(must(result.after[1]).code, '1');

    const s0 = must(srv.sessions[0]);
    await s0.closed;
    assert.deepEqual(s0.frames, [
      RELAY_1812_AUTH_FRAME,
      RELAY_1812_STATUS_FRAME,
      build1812RelayCommandFrame(1, true),
      RELAY_1812_STATUS_FRAME,
      RELAY_1812_DISCONNECT_FRAME,
    ]);
  } finally {
    await srv.close();
  }
});

test('knownCurrent skips pre-read and verifyAfter: false skips follow-up 01 10 03 without fabricating On/Off', async () => {
  const srv = await startMockRelayServer((frame, socket) => {
    if (frame.equals(RELAY_1812_AUTH_FRAME)) socket.write(makeAuthReply(1234));
    else if (frame[1] === 0x11) socket.write(makeAckReply(0x11, 0x00));
  });
  try {
    const known = [
      { relay: 0, code: '0', state: 'Off' },
      { relay: 1, code: '0', state: 'Off' },
    ];
    const result = await controlRelays1812Direct(GATE, { 0: true }, defaultOptions(), {
      knownCurrent: known,
      verifyAfter: false,
    });
    // Unverified changed relay is marked Unknown ('2'), never fabricated as '1'/'On'.
    assert.deepEqual(result.after[0], { relay: 0, code: '2', state: 'Unknown' });
    assert.deepEqual(result.after[1], { relay: 1, code: '0', state: 'Off' });

    const s0 = must(srv.sessions[0]);
    await s0.closed;
    assert.deepEqual(s0.frames, [
      RELAY_1812_AUTH_FRAME,
      build1812RelayCommandFrame(0, true),
      RELAY_1812_DISCONNECT_FRAME,
    ]);
  } finally {
    await srv.close();
  }
});

test('0x16 command reply re-polls 01 10 03 and succeeds when target relay changed (even with verifyAfter: false)', async () => {
  let cmdSeen = false;
  const srv = await startMockRelayServer((frame, socket) => {
    if (frame.equals(RELAY_1812_AUTH_FRAME)) socket.write(makeAuthReply(1234));
    else if (frame[1] === 0x11) {
      cmdSeen = true;
      socket.write(makeAckReply(0x16, 0x00));
    } else if (frame.equals(RELAY_1812_STATUS_FRAME)) {
      socket.write(makeStatusReply(cmdSeen ? 0x80 : 0x00, 0x00));
    }
  });
  try {
    const known = [
      { relay: 0, code: '0', state: 'Off' },
      { relay: 1, code: '0', state: 'Off' },
    ];
    const result = await controlRelays1812Direct(GATE, { 0: true }, defaultOptions(), {
      knownCurrent: known,
      verifyAfter: false,
    });
    assert.equal(must(result.after[0]).code, '1');
    assert.equal(must(result.after[0]).state, 'On');

    const s0 = must(srv.sessions[0]);
    await s0.closed;
    assert.deepEqual(s0.frames, [
      RELAY_1812_AUTH_FRAME,
      build1812RelayCommandFrame(0, true),
      RELAY_1812_STATUS_FRAME, // triggered by 0x16; real status confirms relay 0 is On
      RELAY_1812_DISCONNECT_FRAME,
    ]);
  } finally {
    await srv.close();
  }
});

test('0x16 followed by unchanged 01 10 03 status resends 01 11 05 and succeeds on ACK', async () => {
  let cmdCount = 0;
  let stateByte = 0x00;
  const srv = await startMockRelayServer((frame, socket) => {
    if (frame.equals(RELAY_1812_AUTH_FRAME)) socket.write(makeAuthReply(1234));
    else if (frame[1] === 0x11) {
      cmdCount += 1;
      if (cmdCount === 1) {
        socket.write(makeAckReply(0x16, 0x00));
      } else {
        stateByte |= must(frame[4]);
        socket.write(makeAckReply(0x11, 0x00));
      }
    } else if (frame.equals(RELAY_1812_STATUS_FRAME)) {
      socket.write(makeStatusReply(stateByte, 0x00));
    }
  });
  try {
    const result = await controlRelays1812Direct(GATE, { 0: true }, defaultOptions());
    assert.equal(cmdCount, 2);
    assert.equal(must(result.after[0]).code, '1');

    const s0 = must(srv.sessions[0]);
    await s0.closed;
    assert.deepEqual(s0.frames, [
      RELAY_1812_AUTH_FRAME,
      RELAY_1812_STATUS_FRAME,
      build1812RelayCommandFrame(0, true),
      RELAY_1812_STATUS_FRAME, // 0x16 re-poll sees relay 0 still Off
      build1812RelayCommandFrame(0, true), // resent after unchanged status
      RELAY_1812_STATUS_FRAME, // follow-up confirm
      RELAY_1812_DISCONNECT_FRAME,
    ]);
  } finally {
    await srv.close();
  }
});

test('0x16 followed by persistently unchanged status exhausts the 4-retry budget with 502 and closes with 01 0C 03', async () => {
  const srv = await startMockRelayServer((frame, socket) => {
    if (frame.equals(RELAY_1812_AUTH_FRAME)) socket.write(makeAuthReply(1234));
    else if (frame[1] === 0x11) socket.write(makeAckReply(0x16, 0x00));
    else if (frame.equals(RELAY_1812_STATUS_FRAME)) socket.write(makeStatusReply(0x00, 0x00));
  });
  try {
    const known = [{ relay: 0, code: '0', state: 'Off' }];
    await assert.rejects(
      controlRelays1812Direct(GATE, { 0: true }, defaultOptions(), { knownCurrent: known }),
      { status: 502 },
    );
    const s0 = must(srv.sessions[0]);
    await s0.closed;
    // 4 retries consumed across 2x (0x16 + unchanged), then 3rd 0x16 exhausts the shared budget.
    assert.deepEqual(s0.frames, [
      RELAY_1812_AUTH_FRAME,
      build1812RelayCommandFrame(0, true),
      RELAY_1812_STATUS_FRAME,
      build1812RelayCommandFrame(0, true),
      RELAY_1812_STATUS_FRAME,
      build1812RelayCommandFrame(0, true),
      RELAY_1812_DISCONNECT_FRAME,
    ]);
    assert.equal(s0.disconnects, 1);
  } finally {
    await srv.close();
  }
});

test('maxRelaysFromData1812 and requireGateMasterCode enforce shared 1812 bounds and 4-digit rule', () => {
  assert.equal(maxRelaysFromData1812(null), 8);
  assert.equal(maxRelaysFromData1812(undefined), 8);
  assert.equal(maxRelaysFromData1812(Buffer.alloc(10)), 8);
  assert.equal(maxRelaysFromData1812(makeBaseData(0)), 2);
  assert.equal(maxRelaysFromData1812(makeBaseData(3)), 5);
  assert.equal(maxRelaysFromData1812(makeBaseData(6)), 8);
  assert.equal(maxRelaysFromData1812(makeBaseData(7)), 8);
  assert.equal(maxRelaysFromData1812(makeBaseData(0xff)), 8);

  assert.equal(requireGateMasterCode('0042'), '0042');
  assert.equal(requireGateMasterCode(' 1234 '), '1234');
  for (const bad of ['', '123', '12345', 'abcd', undefined, null]) {
    assert.throws(() => requireGateMasterCode(bad), { status: 409 });
  }
});

test('scrubLinkTargets scrubs IPv4, bracketed/bare IPv6, hostname:port, serial paths, preserves JSON arrays, and runs linearly', () => {
  assert.equal(
    scrubLinkTargets('connect ECONNREFUSED 192.168.1.50:1500'),
    'connect ECONNREFUSED [gate address]',
  );
  assert.equal(scrubLinkTargets('connect 10.0.0.5 failed'), 'connect [gate address] failed');
  assert.equal(scrubLinkTargets('connect [2001:db8::1] failed'), 'connect [gate address] failed');
  assert.equal(
    scrubLinkTargets('connect [2001:db8::1]:1500 failed'),
    'connect [gate address] failed',
  );
  assert.equal(scrubLinkTargets('connect [::1]:22 failed'), 'connect [gate address] failed');
  assert.equal(
    scrubLinkTargets('connect [::ffff:192.168.1.50]:1040 failed'),
    'connect [gate address] failed',
  );
  assert.equal(
    scrubLinkTargets('blocked fe80::1 and ::1 and 2001:db8::1'),
    'blocked [gate address] and [gate address] and [gate address]',
  );
  assert.equal(scrubLinkTargets('blocked ::ffff:192.168.1.50:1500'), 'blocked [gate address]');
  assert.equal(
    scrubLinkTargets('connect gate.example.test:1500 timed out'),
    'connect [gate address] timed out',
  );
  assert.equal(
    scrubLinkTargets('open /dev/ttyUSB0 or COM3 failed'),
    'open [gate address] or [gate address] failed',
  );
  assert.equal(scrubLinkTargets('12:34:56 Connected'), '12:34:56 Connected');

  // Bracketed JSON arrays and non-IPv6 tokens must pass through untouched.
  for (const keep of ['[0]', '[1,31]', '[12]', '{"names.bin":[0],"phone.bin":[1,31]}']) {
    assert.equal(scrubLinkTargets(keep), keep);
  }

  const pathological = `${':'.repeat(50_000)} and [${':'.repeat(50_000)}] and ${'a:'.repeat(25_000)}`;
  const start = performance.now();
  const scrubbed = scrubLinkTargets(pathological);
  const elapsedMs = performance.now() - start;
  assert.equal(scrubbed, pathological);
  assert.ok(elapsedMs < 200, `Expected linear time < 200ms, took ${elapsedMs.toFixed(1)}ms`);
});

test('retry budget exhausts after 4 retries on malformed status replies and still sends 01 0C 03', async () => {
  const srv = await startMockRelayServer((frame, socket) => {
    if (frame.equals(RELAY_1812_AUTH_FRAME)) socket.write(makeAuthReply(1234));
    else if (frame.equals(RELAY_1812_STATUS_FRAME))
      socket.write(Buffer.from([0x10, 0x10, 0x07, 0x01, 0x00, 0x99, 0x00]));
  });
  try {
    await assert.rejects(checkRelays1812Direct(GATE, defaultOptions()), { status: 502 });
    const s0 = must(srv.sessions[0]);
    await s0.closed;
    const statusCount = s0.frames.filter((f) => f.equals(RELAY_1812_STATUS_FRAME)).length;
    assert.equal(statusCount, 5); // 1 initial attempt + 4 retries
    assert.equal(s0.disconnects, 1);
  } finally {
    await srv.close();
  }
});

test('per-frame read timeout retries up to 4 times then fails with 502 and closes with 01 0C 03', async () => {
  const srv = await startMockRelayServer((frame, socket) => {
    if (frame.equals(RELAY_1812_AUTH_FRAME)) socket.write(makeAuthReply(1234));
    // Intentionally stay silent for 01 10 03.
  });
  try {
    await assert.rejects(
      checkRelays1812Direct(
        GATE,
        defaultOptions({ timing: { connectTimeoutMs: 500, readTimeoutMs: 40, maxRetries: 4 } }),
      ),
      { status: 502 },
    );
    const s0 = must(srv.sessions[0]);
    await s0.closed;
    const statusCount = s0.frames.filter((f) => f.equals(RELAY_1812_STATUS_FRAME)).length;
    assert.equal(statusCount, 5);
    assert.equal(s0.disconnects, 1);
  } finally {
    await srv.close();
  }
});

test('SSRF: DNS resolving to one public + one blocked IP, private IPs, and port 1500 not in allowedPorts are rejected', async () => {
  let connected = false;
  const realCreate = net.createConnection;
  net.createConnection = (..._args: unknown[]) => {
    connected = true;
    throw new Error('should never connect');
  };
  try {
    const mixedLookup: LookupFn = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ];
    await assert.rejects(
      checkRelays1812Direct(
        { ...GATE, netHost: TEST_HOST },
        defaultOptions({ lookup: mixedLookup }),
      ),
      { status: 403 },
    );
    await assert.rejects(
      checkRelays1812Direct({ ...GATE, netHost: '169.254.169.254' }, defaultOptions()),
      { status: 403 },
    );
    await assert.rejects(
      checkRelays1812Direct({ ...GATE, netHost: '192.168.1.50' }, defaultOptions()),
      { status: 403 },
    );
    await assert.rejects(
      checkRelays1812Direct(
        GATE,
        defaultOptions({ network: { ...NET_CFG, allowedPorts: [1040] } }),
      ),
      { status: 403 },
    );
    assert.equal(connected, false);
  } finally {
    net.createConnection = realCreate;
  }
});

test('port 1500 succeeds when added to allowedPorts, and socket errors scrub IP/port from public message', async () => {
  const realCreate = net.createConnection;
  net.createConnection = () => {
    const sock = new net.Socket();
    queueMicrotask(() =>
      sock.emit(
        'error',
        Object.assign(new Error(`connect ECONNREFUSED ${TEST_IP}:1500`), { code: 'ECONNREFUSED' }),
      ),
    );
    return sock;
  };
  try {
    await assert.rejects(
      checkRelays1812Direct(GATE, defaultOptions()),
      (err: Error & { status?: number; detail?: string }) => {
        assert.equal(err.status, 502);
        assert.ok(!err.message.includes(TEST_IP));
        assert.ok(!err.message.includes('1500'));
        assert.ok((err.detail ?? '').includes(TEST_IP));
        return true;
      },
    );
  } finally {
    net.createConnection = realCreate;
  }
});
