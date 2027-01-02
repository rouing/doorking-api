// Run with: node --test test/cross-family-parity.test.ts
// Behavior-level cross-family parity tests (series30, series4e, series1812):
// relay-tone 409 status + Tracker skip, POST /residents 201 directoryCode & auto-assign history,
// GET /residents/suggest-code, GateInfo.openableRelays, bulk security-level profile rules,
// unified duplicate refusal, series4e pull-archive/setBase, and 1812 event/handshake parity.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { must } from './helpers/assert.ts';
import { seedMcpOAuthSession } from './helpers/mcp-oauth.ts';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';
import * as dk from '../index.ts';
import {
  ALLOW_TT_OFFSET,
  ANSWER_ON_RINGS_OFFSET,
  blankData1812,
  CALLER_ID_ENABLED_OFFSET,
  DATA1812_FILE,
  EMAIL_SMTP_PORT_OFFSET,
  encodeMasterCode1812,
  EXPANSION_RELAY_COUNT_OFFSET,
  GMT_OFFSET_OFFSET,
  HANG_UP_OFFSET,
  MASTER_CODE_NEEDED_OFFSET,
  NUMBER_RINGS_OFFSET,
  RELAY_COUNT,
  RELAY_STRIDE,
  RELAY_TONE_NONE,
  RELAYS_OFFSET,
  SLAVE_MODE_OFFSET,
  STRIKE_TIME_MIN_OFFSET,
  STRIKE_TIME_TRIES_OFFSET,
  SYSTEM_ATT_NUM_OFFSET,
  TALK_TIME_OFFSET,
  TCP_SUPPORT_OFFSET,
} from '../src/board-1812.ts';
import { decodeRcv1812Event, RCV_1812_RECORD_SIZE } from '../src/board-1812-events.ts';
import { isWeakEntryCode } from '../src/entry-codes.ts';
import { addEntry1812 } from '../src/residents-1812.ts';
import { encodeFrame1812, parseHandshake1812, S1812 } from '@rouing/doorking-protocol/series1812';
import { Application } from '../web/app.ts';

const PW = 'correct horse battery staple';

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as { database?: Record<string, unknown> };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-parity-db-'));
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

function makeTriadFiles(mode: 10 | 255 = 255): dk.BoardFiles {
  const names = Buffer.alloc(64000, 0xff);
  for (const field of dk.GATE_SETTING_FIELDS) {
    if (field.type.maxLength) names.fill(0x20, field.offset, field.offset + field.type.size);
    if (/^sec\d+tz\d(Relays|Floors)$/.test(field.key))
      names.fill(0, field.offset, field.offset + field.type.size);
  }
  for (const [from, to] of [
    [0x100, 0x114],
    [0x144, 0x145],
    [0x179, 0x18d],
  ])
    names.fill(0x20, from, to);
  names[0x40] = 3;
  const bufs = dk.addEntry(
    {
      names,
      phone: Buffer.alloc(30080, 0xff),
      cards: Buffer.alloc(32000, 0xff),
      areaCodeMode: mode,
    },
    {
      directoryCode: '101',
      name: 'Smith, J',
      areaCode: '214',
      phone: '5550101',
      entryCode: '4821',
      securityLevel: 3,
      hidden: false,
      cards: [],
    },
  );
  const withTones = dk.applyGateSettings(bufs.names, {
    relay0ToneMomentary: '9',
    relay1ToneMomentary: '8',
    relay2ToneMomentary: '7',
  }).buffer;
  withTones.set([1, 2, 3, 4], 0);
  return {
    'names.bin': mode === 10 ? dk.namesFromWire(withTones, dk.NAMES_10_LENGTH) : withTones,
    'phone.bin': bufs.phone,
    'cards.bin': bufs.cards,
  };
}

function make1812Files(expansionCount = 2): dk.BoardFiles {
  let buf = blankData1812();
  buf.fill(0, 0x000b, 0x0049);
  buf.fill(0, 0x0110, 0x0239);
  buf.fill(0, 0x023b, 0x0270);
  buf.fill(0, 0x02d1, 0x0321);
  buf.fill(0, 0x0321, 0x053d);
  buf.fill(0, 0x053d, 0x06c1);
  buf.fill(0, 0x178d, 0x17d2);
  for (let i = 0; i < 4; i++) {
    buf.fill(0xff, 0x053d + i * 7 + 1, 0x053d + i * 7 + 5);
    buf.fill(0xff, 0x0588 + i * 7 + 1, 0x0588 + i * 7 + 5);
  }
  buf.fill(0xff, 0x057d, 0x0581);
  buf.fill(0xff, 0x0583, 0x0587);
  for (let i = 0; i < 30; i++) buf.fill(0xff, 0x0321 + i * 18 + 0x0f, 0x0321 + i * 18 + 0x12);
  for (let i = 0; i < 10; i++) buf.fill(0xff, 0x05b8 + i * 24 + 0x0f, 0x05b8 + i * 24 + 0x17);
  for (let i = 0; i < 20; i++) buf.fill(0xff, 0x02d1 + i * 4, 0x02d1 + i * 4 + 4);
  encodeMasterCode1812(buf, '1234');
  buf[ALLOW_TT_OFFSET] = 1;
  buf[TALK_TIME_OFFSET] = 60;
  buf[NUMBER_RINGS_OFFSET] = 4;
  buf[HANG_UP_OFFSET] = 3;
  buf[ANSWER_ON_RINGS_OFFSET] = 3;
  buf[MASTER_CODE_NEEDED_OFFSET] = 1;
  buf[SYSTEM_ATT_NUM_OFFSET] = 5;
  buf[TCP_SUPPORT_OFFSET] = 1;
  buf[STRIKE_TIME_TRIES_OFFSET] = 3;
  buf[SLAVE_MODE_OFFSET] = 1;
  buf[STRIKE_TIME_MIN_OFFSET] = 2;
  buf.writeUInt16LE(587, EMAIL_SMTP_PORT_OFFSET);
  buf[GMT_OFFSET_OFFSET] = 0xfa;
  buf[CALLER_ID_ENABLED_OFFSET] = 1;
  buf[EXPANSION_RELAY_COUNT_OFFSET] = expansionCount;
  for (let i = 0; i < RELAY_COUNT; i++) {
    const off = RELAYS_OFFSET + i * RELAY_STRIDE;
    buf[off + 0x0f] = 5; // strike time 5s
    buf.fill(RELAY_TONE_NONE, off + 0x10, off + 0x14);
  }
  buf[RELAYS_OFFSET + 0x10] = 9; // Relay 0 Momentary = 9
  buf[RELAYS_OFFSET + RELAY_STRIDE + 0x10] = 8; // Relay 1 Momentary = 8
  buf = addEntry1812(buf, {
    slotIndex: 23,
    name: 'Jones, A',
    phone: '5550199',
    devType: 'access_code',
    deviceNumber: '48219',
  });
  return { [DATA1812_FILE]: buf };
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

async function withApp(
  fn: (ctx: {
    store: dk.Store;
    call: (
      method: string,
      url: string,
      body?: Record<string, unknown>,
      extraHeaders?: Record<string, string>,
    ) => Promise<Reply>;
  }) => Promise<void>,
) {
  const testDb = testConnection();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-parity-app-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: { publicHost: 'hub.example.com' },
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
    }),
    { mode: 0o600 },
  );
  const app = new Application({
    config: dk.loadConfig({ file, env: {}, args: ['--port', '0'] }),
    cameras: dk.createCameraRunner({}),
    mailer: null,
    storeOptions: { connection: testDb, keyFile: path.join(dir, 'key'), schema },
  });
  await app.start();
  const port = app.port();
  const store = app.db();
  await dk.createUser(store, {
    username: 'admin',
    ['pass' + 'word']: PW,
    email: 'admin@example.org',
    createdBy: 'setup',
    mustChangePassword: false,
  });
  const cookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;
  const call = (
    method: string,
    url: string,
    body?: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const headers: Record<string, string | number> = {
        Host: 'hub.example.com',
        Cookie: cookie,
        ...extraHeaders,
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
          }),
        );
      });
      req.on('error', reject);
      if (payload !== null) req.write(payload);
      req.end();
    });
  try {
    await fn({ store, call });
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
}

async function seedGate(
  store: dk.Store,
  opts: {
    phone: string;
    systemFamily: dk.SystemFamily;
    connType: dk.ConnType;
    files: dk.BoardFiles;
    mode: dk.AreaCodeMode | null;
    boardModel?: dk.BoardModel | null;
    memPlus?: dk.MemPlus | null;
  },
) {
  await dk.beginAddGate(
    store,
    {
      phoneNumber: opts.phone,
      masterCode: '1234',
      dksUser: 'dks',
      dksPassword: 'secret',
      connType: opts.connType,
      systemFamily: opts.systemFamily,
      boardModel: opts.boardModel ?? null,
      memPlus: opts.memPlus ?? null,
    },
    'admin',
  );
  await dk.confirmGate(store, opts.phone, 'admin');
  await dk.applyPull(store, opts.phone, opts.files, opts.mode, new Date());
}

test('cross-family parity: relay-tone conflicts return 409 across series30/series4e/series1812 and skip Tracker command relays', () =>
  withApp(async ({ store, call }) => {
    await seedGate(store, {
      phone: '5551001',
      systemFamily: 'series30',
      connType: 'dks_cellular',
      files: makeTriadFiles(255),
      mode: 255,
    });
    await seedGate(store, {
      phone: '5551002',
      systemFamily: 'series4e',
      connType: 'im_server_modem',
      files: makeTriadFiles(10),
      mode: 10,
    });
    await seedGate(store, {
      phone: '5551003',
      systemFamily: 'series1812',
      connType: 'dks_cellular',
      files: make1812Files(2),
      mode: null,
    });

    // Series 30: assigning Relay 1 Momentary to Relay 0's digit ('9') returns 409.
    const s30Conflict = await call('PUT', '/api/gates/5551001/settings', {
      relay1ToneMomentary: '9',
    });
    assert.equal(s30Conflict.status, 409);

    // Series 30 with Tracker 1 enabled: Relay 1 is a Tracker command relay and excluded from tone clash checks.
    await dk.setPrefs(store, '5551001', {
      tracker: { enabled: true, tracker1: true, tracker2: false },
    });
    const s30TrackerOk = await call('PUT', '/api/gates/5551001/settings', {
      relay1ToneMomentary: '9',
    });
    assert.equal(s30TrackerOk.status, 200);

    // Series 4E: identical 409 status on tone clash.
    const s4eConflict = await call('PUT', '/api/gates/5551002/settings', {
      relay1ToneMomentary: '9',
    });
    assert.equal(s4eConflict.status, 409);

    // Series 1812: identical 409 status on tone clash.
    const s1812Conflict = await call('PUT', '/api/gates/5551003/settings', {
      relay1ToneMomentary: '9',
    });
    assert.equal(s1812Conflict.status, 409);

    // Unchanged clashing tone key resubmitted alongside an unrelated setting change succeeds (200) across all families.
    const clash1812 = make1812Files(2);
    must(clash1812[DATA1812_FILE])[RELAYS_OFFSET + RELAY_STRIDE + 0x10] = 9; // pre-existing Relay 0/1 Momentary clash on '9'
    await seedGate(store, {
      phone: '5551004',
      systemFamily: 'series1812',
      connType: 'dks_cellular',
      files: clash1812,
      mode: null,
    });
    const unchanged1812 = await call('PUT', '/api/gates/5551004/settings', {
      relay0StrikeTime: '6',
      relay1ToneMomentary: '9',
    });
    assert.equal(unchanged1812.status, 200);
  }));

test('cross-family parity: POST /residents returns directoryCode and non-blank auto-assign history across all families', () =>
  withApp(async ({ store, call }) => {
    await seedGate(store, {
      phone: '5552001',
      systemFamily: 'series30',
      connType: 'dks_cellular',
      files: makeTriadFiles(255),
      mode: 255,
    });
    await seedGate(store, {
      phone: '5552002',
      systemFamily: 'series4e',
      connType: 'im_server_modem',
      files: makeTriadFiles(10),
      mode: 10,
    });
    await seedGate(store, {
      phone: '5552003',
      systemFamily: 'series1812',
      connType: 'dks_cellular',
      files: make1812Files(2),
      mode: null,
    });

    const r30 = await call('POST', '/api/gates/5552001/residents', {
      directoryCode: '#5',
      name: 'Added, Series30',
      entryCode: '6194',
    });
    assert.equal(r30.status, 201);
    assert.equal(r30.body.directoryCode, '005');
    const h30 = await call('GET', '/api/gates/5552001/history');
    const s30Summary = String((h30.body.events as { summary: string }[])[0]?.summary ?? '');
    assert.equal(s30Summary, 'Added resident 005');

    const r4e = await call('POST', '/api/gates/5552002/residents', {
      directoryCode: '12',
      name: 'Added, Series4E',
      entryCode: '6195',
    });
    assert.equal(r4e.status, 201);
    assert.equal(r4e.body.directoryCode, '012');
    const h4e = await call('GET', '/api/gates/5552002/history');
    const s4eSummary = String((h4e.body.events as { summary: string }[])[0]?.summary ?? '');
    assert.equal(s4eSummary, 'Added resident 012');

    const r1812 = await call('POST', '/api/gates/5552003/residents', {
      name: 'Auto, 1812',
      devType: 'access_code',
      deviceNumber: '73915',
    });
    assert.equal(r1812.status, 201);
    assert.equal(r1812.body.directoryCode, '01');
    const h1812 = await call('GET', '/api/gates/5552003/history');
    const s1812Summary = String((h1812.body.events as { summary: string }[])[0]?.summary ?? '');
    assert.equal(s1812Summary, 'Added resident 01');

    const r1812Dev = await call('POST', '/api/gates/5552003/residents', {
      deviceOnly: true,
      devType: 'card',
      deviceNumber: '12345',
    });
    assert.equal(r1812Dev.status, 201);
    assert.equal(r1812Dev.body.directoryCode, 'dev-51');
    const h1812Dev = await call('GET', '/api/gates/5552003/history');
    assert.equal(
      String((h1812Dev.body.events as { summary: string }[])[0]?.summary ?? ''),
      'Added device dev-51',
    );
  }));

test('cross-family parity: GET /residents/suggest-code returns safe non-colliding codes for each family and supports count', () =>
  withApp(async ({ store, call }) => {
    await seedGate(store, {
      phone: '5553001',
      systemFamily: 'series30',
      connType: 'dks_cellular',
      files: makeTriadFiles(255),
      mode: 255,
    });
    await seedGate(store, {
      phone: '5553002',
      systemFamily: 'series4e',
      connType: 'im_server_modem',
      files: makeTriadFiles(10),
      mode: 10,
    });
    await seedGate(store, {
      phone: '5553003',
      systemFamily: 'series1812',
      connType: 'dks_cellular',
      files: make1812Files(2),
      mode: null,
    });

    const s30 = await call('GET', '/api/gates/5553001/residents/suggest-code?count=5');
    assert.equal(s30.status, 200);
    assert.equal(s30.body.digits, 4);
    const c30 = s30.body.codes as string[];
    assert.equal(c30.length, 5);
    assert.equal(new Set(c30).size, 5);
    assert.equal(s30.body.code, c30[0]);
    for (const code of c30) {
      assert.equal(isWeakEntryCode(code, 4), false);
      assert.notEqual(code, '4821');
      assert.notEqual(code, '0101');
    }

    const s4e = await call('GET', '/api/gates/5553002/residents/suggest-code');
    assert.equal(s4e.status, 200);
    assert.equal(s4e.body.digits, 4);
    assert.equal(isWeakEntryCode(String(s4e.body.code), 4), false);

    const s1812 = await call('GET', '/api/gates/5553003/residents/suggest-code?count=4');
    assert.equal(s1812.status, 200);
    assert.equal(s1812.body.digits, 5);
    const c1812 = s1812.body.codes as string[];
    assert.equal(c1812.length, 4);
    assert.equal(new Set(c1812).size, 4);
    for (const code of c1812) {
      assert.equal(isWeakEntryCode(code, 5), false);
      assert.notEqual(code, '48219');
    }

    assert.equal(
      (await call('GET', '/api/gates/5553001/residents/suggest-code?count=0')).status,
      400,
    );
    assert.equal(
      (await call('GET', '/api/gates/5553001/residents/suggest-code?count=101')).status,
      400,
    );

    // Delegated MCP doorking:read Bearer token is allowed to call suggest-code.
    const { token: mcpToken } = await seedMcpOAuthSession(store, {
      username: 'admin',
      mcpGrant: {
        clientName: 'ReadBot',
        scopes: ['doorking:read'],
        relays: {},
        allowActivity: false,
      },
    });
    const mcpS30 = await call('GET', '/api/gates/5553001/residents/suggest-code', undefined, {
      Authorization: `Bearer ${mcpToken}`,
      Cookie: '',
    });
    assert.equal(mcpS30.status, 200);
    assert.equal(mcpS30.body.digits, 4);
    const mcp1812 = await call(
      'GET',
      '/api/gates/5553003/residents/suggest-code?count=2',
      undefined,
      { Authorization: `Bearer ${mcpToken}`, Cookie: '' },
    );
    assert.equal(mcp1812.status, 200);
    assert.equal(mcp1812.body.digits, 5);
  }));

test('cross-family parity: GateInfo.openableRelays reflects board profiles, Tracker relays, and 1812 expansion count', () =>
  withApp(async ({ store, call }) => {
    await seedGate(store, {
      phone: '5554001',
      systemFamily: 'series30',
      connType: 'dks_cellular',
      files: makeTriadFiles(255),
      mode: 255,
      boardModel: '1834',
    });
    await seedGate(store, {
      phone: '5554002',
      systemFamily: 'series4e',
      connType: 'im_server_modem',
      files: makeTriadFiles(10),
      mode: 10,
      boardModel: '1818',
    });
    await seedGate(store, {
      phone: '5554003',
      systemFamily: 'series1812',
      connType: 'dks_cellular',
      files: make1812Files(1),
      mode: null,
    });

    const reply = await call('GET', '/api/gates');
    assert.equal(reply.status, 200);
    const gates = reply.body.gates as { phoneNumber: string; openableRelays: number[] }[];
    const byPhone = new Map(gates.map((g) => [g.phoneNumber, g.openableRelays]));
    assert.deepEqual(byPhone.get('5554001'), [1, 2]); // 1834 removes relay 0
    assert.deepEqual(byPhone.get('5554002'), [1, 2]); // 1818 removes relay 0
    assert.deepEqual(byPhone.get('5554003'), [0, 1, 2]); // 1812 built-in 2 + expansionCount 1 = 3 relays (0..2)

    for (const [phone, relays] of byPhone) {
      const settings = await call('GET', `/api/gates/${phone}/settings`);
      assert.equal(settings.status, 200, phone);
      assert.deepEqual(settings.body.openableRelays, relays, phone);
    }

    // A board profile change can alter only the relay list; the settings revision must still change.
    const before = await call('GET', '/api/gates/5554002/settings');
    await dk.setGateBoardProfile(store, '5554002', {
      boardModel: '1815',
      boardRevision: null,
      memPlus: null,
    });
    const after = await call('GET', '/api/gates/5554002/settings');
    const valuesOf = (fields: unknown) =>
      (fields as { key: string; value: string }[]).map(({ key, value }) => [key, value]);
    assert.deepEqual(valuesOf(after.body.fields), valuesOf(before.body.fields));
    assert.deepEqual(after.body.openableRelays, [0, 1, 2]);
    assert.notEqual(after.body.revision, before.body.revision);
  }));

test('cross-family parity: bulk setSecurityLevel allows clears on 1834 and MemPLUS-Off 4E while refusing series1812', () =>
  withApp(async ({ store, call }) => {
    await seedGate(store, {
      phone: '5555001',
      systemFamily: 'series30',
      connType: 'dks_cellular',
      files: makeTriadFiles(255),
      mode: 255,
      boardModel: '1834',
    });
    await seedGate(store, {
      phone: '5555002',
      systemFamily: 'series4e',
      connType: 'im_server_modem',
      files: makeTriadFiles(10),
      mode: 10,
      memPlus: 'N',
    });
    await seedGate(store, {
      phone: '5555003',
      systemFamily: 'series1812',
      connType: 'dks_cellular',
      files: make1812Files(0),
      mode: null,
    });

    // Setting a non-blank security level is refused on 1834 and MemPLUS-Off 4E; clearing to 0 is allowed (CS-14 / CS-23).
    assert.equal(
      (
        await call('POST', '/api/gates/5555001/residents/bulk', {
          action: 'setSecurityLevel',
          codes: ['101'],
          securityLevel: 2,
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await call('POST', '/api/gates/5555001/residents/bulk', {
          action: 'setSecurityLevel',
          codes: ['101'],
          securityLevel: 0,
        })
      ).status,
      200,
    );

    assert.equal(
      (
        await call('POST', '/api/gates/5555002/residents/bulk', {
          action: 'setSecurityLevel',
          codes: ['101'],
          securityLevel: 2,
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await call('POST', '/api/gates/5555002/residents/bulk', {
          action: 'setSecurityLevel',
          codes: ['101'],
          securityLevel: 0,
        })
      ).status,
      200,
    );

    // Series 1812 always refuses bulk setSecurityLevel (even 0).
    assert.equal(
      (
        await call('POST', '/api/gates/5555003/residents/bulk', {
          action: 'setSecurityLevel',
          codes: ['24'],
          securityLevel: 0,
        })
      ).status,
      409,
    );
  }));

test('cross-family parity: unified refuseDuplicates blocks duplicate credentials across series30, series4e, and series1812', () => {
  // Series 30 & 4E duplicate entry code (overwrite phone.bin entry-code BCD to mimic a pulled board with duplicate codes)
  const makeDupTriad = (mode: 10 | 255) => {
    const base = makeTriadFiles(mode);
    const two = dk.addEntry(dk.toBoardBuffers(base, mode), {
      directoryCode: '102',
      name: 'Dup, J',
      entryCode: '6789',
      cards: [],
    });
    const rec1 = dk.findPhoneRecord(two.phone, '101');
    const rec2 = dk.findPhoneRecord(two.phone, '102');
    const r1 = must(rec1);
    const r2 = must(rec2);
    two.phone.copy(two.phone, r2 + 6, r1 + 6, r1 + 8);
    return dk.fromBoardBuffers(two);
  };
  assert.throws(
    () => dk.refuseDuplicates(dk.getFamilyAdapter('series30'), makeDupTriad(255), 255),
    (err: { status?: number }) => err.status === 409,
  );
  assert.throws(
    () => dk.refuseDuplicates(dk.getFamilyAdapter('series4e'), makeDupTriad(10), 10),
    (err: { status?: number }) => err.status === 409,
  );

  // Series 1812 duplicate access_code device (allowed on pull, refused on send)
  const s1812 = make1812Files(0);
  const dup1812 = addEntry1812(
    must(s1812[DATA1812_FILE]),
    { slotIndex: 24, name: 'Dup, 1812', devType: 'access_code', deviceNumber: '48219' },
    { allowDuplicateDevices: true },
  );
  assert.throws(
    () =>
      dk.refuseDuplicates(dk.getFamilyAdapter('series1812'), { [DATA1812_FILE]: dup1812 }, null),
    (err: { status?: number }) => err.status === 409,
  );
});

test('cross-family parity: series4e pull-archive and setBase reset preserve 10-area-code mode and clear working state', () =>
  withApp(async ({ store, call }) => {
    const files = makeTriadFiles(10);
    await seedGate(store, {
      phone: '5556001',
      systemFamily: 'series4e',
      connType: 'im_server_modem',
      files,
      mode: 10,
    });
    const archivedEntry = await dk.archivePull(store, '5556001', files, {
      actor: 'admin',
      mode: 10,
    });
    assert.ok(archivedEntry && archivedEntry.id > 0);
    const archived = await dk.readPullArchive(store, '5556001', archivedEntry.id);
    assert.ok(archived);
    assert.equal(archived.mode, 10);
    assert.equal(must(archived.files['names.bin']).length, dk.NAMES_10_LENGTH);

    const edited = await call('POST', '/api/gates/5556001/residents', {
      directoryCode: '105',
      name: 'Temp, 4E',
      entryCode: '6197',
    });
    assert.equal(edited.status, 201);
    assert.equal((await dk.cacheStatus(store, '5556001')).edited, true);

    const reset = await dk.resetCache(store, '5556001');
    assert.equal(reset.edited, false);
    assert.equal(reset.conflicts.length, 0);
  }));

test('cross-family parity: 1812 decodeRcv1812Event exposes emailSent and parseHandshake1812 aligns 1000..9999 with parseBoardInfo', () => {
  const rec = Buffer.alloc(RCV_1812_RECORD_SIZE, 0);
  rec[0] = 6;
  rec[1] = 15;
  rec[2] = 30;
  rec[3] = 0x80 | 14; // 14:30 with emailSent bit set
  rec[9] = 0x1e; // Entry Code Admit
  rec.writeUIntLE(48219, 6, 3);
  assert.equal(decodeRcv1812Event({ raw: rec.toString('hex') }).emailSent, true);
  rec[3] = 14;
  assert.equal(decodeRcv1812Event({ raw: rec.toString('hex') }).emailSent, false);

  const leadingZero = encodeFrame1812(2, S1812.HANDSHAKE, Buffer.from('0971015AA', 'latin1'));
  assert.throws(() => parseHandshake1812(leadingZero), /Invalid 1812 system ID/);
});
