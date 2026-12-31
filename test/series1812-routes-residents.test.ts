// Run with: node --test test/series1812-routes-residents.test.ts
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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
  DATA1812_SIZE,
  DIAL_AFTER_OFFSET,
  DOUBLE_RING_OFFSET,
  DSL_PASSWORD_OFFSET,
  DSL_PASSWORD_SIZE,
  EMAIL_AUTH_OFFSET,
  EMAIL_DSBL_OFFSET,
  EMAIL_SMTP_PORT_OFFSET,
  encodeCellPass1812,
  encodeMasterCode1812,
  EXPANSION_RELAY_COUNT_OFFSET,
  FLASH_CODE_COUNT,
  FLASH_CODE_STRIDE,
  FLASH_CODE_TZ_MORH_OFF,
  FLASH_CODES_OFFSET,
  GMT_OFFSET_OFFSET,
  HANG_UP_OFFSET,
  INTERCOM_MODE_OFFSET,
  MASTER_CODE_NEEDED_OFFSET,
  NUMBER_RINGS_OFFSET,
  OVERRIDE_SEC_OFFSET,
  PASSWORD_OFFSET,
  PASSWORD_SIZE,
  REBOOT_REQUIRED_OFFSET,
  RELAY_COUNT,
  RELAY_NAME_SIZE,
  RELAY_STRIDE,
  RELAY_TONE_NONE,
  RELAYS_OFFSET,
  RESIDENT_DEVICE_OFF,
  SHARED_OFFSET,
  SLAVE_MODE_OFFSET,
  slotOffset1812,
  STRIKE_TIME_MIN_OFFSET,
  STRIKE_TIME_TRIES_OFFSET,
  SYSTEM_ATT_NUM_OFFSET,
  TALK_TIME_OFFSET,
  TCP_SUPPORT_OFFSET,
  TX_NOTIFY_COUNT,
  TX_NOTIFY_OFFSET,
  writeAscii1812,
} from '../src/board-1812.ts';
import { RCV_1812_RECORD_SIZE } from '../src/board-1812-events.ts';
import { addEntry1812, isSlotEmpty1812, residentRows1812 } from '../src/residents-1812.ts';
import { applySettings1812 } from '../src/settings-1812.ts';
import { createEditing, loadData } from '../web/editing.ts';
import { relaysRoutes } from '../web/routes/relays.ts';
import { residentsRoutes } from '../web/routes/residents.ts';
import { workingCopyRoutes } from '../web/routes/working-copy.ts';
import type { GatePrefs, ResidentRow } from '../src/types.ts';
import type { ContextModule, Gate, Reply, Session } from '../web/context.ts';
import type { Modules } from '../web/modules.ts';
import type { Route } from '../web/routing.ts';

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as { database?: Record<string, unknown> };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-1812-routes-db-'));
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-1812-routes-'));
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

function make1812Image(): Buffer {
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
  buf[DOUBLE_RING_OFFSET] = 0;
  buf[CALL_WAITING_OFFSET] = 0;
  buf[ALLOW_TT_OFFSET] = 1;
  buf[DIAL_AFTER_OFFSET] = 0;
  buf[TALK_TIME_OFFSET] = 60;
  buf[NUMBER_RINGS_OFFSET] = 4;
  buf[HANG_UP_OFFSET] = 3;
  buf[OVERRIDE_SEC_OFFSET] = 0;
  buf[ANSWER_IN_OFFSET] = 0;
  buf[ANSWER_ON_RINGS_OFFSET] = 3;
  buf[MASTER_CODE_NEEDED_OFFSET] = 1;
  buf[SHARED_OFFSET] = 0;
  buf[SYSTEM_ATT_NUM_OFFSET] = 5;
  buf[INTERCOM_MODE_OFFSET] = 0;
  buf[TCP_SUPPORT_OFFSET] = 1;
  writeAscii1812(buf, PASSWORD_OFFSET, PASSWORD_SIZE, 'oldpw1');
  buf[ACTIVE_FC_OFFSET] = 0;
  buf[STRIKE_TIME_TRIES_OFFSET] = 3;
  buf[SLAVE_MODE_OFFSET] = 1;
  buf[STRIKE_TIME_MIN_OFFSET] = 2;
  buf.writeUInt16LE(587, EMAIL_SMTP_PORT_OFFSET);
  buf.fill(0, TX_NOTIFY_OFFSET, TX_NOTIFY_OFFSET + TX_NOTIFY_COUNT);
  buf[GMT_OFFSET_OFFSET] = 0xfa; // -6
  buf[EMAIL_AUTH_OFFSET] = 1;
  writeAscii1812(buf, DSL_PASSWORD_OFFSET, DSL_PASSWORD_SIZE, encodeCellPass1812('OldDsl1'));
  buf[EMAIL_DSBL_OFFSET] = 0;
  buf[REBOOT_REQUIRED_OFFSET] = 0;
  buf[CALLER_ID_ENABLED_OFFSET] = 1;
  buf[EXPANSION_RELAY_COUNT_OFFSET] = 6;
  for (let i = 0; i < RELAY_COUNT; i++) {
    const off = RELAYS_OFFSET + i * RELAY_STRIDE;
    buf[off + 0x0f] = 5;
    buf[off + 0x10] = RELAY_TONE_NONE;
    buf[off + 0x11] = RELAY_TONE_NONE;
    buf[off + 0x12] = RELAY_TONE_NONE;
    buf[off + 0x13] = RELAY_TONE_NONE;
  }
  for (let i = 0; i < FLASH_CODE_COUNT; i++) {
    buf[FLASH_CODES_OFFSET + i * FLASH_CODE_STRIDE + FLASH_CODE_TZ_MORH_OFF] = 0;
  }
  writeAscii1812(buf, RELAYS_OFFSET, RELAY_NAME_SIZE, 'Main Gate');
  writeAscii1812(buf, RELAYS_OFFSET + RELAY_STRIDE, RELAY_NAME_SIZE, 'Side Gate');
  buf[RELAYS_OFFSET + 0x10] = 9;
  buf = addEntry1812(buf, {
    slotIndex: 0,
    name: 'Alice One',
    devType: 'access_code',
    deviceNumber: '00123',
  });
  buf = addEntry1812(buf, {
    slotIndex: 23,
    name: 'Bob Two',
    phone: '555-0102',
    devType: 'card',
    deviceNumber: '42001',
  });
  buf = addEntry1812(buf, {
    slotIndex: 50,
    name: 'Fob',
    devType: 'transmitter',
    deviceNumber: '9001',
  });
  return buf;
}

function findRoute(routes: Route[], method: string, suffix: string): Route {
  const found = routes.find((r) => r.method === method && r.pattern.endsWith(suffix));
  assert.ok(found, `Missing route ${method} *${suffix}`);
  return found;
}

function makeFakeReply() {
  let statusCode = 200;
  const headers: Record<string, string> = {};
  let payload: unknown = null;
  const reply = {
    code(code: number) {
      statusCode = code;
      return reply;
    },
    header(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return reply;
    },
    type(value: string) {
      headers['content-type'] = value;
      return reply;
    },
    send(body: unknown) {
      payload = body;
      return reply;
    },
    get status() {
      return statusCode;
    },
    get headers() {
      return headers;
    },
    get payload() {
      return payload;
    },
  };
  return reply;
}

async function setupHarness(
  store: dk.Store,
  opts: {
    phone?: string;
    connType?: dk.ConnType;
    boardInfo?: dk.BoardInfo | null;
    relayStatus?: dk.RelayStatus[];
    enable1812Writes?: boolean;
    skipCreateUser?: boolean;
  } = {},
) {
  const phone = opts.phone ?? '5550191';
  const connType = opts.connType ?? 'dks_cellular';
  if (!opts.skipCreateUser) {
    await dk.createUser(store, {
      username: 'admin',
      password: 'StrongTestPassword!1',
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
  }
  const gateRecord = await dk.registerGate(
    store,
    {
      phoneNumber: phone,
      masterCode: '1234',
      dksUser: 'u',
      dksPassword: 'p',
      systemFamily: 'series1812',
      connType,
      ...(connType === 'network_tcp' ? { netHost: '192.0.2.10', netPort: 1500 } : {}),
      ...(connType === 'rs232' ? { serialDevice: '/dev/ttyUSB0' } : {}),
    },
    'admin',
  );
  if (opts.boardInfo) await dk.setGateBoardInfo(store, phone, opts.boardInfo);
  await dk.applyPull(
    store,
    phone,
    { [DATA1812_FILE]: make1812Image() },
    null,
    new Date('2026-12-01T10:00:00Z'),
  );

  const gate: Gate = {
    ...gateRecord,
    role: 'admin',
    actor: 'admin',
    user: gateRecord.dksUser,
    password: gateRecord.dksPassword,
    dir: '',
    masterCode: '1234',
    boardInfo: opts.boardInfo ?? null,
  };
  const session = { user: 'admin', via: 'web' } as unknown as Session;
  const serial = <T>(_p: string, fn: () => Promise<T>) => fn();
  const effectiveRelayLabels = async (target: Gate | string, extra?: { prefs?: GatePrefs }) => {
    const targetPhone = typeof target === 'string' ? target : target.phoneNumber;
    const files = await dk.readCacheFiles(store, targetPhone).catch(() => null);
    const working = files?.[DATA1812_FILE]?.data
      ? { [DATA1812_FILE]: files[DATA1812_FILE].data }
      : null;
    return dk.getFamilyAdapter('series1812').relays.relayLabels(working, extra?.prefs);
  };
  const context = {
    store,
    serial,
    asGate: (rec: dk.GateRecord, role: dk.GateRole, actor: string): Gate => ({
      ...rec,
      role,
      actor,
      user: rec.dksUser,
      password: rec.dksPassword,
      dir: '',
    }),
    prefsOf: (p: string) => dk.getPrefs(store, p),
    capsOf: (g: Gate) =>
      dk.capabilitiesFor(g, { enable1812Writes: opts.enable1812Writes ?? false }),
    baseCapsOf: (g: Gate) =>
      dk.capabilitiesFor(g, { enable1812Writes: opts.enable1812Writes ?? false }),
    effectiveRelayLabels,
    AREA_CODE_SETTINGS: ['10 Area Codes', '255 Area Codes'],
    areaCodesFallback: () => '255 Area Codes',
    GATE_CONFIG_KEYS: ['accountNumber', 'siteName', 'areaCodes', 'antiPassBack'],
    logged: () => () => {},
    objectField: (body: Record<string, unknown>, key: string) => {
      const value = body[key];
      return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
    },
    openableRelaysFor: async (g: Gate, prefs?: GatePrefs) => {
      const base = await dk.readBaseFiles(store, g.phoneNumber);
      const caps = dk.capabilitiesFor(g, { enable1812Writes: opts.enable1812Writes ?? false });
      return dk
        .getFamilyAdapter(g.systemFamily)
        .relays.openableRelays(base?.files ?? null, prefs, caps);
    },
    transportFor: () => ({
      checkRelays: async () =>
        opts.relayStatus ?? [
          { relay: 0, code: '1', state: 'On' },
          { relay: 1, code: '2', state: 'Unknown' },
        ],
      controlRelays: async (desired: Record<string, boolean>) => ({
        reply: 'OK',
        settings: JSON.stringify(desired),
        after: Object.entries(desired).map(([k, on]) => ({
          relay: Number(k),
          code: on ? '1' : '0',
          state: on ? 'On' : 'Off',
        })),
      }),
    }),
    config: { dks: { enable1812Writes: opts.enable1812Writes ?? false } },
  } as unknown as ContextModule;
  const editing = createEditing(context);
  const invitedCodes: string[] = [];
  const modules = {
    context,
    editing,
    mail: {
      gateAlert: async () => {},
      notifyResidentCodeChanged: async () => {},
      sendPortalBoundEmail: async () => {},
      sendResidentInvite: async (_user: string, _phone: string, code: string) => {
        invitedCodes.push(code);
      },
    },
    jobs: {
      broadcastRelayChange: () => {},
      requireSameConnection: async () => {},
      withAccount: async <T>(_g: Gate, fn: () => Promise<T>) => fn(),
      busy: () => null,
      dropQueuedSchedules: () => {},
      forgetJob: () => {},
      holdUnlessSending: () => () => {},
      scheduleRunningFor: () => false,
    },
    webhooks: { emitWebhook: () => {} },
    alexaNotifier: {
      notifyRelayState: () => {},
      sendDeferredResult: () => {},
      alexaEventsIdle: async () => true,
    },
    snapshots: {
      forgetSnapRun: () => {},
      snapRunOf: () => null,
      snapshotWorkFor: () => false,
    },
  } as unknown as Modules;

  return { gate, session, context, editing, modules, invitedCodes };
}

test(
  'residents routes on 1812: GET, POST, note, history, bulk, import (dry-run & apply), DELETE, dir-digits, instructions.pdf',
  withStore(async (store) => {
    const { gate, session, modules } = await setupHarness(store);
    const routes = residentsRoutes(modules);
    const call = async (
      method: string,
      suffix: string,
      opts: {
        params?: Record<string, string>;
        body?: Record<string, unknown>;
        reply?: unknown;
      } = {},
    ): Promise<Reply> =>
      (await findRoute(routes, method, suffix).handler({
        session,
        gate,
        params: opts.params ?? {},
        body: opts.body ?? {},
        req: {} as never,
        reply: (opts.reply ?? {}) as never,
        query: {},
      } as never)) as Reply;

    // GET /residents
    const listRes = await call('GET', '/residents');
    assert.equal(listRes[0], 200);
    const list = listRes[1] as {
      systemFamily: string;
      dirDigits: number;
      grantAccessDigit: string;
      emptyCodes: string[];
      rows: ResidentRow[];
    };
    assert.equal(list.systemFamily, 'series1812');
    assert.equal(list.dirDigits, 2);
    assert.equal(list.grantAccessDigit, '9');
    assert.equal(list.rows.length, 3);
    assert.equal(list.emptyCodes.length, 97);

    // GET /residents/:code accepts unpadded, padded, and dev-51; returns 404 for unknown
    const get1 = await call('GET', '/residents/:code', { params: { code: '1' } });
    assert.equal(get1[0], 200);
    assert.equal((get1[1] as { name: string }).name, 'Alice One');
    const getDev = await call('GET', '/residents/:code', { params: { code: 'dev-51' } });
    assert.equal(getDev[0], 200);
    assert.equal((getDev[1] as { deviceNumber: string }).deviceNumber, '9001');
    const getMissing = await call('GET', '/residents/:code', { params: { code: '999' } });
    assert.equal(getMissing[0], 404);

    // POST /residents (auto-assigns first empty directory slot '02')
    const postRes = await call('POST', '/residents', {
      body: { name: 'Carol Three', devType: 'access_code', deviceNumber: '54321' },
    });
    assert.equal(postRes[0], 201);
    assert.equal((postRes[1] as { directoryCode: string }).directoryCode, '02');

    // PUT /residents/:code/note & GET /residents/:code/history
    const noteRes = await call('PUT', '/residents/:code/note', {
      params: { code: '2' },
      body: { note: 'Gate VIP' },
    });
    assert.equal(noteRes[0], 200);
    assert.equal((noteRes[1] as { note: string }).note, 'Gate VIP');
    const histRes = await call('GET', '/residents/:code/history', { params: { code: '2' } });
    assert.equal(histRes[0], 200);
    assert.ok((histRes[1] as { changes: unknown[] }).changes.length >= 1);

    // POST /residents/bulk rejects setSecurityLevel with 409
    const bulkSec = await call('POST', '/residents/bulk', {
      body: { action: 'setSecurityLevel', codes: ['01'], securityLevel: 5 },
    });
    assert.equal(bulkSec[0], 409);
    assert.match(String((bulkSec[1] as { error: string }).error), /not supported on Series 1812/i);

    // POST /residents/import dryRun previews without writing
    const dryRes = await call('POST', '/residents/import', {
      body: {
        dryRun: true,
        rows: [
          { directoryCode: '02', name: 'Carol Updated' },
          {
            directoryCode: '25',
            name: 'Dave Five',
            phone: '555-0125',
            devType: 'card',
            deviceNumber: '45001',
            note: 'New unit',
          },
        ],
      },
    });
    assert.equal(dryRes[0], 200);
    const dryBody = dryRes[1] as {
      dryRun: boolean;
      added: number;
      updated: number;
      errors: unknown[];
      changes: unknown[];
    };
    assert.equal(dryBody.dryRun, true);
    assert.equal(dryBody.added, 1);
    assert.equal(dryBody.updated, 1);
    assert.equal(dryBody.errors.length, 0);
    assert.ok(dryBody.changes.length >= 2);
    const beforeApply = await dk.readCacheFiles(store, gate.phoneNumber);
    assert.equal(isSlotEmpty1812(must(beforeApply[DATA1812_FILE]).data, 24), true);

    // POST /residents/import apply rejects rows with errors (400, no partial write)
    const badImport = await call('POST', '/residents/import', {
      body: {
        rows: [
          { directoryCode: '03', name: 'Bad Phone', phone: '555-0003' }, // slot < 24 cannot hold phone
        ],
      },
    });
    assert.equal(badImport[0], 400);

    // POST /residents/import apply writes residents & notes
    const applyImport = await call('POST', '/residents/import', {
      body: {
        rows: [
          { directoryCode: '02', name: 'Carol Updated' },
          {
            directoryCode: '25',
            name: 'Dave Five',
            phone: '555-0125',
            devType: 'card',
            deviceNumber: '45001',
            note: 'New unit',
          },
        ],
      },
    });
    assert.equal(applyImport[0], 200);
    assert.equal((applyImport[1] as { added: number }).added, 1);
    assert.equal((applyImport[1] as { updated: number }).updated, 1);
    assert.equal(await dk.getNote(store, gate.phoneNumber, '25'), 'New unit');

    // DELETE /residents/:code and DELETE /directory-codes/:code
    const delRes = await call('DELETE', '/residents/:code', { params: { code: '2' } });
    assert.equal(delRes[0], 200);
    assert.equal(await dk.getNote(store, gate.phoneNumber, '02'), '');
    const delDir = await call('DELETE', '/directory-codes/:code', { params: { code: '25' } });
    assert.equal(delDir[0], 200);
    assert.equal(await dk.getNote(store, gate.phoneNumber, '25'), '');

    // POST /residents/bulk delete
    const bulkDel = await call('POST', '/residents/bulk', {
      body: { action: 'delete', codes: ['1', 'dev-51'] },
    });
    assert.equal(bulkDel[0], 200);
    assert.equal((bulkDel[1] as { count: number }).count, 2);
    const afterBulk = await dk.readCacheFiles(store, gate.phoneNumber);
    assert.equal(residentRows1812(must(afterBulk[DATA1812_FILE]).data).rows.length, 1);

    // PUT /dir-digits -> 409 on 1812
    const dirDigitsRes = await call('PUT', '/dir-digits', { body: { digits: 3, confirm: true } });
    assert.equal(dirDigitsRes[0], 409);

    // POST /residents/instructions.pdf -> 200 PDF
    const pdfReply = makeFakeReply();
    await call('POST', '/residents/instructions.pdf', {
      body: { directoryCode: '24', adminPhone: '555-0199' },
      reply: pdfReply,
    });
    assert.equal(pdfReply.status, 200);
    assert.equal(pdfReply.headers['content-type'], 'application/pdf');
    assert.ok(Buffer.isBuffer(pdfReply.payload) && pdfReply.payload.length > 100);
  }),
);

test('loadData sets emailSent on 1812 transactions and omits it on Series-30', () => {
  const raw = Buffer.alloc(RCV_1812_RECORD_SIZE, 0);
  raw[0] = 6; // month
  raw[1] = 10; // day
  raw[2] = 15; // minute
  raw[3] = 14 | 0x80; // hour 14 + emailSent bit
  raw[6] = 12345 & 0xff;
  raw[7] = (12345 >> 8) & 0xff;
  raw[8] = (12345 >> 16) & 0xff;
  raw[9] = 0x1f; // Access Code Admit
  raw[10] = 0x80; // relay 0

  const loaded1812 = loadData(
    new Date('2026-06-10T14:16:00Z'),
    null,
    undefined,
    [
      {
        month: 6,
        day: 10,
        hour: 14,
        minute: 15,
        pm: true,
        eventFlags: 1,
        codeType: 0x1f,
        code: '12345',
        raw: raw.toString('hex'),
        year: 2026,
      },
      {
        month: 6,
        day: 10,
        hour: 14,
        minute: 16,
        pm: true,
        eventFlags: 0,
        codeType: 0x1f,
        code: '12345',
        raw: raw.toString('hex'),
        year: 2026,
      },
    ],
    { '0': 'Main Gate' },
    'series1812',
  );
  assert.equal(loaded1812.transactions?.rows[0]?.emailSent, false);
  assert.equal(loaded1812.transactions?.rows[1]?.emailSent, true);

  const loaded30 = loadData(
    new Date('2026-06-10T14:16:00Z'),
    null,
    undefined,
    [
      {
        month: 6,
        day: 10,
        hour: 2,
        minute: 15,
        pm: true,
        eventFlags: 0,
        codeType: 0,
        code: '0123',
        raw: '060a0f02000000000000',
        year: 2026,
      },
    ],
    undefined,
    'series30',
  );
  assert.equal('emailSent' in (loaded30.transactions?.rows[0] ?? {}), false);
});

test(
  'relays routes on 1812: effective labels, Unknown state, rs232 409, expansion/mcpGrant bounds, timer bounds',
  withStore(async (store) => {
    const { gate, session, modules } = await setupHarness(store, {
      phone: '5550192',
      connType: 'network_tcp',
    });
    const routes = relaysRoutes(modules);
    const call = async (
      method: string,
      suffix: string,
      opts: {
        session?: Session;
        params?: Record<string, string>;
        body?: Record<string, unknown>;
      } = {},
    ): Promise<Reply> =>
      (await findRoute(routes, method, suffix).handler({
        session: opts.session ?? session,
        gate,
        params: opts.params ?? {},
        body: opts.body ?? {},
        req: {} as never,
        reply: {} as never,
        query: {},
      } as never)) as Reply;

    // GET /relays fills name from effectiveRelayLabels & preserves Unknown (code: '2')
    const getRes = await call('GET', '/relays');
    assert.equal(getRes[0], 200);
    const relays = (
      getRes[1] as { relays: { relay: number; code: string; state: string; name: string }[] }
    ).relays;
    assert.equal(must(relays[0]).name, 'Main Gate');
    assert.equal(must(relays[1]).code, '2');
    assert.equal(must(relays[1]).state, 'Unknown');

    // PUT /relays allows 0..7 when base expansion count is 6, rejects 8, enforces mcpGrant
    const okPut = await call('PUT', '/relays', { body: { '7': true } });
    assert.equal(okPut[0], 200);
    const badPut = await call('PUT', '/relays', { body: { '8': true } });
    assert.equal(badPut[0], 400);
    const mcpDenied = await call('PUT', '/relays', {
      session: {
        user: 'mcp',
        via: 'web',
        mcpGrant: { clientName: 'test', scopes: [], relays: { [gate.phoneNumber]: [0] } },
      } as unknown as Session,
      body: { '1': true },
    });
    assert.equal(mcpDenied[0], 403);

    // DELETE /relays/:relay/timer bounds 0..7
    await dk.recordRelayHold(store, gate.phoneNumber, 7, new Date(Date.now() + 60_000), 'admin');
    const timer7 = await call('DELETE', '/relays/:relay/timer', { params: { relay: '7' } });
    assert.equal(timer7[0], 200);
    const timer8 = await call('DELETE', '/relays/:relay/timer', { params: { relay: '8' } });
    assert.equal(timer8[0], 400);

    // rs232 1812 returns family-aware 409 copy
    const rs232 = await setupHarness(store, {
      phone: '5550193',
      connType: 'rs232',
      skipCreateUser: true,
    });
    const rs232Routes = relaysRoutes(rs232.modules);
    const rs232Get = (await findRoute(rs232Routes, 'GET', '/relays').handler({
      session: rs232.session,
      gate: rs232.gate,
      params: {},
      body: {},
      req: {} as never,
      reply: {} as never,
      query: {},
    } as never)) as Reply;
    assert.equal(rs232Get[0], 409);
    assert.match(String((rs232Get[1] as { error: string }).error), /RS-232 Direct/i);
  }),
);

test(
  'working-copy routes on 1812: settings/boardInfo, secrets isolation + non-revertible history, prefs, files',
  withStore(async (store) => {
    const { gate, session, modules, editing } = await setupHarness(store, {
      phone: '5550194',
      boardInfo: { boardId: 1971, fwRev: 18, compatSuffix: 'AP' },
    });
    const routes = workingCopyRoutes(modules);
    const call = async (
      method: string,
      suffix: string,
      opts: {
        params?: Record<string, string>;
        body?: Record<string, unknown>;
        reply?: unknown;
      } = {},
    ): Promise<Reply> =>
      (await findRoute(routes, method, suffix).handler({
        session,
        gate,
        params: opts.params ?? {},
        body: opts.body ?? {},
        req: {} as never,
        reply: (opts.reply ?? {}) as never,
        query: {},
      } as never)) as Reply;

    // GET /settings includes boardInfo & GateSetting metadata
    const settingsRes = await call('GET', '/settings');
    assert.equal(settingsRes[0], 200);
    const settingsBody = settingsRes[1] as {
      boardInfo: dk.BoardInfo;
      fields: { key: string; kind?: string; secret?: boolean; value: string }[];
    };
    assert.deepEqual(settingsBody.boardInfo, {
      boardId: 1971,
      fwRev: 18,
      compatSuffix: 'AP',
      notices: [],
    });
    const pwField = settingsBody.fields.find((f) => f.key === 'password');
    assert.ok(pwField && pwField.secret === true && pwField.kind === 'text');
    assert.equal(pwField.value, '••••••');

    // PUT /settings ignores all-bullet secret values
    const bulletOnly = await call('PUT', '/settings', { body: { password: '••••••' } });
    assert.equal(bulletOnly[0], 400);

    // PUT /settings edits password (same length) -> encrypted secrets1812.json, edited=true, masked non-revertible history
    const secretEdit = await call('PUT', '/settings', { body: { password: 'newpw1' } });
    assert.equal(secretEdit[0], 200);
    const statusAfterSecret = await dk.cacheStatus(store, gate.phoneNumber);
    assert.equal(statusAfterSecret.edited, true);
    const history = await dk.listHistory(store, gate.phoneNumber);
    const pwEvent = history.find((e) => e.summary === 'Changed gate settings');
    assert.ok(pwEvent);
    assert.equal(
      JSON.stringify(pwEvent).includes('newpw1'),
      false,
      'plaintext secret leaked in history',
    );
    const revertAttempt = await editing.revertEvent(session, gate, String(pwEvent.id));
    assert.equal(revertAttempt[0], 400);

    // applyPull drops secret edit cleanly when board now matches
    const base = make1812Image();
    const updatedBoard = must(
      applySettings1812({ [DATA1812_FILE]: base }, { password: 'newpw1' }).files[DATA1812_FILE],
    );
    const pullRes = await dk.applyPull(
      store,
      gate.phoneNumber,
      { [DATA1812_FILE]: updatedBoard },
      null,
      new Date('2026-12-02T10:00:00Z'),
    );
    assert.equal(pullRes.outcome, 'rebased');
    assert.equal((await dk.cacheStatus(store, gate.phoneNumber)).edited, false);

    // GET /prefs returns board-derived relayLabels; PUT /prefs unconditionally rejects relayLabels (even echoed) and areaCodes change with 409
    const prefsGet = await call('GET', '/prefs');
    assert.equal(prefsGet[0], 200);
    const currentLabels = (prefsGet[1] as { relayLabels: Record<string, string> }).relayLabels;
    assert.equal(currentLabels['0'], 'Main Gate');
    await assert.rejects(
      () => call('PUT', '/prefs', { body: { relayLabels: currentLabels, adminPhone: '555-9999' } }),
      (err: unknown) =>
        Boolean(err && typeof err === 'object' && 'status' in err && err.status === 409),
    );
    await assert.rejects(
      () =>
        call('PUT', '/prefs', {
          body: { relayLabels: { '0': 'Changed Name' }, adminPhone: '555-9999' },
        }),
      (err: unknown) =>
        Boolean(err && typeof err === 'object' && 'status' in err && err.status === 409),
    );
    await assert.rejects(
      () => call('PUT', '/prefs', { body: { gateConfig: { areaCodes: '10 Area Codes' } } }),
      (err: unknown) =>
        Boolean(err && typeof err === 'object' && 'status' in err && err.status === 409),
    );

    // GET /files/:name serves data1812.bin and data1812.map only
    const binReply = makeFakeReply();
    await call('GET', '/files/:name', { params: { name: 'data1812.bin' }, reply: binReply });
    assert.equal(binReply.status, 200);
    assert.equal((binReply.payload as Buffer).length, DATA1812_SIZE);
    const mapReply = makeFakeReply();
    await call('GET', '/files/:name', { params: { name: 'data1812.map' }, reply: mapReply });
    assert.equal(mapReply.status, 200);
    const rcvReply = makeFakeReply();
    await call('GET', '/files/:name', { params: { name: 'rcv_out.bin' }, reply: rcvReply });
    assert.equal(rcvReply.status, 404);
    const namesReply = makeFakeReply();
    await call('GET', '/files/:name', { params: { name: 'names.bin' }, reply: namesReply });
    assert.equal(namesReply.status, 404);
  }),
);

test(
  'G3-5 / G3-8 / G3-9: PUT slot hijack blocked, device-only name clear, import edge cases, device-only portal 400, canonical resend-invite',
  withStore(async (store) => {
    const { gate, session, modules, editing, invitedCodes } = await setupHarness(store, {
      phone: '5550195',
    });
    const routes = residentsRoutes(modules);
    const call = async (
      method: string,
      suffix: string,
      opts: { params?: Record<string, string>; body?: Record<string, unknown> } = {},
    ): Promise<Reply> =>
      (await findRoute(routes, method, suffix).handler({
        session,
        gate,
        params: opts.params ?? {},
        body: opts.body ?? {},
        req: {} as never,
        reply: {} as never,
        query: {},
      } as never)) as Reply;

    // G3-5: PUT /residents/01 with body.slotIndex: 23 (slot '24') must edit '01' only and never touch '24'.
    const hijackRes = await call('PUT', '/residents/:code', {
      params: { code: '01' },
      body: { slotIndex: 23, directoryCode: '24', name: 'Alice Renamed' },
    });
    assert.equal(hijackRes[0], 200);
    const afterHijack = residentRows1812(
      must((await dk.readCacheFiles(store, gate.phoneNumber))[DATA1812_FILE]).data,
    ).rows;
    assert.equal(afterHijack.find((r) => r.directoryCode === '01')?.name, 'Alice Renamed');
    assert.equal(afterHijack.find((r) => r.directoryCode === '24')?.name, 'Bob Two');

    // G3-5: direct editResidentInCache callers cannot steer slot via fields.slotIndex.
    await editing.withHistory(session, gate, { summary: 'Direct edit test' }, async (ctx) => {
      const res = await editing.editResidentInCache(
        gate.phoneNumber,
        '01',
        { slotIndex: 23, name: 'Alice Direct' } as unknown as Omit<
          dk.ResidentEdit,
          'directoryCode'
        >,
        await editing.editOpts(gate),
        ctx,
      );
      assert.equal(res[0], 200);
      return res;
    });
    const afterDirect = residentRows1812(
      must((await dk.readCacheFiles(store, gate.phoneNumber))[DATA1812_FILE]).data,
    ).rows;
    assert.equal(afterDirect.find((r) => r.directoryCode === '01')?.name, 'Alice Direct');
    assert.equal(afterDirect.find((r) => r.directoryCode === '24')?.name, 'Bob Two');

    // G3-8 (4): PUT /residents/dev-51 allows clearing name on a device-only slot without Series-30 checkName rejecting it.
    const clearNameRes = await call('PUT', '/residents/:code', {
      params: { code: 'dev-51' },
      body: { name: '' },
    });
    assert.equal(clearNameRes[0], 200);
    const afterClear = residentRows1812(
      must((await dk.readCacheFiles(store, gate.phoneNumber))[DATA1812_FILE]).data,
    ).rows;
    assert.equal(afterClear.find((r) => r.directoryCode === 'dev-51')?.name, '');

    // G3-8 (1, 2, 3): import rejects non-object rows and object slot selectors cleanly, and allocates deviceOnly: true into 50..99.
    const importErrRes = await call('POST', '/residents/import', {
      body: {
        dryRun: true,
        rows: [
          null,
          42,
          { directoryCode: { bad: 1 }, name: 'Obj Slot' },
          { deviceOnly: true, devType: 'transmitter', deviceNumber: '9002' },
        ],
      },
    });
    assert.equal(importErrRes[0], 200);
    const importErrBody = importErrRes[1] as {
      added: number;
      errors: { row: number; directoryCode: string; error: string }[];
    };
    assert.equal(importErrBody.added, 1);
    assert.equal(importErrBody.errors.length, 3);
    assert.match(must(importErrBody.errors[0]).error, /must be an object/i);
    assert.match(must(importErrBody.errors[1]).error, /must be an object/i);
    assert.equal(must(importErrBody.errors[2]).directoryCode, '');
    assert.doesNotMatch(must(importErrBody.errors[2]).error, /\[object Object\]/);

    const importDevApply = await call('POST', '/residents/import', {
      body: {
        rows: [
          { deviceOnly: true, name: 'Spare Fob', devType: 'transmitter', deviceNumber: '9002' },
        ],
      },
    });
    assert.equal(importDevApply[0], 200);
    const afterDevImport = residentRows1812(
      must((await dk.readCacheFiles(store, gate.phoneNumber))[DATA1812_FILE]).data,
    ).rows;
    const allocatedDev = afterDevImport.find((r) => r.deviceNumber === '9002');
    assert.ok(
      allocatedDev && allocatedDev.directoryCode === 'dev-52' && allocatedDev.deviceOnly === true,
    );

    // G3-9: POST /residents rejects email / portalEnabled on device-only slots with 400 BEFORE mutating data1812.bin.
    const devPortalRes = await call('POST', '/residents', {
      body: {
        slotIndex: 55,
        name: 'Bad Portal Dev',
        devType: 'transmitter',
        deviceNumber: '9055',
        email: 'dev@example.org',
        portalEnabled: true,
      },
    });
    assert.equal(devPortalRes[0], 400);
    assert.match(
      String((devPortalRes[1] as { error: string }).error),
      /Device-only slots cannot be linked/i,
    );
    assert.equal(
      isSlotEmpty1812(
        must((await dk.readCacheFiles(store, gate.phoneNumber))[DATA1812_FILE]).data,
        55,
      ),
      true,
    );

    const autoDevPortalRes = await call('POST', '/residents', {
      body: {
        deviceOnly: true,
        name: 'Auto Dev',
        devType: 'transmitter',
        deviceNumber: '9056',
        portalEnabled: true,
      },
    });
    assert.equal(autoDevPortalRes[0], 400);
    assert.equal(
      isSlotEmpty1812(
        must((await dk.readCacheFiles(store, gate.phoneNumber))[DATA1812_FILE]).data,
        52,
      ),
      true,
    );

    // G3-9: POST /residents/:code/resend-invite passes canonical padded key ('01'), not raw '1'.
    const portalBind = await call('PUT', '/residents/:code', {
      params: { code: '1' },
      body: { email: 'alice@example.org', portalEnabled: true },
    });
    assert.equal(portalBind[0], 200);
    invitedCodes.length = 0;
    const resendRes = await call('POST', '/residents/:code/resend-invite', {
      params: { code: '1' },
    });
    assert.equal(resendRes[0], 200);
    assert.deepEqual(invitedCodes, ['01']);
  }),
);

test(
  'N3-3: pulled duplicate device surfaces in GET /residents, allows clearing via PUT, and keeps user edits strict',
  withStore(async (store) => {
    const { gate, session, modules } = await setupHarness(store, { phone: '5550196' });
    const dupImg = Buffer.from(make1812Image());
    // Copy card 42001 (devType + 3-byte device) from slot 23 ('24') onto slot 0 ('01').
    dupImg.copy(
      dupImg,
      slotOffset1812(0) + RESIDENT_DEVICE_OFF - 1,
      slotOffset1812(23) + RESIDENT_DEVICE_OFF - 1,
      slotOffset1812(23) + RESIDENT_DEVICE_OFF + 3,
    );
    await dk.applyPull(
      store,
      gate.phoneNumber,
      { [DATA1812_FILE]: dupImg },
      null,
      new Date('2026-12-02T10:00:00Z'),
    );

    const routes = residentsRoutes(modules);
    const call = async (
      method: string,
      suffix: string,
      opts: { params?: Record<string, string>; body?: Record<string, unknown> } = {},
    ): Promise<Reply> =>
      (await findRoute(routes, method, suffix).handler({
        session,
        gate,
        params: opts.params ?? {},
        body: opts.body ?? {},
        req: {} as never,
        reply: {} as never,
        query: {},
      } as never)) as Reply;

    assert.equal((await dk.loadWorkingState(store, gate.phoneNumber))?.baseOk, true);
    const listRes = await call('GET', '/residents');
    assert.equal(listRes[0], 200);
    const list = listRes[1] as { duplicates: { kind: string; value: string; text: string }[] };
    assert.equal(
      list.duplicates.some((d) => d.kind === 'device' && d.value === '42001'),
      true,
    );

    // User edits remain strict against introducing a duplicate device.
    await assert.rejects(
      () =>
        call('POST', '/residents', {
          body: { name: 'Dup Three', devType: 'card', deviceNumber: '42001' },
        }),
      (err: unknown) =>
        Boolean(err && typeof err === 'object' && 'status' in err && err.status === 409),
    );

    // User can resolve the pulled duplicate by changing one holder's device.
    const fixRes = await call('PUT', '/residents/:code', {
      params: { code: '01' },
      body: { devType: 'card', deviceNumber: '42009' },
    });
    assert.equal(fixRes[0], 200);
    const afterFix = await call('GET', '/residents');
    assert.equal((afterFix[1] as { duplicates: unknown[] }).duplicates.length, 0);
  }),
);

test(
  'PUT /settings on 1812: the admin audit alert lists setting names only, never values',
  withStore(async (store) => {
    const { gate, session, modules } = await setupHarness(store, { phone: '5550197' });
    const alerts: { what: string; detail: string; category: string }[] = [];
    modules.mail.gateAlert = (async (
      _phone: string,
      what: string,
      detail: string,
      category: string,
    ) => {
      alerts.push({ what, detail, category });
      return { emailed: 0, pushed: 0 };
    }) as never;
    const route = findRoute(workingCopyRoutes(modules), 'PUT', '/settings');
    const reply = (await route.handler({
      session,
      gate,
      params: {},
      body: { talkTime: '1:30', password: 'zq9pw7' },
      req: {} as never,
      reply: {} as never,
      query: {},
    } as never)) as Reply;
    assert.equal(reply[0], 200);
    assert.equal(alerts.length, 1);
    const alert0 = must(alerts[0]);
    assert.equal(alert0.category, 'adminAudit');
    assert.match(alert0.detail, /\(.*Talk time.*\)/);
    assert.match(alert0.detail, /\(.*Board password.*\)/);
    assert.doesNotMatch(alert0.detail, /\[object Object\]|1:30|zq9pw7|oldpw1/);
  }),
);

test(
  'PB-3/PB-19: residents routes enforce strict integer validation on slotIndex, timeZones, floor, and securityLevel',
  withStore(async (store) => {
    const { gate, session, modules } = await setupHarness(store, { phone: '5550198' });
    await dk.applyPull(
      store,
      gate.phoneNumber,
      { [DATA1812_FILE]: make1812Image() },
      null,
      new Date('2026-12-02T10:00:00Z'),
    );
    const routes = residentsRoutes(modules);
    const call = async (
      method: string,
      suffix: string,
      opts: { params?: Record<string, string>; body?: Record<string, unknown> } = {},
    ): Promise<Reply> =>
      (await findRoute(routes, method, suffix).handler({
        session,
        gate,
        params: opts.params ?? {},
        body: opts.body ?? {},
        req: { query: {} } as never,
        reply: {} as never,
        query: {},
      } as never)) as Reply;
    // Quoted slotIndex, empty string, booleans, arrays, floats, and out-of-range values return 400.
    for (const badSlot of ['0', '', true, false, [0], 1.5, -1, 100]) {
      await assert.rejects(
        () =>
          call('POST', '/residents', {
            body: { name: 'Bad Slot', devType: 'card', deviceNumber: '42010', slotIndex: badSlot },
          }),
        (err: unknown) =>
          Boolean(err && typeof err === 'object' && 'status' in err && err.status === 400),
      );
      await assert.rejects(
        () =>
          call('PUT', '/residents/:code', {
            params: { code: '01' },
            body: { name: 'Bad Slot Edit', slotIndex: badSlot },
          }),
        (err: unknown) =>
          Boolean(err && typeof err === 'object' && 'status' in err && err.status === 400),
      );
    }
    // Invalid timeZones[] items return 400.
    for (const badTz of [['0'], [''], [true], [1.5], [-1], [7], '0', {}]) {
      await assert.rejects(
        () =>
          call('PUT', '/residents/:code', {
            params: { code: '01' },
            body: { name: 'Bad TZ', timeZones: badTz },
          }),
        (err: unknown) =>
          Boolean(err && typeof err === 'object' && 'status' in err && err.status === 400),
      );
    }
    // Numeric slotIndex boundary (0 and 99) and numeric timeZones boundary ([0] and [1, 6]) are accepted.
    const okSlot = await call('PUT', '/residents/:code', {
      params: { code: '01' },
      body: { name: 'Good Bounds', slotIndex: 0, timeZones: [0], floor: '' },
    });
    assert.equal(okSlot[0], 200);
    const okNullFloor = await call('PUT', '/residents/:code', {
      params: { code: '01' },
      body: { name: 'Null Floor', slotIndex: 99, timeZones: [6], floor: null },
    });
    assert.equal(okNullFloor[0], 200);
    // A-3: sending timeZones: null treats the field as absent and preserves stored [6].
    const okNullTz = await call('PUT', '/residents/:code', {
      params: { code: '01' },
      body: { timeZones: null },
    });
    assert.equal(okNullTz[0], 200);
    const afterNullTz = await call('GET', '/residents/:code', { params: { code: '01' } });
    const body = afterNullTz[1];
    assert.ok(body && typeof body === 'object' && 'timeZones' in body);
    assert.deepEqual(body.timeZones, [6]);
    // Coerced floor string/boolean/array/float rejected with 400.
    for (const badFloor of ['1', true, [1], 1.5, 0, 65]) {
      await assert.rejects(
        () =>
          call('PUT', '/residents/:code', {
            params: { code: '01' },
            body: { name: 'Bad Floor', floor: badFloor },
          }),
        (err: unknown) =>
          Boolean(err && typeof err === 'object' && 'status' in err && err.status === 400),
      );
    }
  }),
);
