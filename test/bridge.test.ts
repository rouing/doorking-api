// Run with: node --test test/bridge.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { reset as resetLogging } from '@logtape/logtape';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { WebSocket } from 'ws';
import * as dk from '../index.ts';
import { Application } from '../web/app.ts';
import { addressKeyOf, bridgeHostOf } from '../web/bridges.ts';
import { configureLogging } from '../src/logging.ts';
import { SimDevice } from './fixtures/bridge/sim-device.mjs';
import {
  generateDeviceKeyPair,
  parseWssUrl,
  signAuthPayload,
} from './fixtures/bridge/protocol.mjs';
import { must } from './helpers/assert.ts';

interface SimDeviceHandle {
  deviceId: string;
  claimCode: string | null;
  serverState: string | null;
  keys: { publicKeySpkiBase64: string; privateKey: crypto.KeyObject };
  ws: WebSocket | null;
  connect(): Promise<void>;
  waitFor(event: string, timeoutMs?: number): Promise<unknown>;
  getClaimCodeHash(): string | null;
  close(): Promise<void>;
}
const TypedSimDevice = SimDevice as unknown as new (
  opts: Record<string, unknown>,
) => SimDeviceHandle;

const VECTORS_DIR = path.join(import.meta.dirname, 'fixtures', 'bridge', 'vectors');
const CLAIM_VECTORS = JSON.parse(
  fs.readFileSync(path.join(VECTORS_DIR, 'claim_code.json'), 'utf8'),
) as {
  deviceId: string;
  cases: Array<{ name: string; bytesHex: string; claimCode: string; claimCodeHash: string }>;
  negativeUnhyphenated: {
    canonicalClaimCode: string;
    canonicalHash: string;
    unhyphenatedHash: string;
  };
  invalidFormats: string[];
};
const PROTOCOL_VECTORS = JSON.parse(
  fs.readFileSync(path.join(VECTORS_DIR, 'protocol.json'), 'utf8'),
) as {
  urls: {
    valid: Array<{ url: string; signedHost: string; port: number }>;
    rejected: string[];
  };
  auth: {
    deviceId: string;
    publicKeySpkiBase64: string;
    host: string;
    nonce: string;
    signatureBase64: string;
  };
  sessions: {
    valid: Array<Record<string, unknown>>;
    rejected: Array<Record<string, unknown>>;
    validAcks: Array<Record<string, unknown>>;
    rejectedAcks: Array<Record<string, unknown>>;
    validCredits: Array<Record<string, unknown>>;
    rejectedCredits: Array<Record<string, unknown>>;
  };
  hello: {
    valid: Array<Record<string, unknown>>;
  };
};

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as {
      database?: Record<string, unknown>;
    };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-testdb-'));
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

async function createTlsProxy(
  targetPort: number,
  defaultHost = 'bridge.example.test',
): Promise<{ port: number; close: () => Promise<void> }> {
  const { execFileSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-tls-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      `/CN=${defaultHost}`,
    ],
    { stdio: 'ignore' },
  );
  const key = fs.readFileSync(keyPath);
  const cert = fs.readFileSync(certPath);

  const tlsSockets = new Set<tls.TLSSocket>();
  const srv = tls.createServer({ key, cert }, (tlsSocket) => {
    tlsSockets.add(tlsSocket);
    tlsSocket.on('close', () => tlsSockets.delete(tlsSocket));
    const upstream = net.connect(targetPort, '127.0.0.1');
    let rewritten = false;
    tlsSocket.on('data', (chunk: Buffer) => {
      if (!rewritten) {
        rewritten = true;
        const text = chunk.toString('latin1');
        const idx = text.indexOf('\r\n\r\n');
        if (idx !== -1) {
          const head = text.slice(0, idx).replace(/^Host: .*$/im, `Host: ${defaultHost}`);
          const rest = chunk.subarray(idx);
          upstream.write(Buffer.concat([Buffer.from(head, 'latin1'), rest]));
          return;
        }
      }
      upstream.write(chunk);
    });
    upstream.on('data', (chunk) => tlsSocket.write(chunk));
    tlsSocket.on('error', () => upstream.destroy());
    upstream.on('error', () => tlsSocket.destroy());
    tlsSocket.on('close', () => upstream.destroy());
    upstream.on('close', () => tlsSocket.destroy());
  });

  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as net.AddressInfo;
  return {
    port: addr.port,
    close: async () => {
      for (const s of tlsSockets) s.destroy();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function httpRequest(
  port: number,
  method: string,
  reqPath: string,
  opts: { host?: string; headers?: Record<string, string>; cookie?: string; body?: unknown } = {},
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
  cookies: string[];
}> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? null : JSON.stringify(opts.body);
    const headers: Record<string, string | number> = {
      Host: opts.host || `127.0.0.1:${port}`,
      ...(opts.cookie && { Cookie: opts.cookie }),
      ...(payload !== null && {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      }),
      ...(opts.headers || {}),
    };
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      let raw = '';
      res.on('data', (c) => {
        raw += c;
      });
      res.on('end', () => {
        let parsed: Record<string, unknown>;
        try {
          parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        } catch {
          parsed = { raw };
        }
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          body: parsed,
          cookies: res.headers['set-cookie'] || [],
        });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function withBridgeApp(
  opts: {
    publicHost?: string;
    bridgeEnabled?: boolean;
    trustProxy?: boolean;
    withLogFile?: boolean;
  } = {},
  fn: (ctx: {
    app: Application;
    port: number;
    store: dk.Store;
    dir: string;
    logFile?: string;
  }) => Promise<void>,
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-bridge-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const logsDir = path.join(dir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      server: {
        host: '127.0.0.1',
        publicHost: opts.publicHost ?? 'bridge.example.test',
        trustProxy: opts.trustProxy ?? false,
      },
      transports: {
        bridge: { enabled: opts.bridgeEnabled ?? true },
      },
      paths: {
        media: path.join(dir, 'media'),
        logs: logsDir,
      },
    }),
    { mode: 0o600 },
  );

  const config = dk.loadConfig({ file: cfgPath, env: {}, args: ['--port', '0'] });
  if (opts.withLogFile) {
    await configureLogging({ logsDir, toConsole: false, fileLevel: 'debug' });
  }
  const app = new Application({
    config,
    storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
    cameras: dk.createCameraRunner({}),
    mailer: null,
  });

  await app.start();
  const store = (app as unknown as { store: dk.Store }).store;
  try {
    await fn({
      app,
      port: app.port(),
      store,
      dir,
      logFile: opts.withLogFile ? path.join(logsDir, 'server.jsonl') : undefined,
    });
  } finally {
    await app.stop('test');
    if (opts.withLogFile) await resetLogging();
    const cleanupPool = new (await import('pg')).default.Pool(TEST_DB);
    await cleanupPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await cleanupPool.end();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function signInUser(
  port: number,
  store: dk.Store,
  username: string,
  opts: { role?: 'admin' | 'editor' | 'readonly' | 'none'; host?: string; stepUp?: boolean } = {},
): Promise<{ cookie: string }> {
  const host = opts.host || 'bridge.example.test';
  await dk.createUser(store, {
    username,
    password: 'correct horse battery staple',
    email: `${username}@example.test`,
    createdBy: 'setup',
    mustChangePassword: false,
  });
  if (opts.role && opts.role !== 'none') {
    await dk.grantAccess(store, '5551234567', username, opts.role, 'adminuser');
  }
  const res = await httpRequest(port, 'POST', '/api/session', {
    host,
    body: { user: username, password: 'correct horse battery staple' },
  });
  assert.equal(res.status, 200);
  const cookie = res.cookies.map((c) => c.split(';')[0]).join('; ');
  if (opts.stepUp !== false) {
    const su = await httpRequest(port, 'POST', '/api/me/step-up', {
      host,
      cookie,
      body: { password: 'correct horse battery staple' },
    });
    assert.equal(su.status, 200);
  }
  return { cookie };
}

const wsQueues = new WeakMap<WebSocket, string[]>();

function connectRawWs(
  port: number,
  reqPath: string,
  headers: Record<string, string>,
  opts: { autoPong?: boolean } = {},
): Promise<{ ws?: WebSocket; httpStatus?: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${reqPath}`, {
      followRedirects: false,
      headers,
      autoPong: opts.autoPong ?? true,
    });
    const q: string[] = [];
    wsQueues.set(ws, q);
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      q.push(buf.toString('utf8'));
    });
    ws.once('open', () => resolve({ ws }));
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve({ httpStatus: res.statusCode || 0 });
    });
    ws.once('error', () => {
      // handled by unexpected-response or close
    });
  });
}

function waitForClose(ws: WebSocket, timeoutMs = 5000): Promise<number> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve(1006);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timed out waiting for ws close')), timeoutMs);
    ws.once('close', (code) => {
      clearTimeout(t);
      resolve(code);
    });
  });
}

function nextTextJson(ws: WebSocket, timeoutMs = 5000): Promise<Record<string, unknown>> {
  const q = wsQueues.get(ws);
  if (q && q.length > 0) {
    return Promise.resolve(JSON.parse(must(q.shift())) as Record<string, unknown>);
  }
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      ws.off('message', onMsg);
      ws.off('close', onClose);
      reject(new Error('timed out waiting for ws message'));
    }, timeoutMs);
    const onMsg = (data: Buffer, isBinary: boolean) => {
      if (isBinary) return;
      if (q && q.length > 0) q.shift();
      clearTimeout(t);
      ws.off('message', onMsg);
      ws.off('close', onClose);
      resolve(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    };
    const onClose = (code: number) => {
      clearTimeout(t);
      ws.off('message', onMsg);
      reject(new Error(`ws closed (${code}) before message arrived`));
    };
    ws.on('message', onMsg);
    ws.once('close', onClose);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Golden vector & helper checks

test('golden vectors: claim code formatting, hashing, URLs, auth signature, and message parsing', () => {
  for (const c of CLAIM_VECTORS.cases) {
    assert.equal(dk.normalizeClaimCode(c.claimCode), c.claimCode);
    assert.equal(dk.claimCodeHashOf(CLAIM_VECTORS.deviceId, c.claimCode), c.claimCodeHash);
  }
  assert.notEqual(
    CLAIM_VECTORS.negativeUnhyphenated.canonicalHash,
    CLAIM_VECTORS.negativeUnhyphenated.unhyphenatedHash,
  );
  assert.equal(dk.normalizeClaimCode('04HMASW9'), '04HM-ASW9');
  assert.equal(dk.normalizeClaimCode('04hm-asw9'), '04HM-ASW9');
  for (const bad of CLAIM_VECTORS.invalidFormats) {
    if (bad === '04HMASW9' || bad === '04hm-asw9') continue;
    assert.throws(
      () => dk.normalizeClaimCode(bad),
      (err: Error & { status?: number }) => err.status === 400,
    );
  }

  for (const u of PROTOCOL_VECTORS.urls.valid) {
    const parsed = parseWssUrl(u.url);
    assert.ok(parsed);
    assert.equal(parsed.signedHost, u.signedHost);
    assert.equal(parsed.port, u.port);
  }
  for (const bad of PROTOCOL_VECTORS.urls.rejected) {
    assert.equal(parseWssUrl(bad), null, `expected rejected url: ${bad}`);
  }

  const vAuth = dk.verifyBridgeAuth(
    {
      type: 'auth',
      v: 1,
      deviceId: PROTOCOL_VECTORS.auth.deviceId,
      publicKey: PROTOCOL_VECTORS.auth.publicKeySpkiBase64,
      signature: PROTOCOL_VECTORS.auth.signatureBase64,
    },
    {
      host: PROTOCOL_VECTORS.auth.host,
      nonce: PROTOCOL_VECTORS.auth.nonce,
      headerDeviceId: PROTOCOL_VECTORS.auth.deviceId,
    },
  );
  assert.equal(vAuth.ok, true);

  for (const h of PROTOCOL_VECTORS.hello.valid) {
    assert.equal(dk.parseDeviceMessage(JSON.stringify(h)).kind, 'hello');
  }
  for (const ack of PROTOCOL_VECTORS.sessions.validAcks) {
    assert.equal(dk.parseDeviceMessage(JSON.stringify(ack)).kind, 'session_ack');
  }
  for (const ack of PROTOCOL_VECTORS.sessions.rejectedAcks) {
    assert.equal(dk.parseDeviceMessage(JSON.stringify(ack)).kind, 'invalid');
  }
  for (const cr of PROTOCOL_VECTORS.sessions.validCredits) {
    assert.equal(dk.parseDeviceMessage(JSON.stringify(cr)).kind, 'credit');
  }
  for (const cr of PROTOCOL_VECTORS.sessions.rejectedCredits) {
    assert.equal(dk.parseDeviceMessage(JSON.stringify(cr)).kind, 'invalid');
  }

  assert.equal(bridgeHostOf('BRIDGE.EXAMPLE.TEST:443'), 'bridge.example.test');
  assert.equal(addressKeyOf('2001:db8:1:2::1'), '2001:db8:1:2::/64');
  assert.equal(addressKeyOf('2001:db8:1:2:ffff:ffff:ffff:ffff'), '2001:db8:1:2::/64');
  assert.equal(addressKeyOf('::ffff:192.0.2.5'), '192.0.2.5');
});

// ---------------------------------------------------------------------------------------------------------------
// 2. HTTP / Upgrade / Host / Disabled / Auth edge cases

test('bridge HTTP GET 426, shouldUpgradeCallback, PUBLIC_HOST unset, BRIDGE_ENABLED=false, Host:443', async () => {
  // BRIDGE_ENABLED=false
  await withBridgeApp({ bridgeEnabled: false }, async ({ port, store }) => {
    const getRes = await httpRequest(port, 'GET', dk.BRIDGE_WS_PATH, {
      host: 'bridge.example.test',
    });
    assert.equal(getRes.status, 426);
    assert.equal(getRes.body.error, 'This address accepts bridge devices over a WebSocket only.');

    const keys = generateDeviceKeyPair();
    const wsRes = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
      Host: 'bridge.example.test',
      Authorization: `DKS-Bridge ${keys.deviceId}`,
    });
    assert.equal(wsRes.httpStatus, 503);

    const { cookie } = await signInUser(port, store, 'alice');
    await dk.registerGate(
      store,
      {
        phoneNumber: '5551234567',
        systemFamily: 'series30',
        connType: 'local_serial',
        masterCode: '1234',
        dksUser: '',
        dksPassword: '',
      },
      'alice',
    );
    const meRes = await httpRequest(port, 'GET', '/api/gates/5551234567/bridges', {
      host: 'bridge.example.test',
      cookie,
    });
    assert.equal(meRes.status, 403);
    assert.equal(meRes.body.error, dk.BRIDGES_OFF);
    assert.equal(meRes.body.code, 'BRIDGES_OFF');

    await dk.run(store, "UPDATE managed_gates SET conn_type = 'serial_bridge' WHERE phone = $1", [
      '5551234567',
    ]);
    const pullOff = await httpRequest(port, 'POST', '/api/gates/5551234567/pull', {
      host: 'bridge.example.test',
      cookie,
      body: { what: 'residents' },
    });
    assert.equal(pullOff.status, 403);
    assert.equal(pullOff.body.error, dk.BRIDGES_OFF);
    assert.equal(pullOff.body.code, 'BRIDGES_OFF');
  });

  // PUBLIC_HOST unset
  await withBridgeApp({ publicHost: '' }, async ({ port }) => {
    const keys = generateDeviceKeyPair();
    const wsRes = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
      Host: 'bridge.example.test',
      Authorization: `DKS-Bridge ${keys.deviceId}`,
    });
    assert.equal(wsRes.httpStatus, 403);
  });

  // Enabled: shouldUpgradeCallback, wrong Host, Host:443, and auth failure modes
  await withBridgeApp({ publicHost: 'bridge.example.test' }, async ({ port, store }) => {
    // Plain request with Upgrade header on /api/health is served normally (shouldUpgradeCallback)
    const healthUpgrade = await httpRequest(port, 'GET', '/api/health', {
      host: 'bridge.example.test',
      headers: { Connection: 'Upgrade', Upgrade: 'websocket' },
    });
    assert.equal(healthUpgrade.status, 200);

    // Wrong path upgrade -> 404
    const keys = generateDeviceKeyPair();
    const wrongPath = await connectRawWs(port, '/api/other', {
      Host: 'bridge.example.test',
      Authorization: `DKS-Bridge ${keys.deviceId}`,
    });
    const { cookie: adminCookie } = await signInUser(port, store, 'portaladmin');
    await dk.registerGate(
      store,
      {
        phoneNumber: '5551234567',
        systemFamily: 'series30',
        connType: 'local_serial',
        masterCode: '1234',
        dksUser: '',
        dksPassword: '',
      },
      'portaladmin',
    );
    await dk.run(store, "UPDATE managed_gates SET conn_type = 'serial_bridge' WHERE phone = $1", [
      '5551234567',
    ]);
    await dk.setPrefs(store, '5551234567', {
      residentPortal: { enabled: true, buzzEnabled: true, buzzRelays: [0] },
    });
    const pullNone = await httpRequest(port, 'POST', '/api/gates/5551234567/pull', {
      host: 'bridge.example.test',
      cookie: adminCookie,
      body: { what: 'residents' },
    });
    assert.equal(pullNone.status, 409);
    assert.equal(pullNone.body.error, dk.BRIDGE_NONE);
    assert.equal(pullNone.body.code, 'BRIDGE_NONE');

    const buzzOffline = await httpRequest(port, 'POST', '/api/portal/gates/5551234567/buzz', {
      host: 'bridge.example.test',
      cookie: adminCookie,
      body: { relay: 0 },
    });
    assert.equal(buzzOffline.status, 503);
    assert.equal(buzzOffline.body.error, dk.BRIDGE_OFFLINE_RESIDENT);
    assert.equal(buzzOffline.body.code, 'BRIDGE_OFFLINE');

    await dk.registerGate(
      store,
      {
        phoneNumber: '5551234568',
        systemFamily: 'series30',
        connType: 'local_serial',
        masterCode: '1234',
        dksUser: '',
        dksPassword: '',
      },
      'portaladmin',
    );
    await dk.run(
      store,
      "UPDATE managed_gates SET conn_type = 'network_tcp', net_host = '192.168.1.50', net_port = 1040 WHERE phone = $1",
      ['5551234568'],
    );
    await dk.setPrefs(store, '5551234568', {
      residentPortal: { enabled: true, buzzEnabled: true, buzzRelays: [0] },
    });
    const buzzMasked = await httpRequest(port, 'POST', '/api/portal/gates/5551234568/buzz', {
      host: 'bridge.example.test',
      cookie: adminCookie,
      body: { relay: 0 },
    });
    assert.equal(buzzMasked.status, 403);
    assert.deepEqual(buzzMasked.body, {
      error: 'Direct gate connections are disabled for this gate on this server',
    });

    assert.equal(wrongPath.httpStatus, 404);

    // Wrong host -> 403
    const wrongHost = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
      Host: 'evil.example.test',
      Authorization: `DKS-Bridge ${keys.deviceId}`,
    });
    assert.equal(wrongHost.httpStatus, 403);

    // Malformed Authorization header -> 400
    const badAuthHdr = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
      Host: 'bridge.example.test',
      Authorization: 'Bearer abc',
    });
    assert.equal(badAuthHdr.httpStatus, 400);

    // Host: bridge.example.test:443 with signature over bare host -> accepted!
    const ok443 = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
      Host: 'bridge.example.test:443',
      Authorization: `DKS-Bridge ${keys.deviceId}`,
    });
    assert.ok(ok443.ws);
    const ch1 = await nextTextJson(ok443.ws);
    assert.equal(ch1.type, 'challenge');
    ok443.ws.send(
      JSON.stringify({
        type: 'auth',
        v: 1,
        deviceId: keys.deviceId,
        publicKey: keys.publicKeySpkiBase64,
        signature: signAuthPayload({
          privateKey: keys.privateKey,
          host: 'bridge.example.test',
          deviceId: keys.deviceId,
          nonce: String(ch1.nonce),
        }),
      }),
    );
    const w1 = await nextTextJson(ok443.ws);
    assert.equal(w1.type, 'welcome');
    assert.equal(w1.state, 'pending');
    ok443.ws.close();
    await waitForClose(ok443.ws);

    // Host: bridge.example.test:443 with signature over bridge.example.test:443 -> refused 4001!
    const bad443 = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
      Host: 'bridge.example.test:443',
      Authorization: `DKS-Bridge ${keys.deviceId}`,
    });
    assert.ok(bad443.ws);
    const ch2 = await nextTextJson(bad443.ws);
    bad443.ws.send(
      JSON.stringify({
        type: 'auth',
        v: 1,
        deviceId: keys.deviceId,
        publicKey: keys.publicKeySpkiBase64,
        signature: signAuthPayload({
          privateKey: keys.privateKey,
          host: 'bridge.example.test:443',
          deviceId: keys.deviceId,
          nonce: String(ch2.nonce),
        }),
      }),
    );
    assert.equal(await waitForClose(bad443.ws), 4001);

    // Binary frame before welcome -> 4001
    const binBeforeWelcome = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
      Host: 'bridge.example.test',
      Authorization: `DKS-Bridge ${keys.deviceId}`,
    });
    assert.ok(binBeforeWelcome.ws);
    await nextTextJson(binBeforeWelcome.ws);
    binBeforeWelcome.ws.send(Buffer.from([1, 2, 3]), { binary: true });
    assert.equal(await waitForClose(binBeforeWelcome.ws), 4001);

    // hello before auth -> 4001
    const helloFirst = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
      Host: 'bridge.example.test',
      Authorization: `DKS-Bridge ${keys.deviceId}`,
    });
    assert.ok(helloFirst.ws);
    await nextTextJson(helloFirst.ws);
    helloFirst.ws.send(JSON.stringify({ type: 'hello', protocol: 1 }));
    assert.equal(await waitForClose(helloFirst.ws), 4001);

    // Raw 64-byte r||s signature (non-DER) -> 4001
    const rawSigConn = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
      Host: 'bridge.example.test',
      Authorization: `DKS-Bridge ${keys.deviceId}`,
    });
    assert.ok(rawSigConn.ws);
    await nextTextJson(rawSigConn.ws);
    rawSigConn.ws.send(
      JSON.stringify({
        type: 'auth',
        v: 1,
        deviceId: keys.deviceId,
        publicKey: keys.publicKeySpkiBase64,
        signature: crypto.randomBytes(64).toString('base64'),
      }),
    );
    assert.equal(await waitForClose(rawSigConn.ws), 4001);

    // Oversize frame (> 16 KiB) -> 1009
    const bigConn = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
      Host: 'bridge.example.test',
      Authorization: `DKS-Bridge ${keys.deviceId}`,
    });
    assert.ok(bigConn.ws);
    await nextTextJson(bigConn.ws);
    bigConn.ws.send('x'.repeat(17_000));
    assert.equal(await waitForClose(bigConn.ws), 1009);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 3. SimDevice claim flow, 5-failure lockout, boot_button, logs clean, p4-eth vs p4-wifi6, mismatch, DC-8, AC routes

test('SimDevice claim flow, brute-force lockout, boot_button, identity, DC-8, AC-2..AC-10, RBAC, and shutdown 1012', async () => {
  await withBridgeApp(
    { publicHost: 'bridge.example.test', withLogFile: true },
    async ({ app, port, store, logFile }) => {
      const tlsProxy = await createTlsProxy(port, 'bridge.example.test');
      const sims: SimDeviceHandle[] = [];
      try {
        const admin = await signInUser(port, store, 'adminuser', { role: 'none' });
        await dk.registerGate(
          store,
          {
            phoneNumber: '5551234567',
            systemFamily: 'series30',
            connType: 'local_serial',
            masterCode: '1234',
            dksUser: '',
            dksPassword: '',
          },
          'adminuser',
        );
        const otherAdmin = await signInUser(port, store, 'otheradmin', { role: 'admin' });
        const editor = await signInUser(port, store, 'editoruser', { role: 'editor' });
        const resident = await signInUser(port, store, 'residentuser', { role: 'none' });
        await dk.run(
          store,
          "INSERT INTO gate_access (phone, username, role, granted_by, granted_at) VALUES ('5551234567', 'residentuser', 'resident', 'adminuser', NOW())",
        );

        // SimDevice p4-eth connects as pending
        const sim = new TypedSimDevice({
          connectHost: '127.0.0.1',
          connectPort: tlsProxy.port,
          rejectUnauthorized: false,
          boardVariant: 'p4-eth',
          keySource: 'nvs_sw',
        });
        sims.push(sim);
        await sim.connect();
        await sim.waitFor('welcome');
        assert.equal(sim.serverState, 'pending');

        // Resident-only user refused (403)
        const resPost = await httpRequest(port, 'POST', '/api/gates/5551234567/bridges', {
          host: 'bridge.example.test',
          cookie: resident.cookie,
          body: { deviceId: sim.deviceId, name: 'Test Bridge', claimCode: sim.claimCode },
        });
        assert.equal(resPost.status, 403);

        // Uniform 409 for unknown deviceId vs wrong claimCode
        const unknownPost = await httpRequest(port, 'POST', '/api/gates/5551234567/bridges', {
          host: 'bridge.example.test',
          cookie: otherAdmin.cookie,
          body: { deviceId: 'aaaaaaaaaaaaaaaa', name: 'Unknown', claimCode: '0000-0000' },
        });
        assert.equal(unknownPost.status, 409);

        const wrongClaim = await httpRequest(port, 'POST', '/api/gates/5551234567/bridges', {
          host: 'bridge.example.test',
          cookie: admin.cookie,
          body: { deviceId: sim.deviceId, name: 'Test Bridge', claimCode: '0000-0000' },
        });
        assert.equal(wrongClaim.status, 409);
        assert.equal(wrongClaim.body.error, unknownPost.body.error);

        // 4 more wrong claim codes -> 5th triggers 429 lockout & closes pending socket with 4004
        for (let i = 0; i < 3; i++) {
          const r = await httpRequest(port, 'POST', '/api/gates/5551234567/bridges', {
            host: 'bridge.example.test',
            cookie: admin.cookie,
            body: { deviceId: sim.deviceId, name: 'Test Bridge', claimCode: '0000-0000' },
          });
          assert.equal(r.status, 409);
        }
        const fifth = await httpRequest(port, 'POST', '/api/gates/5551234567/bridges', {
          host: 'bridge.example.test',
          cookie: admin.cookie,
          body: { deviceId: sim.deviceId, name: 'Test Bridge', claimCode: '0000-0000' },
        });
        assert.equal(fifth.status, 429);
        assert.equal(await sim.waitFor('close', 3100), 4004);

        // Connect a second SimDevice (p4-wifi6 with identify_led) and claim with valid claimCode
        const sim2 = new TypedSimDevice({
          connectHost: '127.0.0.1',
          connectPort: tlsProxy.port,
          rejectUnauthorized: false,
          boardVariant: 'p4-wifi6',
          keySource: 'ecdsa_efuse',
          features: ['wifi', 'ble', 'hw_ecdsa', 'identify_led', 'local_setup_page', 'admin'],
        });
        sims.push(sim2);
        await sim2.connect();
        await sim2.waitFor('welcome');

        const claimOk = await httpRequest(port, 'POST', '/api/gates/5551234567/bridges', {
          host: 'bridge.example.test',
          cookie: otherAdmin.cookie,
          body: { deviceId: sim2.deviceId, name: 'North Gate Bridge', claimCode: sim2.claimCode },
        });
        assert.equal(claimOk.status, 201);
        const bridgeInfo = claimOk.body.bridge as Record<string, unknown>;
        assert.equal(bridgeInfo.boardVariant, 'p4-wifi6');
        assert.equal(bridgeInfo.keySource, 'ecdsa_efuse');
        assert.equal(bridgeInfo.state, 'assigned');
        assert.equal(bridgeInfo.gatePhone, '5551234567');
        assert.equal(bridgeInfo.active, false);

        // Wait briefly for state push
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(sim2.serverState, 'assigned');

        // Identify unassigned bridge (ledSupported: true)
        const idRes = await httpRequest(
          port,
          'POST',
          `/api/gates/5551234567/bridges/${sim2.deviceId}/identify`,
          {
            host: 'bridge.example.test',
            cookie: otherAdmin.cookie,
            body: { seconds: 5 },
          },
        );
        assert.equal(idRes.status, 202);
        assert.deepEqual(idRes.body, { ok: true, ledSupported: true });

        // Rename unassigned bridge
        const renRes = await httpRequest(
          port,
          'PUT',
          `/api/gates/5551234567/bridges/${sim2.deviceId}`,
          {
            host: 'bridge.example.test',
            cookie: otherAdmin.cookie,
            body: { name: 'Renamed Bridge' },
          },
        );
        assert.equal(renRes.status, 200);
        assert.equal((renRes.body.bridge as Record<string, unknown>).name, 'Renamed Bridge');

        // Gate A's other admin sees the bridge; the editor and resident cannot list or claim
        const listed = await httpRequest(port, 'GET', '/api/gates/5551234567/bridges', {
          host: 'bridge.example.test',
          cookie: admin.cookie,
        });
        assert.equal(listed.status, 200);
        assert.deepEqual(
          (listed.body.bridges as Array<{ id: string }>).map((b) => b.id),
          [sim2.deviceId],
        );
        for (const who of [editor, resident]) {
          const denied = await httpRequest(port, 'GET', '/api/gates/5551234567/bridges', {
            host: 'bridge.example.test',
            cookie: who.cookie,
          });
          assert.equal(denied.status, 403);
        }

        // Attach to gate in DB to test AC-7..AC-10
        await dk.run(
          store,
          "UPDATE managed_gates SET conn_type = 'serial_bridge', bridge_device = $1 WHERE phone = $2",
          [sim2.deviceId, '5551234567'],
        );

        // Editor refused on /bridges
        const edGateBridge = await httpRequest(port, 'GET', '/api/gates/5551234567/bridges', {
          host: 'bridge.example.test',
          cookie: editor.cookie,
        });
        assert.equal(edGateBridge.status, 403, JSON.stringify(edGateBridge.body));

        // Admin lists gate bridges (with serialBaud mismatch warning if baud not supported by board)
        must(sim2.ws).send(
          JSON.stringify({
            type: 'status',
            uptimeS: 10,
            link: 'wifi',
            wifiRssi: -55,
            serialReady: true,
            serialBaud: 115200,
            rxBytes: 0,
            txBytes: 0,
            dropped: 0,
            radio: 'ok',
            linked: true,
            localUserGen: 0,
          }),
        );
        await new Promise((r) => setTimeout(r, 50));
        const gateBridge = await httpRequest(port, 'GET', '/api/gates/5551234567/bridges', {
          host: 'bridge.example.test',
          cookie: admin.cookie,
        });
        assert.equal(gateBridge.status, 200);
        assert.match(dk.toText(gateBridge.body.serialBaudWarning), /115200 baud/);

        // API key refused on user/gate bridge routes
        const { key: apiKey } = await dk.createApiKey(
          store,
          '5551234567',
          { name: 'test-key', role: 'admin' },
          'adminuser',
        );
        const apiKeyRes = await httpRequest(port, 'GET', '/api/gates/5551234567/bridges', {
          host: 'bridge.example.test',
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        assert.equal(apiKeyRes.status, 403, JSON.stringify(apiKeyRes.body));

        // Reconnect with wrong key -> 4001
        const wrongKeys = generateDeviceKeyPair();
        const wrongKeyConn = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
          Host: 'bridge.example.test',
          Authorization: `DKS-Bridge ${sim2.deviceId}`,
        });
        const wrongWs = must(wrongKeyConn.ws);
        const chWrong = await nextTextJson(wrongWs);
        wrongWs.send(
          JSON.stringify({
            type: 'auth',
            v: 1,
            deviceId: sim2.deviceId,
            publicKey: wrongKeys.publicKeySpkiBase64,
            signature: signAuthPayload({
              privateKey: wrongKeys.privateKey,
              host: 'bridge.example.test',
              deviceId: sim2.deviceId,
              nonce: String(chWrong.nonce),
            }),
          }),
        );
        assert.equal(await waitForClose(wrongWs), 4001);

        // DC-8: duplicate live connection -> new closed with 4009
        const dupConn = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
          Host: 'bridge.example.test',
          Authorization: `DKS-Bridge ${sim2.deviceId}`,
        });
        const dupWs = must(dupConn.ws);
        const chDup = await nextTextJson(dupWs);
        dupWs.send(
          JSON.stringify({
            type: 'auth',
            v: 1,
            deviceId: sim2.deviceId,
            publicKey: sim2.keys.publicKeySpkiBase64,
            signature: signAuthPayload({
              privateKey: sim2.keys.privateKey,
              host: 'bridge.example.test',
              deviceId: sim2.deviceId,
              nonce: String(chDup.nonce),
            }),
          }),
        );
        assert.equal(await waitForClose(dupWs), 4009);

        // Revoke gate bridge -> closes live socket with 4003, reconnect refused with 4003
        const revokeRes = await httpRequest(
          port,
          'POST',
          `/api/gates/5551234567/bridges/${sim2.deviceId}/revoke`,
          {
            host: 'bridge.example.test',
            cookie: admin.cookie,
            body: { confirm: true },
          },
        );
        assert.equal(revokeRes.status, 200);
        assert.equal(await sim2.waitFor('close', 3200), 4003);

        const reconnectRevoked = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
          Host: 'bridge.example.test',
          Authorization: `DKS-Bridge ${sim2.deviceId}`,
        });
        const revWs = must(reconnectRevoked.ws);
        const chRev = await nextTextJson(revWs);
        revWs.send(
          JSON.stringify({
            type: 'auth',
            v: 1,
            deviceId: sim2.deviceId,
            publicKey: sim2.keys.publicKeySpkiBase64,
            signature: signAuthPayload({
              privateKey: sim2.keys.privateKey,
              host: 'bridge.example.test',
              deviceId: sim2.deviceId,
              nonce: String(chRev.nonce),
            }),
          }),
        );
        assert.equal(await waitForClose(revWs), 4003);

        // Boot button registration (no claimCode needed when boot_button is active)
        const simBtn = new TypedSimDevice({
          connectHost: '127.0.0.1',
          connectPort: tlsProxy.port,
          rejectUnauthorized: false,
          features: ['boot_button', 'local_setup_page', 'admin'],
        });
        sims.push(simBtn);
        await simBtn.connect();
        await simBtn.waitFor('welcome');
        must(simBtn.ws).send(JSON.stringify({ type: 'button', press: 'short' }));
        await new Promise((r) => setTimeout(r, 50));
        const btnClaim = await httpRequest(port, 'POST', '/api/gates/5551234567/bridges', {
          host: 'bridge.example.test',
          cookie: otherAdmin.cookie,
          body: { deviceId: simBtn.deviceId, name: 'Button Bridge' },
        });
        assert.equal(btnClaim.status, 201);

        // Logs must contain zero claimCode or claimCodeHash
        if (logFile && fs.existsSync(logFile)) {
          const logText = fs.readFileSync(logFile, 'utf8');
          assert.equal(logText.includes(must(sim.claimCode)), false);
          assert.equal(logText.includes(must(sim2.claimCode)), false);
          assert.equal(logText.includes(must(sim.getClaimCodeHash())), false);
        }

        // Shutdown closes live sockets with 1012
        const closePromise = simBtn.waitFor('close', 3300);
        await app.stop('test-shutdown');
        assert.equal(await closePromise, 1012);
      } finally {
        for (const s of sims) {
          try {
            s.ws?.terminate();
          } catch {
            /* ignore */
          }
        }
        await tlsProxy.close();
      }
    },
  );
});

// ---------------------------------------------------------------------------------------------------------------
// 4. Binary > 64 KiB/min -> 1008, SB-14 IPv6 /64 rate limit, and 75s inactivity termination

test('binary > 64 KiB/min closes 1008, SB-14 IPv6 /64 rate limit, and DC-9 75s inactivity termination', async (t) => {
  await withBridgeApp(
    { publicHost: 'bridge.example.test', trustProxy: true },
    async ({ app, port }) => {
      const keys = generateDeviceKeyPair();
      const { ws } = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
        Host: 'bridge.example.test',
        Authorization: `DKS-Bridge ${keys.deviceId}`,
      });
      assert.ok(ws);
      const ch = await nextTextJson(ws);
      ws.send(
        JSON.stringify({
          type: 'auth',
          v: 1,
          deviceId: keys.deviceId,
          publicKey: keys.publicKeySpkiBase64,
          signature: signAuthPayload({
            privateKey: keys.privateKey,
            host: 'bridge.example.test',
            deviceId: keys.deviceId,
            nonce: String(ch.nonce),
          }),
        }),
      );
      await nextTextJson(ws); // welcome

      // Send > 64 KiB binary outside any session -> 1008
      const chunk = Buffer.alloc(16 * 1024, 0xaa);
      for (let i = 0; i < 5; i++) {
        ws.send(chunk, { binary: true });
      }
      assert.equal(await waitForClose(ws), 1008);

      // SB-14: 10 auth failures across two IPv6 addresses in the same /64 -> 11th returns 429
      for (let i = 0; i < 10; i++) {
        const ip = i % 2 === 0 ? '2001:db8:1:2::1' : '2001:db8:1:2:ffff::99';
        const c = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
          Host: 'bridge.example.test',
          Authorization: `DKS-Bridge ${keys.deviceId}`,
          'X-Forwarded-For': ip,
        });
        assert.ok(c.ws, `iteration ${i}: unexpected HTTP ${c.httpStatus}`);
        await nextTextJson(c.ws);
        c.ws.send(JSON.stringify({ type: 'hello', protocol: 1 }));
        assert.equal(await waitForClose(c.ws), 4001);
        // Wait for the server's close handler to release the unauthenticated connection slot
        // so this test exercises authFailLimiter (10/window), not MAX_UNAUTH_PER_ADDR (8).
        const deadline = Date.now() + 2000;
        while (app.bridgeUnauthCount() > 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1));
        }
        assert.equal(app.bridgeUnauthCount(), 0);
      }
      const blocked = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
        Host: 'bridge.example.test',
        Authorization: `DKS-Bridge ${keys.deviceId}`,
        'X-Forwarded-For': '2001:db8:1:2:abcd::42',
      });
      assert.equal(blocked.httpStatus, 429);
    },
  );

  // DC-9: 75s inactivity termination using mocked timers
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  await withBridgeApp({ publicHost: 'bridge.example.test' }, async ({ port }) => {
    const keys = generateDeviceKeyPair();
    const { ws } = await connectRawWs(
      port,
      dk.BRIDGE_WS_PATH,
      {
        Host: 'bridge.example.test',
        Authorization: `DKS-Bridge ${keys.deviceId}`,
      },
      { autoPong: false },
    );
    assert.ok(ws);
    const ch = await nextTextJson(ws);
    ws.send(
      JSON.stringify({
        type: 'auth',
        v: 1,
        deviceId: keys.deviceId,
        publicKey: keys.publicKeySpkiBase64,
        signature: signAuthPayload({
          privateKey: keys.privateKey,
          host: 'bridge.example.test',
          deviceId: keys.deviceId,
          nonce: String(ch.nonce),
        }),
      }),
    );
    await nextTextJson(ws); // welcome

    let pingCount = 0;
    ws.on('ping', () => {
      pingCount += 1;
    });
    const closePromise = waitForClose(ws, 120_000);
    t.mock.timers.tick(30_000);
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(45_000);
    const code = await closePromise;
    assert.ok(pingCount >= 1);
    assert.equal(code, 1006);
  });
});

test('failed auth ignores further frames and auth timeout waits for recordAuthFailure', async (t) => {
  await withBridgeApp(
    { publicHost: 'bridge.example.test', trustProxy: true },
    async ({ app, port }) => {
      const keys = generateDeviceKeyPair();
      const consumeDesc = Object.getOwnPropertyDescriptor(RateLimiterMemory.prototype, 'consume');
      assert.ok(consumeDesc);
      const origConsume = consumeDesc.value as typeof RateLimiterMemory.prototype.consume;

      const withHeldAuthFail = async <T>(
        targetKey: string,
        fn: (ctl: {
          getCalls: () => number;
          waitForCall: Promise<void>;
          release: () => void;
        }) => Promise<T>,
      ): Promise<T> => {
        let calls = 0;
        let markCalled = (): void => {};
        const waitForCall = new Promise<void>((resolve) => {
          markCalled = resolve;
        });
        let release = (): void => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        Object.defineProperty(RateLimiterMemory.prototype, 'consume', {
          ...consumeDesc,
          value: async function (
            this: RateLimiterMemory,
            key: string | number,
            pointsToConsume?: number,
            options?: Record<string, unknown>,
          ) {
            if (this.points === 10 && String(key) === targetKey) {
              calls += 1;
              markCalled();
              await gate;
            }
            return origConsume.call(this, key, pointsToConsume, options);
          },
        });
        try {
          return await fn({ getCalls: () => calls, waitForCall, release });
        } finally {
          Object.defineProperty(RateLimiterMemory.prototype, 'consume', consumeDesc);
        }
      };

      // (a) Multiple invalid frames while recordAuthFailure is in flight count once and are ignored.
      const ipA = '2001:db8:9:1::1';
      await withHeldAuthFail(addressKeyOf(ipA), async ({ getCalls, waitForCall, release }) => {
        const c = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
          Host: 'bridge.example.test',
          Authorization: `DKS-Bridge ${keys.deviceId}`,
          'X-Forwarded-For': ipA,
        });
        assert.ok(c.ws);
        await nextTextJson(c.ws);
        let closed = false;
        const closePromise = waitForClose(c.ws).then((code) => {
          closed = true;
          return code;
        });
        c.ws.send(JSON.stringify({ type: 'hello', protocol: 1 }));
        await waitForCall;
        for (let i = 0; i < 12; i++) {
          c.ws.send(
            i % 2 === 0 ? JSON.stringify({ type: 'hello', protocol: 1 }) : Buffer.from([1]),
          );
        }
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(getCalls(), 1);
        assert.equal(closed, false);
        release();
        assert.equal(await closePromise, 4001);
      });
      const deadline = Date.now() + 2000;
      while (app.bridgeUnauthCount() > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1));
      }
      assert.equal(app.bridgeUnauthCount(), 0);
      const followUp = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
        Host: 'bridge.example.test',
        Authorization: `DKS-Bridge ${keys.deviceId}`,
        'X-Forwarded-For': ipA,
      });
      assert.ok(followUp.ws);
      followUp.ws.close();
      await waitForClose(followUp.ws);

      // (b) Auth deadline timeout waits for recordAuthFailure before closing with 4001.
      const ipB = '2001:db8:9:2::1';
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      await withHeldAuthFail(addressKeyOf(ipB), async ({ getCalls, waitForCall, release }) => {
        const c = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
          Host: 'bridge.example.test',
          Authorization: `DKS-Bridge ${keys.deviceId}`,
          'X-Forwarded-For': ipB,
        });
        assert.ok(c.ws);
        await nextTextJson(c.ws);
        let closed = false;
        const closePromise = waitForClose(c.ws, 20_000).then((code) => {
          closed = true;
          return code;
        });
        t.mock.timers.tick(10_000);
        await waitForCall;
        // Let any eager close frame arrive if the server did not wait for recordAuthFailure.
        for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
        assert.equal(getCalls(), 1);
        assert.equal(closed, false);
        release();
        assert.equal(await closePromise, 4001);
      });
    },
  );
});

test('concurrent replacements of a dead live bridge keep the winner and close the loser with 4002', async () => {
  await withBridgeApp({ publicHost: 'bridge.example.test' }, async ({ port, store }) => {
    const keys = generateDeviceKeyPair();
    const phone = '5550002222';
    await dk.createUser(store, {
      username: 'admin',
      password: 'correct horse battery staple',
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      {
        phoneNumber: phone,
        masterCode: '1234',
        dksUser: 'u',
        dksPassword: 'p',
        systemFamily: 'series30',
        connType: 'im_server_modem',
      },
      'admin',
    );
    await dk.registerBridgeDevice(store, {
      id: keys.deviceId,
      spkiBase64: keys.publicKeySpkiBase64,
      name: 'Main Gate Bridge',
      owner: 'admin',
      gatePhone: phone,
    });

    const connectAndAuth = async (autoPong = true) => {
      const c = await connectRawWs(
        port,
        dk.BRIDGE_WS_PATH,
        {
          Host: 'bridge.example.test',
          Authorization: `DKS-Bridge ${keys.deviceId}`,
        },
        { autoPong },
      );
      assert.ok(c.ws);
      const ch = await nextTextJson(c.ws);
      c.ws.send(
        JSON.stringify({
          type: 'auth',
          v: 1,
          deviceId: keys.deviceId,
          publicKey: keys.publicKeySpkiBase64,
          signature: signAuthPayload({
            privateKey: keys.privateKey,
            host: 'bridge.example.test',
            deviceId: keys.deviceId,
            nonce: String(ch.nonce),
          }),
        }),
      );
      return c.ws;
    };

    // Dead existing live socket: does not answer duplicate-connection pings.
    const ws0 = await connectAndAuth(false);
    const welcome0 = await nextTextJson(ws0);
    assert.equal(welcome0.state, 'assigned');
    const ws0Closed = waitForClose(ws0, 15_000);

    // Hold the first replacement's DB re-check so the second completes its own replacement first.
    const origQuery = store.db.query.bind(store.db);
    let bridgeLookups = 0;
    let releaseFirstRecheck = (): void => {};
    let markFirstRecheckHeld = (): void => {};
    const firstRecheckHeld = new Promise<void>((resolve) => {
      markFirstRecheckHeld = resolve;
    });
    const recheckGate = new Promise<void>((resolve) => {
      releaseFirstRecheck = resolve;
    });
    store.db.query = (async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM bridge_devices b') && sql.includes('WHERE b.id = $1')) {
        bridgeLookups += 1;
        // 1 & 2 are the initial auth lookups for ws1 and ws2; 3 is the first replacer's re-check.
        if (bridgeLookups === 3) {
          markFirstRecheckHeld();
          await recheckGate;
        }
      }
      return origQuery(sql, params);
    }) as typeof store.db.query;

    const outcomes: Array<{ idx: number; welcome?: Record<string, unknown>; closeCode?: number }> =
      [];
    const observe = (idx: number, ws: WebSocket): Promise<void> =>
      new Promise((resolve) => {
        ws.once('message', (data: Buffer) => {
          outcomes.push({
            idx,
            welcome: JSON.parse(data.toString('utf8')) as Record<string, unknown>,
          });
          resolve();
        });
        ws.once('close', (code) => {
          outcomes.push({ idx, closeCode: code });
          resolve();
        });
      });

    try {
      const ws1 = await connectAndAuth(true);
      const ws2 = await connectAndAuth(true);
      const done1 = observe(1, ws1);
      const done2 = observe(2, ws2);

      // First replacer closes dead ws0 and pauses in its DB re-check.
      assert.equal(await ws0Closed, dk.BRIDGE_CLOSE_CODES.REPLACED);
      await firstRecheckHeld;

      // Let the second replacer win welcome while the first is still paused.
      const winnerDone = await Promise.race([
        done1.then(() => ({ winner: 1, loserDone: done2 })),
        done2.then(() => ({ winner: 2, loserDone: done1 })),
      ]);
      assert.equal(outcomes.length, 1);
      assert.equal(outcomes[0]?.welcome?.state, 'assigned');

      // Release the paused first replacer: it must close with ALREADY_CONNECTED (4002), not welcome.
      releaseFirstRecheck();
      await winnerDone.loserDone;

      const loser = outcomes[1];
      assert.ok(loser);
      assert.equal(loser.welcome, undefined);
      assert.equal(loser.closeCode, dk.BRIDGE_CLOSE_CODES.ALREADY_CONNECTED);

      const winnerWs = winnerDone.winner === 1 ? ws1 : ws2;
      assert.equal(winnerWs.readyState, WebSocket.OPEN);
      winnerWs.close();
      await waitForClose(winnerWs);
    } finally {
      releaseFirstRecheck();
      store.db.query = origQuery;
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 5. Malformed upgrade unauth counter leak & DELETE /api/gates/:phone/bridges/:id closes live socket

test('malformed upgrades do not leak unauth counters and DELETE /api/gates/:phone/bridges/:id closes live socket', async () => {
  await withBridgeApp({ publicHost: 'bridge.example.test' }, async ({ port, store }) => {
    const keys = generateDeviceKeyPair();

    // (a) 10 malformed upgrades (missing Sec-WebSocket-Key) must not leak unauthTotal/unauthByAddr (MAX_UNAUTH_PER_ADDR = 8)
    for (let i = 0; i < 10; i++) {
      await new Promise<void>((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.resume();
          sock.write(
            `GET ${dk.BRIDGE_WS_PATH} HTTP/1.1\r\n` +
              'Host: bridge.example.test\r\n' +
              'Connection: Upgrade\r\n' +
              'Upgrade: websocket\r\n' +
              'Sec-WebSocket-Version: 13\r\n' +
              `Authorization: DKS-Bridge ${keys.deviceId}\r\n\r\n`,
          );
        });
        sock.on('error', () => resolve());
        sock.on('close', () => resolve());
        sock.setTimeout(2000, () => {
          sock.destroy();
          reject(new Error('malformed upgrade timed out'));
        });
      });
    }

    const valid = await connectRawWs(port, dk.BRIDGE_WS_PATH, {
      Host: 'bridge.example.test',
      Authorization: `DKS-Bridge ${keys.deviceId}`,
    });
    assert.ok(
      valid.ws,
      `expected valid upgrade after malformed upgrades, got httpStatus=${valid.httpStatus}`,
    );
    const ch = await nextTextJson(valid.ws);
    assert.equal(ch.type, 'challenge');
    valid.ws.close();
    await waitForClose(valid.ws);

    // (b) DELETE /api/gates/:phone/bridges/:id closes the live socket immediately
    const admin = await signInUser(port, store, 'forgetadmin', { role: 'none' });
    const tlsProxy = await createTlsProxy(port, 'bridge.example.test');
    const sim = new TypedSimDevice({
      connectHost: '127.0.0.1',
      connectPort: tlsProxy.port,
      rejectUnauthorized: false,
      boardVariant: 'p4-eth',
      keySource: 'nvs_sw',
    });
    try {
      await sim.connect();
      await sim.waitFor('welcome');

      await dk.registerGate(
        store,
        {
          phoneNumber: '5551234567',
          systemFamily: 'series30',
          connType: 'local_serial',
          masterCode: '1234',
          dksUser: '',
          dksPassword: '',
        },
        'forgetadmin',
      );
      const claimRes = await httpRequest(port, 'POST', '/api/gates/5551234567/bridges', {
        host: 'bridge.example.test',
        cookie: admin.cookie,
        body: { deviceId: sim.deviceId, name: 'Forget Me Bridge', claimCode: sim.claimCode },
      });
      assert.equal(claimRes.status, 201);

      const closePromise = sim.waitFor('close', 3000);
      const delRes = await httpRequest(
        port,
        'DELETE',
        `/api/gates/5551234567/bridges/${sim.deviceId}`,
        {
          host: 'bridge.example.test',
          cookie: admin.cookie,
        },
      );
      assert.equal(delRes.status, 200);
      assert.equal(await closePromise, dk.BRIDGE_CLOSE_CODES.NORMAL);
    } finally {
      try {
        sim.ws?.terminate();
      } catch {
        /* ignore */
      }
      await tlsProxy.close();
    }
  });
});

test('attached ready bridge: GET /relays publishes BRIDGE_BUSY and buzz projects busy/stick_update/radio_update_mode to 503 BRIDGE_OFFLINE', async () => {
  await withBridgeApp({ publicHost: 'bridge.example.test' }, async ({ port, store }) => {
    const tlsProxy = await createTlsProxy(port, 'bridge.example.test');
    const sim = new TypedSimDevice({
      connectHost: '127.0.0.1',
      connectPort: tlsProxy.port,
      rejectUnauthorized: false,
      boardVariant: 'p4-eth',
      keySource: 'ecdsa_efuse',
    });
    const realDateNow = Date.now;
    try {
      const { cookie: adminCookie } = await signInUser(port, store, 'relayadmin');
      await dk.registerGate(
        store,
        {
          phoneNumber: '5551234567',
          systemFamily: 'series30',
          connType: 'local_serial',
          masterCode: '1234',
          dksUser: '',
          dksPassword: '',
        },
        'relayadmin',
      );
      await dk.setPrefs(store, '5551234567', {
        residentPortal: { enabled: true, buzzEnabled: true, buzzRelays: [0] },
      });

      await sim.connect();
      await sim.waitFor('welcome');

      const claimRes = await httpRequest(port, 'POST', '/api/gates/5551234567/bridges', {
        host: 'bridge.example.test',
        cookie: adminCookie,
        body: { deviceId: sim.deviceId, name: 'Relay Ack Bridge', claimCode: sim.claimCode },
      });
      assert.equal(claimRes.status, 201);
      await dk.run(
        store,
        "UPDATE managed_gates SET conn_type = 'serial_bridge', bridge_device = $1 WHERE phone = $2",
        [sim.deviceId, '5551234567'],
      );

      const ws = must(sim.ws);
      ws.send(
        JSON.stringify({
          type: 'status',
          uptimeS: 10,
          link: 'ethernet',
          serialReady: true,
          serialBaud: 19200,
          rxBytes: 0,
          txBytes: 0,
          dropped: 0,
          radio: 'ok',
          linked: true,
          localUserGen: 0,
        }),
      );
      await new Promise((r) => setTimeout(r, 50));

      let nextAckReason: string | undefined;
      let advanceNowOnAck = false;
      // TypedSimDevice auto-acks session open as 'open'; replace its listener to simulate busy/update acks.
      ws.removeAllListeners('message');
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const text = (
          Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.isBuffer(data)
              ? data
              : Buffer.from(data)
        ).toString('utf8');
        const msg = JSON.parse(text) as { type?: string; state?: string; id?: number };
        if (msg.type === 'session' && msg.state === 'open' && typeof msg.id === 'number') {
          if (advanceNowOnAck) {
            const target = realDateNow() + 30_000;
            Date.now = () => target;
          }
          ws.send(
            JSON.stringify({
              type: 'session_ack',
              id: msg.id,
              state: 'busy',
              ...(nextAckReason ? { reason: nextAckReason } : {}),
            }),
          );
        }
      });

      // GET /relays with busy ack -> 503 BRIDGE_BUSY
      nextAckReason = 'radio_command';
      advanceNowOnAck = true;
      try {
        const relaysBusy = await httpRequest(port, 'GET', '/api/gates/5551234567/relays', {
          host: 'bridge.example.test',
          cookie: adminCookie,
        });
        assert.equal(relaysBusy.status, 503);
        assert.equal(relaysBusy.body.code, 'BRIDGE_BUSY');
      } finally {
        Date.now = realDateNow;
      }

      // POST /buzz with busy, stick_update, radio_update_mode -> 503 BRIDGE_OFFLINE_RESIDENT / BRIDGE_OFFLINE
      for (const [reason, expireNow] of [
        ['radio_command', true],
        ['stick_update', false],
        ['radio_update_mode', false],
      ] as const) {
        nextAckReason = reason;
        advanceNowOnAck = expireNow;
        try {
          const buzz = await httpRequest(port, 'POST', '/api/portal/gates/5551234567/buzz', {
            host: 'bridge.example.test',
            cookie: adminCookie,
            body: { relay: 0 },
          });
          assert.equal(buzz.status, 503, `reason=${reason} body=${JSON.stringify(buzz.body)}`);
          assert.deepEqual(buzz.body, {
            error: dk.BRIDGE_OFFLINE_RESIDENT,
            code: 'BRIDGE_OFFLINE',
          });
        } finally {
          Date.now = realDateNow;
        }
      }
    } finally {
      Date.now = realDateNow;
      try {
        sim.ws?.terminate();
      } catch {
        /* ignore */
      }
      await tlsProxy.close();
    }
  });
});
