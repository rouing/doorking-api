/**
 * Integration and unit tests for client-bridged Local RS-232 (Web Serial):
 *   - Lease lifecycle (begin / heartbeat / complete / DELETE abort) for residents, transactions, send
 *   - Concurrency blocking, public job projection (no lease/secret leaks), and lazy/periodic lease expiry
 *   - Security & auth (step-up, leaseAuth across requireStrongAdmin, role/API-key/cross-session enforcement)
 *   - Strict base64 & binary validation, 10-area-code layout guard, C1 verifySend stamp/tail ignore
 *   - Gate lifecycle (POST /api/gates/local-serial, POST /login/local-serial, PUT /login, relay-event)
 *   - Server-initiated guards (connections, relays, schedules, portal autoSendReroll)
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';
import * as dk from '../index.ts';
import { must } from './helpers/assert.ts';
import { holdAfterLoads } from './helpers/hold-query.ts';
import type { TestApplication } from './helpers/gate-cache-harness.ts';

async function previewDiffHash(
  call: (
    method: string,
    url: string,
    body?: Record<string, unknown> | null,
  ) => Promise<{ status: number; body: Record<string, unknown> }>,
  gateUrl: string,
): Promise<string> {
  const res = await call('GET', `${gateUrl}/send`);
  return typeof res.body.diffHash === 'string' ? res.body.diffHash : '0'.repeat(64);
}
import {
  ANSWER_ON_RINGS_OFFSET,
  blankData1812,
  EMAIL_SMTP_PORT_OFFSET,
  EXPANSION_RELAY_COUNT_OFFSET,
  HANG_UP_OFFSET,
  NUMBER_RINGS_OFFSET,
  RELAY_COUNT,
  RELAY_STRIDE,
  RELAY_TONE_NONE,
  RELAYS_OFFSET,
  RESIDENT_DEVICE_OFF,
  RESIDENT_DIR_CODE_OFF,
  slotOffset1812,
  STRIKE_TIME_MIN_OFFSET,
  STRIKE_TIME_TRIES_OFFSET,
  SYSTEM_ATT_NUM_OFFSET,
  TALK_TIME_OFFSET,
} from '../src/board-1812.ts';
import { addEntry1812 } from '../src/residents-1812.ts';
import { encrypt } from '../src/db.ts';
import { Application } from '../web/app.ts';
import { sanitizeClientLine } from '../web/jobs.ts';

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as { database?: Record<string, unknown> };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-local-serial-db-'));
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

// areaCode '' leaves both area-code tables blank (an image that states no area-code mode).
function syntheticFiles(
  extraResidents: Array<{ directoryCode: string; name: string; entryCode: string }> = [],
  areaCode = '214',
): {
  'names.bin': Buffer;
  'phone.bin': Buffer;
  'cards.bin': Buffer;
} {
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
  names[0x40] = 3; // 3-digit directory codes
  let b = dk.addEntry(
    {
      names,
      phone: Buffer.alloc(30080, 0xff),
      cards: Buffer.alloc(32000, 0xff),
      areaCodeMode: 255,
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
  for (const r of extraResidents) {
    b = dk.addEntry(b, {
      directoryCode: r.directoryCode,
      name: r.name,
      areaCode,
      phone: '5550199',
      entryCode: r.entryCode,
      securityLevel: 0,
      hidden: false,
      cards: [],
    });
  }
  return { 'names.bin': b.names, 'phone.bin': b.phone, 'cards.bin': b.cards };
}

// syntheticFiles() converted to 10 area codes: 64,000 bytes, 214 in the 10-area-code table (the image states 10 mode).
function tenFiles(): { 'names.bin': Buffer; 'phone.bin': Buffer; 'cards.bin': Buffer } {
  const ten = dk.convertAreaCodeMode(dk.toBoardBuffers(syntheticFiles(), 255), 10);
  return { 'names.bin': ten.names, 'phone.bin': ten.phone, 'cards.bin': ten.cards };
}
const tenImage = () => dk.packFullHttpBin(tenFiles());

/** Builds a valid 100,006-byte TMP.BIN transaction ring buffer with one event and a valid 6-byte trailer. */
function syntheticTxBuffer(): Buffer {
  const buf = Buffer.alloc(dk.S30_TRANSACTIONS_SIZE, 0xff);
  // 10-byte record (Dec 4 08:10, Entry Code 1234) + 6-byte trailer (99 99 55, next = 0xA0000 + 10).
  Buffer.from([0x12, 0x04, 0x08, 0x10, 0x01, 0x12, 0x34, 0x00, 0xff, 0xff]).copy(buf, 0);
  const trailer = Buffer.from([0x99, 0x99, 0x55, 0, 0, 0]);
  trailer.writeUIntBE(0xa0000 + 10, 3, 3);
  trailer.copy(buf, 100000);
  assert.equal(dk.hasRingTrailer(buf), true);
  return buf;
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
  raw: string;
}
type Caller = (
  method: string,
  url: string,
  body?: Record<string, unknown> | null,
  extraHeaders?: Record<string, string>,
) => Promise<Reply>;
const modsOf = (app: Application) => (app as unknown as TestApplication).modules;

async function withServer(
  fn: (ctx: {
    app: Application;
    store: dk.Store;
    call: Caller;
    callWith: (authHeader: Record<string, string>) => Caller;
    createUserAndCall: (
      username: string,
      opts?: { strong?: boolean; confirmed?: boolean },
    ) => Promise<{ caller: Caller; token: string }>;
  }) => Promise<void>,
  opts: { localSyncLeaseMs?: number; enable1812Writes?: boolean } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-local-serial-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: { publicHost: 'hub.example.com' },
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      ...(opts.enable1812Writes !== undefined && {
        dks: { enable1812Writes: opts.enable1812Writes },
      }),
    }),
    { mode: 0o600 },
  );
  const app = new Application({
    config: dk.loadConfig({ file, env: {}, args: ['--port', '0'] }),
    cameras: dk.createCameraRunner({}),
    mailer: null,
    storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
    ...(opts.localSyncLeaseMs !== undefined && { localSyncLeaseMs: opts.localSyncLeaseMs }),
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
    (authHeaders: Record<string, string>): Caller =>
    (method, url, body, extraHeaders = {}) =>
      new Promise((resolve, reject) => {
        const payload = body === undefined || body === null ? null : JSON.stringify(body);
        const headers: Record<string, string | number> = {
          Host: 'hub.example.com',
          ...authHeaders,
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
              raw,
            }),
          );
        });
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
      });
  const adminToken = await dk.createSession(store, 'admin', { strong: true });
  const call = callWith({ Cookie: `sid=${adminToken}` });
  const createUserAndCall = async (username: string, uOpts: { strong?: boolean } = {}) => {
    await dk.createUser(store, {
      username,
      password: 'correct horse battery staple',
      email: `${username}@example.org`,
      createdBy: 'admin',
      mustChangePassword: false,
    });
    const token = await dk.createSession(store, username, { strong: uOpts.strong ?? true });
    return { caller: callWith({ Cookie: `sid=${token}` }), token };
  };
  try {
    await fn({ app, store, call, callWith, createUserAndCall });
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

test(
  'local_serial gate lifecycle: POST /api/gates/local-serial, PUT /login, POST /login/local-serial, and server guards',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, callWith, createUserAndCall }) => {
      const initialImage = dk.packFullHttpBin(syntheticFiles());
      const initialB64 = initialImage.toString('base64');

      // POST /api/gates refuses local_serial and directs to POST /api/gates/local-serial.
      const wrongAdd = await call('POST', '/api/gates', {
        masterCode: '1234',
        systemFamily: 'series30',
        connType: 'local_serial',
        gateConfig: {},
      });
      assert.equal(wrongAdd.status, 400);
      assert.match(String(wrongAdd.body.error), /\/api\/gates\/local-serial/);

      // Invalid initialImageB64 fails with 400 and leaves zero pending rows in managed_gates.
      assert.equal(
        (
          await call('POST', '/api/gates/local-serial', {
            masterCode: '1234',
            systemFamily: 'series30',
            initialImageB64: 'not-base64!!!',
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await call('POST', '/api/gates/local-serial', {
            masterCode: '1234',
            systemFamily: 'series30',
            initialImageB64: Buffer.alloc(1024).toString('base64'),
          })
        ).status,
        400,
      );
      assert.equal((await dk.all(store, 'SELECT phone FROM managed_gates')).length, 0);

      // Add without phoneNumber allocates a synthetic 900... key and parses initial residents synchronously.
      const added = await call('POST', '/api/gates/local-serial', {
        masterCode: '1234',
        systemFamily: 'series30',
        serialBaud: 19200,
        gateConfig: {},
        initialImageB64: initialB64,
      });
      assert.equal(added.status, 201);
      assert.equal(added.body.ok, true);
      assert.equal(added.body.added, true);
      const phone = String(added.body.phoneNumber);
      assert.match(phone, /^900\d{7}$/);
      const G = `/api/gates/${phone}`;

      // Explicit phoneNumber also works (and duplicate returns 409; use second staff account so add-gate 5/hr rate limit is not hit).
      const { caller: staff2Call } = await createUserAndCall('staff2');
      const explicit = await staff2Call('POST', '/api/gates/local-serial', {
        phoneNumber: '2145550177',
        masterCode: '4321',
        systemFamily: 'series30',
        serialBaud: 9600,
        gateConfig: {},
        initialImageB64: initialB64,
      });
      assert.equal(explicit.status, 201);
      assert.equal(explicit.body.phoneNumber, '2145550177');
      const dup = await staff2Call('POST', '/api/gates/local-serial', {
        phoneNumber: '2145550177',
        masterCode: '4321',
        systemFamily: 'series30',
        initialImageB64: initialB64,
      });
      assert.equal(dup.status, 409);

      // Gate capabilities and loginInfo reflect local_serial accurately.
      const login = await call('GET', `${G}/login`);
      assert.equal(login.status, 200);
      assert.match(String(login.body.revision), /^[0-9a-f]{64}$/);
      const { revision: _localRev, ...localLoginRest } = login.body;
      assert.deepEqual(localLoginRest, {
        dksUser: '',
        dksPasswordSet: false,
        connType: 'local_serial',
        systemFamily: 'series30',
        boardInfo: null,
        serialBaud: 19200,
        capabilities: dk.capabilitiesFor(
          { connType: 'local_serial', systemFamily: 'series30' },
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

      // Server-initiated endpoints refuse local_serial with 409 and actionable messages.
      const pullRes = await call('POST', `${G}/pull`, { what: 'residents' });
      assert.equal(pullRes.status, 409);
      assert.equal(pullRes.body.error, dk.LOCAL_SERIAL_ONLY);

      const sendRes = await call('POST', `${G}/send`, { confirm: true });
      assert.equal(sendRes.status, 409);
      assert.equal(sendRes.body.error, dk.LOCAL_SERIAL_ONLY);

      for (const [method, url, body] of [
        ['GET', `${G}/relays`, undefined],
        ['PUT', `${G}/relays`, { 1: true }],
      ] as const) {
        const r = await call(method, url, body);
        assert.equal(r.status, 409);
        assert.equal(r.body.error, dk.liveRelaysUnsupportedMessage('local_serial', 'series30'));
      }

      // Schedules: snapshots allowed; residents/transactions/send rejected with 400.
      const snapSched = await call('POST', `${G}/schedules`, {
        days: [1],
        time: '08:00',
        actions: ['snapshots'],
        enabled: true,
      });
      assert.equal(snapSched.status, 201);
      for (const badAction of ['residents', 'transactions', 'send']) {
        const bad = await call('POST', `${G}/schedules`, {
          days: [1],
          time: '08:00',
          actions: [badAction],
          enabled: true,
        });
        assert.equal(bad.status, 400, badAction);
        const badPut = await call('PUT', `${G}/schedules/${String(snapSched.body.id)}`, {
          days: [1],
          time: '08:00',
          actions: [badAction],
          enabled: true,
        });
        assert.equal(badPut.status, 400, badAction);
      }
      // Even if a legacy send schedule row exists in DB, nextScheduledSend returns null for local_serial.
      const legacySendSched = await dk.saveSchedule(store, phone, 'admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '23:59',
        actions: ['send'],
        enabled: true,
      });
      assert.ok(legacySendSched);
      assert.equal(await dk.nextScheduledSend(store, phone, { enable1812Writes: false }), null);
      // PUT preserves already-stored paused gate-transfer actions on local_serial, while still rejecting newly added ones.
      const preservedLocalPut = await call('PUT', `${G}/schedules/${legacySendSched.id}`, {
        days: [1, 2],
        time: '22:00',
        actions: ['send', 'snapshots'],
        enabled: false,
      });
      assert.equal(preservedLocalPut.status, 200);
      assert.deepEqual(preservedLocalPut.body.actions, ['send', 'snapshots']);
      assert.equal(preservedLocalPut.body.enabled, false);
      const addedBadLocalPut = await call('PUT', `${G}/schedules/${legacySendSched.id}`, {
        days: [1, 2],
        time: '22:00',
        actions: ['send', 'transactions'],
        enabled: false,
      });
      assert.equal(addedBadLocalPut.status, 400);

      // PUT /login: baud-only change succeeds synchronously (200) and cancels relay timers; the hold stays recorded.
      await dk.recordRelayHold(store, phone, 0, new Date(Date.now() + 60_000), 'admin');
      const baudUpdate = await call('PUT', `${G}/login`, { serialBaud: 9600 });
      assert.equal(baudUpdate.status, 200);
      assert.equal(baudUpdate.body.changed, true);
      assert.equal(baudUpdate.body.serialBaud, 9600);
      assert.equal((await dk.listRelayTimers(store, phone)).length, 0);
      assert.deepEqual(
        (await dk.listRelayHolds(store, phone)).map((h) => [h.relay, h.releaseAt, h.setBy]),
        [[0, null, 'admin']],
      );

      // PUT /login refuses masterCode change on local_serial (must use POST /login/local-serial with verifiedImageB64).
      const badCodePut = await call('PUT', `${G}/login`, { masterCode: '5678' });
      assert.equal(badCodePut.status, 400);

      // POST /login/local-serial requires verifiedImageB64 when masterCode changes.
      assert.equal(
        (await call('POST', `${G}/login/local-serial`, { masterCode: '5678', serialBaud: 19200 }))
          .status,
        400,
      );

      // POST /login/local-serial with verifiedImageB64 updates masterCode, baud, cancels relay timers, and applies pull.
      await dk.recordRelayHold(store, phone, 1, new Date(Date.now() + 60_000), 'admin');
      const updatedImage = dk.packFullHttpBin(
        syntheticFiles([{ directoryCode: '102', name: 'Jones, A', entryCode: '3344' }]),
      );
      const codeChange = await call('POST', `${G}/login/local-serial`, {
        masterCode: '5678',
        serialBaud: 19200,
        verifiedImageB64: updatedImage.toString('base64'),
      });
      assert.equal(codeChange.status, 200);
      assert.equal(codeChange.body.changed, true);
      assert.equal(codeChange.body.checking, false);
      assert.equal(codeChange.body.serialBaud, 19200);
      assert.equal(must(await dk.getGate(store, phone)).masterCode, '5678');
      assert.equal((await dk.listRelayTimers(store, phone)).length, 0);
      assert.deepEqual(
        (await dk.listRelayHolds(store, phone)).map((h) => [h.relay, h.releaseAt]),
        [
          [0, null],
          [1, null],
        ],
      );
      assert.deepEqual(
        (codeChange.body.relayHolds as dk.RelayHold[]).map((h) => h.relay),
        [0, 1],
      );
      const listRes = await call('GET', `${G}/residents`);
      assert.ok(
        (listRes.body.rows as Array<{ directoryCode: string }>).some(
          (r) => r.directoryCode === '102',
        ),
      );

      // Portal resident: buzz returns 409 with local_serial message, and autoSendReroll stages without failing.
      await dk.setPrefs(store, phone, {
        residentPortal: {
          enabled: true,
          maxRerollsPerDay: 2,
          autoSendReroll: true,
          buzzEnabled: true,
          buzzRelays: [0],
        },
      });
      const synced = await dk.syncResidentPortal(store, {
        phone,
        code: '101',
        email: 'res101@example.org',
        enabled: true,
        actor: { kind: 'user', username: 'admin' },
      });
      const residentUser = must(must(synced.record).username);
      const residentToken = await dk.createSession(store, residentUser, { strong: true });
      const residentCall = callWith({ Cookie: `sid=${residentToken}` });
      const buzz = await residentCall('POST', `/api/portal/gates/${phone}/buzz`, { relay: 0 });
      assert.equal(buzz.status, 409, JSON.stringify(buzz.body));
      assert.equal(buzz.body.error, dk.liveRelaysUnsupportedMessage('local_serial', 'series30'));
      const reroll = await residentCall('POST', `/api/portal/gates/${phone}/reroll-code`, {});
      assert.equal(reroll.status, 200, JSON.stringify(reroll.body));
      assert.equal(reroll.body.syncedToGate, false);
      assert.equal(reroll.body.nextScheduledSend, null);
      assert.equal((await dk.cacheStatus(store, phone)).edited, true);

      // Resident-only user cannot add a local_serial gate (403).
      assert.equal(
        (
          await residentCall('POST', '/api/gates/local-serial', {
            masterCode: '1234',
            systemFamily: 'series30',
            initialImageB64: initialB64,
          })
        ).status,
        403,
      );
    }),
);

test(
  'local-sync lifecycle: residents, transactions, send (match + mismatch), abort (empty & error), relay-event, concurrency',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const initialImage = dk.packFullHttpBin(syntheticFiles());
      const added = await call('POST', '/api/gates/local-serial', {
        masterCode: '1234',
        systemFamily: 'series30',
        serialBaud: 19200,
        gateConfig: {},
        initialImageB64: initialImage.toString('base64'),
      });
      assert.equal(added.status, 201);
      const phone = String(added.body.phoneNumber);
      const G = `/api/gates/${phone}`;

      // 1. Residents pull: begin -> heartbeat -> concurrency 409 -> complete.
      const rBegin = await call('POST', `${G}/local-sync/begin`, { what: 'residents' });
      assert.equal(rBegin.status, 200);
      assert.equal(rBegin.body.what, 'residents');
      assert.equal(rBegin.body.masterCode, '1234');
      assert.equal(rBegin.body.serialBaud, 19200);
      const rLease = String(rBegin.body.leaseId);
      assert.ok(rLease.length >= 16);

      // Public job view shows running localSync and NEVER leaks lease/leaseId/tokenHash/preparedSend.
      const pubJob = await call('GET', `${G}/job`);
      assert.equal(pubJob.status, 200);
      assert.equal(pubJob.body.state, 'running');
      assert.equal(pubJob.body.localSync, true);
      assert.equal('lease' in pubJob.body, false);
      assert.doesNotMatch(pubJob.raw, new RegExp(rLease));

      // Second begin while lease is active returns 409.
      assert.equal(
        (await call('POST', `${G}/local-sync/begin`, { what: 'residents' })).status,
        409,
      );

      // Heartbeat extends TTL and records phase + sanitized log line.
      const hb = await call('POST', `${G}/local-sync/${rLease}/heartbeat`, {
        phase: 'reading',
        logLine: 'Reading\x00board\nimage',
      });
      assert.equal(hb.status, 200);
      assert.equal(hb.body.ok, true);
      assert.ok(typeof hb.body.expiresAt === 'string');

      // Malformed base64 returns 400 without corrupting lease, allowing valid complete afterward.
      assert.equal(
        (await call('POST', `${G}/local-sync/${rLease}/complete`, { imageB64: 'bad!!!' })).status,
        400,
      );

      const pulled2 = dk.packFullHttpBin(
        syntheticFiles([{ directoryCode: '105', name: 'Lee, M', entryCode: '7788' }]),
      );
      const rDone = await call('POST', `${G}/local-sync/${rLease}/complete`, {
        imageB64: pulled2.toString('base64'),
        log: ['Connected 19200 baud', 'Received 131,072 bytes'],
      });
      assert.equal(rDone.status, 200);
      assert.equal(rDone.body.ok, true);
      assert.match(String(rDone.body.summary), /Web Serial/);
      assert.equal((await call('GET', `${G}/job`)).body.state, 'done');
      const history1 = await dk.listHistory(store, phone);
      assert.ok(
        history1.some(
          (e) =>
            e.action === 'pull' &&
            e.summary === 'Pulled residents (Web Serial)' &&
            e.result === 'done',
        ),
      );

      // 2. Transactions pull: missing ring trailer rejected 400, valid TMP.BIN commits.
      const tBegin = await call('POST', `${G}/local-sync/begin`, { what: 'transactions' });
      assert.equal(tBegin.status, 200);
      const tLease = String(tBegin.body.leaseId);
      const noTrailer = Buffer.alloc(dk.S30_TRANSACTIONS_SIZE, 0xff);
      assert.equal(
        (
          await call('POST', `${G}/local-sync/${tLease}/complete`, {
            rcvOutB64: noTrailer.toString('base64'),
          })
        ).status,
        400,
      );
      const txBuf = syntheticTxBuffer();
      const tDone = await call('POST', `${G}/local-sync/${tLease}/complete`, {
        rcvOutB64: txBuf.toString('base64'),
      });
      assert.equal(tDone.status, 200);
      assert.equal(tDone.body.ok, true);
      assert.equal((tDone.body.stats as { added: number }).added, 1);

      // 3. Send: stage a resident edit -> begin -> simulate Series-30 wire mutation (stamps + 0xFF tail on fw 0x31) -> verifySend passes!
      const editRes = await call('POST', `${G}/residents`, {
        directoryCode: '106',
        name: 'Park, S',
        areaCode: '214',
        phone: '5550166',
        entryCode: '6543',
        securityLevel: 0,
        hidden: false,
        cards: [],
      });
      assert.equal(editRes.status, 201);
      assert.equal((await dk.cacheStatus(store, phone)).edited, true);

      const sBegin = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: await previewDiffHash(call, G),
      });
      assert.equal(sBegin.status, 200);
      const sLease = String(sBegin.body.leaseId);
      const sendImg = Buffer.from(String(sBegin.body.sendImageB64), 'base64');
      assert.equal(sendImg.length, dk.FULLHTTP_SIZE);

      // Simulate non-0x32 board (firmware 0x31): stamps overwritten at [0x15, 0x1d) and [0xc00, 0xf80) filled with 0xFF.
      const verifiedImg = Buffer.from(sendImg);
      verifiedImg.writeUInt32LE(1700000100, 0x15);
      verifiedImg.writeUInt32LE(1700000105, 0x19);
      verifiedImg.fill(0xff, 0xc00, 0xf80);
      const sDone = await call('POST', `${G}/local-sync/${sLease}/complete`, {
        sendOutcome: 'sent',
        firmware: 0x31,
        verifiedImageB64: verifiedImg.toString('base64'),
        log: ['Sent image', 'Verified check-pull'],
      });
      assert.equal(sDone.status, 200);
      assert.equal(sDone.body.ok, true);
      assert.equal((await dk.cacheStatus(store, phone)).edited, false);

      // 4. Send mismatch: tamper with an actual resident byte -> 409 with differentBlocks, edits remain unsent!
      const edit2 = await call('POST', `${G}/residents`, {
        directoryCode: '107',
        name: 'Ng, K',
        areaCode: '214',
        phone: '5550177',
        entryCode: '9123',
        securityLevel: 0,
        hidden: false,
        cards: [],
      });
      assert.equal(edit2.status, 201);
      const sBegin2 = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: await previewDiffHash(call, G),
      });
      assert.equal(sBegin2.status, 200);
      const sLease2 = String(sBegin2.body.leaseId);
      // Return old pre-edit image as check-pull so verifySend sees differing blocks.
      const mismatch = await call('POST', `${G}/local-sync/${sLease2}/complete`, {
        sendOutcome: 'sent',
        firmware: 0x32,
        verifiedImageB64: verifiedImg.toString('base64'),
      });
      assert.equal(mismatch.status, 409);
      assert.equal(mismatch.body.ok, false);
      assert.ok(mismatch.body.differentBlocks && typeof mismatch.body.differentBlocks === 'object');
      assert.equal((await call('GET', `${G}/job`)).body.state, 'failed');
      assert.equal((await dk.cacheStatus(store, phone)).edited, true);

      // 5. Abort (DELETE): empty body (pagehide keepalive) cancels cleanly; error body marks failed.
      const aBegin1 = await call('POST', `${G}/local-sync/begin`, { what: 'residents' });
      const aLease1 = String(aBegin1.body.leaseId);
      const aDel1 = await call('DELETE', `${G}/local-sync/${aLease1}`, null);
      assert.equal(aDel1.status, 200);
      assert.equal((await call('GET', `${G}/job`)).body.state, 'idle');

      const aBegin2 = await call('POST', `${G}/local-sync/begin`, { what: 'residents' });
      const aLease2 = String(aBegin2.body.leaseId);
      const aDel2 = await call('DELETE', `${G}/local-sync/${aLease2}`, {
        error: 'USB cable disconnected',
        log: ['Read timeout'],
      });
      assert.equal(aDel2.status, 200);
      const failedJob = (await call('GET', `${G}/job`)).body;
      assert.equal(failedJob.state, 'failed');
      assert.equal(failedJob.error, 'USB cable disconnected');

      // 6. Relay event reporting via pre-authorized 'relays' lease (valid + invalid).
      const relBegin = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
      assert.equal(relBegin.status, 200);
      assert.equal(relBegin.body.what, 'relays');
      assert.equal(relBegin.body.masterCode, undefined);
      assert.equal(typeof relBegin.body.heartbeatMs, 'number');
      const relLease = String(relBegin.body.leaseId);
      const relOk = await call('POST', `${G}/local-sync/relay-event`, {
        leaseId: relLease,
        relay: 0,
        on: true,
        command: 'M',
        codes: '1' + '0'.repeat(18),
      });
      assert.equal(relOk.status, 200);
      assert.equal(relOk.body.ok, true);
      // Completed lease cannot be reused (404).
      assert.equal(
        (
          await call('POST', `${G}/local-sync/relay-event`, {
            leaseId: relLease,
            relay: 0,
            on: false,
            command: 'M',
            codes: '0'.repeat(19),
          })
        ).status,
        404,
      );
      const histAfterRelay = await dk.listHistory(store, phone);
      assert.ok(
        histAfterRelay.some(
          (e) => e.action === 'relay' && /\(Web Serial\)$/.test(String(e.summary)),
        ),
      );
      // Validation errors (missing leaseId, bad relay/command/codes).
      assert.equal(
        (
          await call('POST', `${G}/local-sync/relay-event`, {
            relay: 0,
            on: true,
            command: 'M',
            codes: '0'.repeat(19),
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await call('POST', `${G}/local-sync/relay-event`, {
            leaseId: 'abc',
            relay: 25,
            on: true,
            command: 'M',
            codes: '0'.repeat(19),
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await call('POST', `${G}/local-sync/relay-event`, {
            leaseId: 'abc',
            relay: 0,
            on: true,
            command: 'Z',
            codes: '0'.repeat(19),
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await call('POST', `${G}/local-sync/relay-event`, {
            leaseId: 'abc',
            relay: 0,
            on: true,
            command: 'M',
            codes: '012',
          })
        ).status,
        400,
      );
    }),
);

test(
  'Web Serial relay test follows localRelays: below Rev Y and on Series 4E both begin and relay-event are 409',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      await dk.registerGate(
        store,
        {
          phoneNumber: '2145550301',
          masterCode: '1234',
          dksUser: '',
          dksPassword: '',
          systemFamily: 'series30',
          connType: 'local_serial',
          serialBaud: 19200,
        },
        'admin',
      );
      await dk.registerGate(
        store,
        {
          phoneNumber: '2145550302',
          masterCode: '1234',
          dksUser: '',
          dksPassword: '',
          systemFamily: 'series4e',
          connType: 'local_serial',
          serialBaud: 19200,
        },
        'admin',
      );
      const event = { leaseId: 'abc', relay: 1, on: true, command: 'M', codes: '0'.repeat(19) };
      await dk.setGateBoardProfile(store, '2145550301', {
        boardModel: '1833',
        boardRevision: 'X',
        memPlus: null,
      });
      const revision =
        "Live relay control needs board revision Y or later, and this gate's board revision is set to X. If that is wrong, change it in Gate login.";
      for (const [url, body] of [
        ['local-sync/begin', { what: 'relays' }],
        ['local-sync/relay-event', event],
      ] as const) {
        const refused = await call('POST', `/api/gates/2145550301/${url}`, body);
        assert.equal(refused.status, 409, url);
        assert.equal(refused.body.error, revision, url);
        assert.doesNotMatch(String(refused.body.error), /Web Serial/);
        const family = await call('POST', `/api/gates/2145550302/${url}`, body);
        assert.equal(family.status, 409, url);
        assert.equal(
          family.body.error,
          'Local serial relay control is not supported on Series 4E gates.',
          url,
        );
      }
      // Rev Y brings the relay test back.
      await dk.setGateBoardProfile(store, '2145550301', {
        boardModel: '1833',
        boardRevision: 'Y',
        memPlus: null,
      });
      assert.equal(
        (await call('POST', '/api/gates/2145550301/local-sync/begin', { what: 'relays' })).status,
        200,
      );
    }),
);

test(
  'Web Serial relay events keep the hold record: a hold writes a row, a confirmed release deletes it, timed or not',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const phone = '2145550303';
      await dk.registerGate(
        store,
        {
          phoneNumber: phone,
          masterCode: '1234',
          dksUser: '',
          dksPassword: '',
          systemFamily: 'series30',
          connType: 'local_serial',
          serialBaud: 19200,
        },
        'admin',
      );
      const relayEvent = async (relay: number, on: boolean, codes: string) => {
        const begin = await call('POST', `/api/gates/${phone}/local-sync/begin`, {
          what: 'relays',
        });
        assert.equal(begin.status, 200);
        const done = await call('POST', `/api/gates/${phone}/local-sync/relay-event`, {
          leaseId: begin.body.leaseId,
          relay,
          on,
          command: 'M',
          codes,
        });
        assert.equal(done.status, 200);
      };
      const holds = async () =>
        (await dk.listRelayHolds(store, phone)).map((h) => [
          h.relay,
          h.releaseAt === null ? 'untimed' : 'timed',
          h.setBy,
        ]);
      const codes = (...on: number[]) =>
        Array.from({ length: 19 }, (_, relay) => (on.includes(relay) ? '1' : '0')).join('');
      // A hold writes an untimed row set by the admin; another relay reported on is recorded as seen at the gate.
      await relayEvent(1, true, codes(1, 2));
      assert.deepEqual(await holds(), [
        [1, 'untimed', 'admin'],
        [2, 'untimed', dk.RELAY_HOLD_SEEN_ON_BOARD],
      ]);
      // A hold leaves a timed row and its timer as they are.
      const soon = new Date(Date.now() + 60_000);
      await dk.recordRelayHold(store, phone, 0, soon, 'bob');
      await relayEvent(0, true, codes(0, 1, 2));
      assert.deepEqual(
        (await dk.listRelayTimers(store, phone)).map((t) => [t.relay, t.releaseAt, t.setBy]),
        [[0, soon.toISOString(), 'bob']],
      );
      // A release the codes confirm deletes the timed row; codes reporting a relay off remove its untimed row.
      await relayEvent(0, false, codes(1));
      assert.deepEqual(await holds(), [[1, 'untimed', 'admin']]);
      // A timer that failed 10 times goes too.
      await dk.recordRelayHold(store, phone, 3, new Date(Date.now() - 1000), 'bob');
      await dk.run(store, 'UPDATE relay_timers SET attempts = 10 WHERE phone = $1 AND relay = 3', [
        phone,
      ]);
      await relayEvent(3, false, codes(1));
      assert.deepEqual(await holds(), [[1, 'untimed', 'admin']]);
      // A release the codes do not confirm keeps the row.
      await relayEvent(1, false, codes(1));
      assert.deepEqual(await holds(), [[1, 'untimed', 'admin']]);
    }),
);

test(
  'local-sync security: roles, API keys, step-up, leaseAuth, cross-session ownership, 10-area-code guard, and lease expiry',
  { timeout: 60000 },
  () =>
    withServer(
      async ({ store, call, callWith, createUserAndCall }) => {
        const initialImage = dk.packFullHttpBin(syntheticFiles());
        const added = await call('POST', '/api/gates/local-serial', {
          masterCode: '1234',
          systemFamily: 'series30',
          serialBaud: 19200,
          gateConfig: {},
          initialImageB64: initialImage.toString('base64'),
        });
        assert.equal(added.status, 201);
        const phone = String(added.body.phoneNumber);
        const G = `/api/gates/${phone}`;

        // Non-admin roles (readonly, editor) are refused (403).
        const { caller: viewerCall } = await createUserAndCall('viewer');
        const { caller: editorCall } = await createUserAndCall('editor');
        const { caller: admin2Call } = await createUserAndCall('admin2');
        await dk.grantAccess(store, phone, 'viewer', 'readonly', 'admin');
        await dk.grantAccess(store, phone, 'editor', 'editor', 'admin');
        await dk.grantAccess(store, phone, 'admin2', 'admin', 'admin');
        assert.equal(
          (await viewerCall('POST', `${G}/local-sync/begin`, { what: 'residents' })).status,
          403,
        );
        assert.equal(
          (await editorCall('POST', `${G}/local-sync/begin`, { what: 'residents' })).status,
          403,
        );

        // API key is refused (webOnly -> 403).
        const keyRes = await call('POST', `${G}/api-keys`, { name: 'ci', role: 'admin' });
        assert.equal(keyRes.status, 201);
        const apiKeyCall = callWith({ Authorization: `Bearer ${String(keyRes.body.key)}` });
        assert.equal(
          (await apiKeyCall('POST', `${G}/local-sync/begin`, { what: 'residents' })).status,
          403,
        );

        // Missing step-up on weakadmin (when strong admin required) refuses begin/login/local-serial.
        await dk.setPrefs(store, phone, { requireStrongAdmin: true });
        const { caller: weakAdminCall } = await createUserAndCall('weakadmin', { strong: false });
        await dk.grantAccess(store, phone, 'weakadmin', 'admin', 'admin');
        assert.equal(
          (await weakAdminCall('POST', `${G}/local-sync/begin`, { what: 'residents' })).status,
          403,
        );
        assert.equal(
          (await weakAdminCall('POST', `${G}/login/local-serial`, { serialBaud: 9600 })).status,
          403,
        );

        // Acquire a lease as admin (strong), then simulate session losing strong/fresh step-up mid-transfer:
        // leaseAuth allows heartbeat & complete to finish while STILL blocking another admin session (403).
        const b1 = await call('POST', `${G}/local-sync/begin`, { what: 'residents' });
        assert.equal(b1.status, 200);
        const leaseId = String(b1.body.leaseId);

        // Cross-session access by another admin is refused (403).
        assert.equal(
          (await admin2Call('POST', `${G}/local-sync/${leaseId}/heartbeat`, { phase: 'reading' }))
            .status,
          403,
        );
        assert.equal((await admin2Call('DELETE', `${G}/local-sync/${leaseId}`, null)).status, 403);

        // Clear strong_at on admin's session mid-transfer; leaseAuth still allows heartbeat & complete!
        await dk.run(store, 'UPDATE sessions SET strong_at = NULL WHERE username = $1', ['admin']);
        const hbMid = await call('POST', `${G}/local-sync/${leaseId}/heartbeat`, {
          phase: 'reading',
        });
        assert.equal(hbMid.status, 200);
        const compMid = await call('POST', `${G}/local-sync/${leaseId}/complete`, {
          imageB64: initialImage.toString('base64'),
        });
        assert.equal(compMid.status, 200);

        // Restore strong session for admin: a gate set to 10 area codes begins residents, send and transactions leases.
        await dk.run(store, 'UPDATE sessions SET strong_at = NOW() WHERE username = $1', ['admin']);
        await dk.setPrefs(store, phone, { gateConfig: { areaCodes: '10 Area Codes' } });
        assert.equal(
          (
            await call('POST', `${G}/residents`, {
              directoryCode: '106',
              name: 'Park, S',
              areaCode: '214',
              phone: '5550166',
              entryCode: '6543',
              securityLevel: 0,
              hidden: false,
              cards: [],
            })
          ).status,
          201,
        );
        for (const what of ['residents', 'send', 'transactions']) {
          const on10 = await call('POST', `${G}/local-sync/begin`, {
            what,
            ...(what === 'send' && { expectedDiffHash: await previewDiffHash(call, G) }),
          });
          assert.equal(on10.status, 200, `${what}: ${JSON.stringify(on10.body)}`);
          await call('DELETE', `${G}/local-sync/${String(on10.body.leaseId)}`, null);
        }
        await dk.setPrefs(store, phone, { gateConfig: { areaCodes: '255 Area Codes' } });

        // Lease expiry: with short TTL (120 ms), waiting > 150 ms expires the lease lazily on GET /job and frees the gate.
        const expBegin = await call('POST', `${G}/local-sync/begin`, { what: 'residents' });
        assert.equal(expBegin.status, 200);
        const expLease = String(expBegin.body.leaseId);
        await new Promise((r) => setTimeout(r, 180));
        const afterExpiry = await call('GET', `${G}/job`);
        assert.equal(afterExpiry.body.state, 'failed');
        assert.match(String(afterExpiry.body.error), /timed out/i);
        assert.equal(
          (await call('POST', `${G}/local-sync/${expLease}/heartbeat`, { phase: 'reading' }))
            .status,
          404,
        );
        const fresh = await call('POST', `${G}/local-sync/begin`, { what: 'residents' });
        assert.equal(fresh.status, 200);
        await call('DELETE', `${G}/local-sync/${String(fresh.body.leaseId)}`, null);
      },
      { localSyncLeaseMs: 120 },
    ),
);

test(
  'Round 1 review fixes: H1 sanitizeClientLine, L3 logLines, M1 relays leaseAuth/no-masterCode, M3 DKS lock isolation & fallback labels, G-B2/L1 10-area-code & rollback',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, createUserAndCall }) => {
      const initialImage = dk.packFullHttpBin(syntheticFiles());
      const initialB64 = initialImage.toString('base64');

      // H1: sanitizeClientLine defensively masks `config <4 hex pairs>` (with or without 0x prefix).
      assert.equal(
        sanitizeClientLine('Board 50 00; config 34 38 32 31 00 eb 40 00'),
        'Board 50 00; config ** ** ** ** 00 eb 40 00',
      );
      assert.equal(
        sanitizeClientLine('Board 0x50 0x00; config 0x34 0x38 0x32 0x31 0x00 0xeb 0x40'),
        'Board 0x50 0x00; config ** ** ** ** 0x00 0xeb 0x40',
      );
      assert.equal(sanitizeClientLine('CONFIG AA BB CC DD 01 02'), 'CONFIG ** ** ** ** 01 02');

      // POST /api/gates/local-serial accepts a gate set to 10 area codes.
      const add10 = await call('POST', '/api/gates/local-serial', {
        masterCode: '1234',
        systemFamily: 'series30',
        serialBaud: 19200,
        gateConfig: { areaCodes: '10 Area Codes' },
        initialImageB64: tenImage().toString('base64'),
      });
      assert.equal(add10.status, 201, JSON.stringify(add10.body));

      // Set up two DKS VoIP gates sharing the SAME DKS account (`shared_dks`) for M3 + M1 + L1 tests.
      await dk.beginAddGate(
        store,
        {
          phoneNumber: '2145550111',
          masterCode: '1234',
          systemFamily: 'series30',
          dksUser: 'shared_dks',
          dksPassword: 'pw',
          connType: 'dks_voip',
        },
        'admin',
      );
      await dk.confirmGate(store, '2145550111', 'admin');
      await dk.beginAddGate(
        store,
        {
          phoneNumber: '2145550222',
          masterCode: '1234',
          systemFamily: 'series30',
          dksUser: 'shared_dks',
          dksPassword: 'pw',
          connType: 'dks_voip',
        },
        'admin',
      );
      await dk.confirmGate(store, '2145550222', 'admin');
      // Simulate missing master code on Gate B to verify `what: 'relays'` does not require it.
      await dk.run(store, 'UPDATE managed_gates SET master_code = $1 WHERE phone = $2', [
        encrypt(store, ''),
        '2145550222',
      ]);
      await dk.setPrefs(store, '2145550111', { gateConfig: { areaCodes: '255 Area Codes' } });
      await dk.setPrefs(store, '2145550222', { gateConfig: { areaCodes: '10 Area Codes' } });

      // POST /login/local-serial accepts a gate set to 10 area codes (a third gate, so Gate B keeps its DKS connection).
      await dk.beginAddGate(
        store,
        {
          phoneNumber: '2145550333',
          masterCode: '1234',
          systemFamily: 'series30',
          dksUser: 'other_dks',
          dksPassword: 'pw',
          connType: 'dks_voip',
        },
        'admin',
      );
      await dk.confirmGate(store, '2145550333', 'admin');
      await dk.setPrefs(store, '2145550333', { gateConfig: { areaCodes: '10 Area Codes' } });
      const switch10 = await call('POST', '/api/gates/2145550333/login/local-serial', {
        masterCode: '1234',
        serialBaud: 19200,
        verifiedImageB64: tenImage().toString('base64'),
      });
      assert.equal(switch10.status, 200, JSON.stringify(switch10.body));
      assert.equal(must(await dk.getGate(store, '2145550333')).connType, 'local_serial');

      // M3: Active local-sync lease on Gate A (dks_voip, shared_dks) blocks Gate A (409)
      //     but does NOT block Gate B on the SAME DKS account (`shared_dks`)!
      const aBegin = await call('POST', '/api/gates/2145550111/local-sync/begin', {
        what: 'residents',
      });
      assert.equal(aBegin.status, 200);
      const aLease = String(aBegin.body.leaseId);
      // Same gate A is blocked for another local sync or server pull (409).
      assert.equal(
        (await call('POST', '/api/gates/2145550111/local-sync/begin', { what: 'transactions' }))
          .status,
        409,
      );
      assert.equal(
        (await call('POST', '/api/gates/2145550111/pull', { what: 'residents' })).status,
        409,
      );
      // Gate B (same DKS account `shared_dks`) is NOT blocked!
      const bBegin = await call('POST', '/api/gates/2145550222/local-sync/begin', {
        what: 'relays',
      });
      assert.equal(
        bBegin.status,
        200,
        `expected Gate B on shared DKS account not to be blocked, got ${JSON.stringify(bBegin.body)}`,
      );
      // M1: Gate B has NO masterCode AND is in 10-area-code mode, yet `what: 'relays'` succeeded and returned no masterCode!
      assert.equal(bBegin.body.masterCode, undefined);
      const bExpiresMs = Date.parse(String(bBegin.body.expiresAt)) - Date.now();
      assert.ok(
        bExpiresMs > 30_000 && bExpiresMs <= 65_000,
        `expected ~60s relay TTL, got ${bExpiresMs}ms`,
      );
      const bLease = String(bBegin.body.leaseId);

      // M1: Wrong lease `what` (residents lease passed to relay-event -> 409; relays lease passed to /complete -> 409).
      assert.equal(
        (
          await call('POST', '/api/gates/2145550111/local-sync/relay-event', {
            leaseId: aLease,
            relay: 0,
            on: true,
            command: 'M',
            codes: '1' + '0'.repeat(18),
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await call('POST', `/api/gates/2145550222/local-sync/${bLease}/complete`, {
            imageB64: initialB64,
          })
        ).status,
        409,
      );

      // M1: Cross-session relay-event is blocked (403); session losing strong_at mid-toggle STILL completes via leaseAuth!
      const { caller: admin2Call } = await createUserAndCall('admin2');
      await dk.grantAccess(store, '2145550222', 'admin2', 'admin', 'admin');
      await dk.setPrefs(store, '2145550222', { requireStrongAdmin: true });
      assert.equal(
        (
          await admin2Call('POST', '/api/gates/2145550222/local-sync/relay-event', {
            leaseId: bLease,
            relay: 0,
            on: true,
            command: 'M',
            codes: '1' + '0'.repeat(18),
          })
        ).status,
        403,
      );
      await dk.run(store, 'UPDATE sessions SET strong_at = NULL WHERE username = $1', ['admin']);
      const bRelOk = await call('POST', '/api/gates/2145550222/local-sync/relay-event', {
        leaseId: bLease,
        relay: 0,
        on: true,
        command: 'M',
        codes: '1' + '0'.repeat(18),
      });
      assert.equal(bRelOk.status, 200);
      // Restore strong_at for subsequent tests.
      await dk.run(store, 'UPDATE sessions SET strong_at = NOW() WHERE username = $1', ['admin']);
      // M3: Relay history on non-client gate is labeled "(Web Serial on-site fallback)".
      const bHist = await dk.listHistory(store, '2145550222');
      assert.ok(
        bHist.some(
          (e) => e.action === 'relay' && /\(Web Serial on-site fallback\)$/.test(String(e.summary)),
        ),
      );

      // L3: Heartbeat accepts buffered `logLines` (up to 50) and scrubs master code bytes; >50 lines returns 400.
      const tooMany = await call('POST', `/api/gates/2145550111/local-sync/${aLease}/heartbeat`, {
        logLines: Array.from({ length: 51 }, (_, i) => `line ${i}`),
      });
      assert.equal(tooMany.status, 400);
      const hbLines = await call('POST', `/api/gates/2145550111/local-sync/${aLease}/heartbeat`, {
        phase: 'reading',
        logLine: 'Handshake ok',
        logLines: ['Board 50 00; config 31 32 33 34 00 eb 40', 'Read 50%'],
      });
      assert.equal(hbLines.status, 200);
      const jobDuring = (await call('GET', '/api/gates/2145550111/job')).body;
      const joinedLog = (jobDuring.log as string[]).join('\n');
      assert.match(joinedLog, /Handshake ok/);
      assert.match(joinedLog, /config \*\* \*\* \*\* \*\* 00 eb 40/);
      assert.doesNotMatch(joinedLog, /31 32 33 34/);
      assert.match(joinedLog, /Read 50%/);

      // Complete Gate A pull and verify M3 on-site fallback label in History.
      const aComplete = await call('POST', `/api/gates/2145550111/local-sync/${aLease}/complete`, {
        imageB64: initialB64,
      });
      assert.equal(aComplete.status, 200);
      assert.match(String(aComplete.body.summary), /\(Web Serial on-site fallback\)$/);
      const aHist = await dk.listHistory(store, '2145550111');
      assert.ok(
        aHist.some(
          (e) => e.action === 'pull' && /\(Web Serial on-site fallback\)$/.test(String(e.summary)),
        ),
      );

      // L1: Rollback test on POST /login/local-serial when applyResidentsPull throws mid-switch.
      // Trigger an error inside applyResidentsPull by forcing a DB error via a temporary trigger on gate_files,
      // then confirm the gate login was rolled back to connType = 'dks_voip' with original dksUser intact.
      await dk.run(
        store,
        `
      CREATE OR REPLACE FUNCTION fail_gate_files_once() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'simulated pull write failure';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_fail_gate_files BEFORE INSERT OR UPDATE ON gate_files
      FOR EACH ROW EXECUTE FUNCTION fail_gate_files_once();
    `,
      );
      try {
        const failedSwitch = await call('POST', '/api/gates/2145550111/login/local-serial', {
          masterCode: '9999',
          serialBaud: 9600,
          verifiedImageB64: initialB64,
        });
        assert.equal(failedSwitch.status, 500);
      } finally {
        await dk.run(
          store,
          'DROP TRIGGER IF EXISTS trg_fail_gate_files ON gate_files; DROP FUNCTION IF EXISTS fail_gate_files_once();',
        );
      }
      const rolledBack = await dk.getGate(store, '2145550111');
      assert.equal(rolledBack?.connType, 'dks_voip');
      assert.equal(rolledBack?.dksUser, 'shared_dks');
      assert.equal(rolledBack?.masterCode, '1234');
    }),
);

test(
  'M2 + shutdown deadlock fix: non-critical leases cancel immediately; critical send lease completes cleanly during stop()',
  { timeout: 60000 },
  () =>
    withServer(async ({ app, call }) => {
      const initialImage = dk.packFullHttpBin(syntheticFiles());
      const initialB64 = initialImage.toString('base64');

      // Create two local_serial gates: Gate 1 holds a non-critical `reading` lease; Gate 2 holds a critical `writing` send lease.
      const g1Res = await call('POST', '/api/gates/local-serial', {
        masterCode: '1234',
        systemFamily: 'series30',
        serialBaud: 19200,
        gateConfig: {},
        initialImageB64: initialB64,
      });
      assert.equal(g1Res.status, 201);
      const phone1 = String(g1Res.body.phoneNumber);

      const g2Res = await call('POST', '/api/gates/local-serial', {
        masterCode: '1234',
        systemFamily: 'series30',
        serialBaud: 19200,
        gateConfig: {},
        initialImageB64: initialB64,
      });
      assert.equal(g2Res.status, 201);
      const phone2 = String(g2Res.body.phoneNumber);

      // Stage an edit on Gate 2 so we can begin a `send` lease and advance it to phase 'writing'.
      assert.equal(
        (
          await call('POST', `/api/gates/${phone2}/residents`, {
            directoryCode: '108',
            name: 'Drain, T',
            areaCode: '214',
            phone: '5550188',
            entryCode: '7788',
            securityLevel: 0,
            hidden: false,
            cards: [],
          })
        ).status,
        201,
      );

      const r1 = await call('POST', `/api/gates/${phone1}/local-sync/begin`, { what: 'residents' });
      assert.equal(r1.status, 200);
      const lease1 = String(r1.body.leaseId);
      assert.equal(
        (
          await call('POST', `/api/gates/${phone1}/local-sync/${lease1}/heartbeat`, {
            phase: 'reading',
          })
        ).status,
        200,
      );

      const s2 = await call('POST', `/api/gates/${phone2}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: await previewDiffHash(call, `/api/gates/${phone2}`),
      });
      assert.equal(s2.status, 200);
      const lease2 = String(s2.body.leaseId);
      const sendImg = Buffer.from(String(s2.body.sendImageB64), 'base64');
      assert.equal(
        (
          await call('POST', `/api/gates/${phone2}/local-sync/${lease2}/heartbeat`, {
            phase: 'writing',
          })
        ).status,
        200,
      );

      // Start graceful stop() in the background: it cancels Gate 1's non-critical lease immediately,
      // keeps HTTP open for Gate 2's critical writing lease, and refuses new non-allowlisted requests with 503.
      let stopResolved = false;
      const stopPromise = app.stop('test-shutdown').then(() => {
        stopResolved = true;
      });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(stopResolved, false, 'stop() should wait for critical writing local-sync lease');

      // Ordinary routes and /local-sync/begin return 503 during shutdown.
      assert.equal((await call('GET', '/api/gates')).status, 503);
      assert.equal(
        (await call('POST', `/api/gates/${phone1}/local-sync/begin`, { what: 'residents' })).status,
        503,
      );

      // HH-2: usbDrain admits only already-critical leases, so non-critical lease1 heartbeat returns 503 SERVER_RESTARTING.
      const hb1 = await call('POST', `/api/gates/${phone1}/local-sync/${lease1}/heartbeat`, {
        phase: 'reading',
      });
      assert.equal(hb1.status, 503);
      assert.equal(hb1.body.code, 'SERVER_RESTARTING');

      // Critical lease2 heartbeat and completion ARE allowed through while stopping!
      const hb2 = await call('POST', `/api/gates/${phone2}/local-sync/${lease2}/heartbeat`, {
        phase: 'verifying',
      });
      assert.equal(hb2.status, 200);
      const comp2 = await call('POST', `/api/gates/${phone2}/local-sync/${lease2}/complete`, {
        sendOutcome: 'sent',
        firmware: 0x32,
        verifiedImageB64: sendImg.toString('base64'),
      });
      assert.equal(comp2.status, 200);
      assert.equal(comp2.body.ok, true);

      // Now stop() finishes cleanly without deadlock!
      await stopPromise;
      assert.equal(stopResolved, true);
    }),
);

test(
  'area-code mode: the Web Serial add, complete (residents and send) and POST /login/local-serial record the mode',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const image = (
        extra: Array<{ directoryCode: string; name: string; entryCode: string }> = [],
      ) => dk.packFullHttpBin(syntheticFiles(extra, ''));
      const added = await call('POST', '/api/gates/local-serial', {
        masterCode: '1234',
        systemFamily: 'series30',
        serialBaud: 19200,
        gateConfig: {},
        initialImageB64: image().toString('base64'),
      });
      assert.equal(added.status, 201);
      const phone = String(added.body.phoneNumber);
      const G = `/api/gates/${phone}`;
      const modes = async () => [
        (
          await dk.all<{ m: number | null }>(
            store,
            "SELECT DISTINCT area_code_mode AS m FROM gate_files WHERE phone = $1 AND copy = 'base'",
            [phone],
          )
        ).map((r) => r.m),
        must(
          await dk.one<{ m: number }>(
            store,
            'SELECT area_code_mode AS m FROM gate_working WHERE phone = $1',
            [phone],
          ),
        ).m,
        must(
          (
            await dk.all<{ m: number | null }>(
              store,
              'SELECT area_code_mode AS m FROM gate_pull_archive WHERE phone = $1 ORDER BY id DESC LIMIT 1',
              [phone],
            )
          )[0],
        ).m,
      ];
      const forget = async () => {
        await dk.run(store, 'UPDATE gate_files SET area_code_mode = NULL WHERE phone = $1', [
          phone,
        ]);
        await dk.run(store, 'UPDATE gate_pull_archive SET area_code_mode = NULL WHERE phone = $1', [
          phone,
        ]);
      };
      // The image states no mode and the gate has no base: the setting (255, which Web Serial requires).
      assert.deepEqual(await modes(), [[255], 255, 255]);

      await forget();
      const rLease = String(
        (await call('POST', `${G}/local-sync/begin`, { what: 'residents' })).body.leaseId,
      );
      const pulled = image([{ directoryCode: '105', name: 'Lee, M', entryCode: '7788' }]);
      assert.equal(
        (
          await call('POST', `${G}/local-sync/${rLease}/complete`, {
            imageB64: pulled.toString('base64'),
          })
        ).status,
        200,
      );
      assert.deepEqual(await modes(), [[255], 255, 255]);

      await forget();
      assert.equal(
        (
          await call('POST', `${G}/residents`, {
            directoryCode: '106',
            name: 'Park, S',
            phone: '5550166',
            entryCode: '6543',
            securityLevel: 0,
            hidden: false,
            cards: [],
          })
        ).status,
        201,
      );
      const sBegin = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: await previewDiffHash(call, G),
      });
      assert.equal(sBegin.status, 200);
      const sendImg = Buffer.from(String(sBegin.body.sendImageB64), 'base64');
      const sDone = await call('POST', `${G}/local-sync/${String(sBegin.body.leaseId)}/complete`, {
        sendOutcome: 'sent',
        firmware: 0x32,
        verifiedImageB64: sendImg.toString('base64'),
      });
      assert.equal(sDone.status, 200, JSON.stringify(sDone.body));
      assert.deepEqual(await modes(), [[255], 255, 255]);

      await forget();
      const changed = await call('POST', `${G}/login/local-serial`, {
        masterCode: '5678',
        serialBaud: 19200,
        verifiedImageB64: image([
          { directoryCode: '102', name: 'Jones, A', entryCode: '3344' },
        ]).toString('base64'),
      });
      assert.equal(changed.status, 200);
      assert.deepEqual(await modes(), [[255], 255, 255]);
    }),
);

test(
  'area-code mode: 10-area-code gates of 64,000 and 63,104 bytes send and verify over Web Serial; a 63,104-byte base stores a Web Serial image as pulled',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const modes = async (phone: string) => [
        (
          await dk.all<{ m: number | null }>(
            store,
            "SELECT DISTINCT area_code_mode AS m FROM gate_files WHERE phone = $1 AND copy = 'base'",
            [phone],
          )
        ).map((r) => r.m),
        must(
          await dk.one<{ m: number }>(
            store,
            'SELECT area_code_mode AS m FROM gate_working WHERE phone = $1',
            [phone],
          ),
        ).m,
      ];
      const baseNamesLength = async (phone: string) =>
        must(must(await dk.readBaseFiles(store, phone)).files['names.bin']).length;
      const addResident = async (phone: string, directoryCode: string) =>
        assert.equal(
          (
            await call('POST', `/api/gates/${phone}/residents`, {
              directoryCode,
              name: 'Park, S',
              areaCode: '214',
              phone: '5550166',
              entryCode: '6543',
              securityLevel: 0,
              hidden: false,
              cards: [],
            })
          ).status,
          201,
        );
      // Sends the working copy over a Web Serial lease; the board takes the image as sent.
      const sendOverWebSerial = async (phone: string) => {
        const begin = await call('POST', `/api/gates/${phone}/local-sync/begin`, {
          what: 'send',
          expectedDiffHash: await previewDiffHash(call, `/api/gates/${phone}`),
        });
        assert.equal(begin.status, 200, JSON.stringify(begin.body));
        const image = Buffer.from(String(begin.body.sendImageB64), 'base64');
        assert.equal(image.length, dk.FULLHTTP_SIZE);
        const done = await call(
          'POST',
          `/api/gates/${phone}/local-sync/${String(begin.body.leaseId)}/complete`,
          {
            sendOutcome: 'sent',
            firmware: 0x32,
            verifiedImageB64: image.toString('base64'),
          },
        );
        assert.equal(done.status, 200, JSON.stringify(done.body));
        return image;
      };
      const tenGate = (phone: string) =>
        dk
          .beginAddGate(
            store,
            {
              phoneNumber: phone,
              masterCode: '1234',
              systemFamily: 'series30',
              dksUser: `dks${phone}`,
              dksPassword: 'pw',
              connType: 'dks_cellular',
            },
            'admin',
          )
          .then(() => dk.confirmGate(store, phone, 'admin'))
          .then(() => dk.setPrefs(store, phone, { gateConfig: { areaCodes: '10 Area Codes' } }));
      const ten = tenFiles();
      const short = { ...ten, 'names.bin': dk.namesFromWire(ten['names.bin'], dk.NAMES_10_LENGTH) };

      // A Web Serial gate added in 10-area-code mode: 64,000 bytes, mode 10, sends and verifies.
      const added = await call('POST', '/api/gates/local-serial', {
        masterCode: '1234',
        systemFamily: 'series30',
        serialBaud: 19200,
        gateConfig: { areaCodes: '10 Area Codes' },
        initialImageB64: tenImage().toString('base64'),
      });
      assert.equal(added.status, 201);
      const s2 = String(added.body.phoneNumber);
      assert.deepEqual([await modes(s2), await baseNamesLength(s2)], [[[10], 10], 64000]);
      await addResident(s2, '106');
      await sendOverWebSerial(s2);
      assert.deepEqual(
        [await modes(s2), await baseNamesLength(s2), (await dk.cacheStatus(store, s2)).edited],
        [[[10], 10], 64000, false],
      );

      // A gate whose base is 63,104 bytes, now on Web Serial: the image goes out in wire shape and verifies; its check pull
      // becomes the base as pulled, 64,000 bytes in mode 10.
      await tenGate('2145550444');
      await dk.applyPull(store, '2145550444', short, 10);
      await dk.updateGateLogin(store, '2145550444', {
        connType: 'local_serial',
        serialBaud: 19200,
      });
      await addResident('2145550444', '106');
      const sent = await sendOverWebSerial('2145550444');
      assert.ok(
        dk
          .unpackFullHttpBin(sent)
          ['names.bin'].subarray(dk.NAMES_PAD_OFFSET, dk.NAMES_PAD_OFFSET + dk.NAMES_PAD_LENGTH)
          .every((b) => b === 0xff),
      );
      assert.deepEqual(
        [
          await modes('2145550444'),
          await baseNamesLength('2145550444'),
          (await dk.cacheStatus(store, '2145550444')).edited,
        ],
        [[[10], 10], 64000, false],
      );

      // POST /login/local-serial on a gate whose base is 63,104 bytes stores the 64,000-byte image as pulled, in mode 10.
      await tenGate('2145550555');
      await dk.applyPull(store, '2145550555', short, 10);
      const switched = await call('POST', '/api/gates/2145550555/login/local-serial', {
        masterCode: '1234',
        serialBaud: 19200,
        verifiedImageB64: dk.packFullHttpBin(short).toString('base64'),
      });
      assert.equal(switched.status, 200, JSON.stringify(switched.body));
      assert.deepEqual(
        [await modes('2145550555'), await baseNamesLength('2145550555')],
        [[[10], 10], 64000],
      );
      assert.ok(
        must(must(await dk.readBaseFiles(store, '2145550555')).files['names.bin']).equals(
          ten['names.bin'],
        ),
      );
    }),
);

test(
  "Gate login on Local RS-232: both synchronous paths refuse a change of type while a relay hold is recorded, under the gate's lock",
  { timeout: 60000 },
  () =>
    withServer(async ({ app, store, call }) => {
      const initialB64 = dk.packFullHttpBin(syntheticFiles()).toString('base64');
      const updatedB64 = dk
        .packFullHttpBin(
          syntheticFiles([{ directoryCode: '102', name: 'Jones, A', entryCode: '3344' }]),
        )
        .toString('base64');
      const phone = '2145550404';
      const G = `/api/gates/${phone}`;
      await dk.registerGate(
        store,
        {
          phoneNumber: phone,
          masterCode: '1234',
          systemFamily: 'series30',
          dksUser: 'site_dks',
          dksPassword: 'pw',
          connType: 'im_server_modem',
        },
        'admin',
      );
      const hasResident = async (code: string) =>
        (
          ((await call('GET', `${G}/residents`)).body.rows as
            { directoryCode: string }[] | undefined) ?? []
        ).some((r) => r.directoryCode === code);
      const text =
        `${dk.CONN_TYPE_META.local_serial.label} has no live relay control for this gate, so the app could not release a relay after the change. ` +
        'Relay 1 is recorded as held open (seen held at the gate). Release it first. If it is not held any more, remove the record in Gate login.';

      // A hold refuses both paths; nothing is saved and the submitted image is not applied.
      await dk.recordRelayHold(store, phone, 1, null, dk.RELAY_HOLD_SEEN_ON_BOARD);
      const put = await call('PUT', `${G}/login`, { connType: 'local_serial' });
      assert.deepEqual([put.status, put.body.error], [409, text]);
      const post = await call('POST', `${G}/login/local-serial`, {
        masterCode: '5678',
        verifiedImageB64: updatedB64,
      });
      assert.deepEqual([post.status, post.body.error], [409, text]);
      const kept = must(await dk.getGate(store, phone));
      assert.deepEqual([kept.connType, kept.masterCode], ['im_server_modem', '1234']);
      assert.equal(await hasResident('102'), false);
      assert.equal(
        (await dk.listHistory(store, phone)).filter((e) => e.action === 'login').length,
        0,
      );

      // After "Remove record" the switch goes through.
      await dk.clearRelayHold(store, phone, 1);
      const switched = await call('POST', `${G}/login/local-serial`, {
        verifiedImageB64: initialB64,
      });
      assert.equal(switched.status, 200, JSON.stringify(switched.body));
      // A gate that is already Local RS-232 is never refused: the type is kept.
      await dk.recordRelayHold(store, phone, 1, null, dk.RELAY_HOLD_SEEN_ON_BOARD);
      assert.equal(
        (await call('POST', `${G}/login/local-serial`, { serialBaud: 9600 })).status,
        200,
      );
      assert.equal((await call('PUT', `${G}/login`, { serialBaud: 19200 })).status, 200);
      await dk.clearRelayHold(store, phone, 1);

      // While a Web Serial lease is open both are refused and nothing is applied; the busy text says "connection".
      const lease = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
      assert.equal(lease.status, 200);
      const during = await call('POST', `${G}/login/local-serial`, {
        masterCode: '5678',
        verifiedImageB64: updatedB64,
      });
      assert.deepEqual(
        [during.status, during.body.error],
        [409, 'A Local RS-232 (Web Serial) sync is already running on this gate'],
      );
      assert.equal((await call('PUT', `${G}/login`, { serialBaud: 9600 })).status, 409);
      assert.equal(await hasResident('102'), false);
      assert.equal(
        (await call('DELETE', `${G}/local-sync/${String(lease.body.leaseId)}`, {})).status,
        200,
      );
      // DELETE /local-sync releases DB job rows asynchronously via trackWork().
      const releaseDeadline = Date.now() + 5000;
      while (!modsOf(app).jobs.jobsIdle() && Date.now() < releaseDeadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const gate = {
        ...must(await dk.getGate(store, phone)),
        role: 'admin' as const,
        actor: 'admin',
        user: '',
        password: '',
        dir: '',
      };
      const entered = Promise.withResolvers<void>();
      let finish: (() => void) | undefined;
      const holding = modsOf(app).jobs.withAccount(
        gate,
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
            entered.resolve();
          }),
      );
      try {
        await Promise.race([entered.promise, holding]);
        const relayBusy = await call('PUT', `${G}/login`, { serialBaud: 9600 });
        assert.deepEqual(
          [relayBusy.status, relayBusy.body.error],
          [409, "A live relay check is running on this gate's connection. Try again in a moment."],
        );
      } finally {
        finish?.();
        await holding;
      }

      // While POST /login/local-serial saves the login and applies its image, a login save and a relay lease are refused.
      // updateGateLogin runs inside transaction() (H-11), so observe queries on pool.connect() clients.
      const origConnect = store.pool.connect.bind(store.pool);
      let during2: { put?: number; lease?: number } = {};
      let armed = true;
      store.pool.connect = ((...connectArgs: unknown[]) => {
        if (connectArgs.length > 0) {
          return (origConnect as (...a: unknown[]) => unknown)(...connectArgs);
        }
        return origConnect().then((client) => {
          const origClientQuery = client.query.bind(client);
          client.query = (async (...args: unknown[]) => {
            const sql = typeof args[0] === 'string' ? args[0] : '';
            if (armed && /^UPDATE managed_gates SET master_code/.test(sql)) {
              armed = false;
              during2 = {
                put: (await call('PUT', `${G}/login`, { serialBaud: 9600 })).status,
                lease: (await call('POST', `${G}/local-sync/begin`, { what: 'relays' })).status,
              };
            }
            return (origClientQuery as (...a: unknown[]) => Promise<unknown>)(...args);
          }) as typeof client.query;
          return client;
        });
      }) as typeof store.pool.connect;
      try {
        assert.equal(
          (await call('POST', `${G}/login/local-serial`, { verifiedImageB64: updatedB64 })).status,
          200,
        );
      } finally {
        store.pool.connect = origConnect;
      }
      assert.deepEqual(during2, { put: 409, lease: 409 });
      assert.equal(await hasResident('102'), true);

      // A failed apply rolls back inside the lock, which is free afterwards.
      await dk.run(
        store,
        `
      CREATE OR REPLACE FUNCTION fail_gate_files() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'simulated pull write failure';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_fail_gate_files BEFORE INSERT OR UPDATE ON gate_files FOR EACH ROW EXECUTE FUNCTION fail_gate_files();
    `,
      );
      try {
        assert.equal(
          (
            await call('POST', `${G}/login/local-serial`, {
              masterCode: '5678',
              verifiedImageB64: initialB64,
            })
          ).status,
          500,
        );
      } finally {
        await dk.run(
          store,
          'DROP TRIGGER IF EXISTS trg_fail_gate_files ON gate_files; DROP FUNCTION IF EXISTS fail_gate_files();',
        );
      }
      assert.equal(must(await dk.getGate(store, phone)).masterCode, '1234');
      assert.equal(await modsOf(app).jobs.accountBusy(gate), false);
      assert.equal((await call('PUT', `${G}/login`, { serialBaud: 9600 })).status, 200);
    }),
);

test(
  'POST /login/local-serial from DKS Cloud: concurrent requests while the switch transaction runs do not see the new connection and are refused',
  { timeout: 60000 },
  () =>
    withServer(async ({ app, store, call }) => {
      const imageB64 = dk
        .packFullHttpBin(
          syntheticFiles([{ directoryCode: '102', name: 'Jones, A', entryCode: '3344' }]),
        )
        .toString('base64');
      const phone = '2145550405';
      const G = `/api/gates/${phone}`;
      await dk.registerGate(
        store,
        {
          phoneNumber: phone,
          masterCode: '1234',
          systemFamily: 'series30',
          dksUser: 'site_dks',
          dksPassword: 'pw',
          connType: 'im_server_modem',
        },
        'admin',
      );
      const busyText =
        "A live relay check is running on this gate's DKS login. Try again in a moment.";

      // D5 saves login, board info, and image in one transaction, so concurrent readers still see im_server_modem
      // until commit while the account lock refuses them.
      const origConnect = store.pool.connect.bind(store.pool);
      let saved = false;
      let during: { lease?: [number, unknown]; put?: [number, unknown]; connType?: string } = {};
      store.pool.connect = ((...connectArgs: unknown[]) => {
        if (connectArgs.length > 0) {
          return (origConnect as (...a: unknown[]) => unknown)(...connectArgs);
        }
        return origConnect().then((client) => {
          const origClientQuery = client.query.bind(client);
          client.query = (async (...args: unknown[]) => {
            const sql = typeof args[0] === 'string' ? args[0] : '';
            if (saved && /^INSERT INTO gate_state/.test(sql)) {
              saved = false;
              const lease = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
              const put = await call('PUT', `${G}/login`, { serialBaud: 9600 });
              during = {
                lease: [lease.status, lease.body.error],
                put: [put.status, put.body.error],
                connType: must(await dk.getGate(store, phone)).connType,
              };
            }
            const result: unknown = await (
              origClientQuery as (...a: unknown[]) => Promise<unknown>
            )(...args);
            if (/^UPDATE managed_gates SET master_code/.test(sql) && !during.lease) saved = true;
            return result;
          }) as typeof client.query;
          return client;
        });
      }) as typeof store.pool.connect;
      try {
        const switched = await call('POST', `${G}/login/local-serial`, {
          serialBaud: 19200,
          verifiedImageB64: imageB64,
        });
        assert.equal(switched.status, 200, JSON.stringify(switched.body));
      } finally {
        store.pool.connect = origConnect;
      }
      assert.deepEqual(during, {
        lease: [409, busyText],
        put: [409, busyText],
        connType: 'im_server_modem',
      });

      // Nothing either request would save is saved, and the lock is free afterwards.
      const after = must(await dk.getGate(store, phone));
      assert.deepEqual([after.connType, after.serialBaud], ['local_serial', 19200]);
      assert.notEqual(modsOf(app).jobs.currentJob(phone).state, 'running', 'no lease was opened');
      assert.deepEqual(
        (await dk.listHistory(store, phone))
          .filter((e) => e.action === 'login')
          .map((e) => e.summary),
        [
          `Changed the gate's connection type (now ${dk.CONN_TYPE_META.local_serial.label}) (Web Serial)`,
        ],
      );
      const gate = {
        ...after,
        role: 'admin' as const,
        actor: 'admin',
        user: '',
        password: '',
        dir: '',
      };
      assert.equal(await modsOf(app).jobs.accountBusy(gate), false);
      assert.equal((await call('PUT', `${G}/login`, { serialBaud: 9600 })).status, 200);
    }),
);

test(
  'local-sync download stamps: begin carries expectedStamps and firmwareRange, forceOverwrite, the abort errorCode, and the firmware range of complete',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const files = syntheticFiles();
      files['names.bin'].writeUInt32LE(1700000000, 0x15);
      files['names.bin'].writeUInt32LE(1700000300, 0x19);
      const added = await call('POST', '/api/gates/local-serial', {
        masterCode: '1234',
        systemFamily: 'series30',
        serialBaud: 19200,
        gateConfig: {},
        initialImageB64: dk.packFullHttpBin(files).toString('base64'),
      });
      assert.equal(added.status, 201);
      const phone = String(added.body.phoneNumber);
      const G = `/api/gates/${phone}`;
      let code = 200;
      const addResident = async () => {
        code++;
        assert.equal(
          (
            await call('POST', `${G}/residents`, {
              directoryCode: String(code),
              name: 'Stamp, A',
              areaCode: '214',
              phone: '5550166',
              entryCode: `6${code}`,
              securityLevel: 0,
              hidden: false,
              cards: [],
            })
          ).status,
          201,
        );
      };

      // A pull lease carries the family's firmware range and no expected stamps.
      const pull = await call('POST', `${G}/local-sync/begin`, { what: 'residents' });
      assert.equal(pull.status, 200);
      assert.deepEqual(pull.body.firmwareRange, [0x1f, 0x32]);
      assert.equal('expectedStamps' in pull.body, false);
      assert.equal(
        (await call('DELETE', `${G}/local-sync/${String(pull.body.leaseId)}`, null)).status,
        200,
      );

      // forceOverwrite is allowed only on a send lease.
      for (const what of ['residents', 'transactions', 'relays']) {
        const refused = await call('POST', `${G}/local-sync/begin`, { what, forceOverwrite: true });
        assert.equal(refused.status, 400, what);
        assert.equal(refused.body.error, 'forceOverwrite is allowed only with what: send');
      }
      assert.equal(
        (await call('POST', `${G}/local-sync/begin`, { what: 'send', forceOverwrite: 'yes' }))
          .status,
        400,
      );

      // expectedDiffHash is required for send and rejected for every other what value.
      const missingHash = await call('POST', `${G}/local-sync/begin`, { what: 'send' });
      assert.equal(missingHash.status, 400);
      for (const what of ['residents', 'transactions', 'relays']) {
        const rejectedHash = await call('POST', `${G}/local-sync/begin`, {
          what,
          expectedDiffHash: 'a'.repeat(64),
        });
        assert.equal(rejectedHash.status, 400, what);
        assert.equal(rejectedHash.body.error, 'expectedDiffHash is allowed only with what: send');
      }

      // A mismatched expectedDiffHash returns 409 SEND_PREVIEW_CHANGED and opens no lease.
      await addResident();
      const mismatch = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: '0'.repeat(64),
      });
      assert.equal(mismatch.status, 409);
      assert.equal(mismatch.body.code, 'SEND_PREVIEW_CHANGED');
      assert.equal((await call('GET', `${G}/job`)).body.state, 'idle');

      // A send lease carries the base's stamps; the browser reports a mismatch with the literal errorCode on the abort.
      const send = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: await previewDiffHash(call, G),
      });
      assert.equal(send.status, 200);
      assert.deepEqual(send.body.expectedStamps, { stamp1: 1700000000, stamp2: 1700000300 });
      assert.deepEqual(send.body.firmwareRange, [0x1f, 0x32]);
      const message =
        'This system was programmed from another PC since the last pull. Pull residents first, or send again and choose to overwrite.';
      assert.equal(
        (
          await call('DELETE', `${G}/local-sync/${String(send.body.leaseId)}`, {
            error: message,
            errorCode: 'BOARD_CHANGED_OUT_OF_BAND',
          })
        ).status,
        200,
      );
      const refusedJob = (await call('GET', `${G}/job`)).body;
      assert.deepEqual(
        [refusedJob.state, refusedJob.error, refusedJob.errorCode],
        ['failed', message, 'BOARD_CHANGED_OUT_OF_BAND'],
      );

      // Any other errorCode is rejected with 400 and leaves the lease open and usable.
      const invalidLease = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: await previewDiffHash(call, G),
      });
      assert.equal(invalidLease.status, 200);
      const invalidLeaseId = String(invalidLease.body.leaseId);
      for (const errorCode of ['SOMETHING_ELSE', 'board_changed_out_of_band', 1]) {
        const bad = await call('DELETE', `${G}/local-sync/${invalidLeaseId}`, {
          error: 'Stopped',
          errorCode,
        });
        assert.equal(bad.status, 400, String(errorCode));
        assert.equal((await call('GET', `${G}/job`)).body.state, 'running', String(errorCode));
      }
      assert.equal((await call('DELETE', `${G}/local-sync/${invalidLeaseId}`, null)).status, 200);
      assert.equal((await call('GET', `${G}/job`)).body.state, 'idle');

      // Forced: no expected stamps, and History records the override.
      const forced = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        forceOverwrite: true,
        expectedDiffHash: await previewDiffHash(call, G),
      });
      assert.equal(forced.status, 200);
      assert.equal(forced.body.expectedStamps, null);
      assert.ok(
        (await dk.listHistory(store, phone)).some(
          (e) =>
            e.action === 'send' &&
            e.summary ===
              'Overwrite chosen (Web Serial): the send skips the check for changes made from another PC',
        ),
      );

      // complete refuses a firmware byte outside Series 30's range, below and above; the lease stays usable.
      const lease = String(forced.body.leaseId);
      const verifiedImg = Buffer.from(String(forced.body.sendImageB64), 'base64');
      verifiedImg.writeUInt32LE(1700000500, 0x15);
      verifiedImg.writeUInt32LE(1700000505, 0x19);
      for (const firmware of [0x1e, 0x33, 0x15]) {
        const bad = await call('POST', `${G}/local-sync/${lease}/complete`, {
          sendOutcome: 'sent',
          firmware,
          verifiedImageB64: verifiedImg.toString('base64'),
        });
        assert.equal(bad.status, 400, String(firmware));
        assert.equal(bad.body.error, 'firmware must be an integer between 0x1f and 0x32');
      }
      const done = await call('POST', `${G}/local-sync/${lease}/complete`, {
        sendOutcome: 'sent',
        firmware: 0x32,
        verifiedImageB64: verifiedImg.toString('base64'),
      });
      assert.equal(done.status, 200, JSON.stringify(done.body));
      // The verified check becomes the base through the send path: no out-of-band notice.
      assert.equal(
        (await dk.listHistory(store, phone)).some(
          (e) => e.summary === 'This system was programmed from another PC since the last pull.',
        ),
        false,
      );
      assert.deepEqual(
        dk.readDownloadStamps(must(await dk.readBaseFile(store, phone, 'names.bin'))),
        { stamp1: 1700000500, stamp2: 1700000505 },
      );
    }),
);

// A digest of the gate's working-copy files, to compare before and after a refused change.
async function workingDigest(store: dk.Store, phone: string) {
  const files = await dk.readCacheFiles(store, phone);
  const digest = crypto.createHash('sha256');
  for (const name of Object.keys(files).sort()) {
    const entry = must(files[name]);
    digest.update(name).update(entry.data).update(String(entry.mode));
  }
  return digest.digest('hex');
}

test(
  'local-sync download stamps: a send lease claims the gate before it is prepared, so a pull lease is refused meanwhile and the lease expects the stamps of its snapshot',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const files = syntheticFiles();
      files['names.bin'].writeUInt32LE(1700000000, 0x15);
      files['names.bin'].writeUInt32LE(1700000300, 0x19);
      const added = await call('POST', '/api/gates/local-serial', {
        masterCode: '1234',
        systemFamily: 'series30',
        serialBaud: 19200,
        gateConfig: {},
        initialImageB64: dk.packFullHttpBin(files).toString('base64'),
      });
      assert.equal(added.status, 201);
      const phone = String(added.body.phoneNumber);
      const G = `/api/gates/${phone}`;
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

      // The send lease waits at the first query after it loaded the files to send; a Web Serial pull lease is refused meanwhile.
      const heldDiffHash = await previewDiffHash(call, G);
      const held = holdAfterLoads(store, 1);
      let send: Reply;
      try {
        const sending = call('POST', `${G}/local-sync/begin`, {
          what: 'send',
          expectedDiffHash: heldDiffHash,
        });
        await held.atQuery;
        const pull = await call('POST', `${G}/local-sync/begin`, { what: 'residents' });
        assert.deepEqual(
          [pull.status, pull.body.error],
          [409, 'A send to this gate is starting. Try again in a moment.'],
        );
        assert.ok(
          must(await dk.readBaseFile(store, phone, 'names.bin')).equals(baseBefore),
          'the base is untouched',
        );
        // A reset is refused too, and the working copy keeps resident 102.
        const workingBefore = await workingDigest(store, phone);
        const reset = await call('DELETE', `${G}/working-copy`, null);
        assert.deepEqual(
          [reset.status, reset.body.error],
          [
            409,
            'A send to this gate is running. Reset the working copy or restore a pull after it has finished.',
          ],
        );
        assert.equal(
          await workingDigest(store, phone),
          workingBefore,
          'the working copy is unchanged',
        );
        held.release();
        send = await sending;
      } finally {
        held.release();
        held.restore();
      }
      assert.equal(send.status, 200, JSON.stringify(send.body));
      assert.deepEqual(send.body.expectedStamps, { stamp1: 1700000000, stamp2: 1700000300 });
      // The browser writes the image and reads it back with the stamps the board wrote; the base becomes what the board holds.
      const verifiedImg = Buffer.from(String(send.body.sendImageB64), 'base64');
      verifiedImg.writeUInt32LE(1700000500, 0x15);
      verifiedImg.writeUInt32LE(1700000505, 0x19);
      const done = await call('POST', `${G}/local-sync/${String(send.body.leaseId)}/complete`, {
        sendOutcome: 'sent',
        firmware: 0x32,
        verifiedImageB64: verifiedImg.toString('base64'),
      });
      assert.equal(done.status, 200, JSON.stringify(done.body));
      const base = must(await dk.readBaseFiles(store, phone));
      assert.equal(
        dk
          .residentRows(dk.toBoardBuffers(base.files, base.mode))
          .rows.find((row) => row.directoryCode === '102')?.entryCode,
        '2102',
      );
      assert.equal((await dk.cacheStatus(store, phone)).edited, false);
    }),
);

test(
  'local-sync begin with what: send is 409 while the working copy holds a card assigned twice, with the text of a server send',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      // Another program wrote the board with card 00508 assigned to 101 and to 102; the pull keeps both.
      const base = syntheticFiles();
      let bufs = dk.applyResidentEdit(dk.toBoardBuffers(base, 255), {
        directoryCode: '101',
        cards: ['00508'],
      });
      bufs = dk.addEntry(bufs, {
        directoryCode: '102',
        name: 'Lee, M',
        areaCode: '214',
        phone: '5550199',
        entryCode: '7788',
        securityLevel: 0,
        hidden: false,
        cards: ['00777'],
      });
      const cards = Buffer.from(bufs.cards);
      let slot = 0;
      while (cards.readUInt16BE(slot) !== 777) slot += 4;
      cards.writeUInt16BE(508, slot);
      const files = { 'names.bin': bufs.names, 'phone.bin': bufs.phone, 'cards.bin': cards };
      const duplicates = dk.findDuplicates(dk.toBoardBuffers(files, 255));
      assert.deepEqual(
        duplicates.map((duplicate) => duplicate.kind),
        ['card'],
      );
      const added = await call('POST', '/api/gates/local-serial', {
        masterCode: '1234',
        systemFamily: 'series30',
        serialBaud: 19200,
        gateConfig: {},
        initialImageB64: dk.packFullHttpBin(files).toString('base64'),
      });
      assert.equal(added.status, 201);
      const phone = String(added.body.phoneNumber);
      const G = `/api/gates/${phone}`;
      const talk = await call('PUT', `${G}/settings`, { talkTime: '2:00' });
      assert.equal(talk.status, 200, JSON.stringify(talk.body));

      const refused = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: await previewDiffHash(call, G),
      });
      assert.deepEqual(
        [refused.status, refused.body.error],
        [409, `Fix these before sending: ${must(duplicates[0]).text}`],
      );
      assert.equal(
        refused.body.error,
        'Fix these before sending: Card 00508 is assigned to directory code 101 (Smith, J) and directory code 102 (Lee, M)',
      );
      assert.notEqual((await call('GET', `${G}/job`)).body.state, 'running');
      assert.equal((await dk.cacheStatus(store, phone)).edited, true);
    }),
);

test(
  'local-sync begin with what: send refused after the gate was claimed (no changes, a profile blocker, duplicates, undecided conflicts) leaves the gate free for a pull lease',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const files = syntheticFiles();
      const added = await call('POST', '/api/gates/local-serial', {
        masterCode: '1234',
        systemFamily: 'series30',
        serialBaud: 19200,
        gateConfig: {},
        initialImageB64: dk.packFullHttpBin(files).toString('base64'),
      });
      assert.equal(added.status, 201);
      const phone = String(added.body.phoneNumber);
      const G = `/api/gates/${phone}`;
      const refusedThenFree = async (text: string) => {
        const send = await call('POST', `${G}/local-sync/begin`, {
          what: 'send',
          expectedDiffHash: await previewDiffHash(call, G),
        });
        assert.deepEqual([send.status, send.body.error], [409, text]);
        const pull = await call('POST', `${G}/local-sync/begin`, { what: 'residents' });
        assert.equal(pull.status, 200, JSON.stringify(pull.body));
        assert.equal(
          (await call('DELETE', `${G}/local-sync/${String(pull.body.leaseId)}`, null)).status,
          200,
        );
      };
      const replaceBase = async (next: dk.BoardFiles) => {
        await dk.applyPull(store, phone, next, 255);
        await dk.resetCache(store, phone);
      };
      // The gate's own changes are sent first, so nothing is left to send.
      const first = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: await previewDiffHash(call, G),
      });
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(
        (
          await call('POST', `${G}/local-sync/${String(first.body.leaseId)}/complete`, {
            sendOutcome: 'sent',
            firmware: 0x32,
            verifiedImageB64: String(first.body.sendImageB64),
          })
        ).status,
        200,
      );
      await refusedThenFree('The working copy has no changes to send.');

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
            cards: ['00777'],
          })
        ).status,
        201,
      );
      await dk.setGateBoardProfile(store, phone, {
        boardModel: '1834',
        boardRevision: null,
        memPlus: null,
      });
      await refusedThenFree(
        "These unsent changes need what this gate's board does not have: Resident 102 (Mine, A). " +
          'The 1834 does not have cards. If the model is wrong, change it in Gate login. Undo them before sending.',
      );
      await dk.setGateBoardProfile(store, phone, {
        boardModel: null,
        boardRevision: null,
        memPlus: null,
      });

      let bufs = dk.applyResidentEdit(dk.toBoardBuffers(files, 255), {
        directoryCode: '101',
        cards: ['00508'],
      });
      bufs = dk.addEntry(bufs, {
        directoryCode: '102',
        name: 'Lee, M',
        areaCode: '214',
        phone: '5550199',
        entryCode: '7788',
        securityLevel: 0,
        hidden: false,
        cards: ['00777'],
      });
      const cards = Buffer.from(bufs.cards);
      let slot = 0;
      while (cards.readUInt16BE(slot) !== 777) slot += 4;
      cards.writeUInt16BE(508, slot);
      await replaceBase({ 'names.bin': bufs.names, 'phone.bin': bufs.phone, 'cards.bin': cards });
      assert.equal((await call('PUT', `${G}/settings`, { talkTime: '2:00' })).status, 200);
      await refusedThenFree(
        'Fix these before sending: Card 00508 is assigned to directory code 101 (Smith, J) and directory code 102 (Lee, M)',
      );

      await replaceBase(files);
      assert.equal((await call('PUT', `${G}/settings`, { talkTime: '2:30' })).status, 200);
      const newer = { ...files, 'names.bin': Buffer.from(files['names.bin']) };
      newer['names.bin'][0x10] = 90;
      await dk.applyPull(store, phone, newer, 255);
      await refusedThenFree(
        "Decide the 1 conflict(s) with the gate first (Keep mine or Take the gate's).",
      );
    }),
);

test(
  'local-sync download stamps on Series 4E: firmwareRange 0x15-0x1e on begin, and complete takes 0x15 and refuses 0x1f',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const phone = '2145550311';
      await dk.registerGate(
        store,
        {
          phoneNumber: phone,
          masterCode: '1234',
          dksUser: '',
          dksPassword: '',
          systemFamily: 'series4e',
          connType: 'local_serial',
          serialBaud: 19200,
        },
        'admin',
      );
      await dk.applyPull(store, phone, tenFiles(), 10);
      const G = `/api/gates/${phone}`;
      assert.equal(
        (
          await call('POST', `${G}/residents`, {
            directoryCode: '201',
            name: 'Stamp, B',
            areaCode: '214',
            phone: '5550166',
            entryCode: '6201',
            securityLevel: 0,
            hidden: false,
            cards: [],
          })
        ).status,
        201,
      );
      const begin = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: await previewDiffHash(call, G),
      });
      assert.equal(begin.status, 200, JSON.stringify(begin.body));
      assert.deepEqual(begin.body.firmwareRange, [0x15, 0x1e]);
      assert.deepEqual(begin.body.expectedStamps, { stamp1: 0xffffffff, stamp2: 0xffffffff });
      const lease = String(begin.body.leaseId);
      const image = String(begin.body.sendImageB64);
      for (const firmware of [0x1f, 0x14]) {
        const bad = await call('POST', `${G}/local-sync/${lease}/complete`, {
          sendOutcome: 'sent',
          firmware,
          verifiedImageB64: image,
        });
        assert.equal(bad.status, 400);
        assert.equal(bad.body.error, 'firmware must be an integer between 0x15 and 0x1e');
      }
      const verifiedImg = Buffer.from(image, 'base64');
      verifiedImg.fill(0xff, 0xc00, 0xf80);
      const done = await call('POST', `${G}/local-sync/${lease}/complete`, {
        sendOutcome: 'sent',
        firmware: 0x15,
        verifiedImageB64: verifiedImg.toString('base64'),
      });
      assert.equal(done.status, 200, JSON.stringify(done.body));
    }),
);

test(
  'Web Serial add: the board profile is stored, an omitted baud rate is the highest the profile offers, and a removed one is 400',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, createUserAndCall }) => {
      const initialImageB64 = dk.packFullHttpBin(syntheticFiles()).toString('base64');
      const add = { masterCode: '1234', systemFamily: 'series30', gateConfig: {}, initialImageB64 };
      const removed =
        "19200 baud needs board revision L or later, and this gate's board revision is set to K. If that is wrong, change it in Gate login.";
      const refused = await call('POST', '/api/gates/local-serial', {
        ...add,
        boardModel: '1838',
        boardRevision: 'K',
        serialBaud: 19200,
      });
      assert.deepEqual([refused.status, refused.body.error], [400, removed]);
      assert.equal(
        (await call('POST', '/api/gates/local-serial', { ...add, boardRevision: 'K' })).status,
        400,
      );
      assert.equal((await dk.all(store, 'SELECT phone FROM managed_gates')).length, 0);

      const added = await call('POST', '/api/gates/local-serial', {
        ...add,
        boardModel: '1838',
        boardRevision: 'k',
      });
      assert.equal(added.status, 201, JSON.stringify(added.body));
      const phone = String(added.body.phoneNumber);
      const gate = must(await dk.getGate(store, phone));
      assert.deepEqual(
        [gate.boardModel, gate.boardRevision, gate.memPlus, gate.serialBaud],
        ['1838', 'K', null, 9600],
      );
      const login = (await call('GET', `/api/gates/${phone}/login`)).body;
      assert.deepEqual(
        [
          login.serialBaud,
          login.firmwareRange,
          (login.capabilities as dk.GateCapabilities).serialBauds,
        ],
        [9600, [0x1f, 0x32], [9600]],
      );
      // At Rev L the same model keeps 19200, the default when no rate is given.
      const { caller: staff } = await createUserAndCall('staff2');
      const fast = await staff('POST', '/api/gates/local-serial', {
        ...add,
        boardModel: '1838',
        boardRevision: 'L',
      });
      assert.equal(fast.status, 201, JSON.stringify(fast.body));
      assert.equal(
        must(await dk.getGate(store, dk.toText(fast.body.phoneNumber))).serialBaud,
        19200,
      );
      // Series 4E: MemPLUS is taken and stored.
      const fourE = await staff('POST', '/api/gates/local-serial', {
        ...add,
        systemFamily: 'series4e',
        boardModel: '1815',
        memPlus: 'n',
        gateConfig: { areaCodes: '10 Area Codes' },
        initialImageB64: dk.packFullHttpBin(tenFiles()).toString('base64'),
      });
      assert.equal(fourE.status, 201, JSON.stringify(fourE.body));
      const fourEPhone = dk.toText(fourE.body.phoneNumber);
      const fourEGate = must(await dk.getGate(store, fourEPhone));
      assert.deepEqual(
        [fourEGate.systemFamily, fourEGate.boardModel, fourEGate.memPlus],
        ['series4e', '1815', 'N'],
      );
      assert.deepEqual(
        (await staff('GET', `/api/gates/${fourEPhone}/login`)).body.firmwareRange,
        [0x15, 0x1e],
      );
    }),
);

test(
  'local-sync begin with what: send is 409 while an unsent change needs what the board profile removes',
  { timeout: 60000 },
  () =>
    withServer(async ({ app, store, call }) => {
      const added = await call('POST', '/api/gates/local-serial', {
        masterCode: '1234',
        systemFamily: 'series30',
        serialBaud: 19200,
        gateConfig: {},
        initialImageB64: dk.packFullHttpBin(syntheticFiles()).toString('base64'),
      });
      assert.equal(added.status, 201);
      const phone = String(added.body.phoneNumber);
      const G = `/api/gates/${phone}`;
      assert.equal((await call('PUT', `${G}/residents/101`, { cards: ['00777'] })).status, 200);
      await dk.setGateBoardProfile(store, phone, {
        boardModel: '1834',
        boardRevision: null,
        memPlus: null,
      });
      const refused = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: await previewDiffHash(call, G),
      });
      assert.equal(refused.status, 409);
      assert.match(
        String(refused.body.error),
        /^These unsent changes need what this gate's board does not have: Resident 101 \(Smith, J\)\. The 1834 does not have cards\./,
      );
      const gateRec = must(await dk.getGate(store, phone));
      assert.equal(
        await modsOf(app).jobs.accountBusy({
          ...gateRec,
          role: 'admin',
          actor: 'admin',
          user: '',
          password: '',
          dir: '',
        }),
        false,
      );
      // Clearing the card undoes the blocker.
      assert.equal((await call('PUT', `${G}/residents/101`, { cards: [] })).status, 200);
      assert.equal(
        (await call('POST', `${G}/residents`, { directoryCode: '102', name: 'Other, A' })).status,
        201,
      );
      const begin = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: await previewDiffHash(call, G),
      });
      assert.equal(begin.status, 200, JSON.stringify(begin.body));
      assert.equal(
        (await call('DELETE', `${G}/local-sync/${String(begin.body.leaseId)}`, null)).status,
        200,
      );
    }),
);

// A Web Serial gate whose residents are 101 and 105; 101's entry code is changed to 9999 and a send lease begun. Edits
// saved before complete land while the send runs.
async function beginSendOfNewCode(_store: dk.Store, call: Caller) {
  const added = await call('POST', '/api/gates/local-serial', {
    masterCode: '1234',
    systemFamily: 'series30',
    serialBaud: 19200,
    gateConfig: {},
    initialImageB64: dk
      .packFullHttpBin(
        syntheticFiles([{ directoryCode: '105', name: 'Lee, M', entryCode: '7788' }]),
      )
      .toString('base64'),
  });
  assert.equal(added.status, 201);
  const phone = String(added.body.phoneNumber);
  const G = `/api/gates/${phone}`;
  assert.equal((await call('PUT', `${G}/residents/101`, { entryCode: '9999' })).status, 200);
  const begin = await call('POST', `${G}/local-sync/begin`, {
    what: 'send',
    expectedDiffHash: await previewDiffHash(call, G),
  });
  assert.equal(begin.status, 200, JSON.stringify(begin.body));
  return {
    phone,
    G,
    leaseId: String(begin.body.leaseId),
    image: Buffer.from(String(begin.body.sendImageB64), 'base64'),
  };
}
const entryCodes = (files: dk.BoardFiles, mode: dk.AreaCodeMode | null) =>
  Object.fromEntries(
    dk
      .residentRows({
        names: files['names.bin'],
        phone: files['phone.bin'],
        cards: files['cards.bin'],
        areaCodeMode: mode,
      })
      .rows.map((row) => [row.directoryCode, row.entryCode]),
  );
async function copiesOf(store: dk.Store, phone: string) {
  const cache = await dk.readCacheFiles(store, phone);
  const adapter = dk.getFamilyAdapter('series30');
  return {
    working: entryCodes(
      dk.extractFiles(adapter, cache, 'data'),
      dk.extractMode(adapter, cache, 'data'),
    ),
    base: entryCodes(
      dk.extractFiles(adapter, cache, 'base'),
      dk.extractMode(adapter, cache, 'base'),
    ),
  };
}
const pullLine = (log: unknown) =>
  (log as string[])
    .map((line) => line.replace(/^\S+ [AP]M {2}/, ''))
    .find((line) => line.startsWith('Working copy updated from this pull'));

test(
  'Web Serial send: an entry code changed back between begin and complete stays an unsent change, and the next send writes it',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const { phone, G, leaseId, image } = await beginSendOfNewCode(store, call);
      assert.equal((await call('PUT', `${G}/residents/101`, { entryCode: '4821' })).status, 200);
      const done = await call('POST', `${G}/local-sync/${leaseId}/complete`, {
        sendOutcome: 'sent',
        firmware: 0x32,
        verifiedImageB64: image.toString('base64'),
      });
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.equal(
        pullLine(done.body.log),
        'Working copy updated from this pull: 0 changes from the gate taken, 1 unsent change kept on top',
      );
      assert.deepEqual(await copiesOf(store, phone), {
        working: { 101: '4821', 105: '7788' },
        base: { 101: '9999', 105: '7788' },
      });
      const changes = (await call('GET', `${G}/send`)).body.changes as { label: string }[];
      assert.deepEqual(
        changes.map((row) => row.label),
        ['Resident 101 (Smith, J)'],
      );
      const again = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: await previewDiffHash(call, G),
      });
      assert.equal(again.status, 200, JSON.stringify(again.body));
      const next = Buffer.from(String(again.body.sendImageB64), 'base64');
      assert.equal(entryCodes(dk.unpackFullHttpBin(next), 255)['101'], '4821');
      assert.equal(
        (
          await call('POST', `${G}/local-sync/${String(again.body.leaseId)}/complete`, {
            sendOutcome: 'sent',
            firmware: 0x32,
            verifiedImageB64: next.toString('base64'),
          })
        ).status,
        200,
      );
      assert.deepEqual(
        [(await copiesOf(store, phone)).base['101'], (await dk.cacheStatus(store, phone)).edited],
        ['4821', false],
      );
    }),
);

test(
  'Web Serial send: when the board took only part of it, an entry code changed back meanwhile stays unsent with what the board did not take',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const added = await beginSendOfNewCode(store, call);
      const { phone, G } = added;
      // Sent again with 105's new code too, which the board does not take.
      assert.equal((await call('DELETE', `${G}/local-sync/${added.leaseId}`, null)).status, 200);
      assert.equal((await call('PUT', `${G}/residents/105`, { entryCode: '1111' })).status, 200);
      const begin = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: await previewDiffHash(call, G),
      });
      assert.equal(begin.status, 200, JSON.stringify(begin.body));
      assert.equal((await call('PUT', `${G}/residents/101`, { entryCode: '4821' })).status, 200);
      const taken = dk.applyResidentEdit(
        dk.toBoardBuffers(
          dk.unpackFullHttpBin(Buffer.from(String(begin.body.sendImageB64), 'base64')),
          255,
        ),
        { directoryCode: '105', entryCode: '7788' },
      );
      const image = dk.packFullHttpBin({
        'names.bin': taken.names,
        'phone.bin': taken.phone,
        'cards.bin': taken.cards,
      });
      const done = await call('POST', `${G}/local-sync/${String(begin.body.leaseId)}/complete`, {
        sendOutcome: 'sent',
        firmware: 0x32,
        verifiedImageB64: image.toString('base64'),
      });
      assert.equal(done.status, 409, JSON.stringify(done.body));
      const job = (await call('GET', `${G}/job`)).body;
      assert.equal(job.state, 'failed');
      assert.equal(
        job.error,
        `Check pull differs from what was sent: {"phone.bin":[0]}. What the gate doesn't hold is still unsent.`,
      );
      assert.deepEqual(
        (await dk.listHistory(store, phone)).filter((e) =>
          e.summary.startsWith('Check after the send failed.'),
        ),
        [],
      );
      assert.equal(
        pullLine(job.log),
        'Working copy updated from this pull: 0 changes from the gate taken, 2 unsent changes kept on top',
      );
      assert.deepEqual(await copiesOf(store, phone), {
        working: { 101: '4821', 105: '1111' },
        base: { 101: '9999', 105: '7788' },
      });
    }),
);

test(
  'Web Serial send: a send carrying an Area codes conversion whose check finds the board kept its old layout says the unsent changes were dropped, records it in History, and makes the conversion pending again',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const initial = syntheticFiles();
      const added = await call('POST', '/api/gates/local-serial', {
        masterCode: '1234',
        systemFamily: 'series30',
        serialBaud: 19200,
        gateConfig: {},
        initialImageB64: dk.packFullHttpBin(initial).toString('base64'),
      });
      assert.equal(added.status, 201);
      const phone = String(added.body.phoneNumber);
      const G = `/api/gates/${phone}`;
      assert.equal((await call('PUT', `${G}/residents/101`, { cards: ['00777'] })).status, 200);
      assert.equal(
        (await call('PUT', `${G}/prefs`, { gateConfig: { areaCodes: '10 Area Codes' } })).status,
        200,
      );
      const begin = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: await previewDiffHash(call, G),
      });
      assert.equal(begin.status, 200, JSON.stringify(begin.body));
      assert.equal((await call('PUT', `${G}/residents/101`, { entryCode: '9999' })).status, 200);
      // The board took cards.bin and kept its old names.bin and phone.bin (255 area codes).
      const sent = dk.unpackFullHttpBin(Buffer.from(String(begin.body.sendImageB64), 'base64'));
      const image = dk.packFullHttpBin({
        'names.bin': initial['names.bin'],
        'phone.bin': initial['phone.bin'],
        'cards.bin': sent['cards.bin'],
      });
      const done = await call('POST', `${G}/local-sync/${String(begin.body.leaseId)}/complete`, {
        sendOutcome: 'sent',
        firmware: 0x32,
        verifiedImageB64: image.toString('base64'),
      });
      assert.equal(done.status, 409, JSON.stringify(done.body));
      const job = (await call('GET', `${G}/job`)).body;
      const lines = (job.log as string[]).map((line) => line.replace(/^\S+ [AP]M {2}/, ''));
      const reason =
        'the directory code digits or the area-code mode changed, at the gate or in the working copy';
      // 101's entry code saved during the send; the board holds card 00777.
      assert.ok(
        lines.includes(
          `Your 1 unsent change was dropped and the working copy now matches the gate: ${reason}`,
        ),
        JSON.stringify(lines),
      );
      const outcome = `Your 1 unsent change was dropped: ${reason}. The working copy now matches the gate except for the Area codes setting (10 Area Codes), which was converted again and is unsent.`;
      assert.equal(job.state, 'failed');
      assert.equal(
        job.error,
        `Check pull differs from what was sent: {"names.bin":[0,20],"phone.bin":[0]}. ${outcome}`,
      );
      assert.equal(done.body.error, job.error);
      const history = await dk.listHistory(store, phone);
      assert.deepEqual(
        history
          .filter((e) => e.summary.startsWith('Check after the send failed.'))
          .map((e) => [e.user, e.action, e.summary, e.revertible]),
        [['admin', 'send', `Check after the send failed. ${outcome}`, false]],
      );
      assert.deepEqual(
        history
          .filter((e) => e.summary === 'Send to gate failed')
          .map((e) => [e.result, e.error, e.details]),
        [['failed', job.error, undefined]],
      );
      const modes = [
        (
          await dk.all<{ m: number | null }>(
            store,
            "SELECT DISTINCT area_code_mode AS m FROM gate_files WHERE phone = $1 AND copy = 'base'",
            [phone],
          )
        ).map((r) => r.m),
        must(
          await dk.one<{ m: number }>(
            store,
            'SELECT area_code_mode AS m FROM gate_working WHERE phone = $1',
            [phone],
          ),
        ).m,
      ];
      assert.deepEqual(
        [modes, (await dk.getPrefs(store, phone)).gateConfig?.areaCodes],
        [[[255], 10], '10 Area Codes'],
      );
      assert.deepEqual(await copiesOf(store, phone), {
        working: { 101: '4821' },
        base: { 101: '4821' },
      });
    }),
);

// A Web Serial gate whose residents 101 and 105 share area code 214, kept in area-code slot 230 (names.bin 0xC0D). On
// firmware other than 0x32 the check ignores [0xC00, 0xF80), so rewriting slot 230 to invalid 4-digit BCD 0214 makes
// the check pull match what was sent while failing its round-trip check. 101's entry code is changed to 9999 and a
// send lease begun.
async function beginSendLosingAreaCode(call: Caller) {
  const files = syntheticFiles([{ directoryCode: '105', name: 'Lee, M', entryCode: '7788' }]);
  const names = must(files['names.bin']);
  const phone = must(files['phone.bin']);
  names.copy(names, 0xa41 + 230 * 2, 0xa41, 0xa41 + 2);
  names.fill(0xff, 0xa41, 0xa41 + 2);
  for (let at = 0; at < phone.length; at += 10)
    if (phone[at] !== 0xff && phone[at + 2] === 0) phone[at + 2] = 230;
  const added = await call('POST', '/api/gates/local-serial', {
    masterCode: '1234',
    systemFamily: 'series30',
    serialBaud: 19200,
    gateConfig: {},
    initialImageB64: dk.packFullHttpBin(files).toString('base64'),
  });
  assert.equal(added.status, 201);
  const G = `/api/gates/${String(added.body.phoneNumber)}`;
  assert.equal((await call('PUT', `${G}/residents/101`, { entryCode: '9999' })).status, 200);
  const begin = await call('POST', `${G}/local-sync/begin`, {
    what: 'send',
    expectedDiffHash: await previewDiffHash(call, G),
  });
  assert.equal(begin.status, 200, JSON.stringify(begin.body));
  const image = Buffer.from(String(begin.body.sendImageB64), 'base64');
  image[0xc0d] = 0x02;
  image[0xc0e] = 0x14;
  const complete = () =>
    call('POST', `${G}/local-sync/${String(begin.body.leaseId)}/complete`, {
      sendOutcome: 'sent',
      firmware: 0x31,
      verifiedImageB64: image.toString('base64'),
    });
  return { phone: String(added.body.phoneNumber), G, complete };
}
const lockedReason = "the new pull can't be edited (its round-trip check failed)";
const checkEvents = async (store: dk.Store, phone: string) =>
  (await dk.listHistory(store, phone))
    .filter((e) => e.summary.startsWith('Check after the send'))
    .map((e) => [e.user, e.action, e.summary, e.revertible]);

test(
  'Web Serial send: a check that passes on a pull that fails its round-trip check drops the edit saved during the send, says so in History, and ends done',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const { phone, G, complete } = await beginSendLosingAreaCode(call);
      assert.equal((await call('PUT', `${G}/residents/105`, { entryCode: '1111' })).status, 200);
      const done = await complete();
      assert.equal(done.status, 200, JSON.stringify(done.body));
      const job = (await call('GET', `${G}/job`)).body;
      assert.deepEqual([job.state, job.error ?? null], ['done', null]);
      const lines = (job.log as string[]).map((line) => line.replace(/^\S+ [AP]M {2}/, ''));
      const line = `Your 1 unsent change was dropped and the working copy now matches the gate: ${lockedReason}`;
      assert.ok(
        lines.includes(
          'Check passed: the gate holds what was sent. Changes saved while sending:',
        ) && lines.includes(line),
        JSON.stringify(lines),
      );
      assert.deepEqual(await checkEvents(store, phone), [
        ['admin', 'send', `Check after the send passed. ${line}.`, false],
      ]);
      const history = await dk.listHistory(store, phone);
      assert.deepEqual(
        history
          .filter((e) => e.summary === 'Sent working copy to gate (Web Serial)')
          .map((e) => [e.result, e.error ?? null]),
        [['done', null]],
      );
      // The working copy is the board's: 105's entry code saved during the send is gone, and editing is locked.
      assert.deepEqual(await copiesOf(store, phone), {
        working: { 101: '9999', 105: '7788' },
        base: { 101: '9999', 105: '7788' },
      });
      assert.equal((await dk.cacheStatus(store, phone)).edited, false);
      const locked = await call('PUT', `${G}/residents/105`, { entryCode: '1111' });
      assert.equal(locked.status, 409);
      assert.match(String(locked.body.error), /^Editing is locked for this gate/);
    }),
);

test(
  "Web Serial send: a check that passes on a pull that fails its round-trip check writes no drop entry when nothing of the user's is lost",
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      // Nothing saved during the send: the pull simply becomes the base.
      const plain = await beginSendLosingAreaCode(call);
      assert.equal((await plain.complete()).status, 200);
      assert.deepEqual(
        [(await call('GET', `${plain.G}/job`)).body.state, await checkEvents(store, plain.phone)],
        ['done', []],
      );

      // Only Area codes 10 saved during the send: the drop loses no resident, card or setting.
      const converted = await beginSendLosingAreaCode(call);
      assert.equal(
        (await call('PUT', `${converted.G}/prefs`, { gateConfig: { areaCodes: '10 Area Codes' } }))
          .status,
        200,
      );
      assert.equal((await converted.complete()).status, 200);
      const job = (await call('GET', `${converted.G}/job`)).body;
      const lines = (job.log as string[]).map((line) => line.replace(/^\S+ [AP]M {2}/, ''));
      assert.ok(
        lines.includes(
          `None of your unsent changes to residents, cards or settings were lost and the working copy now matches the gate: ${lockedReason}`,
        ),
        JSON.stringify(lines),
      );
      assert.deepEqual([job.state, await checkEvents(store, converted.phone)], ['done', []]);
    }),
);

test(
  'Web Serial send: Reset to gate is refused from begin until complete, and works again after complete and after a lease expired',
  { timeout: 60000 },
  () =>
    withServer(async ({ app, store, call }) => {
      const text =
        'A send to this gate is running. Reset the working copy or restore a pull after it has finished.';
      const { phone, G, leaseId, image } = await beginSendOfNewCode(store, call);
      const events = async () => (await dk.listHistory(store, phone)).length;
      const eventsBefore = await events();
      const refused = await call('DELETE', `${G}/working-copy`, null);
      assert.deepEqual([refused.status, refused.body.error], [409, text]);
      assert.deepEqual(
        [(await copiesOf(store, phone)).working['101'], await events()],
        ['9999', eventsBefore],
      );
      const done = await call('POST', `${G}/local-sync/${leaseId}/complete`, {
        sendOutcome: 'sent',
        firmware: 0x32,
        verifiedImageB64: image.toString('base64'),
      });
      assert.equal(done.status, 200, JSON.stringify(done.body));
      const reset = await call('DELETE', `${G}/working-copy`, null);
      assert.equal(reset.status, 200, JSON.stringify(reset.body));

      // A lease that expired ends the send: the reset is accepted and drops the unsent change.
      assert.equal((await call('PUT', `${G}/residents/101`, { entryCode: '4821' })).status, 200);
      const begin = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: await previewDiffHash(call, G),
      });
      assert.equal(begin.status, 200, JSON.stringify(begin.body));
      assert.equal((await call('DELETE', `${G}/working-copy`, null)).status, 409);
      must(modsOf(app).jobs.currentJob(phone).lease).expiresAt = 0;
      const afterExpiry = await call('DELETE', `${G}/working-copy`, null);
      assert.equal(afterExpiry.status, 200, JSON.stringify(afterExpiry.body));
      assert.match(String((await call('GET', `${G}/job`)).body.error), /timed out/i);
      assert.deepEqual(await copiesOf(store, phone), {
        working: { 101: '9999', 105: '7788' },
        base: { 101: '9999', 105: '7788' },
      });
    }),
);

test(
  'series1812 local-sync: residents/transactions images, rcvOut header validation, boardInfo persistence, and send write gate',
  { timeout: 60000 },
  () =>
    withServer(async ({ app, store }) => {
      const phone = '2145551812';
      await dk.registerGate(
        store,
        {
          phoneNumber: phone,
          systemFamily: 'series1812',
          connType: 'local_serial',
          masterCode: '1234',
          dksUser: '',
          dksPassword: '',
          serialBaud: 19200,
        },
        'admin',
      );

      const baseData = blankData1812();
      baseData.fill(0, 0x000b, 0x0049);
      baseData.fill(0, 0x0110, 0x0239);
      baseData.fill(0, 0x023b, 0x0270);
      baseData.fill(0, 0x02d1, 0x0321);
      baseData.fill(0, 0x0321, 0x053d);
      baseData.fill(0, 0x053d, 0x06c1);
      baseData.fill(0, 0x178d, 0x17d2);
      for (let i = 0; i < 4; i++) {
        baseData.fill(0xff, 0x053d + i * 7 + 1, 0x053d + i * 7 + 5);
        baseData.fill(0xff, 0x0588 + i * 7 + 1, 0x0588 + i * 7 + 5);
      }
      baseData.fill(0xff, 0x057d, 0x0581);
      baseData.fill(0xff, 0x0583, 0x0587);
      for (let i = 0; i < 30; i++)
        baseData.fill(0xff, 0x0321 + i * 18 + 0x0f, 0x0321 + i * 18 + 0x12);
      for (let i = 0; i < 10; i++)
        baseData.fill(0xff, 0x05b8 + i * 24 + 0x0f, 0x05b8 + i * 24 + 0x17);
      for (let i = 0; i < 20; i++) baseData.fill(0xff, 0x02d1 + i * 4, 0x02d1 + i * 4 + 4);
      baseData[TALK_TIME_OFFSET] = 60;
      baseData[NUMBER_RINGS_OFFSET] = 4;
      baseData[HANG_UP_OFFSET] = 3;
      baseData[ANSWER_ON_RINGS_OFFSET] = 2;
      baseData[SYSTEM_ATT_NUM_OFFSET] = 5;
      baseData[STRIKE_TIME_TRIES_OFFSET] = 3;
      baseData[STRIKE_TIME_MIN_OFFSET] = 2;
      baseData.writeUInt16LE(587, EMAIL_SMTP_PORT_OFFSET);
      baseData[EXPANSION_RELAY_COUNT_OFFSET] = 2;
      for (let i = 0; i < RELAY_COUNT; i++) {
        const off = RELAYS_OFFSET + i * RELAY_STRIDE;
        baseData[off + 0x0f] = 5;
        baseData[off + 0x10] = RELAY_TONE_NONE;
        baseData[off + 0x11] = RELAY_TONE_NONE;
        baseData[off + 0x12] = RELAY_TONE_NONE;
        baseData[off + 0x13] = RELAY_TONE_NONE;
      }
      baseData.writeUInt16LE(1234, 0);
      await dk.applyPull(store, phone, { 'data1812.bin': baseData }, 255);
      const gate = {
        ...must(await dk.getGate(store, phone)),
        role: 'admin' as const,
        actor: 'admin',
        user: '',
        password: '',
        dir: '',
      };
      const session = { user: 'admin', tokenHash: 'test-token-hash' };
      const jobs = modsOf(app).jobs;

      // beginLocalSync returns 1812 family and 6,144-byte image size; send is refused with 409 while writes are off.
      const beginResidents = await jobs.beginLocalSync(gate, session, 'residents');
      assert.equal(beginResidents.systemFamily, 'series1812');
      assert.equal(beginResidents.imageSizeBytes, 6144);
      await assert.rejects(
        () => jobs.beginLocalSync(gate, session, 'send'),
        (err: Error & { status?: number }) => err.status === 409,
      );

      // Invalid boardInfo is rejected with 400 before mutating state.
      await assert.rejects(
        () =>
          jobs.completeLocalSync(gate, session, beginResidents.leaseId, {
            imageB64: baseData.toString('base64'),
            boardInfo: { boardId: 999, fwRev: 12, compatSuffix: 'A' },
          }),
        (err: Error & { status?: number }) => err.status === 400,
      );

      // Valid residents pull persists boardInfo.
      const validBoardInfo = { boardId: 1971, fwRev: 14, compatSuffix: 'A' };
      const residentsDone = await jobs.completeLocalSync(gate, session, beginResidents.leaseId, {
        imageB64: baseData.toString('base64'),
        boardInfo: validBoardInfo,
      });
      assert.equal(residentsDone[0], 200);
      assert.deepEqual((await dk.getGate(store, phone))?.boardInfo, validBoardInfo);

      // Transactions pull is no longer blocked by the Wave 1 temporary 409 guard.
      const beginTx = await jobs.beginLocalSync(gate, session, 'transactions');
      assert.equal(beginTx.systemFamily, 'series1812');

      // Wrong length (Series-30 size) is rejected with 400.
      await assert.rejects(
        () =>
          jobs.completeLocalSync(gate, session, beginTx.leaseId, {
            rcvOutB64: syntheticTxBuffer().toString('base64'),
          }),
        (err: Error & { status?: number }) => err.status === 400,
      );

      // Header with head > 500 and status !== 0xFF is rejected with 400.
      const badHeader = Buffer.alloc(6528, 0xff);
      badHeader[0] = 0x00;
      badHeader.writeUInt16LE(501, 1);
      badHeader.writeUInt16LE(0, 3);
      await assert.rejects(
        () =>
          jobs.completeLocalSync(gate, session, beginTx.leaseId, {
            rcvOutB64: badHeader.toString('base64'),
          }),
        (err: Error & { status?: number }) => err.status === 400,
      );

      // Header with status === 0xFF is accepted.
      const emptyTx = Buffer.alloc(6528, 0xff);
      const txDone = await jobs.completeLocalSync(gate, session, beginTx.leaseId, {
        rcvOutB64: emptyTx.toString('base64'),
      });
      assert.equal(txDone[0], 200);

      // Also verify valid non-0xFF header (head <= 500 && tail <= 500) is accepted.
      const beginTx2 = await jobs.beginLocalSync(gate, session, 'transactions');
      const validTx = Buffer.alloc(6528, 0xff);
      validTx[0] = 0x00;
      validTx.writeUInt16LE(1, 1);
      validTx.writeUInt16LE(1, 3);
      const txDone2 = await jobs.completeLocalSync(gate, session, beginTx2.leaseId, {
        rcvOutB64: validTx.toString('base64'),
      });
      assert.equal(txDone2[0], 200);
    }),
);

test(
  'series1812 send duplicate guard: pulled duplicate devices survive round-trip, show in GET /residents, and refuse POST /send + local-sync begin send with 409',
  { timeout: 60000 },
  () =>
    withServer(
      async ({ store, call }) => {
        const makeBase1812 = () => {
          const buf = blankData1812();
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
          for (let i = 0; i < 30; i++)
            buf.fill(0xff, 0x0321 + i * 18 + 0x0f, 0x0321 + i * 18 + 0x12);
          for (let i = 0; i < 10; i++)
            buf.fill(0xff, 0x05b8 + i * 24 + 0x0f, 0x05b8 + i * 24 + 0x17);
          for (let i = 0; i < 20; i++) buf.fill(0xff, 0x02d1 + i * 4, 0x02d1 + i * 4 + 4);
          buf[TALK_TIME_OFFSET] = 60;
          buf[NUMBER_RINGS_OFFSET] = 4;
          buf[HANG_UP_OFFSET] = 3;
          buf[ANSWER_ON_RINGS_OFFSET] = 2;
          buf[SYSTEM_ATT_NUM_OFFSET] = 5;
          buf[STRIKE_TIME_TRIES_OFFSET] = 3;
          buf[STRIKE_TIME_MIN_OFFSET] = 2;
          buf.writeUInt16LE(587, EMAIL_SMTP_PORT_OFFSET);
          buf[EXPANSION_RELAY_COUNT_OFFSET] = 2;
          for (let i = 0; i < RELAY_COUNT; i++) {
            const off = RELAYS_OFFSET + i * RELAY_STRIDE;
            buf[off + 0x0f] = 5;
            buf[off + 0x10] = RELAY_TONE_NONE;
            buf[off + 0x11] = RELAY_TONE_NONE;
            buf[off + 0x12] = RELAY_TONE_NONE;
            buf[off + 0x13] = RELAY_TONE_NONE;
          }
          buf.writeUInt16LE(1234, 0);
          return buf;
        };

        // Hand-built board image holding card 42001 in both slot 0 (Alice) and slot 1 (Bob).
        const makeDupDeviceImage = () => {
          let valid = addEntry1812(makeBase1812(), {
            slotIndex: 0,
            name: 'Alice',
            devType: 'card',
            deviceNumber: '42001',
            relayMode: 'momentary',
          });
          valid = addEntry1812(valid, {
            slotIndex: 1,
            name: 'Bob',
            devType: 'card',
            deviceNumber: '42002',
            relayMode: 'momentary',
          });
          const dup = Buffer.from(valid);
          dup.copy(
            dup,
            slotOffset1812(1) + RESIDENT_DEVICE_OFF,
            slotOffset1812(0) + RESIDENT_DEVICE_OFF,
            slotOffset1812(0) + RESIDENT_DEVICE_OFF + 3,
          );
          return dup;
        };

        // 1) HTTP POST /send on a server-initiated 1812 gate with a real pulled duplicate-device image refuses with 409.
        const httpPhone = '2145551813';
        await dk.registerGate(
          store,
          {
            phoneNumber: httpPhone,
            systemFamily: 'series1812',
            connType: 'dks_cellular',
            masterCode: '1234',
            dksUser: 'dksuser',
            dksPassword: 'pw',
          },
          'admin',
        );
        const dupDeviceImage = makeDupDeviceImage();
        await dk.applyPull(store, httpPhone, { 'data1812.bin': dupDeviceImage }, null);
        assert.equal((await dk.loadWorkingState(store, httpPhone))?.baseOk, true);
        const httpResList = await call('GET', `/api/gates/${httpPhone}/residents`);
        assert.equal(httpResList.status, 200);
        assert.equal(
          (httpResList.body.duplicates as { kind: string; value: string }[]).some(
            (d) => d.kind === 'device' && d.value === '42001',
          ),
          true,
        );
        const httpEdit = await call('PUT', `/api/gates/${httpPhone}/settings`, {
          relay0Name: 'Edited Main',
        });
        assert.equal(httpEdit.status, 200, JSON.stringify(httpEdit.body));
        const httpSend = await call('POST', `/api/gates/${httpPhone}/send`, { confirm: true });
        assert.equal(httpSend.status, 409);
        assert.match(String(httpSend.body.error), /^Fix these before sending:.*card 42001/i);

        // 2) HTTP POST /local-sync/begin { what: 'send' } on a local_serial 1812 gate with a real pulled duplicate-device image refuses with 409.
        const added = await call('POST', '/api/gates/local-serial', {
          systemFamily: 'series1812',
          masterCode: '1234',
          serialBaud: 19200,
          gateConfig: {},
          initialImageB64: makeDupDeviceImage().toString('base64'),
        });
        assert.equal(added.status, 201, JSON.stringify(added.body));
        const serialPhone = String(added.body.phoneNumber);
        const serialEdit = await call('PUT', `/api/gates/${serialPhone}/settings`, {
          relay0Name: 'Edited Main',
        });
        assert.equal(serialEdit.status, 200, JSON.stringify(serialEdit.body));
        const localSend = await call('POST', `/api/gates/${serialPhone}/local-sync/begin`, {
          what: 'send',
          expectedDiffHash: await previewDiffHash(call, `/api/gates/${serialPhone}`),
        });
        assert.equal(localSend.status, 409);
        assert.match(String(localSend.body.error), /^Fix these before sending:.*card 42001/i);
        assert.equal((await dk.cacheStatus(store, serialPhone)).edited, true);

        // 3) Pulled DirCode anomaly (slot 1 with dirCodeByte = 1) locks editing (baseOk: false) yet stays readable on GET /residents.
        const anomalyPhone = '2145551815';
        await dk.registerGate(
          store,
          {
            phoneNumber: anomalyPhone,
            systemFamily: 'series1812',
            connType: 'dks_cellular',
            masterCode: '1234',
            dksUser: 'dksuser',
            dksPassword: 'pw',
          },
          'admin',
        );
        let anomalyImage = addEntry1812(makeBase1812(), {
          slotIndex: 0,
          name: 'Alice',
          devType: 'card',
          deviceNumber: '42001',
          relayMode: 'momentary',
        });
        anomalyImage = addEntry1812(anomalyImage, {
          slotIndex: 1,
          name: 'Bob',
          devType: 'card',
          deviceNumber: '42002',
          relayMode: 'momentary',
        });
        anomalyImage[slotOffset1812(1) + RESIDENT_DIR_CODE_OFF] = 1;
        await dk.applyPull(store, anomalyPhone, { 'data1812.bin': anomalyImage }, null);
        assert.equal((await dk.loadWorkingState(store, anomalyPhone))?.baseOk, false);
        const anomalyList = await call('GET', `/api/gates/${anomalyPhone}/residents`);
        assert.equal(anomalyList.status, 200);
        assert.equal(
          (anomalyList.body.duplicates as { kind: string; value: string }[]).some(
            (d) => d.kind === 'directoryCode' && d.value === '01',
          ),
          true,
        );
        const anomalyLocked = await call('PUT', `/api/gates/${anomalyPhone}/settings`, {
          relay0Name: 'Locked',
        });
        assert.equal(anomalyLocked.status, 409);
      },
      { enable1812Writes: true },
    ),
);

test(
  'PB-1 LOCAL_RELAY_UNCONFIRMED: hold reconciliation, validation, SSE/history, duplicate/expired DELETE, empty-body abort',
  { timeout: 60000 },
  () =>
    withServer(async ({ app, store, call }) => {
      const phone = '2145550391';
      const G = `/api/gates/${phone}`;
      await dk.registerGate(
        store,
        {
          phoneNumber: phone,
          masterCode: '1234',
          dksUser: '',
          dksPassword: '',
          systemFamily: 'series30',
          connType: 'local_serial',
          serialBaud: 19200,
        },
        'admin',
      );
      const codesOf = (...on: number[]) =>
        Array.from({ length: 19 }, (_, relay) => (on.includes(relay) ? '1' : '0')).join('');
      const holdsOf = async () =>
        (await dk.listRelayHolds(store, phone)).map((h) => [
          h.relay,
          h.releaseAt === null ? 'untimed' : 'timed',
          h.setBy,
        ]);
      const seenEvents: { type: string; reason?: string; state?: string; errorCode?: string }[] =
        [];
      const unsub = modsOf(app).context.gateEvents.subscribe(phone, (ev) => {
        if (ev.type === 'relay') seenEvents.push({ type: 'relay', reason: ev.reason });
        if (ev.type === 'job') {
          seenEvents.push({
            type: 'job',
            state: String(ev.job.state),
            errorCode: ev.job.errorCode === undefined ? undefined : String(ev.job.errorCode),
          });
        }
      });
      try {
        // 1. With recovered codes (on: true): reconciles holds, fails job with LOCAL_RELAY_UNCONFIRMED, logs failed, broadcasts relay_changed.
        const b1 = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
        assert.equal(b1.status, 200);
        seenEvents.length = 0;
        const d1 = await call('DELETE', `${G}/local-sync/${String(b1.body.leaseId)}`, {
          errorCode: 'LOCAL_RELAY_UNCONFIRMED',
          relay: 1,
          on: true,
          codes: codesOf(1, 2),
        });
        assert.equal(d1.status, 200, JSON.stringify(d1.body));
        assert.deepEqual(await holdsOf(), [
          [1, 'untimed', 'admin'],
          [2, 'untimed', dk.RELAY_HOLD_SEEN_ON_BOARD],
        ]);
        const j1 = (await call('GET', `${G}/job`)).body;
        assert.equal(j1.state, 'failed');
        assert.equal(j1.errorCode, 'LOCAL_RELAY_UNCONFIRMED');
        assert.equal((await dk.listHistory(store, phone))[0]?.result, 'failed');
        assert.ok(
          seenEvents.some(
            (e) =>
              e.type === 'job' && e.state === 'failed' && e.errorCode === 'LOCAL_RELAY_UNCONFIRMED',
          ),
          JSON.stringify(seenEvents),
        );
        assert.ok(
          seenEvents.some((e) => e.type === 'relay' && e.reason === 'relay_changed'),
          JSON.stringify(seenEvents),
        );

        // Duplicate DELETE on the finished lease returns 404.
        assert.equal(
          (
            await call('DELETE', `${G}/local-sync/${String(b1.body.leaseId)}`, {
              errorCode: 'LOCAL_RELAY_UNCONFIRMED',
              relay: 1,
              on: true,
            })
          ).status,
          404,
        );

        // 2. With recovered codes (on: false confirming relay 0 off): clears even a timed hold.
        const soon = new Date(Date.now() + 60_000);
        await dk.recordRelayHold(store, phone, 0, soon, 'bob');
        const b2 = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
        assert.equal(b2.status, 200);
        const d2 = await call('DELETE', `${G}/local-sync/${String(b2.body.leaseId)}`, {
          error: 'Link dropped after read',
          errorCode: 'LOCAL_RELAY_UNCONFIRMED',
          relay: 0,
          on: false,
          codes: codesOf(1),
        });
        assert.equal(d2.status, 200, JSON.stringify(d2.body));
        assert.deepEqual(await holdsOf(), [[1, 'untimed', 'admin']]);
        assert.equal((await call('GET', `${G}/job`)).body.errorCode, 'LOCAL_RELAY_UNCONFIRMED');

        // 3. Without codes and on: true: conservative recordRelayHold(..., { ifAbsent: true }).
        //    Existing timed hold on relay 0 is preserved; absent relay 4 gets an untimed hold.
        await dk.recordRelayHold(store, phone, 0, soon, 'bob');
        const b3a = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
        assert.equal(b3a.status, 200);
        assert.equal(
          (
            await call('DELETE', `${G}/local-sync/${String(b3a.body.leaseId)}`, {
              errorCode: 'LOCAL_RELAY_UNCONFIRMED',
              relay: 0,
              on: true,
            })
          ).status,
          200,
        );
        assert.deepEqual(
          (await dk.listRelayTimers(store, phone)).map((t) => [t.relay, t.releaseAt, t.setBy]),
          [[0, soon.toISOString(), 'bob']],
        );
        const b3b = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
        assert.equal(b3b.status, 200);
        seenEvents.length = 0;
        assert.equal(
          (
            await call('DELETE', `${G}/local-sync/${String(b3b.body.leaseId)}`, {
              errorCode: 'LOCAL_RELAY_UNCONFIRMED',
              relay: 4,
              on: true,
            })
          ).status,
          200,
        );
        assert.deepEqual(await holdsOf(), [
          [0, 'timed', 'bob'],
          [1, 'untimed', 'admin'],
          [4, 'untimed', 'admin'],
        ]);
        assert.ok(seenEvents.some((e) => e.type === 'relay' && e.reason === 'relay_changed'));

        // 4. Without codes and on: false: no bogus hold recorded, job still failed + LOCAL_RELAY_UNCONFIRMED.
        const b4 = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
        assert.equal(b4.status, 200);
        seenEvents.length = 0;
        assert.equal(
          (
            await call('DELETE', `${G}/local-sync/${String(b4.body.leaseId)}`, {
              errorCode: 'LOCAL_RELAY_UNCONFIRMED',
              relay: 5,
              on: false,
            })
          ).status,
          200,
        );
        assert.deepEqual(await holdsOf(), [
          [0, 'timed', 'bob'],
          [1, 'untimed', 'admin'],
          [4, 'untimed', 'admin'],
        ]);
        const j4 = (await call('GET', `${G}/job`)).body;
        assert.equal(j4.state, 'failed');
        assert.equal(j4.errorCode, 'LOCAL_RELAY_UNCONFIRMED');
        assert.equal((await dk.listHistory(store, phone))[0]?.result, 'failed');
        assert.ok(seenEvents.some((e) => e.type === 'relay' && e.reason === 'relay_changed'));

        // 5. Validation errors return HTTP 400 and leave the lease open.
        const b5 = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
        assert.equal(b5.status, 200);
        const l5 = String(b5.body.leaseId);
        const badBodies: Record<string, unknown>[] = [
          { errorCode: 'LOCAL_RELAY_UNCONFIRMD', relay: 1, on: true },
          { errorCode: 'LOCAL_RELAY_UNCONFIRMED', on: true },
          { errorCode: 'LOCAL_RELAY_UNCONFIRMED', relay: 1 },
          { errorCode: 'LOCAL_RELAY_UNCONFIRMED', relay: -1, on: true },
          { errorCode: 'LOCAL_RELAY_UNCONFIRMED', relay: 19, on: true },
          { errorCode: 'LOCAL_RELAY_UNCONFIRMED', relay: 1.5, on: true },
          { errorCode: 'LOCAL_RELAY_UNCONFIRMED', relay: '1', on: true },
          { errorCode: 'LOCAL_RELAY_UNCONFIRMED', relay: null, on: true },
          { errorCode: 'LOCAL_RELAY_UNCONFIRMED', relay: 1, on: 'true' },
          { errorCode: 'LOCAL_RELAY_UNCONFIRMED', relay: 1, on: true, codes: '01' },
          {
            errorCode: 'LOCAL_RELAY_UNCONFIRMED',
            relay: 1,
            on: true,
            codes: '0000000000000000002',
          },
          { codes: 'bad' },
        ];
        for (const payload of badBodies) {
          const bad = await call('DELETE', `${G}/local-sync/${l5}`, payload);
          assert.equal(bad.status, 400, JSON.stringify(payload));
        }
        // Empty-body ordinary abort still succeeds cleanly and logs cancelled (not relay_changed).
        seenEvents.length = 0;
        assert.equal((await call('DELETE', `${G}/local-sync/${l5}`, null)).status, 200);
        assert.equal((await call('GET', `${G}/job`)).body.state, 'idle');
        assert.equal((await dk.listHistory(store, phone))[0]?.result, 'cancelled');
        assert.equal(
          seenEvents.some((e) => e.type === 'relay' && e.reason === 'relay_changed'),
          false,
        );

        // Non-'relays' lease rejects LOCAL_RELAY_UNCONFIRMED with HTTP 400 and stays open.
        const bRes = await call('POST', `${G}/local-sync/begin`, { what: 'residents' });
        assert.equal(bRes.status, 200);
        const lRes = String(bRes.body.leaseId);
        assert.equal(
          (
            await call('DELETE', `${G}/local-sync/${lRes}`, {
              errorCode: 'LOCAL_RELAY_UNCONFIRMED',
              relay: 1,
              on: true,
            })
          ).status,
          400,
        );
        assert.equal((await call('GET', `${G}/job`)).body.state, 'running');
        assert.equal((await call('DELETE', `${G}/local-sync/${lRes}`, null)).status, 200);
      } finally {
        unsub();
      }
    }),
);

test(
  'PB-1 concurrency & rollback: lease.completing blocks interleaving; DB error resets completing & re-arms expiry timer; expired DELETE is 404',
  { timeout: 60000 },
  () =>
    withServer(
      async ({ app, store, call }) => {
        const phone = '2145550392';
        const G = `/api/gates/${phone}`;
        await dk.registerGate(
          store,
          {
            phoneNumber: phone,
            masterCode: '1234',
            dksUser: '',
            dksPassword: '',
            systemFamily: 'series30',
            connType: 'local_serial',
            serialBaud: 19200,
          },
          'admin',
        );
        const codesOf = (...on: number[]) =>
          Array.from({ length: 19 }, (_, relay) => (on.includes(relay) ? '1' : '0')).join('');
        type QueryFn = (sql: string, params?: unknown[]) => Promise<unknown>;
        const db = (store as unknown as { db: { query: QueryFn } }).db;
        const origQuery = db.query;

        const waitForTimerExpiry = () =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            const timeout = setTimeout(() => {
              unsub();
              reject(new Error('Expected re-armed lease expiry timer to fire'));
            }, 2000);
            const unsub = modsOf(app).context.gateEvents.subscribe(phone, (ev) => {
              if (ev.type === 'job' && ev.job.state === 'failed') {
                clearTimeout(timeout);
                unsub();
                resolve(ev.job as unknown as Record<string, unknown>);
              }
            });
          });

        // 1. Expired lease DELETE returns 404.
        const bExp = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
        assert.equal(bExp.status, 200);
        await new Promise((r) => setTimeout(r, 320));
        assert.equal(
          (
            await call('DELETE', `${G}/local-sync/${String(bExp.body.leaseId)}`, {
              errorCode: 'LOCAL_RELAY_UNCONFIRMED',
              relay: 1,
              on: true,
            })
          ).status,
          404,
        );

        // 2. Concurrent completion & duplicate DELETE are blocked with 409 while abortLocalSync writes holds.
        const bRace = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
        assert.equal(bRace.status, 200);
        const lRace = String(bRace.body.leaseId);
        let releaseWrite!: () => void;
        let atWrite!: () => void;
        const writeGate = new Promise<void>((r) => {
          releaseWrite = r;
        });
        const writeStarted = new Promise<void>((r) => {
          atWrite = r;
        });
        let heldOnce = false;
        db.query = async (sql, params) => {
          if (!heldOnce && /relay_timers/.test(sql)) {
            heldOnce = true;
            atWrite();
            await writeGate;
          }
          return origQuery.call(db, sql, params);
        };
        try {
          const abortPromise = call('DELETE', `${G}/local-sync/${lRace}`, {
            errorCode: 'LOCAL_RELAY_UNCONFIRMED',
            relay: 1,
            on: true,
          });
          await writeStarted;
          assert.equal(
            (
              await call('POST', `${G}/local-sync/relay-event`, {
                leaseId: lRace,
                relay: 1,
                on: true,
                command: 'M',
                codes: codesOf(1),
              })
            ).status,
            409,
          );
          assert.equal(
            (
              await call('DELETE', `${G}/local-sync/${lRace}`, {
                errorCode: 'LOCAL_RELAY_UNCONFIRMED',
                relay: 1,
                on: true,
              })
            ).status,
            409,
          );
          releaseWrite();
          assert.equal((await abortPromise).status, 200);
          assert.equal((await call('GET', `${G}/job`)).body.errorCode, 'LOCAL_RELAY_UNCONFIRMED');
        } finally {
          releaseWrite();
          db.query = origQuery;
        }

        // 3. abortLocalSync DB failure past expiry resets completing=false and re-arms the expiry timer.
        const bAbortFail = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
        assert.equal(bAbortFail.status, 200);
        const lAbortFail = String(bAbortFail.body.leaseId);
        const abortExpiry = waitForTimerExpiry();
        let failedAbortOnce = false;
        db.query = async (sql, params) => {
          if (!failedAbortOnce && /relay_timers/.test(sql)) {
            failedAbortOnce = true;
            // Wait past the 200ms lease TTL so the original expiry timer fires while completing=true.
            await new Promise((r) => setTimeout(r, 280));
            throw new Error('simulated hold write failure (abort)');
          }
          return origQuery.call(db, sql, params);
        };
        try {
          const res = await call('DELETE', `${G}/local-sync/${lAbortFail}`, {
            errorCode: 'LOCAL_RELAY_UNCONFIRMED',
            relay: 1,
            on: true,
          });
          assert.equal(res.status, 500);
        } finally {
          db.query = origQuery;
        }
        const expiredAfterAbort = await abortExpiry;
        assert.match(String(expiredAfterAbort.error), /timed out/i);

        // 4. completeLocalRelay DB failure past expiry resets completing=false and re-arms the expiry timer.
        const bCompleteFail = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
        assert.equal(bCompleteFail.status, 200);
        const lCompleteFail = String(bCompleteFail.body.leaseId);
        const completeExpiry = waitForTimerExpiry();
        let failedCompleteOnce = false;
        db.query = async (sql, params) => {
          if (!failedCompleteOnce && /relay_timers/.test(sql)) {
            failedCompleteOnce = true;
            await new Promise((r) => setTimeout(r, 280));
            throw new Error('simulated hold write failure (complete)');
          }
          return origQuery.call(db, sql, params);
        };
        try {
          const res = await call('POST', `${G}/local-sync/relay-event`, {
            leaseId: lCompleteFail,
            relay: 1,
            on: true,
            command: 'M',
            codes: codesOf(1),
          });
          assert.equal(res.status, 500);
        } finally {
          db.query = origQuery;
        }
        const expiredAfterComplete = await completeExpiry;
        assert.match(String(expiredAfterComplete.error), /timed out/i);

        // 5. A-1: delaying the history INSERT does not drop the failed LOCAL_RELAY_UNCONFIRMED SSE event even if a new lease starts during the delay.
        const bSse = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
        assert.equal(bSse.status, 200);
        const lSse = String(bSse.body.leaseId);
        const { promise: histGate, resolve: releaseHist } = Promise.withResolvers<void>();
        const { promise: histStarted, resolve: atHist } = Promise.withResolvers<void>();
        const seenFailed: Array<Record<string, unknown>> = [];
        const unsubSse = modsOf(app).context.gateEvents.subscribe(phone, (ev) => {
          if (ev.type === 'job' && ev.job.state === 'failed') {
            seenFailed.push(ev.job as unknown as Record<string, unknown>);
          }
        });
        let delayedHist = false;
        db.query = async (sql, params) => {
          if (!delayedHist && /INSERT INTO history/i.test(sql)) {
            delayedHist = true;
            atHist();
            await histGate;
          }
          return origQuery.call(db, sql, params);
        };
        try {
          const abortP = call('DELETE', `${G}/local-sync/${lSse}`, {
            errorCode: 'LOCAL_RELAY_UNCONFIRMED',
            relay: 1,
            on: true,
          });
          await histStarted;
          const bNext = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
          assert.equal(bNext.status, 200);
          releaseHist();
          assert.equal((await abortP).status, 200);
          assert.ok(
            seenFailed.some((j) => j.errorCode === 'LOCAL_RELAY_UNCONFIRMED'),
            `expected LOCAL_RELAY_UNCONFIRMED SSE event before history insert, got ${JSON.stringify(seenFailed)}`,
          );
          assert.equal(
            (await call('DELETE', `${G}/local-sync/${String(bNext.body.leaseId)}`, {})).status,
            200,
          );
        } finally {
          releaseHist();
          db.query = origQuery;
          unsubSse();
        }
      },
      { localSyncLeaseMs: 200 },
    ),
);

test(
  'lease expiry waits for durable gate_jobs release before failing, blocks completing, and lets a waiting begin succeed',
  { timeout: 60000 },
  () =>
    withServer(
      async ({ app, store, call }) => {
        const phone = '2145550398';
        await dk.registerGate(
          store,
          {
            phoneNumber: phone,
            masterCode: '1234',
            dksUser: '',
            dksPassword: '',
            systemFamily: 'series30',
            connType: 'local_serial',
            serialBaud: 19200,
          },
          'admin',
        );
        const G = `/api/gates/${phone}`;
        const db = store.db;
        const origQuery = db.query.bind(db);

        // (a) Hold the durable UPDATE gate_jobs release AND the expiry handler's getGate lookup.
        const b1 = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
        assert.equal(b1.status, 200);
        const l1 = String(b1.body.leaseId);
        const job1Id = String((await call('GET', `${G}/job`)).body.id);

        const seenEvents: Array<{ id?: string; state: string; error?: string }> = [];
        const unsub = modsOf(app).context.gateEvents.subscribe(phone, (ev) => {
          if (ev.type === 'job') {
            seenEvents.push({
              id: ev.job.id,
              state: ev.job.state,
              error: ev.job.error,
            });
          }
        });
        const { promise: releaseHeld, resolve: markHeld } = Promise.withResolvers<void>();
        const { promise: releaseGate, resolve: releaseDb } = Promise.withResolvers<void>();
        const { promise: getGateHeld, resolve: markGetGateHeld } = Promise.withResolvers<void>();
        const { promise: getGateGo, resolve: releaseGetGate } = Promise.withResolvers<void>();
        let heldReleaseOnce = false;
        let armedGetGate = false;
        let heldGetGateOnce = false;
        db.query = async (sql, params) => {
          const text = typeof sql === 'string' ? sql : '';
          if (
            !heldReleaseOnce &&
            /^UPDATE gate_jobs\s+SET state = \$2, updated_at = now\(\), locked_until = NULL, locked_by = NULL/.test(
              text.trim(),
            )
          ) {
            heldReleaseOnce = true;
            markHeld();
            await releaseGate;
          }
          if (armedGetGate && !heldGetGateOnce && /FROM managed_gates/i.test(text)) {
            heldGetGateOnce = true;
            markGetGateHeld();
            await getGateGo;
          }
          return origQuery.call(db, sql, params);
        };
        try {
          await releaseHeld;

          // Before durable release finishes: GET /job stays running and no failed SSE event fires.
          const midJob = await call('GET', `${G}/job`);
          assert.equal(midJob.status, 200);
          assert.equal(midJob.body.state, 'running');
          assert.equal(seenEvents.filter((e) => e.state === 'failed').length, 0);

          // Concurrent complete/abort on the expiring lease are refused with 404 (no interleaving).
          const lateEvent = await call('POST', `${G}/local-sync/relay-event`, {
            leaseId: l1,
            relay: 1,
            on: true,
            command: 'M',
            codes: Array.from({ length: 19 }, (_, relay) => (relay === 1 ? '1' : '0')).join(''),
          });
          assert.equal(lateEvent.status, 404);
          const lateAbort = await call('DELETE', `${G}/local-sync/${l1}`, {});
          assert.equal(lateAbort.status, 404);

          // Release DB so leaseExpiryHandler enters getGate before any successor begin starts.
          armedGetGate = true;
          releaseDb();
          await getGateHeld;
          // Start a brand-new begin while failed.lease is already deleted and getGate is held:
          // it must block on the phone-keyed expiry barrier instead of publishing running first.
          const nextBeginPromise = call('POST', `${G}/local-sync/begin`, { what: 'relays' });
          await new Promise((r) => setTimeout(r, 25));
          // While getGate is held, neither failed nor the successor's running event has fired.
          assert.equal(seenEvents.length, 0, JSON.stringify(seenEvents));

          releaseGetGate();
          const nextBegin = await nextBeginPromise;
          assert.equal(nextBegin.status, 200, JSON.stringify(nextBegin.body));
          const job2Id = String((await call('GET', `${G}/job`)).body.id);
          assert.notEqual(job2Id, job1Id);

          // Strictly old failed (original job id) first, then new running (successor job id).
          const deadline = Date.now() + 2000;
          while (seenEvents.length < 2 && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 5));
          }
          await new Promise((r) => setTimeout(r, 25));
          assert.equal(seenEvents.length, 2, JSON.stringify(seenEvents));
          assert.equal(seenEvents[0]?.state, 'failed');
          assert.equal(seenEvents[0]?.id, job1Id);
          assert.match(String(seenEvents[0]?.error), /timed out/i);
          assert.equal(seenEvents[1]?.state, 'running');
          assert.equal(seenEvents[1]?.id, job2Id);

          assert.equal(
            (await call('DELETE', `${G}/local-sync/${String(nextBegin.body.leaseId)}`, {})).status,
            200,
          );
        } finally {
          releaseDb();
          releaseGetGate();
          db.query = origQuery;
          unsub();
        }

        // (b) A failing getGate lookup in leaseExpiryHandler still emits failed from the explicit snapshot.
        const gateFailEvents: Array<{ id?: string; state: string; error?: string }> = [];
        const b2 = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
        assert.equal(b2.status, 200);
        const job2FailId = String((await call('GET', `${G}/job`)).body.id);
        const gateFailUnsub = modsOf(app).context.gateEvents.subscribe(phone, (ev) => {
          if (ev.type === 'job') {
            gateFailEvents.push({ id: ev.job.id, state: ev.job.state, error: ev.job.error });
          }
        });
        let releaseSeenFor2 = false;
        let failedGetGateOnce = false;
        db.query = async (sql, params) => {
          const text = typeof sql === 'string' ? sql : '';
          if (
            /^UPDATE gate_jobs\s+SET state = \$2, updated_at = now\(\), locked_until = NULL, locked_by = NULL/.test(
              text.trim(),
            )
          ) {
            releaseSeenFor2 = true;
          } else if (releaseSeenFor2 && !failedGetGateOnce && /FROM managed_gates/i.test(text)) {
            failedGetGateOnce = true;
            throw new Error('simulated getGate failure during expiry');
          }
          return origQuery.call(db, sql, params);
        };
        try {
          const deadline = Date.now() + 3000;
          while (!gateFailEvents.some((e) => e.state === 'failed') && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 10));
          }
          assert.equal(failedGetGateOnce, true);
          assert.equal(gateFailEvents[0]?.state, 'failed');
          assert.equal(gateFailEvents[0]?.id, job2FailId);
          assert.match(String(gateFailEvents[0]?.error), /timed out/i);

          const bAfter = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
          assert.equal(bAfter.status, 200, JSON.stringify(bAfter.body));
          assert.equal(
            (await call('DELETE', `${G}/local-sync/${String(bAfter.body.leaseId)}`, {})).status,
            200,
          );
        } finally {
          db.query = origQuery;
          gateFailUnsub();
        }

        // (c) A failing durable UPDATE gate_jobs release still transitions the expired lease to failed.
        const failedEvents: Array<{ id?: string; state: string; error?: string }> = [];
        const b3 = await call('POST', `${G}/local-sync/begin`, { what: 'relays' });
        assert.equal(b3.status, 200);
        const job3Id = String((await call('GET', `${G}/job`)).body.id);
        const failUnsub = modsOf(app).context.gateEvents.subscribe(phone, (ev) => {
          if (ev.type === 'job' && ev.job.state === 'failed') {
            failedEvents.push({ id: ev.job.id, state: ev.job.state, error: ev.job.error });
          }
        });
        let failedReleaseOnce = false;
        db.query = async (sql, params) => {
          const text = typeof sql === 'string' ? sql : '';
          if (
            !failedReleaseOnce &&
            /^UPDATE gate_jobs\s+SET state = \$2, updated_at = now\(\), locked_until = NULL, locked_by = NULL/.test(
              text.trim(),
            )
          ) {
            failedReleaseOnce = true;
            throw new Error('simulated gate_jobs release failure');
          }
          return origQuery.call(db, sql, params);
        };
        try {
          const deadline = Date.now() + 3000;
          while (failedEvents.length === 0 && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 10));
          }
          assert.equal(failedReleaseOnce, true);
          assert.equal(failedEvents.length, 1);
          assert.equal(failedEvents[0]?.id, job3Id);
          assert.match(String(failedEvents[0]?.error), /timed out/i);
        } finally {
          db.query = origQuery;
          failUnsub();
        }
      },
      { localSyncLeaseMs: 200 },
    ),
);
