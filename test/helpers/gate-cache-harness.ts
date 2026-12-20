// Shared test harness extracted from test/gate-cache.test.ts.
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as dk from '../../index.ts';
import { Application } from '../../web/app.ts';
import { isoCBOR } from '@simplewebauthn/server/helpers';

// What the tests read back from the database.
export async function getGateState(store: dk.Store, phone: string) {
  const row = await dk.one<{ pulled_at: string; round_trip_ok: boolean; problems: dk.RoundTripProblem[]; rebuild_ok: boolean | null;
    rebuild_problems: dk.RoundTripProblem[] | null }>(store,
    'SELECT pulled_at, round_trip_ok, problems, rebuild_ok, rebuild_problems FROM gate_state WHERE phone = $1', [dk.phoneDigits(phone)]);
  return { pulledAt: row!.pulled_at, roundTripOk: row!.round_trip_ok, problems: row!.problems, rebuildOk: row!.rebuild_ok, rebuildProblems: row!.rebuild_problems! };
}
export async function gateStateCounts(store: dk.Store, phone: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of ['gate_residents', 'gate_cards', 'gate_settings']) {
    out[table] = (await dk.one<{ n: number }>(store, `SELECT COUNT(*) AS n FROM ${table} WHERE phone = $1`, [dk.phoneDigits(phone)]))!.n;
  }
  return out;
}
export const txHistoryCount = async (store: dk.Store, phone: string): Promise<number> =>
  (await dk.one<{ n: number }>(store, 'SELECT COUNT(*) AS n FROM tx_history WHERE phone = $1', [dk.phoneDigits(phone)]))!.n;

export const SIZE = 1024;


export function pulledDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-cache-'));
  for (const [i, name] of ['names.bin', 'phone.bin', 'cards.bin'].entries()) {
    fs.writeFileSync(path.join(dir, name), Buffer.alloc(SIZE, i + 1));
  }
  return dir;
}

export function withDir(fn) {
  return async () => {
    const dir = pulledDir();
    try { await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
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
    const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'config.json'), 'utf8')) as { database?: Record<string, unknown> };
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
export const testStore = (dir) => dk.openStore({ connection: TEST_DB, keyFile: path.join(dir, 'key'),
  schema: `t_${crypto.randomBytes(6).toString('hex')}` });
export async function dropStore(store) {
  await store.pool.query(`DROP SCHEMA ${store.schema} CASCADE`);
  await dk.closeStore(store);
}

// Runs fn(store, dir) with an empty database schema and a fresh temp folder.
export function withStore(fn) {
  return withDir(async (dir) => {
    const store = await testStore(path.join(dir, 'store'));
    try { await fn(store, dir); } finally { await dropStore(store); }
  });
}
export const T1 = '2026-01-01T08:00:00.000Z';
export const PW = 'correct horse battery';
export const NEW_PW = 'another long secret';
export const GATE_A = { phoneNumber: '5550100', masterCode: '1234', dksUser: 'dksuser', dksPassword: 'dks-secret' };
export const T2 = '2026-01-02T08:00:00.000Z';

// A small but realistic set of board files: settings blank as on a real gate (display text spaces, security relay
// and floor masks 00, the rest FF), three directory entries with phone records, and two cards.
export function syntheticGate() {
  const names = Buffer.alloc(64000, 0xff);
  for (const f of dk.GATE_SETTING_FIELDS) {
    if (f.type.maxLength) names.fill(0x20, f.offset, f.offset + f.type.size);
    if (/^sec\d+tz\d(Relays|Floors)$/.test(f.key)) names.fill(0, f.offset, f.offset + f.type.size);
  }
  for (const [from, to] of [[0x100, 0x114], [0x144, 0x145], [0x179, 0x18d]]) names.fill(0x20, from, to); // blank display text
  names[0x40] = 3; // directory code digits
  for (const [o, n, code, flag] of [[0xf80, 'Smith, J', ' 101', 0x20], [0xf94, 'ACME Deliveries', ' 102', 0x01], [0xfa8, '', ' 103', 0x00]]) {
    names.write(n.padEnd(15, ' '), o, 15, 'latin1');
    names[o + 15] = flag;
    names.write(code, o + 16, 4, 'latin1');
  }
  const phone = Buffer.alloc(30080, 0xff);
  Buffer.from([0xf1, 0x01, 0xff, 0x74, 0xf0, 0xe6, 0x12, 0x34, 0x21, 0x05]).copy(phone, 0);
  Buffer.from([0xf1, 0x02, 0xff, 0xff, 0xff, 0xff, 0x56, 0x78, 0x03, 0xff]).copy(phone, 10);
  Buffer.from([0xf1, 0x03, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0xff]).copy(phone, 20);
  const cards = Buffer.alloc(32000, 0xff);
  Buffer.from([0x01, 0xf8, 0xf1, 0x01, 0x3e, 0x70, 0xff, 0xff]).copy(cards, 8); // slot 2: 00504 -> 101; slot 3: 15984, no code
  return { names, phone, cards, areaCodeMode: 255 };
}

// The working copy of PHONE: pulled files are the synthetic gate; edits go through the app's edit functions.
export const PHONE = '5550100';
export async function seedGate(store, phone = PHONE) {
  await dk.run(store, `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, verified)
    VALUES ($1, $2, 'dksuser', $3, 'test', $4, true) ON CONFLICT (phone) DO NOTHING`,
  [dk.phoneDigits(phone), dk.encrypt(store, ''), dk.encrypt(store, 'dks-secret'), T1]);
}
export const pullInto = async (store, files = syntheticGate()) => {
  await seedGate(store, PHONE);
  return dk.applyPull(store, PHONE,
    { 'names.bin': files.names, 'phone.bin': files.phone, 'cards.bin': files.cards }, files.areaCodeMode ?? 255);
};
export function withPull(fn) {
  return withStore(async (store, dir) => { await pullInto(store); await fn(store, dir); });
}
export const working = async (store) => {
  const f = await dk.readCacheFiles(store, PHONE);
  return { names: f['names.bin'].data, phone: f['phone.bin'].data, cards: f['cards.bin'].data, areaCodeMode: f['names.bin'].mode };
};
export const saveWorking = (store, b) => dk.writeCacheFiles(store, PHONE, { 'names.bin': b.names, 'phone.bin': b.phone, 'cards.bin': b.cards }, b.areaCodeMode);
export const setTalkTime = async (store, value) => dk.writeCacheFile(store, PHONE, 'names.bin',
  dk.applyGateSettings((await working(store)).names, { talkTime: value }).buffer, 255);
export const MAP_SIZE = 64000 / 128;


// The synthetic gate with what a real one also holds: a master code, read-only values, undecoded non-blank bytes.
export function fullGate() {
  const gate = syntheticGate();
  Buffer.from([1, 2, 0, 9]).copy(gate.names, 0); // master code 1209 (0 stored as 0x00)
  Object.assign(gate.names, { [0x0f]: 0x0a, [0x06]: 0x0a, [0xfb]: 0x05, [0x37]: 0x01, [0x43]: 0x01, [0x230]: 0x12 });
  Buffer.from('00f9e0' + '0182b0', 'hex').copy(gate.names, 0xbf);
  Buffer.from('70bfec6a' + '75bfec6a', 'hex').copy(gate.names, 0x15);
  return gate;
}

// A software authenticator (ES256) that answers WebAuthn registration and sign-in like a real passkey would.
export function softAuthenticator() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credId = crypto.randomBytes(16);
  const b64 = (b) => Buffer.from(b).toString('base64url');
  const sha = (b) => crypto.createHash('sha256').update(b).digest();
  const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, new Uint8Array(Buffer.from(jwk.x, 'base64url'))], [-3, new Uint8Array(Buffer.from(jwk.y, 'base64url'))]]));
  const counter = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const client = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  return {
    id: b64(credId),
    // uv: false for a passkey saved without checking the user (flags user present + attested data only).
    register(options, origin = 'https://gate.example.com', { uv = true } = {}) {
      const authData = Buffer.concat([sha(options.rp.id), Buffer.from([uv ? 0x45 : 0x41]), counter(0), Buffer.alloc(16), Buffer.from([0, credId.length]), credId, Buffer.from(cose)]);
      const attestationObject = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', new Uint8Array(authData)]]));
      return { id: b64(credId), rawId: b64(credId), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: b64(client('webauthn.create', options.challenge, origin)), attestationObject: b64(attestationObject), transports: ['internal'] } };
    },
    signIn(options, n, origin = 'https://gate.example.com') {
      const authData = Buffer.concat([sha(options.rpId), Buffer.from([0x05]), counter(n)]);
      const cd = client('webauthn.get', options.challenge, origin);
      const signature = crypto.sign('sha256', Buffer.concat([authData, sha(cd)]), privateKey);
      return { id: b64(credId), rawId: b64(credId), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: b64(cd), authenticatorData: b64(authData), signature: b64(signature) } };
    },
  };
}

// --- The server (web/app.ts), started for real on a test schema and a spare port ---

export const freePort = () => new Promise((resolve) => {
  const probe = http.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

// Runs fn({ app, store, call, media, dks }) with a started Application. dks.hold(ms): DKS Cloud requests (a local fake)
// answer 500 after ms (CheckLogin answers OK at once, after dks.onCheckLogin(fn) has run fn; SendResidentData stores the upload,
// then answers once dks.onUpload(fn) has run fn; StartSessionSeries30 answers once dks.onStartSession(fn) has run fn).
// dks.failRelays(true): GetRelays and SetRelays answer 500;
// dks.relayCalls() counts both; dks.setRelayState(codes) sets what GetRelays reports. call(method, path, { body, cookie, key, host }) -> { status, body, cookie };
// host: the Host header (localhost:<port> is the name passkeys work on), else 127.0.0.1:<port>.
export function withServer(fn, configExtra = {}, { mailer = null } = {}) {
  return withDir(async (dir) => {
    const dks = { holdMs: 0, relays: '0000000000000000000', setRelaysCalls: [], residentFiles: null, failRelays: false, relayCalls: 0, onCheckLogin: null,
      onUpload: null, onStartSession: null };
    const fake = http.createServer((req, res) => {
      const action = req.headers.soapaction || '';
      if (/\/CheckLogin"$/.test(action)) {
        Promise.resolve(dks.onCheckLogin?.()).then(() => res.end('<CheckLoginResult>OK</CheckLoginResult>'));
        return;
      }
      if (/\/(GetRelays|SetRelays)"$/.test(action)) {
        dks.relayCalls += 1;
        if (dks.failRelays) { res.statusCode = 500; return res.end('fake DKS Cloud: relay call failed'); }
      }
      if (/\/GetRelays"$/.test(action)) return res.end(`<GetRelaysResult>${dks.relays}</GetRelaysResult>`);
      if (/\/SetRelays"$/.test(action)) {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          const match = /<Settings>([^<]+)<\/Settings>/.exec(body);
          if (match) { dks.setRelaysCalls.push(match[1]); dks.relays = match[1].slice(1); }
          res.end('<SetRelaysResult>OK</SetRelaysResult>');
        });
        return;
      }
      if (dks.residentFiles) {
        if (/\/StartSessionSeries30"$/.test(action)) {
          setTimeout(() => Promise.resolve(dks.onStartSession?.())
            .then(() => res.end('<StartSessionSeries30Result>sess-1</StartSessionSeries30Result>')), dks.holdMs);
          return;
        }
        if (/\/SendResidentData"$/.test(action)) {
          let body = '';
          req.on('data', (chunk) => { body += chunk; });
          req.on('end', () => {
            for (const f of ['names', 'phone', 'cards']) {
              const m = new RegExp(`<${f}_bin>([^<]+)</${f}_bin>`).exec(body);
              if (m) dks.residentFiles[`${f}.bin`] = dk.decodeFileText(m[1]);
            }
            Promise.resolve(dks.onUpload?.()).then(() => res.end('<SendResidentDataResult>OK</SendResidentDataResult>'));
          });
          return;
        }
        if (/\/ReceiveResidentData"$/.test(action)) return res.end('<ReceiveResidentDataResult>OK</ReceiveResidentDataResult>');
        if (/\/GetSessionStatus"$/.test(action)) return res.end('<GetSessionStatusResult>Session Complete: Success</GetSessionStatusResult>');
        if (/\/GetDataFile"$/.test(action)) {
          let body = '';
          req.on('data', (chunk) => { body += chunk; });
          req.on('end', () => {
            const match = /<fileType>([^<]+)<\/fileType>/.exec(body);
            const buf = match && dks.residentFiles[match[1]];
            if (!buf) { res.statusCode = 404; res.end('missing'); return; }
            res.end(`<GetDataFileResult>${dk.encodeFileText(buf)}</GetDataFileResult>`);
          });
          return;
        }
        if (/\/EndSession"$/.test(action)) return res.end('<EndSessionResult>OK</EndSessionResult>');
      }
      setTimeout(() => { res.statusCode = 500; res.end('fake DKS Cloud: no'); }, dks.holdMs);
    });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    const port = await freePort();
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ server: { port }, paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      dks: { url: `http://127.0.0.1:${fake.address().port}/DkWebService.asmx` }, ...configExtra }), { mode: 0o600 });
    const config = dk.loadConfig({ file, env: {}, args: [] });
    const storeOptions = { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema: `t_${crypto.randomBytes(6).toString('hex')}` };
    const app = new Application({ config, cameras: dk.createCameraRunner({}), mailer, storeOptions });
    const logLines = console.log;
    console.log = () => {}; // the start-up lines
    try { await app.start(); } finally { console.log = logLines; }
    const store = app.db();
    const call = (method, route, { body, cookie, key, host, headers: extra } = {}) => new Promise((resolve, reject) => {
      const headers = { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(cookie && { Cookie: cookie }),
        ...(key && { Authorization: `Bearer ${key}` }), ...(host && { Host: host }), ...extra };
      const req = http.request({ host: '127.0.0.1', port, path: route, method, headers }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: (text.startsWith('{') || text.startsWith('[')) ? JSON.parse(text) : text,
          cookie: String((res.headers['set-cookie'] || [''])[0]).split(';')[0] }));
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    try {
      await fn({ app, config, store, call, media: path.join(dir, 'media'), dks: {
        hold: (ms) => { dks.holdMs = ms; },
        relays: () => dks.relays,
        setRelayState: (state) => { dks.relays = state; },
        failRelays: (on) => { dks.failRelays = on; },
        relayCalls: () => dks.relayCalls,
        setRelaysCalls: dks.setRelaysCalls,
        setResidentFiles: (files) => { dks.residentFiles = files; },
        onCheckLogin: (fn) => { dks.onCheckLogin = fn; },
        onUpload: (fn) => { dks.onUpload = fn; },
        onStartSession: (fn) => { dks.onStartSession = fn; },
      } });
    } finally {
      await app.stop('test');
      await dropStore(await dk.openStore(storeOptions));
      await new Promise((r) => fake.close(r));
    }
  });
}

export async function signIn(call, username, password) {
  const r = await call('POST', '/api/session', { body: { user: username, password } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  return r.cookie;
}


// Holds the first store query matching re until release() is called; atQuery resolves once that query is waiting.
export function holdQuery(store, re) {
  const query = store.db.query;
  let release;
  let reached;
  const gate = new Promise((resolve) => { release = resolve; });
  const atQuery = new Promise((resolve) => { reached = resolve; });
  let held = false;
  store.db.query = async (sql, params) => {
    if (!held && re.test(sql)) {
      held = true;
      reached();
      await gate;
    }
    return query.call(store.db, sql, params);
  };
  return { atQuery, release, restore: () => { store.db.query = query; } };
}

export const CLEAR_RELAY_HOLD_SQL = /^DELETE FROM relay_timers WHERE phone = \$1 AND relay = \$2$/;
export const RELAY_BUSY_TEXT = 'A live relay check is running on this gate\'s DKS login. Try again in a moment.';


// Gate login as a gate admin with a fresh step-up; returns the PUT /login caller and helpers that read what it saved.
export async function gateLoginAs(store, call, phone) {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, { ...GATE_A, phoneNumber: phone }, 'alice');
  const cookie = await signIn(call, 'alice', PW);
  assert.strictEqual((await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status, 200);
  return {
    cookie,
    login: (body) => call('PUT', `/api/gates/${phone}/login`, { cookie, body }),
    profile: async () => { const g = await dk.getGate(store, phone); return [g.boardModel, g.boardRevision, g.memPlus]; },
    loginEvents: async () => (await dk.listHistory(store, phone)).filter((e) => e.action === 'login').map((e) => e.summary),
  };
}

// Runs fn against the server's webhook module with a receiver that holds its first request until the test releases it.
export function withHeldWebhook(fn) {
  return withServer(async ({ app, store }) => {
    const within = (p, ms) => Promise.race([p.then(() => true), new Promise((resolve) => { setTimeout(() => resolve(false), ms).unref(); })]);
    const received = [];
    let signalHeld;
    let release;
    const held = new Promise((resolve) => { signalHeld = resolve; });
    const released = new Promise((resolve) => { release = resolve; });
    const receiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        if (!received.length) { signalHeld(); await released; }
        received.push(JSON.parse(body).data.n);
        res.end('ok');
      });
    });
    await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
    // The server delivers with the global fetch, which refuses loopback; this public literal is rewritten to the receiver.
    const hookUrl = 'https://8.8.8.8/doorking-test-hook';
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => realFetch(String(input) === hookUrl ? `http://127.0.0.1:${receiver.address().port}/hook` : input, init);
    try {
      await dk.createUser(store, { username: 'alice', password: PW, createdBy: 't' });
      await dk.registerGate(store, GATE_A, 'alice');
      await dk.createWebhook(store, PHONE, { name: 'HA', url: hookUrl, events: ['relay.changed'] }, 'alice', true);
      await app.modules.webhooks.webhooksIdle();
      await fn({ store, webhooks: app.modules.webhooks, received, held, release, within });
    } finally {
      globalThis.fetch = realFetch;
      release();
      await new Promise((r) => receiver.close(r));
    }
  });
}

// --- Single sign-on (OpenID Connect) ---

// A minimal OpenID provider on localhost: discovery, signing key, and a token endpoint that checks PKCE and the client
// secret and signs the ID token (RS256) with the flow's nonce. authorize(url, claims) answers an authorization request
// like a signed-in user would; the result is the callback's query.
export async function mockProvider(issuerPath = '/oidc') {
  const http = await import('node:http');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const codes = new Map();
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const sign = (claims) => {
    const head = `${b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b64(claims)}`;
    return `${head}.${crypto.sign('sha256', Buffer.from(head), privateKey).toString('base64url')}`;
  };
  let issuer = '';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (o, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (url.pathname.endsWith('/.well-known/openid-configuration')) {
      return json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_post'], code_challenge_methods_supported: ['S256'] });
    }
    if (url.pathname.endsWith('/jwks')) return json({ keys: [jwk] });
    if (url.pathname.endsWith('/token')) {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const f = new URLSearchParams(body);
        const c = codes.get(f.get('code'));
        codes.delete(f.get('code'));
        if (!c || f.get('client_secret') !== 'shh' || f.get('redirect_uri') !== c.redirectUri
          || crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') !== c.challenge) return json({ error: 'invalid_grant' }, 400);
        const now = Math.floor(Date.now() / 1000);
        json({ access_token: 'at', token_type: 'Bearer', expires_in: 300,
          id_token: sign({ iss: issuer, aud: 'app-id', iat: now, exp: now + 300, nonce: c.nonce, ...c.claims }) });
      });
      return undefined;
    }
    return json({ error: 'not found' }, 404);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${server.address().port}${issuerPath}`;
  const authorize = (url, claims, { nonce } = {}) => {
    const q = new URL(url).searchParams;
    const code = crypto.randomBytes(8).toString('hex');
    codes.set(code, { claims, nonce: nonce ?? q.get('nonce'), challenge: q.get('code_challenge'), redirectUri: q.get('redirect_uri') });
    return new URLSearchParams({ code, state: q.get('state') });
  };
  return { issuer, authorize, close: () => server.close() };
}
export const provider = (over = {}) => ({ id: 'g-00000001', name: 'Work', issuer: 'https://login.example.com/tenant/v2.0', clientId: 'app-id',
  clientSecret: 'shh', allowedDomains: ['example.com'], autoCreate: false, passwords: true, maxAgeHours: 0, scopePhone: PHONE, ...over });
export const ssoResult = (claims, over = {}) => ({ mode: 'signin', identity: dk.claimsOf({ email_verified: true, ...claims }), ...over });


// Tracker: the server owns each command relay's remembered strike time.
export async function trackerGate(store, call, { pull = true } = {}) {
  await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'admin');
  if (pull) {
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
  }
  const cookie = await signIn(call, 'admin', PW);
  const G = `/api/gates/${GATE_A.phoneNumber}`;
  const relayTimes = async () => {
    const fields = (await call('GET', `${G}/settings`, { cookie })).body.fields;
    return ['relay1Time', 'relay2Time'].map((key) => fields.find((field) => field.key === key).value);
  };
  return {
    cookie, G, relayTimes,
    put: (tracker) => call('PUT', `${G}/prefs`, { cookie, body: { tracker } }),
    settings: (body) => call('PUT', `${G}/settings`, { cookie, body }),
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
  const ten = dk.convertAreaCodeMode(dk.applyResidentEdit(syntheticGate(), { directoryCode: '101', areaCode: '214', phone: '5550101' }), 10);
  return { ...ten, names: dk.namesFromWire(ten.names, dk.NAMES_10_LENGTH) };
}
export const filesOf = (b) => ({ 'names.bin': b.names, 'phone.bin': b.phone, 'cards.bin': b.cards });
export const baseModes = async (store, phone = PHONE) => (await dk.all(store,
  "SELECT DISTINCT area_code_mode FROM gate_files WHERE phone = $1 AND copy = 'base'", [dk.phoneDigits(phone)])).map((r) => r.area_code_mode);
export const workingMode = async (store, phone = PHONE) => (await dk.one(store,
  'SELECT area_code_mode FROM gate_working WHERE phone = $1', [dk.phoneDigits(phone)]))?.area_code_mode;
export const phoneOf101 = async (store) => dk.residentRows(await working(store)).rows.find((r) => r.directoryCode === '101').phone;

export async function endedJob(call, cookie, G) {
  let job = null;
  for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
    job = (await call('GET', `${G}/job`, { cookie })).body;
    if (job.state !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return job;
}

export function holdAfterLoads(store, loads) {
  const query = store.db.query;
  let release;
  let reached;
  const gate = new Promise((resolve) => { release = resolve; });
  const atQuery = new Promise((resolve) => { reached = resolve; });
  let seen = 0;
  let held = false;
  store.db.query = async (sql, params) => {
    if (!held && seen === loads) {
      held = true;
      reached();
      await gate;
    } else if (/^SELECT key, value FROM gate_settings WHERE phone = \$1$/.test(sql)) seen += 1;
    return query.call(store.db, sql, params);
  };
  return { atQuery, release, restore: () => { store.db.query = query; } };
}

export const boardBuffers = (board, areaCodeMode = 255) => ({ names: board['names.bin'], phone: board['phone.bin'], cards: board['cards.bin'], areaCodeMode });
export const residentOn = (bufs, code) => dk.residentRows(bufs).rows.find((r) => r.directoryCode === code);
export const pullLine = (job) => job.log.map((line) => line.replace(/^\S+ [AP]M {2}/, '')).find((line) => line.startsWith('Working copy updated from this pull'));
export const baseBoard = async (store) => {
  const { files, mode } = await dk.readBaseFiles(store, PHONE);
  return { names: files['names.bin'], phone: files['phone.bin'], cards: files['cards.bin'], areaCodeMode: mode };
};
// rcv_out.bin records (no trailer, so in file order) on Oct 20 at 9:mm AM, one per minute.
export const rcv = (...minutes) => Buffer.concat(minutes.map((m) => Buffer.from([0x10, 0x20, 0x09, Number(`0x${m}`), 0x02, 0x30, 0x39, 0, 0xff, 0xff])));

