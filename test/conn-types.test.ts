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
import { must } from './helpers/assert.ts';
import { holdAfterLoads, watchPhoneQueueWait } from './helpers/hold-query.ts';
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
const txRecord = (minute: number, hour = 0x08) =>
  Buffer.from([0x12, 0x04, hour, minute, 0x01, 0x12, 0x34, 0x00, 0xff, 0xff]);

// A TMP.BIN ring buffer: 10,000 records + 6-byte trailer (99 99 <wrap> <next write address, 3 bytes BE>).
function ringBuffer(records: Buffer[], { wrapped = false, next = records.length } = {}): Buffer {
  const body = Buffer.alloc(10000 * 10, 0xff);
  records.forEach((rec, i) => rec.copy(body, i * 10));
  const trailer = Buffer.from([0x99, 0x99, wrapped ? 0x99 : 0x55, 0, 0, 0]);
  trailer.writeUIntBE(0xa0000 + next * 10, 3, 3);
  return Buffer.concat([body, trailer]);
}

const CRED = { user: 'u', password: 'p', phoneNumber: '5550100', masterCode: '1234' };

interface Call {
  op: string;
  args: unknown[];
}
type PullClient = Parameters<typeof dk.pullFromGate>[0];

// A fake DKS client for gate-pull: records every call; `files` answers GetDataFile; `wait` decides the session outcome.
function fakeClient(
  opts: {
    files?: Record<string, Buffer>;
    wait?: (opts: { timeoutMs?: number }) => Promise<{ status: string; success: boolean }>;
    sendReply?: string;
  } = {},
): PullClient & { calls: Call[]; ops: () => string[] } {
  const calls: Call[] = [];
  const rec =
    (op: string, value: string) =>
    (...args: unknown[]): Promise<string> => {
      calls.push({ op, args });
      return Promise.resolve(value);
    };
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
    waitForSession: (
      sessionId: unknown,
      waitOpts: { timeoutMs?: number } = {},
    ): Promise<{ status: string; success: boolean }> => {
      calls.push({ op: 'WaitForSession', args: [sessionId, waitOpts] });
      return opts.wait
        ? opts.wait(waitOpts)
        : Promise.resolve({ status: 'Session Complete: Success', success: true });
    },
    getDataFile: (sessionId: unknown, name: string) => {
      calls.push({ op: 'GetDataFile', args: [sessionId, name] });
      const buf = opts.files?.[name];
      return buf ? Promise.resolve(buf) : Promise.reject<Buffer>(new Error(`no ${name}`));
    },
  } as unknown as PullClient & { calls: Call[]; ops: () => string[] };
}

// A fake DkWebService.asmx: `handler(op, body)` returns [status, resultText] (or a raw string body for non-XML).
async function withSoapServer(
  handler: (op: string, body: string) => [number, string],
  fn: (url: string, seen: { op: string; body: string }[]) => Promise<void>,
) {
  const seen: { op: string; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const op = /\/(\w+)"$/.exec(String(req.headers.soapaction || ''))?.[1] || '';
      seen.push({ op, body });
      const [status, text] = handler(op, body);
      res.statusCode = status;
      res.end(
        status === 200
          ? `<soap:Envelope><soap:Body><${op}Response><${op}Result>${text}</${op}Result></${op}Response></soap:Body></soap:Envelope>`
          : text,
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as net.AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}/DkWebService.asmx`, seen);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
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
  assert.equal(
    dk.FULLHTTP_NAMES_LEN + dk.FULLHTTP_GAP_LEN + dk.FULLHTTP_PHONE_LEN + dk.FULLHTTP_CARDS_LEN,
    dk.FULLHTTP_SIZE,
  );
  const files = residentFiles();
  const image = dk.packFullHttpBin(files);
  assert.equal(image.length, 131072);
  assert.ok(image.subarray(0, 64000).equals(files['names.bin']));
  assert.ok(image.subarray(64000, 68992).every((b) => b === 0xff));
  assert.ok(image.subarray(68992, 99072).equals(files['phone.bin']));
  assert.ok(image.subarray(99072, 131072).equals(files['cards.bin']));
  const back = dk.unpackFullHttpBin(image);
  for (const name of ['names.bin', 'phone.bin', 'cards.bin'] as const)
    assert.ok(back[name].equals(files[name]), name);
  // Copies, not views: changing the image leaves the unpacked files alone.
  image[0] = must(image[0]) ^ 0xff;
  assert.ok(back['names.bin'].equals(files['names.bin']));
  assert.ok(dk.packFullHttpBin(back).equals(dk.packFullHttpBin(files)));
});

test('FULLHTTP.BIN: wrong sizes are refused; a 63,104-byte names.bin is packed in its 64,000-byte wire shape', () => {
  assert.throws(() => dk.unpackFullHttpBin(Buffer.alloc(131071)), /131072 bytes \(got 131071\)/);
  assert.throws(() => dk.unpackFullHttpBin(Buffer.alloc(0)), /got 0/);
  const files = residentFiles();
  const short = crypto.randomBytes(dk.NAMES_10_LENGTH);
  const image = dk.packFullHttpBin({ ...files, 'names.bin': short });
  assert.equal(image.length, dk.FULLHTTP_SIZE);
  assert.ok(image.subarray(0, 0xc00).equals(short.subarray(0, 0xc00)));
  assert.ok(image.subarray(0xc00, 0xf80).every((b) => b === 0xff));
  assert.ok(image.subarray(0xf80, 64000).equals(short.subarray(0xc00)));
  assert.ok(
    dk.namesFromWire(dk.unpackFullHttpBin(image)['names.bin'], dk.NAMES_10_LENGTH).equals(short),
  );
  assert.ok(
    image.subarray(64000).equals(dk.packFullHttpBin(files).subarray(64000)),
    'the rest of the image is unchanged',
  );
  assert.throws(
    () => dk.packFullHttpBin({ ...files, 'names.bin': Buffer.alloc(63999) }),
    /64000-byte names\.bin \(got 63999\)/,
  );
  assert.throws(
    () => dk.packFullHttpBin({ ...files, 'phone.bin': Buffer.alloc(30081) }),
    /30080-byte phone\.bin/,
  );
  assert.throws(
    () => dk.packFullHttpBin({ ...files, 'cards.bin': Buffer.alloc(1) }),
    /32000-byte cards\.bin/,
  );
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
  assert.deepEqual(
    [...dk.CONN_TYPES],
    [
      'dks_cellular',
      'dks_data_ip',
      'dks_voip',
      'im_server_modem',
      'network_tcp',
      'rs232',
      'serial_bridge',
      'local_serial',
    ],
  );
  for (const blank of [undefined, null, '']) assert.equal(dk.checkConnType(blank), 'dks_cellular');
  for (const t of dk.CONN_TYPES) assert.equal(dk.checkConnType(t), t);
  for (const bad of ['DKS Cellular', 'modem', 3, {}]) {
    assert.throws(
      () => dk.checkConnType(bad),
      (err: Error & { status?: number }) =>
        err.status === 400 &&
        /dks_cellular, dks_data_ip, dks_voip, im_server_modem, network_tcp, rs232, serial_bridge, or local_serial/.test(
          err.message,
        ),
    );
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
    areaCodeModes: [10, 255],
    supportsOutsideLineDigit: true,
    supportsDownloadStamps: true,
    supportsMemPlus: false,
    supportsRelay0: true,
    supportsCards: true,
    supportsSecurityLevels: true,
    supportsDkCloud: true,
    supportsLocalSerialSend: true,
    serialBauds: [9600, 19200],
    localRelays: true,
    manualRelayRefreshOnly: false,
  };
  const wOff = { enable1812Writes: false };
  assert.deepEqual(
    dk.capabilitiesFor({ connType: 'dks_cellular', systemFamily: 'series30' }, wOff),
    {
      ...s30Base,
      liveRelays: true,
      liveRelaysMessage: null,
      fullImageSync: false,
      incrementalTransactions: false,
      serverInitiated: true,
    },
  );
  assert.deepEqual(
    dk.capabilitiesFor({ connType: 'dks_data_ip', systemFamily: 'series30' }, wOff),
    {
      ...s30Base,
      liveRelays: true,
      liveRelaysMessage: null,
      fullImageSync: true,
      incrementalTransactions: false,
      serverInitiated: true,
    },
  );
  assert.deepEqual(dk.capabilitiesFor({ connType: 'dks_voip', systemFamily: 'series30' }, wOff), {
    ...s30Base,
    liveRelays: true,
    liveRelaysMessage: null,
    fullImageSync: true,
    incrementalTransactions: false,
    serverInitiated: true,
  });
  assert.deepEqual(
    dk.capabilitiesFor({ connType: 'im_server_modem', systemFamily: 'series30' }, wOff),
    {
      ...s30Base,
      liveRelays: false,
      liveRelaysReason: 'connection',
      liveRelaysMessage: dk.liveRelaysUnsupportedMessage('im_server_modem', 'series30'),
      fullImageSync: false,
      incrementalTransactions: true,
      serverInitiated: true,
    },
  );
  assert.deepEqual(
    dk.capabilitiesFor({ connType: 'local_serial', systemFamily: 'series30' }, wOff),
    {
      ...s30Base,
      supportsDkCloud: false,
      liveRelays: false,
      liveRelaysReason: 'connection',
      liveRelaysMessage: dk.liveRelaysUnsupportedMessage('local_serial', 'series30'),
      fullImageSync: true,
      incrementalTransactions: false,
      serverInitiated: false,
    },
  );
  assert.equal(dk.CONN_TYPE_META.im_server_modem.relayComType, null);
  assert.equal(dk.CONN_TYPE_META.serial_bridge.relayComType, null);
  assert.equal(dk.CONN_TYPE_META.local_serial.relayComType, null);
  assert.equal(dk.CONN_TYPE_META.dks_voip.relayComType, 'DKS VoIP Voice + Data');
  for (const t of ['network_tcp', 'rs232', 'serial_bridge'] as const) {
    assert.deepEqual(dk.capabilitiesFor({ connType: t, systemFamily: 'series30' }, wOff), {
      ...s30Base,
      supportsDkCloud: false,
      liveRelays: true,
      liveRelaysMessage: null,
      fullImageSync: true,
      incrementalTransactions: false,
      serverInitiated: true,
    });
  }
  assert.throws(
    () => dk.checkConnTypeForFamily('serial_bridge', 'series4e'),
    (err: Error & { status?: number }) => err.status === 400,
  );
  assert.throws(
    () => dk.checkConnTypeForFamily('serial_bridge', 'series1812'),
    (err: Error & { status?: number }) => err.status === 400,
  );
  assert.equal(
    dk.lockKeyOf({ connType: 'serial_bridge', bridgeDevice: '0123456789abcdef' }),
    'bridge:0123456789abcdef',
  );
  assert.equal(dk.lockKeyOf({ connType: 'serial_bridge' }), '');
  // Series-1812 capability matrix (writes gated by enable1812Writes; liveRelays enabled immediately on cellular + network_tcp).
  const s1812Cell = dk.capabilitiesFor(
    { connType: 'dks_cellular', systemFamily: 'series1812' },
    wOff,
  );
  assert.equal(s1812Cell.systemFamily, 'series1812');
  assert.equal(s1812Cell.liveRelays, true);
  assert.equal(s1812Cell.fullImageSync, true);
  assert.equal(s1812Cell.writesEnabled, false);
  assert.equal(s1812Cell.maxRelays, 8);
  assert.equal(s1812Cell.builtInRelays, 2);
  assert.equal(s1812Cell.imageSizeBytes, 6144);
  assert.equal(s1812Cell.entryCodeDigits, 5);
  assert.deepEqual(s1812Cell.allowedConnTypes, [...dk.SERIES1812_CONN_TYPES]);
  assert.equal(
    dk.capabilitiesFor(
      { connType: 'network_tcp', systemFamily: 'series1812' },
      { enable1812Writes: true },
    ).writesEnabled,
    true,
  );
  assert.equal(
    dk.capabilitiesFor({ connType: 'network_tcp', systemFamily: 'series1812' }, wOff).liveRelays,
    true,
  );
  assert.equal(
    dk.capabilitiesFor({ connType: 'rs232', systemFamily: 'series1812' }, wOff).liveRelays,
    false,
  );
  assert.throws(
    () => dk.checkConnTypeForFamily('dks_data_ip', 'series1812'),
    (err: Error & { status?: number }) => err.status === 400,
  );
  assert.throws(
    () => dk.checkConnTypeForFamily('dks_voip', 'series1812'),
    (err: Error & { status?: number }) => err.status === 400,
  );
  assert.equal(dk.defaultNetPortFor('series30'), 1040);
  assert.equal(dk.defaultNetPortFor('series1812'), 1500);
});

// ---------------------------------------------------------------------------------------------------------------
// 1.3 Session requests, pulls and sends for each connection type

test('buildSessionRequest: ",Client" master code for client modes, per-type dial delay, maskRequest hides both', () => {
  const opts = { user: 'acct', password: 'pw', masterCode: '1234', phoneNumber: '5550100' };
  const expect = {
    dks_cellular: ['1234', '3'],
    dks_data_ip: ['1234,Client', '3'],
    dks_voip: ['1234,Client', '3'],
    im_server_modem: ['1234', '20'],
  };
  for (const t of dk.SOAP_CONN_TYPES) {
    const req = dk.buildSessionRequest('residents', { ...opts, connType: t });
    assert.deepEqual([req.masterCode, req.dialDelay], expect[t], t);
    assert.equal('connType' in req, false);
    const masked = dk.maskRequest(req, 'acct');
    assert.equal(masked.masterCode, '<hidden>');
    assert.doesNotMatch(JSON.stringify(masked), /1234|Client|"pw"/);
  }
  assert.equal(
    dk.buildSessionRequest('residents', { ...opts, connType: 'dks_cellular' }).masterCode,
    '1234',
  );
  // An explicit dial delay still wins.
  assert.equal(
    dk.buildSessionRequest('transactions', { ...opts, connType: 'im_server_modem', dialDelay: '7' })
      .dialDelay,
    '7',
  );
});

test('pullFromGate residents: client modes read one FULLHTTP.BIN names.bin and split it; others read three files', async () => {
  const files = residentFiles();
  const image = dk.packFullHttpBin(files);
  for (const t of ['dks_data_ip', 'dks_voip'] as const) {
    const client = fakeClient({ files: { 'names.bin': image } });
    const { files: got } = await dk.pullFromGate(
      client,
      'residents',
      {} as dk.SessionSeries30Params,
      { connType: t },
    );
    assert.deepEqual(
      client.calls.filter((c) => c.op === 'GetDataFile').map((c) => c.args[1]),
      ['names.bin'],
      t,
    );
    for (const name of ['names.bin', 'phone.bin', 'cards.bin'] as const)
      assert.ok(must(got[name]).equals(must(files[name])), `${t} ${name}`);
    assert.equal(client.ops().includes('CancelSession'), false);
    assert.equal(client.ops().at(-1), 'EndSession');
  }
  for (const t of ['dks_cellular', 'im_server_modem'] as const) {
    const client = fakeClient({ files });
    const { files: got } = await dk.pullFromGate(
      client,
      'residents',
      {} as dk.SessionSeries30Params,
      { connType: t },
    );
    assert.deepEqual(
      client.calls.filter((c) => c.op === 'GetDataFile').map((c) => c.args[1]),
      ['names.bin', 'phone.bin', 'cards.bin'],
      t,
    );
    assert.ok(must(got['names.bin']).equals(must(files['names.bin'])));
  }
});

test('pullFromGate: session wait defaults to 20 minutes for IM Server Modem, 15 otherwise; TransactionBytes passed through', async () => {
  for (const t of dk.CONN_TYPES) {
    const client = fakeClient({ files: { 'rcv_out.bin': Buffer.alloc(0) } });
    const marker = 'AB'.repeat(12);
    const { files } = await dk.pullFromGate(
      client,
      'transactions',
      {} as dk.SessionSeries30Params,
      { connType: t, transactionBytes: marker },
    );
    const wait = must(client.calls.find((c) => c.op === 'WaitForSession')).args[1] as {
      timeoutMs: number;
    };
    assert.equal(wait.timeoutMs, (t === 'im_server_modem' ? 20 : 15) * 60_000, t);
    assert.equal(must(client.calls.find((c) => c.op === 'ReceiveTransactionData')).args[1], marker);
    assert.equal(must(files['rcv_out.bin']).length, 0); // an empty incremental pull is a valid result
  }
  // Without a marker the all-zero marker (whole buffer) is used; waitOptions still override the default.
  const client = fakeClient({ files: { 'rcv_out.bin': Buffer.alloc(0) } });
  await dk.pullFromGate(client, 'transactions', {} as dk.SessionSeries30Params, {
    connType: 'dks_cellular',
    waitOptions: { timeoutMs: 5 },
  });
  assert.equal(
    must(client.calls.find((c) => c.op === 'ReceiveTransactionData')).args[1],
    '0'.repeat(24),
  );
  assert.equal(
    (must(client.calls.find((c) => c.op === 'WaitForSession')).args[1] as { timeoutMs: number })
      .timeoutMs,
    5,
  );
});

test('pullFromGate / pushToGate: CancelSession before EndSession on timeout or failure, never on success', async () => {
  const timedOut = fakeClient({
    wait: () => Promise.reject(new Error('Session sess-1 timed out. Last status: Dialing')),
  });
  await assert.rejects(
    dk.pullFromGate(timedOut, 'residents', {} as dk.SessionSeries30Params, {
      connType: 'dks_cellular',
    }),
    /timed out/,
  );
  assert.deepEqual(timedOut.ops().slice(-2), ['CancelSession', 'EndSession']);

  const unsuccessful = fakeClient({
    wait: () => Promise.resolve({ status: 'Session Complete: Failed', success: false }),
  });
  await assert.rejects(
    dk.pushToGate(unsuccessful, {} as dk.SessionSeries30Params, {
      connType: 'dks_cellular',
      files: residentFiles(),
      maps: {},
    }),
    /without success/,
  );
  assert.deepEqual(unsuccessful.ops().slice(-2), ['CancelSession', 'EndSession']);

  // A failing CancelSession does not stop EndSession.
  const cancelFails = fakeClient({ wait: () => Promise.reject(new Error('boom')) });
  cancelFails.cancelSession = () => Promise.reject(new Error('cancel refused'));
  const lines: string[] = [];
  await assert.rejects(
    dk.pullFromGate(cancelFails, 'residents', {} as dk.SessionSeries30Params, {
      connType: 'dks_cellular',
      onStatus: (s) => lines.push(s),
    }),
    /boom/,
  );
  assert.ok(lines.includes('CancelSession: cancel refused'));
  assert.equal(cancelFails.ops().at(-1), 'EndSession');

  const ok = fakeClient();
  await dk.pushToGate(ok, {} as dk.SessionSeries30Params, {
    connType: 'dks_cellular',
    files: residentFiles(),
    maps: {},
  });
  assert.equal(ok.ops().includes('CancelSession'), false);
});

test('pushToGate: client modes send the packed image as names_bin with the other five SOAP fields empty', async () => {
  const files = residentFiles();
  const maps = {
    'names.bin': Buffer.alloc(500, 1),
    'phone.bin': Buffer.alloc(235, 1),
    'cards.bin': Buffer.alloc(250, 1),
  };
  for (const t of ['dks_data_ip', 'dks_voip'] as const) {
    await withSoapServer(
      (op) => {
        if (op === 'StartSessionSeries30') return [200, 'sess-9'];
        if (op === 'GetSessionStatus') return [200, 'Session Complete: Success'];
        return [200, 'OK'];
      },
      async (url, seen) => {
        const client = new dk.DksCloudClient({ url, retryDelayMs: 0 });
        await dk.pushToGate(
          client,
          dk.buildSessionRequest('send', { ...CRED, residentCounts: [1, 0], connType: t }),
          {
            files,
            maps,
            connType: t,
            waitOptions: { intervalMs: 1 },
          },
        );
        const start = must(seen.find((s) => s.op === 'StartSessionSeries30')).body;
        assert.equal(field(start, 'MasterCode'), '1234,Client');
        const send = must(seen.find((s) => s.op === 'SendResidentData')).body;
        assert.ok(dk.decodeFileText(field(send, 'names_bin')).equals(dk.packFullHttpBin(files)), t);
        for (const empty of ['phone_bin', 'cards_bin', 'names_map', 'phone_map', 'cards_map'])
          assert.equal(field(send, empty), '', `${t} ${empty}`);
        assert.deepEqual(seen.map((s) => s.op).slice(-1), ['EndSession']);
      },
    );
  }
  // Cellular keeps the three files and their maps.
  const client = fakeClient();
  await dk.pushToGate(client, {} as dk.SessionSeries30Params, {
    files,
    maps,
    connType: 'dks_cellular',
  });
  const arg = must(client.calls.find((c) => c.op === 'SendResidentData')).args[1] as {
    files: Record<string, Buffer>;
    fullImage?: Buffer;
  };
  assert.equal(arg.fullImage, undefined);
  assert.deepEqual(Object.keys(arg.files).sort(), ['cards.bin', 'names.bin', 'phone.bin']);
});

test('DksCloudClient.sendResidentData: names.bin alone with no maps leaves the other five fields empty', async () => {
  await withSoapServer(
    () => [200, 'OK'],
    async (url, seen) => {
      const image = dk.packFullHttpBin(residentFiles());
      await new dk.DksCloudClient({ url }).sendResidentData('s', { files: { 'names.bin': image } });
      const body = must(seen[0]).body;
      assert.equal(dk.decodeFileText(field(body, 'names_bin')).length, 131072);
      for (const empty of ['phone_bin', 'cards_bin', 'names_map', 'phone_map', 'cards_map'])
        assert.equal(field(body, empty), '');
    },
  );
});

// ---------------------------------------------------------------------------------------------------------------
// Download stamps on DKS Cloud sends: OldSendStamp and the stamp write

const stampedNames = (stamp1: number, stamp2: number): Buffer => {
  const names = names64();
  names.writeUInt32LE(stamp1, 0x15);
  names.writeUInt32LE(stamp2, 0x19);
  return names;
};

test('oldSendStamp: stamp 2 is the high and stamp 1 the low 32 bits, in decimal; a blank pair is empty', () => {
  assert.equal(dk.oldSendStamp(stampedNames(1, 0)), '1');
  assert.equal(dk.oldSendStamp(stampedNames(0, 1)), '4294967296');
  assert.equal(
    dk.oldSendStamp(stampedNames(1700000000, 1700000300)),
    ((1700000300n << 32n) | 1700000000n).toString(),
  );
  // Above 2^53: exact, not rounded through a JavaScript number.
  assert.equal(dk.oldSendStamp(stampedNames(0xffffffff, 0xfffffffe)), '18446744069414584319');
  assert.equal(dk.oldSendStamp(stampedNames(0, 0xffffffff)), '18446744069414584320');
  assert.equal(dk.oldSendStamp(stampedNames(0xffffffff, 0)), '4294967295');
  assert.equal(dk.oldSendStamp(stampedNames(0, 0)), '');
  assert.equal(dk.oldSendStamp(stampedNames(0xffffffff, 0xffffffff)), '');
});

interface SentArg {
  files: Record<string, Buffer>;
  maps: Record<string, Buffer>;
  oldSendStamp: string;
  fullImage?: Buffer;
}

// One push through the SOAP transport with the recording client; returns what reached SendResidentData.
async function soapPush(
  connType: dk.ConnType,
  sendOldStamp: boolean | undefined,
  files: Record<string, Buffer>,
  maps: Record<string, Buffer>,
  oldSendStamp: string,
) {
  const client = fakeClient();
  const transport = dk.createGateTransport(
    { phoneNumber: '5550100', systemFamily: 'series30', connType, user: 'u', password: 'p' },
    {
      client: () => client,
      ...(sendOldStamp !== undefined && { sendOldStamp }),
    },
  );
  const result = await transport.push({} as dk.SessionParams, {
    files,
    maps,
    oldSendStamp,
    expectedStamps: { stamp1: 1, stamp2: 2 },
  });
  const arg = must(client.calls.find((c) => c.op === 'SendResidentData')).args[1] as SentArg;
  return { result, arg };
}

test('SOAP transport push: OldSendStamp per connection type, with the switch on and off; never "1"', async () => {
  const value = dk.oldSendStamp(stampedNames(1700000000, 1700000300));
  for (const connType of ['dks_cellular', 'im_server_modem', 'dks_data_ip', 'dks_voip'] as const) {
    const incremental = connType === 'dks_cellular' || connType === 'im_server_modem';
    const on = await soapPush(connType, true, residentFiles(), {}, value);
    assert.equal(on.arg.oldSendStamp, incremental ? value : '', `${connType} on`);
    const off = await soapPush(connType, false, residentFiles(), {}, value);
    assert.equal(off.arg.oldSendStamp, '', `${connType} off`);
    const absent = await soapPush(connType, undefined, residentFiles(), {}, value);
    assert.equal(
      absent.arg.oldSendStamp,
      incremental ? value : '',
      `${connType}: an absent switch defaults on`,
    );
  }
});

test('SOAP transport push: the stamp write goes into clones; block 0 of the names.bin map is marked on the incremental types only', async () => {
  const before = Math.floor(Date.now() / 1000);
  const stampsOf = (names: Buffer) => dk.readDownloadStamps(names);
  const fresh = (names: Buffer) => {
    const { stamp1, stamp2 } = stampsOf(names);
    const now = Math.floor(Date.now() / 1000);
    return stamp1 >= before && stamp1 <= now && stamp2 >= before && stamp2 <= now;
  };

  for (const connType of ['dks_cellular', 'im_server_modem'] as const) {
    const files = { ...residentFiles(), 'names.bin': stampedNames(1700000000, 1700000300) };
    const maps = {
      'names.bin': Buffer.alloc(500),
      'phone.bin': Buffer.alloc(235),
      'cards.bin': Buffer.alloc(250),
    };
    maps['names.bin'][7] = 1;
    const filesCopy = Object.fromEntries(
      Object.entries(files).map(([k, v]) => [k, Buffer.from(v)]),
    );
    const mapsCopy = Object.fromEntries(Object.entries(maps).map(([k, v]) => [k, Buffer.from(v)]));
    const { result, arg } = await soapPush(
      connType,
      true,
      files,
      maps,
      dk.oldSendStamp(files['names.bin']),
    );
    const sentNames = must(arg.files['names.bin']);
    const sentNamesMap = must(arg.maps['names.bin']);
    assert.ok(fresh(sentNames), `${connType}: the upload carries new stamps`);
    const rest = (b: Buffer) => Buffer.concat([b.subarray(0, 0x15), b.subarray(0x1d)]);
    assert.ok(
      rest(sentNames).equals(rest(files['names.bin'])),
      `${connType}: nothing else in names.bin changes`,
    );
    assert.ok(
      must(arg.files['phone.bin']).equals(files['phone.bin']) &&
        must(arg.files['cards.bin']).equals(files['cards.bin']),
    );
    assert.equal(sentNamesMap[0], 1, `${connType}: block 0 marked`);
    assert.equal(sentNamesMap[7], 1);
    assert.equal(sentNamesMap.subarray(1).filter((b) => b).length, 1, 'no other block marked');
    assert.ok(must(arg.maps['phone.bin']).equals(maps['phone.bin']));
    assert.equal(arg.fullImage, undefined);
    for (const name of ['names.bin', 'phone.bin', 'cards.bin'] as const)
      assert.ok(
        files[name].equals(must(filesCopy[name])),
        `${connType}: ${name} passed in is unchanged`,
      );
    for (const name of ['names.bin', 'phone.bin', 'cards.bin'] as const)
      assert.ok(
        maps[name].equals(must(mapsCopy[name])),
        `${connType}: map of ${name} passed in is unchanged`,
      );
    assert.deepEqual(result.verifyIgnore, { 'names.bin': [[0x15, 0x1d]] });
  }

  for (const connType of ['dks_data_ip', 'dks_voip'] as const) {
    const files = { ...residentFiles(), 'names.bin': stampedNames(1700000000, 1700000300) };
    const filesCopy = Object.fromEntries(
      Object.entries(files).map(([k, v]) => [k, Buffer.from(v)]),
    );
    const maps = { 'names.bin': Buffer.alloc(500, 1) };
    const { result, arg } = await soapPush(
      connType,
      true,
      files,
      maps,
      dk.oldSendStamp(files['names.bin']),
    );
    assert.ok(arg.fullImage, `${connType}: the whole image is sent`);
    const sentNames = dk.unpackFullHttpBin(must(arg.fullImage))['names.bin'];
    assert.ok(fresh(sentNames), `${connType}: the uploaded image carries new stamps`);
    const expected = dk.packFullHttpBin(files);
    expected.set(sentNames.subarray(0x15, 0x1d), 0x15);
    assert.ok(
      must(arg.fullImage).equals(expected),
      `${connType}: nothing else in the image changes`,
    );
    assert.deepEqual(arg.maps, {}, `${connType}: no map is sent`);
    assert.equal(arg.oldSendStamp, '');
    for (const name of ['names.bin', 'phone.bin', 'cards.bin'] as const)
      assert.ok(
        files[name].equals(must(filesCopy[name])),
        `${connType}: ${name} passed in is unchanged`,
      );
    assert.ok(maps['names.bin'].every((b) => b === 1));
    assert.deepEqual(result.verifyIgnore, { 'names.bin': [[0x15, 0x1d]] });
  }

  // Switch off: the upload is the files passed in, as before, and no range is ignored.
  for (const connType of ['dks_cellular', 'dks_data_ip'] as const) {
    const files = { ...residentFiles(), 'names.bin': stampedNames(1700000000, 1700000300) };
    const maps = {
      'names.bin': Buffer.alloc(500),
      'phone.bin': Buffer.alloc(235),
      'cards.bin': Buffer.alloc(250),
    };
    const { result, arg } = await soapPush(
      connType,
      false,
      files,
      maps,
      dk.oldSendStamp(files['names.bin']),
    );
    if (connType === 'dks_cellular') {
      assert.equal(arg.files['names.bin'], files['names.bin']);
      assert.equal(arg.maps['names.bin'], maps['names.bin']);
      assert.equal(arg.maps['names.bin'][0], 0);
    } else {
      assert.ok(must(arg.fullImage).equals(dk.packFullHttpBin(files)));
    }
    assert.equal(result.verifyIgnore, undefined);
  }
});

test('pushToGate: a failure after a non-empty OldSendStamp names the likely cause; nothing is retried with an empty stamp', async () => {
  const hint = /If this system was programmed from another PC, pull residents first\.$/;
  const refused = fakeClient({ sendReply: 'Error: Invalid request' });
  await assert.rejects(
    dk.pushToGate(refused, {} as dk.SessionSeries30Params, {
      connType: 'dks_cellular',
      files: residentFiles(),
      maps: {},
      oldSendStamp: '4294967296',
    }),
    (err: Error) =>
      /^SendResidentData not accepted after 1 try: Error: Invalid request/.test(err.message) &&
      hint.test(err.message),
  );
  const plain = fakeClient({ sendReply: 'Error: Invalid request' });
  await assert.rejects(
    dk.pushToGate(plain, {} as dk.SessionSeries30Params, {
      connType: 'dks_cellular',
      files: residentFiles(),
      maps: {},
    }),
    (err: Error) => /not accepted/.test(err.message) && !hint.test(err.message),
  );

  const unsuccessful = fakeClient({
    wait: () => Promise.resolve({ status: 'Session Complete: Failed', success: false }),
  });
  await assert.rejects(
    dk.pushToGate(unsuccessful, {} as dk.SessionSeries30Params, {
      connType: 'dks_cellular',
      files: residentFiles(),
      maps: {},
      oldSendStamp: '1',
    }),
    (err: Error) =>
      /^Session finished without success: Session Complete: Failed\. /.test(err.message) &&
      hint.test(err.message),
  );
  assert.equal(unsuccessful.ops().filter((op) => op === 'SendResidentData').length, 1);

  // A transient reply is retried with the same stamp, never with ''.
  const busyThenFail = fakeClient({ sendReply: 'Error: try again' });
  await assert.rejects(
    dk.pushToGate(busyThenFail, {} as dk.SessionSeries30Params, {
      connType: 'dks_cellular',
      files: residentFiles(),
      maps: {},
      oldSendStamp: '4294967296',
      attempts: 3,
      retryMs: 1,
    }),
    hint,
  );
  const stamps = busyThenFail.calls
    .filter((c) => c.op === 'SendResidentData')
    .map((c) => (c.args[1] as SentArg).oldSendStamp);
  assert.deepEqual(stamps, ['4294967296', '4294967296', '4294967296']);
});

test('relays: UserID "/cellular" for DKS Cellular, "/client" for Data over IP and VoIP; IM Server Modem is refused (409)', async () => {
  await withSoapServer(
    (op) => [200, op === 'GetRelays' ? '0000000000000000000' : 'OK'],
    async (url, seen) => {
      const client = new dk.DksCloudClient({ url });
      const credentials = { ...CRED, systemFamily: 'series30' } as const;
      const expected = {
        dks_cellular: 'u/cellular',
        dks_data_ip: 'u/client',
        dks_voip: 'u/client',
      } as const;
      for (const [t, userId] of Object.entries(expected) as [dk.ConnType, string][]) {
        seen.length = 0;
        await dk.checkRelays(client, { ...credentials, connType: t });
        assert.equal(field(must(seen[0]).body, 'UserID'), userId, `GetRelays ${t}`);
        seen.length = 0;
        await dk.controlRelays(client, { ...credentials, connType: t, retryMs: 1 }, { 1: true });
        assert.ok(
          seen.some((s) => s.op === 'SetRelays' && field(s.body, 'UserID') === userId),
          `SetRelays ${t}`,
        );
        // Relay calls use the plain master code (no ",Client").
        assert.ok(seen.every((s) => field(s.body, 'MasterCode') === '1234'));
      }
      seen.length = 0;
      const refused = (err: Error & { status?: number }) =>
        err.status === 409 && err.message === dk.LIVE_RELAYS_UNSUPPORTED;
      await assert.rejects(
        dk.checkRelays(client, { ...credentials, connType: 'im_server_modem' }),
        refused,
      );
      await assert.rejects(
        dk.controlRelays(client, { ...credentials, connType: 'im_server_modem' }, { 1: true }),
        refused,
      );
      assert.equal(seen.length, 0, 'no SOAP call for IM Server Modem relays');
    },
  );
});

test('DksCloudClient retries: transient replies/faults/5xx are retried; credential failures and 4xx are not', async () => {
  const script = (replies: [number, string][]) => {
    let i = 0;
    return (op: string): [number, string] =>
      op === 'StartSessionSeries30'
        ? must(replies[Math.min(i++, replies.length - 1)])
        : [200, 'OK'];
  };
  const starts = (seen: { op: string }[]) =>
    seen.filter((s) => s.op === 'StartSessionSeries30').length;
  const request = dk.buildSessionRequest('residents', { ...CRED, connType: 'dks_cellular' });

  await withSoapServer(
    script([
      [200, 'Error: Session already in progress'],
      [500, 'boom'],
      [200, 'sess-ok'],
    ]),
    async (url, seen) => {
      const log: string[] = [];
      const id = await new dk.DksCloudClient({
        url,
        retryDelayMs: 0,
        log: (m) => log.push(m),
      }).startSessionSeries30(request);
      assert.equal(id, 'sess-ok');
      assert.equal(starts(seen), 3);
      assert.ok(log.some((m) => /try 1 of 5 failed/.test(m)));
    },
  );
  await withSoapServer(
    script([
      [
        500,
        '<soap:Envelope><soap:Body><soap:Fault><faultstring>Server busy</faultstring></soap:Fault></soap:Body></soap:Envelope>',
      ],
      [200, 'sess-2'],
    ]),
    async (url, seen) => {
      assert.equal(
        await new dk.DksCloudClient({ url, retryDelayMs: 0 }).startSessionSeries30(request),
        'sess-2',
      );
      assert.equal(starts(seen), 2);
    },
  );
  await withSoapServer(script([[200, 'Invalid login or password']]), async (url, seen) => {
    const client = new dk.DksCloudClient({ url, retryDelayMs: 0 });
    await assert.rejects(
      dk.pullFromGate(client, 'residents', request, { connType: 'dks_cellular' }),
      /StartSessionSeries30: Invalid login/,
    );
    assert.equal(starts(seen), 1);
  });
  await withSoapServer(script([[401, 'Access denied']]), async (url, seen) => {
    await assert.rejects(
      new dk.DksCloudClient({ url, retryDelayMs: 0 }).startSessionSeries30(request),
      /HTTP 401/,
    );
    assert.equal(starts(seen), 1);
  });
  await withSoapServer(script([[503, 'down']]), async (url, seen) => {
    await assert.rejects(
      new dk.DksCloudClient({ url, retryDelayMs: 0, maxRetries: 3 }).startSessionSeries30(request),
      /HTTP 503/,
    );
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
  assert.equal(dk.buildTxMarker(ringBuffer(recs)), marker(2, must(recs[2])));
  // Wrapped with the next write at 0: the newest record is the last slot.
  const full = Array.from({ length: 10000 }, (_, i) => txRecord(i % 2 ? 0x21 : 0x20));
  assert.equal(
    dk.buildTxMarker(ringBuffer(full, { wrapped: true, next: 0 })),
    marker(9999, must(full[9999])),
  );
  assert.equal(dk.buildTxMarker(ringBuffer([], { next: 0 })), null);
  // Incremental (flat N x 10): previous index advanced by the records read.
  const rec0 = must(recs[0]);
  const rec1 = must(recs[1]);
  const flat = Buffer.concat(recs.slice(0, 2));
  assert.equal(dk.buildTxMarker(flat, marker(5, rec0)), marker(7, rec1));
  assert.equal(dk.buildTxMarker(flat, marker(9999, rec0)), marker(1, rec1));
  assert.equal(dk.buildTxMarker(flat, null), marker(1, rec1));
  assert.equal(dk.buildTxMarker(flat, '0'.repeat(24)), marker(1, rec1));
  assert.equal(dk.buildTxMarker(Buffer.alloc(0), marker(5, rec0)), null);
  assert.equal(dk.buildTxMarker(Buffer.alloc(30, 0xff)), null);
  assert.match(must(dk.buildTxMarker(flat)), /^[0-9A-F]{24}$/);
});

// ---------------------------------------------------------------------------------------------------------------
// Database-backed tests

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as { database?: Record<string, unknown> };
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
const GATE = {
  phoneNumber: '5550100',
  masterCode: '1234',
  dksUser: 'dksuser',
  dksPassword: 'dks-secret',
  systemFamily: 'series30' as const,
};

function withStore(fn: (store: dk.Store) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-conn-store-'));
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const store = await dk.openStore({
      connection: TEST_DB,
      keyFile: path.join(dir, 'key'),
      schema,
    });
    try {
      await fn(store);
    } finally {
      await store.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await dk.closeStore(store);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test(
  'gate list: conn_type stored on add, kept or changed by updateGateLogin, listed by userGates',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'admin',
      password: PW,
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await assert.rejects(
      dk.registerGate(store, { ...GATE, connType: 'cellular' }, 'admin'),
      (err: Error & { status?: number }) => err.status === 400,
    );
    await dk.registerGate(store, { ...GATE, connType: 'dks_voip' }, 'admin');
    await dk.registerGate(store, { ...GATE, phoneNumber: '5550101' }, 'admin');
    assert.equal(must(await dk.getGate(store, GATE.phoneNumber)).connType, 'dks_voip');
    assert.equal(must(await dk.getGate(store, '5550101')).connType, 'dks_cellular');
    assert.deepEqual(
      (await dk.userGates(store, 'admin')).map((g) => [g.phoneNumber, g.connType]),
      [
        [GATE.phoneNumber, 'dks_voip'],
        ['5550101', 'dks_cellular'],
      ],
    );

    // Not given: kept. Given: validated and saved.
    assert.equal(
      (await dk.updateGateLogin(store, GATE.phoneNumber, { masterCode: '4321' })).connType,
      'dks_voip',
    );
    assert.equal(
      (await dk.updateGateLogin(store, GATE.phoneNumber, { connType: 'im_server_modem' })).connType,
      'im_server_modem',
    );
    await assert.rejects(
      dk.updateGateLogin(store, GATE.phoneNumber, { connType: 'nope' }),
      (err: Error & { status?: number }) => err.status === 400,
    );

    // Pending adds store it too; corrupt persisted types must not select a fallback transport.
    await dk.beginAddGate(
      store,
      { ...GATE, phoneNumber: '5550102', connType: 'dks_data_ip' },
      'admin',
    );
    assert.equal(
      must(
        await dk.one<{ conn_type: string }>(
          store,
          'SELECT conn_type FROM managed_gates WHERE phone = $1',
          ['5550102'],
        ),
      ).conn_type,
      'dks_data_ip',
    );
    await assert.rejects(
      dk.run(store, "UPDATE managed_gates SET conn_type = 'garbage' WHERE phone = '5550101'"),
      (err: Error & { code?: string; constraint?: string }) =>
        err.code === '23514' && err.constraint === 'managed_gates_conn_type_check',
    );
    // Even if the DB constraint were absent, rowConnType still fails closed rather than picking a fallback.
    await dk.run(store, 'ALTER TABLE managed_gates DROP CONSTRAINT managed_gates_conn_type_check');
    await dk.run(store, "UPDATE managed_gates SET conn_type = 'garbage' WHERE phone = '5550101'");
    await assert.rejects(dk.getGate(store, '5550101'), {
      message: 'Invalid stored conn_type: garbage',
    });
  }),
);

const status400 = (err: Error & { status?: number }) => err.status === 400;

test(
  'board profile inputs: the three validators, and the gate list stores and returns model, revision and MemPLUS',
  withStore(async (store) => {
    const s30 = dk.getFamilyAdapter('series30').models;
    const s4e = dk.getFamilyAdapter('series4e').models;
    for (const blank of [undefined, null, '', '  ']) {
      assert.equal(dk.checkBoardModel(blank, s30), null);
      assert.equal(dk.checkBoardRevision(blank), null);
      assert.equal(dk.checkMemPlus(blank, false), null);
    }
    assert.equal(dk.checkBoardModel(' 1834 ', s30), '1834');
    assert.equal(dk.checkBoardModel('1803PC', s4e), '1803PC');
    assert.throws(() => dk.checkBoardModel('1818', s30), status400);
    assert.throws(() => dk.checkBoardModel('1834', s4e), status400);
    assert.throws(
      () => dk.checkBoardModel('1833', dk.getFamilyAdapter('series1812').models),
      status400,
    );
    assert.equal(dk.checkBoardRevision(' k '), 'K');
    for (const bad of ['AA', '1', 'Ä', '-'])
      assert.throws(() => dk.checkBoardRevision(bad), status400, bad);
    assert.equal(dk.checkMemPlus(' n ', true), 'N');
    assert.equal(dk.checkMemPlus('Y', true), 'Y');
    assert.throws(() => dk.checkMemPlus('On', true), status400);
    assert.throws(() => dk.checkMemPlus('Y', false), status400);

    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      {
        ...GATE,
        systemFamily: 'series4e',
        connType: 'im_server_modem',
        boardModel: '1818',
        boardRevision: 'C',
        memPlus: 'N',
      },
      'admin',
    );
    await dk.registerGate(store, { ...GATE, phoneNumber: '5550101' }, 'admin');
    await assert.rejects(
      dk.registerGate(store, { ...GATE, phoneNumber: '5550103', boardRevision: 'C' }, 'admin'),
      status400,
    );
    const profile = (g: { boardModel: unknown; boardRevision: unknown; memPlus: unknown } | null) =>
      g && [g.boardModel, g.boardRevision, g.memPlus];
    assert.deepEqual(profile(await dk.getGate(store, GATE.phoneNumber)), ['1818', 'C', 'N']);
    assert.deepEqual(profile(await dk.getGate(store, '5550101')), [null, null, null]);
    assert.deepEqual(
      (await dk.userGates(store, 'admin')).map((g) => [
        g.phoneNumber,
        g.systemFamily,
        ...must(profile(g)),
      ]),
      [
        [GATE.phoneNumber, 'series4e', '1818', 'C', 'N'],
        ['5550101', 'series30', null, null, null],
      ],
    );

    // The one writer after a gate exists: changes, clears, and refuses a revision without a model.
    await dk.setGateBoardProfile(store, '5550101', {
      boardModel: '1834',
      boardRevision: 'Z',
      memPlus: null,
    });
    assert.deepEqual(profile(await dk.getGate(store, '5550101')), ['1834', 'Z', null]);
    await assert.rejects(
      dk.setGateBoardProfile(store, '5550101', {
        boardModel: null,
        boardRevision: 'Z',
        memPlus: null,
      }),
      status400,
    );
    await dk.setGateBoardProfile(store, GATE.phoneNumber, {
      boardModel: null,
      boardRevision: null,
      memPlus: 'Y',
    });
    assert.deepEqual(profile(await dk.getGate(store, GATE.phoneNumber)), [null, null, 'Y']);

    // Pending adds store the inputs too.
    await dk.beginAddGate(
      store,
      {
        ...GATE,
        phoneNumber: '5550102',
        systemFamily: 'series4e',
        connType: 'rs232',
        serialDevice: '/dev/ttyUSB0',
        boardModel: '1815',
        memPlus: 'N',
      },
      'admin',
    );
    assert.deepEqual(
      await dk.one(
        store,
        'SELECT board_model, board_revision, mem_plus FROM managed_gates WHERE phone = $1',
        ['5550102'],
      ),
      { board_model: '1815', board_revision: null, mem_plus: 'N' },
    );

    // Stored values that are unknown, or a model of another family, read as Not set / Unknown.
    await dk.run(
      store,
      "UPDATE managed_gates SET board_model = '1818', board_revision = 'k', mem_plus = 'X' WHERE phone = '5550101'",
    );
    assert.deepEqual(profile(await dk.getGate(store, '5550101')), [null, null, null]);
    await dk.run(store, "UPDATE managed_gates SET board_model = 'garbage' WHERE phone = $1", [
      GATE.phoneNumber,
    ]);
    assert.equal(must(await dk.getGate(store, GATE.phoneNumber)).boardModel, null);
  }),
);

test(
  'mergeTransactions: IM Server Modem incremental pulls never gap, accept 0 bytes, and keep/advance the marker',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'admin',
      password: PW,
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.registerGate(store, { ...GATE, connType: 'im_server_modem' }, 'admin');
    const phone = GATE.phoneNumber;
    const at = new Date('2026-12-05T12:00:00Z');
    assert.equal(await dk.txLastMarker(store, phone), null);

    // First (whole ring) pull.
    const ring = ringBuffer([txRecord(0x10), txRecord(0x11), txRecord(0x12)]);
    const firstMarker = dk.buildTxMarker(ring, null);
    assert.deepEqual(
      await dk.mergeTransactions(store, phone, ring, at, { nextMarker: firstMarker }),
      { added: 3, kept: 0, gap: false },
    );
    assert.equal(await dk.txLastMarker(store, phone), firstMarker);

    // Empty incremental pull: nothing added, no gap, marker preserved.
    const empty = Buffer.alloc(0);
    assert.deepEqual(
      await dk.mergeTransactions(store, phone, empty, at, {
        incremental: true,
        nextMarker: dk.buildTxMarker(empty, firstMarker),
      }),
      { added: 0, kept: 0, gap: false },
    );
    assert.equal(await dk.txLastMarker(store, phone), firstMarker);

    // Non-empty incremental pull: only new events, no overlap yet no gap, marker advanced.
    const delta = Buffer.concat([txRecord(0x20), txRecord(0x21)]);
    const nextMarker = must(dk.buildTxMarker(delta, firstMarker));
    assert.deepEqual(
      await dk.mergeTransactions(store, phone, delta, at, { incremental: true, nextMarker }),
      { added: 2, kept: 0, gap: false },
    );
    assert.equal(await dk.txLastMarker(store, phone), nextMarker);
    assert.equal(Buffer.from(nextMarker, 'hex').readUInt16LE(0), 4);
    const { records } = await dk.readTransactionPage(store, phone);
    assert.deepEqual(
      records.map((r) => r.minute),
      [10, 11, 12, 20, 21],
    );

    // The same non-overlapping data on a ring-buffer gate is reported as a gap (unchanged behavior).
    assert.equal(
      (await dk.mergeTransactions(store, phone, Buffer.concat([txRecord(0x30)]), at)).gap,
      true,
    );
    assert.equal(
      await dk.txLastMarker(store, phone),
      nextMarker,
      'no nextMarker keeps the saved one',
    );
  }),
);

// ---------------------------------------------------------------------------------------------------------------
// HTTP routes against a fake DKS Cloud

// One resident (101) in the given area-code mode; areaCode '' leaves both area-code tables blank, phone '' its number.
function syntheticFiles(
  mode: 10 | 255 = 255,
  areaCode = '214',
  phone = '5550101',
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
      phone,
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
}
type BoardFiles = Record<string, Buffer>;
// What the fake board holds. A send stores what was uploaded, or what afterSend makes of it (given the upload and
// the files held before).
interface FakeBoard {
  files: BoardFiles;
  afterSend?: (uploaded: BoardFiles, held: BoardFiles) => BoardFiles;
}

async function withServer(
  fn: (ctx: {
    store: dk.Store;
    call: (method: string, url: string, body?: Record<string, unknown>) => Promise<Reply>;
    soap: { op: string; body: string }[];
    tx: { data: Buffer };
    board: FakeBoard;
  }) => Promise<void>,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-conn-app-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const board: FakeBoard = { files: syntheticFiles() };
  const soap: { op: string; body: string }[] = [];
  const tx = { data: Buffer.alloc(0) };
  let clientMode = false;
  // Answers like DKS Cloud: a "<code>,Client" session serves the FULLHTTP.BIN image as names.bin and nothing else.
  const fakeDks = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const op = /\/(\w+)"$/.exec(String(req.headers.soapaction || ''))?.[1] || '';
      soap.push({ op, body });
      const result = (text: string) => res.end(`<${op}Result>${text}</${op}Result>`);
      if (op === 'StartSessionSeries30' || op === 'StartSessionSeries4e')
        clientMode = /<MasterCode>\d{4},Client<\/MasterCode>/.test(body);
      if (op === 'GetDataFile') {
        const name = /<fileType>([^<]+)<\/fileType>/.exec(body)?.[1] || '';
        if (name === 'rcv_out.bin') return result(dk.encodeFileText(tx.data));
        const buf = clientMode
          ? name === 'names.bin'
            ? dk.packFullHttpBin(board.files as unknown as Parameters<typeof dk.packFullHttpBin>[0])
            : null
          : (board.files[name] ?? null);
        if (!buf) {
          res.statusCode = 500;
          return res.end('no such file');
        }
        return result(dk.encodeFileText(buf));
      }
      if (op === 'SendResidentData') {
        const sent = (f: string) => dk.decodeFileText(field(body, `${f}_bin`));
        const uploaded = clientMode
          ? dk.unpackFullHttpBin(sent('names'))
          : { 'names.bin': sent('names'), 'phone.bin': sent('phone'), 'cards.bin': sent('cards') };
        board.files = board.afterSend ? board.afterSend(uploaded, board.files) : uploaded;
        return result('OK');
      }
      if (op === 'StartSessionSeries30' || op === 'StartSessionSeries4e') return result('sess-1');
      if (op === 'GetSessionStatus') return result('Session Complete: Success');
      if (op === 'GetRelays') return result('0000000000000000000');
      return result('OK');
    });
  });
  await new Promise<void>((r) => fakeDks.listen(0, '127.0.0.1', r));
  const dksPort = (fakeDks.address() as net.AddressInfo).port;
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: { publicHost: 'hub.example.com' },
      dks: { url: `http://127.0.0.1:${dksPort}/DkWebService.asmx` },
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
    }),
    { mode: 0o600 },
  );
  const app = new Application({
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
    password: PW,
    email: 'admin@example.org',
    createdBy: 'setup',
    mustChangePassword: false,
  });
  const cookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;
  const call = (method: string, url: string, body?: Record<string, unknown>): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const headers: Record<string, string | number> = { Host: 'hub.example.com', Cookie: cookie };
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
          }),
        );
      });
      req.on('error', reject);
      if (payload !== null) req.write(payload);
      req.end();
    });
  try {
    await fn({ store, call, soap, tx, board });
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
  timeoutMs = 10000,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

test(
  'routes: add a DKS Data over IP gate, read/change its connection type, IM Server Modem refuses live relays',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, soap, tx }) => {
      const G = `/api/gates/${GATE.phoneNumber}`;
      const P = `/api/portal/gates/${GATE.phoneNumber}`;
      const add = { ...GATE, gateConfig: {} };

      assert.equal(
        (await call('POST', '/api/gates', { ...add, connType: 'satellite' })).status,
        400,
      );
      assert.equal(await dk.gateExists(store, GATE.phoneNumber), false);

      // Add: the residents pull runs in client mode (one FULLHTTP.BIN names.bin) and the gate is confirmed.
      assert.equal(
        (await call('POST', '/api/gates', { ...add, connType: 'dks_data_ip' })).status,
        202,
      );
      const addJob = await waitFor(async () => {
        const res = await call('GET', '/api/gate-add');
        const job = res.body.job as Record<string, unknown> | null;
        return job && ['done', 'failed'].includes(String(job.state)) && job;
      });
      assert.equal(addJob.state, 'done', JSON.stringify(addJob.log));
      assert.equal(
        (
          await dk.one<{ verified: boolean }>(
            store,
            'SELECT verified FROM managed_gates WHERE phone = $1',
            [GATE.phoneNumber],
          )
        )?.verified,
        true,
      );
      assert.ok(
        soap.some(
          (s) => s.op === 'StartSessionSeries30' && field(s.body, 'MasterCode') === '1234,Client',
        ),
      );
      assert.deepEqual(
        soap.filter((s) => s.op === 'GetDataFile').map((s) => field(s.body, 'fileType')),
        ['names.bin'],
      );

      const list = await call('GET', '/api/gates');
      assert.equal(list.status, 200);
      const listItems = (Array.isArray(list.body) ? list.body : list.body.gates) as Record<
        string,
        unknown
      >[];
      const listed = must(listItems.find((g) => g.phoneNumber === GATE.phoneNumber));
      assert.equal(listed.connType, 'dks_data_ip');
      assert.deepEqual(
        listed.capabilities,
        dk.capabilitiesFor(
          { connType: 'dks_data_ip', systemFamily: 'series30' },
          { enable1812Writes: false },
        ),
      );
      const info = await call('GET', G);
      assert.equal(info.body.connType, 'dks_data_ip');

      const login = await call('GET', `${G}/login`);
      assert.match(String(login.body.revision), /^[0-9a-f]{64}$/);
      const { revision: _loginRev, ...loginRest } = login.body;
      assert.deepEqual(loginRest, {
        dksUser: GATE.dksUser,
        dksPasswordSet: true,
        connType: 'dks_data_ip',
        systemFamily: 'series30',
        boardInfo: null,
        capabilities: dk.capabilitiesFor(
          { connType: 'dks_data_ip', systemFamily: 'series30' },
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

      // Live relays go through the "/client" communication type.
      soap.length = 0;
      const relays = await call('GET', `${G}/relays`);
      assert.equal(relays.status, 200);
      assert.equal(
        field(must(soap.find((s) => s.op === 'GetRelays')).body, 'UserID'),
        `${GATE.dksUser}/client`,
      );

      // Unchanged login and type: saved at once.
      const same = await call('PUT', `${G}/login`, { connType: 'dks_data_ip' });
      assert.equal(same.status, 200);
      assert.equal(same.body.changed, false);
      assert.equal(same.body.connType, 'dks_data_ip');
      assert.equal((await call('PUT', `${G}/login`, { connType: 'bogus' })).status, 400);

      // A new connection type is checked by a residents pull first (202), then saved.
      soap.length = 0;
      const change = await call('PUT', `${G}/login`, { connType: 'im_server_modem' });
      assert.equal(change.status, 202);
      assert.equal(change.body.checking, true);
      assert.equal(typeof change.body.jobId, 'string');
      assert.match(String(change.body.revision), /^[0-9a-f]{64}$/);
      // Wait for the login-check job itself to settle (not just connType written mid-afterPull).
      const checkJob = await waitFor(async () => {
        const res = await call('GET', `${G}/job`);
        return (
          res.body.id === change.body.jobId &&
          ['done', 'failed'].includes(String(res.body.state)) &&
          res.body
        );
      });
      assert.equal(checkJob.state, 'done', JSON.stringify(checkJob.log));
      assert.equal(must(await dk.getGate(store, GATE.phoneNumber)).connType, 'im_server_modem');
      const start = must(soap.find((s) => s.op === 'StartSessionSeries30')).body;
      assert.deepEqual([field(start, 'MasterCode'), field(start, 'DialDelay')], ['1234', '20']);
      assert.deepEqual(
        soap.filter((s) => s.op === 'GetDataFile').map((s) => field(s.body, 'fileType')),
        ['names.bin', 'phone.bin', 'cards.bin'],
      );
      const history = await dk.listHistory(store, GATE.phoneNumber);
      assert.ok(
        history.some(
          (e) =>
            e.action === 'login' &&
            /connection type \(now IM Server Modem\)/.test(String(e.summary)),
        ),
      );
      assert.equal((await call('GET', `${G}/login`)).body.connType, 'im_server_modem');

      // IM Server Modem: no live relays anywhere, and no SOAP relay call is made.
      soap.length = 0;
      for (const [method, url, body] of [
        ['GET', `${G}/relays`],
        ['PUT', `${G}/relays`, { 1: true }],
        ['POST', `${P}/buzz`, {}],
      ] as const) {
        const res = await call(method, url, body);
        assert.deepEqual(
          [res.status, res.body.error],
          [409, dk.LIVE_RELAYS_UNSUPPORTED],
          `${method} ${url}`,
        );
      }
      assert.equal(soap.filter((s) => /Relays$/.test(s.op)).length, 0);

      const status = await call('GET', `${P}/status`);
      assert.equal(status.status, 200);
      assert.equal(status.body.liveRelaysSupported, false);
      const me = await call('GET', `${P}/me`);
      assert.equal(me.status, 200);
      const gate = me.body.gate as Record<string, unknown>;
      assert.equal(gate.connType, 'im_server_modem');
      assert.deepEqual(
        gate.capabilities,
        dk.capabilitiesFor(
          { connType: 'im_server_modem', systemFamily: 'series30' },
          { enable1812Writes: false },
        ),
      );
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
        return {
          log: (job.log as { message?: string }[] | string[])
            .map((l) => (typeof l === 'string' ? l : String(l.message)))
            .join('\n'),
          bytes: field(
            must(soap.find((s) => s.op === 'ReceiveTransactionData')).body,
            'TransactionBytes',
          ),
        };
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
    }),
);

test(
  'job state stays running until gate_jobs release finishes; immediate next pull returns 202',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, tx }) => {
      const G = `/api/gates/${GATE.phoneNumber}`;
      assert.equal(
        (await call('POST', '/api/gates', { ...GATE, gateConfig: {}, connType: 'im_server_modem' }))
          .status,
        202,
      );
      const addJob = await waitFor(async () => {
        const res = await call('GET', '/api/gate-add');
        const job = res.body.job as Record<string, unknown> | null;
        return job && ['done', 'failed'].includes(String(job.state)) && job;
      });
      assert.equal(addJob.state, 'done', JSON.stringify(addJob.log));

      const origQuery = store.db.query.bind(store.db);
      let holdNextRelease = true;
      let markHeld = (): void => {};
      const atRelease = new Promise<void>((resolve) => {
        markHeld = resolve;
      });
      let releaseGate = (): void => {};
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      store.db.query = (async (sql: string, params?: unknown[]) => {
        if (
          holdNextRelease &&
          /^UPDATE gate_jobs\s+SET state = \$2, updated_at = now\(\), locked_until = NULL, locked_by = NULL/.test(
            sql.trim(),
          )
        ) {
          holdNextRelease = false;
          markHeld();
          await gate;
        }
        return origQuery(sql, params);
      }) as typeof store.db.query;

      try {
        tx.data = Buffer.concat([txRecord(0x10)]);
        assert.equal((await call('POST', `${G}/pull`, { what: 'transactions' })).status, 202);
        await atRelease;

        // While gate_jobs release is held, GET /job must remain running and the next pull gets 409.
        const midJob = await call('GET', `${G}/job`);
        assert.equal(midJob.status, 200);
        assert.equal(midJob.body.state, 'running');
        const midPull = await call('POST', `${G}/pull`, { what: 'transactions' });
        assert.equal(midPull.status, 409);

        releaseGate();
        const doneJob = await waitFor(async () => {
          const res = await call('GET', `${G}/job`);
          return ['done', 'failed'].includes(String(res.body.state)) && res.body;
        });
        assert.equal(doneJob.state, 'done', JSON.stringify(doneJob.log));

        // Immediately after GET /job reports done, the next pull must be accepted with 202.
        tx.data = Buffer.alloc(0);
        const nextPull = await call('POST', `${G}/pull`, { what: 'transactions' });
        assert.equal(nextPull.status, 202, JSON.stringify(nextPull.body));
        const secondDone = await waitFor(async () => {
          const res = await call('GET', `${G}/job`);
          return (
            res.body.id !== doneJob.id &&
            ['done', 'failed'].includes(String(res.body.state)) &&
            res.body
          );
        });
        assert.equal(secondDone.state, 'done', JSON.stringify(secondDone.log));
      } finally {
        releaseGate();
        store.db.query = origQuery;
      }
    }),
);

// ---------------------------------------------------------------------------------------------------------------
// The area-code mode recorded with every stored copy, over DKS Cloud.

const TEN = { areaCodes: '10 Area Codes' };
const TWO_FIFTY_FIVE = { areaCodes: '255 Area Codes' };
const baseModesOf = async (store: dk.Store) =>
  (
    await dk.all<{ m: number | null }>(
      store,
      "SELECT DISTINCT area_code_mode AS m FROM gate_files WHERE phone = $1 AND copy = 'base'",
      [GATE.phoneNumber],
    )
  ).map((r) => r.m);
const workingModeOf = async (store: dk.Store) =>
  (
    await dk.one<{ m: number }>(
      store,
      'SELECT area_code_mode AS m FROM gate_working WHERE phone = $1',
      [GATE.phoneNumber],
    )
  )?.m;
const archiveModesOf = async (store: dk.Store) =>
  (
    await dk.all<{ m: number | null }>(
      store,
      'SELECT area_code_mode AS m FROM gate_pull_archive WHERE phone = $1 ORDER BY id',
      [GATE.phoneNumber],
    )
  ).map((r) => r.m);
// The four bytes after the directory code of 101's phone record in the working copy, as hex.
const workingPhone101 = async (store: dk.Store) =>
  must((await dk.readCacheFiles(store, GATE.phoneNumber))['phone.bin'])
    .data.subarray(2, 6)
    .toString('hex');
const G_URL = `/api/gates/${GATE.phoneNumber}`;

async function addGate(
  store: dk.Store,
  call: (m: string, u: string, b?: Record<string, unknown>) => Promise<Reply>,
  connType: string,
  gateConfig: Record<string, string>,
) {
  assert.equal((await call('POST', '/api/gates', { ...GATE, connType, gateConfig })).status, 202);
  await waitFor(
    async () =>
      (
        await dk.one<{ verified: boolean }>(
          store,
          'SELECT verified FROM managed_gates WHERE phone = $1',
          [GATE.phoneNumber],
        )
      )?.verified,
  );
}
async function runJob(
  call: (m: string, u: string, b?: Record<string, unknown>) => Promise<Reply>,
  method: string,
  url: string,
  body: Record<string, unknown>,
) {
  const started = await call(method, url, body);
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const job = await waitFor(async () => {
    const res = await call('GET', `${G_URL}/job`);
    return ['done', 'failed'].includes(String(res.body.state)) && res.body;
  });
  return {
    state: job.state,
    log: (job.log as unknown[])
      .map((l) => (typeof l === 'string' ? l : String((l as { message?: string }).message)))
      .join('\n'),
  };
}
// Puts a gate in the state a server before recorded modes left it: no mode on its base or archive rows.
async function forgetRecordedModes(store: dk.Store) {
  await dk.run(store, 'UPDATE gate_files SET area_code_mode = NULL WHERE phone = $1', [
    GATE.phoneNumber,
  ]);
  await dk.run(store, 'UPDATE gate_pull_archive SET area_code_mode = NULL WHERE phone = $1', [
    GATE.phoneNumber,
  ]);
}

for (const connType of ['dks_data_ip', 'dks_voip'] as const) {
  test(
    `area-code mode on ${connType}: a 10-area-code gate with no area code is stored at 64,000 bytes in mode 10 and decodes, edits, sends and verifies as 10-mode`,
    { timeout: 60000 },
    () =>
      withServer(async ({ store, call, board }) => {
        board.files = syntheticFiles(10, '');
        await addGate(store, call, connType, TEN);
        const base = must(await dk.readBaseFiles(store, GATE.phoneNumber));
        assert.deepEqual(
          [
            base.mode,
            must(base.files['names.bin']).length,
            await workingModeOf(store),
            await archiveModesOf(store),
          ],
          [10, 64000, 10, [10]],
        );
        assert.equal((await call('GET', `${G_URL}/residents/101`)).body.phone, '555-0101');
        assert.equal(
          (await call('PUT', `${G_URL}/residents/101`, { phone: '5550199' })).status,
          200,
        );
        assert.equal(await workingPhone101(store), 'f5550199');
        const job = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
        assert.equal(job.state, 'done', job.log);
        assert.match(job.log, /Check passed/);
        assert.equal(
          must(board.files['phone.bin']).subarray(2, 6).toString('hex'),
          'f5550199',
          'the board got the number as BCD',
        );
        assert.deepEqual(
          [await baseModesOf(store), await workingModeOf(store), await archiveModesOf(store)],
          [[10], 10, [10, 10]],
        );
        assert.equal((await call('GET', `${G_URL}/residents/101`)).body.phone, '555-0199');
      }),
  );
}

// syntheticFiles() in 10-area-code mode as DoorKing32 keeps it on a non-IP link: 63,104 bytes, directory at 0xC00.
function s3Files() {
  const ten = dk.convertAreaCodeMode({ ...dk.toBoardBuffers(syntheticFiles(), 255) }, 10);
  return {
    'names.bin': dk.namesFromWire(ten.names, dk.NAMES_10_LENGTH),
    'phone.bin': ten.phone,
    'cards.bin': ten.cards,
  };
}

test(
  'area-code mode on dks_cellular: a 63,104-byte pull records 10 by its length; the pull and the check pull store 63,104 bytes',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board }) => {
      board.files = s3Files();
      await addGate(store, call, 'dks_cellular', TWO_FIFTY_FIVE);
      const base = must(await dk.readBaseFiles(store, GATE.phoneNumber));
      assert.deepEqual(
        [base.mode, must(base.files['names.bin']).length, await workingModeOf(store)],
        [10, dk.NAMES_10_LENGTH, 10],
      );
      assert.equal(
        (await call('PUT', `${G_URL}/residents/101`, { name: 'Smith, Joan' })).status,
        200,
      );
      const job = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(job.state, 'done', job.log);
      const after = must(await dk.readBaseFiles(store, GATE.phoneNumber));
      assert.deepEqual(
        [after.mode, must(after.files['names.bin']).length],
        [10, dk.NAMES_10_LENGTH],
      );
    }),
);

// The child element names of a SOAP call body, in order.
const soapElements = (body: string, op: string) =>
  [
    ...(new RegExp(`<${op}[^>]*>(.*)</${op}>`, 's').exec(body)?.[1] ?? '').matchAll(
      /<(\w+)(?:>|\s*\/>)/g,
    ),
  ].map((m) => m[1]);

test(
  'Series 4E: Add Gate refuses the four TCP/IP types; on IM Server Modem the pull and the check pull start StartSessionSeries4e and store 63,104 bytes',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board, soap }) => {
      for (const connType of ['dks_cellular', 'dks_data_ip', 'dks_voip', 'network_tcp']) {
        const res = await call('POST', '/api/gates', {
          ...GATE,
          systemFamily: 'series4e',
          connType,
          netHost: 'gate.example.org',
          gateConfig: TEN,
        });
        assert.equal(res.status, 400, connType);
        assert.match(String(res.body.error), /not supported for Series 4E gates/);
      }
      assert.equal(await dk.gateKeyTaken(store, GATE.phoneNumber), false);
      assert.equal(soap.length, 0);

      board.files = s3Files();
      const pulled = Buffer.from(must(board.files['names.bin']));
      assert.equal(
        (
          await call('POST', '/api/gates', {
            ...GATE,
            systemFamily: 'series4e',
            connType: 'im_server_modem',
            gateConfig: TEN,
          })
        ).status,
        202,
      );
      await waitFor(
        async () =>
          (
            await dk.one<{ verified: boolean }>(
              store,
              'SELECT verified FROM managed_gates WHERE phone = $1',
              [GATE.phoneNumber],
            )
          )?.verified,
      );
      assert.equal(must(await dk.getGate(store, GATE.phoneNumber)).systemFamily, 'series4e');
      assert.ok(!soap.some((s) => s.op === 'StartSessionSeries30'));
      const start = must(soap.find((s) => s.op === 'StartSessionSeries4e')).body;
      assert.deepEqual(soapElements(start, 'StartSessionSeries4e'), [
        'UserID',
        'password',
        'UserTime',
        'DialDelay',
        'MasterCode',
        'MemorySize',
        'PhoneNumber',
        'Relay012Hold',
        'Interface1816',
        'MemPlus',
      ]);
      assert.deepEqual(
        [field(start, 'MasterCode'), field(start, 'DialDelay'), field(start, 'MemPlus')],
        ['1234', '20', 'Y'],
      );
      const base = must(await dk.readBaseFiles(store, GATE.phoneNumber));
      assert.deepEqual([base.mode, must(base.files['names.bin']).length], [10, dk.NAMES_10_LENGTH]);
      assert.ok(must(base.files['names.bin']).equals(pulled), 'stored as pulled');

      soap.length = 0;
      assert.equal(
        (await call('PUT', `${G_URL}/residents/101`, { name: 'Smith, Joan' })).status,
        200,
      );
      const job = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(job.state, 'done', job.log);
      assert.deepEqual(
        soap.filter((s) => s.op.startsWith('StartSession')).map((s) => s.op),
        ['StartSessionSeries4e', 'StartSessionSeries4e'],
      );
      const after = must(await dk.readBaseFiles(store, GATE.phoneNumber));
      assert.deepEqual(
        [after.mode, must(after.files['names.bin']).length],
        [10, dk.NAMES_10_LENGTH],
      );
      assert.ok(
        must(after.files['names.bin']).equals(must(board.files['names.bin'])),
        'the check pull is stored as pulled',
      );
    }),
);

test(
  "area-code mode on dks_data_ip: the setting decides with no base, the base's recorded mode after, and a verified send the mode sent",
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board }) => {
      board.files = syntheticFiles(10, '');
      await addGate(store, call, 'dks_data_ip', TEN);
      assert.deepEqual(await baseModesOf(store), [10]);
      // The setting now says 255 (not converted): a pull that states nothing keeps the base's recorded 10.
      await dk.setPrefs(store, GATE.phoneNumber, { gateConfig: TWO_FIFTY_FIVE });
      const atGate = dk.applyResidentEdit(dk.toBoardBuffers(board.files, 10), {
        directoryCode: '101',
        name: 'Smith, John',
      });
      board.files = {
        'names.bin': atGate.names,
        'phone.bin': atGate.phone,
        'cards.bin': atGate.cards,
      };
      assert.equal(
        (await runJob(call, 'POST', `${G_URL}/pull`, { what: 'residents' })).state,
        'done',
      );
      assert.deepEqual([await baseModesOf(store), await workingModeOf(store)], [[10], 10]);
      assert.equal((await call('GET', `${G_URL}/residents/101`)).body.phone, '555-0101');
      // Converted to 255 and sent: the check pull states nothing, verifies, and is recorded in the mode sent.
      assert.equal(
        (await call('PUT', `${G_URL}/prefs`, { gateConfig: TWO_FIFTY_FIVE })).status,
        200,
      );
      assert.deepEqual([await baseModesOf(store), await workingModeOf(store)], [[10], 255]);
      const job = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(job.state, 'done', job.log);
      assert.equal(dk.namesModeEvidence(must(board.files['names.bin'])), null);
      assert.deepEqual(
        [
          await baseModesOf(store),
          await workingModeOf(store),
          (await archiveModesOf(store)).at(-1),
        ],
        [[255], 255, 255],
      );
      assert.equal((await call('GET', `${G_URL}/residents/101`)).body.phone, '555-0101');
    }),
);

test(
  'area-code mode on dks_data_ip: the upload session of a send states the mode of the files it uploads; the check pull and other pulls state the setting',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board, soap }) => {
      board.files = syntheticFiles(10, '');
      await addGate(store, call, 'dks_data_ip', TEN);
      const sessionModes = () =>
        soap.filter((s) => s.op === 'StartSessionSeries30').map((s) => field(s.body, 'AreaCodes'));

      soap.length = 0;
      assert.equal(
        (await call('PUT', `${G_URL}/residents/101`, { name: 'Smith, Joan' })).status,
        200,
      );
      const first = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(first.state, 'done', first.log);
      assert.deepEqual(sessionModes(), ['10 Area Codes', '10 Area Codes']);

      // The setting now says 255 without a conversion: the files sent are still in mode 10.
      await dk.setPrefs(store, GATE.phoneNumber, { gateConfig: TWO_FIFTY_FIVE });
      soap.length = 0;
      assert.equal(
        (await call('PUT', `${G_URL}/residents/101`, { name: 'Smith, Jane' })).status,
        200,
      );
      const second = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(second.state, 'done', second.log);
      assert.deepEqual(sessionModes(), ['10 Area Codes', '255 Area Codes']);

      soap.length = 0;
      assert.equal(
        (await runJob(call, 'POST', `${G_URL}/pull`, { what: 'residents' })).state,
        'done',
      );
      assert.deepEqual(sessionModes(), ['255 Area Codes']);
    }),
);

const MODE_BLOCKER_TEXT =
  "These unsent changes need what this gate's board does not have: Area-code mode of the working copy. " +
  "255 area codes need board revision E or later, and this gate's board revision is set to A. If that is wrong, change it in Gate login. " +
  'Undo them before sending.';
const MODE_BLOCKER = {
  source: 'board_profile',
  code: 'SEND_BLOCKED_PROFILE',
  change: {
    key: 'areaCodeMode',
    label: 'Area-code mode of the working copy',
    change: 'changed',
    fields: [{ field: 'Area codes', from: '10', to: '255' }],
  },
  message:
    "255 area codes need board revision E or later, and this gate's board revision is set to A. If that is wrong, change it in Gate login.",
};

for (const how of ['restore', 'revert'] as const) {
  test(
    `area-code mode on dks_data_ip: a 255-mode working copy brought back by a ${how} on a board that holds 10 only blocks the send until converted`,
    { timeout: 60000 },
    () =>
      withServer(async ({ store, call, board, soap }) => {
        board.files = syntheticFiles(255, '214');
        await addGate(store, call, 'dks_data_ip', TWO_FIFTY_FIVE);
        assert.equal((await call('PUT', `${G_URL}/prefs`, { gateConfig: TEN })).status, 200);
        assert.equal(
          (await runJob(call, 'POST', `${G_URL}/send`, { confirm: true })).state,
          'done',
        );
        assert.deepEqual([await baseModesOf(store), await workingModeOf(store)], [[10], 10]);
        assert.equal(
          (await call('PUT', `${G_URL}/login`, { boardModel: '1833', boardRevision: 'A' })).status,
          200,
        );
        if (how === 'restore') {
          const pulls = (await call('GET', `${G_URL}/pull-archive`)).body.pulls as { id: number }[];
          const first = Math.min(...pulls.map((pull) => pull.id));
          assert.equal(
            (await call('POST', `${G_URL}/pull-archive/${first}/restore`, {})).status,
            200,
          );
        } else {
          const events = (await call('GET', `${G_URL}/history`)).body.events as {
            id: string;
            summary: string;
          }[];
          const conversion = must(events.find((e) => e.summary === 'Changed Gate configuration'));
          assert.equal(
            (await call('POST', `${G_URL}/history/${conversion.id}/revert`, {})).status,
            200,
          );
        }
        assert.deepEqual([await baseModesOf(store), await workingModeOf(store)], [[10], 255]);

        const preview = await call('GET', `${G_URL}/send`);
        assert.deepEqual([preview.status, preview.body.sendBlockers], [200, [MODE_BLOCKER]]);
        soap.length = 0;
        const send = await call('POST', `${G_URL}/send`, { confirm: true });
        assert.deepEqual([send.status, send.body.error], [409, MODE_BLOCKER_TEXT]);
        assert.deepEqual(
          soap.map((s) => s.op),
          [],
          'nothing was uploaded',
        );

        // The way out: Area codes 10 converts the copy back.
        assert.equal((await call('PUT', `${G_URL}/prefs`, { gateConfig: TEN })).status, 200);
        assert.equal(await workingModeOf(store), 10);
        assert.equal(
          (await call('PUT', `${G_URL}/residents/101`, { name: 'Smith, Joan' })).status,
          200,
        );
        assert.deepEqual((await call('GET', `${G_URL}/send`)).body.sendBlockers, []);
        const job = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
        assert.equal(job.state, 'done', job.log);
        assert.equal(dk.namesModeEvidence(must(board.files['names.bin'])), 10);
      }),
  );
}

test(
  'area-code mode on dks_data_ip: Area codes 10 saved while a send of a blocked 255-mode copy is being prepared does not let that copy through',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board, soap }) => {
      board.files = syntheticFiles(255, '214');
      await addGate(store, call, 'dks_data_ip', TWO_FIFTY_FIVE);
      assert.equal((await call('PUT', `${G_URL}/prefs`, { gateConfig: TEN })).status, 200);
      assert.equal((await runJob(call, 'POST', `${G_URL}/send`, { confirm: true })).state, 'done');
      assert.equal(
        (await call('PUT', `${G_URL}/login`, { boardModel: '1833', boardRevision: 'A' })).status,
        200,
      );
      const pulls = (await call('GET', `${G_URL}/pull-archive`)).body.pulls as { id: number }[];
      assert.equal(
        (
          await call(
            'POST',
            `${G_URL}/pull-archive/${Math.min(...pulls.map((pull) => pull.id))}/restore`,
            {},
          )
        ).status,
        200,
      );
      assert.equal((await call('POST', `${G_URL}/send`, { confirm: true })).status, 409);

      // The send waits with the files to send loaded, still in its preparation (its only load before the job). The
      // preparation holds the gate's queue, so the change of area codes waits for it.
      soap.length = 0;
      const held = holdAfterLoads(store, 1, 'inside');
      let send: Reply;
      try {
        const sending = call('POST', `${G_URL}/send`, { confirm: true });
        await held.atQuery;
        const waiter = watchPhoneQueueWait(GATE.phoneNumber);
        const changing = call('PUT', `${G_URL}/prefs`, { gateConfig: TEN });
        await waiter.wait(changing, 'PUT /prefs during blocked send preparation');
        held.release();
        const [sent, changed] = await Promise.all([sending, changing]);
        assert.equal(changed.status, 200);
        assert.equal(await workingModeOf(store), 10);
        send = sent;
      } finally {
        held.release();
        held.restore();
      }
      if (send.status === 202)
        await waitFor(async () =>
          ['done', 'failed'].includes(String((await call('GET', `${G_URL}/job`)).body.state)),
        );
      const stated = soap
        .filter((s) => s.op === 'StartSessionSeries30')
        .map((s) => field(s.body, 'AreaCodes'));
      assert.ok(
        !stated.includes('255 Area Codes'),
        `upload sessions stated ${JSON.stringify(stated)}`,
      );
      assert.equal(
        dk.namesModeEvidence(must(board.files['names.bin'])),
        10,
        'the board holds a 10-mode image',
      );
      // The send refused the 255 copy it had loaded.
      assert.deepEqual([send.status, send.body.error], [409, MODE_BLOCKER_TEXT]);
    }),
);

test(
  'area-code mode on dks_data_ip: on a board that holds 10 only, a 255 base and working copy and a pending 255-to-10 conversion are no send blockers',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board, soap }) => {
      board.files = syntheticFiles(255, '214');
      await addGate(store, call, 'dks_data_ip', TWO_FIFTY_FIVE);
      await dk.setGateBoardProfile(store, GATE.phoneNumber, {
        boardModel: '1833',
        boardRevision: 'A',
        memPlus: null,
      });
      const sessionModes = () =>
        soap.filter((s) => s.op === 'StartSessionSeries30').map((s) => field(s.body, 'AreaCodes'));

      // Data already on the board: sent back unchanged, in the mode it is in.
      assert.equal(
        (await call('PUT', `${G_URL}/residents/101`, { name: 'Smith, Joan' })).status,
        200,
      );
      assert.deepEqual((await call('GET', `${G_URL}/send`)).body.sendBlockers, []);
      soap.length = 0;
      const kept = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(kept.state, 'done', kept.log);
      assert.equal(sessionModes()[0], '255 Area Codes');

      // Converting down to a mode the board holds.
      assert.equal((await call('PUT', `${G_URL}/prefs`, { gateConfig: TEN })).status, 200);
      assert.deepEqual([await baseModesOf(store), await workingModeOf(store)], [[255], 10]);
      assert.deepEqual((await call('GET', `${G_URL}/send`)).body.sendBlockers, []);
      soap.length = 0;
      const converted = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(converted.state, 'done', converted.log);
      assert.equal(sessionModes()[0], '10 Area Codes');
    }),
);

test(
  'area-code mode on dks_data_ip, a base stored before modes were recorded: setting 10 records 10 on a residents pull',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board }) => {
      board.files = syntheticFiles(10, '');
      await addGate(store, call, 'dks_data_ip', TWO_FIFTY_FIVE);
      await forgetRecordedModes(store);
      await dk.setPrefs(store, GATE.phoneNumber, { gateConfig: TEN });
      assert.equal(
        (await runJob(call, 'POST', `${G_URL}/pull`, { what: 'residents' })).state,
        'done',
      );
      assert.deepEqual(
        [await baseModesOf(store), await workingModeOf(store), await archiveModesOf(store)],
        [[10], 10, [null, 10]],
      );
      assert.equal((await call('GET', `${G_URL}/residents/101`)).body.phone, '555-0101');
    }),
);

test(
  'area-code mode on dks_data_ip, a base stored before modes were recorded: setting 10 records 10 on a verified send',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board }) => {
      board.files = syntheticFiles(10, '', '');
      await addGate(store, call, 'dks_data_ip', TWO_FIFTY_FIVE);
      await forgetRecordedModes(store);
      await dk.setPrefs(store, GATE.phoneNumber, { gateConfig: TEN });
      assert.equal(
        (await call('PUT', `${G_URL}/residents/101`, { name: 'Smith, Joan' })).status,
        200,
      );
      const job = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(job.state, 'done', job.log);
      assert.deepEqual(
        [
          await baseModesOf(store),
          await workingModeOf(store),
          (await archiveModesOf(store)).at(-1),
        ],
        [[10], 10, 10],
      );
      assert.equal((await call('PUT', `${G_URL}/residents/101`, { phone: '5550123' })).status, 200);
      assert.equal(
        await workingPhone101(store),
        'f5550123',
        'a number added next is stored as BCD',
      );
    }),
);

test(
  'area-code mode on dks_data_ip, a base stored before modes were recorded: setting 255 records 255 and keeps unsent changes',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board }) => {
      board.files = syntheticFiles(10, '', '');
      await addGate(store, call, 'dks_data_ip', TWO_FIFTY_FIVE);
      await forgetRecordedModes(store);
      assert.equal(
        (await call('PUT', `${G_URL}/residents/101`, { name: 'Smith, Joan' })).status,
        200,
      );
      const names = Buffer.from(must(board.files['names.bin']));
      names[0x1d] = 9; // the outside line digit, changed at the gate
      board.files = { ...board.files, 'names.bin': names };
      const job = await runJob(call, 'POST', `${G_URL}/pull`, { what: 'residents' });
      assert.equal(job.state, 'done', job.log);
      assert.match(job.log, /1 unsent change kept on top/);
      assert.deepEqual([await baseModesOf(store), await workingModeOf(store)], [[255], 255]);
      assert.equal((await call('GET', `${G_URL}/residents/101`)).body.name, 'Smith, Joan');
    }),
);

test(
  'area-code mode on dks_cellular: a 255-to-10 conversion send the board did not take records 255 and stays unsent; a check that returns the uploaded phone.bin records 10',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board }) => {
      board.files = syntheticFiles(255, '');
      await addGate(store, call, 'dks_cellular', TWO_FIFTY_FIVE);
      assert.equal((await call('PUT', `${G_URL}/prefs`, { gateConfig: TEN })).status, 200);
      assert.deepEqual([await baseModesOf(store), await workingModeOf(store)], [[255], 10]);
      // The board keeps its image.
      board.afterSend = (_uploaded, held) => held;
      const kept = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(kept.state, 'failed');
      assert.match(kept.log, /The gate holds the same data as before/);
      assert.deepEqual(
        [
          await baseModesOf(store),
          await workingModeOf(store),
          (await call('GET', `${G_URL}/send`)).status,
        ],
        [[255], 10, 200],
      );
      // The board takes the phone.bin only: its names.bin still states nothing, and the returned phone.bin is the uploaded one.
      board.afterSend = (uploaded, held) => ({ ...held, 'phone.bin': must(uploaded['phone.bin']) });
      const mixed = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(mixed.state, 'failed');
      assert.equal(dk.namesModeEvidence(must(board.files['names.bin'])), null);
      assert.deepEqual(await baseModesOf(store), [10]);
    }),
);

// names.bin over the non-IP DKS Cloud links (dks_cellular, im_server_modem): a 10-area-code send uploads 63,104 bytes.

// A copy of names.bin with its download stamps (0x15-0x1C) zeroed.
const withoutStamps = (names: Buffer): Buffer => {
  const copy = Buffer.from(names);
  copy.fill(0, 0x15, 0x1d);
  return copy;
};

// The base and the working copy as stored, and whether they are the same bytes.
async function storedCopies(store: dk.Store) {
  const base = must(await dk.readBaseFiles(store, GATE.phoneNumber));
  const work = await dk.readCacheFiles(store, GATE.phoneNumber);
  const same = (['names.bin', 'phone.bin', 'cards.bin'] as const).every((n) =>
    must(work[n]).data.equals(must(base.files[n])),
  );
  return { base, work, same };
}

for (const connType of ['dks_cellular', 'im_server_modem'] as const) {
  test(
    `non-IP send on ${connType}: a pending 255-to-10 conversion (base 255, working copy 64,000 bytes in 10 mode) uploads 63,104 bytes`,
    { timeout: 60000 },
    () =>
      withServer(async ({ store, call, board }) => {
        board.files = syntheticFiles(255);
        await addGate(store, call, connType, TWO_FIFTY_FIVE);
        assert.equal((await call('PUT', `${G_URL}/prefs`, { gateConfig: TEN })).status, 200);
        const pending = await storedCopies(store);
        assert.deepEqual(
          [
            pending.base.mode,
            must(pending.work['names.bin']).mode,
            must(pending.work['names.bin']).data.length,
          ],
          [255, 10, 64000],
        );
        const job = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
        assert.equal(job.state, 'done', job.log);
        assert.doesNotMatch(job.log, /Changes saved while sending/);
        const boardNames = must(board.files['names.bin']);
        const pendingNamesData = must(pending.work['names.bin']).data;
        assert.equal(boardNames.length, dk.NAMES_10_LENGTH, 'the board got 63,104 bytes');
        // The upload carries new download stamps (0x15-0x1C); every other byte is the working copy's.
        const uploaded = dk.namesToWire(boardNames);
        assert.ok(withoutStamps(uploaded).equals(withoutStamps(pendingNamesData)));
        assert.notDeepEqual(
          dk.readDownloadStamps(uploaded),
          dk.readDownloadStamps(pendingNamesData),
        );
        const after = await storedCopies(store);
        assert.deepEqual(
          [
            after.base.mode,
            must(after.base.files['names.bin']).length,
            after.same,
            (await dk.cacheStatus(store, GATE.phoneNumber)).edited,
          ],
          [10, dk.NAMES_10_LENGTH, true, false],
        );
        assert.equal((await call('GET', `${G_URL}/residents/101`)).body.areaCode, '214');
      }),
  );
}

test(
  'non-IP send on dks_cellular: a 64,000-byte base and working copy in 10 mode upload 63,104 bytes and end at 63,104',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board }) => {
      board.files = syntheticFiles(10, '');
      await addGate(store, call, 'dks_cellular', TEN);
      const before = await storedCopies(store);
      assert.deepEqual(
        [before.base.mode, must(before.base.files['names.bin']).length],
        [10, 64000],
      );
      assert.equal(
        (await call('PUT', `${G_URL}/residents/101`, { name: 'Smith, Joan' })).status,
        200,
      );
      const sent = await call('GET', `${G_URL}/send`);
      const blocks = must((sent.body.changedBlocks as Record<string, number[]>)['names.bin']);
      assert.ok(
        blocks.includes(0xc00 / 128) && !blocks.includes(0xf80 / 128),
        `the map compares the two copies cut alike: ${blocks.join(',')}`,
      );
      const job = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(job.state, 'done', job.log);
      assert.doesNotMatch(job.log, /Changes saved while sending/);
      assert.equal(must(board.files['names.bin']).length, dk.NAMES_10_LENGTH);
      const after = await storedCopies(store);
      assert.deepEqual(
        [after.base.mode, must(after.base.files['names.bin']).length, after.same],
        [10, dk.NAMES_10_LENGTH, true],
      );
      assert.equal((await call('GET', `${G_URL}/residents/101`)).body.name, 'Smith, Joan');
    }),
);

test(
  'non-IP send on dks_cellular: the cut follows the recorded mode, so a 255-mode image with a blank pad range uploads 64,000 bytes',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board }) => {
      board.files = syntheticFiles(255, '');
      assert.ok(
        must(board.files['names.bin'])
          .subarray(dk.NAMES_PAD_OFFSET, dk.NAMES_PAD_OFFSET + dk.NAMES_PAD_LENGTH)
          .every((b) => b === 0xff),
      );
      await addGate(store, call, 'dks_cellular', TWO_FIFTY_FIVE);
      assert.equal((await storedCopies(store)).base.mode, 255);
      assert.equal(
        (await call('PUT', `${G_URL}/residents/101`, { name: 'Smith, Joan' })).status,
        200,
      );
      const job = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(job.state, 'done', job.log);
      assert.equal(must(board.files['names.bin']).length, 64000);
      const after = await storedCopies(store);
      assert.deepEqual(
        [after.base.mode, must(after.base.files['names.bin']).length, after.same],
        [255, 64000, true],
      );
    }),
);

test(
  'non-IP send on dks_cellular: a 255-to-10 conversion is sent when the 255 table has a code in slot 224 or higher',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board }) => {
      const files = syntheticFiles(255);
      const slot = 230;
      files['names.bin'].fill(0xff, 0xa41, 0xa43);
      dk.encodeBcd('214', 2).copy(files['names.bin'], 0xa41 + 2 * slot);
      files['phone.bin'][must(dk.findPhoneRecord(files['phone.bin'], '101')) + 2] = slot;
      assert.ok(
        0xa41 + 2 * slot >= dk.NAMES_PAD_OFFSET,
        'the code lies in the range a 63,104-byte image lacks',
      );
      board.files = files;
      await addGate(store, call, 'dks_cellular', TWO_FIFTY_FIVE);
      assert.equal((await call('GET', `${G_URL}/residents/101`)).body.areaCode, '214');
      assert.equal((await call('PUT', `${G_URL}/prefs`, { gateConfig: TEN })).status, 200);
      const job = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(job.state, 'done', job.log);
      const after = await storedCopies(store);
      assert.deepEqual(
        [after.base.mode, must(after.base.files['names.bin']).length, after.same],
        [10, dk.NAMES_10_LENGTH, true],
      );
      assert.equal((await call('GET', `${G_URL}/residents/101`)).body.areaCode, '214');
    }),
);

test(
  'non-IP send on dks_cellular: a 10-mode working copy with data in 0xC00-0xF7F is refused with 409 and nothing is sent',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, soap, board }) => {
      const files = syntheticFiles(10, '');
      files['names.bin'][0xd00] = 0; // past the 255-area-code table, so the image still states no mode
      board.files = files;
      await addGate(store, call, 'dks_cellular', TEN);
      const put = await call('PUT', `${G_URL}/residents/101`, { name: 'Smith, Joan' });
      assert.equal(put.status, 200, JSON.stringify(put.body));
      soap.length = 0;
      const res = await call('POST', `${G_URL}/send`, { confirm: true });
      assert.equal(res.status, 409);
      assert.match(String(res.body.error), /Pull residents first/);
      assert.equal(soap.length, 0);
      assert.equal((await call('GET', `${G_URL}/send`)).status, 409);
    }),
);

test(
  'a gate whose base is 63,104 bytes stores a dks_data_ip pull at 64,000 bytes, as pulled, in mode 10',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board }) => {
      board.files = s3Files();
      await addGate(store, call, 'dks_cellular', TEN);
      assert.equal(
        must((await storedCopies(store)).base.files['names.bin']).length,
        dk.NAMES_10_LENGTH,
      );
      const change = await call('PUT', `${G_URL}/login`, { connType: 'dks_data_ip' });
      assert.equal(change.status, 202);
      await waitFor(
        async () =>
          must(await dk.getGate(store, GATE.phoneNumber)).connType === 'dks_data_ip' &&
          (await call('GET', `${G_URL}/job`)).body.state !== 'running',
      );
      assert.equal(
        (await runJob(call, 'POST', `${G_URL}/pull`, { what: 'residents' })).state,
        'done',
      );
      const after = await storedCopies(store);
      assert.deepEqual([after.base.mode, must(after.base.files['names.bin']).length], [10, 64000]);
      assert.deepEqual(
        [must(after.work['names.bin']).mode, must(after.work['names.bin']).data.length],
        [10, 64000],
      );
      assert.ok(
        must(after.base.files['names.bin']).equals(dk.namesToWire(must(board.files['names.bin']))),
      );
      assert.equal((await call('GET', `${G_URL}/residents/101`)).body.name, 'Smith, J');
    }),
);

test(
  'area-code mode on dks_data_ip: a 255-to-10 conversion uploads 64,000 bytes; a check that differs in a names.bin block and returns the uploaded phone.bin records 10',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board }) => {
      board.files = syntheticFiles(255, '');
      await addGate(store, call, 'dks_data_ip', TWO_FIFTY_FIVE);
      assert.equal((await call('PUT', `${G_URL}/prefs`, { gateConfig: TEN })).status, 200);
      // The board keeps its image: recorded as 255, the conversion stays unsent.
      board.afterSend = (_uploaded, held) => held;
      const kept = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(kept.state, 'failed');
      assert.match(kept.log, /The gate holds the same data as before/);
      assert.deepEqual(
        [
          await baseModesOf(store),
          await workingModeOf(store),
          (await call('GET', `${G_URL}/send`)).status,
        ],
        [[255], 10, 200],
      );
      // The board takes the upload except one names.bin byte.
      board.afterSend = (uploaded) => {
        const names = Buffer.from(must(uploaded['names.bin']));
        names[0x1d] = must(names[0x1d]) ^ 0x01;
        return { ...uploaded, 'names.bin': names };
      };
      const mixed = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(mixed.state, 'failed');
      assert.match(mixed.log, /"names\.bin":\[0\]/);
      assert.equal(must(board.files['names.bin']).length, 64000);
      assert.equal(dk.namesModeEvidence(must(board.files['names.bin'])), null);
      assert.deepEqual(await baseModesOf(store), [10]);
    }),
);

// ---------------------------------------------------------------------------------------------------------------
// Gate login: the board profile, and a change of connection type while a relay hold is recorded

// Download stamps on a DKS Cloud send through the routes, and the notice of a residents pull.
const stampsOfBase = async (store: dk.Store) =>
  dk.readDownloadStamps(must(await dk.readBaseFile(store, GATE.phoneNumber, 'names.bin')));
const lastSend = (soap: { op: string; body: string }[]) =>
  must(soap.filter((s) => s.op === 'SendResidentData').at(-1)).body;
const OUT_OF_BAND_NOTICE = 'This system was programmed from another PC since the last pull.';

test(
  "DKS Cloud send: the base's OldSendStamp goes out, the upload carries new stamps, and the check pull makes them the base",
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, soap, board }) => {
      const files = syntheticFiles();
      files['names.bin'].writeUInt32LE(1700000000, 0x15);
      files['names.bin'].writeUInt32LE(1700000300, 0x19);
      board.files = files;
      await addGate(store, call, 'dks_cellular', TWO_FIFTY_FIVE);
      assert.deepEqual(await stampsOfBase(store), { stamp1: 1700000000, stamp2: 1700000300 });
      const base = must(await dk.readBaseFile(store, GATE.phoneNumber, 'names.bin'));

      assert.equal(
        (await call('PUT', `${G_URL}/residents/101`, { name: 'Smith, Joan' })).status,
        200,
      );
      const before = Math.floor(Date.now() / 1000);
      const job = await runJob(call, 'POST', `${G_URL}/send`, { confirm: true });
      assert.equal(job.state, 'done', job.log);
      const send = lastSend(soap);
      assert.equal(field(send, 'OldSendStamp'), dk.oldSendStamp(base));
      const uploaded = dk.decodeFileText(field(send, 'names_bin'));
      const sentStamps = dk.readDownloadStamps(uploaded);
      assert.ok(
        sentStamps.stamp1 >= before && sentStamps.stamp2 >= before,
        'new stamps in the upload',
      );
      assert.equal(
        dk.decodeFileText(field(send, 'names_map'))[0],
        1,
        'block 0 of the names.bin map is marked',
      );
      // The check pull returns the stamps this send wrote: it verifies, becomes the base, and gives no notice.
      assert.deepEqual(await stampsOfBase(store), sentStamps);
      assert.ok(!job.log.includes(OUT_OF_BAND_NOTICE));
      assert.equal((await dk.cacheStatus(store, GATE.phoneNumber)).edited, false);

      // The next send sends the stamps of that base. forceOverwrite has no effect on DKS Cloud and is recorded.
      assert.equal(
        (await call('PUT', `${G_URL}/residents/101`, { name: 'Smith, Jo' })).status,
        200,
      );
      const forced = await runJob(call, 'POST', `${G_URL}/send`, {
        confirm: true,
        forceOverwrite: true,
      });
      assert.equal(forced.state, 'done', forced.log);
      assert.equal(
        field(lastSend(soap), 'OldSendStamp'),
        ((BigInt(sentStamps.stamp2) << 32n) | BigInt(sentStamps.stamp1)).toString(),
      );
      const history = await dk.listHistory(store, GATE.phoneNumber);
      const overwrite = history.find(
        (e) => e.action === 'send' && /^Overwrite chosen: no effect/.test(e.summary),
      );
      assert.ok(overwrite);
      assert.ok(!overwrite.summary.includes('does not check'), overwrite.summary);
      assert.equal(
        (await call('POST', `${G_URL}/send`, { confirm: true, forceOverwrite: 'yes' })).status,
        400,
      );
    }),
);

// Runs `during` while POST G/send waits after it loaded the files to send, then returns the send's reply.
async function sendHeldAfterLoad(
  store: dk.Store,
  call: (m: string, u: string, b?: Record<string, unknown>) => Promise<Reply>,
  during: () => Promise<void>,
  point: 'after' | 'inside' = 'after',
) {
  const held = holdAfterLoads(store, 1, point);
  try {
    const sending = call('POST', `${G_URL}/send`, { confirm: true });
    await held.atQuery;
    await during();
    held.release();
    return await sending;
  } finally {
    held.release();
    held.restore();
  }
}

const SEND_STARTING_TEXT = 'A send to this gate is starting. Try again in a moment.';

test(
  'DKS Cloud send: the send claims the gate before it is prepared, so a residents pull is refused meanwhile and OldSendStamp is that of its snapshot',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, soap, board }) => {
      const files = syntheticFiles();
      files['names.bin'].writeUInt32LE(1700000000, 0x15);
      files['names.bin'].writeUInt32LE(1700000300, 0x19);
      board.files = files;
      await addGate(store, call, 'dks_cellular', TWO_FIFTY_FIVE);
      const base = Buffer.from(must(await dk.readBaseFile(store, GATE.phoneNumber, 'names.bin')));
      // An unsent change here: 101's phone number.
      assert.equal((await call('PUT', `${G_URL}/residents/101`, { phone: '5550199' })).status, 200);

      soap.length = 0;
      const send = await sendHeldAfterLoad(
        store,
        call,
        async () => {
          const pull = await call('POST', `${G_URL}/pull`, { what: 'residents' });
          assert.deepEqual([pull.status, pull.body.error], [409, SEND_STARTING_TEXT]);
          assert.ok(
            must(await dk.readBaseFile(store, GATE.phoneNumber, 'names.bin')).equals(base),
            'the base is untouched',
          );
        },
        'inside',
      );
      assert.equal(send.status, 202, JSON.stringify(send.body));
      const job = await waitFor(async () => {
        const res = await call('GET', `${G_URL}/job`);
        return ['done', 'failed'].includes(String(res.body.state)) && res.body;
      });
      assert.equal(job.state, 'done', JSON.stringify(job.log));
      assert.equal(field(lastSend(soap), 'OldSendStamp'), dk.oldSendStamp(base));
      assert.equal(
        dk
          .residentRows(dk.toBoardBuffers(board.files, 255))
          .rows.find((row) => row.directoryCode === '101')?.phone,
        '555-0199',
        'the board holds the send',
      );
    }),
);

test(
  'DKS Cloud send: the resident counts of the session are those of the uploaded files when a resident is added after the send is prepared',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, soap, board }) => {
      await addGate(store, call, 'dks_cellular', TWO_FIFTY_FIVE);
      const adapter = dk.getFamilyAdapter('series30');
      const workingCounts = async () => {
        const work = await dk.readCacheFiles(store, GATE.phoneNumber);
        return adapter.directory.soapResidentCounts?.(
          dk.extractFiles(adapter, work, 'data'),
          dk.extractMode(adapter, work, 'data'),
        );
      };
      assert.equal(
        (await call('PUT', `${G_URL}/residents/101`, { name: 'Smith, Joan' })).status,
        200,
      );
      const snapshotCounts = await workingCounts();

      soap.length = 0;
      const send = await sendHeldAfterLoad(store, call, async () => {
        assert.equal(
          (
            await call('POST', `${G_URL}/residents`, {
              directoryCode: '102',
              name: 'Added, A',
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
      });
      assert.equal(send.status, 202, JSON.stringify(send.body));
      const job = await waitFor(async () => {
        const res = await call('GET', `${G_URL}/job`);
        return ['done', 'failed'].includes(String(res.body.state)) && res.body;
      });
      assert.equal(job.state, 'done', JSON.stringify(job.log));
      const sessionCounts = soap
        .filter((s) => s.op === 'StartSessionSeries30')
        .map((s) =>
          must(/\{(-?\d+),(-?\d+)\}$/.exec(field(s.body, 'UserID')))
            .slice(1)
            .map(Number),
        )
        .filter(([a, b]) => a !== undefined && b !== undefined && a >= 0 && b >= 0);
      const uploaded = lastSend(soap);
      const uploadedFiles = {
        'names.bin': dk.decodeFileText(field(uploaded, 'names_bin')),
        'phone.bin': dk.decodeFileText(field(uploaded, 'phone_bin')),
        'cards.bin': dk.decodeFileText(field(uploaded, 'cards_bin')),
      };
      assert.deepEqual(sessionCounts, [adapter.directory.soapResidentCounts?.(uploadedFiles, 255)]);
      assert.deepEqual(sessionCounts, [snapshotCounts]);
      // The added resident was not uploaded and stays an unsent change.
      assert.notDeepEqual(await workingCounts(), snapshotCounts);
      assert.equal((await call('GET', `${G_URL}/residents/102`)).status, 200);
      assert.equal(
        dk
          .residentRows(dk.toBoardBuffers(board.files, 255))
          .rows.some((row) => row.directoryCode === '102'),
        false,
      );
      assert.equal((await dk.cacheStatus(store, GATE.phoneNumber)).edited, true);
    }),
);

test(
  'residents pull: a base replaced with other download stamps gives one notice in the job log and History; the same stamps give none',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, board }) => {
      await addGate(store, call, 'dks_cellular', TWO_FIFTY_FIVE);
      const notices = async () =>
        (await dk.listHistory(store, GATE.phoneNumber)).filter(
          (e) => e.summary === OUT_OF_BAND_NOTICE,
        ).length;
      const same = await runJob(call, 'POST', `${G_URL}/pull`, { what: 'residents' });
      assert.equal(same.state, 'done', same.log);
      assert.ok(!same.log.includes(OUT_OF_BAND_NOTICE));
      assert.equal(await notices(), 0);

      const elsewhere = {
        ...board.files,
        'names.bin': Buffer.from(must(board.files['names.bin'])),
      };
      elsewhere['names.bin'].writeUInt32LE(1700000000, 0x15);
      elsewhere['names.bin'].writeUInt32LE(1700000300, 0x19);
      board.files = elsewhere;
      const changed = await runJob(call, 'POST', `${G_URL}/pull`, { what: 'residents' });
      assert.equal(changed.state, 'done', changed.log);
      assert.equal(changed.log.split('\n').filter((l) => l.endsWith(OUT_OF_BAND_NOTICE)).length, 1);
      assert.equal(await notices(), 1);
      assert.deepEqual(
        await stampsOfBase(store),
        { stamp1: 1700000000, stamp2: 1700000300 },
        'the pull becomes the base as before',
      );

      const again = await runJob(call, 'POST', `${G_URL}/pull`, { what: 'residents' });
      assert.ok(!again.log.includes(OUT_OF_BAND_NOTICE));
      assert.equal(await notices(), 1);
    }),
);

type QueryFn = (sql: string, params?: unknown[]) => Promise<unknown>;
const dbOf = (store: dk.Store) => (store as unknown as { db: { query: QueryFn } }).db;
const holdsOf = async (store: dk.Store) =>
  (await dk.listRelayHolds(store, GATE.phoneNumber)).map((h) => [
    h.relay,
    h.releaseAt === null ? 'untimed' : 'timed',
    h.setBy,
  ]);
const loginEventsOf = async (store: dk.Store) =>
  (await dk.listHistory(store, GATE.phoneNumber)).filter((e) => e.action === 'login').length;
const NO_LIVE_RELAYS = (label: string) =>
  `${label} has no live relay control for this gate, so the app could not release a relay after the change. `;
const RELEASE_FIRST =
  'Release it first. If it is not held any more, remove the record in Gate login.';

test(
  'Gate login: a change to a connection type without live relays is refused while a relay hold is recorded',
  { timeout: 120000 },
  () =>
    withServer(async ({ store, call, soap }) => {
      await addGate(store, call, 'dks_data_ip', TWO_FIFTY_FIVE);
      const phone = GATE.phoneNumber;
      const modem = NO_LIVE_RELAYS('IM Server Modem');
      const refused = async (body: Record<string, unknown>, error: string) => {
        soap.length = 0;
        const [gate, events, job] = [
          await dk.getGate(store, phone),
          await loginEventsOf(store),
          (await call('GET', `${G_URL}/job`)).body,
        ];
        const res = await call('PUT', `${G_URL}/login`, body);
        assert.deepEqual([res.status, res.body.error], [409, error], JSON.stringify(body));
        assert.deepEqual(await dk.getGate(store, phone), gate, 'nothing saved');
        assert.equal(await loginEventsOf(store), events, 'no History event');
        assert.deepEqual((await call('GET', `${G_URL}/job`)).body, job, 'no job started');
        assert.equal(soap.length, 0, 'DKS Cloud was not called');
      };
      const clear = () => dk.run(store, 'DELETE FROM relay_timers WHERE phone = $1', [phone]);

      // Each kind of row refuses the change: timed, untimed, seen at the gate, and a timer that failed 10 times.
      for (const [releaseAt, setBy] of [
        [new Date(Date.now() + 60_000), 'admin'],
        [null, 'admin'],
        [null, dk.RELAY_HOLD_SEEN_ON_BOARD],
      ] as const) {
        await dk.recordRelayHold(store, phone, 1, releaseAt, setBy);
        const seen = setBy === 'admin' ? 'set by admin' : 'seen held at the gate';
        await refused(
          { connType: 'im_server_modem' },
          `${modem}Relay 1 is recorded as held open (${seen}). ${RELEASE_FIRST}`,
        );
        await clear();
      }
      await dk.recordRelayHold(store, phone, 3, new Date(Date.now() - 1000), 'admin');
      await dk.run(store, 'UPDATE relay_timers SET attempts = 10 WHERE phone = $1', [phone]);
      await refused(
        { connType: 'im_server_modem' },
        `${modem}Relay 3 is recorded as held open (set by admin). ${RELEASE_FIRST}`,
      );
      await clear();
      // Two rows give one message.
      await dk.recordRelayHold(store, phone, 1, new Date(Date.now() + 60_000), 'admin');
      await dk.recordRelayHold(store, phone, 2, null, dk.RELAY_HOLD_SEEN_ON_BOARD);
      const both = `${modem}Relay 1 is recorded as held open (set by admin). Relay 2 is recorded as held open (seen held at the gate). ${RELEASE_FIRST}`;
      await refused({ connType: 'im_server_modem' }, both);
      // A request that changes the type and the profile saves neither part, whichever guard refuses it (the profile's first).
      await refused({ connType: 'im_server_modem', boardModel: '1835' }, both);
      await refused(
        { connType: 'im_server_modem', boardModel: '1833', boardRevision: 'X' },
        `Relay 1 is recorded as held open (set by admin). Relay 2 is recorded as held open (seen held at the gate). ${RELEASE_FIRST}`,
      );

      // With the rows present, a change that keeps the type or goes to a type with live relays is accepted; no row changes.
      const rows = await dk.listRelayHolds(store, phone);
      assert.equal(
        (await runJob(call, 'PUT', `${G_URL}/login`, { masterCode: '5678' })).state,
        'done',
      );
      assert.equal(
        (await runJob(call, 'PUT', `${G_URL}/login`, { dksPhone: '5550188' })).state,
        'done',
      );
      const dksLogin = await call('PUT', `${G_URL}/login`, {
        dksUser: 'otheruser',
        dksPassword: 'other-secret',
      });
      assert.deepEqual([dksLogin.status, dksLogin.body.changed], [200, true]);
      assert.equal(
        (await runJob(call, 'PUT', `${G_URL}/login`, { connType: 'dks_cellular' })).state,
        'done',
      );
      assert.deepEqual(
        [must(await dk.getGate(store, phone)).connType, await dk.listRelayHolds(store, phone)],
        ['dks_cellular', rows],
      );

      // After a release the change is accepted.
      const released = await call('PUT', `${G_URL}/relays`, { 1: false, 2: false });
      assert.equal(released.status, 200, JSON.stringify(released.body));
      assert.deepEqual(await holdsOf(store), []);
      assert.equal(
        (await runJob(call, 'PUT', `${G_URL}/login`, { connType: 'im_server_modem' })).state,
        'done',
      );
      // Between two types without live relays it is refused too, and accepted after "Remove record".
      await dk.recordRelayHold(store, phone, 2, null, dk.RELAY_HOLD_SEEN_ON_BOARD);
      await refused(
        { connType: 'local_serial' },
        `${NO_LIVE_RELAYS(dk.CONN_TYPE_META.local_serial.label)}Relay 2 is recorded as held open (seen held at the gate). ${RELEASE_FIRST}`,
      );
      assert.equal((await call('DELETE', `${G_URL}/relays/2/hold-record`)).status, 200);
      const local = await call('PUT', `${G_URL}/login`, { connType: 'local_serial' });
      assert.deepEqual([local.status, local.body.connType], [200, 'local_serial']);
    }),
);

test(
  "Gate login: the check job refuses a row written after the route's guard; a row written while it saves loses its timer",
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, soap }) => {
      await addGate(store, call, 'dks_data_ip', TWO_FIFTY_FIVE);
      const phone = GATE.phoneNumber;
      const db = dbOf(store);
      const query = db.query;
      const withQuery = async <T>(
        hook: (sql: string) => Promise<void>,
        fn: () => Promise<T>,
      ): Promise<T> => {
        db.query = async (sql, params) => {
          await hook(sql);
          return query.call(db, sql, params);
        };
        try {
          return await fn();
        } finally {
          db.query = query;
        }
      };

      // The route's guard commits inside its transaction with no row; one is written immediately after
      // COMMIT (before startLoginCheck.prepare reads relay_timers), refusing before any board call.
      soap.length = 0;
      const origConnect = store.pool.connect.bind(store.pool);
      let injectedHold = false;
      store.pool.connect = ((...connectArgs: unknown[]) => {
        if (connectArgs.length > 0) {
          return (origConnect as (...a: unknown[]) => unknown)(...connectArgs);
        }
        return origConnect().then((client) => {
          const origClientQuery = client.query.bind(client);
          let sawGateLock = false;
          client.query = (async (...args: unknown[]) => {
            const text = typeof args[0] === 'string' ? args[0] : '';
            if (
              !injectedHold &&
              /^SELECT 1 AS x FROM managed_gates WHERE phone = \$1 FOR UPDATE$/.test(text.trim())
            ) {
              sawGateLock = true;
            }
            const res: unknown = await (origClientQuery as (...a: unknown[]) => Promise<unknown>)(
              ...args,
            );
            if (!injectedHold && sawGateLock && /^COMMIT$/i.test(text.trim())) {
              injectedHold = true;
              await dk.recordRelayHold(store, phone, 1, null, 'admin');
            }
            return res;
          }) as typeof client.query;
          return client;
        });
      }) as typeof store.pool.connect;
      let recheck;
      try {
        recheck = await runJob(call, 'PUT', `${G_URL}/login`, { connType: 'im_server_modem' });
      } finally {
        store.pool.connect = origConnect;
      }
      assert.equal(injectedHold, true, 'expected relay hold injection after PUT /login commit');
      assert.equal(recheck.state, 'failed');
      const job = (await call('GET', `${G_URL}/job`)).body;
      assert.equal(
        job.error,
        `${NO_LIVE_RELAYS('IM Server Modem')}Relay 1 is recorded as held open (set by admin). ${RELEASE_FIRST}`,
      );
      assert.equal(soap.filter((s) => /^StartSession/.test(s.op)).length, 0, 'no board contact');
      assert.equal(must(await dk.getGate(store, phone)).connType, 'dks_data_ip');
      assert.equal(await loginEventsOf(store), 0);

      // Fallback: a timed row written while the check job saves the new type is kept, untimed.
      await dk.run(store, 'DELETE FROM relay_timers WHERE phone = $1', [phone]);
      let written = false;
      const saved = await withQuery(
        async (sql) => {
          if (written || !/^UPDATE relay_timers SET release_at = NULL/.test(sql)) return;
          written = true;
          await dk.recordRelayHold(store, phone, 2, new Date(Date.now() + 60_000), 'admin');
        },
        () => runJob(call, 'PUT', `${G_URL}/login`, { connType: 'im_server_modem' }),
      );
      assert.equal(saved.state, 'done', saved.log);
      assert.equal(must(await dk.getGate(store, phone)).connType, 'im_server_modem');
      assert.deepEqual(await holdsOf(store), [[2, 'untimed', 'admin']]);
    }),
);

test(
  'Gate login: the board profile is saved with the request, its refusals save nothing, and the baud rate follows it',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, soap }) => {
      await addGate(store, call, 'dks_data_ip', TWO_FIFTY_FIVE);
      const phone = GATE.phoneNumber;
      const profile = async () => {
        const g = must(await dk.getGate(store, phone));
        return [g.boardModel, g.boardRevision, g.memPlus];
      };

      // A profile-only save answers changed: true; a blank string clears an input as null does.
      const saved = await call('PUT', `${G_URL}/login`, { boardModel: '1833' });
      assert.deepEqual(
        [saved.status, saved.body.changed, saved.body.boardModel, saved.body.boardRevision],
        [200, true, '1833', null],
      );
      assert.equal((await call('GET', `${G_URL}/login`)).body.boardModel, '1833');
      assert.equal((await call('PUT', `${G_URL}/login`, { boardModel: '' })).status, 200);
      assert.deepEqual(await profile(), [null, null, null]);

      // Each refusal saves no profile: the body's 400s, and the guard's 409.
      for (const body of [
        { boardModel: '1833', connType: 'bogus' },
        { boardModel: '1803PC' },
        { boardModel: '1833', memPlus: 'Y' },
        { boardRevision: 'X' },
        { boardModel: '1833', boardRevision: 'XY' },
        { boardModel: '1833', masterCode: '12' },
      ]) {
        assert.equal((await call('PUT', `${G_URL}/login`, body)).status, 400, JSON.stringify(body));
      }
      await dk.recordRelayHold(store, phone, 1, null, 'admin');
      assert.equal(
        (await call('PUT', `${G_URL}/login`, { boardModel: '1833', boardRevision: 'X' })).status,
        409,
      );
      await dk.run(store, 'DELETE FROM relay_timers WHERE phone = $1', [phone]);
      assert.deepEqual(await profile(), [null, null, null]);

      // The check job's session request carries the new profile.
      soap.length = 0;
      assert.equal(
        (await runJob(call, 'PUT', `${G_URL}/login`, { masterCode: '5678', boardModel: '1834' }))
          .state,
        'done',
      );
      assert.equal(
        field(must(soap.find((s) => s.op === 'StartSessionSeries30')).body, 'ModelNumber'),
        '1834',
      );
      assert.deepEqual(await profile(), ['1834', null, null]);

      // Baud: a switch to Local RS-232 with none stored takes the highest rate the profile leaves (19200 needs Rev M on an 1833).
      const local = await call('PUT', `${G_URL}/login`, {
        connType: 'local_serial',
        boardModel: '1833',
        boardRevision: 'K',
      });
      assert.deepEqual(
        [local.status, local.body.serialBaud, local.body.boardRevision],
        [200, 9600, 'K'],
      );
      const removed =
        "19200 baud needs board revision M or later, and this gate's board revision is set to K. If that is wrong, change it in Gate login.";
      for (const [method, url] of [
        ['PUT', `${G_URL}/login`],
        ['POST', `${G_URL}/login/local-serial`],
      ] as const) {
        const res = await call(method, url, { serialBaud: 19200 });
        assert.deepEqual([res.status, res.body.error], [409, removed], url);
      }
      assert.equal(must(await dk.getGate(store, phone)).serialBaud, 9600);
      // A revision and a rate in one request: accepted both ways.
      const up = await call('PUT', `${G_URL}/login`, { boardRevision: 'M', serialBaud: 19200 });
      assert.deepEqual([up.status, up.body.serialBaud, up.body.boardRevision], [200, 19200, 'M']);
      const down = await call('PUT', `${G_URL}/login`, { boardRevision: 'K', serialBaud: 9600 });
      assert.deepEqual(
        [down.status, down.body.serialBaud, down.body.boardRevision],
        [200, 9600, 'K'],
      );
      assert.equal((await call('POST', `${G_URL}/login/local-serial`, {})).status, 200);
    }),
);

test(
  'GET /api/gate-capabilities answers for a family, a connection type and a profile; Add Gate stores the profile and refuses a rate it removed',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, soap }) => {
      const caps = (gate: Parameters<typeof dk.capabilitiesFor>[0]) =>
        dk.capabilitiesFor(gate, { enable1812Writes: false });
      const ask = (query: string) => call('GET', `/api/gate-capabilities${query}`);

      // Omitted or empty systemFamily is rejected with 400 (fail-closed).
      for (const query of ['', '?systemFamily=']) {
        assert.equal((await ask(query)).status, 400, query);
      }
      // Without connType the reply is for the family's first allowed type; firmwareRange is the family's.
      for (const [query, systemFamily, connType, firmwareRange] of [
        ['?systemFamily=series30', 'series30', 'dks_cellular', [0x1f, 0x32]],
        ['?systemFamily=series4e', 'series4e', 'im_server_modem', [0x15, 0x1e]],
        ['?systemFamily=series1812', 'series1812', 'dks_cellular', null],
        ['?systemFamily=series4e&connType=rs232', 'series4e', 'rs232', [0x15, 0x1e]],
      ] as const) {
        const res = await ask(query);
        assert.deepEqual(
          [res.status, res.body],
          [200, { capabilities: caps({ connType, systemFamily }), firmwareRange }],
          query,
        );
      }
      // The profile inputs are read as on Add Gate (trimmed, upper-cased).
      const profiled = await ask(
        '?systemFamily=series30&connType=rs232&boardModel=1833&boardRevision=k',
      );
      const profiledCaps = profiled.body.capabilities as dk.GateCapabilities;
      assert.deepEqual(
        profiledCaps,
        caps({
          connType: 'rs232',
          systemFamily: 'series30',
          boardModel: '1833',
          boardRevision: 'K',
        }),
      );
      assert.deepEqual([profiledCaps.serialBauds, profiledCaps.liveRelays], [[9600], false]);
      const memPlusOff = await ask('?systemFamily=series4e&boardModel=1815&memPlus=n');
      assert.deepEqual(
        memPlusOff.body.capabilities,
        caps({
          connType: 'im_server_modem',
          systemFamily: 'series4e',
          boardModel: '1815',
          memPlus: 'N',
        }),
      );
      // A type the family does not allow, a bad input and a revision without a model are 400.
      for (const query of [
        '?systemFamily=series4e&connType=dks_data_ip',
        '?connType=bogus',
        '?systemFamily=series99',
        '?boardModel=1803PC',
        '?boardRevision=X',
        '?boardModel=1833&boardRevision=XY',
        '?memPlus=Y',
        '?systemFamily=series1812&boardModel=1833',
      ]) {
        assert.equal((await ask(query)).status, 400, query);
      }

      // The session lists the models per family and the revision letters.
      const session = (await call('GET', '/api/session')).body;
      assert.deepEqual(session.boardModels, [
        ...['1833', '1834', '1835', '1837', '1838'].map((model) => ({
          model,
          systemFamily: 'series30',
        })),
        ...['1803PC', '1815', '1817', '1818'].map((model) => ({ model, systemFamily: 'series4e' })),
      ]);
      assert.deepEqual(session.boardRevisions, [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ']);

      // Both Add Gate routes refuse a baud rate the profile removed, before anything is staged.
      const removed =
        "19200 baud needs board revision M or later, and this gate's board revision is set to K. If that is wrong, change it in Gate login.";
      const slow = {
        masterCode: '1234',
        systemFamily: 'series30',
        gateConfig: {},
        boardModel: '1833',
        boardRevision: 'K',
        serialBaud: 19200,
      };
      for (const [url, body] of [
        ['/api/gates', { ...slow, connType: 'rs232', serialDevice: '/dev/ttyUSB0' }],
        [
          '/api/gates/local-serial',
          { ...slow, initialImageB64: dk.packFullHttpBin(syntheticFiles()).toString('base64') },
        ],
      ] as const) {
        const res = await call('POST', url, body);
        assert.deepEqual([res.status, res.body.error], [400, removed], url);
      }
      assert.equal((await dk.all(store, 'SELECT phone FROM managed_gates')).length, 0);

      // An added gate keeps its profile: the add's session request, GateInfo and GateLoginInfo carry it.
      assert.equal(
        (
          await call('POST', '/api/gates', {
            ...GATE,
            connType: 'dks_data_ip',
            boardModel: '1834',
            boardRevision: 'z',
            gateConfig: TWO_FIFTY_FIVE,
          })
        ).status,
        202,
      );
      await waitFor(
        async () =>
          (
            await dk.one<{ verified: boolean }>(
              store,
              'SELECT verified FROM managed_gates WHERE phone = $1',
              [GATE.phoneNumber],
            )
          )?.verified,
      );
      assert.equal(
        field(must(soap.find((s) => s.op === 'StartSessionSeries30')).body, 'ModelNumber'),
        '1834',
      );
      const want = caps({
        connType: 'dks_data_ip',
        systemFamily: 'series30',
        boardModel: '1834',
        boardRevision: 'Z',
      });
      const listed = (await call('GET', '/api/gates')).body.gates as Record<string, unknown>[];
      for (const info of [
        must(listed.find((g) => g.phoneNumber === GATE.phoneNumber)),
        (await call('GET', G_URL)).body,
      ]) {
        assert.deepEqual(
          [info.boardModel, info.boardRevision, info.memPlus, info.capabilities],
          ['1834', 'Z', null, want],
        );
      }
      const login = (await call('GET', `${G_URL}/login`)).body;
      assert.deepEqual(
        [login.boardModel, login.boardRevision, login.memPlus, login.firmwareRange],
        ['1834', 'Z', null, [0x1f, 0x32]],
      );
      // firmwareRange on Gate login is the family's, as on the capabilities reply.
      await dk.registerGate(
        store,
        { ...GATE, phoneNumber: '5550102', systemFamily: 'series4e', connType: 'im_server_modem' },
        'admin',
      );
      await dk.registerGate(
        store,
        { ...GATE, phoneNumber: '5550103', systemFamily: 'series1812' },
        'admin',
      );
      assert.deepEqual(
        (await call('GET', '/api/gates/5550102/login')).body.firmwareRange,
        [0x15, 0x1e],
      );
      assert.equal((await call('GET', '/api/gates/5550103/login')).body.firmwareRange, null);
    }),
);

test(
  'serial_bridge: Add Gate preserves buzzEnabled and portal settings (SB-2)',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const devId = '0123456789abcdef';
      const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const phone = '9000000055';
      await dk.registerGate(
        store,
        {
          phoneNumber: phone,
          systemFamily: 'series30',
          masterCode: '1234',
          dksUser: '',
          dksPassword: '',
          connType: 'serial_bridge',
          bridgeDevice: devId,
        },
        'admin',
        {
          id: devId,
          spkiBase64: (publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString(
            'base64',
          ),
          name: 'Test Bridge',
        },
      );
      await call('PUT', `/api/gates/${phone}/portal/settings`, { buzzEnabled: true });
      const me = await call('GET', `/api/portal/gates/${phone}/me`);
      assert.equal(me.status, 200);
      assert.equal((me.body.portal as Record<string, unknown>).buzzEnabled, true);
      const gate = me.body.gate as Record<string, unknown>;
      assert.equal(gate.connType, 'serial_bridge');
      assert.equal((gate.capabilities as Record<string, unknown>).liveRelays, true);
    }),
);

test(
  'serial_bridge: a bridge stays owned by its gate across connection-type switches and is refused by other gates',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'admin',
      password: PW,
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    const claim = (id: string, name: string) => ({
      id,
      spkiBase64: (
        crypto
          .generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
          .publicKey.export({ type: 'spki', format: 'der' }) as Buffer
      ).toString('base64'),
      name,
    });
    const idA = '0123456789abcdef';
    const idB = 'fedcba9876543210';
    const gateA = await dk.registerGate(
      store,
      { ...GATE, phoneNumber: '5550100', connType: 'serial_bridge', bridgeDevice: idA },
      'admin',
      claim(idA, 'A'),
    );
    await dk.registerGate(
      store,
      { ...GATE, phoneNumber: '5550101', connType: 'serial_bridge', bridgeDevice: idB },
      'admin',
      claim(idB, 'B'),
    );
    assert.equal(gateA.bridgeDevice, idA);
    // A serial_bridge gate cannot be created without claiming its bridge.
    await assert.rejects(
      dk.registerGate(
        store,
        { ...GATE, phoneNumber: '5550102', connType: 'serial_bridge', bridgeDevice: idA },
        'admin',
      ),
      (err: Error & { status?: number }) => err.status === 400,
    );
    assert.deepEqual(
      (await dk.listGateBridgeDevices(store, '5550100')).map((b) => [b.id, b.gate_phone]),
      [[idA, '5550100']],
    );

    // Gate A cannot pick Gate B's bridge.
    await assert.rejects(
      dk.updateGateLogin(store, '5550100', { bridgeDevice: idB }),
      (err: Error & { status?: number }) => err.status === 409,
    );

    // Away from serial_bridge: the active pointer clears, ownership stays.
    const away = await dk.updateGateLogin(store, '5550100', {
      connType: 'dks_cellular',
      dksUser: 'dksuser',
      dksPassword: 'dks-secret',
    });
    assert.equal(away.bridgeDevice, undefined);
    assert.equal(must(await dk.getBridgeDevice(store, idA)).gate_phone, '5550100');
    assert.equal(
      await dk.one(store, 'SELECT 1 AS x FROM managed_gates WHERE bridge_device = $1', [idA]),
      undefined,
    );

    // Back to serial_bridge without naming a bridge: the gate's only bridge is auto-selected.
    const back = await dk.updateGateLogin(store, '5550100', { connType: 'serial_bridge' });
    assert.equal(back.bridgeDevice, idA);
    assert.equal(must(await dk.getBridgeDevice(store, idA)).gate_phone, '5550100');

    // A revoked bridge cannot be chosen; forgetting the active one is refused, a revoked one is deleted.
    await dk.revokeBridgeDevice(store, idA, 'admin');
    assert.equal((await dk.bridgeChoiceRefusal(store, idA, { phone: '5550100' }))?.status, 400);
    assert.deepEqual(
      await dk.bridgeChoiceRefusal(store, idA, { phone: '5550100', bridgeEnabled: false }),
      { status: 403, error: dk.BRIDGES_OFF, code: 'BRIDGES_OFF' },
    );
    assert.equal(await dk.forgetBridgeDevice(store, idA, '5550101'), false);
    assert.equal(await dk.forgetBridgeDevice(store, idA, '5550100'), true);
    assert.equal(must(await dk.getGate(store, '5550100')).bridgeDevice, undefined);
  }),
);
