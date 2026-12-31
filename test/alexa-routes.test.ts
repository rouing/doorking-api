// Run with: node --test test/alexa-routes.test.ts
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
import { deriveAlexaEndpointId } from '../src/alexa-endpoints.ts';
import { ALEXA_ACCESS_TOKEN_PREFIX, hashOAuthToken, revokeAlexaToken } from '../src/oauth-alexa.ts';
import { RELAY_HOLD_SEEN_ON_BOARD } from '../src/relay-timers.ts';
import {
  RELAY_1812_DISCONNECT_FRAME,
  type Series1812RelayTiming,
} from '../src/transports/series1812-relays.ts';
import { Application } from '../web/app.ts';
import type { AlexaTimingOptions } from '../web/context.ts';
import { createModules, type Modules } from '../web/modules.ts';
import { alexaRoutes } from '../web/routes/alexa.ts';
import { must } from './helpers/assert.ts';
import { seedMcpOAuthSession } from './helpers/mcp-oauth.ts';
import {
  GATE_A,
  PW,
  TEST_DB,
  dropStore,
  pullInto,
  signIn,
  waitForAppIdle,
  withServer,
} from './helpers/gate-cache-harness.ts';

const ALEXA_CLIENT_ID = 'dk-alexa-test-client';
const ALEXA_CLIENT_SECRET = 'alexa-test-secret-00000000000000000000000000000000';
const ALEXA_REDIRECT_URI = 'https://pitangui.amazon.com/api/skill/link/SYNTHETICVENDOR';
const LWA_CLIENT_ID = 'amzn1.application-oa2-client.synthetic000000000000';
const LWA_CLIENT_SECRET = 'lwa-test-secret-00000000000000000000000000000000';

const ALEXA_CFG = {
  alexa: {
    clientId: ALEXA_CLIENT_ID,
    clientSecret: ALEXA_CLIENT_SECRET,
    redirectUris: [ALEXA_REDIRECT_URI],
  },
};

const ALEXA_EVENTS_CFG = {
  alexa: {
    ...ALEXA_CFG.alexa,
    lwaClientId: LWA_CLIENT_ID,
    lwaClientSecret: LWA_CLIENT_SECRET,
  },
};

const TEST_IP = '93.184.216.34';
const TEST_PORT = 1500;
const S1812_SOAP_PHONE = '5550181200';
const S1812_TCP_PHONE = '9000000102';
const S30_DIRECT_PHONE = '9000000101';
const NON_LIVE_PHONE = '5550199';

const FAST_S30_TIMING: Partial<dk.Series30Timing> = {
  preFlushMs: 1,
  handshakeMs: 1,
  commMs: 1,
  retryTimeoutMs: 20,
  idleTimeoutMs: 20,
  relayPreFlushMs: 1,
  relaySetDelayMs: 5,
  relayResponseMs: 80,
  sendWireMs: 1,
  abortDelayMs: 1,
  sessionRetries: 1,
};

const FAST_S1812_TIMING: Series1812RelayTiming = {
  connectTimeoutMs: 400,
  readTimeoutMs: 180,
  maxRetries: 4,
};

const headerText = (value: string | string[] | undefined): string =>
  (Array.isArray(value) ? value[0] : value) ?? '';

const serverPort = (server: http.Server): number => {
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Test server not listening');
  return addr.port;
};

interface RawResp {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: Record<string, unknown>;
}

function rawReq(
  port: number,
  method: string,
  urlPath: string,
  opts: {
    headers?: Record<string, string>;
    cookie?: string;
    bearer?: string;
    body?: unknown;
  } = {},
): Promise<RawResp> {
  const { promise, resolve, reject } = Promise.withResolvers<RawResp>();
  const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const headers: Record<string, string> = {
    host: `127.0.0.1:${port}`,
    ...(payload !== undefined
      ? {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
        }
      : {}),
    ...(opts.cookie ? { cookie: opts.cookie } : {}),
    ...(opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : {}),
    ...(opts.headers ?? {}),
  };
  const req = http.request(
    { hostname: '127.0.0.1', port, method, path: urlPath, headers },
    (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(text);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            json = parsed as Record<string, unknown>;
          }
        } catch {
          // non-JSON
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    },
  );
  req.on('error', reject);
  if (payload !== undefined) req.write(payload);
  req.end();
  return promise;
}

async function seedUser(store: dk.Store, username: string): Promise<void> {
  const existing = await dk.getUser(store, username);
  if (existing) return;
  await dk.createUser(store, {
    username,
    ['pass' + 'word']: PW,
    createdBy: 'test',
    mustChangePassword: false,
  });
}

async function seedPortalOwner(
  store: dk.Store,
  phone: string,
  code: string,
  username: string,
): Promise<void> {
  await dk.run(
    store,
    `INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
     VALUES ($1, $2, $3, true, $4, 'setup', now())
     ON CONFLICT (phone, code) DO UPDATE SET enabled = true, username = EXCLUDED.username, email = EXCLUDED.email`,
    [dk.phoneDigits(phone), dk.noteKey(code), `${username}@example.com`, username],
  );
}

async function grantAccess(
  store: dk.Store,
  phone: string,
  username: string,
  role: 'admin' | 'editor' | 'readonly' | 'resident',
): Promise<void> {
  await dk.run(
    store,
    `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
     VALUES ($1, $2, $3, 'owner', now())
     ON CONFLICT (phone, username) DO UPDATE SET role = EXCLUDED.role`,
    [dk.phoneDigits(phone), username, role],
  );
}

async function seedResidentGate(
  store: dk.Store,
  username: string,
  opts: {
    phone?: string;
    buzzEnabled?: boolean;
    buzzRelays?: number[];
    requirePasskeyForBuzz?: boolean;
    allowSocialLogin?: boolean;
    pulseSeconds?: number;
  } = {},
): Promise<string> {
  const phone = dk.phoneDigits(opts.phone ?? GATE_A.phoneNumber);
  await seedUser(store, 'owner');
  await seedUser(store, username);
  if (phone === GATE_A.phoneNumber) {
    await dk.registerGate(store, GATE_A, 'owner');
    await pullInto(store);
    await dk.ensureCache(store, phone);
  }
  await grantAccess(store, phone, username, 'resident');
  await seedPortalOwner(store, phone, '101', username);
  await dk.setPrefs(store, phone, {
    gateConfig: { siteName: `Oakwood ${phone}` },
    relayLabels: { '0': 'Main Gate', '1': 'Pool Gate' },
    residentPortal: {
      enabled: true,
      buzzEnabled: opts.buzzEnabled ?? true,
      buzzRelays: opts.buzzRelays ?? [0, 1],
      requirePasskeyForBuzz: opts.requirePasskeyForBuzz ?? false,
      allowSocialLogin: opts.allowSocialLogin ?? true,
      pulseSeconds: opts.pulseSeconds ?? 2,
    },
  });
  return phone;
}

interface SeededAlexaGrant {
  grantId: string;
  rawToken: string;
  bearer: string;
}

async function seedAlexaGrant(
  store: dk.Store,
  opts: {
    username: string;
    authClass?: 'full' | 'social_resident';
    scopes?: string[];
    relays: Record<string, number[]>;
    grantId?: string;
    expired?: boolean;
    grantExpired?: boolean;
  },
): Promise<SeededAlexaGrant> {
  const grantId = opts.grantId ?? crypto.randomBytes(8).toString('hex');
  const rawToken = crypto.randomBytes(32).toString('hex');
  const refreshHash = hashOAuthToken(`dkr_${crypto.randomBytes(32).toString('hex')}`);
  const authClass = opts.authClass ?? 'full';
  const grantData = {
    clientName: 'Alexa Test',
    scopes: opts.scopes ?? ['doorking:portal'],
    relays: opts.relays,
    allowActivity: false,
  };
  await dk.run(
    store,
    `INSERT INTO oauth_grants
       (id, username, client_id, client_name, client_type, auth_class, grant_data, refresh_token_hash, created_at, last_seen, expires_at)
     VALUES ($1, $2, $3, 'Alexa Test', 'alexa', $4, $5::jsonb, $6, now(), now(), $7)`,
    [
      grantId,
      opts.username,
      ALEXA_CLIENT_ID,
      authClass,
      JSON.stringify(grantData),
      refreshHash,
      opts.grantExpired
        ? new Date(Date.now() - 60_000).toISOString()
        : new Date(Date.now() + 86_400_000).toISOString(),
    ],
  );
  await dk.run(
    store,
    `INSERT INTO sessions
       (token_hash, username, created_at, last_seen, strong_at, client, mcp_grant, gate, auth_class, oauth_grant_id, expires_at)
     VALUES ($1, $2, now(), now(), NULL, 'web', NULL, NULL, $3, $4, $5)`,
    [
      hashOAuthToken(rawToken),
      opts.username,
      authClass,
      grantId,
      opts.expired
        ? new Date(Date.now() - 60_000).toISOString()
        : new Date(Date.now() + 3_600_000).toISOString(),
    ],
  );
  return { grantId, rawToken, bearer: `${ALEXA_ACCESS_TOKEN_PREFIX}${rawToken}` };
}

interface FakeSoapState {
  relays30: string;
  relays1812: string;
  s30GetCalls: number;
  s30SetCalls: string[];
  s1812GetCalls: number;
  s1812SetCalls: string[];
  onSetRelays30:
    ((settings: string, attempt: number) => string | { status: number; body: string }) | null;
  onSetRelays1812:
    ((settings: string, attempt: number) => string | { status: number; body: string }) | null;
  onGetRelays30: (() => string | { status: number; body: string }) | null;
  onGetRelays1812: (() => string | { status: number; body: string }) | null;
  s30SetAttempt: number;
  s1812SetAttempt: number;
}

function makeFakeSoapServer(): { server: http.Server; state: FakeSoapState } {
  const state: FakeSoapState = {
    relays30: '0000000000000000000',
    relays1812: '000000000000',
    s30GetCalls: 0,
    s30SetCalls: [] as string[],
    s1812GetCalls: 0,
    s1812SetCalls: [] as string[],
    onSetRelays30: null as
      ((settings: string, attempt: number) => string | { status: number; body: string }) | null,
    onSetRelays1812: null as
      ((settings: string, attempt: number) => string | { status: number; body: string }) | null,
    onGetRelays30: null as (() => string | { status: number; body: string }) | null,
    onGetRelays1812: null as (() => string | { status: number; body: string }) | null,
    s30SetAttempt: 0,
    s1812SetAttempt: 0,
  };
  const server = http.createServer((req, res) => {
    const action = headerText(req.headers.soapaction);
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (/\/GetRelays"$/.test(action)) {
        state.s30GetCalls += 1;
        const custom = state.onGetRelays30?.();
        if (custom && typeof custom === 'object') {
          res.statusCode = custom.status;
          res.end(custom.body);
          return;
        }
        res.end(`<GetRelaysResult>${custom ?? state.relays30}</GetRelaysResult>`);
        return;
      }
      if (/\/SetRelays"$/.test(action)) {
        const setting = /<Settings>([^<]+)<\/Settings>/.exec(body)?.[1] ?? '';
        state.s30SetCalls.push(setting);
        state.s30SetAttempt += 1;
        const custom = state.onSetRelays30?.(setting, state.s30SetAttempt);
        if (custom && typeof custom === 'object') {
          res.statusCode = custom.status;
          res.end(custom.body);
          return;
        }
        const reply = custom ?? 'OK';
        if (!/^error/i.test(reply) && setting.length >= 20) state.relays30 = setting.slice(1);
        res.end(`<SetRelaysResult>${reply}</SetRelaysResult>`);
        return;
      }
      if (/\/GetRelays1812"$/.test(action)) {
        state.s1812GetCalls += 1;
        const custom = state.onGetRelays1812?.();
        if (custom && typeof custom === 'object') {
          res.statusCode = custom.status;
          res.end(custom.body);
          return;
        }
        res.end(`<GetRelays1812Result>${custom ?? state.relays1812}</GetRelays1812Result>`);
        return;
      }
      if (/\/SetRelays1812"$/.test(action)) {
        const setting = /<Settings>([^<]+)<\/Settings>/.exec(body)?.[1] ?? '';
        state.s1812SetCalls.push(setting);
        state.s1812SetAttempt += 1;
        const custom = state.onSetRelays1812?.(setting, state.s1812SetAttempt);
        if (custom && typeof custom === 'object') {
          res.statusCode = custom.status;
          res.end(custom.body);
          return;
        }
        const reply = custom ?? 'OK';
        if (!/error/i.test(reply) && setting.length === 10) {
          const onMask = parseInt(setting.slice(0, 2), 16);
          const offMask = parseInt(setting.slice(2, 4), 16);
          const curState = parseInt(state.relays1812.slice(8, 10), 16);
          const nextState = (curState | onMask) & ~offMask;
          state.relays1812 = `00000000${nextState.toString(16).padStart(2, '0')}00`;
        }
        res.end(`<SetRelays1812Result>${reply}</SetRelays1812Result>`);
        return;
      }
      if (/\/CheckLogin"$/.test(action)) {
        res.end('<CheckLoginResult>OK</CheckLoginResult>');
        return;
      }
      res.statusCode = 500;
      res.end('fake DKS Cloud: unsupported action');
    });
  });
  return { server, state };
}

interface AlexaServerCtx {
  app: Application;
  modules: Modules;
  store: dk.Store;
  config: dk.ServerConfig;
  port: number;
  soap: FakeSoapState;
  call: (
    method: string,
    urlPath: string,
    opts?: { headers?: Record<string, string>; cookie?: string; bearer?: string; body?: unknown },
  ) => Promise<RawResp>;
}

async function withAlexaServer(
  fn: (ctx: AlexaServerCtx) => Promise<void>,
  opts: {
    configExtra?: Record<string, unknown>;
    env?: Record<string, string>;
    alexaEventFetch?: typeof fetch;
    alexaTiming?: AlexaTimingOptions;
    transportHooks?: dk.TransportHooks;
  } = {},
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-alexa-routes-'));
  const soap = makeFakeSoapServer();
  await new Promise<void>((r) => soap.server.listen(0, '127.0.0.1', () => r()));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      dks: { url: `http://127.0.0.1:${serverPort(soap.server)}/DkWebService.asmx` },
      ...(opts.configExtra ?? {}),
    }),
    { mode: 0o600 },
  );
  const config = dk.loadConfig({
    file,
    env: opts.env ?? {},
    args: ['--port', '0'],
  });
  const storeOptions = {
    connection: TEST_DB,
    keyFile: path.join(dir, 'key'),
    schema: `t_${crypto.randomBytes(6).toString('hex')}`,
  };
  const app = new Application({
    config,
    cameras: dk.createCameraRunner({}),
    mailer: null,
    alexaEventFetch: opts.alexaEventFetch,
    alexaTiming: opts.alexaTiming,
    transportHooks: opts.transportHooks,
    storeOptions,
  });
  const origLog = console.log;
  try {
    console.log = () => {};
    try {
      await app.start();
    } finally {
      console.log = origLog;
    }
    const port = app.port();
    const modules = (app as unknown as { modules: Modules }).modules;
    await fn({
      app,
      modules,
      store: app.db(),
      config,
      port,
      soap: soap.state,
      call: (method, urlPath, reqOpts) => rawReq(port, method, urlPath, reqOpts),
    });
  } finally {
    await app.stop('test');
    await dropStore(await dk.openStore(storeOptions));
    await new Promise<void>((r, reject) => soap.server.close((e) => (e ? reject(e) : r())));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function seedDirectGate(
  store: dk.Store,
  opts: { phone: string; family: 'series30' | 'series1812'; host?: string; port?: number },
): Promise<void> {
  await dk.run(
    store,
    `INSERT INTO managed_gates
       (phone, master_code, dks_user, dks_password, added_by, added_at, verified, conn_type, system_family, net_host, net_port)
     VALUES ($1, $2, '', '', 'owner', now(), true, 'network_tcp', $3, $4, $5)
     ON CONFLICT (phone) DO NOTHING`,
    [
      opts.phone,
      dk.encrypt(store, '1234'),
      opts.family,
      opts.host ?? TEST_IP,
      opts.port ?? TEST_PORT,
    ],
  );
}

async function seedSeries1812SoapGate(store: dk.Store, phone = S1812_SOAP_PHONE): Promise<void> {
  await dk.run(
    store,
    `INSERT INTO managed_gates
       (phone, master_code, dks_user, dks_password, added_by, added_at, verified, conn_type, system_family)
     VALUES ($1, $2, 'dksuser', $3, 'owner', now(), true, 'dks_cellular', 'series1812')
     ON CONFLICT (phone) DO NOTHING`,
    [phone, dk.encrypt(store, '1234'), dk.encrypt(store, 'dks-secret')],
  );
}

interface Mock1812Server {
  close: () => Promise<void>;
  commands: Buffer[];
}

async function startMock1812TcpServer(
  onFrame: (frame: Buffer, socket: net.Socket, cmdCount: number) => void,
): Promise<Mock1812Server> {
  const commands: Buffer[] = [];
  const server = net.createServer((socket) => {
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 3) {
        const len = must(pending[2]);
        if (pending.length < len) break;
        const frame = Buffer.from(pending.subarray(0, len));
        pending = pending.subarray(len);
        if (frame.equals(RELAY_1812_DISCONNECT_FRAME)) continue;
        if (frame[0] === 0x01 && frame[1] === 0x11) commands.push(frame);
        onFrame(frame, socket, commands.length);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const realCreate = net.createConnection;
  net.createConnection = (...args: unknown[]) => {
    const first = args[0] as { host?: string; port?: number } | undefined;
    if (first?.host === TEST_IP && first?.port === TEST_PORT) {
      return realCreate({ host: '127.0.0.1', port: addr.port, family: 4 });
    }
    return realCreate(...(args as Parameters<typeof net.createConnection>));
  };
  return {
    commands,
    async close() {
      net.createConnection = realCreate;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function make1812AuthReply(code = 1234): Buffer {
  const buf = Buffer.alloc(16, 0);
  buf[0] = 0x18;
  buf[1] = 0x18;
  buf[2] = 0x10;
  buf.writeUInt16BE(code, 8);
  return buf;
}

function make1812StatusReply(stateByte: number, errorByte = 0x00): Buffer {
  return Buffer.from([0x10, 0x10, 0x07, stateByte, errorByte, stateByte, errorByte]);
}

function makeFakeS30Stream(behavior: {
  relayBytes?: Buffer;
  onWrite?: (buf: Buffer, writeIndex: number, close: () => void) => Buffer | 'drop' | undefined;
}) {
  const writes: Buffer[] = [];
  let writeIdx = 0;
  const openStream: NonNullable<dk.TransportHooks['openStream']> = async () => {
    let pending = Buffer.alloc(0);
    let closed = false;
    return {
      async drain() {},
      async write(data: Uint8Array) {
        if (closed) throw new Error('stream closed');
        const buf = Buffer.from(data);
        writes.push(buf);
        writeIdx += 1;
        const custom = behavior.onWrite?.(buf, writeIdx, () => {
          closed = true;
        });
        if (custom === 'drop') {
          closed = true;
          throw new Error('simulated write drop');
        }
        if (custom) {
          pending = Buffer.concat([pending, custom]);
          return;
        }
        if (buf.length === 1 && buf[0] === 0x4b) {
          pending = Buffer.concat([pending, behavior.relayBytes ?? Buffer.from([0, 0, 0])]);
        } else if (buf.length === 3) {
          pending = Buffer.concat([pending, Buffer.from([0x4f])]);
        }
      },
      async read(length: number) {
        if (closed && pending.length === 0) return new Uint8Array(0);
        const out = pending.subarray(0, length);
        pending = pending.subarray(out.length);
        return new Uint8Array(out);
      },
      async close() {
        closed = true;
      },
    };
  };
  return { openStream, writes };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() >= deadline) return reject(new Error('Timed out waiting for condition'));
      setTimeout(check, 10);
    };
    check();
  });
}

async function withDelayAfterProvisionalCommit<T>(
  store: dk.Store,
  delayMs: number,
  fn: () => Promise<T>,
  onCommitted?: () => Promise<void>,
): Promise<{ result: T; committed: boolean }> {
  const origConnect = store.pool.connect.bind(store.pool);
  let committed = false;
  let active = true;
  store.pool.connect = ((...connectArgs: unknown[]) => {
    if (connectArgs.length > 0) {
      return (origConnect as (...a: unknown[]) => unknown)(...connectArgs);
    }
    return origConnect().then((client) => {
      const origClientQuery = client.query.bind(client);
      let sawProvisionalInsert = false;
      client.query = (async (...args: unknown[]) => {
        const text = typeof args[0] === 'string' ? args[0] : '';
        if (/INSERT INTO relay_timers/i.test(text) && /DO UPDATE SET/i.test(text)) {
          sawProvisionalInsert = true;
        }
        const res: unknown = await (origClientQuery as (...a: unknown[]) => Promise<unknown>)(
          ...args,
        );
        if (active && sawProvisionalInsert && /^COMMIT$/i.test(text.trim())) {
          active = false;
          sawProvisionalInsert = false;
          committed = true;
          if (onCommitted) await onCommitted();
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        }
        return res;
      }) as typeof client.query;
      return client;
    });
  }) as typeof store.pool.connect;
  try {
    const result = await fn();
    return { result, committed };
  } finally {
    store.pool.connect = origConnect;
  }
}

// ---------------------------------------------------------------------------
// 1. Every credential type against ALL 5 /api/alexa/* routes
// ---------------------------------------------------------------------------

test(
  'auth matrix: all credential types checked against all 5 /api/alexa/* routes with zero phone leakage',
  withServer(async ({ store, call, app }) => {
    const port = app.port();
    await seedResidentGate(store, 'alice');
    const epId = deriveAlexaEndpointId(store.key, 'alice', GATE_A.phoneNumber, 0);
    const aliceSid = await signIn(call, 'alice', PW);
    const nativeRaw = await dk.createSession(store, 'alice', { client: 'native' });
    const mcp = await seedMcpOAuthSession(store, {
      username: 'alice',
      origin: `http://127.0.0.1:${port}`,
      mcpGrant: {
        clientName: 'MCP Test',
        scopes: ['doorking:portal', 'doorking:physical'],
        relays: { [GATE_A.phoneNumber]: [0] },
        allowActivity: false,
      },
    });
    const { key: apiKey } = await dk.createApiKey(
      store,
      GATE_A.phoneNumber,
      { name: 'key', role: 'admin', scopes: ['relays:read', 'relays:trigger'] },
      'alice',
    );
    const valid = await seedAlexaGrant(store, {
      username: 'alice',
      relays: { [GATE_A.phoneNumber]: [0] },
    });
    const expired = await seedAlexaGrant(store, {
      username: 'alice',
      relays: { [GATE_A.phoneNumber]: [0] },
      expired: true,
    });
    const revoked = await seedAlexaGrant(store, {
      username: 'alice',
      relays: { [GATE_A.phoneNumber]: [0] },
    });
    await revokeAlexaToken(store, revoked.bearer);

    const routes: Array<{ method: string; url: string; body?: unknown }> = [
      { method: 'GET', url: '/api/alexa/endpoints' },
      { method: 'GET', url: `/api/alexa/endpoints/${epId}/state` },
      {
        method: 'POST',
        url: `/api/alexa/endpoints/${epId}/unlock`,
        body: { directiveId: 'dir-1', correlationToken: 'corr-1' },
      },
      { method: 'POST', url: `/api/alexa/endpoints/${epId}/lock`, body: {} },
      { method: 'POST', url: '/api/alexa/accept-grant', body: { code: 'abc', region: 'na' } },
    ];

    const creds: Array<{
      label: string;
      cookie?: string;
      bearer?: string;
      status: number;
      code: string;
    }> = [
      { label: 'web-cookie', cookie: aliceSid, status: 403, code: 'ALEXA_SCOPE_REQUIRED' },
      {
        label: 'native-bearer',
        bearer: `${ALEXA_ACCESS_TOKEN_PREFIX}${nativeRaw}`,
        status: 403,
        code: 'ALEXA_SCOPE_REQUIRED',
      },
      {
        label: 'mcp-bearer',
        bearer: mcp.token,
        status: 403,
        code: 'ALEXA_SCOPE_REQUIRED',
      },
      { label: 'api-key', bearer: apiKey, status: 403, code: 'ALEXA_SCOPE_REQUIRED' },
      {
        label: 'alexa-raw-cookie',
        cookie: `sid=${valid.rawToken}`,
        status: 403,
        code: 'ALEXA_SCOPE_REQUIRED',
      },
      {
        label: 'alexa-prefixed-cookie',
        cookie: `sid=${valid.bearer}`,
        status: 401,
        code: 'TOKEN_INVALID',
      },
      { label: 'expired-alexa', bearer: expired.bearer, status: 401, code: 'TOKEN_EXPIRED' },
      {
        label: 'unknown-alexa',
        bearer: `${ALEXA_ACCESS_TOKEN_PREFIX}${'a'.repeat(64)}`,
        status: 401,
        code: 'TOKEN_INVALID',
      },
      { label: 'invalid-alexa', bearer: 'dks_nothex', status: 401, code: 'TOKEN_INVALID' },
      { label: 'revoked-alexa', bearer: revoked.bearer, status: 401, code: 'TOKEN_INVALID' },
      { label: 'missing-auth', status: 401, code: 'TOKEN_INVALID' },
    ];

    for (const r of routes) {
      for (const c of creds) {
        const res = await rawReq(port, r.method, r.url, {
          cookie: c.cookie,
          bearer: c.bearer,
          body: r.body,
        });
        assert.equal(res.status, c.status, `${c.label} on ${r.method} ${r.url}: ${res.text}`);
        assert.equal(res.json.code, c.code, `${c.label} on ${r.method} ${r.url}: ${res.text}`);
        assert.equal(
          res.text.includes(GATE_A.phoneNumber),
          false,
          `${c.label} on ${r.method} ${r.url} leaked gate phone`,
        );
      }
    }
  }, ALEXA_CFG),
);

// ---------------------------------------------------------------------------
// 2. Disabled server kill switch (404 ALEXA_DISABLED) via config file & env
// ---------------------------------------------------------------------------

test('kill switch: /api/alexa/* returns 404 ALEXA_DISABLED for missing, expired, and valid tokens (config file & env)', async () => {
  const variants: Array<{
    label: string;
    configExtra: Record<string, unknown>;
    env: Record<string, string>;
  }> = [
    { label: 'config-file', configExtra: {}, env: {} },
    {
      label: 'config-file-partial',
      configExtra: { alexa: { clientId: ALEXA_CLIENT_ID } },
      env: {},
    },
    {
      label: 'env-vars-partial',
      configExtra: {},
      env: { ALEXA_CLIENT_ID: ALEXA_CLIENT_ID },
    },
  ];
  for (const v of variants) {
    await withAlexaServer(
      async ({ store, call }) => {
        await seedResidentGate(store, 'alice');
        const epId = deriveAlexaEndpointId(store.key, 'alice', GATE_A.phoneNumber, 0);
        const valid = await seedAlexaGrant(store, {
          username: 'alice',
          relays: { [GATE_A.phoneNumber]: [0] },
        });
        const expired = await seedAlexaGrant(store, {
          username: 'alice',
          relays: { [GATE_A.phoneNumber]: [0] },
          expired: true,
        });
        const routes: Array<{ method: string; url: string; body?: unknown }> = [
          { method: 'GET', url: '/api/alexa/endpoints' },
          { method: 'GET', url: `/api/alexa/endpoints/${epId}/state` },
          {
            method: 'POST',
            url: `/api/alexa/endpoints/${epId}/unlock`,
            body: { directiveId: 'd1', correlationToken: 'c1' },
          },
          { method: 'POST', url: `/api/alexa/endpoints/${epId}/lock`, body: {} },
          { method: 'POST', url: '/api/alexa/accept-grant', body: { code: 'x', region: 'na' } },
        ];
        const toks = [
          { name: 'missing', bearer: undefined },
          { name: 'expired', bearer: expired.bearer },
          { name: 'valid', bearer: valid.bearer },
        ];
        for (const r of routes) {
          for (const t of toks) {
            const res = await call(r.method, r.url, { bearer: t.bearer, body: r.body });
            assert.equal(res.status, 404, `${v.label}/${t.name}/${r.method} ${r.url}: ${res.text}`);
            assert.equal(res.json.code, 'ALEXA_DISABLED', `${v.label}/${t.name}/${r.url}`);
          }
        }
      },
      { configExtra: v.configExtra, env: v.env },
    );
  }
});

// ---------------------------------------------------------------------------
// 3. Role matrix, dynamic role changes & cross-channel cooldown
// ---------------------------------------------------------------------------

test(
  'role matrix: resident open + Alexa Open audit, cross-channel cooldown, alreadyOpen skips cooldown',
  withServer(async ({ store, call, app, dks }) => {
    const port = app.port();
    await seedResidentGate(store, 'alice', { pulseSeconds: 2 });
    const aliceSid = await signIn(call, 'alice', PW);
    const epId = deriveAlexaEndpointId(store.key, 'alice', GATE_A.phoneNumber, 0);
    const grant = await seedAlexaGrant(store, {
      username: 'alice',
      relays: { [GATE_A.phoneNumber]: [0] },
    });

    // Discover
    const disc = await rawReq(port, 'GET', '/api/alexa/endpoints', { bearer: grant.bearer });
    assert.equal(disc.status, 200);
    const endpoints = disc.json.endpoints as Array<Record<string, unknown>>;
    assert.equal(endpoints.length, 1);
    assert.equal(must(endpoints[0]).endpointId, epId);
    assert.equal(must(endpoints[0]).proactivelyReported, false);

    // Already open does NOT consume cooldown
    dks.setRelayState('1000000000000000000');
    const already = await rawReq(port, 'POST', `/api/alexa/endpoints/${epId}/unlock`, {
      bearer: grant.bearer,
      body: { directiveId: 'dir-already', correlationToken: 'c-already' },
    });
    assert.equal(already.status, 200, already.text);
    assert.equal(already.json.alreadyOpen, true);
    assert.equal(already.json.lockState, 'UNLOCKED');
    dks.setRelayState('0000000000000000000');
    await dk.clearRelayHold(store, GATE_A.phoneNumber, 0);

    // Fresh Alexa unlock succeeds and writes portal_events with event_type = 'Alexa Open'
    const opened = await rawReq(port, 'POST', `/api/alexa/endpoints/${epId}/unlock`, {
      bearer: grant.bearer,
      body: { directiveId: 'dir-open-1', correlationToken: 'c-open-1' },
    });
    assert.equal(opened.status, 200, opened.text);
    assert.equal(opened.json.alreadyOpen, false);
    const pe = await dk.one<{ event_type: string; result: string }>(
      store,
      `SELECT event_type, result FROM portal_events WHERE phone = $1 ORDER BY id DESC LIMIT 1`,
      [GATE_A.phoneNumber],
    );
    assert.equal(pe?.event_type, 'Alexa Open');
    assert.equal(pe?.result, 'done');

    // Wait for the 2s pulse lock to clear; the 30s shared cooldown remains active.
    await new Promise((r) => setTimeout(r, 2300));
    const portalBlocked = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/buzz`, {
      cookie: aliceSid,
      body: { relay: 0 },
    });
    assert.equal(portalBlocked.status, 429);

    // Reverse direction: Portal buzz consumes cooldown -> Alexa unlock returns 429 RATE_LIMIT_EXCEEDED
    await seedUser(store, 'bob');
    await grantAccess(store, GATE_A.phoneNumber, 'bob', 'resident');
    await seedPortalOwner(store, GATE_A.phoneNumber, '102', 'bob');
    const bobSid = await signIn(call, 'bob', PW);
    const bobGrant = await seedAlexaGrant(store, {
      username: 'bob',
      relays: { [GATE_A.phoneNumber]: [0] },
    });
    const bobEpId = deriveAlexaEndpointId(store.key, 'bob', GATE_A.phoneNumber, 0);
    await new Promise((r) => setTimeout(r, 2300));
    dks.setRelayState('0000000000000000000');
    await dk.clearRelayHold(store, GATE_A.phoneNumber, 0);

    const bobPortal = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/buzz`, {
      cookie: bobSid,
      body: { relay: 0 },
    });
    assert.equal(bobPortal.status, 200, JSON.stringify(bobPortal.body));
    await new Promise((r) => setTimeout(r, 2300));
    const bobAlexa = await rawReq(port, 'POST', `/api/alexa/endpoints/${bobEpId}/unlock`, {
      bearer: bobGrant.bearer,
      body: { directiveId: 'dir-bob-cool', correlationToken: 'c-bob-cool' },
    });
    assert.equal(bobAlexa.status, 429, bobAlexa.text);
    assert.equal(bobAlexa.json.code, 'RATE_LIMIT_EXCEEDED');
  }, ALEXA_CFG),
);

test(
  'role matrix: staff with/without physical scope, readonly, social_resident, and dynamic disablement',
  withServer(async ({ store, app }) => {
    const port = app.port();
    await seedResidentGate(store, 'res');
    await seedUser(store, 'staff');
    await grantAccess(store, GATE_A.phoneNumber, 'staff', 'editor');
    await seedUser(store, 'reader');
    await grantAccess(store, GATE_A.phoneNumber, 'reader', 'readonly');
    await seedUser(store, 'soc');
    await grantAccess(store, GATE_A.phoneNumber, 'soc', 'resident');
    await seedPortalOwner(store, GATE_A.phoneNumber, '103', 'soc');

    // Staff WITH doorking:physical -> discovers & unlocks via staff pulse (no portal_events row)
    const staffPhys = await seedAlexaGrant(store, {
      username: 'staff',
      scopes: ['doorking:physical'],
      relays: { [GATE_A.phoneNumber]: [0] },
    });
    const staffEp = deriveAlexaEndpointId(store.key, 'staff', GATE_A.phoneNumber, 0);
    const discStaff = await rawReq(port, 'GET', '/api/alexa/endpoints', {
      bearer: staffPhys.bearer,
    });
    assert.equal(discStaff.status, 200);
    assert.equal((discStaff.json.endpoints as unknown[]).length, 1);
    const unlockStaff = await rawReq(port, 'POST', `/api/alexa/endpoints/${staffEp}/unlock`, {
      bearer: staffPhys.bearer,
      body: { directiveId: 'staff-d1', correlationToken: 'staff-c1' },
    });
    assert.equal(unlockStaff.status, 200, unlockStaff.text);
    const staffPortalEvents = await dk.one<{ n: number }>(
      store,
      `SELECT COUNT(*)::int AS n FROM portal_events WHERE username = 'staff'`,
    );
    assert.equal(staffPortalEvents?.n, 0);

    // Staff WITHOUT doorking:physical -> ZERO relays, never falls back to resident buzz
    const staffNoPhys = await seedAlexaGrant(store, {
      username: 'staff',
      scopes: ['doorking:portal'],
      relays: { [GATE_A.phoneNumber]: [0] },
    });
    const discNoPhys = await rawReq(port, 'GET', '/api/alexa/endpoints', {
      bearer: staffNoPhys.bearer,
    });
    assert.equal(discNoPhys.status, 200);
    assert.equal((discNoPhys.json.endpoints as unknown[]).length, 0);

    // Readonly -> denied
    const readerGrant = await seedAlexaGrant(store, {
      username: 'reader',
      scopes: ['doorking:physical'],
      relays: { [GATE_A.phoneNumber]: [0] },
    });
    const readerEp = deriveAlexaEndpointId(store.key, 'reader', GATE_A.phoneNumber, 0);
    const discReader = await rawReq(port, 'GET', '/api/alexa/endpoints', {
      bearer: readerGrant.bearer,
    });
    assert.equal((discReader.json.endpoints as unknown[]).length, 0);
    const unlockReader = await rawReq(port, 'POST', `/api/alexa/endpoints/${readerEp}/unlock`, {
      bearer: readerGrant.bearer,
      body: { directiveId: 'r-d1', correlationToken: 'r-c1' },
    });
    assert.equal(unlockReader.status, 403);
    assert.equal(unlockReader.json.code, 'RELAY_NOT_GRANTED');

    // social_resident: strictly doorking:portal only on allowSocialLogin gates
    const socGrant = await seedAlexaGrant(store, {
      username: 'soc',
      authClass: 'social_resident',
      scopes: ['doorking:portal'],
      relays: { [GATE_A.phoneNumber]: [0] },
    });
    assert.equal(
      (
        (await rawReq(port, 'GET', '/api/alexa/endpoints', { bearer: socGrant.bearer })).json
          .endpoints as unknown[]
      ).length,
      1,
    );
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      residentPortal: {
        enabled: true,
        buzzEnabled: true,
        buzzRelays: [0, 1],
        requirePasskeyForBuzz: false,
        allowSocialLogin: false,
      },
    });
    assert.equal(
      (
        (await rawReq(port, 'GET', '/api/alexa/endpoints', { bearer: socGrant.bearer })).json
          .endpoints as unknown[]
      ).length,
      0,
    );

    // Dynamic disablement checks on resident grant
    const resGrant = await seedAlexaGrant(store, {
      username: 'res',
      scopes: ['doorking:portal'],
      relays: { [GATE_A.phoneNumber]: [0] },
    });
    const resEp0 = deriveAlexaEndpointId(store.key, 'res', GATE_A.phoneNumber, 0);
    const resEp1 = deriveAlexaEndpointId(store.key, 'res', GATE_A.phoneNumber, 1);

    // Unknown endpointId -> 404 ENDPOINT_NOT_FOUND
    const unknownEp = `dk_${'0'.repeat(24)}`;
    const unk = await rawReq(port, 'POST', `/api/alexa/endpoints/${unknownEp}/unlock`, {
      bearer: resGrant.bearer,
      body: { directiveId: 'u-1', correlationToken: 'c-1' },
    });
    assert.equal(unk.status, 404);
    assert.equal(unk.json.code, 'ENDPOINT_NOT_FOUND');

    // Revoked/unconsented relay -> 403 RELAY_NOT_GRANTED
    const unconsented = await rawReq(port, 'POST', `/api/alexa/endpoints/${resEp1}/unlock`, {
      bearer: resGrant.bearer,
      body: { directiveId: 'rev-1', correlationToken: 'c-1' },
    });
    assert.equal(unconsented.status, 403);
    assert.equal(unconsented.json.code, 'RELAY_NOT_GRANTED');

    // requirePasskeyForBuzz = true -> 403 STEP_UP_REQUIRED
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      residentPortal: {
        enabled: true,
        buzzEnabled: true,
        buzzRelays: [0, 1],
        requirePasskeyForBuzz: true,
        allowSocialLogin: true,
      },
    });
    const stepUp = await rawReq(port, 'POST', `/api/alexa/endpoints/${resEp0}/unlock`, {
      bearer: resGrant.bearer,
      body: { directiveId: 'step-1', correlationToken: 'c-1' },
    });
    assert.equal(stepUp.status, 403);
    assert.equal(stepUp.json.code, 'STEP_UP_REQUIRED');

    // buzzEnabled = false -> 403 BUZZ_DISABLED
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      residentPortal: {
        enabled: true,
        buzzEnabled: false,
        buzzRelays: [0, 1],
        requirePasskeyForBuzz: false,
        allowSocialLogin: true,
      },
    });
    const buzzOff = await rawReq(port, 'POST', `/api/alexa/endpoints/${resEp0}/unlock`, {
      bearer: resGrant.bearer,
      body: { directiveId: 'boff-1', correlationToken: 'c-1' },
    });
    assert.equal(buzzOff.status, 403);
    assert.equal(buzzOff.json.code, 'BUZZ_DISABLED');

    // Non-live-relay gate -> 409 LIVE_RELAYS_UNAVAILABLE
    await dk.run(
      store,
      `INSERT INTO managed_gates
         (phone, master_code, dks_user, dks_password, added_by, added_at, verified, conn_type, system_family)
       VALUES ($1, $2, 'dksuser-nl', $3, 'owner', now(), true, 'dks_data_ip', 'series4e')`,
      [NON_LIVE_PHONE, dk.encrypt(store, '1234'), dk.encrypt(store, 'dks-secret')],
    );
    await grantAccess(store, NON_LIVE_PHONE, 'res', 'admin');
    const nlGrant = await seedAlexaGrant(store, {
      username: 'res',
      scopes: ['doorking:physical'],
      relays: { [NON_LIVE_PHONE]: [0] },
    });
    const nlEp = deriveAlexaEndpointId(store.key, 'res', NON_LIVE_PHONE, 0);
    const nlRes = await rawReq(port, 'POST', `/api/alexa/endpoints/${nlEp}/unlock`, {
      bearer: nlGrant.bearer,
      body: { directiveId: 'nl-1', correlationToken: 'c-1' },
    });
    assert.equal(nlRes.status, 409);
    assert.equal(nlRes.json.code, 'LIVE_RELAYS_UNAVAILABLE');
  }, ALEXA_CFG),
);

// ---------------------------------------------------------------------------
// 4. Lock strict no-pulse spy & 409 RELAY_ACTIVE
// ---------------------------------------------------------------------------

test(
  'lock: returns noop LOCKED with zero relay calls when no hold exists, and 409 RELAY_ACTIVE for timed & untimed holds',
  withServer(async ({ store, app, dks }) => {
    const port = app.port();
    await seedResidentGate(store, 'alice');
    const epId = deriveAlexaEndpointId(store.key, 'alice', GATE_A.phoneNumber, 0);
    const grant = await seedAlexaGrant(store, {
      username: 'alice',
      relays: { [GATE_A.phoneNumber]: [0] },
    });

    // HTTP-level check: no hold -> 200 noop LOCKED, zero SOAP calls
    const noop = await rawReq(port, 'POST', `/api/alexa/endpoints/${epId}/lock`, {
      bearer: grant.bearer,
      body: {},
    });
    assert.equal(noop.status, 200, noop.text);
    assert.equal(noop.json.status, 'noop');
    assert.equal(noop.json.lockState, 'LOCKED');
    assert.equal(dks.relayCalls(), 0);
    assert.equal(dks.setRelaysCalls.length, 0);

    // Timed hold -> 409 RELAY_ACTIVE, zero SOAP calls
    await dk.recordRelayHold(store, GATE_A.phoneNumber, 0, new Date(Date.now() + 60_000), 'alice');
    const timed = await rawReq(port, 'POST', `/api/alexa/endpoints/${epId}/lock`, {
      bearer: grant.bearer,
      body: {},
    });
    assert.equal(timed.status, 409, timed.text);
    assert.equal(timed.json.code, 'RELAY_ACTIVE');
    assert.equal(dks.relayCalls(), 0);

    // Untimed hold -> 409 RELAY_ACTIVE, zero SOAP calls
    await dk.recordRelayHold(store, GATE_A.phoneNumber, 0, null, 'alice');
    const untimed = await rawReq(port, 'POST', `/api/alexa/endpoints/${epId}/lock`, {
      bearer: grant.bearer,
      body: {},
    });
    assert.equal(untimed.status, 409, untimed.text);
    assert.equal(untimed.json.code, 'RELAY_ACTIVE');
    assert.equal(dks.relayCalls(), 0);

    // Direct route-level spy on pulseRelay & controlRelays
    await dk.clearRelayHold(store, GATE_A.phoneNumber, 0);
    let pulseSpy = 0;
    let controlSpy = 0;
    const baseModules = (app as unknown as { modules: Modules }).modules;
    const wrappedModules: Modules = {
      ...baseModules,
      context: {
        ...baseModules.context,
        transportFor: (g: dk.TransportGate & { connType: dk.ConnType }) => {
          const t = baseModules.context.transportFor(g);
          return {
            ...t,
            controlRelays: async (...args) => {
              controlSpy += 1;
              return t.controlRelays(...args);
            },
          };
        },
      },
      jobs: {
        ...baseModules.jobs,
        pulseRelay: async (...args) => {
          pulseSpy += 1;
          return baseModules.jobs.pulseRelay(...args);
        },
      },
    };
    const lockRoute = must(
      alexaRoutes(wrappedModules).find(
        (r) => r.pattern === '/api/alexa/endpoints/:endpointId/lock',
      ),
    );
    const lockReply = await lockRoute.handler({
      session: {
        tokenHash: 'x',
        user: 'alice',
        gate: null,
        mustChangePassword: false,
        strongAt: null,
        passwordStepUpUntil: null,
        signedInAt: Date.now(),
        authClass: 'full',
        mcpGrant: null,
        oauthGrantId: grant.grantId,
        oauthClientType: null,
        oauthOrigin: null,
      },
      params: { endpointId: epId },
      body: {},
      req: { body: undefined } as never,
      reply: {} as never,
      gate: undefined as never,
    });
    assert.equal(Array.isArray(lockReply) ? lockReply[0] : 0, 200);
    assert.equal(pulseSpy, 0);
    assert.equal(controlSpy, 0);
  }, ALEXA_CFG),
);

// ---------------------------------------------------------------------------
// 5. Input validation & duplicate directiveId deduplication
// ---------------------------------------------------------------------------

test(
  'unlock validation & directiveId deduplication (concurrent + sequential)',
  withServer(async ({ store, app, dks }) => {
    const port = app.port();
    await seedResidentGate(store, 'alice', { pulseSeconds: 2 });
    const epId = deriveAlexaEndpointId(store.key, 'alice', GATE_A.phoneNumber, 0);
    const grant = await seedAlexaGrant(store, {
      username: 'alice',
      relays: { [GATE_A.phoneNumber]: [0] },
    });

    const invalidBodies: unknown[] = [
      {},
      { directiveId: 'only-dir' },
      { correlationToken: 'only-corr' },
      { directiveId: '   ', correlationToken: 'ok' },
      { directiveId: 'ok', correlationToken: '' },
      { directiveId: 123, correlationToken: 'ok' },
      { directiveId: 'ok', correlationToken: ['x'] },
      { directiveId: 'ok', correlationToken: 'ok', extra: true },
    ];
    for (const body of invalidBodies) {
      const res = await rawReq(port, 'POST', `/api/alexa/endpoints/${epId}/unlock`, {
        bearer: grant.bearer,
        body,
      });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.json.code, 'INVALID_REQUEST');
    }
    assert.equal(dks.relayCalls(), 0);

    // Concurrent duplicate directiveId -> hardware pulsed strictly ONCE
    const [r1, r2] = await Promise.all([
      rawReq(port, 'POST', `/api/alexa/endpoints/${epId}/unlock`, {
        bearer: grant.bearer,
        body: { directiveId: 'dedupe-1', correlationToken: 'corr-1' },
      }),
      rawReq(port, 'POST', `/api/alexa/endpoints/${epId}/unlock`, {
        bearer: grant.bearer,
        body: { directiveId: 'dedupe-1', correlationToken: 'corr-1' },
      }),
    ]);
    assert.equal(r1.status, 200, r1.text);
    assert.deepEqual(r1.json, r2.json);
    assert.equal(dks.setRelaysCalls.length, 1);

    // Sequential duplicate within 10 min -> returns identical outcome without pulsing again
    const r3 = await rawReq(port, 'POST', `/api/alexa/endpoints/${epId}/unlock`, {
      bearer: grant.bearer,
      body: { directiveId: 'dedupe-1', correlationToken: 'corr-1' },
    });
    assert.equal(r3.status, 200);
    assert.deepEqual(r3.json, r1.json);
    assert.equal(dks.setRelaysCalls.length, 1);
  }, ALEXA_CFG),
);

// ---------------------------------------------------------------------------
// 6. All 4 live relay transports: beforeOpenDispatch deadline & failures
// ---------------------------------------------------------------------------

test('transports (Series 30 SOAP, Series 1812 SOAP): pre-write timeout, post-dispatch failure, retry-boundary deadline', async () => {
  await withAlexaServer(
    async ({ store, call, soap }) => {
      await seedResidentGate(store, 'alice', { pulseSeconds: 2 });
      await seedSeries1812SoapGate(store, S1812_SOAP_PHONE);
      await grantAccess(store, S1812_SOAP_PHONE, 'alice', 'admin');
      const s30Ep = deriveAlexaEndpointId(store.key, 'alice', GATE_A.phoneNumber, 0);
      const s1812Ep = deriveAlexaEndpointId(store.key, 'alice', S1812_SOAP_PHONE, 0);
      const grant = await seedAlexaGrant(store, {
        username: 'alice',
        scopes: ['doorking:portal', 'doorking:physical'],
        relays: { [GATE_A.phoneNumber]: [0], [S1812_SOAP_PHONE]: [0] },
      });

      // (1) Series 30 SOAP: deadline expires AFTER provisional hold commit -> beforeOpenDispatch throws
      // 504 UNLOCK_TIMEOUT on attempt 1, 0 SetRelays, and undoProvisionalRelayHold deletes the row.
      let s30SawProvisional = false;
      const { result: s30Pre, committed: s30Committed } = await withDelayAfterProvisionalCommit(
        store,
        600,
        () =>
          call('POST', `/api/alexa/endpoints/${s30Ep}/unlock`, {
            bearer: grant.bearer,
            body: { directiveId: 's30-pre', correlationToken: 'c' },
          }),
        async () => {
          s30SawProvisional = (await dk.listRelayHolds(store, GATE_A.phoneNumber)).length === 1;
        },
      );
      assert.equal(s30Committed, true);
      assert.equal(s30SawProvisional, true);
      assert.equal(s30Pre.status, 504, s30Pre.text);
      assert.equal(s30Pre.json.code, 'UNLOCK_TIMEOUT');
      assert.equal(soap.s30SetCalls.length, 0);
      assert.deepEqual(await dk.listRelayHolds(store, GATE_A.phoneNumber), []);

      // (1) Series 30 SOAP: failure AFTER dispatch -> 504 UNLOCK_UNCONFIRMED, hold row KEPT
      soap.onSetRelays30 = () => ({ status: 500, body: 'boom' });
      const s30Post = await call('POST', `/api/alexa/endpoints/${s30Ep}/unlock`, {
        bearer: grant.bearer,
        body: { directiveId: 's30-post', correlationToken: 'c' },
      });
      assert.equal(s30Post.status, 504, s30Post.text);
      assert.equal(s30Post.json.code, 'UNLOCK_UNCONFIRMED');
      assert.equal((await dk.listRelayHolds(store, GATE_A.phoneNumber)).length, 1);
      await dk.clearRelayHold(store, GATE_A.phoneNumber, 0);

      // (1) Series 30 SOAP: deadline between retries -> stops before retry 2 with 504 UNLOCK_UNCONFIRMED
      soap.s30SetCalls.length = 0;
      soap.s30SetAttempt = 0;
      soap.onSetRelays30 = (_s, attempt) => (attempt === 1 ? 'Error: transient timeout' : 'OK');
      const s30Retry = await call('POST', `/api/alexa/endpoints/${s30Ep}/unlock`, {
        bearer: grant.bearer,
        body: { directiveId: 's30-retry', correlationToken: 'c' },
      });
      assert.equal(s30Retry.status, 504, s30Retry.text);
      assert.equal(s30Retry.json.code, 'UNLOCK_UNCONFIRMED');
      assert.equal(soap.s30SetCalls.length, 1, 'must stop before retry 2');
      assert.equal((await dk.listRelayHolds(store, GATE_A.phoneNumber)).length, 1);
      soap.onSetRelays30 = null;

      // (2) Series 1812 SOAP: deadline expires AFTER provisional hold commit -> beforeOpenDispatch
      // throws 504 UNLOCK_TIMEOUT on attempt 1, 0 SetRelays1812, and provisional row is deleted.
      let s18SawProvisional = false;
      const { result: s18Pre, committed: s18Committed } = await withDelayAfterProvisionalCommit(
        store,
        600,
        () =>
          call('POST', `/api/alexa/endpoints/${s1812Ep}/unlock`, {
            bearer: grant.bearer,
            body: { directiveId: 's18-pre', correlationToken: 'c' },
          }),
        async () => {
          s18SawProvisional = (await dk.listRelayHolds(store, S1812_SOAP_PHONE)).length === 1;
        },
      );
      assert.equal(s18Committed, true);
      assert.equal(s18SawProvisional, true);
      assert.equal(s18Pre.status, 504, s18Pre.text);
      assert.equal(s18Pre.json.code, 'UNLOCK_TIMEOUT');
      assert.equal(soap.s1812SetCalls.length, 0);
      assert.deepEqual(await dk.listRelayHolds(store, S1812_SOAP_PHONE), []);

      // (2) Series 1812 SOAP: failure after dispatch -> 504 UNLOCK_UNCONFIRMED, hold kept
      soap.onSetRelays1812 = () => ({ status: 500, body: 'boom' });
      const s18Post = await call('POST', `/api/alexa/endpoints/${s1812Ep}/unlock`, {
        bearer: grant.bearer,
        body: { directiveId: 's18-post', correlationToken: 'c' },
      });
      assert.equal(s18Post.status, 504, s18Post.text);
      assert.equal(s18Post.json.code, 'UNLOCK_UNCONFIRMED');
      assert.equal((await dk.listRelayHolds(store, S1812_SOAP_PHONE)).length, 1);
      await dk.clearRelayHold(store, S1812_SOAP_PHONE, 0);

      // (2) Series 1812 SOAP: deadline between retries -> stops before retry 2 with 504 UNLOCK_UNCONFIRMED
      soap.s1812SetCalls.length = 0;
      soap.s1812SetAttempt = 0;
      soap.onSetRelays1812 = () => 'Error: transient timeout';
      const s18Retry = await call('POST', `/api/alexa/endpoints/${s1812Ep}/unlock`, {
        bearer: grant.bearer,
        body: { directiveId: 's18-retry', correlationToken: 'c' },
      });
      assert.equal(s18Retry.status, 504, s18Retry.text);
      assert.equal(s18Retry.json.code, 'UNLOCK_UNCONFIRMED');
      assert.equal(soap.s1812SetCalls.length, 1, '1812 SOAP must stop before retry 2');
      assert.equal((await dk.listRelayHolds(store, S1812_SOAP_PHONE)).length, 1);
    },
    {
      configExtra: ALEXA_CFG,
      alexaTiming: {
        syncWriteDeadlineMs: 500,
        syncReplyDeadlineMs: 3500,
      },
    },
  );
});

test('transports (Series 1812 TCP): pre-write timeout, login failure, post-dispatch failure, retry-boundary deadline', async () => {
  let mode: 'pre-deadline' | 'bad-login-control' | 'drop-after-cmd' | 'retry-timeout' =
    'pre-deadline';
  let authAttempts = 0;
  let onControlLogin: (() => Promise<void>) | null = null;
  const tcp = await startMock1812TcpServer((frame, socket) => {
    if (frame[0] === 0x01 && frame[1] === 0x18) {
      authAttempts += 1;
      if (mode === 'bad-login-control' && authAttempts === 2) {
        const hook = onControlLogin;
        void (hook ? hook() : Promise.resolve()).then(
          () => socket.write(make1812AuthReply(9999)),
          () => socket.destroy(),
        );
        return;
      }
      socket.write(make1812AuthReply(1234));
      return;
    }
    if (frame[0] === 0x01 && frame[1] === 0x10) {
      socket.write(make1812StatusReply(0x00));
      return;
    }
    if (frame[0] === 0x01 && frame[1] === 0x11) {
      if (mode === 'drop-after-cmd') {
        socket.destroy();
      }
      // retry-timeout: stay silent so readTimeoutMs triggers retry 2 past deadline
    }
  });
  try {
    await withAlexaServer(
      async ({ store, call }) => {
        await seedUser(store, 'alice');
        await seedDirectGate(store, { phone: S1812_TCP_PHONE, family: 'series1812' });
        await grantAccess(store, S1812_TCP_PHONE, 'alice', 'admin');
        const ep = deriveAlexaEndpointId(store.key, 'alice', S1812_TCP_PHONE, 0);
        const grant = await seedAlexaGrant(store, {
          username: 'alice',
          scopes: ['doorking:physical'],
          relays: { [S1812_TCP_PHONE]: [0] },
        });

        // Pre-write deadline expires AFTER provisional hold commit -> 504 UNLOCK_TIMEOUT, 0 cmds, deleted
        mode = 'pre-deadline';
        let tcpSawProvisional = false;
        const { result: pre, committed: tcpCommitted } = await withDelayAfterProvisionalCommit(
          store,
          600,
          () =>
            call('POST', `/api/alexa/endpoints/${ep}/unlock`, {
              bearer: grant.bearer,
              body: { directiveId: 'tcp-pre', correlationToken: 'c' },
            }),
          async () => {
            tcpSawProvisional = (await dk.listRelayHolds(store, S1812_TCP_PHONE)).length === 1;
          },
        );
        assert.equal(tcpCommitted, true);
        assert.equal(tcpSawProvisional, true);
        assert.equal(pre.status, 504, pre.text);
        assert.equal(pre.json.code, 'UNLOCK_TIMEOUT');
        assert.equal(tcp.commands.length, 0);
        assert.deepEqual(await dk.listRelayHolds(store, S1812_TCP_PHONE), []);

        // Control session login failure AFTER provisional hold commit -> delete branch of undoProvisionalRelayHold
        mode = 'bad-login-control';
        authAttempts = 0;
        let sawProvisionalOnControlLogin = false;
        onControlLogin = async () => {
          sawProvisionalOnControlLogin =
            (await dk.listRelayHolds(store, S1812_TCP_PHONE)).length === 1;
        };
        const loginFail = await call('POST', `/api/alexa/endpoints/${ep}/unlock`, {
          bearer: grant.bearer,
          body: { directiveId: 'tcp-login', correlationToken: 'c' },
        });
        onControlLogin = null;
        assert.equal(loginFail.status, 502, loginFail.text);
        assert.equal(authAttempts, 2, 'status session must succeed before control login fails');
        assert.equal(
          sawProvisionalOnControlLogin,
          true,
          'provisional relay_timers row must be committed before control login fails',
        );
        assert.equal(tcp.commands.length, 0);
        assert.deepEqual(await dk.listRelayHolds(store, S1812_TCP_PHONE), []);
        const st = await call('GET', `/api/alexa/endpoints/${ep}/state`, { bearer: grant.bearer });
        assert.equal(st.status, 200);
        assert.equal(st.json.lockState, 'LOCKED');

        // Failure after dispatch -> 504 UNLOCK_UNCONFIRMED, hold row KEPT
        mode = 'drop-after-cmd';
        const post = await call('POST', `/api/alexa/endpoints/${ep}/unlock`, {
          bearer: grant.bearer,
          body: { directiveId: 'tcp-post', correlationToken: 'c' },
        });
        assert.equal(post.status, 504, post.text);
        assert.equal(post.json.code, 'UNLOCK_UNCONFIRMED');
        assert.equal(tcp.commands.length, 1);
        assert.equal((await dk.listRelayHolds(store, S1812_TCP_PHONE)).length, 1);
        await dk.clearRelayHold(store, S1812_TCP_PHONE, 0);

        // Deadline between retries -> attempt 1 sent, stops cleanly before retry 2 with 504 UNLOCK_UNCONFIRMED
        tcp.commands.length = 0;
        mode = 'retry-timeout';
        const retry = await call('POST', `/api/alexa/endpoints/${ep}/unlock`, {
          bearer: grant.bearer,
          body: { directiveId: 'tcp-retry', correlationToken: 'c' },
        });
        assert.equal(retry.status, 504, retry.text);
        assert.equal(retry.json.code, 'UNLOCK_UNCONFIRMED');
        assert.equal(tcp.commands.length, 1, '1812 TCP must stop before retry 2');
        assert.equal((await dk.listRelayHolds(store, S1812_TCP_PHONE)).length, 1);
      },
      {
        configExtra: {
          ...ALEXA_CFG,
          transports: {
            network: { enabled: true, allowPrivateIps: true, allowedPorts: [TEST_PORT] },
          },
        },
        transportHooks: {
          series1812RelayTiming: {
            ...FAST_S1812_TIMING,
            connectTimeoutMs: 800,
            readTimeoutMs: 650,
          },
        },
        alexaTiming: {
          syncWriteDeadlineMs: 500,
          syncReplyDeadlineMs: 3500,
        },
      },
    );
  } finally {
    await tcp.close();
  }
});

test('transports (Series 30 Direct): pre-write timeout undoes hold, post-dispatch failure keeps hold', async () => {
  let streamMode: 'pre-deadline' | 'drop-after-cmd' = 'pre-deadline';
  const fakeStream = makeFakeS30Stream({
    onWrite: (buf) => {
      if (buf.length === 1 && buf[0] === 0x4b) {
        return Buffer.from([0, 0, 0]);
      }
      if (streamMode === 'drop-after-cmd' && buf.length === 1) {
        return 'drop';
      }
      return undefined;
    },
  });

  await withAlexaServer(
    async ({ store, call }) => {
      await seedUser(store, 'alice');
      await seedDirectGate(store, { phone: S30_DIRECT_PHONE, family: 'series30' });
      await grantAccess(store, S30_DIRECT_PHONE, 'alice', 'admin');
      const ep = deriveAlexaEndpointId(store.key, 'alice', S30_DIRECT_PHONE, 0);
      const grant = await seedAlexaGrant(store, {
        username: 'alice',
        scopes: ['doorking:physical'],
        relays: { [S30_DIRECT_PHONE]: [0] },
      });

      streamMode = 'pre-deadline';
      let s30dSawProvisional = false;
      const { result: pre, committed: s30dCommitted } = await withDelayAfterProvisionalCommit(
        store,
        600,
        () =>
          call('POST', `/api/alexa/endpoints/${ep}/unlock`, {
            bearer: grant.bearer,
            body: { directiveId: 's30d-pre', correlationToken: 'c' },
          }),
        async () => {
          s30dSawProvisional = (await dk.listRelayHolds(store, S30_DIRECT_PHONE)).length === 1;
        },
      );
      assert.equal(s30dCommitted, true);
      assert.equal(s30dSawProvisional, true);
      assert.equal(pre.status, 504, pre.text);
      assert.equal(pre.json.code, 'UNLOCK_TIMEOUT');
      assert.equal(
        fakeStream.writes.some((w) => w.length === 1 && w[0] !== 0x4b),
        false,
        'no opening command letter should be written',
      );
      assert.deepEqual(await dk.listRelayHolds(store, S30_DIRECT_PHONE), []);

      streamMode = 'drop-after-cmd';
      const post = await call('POST', `/api/alexa/endpoints/${ep}/unlock`, {
        bearer: grant.bearer,
        body: { directiveId: 's30d-post', correlationToken: 'c' },
      });
      assert.equal(post.status, 504, post.text);
      assert.equal(post.json.code, 'UNLOCK_UNCONFIRMED');
      assert.equal((await dk.listRelayHolds(store, S30_DIRECT_PHONE)).length, 1);
    },
    {
      configExtra: {
        ...ALEXA_CFG,
        transports: {
          network: { enabled: true, allowPrivateIps: true, allowedPorts: [TEST_PORT] },
        },
      },
      transportHooks: { openStream: fakeStream.openStream, timing: FAST_S30_TIMING },
      alexaTiming: {
        syncWriteDeadlineMs: 500,
        syncReplyDeadlineMs: 3500,
      },
    },
  );
});

// ---------------------------------------------------------------------------
// 7. Provisional hold restore & real-PostgreSQL timer-cancel races
// ---------------------------------------------------------------------------

test('provisional hold restore preserves previous row exactly & handles real PostgreSQL timer-cancel races in both orders via pulseRelay', async () => {
  await withAlexaServer(
    async ({ store, modules, soap }) => {
      await seedResidentGate(store, 'alice', { pulseSeconds: 2 });
      const gateRec = must(await dk.getGate(store, GATE_A.phoneNumber));
      const actorGate = modules.context.asGate(gateRec, 'admin', 'alice');
      const prevRelease = '2027-01-01T12:00:00.000Z';
      const prevCreated = '2026-12-01T08:00:00.000Z';
      await dk.run(
        store,
        `INSERT INTO relay_timers (phone, relay, release_at, set_by, created_at, attempts, last_error)
         VALUES ($1, 0, $2, 'prev-user', $3, 2, 'prior-err')`,
        [GATE_A.phoneNumber, prevRelease, prevCreated],
      );

      // Exact restore AFTER recordProvisionalRelayHold commits its new row (shift Date.now only after
      // COMMIT so pre-commit CPU stalls can never expire notAfter before the provisional row exists).
      let sawProvisionalRow = false;
      const realDateNow = Date.now;
      let clockOffsetMs = 0;
      Date.now = () => realDateNow() + clockOffsetMs;
      let restoreCommitted: boolean;
      try {
        ({ committed: restoreCommitted } = await withDelayAfterProvisionalCommit(
          store,
          0,
          async () => {
            await assert.rejects(
              () => modules.jobs.pulseRelay(actorGate, 0, 2, { notAfter: Date.now() + 60_000 }),
              (err: unknown) => (err as { code?: string }).code === 'UNLOCK_TIMEOUT',
            );
          },
          async () => {
            const provRow = must((await dk.listRelayHolds(store, GATE_A.phoneNumber))[0]);
            assert.notEqual(new Date(must(provRow.releaseAt)).toISOString(), prevRelease);
            assert.equal(provRow.setBy, 'alice');
            assert.equal(provRow.attempts, 0);
            assert.equal(provRow.lastError, null);
            sawProvisionalRow = true;
            clockOffsetMs = 61_000;
          },
        ));
      } finally {
        Date.now = realDateNow;
      }
      assert.equal(restoreCommitted, true);
      assert.equal(sawProvisionalRow, true);
      const restored = must((await dk.listRelayHolds(store, GATE_A.phoneNumber))[0]);
      assert.equal(new Date(must(restored.releaseAt)).toISOString(), prevRelease);
      assert.equal(restored.setBy, 'prev-user');
      assert.equal(new Date(restored.createdAt).toISOString(), prevCreated);
      assert.equal(restored.attempts, 2);
      assert.equal(restored.lastError, 'prior-err');

      // Race (a): second PG connection opens tx and runs cancelRelayTimers (uncommitted) while real
      // pulseRelay blocks on SELECT ... FOR UPDATE; verify lock wait via pg_stat_activity before commit.
      const conn2 = new pg.Client(TEST_DB);
      const observer = new pg.Client(TEST_DB);
      await conn2.connect();
      await observer.connect();
      try {
        await conn2.query(`SET search_path TO ${store.schema}`);
        await conn2.query('BEGIN');
        await conn2.query(
          `UPDATE relay_timers SET release_at = NULL, attempts = 0, last_error = NULL
           WHERE phone = $1 AND relay = 0 AND release_at IS NOT NULL`,
          [GATE_A.phoneNumber],
        );
        let raceASettled = false;
        const { promise: getRelaysHit, resolve: onGetRelaysHit } = Promise.withResolvers<void>();
        soap.onGetRelays30 = () => {
          onGetRelaysHit();
          return '0000000000000000000';
        };
        // Pre-dispatch abort after recordProvisionalRelayHold commits by stalling past notAfter.
        const origControlQuery = store.db.query.bind(store.db);
        const deadline = Date.now() + 500;
        const raceAPromise = modules.jobs
          .pulseRelay(actorGate, 0, 2, { notAfter: deadline })
          .finally(() => {
            raceASettled = true;
          });
        await getRelaysHit;
        const lockDeadline = Date.now() + 3000;
        let sawLockWait = false;
        while (Date.now() < lockDeadline) {
          const stat = await observer.query(
            `SELECT 1 FROM pg_stat_activity
             WHERE wait_event_type = 'Lock'
               AND query LIKE '%relay_timers%FOR UPDATE%'`,
          );
          if ((stat.rowCount ?? 0) > 0) {
            sawLockWait = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(sawLockWait, true, 'pulseRelay must block on SELECT ... FOR UPDATE row lock');
        assert.equal(raceASettled, false, 'pulseRelay must not settle while conn2 holds row lock');
        // Wait until past notAfter so beforeOpenDispatch aborts with UNLOCK_TIMEOUT after commit.
        const waitMs = deadline - Date.now() + 30;
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
        await conn2.query('COMMIT');
        await assert.rejects(
          () => raceAPromise,
          (err: unknown) => (err as { code?: string }).code === 'UNLOCK_TIMEOUT',
        );
        const afterRaceA = must((await dk.listRelayHolds(store, GATE_A.phoneNumber))[0]);
        assert.equal(afterRaceA.releaseAt, null, 'cancelled release_at must NOT return');
        store.db.query = origControlQuery;
        soap.onGetRelays30 = null;
      } finally {
        await conn2.end();
        await observer.end();
      }

      // Race (b): real pulseRelay commits provisional hold (release_at = T_pulse), then
      // cancelRelayTimers clears release_at = NULL BEFORE pulseRelay's pre-dispatch failure runs undo.
      const cancelConn = new pg.Client(TEST_DB);
      await cancelConn.connect();
      const origConnect = store.pool.connect.bind(store.pool);
      const raceBDeadline = Date.now() + 120;
      let commitHooked = true;
      let sawCancel = false;
      try {
        await cancelConn.query(`SET search_path TO ${store.schema}`);
        store.pool.connect = ((...connectArgs: unknown[]) => {
          if (connectArgs.length > 0) {
            return (origConnect as (...a: unknown[]) => unknown)(...connectArgs);
          }
          return origConnect().then((client) => {
            const origClientQuery = client.query.bind(client);
            let sawRelayTimers = false;
            client.query = (async (...args: unknown[]) => {
              const text = typeof args[0] === 'string' ? args[0] : '';
              if (/relay_timers/i.test(text)) sawRelayTimers = true;
              const res: unknown = await (origClientQuery as (...a: unknown[]) => Promise<unknown>)(
                ...args,
              );
              if (commitHooked && sawRelayTimers && /^COMMIT$/i.test(text.trim())) {
                commitHooked = false;
                const cancelled = await cancelConn.query(
                  `UPDATE relay_timers SET release_at = NULL, attempts = 0, last_error = NULL
                 WHERE phone = $1 AND relay = 0 AND release_at IS NOT NULL`,
                  [GATE_A.phoneNumber],
                );
                assert.equal(
                  cancelled.rowCount,
                  1,
                  'concurrent cancel must clear provisional release_at',
                );
                sawCancel = true;
                const rem = raceBDeadline - Date.now() + 20;
                if (rem > 0) await new Promise((r) => setTimeout(r, rem));
              }
              return res;
            }) as typeof client.query;
            return client;
          });
        }) as typeof store.pool.connect;
        await assert.rejects(
          () => modules.jobs.pulseRelay(actorGate, 0, 2, { notAfter: raceBDeadline }),
          (err: unknown) => (err as { code?: string }).code === 'UNLOCK_TIMEOUT',
        );
      } finally {
        store.pool.connect = origConnect;
        await cancelConn.end();
      }
      assert.equal(sawCancel, true, 'must cancel immediately after provisional COMMIT');
      const afterRaceB = must((await dk.listRelayHolds(store, GATE_A.phoneNumber))[0]);
      assert.equal(afterRaceB.releaseAt, null, 'release_at must stay NULL after undo race');
    },
    { configExtra: ALEXA_CFG },
  );
});

// ---------------------------------------------------------------------------
// 8. Reconciliation, external board open, and portal/staff error preservation
// ---------------------------------------------------------------------------

test(
  'reconcile failure when relay reads open returns 502; external board open reconciles (board)',
  withServer(async ({ store, app, dks }) => {
    const port = app.port();
    await seedResidentGate(store, 'alice', { pulseSeconds: 2 });
    await grantAccess(store, GATE_A.phoneNumber, 'alice', 'admin');
    const epId = deriveAlexaEndpointId(store.key, 'alice', GATE_A.phoneNumber, 0);
    const grant = await seedAlexaGrant(store, {
      username: 'alice',
      scopes: ['doorking:portal', 'doorking:physical'],
      relays: { [GATE_A.phoneNumber]: [0] },
    });

    // External board open: board reports '1' with NO relay_timers row
    dks.setRelayState('1000000000000000000');
    const ext = await rawReq(port, 'POST', `/api/alexa/endpoints/${epId}/unlock`, {
      bearer: grant.bearer,
      body: { directiveId: 'ext-1', correlationToken: 'c' },
    });
    assert.equal(ext.status, 200, ext.text);
    assert.equal(ext.json.alreadyOpen, true);
    const boardHold = must((await dk.listRelayHolds(store, GATE_A.phoneNumber))[0]);
    assert.equal(boardHold.setBy, RELAY_HOLD_SEEN_ON_BOARD);
    assert.equal(boardHold.releaseAt, null);
    const st = await rawReq(port, 'GET', `/api/alexa/endpoints/${epId}/state`, {
      bearer: grant.bearer,
    });
    assert.equal(st.status, 200);
    assert.equal(st.json.lockState, 'UNLOCKED');
    const lockRes = await rawReq(port, 'POST', `/api/alexa/endpoints/${epId}/lock`, {
      bearer: grant.bearer,
      body: {},
    });
    assert.equal(lockRes.status, 409);
    assert.equal(lockRes.json.code, 'RELAY_ACTIVE');

    // Failed reconcileRelayHolds when relay reads open -> 502, no pulse, never alreadyOpen/UNLOCKED
    await dk.clearRelayHold(store, GATE_A.phoneNumber, 0);
    const origQuery = store.db.query.bind(store.db);
    store.db.query = (async (sql: string, params?: unknown[]) => {
      if (/INSERT INTO relay_timers.*ON CONFLICT \(phone, relay\) DO NOTHING/is.test(sql)) {
        throw new Error('simulated reconcile failure');
      }
      return origQuery(sql, params);
    }) as typeof store.db.query;
    try {
      const recFail = await rawReq(port, 'POST', `/api/alexa/endpoints/${epId}/unlock`, {
        bearer: grant.bearer,
        body: { directiveId: 'rec-fail-1', correlationToken: 'c' },
      });
      assert.equal(recFail.status, 502, recFail.text);
      assert.equal(dks.setRelaysCalls.length, 0);
    } finally {
      store.db.query = origQuery;
    }
  }, ALEXA_CFG),
);

test('portal & staff preserve exact legacy 502 error shape when ONLY SetRelays fails', async () => {
  await withAlexaServer(
    async ({ store, call, soap }) => {
      await seedResidentGate(store, 'alice', { pulseSeconds: 2 });
      await grantAccess(store, GATE_A.phoneNumber, 'alice', 'admin');
      const login = await call('POST', '/api/session', { body: { user: 'alice', password: PW } });
      const aliceCookie = headerText(login.headers['set-cookie']).split(';')[0] ?? '';

      soap.relays30 = '0000000000000000000';
      soap.onSetRelays30 = () => ({ status: 500, body: 'boom' });

      const portalErr = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/buzz`, {
        cookie: aliceCookie,
        body: { relay: 0 },
      });
      assert.equal(portalErr.status, 502, portalErr.text);
      assert.deepEqual(portalErr.json, { error: 'SetRelays HTTP 500' });
      assert.equal(soap.s30SetCalls.length, 1, 'Portal request must make its own SetRelays call');
      await dk.clearRelayHold(store, GATE_A.phoneNumber, 0);

      const staffErr = await call('POST', `/api/gates/${GATE_A.phoneNumber}/relays/0/pulse`, {
        cookie: aliceCookie,
        body: { pulseSeconds: 2 },
      });
      assert.equal(staffErr.status, 502, staffErr.text);
      assert.deepEqual(staffErr.json, { error: 'SetRelays HTTP 500' });
      assert.equal(soap.s30SetCalls.length, 2, 'Staff request must make its own SetRelays call');

      assert.equal(soap.s30GetCalls >= 2, true, 'GetRelays must succeed on both requests');
    },
    { configExtra: ALEXA_CFG },
  );
});

// ---------------------------------------------------------------------------
// 9. AcceptGrant, uncertain write, restart fallback, 202 deferred, ChangeReport
// ---------------------------------------------------------------------------

test('AcceptGrant validation, unconfigured 503, LWA error 502, encrypted storage, proactivelyReported flip', async () => {
  await withAlexaServer(
    async ({ store, call }) => {
      await seedResidentGate(store, 'alice');
      const grant = await seedAlexaGrant(store, {
        username: 'alice',
        relays: { [GATE_A.phoneNumber]: [0] },
      });
      const res = await call('POST', '/api/alexa/accept-grant', {
        bearer: grant.bearer,
        body: { code: 'auth-code-1', region: 'na' },
      });
      assert.equal(res.status, 503, res.text);
      assert.equal(res.json.code, 'ALEXA_EVENTS_NOT_CONFIGURED');
    },
    { configExtra: ALEXA_CFG },
  );

  let lwaOk = true;
  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('api.amazon.com/auth/o2/token')) {
      if (!lwaOk) return jsonResponse(400, { error: 'invalid_grant' });
      return jsonResponse(200, {
        access_token: 'lwa-access-0000000001',
        refresh_token: 'lwa-refresh-0000000001',
        expires_in: 3600,
      });
    }
    return jsonResponse(202, {});
  };
  await withAlexaServer(
    async ({ store, call }) => {
      await seedResidentGate(store, 'alice');
      const grant = await seedAlexaGrant(store, {
        username: 'alice',
        relays: { [GATE_A.phoneNumber]: [0] },
      });

      for (const bad of [{ code: 'x' }, { code: 'x', region: 'ap' }, { region: 'na' }]) {
        const r = await call('POST', '/api/alexa/accept-grant', {
          bearer: grant.bearer,
          body: bad,
        });
        assert.equal(r.status, 400);
        assert.equal(r.json.code, 'INVALID_REQUEST');
      }

      lwaOk = false;
      const fail = await call('POST', '/api/alexa/accept-grant', {
        bearer: grant.bearer,
        body: { code: 'auth-code-bad', region: 'eu' },
      });
      assert.equal(fail.status, 502, fail.text);
      assert.equal(fail.json.code, 'LWA_EXCHANGE_FAILED');

      lwaOk = true;
      const ok = await call('POST', '/api/alexa/accept-grant', {
        bearer: grant.bearer,
        body: { code: 'auth-code-good', region: 'eu' },
      });
      assert.equal(ok.status, 200, ok.text);
      const rawRow = must(
        await dk.one<{
          lwa_access_token_enc: string;
          lwa_refresh_token_enc: string;
          region: string;
        }>(
          store,
          'SELECT lwa_access_token_enc, lwa_refresh_token_enc, region FROM alexa_event_grants WHERE grant_id = $1',
          [grant.grantId],
        ),
      );
      assert.equal(rawRow.region, 'eu');
      assert.equal(rawRow.lwa_access_token_enc.includes('lwa-access-0000000001'), false);
      assert.equal(rawRow.lwa_refresh_token_enc.includes('lwa-refresh-0000000001'), false);
      const dec = must(await dk.findLiveAlexaEventGrant(store, grant.grantId));
      assert.equal(dec.lwaAccessToken, 'lwa-access-0000000001');
      assert.equal(dec.lwaRefreshToken, 'lwa-refresh-0000000001');

      const disc = await call('GET', '/api/alexa/endpoints', { bearer: grant.bearer });
      assert.equal(disc.status, 200);
      const ep = must((disc.json.endpoints as Array<Record<string, unknown>>)[0]);
      assert.equal(ep.proactivelyReported, true);
    },
    { configExtra: ALEXA_EVENTS_CFG, alexaEventFetch: mockFetch },
  );
});

test('202 deferred unlock posts Alexa.Response (success) and Alexa.ErrorResponse (failure) to regional Event Gateway', async () => {
  const sentEvents: Array<{ url: string; body: Record<string, unknown> }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    sentEvents.push({
      url,
      body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        unknown
      >,
    });
    return jsonResponse(202, {});
  };

  await withAlexaServer(
    async ({ store, call, soap }) => {
      await seedResidentGate(store, 'alice', { pulseSeconds: 2 });
      const epId = deriveAlexaEndpointId(store.key, 'alice', GATE_A.phoneNumber, 0);
      const grant = await seedAlexaGrant(store, {
        username: 'alice',
        relays: { [GATE_A.phoneNumber]: [0] },
      });
      await dk.upsertAlexaEventGrant(store, {
        grantId: grant.grantId,
        region: 'eu',
        lwaAccessToken: 'lwa-tok-1',
        lwaRefreshToken: 'lwa-ref-1',
        lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });

      soap.onGetRelays30 = () => {
        const end = Date.now() + 180;
        while (Date.now() < end) {
          // force > syncCutoffMs (80ms)
        }
        return '0000000000000000000';
      };
      const defOk = await call('POST', `/api/alexa/endpoints/${epId}/unlock`, {
        bearer: grant.bearer,
        body: { directiveId: 'def-ok', correlationToken: 'corr-def-ok' },
      });
      assert.equal(defOk.status, 202, defOk.text);
      assert.equal(defOk.json.status, 'deferred');
      assert.equal(defOk.json.estimatedDeferralInSeconds, 15);
      await waitFor(() =>
        sentEvents.some(
          (e) =>
            (e.body.event as { header?: { name?: string } } | undefined)?.header?.name ===
            'Response',
        ),
      );
      const respEv = must(
        sentEvents.find(
          (e) =>
            (e.body.event as { header?: { name?: string } } | undefined)?.header?.name ===
            'Response',
        ),
      );
      assert.equal(respEv.url, dk.ALEXA_EVENT_ENDPOINTS.eu);
      const evHdr = (respEv.body.event as { header: Record<string, unknown> }).header;
      const evEp = (respEv.body.event as { endpoint: { scope: Record<string, unknown> } }).endpoint;
      assert.equal(evHdr.correlationToken, 'corr-def-ok');
      assert.deepEqual(evEp.scope, { type: 'BearerToken', token: 'lwa-tok-1' });

      // Use a second resident grant (bob) so alice's 30s cooldown does not block the failure deferral check.
      await seedUser(store, 'bob');
      await grantAccess(store, GATE_A.phoneNumber, 'bob', 'resident');
      await seedPortalOwner(store, GATE_A.phoneNumber, '102', 'bob');
      const bobGrant = await seedAlexaGrant(store, {
        username: 'bob',
        relays: { [GATE_A.phoneNumber]: [0] },
      });
      await dk.upsertAlexaEventGrant(store, {
        grantId: bobGrant.grantId,
        region: 'eu',
        lwaAccessToken: 'lwa-tok-2',
        lwaRefreshToken: 'lwa-ref-2',
        lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      const bobEpId = deriveAlexaEndpointId(store.key, 'bob', GATE_A.phoneNumber, 0);
      await new Promise((r) => setTimeout(r, 2300));
      await dk.clearRelayHold(store, GATE_A.phoneNumber, 0);
      soap.onSetRelays30 = () => ({ status: 500, body: 'boom' });
      const defFail = await call('POST', `/api/alexa/endpoints/${bobEpId}/unlock`, {
        bearer: bobGrant.bearer,
        body: { directiveId: 'def-fail', correlationToken: 'corr-def-fail' },
      });
      assert.equal(defFail.status, 202, defFail.text);
      await waitFor(() =>
        sentEvents.some(
          (e) =>
            (e.body.event as { header?: { name?: string } } | undefined)?.header?.name ===
            'ErrorResponse',
        ),
      );
      const errEv = must(
        sentEvents.find(
          (e) =>
            (e.body.event as { header?: { name?: string } } | undefined)?.header?.name ===
            'ErrorResponse',
        ),
      );
      const errHdr = (errEv.body.event as { header: Record<string, unknown> }).header;
      assert.equal(errHdr.correlationToken, 'corr-def-fail');
      assert.equal(errEv.url, dk.ALEXA_EVENT_ENDPOINTS.eu);
    },
    {
      configExtra: ALEXA_EVENTS_CFG,
      alexaEventFetch: mockFetch,
      alexaTiming: {
        syncCutoffMs: 80,
        deferredWriteDeadlineMs: 2500,
        eventRetryDelayMs: 5,
      },
    },
  );
});

test('proactive ChangeReport: uncertain write, causes (VOICE/APP/PERIODIC), failed release suppresses LOCKED, restart fallback, 401 refresh, 403 handling, invalid_grant', async () => {
  const events: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
  let gatewayMode: 'ok' | '401-then-ok' | 'skill-disabled' | 'skill-never-enabled' = 'ok';
  let refreshMode: 'ok' | 'invalid-grant' = 'ok';
  let gateway401Count = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('api.amazon.com/auth/o2/token')) {
      if (refreshMode === 'invalid-grant') {
        return jsonResponse(400, { error: 'invalid_grant' });
      }
      return jsonResponse(200, {
        access_token: 'lwa-refreshed-000001',
        refresh_token: 'lwa-refresh-000001',
        expires_in: 3600,
      });
    }
    const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '');
    events.push({
      url,
      auth,
      body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        unknown
      >,
    });
    if (gatewayMode === '401-then-ok' && gateway401Count === 0) {
      gateway401Count += 1;
      return jsonResponse(401, {
        header: { namespace: 'System', name: 'Exception' },
        payload: {
          code: 'INVALID_ACCESS_TOKEN_EXCEPTION',
          description: 'The access token is invalid.',
        },
      });
    }
    if (gatewayMode === 'skill-disabled') {
      return jsonResponse(403, {
        header: { namespace: 'System', name: 'Exception' },
        payload: {
          code: 'SKILL_DISABLED_EXCEPTION ',
          description: 'The skill is disabled.',
        },
      });
    }
    if (gatewayMode === 'skill-never-enabled') {
      return jsonResponse(403, {
        header: { namespace: 'System', name: 'Exception' },
        payload: {
          code: 'SKILL_NEVER_ENABLED_EXCEPTION',
          description: 'The skill was never enabled.',
        },
      });
    }
    return jsonResponse(202, {});
  };

  const changeProps = () =>
    events.map((e) => {
      const payload = (
        e.body.event as {
          payload?: {
            change?: { cause?: { type?: string }; properties?: Array<{ value?: string }> };
          };
        }
      ).payload;
      return {
        value: payload?.change?.properties?.[0]?.value,
        cause: payload?.change?.cause?.type,
        auth: e.auth,
      };
    });

  await withAlexaServer(
    async ({ store, modules, call, soap }) => {
      await seedResidentGate(store, 'alice', { pulseSeconds: 2 });
      const epId = deriveAlexaEndpointId(store.key, 'alice', GATE_A.phoneNumber, 0);
      const grant = await seedAlexaGrant(store, {
        username: 'alice',
        relays: { [GATE_A.phoneNumber]: [0] },
      });
      await dk.upsertAlexaEventGrant(store, {
        grantId: grant.grantId,
        region: 'na',
        lwaAccessToken: 'lwa-tok-main',
        lwaRefreshToken: 'lwa-ref-main',
        lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });

      // Uncertain write after dispatch -> UNLOCKED ChangeReport with VOICE_INTERACTION
      soap.onSetRelays30 = () => ({ status: 500, body: 'boom' });
      const uncertain = await call('POST', `/api/alexa/endpoints/${epId}/unlock`, {
        bearer: grant.bearer,
        body: { directiveId: 'unc-1', correlationToken: 'c' },
      });
      assert.equal(uncertain.status, 504);
      await modules.alexaNotifier.alexaEventsIdle();
      assert.ok(
        changeProps().some((c) => c.value === 'UNLOCKED' && c.cause === 'VOICE_INTERACTION'),
        `expected UNLOCKED VOICE_INTERACTION, got ${JSON.stringify(changeProps())}`,
      );

      // Successful auto-release after Alexa unlock -> LOCKED with VOICE_INTERACTION
      events.length = 0;
      soap.onSetRelays30 = null;
      await dk.recordRelayHold(store, GATE_A.phoneNumber, 0, new Date(Date.now() - 1000), 'alice');
      await modules.jobs.checkRelayTimers();
      await modules.alexaNotifier.alexaEventsIdle();
      assert.ok(
        changeProps().some((c) => c.value === 'LOCKED' && c.cause === 'VOICE_INTERACTION'),
        `expected LOCKED VOICE_INTERACTION, got ${JSON.stringify(changeProps())}`,
      );

      // Failed auto-release keeping row in relay_timers -> NEVER reports LOCKED
      events.length = 0;
      soap.onSetRelays30 = () => ({ status: 500, body: 'boom' });
      await dk.recordRelayHold(store, GATE_A.phoneNumber, 0, new Date(Date.now() - 1000), 'alice');
      modules.alexaNotifier.notifyRelayState(
        { phoneNumber: GATE_A.phoneNumber },
        { relays: [0], cause: 'VOICE_INTERACTION' },
      );
      await modules.alexaNotifier.alexaEventsIdle();
      events.length = 0;
      await modules.jobs.checkRelayTimers();
      await modules.alexaNotifier.alexaEventsIdle();
      assert.equal(
        changeProps().some((c) => c.value === 'LOCKED'),
        false,
        'failed release must NOT report LOCKED',
      );
      soap.onSetRelays30 = null;
      await dk.clearRelayHold(store, GATE_A.phoneNumber, 0);
      modules.alexaNotifier.notifyRelayState(
        { phoneNumber: GATE_A.phoneNumber },
        { relays: [0], cause: 'APP_INTERACTION' },
      );
      await modules.alexaNotifier.alexaEventsIdle();

      // Real Portal buzz -> UNLOCKED ChangeReport with APP_INTERACTION
      await seedUser(store, 'bob');
      await grantAccess(store, GATE_A.phoneNumber, 'bob', 'admin');
      await seedPortalOwner(store, GATE_A.phoneNumber, '102', 'bob');
      const bobLogin = await call('POST', '/api/session', {
        body: { user: 'bob', password: PW },
      });
      const bobCookie = headerText(bobLogin.headers['set-cookie']).split(';')[0] ?? '';
      events.length = 0;
      const portalRes = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/buzz`, {
        cookie: bobCookie,
        body: { relay: 0 },
      });
      assert.equal(portalRes.status, 200, portalRes.text);
      await modules.alexaNotifier.alexaEventsIdle();
      assert.ok(
        changeProps().some((c) => c.value === 'UNLOCKED' && c.cause === 'APP_INTERACTION'),
        `expected Portal UNLOCKED APP_INTERACTION, got ${JSON.stringify(changeProps())}`,
      );
      await new Promise((r) => setTimeout(r, 2300));
      await modules.alexaNotifier.alexaEventsIdle();

      // Real Staff relay hold -> UNLOCKED ChangeReport with APP_INTERACTION, then release -> LOCKED
      events.length = 0;
      const staffHold = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, {
        cookie: bobCookie,
        body: { '0': true },
      });
      assert.equal(staffHold.status, 200, staffHold.text);
      await modules.alexaNotifier.alexaEventsIdle();
      assert.ok(
        changeProps().some((c) => c.value === 'UNLOCKED' && c.cause === 'APP_INTERACTION'),
        `expected Staff UNLOCKED APP_INTERACTION, got ${JSON.stringify(changeProps())}`,
      );
      events.length = 0;
      const staffRelease = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, {
        cookie: bobCookie,
        body: { '0': false },
      });
      assert.equal(staffRelease.status, 200, staffRelease.text);
      await modules.alexaNotifier.alexaEventsIdle();
      assert.ok(
        changeProps().some((c) => c.value === 'LOCKED' && c.cause === 'APP_INTERACTION'),
        `expected Staff release LOCKED APP_INTERACTION, got ${JSON.stringify(changeProps())}`,
      );

      // Real reconcileRelayHolds inside pulseRelay -> UNLOCKED ChangeReport with PERIODIC_POLL
      events.length = 0;
      soap.relays30 = '1000000000000000000';
      const recRes = await modules.jobs.pulseRelay(
        modules.context.asGate(must(await dk.getGate(store, GATE_A.phoneNumber)), 'admin', 'bob'),
        0,
        2,
      );
      assert.equal(recRes.alreadyOpen, true);
      await modules.alexaNotifier.alexaEventsIdle();
      assert.ok(
        changeProps().some((c) => c.value === 'UNLOCKED' && c.cause === 'PERIODIC_POLL'),
        `expected real reconcile UNLOCKED PERIODIC_POLL, got ${JSON.stringify(changeProps())}`,
      );

      // Real restart auto-release: fresh createModules instance (empty openerCause map) runs
      // checkRelayTimers() on an existing past-due timed hold row -> LOCKED with APP_INTERACTION fallback.
      events.length = 0;
      const freshModules = createModules(
        {
          config: modules.context.config,
          store,
          cameras: dk.createCameraRunner({}),
          mailer: null,
          alexaEventFetch: mockFetch,
          alexaTiming: { eventRetryDelayMs: 5 },
        },
        () => 0,
      );
      await dk.recordRelayHold(store, GATE_A.phoneNumber, 0, new Date(Date.now() - 1000), 'alice');
      await freshModules.jobs.checkRelayTimers();
      await waitForAppIdle(freshModules);
      assert.ok(
        changeProps().some((c) => c.value === 'LOCKED' && c.cause === 'APP_INTERACTION'),
        `expected restart auto-release LOCKED APP_INTERACTION, got ${JSON.stringify(changeProps())}`,
      );

      // Direct sendAlexaEvent edge cases: 401 refresh + retry once
      gatewayMode = '401-then-ok';
      gateway401Count = 0;
      const r401 = await dk.sendAlexaEvent(
        store,
        modules.context.config,
        grant.grantId,
        (tok) =>
          dk.buildAlexaChangeReportEvent({
            endpointId: epId,
            lwaAccessToken: tok,
            lockState: 'LOCKED',
            cause: 'APP_INTERACTION',
            sampledAt: new Date().toISOString(),
          }),
        { fetchImpl: mockFetch, retryDelayMs: 5 },
      );
      assert.equal(r401.ok, true);
      assert.equal(gateway401Count, 1);

      // 403 SKILL_NEVER_ENABLED_EXCEPTION -> logs warning without deleting grant
      gatewayMode = 'skill-never-enabled';
      const warnings: string[] = [];
      const rNever = await dk.sendAlexaEvent(
        store,
        modules.context.config,
        grant.grantId,
        (tok) =>
          dk.buildAlexaChangeReportEvent({
            endpointId: epId,
            lwaAccessToken: tok,
            lockState: 'LOCKED',
            cause: 'APP_INTERACTION',
            sampledAt: new Date().toISOString(),
          }),
        { fetchImpl: mockFetch, retryDelayMs: 5, log: (m) => warnings.push(m) },
      );
      assert.equal(rNever.ok, false);
      assert.equal(rNever.status, 403);
      assert.ok(warnings.some((w) => w.includes('SKILL_NEVER_ENABLED_EXCEPTION')));
      assert.ok(await dk.findLiveAlexaEventGrant(store, grant.grantId));

      // LWA refresh invalid_grant -> deletes ONLY alexa_event_grants (oauth_grants stays!)
      refreshMode = 'invalid-grant';
      const prevEvGrant = must(await dk.findLiveAlexaEventGrant(store, grant.grantId));
      await dk.upsertAlexaEventGrant(store, {
        grantId: prevEvGrant.grantId,
        region: prevEvGrant.region,
        lwaAccessToken: prevEvGrant.lwaAccessToken,
        lwaRefreshToken: prevEvGrant.lwaRefreshToken,
        lwaExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      });
      const rInv = await dk.sendAlexaEvent(
        store,
        modules.context.config,
        grant.grantId,
        (tok) =>
          dk.buildAlexaChangeReportEvent({
            endpointId: epId,
            lwaAccessToken: tok,
            lockState: 'LOCKED',
            cause: 'APP_INTERACTION',
            sampledAt: new Date().toISOString(),
          }),
        { fetchImpl: mockFetch, retryDelayMs: 5 },
      );
      assert.equal(rInv.invalidGrant, true);
      assert.equal(await dk.findLiveAlexaEventGrant(store, grant.grantId), null);
      assert.ok(await dk.one(store, 'SELECT 1 FROM oauth_grants WHERE id = $1', [grant.grantId]));

      // 403 SKILL_DISABLED_EXCEPTION deletes ONLY that oauth_grants row (second link intact!)
      refreshMode = 'ok';
      gatewayMode = 'skill-disabled';
      const secondGrant = await seedAlexaGrant(store, {
        username: 'alice',
        relays: { [GATE_A.phoneNumber]: [0] },
      });
      await dk.upsertAlexaEventGrant(store, {
        grantId: grant.grantId,
        region: 'na',
        lwaAccessToken: 'lwa-tok-del',
        lwaRefreshToken: 'lwa-ref-del',
        lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      const rDis = await dk.sendAlexaEvent(
        store,
        modules.context.config,
        grant.grantId,
        (tok) =>
          dk.buildAlexaChangeReportEvent({
            endpointId: epId,
            lwaAccessToken: tok,
            lockState: 'LOCKED',
            cause: 'APP_INTERACTION',
            sampledAt: new Date().toISOString(),
          }),
        { fetchImpl: mockFetch, retryDelayMs: 5 },
      );
      assert.equal(rDis.unlinked, true);
      assert.equal(
        await dk.one(store, 'SELECT 1 FROM oauth_grants WHERE id = $1', [grant.grantId]),
        undefined,
      );
      assert.ok(
        await dk.one(store, 'SELECT 1 FROM oauth_grants WHERE id = $1', [secondGrant.grantId]),
      );
    },
    {
      configExtra: ALEXA_EVENTS_CFG,
      alexaEventFetch: mockFetch,
      alexaTiming: { eventRetryDelayMs: 5 },
    },
  );
});

// ---------------------------------------------------------------------------
// 10. W2-02 real owned unit, Gateway retries, notifier ordering/races & remaining Fix #11 paths
// ---------------------------------------------------------------------------

test('W2-02: orphan-only portal mapping excluded; stale-first/valid-second resolves and attributes portal_events to live unit', async () => {
  const sentEvents: Array<Record<string, unknown>> = [];
  const mockFetch: typeof fetch = async (_input, init) => {
    sentEvents.push(
      JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>,
    );
    return jsonResponse(202, {});
  };

  await withAlexaServer(
    async ({ store, modules, call }) => {
      await seedUser(store, 'owner');
      await seedUser(store, 'orphan');
      await seedUser(store, 'stale');
      await dk.registerGate(store, GATE_A, 'owner');
      await pullInto(store);
      await dk.ensureCache(store, GATE_A.phoneNumber);
      await dk.setPrefs(store, GATE_A.phoneNumber, {
        gateConfig: { siteName: `Oakwood ${GATE_A.phoneNumber}` },
        relayLabels: { '0': 'Main Gate' },
        residentPortal: {
          enabled: true,
          buzzEnabled: true,
          buzzRelays: [0],
          requirePasskeyForBuzz: false,
          allowSocialLogin: true,
          pulseSeconds: 2,
        },
      });

      // Orphan-only resident: resident_portal enabled for code '999' with NO matching gate_residents row.
      await grantAccess(store, GATE_A.phoneNumber, 'orphan', 'resident');
      await seedPortalOwner(store, GATE_A.phoneNumber, '999', 'orphan');
      const orphanEp = deriveAlexaEndpointId(store.key, 'orphan', GATE_A.phoneNumber, 0);
      const orphanGrant = await seedAlexaGrant(store, {
        username: 'orphan',
        relays: { [GATE_A.phoneNumber]: [0] },
      });
      await dk.upsertAlexaEventGrant(store, {
        grantId: orphanGrant.grantId,
        region: 'na',
        lwaAccessToken: 'lwa-orphan-tok',
        lwaRefreshToken: 'lwa-orphan-ref',
        lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });

      const orphanDisc = await call('GET', '/api/alexa/endpoints', { bearer: orphanGrant.bearer });
      assert.equal(orphanDisc.status, 200);
      assert.deepEqual(orphanDisc.json.endpoints, []);
      const orphanState = await call('GET', `/api/alexa/endpoints/${orphanEp}/state`, {
        bearer: orphanGrant.bearer,
      });
      assert.equal(orphanState.status, 404);
      const orphanUnlock = await call('POST', `/api/alexa/endpoints/${orphanEp}/unlock`, {
        bearer: orphanGrant.bearer,
        body: { directiveId: 'orphan-1', correlationToken: 'c-orphan' },
      });
      assert.equal(orphanUnlock.status, 403);
      assert.equal(orphanUnlock.json.code, 'RELAY_NOT_GRANTED');

      // Stale-first / valid-second resident: '100' orphaned (< '101'), '101' live in gate_residents.
      await grantAccess(store, GATE_A.phoneNumber, 'stale', 'resident');
      await seedPortalOwner(store, GATE_A.phoneNumber, '100', 'stale');
      await seedPortalOwner(store, GATE_A.phoneNumber, '101', 'stale');
      assert.deepEqual(
        await dk.ownedPortalUnits(store, GATE_A.phoneNumber, 'stale'),
        ['100', '101'],
        'stale orphaned unit 100 must sort before live unit 101',
      );
      const staleEp = deriveAlexaEndpointId(store.key, 'stale', GATE_A.phoneNumber, 0);
      const staleGrant = await seedAlexaGrant(store, {
        username: 'stale',
        relays: { [GATE_A.phoneNumber]: [0] },
      });
      await dk.upsertAlexaEventGrant(store, {
        grantId: staleGrant.grantId,
        region: 'na',
        lwaAccessToken: 'lwa-stale-tok',
        lwaRefreshToken: 'lwa-stale-ref',
        lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });

      const staleDisc = await call('GET', '/api/alexa/endpoints', { bearer: staleGrant.bearer });
      assert.equal(staleDisc.status, 200);
      assert.equal((staleDisc.json.endpoints as unknown[]).length, 1);
      const staleState = await call('GET', `/api/alexa/endpoints/${staleEp}/state`, {
        bearer: staleGrant.bearer,
      });
      assert.equal(staleState.status, 200);

      const staleUnlock = await call('POST', `/api/alexa/endpoints/${staleEp}/unlock`, {
        bearer: staleGrant.bearer,
        body: { directiveId: 'stale-1', correlationToken: 'c-stale' },
      });
      assert.equal(staleUnlock.status, 200, staleUnlock.text);
      await modules.alexaNotifier.alexaEventsIdle();

      const portalEv = must(
        await dk.one<{ directory_code: string }>(
          store,
          'SELECT directory_code FROM portal_events WHERE phone = $1 AND username = $2 ORDER BY ts DESC LIMIT 1',
          [GATE_A.phoneNumber, 'stale'],
        ),
      );
      assert.equal(portalEv.directory_code, '101');

      const deliveredTokens = sentEvents.map(
        (e) =>
          (e.event as { endpoint?: { scope?: { token?: string } } } | undefined)?.endpoint?.scope
            ?.token,
      );
      assert.equal(deliveredTokens.includes('lwa-orphan-tok'), false);
      assert.equal(deliveredTokens.includes('lwa-stale-tok'), true);
      await new Promise((r) => setTimeout(r, 2300));
    },
    {
      configExtra: ALEXA_EVENTS_CFG,
      alexaEventFetch: mockFetch,
      alexaTiming: { eventRetryDelayMs: 5 },
    },
  );
});

test('Gateway delivery: retries 429/5xx/AbortError, recovers from LWA 5xx after 202 deferred, and sends LOCKED after failed UNLOCKED', async () => {
  await withAlexaServer(
    async ({ store, modules }) => {
      await seedResidentGate(store, 'alice', { pulseSeconds: 2 });
      const epId = deriveAlexaEndpointId(store.key, 'alice', GATE_A.phoneNumber, 0);
      const grant = await seedAlexaGrant(store, {
        username: 'alice',
        relays: { [GATE_A.phoneNumber]: [0] },
      });
      await dk.upsertAlexaEventGrant(store, {
        grantId: grant.grantId,
        region: 'na',
        lwaAccessToken: 'lwa-retry-tok',
        lwaRefreshToken: 'lwa-retry-ref',
        lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });

      const makeEvent = (tok: string) =>
        dk.buildAlexaChangeReportEvent({
          endpointId: epId,
          lwaAccessToken: tok,
          lockState: 'UNLOCKED',
          cause: 'APP_INTERACTION',
          sampledAt: new Date().toISOString(),
        });

      // (a) 429, 503, and AbortError each succeed on retry within the 3-attempt budget.
      for (const failure of ['429', '503', 'abort'] as const) {
        let attempts = 0;
        const retryFetch: typeof fetch = async () => {
          attempts += 1;
          if (attempts < 3) {
            if (failure === '429') return jsonResponse(429, { message: 'slow down' });
            if (failure === '503') return jsonResponse(503, { message: 'unavailable' });
            const abortErr = new Error('aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          return jsonResponse(202, {});
        };
        const res = await dk.sendAlexaEvent(
          store,
          modules.context.config,
          grant.grantId,
          makeEvent,
          {
            fetchImpl: retryFetch,
            retryDelayMs: 1,
          },
        );
        assert.equal(res.ok, true, `${failure} should succeed on attempt 3`);
        assert.equal(attempts, 3, `${failure} must use 3 attempts`);
      }

      // (a2) Terminal LWA 4xx (invalid_client) stops after 1 attempt and keeps the event grant row.
      await dk.upsertAlexaEventGrant(store, {
        grantId: grant.grantId,
        region: 'na',
        lwaAccessToken: 'lwa-expired-client-tok',
        lwaRefreshToken: 'lwa-retry-ref',
        lwaExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      });
      let invalidClientCalls = 0;
      const invalidClientRes = await dk.sendAlexaEvent(
        store,
        modules.context.config,
        grant.grantId,
        makeEvent,
        {
          fetchImpl: async () => {
            invalidClientCalls += 1;
            return jsonResponse(400, { error: 'invalid_client' });
          },
          retryDelayMs: 1,
        },
      );
      assert.equal(invalidClientRes.ok, false);
      assert.equal(invalidClientCalls, 1, 'invalid_client must not be retried');
      assert.ok(
        await dk.findLiveAlexaEventGrant(store, grant.grantId),
        'invalid_client must keep the alexa_event_grants row',
      );
      // Restore fresh expiry for subsequent sub-checks.
      await dk.upsertAlexaEventGrant(store, {
        grantId: grant.grantId,
        region: 'na',
        lwaAccessToken: 'lwa-retry-tok',
        lwaRefreshToken: 'lwa-retry-ref',
        lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });

      // (b) Baseline LOCKED -> failed UNLOCKED (3x 503 -> UNKNOWN) -> release -> second LOCKED IS sent!
      let failUnlock = false;
      let failedUnlockAttempts = 0;
      const notifierEvents: Array<{ value?: string; cause?: string }> = [];
      const recFetch: typeof fetch = async (_input, init) => {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
          event?: {
            payload?: {
              change?: { cause?: { type?: string }; properties?: Array<{ value?: string }> };
            };
          };
        };
        const value = body.event?.payload?.change?.properties?.[0]?.value;
        const cause = body.event?.payload?.change?.cause?.type;
        if (failUnlock) {
          failedUnlockAttempts += 1;
          return jsonResponse(503, { message: 'down' });
        }
        notifierEvents.push({ value, cause });
        return jsonResponse(202, {});
      };
      const localMods = createModules(
        {
          config: modules.context.config,
          store,
          cameras: dk.createCameraRunner({}),
          mailer: null,
          alexaEventFetch: recFetch,
          alexaTiming: { eventRetryDelayMs: 1 },
        },
        () => 0,
      );
      // 1. Baseline LOCKED delivered first so lastReportedState holds LOCKED.
      localMods.alexaNotifier.notifyRelayState(
        { phoneNumber: GATE_A.phoneNumber },
        { relays: [0], cause: 'APP_INTERACTION' },
      );
      await localMods.alexaNotifier.alexaEventsIdle();
      assert.equal(
        notifierEvents.filter((e) => e.value === 'LOCKED').length,
        1,
        'baseline LOCKED must be delivered before failed UNLOCKED',
      );
      // 2. Fail UNLOCKED across all 3 attempts.
      failUnlock = true;
      await dk.recordRelayHold(store, GATE_A.phoneNumber, 0, null, 'alice');
      localMods.alexaNotifier.notifyRelayState(
        { phoneNumber: GATE_A.phoneNumber },
        { relays: [0], cause: 'APP_INTERACTION' },
      );
      await localMods.alexaNotifier.alexaEventsIdle();
      assert.equal(failedUnlockAttempts, 3, 'UNLOCKED must fail across strictly 3 attempts');
      // 3. Release and assert a SECOND LOCKED ChangeReport is delivered.
      failUnlock = false;
      await dk.clearRelayHold(store, GATE_A.phoneNumber, 0);
      localMods.alexaNotifier.notifyRelayState(
        { phoneNumber: GATE_A.phoneNumber },
        { relays: [0], cause: 'APP_INTERACTION' },
      );
      await waitForAppIdle(localMods);
      assert.equal(
        notifierEvents.filter((e) => e.value === 'LOCKED' && e.cause === 'APP_INTERACTION').length,
        2,
        `second LOCKED must be delivered after failed UNLOCKED, got ${JSON.stringify(notifierEvents)}`,
      );

      // (b2) Baseline LOCKED -> UNLOCKED POST timeout + retry grant lookup throws (sendAlexaEvent
      // rejects) -> release -> next LOCKED ChangeReport IS still delivered!
      let throwOnRetryGrant = false;
      let timeoutUnlock = false;
      let unlockPostAttempts = 0;
      let retryGrantErrorThrown = false;
      const origQuery = store.db.query.bind(store.db);
      store.db.query = (async (sql: string, params?: unknown[]) => {
        if (
          throwOnRetryGrant &&
          unlockPostAttempts >= 1 &&
          /WHERE g\.grant_id = \$1 AND og\.expires_at > now\(\)/i.test(sql)
        ) {
          retryGrantErrorThrown = true;
          throw new Error('simulated DB failure on retry');
        }
        return origQuery(sql, params);
      }) as typeof store.db.query;
      const rejectEvents: Array<{ value?: string; cause?: string }> = [];
      const rejectMods = createModules(
        {
          config: modules.context.config,
          store,
          cameras: dk.createCameraRunner({}),
          mailer: null,
          alexaEventFetch: async (_input, init) => {
            if (timeoutUnlock) {
              unlockPostAttempts += 1;
              const abortErr = new Error('timed out');
              abortErr.name = 'AbortError';
              throw abortErr;
            }
            const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
              event?: {
                payload?: {
                  change?: { cause?: { type?: string }; properties?: Array<{ value?: string }> };
                };
              };
            };
            rejectEvents.push({
              value: body.event?.payload?.change?.properties?.[0]?.value,
              cause: body.event?.payload?.change?.cause?.type,
            });
            return jsonResponse(202, {});
          },
          alexaTiming: { eventRetryDelayMs: 1 },
        },
        () => 0,
      );
      try {
        // 1. Baseline LOCKED.
        rejectMods.alexaNotifier.notifyRelayState(
          { phoneNumber: GATE_A.phoneNumber },
          { relays: [0], cause: 'APP_INTERACTION' },
        );
        await rejectMods.alexaNotifier.alexaEventsIdle();
        assert.equal(rejectEvents.filter((e) => e.value === 'LOCKED').length, 1);
        // 2. Time out UNLOCKED POST and throw on retry's live-grant DB lookup.
        timeoutUnlock = true;
        throwOnRetryGrant = true;
        await dk.recordRelayHold(store, GATE_A.phoneNumber, 0, null, 'alice');
        rejectMods.alexaNotifier.notifyRelayState(
          { phoneNumber: GATE_A.phoneNumber },
          { relays: [0], cause: 'APP_INTERACTION' },
        );
        await rejectMods.alexaNotifier.alexaEventsIdle();
        assert.equal(unlockPostAttempts, 1, 'UNLOCKED POST must time out before retry throws');
        assert.equal(retryGrantErrorThrown, true, 'retry live-grant DB lookup must throw');
      } finally {
        store.db.query = origQuery;
        timeoutUnlock = false;
        throwOnRetryGrant = false;
      }
      // 3. Release -> next LOCKED must be delivered!
      await dk.clearRelayHold(store, GATE_A.phoneNumber, 0);
      rejectMods.alexaNotifier.notifyRelayState(
        { phoneNumber: GATE_A.phoneNumber },
        { relays: [0], cause: 'APP_INTERACTION' },
      );
      await waitForAppIdle(rejectMods);
      assert.equal(
        rejectEvents.filter((e) => e.value === 'LOCKED' && e.cause === 'APP_INTERACTION').length,
        2,
        `LOCKED must not be suppressed after rejected sendAlexaEvent, got ${JSON.stringify(rejectEvents)}`,
      );

      // (c) LWA 5xx then success after a 202 deferred unlock -> async Alexa.Response still delivered!
      let lwaAttempts = 0;
      let deferredDelivered = false;
      const defFetch: typeof fetch = async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('api.amazon.com/auth/o2/token')) {
          lwaAttempts += 1;
          if (lwaAttempts === 1) return jsonResponse(503, { error: 'server_error' });
          return jsonResponse(200, {
            access_token: 'lwa-def-fresh-tok',
            refresh_token: 'lwa-def-fresh-ref',
            expires_in: 3600,
          });
        }
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
          event?: { header?: { name?: string; correlationToken?: string } };
        };
        if (
          body.event?.header?.name === 'Response' &&
          body.event.header.correlationToken === 'corr-lwa-5xx'
        ) {
          deferredDelivered = true;
        }
        return jsonResponse(202, {});
      };
      await withAlexaServer(
        async (sub) => {
          await seedResidentGate(sub.store, 'alice', { pulseSeconds: 2 });
          const subEp = deriveAlexaEndpointId(sub.store.key, 'alice', GATE_A.phoneNumber, 0);
          const subGrant = await seedAlexaGrant(sub.store, {
            username: 'alice',
            relays: { [GATE_A.phoneNumber]: [0] },
          });
          await dk.upsertAlexaEventGrant(sub.store, {
            grantId: subGrant.grantId,
            region: 'na',
            lwaAccessToken: 'lwa-expired-tok',
            lwaRefreshToken: 'lwa-sub-ref',
            lwaExpiresAt: new Date(Date.now() - 60_000).toISOString(),
          });
          // Board relay already open + matching persisted hold -> no ChangeReport emitted, isolating
          // both LWA token calls strictly to the deferred Alexa.Response retry.
          await dk.recordRelayHold(sub.store, GATE_A.phoneNumber, 0, null, 'alice');
          sub.soap.onGetRelays30 = () => {
            const end = Date.now() + 180;
            while (Date.now() < end) {
              // force 202 deferred
            }
            return '1000000000000000000';
          };
          const defRes = await sub.call('POST', `/api/alexa/endpoints/${subEp}/unlock`, {
            bearer: subGrant.bearer,
            body: { directiveId: 'def-lwa-5xx', correlationToken: 'corr-lwa-5xx' },
          });
          assert.equal(defRes.status, 202, defRes.text);
          await waitFor(() => deferredDelivered);
          assert.equal(lwaAttempts, 2);
          await dk.clearRelayHold(sub.store, GATE_A.phoneNumber, 0);
        },
        {
          configExtra: ALEXA_EVENTS_CFG,
          alexaEventFetch: defFetch,
          alexaTiming: {
            syncCutoffMs: 80,
            deferredWriteDeadlineMs: 2500,
            eventRetryDelayMs: 5,
          },
        },
      );
    },
    { configExtra: ALEXA_EVENTS_CFG, alexaTiming: { eventRetryDelayMs: 1 } },
  );
});

test('notifier ordering, revocation during block & backoff, and LWA refresh generation races', async () => {
  await withAlexaServer(
    async ({ store, modules }) => {
      await seedResidentGate(store, 'alice', { pulseSeconds: 2 });
      await seedUser(store, 'bob');
      await grantAccess(store, GATE_A.phoneNumber, 'bob', 'resident');
      await seedPortalOwner(store, GATE_A.phoneNumber, '102', 'bob');

      const grantA = await seedAlexaGrant(store, {
        username: 'alice',
        relays: { [GATE_A.phoneNumber]: [0] },
      });
      const grantB = await seedAlexaGrant(store, {
        username: 'bob',
        relays: { [GATE_A.phoneNumber]: [0] },
      });
      await dk.upsertAlexaEventGrant(store, {
        grantId: grantA.grantId,
        region: 'na',
        lwaAccessToken: 'lwa-tok-a',
        lwaRefreshToken: 'lwa-ref-a',
        lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      await dk.upsertAlexaEventGrant(store, {
        grantId: grantB.grantId,
        region: 'na',
        lwaAccessToken: 'lwa-tok-b',
        lwaRefreshToken: 'lwa-ref-b',
        lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });

      // (a) Block a baseline LOCKED send, then open AND release while blocked -> LOCKED->UNLOCKED->LOCKED
      // all captured with distinct ordered sampledAt timestamps before unblocking HTTP.
      await dk.deleteAlexaGrantById(store, grantB.grantId);
      const firstBlocked = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      let firstHit = false;
      const delivered: Array<{ token: string; value?: string; sampledAt?: string }> = [];
      const raceFetch: typeof fetch = async (_input, init) => {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
          event?: {
            endpoint?: { scope?: { token?: string } };
            payload?: {
              change?: { properties?: Array<{ value?: string; timeOfSample?: string }> };
            };
          };
        };
        const token = body.event?.endpoint?.scope?.token ?? '';
        const prop = body.event?.payload?.change?.properties?.[0];
        if (!firstHit && token === 'lwa-tok-a') {
          firstHit = true;
          firstBlocked.resolve();
          await releaseFirst.promise;
        }
        delivered.push({ token, value: prop?.value, sampledAt: prop?.timeOfSample });
        return jsonResponse(202, {});
      };
      const mods = createModules(
        {
          config: modules.context.config,
          store,
          cameras: dk.createCameraRunner({}),
          mailer: null,
          alexaEventFetch: raceFetch,
          alexaTiming: { eventRetryDelayMs: 1 },
        },
        () => 0,
      );

      // Block on a baseline LOCKED send first so both UNLOCKED and LOCKED must capture while HTTP is blocked.
      let holdReads = 0;
      const openCaptured = Promise.withResolvers<void>();
      const closeCaptured = Promise.withResolvers<void>();
      const origQuery = store.db.query.bind(store.db);
      store.db.query = (async (sql: string, params?: unknown[]) => {
        const res: unknown = await origQuery(sql, params);
        if (/FROM relay_timers WHERE phone = \$1 ORDER BY relay/i.test(sql)) {
          holdReads += 1;
          if (holdReads === 2) openCaptured.resolve();
          if (holdReads === 3) closeCaptured.resolve();
        }
        return res;
      }) as typeof store.db.query;
      let beforeUnblockMs: number;
      try {
        mods.alexaNotifier.notifyRelayState(
          { phoneNumber: GATE_A.phoneNumber },
          { relays: [0], cause: 'APP_INTERACTION' },
        );
        await firstBlocked.promise;

        await new Promise((r) => setTimeout(r, 15));
        await dk.recordRelayHold(store, GATE_A.phoneNumber, 0, null, 'alice');
        mods.alexaNotifier.notifyRelayState(
          { phoneNumber: GATE_A.phoneNumber },
          { relays: [0], cause: 'APP_INTERACTION' },
        );
        await openCaptured.promise;

        await new Promise((r) => setTimeout(r, 15));
        await dk.clearRelayHold(store, GATE_A.phoneNumber, 0);
        mods.alexaNotifier.notifyRelayState(
          { phoneNumber: GATE_A.phoneNumber },
          { relays: [0], cause: 'APP_INTERACTION' },
        );
        await closeCaptured.promise;

        await new Promise((r) => setTimeout(r, 5));
        beforeUnblockMs = Date.now();
        await new Promise((r) => setTimeout(r, 15));
        releaseFirst.resolve();
        await waitForAppIdle(mods);
      } finally {
        store.db.query = origQuery;
      }

      const aEvents = delivered.filter((e) => e.token === 'lwa-tok-a');
      assert.deepEqual(
        aEvents.map((e) => e.value),
        ['LOCKED', 'UNLOCKED', 'LOCKED'],
        `expected LOCKED->UNLOCKED->LOCKED, got ${JSON.stringify(aEvents)}`,
      );
      const t0 = Date.parse(must(aEvents[0]?.sampledAt));
      const t1 = Date.parse(must(aEvents[1]?.sampledAt));
      const t2 = Date.parse(must(aEvents[2]?.sampledAt));
      assert.equal(t0 < t1, true, 'UNLOCKED sampledAt must be after baseline LOCKED');
      assert.equal(t1 < t2, true, 'second LOCKED sampledAt must be after UNLOCKED');
      assert.equal(t1 < beforeUnblockMs, true, 'UNLOCKED must be captured before unblocking HTTP');
      assert.equal(
        t2 < beforeUnblockMs,
        true,
        'second LOCKED must be captured before unblocking HTTP',
      );

      // (a2) Fill all 8 bounded delivery slots with blocked sends so a later grant stays queued,
      // then revoke the queued grant before slots free -> revoked grant receives ZERO events.
      const slotBlockers: SeededAlexaGrant[] = [];
      for (let i = 0; i < 8; i += 1) {
        const g = await seedAlexaGrant(store, {
          username: 'alice',
          grantId: `000000000000000${i}`,
          relays: { [GATE_A.phoneNumber]: [0] },
        });
        slotBlockers.push(g);
        await dk.upsertAlexaEventGrant(store, {
          grantId: g.grantId,
          region: 'na',
          lwaAccessToken: `lwa-slot-${i}`,
          lwaRefreshToken: `lwa-slot-ref-${i}`,
          lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      const queuedGrant = await seedAlexaGrant(store, {
        username: 'bob',
        grantId: 'ffffffffffffffff',
        relays: { [GATE_A.phoneNumber]: [0] },
      });
      await dk.upsertAlexaEventGrant(store, {
        grantId: queuedGrant.grantId,
        region: 'na',
        lwaAccessToken: 'lwa-queued-revoked',
        lwaRefreshToken: 'lwa-queued-revoked-ref',
        lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      await dk.deleteAlexaGrantById(store, grantA.grantId);
      const slotsFull = Promise.withResolvers<void>();
      const releaseSlots = Promise.withResolvers<void>();
      let blockedCount = 0;
      const queuedDelivered: string[] = [];
      const slotFetch: typeof fetch = async (_input, init) => {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
          event?: { endpoint?: { scope?: { token?: string } } };
        };
        const token = body.event?.endpoint?.scope?.token ?? '';
        if (token.startsWith('lwa-slot-')) {
          blockedCount += 1;
          if (blockedCount === 8) slotsFull.resolve();
          await releaseSlots.promise;
        }
        queuedDelivered.push(token);
        return jsonResponse(202, {});
      };
      const slotMods = createModules(
        {
          config: modules.context.config,
          store,
          cameras: dk.createCameraRunner({}),
          mailer: null,
          alexaEventFetch: slotFetch,
          alexaTiming: { eventRetryDelayMs: 1 },
        },
        () => 0,
      );
      await dk.recordRelayHold(store, GATE_A.phoneNumber, 0, null, 'alice');
      slotMods.alexaNotifier.notifyRelayState(
        { phoneNumber: GATE_A.phoneNumber },
        { relays: [0], cause: 'APP_INTERACTION' },
      );
      await slotsFull.promise;
      await dk.deleteAlexaGrantById(store, queuedGrant.grantId);
      releaseSlots.resolve();
      await waitForAppIdle(slotMods);
      assert.equal(
        queuedDelivered.includes('lwa-queued-revoked'),
        false,
        'revoked queued grant must receive ZERO events',
      );
      await dk.clearRelayHold(store, GATE_A.phoneNumber, 0);
      for (const g of slotBlockers) await dk.deleteAlexaGrantById(store, g.grantId);

      // (b) Revoking grant during retry backoff stops immediately with ZERO further requests.
      const backoffGrant = await seedAlexaGrant(store, {
        username: 'alice',
        relays: { [GATE_A.phoneNumber]: [0] },
      });
      await dk.upsertAlexaEventGrant(store, {
        grantId: backoffGrant.grantId,
        region: 'na',
        lwaAccessToken: 'lwa-backoff-tok',
        lwaRefreshToken: 'lwa-backoff-ref',
        lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      let backoffCalls = 0;
      const backoffRes = await dk.sendAlexaEvent(
        store,
        modules.context.config,
        backoffGrant.grantId,
        (tok) =>
          dk.buildAlexaChangeReportEvent({
            endpointId: deriveAlexaEndpointId(store.key, 'alice', GATE_A.phoneNumber, 0),
            lwaAccessToken: tok,
            lockState: 'UNLOCKED',
            cause: 'APP_INTERACTION',
            sampledAt: new Date().toISOString(),
          }),
        {
          fetchImpl: async () => {
            backoffCalls += 1;
            return jsonResponse(503, { message: 'retry me' });
          },
          sleep: async () => {
            await dk.deleteAlexaGrantById(store, backoffGrant.grantId);
          },
        },
      );
      assert.equal(backoffRes.unlinked, true);
      assert.equal(backoffCalls, 1, 'must stop immediately after revoke during backoff');

      // (c) Late LWA refresh finishing AFTER a newer AcceptGrant overwrote alexa_event_grants:
      // both late refresh SUCCESS and late refresh invalid_grant must leave the newer row untouched.
      const genGrant = await seedAlexaGrant(store, {
        username: 'alice',
        relays: { [GATE_A.phoneNumber]: [0] },
      });
      await dk.upsertAlexaEventGrant(store, {
        grantId: genGrant.grantId,
        region: 'na',
        lwaAccessToken: 'old-access',
        lwaRefreshToken: 'old-refresh',
        lwaExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      });
      const oldLoaded = must(await dk.findLiveAlexaEventGrant(store, genGrant.grantId));
      // Simulate newer AcceptGrant arriving before the old refresh returns.
      await dk.upsertAlexaEventGrant(store, {
        grantId: genGrant.grantId,
        region: 'eu',
        lwaAccessToken: 'newer-access',
        lwaRefreshToken: 'newer-refresh',
        lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      const lateSuccess = await dk.refreshLwaToken(store, modules.context.config, oldLoaded, {
        fetchImpl: async () =>
          jsonResponse(200, {
            access_token: 'stale-refreshed-access',
            refresh_token: 'stale-refreshed-refresh',
            expires_in: 3600,
          }),
      });
      assert.equal(lateSuccess?.lwaAccessToken, 'newer-access');
      const afterSuccess = must(await dk.findLiveAlexaEventGrant(store, genGrant.grantId));
      assert.equal(afterSuccess.lwaAccessToken, 'newer-access');
      assert.equal(afterSuccess.lwaRefreshToken, 'newer-refresh');
      assert.equal(afterSuccess.region, 'eu');

      // Late refresh invalid_grant must NOT delete the newer row.
      const lateInvalid = await dk.refreshLwaToken(store, modules.context.config, oldLoaded, {
        fetchImpl: async () => jsonResponse(400, { error: 'invalid_grant' }),
      });
      assert.equal(lateInvalid?.lwaAccessToken, 'newer-access');
      const afterInvalid = must(await dk.findLiveAlexaEventGrant(store, genGrant.grantId));
      assert.equal(afterInvalid.lwaAccessToken, 'newer-access');
      assert.equal(afterInvalid.lwaRefreshToken, 'newer-refresh');
    },
    { configExtra: ALEXA_EVENTS_CFG, alexaTiming: { eventRetryDelayMs: 1 } },
  );
});

test('remaining Fix #11 paths: failed pulse release buzz_done, Web Serial fresh notifier, accept-grant 23503, slow preflight', async () => {
  const events: Array<{ endpointId?: string; value?: string; cause?: string }> = [];
  let deleteGrantDuringExchange = false;
  let storeRef: dk.Store | null = null;
  let grantIdToDelete = '';

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('api.amazon.com/auth/o2/token')) {
      if (deleteGrantDuringExchange && storeRef && grantIdToDelete) {
        await dk.deleteAlexaGrantById(storeRef, grantIdToDelete);
      }
      return jsonResponse(200, {
        access_token: 'lwa-fix11-tok',
        refresh_token: 'lwa-fix11-ref',
        expires_in: 3600,
      });
    }
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
      event?: {
        header?: { name?: string };
        endpoint?: { endpointId?: string };
        payload?: {
          change?: { cause?: { type?: string }; properties?: Array<{ value?: string }> };
        };
      };
    };
    const prop = body.event?.payload?.change?.properties?.[0];
    events.push({
      endpointId: body.event?.endpoint?.endpointId,
      value: prop?.value,
      cause: body.event?.payload?.change?.cause?.type,
    });
    return jsonResponse(202, {});
  };

  await withAlexaServer(
    async ({ store, modules, call, soap }) => {
      storeRef = store;
      await seedResidentGate(store, 'alice', { pulseSeconds: 2 });
      await grantAccess(store, GATE_A.phoneNumber, 'alice', 'admin');
      const gateRec = must(await dk.getGate(store, GATE_A.phoneNumber));
      const actorGate = modules.context.asGate(gateRec, 'admin', 'alice');
      const grant = await seedAlexaGrant(store, {
        username: 'alice',
        scopes: ['doorking:portal', 'doorking:physical'],
        relays: { [GATE_A.phoneNumber]: [0, 1, 2] },
      });
      await dk.upsertAlexaEventGrant(store, {
        grantId: grant.grantId,
        region: 'na',
        lwaAccessToken: 'lwa-fix11-tok',
        lwaRefreshToken: 'lwa-fix11-ref',
        lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });

      // (a) Failed in-process pulse release still emits buzz_done + available status, NEVER Alexa LOCKED.
      const sseEvents: Array<{ type: string; reason?: string; available?: boolean }> = [];
      const unsub = modules.context.gateEvents.subscribe(GATE_A.phoneNumber, (ev) => {
        if (ev.type === 'relay') sseEvents.push({ type: 'relay', reason: ev.reason });
        if (ev.type === 'status') {
          sseEvents.push({ type: 'status', available: ev.status.available });
        }
      });
      soap.onSetRelays30 = (settings) =>
        settings.startsWith('10') || settings.slice(1, 2) === '1'
          ? 'OK'
          : { status: 500, body: 'release failed' };
      const pulseRes = await modules.jobs.pulseRelay(actorGate, 0, 2);
      assert.equal(pulseRes.alreadyOpen, false);
      await waitFor(
        () => sseEvents.some((e) => e.type === 'relay' && e.reason === 'buzz_done'),
        3500,
      );
      unsub();
      await modules.alexaNotifier.alexaEventsIdle();
      assert.equal(
        sseEvents.some((e) => e.type === 'status' && e.available === true),
        true,
        `expected available status on buzz_done, got ${JSON.stringify(sseEvents)}`,
      );
      assert.equal(
        events.some((e) => e.value === 'LOCKED'),
        false,
        'failed in-process release must NEVER send Alexa LOCKED',
      );
      soap.onSetRelays30 = null;
      await dk.clearRelayHold(store, GATE_A.phoneNumber, 0);

      // (b) Web Serial mixed release: relay 0 hold cleared -> LOCKED APP_INTERACTION; relay 1 newly
      // held -> UNLOCKED PERIODIC_POLL; relay 2 previously held then closed -> LOCKED PERIODIC_POLL.
      const ep0 = deriveAlexaEndpointId(store.key, 'alice', GATE_A.phoneNumber, 0);
      const ep1 = deriveAlexaEndpointId(store.key, 'alice', GATE_A.phoneNumber, 1);
      const ep2 = deriveAlexaEndpointId(store.key, 'alice', GATE_A.phoneNumber, 2);
      const freshMods = createModules(
        {
          config: modules.context.config,
          store,
          cameras: dk.createCameraRunner({}),
          mailer: null,
          alexaEventFetch: mockFetch,
          alexaTiming: { eventRetryDelayMs: 1 },
        },
        () => 0,
      );
      // Seed untimed hold for relay 2 and deliver its initial UNLOCKED report.
      await dk.recordRelayHold(store, GATE_A.phoneNumber, 2, null, 'alice');
      freshMods.alexaNotifier.notifyRelayState(
        { phoneNumber: GATE_A.phoneNumber },
        { relays: [2], cause: 'APP_INTERACTION' },
      );
      await freshMods.alexaNotifier.alexaEventsIdle();
      // Seed real hold for relay 0 (must be removed by the Web Serial release itself).
      await dk.recordRelayHold(store, GATE_A.phoneNumber, 0, null, 'alice');
      events.length = 0;

      const fakeSession = { user: 'alice', tokenHash: 'h-local' };
      const lease = await freshMods.jobs.beginLocalSync(actorGate, fakeSession, 'relays');
      await freshMods.jobs.completeLocalRelay(actorGate, fakeSession, lease.leaseId, {
        relay: 0,
        on: false,
        command: 'R',
        codes: '0100000000000000000',
      });
      await waitForAppIdle(freshMods);
      assert.ok(
        events.some(
          (e) => e.endpointId === ep0 && e.value === 'LOCKED' && e.cause === 'APP_INTERACTION',
        ),
        `expected relay 0 LOCKED APP_INTERACTION, got ${JSON.stringify(events)}`,
      );
      assert.ok(
        events.some(
          (e) => e.endpointId === ep1 && e.value === 'UNLOCKED' && e.cause === 'PERIODIC_POLL',
        ),
        `expected relay 1 UNLOCKED PERIODIC_POLL, got ${JSON.stringify(events)}`,
      );
      assert.ok(
        events.some(
          (e) => e.endpointId === ep2 && e.value === 'LOCKED' && e.cause === 'PERIODIC_POLL',
        ),
        `expected relay 2 LOCKED PERIODIC_POLL, got ${JSON.stringify(events)}`,
      );
      assert.equal(
        (await dk.listRelayHolds(store, GATE_A.phoneNumber)).some((h) => h.relay === 0),
        false,
        'Web Serial release must remove relay 0 hold row',
      );
      await dk.clearRelayHold(store, GATE_A.phoneNumber, 1);

      // (c) Foreign-key failure (23503) in accept-grant -> fixed 502 LWA_EXCHANGE_FAILED, no 23503 leak.
      const fkGrant = await seedAlexaGrant(store, {
        username: 'alice',
        relays: { [GATE_A.phoneNumber]: [0] },
      });
      deleteGrantDuringExchange = true;
      grantIdToDelete = fkGrant.grantId;
      const fkRes = await call('POST', '/api/alexa/accept-grant', {
        bearer: fkGrant.bearer,
        body: { code: 'auth-code-fk', region: 'na' },
      });
      deleteGrantDuringExchange = false;
      assert.equal(fkRes.status, 502, fkRes.text);
      assert.equal(fkRes.json.code, 'LWA_EXCHANGE_FAILED');
      assert.equal(fkRes.text.includes('23503'), false, 'must never leak pg error code 23503');

      // (d) Slow preflight in deferred mode (with event grant) stalling past syncCutoffMs -> 202 + async Response.
      let asyncResponseSent = false;
      await withAlexaServer(
        async (sub) => {
          await seedResidentGate(sub.store, 'alice', { pulseSeconds: 2 });
          const subEp = deriveAlexaEndpointId(sub.store.key, 'alice', GATE_A.phoneNumber, 0);
          const subGrant = await seedAlexaGrant(sub.store, {
            username: 'alice',
            relays: { [GATE_A.phoneNumber]: [0] },
          });
          await dk.upsertAlexaEventGrant(sub.store, {
            grantId: subGrant.grantId,
            region: 'na',
            lwaAccessToken: 'lwa-slow-def',
            lwaRefreshToken: 'lwa-slow-def-ref',
            lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          });
          const origQuery = sub.store.db.query.bind(sub.store.db);
          let stalled = false;
          sub.store.db.query = (async (sql: string, params?: unknown[]) => {
            if (!stalled && /FROM gate_access/i.test(sql)) {
              stalled = true;
              await new Promise((r) => setTimeout(r, 150));
            }
            return origQuery(sql, params);
          }) as typeof sub.store.db.query;
          try {
            const defSlow = await sub.call('POST', `/api/alexa/endpoints/${subEp}/unlock`, {
              bearer: subGrant.bearer,
              body: { directiveId: 'slow-def', correlationToken: 'corr-slow-def' },
            });
            assert.equal(defSlow.status, 202, defSlow.text);
            assert.equal(defSlow.json.status, 'deferred');
            await waitFor(() => asyncResponseSent);
          } finally {
            sub.store.db.query = origQuery;
          }
          await new Promise((r) => setTimeout(r, 2300));
        },
        {
          configExtra: ALEXA_EVENTS_CFG,
          alexaEventFetch: async (_input, init) => {
            const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
              event?: { header?: { name?: string; correlationToken?: string } };
            };
            if (
              body.event?.header?.name === 'Response' &&
              body.event.header.correlationToken === 'corr-slow-def'
            ) {
              asyncResponseSent = true;
            }
            return jsonResponse(202, {});
          },
          alexaTiming: {
            syncCutoffMs: 60,
            deferredWriteDeadlineMs: 2500,
            eventRetryDelayMs: 5,
          },
        },
      );

      // (e) Slow preflight in sync mode (no event grant) stalling past syncReplyDeadlineMs -> 504 UNLOCK_TIMEOUT, 0 late writes.
      await withAlexaServer(
        async (sub) => {
          await seedResidentGate(sub.store, 'alice', { pulseSeconds: 2 });
          const subEp = deriveAlexaEndpointId(sub.store.key, 'alice', GATE_A.phoneNumber, 0);
          const subGrant = await seedAlexaGrant(sub.store, {
            username: 'alice',
            relays: { [GATE_A.phoneNumber]: [0] },
          });
          const origQuery = sub.store.db.query.bind(sub.store.db);
          let stalled = false;
          sub.store.db.query = (async (sql: string, params?: unknown[]) => {
            if (!stalled && /FROM gate_access/i.test(sql)) {
              stalled = true;
              await new Promise((r) => setTimeout(r, 200));
            }
            return origQuery(sql, params);
          }) as typeof sub.store.db.query;
          try {
            const syncSlow = await sub.call('POST', `/api/alexa/endpoints/${subEp}/unlock`, {
              bearer: subGrant.bearer,
              body: { directiveId: 'slow-sync', correlationToken: 'corr-slow-sync' },
            });
            assert.equal(syncSlow.status, 504, syncSlow.text);
            assert.equal(syncSlow.json.code, 'UNLOCK_TIMEOUT');
            await new Promise((r) => setTimeout(r, 150));
            assert.equal(
              sub.soap.s30SetCalls.length,
              0,
              'slow sync preflight must not actuate late',
            );
            assert.deepEqual(await dk.listRelayHolds(sub.store, GATE_A.phoneNumber), []);
          } finally {
            sub.store.db.query = origQuery;
          }
        },
        {
          configExtra: ALEXA_CFG,
          alexaTiming: {
            syncWriteDeadlineMs: 120,
            syncReplyDeadlineMs: 80,
          },
        },
      );
    },
    {
      configExtra: ALEXA_EVENTS_CFG,
      alexaEventFetch: mockFetch,
      alexaTiming: { eventRetryDelayMs: 1 },
    },
  );
});
