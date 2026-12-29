// Run with: node --test test/series1812-routes-portal.test.ts
// DoorKing 1812 Resident Portal route tests: GET /portal/me, POST /portal/buzz, POST /portal/visibility,
// POST /portal/reroll-code, nextScheduledSend, device-only binding rejection, and phone change requests.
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
import {
  ACTIVE_FC_OFFSET,
  ALLOW_TT_OFFSET,
  ANSWER_IN_OFFSET,
  ANSWER_ON_RINGS_OFFSET,
  blankData1812,
  CALL_WAITING_OFFSET,
  CALLER_ID_ENABLED_OFFSET,
  DATA1812_FILE,
  DIAL_AFTER_OFFSET,
  DOUBLE_RING_OFFSET,
  EMAIL_AUTH_OFFSET,
  EMAIL_DSBL_OFFSET,
  EMAIL_SMTP_PORT_OFFSET,
  encodeMasterCode1812,
  EXPANSION_RELAY_COUNT_OFFSET,
  GMT_OFFSET_OFFSET,
  HANG_UP_OFFSET,
  INTERCOM_MODE_OFFSET,
  MASTER_CODE_NEEDED_OFFSET,
  NUMBER_RINGS_OFFSET,
  OVERRIDE_SEC_OFFSET,
  REBOOT_REQUIRED_OFFSET,
  RELAY_COUNT,
  RELAY_STRIDE,
  RELAY_TONE_NONE,
  RELAYS_OFFSET,
  SHARED_OFFSET,
  SLAVE_MODE_OFFSET,
  STRIKE_TIME_MIN_OFFSET,
  STRIKE_TIME_TRIES_OFFSET,
  SYSTEM_ATT_NUM_OFFSET,
  TALK_TIME_OFFSET,
  TCP_SUPPORT_OFFSET,
  TX_NOTIFY_COUNT,
  TX_NOTIFY_OFFSET,
} from '../src/board-1812.ts';
import { addEntry1812 } from '../src/residents-1812.ts';
import { Application } from '../web/app.ts';

const PW = 'correct horse battery staple';
const GATE_PHONE = '5550181';
const GATE_RS232 = '5550182';

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as { database?: Record<string, unknown> };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-1812-portal-db-'));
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

function freePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const srv = net.createServer();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const addr = srv.address() as net.AddressInfo;
    srv.close(() => resolve(addr.port));
  });
  return promise;
}

function make1812Image({ expansionRelays = 2 }: { expansionRelays?: number } = {}): Buffer {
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
  encodeMasterCode1812(buf, '0007');
  buf[DOUBLE_RING_OFFSET] = 0;
  buf[CALL_WAITING_OFFSET] = 0;
  buf[ALLOW_TT_OFFSET] = 1;
  buf[DIAL_AFTER_OFFSET] = 0;
  buf[TALK_TIME_OFFSET] = 60;
  buf[NUMBER_RINGS_OFFSET] = 4;
  buf[HANG_UP_OFFSET] = 3;
  buf[OVERRIDE_SEC_OFFSET] = 0;
  buf[ANSWER_IN_OFFSET] = 0;
  buf[ANSWER_ON_RINGS_OFFSET] = 2;
  buf[MASTER_CODE_NEEDED_OFFSET] = 1;
  buf[SHARED_OFFSET] = 0;
  buf[SYSTEM_ATT_NUM_OFFSET] = 5;
  buf[INTERCOM_MODE_OFFSET] = 0;
  buf[TCP_SUPPORT_OFFSET] = 1;
  buf[ACTIVE_FC_OFFSET] = 0;
  buf[STRIKE_TIME_TRIES_OFFSET] = 3;
  buf[SLAVE_MODE_OFFSET] = 1;
  buf[STRIKE_TIME_MIN_OFFSET] = 2;
  buf.writeUInt16LE(587, EMAIL_SMTP_PORT_OFFSET);
  buf.fill(0, TX_NOTIFY_OFFSET, TX_NOTIFY_OFFSET + TX_NOTIFY_COUNT);
  buf[GMT_OFFSET_OFFSET] = 0;
  buf[EMAIL_AUTH_OFFSET] = 0;
  buf[EMAIL_DSBL_OFFSET] = 0;
  buf[REBOOT_REQUIRED_OFFSET] = 0;
  buf[CALLER_ID_ENABLED_OFFSET] = 1;
  buf[EXPANSION_RELAY_COUNT_OFFSET] = expansionRelays;
  for (let i = 0; i < RELAY_COUNT; i++) {
    const off = RELAYS_OFFSET + i * RELAY_STRIDE;
    buf[off + 0x0f] = 5;
    buf[off + 0x10] = RELAY_TONE_NONE;
    buf[off + 0x11] = RELAY_TONE_NONE;
    buf[off + 0x12] = RELAY_TONE_NONE;
    buf[off + 0x13] = RELAY_TONE_NONE;
  }
  buf.write('Main Gate', RELAYS_OFFSET, 'ascii');
  buf.write('Pedestrian', RELAYS_OFFSET + 1 * RELAY_STRIDE, 'ascii');
  buf.write('South Gate', RELAYS_OFFSET + 3 * RELAY_STRIDE, 'ascii');

  // Slot 0 ('01', DirCode 1): access_code resident (cannot have phone)
  buf = addEntry1812(buf, {
    directoryCode: '01',
    name: 'Alice One',
    devType: 'access_code',
    deviceNumber: '12345',
    timeZones: [0],
    relayMode: 'momentary',
  });
  // Slot 23 ('24', DirCode 24): card resident (can have phone, cannot reroll code)
  buf = addEntry1812(buf, {
    directoryCode: '24',
    name: 'Bob Card',
    phone: '555-0199',
    devType: 'card',
    deviceNumber: '4242',
    timeZones: [0],
    relayMode: 'momentary',
  });
  // Slot 24 ('25', DirCode 25): access_code resident (can have phone AND reroll code)
  buf = addEntry1812(buf, {
    directoryCode: '25',
    name: 'Carol Access',
    phone: '1-800-555-0125*9',
    devType: 'access_code',
    deviceNumber: '54321',
    timeZones: [0],
    relayMode: 'momentary',
  });
  // Slot 50 ('dev-51', device-only): card
  buf = addEntry1812(buf, {
    slotIndex: 50,
    name: 'Fob 51',
    devType: 'card',
    deviceNumber: '7777',
    timeZones: [0],
    relayMode: 'momentary',
  });
  return buf;
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

interface SoapCall {
  action: string;
  body: string;
}

async function startMockSoapServer(): Promise<{
  url: string;
  calls: SoapCall[];
  close: () => Promise<void>;
}> {
  const calls: SoapCall[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const action = String(req.headers.soapaction || '').replace(/"/g, '');
      calls.push({ action, body: raw });
      let resultTag = 'UnknownResult';
      let resultVal = '';
      if (action.includes('GetRelays1812')) {
        resultTag = 'GetRelays1812Result';
        resultVal = '000000000000'; // all relays off, no error
      } else if (action.includes('SetRelays1812')) {
        resultTag = 'SetRelays1812Result';
        resultVal = 'OK';
      }
      const xml =
        `<?xml version="1.0" encoding="utf-8"?>` +
        `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">` +
        `<soap:Body><${resultTag}>${resultVal}</${resultTag}></soap:Body></soap:Envelope>`;
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
      res.end(xml);
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const addr = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/DkWebService.asmx`,
    calls,
    close: () => {
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      return closed.promise;
    },
  };
}

async function withServer(
  soapUrl: string,
  fn: (ctx: {
    store: dk.Store;
    call: (
      method: string,
      url: string,
      opts?: { cookie?: string; body?: Record<string, unknown> },
    ) => Promise<Reply>;
    adminCookie: string;
  }) => Promise<void>,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-1812-portal-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const port = await freePort();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: { port, publicHost: 'hub.example.com' },
      dks: { url: soapUrl, enable1812Writes: false },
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
  const adminCookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;

  const call = (
    method: string,
    url: string,
    opts: { cookie?: string; body?: Record<string, unknown> } = {},
  ): Promise<Reply> => {
    const { promise, resolve, reject } = Promise.withResolvers<Reply>();
    const payload = opts.body === undefined ? null : JSON.stringify(opts.body);
    const headers: Record<string, string | number> = {
      Host: 'hub.example.com',
      Cookie: opts.cookie || adminCookie,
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
    return promise;
  };

  try {
    await fn({ store, call, adminCookie });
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

async function seed1812Gate(store: dk.Store, phone: string, connType: dk.ConnType, image: Buffer) {
  await dk.registerGate(
    store,
    {
      phoneNumber: phone,
      masterCode: '0007',
      dksUser: 'dksuser',
      dksPassword: 'dks-secret',
      connType,
      systemFamily: 'series1812',
      ...(connType === 'rs232' ? { serialDevice: '/dev/ttyUSB0' } : {}),
    },
    'admin',
  );
  await dk.setGateBoardInfo(store, phone, { boardId: 1971, fwRev: 18, compatSuffix: '' });
  await dk.applyPull(store, phone, { [DATA1812_FILE]: image }, null);
  await dk.setPrefs(store, phone, {
    residentPortal: {
      enabled: true,
      buzzEnabled: true,
      buzzRelays: [0, 1, 2, 3, 4, 5, 6, 7],
      pulseSeconds: 2,
      maxRerollsPerDay: 2,
      allowRequests: true,
      autoSendReroll: true,
      autoSendVisibility: true,
    },
  });
}

test('Series 1812 portal routes: /me, /visibility, /buzz, /reroll-code, nextScheduledSend, binding, and phone requests', async () => {
  const soap = await startMockSoapServer();
  try {
    await withServer(soap.url, async ({ store, call, adminCookie }) => {
      const image = make1812Image({ expansionRelays: 2 }); // built-in 2 + 2 expansion => relays 0..3 openable
      await seed1812Gate(store, GATE_PHONE, 'dks_cellular', image);
      await seed1812Gate(store, GATE_RS232, 'rs232', image);

      // Seed an enabled 'send' schedule so we prove nextScheduledSend still returns null while writesEnabled=false.
      await dk.run(
        store,
        `INSERT INTO schedules (id, phone, username, data, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          'sched-send-1',
          GATE_PHONE,
          'admin',
          JSON.stringify({
            name: 'Nightly',
            enabled: true,
            actions: ['send'],
            days: [0, 1, 2, 3, 4, 5, 6],
            time: '03:00',
            timeZone: 'UTC',
          }),
          new Date().toISOString(),
        ],
      );

      assert.equal(
        await dk.nextScheduledSend(store, GATE_PHONE, { enable1812Writes: false }),
        null,
      );

      // Device-only slot binding MUST be rejected with 400 (by dev-key, numeric 51..100, and slot_meta.deviceOnly).
      for (const badCode of ['dev-51', '51', 'dev-100']) {
        await assert.rejects(
          () =>
            dk.syncResidentPortal(store, {
              phone: GATE_PHONE,
              code: badCode,
              email: 'fob@example.test',
              enabled: true,
              actor: { kind: 'user', username: 'admin' },
            }),
          (err: unknown) =>
            err instanceof Error && (err as Error & { status?: number }).status === 400,
          `expected 400 for device-only slot ${badCode}`,
        );
      }

      // Bind three resident slots: '01' (DirCode 1, access_code), '24' (DirCode 24, card), '25' (DirCode 25, access_code).
      const u01 = await dk.syncResidentPortal(store, {
        phone: GATE_PHONE,
        code: '01',
        email: 'alice@example.test',
        enabled: true,
        actor: { kind: 'user', username: 'admin' },
      });
      const u24 = await dk.syncResidentPortal(store, {
        phone: GATE_PHONE,
        code: '24',
        email: 'bob@example.test',
        enabled: true,
        actor: { kind: 'user', username: 'admin' },
      });
      const u25 = await dk.syncResidentPortal(store, {
        phone: GATE_PHONE,
        code: '25',
        email: 'carol@example.test',
        enabled: true,
        actor: { kind: 'user', username: 'admin' },
      });
      const cookie01 = `sid=${await dk.createSession(store, must(must(u01.record).username), { strong: true })}`;
      const cookie24 = `sid=${await dk.createSession(store, must(must(u24.record).username), { strong: true })}`;
      const cookie25 = `sid=${await dk.createSession(store, must(must(u25.record).username), { strong: true })}`;

      // 1. GET /portal/me exposes systemFamily, boardInfo, capabilities, bounded buzzRelays, raw phone, card, null nextScheduledSend.
      const me24 = await call('GET', `/api/portal/gates/${GATE_PHONE}/me`, { cookie: cookie24 });
      assert.equal(me24.status, 200);
      const gateObj = me24.body.gate as Record<string, unknown>;
      assert.equal(gateObj.systemFamily, 'series1812');
      assert.deepEqual(gateObj.boardInfo, { boardId: 1971, fwRev: 18, compatSuffix: '' });

      const caps = gateObj.capabilities as Record<string, unknown>;
      assert.equal(caps.supportsHiddenDirectory, false);
      assert.equal(caps.writesEnabled, false);
      assert.equal(caps.entryCodeDigits, 5);
      const portalObj = me24.body.portal as Record<string, unknown>;
      assert.deepEqual(portalObj.buzzRelays, [0, 1, 2, 3]);
      const unitObj = me24.body.unit as Record<string, unknown>;
      assert.equal(unitObj.phone, '555-0199');
      assert.deepEqual(
        (unitObj.cards as Array<{ number: string }>).map((c) => c.number),
        ['4242'],
      );
      const rerollObj = me24.body.reroll as Record<string, unknown>;
      assert.equal(rerollObj.nextScheduledSend, null);

      const me25 = await call('GET', `/api/portal/gates/${GATE_PHONE}/me`, { cookie: cookie25 });
      assert.equal(me25.status, 200);
      assert.equal((me25.body.unit as Record<string, unknown>).phone, '1-800-555-0125*9');

      // 2. POST /portal/visibility -> 409 plain English on 1812.
      const vis = await call('POST', `/api/portal/gates/${GATE_PHONE}/visibility`, {
        cookie: cookie25,
        body: { hidden: true },
      });
      assert.equal(vis.status, 409);
      assert.match(dk.toText(vis.body.error || ''), /1812/i);

      // 3. POST /portal/buzz -> 409 on rs232, 403 outside expansion relays, 200 on valid 1812 cellular relay.
      const buzzRs232 = await call('POST', `/api/portal/gates/${GATE_RS232}/buzz`, {
        cookie: adminCookie,
        body: { relay: 0 },
      });
      assert.equal(buzzRs232.status, 409);

      const buzzOutOfRange = await call('POST', `/api/portal/gates/${GATE_PHONE}/buzz`, {
        cookie: cookie25,
        body: { relay: 4 },
      });
      assert.equal(buzzOutOfRange.status, 403);

      const buzzOk = await call('POST', `/api/portal/gates/${GATE_PHONE}/buzz`, {
        cookie: cookie25,
        body: { relay: 3 },
      });
      assert.equal(buzzOk.status, 200);
      assert.equal(buzzOk.body.ok, true);
      assert.ok(soap.calls.some((c) => c.action.includes('GetRelays1812')));
      assert.ok(soap.calls.some((c) => c.action.includes('SetRelays1812')));

      // 4. POST /portal/reroll-code -> 409 for card slot, 200 with 5-digit code (no auto-send) for access_code slot.
      const rerollCard = await call('POST', `/api/portal/gates/${GATE_PHONE}/reroll-code`, {
        cookie: cookie24,
        body: {},
      });
      assert.equal(rerollCard.status, 409);
      assert.match(dk.toText(rerollCard.body.error || ''), /card/i);

      const rerollOk = await call('POST', `/api/portal/gates/${GATE_PHONE}/reroll-code`, {
        cookie: cookie25,
        body: {},
      });
      assert.equal(rerollOk.status, 200);
      assert.match(dk.toText(rerollOk.body.entryCode || ''), /^\d{5}$/);
      assert.equal(rerollOk.body.syncedToGate, false);
      assert.equal(rerollOk.body.nextScheduledSend, null);

      // 5. Phone change requests: reject DirCode 1..23, reject > 20 chars / invalid chars, accept raw 20-char phone on DirCode 24..50.
      const reqDir1 = await call('POST', `/api/portal/gates/${GATE_PHONE}/requests`, {
        cookie: cookie01,
        body: { kind: 'phone', payload: { phone: '555-0101' } },
      });
      assert.equal(reqDir1.status, 400);
      assert.match(dk.toText(reqDir1.body.error || ''), /24\.\.50/);

      const reqTooLong = await call('POST', `/api/portal/gates/${GATE_PHONE}/requests`, {
        cookie: cookie25,
        body: { kind: 'phone', payload: { phone: '123456789012345678901' } },
      });
      assert.equal(reqTooLong.status, 400);

      const reqBadChars = await call('POST', `/api/portal/gates/${GATE_PHONE}/requests`, {
        cookie: cookie25,
        body: { kind: 'phone', payload: { phone: '555-0125 ext 9' } },
      });
      assert.equal(reqBadChars.status, 400);

      const rawPhone = '1-800-555-0199*12#()';
      assert.equal(rawPhone.length, 20);
      const reqOk = await call('POST', `/api/portal/gates/${GATE_PHONE}/requests`, {
        cookie: cookie25,
        body: { kind: 'phone', payload: { phone: rawPhone } },
      });
      assert.equal(reqOk.status, 201);
      const reqId = Number((reqOk.body.request as Record<string, unknown>).id);
      assert.ok(reqId > 0);

      // Approve phone request -> writes raw 20-char phone into data1812.bin working copy.
      const reviewOk = await call(
        'POST',
        `/api/gates/${GATE_PHONE}/resident-requests/${reqId}/review`,
        {
          cookie: adminCookie,
          body: { decision: 'approved', apply: true },
        },
      );
      assert.equal(reviewOk.status, 200);
      const working = await dk.loadWorkingState(store, GATE_PHONE);
      const updatedUnit = working?.state.residents.find((r) => r.directoryCode === '25');
      assert.equal(updatedUnit?.phone, rawPhone);
      assert.equal(updatedUnit?.areaCode, '');
    });
  } finally {
    await soap.close();
  }
});
