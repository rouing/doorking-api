// Unit tests for DoorKing 1812 DKS Cloud SOAP methods, session builders, pull/push, and live relays.
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import test from 'node:test';
import {
  ALLOW_TT_OFFSET,
  blankData1812,
  DATA1812_FILE,
  DATA1812_SIZE,
  EMAIL_DSBL_OFFSET,
  EMAIL_SMTP_OFFSET,
  EMAIL_TEXT_SIZE,
  writeAscii1812,
} from '../src/board-1812.ts';
import { DksCloudClient } from '../src/dks-cloud.ts';
import { createGateTransport } from '../src/transports/index.ts';
import type { SessionParams } from '../src/gate-pull.ts';
import { must } from './helpers/assert.ts';
import {
  build1812ModelNumber,
  buildSession1812Request,
  buildSetRelays1812Settings,
  checkRelays1812,
  controlRelays1812,
  formatCtime,
  parseRelayStatus1812,
  pullFromGate1812,
  pushToGate1812,
} from '../src/gate-pull.ts';

interface SoapCall {
  op: string;
  body: string;
}

const soapElements = (body: string, op: string): string[] => {
  const inner = new RegExp(`<${op}\\b[^>]*>([\\s\\S]*?)</${op}>`).exec(body)?.[1] ?? '';
  return [...inner.matchAll(/<([A-Za-z0-9_]+)>/g)].map((match) => must(match[1]));
};

const soapField = (body: string, name: string): string | undefined =>
  new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body)?.[1];

const soapResult = (op: string, value: string): [number, string] => [
  200,
  `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${op}Response xmlns="http://offbyone.org/DkRemoteModemWebService"><${op}Result>${value}</${op}Result></${op}Response></soap:Body></soap:Envelope>`,
];

async function withSoapServer(
  handler: (op: string, body: string, calls: SoapCall[]) => [number, string],
  fn: (url: string, calls: SoapCall[]) => Promise<void>,
): Promise<void> {
  const calls: SoapCall[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const action = String(req.headers.soapaction ?? '');
      const op = /\/([^/"]+)"?$/.exec(action)?.[1] ?? '';
      const body = Buffer.concat(chunks).toString('utf8');
      calls.push({ op, body });
      const [status, xml] = handler(op, body, calls);
      res.writeHead(status, { 'Content-Type': 'text/xml; charset=utf-8' });
      res.end(xml);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as net.AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}/DkWebService.asmx`, calls);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('formatCtime formats local time like C ctime without a trailing newline', () => {
  const singleDigit = new Date(2026, 11, 5, 12, 34, 56);
  assert.equal(formatCtime(singleDigit), 'Sat Dec  5 12:34:56 2026');
  assert.ok(!formatCtime(singleDigit).includes('\n'));

  const doubleDigit = new Date(2026, 11, 19, 1, 2, 3);
  assert.equal(formatCtime(doubleDigit), 'Sat Dec 19 01:02:03 2026');
});

test('build1812ModelNumber returns 012AA000 on Receive and full [5..7] matrix on Send', () => {
  assert.equal(
    build1812ModelNumber({ dns2: 'nodot', smtp: '192.168.1.5', emailDsbl: '1', allowTT: 0 }),
    '012AA000',
  );
  assert.equal(
    build1812ModelNumber(
      { dns2: 'nodot', smtp: '192.168.1.5', emailDsbl: '1', allowTT: 0 },
      { send: false },
    ),
    '012AA000',
  );

  // Default send flags: [5]=0, [6]=0, [7]=1 (setClock default true)
  assert.equal(build1812ModelNumber({}, { send: true }), '012AA001');
  assert.equal(build1812ModelNumber({ setClock: false }, { send: true }), '012AA000');

  // [5] DNS2 flag: non-empty, no dot, EmailDsbl !== '0'
  assert.equal(
    build1812ModelNumber({ dns2: 'intranet', emailDsbl: '1' }, { send: true }),
    '012AA101',
  );
  assert.equal(
    build1812ModelNumber({ dns2: '8.8.4.4', emailDsbl: '1' }, { send: true }),
    '012AA001',
  );
  assert.equal(
    build1812ModelNumber({ dns2: 'intranet', emailDsbl: '0' }, { send: true }),
    '012AA001',
  );

  // [6] SMTP 192.168. flag: non-empty, contains '192.168.', EmailDsbl !== '0'
  assert.equal(
    build1812ModelNumber({ smtp: '192.168.10.2', emailDsbl: '1' }, { send: true }),
    '012AA011',
  );
  assert.equal(
    build1812ModelNumber({ smtp: 'mail.example.invalid', emailDsbl: '1' }, { send: true }),
    '012AA001',
  );
  assert.equal(
    build1812ModelNumber({ smtp: '192.168.10.2', emailDsbl: '0' }, { send: true }),
    '012AA001',
  );

  // [6] Speaker OFF (AllowTT === 0): '0' -> '2', '1' -> '3'
  assert.equal(build1812ModelNumber({ allowTT: 0 }, { send: true }), '012AA021');
  assert.equal(
    build1812ModelNumber({ smtp: '192.168.10.2', emailDsbl: '1', allowTT: 0 }, { send: true }),
    '012AA031',
  );
  assert.equal(
    build1812ModelNumber(
      { dns2: 'nodot', smtp: '192.168.0.1', emailDsbl: '1', allowTT: 0, setClock: false },
      { send: true },
    ),
    '012AA130',
  );

  // From raw 6,144-byte data1812.bin image (binary rule: 0x17BF === 0x00 means email enabled, 0x01/0xFF disabled; [5] always '0')
  const img = blankData1812();
  writeAscii1812(img, EMAIL_SMTP_OFFSET, EMAIL_TEXT_SIZE, '192.168.4.1');
  // Blank 0x17BF = 0xFF (disabled), speaker ON (0xFF != 0)
  assert.equal(build1812ModelNumber(img, { send: true }), '012AA001');
  // Email enabled (0x00), speaker ON (0x01) -> [6]='1'
  img[EMAIL_DSBL_OFFSET] = 0x00;
  img[ALLOW_TT_OFFSET] = 0x01;
  assert.equal(build1812ModelNumber(img, { send: true }), '012AA011');
  // Email enabled (0x00), speaker OFF (0x00) -> [6]='3'
  img[ALLOW_TT_OFFSET] = 0x00;
  assert.equal(build1812ModelNumber(img, { send: true }), '012AA031');
  // Email disabled (0x01), speaker OFF (0x00) -> [6]='2'
  img[EMAIL_DSBL_OFFSET] = 0x01;
  assert.equal(build1812ModelNumber(img, { send: true }), '012AA021');
  // Email disabled (0x01), speaker ON (0x01) -> [6]='0'
  img[ALLOW_TT_OFFSET] = 0x01;
  assert.equal(build1812ModelNumber(img, { send: true }), '012AA001');
});

test('buildSession1812Request produces raw UserID, unpadded MasterCode, ctime UserTime, and modem DialDelay', () => {
  const now = new Date(2026, 11, 5, 12, 34, 56);
  const modem = buildSession1812Request('residents', {
    user: 'testuser',
    password: 'pw',
    masterCode: '0042',
    phoneNumber: '5550100',
    connType: 'im_server_modem',
    numberRings: 4,
    now,
  });
  assert.deepEqual(modem, {
    userId: 'testuser',
    password: 'pw',
    userTime: 'Sat Dec  5 12:34:56 2026',
    dialDelay: '20', // 3 * 4 + 8
    masterCode: '42',
    modelNumber: '012AA000',
    phoneNumber: '5550100',
  });

  const cell = buildSession1812Request('send', {
    user: 'testuser',
    password: 'pw',
    masterCode: '0000',
    phoneNumber: '5550100',
    connType: 'dks_cellular',
    now,
    modelState: { dns2: 'local', emailDsbl: '1', allowTT: 0 },
  });
  assert.equal('dialDelay' in cell, false);
  assert.equal(cell.masterCode, '0');
  assert.equal(cell.modelNumber, '012AA121');

  for (const badCode of ['55', '12345', 'abcd', '']) {
    assert.throws(
      () =>
        buildSession1812Request('residents', {
          user: 'testuser',
          password: 'pw',
          masterCode: badCode,
          phoneNumber: '5550100',
          connType: 'dks_cellular',
          now,
        }),
      (err: Error & { status?: number }) =>
        badCode === '' ? /Missing masterCode/.test(err.message) : err.status === 400,
    );
  }
});

test('StartSessionSystem1812 and StartSessionSystem1812Cell emit exact WSDL elements and order', async () => {
  await withSoapServer(
    (op) => soapResult(op, 'sess-1812'),
    async (url, calls) => {
      const client = new DksCloudClient({ url, retryDelayMs: 0 });
      const now = new Date(2026, 11, 5, 12, 34, 56);

      const modemReq = buildSession1812Request('residents', {
        user: 'acct1',
        password: 'secret',
        masterCode: '0099',
        phoneNumber: '5550101',
        connType: 'im_server_modem',
        numberRings: 3,
        now,
      });
      await client.startSessionSystem1812(modemReq);
      const c0 = must(calls[0]);
      assert.deepEqual(soapElements(c0.body, 'StartSessionSystem1812'), [
        'UserID',
        'password',
        'UserTime',
        'DialDelay',
        'MasterCode',
        'ModelNumber',
        'PhoneNumber',
      ]);
      assert.equal(soapField(c0.body, 'UserID'), 'acct1');
      assert.equal(soapField(c0.body, 'password'), 'secret');
      assert.equal(soapField(c0.body, 'UserTime'), 'Sat Dec  5 12:34:56 2026');
      assert.equal(soapField(c0.body, 'DialDelay'), '17');
      assert.equal(soapField(c0.body, 'MasterCode'), '99');
      assert.equal(soapField(c0.body, 'ModelNumber'), '012AA000');
      assert.equal(soapField(c0.body, 'PhoneNumber'), '5550101');

      const cellReq = buildSession1812Request('residents', {
        user: 'acct1',
        password: 'secret',
        masterCode: '0123',
        phoneNumber: '5550101',
        connType: 'dks_cellular',
        now,
      });
      await client.startSessionSystem1812Cell(cellReq);
      const c1 = must(calls[1]);
      assert.deepEqual(soapElements(c1.body, 'StartSessionSystem1812Cell'), [
        'UserID',
        'password',
        'UserTime',
        'MasterCode',
        'ModelNumber',
        'PhoneNumber',
      ]);
      assert.equal(soapField(c1.body, 'DialDelay'), undefined);
      assert.equal(soapField(c1.body, 'MasterCode'), '123');
    },
  );
});

test('pullFromGate1812 handles residents (data1812.BIN) and transactions (500, RCV_OUT.BIN)', async () => {
  const image = blankData1812();
  image[0] = 0xab;
  const txBuf = Buffer.alloc(6_528, 0x11);

  await withSoapServer(
    (op, body) => {
      if (op.startsWith('StartSessionSystem1812')) return soapResult(op, 'sess-p1');
      if (op === 'GetSessionStatus') return soapResult(op, 'Session Complete: Success');
      if (op === 'GetDataFile') {
        const fileType = soapField(body, 'fileType');
        if (fileType === 'data1812.BIN') return soapResult(op, image.toString('hex'));
        if (fileType === 'RCV_OUT.BIN') return soapResult(op, txBuf.toString('hex'));
        return soapResult(op, 'Error: unexpected file');
      }
      return soapResult(op, 'OK');
    },
    async (url, calls) => {
      const client = new DksCloudClient({ url, retryDelayMs: 0 });
      const req = buildSession1812Request('residents', {
        user: 'acct1',
        password: 'pw',
        masterCode: '1234',
        phoneNumber: '5550102',
        connType: 'dks_cellular',
      });

      const resPull = await pullFromGate1812(client, 'residents', req, {
        connType: 'dks_cellular',
        waitOptions: { intervalMs: 1 },
      });
      const resDataFile = must(resPull.files[DATA1812_FILE]);
      assert.equal(resDataFile.length, DATA1812_SIZE);
      assert.equal(resDataFile[0], 0xab);
      assert.equal(
        soapField(must(calls.find((c) => c.op === 'GetDataFile')).body, 'fileType'),
        'data1812.BIN',
      );

      calls.length = 0;
      const modemReq = buildSession1812Request('transactions', {
        user: 'acct1',
        password: 'pw',
        masterCode: '1234',
        phoneNumber: '5550102',
        connType: 'im_server_modem',
      });
      const txPull = await pullFromGate1812(client, 'transactions', modemReq, {
        connType: 'im_server_modem',
        waitOptions: { intervalMs: 1 },
      });
      assert.equal(must(txPull.files['rcv_out.bin']).length, 6_528);
      assert.equal(
        soapField(
          must(calls.find((c) => c.op === 'ReceiveTransactionData')).body,
          'TransactionBytes',
        ),
        '500',
      );
      assert.equal(
        soapField(must(calls.find((c) => c.op === 'GetDataFile')).body, 'fileType'),
        'RCV_OUT.BIN',
      );
      assert.equal(must(calls[0]).op, 'StartSessionSystem1812');
      assert.equal(must(calls.at(-1)).op, 'EndSession');

      // Wrong case is rejected before hitting the wire
      await assert.rejects(() => client.getDataFile('sess-p1', 'data1812.bin'), /data1812\.BIN/);
    },
  );
});

test('pushToGate1812 blocks with 409 when writes are disabled and sends 12,288 lowercase hex chars when enabled', async () => {
  const image = blankData1812();
  image[0x10] = 0xab;
  image[0x11] = 0xcd;

  await withSoapServer(
    (op) => {
      if (op.startsWith('StartSessionSystem1812')) return soapResult(op, 'sess-w1');
      if (op === 'GetSessionStatus') return soapResult(op, 'Session Complete: Success');
      return soapResult(op, 'OK');
    },
    async (url, calls) => {
      const client = new DksCloudClient({ url, retryDelayMs: 0 });
      const req = buildSession1812Request('send', {
        user: 'acct1',
        password: 'pw',
        masterCode: '1234',
        phoneNumber: '5550103',
        connType: 'dks_cellular',
      });

      await assert.rejects(
        () =>
          pushToGate1812(client, req, {
            connType: 'dks_cellular',
            files: { [DATA1812_FILE]: image },
            enable1812Writes: false,
          }),
        (err: Error & { status?: number }) => err.status === 409,
      );
      assert.equal(calls.length, 0);

      await assert.rejects(
        () =>
          pushToGate1812(client, req, {
            connType: 'dks_cellular',
            files: { [DATA1812_FILE]: Buffer.alloc(100) },
            enable1812Writes: true,
          }),
        (err: Error & { status?: number }) => err.status === 400,
      );
      assert.equal(calls.length, 0);

      await pushToGate1812(client, req, {
        files: { [DATA1812_FILE]: image },
        enable1812Writes: true,
        connType: 'dks_cellular',
        waitOptions: { intervalMs: 1 },
      });
      const sendCall = must(calls.find((c) => c.op === 'Send1812'));
      assert.deepEqual(soapElements(sendCall.body, 'Send1812'), ['SessionID', 'data1812_bin']);
      const hex = must(soapField(sendCall.body, 'data1812_bin'));
      assert.equal(hex.length, 12_288);
      assert.match(hex, /^[0-9a-f]{12288}$/);
      assert.equal(hex.slice(0x20, 0x24), 'abcd');
      assert.equal(must(calls.at(-1)).op, 'EndSession');
    },
  );
});

test('parseRelayStatus1812 decodes state/error bytes and rejects invalid replies', () => {
  // state = 0x80 (relay 0 On), error = 0x20 (relay 2 Unknown comm error)
  const parsed = parseRelayStatus1812('000000008020');
  assert.equal(parsed.length, 8);
  assert.deepEqual(parsed[0], { relay: 0, code: '1', state: 'On' });
  assert.deepEqual(parsed[1], { relay: 1, code: '0', state: 'Off' });
  assert.deepEqual(parsed[2], { relay: 2, code: '2', state: 'Unknown' });

  // Built-in relays 0..1 ignore error bits
  const builtIn = parseRelayStatus1812('ABCDEFGH00C0');
  assert.equal(must(builtIn[0]).state, 'Off');
  assert.equal(must(builtIn[1]).state, 'Off');

  for (const bad of [
    null,
    undefined,
    '',
    '   ',
    'Error: timeout',
    'error',
    '0123456789a',
    '00000000zzzz',
  ]) {
    assert.throws(() => parseRelayStatus1812(bad));
  }
});

test('buildSetRelays1812Settings handles all four cases and respects maxRelays bounds', () => {
  assert.equal(buildSetRelays1812Settings({}), null);
  assert.equal(buildSetRelays1812Settings({ 0: true }), '0180000000');
  assert.equal(buildSetRelays1812Settings({ 0: true, 7: true }), '0181000000');
  assert.equal(buildSetRelays1812Settings({ 1: false }), '0040000000');
  assert.equal(buildSetRelays1812Settings({ 0: true, 1: false }), '0180010040');
  assert.equal(buildSetRelays1812Settings({ 3: true }, 4), '0110000000');
  assert.throws(
    () => buildSetRelays1812Settings({ 4: true }, 4),
    (err: Error & { status?: number }) => err.status === 400,
  );
  assert.throws(
    () => buildSetRelays1812Settings({ 8: true }),
    (err: Error & { status?: number }) => err.status === 400,
  );
});

test('checkRelays1812 and controlRelays1812 are sessionless, diff changes, respect maxRelays/Unknown, and retry with 2.5s backoff', async () => {
  let setTries = 0;
  const delays: number[] = [];
  const sleep = async (ms: number) => {
    delays.push(ms);
  };

  await withSoapServer(
    (op) => {
      if (op === 'GetRelays1812') return soapResult(op, '000000008020'); // relay 0 On, relay 2 Unknown
      if (op === 'SetRelays1812') {
        setTries++;
        if (setTries < 3) return soapResult(op, 'Error: temporary busy');
        return soapResult(op, 'OK');
      }
      return soapResult(op, 'UNEXPECTED');
    },
    async (url, calls) => {
      const client = new DksCloudClient({ url, retryDelayMs: 0 });
      const cred = {
        user: 'acct1',
        password: 'pw',
        phoneNumber: '5550104',
        masterCode: '0055',
        maxRelays: 4,
        sleep,
      };

      const status = await checkRelays1812(client, cred);
      assert.equal(status.length, 4);
      assert.equal(must(status[0]).state, 'On');
      assert.equal(must(status[2]).code, '2');
      const getCall = must(calls[0]);
      assert.deepEqual(soapElements(getCall.body, 'GetRelays1812'), [
        'UserID',
        'Password',
        'PhoneNumber',
        'MasterCode',
      ]);
      assert.equal(soapField(getCall.body, 'UserID'), 'acct1');
      assert.equal(soapField(getCall.body, 'Password'), 'pw');
      assert.equal(soapField(getCall.body, 'MasterCode'), '55');
      assert.ok(!calls.some((c) => c.op.startsWith('StartSession')));

      // Out-of-range relay rejected by cred.maxRelays (4 -> 0..3) before hitting SetRelays1812
      await assert.rejects(
        () => controlRelays1812(client, cred, { 4: true }, { knownCurrent: status }),
        (err: Error & { status?: number }) => err.status === 400,
      );
      assert.equal(setTries, 0);

      // Unknown ('2') relay refused with 502 before hitting SetRelays1812
      await assert.rejects(
        () => controlRelays1812(client, cred, { 2: true }, { knownCurrent: status }),
        (err: Error & { status?: number }) => err.status === 502,
      );
      assert.equal(setTries, 0);

      // Unchanged state returns NOOP and sends 0 SetRelays1812 calls
      const unchanged = await controlRelays1812(
        client,
        cred,
        { 0: true },
        { knownCurrent: status },
      );
      assert.equal(unchanged.reply, 'NOOP');
      assert.equal(unchanged.settings, '');
      assert.equal(setTries, 0);

      // Empty desired returns NOOP
      const noop = await controlRelays1812(client, cred, {}, { knownCurrent: status });
      assert.equal(noop.reply, 'NOOP');
      assert.equal(noop.settings, '');
      assert.equal(setTries, 0);

      // Only differing relays are transmitted (relay 0 already On is omitted; only relay 1 sent), retrying with default 2500ms backoff
      calls.length = 0;
      const res = await controlRelays1812(
        client,
        cred,
        { 0: true, 1: true },
        { knownCurrent: status, verifyAfter: false },
      );
      assert.equal(res.settings, '0140000000');
      assert.equal(res.reply, 'OK');
      assert.equal(setTries, 3);
      assert.deepEqual(delays, [2500, 2500]);
      assert.equal(calls.length, 3);
      assert.equal(must(res.after[1]).state, 'On');
      assert.deepEqual(soapElements(must(calls[0]).body, 'SetRelays1812'), [
        'UserID',
        'Password',
        'PhoneNumber',
        'MasterCode',
        'Settings',
      ]);
    },
  );
});

test('controlRelays1812 fails immediately on permanent errors (0 retries) and exhausts after 4 transient attempts with 2.5s backoff', async () => {
  const delays: number[] = [];
  const sleep = async (ms: number) => {
    delays.push(ms);
  };

  await withSoapServer(
    (op) => {
      if (op === 'SetRelays1812') return soapResult(op, 'Error: Invalid password');
      return soapResult(op, '000000000000');
    },
    async (url, calls) => {
      const client = new DksCloudClient({ url, retryDelayMs: 0 });
      const cred = {
        user: 'acct1',
        password: 'bad',
        phoneNumber: '5550105',
        masterCode: '0055',
        sleep,
      };
      const current = parseRelayStatus1812('000000000000');
      await assert.rejects(
        () => controlRelays1812(client, cred, { 0: true }, { knownCurrent: current }),
        /Invalid password/,
      );
      assert.equal(calls.filter((c) => c.op === 'SetRelays1812').length, 1);
      assert.deepEqual(delays, []);
    },
  );

  // Also test non-4-digit master code rejection in checkRelays1812
  await assert.rejects(
    () =>
      checkRelays1812(
        { getRelays1812: async () => '000000000000' },
        {
          user: 'acct1',
          password: 'pw',
          phoneNumber: '5550105',
          masterCode: '55',
          sleep,
        },
      ),
    (err: Error & { status?: number }) => err.status === 400,
  );

  // Exhaust 4 transient attempts -> 3 x 2500ms sleeps
  await withSoapServer(
    (op) => {
      if (op === 'SetRelays1812') return soapResult(op, 'Error: temporary busy');
      return soapResult(op, '000000000000');
    },
    async (url, calls) => {
      const client = new DksCloudClient({ url, retryDelayMs: 0 });
      const cred = {
        user: 'acct1',
        password: 'pw',
        phoneNumber: '5550105',
        masterCode: '0055',
        sleep,
      };
      const current = parseRelayStatus1812('000000000000');
      await assert.rejects(
        () => controlRelays1812(client, cred, { 0: true }, { knownCurrent: current }),
        /failed after 4 tries/,
      );
      assert.equal(calls.filter((c) => c.op === 'SetRelays1812').length, 4);
      assert.deepEqual(delays, [2500, 2500, 2500]);
    },
  );
});

test('Series1812SoapTransport.pull rejects and closes session when aborted during suspended polling', async () => {
  const calls: SoapCall[] = [];
  let releaseStatus: (() => void) | undefined;
  const { promise: startedPromise, resolve: statusStarted } = Promise.withResolvers<void>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const action = String(req.headers.soapaction ?? '');
      const op = /\/([^/"]+)"?$/.exec(action)?.[1] ?? '';
      const body = Buffer.concat(chunks).toString('utf8');
      calls.push({ op, body });
      if (op === 'GetSessionStatus') {
        statusStarted();
        releaseStatus = () => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
            res.end(soapResult(op, 'In Progress')[1]);
          }
        };
        res.on('close', releaseStatus);
        return;
      }
      const value =
        op === 'StartSessionSystem1812' || op === 'StartSessionSystem1812Cell'
          ? 'sess-1812-abort'
          : 'OK';
      const [status, xml] = soapResult(op, value);
      res.writeHead(status, { 'Content-Type': 'text/xml; charset=utf-8' });
      res.end(xml);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as net.AddressInfo;
  try {
    const client = new DksCloudClient({
      url: `http://127.0.0.1:${port}/DkWebService.asmx`,
      retryDelayMs: 0,
    });
    const transport = createGateTransport(
      {
        phoneNumber: '5550105',
        systemFamily: 'series1812',
        connType: 'dks_cellular',
        user: 'acct1',
        password: 'pw',
        masterCode: '1234',
      },
      { client: () => client },
    );
    const ac = new AbortController();
    const pending = transport.pull('residents', {} as SessionParams, { signal: ac.signal });
    await startedPromise;
    ac.abort(new Error('ownership lost'));
    await assert.rejects(() => pending);
    assert.ok(calls.some((c) => c.op === 'CancelSession'));
    assert.ok(calls.some((c) => c.op === 'EndSession'));
    assert.equal(
      calls.some((c) => c.op === 'GetDataFile'),
      false,
    );
  } finally {
    releaseStatus?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
