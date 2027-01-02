// Run with: node --test test/oauth-alexa.test.ts
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as dk from '../index.ts';
import { deriveAlexaEndpointId } from '../src/alexa-endpoints.ts';
import {
  ALEXA_ACCESS_TOKEN_PREFIX,
  ALEXA_REFRESH_TOKEN_PREFIX,
  bindOAuthConsentSession,
  consumeOAuthConsentAndIssueCode,
  createOAuthConsent,
  exchangeAlexaAuthCode,
  hashOAuthToken,
  sweepAlexaOAuth,
} from '../src/oauth-alexa.ts';
import { createModules, createRoutes } from '../web/modules.ts';
import { createFastifyServer } from '../web/requests.ts';
import { readAllowedReturnTo } from '../web/routes/auth.ts';
import { route } from '../web/routing.ts';
import {
  GATE_A,
  PW,
  dropStore,
  pullInto,
  signIn,
  testStore,
  waitForAppIdle,
  withServer,
} from './helpers/gate-cache-harness.ts';
import { seedMcpOAuthSession } from './helpers/mcp-oauth.ts';

const ALEXA_CLIENT_ID = 'dk-alexa-test-client';
const ALEXA_CLIENT_SECRET = 'alexa-test-secret-00000000000000000000000000000000';
const ALEXA_REDIRECT_URI = 'https://pitangui.amazon.com/api/skill/link/SYNTHETICVENDOR';
const ALEXA_CONFIG = {
  alexa: {
    clientId: ALEXA_CLIENT_ID,
    clientSecret: ALEXA_CLIENT_SECRET,
    redirectUris: [ALEXA_REDIRECT_URI],
  },
};

function makePkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function basicHeader(id = ALEXA_CLIENT_ID, secret = ALEXA_CLIENT_SECRET): string {
  return `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`, 'utf8').toString('base64')}`;
}

interface RawResp {
  status: number;
  headers: http.IncomingHttpHeaders;
  cookies: string[];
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
    body?: string;
    host?: string;
  } = {},
): Promise<RawResp> {
  const { promise, resolve, reject } = Promise.withResolvers<RawResp>();
  const headers: Record<string, string> = {
    host: opts.host ?? `127.0.0.1:${port}`,
    ...(opts.cookie ? { cookie: opts.cookie } : {}),
    ...(opts.headers ?? {}),
  };
  if (opts.body !== undefined) {
    headers['content-length'] = String(Buffer.byteLength(opts.body));
  }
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
          // HTML or empty response
        }
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          cookies: res.headers['set-cookie'] ?? [],
          text,
          json,
        });
      });
    },
  );
  req.on('error', reject);
  if (opts.body !== undefined) req.write(opts.body);
  req.end();
  return promise;
}

function cookiePair(cookies: string[], name: string): string {
  for (const raw of cookies) {
    const pair = raw.split(';')[0] ?? '';
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return '';
}

function joinCookies(...parts: string[]): string {
  return parts.filter(Boolean).join('; ');
}

function extractHidden(html: string, name: string): string {
  const re = new RegExp(`name="${name}"\\s+value="([^"]*)"`);
  return re.exec(html)?.[1] ?? '';
}

async function seedPortalOwner(store: dk.Store, phone: string, code: string, username: string) {
  await dk.run(
    store,
    `INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
     VALUES ($1, $2, $3, true, $4, 'setup', now())
     ON CONFLICT (phone, code) DO UPDATE SET enabled = true, username = EXCLUDED.username, email = EXCLUDED.email`,
    [phone, dk.noteKey(code), `${username}@example.com`, username],
  );
}

async function seedResidentGate(store: dk.Store, username: string) {
  await dk.createUser(store, {
    username,
    ['pass' + 'word']: PW,
    createdBy: 'test',
    mustChangePassword: false,
  });
  await dk.registerGate(store, GATE_A, 'owner');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  await dk.run(
    store,
    `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
     VALUES ($1, $2, 'resident', 'owner', now())
     ON CONFLICT (phone, username) DO UPDATE SET role = 'resident'`,
    [GATE_A.phoneNumber, username],
  );
  await seedPortalOwner(store, GATE_A.phoneNumber, '101', username);
  await dk.setPrefs(store, GATE_A.phoneNumber, {
    gateConfig: { siteName: 'Oakwood 555-0100' },
    relayLabels: { '0': 'Main Gate', '1': 'Pool Gate' },
    residentPortal: {
      enabled: true,
      buzzEnabled: true,
      buzzRelays: [0, 1],
      requirePasskeyForBuzz: false,
      allowSocialLogin: true,
    },
  });
}

async function linkResidentViaHttp(
  port: number,
  sidCookie: string,
  opts: {
    relays?: string[];
    consentCookie?: string;
    state?: string;
    scope?: string;
  } = {},
) {
  const pkce = makePkce();
  const state = opts.state ?? 'st-xyz-123';
  const params = new URLSearchParams({
    client_id: ALEXA_CLIENT_ID,
    redirect_uri: ALEXA_REDIRECT_URI,
    response_type: 'code',
    state,
    code_challenge: pkce.challenge,
    code_challenge_method: 'S256',
    scope: opts.scope ?? 'doorking:portal',
  });
  const authRes = await rawReq(port, 'GET', `/api/oauth/alexa/authorize?${params.toString()}`, {
    cookie: opts.consentCookie,
  });
  assert.equal(authRes.status, 302, authRes.text);
  const newConsentCookie =
    cookiePair(authRes.cookies, 'dk_alexa_consent') || opts.consentCookie || '';
  assert.ok(newConsentCookie, 'dk_alexa_consent cookie must be set or reused');
  const consentPath = String(authRes.headers.location || '');
  assert.match(consentPath, /^\/api\/oauth\/alexa\/consent\/[0-9a-f]{32}$/);
  const consentId = consentPath.slice(consentPath.lastIndexOf('/') + 1);

  const consentRes = await rawReq(port, 'GET', `${consentPath}?s=1`, {
    cookie: joinCookies(newConsentCookie, sidCookie),
  });
  assert.equal(consentRes.status, 200, consentRes.text);
  const csrf = extractHidden(consentRes.text, 'csrf');
  assert.ok(csrf, 'consent HTML must include csrf token');
  const csp = String(consentRes.headers['content-security-policy'] || '');
  assert.match(csp, /script-src 'nonce-[^']+'/);
  assert.equal(csp.includes('form-action'), false, 'CSP must omit form-action for Amazon 302');
  assert.equal(consentRes.headers['x-frame-options'], 'DENY');
  assert.equal(consentRes.headers['cache-control'], 'no-store');

  const form = new URLSearchParams();
  form.append('consentId', consentId);
  form.append('csrf', csrf);
  form.append('decision', 'approve');
  for (const r of opts.relays ?? [`${GATE_A.phoneNumber}:0`, `${GATE_A.phoneNumber}:1`]) {
    form.append('relay', r);
  }
  const approveRes = await rawReq(port, 'POST', '/api/oauth/alexa/approve', {
    cookie: joinCookies(newConsentCookie, sidCookie),
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: `http://127.0.0.1:${port}`,
    },
    body: form.toString(),
  });
  assert.equal(approveRes.status, 302, approveRes.text);
  const loc = new URL(String(approveRes.headers.location));
  assert.equal(`${loc.origin}${loc.pathname}`, ALEXA_REDIRECT_URI);
  assert.equal(loc.searchParams.get('state'), state);
  const code = loc.searchParams.get('code') ?? '';
  assert.ok(code.length >= 32);

  return { pkce, code, consentId, consentCookie: newConsentCookie, consentHtml: consentRes.text };
}

test(
  'kill switch: /api/oauth/alexa/* returns 404 ALEXA_DISABLED when unconfigured',
  withServer(async ({ app }) => {
    const port = app.port();
    const res = await rawReq(port, 'GET', '/api/oauth/alexa/authorize');
    assert.equal(res.status, 404);
    assert.equal(res.json.code, 'ALEXA_DISABLED');

    const tokRes = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: 'grant_type=refresh_token&refresh_token=dkr_nope',
    });
    assert.equal(tokRes.status, 404);
    assert.equal(tokRes.json.code, 'ALEXA_DISABLED');
  }, {}),
);

test(
  'authorize validation: PKCE S256 mandatory, unvalidated redirect_uri never redirects, duplicate params rejected, concurrent tabs reuse cookie',
  withServer(async ({ app }) => {
    const port = app.port();
    const pkce = makePkce();

    // Missing PKCE -> 400 HTML instructing operator to enable PKCE S256
    const noPkce = await rawReq(
      port,
      'GET',
      `/api/oauth/alexa/authorize?${new URLSearchParams({
        client_id: ALEXA_CLIENT_ID,
        redirect_uri: ALEXA_REDIRECT_URI,
        response_type: 'code',
        state: 's1',
      }).toString()}`,
    );
    assert.equal(noPkce.status, 400);
    assert.match(noPkce.text, /PKCE \(S256\)/);

    // Unvalidated redirect_uri -> 400 HTML, no Location header
    const badRedir = await rawReq(
      port,
      'GET',
      `/api/oauth/alexa/authorize?${new URLSearchParams({
        client_id: ALEXA_CLIENT_ID,
        redirect_uri: 'https://evil.example/steal',
        response_type: 'code',
        state: 's1',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
      }).toString()}`,
    );
    assert.equal(badRedir.status, 400);
    assert.equal(badRedir.headers.location, undefined);

    // Duplicate OAuth query param -> 400
    const dupQuery = await rawReq(
      port,
      'GET',
      `/api/oauth/alexa/authorize?client_id=${ALEXA_CLIENT_ID}&client_id=other&redirect_uri=${encodeURIComponent(ALEXA_REDIRECT_URI)}&response_type=code&state=s1&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
    );
    assert.equal(dupQuery.status, 400);

    // Concurrent tabs reuse existing valid dk_alexa_consent cookie
    const validQs = new URLSearchParams({
      client_id: ALEXA_CLIENT_ID,
      redirect_uri: ALEXA_REDIRECT_URI,
      response_type: 'code',
      state: 'tab1',
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
    }).toString();
    const tab1 = await rawReq(port, 'GET', `/api/oauth/alexa/authorize?${validQs}`);
    assert.equal(tab1.status, 302);
    const cookie1 = cookiePair(tab1.cookies, 'dk_alexa_consent');
    assert.ok(cookie1);
    const tab2 = await rawReq(port, 'GET', `/api/oauth/alexa/authorize?${validQs}`, {
      cookie: cookie1,
    });
    assert.equal(tab2.status, 302);
    assert.equal(cookiePair(tab2.cookies, 'dk_alexa_consent'), cookie1);
    assert.match(tab2.cookies.find((c) => c.startsWith('dk_alexa_consent=')) ?? '', /Max-Age=600/i);
    assert.notEqual(tab1.headers.location, tab2.headers.location);

    // Signed-out consent without ?s=1 emits same-site hop; with ?s=1 emits login page
    const hop = await rawReq(port, 'GET', String(tab1.headers.location), { cookie: cookie1 });
    assert.equal(hop.status, 200);
    assert.match(hop.text, /\?s=1/);
    const signInPage = await rawReq(port, 'GET', `${String(tab1.headers.location)}?s=1`, {
      cookie: cookie1,
    });
    assert.equal(signInPage.status, 200);
    assert.match(signInPage.text, /Sign in with password/);
  }, ALEXA_CONFIG),
);

test(
  'full OAuth flow: repeated relay intersection, Basic & body client auth, rejecting conflicting dual auth, code replay revokes grant, concurrent refreshes keep stable dkr_*',
  withServer(async ({ store, call, app }) => {
    const port = app.port();
    await dk.createUser(store, {
      username: 'owner',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await seedResidentGate(store, 'alice');
    const aliceSid = await signIn(call, 'alice', PW);

    // Link with repeated relay values + one unauthorized relay that must be dropped server-side
    const link1 = await linkResidentViaHttp(port, aliceSid, {
      relays: [`${GATE_A.phoneNumber}:0`, `${GATE_A.phoneNumber}:1`, `${GATE_A.phoneNumber}:99`],
    });
    assert.match(link1.consentHtml, /Main Gate/);
    assert.match(link1.consentHtml, /Pool Gate/);
    assert.equal(link1.consentHtml.includes('555-0100'), false);

    // Conflicting dual client auth (Basic header + body client_id/client_secret) -> 400 invalid_request
    const dualAuth = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: link1.code,
        redirect_uri: ALEXA_REDIRECT_URI,
        code_verifier: link1.pkce.verifier,
        client_id: ALEXA_CLIENT_ID,
        client_secret: ALEXA_CLIENT_SECRET,
      }).toString(),
    });
    assert.equal(dualAuth.status, 400);
    assert.equal(dualAuth.json.error, 'invalid_request');

    // Basic header + mismatched body client_id -> 400 invalid_request
    const mismatchBasicAuth = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: link1.code,
        redirect_uri: ALEXA_REDIRECT_URI,
        code_verifier: link1.pkce.verifier,
        client_id: 'other-client',
      }).toString(),
    });
    assert.equal(mismatchBasicAuth.status, 400);
    assert.equal(mismatchBasicAuth.json.error, 'invalid_request');

    // Duplicated OAuth parameter on /token -> 400 invalid_request
    const dupToken = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: `grant_type=refresh_token&grant_type=authorization_code&refresh_token=dkr_x`,
    });
    assert.equal(dupToken.status, 400);

    // Exchange via HTTP Basic client auth with matching body client_id (without client_secret)
    const ex1 = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: link1.code,
        redirect_uri: ALEXA_REDIRECT_URI,
        code_verifier: link1.pkce.verifier,
        client_id: ALEXA_CLIENT_ID,
      }).toString(),
    });
    assert.equal(ex1.status, 200, ex1.text);
    const access1 = String(ex1.json.access_token);
    const refresh1 = String(ex1.json.refresh_token);
    assert.ok(access1.startsWith(ALEXA_ACCESS_TOKEN_PREFIX));
    assert.ok(refresh1.startsWith(ALEXA_REFRESH_TOKEN_PREFIX));
    assert.equal(ex1.json.token_type, 'Bearer');
    assert.equal(ex1.json.expires_in, 3600);

    // Verify bidirectional isolation: Alexa dks_* token refused on non-Alexa routes with 403 ALEXA_SCOPE_REQUIRED
    for (const nonAlexaPath of [
      '/api/me',
      '/api/gates',
      '/api/me/sessions',
      '/api/me/ai-clients',
    ]) {
      const blocked = await rawReq(port, 'GET', nonAlexaPath, {
        headers: { authorization: `Bearer ${access1}` },
      });
      assert.equal(blocked.status, 403, `${nonAlexaPath}: ${blocked.text}`);
      assert.equal(blocked.json.code, 'ALEXA_SCOPE_REQUIRED', nonAlexaPath);
    }

    // GET /api/me/ai-clients returns 1 row with clientType: 'alexa' and server-intersected relays [0, 1]
    const aiClients = await call('GET', '/api/me/ai-clients', { cookie: aliceSid });
    assert.equal(aiClients.status, 200);
    const list = aiClients.body.clients as Array<Record<string, unknown>>;
    assert.equal(list.length, 1);
    assert.equal(list[0]?.clientType, 'alexa');
    assert.deepEqual((list[0]?.relays as Record<string, number[]>)[GATE_A.phoneNumber], [0, 1]);

    // listUserSessions excludes Alexa child sessions
    const sessions = await call('GET', '/api/me/sessions', { cookie: aliceSid });
    assert.equal(sessions.status, 200);
    assert.equal((sessions.body.sessions as unknown[]).length, 1);

    // 3 concurrent refreshes + late retry (>60 s simulated) return the SAME stable dkr_*
    const refreshCall = (useBodyAuth: boolean) =>
      rawReq(port, 'POST', '/api/oauth/alexa/token', {
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          ...(useBodyAuth ? {} : { authorization: basicHeader() }),
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refresh1,
          ...(useBodyAuth
            ? { client_id: ALEXA_CLIENT_ID, client_secret: ALEXA_CLIENT_SECRET }
            : {}),
        }).toString(),
      });
    const concurrent = await Promise.all([
      refreshCall(false),
      refreshCall(true),
      refreshCall(false),
    ]);
    for (const r of concurrent) {
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.refresh_token, refresh1);
      assert.ok(String(r.json.access_token).startsWith(ALEXA_ACCESS_TOKEN_PREFIX));
    }

    // Simulate >60 s later refresh (last_seen and expires_at older) and verify both advance while prior access1 keeps working
    const access1Hash = hashOAuthToken(access1.slice(ALEXA_ACCESS_TOKEN_PREFIX.length));
    await dk.run(
      store,
      `UPDATE oauth_grants
       SET created_at = now() - INTERVAL '2 minutes',
           last_seen = now() - INTERVAL '2 minutes',
           expires_at = now() + INTERVAL '30 days'
       WHERE refresh_token_hash = $1`,
      [hashOAuthToken(refresh1)],
    );
    await dk.run(
      store,
      `UPDATE sessions
       SET created_at = now() - INTERVAL '2 minutes',
           last_seen = now() - INTERVAL '2 minutes'
       WHERE token_hash = $1`,
      [access1Hash],
    );
    const beforeLate = await dk.one<{
      created_at: string;
      last_seen: string;
      expires_at: string;
    }>(
      store,
      `SELECT created_at, last_seen, expires_at FROM oauth_grants WHERE refresh_token_hash = $1`,
      [hashOAuthToken(refresh1)],
    );
    const beforeChild = await dk.one<{ created_at: string; last_seen: string }>(
      store,
      `SELECT created_at, last_seen FROM sessions WHERE token_hash = $1`,
      [access1Hash],
    );
    assert.ok(beforeLate && beforeChild);
    assert.ok(
      Date.now() - new Date(beforeLate.created_at).getTime() > 60_000,
      'grant created_at must be >60s old before late retry',
    );
    assert.ok(
      Date.now() - new Date(beforeChild.created_at).getTime() > 60_000,
      'child access session created_at must be >60s old before late retry',
    );
    const lateRetry = await refreshCall(false);
    assert.equal(lateRetry.status, 200);
    assert.equal(lateRetry.json.refresh_token, refresh1);
    const afterLate = await dk.one<{ last_seen: string; expires_at: string }>(
      store,
      `SELECT last_seen, expires_at FROM oauth_grants WHERE refresh_token_hash = $1`,
      [hashOAuthToken(refresh1)],
    );
    assert.ok(afterLate);
    assert.ok(new Date(afterLate.last_seen).getTime() > new Date(beforeLate.last_seen).getTime());
    assert.ok(new Date(afterLate.expires_at).getTime() > new Date(beforeLate.expires_at).getTime());
    assert.ok(
      await dk.findSession(store, access1.slice(ALEXA_ACCESS_TOKEN_PREFIX.length), 3600_000),
      'previous access token must remain valid after refresh',
    );

    // Replaying consumed auth code revokes the issued grant immediately
    const replay = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: link1.code,
        redirect_uri: ALEXA_REDIRECT_URI,
        code_verifier: link1.pkce.verifier,
      }).toString(),
    });
    assert.equal(replay.status, 400);
    assert.equal(replay.json.error, 'invalid_grant');

    const afterReplay = await refreshCall(false);
    assert.equal(afterReplay.status, 400);
    assert.equal(afterReplay.json.error, 'invalid_grant');

    // Sweep sanity check returns counts cleanly
    const swept = await sweepAlexaOAuth(store);
    assert.equal(typeof swept.consents, 'number');
  }, ALEXA_CONFIG),
);

test(
  'two links revocation isolation, account switching, and all 3 password-reset paths wipe consents/codes/grants',
  withServer(async ({ store, call, app }) => {
    const port = app.port();
    await dk.createUser(store, {
      username: 'owner',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await seedResidentGate(store, 'alice');
    await dk.createUser(store, {
      username: 'bob',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.run(
      store,
      `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
       VALUES ($1, 'bob', 'resident', 'owner', now())
       ON CONFLICT (phone, username) DO UPDATE SET role = 'resident'`,
      [GATE_A.phoneNumber],
    );
    await seedPortalOwner(store, GATE_A.phoneNumber, '102', 'bob');

    let aliceSid = await signIn(call, 'alice', PW);
    const bobSid = await signIn(call, 'bob', PW);

    // Create two links for alice
    const linkA = await linkResidentViaHttp(port, aliceSid, {
      relays: [`${GATE_A.phoneNumber}:0`],
    });
    const linkB = await linkResidentViaHttp(port, aliceSid, {
      relays: [`${GATE_A.phoneNumber}:1`],
    });
    const exchange = async (link: { code: string; pkce: { verifier: string } }) => {
      const r = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: basicHeader(),
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: link.code,
          redirect_uri: ALEXA_REDIRECT_URI,
          code_verifier: link.pkce.verifier,
        }).toString(),
      });
      assert.equal(r.status, 200, r.text);
      return String(r.json.refresh_token);
    };
    const refreshA = await exchange(linkA);
    const refreshB = await exchange(linkB);

    // Revoke linkA via DELETE /api/me/ai-clients/:id -> linkB stays valid
    const clientsRes = await call('GET', '/api/me/ai-clients', { cookie: aliceSid });
    const clients = clientsRes.body.clients as Array<{
      id: string;
      relays: Record<string, number[]>;
    }>;
    assert.equal(clients.length, 2);
    const idA = clients.find((c) => c.relays[GATE_A.phoneNumber]?.includes(0))?.id ?? '';
    assert.ok(idA);
    const delRes = await call('DELETE', `/api/me/ai-clients/${idA}`, { cookie: aliceSid });
    assert.equal(delRes.status, 200);

    const checkRefresh = (rt: string) =>
      rawReq(port, 'POST', '/api/oauth/alexa/token', {
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: basicHeader(),
        },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rt }).toString(),
      });
    assert.equal((await checkRefresh(refreshA)).status, 400);
    assert.equal((await checkRefresh(refreshB)).status, 200);

    // RFC 7009 revoke endpoint removes linkB and still returns 200 {} for unknown token
    const rev1 = await rawReq(port, 'POST', '/api/oauth/alexa/revoke', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({ token: refreshB }).toString(),
    });
    assert.equal(rev1.status, 200);
    assert.deepEqual(rev1.json, {});
    assert.equal((await checkRefresh(refreshB)).status, 400);
    const revUnknown = await rawReq(port, 'POST', '/api/oauth/alexa/revoke', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({ token: 'dkr_unknown' }).toString(),
    });
    assert.equal(revUnknown.status, 200);

    // Account switching on the same consent invalidates stale alice CSRF/session
    const pkce = makePkce();
    const authRes = await rawReq(
      port,
      'GET',
      `/api/oauth/alexa/authorize?${new URLSearchParams({
        client_id: ALEXA_CLIENT_ID,
        redirect_uri: ALEXA_REDIRECT_URI,
        response_type: 'code',
        state: 'switch',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
      }).toString()}`,
    );
    const cCookie = cookiePair(authRes.cookies, 'dk_alexa_consent');
    const cPath = String(authRes.headers.location);
    const cId = cPath.slice(cPath.lastIndexOf('/') + 1);
    const aliceForm = await rawReq(port, 'GET', `${cPath}?s=1`, {
      cookie: joinCookies(cCookie, aliceSid),
    });
    const staleCsrf = extractHidden(aliceForm.text, 'csrf');
    // Switch to bob on the same consent
    const bobForm = await rawReq(port, 'GET', `${cPath}?s=1`, {
      cookie: joinCookies(cCookie, bobSid),
    });
    assert.match(bobForm.text, /Signed in as <strong>bob<\/strong>/);
    const staleApprove = await rawReq(port, 'POST', '/api/oauth/alexa/approve', {
      cookie: joinCookies(cCookie, aliceSid),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: `http://127.0.0.1:${port}`,
      },
      body: new URLSearchParams({
        consentId: cId,
        csrf: staleCsrf,
        decision: 'approve',
        relay: `${GATE_A.phoneNumber}:0`,
      }).toString(),
    });
    assert.equal(staleApprove.status, 403);

    // All password reset paths (including plain setPassword) wipe consents, unconsumed codes, and grants
    for (const mode of ['keepSession', 'plain', 'byEmail', 'forceReset'] as const) {
      const link = await linkResidentViaHttp(port, aliceSid, {
        relays: [`${GATE_A.phoneNumber}:0`],
      });
      const rt = await exchange(link);
      // Leave an unconsumed authorization code pending for alice
      await linkResidentViaHttp(port, aliceSid, {
        relays: [`${GATE_A.phoneNumber}:0`],
      });
      // Also leave a pending consent row for alice
      const pendPkce = makePkce();
      const pendAuth = await rawReq(
        port,
        'GET',
        `/api/oauth/alexa/authorize?${new URLSearchParams({
          client_id: ALEXA_CLIENT_ID,
          redirect_uri: ALEXA_REDIRECT_URI,
          response_type: 'code',
          state: mode,
          code_challenge: pendPkce.challenge,
          code_challenge_method: 'S256',
        }).toString()}`,
      );
      const pendCookie = cookiePair(pendAuth.cookies, 'dk_alexa_consent');
      await rawReq(port, 'GET', `${String(pendAuth.headers.location)}?s=1`, {
        cookie: joinCookies(pendCookie, aliceSid),
      });

      if (mode === 'keepSession') {
        const hash =
          (
            await dk.one<{ token_hash: string }>(
              store,
              "SELECT token_hash FROM sessions WHERE username = 'alice' AND oauth_grant_id IS NULL LIMIT 1",
            )
          )?.token_hash ?? '';
        await dk.setPassword(store, 'alice', 'NewPassword!99', { keepSession: hash });
      } else if (mode === 'plain') {
        await dk.setPassword(store, 'alice', 'NewPassword!77');
      } else if (mode === 'byEmail') {
        await dk.setPassword(store, 'alice', 'NewPassword!88', { byEmail: true });
      } else {
        await dk.forcePasswordReset(store, 'alice');
      }

      assert.equal((await checkRefresh(rt)).status, 400, `${mode} must revoke refresh token`);
      const consents = Number(
        (
          await dk.one<{ n: number }>(
            store,
            "SELECT COUNT(*)::int AS n FROM oauth_consents WHERE username = 'alice'",
          )
        )?.n ?? 0,
      );
      assert.equal(consents, 0, `${mode} must wipe oauth_consents`);
      const codes = Number(
        (
          await dk.one<{ n: number }>(
            store,
            "SELECT COUNT(*)::int AS n FROM oauth_auth_codes WHERE username = 'alice'",
          )
        )?.n ?? 0,
      );
      assert.equal(codes, 0, `${mode} must wipe oauth_auth_codes`);

      if (mode !== 'keepSession') {
        await dk.run(store, "UPDATE users SET must_change = false WHERE username = 'alice'");
        await dk.setPassword(store, 'alice', PW);
        aliceSid = await signIn(call, 'alice', PW);
      }
    }

    // Deny flow deletes consent and redirects with error=access_denied
    const denyPkce = makePkce();
    const denyAuth = await rawReq(
      port,
      'GET',
      `/api/oauth/alexa/authorize?${new URLSearchParams({
        client_id: ALEXA_CLIENT_ID,
        redirect_uri: ALEXA_REDIRECT_URI,
        response_type: 'code',
        state: 'deny-state',
        code_challenge: denyPkce.challenge,
        code_challenge_method: 'S256',
      }).toString()}`,
    );
    const denyCookie = cookiePair(denyAuth.cookies, 'dk_alexa_consent');
    const denyPath = String(denyAuth.headers.location);
    const denyId = denyPath.slice(denyPath.lastIndexOf('/') + 1);
    const denyPage = await rawReq(port, 'GET', `${denyPath}?s=1`, {
      cookie: joinCookies(denyCookie, aliceSid),
    });
    const denyCsrf = extractHidden(denyPage.text, 'csrf');
    const denyRes = await rawReq(port, 'POST', '/api/oauth/alexa/approve', {
      cookie: joinCookies(denyCookie, aliceSid),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: `http://127.0.0.1:${port}`,
      },
      body: new URLSearchParams({
        consentId: denyId,
        csrf: denyCsrf,
        decision: 'deny',
      }).toString(),
    });
    assert.equal(denyRes.status, 302);
    const denyLoc = new URL(String(denyRes.headers.location));
    assert.equal(denyLoc.searchParams.get('error'), 'access_denied');
    assert.equal(denyLoc.searchParams.get('state'), 'deny-state');
  }, ALEXA_CONFIG),
);

test('shared dk_return_to allowlist accepts MCP & Alexa consent paths and rejects open redirects', () => {
  const id = '0123456789abcdef0123456789abcdef';
  const reqWith = (val: string) =>
    ({ cookies: { dk_return_to: val } }) as unknown as Parameters<typeof readAllowedReturnTo>[0];

  assert.equal(readAllowedReturnTo(reqWith(`/oauth/consent/${id}`)), `/oauth/consent/${id}`);
  assert.equal(
    readAllowedReturnTo(reqWith(encodeURIComponent(`/api/oauth/alexa/consent/${id}`))),
    `/api/oauth/alexa/consent/${id}`,
  );
  assert.equal(
    readAllowedReturnTo(reqWith(`/api/oauth/alexa/consent/${id}`)),
    `/api/oauth/alexa/consent/${id}`,
  );

  for (const bad of [
    '',
    'https://evil.example/oauth/consent/' + id,
    `//evil.example/api/oauth/alexa/consent/${id}`,
    `/api/oauth/alexa/consent/${id}?extra=1`,
    `/api/oauth/alexa/consent/${id}#frag`,
    `/api/oauth/alexa/consent/nothex`,
    `/api/oauth/alexa/consent/${id}/../../etc/passwd`,
    `\\api\\oauth\\alexa\\consent\\${id}`,
  ]) {
    assert.equal(readAllowedReturnTo(reqWith(bad)), null, bad);
  }
});

test(
  'kill switch via env, config file, mixed invalid redirectUris, and encoded paths',
  withServer(async ({ app }) => {
    const stubRoutes = [
      ...createRoutes(app.modules),
      route('POST', '/api/alexa/endpoints', 'user', async () => [200, { ok: true }]),
    ];
    const stubServer = await createFastifyServer(app.modules, stubRoutes, () => true);
    await stubServer.listen({ host: '127.0.0.1', port: 0 });
    const addr = stubServer.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const allowedHost = `127.0.0.1:${app.port()}`;
      const resOauth = await rawReq(port, 'GET', '/api/oauth/%61lexa/authorize', {
        host: allowedHost,
      });
      assert.equal(resOauth.status, 404);
      assert.equal(resOauth.json.code, 'ALEXA_DISABLED');

      const resApi = await rawReq(port, 'POST', '/api/%61lexa/endpoints', {
        host: allowedHost,
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(resApi.status, 404);
      assert.equal(resApi.json.code, 'ALEXA_DISABLED');
    } finally {
      await stubServer.close();
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-alexa-cfg-'));
    try {
      const file = path.join(dir, 'config.json');
      fs.writeFileSync(file, '{}', { mode: 0o600 });

      const envCfg = dk.loadConfig({
        file,
        env: {
          ALEXA_CLIENT_ID: ALEXA_CLIENT_ID,
          ALEXA_CLIENT_SECRET: ALEXA_CLIENT_SECRET,
          ALEXA_REDIRECT_URIS: `${ALEXA_REDIRECT_URI},https://layla.amazon.com/api/skill/link/SYNTHETICVENDOR`,
        },
        args: [],
      });
      assert.equal(dk.isAlexaEnabled(envCfg), true);

      for (const badUri of [
        'http://pitangui.amazon.com/api/skill/link/SYNTHETICVENDOR',
        'https://user:pass@pitangui.amazon.com/api/skill/link/SYNTHETICVENDOR',
        'https://pitangui.amazon.com/api/skill/link/SYNTHETICVENDOR#frag',
        'not-a-url',
      ]) {
        const checkBadUriError = (err: unknown): boolean => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /alexa\.redirectUris\[1\]/);
          assert.equal(msg.includes('user:pass'), false, msg);
          return true;
        };
        assert.throws(
          () =>
            dk.loadConfig({
              file,
              env: {
                ALEXA_CLIENT_ID: ALEXA_CLIENT_ID,
                ALEXA_CLIENT_SECRET: ALEXA_CLIENT_SECRET,
                ALEXA_REDIRECT_URIS: `${ALEXA_REDIRECT_URI},${badUri}`,
              },
              args: [],
            }),
          checkBadUriError,
          badUri,
        );
        fs.writeFileSync(
          file,
          JSON.stringify({
            alexa: {
              clientId: ALEXA_CLIENT_ID,
              clientSecret: ALEXA_CLIENT_SECRET,
              redirectUris: [ALEXA_REDIRECT_URI, badUri],
            },
          }),
          { mode: 0o600 },
        );
        assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), checkBadUriError, badUri);
        assert.equal(
          dk.isAlexaEnabled({
            alexa: {
              clientId: ALEXA_CLIENT_ID,
              clientSecret: ALEXA_CLIENT_SECRET,
              redirectUris: [ALEXA_REDIRECT_URI, badUri],
            },
          }),
          false,
          badUri,
        );
      }

      fs.writeFileSync(
        file,
        JSON.stringify({
          alexa: {
            clientId: ALEXA_CLIENT_ID,
            clientSecret: ALEXA_CLIENT_SECRET,
            redirectUris: [ALEXA_REDIRECT_URI],
          },
        }),
        { mode: 0o600 },
      );
      assert.equal(dk.isAlexaEnabled(dk.loadConfig({ file, env: {}, args: [] })), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, {}),
);

test(
  'delegated tokens cannot view or approve consent, and Alexa token is refused on every registered non-Alexa route',
  withServer(async ({ store, call, app }) => {
    const port = app.port();
    await dk.createUser(store, {
      username: 'owner',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await seedResidentGate(store, 'alice');
    const aliceSid = await signIn(call, 'alice', PW);

    // Issue a real Alexa access token and an MCP session token for alice
    const link = await linkResidentViaHttp(port, aliceSid, {
      relays: [`${GATE_A.phoneNumber}:0`],
    });
    const ex = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: link.code,
        redirect_uri: ALEXA_REDIRECT_URI,
        code_verifier: link.pkce.verifier,
      }).toString(),
    });
    assert.equal(ex.status, 200, ex.text);
    const alexaAccess = String(ex.json.access_token);
    const alexaRaw = alexaAccess.slice(ALEXA_ACCESS_TOKEN_PREFIX.length);
    const { rawToken: mcpRaw } = await seedMcpOAuthSession(store, {
      username: 'alice',
      mcpGrant: {
        clientName: 'Test MCP',
        scopes: ['doorking:read'],
        relays: { [GATE_A.phoneNumber]: [0] },
        allowActivity: false,
      },
    });

    // Start a fresh consent flow
    const pkce = makePkce();
    const authRes = await rawReq(
      port,
      'GET',
      `/api/oauth/alexa/authorize?${new URLSearchParams({
        client_id: ALEXA_CLIENT_ID,
        redirect_uri: ALEXA_REDIRECT_URI,
        response_type: 'code',
        state: 'delegated-check',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
      }).toString()}`,
    );
    const cCookie = cookiePair(authRes.cookies, 'dk_alexa_consent');
    const cPath = String(authRes.headers.location);
    const cId = cPath.slice(cPath.lastIndexOf('/') + 1);

    // Bind consent to real alice session so /approve tests session check too
    const boundPage = await rawReq(port, 'GET', `${cPath}?s=1`, {
      cookie: joinCookies(cCookie, aliceSid),
    });
    assert.equal(boundPage.status, 200);
    const csrf = extractHidden(boundPage.text, 'csrf');

    // Alexa tokens as sid cookie (and any Authorization header) must be 403 on both /consent and /approve.
    // MCP OAuth tokens as sid cookie are ignored by currentSession() (sign-in page 200, no consent form) and 403 on /approve.
    for (const [label, tok] of [
      ['alexa', alexaRaw],
      ['mcp', mcpRaw],
    ] as const) {
      for (const extraAuth of [undefined, 'dks_0'] as const) {
        const headers: Record<string, string> = {
          ...(extraAuth ? { authorization: `Bearer ${extraAuth}` } : {}),
        };
        const getRes = await rawReq(port, 'GET', `${cPath}?s=1`, {
          cookie: joinCookies(cCookie, `sid=${tok}`),
          headers,
        });
        if (label === 'mcp' && extraAuth === undefined) {
          assert.equal(getRes.status, 200, `${label} GET auth=${extraAuth}: ${getRes.text}`);
          assert.equal(getRes.text.includes('name="csrf"'), false);
        } else {
          assert.equal(getRes.status, 403, `${label} GET auth=${extraAuth}: ${getRes.text}`);
        }

        const postRes = await rawReq(port, 'POST', '/api/oauth/alexa/approve', {
          cookie: joinCookies(cCookie, `sid=${tok}`),
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            origin: `http://127.0.0.1:${port}`,
            ...headers,
          },
          body: new URLSearchParams({
            consentId: cId,
            csrf,
            decision: 'approve',
            relay: `${GATE_A.phoneNumber}:0`,
          }).toString(),
        });
        assert.equal(postRes.status, 403, `${label} POST auth=${extraAuth}: ${postRes.text}`);
      }
    }

    // Alexa token refused on EVERY registered non-Alexa route (as Bearer and as sid cookie).
    // Public MCP OAuth discovery/protocol endpoints intentionally ignore sessions/tokens.
    const MCP_OAUTH_PUBLIC_PATTERNS: Record<string, true> = {
      '/.well-known/oauth-authorization-server': true,
      '/register': true,
      '/oauth/register': true,
      '/oauth/device_authorization': true,
      '/authorize': true,
      '/oauth/authorize': true,
      '/token': true,
      '/oauth/token': true,
      '/revoke': true,
      '/oauth/revoke': true,
    };
    const routes = createRoutes(app.modules).filter(
      (r) =>
        !r.pattern.startsWith('/api/oauth/alexa') &&
        !r.pattern.startsWith('/api/alexa') &&
        !Object.hasOwn(MCP_OAUTH_PUBLIC_PATTERNS, r.pattern),
    );
    assert.ok(routes.length > 50, 'expected full registered route table');
    for (const r of routes) {
      const concretePath = r.pattern.replace(/:([A-Za-z0-9_]+)/g, (_m, name: string) =>
        name === 'phone' ? GATE_A.phoneNumber : name === 'id' ? '0123456789abcdef' : 'test1',
      );
      const isFormPost =
        r.method === 'POST' &&
        (/^\/api\/social\/[^/]+\/callback$/.test(concretePath) ||
          concretePath === '/oauth/approve' ||
          concretePath === '/oauth/device');
      const isBinaryPost = r.method === 'POST' && concretePath === '/api/admin/bridge-ota/releases';
      const bodyHeaders: Record<string, string> =
        r.method === 'POST' || r.method === 'PUT'
          ? {
              'content-type': isFormPost
                ? 'application/x-www-form-urlencoded'
                : isBinaryPost
                  ? 'application/octet-stream'
                  : 'application/json',
              origin: `http://127.0.0.1:${port}`,
            }
          : {};
      const payload =
        r.method === 'POST' || r.method === 'PUT'
          ? isFormPost || isBinaryPost
            ? ''
            : '{}'
          : undefined;

      const bearerRes = await rawReq(port, r.method, concretePath, {
        headers: { authorization: `Bearer ${alexaAccess}`, ...bodyHeaders },
        body: payload,
      });
      const cookieRes = await rawReq(port, r.method, concretePath, {
        cookie: `sid=${alexaRaw}`,
        headers: bodyHeaders,
        body: payload,
      });

      if (r.pattern === '/api/bridge/v1/ota/:releaseId') {
        // Skips caller session resolution in resolveCallerSession; refuses via ensureEnabled() (not session auth).
        assert.equal(bearerRes.status, 403, `bearer ${r.method} ${r.pattern}: ${bearerRes.text}`);
        assert.equal(
          bearerRes.json.error,
          'Serial bridge gate connections are turned off on this server',
        );
        assert.equal(bearerRes.json.code, 'BRIDGES_OFF');
        assert.equal(cookieRes.status, 403, `cookie ${r.method} ${r.pattern}: ${cookieRes.text}`);
        assert.equal(
          cookieRes.json.error,
          'Serial bridge gate connections are turned off on this server',
        );
        assert.equal(cookieRes.json.code, 'BRIDGES_OFF');
        continue;
      }

      if (r.pattern === '/oauth/consent/:id' || r.pattern === '/oauth/approve') {
        // MCP consent pages reject any Authorization header directly (403 HTML) and reject Alexa cookies via ALEXA_SCOPE_REQUIRED.
        assert.equal(bearerRes.status, 403, `bearer ${r.method} ${r.pattern}: ${bearerRes.text}`);
        assert.equal(cookieRes.status, 403, `cookie ${r.method} ${r.pattern}: ${cookieRes.text}`);
        assert.equal(
          cookieRes.json.code,
          'ALEXA_SCOPE_REQUIRED',
          `cookie ${r.method} ${r.pattern}`,
        );
        continue;
      }

      if (r.pattern === '/oauth/device') {
        // Pre-sign-in device pages reject Authorization (403 HTML); GET rejects Alexa cookies via ALEXA_SCOPE_REQUIRED
        // while POST ignores sid altogether (isMcpOAuthPublicPost) and fails closed on missing consent cookie (400 HTML).
        assert.equal(bearerRes.status, 403, `bearer ${r.method} ${r.pattern}: ${bearerRes.text}`);
        if (r.method === 'GET') {
          assert.equal(cookieRes.status, 403, `cookie ${r.method} ${r.pattern}: ${cookieRes.text}`);
          assert.equal(
            cookieRes.json.code,
            'ALEXA_SCOPE_REQUIRED',
            `cookie ${r.method} ${r.pattern}`,
          );
        } else {
          assert.equal(cookieRes.status, 400, `cookie ${r.method} ${r.pattern}: ${cookieRes.text}`);
        }
        continue;
      }

      assert.equal(bearerRes.status, 403, `bearer ${r.method} ${r.pattern}: ${bearerRes.text}`);
      assert.equal(bearerRes.json.code, 'ALEXA_SCOPE_REQUIRED', `bearer ${r.method} ${r.pattern}`);

      assert.equal(cookieRes.status, 403, `cookie ${r.method} ${r.pattern}: ${cookieRes.text}`);
      assert.equal(cookieRes.json.code, 'ALEXA_SCOPE_REQUIRED', `cookie ${r.method} ${r.pattern}`);
    }
  }, ALEXA_CONFIG),
);

test(
  'inbound /api/alexa/* stub route isolates credentials, handles encoded paths, and never leaks gate phone numbers',
  withServer(async ({ store, call, app }) => {
    await dk.createUser(store, {
      username: 'owner',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await seedResidentGate(store, 'alice');
    await dk.run(
      store,
      `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
       VALUES ($1, 'owner', 'admin', 'owner', now())
       ON CONFLICT (phone, username) DO UPDATE SET role = 'admin'`,
      [GATE_A.phoneNumber],
    );
    const aliceSid = await signIn(call, 'alice', PW);
    const ownerSid = await signIn(call, 'owner', PW);
    const ownerStepUp = await call('POST', '/api/me/step-up', {
      cookie: ownerSid,
      body: { password: PW },
    });
    assert.equal(ownerStepUp.status, 200, JSON.stringify(ownerStepUp.body));
    const keyRes = await call('POST', `/api/gates/${GATE_A.phoneNumber}/api-keys`, {
      cookie: ownerSid,
      body: { name: 'alexa-isolation-key', role: 'readonly' },
    });
    assert.equal(keyRes.status, 201, JSON.stringify(keyRes.body));
    const apiKey = String(keyRes.body.key);

    const stubRoutes = [
      ...createRoutes(app.modules),
      route('POST', '/api/alexa/endpoints', 'user', async () => [200, { ok: true }]),
    ];
    const stubServer = await createFastifyServer(app.modules, stubRoutes, () => true);
    await stubServer.listen({ host: '127.0.0.1', port: 0 });
    const addr = stubServer.server.address();
    const stubPort = typeof addr === 'object' && addr ? addr.port : 0;
    const allowedHost = `127.0.0.1:${app.port()}`;
    try {
      const link = await linkResidentViaHttp(app.port(), aliceSid, {
        relays: [`${GATE_A.phoneNumber}:0`],
      });
      const ex = await rawReq(stubPort, 'POST', '/api/oauth/alexa/token', {
        host: allowedHost,
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: basicHeader(),
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: link.code,
          redirect_uri: ALEXA_REDIRECT_URI,
          code_verifier: link.pkce.verifier,
        }).toString(),
      });
      assert.equal(ex.status, 200, ex.text);
      const validAlexa = String(ex.json.access_token);
      const validAlexaRaw = validAlexa.slice(ALEXA_ACCESS_TOKEN_PREFIX.length);
      const refresh = String(ex.json.refresh_token);

      // Expired Alexa token (within 7-day grace window)
      const expiredRaw = crypto.randomBytes(32).toString('hex');
      const grantId =
        (
          await dk.one<{ oauth_grant_id: string }>(
            store,
            'SELECT oauth_grant_id FROM sessions WHERE token_hash = $1',
            [hashOAuthToken(validAlexaRaw)],
          )
        )?.oauth_grant_id ?? '';
      await dk.run(
        store,
        `INSERT INTO sessions (token_hash, username, created_at, last_seen, strong_at, client, mcp_grant, gate, auth_class, oauth_grant_id, expires_at)
         VALUES ($1, 'alice', now() - INTERVAL '2 hours', now() - INTERVAL '2 hours', NULL, 'web', NULL, NULL, 'full', $2, now() - INTERVAL '1 hour')`,
        [hashOAuthToken(expiredRaw), grantId],
      );

      // Native & MCP bearer tokens
      const nativeRaw = await dk.createSession(store, 'alice', { client: 'native' });
      const mcp = await seedMcpOAuthSession(store, {
        username: 'alice',
        origin: `http://${allowedHost}`,
        mcpGrant: {
          clientName: 'MCP',
          scopes: ['doorking:read'],
          relays: { [GATE_A.phoneNumber]: [0] },
          allowActivity: false,
        },
      });

      const callStub = (urlPath: string, opts: { cookie?: string; bearer?: string } = {}) =>
        rawReq(stubPort, 'POST', urlPath, {
          host: allowedHost,
          cookie: opts.cookie,
          headers: {
            'content-type': 'application/json',
            ...(opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : {}),
          },
          body: '{}',
        });

      const cases: Array<{
        label: string;
        path?: string;
        cookie?: string;
        bearer?: string;
        status: number;
        code?: string;
      }> = [
        { label: 'missing', status: 401, code: 'TOKEN_INVALID' },
        {
          label: 'unknown',
          bearer: `${ALEXA_ACCESS_TOKEN_PREFIX}${'f'.repeat(64)}`,
          status: 401,
          code: 'TOKEN_INVALID',
        },
        {
          label: 'expired',
          bearer: `${ALEXA_ACCESS_TOKEN_PREFIX}${expiredRaw}`,
          status: 401,
          code: 'TOKEN_EXPIRED',
        },
        { label: 'cookie', cookie: aliceSid, status: 403, code: 'ALEXA_SCOPE_REQUIRED' },
        {
          label: 'alexa-cookie',
          cookie: `sid=${validAlexaRaw}`,
          status: 403,
          code: 'ALEXA_SCOPE_REQUIRED',
        },
        {
          label: 'native',
          bearer: `${ALEXA_ACCESS_TOKEN_PREFIX}${nativeRaw}`,
          status: 403,
          code: 'ALEXA_SCOPE_REQUIRED',
        },
        {
          label: 'mcp',
          bearer: mcp.token,
          status: 403,
          code: 'ALEXA_SCOPE_REQUIRED',
        },
        { label: 'api-key', bearer: apiKey, status: 403, code: 'ALEXA_SCOPE_REQUIRED' },
        {
          label: 'encoded-native',
          path: '/api/%61lexa/endpoints',
          bearer: `${ALEXA_ACCESS_TOKEN_PREFIX}${nativeRaw}`,
          status: 403,
          code: 'ALEXA_SCOPE_REQUIRED',
        },
        { label: 'valid', bearer: validAlexa, status: 200 },
      ];
      for (const c of cases) {
        const res = await callStub(c.path ?? '/api/alexa/endpoints', c);
        assert.equal(res.status, c.status, `${c.label}: ${res.text}`);
        if (c.code) assert.equal(res.json.code, c.code, c.label);
        assert.equal(res.text.includes(GATE_A.phoneNumber), false, `${c.label} leaked gate phone`);
      }

      // Authorization header on consent GET and /approve POST always returns HTML 403 without mutating consent
      const pkceAuthHdr = makePkce();
      const authHdrStart = await rawReq(
        app.port(),
        'GET',
        `/api/oauth/alexa/authorize?${new URLSearchParams({
          client_id: ALEXA_CLIENT_ID,
          redirect_uri: ALEXA_REDIRECT_URI,
          response_type: 'code',
          state: 'st-auth-hdr',
          code_challenge: pkceAuthHdr.challenge,
          code_challenge_method: 'S256',
          scope: 'doorking:portal',
        }).toString()}`,
      );
      const authHdrCookie = cookiePair(authHdrStart.cookies, 'dk_alexa_consent');
      const authHdrPath = String(authHdrStart.headers.location);
      const authHdrId = authHdrPath.slice(authHdrPath.lastIndexOf('/') + 1);
      const beforeConsent = await dk.one<{ username: string | null; session_hash: string | null }>(
        store,
        'SELECT username, session_hash FROM oauth_consents WHERE id = $1',
        [authHdrId],
      );
      for (const [label, authorization] of [
        ['basic', basicHeader()],
        ['unknown-bearer', 'Bearer unknown'],
        ['gate-api-key', `Bearer ${apiKey}`],
        ['alexa-bearer', `Bearer ${validAlexa}`],
      ] as const) {
        const getRes = await rawReq(app.port(), 'GET', `${authHdrPath}?s=1`, {
          cookie: authHdrCookie,
          headers: { authorization },
        });
        assert.equal(getRes.status, 403, `GET consent ${label}: ${getRes.text}`);
        assert.match(String(getRes.headers['content-type'] ?? ''), /text\/html/, `GET ${label}`);
        const postRes = await rawReq(app.port(), 'POST', '/api/oauth/alexa/approve', {
          cookie: authHdrCookie,
          headers: {
            authorization,
            origin: `http://127.0.0.1:${app.port()}`,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            consentId: authHdrId,
            csrf: 'bad',
            decision: 'approve',
            relay: `${GATE_A.phoneNumber}:0`,
          }).toString(),
        });
        assert.equal(postRes.status, 403, `POST approve ${label}: ${postRes.text}`);
        assert.match(String(postRes.headers['content-type'] ?? ''), /text\/html/, `POST ${label}`);
      }
      const afterConsent = await dk.one<{ username: string | null; session_hash: string | null }>(
        store,
        'SELECT username, session_hash FROM oauth_consents WHERE id = $1',
        [authHdrId],
      );
      assert.deepEqual(afterConsent, beforeConsent);

      // Revoked Alexa token -> 401 TOKEN_INVALID
      await rawReq(stubPort, 'POST', '/api/oauth/alexa/revoke', {
        host: allowedHost,
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: basicHeader(),
        },
        body: new URLSearchParams({ token: refresh }).toString(),
      });
      const revokedRes = await callStub('/api/alexa/endpoints', { bearer: validAlexa });
      assert.equal(revokedRes.status, 401);
      assert.equal(revokedRes.json.code, 'TOKEN_INVALID');
      assert.equal(
        revokedRes.text.includes(GATE_A.phoneNumber),
        false,
        'revoked leaked gate phone',
      );

      // Encoded /api/oauth/%61lexa/token enforces application/x-www-form-urlencoded (415 on JSON)
      const encodedJson = await rawReq(stubPort, 'POST', '/api/oauth/%61lexa/token', {
        host: allowedHost,
        headers: { 'content-type': 'application/json', authorization: basicHeader() },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: refresh }),
      });
      assert.equal(encodedJson.status, 415);
      assert.match(String(encodedJson.json.error), /application\/x-www-form-urlencoded/);
      const fragmentJson = await rawReq(stubPort, 'POST', '/api/oauth/alexa/token#x', {
        host: allowedHost,
        headers: { 'content-type': 'application/json', authorization: basicHeader() },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: refresh }),
      });
      assert.equal(fragmentJson.status, 415);
      assert.match(String(fragmentJson.json.error), /application\/x-www-form-urlencoded/);
      const encodedForm = await rawReq(stubPort, 'POST', '/api/oauth/%61lexa/token', {
        host: allowedHost,
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: basicHeader(),
        },
        body: 'grant_type=refresh_token&refresh_token=dkr_none',
      });
      assert.equal(encodedForm.status, 400);
      assert.equal(encodedForm.json.error, 'invalid_grant');
    } finally {
      await stubServer.close();
    }
  }, ALEXA_CONFIG),
);

test(
  'client auth limiter only blocks failed auth, never valid refresh/revoke; code exchange checks verifier/redirect/expiry; DB failures return 500 server_error',
  withServer(async ({ store, call, app }) => {
    const port = app.port();
    await dk.createUser(store, {
      username: 'owner',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await seedResidentGate(store, 'alice');
    const aliceSid = await signIn(call, 'alice', PW);

    // Code exchange failures: wrong verifier, wrong redirect_uri, expired code
    const badVerifierLink = await linkResidentViaHttp(port, aliceSid, {
      relays: [`${GATE_A.phoneNumber}:0`],
    });
    const wrongVer = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: badVerifierLink.code,
        redirect_uri: ALEXA_REDIRECT_URI,
        code_verifier: crypto.randomBytes(32).toString('base64url'),
      }).toString(),
    });
    assert.equal(wrongVer.status, 400);
    assert.equal(wrongVer.json.error, 'invalid_grant');

    const badRedirLink = await linkResidentViaHttp(port, aliceSid, {
      relays: [`${GATE_A.phoneNumber}:0`],
    });
    const wrongRedir = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: badRedirLink.code,
        redirect_uri: 'https://other.example/cb',
        code_verifier: badRedirLink.pkce.verifier,
      }).toString(),
    });
    assert.equal(wrongRedir.status, 400);
    assert.equal(wrongRedir.json.error, 'invalid_grant');

    const expLink = await linkResidentViaHttp(port, aliceSid, {
      relays: [`${GATE_A.phoneNumber}:0`],
    });
    await dk.run(
      store,
      "UPDATE oauth_auth_codes SET expires_at = now() - INTERVAL '1 minute' WHERE code_hash = $1",
      [hashOAuthToken(expLink.code)],
    );
    const expCode = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: expLink.code,
        redirect_uri: ALEXA_REDIRECT_URI,
        code_verifier: expLink.pkce.verifier,
      }).toString(),
    });
    assert.equal(expCode.status, 400);
    assert.equal(expCode.json.error, 'invalid_grant');

    // Valid grant for limiter + DB failure checks
    const liveLink = await linkResidentViaHttp(port, aliceSid, {
      relays: [`${GATE_A.phoneNumber}:0`],
    });
    const ex = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: liveLink.code,
        redirect_uri: ALEXA_REDIRECT_URI,
        code_verifier: liveLink.pkce.verifier,
      }).toString(),
    });
    assert.equal(ex.status, 200);
    const rt = String(ex.json.refresh_token);

    // Basic + mismatched client_id on refresh_token -> 400 invalid_request; matching -> 200
    const badBasicRefresh = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: rt,
        client_id: 'wrong-client',
      }).toString(),
    });
    assert.equal(badBasicRefresh.status, 400);
    assert.equal(badBasicRefresh.json.error, 'invalid_request');
    const okBasicRefresh = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: rt,
        client_id: ALEXA_CLIENT_ID,
      }).toString(),
    });
    assert.equal(okBasicRefresh.status, 200);

    // 20 failed client auth attempts return 401; 21st returns 429; valid refresh and valid revoke STILL return 200
    for (let i = 0; i < 20; i++) {
      const bad = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: basicHeader(ALEXA_CLIENT_ID, 'wrong-secret'),
        },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rt }).toString(),
      });
      assert.equal(bad.status, 401, `failure ${i + 1}`);
      assert.equal(bad.json.error, 'invalid_client');
    }
    const limited = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(ALEXA_CLIENT_ID, 'wrong-secret'),
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rt }).toString(),
    });
    assert.equal(limited.status, 429);
    assert.equal(limited.json.error, 'temporarily_unavailable');

    const validRefreshAfterLimit = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rt }).toString(),
    });
    assert.equal(validRefreshAfterLimit.status, 200);

    // DB failures on /token and /revoke return 500 server_error (never invalid_grant)
    const origQuery = store.db.query.bind(store.db);
    const origConnect = store.pool.connect.bind(store.pool);
    store.db.query = () => Promise.reject(new Error('synthetic db outage'));
    store.pool.connect = () => Promise.reject(new Error('synthetic db outage'));
    try {
      const dbErrCode = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: basicHeader(),
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: 'a'.repeat(64),
          redirect_uri: ALEXA_REDIRECT_URI,
          code_verifier: 'v'.repeat(43),
        }).toString(),
      });
      assert.equal(dbErrCode.status, 500);
      assert.equal(dbErrCode.json.error, 'server_error');

      const dbErrRefresh = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: basicHeader(),
        },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rt }).toString(),
      });
      assert.equal(dbErrRefresh.status, 500);
      assert.equal(dbErrRefresh.json.error, 'server_error');

      const dbErrRevoke = await rawReq(port, 'POST', '/api/oauth/alexa/revoke', {
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: basicHeader(),
        },
        body: new URLSearchParams({ token: rt }).toString(),
      });
      assert.equal(dbErrRevoke.status, 500);
      assert.equal(dbErrRevoke.json.error, 'server_error');
    } finally {
      store.db.query = origQuery;
      store.pool.connect = origConnect;
    }

    const validRevokeAfterLimit = await rawReq(port, 'POST', '/api/oauth/alexa/revoke', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({ token: rt }).toString(),
    });
    assert.equal(validRevokeAfterLimit.status, 200);
  }, ALEXA_CONFIG),
);

test(
  '/approve enforces Origin, form content type, staff step-up (including expiry before POST), mustChangePassword, requirePasskeyForBuzz, and sweeps without false sign-outs',
  withServer(async ({ store, call, app }) => {
    const port = app.port();
    await dk.createUser(store, {
      username: 'owner',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await seedResidentGate(store, 'alice');
    await dk.run(
      store,
      `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
       VALUES ($1, 'owner', 'admin', 'owner', now())
       ON CONFLICT (phone, username) DO UPDATE SET role = 'admin'`,
      [GATE_A.phoneNumber],
    );
    const aliceSid = await signIn(call, 'alice', PW);
    const ownerSid = await signIn(call, 'owner', PW);

    const startConsent = async (scope: string, sid: string) => {
      const pkce = makePkce();
      const authRes = await rawReq(
        port,
        'GET',
        `/api/oauth/alexa/authorize?${new URLSearchParams({
          client_id: ALEXA_CLIENT_ID,
          redirect_uri: ALEXA_REDIRECT_URI,
          response_type: 'code',
          state: `st-${scope}`,
          code_challenge: pkce.challenge,
          code_challenge_method: 'S256',
          scope,
        }).toString()}`,
      );
      const cCookie = cookiePair(authRes.cookies, 'dk_alexa_consent');
      const cPath = String(authRes.headers.location);
      const cId = cPath.slice(cPath.lastIndexOf('/') + 1);
      const page = await rawReq(port, 'GET', `${cPath}?s=1`, { cookie: joinCookies(cCookie, sid) });
      assert.equal(page.status, 200, page.text);
      return { pkce, cCookie, cId, cPath, csrf: extractHidden(page.text, 'csrf'), html: page.text };
    };

    // Missing Origin -> 403; disallowed Origin -> 403; JSON body -> 415 naming form type
    const resConsent = await startConsent('doorking:portal', aliceSid);
    const missingOrigin = await rawReq(port, 'POST', '/api/oauth/alexa/approve', {
      cookie: joinCookies(resConsent.cCookie, aliceSid),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        consentId: resConsent.cId,
        csrf: resConsent.csrf,
        decision: 'approve',
        relay: `${GATE_A.phoneNumber}:0`,
      }).toString(),
    });
    assert.equal(missingOrigin.status, 403);

    const badOrigin = await rawReq(port, 'POST', '/api/oauth/alexa/approve', {
      cookie: joinCookies(resConsent.cCookie, aliceSid),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://evil.example',
      },
      body: new URLSearchParams({
        consentId: resConsent.cId,
        csrf: resConsent.csrf,
        decision: 'approve',
        relay: `${GATE_A.phoneNumber}:0`,
      }).toString(),
    });
    assert.equal(badOrigin.status, 403);

    const jsonApprove = await rawReq(port, 'POST', '/api/oauth/alexa/approve', {
      cookie: joinCookies(resConsent.cCookie, aliceSid),
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ consentId: resConsent.cId, csrf: resConsent.csrf, decision: 'deny' }),
    });
    assert.equal(jsonApprove.status, 415);
    assert.match(String(jsonApprove.json.error), /application\/x-www-form-urlencoded/);

    // Staff WITHOUT step-up renders "Confirm it's you" control with password fallback JS
    const staffNoStep = await startConsent('doorking:physical', ownerSid);
    assert.match(staffNoStep.html, /Confirm it's you/);
    assert.match(staffNoStep.html, /\/api\/me\/step-up\/options/);
    assert.match(staffNoStep.html, /\/api\/me\/step-up/);

    // Staff WITH password step-up can select and approve staff relay
    const stepUpRes = await call('POST', '/api/me/step-up', {
      cookie: ownerSid,
      body: { password: PW },
    });
    assert.equal(stepUpRes.status, 200, JSON.stringify(stepUpRes.body));
    const staffWithStep = await startConsent('doorking:physical', ownerSid);
    assert.equal(staffWithStep.html.includes('id="step-up-btn"'), false);

    // Simulate step-up expiring between GET and POST -> 403 HTML re-render, consent NOT consumed
    const ownerHash =
      (
        await dk.one<{ token_hash: string }>(
          store,
          "SELECT token_hash FROM sessions WHERE username = 'owner' AND oauth_grant_id IS NULL LIMIT 1",
        )
      )?.token_hash ?? '';
    await dk.run(
      store,
      'UPDATE sessions SET strong_at = NULL, password_step_up_until = NULL WHERE token_hash = $1',
      [ownerHash],
    );
    const expiredStepPost = await rawReq(port, 'POST', '/api/oauth/alexa/approve', {
      cookie: joinCookies(staffWithStep.cCookie, ownerSid),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: `http://127.0.0.1:${port}`,
      },
      body: new URLSearchParams({
        consentId: staffWithStep.cId,
        csrf: staffWithStep.csrf,
        decision: 'approve',
        allowStaffPhysical: '1',
        relay: `${GATE_A.phoneNumber}:0`,
      }).toString(),
    });
    assert.equal(expiredStepPost.status, 403);
    assert.match(expiredStepPost.text, /Confirm it's you/);
    assert.ok(
      await dk.one(store, 'SELECT 1 FROM oauth_consents WHERE id = $1', [staffWithStep.cId]),
      'consent row must NOT be consumed when staff step-up expired',
    );
    assert.equal(
      Number(
        (await dk.one<{ n: number }>(store, 'SELECT COUNT(*)::int AS n FROM oauth_grants'))?.n ?? 0,
      ),
      0,
      'no partial grant may be issued when staff step-up expired',
    );

    // Re-confirm step-up and approve the SAME unconsumed consent
    const reStep = await call('POST', '/api/me/step-up', {
      cookie: ownerSid,
      body: { password: PW },
    });
    assert.equal(reStep.status, 200);
    const staffApproved = await rawReq(port, 'POST', '/api/oauth/alexa/approve', {
      cookie: joinCookies(staffWithStep.cCookie, ownerSid),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: `http://127.0.0.1:${port}`,
      },
      body: new URLSearchParams({
        consentId: staffWithStep.cId,
        csrf: staffWithStep.csrf,
        decision: 'approve',
        allowStaffPhysical: '1',
        relay: `${GATE_A.phoneNumber}:0`,
      }).toString(),
    });
    assert.equal(staffApproved.status, 302, staffApproved.text);

    // Staff relay with trailing colon must NOT coerce to relay 0
    const emptyRelayConsent = await startConsent('doorking:physical', ownerSid);
    const emptyRelayRes = await rawReq(port, 'POST', '/api/oauth/alexa/approve', {
      cookie: joinCookies(emptyRelayConsent.cCookie, ownerSid),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: `http://127.0.0.1:${port}`,
      },
      body: new URLSearchParams({
        consentId: emptyRelayConsent.cId,
        csrf: emptyRelayConsent.csrf,
        decision: 'approve',
        allowStaffPhysical: '1',
        relay: `${GATE_A.phoneNumber}:`,
      }).toString(),
    });
    assert.equal(emptyRelayRes.status, 400, emptyRelayRes.text);

    // Step-up active, staff relay submitted WITHOUT allowStaffPhysical -> no staff grant
    const noFlagConsent = await startConsent('doorking:physical', ownerSid);
    const noFlagRes = await rawReq(port, 'POST', '/api/oauth/alexa/approve', {
      cookie: joinCookies(noFlagConsent.cCookie, ownerSid),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: `http://127.0.0.1:${port}`,
      },
      body: new URLSearchParams({
        consentId: noFlagConsent.cId,
        csrf: noFlagConsent.csrf,
        decision: 'approve',
        relay: `${GATE_A.phoneNumber}:0`,
      }).toString(),
    });
    assert.equal(noFlagRes.status, 400, noFlagRes.text);

    // Mixed resident + staff user: step-up expires AND staff gate sets requirePasskeyForBuzz -> 403, no partial grant
    const STAFF_GATE_PHONE = '5550199';
    await dk.registerGate(store, { ...GATE_A, phoneNumber: STAFF_GATE_PHONE }, 'owner');
    await dk.run(
      store,
      `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
       VALUES ($1, 'alice', 'admin', 'owner', now())
       ON CONFLICT (phone, username) DO UPDATE SET role = 'admin'`,
      [STAFF_GATE_PHONE],
    );
    await dk.setPrefs(store, STAFF_GATE_PHONE, {
      gateConfig: { siteName: 'Staff Annex' },
      relayLabels: { '0': 'Annex Gate' },
      residentPortal: {
        enabled: true,
        buzzEnabled: true,
        buzzRelays: [0],
        requirePasskeyForBuzz: false,
        allowSocialLogin: false,
      },
    });
    const aliceStep = await call('POST', '/api/me/step-up', {
      cookie: aliceSid,
      body: { password: PW },
    });
    assert.equal(aliceStep.status, 200);
    const mixedConsent = await startConsent('doorking:portal doorking:physical', aliceSid);
    const aliceHash =
      (
        await dk.one<{ token_hash: string }>(
          store,
          "SELECT token_hash FROM sessions WHERE username = 'alice' AND oauth_grant_id IS NULL LIMIT 1",
        )
      )?.token_hash ?? '';
    await dk.run(
      store,
      'UPDATE sessions SET strong_at = NULL, password_step_up_until = NULL WHERE token_hash = $1',
      [aliceHash],
    );
    await dk.setPrefs(store, STAFF_GATE_PHONE, {
      residentPortal: {
        enabled: true,
        buzzEnabled: true,
        buzzRelays: [0],
        requirePasskeyForBuzz: true,
        allowSocialLogin: false,
      },
    });
    const mixedBody = new URLSearchParams({
      consentId: mixedConsent.cId,
      csrf: mixedConsent.csrf,
      decision: 'approve',
      allowStaffPhysical: '1',
    });
    mixedBody.append('relay', `${GATE_A.phoneNumber}:0`);
    mixedBody.append('relay', `${STAFF_GATE_PHONE}:0`);
    const mixedRes = await rawReq(port, 'POST', '/api/oauth/alexa/approve', {
      cookie: joinCookies(mixedConsent.cCookie, aliceSid),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: `http://127.0.0.1:${port}`,
      },
      body: mixedBody.toString(),
    });
    assert.equal(mixedRes.status, 403, mixedRes.text);
    assert.match(mixedRes.text, /Your staff confirmation expired/);
    assert.ok(
      await dk.one(store, 'SELECT 1 FROM oauth_consents WHERE id = $1', [mixedConsent.cId]),
      'mixed consent row must NOT be consumed',
    );
    assert.equal(
      Number(
        (
          await dk.one<{ n: number }>(
            store,
            "SELECT COUNT(*)::int AS n FROM oauth_auth_codes WHERE username = 'alice'",
          )
        )?.n ?? 0,
      ),
      0,
      'no auth code may be issued when mixed submission loses staff step-up',
    );

    // mustChangePassword -> 403 HTML
    await dk.run(store, "UPDATE users SET must_change = true WHERE username = 'alice'");
    const mcpDeny = await rawReq(port, 'POST', '/api/oauth/alexa/approve', {
      cookie: joinCookies(resConsent.cCookie, aliceSid),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: `http://127.0.0.1:${port}`,
      },
      body: new URLSearchParams({
        consentId: resConsent.cId,
        csrf: resConsent.csrf,
        decision: 'approve',
        relay: `${GATE_A.phoneNumber}:0`,
      }).toString(),
    });
    assert.equal(mcpDeny.status, 403);
    assert.match(mcpDeny.text, /new password/i);
    await dk.run(store, "UPDATE users SET must_change = false WHERE username = 'alice'");

    // requirePasskeyForBuzz disables resident relays -> 400 re-render
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      residentPortal: {
        enabled: true,
        buzzEnabled: true,
        buzzRelays: [0, 1],
        requirePasskeyForBuzz: true,
        allowSocialLogin: true,
      },
    });
    const pkBuzz = await startConsent('doorking:portal', aliceSid);
    const pkBuzzApprove = await rawReq(port, 'POST', '/api/oauth/alexa/approve', {
      cookie: joinCookies(pkBuzz.cCookie, aliceSid),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: `http://127.0.0.1:${port}`,
      },
      body: new URLSearchParams({
        consentId: pkBuzz.cId,
        csrf: pkBuzz.csrf,
        decision: 'approve',
        relay: `${GATE_A.phoneNumber}:0`,
      }).toString(),
    });
    assert.equal(pkBuzzApprove.status, 400);

    // Expiry grace window (7 days) + sweepSessions omits Alexa rows + sweepAlexaOAuth removes only expired rows
    const grantCode =
      new URL(String(staffApproved.headers.location)).searchParams.get('code') ?? '';
    const staffEx = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: grantCode,
        redirect_uri: ALEXA_REDIRECT_URI,
        code_verifier: staffWithStep.pkce.verifier,
      }).toString(),
    });
    assert.equal(staffEx.status, 200);
    const staffAccessRaw = String(staffEx.json.access_token).slice(
      ALEXA_ACCESS_TOKEN_PREFIX.length,
    );
    const staffGrantId =
      (
        await dk.one<{ oauth_grant_id: string }>(
          store,
          'SELECT oauth_grant_id FROM sessions WHERE token_hash = $1',
          [hashOAuthToken(staffAccessRaw)],
        )
      )?.oauth_grant_id ?? '';
    const oldExpiredHash = hashOAuthToken(crypto.randomBytes(32).toString('hex'));
    const recentExpiredHash = hashOAuthToken(crypto.randomBytes(32).toString('hex'));
    await dk.run(
      store,
      `INSERT INTO sessions (token_hash, username, created_at, last_seen, strong_at, client, mcp_grant, gate, auth_class, oauth_grant_id, expires_at)
       VALUES
         ($1, 'owner', now() - INTERVAL '9 days', now() - INTERVAL '9 days', NULL, 'web', NULL, NULL, 'full', $3, now() - INTERVAL '8 days'),
         ($2, 'owner', now() - INTERVAL '2 days', now() - INTERVAL '2 days', NULL, 'web', NULL, NULL, 'full', $3, now() - INTERVAL '1 day')`,
      [oldExpiredHash, recentExpiredHash, staffGrantId],
    );
    const sweptUsers = await dk.sweepSessions(store, 3600_000, 30 * 86_400_000);
    assert.equal(sweptUsers.includes('owner'), false, 'Alexa token sweep must not log sign-out');
    assert.equal(
      await dk.one(store, 'SELECT 1 FROM sessions WHERE token_hash = $1', [oldExpiredHash]),
      undefined,
    );
    assert.ok(
      await dk.one(store, 'SELECT 1 FROM sessions WHERE token_hash = $1', [recentExpiredHash]),
    );

    // sweepAlexaOAuth removes expired rows and keeps live rows
    await dk.run(
      store,
      `INSERT INTO oauth_consents (id, browser_hash, client_id, redirect_uri, state, scope, code_challenge, expires_at)
       VALUES
         ($1, $2, 'c', $3, 's', 'doorking:portal', $4, now() - INTERVAL '1 minute'),
         ($5, $2, 'c', $3, 's', 'doorking:portal', $4, now() + INTERVAL '5 minutes')`,
      ['1'.repeat(32), 'a'.repeat(64), ALEXA_REDIRECT_URI, 'c'.repeat(43), '2'.repeat(32)],
    );
    await dk.run(
      store,
      `INSERT INTO oauth_auth_codes (code_hash, username, client_id, redirect_uri, code_challenge, auth_class, grant_data, expires_at)
       VALUES
         ($1, 'alice', 'c', $2, $3, 'full', '{"clientName":"A","scopes":["doorking:portal"],"relays":{},"allowActivity":false}'::jsonb, now() - INTERVAL '1 minute'),
         ($4, 'alice', 'c', $2, $3, 'full', '{"clientName":"A","scopes":["doorking:portal"],"relays":{},"allowActivity":false}'::jsonb, now() + INTERVAL '5 minutes')`,
      ['3'.repeat(64), ALEXA_REDIRECT_URI, 'c'.repeat(43), '4'.repeat(64)],
    );
    await dk.run(
      store,
      `INSERT INTO oauth_grants (id, username, client_id, client_name, client_type, auth_class, grant_data, refresh_token_hash, expires_at)
       VALUES ($1, 'alice', 'c', 'A', 'alexa', 'full', '{"clientName":"A","scopes":["doorking:portal"],"relays":{},"allowActivity":false}'::jsonb, $2, now() - INTERVAL '1 minute')`,
      ['5'.repeat(16), '6'.repeat(64)],
    );
    const swept = await sweepAlexaOAuth(store);
    assert.ok(swept.consents >= 1);
    assert.ok(swept.authCodes >= 1);
    assert.equal(swept.grants, 1);
    assert.ok(await dk.one(store, 'SELECT 1 FROM oauth_consents WHERE id = $1', ['2'.repeat(32)]));
    assert.ok(
      await dk.one(store, 'SELECT 1 FROM oauth_auth_codes WHERE code_hash = $1', ['4'.repeat(64)]),
    );
    assert.ok(await dk.one(store, 'SELECT 1 FROM oauth_grants WHERE id = $1', [staffGrantId]));
  }, ALEXA_CONFIG),
);

test('SSO and social callbacks resume Alexa consent via dk_return_to', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicJwk = {
    ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
    kid: 'test-es256',
    use: 'sig',
    alg: 'ES256',
  };
  let lastNonce = '';
  let claims: Record<string, unknown> = {
    sub: 'sub-sso-1',
    email: 'staff-alexa@example.com',
    email_verified: true,
    name: 'Staff User',
  };
  const mockFetch: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/.well-known/openid-configuration')) {
      const origin = new URL(url).origin;
      const issuer = url.includes('accounts.google.com') ? 'https://accounts.google.com' : origin;
      return new Response(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          userinfo_endpoint: `${issuer}/userinfo`,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ['code'],
          id_token_signing_alg_values_supported: ['ES256'],
          token_endpoint_auth_methods_supported: ['client_secret_post'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/jwks')) {
      return new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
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
      const issuer = url.includes('google') ? 'https://accounts.google.com' : new URL(url).origin;
      const now = Math.floor(Date.now() / 1000);
      const h = Buffer.from(
        JSON.stringify({ alg: 'ES256', kid: 'test-es256', typ: 'JWT' }),
      ).toString('base64url');
      const p = Buffer.from(
        JSON.stringify({
          iss: issuer,
          aud: clientId,
          iat: now,
          exp: now + 300,
          nonce: lastNonce,
          ...claims,
        }),
      ).toString('base64url');
      const sig = crypto
        .sign('sha256', Buffer.from(`${h}.${p}`), { key: privatePem, dsaEncoding: 'ieee-p1363' })
        .toString('base64url');
      return new Response(
        JSON.stringify({ access_token: 'at', token_type: 'Bearer', id_token: `${h}.${p}.${sig}` }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-alexa-cb-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      server: { publicHost: 'hub.example.com' },
      alexa: {
        clientId: ALEXA_CLIENT_ID,
        clientSecret: ALEXA_CLIENT_SECRET,
        redirectUris: [ALEXA_REDIRECT_URI],
      },
      socialLogin: {
        enabled: true,
        providers: [
          {
            id: 'google',
            kind: 'google',
            name: 'Google',
            clientId: 'g-cid',
            clientSecret: 'g-secret',
          },
        ],
      },
    }),
    { mode: 0o600 },
  );
  const config = dk.loadConfig({ file, env: {}, args: ['--port', '0'] });
  const store = await testStore(dir);
  let port = 0;
  const modules = createModules(
    {
      config,
      store,
      cameras: dk.createCameraRunner({}),
      mailer: null,
      ssoFlowsOptions: { customFetch: mockFetch, allowPrivateDiscoveryForTest: true },
      socialFlowsOptions: { customFetch: mockFetch, allowPrivateDiscoveryForTest: true },
    },
    () => port,
  );
  const server = await createFastifyServer(modules, createRoutes(modules), () => true);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const addr = server.server.address();
  port = typeof addr === 'object' && addr ? addr.port : 0;
  const host = 'hub.example.com';
  try {
    await dk.createUser(store, {
      username: 'owner',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.run(store, 'UPDATE users SET pending_email = $2 WHERE username = $1', [
      'owner',
      'staff-alexa@example.com',
    ]);
    await dk.confirmEmail(store, 'owner', 'staff-alexa@example.com');
    await seedResidentGate(store, 'alice');
    await dk.run(store, 'UPDATE users SET pending_email = $2 WHERE username = $1', [
      'alice',
      'res-alexa@example.com',
    ]);
    await dk.confirmEmail(store, 'alice', 'res-alexa@example.com');
    await dk.run(
      store,
      `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
       VALUES ($1, 'owner', 'admin', 'owner', now())
       ON CONFLICT (phone, username) DO UPDATE SET role = 'admin'`,
      [GATE_A.phoneNumber],
    );
    const ssoProv = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
      name: 'Work SSO',
      issuer: 'https://idp.example.com',
      clientId: 'sso-cid',
      clientSecret: 'sso-sec',
      allowedDomains: ['example.com'],
      showOnLogin: true,
      enabled: true,
    });
    await dk.run(
      store,
      `INSERT INTO user_identities (provider, subject, username, email, linked_at)
       VALUES ($1, 'sub-sso-1', 'owner', 'staff-alexa@example.com', now())`,
      [ssoProv.id],
    );
    await modules.auth.reloadSso();

    const returnPath = `/api/oauth/alexa/consent/${'a'.repeat(32)}`;
    const returnCookie = `dk_return_to=${encodeURIComponent(returnPath)}`;

    // 1. Real SSO callback resumes Alexa consent path
    const ssoStart = await rawReq(port, 'POST', '/api/sso/start', {
      host,
      headers: { 'content-type': 'application/json', origin: `https://${host}` },
      body: JSON.stringify({ provider: ssoProv.id }),
    });
    assert.equal(ssoStart.status, 200, ssoStart.text);
    const ssoCookie = cookiePair(ssoStart.cookies, 'dk_sso');
    const ssoUrl = new URL(String(ssoStart.json.url));
    lastNonce = ssoUrl.searchParams.get('nonce') ?? '';
    const ssoState = ssoUrl.searchParams.get('state') ?? '';
    const ssoCb = await rawReq(
      port,
      'GET',
      `/api/sso/${ssoProv.id}/callback?code=sso-code&state=${encodeURIComponent(ssoState)}`,
      { host, cookie: joinCookies(ssoCookie, returnCookie) },
    );
    assert.equal(ssoCb.status, 200, `${ssoCb.headers.location ?? ''} ${ssoCb.text}`);
    assert.ok(cookiePair(ssoCb.cookies, 'sid'), 'SSO callback must set sid cookie');
    assert.ok(ssoCb.text.includes(`url=${returnPath}`), `expected ${returnPath} in ${ssoCb.text}`);

    // 2. Real social callback resumes Alexa consent path
    claims = {
      sub: 'sub-google-1',
      email: 'res-alexa@example.com',
      email_verified: true,
      name: 'Resident User',
    };
    const socStart = await rawReq(port, 'POST', '/api/social/start', {
      host,
      headers: { 'content-type': 'application/json', origin: `https://${host}` },
      body: JSON.stringify({ provider: 'google' }),
    });
    assert.equal(socStart.status, 200, socStart.text);
    const initCookie = cookiePair(socStart.cookies, 'dk_social_init');
    const beginUrl = new URL(String(socStart.json.url));
    const beginRes = await rawReq(port, 'GET', `${beginUrl.pathname}${beginUrl.search}`, { host });
    assert.equal(beginRes.status, 302, beginRes.text);
    const flowCookie = cookiePair(beginRes.cookies, 'dk_social_flow');
    const idpUrl = new URL(String(beginRes.headers.location));
    lastNonce = idpUrl.searchParams.get('nonce') ?? '';
    const socState = idpUrl.searchParams.get('state') ?? '';
    const socCb = await rawReq(
      port,
      'GET',
      `/api/social/google/callback?code=soc-code&state=${encodeURIComponent(socState)}`,
      { host, cookie: flowCookie },
    );
    assert.equal(socCb.status, 303, socCb.text);
    const finishUrl = new URL(String(socCb.headers.location));
    const finishRes = await rawReq(port, 'GET', `${finishUrl.pathname}${finishUrl.search}`, {
      host,
      cookie: joinCookies(initCookie, returnCookie),
    });
    assert.equal(finishRes.status, 200, finishRes.text);
    assert.ok(cookiePair(finishRes.cookies, 'sid'), 'Social callback must set sid cookie');
    assert.ok(
      finishRes.text.includes(`url=${returnPath}`),
      `expected ${returnPath} in ${finishRes.text}`,
    );
  } finally {
    await waitForAppIdle(modules);
    await server.close();
    await dropStore(store);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W2A1-06: strong-auth Alexa grant works end-to-end on requireStrongAdmin gate and stops after clearUserMfa', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-alexa-strong-'));
  let relays30 = '0000000000000000000';
  const soap = http.createServer((req, res) => {
    const action = String(req.headers.soapaction ?? '');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (/\/GetRelays"$/.test(action)) {
        res.end(`<GetRelaysResult>${relays30}</GetRelaysResult>`);
      } else if (/\/SetRelays"$/.test(action)) {
        const setting = /<Settings>([^<]+)<\/Settings>/.exec(body)?.[1] ?? '';
        if (setting.length >= 20) relays30 = setting.slice(1);
        res.end('<SetRelaysResult>OK</SetRelaysResult>');
      } else if (/\/CheckLogin"$/.test(action)) {
        res.end('<CheckLoginResult>OK</CheckLoginResult>');
      } else {
        res.statusCode = 500;
        res.end('unsupported');
      }
    });
  });
  const soapReady = Promise.withResolvers<void>();
  soap.listen(0, '127.0.0.1', () => soapReady.resolve());
  await soapReady.promise;
  const soapAddr = soap.address();
  const soapPort = typeof soapAddr === 'object' && soapAddr ? soapAddr.port : 0;

  const sentEvents: Record<string, unknown>[] = [];
  const alexaEventFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/auth/o2/token')) {
      return new Response(
        JSON.stringify({
          access_token: 'lwa-acc-strong',
          refresh_token: 'lwa-ref-strong',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (init?.body && typeof init.body === 'string') {
      sentEvents.push(JSON.parse(init.body) as Record<string, unknown>);
    }
    return new Response(null, { status: 202 });
  };

  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      dks: { url: `http://127.0.0.1:${soapPort}/DkWebService.asmx` },
      alexa: {
        ...ALEXA_CONFIG.alexa,
        lwaClientId: 'amzn1.application-oa2-client.synthetic000000000000',
        lwaClientSecret: 'lwa-test-secret-00000000000000000000000000000000',
      },
    }),
    { mode: 0o600 },
  );
  const config = dk.loadConfig({ file, env: {}, args: ['--port', '0'] });
  const store = await testStore(dir);
  let port = 0;
  const modules = createModules(
    {
      config,
      store,
      cameras: dk.createCameraRunner({}),
      mailer: null,
      alexaEventFetch,
    },
    () => port,
  );
  const server = await createFastifyServer(modules, createRoutes(modules), () => true);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const addr = server.server.address();
  port = typeof addr === 'object' && addr ? addr.port : 0;

  try {
    await dk.createUser(store, {
      username: 'owner',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'owner');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    await dk.run(
      store,
      `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
       VALUES ($1, 'owner', 'admin', 'owner', now())
       ON CONFLICT (phone, username) DO UPDATE SET role = 'admin'`,
      [GATE_A.phoneNumber],
    );
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      gateConfig: { siteName: 'Fortress' },
      relayLabels: { '0': 'Main Gate' },
      requireStrongAdmin: true,
    });

    const loginRes = await rawReq(port, 'POST', '/api/session', {
      headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ user: 'owner', password: PW }),
    });
    assert.equal(loginRes.status, 200, loginRes.text);
    const sidCookie = cookiePair(loginRes.cookies, 'sid');
    await dk.run(
      store,
      "UPDATE sessions SET strong_at = now(), password_step_up_until = now() + interval '15 minutes' WHERE username = 'owner'",
    );

    const pkce = makePkce();
    const authRes = await rawReq(
      port,
      'GET',
      `/api/oauth/alexa/authorize?${new URLSearchParams({
        client_id: ALEXA_CLIENT_ID,
        redirect_uri: ALEXA_REDIRECT_URI,
        response_type: 'code',
        state: 'st-strong',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        scope: 'doorking:physical',
      }).toString()}`,
    );
    assert.equal(authRes.status, 302, authRes.text);
    const consentCookie = cookiePair(authRes.cookies, 'dk_alexa_consent');
    const consentPath = String(authRes.headers.location);
    const consentId = consentPath.slice(consentPath.lastIndexOf('/') + 1);
    const consentPage = await rawReq(port, 'GET', `${consentPath}?s=1`, {
      cookie: joinCookies(consentCookie, sidCookie),
    });
    assert.equal(consentPage.status, 200, consentPage.text);
    const csrf = extractHidden(consentPage.text, 'csrf');

    const form = new URLSearchParams({
      consentId,
      csrf,
      decision: 'approve',
      allowStaffPhysical: '1',
      relay: `${GATE_A.phoneNumber}:0`,
    });
    const approveRes = await rawReq(port, 'POST', '/api/oauth/alexa/approve', {
      cookie: joinCookies(consentCookie, sidCookie),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: `http://127.0.0.1:${port}`,
      },
      body: form.toString(),
    });
    assert.equal(approveRes.status, 302, approveRes.text);
    const code = new URL(String(approveRes.headers.location)).searchParams.get('code') ?? '';

    const tokRes = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader(),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: ALEXA_REDIRECT_URI,
        code_verifier: pkce.verifier,
      }).toString(),
    });
    assert.equal(tokRes.status, 200, tokRes.text);
    const accessToken = String(tokRes.json.access_token);
    const grantRow = await dk.one<{ id: string; strong_at: string | Date | null }>(
      store,
      "SELECT id, strong_at FROM oauth_grants WHERE username = 'owner'",
    );
    assert.ok(grantRow?.strong_at, 'oauth_grants.strong_at must be persisted from consent');

    const acceptRes = await rawReq(port, 'POST', '/api/alexa/accept-grant', {
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'lwa-code', region: 'na' }),
    });
    assert.equal(acceptRes.status, 200, acceptRes.text);

    const epId = deriveAlexaEndpointId(store.key, 'owner', GATE_A.phoneNumber, 0);
    const discRes = await rawReq(port, 'GET', '/api/alexa/endpoints', {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assert.equal(discRes.status, 200, discRes.text);
    assert.equal((discRes.json.endpoints as unknown[]).length, 1);

    const stateRes = await rawReq(port, 'GET', `/api/alexa/endpoints/${epId}/state`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assert.equal(stateRes.status, 200, stateRes.text);

    const unlockRes = await rawReq(port, 'POST', `/api/alexa/endpoints/${epId}/unlock`, {
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ directiveId: 'strong-unlock-1', correlationToken: 'corr-1' }),
    });
    assert.equal(unlockRes.status, 200, unlockRes.text);

    await modules.alexaNotifier.alexaEventsIdle();
    assert.ok(
      sentEvents.length >= 1,
      'proactive ChangeReport should be sent while strong_at is set',
    );

    // Clear MFA -> runtime Alexa access and proactive events must be refused immediately.
    await dk.clearUserMfa(store, 'owner');
    const clearedGrant = await dk.one<{ strong_at: string | Date | null }>(
      store,
      'SELECT strong_at FROM oauth_grants WHERE id = $1',
      [grantRow.id],
    );
    assert.equal(clearedGrant?.strong_at, null, 'clearUserMfa must clear oauth_grants.strong_at');

    const discAfter = await rawReq(port, 'GET', '/api/alexa/endpoints', {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assert.equal(discAfter.status, 200, discAfter.text);
    assert.equal((discAfter.json.endpoints as unknown[]).length, 0);

    const stateAfter = await rawReq(port, 'GET', `/api/alexa/endpoints/${epId}/state`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assert.equal(stateAfter.status, 404, stateAfter.text);

    const unlockAfter = await rawReq(port, 'POST', `/api/alexa/endpoints/${epId}/unlock`, {
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ directiveId: 'strong-unlock-2', correlationToken: 'corr-2' }),
    });
    assert.equal(unlockAfter.status, 403, unlockAfter.text);
    assert.equal(unlockAfter.json.code, 'STEP_UP_REQUIRED');

    const countBefore = sentEvents.length;
    await dk.enqueueAlexaEventsForRelayChange(store, {
      phone: GATE_A.phoneNumber,
      relay: 0,
      payload: {
        sampledAt: new Date().toISOString(),
        lockState: 'LOCKED',
        cause: 'APP_INTERACTION',
        relay: 0,
        phone: GATE_A.phoneNumber,
      },
    });
    await modules.alexaNotifier.drainAlexaOutbox();
    assert.equal(
      sentEvents.length,
      countBefore,
      'proactive event must not send after clearUserMfa',
    );
  } finally {
    await waitForAppIdle(modules);
    await server.close();
    soap.close();
    await dropStore(store);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W2A1-12: slow first delivery lets second worker deliver next row once for email and webhooks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-outbox-claim1-'));
  const store = await testStore(dir);
  try {
    // Email outbox: worker 1 holds row 1; worker 2 delivers row 2 immediately.
    await dk.queueEmail(store, {
      to: 'one@example.com',
      subject: 'First',
      text: '1',
      kind: 'alert',
    });
    await dk.queueEmail(store, {
      to: 'two@example.com',
      subject: 'Second',
      text: '2',
      kind: 'alert',
    });
    const firstEntered = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const emailDelivered: string[] = [];
    const slowMailer: dk.Mailer = {
      async sendMail(msg) {
        if (msg.to === 'one@example.com') {
          firstEntered.resolve();
          await releaseFirst.promise;
        }
        emailDelivered.push(msg.to);
      },
    };
    const fastMailer: dk.Mailer = {
      async sendMail(msg) {
        emailDelivered.push(msg.to);
      },
    };
    const w1 = dk.sendQueued(store, slowMailer, 'noreply@example.com');
    await firstEntered.promise;
    const w2 = await dk.sendQueued(store, fastMailer, 'noreply@example.com');
    assert.deepEqual(w2, { sent: 1, failed: 0 });
    assert.deepEqual(emailDelivered, ['two@example.com']);
    releaseFirst.resolve();
    const w1Res = await w1;
    assert.deepEqual(w1Res, { sent: 1, failed: 0 });
    assert.deepEqual(emailDelivered.sort(), ['one@example.com', 'two@example.com']);

    // Webhook outbox: worker 1 holds row 1; worker 2 delivers row 2 immediately.
    await dk.createUser(store, {
      username: 'owner',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'owner');
    const { webhook } = await dk.createWebhook(
      store,
      GATE_A.phoneNumber,
      { name: 'Hook', url: 'https://hooks.example.com/in', events: ['pull.completed'] },
      'owner',
    );
    await dk.queueWebhookEvent(store, GATE_A.phoneNumber, 'pull.completed', { seq: 1 });
    await dk.queueWebhookEvent(store, GATE_A.phoneNumber, 'pull.completed', { seq: 2 });
    const hookFirstEntered = Promise.withResolvers<void>();
    const hookReleaseFirst = Promise.withResolvers<void>();
    const hookDelivered: number[] = [];
    const slowFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        data: { seq: number };
      };
      if (body.data.seq === 1) {
        hookFirstEntered.resolve();
        await hookReleaseFirst.promise;
      }
      hookDelivered.push(body.data.seq);
      return new Response('ok', { status: 200 });
    };
    const fastFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        data: { seq: number };
      };
      hookDelivered.push(body.data.seq);
      return new Response('ok', { status: 200 });
    };
    assert.ok(webhook.id);
    const hw1 = dk.deliverQueuedWebhooks(store, { fetchFn: slowFetch });
    await hookFirstEntered.promise;
    const hw2 = await dk.deliverQueuedWebhooks(store, { fetchFn: fastFetch });
    assert.deepEqual(hw2, { sent: 1, failed: 0 });
    assert.deepEqual(hookDelivered, [2]);
    hookReleaseFirst.resolve();
    const hw1Res = await hw1;
    assert.deepEqual(hw1Res, { sent: 1, failed: 0 });
    assert.deepEqual(hookDelivered.sort(), [1, 2]);
  } finally {
    await dropStore(store);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W2A1-13: newer Alexa state supersedes failed older state without sending stale event', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-alexa-supersede-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      alexa: {
        ...ALEXA_CONFIG.alexa,
        lwaClientId: 'amzn1.application-oa2-client.synthetic000000000000',
        lwaClientSecret: 'lwa-test-secret-00000000000000000000000000000000',
      },
    }),
    { mode: 0o600 },
  );
  const config = dk.loadConfig({ file, env: {}, args: ['--port', '0'] });
  const store = await testStore(dir);
  let failUnlocked = true;
  const sentStates: string[] = [];
  const alexaEventFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
      event?: {
        payload?: { change?: { properties?: Array<{ value?: string }> } };
      };
    };
    const lockState = body.event?.payload?.change?.properties?.[0]?.value ?? '';
    if (lockState === 'UNLOCKED' && failUnlocked) {
      return new Response('boom', { status: 500 });
    }
    sentStates.push(lockState);
    return new Response(null, { status: 202 });
  };
  const modules = createModules(
    {
      config,
      store,
      cameras: dk.createCameraRunner({}),
      mailer: null,
      alexaEventFetch,
      alexaTiming: { eventRetryDelayMs: 1 },
    },
    () => 0,
  );
  try {
    await dk.createUser(store, {
      username: 'owner',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await seedResidentGate(store, 'alice');
    const grantId = '1111111111111111';
    await dk.run(
      store,
      `INSERT INTO oauth_grants
         (id, username, client_id, client_name, client_type, auth_class, grant_data, refresh_token_hash, created_at, last_seen, expires_at)
       VALUES ($1, 'alice', $2, 'Amazon Alexa', 'alexa', 'full', $3::jsonb, $4, now(), now(), now() + interval '1 day')`,
      [
        grantId,
        ALEXA_CLIENT_ID,
        JSON.stringify({
          clientName: 'Amazon Alexa',
          scopes: ['doorking:portal'],
          relays: { [GATE_A.phoneNumber]: [0] },
          allowActivity: false,
        }),
        hashOAuthToken('dkr_supersede_test'),
      ],
    );
    await dk.upsertAlexaEventGrant(store, {
      grantId,
      region: 'na',
      lwaAccessToken: 'lwa-acc',
      lwaRefreshToken: 'lwa-ref',
      lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    // Row 1: UNLOCKED fails and is scheduled for retry.
    await dk.enqueueAlexaEventsForRelayChange(store, {
      phone: GATE_A.phoneNumber,
      relay: 0,
      payload: {
        sampledAt: new Date().toISOString(),
        lockState: 'UNLOCKED',
        cause: 'VOICE_INTERACTION',
        relay: 0,
        phone: GATE_A.phoneNumber,
      },
    });
    const row1 = await dk.one<{ id: number }>(
      store,
      'SELECT id FROM alexa_event_outbox ORDER BY id ASC LIMIT 1',
    );
    assert.ok(row1);
    await modules.alexaNotifier.drainAlexaOutbox();
    assert.deepEqual(sentStates, []);

    // Row 2: LOCKED arrives and succeeds.
    await dk.enqueueAlexaEventsForRelayChange(store, {
      phone: GATE_A.phoneNumber,
      relay: 0,
      payload: {
        sampledAt: new Date(Date.now() + 1000).toISOString(),
        lockState: 'LOCKED',
        cause: 'VOICE_INTERACTION',
        relay: 0,
        phone: GATE_A.phoneNumber,
      },
    });
    await modules.alexaNotifier.drainAlexaOutbox();
    assert.deepEqual(sentStates, ['LOCKED']);

    // Retry row 1 (UNLOCKED) -> superseded by row 2, sends nothing, marked 'sent'.
    failUnlocked = false;
    await dk.run(
      store,
      "UPDATE alexa_event_outbox SET next_try = now() - interval '1 second' WHERE id = $1",
      [row1.id],
    );
    await modules.alexaNotifier.drainAlexaOutbox();
    assert.deepEqual(sentStates, ['LOCKED']);
    const after = await dk.one<{ status: string }>(
      store,
      'SELECT status FROM alexa_event_outbox WHERE id = $1',
      [row1.id],
    );
    assert.equal(after?.status, 'sent');
  } finally {
    await waitForAppIdle(modules);
    await dropStore(store);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W2A2-11: claimAlexaEventOutbox serializes same (grant, phone, relay) across workers and preserves fresh order', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-alexa-order-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      alexa: {
        ...ALEXA_CONFIG.alexa,
        lwaClientId: 'amzn1.application-oa2-client.synthetic000000000000',
        lwaClientSecret: 'lwa-test-secret-00000000000000000000000000000000',
      },
    }),
    { mode: 0o600 },
  );
  const config = dk.loadConfig({ file, env: {}, args: ['--port', '0'] });
  const store = await testStore(dir);
  const sentStates: string[] = [];
  const alexaEventFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
      event?: {
        payload?: { change?: { properties?: Array<{ value?: string }> } };
      };
    };
    sentStates.push(body.event?.payload?.change?.properties?.[0]?.value ?? '');
    return new Response(null, { status: 202 });
  };
  const modules = createModules(
    {
      config,
      store,
      cameras: dk.createCameraRunner({}),
      mailer: null,
      alexaEventFetch,
      alexaTiming: { eventRetryDelayMs: 1 },
    },
    () => 0,
  );
  try {
    await dk.createUser(store, {
      username: 'owner',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await seedResidentGate(store, 'alice');
    const grantId = '2222222222222222';
    await dk.run(
      store,
      `INSERT INTO oauth_grants
         (id, username, client_id, client_name, client_type, auth_class, grant_data, refresh_token_hash, created_at, last_seen, expires_at)
       VALUES ($1, 'alice', $2, 'Amazon Alexa', 'alexa', 'full', $3::jsonb, $4, now(), now(), now() + interval '1 day')`,
      [
        grantId,
        ALEXA_CLIENT_ID,
        JSON.stringify({
          clientName: 'Amazon Alexa',
          scopes: ['doorking:portal'],
          relays: { [GATE_A.phoneNumber]: [0] },
          allowActivity: false,
        }),
        hashOAuthToken('dkr_order_test'),
      ],
    );
    await dk.upsertAlexaEventGrant(store, {
      grantId,
      region: 'na',
      lwaAccessToken: 'lwa-acc',
      lwaRefreshToken: 'lwa-ref',
      lwaExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const baseMs = Date.now();
    const enqueueState = (lockState: 'LOCKED' | 'UNLOCKED', offsetMs: number) =>
      dk.enqueueAlexaEventsForRelayChange(store, {
        phone: GATE_A.phoneNumber,
        relay: 0,
        payload: {
          sampledAt: new Date(baseMs + offsetMs).toISOString(),
          lockState,
          cause: 'VOICE_INTERACTION',
          relay: 0,
          phone: GATE_A.phoneNumber,
        },
      });

    // Two-worker exclusion: worker A holds row 1; worker B cannot claim row 2 until A settles.
    await enqueueState('LOCKED', 0);
    await enqueueState('UNLOCKED', 100);
    const claimA = await dk.claimAlexaEventOutbox(store, 'worker-a', 8);
    assert.equal(claimA.length, 1);
    assert.equal(claimA[0]?.payload.lockState, 'LOCKED');

    const claimBWhileHeld = await dk.claimAlexaEventOutbox(store, 'worker-b', 8);
    assert.deepEqual(claimBWhileHeld, []);

    assert.equal(await dk.markAlexaEventSent(store, claimA[0].id, 'worker-a'), true);
    const claimBAfterSettled = await dk.claimAlexaEventOutbox(store, 'worker-b', 8);
    assert.equal(claimBAfterSettled.length, 1);
    assert.equal(claimBAfterSettled[0]?.payload.lockState, 'UNLOCKED');
    assert.equal(await dk.markAlexaEventSent(store, claimBAfterSettled[0].id, 'worker-b'), true);

    // Three fresh transitions still deliver strictly in order across drain loop iterations.
    await enqueueState('LOCKED', 200);
    await enqueueState('UNLOCKED', 300);
    await enqueueState('LOCKED', 400);
    await modules.alexaNotifier.drainAlexaOutbox();
    assert.deepEqual(sentStates, ['LOCKED', 'UNLOCKED', 'LOCKED']);
  } finally {
    await waitForAppIdle(modules);
    await dropStore(store);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Alexa approval after MFA clear stores strong_at NULL, approval with deleted session fails, and enqueue for deleted gate returns 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-alexa-recheck-'));
  const store = await testStore(dir);
  try {
    await dk.createUser(store, {
      username: 'owner',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await seedResidentGate(store, 'alice');
    const rawSid = await dk.createSession(store, 'alice');
    const sHash = hashOAuthToken(rawSid);
    await dk.run(store, 'UPDATE sessions SET strong_at = now() WHERE token_hash = $1', [sHash]);
    const bh = crypto.randomBytes(32).toString('hex');
    const pkce = makePkce();
    const consent = await createOAuthConsent(store, {
      browserHash: bh,
      clientId: ALEXA_CLIENT_ID,
      redirectUri: ALEXA_REDIRECT_URI,
      state: 'mfa-recheck',
      scope: 'doorking:portal',
      codeChallenge: pkce.challenge,
    });
    assert.equal(
      await bindOAuthConsentSession(store, {
        consentId: consent.id,
        browserHash: bh,
        username: 'alice',
        sessionHash: sHash,
      }),
      true,
    );

    // Clear MFA before consent consumption -> issued code and grant have strong_at = NULL.
    await dk.clearUserMfa(store, 'alice');
    const issued = await consumeOAuthConsentAndIssueCode(store, {
      consentId: consent.id,
      browserHash: bh,
      username: 'alice',
      sessionHash: sHash,
      authClass: 'full',
      stepUpMs: 180 * 60_000,
      grantData: {
        clientName: 'Amazon Alexa',
        scopes: ['doorking:portal'],
        relays: { [GATE_A.phoneNumber]: [0] },
        allowActivity: false,
      },
    });
    assert.ok(issued);
    const codeRow = await dk.one<{ strong_at: unknown }>(
      store,
      'SELECT strong_at FROM oauth_auth_codes WHERE code_hash = $1',
      [hashOAuthToken(issued.code)],
    );
    assert.equal(codeRow?.strong_at, null);

    const ex = await exchangeAlexaAuthCode(store, {
      code: issued.code,
      clientId: ALEXA_CLIENT_ID,
      redirectUri: ALEXA_REDIRECT_URI,
      codeVerifier: pkce.verifier,
    });
    assert.equal(ex.ok, true);
    if (!ex.ok) return;
    const grant = await dk.one<{ id: string; strong_at: unknown }>(
      store,
      'SELECT id, strong_at FROM oauth_grants WHERE refresh_token_hash = $1',
      [hashOAuthToken(ex.token.refreshToken)],
    );
    assert.ok(grant);
    assert.equal(grant.strong_at, null);
    await dk.run(
      store,
      `INSERT INTO alexa_event_grants (grant_id, region, lwa_access_token_enc, lwa_refresh_token_enc, lwa_expires_at)
       VALUES ($1, 'na', 'enc-a', 'enc-r', now() + INTERVAL '1 hour')`,
      [grant.id],
    );

    // Deleting the bound session makes approval fail while leaving consent intact.
    const c2 = await createOAuthConsent(store, {
      browserHash: bh,
      clientId: ALEXA_CLIENT_ID,
      redirectUri: ALEXA_REDIRECT_URI,
      state: 'deleted-session',
      scope: 'doorking:portal',
      codeChallenge: makePkce().challenge,
    });
    await bindOAuthConsentSession(store, {
      consentId: c2.id,
      browserHash: bh,
      username: 'alice',
      sessionHash: sHash,
    });
    await dk.run(store, 'DELETE FROM sessions WHERE token_hash = $1', [sHash]);
    assert.equal(
      await consumeOAuthConsentAndIssueCode(store, {
        consentId: c2.id,
        browserHash: bh,
        username: 'alice',
        sessionHash: sHash,
        authClass: 'full',
        stepUpMs: 180 * 60_000,
        grantData: {
          clientName: 'Amazon Alexa',
          scopes: ['doorking:portal'],
          relays: { [GATE_A.phoneNumber]: [0] },
          allowActivity: false,
        },
      }),
      null,
    );
    assert.ok(await dk.one(store, 'SELECT 1 FROM oauth_consents WHERE id = $1', [c2.id]));

    // Enqueue for a deleted gate that the grant still lists returns 0.
    await dk.run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_A.phoneNumber]);
    const enqueued = await dk.enqueueAlexaEventsForRelayChange(store, {
      phone: GATE_A.phoneNumber,
      relay: 0,
      payload: { lockState: 'LOCKED' },
    });
    assert.equal(enqueued, 0);
  } finally {
    await dropStore(store);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
