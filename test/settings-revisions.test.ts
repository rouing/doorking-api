/**
 * @module test/settings-revisions
 *
 * Tests opaque keyed revisions on login, prefs, and settings; 409 SETTINGS_CHANGED refusals
 * inside the write lock/transaction with no external contact; 202 full login replies with jobId
 * and unique Job.id on running/terminal/local-sync jobs; and SSE account-key updates never being
 * overwritten by a stale initial subscriber read.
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
import {
  ANSWER_ON_RINGS_OFFSET,
  blankData1812,
  DATA1812_FILE,
  EMAIL_SMTP_PORT_OFFSET,
  encodeMasterCode1812,
  EXPANSION_RELAY_COUNT_OFFSET,
  HANG_UP_OFFSET,
  NUMBER_RINGS_OFFSET,
  RELAY_COUNT,
  RELAY_STRIDE,
  RELAY_TONE_NONE,
  RELAYS_OFFSET,
  STRIKE_TIME_MIN_OFFSET,
  STRIKE_TIME_TRIES_OFFSET,
  SYSTEM_ATT_NUM_OFFSET,
  TALK_TIME_OFFSET,
} from '../src/board-1812.ts';
import { series1812Adapter } from '../src/families/series1812.ts';
import { Application } from '../web/app.ts';
import { createModules } from '../web/modules.ts';
import { gatesRoutes } from '../web/routes/gates.ts';
import { syntheticGate, testConnection } from './helpers/gate-cache-harness.ts';

const TEST_DB = testConnection();
const GATE_PHONE = '5550100';
const GATE_1812_PHONE = '5550112';
const OTHER_PHONE = '5550199';
const ENTRY_ID_A = '100001';
const SIDECAR_TOKEN = 'a'.repeat(64);
const HASH_RE = /^[0-9a-f]{64}$/;

interface CallReply {
  status: number;
  body: Record<string, unknown>;
  raw: string;
}

type Caller = (
  method: string,
  url: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
) => Promise<CallReply>;

interface FakeSoapState {
  url: string;
  calls: string[];
  failCheck: boolean;
  close: () => Promise<void>;
}

async function startFakeSoap(): Promise<FakeSoapState> {
  const state: FakeSoapState = {
    url: '',
    calls: [],
    failCheck: false,
    close: async () => {},
  };
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const xml = Buffer.concat(chunks).toString('utf8');
      const opMatch = /<(CheckLogin|StartSessionSeries30|GetDataFile|EndSession)\b/.exec(xml);
      const op = opMatch?.[1] ?? 'unknown';
      state.calls.push(op);
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
      if (state.failCheck && op === 'StartSessionSeries30') {
        res.end(
          '<?xml version="1.0" encoding="utf-8"?>' +
            '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">' +
            '<soap:Body><StartSessionSeries30Response xmlns="http://tempuri.org/">' +
            '<StartSessionSeries30Result>ERROR: Invalid master code</StartSessionSeries30Result>' +
            '</StartSessionSeries30Response></soap:Body></soap:Envelope>',
        );
        return;
      }
      if (op === 'CheckLogin') {
        res.end(
          '<?xml version="1.0" encoding="utf-8"?>' +
            '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">' +
            '<soap:Body><CheckLoginResponse xmlns="http://tempuri.org/">' +
            '<CheckLoginResult>OK</CheckLoginResult></CheckLoginResponse></soap:Body></soap:Envelope>',
        );
        return;
      }
      res.end(
        '<?xml version="1.0" encoding="utf-8"?>' +
          '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">' +
          '<soap:Body><Error>unexpected op</Error></soap:Body></soap:Envelope>',
      );
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  state.url = `http://127.0.0.1:${addr.port}/ws.asmx`;
  state.close = () =>
    new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())));
  return state;
}

interface FakeSidecarState {
  url: string;
  discoverCalls: number;
  onDiscover: (() => Promise<void>) | null;
  close: () => Promise<void>;
}

async function startFakeSidecar(): Promise<FakeSidecarState> {
  const state: FakeSidecarState = {
    url: '',
    discoverCalls: 0,
    onDiscover: null,
    close: async () => {},
  };
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/internal/v1/discover') {
        state.discoverCalls += 1;
        const reply = () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              systems: [
                {
                  id: ENTRY_ID_A,
                  entrySystemName: 'Main Gate',
                  systemPhone: '555-0100',
                  masterCode: '1234',
                  permission: 'use',
                  status: '',
                  usable: true,
                  unusableReason: null,
                },
              ],
            }),
          );
        };
        if (state.onDiscover) {
          void state.onDiscover().then(reply, reply);
          return;
        }
        reply();
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'NOT_FOUND', message: 'not found' }));
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  state.url = `http://127.0.0.1:${addr.port}`;
  state.close = () =>
    new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())));
  return state;
}

async function startTestServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-settings-revisions-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const soap = await startFakeSoap();
  const sidecar = await startFakeSidecar();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: { publicHost: 'hub.example.com' },
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      dks: { url: soap.url },
      cloudWeb: { sidecarUrl: sidecar.url, sidecarToken: SIDECAR_TOKEN },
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
    password: 'correct horse battery staple',
    email: 'admin@example.org',
    createdBy: 'setup',
    mustChangePassword: false,
  });
  const token = await dk.createSession(store, 'admin', { strong: true });
  const cookie = `sid=${token}`;
  const call: Caller = (method, url, body, extraHeaders = {}) =>
    new Promise((resolve, reject) => {
      const payload = body === undefined || body === null ? null : JSON.stringify(body);
      const headers: Record<string, string | number> = {
        Host: 'hub.example.com',
        Cookie: cookie,
        ...extraHeaders,
      };
      if (method !== 'GET') headers.Origin = 'https://hub.example.com';
      if (payload !== null) {
        Object.assign(headers, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        });
      }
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
  return {
    app,
    store,
    soap,
    sidecar,
    port,
    cookie,
    call,
    close: async () => {
      await app.stop('settings-revisions-test');
      await sidecar.close();
      await soap.close();
      const cleanup = new pg.Pool(TEST_DB);
      try {
        await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await cleanup.end();
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function seedSeries30(store: dk.Store, phone = GATE_PHONE) {
  const syn = syntheticGate();
  await dk.registerGate(
    store,
    {
      phoneNumber: phone,
      masterCode: '1234',
      dksUser: 'DKSUSER',
      dksPassword: 'initial-password',
      systemFamily: 'series30',
      connType: 'dks_cellular',
    },
    'admin',
  );
  await dk.applyPull(
    store,
    phone,
    { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
    syn.areaCodeMode,
    new Date('2026-12-30T00:00:00.000Z'),
  );
  await dk.ensureCache(store, phone);
  return syn;
}

async function seedSeries1812(store: dk.Store, phone = GATE_1812_PHONE) {
  const img = blankData1812();
  img.fill(0, 0x000b, 0x0049);
  img.fill(0, 0x0110, 0x0239);
  img.fill(0, 0x023b, 0x0270);
  img.fill(0, 0x02d1, 0x0321);
  img.fill(0, 0x0321, 0x053d);
  img.fill(0, 0x053d, 0x06c1);
  img.fill(0, 0x178d, 0x17d2);
  encodeMasterCode1812(img, '1234');
  img[TALK_TIME_OFFSET] = 60;
  img[NUMBER_RINGS_OFFSET] = 4;
  img[HANG_UP_OFFSET] = 3;
  img[ANSWER_ON_RINGS_OFFSET] = 2;
  img[SYSTEM_ATT_NUM_OFFSET] = 5;
  img[STRIKE_TIME_TRIES_OFFSET] = 3;
  img[STRIKE_TIME_MIN_OFFSET] = 2;
  img.writeUInt16LE(587, EMAIL_SMTP_PORT_OFFSET);
  img[EXPANSION_RELAY_COUNT_OFFSET] = 2;
  for (let i = 0; i < RELAY_COUNT; i += 1) {
    const off = RELAYS_OFFSET + i * RELAY_STRIDE;
    img[off + 0x0f] = 5;
    img[off + 0x10] = RELAY_TONE_NONE;
    img[off + 0x11] = RELAY_TONE_NONE;
    img[off + 0x12] = RELAY_TONE_NONE;
    img[off + 0x13] = RELAY_TONE_NONE;
  }
  const canonical1812 = series1812Adapter.directory.buildFiles(
    { [DATA1812_FILE]: img },
    null,
    series1812Adapter.directory.decodeWorking({ [DATA1812_FILE]: img }, null),
  )[DATA1812_FILE];
  assert.ok(canonical1812);
  await dk.registerGate(
    store,
    {
      phoneNumber: phone,
      masterCode: '1234',
      dksUser: 'DKSUSER1812',
      dksPassword: 'initial-password',
      systemFamily: 'series1812',
      connType: 'dks_cellular',
    },
    'admin',
  );
  await dk.applyPull(
    store,
    phone,
    { [DATA1812_FILE]: canonical1812 },
    null,
    new Date('2026-12-30T00:00:00.000Z'),
  );
  await dk.ensureCache(store, phone);
  return img;
}

test('prefs and settings (Series 30 + 1812): revision checks, concurrency, and Tracker strike-time revision change', async () => {
  const srv = await startTestServer();
  try {
    await seedSeries30(srv.store);
    await seedSeries1812(srv.store);
    const G30 = `/api/gates/${GATE_PHONE}`;
    const G1812 = `/api/gates/${GATE_1812_PHONE}`;

    // Prefs: missing revision accepted, malformed 400, stale 409 SETTINGS_CHANGED, current 200.
    const prefs0 = await srv.call('GET', `${G30}/prefs`);
    assert.equal(prefs0.status, 200, prefs0.raw);
    const prefRev0 = String(prefs0.body.revision);
    assert.match(prefRev0, HASH_RE);

    const badPrefRev = await srv.call('PUT', `${G30}/prefs`, {
      expectedRevision: 'bad',
      relayLabels: { '0': 'Bad' },
    });
    assert.equal(badPrefRev.status, 400);

    const noRevPref = await srv.call('PUT', `${G30}/prefs`, { relayLabels: { '0': 'Front' } });
    assert.equal(noRevPref.status, 200, noRevPref.raw);
    const prefRev1 = String(noRevPref.body.revision);
    assert.match(prefRev1, HASH_RE);
    assert.notEqual(prefRev1, prefRev0);

    const stalePref = await srv.call('PUT', `${G30}/prefs`, {
      expectedRevision: prefRev0,
      relayLabels: { '0': 'Stale' },
    });
    assert.equal(stalePref.status, 409, stalePref.raw);
    assert.equal(stalePref.body.code, 'SETTINGS_CHANGED');
    assert.equal(
      ((await srv.call('GET', `${G30}/prefs`)).body.relayLabels as Record<string, string>)['0'],
      'Front',
    );

    // Concurrent prefs saves with the same expectedRevision: exactly one wins.
    const [pc1, pc2] = await Promise.all([
      srv.call('PUT', `${G30}/prefs`, { expectedRevision: prefRev1, relayLabels: { '0': 'One' } }),
      srv.call('PUT', `${G30}/prefs`, { expectedRevision: prefRev1, relayLabels: { '0': 'Two' } }),
    ]);
    assert.deepEqual([pc1.status, pc2.status].sort(), [200, 409]);
    const prefLoser = pc1.status === 409 ? pc1 : pc2;
    assert.equal(prefLoser.body.code, 'SETTINGS_CHANGED');
    const prefWinner = pc1.status === 200 ? pc1 : pc2;
    const prefRev2 = String(prefWinner.body.revision);

    // Settings (Series 30): revision, stale refusal, no history entry, concurrent saves.
    const set0 = await srv.call('GET', `${G30}/settings`);
    assert.equal(set0.status, 200, set0.raw);
    const setRev0 = String(set0.body.revision);
    assert.match(setRev0, HASH_RE);

    const okSet = await srv.call('PUT', `${G30}/settings`, {
      expectedRevision: setRev0,
      talkTime: '1:30',
    });
    assert.equal(okSet.status, 200, okSet.raw);
    const setRev1 = String(okSet.body.revision);
    assert.match(setRev1, HASH_RE);
    assert.notEqual(setRev1, setRev0);

    const historyBefore = (await dk.listHistory(srv.store, GATE_PHONE)).length;
    const staleSet = await srv.call('PUT', `${G30}/settings`, {
      expectedRevision: setRev0,
      talkTime: '2:00',
    });
    assert.equal(staleSet.status, 409, staleSet.raw);
    assert.equal(staleSet.body.code, 'SETTINGS_CHANGED');
    assert.equal((await dk.listHistory(srv.store, GATE_PHONE)).length, historyBefore);

    // Missing expectedRevision still accepted on PUT /settings.
    const noRevSet = await srv.call('PUT', `${G30}/settings`, { talkTime: '1:45' });
    assert.equal(noRevSet.status, 200, noRevSet.raw);
    const setRev2 = String(noRevSet.body.revision);
    assert.notEqual(setRev2, setRev1);

    // Concurrent settings saves with the same expectedRevision: exactly one wins.
    const [sc1, sc2] = await Promise.all([
      srv.call('PUT', `${G30}/settings`, { expectedRevision: setRev2, talkTime: '2:15' }),
      srv.call('PUT', `${G30}/settings`, { expectedRevision: setRev2, talkTime: '2:30' }),
    ]);
    assert.deepEqual([sc1.status, sc2.status].sort(), [200, 409]);
    assert.equal((sc1.status === 409 ? sc1 : sc2).body.code, 'SETTINGS_CHANGED');
    const setRev3 = String((sc1.status === 200 ? sc1 : sc2).body.revision);

    // Resident edit in names.bin must NOT change Series 30 settings revision.
    const resEdit30 = await srv.call('PUT', `${G30}/residents/101`, { name: 'Settings Unchanged' });
    assert.equal(resEdit30.status, 200, resEdit30.raw);
    assert.equal((await srv.call('GET', `${G30}/settings`)).body.revision, setRev3);

    // Turning on Tracker writes strike times into names.bin, so settings revision must change.
    const setRelay = await srv.call('PUT', `${G30}/settings`, {
      expectedRevision: setRev3,
      relay1Time: '7',
    });
    assert.equal(setRelay.status, 200, setRelay.raw);
    const setRevBeforeTracker = String(setRelay.body.revision);
    const trackerOn = await srv.call('PUT', `${G30}/prefs`, {
      expectedRevision: prefRev2,
      tracker: { enabled: true, tracker1: true },
    });
    assert.equal(trackerOn.status, 200, trackerOn.raw);
    const setAfterTracker = await srv.call('GET', `${G30}/settings`);
    assert.notEqual(setAfterTracker.body.revision, setRevBeforeTracker);

    // The relay list comes with the revision: a page opened with Tracker 1 on cannot save after it is off.
    assert.deepEqual(setAfterTracker.body.openableRelays, [0, 2, 11, 12, 13, 14, 15, 16, 17, 18]);
    const trackerOff = await srv.call('PUT', `${G30}/prefs`, { tracker: { enabled: false } });
    assert.equal(trackerOff.status, 200, trackerOff.raw);
    const setTrackerOff = await srv.call('GET', `${G30}/settings`);
    assert.deepEqual(setTrackerOff.body.openableRelays, [0, 1, 2]);
    assert.notEqual(setTrackerOff.body.revision, setAfterTracker.body.revision);
    const staleRelays = await srv.call('PUT', `${G30}/settings`, {
      expectedRevision: setAfterTracker.body.revision,
      holdOpenRelay11: '10000000',
    });
    assert.equal(staleRelays.status, 409, staleRelays.raw);
    assert.equal(staleRelays.body.code, 'SETTINGS_CHANGED');

    // Series 1812 settings: revision, resident edit leaves it unchanged, current accepted, stale refused.
    const s1812 = await srv.call('GET', `${G1812}/settings`);
    assert.equal(s1812.status, 200, s1812.raw);
    const rev1812_0 = String(s1812.body.revision);
    assert.match(rev1812_0, HASH_RE);
    const resAdd1812 = await srv.call('POST', `${G1812}/residents`, {
      name: 'Unrelated 1812',
      devType: 'card',
      deviceNumber: '42001',
      relayMode: 'momentary',
    });
    assert.equal(resAdd1812.status, 201, resAdd1812.raw);
    assert.equal((await srv.call('GET', `${G1812}/settings`)).body.revision, rev1812_0);
    const ok1812 = await srv.call('PUT', `${G1812}/settings`, {
      expectedRevision: rev1812_0,
      numberRings: '3',
    });
    assert.equal(ok1812.status, 200, ok1812.raw);
    const rev1812_1 = String(ok1812.body.revision);
    assert.notEqual(rev1812_1, rev1812_0);
    const stale1812 = await srv.call('PUT', `${G1812}/settings`, {
      expectedRevision: rev1812_0,
      numberRings: '4',
    });
    assert.equal(stale1812.status, 409, stale1812.raw);
    assert.equal(stale1812.body.code, 'SETTINGS_CHANGED');

    // Same-length Series 1812 secret saves (password and dslPassword) MUST change revision
    // while GET /settings keeps them masked; stale saves get 409 SETTINGS_CHANGED.
    const pw1 = await srv.call('PUT', `${G1812}/settings`, {
      expectedRevision: rev1812_1,
      password: 'pass1',
    });
    assert.equal(pw1.status, 200, pw1.raw);
    const pwRev1 = String(pw1.body.revision);
    assert.notEqual(pwRev1, rev1812_1);

    const pw2 = await srv.call('PUT', `${G1812}/settings`, {
      expectedRevision: pwRev1,
      password: 'pass2',
    });
    assert.equal(pw2.status, 200, pw2.raw);
    const pwRev2 = String(pw2.body.revision);
    assert.notEqual(pwRev2, pwRev1);
    const pwGet = await srv.call('GET', `${G1812}/settings`);
    assert.equal(pwGet.body.revision, pwRev2);
    assert.equal(pwGet.raw.includes('pass2'), false, 'GET /settings must mask 1812 password');

    const pwStale = await srv.call('PUT', `${G1812}/settings`, {
      expectedRevision: pwRev1,
      password: 'pass3',
    });
    assert.equal(pwStale.status, 409, pwStale.raw);
    assert.equal(pwStale.body.code, 'SETTINGS_CHANGED');

    const dsl1 = await srv.call('PUT', `${G1812}/settings`, {
      expectedRevision: pwRev2,
      dslPassword: 'abcd',
    });
    assert.equal(dsl1.status, 200, dsl1.raw);
    const dslRev1 = String(dsl1.body.revision);
    assert.notEqual(dslRev1, pwRev2);

    const dsl2 = await srv.call('PUT', `${G1812}/settings`, {
      expectedRevision: dslRev1,
      dslPassword: 'wxyz',
    });
    assert.equal(dsl2.status, 200, dsl2.raw);
    const dslRev2 = String(dsl2.body.revision);
    assert.notEqual(dslRev2, dslRev1);
    const dslGet = await srv.call('GET', `${G1812}/settings`);
    assert.equal(dslGet.body.revision, dslRev2);
    assert.equal(dslGet.raw.includes('wxyz'), false, 'GET /settings must mask 1812 dslPassword');

    const dslStale = await srv.call('PUT', `${G1812}/settings`, {
      expectedRevision: dslRev1,
      dslPassword: 'mnop',
    });
    assert.equal(dslStale.status, 409, dslStale.raw);
    assert.equal(dslStale.body.code, 'SETTINGS_CHANGED');

    // Verify stored raw secrets are the winning ones (pass2, wxyz), not the stale ones.
    const raw1812 = await dk.readCacheFile(srv.store, GATE_1812_PHONE, DATA1812_FILE);
    const decoded1812 = new Map(
      dk
        .getFamilyAdapter('series1812')
        .settings.decodeSettings({ [DATA1812_FILE]: raw1812.data })
        .map((field) => [field.key, field.value]),
    );
    assert.equal(decoded1812.get('password'), 'pass2');
    assert.equal(decoded1812.get('dslPassword'), 'wxyz');
  } finally {
    await srv.close();
  }
});

test('login: all write branches, secret sensitivity, no external contact on stale, local-serial, and fast-failing check jobId', async () => {
  const srv = await startTestServer();
  try {
    const syn = await seedSeries30(srv.store);
    const G = `/api/gates/${GATE_PHONE}`;

    // Idle job has no id.
    const idleJob = await srv.call('GET', `${G}/job`);
    assert.equal(idleJob.status, 200);
    assert.equal(idleJob.body.state, 'idle');
    assert.equal('id' in idleJob.body, false, 'idle job must omit id');

    const login0 = await srv.call('GET', `${G}/login`);
    assert.equal(login0.status, 200, login0.raw);
    const rev0 = String(login0.body.revision);
    assert.match(rev0, HASH_RE);
    assert.equal(login0.raw.includes('initial-password'), false);
    assert.equal(login0.raw.includes('1234'), false);

    // Pull and board_info updates must NOT change login revision.
    await dk.setGateBoardInfo(srv.store, GATE_PHONE, {
      boardId: 1971,
      fwRev: 0x20,
      compatSuffix: 'A',
    });
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
      syn.areaCodeMode,
      new Date('2026-12-31T00:00:00.000Z'),
    );
    const loginAfterPull = await srv.call('GET', `${G}/login`);
    assert.equal(loginAfterPull.body.revision, rev0);

    // Password change changes login revision and does not reveal secret.
    srv.soap.calls.length = 0;
    const pwSave = await srv.call('PUT', `${G}/login`, {
      expectedRevision: rev0,
      dksPassword: 'new-secret-password',
    });
    assert.equal(pwSave.status, 200, pwSave.raw);
    const rev1 = String(pwSave.body.revision);
    assert.notEqual(rev1, rev0);
    assert.equal(pwSave.raw.includes('new-secret-password'), false);

    // Stale expectedRevision refuses every PUT /login branch with NO external contact and NO saved profile/job.
    srv.soap.calls.length = 0;
    srv.sidecar.discoverCalls = 0;
    const staleBranches: Array<{ name: string; body: Record<string, unknown> }> = [
      { name: 'unchanged+profile', body: { expectedRevision: rev0, boardModel: '1835' } },
      { name: 'dksLogin', body: { expectedRevision: rev0, dksPassword: 'should-not-save' } },
      {
        name: 'overlay',
        body: { expectedRevision: rev0, dkCloudEnabled: true, dkCloudEntrySystemId: ENTRY_ID_A },
      },
      { name: 'local', body: { expectedRevision: rev0, connType: 'local_serial' } },
      {
        name: 'check',
        body: { expectedRevision: rev0, boardModel: '1835', masterCode: '5678' },
      },
    ];
    for (const branch of staleBranches) {
      const res = await srv.call('PUT', `${G}/login`, branch.body);
      assert.equal(res.status, 409, `${branch.name}: ${res.raw}`);
      assert.equal(res.body.code, 'SETTINGS_CHANGED', branch.name);
    }
    assert.equal(srv.soap.calls.length, 0, 'stale PUT /login must not contact SOAP');
    assert.equal(srv.sidecar.discoverCalls, 0, 'stale PUT /login must not contact sidecar');
    const afterStale = await srv.call('GET', `${G}/login`);
    assert.equal(afterStale.body.revision, rev1);
    assert.equal(afterStale.body.boardModel, null);
    assert.equal(afterStale.body.dkCloudEnabled, false);
    assert.equal(afterStale.body.connType, 'dks_cellular');

    // Concurrent PUT /login saves with the same expectedRevision: exactly one wins.
    const [lc1, lc2] = await Promise.all([
      srv.call('PUT', `${G}/login`, { expectedRevision: rev1, boardModel: '1835' }),
      srv.call('PUT', `${G}/login`, { expectedRevision: rev1, boardModel: '1838' }),
    ]);
    assert.deepEqual([lc1.status, lc2.status].sort(), [200, 409]);
    const loginLoser = lc1.status === 409 ? lc1 : lc2;
    assert.ok(
      loginLoser.body.code === 'SETTINGS_CHANGED' ||
        /live relay check|already running/i.test(String(loginLoser.body.error)),
      loginLoser.raw,
    );
    const rev2 = String((lc1.status === 200 ? lc1 : lc2).body.revision);
    assert.notEqual(rev2, rev1);

    // Locked in-tx check catches a revision change that commits AFTER the early check (during sidecar verify).
    const atDiscover = Promise.withResolvers<void>();
    const releaseDiscover = Promise.withResolvers<void>();
    srv.sidecar.onDiscover = async () => {
      atDiscover.resolve();
      await releaseDiscover.promise;
    };
    const racingOverlay = srv.call('PUT', `${G}/login`, {
      expectedRevision: rev2,
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    let rev2b = '';
    try {
      await Promise.race([
        atDiscover.promise,
        racingOverlay.then((early) => {
          throw new Error(`racingOverlay returned before discover: ${early.status} ${early.raw}`);
        }),
      ]);
      const midRaceSave = await srv.call('PUT', `${G}/login`, {
        expectedRevision: rev2,
        boardRevision: 'Y',
      });
      assert.equal(midRaceSave.status, 200, midRaceSave.raw);
      rev2b = String(midRaceSave.body.revision);
      assert.notEqual(rev2b, rev2);
    } finally {
      releaseDiscover.resolve();
      srv.sidecar.onDiscover = null;
    }
    const racingResult = await racingOverlay;
    assert.equal(racingResult.status, 409, racingResult.raw);
    assert.equal(racingResult.body.code, 'SETTINGS_CHANGED');
    const afterRace = await srv.call('GET', `${G}/login`);
    assert.equal(afterRace.body.dkCloudEnabled, false);
    assert.equal(afterRace.body.boardRevision, 'Y');

    // Fast-failing 202 check returns full GateLoginInfo after profile commit + checking: true + jobId;
    // the finished failed job is still findable by that exact id.
    srv.soap.failCheck = true;
    const checkRes = await srv.call('PUT', `${G}/login`, {
      expectedRevision: rev2b,
      boardRevision: 'Z',
      masterCode: '5678',
    });
    assert.equal(checkRes.status, 202, checkRes.raw);
    assert.equal(checkRes.body.checking, true);
    assert.equal(checkRes.body.boardRevision, 'Z');
    const jobId = String(checkRes.body.jobId);
    assert.ok(jobId.length > 0);
    const rev3 = String(checkRes.body.revision);
    assert.match(rev3, HASH_RE);
    assert.notEqual(rev3, rev2b);

    // Poll until terminal (fails quickly in fake SOAP) and confirm id matches jobId.
    let terminalJob: Record<string, unknown> = {};
    for (let i = 0; i < 100; i += 1) {
      const jr = await srv.call('GET', `${G}/job`);
      terminalJob = jr.body;
      if (terminalJob.state !== 'running') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(terminalJob.state, 'failed');
    assert.equal(terminalJob.id, jobId);

    // Overlay save with current expectedRevision succeeds and returns new revision.
    const ovOk = await srv.call('PUT', `${G}/login`, {
      expectedRevision: rev3,
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    assert.equal(ovOk.status, 200, ovOk.raw);
    assert.equal(ovOk.body.dkCloudEnabled, true);
    const rev4 = String(ovOk.body.revision);
    assert.notEqual(rev4, rev3);

    // Local branch save with current expectedRevision succeeds.
    const localOk = await srv.call('PUT', `${G}/login`, {
      expectedRevision: rev4,
      connType: 'local_serial',
    });
    assert.equal(localOk.status, 200, localOk.raw);
    assert.equal(localOk.body.connType, 'local_serial');
    const rev5 = String(localOk.body.revision);
    assert.notEqual(rev5, rev4);

    // POST /login/local-serial stale revision refused with 409 SETTINGS_CHANGED.
    const staleLocalSerial = await srv.call('POST', `${G}/login/local-serial`, {
      expectedRevision: rev4,
      serialBaud: 9600,
    });
    assert.equal(staleLocalSerial.status, 409, staleLocalSerial.raw);
    assert.equal(staleLocalSerial.body.code, 'SETTINGS_CHANGED');

    // Local-sync job carries its own unique id without exposing the secret leaseId.
    const leaseRes = await srv.call('POST', `${G}/local-sync/begin`, { what: 'residents' });
    assert.equal(leaseRes.status, 200, leaseRes.raw);
    const leaseId = String(leaseRes.body.leaseId);
    const localJob = await srv.call('GET', `${G}/job`);
    assert.equal(localJob.body.state, 'running');
    assert.equal(typeof localJob.body.id, 'string');
    assert.ok(String(localJob.body.id).length > 0);
    assert.notEqual(localJob.body.id, leaseId);
    await srv.call('DELETE', `${G}/local-sync/${leaseId}`);

    // POST /login/local-serial masterCode change updates revision and never exposes masterCode.
    const fullImg = dk.packFullHttpBin({
      'names.bin': syn.names,
      'phone.bin': syn.phone,
      'cards.bin': syn.cards,
    });
    const okLocalSerial = await srv.call('POST', `${G}/login/local-serial`, {
      expectedRevision: rev5,
      masterCode: '4321',
      serialBaud: 9600,
      verifiedImageB64: fullImg.toString('base64'),
    });
    assert.equal(okLocalSerial.status, 200, okLocalSerial.raw);
    const rev6 = String(okLocalSerial.body.revision);
    assert.notEqual(rev6, rev5);
    assert.equal(okLocalSerial.raw.includes('4321'), false);
  } finally {
    await srv.close();
  }
});

test('setSubscriberAccount does not overwrite a newer setGateAccount on GET /events', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-events-account-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const soap = await startFakeSoap();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: { publicHost: 'hub.example.com' },
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      dks: { url: soap.url },
    }),
    { mode: 0o600 },
  );
  const store = await dk.openStore({
    connection: TEST_DB,
    keyFile: path.join(dir, 'key'),
    schema,
  });
  try {
    await dk.createUser(store, {
      username: 'admin',
      password: 'correct horse battery staple',
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await seedSeries30(store);
    const before = await dk.getGate(store, GATE_PHONE);
    assert.ok(before);
    const config = dk.loadConfig({ file, env: {}, args: [] });
    const modules = createModules(
      { config, store, cameras: dk.createCameraRunner({}), mailer: null },
      () => 0,
    );
    const routes = gatesRoutes(modules);
    const getEvents = routes.find(
      (rt) => rt.method === 'GET' && rt.pattern === '/api/gates/:phone/events',
    );
    assert.ok(getEvents);
    const oldAccount = dk.lockKeyOf(before);
    const updated = await dk.updateGateLogin(
      store,
      GATE_PHONE,
      { dksUser: 'NEWUSER' },
      { actor: 'admin' },
    );
    const newAccount = dk.lockKeyOf(updated);
    assert.notEqual(newAccount, oldAccount);

    const received: string[] = [];
    const unsub = modules.context.gateEvents.subscribe(
      GATE_PHONE,
      (ev) => {
        if (ev.type === 'relay') received.push(ev.reason);
      },
      { account: oldAccount, user: 'admin' },
    );
    try {
      // Simulate emitGateChanged running before GET /events resumes setSubscriberAccount.
      await modules.context.emitGateChanged(GATE_PHONE, updated);
      modules.context.gateEvents.setSubscriberAccount(unsub, oldAccount);
      modules.context.gateEvents.emitForAccount(oldAccount, OTHER_PHONE, {
        type: 'relay',
        reason: 'stale-old',
      });
      modules.context.gateEvents.emitForAccount(newAccount, OTHER_PHONE, {
        type: 'relay',
        reason: 'current-new',
      });
      assert.deepEqual(received, ['current-new']);
    } finally {
      unsub();
      modules.context.gateEvents.closeAll();
      await dk.closeStore(store);
    }
  } finally {
    await soap.close();
    const cleanup = new pg.Pool(TEST_DB);
    try {
      await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await cleanup.end();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
