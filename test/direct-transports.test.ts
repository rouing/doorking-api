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
import { openSerialStream, validateSerialTarget } from '../src/transports/serial-stream.ts';
import { pullResidentsImage } from '../src/transports/series30-stream.ts';
import { byteStreamOf, linkError, MAX_BUFFER_BYTES, type DuplexLike } from '../src/transports/node-stream.ts';
import { EventEmitter } from 'node:events';

type NetCfg = dk.TransportsConfig['network'];
const NET: NetCfg = { enabled: true, allowPrivateIps: false, allowedCidrs: [], allowedPorts: [1040] };
const SERIAL: dk.TransportsConfig['serial'] = { enabled: true, allowedDevices: [] };
const status = (code: number) => (err: Error & { status?: number }) => err.status === code;
const FAST: Partial<dk.Series30Timing> = {
  preFlushMs: 1, handshakeMs: 1, commMs: 1, retryTimeoutMs: 20, idleTimeoutMs: 20, relayPreFlushMs: 1,
  relaySetDelayMs: 1, relayResponseMs: 20, sendWireMs: 1, abortDelayMs: 1, sessionRetries: 1,
};

// ---------------------------------------------------------------------------------------------------------------
// SSRF

test('validateNetworkTarget: loopback, link-local/metadata, unspecified and CGNAT are blocked; private needs opting in', async () => {
  const blocked = ['127.0.0.1', '::1', '::ffff:127.0.0.1', '169.254.169.254', '::ffff:169.254.169.254', 'fe80::1',
    '0.0.0.0', '::', '224.0.0.1', '255.255.255.255', 'fd00:ec2::254', '100.64.0.1', '192.168.1.50', '10.1.2.3', 'fd12:3456::1'];
  for (const host of blocked) await assert.rejects(dk.validateNetworkTarget(host, 1040, NET), status(403), host);
  assert.deepEqual(await dk.validateNetworkTarget('8.8.8.8', 1040, NET), { ip: '8.8.8.8', family: 4, port: 1040 });
  assert.deepEqual(await dk.validateNetworkTarget('[2001:4860::8888]', 1040, NET), { ip: '2001:4860::8888', family: 6, port: 1040 });

  const lan = { ...NET, allowPrivateIps: true };
  assert.equal((await dk.validateNetworkTarget('192.168.1.50', 1040, lan)).ip, '192.168.1.50');
  assert.equal((await dk.validateNetworkTarget('::ffff:10.0.0.9', 1040, lan)).ip, '10.0.0.9');
  for (const host of ['127.0.0.1', '::ffff:169.254.169.254', '100.64.0.1']) await assert.rejects(dk.validateNetworkTarget(host, 1040, lan), status(403), host);

  // allowedCidrs: every address must be inside one, and it opens CGNAT / private ranges but never the hard blocks.
  const cidr = { ...NET, allowedCidrs: ['192.168.1.0/24', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16'] };
  assert.equal((await dk.validateNetworkTarget('192.168.1.50', 1040, cidr)).ip, '192.168.1.50');
  assert.equal((await dk.validateNetworkTarget('100.64.0.1', 1040, cidr)).ip, '100.64.0.1');
  for (const host of ['192.168.2.1', '8.8.8.8', '127.0.0.1', '169.254.169.254']) await assert.rejects(dk.validateNetworkTarget(host, 1040, cidr), status(403), host);

  // Ports, switches and bad hosts.
  await assert.rejects(dk.validateNetworkTarget('8.8.8.8', 5432, NET), status(403));
  await assert.rejects(dk.validateNetworkTarget('8.8.8.8', 70000, NET), status(400));
  await assert.rejects(dk.validateNetworkTarget('8.8.8.8', 1040, { ...NET, enabled: false }), status(403));
  await assert.rejects(dk.validateNetworkTarget('bad host!', 1040, NET), status(400));
});

test('validateNetworkTarget: hostnames resolve once, every address is vetted, and the first is pinned', async () => {
  const lookups: string[] = [];
  const lookup = (answer: string[]): dk.LookupFn => async (host) => {
    lookups.push(host);
    return answer.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
  assert.deepEqual(await dk.validateNetworkTarget('gate.example.com', 1040, NET, lookup(['93.184.216.34'])), { ip: '93.184.216.34', family: 4, port: 1040 });
  await assert.rejects(dk.validateNetworkTarget('rebind.example.com', 1040, NET, lookup(['93.184.216.34', '127.0.0.1'])), status(403));
  await assert.rejects(dk.validateNetworkTarget('meta.example.com', 1040, NET, lookup(['::ffff:169.254.169.254'])), status(403));
  await assert.rejects(dk.validateNetworkTarget('none.example.com', 1040, NET, lookup([])), status(400));
  await assert.rejects(dk.validateNetworkTarget('fail.example.com', 1040, NET, async () => { throw new Error('ENOTFOUND'); }), status(400));
  assert.equal(lookups.length, 4);
});

// ---------------------------------------------------------------------------------------------------------------
// Serial

test('validateSerialTarget: tty/COM names only, symlinks resolved and re-checked, allowedDevices, 9600/19200 baud', async () => {
  const links: Record<string, string> = { '/dev/ttyUSB0': '/dev/ttyUSB0', '/dev/ttyS9': '/etc/shadow', '/dev/ttyACM1': '/dev/ttyUSB0' };
  const realpath: dk.TransportHooks['realpath'] = async (p) => { if (!(p in links)) throw new Error('ENOENT'); return links[p]; };
  const validate = (d: string, b: number | undefined, c: dk.TransportsConfig['serial'], r: dk.TransportHooks['realpath']) =>
    validateSerialTarget(d, b, c, r, (/^COM/.test(d) ? 'win32' : 'linux'));
  assert.deepEqual(await validate('/dev/ttyUSB0', undefined, SERIAL, realpath), { device: '/dev/ttyUSB0', baud: 19200 });
  assert.deepEqual(await validate('/dev/ttyACM1', 9600, SERIAL, realpath), { device: '/dev/ttyUSB0', baud: 9600 });
  assert.deepEqual(await validate('COM3', 19200, SERIAL, realpath), { device: 'COM3', baud: 19200 });
  await assert.rejects(validate('/dev/ttyS9', 19200, SERIAL, realpath), status(403));
  await assert.rejects(validate('/dev/ttyUSB7', 19200, SERIAL, realpath), status(400));
  for (const bad of ['/etc/passwd', '/dev/sda', '/dev/ttyUSB0/../sda', 'COM', '../dev/ttyUSB0', '/dev/tty0']) {
    await assert.rejects(validate(bad, 19200, SERIAL, realpath), status(400), bad);
  }
  await assert.rejects(validate('/dev/ttyUSB0', 115200, SERIAL, realpath), status(400));
  await assert.rejects(validate('/dev/ttyUSB0', 19200, { ...SERIAL, enabled: false }, realpath), status(403));
  const only = { enabled: true, allowedDevices: ['/dev/ttyACM1', 'COM4'] };
  assert.equal((await validate('/dev/ttyUSB0', 19200, only, realpath)).device, '/dev/ttyUSB0');
  await assert.rejects(validate('COM3', 19200, only, realpath), status(403));
  await assert.rejects(validate('/dev/ttyUSB0', 19200, { enabled: true, allowedDevices: ['/dev/ttyS0'] }, async (p) => p), status(403));
  // COM ports exist only on Windows, /dev/tty devices only elsewhere.
  await assert.rejects(validateSerialTarget('COM3', 19200, SERIAL, realpath, 'linux'), status(400));
  await assert.rejects(validateSerialTarget('/dev/ttyUSB0', 19200, SERIAL, realpath, 'win32'), status(400));
  // Refusals never name the device in the message (job logs and non-admins see it); detail keeps it for admins.
  await assert.rejects(validate('/dev/ttyS9', 19200, SERIAL, realpath), (err: Error & { detail?: string }) =>
    !/ttyS9|shadow/.test(err.message) && /ttyS9/.test(err.detail ?? ''));
});

test("openSerialStream: a missing 'serialport' package is a clear 503; options are 8N1 with RTS/CTS", async () => {
  await assert.rejects(openSerialStream({ device: '/dev/ttyUSB0', baud: 19200 }), (err: Error & { status?: number }) =>
    err.status === 503 && /optional 'serialport' package/.test(err.message));
  let opened: Record<string, unknown> | null = null;
  class FakePort {
    constructor(options: Record<string, unknown>) { opened = options; }
    open(cb: (err?: Error | null) => void) { cb(new Error('Permission denied')); }
    on() { return this; }
    once() { return this; }
    removeListener() { return this; }
    off() { return this; }
    write(_d: Uint8Array, cb?: (err?: Error | null) => void) { cb?.(); return true; }
    close(cb: () => void) { cb(); }
  }
  const loader = (async () => FakePort) as unknown as Parameters<typeof openSerialStream>[1];
  await assert.rejects(openSerialStream({ device: '/dev/ttyUSB0', baud: 9600 }, loader), status(502));
  assert.deepEqual(opened, { path: '/dev/ttyUSB0', baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none', rtscts: true, autoOpen: false });
});

test('openSerialStream: an open that never completes times out (port closed) and an error before open rejects cleanly', async () => {
  let closed = 0;
  let listeners = 0;
  class HangingPort extends EventEmitter {
    constructor(_options: Record<string, unknown>) { super(); }
    open(_cb: (err?: Error | null) => void) { listeners = this.listenerCount('error'); }
    write(_d: Uint8Array, cb?: (err?: Error | null) => void) { cb?.(); return true; }
    close(cb: () => void) { closed++; cb(); }
    destroy() { /* noop */ }
  }
  const hanging = (async () => HangingPort) as unknown as Parameters<typeof openSerialStream>[1];
  const started = Date.now();
  await assert.rejects(openSerialStream({ device: '/dev/ttyUSB0', baud: 19200 }, hanging, 30), (err: Error & { status?: number }) =>
    err.status === 502 && /timed out/.test(err.message) && !/ttyUSB0/.test(err.message));
  assert.ok(Date.now() - started < 1000);
  assert.equal(listeners, 1, 'an error listener is attached before open()');
  assert.equal(closed, 1);

  let opened: HangingPort | null = null;
  class ErrorPort extends HangingPort {
    constructor(options: Record<string, unknown>) { super(options); opened = this; }
    open(_cb: (err?: Error | null) => void) { this.emit('error', new Error('EACCES /dev/ttyUSB0')); }
  }
  await assert.rejects(openSerialStream({ device: '/dev/ttyUSB0', baud: 19200 }, (async () => ErrorPort) as unknown as Parameters<typeof openSerialStream>[1], 1000),
    (err: Error & { status?: number; detail?: string }) => err.status === 502 && !/ttyUSB0/.test(err.message) && /EACCES/.test(err.detail ?? ''));
  assert.equal(opened!.listenerCount('error'), 0, 'the temporary error listener is removed');
});

// ---------------------------------------------------------------------------------------------------------------
// The duplex adapter

/** A duplex double: emit data/error/close at will; writes complete only when completeWrites is set. */
class FakeDuplex extends EventEmitter implements DuplexLike {
  destroyed = 0;
  completeWrites = true;
  write(_data: Uint8Array, cb: (err?: Error | null) => void) { if (this.completeWrites) cb(); return true; }
  destroy() { this.destroyed++; }
}

test('byteStreamOf: chunks are queued and read in order across chunk boundaries', async () => {
  const duplex = new FakeDuplex();
  const stream = byteStreamOf(duplex, async () => {});
  duplex.emit('data', Uint8Array.of(1, 2, 3));
  duplex.emit('data', Uint8Array.of(4, 5));
  assert.deepEqual([...await stream.read(2, 0)], [1, 2]);
  assert.deepEqual([...await stream.read(10, 0)], [3, 4, 5]);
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
  assert.deepEqual([...await stream.read(1, 500)], [0x4f]);
  const started = Date.now();
  assert.equal((await stream.read(1, 60)).length, 0);
  assert.ok(Date.now() - started >= 50);
});

test('byteStreamOf: a write pending when the link errors or closes rejects at once; a write timeout destroys the link', async () => {
  const errored = new FakeDuplex();
  errored.completeWrites = false;
  const a = byteStreamOf(errored, async () => {}, 5000);
  const pending = a.write(Uint8Array.of(1));
  errored.emit('error', Object.assign(new Error('connect ECONNRESET 192.168.1.50:1040'), { code: 'ECONNRESET' }));
  await assert.rejects(pending, (err: Error & { status?: number }) => err.status === 502 && /ECONNRESET/.test(err.message) && !/192\.168/.test(err.message));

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
  await assert.rejects(byteStreamOf(stuck, async () => {}, 20).write(Uint8Array.of(1)), /Timed out writing/);
  assert.equal(stuck.destroyed, 1);
});

test('gateCallFailure / residentGateFailure: client statuses pass through, targets reach admins only, residents get fixed text', () => {
  const blocked = linkError('The gate address is not allowed', 403, '192.168.1.50:1040 (private)');
  assert.deepEqual(dk.gateCallFailure(blocked), { status: 403, error: 'The gate address is not allowed' });
  assert.match(dk.gateCallFailure(blocked, { admin: true }).error, /192\.168\.1\.50:1040/);
  assert.equal(dk.gateCallFailure(Object.assign(new Error('x'), { status: 503 })).status, 503);
  assert.equal(dk.gateCallFailure(Object.assign(new Error('x'), { status: 400 })).status, 400);
  assert.equal(dk.gateCallFailure(Object.assign(new Error('x'), { status: 500 })).status, 502);
  const raw = dk.gateCallFailure(new Error('connect ECONNREFUSED 10.0.0.5:1040 via /dev/ttyUSB0 or [fd00::1]:1040'));
  assert.equal(raw.status, 502);
  assert.doesNotMatch(raw.error, /10\.0\.0\.5|ttyUSB0|fd00/);
  assert.equal(dk.residentGateFailure(403, 'x'), 'Direct gate connections are disabled for this gate on this server');
  assert.equal(dk.residentGateFailure(503, 'x'), 'The gate serial driver is not available on this server');
  assert.equal(dk.residentGateFailure(502, 'connect ECONNREFUSED 10.0.0.5:1040'), 'Could not reach the gate');
  assert.equal(dk.residentGateFailure(409, 'A gate connection is already running'), 'A gate connection is already running');
});

test('lockKeyOf: TCP host:port, serial device, or the DKS login', () => {
  assert.equal(dk.lockKeyOf({ connType: 'network_tcp', netHost: ' Gate.Example.COM ', netPort: 1041 }), 'tcp:gate.example.com:1041');
  assert.equal(dk.lockKeyOf({ connType: 'network_tcp', netHost: '10.0.0.5' }), 'tcp:10.0.0.5:1040');
  // One canonical form whatever the spelling, so no spelling bypasses the per-target lock.
  assert.equal(dk.lockKeyOf({ connType: 'network_tcp', netHost: '::ffff:10.0.0.5' }), 'tcp:10.0.0.5:1040');
  assert.equal(dk.lockKeyOf({ connType: 'network_tcp', netHost: '[2001:0DB8::0001]' }), 'tcp:2001:db8::1:1040');
  assert.equal(dk.lockKeyOf({ connType: 'network_tcp', netHost: 'gate.example.com.' }), dk.lockKeyOf({ connType: 'network_tcp', netHost: 'GATE.example.com' }));
  assert.equal(dk.lockKeyOf({ connType: 'network_tcp', netHost: '  ' }), '');
  assert.equal(dk.lockKeyOf({ connType: 'rs232', serialDevice: 'com3' }, 'win32'), 'serial:COM3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-tty-'));
  try {
    fs.writeFileSync(path.join(dir, 'ttyUSB0'), '');
    fs.symlinkSync(path.join(dir, 'ttyUSB0'), path.join(dir, 'by-id'));
    assert.equal(dk.lockKeyOf({ connType: 'rs232', serialDevice: path.join(dir, 'by-id') }, 'linux'), `serial:${fs.realpathSync(path.join(dir, 'ttyUSB0'))}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  // checkGateLink stores the canonical host, so the saved target and the lock key agree.
  assert.equal(dk.checkGateLink({ netHost: '[::FFFF:192.168.1.50]' }, 'network_tcp', 'series30').netHost, '192.168.1.50');
  assert.throws(() => dk.checkGateLink({ netHost: 'a[b]c' }, 'network_tcp', 'series30'), status(400));
  // A System Phone equal to the gate's own key is redundant and cleared.
  const saved: dk.GateRecord = { phoneNumber: '5550100', masterCode: '1234', dksUser: 'u', dksPassword: 'p', addedBy: 'a', addedAt: '', systemFamily: 'series30', boardInfo: null, connType: 'dks_voip' };
  assert.equal(dk.mergeGateLogin(saved, { dksPhone: '5550100' }).link.dksPhone, null);
  assert.equal(dk.mergeGateLogin(saved, { dksPhone: '5550199' }).link.dksPhone, '5550199');
  assert.equal(dk.lockKeyOf({ connType: 'rs232', serialDevice: '/dev/ttyUSB0' }), 'serial:/dev/ttyUSB0');
  assert.equal(dk.lockKeyOf({ connType: 'local_serial', phoneNumber: '9001234567' }), 'local-serial:9001234567');
  assert.equal(dk.lockKeyOf({ connType: 'local_serial' }), 'local-serial:');
  assert.equal(dk.lockKeyOf({ connType: 'dks_voip', user: 'Acct' }), 'dks:acct');
  assert.equal(dk.lockKeyOf({ connType: 'dks_cellular', user: '' }), '');
  assert.equal(dk.wirePhoneOf({ phoneNumber: '9001234567', dksPhone: '5550100' }), '5550100');
  assert.equal(dk.isClientConnType('local_serial'), true);
  assert.equal(dk.isClientConnType('rs232'), false);
  assert.throws(
    () => dk.createGateTransport({ phoneNumber: '9001234567', masterCode: '1234', systemFamily: 'series30', connType: 'local_serial' }, {}),
    (err: Error & { status?: number }) => err.status === 409 && err.message === dk.LOCAL_SERIAL_ONLY,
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
    const push = (bytes: Iterable<number>) => { for (const b of bytes) inbox.push(b); };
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
        else { this.relays = dk.unpackRelays(Uint8Array.from(got)); push([dk.S30.O]); }
        return;
      }
      if (b === dk.S30.X) push([dk.S30.X]);
      else if (b === dk.S30.G) push([this.protocol, 0, 0, 0, 0, 0, 0, 0, 0]);
      else if (b === dk.S30.I) collect = { cmd: b, need: 4, got: [] };
      else if (b === dk.S30.A) push([...this.configPrefix, 0x00, 0xeb, 0x40, 0, 0, 0, 0, this.firmware]);
      else if (b === dk.S30.F) collect = { cmd: b, need: 6, got: [] };
      else if (b === dk.S30.B) push(this.image);
      else if (b === dk.S30.C) push(Buffer.alloc(dk.S30_TRANSACTIONS_SIZE, 0xff));
      else if (b === dk.S30.D) { recvBuf = Buffer.alloc(dk.S30_IMAGE_SIZE); recvAt = 0; }
      else if (b === dk.S30.K) push(dk.packRelays(this.relays));
      else if ([dk.S30.M, dk.S30.P, dk.S30.R, dk.S30.T].includes(b)) collect = { cmd: b, need: 3, got: [] };
    };
    return {
      async read(count) { const out = inbox.slice(0, count); inbox = inbox.slice(out.length); await Promise.resolve(); return Uint8Array.from(out); },
      async write(data) { for (const b of data) onByte(b); },
      async drain() { inbox = []; },
      async close() {},
    };
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close(() => resolve(addr.port));
    });
  });
}

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8')) as { database?: Record<string, unknown> };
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

function syntheticFiles(): { 'names.bin': Buffer; 'phone.bin': Buffer; 'cards.bin': Buffer } {
  const names = Buffer.alloc(64000, 0xff);
  for (const f of dk.GATE_SETTING_FIELDS) {
    if (f.type.maxLength) names.fill(0x20, f.offset, f.offset + f.type.size);
    if (/^sec\d+tz\d(Relays|Floors)$/.test(f.key)) names.fill(0, f.offset, f.offset + f.type.size);
  }
  for (const [from, to] of [[0x100, 0x114], [0x144, 0x145], [0x179, 0x18d]]) names.fill(0x20, from, to);
  names[0x40] = 3;
  const b = dk.addEntry({ names, phone: Buffer.alloc(30080, 0xff), cards: Buffer.alloc(32000, 0xff) }, {
    directoryCode: '101', name: 'Smith, J', areaCode: '214', phone: '5550101', entryCode: '4821', securityLevel: 0, hidden: false, cards: [],
  });
  return { 'names.bin': b.names, 'phone.bin': b.phone, 'cards.bin': b.cards };
}

type Reply = { status: number; body: Record<string, unknown>; raw: string };
type Caller = (method: string, url: string, body?: Record<string, unknown>) => Promise<Reply>;

async function withServer(fn: (ctx: {
  store: dk.Store; board: Board; soap: { op: string; body: string }[];
  call: Caller;
  callAs: (username: string) => Promise<Caller>;
}) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-direct-app-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const files = syntheticFiles();
  const board = new Board(dk.packFullHttpBin(files));
  const soap: { op: string; body: string }[] = [];
  const fakeDks = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const op = /\/(\w+)"$/.exec(String(req.headers.soapaction || ''))?.[1] || '';
      soap.push({ op, body });
      const result = (text: string) => res.end(`<${op}Result>${text}</${op}Result>`);
      if (op === 'GetDataFile') {
        const name = /<fileType>([^<]+)<\/fileType>/.exec(body)?.[1] || '';
        const buf = files[name as keyof typeof files];
        if (!buf) { res.statusCode = 500; return res.end('no such file'); }
        return result(dk.encodeFileText(buf));
      }
      if (op === 'StartSessionSeries30') return result('sess-1');
      if (op === 'GetSessionStatus') return result('Session Complete: Success');
      if (op === 'GetRelays') return result('0000000000000000000');
      return result('OK');
    });
  });
  await new Promise<void>((r) => fakeDks.listen(0, '127.0.0.1', r));
  const port = await freePort();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({
    server: { port, publicHost: 'hub.example.com' },
    dks: { url: `http://127.0.0.1:${(fakeDks.address() as net.AddressInfo).port}/DkWebService.asmx` },
    paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
    transports: {
      network: { enabled: true, allowPrivateIps: true, allowedCidrs: [], allowedPorts: [1040] },
      serial: { enabled: true, allowedDevices: ['/dev/ttyUSB0', '/dev/ttyUSB1'] },
    },
  }), { mode: 0o600 });
  const app = new Application({
    transportHooks: { openStream: board.open, timing: FAST, realpath: async (p) => p },
    config: dk.loadConfig({ file, env: {}, args: [] }),
    cameras: dk.createCameraRunner({}),
    mailer: null,
    storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
  });
  await app.start();
  const store = app.db();
  await dk.createUser(store, { username: 'admin', password: 'correct horse battery staple', email: 'admin@example.org', createdBy: 'setup', mustChangePassword: false });
  const callWith = (cookie: string): Caller => (method, url, body) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers: Record<string, string | number> = { Host: 'hub.example.com', Cookie: cookie };
    if (method !== 'GET') headers.Origin = 'https://hub.example.com';
    if (payload !== null) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => resolve({ status: res.statusCode || 0, body: raw.startsWith('{') ? JSON.parse(raw) : {}, raw }));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
  const call = callWith(`sid=${await dk.createSession(store, 'admin', { strong: true })}`);
  const callAs = async (username: string): Promise<Caller> => {
    await dk.createUser(store, { username, password: 'correct horse battery staple', email: `${username}@example.org`, createdBy: 'admin', mustChangePassword: false });
    return callWith(`sid=${await dk.createSession(store, username, { strong: true })}`);
  };
  try {
    await fn({ store, board, soap, call, callAs });
  } finally {
    await app.stop('test');
    await new Promise<void>((r) => fakeDks.close(() => r()));
    const cleanup = new pg.Pool(TEST_DB);
    try { await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await cleanup.end(); }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 15000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const verified = (store: dk.Store, phone: string) =>
  waitFor(async () => (await dk.one<{ verified: boolean }>(store, 'SELECT verified FROM managed_gates WHERE phone = $1', [phone]))?.verified);

test('routes: network_tcp and rs232 gates are added with synthetic keys, never leak their target, and use live relays',
  { timeout: 60000 }, () => withServer(async ({ store, board, call, callAs }) => {
    const add = { masterCode: '1234', gateConfig: {} };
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
      assert.equal((await other('POST', '/api/gates', { ...add, ...body })).status, code, JSON.stringify(body));
    }
    assert.equal((await dk.all(store, 'SELECT phone FROM managed_gates')).length, 0);

    const tcp = await call('POST', '/api/gates', { ...add, connType: 'network_tcp', netHost: '192.168.1.50' });
    assert.equal(tcp.status, 202);
    const tcpPhone = String(tcp.body.phoneNumber);
    assert.match(tcpPhone, /^900\d{7}$/);
    await verified(store, tcpPhone);
    assert.deepEqual(board.opened, ['tcp:192.168.1.50:1040']);
    const record = (await dk.getGate(store, tcpPhone))!;
    assert.deepEqual([record.connType, record.netHost, record.netPort, record.dksUser, record.dksPassword], ['network_tcp', '192.168.1.50', 1040, '', '']);

    const ser = await call('POST', '/api/gates', { ...add, connType: 'rs232', serialDevice: '/dev/ttyUSB0', serialBaud: 9600, dksUser: 'ignored', dksPassword: 'ignored' });
    assert.equal(ser.status, 202);
    const serPhone = String(ser.body.phoneNumber);
    assert.notEqual(serPhone, tcpPhone);
    await verified(store, serPhone);
    assert.equal((await dk.getGate(store, serPhone))!.dksUser, '');

    // The target is shown to gate admins only.
    assert.deepEqual((await call('GET', `/api/gates/${tcpPhone}/login`)).body, {
      dksUser: '', dksPasswordSet: false, connType: 'network_tcp', systemFamily: 'series30', boardInfo: null, netHost: '192.168.1.50', netPort: 1040,
      capabilities: dk.capabilitiesFor({ connType: 'network_tcp', systemFamily: 'series30' }, { enable1812Writes: false }),
    });
    const serLogin = (await call('GET', `/api/gates/${serPhone}/login`)).body;
    assert.deepEqual([serLogin.serialDevice, serLogin.serialBaud], ['/dev/ttyUSB0', 9600]);
    for (const url of ['/api/gates', `/api/gates/${tcpPhone}`, `/api/gates/${serPhone}`, `/api/portal/gates/${tcpPhone}/me`, '/api/session']) {
      const res = await call('GET', url);
      assert.equal(res.status, 200, url);
      assert.doesNotMatch(res.raw, /192\.168\.1\.50|ttyUSB|netHost|netPort|serialDevice|serialBaud|allowedCidrs|allowedDevices/, url);
    }
    const session = (await call('GET', '/api/session')).body;
    assert.deepEqual(session.transports, { networkEnabled: true, allowedPorts: [1040], serialEnabled: true });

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
    assert.equal((await call('PUT', `/api/gates/${tcpPhone}/login`, { netHost: '127.0.0.1' })).status, 403);
    assert.equal((await call('PUT', `/api/gates/${tcpPhone}/login`, { netPort: 2000 })).status, 403);
    const move = await call('PUT', `/api/gates/${tcpPhone}/login`, { netHost: '192.168.1.51' });
    assert.deepEqual([move.status, move.body], [202, { checking: true }]);
    await waitFor(async () => (await dk.getGate(store, tcpPhone))!.netHost === '192.168.1.51'
      && (await call('GET', `/api/gates/${tcpPhone}/job`)).body.state !== 'running');
    const toSerial = await call('PUT', `/api/gates/${tcpPhone}/login`, { connType: 'rs232', serialDevice: '/dev/ttyUSB1' });
    assert.equal(toSerial.status, 202);
    await waitFor(async () => (await dk.getGate(store, tcpPhone))!.connType === 'rs232'
      && (await call('GET', `/api/gates/${tcpPhone}/job`)).body.state !== 'running');
    const moved = (await dk.getGate(store, tcpPhone))!;
    assert.deepEqual([moved.serialDevice, moved.netHost], ['/dev/ttyUSB1', undefined]);
  }));

test('routes: direct-link failures keep their 403/503 status and never show the target to non-admins or job logs',
  { timeout: 60000 }, () => withServer(async ({ store, board, call, callAs }) => {
    const res = await call('POST', '/api/gates', { masterCode: '1234', gateConfig: {}, connType: 'network_tcp', netHost: '192.168.1.50' });
    const phone = String(res.body.phoneNumber);
    await verified(store, phone);
    const viewer = await callAs('viewer');
    assert.equal((await call('POST', `/api/gates/${phone}/share`, { username: 'viewer', role: 'readonly' })).status, 200);
    const leak = /192\.168\.1\.50|1040|ttyUSB/;
    for (const [err, code] of [
      [linkError('The gate address is not allowed', 403, '192.168.1.50:1040 (private)'), 403],
      [linkError("RS-232 serial support requires the optional 'serialport' package", 503, '/dev/ttyUSB0'), 503],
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
    board.fail = linkError('The gate connection failed (ECONNREFUSED)', 502, '192.168.1.50:1040: connect ECONNREFUSED');
    assert.equal((await call('POST', `/api/gates/${phone}/pull`, { what: 'transactions' })).status, 202);
    const job = await waitFor(async () => {
      const body = (await viewer('GET', `/api/gates/${phone}/job`)).body;
      return body.state === 'failed' && body;
    });
    assert.doesNotMatch(JSON.stringify(job), leak);
    assert.doesNotMatch((await viewer('GET', `/api/gates/${phone}/history`)).raw, leak);
  }));

test('routes: one connection at a time per TCP target or serial device, shared by pulls and live relays',
  { timeout: 60000 }, () => withServer(async ({ store, board, call, callAs }) => {
    const other2 = await callAs('staff2');
    const add = async (body: Record<string, unknown>) => {
      const res = await call('POST', '/api/gates', { masterCode: '1234', gateConfig: {}, ...body });
      assert.equal(res.status, 202);
      try { await verified(store, String(res.body.phoneNumber)); } catch (e) { console.log('DEBUG', JSON.stringify((await call('GET', '/api/gate-add')).body)); throw e; }
      return String(res.body.phoneNumber);
    };
    const a = await add({ connType: 'network_tcp', netHost: '192.168.1.50' });
    const b = await add({ connType: 'network_tcp', netHost: '192.168.1.50' });
    const other = await add({ connType: 'network_tcp', netHost: '192.168.1.60' });
    const serial = await add({ connType: 'rs232', serialDevice: '/dev/ttyUSB0' });

    let release!: () => void;
    board.holds.set('tcp:192.168.1.50:1040', new Promise<void>((r) => { release = r; }));
    try {
    assert.equal((await call('POST', `/api/gates/${a}/pull`, { what: 'residents' })).status, 202);
    await waitFor(async () => (await call('GET', `/api/gates/${a}/job`)).body.state === 'running');
    // Same host:port: refused for the other gate's relays and pulls, and for a new add on that target.
    assert.equal((await call('GET', `/api/gates/${b}/relays`)).status, 409);
    // Moving b to a free target is refused too while its old target is in use.
    assert.equal((await call('PUT', `/api/gates/${b}/login`, { netHost: '192.168.1.70' })).status, 409);
    // Another spelling of the same address shares the lock.
    assert.equal((await other2('POST', '/api/gates', { masterCode: '1234', gateConfig: {}, connType: 'network_tcp', netHost: '::ffff:192.168.1.50' })).status, 409);
    assert.equal((await call('POST', `/api/gates/${b}/pull`, { what: 'transactions' })).status, 409);
    assert.equal((await call('POST', '/api/gates', { masterCode: '1234', gateConfig: {}, connType: 'network_tcp', netHost: '192.168.1.50' })).status, 409);
    // Other targets run at the same time.
    assert.equal((await call('GET', `/api/gates/${other}/relays`)).status, 200);
    assert.equal((await call('GET', `/api/gates/${serial}/relays`)).status, 200);
    } finally { release(); }
    await waitFor(async () => (await call('GET', `/api/gates/${a}/job`)).body.state === 'done');
    assert.equal((await call('GET', `/api/gates/${b}/relays`)).status, 200);
  }));

test('routes: a second panel sharing a DKS System Phone gets a synthetic key and DKS Cloud is sent the dksPhone',
  { timeout: 60000 }, () => withServer(async ({ store, soap, call }) => {
    const gate = { masterCode: '1234', dksUser: 'dksuser', dksPassword: 'dks-secret', gateConfig: {} };
    assert.equal((await call('POST', '/api/gates', { ...gate, phoneNumber: '5550100' })).status, 202);
    await verified(store, '5550100');
    soap.length = 0;
    const second = await call('POST', '/api/gates', { ...gate, phoneNumber: '5550100', dksPhone: '5550100', dksUser: 'dksuser2' });
    assert.equal(second.status, 202);
    const key = String(second.body.phoneNumber);
    assert.match(key, /^900\d{7}$/);
    await verified(store, key);
    assert.equal((await dk.getGate(store, key))!.dksPhone, '5550100');
    const start = soap.find((s) => s.op === 'StartSessionSeries30')!.body;
    assert.match(start, /<PhoneNumber>5550100<\/PhoneNumber>/);
    assert.doesNotMatch(start, new RegExp(key));
    assert.equal((await call('GET', `/api/gates/${key}/login`)).body.dksPhone, '5550100');
    assert.doesNotMatch((await call('GET', '/api/gates')).raw, /dksPhone/);
    // Without its own phone, a dksPhone panel is allocated a key too; a direct gate never collides with a taken key.
    const third = await call('POST', '/api/gates', { ...gate, dksPhone: '5550100', dksUser: 'dksuser3' });
    assert.equal(third.status, 202);
    assert.notEqual(third.body.phoneNumber, key);
    assert.equal((await call('POST', '/api/gates', { ...gate, phoneNumber: '5550100', dksUser: 'dksuser4' })).status, 409);
    // A key still being added (verified = false) is taken too: a dksPhone panel on it gets a synthetic key, not 409.
    await dk.beginAddGate(store, { phoneNumber: '5550200', masterCode: '1234', dksUser: 'pending', dksPassword: 'p', connType: 'dks_voip' }, 'admin');
    const pending = await call('POST', '/api/gates', { ...gate, phoneNumber: '5550200', dksPhone: '5550200', dksUser: 'dksuser5' });
    assert.equal(pending.status, 202);
    assert.match(String(pending.body.phoneNumber), /^900\d{7}$/);
    await verified(store, String(pending.body.phoneNumber));
    // Live relays use the System Phone too.
    soap.length = 0;
    await verified(store, String(third.body.phoneNumber));
    assert.equal((await call('GET', `/api/gates/${key}/relays`)).status, 200);
    assert.match(soap.find((s) => s.op === 'GetRelays')!.body, /<PhoneNumber>5550100<\/PhoneNumber>/);
  }));

test('C1 regression: direct Series-30 send + verbatim check-pull passes verifySend with series30VerifyIgnore',
  { timeout: 60000 }, () => withServer(async ({ store, board, call }) => {
    const res = await call('POST', '/api/gates', {
      masterCode: '1234', gateConfig: {}, connType: 'network_tcp', netHost: '192.168.1.99',
    });
    assert.equal(res.status, 202);
    const phone = String(res.body.phoneNumber);
    await verified(store, phone);

    // Stage a resident edit and send to firmware 0x31 board (persists 'D' bytes verbatim, including
    // overwritten [0x15, 0x1d) stamps and 0xFF-filled [0xc00, 0xf80) tail).
    board.firmware = 0x31;
    const add1 = await call('POST', `/api/gates/${phone}/residents`, {
      directoryCode: '102', name: 'Verif, A', areaCode: '214', phone: '5550102', entryCode: '2233', securityLevel: 0, hidden: false, cards: [],
    });
    assert.equal(add1.status, 201);
    assert.equal((await call('POST', `/api/gates/${phone}/send`, { confirm: true })).status, 202);
    await waitFor(async () => {
      const st = (await call('GET', `/api/gates/${phone}/job`)).body.state;
      return st === 'done' || st === 'failed';
    });
    const job1 = (await call('GET', `/api/gates/${phone}/job`)).body;
    assert.equal(job1.state, 'done', `expected send to verify cleanly, got: ${JSON.stringify(job1)}`);
    assert.equal((await dk.cacheStatus(store, phone)).edited, false);

    // Also verify firmware 0x32 board (only [0x15, 0x1d) masked; [0xc00, 0xf80) still checked).
    board.firmware = 0x32;
    const add2 = await call('POST', `/api/gates/${phone}/residents`, {
      directoryCode: '103', name: 'Verif, B', areaCode: '214', phone: '5550103', entryCode: '4455', securityLevel: 0, hidden: false, cards: [],
    });
    assert.equal(add2.status, 201);
    assert.equal((await call('POST', `/api/gates/${phone}/send`, { confirm: true })).status, 202);
    await waitFor(async () => {
      const st = (await call('GET', `/api/gates/${phone}/job`)).body.state;
      return st === 'done' || st === 'failed';
    });
    const job2 = (await call('GET', `/api/gates/${phone}/job`)).body;
    assert.equal(job2.state, 'done', `expected fw 0x32 send to verify cleanly, got: ${JSON.stringify(job2)}`);
    assert.equal((await dk.cacheStatus(store, phone)).edited, false);

    // Confirm series30VerifyIgnore(0x32) does NOT ignore [0xc00, 0xf80) while 0x31 does.
    assert.deepEqual(dk.series30VerifyIgnore(0x31), { 'names.bin': [[0x15, 0x1d], [0xc00, 0xf80]] });
    assert.deepEqual(dk.series30VerifyIgnore(0x32), { 'names.bin': [[0x15, 0x1d]] });

    // H1: series30-stream masks bytes 0..3 of info.config (which echo the master code on pre-0x50 boards).
    const log1 = (job1.log as string[]).join('\n');
    assert.match(log1, /config \*\* \*\* \*\* \*\* 0x00 0xeb 0x40 0x00 0x00 0x00 0x00 0x31/);
    assert.doesNotMatch(log1, /config 0x41 0x41 0x41 0x41/);
  }));

test('H1 regression: series30-stream masks master code bytes 0..3 in info.config log', async () => {
  // Simulate a pre-0x50 board (protocol 0x45) which echoes the master code ("4821" -> 0x04 0x08 0x02 0x01) in config[0..3].
  const board = new Board(Buffer.alloc(dk.S30_IMAGE_SIZE, 0xff), 0x32);
  board.protocol = 0x45;
  board.configPrefix = [0x04, 0x08, 0x02, 0x01];
  const logs: string[] = [];
  await pullResidentsImage(
    () => board.open({ phoneNumber: '5550100', masterCode: '4821', systemFamily: 'series30', connType: 'network_tcp', netHost: '192.168.1.99' }),
    { masterCode: '4821', timing: FAST, onStatus: (line) => logs.push(line) },
  );
  const configLine = logs.find((l) => /config /.test(l));
  assert.ok(configLine, `expected Board/config log line, got: ${JSON.stringify(logs)}`);
  assert.match(configLine, /config \*\* \*\* \*\* \*\* 0x00 0xeb 0x40 0x00 0x00 0x00 0x00 0x32/);
  assert.doesNotMatch(configLine, /0x04 0x08 0x02 0x01/);
});

