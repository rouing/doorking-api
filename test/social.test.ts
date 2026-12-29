// Run with: node --test test/social.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as dk from '../index.ts';
import { must } from './helpers/assert.ts';
import { Application } from '../web/app.ts';

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as { database?: Record<string, unknown> };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-social-db-'));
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
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function makeP256KeyPair(): { privatePem: string; publicKey: crypto.KeyObject } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey,
  };
}

function makeRsaKeyPair(): { privatePem: string; publicKey: crypto.KeyObject } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey,
  };
}

function signEs256Jwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKeyPem: string,
): string {
  const enc = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url');
  const input = `${enc(header)}.${enc(payload)}`;
  const sig = crypto.sign('sha256', Buffer.from(input), {
    key: privateKeyPem,
    dsaEncoding: 'ieee-p1363',
  });
  return `${input}.${sig.toString('base64url')}`;
}

function signRs256Jwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKeyPem: string,
): string {
  const enc = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url');
  const input = `${enc(header)}.${enc(payload)}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(input), privateKeyPem);
  return `${input}.${sig.toString('base64url')}`;
}

const publicDns: dk.DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

interface HttpResp {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
  raw: string;
  cookies: string[];
}

function rawHttp(
  port: number,
  method: string,
  reqPath: string,
  opts: {
    host?: string;
    origin?: string;
    cookie?: string;
    bearer?: string;
    body?: unknown;
    rawBody?: string;
    contentType?: string;
    extraHeaders?: Record<string, string>;
  } = {},
): Promise<HttpResp> {
  return new Promise((resolve, reject) => {
    let payload: string | null = null;
    let contentType = opts.contentType;
    if (opts.rawBody !== undefined) {
      payload = opts.rawBody;
    } else if (opts.body !== undefined) {
      payload = JSON.stringify(opts.body);
      contentType ||= 'application/json';
    }
    const headers: Record<string, string | number> = {
      Host: opts.host || `127.0.0.1:${port}`,
      ...(opts.origin !== undefined && { Origin: opts.origin }),
      ...(opts.cookie && { Cookie: opts.cookie }),
      ...(opts.bearer && { Authorization: `Bearer ${opts.bearer}` }),
      ...(contentType && { 'Content-Type': contentType }),
      ...(payload !== null && { 'Content-Length': Buffer.byteLength(payload) }),
      ...(opts.extraHeaders || {}),
    };
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        raw += chunk;
      });
      res.on('end', () => {
        let parsed: Record<string, unknown>;
        try {
          parsed = (
            raw && (raw.startsWith('{') || raw.startsWith('[')) ? JSON.parse(raw) : {}
          ) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          body: parsed,
          raw,
          cookies: res.headers['set-cookie'] || [],
        });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function extractCookie(cookies: string[], name: string): string {
  const prefix = `${name}=`;
  const hit = cookies.find((c) => c.startsWith(prefix));
  return hit ? (hit.split(';')[0] ?? '') : '';
}

function joinCookies(...parts: string[]): string {
  return parts.filter(Boolean).join('; ');
}

function syntheticGate(
  entries: Array<{
    code: string;
    name: string;
    phone?: string;
    area?: string;
    entryCode?: string;
  }> = [],
): Record<string, Buffer> {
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
  const phone = Buffer.alloc(30080, 0xff);
  const cards = Buffer.alloc(32000, 0xff);
  let buffers: dk.BoardBuffers = { names, phone, cards, areaCodeMode: 255 };
  const list = entries.length
    ? entries
    : [{ code: '101', name: 'Smith, J', area: '214', phone: '5550101', entryCode: '4821' }];
  for (const [idx, e] of list.entries()) {
    buffers = dk.addEntry(buffers, {
      directoryCode: e.code,
      name: e.name,
      areaCode: e.area || '214',
      phone: e.phone || '5550101',
      entryCode: e.entryCode || String(4821 + idx),
      securityLevel: 0,
      hidden: false,
      cards: [],
    });
  }
  return { 'names.bin': buffers.names, 'phone.bin': buffers.phone, 'cards.bin': buffers.cards };
}

async function waitFor<T>(
  fn: () => T | undefined | null | Promise<T | undefined | null>,
  timeoutMs = 6000,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('waitFor timed out');
}

interface MockIdpState {
  claims: Record<string, unknown>;
  userinfo: Record<string, unknown>;
  facebookMe: Record<string, unknown>;
  lastNonce: string;
  failDiscovery?: boolean;
}

function createMockIdpFetch(
  state: MockIdpState,
  googleRsa?: { privatePem: string; publicKey: crypto.KeyObject },
): typeof fetch {
  const idpKeys = makeP256KeyPair();
  const publicJwk = {
    ...(idpKeys.publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
    kid: 'mock-kid-1',
    use: 'sig',
    alg: 'ES256',
  };
  const googleJwk = googleRsa
    ? {
        ...(googleRsa.publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
        kid: 'google-rsa-kid-1',
        use: 'sig',
        alg: 'RS256',
      }
    : null;
  return async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    // Google JWKS for native ID token verification
    if (url.includes('googleapis.com/oauth2/v3/certs')) {
      return new Response(JSON.stringify({ keys: googleJwk ? [googleJwk] : [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    // Facebook Graph API
    if (url.includes('graph.facebook.com')) {
      if (url.includes('/oauth/access_token')) {
        return new Response(
          JSON.stringify({ access_token: 'fb-access-tok', token_type: 'bearer' }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      if (url.includes('/me?')) {
        return new Response(JSON.stringify(state.facebookMe), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
    }

    const issuerBase = url.includes('accounts.google.com')
      ? 'https://accounts.google.com'
      : url.includes('9188040d-6c67-4c5b-b112-36a304b66dad')
        ? 'https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0'
        : url.includes('/common/')
          ? 'https://login.microsoftonline.com/{tenantid}/v2.0'
          : url.includes('appleid.apple.com')
            ? 'https://appleid.apple.com'
            : 'https://www.linkedin.com/oauth';

    if (url.endsWith('/.well-known/openid-configuration')) {
      if (state.failDiscovery) {
        return new Response('upstream discovery failed', { status: 503 });
      }
      const origin = new URL(url).origin;
      const prefix = url.includes('linkedin.com')
        ? `${origin}/oauth`
        : url.includes('9188040d-6c67-4c5b-b112-36a304b66dad')
          ? `${origin}/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0`
          : url.includes('/common/')
            ? `${origin}/common/v2.0`
            : origin;
      return new Response(
        JSON.stringify({
          issuer: issuerBase,
          authorization_endpoint: `${prefix}/authorize`,
          token_endpoint: `${prefix}/token`,
          userinfo_endpoint: `${prefix}/userinfo`,
          jwks_uri: `${prefix}/jwks`,
          response_types_supported: ['code'],
          id_token_signing_alg_values_supported: ['ES256'],
          token_endpoint_auth_methods_supported: ['client_secret_post'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/jwks')) {
      return new Response(
        JSON.stringify({ keys: [publicJwk, ...(googleJwk ? [googleJwk] : [])] }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    }
    if (url.endsWith('/token')) {
      const bodyStr =
        init?.body instanceof URLSearchParams
          ? init.body.toString()
          : typeof init?.body === 'string'
            ? init.body
            : '';
      const form = new URLSearchParams(bodyStr);
      const clientId = form.get('client_id') || 'mock-cid';
      const now = Math.floor(Date.now() / 1000);
      const idToken = signEs256Jwt(
        { alg: 'ES256', kid: 'mock-kid-1', typ: 'JWT' },
        {
          iss: issuerBase,
          aud: clientId,
          iat: now,
          exp: now + 300,
          nonce: state.lastNonce,
          ...state.claims,
        },
        idpKeys.privatePem,
      );
      return new Response(
        JSON.stringify({ access_token: 'at-123', token_type: 'Bearer', id_token: idToken }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    }
    if (url.endsWith('/userinfo')) {
      return new Response(JSON.stringify(state.userinfo), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(`Unhandled mock URL: ${url}`, { status: 404 });
  };
}

async function withSocialApp(
  fn: (ctx: {
    app: Application;
    store: dk.Store;
    port: number;
    hubHost: string;
    customHost: string;
    sent: Array<{ from: string; to: string; subject: string; text: string; html?: string }>;
    idp: MockIdpState;
    appleKeys: { privatePem: string; publicKey: crypto.KeyObject };
    googleRsa: { privatePem: string; publicKey: crypto.KeyObject };
    dks: {
      setResidentFiles: (files: Record<string, Buffer>) => void;
      getResidentFiles: () => Record<string, Buffer> | null;
    };
  }) => Promise<void>,
  opts: { extraConfig?: Record<string, unknown> } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-social-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const appleKeys = makeP256KeyPair();
  const googleRsa = makeRsaKeyPair();
  const dksState: { residentFiles: Record<string, Buffer> | null } = { residentFiles: null };

  const fakeDks = http.createServer((req, res) => {
    const action = String(req.headers.soapaction || '');
    if (/\/CheckLogin"$/.test(action)) {
      res.end('<CheckLoginResult>OK</CheckLoginResult>');
      return;
    }
    if (/\/GetRelays"$/.test(action)) {
      res.end('<GetRelaysResult>0000000000000000000</GetRelaysResult>');
      return;
    }
    if (/\/SetRelays"$/.test(action)) {
      res.end('<SetRelaysResult>OK</SetRelaysResult>');
      return;
    }
    if (dksState.residentFiles) {
      if (/\/StartSessionSeries30"$/.test(action)) {
        res.end('<StartSessionSeries30Result>sess-social-1</StartSessionSeries30Result>');
        return;
      }
      if (/\/SendResidentData"$/.test(action)) {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          const files = must(dksState.residentFiles);
          for (const f of ['names', 'phone', 'cards']) {
            const m = new RegExp(`<${f}_bin>([^<]+)</${f}_bin>`).exec(body);
            if (m?.[1]) files[`${f}.bin`] = dk.decodeFileText(m[1]);
          }
          res.end('<SendResidentDataResult>OK</SendResidentDataResult>');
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
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          const match = /<fileType>([^<]+)<\/fileType>/.exec(body);
          const buf = match?.[1] ? must(dksState.residentFiles)[match[1]] : undefined;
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
    res.statusCode = 500;
    res.end('fake DKS error');
  });
  await new Promise<void>((r) => fakeDks.listen(0, '127.0.0.1', r));
  const dksPort = (fakeDks.address() as net.AddressInfo).port;
  const port = await freePort();
  const hubHost = 'hub.example.com';
  const customHost = 'gate-b.example.com';

  const idp: MockIdpState = {
    claims: {
      sub: 'default-sub',
      email: 'default@example.com',
      email_verified: true,
      name: 'Default',
    },
    userinfo: {},
    facebookMe: { id: 'fb-default-sub', name: 'FB User' },
    lastNonce: '',
  };

  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: {
        port,
        publicHost: hubHost,
        customDomains: { enabled: true, requireTxt: false, cnameTarget: hubHost },
      },
      dks: { url: `http://127.0.0.1:${dksPort}/DkWebService.asmx` },
      email: { from: 'noreply@example.com', host: '127.0.0.1' },
      socialLogin: {
        enabled: true,
        providers: [
          {
            id: 'google',
            kind: 'google',
            name: 'Google',
            clientId: 'goog-web-cid',
            clientSecret: 'goog-sec',
            allowEmailAutoLink: true,
            nativeGoogle: true,
          },
          {
            id: 'ms-consumers',
            kind: 'microsoft',
            name: 'Microsoft',
            clientId: 'ms-cid',
            clientSecret: 'ms-sec',
            tenant: 'consumers',
            allowEmailAutoLink: true,
          },
          {
            id: 'ms-common',
            kind: 'microsoft',
            name: 'Microsoft Common',
            clientId: 'ms-common-cid',
            clientSecret: 'ms-common-sec',
            tenant: 'common',
            allowEmailAutoLink: true,
          },
          {
            id: 'apple',
            kind: 'apple',
            name: 'Apple',
            clientId: 'com.example.web',
            teamId: 'TEAM123456',
            keyId: 'KEY1234567',
            privateKey: appleKeys.privatePem,
            allowEmailAutoLink: false,
          },
          {
            id: 'facebook',
            kind: 'facebook',
            name: 'Facebook',
            clientId: 'fb-cid',
            clientSecret: 'fb-sec',
            graphVersion: 'v24.0',
            allowEmailAutoLink: true,
          },
          {
            id: 'linkedin',
            kind: 'linkedin',
            name: 'LinkedIn',
            clientId: 'li-cid',
            clientSecret: 'li-sec',
            allowEmailAutoLink: false,
          },
        ],
      },
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      ...(opts.extraConfig || {}),
    }),
    { mode: 0o600 },
  );

  const sent: Array<{ from: string; to: string; subject: string; text: string; html?: string }> =
    [];
  const mailer: dk.Mailer = {
    async sendMail(m) {
      sent.push(m);
    },
  };
  const config = dk.loadConfig({ file, env: {}, args: [] });
  const app = new Application({
    config,
    cameras: dk.createCameraRunner({}),
    mailer,
    storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
    socialFlowsOptions: {
      customFetch: createMockIdpFetch(idp, googleRsa),
      dnsLookup: publicDns,
    },
  });
  const origLog = console.log;
  console.log = () => {};
  try {
    await app.start();
  } finally {
    console.log = origLog;
  }
  const store = app.db();

  try {
    await fn({
      app,
      store,
      port,
      hubHost,
      customHost,
      sent,
      idp,
      appleKeys,
      googleRsa,
      dks: {
        setResidentFiles: (files) => {
          dksState.residentFiles = { ...files };
        },
        getResidentFiles: () => dksState.residentFiles,
      },
    });
  } finally {
    await app.stop();
    await new Promise<void>((r) => fakeDks.close(() => r()));
    const tmpStore = await dk.openStore({
      connection: TEST_DB,
      keyFile: path.join(dir, 'key'),
      schema,
    });
    try {
      await tmpStore.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await dk.closeStore(tmpStore);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function seedGate(
  store: dk.Store,
  phone: string,
  addedBy: string,
  prefs: Record<string, unknown> = {},
) {
  await dk.run(
    store,
    `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, verified, system_family)
     VALUES ($1, $2, 'dks-user', $3, $4, now(), true, 'series30')`,
    [phone, dk.encrypt(store, '1234'), dk.encrypt(store, 'dks-pass'), addedBy],
  );
  if (Object.keys(prefs).length) {
    await dk.setPrefs(store, phone, prefs);
  }
}

async function grantResidentRole(store: dk.Store, phone: string, username: string, by = 'setup') {
  await dk.run(
    store,
    `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
     VALUES ($1, $2, 'resident', $3, now())
     ON CONFLICT (phone, username) DO UPDATE SET role = 'resident'`,
    [phone, username, by],
  );
}

async function linkUnit(
  store: dk.Store,
  phone: string,
  username: string,
  code: string,
  email: string,
) {
  await dk.run(
    store,
    `INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
     VALUES ($1, $2, $3, true, $4, 'setup', now())
     ON CONFLICT (phone, code) DO UPDATE SET enabled = true, username = EXCLUDED.username, email = EXCLUDED.email`,
    [phone, dk.noteKey(code), email, username],
  );
}

async function seedUser(
  store: dk.Store,
  username: string,
  email: string,
  password = 'Correct Horse Battery 1!',
) {
  await dk.createUser(store, {
    username,
    password,
    email,
    createdBy: 'setup',
    mustChangePassword: false,
  });
  await dk.confirmEmail(store, username, email);
}

// Helper to complete a web social login or link flow through start -> begin -> callback -> finish
async function runWebSocialFlow(
  port: number,
  host: string,
  startPath: '/api/social/start' | '/api/me/social/start',
  startBody: Record<string, unknown>,
  idp: MockIdpState,
  opts: {
    hubHost?: string;
    sidCookie?: string;
    returnToCookie?: string;
    usePostCallback?: boolean;
    postOrigin?: string;
    postExtraForm?: Record<string, string>;
    tamperInitCookie?: boolean;
  } = {},
) {
  const hubHost = opts.hubHost || host;
  const startRes = await rawHttp(port, 'POST', startPath, {
    host,
    origin: `https://${host}`,
    cookie: opts.sidCookie,
    body: startBody,
  });
  if (startRes.status !== 200) return { stage: 'start' as const, startRes };
  const initCookie = extractCookie(startRes.cookies, 'dk_social_init');
  assert.ok(initCookie, 'start must set dk_social_init cookie');
  const beginUrl = new URL(String(startRes.body.url));
  assert.equal(beginUrl.host, hubHost, 'begin URL must target hub host');

  const beginRes = await rawHttp(port, 'GET', `${beginUrl.pathname}${beginUrl.search}`, {
    host: hubHost,
  });
  assert.equal(beginRes.status, 302, 'begin must redirect to IdP');
  const flowCookie = extractCookie(beginRes.cookies, 'dk_social_flow');
  assert.ok(flowCookie, 'begin must set dk_social_flow cookie');
  const idpUrl = new URL(String(beginRes.headers.location));
  const state = must(idpUrl.searchParams.get('state'));
  idp.lastNonce = idpUrl.searchParams.get('nonce') || '';
  assert.ok(state);
  const providerId = String(startBody.provider);

  let cbRes: HttpResp;
  if (opts.usePostCallback) {
    const form = new URLSearchParams({
      code: 'auth-code-123',
      state,
      ...(opts.postExtraForm || {}),
    });
    cbRes = await rawHttp(port, 'POST', `/api/social/${providerId}/callback`, {
      host: hubHost,
      origin: opts.postOrigin,
      cookie: flowCookie,
      rawBody: form.toString(),
      contentType: 'application/x-www-form-urlencoded',
    });
  } else {
    cbRes = await rawHttp(
      port,
      'GET',
      `/api/social/${providerId}/callback?code=auth-code-123&state=${encodeURIComponent(state)}`,
      {
        host: hubHost,
        cookie: flowCookie,
      },
    );
  }
  assert.equal(cbRes.status, 303, `callback expected 303, got ${cbRes.status}: ${cbRes.raw}`);
  const finishLoc = new URL(String(cbRes.headers.location));
  assert.equal(finishLoc.host, host, 'callback must redirect back to returnHost');
  if (finishLoc.pathname !== '/api/social/finish') {
    return { stage: 'callback-error' as const, startRes, beginRes, cbRes, redirectUrl: finishLoc };
  }

  const finishCookie = joinCookies(
    opts.tamperInitCookie ? 'dk_social_init=wrong-cookie-value' : initCookie,
    opts.returnToCookie || '',
  );
  const finishRes = await rawHttp(port, 'GET', `${finishLoc.pathname}${finishLoc.search}`, {
    host,
    cookie: finishCookie,
  });
  return {
    stage: 'finish' as const,
    startRes,
    beginRes,
    cbRes,
    finishRes,
    beginPath: `${beginUrl.pathname}${beginUrl.search}`,
    finishPath: `${finishLoc.pathname}${finishLoc.search}`,
    sidCookie: extractCookie(finishRes.cookies, 'sid'),
  };
}

// ---------------------------------------------------------------------------
// 1. Config Validation, Defaults & Secret Redaction
// ---------------------------------------------------------------------------
test('1. socialLogin config schema validation, forced allowEmailAutoLink=false, Apple EC P-256 key checks & redaction', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-social-cfg-'));
  try {
    const p256 = makeP256KeyPair();
    const rsaPem = makeRsaKeyPair().privatePem;
    const keyFile = path.join(dir, 'apple.p8');
    fs.writeFileSync(keyFile, p256.privatePem, { mode: 0o600 });

    const f0 = path.join(dir, 'c0.json');
    fs.writeFileSync(f0, JSON.stringify({}), { mode: 0o600 });
    const cfg0 = dk.loadConfig({ file: f0, env: {}, args: [] });
    assert.deepEqual(cfg0.socialLogin, { enabled: false, providers: [] });

    const f1 = path.join(dir, 'c1.json');
    fs.writeFileSync(
      f1,
      JSON.stringify({
        socialLogin: {
          enabled: true,
          providers: [
            { id: 'g', kind: 'google', clientId: 'cid-g', clientSecret: 'sec-g' },
            {
              id: 'ms-c',
              kind: 'microsoft',
              clientId: 'cid-mc',
              clientSecret: 'sec-mc',
              tenant: 'common',
              allowEmailAutoLink: true,
            },
            {
              id: 'fb',
              kind: 'facebook',
              clientId: 'cid-fb',
              clientSecret: 'sec-fb',
              allowEmailAutoLink: true,
            },
            {
              id: 'ap',
              kind: 'apple',
              clientId: 'com.app.web',
              teamId: 'T123456789',
              keyId: 'K123456789',
              privateKeyPath: 'apple.p8',
            },
            { id: 'li', kind: 'linkedin', clientId: 'cid-li', clientSecret: 'sec-li' },
          ],
        },
      }),
      { mode: 0o600 },
    );
    const cfg1 = dk.loadConfig({ file: f1, env: {}, args: [] });
    assert.equal(cfg1.socialLogin.enabled, true);
    assert.equal(cfg1.socialLogin.providers.length, 5);
    const byId = new Map(cfg1.socialLogin.providers.map((p) => [p.id, p]));
    assert.equal(must(byId.get('g')).allowEmailAutoLink, true);
    assert.equal(must(byId.get('g')).pkce, true);
    assert.equal(
      must(byId.get('ms-c')).allowEmailAutoLink,
      false,
      'Microsoft common MUST force allowEmailAutoLink=false',
    );
    assert.equal(
      must(byId.get('fb')).allowEmailAutoLink,
      false,
      'Facebook MUST force allowEmailAutoLink=false',
    );
    assert.equal(must(byId.get('fb')).graphVersion, 'v24.0');
    assert.equal(must(byId.get('ap')).pkce, false);
    assert.ok(must(byId.get('ap')).privateKey?.includes('BEGIN PRIVATE KEY'));
    assert.equal(must(byId.get('li')).pkce, false);

    // maskedConfig redacts secrets
    const redacted = JSON.stringify(dk.maskedConfig(cfg1));
    assert.ok(!redacted.includes('sec-g'), 'clientSecret must be redacted');
    assert.ok(!redacted.includes('BEGIN PRIVATE KEY'), 'Apple privateKey must be redacted');

    // Duplicate provider id rejected
    const fDup = path.join(dir, 'cdup.json');
    fs.writeFileSync(
      fDup,
      JSON.stringify({
        socialLogin: {
          enabled: true,
          providers: [
            { id: 'dup', kind: 'google', clientId: 'a', clientSecret: 'b' },
            { id: 'dup', kind: 'linkedin', clientId: 'c', clientSecret: 'd' },
          ],
        },
      }),
      { mode: 0o600 },
    );
    assert.throws(() => dk.loadConfig({ file: fDup, env: {}, args: [] }), /duplicate/i);

    // Invalid Apple RSA key rejected (must be EC prime256v1)
    const fRsa = path.join(dir, 'crsa.json');
    fs.writeFileSync(
      fRsa,
      JSON.stringify({
        socialLogin: {
          enabled: true,
          providers: [
            {
              id: 'ap',
              kind: 'apple',
              clientId: 'com.app.web',
              teamId: 'T123456789',
              keyId: 'K123456789',
              privateKey: rsaPem,
            },
          ],
        },
      }),
      { mode: 0o600 },
    );
    assert.throws(() => dk.loadConfig({ file: fRsa, env: {}, args: [] }), /EC|prime256v1|P-256/i);

    // Bad graphVersion rejected
    const fGraph = path.join(dir, 'cgraph.json');
    fs.writeFileSync(
      fGraph,
      JSON.stringify({
        socialLogin: {
          enabled: true,
          providers: [
            { id: 'fb', kind: 'facebook', clientId: 'a', clientSecret: 'b', graphVersion: '24.0' },
          ],
        },
      }),
      { mode: 0o600 },
    );
    assert.throws(() => dk.loadConfig({ file: fGraph, env: {}, args: [] }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. All 5 Providers Protocol Adapters
// ---------------------------------------------------------------------------
test('2. all 5 provider protocol adapters (Apple ES256 & form_post, Facebook appsecret_proof, Microsoft consumers/common, LinkedIn, Google)', async () => {
  const appleKeys = makeP256KeyPair();

  // 2a. Apple client_secret JWT minting + ES256 verification
  const appleProv: dk.SocialProviderConfig = {
    id: 'apple',
    kind: 'apple',
    name: 'Apple',
    clientId: 'com.example.web',
    clientSecret: '',
    teamId: 'TEAM123456',
    keyId: 'KEY9876543',
    privateKey: appleKeys.privatePem,
    pkce: false,
    allowEmailAutoLink: false,
    nativeGoogle: false,
  };
  const appleJwt = dk.mintAppleClientSecret(appleProv, 1_700_000_000_000);
  const [rawH, rawP, rawS] = appleJwt.split('.');
  const hB64 = must(rawH);
  const pB64 = must(rawP);
  const sB64 = must(rawS);
  const hdr = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8')) as {
    alg: string;
    kid: string;
  };
  const pay = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8')) as {
    iss: string;
    sub: string;
    aud: string;
    exp: number;
    iat: number;
  };
  assert.equal(hdr.alg, 'ES256');
  assert.equal(hdr.kid, 'KEY9876543');
  assert.equal(pay.iss, 'TEAM123456');
  assert.equal(pay.sub, 'com.example.web');
  assert.equal(pay.aud, 'https://appleid.apple.com');
  assert.equal(pay.exp - pay.iat, 300);
  const sigValid = crypto.verify(
    'sha256',
    Buffer.from(`${hB64}.${pB64}`),
    { key: appleKeys.publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(sB64, 'base64url'),
  );
  assert.equal(sigValid, true, 'Apple ES256 client_secret signature must verify');

  // 2b. Facebook: OAuth URL + POST form token exchange + appsecret_proof HMAC + missing email
  const fbCalls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];
  const fbFetch: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method || 'GET';
    const hdrs = new Headers(init?.headers);
    fbCalls.push({
      url,
      method,
      body: typeof init?.body === 'string' ? init.body : undefined,
      auth: hdrs.get('authorization') || undefined,
    });
    if (url.includes('/oauth/access_token')) {
      return new Response(JSON.stringify({ access_token: 'fb-tok-xyz', token_type: 'bearer' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/me?')) {
      const u = new URL(url);
      const expectedProof = crypto
        .createHmac('sha256', 'fb-secret')
        .update('fb-tok-xyz')
        .digest('hex');
      assert.equal(
        u.searchParams.get('appsecret_proof'),
        expectedProof,
        'Facebook must send valid appsecret_proof',
      );
      assert.equal(
        hdrs.get('authorization'),
        'Bearer fb-tok-xyz',
        'Facebook must send Bearer Authorization header',
      );
      return new Response(JSON.stringify({ id: 'fb-user-99', name: 'FB Resident' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  };
  const fbFlows = new dk.SocialFlows({ customFetch: fbFetch, dnsLookup: publicDns });
  const fbProv: dk.SocialProviderConfig = {
    id: 'facebook',
    kind: 'facebook',
    name: 'Facebook',
    clientId: 'fb-cid',
    clientSecret: 'fb-secret',
    graphVersion: 'v24.0',
    pkce: true,
    allowEmailAutoLink: false,
    nativeGoogle: false,
  };
  const fbStart = await dk.startSocialFlow(fbFlows, fbProv, {
    redirectUri: 'https://hub.example.com/api/social/facebook/callback',
    mode: 'signin',
    returnHost: 'hub.example.com',
    hostGatePhone: null,
    initBindingHash: dk.hashSocialBinding('init-1'),
  });
  const fbUrl = new URL(fbStart.url);
  assert.equal(fbUrl.origin, 'https://www.facebook.com');
  assert.equal(fbUrl.pathname, '/v24.0/dialog/oauth');
  assert.equal(fbUrl.searchParams.get('scope'), 'public_profile,email');
  assert.equal(fbUrl.searchParams.get('code_challenge_method'), 'S256');
  const fbRes = await dk.finishSocialFlow(fbFlows, fbProv, {
    code: 'fb-code',
    state: fbStart.state,
    cookieBinding: fbStart.cookieBinding,
  });
  assert.equal(fbRes.identity.subject, 'fb-user-99');
  assert.equal(fbRes.identity.email, '', 'Facebook missing email must map to empty string');
  assert.equal(fbRes.identity.emailVerified, null, 'Facebook emailVerified must be null');
  assert.equal(must(fbCalls[0]).method, 'POST', 'Facebook token exchange must be POST');
  assert.ok(
    must(fbCalls[0]).body?.includes('code_verifier='),
    'Facebook token exchange must include PKCE code_verifier',
  );

  // 2c. Google, Microsoft consumers & common, Apple form_post user JSON, and LinkedIn userinfo fallback
  const idpState: MockIdpState = { claims: {}, userinfo: {}, facebookMe: {}, lastNonce: '' };
  const oidcFlows = new dk.SocialFlows({
    customFetch: createMockIdpFetch(idpState),
    dnsLookup: publicDns,
  });
  const baseStartOpts = {
    mode: 'signin' as const,
    returnHost: 'hub.example.com',
    hostGatePhone: null,
    initBindingHash: dk.hashSocialBinding('init-oidc'),
  };

  // Google OIDC: no hd, PKCE, email_verified === true
  const googProv: dk.SocialProviderConfig = {
    id: 'google',
    kind: 'google',
    name: 'Google',
    clientId: 'goog-cid',
    clientSecret: 'goog-sec',
    pkce: true,
    allowEmailAutoLink: true,
    nativeGoogle: true,
  };
  const gStart = await dk.startSocialFlow(oidcFlows, googProv, {
    ...baseStartOpts,
    redirectUri: 'https://hub.example.com/api/social/google/callback',
  });
  const googAuthUrl = new URL(gStart.url);
  assert.equal(googAuthUrl.searchParams.get('hd'), null, 'Google social must NOT set hd parameter');
  assert.equal(googAuthUrl.searchParams.get('code_challenge_method'), 'S256');
  idpState.lastNonce = must(googAuthUrl.searchParams.get('nonce'));
  idpState.claims = { sub: 'g-1', email: 'g@example.com', email_verified: true, name: 'G User' };
  const gRes = await dk.finishSocialFlow(oidcFlows, googProv, {
    code: 'c1',
    state: gStart.state,
    cookieBinding: gStart.cookieBinding,
  });
  assert.equal(gRes.identity.subject, 'g-1');
  assert.equal(gRes.identity.email, 'g@example.com');
  assert.equal(gRes.identity.emailVerified, true);

  // Microsoft consumers: xms_edov='1' + preferred_username fallback
  const msConsProv: dk.SocialProviderConfig = {
    id: 'ms-cons',
    kind: 'microsoft',
    name: 'Microsoft',
    clientId: 'ms-cid',
    clientSecret: 'ms-sec',
    tenant: 'consumers',
    pkce: true,
    allowEmailAutoLink: true,
    nativeGoogle: false,
  };
  const msStart = await dk.startSocialFlow(oidcFlows, msConsProv, {
    ...baseStartOpts,
    redirectUri: 'https://hub.example.com/api/social/ms-cons/callback',
  });
  idpState.lastNonce = must(new URL(msStart.url).searchParams.get('nonce'));
  idpState.claims = {
    sub: 'ms-sub-1',
    preferred_username: 'msuser@outlook.com',
    xms_edov: '1',
    name: 'MS User',
  };
  const msRes = await dk.finishSocialFlow(oidcFlows, msConsProv, {
    code: 'c2',
    state: msStart.state,
    cookieBinding: msStart.cookieBinding,
  });
  assert.equal(msRes.identity.email, 'msuser@outlook.com');
  assert.equal(msRes.identity.emailVerified, true);

  // Microsoft common: valid UUID tid -> succeeds with emailVerified=false; non-UUID tid -> rejected!
  const msCommProv: dk.SocialProviderConfig = {
    id: 'ms-comm',
    kind: 'microsoft',
    name: 'Microsoft Common',
    clientId: 'msc-cid',
    clientSecret: 'msc-sec',
    tenant: 'common',
    pkce: true,
    allowEmailAutoLink: false,
    nativeGoogle: false,
  };
  const tid = '11111111-2222-3333-4444-555555555555';
  const mscStart = await dk.startSocialFlow(oidcFlows, msCommProv, {
    ...baseStartOpts,
    redirectUri: 'https://hub.example.com/api/social/ms-comm/callback',
  });
  idpState.lastNonce = must(new URL(mscStart.url).searchParams.get('nonce'));
  idpState.claims = {
    iss: `https://login.microsoftonline.com/${tid}/v2.0`,
    tid,
    sub: 'msc-sub-1',
    email: 'work@contoso.com',
    xms_edov: true,
  };
  const mscRes = await dk.finishSocialFlow(oidcFlows, msCommProv, {
    code: 'c3',
    state: mscStart.state,
    cookieBinding: mscStart.cookieBinding,
  });
  assert.equal(mscRes.identity.email, 'work@contoso.com');
  assert.equal(
    mscRes.identity.emailVerified,
    false,
    'Microsoft common must NEVER treat email as verified for auto-link',
  );

  const mscBadStart = await dk.startSocialFlow(oidcFlows, msCommProv, {
    ...baseStartOpts,
    redirectUri: 'https://hub.example.com/api/social/ms-comm/callback',
  });
  idpState.lastNonce = must(new URL(mscBadStart.url).searchParams.get('nonce'));
  idpState.claims = {
    iss: 'https://login.microsoftonline.com/not-a-uuid/v2.0',
    tid: 'not-a-uuid',
    sub: 'msc-sub-2',
    email: 'bad@contoso.com',
  };
  await assert.rejects(
    () =>
      dk.finishSocialFlow(oidcFlows, msCommProv, {
        code: 'c4',
        state: mscBadStart.state,
        cookieBinding: mscBadStart.cookieBinding,
      }),
    /tenant|tid|issuer/i,
  );

  // Apple OIDC: response_mode=form_post, string 'true' for email_verified & is_private_email, parses user JSON safely
  const apStart = await dk.startSocialFlow(oidcFlows, appleProv, {
    ...baseStartOpts,
    redirectUri: 'https://hub.example.com/api/social/apple/callback',
  });
  const appleAuthUrl = new URL(apStart.url);
  assert.equal(appleAuthUrl.searchParams.get('response_mode'), 'form_post');
  assert.equal(appleAuthUrl.searchParams.get('scope'), 'name email');
  idpState.lastNonce = must(appleAuthUrl.searchParams.get('nonce'));
  idpState.claims = {
    sub: 'apple-sub-1',
    email: 'hidden@privaterelay.appleid.com',
    email_verified: 'true',
    is_private_email: 'true',
  };
  const apRes = await dk.finishSocialFlow(oidcFlows, appleProv, {
    code: 'c5',
    state: apStart.state,
    cookieBinding: apStart.cookieBinding,
    appleUserJson: JSON.stringify({ name: { firstName: 'Jane', lastName: 'Apple' } }),
  });
  assert.equal(apRes.identity.subject, 'apple-sub-1');
  assert.equal(apRes.identity.emailVerified, true);
  assert.equal(apRes.identity.isPrivateEmail, true);
  assert.equal(apRes.identity.name, 'Jane Apple');

  // Oversized user JSON (>2048 bytes) is safely ignored
  const apStart2 = await dk.startSocialFlow(oidcFlows, appleProv, {
    ...baseStartOpts,
    redirectUri: 'https://hub.example.com/api/social/apple/callback',
  });
  idpState.lastNonce = must(new URL(apStart2.url).searchParams.get('nonce'));
  const apRes2 = await dk.finishSocialFlow(oidcFlows, appleProv, {
    code: 'c5b',
    state: apStart2.state,
    cookieBinding: apStart2.cookieBinding,
    appleUserJson: JSON.stringify({ name: { firstName: 'A'.repeat(2100) } }),
  });
  assert.equal(apRes2.identity.name, '');

  // LinkedIn OIDC: ClientSecretPost, no PKCE, falls back to userinfo when email omitted from ID token
  const liProv: dk.SocialProviderConfig = {
    id: 'linkedin',
    kind: 'linkedin',
    name: 'LinkedIn',
    clientId: 'li-cid',
    clientSecret: 'li-sec',
    pkce: false,
    allowEmailAutoLink: false,
    nativeGoogle: false,
  };
  const liStart = await dk.startSocialFlow(oidcFlows, liProv, {
    ...baseStartOpts,
    redirectUri: 'https://hub.example.com/api/social/linkedin/callback',
  });
  const liAuthUrl = new URL(liStart.url);
  assert.equal(liAuthUrl.searchParams.get('code_challenge'), null, 'LinkedIn PKCE defaults off');
  idpState.lastNonce = must(liAuthUrl.searchParams.get('nonce'));
  idpState.claims = { sub: 'li-sub-1' };
  idpState.userinfo = {
    sub: 'li-sub-1',
    email: 'li@example.com',
    email_verified: true,
    name: 'LI Resident',
  };
  const liRes = await dk.finishSocialFlow(oidcFlows, liProv, {
    code: 'c6',
    state: liStart.state,
    cookieBinding: liStart.cookieBinding,
  });
  assert.equal(liRes.identity.subject, 'li-sub-1');
  assert.equal(liRes.identity.email, 'li@example.com');
  assert.equal(liRes.identity.emailVerified, true);
  assert.equal(liRes.identity.name, 'LI Resident');
});

// ---------------------------------------------------------------------------
// 3, 4, 5, 6, 7. Hybrid Admin+Resident Isolation, Staff-Only Rejection, Escalation Blocking,
//    Mint-Bearer Inheritance, Per-Gate Opt-Out & Live Role Promotion + SSE Termination
// ---------------------------------------------------------------------------
test('3-7. hybrid isolation, staff-only refusal, escalation blocking, mint-bearer, allowSocialLogin opt-out & live promotion SSE close', async () => {
  await withSocialApp(async ({ store, port, hubHost, idp }) => {
    const GATE_A = '5550101';
    const GATE_B = '5550202';

    await seedUser(store, 'superadmin', 'super@example.com');
    await seedUser(store, 'staffonly', 'staffonly@example.com');
    await seedUser(store, 'hybrid', 'hybrid@example.com');
    await seedUser(store, 'pureres', 'pureres@example.com');

    await seedGate(store, GATE_A, 'superadmin', {
      gateConfig: { siteName: 'Gate A Staff' },
      residentPortal: { enabled: true, allowSocialLogin: true },
    });
    await seedGate(store, GATE_B, 'superadmin', {
      gateConfig: { siteName: 'Gate B Community' },
      residentPortal: { enabled: true, allowSocialLogin: true },
    });

    await dk.applyPull(
      store,
      GATE_A,
      syntheticGate([{ code: '101', name: 'Hybrid Unit A', phone: '5551111' }]),
      255,
    );
    await dk.applyPull(
      store,
      GATE_B,
      syntheticGate([
        { code: '201', name: 'Hybrid Unit B', phone: '5552222' },
        { code: '202', name: 'Pure Unit B', phone: '5553333' },
      ]),
      255,
    );

    await dk.grantAccess(store, GATE_A, 'superadmin', 'admin', 'setup');
    await dk.grantAccess(store, GATE_B, 'superadmin', 'admin', 'setup');
    await dk.grantAccess(store, GATE_A, 'staffonly', 'admin', 'setup');
    // Hybrid user: admin on Gate A (AND owns a unit on Gate A!) + resident on Gate B
    await dk.grantAccess(store, GATE_A, 'hybrid', 'admin', 'setup');
    await linkUnit(store, GATE_A, 'hybrid', '101', 'hybrid@example.com');
    await grantResidentRole(store, GATE_B, 'hybrid', 'setup');
    await linkUnit(store, GATE_B, 'hybrid', '201', 'hybrid@example.com');
    // Pure resident on Gate B
    await grantResidentRole(store, GATE_B, 'pureres', 'setup');
    await linkUnit(store, GATE_B, 'pureres', '202', 'pureres@example.com');

    // 3a. Staff-only user social login -> refused (both unlinked auto-link and pre-linked identity)!
    idp.claims = { sub: 'sub-staff', email: 'staffonly@example.com', email_verified: true };
    const staffAutoAttempt = await runWebSocialFlow(
      port,
      hubHost,
      '/api/social/start',
      { provider: 'google' },
      idp,
    );
    assert.equal(staffAutoAttempt.stage, 'finish');
    assert.equal(staffAutoAttempt.finishRes.status, 303);
    assert.equal(staffAutoAttempt.sidCookie, '');
    await dk.linkSocialIdentity(store, {
      provider: 'google',
      subject: 'sub-staff',
      username: 'staffonly',
      email: 'staffonly@example.com',
    });
    const staffLinkedAttempt = await runWebSocialFlow(
      port,
      hubHost,
      '/api/social/start',
      { provider: 'google' },
      idp,
    );
    assert.equal(staffLinkedAttempt.stage, 'finish');
    assert.equal(staffLinkedAttempt.finishRes.status, 303);
    assert.equal(staffLinkedAttempt.sidCookie, '');
    assert.ok(
      decodeURIComponent(String(staffLinkedAttempt.finishRes.headers.location)).includes(
        'Resident Portal',
      ),
    );

    // 3b. Hybrid user email auto-link -> REFUSED (must link manually from full session!)
    idp.claims = { sub: 'sub-hybrid-g', email: 'hybrid@example.com', email_verified: true };
    const hybridAutoAttempt = await runWebSocialFlow(
      port,
      hubHost,
      '/api/social/start',
      { provider: 'google' },
      idp,
    );
    assert.equal(hybridAutoAttempt.stage, 'finish');
    assert.equal(hybridAutoAttempt.finishRes.status, 303);
    assert.equal(hybridAutoAttempt.sidCookie, '');
    assert.ok(
      decodeURIComponent(String(hybridAutoAttempt.finishRes.headers.location)).includes(
        'link this social login in Account Settings',
      ),
    );

    // 3c. Hybrid user signs in with password (full session), requires step-up, then manually links Google
    const hybridLogin = await rawHttp(port, 'POST', '/api/session', {
      host: hubHost,
      origin: `https://${hubHost}`,
      body: { user: 'hybrid', password: 'Correct Horse Battery 1!' },
    });
    assert.equal(hybridLogin.status, 200);
    const hybridFullSid = extractCookie(hybridLogin.cookies, 'sid');
    // Without step-up, hybrid link start is refused with 403
    const unsteppedLink = await rawHttp(port, 'POST', '/api/me/social/start', {
      host: hubHost,
      origin: `https://${hubHost}`,
      cookie: hybridFullSid,
      body: { provider: 'google' },
    });
    assert.equal(unsteppedLink.status, 403);
    // After step-up, hybrid link succeeds
    const hybridStepUp = await rawHttp(port, 'POST', '/api/me/step-up', {
      host: hubHost,
      origin: `https://${hubHost}`,
      cookie: hybridFullSid,
      body: { password: 'Correct Horse Battery 1!' },
    });
    assert.equal(hybridStepUp.status, 200);
    const linkFlow = await runWebSocialFlow(
      port,
      hubHost,
      '/api/me/social/start',
      { provider: 'google' },
      idp,
      { sidCookie: hybridFullSid },
    );
    assert.equal(linkFlow.stage, 'finish');
    assert.equal(linkFlow.finishRes.status, 303);
    assert.equal(linkFlow.finishRes.headers.location, '/#social-linked=google');

    // 3d. Hybrid user signs in with Google -> social_resident session
    const hybridSocial = await runWebSocialFlow(
      port,
      hubHost,
      '/api/social/start',
      { provider: 'google' },
      idp,
    );
    assert.equal(hybridSocial.stage, 'finish');
    assert.equal(hybridSocial.finishRes.status, 200);
    const hybridSocialSid = hybridSocial.sidCookie;
    assert.ok(hybridSocialSid, 'must receive social_resident sid cookie');

    const sessRes = await rawHttp(port, 'GET', '/api/session', {
      host: hubHost,
      cookie: hybridSocialSid,
    });
    assert.equal(sessRes.status, 200);
    assert.equal(sessRes.body.authClass, 'social_resident');
    assert.equal(sessRes.body.accountSecurityLocked, true);
    assert.equal(sessRes.body.hasHiddenStaffGates, true);
    assert.equal(sessRes.body.isResidentOnly, true);
    assert.equal((sessRes.body.gate as { phoneNumber: string }).phoneNumber, GATE_B);

    // Gate A is completely invisible & inaccessible (both admin routes AND portal routes!)
    const gatesRes = await rawHttp(port, 'GET', '/api/gates', {
      host: hubHost,
      cookie: hybridSocialSid,
    });
    assert.equal(gatesRes.status, 200);
    const listedGates = (gatesRes.body.gates as Array<{ phoneNumber: string }>).map(
      (g) => g.phoneNumber,
    );
    assert.deepEqual(
      listedGates,
      [GATE_B],
      'Gate A must be invisible to hybrid social_resident session',
    );

    assert.equal(
      (
        await rawHttp(port, 'PUT', '/api/session/gate', {
          host: hubHost,
          origin: `https://${hubHost}`,
          cookie: hybridSocialSid,
          body: { phoneNumber: GATE_A },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await rawHttp(port, 'GET', `/api/gates/${GATE_A}/residents`, {
          host: hubHost,
          cookie: hybridSocialSid,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await rawHttp(port, 'GET', `/api/portal/gates/${GATE_A}/me`, {
          host: hubHost,
          cookie: hybridSocialSid,
        })
      ).status,
      403,
      'hybrid MUST get 403 on Gate A portal even though they own a unit on Gate A',
    );
    assert.equal(
      (
        await rawHttp(port, 'GET', `/api/portal/gates/${GATE_B}/me`, {
          host: hubHost,
          cookie: hybridSocialSid,
        })
      ).status,
      200,
    );

    // 4. Credential escalation blocking + side-effect isolation on hybrid social_resident
    const blockedCalls: Array<[string, string, Record<string, unknown>?]> = [
      ['PUT', '/api/me', { email: 'evil@example.com' }],
      ['PUT', '/api/me', { notifyAlerts: false }],
      ['PUT', '/api/me', { alertPrefs: { adminAudit: { email: false, push: false } } }],
      [
        'PUT',
        '/api/me/password',
        { currentPassword: 'Correct Horse Battery 1!', newPassword: 'New Password 123!' },
      ],
      ['POST', '/api/me/email/resend', {}],
      ['GET', '/api/me/passkeys'],
      ['POST', '/api/me/passkeys/options', {}],
      ['GET', '/api/me/biometric-keys'],
      ['GET', '/api/me/sso'],
      ['POST', '/api/me/step-up', { password: 'Correct Horse Battery 1!' }],
      [
        'POST',
        '/api/gates',
        { phoneNumber: '5559999', masterCode: '1234', user: 'u', password: 'p' },
      ],
      ['GET', '/api/gate-add'],
      // Hybrid-only blocks (allowed for pure resident, blocked for hybrid social_resident)
      ['GET', '/api/me/push'],
      ['POST', '/api/me/fcm', { token: 'fake-fcm' }],
      ['GET', '/api/me/ai-clients'],
      ['POST', '/api/me/social/start', { provider: 'linkedin' }],
      ['DELETE', '/api/me/social/google/sub-hybrid-g'],
    ];
    for (const [m, p, b] of blockedCalls) {
      const r = await rawHttp(port, m, p, {
        host: hubHost,
        origin: `https://${hubHost}`,
        cookie: hybridSocialSid,
        body: b,
      });
      assert.equal(
        r.status,
        403,
        `Expected 403 for hybrid social_resident on ${m} ${p}, got ${r.status}`,
      );
    }

    // PUT /api/me { phone } from hybrid social_resident updates Gate B unit ONLY, NOT Gate A unit!
    const phoneUpdate = await rawHttp(port, 'PUT', '/api/me', {
      host: hubHost,
      origin: `https://${hubHost}`,
      cookie: hybridSocialSid,
      body: { phone: '214-555-7777' },
    });
    assert.equal(phoneUpdate.status, 200);
    const cacheA = await dk.readCacheFiles(store, GATE_A);
    const cacheB = await dk.readCacheFiles(store, GATE_B);
    const resA = must(
      dk.decodeWorking({
        names: must(cacheA['names.bin']).data,
        phone: must(cacheA['phone.bin']).data,
        cards: must(cacheA['cards.bin']).data,
        areaCodeMode: must(cacheA['names.bin']).mode,
      }).residents[0],
    );
    const resB = must(
      dk
        .decodeWorking({
          names: must(cacheB['names.bin']).data,
          phone: must(cacheB['phone.bin']).data,
          cards: must(cacheB['cards.bin']).data,
          areaCodeMode: must(cacheB['names.bin']).mode,
        })
        .residents.find((r) => dk.noteKey(r.directoryCode) === dk.noteKey('201')),
    );
    assert.equal(
      resA.phone,
      '555-1111',
      'Gate A unit phone must NOT be modified by hybrid social_resident',
    );
    assert.equal(resB.phone, '555-7777', 'Gate B unit phone SHOULD be updated');

    // 5. POST /api/session/mint-bearer from social_resident
    const badMintEmpty = await rawHttp(port, 'POST', '/api/session/mint-bearer', {
      host: hubHost,
      origin: `https://${hubHost}`,
      cookie: hybridSocialSid,
      body: { scopes: [] },
    });
    assert.equal(badMintEmpty.status, 403);
    const badMintStaff = await rawHttp(port, 'POST', '/api/session/mint-bearer', {
      host: hubHost,
      origin: `https://${hubHost}`,
      cookie: hybridSocialSid,
      body: { scopes: ['doorking:read'] },
    });
    assert.equal(badMintStaff.status, 403);
    const goodMint = await rawHttp(port, 'POST', '/api/session/mint-bearer', {
      host: hubHost,
      origin: `https://${hubHost}`,
      cookie: hybridSocialSid,
      body: { scopes: ['doorking:portal'] },
    });
    assert.equal(goodMint.status, 200);
    const mintedToken = String(goodMint.body.token);
    assert.ok(mintedToken.startsWith('dks_'));
    const mintedRow = await dk.findSession(store, mintedToken.slice(4), 60 * 60_000);
    assert.equal(mintedRow?.authClass, 'social_resident');
    assert.equal(
      (
        await rawHttp(port, 'GET', `/api/gates/${GATE_A}/residents`, {
          host: hubHost,
          bearer: mintedToken,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await rawHttp(port, 'GET', `/api/portal/gates/${GATE_A}/me`, {
          host: hubHost,
          bearer: mintedToken,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await rawHttp(port, 'GET', `/api/portal/gates/${GATE_B}/me`, {
          host: hubHost,
          bearer: mintedToken,
        })
      ).status,
      200,
    );

    // Pure resident auto-link works & allows pure-resident routes (push, ai-clients) while still blocking security routes
    idp.claims = { sub: 'sub-pure-g', email: 'pureres@example.com', email_verified: true };
    const pureFlow = await runWebSocialFlow(
      port,
      hubHost,
      '/api/social/start',
      { provider: 'google' },
      idp,
    );
    assert.equal(pureFlow.stage, 'finish');
    const pureSid = pureFlow.sidCookie;
    assert.ok(pureSid);
    assert.equal(
      (await rawHttp(port, 'GET', '/api/me/push', { host: hubHost, cookie: pureSid })).status,
      200,
    );
    assert.equal(
      (await rawHttp(port, 'GET', '/api/me/ai-clients', { host: hubHost, cookie: pureSid })).status,
      200,
    );
    assert.equal(
      (
        await rawHttp(port, 'PUT', '/api/me/password', {
          host: hubHost,
          origin: `https://${hubHost}`,
          cookie: pureSid,
          body: { newPassword: 'X' },
        })
      ).status,
      403,
    );
    assert.equal(
      (await rawHttp(port, 'GET', '/api/me/passkeys', { host: hubHost, cookie: pureSid })).status,
      403,
    );

    // 6. Per-gate allowSocialLogin: false opt-out
    await dk.setPrefs(store, GATE_B, {
      residentPortal: { enabled: true, allowSocialLogin: false },
    });
    await dk.run(
      store,
      `INSERT INTO gate_logos (phone, token, slug, mime, bytes, updated_at)
       VALUES ($1, $2, $3, 'image/png', $4, NOW())`,
      [GATE_B, 'tok-gate-b', 'gate-b-slug', Buffer.from([0x89, 0x50, 0x4e, 0x47])],
    );
    const slugSess = await rawHttp(port, 'GET', '/api/session?gate=gate-b-slug', { host: hubHost });
    assert.equal(slugSess.status, 200);
    assert.deepEqual(
      slugSess.body.social,
      [],
      'social providers must be hidden for opt-out gate slug',
    );
    const optOutStart = await rawHttp(port, 'POST', '/api/social/start', {
      host: hubHost,
      origin: `https://${hubHost}`,
      body: { provider: 'google', gateSlug: 'gate-b-slug' },
    });
    assert.equal(optOutStart.status, 403);
    // Already-issued social_resident session IMMEDIATELY loses access to Gate B!
    const pureGatesAfterOptOut = await rawHttp(port, 'GET', '/api/gates', {
      host: hubHost,
      cookie: pureSid,
    });
    assert.deepEqual(pureGatesAfterOptOut.body.gates, []);
    assert.equal(
      (
        await rawHttp(port, 'GET', `/api/portal/gates/${GATE_B}/me`, {
          host: hubHost,
          cookie: pureSid,
        })
      ).status,
      403,
    );

    // Re-enable allowSocialLogin on Gate B to test live role promotion + SSE termination
    await dk.setPrefs(store, GATE_B, { residentPortal: { enabled: true, allowSocialLogin: true } });
    assert.equal(
      (
        await rawHttp(port, 'GET', `/api/portal/gates/${GATE_B}/me`, {
          host: hubHost,
          cookie: pureSid,
        })
      ).status,
      200,
    );

    // 7. Live role promotion immediately terminates active social_resident SSE stream & returns 403!
    let sseClosed = false;
    const sseReq = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: `/api/portal/gates/${GATE_B}/events`,
      headers: { Host: hubHost, Cookie: pureSid },
    });
    const sseOpen = new Promise<void>((resolve, reject) => {
      sseReq.on('response', (res) => {
        assert.equal(res.statusCode, 200);
        res.on('data', () => resolve());
        res.on('end', () => {
          sseClosed = true;
        });
        res.on('close', () => {
          sseClosed = true;
        });
      });
      sseReq.on('error', reject);
    });
    sseReq.end();
    await sseOpen;

    // Superadmin logs in + steps up + promotes pureres to readonly on Gate B
    const saLogin = await rawHttp(port, 'POST', '/api/session', {
      host: hubHost,
      origin: `https://${hubHost}`,
      body: { user: 'superadmin', password: 'Correct Horse Battery 1!' },
    });
    const saSid = extractCookie(saLogin.cookies, 'sid');
    await rawHttp(port, 'POST', '/api/me/step-up', {
      host: hubHost,
      origin: `https://${hubHost}`,
      cookie: saSid,
      body: { password: 'Correct Horse Battery 1!' },
    });
    const promoteRes = await rawHttp(port, 'PUT', `/api/gates/${GATE_B}/users/pureres`, {
      host: hubHost,
      origin: `https://${hubHost}`,
      cookie: saSid,
      body: { role: 'readonly' },
    });
    assert.equal(promoteRes.status, 202);
    const shareInvite = promoteRes.body.shareInvite as { id: string };
    const pureFullLogin = await rawHttp(port, 'POST', '/api/session', {
      host: hubHost,
      origin: `https://${hubHost}`,
      body: { user: 'pureres', password: 'Correct Horse Battery 1!' },
    });
    const pureFullSid = extractCookie(pureFullLogin.cookies, 'sid');
    const acceptRes = await rawHttp(
      port,
      'POST',
      `/api/me/share-invites/${shareInvite.id}/accept`,
      {
        host: hubHost,
        origin: `https://${hubHost}`,
        cookie: pureFullSid,
        body: {},
      },
    );
    assert.equal(acceptRes.status, 200);

    await waitFor(() => sseClosed);
    assert.equal(
      (
        await rawHttp(port, 'GET', `/api/portal/gates/${GATE_B}/me`, {
          host: hubHost,
          cookie: pureSid,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await rawHttp(port, 'GET', `/api/gates/${GATE_B}/residents`, {
          host: hubHost,
          cookie: pureSid,
        })
      ).status,
      403,
    );
  });
});

// ---------------------------------------------------------------------------
// 8. Atomic Resident Invite Acceptance (Apple Private Relay + form_post), Anti-Lockout & User Cleanup
// ---------------------------------------------------------------------------
test('8. atomic resident invite via Apple form_post (preserves HOA email), staff invite refusal, anti-lockout & user deletion', async () => {
  await withSocialApp(async ({ store, port, hubHost, idp }) => {
    const GATE_B = '5550303';
    await seedUser(store, 'admin1', 'admin1@example.com');
    await seedGate(store, GATE_B, 'admin1', {
      gateConfig: { siteName: 'Oak Ridge' },
      residentPortal: { enabled: true, allowSocialLogin: true },
    });
    await dk.grantAccess(store, GATE_B, 'admin1', 'admin', 'setup');

    // Create a pending resident invite and a pending staff invite
    await dk.createUser(store, {
      username: 'newres',
      password: '',
      email: 'hoa-member@example.com',
      createdBy: 'admin1',
      invite: true,
    });
    await grantResidentRole(store, GATE_B, 'newres', 'admin1');
    const resTok = await dk.createToken(
      store,
      'invite',
      'newres',
      dk.encodeInviteData({ email: 'hoa-member@example.com', kind: 'resident', phone: GATE_B }),
    );

    await dk.createUser(store, {
      username: 'newstaff',
      password: '',
      email: 'staff-new@example.com',
      createdBy: 'admin1',
      invite: true,
    });
    await dk.grantAccess(store, GATE_B, 'newstaff', 'editor', 'admin1');
    const staffTok = await dk.createToken(
      store,
      'invite',
      'newstaff',
      dk.encodeInviteData({ email: 'staff-new@example.com', kind: 'staff', phone: GATE_B }),
    );

    // POST /api/invite/check returns allowSocialLogin accurately
    const checkRes = await rawHttp(port, 'POST', '/api/invite/check', {
      host: hubHost,
      origin: `https://${hubHost}`,
      body: { token: resTok },
    });
    assert.equal(checkRes.status, 200);
    assert.equal(checkRes.body.allowSocialLogin, true);
    const checkStaff = await rawHttp(port, 'POST', '/api/invite/check', {
      host: hubHost,
      origin: `https://${hubHost}`,
      body: { token: staffTok },
    });
    assert.equal(checkStaff.status, 200);
    assert.equal(checkStaff.body.allowSocialLogin, false);

    // Staff invite via social -> 403 at /api/social/start
    const staffStart = await rawHttp(port, 'POST', '/api/social/start', {
      host: hubHost,
      origin: `https://${hubHost}`,
      body: { provider: 'apple', invite: staffTok },
    });
    assert.equal(staffStart.status, 403);

    // Ensure application/x-www-form-urlencoded is STILL rejected (415) on non-callback routes!
    const badForm = await rawHttp(port, 'POST', '/api/session', {
      host: hubHost,
      origin: `https://${hubHost}`,
      rawBody: 'user=a&password=b',
      contentType: 'application/x-www-form-urlencoded',
    });
    assert.equal(badForm.status, 415);

    // Accept resident invite via Apple POST form_post with Origin: https://appleid.apple.com AND private relay email!
    idp.claims = {
      sub: 'apple-priv-sub-1',
      email: 'random123@privaterelay.appleid.com',
      email_verified: 'true',
      is_private_email: 'true',
    };
    const appleInvite = await runWebSocialFlow(
      port,
      hubHost,
      '/api/social/start',
      { provider: 'apple', invite: resTok },
      idp,
      { usePostCallback: true, postOrigin: 'https://appleid.apple.com' },
    );
    assert.equal(appleInvite.stage, 'finish');
    assert.equal(appleInvite.finishRes.status, 200);
    const resSid = appleInvite.sidCookie;
    assert.ok(resSid);

    // Verify users.email kept the HOA email, password_hash is '!sso', invite token deleted!
    const userRow = await dk.getUser(store, 'newres');
    assert.equal(
      userRow?.email,
      'hoa-member@example.com',
      'HOA email must NOT be overwritten with Apple private relay',
    );
    assert.equal(userRow?.hasPassword, false);
    const rawUser = await dk.one<{ password_hash: string }>(
      store,
      'SELECT password_hash FROM users WHERE username = $1',
      ['newres'],
    );
    assert.equal(rawUser?.password_hash, '!sso');
    assert.equal(await dk.peekToken(store, 'invite', resTok), null);

    // Also test Origin: null is accepted on Apple form_post callback
    const appleNullOrigin = await runWebSocialFlow(
      port,
      hubHost,
      '/api/social/start',
      { provider: 'apple' },
      idp,
      { usePostCallback: true, postOrigin: 'null' },
    );
    assert.equal(appleNullOrigin.stage, 'finish');
    assert.ok(appleNullOrigin.sidCookie);

    // Anti-lockout: pure resident with 1 social identity and no password/passkey cannot unlink it
    const unlinkBlocked = await rawHttp(port, 'DELETE', '/api/me/social/apple/apple-priv-sub-1', {
      host: hubHost,
      origin: `https://${hubHost}`,
      cookie: resSid,
    });
    assert.equal(unlinkBlocked.status, 409);

    // Link a second social identity (Facebook with empty email), then unlinking Apple succeeds!
    idp.facebookMe = { id: 'fb-sub-newres', name: 'FB NewRes' };
    const fbLink = await runWebSocialFlow(
      port,
      hubHost,
      '/api/me/social/start',
      { provider: 'facebook' },
      idp,
      { sidCookie: resSid },
    );
    assert.equal(fbLink.stage, 'finish');
    assert.equal(fbLink.finishRes.status, 303);
    assert.equal(fbLink.finishRes.headers.location, '/#social-linked=facebook');

    const unlinkOk = await rawHttp(port, 'DELETE', '/api/me/social/apple/apple-priv-sub-1', {
      host: hubHost,
      origin: `https://${hubHost}`,
      cookie: resSid,
    });
    assert.equal(unlinkOk.status, 200);
    assert.equal((unlinkOk.body.identities as unknown[]).length, 1);

    // deleteUserCompletely removes user_social_identities
    await dk.deleteUserCompletely(store, 'newres');
    assert.equal(await dk.countSocialIdentities(store, 'newres'), 0);
  });
});

// ---------------------------------------------------------------------------
// 9 & 10. Custom-Domain Hub Relay, Login CSRF, Single-Use Tickets/Codes, MCP dk_return_to,
//         Custom-Domain Link Mode, Native Exchange & Native Google ID Token
// ---------------------------------------------------------------------------
test('9-10. custom-domain hub relay, Login CSRF, ticket/code replay, MCP trampoline, custom-domain link, native exchange & Google ID token', async () => {
  await withSocialApp(async ({ app, store, port, hubHost, customHost, idp, googleRsa }) => {
    const GATE_B = '5550404';
    await seedUser(store, 'admin1', 'admin1@example.com');
    await seedUser(store, 'resb', 'resb@example.com');
    await seedGate(store, GATE_B, 'admin1', {
      gateConfig: { siteName: 'Custom Domain Gate' },
      residentPortal: { enabled: true, allowSocialLogin: true },
    });
    await dk.grantAccess(store, GATE_B, 'admin1', 'admin', 'setup');
    await grantResidentRole(store, GATE_B, 'resb', 'setup');

    // Register verified custom domain for Gate B and reload domains
    await dk.run(
      store,
      `INSERT INTO gate_domains (phone, domain, status, verify_token, verified_at, created_at, updated_at)
       VALUES ($1, $2, 'verified', 'tok-1', now(), now(), now())`,
      [GATE_B, customHost],
    );
    await (
      app as unknown as { modules: { auth: { reloadDomains: () => Promise<void> } } }
    ).modules.auth.reloadDomains();

    // 9a. Custom-domain login + MCP dk_return_to trampoline + single-use begin/finish replay checks
    idp.claims = { sub: 'sub-custom-g', email: 'resb@example.com', email_verified: true };
    const mcpConsentPath = `/oauth/consent/${'a'.repeat(32)}`;
    const customFlow = await runWebSocialFlow(
      port,
      customHost,
      '/api/social/start',
      { provider: 'google' },
      idp,
      { hubHost, returnToCookie: `dk_return_to=${encodeURIComponent(mcpConsentPath)}` },
    );
    assert.equal(customFlow.stage, 'finish');
    assert.equal(customFlow.finishRes.status, 200);
    assert.ok(customFlow.sidCookie, 'custom host finish must set sid cookie');
    assert.ok(
      customFlow.finishRes.raw.includes(`url=${mcpConsentPath}`),
      'must honor valid dk_return_to MCP consent trampoline',
    );

    // Replaying begin ticket or finish code is rejected!
    const replayBegin = await rawHttp(port, 'GET', customFlow.beginPath, { host: hubHost });
    assert.equal(replayBegin.status, 303);
    assert.ok(String(replayBegin.headers.location).includes('#social-error='));
    const replayFinish = await rawHttp(port, 'GET', customFlow.finishPath, { host: customHost });
    assert.equal(replayFinish.status, 303);
    assert.ok(String(replayFinish.headers.location).includes('#social-error='));

    // 9b. Login CSRF: mismatched dk_social_init cookie on finish is rejected!
    const csrfFlow = await runWebSocialFlow(
      port,
      customHost,
      '/api/social/start',
      { provider: 'google' },
      idp,
      { hubHost, tamperInitCookie: true },
    );
    assert.equal(csrfFlow.stage, 'finish');
    assert.equal(csrfFlow.finishRes.status, 303);
    assert.ok(String(csrfFlow.finishRes.headers.location).includes('#social-error='));
    assert.equal(csrfFlow.sidCookie, '');

    // 9c. Custom-domain Link Mode works WITHOUT SameSite=Strict sid cookie on hub callback!
    idp.claims = { sub: 'sub-custom-li', email: 'resb@example.com', email_verified: true };
    const customLink = await runWebSocialFlow(
      port,
      customHost,
      '/api/me/social/start',
      { provider: 'linkedin' },
      idp,
      { hubHost, sidCookie: customFlow.sidCookie },
    );
    assert.equal(customLink.stage, 'finish');
    assert.equal(customLink.finishRes.status, 303);
    assert.equal(customLink.finishRes.headers.location, '/#social-linked=linkedin');
    const listRes = await rawHttp(port, 'GET', '/api/me/social', {
      host: customHost,
      cookie: customFlow.sidCookie,
    });
    assert.equal(listRes.status, 200);
    assert.equal((listRes.body.identities as unknown[]).length, 2);

    // 10a. Native browser-flow exchange (doorking://social/callback?code=...) + replay cache
    idp.claims = { sub: 'sub-custom-g', email: 'resb@example.com', email_verified: true };
    const natStart = await rawHttp(port, 'POST', '/api/social/start', {
      host: hubHost,
      origin: `https://${hubHost}`,
      body: { provider: 'google', native: true },
    });
    assert.equal(natStart.status, 200);
    const nativeVerifier = String(natStart.body.nativeVerifier);
    assert.ok(nativeVerifier.length >= 32);
    const natBeginUrl = new URL(String(natStart.body.url));
    const natBegin = await rawHttp(port, 'GET', `${natBeginUrl.pathname}${natBeginUrl.search}`, {
      host: hubHost,
    });
    assert.equal(natBegin.status, 302);
    const natIdpUrl = new URL(String(natBegin.headers.location));
    const natState = must(natIdpUrl.searchParams.get('state'));
    idp.lastNonce = natIdpUrl.searchParams.get('nonce') || '';
    const natFlowCookie = extractCookie(natBegin.cookies, 'dk_social_flow');
    assert.ok(natFlowCookie, 'native begin must set dk_social_flow cookie');

    const natCb1 = await rawHttp(
      port,
      'GET',
      `/api/social/google/callback?code=nat-c1&state=${encodeURIComponent(natState)}`,
      {
        host: hubHost,
        cookie: natFlowCookie,
      },
    );
    assert.equal(natCb1.status, 303);
    assert.ok(
      natCb1.cookies.some((c) => c.startsWith('dk_social_flow=;')),
      'native callback must clear dk_social_flow cookie',
    );
    const deepLink = String(natCb1.headers.location);
    assert.ok(deepLink.startsWith('doorking://social/callback?code='));
    // Replay of native callback returns cached deep link
    const natCb2 = await rawHttp(
      port,
      'GET',
      `/api/social/google/callback?code=nat-c1&state=${encodeURIComponent(natState)}`,
      {
        host: hubHost,
      },
    );
    assert.equal(natCb2.status, 303);
    assert.equal(natCb2.headers.location, deepLink);

    const natCode = must(new URL(deepLink).searchParams.get('code'));
    // Correct verifier -> 200 with social_resident bearer token
    const goodEx = await rawHttp(port, 'POST', '/api/social/native-exchange', {
      host: hubHost,
      body: { code: natCode, verifier: nativeVerifier },
    });
    assert.equal(goodEx.status, 200);
    assert.equal(goodEx.body.authClass, 'social_resident');
    const natToken = String(goodEx.body.sessionToken);
    assert.ok(natToken.startsWith('dks_'));
    // Replay of native code -> 401
    const replayEx = await rawHttp(port, 'POST', '/api/social/native-exchange', {
      host: hubHost,
      body: { code: natCode, verifier: nativeVerifier },
    });
    assert.equal(replayEx.status, 401);

    // Wrong verifier on a fresh native code -> 401 (and consumes the code!)
    const natStart2 = await rawHttp(port, 'POST', '/api/social/start', {
      host: hubHost,
      origin: `https://${hubHost}`,
      body: { provider: 'google', native: true },
    });
    const natBeginUrl2 = new URL(String(natStart2.body.url));
    const natBegin2 = await rawHttp(port, 'GET', `${natBeginUrl2.pathname}${natBeginUrl2.search}`, {
      host: hubHost,
    });
    const natIdpUrl2 = new URL(String(natBegin2.headers.location));
    const natState2 = must(natIdpUrl2.searchParams.get('state'));
    idp.lastNonce = natIdpUrl2.searchParams.get('nonce') || '';
    const natFlowCookie2 = extractCookie(natBegin2.cookies, 'dk_social_flow');
    assert.ok(natFlowCookie2, 'native begin must set dk_social_flow cookie');
    const natCbBad = await rawHttp(
      port,
      'GET',
      `/api/social/google/callback?code=nat-c2&state=${encodeURIComponent(natState2)}`,
      {
        host: hubHost,
        cookie: natFlowCookie2,
      },
    );
    const natCode2 = must(new URL(String(natCbBad.headers.location)).searchParams.get('code'));
    const badEx = await rawHttp(port, 'POST', '/api/social/native-exchange', {
      host: hubHost,
      body: { code: natCode2, verifier: 'wrong-verifier' },
    });
    assert.equal(badEx.status, 401);

    // 10b. Native Google ID token (aud === clientId, azp !== clientId, optional resident invite)
    await dk.createUser(store, {
      username: 'natres',
      password: '',
      email: 'natres@example.com',
      createdBy: 'admin1',
      invite: true,
    });
    await grantResidentRole(store, GATE_B, 'natres', 'admin1');
    const natInvite = await dk.createToken(
      store,
      'invite',
      'natres',
      dk.encodeInviteData({ email: 'natres@example.com', kind: 'resident', phone: GATE_B }),
    );

    const nonceRes = await rawHttp(port, 'POST', '/api/social/google-nonce', {
      host: hubHost,
      body: { provider: 'google' },
    });
    assert.equal(nonceRes.status, 200);
    const nonce = String(nonceRes.body.nonce);
    const nowSec = Math.floor(Date.now() / 1000);
    const signedGoogleIdToken = signRs256Jwt(
      { alg: 'RS256', kid: 'google-rsa-kid-1', typ: 'JWT' },
      {
        iss: 'https://accounts.google.com',
        aud: 'goog-web-cid',
        azp: 'different-android-client-id.apps.googleusercontent.com',
        sub: 'goog-nat-invite-sub',
        email: 'natres@example.com',
        email_verified: true,
        name: 'Native Invited',
        nonce,
        iat: nowSec,
        exp: nowSec + 300,
      },
      googleRsa.privatePem,
    );
    const idTokRes = await rawHttp(port, 'POST', '/api/social/google-id-token', {
      host: hubHost,
      body: { provider: 'google', idToken: signedGoogleIdToken, nonce, invite: natInvite },
    });
    assert.equal(idTokRes.status, 200);
    assert.equal(idTokRes.body.authClass, 'social_resident');
    assert.ok(String(idTokRes.body.sessionToken).startsWith('dks_'));

    // Nonce replay -> 401
    const replayNonce = await rawHttp(port, 'POST', '/api/social/google-id-token', {
      host: hubHost,
      body: { provider: 'google', idToken: signedGoogleIdToken, nonce },
    });
    assert.equal(replayNonce.status, 401);
  });
});

// ---------------------------------------------------------------------------
// 11. Companion Notification Fix: residentSelfService routes auto-send to 'residentChanges', NOT 'adminAudit'
// ---------------------------------------------------------------------------
test('11. resident self-service auto-send routes completion alert to residentChanges (not adminAudit), while admin send still uses adminAudit', async () => {
  await withSocialApp(async ({ store, port, hubHost, sent, dks }) => {
    const GATE = '5550505';
    await seedUser(store, 'adminA', 'admina@example.com');
    await seedUser(store, 'adminB', 'adminb@example.com');
    await seedUser(store, 'res1', 'res1@example.com');

    // Admin A: residentChanges OFF, adminAudit ON
    await dk.updateUserSettings(store, 'adminA', {
      notifyAlerts: true,
      alertPrefs: {
        residentChanges: { email: false, push: false },
        adminAudit: { email: true, push: false },
      },
    });
    // Admin B: residentChanges ON, adminAudit OFF
    await dk.updateUserSettings(store, 'adminB', {
      notifyAlerts: true,
      alertPrefs: {
        residentChanges: { email: true, push: false },
        adminAudit: { email: false, push: false },
      },
    });

    await seedGate(store, GATE, 'adminA', {
      gateConfig: { siteName: 'Willow Gate' },
      residentPortal: {
        enabled: true,
        maxRerollsPerDay: 5,
        autoSendReroll: true,
        allowSocialLogin: true,
      },
    });
    await dk.grantAccess(store, GATE, 'adminA', 'admin', 'setup');
    await dk.grantAccess(store, GATE, 'adminB', 'admin', 'setup');
    await grantResidentRole(store, GATE, 'res1', 'setup');
    await linkUnit(store, GATE, 'res1', '101', 'res1@example.com');

    const files = syntheticGate([{ code: '101', name: 'Resident One', entryCode: '4821' }]);
    await dk.applyPull(store, GATE, files, 255);
    dks.setResidentFiles(files);

    // Resident signs in & triggers self-service code reroll -> triggers auto-send!
    const resLogin = await rawHttp(port, 'POST', '/api/session', {
      host: hubHost,
      origin: `https://${hubHost}`,
      body: { user: 'res1', password: 'Correct Horse Battery 1!' },
    });
    const resSid = extractCookie(resLogin.cookies, 'sid');
    const rerollRes = await rawHttp(port, 'POST', `/api/portal/gates/${GATE}/reroll-code`, {
      host: hubHost,
      origin: `https://${hubHost}`,
      cookie: resSid,
      body: { code: '101' },
    });
    assert.equal(rerollRes.status, 200);

    // Wait for auto-send completion email to Admin B
    const autoSendEmail = await waitFor(() =>
      sent.find(
        (m) =>
          m.to.toLowerCase() === 'adminb@example.com' && /resident self-service/i.test(m.subject),
      ),
    );
    assert.ok(autoSendEmail);
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(
      sent.filter((m) => m.to.toLowerCase() === 'admina@example.com'),
      [],
      'Admin A (residentChanges=false, adminAudit=true) must NOT receive an alert for resident self-service auto-send',
    );

    // Now Admin A makes an edit and triggers a manual send -> Admin A MUST receive 'adminAudit' alert!
    sent.length = 0;
    const adminLogin = await rawHttp(port, 'POST', '/api/session', {
      host: hubHost,
      origin: `https://${hubHost}`,
      body: { user: 'adminA', password: 'Correct Horse Battery 1!' },
    });
    const adminSid = extractCookie(adminLogin.cookies, 'sid');
    await rawHttp(port, 'POST', '/api/me/step-up', {
      host: hubHost,
      origin: `https://${hubHost}`,
      cookie: adminSid,
      body: { password: 'Correct Horse Battery 1!' },
    });
    const editRes = await rawHttp(port, 'PUT', `/api/gates/${GATE}/residents/101`, {
      host: hubHost,
      origin: `https://${hubHost}`,
      cookie: adminSid,
      body: { name: 'Resident Edited' },
    });
    assert.equal(editRes.status, 200);
    const sendRes = await rawHttp(port, 'POST', `/api/gates/${GATE}/send`, {
      host: hubHost,
      origin: `https://${hubHost}`,
      cookie: adminSid,
      body: { confirm: true },
    });
    assert.equal(sendRes.status, 202);

    const adminAuditEmail = await waitFor(() =>
      sent.find(
        (m) =>
          m.to.toLowerCase() === 'admina@example.com' && /changes sent to gate/i.test(m.subject),
      ),
    );
    assert.ok(
      adminAuditEmail,
      'Admin A MUST still receive adminAudit email for admin-initiated send',
    );
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(
      sent.filter((m) => m.to.toLowerCase() === 'adminb@example.com'),
      [],
      'Admin B (adminAudit=false) must NOT receive adminAudit email for admin-initiated send',
    );
  });
});

// ---------------------------------------------------------------------------
// 12. Native Account Link Mode, Apple Private Relay Guard, Social Audit Roles & Invite Precedence
// ---------------------------------------------------------------------------
test('12. native social link mode (success + error), Apple isPrivateEmail auto-link block, social audit roles & invite gateSlug precedence', async () => {
  await withSocialApp(async ({ store, port, hubHost, idp, appleKeys, googleRsa }) => {
    const GATE_ENABLED = '5550601';
    const GATE_DISABLED = '5550602';
    const testPass = 'Resident Link Test 2026!';
    await seedUser(store, 'admin1', 'admin1@example.com', testPass);
    await seedUser(store, 'res1', 'res1@example.com', testPass);
    await seedUser(store, 'res2', 'res2@example.com', testPass);
    await seedUser(store, 'hybrid1', 'hybrid1@example.com', testPass);
    await seedUser(store, 'staffonly', 'staffonly@example.com', testPass);
    await seedUser(store, 'privres', 'relay-match@privaterelay.appleid.com', testPass);

    await seedGate(store, GATE_ENABLED, 'admin1', {
      gateConfig: { siteName: 'Enabled Gate' },
      residentPortal: { enabled: true, allowSocialLogin: true },
    });
    await seedGate(store, GATE_DISABLED, 'admin1', {
      gateConfig: { siteName: 'Disabled Gate' },
      residentPortal: { enabled: true, allowSocialLogin: false },
    });
    await dk.grantAccess(store, GATE_ENABLED, 'admin1', 'admin', 'setup');
    await dk.grantAccess(store, GATE_DISABLED, 'admin1', 'admin', 'setup');
    await dk.grantAccess(store, GATE_ENABLED, 'staffonly', 'admin', 'setup');
    await dk.grantAccess(store, GATE_ENABLED, 'hybrid1', 'admin', 'setup');
    await grantResidentRole(store, GATE_ENABLED, 'hybrid1', 'setup');
    await grantResidentRole(store, GATE_ENABLED, 'res1', 'setup');
    await grantResidentRole(store, GATE_ENABLED, 'res2', 'setup');
    await grantResidentRole(store, GATE_ENABLED, 'privres', 'setup');

    // 12a. Native Account Settings social link mode (success + replay + error)
    const res1Login = await rawHttp(port, 'POST', '/api/session', {
      host: hubHost,
      origin: `https://${hubHost}`,
      extraHeaders: { 'X-Client-Auth': 'bearer' },
      body: { user: 'res1', password: testPass },
    });
    assert.equal(res1Login.status, 200);
    const res1Bearer = String(res1Login.body.sessionToken);
    assert.ok(res1Bearer.startsWith('dks_'));

    const linkStart = await rawHttp(port, 'POST', '/api/me/social/start', {
      host: hubHost,
      bearer: res1Bearer,
      body: { provider: 'linkedin', native: true, password: testPass },
    });
    assert.equal(linkStart.status, 200);
    assert.equal(
      extractCookie(linkStart.cookies, 'dk_social_init'),
      '',
      'native link start must NOT set dk_social_init cookie',
    );

    const linkBeginUrl = new URL(String(linkStart.body.url));
    const linkBegin = await rawHttp(port, 'GET', `${linkBeginUrl.pathname}${linkBeginUrl.search}`, {
      host: hubHost,
    });
    assert.equal(linkBegin.status, 302);
    const linkFlowCookie = extractCookie(linkBegin.cookies, 'dk_social_flow');
    assert.ok(linkFlowCookie, 'native link begin MUST set dk_social_flow cookie');
    const linkIdpUrl = new URL(String(linkBegin.headers.location));
    const linkState = must(linkIdpUrl.searchParams.get('state'));
    idp.lastNonce = linkIdpUrl.searchParams.get('nonce') || '';
    idp.claims = { sub: 'li-native-link-sub', email: 'res1@example.com', email_verified: true };

    const linkCb = await rawHttp(
      port,
      'GET',
      `/api/social/linkedin/callback?code=li-c1&state=${encodeURIComponent(linkState)}`,
      {
        host: hubHost,
        cookie: linkFlowCookie,
      },
    );
    assert.equal(linkCb.status, 303);
    assert.equal(linkCb.headers.location, 'doorking://social/callback?linked=linkedin');
    assert.ok(
      linkCb.cookies.some((c) => c.startsWith('dk_social_flow=;')),
      'native link callback must clear dk_social_flow cookie',
    );

    // Replay of native link callback returns cached deep link
    const linkCbReplay = await rawHttp(
      port,
      'GET',
      `/api/social/linkedin/callback?code=li-c1&state=${encodeURIComponent(linkState)}`,
      {
        host: hubHost,
      },
    );
    assert.equal(linkCbReplay.status, 303);
    assert.equal(linkCbReplay.headers.location, 'doorking://social/callback?linked=linkedin');

    // Identity persisted in GET /api/me/social
    const listAfterLink = await rawHttp(port, 'GET', '/api/me/social', {
      host: hubHost,
      bearer: res1Bearer,
    });
    assert.equal(listAfterLink.status, 200);
    const linkedList = listAfterLink.body.identities as Array<{
      provider: string;
      subject: string;
    }>;
    assert.equal(linkedList.length, 1);
    assert.equal(must(linkedList[0]).provider, 'linkedin');
    assert.equal(must(linkedList[0]).subject, 'li-native-link-sub');

    // Native link error path: res2 tries to link the SAME LinkedIn subject already linked to res1 -> 303 doorking://social/callback?error=...
    const res2Login = await rawHttp(port, 'POST', '/api/session', {
      host: hubHost,
      origin: `https://${hubHost}`,
      extraHeaders: { 'X-Client-Auth': 'bearer' },
      body: { user: 'res2', password: testPass },
    });
    const res2Bearer = String(res2Login.body.sessionToken);
    const errStart = await rawHttp(port, 'POST', '/api/me/social/start', {
      host: hubHost,
      bearer: res2Bearer,
      body: { provider: 'linkedin', native: true, password: testPass },
    });
    assert.equal(errStart.status, 200);
    const errBeginUrl = new URL(String(errStart.body.url));
    const errBegin = await rawHttp(port, 'GET', `${errBeginUrl.pathname}${errBeginUrl.search}`, {
      host: hubHost,
    });
    assert.equal(errBegin.status, 302);
    const errFlowCookie = extractCookie(errBegin.cookies, 'dk_social_flow');
    assert.ok(errFlowCookie, 'native link begin MUST set dk_social_flow cookie');
    const errIdpUrl = new URL(String(errBegin.headers.location));
    const errState = must(errIdpUrl.searchParams.get('state'));
    idp.lastNonce = errIdpUrl.searchParams.get('nonce') || '';
    idp.claims = { sub: 'li-native-link-sub', email: 'res2@example.com', email_verified: true };

    const errCb = await rawHttp(
      port,
      'GET',
      `/api/social/linkedin/callback?code=li-c2&state=${encodeURIComponent(errState)}`,
      {
        host: hubHost,
        cookie: errFlowCookie,
      },
    );
    assert.equal(errCb.status, 303);
    assert.ok(
      String(errCb.headers.location).startsWith('doorking://social/callback?error='),
      `Expected native error deep link, got ${errCb.headers.location}`,
    );
    assert.ok(
      decodeURIComponent(String(errCb.headers.location)).includes('already linked to another user'),
    );

    // Native link CSRF protection: missing or mismatched dk_social_flow cookie MUST fail and MUST NOT link identity
    for (const csrfCase of [
      { label: 'missing cookie', cookie: undefined, sub: 'li-csrf-missing-sub' },
      {
        label: 'mismatched cookie',
        cookie: 'dk_social_flow=forged-binding-value',
        sub: 'li-csrf-mismatch-sub',
      },
    ]) {
      const csrfStart = await rawHttp(port, 'POST', '/api/me/social/start', {
        host: hubHost,
        bearer: res2Bearer,
        body: { provider: 'linkedin', native: true, password: testPass },
      });
      assert.equal(csrfStart.status, 200);
      const csrfBeginUrl = new URL(String(csrfStart.body.url));
      const csrfBegin = await rawHttp(
        port,
        'GET',
        `${csrfBeginUrl.pathname}${csrfBeginUrl.search}`,
        { host: hubHost },
      );
      assert.equal(csrfBegin.status, 302);
      assert.ok(
        extractCookie(csrfBegin.cookies, 'dk_social_flow'),
        `native link begin must set dk_social_flow (${csrfCase.label})`,
      );
      const csrfIdpUrl = new URL(String(csrfBegin.headers.location));
      const csrfState = must(csrfIdpUrl.searchParams.get('state'));
      idp.lastNonce = csrfIdpUrl.searchParams.get('nonce') || '';
      idp.claims = { sub: csrfCase.sub, email: 'res2@example.com', email_verified: true };

      const csrfCb = await rawHttp(
        port,
        'GET',
        `/api/social/linkedin/callback?code=li-csrf&state=${encodeURIComponent(csrfState)}`,
        {
          host: hubHost,
          cookie: csrfCase.cookie,
        },
      );
      assert.equal(csrfCb.status, 303, `native link CSRF (${csrfCase.label}) must return 303`);
      assert.ok(
        String(csrfCb.headers.location).startsWith('doorking://social/callback?error='),
        `native link CSRF (${csrfCase.label}) must redirect to doorking://social/callback?error=..., got ${csrfCb.headers.location}`,
      );
      assert.equal(
        await dk.findSocialIdentity(store, 'linkedin', csrfCase.sub),
        null,
        `native link CSRF (${csrfCase.label}) MUST NOT link the social identity`,
      );
    }
    const res2Identities = await rawHttp(port, 'GET', '/api/me/social', {
      host: hubHost,
      bearer: res2Bearer,
    });
    assert.equal(res2Identities.status, 200);
    assert.deepEqual(
      res2Identities.body.identities,
      [],
      'res2 must still have zero linked identities after native link CSRF attempts',
    );

    // Native GET /api/social/begin error redirect when startSocialFlow fails (e.g. OIDC discovery fails)
    const beginFailStart = await rawHttp(port, 'POST', '/api/social/start', {
      host: hubHost,
      origin: `https://${hubHost}`,
      body: { provider: 'ms-consumers', native: true },
    });
    assert.equal(beginFailStart.status, 200);
    const beginFailUrl = new URL(String(beginFailStart.body.url));
    idp.failDiscovery = true;
    try {
      const beginFailRes = await rawHttp(
        port,
        'GET',
        `${beginFailUrl.pathname}${beginFailUrl.search}`,
        { host: hubHost },
      );
      assert.equal(beginFailRes.status, 303);
      assert.equal(
        beginFailRes.headers.location,
        `doorking://social/callback?error=${encodeURIComponent('Could not start social sign-in. Please try again.')}`,
      );
    } finally {
      idp.failDiscovery = false;
    }

    // 12b. Apple isPrivateEmail: true NEVER auto-links by email even when allowEmailAutoLink: true
    const appleAutoLinkProvider: dk.SocialProviderConfig = {
      id: 'apple',
      kind: 'apple',
      name: 'Apple',
      clientId: 'com.example.web',
      clientSecret: '',
      teamId: 'TEAM123456',
      keyId: 'KEY1234567',
      privateKey: appleKeys.privatePem,
      pkce: false,
      allowEmailAutoLink: true,
    };
    await assert.rejects(
      () =>
        dk.completeSocialAuth(store, appleAutoLinkProvider, {
          mode: 'signin',
          identity: {
            subject: 'apple-relay-sub-1',
            email: 'relay-match@privaterelay.appleid.com',
            emailVerified: true,
            name: 'Private User',
            isPrivateEmail: true,
          },
          hostGatePhone: null,
        }),
      (err: Error & { status?: number }) => err.status === 403,
      'Apple private relay email must NEVER auto-link even when allowEmailAutoLink is true',
    );
    assert.equal(await dk.findSocialIdentity(store, 'apple', 'apple-relay-sub-1'), null);

    // Same provider with isPrivateEmail: false DOES auto-link a pure resident
    const nonPrivateAutoLink = await dk.completeSocialAuth(store, appleAutoLinkProvider, {
      mode: 'signin',
      identity: {
        subject: 'apple-real-sub-1',
        email: 'relay-match@privaterelay.appleid.com',
        emailVerified: true,
        name: 'Real User',
        isPrivateEmail: false,
      },
      hostGatePhone: null,
    });
    assert.equal(nonPrivateAutoLink.outcome, 'linked');
    assert.equal(nonPrivateAutoLink.username, 'privres');

    // 12c. Social login audit role === 'resident' for hybrid users AND for completeSocialAuth refusal on /api/social/google-id-token
    await dk.linkSocialIdentity(store, {
      provider: 'google',
      subject: 'hybrid-audit-sub',
      username: 'hybrid1',
      email: 'hybrid1@example.com',
    });
    idp.claims = { sub: 'hybrid-audit-sub', email: 'hybrid1@example.com', email_verified: true };
    const hybridFlow = await runWebSocialFlow(
      port,
      hubHost,
      '/api/social/start',
      { provider: 'google' },
      idp,
    );
    assert.equal(hybridFlow.stage, 'finish');
    assert.equal(hybridFlow.finishRes.status, 200);

    const hybridAudit = await dk.one<{
      username: string | null;
      role: string | null;
      method: string;
      outcome: string;
    }>(
      store,
      `SELECT username, role, method, outcome FROM login_audit
       WHERE username = 'hybrid1' AND method = 'social:google' AND outcome = 'success'
       ORDER BY id DESC LIMIT 1`,
    );
    assert.ok(hybridAudit, 'hybrid social login must record an audit entry');
    assert.equal(
      hybridAudit.role,
      'resident',
      'hybrid social login audit role must be explicitly resident',
    );

    // Failed POST /api/social/google-id-token (completeSocialAuth refusal for staff-only account) writes failed audit entry with role: 'resident'
    const nonceRes = await rawHttp(port, 'POST', '/api/social/google-nonce', {
      host: hubHost,
      body: { provider: 'google' },
    });
    assert.equal(nonceRes.status, 200);
    const staffNonce = String(nonceRes.body.nonce);
    const nowSec = Math.floor(Date.now() / 1000);
    const staffIdToken = signRs256Jwt(
      { alg: 'RS256', kid: 'google-rsa-kid-1', typ: 'JWT' },
      {
        iss: 'https://accounts.google.com',
        aud: 'goog-web-cid',
        sub: 'goog-staff-refusal-sub',
        email: 'staffonly@example.com',
        email_verified: true,
        name: 'Staff Only',
        nonce: staffNonce,
        iat: nowSec,
        exp: nowSec + 300,
      },
      googleRsa.privatePem,
    );
    const staffIdTokRes = await rawHttp(port, 'POST', '/api/social/google-id-token', {
      host: hubHost,
      body: { provider: 'google', idToken: staffIdToken, nonce: staffNonce },
    });
    assert.equal(staffIdTokRes.status, 409);

    const staffFailAudit = await dk.one<{
      username: string | null;
      identifier: string;
      role: string | null;
      method: string;
      outcome: string;
      reason: string | null;
    }>(
      store,
      `SELECT username, identifier, role, method, outcome, reason FROM login_audit
       WHERE identifier = 'staffonly@example.com' AND method = 'social:google' AND outcome = 'failed'
       ORDER BY id DESC LIMIT 1`,
    );
    assert.ok(
      staffFailAudit,
      'failed google-id-token completeSocialAuth refusal must write login_audit',
    );
    assert.equal(staffFailAudit.username, null);
    assert.equal(staffFailAudit.role, 'resident');
    assert.ok(staffFailAudit.reason && staffFailAudit.reason.length > 0);

    // 12d. Hub POST /api/social/start with invite + unrelated gateSlug (whose gate disables social login) still succeeds for the invite's gate
    await dk.run(
      store,
      `INSERT INTO gate_logos (phone, token, slug, mime, bytes) VALUES ($1, $2, $3, 'image/png', $4)`,
      [GATE_DISABLED, 'tok-disabled-slug', 'disabled-gate', Buffer.from([0x89, 0x50, 0x4e, 0x47])],
    );
    assert.equal(await dk.getGatePhoneBySlug(store, 'disabled-gate'), GATE_DISABLED);

    await dk.createUser(store, {
      username: 'slugres',
      password: '',
      email: 'slugres@example.com',
      createdBy: 'admin1',
      invite: true,
    });
    await grantResidentRole(store, GATE_ENABLED, 'slugres', 'admin1');
    const inviteTok = await dk.createToken(
      store,
      'invite',
      'slugres',
      dk.encodeInviteData({ email: 'slugres@example.com', kind: 'resident', phone: GATE_ENABLED }),
    );

    idp.claims = {
      sub: 'goog-slug-invite-sub',
      email: 'slugres@example.com',
      email_verified: true,
    };
    const inviteWithUnrelatedSlug = await runWebSocialFlow(
      port,
      hubHost,
      '/api/social/start',
      { provider: 'google', invite: inviteTok, gateSlug: 'disabled-gate' },
      idp,
    );
    assert.equal(inviteWithUnrelatedSlug.stage, 'finish');
    assert.equal(inviteWithUnrelatedSlug.finishRes.status, 200);
    assert.ok(
      inviteWithUnrelatedSlug.sidCookie,
      'invite flow with unrelated gateSlug must sign the resident in',
    );
  });
});
