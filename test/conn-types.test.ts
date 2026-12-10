// Run with: node --test test/conn-types.test.ts
// DKS Cloud connection types (CONNTYPESPLAN Phase 1): FULLHTTP.BIN codec, the four SOAP modes, retries/CancelSession,
// IM Server Modem incremental transactions, gate list storage and the HTTP routes. DKS Cloud is always faked.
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

// ---------------------------------------------------------------------------------------------------------------
// Fixtures

const names64 = () => crypto.randomBytes(dk.FULLHTTP_NAMES_LEN);
const residentFiles = () => ({
  'names.bin': names64(),
  'phone.bin': crypto.randomBytes(dk.FULLHTTP_PHONE_LEN),
  'cards.bin': crypto.randomBytes(dk.FULLHTTP_CARDS_LEN),
});

// A 10-byte rcv_out record dated Dec 4 (keypad code 1234); `minute` is BCD.
const txRecord = (minute: number, hour = 0x08) => Buffer.from([0x12, 0x04, hour, minute, 0x01, 0x12, 0x34, 0x00, 0xff, 0xff]);

// A TMP.BIN ring buffer: 10,000 records + 6-byte trailer (99 99 <wrap> <next write address, 3 bytes BE>).
function ringBuffer(records: Buffer[], { wrapped = false, next = records.length } = {}): Buffer {
  const body = Buffer.alloc(10000 * 10, 0xff);
  records.forEach((rec, i) => rec.copy(body, i * 10));
  const trailer = Buffer.from([0x99, 0x99, wrapped ? 0x99 : 0x55, 0, 0, 0]);
  trailer.writeUIntBE(0xa0000 + next * 10, 3, 3);
  return Buffer.concat([body, trailer]);
}

const CRED = { user: 'u', password: 'p', phoneNumber: '5550100', masterCode: '1234' };

type Call = { op: string; args: unknown[] };

// A fake DKS client for gate-pull: records every call; `files` answers GetDataFile; `wait` decides the session outcome.
function fakeClient(opts: {
  files?: Record<string, Buffer>;
  wait?: (opts: { timeoutMs?: number }) => Promise<{ status: string; success: boolean }>;
  sendReply?: string;
} = {}) {
  const calls: Call[] = [];
  const rec = (op: string, value: string) => (...args: unknown[]): Promise<string> => { calls.push({ op, args }); return Promise.resolve(value); };
  return {
    calls,
    ops: () => calls.map((c) => c.op),
    startSessionSeries30: rec('StartSessionSeries30', 'sess-1'),
    receiveTransactionData: rec('ReceiveTransactionData', 'OK'),
    receiveResidentData: rec('ReceiveResidentData', 'OK'),
    sendResidentData: rec('SendResidentData', opts.sendReply ?? 'OK'),
    endSession: rec('EndSession', 'OK'),
    cancelSession: rec('CancelSession', 'OK'),
    getRelays: rec('GetRelays', '0000000000000000000'),
    setRelays: rec('SetRelays', 'OK'),
    waitForSession: (sessionId: unknown, waitOpts: { timeoutMs?: number } = {}): Promise<{ status: string; success: boolean }> => {
      calls.push({ op: 'WaitForSession', args: [sessionId, waitOpts] });
      return opts.wait ? opts.wait(waitOpts) : Promise.resolve({ status: 'Session Complete: Success', success: true });
    },
    getDataFile: (sessionId: unknown, name: string) => {
      calls.push({ op: 'GetDataFile', args: [sessionId, name] });
      const buf = opts.files?.[name];
      return buf ? Promise.resolve(buf) : Promise.reject<Buffer>(new Error(`no ${name}`));
    },
  };
}

// A fake DkWebService.asmx: `handler(op, body)` returns [status, resultText] (or a raw string body for non-XML).
async function withSoapServer(
  handler: (op: string, body: string) => [number, string],
  fn: (url: string, seen: { op: string; body: string }[]) => Promise<void>,
) {
  const seen: { op: string; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const op = /\/(\w+)"$/.exec(String(req.headers.soapaction || ''))?.[1] || '';
      seen.push({ op, body });
      const [status, text] = handler(op, body);
      res.statusCode = status;
      res.end(status === 200 ? `<soap:Envelope><soap:Body><${op}Response><${op}Result>${text}</${op}Result></${op}Response></soap:Body></soap:Envelope>` : text);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as net.AddressInfo;
  try { await fn(`http://127.0.0.1:${port}/DkWebService.asmx`, seen); } finally { await new Promise<void>((r) => server.close(() => r())); }
}

const field = (body: string, name: string) => {
  const m = new RegExp(`<${name}>([^<]*)</${name}>|<${name}\\s*/>`).exec(body);
  assert.ok(m, `SOAP body has ${name}`);
  return m[1] ?? '';
};

// ---------------------------------------------------------------------------------------------------------------
// 1.2 FULLHTTP.BIN codec

test('FULLHTTP.BIN: pack/unpack is a byte-exact round trip with a 0xFF gap at the documented offsets', () => {
  assert.equal(dk.FULLHTTP_SIZE, 131072);
  assert.equal(dk.FULLHTTP_NAMES_LEN + dk.FULLHTTP_GAP_LEN + dk.FULLHTTP_PHONE_LEN + dk.FULLHTTP_CARDS_LEN, dk.FULLHTTP_SIZE);
  const files = residentFiles();
  const image = dk.packFullHttpBin(files);
  assert.equal(image.length, 131072);
  assert.ok(image.subarray(0, 64000).equals(files['names.bin']));
  assert.ok(image.subarray(64000, 68992).every((b) => b === 0xff));
  assert.ok(image.subarray(68992, 99072).equals(files['phone.bin']));
  assert.ok(image.subarray(99072, 131072).equals(files['cards.bin']));
  const back = dk.unpackFullHttpBin(image);
  for (const name of ['names.bin', 'phone.bin', 'cards.bin'] as const) assert.ok(back[name].equals(files[name]), name);
  // Copies, not views: changing the image leaves the unpacked files alone.
  image[0] ^= 0xff;
  assert.ok(back['names.bin'].equals(files['names.bin']));
  assert.ok(dk.packFullHttpBin(back).equals(dk.packFullHttpBin(files)));
});

test('FULLHTTP.BIN: wrong sizes are refused; 10-area-code names.bin gets an explicit message', () => {
  assert.throws(() => dk.unpackFullHttpBin(Buffer.alloc(131071)), /131072 bytes \(got 131071\)/);
  assert.throws(() => dk.unpackFullHttpBin(Buffer.alloc(0)), /got 0/);
  const files = residentFiles();
  assert.throws(() => dk.packFullHttpBin({ ...files, 'names.bin': Buffer.alloc(63104) }), /10-area-code mode/);
  assert.throws(() => dk.packFullHttpBin({ ...files, 'names.bin': Buffer.alloc(63999) }), /64000-byte names\.bin \(got 63999\)/);
  assert.throws(() => dk.packFullHttpBin({ ...files, 'phone.bin': Buffer.alloc(30081) }), /30080-byte phone\.bin/);
  assert.throws(() => dk.packFullHttpBin({ ...files, 'cards.bin': Buffer.alloc(1) }), /32000-byte cards\.bin/);
});

test('decodeFileText: empty, whitespace and "None" replies are empty files; other text is still refused', () => {
  for (const text of ['', '   ', '\r\n\t', 'None', 'none', ' NONE ', null, undefined]) {
    assert.equal(dk.decodeFileText(text).length, 0, JSON.stringify(text));
  }
  assert.ok(dk.decodeFileText(' 0aFF ').equals(Buffer.from([0x0a, 0xff])));
  assert.throws(() => dk.decodeFileText('Session not found'), /something other than a file/);
});

// ---------------------------------------------------------------------------------------------------------------
// 1.1 Connection type metadata

test('checkConnType / capabilitiesFor / CONN_TYPE_META', () => {
  assert.deepEqual([...dk.CONN_TYPES], ['dks_cellular', 'dks_data_ip', 'dks_voip', 'im_server_modem', 'network_tcp', 'rs232', 'local_serial']);
  for (const blank of [undefined, null, '']) assert.equal(dk.checkConnType(blank), 'dks_cellular');
  for (const t of dk.CONN_TYPES) assert.equal(dk.checkConnType(t), t);
  for (const bad of ['DKS Cellular', 'modem', 3, {}]) {
    assert.throws(() => dk.checkConnType(bad), (err: Error & { status?: number }) =>
      err.status === 400 && /dks_cellular, dks_data_ip, dks_voip, im_server_modem, network_tcp, rs232, or local_serial/.test(err.message));
  }
  const s30Base = {
    systemFamily: 'series30',
    maxRelays: 19,
    builtInRelays: 3,
    maxDirectorySlots: 3000,
    imageSizeBytes: 131072,
    writesEnabled: true,
    supportsTracker: true,
    supportsElevators: true,
    supportsApb: true,
    supportsAreaCodes: true,
    supportsDirDigits: true,
    supportsHiddenDirectory: true,
    supportsFlashCodes: false,
    supportsCallForward: false,
    supportsDnd: false,
    supportsBoardEmail: false,
    supportsDeviceTypes: false,
    supportsResidentTimeZones: false,
    entryCodeDigits: 4,
    allowedConnTypes: [...dk.CONN_TYPES],
  };
  const wOff = { enable1812Writes: false };
  assert.deepEqual(dk.capabilitiesFor({ connType: 'dks_cellular', systemFamily: 'series30' }, wOff),
    { ...s30Base, liveRelays: true, fullImageSync: false, incrementalTransactions: false, serverInitiated: true });
  assert.deepEqual(dk.capabilitiesFor({ connType: 'dks_data_ip', systemFamily: 'series30' }, wOff),
    { ...s30Base, liveRelays: true, fullImageSync: true, incrementalTransactions: false, serverInitiated: true });
  assert.deepEqual(dk.capabilitiesFor({ connType: 'dks_voip', systemFamily: 'series30' }, wOff),
    { ...s30Base, liveRelays: true, fullImageSync: true, incrementalTransactions: false, serverInitiated: true });
  assert.deepEqual(dk.capabilitiesFor({ connType: 'im_server_modem', systemFamily: 'series30' }, wOff),
    { ...s30Base, liveRelays: false, fullImageSync: false, incrementalTransactions: true, serverInitiated: true });
  assert.deepEqual(dk.capabilitiesFor({ connType: 'local_serial', systemFamily: 'series30' }, wOff),
    { ...s30Base, liveRelays: false, fullImageSync: true, incrementalTransactions: false, serverInitiated: false });
  assert.equal(dk.CONN_TYPE_META.im_server_modem.relayComType, null);
  assert.equal(dk.CONN_TYPE_META.local_serial.relayComType, null);
  assert.equal(dk.CONN_TYPE_META.dks_voip.relayComType, 'DKS VoIP Voice + Data');
  for (const t of ['network_tcp', 'rs232'] as const) {
    assert.deepEqual(dk.capabilitiesFor({ connType: t, systemFamily: 'series30' }, wOff),
      { ...s30Base, liveRelays: true, fullImageSync: true, incrementalTransactions: false, serverInitiated: true });
  }
  // Series-1812 capability matrix (writes gated by enable1812Writes; liveRelays enabled immediately on cellular + network_tcp).
  const s1812Cell = dk.capabilitiesFor({ connType: 'dks_cellular', systemFamily: 'series1812' }, wOff);
  assert.equal(s1812Cell.systemFamily, 'series1812');
  assert.equal(s1812Cell.liveRelays, true);
  assert.equal(s1812Cell.fullImageSync, true);
  assert.equal(s1812Cell.writesEnabled, false);
  assert.equal(s1812Cell.maxRelays, 8);
  assert.equal(s1812Cell.builtInRelays, 2);
  assert.equal(s1812Cell.imageSizeBytes, 6144);
  assert.equal(s1812Cell.entryCodeDigits, 5);
  assert.deepEqual(s1812Cell.allowedConnTypes, [...dk.SERIES1812_CONN_TYPES]);
  assert.equal(dk.capabilitiesFor({ connType: 'network_tcp', systemFamily: 'series1812' }, { enable1812Writes: true }).writesEnabled, true);
  assert.equal(dk.capabilitiesFor({ connType: 'network_tcp', systemFamily: 'series1812' }, wOff).liveRelays, true);
  assert.equal(dk.capabilitiesFor({ connType: 'rs232', systemFamily: 'series1812' }, wOff).liveRelays, false);
  assert.throws(() => dk.checkConnTypeForFamily('dks_data_ip', 'series1812'), (err: Error & { status?: number }) => err.status === 400);
  assert.throws(() => dk.checkConnTypeForFamily('dks_voip', 'series1812'), (err: Error & { status?: number }) => err.status === 400);
  assert.equal(dk.defaultNetPortFor('series30'), 1040);
  assert.equal(dk.defaultNetPortFor('series1812'), 1500);
});

// ---------------------------------------------------------------------------------------------------------------
// 1.3 Session requests, pulls and sends for each connection type

test('buildSessionRequest: ",Client" master code for client modes, per-type dial delay, maskRequest hides both', () => {
  const opts = { user: 'acct', password: 'pw', masterCode: '1234', phoneNumber: '5550100' };
  const expect = { dks_cellular: ['1234', '3'], dks_data_ip: ['1234,Client', '3'], dks_voip: ['1234,Client', '3'], im_server_modem: ['1234', '20'] };
  for (const t of dk.SOAP_CONN_TYPES) {
    const req = dk.buildSessionRequest('residents', { ...opts, connType: t });
    assert.deepEqual([req.masterCode, req.dialDelay], expect[t], t);
    assert.equal('connType' in req, false);
    const masked = dk.maskRequest(req, 'acct');
    assert.equal(masked.masterCode, '<hidden>');
    assert.doesNotMatch(JSON.stringify(masked), /1234|Client|"pw"/);
  }
  assert.equal(dk.buildSessionRequest('residents', opts).masterCode, '1234');
  // An explicit dial delay still wins.
  assert.equal(dk.buildSessionRequest('transactions', { ...opts, connType: 'im_server_modem', dialDelay: '7' }).dialDelay, '7');
});

test('pullFromGate residents: client modes read one FULLHTTP.BIN names.bin and split it; others read three files', async () => {
  const files = residentFiles();
  const image = dk.packFullHttpBin(files);
  for (const t of ['dks_data_ip', 'dks_voip'] as const) {
    const client = fakeClient({ files: { 'names.bin': image } });
    const { files: got } = await dk.pullFromGate(client, 'residents', {} as dk.SessionSeries30Params, { connType: t });
    assert.deepEqual(client.calls.filter((c) => c.op === 'GetDataFile').map((c) => c.args[1]), ['names.bin'], t);
    for (const name of ['names.bin', 'phone.bin', 'cards.bin'] as const) assert.ok(got[name].equals(files[name]), `${t} ${name}`);
    assert.equal(client.ops().includes('CancelSession'), false);
    assert.equal(client.ops().at(-1), 'EndSession');
  }
  for (const t of ['dks_cellular', 'im_server_modem'] as const) {
    const client = fakeClient({ files });
    const { files: got } = await dk.pullFromGate(client, 'residents', {} as dk.SessionSeries30Params, { connType: t });
    assert.deepEqual(client.calls.filter((c) => c.op === 'GetDataFile').map((c) => c.args[1]), ['names.bin', 'phone.bin', 'cards.bin'], t);
    assert.ok(got['names.bin'].equals(files['names.bin']));
  }
});

test('pullFromGate: session wait defaults to 20 minutes for IM Server Modem, 15 otherwise; TransactionBytes passed through', async () => {
  for (const t of dk.CONN_TYPES) {
    const client = fakeClient({ files: { 'rcv_out.bin': Buffer.alloc(0) } });
    const marker = 'AB'.repeat(12);
    const { files } = await dk.pullFromGate(client, 'transactions', {} as dk.SessionSeries30Params, { connType: t, transactionBytes: marker });
    const wait = client.calls.find((c) => c.op === 'WaitForSession')!.args[1] as { timeoutMs: number };
    assert.equal(wait.timeoutMs, (t === 'im_server_modem' ? 20 : 15) * 60_000, t);
    assert.equal(client.calls.find((c) => c.op === 'ReceiveTransactionData')!.args[1], marker);
    assert.equal(files['rcv_out.bin'].length, 0); // an empty incremental pull is a valid result
  }
  // Without a marker the all-zero marker (whole buffer) is used; waitOptions still override the default.
  const client = fakeClient({ files: { 'rcv_out.bin': Buffer.alloc(0) } });
  await dk.pullFromGate(client, 'transactions', {} as dk.SessionSeries30Params, { waitOptions: { timeoutMs: 5 } });
  assert.equal(client.calls.find((c) => c.op === 'ReceiveTransactionData')!.args[1], '0'.repeat(24));
  assert.equal((client.calls.find((c) => c.op === 'WaitForSession')!.args[1] as { timeoutMs: number }).timeoutMs, 5);
});

test('pullFromGate / pushToGate: CancelSession before EndSession on timeout or failure, never on success', async () => {
  const timedOut = fakeClient({ wait: () => Promise.reject(new Error('Session sess-1 timed out. Last status: Dialing')) });
  await assert.rejects(dk.pullFromGate(timedOut, 'residents', {} as dk.SessionSeries30Params), /timed out/);
  assert.deepEqual(timedOut.ops().slice(-2), ['CancelSession', 'EndSession']);

  const unsuccessful = fakeClient({ wait: () => Promise.resolve({ status: 'Session Complete: Failed', success: false }) });
  await assert.rejects(dk.pushToGate(unsuccessful, {} as dk.SessionSeries30Params, { files: residentFiles(), maps: {} }), /without success/);
  assert.deepEqual(unsuccessful.ops().slice(-2), ['CancelSession', 'EndSession']);

  // A failing CancelSession does not stop EndSession.
  const cancelFails = fakeClient({ wait: () => Promise.reject(new Error('boom')) });
  cancelFails.cancelSession = () => Promise.reject(new Error('cancel refused'));
  const lines: string[] = [];
  await assert.rejects(dk.pullFromGate(cancelFails, 'residents', {} as dk.SessionSeries30Params, { onStatus: (s) => lines.push(s) }), /boom/);
  assert.ok(lines.includes('CancelSession: cancel refused'));
  assert.equal(cancelFails.ops().at(-1), 'EndSession');

  const ok = fakeClient();
  await dk.pushToGate(ok, {} as dk.SessionSeries30Params, { files: residentFiles(), maps: {} });
  assert.equal(ok.ops().includes('CancelSession'), false);
});

test('pushToGate: client modes send the packed image as names_bin with the other five SOAP fields empty', async () => {
  const files = residentFiles();
  const maps = { 'names.bin': Buffer.alloc(500, 1), 'phone.bin': Buffer.alloc(235, 1), 'cards.bin': Buffer.alloc(250, 1) };
  for (const t of ['dks_data_ip', 'dks_voip'] as const) {
    await withSoapServer((op) => {
      if (op === 'StartSessionSeries30') return [200, 'sess-9'];
      if (op === 'GetSessionStatus') return [200, 'Session Complete: Success'];
      return [200, 'OK'];
    }, async (url, seen) => {
      const client = new dk.DksCloudClient({ url, retryDelayMs: 0 });
      await dk.pushToGate(client, dk.buildSessionRequest('send', { ...CRED, residentCounts: [1, 0], connType: t }), {
        files, maps, connType: t, waitOptions: { intervalMs: 1 },
      });
      const start = seen.find((s) => s.op === 'StartSessionSeries30')!.body;
      assert.equal(field(start, 'MasterCode'), '1234,Client');
      const send = seen.find((s) => s.op === 'SendResidentData')!.body;
      assert.ok(dk.decodeFileText(field(send, 'names_bin')).equals(dk.packFullHttpBin(files)), t);
      for (const empty of ['phone_bin', 'cards_bin', 'names_map', 'phone_map', 'cards_map']) assert.equal(field(send, empty), '', `${t} ${empty}`);
      assert.deepEqual(seen.map((s) => s.op).slice(-1), ['EndSession']);
    });
  }
  // Cellular keeps the three files and their maps.
  const client = fakeClient();
  await dk.pushToGate(client, {} as dk.SessionSeries30Params, { files, maps, connType: 'dks_cellular' });
  const arg = client.calls.find((c) => c.op === 'SendResidentData')!.args[1] as { files: Record<string, Buffer>; fullImage?: Buffer };
  assert.equal(arg.fullImage, undefined);
  assert.deepEqual(Object.keys(arg.files).sort(), ['cards.bin', 'names.bin', 'phone.bin']);
});

test('DksCloudClient.sendResidentData: names.bin alone with no maps leaves the other five fields empty', async () => {
  await withSoapServer(() => [200, 'OK'], async (url, seen) => {
    const image = dk.packFullHttpBin(residentFiles());
    await new dk.DksCloudClient({ url }).sendResidentData('s', { files: { 'names.bin': image } });
    const body = seen[0].body;
    assert.equal(dk.decodeFileText(field(body, 'names_bin')).length, 131072);
    for (const empty of ['phone_bin', 'cards_bin', 'names_map', 'phone_map', 'cards_map']) assert.equal(field(body, empty), '');
  });
});

test('relays: UserID "/cellular" for DKS Cellular, "/client" for Data over IP and VoIP; IM Server Modem is refused (409)', async () => {
  await withSoapServer((op) => [200, op === 'GetRelays' ? '0000000000000000000' : 'OK'], async (url, seen) => {
    const client = new dk.DksCloudClient({ url });
    const expected = { dks_cellular: 'u/cellular', dks_data_ip: 'u/client', dks_voip: 'u/client' } as const;
    for (const [t, userId] of Object.entries(expected) as [dk.ConnType, string][]) {
      seen.length = 0;
      await dk.checkRelays(client, { ...CRED, connType: t });
      assert.equal(field(seen[0].body, 'UserID'), userId, `GetRelays ${t}`);
      seen.length = 0;
      await dk.controlRelays(client, { ...CRED, connType: t, retryMs: 1 }, { 1: true });
      assert.ok(seen.some((s) => s.op === 'SetRelays' && field(s.body, 'UserID') === userId), `SetRelays ${t}`);
      // Relay calls use the plain master code (no ",Client").
      assert.ok(seen.every((s) => field(s.body, 'MasterCode') === '1234'));
    }
    seen.length = 0;
    const refused = (err: Error & { status?: number }) => err.status === 409 && err.message === dk.LIVE_RELAYS_UNSUPPORTED;
    await assert.rejects(dk.checkRelays(client, { ...CRED, connType: 'im_server_modem' }), refused);
    await assert.rejects(dk.controlRelays(client, { ...CRED, connType: 'im_server_modem' }, { 1: true }), refused);
    assert.equal(seen.length, 0, 'no SOAP call for IM Server Modem relays');
  });
});

test('DksCloudClient retries: transient replies/faults/5xx are retried; credential failures and 4xx are not', async () => {
  const script = (replies: [number, string][]) => {
    let i = 0;
    return (op: string): [number, string] => (op === 'StartSessionSeries30' ? replies[Math.min(i++, replies.length - 1)] : [200, 'OK']);
  };
  const starts = (seen: { op: string }[]) => seen.filter((s) => s.op === 'StartSessionSeries30').length;
  const request = dk.buildSessionRequest('residents', CRED);

  await withSoapServer(script([[200, 'Error: Session already in progress'], [500, 'boom'], [200, 'sess-ok']]), async (url, seen) => {
    const log: string[] = [];
    const id = await new dk.DksCloudClient({ url, retryDelayMs: 0, log: (m) => log.push(m) }).startSessionSeries30(request);
    assert.equal(id, 'sess-ok');
    assert.equal(starts(seen), 3);
    assert.ok(log.some((m) => /try 1 of 5 failed/.test(m)));
  });
  await withSoapServer(script([[500, '<soap:Envelope><soap:Body><soap:Fault><faultstring>Server busy</faultstring></soap:Fault></soap:Body></soap:Envelope>'], [200, 'sess-2']]), async (url, seen) => {
    assert.equal(await new dk.DksCloudClient({ url, retryDelayMs: 0 }).startSessionSeries30(request), 'sess-2');
    assert.equal(starts(seen), 2);
  });
  await withSoapServer(script([[200, 'Invalid login or password']]), async (url, seen) => {
    const client = new dk.DksCloudClient({ url, retryDelayMs: 0 });
    await assert.rejects(dk.pullFromGate(client, 'residents', request), /StartSessionSeries30: Invalid login/);
    assert.equal(starts(seen), 1);
  });
  await withSoapServer(script([[401, 'Access denied']]), async (url, seen) => {
    await assert.rejects(new dk.DksCloudClient({ url, retryDelayMs: 0 }).startSessionSeries30(request), /HTTP 401/);
    assert.equal(starts(seen), 1);
  });
  await withSoapServer(script([[503, 'down']]), async (url, seen) => {
    await assert.rejects(new dk.DksCloudClient({ url, retryDelayMs: 0, maxRetries: 3 }).startSessionSeries30(request), /HTTP 503/);
    assert.equal(starts(seen), 3);
  });
  assert.equal(dk.isTransientDksError(new Error('Invalid comType')), false);
  assert.equal(dk.isTransientDksError(new Error('fetch failed')), true);
  assert.equal(dk.isTransientDksReply('Not authorized'), false);
  assert.equal(dk.isTransientDksReply('sess-123'), false);
});

test('buildTxMarker: ring buffer index + newest record, incremental index advance, null when nothing was read', () => {
  const recs = [txRecord(0x10), txRecord(0x11), txRecord(0x12)];
  const marker = (index: number, rec: Buffer) => {
    const out = Buffer.alloc(12);
    out.writeUInt16LE(index, 0);
    rec.copy(out, 2);
    return out.toString('hex').toUpperCase();
  };
  assert.equal(dk.buildTxMarker(ringBuffer(recs)), marker(2, recs[2]));
  // Wrapped with the next write at 0: the newest record is the last slot.
  const full = Array.from({ length: 10000 }, (_, i) => txRecord(i % 2 ? 0x21 : 0x20));
  assert.equal(dk.buildTxMarker(ringBuffer(full, { wrapped: true, next: 0 })), marker(9999, full[9999]));
  assert.equal(dk.buildTxMarker(ringBuffer([], { next: 0 })), null);
  // Incremental (flat N x 10): previous index advanced by the records read.
  const flat = Buffer.concat(recs.slice(0, 2));
  assert.equal(dk.buildTxMarker(flat, marker(5, recs[0])), marker(7, recs[1]));
  assert.equal(dk.buildTxMarker(flat, marker(9999, recs[0])), marker(1, recs[1]));
  assert.equal(dk.buildTxMarker(flat, null), marker(1, recs[1]));
  assert.equal(dk.buildTxMarker(flat, '0'.repeat(24)), marker(1, recs[1]));
  assert.equal(dk.buildTxMarker(Buffer.alloc(0), marker(5, recs[0])), null);
  assert.equal(dk.buildTxMarker(Buffer.alloc(30, 0xff)), null);
  assert.match(dk.buildTxMarker(flat)!, /^[0-9A-F]{24}$/);
});

// ---------------------------------------------------------------------------------------------------------------
// Database-backed tests

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8')) as { database?: Record<string, unknown> };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-conn-db-'));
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
const PW = 'correct horse battery staple';
const GATE = { phoneNumber: '5550100', masterCode: '1234', dksUser: 'dksuser', dksPassword: 'dks-secret' };

function withStore(fn: (store: dk.Store) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-conn-store-'));
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const store = await dk.openStore({ connection: TEST_DB, keyFile: path.join(dir, 'key'), schema });
    try {
      await fn(store);
    } finally {
      await store.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await dk.closeStore(store);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('gate list: conn_type stored on add, kept or changed by updateGateLogin, listed by userGates', withStore(async (store) => {
  await dk.createUser(store, { username: 'admin', password: PW, email: 'admin@example.org', createdBy: 'setup', mustChangePassword: false });
  await assert.rejects(dk.registerGate(store, { ...GATE, connType: 'cellular' }, 'admin'), (err: Error & { status?: number }) => err.status === 400);
  await dk.registerGate(store, { ...GATE, connType: 'dks_voip' }, 'admin');
  await dk.registerGate(store, { ...GATE, phoneNumber: '5550101' }, 'admin');
  assert.equal((await dk.getGate(store, GATE.phoneNumber))!.connType, 'dks_voip');
  assert.equal((await dk.getGate(store, '5550101'))!.connType, 'dks_cellular');
  assert.deepEqual((await dk.userGates(store, 'admin')).map((g) => [g.phoneNumber, g.connType]),
    [[GATE.phoneNumber, 'dks_voip'], ['5550101', 'dks_cellular']]);

  // Not given: kept. Given: validated and saved.
  assert.equal((await dk.updateGateLogin(store, GATE.phoneNumber, { masterCode: '4321' })).connType, 'dks_voip');
  assert.equal((await dk.updateGateLogin(store, GATE.phoneNumber, { connType: 'im_server_modem' })).connType, 'im_server_modem');
  await assert.rejects(dk.updateGateLogin(store, GATE.phoneNumber, { connType: 'nope' }), (err: Error & { status?: number }) => err.status === 400);

  // Pending adds store it too; an unknown stored value reads as DKS Cellular.
  await dk.beginAddGate(store, { ...GATE, phoneNumber: '5550102', connType: 'dks_data_ip' }, 'admin');
  assert.equal((await dk.one<{ conn_type: string }>(store, 'SELECT conn_type FROM managed_gates WHERE phone = $1', ['5550102']))!.conn_type, 'dks_data_ip');
  await dk.run(store, "UPDATE managed_gates SET conn_type = 'garbage' WHERE phone = '5550101'");
  assert.equal((await dk.getGate(store, '5550101'))!.connType, 'dks_cellular');
}));

test('mergeTransactions: IM Server Modem incremental pulls never gap, accept 0 bytes, and keep/advance the marker', withStore(async (store) => {
  await dk.createUser(store, { username: 'admin', password: PW, email: 'admin@example.org', createdBy: 'setup', mustChangePassword: false });
  await dk.registerGate(store, { ...GATE, connType: 'im_server_modem' }, 'admin');
  const phone = GATE.phoneNumber;
  const at = new Date('2026-12-05T12:00:00Z');
  assert.equal(await dk.txLastMarker(store, phone), null);

  // First (whole ring) pull.
  const ring = ringBuffer([txRecord(0x10), txRecord(0x11), txRecord(0x12)]);
  const firstMarker = dk.buildTxMarker(ring, null);
  assert.deepEqual(await dk.mergeTransactions(store, phone, ring, at, { nextMarker: firstMarker }), { added: 3, kept: 0, gap: false });
  assert.equal(await dk.txLastMarker(store, phone), firstMarker);

  // Empty incremental pull: nothing added, no gap, marker preserved.
  const empty = Buffer.alloc(0);
  assert.deepEqual(await dk.mergeTransactions(store, phone, empty, at, { incremental: true, nextMarker: dk.buildTxMarker(empty, firstMarker) }),
    { added: 0, kept: 0, gap: false });
  assert.equal(await dk.txLastMarker(store, phone), firstMarker);

  // Non-empty incremental pull: only new events, no overlap yet no gap, marker advanced.
  const delta = Buffer.concat([txRecord(0x20), txRecord(0x21)]);
  const nextMarker = dk.buildTxMarker(delta, firstMarker)!;
  assert.deepEqual(await dk.mergeTransactions(store, phone, delta, at, { incremental: true, nextMarker }), { added: 2, kept: 0, gap: false });
  assert.equal(await dk.txLastMarker(store, phone), nextMarker);
  assert.equal(Buffer.from(nextMarker, 'hex').readUInt16LE(0), 4);
  const { records } = await dk.readTransactionPage(store, phone);
  assert.deepEqual(records.map((r) => r.minute), [10, 11, 12, 20, 21]);

  // The same non-overlapping data on a ring-buffer gate is reported as a gap (unchanged behavior).
  assert.equal((await dk.mergeTransactions(store, phone, Buffer.concat([txRecord(0x30)]), at)).gap, true);
  assert.equal(await dk.txLastMarker(store, phone), nextMarker, 'no nextMarker keeps the saved one');
}));

// ---------------------------------------------------------------------------------------------------------------
// HTTP routes against a fake DKS Cloud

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

type Reply = { status: number; body: Record<string, unknown> };

async function withServer(fn: (ctx: {
  store: dk.Store;
  call: (method: string, url: string, body?: Record<string, unknown>) => Promise<Reply>;
  soap: { op: string; body: string }[];
  tx: { data: Buffer };
}) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-conn-app-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const files = syntheticFiles();
  const image = dk.packFullHttpBin(files);
  const soap: { op: string; body: string }[] = [];
  const tx = { data: Buffer.alloc(0) };
  let clientMode = false;
  // Answers like DKS Cloud: a "<code>,Client" session serves the FULLHTTP.BIN image as names.bin and nothing else.
  const fakeDks = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const op = /\/(\w+)"$/.exec(String(req.headers.soapaction || ''))?.[1] || '';
      soap.push({ op, body });
      const result = (text: string) => res.end(`<${op}Result>${text}</${op}Result>`);
      if (op === 'StartSessionSeries30') clientMode = /<MasterCode>\d{4},Client<\/MasterCode>/.test(body);
      if (op === 'GetDataFile') {
        const name = /<fileType>([^<]+)<\/fileType>/.exec(body)?.[1] || '';
        if (name === 'rcv_out.bin') return result(dk.encodeFileText(tx.data));
        const buf = clientMode ? (name === 'names.bin' ? image : null) : files[name as keyof typeof files] ?? null;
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
  const dksPort = (fakeDks.address() as net.AddressInfo).port;
  const port = await freePort();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({
    server: { port, publicHost: 'hub.example.com' },
    dks: { url: `http://127.0.0.1:${dksPort}/DkWebService.asmx` },
    paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
  }), { mode: 0o600 });
  const app = new Application({
    config: dk.loadConfig({ file, env: {}, args: [] }),
    cameras: dk.createCameraRunner({}),
    mailer: null,
    storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
  });
  await app.start();
  const store = app.db();
  await dk.createUser(store, { username: 'admin', password: PW, email: 'admin@example.org', createdBy: 'setup', mustChangePassword: false });
  const cookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;
  const call = (method: string, url: string, body?: Record<string, unknown>): Promise<Reply> => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers: Record<string, string | number> = { Host: 'hub.example.com', Cookie: cookie };
    if (method !== 'GET') headers.Origin = 'https://hub.example.com';
    if (payload !== null) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => resolve({ status: res.statusCode || 0, body: raw.startsWith('{') ? JSON.parse(raw) : {} }));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
  try {
    await fn({ store, call, soap, tx });
  } finally {
    await app.stop('test');
    await new Promise<void>((r) => fakeDks.close(() => r()));
    const cleanup = new pg.Pool(TEST_DB);
    try { await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await cleanup.end(); }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 10000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('routes: add a DKS Data over IP gate, read/change its connection type, IM Server Modem refuses live relays',
  { timeout: 60000 }, () => withServer(async ({ store, call, soap, tx }) => {
    const G = `/api/gates/${GATE.phoneNumber}`;
    const P = `/api/portal/gates/${GATE.phoneNumber}`;
    const add = { ...GATE, gateConfig: {} };

    assert.equal((await call('POST', '/api/gates', { ...add, connType: 'satellite' })).status, 400);
    assert.equal(await dk.gateExists(store, GATE.phoneNumber), false);

    // Add: the residents pull runs in client mode (one FULLHTTP.BIN names.bin) and the gate is confirmed.
    assert.equal((await call('POST', '/api/gates', { ...add, connType: 'dks_data_ip' })).status, 202);
    await waitFor(async () => (await dk.one<{ verified: boolean }>(store, 'SELECT verified FROM managed_gates WHERE phone = $1', [GATE.phoneNumber]))?.verified);
    assert.ok(soap.some((s) => s.op === 'StartSessionSeries30' && field(s.body, 'MasterCode') === '1234,Client'));
    assert.deepEqual(soap.filter((s) => s.op === 'GetDataFile').map((s) => field(s.body, 'fileType')), ['names.bin']);

    const list = await call('GET', '/api/gates');
    assert.equal(list.status, 200);
    const listed = (Array.isArray(list.body) ? list.body : (list.body.gates as Record<string, unknown>[]))
      .find((g: Record<string, unknown>) => g.phoneNumber === GATE.phoneNumber)!;
    assert.equal(listed.connType, 'dks_data_ip');
    assert.deepEqual(listed.capabilities, dk.capabilitiesFor({ connType: 'dks_data_ip', systemFamily: 'series30' }, { enable1812Writes: false }));
    const info = await call('GET', G);
    assert.equal(info.body.connType, 'dks_data_ip');

    const login = await call('GET', `${G}/login`);
    assert.deepEqual(login.body, {
      dksUser: GATE.dksUser, dksPasswordSet: true, connType: 'dks_data_ip', systemFamily: 'series30',
      boardInfo: null,
      capabilities: dk.capabilitiesFor({ connType: 'dks_data_ip', systemFamily: 'series30' }, { enable1812Writes: false }),
    });

    // Live relays go through the "/client" communication type.
    soap.length = 0;
    const relays = await call('GET', `${G}/relays`);
    assert.equal(relays.status, 200);
    assert.equal(field(soap.find((s) => s.op === 'GetRelays')!.body, 'UserID'), `${GATE.dksUser}/client`);

    // Unchanged login and type: saved at once.
    const same = await call('PUT', `${G}/login`, { connType: 'dks_data_ip' });
    assert.equal(same.status, 200);
    assert.equal(same.body.changed, false);
    assert.equal(same.body.connType, 'dks_data_ip');
    assert.equal((await call('PUT', `${G}/login`, { connType: 'bogus' })).status, 400);

    // A new connection type is checked by a residents pull first (202), then saved.
    soap.length = 0;
    const change = await call('PUT', `${G}/login`, { connType: 'im_server_modem' });
    assert.deepEqual([change.status, change.body], [202, { checking: true }]);
    await waitFor(async () => (await dk.getGate(store, GATE.phoneNumber))!.connType === 'im_server_modem');
    const start = soap.find((s) => s.op === 'StartSessionSeries30')!.body;
    assert.deepEqual([field(start, 'MasterCode'), field(start, 'DialDelay')], ['1234', '20']);
    assert.deepEqual(soap.filter((s) => s.op === 'GetDataFile').map((s) => field(s.body, 'fileType')), ['names.bin', 'phone.bin', 'cards.bin']);
    const history = await dk.listHistory(store, GATE.phoneNumber);
    assert.ok(history.some((e) => e.action === 'login' && /connection type \(now IM Server Modem\)/.test(String(e.summary))));
    assert.equal((await call('GET', `${G}/login`)).body.connType, 'im_server_modem');

    // IM Server Modem: no live relays anywhere, and no SOAP relay call is made.
    soap.length = 0;
    for (const [method, url, body] of [['GET', `${G}/relays`], ['PUT', `${G}/relays`, { 1: true }], ['POST', `${P}/buzz`, {}]] as const) {
      const res = await call(method, url, body as Record<string, unknown> | undefined);
      assert.deepEqual([res.status, res.body.error], [409, dk.LIVE_RELAYS_UNSUPPORTED], `${method} ${url}`);
    }
    assert.equal(soap.filter((s) => /Relays$/.test(s.op)).length, 0);

    const status = await call('GET', `${P}/status`);
    assert.equal(status.status, 200);
    assert.equal(status.body.liveRelaysSupported, false);
    const me = await call('GET', `${P}/me`);
    assert.equal(me.status, 200);
    const gate = me.body.gate as Record<string, unknown>;
    assert.equal(gate.connType, 'im_server_modem');
    assert.deepEqual(gate.capabilities, dk.capabilitiesFor({ connType: 'im_server_modem', systemFamily: 'series30' }, { enable1812Writes: false }));
    assert.equal((me.body.portal as Record<string, unknown>).buzzEnabled, false);

    // IM Server Modem transactions: the first pull asks for everything, the next one sends the saved marker; an
    // empty reply is a successful pull that keeps the marker.
    const pullTransactions = async () => {
      soap.length = 0;
      assert.equal((await call('POST', `${G}/pull`, { what: 'transactions' })).status, 202);
      const job = await waitFor(async () => {
        const res = await call('GET', `${G}/job`);
        return ['done', 'failed'].includes(String(res.body.state)) && res.body;
      });
      assert.equal(job.state, 'done', JSON.stringify(job.log));
      return { log: (job.log as { message?: string }[] | string[]).map((l) => (typeof l === 'string' ? l : String(l.message))).join('\n'),
        bytes: field(soap.find((s) => s.op === 'ReceiveTransactionData')!.body, 'TransactionBytes') };
    };
    tx.data = Buffer.concat([txRecord(0x10), txRecord(0x11)]);
    const first = await pullTransactions();
    assert.equal(first.bytes, '0'.repeat(24));
    assert.match(first.log, /2 new events/);
    const marker = await dk.txLastMarker(store, GATE.phoneNumber);
    assert.equal(marker, dk.buildTxMarker(tx.data, null));
    tx.data = Buffer.alloc(0);
    const second = await pullTransactions();
    assert.equal(second.bytes, marker);
    assert.match(second.log, /No new events since the last pull/);
    assert.doesNotMatch(second.log, /No overlap/);
    assert.equal(await dk.txLastMarker(store, GATE.phoneNumber), marker);
    assert.equal((await dk.readTransactionPage(store, GATE.phoneNumber)).records.length, 2);
  }));
