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
import type { SsoProvider } from '../src/config.ts';
import { Application } from '../web/app.ts';

const httpErr =
  (fn: (e: Error & { status?: number }) => boolean) =>
  (e: unknown): boolean =>
    e instanceof Error && fn(e);

function googleProvider(overrides: Partial<SsoProvider> = {}): SsoProvider {
  return {
    id: 'google',
    name: 'Google',
    issuer: 'https://accounts.google.com',
    clientId: '1234567890-abc.apps.googleusercontent.com',
    clientSecret: 'test-secret',
    allowedDomains: [],
    autoCreate: false,
    passwords: true,
    maxAgeHours: 0,
    scopePhone: '5550100',
    nativeGoogle: true,
    ...overrides,
  };
}

function signJwt({
  header,
  payload,
  privateKey,
  alg = 'RS256',
}: {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  privateKey: crypto.KeyObject;
  alg?: 'RS256' | 'ES256';
}): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg, typ: 'JWT', ...header })).toString(
    'base64url',
  );
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig =
    alg === 'ES256'
      ? crypto.sign('sha256', Buffer.from(signingInput), {
          key: privateKey,
          dsaEncoding: 'ieee-p1363',
        })
      : crypto.sign('sha256', Buffer.from(signingInput), privateKey);
  return `${signingInput}.${sig.toString('base64url')}`;
}

function testDbConfig() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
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

const freePort = (): Promise<number> => {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const srv = net.createServer();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    srv.close((err) => {
      if (err) reject(err);
      else resolve(port);
    });
  });
  return promise;
};

function mergeCookieJar(jar: Map<string, string>, setCookies: string[] | undefined): void {
  for (const raw of setCookies ?? []) {
    const pair = raw.split(';', 1)[0] ?? '';
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const val = pair.slice(eq + 1).trim();
    if (val) jar.set(name, val);
    else jar.delete(name);
  }
}

const cookieHeader = (jar: Map<string, string>): string =>
  [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

function httpCall(
  port: number,
  method: string,
  reqUrl: string,
  opts: {
    body?: Record<string, unknown>;
    jar?: Map<string, string>;
    headers?: Record<string, string>;
  } = {},
): Promise<{
  status: number;
  body: Record<string, unknown>;
  headers: Record<string, string>;
  setCookies: string[];
}> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    status: number;
    body: Record<string, unknown>;
    headers: Record<string, string>;
    setCookies: string[];
  }>();
  const payload = opts.body === undefined ? null : JSON.stringify(opts.body);
  const headers: Record<string, string | number> = {
    Host: 'gate.example.com',
    Origin: 'https://gate.example.com',
    ...opts.headers,
  };
  const cookie = opts.jar ? cookieHeader(opts.jar) : '';
  if (cookie) headers.Cookie = cookie;
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(payload);
  }
  const req = http.request({ host: '127.0.0.1', port, method, path: reqUrl, headers }, (res) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => {
      const raw = Buffer.concat(chunks);
      const setCookies = res.headers['set-cookie'] ?? [];
      if (opts.jar) mergeCookieJar(opts.jar, setCookies);
      const resHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        resHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
      }
      const parsed =
        (resHeaders['content-type'] || '').includes('application/json') && raw.length > 0
          ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>)
          : {};
      resolve({ status: res.statusCode ?? 0, body: parsed, headers: resHeaders, setCookies });
    });
  });
  req.on('error', reject);
  if (payload !== null) req.write(payload);
  req.end();
  return promise;
}

test('native SSO browser-hop uses two cookie jars, enforces PKCE/ticket/cookie, scopes failed audit, shares IPv6 /64 limits, and handles 300-char usernames', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-sso-native-e2e-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const dbCfg = testDbConfig();
  const port = await freePort();
  const issuer = 'https://oidc-native.example.com';
  const clientId = 'native-client-123';
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = {
    ...rsa.publicKey.export({ format: 'jwk' }),
    kid: 'native-kid-1',
    use: 'sig',
    alg: 'RS256',
  };

  let lastNonce = '';
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (href === `${issuer}/.well-known/openid-configuration`) {
      return new Response(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks.json`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (href === `${issuer}/jwks.json`) {
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (href === `${issuer}/token` && init?.method === 'POST') {
      const nowSec = Math.floor(Date.now() / 1000);
      const idToken = signJwt({
        header: { kid: 'native-kid-1' },
        payload: {
          iss: issuer,
          aud: clientId,
          sub: 'idp-user-sub-1',
          email: 'staff@example.com',
          email_verified: true,
          name: 'Staff User',
          nonce: lastNonce,
          iat: nowSec - 5,
          exp: nowSec + 600,
          auth_time: nowSec - 10,
          amr: ['mfa'],
        },
        privateKey: rsa.privateKey,
      });
      return new Response(
        JSON.stringify({
          access_token: 'mock-access',
          token_type: 'Bearer',
          id_token: idToken,
          expires_in: 600,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: { port, publicHost: 'gate.example.com', trustProxy: true },
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
    }),
    { mode: 0o600 },
  );
  const config = dk.loadConfig({ file, env: {}, args: [] });
  const app = new Application({
    config,
    cameras: dk.createCameraRunner({}),
    storeOptions: { connection: dbCfg, keyFile: path.join(dir, 'key'), schema },
    mailer: null,
    ssoFlowsOptions: {
      customFetch: mockFetch,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    },
  });
  const origLog = console.log;
  console.log = () => {};
  try {
    await app.start();
  } finally {
    console.log = origLog;
  }

  try {
    const store = app.db();
    await dk.createUser(store, {
      username: 'admin1',
      password: 'CorrectHorseBattery!1',
      email: 'admin1@example.com',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.createUser(store, {
      username: 'staff1',
      password: 'CorrectHorseBattery!2',
      email: 'staff@example.com',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      {
        phoneNumber: '5550100',
        masterCode: '1234',
        dksUser: 'DKS1',
        dksPassword: 'pw1',
        systemFamily: 'series30',
      },
      'admin1',
    );
    await dk.grantAccess(store, '5550100', 'staff1', 'admin', 'admin1');
    await dk.run(
      store,
      "UPDATE users SET email = 'staff@example.com', pending_email = NULL WHERE username = 'staff1'",
    );
    const adminTok = await dk.createSession(store, 'admin1', { strong: true, client: 'web' });
    const adminJar = new Map<string, string>([['sid', adminTok]]);
    const createProvRes = await httpCall(port, 'POST', '/api/gates/5550100/sso', {
      jar: adminJar,
      body: {
        name: 'Gate OIDC',
        issuer,
        clientId,
        clientSecret: 'test-secret',
        allowedDomains: ['example.com'],
        autoCreate: false,
        passwords: true,
        maxAgeHours: 0,
      },
    });
    assert.equal(createProvRes.status, 201);
    const providerId = String((createProvRes.body.provider as Record<string, unknown>).id);
    await dk.run(
      store,
      'INSERT INTO user_identities (provider, subject, username, email, linked_at) VALUES ($1, $2, $3, $4, $5)',
      [providerId, 'idp-user-sub-1', 'staff1', 'staff@example.com', new Date().toISOString()],
    );

    // W2A1-26: Real browser-hop with two separate cookie jars (app vs system browser).
    const appJar = new Map<string, string>();
    const browserJar = new Map<string, string>();

    const startRes = await httpCall(port, 'POST', '/api/sso/start', {
      jar: appJar,
      body: { provider: providerId, native: true },
    });
    assert.equal(startRes.status, 200);
    assert.equal(appJar.size, 0, 'native /api/sso/start must not set dk_sso on app client');
    const beginUrl = new URL(String(startRes.body.url));
    const nativeVerifier = String(startRes.body.nativeVerifier);
    assert.ok(nativeVerifier.length >= 32);

    // Browser opens /api/sso/begin?t=... -> receives dk_sso cookie + redirect to IdP.
    const beginRes = await httpCall(port, 'GET', `${beginUrl.pathname}${beginUrl.search}`, {
      jar: browserJar,
    });
    assert.equal(beginRes.status, 302);
    assert.ok(browserJar.has('dk_sso'), 'browser must receive dk_sso flow cookie');
    const idpUrl = new URL(beginRes.headers.location ?? '');
    assert.equal(`${idpUrl.origin}${idpUrl.pathname}`, `${issuer}/authorize`);
    const state = idpUrl.searchParams.get('state') ?? '';
    lastNonce = idpUrl.searchParams.get('nonce') ?? '';
    assert.ok(state && lastNonce);

    // Init-ticket reuse is rejected.
    const reuseRes = await httpCall(port, 'GET', `${beginUrl.pathname}${beginUrl.search}`, {
      jar: new Map<string, string>(),
    });
    assert.equal(reuseRes.status, 302);
    assert.match(reuseRes.headers.location ?? '', /^doorking:\/\/sso\/callback\?error=/);

    // Missing flow cookie on callback is rejected (using a separate flow so the real browser flow stays intact).
    const noCookieStart = await httpCall(port, 'POST', '/api/sso/start', {
      jar: new Map<string, string>(),
      body: { provider: providerId, native: true },
    });
    const noCookieBeginUrl = new URL(String(noCookieStart.body.url));
    const noCookieBegin = await httpCall(
      port,
      'GET',
      `${noCookieBeginUrl.pathname}${noCookieBeginUrl.search}`,
      { jar: new Map<string, string>() },
    );
    const noCookieState =
      new URL(noCookieBegin.headers.location ?? '').searchParams.get('state') ?? '';
    const missingCookieRes = await httpCall(
      port,
      'GET',
      `/api/sso/${providerId}/callback?state=${encodeURIComponent(noCookieState)}&code=idp-code-1`,
      { jar: new Map<string, string>() },
    );
    assert.equal(missingCookieRes.status, 302);
    assert.match(missingCookieRes.headers.location ?? '', /^doorking:\/\/sso\/callback\?error=/);

    // Browser finishes callback with its flow cookie -> redirected to doorking://sso/callback?code=...
    const cbRes = await httpCall(
      port,
      'GET',
      `/api/sso/${providerId}/callback?state=${encodeURIComponent(state)}&code=idp-code-1`,
      { jar: browserJar },
    );
    assert.equal(cbRes.status, 302);
    const appDeepLink = new URL(cbRes.headers.location ?? '');
    assert.equal(appDeepLink.protocol, 'doorking:');
    const exchangeCode = appDeepLink.searchParams.get('code') ?? '';
    assert.ok(exchangeCode.length > 0, `expected code in ${appDeepLink.toString()}`);

    // Correct PKCE verifier succeeds and returns session token.
    const goodPkce = await httpCall(port, 'POST', '/api/sso/native-exchange', {
      jar: appJar,
      body: { code: exchangeCode, verifier: nativeVerifier },
    });
    assert.equal(goodPkce.status, 200);
    assert.equal(goodPkce.body.ok, true);

    // Wrong PKCE verifier is rejected on a fresh native flow.
    const badStart = await httpCall(port, 'POST', '/api/sso/start', {
      jar: new Map<string, string>(),
      body: { provider: providerId, native: true },
    });
    const badBeginUrl = new URL(String(badStart.body.url));
    const badJar = new Map<string, string>();
    const badBeginRes = await httpCall(
      port,
      'GET',
      `${badBeginUrl.pathname}${badBeginUrl.search}`,
      {
        jar: badJar,
      },
    );
    const badIdpUrl = new URL(badBeginRes.headers.location ?? '');
    const badState = badIdpUrl.searchParams.get('state') ?? '';
    lastNonce = badIdpUrl.searchParams.get('nonce') ?? '';
    const badCb = await httpCall(
      port,
      'GET',
      `/api/sso/${providerId}/callback?state=${encodeURIComponent(badState)}&code=idp-code-2`,
      { jar: badJar },
    );
    const badCode = new URL(badCb.headers.location ?? '').searchParams.get('code') ?? '';
    const badPkce = await httpCall(port, 'POST', '/api/sso/native-exchange', {
      jar: new Map<string, string>(),
      body: { code: badCode, verifier: 'wrong-verifier' },
    });
    assert.ok(badPkce.status >= 400 && badPkce.status < 500);

    // W2A1-21: Failed gate-SSO login appears in that gate's login-audit.
    const failStart = await httpCall(port, 'POST', '/api/sso/start', {
      jar: new Map<string, string>(),
      body: { provider: providerId, native: true },
    });
    const failBegin = new URL(String(failStart.body.url));
    const failJar = new Map<string, string>();
    const failBeginRes = await httpCall(port, 'GET', `${failBegin.pathname}${failBegin.search}`, {
      jar: failJar,
    });
    const failState = new URL(failBeginRes.headers.location ?? '').searchParams.get('state') ?? '';
    const failCb = await httpCall(
      port,
      'GET',
      `/api/sso/${providerId}/callback?state=${encodeURIComponent(failState)}&error=access_denied`,
      { jar: failJar },
    );
    assert.equal(failCb.status, 302);
    assert.match(failCb.headers.location ?? '', /error=/);

    const auditRes = await httpCall(port, 'GET', '/api/gates/5550100/login-audit', {
      jar: adminJar,
    });
    assert.equal(auditRes.status, 200);
    const entries = (auditRes.body.entries ?? []) as Array<Record<string, unknown>>;
    assert.ok(
      entries.some((e) => e.method === `sso:${providerId}` && e.outcome === 'failed'),
      'expected failed gate-SSO attempt in 5550100 login-audit',
    );

    // W2A1-22: 300-character username returns normal 401 refusal instead of 503.
    const longUserRes = await httpCall(port, 'POST', '/api/session', {
      headers: { 'X-Forwarded-For': '198.51.100.10' },
      body: { user: 'u'.repeat(300), password: 'wrong-password' },
    });
    assert.equal(longUserRes.status, 401);

    // W2A1-22: Two IPv6 addresses in the same /64 share the route rate limit (PER_ADDRESS = 30).
    let lastStatus = 0;
    for (let i = 0; i < 31; i++) {
      const addr = i < 15 ? '2001:db8:1:2::1' : '2001:db8:1:2:abcd::9999';
      const r = await httpCall(port, 'POST', '/api/sso/google-nonce', {
        headers: { 'X-Forwarded-For': addr },
        body: { provider: providerId },
      });
      lastStatus = r.status;
    }
    assert.equal(lastStatus, 429, 'IPv6 addresses in same /64 must share rate limit');
  } finally {
    await app.stop();
    const adminPool = new pg.Pool(dbCfg);
    try {
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await adminPool.end();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyGoogleIdToken verifies RS256 and ES256 JWTs, enforces single-use nonce, claims, signature, and Workspace hd', async () => {
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaJwk = {
    ...rsa.publicKey.export({ format: 'jwk' }),
    kid: 'rsa-kid-1',
    use: 'sig',
    alg: 'RS256',
  };
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecJwk = {
    ...ec.publicKey.export({ format: 'jwk' }),
    kid: 'ec-kid-1',
    use: 'sig',
    alg: 'ES256',
  };
  const jwks = { keys: [rsaJwk, ecJwk] };

  const sso = new dk.SsoFlows();
  const now = 1_700_000_000_000;
  const nowSec = Math.floor(now / 1000);
  const baseProvider = googleProvider();

  const makeValidClaims = (
    nonce: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    iss: 'https://accounts.google.com',
    aud: baseProvider.clientId,
    sub: 'google-sub-123',
    email: 'Admin@Example.com',
    email_verified: true,
    name: 'Admin User',
    iat: nowSec - 10,
    exp: nowSec + 3600,
    nonce,
    ...extra,
  });

  // 1. Valid RS256 token succeeds and returns normalized identity + native: true.
  const n1 = sso.issueGoogleNonce(baseProvider.id, now);
  const t1 = signJwt({
    header: { kid: 'rsa-kid-1' },
    payload: makeValidClaims(n1, { auth_time: nowSec - 30, amr: ['mfa'] }),
    privateKey: rsa.privateKey,
  });
  const r1 = await dk.verifyGoogleIdToken(sso, baseProvider, t1, n1, now, undefined, jwks);
  assert.equal(r1.mode, 'signin');
  assert.equal(r1.native, true);
  assert.equal(r1.strong, true);
  assert.equal(r1.identity.subject, 'google-sub-123');
  assert.equal(r1.identity.email, 'admin@example.com');
  assert.equal(r1.identity.emailVerified, true);

  // 2. Nonce is strictly single-use: replaying the same token+nonce fails with 401.
  await assert.rejects(
    dk.verifyGoogleIdToken(sso, baseProvider, t1, n1, now + 1000, undefined, jwks),
    httpErr((e) => e.status === 401 && /expired or was already used/.test(e.message)),
  );

  // 3. Valid ES256 token also succeeds (ieee-p1363 signature).
  const nEs = sso.issueGoogleNonce(baseProvider.id, now);
  const tEs = signJwt({
    header: { kid: 'ec-kid-1' },
    payload: makeValidClaims(nEs, {
      iss: 'accounts.google.com',
      aud: ['other-aud', baseProvider.clientId],
    }),
    privateKey: ec.privateKey,
    alg: 'ES256',
  });
  const rEs = await dk.verifyGoogleIdToken(sso, baseProvider, tEs, nEs, now, undefined, jwks);
  assert.equal(rEs.identity.subject, 'google-sub-123');

  // 4. Rejects non-Google provider or Google provider with nativeGoogle=false with 400.
  const entra = googleProvider({
    id: 'entra',
    name: 'Entra',
    issuer: 'https://login.microsoftonline.com/common/v2.0',
  });
  await assert.rejects(
    dk.verifyGoogleIdToken(sso, entra, t1, 'any-nonce', now, undefined, jwks),
    httpErr((e) => e.status === 400),
  );
  const webOnlyGoogle = googleProvider({ nativeGoogle: false });
  await assert.rejects(
    dk.verifyGoogleIdToken(sso, webOnlyGoogle, t1, 'any-nonce', now, undefined, jwks),
    httpErr((e) => e.status === 400),
  );

  // 5. Rejects expired nonce (after 5 minutes).
  const nExpired = sso.issueGoogleNonce(baseProvider.id, now);
  const tExpiredNonce = signJwt({
    header: { kid: 'rsa-kid-1' },
    payload: makeValidClaims(nExpired),
    privateKey: rsa.privateKey,
  });
  await assert.rejects(
    dk.verifyGoogleIdToken(
      sso,
      baseProvider,
      tExpiredNonce,
      nExpired,
      now + 5 * 60_000,
      undefined,
      jwks,
    ),
    httpErr((e) => e.status === 401 && /expired or was already used/.test(e.message)),
  );

  // 6. Rejects wrong aud.
  const nAud = sso.issueGoogleNonce(baseProvider.id, now);
  const tAud = signJwt({
    header: { kid: 'rsa-kid-1' },
    payload: makeValidClaims(nAud, { aud: 'wrong-client.apps.googleusercontent.com' }),
    privateKey: rsa.privateKey,
  });
  await assert.rejects(
    dk.verifyGoogleIdToken(sso, baseProvider, tAud, nAud, now, undefined, jwks),
    httpErr((e) => e.status === 401 && /audience/.test(e.message)),
  );

  // 7. Rejects wrong iss.
  const nIss = sso.issueGoogleNonce(baseProvider.id, now);
  const tIss = signJwt({
    header: { kid: 'rsa-kid-1' },
    payload: makeValidClaims(nIss, { iss: 'https://evil.example.com' }),
    privateKey: rsa.privateKey,
  });
  await assert.rejects(
    dk.verifyGoogleIdToken(sso, baseProvider, tIss, nIss, now, undefined, jwks),
    httpErr((e) => e.status === 401 && /issuer/.test(e.message)),
  );

  // 8. Rejects expired exp (beyond 60s skew).
  const nExp = sso.issueGoogleNonce(baseProvider.id, now);
  const tExp = signJwt({
    header: { kid: 'rsa-kid-1' },
    payload: makeValidClaims(nExp, { exp: nowSec - 61 }),
    privateKey: rsa.privateKey,
  });
  await assert.rejects(
    dk.verifyGoogleIdToken(sso, baseProvider, tExp, nExp, now, undefined, jwks),
    httpErr((e) => e.status === 401 && /expired/.test(e.message)),
  );

  // 9. Rejects iat more than 5 minutes in the future.
  const nIat = sso.issueGoogleNonce(baseProvider.id, now);
  const tIat = signJwt({
    header: { kid: 'rsa-kid-1' },
    payload: makeValidClaims(nIat, { iat: nowSec + 301 }),
    privateKey: rsa.privateKey,
  });
  await assert.rejects(
    dk.verifyGoogleIdToken(sso, baseProvider, tIat, nIat, now, undefined, jwks),
    httpErr((e) => e.status === 401 && /issued-at/.test(e.message)),
  );

  // 10. Rejects mismatched nonce inside JWT.
  const nMismatch = sso.issueGoogleNonce(baseProvider.id, now);
  const tMismatch = signJwt({
    header: { kid: 'rsa-kid-1' },
    payload: makeValidClaims('different-nonce'),
    privateKey: rsa.privateKey,
  });
  await assert.rejects(
    dk.verifyGoogleIdToken(sso, baseProvider, tMismatch, nMismatch, now, undefined, jwks),
    httpErr((e) => e.status === 401 && /nonce/.test(e.message)),
  );

  // 11. Rejects tampered signature.
  const nTamper = sso.issueGoogleNonce(baseProvider.id, now);
  const tTamper = signJwt({
    header: { kid: 'rsa-kid-1' },
    payload: makeValidClaims(nTamper),
    privateKey: rsa.privateKey,
  });
  const segs = tTamper.split('.');
  const badPayload = Buffer.from(
    JSON.stringify(makeValidClaims(nTamper, { sub: 'evil-sub' })),
  ).toString('base64url');
  await assert.rejects(
    dk.verifyGoogleIdToken(
      sso,
      baseProvider,
      `${segs[0]}.${badPayload}.${segs[2]}`,
      nTamper,
      now,
      undefined,
      jwks,
    ),
    httpErr((e) => e.status === 401 && /signature/.test(e.message)),
  );

  // 12. Rejects unverified email.
  const nUnverified = sso.issueGoogleNonce(baseProvider.id, now);
  const tUnverified = signJwt({
    header: { kid: 'rsa-kid-1' },
    payload: makeValidClaims(nUnverified, { email_verified: false }),
    privateKey: rsa.privateKey,
  });
  await assert.rejects(
    dk.verifyGoogleIdToken(sso, baseProvider, tUnverified, nUnverified, now, undefined, jwks),
    httpErr((e) => e.status === 403 && /verified/.test(e.message)),
  );

  // 13. Enforces Google Workspace allowedDomains + hd claim.
  const workspaceProvider = googleProvider({ allowedDomains: ['example.com'] });

  // Wrong email domain rejected.
  const nDom = sso.issueGoogleNonce(workspaceProvider.id, now);
  const tDom = signJwt({
    header: { kid: 'rsa-kid-1' },
    payload: makeValidClaims(nDom, { email: 'user@other.com', hd: 'other.com' }),
    privateKey: rsa.privateKey,
  });
  await assert.rejects(
    dk.verifyGoogleIdToken(sso, workspaceProvider, tDom, nDom, now, undefined, jwks),
    httpErr((e) => e.status === 403 && /example\.com/.test(e.message)),
  );

  // Personal Google account with work email (missing hd) rejected.
  const nNoHd = sso.issueGoogleNonce(workspaceProvider.id, now);
  const tNoHd = signJwt({
    header: { kid: 'rsa-kid-1' },
    payload: makeValidClaims(nNoHd, { email: 'admin@example.com' }),
    privateKey: rsa.privateKey,
  });
  await assert.rejects(
    dk.verifyGoogleIdToken(sso, workspaceProvider, tNoHd, nNoHd, now, undefined, jwks),
    httpErr((e) => e.status === 403 && /Workspace/.test(e.message)),
  );

  // Valid Workspace account with matching hd succeeds.
  const nOkHd = sso.issueGoogleNonce(workspaceProvider.id, now);
  const tOkHd = signJwt({
    header: { kid: 'rsa-kid-1' },
    payload: makeValidClaims(nOkHd, { email: 'admin@example.com', hd: 'Example.com' }),
    privateKey: rsa.privateKey,
  });
  const rOkHd = await dk.verifyGoogleIdToken(
    sso,
    workspaceProvider,
    tOkHd,
    nOkHd,
    now,
    undefined,
    jwks,
  );
  assert.equal(rOkHd.identity.email, 'admin@example.com');
  assert.equal(rOkHd.identity.hd, 'example.com');

  // 14. Enforces maxAgeHours when > 0, leaving maxAgeHours === 0 untouched.
  const maxAgeProvider = googleProvider({ maxAgeHours: 2 });

  // Missing auth_time rejected when maxAgeHours > 0.
  const nNoAuthTime = sso.issueGoogleNonce(maxAgeProvider.id, now);
  const tNoAuthTime = signJwt({
    header: { kid: 'rsa-kid-1' },
    payload: makeValidClaims(nNoAuthTime),
    privateKey: rsa.privateKey,
  });
  await assert.rejects(
    dk.verifyGoogleIdToken(sso, maxAgeProvider, tNoAuthTime, nNoAuthTime, now, undefined, jwks),
    httpErr((e) => e.status === 400 && /auth_time/.test(e.message)),
  );

  // Stale auth_time (> 2h + 2m skew) rejected when maxAgeHours > 0.
  const nStale = sso.issueGoogleNonce(maxAgeProvider.id, now);
  const tStale = signJwt({
    header: { kid: 'rsa-kid-1' },
    payload: makeValidClaims(nStale, { auth_time: nowSec - 3 * 3600 }),
    privateKey: rsa.privateKey,
  });
  await assert.rejects(
    dk.verifyGoogleIdToken(sso, maxAgeProvider, tStale, nStale, now, undefined, jwks),
    httpErr((e) => e.status === 400 && /more than 2 hours old/.test(e.message)),
  );

  // Fresh auth_time accepted when maxAgeHours > 0.
  const nFresh = sso.issueGoogleNonce(maxAgeProvider.id, now);
  const tFresh = signJwt({
    header: { kid: 'rsa-kid-1' },
    payload: makeValidClaims(nFresh, { auth_time: nowSec - 60 }),
    privateKey: rsa.privateKey,
  });
  const rFresh = await dk.verifyGoogleIdToken(
    sso,
    maxAgeProvider,
    tFresh,
    nFresh,
    now,
    undefined,
    jwks,
  );
  assert.equal(rFresh.identity.subject, 'google-sub-123');
});
