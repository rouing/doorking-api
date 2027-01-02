/**
 * @module test/dk-cloud-setup
 *
 * Integration tests for DK Cloud Wave 3 setup routes against a fake local HTTP sidecar and fake
 * DKS SOAP CheckLogin endpoint. Each rule has its own named test: capabilities, connection identity,
 * Add/Edit Gate login branches, duplicate ID privacy (`409` without naming the other gate),
 * offline disable, split discovery routes per role with and without step-up, resident-only users,
 * admin-only web-only portal snapshot list/detail/restore (including codec semantics and active
 * send refusal), and HTTP-level guards (`local-sync` send refusal, `displayLine1..8` lock,
 * `PUT /dir-digits` refusal).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import pg from 'pg';
import * as dk from '../index.ts';
import { must } from './helpers/assert.ts';
import {
  beginApplying,
  createPreflightOperation,
  markTransmitPending,
  markTransmitUnknown,
  markTransmitting,
} from '../src/cloud-operations.ts';
import type { DiscoverEntrySystem, PortalCard, PortalContent } from '../src/cloud-wire.ts';
import { namesLayout } from '../src/board-files.ts';
import type { BoardBuffers } from '../src/residents-edit.ts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Application } from '../web/app.ts';
import type { Session } from '../web/context.ts';
import { createModules } from '../web/modules.ts';
import { connectionsRoutes } from '../web/routes/connections.ts';
import { gatesRoutes } from '../web/routes/gates.ts';
import { createJobs } from '../web/jobs.ts';
import { createConsoleAuth } from '../web/bridges/console-auth.ts';
import { createBridgeState } from '../web/bridges/state.ts';
import { bridgesRoutes } from '../web/routes/bridges.ts';
import { DkCloudOperationError, type GateTransport } from '../src/transports/index.ts';
import { prepareSend } from '../src/gate-cache.ts';
import { computeSendDiffHash, normalizeSessionConfig } from '../web/jobs/helpers.ts';
import {
  applyBoardSettings,
  buffersToFiles,
  makeLivePortal,
  makePortalResident,
  makePortalVendor,
  writeRawCard,
  writeRawSettingBytes,
  writeResidentEntry,
  writeUnassignedCard,
} from './helpers/cloud-fixtures.ts';
import { syntheticGate } from './helpers/gate-cache-harness.ts';
import { assertStillWaiting, watchPhoneQueueWait } from './helpers/hold-query.ts';
import { loadHttpContract } from './helpers/sidecar-contract.ts';

const SIDECAR_TOKEN = 'a'.repeat(64);
const GATE_PHONE = '5550100';
const OTHER_PHONE = '5550101';
const SIBLING_PHONE = '5550102';
const ENTRY_ID_A = '10001';
const ENTRY_ID_B = '10002';
const ENTRY_ID_SIBLING = '10003';

const portalCard = (device: string, notes: string | null = ''): PortalCard => ({ device, notes });

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as { database?: Record<string, unknown> };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-cloud-setup-db-'));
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

function makePortalContentFixture(overrides?: Partial<PortalContent>): PortalContent {
  return makeLivePortal({
    areaCodesLabel: '10 Area Codes',
    overrides: {
      residents: [
        makePortalResident({
          id: 'r1',
          name: 'ALICE SYNTHETIC',
          areaCode: '555',
          phone: '555-0100',
          directoryCode: '001',
          entryCode: '1234',
          securityLevel: '00',
          device: '00123',
          notes: 'private portal note',
          cards: [portalCard('00123')],
        }),
      ],
      ...overrides,
    },
  });
}

interface FakeSidecarState {
  systems: DiscoverEntrySystem[];
  discoverCalls: number;
  onDiscover: (() => Promise<void>) | null;
  /** Answers discovery with this refusal instead of the systems. */
  discoverRefusal: { status: number; code: string } | null;
  url: string;
  close: () => Promise<void>;
}

const CONTRACT_DISCOVER_SYSTEM: DiscoverEntrySystem = (() => {
  const entry = loadHttpContract().find(
    (e) => e.method === 'POST' && e.path === '/internal/v1/discover' && e.status === 200,
  );
  const body = entry?.responseBody as { systems?: DiscoverEntrySystem[] } | undefined;
  const sys = body?.systems?.[0];
  if (!sys) throw new Error('http-contract.json missing 200 discover system fixture');
  return sys;
})();

const DEFAULT_SYSTEMS: DiscoverEntrySystem[] = [
  {
    ...CONTRACT_DISCOVER_SYSTEM,
    id: ENTRY_ID_A,
    entrySystemName: 'Main Gate',
    systemPhone: '555-0100',
    masterCode: '1234',
  },
  {
    ...CONTRACT_DISCOVER_SYSTEM,
    id: ENTRY_ID_B,
    entrySystemName: 'Backup Gate',
    systemPhone: '555-0100',
    masterCode: '1234',
  },
  {
    ...CONTRACT_DISCOVER_SYSTEM,
    id: ENTRY_ID_SIBLING,
    entrySystemName: 'Sibling Gate',
    systemPhone: SIBLING_PHONE,
    masterCode: '9999',
  },
];

async function startFakeSidecar(initialSystems: DiscoverEntrySystem[]): Promise<FakeSidecarState> {
  const state: FakeSidecarState = {
    systems: initialSystems,
    discoverCalls: 0,
    onDiscover: null,
    discoverRefusal: null,
    url: '',
    close: async () => {},
  };
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            uptimeMs: 100,
            activeSessions: 0,
            maxSessions: 8,
            browserConnected: true,
          }),
        );
        return;
      }
      if (req.headers['x-internal-token'] !== SIDECAR_TOKEN) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'UNAUTHORIZED', message: 'bad token' }));
        return;
      }
      if (req.method === 'POST' && req.url === '/internal/v1/discover') {
        state.discoverCalls += 1;
        const respond = () => {
          if (state.discoverRefusal) {
            const { status, code } = state.discoverRefusal;
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code, message: 'refused' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ systems: state.systems }));
        };
        if (state.onDiscover) {
          void state.onDiscover().then(respond, () => {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 'INTERNAL', message: 'hook failed' }));
          });
          return;
        }
        respond();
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

async function startFakeSoap(): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
      res.end(
        '<?xml version="1.0" encoding="utf-8"?>' +
          '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">' +
          '<soap:Body><CheckLoginResponse xmlns="http://tempuri.org/">' +
          '<CheckLoginResult>OK</CheckLoginResult></CheckLoginResponse></soap:Body></soap:Envelope>',
      );
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    url: `http://127.0.0.1:${addr.port}/ws.asmx`,
    close: () =>
      new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve()))),
  };
}

type Caller = (
  method: string,
  url: string,
  body?: unknown,
  headers?: Record<string, string>,
) => Promise<{ status: number; body: Record<string, unknown>; raw: string }>;

interface ServerHandle {
  store: dk.Store;
  sidecar: FakeSidecarState | null;
  port: number;
  adminCookie: string;
  call: Caller;
  callWith: (headers: Record<string, string>) => Caller;
  createUserAndCall: (
    username: string,
    uOpts?: { strong?: boolean },
  ) => Promise<{ caller: Caller; token: string }>;
  close: () => Promise<void>;
}

async function startCloudServer(opts: { cloudWebEnabled: boolean }): Promise<ServerHandle> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-cloud-setup-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const soap = await startFakeSoap();
  const sidecar = opts.cloudWebEnabled ? await startFakeSidecar([...DEFAULT_SYSTEMS]) : null;
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: { publicHost: 'hub.example.com' },
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      dks: { url: soap.url },
      ...(sidecar && {
        cloudWeb: {
          sidecarUrl: sidecar.url,
          sidecarToken: SIDECAR_TOKEN,
        },
      }),
    }),
    { mode: 0o600 },
  );
  const app = new Application({
    config: dk.loadConfig({ file, env: {}, args: ['--port', '0'] }),
    cameras: dk.createCameraRunner({}),
    mailer: null,
    storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
  });
  try {
    await app.start();
  } catch (err) {
    if (sidecar) await sidecar.close();
    await soap.close();
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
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
  const close = async () => {
    await app.stop('test');
    if (sidecar) await sidecar.close();
    await soap.close();
    const cleanup = new pg.Pool(TEST_DB);
    try {
      await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await cleanup.end();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return {
    store,
    sidecar,
    port,
    adminCookie: `sid=${adminToken}`,
    call,
    callWith,
    createUserAndCall,
    close,
  };
}

async function seedEditableGate(
  store: dk.Store,
  phone: string,
  opts?: { dkCloudEntrySystemId?: string; nonMemPlus?: boolean },
) {
  const syn = syntheticGate();
  if (opts?.nonMemPlus) {
    // 0xFB = 0x00 marks a board without MemPLUS (blank access byte = 0xFF, blankLevel = '0').
    syn.names[0xfb] = 0x00;
  }
  await dk.registerGate(
    store,
    {
      phoneNumber: phone,
      masterCode: '1234',
      dksUser: 'DKSUSER',
      dksPassword: 'secret-password',
      systemFamily: 'series30',
      connType: 'dks_cellular',
      ...(opts?.dkCloudEntrySystemId && {
        dkCloudEnabled: true,
        dkCloudEntrySystemId: opts.dkCloudEntrySystemId,
      }),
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
  return syn;
}

async function seedSnapshot(
  store: dk.Store,
  phone: string,
  entrySystemId: string,
  files: { names: Buffer; phone: Buffer; cards: Buffer; areaCodeMode: dk.AreaCodeMode | null },
  projection: PortalContent,
  opts?: { status?: 'applying' | 'partial_apply' },
): Promise<{ opId: string; snapshotId: string }> {
  await dk.run(
    store,
    `UPDATE managed_gates SET dk_cloud_enabled = TRUE, dk_cloud_entry_system_id = $2 WHERE phone = $1`,
    [phone, entrySystemId],
  );
  const opId = crypto.randomUUID();
  await createPreflightOperation(store, {
    operationId: opId,
    phone,
    accountLockKey: 'dks:dksuser',
    entrySystemId,
    accountFenceUntil: new Date(Date.now() + 60_000),
    actor: 'admin',
    jobOrigin: 'manual',
  });
  const { snapshot } = await beginApplying(store, {
    operationId: opId,
    transferMode: 'full',
    accountFenceUntil: new Date(Date.now() + 60_000),
    preparedAt: new Date(),
    actor: 'admin',
    jobOrigin: 'manual',
    baseMode: files.areaCodeMode,
    workingMode: files.areaCodeMode,
    nonBinaryIntent: null,
    stepPlan: [],
    baseFiles: { 'names.bin': files.names, 'phone.bin': files.phone, 'cards.bin': files.cards },
    workingFiles: { 'names.bin': files.names, 'phone.bin': files.phone, 'cards.bin': files.cards },
    snapshot: { reason: 'pre_apply', projection },
  });
  if (opts?.status === 'partial_apply') {
    await dk.run(
      store,
      `UPDATE gate_cloud_operations SET status = 'partial_apply' WHERE operation_id = $1`,
      [opId],
    );
  }
  return { opId, snapshotId: snapshot.id };
}

describe('DK Cloud setup routes (sidecar enabled)', { timeout: 60000 }, () => {
  let srv: ServerHandle;
  let readonlyCall: Caller;
  let editorCall: Caller;
  let weakAdminCall: Caller;
  let residentCall: Caller;
  let staffCall: Caller;
  let apiKeyCall: Caller;
  let sidecar: FakeSidecarState;

  before(async () => {
    srv = await startCloudServer({ cloudWebEnabled: true });
    assert.ok(srv.sidecar);
    sidecar = srv.sidecar;
    const ro = await srv.createUserAndCall('viewer');
    const ed = await srv.createUserAndCall('editor');
    const wa = await srv.createUserAndCall('weakadmin', { strong: false });
    const res = await srv.createUserAndCall('resuser');
    const st = await srv.createUserAndCall('staffuser');
    readonlyCall = ro.caller;
    editorCall = ed.caller;
    weakAdminCall = wa.caller;
    residentCall = res.caller;
    staffCall = st.caller;
  });

  after(async () => {
    await srv.close();
  });

  beforeEach(async () => {
    sidecar.systems = [...DEFAULT_SYSTEMS];
    sidecar.discoverCalls = 0;
    sidecar.onDiscover = null;
    sidecar.discoverRefusal = null;
    await dk.run(srv.store, 'DELETE FROM managed_gates', []);
    await seedEditableGate(srv.store, GATE_PHONE);
    await dk.grantAccess(srv.store, GATE_PHONE, 'viewer', 'readonly', 'admin');
    await dk.grantAccess(srv.store, GATE_PHONE, 'editor', 'editor', 'admin');
    await dk.grantAccess(srv.store, GATE_PHONE, 'weakadmin', 'admin', 'admin');
    await dk.grantAccess(srv.store, GATE_PHONE, 'staffuser', 'readonly', 'admin');
    await dk.run(
      srv.store,
      `INSERT INTO gate_access (phone, username, role, granted_by, granted_at) VALUES ($1, 'resuser', 'resident', 'admin', now())`,
      [GATE_PHONE],
    );
    const createdKey = await dk.createApiKey(
      srv.store,
      GATE_PHONE,
      { name: 'test-key', role: 'admin' },
      'admin',
    );
    apiKeyCall = srv.callWith({ Authorization: `Bearer ${createdKey.key}` });
  });

  test('GET /api/gate-capabilities with dkCloudEnabled=true disables dir digits and local serial send', async () => {
    const res = await srv.call(
      'GET',
      '/api/gate-capabilities?systemFamily=series30&connType=dks_cellular&dkCloudEnabled=true',
    );
    assert.equal(res.status, 200);
    const caps = res.body.capabilities as Record<string, unknown>;
    assert.equal(caps.supportsDkCloud, true);
    assert.equal(caps.supportsDirDigits, false);
    assert.equal(caps.supportsLocalSerialSend, false);
  });

  test('POST /api/gates/dk-cloud/discover allows staff, rejects resident-only and API key, enforces closed schema, and never echoes masterCode', async () => {
    const body = { dksUser: 'u', dksPassword: 'p' };
    assert.equal((await residentCall('POST', '/api/gates/dk-cloud/discover', body)).status, 403);
    assert.equal((await apiKeyCall('POST', '/api/gates/dk-cloud/discover', body)).status, 403);
    assert.equal(
      (await staffCall('POST', '/api/gates/dk-cloud/discover', { ...body, extra: true })).status,
      400,
    );
    const ok = await staffCall('POST', '/api/gates/dk-cloud/discover', {
      ...body,
      phoneNumber: GATE_PHONE,
      masterCode: '1234',
    });
    assert.equal(ok.status, 200);
    assert.ok(!ok.raw.includes('masterCode'));
    const systems = ok.body.systems as Array<Record<string, unknown>>;
    assert.equal(systems.length, 3);
    assert.equal(systems.find((s) => s.id === ENTRY_ID_A)?.matched, true);
    assert.equal(systems.find((s) => s.id === ENTRY_ID_SIBLING)?.matched, false);
  });

  test('POST /api/gates/:phone/dk-cloud/discover enforces admin role, step-up, closed schema, sibling filtering, and no masterCode echo', async () => {
    assert.equal(
      (await residentCall('POST', `/api/gates/${GATE_PHONE}/dk-cloud/discover`, {})).status,
      403,
    );
    assert.equal(
      (await readonlyCall('POST', `/api/gates/${GATE_PHONE}/dk-cloud/discover`, {})).status,
      403,
    );
    assert.equal(
      (await editorCall('POST', `/api/gates/${GATE_PHONE}/dk-cloud/discover`, {})).status,
      403,
    );
    assert.equal(
      (await apiKeyCall('POST', `/api/gates/${GATE_PHONE}/dk-cloud/discover`, {})).status,
      403,
    );
    assert.equal(
      (await weakAdminCall('POST', `/api/gates/${GATE_PHONE}/dk-cloud/discover`, {})).status,
      403,
    );
    assert.equal(
      (await srv.call('POST', `/api/gates/${GATE_PHONE}/dk-cloud/discover`, { masterCode: '9999' }))
        .status,
      400,
    );
    const ok = await srv.call('POST', `/api/gates/${GATE_PHONE}/dk-cloud/discover`, {});
    assert.equal(ok.status, 200);
    assert.ok(!ok.raw.includes('masterCode'));
    assert.ok(!ok.raw.includes(SIBLING_PHONE));
    const systems = ok.body.systems as Array<Record<string, unknown>>;
    assert.deepEqual(systems.map((s) => s.id).sort(), [ENTRY_ID_A, ENTRY_ID_B]);
  });

  test('a refused DK Cloud login never answers 401, which clients read as their own session ending', async () => {
    const enable = () =>
      srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
        dkCloudEnabled: true,
        dkCloudEntrySystemId: ENTRY_ID_A,
      });
    const find = () => srv.call('POST', `/api/gates/${GATE_PHONE}/dk-cloud/discover`, {});

    sidecar.discoverRefusal = { status: 401, code: 'AUTH_FAILED' };
    for (const res of [await find(), await enable()]) {
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'AUTH_FAILED');
    }

    // The sidecar refusing this server's own token says nothing about the DKS login.
    sidecar.discoverRefusal = { status: 401, code: 'UNAUTHORIZED' };
    for (const res of [await find(), await enable()]) {
      assert.equal(res.status, 502);
      assert.equal(res.body.code, 'CLOUD_WEB_UNAVAILABLE');
    }

    // Client timeout code SIDECAR_TIMEOUT maps to the same 504 TIMEOUT reply as HTTP 504.
    sidecar.discoverRefusal = { status: 502, code: 'SIDECAR_TIMEOUT' };
    for (const res of [await find(), await enable()]) {
      assert.equal(res.status, 504);
      assert.equal(res.body.code, 'TIMEOUT');
    }
  });

  test('enabling DK Cloud verifies binding via sidecar and hides entry system ID from GateInfo', async () => {
    const res = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.dkCloudEnabled, true);
    assert.equal(res.body.dkCloudEntrySystemId, ENTRY_ID_A);
    assert.equal(sidecar.discoverCalls, 1);

    const info = await srv.call('GET', `/api/gates/${GATE_PHONE}`);
    assert.equal(info.status, 200);
    assert.equal(info.body.dkCloudEnabled, true);
    assert.ok(!('dkCloudEntrySystemId' in info.body));
  });

  test('enabling DK Cloud refuses mismatched wire phone', async () => {
    sidecar.systems = [
      {
        ...CONTRACT_DISCOVER_SYSTEM,
        id: ENTRY_ID_A,
        entrySystemName: 'Wrong Phone',
        systemPhone: '555-9999',
        masterCode: '1234',
      },
    ];
    const res = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    assert.equal(res.status, 400);
    assert.match(String(res.body.error), /phone/i);
  });

  test('enabling DK Cloud refuses mismatched master code', async () => {
    sidecar.systems = [
      {
        ...CONTRACT_DISCOVER_SYSTEM,
        id: ENTRY_ID_A,
        entrySystemName: 'Wrong Code',
        systemPhone: GATE_PHONE,
        masterCode: '4321',
      },
    ];
    const res = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    assert.equal(res.status, 400);
    assert.match(String(res.body.error), /master code/i);
  });

  test('enabling DK Cloud refuses unusable sidecar verdicts and reports unknown texts to the gate admin', async () => {
    for (const bad of [
      { permission: '', status: '', unusableReason: 'permission' as const, expect: /writable/i },
      {
        permission: 'mystery_role',
        status: '',
        unusableReason: 'permission' as const,
        expect: /access right this program does not know: "mystery_role"/i,
      },
      {
        permission: CONTRACT_DISCOVER_SYSTEM.permission,
        status: 'Suspended',
        unusableReason: 'status' as const,
        expect: /status this program does not know: "Suspended"/i,
      },
    ]) {
      sidecar.systems = [
        {
          id: ENTRY_ID_A,
          entrySystemName: 'Main Gate',
          systemPhone: GATE_PHONE,
          masterCode: '1234',
          permission: bad.permission,
          status: bad.status,
          usable: false,
          unusableReason: bad.unusableReason,
        },
      ];
      const res = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
        dkCloudEnabled: true,
        dkCloudEntrySystemId: ENTRY_ID_A,
      });
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
      assert.match(String(res.body.error), bad.expect);
    }
  });

  test('changing bound entry system ID re-verifies against sidecar and updates stored ID', async () => {
    const enabled = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    assert.equal(enabled.status, 200);
    const callsBefore = sidecar.discoverCalls;
    const rebound = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEntrySystemId: ENTRY_ID_B,
    });
    assert.equal(rebound.status, 200);
    assert.equal(rebound.body.dkCloudEntrySystemId, ENTRY_ID_B);
    assert.equal(sidecar.discoverCalls, callsBefore + 1);
  });

  test('password-only change on enabled gate does not call the sidecar', async () => {
    await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    const callsBefore = sidecar.discoverCalls;
    const res = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dksPassword: 'new-secret-password',
    });
    assert.equal(res.status, 200);
    assert.equal(sidecar.discoverCalls, callsBefore);
  });

  test('duplicate entry system ID returns 409 DK_CLOUD_ID_CONFLICT without naming the other gate', async () => {
    await seedEditableGate(srv.store, OTHER_PHONE);
    const first = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    assert.equal(first.status, 200);
    sidecar.systems = [
      {
        ...CONTRACT_DISCOVER_SYSTEM,
        id: ENTRY_ID_A,
        entrySystemName: 'Other Gate',
        systemPhone: OTHER_PHONE,
        masterCode: '1234',
      },
    ];
    const dup = await srv.call('PUT', `/api/gates/${OTHER_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, 'DK_CLOUD_ID_CONFLICT');
    assert.ok(!dup.raw.includes(GATE_PHONE), 'duplicate 409 must not leak the other gate phone');
  });

  test('switching to non-SOAP connection type refuses dkCloudEnabled:true and otherwise clears overlay', async () => {
    const refused = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      connType: 'network_tcp',
      netHost: '192.0.2.10',
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    assert.equal(refused.status, 400);

    await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    const cleared = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      connType: 'local_serial',
    });
    assert.equal(cleared.status, 200, cleared.raw);
    assert.equal(cleared.body.connType, 'local_serial');
    assert.equal(cleared.body.dkCloudEnabled, false);
    assert.equal(cleared.body.dkCloudEntrySystemId, null);
  });

  test('snapshot list and detail enforce admin-only web-only access and gate isolation', async () => {
    await seedEditableGate(srv.store, OTHER_PHONE);
    const syn = syntheticGate();
    const { snapshotId } = await seedSnapshot(
      srv.store,
      GATE_PHONE,
      ENTRY_ID_A,
      syn,
      makePortalContentFixture(),
      { status: 'partial_apply' },
    );
    for (const [role, caller] of [
      ['resident', residentCall],
      ['readonly', readonlyCall],
      ['editor', editorCall],
      ['apiKey', apiKeyCall],
    ] as const) {
      assert.equal(
        (await caller('GET', `/api/gates/${GATE_PHONE}/cloud-snapshots`)).status,
        403,
        `${role} must not list snapshots`,
      );
      assert.equal(
        (await caller('GET', `/api/gates/${GATE_PHONE}/cloud-snapshots/${snapshotId}`)).status,
        403,
        `${role} must not read snapshot detail`,
      );
    }
    const listRes = await srv.call('GET', `/api/gates/${GATE_PHONE}/cloud-snapshots`);
    assert.equal(listRes.status, 200);
    assert.equal((listRes.body.snapshots as unknown[]).length, 1);
    const detailRes = await srv.call(
      'GET',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${snapshotId}`,
    );
    assert.equal(detailRes.status, 200);
    const detailSnapshot = detailRes.body.snapshot as { projection: Record<string, unknown> };
    assert.ok(!detailRes.raw.includes('masterCode'));
    assert.ok(!('entrySystem' in detailSnapshot.projection));
    assert.ok(!('scheduledTransfers' in detailSnapshot.projection));
    assert.ok(!detailRes.raw.includes(ENTRY_ID_SIBLING));
    assert.equal(
      (await srv.call('GET', `/api/gates/${OTHER_PHONE}/cloud-snapshots/${snapshotId}`)).status,
      404,
    );
  });

  test('snapshot restore enforces admin role, web-only, step-up, active-send 409, and base-copy 409', async () => {
    const syn = syntheticGate();
    const { opId, snapshotId } = await seedSnapshot(
      srv.store,
      GATE_PHONE,
      ENTRY_ID_A,
      syn,
      makePortalContentFixture(),
    );
    for (const [role, caller] of [
      ['resident', residentCall],
      ['readonly', readonlyCall],
      ['editor', editorCall],
      ['weakAdmin', weakAdminCall],
      ['apiKey', apiKeyCall],
    ] as const) {
      assert.equal(
        (await caller('POST', `/api/gates/${GATE_PHONE}/cloud-snapshots/${snapshotId}/restore`, {}))
          .status,
        403,
        `${role} must not restore snapshot`,
      );
    }

    const activeRes = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${snapshotId}/restore`,
      {},
    );
    assert.equal(activeRes.status, 409);
    assert.equal(activeRes.body.code, 'CLOUD_OPERATION_ACTIVE');

    await dk.run(
      srv.store,
      `UPDATE gate_cloud_operations SET status = 'partial_apply' WHERE operation_id = $1`,
      [opId],
    );
    await dk.run(srv.store, 'DELETE FROM gate_files WHERE phone = $1', [GATE_PHONE]);
    const noBaseRes = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${snapshotId}/restore`,
      {},
    );
    assert.equal(noBaseRes.status, 409);
  });

  test('snapshot restore uses projection semantics without inventing elevatorRef or floor values', async () => {
    const adapter = dk.getFamilyAdapter('series30');
    // 1. MemPLUS board (blankLevel='1'): blank elevatorRefno must NOT invent elevatorRef 1,
    // and non-blank floors must never be parsed or restored.
    const memSyn = syntheticGate();
    const { snapshotId: memSnapId } = await seedSnapshot(
      srv.store,
      GATE_PHONE,
      ENTRY_ID_A,
      memSyn,
      makePortalContentFixture({
        residents: [
          makePortalResident({
            id: 'r1',
            name: 'ALICE BLANK',
            areaCode: '555',
            phone: '555-0100',
            directoryCode: '001',
            entryCode: '1234',
            securityLevel: '00',
            device: '00123',
            floor: '',
            elevatorRefno: '',
            cards: [portalCard('00123')],
          }),
          makePortalResident({
            id: 'r2',
            name: 'BOB BAD FLOOR',
            areaCode: '555',
            phone: '555-0101',
            directoryCode: '002',
            entryCode: '2222',
            securityLevel: '03',
            floor: 'Lobby',
            elevatorRefno: '2',
            cards: [],
          }),
          makePortalResident({
            id: 'r3',
            name: 'CAROL VALID',
            areaCode: '555',
            phone: '555-0102',
            directoryCode: '003',
            entryCode: '3333',
            securityLevel: '03',
            device: '00333',
            floor: '5',
            elevatorRefno: '2',
            cards: [portalCard('00333')],
          }),
          makePortalResident({
            id: 'r4',
            name: 'DAN EVICTED',
            areaCode: '555',
            phone: '555-0104',
            directoryCode: '004',
            entryCode: '4444',
            securityLevel: '00',
            elevatorRefno: '1',
            device: '',
            cards: [],
          }),
          makePortalResident({
            id: 'r5',
            name: 'EVE BLANK LEVEL',
            areaCode: '555',
            phone: '555-0105',
            directoryCode: '005',
            entryCode: '5555',
            securityLevel: '',
            elevatorRefno: '1',
            device: '',
            cards: [],
          }),
        ],
        systemMessage: {
          mode: '8 Line',
          singleLineMessage: '',
          singleLineInstructions: '',
          eightLineMessages: ['', '', '', ''],
          eightLineInstructions: ['', '', '', ''],
        },
      }),
      { status: 'partial_apply' },
    );
    const memRestore = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${memSnapId}/restore`,
      {},
    );
    assert.equal(memRestore.status, 200, memRestore.raw);
    const memRestored = memRestore.body.restored as string[];
    const memNotRestored = memRestore.body.notRestored as string[];
    assert.ok(memRestored.includes('residents'));
    assert.ok(memRestored.includes('cards'));
    assert.ok(memNotRestored.includes('displayLine1..8'));
    assert.ok(
      memNotRestored.some((r) => r.includes('001') && /elevator/i.test(r)),
      `expected blank elevatorRef refusal in notRestored: ${JSON.stringify(memNotRestored)}`,
    );
    assert.ok(
      memNotRestored.some((r) => r.includes('002') && /floor/i.test(r)),
      `expected floor refusal in notRestored: ${JSON.stringify(memNotRestored)}`,
    );
    assert.equal(
      memNotRestored.some((r) => r.includes('003') && /floor/i.test(r)),
      false,
      `did not expect valid numeric floor refusal in notRestored: ${JSON.stringify(memNotRestored)}`,
    );
    const memWork = await dk.readCacheFiles(srv.store, GATE_PHONE);
    const memFiles = dk.extractFiles(adapter, memWork, 'data');
    const memDecoded = adapter.directory.decodeWorking(
      memFiles,
      dk.extractMode(adapter, memWork, 'data'),
    );
    assert.equal(
      memDecoded.residents.find((r) => r.directoryCode === '001'),
      undefined,
    );
    const bob = memDecoded.residents.find((r) => r.directoryCode === '002');
    assert.equal(bob?.name, 'BOB BAD FLOOR');
    assert.equal(bob?.floor, '');
    const carol = memDecoded.residents.find((r) => r.directoryCode === '003');
    assert.equal(carol?.securityLevel, 3);
    assert.equal(carol?.elevatorRef, 2);
    assert.equal(carol?.floor, 5);
    // MemPLUS 00 + elevatorRef 1 MUST restore raw phone byte 8 as 0x00, never 0x01 or 0xFF.
    const dan = memDecoded.residents.find((r) => r.directoryCode === '004');
    assert.equal(dan?.securityLevel, 0);
    assert.equal(dan?.elevatorRef, 1);
    const memPhone = memFiles['phone.bin'];
    assert.ok(Buffer.isBuffer(memPhone));
    const danSlot = memDecoded.residents.findIndex((r) => r.directoryCode === '004');
    assert.equal(memPhone[danSlot * 10 + 8], 0x00);
    // V-4: blank portal securityLevel on MemPLUS must NOT be invented as level 01.
    assert.equal(
      memDecoded.residents.find((r) => r.directoryCode === '005'),
      undefined,
    );
    assert.ok(memNotRestored.some((r) => r.includes('005')));

    // 2. Non-MemPLUS board (blankLevel='0'): blank securityLevel + elevatorRefno restores as 0xFF (0, 0).
    const plainSyn = await seedEditableGate(srv.store, OTHER_PHONE, { nonMemPlus: true });
    const { snapshotId: plainSnapId } = await seedSnapshot(
      srv.store,
      OTHER_PHONE,
      ENTRY_ID_B,
      plainSyn,
      makePortalContentFixture({
        residents: [
          makePortalResident({
            id: 'r1',
            name: 'ALICE SYNTHETIC',
            areaCode: '555',
            phone: '555-0100',
            directoryCode: '001',
            entryCode: '1234',
            securityLevel: '',
            elevatorRefno: '',
            device: '00123',
            notes: 'private portal note',
            cards: [portalCard('00123')],
          }),
          makePortalResident({
            id: 'r2',
            name: 'BOB EVICTED',
            areaCode: '555',
            phone: '555-0200',
            directoryCode: '002',
            entryCode: '2222',
            securityLevel: '00',
            elevatorRefno: '1',
            device: '',
            cards: [],
          }),
          makePortalResident({
            id: 'r3',
            name: 'CAROL REFUSED',
            areaCode: '555',
            phone: '555-0300',
            directoryCode: '003',
            entryCode: '3333',
            securityLevel: '00',
            elevatorRefno: '',
            device: '',
            cards: [],
          }),
        ],
      }),
      { status: 'partial_apply' },
    );
    const plainRestore = await srv.call(
      'POST',
      `/api/gates/${OTHER_PHONE}/cloud-snapshots/${plainSnapId}/restore`,
      {},
    );
    assert.equal(plainRestore.status, 200, plainRestore.raw);
    const plainWork = await dk.readCacheFiles(srv.store, OTHER_PHONE);
    const plainFiles = dk.extractFiles(adapter, plainWork, 'data');
    const plainDecoded = adapter.directory.decodeWorking(
      plainFiles,
      dk.extractMode(adapter, plainWork, 'data'),
    );
    const alice = plainDecoded.residents.find((r) => r.directoryCode === '001');
    assert.equal(alice?.securityLevel, 0);
    assert.equal(alice?.elevatorRef, 0, JSON.stringify({ alice, plainRestore: plainRestore.body }));
    // U-1: level 00 + elevatorRef 1 MUST restore as byte 0x00 (level 0, elev 1), never 0xFF or 0x01.
    const plainBob = plainDecoded.residents.find((r) => r.directoryCode === '002');
    assert.equal(plainBob?.securityLevel, 0);
    assert.equal(
      plainBob?.elevatorRef,
      1,
      JSON.stringify({ plainBob, plainRestore: plainRestore.body }),
    );
    // U-1: level 00 with blank elevatorRef must be refused instead of collapsing into 0xFF.
    const plainNotRestored = plainRestore.body.notRestored as string[];
    assert.ok(plainNotRestored.some((r) => r.includes('003') && /elevator/i.test(r)));
  });

  test('snapshot restore skips duplicate resident/vendor directory codes without applying the first entry or its cards', async () => {
    const plainSyn = await seedEditableGate(srv.store, OTHER_PHONE, { nonMemPlus: true });
    const { snapshotId } = await seedSnapshot(
      srv.store,
      OTHER_PHONE,
      ENTRY_ID_B,
      plainSyn,
      makePortalContentFixture({
        residents: [
          makePortalResident({
            id: 'r-dup',
            name: 'FIRST RESIDENT',
            areaCode: '555',
            phone: '555-0100',
            directoryCode: '005',
            entryCode: '5555',
            securityLevel: '00',
            device: '00555',
            cards: [portalCard('00555')],
          }),
        ],
        vendors: [
          makePortalVendor({
            id: 'v-dup',
            name: 'COLLIDING VENDOR',
            directoryCode: '005',
            entryCode: '6666',
            securityLevel: '00',
            device: '00666',
            cards: [portalCard('00666')],
          }),
        ],
      }),
      { status: 'partial_apply' },
    );
    const res = await srv.call(
      'POST',
      `/api/gates/${OTHER_PHONE}/cloud-snapshots/${snapshotId}/restore`,
      {},
    );
    assert.equal(res.status, 200, res.raw);
    const notRestored = res.body.notRestored as string[];
    assert.ok(
      notRestored.some((r) => /Duplicate directory code 005/.test(r)),
      `expected duplicate code 005 in notRestored: ${JSON.stringify(notRestored)}`,
    );
    const adapter = dk.getFamilyAdapter('series30');
    const work = await dk.readCacheFiles(srv.store, OTHER_PHONE);
    const decoded = adapter.directory.decodeWorking(
      dk.extractFiles(adapter, work, 'data'),
      dk.extractMode(adapter, work, 'data'),
    );
    assert.equal(
      decoded.residents.find((r) => r.directoryCode === '005'),
      undefined,
    );
    assert.equal(
      decoded.cards.find((c) => c.cardNumber === '00555'),
      undefined,
    );
  });

  test('snapshot restore never turns a card without an owner into a card of code 000', async () => {
    const plainSyn = await seedEditableGate(srv.store, OTHER_PHONE, { nonMemPlus: true });
    const { snapshotId } = await seedSnapshot(
      srv.store,
      OTHER_PHONE,
      ENTRY_ID_B,
      plainSyn,
      makePortalContentFixture({
        residents: [
          makePortalResident({
            id: 'r-zero',
            name: '',
            areaCode: '',
            phone: '',
            notes: '',
            floor: '',
            directoryCode: '000',
            entryCode: '',
            device: '00777',
            cards: [portalCard('00777')],
          }),
        ],
        vendors: [],
      }),
      { status: 'partial_apply' },
    );
    const res = await srv.call(
      'POST',
      `/api/gates/${OTHER_PHONE}/cloud-snapshots/${snapshotId}/restore`,
      {},
    );
    assert.equal(res.status, 200, res.raw);
    const notRestored = res.body.notRestored as string[];
    assert.ok(
      notRestored.some((r) => /000: cards without an owner were not restored/.test(r)),
      JSON.stringify(notRestored),
    );
    const adapter = dk.getFamilyAdapter('series30');
    const work = await dk.readCacheFiles(srv.store, OTHER_PHONE);
    const decoded = adapter.directory.decodeWorking(
      dk.extractFiles(adapter, work, 'data'),
      dk.extractMode(adapter, work, 'data'),
    );
    assert.equal(
      decoded.cards.some((c) => Number(c.cardNumber) === 777),
      false,
    );
  });

  test('snapshot restore preserves non-decimal phones for both residents and vendors', async () => {
    await seedEditableGate(srv.store, OTHER_PHONE);
    const mode10 = dk.convertAreaCodeMode(syntheticGate(), 10);
    const off101 = dk.findPhoneRecord(mode10.phone, '101');
    const off102 = dk.findPhoneRecord(mode10.phone, '102');
    assert.ok(off101 !== null && off102 !== null);
    Buffer.from([0xf5, 0x55, 0xa2, 0x35]).copy(mode10.phone, off101 + 2);
    Buffer.from([0xf5, 0x55, 0xb1, 0x00]).copy(mode10.phone, off102 + 2);
    await dk.applyPull(
      srv.store,
      OTHER_PHONE,
      buffersToFiles(mode10),
      mode10.areaCodeMode,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const { snapshotId } = await seedSnapshot(
      srv.store,
      OTHER_PHONE,
      ENTRY_ID_B,
      mode10,
      makePortalContentFixture({
        residents: [
          makePortalResident({
            id: 'r-101',
            name: 'Smith, J',
            areaCode: '',
            phone: '555235',
            directoryCode: '101',
            entryCode: '1234',
            securityLevel: '01',
            elevatorRefno: '2',
            cards: [portalCard('00508')],
          }),
        ],
        vendors: [
          makePortalVendor({
            id: 'v-102',
            name: 'ACME Deliveries',
            directoryCode: '102',
            entryCode: '5678',
            securityLevel: '03',
            elevatorRefno: '1',
            cards: [],
          }),
        ],
      }),
      { status: 'partial_apply' },
    );
    const res = await srv.call(
      'POST',
      `/api/gates/${OTHER_PHONE}/cloud-snapshots/${snapshotId}/restore`,
      {},
    );
    assert.equal(res.status, 200, res.raw);
    const adapter = dk.getFamilyAdapter('series30');
    const work = await dk.readCacheFiles(srv.store, OTHER_PHONE);
    const decoded = adapter.directory.decodeWorking(
      dk.extractFiles(adapter, work, 'data'),
      dk.extractMode(adapter, work, 'data'),
    );
    assert.equal(decoded.residents.find((r) => r.directoryCode === '101')?.phone, '555-a235');
    assert.equal(decoded.residents.find((r) => r.directoryCode === '102')?.phone, '555-b100');
  });

  test('snapshot restore does not overwrite an orphan slot in a full 10-slot area-code table', async () => {
    await seedEditableGate(srv.store, OTHER_PHONE);
    const full10 = dk.convertAreaCodeMode(syntheticGate(), 10);
    for (let i = 1; i <= 9; i++) {
      Buffer.from(`f${200 + i}`, 'hex').copy(full10.names, 0x44 + i * 2);
    }
    const off101 = dk.findPhoneRecord(full10.phone, '101');
    assert.ok(off101 !== null);
    Buffer.from([0x0f, 0xff, 0xff, 0xff]).copy(full10.phone, off101 + 2);
    await dk.applyPull(
      srv.store,
      OTHER_PHONE,
      buffersToFiles(full10),
      full10.areaCodeMode,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const residents = [
      makePortalResident({
        id: 'r-101',
        name: 'Smith, J',
        areaCode: '',
        phone: '',
        directoryCode: '101',
        entryCode: '1234',
        securityLevel: '01',
        elevatorRefno: '2',
        cards: [],
      }),
      ...Array.from({ length: 9 }, (_, idx) =>
        makePortalResident({
          id: `r-${201 + idx}`,
          name: `RES ${201 + idx}`,
          areaCode: String(201 + idx),
          phone: '5550100',
          directoryCode: String(201 + idx),
          entryCode: '',
          securityLevel: '01',
          elevatorRefno: '1',
          cards: [],
        }),
      ),
      makePortalResident({
        id: 'r-210',
        name: 'OVERFLOW',
        areaCode: '305',
        phone: '5550199',
        directoryCode: '210',
        entryCode: '',
        securityLevel: '01',
        elevatorRefno: '1',
        cards: [],
      }),
    ];
    const { snapshotId } = await seedSnapshot(
      srv.store,
      OTHER_PHONE,
      ENTRY_ID_B,
      full10,
      makePortalContentFixture({ residents, vendors: [] }),
      { status: 'partial_apply' },
    );
    const res = await srv.call(
      'POST',
      `/api/gates/${OTHER_PHONE}/cloud-snapshots/${snapshotId}/restore`,
      {},
    );
    assert.equal(res.status, 200, res.raw);
    const notRestored = res.body.notRestored as string[];
    assert.ok(
      notRestored.some((r) => /210/.test(r) && /305/.test(r)),
      JSON.stringify(notRestored),
    );
    const adapter = dk.getFamilyAdapter('series30');
    const work = await dk.readCacheFiles(srv.store, OTHER_PHONE);
    const decoded = adapter.directory.decodeWorking(
      dk.extractFiles(adapter, work, 'data'),
      dk.extractMode(adapter, work, 'data'),
    );
    assert.equal(decoded.areaCodes[0], null);
    assert.equal(decoded.areaCodes.includes('305'), false);
    const orphan = decoded.residents.find((r) => r.directoryCode === '101');
    assert.equal(orphan?.areaCode, '');
    assert.equal(orphan?.rawAreaIndex, 0);
  });

  test('snapshot restore shrinking 255 to 10 clears stale orphan rawAreaIndex so all 10 area codes fit', async () => {
    await seedEditableGate(srv.store, OTHER_PHONE);
    const base255 = syntheticGate();
    const off101 = dk.findPhoneRecord(base255.phone, '101');
    assert.ok(off101 !== null);
    base255.phone[off101 + 2] = 0;
    await dk.applyPull(
      srv.store,
      OTHER_PHONE,
      buffersToFiles(base255),
      base255.areaCodeMode,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const residents = [
      makePortalResident({
        id: 'r-101',
        name: 'Smith, J',
        areaCode: '',
        phone: '554962',
        directoryCode: '101',
        entryCode: '1234',
        securityLevel: '01',
        elevatorRefno: '2',
        cards: [],
      }),
      ...Array.from({ length: 10 }, (_, idx) =>
        makePortalResident({
          id: `r-${201 + idx}`,
          name: `RES ${201 + idx}`,
          areaCode: String(201 + idx),
          phone: '5550100',
          directoryCode: String(201 + idx),
          entryCode: '',
          securityLevel: '01',
          elevatorRefno: '1',
          cards: [],
        }),
      ),
    ];
    const { snapshotId } = await seedSnapshot(
      srv.store,
      OTHER_PHONE,
      ENTRY_ID_B,
      base255,
      makePortalContentFixture({ residents, vendors: [] }),
      { status: 'partial_apply' },
    );
    const res = await srv.call(
      'POST',
      `/api/gates/${OTHER_PHONE}/cloud-snapshots/${snapshotId}/restore`,
      {},
    );
    assert.equal(res.status, 200, res.raw);
    const notRestored = res.body.notRestored as string[];
    assert.equal(
      notRestored.some((r) => /area code/i.test(r)),
      false,
      JSON.stringify(notRestored),
    );
    const adapter = dk.getFamilyAdapter('series30');
    const work = await dk.readCacheFiles(srv.store, OTHER_PHONE);
    const decoded = adapter.directory.decodeWorking(
      dk.extractFiles(adapter, work, 'data'),
      dk.extractMode(adapter, work, 'data'),
    );
    assert.equal(decoded.areaCodeMode, 10);
    assert.deepEqual(
      decoded.areaCodes.filter((c): c is string => c !== null).sort(),
      Array.from({ length: 10 }, (_, idx) => String(201 + idx)),
    );
    assert.equal(decoded.residents.find((r) => r.directoryCode === '101')?.rawAreaIndex, undefined);
  });

  test('stale enable is refused after the target changed', async () => {
    sidecar.onDiscover = async () => {
      await dk.updateGateLogin(srv.store, GATE_PHONE, {
        dksUser: 'otherdksuser',
        dksPassword: 'otherpassword',
      });
    };
    const res = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    assert.equal(res.status, 409, res.raw);
    const stored = await dk.getGate(srv.store, GATE_PHONE);
    assert.equal(stored?.dkCloudEnabled, false);
    assert.equal(stored?.dkCloudEntrySystemId, undefined);
    assert.equal(stored?.dksUser, 'otherdksuser');
  });

  test('local-serial switch abandons an expired unknown', async () => {
    const enabled = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    assert.equal(enabled.status, 200, enabled.raw);
    const opId = crypto.randomUUID();
    const syn = syntheticGate();
    await createPreflightOperation(srv.store, {
      operationId: opId,
      phone: GATE_PHONE,
      accountLockKey: 'dks:dksuser',
      entrySystemId: ENTRY_ID_A,
      accountFenceUntil: new Date(Date.now() - 120_000),
      actor: 'admin',
      jobOrigin: 'manual',
    });
    await beginApplying(srv.store, {
      operationId: opId,
      transferMode: 'full',
      accountFenceUntil: new Date(Date.now() - 120_000),
      preparedAt: new Date(Date.now() - 120_000),
      actor: 'admin',
      jobOrigin: 'manual',
      baseMode: syn.areaCodeMode,
      workingMode: syn.areaCodeMode,
      nonBinaryIntent: null,
      stepPlan: [],
      baseFiles: { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
      workingFiles: { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
      snapshot: { reason: 'pre_apply', projection: makePortalContentFixture() },
    });
    await markTransmitPending(srv.store, opId, {
      accountFenceUntil: new Date(Date.now() - 60_000),
    });
    await markTransmitting(srv.store, opId, {
      accountFenceUntil: new Date(Date.now() - 60_000),
    });
    await markTransmitUnknown(srv.store, opId, 'transmitting', 'LOST_STATE');
    await dk.run(
      srv.store,
      `UPDATE gate_cloud_operations SET account_fence_until = $2 WHERE operation_id = $1`,
      [opId, new Date(Date.now() - 60_000).toISOString()],
    );

    const switched = await srv.call('POST', `/api/gates/${GATE_PHONE}/login/local-serial`, {
      serialBaud: 9600,
    });
    assert.equal(switched.status, 200, switched.raw);
    assert.equal(switched.body.connType, 'local_serial');
    assert.equal(switched.body.dkCloudEnabled, false);
    assert.equal(switched.body.dkCloudEntrySystemId, null);

    const opRow = await dk.one<{ status: string }>(
      srv.store,
      'SELECT status FROM gate_cloud_operations WHERE operation_id = $1',
      [opId],
    );
    assert.equal(opRow?.status, 'abandoned');
    const history = await dk.listHistory(srv.store, GATE_PHONE);
    assert.ok(
      history.some((ev) => ev.summary.includes(`abandoned pending operation ${opId}`)),
      `expected abandon History event for ${opId}`,
    );
  });

  test('failed local-serial image leaves login and operation unchanged', async () => {
    const enabled = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    assert.equal(enabled.status, 200, enabled.raw);
    const opId = crypto.randomUUID();
    const syn = syntheticGate();
    await createPreflightOperation(srv.store, {
      operationId: opId,
      phone: GATE_PHONE,
      accountLockKey: 'dks:dksuser',
      entrySystemId: ENTRY_ID_A,
      accountFenceUntil: new Date(Date.now() - 120_000),
      actor: 'admin',
      jobOrigin: 'manual',
    });
    await beginApplying(srv.store, {
      operationId: opId,
      transferMode: 'full',
      accountFenceUntil: new Date(Date.now() - 120_000),
      preparedAt: new Date(Date.now() - 120_000),
      actor: 'admin',
      jobOrigin: 'manual',
      baseMode: syn.areaCodeMode,
      workingMode: syn.areaCodeMode,
      nonBinaryIntent: null,
      stepPlan: [],
      baseFiles: { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
      workingFiles: { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
      snapshot: { reason: 'pre_apply', projection: makePortalContentFixture() },
    });
    await markTransmitPending(srv.store, opId, {
      accountFenceUntil: new Date(Date.now() - 60_000),
    });
    await markTransmitting(srv.store, opId, {
      accountFenceUntil: new Date(Date.now() - 60_000),
    });
    await markTransmitUnknown(srv.store, opId, 'transmitting', 'LOST_STATE');
    await dk.run(
      srv.store,
      `UPDATE gate_cloud_operations SET account_fence_until = $2 WHERE operation_id = $1`,
      [opId, new Date(Date.now() - 60_000).toISOString()],
    );

    const adapter = dk.getFamilyAdapter('series30');
    const verifiedImageB64 = adapter.directory
      .packLocalSyncImage({
        'names.bin': syn.names,
        'phone.bin': syn.phone,
        'cards.bin': syn.cards,
      })
      .toString('base64');

    const failFn = `fail_gate_files_${crypto.randomBytes(4).toString('hex')}`;
    await dk.run(
      srv.store,
      `CREATE FUNCTION ${failFn}() RETURNS trigger AS $$
       BEGIN
         RAISE EXCEPTION 'simulated gate_files write failure';
       END;
       $$ LANGUAGE plpgsql`,
      [],
    );
    await dk.run(
      srv.store,
      `CREATE TRIGGER ${failFn}_trg BEFORE INSERT OR UPDATE ON gate_files
       FOR EACH ROW EXECUTE FUNCTION ${failFn}()`,
      [],
    );
    try {
      const res = await srv.call('POST', `/api/gates/${GATE_PHONE}/login/local-serial`, {
        serialBaud: 19200,
        masterCode: '5678',
        verifiedImageB64,
      });
      assert.ok(res.status >= 500, `expected failure status, got ${res.status}: ${res.raw}`);
    } finally {
      await dk.run(srv.store, `DROP TRIGGER IF EXISTS ${failFn}_trg ON gate_files`, []);
      await dk.run(srv.store, `DROP FUNCTION IF EXISTS ${failFn}()`, []);
    }

    const stored = await dk.getGate(srv.store, GATE_PHONE);
    assert.equal(stored?.connType, 'dks_cellular');
    assert.equal(stored?.masterCode, '1234');
    assert.equal(stored?.dkCloudEnabled, true);
    assert.equal(stored?.dkCloudEntrySystemId, ENTRY_ID_A);
    const opRow = await dk.one<{ status: string }>(
      srv.store,
      'SELECT status FROM gate_cloud_operations WHERE operation_id = $1',
      [opId],
    );
    assert.equal(opRow?.status, 'transmit_unknown');
    const history = await dk.listHistory(srv.store, GATE_PHONE);
    assert.ok(
      !history.some((ev) => ev.summary.includes(`abandoned pending operation ${opId}`)),
      'rolled-back transaction must not leave an abandon History event',
    );
  });

  test('U-6: local-serial login with image interleaving with resident edit does not deadlock', async () => {
    const adapter = dk.getFamilyAdapter('series30');
    const syn = syntheticGate();
    const baseFiles = { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards };
    await dk.applyPull(srv.store, GATE_PHONE, baseFiles, syn.areaCodeMode);
    const verifiedImageB64 = adapter.directory.packLocalSyncImage(baseFiles).toString('base64');

    const schemaRow = await dk.one<{ s: string }>(srv.store, 'SELECT current_schema() AS s');
    const schemaName = schemaRow?.s ?? 'public';
    const blocker = new pg.Client(TEST_DB);
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(`SET LOCAL search_path TO ${pg.escapeIdentifier(schemaName)}`);
      await blocker.query('LOCK TABLE gate_files IN ACCESS EXCLUSIVE MODE');

      let editDone: { status: number; raw: string } | null = null;
      const editPromise = srv
        .call('PUT', `/api/gates/${GATE_PHONE}/residents/101`, {
          name: 'EDITED NAME',
        })
        .then((res) => {
          editDone = res;
          return res;
        });

      // Wait until the resident edit holds serial(phone) and blocks reading gate_files.
      // Real delay needed while polling external Postgres pg_locks lock state.
      let editWaiting = false;
      for (let i = 0; i < 40; i++) {
        if (editDone) break;
        const res = await dk.one<{ cnt: string }>(
          srv.store,
          `SELECT count(*)::text AS cnt FROM pg_locks
           WHERE relation = ($1 || '.gate_files')::regclass AND NOT granted`,
          [schemaName],
        );
        if (Number(res?.cnt ?? 0) > 0) {
          editWaiting = true;
          break;
        }
        const { promise: tick, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 25);
        await tick;
      }
      assert.equal(
        editWaiting,
        true,
        `expected resident edit to wait on gate_files lock (editDone=${JSON.stringify(editDone)})`,
      );

      const loginPromise = srv.call('POST', `/api/gates/${GATE_PHONE}/login/local-serial`, {
        serialBaud: 19200,
        verifiedImageB64,
      });

      // Allow login handler to reach serial(phone) or (under old order) acquire managed_gates FOR UPDATE.
      const { promise: settle, resolve: resolveSettle } = Promise.withResolvers<void>();
      setTimeout(resolveSettle, 100);
      await settle;
      const gateRowLocks = await dk.one<{ cnt: string }>(
        srv.store,
        `SELECT count(*)::text AS cnt FROM pg_locks
         WHERE relation = ($1 || '.managed_gates')::regclass
           AND mode = 'RowShareLock'`,
        [schemaName],
      );
      assert.equal(
        Number(gateRowLocks?.cnt ?? 0),
        0,
        'login must wait on serial(phone) before locking managed_gates FOR UPDATE',
      );

      await blocker.query('ROLLBACK');
      const [editRes, loginRes] = await Promise.all([editPromise, loginPromise]);
      assert.equal(editRes.status, 200, editRes.raw);
      assert.equal(loginRes.status, 200, loginRes.raw);
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      await blocker.end();
    }
  });

  test('U-10 (N R-2): local-serial login without masterCode preserves existing masterCode', async () => {
    const res = await srv.call('POST', `/api/gates/${GATE_PHONE}/login/local-serial`, {
      serialBaud: 19200,
    });
    assert.equal(res.status, 200, res.raw);
    const stored = await dk.getGate(srv.store, GATE_PHONE);
    assert.equal(stored?.connType, 'local_serial');
    assert.equal(stored?.masterCode, '1234');
  });

  test('V-14: pull_archive failure does not fail ordinary local-serial login with image', async () => {
    const adapter = dk.getFamilyAdapter('series30');
    const syn = syntheticGate();
    const baseFiles = { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards };
    await dk.applyPull(srv.store, GATE_PHONE, baseFiles, syn.areaCodeMode);
    const verifiedImageB64 = adapter.directory.packLocalSyncImage(baseFiles).toString('base64');

    const failFn = `fail_archive_${crypto.randomBytes(4).toString('hex')}`;
    await dk.run(
      srv.store,
      `CREATE FUNCTION ${failFn}() RETURNS trigger AS $$
       BEGIN
         RAISE EXCEPTION 'simulated pull_archive failure';
       END;
       $$ LANGUAGE plpgsql`,
      [],
    );
    await dk.run(
      srv.store,
      `CREATE TRIGGER ${failFn}_trg BEFORE INSERT ON gate_pull_archive
       FOR EACH ROW EXECUTE FUNCTION ${failFn}()`,
      [],
    );
    try {
      const res = await srv.call('POST', `/api/gates/${GATE_PHONE}/login/local-serial`, {
        serialBaud: 19200,
        verifiedImageB64,
      });
      assert.equal(res.status, 200, res.raw);
      const stored = await dk.getGate(srv.store, GATE_PHONE);
      assert.equal(stored?.connType, 'local_serial');
    } finally {
      await dk.run(srv.store, `DROP TRIGGER IF EXISTS ${failFn}_trg ON gate_pull_archive`, []);
      await dk.run(srv.store, `DROP FUNCTION IF EXISTS ${failFn}()`, []);
    }
  });

  test('V-3: GET /send waits for concurrent PUT /prefs so prefs and files come from one revision', async () => {
    const syn = syntheticGate();
    const baseFiles = { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards };
    await dk.applyPull(srv.store, GATE_PHONE, baseFiles, syn.areaCodeMode);
    const enabled = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    assert.equal(enabled.status, 200, enabled.raw);

    const schemaRow = await dk.one<{ s: string }>(srv.store, 'SELECT current_schema() AS s');
    const schemaName = schemaRow?.s ?? 'public';
    const blocker = new pg.Client(TEST_DB);
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(`SET LOCAL search_path TO ${pg.escapeIdentifier(schemaName)}`);
      // Hold gate_files (not prefs) so an unserialized preview could still read prefs early.
      await blocker.query('LOCK TABLE gate_files IN ACCESS EXCLUSIVE MODE');

      const prefsPromise = srv.call('PUT', `/api/gates/${GATE_PHONE}/prefs`, {
        tracker: { enabled: true, tracker1: true, tracker2: false },
      });
      await assertStillWaiting(prefsPromise, 'PUT /prefs waiting on gate_files', async () => {
        const lock = await dk.one<{ cnt: string }>(
          srv.store,
          `SELECT count(*)::text AS cnt FROM pg_locks
           WHERE relation = ($1 || '.gate_files')::regclass AND NOT granted`,
          [schemaName],
        );
        return Number(lock?.cnt ?? 0) > 0;
      });

      const previewWaiter = watchPhoneQueueWait(GATE_PHONE);
      const previewPromise = srv.call('GET', `/api/gates/${GATE_PHONE}/send`);
      await previewWaiter.wait(
        previewPromise,
        'GET /send waiting on serial(phone) behind PUT /prefs',
      );

      await blocker.query('ROLLBACK');
      const [prefsRes, previewRes] = await Promise.all([prefsPromise, previewPromise]);
      assert.equal(prefsRes.status, 200, prefsRes.raw);
      assert.equal(previewRes.status, 200, previewRes.raw);
      // Both the committed Tracker change AND the zeroed relay 1 strike time appear together.
      assert.equal(previewRes.body.nonBinaryPending, true);
      const changes = previewRes.body.changes as Array<{
        key?: string;
        fields?: Array<{ fieldKey?: string; to?: string }>;
      }>;
      assert.ok(
        changes.some((c) => c.key === 'tracker'),
        `expected Tracker change row in preview: ${JSON.stringify(changes)}`,
      );
      assert.ok(
        changes.some((c) => c.fields?.some((f) => f.fieldKey === 'relay1Time' && f.to === '0')),
        `expected committed relay1Time=0 in preview: ${JSON.stringify(changes)}`,
      );
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      await blocker.end();
    }
  });

  test('restoring an identical snapshot makes no edits', async () => {
    const adapter = dk.getFamilyAdapter('series30');
    const syn = syntheticGate();
    let bufs: BoardBuffers = {
      names: Buffer.from(syn.names),
      phone: Buffer.from(syn.phone),
      cards: Buffer.from(syn.cards),
      areaCodeMode: syn.areaCodeMode,
    };
    const decodedBase = adapter.directory.decodeWorking(buffersToFiles(bufs), bufs.areaCodeMode);
    // Clear existing sample residents via raw layout offsets so we write a known resident + vendor from bytes.
    const dirStart = namesLayout(bufs.names, bufs.areaCodeMode).directoryOffset;
    bufs.names.fill(0xff, dirStart);
    bufs.phone.fill(0xff);
    bufs.cards.fill(0xff);
    writeResidentEntry(bufs, 0, {
      code: '001',
      name: 'ALICE IDENTICAL',
      phone: '555-0100',
      entryCode: '1234',
      sec: 1,
      cards: [123],
    });
    writeResidentEntry(bufs, 1, {
      code: '002',
      name: 'ACME VENDOR',
      vendor: true,
      entryCode: '4321',
      sec: 1,
    });
    writeRawSettingBytes(bufs, 0, [1, 2, 3, 4]);
    const zeroedSettings: Record<string, string> = {
      talkTime: '60',
      relay0Time: '5',
      relay1Time: '7',
      relay2Time: '8',
      relayPostalSwitch: '00000000',
      relayRotaryDial9: '00000000',
      systemMessage: decodedBase.settings.systemMessage ?? 'WELCOME',
      systemInstruction: decodedBase.settings.systemInstruction ?? '',
      holdOpen1Days: '',
    };
    for (let r = 0; r < 19; r++) {
      zeroedSettings[`holdOpenRelay${r}`] = '00000000';
      zeroedSettings[`relay${r}Elevators`] = '00000000';
    }
    for (let e = 1; e <= 8; e++) {
      zeroedSettings[`elevator${e}Elevators`] = '00000000';
    }
    bufs = applyBoardSettings(bufs, zeroedSettings);
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      buffersToFiles(bufs),
      bufs.areaCodeMode,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const portal = makeLivePortal({
      areaCodesLabel: '255 Area Codes',
      overrides: {
        residents: [
          makePortalResident({
            id: 'r1',
            name: 'ALICE IDENTICAL',
            areaCode: '',
            phone: '555-0100',
            directoryCode: '001',
            entryCode: '1234',
            securityLevel: '01',
            device: '00123',
            cards: [portalCard('00123')],
          }),
        ],
        vendors: [
          makePortalVendor({
            id: 'v1',
            name: 'ACME VENDOR',
            directoryCode: '002',
            entryCode: '4321',
            securityLevel: '01',
            device: '',
            cards: [],
          }),
        ],
        systemMessage: {
          mode: 'Single Line',
          singleLineMessage: decodedBase.settings.systemMessage ?? 'WELCOME',
          singleLineInstructions: decodedBase.settings.systemInstruction ?? '',
          eightLineMessages: ['', '', '', ''],
          eightLineInstructions: ['', '', '', ''],
        },
      },
    });
    const { snapshotId } = await seedSnapshot(srv.store, GATE_PHONE, ENTRY_ID_A, bufs, portal, {
      status: 'partial_apply',
    });
    const res = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${snapshotId}/restore`,
      {},
    );
    assert.equal(res.status, 200, res.raw);
    const status = res.body.status as { edited: boolean };
    assert.equal(
      status.edited,
      false,
      `expected no edits after restoring identical snapshot: ${res.raw}`,
    );
  });

  test('U-4: identical restore with out-of-order cards, sparse slots, and blank code is byte-identical', async () => {
    const syn = syntheticGate();
    let bufs: BoardBuffers = {
      names: Buffer.from(syn.names),
      phone: Buffer.from(syn.phone),
      cards: Buffer.from(syn.cards),
      areaCodeMode: syn.areaCodeMode,
    };
    const dirStart = namesLayout(bufs.names, bufs.areaCodeMode).directoryOffset;
    bufs.names.fill(0xff, dirStart);
    bufs.phone.fill(0xff);
    bufs.cards.fill(0xff);
    writeResidentEntry(bufs, 0, {
      code: '001',
      name: 'ALICE',
      phone: '5550101',
      entryCode: '1111',
      sec: 1,
      elev: 1,
    });
    writeResidentEntry(bufs, 1, {
      code: '002',
      name: 'BOB EVICTED',
      phone: '5550102',
      entryCode: '2222',
      sec: 0,
      elev: 1,
    });
    // Default blank code omitted by portal.
    writeResidentEntry(bufs, 2, { code: '003', name: '', sec: 1, elev: 1 });
    writeResidentEntry(bufs, 3, {
      code: '900',
      name: 'VENDOR',
      vendor: true,
      entryCode: '9000',
      sec: 1,
      elev: 1,
    });
    // Out-of-order sparse card slots (slot 0 = 00500, slot 2 = 00100, slot 5 = 00250).
    bufs.cards.writeUInt16BE(500, 0 * 4);
    Buffer.from('f001', 'hex').copy(bufs.cards, 0 * 4 + 2);
    bufs.cards.writeUInt16BE(100, 2 * 4);
    Buffer.from('f002', 'hex').copy(bufs.cards, 2 * 4 + 2);
    bufs.cards.writeUInt16BE(250, 5 * 4);
    Buffer.from('f900', 'hex').copy(bufs.cards, 5 * 4 + 2);
    writeRawSettingBytes(bufs, 0, [1, 2, 3, 4]);
    const zeroedSettings: Record<string, string> = {
      talkTime: '60',
      relay0Time: '5',
      relay1Time: '7',
      relay2Time: '8',
      relayPostalSwitch: '00000000',
      relayRotaryDial9: '00000000',
      systemMessage: 'WELCOME',
      systemInstruction: 'ENTER CODE',
      holdOpen1Days: '',
    };
    for (let r = 0; r < 19; r++) {
      zeroedSettings[`holdOpenRelay${r}`] = '00000000';
      zeroedSettings[`relay${r}Elevators`] = '00000000';
    }
    for (let e = 1; e <= 8; e++) {
      zeroedSettings[`elevator${e}Elevators`] = '00000000';
    }
    bufs = applyBoardSettings(bufs, zeroedSettings);
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      buffersToFiles(bufs),
      bufs.areaCodeMode,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const portal = makeLivePortal({
      areaCodesLabel: '255 Area Codes',
      overrides: {
        residents: [
          makePortalResident({
            id: 'r1',
            name: 'ALICE',
            areaCode: '',
            phone: '555-0101',
            directoryCode: '001',
            entryCode: '1111',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [portalCard('00500')],
          }),
          makePortalResident({
            id: 'r2',
            name: 'BOB EVICTED',
            areaCode: '',
            phone: '555-0102',
            directoryCode: '002',
            entryCode: '2222',
            securityLevel: '00',
            elevatorRefno: '1',
            cards: [portalCard('00100')],
          }),
        ],
        vendors: [
          makePortalVendor({
            id: 'v1',
            name: 'VENDOR',
            directoryCode: '900',
            entryCode: '9000',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [portalCard('00250')],
          }),
        ],
      },
    });
    const { snapshotId } = await seedSnapshot(srv.store, GATE_PHONE, ENTRY_ID_A, bufs, portal, {
      status: 'partial_apply',
    });
    const res = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${snapshotId}/restore`,
      {},
    );
    assert.equal(res.status, 200, res.raw);
    const adapter = dk.getFamilyAdapter('series30');
    const work = await dk.readCacheFiles(srv.store, GATE_PHONE);
    const afterFiles = dk.extractFiles(adapter, work, 'data');
    assert.equal(afterFiles['names.bin']?.equals(bufs.names), true, 'names.bin changed');
    assert.equal(afterFiles['phone.bin']?.equals(bufs.phone), true, 'phone.bin changed');
    assert.equal(afterFiles['cards.bin']?.equals(bufs.cards), true, 'cards.bin changed');
    const restoreStatus = res.body.status;
    assert.equal(
      Boolean(
        restoreStatus &&
        typeof restoreStatus === 'object' &&
        'edited' in restoreStatus &&
        restoreStatus.edited,
      ),
      false,
    );
  });

  test('U-4: restore preserves unassigned and raw card slots in current base', async () => {
    const syn = syntheticGate();
    const bufs: BoardBuffers = {
      names: Buffer.from(syn.names),
      phone: Buffer.from(syn.phone),
      cards: Buffer.from(syn.cards),
      areaCodeMode: syn.areaCodeMode,
    };
    const dirStart = namesLayout(bufs.names, bufs.areaCodeMode).directoryOffset;
    bufs.names.fill(0xff, dirStart);
    bufs.phone.fill(0xff);
    bufs.cards.fill(0xff);
    writeResidentEntry(bufs, 0, {
      code: '001',
      name: 'ALICE',
      phone: '5550101',
      sec: 1,
      elev: 1,
      cards: [101],
    });
    writeResidentEntry(bufs, 1, {
      code: '000',
      name: 'ZERO PERSON',
      phone: '5550102',
      sec: 1,
      elev: 1,
      cards: [102],
    });
    writeUnassignedCard(bufs, 777);
    writeRawCard(bufs, 888, 0xab, 0x01);
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      buffersToFiles(bufs),
      bufs.areaCodeMode,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const portal = makeLivePortal({
      overrides: {
        residents: [
          makePortalResident({
            id: 'r1',
            name: 'ALICE RENAMED',
            areaCode: '',
            phone: '555-0101',
            directoryCode: '001',
            entryCode: '',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [portalCard('00101')],
          }),
          makePortalResident({
            id: 'r-zero',
            name: '',
            areaCode: '',
            phone: '',
            notes: '',
            floor: '',
            directoryCode: '000',
            entryCode: '',
            cards: [portalCard('00777')],
          }),
        ],
      },
    });
    const { snapshotId } = await seedSnapshot(srv.store, GATE_PHONE, ENTRY_ID_A, bufs, portal, {
      status: 'partial_apply',
    });
    const res = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${snapshotId}/restore`,
      {},
    );
    assert.equal(res.status, 200, res.raw);
    assert.ok((res.body.notRestored as string[]).includes('unassignedOrRawCards'));
    assert.ok(
      (res.body.notRestored as string[]).some((r) => /000: cards without an owner/.test(r)),
      res.raw,
    );
    const adapter = dk.getFamilyAdapter('series30');
    const work = await dk.readCacheFiles(srv.store, GATE_PHONE);
    const decoded = adapter.directory.decodeWorking(
      dk.extractFiles(adapter, work, 'data'),
      dk.extractMode(adapter, work, 'data'),
    );
    assert.ok(decoded.cards.some((c) => c.cardNumber === '00777' && c.directoryCode === ''));
    assert.ok(decoded.cards.some((c) => c.cardNumber === '00888' && c.rawCode === 'ab01'));
    assert.equal(decoded.residents.find((r) => r.directoryCode === '000')?.name, 'ZERO PERSON');
    assert.ok(decoded.cards.some((c) => c.cardNumber === '00102' && c.directoryCode === '000'));
  });

  test('M-4 (X-6, X-7): restore skips absent default blank portal row and preserves existing vendor phone/areaCode', async () => {
    const syn = syntheticGate();
    let bufs: BoardBuffers = {
      names: Buffer.from(syn.names),
      phone: Buffer.from(syn.phone),
      cards: Buffer.from(syn.cards),
      areaCodeMode: syn.areaCodeMode,
    };
    const dirStart = namesLayout(bufs.names, bufs.areaCodeMode).directoryOffset;
    const areaOff = namesLayout(bufs.names, bufs.areaCodeMode).areaCodeOffset;
    bufs.names.fill(0xff, dirStart);
    bufs.phone.fill(0xff);
    bufs.cards.fill(0xff);
    Buffer.from('f212', 'hex').copy(bufs.names, areaOff);
    writeResidentEntry(bufs, 0, {
      code: '900',
      name: 'VENDOR PHONE',
      vendor: true,
      phone: '5550199',
      entryCode: '9000',
      sec: 1,
      elev: 1,
    });
    bufs.phone[2] = 0x00; // area code slot 0 = 212
    writeRawSettingBytes(bufs, 0, [1, 2, 3, 4]);
    const zeroed: Record<string, string> = {
      talkTime: '60',
      relay0Time: '5',
      relay1Time: '7',
      relay2Time: '8',
      relayPostalSwitch: '00000000',
      relayRotaryDial9: '00000000',
      systemMessage: 'WELCOME',
      systemInstruction: 'ENTER CODE',
      holdOpen1Days: '',
    };
    for (let r = 0; r < 19; r++) {
      zeroed[`holdOpenRelay${r}`] = '00000000';
      zeroed[`relay${r}Elevators`] = '00000000';
    }
    for (let e = 1; e <= 8; e++) {
      zeroed[`elevator${e}Elevators`] = '00000000';
    }
    bufs = applyBoardSettings(bufs, zeroed);
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      buffersToFiles(bufs),
      bufs.areaCodeMode,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const portal = makeLivePortal({
      areaCodesLabel: '255 Area Codes',
      overrides: {
        // Absent default-blank row 009 on MemPLUS must NOT be created in board files.
        residents: [
          makePortalResident({
            id: 'r-blank',
            directoryCode: '009',
            name: '',
            areaCode: '',
            phone: '',
            entryCode: '',
            floor: '',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [],
          }),
        ],
        // Existing vendor 900 carries no phone/areaCode on portal; restore must keep board values.
        vendors: [
          makePortalVendor({
            id: 'v1',
            name: 'VENDOR PHONE',
            directoryCode: '900',
            entryCode: '9000',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [],
          }),
        ],
      },
    });
    const { snapshotId } = await seedSnapshot(srv.store, GATE_PHONE, ENTRY_ID_A, bufs, portal, {
      status: 'partial_apply',
    });
    const res = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${snapshotId}/restore`,
      {},
    );
    assert.equal(res.status, 200, res.raw);
    const adapter = dk.getFamilyAdapter('series30');
    const work = await dk.readCacheFiles(srv.store, GATE_PHONE);
    const afterFiles = dk.extractFiles(adapter, work, 'data');
    assert.equal(afterFiles['names.bin']?.equals(bufs.names), true, 'names.bin changed');
    assert.equal(afterFiles['phone.bin']?.equals(bufs.phone), true, 'phone.bin changed');
    assert.equal(afterFiles['cards.bin']?.equals(bufs.cards), true, 'cards.bin changed');

    // Shrinking 255 -> 10 when kept vendor area code no longer fits must refuse (not drop the number).
    const area10Full = makeLivePortal({
      areaCodesLabel: '10 Area Codes',
      overrides: {
        residents: Array.from({ length: 10 }, (_, idx) =>
          makePortalResident({
            id: `r-${idx}`,
            directoryCode: String(idx + 1).padStart(3, '0'),
            name: `RES ${idx}`,
            areaCode: String(300 + idx),
            phone: '555-0100',
            entryCode: String(1000 + idx),
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [],
          }),
        ),
        vendors: [
          makePortalVendor({
            id: 'v1',
            name: 'VENDOR PHONE',
            directoryCode: '900',
            entryCode: '9000',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [],
          }),
        ],
      },
    });
    const { snapshotId: shrinkSnapId } = await seedSnapshot(
      srv.store,
      GATE_PHONE,
      ENTRY_ID_A,
      bufs,
      area10Full,
      { status: 'partial_apply' },
    );
    const shrinkRes = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${shrinkSnapId}/restore`,
      {},
    );
    // Y-12: kept vendor 900 reserves its board-only area code before restored residents,
    // so vendor 900 stays intact and the 10th restored resident is reported in notRestored.
    assert.equal(shrinkRes.status, 200, shrinkRes.raw);
    assert.ok(
      (shrinkRes.body.notRestored as string[]).some(
        (line) => line.includes('Resident 010') && /area code/i.test(line),
      ),
      shrinkRes.raw,
    );
    const shrinkDecoded = adapter.directory.decodeWorking(
      dk.extractFiles(adapter, await dk.readCacheFiles(srv.store, GATE_PHONE), 'data'),
      10,
    );
    assert.equal(shrinkDecoded.residents.find((r) => r.directoryCode === '900')?.areaCode, '212');
    assert.equal(shrinkDecoded.residents.find((r) => r.directoryCode === '900')?.phone, '555-0199');
  });

  test('restore preserves floor 0x00, floor 0x41, and orphan rawAreaIndex while avoiding the orphan slot', async () => {
    const syn = syntheticGate();
    const bufs: BoardBuffers = {
      names: Buffer.from(syn.names),
      phone: Buffer.from(syn.phone),
      cards: Buffer.from(syn.cards),
      areaCodeMode: syn.areaCodeMode,
    };
    const dirStart = namesLayout(bufs.names, bufs.areaCodeMode).directoryOffset;
    const areaOff = namesLayout(bufs.names, bufs.areaCodeMode).areaCodeOffset;
    bufs.names.fill(0xff, dirStart);
    bufs.phone.fill(0xff);
    bufs.cards.fill(0xff);
    writeResidentEntry(bufs, 0, {
      code: '101',
      name: 'FLOOR ZERO',
      phone: '5550101',
      entryCode: '1101',
      sec: 1,
      elev: 1,
    });
    bufs.phone[2] = 0x00; // orphan areaCodeIndex 0 (table slot 0 is 0xFFFF)
    bufs.phone[9] = 0x00; // floor 0x00
    writeResidentEntry(bufs, 1, {
      code: '102',
      name: 'FLOOR 65',
      phone: '5550102',
      entryCode: '1102',
      sec: 1,
      elev: 1,
    });
    bufs.phone[10 + 9] = 0x41; // floor 0x41 (65)
    assert.equal(bufs.names[areaOff], 0xff);
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      buffersToFiles(bufs),
      bufs.areaCodeMode,
      new Date('2026-12-30T00:00:00.000Z'),
    );

    const portal = makeLivePortal({
      areaCodesLabel: '255 Area Codes',
      overrides: {
        residents: [
          makePortalResident({
            id: 'r-101',
            directoryCode: '101',
            name: 'FLOOR ZERO',
            areaCode: '',
            phone: '555-0101',
            entryCode: '1101',
            floor: '',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [],
          }),
          makePortalResident({
            id: 'r-102',
            directoryCode: '102',
            name: 'FLOOR 65',
            areaCode: '214',
            phone: '555-0102',
            entryCode: '1102',
            floor: '',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [],
          }),
        ],
        vendors: [],
      },
    });
    const { snapshotId } = await seedSnapshot(srv.store, GATE_PHONE, ENTRY_ID_A, bufs, portal, {
      status: 'partial_apply',
    });
    const res = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${snapshotId}/restore`,
      {},
    );
    assert.equal(res.status, 200, res.raw);
    const adapter = dk.getFamilyAdapter('series30');
    const afterFiles = dk.extractFiles(
      adapter,
      await dk.readCacheFiles(srv.store, GATE_PHONE),
      'data',
    );
    const afterBufs = dk.toBoardBuffers(afterFiles, 255);
    const off101 = must(dk.findPhoneRecord(afterBufs.phone, '101'));
    const off102 = must(dk.findPhoneRecord(afterBufs.phone, '102'));
    assert.equal(afterBufs.phone[off101 + 2], 0x00); // orphan index kept
    assert.equal(afterBufs.phone[off101 + 9], 0x00); // floor 0x00 kept
    assert.equal(afterBufs.phone[off102 + 9], 0x41); // floor 0x41 kept
    // New area code 214 avoided orphan slot 0 and took slot 1.
    assert.equal(dk.parseNamesBin(afterBufs.names, 255).areaCodes[0], null);
    assert.equal(dk.parseNamesBin(afterBufs.names, 255).areaCodes[1], '214');
  });

  test('255 to 10 restore uses only ten slots', async () => {
    const syn = syntheticGate();
    const bufs = {
      names: Buffer.from(syn.names),
      phone: Buffer.from(syn.phone),
      cards: Buffer.from(syn.cards),
      areaCodeMode: 255 as dk.AreaCodeMode,
    };
    const areaOffset = namesLayout(bufs.names, 255).areaCodeOffset;
    for (let i = 0; i < 12; i++) {
      const code = String(200 + i).padEnd(4, 'f');
      Buffer.from(code, 'hex').copy(bufs.names, areaOffset + i * 2);
    }
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      buffersToFiles(bufs),
      255,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const portal = makeLivePortal({
      areaCodesLabel: '10 Area Codes',
      overrides: {
        residents: [
          makePortalResident({
            id: 'r1',
            name: 'RESIDENT ONE',
            areaCode: '211',
            phone: '555-0100',
            directoryCode: '001',
            entryCode: '1111',
            securityLevel: '01',
          }),
          makePortalResident({
            id: 'r2',
            name: 'RESIDENT TWO',
            areaCode: '912',
            phone: '555-0200',
            directoryCode: '002',
            entryCode: '2222',
            securityLevel: '01',
          }),
        ],
      },
    });
    const { snapshotId } = await seedSnapshot(srv.store, GATE_PHONE, ENTRY_ID_A, bufs, portal, {
      status: 'partial_apply',
    });
    const res = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${snapshotId}/restore`,
      {},
    );
    assert.equal(res.status, 200, res.raw);
    const adapter = dk.getFamilyAdapter('series30');
    const work = await dk.readCacheFiles(srv.store, GATE_PHONE);
    const mode = dk.extractMode(adapter, work, 'data');
    assert.equal(mode, 10);
    const decoded = adapter.directory.decodeWorking(dk.extractFiles(adapter, work, 'data'), mode);
    assert.ok(
      decoded.areaCodes.length <= 10,
      `expected <= 10 slots, got ${decoded.areaCodes.length}`,
    );
    assert.equal(decoded.residents.find((r) => r.directoryCode === '001')?.areaCode, '211');
    assert.equal(decoded.residents.find((r) => r.directoryCode === '002')?.areaCode, '912');
  });

  test("restore updates the gate's floor when snapshot floor is valid", async () => {
    const syn = syntheticGate();
    const bufs = {
      names: Buffer.from(syn.names),
      phone: Buffer.from(syn.phone),
      cards: Buffer.from(syn.cards),
      areaCodeMode: syn.areaCodeMode,
    };
    const dirStart = namesLayout(bufs.names, bufs.areaCodeMode).directoryOffset;
    bufs.names.fill(0xff, dirStart);
    bufs.phone.fill(0xff);
    bufs.cards.fill(0xff);
    writeResidentEntry(bufs, 0, {
      code: '001',
      name: 'FLOOR RESIDENT',
      phone: '555-0100',
      entryCode: '1234',
      sec: 2,
      elev: 1,
      floor: 5,
    });
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      buffersToFiles(bufs),
      bufs.areaCodeMode,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const portal = makeLivePortal({
      areaCodesLabel: '255 Area Codes',
      overrides: {
        residents: [
          makePortalResident({
            id: 'r1',
            name: 'FLOOR UPDATED',
            areaCode: '',
            phone: '555-0100',
            directoryCode: '001',
            entryCode: '1234',
            securityLevel: '02',
            elevatorRefno: '1',
            floor: '9',
          }),
        ],
      },
    });
    const { snapshotId } = await seedSnapshot(srv.store, GATE_PHONE, ENTRY_ID_A, bufs, portal, {
      status: 'partial_apply',
    });
    const res = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${snapshotId}/restore`,
      {},
    );
    assert.equal(res.status, 200, res.raw);
    const notRestored = res.body.notRestored as string[];
    assert.equal(
      notRestored.some((entry) => entry.includes('001') && /floor/i.test(entry)),
      false,
      `did not expect floor in notRestored: ${JSON.stringify(notRestored)}`,
    );
    const adapter = dk.getFamilyAdapter('series30');
    const work = await dk.readCacheFiles(srv.store, GATE_PHONE);
    const decoded = adapter.directory.decodeWorking(
      dk.extractFiles(adapter, work, 'data'),
      dk.extractMode(adapter, work, 'data'),
    );
    const resident = decoded.residents.find((r) => r.directoryCode === '001');
    assert.equal(resident?.floor, 9);
    assert.equal(resident?.name, 'FLOOR UPDATED');
  });

  test('Y-4: restore writes both 0x0B2 and 0x013 mirror when changing or clearing relay 1 range and ignores mirror in extraHeaderBytes', async () => {
    const makeGate = (from: [number, number], to: [number, number], mirror: [number, number]) => {
      const syn = syntheticGate();
      const bufs: BoardBuffers = {
        names: Buffer.from(syn.names),
        phone: Buffer.from(syn.phone),
        cards: Buffer.from(syn.cards),
        areaCodeMode: syn.areaCodeMode,
      };
      const dirStart = namesLayout(bufs.names, bufs.areaCodeMode).directoryOffset;
      bufs.names.fill(0xff, dirStart);
      bufs.phone.fill(0xff);
      bufs.cards.fill(0xff);
      writeRawSettingBytes(bufs, 0, [1, 2, 3, 4]);
      bufs.names.set(from, 0xb0);
      bufs.names.set(to, 0xb2);
      bufs.names.set(mirror, 0x13);
      return applyBoardSettings(bufs, {
        talkTime: '60',
        relay0Time: '5',
        relay1Time: '7',
        relay2Time: '8',
        systemMessage: 'WELCOME',
        systemInstruction: 'ENTER CODE',
      });
    };
    const bufs = makeGate([0x10, 0x00], [0x50, 0x00], [0x12, 0x34]);
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      buffersToFiles(bufs),
      bufs.areaCodeMode,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const portalChange = makeLivePortal({ areaCodesLabel: '255 Area Codes' });
    const r1Change = portalChange.systemInfo.relays.find((r) => r.relayIndex === 1);
    assert.ok(r1Change);
    r1Change.entryCodeFrom = '2000';
    r1Change.entryCodeTo = '6000';
    const { snapshotId: changeId } = await seedSnapshot(
      srv.store,
      GATE_PHONE,
      ENTRY_ID_A,
      bufs,
      portalChange,
      { status: 'partial_apply' },
    );
    const changeRes = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${changeId}/restore`,
      {},
    );
    assert.equal(changeRes.status, 200, changeRes.raw);
    assert.equal(
      (changeRes.body.notRestored as string[]).includes('extraHeaderBytes'),
      false,
      changeRes.raw,
    );
    const adapter = dk.getFamilyAdapter('series30');
    const afterChange = dk.extractFiles(
      adapter,
      await dk.readCacheFiles(srv.store, GATE_PHONE),
      'data',
    )['names.bin'];
    assert.ok(Buffer.isBuffer(afterChange));
    assert.equal(afterChange.subarray(0xb2, 0xb4).toString('hex'), '6000');
    assert.equal(afterChange.subarray(0x13, 0x15).toString('hex'), '6000');

    // Clearing the range clears both 0x0B2 and 0x013 to FF FF.
    const portalClear = makeLivePortal({ areaCodesLabel: '255 Area Codes' });
    const r1Clear = portalClear.systemInfo.relays.find((r) => r.relayIndex === 1);
    assert.ok(r1Clear);
    r1Clear.entryCodeFrom = '';
    r1Clear.entryCodeTo = '';
    const { snapshotId: clearId } = await seedSnapshot(
      srv.store,
      GATE_PHONE,
      ENTRY_ID_A,
      bufs,
      portalClear,
      { status: 'partial_apply' },
    );
    const clearRes = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${clearId}/restore`,
      {},
    );
    assert.equal(clearRes.status, 200, clearRes.raw);
    const afterClear = dk.extractFiles(
      adapter,
      await dk.readCacheFiles(srv.store, GATE_PHONE),
      'data',
    )['names.bin'];
    assert.ok(Buffer.isBuffer(afterClear));
    assert.equal(afterClear.subarray(0xb2, 0xb4).toString('hex'), 'ffff');
    assert.equal(afterClear.subarray(0x13, 0x15).toString('hex'), 'ffff');
  });

  test('Y-12 and Y-13: restore reserves kept area-code slots first, reuses unused 10-slot entries only when needed, and refuses 409 when kept numbers cannot fit', async () => {
    const base10 = (areaCodes: string[]) => {
      const syn = syntheticGate();
      const converted = dk.convertAreaCodeMode(
        {
          names: Buffer.from(syn.names),
          phone: Buffer.from(syn.phone),
          cards: Buffer.from(syn.cards),
          areaCodeMode: syn.areaCodeMode,
        },
        10,
      );
      const dirStart = namesLayout(converted.names, 10).directoryOffset;
      const areaOff = namesLayout(converted.names, 10).areaCodeOffset;
      converted.names.fill(0xff, dirStart);
      converted.names.fill(0xff, areaOff, areaOff + 20);
      converted.phone.fill(0xff);
      converted.cards.fill(0xff);
      writeRawSettingBytes(converted, 0, [1, 2, 3, 4]);
      areaCodes.forEach((ac, idx) => {
        Buffer.from(ac.padStart(4, 'f'), 'hex').copy(converted.names, areaOff + idx * 2);
      });
      return applyBoardSettings(converted, {
        talkTime: '60',
        relay0Time: '5',
        relay1Time: '7',
        relay2Time: '8',
        systemMessage: 'WELCOME',
        systemInstruction: 'ENTER CODE',
      });
    };

    // Case 1 (Y-12, A R5-5): keepPrior fallback must preserve vendor 900's board-only area code when 10 restored residents fill slots.
    const ac10 = Array.from({ length: 10 }, (_, i) => String(201 + i));
    let bufs1 = base10(ac10);
    writeResidentEntry(bufs1, 0, {
      code: '900',
      name: 'VENDOR KEEP',
      vendor: true,
      entryCode: '9000',
      sec: 1,
      elev: 1,
    });
    bufs1 = dk.applyResidentEdit(bufs1, {
      directoryCode: '900',
      areaCode: '201',
      phone: '5550199',
    });
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      buffersToFiles(bufs1),
      10,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const snap1 = makeLivePortal({
      areaCodesLabel: '10 Area Codes',
      overrides: {
        residents: Array.from({ length: 10 }, (_, i) =>
          makePortalResident({
            id: `r-${i}`,
            directoryCode: String(i + 1).padStart(3, '0'),
            name: `RES ${i}`,
            areaCode: String(301 + i),
            phone: '555-0100',
            entryCode: String(1000 + i),
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [],
          }),
        ),
        vendors: [
          makePortalVendor({
            id: 'v-keep',
            name: 'VENDOR KEEP',
            directoryCode: '900',
            entryCode: '9000',
            securityLevel: '', // unrepresentable on MemPLUS -> keepPrior fallback
            elevatorRefno: '',
            cards: [],
          }),
        ],
      },
    });
    const { snapshotId: snap1Id } = await seedSnapshot(
      srv.store,
      GATE_PHONE,
      ENTRY_ID_A,
      bufs1,
      snap1,
      { status: 'partial_apply' },
    );
    const res1 = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${snap1Id}/restore`,
      {},
    );
    assert.equal(res1.status, 200, res1.raw);
    const adapter = dk.getFamilyAdapter('series30');
    const decoded1 = adapter.directory.decodeWorking(
      dk.extractFiles(adapter, await dk.readCacheFiles(srv.store, GATE_PHONE), 'data'),
      10,
    );
    assert.equal(decoded1.residents.find((r) => r.directoryCode === '900')?.areaCode, '201');
    assert.equal(decoded1.residents.find((r) => r.directoryCode === '900')?.phone, '555-0199');
    assert.equal(decoded1.areaCodes.length, 10);

    // Case 2 (Y-13, N R-5): full 10-slot gate (201..210) restoring 10-slot snapshot using 301..305 + kept 205 reuses unused slots and keeps 205 in slot 4.
    let bufs2 = base10(ac10);
    writeResidentEntry(bufs2, 0, {
      code: '050',
      name: 'KEEP SLOT 4',
      entryCode: '5050',
      sec: 1,
      elev: 1,
    });
    bufs2 = dk.applyResidentEdit(bufs2, {
      directoryCode: '050',
      areaCode: '205',
      phone: '5550150',
    });
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      buffersToFiles(bufs2),
      10,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const snap2 = makeLivePortal({
      areaCodesLabel: '10 Area Codes',
      overrides: {
        residents: [
          ...Array.from({ length: 5 }, (_, i) =>
            makePortalResident({
              id: `rn-${i}`,
              directoryCode: String(i + 1).padStart(3, '0'),
              name: `NEW ${i}`,
              areaCode: String(301 + i),
              phone: '555-0100',
              entryCode: String(2000 + i),
              securityLevel: '01',
              elevatorRefno: '1',
              cards: [],
            }),
          ),
          makePortalResident({
            id: 'r-050',
            directoryCode: '050',
            name: 'KEEP SLOT 4',
            areaCode: '205',
            phone: '555-0150',
            entryCode: '5050',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [],
          }),
        ],
      },
    });
    const { snapshotId: snap2Id } = await seedSnapshot(
      srv.store,
      GATE_PHONE,
      ENTRY_ID_A,
      bufs2,
      snap2,
      { status: 'partial_apply' },
    );
    const res2 = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${snap2Id}/restore`,
      {},
    );
    assert.equal(res2.status, 200, res2.raw);
    const decoded2 = adapter.directory.decodeWorking(
      dk.extractFiles(adapter, await dk.readCacheFiles(srv.store, GATE_PHONE), 'data'),
      10,
    );
    assert.deepEqual(
      decoded2.areaCodes,
      ['301', '302', '303', '304', '205', '305', '207', '208', '209', '210'],
      'reuses only slots needed for 301..305; keeps 205 in slot 4 and leaves unused slots 6..9 untouched',
    );
    for (let i = 0; i < 5; i++) {
      assert.equal(
        decoded2.residents.find((r) => r.directoryCode === String(i + 1).padStart(3, '0'))
          ?.areaCode,
        String(301 + i),
      );
    }

    // Case 3 (Y-12): shrinking 255 -> 10 when 11 kept rows need 11 distinct area codes refuses 409 naming the person, saving nothing.
    const syn255 = syntheticGate();
    const bufs3: BoardBuffers = {
      names: Buffer.from(syn255.names),
      phone: Buffer.from(syn255.phone),
      cards: Buffer.from(syn255.cards),
      areaCodeMode: 255,
    };
    const dir3 = namesLayout(bufs3.names, 255).directoryOffset;
    const area3 = namesLayout(bufs3.names, 255).areaCodeOffset;
    bufs3.names.fill(0xff, dir3);
    bufs3.phone.fill(0xff);
    bufs3.cards.fill(0xff);
    writeRawSettingBytes(bufs3, 0, [1, 2, 3, 4]);
    for (let i = 0; i < 11; i++) {
      Buffer.from(String(401 + i).padStart(4, 'f'), 'hex').copy(bufs3.names, area3 + i * 2);
      writeResidentEntry(bufs3, i, {
        code: String(900 + i),
        name: `VENDOR ${i}`,
        vendor: true,
        phone: `55501${String(i).padStart(2, '0')}`,
        entryCode: String(9000 + i),
        sec: 1,
        elev: 1,
      });
      bufs3.phone[i * 10 + 2] = i;
    }
    const ready3 = applyBoardSettings(bufs3, {
      talkTime: '60',
      relay0Time: '5',
      relay1Time: '7',
      relay2Time: '8',
      systemMessage: 'WELCOME',
      systemInstruction: 'ENTER CODE',
    });
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      buffersToFiles(ready3),
      255,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const snap3 = makeLivePortal({
      areaCodesLabel: '10 Area Codes',
      overrides: {
        vendors: Array.from({ length: 11 }, (_, i) =>
          makePortalVendor({
            id: `v-${i}`,
            name: `VENDOR ${i}`,
            directoryCode: String(900 + i),
            entryCode: String(9000 + i),
            securityLevel: '', // keepPrior fallback for all 11 vendors
            elevatorRefno: '',
            cards: [],
          }),
        ),
      },
    });
    const { snapshotId: snap3Id } = await seedSnapshot(
      srv.store,
      GATE_PHONE,
      ENTRY_ID_A,
      ready3,
      snap3,
      { status: 'partial_apply' },
    );
    const res3 = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${snap3Id}/restore`,
      {},
    );
    assert.equal(res3.status, 409, res3.raw);
    assert.match(res3.raw, /Vendor 910/i);
    const afterRefusal = await dk.readCacheFiles(srv.store, GATE_PHONE);
    assert.equal(dk.extractMode(adapter, afterRefusal, 'data'), 255);
    assert.equal(
      dk.extractFiles(adapter, afterRefusal, 'data')['names.bin']?.equals(ready3.names),
      true,
    );
  });

  test('Y-13: restore lists people whose snapshot row has a note and who are not on the board now, without note text', async () => {
    const syn = syntheticGate();
    let bufs: BoardBuffers = {
      names: Buffer.from(syn.names),
      phone: Buffer.from(syn.phone),
      cards: Buffer.from(syn.cards),
      areaCodeMode: syn.areaCodeMode,
    };
    const dirStart = namesLayout(bufs.names, bufs.areaCodeMode).directoryOffset;
    bufs.names.fill(0xff, dirStart);
    bufs.phone.fill(0xff);
    bufs.cards.fill(0xff);
    writeRawSettingBytes(bufs, 0, [1, 2, 3, 4]);
    writeResidentEntry(bufs, 0, {
      code: '001',
      name: 'ALREADY HERE',
      phone: '5550101',
      entryCode: '1111',
      sec: 1,
      elev: 1,
      cards: [101],
    });
    bufs = applyBoardSettings(bufs, {
      talkTime: '60',
      relay0Time: '5',
      relay1Time: '7',
      relay2Time: '8',
      systemMessage: 'WELCOME',
      systemInstruction: 'ENTER CODE',
    });
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      buffersToFiles(bufs),
      bufs.areaCodeMode,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const portal = makeLivePortal({
      areaCodesLabel: '255 Area Codes',
      overrides: {
        residents: [
          makePortalResident({
            id: 'r1',
            directoryCode: '001',
            name: 'ALREADY HERE',
            phone: '555-0101',
            entryCode: '1111',
            securityLevel: '01',
            elevatorRefno: '1',
            notes: 'SECRET-PRESENT-NOTE',
            cards: [
              portalCard('00101', 'SECRET-PRESENT-CARD-NOTE'),
              portalCard('00102', 'SECRET-MISSING-CARD-NOTE'),
            ],
          }),
          makePortalResident({
            id: 'r2',
            directoryCode: '010',
            name: 'MISSING RESIDENT',
            phone: '555-0110',
            entryCode: '2222',
            securityLevel: '01',
            elevatorRefno: '1',
            notes: 'SECRET-RESIDENT-NOTE',
            cards: [
              portalCard('00788', 'SECRET-RESIDENT-CARD-NOTE'),
              portalCard('00789', null),
              portalCard('00790', '   '),
            ],
          }),
        ],
        vendors: [
          makePortalVendor({
            id: 'v1',
            directoryCode: '905',
            name: 'MISSING VENDOR',
            entryCode: '9005',
            securityLevel: '01',
            elevatorRefno: '1',
            notes: 'SECRET-VENDOR-NOTE',
            cards: [portalCard('00905', 'SECRET-VENDOR-CARD-NOTE')],
          }),
        ],
      },
    });
    const { snapshotId } = await seedSnapshot(srv.store, GATE_PHONE, ENTRY_ID_A, bufs, portal, {
      status: 'partial_apply',
    });
    const res = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${snapshotId}/restore`,
      {},
    );
    assert.equal(res.status, 200, res.raw);
    const notRestored = res.body.notRestored as string[];
    assert.ok(notRestored.includes('Resident 010: note was not restored.'), res.raw);
    assert.ok(notRestored.includes('Resident 010: card 00788 note was not restored.'), res.raw);
    assert.ok(notRestored.includes('Vendor 905: note was not restored.'), res.raw);
    assert.ok(notRestored.includes('Vendor 905: card 00905 note was not restored.'), res.raw);
    assert.ok(notRestored.includes('Resident 001: card 00102 note was not restored.'), res.raw);
    assert.equal(
      notRestored.some((line) => line.includes('00789') || line.includes('00790')),
      false,
      `null/blank card notes must not be reported: ${JSON.stringify(notRestored)}`,
    );
    assert.equal(
      notRestored.some(
        (line) => line.includes('Resident 001: note') || line.includes('card 00101'),
      ),
      false,
      `present resident 001 owner note and present card 00101 must not be listed: ${JSON.stringify(notRestored)}`,
    );
    for (const secret of [
      'SECRET-PRESENT-NOTE',
      'SECRET-PRESENT-CARD-NOTE',
      'SECRET-MISSING-CARD-NOTE',
      'SECRET-RESIDENT-NOTE',
      'SECRET-RESIDENT-CARD-NOTE',
      'SECRET-VENDOR-NOTE',
      'SECRET-VENDOR-CARD-NOTE',
    ]) {
      assert.equal(res.raw.includes(secret), false, `leaked note text: ${secret}`);
    }
  });

  test('Z-7: ordinary non-cloud gate PUT /settings saves relay 1 range edit, clear, and return to original with stale and FF FF mirrors', async () => {
    const adapter = dk.getFamilyAdapter('series30');
    await srv.call('PUT', `/api/gates/${GATE_PHONE}/prefs`, {
      ...(await srv.call('GET', `/api/gates/${GATE_PHONE}/prefs`)).body,
      dkCloudEnabled: false,
    });
    for (const [label, mirror] of [
      ['stale', [0x12, 0x34]],
      ['FF FF', [0xff, 0xff]],
    ] as const) {
      const syn = syntheticGate();
      const base: BoardBuffers = {
        names: Buffer.from(syn.names),
        phone: Buffer.from(syn.phone),
        cards: Buffer.from(syn.cards),
        areaCodeMode: syn.areaCodeMode,
      };
      writeRawSettingBytes(base, 0, [1, 2, 3, 4]);
      base.names.set([0x10, 0x00], 0xb0);
      base.names.set([0x50, 0x00], 0xb2);
      base.names.set(mirror, 0x13);
      await dk.applyPull(
        srv.store,
        GATE_PHONE,
        buffersToFiles(base),
        base.areaCodeMode,
        new Date('2026-12-30T00:00:00.000Z'),
      );
      for (const changes of [
        { relay1EntryCodeRangeFrom: '1000', relay1EntryCodeRangeTo: '4500' },
        { relay1EntryCodeRangeFrom: '', relay1EntryCodeRangeTo: '' },
        { relay1EntryCodeRangeFrom: '1000', relay1EntryCodeRangeTo: '5000' },
      ]) {
        const res = await srv.call('PUT', `/api/gates/${GATE_PHONE}/settings`, changes);
        assert.equal(res.status, 200, `${label} ${JSON.stringify(changes)}: ${res.raw}`);
      }
      const after = dk.extractFiles(
        adapter,
        await dk.readCacheFiles(srv.store, GATE_PHONE),
        'data',
      )['names.bin'];
      assert.ok(Buffer.isBuffer(after));
      assert.equal(
        after.equals(base.names),
        true,
        `${label}: returning to original must restore exact base names.bin bytes`,
      );
    }
  });

  test('Z-11: full 255->10 shrink, area-only non-blank row, single-owner cards, and seeded restore property', async () => {
    const adapter = dk.getFamilyAdapter('series30');
    const makeBase = (mode: 10 | 255, memPlus: boolean, areaCodes: string[]) => {
      const syn = syntheticGate();
      const raw: BoardBuffers = {
        names: Buffer.from(syn.names),
        phone: Buffer.from(syn.phone),
        cards: Buffer.from(syn.cards),
        areaCodeMode: syn.areaCodeMode,
      };
      const bufs = mode === 10 ? dk.convertAreaCodeMode(raw, 10) : raw;
      const layout = namesLayout(bufs.names, mode);
      bufs.names.fill(0xff, layout.directoryOffset);
      bufs.names.fill(
        0xff,
        layout.areaCodeOffset,
        layout.areaCodeOffset + layout.areaCodeSlots * 2,
      );
      bufs.phone.fill(0xff);
      bufs.cards.fill(0xff);
      writeRawSettingBytes(bufs, 0, [1, 2, 3, 4]);
      bufs.names[0xfb] = memPlus ? 0x01 : 0x00;
      areaCodes.forEach((ac, idx) => {
        if (idx < layout.areaCodeSlots) {
          Buffer.from(ac.padStart(4, 'f'), 'hex').copy(bufs.names, layout.areaCodeOffset + idx * 2);
        }
      });
      return applyBoardSettings(bufs, {
        talkTime: '60',
        relay0Time: '5',
        relay1Time: '7',
        relay2Time: '8',
        systemMessage: 'WELCOME',
        systemInstruction: 'ENTER CODE',
      });
    };

    // R6-8: full 255-slot table shrinking to 10 slots with a brand-new area code '555'.
    const full255 = Array.from({ length: 255 }, (_, i) => String(200 + i));
    const bufsShrink = makeBase(255, true, full255);
    writeResidentEntry(bufsShrink, 0, {
      code: '001',
      name: 'NO AREA',
      phone: '5550101',
      entryCode: '1111',
      sec: 1,
      elev: 1,
    });
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      buffersToFiles(bufsShrink),
      255,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const snapShrink = makeLivePortal({
      areaCodesLabel: '10 Area Codes',
      overrides: {
        residents: [
          makePortalResident({
            id: 'r1',
            directoryCode: '001',
            name: 'NOW 555',
            areaCode: '555',
            phone: '555-0101',
            entryCode: '1111',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [],
          }),
        ],
      },
    });
    const { snapshotId: shrinkId } = await seedSnapshot(
      srv.store,
      GATE_PHONE,
      ENTRY_ID_A,
      bufsShrink,
      snapShrink,
      { status: 'partial_apply' },
    );
    const shrinkRes = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${shrinkId}/restore`,
      {},
    );
    assert.equal(shrinkRes.status, 200, shrinkRes.raw);
    const shrinkAfter = await dk.readCacheFiles(srv.store, GATE_PHONE);
    assert.equal(dk.extractMode(adapter, shrinkAfter, 'data'), 10);
    const shrinkDecoded = adapter.directory.decodeWorking(
      dk.extractFiles(adapter, shrinkAfter, 'data'),
      10,
    );
    assert.equal(shrinkDecoded.residents.find((r) => r.directoryCode === '001')?.areaCode, '555');

    // R6-9: base row 003 with only area code '555' and default access is NOT blank in cloud restore.
    let bufsAreaOnly = makeBase(255, true, ['555']);
    writeResidentEntry(bufsAreaOnly, 0, {
      code: '003',
      name: '',
      entryCode: '',
      sec: 1,
      elev: 1,
    });
    bufsAreaOnly = dk.applyResidentEdit(bufsAreaOnly, { directoryCode: '003', areaCode: '555' });
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      buffersToFiles(bufsAreaOnly),
      255,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const snapOmit = makeLivePortal({
      areaCodesLabel: '255 Area Codes',
      overrides: { residents: [], vendors: [] },
    });
    const { snapshotId: omitId } = await seedSnapshot(
      srv.store,
      GATE_PHONE,
      ENTRY_ID_A,
      bufsAreaOnly,
      snapOmit,
      { status: 'partial_apply' },
    );
    const omitRes = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${omitId}/restore`,
      {},
    );
    assert.equal(omitRes.status, 200, omitRes.raw);
    const omitDecoded = adapter.directory.decodeWorking(
      dk.extractFiles(adapter, await dk.readCacheFiles(srv.store, GATE_PHONE), 'data'),
      255,
    );
    assert.equal(
      omitDecoded.residents.some((r) => r.directoryCode === '003'),
      false,
      'area-only row 003 is content under DK Cloud rule and must not be kept as a blank code',
    );

    // R6-10 / O R-5: kept vendor 900 holds 00500; snapshot gives 00500 to resident 001.
    const bufsDupCard = makeBase(255, true, []);
    writeResidentEntry(bufsDupCard, 0, {
      code: '900',
      name: 'VENDOR KEEP',
      vendor: true,
      entryCode: '9000',
      sec: 1,
      elev: 1,
      cards: [500],
    });
    await dk.applyPull(
      srv.store,
      GATE_PHONE,
      buffersToFiles(bufsDupCard),
      255,
      new Date('2026-12-30T00:00:00.000Z'),
    );
    const snapDupCard = makeLivePortal({
      areaCodesLabel: '255 Area Codes',
      overrides: {
        residents: [
          makePortalResident({
            id: 'r1',
            directoryCode: '001',
            name: 'ALICE',
            phone: '555-0101',
            entryCode: '1111',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [portalCard('00500', '')],
          }),
        ],
        vendors: [
          makePortalVendor({
            id: 'v1',
            directoryCode: '900',
            name: 'VENDOR KEEP',
            entryCode: '9000',
            securityLevel: '', // unrepresentable on MemPLUS -> kept
            elevatorRefno: '',
            cards: [],
          }),
        ],
      },
    });
    const { snapshotId: dupCardId } = await seedSnapshot(
      srv.store,
      GATE_PHONE,
      ENTRY_ID_A,
      bufsDupCard,
      snapDupCard,
      { status: 'partial_apply' },
    );
    const dupCardRes = await srv.call(
      'POST',
      `/api/gates/${GATE_PHONE}/cloud-snapshots/${dupCardId}/restore`,
      {},
    );
    assert.equal(dupCardRes.status, 200, dupCardRes.raw);
    const dupDecoded = adapter.directory.decodeWorking(
      dk.extractFiles(adapter, await dk.readCacheFiles(srv.store, GATE_PHONE), 'data'),
      255,
    );
    const owners500 = dupDecoded.cards.filter((c) => c.cardNumber === '00500');
    assert.equal(
      owners500.length,
      1,
      `expected single owner for 00500: ${JSON.stringify(owners500)}`,
    );
    assert.equal(owners500[0]?.directoryCode, '900');
    assert.ok(
      (dupCardRes.body.notRestored as string[]).some(
        (line) => line.includes('00500') && line.includes('001'),
      ),
      dupCardRes.raw,
    );

    // Fixed-seed property test: random boards and snapshots with overlapping cards, unrepresentable levels, full tables.
    let seed = 0x20261230;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const pick = <T>(arr: readonly T[]): T => arr[rand() % arr.length] as T;
    const cardPool = ['00100', '00101', '00102', '00103', '00104', '00105'];
    const acPool = Array.from({ length: 14 }, (_, i) => String(300 + i));

    for (let trial = 0; trial < 30; trial++) {
      const baseMode = pick([10, 255] as const);
      const snapMode = pick([10, 255] as const);
      const memPlus = rand() % 2 === 0;
      const baseAreaCodes =
        baseMode === 255 && trial % 3 === 0 ? full255 : acPool.slice(0, baseMode === 10 ? 10 : 12);
      let base = makeBase(baseMode, memPlus, baseAreaCodes);
      const ownerCodes = ['001', '002', '003', '900', '901'];
      const usedBaseCards = new Set<string>();
      const usedBaseEntryCodes = new Set<string>();
      let idx = 0;
      for (const code of ownerCodes) {
        if (rand() % 3 === 0) continue;
        const isVendor = Number(code) >= 900;
        const entryCode = String(1000 + idx);
        usedBaseEntryCodes.add(entryCode);
        const rawCards: number[] = [];
        for (let c = 0; c < 2; c++) {
          if (rand() % 2 !== 0) continue;
          const cn = pick(cardPool);
          if (usedBaseCards.has(cn)) continue;
          usedBaseCards.add(cn);
          rawCards.push(Number(cn));
        }
        writeResidentEntry(base, idx, {
          code,
          name: `${isVendor ? 'V' : 'R'}${code}`,
          vendor: isVendor,
          entryCode,
          sec: memPlus ? 1 : 0,
          elev: memPlus ? 1 : 0,
          cards: rawCards,
        });
        const ac = rand() % 2 === 0 ? pick(baseAreaCodes) : '';
        base = dk.applyResidentEdit(base, {
          directoryCode: code,
          phone: `55501${String(idx).padStart(2, '0')}`,
          areaCode: ac,
        });
        idx += 1;
      }
      if (rand() % 2 === 0) {
        const rawCard = pick(cardPool);
        if (!usedBaseCards.has(rawCard)) {
          usedBaseCards.add(rawCard);
          writeUnassignedCard(base, Number(rawCard));
        }
      }
      await dk.applyPull(
        srv.store,
        GATE_PHONE,
        buffersToFiles(base),
        baseMode,
        new Date('2026-12-30T00:00:00.000Z'),
      );
      const snapResidents = ['001', '002', '003', '004']
        .filter(() => rand() % 3 !== 0)
        .map((code, rIdx) => {
          const level = pick(['', '00', '01', '02'] as const);
          const elev = level === '' ? '' : pick(['', '1'] as const);
          return makePortalResident({
            id: `sr-${trial}-${rIdx}`,
            directoryCode: code,
            name: `SR${code}`,
            areaCode: rand() % 2 === 0 ? pick(acPool) : '',
            phone: `555-02${String(rIdx).padStart(2, '0')}`,
            entryCode: String(2000 + rIdx),
            securityLevel: level,
            elevatorRefno: elev,
            cards: Array.from({ length: rand() % 3 }, () => portalCard(pick(cardPool), '')),
          });
        });
      const snapVendors = ['900', '901']
        .filter(() => rand() % 3 !== 0)
        .map((code, vIdx) => {
          const level = pick(['', '01'] as const);
          const elev = level === '' ? '' : '1';
          return makePortalVendor({
            id: `sv-${trial}-${vIdx}`,
            directoryCode: code,
            name: `SV${code}`,
            entryCode: String(3000 + vIdx),
            securityLevel: level,
            elevatorRefno: elev,
            cards: Array.from({ length: rand() % 3 }, () => portalCard(pick(cardPool), '')),
          });
        });
      const snap = makeLivePortal({
        areaCodesLabel: snapMode === 10 ? '10 Area Codes' : '255 Area Codes',
        overrides: { residents: snapResidents, vendors: snapVendors },
      });
      const { snapshotId } = await seedSnapshot(srv.store, GATE_PHONE, ENTRY_ID_A, base, snap, {
        status: 'partial_apply',
      });
      const res = await srv.call(
        'POST',
        `/api/gates/${GATE_PHONE}/cloud-snapshots/${snapshotId}/restore`,
        {},
      );
      const after = await dk.readCacheFiles(srv.store, GATE_PHONE);
      const afterFiles = dk.extractFiles(adapter, after, 'data');
      const afterMode = dk.extractMode(adapter, after, 'data');
      if (res.status === 409) {
        assert.equal(afterMode, baseMode, `trial ${trial}: 409 must leave mode unchanged`);
        assert.equal(
          afterFiles['names.bin']?.equals(base.names),
          true,
          `trial ${trial}: 409 must leave names.bin unchanged`,
        );
        assert.equal(
          afterFiles['phone.bin']?.equals(base.phone),
          true,
          `trial ${trial}: 409 must leave phone.bin unchanged`,
        );
        assert.equal(
          afterFiles['cards.bin']?.equals(base.cards),
          true,
          `trial ${trial}: 409 must leave cards.bin unchanged`,
        );
      } else {
        assert.equal(res.status, 200, `trial ${trial}: ${res.raw}`);
        const decoded = adapter.directory.decodeWorking(afterFiles, afterMode);
        const seenCards = new Set<string>();
        for (const card of decoded.cards) {
          assert.equal(
            seenCards.has(card.cardNumber),
            false,
            `trial ${trial}: duplicate card ${card.cardNumber} in ${JSON.stringify(decoded.cards)}`,
          );
          seenCards.add(card.cardNumber);
        }
        const rt = adapter.directory.checkRoundTrip(afterFiles, afterMode);
        assert.equal(
          rt.ok,
          true,
          `trial ${trial}: round-trip failed: ${JSON.stringify(rt.problems)}`,
        );
      }
    }
  });

  test('runtime job, preview and cache replies match OpenAPI', async () => {
    const spec = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'docs7', 'openapi.json'), 'utf8'),
    ) as Record<string, unknown>;
    const resolveRef = (ref: string): Record<string, unknown> => {
      let cur: unknown = spec;
      for (const part of ref.replace(/^#\//, '').split('/')) {
        assert.ok(cur && typeof cur === 'object' && part in cur, `unresolved ref ${ref}`);
        cur = (cur as Record<string, unknown>)[part];
      }
      return cur as Record<string, unknown>;
    };
    const validate = (schemaInput: Record<string, unknown>, value: unknown, ptr: string): void => {
      const schema =
        typeof schemaInput.$ref === 'string' ? resolveRef(schemaInput.$ref) : schemaInput;
      if (Array.isArray(schema.anyOf)) {
        const matched = (schema.anyOf as Record<string, unknown>[]).some((sub) => {
          try {
            validate(sub, value, ptr);
            return true;
          } catch {
            return false;
          }
        });
        assert.ok(matched, `${ptr} did not match anyOf schema`);
        return;
      }
      if ('const' in schema) {
        assert.deepEqual(value, schema.const, `${ptr} must equal ${String(schema.const)}`);
      }
      if (Array.isArray(schema.enum)) {
        assert.ok(
          schema.enum.includes(value),
          `${ptr} value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`,
        );
      }
      const allowedTypes = Array.isArray(schema.type)
        ? (schema.type as string[])
        : typeof schema.type === 'string'
          ? [schema.type]
          : [];
      if (allowedTypes.length > 0) {
        const actual =
          value === null
            ? 'null'
            : Array.isArray(value)
              ? 'array'
              : typeof value === 'number' && Number.isInteger(value)
                ? 'integer'
                : typeof value;
        const ok =
          allowedTypes.includes(actual) ||
          (actual === 'integer' && allowedTypes.includes('number'));
        assert.ok(ok, `${ptr} expected type ${allowedTypes.join('|')}, got ${actual}`);
      }
      if (typeof value === 'string' && typeof schema.pattern === 'string') {
        assert.match(value, new RegExp(schema.pattern), `${ptr} failed pattern ${schema.pattern}`);
      }
      if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
        value.forEach((item, idx) =>
          validate(schema.items as Record<string, unknown>, item, `${ptr}[${idx}]`),
        );
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const obj = value as Record<string, unknown>;
        for (const req of (schema.required as string[] | undefined) ?? []) {
          assert.ok(req in obj, `${ptr} missing required property "${req}"`);
        }
        const props =
          (schema.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
        for (const [k, v] of Object.entries(obj)) {
          if (v === undefined) continue;
          if (k in props) {
            validate(props[k] as Record<string, unknown>, v, `${ptr}.${k}`);
          } else if (
            schema.additionalProperties &&
            typeof schema.additionalProperties === 'object'
          ) {
            validate(schema.additionalProperties as Record<string, unknown>, v, `${ptr}.${k}`);
          } else if (schema.additionalProperties === false) {
            assert.fail(`${ptr} has unexpected property "${k}"`);
          }
        }
      }
    };

    const enabled = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    assert.equal(enabled.status, 200, enabled.raw);
    const syn = syntheticGate();
    await seedSnapshot(srv.store, GATE_PHONE, ENTRY_ID_A, syn, makePortalContentFixture(), {
      status: 'partial_apply',
    });
    await dk.setPrefs(srv.store, GATE_PHONE, {
      tracker: { enabled: true, tracker1: false, tracker2: false },
    });

    const jobRes = await srv.call('GET', `/api/gates/${GATE_PHONE}/job`);
    assert.equal(jobRes.status, 200, jobRes.raw);
    const sendPreviewRes = await srv.call('GET', `/api/gates/${GATE_PHONE}/send`);
    assert.equal(sendPreviewRes.status, 200, sendPreviewRes.raw);
    const cacheRes = await srv.call('GET', `/api/gates/${GATE_PHONE}/working-copy`);
    assert.equal(cacheRes.status, 200, cacheRes.raw);

    assert.equal(cacheRes.body.portalReconcilePending, true);
    assert.equal(sendPreviewRes.body.portalReconcilePending, true);
    assert.equal(sendPreviewRes.body.clockWarning, true);

    validate(resolveRef('#/components/schemas/Job'), jobRes.body, 'Job');
    validate(resolveRef('#/components/schemas/SendPreview'), sendPreviewRes.body, 'SendPreview');
    validate(resolveRef('#/components/schemas/Cache'), cacheRes.body, 'Cache');

    // Verify all three cloud error codes, recovery, and conflicts validate against Job.
    for (const code of ['CLOUD_STATE_CONFLICT', 'CLOUD_PARTIAL_APPLY', 'CLOUD_TRANSMIT_UNKNOWN']) {
      validate(
        resolveRef('#/components/schemas/Job'),
        {
          state: 'failed',
          what: 'send',
          log: ['failed'],
          percent: null,
          phase: null,
          error: 'cloud error',
          errorCode: code,
          recovery: 'retry',
          conflicts: [{ kind: 'resident', directoryCode: '001', fields: ['phone'] }],
        },
        `Job(${code})`,
      );
    }

    // Verify OpenAPI declares 503 CLOUD_WEB_UNAVAILABLE on Send and 409 SEND_UNSUPPORTED_DK_CLOUD on Send + local-sync/begin.
    const paths = spec.paths as Record<string, Record<string, Record<string, unknown>>>;
    const sendPostResp = paths['/api/gates/{phone}/send']?.post?.responses as Record<
      string,
      Record<string, unknown>
    >;
    assert.match(String(sendPostResp['503']?.description), /CLOUD_WEB_UNAVAILABLE/);
    assert.match(String(sendPostResp['409']?.description), /SEND_UNSUPPORTED_DK_CLOUD/);
    const localBeginResp = paths['/api/gates/{phone}/local-sync/begin']?.post?.responses as Record<
      string,
      Record<string, unknown>
    >;
    assert.match(String(localBeginResp['409']?.description), /SEND_UNSUPPORTED_DK_CLOUD/);
  });

  test('HTTP guard: Web Serial local-sync send is refused with 409 SEND_UNSUPPORTED_DK_CLOUD', async () => {
    await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    const res = await srv.call('POST', `/api/gates/${GATE_PHONE}/local-sync/begin`, {
      what: 'send',
      expectedDiffHash: '0'.repeat(64),
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'SEND_UNSUPPORTED_DK_CLOUD');
  });

  test('POST /send returns 409 SEND_UNSUPPORTED_DK_CLOUD while keeping detailed code on blocker', async () => {
    const syn = syntheticGate();
    const baseFiles = { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards };
    await dk.applyPull(srv.store, GATE_PHONE, baseFiles, syn.areaCodeMode);
    // Inject an out-of-range board floor (200) directly into phone.bin since PUT validates 1-64.
    const pulled = await dk.readCacheFiles(srv.store, GATE_PHONE);
    const adapter = dk.getFamilyAdapter('series30');
    const mode = dk.extractMode(adapter, pulled, 'data');
    const files = dk.extractFiles(adapter, pulled, 'data');
    const phoneBuf = Buffer.from(files['phone.bin'] ?? Buffer.alloc(0));
    phoneBuf[9] = 200;
    const editedFiles = { ...files, 'phone.bin': phoneBuf };
    await dk.applyPull(srv.store, GATE_PHONE, editedFiles, mode);
    const edited = await srv.call('PUT', `/api/gates/${GATE_PHONE}/residents/101`, {
      name: 'EDITED',
    });
    assert.equal(edited.status, 200, edited.raw);
    const enabled = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    assert.equal(enabled.status, 200, enabled.raw);

    const preview = await srv.call('GET', `/api/gates/${GATE_PHONE}/send`);
    assert.equal(preview.status, 200, preview.raw);
    const blockers = preview.body.sendBlockers as Array<{ code?: string }>;
    assert.ok(blockers.some((b) => b.code === 'CLOUD_FLOOR_UNSUPPORTED'));

    const sent = await srv.call('POST', `/api/gates/${GATE_PHONE}/send`, { confirm: true });
    assert.equal(sent.status, 409, sent.raw);
    assert.equal(sent.body.code, 'SEND_UNSUPPORTED_DK_CLOUD');
  });

  test('HTTP guard: displayLine1..8 are locked on GET /settings and refused on PUT /settings', async () => {
    await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    const getSettings = await srv.call('GET', `/api/gates/${GATE_PHONE}/settings`);
    assert.equal(getSettings.status, 200);
    const fields = getSettings.body.fields as Array<{ key: string; editable?: boolean }>;
    for (let i = 1; i <= 8; i++) {
      assert.equal(
        fields.find((s) => s.key === `displayLine${i}`)?.editable,
        false,
        `displayLine${i} must be editable: false`,
      );
    }
    const putDisplay = await srv.call('PUT', `/api/gates/${GATE_PHONE}/settings`, {
      displayLine1: 'BLOCKED',
    });
    assert.equal(putDisplay.status, 409);
  });

  test('HTTP guard: PUT /dir-digits is refused on a DK Cloud gate', async () => {
    await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    const res = await srv.call('PUT', `/api/gates/${GATE_PHONE}/dir-digits`, {
      digits: 4,
      confirm: true,
    });
    assert.equal(res.status, 409);
    assert.match(String(res.body.error), /DK Cloud/i);
  });
});

test(
  'DK Cloud disabled mode: discover returns 403 CLOUD_WEB_DISABLED, offline disable succeeds and abandons expired transmit_unknown',
  { timeout: 60000 },
  async () => {
    const srv = await startCloudServer({ cloudWebEnabled: false });
    try {
      await seedEditableGate(srv.store, GATE_PHONE, { dkCloudEntrySystemId: ENTRY_ID_A });
      assert.equal(
        (await srv.call('POST', '/api/gates/dk-cloud/discover', { dksUser: 'u', dksPassword: 'p' }))
          .body.code,
        'CLOUD_WEB_DISABLED',
      );
      assert.equal(
        (await srv.call('POST', `/api/gates/${GATE_PHONE}/dk-cloud/discover`, {})).body.code,
        'CLOUD_WEB_DISABLED',
      );

      const opId = crypto.randomUUID();
      const syn = syntheticGate();
      await createPreflightOperation(srv.store, {
        operationId: opId,
        phone: GATE_PHONE,
        accountLockKey: 'dks:dksuser',
        entrySystemId: ENTRY_ID_A,
        accountFenceUntil: new Date(Date.now() - 120_000),
        actor: 'admin',
        jobOrigin: 'manual',
      });
      await beginApplying(srv.store, {
        operationId: opId,
        transferMode: 'full',
        accountFenceUntil: new Date(Date.now() - 120_000),
        preparedAt: new Date(Date.now() - 120_000),
        actor: 'admin',
        jobOrigin: 'manual',
        baseMode: syn.areaCodeMode,
        workingMode: syn.areaCodeMode,
        nonBinaryIntent: null,
        stepPlan: [],
        baseFiles: { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
        workingFiles: { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
        snapshot: { reason: 'pre_apply', projection: makePortalContentFixture() },
      });
      await markTransmitPending(srv.store, opId, {
        accountFenceUntil: new Date(Date.now() - 60_000),
      });
      await markTransmitting(srv.store, opId, {
        accountFenceUntil: new Date(Date.now() - 60_000),
      });
      await markTransmitUnknown(srv.store, opId, 'transmitting', 'LOST_STATE');

      const disabled = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
        dkCloudEnabled: false,
      });
      assert.equal(disabled.status, 200);
      assert.equal(disabled.body.dkCloudEnabled, false);
      assert.equal(disabled.body.dkCloudEntrySystemId, null);

      const opRow = await dk.one<{ status: string }>(
        srv.store,
        'SELECT status FROM gate_cloud_operations WHERE operation_id = $1',
        [opId],
      );
      assert.equal(opRow?.status, 'abandoned');
    } finally {
      await srv.close();
    }
  },
);

test('binding and connection changes clear finished cloud recovery jobs and emit job SSE without touching running or password-only jobs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-cloud-job-clear-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const soap = await startFakeSoap();
  const sidecar = await startFakeSidecar([...DEFAULT_SYSTEMS]);
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: { publicHost: 'hub.example.com' },
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      dks: { url: soap.url },
      cloudWeb: { sidecarUrl: sidecar.url, sidecarToken: SIDECAR_TOKEN },
      transports: { bridge: { enabled: true } },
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
    const config = dk.loadConfig({ file, env: {}, args: [] });
    const modules = createModules(
      { config, store, cameras: dk.createCameraRunner({}), mailer: null },
      () => 0,
    );
    const syn = syntheticGate();
    let sendSeq = 0;
    const failTransport = (): GateTransport => ({
      kind: 'soap',
      planSend: async () => {
        throw new Error('unused');
      },
      push: async () => {
        const seq = ++sendSeq;
        throw new DkCloudOperationError('CLOUD_STATE_CONFLICT', `Portal drifted #${seq}.`, {
          recovery: 'overwrite',
          conflicts: [{ kind: 'resident', directoryCode: '101', fields: ['phone'] }],
          operationId: crypto.randomUUID(),
        });
      },
      pull: async () => ({
        files: { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
      }),
      checkRelays: async () => [],
      controlRelays: async () => ({ before: [], settings: '', reply: 'ok', after: [] }),
    });
    const customJobs = createJobs({
      ...modules.context,
      ...modules.editing,
      ...modules.mail,
      ...modules.push,
      ...modules.snapshots,
      ...modules.webhooks,
      transportFor: failTransport,
    });
    let alertHook: (() => Promise<void>) | null = null;
    const origGateAlert = modules.mail.gateAlert;
    const modWithJobs = {
      ...modules,
      jobs: customJobs,
      mail: {
        ...modules.mail,
        gateAlert: async (...args: Parameters<typeof origGateAlert>) => {
          if (alertHook) await alertHook();
          return origGateAlert(...args);
        },
      },
    };
    const routes = [...gatesRoutes(modWithJobs), ...connectionsRoutes(modWithJobs)];
    const findRoute = (method: string, pattern: string) => {
      const r = routes.find((rt) => rt.method === method && rt.pattern === pattern);
      assert.ok(r, `route ${method} ${pattern} not found`);
      return r;
    };
    const putLogin = findRoute('PUT', '/api/gates/:phone/login');
    const postLocalSerial = findRoute('POST', '/api/gates/:phone/login/local-serial');
    const getJob = findRoute('GET', '/api/gates/:phone/job');
    const nowMs = Date.now();
    const session: Session = {
      tokenHash: 'test-token-hash',
      user: 'admin',
      gate: GATE_PHONE,
      mustChangePassword: false,
      strongAt: nowMs,
      signedInAt: nowMs,
      authClass: 'full',
      oauthGrantId: null,
      oauthClientType: null,
      oauthOrigin: null,
    };
    const requireGateRec = async (): Promise<dk.GateRecord> => {
      const rec = await dk.getGate(store, GATE_PHONE);
      assert.ok(rec, `gate ${GATE_PHONE} missing`);
      return rec;
    };
    const asAdminGate = (rec: dk.GateRecord) => modules.context.asGate(rec, 'admin', 'admin');
    const emptyReq = { query: {}, headers: {} } as unknown as FastifyRequest;
    const emptyReply = {} as unknown as FastifyReply;
    const callRoute = async (
      rt: typeof putLogin,
      gateRec: dk.GateRecord,
      body: Record<string, unknown>,
    ) =>
      (await rt.handler({
        session,
        gate: asAdminGate(gateRec),
        body,
        params: { phone: GATE_PHONE },
        req: emptyReq,
        reply: emptyReply,
      })) as [number, Record<string, unknown>];
    const failCloudSend = async () => {
      const gateRec = await requireGateRec();
      const gate = asAdminGate(gateRec);
      const claim = await customJobs.acquireAccount(gate, { send: true });
      const prepared = await prepareSend(store, GATE_PHONE, undefined, { allowUnedited: true });
      const job = await customJobs.startSend(
        gate,
        {
          ...prepared,
          connType: gate.connType,
          preparedAt: new Date(),
          sendBlockers: [],
          counts: [0, 0],
          changes: [],
          sessionConfig: {
            siteName: '',
            memorySize: '1000',
            areaCodes: '255 Area Codes',
            antiPassBack: 'N',
            interface1816: 'N',
            dialDelay: '0',
            modelNumber: '1835',
            memPlus: 'Y',
          },
          diffHash: '0'.repeat(64),
        },
        claim,
      );
      assert.equal(job.state, 'failed');
      assert.equal(job.recovery, 'overwrite');
      return { gateRec, job };
    };
    const historyCount = async () => (await dk.listHistory(store, GATE_PHONE)).length;

    const events: Array<{ type: string; job?: Record<string, unknown> }> = [];
    const unsub = modules.context.gateEvents.subscribe(GATE_PHONE, (ev) => {
      events.push(ev as { type: string; job?: Record<string, unknown> });
    });

    try {
      // 1. Rebind (overlay branch) clears failed recovery job under claim and emits idle job SSE
      // before awaiting notifications; a new job failing during the notification keeps its recovery.
      await seedEditableGate(store, GATE_PHONE, { dkCloudEntrySystemId: ENTRY_ID_A });
      let { gateRec } = await failCloudSend();
      const histBefore = await historyCount();
      events.length = 0;
      const atAlert = Promise.withResolvers<void>();
      const releaseAlert = Promise.withResolvers<void>();
      alertHook = async () => {
        atAlert.resolve();
        await releaseAlert.promise;
      };
      const rebindPromise = callRoute(putLogin, gateRec, {
        dkCloudEnabled: true,
        dkCloudEntrySystemId: ENTRY_ID_B,
      });
      await atAlert.promise;
      const [, midRebindJob] = await callRoute(getJob, await requireGateRec(), {});
      assert.equal(midRebindJob.state, 'idle');
      assert.equal(midRebindJob.recovery, undefined);
      assert.ok(
        events.some(
          (ev) =>
            ev.type === 'job' &&
            ev.job?.state === 'idle' &&
            ev.job?.busyElsewhere === false &&
            ev.job?.recovery === undefined,
        ),
        'rebind must emit idle job event before notifications finish',
      );
      assert.ok(
        events.some((ev) => ev.type === 'gate'),
        'rebind with equal visible values must still emit gate SSE',
      );
      assert.equal(await historyCount(), histBefore + 1);

      // Start and fail a newer send on ENTRY_ID_B while rebind's gateAlert is still in flight.
      events.length = 0;
      const { job: newerJob } = await failCloudSend();
      releaseAlert.resolve();
      alertHook = null;
      const [rebindStatus] = await rebindPromise;
      assert.equal(rebindStatus, 200);
      const [, afterRebindJob] = await callRoute(getJob, await requireGateRec(), {});
      assert.equal(afterRebindJob.state, 'failed');
      assert.equal(afterRebindJob.recovery, 'overwrite');
      assert.equal(afterRebindJob.error, newerJob.error);
      assert.equal(
        events.some((ev) => ev.type === 'job' && ev.job?.state === 'idle'),
        false,
        'finishing deferred notifications must not clear the newer job',
      );

      // 2. Password-only change (dksLogin branch) leaves failed recovery job intact.
      gateRec = await requireGateRec();
      events.length = 0;
      const [pwStatus] = await callRoute(putLogin, gateRec, {
        dksPassword: 'new-secret-password',
      });
      assert.equal(pwStatus, 200);
      const [, pwJob] = await callRoute(getJob, await requireGateRec(), {});
      assert.equal(pwJob.state, 'failed');
      assert.equal(pwJob.recovery, 'overwrite');
      assert.equal(pwJob.error, newerJob.error);
      assert.equal(
        events.some((ev) => ev.type === 'job'),
        false,
      );

      // 3. Non-cloud DKS username change clears the finished job and emits gate SSE.
      await dk.run(store, 'DELETE FROM managed_gates', []);
      await seedEditableGate(store, GATE_PHONE);
      await failCloudSend();
      events.length = 0;
      const nonCloudRec = await requireGateRec();
      const [userStatus] = await callRoute(putLogin, nonCloudRec, {
        dksUser: 'NEWUSER',
        dksPassword: 'new-secret-password',
      });
      assert.equal(userStatus, 200);
      assert.equal(customJobs.currentJob(GATE_PHONE).state, 'idle');
      assert.ok(
        events.some((ev) => ev.type === 'gate'),
        'non-cloud DKS username change must emit gate SSE',
      );
      assert.ok(
        events.some((ev) => ev.type === 'job' && ev.job?.state === 'idle'),
        'non-cloud DKS username change clearing a finished job must emit idle job event (carrying status)',
      );
      events.length = 0;
      const [idleUserStatus] = await callRoute(putLogin, await requireGateRec(), {
        dksUser: 'THIRDUSER',
        dksPassword: 'new-secret-password',
      });
      assert.equal(idleUserStatus, 200);
      assert.ok(
        events.some((ev) => ev.type === 'gate'),
        'idle non-cloud DKS username change must emit gate SSE',
      );
      assert.ok(
        events.some((ev) => ev.type === 'status'),
        'idle non-cloud DKS username change must emit status SSE',
      );
      await dk.run(store, 'DELETE FROM managed_gates', []);
      await seedEditableGate(store, GATE_PHONE, { dkCloudEntrySystemId: ENTRY_ID_A });
      await failCloudSend();

      // 4. Disable (overlay branch) clears failed recovery job and emits job SSE.
      gateRec = await requireGateRec();
      events.length = 0;
      const [disableStatus] = await callRoute(putLogin, gateRec, { dkCloudEnabled: false });
      assert.equal(disableStatus, 200);
      const [, disableJob] = await callRoute(getJob, await requireGateRec(), {});
      assert.equal(disableJob.state, 'idle');
      assert.equal(disableJob.recovery, undefined);
      assert.ok(
        events.some(
          (ev) =>
            ev.type === 'gate' &&
            (ev as { gate?: { dkCloudEnabled?: boolean } }).gate?.dkCloudEnabled === false,
        ),
        'disable must emit gate SSE with dkCloudEnabled: false',
      );
      assert.ok(
        events.some(
          (ev) =>
            ev.type === 'job' &&
            ev.job?.state === 'idle' &&
            ev.job?.busyElsewhere === false &&
            ev.job?.recovery === undefined,
        ),
        'disable must emit idle job event',
      );

      // 5. POST /login/local-serial clears failed recovery job and emits job SSE.
      await dk.run(store, 'DELETE FROM managed_gates', []);
      await seedEditableGate(store, GATE_PHONE, { dkCloudEntrySystemId: ENTRY_ID_A });
      ({ gateRec } = await failCloudSend());
      events.length = 0;
      const [localStatus] = await callRoute(postLocalSerial, gateRec, {});
      assert.equal(localStatus, 200);
      const [, localJob] = await callRoute(getJob, await requireGateRec(), {});
      assert.equal(localJob.state, 'idle');
      assert.equal(localJob.recovery, undefined);
      assert.ok(
        events.some(
          (ev) =>
            ev.type === 'job' &&
            ev.job?.state === 'idle' &&
            ev.job?.busyElsewhere === false &&
            ev.job?.recovery === undefined,
        ),
        'local-serial switch must emit idle job event',
      );

      // 6. PUT /login local branch clears failed recovery job and emits job SSE.
      await dk.run(store, 'DELETE FROM managed_gates', []);
      await seedEditableGate(store, GATE_PHONE, { dkCloudEntrySystemId: ENTRY_ID_A });
      ({ gateRec } = await failCloudSend());
      events.length = 0;
      const [localBranchStatus] = await callRoute(putLogin, gateRec, {
        connType: 'local_serial',
        serialBaud: 19200,
      });
      assert.equal(localBranchStatus, 200);
      const [, localBranchJob] = await callRoute(getJob, await requireGateRec(), {});
      assert.equal(localBranchJob.state, 'idle');
      assert.equal(localBranchJob.recovery, undefined);
      assert.ok(
        events.some(
          (ev) =>
            ev.type === 'job' &&
            ev.job?.state === 'idle' &&
            ev.job?.busyElsewhere === false &&
            ev.job?.recovery === undefined,
        ),
        'PUT /login local branch must emit idle job event',
      );

      // 7. clearFinishedJob never touches a running job.
      await dk.run(store, 'DELETE FROM managed_gates', []);
      await seedEditableGate(store, GATE_PHONE, { dkCloudEntrySystemId: ENTRY_ID_A });
      const latestGate = asAdminGate(await requireGateRec());
      const releasePull = Promise.withResolvers<void>();
      const runningJobs = createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        transportFor: () => ({
          ...failTransport(),
          pull: async () => {
            await releasePull.promise;
            return {
              files: { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
            };
          },
        }),
      });
      const claim = await runningJobs.acquireAccount(latestGate, { kind: 'pull' });
      const pullPromise = runningJobs.startPull(latestGate, 'transactions', claim);
      await assert.rejects(
        runningJobs.runGateConnectionChange(latestGate, async () => ({
          committed: true,
          value: null,
          clearJob: true,
        })),
        (err: unknown) => err && typeof err === 'object' && 'status' in err && err.status === 409,
      );
      assert.equal(runningJobs.currentJob(GATE_PHONE).state, 'running');
      releasePull.resolve();
      await pullPromise;

      // 8. Checked save (PUT /login masterCode change) emits gate SSE after its pull commits.
      await dk.run(store, 'DELETE FROM managed_gates', []);
      await seedEditableGate(store, GATE_PHONE);
      events.length = 0;
      const checkGate = await requireGateRec();
      const [checkStatus] = await callRoute(putLogin, checkGate, { masterCode: '5678' });
      assert.equal(checkStatus, 202);
      const waitCheck = Date.now() + 3000;
      while (customJobs.currentJob(GATE_PHONE).state === 'running' && Date.now() < waitCheck) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal((await requireGateRec()).masterCode, '5678');
      assert.ok(
        events.some((ev) => ev.type === 'gate'),
        'checked save must emit gate SSE after its pull commits',
      );

      // 9. POST /bridges { assign: true } after CLOUD_STATE_CONFLICT clears recovery and emits gate + idle job SSE.
      await dk.run(store, 'DELETE FROM managed_gates', []);
      await seedEditableGate(store, GATE_PHONE, { dkCloudEntrySystemId: ENTRY_ID_A });
      ({ gateRec } = await failCloudSend());
      const deviceId = '0123456789abcdef';
      const claimCode = 'ABCD-EFGH';
      const bridgeState = createBridgeState({
        ...modules.context,
        ...modules.mail,
        runGateConnectionChange: customJobs.runGateConnectionChange,
        isPublicHost: modules.auth.isPublicHost,
        isDeleting: customJobs.isDeleting,
        withBridgeLock: customJobs.withBridgeLock,
      });
      const noopTimer = setTimeout(() => {}, 0);
      clearTimeout(noopTimer);
      const bridgeSpki = crypto
        .generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
        .publicKey.export({ type: 'spki', format: 'der' })
        .toString('base64');
      bridgeState.pendingDevices.set(deviceId, {
        deviceId,
        spkiBase64: bridgeSpki,
        addrKey: '127.0.0.1',
        ws: { close() {}, readyState: 1 } as never,
        authAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        boardVariant: null,
        chipRev: null,
        keySource: null,
        firmware: '1.0.0',
        features: [],
        linked: false,
        claimCodeHash: dk.claimCodeHashOf(deviceId, claimCode),
        lastButtonAt: null,
        hasActiveConsoleAuth: false,
        pingTimer: noopTimer,
        inactivityTimer: noopTimer,
      });
      const fakeBridges = {
        ...modules.bridges,
        getPending: bridgeState.getPending,
        promotePendingToRegistered: bridgeState.promotePendingToRegistered,
        consumeClaimAttempt: bridgeState.consumeClaimAttempt,
        resetClaimFailures: bridgeState.resetClaimFailures,
      };
      const bRoutes = bridgesRoutes({
        ...modWithJobs,
        bridges: fakeBridges,
      });
      const postBridges = bRoutes.find(
        (rt) => rt.method === 'POST' && rt.pattern === '/api/gates/:phone/bridges',
      );
      assert.ok(postBridges);
      events.length = 0;
      const [assignStatus, assignBody] = await callRoute(postBridges, gateRec, {
        deviceId,
        claimCode,
        name: 'Front Bridge',
        assign: true,
      });
      assert.equal(assignStatus, 201);
      assert.match(String(assignBody.revision), /^[0-9a-f]{64}$/);
      const assignedLogin = assignBody.login as Record<string, unknown>;
      assert.equal(assignedLogin.connType, 'serial_bridge');
      assert.equal(assignedLogin.revision, assignBody.revision);
      const [, bridgeJob] = await callRoute(getJob, await requireGateRec(), {});
      assert.equal(bridgeJob.state, 'idle');
      assert.equal(bridgeJob.recovery, undefined);
      assert.ok(
        events.some(
          (ev) =>
            ev.type === 'gate' &&
            (ev as { gate?: { connType?: string; dkCloudEnabled?: boolean } }).gate?.connType ===
              'serial_bridge' &&
            (ev as { gate?: { dkCloudEnabled?: boolean } }).gate?.dkCloudEnabled === false,
        ),
        'POST /bridges { assign: true } must emit gate SSE',
      );
      assert.ok(
        events.some((ev) => ev.type === 'job' && ev.job?.state === 'idle'),
        'POST /bridges { assign: true } must emit idle job SSE',
      );

      // 9b. POST /bridges { assign: true } enforces optional login expectedRevision.
      const deviceId2 = 'fedcba9876543210';
      const deviceId3 = '1122334455667788';
      const addPendingBridge = (id: string) => {
        bridgeState.pendingDevices.set(id, {
          deviceId: id,
          spkiBase64: bridgeSpki,
          addrKey: '127.0.0.1',
          ws: { close() {}, readyState: 1 } as never,
          authAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          boardVariant: null,
          chipRev: null,
          keySource: null,
          firmware: '1.0.0',
          features: [],
          linked: false,
          claimCodeHash: dk.claimCodeHashOf(id, claimCode),
          lastButtonAt: null,
          hasActiveConsoleAuth: false,
          pingTimer: noopTimer,
          inactivityTimer: noopTimer,
        });
      };
      const getLoginRoute = routes.find(
        (rt) => rt.method === 'GET' && rt.pattern === '/api/gates/:phone/login',
      );
      assert.ok(getLoginRoute);
      const curGate = await requireGateRec();
      const [, curLogin] = await callRoute(getLoginRoute, curGate, {});
      const curRev = String(curLogin.revision);

      // expectedRevision without assign: true -> 400.
      addPendingBridge(deviceId2);
      const [noAssignStatus] = await callRoute(postBridges, curGate, {
        deviceId: deviceId2,
        claimCode,
        name: 'Spare',
        expectedRevision: curRev,
      });
      assert.equal(noAssignStatus, 400);

      // Stale expectedRevision with assign: true -> 409 SETTINGS_CHANGED, nothing registered or assigned.
      const staleRev = curRev === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
      await assert.rejects(
        () =>
          callRoute(postBridges, curGate, {
            deviceId: deviceId2,
            claimCode,
            name: 'Stale Bridge',
            assign: true,
            expectedRevision: staleRev,
          }),
        (err: { status?: number; code?: string }) =>
          err.status === 409 && err.code === 'SETTINGS_CHANGED',
      );
      assert.equal(await dk.getBridgeDevice(store, deviceId2), null);
      assert.equal((await requireGateRec()).bridgeDevice, deviceId);

      // Current expectedRevision succeeds and returns the full updated login matching GET /login.
      const [okRevStatus, okRevBody] = await callRoute(postBridges, curGate, {
        deviceId: deviceId2,
        claimCode,
        name: 'New Bridge',
        assign: true,
        expectedRevision: curRev,
      });
      assert.equal(okRevStatus, 201);
      const newRev = String(okRevBody.revision);
      assert.match(newRev, /^[0-9a-f]{64}$/);
      assert.notEqual(newRev, curRev);
      const [, afterLogin] = await callRoute(getLoginRoute, await requireGateRec(), {});
      assert.equal(afterLogin.revision, newRev);
      assert.deepEqual(okRevBody.login, afterLogin);
      assert.equal((await requireGateRec()).bridgeDevice, deviceId2);

      // Concurrent assigns with the same expectedRevision: exactly one succeeds.
      addPendingBridge(deviceId3);
      const deviceId4 = '8877665544332211';
      addPendingBridge(deviceId4);
      const raceGate = await requireGateRec();
      const race = await Promise.allSettled([
        callRoute(postBridges, raceGate, {
          deviceId: deviceId3,
          claimCode,
          name: 'Race A',
          assign: true,
          expectedRevision: newRev,
        }),
        callRoute(postBridges, raceGate, {
          deviceId: deviceId4,
          claimCode,
          name: 'Race B',
          assign: true,
          expectedRevision: newRev,
        }),
      ]);
      const fulfilled = race.filter((r) => r.status === 'fulfilled');
      const rejected = race.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      const rejReason = rejected[0]?.reason as { status?: number } | undefined;
      assert.equal(rejReason?.status, 409);
      const winnerId = (await requireGateRec()).bridgeDevice;
      assert.ok(winnerId === deviceId3 || winnerId === deviceId4);
      const loserId = winnerId === deviceId3 ? deviceId4 : deviceId3;
      assert.equal(await dk.getBridgeDevice(store, loserId), null);

      // 10. Console assignment after CLOUD_STATE_CONFLICT clears recovery and emits gate + idle job SSE;
      //     during a running job it returns error: 'busy' and changes nothing.
      await dk.run(store, 'DELETE FROM bridge_devices', []);
      await dk.run(store, 'DELETE FROM managed_gates', []);
      await seedEditableGate(store, GATE_PHONE, { dkCloudEntrySystemId: ENTRY_ID_A });
      await dk.registerBridgeDevice(store, {
        id: deviceId,
        spkiBase64: bridgeSpki,
        name: 'Console Bridge',
        owner: 'admin',
        gatePhone: GATE_PHONE,
        boardVariant: null,
        firmware: '1.0.0',
      });
      const consoleDeps = {
        ...modules.context,
        ...modules.mail,
        runGateConnectionChange: customJobs.runGateConnectionChange,
        isPublicHost: modules.auth.isPublicHost,
        isDeleting: customJobs.isDeleting,
        withBridgeLock: customJobs.withBridgeLock,
      };
      const consoleState = createBridgeState(consoleDeps);
      const sentConsole: Array<Record<string, unknown>> = [];
      consoleState.consoleSessions.set(deviceId, {
        user: 'admin',
        expiresAt: Date.now() + 60_000,
        strongAuth: true,
      });
      consoleState.pendingDevices.set(deviceId, {
        deviceId,
        spkiBase64: bridgeSpki,
        addrKey: '127.0.0.1',
        ws: {
          OPEN: 1,
          close() {},
          readyState: 1,
          send(data: string) {
            sentConsole.push(JSON.parse(data) as Record<string, unknown>);
          },
        } as never,
        authAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        boardVariant: null,
        chipRev: null,
        keySource: null,
        firmware: '1.0.0',
        features: [],
        linked: true,
        claimCodeHash: null,
        lastButtonAt: null,
        hasActiveConsoleAuth: true,
        pingTimer: noopTimer,
        inactivityTimer: noopTimer,
      });
      const consoleAuth = createConsoleAuth(consoleDeps, consoleState);

      // Busy gate -> refused with error: 'busy', binding unchanged.
      // withAccount awaits releaseAccountAsync before returning, so the gate_jobs row is closed deterministically.
      await customJobs.withAccount(asAdminGate(await requireGateRec()), async () => {
        sentConsole.length = 0;
        await consoleAuth.handleConsoleGateAssign(deviceId, 1, GATE_PHONE);
        assert.equal(sentConsole[0]?.ok, false);
        assert.equal(sentConsole[0]?.error, 'busy');
        assert.equal((await requireGateRec()).connType, 'dks_cellular');
      });

      // After CLOUD_STATE_CONFLICT -> succeeds, clears recovery, emits gate + idle job SSE.
      await failCloudSend();
      events.length = 0;
      sentConsole.length = 0;
      await consoleAuth.handleConsoleGateAssign(deviceId, 2, GATE_PHONE);
      assert.equal(sentConsole[0]?.ok, true);
      assert.equal((await requireGateRec()).connType, 'serial_bridge');
      const [, consoleJob] = await callRoute(getJob, await requireGateRec(), {});
      assert.equal(consoleJob.state, 'idle');
      assert.equal(consoleJob.recovery, undefined);
      assert.ok(
        events.some(
          (ev) =>
            ev.type === 'gate' &&
            (ev as { gate?: { connType?: string; dkCloudEnabled?: boolean } }).gate?.connType ===
              'serial_bridge' &&
            (ev as { gate?: { dkCloudEnabled?: boolean } }).gate?.dkCloudEnabled === false,
        ),
        'console assignment must emit gate SSE',
      );
      assert.ok(
        events.some((ev) => ev.type === 'job' && ev.job?.state === 'idle'),
        'console assignment must emit idle job SSE',
      );

      // 11. Moving bridge from gate A to gate B refuses while A is busy, leaving A owning the bridge;
      //     once A settles with CLOUD_STATE_CONFLICT, moving A -> B clears BOTH A and B and emits gate + idle job on both.
      await seedEditableGate(store, OTHER_PHONE, { dkCloudEntrySystemId: ENTRY_ID_B });
      const gateARec = await requireGateRec();
      const gateBRec = await dk.getGate(store, OTHER_PHONE);
      assert.ok(gateBRec);
      const eventsA: Array<{ type: string; job?: Record<string, unknown> }> = [];
      const eventsB: Array<{ type: string; job?: Record<string, unknown> }> = [];
      const unsubA = modules.context.gateEvents.subscribe(GATE_PHONE, (ev) => {
        eventsA.push(ev as { type: string; job?: Record<string, unknown> });
      });
      const unsubB = modules.context.gateEvents.subscribe(OTHER_PHONE, (ev) => {
        eventsB.push(ev as { type: string; job?: Record<string, unknown> });
      });
      try {
        await customJobs.withAccount(asAdminGate(gateARec), async () => {
          sentConsole.length = 0;
          await consoleAuth.handleConsoleGateAssign(deviceId, 3, OTHER_PHONE);
          assert.equal(sentConsole[0]?.ok, false);
          assert.equal(sentConsole[0]?.error, 'busy');
          assert.equal((await dk.getBridgeDevice(store, deviceId))?.gate_phone, GATE_PHONE);
          assert.equal((await requireGateRec()).bridgeDevice, deviceId);
          assert.equal((await dk.getGate(store, OTHER_PHONE))?.connType, 'dks_cellular');
        });

        // Seed a failed recovery job on both A and B, then reassign A -> B.
        await dk.updateGateLogin(store, GATE_PHONE, {
          connType: 'dks_cellular',
          dksUser: 'DKSUSER',
          dksPassword: 'secret-password',
        });
        await dk.run(store, 'UPDATE managed_gates SET bridge_device = $2 WHERE phone = $1', [
          GATE_PHONE,
          deviceId,
        ]);
        await failCloudSend();
        const gateB = asAdminGate(gateBRec);
        const claimB = await customJobs.acquireAccount(gateB, { send: true });
        const preparedB = await prepareSend(store, OTHER_PHONE, undefined, { allowUnedited: true });
        const jobB = await customJobs.startSend(
          gateB,
          {
            ...preparedB,
            connType: gateB.connType,
            preparedAt: new Date(),
            sendBlockers: [],
            counts: [0, 0],
            changes: [],
            sessionConfig: {
              siteName: '',
              memorySize: '1000',
              areaCodes: '255 Area Codes',
              antiPassBack: 'N',
              interface1816: 'N',
              dialDelay: '0',
              modelNumber: '1835',
              memPlus: 'Y',
            },
            diffHash: '0'.repeat(64),
          },
          claimB,
        );
        assert.equal(jobB.state, 'failed');
        assert.equal(jobB.recovery, 'overwrite');

        eventsA.length = 0;
        eventsB.length = 0;
        sentConsole.length = 0;
        await consoleAuth.handleConsoleGateAssign(deviceId, 4, OTHER_PHONE);
        assert.equal(sentConsole[0]?.ok, true);
        assert.equal((await dk.getBridgeDevice(store, deviceId))?.gate_phone, OTHER_PHONE);
        assert.equal((await requireGateRec()).bridgeDevice ?? null, null);
        assert.equal((await dk.getGate(store, OTHER_PHONE))?.bridgeDevice, deviceId);
        assert.equal(customJobs.currentJob(GATE_PHONE).state, 'idle');
        assert.equal(customJobs.currentJob(OTHER_PHONE).state, 'idle');
        assert.ok(
          eventsA.some((ev) => ev.type === 'gate'),
          'source gate A must emit gate SSE',
        );
        assert.ok(
          eventsA.some((ev) => ev.type === 'job' && ev.job?.state === 'idle'),
          'source gate A must emit idle job SSE',
        );
        assert.ok(
          eventsB.some((ev) => ev.type === 'gate'),
          'target gate B must emit gate SSE',
        );
        assert.ok(
          eventsB.some((ev) => ev.type === 'job' && ev.job?.state === 'idle'),
          'target gate B must emit idle job SSE',
        );

        // Moving an unused (spare) bridge owned by A back to B must leave A's cloud recovery intact.
        await dk.run(store, 'UPDATE bridge_devices SET gate_phone = $2 WHERE id = $1', [
          deviceId,
          GATE_PHONE,
        ]);
        const { job: spareJobA } = await failCloudSend();
        assert.equal((await requireGateRec()).bridgeDevice ?? null, null);
        eventsA.length = 0;
        sentConsole.length = 0;
        await consoleAuth.handleConsoleGateAssign(deviceId, 5, OTHER_PHONE);
        assert.equal(sentConsole[0]?.ok, true);
        assert.equal((await dk.getBridgeDevice(store, deviceId))?.gate_phone, OTHER_PHONE);
        assert.equal(customJobs.currentJob(GATE_PHONE).state, 'failed');
        assert.equal(customJobs.currentJob(GATE_PHONE).recovery, 'overwrite');
        assert.equal(customJobs.currentJob(GATE_PHONE).error, spareJobA.error);
        assert.equal(
          eventsA.some((ev) => ev.type === 'gate' || ev.type === 'job'),
          false,
          'moving a spare bridge must not emit gate or job SSE on source gate A',
        );
      } finally {
        unsubA();
        unsubB();
      }
    } finally {
      alertHook = null;
      unsub();
      customJobs.connectionsIdle();
      modules.context.gateEvents.closeAll();
      await dk.closeStore(store);
    }
  } finally {
    await sidecar.close();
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

test('send diffHash covers bound entrySystemId, never exposes it, and rejects Overwrite after rebind with 409 SEND_PREVIEW_CHANGED', async () => {
  const srv = await startCloudServer({ cloudWebEnabled: true });
  try {
    await seedEditableGate(srv.store, GATE_PHONE, { dkCloudEntrySystemId: ENTRY_ID_A });
    const edit = await srv.call('PUT', `/api/gates/${GATE_PHONE}/residents/101`, {
      name: 'Edited On A',
    });
    assert.equal(edit.status, 200, edit.raw);
    const preview = await srv.call('GET', `/api/gates/${GATE_PHONE}/send`);
    assert.equal(preview.status, 200, preview.raw);
    const hashA = String(preview.body.diffHash);
    assert.match(hashA, /^[0-9a-f]{64}$/);
    assert.equal(preview.raw.includes(ENTRY_ID_A), false, 'diff preview must never expose ID');

    // Rebind to ENTRY_ID_B (same phone and masterCode).
    const rebind = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_B,
    });
    assert.equal(rebind.status, 200, rebind.raw);

    // Confirming Overwrite with A's hash fails with 409 SEND_PREVIEW_CHANGED and starts no operation.
    const send = await srv.call('POST', `/api/gates/${GATE_PHONE}/send`, {
      confirm: true,
      forceOverwrite: true,
      expectedDiffHash: hashA,
    });
    assert.equal(send.status, 409, send.raw);
    assert.equal(send.body.code, 'SEND_PREVIEW_CHANGED');
    const ops = await dk.all(
      srv.store,
      'SELECT operation_id FROM gate_cloud_operations WHERE phone = $1',
      [GATE_PHONE],
    );
    assert.equal(ops.length, 0);
  } finally {
    await srv.close();
  }
});

test('keyed HMAC diffHash covers full file bytes (201 edits beyond cap), profile, connection, masked parity, and keyed secrecy', async () => {
  const srv = await startCloudServer({ cloudWebEnabled: true });
  try {
    await seedEditableGate(srv.store, GATE_PHONE);
    // Stage 201 distinct resident edits (exceeding the 200-row display cap).
    for (let i = 501; i <= 701; i++) {
      const code = String(i);
      const added = await srv.call('POST', `/api/gates/${GATE_PHONE}/residents`, {
        directoryCode: code,
        name: `Res ${code}`,
        areaCode: '214',
        phone: `555${String(i).padStart(4, '0')}`,
        entryCode: String(2000 + i),
        securityLevel: 0,
        hidden: false,
        cards: [],
      });
      assert.equal(added.status, 201, added.raw);
    }

    const preview1 = await srv.call('GET', `/api/gates/${GATE_PHONE}/send`);
    assert.equal(preview1.status, 200, preview1.raw);
    const hash1 = String(preview1.body.diffHash);
    assert.match(hash1, /^[0-9a-f]{64}$/);
    const changes1 = preview1.body.changes as Array<unknown>;
    assert.ok(changes1.length <= 201, `expected capped changes list, got ${changes1.length}`);

    // Repeated GET without changes gives the exact same hash.
    const preview1b = await srv.call('GET', `/api/gates/${GATE_PHONE}/send`);
    assert.equal(preview1b.body.diffHash, hash1);

    // Keyed secrecy: different store key produces a completely different HMAC for identical state.
    const gateRec = await dk.getGate(srv.store, GATE_PHONE);
    assert.ok(gateRec);
    const prepared1 = await prepareSend(srv.store, GATE_PHONE);
    const otherKeyHash = computeSendDiffHash(crypto.randomBytes(32), {
      files: prepared1.files,
      baseFiles: prepared1.storedBaseFiles,
      mode: prepared1.mode,
      baseMode: prepared1.baseMode,
      gate: gateRec,
      sessionConfig: normalizeSessionConfig(
        gateRec,
        await dk.getPrefs(srv.store, GATE_PHONE),
        dk.GATE_DEFAULTS,
        dk.capabilitiesFor(gateRec, { enable1812Writes: false }),
      ),
    });
    assert.notEqual(otherKeyHash, hash1);

    // Masked API-key preview produces the exact same diffHash as unmasked admin preview.
    const apiKeyRes = await srv.call('POST', `/api/gates/${GATE_PHONE}/api-keys`, {
      name: 'readonly-key',
      role: 'readonly',
    });
    assert.equal(apiKeyRes.status, 201, apiKeyRes.raw);
    const apiCaller = srv.callWith({ Authorization: `Bearer ${String(apiKeyRes.body.key)}` });
    const maskedPreview = await apiCaller('GET', `/api/gates/${GATE_PHONE}/send`);
    assert.equal(maskedPreview.status, 200, maskedPreview.raw);
    assert.equal(maskedPreview.body.diffHash, hash1);

    // Modify the 201st (already-edited, capped-out) resident's entry code in the same block.
    const edited201 = await srv.call('PUT', `/api/gates/${GATE_PHONE}/residents/701`, {
      entryCode: '9876',
    });
    assert.equal(edited201.status, 200, edited201.raw);
    const postSend = await srv.call('POST', `/api/gates/${GATE_PHONE}/send`, {
      confirm: true,
      expectedDiffHash: hash1,
    });
    assert.equal(postSend.status, 409, postSend.raw);
    assert.equal(postSend.body.code, 'SEND_PREVIEW_CHANGED');

    const localSend = await srv.call('POST', `/api/gates/${GATE_PHONE}/local-sync/begin`, {
      what: 'send',
      expectedDiffHash: hash1,
    });
    assert.equal(localSend.status, 409, localSend.raw);
    assert.equal(localSend.body.code, 'SEND_PREVIEW_CHANGED');

    // Board profile change with unchanged edits invalidates diffHash.
    const preview2 = await srv.call('GET', `/api/gates/${GATE_PHONE}/send`);
    const hash2 = String(preview2.body.diffHash);
    assert.notEqual(hash2, hash1);
    const profRes = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      boardModel: '1835',
      boardRevision: 'Y',
    });
    assert.equal(profRes.status, 200, profRes.raw);
    const postAfterProfile = await srv.call('POST', `/api/gates/${GATE_PHONE}/send`, {
      confirm: true,
      expectedDiffHash: hash2,
    });
    assert.equal(postAfterProfile.status, 409, postAfterProfile.raw);
    assert.equal(postAfterProfile.body.code, 'SEND_PREVIEW_CHANGED');

    // Connection change (serialBaud) with unchanged edits invalidates diffHash.
    const preview3 = await srv.call('GET', `/api/gates/${GATE_PHONE}/send`);
    const hash3 = String(preview3.body.diffHash);
    const toLocal = await srv.call('POST', `/api/gates/${GATE_PHONE}/login/local-serial`, {
      serialBaud: 19200,
    });
    assert.equal(toLocal.status, 200, toLocal.raw);
    const localAfterConn = await srv.call('POST', `/api/gates/${GATE_PHONE}/local-sync/begin`, {
      what: 'send',
      expectedDiffHash: hash3,
    });
    assert.equal(localAfterConn.status, 409, localAfterConn.raw);
    assert.equal(localAfterConn.body.code, 'SEND_PREVIEW_CHANGED');

    // Unchanged preview hash is accepted by local-sync/begin.
    const preview4 = await srv.call('GET', `/api/gates/${GATE_PHONE}/send`);
    const hash4 = String(preview4.body.diffHash);
    const okBegin = await srv.call('POST', `/api/gates/${GATE_PHONE}/local-sync/begin`, {
      what: 'send',
      expectedDiffHash: hash4,
    });
    assert.equal(okBegin.status, 200, okBegin.raw);
    await srv.call('DELETE', `/api/gates/${GATE_PHONE}/local-sync/${String(okBegin.body.leaseId)}`);
  } finally {
    await srv.close();
  }
});

test('refused PUT /login rolls back board profile change atomically with no gate change and no gate SSE', async () => {
  const srv = await startCloudServer({ cloudWebEnabled: true });
  try {
    await seedEditableGate(srv.store, GATE_PHONE);
    await seedEditableGate(srv.store, OTHER_PHONE, { dkCloudEntrySystemId: ENTRY_ID_A });
    const before = await dk.getGate(srv.store, GATE_PHONE);
    assert.ok(before);

    let sseBuf = '';
    const sseReq = http.request({
      host: '127.0.0.1',
      port: srv.port,
      path: `/api/gates/${GATE_PHONE}/events`,
      method: 'GET',
      headers: { Cookie: srv.adminCookie },
    });
    const sseReady = Promise.withResolvers<void>();
    const sseRes = await new Promise<http.IncomingMessage>((resolve, reject) => {
      sseReq.on('response', resolve);
      sseReq.on('error', reject);
      sseReq.end();
    });
    sseRes.setEncoding('utf8');
    sseRes.on('data', (chunk: string) => {
      sseBuf += chunk;
      if (sseBuf.includes('event: status\n')) sseReady.resolve();
    });
    try {
      await sseReady.promise;
      sseBuf = '';
      // Attempt to change boardModel/boardRevision AND bind duplicate ENTRY_ID_A in one PUT /login.
      const res = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
        boardModel: '1835',
        boardRevision: 'Y',
        dkCloudEnabled: true,
        dkCloudEntrySystemId: ENTRY_ID_A,
      });
      assert.equal(res.status, 409, res.raw);
      assert.equal(res.body.code, 'DK_CLOUD_ID_CONFLICT');

      const after = await dk.getGate(srv.store, GATE_PHONE);
      assert.ok(after);
      assert.equal(after.boardModel, before.boardModel);
      assert.equal(after.boardRevision, before.boardRevision);
      assert.equal(after.dkCloudEnabled, false);
      // Wait for a subsequent heartbeat-free roundtrip via a relay check / GET to flush any queued SSE chunk.
      await srv.call('GET', `/api/gates/${GATE_PHONE}/login`);
      assert.equal(
        sseBuf.includes('event: gate\n'),
        false,
        'rolled-back PUT /login must emit no gate SSE event',
      );
    } finally {
      sseReq.destroy();
      sseRes.destroy();
    }
  } finally {
    await srv.close();
  }
});

test('gateConfig change and A->B->A unproven Tracker invalidate diffHash; non-meaningful changes keep it unchanged', async () => {
  const srv = await startCloudServer({ cloudWebEnabled: true });
  try {
    // 1. Non-cloud SOAP gate: gateConfig change invalidates diffHash; transactions pull and unused prefs do not.
    await seedEditableGate(srv.store, GATE_PHONE);
    const edit = await srv.call('PUT', `/api/gates/${GATE_PHONE}/residents/101`, {
      entryCode: '4321',
    });
    assert.equal(edit.status, 200, edit.raw);
    const p1 = await srv.call('GET', `/api/gates/${GATE_PHONE}/send`);
    assert.equal(p1.status, 200, p1.raw);
    const h1 = String(p1.body.diffHash);

    // Non-meaningful changes: transactions pull + relayLabels/alerts pref update.
    await dk.mergeTransactions(srv.store, GATE_PHONE, Buffer.alloc(100_006, 0xff));
    const unusedPref = await srv.call('PUT', `/api/gates/${GATE_PHONE}/prefs`, {
      relayLabels: { '0': 'Front Gate' },
    });
    assert.equal(unusedPref.status, 200, unusedPref.raw);
    const p1After = await srv.call('GET', `/api/gates/${GATE_PHONE}/send`);
    assert.equal(p1After.status, 200, p1After.raw);
    assert.equal(
      p1After.body.diffHash,
      h1,
      'transactions pull and unused prefs must not change diffHash',
    );

    // Meaningful change: prefs.gateConfig.interface1816 invalidates diffHash on both routes.
    const cfgRes = await srv.call('PUT', `/api/gates/${GATE_PHONE}/prefs`, {
      gateConfig: { interface1816: 'Y', memorySize: '2000', siteName: 'MainSite' },
    });
    assert.equal(cfgRes.status, 200, cfgRes.raw);
    const refusedPost = await srv.call('POST', `/api/gates/${GATE_PHONE}/send`, {
      confirm: true,
      expectedDiffHash: h1,
    });
    assert.equal(refusedPost.status, 409, refusedPost.raw);
    assert.equal(refusedPost.body.code, 'SEND_PREVIEW_CHANGED');
    const refusedLocal = await srv.call('POST', `/api/gates/${GATE_PHONE}/local-sync/begin`, {
      what: 'send',
      expectedDiffHash: h1,
    });
    assert.equal(refusedLocal.status, 409, refusedLocal.raw);
    assert.equal(refusedLocal.body.code, 'SEND_PREVIEW_CHANGED');

    // 2. Non-meaningful change accepted by local-sync/begin with unchanged diffHash.
    const p2 = await srv.call('GET', `/api/gates/${GATE_PHONE}/send`);
    const h2 = String(p2.body.diffHash);
    assert.notEqual(h2, h1);
    const unusedPref2 = await srv.call('PUT', `/api/gates/${GATE_PHONE}/prefs`, {
      relayLabels: { '0': 'Main Entry' },
    });
    assert.equal(unusedPref2.status, 200, unusedPref2.raw);
    const okLocal = await srv.call('POST', `/api/gates/${GATE_PHONE}/local-sync/begin`, {
      what: 'send',
      expectedDiffHash: h2,
    });
    assert.equal(okLocal.status, 200, okLocal.raw);
    await srv.call('DELETE', `/api/gates/${GATE_PHONE}/local-sync/${String(okLocal.body.leaseId)}`);

    // 3. A -> B -> A rebind with unproven Tracker invalidates diffHash.
    await dk.run(srv.store, 'DELETE FROM managed_gates', []);
    await seedEditableGate(srv.store, GATE_PHONE, { dkCloudEntrySystemId: ENTRY_ID_A });
    const t1 = { enabled: true, tracker1: true, tracker2: false };
    await srv.call('PUT', `/api/gates/${GATE_PHONE}/prefs`, { tracker: t1 });
    await dk.run(
      srv.store,
      `INSERT INTO gate_cloud_operations (
        operation_id, phone, account_lock_key, entry_system_id, status,
        force_overwrite, account_fence_until, prepared_at, actor, job_origin,
        non_binary_intent, created_at, updated_at
      ) VALUES ($1, $2, 'dksuser', $3, 'verified', false, now() + interval '5 minutes', now() - interval '10 minutes', 'admin', 'web', $4::jsonb, now() - interval '10 minutes', now() - interval '9 minutes')`,
      [crypto.randomUUID(), GATE_PHONE, ENTRY_ID_A, JSON.stringify(t1)],
    );
    const editA = await srv.call('PUT', `/api/gates/${GATE_PHONE}/residents/101`, {
      name: 'Cloud Edit A',
    });
    assert.equal(editA.status, 200, editA.raw);
    const previewA = await srv.call('GET', `/api/gates/${GATE_PHONE}/send`);
    assert.equal(previewA.status, 200, previewA.raw);
    assert.equal(previewA.body.nonBinaryPending, false);
    const hashA = String(previewA.body.diffHash);

    // Rebind A -> B, record an abandoned operation on B (unproving Tracker), then rebind B -> A.
    const toB = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_B,
    });
    assert.equal(toB.status, 200, toB.raw);
    await dk.run(
      srv.store,
      `INSERT INTO gate_cloud_operations (
        operation_id, phone, account_lock_key, entry_system_id, status,
        force_overwrite, account_fence_until, prepared_at, actor, job_origin,
        created_at, updated_at
      ) VALUES ($1, $2, 'dksuser', $3, 'abandoned', false, now() + interval '5 minutes', now() - interval '1 minute', 'admin', 'web', now() - interval '1 minute', now() - interval '1 minute')`,
      [crypto.randomUUID(), GATE_PHONE, ENTRY_ID_B],
    );
    const backToA = await srv.call('PUT', `/api/gates/${GATE_PHONE}/login`, {
      dkCloudEnabled: true,
      dkCloudEntrySystemId: ENTRY_ID_A,
    });
    assert.equal(backToA.status, 200, backToA.raw);

    const previewA2 = await srv.call('GET', `/api/gates/${GATE_PHONE}/send`);
    assert.equal(previewA2.status, 200, previewA2.raw);
    assert.equal(previewA2.body.nonBinaryPending, true);
    assert.notEqual(previewA2.body.diffHash, hashA);

    const staleSend = await srv.call('POST', `/api/gates/${GATE_PHONE}/send`, {
      confirm: true,
      expectedDiffHash: hashA,
    });
    assert.equal(staleSend.status, 409, staleSend.raw);
    assert.equal(staleSend.body.code, 'SEND_PREVIEW_CHANGED');
  } finally {
    await srv.close();
  }
});

test('closeForUser during held SELECT on GET /events aborts before hijack/onStart and opens no orphan stream', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-events-revoke-'));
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
    await seedEditableGate(store, GATE_PHONE);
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
    const gateRec = await dk.getGate(store, GATE_PHONE);
    assert.ok(gateRec);

    const atSelect = Promise.withResolvers<void>();
    const releaseSelect = Promise.withResolvers<void>();
    const origQuery = store.db.query.bind(store.db);
    let armed = true;
    store.db.query = ((...args: Parameters<typeof origQuery>) => {
      const sql =
        typeof args[0] === 'string' ? args[0] : ((args[0] as { text?: string }).text ?? '');
      if (armed && /FROM managed_gates WHERE phone = \$1/i.test(sql)) {
        armed = false;
        atSelect.resolve();
        return releaseSelect.promise.then(() => origQuery(...args));
      }
      return origQuery(...args);
    }) as typeof store.db.query;

    let hijacked = false;
    let wroteHeaders = false;
    const nowMs = Date.now();
    const session: Session = {
      tokenHash: 'test-token-hash',
      user: 'admin',
      gate: GATE_PHONE,
      mustChangePassword: false,
      strongAt: nowMs,
      signedInAt: nowMs,
      authClass: 'full',
      oauthGrantId: null,
      oauthClientType: null,
      oauthOrigin: null,
    };
    const fakeReq = { raw: { destroyed: false, on() {} } } as unknown as FastifyRequest;
    const fakeReply = {
      hijack() {
        hijacked = true;
      },
      raw: {
        destroyed: false,
        writableEnded: false,
        writeHead() {
          wroteHeaders = true;
        },
        write() {},
        end() {},
        on() {},
      },
    } as unknown as FastifyReply;

    try {
      const resPromise = getEvents.handler({
        session,
        gate: modules.context.asGate(gateRec, 'admin', 'admin'),
        body: {},
        params: { phone: GATE_PHONE },
        req: fakeReq,
        reply: fakeReply,
      });
      await atSelect.promise;
      modules.context.gateEvents.closeForUser('admin', GATE_PHONE);
      releaseSelect.resolve();
      const res = (await resPromise) as [number, Record<string, unknown>];
      assert.equal(res[0], 403);
      assert.equal(hijacked, false, 'revoked request must not hijack SSE response');
      assert.equal(wroteHeaders, false, 'revoked request must not write SSE headers');
    } finally {
      store.db.query = origQuery;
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

test('identical non-cloud SOAP gates without explicit dksPhone produce different diffHashes', async () => {
  const srv = await startCloudServer({ cloudWebEnabled: false });
  try {
    await seedEditableGate(srv.store, GATE_PHONE);
    await seedEditableGate(srv.store, OTHER_PHONE);
    for (const phone of [GATE_PHONE, OTHER_PHONE]) {
      const edit = await srv.call('PUT', `/api/gates/${phone}/residents/101`, {
        name: 'Identical Edit',
      });
      assert.equal(edit.status, 200, edit.raw);
    }

    const previewA = await srv.call('GET', `/api/gates/${GATE_PHONE}/send`);
    const previewB = await srv.call('GET', `/api/gates/${OTHER_PHONE}/send`);
    assert.equal(previewA.status, 200, previewA.raw);
    assert.equal(previewB.status, 200, previewB.raw);
    const hashA = String(previewA.body.diffHash);
    const hashB = String(previewB.body.diffHash);
    assert.notEqual(hashA, hashB, 'diffHash must bind to gate phoneNumber');

    const crossSend = await srv.call('POST', `/api/gates/${OTHER_PHONE}/send`, {
      confirm: true,
      expectedDiffHash: hashA,
    });
    assert.equal(crossSend.status, 409, crossSend.raw);
    assert.equal(crossSend.body.code, 'SEND_PREVIEW_CHANGED');
  } finally {
    await srv.close();
  }
});

test('emitGateChanged updates account key on open SSE subscribers without reconnecting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-events-rekey-'));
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
    await seedEditableGate(store, GATE_PHONE);
    const before = await dk.getGate(store, GATE_PHONE);
    assert.ok(before);
    const config = dk.loadConfig({ file, env: {}, args: [] });
    const modules = createModules(
      { config, store, cameras: dk.createCameraRunner({}), mailer: null },
      () => 0,
    );
    const received: string[] = [];
    const oldAccount = dk.lockKeyOf(before);
    const unsub = modules.context.gateEvents.subscribe(
      GATE_PHONE,
      (ev) => {
        if (ev.type === 'relay') received.push(ev.reason);
        if (ev.type === 'gate') received.push('gate');
      },
      { account: oldAccount, user: 'admin' },
    );
    try {
      modules.context.gateEvents.emitForAccount(oldAccount, OTHER_PHONE, {
        type: 'relay',
        reason: 'old-before',
      });
      const updated = await dk.updateGateLogin(
        store,
        GATE_PHONE,
        { dksUser: 'OTHERUSER' },
        { actor: 'admin' },
      );
      assert.ok(updated);
      const newAccount = dk.lockKeyOf(updated);
      assert.notEqual(newAccount, oldAccount);
      modules.context.gateEvents.emitForAccount(newAccount, OTHER_PHONE, {
        type: 'relay',
        reason: 'new-before-emit',
      });
      await modules.context.emitGateChanged(GATE_PHONE, updated);
      modules.context.gateEvents.emitForAccount(oldAccount, OTHER_PHONE, {
        type: 'relay',
        reason: 'old-after',
      });
      modules.context.gateEvents.emitForAccount(newAccount, OTHER_PHONE, {
        type: 'relay',
        reason: 'new-after',
      });
      assert.deepEqual(received, ['old-before', 'gate', 'new-after']);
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
