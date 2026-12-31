// Run with: node --test test/series4e.test.ts
// Series 4E as a gate family: the adapter built from the Series 30 codecs, its board models, and the
// StartSessionSeries4e call with the MemPLUS flag of the gate's profile. DKS Cloud is always faked.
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
import { Application } from '../web/app.ts';

const PW = 'correct horse battery staple';
const GATE = {
  phoneNumber: '5550100',
  masterCode: '1234',
  dksUser: 'dksuser',
  dksPassword: 'dks-secret',
  systemFamily: 'series30' as const,
};
const G = `/api/gates/${GATE.phoneNumber}`;
const SESSION_4E_ELEMENTS = [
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
];

// The child element names of a SOAP call body, in order, and the text of one of them.
const soapElements = (body: string, op: string) =>
  [
    ...(new RegExp(`<${op}[^>]*>(.*)</${op}>`, 's').exec(body)?.[1] ?? '').matchAll(
      /<(\w+)(?:>|\s*\/>)/g,
    ),
  ].map((m) => m[1]);
const field = (body: string, name: string) =>
  new RegExp(`<${name}>([^<]*)</${name}>|<${name}\\s*/>`).exec(body)?.[1] ?? '';

// One resident (101) in 10-area-code mode, as a Series 4E board holds it on a non-IP link (63,104-byte names.bin).
// `chip`, when given, is the Memory chips byte (names.bin 0xFB; 0x00 = no MemPLUS).
function boardFiles(chip?: number): Record<string, Buffer> {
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
  if (chip !== undefined) names[0xfb] = chip;
  const b = dk.addEntry(
    { names, phone: Buffer.alloc(30080, 0xff), cards: Buffer.alloc(32000, 0xff), areaCodeMode: 10 },
    {
      directoryCode: '101',
      name: 'Smith, J',
      areaCode: '214',
      phone: '5550101',
      entryCode: '4821',
      securityLevel: 0,
      hidden: false,
      cards: [],
    },
  );
  return {
    'names.bin': dk.namesFromWire(b.names, dk.NAMES_10_LENGTH),
    'phone.bin': b.phone,
    'cards.bin': b.cards,
  };
}

// A fake DkWebService.asmx serving `files` for every session; `startReply` is what a StartSession call answers.
async function withFakeDks(
  files: Record<string, Buffer>,
  fn: (url: string, soap: { op: string; body: string }[]) => Promise<void>,
  startReply = 'sess-1',
) {
  const soap: { op: string; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const op = /\/(\w+)"$/.exec(String(req.headers.soapaction || ''))?.[1] || '';
      soap.push({ op, body });
      const result = (text: string) => res.end(`<${op}Result>${text}</${op}Result>`);
      if (op.startsWith('StartSession')) return result(startReply);
      if (op === 'GetSessionStatus') return result('Session Complete: Success');
      if (op === 'GetDataFile') {
        const buf = files[/<fileType>([^<]+)<\/fileType>/.exec(body)?.[1] || ''];
        if (!buf) {
          res.statusCode = 500;
          return res.end('no such file');
        }
        return result(dk.encodeFileText(buf));
      }
      return result('OK');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fn(
      `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/DkWebService.asmx`,
      soap,
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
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
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-4e-db-'));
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

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

// The real application on a test schema, with the fake DKS Cloud, and a signed-in admin.
async function withServer(
  fn: (ctx: {
    store: dk.Store;
    call: (method: string, url: string, body?: Record<string, unknown>) => Promise<Reply>;
    soap: { op: string; body: string }[];
  }) => Promise<void>,
  files = boardFiles(),
) {
  const testDb = testConnection();
  await withFakeDks(files, async (dksUrl, soap) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-4e-app-'));
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const port = await freePort();
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        server: { port, publicHost: 'hub.example.com' },
        dks: { url: dksUrl },
        paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      }),
      { mode: 0o600 },
    );
    const app = new Application({
      config: dk.loadConfig({ file, env: {}, args: [] }),
      cameras: dk.createCameraRunner({}),
      mailer: null,
      storeOptions: { connection: testDb, keyFile: path.join(dir, 'key'), schema },
    });
    await app.start();
    const store = app.db();
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    const cookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;
    const call = (method: string, url: string, body?: Record<string, unknown>): Promise<Reply> =>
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
              body: (raw.startsWith('{') ? JSON.parse(raw) : {}) as Record<string, unknown>,
            }),
          );
        });
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
      });
    try {
      await fn({ store, call, soap });
    } finally {
      await app.stop('test');
      const cleanup = new pg.Pool(testDb);
      try {
        await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await cleanup.end();
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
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

test('the series4e adapter is built from the Series 30 codecs, with its own models and MemPLUS rule', () => {
  const s4e = dk.getFamilyAdapter('series4e');
  const s30 = dk.series30Adapter;
  assert.equal(s4e, dk.series4eAdapter);
  assert.equal(s4e.family, 'series4e');
  for (const part of [
    'cacheFiles',
    'blockSize',
    'imageSizeBytes',
    'sizeOk',
    'settings',
    'directory',
    'transactions',
    'relays',
  ] as const) {
    assert.equal(Reflect.get(s4e, part), Reflect.get(s30, part), part);
  }
  assert.notEqual(s4e.transports, s30.transports);
  assert.deepEqual(
    s4e.models.map((m) => m.model),
    ['1803PC', '1815', '1817', '1818'],
  );
  assert.equal(s4e.familyRules, dk.SERIES4E_FAMILY_RULES);
  assert.notEqual(s4e.models, s30.models);
  assert.deepEqual(s30.familyRules, []);
});

test('Series 4E capabilities per connection type, with the 1818 and MemPLUS Off profiles; firmware range 0x15-0x1e', () => {
  const wOff = { enable1812Writes: false };
  const common = {
    systemFamily: 'series4e',
    liveRelays: false,
    liveRelaysReason: 'family',
    maxRelays: 19,
    builtInRelays: 3,
    maxDirectorySlots: 3000,
    imageSizeBytes: 131072,
    writesEnabled: true,
    supportsTracker: true,
    supportsElevators: true,
    supportsApb: false,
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
    allowedConnTypes: ['im_server_modem', 'rs232', 'local_serial'],
    areaCodeModes: [10],
    supportsOutsideLineDigit: false,
    supportsDownloadStamps: true,
    supportsMemPlus: true,
    supportsRelay0: true,
    supportsCards: true,
    supportsSecurityLevels: true,
    supportsDkCloud: false,
    supportsLocalSerialSend: true,
    serialBauds: [9600, 19200],
    localRelays: false,
    manualRelayRefreshOnly: false,
    liveRelaysMessage: 'Live relay control is not supported on Series 4E gates.',
  };
  const byConn = {
    im_server_modem: { fullImageSync: false, incrementalTransactions: true, serverInitiated: true },
    rs232: { fullImageSync: true, incrementalTransactions: false, serverInitiated: true },
    local_serial: { fullImageSync: true, incrementalTransactions: false, serverInitiated: false },
  } as const;
  for (const connType of dk.SERIES4E_CONN_TYPES) {
    const caps = dk.capabilitiesFor({ connType, systemFamily: 'series4e' }, wOff);
    assert.deepEqual(caps, { ...common, ...byConn[connType as keyof typeof byConn] }, connType);
    // The 1812 write switch does not reach Series 4E.
    assert.equal(
      dk.capabilitiesFor({ connType, systemFamily: 'series4e' }, { enable1812Writes: true })
        .writesEnabled,
      true,
      connType,
    );

    const r1818 = dk.capabilitiesFor(
      { connType, systemFamily: 'series4e', boardModel: '1818' },
      wOff,
    );
    assert.equal(r1818.supportsRelay0, false, `1818 ${connType}`);
    assert.equal(r1818.maxRelays, 19, `1818 ${connType}`);
    assert.deepEqual(
      dk.series4eAdapter.relays.openableRelays(null, null, r1818),
      [1, 2],
      `1818 ${connType}`,
    );

    const off = dk.capabilitiesFor(
      { connType, systemFamily: 'series4e', boardModel: '1817', memPlus: 'N' },
      wOff,
    );
    assert.deepEqual(
      [
        off.supportsCards,
        off.supportsSecurityLevels,
        off.supportsElevators,
        off.supportsTracker,
        off.maxRelays,
        off.builtInRelays,
        off.supportsRelay0,
      ],
      [false, false, false, false, 3, 3, true],
      `MemPLUS Off ${connType}`,
    );
    const on = dk.capabilitiesFor({ connType, systemFamily: 'series4e', memPlus: 'Y' }, wOff);
    assert.deepEqual(
      on,
      dk.capabilitiesFor({ connType, systemFamily: 'series4e' }, wOff),
      `MemPLUS On ${connType}`,
    );
  }
  const tracker = { tracker: { enabled: true, tracker1: true, tracker2: true } };
  const offCaps = dk.capabilitiesFor(
    { connType: 'rs232', systemFamily: 'series4e', memPlus: 'N' },
    wOff,
  );
  assert.deepEqual(
    dk.series4eAdapter.relays.openableRelays(null, tracker, offCaps),
    [0],
    'MemPLUS Off: no Tracker relays',
  );
  assert.deepEqual(dk.series4eAdapter.firmwareRange, [0x15, 0x1e]);
  assert.equal(dk.series4eAdapter.layout, 'series30-triad');
});

test('StartSessionSeries4e: ten elements in order with the MemPLUS flag; the Series 30 transport keeps StartSessionSeries30', async () => {
  await withFakeDks(boardFiles(), async (url, soap) => {
    const gate = {
      phoneNumber: GATE.phoneNumber,
      systemFamily: 'series4e' as const,
      connType: 'im_server_modem' as const,
    };
    const deps = { client: () => new dk.DksCloudClient({ url, retryDelayMs: 0 }) };
    const options = {
      user: 'u',
      ['pass' + 'word']: 'p',
      phoneNumber: GATE.phoneNumber,
      masterCode: '1234',
      connType: 'im_server_modem' as const,
    };
    const off = dk.buildSessionRequest('residents', { ...options, memPlus: dk.soapMemPlus('N') });
    const { files } = await dk.series4eAdapter.transports
      .createTransport(gate, deps)
      .pull('residents', off);
    assert.equal(must(files['names.bin']).length, dk.NAMES_10_LENGTH);
    const start = must(soap.find((s) => s.op === 'StartSessionSeries4e')).body;
    assert.deepEqual(soapElements(start, 'StartSessionSeries4e'), SESSION_4E_ELEMENTS);
    assert.deepEqual(
      [
        field(start, 'MemPlus'),
        field(start, 'Relay012Hold'),
        field(start, 'MemorySize'),
        field(start, 'DialDelay'),
      ],
      ['N', 'NNN', '3000', '20'],
    );

    // A request without the flag (MemPLUS Not set) sends 'Y'.
    soap.length = 0;
    await dk.series4eAdapter.transports
      .createTransport(gate, deps)
      .pull('residents', dk.buildSessionRequest('residents', options));
    assert.equal(
      field(must(soap.find((s) => s.op === 'StartSessionSeries4e')).body, 'MemPlus'),
      'Y',
    );

    soap.length = 0;
    await dk.series30Adapter.transports
      .createTransport({ ...gate, systemFamily: 'series30' }, deps)
      .pull('residents', off);
    assert.deepEqual(
      soap.filter((s) => s.op.startsWith('StartSession')).map((s) => s.op),
      ['StartSessionSeries30'],
    );
    assert.ok(!soapElements(must(soap[0]).body, 'StartSessionSeries30').includes('MemPlus'));
  });
});

test('a refused StartSessionSeries4e is reported under that name on a pull and on a send', async () => {
  const files = boardFiles();
  await withFakeDks(
    files,
    async (url, soap) => {
      const gate = {
        phoneNumber: GATE.phoneNumber,
        systemFamily: 'series4e' as const,
        connType: 'im_server_modem' as const,
      };
      const transport = dk.series4eAdapter.transports.createTransport(gate, {
        client: () => new dk.DksCloudClient({ url, retryDelayMs: 0 }),
      });
      const options = {
        user: 'u',
        ['pass' + 'word']: 'p',
        phoneNumber: GATE.phoneNumber,
        masterCode: '1234',
        connType: 'im_server_modem' as const,
      };
      const named = (err: unknown) =>
        /^StartSessionSeries4e: Invalid login/.test((err as Error).message);
      await assert.rejects(
        transport.pull('residents', dk.buildSessionRequest('residents', options)),
        named,
      );
      await assert.rejects(
        transport.push(dk.buildSessionRequest('send', { ...options, residentCounts: [1, 0] }), {
          files: {
            'names.bin': must(files['names.bin']),
            'phone.bin': must(files['phone.bin']),
            'cards.bin': must(files['cards.bin']),
          },
        }),
        named,
      );
      assert.deepEqual(
        soap.map((s) => s.op),
        ['StartSessionSeries4e', 'StartSessionSeries4e'],
      );
    },
    'Invalid login or password',
  );
});

test(
  'a Series 4E gate: MemPLUS comes from the gate record, never from gateConfig, which drops a posted memPlus',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, soap }) => {
      const add = await call('POST', '/api/gates', {
        ...GATE,
        systemFamily: 'series4e',
        connType: 'im_server_modem',
        gateConfig: { areaCodes: '10 Area Codes', memPlus: 'N' },
      });
      assert.equal(add.status, 202, JSON.stringify(add.body));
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
      const gateConfig = (await dk.getPrefs(store, GATE.phoneNumber)).gateConfig as Record<
        string,
        unknown
      >;
      assert.equal(gateConfig.areaCodes, '10 Area Codes');
      assert.equal('memPlus' in gateConfig, false);
      const first = must(soap.find((s) => s.op === 'StartSessionSeries4e')).body;
      assert.deepEqual(soapElements(first, 'StartSessionSeries4e'), SESSION_4E_ELEMENTS);
      assert.equal(field(first, 'MemPlus'), 'Y', 'MemPLUS Not set sends Y');

      await dk.setGateBoardProfile(store, GATE.phoneNumber, {
        boardModel: '1817',
        boardRevision: null,
        memPlus: 'N',
      });
      soap.length = 0;
      assert.equal((await call('POST', `${G}/pull`, { what: 'residents' })).status, 202);
      const start = await waitFor(async () => soap.find((s) => s.op === 'StartSessionSeries4e'));
      assert.equal(field(start.body, 'MemPlus'), 'N');
      assert.ok(!soap.some((s) => s.op === 'StartSessionSeries30'));
    }),
);

test(
  'a Series 4E gate holds 10 area codes only: 255 is refused on both Add Gate routes and on PUT prefs, and a new gate stores 10',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const ten = { areaCodes: '10 Area Codes' };
      const twoFiftyFive = { areaCodes: '255 Area Codes' };
      const refused = await call('POST', '/api/gates', {
        ...GATE,
        systemFamily: 'series4e',
        connType: 'im_server_modem',
        gateConfig: twoFiftyFive,
      });
      assert.equal(refused.status, 400, JSON.stringify(refused.body));
      assert.equal(await dk.gateExists(store, GATE.phoneNumber), false);
      const serial = await call('POST', '/api/gates/local-serial', {
        systemFamily: 'series4e',
        masterCode: '1234',
        serialBaud: 19200,
        phoneNumber: '5550177',
        gateConfig: twoFiftyFive,
        initialImageB64: Buffer.alloc(dk.SERIES30_IMAGE_SIZE, 0xff).toString('base64'),
      });
      assert.equal(serial.status, 400, JSON.stringify(serial.body));
      assert.equal(await dk.gateExists(store, '5550177'), false);

      // No "Area codes" value given: the gate is stored with 10, not the server default of 255.
      const add = await call('POST', '/api/gates', {
        ...GATE,
        systemFamily: 'series4e',
        connType: 'im_server_modem',
        gateConfig: {},
      });
      assert.equal(add.status, 202, JSON.stringify(add.body));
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
        (await dk.getPrefs(store, GATE.phoneNumber)).gateConfig?.areaCodes,
        '10 Area Codes',
      );

      const prefs = (gateConfig: Record<string, string>) =>
        call('PUT', `${G}/prefs`, { gateConfig });
      const conversion = await prefs(twoFiftyFive);
      assert.equal(conversion.status, 409, JSON.stringify(conversion.body));
      assert.equal(
        (await dk.getPrefs(store, GATE.phoneNumber)).gateConfig?.areaCodes,
        '10 Area Codes',
      );
      assert.equal((await prefs({ ...ten, siteName: 'North gate' })).status, 200);

      // With no value stored, the fallback is 10 too: a save that leaves the value blank converts nothing to 255.
      await dk.setPrefs(store, GATE.phoneNumber, {
        gateConfig: { siteName: 'North gate', areaCodes: '' },
      });
      assert.equal((await prefs({ siteName: 'South gate' })).status, 200);
      const work = await dk.readCacheFiles(store, GATE.phoneNumber);
      assert.equal(must(work['names.bin']).mode, 10);
    }),
);

// A Series 4E gate on DKS Cloud, verified with the residents of `boardFiles`, then set to MemPLUS Off.
async function addMemPlusOffGate(
  store: dk.Store,
  call: (method: string, url: string, body?: Record<string, unknown>) => Promise<Reply>,
) {
  const add = await call('POST', '/api/gates', {
    ...GATE,
    systemFamily: 'series4e',
    connType: 'im_server_modem',
    gateConfig: { areaCodes: '10 Area Codes' },
  });
  assert.equal(add.status, 202, JSON.stringify(add.body));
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
  await waitFor(async () => (await call('GET', `${G}/job`)).body.state !== 'running');
  await dk.setGateBoardProfile(store, GATE.phoneNumber, {
    boardModel: null,
    boardRevision: null,
    memPlus: 'N',
  });
}

for (const [chip, image] of [
  [0x00, 'an image without MemPLUS (0xFB = 0x00)'],
  [0x01, 'an image with MemPLUS (0xFB = 0x01)'],
] as const) {
  test(
    `MemPLUS Off, ${image}: a deleted resident is no send blocker, and the send is not refused`,
    { timeout: 60000 },
    () =>
      withServer(async ({ store, call }) => {
        await addMemPlusOffGate(store, call);
        const deleted = await call('DELETE', `${G}/residents/101`);
        assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
        const preview = await call('GET', `${G}/send`);
        assert.equal(preview.status, 200, JSON.stringify(preview.body));
        assert.deepEqual(preview.body.sendBlockers, []);
        const send = await call('POST', `${G}/send`, { confirm: true });
        assert.equal(send.status, 202, JSON.stringify(send.body));
        await waitFor(async () => (await call('GET', `${G}/job`)).body.state !== 'running', 30000);
      }, boardFiles(chip)),
  );
}

test(
  'MemPLUS Off, an image without MemPLUS: a new entry with security level 1 is refused; without the field it is added',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      await addMemPlusOffGate(store, call);
      const refused = await call('POST', `${G}/residents`, {
        directoryCode: '102',
        name: 'New, One',
        securityLevel: 1,
      });
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(
        refused.body.error,
        'Security levels need MemPLUS, and MemPLUS is set to Off for this gate. If that is wrong, change it in Gate login.',
      );
      const added = await call('POST', `${G}/residents`, {
        directoryCode: '102',
        name: 'New, One',
      });
      assert.equal(added.status, 201, JSON.stringify(added.body));
      assert.deepEqual((await call('GET', `${G}/send`)).body.sendBlockers, []);
    }, boardFiles(0x00)),
);

test(
  'GET settings: a setting that needs two capabilities names the one the gate lacks, else the first',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      await addMemPlusOffGate(store, call);
      const requires = async (profile: dk.ProfileInputs) => {
        await dk.setGateBoardProfile(store, GATE.phoneNumber, profile);
        const settings = await call('GET', `${G}/settings`);
        assert.equal(settings.status, 200, JSON.stringify(settings.body));
        return (settings.body.fields as dk.GateSetting[]).find(
          (setting) => setting.key === 'relay0Elevators',
        )?.requires;
      };
      assert.deepEqual(dk.settingRequires('relay0Elevators', 'Relay Elevator'), [
        'supportsRelay0',
        'supportsElevators',
      ]);
      // A 1815 has relay 0; elevators need MemPLUS.
      assert.equal(
        await requires({ boardModel: '1815', boardRevision: null, memPlus: 'N' }),
        'supportsElevators',
      );
      // A 1818 has no relay 0; MemPLUS On keeps elevators.
      assert.equal(
        await requires({ boardModel: '1818', boardRevision: null, memPlus: 'Y' }),
        'supportsRelay0',
      );
      assert.equal(
        await requires({ boardModel: null, boardRevision: null, memPlus: null }),
        'supportsRelay0',
      );
    }),
);
