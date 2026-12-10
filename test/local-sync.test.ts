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
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';
import * as dk from '../index.ts';
import { encrypt } from '../src/db.ts';
import { Application } from '../web/app.ts';
import { sanitizeClientLine } from '../web/jobs.ts';

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8')) as { database?: Record<string, unknown> };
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

function syntheticFiles(extraResidents: Array<{ directoryCode: string; name: string; entryCode: string }> = []): {
  'names.bin': Buffer; 'phone.bin': Buffer; 'cards.bin': Buffer;
} {
  const names = Buffer.alloc(64000, 0xff);
  for (const f of dk.GATE_SETTING_FIELDS) {
    if (f.type.maxLength) names.fill(0x20, f.offset, f.offset + f.type.size);
    if (/^sec\d+tz\d(Relays|Floors)$/.test(f.key)) names.fill(0, f.offset, f.offset + f.type.size);
  }
  for (const [from, to] of [[0x100, 0x114], [0x144, 0x145], [0x179, 0x18d]]) names.fill(0x20, from, to);
  names[0x40] = 3; // 3-digit directory codes
  let b = dk.addEntry({ names, phone: Buffer.alloc(30080, 0xff), cards: Buffer.alloc(32000, 0xff) }, {
    directoryCode: '101', name: 'Smith, J', areaCode: '214', phone: '5550101', entryCode: '4821', securityLevel: 0, hidden: false, cards: [],
  });
  for (const r of extraResidents) {
    b = dk.addEntry(b, {
      directoryCode: r.directoryCode, name: r.name, areaCode: '214', phone: '5550199', entryCode: r.entryCode, securityLevel: 0, hidden: false, cards: [],
    });
  }
  return { 'names.bin': b.names, 'phone.bin': b.phone, 'cards.bin': b.cards };
}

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

type Reply = { status: number; body: Record<string, unknown>; raw: string };
type Caller = (method: string, url: string, body?: Record<string, unknown> | null, extraHeaders?: Record<string, string>) => Promise<Reply>;

async function withServer(
  fn: (ctx: {
    app: Application;
    store: dk.Store;
    call: Caller;
    callWith: (authHeader: Record<string, string>) => Caller;
    createUserAndCall: (username: string, opts?: { strong?: boolean; confirmed?: boolean }) => Promise<{ caller: Caller; token: string }>;
  }) => Promise<void>,
  opts: { localSyncLeaseMs?: number } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-local-serial-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const port = await freePort();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({
    server: { port, publicHost: 'hub.example.com' },
    paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
  }), { mode: 0o600 });
  const app = new Application({
    config: dk.loadConfig({ file, env: {}, args: [] }),
    cameras: dk.createCameraRunner({}),
    mailer: null,
    storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
    ...(opts.localSyncLeaseMs !== undefined && { localSyncLeaseMs: opts.localSyncLeaseMs }),
  });
  await app.start();
  const store = app.db();
  await dk.createUser(store, {
    username: 'admin', password: 'correct horse battery staple', email: 'admin@example.org',
    createdBy: 'setup', mustChangePassword: false,
  });
  const callWith = (authHeaders: Record<string, string>): Caller => (method, url, body, extraHeaders = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined || body === null ? null : JSON.stringify(body);
    const headers: Record<string, string | number> = { Host: 'hub.example.com', ...authHeaders, ...extraHeaders };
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
  const adminToken = await dk.createSession(store, 'admin', { strong: true });
  const call = callWith({ Cookie: `sid=${adminToken}` });
  const createUserAndCall = async (username: string, uOpts: { strong?: boolean } = {}) => {
    await dk.createUser(store, {
      username, password: 'correct horse battery staple', email: `${username}@example.org`,
      createdBy: 'admin', mustChangePassword: false,
    });
    const token = await dk.createSession(store, username, { strong: uOpts.strong ?? true });
    return { caller: callWith({ Cookie: `sid=${token}` }), token };
  };
  try {
    await fn({ app, store, call, callWith, createUserAndCall });
  } finally {
    await app.stop('test');
    const cleanup = new pg.Pool(TEST_DB);
    try { await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await cleanup.end(); }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('local_serial gate lifecycle: POST /api/gates/local-serial, PUT /login, POST /login/local-serial, and server guards',
  { timeout: 60000 }, () => withServer(async ({ store, call, callWith, createUserAndCall }) => {
    const initialImage = dk.packFullHttpBin(syntheticFiles());
    const initialB64 = initialImage.toString('base64');

    // POST /api/gates refuses local_serial and directs to POST /api/gates/local-serial.
    const wrongAdd = await call('POST', '/api/gates', { masterCode: '1234', connType: 'local_serial', gateConfig: {} });
    assert.equal(wrongAdd.status, 400);
    assert.match(String(wrongAdd.body.error), /\/api\/gates\/local-serial/);

    // Invalid initialImageB64 fails with 400 and leaves zero pending rows in managed_gates.
    assert.equal((await call('POST', '/api/gates/local-serial', { masterCode: '1234', initialImageB64: 'not-base64!!!' })).status, 400);
    assert.equal((await call('POST', '/api/gates/local-serial', { masterCode: '1234', initialImageB64: Buffer.alloc(1024).toString('base64') })).status, 400);
    assert.equal((await dk.all(store, 'SELECT phone FROM managed_gates')).length, 0);

    // Add without phoneNumber allocates a synthetic 900... key and parses initial residents synchronously.
    const added = await call('POST', '/api/gates/local-serial', {
      masterCode: '1234', serialBaud: 19200, gateConfig: {}, initialImageB64: initialB64,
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
      phoneNumber: '2145550177', masterCode: '4321', serialBaud: 9600, gateConfig: {}, initialImageB64: initialB64,
    });
    assert.equal(explicit.status, 201);
    assert.equal(explicit.body.phoneNumber, '2145550177');
    const dup = await staff2Call('POST', '/api/gates/local-serial', {
      phoneNumber: '2145550177', masterCode: '4321', initialImageB64: initialB64,
    });
    assert.equal(dup.status, 409);

    // Gate capabilities and loginInfo reflect local_serial accurately.
    const login = await call('GET', `${G}/login`);
    assert.equal(login.status, 200);
    assert.deepEqual(login.body, {
      dksUser: '', dksPasswordSet: false, connType: 'local_serial', systemFamily: 'series30', boardInfo: null, serialBaud: 19200,
      capabilities: dk.capabilitiesFor({ connType: 'local_serial', systemFamily: 'series30' }, { enable1812Writes: false }),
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
      const r = await call(method, url, body as Record<string, unknown> | undefined);
      assert.equal(r.status, 409);
      assert.equal(r.body.error, dk.liveRelaysUnsupportedMessage('local_serial', 'series30'));
    }

    // Schedules: snapshots allowed; residents/transactions/send rejected with 400.
    const snapSched = await call('POST', `${G}/schedules`, { days: [1], time: '08:00', actions: ['snapshots'], enabled: true });
    assert.equal(snapSched.status, 201);
    for (const badAction of ['residents', 'transactions', 'send']) {
      const bad = await call('POST', `${G}/schedules`, { days: [1], time: '08:00', actions: [badAction], enabled: true });
      assert.equal(bad.status, 400, badAction);
      const badPut = await call('PUT', `${G}/schedules/${String(snapSched.body.id)}`, { days: [1], time: '08:00', actions: [badAction], enabled: true });
      assert.equal(badPut.status, 400, badAction);
    }
    // Even if a legacy send schedule row exists in DB, nextScheduledSend returns null for local_serial.
    await dk.saveSchedule(store, phone, 'admin', { days: [0, 1, 2, 3, 4, 5, 6], time: '23:59', actions: ['send'], enabled: true });
    assert.equal(await dk.nextScheduledSend(store, phone, { enable1812Writes: false }), null);

    // PUT /login: baud-only change succeeds synchronously (200) and clears relay timers.
    await dk.setRelayTimer(store, phone, 0, new Date(Date.now() + 60_000), 'admin');
    const baudUpdate = await call('PUT', `${G}/login`, { serialBaud: 9600 });
    assert.equal(baudUpdate.status, 200);
    assert.equal(baudUpdate.body.changed, true);
    assert.equal(baudUpdate.body.serialBaud, 9600);
    assert.equal((await dk.listRelayTimers(store, phone)).length, 0);

    // PUT /login refuses masterCode change on local_serial (must use POST /login/local-serial with verifiedImageB64).
    const badCodePut = await call('PUT', `${G}/login`, { masterCode: '5678' });
    assert.equal(badCodePut.status, 400);

    // POST /login/local-serial requires verifiedImageB64 when masterCode changes.
    assert.equal((await call('POST', `${G}/login/local-serial`, { masterCode: '5678', serialBaud: 19200 })).status, 400);

    // POST /login/local-serial with verifiedImageB64 updates masterCode, baud, clears relay_timers, and applies pull.
    await dk.setRelayTimer(store, phone, 1, new Date(Date.now() + 60_000), 'admin');
    const updatedImage = dk.packFullHttpBin(syntheticFiles([{ directoryCode: '102', name: 'Jones, A', entryCode: '3344' }]));
    const codeChange = await call('POST', `${G}/login/local-serial`, {
      masterCode: '5678', serialBaud: 19200, verifiedImageB64: updatedImage.toString('base64'),
    });
    assert.equal(codeChange.status, 200);
    assert.equal(codeChange.body.changed, true);
    assert.equal(codeChange.body.checking, false);
    assert.equal(codeChange.body.serialBaud, 19200);
    assert.equal((await dk.getGate(store, phone))!.masterCode, '5678');
    assert.equal((await dk.listRelayTimers(store, phone)).length, 0);
    const listRes = await call('GET', `${G}/residents`);
    assert.ok((listRes.body.rows as Array<{ directoryCode: string }>).some((r) => r.directoryCode === '102'));

    // Portal resident: buzz returns 409 with local_serial message, and autoSendReroll stages without failing.
    await dk.setPrefs(store, phone, {
      residentPortal: { enabled: true, maxRerollsPerDay: 2, autoSendReroll: true, buzzEnabled: true, buzzRelays: [0] },
    });
    const synced = await dk.syncResidentPortal(store, {
      phone, code: '101', email: 'res101@example.org', enabled: true, actor: 'admin',
    });
    const residentUser = synced.record!.username!;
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
    assert.equal((await residentCall('POST', '/api/gates/local-serial', { masterCode: '1234', initialImageB64: initialB64 })).status, 403);
  }));

test('local-sync lifecycle: residents, transactions, send (match + mismatch), abort (empty & error), relay-event, concurrency',
  { timeout: 60000 }, () => withServer(async ({ store, call }) => {
    const initialImage = dk.packFullHttpBin(syntheticFiles());
    const added = await call('POST', '/api/gates/local-serial', {
      masterCode: '1234', serialBaud: 19200, gateConfig: {}, initialImageB64: initialImage.toString('base64'),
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
    assert.equal((await call('POST', `${G}/local-sync/begin`, { what: 'residents' })).status, 409);

    // Heartbeat extends TTL and records phase + sanitized log line.
    const hb = await call('POST', `${G}/local-sync/${rLease}/heartbeat`, { phase: 'reading', logLine: 'Reading\x00board\nimage' });
    assert.equal(hb.status, 200);
    assert.equal(hb.body.ok, true);
    assert.ok(typeof hb.body.expiresAt === 'string');

    // Malformed base64 returns 400 without corrupting lease, allowing valid complete afterward.
    assert.equal((await call('POST', `${G}/local-sync/${rLease}/complete`, { imageB64: 'bad!!!' })).status, 400);

    const pulled2 = dk.packFullHttpBin(syntheticFiles([{ directoryCode: '105', name: 'Lee, M', entryCode: '7788' }]));
    const rDone = await call('POST', `${G}/local-sync/${rLease}/complete`, {
      imageB64: pulled2.toString('base64'),
      log: ['Connected 19200 baud', 'Received 131,072 bytes'],
    });
    assert.equal(rDone.status, 200);
    assert.equal(rDone.body.ok, true);
    assert.match(String(rDone.body.summary), /Web Serial/);
    assert.equal((await call('GET', `${G}/job`)).body.state, 'done');
    const history1 = await dk.listHistory(store, phone);
    assert.ok(history1.some((e) => e.action === 'pull' && e.summary === 'Pulled residents (Web Serial)' && e.result === 'done'));

    // 2. Transactions pull: missing ring trailer rejected 400, valid TMP.BIN commits.
    const tBegin = await call('POST', `${G}/local-sync/begin`, { what: 'transactions' });
    assert.equal(tBegin.status, 200);
    const tLease = String(tBegin.body.leaseId);
    const noTrailer = Buffer.alloc(dk.S30_TRANSACTIONS_SIZE, 0xff);
    assert.equal((await call('POST', `${G}/local-sync/${tLease}/complete`, { rcvOutB64: noTrailer.toString('base64') })).status, 400);
    const txBuf = syntheticTxBuffer();
    const tDone = await call('POST', `${G}/local-sync/${tLease}/complete`, { rcvOutB64: txBuf.toString('base64') });
    assert.equal(tDone.status, 200);
    assert.equal(tDone.body.ok, true);
    assert.equal((tDone.body.stats as { added: number }).added, 1);

    // 3. Send: stage a resident edit -> begin -> simulate Series-30 wire mutation (stamps + 0xFF tail on fw 0x31) -> verifySend passes!
    const editRes = await call('POST', `${G}/residents`, {
      directoryCode: '106', name: 'Park, S', areaCode: '214', phone: '5550166', entryCode: '6543', securityLevel: 0, hidden: false, cards: [],
    });
    assert.equal(editRes.status, 201);
    assert.equal((await dk.cacheStatus(store, phone)).edited, true);

    const sBegin = await call('POST', `${G}/local-sync/begin`, { what: 'send' });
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
      directoryCode: '107', name: 'Ng, K', areaCode: '214', phone: '5550177', entryCode: '9123', securityLevel: 0, hidden: false, cards: [],
    });
    assert.equal(edit2.status, 201);
    const sBegin2 = await call('POST', `${G}/local-sync/begin`, { what: 'send' });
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
    const aDel2 = await call('DELETE', `${G}/local-sync/${aLease2}`, { error: 'USB cable disconnected', log: ['Read timeout'] });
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
      leaseId: relLease, relay: 0, on: true, command: 'M', codes: '1' + '0'.repeat(18),
    });
    assert.equal(relOk.status, 200);
    assert.equal(relOk.body.ok, true);
    // Completed lease cannot be reused (404).
    assert.equal((await call('POST', `${G}/local-sync/relay-event`, {
      leaseId: relLease, relay: 0, on: false, command: 'M', codes: '0'.repeat(19),
    })).status, 404);
    const histAfterRelay = await dk.listHistory(store, phone);
    assert.ok(histAfterRelay.some((e) => e.action === 'relay' && /\(Web Serial\)$/.test(String(e.summary))));
    // Validation errors (missing leaseId, bad relay/command/codes).
    assert.equal((await call('POST', `${G}/local-sync/relay-event`, { relay: 0, on: true, command: 'M', codes: '0'.repeat(19) })).status, 400);
    assert.equal((await call('POST', `${G}/local-sync/relay-event`, { leaseId: 'abc', relay: 25, on: true, command: 'M', codes: '0'.repeat(19) })).status, 400);
    assert.equal((await call('POST', `${G}/local-sync/relay-event`, { leaseId: 'abc', relay: 0, on: true, command: 'Z', codes: '0'.repeat(19) })).status, 400);
    assert.equal((await call('POST', `${G}/local-sync/relay-event`, { leaseId: 'abc', relay: 0, on: true, command: 'M', codes: '012' })).status, 400);
  }));

test('local-sync security: roles, API keys, step-up, leaseAuth, cross-session ownership, 10-area-code guard, and lease expiry',
  { timeout: 60000 }, () => withServer(async ({ store, call, callWith, createUserAndCall }) => {
    const initialImage = dk.packFullHttpBin(syntheticFiles());
    const added = await call('POST', '/api/gates/local-serial', {
      masterCode: '1234', serialBaud: 19200, gateConfig: {}, initialImageB64: initialImage.toString('base64'),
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
    assert.equal((await viewerCall('POST', `${G}/local-sync/begin`, { what: 'residents' })).status, 403);
    assert.equal((await editorCall('POST', `${G}/local-sync/begin`, { what: 'residents' })).status, 403);

    // API key is refused (webOnly -> 403).
    const keyRes = await call('POST', `${G}/api-keys`, { name: 'ci', role: 'admin' });
    assert.equal(keyRes.status, 201);
    const apiKeyCall = callWith({ Authorization: `Bearer ${String(keyRes.body.key)}` });
    assert.equal((await apiKeyCall('POST', `${G}/local-sync/begin`, { what: 'residents' })).status, 403);

    // Missing step-up on weakadmin (when strong admin required) refuses begin/login/local-serial.
    await dk.setPrefs(store, phone, { requireStrongAdmin: true });
    const { caller: weakAdminCall } = await createUserAndCall('weakadmin', { strong: false });
    await dk.grantAccess(store, phone, 'weakadmin', 'admin', 'admin');
    assert.equal((await weakAdminCall('POST', `${G}/local-sync/begin`, { what: 'residents' })).status, 403);
    assert.equal((await weakAdminCall('POST', `${G}/login/local-serial`, { serialBaud: 9600 })).status, 403);

    // Acquire a lease as admin (strong), then simulate session losing strong/fresh step-up mid-transfer:
    // leaseAuth allows heartbeat & complete to finish while STILL blocking another admin session (403).
    const b1 = await call('POST', `${G}/local-sync/begin`, { what: 'residents' });
    assert.equal(b1.status, 200);
    const leaseId = String(b1.body.leaseId);

    // Cross-session access by another admin is refused (403).
    assert.equal((await admin2Call('POST', `${G}/local-sync/${leaseId}/heartbeat`, { phase: 'reading' })).status, 403);
    assert.equal((await admin2Call('DELETE', `${G}/local-sync/${leaseId}`, null)).status, 403);

    // Clear strong_at on admin's session mid-transfer; leaseAuth still allows heartbeat & complete!
    await dk.run(store, 'UPDATE sessions SET strong_at = NULL WHERE username = $1', ['admin']);
    const hbMid = await call('POST', `${G}/local-sync/${leaseId}/heartbeat`, { phase: 'reading' });
    assert.equal(hbMid.status, 200);
    const compMid = await call('POST', `${G}/local-sync/${leaseId}/complete`, { imageB64: initialImage.toString('base64') });
    assert.equal(compMid.status, 200);

    // Restore strong session for admin and test 10-area-code guard (blocks residents/send, allows transactions).
    await dk.run(store, 'UPDATE sessions SET strong_at = NOW() WHERE username = $1', ['admin']);
    await dk.setPrefs(store, phone, { gateConfig: { areaCodes: '10 Area Codes' } });
    assert.equal((await call('POST', `${G}/local-sync/begin`, { what: 'residents' })).status, 409);
    assert.equal((await call('POST', `${G}/local-sync/begin`, { what: 'send' })).status, 409);
    const txOn10 = await call('POST', `${G}/local-sync/begin`, { what: 'transactions' });
    assert.equal(txOn10.status, 200);
    await call('DELETE', `${G}/local-sync/${String(txOn10.body.leaseId)}`, null);
    await dk.setPrefs(store, phone, { gateConfig: { areaCodes: '255 Area Codes' } });

    // Lease expiry: with short TTL (120 ms), waiting > 150 ms expires the lease lazily on GET /job and frees the gate.
    const expBegin = await call('POST', `${G}/local-sync/begin`, { what: 'residents' });
    assert.equal(expBegin.status, 200);
    const expLease = String(expBegin.body.leaseId);
    await new Promise((r) => setTimeout(r, 180));
    const afterExpiry = await call('GET', `${G}/job`);
    assert.equal(afterExpiry.body.state, 'failed');
    assert.match(String(afterExpiry.body.error), /timed out/i);
    assert.equal((await call('POST', `${G}/local-sync/${expLease}/heartbeat`, { phase: 'reading' })).status, 404);
    const fresh = await call('POST', `${G}/local-sync/begin`, { what: 'residents' });
    assert.equal(fresh.status, 200);
    await call('DELETE', `${G}/local-sync/${String(fresh.body.leaseId)}`, null);
  }, { localSyncLeaseMs: 120 }));

test('Round 1 review fixes: H1 sanitizeClientLine, L3 logLines, M1 relays leaseAuth/no-masterCode, M3 DKS lock isolation & fallback labels, G-B2/L1 10-area-code & rollback',
  { timeout: 60000 }, () => withServer(async ({ store, call, createUserAndCall }) => {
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
    assert.equal(
      sanitizeClientLine('CONFIG AA BB CC DD 01 02'),
      'CONFIG ** ** ** ** 01 02',
    );

    // G-B2: POST /api/gates/local-serial rejects 10-area-code mode with 400.
    const badAdd10 = await call('POST', '/api/gates/local-serial', {
      masterCode: '1234', serialBaud: 19200, gateConfig: { areaCodes: '10 Area Codes' }, initialImageB64: initialB64,
    });
    assert.equal(badAdd10.status, 400);
    assert.match(String(badAdd10.body.error), /255-area-code/);

    // Set up two DKS VoIP gates sharing the SAME DKS account (`shared_dks`) for M3 + M1 + L1 tests.
    await dk.beginAddGate(store, { phoneNumber: '2145550111', masterCode: '1234', dksUser: 'shared_dks', dksPassword: 'pw', connType: 'dks_voip' }, 'admin');
    await dk.confirmGate(store, '2145550111', 'admin');
    await dk.beginAddGate(store, { phoneNumber: '2145550222', masterCode: '1234', dksUser: 'shared_dks', dksPassword: 'pw', connType: 'dks_voip' }, 'admin');
    await dk.confirmGate(store, '2145550222', 'admin');
    // Simulate missing master code on Gate B to verify `what: 'relays'` does not require it.
    await dk.run(store, 'UPDATE managed_gates SET master_code = $1 WHERE phone = $2', [encrypt(store, ''), '2145550222']);
    await dk.setPrefs(store, '2145550111', { gateConfig: { areaCodes: '255 Area Codes' } });
    await dk.setPrefs(store, '2145550222', { gateConfig: { areaCodes: '10 Area Codes' } });

    // L1: POST /login/local-serial rejects 10-area-code gate with 400.
    const badSwitch10 = await call('POST', '/api/gates/2145550222/login/local-serial', {
      masterCode: '1234', serialBaud: 19200, verifiedImageB64: initialB64,
    });
    assert.equal(badSwitch10.status, 400);
    assert.match(String(badSwitch10.body.error), /255-area-code/);

    // M3: Active local-sync lease on Gate A (dks_voip, shared_dks) blocks Gate A (409)
    //     but does NOT block Gate B on the SAME DKS account (`shared_dks`)!
    const aBegin = await call('POST', '/api/gates/2145550111/local-sync/begin', { what: 'residents' });
    assert.equal(aBegin.status, 200);
    const aLease = String(aBegin.body.leaseId);
    // Same gate A is blocked for another local sync or server pull (409).
    assert.equal((await call('POST', '/api/gates/2145550111/local-sync/begin', { what: 'transactions' })).status, 409);
    assert.equal((await call('POST', '/api/gates/2145550111/pull', { what: 'residents' })).status, 409);
    // Gate B (same DKS account `shared_dks`) is NOT blocked!
    const bBegin = await call('POST', '/api/gates/2145550222/local-sync/begin', { what: 'relays' });
    assert.equal(bBegin.status, 200, `expected Gate B on shared DKS account not to be blocked, got ${JSON.stringify(bBegin.body)}`);
    // M1: Gate B has NO masterCode AND is in 10-area-code mode, yet `what: 'relays'` succeeded and returned no masterCode!
    assert.equal(bBegin.body.masterCode, undefined);
    const bExpiresMs = Date.parse(String(bBegin.body.expiresAt)) - Date.now();
    assert.ok(bExpiresMs > 30_000 && bExpiresMs <= 65_000, `expected ~60s relay TTL, got ${bExpiresMs}ms`);
    const bLease = String(bBegin.body.leaseId);

    // M1: Wrong lease `what` (residents lease passed to relay-event -> 409; relays lease passed to /complete -> 409).
    assert.equal((await call('POST', '/api/gates/2145550111/local-sync/relay-event', {
      leaseId: aLease, relay: 0, on: true, command: 'M', codes: '1' + '0'.repeat(18),
    })).status, 409);
    assert.equal((await call('POST', `/api/gates/2145550222/local-sync/${bLease}/complete`, {
      imageB64: initialB64,
    })).status, 409);

    // M1: Cross-session relay-event is blocked (403); session losing strong_at mid-toggle STILL completes via leaseAuth!
    const { caller: admin2Call } = await createUserAndCall('admin2');
    await dk.grantAccess(store, '2145550222', 'admin2', 'admin', 'admin');
    await dk.setPrefs(store, '2145550222', { requireStrongAdmin: true });
    assert.equal((await admin2Call('POST', '/api/gates/2145550222/local-sync/relay-event', {
      leaseId: bLease, relay: 0, on: true, command: 'M', codes: '1' + '0'.repeat(18),
    })).status, 403);
    await dk.run(store, 'UPDATE sessions SET strong_at = NULL WHERE username = $1', ['admin']);
    const bRelOk = await call('POST', '/api/gates/2145550222/local-sync/relay-event', {
      leaseId: bLease, relay: 0, on: true, command: 'M', codes: '1' + '0'.repeat(18),
    });
    assert.equal(bRelOk.status, 200);
    // Restore strong_at for subsequent tests.
    await dk.run(store, 'UPDATE sessions SET strong_at = NOW() WHERE username = $1', ['admin']);
    // M3: Relay history on non-client gate is labeled "(Web Serial on-site fallback)".
    const bHist = await dk.listHistory(store, '2145550222');
    assert.ok(bHist.some((e) => e.action === 'relay' && /\(Web Serial on-site fallback\)$/.test(String(e.summary))));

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
    const aComplete = await call('POST', `/api/gates/2145550111/local-sync/${aLease}/complete`, { imageB64: initialB64 });
    assert.equal(aComplete.status, 200);
    assert.match(String(aComplete.body.summary), /\(Web Serial on-site fallback\)$/);
    const aHist = await dk.listHistory(store, '2145550111');
    assert.ok(aHist.some((e) => e.action === 'pull' && /\(Web Serial on-site fallback\)$/.test(String(e.summary))));

    // L1: Rollback test on POST /login/local-serial when applyResidentsPull throws mid-switch.
    // Trigger an error inside applyResidentsPull by forcing a DB error via a temporary trigger on gate_files,
    // then confirm the gate login was rolled back to connType = 'dks_voip' with original dksUser intact.
    await dk.run(store, `
      CREATE OR REPLACE FUNCTION fail_gate_files_once() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'simulated pull write failure';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_fail_gate_files BEFORE INSERT OR UPDATE ON gate_files
      FOR EACH ROW EXECUTE FUNCTION fail_gate_files_once();
    `);
    try {
      const failedSwitch = await call('POST', '/api/gates/2145550111/login/local-serial', {
        masterCode: '9999', serialBaud: 9600, verifiedImageB64: initialB64,
      });
      assert.equal(failedSwitch.status, 500);
    } finally {
      await dk.run(store, 'DROP TRIGGER IF EXISTS trg_fail_gate_files ON gate_files; DROP FUNCTION IF EXISTS fail_gate_files_once();');
    }
    const rolledBack = await dk.getGate(store, '2145550111');
    assert.equal(rolledBack?.connType, 'dks_voip');
    assert.equal(rolledBack?.dksUser, 'shared_dks');
    assert.equal(rolledBack?.masterCode, '1234');
  }));

test('M2 + shutdown deadlock fix: non-critical leases cancel immediately; critical send lease completes cleanly during stop()',
  { timeout: 60000 }, () => withServer(async ({ app, call }) => {
    const initialImage = dk.packFullHttpBin(syntheticFiles());
    const initialB64 = initialImage.toString('base64');

    // Create two local_serial gates: Gate 1 holds a non-critical `reading` lease; Gate 2 holds a critical `writing` send lease.
    const g1Res = await call('POST', '/api/gates/local-serial', {
      masterCode: '1234', serialBaud: 19200, gateConfig: {}, initialImageB64: initialB64,
    });
    assert.equal(g1Res.status, 201);
    const phone1 = String(g1Res.body.phoneNumber);

    const g2Res = await call('POST', '/api/gates/local-serial', {
      masterCode: '1234', serialBaud: 19200, gateConfig: {}, initialImageB64: initialB64,
    });
    assert.equal(g2Res.status, 201);
    const phone2 = String(g2Res.body.phoneNumber);

    // Stage an edit on Gate 2 so we can begin a `send` lease and advance it to phase 'writing'.
    assert.equal((await call('POST', `/api/gates/${phone2}/residents`, {
      directoryCode: '108', name: 'Drain, T', areaCode: '214', phone: '5550188', entryCode: '7788', securityLevel: 0, hidden: false, cards: [],
    })).status, 201);

    const r1 = await call('POST', `/api/gates/${phone1}/local-sync/begin`, { what: 'residents' });
    assert.equal(r1.status, 200);
    const lease1 = String(r1.body.leaseId);
    assert.equal((await call('POST', `/api/gates/${phone1}/local-sync/${lease1}/heartbeat`, { phase: 'reading' })).status, 200);

    const s2 = await call('POST', `/api/gates/${phone2}/local-sync/begin`, { what: 'send' });
    assert.equal(s2.status, 200);
    const lease2 = String(s2.body.leaseId);
    const sendImg = Buffer.from(String(s2.body.sendImageB64), 'base64');
    assert.equal((await call('POST', `/api/gates/${phone2}/local-sync/${lease2}/heartbeat`, { phase: 'writing' })).status, 200);

    // Start graceful stop() in the background: it cancels Gate 1's non-critical lease immediately,
    // keeps HTTP open for Gate 2's critical writing lease, and refuses new non-allowlisted requests with 503.
    let stopResolved = false;
    const stopPromise = app.stop('test-shutdown').then(() => { stopResolved = true; });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(stopResolved, false, 'stop() should wait for critical writing local-sync lease');

    // Ordinary routes and /local-sync/begin return 503 during shutdown.
    assert.equal((await call('GET', '/api/gates')).status, 503);
    assert.equal((await call('POST', `/api/gates/${phone1}/local-sync/begin`, { what: 'residents' })).status, 503);

    // Non-critical lease1 was cancelled by cancelNonCriticalLocalSyncs(), so its heartbeat returns 404 (NOT 503 — route is allowlisted!).
    assert.equal((await call('POST', `/api/gates/${phone1}/local-sync/${lease1}/heartbeat`, { phase: 'reading' })).status, 404);

    // Critical lease2 heartbeat and completion ARE allowed through while stopping!
    const hb2 = await call('POST', `/api/gates/${phone2}/local-sync/${lease2}/heartbeat`, { phase: 'verifying' });
    assert.equal(hb2.status, 200);
    const comp2 = await call('POST', `/api/gates/${phone2}/local-sync/${lease2}/complete`, {
      sendOutcome: 'sent', firmware: 0x32, verifiedImageB64: sendImg.toString('base64'),
    });
    assert.equal(comp2.status, 200);
    assert.equal(comp2.body.ok, true);

    // Now stop() finishes cleanly without deadlock!
    await stopPromise;
    assert.equal(stopResolved, true);
  }));
