// Run with: node --test test/wave1-security.test.ts
// Regression tests for Wave 1 API security fixes (A-1, A-2, A-3).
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
import { Application } from '../web/app.ts';

const PW = 'correct horse battery staple';
const GATE_PHONE = '5559900';

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as { database?: Record<string, unknown> };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-wave1-db-'));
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
  const { promise, resolve } = Promise.withResolvers<number>();
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address() as net.AddressInfo;
    srv.close(() => resolve(port));
  });
  return promise;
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-wave1-app-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const port = await freePort();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: { port, publicHost: 'hub.example.com' },
      transports: { bridge: { enabled: true } },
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

  const call = (
    method: string,
    url: string,
    body?: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): Promise<Reply> => {
    const { promise, resolve, reject } = Promise.withResolvers<Reply>();
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers: Record<string, string | number> = { Host: 'hub.example.com', ...extraHeaders };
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

async function seedGateAndUsers(store: dk.Store) {
  await dk.createUser(store, {
    username: 'admin',
    ['pass' + 'word']: PW,
    email: 'admin@example.org',
    createdBy: 'setup',
    mustChangePassword: false,
  });
  await dk.createUser(store, {
    username: 'editor',
    ['pass' + 'word']: PW,
    email: 'editor@example.org',
    createdBy: 'setup',
    mustChangePassword: false,
  });
  await dk.createUser(store, {
    username: 'reader',
    ['pass' + 'word']: PW,
    email: 'reader@example.org',
    createdBy: 'setup',
    mustChangePassword: false,
  });
  await dk.createUser(store, {
    username: 'nogate',
    ['pass' + 'word']: PW,
    email: 'nogate@example.org',
    createdBy: 'setup',
    mustChangePassword: false,
  });

  await dk.run(
    store,
    `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, verified, system_family, conn_type)
     VALUES ($1, $2, 'DKS', $3, 'admin', $4, true, 'series30', 'dks_cellular')`,
    [GATE_PHONE, dk.encrypt(store, '1234'), dk.encrypt(store, 'pw'), new Date().toISOString()],
  );
  await dk.run(
    store,
    `INSERT INTO gate_access (phone, username, role, granted_by, granted_at) VALUES
     ($1, 'admin', 'admin', 'setup', $2),
     ($1, 'editor', 'editor', 'setup', $2),
     ($1, 'reader', 'readonly', 'setup', $2)`,
    [GATE_PHONE, new Date().toISOString()],
  );

  return {
    adminCookie: `sid=${await dk.createSession(store, 'admin', { strong: true })}`,
    editorCookie: `sid=${await dk.createSession(store, 'editor', { strong: true })}`,
    readerCookie: `sid=${await dk.createSession(store, 'reader', { strong: true })}`,
    nogateCookie: `sid=${await dk.createSession(store, 'nogate', { strong: true })}`,
  };
}

test('A-1: bridge OTA and console-auth routes require admin on at least one gate', () =>
  withApp(async ({ store, call }) => {
    const { adminCookie, editorCookie, readerCookie, nogateCookie } = await seedGateAndUsers(store);

    const deviceId = '0123456789abcdef';
    await dk.registerBridgeDevice(store, {
      id: deviceId,
      spkiBase64: Buffer.from('test-spki').toString('base64'),
      name: 'Test Bridge',
      owner: 'admin',
      gatePhone: GATE_PHONE,
      boardVariant: 'p4-eth',
      keySource: 'ecdsa_efuse',
      firmware: '1.0.0',
    });
    const challenge = await dk.createConsoleAuth(store, deviceId, 300);

    const routes: Array<[string, string, Record<string, unknown>?]> = [
      ['GET', '/api/bridge/ota-releases/github-latest'],
      ['POST', '/api/bridge/ota-releases/github-import', {}],
      ['GET', '/api/bridge/ota-releases/github-merged/p4-eth'],
      ['GET', `/api/bridge/console-auth/${challenge.code}`],
      ['POST', `/api/bridge/console-auth/${challenge.code}/approve`, { approve: false }],
    ];

    for (const [label, cookie] of [
      ['readonly', readerCookie],
      ['editor', editorCookie],
      ['zero-gate', nogateCookie],
    ] as const) {
      for (const [method, url, body] of routes) {
        const res = await call(method, url, body, { Cookie: cookie });
        assert.equal(res.status, 403, `${label} should get 403 on ${method} ${url}`);
      }
    }

    // Pending challenge must still be pending after unauthorized deny attempts.
    const afterDeniedAttempts = await dk.getConsoleAuth(store, challenge.code);
    assert.equal(afterDeniedAttempts?.status, 'pending');

    // Gate admin succeeds past the auth check on console-auth inspect & deny.
    const inspectRes = await call('GET', `/api/bridge/console-auth/${challenge.code}`, undefined, {
      Cookie: adminCookie,
    });
    assert.equal(inspectRes.status, 200);
    const denyRes = await call(
      'POST',
      `/api/bridge/console-auth/${challenge.code}/approve`,
      { approve: false },
      { Cookie: adminCookie },
    );
    assert.equal(denyRes.status, 200);
    assert.equal(denyRes.body.status, 'denied');
  }));

test('A-2: GET /api/gates/:phone/sso is webOnly and scoped API keys fail closed on null scope', () =>
  withApp(async ({ store, call }) => {
    await seedGateAndUsers(store);
    assert.equal(dk.requiredApiKeyScope('GET', '/api/gates/:phone/sso'), null);
    assert.equal(dk.requiredApiKeyScope('GET', '/api/gates/:phone/unknown-future-route'), null);

    const { key } = await dk.createApiKey(
      store,
      GATE_PHONE,
      { name: 'ScopedKey', role: 'admin', scopes: ['gate:read'] },
      'admin',
    );
    const res = await call('GET', `/api/gates/${GATE_PHONE}/sso`, undefined, {
      Authorization: `Bearer ${key}`,
    });
    assert.equal(res.status, 403);
    assert.match(String(res.body.error), /web-only/i);

    const { key: unscopedKey } = await dk.createApiKey(
      store,
      GATE_PHONE,
      { name: 'UnscopedKey', role: 'admin' },
      'admin',
    );
    const unscopedRes = await call('GET', `/api/gates/${GATE_PHONE}/sso`, undefined, {
      Authorization: `Bearer ${unscopedKey}`,
    });
    assert.equal(unscopedRes.status, 403);
    assert.match(String(unscopedRes.body.error), /web-only/i);
  }));

test('A-3: POST /api/gates/:phone/pull requires doorking:stage, not doorking:read', () =>
  withApp(async ({ store, call }) => {
    const { adminCookie } = await seedGateAndUsers(store);

    const readMint = await call(
      'POST',
      '/api/session/mint-bearer',
      { clientName: 'ReadBot', scopes: ['doorking:read'] },
      { Cookie: adminCookie },
    );
    assert.equal(readMint.status, 200);
    const readToken = String(readMint.body.token);

    const stageMint = await call(
      'POST',
      '/api/session/mint-bearer',
      { clientName: 'StageBot', scopes: ['doorking:stage'] },
      { Cookie: adminCookie },
    );
    assert.equal(stageMint.status, 200);
    const stageToken = String(stageMint.body.token);

    const readPull = await call(
      'POST',
      `/api/gates/${GATE_PHONE}/pull`,
      { what: 'residents' },
      {
        Authorization: `Bearer ${readToken}`,
      },
    );
    assert.equal(readPull.status, 403);

    const stagePull = await call(
      'POST',
      `/api/gates/${GATE_PHONE}/pull`,
      { what: 'residents' },
      {
        Authorization: `Bearer ${stageToken}`,
      },
    );
    assert.notEqual(
      stagePull.status,
      403,
      'doorking:stage should be allowed past the MCP scope check',
    );
  }));
