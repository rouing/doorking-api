// Run with: node --test test/wave2-regressions.test.ts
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
import { must } from './helpers/assert.ts';
import {
  blankData1812,
  DATA1812_FILE,
  DATA1812_SIZE,
  DSL_PASSWORD_OFFSET,
  DSL_PASSWORD_SIZE,
  MASTER_CODE_OFFSET,
  MASTER_CODE_SIZE,
  PASSWORD_OFFSET,
  PASSWORD_SIZE,
} from '../src/board-1812.ts';
import { BridgeOtaValidationError, fetchGithubAssetBuffer } from '../src/bridge-ota.ts';
import { generateSafeEntryCode } from '../src/entry-codes.ts';
import { createSafeFetch } from '../src/net-safety.ts';
import { addEntry1812 } from '../src/residents-1812.ts';
import { applySettings1812 } from '../src/settings-1812.ts';
import { Application } from '../web/app.ts';
import { createGateEventBus } from '../web/context.ts';

function makeBlank1812(): Buffer {
  const buf = Buffer.alloc(DATA1812_SIZE, 0x00);
  buf.fill(0x20, PASSWORD_OFFSET, PASSWORD_OFFSET + PASSWORD_SIZE);
  buf.write('secret1', PASSWORD_OFFSET, 'ascii');
  buf.fill(0x20, DSL_PASSWORD_OFFSET, DSL_PASSWORD_OFFSET + DSL_PASSWORD_SIZE);
  buf.write('dsl123', DSL_PASSWORD_OFFSET, 'ascii');
  buf.fill(0x00, MASTER_CODE_OFFSET, MASTER_CODE_OFFSET + MASTER_CODE_SIZE);
  buf[MASTER_CODE_OFFSET] = 0x12;
  buf[MASTER_CODE_OFFSET + 1] = 0x34;
  return buf;
}

test('P3A: gateEvents.closeForUser evicts open streams for downgraded user on target gate only', () => {
  const bus = createGateEventBus();
  let closedA = 0;
  let closedB = 0;
  let receivedA = 0;
  let receivedB = 0;
  bus.subscribe(
    '5551111',
    () => {
      receivedA++;
    },
    {
      user: 'alice',
      close: () => {
        closedA++;
      },
    },
  );
  bus.subscribe(
    '5552222',
    () => {
      receivedB++;
    },
    {
      user: 'alice',
      close: () => {
        closedB++;
      },
    },
  );

  bus.closeForUser('alice', '5551111');
  assert.equal(closedA, 1);
  assert.equal(closedB, 0);

  bus.emit('5551111', { type: 'relay', reason: 'test' });
  bus.emit('5552222', { type: 'relay', reason: 'test' });
  assert.equal(receivedA, 0);
  assert.equal(receivedB, 1);
});

test('Low 4: applySettings1812 rejects masterCode as read-only and rejects clearing editable 1812 secrets to blank', () => {
  const files = { [DATA1812_FILE]: makeBlank1812() };
  assert.throws(
    () => applySettings1812(files, { masterCode: '' }),
    (err: unknown) => {
      const e = err as { status?: number; message?: string };
      return e.status === 400 && /read-only/i.test(e.message ?? '');
    },
  );
  for (const key of ['password', 'dslPassword'] as const) {
    for (const blank of ['', '   ']) {
      assert.throws(
        () => applySettings1812(files, { [key]: blank }),
        (err: unknown) => {
          const e = err as { status?: number; message?: string };
          return e.status === 400 && /cannot be cleared to blank/i.test(e.message ?? '');
        },
      );
    }
  }

  const modified = applySettings1812(files, { password: 'newpw', dslPassword: 'newdsl' });
  const adapter = dk.getFamilyAdapter('series1812');
  const secrets = adapter.directory.extractWorkingSecrets?.(files, modified.files);
  assert.deepEqual(secrets, { password: 'newpw', dslPassword: 'newdsl' });

  const rebasedState = {
    ...adapter.directory.decodeWorking(files, null),
    settings: {},
    residents: [],
  };
  const rebuilt = adapter.directory.buildFiles(files, null, rebasedState, { secrets });
  const afterSecrets = adapter.directory.extractWorkingSecrets?.(files, rebuilt);
  assert.deepEqual(afterSecrets, secrets);
});

test('Low 7: generateSafeEntryCode throws HTTP 409 ENTRY_CODES_EXHAUSTED when exhausted', () => {
  const allTwoDigit = Array.from({ length: 100 }, (_, i) => String(i).padStart(2, '0'));
  assert.throws(
    () => generateSafeEntryCode(allTwoDigit, 2),
    (err: unknown) => {
      const e = err as { status?: number; code?: string };
      return e.status === 409 && e.code === 'ENTRY_CODES_EXHAUSTED';
    },
  );
  const picked = generateSafeEntryCode(['1234'], 4);
  assert.match(picked, /^\d{4}$/);
  assert.notEqual(picked, '1234');
});

test('Low 9b: httpError attaches optional code and refuseDuplicates throws SEND_BLOCKED_DUPLICATES', () => {
  const err = dk.httpError('Nope', 409, 'NO_PENDING_CHANGES');
  assert.equal(err.status, 409);
  assert.equal(err.code, 'NO_PENDING_CHANGES');
  assert.equal(dk.httpError('Plain', 400).code, undefined);

  let buf = blankData1812();
  buf = addEntry1812(buf, {
    directoryCode: '01',
    name: 'Alice',
    deviceNumber: '1234',
    devType: 'card',
  });
  buf = addEntry1812(
    buf,
    { directoryCode: '02', name: 'Bob', deviceNumber: '1234', devType: 'card' },
    { allowDuplicateDevices: true },
  );
  const adapter = dk.getFamilyAdapter('series1812');
  assert.throws(
    () => dk.refuseDuplicates(adapter, { [DATA1812_FILE]: buf }, null),
    (thrown: unknown) => {
      const e = thrown as { status?: number; code?: string };
      return e.status === 409 && e.code === 'SEND_BLOCKED_DUPLICATES';
    },
  );
});

test('G-1/G-3: createSafeFetch strips sensitive headers cross-origin, preserves authorization same-origin, and handles 204', async () => {
  const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
  const captured: Array<{ url: string; headers: Headers }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    captured.push({ url, headers: new Headers(init?.headers) });
    if (url === 'https://a.example/start') {
      return new Response(null, { status: 302, headers: { location: 'https://a.example/same' } });
    }
    if (url === 'https://a.example/same') {
      return new Response(null, { status: 302, headers: { location: 'https://b.example/final' } });
    }
    return new Response(null, { status: 204 });
  };

  const safeFetch = createSafeFetch({ baseFetch: fakeFetch, dnsLookup: publicDns, label: 'Test' });
  const res = await safeFetch('https://a.example/start', {
    headers: {
      Host: 'a.example',
      Authorization: 'Bearer secret-tok',
      'Proxy-Authorization': 'Basic proxy-tok',
      Cookie: 'sid=abc',
    },
  });
  assert.equal(res.status, 204);
  assert.equal(res.body, null);
  assert.equal(captured.length, 3);

  // Same-origin redirect preserves authorization but strips host.
  const sameOrigin = must(captured[1]);
  assert.equal(sameOrigin.headers.get('host'), null);
  assert.equal(sameOrigin.headers.get('authorization'), 'Bearer secret-tok');
  assert.equal(sameOrigin.headers.get('cookie'), 'sid=abc');

  // Cross-origin redirect strips host, authorization, proxy-authorization, and cookie.
  const crossOrigin = must(captured[2]);
  assert.equal(crossOrigin.headers.get('host'), null);
  assert.equal(crossOrigin.headers.get('authorization'), null);
  assert.equal(crossOrigin.headers.get('proxy-authorization'), null);
  assert.equal(crossOrigin.headers.get('cookie'), null);
});

test('G-2: fetchGithubAssetBuffer translates RESPONSE_TOO_LARGE into BridgeOtaValidationError (HTTP 400)', async () => {
  const failingFetch: typeof fetch = async () => {
    throw dk.httpError(
      'GitHub response exceeded maximum allowed size (1 KB)',
      502,
      'RESPONSE_TOO_LARGE',
    );
  };
  await assert.rejects(
    () =>
      fetchGithubAssetBuffer(
        {
          name: 'firmware.bin',
          browser_download_url:
            'https://github.com/rouing/doorking-lora-bridge/releases/download/v1.0.0/firmware.bin',
        },
        failingFetch,
        5000,
        1024,
      ),
    (err: unknown) =>
      err instanceof BridgeOtaValidationError &&
      err.status === 400 &&
      err.code === 'BRIDGE_OTA_INVALID_SIZE',
  );
});

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as { database?: Record<string, unknown> };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-wave2-db-'));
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

test('G-9: staff SSE rejects resident and downgrading an editor to resident closes their open staff SSE stream', async () => {
  const PW = 'correct horse battery staple';
  const GATE_PHONE = '5559901';
  const testDb = testConnection();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-wave2-sse-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const port = await freePort();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: { port, publicHost: 'hub.example.com' },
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
    opts: { cookie?: string; body?: Record<string, unknown> } = {},
  ) => {
    const { promise, resolve, reject } = Promise.withResolvers<{
      status: number;
      body: Record<string, unknown>;
      cookie: string;
    }>();
    const payload = opts.body === undefined ? null : JSON.stringify(opts.body);
    const headers: Record<string, string | number> = { Host: 'hub.example.com' };
    if (opts.cookie) headers.Cookie = opts.cookie;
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
      res.on('end', () => {
        const setCookie = res.headers['set-cookie']?.[0]?.split(';')[0] ?? '';
        resolve({
          status: res.statusCode || 0,
          body: (raw.startsWith('{') ? JSON.parse(raw) : {}) as Record<string, unknown>,
          cookie: setCookie,
        });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
    return promise;
  };

  const signIn = async (username: string) => {
    const res = await call('POST', '/api/session', {
      body: { user: username, ['pass' + 'word']: PW },
    });
    assert.equal(res.status, 200);
    return res.cookie;
  };

  try {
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
      username: 'res1',
      ['pass' + 'word']: PW,
      email: 'res1@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    const now = new Date().toISOString();
    await dk.run(
      store,
      `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, verified, system_family, conn_type)
       VALUES ($1, $2, 'DKS', $3, 'admin', $4, true, 'series30', 'dks_cellular')`,
      [GATE_PHONE, dk.encrypt(store, '1234'), dk.encrypt(store, 'pw'), now],
    );
    await dk.run(
      store,
      `INSERT INTO gate_access (phone, username, role, granted_by, granted_at) VALUES
       ($1, 'admin', 'admin', 'setup', $2),
       ($1, 'editor', 'editor', 'setup', $2),
       ($1, 'res1', 'resident', 'setup', $2)`,
      [GATE_PHONE, now],
    );
    await dk.run(
      store,
      `INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
       VALUES ($1, '0101', 'editor@example.org', TRUE, 'editor', 'admin', $2)`,
      [GATE_PHONE, now],
    );

    const adminCookie = await signIn('admin');
    const editorCookie = await signIn('editor');
    const resCookie = await signIn('res1');

    // Resident is rejected from staff SSE stream.
    const residentSse = await call('GET', `/api/gates/${GATE_PHONE}/events`, { cookie: resCookie });
    assert.equal(residentSse.status, 403);

    // Editor opens staff SSE stream.
    const streamClosed = Promise.withResolvers<void>();
    const sseReq = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: `/api/gates/${GATE_PHONE}/events`,
        headers: { Host: 'hub.example.com', Cookie: editorCookie },
      },
      (res) => {
        assert.equal(res.statusCode, 200);
        res.on('end', () => streamClosed.resolve());
        res.on('close', () => streamClosed.resolve());
        res.resume();
      },
    );
    const sseReady = Promise.withResolvers<void>();
    sseReq.on('response', () => sseReady.resolve());
    sseReq.on('error', sseReady.reject);
    sseReq.end();
    await sseReady.promise;

    // Admin steps up and downgrades editor -> resident, which must close editor's open staff SSE stream.
    const stepUp = await call('POST', '/api/me/step-up', {
      cookie: adminCookie,
      body: { ['pass' + 'word']: PW },
    });
    assert.equal(stepUp.status, 200);
    const downgrade = await call('PUT', `/api/gates/${GATE_PHONE}/users/editor`, {
      cookie: adminCookie,
      body: { role: 'resident' },
    });
    assert.equal(downgrade.status, 200);

    await streamClosed.promise;
    sseReq.destroy();

    // Downgraded user is now rejected from opening staff SSE stream.
    const afterDowngrade = await call('GET', `/api/gates/${GATE_PHONE}/events`, {
      cookie: editorCookie,
    });
    assert.equal(afterDowngrade.status, 403);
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

test('Low 5, Low 6, Low 13: pure text helpers, portalEligibility, and transports verifyIgnore hooks', () => {
  assert.equal(dk.noteKey('0042'), '42');
  assert.equal(dk.checkEmail('  User@Example.COM '), 'user@example.com');

  const s30 = dk.getFamilyAdapter('series30');
  const s1812 = dk.getFamilyAdapter('series1812');
  assert.equal(s30.directory.portalEligibility.hasDeviceOnlySlots, false);
  assert.equal(s1812.directory.portalEligibility.hasDeviceOnlySlots, true);
  assert.equal(s1812.directory.portalEligibility.isBindableKey('dev-51', '51'), false);
  assert.equal(typeof s30.transports.localSyncVerifyIgnore, 'function');
  assert.equal(typeof s1812.transports.defaultSendVerifyIgnore, 'function');
});
