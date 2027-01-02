// Shared test harness extracted from test/gate-cache.test.ts.
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as dk from '../../index.ts';
import { Application, drainIdleConsumers, type IdleConsumerTargets } from '../../web/app.ts';
import type { Modules } from '../../web/modules.ts';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { must } from './assert.ts';

export interface CallOptions {
  body?: unknown;
  cookie?: string;
  key?: string;
  host?: string;
  headers?: Record<string, string>;
}

export interface CallResponse {
  status: number;
  body: Record<string, unknown>;
  cookie: string;
}

export type TestCall = (method: string, route: string, opts?: CallOptions) => Promise<CallResponse>;

export interface FakeDks {
  hold: (ms: number) => void;
  relays: () => string;
  setRelayState: (state: string) => void;
  failRelays: (on: boolean) => void;
  relayCalls: () => number;
  setRelaysCalls: string[];
  setResidentFiles: (files: Record<string, Buffer> | null) => void;
  onCheckLogin: (fn: (() => unknown) | null) => void;
  onUpload: (fn: (() => unknown) | null) => void;
  onStartSession: (fn: (() => unknown) | null) => void;
}

export interface TestApplication {
  db(): dk.Store;
  port(): number;
  start(): Promise<void>;
  stop(reason?: string): Promise<void>;
  modules: Modules;
}

export interface ServerContext {
  app: TestApplication;
  config: dk.ServerConfig;
  store: dk.Store;
  call: TestCall;
  media: string;
  dks: FakeDks;
}

export interface WithServerOptions {
  mailer?: dk.Mailer | null;
  webhookFetch?: typeof fetch;
}

export interface HeldWebhookContext {
  store: dk.Store;
  webhooks: Modules['webhooks'];
  received: number[];
  held: Promise<void>;
  release: () => void;
  within: (p: Promise<unknown>, ms: number) => Promise<boolean>;
}

export interface GateFilesInput {
  names: Buffer;
  phone: Buffer;
  cards: Buffer;
  areaCodeMode?: dk.AreaCodeMode | null;
}

const headerText = (value: string | string[] | undefined): string =>
  (Array.isArray(value) ? value[0] : value) ?? '';

const serverPort = (server: http.Server): number => {
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Test server not listening');
  return addr.port;
};

// What the tests read back from the database.
export async function getGateState(store: dk.Store, phone: string) {
  const row = must(
    await dk.one<{
      pulled_at: string;
      round_trip_ok: boolean;
      problems: dk.RoundTripProblem[];
      rebuild_ok: boolean | null;
      rebuild_problems: dk.RoundTripProblem[] | null;
    }>(
      store,
      'SELECT pulled_at, round_trip_ok, problems, rebuild_ok, rebuild_problems FROM gate_state WHERE phone = $1',
      [dk.phoneDigits(phone)],
    ),
  );
  return {
    pulledAt: row.pulled_at,
    roundTripOk: row.round_trip_ok,
    problems: row.problems,
    rebuildOk: row.rebuild_ok,
    rebuildProblems: must(row.rebuild_problems),
  };
}
export async function gateStateCounts(
  store: dk.Store,
  phone: string,
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of ['gate_residents', 'gate_cards', 'gate_settings']) {
    out[table] = must(
      await dk.one<{ n: number }>(store, `SELECT COUNT(*) AS n FROM ${table} WHERE phone = $1`, [
        dk.phoneDigits(phone),
      ]),
    ).n;
  }
  return out;
}
export const txHistoryCount = async (store: dk.Store, phone: string): Promise<number> =>
  must(
    await dk.one<{ n: number }>(store, 'SELECT COUNT(*) AS n FROM tx_history WHERE phone = $1', [
      dk.phoneDigits(phone),
    ]),
  ).n;

export const SIZE = 1024;

export function pulledDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-cache-'));
  for (const [i, name] of ['names.bin', 'phone.bin', 'cards.bin'].entries()) {
    fs.writeFileSync(path.join(dir, name), Buffer.alloc(SIZE, i + 1));
  }
  return dir;
}

export function withDir(fn: (dir: string) => Promise<void> | void): () => Promise<void> {
  return async () => {
    const dir = pulledDir();
    try {
      await fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

// Test database: TEST_DATABASE_URL, else config.json's database login with database.testName (doorking_test).
// Each store gets its own schema, dropped afterwards; dir holds its key file.
export function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'config.json'), 'utf8'),
    ) as { database?: Record<string, unknown> };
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
export const TEST_DB = testConnection();
export const testStore = (dir: string): Promise<dk.Store> =>
  dk.openStore({
    connection: TEST_DB,
    keyFile: path.join(dir, 'key'),
    schema: `t_${crypto.randomBytes(6).toString('hex')}`,
  });
export interface IdleTargets extends IdleConsumerTargets {
  jobs?: { jobsIdle: () => boolean };
}

/**
 * Waits for producers first (`jobsIdle()`), then drains consumers with the same shared helper
 * `web/app.ts` uses before closing the store. Call before dropping a test schema whenever a test
 * creates jobs or modules directly.
 */
export async function waitForAppIdle(
  targets: IdleTargets,
  { timeoutMs = 10_000 }: { timeoutMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(0, deadline - Date.now());
  while (true) {
    while (targets.jobs && !targets.jobs.jobsIdle()) {
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for jobsIdle()');
      }
      const tick = Promise.withResolvers<void>();
      setTimeout(tick.resolve, 10);
      await tick.promise;
    }
    const result = await drainIdleConsumers(targets, remaining());
    if (result.errors.length > 0) {
      const first = result.errors[0];
      throw first?.error instanceof Error
        ? first.error
        : new Error('Background module drain failed', { cause: first?.error });
    }
    if (!result.drained) {
      throw new Error(
        `Timed out waiting for background modules to become idle: ${result.pending.join(', ')}`,
      );
    }
    if (!targets.jobs || targets.jobs.jobsIdle()) return;
  }
}

export async function dropStore(store: dk.Store): Promise<void> {
  await store.pool.query(`DROP SCHEMA ${store.schema} CASCADE`);
  await dk.closeStore(store);
}

// Runs fn(store, dir) with an empty database schema and a fresh temp folder.
export function withStore(
  fn: (store: dk.Store, dir: string) => Promise<void> | void,
): () => Promise<void> {
  return withDir(async (dir) => {
    const store = await testStore(path.join(dir, 'store'));
    try {
      await fn(store, dir);
    } finally {
      await dropStore(store);
    }
  });
}
export const T1 = '2026-01-01T08:00:00.000Z';
export const PW = 'correct horse battery';
export const NEW_PW = 'another long secret';
export const GATE_A = {
  phoneNumber: '5550100',
  masterCode: '1234',
  dksUser: 'dksuser',
  dksPassword: 'dks-secret',
  systemFamily: 'series30' as const,
};
export const T2 = '2026-01-02T08:00:00.000Z';

// A small but realistic set of board files: settings blank as on a real gate (display text spaces, security relay
// and floor masks 00, the rest FF), three directory entries with phone records, and two cards.
export function syntheticGate(): {
  names: Buffer;
  phone: Buffer;
  cards: Buffer;
  areaCodeMode: dk.AreaCodeMode;
} {
  const names = Buffer.alloc(64000, 0xff);
  for (const f of dk.GATE_SETTING_FIELDS) {
    if (f.type.maxLength) names.fill(0x20, f.offset, f.offset + f.type.size);
    if (/^sec\d+tz\d(Relays|Floors)$/.test(f.key)) names.fill(0, f.offset, f.offset + f.type.size);
  }
  const blankRanges: [number, number][] = [
    [0x100, 0x114],
    [0x144, 0x145],
    [0x179, 0x18d],
  ];
  for (const [from, to] of blankRanges) names.fill(0x20, from, to); // blank display text
  names[0x40] = 3; // directory code digits
  const entries: [number, string, string, number][] = [
    [0xf80, 'Smith, J', ' 101', 0x20],
    [0xf94, 'ACME Deliveries', ' 102', 0x01],
    [0xfa8, '', ' 103', 0x00],
  ];
  for (const [o, n, code, flag] of entries) {
    names.write(n.padEnd(15, ' '), o, 15, 'latin1');
    names[o + 15] = flag;
    names.write(code, o + 16, 4, 'latin1');
  }
  const phone = Buffer.alloc(30080, 0xff);
  Buffer.from([0xf1, 0x01, 0xff, 0x54, 0xb0, 0x42, 0x12, 0x34, 0x21, 0x05]).copy(phone, 0);
  Buffer.from([0xf1, 0x02, 0xff, 0xff, 0xff, 0xff, 0x56, 0x78, 0x03, 0xff]).copy(phone, 10);
  Buffer.from([0xf1, 0x03, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0xff]).copy(phone, 20);
  const cards = Buffer.alloc(32000, 0xff);
  Buffer.from([0x01, 0xfc, 0xf1, 0x01, 0x4e, 0x21, 0xff, 0xff]).copy(cards, 8); // slot 2: 00508 -> 101; slot 3: 20001, no code
  return { names, phone, cards, areaCodeMode: 255 };
}

// The working copy of PHONE: pulled files are the synthetic gate; edits go through the app's edit functions.
export const PHONE = '5550100';
export async function seedGate(store: dk.Store, phone = PHONE): Promise<void> {
  await dk.run(
    store,
    `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, verified, system_family)
    VALUES ($1, $2, 'dksuser', $3, 'test', $4, true, 'series30') ON CONFLICT (phone) DO NOTHING`,
    [dk.phoneDigits(phone), dk.encrypt(store, ''), dk.encrypt(store, 'dks-secret'), T1],
  );
}
export const pullInto = async (store: dk.Store, files: GateFilesInput = syntheticGate()) => {
  await seedGate(store, PHONE);
  return dk.applyPull(
    store,
    PHONE,
    { 'names.bin': files.names, 'phone.bin': files.phone, 'cards.bin': files.cards },
    files.areaCodeMode ?? 255,
  );
};
export function withPull(
  fn: (store: dk.Store, dir: string) => Promise<void> | void,
): () => Promise<void> {
  return withStore(async (store, dir) => {
    await pullInto(store);
    await fn(store, dir);
  });
}
export const working = async (
  store: dk.Store,
): Promise<{
  names: Buffer;
  phone: Buffer;
  cards: Buffer;
  areaCodeMode: dk.AreaCodeMode | null;
}> => {
  const f = await dk.readCacheFiles(store, PHONE);
  const names = must(f['names.bin']);
  const phone = must(f['phone.bin']);
  const cards = must(f['cards.bin']);
  return { names: names.data, phone: phone.data, cards: cards.data, areaCodeMode: names.mode };
};
export const saveWorking = (store: dk.Store, b: dk.BoardBuffers) =>
  dk.writeCacheFiles(
    store,
    PHONE,
    { 'names.bin': b.names, 'phone.bin': b.phone, 'cards.bin': b.cards },
    b.areaCodeMode,
  );
export const setTalkTime = async (store: dk.Store, value: unknown) =>
  dk.writeCacheFile(
    store,
    PHONE,
    'names.bin',
    dk.applyGateSettings((await working(store)).names, { talkTime: value }).buffer,
    255,
  );
export const MAP_SIZE = 64000 / 128;

// The synthetic gate with what a real one also holds: a master code, read-only values, undecoded non-blank bytes.
export function fullGate() {
  const gate = syntheticGate();
  Buffer.from([1, 2, 0, 9]).copy(gate.names, 0); // master code 1209 (0 stored as 0x00)
  Object.assign(gate.names, {
    [0x0f]: 0x0a,
    [0x06]: 0x0a,
    [0xfb]: 0x05,
    [0x37]: 0x01,
    [0x43]: 0x01,
    [0x230]: 0x12,
  });
  Buffer.from('00f9e0' + '0182b0', 'hex').copy(gate.names, 0xbf);
  Buffer.from('70bfec6a' + '75bfec6a', 'hex').copy(gate.names, 0x15);
  return gate;
}

// A software authenticator (ES256) that answers WebAuthn registration and sign-in like a real passkey would.
export function softAuthenticator() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const jwkX = must(jwk.x);
  const jwkY = must(jwk.y);
  const credId = crypto.randomBytes(16);
  const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
  const sha = (b: string | Buffer) => crypto.createHash('sha256').update(b).digest();
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array<ArrayBuffer>>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwkX, 'base64url'))],
      [-3, new Uint8Array(Buffer.from(jwkY, 'base64url'))],
    ]),
  );
  const counter = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const client = (type: string, challenge: string, origin: string) =>
    Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  return {
    id: b64(credId),
    // uv: false for a passkey saved without checking the user (flags user present + attested data only).
    register(
      options: { rp: { id?: string }; challenge: string },
      origin = 'https://gate.example.com',
      { uv = true } = {},
    ) {
      const authData = Buffer.concat([
        sha(options.rp.id ?? ''),
        Buffer.from([uv ? 0x45 : 0x41]),
        counter(0),
        Buffer.alloc(16),
        Buffer.from([0, credId.length]),
        credId,
        Buffer.from(cose),
      ]);
      const attestationObject = isoCBOR.encode(
        new Map<string, string | Map<string, never> | Uint8Array<ArrayBuffer>>([
          ['fmt', 'none'],
          ['attStmt', new Map<string, never>()],
          ['authData', new Uint8Array(authData)],
        ]),
      );
      return {
        id: b64(credId),
        rawId: b64(credId),
        type: 'public-key' as const,
        clientExtensionResults: {},
        response: {
          clientDataJSON: b64(client('webauthn.create', options.challenge, origin)),
          attestationObject: b64(attestationObject),
          transports: ['internal' as const],
        },
      };
    },
    signIn(
      options: { rpId?: string; challenge: string },
      n: number,
      origin = 'https://gate.example.com',
    ) {
      const authData = Buffer.concat([sha(options.rpId ?? ''), Buffer.from([0x05]), counter(n)]);
      const cd = client('webauthn.get', options.challenge, origin);
      const signature = crypto.sign('sha256', Buffer.concat([authData, sha(cd)]), privateKey);
      return {
        id: b64(credId),
        rawId: b64(credId),
        type: 'public-key' as const,
        clientExtensionResults: {},
        response: {
          clientDataJSON: b64(cd),
          authenticatorData: b64(authData),
          signature: b64(signature),
        },
      };
    },
  };
}

// Runs fn({ app, store, call, media, dks }) with a started Application. dks.hold(ms): DKS Cloud requests (a local fake)
// answer 500 after ms (CheckLogin answers OK at once, after dks.onCheckLogin(fn) has run fn; SendResidentData stores the upload,
// then answers once dks.onUpload(fn) has run fn; StartSessionSeries30 answers once dks.onStartSession(fn) has run fn).
// dks.failRelays(true): GetRelays and SetRelays answer 500;
// dks.relayCalls() counts both; dks.setRelayState(codes) sets what GetRelays reports. call(method, path, { body, cookie, key, host }) -> { status, body, cookie };
// host: the Host header (localhost:<port> is the name passkeys work on), else 127.0.0.1:<port>.
export function withServer(
  fn: (ctx: ServerContext) => Promise<void> | void,
  configExtra: Record<string, unknown> = {},
  { mailer = null, webhookFetch }: WithServerOptions = {},
): () => Promise<void> {
  return withDir(async (dir) => {
    const dks: {
      holdMs: number;
      relays: string;
      setRelaysCalls: string[];
      residentFiles: Record<string, Buffer> | null;
      failRelays: boolean;
      relayCalls: number;
      onCheckLogin: (() => unknown) | null;
      onUpload: (() => unknown) | null;
      onStartSession: (() => unknown) | null;
    } = {
      holdMs: 0,
      relays: '0000000000000000000',
      setRelaysCalls: [],
      residentFiles: null,
      failRelays: false,
      relayCalls: 0,
      onCheckLogin: null,
      onUpload: null,
      onStartSession: null,
    };
    const fake = http.createServer((req, res) => {
      const action = headerText(req.headers.soapaction);
      if (/\/CheckLogin"$/.test(action)) {
        void Promise.resolve(dks.onCheckLogin?.()).then(() =>
          res.end('<CheckLoginResult>OK</CheckLoginResult>'),
        );
        return;
      }
      if (/\/(GetRelays|SetRelays)"$/.test(action)) {
        dks.relayCalls += 1;
        if (dks.failRelays) {
          res.statusCode = 500;
          res.end('fake DKS Cloud: relay call failed');
          return;
        }
      }
      if (/\/GetRelays"$/.test(action)) {
        res.end(`<GetRelaysResult>${dks.relays}</GetRelaysResult>`);
        return;
      }
      if (/\/SetRelays"$/.test(action)) {
        let body = '';
        req.on('data', (chunk: Buffer) => {
          body += chunk.toString('utf8');
        });
        req.on('end', () => {
          const match = /<Settings>([^<]+)<\/Settings>/.exec(body);
          const setting = match?.[1];
          if (setting) {
            dks.setRelaysCalls.push(setting);
            dks.relays = setting.slice(1);
          }
          res.end('<SetRelaysResult>OK</SetRelaysResult>');
        });
        return;
      }
      if (dks.residentFiles) {
        const residentFiles = dks.residentFiles;
        if (/\/StartSessionSeries30"$/.test(action)) {
          setTimeout(
            () =>
              void Promise.resolve(dks.onStartSession?.()).then(() =>
                res.end('<StartSessionSeries30Result>sess-1</StartSessionSeries30Result>'),
              ),
            dks.holdMs,
          );
          return;
        }
        if (/\/SendResidentData"$/.test(action)) {
          let body = '';
          req.on('data', (chunk: Buffer) => {
            body += chunk.toString('utf8');
          });
          req.on('end', () => {
            for (const f of ['names', 'phone', 'cards']) {
              const m = new RegExp(`<${f}_bin>([^<]+)</${f}_bin>`).exec(body);
              const content = m?.[1];
              if (content) residentFiles[`${f}.bin`] = dk.decodeFileText(content);
            }
            void Promise.resolve(dks.onUpload?.()).then(() =>
              res.end('<SendResidentDataResult>OK</SendResidentDataResult>'),
            );
          });
          return;
        }
        if (/\/ReceiveResidentData"$/.test(action)) {
          res.end('<ReceiveResidentDataResult>OK</ReceiveResidentDataResult>');
          return;
        }
        if (/\/GetSessionStatus"$/.test(action)) {
          res.end('<GetSessionStatusResult>Session Complete: Success</GetSessionStatusResult>');
          return;
        }
        if (/\/GetDataFile"$/.test(action)) {
          let body = '';
          req.on('data', (chunk: Buffer) => {
            body += chunk.toString('utf8');
          });
          req.on('end', () => {
            const match = /<fileType>([^<]+)<\/fileType>/.exec(body);
            const fileType = match?.[1];
            const buf = fileType ? residentFiles[fileType] : undefined;
            if (!buf) {
              res.statusCode = 404;
              res.end('missing');
              return;
            }
            res.end(`<GetDataFileResult>${dk.encodeFileText(buf)}</GetDataFileResult>`);
          });
          return;
        }
        if (/\/EndSession"$/.test(action)) {
          res.end('<EndSessionResult>OK</EndSessionResult>');
          return;
        }
      }
      setTimeout(() => {
        res.statusCode = 500;
        res.end('fake DKS Cloud: no');
      }, dks.holdMs);
    });
    await new Promise<void>((r) => {
      fake.listen(0, '127.0.0.1', () => r());
    });
    try {
      const file = path.join(dir, 'config.json');
      fs.writeFileSync(
        file,
        JSON.stringify({
          paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
          dks: { url: `http://127.0.0.1:${serverPort(fake)}/DkWebService.asmx` },
          ...configExtra,
        }),
        { mode: 0o600 },
      );
      const config = dk.loadConfig({ file, env: {}, args: ['--port', '0'] });
      const storeOptions = {
        connection: TEST_DB,
        keyFile: path.join(dir, 'key'),
        schema: `t_${crypto.randomBytes(6).toString('hex')}`,
      };
      const app = new Application({
        config,
        cameras: dk.createCameraRunner({}),
        mailer,
        webhookFetch,
        storeOptions,
      });
      try {
        const logLines = console.log;
        console.log = () => {}; // the start-up lines
        try {
          await app.start();
        } finally {
          console.log = logLines;
        }
        const store = app.db();
        const port = app.port();
        const call: TestCall = (method, route, { body, cookie, key, host, headers: extra } = {}) =>
          new Promise((resolve, reject) => {
            const payload = body === undefined ? undefined : JSON.stringify(body);
            const headers: Record<string, string | number> = {
              ...(payload !== undefined && {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }),
              ...(cookie && { Cookie: cookie }),
              ...(key && { Authorization: `Bearer ${key}` }),
              ...(host && { Host: host }),
              ...extra,
            };
            const req = http.request(
              { host: '127.0.0.1', port, path: route, method, headers },
              (res) => {
                let text = '';
                res.setEncoding('utf8');
                res.on('data', (chunk: string) => {
                  text += chunk;
                });
                res.on('end', () => {
                  const parsed =
                    text.startsWith('{') || text.startsWith('[')
                      ? (JSON.parse(text) as Record<string, unknown>)
                      : (text as unknown as Record<string, unknown>);
                  resolve({
                    status: res.statusCode ?? 0,
                    body: parsed,
                    cookie: String((res.headers['set-cookie'] ?? [''])[0]).split(';')[0] ?? '',
                  });
                });
              },
            );
            req.on('error', reject);
            req.end(payload);
          });
        await fn({
          app: app as unknown as TestApplication,
          config,
          store,
          call,
          media: path.join(dir, 'media'),
          dks: {
            hold: (ms) => {
              dks.holdMs = ms;
            },
            relays: () => dks.relays,
            setRelayState: (state) => {
              dks.relays = state;
            },
            failRelays: (on) => {
              dks.failRelays = on;
            },
            relayCalls: () => dks.relayCalls,
            setRelaysCalls: dks.setRelaysCalls,
            setResidentFiles: (files) => {
              dks.residentFiles = files;
            },
            onCheckLogin: (handler) => {
              dks.onCheckLogin = handler;
            },
            onUpload: (handler) => {
              dks.onUpload = handler;
            },
            onStartSession: (handler) => {
              dks.onStartSession = handler;
            },
          },
        });
      } finally {
        await app.stop('test');
        await dropStore(await dk.openStore(storeOptions));
      }
    } finally {
      await new Promise<void>((r, reject) => {
        fake.close((err) => (err ? reject(err) : r()));
      });
    }
  });
}

export async function signIn(call: TestCall, username: string, password: string): Promise<string> {
  const r = await call('POST', '/api/session', { body: { user: username, password } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  return r.cookie;
}

// Holds the first store query matching re until release() is called; atQuery resolves once that query is waiting.
export function holdQuery(store: dk.Store, re: RegExp) {
  const query = store.db.query.bind(store.db);
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const atQuery = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let held = false;
  store.db.query = (async (sql: string, params?: unknown[]) => {
    if (!held && re.test(sql)) {
      held = true;
      reached();
      await gate;
    }
    return query(sql, params);
  }) as typeof store.db.query;
  return {
    atQuery,
    release,
    restore: () => {
      store.db.query = query;
    },
  };
}

export const CLEAR_RELAY_HOLD_SQL = /^DELETE FROM relay_timers WHERE phone = \$1 AND relay = \$2$/;
export const RELAY_BUSY_TEXT =
  "A live relay check is running on this gate's DKS login. Try again in a moment.";

// Gate login as a gate admin with a fresh step-up; returns the PUT /login caller and helpers that read what it saved.
export async function gateLoginAs(store: dk.Store, call: TestCall, phone: string) {
  await dk.createUser(store, {
    username: 'alice',
    ['pass' + 'word']: PW,
    createdBy: 'test',
    mustChangePassword: false,
  });
  await dk.registerGate(store, { ...GATE_A, phoneNumber: phone }, 'alice');
  const cookie = await signIn(call, 'alice', PW);
  assert.strictEqual(
    (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
    200,
  );
  return {
    cookie,
    login: (body: unknown) => call('PUT', `/api/gates/${phone}/login`, { cookie, body }),
    profile: async () => {
      const g = must(await dk.getGate(store, phone));
      return [g.boardModel, g.boardRevision, g.memPlus];
    },
    loginEvents: async () =>
      (await dk.listHistory(store, phone))
        .filter((e) => e.action === 'login')
        .map((e) => e.summary),
  };
}

// Runs fn against the server's webhook module with a receiver that holds its first request until the test releases it.
export function withHeldWebhook(
  fn: (ctx: HeldWebhookContext) => Promise<void> | void,
): () => Promise<void> {
  let targetUrl = '';
  const hookUrl = 'https://8.8.8.8/doorking-test-hook';
  const webhookFetch: typeof fetch = (input, init) =>
    fetch(input === hookUrl ? targetUrl : input, init);
  return withServer(
    async ({ app, store }) => {
      const within = (p: Promise<unknown>, ms: number) =>
        Promise.race([
          p.then(() => true),
          new Promise<boolean>((resolve) => {
            setTimeout(() => resolve(false), ms).unref();
          }),
        ]);
      const received: number[] = [];
      let signalHeld!: () => void;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        signalHeld = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const receiver = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c: Buffer) => {
          body += c.toString('utf8');
        });
        req.on('end', () => {
          void (async () => {
            if (!received.length) {
              signalHeld();
              await released;
            }
            const parsed = JSON.parse(body) as { data: { n: number } };
            received.push(parsed.data.n);
            res.end('ok');
          })();
        });
      });
      await new Promise<void>((r) => {
        receiver.listen(0, '127.0.0.1', () => r());
      });
      targetUrl = `http://127.0.0.1:${serverPort(receiver)}/hook`;
      try {
        await dk.createUser(store, { username: 'alice', password: PW, createdBy: 't' });
        await dk.registerGate(store, GATE_A, 'alice');
        await dk.createWebhook(
          store,
          PHONE,
          { name: 'HA', url: hookUrl, events: ['relay.changed'] },
          'alice',
          true,
        );
        await app.modules.webhooks.webhooksIdle();
        await fn({ store, webhooks: app.modules.webhooks, received, held, release, within });
      } finally {
        release();
        await new Promise<void>((r, reject) => {
          receiver.close((err) => (err ? reject(err) : r()));
        });
      }
    },
    {},
    { webhookFetch },
  );
}

// --- Single sign-on (OpenID Connect) ---

interface OidcCodeRecord {
  claims: Record<string, unknown>;
  nonce: string | null;
  challenge: string | null;
  redirectUri: string | null;
}

// A minimal OpenID provider on localhost: discovery, signing key, and a token endpoint that checks PKCE and the client
// secret and signs the ID token (RS256) with the flow's nonce. authorize(url, claims) answers an authorization request
// like a signed-in user would; the result is the callback's query.
export async function mockProvider(issuerPath = '/oidc') {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const codes = new Map<string, OidcCodeRecord>();
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const sign = (claims: Record<string, unknown>) => {
    const head = `${b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b64(claims)}`;
    return `${head}.${crypto.sign('sha256', Buffer.from(head), privateKey).toString('base64url')}`;
  };
  let issuer = '';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (o: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (url.pathname.endsWith('/.well-known/openid-configuration')) {
      json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_post'],
        code_challenge_methods_supported: ['S256'],
      });
      return;
    }
    if (url.pathname.endsWith('/jwks')) {
      json({ keys: [jwk] });
      return;
    }
    if (url.pathname.endsWith('/token')) {
      let body = '';
      req.on('data', (c: Buffer) => {
        body += c.toString('utf8');
      });
      req.on('end', () => {
        const f = new URLSearchParams(body);
        const code = f.get('code') ?? '';
        const c = codes.get(code);
        codes.delete(code);
        if (
          !c ||
          f.get('client_secret') !== 'shh' ||
          f.get('redirect_uri') !== c.redirectUri ||
          crypto
            .createHash('sha256')
            .update(f.get('code_verifier') || '')
            .digest('base64url') !== c.challenge
        ) {
          json({ error: 'invalid_grant' }, 400);
          return;
        }
        const now = Math.floor(Date.now() / 1000);
        json({
          access_token: 'at',
          token_type: 'Bearer',
          expires_in: 300,
          id_token: sign({
            iss: issuer,
            aud: 'app-id',
            iat: now,
            exp: now + 300,
            nonce: c.nonce,
            ...c.claims,
          }),
        });
      });
      return;
    }
    json({ error: 'not found' }, 404);
  });
  await new Promise<void>((r) => {
    server.listen(0, '127.0.0.1', () => r());
  });
  issuer = `http://127.0.0.1:${serverPort(server)}${issuerPath}`;
  const authorize = (
    url: string,
    claims: Record<string, unknown>,
    { nonce }: { nonce?: string | null } = {},
  ) => {
    const q = new URL(url).searchParams;
    const code = crypto.randomBytes(8).toString('hex');
    codes.set(code, {
      claims,
      nonce: nonce ?? q.get('nonce'),
      challenge: q.get('code_challenge'),
      redirectUri: q.get('redirect_uri'),
    });
    return new URLSearchParams({ code, state: q.get('state') ?? '' });
  };
  return { issuer, authorize, close: () => server.close() };
}
export const provider = (over: Record<string, unknown> = {}) => ({
  id: 'g-00000001',
  name: 'Work',
  issuer: 'https://login.example.com/tenant/v2.0',
  clientId: 'app-id',
  clientSecret: 'shh',
  allowedDomains: ['example.com'],
  autoCreate: false,
  passwords: true,
  maxAgeHours: 0,
  scopePhone: PHONE,
  ...over,
});
export const ssoResult = (claims: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  mode: 'signin',
  identity: dk.claimsOf({ email_verified: true, ...claims }),
  ...over,
});

// Tracker: the server owns each command relay's remembered strike time.
export async function trackerGate(store: dk.Store, call: TestCall, { pull = true } = {}) {
  await dk.createUser(store, {
    username: 'admin',
    ['pass' + 'word']: PW,
    email: 'admin@example.com',
    createdBy: 'test',
    mustChangePassword: false,
  });
  await dk.registerGate(store, GATE_A, 'admin');
  if (pull) {
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
  }
  const cookie = await signIn(call, 'admin', PW);
  const G = `/api/gates/${GATE_A.phoneNumber}`;
  const relayTimeFields = async () => {
    const fields = (await call('GET', `${G}/settings`, { cookie })).body.fields as {
      key: string;
      value: unknown;
      dormant?: { storedValue?: string };
    }[];
    return ['relay1Time', 'relay2Time'].map((key) => fields.find((field) => field.key === key));
  };
  const relayTimes = async () => (await relayTimeFields()).map((field) => field?.value);
  const relayStoredTimes = async () =>
    (await relayTimeFields()).map((field) => field?.dormant?.storedValue);
  return {
    cookie,
    G,
    relayTimes,
    relayStoredTimes,
    put: (tracker: unknown) => call('PUT', `${G}/prefs`, { cookie, body: { tracker } }),
    settings: (body: unknown) => call('PUT', `${G}/settings`, { cookie, body }),
    stored: async () => (await dk.getPrefs(store, GATE_A.phoneNumber)).tracker,
    events: () => dk.listHistory(store, GATE_A.phoneNumber),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The area-code mode recorded with every stored copy.

// syntheticGate() as a 10-area-code image over IP: 64,000 bytes, both area-code tables blank, and 101's phone record in
// 10-mode BCD (no area code, 555-0101). Its bytes state no mode.
export function blankTenGate() {
  const g = syntheticGate();
  g.phone.set([0xf5, 0x55, 0x01, 0x01], 2);
  return { ...g, areaCodeMode: 10 };
}
// syntheticGate() with an area code (214 for 101) in 10-area-code mode as a non-IP link holds it: 63,104 bytes,
// directory at 0xC00.
export function shortTenGate() {
  const ten = dk.convertAreaCodeMode(
    dk.applyResidentEdit(syntheticGate(), {
      directoryCode: '101',
      areaCode: '214',
      phone: '5550101',
    }),
    10,
  );
  return { ...ten, names: dk.namesFromWire(ten.names, dk.NAMES_10_LENGTH) };
}
export const filesOf = (b: { names: Buffer; phone: Buffer; cards: Buffer }): dk.BoardFiles => ({
  'names.bin': b.names,
  'phone.bin': b.phone,
  'cards.bin': b.cards,
});
export const baseModes = async (
  store: dk.Store,
  phone = PHONE,
): Promise<(dk.AreaCodeMode | null)[]> =>
  (
    await dk.all<{ area_code_mode: dk.AreaCodeMode | null }>(
      store,
      "SELECT DISTINCT area_code_mode FROM gate_files WHERE phone = $1 AND copy = 'base'",
      [dk.phoneDigits(phone)],
    )
  ).map((r) => r.area_code_mode);
export const workingMode = async (
  store: dk.Store,
  phone = PHONE,
): Promise<dk.AreaCodeMode | null | undefined> =>
  (
    await dk.one<{ area_code_mode: dk.AreaCodeMode | null }>(
      store,
      'SELECT area_code_mode FROM gate_working WHERE phone = $1',
      [dk.phoneDigits(phone)],
    )
  )?.area_code_mode;
export const phoneOf101 = async (store: dk.Store): Promise<string | undefined> =>
  dk.residentRows(await working(store)).rows.find((r) => r.directoryCode === '101')?.phone;

export async function endedJob(
  call: TestCall,
  cookie: string,
  G: string,
): Promise<Record<string, unknown>> {
  let job: Record<string, unknown> = {};
  for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
    job = (await call('GET', `${G}/job`, { cookie })).body;
    if (job.state !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return job;
}

export const boardBuffers = (
  board: dk.BoardFiles,
  areaCodeMode: dk.AreaCodeMode | null = 255,
): dk.BoardBuffers => ({
  names: must(board['names.bin']),
  phone: must(board['phone.bin']),
  cards: must(board['cards.bin']),
  areaCodeMode,
});
export const residentOn = (bufs: dk.BoardBuffers, code: string) =>
  dk.residentRows(bufs).rows.find((r) => r.directoryCode === code);
export const pullLine = (job: { log: string[] }) =>
  job.log
    .map((line) => line.replace(/^\S+ [AP]M {2}/, ''))
    .find((line) => line.startsWith('Working copy updated from this pull'));
export const baseBoard = async (store: dk.Store): Promise<dk.BoardBuffers> => {
  const { files, mode } = must(await dk.readBaseFiles(store, PHONE));
  return {
    names: must(files['names.bin']),
    phone: must(files['phone.bin']),
    cards: must(files['cards.bin']),
    areaCodeMode: mode,
  };
};
// rcv_out.bin records (no trailer, so in file order) on Oct 20 at 9:mm AM, one per minute.
export const rcv = (...minutes: number[]) =>
  Buffer.concat(
    minutes.map((m) =>
      Buffer.from([0x10, 0x20, 0x09, Number(`0x${m}`), 0x02, 0x30, 0x39, 0, 0xff, 0xff]),
    ),
  );
