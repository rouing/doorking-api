// Direct gate links (network_tcp / rs232): SSRF and serial-device validation, the shared connection lock, and the
// routes that add and change direct and dual-panel gates.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import * as dk from '../index.ts';
import { Application } from '../web/app.ts';
import { createFastifyServer } from '../web/requests.ts';
import type { Modules } from '../web/modules.ts';
import { route } from '../web/routing.ts';
import { openSerialStream, validateSerialTarget } from '../src/transports/serial-stream.ts';
import { pullResidentsImage } from '@rouing/doorking-protocol/series30';
import {
  byteStreamOf,
  linkError,
  MAX_BUFFER_BYTES,
  type DuplexLike,
} from '../src/transports/node-stream.ts';
import { EventEmitter } from 'node:events';
import { createLockManager } from '../web/jobs/lock-manager.ts';
import { createTransfers } from '../web/jobs/transfers.ts';
import type { JobsDeps } from '../web/jobs/transfers-core.ts';
import { createPhoneQueue, type Gate } from '../web/context.ts';
import { must } from './helpers/assert.ts';
import { holdAfterLoads } from './helpers/hold-query.ts';

type NetCfg = dk.TransportsConfig['network'];
const NET: NetCfg = {
  enabled: true,
  allowPrivateIps: false,
  allowedCidrs: [],
  allowedPorts: [1040],
};
const SERIAL: dk.TransportsConfig['serial'] = { enabled: true, allowedDevices: [] };
const status = (code: number) => (err: Error & { status?: number }) => err.status === code;
const FAST: Partial<dk.Series30Timing> = {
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
  sessionRetries: 1,
};

// ---------------------------------------------------------------------------------------------------------------
// SSRF

test('validateNetworkTarget: loopback, link-local/metadata, unspecified and CGNAT are blocked; private needs opting in', async () => {
  const blocked = [
    '127.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
    '169.254.169.254',
    '::ffff:169.254.169.254',
    'fe80::1',
    '0.0.0.0',
    '::',
    '224.0.0.1',
    '255.255.255.255',
    'fd00:ec2::254',
    '100.64.0.1',
    '192.168.1.50',
    '10.1.2.3',
    'fd12:3456::1',
  ];
  for (const host of blocked)
    await assert.rejects(dk.validateNetworkTarget(host, 1040, NET), status(403), host);
  assert.deepEqual(await dk.validateNetworkTarget('8.8.8.8', 1040, NET), {
    ip: '8.8.8.8',
    family: 4,
    port: 1040,
  });
  assert.deepEqual(await dk.validateNetworkTarget('[2001:4860::8888]', 1040, NET), {
    ip: '2001:4860::8888',
    family: 6,
    port: 1040,
  });

  const lan = { ...NET, allowPrivateIps: true };
  assert.equal((await dk.validateNetworkTarget('192.168.1.50', 1040, lan)).ip, '192.168.1.50');
  assert.equal((await dk.validateNetworkTarget('::ffff:10.0.0.9', 1040, lan)).ip, '10.0.0.9');
  for (const host of ['127.0.0.1', '::ffff:169.254.169.254', '100.64.0.1'])
    await assert.rejects(dk.validateNetworkTarget(host, 1040, lan), status(403), host);

  // allowedCidrs: every address must be inside one, and it opens CGNAT / private ranges but never the hard blocks.
  const cidr = {
    ...NET,
    allowedCidrs: ['192.168.1.0/24', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16'],
  };
  assert.equal((await dk.validateNetworkTarget('192.168.1.50', 1040, cidr)).ip, '192.168.1.50');
  assert.equal((await dk.validateNetworkTarget('100.64.0.1', 1040, cidr)).ip, '100.64.0.1');
  for (const host of ['192.168.2.1', '8.8.8.8', '127.0.0.1', '169.254.169.254'])
    await assert.rejects(dk.validateNetworkTarget(host, 1040, cidr), status(403), host);

  // Ports, switches and bad hosts.
  await assert.rejects(dk.validateNetworkTarget('8.8.8.8', 5432, NET), status(403));
  await assert.rejects(dk.validateNetworkTarget('8.8.8.8', 70000, NET), status(400));
  await assert.rejects(
    dk.validateNetworkTarget('8.8.8.8', 1040, { ...NET, enabled: false }),
    status(403),
  );
  await assert.rejects(dk.validateNetworkTarget('bad host!', 1040, NET), status(400));
});

test('validateNetworkTarget: hostnames resolve once, every address is vetted, and the first is pinned', async () => {
  const lookups: string[] = [];
  const lookup =
    (answer: string[]): dk.LookupFn =>
    async (host) => {
      lookups.push(host);
      return answer.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    };
  assert.deepEqual(
    await dk.validateNetworkTarget('gate.example.com', 1040, NET, lookup(['93.184.216.34'])),
    { ip: '93.184.216.34', family: 4, port: 1040 },
  );
  await assert.rejects(
    dk.validateNetworkTarget(
      'rebind.example.com',
      1040,
      NET,
      lookup(['93.184.216.34', '127.0.0.1']),
    ),
    status(403),
  );
  await assert.rejects(
    dk.validateNetworkTarget('meta.example.com', 1040, NET, lookup(['::ffff:169.254.169.254'])),
    status(403),
  );
  await assert.rejects(
    dk.validateNetworkTarget('none.example.com', 1040, NET, lookup([])),
    status(400),
  );
  await assert.rejects(
    dk.validateNetworkTarget('fail.example.com', 1040, NET, async () => {
      throw new Error('ENOTFOUND');
    }),
    status(400),
  );
  assert.equal(lookups.length, 4);
});

// ---------------------------------------------------------------------------------------------------------------
// Serial

test('validateSerialTarget: tty/COM names only, symlinks resolved and re-checked, allowedDevices, 9600/19200 baud', async () => {
  const links: Record<string, string> = {
    '/dev/ttyUSB0': '/dev/ttyUSB0',
    '/dev/ttyS9': '/etc/shadow',
    '/dev/ttyACM1': '/dev/ttyUSB0',
  };
  const realpath: dk.TransportHooks['realpath'] = async (p) => {
    const target = links[p];
    if (target === undefined) throw new Error('ENOENT');
    return target;
  };
  const validate = (
    d: string,
    b: number | undefined,
    c: dk.TransportsConfig['serial'],
    r: dk.TransportHooks['realpath'],
  ) => validateSerialTarget(d, b, c, r, /^COM/.test(d) ? 'win32' : 'linux');
  assert.deepEqual(await validate('/dev/ttyUSB0', undefined, SERIAL, realpath), {
    device: '/dev/ttyUSB0',
    baud: 19200,
  });
  assert.deepEqual(await validate('/dev/ttyACM1', 9600, SERIAL, realpath), {
    device: '/dev/ttyUSB0',
    baud: 9600,
  });
  assert.deepEqual(await validate('COM3', 19200, SERIAL, realpath), {
    device: 'COM3',
    baud: 19200,
  });
  await assert.rejects(validate('/dev/ttyS9', 19200, SERIAL, realpath), status(403));
  await assert.rejects(validate('/dev/ttyUSB7', 19200, SERIAL, realpath), status(400));
  for (const bad of [
    '/etc/passwd',
    '/dev/sda',
    '/dev/ttyUSB0/../sda',
    'COM',
    '../dev/ttyUSB0',
    '/dev/tty0',
  ]) {
    await assert.rejects(validate(bad, 19200, SERIAL, realpath), status(400), bad);
  }
  await assert.rejects(validate('/dev/ttyUSB0', 115200, SERIAL, realpath), status(400));
  await assert.rejects(
    validate('/dev/ttyUSB0', 19200, { ...SERIAL, enabled: false }, realpath),
    status(403),
  );
  const only = { enabled: true, allowedDevices: ['/dev/ttyACM1', 'COM4'] };
  assert.equal((await validate('/dev/ttyUSB0', 19200, only, realpath)).device, '/dev/ttyUSB0');
  await assert.rejects(validate('COM3', 19200, only, realpath), status(403));
  await assert.rejects(
    validate(
      '/dev/ttyUSB0',
      19200,
      { enabled: true, allowedDevices: ['/dev/ttyS0'] },
      async (p) => p,
    ),
    status(403),
  );
  // COM ports exist only on Windows, /dev/tty devices only elsewhere.
  await assert.rejects(validateSerialTarget('COM3', 19200, SERIAL, realpath, 'linux'), status(400));
  await assert.rejects(
    validateSerialTarget('/dev/ttyUSB0', 19200, SERIAL, realpath, 'win32'),
    status(400),
  );
  // Refusals never name the device in the message (job logs and non-admins see it); detail keeps it for admins.
  await assert.rejects(
    validate('/dev/ttyS9', 19200, SERIAL, realpath),
    (err: Error & { detail?: string }) =>
      !/ttyS9|shadow/.test(err.message) && /ttyS9/.test(err.detail ?? ''),
  );
});

test("openSerialStream: a missing 'serialport' package is a clear 503; options are 8N1 with RTS/CTS", async () => {
  await assert.rejects(
    openSerialStream({ device: '/dev/ttyUSB0', baud: 19200 }),
    (err: Error & { status?: number }) =>
      err.status === 503 && /optional 'serialport' package/.test(err.message),
  );
  let opened: Record<string, unknown> | null = null;
  class FakePort {
    constructor(options: Record<string, unknown>) {
      opened = options;
    }
    open(cb: (err?: Error | null) => void) {
      cb(new Error('Permission denied'));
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
    off() {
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
  const loader = (async () => FakePort) as unknown as Parameters<typeof openSerialStream>[1];
  await assert.rejects(
    openSerialStream({ device: '/dev/ttyUSB0', baud: 9600 }, loader),
    status(502),
  );
  assert.deepEqual(opened, {
    path: '/dev/ttyUSB0',
    baudRate: 9600,
    dataBits: 8,
    stopBits: 1,
    parity: 'none',
    rtscts: true,
    autoOpen: false,
  });
  await assert.rejects(
    openSerialStream({ device: '/dev/ttyUSB0', baud: 9600 }, loader, 1000, { rtscts: false }),
    status(502),
  );
  assert.deepEqual(opened, {
    path: '/dev/ttyUSB0',
    baudRate: 9600,
    dataBits: 8,
    stopBits: 1,
    parity: 'none',
    rtscts: false,
    autoOpen: false,
  });
});

test('openSerialStream: an open that never completes times out (port closed) and an error before open rejects cleanly', async () => {
  let closed = 0;
  let listeners = 0;
  class HangingPort extends EventEmitter {
    constructor(_options: Record<string, unknown>) {
      super();
    }
    open(_cb: (err?: Error | null) => void) {
      listeners = this.listenerCount('error');
    }
    write(_d: Uint8Array, cb?: (err?: Error | null) => void) {
      cb?.();
      return true;
    }
    close(cb: () => void) {
      closed++;
      cb();
    }
    destroy() {
      /* noop */
    }
  }
  const hanging = (async () => HangingPort) as unknown as Parameters<typeof openSerialStream>[1];
  const started = Date.now();
  await assert.rejects(
    openSerialStream({ device: '/dev/ttyUSB0', baud: 19200 }, hanging, 30),
    (err: Error & { status?: number }) =>
      err.status === 502 && /timed out/.test(err.message) && !/ttyUSB0/.test(err.message),
  );
  assert.ok(Date.now() - started < 1000);
  assert.equal(listeners, 1, 'an error listener is attached before open()');
  assert.equal(closed, 1);

  let remainingListeners: number | undefined;
  class ErrorPort extends HangingPort {
    override open(_cb: (err?: Error | null) => void) {
      this.emit('error', new Error('EACCES /dev/ttyUSB0'));
      remainingListeners = this.listenerCount('error');
    }
  }
  await assert.rejects(
    openSerialStream({ device: '/dev/ttyUSB0', baud: 19200 }, async () => ErrorPort, 1000),
    (err: Error & { status?: number; detail?: string }) =>
      err.status === 502 && !/ttyUSB0/.test(err.message) && /EACCES/.test(err.detail ?? ''),
  );
  assert.equal(remainingListeners, 0, 'the temporary error listener is removed');
});

// ---------------------------------------------------------------------------------------------------------------
// The duplex adapter

/** A duplex double: emit data/error/close at will; writes complete only when completeWrites is set. */
class FakeDuplex extends EventEmitter implements DuplexLike {
  destroyed = 0;
  completeWrites = true;
  write(_data: Uint8Array, cb: (err?: Error | null) => void) {
    if (this.completeWrites) cb();
    return true;
  }
  destroy() {
    this.destroyed++;
  }
}

test('byteStreamOf: chunks are queued and read in order across chunk boundaries', async () => {
  const duplex = new FakeDuplex();
  const stream = byteStreamOf(duplex, async () => {});
  duplex.emit('data', Uint8Array.of(1, 2, 3));
  duplex.emit('data', Uint8Array.of(4, 5));
  assert.deepEqual([...(await stream.read(2, 0))], [1, 2]);
  assert.deepEqual([...(await stream.read(10, 0))], [3, 4, 5]);
  assert.equal((await stream.read(1, 0)).length, 0);
});

test('byteStreamOf: receiving more than MAX_BUFFER_BYTES unread fails the stream and destroys the link', async () => {
  const duplex = new FakeDuplex();
  const stream = byteStreamOf(duplex, async () => {});
  duplex.emit('data', new Uint8Array(MAX_BUFFER_BYTES));
  assert.equal(duplex.destroyed, 0);
  duplex.emit('data', new Uint8Array(1));
  assert.equal(duplex.destroyed, 1);
  await assert.rejects(stream.read(1, 0), /exceeded receive buffer limit/);
  await assert.rejects(stream.write(Uint8Array.of(1)), /exceeded receive buffer limit/);
});

test('byteStreamOf: read honours a timeout longer than the operation timeout (relay replies wait 30 s, not 15 s)', async () => {
  const duplex = new FakeDuplex();
  const stream = byteStreamOf(duplex, async () => {}, 20);
  setTimeout(() => duplex.emit('data', Uint8Array.of(0x4f)), 80);
  assert.deepEqual([...(await stream.read(1, 500))], [0x4f]);
  const started = Date.now();
  assert.equal((await stream.read(1, 60)).length, 0);
  assert.ok(Date.now() - started >= 50);
});

test('byteStreamOf: a write pending when the link errors or closes rejects at once; a write timeout destroys the link', async () => {
  const errored = new FakeDuplex();
  errored.completeWrites = false;
  const a = byteStreamOf(errored, async () => {}, 5000);
  const pending = a.write(Uint8Array.of(1));
  errored.emit(
    'error',
    Object.assign(new Error('connect ECONNRESET 192.168.1.50:1040'), { code: 'ECONNRESET' }),
  );
  await assert.rejects(
    pending,
    (err: Error & { status?: number }) =>
      err.status === 502 && /ECONNRESET/.test(err.message) && !/192\.168/.test(err.message),
  );

  const closing = new FakeDuplex();
  closing.completeWrites = false;
  const b = byteStreamOf(closing, async () => {}, 5000);
  const started = Date.now();
  const write = b.write(Uint8Array.of(1));
  closing.emit('close');
  await assert.rejects(write, /closed the connection/);
  assert.ok(Date.now() - started < 1000);

  const stuck = new FakeDuplex();
  stuck.completeWrites = false;
  await assert.rejects(
    byteStreamOf(stuck, async () => {}, 20).write(Uint8Array.of(1)),
    /Timed out writing/,
  );
  assert.equal(stuck.destroyed, 1);
});

test('gateCallFailure / residentGateFailure: client statuses pass through, targets reach admins only, residents get fixed text', () => {
  const blocked = linkError('The gate address is not allowed', 403, '192.168.1.50:1040 (private)');
  assert.deepEqual(dk.gateCallFailure(blocked), {
    status: 403,
    error: 'The gate address is not allowed',
  });
  assert.match(dk.gateCallFailure(blocked, { admin: true }).error, /192\.168\.1\.50:1040/);
  assert.equal(dk.gateCallFailure(Object.assign(new Error('x'), { status: 503 })).status, 503);
  assert.equal(dk.gateCallFailure(Object.assign(new Error('x'), { status: 400 })).status, 400);
  assert.equal(dk.gateCallFailure(Object.assign(new Error('x'), { status: 500 })).status, 502);
  for (const [message, status, code] of [
    [dk.BRIDGE_OFFLINE, 503, 'BRIDGE_OFFLINE'],
    [dk.BRIDGE_NOT_READY, 503, 'BRIDGE_NOT_READY'],
    [dk.BRIDGE_BUSY, 503, 'BRIDGE_BUSY'],
    [dk.BRIDGE_IN_USE, 409, 'BRIDGE_IN_USE'],
    [dk.BRIDGE_RADIO_UPDATE_MODE, 409, 'BRIDGE_RADIO_UPDATE_MODE'],
  ] as const) {
    assert.deepEqual(dk.gateCallFailure(linkError(message, status, undefined, code)), {
      status,
      error: message,
      code,
    });
  }
  assert.deepEqual(
    dk.gateCallFailure(linkError(dk.BRIDGE_NO_ACK, 502, undefined, 'BRIDGE_NO_ACK')),
    {
      status: 502,
      error: dk.BRIDGE_NO_ACK,
    },
  );
  assert.deepEqual(
    dk.gateCallFailure(
      Object.assign(new Error('boom'), { status: 503, code: 'RATE_LIMIT_EXCEEDED' }),
    ),
    { status: 503, error: 'boom' },
  );
  const raw = dk.gateCallFailure(
    new Error('connect ECONNREFUSED 10.0.0.5:1040 via /dev/ttyUSB0 or [fd00::1]:1040'),
  );
  assert.equal(raw.status, 502);
  assert.doesNotMatch(raw.error, /10\.0\.0\.5|ttyUSB0|fd00/);
  assert.deepEqual(dk.residentGateFailure({ status: 403, error: 'x' }), {
    status: 403,
    error: 'Direct gate connections are disabled for this gate on this server',
  });
  assert.deepEqual(dk.residentGateFailure({ status: 503, error: 'x' }), {
    status: 503,
    error: 'The gate serial driver is not available on this server',
  });
  assert.deepEqual(
    dk.residentGateFailure({ status: 502, error: 'connect ECONNREFUSED 10.0.0.5:1040' }),
    { status: 502, error: 'Could not reach the gate' },
  );
  assert.deepEqual(
    dk.residentGateFailure({ status: 409, error: 'A gate connection is already running' }),
    { status: 409, error: 'A gate connection is already running' },
  );
});

test('lockKeyOf: TCP host:port, serial device, or the DKS login', () => {
  assert.equal(
    dk.lockKeyOf({ connType: 'network_tcp', netHost: ' Gate.Example.COM ', netPort: 1041 }),
    'tcp:gate.example.com:1041',
  );
  assert.equal(
    dk.lockKeyOf({ connType: 'network_tcp', systemFamily: 'series30', netHost: '10.0.0.5' }),
    'tcp:10.0.0.5:1040',
  );
  // One canonical form whatever the spelling, so no spelling bypasses the per-target lock.
  assert.equal(
    dk.lockKeyOf({ connType: 'network_tcp', systemFamily: 'series30', netHost: '::ffff:10.0.0.5' }),
    'tcp:10.0.0.5:1040',
  );
  assert.equal(
    dk.lockKeyOf({
      connType: 'network_tcp',
      systemFamily: 'series30',
      netHost: '[2001:0DB8::0001]',
    }),
    'tcp:2001:db8::1:1040',
  );
  assert.equal(
    dk.lockKeyOf({
      connType: 'network_tcp',
      systemFamily: 'series30',
      netHost: 'gate.example.com.',
    }),
    dk.lockKeyOf({
      connType: 'network_tcp',
      systemFamily: 'series30',
      netHost: 'GATE.example.com',
    }),
  );
  assert.equal(dk.lockKeyOf({ connType: 'network_tcp', netHost: '  ' }), '');
  assert.equal(dk.lockKeyOf({ connType: 'rs232', serialDevice: 'com3' }, 'win32'), 'serial:COM3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-tty-'));
  try {
    fs.writeFileSync(path.join(dir, 'ttyUSB0'), '');
    fs.symlinkSync(path.join(dir, 'ttyUSB0'), path.join(dir, 'by-id'));
    assert.equal(
      dk.lockKeyOf({ connType: 'rs232', serialDevice: path.join(dir, 'by-id') }, 'linux'),
      `serial:${fs.realpathSync(path.join(dir, 'ttyUSB0'))}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // checkGateLink stores the canonical host, so the saved target and the lock key agree.
  assert.equal(
    dk.checkGateLink(
      { netHost: '[::FFFF:192.168.1.50]', dksUser: '', dksPassword: '' },
      'network_tcp',
      'series30',
    ).netHost,
    '192.168.1.50',
  );
  assert.throws(
    () =>
      dk.checkGateLink(
        { netHost: 'a[b]c', dksUser: '', dksPassword: '' },
        'network_tcp',
        'series30',
      ),
    status(400),
  );
  // A System Phone equal to the gate's own key is redundant and cleared.
  const saved: dk.GateRecord = {
    phoneNumber: '5550100',
    masterCode: '1234',
    dksUser: 'u',
    dksPassword: 'p',
    addedBy: 'a',
    addedAt: '',
    systemFamily: 'series30',
    boardInfo: null,
    boardModel: null,
    boardRevision: null,
    memPlus: null,
    dkCloudEnabled: false,
    connType: 'dks_voip',
  };
  assert.equal(dk.mergeGateLogin(saved, { dksPhone: '5550100' }).link.dksPhone, null);
  assert.equal(dk.mergeGateLogin(saved, { dksPhone: '5550199' }).link.dksPhone, '5550199');
  assert.equal(
    dk.lockKeyOf({ connType: 'rs232', serialDevice: '/dev/ttyUSB0' }),
    'serial:/dev/ttyUSB0',
  );
  assert.equal(
    dk.lockKeyOf({ connType: 'local_serial', phoneNumber: '9001234567' }),
    'local-serial:9001234567',
  );
  assert.equal(dk.lockKeyOf({ connType: 'local_serial' }), 'local-serial:');
  assert.equal(dk.lockKeyOf({ connType: 'dks_voip', user: 'Acct' }), 'dks:acct');
  assert.equal(dk.lockKeyOf({ connType: 'dks_cellular', user: '' }), '');
  assert.equal(dk.wirePhoneOf({ phoneNumber: '9001234567', dksPhone: '5550100' }), '5550100');
  assert.equal(dk.isClientConnType('local_serial'), true);
  assert.equal(dk.isClientConnType('rs232'), false);
  assert.throws(
    () =>
      dk.createGateTransport(
        {
          phoneNumber: '9001234567',
          masterCode: '1234',
          systemFamily: 'series30',
          connType: 'local_serial',
        },
        {
          client: () => {
            throw new Error('no DKS Cloud');
          },
        },
      ),
    (err: Error & { status?: number }) =>
      err.status === 409 && err.message === dk.LOCAL_SERIAL_ONLY,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// Routes, against a simulated Series-30 board and a fake DKS Cloud

/** A Series-30 board behind every direct link: handshake, 'B' image, 'C' transactions, 'D' send, relays. */
class Board {
  image: Buffer;
  firmware: number;
  protocol = 0x50;
  configPrefix: number[] = [0x41, 0x41, 0x41, 0x41];
  relays = '0'.repeat(19);
  opened: string[] = [];
  holds = new Map<string, Promise<void>>();
  /** When set, opening any link fails with this error. */
  fail: Error | null = null;
  /** When set, the 'G' reply reports the image's download stamps (names 0x15-0x1C) instead of zeros. */
  stampsInG = false;
  constructor(image: Buffer, firmware = 0x31) {
    this.image = Buffer.from(image);
    this.firmware = firmware;
  }
  open = async (gate: dk.TransportGate): Promise<dk.ByteStream> => {
    const key = dk.lockKeyOf(gate);
    this.opened.push(key);
    await this.holds.get(key);
    if (this.fail) throw this.fail;
    let inbox: number[] = [];
    let collect: { cmd: number; need: number; got: number[] } | null = null;
    let recvBuf: Buffer | null = null;
    let recvAt = 0;
    const push = (bytes: Iterable<number>) => {
      for (const b of bytes) inbox.push(b);
    };
    const onByte = (b: number) => {
      if (recvBuf) {
        recvBuf[recvAt++] = b;
        if (recvAt === dk.S30_IMAGE_SIZE) {
          this.image = recvBuf;
          recvBuf = null;
          recvAt = 0;
          push([dk.S30.X]);
        }
        return;
      }
      if (collect) {
        collect.got.push(b);
        if (collect.got.length < collect.need) return;
        const { cmd, got } = collect;
        collect = null;
        if (cmd === dk.S30.I || cmd === dk.S30.F) push([dk.S30.X]);
        else {
          this.relays = dk.unpackRelays(Uint8Array.from(got));
          push([dk.S30.O]);
        }
        return;
      }
      if (b === dk.S30.X) push([dk.S30.X]);
      else if (b === dk.S30.G)
        push([
          this.protocol,
          ...(this.stampsInG ? this.image.subarray(0x15, 0x1d) : [0, 0, 0, 0, 0, 0, 0, 0]),
        ]);
      else if (b === dk.S30.I) collect = { cmd: b, need: 4, got: [] };
      else if (b === dk.S30.A)
        push([...this.configPrefix, 0x00, 0xeb, 0x40, 0, 0, 0, 0, this.firmware]);
      else if (b === dk.S30.F) collect = { cmd: b, need: 6, got: [] };
      else if (b === dk.S30.B) push(this.image);
      else if (b === dk.S30.C) push(Buffer.alloc(dk.S30_TRANSACTIONS_SIZE, 0xff));
      else if (b === dk.S30.D) {
        recvBuf = Buffer.alloc(dk.S30_IMAGE_SIZE);
        recvAt = 0;
      } else if (b === dk.S30.K) push(dk.packRelays(this.relays));
      else if ([dk.S30.M, dk.S30.P, dk.S30.R, dk.S30.T].some((cmd) => cmd === b))
        collect = { cmd: b, need: 3, got: [] };
    };
    return {
      async read(count) {
        const out = inbox.slice(0, count);
        inbox = inbox.slice(out.length);
        await Promise.resolve();
        return Uint8Array.from(out);
      },
      async write(data) {
        for (const b of data) onByte(b);
      },
      async drain() {
        inbox = [];
      },
      async close() {},
    };
  };
}

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as { database?: Record<string, unknown> };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-direct-db-'));
    try {
      const f = path.join(tmp, 'config.json');
      fs.writeFileSync(f, JSON.stringify({ database: raw.database || {} }), { mode: 0o600 });
      const { database } = dk.loadConfig({ file: f, env: {}, args: [] });
      return dk.connectionSettings(database, database.testName);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}
const TEST_DB = testConnection();

// One resident (101) in the given area-code mode; areaCode '' leaves both area-code tables blank.
function syntheticFiles(
  mode: 10 | 255 = 255,
  areaCode = '214',
): { 'names.bin': Buffer; 'phone.bin': Buffer; 'cards.bin': Buffer } {
  const names = Buffer.alloc(64000, 0xff);
  for (const f of dk.GATE_SETTING_FIELDS) {
    if (f.type.maxLength) names.fill(0x20, f.offset, f.offset + f.type.size);
    if (/^sec\d+tz\d(Relays|Floors)$/.test(f.key)) names.fill(0, f.offset, f.offset + f.type.size);
  }
  for (const [from, to] of [
    [0x100, 0x114],
    [0x144, 0x145],
    [0x179, 0x18d],
  ])
    names.fill(0x20, from, to);
  names[0x40] = 3;
  const b = dk.addEntry(
    {
      names,
      phone: Buffer.alloc(30080, 0xff),
      cards: Buffer.alloc(32000, 0xff),
      areaCodeMode: mode,
    },
    {
      directoryCode: '101',
      name: 'Smith, J',
      areaCode,
      phone: '5550101',
      entryCode: '4821',
      securityLevel: 0,
      hidden: false,
      cards: [],
    },
  );
  return { 'names.bin': b.names, 'phone.bin': b.phone, 'cards.bin': b.cards };
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
  raw: string;
}
type Caller = (method: string, url: string, body?: Record<string, unknown>) => Promise<Reply>;

async function withServer(
  fn: (ctx: {
    store: dk.Store;
    board: Board;
    soap: { op: string; body: string }[];
    call: Caller;
    callAs: (username: string) => Promise<Caller>;
  }) => Promise<void>,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-direct-app-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const files = syntheticFiles();
  const board = new Board(dk.packFullHttpBin(files));
  const soap: { op: string; body: string }[] = [];
  const fakeDks = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const op = /\/(\w+)"$/.exec(String(req.headers.soapaction || ''))?.[1] || '';
      soap.push({ op, body });
      const result = (text: string) => res.end(`<${op}Result>${text}</${op}Result>`);
      if (op === 'GetDataFile') {
        const name = /<fileType>([^<]+)<\/fileType>/.exec(body)?.[1] || '';
        const buf = files[name as keyof typeof files];
        if (!buf) {
          res.statusCode = 500;
          return res.end('no such file');
        }
        return result(dk.encodeFileText(buf));
      }
      if (op === 'StartSessionSeries30') return result('sess-1');
      if (op === 'GetSessionStatus') return result('Session Complete: Success');
      if (op === 'GetRelays') return result('0000000000000000000');
      return result('OK');
    });
  });
  await new Promise<void>((r) => fakeDks.listen(0, '127.0.0.1', r));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: { publicHost: 'hub.example.com' },
      dks: {
        url: `http://127.0.0.1:${(fakeDks.address() as net.AddressInfo).port}/DkWebService.asmx`,
      },
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      transports: {
        network: { enabled: true, allowPrivateIps: true, allowedCidrs: [], allowedPorts: [1040] },
        serial: { enabled: true, allowedDevices: ['/dev/ttyUSB0', '/dev/ttyUSB1'] },
      },
    }),
    { mode: 0o600 },
  );
  const app = new Application({
    transportHooks: { openStream: board.open, timing: FAST, realpath: async (p) => p },
    config: dk.loadConfig({ file, env: {}, args: ['--port', '0'] }),
    cameras: dk.createCameraRunner({}),
    mailer: null,
    storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
  });
  await app.start();
  const port = app.port();
  const store = app.db();
  await dk.createUser(store, {
    username: 'admin',
    password: 'correct horse battery staple',
    email: 'admin@example.org',
    createdBy: 'setup',
    mustChangePassword: false,
  });
  const callWith =
    (cookie: string): Caller =>
    (method, url, body) =>
      new Promise((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const headers: Record<string, string | number> = {
          Host: 'hub.example.com',
          Cookie: cookie,
        };
        if (method !== 'GET') headers.Origin = 'https://hub.example.com';
        if (payload !== null)
          Object.assign(headers, {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          });
        const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
          let raw = '';
          res.on('data', (chunk) => {
            raw += chunk;
          });
          res.on('end', () =>
            resolve({
              status: res.statusCode || 0,
              body: raw.startsWith('{') ? (JSON.parse(raw) as Record<string, unknown>) : {},
              raw,
            }),
          );
        });
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
      });
  const call = callWith(`sid=${await dk.createSession(store, 'admin', { strong: true })}`);
  const callAs = async (username: string): Promise<Caller> => {
    await dk.createUser(store, {
      username,
      password: 'correct horse battery staple',
      email: `${username}@example.org`,
      createdBy: 'admin',
      mustChangePassword: false,
    });
    return callWith(`sid=${await dk.createSession(store, username, { strong: true })}`);
  };
  try {
    await fn({ store, board, soap, call, callAs });
  } finally {
    await app.stop('test');
    await new Promise<void>((r) => fakeDks.close(() => r()));
    const cleanup = new pg.Pool(TEST_DB);
    try {
      await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await cleanup.end();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 15000,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const verified = (store: dk.Store, call: Caller, phone: string) =>
  waitFor(async () => {
    const row = await dk.one<{ verified: boolean }>(
      store,
      'SELECT verified FROM managed_gates WHERE phone = $1',
      [phone],
    );
    if (!row?.verified) return false;
    const job = await call('GET', `/api/gates/${phone}/job`);
    return job.status === 200 && job.body.state === 'idle' && job.body.busyElsewhere === false;
  });

test(
  'routes: network_tcp and rs232 gates are added with synthetic keys, never leak their target, and use live relays',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, board, call, callAs }) => {
      const add = { systemFamily: 'series30', masterCode: '1234', gateConfig: {} };
      let staff = 0;
      // Refused targets fail fast without staging a row.
      for (const [body, code] of [
        [{ connType: 'network_tcp', netHost: '127.0.0.1' }, 403],
        [{ connType: 'network_tcp', netHost: '169.254.169.254' }, 403],
        [{ connType: 'network_tcp', netHost: '192.168.1.50', netPort: 5432 }, 403],
        [{ connType: 'network_tcp' }, 400],
        [{ connType: 'rs232', serialDevice: '/etc/passwd' }, 400],
        [{ connType: 'rs232', serialDevice: '/dev/ttyS0' }, 403],
        [{ connType: 'rs232', serialDevice: '/dev/ttyUSB0', serialBaud: 4800 }, 400],
        [{ connType: 'network_tcp', netHost: '192.168.1.50', masterCode: '12' }, 400],
      ] as const) {
        const other = await callAs(`staff${++staff}`);
        assert.equal(
          (await other('POST', '/api/gates', { ...add, ...body })).status,
          code,
          JSON.stringify(body),
        );
      }
      assert.equal((await dk.all(store, 'SELECT phone FROM managed_gates')).length, 0);

      const tcp = await call('POST', '/api/gates', {
        ...add,
        connType: 'network_tcp',
        netHost: '192.168.1.50',
      });
      assert.equal(tcp.status, 202);
      const tcpPhone = String(tcp.body.phoneNumber);
      assert.match(tcpPhone, /^900\d{7}$/);
      await verified(store, call, tcpPhone);
      assert.deepEqual(board.opened, ['tcp:192.168.1.50:1040']);
      const record = must(await dk.getGate(store, tcpPhone));
      assert.deepEqual(
        [record.connType, record.netHost, record.netPort, record.dksUser, record.dksPassword],
        ['network_tcp', '192.168.1.50', 1040, '', ''],
      );

      const ser = await call('POST', '/api/gates', {
        ...add,
        connType: 'rs232',
        serialDevice: '/dev/ttyUSB0',
        serialBaud: 9600,
        dksUser: 'ignored',
        dksPassword: 'ignored',
      });
      assert.equal(ser.status, 202);
      const serPhone = String(ser.body.phoneNumber);
      assert.notEqual(serPhone, tcpPhone);
      await verified(store, call, serPhone);
      assert.equal(must(await dk.getGate(store, serPhone)).dksUser, '');

      // The target is shown to gate admins only.
      const tcpLoginBody = (await call('GET', `/api/gates/${tcpPhone}/login`)).body;
      assert.match(String(tcpLoginBody.revision), /^[0-9a-f]{64}$/);
      const { revision: _tcpRev, ...tcpLoginRest } = tcpLoginBody;
      assert.deepEqual(tcpLoginRest, {
        dksUser: '',
        dksPasswordSet: false,
        connType: 'network_tcp',
        systemFamily: 'series30',
        boardInfo: null,
        netHost: '192.168.1.50',
        netPort: 1040,
        capabilities: dk.capabilitiesFor(
          { connType: 'network_tcp', systemFamily: 'series30' },
          { enable1812Writes: false },
        ),
        boardModel: null,
        boardRevision: null,
        memPlus: null,
        profileCheck: { state: 'unknown', chip: 0xff },
        relayHolds: [],
        firmwareRange: [0x1f, 0x32],
        dkCloudEnabled: false,
        dkCloudEntrySystemId: null,
      });
      const serLogin = (await call('GET', `/api/gates/${serPhone}/login`)).body;
      assert.deepEqual([serLogin.serialDevice, serLogin.serialBaud], ['/dev/ttyUSB0', 9600]);
      for (const url of [
        '/api/gates',
        `/api/gates/${tcpPhone}`,
        `/api/gates/${serPhone}`,
        `/api/portal/gates/${tcpPhone}/me`,
        '/api/session',
      ]) {
        const res = await call('GET', url);
        assert.equal(res.status, 200, url);
        assert.doesNotMatch(
          res.raw,
          /192\.168\.1\.50|ttyUSB|netHost|netPort|serialDevice|serialBaud(?!s)|allowedCidrs|allowedDevices/,
          url,
        );
      }
      const session = (await call('GET', '/api/session')).body;
      assert.deepEqual(session.transports, {
        networkEnabled: true,
        allowedPorts: [1040],
        serialEnabled: true,
        bridgeEnabled: false,
        bridgeHost: null,
        radioUpdateEnabled: false,
        cloudWebEnabled: false,
      });

      // Live relays over the stream: 'K' then 'M'/'P'/'R'/'T' + packed bytes.
      board.relays = '0'.repeat(19);
      const relays = await call('GET', `/api/gates/${tcpPhone}/relays`);
      assert.equal(relays.status, 200);
      board.opened.length = 0;
      const set = await call('PUT', `/api/gates/${tcpPhone}/relays`, { 2: true });
      assert.equal(set.status, 200);
      assert.equal(board.relays[2], '1');
      assert.ok(board.opened.every((key) => key === 'tcp:192.168.1.50:1040'));

      // Changing the target: validated first, then checked by a pull and saved only when it succeeds.
      assert.equal(
        (await call('PUT', `/api/gates/${tcpPhone}/login`, { netHost: '127.0.0.1' })).status,
        403,
      );
      assert.equal(
        (await call('PUT', `/api/gates/${tcpPhone}/login`, { netPort: 2000 })).status,
        403,
      );
      const move = await call('PUT', `/api/gates/${tcpPhone}/login`, { netHost: '192.168.1.51' });
      assert.equal(move.status, 202);
      assert.equal(move.body.checking, true);
      assert.equal(typeof move.body.jobId, 'string');
      assert.match(String(move.body.revision), /^[0-9a-f]{64}$/);
      await waitFor(
        async () =>
          must(await dk.getGate(store, tcpPhone)).netHost === '192.168.1.51' &&
          (await call('GET', `/api/gates/${tcpPhone}/job`)).body.state !== 'running',
      );
      // network_tcp -> rs232 keeps live relays on Series 30: accepted with a timed hold, which keeps its timer.
      const releaseAt = new Date(Date.now() + 3_600_000);
      await dk.recordRelayHold(store, tcpPhone, 1, releaseAt, 'admin');
      const toSerial = await call('PUT', `/api/gates/${tcpPhone}/login`, {
        connType: 'rs232',
        serialDevice: '/dev/ttyUSB1',
      });
      assert.equal(toSerial.status, 202);
      await waitFor(
        async () =>
          must(await dk.getGate(store, tcpPhone)).connType === 'rs232' &&
          (await call('GET', `/api/gates/${tcpPhone}/job`)).body.state !== 'running',
      );
      const moved = must(await dk.getGate(store, tcpPhone));
      assert.deepEqual([moved.serialDevice, moved.netHost], ['/dev/ttyUSB1', undefined]);
      assert.deepEqual(
        (await dk.listRelayTimers(store, tcpPhone)).map((t) => [t.relay, t.releaseAt]),
        [[1, releaseAt.toISOString()]],
      );
      // Below Rev Y a login check cancels no timer: the connection type still has live relays without the profile.
      await dk.setGateBoardProfile(store, tcpPhone, {
        boardModel: '1833',
        boardRevision: 'X',
        memPlus: null,
      });
      assert.equal(
        (await call('PUT', `/api/gates/${tcpPhone}/login`, { serialDevice: '/dev/ttyUSB0' }))
          .status,
        202,
      );
      await waitFor(
        async () =>
          must(await dk.getGate(store, tcpPhone)).serialDevice === '/dev/ttyUSB0' &&
          (await call('GET', `/api/gates/${tcpPhone}/job`)).body.state !== 'running',
      );
      assert.deepEqual(
        (await dk.listRelayTimers(store, tcpPhone)).map((t) => [t.relay, t.releaseAt]),
        [[1, releaseAt.toISOString()]],
      );
    }),
);

test(
  'routes: Add Gate takes the board profile on rs232, refuses the combinations it rules out, and the baud rate follows it',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, callAs }) => {
      const add = {
        systemFamily: 'series30',
        masterCode: '1234',
        gateConfig: {},
        connType: 'rs232',
        serialDevice: '/dev/ttyUSB0',
      };
      const removed = (letter: string) =>
        `19200 baud needs board revision M or later, and this gate's board revision is set to ${letter}. ` +
        'If that is wrong, change it in Gate login.';
      let staff = 0;
      for (const [body, error] of [
        [{ boardModel: '1803PC' }, 'Board model must be 1833, 1834, 1835, 1837, 1838'],
        [{ boardRevision: 'K' }, 'A board revision needs a board model'],
        [
          { boardModel: '1833', boardRevision: 'KK' },
          'Board revision must be one letter from A to Z',
        ],
        [{ memPlus: 'Y' }, 'This gate family has no MemPLUS setting'],
        [{ systemFamily: 'series1812', boardModel: '1833' }, 'This gate family has no board model'],
        [
          { systemFamily: 'series1812', boardRevision: 'K' },
          'A board revision needs a board model',
        ],
        [{ boardModel: '1833', boardRevision: 'K', serialBaud: 19200 }, removed('K')],
        [
          { boardModel: '1838', boardRevision: 'K', serialBaud: 19200 },
          removed('K').replace('M or later', 'L or later'),
        ],
        [
          { boardModel: '1834', gateConfig: { antiPassBack: 'Y' } },
          'The 1834 does not have Anti-Pass Back. If the model is wrong, change it in Gate login.',
        ],
        [
          { boardModel: '1834', gateConfig: { antiPassBack: ' y ' } },
          'The 1834 does not have Anti-Pass Back. If the model is wrong, change it in Gate login.',
        ],
        [
          { boardModel: '1833', boardRevision: 'D', gateConfig: { areaCodes: '255 Area Codes' } },
          "This gate's board cannot be set to 255 Area Codes",
        ],
        [
          { boardModel: '1833', boardRevision: 'D' },
          "This gate's board cannot be set to 255 Area Codes",
        ],
      ] as const) {
        const other = await callAs(`staff${++staff}`);
        const res = await other('POST', '/api/gates', { ...add, ...body });
        const expectedStatus = error.includes('Anti-Pass Back') ? 409 : 400;
        assert.deepEqual(
          [res.status, res.body.error],
          [expectedStatus, error],
          JSON.stringify(body),
        );
      }
      assert.equal((await dk.all(store, 'SELECT phone FROM managed_gates')).length, 0);

      // Accepted: the inputs are stored as checked, and an omitted rate is the highest the profile offers.
      const res = await call('POST', '/api/gates', {
        ...add,
        boardModel: '1833',
        boardRevision: 'k',
        memPlus: '',
      });
      assert.equal(res.status, 202, JSON.stringify(res.body));
      const phone = String(res.body.phoneNumber);
      await verified(store, call, phone);
      const gate = must(await dk.getGate(store, phone));
      assert.deepEqual(
        [gate.boardModel, gate.boardRevision, gate.memPlus, gate.serialBaud],
        ['1833', 'K', null, 9600],
      );
      const login = (await call('GET', `/api/gates/${phone}/login`)).body;
      assert.deepEqual(
        [
          login.boardModel,
          login.boardRevision,
          login.memPlus,
          login.serialBaud,
          login.firmwareRange,
        ],
        ['1833', 'K', null, 9600, [0x1f, 0x32]],
      );
      assert.deepEqual(
        login.capabilities,
        dk.capabilitiesFor(
          { connType: 'rs232', systemFamily: 'series30', boardModel: '1833', boardRevision: 'K' },
          { enable1812Writes: false },
        ),
      );
      const info = (await call('GET', `/api/gates/${phone}`)).body;
      assert.deepEqual(
        [info.boardModel, info.boardRevision, info.memPlus, info.capabilities],
        ['1833', 'K', null, login.capabilities],
      );

      // Gate login on the same gate: a bad input is 400, a rate the profile removed is 409, and neither saves anything.
      assert.equal(
        (await call('PUT', `/api/gates/${phone}/login`, { boardModel: '1815' })).status,
        400,
      );
      const slow = await call('PUT', `/api/gates/${phone}/login`, { serialBaud: 19200 });
      assert.deepEqual([slow.status, slow.body.error], [409, removed('K')]);
      const kept = must(await dk.getGate(store, phone));
      assert.deepEqual([kept.boardModel, kept.boardRevision, kept.serialBaud], ['1833', 'K', 9600]);
    }),
);

test(
  'routes: omitting serialBaud on PUT /login preserves stored null and non-offered rates when connType is unchanged',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      // Link-open validation remains strict.
      assert.throws(() => dk.checkSerialBaud(4800), status(400));

      // Add an rs232 1833 rev K gate (offers only 9600) and a network_tcp gate.
      const res = await call('POST', '/api/gates', {
        systemFamily: 'series30',
        masterCode: '1234',
        gateConfig: {},
        connType: 'rs232',
        serialDevice: '/dev/ttyUSB0',
        boardModel: '1833',
        boardRevision: 'K',
      });
      assert.equal(res.status, 202, JSON.stringify(res.body));
      const phone = String(res.body.phoneNumber);
      await verified(store, call, phone);

      // 1. Stored NULL serialBaud stays NULL in DB on unrelated login/profile edit (loginInfo still returns effective default).
      await dk.run(store, 'UPDATE managed_gates SET serial_baud = NULL WHERE phone = $1', [phone]);
      const nullEdit = await call('PUT', `/api/gates/${phone}/login`, { boardModel: '1835' });
      assert.equal(nullEdit.status, 200, JSON.stringify(nullEdit.body));
      assert.equal(must(await dk.getGate(store, phone)).serialBaud, undefined);
      assert.equal(nullEdit.body.serialBaud, dk.DEFAULT_SERIAL_BAUD);

      // 2. Stored non-offered rate (19200 on rev K) survives unrelated login/profile edit.
      await dk.run(store, 'UPDATE managed_gates SET serial_baud = 19200 WHERE phone = $1', [phone]);
      const nonOfferedEdit = await call('PUT', `/api/gates/${phone}/login`, { boardModel: '1833' });
      assert.equal(nonOfferedEdit.status, 200, JSON.stringify(nonOfferedEdit.body));
      assert.equal(must(await dk.getGate(store, phone)).serialBaud, 19200);
      assert.equal(nonOfferedEdit.body.serialBaud, 19200);

      // 3. Stored out-of-list rate (4800) survives unrelated login/profile edit (no link opened).
      await dk.run(store, 'UPDATE managed_gates SET serial_baud = 4800 WHERE phone = $1', [phone]);
      const exoticEdit = await call('PUT', `/api/gates/${phone}/login`, { boardModel: '1835' });
      assert.equal(exoticEdit.status, 200, JSON.stringify(exoticEdit.body));
      assert.equal(must(await dk.getGate(store, phone)).serialBaud, 4800);

      // 4. Explicit unsupported serialBaud is still refused (409 for non-offered, 400 for invalid).
      assert.equal(
        (await call('PUT', `/api/gates/${phone}/login`, { serialBaud: 19200 })).status,
        409,
      );
      assert.equal(
        (await call('PUT', `/api/gates/${phone}/login`, { serialBaud: 4800 })).status,
        400,
      );

      // 5. Profile change that newly drops a previously offered rate (rev M @ 19200 -> rev K) is refused (409).
      await dk.run(
        store,
        "UPDATE managed_gates SET board_model = '1833', board_revision = 'M', serial_baud = 19200 WHERE phone = $1",
        [phone],
      );
      const dropRefused = await call('PUT', `/api/gates/${phone}/login`, { boardRevision: 'K' });
      assert.equal(dropRefused.status, 409, JSON.stringify(dropRefused.body));
      assert.equal(must(await dk.getGate(store, phone)).boardRevision, 'M');

      // 6. Switching into rs232 with an unsupported rate is refused (409/400).
      const tcpRes = await call('POST', '/api/gates', {
        systemFamily: 'series30',
        masterCode: '1234',
        gateConfig: {},
        connType: 'network_tcp',
        netHost: '192.168.1.50',
        boardModel: '1833',
        boardRevision: 'K',
      });
      assert.equal(tcpRes.status, 202, JSON.stringify(tcpRes.body));
      const tcpPhone = String(tcpRes.body.phoneNumber);
      await verified(store, call, tcpPhone);
      assert.equal(
        (
          await call('PUT', `/api/gates/${tcpPhone}/login`, {
            connType: 'rs232',
            serialDevice: '/dev/ttyUSB0',
            serialBaud: 19200,
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await call('PUT', `/api/gates/${tcpPhone}/login`, {
            connType: 'rs232',
            serialDevice: '/dev/ttyUSB0',
            serialBaud: 4800,
          })
        ).status,
        400,
      );

      // 7. Stored NULL serialBaud on local_serial stays NULL in DB on unrelated login/profile edit.
      const localRes = await call('PUT', `/api/gates/${tcpPhone}/login`, {
        connType: 'local_serial',
        serialBaud: 9600,
      });
      assert.equal(localRes.status, 200, JSON.stringify(localRes.body));
      await dk.run(store, 'UPDATE managed_gates SET serial_baud = NULL WHERE phone = $1', [
        tcpPhone,
      ]);
      const localEdit = await call('PUT', `/api/gates/${tcpPhone}/login`, { boardModel: '1835' });
      assert.equal(localEdit.status, 200, JSON.stringify(localEdit.body));
      assert.equal(must(await dk.getGate(store, tcpPhone)).serialBaud, undefined);
      assert.equal(localEdit.body.serialBaud, dk.DEFAULT_SERIAL_BAUD);
    }),
);

test(
  'routes: direct-link failures keep their 403/503 status and never show the target to non-admins or job logs',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, board, call, callAs }) => {
      const res = await call('POST', '/api/gates', {
        systemFamily: 'series30',
        masterCode: '1234',
        gateConfig: {},
        connType: 'network_tcp',
        netHost: '192.168.1.50',
      });
      const phone = String(res.body.phoneNumber);
      await verified(store, call, phone);
      const viewer = await callAs('viewer');
      const shareRes = await call('POST', `/api/gates/${phone}/share`, {
        username: 'viewer',
        role: 'readonly',
      });
      assert.equal(shareRes.status, 202);
      const shareInvite = shareRes.body.shareInvite as { id: string };
      assert.equal(
        (await viewer('POST', `/api/me/share-invites/${shareInvite.id}/accept`, {})).status,
        200,
      );
      const leak = /192\.168\.1\.50|1040|ttyUSB/;
      for (const [err, code] of [
        [linkError('The gate address is not allowed', 403, '192.168.1.50:1040 (private)'), 403],
        [
          linkError(
            "RS-232 serial support requires the optional 'serialport' package",
            503,
            '/dev/ttyUSB0',
          ),
          503,
        ],
        [new Error('connect ECONNREFUSED 192.168.1.50:1040'), 502],
      ] as const) {
        board.fail = err;
        const seen = await viewer('GET', `/api/gates/${phone}/relays`);
        assert.equal(seen.status, code);
        assert.doesNotMatch(seen.raw, leak);
        const admin = await call('GET', `/api/gates/${phone}/relays`);
        assert.equal(admin.status, code);
        if (code === 403) assert.match(admin.raw, /192\.168\.1\.50:1040/);
      }
      board.fail = linkError(
        'The gate connection failed (ECONNREFUSED)',
        502,
        '192.168.1.50:1040: connect ECONNREFUSED',
      );
      assert.equal(
        (await call('POST', `/api/gates/${phone}/pull`, { what: 'transactions' })).status,
        202,
      );
      const job = await waitFor(async () => {
        const body = (await viewer('GET', `/api/gates/${phone}/job`)).body;
        return body.state === 'failed' && body;
      });
      assert.doesNotMatch(JSON.stringify(job), leak);
      assert.doesNotMatch((await viewer('GET', `/api/gates/${phone}/history`)).raw, leak);
    }),
);

test(
  'routes: one connection at a time per TCP target or serial device, shared by pulls and live relays',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, board, call, callAs }) => {
      const other2 = await callAs('staff2');
      const add = async (body: Record<string, unknown>) => {
        const res = await call('POST', '/api/gates', {
          systemFamily: 'series30',
          masterCode: '1234',
          gateConfig: {},
          ...body,
        });
        assert.equal(res.status, 202);
        try {
          await verified(store, call, String(res.body.phoneNumber));
        } catch (e) {
          console.log('DEBUG', JSON.stringify((await call('GET', '/api/gate-add')).body));
          throw e;
        }
        return String(res.body.phoneNumber);
      };
      const a = await add({ connType: 'network_tcp', netHost: '192.168.1.50' });
      const b = await add({ connType: 'network_tcp', netHost: '192.168.1.50' });
      const other = await add({ connType: 'network_tcp', netHost: '192.168.1.60' });
      const serial = await add({ connType: 'rs232', serialDevice: '/dev/ttyUSB0' });

      let release!: () => void;
      board.holds.set(
        'tcp:192.168.1.50:1040',
        new Promise<void>((r) => {
          release = r;
        }),
      );
      try {
        assert.equal(
          (await call('POST', `/api/gates/${a}/pull`, { what: 'residents' })).status,
          202,
        );
        await waitFor(
          async () => (await call('GET', `/api/gates/${a}/job`)).body.state === 'running',
        );
        // Same host:port: refused for the other gate's relays and pulls, and for a new add on that target.
        assert.equal((await call('GET', `/api/gates/${b}/relays`)).status, 409);
        // Moving b to a free target is refused too while its old target is in use.
        assert.equal(
          (await call('PUT', `/api/gates/${b}/login`, { netHost: '192.168.1.70' })).status,
          409,
        );
        // Another spelling of the same address shares the lock.
        assert.equal(
          (
            await other2('POST', '/api/gates', {
              systemFamily: 'series30',
              masterCode: '1234',
              gateConfig: {},
              connType: 'network_tcp',
              netHost: '::ffff:192.168.1.50',
            })
          ).status,
          409,
        );
        assert.equal(
          (await call('POST', `/api/gates/${b}/pull`, { what: 'transactions' })).status,
          409,
        );
        assert.equal(
          (
            await call('POST', '/api/gates', {
              systemFamily: 'series30',
              masterCode: '1234',
              gateConfig: {},
              connType: 'network_tcp',
              netHost: '192.168.1.50',
            })
          ).status,
          409,
        );
        // Other targets run at the same time.
        assert.equal((await call('GET', `/api/gates/${other}/relays`)).status, 200);
        assert.equal((await call('GET', `/api/gates/${serial}/relays`)).status, 200);
      } finally {
        release();
      }
      await waitFor(async () => (await call('GET', `/api/gates/${a}/job`)).body.state === 'done');
      assert.equal((await call('GET', `/api/gates/${b}/relays`)).status, 200);
    }),
);

test(
  'routes: a second panel sharing a DKS System Phone gets a synthetic key and DKS Cloud is sent the dksPhone',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, soap, call }) => {
      const gate = {
        systemFamily: 'series30',
        masterCode: '1234',
        dksUser: 'dksuser',
        dksPassword: 'dks-secret',
        gateConfig: {},
      };
      assert.equal(
        (await call('POST', '/api/gates', { ...gate, phoneNumber: '5550100' })).status,
        202,
      );
      await verified(store, call, '5550100');
      soap.length = 0;
      const second = await call('POST', '/api/gates', {
        ...gate,
        phoneNumber: '5550100',
        dksPhone: '5550100',
        dksUser: 'dksuser2',
      });
      assert.equal(second.status, 202);
      const key = String(second.body.phoneNumber);
      assert.match(key, /^900\d{7}$/);
      await verified(store, call, key);
      assert.equal(must(await dk.getGate(store, key)).dksPhone, '5550100');
      const start = must(soap.find((s) => s.op === 'StartSessionSeries30')).body;
      assert.match(start, /<PhoneNumber>5550100<\/PhoneNumber>/);
      assert.doesNotMatch(start, new RegExp(key));
      assert.equal((await call('GET', `/api/gates/${key}/login`)).body.dksPhone, '5550100');
      assert.doesNotMatch((await call('GET', '/api/gates')).raw, /dksPhone/);
      // Without its own phone, a dksPhone panel is allocated a key too; a direct gate never collides with a taken key.
      const third = await call('POST', '/api/gates', {
        ...gate,
        dksPhone: '5550100',
        dksUser: 'dksuser3',
      });
      assert.equal(third.status, 202);
      assert.notEqual(third.body.phoneNumber, key);
      assert.equal(
        (await call('POST', '/api/gates', { ...gate, phoneNumber: '5550100', dksUser: 'dksuser4' }))
          .status,
        409,
      );
      // A key still being added (verified = false) is taken too: a dksPhone panel on it gets a synthetic key, not 409.
      await dk.beginAddGate(
        store,
        {
          phoneNumber: '5550200',
          systemFamily: 'series30',
          masterCode: '1234',
          dksUser: 'pending',
          dksPassword: 'p',
          connType: 'dks_voip',
        },
        'admin',
      );
      const pending = await call('POST', '/api/gates', {
        ...gate,
        phoneNumber: '5550200',
        dksPhone: '5550200',
        dksUser: 'dksuser5',
      });
      assert.equal(pending.status, 202);
      assert.match(String(pending.body.phoneNumber), /^900\d{7}$/);
      await verified(store, call, String(pending.body.phoneNumber));
      // Live relays use the System Phone too.
      soap.length = 0;
      await verified(store, call, String(third.body.phoneNumber));
      assert.equal((await call('GET', `/api/gates/${key}/relays`)).status, 200);
      assert.match(
        must(soap.find((s) => s.op === 'GetRelays')).body,
        /<PhoneNumber>5550100<\/PhoneNumber>/,
      );
    }),
);

test(
  'C1 regression: direct Series-30 send + verbatim check-pull passes verifySend with series30VerifyIgnore',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, board, call }) => {
      const res = await call('POST', '/api/gates', {
        systemFamily: 'series30',
        masterCode: '1234',
        gateConfig: {},
        connType: 'network_tcp',
        netHost: '192.168.1.99',
      });
      assert.equal(res.status, 202);
      const phone = String(res.body.phoneNumber);
      await verified(store, call, phone);

      // Stage a resident edit and send to firmware 0x31 board (persists 'D' bytes verbatim, including
      // overwritten [0x15, 0x1d) stamps and 0xFF-filled [0xc00, 0xf80) tail).
      board.firmware = 0x31;
      const add1 = await call('POST', `/api/gates/${phone}/residents`, {
        directoryCode: '102',
        name: 'Verif, A',
        areaCode: '214',
        phone: '5550102',
        entryCode: '2233',
        securityLevel: 0,
        hidden: false,
        cards: [],
      });
      assert.equal(add1.status, 201);
      assert.equal((await call('POST', `/api/gates/${phone}/send`, { confirm: true })).status, 202);
      await waitFor(async () => {
        const st = (await call('GET', `/api/gates/${phone}/job`)).body.state;
        return st === 'done' || st === 'failed';
      });
      const job1 = (await call('GET', `/api/gates/${phone}/job`)).body;
      assert.equal(
        job1.state,
        'done',
        `expected send to verify cleanly, got: ${JSON.stringify(job1)}`,
      );
      assert.equal((await dk.cacheStatus(store, phone)).edited, false);

      // Also verify firmware 0x32 board (only [0x15, 0x1d) masked; [0xc00, 0xf80) still checked).
      board.firmware = 0x32;
      const add2 = await call('POST', `/api/gates/${phone}/residents`, {
        directoryCode: '103',
        name: 'Verif, B',
        areaCode: '214',
        phone: '5550103',
        entryCode: '4455',
        securityLevel: 0,
        hidden: false,
        cards: [],
      });
      assert.equal(add2.status, 201);
      assert.equal((await call('POST', `/api/gates/${phone}/send`, { confirm: true })).status, 202);
      await waitFor(async () => {
        const st = (await call('GET', `/api/gates/${phone}/job`)).body.state;
        return st === 'done' || st === 'failed';
      });
      const job2 = (await call('GET', `/api/gates/${phone}/job`)).body;
      assert.equal(
        job2.state,
        'done',
        `expected fw 0x32 send to verify cleanly, got: ${JSON.stringify(job2)}`,
      );
      assert.equal((await dk.cacheStatus(store, phone)).edited, false);

      // Confirm series30VerifyIgnore(0x32) does NOT ignore [0xc00, 0xf80) while 0x31 does.
      assert.deepEqual(dk.series30VerifyIgnore(0x31), {
        'names.bin': [
          [0x15, 0x1d],
          [0xc00, 0xf80],
        ],
      });
      assert.deepEqual(dk.series30VerifyIgnore(0x32), { 'names.bin': [[0x15, 0x1d]] });

      // H1: series30-stream masks bytes 0..3 of info.config (which echo the master code on pre-0x50 boards).
      const log1 = (job1.log as string[]).join('\n');
      assert.match(log1, /config \*\* \*\* \*\* \*\* 0x00 0xeb 0x40 0x00 0x00 0x00 0x00 0x31/);
      assert.doesNotMatch(log1, /config 0x41 0x41 0x41 0x41/);
    }),
);

test('H1 regression: series30-stream masks master code bytes 0..3 in info.config log', async () => {
  // Simulate a pre-0x50 board (protocol 0x45) which echoes the master code ("4821" -> 0x04 0x08 0x02 0x01) in config[0..3].
  const board = new Board(Buffer.alloc(dk.S30_IMAGE_SIZE, 0xff), 0x32);
  board.protocol = 0x45;
  board.configPrefix = [0x04, 0x08, 0x02, 0x01];
  const logs: string[] = [];
  await pullResidentsImage(
    () =>
      board.open({
        phoneNumber: '5550100',
        masterCode: '4821',
        systemFamily: 'series30',
        connType: 'network_tcp',
        netHost: '192.168.1.99',
      }),
    { masterCode: '4821', timing: FAST, onStatus: (line) => logs.push(line) },
  );
  const configLine = logs.find((l) => /config /.test(l));
  assert.ok(configLine, `expected Board/config log line, got: ${JSON.stringify(logs)}`);
  assert.match(configLine, /config \*\* \*\* \*\* \*\* 0x00 0xeb 0x40 0x00 0x00 0x00 0x00 0x32/);
  assert.doesNotMatch(configLine, /0x04 0x08 0x02 0x01/);
});

test(
  'area-code mode on rs232: a first pull of a 10-area-code board with both tables blank is stored at 64,000 bytes in mode 10; on a gate set to 255 it records 255',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, board, call }) => {
      board.image = dk.packFullHttpBin(syntheticFiles(10, ''));
      const add = async (serialDevice: string, areaCodes: string) => {
        const res = await call('POST', '/api/gates', {
          systemFamily: 'series30',
          masterCode: '1234',
          gateConfig: { areaCodes },
          connType: 'rs232',
          serialDevice,
          serialBaud: 9600,
        });
        assert.equal(res.status, 202, JSON.stringify(res.body));
        const phone = String(res.body.phoneNumber);
        await verified(store, call, phone);
        const base = must(await dk.readBaseFiles(store, phone));
        const working = await dk.one<{ m: number }>(
          store,
          'SELECT area_code_mode AS m FROM gate_working WHERE phone = $1',
          [phone],
        );
        const row = (await call('GET', `/api/gates/${phone}/residents/101`)).body;
        return {
          mode: base.mode,
          length: must(base.files['names.bin']).length,
          working: must(working).m,
          phone: row.phone,
        };
      };
      assert.deepEqual(await add('/dev/ttyUSB0', '10 Area Codes'), {
        mode: 10,
        length: 64000,
        working: 10,
        phone: '555-0101',
      });
      const as255 = await add('/dev/ttyUSB1', '255 Area Codes');
      assert.deepEqual([as255.mode, as255.length, as255.working], [255, 64000, 255]);
      assert.notEqual(as255.phone, '555-0101');
    }),
);

test(
  'area-code mode on rs232: 10-area-code gates of 64,000 and 63,104 bytes send and verify; a 63,104-byte base stores a direct pull as pulled',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, board, call }) => {
      const converted = dk.convertAreaCodeMode(dk.toBoardBuffers(syntheticFiles(), 255), 10);
      const ten = {
        'names.bin': converted.names,
        'phone.bin': converted.phone,
        'cards.bin': converted.cards,
      };
      const short = { ...ten, 'names.bin': dk.namesFromWire(ten['names.bin'], dk.NAMES_10_LENGTH) };
      board.image = dk.packFullHttpBin(ten);
      board.firmware = 0x32;
      const runJob = async (phone: string, url: string, body: Record<string, unknown>) => {
        assert.equal((await call('POST', `/api/gates/${phone}/${url}`, body)).status, 202);
        return waitFor(async () => {
          const job = (await call('GET', `/api/gates/${phone}/job`)).body;
          return ['done', 'failed'].includes(String(job.state)) && job;
        });
      };
      const stored = async (phone: string) => {
        const base = must(await dk.readBaseFiles(store, phone));
        const names = must(base.files['names.bin']);
        return {
          mode: base.mode,
          length: names.length,
          edited: (await dk.cacheStatus(store, phone)).edited,
          names,
        };
      };
      const sendNewResident = async (phone: string, directoryCode: string) => {
        assert.equal(
          (
            await call('POST', `/api/gates/${phone}/residents`, {
              directoryCode,
              name: 'Verif, A',
              areaCode: '214',
              phone: '5550102',
              entryCode: '2233',
              securityLevel: 0,
              hidden: false,
              cards: [],
            })
          ).status,
          201,
        );
        const job = await runJob(phone, 'send', { confirm: true });
        assert.equal(job.state, 'done', JSON.stringify(job));
      };
      const res = await call('POST', '/api/gates', {
        systemFamily: 'series30',
        masterCode: '1234',
        gateConfig: { areaCodes: '10 Area Codes' },
        connType: 'rs232',
        serialDevice: '/dev/ttyUSB0',
        serialBaud: 9600,
      });
      assert.equal(res.status, 202, JSON.stringify(res.body));
      const phone = String(res.body.phoneNumber);
      await verified(store, call, phone);

      // 64,000 bytes in 10 mode.
      assert.deepEqual([(await stored(phone)).mode, (await stored(phone)).length], [10, 64000]);
      await sendNewResident(phone, '102');
      assert.deepEqual(Object.values(await stored(phone)).slice(0, 3), [10, 64000, false]);

      // 63,104 bytes: sent in wire shape; the check pull becomes the base as pulled.
      await dk.replaceBase(store, phone, short, 10);
      await sendNewResident(phone, '103');
      assert.deepEqual(Object.values(await stored(phone)).slice(0, 3), [10, 64000, false]);
      assert.ok(
        dk
          .unpackFullHttpBin(board.image)
          ['names.bin'].subarray(dk.NAMES_PAD_OFFSET, dk.NAMES_PAD_OFFSET + dk.NAMES_PAD_LENGTH)
          .every((b) => b === 0xff),
      );

      // A direct pull on a 63,104-byte base is stored at 64,000 bytes, as pulled: in 10 mode, and a 255-mode image too.
      await dk.replaceBase(store, phone, short, 10);
      assert.equal((await runJob(phone, 'pull', { what: 'residents' })).state, 'done');
      const pulled10 = await stored(phone);
      assert.deepEqual([pulled10.mode, pulled10.length], [10, 64000]);
      assert.ok(must(pulled10.names).equals(dk.unpackFullHttpBin(board.image)['names.bin']));
      await dk.replaceBase(store, phone, short, 10);
      board.image = dk.packFullHttpBin(syntheticFiles());
      assert.equal((await runJob(phone, 'pull', { what: 'residents' })).state, 'done');
      const pulled255 = await stored(phone);
      assert.deepEqual([pulled255.mode, pulled255.length], [255, 64000]);
      assert.ok(must(pulled255.names).equals(syntheticFiles()['names.bin']));
    }),
);

// Download stamps on direct sends: the board's 'G' reply reports the stamps of its image.

const OUT_OF_BAND =
  'This system was programmed from another PC since the last pull. Pull residents first, or send again and choose to overwrite.';
const withStamps = (files: ReturnType<typeof syntheticFiles>, stamp1: number, stamp2: number) => {
  const names = Buffer.from(files['names.bin']);
  names.writeUInt32LE(stamp1, 0x15);
  names.writeUInt32LE(stamp2, 0x19);
  return { ...files, 'names.bin': names };
};

test(
  "routes: a direct send expects the base's stamps; a mismatch fails the job with errorCode and writes nothing; forceOverwrite sends and is recorded",
  { timeout: 60000 },
  () =>
    withServer(async ({ store, board, call }) => {
      board.stampsInG = true;
      board.image = dk.packFullHttpBin(withStamps(syntheticFiles(), 1700000000, 1700000300));
      const res = await call('POST', '/api/gates', {
        systemFamily: 'series30',
        masterCode: '1234',
        gateConfig: {},
        connType: 'rs232',
        serialDevice: '/dev/ttyUSB0',
        serialBaud: 9600,
      });
      assert.equal(res.status, 202, JSON.stringify(res.body));
      const phone = String(res.body.phoneNumber);
      await verified(store, call, phone);
      const runSend = async (body: Record<string, unknown>) => {
        assert.equal((await call('POST', `/api/gates/${phone}/send`, body)).status, 202);
        return waitFor(async () => {
          const job = (await call('GET', `/api/gates/${phone}/job`)).body;
          return ['done', 'failed'].includes(String(job.state)) && job;
        });
      };
      const addResident = async (directoryCode: string) =>
        assert.equal(
          (
            await call('POST', `/api/gates/${phone}/residents`, {
              directoryCode,
              name: `Stamp, ${directoryCode}`,
              areaCode: '214',
              phone: '5550102',
              entryCode: `2${directoryCode}`,
              securityLevel: 0,
              hidden: false,
              cards: [],
            })
          ).status,
          201,
        );
      const boardStamps = () =>
        dk.readDownloadStamps(dk.unpackFullHttpBin(board.image)['names.bin']);
      const baseStamps = async () =>
        dk.readDownloadStamps(must(await dk.readBaseFile(store, phone, 'names.bin')));

      // The stamps match: the send completes, and its check pull makes the stamps it wrote the base.
      await addResident('102');
      const sent = await runSend({ confirm: true });
      assert.equal(sent.state, 'done', JSON.stringify(sent));
      assert.equal(sent.errorCode, undefined);
      assert.notDeepEqual(boardStamps(), { stamp1: 1700000000, stamp2: 1700000300 });
      assert.deepEqual(await baseStamps(), boardStamps());

      // Another PC programs the board: the next send is refused before any 'D' byte.
      board.image = dk.packFullHttpBin(
        withStamps(dk.unpackFullHttpBin(board.image), 1800000000, 1800000300),
      );
      const programmedElsewhere = Buffer.from(board.image);
      await addResident('103');
      const refused = await runSend({ confirm: true });
      assert.equal(refused.state, 'failed');
      assert.equal(refused.error, OUT_OF_BAND);
      assert.equal(refused.errorCode, 'BOARD_CHANGED_OUT_OF_BAND');
      assert.ok(board.image.equals(programmedElsewhere), 'the board image is unchanged');
      assert.equal((await dk.cacheStatus(store, phone)).edited, true, 'the change stays unsent');
      // The job reports 'failed' before its History event is written, so wait for the event.
      await waitFor(async () =>
        (await dk.listHistory(store, phone)).some(
          (e) => e.action === 'send' && e.result === 'failed' && e.error === OUT_OF_BAND,
        ),
      );

      // forceOverwrite skips the check, sends, and is recorded in History; a later job carries no errorCode.
      const forced = await runSend({ confirm: true, forceOverwrite: true });
      assert.equal(forced.state, 'done', JSON.stringify(forced));
      assert.equal(forced.errorCode, undefined);
      assert.ok(!board.image.equals(programmedElsewhere));
      assert.equal((await dk.cacheStatus(store, phone)).edited, false);
      assert.ok(
        (await dk.listHistory(store, phone)).some(
          (e) =>
            e.action === 'send' &&
            e.summary ===
              'Overwrite chosen: the send skips the check for changes made from another PC',
        ),
      );
    }),
);

test(
  'routes: a direct send claims the gate before it is prepared, so a residents pull is refused meanwhile and the send expects the stamps of its snapshot',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, board, call }) => {
      board.stampsInG = true;
      board.image = dk.packFullHttpBin(withStamps(syntheticFiles(), 1700000000, 1700000300));
      const res = await call('POST', '/api/gates', {
        systemFamily: 'series30',
        masterCode: '1234',
        gateConfig: {},
        connType: 'rs232',
        serialDevice: '/dev/ttyUSB0',
        serialBaud: 9600,
      });
      assert.equal(res.status, 202, JSON.stringify(res.body));
      const phone = String(res.body.phoneNumber);
      await verified(store, call, phone);
      const G = `/api/gates/${phone}`;
      const ended = () =>
        waitFor(async () => {
          const job = (await call('GET', `${G}/job`)).body;
          return ['done', 'failed'].includes(String(job.state)) && job;
        });
      // An unsent change here: resident 102.
      assert.equal(
        (
          await call('POST', `${G}/residents`, {
            directoryCode: '102',
            name: 'Mine, A',
            areaCode: '214',
            phone: '5550102',
            entryCode: '2102',
            securityLevel: 0,
            hidden: false,
            cards: [],
          })
        ).status,
        201,
      );
      const baseBefore = Buffer.from(must(await dk.readBaseFile(store, phone, 'names.bin')));

      // The send waits with the files to send loaded, still in its preparation; a residents pull is refused meanwhile.
      const held = holdAfterLoads(store, 1, 'inside');
      let send: Reply;
      try {
        const sending = call('POST', `${G}/send`, { confirm: true });
        await held.atQuery;
        const pull = await call('POST', `${G}/pull`, { what: 'residents' });
        assert.deepEqual(
          [pull.status, pull.body.error],
          [409, 'A send to this gate is starting. Try again in a moment.'],
        );
        assert.ok(
          must(await dk.readBaseFile(store, phone, 'names.bin')).equals(baseBefore),
          'the base is untouched',
        );
        held.release();
        send = await sending;
      } finally {
        held.release();
        held.restore();
      }
      assert.equal(send.status, 202, JSON.stringify(send.body));
      const job = await ended();
      assert.deepEqual(
        [job.what, job.state, job.error ?? null],
        ['send', 'done', null],
        JSON.stringify(job),
      );
      const onBoard = dk.residentRows(
        dk.toBoardBuffers(dk.unpackFullHttpBin(board.image), 255),
      ).rows;
      assert.equal(
        onBoard.find((row) => row.directoryCode === '102')?.entryCode,
        '2102',
        'the board holds the send',
      );
      // The send passed the stamp check: it expected the stamps of its snapshot's base, which the board reported.
      assert.deepEqual(dk.readDownloadStamps(baseBefore), {
        stamp1: 1700000000,
        stamp2: 1700000300,
      });
    }),
);

test(
  'routes: a second direct send is refused as busy while the first is prepared or runs, and a send after the first has ended expects the stamps it wrote',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, board, call }) => {
      board.stampsInG = true;
      board.image = dk.packFullHttpBin(withStamps(syntheticFiles(), 1700000000, 1700000300));
      const res = await call('POST', '/api/gates', {
        systemFamily: 'series30',
        masterCode: '1234',
        gateConfig: {},
        connType: 'rs232',
        serialDevice: '/dev/ttyUSB0',
        serialBaud: 9600,
      });
      assert.equal(res.status, 202, JSON.stringify(res.body));
      const phone = String(res.body.phoneNumber);
      await verified(store, call, phone);
      const G = `/api/gates/${phone}`;
      const ended = () =>
        waitFor(async () => {
          const job = (await call('GET', `${G}/job`)).body;
          return ['done', 'failed'].includes(String(job.state)) && job;
        });
      const onBoard = (code: string) =>
        dk
          .residentRows(dk.toBoardBuffers(dk.unpackFullHttpBin(board.image), 255))
          .rows.find((row) => row.directoryCode === code);
      assert.equal(
        (
          await call('POST', `${G}/residents`, {
            directoryCode: '102',
            name: 'Mine, A',
            areaCode: '214',
            phone: '5550102',
            entryCode: '2102',
            securityLevel: 0,
            hidden: false,
            cards: [],
          })
        ).status,
        201,
      );

      // The first send waits in its preparation; a second send is refused meanwhile, so it cannot run to its end first.
      const held = holdAfterLoads(store, 1, 'inside');
      let send: Reply;
      try {
        const sending = call('POST', `${G}/send`, { confirm: true });
        await held.atQuery;
        const second = await call('POST', `${G}/send`, { confirm: true });
        assert.deepEqual(
          [second.status, second.body.error],
          [409, 'A send to this gate is starting. Try again in a moment.'],
        );
        held.release();
        send = await sending;
      } finally {
        held.release();
        held.restore();
      }
      assert.equal(send.status, 202, JSON.stringify(send.body));
      const first = await ended();
      assert.deepEqual(
        [first.what, first.state, first.error ?? null],
        ['send', 'done', null],
        JSON.stringify(first),
      );
      assert.equal(onBoard('102')?.entryCode, '2102');
      const written = dk.readDownloadStamps(dk.unpackFullHttpBin(board.image)['names.bin']);
      assert.notDeepEqual(
        written,
        { stamp1: 1700000000, stamp2: 1700000300 },
        'the first send wrote new stamps',
      );

      // The next send waits at the board's link while its job runs; another send is refused meanwhile.
      assert.equal((await call('PUT', `${G}/residents/101`, { name: 'Smith, Joan' })).status, 200);
      const key = dk.lockKeyOf(must(await dk.getGate(store, phone)));
      let release!: () => void;
      board.holds.set(
        key,
        new Promise<void>((r) => {
          release = r;
        }),
      );
      board.opened.length = 0;
      try {
        assert.equal((await call('POST', `${G}/send`, { confirm: true })).status, 202);
        await waitFor(async () => board.opened.includes(key));
        const during = await call('POST', `${G}/send`, { confirm: true });
        assert.deepEqual(
          [during.status, during.body.error],
          [409, 'A gate connection is already running'],
        );
      } finally {
        release();
        board.holds.delete(key);
      }
      // It was prepared after the first had ended, so it expects the stamps the first send wrote.
      const next = await ended();
      assert.deepEqual(
        [next.what, next.state, next.error ?? null, next.errorCode ?? null],
        ['send', 'done', null, null],
        JSON.stringify(next),
      );
      assert.equal(onBoard('101')?.name, 'Smith, Joan');
    }),
);

test(
  'direct transport push: no expected stamps (no base, or forced) and a blank or absent board stamp pair skip the check',
  { timeout: 60000 },
  async () => {
    const files = withStamps(syntheticFiles(), 1700000000, 1700000300);
    const board = new Board(
      dk.packFullHttpBin(withStamps(syntheticFiles(), 1800000000, 1800000300)),
    );
    board.stampsInG = true;
    const transport = dk.createGateTransport(
      {
        phoneNumber: '9000000001',
        systemFamily: 'series30',
        connType: 'rs232',
        serialDevice: '/dev/ttyUSB0',
        serialBaud: 9600,
        masterCode: '1234',
      },
      {
        client: () => {
          throw new Error('no DKS Cloud');
        },
        hooks: { openStream: board.open, timing: FAST },
      },
    );
    const expected = { stamp1: 1700000000, stamp2: 1700000300 };
    const before = Buffer.from(board.image);
    await assert.rejects(
      transport.push({} as dk.SessionParams, { files, expectedStamps: expected }),
      (err: Error & { code?: string }) =>
        err instanceof dk.Series30Error &&
        err.code === 'BOARD_CHANGED_OUT_OF_BAND' &&
        err.message === OUT_OF_BAND,
    );
    assert.ok(board.image.equals(before));
    for (const expectedStamps of [null, undefined]) {
      board.image = Buffer.from(before);
      assert.equal(
        (await transport.push({} as dk.SessionParams, { files, expectedStamps })).status,
        'Complete',
      );
      assert.ok(!board.image.equals(before));
    }
    // A board that reports blank stamps, or none (no board info), is sent to.
    for (const blank of [0, 0xffffffff]) {
      board.image = dk.packFullHttpBin(withStamps(syntheticFiles(), blank, blank));
      assert.equal(
        (await transport.push({} as dk.SessionParams, { files, expectedStamps: expected })).status,
        'Complete',
      );
    }
    board.image = Buffer.from(before);
    board.protocol = 0x3b;
    board.configPrefix = [...dk.masterCodeBytes('1234')];
    assert.equal(
      (await transport.push({} as dk.SessionParams, { files, expectedStamps: expected })).status,
      'Complete',
    );
  },
);

test(
  'routes: a series4e gate on rs232 pulls from a board with firmware 0x15 and refuses one with 0x1f',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, board, call }) => {
      board.image = dk.packFullHttpBin(syntheticFiles(10));
      board.firmware = 0x15;
      const res = await call('POST', '/api/gates', {
        masterCode: '1234',
        gateConfig: {},
        systemFamily: 'series4e',
        connType: 'rs232',
        serialDevice: '/dev/ttyUSB0',
        serialBaud: 9600,
      });
      assert.equal(res.status, 202, JSON.stringify(res.body));
      const phone = String(res.body.phoneNumber);
      await verified(store, call, phone);
      board.firmware = 0x1f;
      assert.equal(
        (await call('POST', `/api/gates/${phone}/pull`, { what: 'residents' })).status,
        202,
      );
      const job = await waitFor(async () => {
        const body = (await call('GET', `/api/gates/${phone}/job`)).body;
        return ['done', 'failed'].includes(String(body.state)) && body;
      });
      assert.equal(job.state, 'failed');
      assert.equal(
        job.error,
        'The board in the field is not compatible (firmware 0x1f; this gate needs 0x15-0x1e)',
      );
      // The Series 30 range is unchanged: the same board is refused at 0x14 by a series30 gate's transport and pulled at 0x1f.
      const s30 = dk.getFamilyAdapter('series30').transports.createTransport(
        {
          phoneNumber: '9000000002',
          systemFamily: 'series30',
          connType: 'rs232',
          serialDevice: '/dev/ttyUSB0',
          serialBaud: 9600,
          masterCode: '1234',
        },
        {
          client: () => {
            throw new Error('no DKS Cloud');
          },
          hooks: { openStream: board.open, timing: FAST },
        },
      );
      assert.ok((await s30.pull('residents', {} as dk.SessionParams)).files['names.bin']);
      board.firmware = 0x14;
      await assert.rejects(
        s30.pull('residents', {} as dk.SessionParams),
        /firmware 0x14; this gate needs 0x1f-0x32/,
      );
    }),
);

// ---------------------------------------------------------------------------------------------------------------
// Serial Bridge Wave 2 Track B (UD-B8, UD-B9, SB-3, SB-10, SB-11, SB-19, TC-1, TC-3, DC-11)

test('UD-B8: byteStreamOf preserves error status and runs closeFn once even after duplex close', async () => {
  const duplex = new EventEmitter() as EventEmitter & DuplexLike;
  duplex.write = (_data, cb) => {
    cb(null);
  };
  let closeCalls = 0;
  const stream = byteStreamOf(
    duplex,
    async () => {
      closeCalls++;
    },
    100,
  );

  duplex.emit('error', linkError('Custom bridge error', 503));
  await assert.rejects(
    stream.read(1, 50),
    (err: Error & { status?: number }) =>
      err.status === 503 && err.message === 'Custom bridge error',
  );

  duplex.emit('close');
  await stream.close();
  await stream.close();
  assert.equal(closeCalls, 1);

  // Also test write callback preserving status on error.
  const duplex2 = new EventEmitter() as EventEmitter & DuplexLike;
  duplex2.write = (_data, cb) => {
    cb(linkError('Write status preserved', 409));
  };
  const stream2 = byteStreamOf(duplex2, async () => {}, 100);
  await assert.rejects(
    stream2.write(Uint8Array.of(0x58)),
    (err: Error & { status?: number }) => err.status === 409,
  );
});

test('TC-3: scanBridgeImageForTrigger detects trigger by section, handles stamp wildcards, 0xFF pad, and mode off', () => {
  const clean = new Uint8Array(dk.S30_IMAGE_SIZE).fill(0x20);
  assert.equal(dk.scanBridgeImageForTrigger(clean), null);

  // Bare +++ is accepted.
  const bare = new Uint8Array(clean);
  bare.set(Buffer.from('+++'), 0x1000);
  assert.equal(dk.scanBridgeImageForTrigger(bare), null);

  // Header, names, phone, cards detection.
  const inHeader = new Uint8Array(clean);
  inHeader.set(dk.BRIDGE_TRIGGER, 0x200);
  assert.equal(dk.scanBridgeImageForTrigger(inHeader), 'header');

  const inHeaderTail = new Uint8Array(clean);
  inHeaderTail.set(dk.BRIDGE_TRIGGER, 0xd00);
  assert.equal(dk.scanBridgeImageForTrigger(inHeaderTail), 'header');

  const inNames = new Uint8Array(clean);
  inNames.set(dk.BRIDGE_TRIGGER, dk.S30_HEADER_LEN + 10);
  assert.equal(dk.scanBridgeImageForTrigger(inNames), 'names');

  const inPhone = new Uint8Array(clean);
  inPhone.set(dk.BRIDGE_TRIGGER, dk.S30_NAMES_LEN + dk.S30_GAP_LEN + 5);
  assert.equal(dk.scanBridgeImageForTrigger(inPhone), 'phone');

  const inCards = new Uint8Array(clean);
  inCards.set(dk.BRIDGE_TRIGGER, dk.S30_NAMES_LEN + dk.S30_GAP_LEN + dk.S30_PHONE_LEN + 5);
  assert.equal(dk.scanBridgeImageForTrigger(inCards), 'cards');

  // Pad bytes are overwritten with 0xFF on the wire, so trigger bytes placed in pad are ignored.
  const inPad = new Uint8Array(clean);
  inPad.set(dk.BRIDGE_TRIGGER, dk.S30_NAMES_LEN + 100);
  assert.equal(dk.scanBridgeImageForTrigger(inPad), null);

  // Stamp wildcard boundary: '+' at 0x14 followed by stamp bytes 0x15..0x18 triggers header.
  const stampBoundary = new Uint8Array(clean);
  stampBoundary[0x14] = 0x2b;
  assert.equal(dk.scanBridgeImageForTrigger(stampBoundary), 'header');

  // Literal match inside 0x15..0x1C triggers header.
  const inStamp = new Uint8Array(clean);
  inStamp.set(dk.BRIDGE_TRIGGER, 0x15);
  assert.equal(dk.scanBridgeImageForTrigger(inStamp), 'header');

  // Mode 'off' refuses nothing.
  assert.equal(dk.scanBridgeImageForTrigger(inNames, 'off'), null);
});

test('SB-10 & DC-11: BridgeLinks.open session lifecycle, busy retries, credits, pre-ack drop, errors and close', async () => {
  const deviceId = '0123456789abcdef';
  const makeConn = () => {
    const sentText: Array<Record<string, unknown>> = [];
    const sentBinary: Buffer[] = [];
    let closed = false;
    let terminated = false;
    const handle: dk.BridgeConnectionHandle = {
      connectedSince: new Date().toISOString(),
      sendText: (msg) => {
        if (closed) return false;
        sentText.push(msg);
        return true;
      },
      sendBinary: (data) => {
        if (closed) return false;
        sentBinary.push(Buffer.from(data));
        return true;
      },
      ping: () => !closed,
      close: () => {
        closed = true;
      },
      terminate: () => {
        terminated = true;
        closed = true;
      },
    };
    return {
      handle,
      sentText,
      sentBinary,
      get terminated() {
        return terminated;
      },
      markClosed: () => {
        closed = true;
      },
    };
  };

  // 1. Busy retry -> open early, pre-ack binary dropped, second open -> 502 BRIDGE_SESSION_OPEN, credit pacing, closeFn.
  {
    const links = dk.createBridgeLinks({
      ackTimeoutMs: 50,
      busyTimeoutMs: 200,
      busyPollMs: 15,
      closeTimeoutMs: 50,
      creditWindowBytes: 1024,
    });
    const conn = makeConn();
    links.attach(deviceId, conn.handle, { serialReady: true, radio: 'ok' });

    const openPromise = links.open(deviceId);
    // Wait a tick for first session_open.
    await new Promise((r) => setTimeout(r, 5));
    const firstMsg = must(conn.sentText[0]);
    const firstId = firstMsg.id as number;
    assert.equal(firstMsg.type, 'session');
    assert.equal(firstMsg.state, 'open');

    // Pre-ack binary frame should be dropped (returns true, not emitted after open).
    assert.equal(links.handleBinary(deviceId, Buffer.from([0x99])), true);

    // Reply busy once, then open on retry.
    links.handleSessionAck(deviceId, {
      type: 'session_ack',
      id: firstId,
      state: 'busy',
      reason: 'radio_command',
    });
    await new Promise((r) => setTimeout(r, 25));
    const secondId = must(conn.sentText[1]).id as number;
    assert.notEqual(secondId, firstId);
    links.handleSessionAck(deviceId, { type: 'session_ack', id: secondId, state: 'open' });

    const stream = await openPromise;

    // Second open while active fails 502 BRIDGE_SESSION_OPEN.
    await assert.rejects(
      links.open(deviceId),
      (err: Error & { status?: number }) =>
        err.status === 502 && err.message === dk.BRIDGE_SESSION_OPEN,
    );

    // Incoming binary after open is readable.
    assert.equal(links.handleBinary(deviceId, Buffer.from([0x58])), true);
    assert.deepEqual(await stream.read(1, 50), Uint8Array.of(0x58));

    // Write > 1024 bytes: clamps immediate send to creditWindowBytes (1024) and queues remainder until credit arrives.
    let writeDone = false;
    const writePromise = stream.write(new Uint8Array(1500).fill(0x41)).then(() => {
      writeDone = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(writeDone, false);
    assert.equal(conn.sentBinary.length, 1);
    assert.equal(must(conn.sentBinary[0]).length, 1024);

    links.handleCredit(deviceId, { type: 'credit', id: secondId, written: 500 });
    await writePromise;
    assert.equal(writeDone, true);
    assert.equal(conn.sentBinary.length, 2);
    assert.equal(must(conn.sentBinary[1]).length, 476);

    // Close sends session closed and waits for session_ack closed.
    const closePromise = stream.close();
    await new Promise((r) => setTimeout(r, 5));
    const closeMsg = must(conn.sentText.at(-1));
    assert.equal(closeMsg.state, 'closed');
    links.handleSessionAck(deviceId, { type: 'session_ack', id: secondId, state: 'closed' });
    await closePromise;
    assert.equal(conn.terminated, false);
  }

  // 2. No-ack terminates socket and throws BRIDGE_NO_ACK (502).
  {
    const links = dk.createBridgeLinks({ ackTimeoutMs: 20 });
    const conn = makeConn();
    links.attach(deviceId, conn.handle, { serialReady: true });
    await assert.rejects(
      links.open(deviceId),
      (err: Error & { status?: number }) => err.status === 502 && err.message === dk.BRIDGE_NO_ACK,
    );
    assert.equal(conn.terminated, true);
  }

  // 3. Busy timeout -> 503 BRIDGE_BUSY; radio_update_mode -> 409; stick_update -> 409 BRIDGE_IN_USE.
  {
    const links = dk.createBridgeLinks({ ackTimeoutMs: 30, busyTimeoutMs: 35, busyPollMs: 10 });
    const conn = makeConn();
    links.attach(deviceId, conn.handle, { serialReady: true });

    const p1 = assert.rejects(
      links.open(deviceId),
      (err: Error & { status?: number }) => err.status === 503 && err.message === dk.BRIDGE_BUSY,
    );
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 8));
      const last = conn.sentText.at(-1);
      if (last)
        links.handleSessionAck(deviceId, {
          type: 'session_ack',
          id: last.id as number,
          state: 'busy',
        });
    }
    await p1;

    const p2 = links.open(deviceId);
    await new Promise((r) => setTimeout(r, 5));
    links.handleSessionAck(deviceId, {
      type: 'session_ack',
      id: must(conn.sentText.at(-1)).id as number,
      state: 'busy',
      reason: 'radio_update_mode',
    });
    await assert.rejects(
      p2,
      (err: Error & { status?: number }) =>
        err.status === 409 && err.message === dk.BRIDGE_RADIO_UPDATE_MODE,
    );

    const p3 = links.open(deviceId);
    await new Promise((r) => setTimeout(r, 5));
    links.handleSessionAck(deviceId, {
      type: 'session_ack',
      id: must(conn.sentText.at(-1)).id as number,
      state: 'busy',
      reason: 'stick_update',
    });
    await assert.rejects(
      p3,
      (err: Error & { status?: number }) => err.status === 409 && err.message === dk.BRIDGE_IN_USE,
    );
  }

  // 4. Error radio_command_mode marks radio unknown (SB-19) and fails session with 502 BRIDGE_FAULT.
  {
    const links = dk.createBridgeLinks({ ackTimeoutMs: 50 });
    const conn = makeConn();
    links.attach(deviceId, conn.handle, { serialReady: true, radio: 'ok' });
    const p = links.open(deviceId);
    await new Promise((r) => setTimeout(r, 5));
    links.handleSessionAck(deviceId, {
      type: 'session_ack',
      id: must(conn.sentText[0]).id as number,
      state: 'open',
    });
    const stream = await p;

    links.handleError(deviceId, 'radio_command_mode');
    assert.equal(links.statusOf(deviceId)?.radio, 'unknown');
    await assert.rejects(
      stream.read(1, 50),
      (err: Error & { status?: number }) =>
        err.status === 502 && err.message === dk.BRIDGE_FAULT('radio_command_mode'),
    );
  }

  // 5. Detach ends session without sending session_close; close timeout terminates socket.
  {
    const links = dk.createBridgeLinks({ ackTimeoutMs: 50, closeTimeoutMs: 20 });
    const conn = makeConn();
    links.attach(deviceId, conn.handle, { serialReady: true });
    const p = links.open(deviceId);
    await new Promise((r) => setTimeout(r, 5));
    links.handleSessionAck(deviceId, {
      type: 'session_ack',
      id: must(conn.sentText[0]).id as number,
      state: 'open',
    });
    const stream = await p;
    links.detach(deviceId, conn.handle);
    await stream.close();
    assert.equal(conn.sentText.filter((m) => m.state === 'closed').length, 0);

    // Close timeout terminates.
    const conn2 = makeConn();
    links.attach(deviceId, conn2.handle, { serialReady: true });
    const p2 = links.open(deviceId);
    await new Promise((r) => setTimeout(r, 5));
    links.handleSessionAck(deviceId, {
      type: 'session_ack',
      id: must(conn2.sentText[0]).id as number,
      state: 'open',
    });
    const stream2 = await p2;
    await stream2.close();
    assert.equal(conn2.terminated, true);
  }
});

test('SB-3, UD-B9, residentGateFailure: bridge transport lockKey, push remapping, and resident errors', async () => {
  const deviceId = 'fedcba9876543210';
  assert.equal(
    dk.lockKeyOf({ connType: 'serial_bridge', bridgeDevice: deviceId }),
    `bridge:${deviceId}`,
  );
  assert.equal(dk.lockKeyOf({ connType: 'serial_bridge' }), '');

  await assert.rejects(
    dk.validateGateTarget({
      phoneNumber: '9000000001',
      systemFamily: 'series30',
      connType: 'serial_bridge',
      bridgeDevice: deviceId,
    }),
    (err: Error & { status?: number; code?: string }) =>
      err.status === 403 && err.message === dk.BRIDGES_OFF && err.code === 'BRIDGES_OFF',
  );

  // residentGateFailure projects the 5 B-1 codes and BRIDGE_NONE to 503 BRIDGE_OFFLINE; generic serial_bridge 503 and BRIDGES_OFF stay uncoded.
  for (const [status, error, code] of [
    [503, dk.BRIDGE_OFFLINE, 'BRIDGE_OFFLINE'],
    [503, dk.BRIDGE_NOT_READY, 'BRIDGE_NOT_READY'],
    [503, dk.BRIDGE_BUSY, 'BRIDGE_BUSY'],
    [409, dk.BRIDGE_IN_USE, 'BRIDGE_IN_USE'],
    [409, dk.BRIDGE_RADIO_UPDATE_MODE, 'BRIDGE_RADIO_UPDATE_MODE'],
    [409, dk.BRIDGE_NONE, 'BRIDGE_NONE'],
  ] as const) {
    assert.deepEqual(dk.residentGateFailure({ status, error, code }, 'serial_bridge'), {
      status: 503,
      error: dk.BRIDGE_OFFLINE_RESIDENT,
      code: 'BRIDGE_OFFLINE',
    });
  }
  assert.deepEqual(dk.residentGateFailure({ status: 503, error: 'offline' }, 'serial_bridge'), {
    status: 503,
    error: dk.BRIDGE_OFFLINE_RESIDENT,
  });
  assert.deepEqual(
    dk.residentGateFailure(
      { status: 403, error: dk.BRIDGES_OFF, code: 'BRIDGES_OFF' },
      'serial_bridge',
    ),
    {
      status: 403,
      error: 'Direct gate connections are disabled for this gate on this server',
    },
  );

  // DirectGateTransport push: TC-3 unsafe image refused before connecting, and post-body disconnect remaps to BRIDGE_LOST_DURING_SEND.
  const bridgeGate: dk.TransportGate = {
    phoneNumber: '9000000001',
    systemFamily: 'series30',
    connType: 'serial_bridge',
    bridgeDevice: deviceId,
    masterCode: '1234',
  };
  const unsafeFiles = syntheticFiles();
  unsafeFiles['names.bin'] = Buffer.from(unsafeFiles['names.bin']);
  unsafeFiles['names.bin'].set(dk.BRIDGE_TRIGGER, dk.S30_HEADER_LEN + 10);
  let openCalls = 0;
  const transport = dk.createGateTransport(bridgeGate, {
    transports: {
      network: NET,
      serial: SERIAL,
      bridge: { enabled: true, timing: {}, creditWindowBytes: 2048, radioQueries: false },
    },
    client: () => {
      throw new Error('no DKS Cloud');
    },
    hooks: {
      timing: FAST,
      openStream: async () => {
        openCalls++;
        throw new Error('should not connect');
      },
    },
  });
  assert.equal(transport.kind, 'bridge');
  await assert.rejects(
    transport.push({} as dk.SessionParams, { files: unsafeFiles }),
    (err: Error & { status?: number }) => err.status === 409 && err.message.includes('names'),
  );
  assert.equal(openCalls, 0);

  // Post-body disconnect remaps to BRIDGE_LOST_DURING_SEND (502).
  const safeFiles = syntheticFiles();
  const board = new Board(dk.packFullHttpBin(safeFiles));
  let dropAfterBody = false;
  const transport2 = dk.createGateTransport(bridgeGate, {
    transports: {
      network: NET,
      serial: SERIAL,
      bridge: { enabled: true, timing: {}, creditWindowBytes: 2048, radioQueries: false },
    },
    client: () => {
      throw new Error('no DKS Cloud');
    },
    hooks: {
      timing: FAST,
      openStream: async () => {
        const inner = await board.open(bridgeGate);
        return {
          read: (c, t) => inner.read(c, t),
          write: async (d) => {
            if (dropAfterBody && d.length >= 100) {
              throw linkError(dk.BRIDGE_DISCONNECTED, 502, undefined, 'BRIDGE_DISCONNECTED');
            }
            if (d.length === 1 && d[0] === dk.S30.D) dropAfterBody = true;
            return inner.write(d);
          },
          drain: (ms) => inner.drain(ms),
          close: () => inner.close(),
        };
      },
    },
  });
  await assert.rejects(
    transport2.push({} as dk.SessionParams, { files: safeFiles }),
    (err: Error & { status?: number }) =>
      err.status === 502 && err.message === dk.BRIDGE_LOST_DURING_SEND,
  );
});

test('PB-17: LinkError.linkCode tags stream errors, remaps post-body bridge refusals, excludes Series30Error, and never leaks in HTTP JSON', async () => {
  // 1. byteStreamOf tags write timeout, connection closed, receive buffer overflow, and socket errors with linkCode (never .code).
  const overflowDuplex = new EventEmitter() as EventEmitter & DuplexLike;
  overflowDuplex.write = (_data, cb) => cb(null);
  const overflowStream = byteStreamOf(overflowDuplex, async () => {}, 100);
  overflowDuplex.emit('data', new Uint8Array(MAX_BUFFER_BYTES + 1));
  await assert.rejects(overflowStream.read(1, 50), (err: unknown) => {
    const e = err as dk.LinkError & { code?: unknown };
    return e.linkCode === 'RECEIVE_BUFFER_OVERFLOW' && e.code === undefined && e.status === 502;
  });

  const timeoutDuplex = new EventEmitter() as EventEmitter & DuplexLike;
  timeoutDuplex.write = () => {};
  const timeoutStream = byteStreamOf(timeoutDuplex, async () => {}, 10);
  await assert.rejects(timeoutStream.write(Uint8Array.of(0x41)), (err: unknown) => {
    const e = err as dk.LinkError & { code?: unknown };
    return e.linkCode === 'WRITE_TIMEOUT' && e.code === undefined && e.status === 502;
  });

  const closedDuplex = new EventEmitter() as EventEmitter & DuplexLike;
  closedDuplex.write = (_data, cb) => cb(null);
  const closedStream = byteStreamOf(closedDuplex, async () => {}, 100);
  await closedStream.close();
  await assert.rejects(closedStream.read(1, 50), (err: unknown) => {
    const e = err as dk.LinkError & { code?: unknown };
    return e.linkCode === 'CONNECTION_CLOSED' && e.code === undefined && e.status === 502;
  });

  const sockDuplex = new EventEmitter() as EventEmitter & DuplexLike;
  sockDuplex.write = (_data, cb) => cb(null);
  const sockStream = byteStreamOf(sockDuplex, async () => {}, 100);
  sockDuplex.emit(
    'error',
    Object.assign(new Error('192.0.2.1:1040 reset'), { code: 'ECONNRESET' }),
  );
  await assert.rejects(sockStream.read(1, 50), (err: unknown) => {
    const e = err as dk.LinkError & { code?: unknown };
    return e.linkCode === 'SOCKET_ERROR' && e.code === undefined && e.status === 502;
  });

  // 2. Mid-body bridge disconnect followed by busy (409/503) refusal remaps to BRIDGE_LOST_DURING_SEND (502).
  const safeFiles = syntheticFiles();
  const board = new Board(dk.packFullHttpBin(safeFiles));
  const bridgeGate: dk.TransportGate = {
    phoneNumber: '5550177',
    systemFamily: 'series30',
    connType: 'serial_bridge',
    bridgeDevice: 'dks-test-17',
    masterCode: '1234',
  };
  const makeBridgeTransport = (openStream: () => Promise<dk.ByteStream>) =>
    dk.createGateTransport(bridgeGate, {
      transports: {
        network: NET,
        serial: SERIAL,
        bridge: { enabled: true, timing: {}, creditWindowBytes: 2048, radioQueries: false },
      },
      client: () => {
        throw new Error('no DKS Cloud');
      },
      hooks: { timing: FAST, openStream },
    });

  // First connect opens and drops after D (bodyStarted = true); retry returns BRIDGE_IN_USE (409) -> remapped to 502 BRIDGE_LOST_DURING_SEND.
  let attempt = 0;
  let sawBodyStart = false;
  const busyTransport = dk.createGateTransport(bridgeGate, {
    transports: {
      network: NET,
      serial: SERIAL,
      bridge: { enabled: true, timing: {}, creditWindowBytes: 2048, radioQueries: false },
    },
    client: () => {
      throw new Error('no DKS Cloud');
    },
    hooks: {
      timing: { ...FAST, sessionRetries: 2 },
      openStream: async () => {
        attempt++;
        if (attempt === 1) {
          const inner = await board.open(bridgeGate);
          return {
            read: (c, t) => inner.read(c, t),
            write: async (d) => {
              if (sawBodyStart && d.length >= 100) {
                throw linkError(dk.BRIDGE_DISCONNECTED, 502, undefined, 'BRIDGE_DISCONNECTED');
              }
              if (d.length === 1 && d[0] === dk.S30.D) sawBodyStart = true;
              return inner.write(d);
            },
            drain: (ms) => inner.drain(ms),
            close: () => inner.close(),
          };
        }
        throw linkError(dk.BRIDGE_IN_USE, 409, undefined, 'BRIDGE_IN_USE');
      },
    },
  });
  await assert.rejects(
    busyTransport.push({} as dk.SessionParams, { files: safeFiles }),
    (err: unknown) => {
      const e = err as dk.LinkError;
      return sawBodyStart && e.status === 502 && e.message === dk.BRIDGE_LOST_DURING_SEND;
    },
  );
  assert.equal(attempt, 2);

  // Receive overflow after body start also remaps to BRIDGE_LOST_DURING_SEND (502).
  let overflowBodyStarted = false;
  const overflowTransport = makeBridgeTransport(async () => {
    const inner = await board.open(bridgeGate);
    return {
      read: (c, t) => inner.read(c, t),
      write: async (d) => {
        if (overflowBodyStarted && d.length >= 100) {
          throw linkError(
            'Gate stream exceeded receive buffer limit',
            502,
            undefined,
            'RECEIVE_BUFFER_OVERFLOW',
          );
        }
        if (d.length === 1 && d[0] === dk.S30.D) overflowBodyStarted = true;
        return inner.write(d);
      },
      drain: (ms) => inner.drain(ms),
      close: () => inner.close(),
    };
  });
  await assert.rejects(
    overflowTransport.push({} as dk.SessionParams, { files: safeFiles }),
    (err: unknown) => {
      const e = err as dk.LinkError;
      return overflowBodyStarted && e.status === 502 && e.message === dk.BRIDGE_LOST_DURING_SEND;
    },
  );

  // Series30Error (no linkCode) is NOT remapped to BRIDGE_LOST_DURING_SEND.
  const s30Err = new dk.Series30Error('Board changed out of band', false);
  let s30BodyStarted = false;
  const s30Transport = makeBridgeTransport(async () => {
    const inner = await board.open(bridgeGate);
    return {
      read: (c, t) => inner.read(c, t),
      write: async (d) => {
        if (s30BodyStarted && d.length >= 100) throw s30Err;
        if (d.length === 1 && d[0] === dk.S30.D) s30BodyStarted = true;
        return inner.write(d);
      },
      drain: (ms) => inner.drain(ms),
      close: () => inner.close(),
    };
  });
  await assert.rejects(
    s30Transport.push({} as dk.SessionParams, { files: safeFiles }),
    (err: unknown) => err === s30Err,
  );

  // 3. linkError never sets .code, so errorReply never serializes linkCode into HTTP JSON.
  const tagged = linkError(dk.BRIDGE_DISCONNECTED, 502, 'host:1040', 'BRIDGE_DISCONNECTED');
  assert.equal(tagged.linkCode, 'BRIDGE_DISCONNECTED');
  assert.equal('code' in tagged, false);
  const minimalModules = {
    context: {
      ADMIN_ONLY: 'admin',
      asGate: () => null,
      gateFor: async () => null,
      MAX_BODY_BYTES: 1024 * 1024,
      NO_GATE: 'no gate',
      prefsOf: async () => ({}),
      SOCIAL_STAFF_FORBIDDEN: 'forbidden',
      store: {} as dk.Store,
    },
    auth: {
      currentSession: async () => null,
      isAllowedHost: () => true,
      isAllowedOrigin: () => true,
      isInternalRequest: () => false,
      NATIVE_SESSION_PREFIX: 'dks_',
      originForAllowedHost: () => null,
      sessionFromToken: async () => null,
      stepUpRefusal: async () => [403, { error: 'step-up' }],
      stepUpUntil: () => 0,
      strongUntil: () => 0,
    },
  } as unknown as Modules;
  const fastify = await createFastifyServer(
    minimalModules,
    [
      route('GET', '/api/test-link-error', 'public', () => {
        throw tagged;
      }),
    ],
    () => true,
  );
  try {
    const res = await fastify.inject({ method: 'GET', url: '/api/test-link-error' });
    assert.equal(res.statusCode, 502);
    const body = res.json<Record<string, unknown>>();
    assert.equal('linkCode' in body, false);
    assert.equal('code' in body, false);
    assert.equal(res.body.includes('BRIDGE_DISCONNECTED'), false);
    assert.equal(res.body.includes('linkCode'), false);
  } finally {
    await fastify.close();
  }
});

test('SoapGateTransport.pull rejects and closes session when aborted during suspended polling', async () => {
  const calls: string[] = [];
  let releaseStatus: (() => void) | undefined;
  const { promise: startedPromise, resolve: statusStarted } = Promise.withResolvers<void>();
  const soapResult = (op: string, value: string): string =>
    `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${op}Response xmlns="http://offbyone.org/DkRemoteModemWebService"><${op}Result>${value}</${op}Result></${op}Response></soap:Body></soap:Envelope>`;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const action = String(req.headers.soapaction ?? '');
      const op = /\/([^/"]+)"?$/.exec(action)?.[1] ?? '';
      calls.push(op);
      if (op === 'GetSessionStatus') {
        statusStarted();
        releaseStatus = () => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
            res.end(soapResult(op, 'In Progress'));
          }
        };
        res.on('close', releaseStatus);
        return;
      }
      const value = op === 'StartSessionSeries30' ? 'sess-30-abort' : 'OK';
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
      res.end(soapResult(op, value));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as net.AddressInfo;
  try {
    const client = new dk.DksCloudClient({
      url: `http://127.0.0.1:${port}/DkWebService.asmx`,
      retryDelayMs: 0,
    });
    const transport = dk.createGateTransport(
      {
        phoneNumber: '5550100',
        systemFamily: 'series30',
        connType: 'dks_cellular',
        user: 'acct1',
        password: 'pw',
        masterCode: '1234',
      },
      { client: () => client },
    );
    const ac = new AbortController();
    const pending = transport.pull(
      'residents',
      {
        userId: 'acct1',
        password: 'pw',
        phoneNumber: '5550100',
        masterCode: '1234',
        modelNumber: '1835',
        areaCodes: '255 Area Codes',
      } as dk.SessionParams,
      { signal: ac.signal },
    );
    await startedPromise;
    ac.abort(new Error('ownership lost'));
    await assert.rejects(() => pending);
    assert.ok(calls.includes('CancelSession'));
    assert.ok(calls.includes('EndSession'));
    assert.equal(calls.includes('GetDataFile'), false);
  } finally {
    releaseStatus?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test(
  'startPull and startSend fail and leave board info, transactions, and working copy unchanged when ownership is lost as a pull returns',
  { timeout: 60000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-pull-owner-'));
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const store = await dk.openStore({
      connection: TEST_DB,
      keyFile: path.join(dir, 'key'),
      schema,
    });
    try {
      const phone = '5550199';
      await dk.createUser(store, {
        username: 'admin',
        password: 'correct horse battery staple',
        email: 'admin@example.org',
        createdBy: 'setup',
        mustChangePassword: false,
      });
      await dk.registerGate(
        store,
        {
          phoneNumber: phone,
          systemFamily: 'series30',
          connType: 'dks_cellular',
          masterCode: '1234',
          dksUser: 'acct1',
          dksPassword: 'pw',
        },
        'admin',
      );
      const initialFiles = syntheticFiles(255, '214');
      await dk.applyPull(store, phone, initialFiles, 255);
      const initialBoardInfo: dk.BoardInfo = {
        boardId: 1001,
        fwRev: 10,
        compatSuffix: 'ORIG',
      };
      await dk.setGateBoardInfo(store, phone, initialBoardInfo);
      const initialTx = Buffer.from('01/01/26 12:00:00  TEST ENTRY\r\n');
      await dk.mergeTransactions(store, phone, initialTx, new Date(), {
        incremental: false,
        nextMarker: '000000000000000000000001',
        systemFamily: 'series30',
      });

      const snapshotState = async () => {
        const g = must(await dk.getGate(store, phone));
        const txCount = must(
          await dk.one<{ n: number }>(
            store,
            'SELECT COUNT(*)::int AS n FROM tx_history WHERE phone = $1',
            [phone],
          ),
        ).n;
        const working = await dk.loadWorkingState(store, phone);
        return { boardInfo: g.boardInfo, txCount, working };
      };
      const before = await snapshotState();

      const gateRecord = must(await dk.getGate(store, phone));
      const gate: Gate = {
        ...gateRecord,
        dir: path.join(dir, phone),
        user: 'acct1',
        password: 'pw',
        actor: 'admin',
        role: 'admin',
      };
      const stolenBoardInfo: dk.BoardInfo = {
        boardId: 9999,
        fwRev: 99,
        compatSuffix: 'STALE',
      };
      const changedFiles = syntheticFiles(255, '999');
      const events: string[] = [];
      let pushSawSignal = false;
      let pullSawSignal = false;
      const stealOwnership = async () => {
        const updated = await dk.run(
          store,
          `UPDATE gate_jobs SET locked_by = 'other-worker' WHERE phone = $1 AND state = 'running'`,
          [phone],
        );
        assert.ok(updated >= 1);
      };
      const clearStolenJobs = () =>
        dk.run(store, 'DELETE FROM gate_jobs WHERE phone = $1', [phone]);
      const fakeTransport: dk.GateTransport = {
        kind: 'soap',
        async pull(what, _req, opts) {
          events.push(`pull:${what}`);
          pullSawSignal = opts?.signal instanceof AbortSignal;
          await stealOwnership();
          if (what === 'transactions') {
            return {
              files: { 'rcv_out.bin': Buffer.from('01/02/26 09:00:00  STALE EVENT\r\n') },
              boardInfo: stolenBoardInfo,
            };
          }
          return { files: changedFiles, boardInfo: stolenBoardInfo };
        },
        async push(_req, opts) {
          events.push('push');
          pushSawSignal = 'signal' in opts;
          return { status: 'Session Complete: Success' };
        },
        async checkRelays() {
          return [];
        },
        async controlRelays() {
          return { before: [], settings: '', reply: 'OK', after: [] };
        },
      };

      const lockManager = createLockManager({ siteNameOf: async () => 'test', store });
      const caps = dk.capabilitiesFor(
        { connType: 'dks_cellular', systemFamily: 'series30' },
        { enable1812Writes: false },
      );
      const deps = {
        GATE_CONFIG_KEYS: dk.GATE_CONFIG_KEYS,
        applyAreaCodeSetting: async () => {},
        areaCodesFallback: () => '255 Area Codes',
        asGate: (rec: dk.GateRecord, role: Gate['role'], actor: string): Gate => ({
          ...rec,
          role,
          actor,
          user: rec.dksUser,
          password: rec.dksPassword,
          dir: '',
        }),
        baseCapsOf: () => caps,
        capsOf: () => caps,
        defaults: dk.GATE_DEFAULTS,
        emitGateChanged: async () => {},
        emitWebhook: () => {},
        gateAlert: async () => {},
        gateEvents: { emit: () => {}, emitForAccount: () => {} },
        logged: () => () => {},
        notifyResidentCodeChanged: async () => {},
        prefsOf: async () => ({ gateConfig: { areaCodes: '255 Area Codes' } }),
        queueSnapshots: async () => {},
        sendGateSyncPush: () => {},
        serial: createPhoneQueue(),
        siteNameOf: async () => 'test',
        store,
        transportFor: () => fakeTransport,
        workingBuffers: async () => null,
      } as unknown as JobsDeps;
      const transfers = createTransfers(deps, lockManager);

      // 1. Residents pull loses ownership right as it returns.
      const resClaim = await lockManager.acquireAccount(gate);
      const resJob = await transfers.startPull(gate, 'residents', resClaim);
      assert.deepEqual(events, ['pull:residents']);
      assert.equal(pullSawSignal, true);
      assert.equal(resJob.state, 'failed');
      assert.equal(resJob.error, 'Gate job lease was lost');
      assert.deepEqual(await snapshotState(), before);
      await clearStolenJobs();

      // 2. Transactions pull loses ownership right as it returns.
      events.length = 0;
      pullSawSignal = false;
      const txClaim = await lockManager.acquireAccount(gate);
      const txJob = await transfers.startPull(gate, 'transactions', txClaim);
      assert.deepEqual(events, ['pull:transactions']);
      assert.equal(pullSawSignal, true);
      assert.equal(txJob.state, 'failed');
      assert.equal(txJob.error, 'Gate job lease was lost');
      assert.deepEqual(await snapshotState(), before);
      await clearStolenJobs();

      // 3. Send check pull loses ownership right as it returns (and push never receives signal).
      events.length = 0;
      pullSawSignal = false;
      const sendClaim = await lockManager.acquireAccount(gate, { send: true });
      const prepared = await transfers.prepareGateSend(gate);
      const sendJob = await transfers.startSend(gate, prepared, sendClaim);
      assert.deepEqual(events, ['push', 'pull:residents']);
      assert.equal(pushSawSignal, false);
      assert.equal(pullSawSignal, true);
      assert.equal(sendJob.state, 'failed');
      assert.equal(sendJob.error, 'Gate job lease was lost');
      assert.deepEqual(await snapshotState(), before);
      await clearStolenJobs();
    } finally {
      await dk.closeStore(store);
      const cleanup = new pg.Pool(TEST_DB);
      try {
        await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await cleanup.end();
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
