// Run with: node --test test/families-wave1.test.ts
// DoorKing 1812 / Multi-Family Wave 1 invariants: family constants & helpers, adapter registry, capabilities & config,
// managed_gates system_family/board_info, parseBoardInfo, pull-archive child table & legacy fallback, gate-state
// slot_meta JSONB, tx-history, gate-cache family isolation, target port validation, and family-aware HTTP routes.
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
import { createGateEventBus, type ContextModule, type Gate } from '../web/context.ts';
import { createJobs } from '../web/jobs.ts';
import { must } from './helpers/assert.ts';
import { waitForAppIdle } from './helpers/gate-cache-harness.ts';

// ---------------------------------------------------------------------------------------------------------------
// Fixtures & test helpers

const PW = 'correct horse battery staple';
const GATE = {
  phoneNumber: '5550100',
  masterCode: '1234',
  dksUser: 'dksuser',
  dksPassword: 'dks-secret',
  systemFamily: 'series30' as const,
};

// A 10-byte Series-30 rcv_out record dated Dec 4 (keypad code 1234); `minute` is BCD.
const txRecord = (minute: number, hour = 0x08) =>
  Buffer.from([0x12, 0x04, hour, minute, 0x01, 0x12, 0x34, 0x00, 0xff, 0xff]);

function syntheticFiles(): { 'names.bin': Buffer; 'phone.bin': Buffer; 'cards.bin': Buffer } {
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
      areaCodeMode: 255,
    },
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
  return { 'names.bin': b.names, 'phone.bin': b.phone, 'cards.bin': b.cards };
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
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-fam-db-'));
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

function withStore(fn: (store: dk.Store) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-fam-store-'));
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

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

async function withServer(
  fn: (ctx: {
    app: Application;
    store: dk.Store;
    call: (method: string, url: string, body?: Record<string, unknown>) => Promise<Reply>;
  }) => Promise<void>,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-fam-app-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const port = await freePort();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: { port, publicHost: 'hub.example.com' },
      dks: { url: 'http://127.0.0.1:1/DkWebService.asmx' },
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
    }),
    { mode: 0o600 },
  );
  const app = new Application({
    config: dk.loadConfig({ file, env: {}, args: [] }),
    cameras: dk.createCameraRunner({}),
    mailer: null,
    storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
  });
  await app.start();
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
    await fn({ app, store, call });
  } finally {
    await app.stop('test');
    const cleanup = new pg.Pool(TEST_DB);
    try {
      await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await cleanup.end();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const isHttpStatus =
  (status: number) =>
  (err: unknown): boolean =>
    err instanceof Error && (err as Error & { status?: number }).status === status;

// ---------------------------------------------------------------------------------------------------------------
// 1. Family constants & helpers

test('1. family constants & helpers: SYSTEM_FAMILIES, isSystemFamily, SERIES1812_CONN_TYPES, ports & relay limits', () => {
  assert.deepEqual([...dk.SYSTEM_FAMILIES], ['series30', 'series4e', 'series1812']);
  assert.equal(dk.isSystemFamily('series30'), true);
  assert.equal(dk.isSystemFamily('series4e'), true);
  assert.equal(dk.isSystemFamily('series1812'), true);
  for (const bad of ['', 'series1830', '1812', null, undefined, 1812]) {
    assert.equal(dk.isSystemFamily(bad), false, `isSystemFamily(${String(bad)})`);
  }

  for (const missing of [undefined, null, '']) {
    assert.throws(() => dk.checkSystemFamily(missing), isHttpStatus(400), String(missing));
  }
  assert.equal(dk.checkSystemFamily('series30'), 'series30');
  assert.equal(dk.checkSystemFamily('series1812'), 'series1812');
  assert.equal(dk.checkSystemFamily('series4e'), 'series4e');
  assert.throws(() => dk.checkSystemFamily('bogus'), isHttpStatus(400));

  assert.deepEqual(
    [...dk.SERIES1812_CONN_TYPES],
    ['dks_cellular', 'im_server_modem', 'network_tcp', 'rs232', 'local_serial'],
  );

  // Series-30 accepts every known connection type.
  for (const connType of dk.CONN_TYPES) {
    assert.equal(dk.checkConnTypeForFamily(connType, 'series30'), connType);
  }
  // Series-1812 rejects client-mode DKS IP/VoIP connections with HTTP 400 and permits SERIES1812_CONN_TYPES.
  for (const unsupported of ['dks_data_ip', 'dks_voip'] as const) {
    assert.throws(
      () => dk.checkConnTypeForFamily(unsupported, 'series1812'),
      isHttpStatus(400),
      unsupported,
    );
  }
  for (const supported of dk.SERIES1812_CONN_TYPES) {
    assert.equal(dk.checkConnTypeForFamily(supported, 'series1812'), supported);
  }
  // Series 4E has no TCP/IP link.
  assert.deepEqual([...dk.SERIES4E_CONN_TYPES], ['im_server_modem', 'rs232', 'local_serial']);
  for (const connType of dk.CONN_TYPES) {
    if (dk.SERIES4E_CONN_TYPES.includes(connType))
      assert.equal(dk.checkConnTypeForFamily(connType, 'series4e'), connType);
    else
      assert.throws(
        () => dk.checkConnTypeForFamily(connType, 'series4e'),
        isHttpStatus(400),
        connType,
      );
  }

  assert.equal(dk.defaultNetPortFor('series30'), 1040);
  assert.equal(dk.defaultNetPortFor('series1812'), dk.DEFAULT_1812_NET_PORT);
  assert.equal(dk.DEFAULT_1812_NET_PORT, 1500);
  assert.equal(dk.maxRelaysForFamily('series30'), 19);
  assert.equal(dk.maxRelaysForFamily('series1812'), 8);
});

// ---------------------------------------------------------------------------------------------------------------
// 2. Adapter registry

test('2. adapter registry: series30 exposes all 5 codecs; series1812 exposes 6144 B metadata, relay codec & transport factory', () => {
  const s30 = dk.getFamilyAdapter('series30');
  assert.equal(s30.family, 'series30');
  assert.deepEqual([...s30.cacheFiles], ['names.bin', 'phone.bin', 'cards.bin']);
  assert.equal(s30.blockSize, 128);
  assert.equal(s30.imageSizeBytes, dk.FULLHTTP_SIZE);
  for (const part of ['directory', 'settings', 'transactions', 'relays', 'transports'] as const) {
    assert.equal(typeof s30[part], 'object', `series30.${part}`);
    assert.notEqual(s30[part], null);
  }
  assert.equal(s30.relays.maxRelays, 19);
  assert.equal(s30.relays.builtInRelays, 3);
  assert.equal(s30.transactions.recordSize, 10);
  assert.equal(s30.models, dk.SERIES30_MODELS);
  assert.deepEqual(s30.familyRules, []);

  const s4e = dk.getFamilyAdapter('series4e');
  assert.equal(s4e.family, 'series4e');
  assert.equal(s4e.models, dk.SERIES4E_MODELS);
  assert.equal(s4e.familyRules, dk.SERIES4E_FAMILY_RULES);

  // Byte layout and the firmware bytes a direct link accepts, per family.
  assert.deepEqual(
    dk.SYSTEM_FAMILIES.map((family) => [
      family,
      dk.getFamilyAdapter(family).layout,
      dk.getFamilyAdapter(family).firmwareRange,
    ]),
    [
      ['series30', 'series30-triad', [0x1f, 0x32]],
      ['series4e', 'series30-triad', [0x15, 0x1e]],
      ['series1812', '1812-flat', null],
    ],
  );

  const s1812 = dk.getFamilyAdapter('series1812');
  assert.equal(s1812.family, 'series1812');
  assert.deepEqual([...s1812.cacheFiles], ['data1812.bin']);
  assert.equal(s1812.blockSize, 64);
  assert.equal(s1812.imageSizeBytes, 6144);
  assert.equal(s1812.sizeOk('data1812.bin', Buffer.alloc(6144), Buffer.alloc(6144)), true);
  assert.equal(s1812.sizeOk('data1812.bin', Buffer.alloc(6144), Buffer.alloc(6143)), false);
  assert.equal(s1812.sizeOk('names.bin', Buffer.alloc(6144), Buffer.alloc(6144)), false);
  assert.equal(s1812.relays.maxRelays, 8);
  assert.equal(s1812.relays.builtInRelays, 2);
  assert.equal(s1812.transactions.recordSize, 13);
  assert.equal(s1812.directory.entryCodeDigits, 5);
  assert.equal(s1812.directory.maxEntryCodeLength, 8);
  assert.equal(s1812.directory.grantAccessDigit(), '9');
  assert.deepEqual(s1812.models, []);
  assert.deepEqual(s1812.familyRules, []);

  const img1812 = Buffer.alloc(6144, 0xff);
  img1812[0x17c2] = 2; // 2 RS-485 expansion relays + 2 built-in -> relays 0..3
  img1812[0x0120] = 5; // Relay 0 momentary tone -> '5'
  const caps1812 = dk.capabilitiesFor(
    { connType: 'dks_cellular', systemFamily: 'series1812' },
    { enable1812Writes: false },
  );
  assert.deepEqual(s1812.relays.openableRelays(null, null, caps1812), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(
    s1812.relays.openableRelays({ 'data1812.bin': img1812 }, null, caps1812),
    [0, 1, 2, 3],
  );
  assert.equal(s1812.directory.grantAccessDigit({ 'data1812.bin': img1812 }), '5');
  img1812[0x17c2] = 0;
  img1812[0x0120] = 0x0c; // None -> fallback '9'
  assert.deepEqual(
    s1812.relays.openableRelays({ 'data1812.bin': img1812 }, null, caps1812),
    [0, 1],
  );
  assert.equal(s1812.directory.grantAccessDigit({ 'data1812.bin': img1812 }), '9');

  assert.deepEqual(s1812.directory.phoneFields('214-555-0199'), {
    phone: '214-555-0199',
    areaCode: '',
  });
  assert.equal(s1812.directory.phoneFields('   '), null);
  assert.equal(s1812.directory.deviceSlotHolds({ type: 'Device' }), true);
  assert.equal(s1812.directory.deviceSlotHolds({ type: 'Resident', deviceOnly: true }), true);
  assert.equal(s1812.directory.deviceSlotHolds({ type: 'Resident', devType: 'card' }), true);
  assert.equal(
    s1812.directory.deviceSlotHolds({ type: 'Resident', devType: 'access_code' }),
    false,
  );

  const parsedRelays = s1812.relays.parseStatus('000000008000');
  assert.equal(parsedRelays.length, 8);
  assert.deepEqual(parsedRelays[0], { relay: 0, code: '1', state: 'On' });
  assert.deepEqual(parsedRelays[1], { relay: 1, code: '0', state: 'Off' });
  assert.equal(
    s1812.transports.createTransport(
      { phoneNumber: '5550100', systemFamily: 'series1812', connType: 'dks_cellular' },
      { client: () => ({}) as never },
    ).kind,
    'soap',
  );
  assert.equal(
    s1812.transports.createTransport(
      {
        phoneNumber: '5550100',
        systemFamily: 'series1812',
        connType: 'network_tcp',
        netHost: '192.168.1.50',
      },
      { client: () => ({}) as never },
    ).kind,
    'tcp',
  );
});

// ---------------------------------------------------------------------------------------------------------------
// 3. capabilitiesFor & config

test('3. capabilitiesFor & config: 1812 write gating, liveRelays matrix, and transport allowedPorts defaults', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-fam-cfg-'));
  try {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ transports: { network: { enabled: true } } }), {
      mode: 0o600,
    });

    const defCfg = dk.loadConfig({ file, env: {}, args: [] });
    assert.equal(defCfg.dks.enable1812Writes, false);
    assert.deepEqual([...defCfg.transports.network.allowedPorts], [1040, 1500]);

    const enabledCfg = dk.loadConfig({ file, env: { DKS_ENABLE_1812_WRITES: 'true' }, args: [] });
    assert.equal(enabledCfg.dks.enable1812Writes, true);
    const disabledCfg = dk.loadConfig({ file, env: { DKS_ENABLE_1812_WRITES: '0' }, args: [] });
    assert.equal(disabledCfg.dks.enable1812Writes, false);

    // dks.sendOldStamp is on unless DKS_SEND_OLD_STAMP turns it off; an empty value (Compose passes one) keeps the default.
    assert.equal(defCfg.dks.sendOldStamp, true);
    assert.equal(
      dk.loadConfig({ file, env: { DKS_SEND_OLD_STAMP: 'false' }, args: [] }).dks.sendOldStamp,
      false,
    );
    assert.equal(
      dk.loadConfig({ file, env: { DKS_SEND_OLD_STAMP: '0' }, args: [] }).dks.sendOldStamp,
      false,
    );
    assert.equal(
      dk.loadConfig({ file, env: { DKS_SEND_OLD_STAMP: '' }, args: [] }).dks.sendOldStamp,
      true,
    );
    assert.equal(
      dk.loadConfig({ file, env: { DKS_SEND_OLD_STAMP: 'true' }, args: [] }).dks.sendOldStamp,
      true,
    );
    const offFile = path.join(dir, 'off.json');
    fs.writeFileSync(offFile, JSON.stringify({ dks: { sendOldStamp: false } }), { mode: 0o600 });
    assert.equal(dk.loadConfig({ file: offFile, env: {}, args: [] }).dks.sendOldStamp, false);
    assert.equal(
      dk.loadConfig({ file: offFile, env: { DKS_SEND_OLD_STAMP: '' }, args: [] }).dks.sendOldStamp,
      false,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const wOff = { enable1812Writes: false };
  const cell = dk.capabilitiesFor({ connType: 'dks_cellular', systemFamily: 'series1812' }, wOff);
  assert.equal(cell.systemFamily, 'series1812');
  assert.equal(cell.writesEnabled, false);
  assert.equal(cell.liveRelays, true);
  assert.equal(cell.fullImageSync, true);
  assert.equal(cell.serverInitiated, true);
  assert.equal(cell.maxRelays, 8);
  assert.equal(cell.builtInRelays, 2);
  assert.equal(cell.maxDirectorySlots, 100);
  assert.equal(cell.entryCodeDigits, 5);
  assert.equal(cell.imageSizeBytes, 6144);
  assert.deepEqual(cell.allowedConnTypes, [...dk.SERIES1812_CONN_TYPES]);

  assert.equal(
    dk.capabilitiesFor({ connType: 'network_tcp', systemFamily: 'series1812' }, wOff).liveRelays,
    true,
  );
  assert.equal(
    dk.capabilitiesFor({ connType: 'rs232', systemFamily: 'series1812' }, wOff).liveRelays,
    false,
  );
  assert.equal(
    dk.capabilitiesFor({ connType: 'local_serial', systemFamily: 'series1812' }, wOff).liveRelays,
    false,
  );
  assert.equal(
    dk.capabilitiesFor({ connType: 'local_serial', systemFamily: 'series1812' }, wOff)
      .serverInitiated,
    false,
  );
  assert.equal(
    dk.capabilitiesFor(
      { connType: 'dks_cellular', systemFamily: 'series1812' },
      { enable1812Writes: true },
    ).writesEnabled,
    true,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// 4. parseBoardInfo & gate-list board_info

test('4a. parseBoardInfo: accepts any 4-digit system ID and rejects invalid boardId, fwRev, or compatSuffix', () => {
  assert.deepEqual(dk.parseBoardInfo({ boardId: 1974, fwRev: 3, compatSuffix: 'AA' }), {
    boardId: 1974,
    fwRev: 3,
    compatSuffix: 'AA',
  });
  assert.deepEqual(dk.parseBoardInfo({ boardId: 1971, fwRev: 12, compatSuffix: 'A' }), {
    boardId: 1971,
    fwRev: 12,
    compatSuffix: 'A',
  });
  assert.deepEqual(dk.parseBoardInfo({ boardId: 1971, fwRev: 0, compatSuffix: '' }), {
    boardId: 1971,
    fwRev: 0,
    compatSuffix: '',
  });
  assert.deepEqual(dk.parseBoardInfo({ boardId: 1971, fwRev: 999 }), {
    boardId: 1971,
    fwRev: 999,
    compatSuffix: '',
  });
  assert.deepEqual(dk.parseBoardInfo({ boardId: 1971, fwRev: 1, compatSuffix: '12345678' }), {
    boardId: 1971,
    fwRev: 1,
    compatSuffix: '12345678',
  });

  for (const invalid of [
    null,
    undefined,
    '1971',
    [],
    { boardId: 999, fwRev: 12, compatSuffix: '' },
    { boardId: 10000, fwRev: 0, compatSuffix: '' },
    { boardId: 1974.5, fwRev: 0, compatSuffix: '' },
    { boardId: 1971, fwRev: -1, compatSuffix: '' },
    { boardId: 1971, fwRev: 1000, compatSuffix: '' },
    { boardId: 1971, fwRev: 1.5, compatSuffix: '' },
    { boardId: 1971, fwRev: Number.NaN, compatSuffix: '' },
    { boardId: 1971, fwRev: 5, compatSuffix: '123456789' },
    { boardId: 1971, fwRev: 5, compatSuffix: 42 },
  ]) {
    assert.equal(dk.parseBoardInfo(invalid), null, `expected null for ${JSON.stringify(invalid)}`);
  }
});

test(
  '4. gate-list & board_info: registerGate persists systemFamily and setGateBoardInfo round-trips JSONB',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'admin',
      password: PW,
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });

    const s30 = await dk.registerGate(store, { ...GATE, phoneNumber: '5550130' }, 'admin');
    assert.equal(s30.systemFamily, 'series30');
    assert.equal(s30.boardInfo, null);

    const s1812 = await dk.registerGate(
      store,
      {
        ...GATE,
        phoneNumber: '5550181',
        systemFamily: 'series1812',
        connType: 'dks_cellular',
      },
      'admin',
    );
    assert.equal(s1812.systemFamily, 'series1812');
    assert.equal(s1812.boardInfo, null);
    assert.equal(await dk.getGateFamily(store, '5550181'), 'series1812');

    const boardInfo: dk.BoardInfo = { boardId: 1971, fwRev: 18, compatSuffix: 'AP' };
    await dk.setGateBoardInfo(store, '5550181', boardInfo);
    assert.deepEqual(must(await dk.getGate(store, '5550181')).boardInfo, boardInfo);

    const listed = await dk.userGates(store, 'admin');
    const listed1812 = must(listed.find((g) => g.phoneNumber === '5550181'));
    assert.equal(listed1812.systemFamily, 'series1812');
    assert.deepEqual(listed1812.boardInfo, boardInfo);

    await dk.setGateBoardInfo(store, '5550181', null);
    assert.equal(must(await dk.getGate(store, '5550181')).boardInfo, null);
  }),
);

// ---------------------------------------------------------------------------------------------------------------
// 5. pull-archive child table & legacy fallback

test(
  '5. pull-archive: child table storage, dedup, legacy inline fallback, and series1812 data1812.bin round-trip',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'admin',
      password: PW,
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      { ...GATE, phoneNumber: '5550130', systemFamily: 'series30' },
      'admin',
    );
    await dk.registerGate(
      store,
      { ...GATE, phoneNumber: '5550181', systemFamily: 'series1812', connType: 'dks_cellular' },
      'admin',
    );

    // 5a. Series-30 archivePull writes to gate_pull_archive_files with NULL legacy columns, hashes in canonical
    // adapter.cacheFiles order, dedupes identical pulls regardless of key order, and rejects missing required files.
    const s30Files = syntheticFiles();
    const entry = await dk.archivePull(store, '5550130', s30Files, {
      actor: 'admin',
      at: new Date('2026-12-05T10:00:00Z'),
      mode: 255,
    });
    assert.ok(entry);
    assert.equal(
      await dk.archivePull(store, '5550130', s30Files, {
        actor: 'admin',
        at: new Date('2026-12-05T10:05:00Z'),
        mode: 255,
      }),
      null,
    );

    // Shuffled key order produces the exact same canonical hash (names.bin -> phone.bin -> cards.bin) and dedupes.
    const shuffledS30: dk.BoardFiles = {
      'cards.bin': s30Files['cards.bin'],
      'phone.bin': s30Files['phone.bin'],
      'names.bin': s30Files['names.bin'],
    };
    assert.equal(
      await dk.archivePull(store, '5550130', shuffledS30, {
        actor: 'admin',
        at: new Date('2026-12-05T10:06:00Z'),
        mode: 255,
      }),
      null,
    );

    const expectedHash = crypto
      .createHash('sha256')
      .update(s30Files['names.bin'])
      .update(s30Files['phone.bin'])
      .update(s30Files['cards.bin'])
      .digest('hex');

    const parentRow = await dk.one<{ system_family: string; hash: string }>(
      store,
      'SELECT system_family, hash FROM gate_pull_archive WHERE id = $1',
      [entry.id],
    );
    const parent = must(parentRow);
    assert.equal(parent.system_family, 'series30');
    assert.equal(parent.hash, expectedHash);

    // Missing any required adapter.cacheFiles entry throws an explicit error.
    await assert.rejects(
      dk.archivePull(
        store,
        '5550130',
        { 'names.bin': s30Files['names.bin'], 'phone.bin': s30Files['phone.bin'] },
        { actor: 'admin', mode: 255 },
      ),
      /missing required file\(s\): cards\.bin/i,
    );
    await assert.rejects(
      dk.archivePull(
        store,
        '5550181',
        { 'names.bin': s30Files['names.bin'] },
        { actor: 'admin', systemFamily: 'series1812', mode: null },
      ),
      /missing required file\(s\): data1812\.bin/i,
    );

    const childNames = (
      await dk.all<{ name: string }>(
        store,
        'SELECT name FROM gate_pull_archive_files WHERE pull_id = $1 ORDER BY name',
        [entry.id],
      )
    ).map((r) => r.name);
    assert.deepEqual(childNames, ['cards.bin', 'names.bin', 'phone.bin']);

    const readBack = await dk.readPullArchive(store, '5550130', entry.id);
    assert.ok(readBack);
    assert.equal(readBack.systemFamily, 'series30');
    assert.equal(readBack.mode, 255);
    assert.ok(must(readBack.files['names.bin']).equals(must(s30Files['names.bin'])));
    assert.ok(must(readBack.files['phone.bin']).equals(must(s30Files['phone.bin'])));
    assert.ok(must(readBack.files['cards.bin']).equals(must(s30Files['cards.bin'])));

    // 5c. series1812: archivePull succeeds using Wave 2 summaryCounts, and child-table rows read back byte-for-byte.
    const img1812 = Buffer.alloc(6144, 0xaa);
    const archived1812 = await dk.archivePull(
      store,
      '5550181',
      { 'data1812.bin': img1812 },
      { actor: 'admin', systemFamily: 'series1812', mode: null },
    );
    assert.ok(archived1812);
    const readArchived1812 = await dk.readPullArchive(store, '5550181', archived1812.id);
    assert.equal(readArchived1812?.systemFamily, 'series1812');
    assert.equal(readArchived1812?.files['data1812.bin']?.equals(img1812), true);
    const inserted1812 = await dk.one<{ id: number }>(
      store,
      `INSERT INTO gate_pull_archive
      (phone, system_family, pulled_at, actor, hash, residents_count, cards_count, area_code_mode)
      VALUES ('5550181', 'series1812', '2026-12-05T11:00:00Z', 'admin', $1, 0, 0, NULL) RETURNING id`,
      [crypto.createHash('sha256').update(img1812).digest('hex')],
    );
    const ins1812 = must(inserted1812);
    await dk.run(
      store,
      'INSERT INTO gate_pull_archive_files (pull_id, name, data) VALUES ($1, $2, $3)',
      [ins1812.id, 'data1812.bin', dk.encryptBytes(store, img1812)],
    );
    const read1812 = await dk.readPullArchive(store, '5550181', Number(ins1812.id));
    assert.ok(read1812);
    assert.equal(read1812.systemFamily, 'series1812');
    assert.deepEqual(Object.keys(read1812.files), ['data1812.bin']);
    assert.ok(must(read1812.files['data1812.bin']).equals(img1812));
    assert.equal(read1812.mode, null);
    // An 1812 pull has no area-code mode: the same bytes as the newest row are skipped, as before.
    assert.equal(
      await dk.archivePull(
        store,
        '5550181',
        { 'data1812.bin': img1812 },
        { actor: 'admin', systemFamily: 'series1812', mode: null },
      ),
      null,
    );
  }),
);

test(
  '5d. area-code mode: the series1812 adapter has none and ignores the one it is given',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'admin',
      password: PW,
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      { ...GATE, phoneNumber: '5550181', systemFamily: 'series1812', connType: 'dks_cellular' },
      'admin',
    );
    const s1812 = dk.series1812Adapter;
    assert.equal(s1812.directory.modeEvidence?.bind(s1812.directory), undefined);
    const img = { 'data1812.bin': Buffer.alloc(6144, 0xaa) };
    const built = { 'data1812.bin': Buffer.alloc(6144, 0xbb) };
    assert.equal(s1812.directory.withPointer(img, 10, built, 255), built);
    for (const configured of [10, 255] as const) {
      assert.equal(await dk.pulledAreaCodeMode(store, '5550181', img, { configured }), null);
      assert.equal(
        await dk.pulledAreaCodeMode(store, '5550181', img, {
          configured,
          sent: { mode: 10, verified: true },
        }),
        null,
      );
    }
    assert.equal(typeof dk.series30Adapter.directory.modeEvidence, 'function');
  }),
);

// ---------------------------------------------------------------------------------------------------------------
// 6. gate-state.ts slot_meta JSONB & 'Device' resident type (no gate_working.system_family column)

test(
  '6. gate-state: saveWorkingState/loadWorkingState round-trips 1812 slot_meta JSONB & Device rows without gate_working.system_family',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'admin',
      password: PW,
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      { ...GATE, phoneNumber: '5550181', systemFamily: 'series1812', connType: 'dks_cellular' },
      'admin',
    );

    type StateResident = dk.WorkingState['residents'][number];
    const devType: NonNullable<StateResident['devType']> = 'card';
    const relayMode: NonNullable<StateResident['relayMode']> = 'momentary';
    const state: dk.WorkingState = {
      dirDigits: 2,
      areaCodeMode: 10,
      areaCodes: [],
      middlePointer: '000000',
      residents: [
        {
          directoryCode: '12',
          name: 'Doe, Jane',
          type: 'Resident',
          hidden: false,
          areaCode: '',
          phone: '2145550199',
          entryCode: '54321',
          securityLevel: 1,
          floor: '',
          elevatorRef: '',
          slotIndex: 7,
          dirCodeByte: 0x12,
          deviceOnly: true,
          devType,
          deviceNumber: '00421',
          timeZones: [1, 3],
          relayMode,
        },
        {
          directoryCode: '13',
          name: 'North Gate Transmitter',
          type: 'Device',
          hidden: true,
          areaCode: '',
          phone: '',
          entryCode: '',
          securityLevel: 0,
          floor: '',
          elevatorRef: '',
          slotIndex: 52,
          deviceOnly: true,
          devType: 'transmitter',
          deviceNumber: '00999',
          timeZones: [2],
          relayMode: 'hold',
        },
      ],
      cards: [],
      settings: { siteName: 'Oak Ridge 1812' },
      sizes: { 'data1812.bin': 6144 },
    };

    await dk.saveWorkingState(store, '5550181', state, { baseOk: true });

    // system_family lives on managed_gates; gate_working no longer has a duplicate system_family column.
    const droppedCol = await dk.one<{ column_name: string }>(
      store,
      `SELECT column_name FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'gate_working' AND column_name = 'system_family'`,
      [store.schema],
    );
    assert.equal(droppedCol, undefined);

    const loaded = await dk.loadWorkingState(store, '5550181');
    assert.ok(loaded);
    assert.equal(loaded.baseOk, true);
    assert.equal(loaded.state.residents.length, 2);
    const resident = must(loaded.state.residents[0]);
    assert.equal(resident.directoryCode, '12');
    assert.equal(resident.type, 'Resident');
    assert.equal(resident.slotIndex, 7);
    assert.equal(resident.dirCodeByte, 0x12);
    assert.equal(resident.deviceOnly, true);
    assert.equal(resident.devType, devType);
    assert.equal(resident.deviceNumber, '00421');
    assert.deepEqual(resident.timeZones, [1, 3]);
    assert.equal(resident.relayMode, relayMode);

    const device = must(loaded.state.residents[1]);
    assert.equal(device.directoryCode, '13');
    assert.equal(device.type, 'Device');
    assert.equal(device.slotIndex, 52);
    assert.equal(device.deviceOnly, true);
    assert.equal(device.devType, 'transmitter');
    assert.equal(device.deviceNumber, '00999');
    assert.deepEqual(device.timeZones, [2]);
    assert.equal(device.relayMode, 'hold');
  }),
);

// ---------------------------------------------------------------------------------------------------------------
// 7. tx-history.ts (family sourced from managed_gates; no tx_history.system_family column)

test(
  '7. tx-history: mergeTransactions & readTransactionPage work without duplicate tx_history.system_family column',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'admin',
      password: PW,
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      { ...GATE, phoneNumber: '5550130', systemFamily: 'series30' },
      'admin',
    );

    const droppedCol = await dk.one<{ column_name: string }>(
      store,
      `SELECT column_name FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'tx_history' AND column_name = 'system_family'`,
      [store.schema],
    );
    assert.equal(droppedCol, undefined);

    const at = new Date('2026-12-05T12:00:00Z');
    const buf = Buffer.concat([txRecord(0x10), txRecord(0x11), txRecord(0x12)]);
    const merged = await dk.mergeTransactions(store, '5550130', buf, at);
    assert.deepEqual(merged, { added: 3, kept: 0, gap: false });

    const dbRows = await dk.all<{ seq: number; raw: string }>(
      store,
      'SELECT seq, raw FROM tx_history WHERE phone = $1 ORDER BY seq',
      ['5550130'],
    );
    assert.equal(dbRows.length, 3);

    const page = await dk.readTransactionPage(store, '5550130');
    assert.equal(page.records.length, 3);
    assert.deepEqual(
      page.records.map((r) => r.minute),
      [10, 11, 12],
    );

    // Passing series1812 dispatches through series1812Adapter.transactions.orderPull (Wave 2: empty/short buffer yields 0 added).
    const merged1812 = await dk.mergeTransactions(store, '5550130', Buffer.alloc(13), at, {
      systemFamily: 'series1812',
    });
    assert.equal(merged1812.added, 0);
  }),
);

// ---------------------------------------------------------------------------------------------------------------
// 8. gate-cache.ts family isolation & unknown/internal filename rejection

test(
  '8. gate-cache: readCacheFile, cacheFileData, and readBaseFile enforce family allowlists and hide internal files',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'admin',
      password: PW,
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      { ...GATE, phoneNumber: '5550130', systemFamily: 'series30' },
      'admin',
    );
    await dk.registerGate(
      store,
      { ...GATE, phoneNumber: '5550181', systemFamily: 'series1812', connType: 'dks_cellular' },
      'admin',
    );

    const files = syntheticFiles();
    await dk.applyPull(store, '5550130', files, 255);
    // Seed an internal secret row in gate_files to confirm public readers never serve it.
    await dk.run(
      store,
      "INSERT INTO gate_files (phone, copy, name, data, saved_at) VALUES ('5550130', 'base', 'secrets1812.json', $1, NOW()), ('5550130', 'working', 'secrets1812.json', $1, NOW()), ('5550181', 'base', 'secrets1812.json', $1, NOW()), ('5550181', 'working', 'secrets1812.json', $1, NOW())",
      [dk.encryptBytes(store, Buffer.from('{}'))],
    );

    // Series-30 gate serves its own cache/map/base files and rejects 1812 or internal files.
    const names = await dk.cacheFileData(store, '5550130', 'names.bin');
    assert.ok(names && names.length === files['names.bin'].length);
    assert.ok(names.subarray(4).equals(files['names.bin'].subarray(4)));
    const namesMap = await dk.cacheFileData(store, '5550130', 'names.map');
    assert.ok(namesMap && namesMap.length === Math.ceil(files['names.bin'].length / 128));
    assert.equal(await dk.cacheFileData(store, '5550130', 'data1812.bin'), null);
    assert.equal(await dk.cacheFileData(store, '5550130', 'data1812.map'), null);
    assert.equal(await dk.cacheFileData(store, '5550130', 'secrets1812.json'), null);

    await assert.rejects(dk.readCacheFile(store, '5550130', 'data1812.bin'), isHttpStatus(404));
    await assert.rejects(dk.readCacheFile(store, '5550130', 'secrets1812.json'), isHttpStatus(404));

    const baseNames = await dk.readBaseFile(store, '5550130', 'names.bin');
    assert.ok(baseNames && baseNames.equals(files['names.bin']));
    assert.equal(await dk.readBaseFile(store, '5550130', 'data1812.bin'), null);
    assert.equal(await dk.readBaseFile(store, '5550130', 'secrets1812.json'), null);
    assert.equal(await dk.readBaseFile(store, '5550130', 'unknown.bin'), null);

    // Series-1812 gate rejects Series-30 filenames and internal files.
    await assert.rejects(dk.readCacheFile(store, '5550181', 'names.bin'), isHttpStatus(404));
    await assert.rejects(dk.readCacheFile(store, '5550181', 'secrets1812.json'), isHttpStatus(404));
    assert.equal(await dk.cacheFileData(store, '5550181', 'names.bin'), null);
    assert.equal(await dk.cacheFileData(store, '5550181', 'names.map'), null);
    assert.equal(await dk.cacheFileData(store, '5550181', 'secrets1812.json'), null);
    assert.equal(await dk.readBaseFile(store, '5550181', 'names.bin'), null);
    assert.equal(await dk.readBaseFile(store, '5550181', 'secrets1812.json'), null);
  }),
);

// ---------------------------------------------------------------------------------------------------------------
// 9. Target port validation & normalization for series1812

test('9. transports: checkGateLink, lockKeyOf, and validateGateTarget default series1812 port to 1500 and honor allowedPorts [1040, 1500]', async () => {
  const link1812 = dk.checkGateLink(
    { dksUser: '', dksPassword: '', netHost: '[::FFFF:192.168.1.50]' },
    'network_tcp',
    'series1812',
  );
  assert.equal(link1812.netHost, '192.168.1.50');
  assert.equal(link1812.netPort, 1500);

  const link30 = dk.checkGateLink(
    { dksUser: '', dksPassword: '', netHost: '192.168.1.50' },
    'network_tcp',
    'series30',
  );
  assert.equal(link30.netPort, 1040);

  assert.equal(
    dk.lockKeyOf({ connType: 'network_tcp', systemFamily: 'series1812', netHost: '192.168.1.50' }),
    'tcp:192.168.1.50:1500',
  );

  const policy: dk.TransportsConfig = {
    network: {
      enabled: true,
      allowPrivateIps: true,
      allowedCidrs: [],
      allowedPorts: [...dk.DEFAULT_ALLOWED_PORTS],
    },
    serial: { enabled: false, allowedDevices: [] },
    bridge: { enabled: false, timing: {}, creditWindowBytes: 2048, radioQueries: false },
  };
  assert.deepEqual(policy.network.allowedPorts, [1040, 1500]);

  await assert.doesNotReject(
    dk.validateGateTarget(
      {
        phoneNumber: '5550181',
        systemFamily: 'series1812',
        connType: 'network_tcp',
        netHost: '192.168.1.50',
      },
      policy,
    ),
  );
  const resolvedDefault = await dk.validateNetworkTarget(
    '192.168.1.50',
    dk.defaultNetPortFor('series1812'),
    policy.network,
  );
  assert.equal(resolvedDefault.port, 1500);
  assert.equal(resolvedDefault.ip, '192.168.1.50');

  await assert.doesNotReject(
    dk.validateGateTarget(
      {
        phoneNumber: '5550181',
        systemFamily: 'series1812',
        connType: 'network_tcp',
        netHost: '192.168.1.50',
        netPort: 1040,
      },
      policy,
    ),
  );
  const resolved1040 = await dk.validateNetworkTarget('192.168.1.50', 1040, policy.network);
  assert.equal(resolved1040.port, 1040);

  await assert.rejects(
    dk.validateGateTarget(
      {
        phoneNumber: '5550181',
        systemFamily: 'series1812',
        connType: 'network_tcp',
        netHost: '192.168.1.50',
        netPort: 2000,
      },
      policy,
    ),
    isHttpStatus(403),
  );

  await assert.rejects(
    dk.validateGateTarget(
      {
        phoneNumber: '5550181',
        systemFamily: 'series1812',
        connType: 'network_tcp',
        netHost: '192.168.1.50',
      },
      { ...policy, network: { ...policy.network, allowedPorts: [1040] } },
    ),
    isHttpStatus(403),
  );
});

// ---------------------------------------------------------------------------------------------------------------
// 10. HTTP routes (withServer)

test(
  '10. routes: boardInfo, prefs/cameras caps, 1812 409 guards, immutable systemFamily, and send gating',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      // Seed a series30 gate, a cellular series1812 gate, and a local_serial series1812 gate.
      await dk.registerGate(
        store,
        { ...GATE, phoneNumber: '5550130', systemFamily: 'series30' },
        'admin',
      );
      await dk.applyPull(store, '5550130', syntheticFiles(), 255);
      await dk.registerGate(
        store,
        {
          ...GATE,
          phoneNumber: '5550181',
          systemFamily: 'series1812',
          connType: 'dks_cellular',
        },
        'admin',
      );
      await dk.registerGate(
        store,
        {
          ...GATE,
          phoneNumber: '5550182',
          systemFamily: 'series1812',
          connType: 'local_serial',
        },
        'admin',
      );

      // GET /login and GET /settings include boardInfo and reflect setGateBoardInfo.
      assert.equal((await call('GET', '/api/gates/5550130/login')).body.boardInfo, null);
      assert.equal((await call('GET', '/api/gates/5550181/login')).body.boardInfo, null);

      const settingsRes = await call('GET', '/api/gates/5550130/settings');
      assert.equal(settingsRes.status, 200);
      assert.equal(settingsRes.body.boardInfo, null);
      const fields = (settingsRes.body.settings ?? settingsRes.body.fields) as Array<{
        key: string;
        group: string;
        name: string;
      }>;
      assert.ok(
        Array.isArray(fields) && fields.length > 0,
        `expected settings fields, got keys: ${Object.keys(settingsRes.body).join(', ')}`,
      );
      assert.ok(fields.some((f) => f.key === must(dk.GATE_SETTING_FIELDS[0]).key));

      const board1812: dk.BoardInfo = { boardId: 1971, fwRev: 18, compatSuffix: 'AP' };

      await dk.setGateBoardInfo(store, '5550181', board1812);
      const login1812 = await call('GET', '/api/gates/5550181/login');
      assert.equal(login1812.status, 200);
      assert.deepEqual(login1812.body.boardInfo, { ...board1812, notices: [] });

      const board30: dk.BoardInfo = { boardId: 1971, fwRev: 5, compatSuffix: '' };
      await dk.setGateBoardInfo(store, '5550130', board30);
      assert.deepEqual((await call('GET', '/api/gates/5550130/login')).body.boardInfo, {
        ...board30,
        notices: [],
      });
      assert.deepEqual((await call('GET', '/api/gates/5550130/settings')).body.boardInfo, {
        ...board30,
        notices: [],
      });

      // PUT /api/gates/:phone/login rejecting systemFamily mutation ('series30' -> 'series1812') with 400.
      const mutateRes = await call('PUT', '/api/gates/5550130/login', {
        systemFamily: 'series1812',
      });
      assert.equal(mutateRes.status, 400);
      assert.equal(must(await dk.getGate(store, '5550130')).systemFamily, 'series30');

      // POST /api/gates with incompatible systemFamily + connType returns 400 without inserting a gate.
      const badAddRes = await call('POST', '/api/gates', {
        ...GATE,
        phoneNumber: '5550199',
        systemFamily: 'series1812',
        connType: 'dks_data_ip',
        gateConfig: {},
      });
      assert.equal(badAddRes.status, 400);
      assert.equal(await dk.gateExists(store, '5550199'), false);
      assert.equal(
        await dk.one(store, 'SELECT 1 FROM managed_gates WHERE phone = $1', ['5550199']),
        undefined,
      );

      // PUT /prefs on series1812: unconditionally rejects relayLabels (even empty/echoed), tracker, and areaCodes
      // with 409, and clamps buzzRelays to 0..7.
      const prefsRelayLabels = await call('PUT', '/api/gates/5550181/prefs', {
        relayLabels: { '0': 'Front Gate', '1': 'Side Gate' },
      });
      assert.equal(prefsRelayLabels.status, 409);
      const prefsRelayLabelsEmpty = await call('PUT', '/api/gates/5550181/prefs', {
        relayLabels: {},
      });
      assert.equal(prefsRelayLabelsEmpty.status, 409);
      assert.equal((await dk.getPrefs(store, '5550181')).relayLabels, undefined);

      const prefsTracker = await call('PUT', '/api/gates/5550181/prefs', {
        tracker: { enabled: true },
      });
      assert.equal(prefsTracker.status, 409);

      const prefsAreaCodes = await call('PUT', '/api/gates/5550181/prefs', {
        gateConfig: { areaCodes: '255 Area Codes' },
      });
      assert.equal(prefsAreaCodes.status, 409);

      // POST /residents/import on series1812 runs the real 1812 import handler and returns 404 without a working copy.
      const importDryRun = await call('POST', '/api/gates/5550181/residents/import', {
        rows: [{ directoryCode: '01', name: 'Test Resident' }],
        dryRun: true,
      });
      assert.equal(importDryRun.status, 404);
      assert.equal(
        importDryRun.body.error,
        'There is no working copy. Pull residents from the gate.',
      );
      const importApply = await call('POST', '/api/gates/5550181/residents/import', {
        rows: [{ directoryCode: '01', name: 'Test Resident' }],
      });
      assert.equal(importApply.status, 404);
      assert.equal(
        importApply.body.error,
        'There is no working copy. Pull residents from the gate.',
      );

      const prefsBuzz = await call('PUT', '/api/gates/5550181/prefs', {
        residentPortal: { enabled: true, buzzEnabled: true, buzzRelays: [0, 3, 7, 8, 15] },
      });
      assert.equal(prefsBuzz.status, 200);
      assert.deepEqual(
        (prefsBuzz.body.residentPortal as { buzzRelays?: number[] }).buzzRelays,
        [0, 3, 7],
      );

      const prefsBuzzAllOut = await call('PUT', '/api/gates/5550181/prefs', {
        residentPortal: { buzzRelays: [8, 9] },
      });
      assert.equal(prefsBuzzAllOut.status, 200);
      // A present list is kept as filtered, also when that leaves it empty.
      assert.deepEqual(
        (prefsBuzzAllOut.body.residentPortal as { buzzRelays?: number[] }).buzzRelays,
        [],
      );

      // PUT /cameras on series1812: accepts relay indices 0..7 and rejects index 8 with 400.
      const camOk = await call('PUT', '/api/gates/5550181/cameras', {
        enabled: true,
        serial: 'ABC12345',
        username: 'admin',
        password: 'cam-test-value',
        channels: [{ channel: 1, name: 'Entry', relays: [0, 7] }],
      });
      assert.equal(camOk.status, 200);

      const camBadRelay = await call('PUT', '/api/gates/5550181/cameras', {
        enabled: true,
        serial: 'ABC12345',
        username: 'admin',
        password: 'cam-test-value',
        channels: [{ channel: 1, name: 'Entry', relays: [8] }],
      });
      assert.equal(camBadRelay.status, 400);

      // 409 capability guards on series1812:
      assert.equal((await call('PUT', '/api/gates/5550181/dir-digits', { digits: 4 })).status, 409);
      assert.equal(
        (
          await call('POST', '/api/gates/5550181/residents/bulk', {
            action: 'setSecurityLevel',
            codes: ['01'],
            securityLevel: 1,
          })
        ).status,
        409,
      );
      assert.equal(
        (await call('POST', '/api/portal/gates/5550181/visibility', { hidden: true })).status,
        409,
      );
      assert.equal(
        (
          await call('POST', '/api/gates/5550182/local-sync/relay-event', {
            leaseId: 'lease1',
            relay: 0,
            on: true,
            command: 'M',
            codes: '0'.repeat(19),
          })
        ).status,
        409,
      );
      assert.equal(
        (await call('POST', '/api/gates/5550182/local-sync/begin', { what: 'relays' })).status,
        409,
      );
      assert.equal(
        (await call('POST', '/api/gates/5550182/local-sync/begin', { what: 'send' })).status,
        409,
      );
      const txBegin = await call('POST', '/api/gates/5550182/local-sync/begin', {
        what: 'transactions',
      });
      assert.equal(txBegin.status, 200);
      assert.equal(txBegin.body.systemFamily, 'series1812');
      assert.equal(txBegin.body.imageSizeBytes, 6144);
      if (typeof txBegin.body.leaseId === 'string') {
        await call('DELETE', `/api/gates/5550182/local-sync/${txBegin.body.leaseId}`, {});
      }

      // POST /schedules & PUT /schedules/:id reject 'send' on series1812 when writesEnabled is false.
      assert.equal(
        (
          await call('POST', '/api/gates/5550181/schedules', {
            days: [1],
            time: '09:00',
            actions: ['send'],
            enabled: true,
          })
        ).status,
        409,
      );

      const schedCreated = await call('POST', '/api/gates/5550181/schedules', {
        days: [1],
        time: '09:00',
        actions: ['transactions'],
        enabled: true,
      });
      assert.equal(schedCreated.status, 201);
      const schedId = dk.toText(schedCreated.body.id);
      assert.ok(schedId.length > 0);
      assert.equal(
        (
          await call('PUT', `/api/gates/5550181/schedules/${schedId}`, {
            days: [1],
            time: '09:00',
            actions: ['send'],
            enabled: true,
          })
        ).status,
        409,
      );

      // POST /api/gates/:phone/send on a series1812 gate with enable1812Writes=false is refused (409).
      const sendRes = await call('POST', '/api/gates/5550181/send', { confirm: true });
      assert.equal(sendRes.status, 409);
      assert.match(dk.toText(sendRes.body.error), /enable1812Writes/i);

      // nextScheduledSend returns null for an 1812 gate when enable1812Writes=false, and returns a timestamp when true.
      await dk.saveSchedule(store, '5550181', 'admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '23:59',
        actions: ['send'],
        enabled: true,
      });
      assert.equal(await dk.nextScheduledSend(store, '5550181', { enable1812Writes: false }), null);
      assert.ok(await dk.nextScheduledSend(store, '5550181', { enable1812Writes: true }));
    }),
);

// ---------------------------------------------------------------------------------------------------------------
// 11. C-1(a): pulseRelay Unknown ('2') -> 502 with zero relay_timers rows & 409 on rs232/local_serial

test(
  '10b. a change of connection type with a relay hold recorded is judged by the family: network_tcp -> rs232 is refused on 1812 only',
  { timeout: 60000 },
  () =>
    withServer(async ({ app, store }) => {
      const tcp = {
        masterCode: '1234',
        dksUser: '',
        dksPassword: '',
        connType: 'network_tcp' as const,
        netHost: '192.168.1.50',
      };
      const s30 = await dk.registerGate(
        store,
        { ...tcp, phoneNumber: '5550131', systemFamily: 'series30' },
        'admin',
      );
      const s1812 = await dk.registerGate(
        store,
        { ...tcp, phoneNumber: '5550184', systemFamily: 'series1812' },
        'admin',
      );
      for (const rec of [s30, s1812])
        await dk.recordRelayHold(store, rec.phoneNumber, 1, new Date(Date.now() + 60_000), 'admin');
      const { context } = (app as unknown as { modules: { context: ContextModule } }).modules;
      const { connTypeChangeRefusal } = context;
      assert.equal(await connTypeChangeRefusal(s30, 'rs232'), null);
      assert.equal(
        await connTypeChangeRefusal(s1812, 'rs232'),
        'RS-232 Direct has no live relay control for this gate, so the app could not release a relay after the change. ' +
          `${dk.relayHoldRefusal([{ relay: 1, setBy: 'admin' }], await context.effectiveRelayLabels(s1812))}`,
      );
      assert.equal(await connTypeChangeRefusal(s1812, 'network_tcp'), null, 'the type is kept');
      await dk.clearRelayHold(store, s1812.phoneNumber, 1);
      assert.equal(await connTypeChangeRefusal(s1812, 'rs232'), null, 'no hold recorded');
    }),
);

test(
  '11. C-1(a): pulseRelay rejects Unknown (code 2) with 502 leaving zero relay_timers rows, and rejects 1812 rs232/local_serial with 409',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'admin',
      password: PW,
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    const cellRec = await dk.registerGate(
      store,
      {
        ...GATE,
        phoneNumber: '5550181',
        systemFamily: 'series1812',
        connType: 'dks_cellular',
      },
      'admin',
    );
    const rs232Rec = await dk.registerGate(
      store,
      {
        phoneNumber: '5550182',
        masterCode: '1234',
        dksUser: '',
        dksPassword: '',
        systemFamily: 'series1812',
        connType: 'rs232',
        serialDevice: '/dev/ttyUSB0',
      },
      'admin',
    );
    const localRec = await dk.registerGate(
      store,
      {
        phoneNumber: '5550183',
        masterCode: '1234',
        dksUser: '',
        dksPassword: '',
        systemFamily: 'series1812',
        connType: 'local_serial',
      },
      'admin',
    );

    let checkCalls = 0;
    let controlCalls = 0;
    const stubTransport: dk.GateTransport = {
      kind: 'soap',
      pull: async () => {
        throw new Error('unused');
      },
      push: async () => {
        throw new Error('unused');
      },
      checkRelays: async () => {
        checkCalls += 1;
        return [{ relay: 0, code: '2', state: 'Unknown' }];
      },
      controlRelays: async () => {
        controlCalls += 1;
        throw new Error('controlRelays must not be called');
      },
    };

    const jobs = createJobs({
      asGate: () => {
        throw new Error('unused');
      },
      capsOf: (g: { connType?: dk.ConnType; systemFamily: dk.SystemFamily }) =>
        dk.capabilitiesFor(
          { connType: g.connType ?? 'dks_cellular', systemFamily: g.systemFamily },
          { enable1812Writes: false },
        ),
      client: () => {
        throw new Error('unused');
      },
      config: { schedules: { checkSeconds: 30 } },
      defaults: {},
      effectiveRelayLabels: async () => ({}),
      emitWebhook: () => {},
      GATE_CONFIG_KEYS: [],
      gateAlert: async () => ({ emailed: 0, pushed: 0 }),
      gateEvents: createGateEventBus(),
      logged: () => () => {},
      notifyResidentCodeChanged: async () => {},
      prefsOf: async () => ({}),
      queueSnapshots: async () => ({}),
      refuseDuplicates: async () => {},
      scheduledSnapshots: async () => ({}),
      sendGateSyncPush: async () => {},
      serial: async (_phone: string, fn: () => Promise<unknown>) => fn(),
      siteNameOf: async () => 'Test Gate',
      store,
      transportFor: () => stubTransport,
    } as unknown as Parameters<typeof createJobs>[0]);

    const toGate = (rec: dk.GateRecord): Gate => ({
      ...rec,
      role: 'admin',
      actor: 'admin',
      user: rec.dksUser,
      password: rec.dksPassword,
      dir: path.join(os.tmpdir(), rec.phoneNumber),
    });

    try {
      const cellGate = toGate(cellRec);
      await assert.rejects(jobs.pulseRelay(cellGate, 0, 4), isHttpStatus(502));
      assert.equal(checkCalls, 1);
      assert.equal(controlCalls, 0);
      assert.equal(await jobs.accountBusy(cellGate), false);
      assert.equal(jobs.jobsIdle(), true);
      assert.equal(
        (await dk.one<{ c: number }>(store, 'SELECT COUNT(*)::int AS c FROM relay_timers'))?.c,
        0,
      );

      await assert.rejects(jobs.pulseRelay(toGate(rs232Rec), 0, 4), isHttpStatus(409));
      await assert.rejects(jobs.pulseRelay(toGate(localRec), 0, 4), isHttpStatus(409));
      assert.equal(checkCalls, 1);
      assert.equal(controlCalls, 0);
      assert.equal(
        (await dk.one<{ c: number }>(store, 'SELECT COUNT(*)::int AS c FROM relay_timers'))?.c,
        0,
      );
    } finally {
      await waitForAppIdle({ jobs });
    }
  }),
);

// ---------------------------------------------------------------------------------------------------------------
// 12. C-1(b): scheduled 'send' on series1812 with writes disabled records skip note

test(
  '12. C-1(b): scheduled send on series1812 with writesEnabled=false finishes done with skip note',
  { timeout: 30000 },
  () =>
    withServer(async ({ store, call }) => {
      await dk.registerGate(
        store,
        {
          ...GATE,
          phoneNumber: '5550181',
          systemFamily: 'series1812',
          connType: 'dks_cellular',
        },
        'admin',
      );
      const sch = await dk.saveSchedule(store, '5550181', 'admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '23:59',
        actions: ['send'],
        enabled: true,
      });
      assert.ok(sch);

      const runRes = await call('POST', `/api/gates/5550181/schedules/${sch.id}/run`, {});
      assert.equal(runRes.status, 202);

      let finished: Awaited<ReturnType<typeof dk.getSchedule>> = null;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const listRes = await call('GET', '/api/gates/5550181/schedules');
        assert.equal(listRes.status, 200);
        const item = (
          listRes.body.schedules as Array<{ id: string; lastRun: string | null; queued?: boolean }>
        ).find((s) => s.id === sch.id);
        if (item && item.lastRun && !item.queued) {
          finished = await dk.getSchedule(store, '5550181', sch.id);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(finished, 'scheduled run did not complete before timeout');
      assert.equal(finished.lastResult, 'done');
      assert.match(finished.lastError ?? '', /Send skipped: 1812 writes are disabled/);
    }),
);

// ---------------------------------------------------------------------------------------------------------------
// 13. C-1(c): noteKey disjointness across all 100 1812 resident/device slots

test('13. C-1(c): noteKey maps 01..50 -> 1..50 and dev-51..dev-100 -> 51..100 with 100 distinct outputs', () => {
  const seen = new Set<string>();
  for (let i = 1; i <= 50; i += 1) {
    const code = String(i).padStart(2, '0');
    const key = dk.noteKey(code);
    assert.equal(key, String(i), `noteKey(${code})`);
    seen.add(key);
  }
  for (let i = 51; i <= 100; i += 1) {
    const code = `dev-${i}`;
    const key = dk.noteKey(code);
    assert.equal(key, String(i), `noteKey(${code})`);
    seen.add(key);
  }
  assert.equal(seen.size, 100);
});

// ---------------------------------------------------------------------------------------------------------------
// 14. C-1(d): pre-upgrade schema.sql idempotent apply & deleteGateData cascade on gate_pull_archive_files

test('14. C-1(d): pre-upgrade schema.sql applies idempotently twice and deleteGateData cascades gate_pull_archive_files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-fam-upgrade-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const keyFile = path.join(dir, 'key');
  let setupPool: pg.Pool | null = new pg.Pool({ ...TEST_DB, options: `-c search_path=${schema}` });
  let store: dk.Store | null = null;
  let store2: dk.Store | null = null;
  try {
    await setupPool.query(`CREATE SCHEMA ${schema}`);
    // Pre-upgrade subset: managed_gates without system_family/board_info, gate_residents without slot_meta,
    // gate_working, and gate_pull_archive with NOT NULL legacy bytea columns and no system_family or child table.
    await setupPool.query(`
      CREATE TABLE managed_gates (
        phone TEXT PRIMARY KEY,
        master_code TEXT NOT NULL,
        dks_user TEXT NOT NULL,
        dks_password TEXT NOT NULL,
        added_by TEXT NOT NULL,
        added_at TIMESTAMPTZ NOT NULL,
        verified BOOLEAN NOT NULL DEFAULT true,
        conn_type TEXT NOT NULL DEFAULT 'dks_cellular',
        dks_phone TEXT, net_host TEXT, net_port INTEGER, serial_device TEXT, serial_baud INTEGER
      );
      CREATE TABLE gate_residents (
        phone TEXT NOT NULL CONSTRAINT gate_residents_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
        seq INTEGER NOT NULL, directory_code TEXT NOT NULL,
        type TEXT NOT NULL, name TEXT NOT NULL, hidden BOOLEAN NOT NULL, area_code TEXT NOT NULL, phone_number TEXT NOT NULL,
        entry_code TEXT NOT NULL, security_level INTEGER, floor INTEGER, elevator_ref INTEGER, entry_offset INTEGER,
        record_offset INTEGER, PRIMARY KEY (phone, seq)
      );
      CREATE TABLE gate_working (
        phone TEXT PRIMARY KEY CONSTRAINT gate_working_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
        dir_digits INTEGER NOT NULL, area_code_mode INTEGER NOT NULL,
        area_codes JSONB NOT NULL, middle_pointer TEXT NOT NULL, base_ok BOOLEAN NOT NULL, saved_at TIMESTAMPTZ NOT NULL,
        extra JSONB, sizes JSONB, conflicts JSONB NOT NULL DEFAULT '[]'
      );
      CREATE TABLE gate_pull_archive (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        phone TEXT NOT NULL CONSTRAINT gate_pull_archive_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
        pulled_at TIMESTAMPTZ NOT NULL, actor TEXT NOT NULL, hash TEXT NOT NULL,
        residents_count INTEGER NOT NULL, cards_count INTEGER NOT NULL,
        names_bin BYTEA NOT NULL, phone_bin BYTEA NOT NULL, cards_bin BYTEA NOT NULL
      );
    `);
    await setupPool.query(
      `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at)
       VALUES ('5550130', 'enc-mc', 'dksuser', 'enc-pw', 'admin', '2026-12-01T00:00:00Z')`,
    );
    await setupPool.query(
      `INSERT INTO gate_residents (phone, seq, directory_code, type, name, hidden, area_code, phone_number, entry_code)
       VALUES ('5550130', 0, '101', 'Resident', 'Smith, J', false, '214', '5550101', '4821')`,
    );
    const legacyArchive = await setupPool.query<{ id: number }>(
      `INSERT INTO gate_pull_archive (phone, pulled_at, actor, hash, residents_count, cards_count, names_bin, phone_bin, cards_bin)
       VALUES ('5550130', '2026-12-01T00:00:00Z', 'admin', $1, 1, 0, $2, $3, $4) RETURNING id`,
      [
        crypto.randomBytes(32).toString('hex'),
        Buffer.from('names'),
        Buffer.from('phone'),
        Buffer.from('cards'),
      ],
    );
    const legacyArchiveId = Number(must(legacyArchive.rows[0]).id);
    await setupPool.end();
    setupPool = null;

    // Apply current api/sql/schema.sql twice via openStore (simulates upgrade + restart).
    store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    store2 = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    await dk.closeStore(store2);
    store2 = null;

    // The added system_family columns carry the named three-family CHECK.
    assert.deepEqual(await systemFamilyChecks(store), [
      {
        tbl: 'gate_pull_archive',
        conname: 'gate_pull_archive_system_family_check',
        series4e: true,
      },
      { tbl: 'managed_gates', conname: 'managed_gates_system_family_check', series4e: true },
    ]);

    // Preserved defaults on pre-upgrade managed_gates row.
    const gateRow = await dk.one<{ system_family: string; board_info: unknown }>(
      store,
      'SELECT system_family, board_info FROM managed_gates WHERE phone = $1',
      ['5550130'],
    );
    assert.deepEqual(gateRow, { system_family: 'series30', board_info: null });
    assert.equal(await dk.getGateFamily(store, '5550130'), 'series30');

    // gate_residents gained nullable slot_meta; seeded resident row preserved.
    const resRow = await dk.one<{ directory_code: string; slot_meta: unknown }>(
      store,
      'SELECT directory_code, slot_meta FROM gate_residents WHERE phone = $1 AND seq = 0',
      ['5550130'],
    );
    assert.deepEqual(resRow, { directory_code: '101', slot_meta: null });

    // Pre-upgrade archive row migrated into gate_pull_archive_files and inline bytea columns dropped.
    const archRow = await dk.one<{ system_family: string; area_code_mode: number | null }>(
      store,
      'SELECT system_family, area_code_mode FROM gate_pull_archive WHERE id = $1',
      [legacyArchiveId],
    );
    assert.equal(archRow?.system_family, 'series30');
    assert.equal(archRow?.area_code_mode, 10);

    const legacyChildren = await dk.all<{ name: string; data: Buffer }>(
      store,
      'SELECT name, data FROM gate_pull_archive_files WHERE pull_id = $1 ORDER BY name',
      [legacyArchiveId],
    );
    assert.deepEqual(
      legacyChildren.map((row) => [row.name, row.data.toString('utf8')]),
      [
        ['cards.bin', 'cards'],
        ['names.bin', 'names'],
        ['phone.bin', 'phone'],
      ],
    );

    const droppedCols = await dk.all<{ column_name: string }>(
      store,
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'gate_pull_archive'
         AND column_name IN ('names_bin', 'phone_bin', 'cards_bin')`,
      [schema],
    );
    assert.deepEqual(droppedCols, []);

    const childTable = await dk.one<{ table_name: string }>(
      store,
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'gate_pull_archive_files'`,
      [schema],
    );
    assert.equal(childTable?.table_name, 'gate_pull_archive_files');

    // Child rows in gate_pull_archive_files cascade-delete when dk.deleteGateData removes the gate.
    const newArchive = await dk.one<{ id: number }>(
      store,
      `INSERT INTO gate_pull_archive
        (phone, system_family, pulled_at, actor, hash, residents_count, cards_count, area_code_mode)
       VALUES ('5550130', 'series30', '2026-12-05T12:00:00Z', 'admin', $1, 1, 0, 255) RETURNING id`,
      [crypto.randomBytes(32).toString('hex')],
    );
    const pullId = Number(must(newArchive).id);
    await dk.run(
      store,
      'INSERT INTO gate_pull_archive_files (pull_id, name, data) VALUES ($1, $2, $3), ($1, $4, $5)',
      [
        pullId,
        'names.bin',
        dk.encryptBytes(store, Buffer.from('n')),
        'phone.bin',
        dk.encryptBytes(store, Buffer.from('p')),
      ],
    );
    assert.equal(
      (
        await dk.one<{ c: number }>(
          store,
          'SELECT COUNT(*)::int AS c FROM gate_pull_archive_files WHERE pull_id = $1',
          [pullId],
        )
      )?.c,
      2,
    );

    await dk.deleteGateData(store, '5550130');
    assert.equal(
      (
        await dk.one<{ c: number }>(
          store,
          'SELECT COUNT(*)::int AS c FROM gate_pull_archive_files WHERE pull_id = $1',
          [pullId],
        )
      )?.c,
      0,
    );
    assert.equal(
      (
        await dk.one<{ c: number }>(
          store,
          'SELECT COUNT(*)::int AS c FROM gate_pull_archive WHERE phone = $1',
          ['5550130'],
        )
      )?.c,
      0,
    );
  } finally {
    if (setupPool) await setupPool.end().catch(() => {});
    if (store2) await dk.closeStore(store2).catch(() => {});
    if (store) {
      await store.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await dk.closeStore(store).catch(() => {});
    } else {
      const cleanup = new pg.Pool(TEST_DB);
      try {
        await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await cleanup.end();
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The CHECK constraints on system_family of the store's own two tables.
const systemFamilyChecks = (store: dk.Store) =>
  dk.all<{ tbl: string; conname: string; series4e: boolean }>(
    store,
    `SELECT t.tbl, c.conname, pg_get_constraintdef(c.oid) LIKE '%''series4e''%' AS series4e
   FROM unnest(ARRAY['managed_gates', 'gate_pull_archive']) AS t(tbl)
   JOIN pg_constraint c ON c.conrelid = to_regclass(t.tbl) AND c.contype = 'c' AND pg_get_constraintdef(c.oid) LIKE '%system_family%' AND pg_get_constraintdef(c.oid) NOT LIKE '%area_code_mode%' AND pg_get_constraintdef(c.oid) NOT LIKE '%dk_cloud_enabled%'
   ORDER BY t.tbl, c.conname`,
  );

test('14b. schema.sql: a system_family column without a CHECK gets the named one; a two-family CHECK is replaced, once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-fam-check-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const keyFile = path.join(dir, 'key');
  const setupPool = new pg.Pool({ ...TEST_DB, options: `-c search_path=${schema}` });
  let store: dk.Store | null = null;
  try {
    await setupPool.query(`CREATE SCHEMA ${schema}`);
    await setupPool.query(`
      CREATE TABLE managed_gates (
        phone TEXT PRIMARY KEY, master_code TEXT NOT NULL, dks_user TEXT NOT NULL, dks_password TEXT NOT NULL,
        added_by TEXT NOT NULL, added_at TIMESTAMPTZ NOT NULL, verified BOOLEAN NOT NULL DEFAULT true,
        conn_type TEXT NOT NULL DEFAULT 'dks_cellular', system_family TEXT NOT NULL DEFAULT 'series30',
        dks_phone TEXT, net_host TEXT, net_port INTEGER, serial_device TEXT, serial_baud INTEGER
      );
      CREATE TABLE gate_pull_archive (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        phone TEXT NOT NULL CONSTRAINT gate_pull_archive_phone_fkey REFERENCES managed_gates(phone) ON DELETE CASCADE,
        system_family TEXT NOT NULL DEFAULT 'series30' CHECK (system_family IN ('series30', 'series1812')),
        pulled_at TIMESTAMPTZ NOT NULL, actor TEXT NOT NULL, hash TEXT NOT NULL,
        residents_count INTEGER NOT NULL, cards_count INTEGER NOT NULL,
        names_bin BYTEA NOT NULL, phone_bin BYTEA NOT NULL, cards_bin BYTEA NOT NULL
      );
    `);
    assert.deepEqual(await systemFamilyChecks({ db: setupPool } as unknown as dk.Store), [
      {
        tbl: 'gate_pull_archive',
        conname: 'gate_pull_archive_system_family_check',
        series4e: false,
      },
    ]);

    store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    const after = [
      {
        tbl: 'gate_pull_archive',
        conname: 'gate_pull_archive_system_family_check',
        series4e: true,
      },
      { tbl: 'managed_gates', conname: 'managed_gates_system_family_check', series4e: true },
    ];
    assert.deepEqual(await systemFamilyChecks(store), after);
    await dk.closeStore(store);
    store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    assert.deepEqual(await systemFamilyChecks(store), after);

    await dk.run(
      store,
      `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, system_family)
      VALUES ('5550140', 'mc', 'u', 'p', 'admin', now(), 'series4e')`,
    );
    await assert.rejects(
      dk.run(
        store,
        `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, system_family)
      VALUES ('5550141', 'mc', 'u', 'p', 'admin', now(), 'series40')`,
      ),
      /system_family_check/,
    );
  } finally {
    await setupPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await setupPool.end().catch(() => {});
    if (store) await dk.closeStore(store).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// 15. C-1(e): pending (verified = false) 1812 onboarding resolves getGateFamily / getGateAuthMeta

test(
  '15. C-1(e): beginAddGate staged (verified=false) 1812 gate is hidden from getGate but resolves via getGateFamily & getGateAuthMeta',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'admin',
      password: PW,
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.beginAddGate(
      store,
      {
        ...GATE,
        phoneNumber: '5550185',
        systemFamily: 'series1812',
        connType: 'dks_cellular',
      },
      'admin',
    );

    assert.equal(await dk.getGate(store, '5550185'), null);
    assert.equal(await dk.getGateFamily(store, '5550185'), 'series1812');

    const meta = await dk.getGateAuthMeta(store, '5550185');
    assert.ok(meta);
    assert.equal(meta.systemFamily, 'series1812');
    assert.equal(meta.masterCode, GATE.masterCode);

    await assert.rejects(
      () => dk.getGateFamily(store, '5559999'),
      (err: Error & { status?: number }) => err.status === 404,
    );
    assert.equal(await dk.getGateAuthMeta(store, '5559999'), null);
  }),
);
