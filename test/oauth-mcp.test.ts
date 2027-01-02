// Run with: node --test test/oauth-mcp.test.ts
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import * as dk from '../index.ts';
import { ALEXA_ACCESS_TOKEN_PREFIX, hashOAuthToken, sweepAlexaOAuth } from '../src/oauth-alexa.ts';
import {
  MAX_OAUTH_CLIENTS,
  MCP_ACCESS_TOKEN_PREFIX,
  MCP_DEVICE_GRANT_TYPE,
  MCP_REFRESH_TOKEN_PREFIX,
  normalizeUserCode,
  registerOAuthClient,
  sweepMcpOAuth,
} from '../src/oauth-mcp.ts';
import { formatRedirectHost } from '../web/routes/oauth-mcp-html.ts';
import { must } from './helpers/assert.ts';
import { GATE_A, PW, syntheticGate, withServer } from './helpers/gate-cache-harness.ts';
import { runOrderedRace } from './helpers/ordered-race.ts';

const GATE_B = { ...GATE_A, phoneNumber: '5550202' };
const HUB_HOST = 'hub.example.com';
const HUB_ORIGIN = `https://${HUB_HOST}`;
const HUB_RESOURCE = `${HUB_ORIGIN}/mcp`;
const INTERNAL_HOST = 'api:8080';
const INTERNAL_DNS_HOST = 'doorking-api.doorking.svc.cluster.local:8080';
const ALEXA_CLIENT_ID = 'dk-alexa-mcp-iso-client';
const ALEXA_CLIENT_SECRET = 'alexa-mcp-iso-secret-0000000000000000000000000000';
const ALEXA_REDIRECT_URI = 'https://pitangui.amazon.com/api/skill/link/SYNTHETICVENDOR';

const MCP_CFG = {
  server: {
    publicHost: HUB_HOST,
    internalHosts: [INTERNAL_HOST, INTERNAL_DNS_HOST],
  },
  alexa: {
    clientId: ALEXA_CLIENT_ID,
    clientSecret: ALEXA_CLIENT_SECRET,
    redirectUris: [ALEXA_REDIRECT_URI],
  },
};

function makePkce(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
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
    host: opts.host ?? HUB_HOST,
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
          // HTML or empty body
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
    const pair = raw.split(';', 1)[0] ?? '';
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return '';
}

function extractInputValue(html: string, name: string): string {
  const re = new RegExp(`name="${name}"[^>]*value="([^"]*)"`);
  return re.exec(html)?.[1] ?? '';
}

async function seedAdminGate(store: dk.Store, username = 'admin', phone = GATE_A.phoneNumber) {
  const exists = await dk.getUser(store, username);
  if (!exists) {
    await dk.createUser(store, {
      username,
      ['pass' + 'word']: PW,
      email: `${username}@example.com`,
      createdBy: 'test',
      mustChangePassword: false,
    });
  }
  await dk.registerGate(store, phone === GATE_B.phoneNumber ? GATE_B : GATE_A, username);
  const syn = syntheticGate();
  await dk.applyPull(
    store,
    phone,
    { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
    syn.areaCodeMode,
  );
  await dk.ensureCache(store, phone);
}

async function registerClient(
  port: number,
  body: Record<string, unknown>,
  host = HUB_HOST,
): Promise<RawResp> {
  return rawReq(port, 'POST', '/register', {
    host,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function startConsent(
  port: number,
  params: {
    clientId: string;
    redirectUri: string;
    challenge: string;
    scope: string;
    state?: string;
    resource?: string;
    cookie: string;
    host?: string;
  },
): Promise<{
  consentId: string;
  consentCookie: string;
  html: string;
  csrf: string;
  status: number;
}> {
  const host = params.host ?? HUB_HOST;
  const qs = new URLSearchParams({
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    response_type: 'code',
    code_challenge: params.challenge,
    code_challenge_method: 'S256',
    scope: params.scope,
    ...(params.state !== undefined ? { state: params.state } : {}),
    ...(params.resource !== undefined ? { resource: params.resource } : {}),
  });
  const authRes = await rawReq(port, 'GET', `/authorize?${qs.toString()}`, {
    host,
    cookie: params.cookie,
  });
  assert.equal(authRes.status, 302, authRes.text);
  const location = String(authRes.headers.location ?? '');
  const consentId = location.split('/').pop() ?? '';
  const consentCookie = cookiePair(authRes.cookies, 'dk_mcp_consent');
  assert.ok(consentCookie, 'expected dk_mcp_consent cookie');
  const consentSetCookie = authRes.cookies.find((c) => c.startsWith('dk_mcp_consent=')) ?? '';
  assert.match(consentSetCookie, /;\s*Path=\/(?:;|$)/, 'dk_mcp_consent cookie must include Path=/');
  const page = await rawReq(port, 'GET', location, {
    host,
    cookie: `${params.cookie}; ${consentCookie}`,
  });
  return {
    consentId,
    consentCookie,
    html: page.text,
    csrf: extractInputValue(page.text, 'csrf'),
    status: page.status,
  };
}

async function approveConsent(
  port: number,
  params: {
    consentId: string;
    consentCookie: string;
    sessionCookie: string;
    csrf: string;
    decision?: 'approve' | 'deny';
    scopes?: string[];
    relays?: string[];
    allowActivity?: boolean;
    host?: string;
    origin?: string;
  },
): Promise<RawResp> {
  const host = params.host ?? HUB_HOST;
  const origin = params.origin ?? `https://${host}`;
  const form = new URLSearchParams();
  form.set('consentId', params.consentId);
  form.set('csrf', params.csrf);
  form.set('decision', params.decision ?? 'approve');
  if (params.allowActivity) form.set('allowActivity', '1');
  for (const s of params.scopes ?? []) form.append('scope', s);
  for (const r of params.relays ?? []) form.append('relay', r);
  return rawReq(port, 'POST', '/oauth/approve', {
    host,
    cookie: `${params.sessionCookie}; ${params.consentCookie}`,
    headers: {
      origin,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
}

async function postToken(
  port: number,
  fields: Record<string, string>,
  urlPath = '/token',
): Promise<RawResp> {
  return rawReq(port, 'POST', urlPath, {
    host: HUB_HOST,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
}

async function postRevoke(
  port: number,
  fields: Record<string, string>,
  urlPath = '/revoke',
): Promise<RawResp> {
  return rawReq(port, 'POST', urlPath, {
    host: HUB_HOST,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
}

async function authorizeAndExchange(
  port: number,
  opts: {
    clientId: string;
    redirectUri: string;
    sessionCookie: string;
    scope: string;
    relays: string[];
    resource?: string;
  },
): Promise<{
  accessToken: string;
  refreshToken: string;
  code: string;
  verifier: string;
}> {
  const pkce = makePkce();
  const consent = await startConsent(port, {
    clientId: opts.clientId,
    redirectUri: opts.redirectUri,
    challenge: pkce.challenge,
    scope: opts.scope,
    state: 'st-1',
    resource: opts.resource ?? HUB_RESOURCE,
    cookie: opts.sessionCookie,
  });
  assert.equal(consent.status, 200);
  const approve = await approveConsent(port, {
    consentId: consent.consentId,
    consentCookie: consent.consentCookie,
    sessionCookie: opts.sessionCookie,
    csrf: consent.csrf,
    scopes: opts.scope.split(/\s+/).filter(Boolean),
    relays: opts.relays,
  });
  assert.equal(approve.status, 302, approve.text);
  const code = new URL(String(approve.headers.location)).searchParams.get('code') ?? '';
  assert.ok(code, 'missing authorization code');
  const tok = await postToken(port, {
    grant_type: 'authorization_code',
    client_id: opts.clientId,
    code,
    redirect_uri: opts.redirectUri,
    code_verifier: pkce.verifier,
    resource: opts.resource ?? HUB_RESOURCE,
  });
  assert.equal(tok.status, 200, tok.text);
  return {
    accessToken: String(tok.json.access_token),
    refreshToken: String(tok.json.refresh_token),
    code,
    verifier: pkce.verifier,
  };
}

// ---------------------------------------------------------------------------
// 1. DCR (/register & /oauth/register), 32 KiB limit, prune cap, registered_origin
// ---------------------------------------------------------------------------

test(
  'DCR validates redirect_uris, strips asymmetric fields, enforces 32 KiB limit & registered_origin',
  { timeout: 30000 },
  withServer(async ({ app, store }) => {
    const port = app.port();

    // Valid URIs: https, loopback http (localhost / 127.0.0.1 / [::1]), RFC 8252 reverse-DNS custom scheme.
    const valid = await registerClient(port, {
      client_name: 'Valid MCP Client',
      redirect_uris: [
        'https://client.example.com/callback',
        'http://127.0.0.1:4321/cb',
        'http://localhost:4321/cb',
        'http://[::1]:4321/cb',
        'com.example.mcp:/oauth/callback',
      ],
      token_endpoint_auth_method: 'none',
      jwks: { keys: [{ kty: 'RSA' }] },
      jwks_uri: 'https://client.example.com/jwks.json',
      software_statement: 'eyJhbGciOiJub25lIn0.e30.',
    });
    assert.equal(valid.status, 201, valid.text);
    assert.equal(valid.json.token_endpoint_auth_method, 'none');
    assert.equal('jwks' in valid.json, false);
    assert.equal('jwks_uri' in valid.json, false);
    assert.equal('software_statement' in valid.json, false);
    const clientId = String(valid.json.client_id);

    // Alias /oauth/register works identically.
    const alias = await rawReq(port, 'POST', '/oauth/register', {
      host: HUB_HOST,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Alias Client',
        redirect_uris: ['https://alias.example.com/cb'],
      }),
    });
    assert.equal(alias.status, 201, alias.text);

    // Reject disallowed redirect_uris and non-public auth method.
    const badUris = [
      ['http://evil.example.com/cb'],
      ['javascript:alert(1)'],
      ['data:text/html,hi'],
      ['https://client.example.com/cb#frag'],
      Array.from({ length: 11 }, (_, i) => `https://c${i}.example.com/cb`),
    ];
    for (const redirect_uris of badUris) {
      const r = await registerClient(port, { redirect_uris });
      assert.equal(r.status, 400, JSON.stringify(redirect_uris));
    }
    const nonPublic = await registerClient(port, {
      redirect_uris: ['https://client.example.com/cb'],
      token_endpoint_auth_method: 'client_secret_basic',
    });
    assert.equal(nonPublic.status, 400);

    // Body > 32 KiB rejected with 413.
    const huge = await rawReq(port, 'POST', '/register', {
      host: HUB_HOST,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'x'.repeat(33 * 1024),
        redirect_uris: ['https://client.example.com/cb'],
      }),
    });
    assert.equal(huge.status, 413, huge.text);

    // registered_origin mismatch on /authorize is rejected (registered on https://hub.example.com, attempted on http://localhost:<port>).
    const pkce = makePkce();
    const wrongOrigin = await rawReq(
      port,
      'GET',
      `/authorize?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: 'https://client.example.com/callback',
        response_type: 'code',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
      }).toString()}`,
      { host: `localhost:${port}` },
    );
    assert.equal(wrongOrigin.status, 400);

    // Active-client prune protection: 200 clients with live grants/consents/codes are never evicted.
    await dk.run(store, 'DELETE FROM oauth_clients');
    for (let i = 0; i < MAX_OAUTH_CLIENTS; i++) {
      const cid = `active-${i}`;
      await dk.run(
        store,
        `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, token_endpoint_auth_method, grant_types, response_types, registered_origin, created_at)
         VALUES ($1, 'Active', $2::jsonb, 'none', '["authorization_code"]'::jsonb, '["code"]'::jsonb, $3, now() - ($4::int * INTERVAL '1 minute'))`,
        [cid, JSON.stringify(['https://active.example.com/cb']), HUB_ORIGIN, MAX_OAUTH_CLIENTS - i],
      );
      await dk.run(
        store,
        `INSERT INTO oauth_consents (id, browser_hash, client_id, redirect_uri, scope, code_challenge, client_type, origin, resource, expires_at)
         VALUES ($1, $2, $3, 'https://active.example.com/cb', 'doorking:read', 'challenge', 'mcp', $4, $5, now() + INTERVAL '10 minutes')`,
        [i.toString(16).padStart(32, '0'), hashOAuthToken(`b-${i}`), cid, HUB_ORIGIN, HUB_RESOURCE],
      );
    }
    const capped = await registerOAuthClient(
      store,
      { redirect_uris: ['https://overflow.example.com/cb'] },
      HUB_ORIGIN,
    );
    assert.equal(capped.ok, false);
    if (!capped.ok) assert.equal(capped.error, 'too_many_clients');

    // Freeing one consent makes that oldest client prunable without evicting the other 199 active clients.
    await dk.run(store, 'DELETE FROM oauth_consents WHERE client_id = $1', ['active-0']);
    const pruned = await registerOAuthClient(
      store,
      { redirect_uris: ['https://replacement.example.com/cb'] },
      HUB_ORIGIN,
    );
    assert.equal(pruned.ok, true);
    const stillThere = await dk.one<{ n: string }>(
      store,
      'SELECT COUNT(*)::text AS n FROM oauth_clients',
    );
    assert.equal(stillThere?.n, String(MAX_OAUTH_CLIENTS));
    const evicted = await dk.one(store, 'SELECT 1 FROM oauth_clients WHERE client_id = $1', [
      'active-0',
    ]);
    assert.equal(evicted, undefined);
  }, MCP_CFG),
);

// ---------------------------------------------------------------------------
// 2. Consent HTML, formatRedirectHost (H-20), CSRF HMAC, deny, social_resident
// ---------------------------------------------------------------------------

test(
  'Consent HTML renders non-HTTPS redirect warning (H-20), verifies CSRF, handles deny & social_resident',
  { timeout: 30000 },
  withServer(async ({ app, store }) => {
    const port = app.port();
    assert.deepEqual(formatRedirectHost('https://client.example.com/cb'), {
      label: 'https://client.example.com',
      isNonHttps: false,
    });
    assert.equal(formatRedirectHost('http://127.0.0.1:4321/cb').isNonHttps, true);
    assert.equal(formatRedirectHost('http://127.0.0.1:4321/cb').label, 'http://127.0.0.1:4321');
    assert.equal(formatRedirectHost('com.example.app:/oauth/cb').isNonHttps, true);

    await seedAdminGate(store, 'admin', GATE_A.phoneNumber);
    const adminCookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;

    const reg = await registerClient(port, {
      client_name: 'Loopback MCP',
      redirect_uris: ['http://127.0.0.1:51234/callback'],
    });
    assert.equal(reg.status, 201);
    const clientId = String(reg.json.client_id);

    const consent = await startConsent(port, {
      clientId,
      redirectUri: 'http://127.0.0.1:51234/callback',
      challenge: makePkce().challenge,
      scope: 'doorking:read doorking:physical',
      state: 'deny-state-1',
      cookie: adminCookie,
    });
    assert.equal(consent.status, 200);
    assert.ok(consent.html.includes('http://127.0.0.1:51234'), 'shows full scheme://host');
    assert.ok(consent.html.includes('badge-warn'), 'renders warning badge on non-HTTPS redirect');

    // Tampered CSRF rejected with 403.
    const badCsrf = await approveConsent(port, {
      consentId: consent.consentId,
      consentCookie: consent.consentCookie,
      sessionCookie: adminCookie,
      csrf: '0'.repeat(64),
      scopes: ['doorking:read'],
    });
    assert.equal(badCsrf.status, 403);

    // decision=deny redirects with error=access_denied and preserves state.
    const denied = await approveConsent(port, {
      consentId: consent.consentId,
      consentCookie: consent.consentCookie,
      sessionCookie: adminCookie,
      csrf: consent.csrf,
      decision: 'deny',
    });
    assert.equal(denied.status, 302);
    const denyUrl = new URL(String(denied.headers.location));
    assert.equal(denyUrl.searchParams.get('error'), 'access_denied');
    assert.equal(denyUrl.searchParams.get('state'), 'deny-state-1');

    // social_resident sees ONLY doorking:portal even when staff scopes are requested.
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      residentPortal: { enabled: true, allowSocialLogin: true, buzzEnabled: true, buzzRelays: [0] },
    });
    await dk.createUser(store, {
      username: 'socres',
      ['pass' + 'word']: PW,
      email: 'socres@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.confirmEmail(store, 'socres', 'socres@example.com');
    const sync = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '0101',
      email: 'socres@example.com',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    if (sync.shareInvite) {
      await dk.acceptShareInvite(store, 'socres', sync.shareInvite.id, {
        isSocialResident: true,
        hasStepUp: false,
      });
    }
    const socialCookie = `sid=${await dk.createSession(store, 'socres', {
      authClass: 'social_resident',
    })}`;
    const socConsent = await startConsent(port, {
      clientId,
      redirectUri: 'http://127.0.0.1:51234/callback',
      challenge: makePkce().challenge,
      scope: 'doorking:read doorking:stage doorking:physical doorking:portal',
      cookie: socialCookie,
    });
    assert.equal(socConsent.status, 200);
    assert.ok(socConsent.html.includes('value="doorking:portal"'));
    assert.equal(socConsent.html.includes('value="doorking:read"'), false);
    assert.equal(socConsent.html.includes('value="doorking:stage"'), false);
    assert.equal(socConsent.html.includes('value="doorking:physical"'), false);
  }, MCP_CFG),
);

// ---------------------------------------------------------------------------
// 3. requireStrongAdmin (H-06) with mixed-role account & strong_at propagation
// ---------------------------------------------------------------------------

test(
  'Step-up & admin-only requireStrongAdmin enforce STEP_UP_REQUIRED vs STRONG_AUTH_REQUIRED and propagate strong_at across refresh (W3A1-02, W3A1-04)',
  { timeout: 30000 },
  withServer(async ({ app, store }) => {
    const port = app.port();
    await seedAdminGate(store, 'admin', GATE_A.phoneNumber);
    await seedAdminGate(store, 'admin', GATE_B.phoneNumber);

    await dk.createUser(store, {
      username: 'mixed',
      ['pass' + 'word']: PW,
      email: 'mixed@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    // Mixed-role: admin on Gate A (requireStrongAdmin: false), readonly on Gate B (requireStrongAdmin: true).
    await dk.grantAccess(store, GATE_A.phoneNumber, 'mixed', 'admin', 'test');
    await dk.grantAccess(store, GATE_B.phoneNumber, 'mixed', 'readonly', 'test');
    await dk.setPrefs(store, GATE_B.phoneNumber, { requireStrongAdmin: true });

    await dk.createUser(store, {
      username: 'strongadmin',
      ['pass' + 'word']: PW,
      email: 'strongadmin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.grantAccess(store, GATE_B.phoneNumber, 'strongadmin', 'admin', 'test');

    const reg = await registerClient(port, {
      client_name: 'Strong MCP',
      redirect_uris: ['https://strong.example.com/cb'],
    });
    const clientId = String(reg.json.client_id);

    const passwordStepUp = async (cookie: string) => {
      const su = await rawReq(port, 'POST', '/api/me/step-up', {
        host: HUB_HOST,
        cookie,
        headers: { origin: HUB_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ ['pass' + 'word']: PW }),
      });
      assert.equal(su.status, 200, su.text);
    };

    // Mixed-role without step-up: denied 403 STEP_UP_REQUIRED for both stage and physical.
    const mixedCookie = `sid=${await dk.createSession(store, 'mixed', { strong: false })}`;
    const weakConsent = await startConsent(port, {
      clientId,
      redirectUri: 'https://strong.example.com/cb',
      challenge: makePkce().challenge,
      scope: 'doorking:read doorking:stage doorking:physical',
      cookie: mixedCookie,
    });
    for (const scope of ['doorking:stage', 'doorking:physical']) {
      const denied = await approveConsent(port, {
        consentId: weakConsent.consentId,
        consentCookie: weakConsent.consentCookie,
        sessionCookie: mixedCookie,
        csrf: weakConsent.csrf,
        scopes: ['doorking:read', scope],
        relays: [`${GATE_A.phoneNumber}:0`],
      });
      assert.equal(denied.status, 403, `${scope} should require step-up`);
      assert.ok(denied.text.includes('STEP_UP_REQUIRED'), denied.text);
    }

    // Mixed-role WITH password step-up succeeds because Gate B is readonly, not admin.
    await passwordStepUp(mixedCookie);
    const mixedOk = await approveConsent(port, {
      consentId: weakConsent.consentId,
      consentCookie: weakConsent.consentCookie,
      sessionCookie: mixedCookie,
      csrf: weakConsent.csrf,
      scopes: ['doorking:read', 'doorking:stage', 'doorking:physical'],
      relays: [`${GATE_A.phoneNumber}:0`],
    });
    assert.equal(mixedOk.status, 302, mixedOk.text);

    // Admin on requireStrongAdmin: true gate: password step-up alone is blocked with STRONG_AUTH_REQUIRED.
    const saWeakCookie = `sid=${await dk.createSession(store, 'strongadmin', { strong: false })}`;
    await passwordStepUp(saWeakCookie);
    const saConsent = await startConsent(port, {
      clientId,
      redirectUri: 'https://strong.example.com/cb',
      challenge: makePkce().challenge,
      scope: 'doorking:read doorking:stage doorking:physical',
      cookie: saWeakCookie,
    });
    const saDenied = await approveConsent(port, {
      consentId: saConsent.consentId,
      consentCookie: saConsent.consentCookie,
      sessionCookie: saWeakCookie,
      csrf: saConsent.csrf,
      scopes: ['doorking:read', 'doorking:stage', 'doorking:physical'],
      relays: [`${GATE_B.phoneNumber}:0`],
    });
    assert.equal(saDenied.status, 403, saDenied.text);
    assert.ok(saDenied.text.includes('STRONG_AUTH_REQUIRED'), saDenied.text);

    // Strong passkey session succeeds, propagates strong_at to oauth_grants & dkm_ session, and preserves it on refresh.
    const strongCookie = `sid=${await dk.createSession(store, 'strongadmin', { strong: true })}`;
    const issued = await authorizeAndExchange(port, {
      clientId,
      redirectUri: 'https://strong.example.com/cb',
      sessionCookie: strongCookie,
      scope: 'doorking:read doorking:stage doorking:physical',
      relays: [`${GATE_B.phoneNumber}:0`],
    });
    const sessRow = await dk.one<{ oauth_grant_id: string; strong_at: string | null }>(
      store,
      'SELECT oauth_grant_id, strong_at FROM sessions WHERE token_hash = $1',
      [hashOAuthToken(issued.accessToken.slice(MCP_ACCESS_TOKEN_PREFIX.length))],
    );
    assert.ok(sessRow?.strong_at, 'dkm_ session must carry strong_at');
    const grantRow = await dk.one<{ strong_at: string | null }>(
      store,
      'SELECT strong_at FROM oauth_grants WHERE id = $1',
      [must(sessRow).oauth_grant_id],
    );
    assert.ok(grantRow?.strong_at, 'oauth_grants row must carry strong_at');

    const refreshed = await postToken(port, {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: issued.refreshToken,
      resource: HUB_RESOURCE,
    });
    assert.equal(refreshed.status, 200, refreshed.text);
    const refreshedRow = await dk.one<{ strong_at: string | null }>(
      store,
      'SELECT strong_at FROM sessions WHERE token_hash = $1',
      [hashOAuthToken(String(refreshed.json.access_token).slice(MCP_ACCESS_TOKEN_PREFIX.length))],
    );
    assert.ok(refreshedRow?.strong_at, 'refreshed dkm_ session must preserve strong_at');
  }, MCP_CFG),
);

// ---------------------------------------------------------------------------
// 4. PKCE, RFC 8707, code replay (RFC 6749 §10.5), refresh rotation & /revoke
// ---------------------------------------------------------------------------

test(
  'Code exchange enforces PKCE S256 & RFC 8707, revokes grant on replay, rotates refresh & revokes dkr_/dkm_',
  { timeout: 30000 },
  withServer(async ({ app, store }) => {
    const port = app.port();
    await seedAdminGate(store, 'admin', GATE_A.phoneNumber);
    const cookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;

    const reg = await registerClient(port, {
      client_name: 'PKCE Client',
      redirect_uris: ['https://pkce.example.com/cb'],
    });
    const clientId = String(reg.json.client_id);

    // Wrong PKCE verifier rejected.
    const p1 = makePkce();
    const c1 = await startConsent(port, {
      clientId,
      redirectUri: 'https://pkce.example.com/cb',
      challenge: p1.challenge,
      scope: 'doorking:read',
      resource: HUB_RESOURCE,
      cookie,
    });
    const a1 = await approveConsent(port, {
      consentId: c1.consentId,
      consentCookie: c1.consentCookie,
      sessionCookie: cookie,
      csrf: c1.csrf,
      scopes: ['doorking:read'],
    });
    const code1 = new URL(String(a1.headers.location)).searchParams.get('code') ?? '';
    const badVerifier = await postToken(port, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code: code1,
      redirect_uri: 'https://pkce.example.com/cb',
      code_verifier: crypto.randomBytes(32).toString('base64url'),
      resource: HUB_RESOURCE,
    });
    assert.equal(badVerifier.status, 400);
    assert.equal(badVerifier.json.error, 'invalid_grant');

    // Wrong RFC 8707 resource rejected.
    const p2 = makePkce();
    const c2 = await startConsent(port, {
      clientId,
      redirectUri: 'https://pkce.example.com/cb',
      challenge: p2.challenge,
      scope: 'doorking:read',
      resource: HUB_RESOURCE,
      cookie,
    });
    const a2 = await approveConsent(port, {
      consentId: c2.consentId,
      consentCookie: c2.consentCookie,
      sessionCookie: cookie,
      csrf: c2.csrf,
      scopes: ['doorking:read'],
    });
    const code2 = new URL(String(a2.headers.location)).searchParams.get('code') ?? '';
    const badResource = await postToken(port, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code: code2,
      redirect_uri: 'https://pkce.example.com/cb',
      code_verifier: p2.verifier,
      resource: 'https://evil.example.com/mcp',
    });
    assert.equal(badResource.status, 400);
    assert.equal(badResource.json.error, 'invalid_target');

    // Code replay revokes the issued oauth_grants row and invalidates the dkm_ token.
    const issued = await authorizeAndExchange(port, {
      clientId,
      redirectUri: 'https://pkce.example.com/cb',
      sessionCookie: cookie,
      scope: 'doorking:read',
      relays: [],
    });
    const replay = await postToken(port, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code: issued.code,
      redirect_uri: 'https://pkce.example.com/cb',
      code_verifier: issued.verifier,
      resource: HUB_RESOURCE,
    });
    assert.equal(replay.status, 400);
    assert.equal(replay.json.error, 'invalid_grant');
    const afterReplay = await rawReq(port, 'GET', '/api/gates', {
      headers: { Authorization: `Bearer ${issued.accessToken}` },
    });
    assert.equal(afterReplay.status, 401);
    const grantsAfterReplay = await dk.one<{ n: string }>(
      store,
      "SELECT COUNT(*)::text AS n FROM oauth_grants WHERE client_type = 'mcp'",
    );
    assert.equal(grantsAfterReplay?.n, '0');

    // Refresh rotation issues fresh dkm_ and invalidates old dkr_; /revoke invalidates both dkr_ and dkm_.
    const tok1 = await authorizeAndExchange(port, {
      clientId,
      redirectUri: 'https://pkce.example.com/cb',
      sessionCookie: cookie,
      scope: 'doorking:read',
      relays: [],
    });
    const ref1 = await postToken(port, {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: tok1.refreshToken,
      resource: HUB_RESOURCE,
    });
    assert.equal(ref1.status, 200);
    const newAccess = String(ref1.json.access_token);
    const newRefresh = String(ref1.json.refresh_token);
    assert.ok(newAccess.startsWith(MCP_ACCESS_TOKEN_PREFIX));
    assert.ok(newRefresh.startsWith(MCP_REFRESH_TOKEN_PREFIX));
    assert.notEqual(newRefresh, tok1.refreshToken);
    // Replay inside 30s grace window returns invalid_grant AND keeps new dkm_ alive (W3A1-07).
    const staleInGrace = await postToken(port, {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: tok1.refreshToken,
      resource: HUB_RESOURCE,
    });
    assert.equal(staleInGrace.status, 400);
    assert.equal(staleInGrace.json.error, 'invalid_grant');
    assert.equal(
      (
        await rawReq(port, 'GET', '/api/gates', {
          headers: { Authorization: `Bearer ${newAccess}` },
        })
      ).status,
      200,
      'replay inside 30s grace window must keep grant alive',
    );

    // Forged MAC on dkr_ returns invalid_grant without deleting the grant.
    const forgedParts = newRefresh.split('_');
    const lastPart = forgedParts[forgedParts.length - 1] ?? '';
    forgedParts[forgedParts.length - 1] = `${lastPart[0] === 'a' ? 'b' : 'a'}${lastPart.slice(1)}`;
    const forgedRes = await postToken(port, {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: forgedParts.join('_'),
      resource: HUB_RESOURCE,
    });
    assert.equal(forgedRes.status, 400);
    assert.equal(forgedRes.json.error, 'invalid_grant');
    assert.equal(
      (
        await rawReq(port, 'GET', '/api/gates', {
          headers: { Authorization: `Bearer ${newAccess}` },
        })
      ).status,
      200,
      'forged MAC must not delete grant',
    );

    // Wrong client_id on dkr_ returns invalid_grant without deleting the grant.
    const wrongClientRes = await postToken(port, {
      grant_type: 'refresh_token',
      client_id: 'wrong-client-id',
      refresh_token: tok1.refreshToken,
      resource: HUB_RESOURCE,
    });
    assert.equal(wrongClientRes.status, 400);
    assert.equal(wrongClientRes.json.error, 'invalid_grant');
    assert.equal(
      (
        await rawReq(port, 'GET', '/api/gates', {
          headers: { Authorization: `Bearer ${newAccess}` },
        })
      ).status,
      200,
      'wrong client_id must not delete grant',
    );

    // Backdate newest session >30s: replay returns invalid_grant AND revokes oauth_grants row.
    const grantRow = must(
      await dk.one<{ oauth_grant_id: string }>(
        store,
        'SELECT oauth_grant_id FROM sessions WHERE token_hash = $1',
        [hashOAuthToken(newAccess.slice(MCP_ACCESS_TOKEN_PREFIX.length))],
      ),
    );
    await dk.run(
      store,
      "UPDATE sessions SET created_at = now() - INTERVAL '45 seconds' WHERE oauth_grant_id = $1",
      [grantRow.oauth_grant_id],
    );
    const staleAfterGrace = await postToken(port, {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: tok1.refreshToken,
      resource: HUB_RESOURCE,
    });
    assert.equal(staleAfterGrace.status, 400);
    assert.equal(staleAfterGrace.json.error, 'invalid_grant');
    assert.equal(
      (
        await rawReq(port, 'GET', '/api/gates', {
          headers: { Authorization: `Bearer ${newAccess}` },
        })
      ).status,
      401,
      'replay after 30s grace window must revoke new dkm_',
    );
    assert.equal(
      (
        await postToken(port, {
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: newRefresh,
          resource: HUB_RESOURCE,
        })
      ).status,
      400,
      'replay after 30s grace window must revoke new dkr_',
    );

    // Revoke by dkr_ invalidates both refresh & access.
    const tokRev = await authorizeAndExchange(port, {
      clientId,
      redirectUri: 'https://pkce.example.com/cb',
      sessionCookie: cookie,
      scope: 'doorking:read',
      relays: [],
    });
    assert.equal(
      (await postRevoke(port, { token: tokRev.refreshToken, client_id: clientId })).status,
      200,
    );
    assert.equal(
      (
        await rawReq(port, 'GET', '/api/gates', {
          headers: { Authorization: `Bearer ${tokRev.accessToken}` },
        })
      ).status,
      401,
    );

    // Revoke by dkm_ also invalidates the grant (refresh fails).
    const tok2 = await authorizeAndExchange(port, {
      clientId,
      redirectUri: 'https://pkce.example.com/cb',
      sessionCookie: cookie,
      scope: 'doorking:read',
      relays: [],
    });
    assert.equal(
      (await postRevoke(port, { token: tok2.accessToken, client_id: clientId }, '/oauth/revoke'))
        .status,
      200,
    );
    assert.equal(
      (
        await postToken(port, {
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: tok2.refreshToken,
          resource: HUB_RESOURCE,
        })
      ).status,
      400,
    );
  }, MCP_CFG),
);

// ---------------------------------------------------------------------------
// 5. Alexa vs MCP isolation & account security REAUTH_REQUIRED block
// ---------------------------------------------------------------------------

test(
  'Alexa vs MCP isolation, sweep separation, and dkm_ REAUTH_REQUIRED block on account security routes',
  { timeout: 30000 },
  withServer(async ({ app, store }) => {
    const port = app.port();
    await seedAdminGate(store, 'admin', GATE_A.phoneNumber);
    const cookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;

    const reg = await registerClient(port, {
      client_name: 'Iso MCP',
      redirect_uris: ['https://iso.example.com/cb'],
    });
    const clientId = String(reg.json.client_id);
    const issued = await authorizeAndExchange(port, {
      clientId,
      redirectUri: 'https://iso.example.com/cb',
      sessionCookie: cookie,
      scope: 'doorking:read',
      relays: [],
    });

    // dkm_ cannot access Alexa routes.
    const alexaRes = await rawReq(port, 'GET', '/api/alexa/endpoints', {
      headers: { Authorization: `Bearer ${issued.accessToken}` },
    });
    assert.ok(alexaRes.status === 401 || alexaRes.status === 403, String(alexaRes.status));

    // dkm_/dkr_ cannot be exchanged or revoked via Alexa endpoints.
    const alexaBasic = `Basic ${Buffer.from(`${ALEXA_CLIENT_ID}:${ALEXA_CLIENT_SECRET}`).toString('base64')}`;
    const alexaRef = await rawReq(port, 'POST', '/api/oauth/alexa/token', {
      headers: {
        authorization: alexaBasic,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: issued.refreshToken,
      }).toString(),
    });
    assert.equal(alexaRef.status, 400);
    await rawReq(port, 'POST', '/api/oauth/alexa/revoke', {
      headers: {
        authorization: alexaBasic,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ token: issued.accessToken }).toString(),
    });
    // Still active after Alexa revoke attempt!
    assert.equal(
      (
        await rawReq(port, 'GET', '/api/gates', {
          headers: { Authorization: `Bearer ${issued.accessToken}` },
        })
      ).status,
      200,
    );

    // dks_ native session token cannot verify via /internal/mcp/verify-token or masquerade as dkm_.
    const nativeRaw = await dk.createSession(store, 'admin', { client: 'native' });
    const verifyDks = await rawReq(port, 'POST', '/internal/mcp/verify-token', {
      host: INTERNAL_HOST,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: `dks_${nativeRaw}`,
        origin: HUB_ORIGIN,
        resource: HUB_RESOURCE,
      }),
    });
    assert.equal(verifyDks.status, 200);
    assert.equal(verifyDks.json.active, false);
    const fakeDkm = await rawReq(port, 'GET', '/api/gates', {
      headers: { Authorization: `Bearer ${MCP_ACCESS_TOKEN_PREFIX}${nativeRaw}` },
    });
    assert.equal(fakeDkm.status, 401);

    // Account security routes reject dkm_ with 403 REAUTH_REQUIRED.
    for (const [method, urlPath, body] of [
      ['PUT', '/api/me/password', { currentPassword: PW, newPassword: 'new-long-password-123' }],
      ['POST', '/api/me/passkeys/options', {}],
      ['DELETE', '/api/me', { confirm: true }],
    ] as const) {
      const r = await rawReq(port, method, urlPath, {
        headers: {
          Authorization: `Bearer ${issued.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 403, `${method} ${urlPath} -> ${r.status} ${r.text}`);
      assert.equal(r.json.code, 'REAUTH_REQUIRED');
    }

    // sweepAlexaOAuth does not delete expired MCP rows; sweepMcpOAuth does not delete expired Alexa rows.
    await dk.run(
      store,
      `INSERT INTO oauth_grants (id, client_type, client_id, client_name, username, refresh_token_hash, grant_data, expires_at)
       VALUES
         ('aaaaaaaaaaaaaaaa', 'alexa', 'alexa-c', 'Alexa Test', 'admin', $1, '{}'::jsonb, now() - INTERVAL '1 day'),
         ('bbbbbbbbbbbbbbbb', 'mcp', $3, 'MCP Test', 'admin', $2, '{}'::jsonb, now() - INTERVAL '1 day')`,
      [
        hashOAuthToken(`${ALEXA_ACCESS_TOKEN_PREFIX}old`),
        hashOAuthToken(`${MCP_REFRESH_TOKEN_PREFIX}old`),
        clientId,
      ],
    );
    const alexaSwept = await sweepAlexaOAuth(store);
    assert.equal(alexaSwept.grants, 1);
    assert.ok(
      await dk.one(store, "SELECT 1 FROM oauth_grants WHERE id = 'bbbbbbbbbbbbbbbb'"),
      'sweepAlexaOAuth must leave MCP rows intact',
    );
    await dk.run(
      store,
      `INSERT INTO oauth_grants (id, client_type, client_id, client_name, username, refresh_token_hash, grant_data, expires_at)
       VALUES ('cccccccccccccccc', 'alexa', 'alexa-c', 'Alexa Test', 'admin', $1, '{}'::jsonb, now() - INTERVAL '1 day')`,
      [hashOAuthToken(`${ALEXA_ACCESS_TOKEN_PREFIX}old2`)],
    );
    const mcpSwept = await sweepMcpOAuth(store);
    assert.equal(mcpSwept.grants, 1);
    assert.ok(
      await dk.one(store, "SELECT 1 FROM oauth_grants WHERE id = 'cccccccccccccccc'"),
      'sweepMcpOAuth must leave Alexa rows intact',
    );
  }, MCP_CFG),
);

// ---------------------------------------------------------------------------
// 6. Internal /internal/mcp/verify-token & internal-host dkm_ origin check
// ---------------------------------------------------------------------------

test(
  'POST /internal/mcp/verify-token handles dkm_ & dkg_, and internal-host dkm_ calls enforce X-Doorking-Mcp-Origin',
  { timeout: 30000 },
  withServer(async ({ app, store }) => {
    const port = app.port();
    await seedAdminGate(store, 'admin', GATE_A.phoneNumber);
    const cookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;

    const reg = await registerClient(port, {
      client_name: 'Verify MCP',
      redirect_uris: ['https://verify.example.com/cb'],
    });
    const clientId = String(reg.json.client_id);
    const issued = await authorizeAndExchange(port, {
      clientId,
      redirectUri: 'https://verify.example.com/cb',
      sessionCookie: cookie,
      scope: 'doorking:read',
      relays: [],
    });

    const verifyOk = await rawReq(port, 'POST', '/internal/mcp/verify-token', {
      host: INTERNAL_HOST,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: issued.accessToken,
        origin: HUB_ORIGIN,
        resource: `${HUB_RESOURCE}/`,
      }),
    });
    assert.equal(verifyOk.status, 200, verifyOk.text);
    assert.equal(verifyOk.json.active, true);
    assert.equal(verifyOk.json.tokenType, 'oauth_mcp');
    assert.equal(verifyOk.json.resource, HUB_RESOURCE);
    assert.equal(typeof verifyOk.json.expiresAt, 'number');
    const verifyExtra = verifyOk.json.extra as Record<string, unknown>;
    assert.ok(verifyExtra?.mcpGrant);
    assert.equal(verifyExtra?.isResidentOnly, false, 'staff verify-token isResidentOnly=false');

    // W3A1-10: GET /api/session expiresAt matches /internal/mcp/verify-token within 1s initially and after refresh.
    const assertSessionExpiryMatches = async (accessToken: string, verifyExpiresAt: number) => {
      const sessRes = await rawReq(port, 'GET', '/api/session', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      assert.equal(sessRes.status, 200, sessRes.text);
      const sessExpSec = Math.floor(Date.parse(String(sessRes.json.expiresAt)) / 1000);
      assert.ok(
        Math.abs(sessExpSec - verifyExpiresAt) <= 1,
        `session expiresAt (${sessExpSec}) must match verify-token (${verifyExpiresAt})`,
      );
    };
    await assertSessionExpiryMatches(issued.accessToken, Number(verifyOk.json.expiresAt));
    const refreshed = await postToken(port, {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: issued.refreshToken,
      resource: HUB_RESOURCE,
    });
    assert.equal(refreshed.status, 200, refreshed.text);
    const refreshedAccess = String(refreshed.json.access_token);
    const verifyRefreshed = await rawReq(port, 'POST', '/internal/mcp/verify-token', {
      host: INTERNAL_HOST,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: refreshedAccess, origin: HUB_ORIGIN, resource: HUB_RESOURCE }),
    });
    assert.equal(verifyRefreshed.json.active, true);
    await assertSessionExpiryMatches(refreshedAccess, Number(verifyRefreshed.json.expiresAt));

    // Wrong origin or wrong resource -> { active: false }.
    for (const bad of [
      { token: issued.accessToken, origin: 'https://other.example.com', resource: HUB_RESOURCE },
      { token: issued.accessToken, origin: HUB_ORIGIN, resource: 'https://other.example.com/mcp' },
    ]) {
      const r = await rawReq(port, 'POST', '/internal/mcp/verify-token', {
        host: INTERNAL_HOST,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(bad),
      });
      assert.equal(r.status, 200);
      assert.equal(r.json.active, false);
    }

    // Valid dkg_ API key -> active with ~1800s TTL and apiKey metadata.
    const apiKey = await dk.createApiKey(
      store,
      GATE_A.phoneNumber,
      { name: 'VerifyKey', role: 'admin', scopes: ['gate:read'] },
      'admin',
    );
    const nowSec = Math.floor(Date.now() / 1000);
    const verifyKey = await rawReq(port, 'POST', '/internal/mcp/verify-token', {
      host: INTERNAL_HOST,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: apiKey.key,
        origin: HUB_ORIGIN,
        resource: HUB_RESOURCE,
      }),
    });
    assert.equal(verifyKey.status, 200);
    assert.equal(verifyKey.json.active, true);
    assert.equal(verifyKey.json.tokenType, 'api_key');
    const exp = Number(verifyKey.json.expiresAt);
    assert.ok(exp >= nowSec + 1700 && exp <= nowSec + 1900, `unexpected expiresAt: ${exp}`);
    const keyExtra = verifyKey.json.extra as Record<string, unknown>;
    assert.equal(keyExtra?.isResidentOnly, false, 'api key verify-token isResidentOnly=false');
    assert.equal(
      (keyExtra?.apiKey as Record<string, unknown>)?.phone,
      GATE_A.phoneNumber,
      'api key verify-token includes apiKey.phone',
    );

    // W3A1-05: Non-social password resident (authClass: 'full') gets extra.isResidentOnly: true.
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      residentPortal: { enabled: true, allowSocialLogin: true, buzzEnabled: true, buzzRelays: [0] },
    });
    await dk.createUser(store, {
      username: 'pwres',
      ['pass' + 'word']: PW,
      email: 'pwres@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.confirmEmail(store, 'pwres', 'pwres@example.com');
    const pwSync = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '0101',
      email: 'pwres@example.com',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    if (pwSync.shareInvite) {
      await dk.acceptShareInvite(store, 'pwres', pwSync.shareInvite.id, {
        isSocialResident: false,
        hasStepUp: false,
      });
    }
    const resCookie = `sid=${await dk.createSession(store, 'pwres', { strong: false })}`;
    const resIssued = await authorizeAndExchange(port, {
      clientId,
      redirectUri: 'https://verify.example.com/cb',
      sessionCookie: resCookie,
      scope: 'doorking:portal',
      relays: [`${GATE_A.phoneNumber}:0`],
    });
    const verifyRes = await rawReq(port, 'POST', '/internal/mcp/verify-token', {
      host: INTERNAL_HOST,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: resIssued.accessToken,
        origin: HUB_ORIGIN,
        resource: HUB_RESOURCE,
      }),
    });
    assert.equal(verifyRes.json.active, true);
    assert.equal(
      (verifyRes.json.extra as Record<string, unknown>)?.isResidentOnly,
      true,
      'non-social resident verify-token must set isResidentOnly=true',
    );

    // CRITICAL internal-host dkm_ tool call origin binding checks.
    const internalOk = await rawReq(port, 'GET', '/api/gates', {
      host: INTERNAL_HOST,
      headers: {
        Authorization: `Bearer ${issued.accessToken}`,
        'X-Doorking-Mcp-Origin': HUB_ORIGIN,
      },
    });
    assert.equal(internalOk.status, 200, internalOk.text);

    const internalWrongOrigin = await rawReq(port, 'GET', '/api/gates', {
      host: INTERNAL_HOST,
      headers: {
        Authorization: `Bearer ${issued.accessToken}`,
        'X-Doorking-Mcp-Origin': 'https://evil.example.com',
      },
    });
    assert.equal(internalWrongOrigin.status, 401);

    const internalMissingOrigin = await rawReq(port, 'GET', '/api/gates', {
      host: INTERNAL_HOST,
      headers: { Authorization: `Bearer ${issued.accessToken}` },
    });
    assert.equal(internalMissingOrigin.status, 401);

    const externalSpoof = await rawReq(port, 'GET', '/api/gates', {
      host: INTERNAL_HOST,
      headers: {
        Authorization: `Bearer ${issued.accessToken}`,
        'X-Forwarded-For': '203.0.113.5',
        'X-Doorking-Mcp-Origin': HUB_ORIGIN,
      },
    });
    assert.equal(externalSpoof.status, 401);

    // W3A1-01: Loopback Host: 127.0.0.1:<port> with https://hub.example.com-bound dkm_ token.
    const loopbackHost = `127.0.0.1:${port}`;
    for (const [label, originHdr, expected] of [
      ['valid exact', HUB_ORIGIN, 200],
      ['valid uppercase', 'HTTPS://HUB.EXAMPLE.COM', 200],
      ['wrong allowed origin', `http://localhost:${port}`, 401],
      ['disallowed origin', 'https://evil.example.com', 401],
      ['missing origin header', undefined, 401],
    ] as const) {
      const r = await rawReq(port, 'GET', '/api/gates', {
        host: loopbackHost,
        headers: {
          Authorization: `Bearer ${refreshedAccess}`,
          ...(originHdr !== undefined ? { 'X-Doorking-Mcp-Origin': originHdr } : {}),
        },
      });
      assert.equal(r.status, expected, `loopback ${label}: ${r.status} ${r.text}`);
    }

    // Null oauth_grants.origin must fail closed (401) on both allowed Host and internal header.
    await dk.run(
      store,
      `UPDATE oauth_grants SET origin = NULL
        WHERE id = (SELECT oauth_grant_id FROM sessions WHERE token_hash = $1)`,
      [hashOAuthToken(refreshedAccess.slice(MCP_ACCESS_TOKEN_PREFIX.length))],
    );
    const nullOriginHost = await rawReq(port, 'GET', '/api/gates', {
      host: HUB_HOST,
      headers: { Authorization: `Bearer ${refreshedAccess}` },
    });
    assert.equal(nullOriginHost.status, 401, `null origin host: ${nullOriginHost.text}`);
    const nullOriginInternal = await rawReq(port, 'GET', '/api/gates', {
      host: INTERNAL_HOST,
      headers: {
        Authorization: `Bearer ${refreshedAccess}`,
        'X-Doorking-Mcp-Origin': HUB_ORIGIN,
      },
    });
    assert.equal(
      nullOriginInternal.status,
      401,
      `null origin internal: ${nullOriginInternal.text}`,
    );
  }, MCP_CFG),
);

// ---------------------------------------------------------------------------
// 7. Server-side MCP guardrails (M-24a, PR1-09, A2-07)
// ---------------------------------------------------------------------------

test(
  'Server-side MCP guardrails enforce relay reason/holdMinutes cap, pulse reason, and send expectedDiffHash',
  { timeout: 30000 },
  withServer(async ({ app, store, dks }) => {
    const port = app.port();
    await seedAdminGate(store, 'admin', GATE_A.phoneNumber);
    const cookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;

    const reg = await registerClient(port, {
      client_name: 'Guardrail MCP',
      redirect_uris: ['https://guardrail.example.com/cb'],
    });
    const issued = await authorizeAndExchange(port, {
      clientId: String(reg.json.client_id),
      redirectUri: 'https://guardrail.example.com/cb',
      sessionCookie: cookie,
      scope: 'doorking:read doorking:stage doorking:physical',
      relays: [`${GATE_A.phoneNumber}:0`, `${GATE_A.phoneNumber}:1`],
    });
    const authHeaders = {
      Authorization: `Bearer ${issued.accessToken}`,
      'content-type': 'application/json',
    };
    const G = `/api/gates/${GATE_A.phoneNumber}`;

    // PUT /relays: missing/short reason -> 400 MCP_GUARDRAIL_VIOLATION.
    for (const reason of [undefined, 'ab']) {
      const r = await rawReq(port, 'PUT', `${G}/relays`, {
        headers: authHeaders,
        body: JSON.stringify({ '0': false, ...(reason !== undefined ? { reason } : {}) }),
      });
      assert.equal(r.status, 400, r.text);
      assert.equal(r.json.code, 'MCP_GUARDRAIL_VIOLATION');
    }

    // PUT /relays: holding (true) without holdMinutes, holdMinutes > 15, or with releaseAt -> 400.
    for (const payload of [
      { '0': true, reason: 'Delivery truck' },
      { '0': true, holdMinutes: 16, reason: 'Delivery truck' },
      { '0': true, releaseAt: new Date(Date.now() + 60_000).toISOString(), reason: 'Delivery' },
      { '0': true, '1': false, reason: 'Mixed hold and release' },
    ]) {
      const r = await rawReq(port, 'PUT', `${G}/relays`, {
        headers: authHeaders,
        body: JSON.stringify(payload),
      });
      assert.equal(r.status, 400, JSON.stringify(payload));
      assert.equal(r.json.code, 'MCP_GUARDRAIL_VIOLATION');
    }

    // Pure release (false) with valid reason succeeds without holdMinutes.
    const releaseOk = await rawReq(port, 'PUT', `${G}/relays`, {
      headers: authHeaders,
      body: JSON.stringify({ '0': false, reason: 'Closing gate' }),
    });
    assert.equal(releaseOk.status, 200, releaseOk.text);

    // GET /send returns 64-hex diffHash; POST /send rejects missing (400) and stale (409) expectedDiffHash.
    // Run before pulse so no background relay auto-release check holds the DKS login lock.
    const syn = syntheticGate();
    dks.setResidentFiles({
      'names.bin': syn.names,
      'phone.bin': syn.phone,
      'cards.bin': syn.cards,
    });
    assert.equal(
      (
        await rawReq(port, 'PUT', `${G}/residents/101`, {
          headers: authHeaders,
          body: JSON.stringify({ name: 'Staged One' }),
        })
      ).status,
      200,
    );
    const preview1 = await rawReq(port, 'GET', `${G}/send`, {
      headers: { Authorization: `Bearer ${issued.accessToken}` },
    });
    assert.equal(preview1.status, 200);
    const hash1 = dk.toText(preview1.json.diffHash);
    assert.match(hash1, /^[0-9a-f]{64}$/);

    const missingHash = await rawReq(port, 'POST', `${G}/send`, {
      headers: authHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(missingHash.status, 400);
    assert.equal(missingHash.json.code, 'MCP_GUARDRAIL_VIOLATION');

    // Mutate working copy so hash1 becomes stale.
    assert.equal(
      (
        await rawReq(port, 'PUT', `${G}/residents/101`, {
          headers: authHeaders,
          body: JSON.stringify({ name: 'Staged Two' }),
        })
      ).status,
      200,
    );
    const staleHash = await rawReq(port, 'POST', `${G}/send`, {
      headers: authHeaders,
      body: JSON.stringify({ confirm: true, expectedDiffHash: hash1 }),
    });
    assert.equal(staleHash.status, 409, staleHash.text);
    assert.equal(staleHash.json.code, 'SEND_PREVIEW_CHANGED', staleHash.text);
    dks.setResidentFiles(null);

    // POST /relays/:relay/pulse: short reason rejected; valid reason recorded in history.
    const badPulse = await rawReq(port, 'POST', `${G}/relays/0/pulse`, {
      headers: authHeaders,
      body: JSON.stringify({ reason: 'x' }),
    });
    assert.equal(badPulse.status, 400);
    assert.equal(badPulse.json.code, 'MCP_GUARDRAIL_VIOLATION');

    const goodPulse = await rawReq(port, 'POST', `${G}/relays/0/pulse`, {
      headers: authHeaders,
      body: JSON.stringify({ reason: 'Courier drop-off', pulseSeconds: 2 }),
    });
    assert.equal(goodPulse.status, 200, goodPulse.text);
    const history = await dk.listHistory(store, GATE_A.phoneNumber);
    assert.ok(
      history.some((e) => e.summary.includes('Courier drop-off')),
      'pulse reason must appear in gate history summary',
    );
  }, MCP_CFG),
);

// ---------------------------------------------------------------------------
// 8. Rate limiting across rotated Host ports, external /internal* 404, retired mint-bearer
// ---------------------------------------------------------------------------

test(
  'Rate limiting keys by IP across rotated Host ports, external /internal* always returns 404, service-DNS reaches internal, mint-bearer is 404',
  { timeout: 30000 },
  withServer(async ({ app, store }) => {
    const port = app.port();

    // External /internal and /internal/* return 404 even with disallowed Origin and non-JSON POST body.
    for (const [method, urlPath] of [
      ['GET', '/internal'],
      ['POST', '/internal/mcp/verify-token'],
      ['POST', '/%69nternal/mcp/verify-token'],
      ['GET', '/internal/caddy/ask?domain=hub.example.com'],
      ['GET', '/%69nternal/caddy/ask?domain=hub.example.com'],
      ['GET', '/internal/allowed-hosts'],
    ] as const) {
      const r = await rawReq(port, method, urlPath, {
        host: HUB_HOST,
        headers: {
          'X-Forwarded-For': '198.51.100.10',
          Origin: 'https://evil.example.org',
          ...(method === 'POST' ? { 'content-type': 'text/plain' } : {}),
        },
        ...(method === 'POST' ? { body: 'not-json' } : {}),
      });
      assert.equal(r.status, 404, `${method} ${urlPath} returned ${r.status}`);
    }

    // Configured INTERNAL_HOSTS service-DNS Host reaches internal endpoints cleanly.
    const dnsAllowed = await rawReq(port, 'GET', '/internal/allowed-hosts', {
      host: INTERNAL_DNS_HOST,
    });
    assert.equal(dnsAllowed.status, 200, dnsAllowed.text);
    assert.ok((dnsAllowed.json.hosts as string[]).includes(HUB_HOST));

    // Retired POST /api/session/mint-bearer returns 404.
    await seedAdminGate(store, 'admin', GATE_A.phoneNumber);
    const cookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;
    const retired = await rawReq(port, 'POST', '/api/session/mint-bearer', {
      host: HUB_HOST,
      cookie,
      headers: { origin: HUB_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ clientName: 'OldBot', scopes: ['doorking:read'] }),
    });
    assert.equal(retired.status, 404);

    // Rate limiting keys by IP across distinct allowed Host headers (public host vs loopback Host:port).
    const rotatedHosts = [HUB_HOST, `localhost:${port}`, `127.0.0.1:${port}`];
    let saw429 = false;
    for (let i = 0; i < 22; i++) {
      const r = await registerClient(
        port,
        { redirect_uris: [`https://rl${i}.example.com/cb`] },
        rotatedHosts[i % rotatedHosts.length],
      );
      assert.ok(r.status === 201 || r.status === 429, `unexpected status ${r.status}: ${r.text}`);
      if (r.status === 429) {
        saw429 = true;
        break;
      }
    }
    assert.equal(saw429, true, 'DCR rate limit must key by IP across rotated Host headers');
  }, MCP_CFG),
);

// ---------------------------------------------------------------------------
// 9. Round 1 alignment: consent scopes (W3A1-06), RFC 8252 loopback (W3A1-08), expired dkm_ vs Alexa (W3A1-13)
// ---------------------------------------------------------------------------

test(
  'Consent scopes (W3A1-06), RFC 8252 loopback redirect port (W3A1-08), and findExpiredAlexaSession excludes dkm_ (W3A1-13)',
  { timeout: 30000 },
  withServer(async ({ app, store }) => {
    const port = app.port();
    await seedAdminGate(store, 'admin', GATE_A.phoneNumber);
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      residentPortal: { enabled: true, allowSocialLogin: true, buzzEnabled: true, buzzRelays: [0] },
    });
    const adminCookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;

    // W3A1-08: RFC 8252 loopback redirect port flexibility + strict path/host/https checks + exact /token match.
    const reg = await registerClient(port, {
      client_name: 'RFC8252 MCP',
      redirect_uris: ['http://127.0.0.1:49152/cb', 'https://app.example.com/cb'],
    });
    assert.equal(reg.status, 201, reg.text);
    const clientId = String(reg.json.client_id);

    const pkce = makePkce();
    for (const badUri of [
      'http://127.0.0.1:51234/other',
      'http://localhost:51234/cb',
      'https://app.example.com:8443/cb',
    ]) {
      const badAuth = await rawReq(
        port,
        'GET',
        `/authorize?${new URLSearchParams({
          client_id: clientId,
          redirect_uri: badUri,
          response_type: 'code',
          code_challenge: pkce.challenge,
          code_challenge_method: 'S256',
          scope: 'doorking:read',
        }).toString()}`,
        { cookie: adminCookie },
      );
      assert.equal(badAuth.status, 400, `expected 400 for redirect_uri=${badUri}`);
    }

    const loopbackConsent = await startConsent(port, {
      clientId,
      redirectUri: 'http://127.0.0.1:51234/cb',
      challenge: pkce.challenge,
      scope: 'doorking:read doorking:physical doorking:portal',
      cookie: adminCookie,
    });
    assert.equal(loopbackConsent.status, 200);
    // admin IS offered doorking:portal.
    assert.ok(loopbackConsent.html.includes('value="doorking:portal"'));

    // W3A2-01: doorking:physical without doorking:read is rejected with 400 SCOPE_DEPENDENCY.
    const physOnlyDenied = await approveConsent(port, {
      consentId: loopbackConsent.consentId,
      consentCookie: loopbackConsent.consentCookie,
      sessionCookie: adminCookie,
      csrf: loopbackConsent.csrf,
      scopes: ['doorking:physical'],
      relays: [],
    });
    assert.equal(physOnlyDenied.status, 400, physOnlyDenied.text);
    assert.ok(physOnlyDenied.text.includes('SCOPE_DEPENDENCY'), physOnlyDenied.text);

    // W3A1-06 / W3A2-01: doorking:read + doorking:physical with zero relays (send-only) succeeds!
    const physNoRelay = await approveConsent(port, {
      consentId: loopbackConsent.consentId,
      consentCookie: loopbackConsent.consentCookie,
      sessionCookie: adminCookie,
      csrf: loopbackConsent.csrf,
      scopes: ['doorking:read', 'doorking:physical'],
      relays: [],
    });
    assert.equal(physNoRelay.status, 302, physNoRelay.text);
    const loopbackCode =
      new URL(String(physNoRelay.headers.location)).searchParams.get('code') ?? '';
    assert.ok(loopbackCode);

    // /token requires exact redirect_uri match against the requested URI.
    const wrongRedirTok = await postToken(port, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code: loopbackCode,
      redirect_uri: 'http://127.0.0.1:49152/cb',
      code_verifier: pkce.verifier,
    });
    assert.equal(wrongRedirTok.status, 400);
    assert.equal(wrongRedirTok.json.error, 'invalid_grant');

    // Fresh auth+exchange with exact loopback URI succeeds.
    const exactIssued = await authorizeAndExchange(port, {
      clientId,
      redirectUri: 'http://127.0.0.1:51234/cb',
      sessionCookie: adminCookie,
      scope: 'doorking:read',
      relays: [],
    });

    // W3A1-06: doorking:portal with zero relays + allowActivity: false -> 400; with allowActivity: true -> 302.
    const portalConsent = await startConsent(port, {
      clientId,
      redirectUri: 'http://127.0.0.1:51234/cb',
      challenge: makePkce().challenge,
      scope: 'doorking:portal',
      cookie: adminCookie,
    });
    const portalEmpty = await approveConsent(port, {
      consentId: portalConsent.consentId,
      consentCookie: portalConsent.consentCookie,
      sessionCookie: adminCookie,
      csrf: portalConsent.csrf,
      scopes: ['doorking:portal'],
      relays: [],
      allowActivity: false,
    });
    assert.equal(portalEmpty.status, 400, portalEmpty.text);
    const portalActivityOnly = await approveConsent(port, {
      consentId: portalConsent.consentId,
      consentCookie: portalConsent.consentCookie,
      sessionCookie: adminCookie,
      csrf: portalConsent.csrf,
      scopes: ['doorking:portal'],
      relays: [],
      allowActivity: true,
    });
    assert.equal(portalActivityOnly.status, 302, portalActivityOnly.text);

    // W3A1-06: editor without a unit is NOT offered doorking:portal.
    await dk.createUser(store, {
      username: 'editornounit',
      ['pass' + 'word']: PW,
      email: 'editornounit@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.grantAccess(store, GATE_A.phoneNumber, 'editornounit', 'editor', 'test');
    const editorCookie = `sid=${await dk.createSession(store, 'editornounit', { strong: false })}`;
    const editorConsent = await startConsent(port, {
      clientId,
      redirectUri: 'http://127.0.0.1:51234/cb',
      challenge: makePkce().challenge,
      scope: 'doorking:read doorking:portal',
      cookie: editorCookie,
    });
    assert.equal(editorConsent.status, 200);
    assert.equal(editorConsent.html.includes('value="doorking:portal"'), false);

    // W3A1-06: readonly unit owner on a portal-enabled gate IS offered doorking:portal with permitted relays.
    await dk.createUser(store, {
      username: 'roowner',
      ['pass' + 'word']: PW,
      email: 'roowner@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.confirmEmail(store, 'roowner', 'roowner@example.com');
    await dk.grantAccess(store, GATE_A.phoneNumber, 'roowner', 'readonly', 'test');
    const roSync = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '0101',
      email: 'roowner@example.com',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    if (roSync.shareInvite) {
      await dk.acceptShareInvite(store, 'roowner', roSync.shareInvite.id, {
        isSocialResident: false,
        hasStepUp: false,
      });
    }
    const roCookie = `sid=${await dk.createSession(store, 'roowner', { strong: false })}`;
    const roConsent = await startConsent(port, {
      clientId,
      redirectUri: 'http://127.0.0.1:51234/cb',
      challenge: makePkce().challenge,
      scope: 'doorking:read doorking:portal',
      cookie: roCookie,
    });
    assert.equal(roConsent.status, 200);
    assert.ok(roConsent.html.includes('value="doorking:portal"'));
    assert.ok(roConsent.html.includes(`value="${GATE_A.phoneNumber}:0"`));

    // W3A1-13: Expired dkm_ session is excluded from findExpiredAlexaSession and returns TOKEN_INVALID when re-prefixed as dks_.
    const rawMcp = exactIssued.accessToken.slice(MCP_ACCESS_TOKEN_PREFIX.length);
    await dk.run(
      store,
      "UPDATE sessions SET expires_at = now() - INTERVAL '1 hour' WHERE token_hash = $1",
      [hashOAuthToken(rawMcp)],
    );
    assert.equal(await dk.findExpiredAlexaSession(store, rawMcp), null);
    const rePrefixed = await rawReq(port, 'GET', '/api/alexa/endpoints', {
      headers: { Authorization: `Bearer ${ALEXA_ACCESS_TOKEN_PREFIX}${rawMcp}` },
    });
    assert.equal(rePrefixed.status, 401, rePrefixed.text);
    assert.equal(rePrefixed.json.code, 'TOKEN_INVALID');
  }, MCP_CFG),
);

test(
  'Scope dependencies, consent state preservation, hiddenRelays defaults, and in-place stepUpDone (W3A2-01..06)',
  { timeout: 30000 },
  withServer(async ({ app, store, dks }) => {
    const port = app.port();
    await seedAdminGate(store, 'admin', GATE_A.phoneNumber);
    const reg = await registerClient(port, {
      client_name: 'Consent UX MCP',
      redirect_uris: ['https://ux.example.com/cb'],
    });
    assert.equal(reg.status, 201, reg.text);
    const clientId = String(reg.json.client_id);
    const redirectUri = 'https://ux.example.com/cb';

    const inputTag = (html: string, name: string, value: string): string => {
      const esc = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = new RegExp(`<input[^>]*name="${name}"[^>]*value="${esc}"[^>]*>`).exec(html);
      assert.ok(match, `expected rendered <input name="${name}" value="${value}"> in consent HTML`);
      return match[0];
    };

    // 1. Client requesting ONLY doorking:physical is offered both doorking:read and doorking:physical,
    //    and View gate activity is hidden because doorking:portal is not offered.
    const adminStrongCookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;
    const physConsent = await startConsent(port, {
      clientId,
      redirectUri,
      challenge: makePkce().challenge,
      scope: 'doorking:physical',
      cookie: adminStrongCookie,
    });
    assert.equal(physConsent.status, 200);
    assert.ok(physConsent.html.includes('value="doorking:read"'));
    assert.ok(physConsent.html.includes('value="doorking:physical"'));
    assert.ok(physConsent.html.includes('Requires Read gate data.'));
    assert.equal(physConsent.html.includes('name="allowActivity"'), false);

    // Approving doorking:read + doorking:physical with 0 relays succeeds and allows GET gate, GET send, and POST send.
    const physPkce = makePkce();
    const physSendConsent = await startConsent(port, {
      clientId,
      redirectUri,
      challenge: physPkce.challenge,
      scope: 'doorking:physical',
      resource: HUB_RESOURCE,
      cookie: adminStrongCookie,
    });
    const physApprove = await approveConsent(port, {
      consentId: physSendConsent.consentId,
      consentCookie: physSendConsent.consentCookie,
      sessionCookie: adminStrongCookie,
      csrf: physSendConsent.csrf,
      scopes: ['doorking:read', 'doorking:physical'],
      relays: [],
    });
    assert.equal(physApprove.status, 302, physApprove.text);
    const physCode = new URL(String(physApprove.headers.location)).searchParams.get('code') ?? '';
    const physTok = await postToken(port, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code: physCode,
      redirect_uri: redirectUri,
      code_verifier: physPkce.verifier,
      resource: HUB_RESOURCE,
    });
    assert.equal(physTok.status, 200, physTok.text);
    const authHeaders = {
      Authorization: `Bearer ${String(physTok.json.access_token)}`,
      'content-type': 'application/json',
    };
    const G = `/api/gates/${GATE_A.phoneNumber}`;
    const syn = syntheticGate();
    dks.setResidentFiles({
      'names.bin': syn.names,
      'phone.bin': syn.phone,
      'cards.bin': syn.cards,
    });
    const gateRes = await rawReq(port, 'GET', G, { headers: authHeaders });
    assert.equal(gateRes.status, 200, gateRes.text);
    const sendPreview = await rawReq(port, 'GET', `${G}/send`, { headers: authHeaders });
    assert.equal(sendPreview.status, 200, sendPreview.text);
    const diffHash = dk.toText(sendPreview.json.diffHash);
    assert.match(diffHash, /^[0-9a-f]{64}$/);
    const sendPost = await rawReq(port, 'POST', `${G}/send`, {
      headers: authHeaders,
      body: JSON.stringify({ confirm: true, expectedDiffHash: diffHash }),
    });
    assert.notEqual(
      sendPost.status,
      403,
      `POST /send must not be refused for scope: ${sendPost.text}`,
    );
    assert.equal(sendPost.status, 202, sendPost.text);
    dks.setResidentFiles(null);

    // 2. allowActivity without doorking:portal -> 400 SCOPE_DEPENDENCY.
    //    Also verify W3A2-06 portal description text is rendered.
    const adminWeakCookie = `sid=${await dk.createSession(store, 'admin', { strong: false })}`;
    const allScopeConsent = await startConsent(port, {
      clientId,
      redirectUri,
      challenge: makePkce().challenge,
      scope: 'doorking:read doorking:portal doorking:stage doorking:physical',
      cookie: adminWeakCookie,
    });
    assert.equal(allScopeConsent.status, 200);
    assert.ok(
      allScopeConsent.html.includes(
        'View resident portal status and momentarily open the entrances selected below.',
      ),
    );
    assert.ok(allScopeConsent.html.includes('name="allowActivity"'));

    // Assert rendered consent HTML uses in-place stepUpDone() instead of location.replace for step-up.
    assert.ok(allScopeConsent.html.includes('function stepUpDone()'));
    assert.ok(allScopeConsent.html.includes('id="approve-btn"'));
    const replaceMatches = allScopeConsent.html.match(/location\.replace\(/g) ?? [];
    assert.equal(
      replaceMatches.length,
      1,
      `Only switch-btn should call location.replace, found ${replaceMatches.length}`,
    );

    const activityNoPortal = await approveConsent(port, {
      consentId: allScopeConsent.consentId,
      consentCookie: allScopeConsent.consentCookie,
      sessionCookie: adminWeakCookie,
      csrf: allScopeConsent.csrf,
      scopes: ['doorking:read'],
      relays: [`${GATE_A.phoneNumber}:0`, '9999999:0'],
      allowActivity: true,
    });
    assert.equal(activityNoPortal.status, 400, activityNoPortal.text);
    assert.ok(activityNoPortal.text.includes('SCOPE_DEPENDENCY'), activityNoPortal.text);
    // 400 re-render preserves unticked relay, unticked scope, and allowActivity, and drops ineligible relay.
    assert.match(inputTag(activityNoPortal.text, 'scope', 'doorking:read'), /\bchecked\b/);
    assert.doesNotMatch(inputTag(activityNoPortal.text, 'scope', 'doorking:portal'), /\bchecked\b/);
    assert.match(inputTag(activityNoPortal.text, 'allowActivity', '1'), /\bchecked\b/);
    assert.match(
      inputTag(activityNoPortal.text, 'relay', `${GATE_A.phoneNumber}:0`),
      /\bchecked\b/,
    );
    assert.doesNotMatch(
      inputTag(activityNoPortal.text, 'relay', `${GATE_A.phoneNumber}:1`),
      /\bchecked\b/,
    );
    assert.equal(activityNoPortal.text.includes('9999999:0'), false);

    // 3. 403 STEP_UP_REQUIRED re-render preserves unticked relay, unticked scope, and allowActivity,
    //    and never renders an ineligible submitted relay.
    const stepUpDenied = await approveConsent(port, {
      consentId: allScopeConsent.consentId,
      consentCookie: allScopeConsent.consentCookie,
      sessionCookie: adminWeakCookie,
      csrf: allScopeConsent.csrf,
      scopes: ['doorking:read', 'doorking:stage'],
      relays: [`${GATE_A.phoneNumber}:1`, '9999999:0'],
      allowActivity: false,
    });
    assert.equal(stepUpDenied.status, 403, stepUpDenied.text);
    assert.ok(stepUpDenied.text.includes('STEP_UP_REQUIRED'), stepUpDenied.text);
    assert.match(inputTag(stepUpDenied.text, 'scope', 'doorking:stage'), /\bchecked\b/);
    assert.doesNotMatch(inputTag(stepUpDenied.text, 'scope', 'doorking:physical'), /\bchecked\b/);
    assert.doesNotMatch(inputTag(stepUpDenied.text, 'allowActivity', '1'), /\bchecked\b/);
    assert.doesNotMatch(
      inputTag(stepUpDenied.text, 'relay', `${GATE_A.phoneNumber}:0`),
      /\bchecked\b/,
    );
    assert.match(inputTag(stepUpDenied.text, 'relay', `${GATE_A.phoneNumber}:1`), /\bchecked\b/);
    assert.equal(stepUpDenied.text.includes('9999999:0'), false);

    // 4. hiddenRelays: user with relay 0 visible and relay 1 hidden sees only relay 0 pre-checked,
    //    and explicitly ticking relay 1 on POST /oauth/approve grants it (while ineligible relay is dropped).
    await dk.updateUserSettings(store, 'admin', {
      hiddenRelays: { [GATE_A.phoneNumber]: [1] },
    });
    const hiddenPkce = makePkce();
    const hiddenConsent = await startConsent(port, {
      clientId,
      redirectUri,
      challenge: hiddenPkce.challenge,
      scope: 'doorking:read',
      resource: HUB_RESOURCE,
      cookie: adminStrongCookie,
    });
    assert.equal(hiddenConsent.status, 200);
    assert.match(inputTag(hiddenConsent.html, 'relay', `${GATE_A.phoneNumber}:0`), /\bchecked\b/);
    assert.doesNotMatch(
      inputTag(hiddenConsent.html, 'relay', `${GATE_A.phoneNumber}:1`),
      /\bchecked\b/,
    );

    const grantHidden = await approveConsent(port, {
      consentId: hiddenConsent.consentId,
      consentCookie: hiddenConsent.consentCookie,
      sessionCookie: adminStrongCookie,
      csrf: hiddenConsent.csrf,
      scopes: ['doorking:read'],
      relays: [`${GATE_A.phoneNumber}:1`, '9999999:0'],
    });
    assert.equal(grantHidden.status, 302, grantHidden.text);
    const hiddenCode = new URL(String(grantHidden.headers.location)).searchParams.get('code') ?? '';
    const hiddenTok = await postToken(port, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code: hiddenCode,
      redirect_uri: redirectUri,
      code_verifier: hiddenPkce.verifier,
      resource: HUB_RESOURCE,
    });
    assert.equal(hiddenTok.status, 200, hiddenTok.text);
    const rawHidden = String(hiddenTok.json.access_token).slice(MCP_ACCESS_TOKEN_PREFIX.length);
    const hiddenSess = await dk.findSession(store, rawHidden, 60_000);
    assert.deepEqual(hiddenSess?.mcpGrant?.relays, { [GATE_A.phoneNumber]: [1] });

    // 5. W3A3-02: weak session submitting physical without read renders both SCOPE_DEPENDENCY
    //    and step-up-box, and stepUpDone() narrows banner removal to _REQUIRED codes only.
    const weakDepDenied = await approveConsent(port, {
      consentId: allScopeConsent.consentId,
      consentCookie: allScopeConsent.consentCookie,
      sessionCookie: adminWeakCookie,
      csrf: allScopeConsent.csrf,
      scopes: ['doorking:physical'],
    });
    assert.equal(weakDepDenied.status, 400, weakDepDenied.text);
    assert.ok(weakDepDenied.text.includes('data-code="SCOPE_DEPENDENCY"'), weakDepDenied.text);
    assert.ok(weakDepDenied.text.includes('id="step-up-box"'), weakDepDenied.text);
    assert.ok(
      weakDepDenied.text.includes('.err[data-code$="_REQUIRED"]'),
      'stepUpDone() must only remove step-up _REQUIRED banners, preserving SCOPE_DEPENDENCY',
    );

    // 6. W3A3-01: clearUserMfa clears strong_at on pending oauth_auth_codes before exchange.
    const mfaPkce = makePkce();
    const mfaConsent = await startConsent(port, {
      clientId,
      redirectUri,
      challenge: mfaPkce.challenge,
      scope: 'doorking:read doorking:stage',
      resource: HUB_RESOURCE,
      cookie: adminStrongCookie,
    });
    assert.equal(mfaConsent.status, 200);
    const mfaApprove = await approveConsent(port, {
      consentId: mfaConsent.consentId,
      consentCookie: mfaConsent.consentCookie,
      sessionCookie: adminStrongCookie,
      csrf: mfaConsent.csrf,
      scopes: ['doorking:read', 'doorking:stage'],
    });
    assert.equal(mfaApprove.status, 302, mfaApprove.text);
    const mfaCode = new URL(String(mfaApprove.headers.location)).searchParams.get('code') ?? '';
    await dk.clearUserMfa(store, 'admin');
    const mfaTok = await postToken(port, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code: mfaCode,
      redirect_uri: redirectUri,
      code_verifier: mfaPkce.verifier,
      resource: HUB_RESOURCE,
    });
    assert.equal(mfaTok.status, 200, mfaTok.text);
    const rawMfa = String(mfaTok.json.access_token).slice(MCP_ACCESS_TOKEN_PREFIX.length);
    const mfaSess = await dk.findSession(store, rawMfa, 60_000);
    assert.equal(
      mfaSess?.strongAt,
      null,
      'exchanged session must not retain strong_at after MFA clear',
    );
    const mfaGrantRow = await dk.one<{ strong_at: Date | null }>(
      store,
      'SELECT g.strong_at FROM sessions s JOIN oauth_grants g ON g.id = s.oauth_grant_id WHERE s.token_hash = $1',
      [hashOAuthToken(rawMfa)],
    );
    assert.equal(
      mfaGrantRow?.strong_at,
      null,
      'oauth_grants.strong_at must be null after MFA clear',
    );
  }, MCP_CFG),
);

// ---------------------------------------------------------------------------
// 11. RFC 8628 Device Authorization Grant: metadata, DCR, happy path, error matrix, browser guards
// ---------------------------------------------------------------------------

async function postDeviceAuth(
  port: number,
  fields: Record<string, string>,
  opts: { host?: string; headers?: Record<string, string>; cookie?: string } = {},
): Promise<RawResp> {
  return rawReq(port, 'POST', '/oauth/device_authorization', {
    host: opts.host ?? HUB_HOST,
    cookie: opts.cookie,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(opts.headers ?? {}),
    },
    body: new URLSearchParams(fields).toString(),
  });
}

async function addVerifiedDomain(
  app: { modules: { auth: { reloadDomains: () => Promise<void> } } },
  store: dk.Store,
  phone: string,
  domain: string,
): Promise<void> {
  await dk.run(
    store,
    `INSERT INTO gate_domains (phone, domain, status, verify_token, verified_at, created_at, updated_at)
     VALUES ($1, $2, 'verified', 'tok-device-test', now(), now(), now())`,
    [phone, domain],
  );
  await app.modules.auth.reloadDomains();
}

async function startDeviceConsent(
  port: number,
  userCode: string,
  sessionCookie: string,
  host = HUB_HOST,
): Promise<{
  consentId: string;
  consentCookie: string;
  html: string;
  csrf: string;
  status: number;
}> {
  const origin = `https://${host}`;
  const getPage = await rawReq(
    port,
    'GET',
    `/oauth/device?user_code=${encodeURIComponent(userCode)}`,
    { host },
  );
  assert.equal(getPage.status, 200, getPage.text);
  const consentCookie = cookiePair(getPage.cookies, 'dk_mcp_consent');
  assert.ok(consentCookie, 'expected dk_mcp_consent cookie from GET /oauth/device');
  const deviceCsrf = extractInputValue(getPage.text, 'csrf');
  assert.ok(deviceCsrf, 'expected csrf on GET /oauth/device');

  const postRes = await rawReq(port, 'POST', '/oauth/device', {
    host,
    cookie: consentCookie,
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ user_code: userCode, csrf: deviceCsrf }).toString(),
  });
  assert.equal(postRes.status, 302, postRes.text);
  const location = String(postRes.headers.location ?? '');
  const consentId = location.split('/').pop() ?? '';
  const consentPage = await rawReq(port, 'GET', location, {
    host,
    cookie: `${sessionCookie}; ${consentCookie}`,
  });
  return {
    consentId,
    consentCookie,
    html: consentPage.text,
    csrf: extractInputValue(consentPage.text, 'csrf'),
    status: consentPage.status,
  };
}

test(
  'RFC 8414 metadata, hybrid/device-only DCR, CORS/OPTIONS, and device_authorization validation',
  { timeout: 30000 },
  withServer(async ({ app }) => {
    const port = app.port();

    // RFC 8414 metadata advertises device_authorization_endpoint and device_code grant type.
    const meta = await rawReq(port, 'GET', '/.well-known/oauth-authorization-server');
    assert.equal(meta.status, 200, meta.text);
    assert.equal(
      meta.json.device_authorization_endpoint,
      `${HUB_ORIGIN}/oauth/device_authorization`,
    );
    assert.ok(Array.isArray(meta.json.grant_types_supported));
    assert.deepEqual(meta.json.grant_types_supported, [
      'authorization_code',
      'refresh_token',
      MCP_DEVICE_GRANT_TYPE,
    ]);

    // Hybrid client (authorization_code + device_code; refresh_token normalized).
    const hybrid = await registerClient(port, {
      client_name: 'Hybrid MCP',
      redirect_uris: ['https://hybrid.example.com/cb'],
      grant_types: ['authorization_code', MCP_DEVICE_GRANT_TYPE],
    });
    assert.equal(hybrid.status, 201, hybrid.text);
    assert.deepEqual(hybrid.json.response_types, ['code']);
    assert.ok((hybrid.json.grant_types as string[]).includes('refresh_token'));
    assert.ok((hybrid.json.grant_types as string[]).includes(MCP_DEVICE_GRANT_TYPE));
    assert.ok((hybrid.json.grant_types as string[]).includes('authorization_code'));

    // Device-only client (omitted redirect_uris/response_types).
    const devOnly = await registerClient(port, {
      client_name: 'Device CLI',
      grant_types: [MCP_DEVICE_GRANT_TYPE],
    });
    assert.equal(devOnly.status, 201, devOnly.text);
    assert.deepEqual(devOnly.json.redirect_uris, []);
    assert.deepEqual(devOnly.json.response_types, []);
    assert.deepEqual(devOnly.json.grant_types, [MCP_DEVICE_GRANT_TYPE, 'refresh_token']);
    const devClientId = String(devOnly.json.client_id);

    // Device-only client with explicit empty arrays succeeds.
    const devEmpty = await registerClient(port, {
      client_name: 'Device Empty Arrays',
      grant_types: [MCP_DEVICE_GRANT_TYPE, 'refresh_token'],
      redirect_uris: [],
      response_types: [],
    });
    assert.equal(devEmpty.status, 201, devEmpty.text);
    assert.deepEqual(devEmpty.json.redirect_uris, []);
    assert.deepEqual(devEmpty.json.response_types, []);

    // Device-only client with non-empty redirect_uris or response_types is rejected.
    const devWithRedirect = await registerClient(port, {
      client_name: 'Bad Device',
      grant_types: [MCP_DEVICE_GRANT_TYPE],
      redirect_uris: ['https://bad.example.com/cb'],
    });
    assert.equal(devWithRedirect.status, 400, devWithRedirect.text);
    const devWithResp = await registerClient(port, {
      client_name: 'Bad Device Resp',
      grant_types: [MCP_DEVICE_GRANT_TYPE],
      response_types: ['code'],
    });
    assert.equal(devWithResp.status, 400, devWithResp.text);

    // Device-only client cannot use /authorize.
    const devAuthorize = await rawReq(
      port,
      'GET',
      `/authorize?${new URLSearchParams({
        client_id: devClientId,
        redirect_uri: 'https://bad.example.com/cb',
        response_type: 'code',
        code_challenge: makePkce().challenge,
        code_challenge_method: 'S256',
        scope: 'doorking:read',
      }).toString()}`,
    );
    assert.equal(devAuthorize.status, 400, devAuthorize.text);

    // Auth-code-only client cannot call /oauth/device_authorization.
    const acOnly = await registerClient(port, {
      client_name: 'Auth Code Only',
      redirect_uris: ['https://ac.example.com/cb'],
    });
    assert.equal(acOnly.status, 201, acOnly.text);
    const unauthDev = await postDeviceAuth(port, {
      client_id: String(acOnly.json.client_id),
      scope: 'doorking:read',
    });
    assert.equal(unauthDev.status, 400, unauthDev.text);
    assert.equal(unauthDev.json.error, 'unauthorized_client');

    // CORS preflight OPTIONS on /oauth/device_authorization.
    const optRes = await rawReq(port, 'OPTIONS', '/oauth/device_authorization', {
      headers: {
        origin: 'https://cli.example.com',
        'access-control-request-method': 'POST',
      },
    });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers['access-control-allow-origin'], '*');

    // Native POST with no Origin or cookie succeeds with CORS header.
    const nativeDev = await postDeviceAuth(port, {
      client_id: devClientId,
      scope: 'doorking:read doorking:portal',
      resource: HUB_RESOURCE,
    });
    assert.equal(nativeDev.status, 200, nativeDev.text);
    assert.equal(nativeDev.headers['access-control-allow-origin'], '*');
    assert.match(String(nativeDev.json.device_code), /^[0-9a-f]{64}$/);
    assert.match(
      String(nativeDev.json.user_code),
      /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/,
    );
    assert.equal(nativeDev.json.verification_uri, `${HUB_ORIGIN}/oauth/device`);
    assert.equal(
      nativeDev.json.verification_uri_complete,
      `${HUB_ORIGIN}/oauth/device?user_code=${encodeURIComponent(String(nativeDev.json.user_code))}`,
    );
    assert.equal(nativeDev.json.expires_in, 600);
    assert.equal(nativeDev.json.interval, 5);

    // Validation errors.
    assert.equal((await postDeviceAuth(port, {})).json.error, 'invalid_request');
    assert.equal(
      (await postDeviceAuth(port, { client_id: 'dkc_missing' })).json.error,
      'invalid_client',
    );
    assert.equal(
      (await postDeviceAuth(port, { client_id: devClientId, scope: 'doorking:unknown' })).json
        .error,
      'invalid_scope',
    );
    assert.equal(
      (await postDeviceAuth(port, { client_id: devClientId, resource: 'https://evil.example/mcp' }))
        .json.error,
      'invalid_target',
    );
    // Trailing '#' fragment must be rejected (new URL('x#').hash is empty!).
    assert.equal(
      (await postDeviceAuth(port, { client_id: devClientId, resource: `${HUB_RESOURCE}#` })).json
        .error,
      'invalid_target',
    );
  }, MCP_CFG),
);

test(
  'RFC 8628 happy path, anti-phishing warnings, doorking:stage copy, step-up, AI clients & revoke',
  { timeout: 30000 },
  withServer(async ({ app, store }) => {
    const port = app.port();
    await seedAdminGate(store, 'admin', GATE_A.phoneNumber);
    const weakCookie = `sid=${await dk.createSession(store, 'admin', { strong: false })}`;

    const reg = await registerClient(port, {
      client_name: 'SSH CLI <Unverified>',
      grant_types: [MCP_DEVICE_GRANT_TYPE],
    });
    assert.equal(reg.status, 201, reg.text);
    const clientId = String(reg.json.client_id);

    const dev = await postDeviceAuth(port, {
      client_id: clientId,
      scope: 'doorking:read doorking:stage',
      resource: HUB_RESOURCE,
    });
    assert.equal(dev.status, 200, dev.text);
    const deviceCode = String(dev.json.device_code);
    const userCode = String(dev.json.user_code);

    // Poll before approval -> authorization_pending and persists last_poll_at.
    const pendingPoll = await postToken(port, {
      grant_type: MCP_DEVICE_GRANT_TYPE,
      client_id: clientId,
      device_code: deviceCode,
    });
    assert.equal(pendingPoll.status, 400, pendingPoll.text);
    assert.equal(pendingPoll.json.error, 'authorization_pending');
    const pollRow = await dk.one<{ last_poll_at: Date | null }>(
      store,
      'SELECT last_poll_at FROM oauth_device_codes WHERE device_code_hash = $1',
      [hashOAuthToken(deviceCode)],
    );
    assert.ok(pollRow?.last_poll_at, 'authorization_pending must persist last_poll_at');

    // Fresh browser GET /oauth/device?user_code=... with no cookie succeeds, sets cookie, never auto-submits, never creates consent.
    const rawNoHyphen = userCode.replace('-', '').toLowerCase();
    const getPage = await rawReq(port, 'GET', `/oauth/device?user_code=${rawNoHyphen}`);
    assert.equal(getPage.status, 200, getPage.text);
    const consentCookie = cookiePair(getPage.cookies, 'dk_mcp_consent');
    assert.ok(consentCookie, 'GET /oauth/device must issue dk_mcp_consent cookie');
    assert.match(getPage.text, /matches what your device displays/i);
    assert.match(getPage.text, /unverified/i);
    assert.ok(getPage.text.includes(`value="${userCode}"`), 'user_code should be pre-filled');
    assert.equal(getPage.text.includes('submit()'), false, 'must never auto-submit on GET');
    assert.equal(getPage.text.includes('<script'), false, 'no auto-submit script on GET');
    const consentsAfterGet = await dk.one<{ c: string }>(
      store,
      'SELECT count(*)::text AS c FROM oauth_consents WHERE device_code_hash = $1',
      [hashOAuthToken(deviceCode)],
    );
    assert.equal(Number(consentsAfterGet?.c ?? 0), 0, 'GET /oauth/device must not create consent');

    // Malicious query string is sanitized out of prefill.
    const xssPage = await rawReq(
      port,
      'GET',
      `/oauth/device?user_code=${encodeURIComponent('<script>alert(1)</script>')}`,
    );
    assert.equal(xssPage.status, 200);
    assert.equal(xssPage.text.includes('<script>alert(1)</script>'), false);

    // Submit POST /oauth/device -> 302 to /oauth/consent/:id.
    const deviceCsrf = extractInputValue(getPage.text, 'csrf');
    const verifyRes = await rawReq(port, 'POST', '/oauth/device', {
      cookie: consentCookie,
      headers: { origin: HUB_ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ user_code: userCode, csrf: deviceCsrf }).toString(),
    });
    assert.equal(verifyRes.status, 302, verifyRes.text);
    const consentLocation = String(verifyRes.headers.location ?? '');
    const consentId = consentLocation.split('/').pop() ?? '';

    // Signed-out sign-in page shows device warning & unverified client name badge (escaped).
    const signInPage = await rawReq(port, 'GET', `${consentLocation}?s=1`, {
      cookie: consentCookie,
    });
    assert.equal(signInPage.status, 200, signInPage.text);
    assert.match(signInPage.text, /Unverified client name/);
    assert.match(signInPage.text, /SSH CLI &lt;Unverified&gt;/);
    assert.equal(signInPage.text.includes('Redirecting to'), false);

    // Signed-in consent page shows device warning, unverified client badge, and updated doorking:stage copy.
    const consentPage = await rawReq(port, 'GET', consentLocation, {
      cookie: `${weakCookie}; ${consentCookie}`,
    });
    assert.equal(consentPage.status, 200, consentPage.text);
    assert.match(consentPage.text, /Unverified client name/);
    assert.match(consentPage.text, /PUT \/prefs/);
    assert.match(consentPage.text, /not undone by working-copy discard/i);
    assert.match(consentPage.text, /Tracker switches/i);
    const csrf = extractInputValue(consentPage.text, 'csrf');

    // Step-up enforced before approving doorking:stage.
    const stepUpDenied = await approveConsent(port, {
      consentId,
      consentCookie,
      sessionCookie: weakCookie,
      csrf,
      scopes: ['doorking:read', 'doorking:stage'],
    });
    assert.equal(stepUpDenied.status, 403, stepUpDenied.text);
    assert.match(stepUpDenied.text, /STEP_UP_REQUIRED/);
    assert.match(stepUpDenied.text, /id="step-up-box"/);
    assert.match(stepUpDenied.text, /Confirm it&#39;s you|Confirm it's you/);

    // Complete password step-up, then approve same surviving consent.
    const suRes = await rawReq(port, 'POST', '/api/me/step-up', {
      cookie: weakCookie,
      headers: { origin: HUB_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ ['pass' + 'word']: PW }),
    });
    assert.equal(suRes.status, 200, suRes.text);
    const approvedHtml = await approveConsent(port, {
      consentId,
      consentCookie,
      sessionCookie: weakCookie,
      csrf,
      scopes: ['doorking:read', 'doorking:stage'],
    });
    assert.equal(approvedHtml.status, 200, approvedHtml.text);
    assert.match(approvedHtml.text, /Device Authorized/);
    assert.match(approvedHtml.text, /unverified client name/i);

    // Re-submitting the consumed consent fails.
    const secondApprove = await approveConsent(port, {
      consentId,
      consentCookie,
      sessionCookie: weakCookie,
      csrf,
      scopes: ['doorking:read', 'doorking:stage'],
    });
    assert.equal(secondApprove.status, 400, secondApprove.text);

    // Poll returns dkm_ + dkr_.
    const tokenRes = await postToken(port, {
      grant_type: MCP_DEVICE_GRANT_TYPE,
      client_id: clientId,
      device_code: deviceCode,
      resource: HUB_RESOURCE,
    });
    assert.equal(tokenRes.status, 200, tokenRes.text);
    const accessToken = String(tokenRes.json.access_token);
    const refreshToken = String(tokenRes.json.refresh_token);
    assert.ok(accessToken.startsWith(MCP_ACCESS_TOKEN_PREFIX));
    assert.ok(refreshToken.startsWith(MCP_REFRESH_TOKEN_PREFIX));
    assert.equal(tokenRes.json.token_type, 'Bearer');
    assert.equal(tokenRes.json.expires_in, 3600);

    // Works on /api/session and /api/gates.
    const sessRes = await rawReq(port, 'GET', '/api/session', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    assert.equal(sessRes.status, 200, sessRes.text);
    assert.equal(sessRes.json.loggedIn, true);
    assert.ok(sessRes.json.mcpGrant, 'expected mcpGrant on /api/session');

    const gatesRes = await rawReq(port, 'GET', '/api/gates', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    assert.equal(gatesRes.status, 200, gatesRes.text);

    // Appears in GET /api/me/ai-clients and revokes cleanly.
    const aiList = await rawReq(port, 'GET', '/api/me/ai-clients', { cookie: weakCookie });
    assert.equal(aiList.status, 200, aiList.text);
    const clients = (aiList.json.clients ?? []) as Array<{ id: string; clientName: string }>;
    const found = clients.find((c) => c.clientName === 'SSH CLI <Unverified>');
    assert.ok(found, 'device grant should appear in GET /api/me/ai-clients');

    const revokeAi = await rawReq(port, 'DELETE', `/api/me/ai-clients/${found.id}`, {
      cookie: weakCookie,
      headers: { origin: HUB_ORIGIN },
    });
    assert.equal(revokeAi.status, 200, revokeAi.text);
    assert.equal(
      (
        await rawReq(port, 'GET', '/api/gates', {
          headers: { Authorization: `Bearer ${accessToken}` },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await rawReq(port, 'GET', '/api/session', {
          headers: { Authorization: `Bearer ${accessToken}` },
        })
      ).json.loggedIn,
      false,
    );
  }, MCP_CFG),
);

test(
  'RFC 8628 error matrix: slow_down tolerance, access_denied, expired_token, invalid_target, invalid_grant, replay revocation & sweep retention',
  { timeout: 30000 },
  withServer(async ({ app, store }) => {
    const port = app.port();
    await seedAdminGate(store, 'admin', GATE_A.phoneNumber);
    await seedAdminGate(store, 'admin', GATE_B.phoneNumber);
    const otherHost = 'other.example.com';
    await addVerifiedDomain(app, store, GATE_B.phoneNumber, otherHost);
    const strongCookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;

    const reg = await registerClient(port, {
      client_name: 'Matrix CLI',
      grant_types: [MCP_DEVICE_GRANT_TYPE],
    });
    const clientId = String(reg.json.client_id);

    // 1. slow_down with 500ms tolerance + interval bump persistence.
    const slowDev = await postDeviceAuth(port, { client_id: clientId, scope: 'doorking:read' });
    const slowCode = String(slowDev.json.device_code);
    const slowHash = hashOAuthToken(slowCode);
    assert.equal(
      (
        await postToken(port, {
          grant_type: MCP_DEVICE_GRANT_TYPE,
          client_id: clientId,
          device_code: slowCode,
        })
      ).json.error,
      'authorization_pending',
    );
    // 4600ms ago is within the 500ms tolerance of a 5000ms interval.
    await dk.run(
      store,
      "UPDATE oauth_device_codes SET last_poll_at = now() - INTERVAL '4600 milliseconds' WHERE device_code_hash = $1",
      [slowHash],
    );
    assert.equal(
      (
        await postToken(port, {
          grant_type: MCP_DEVICE_GRANT_TYPE,
          client_id: clientId,
          device_code: slowCode,
        })
      ).json.error,
      'authorization_pending',
    );
    // Immediate retry triggers slow_down and bumps interval_seconds from 5 to 10.
    assert.equal(
      (
        await postToken(port, {
          grant_type: MCP_DEVICE_GRANT_TYPE,
          client_id: clientId,
          device_code: slowCode,
        })
      ).json.error,
      'slow_down',
    );
    const bumped = await dk.one<{ interval_seconds: number }>(
      store,
      'SELECT interval_seconds FROM oauth_device_codes WHERE device_code_hash = $1',
      [slowHash],
    );
    assert.equal(bumped?.interval_seconds, 10);

    // 2. invalid_target (wrong resource or '#' fragment).
    assert.equal(
      (
        await postToken(port, {
          grant_type: MCP_DEVICE_GRANT_TYPE,
          client_id: clientId,
          device_code: slowCode,
          resource: 'https://wrong.example.com/mcp',
        })
      ).json.error,
      'invalid_target',
    );
    assert.equal(
      (
        await postToken(port, {
          grant_type: MCP_DEVICE_GRANT_TYPE,
          client_id: clientId,
          device_code: slowCode,
          resource: `${HUB_RESOURCE}#`,
        })
      ).json.error,
      'invalid_target',
    );

    // 3. invalid_grant on wrong client_id or wrong request origin (even without resource).
    assert.equal(
      (
        await postToken(port, {
          grant_type: MCP_DEVICE_GRANT_TYPE,
          client_id: 'dkc_wrong_client',
          device_code: slowCode,
        })
      ).json.error,
      'invalid_grant',
    );
    const wrongOriginPoll = await rawReq(port, 'POST', '/token', {
      host: otherHost,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: MCP_DEVICE_GRANT_TYPE,
        client_id: clientId,
        device_code: slowCode,
      }).toString(),
    });
    assert.equal(wrongOriginPoll.status, 400);
    assert.equal(wrongOriginPoll.json.error, 'invalid_grant');

    // 4. access_denied.
    const denyConsent = await startDeviceConsent(
      port,
      String(slowDev.json.user_code),
      strongCookie,
    );
    const denyRes = await approveConsent(port, {
      consentId: denyConsent.consentId,
      consentCookie: denyConsent.consentCookie,
      sessionCookie: strongCookie,
      csrf: denyConsent.csrf,
      decision: 'deny',
    });
    assert.equal(denyRes.status, 200, denyRes.text);
    assert.match(denyRes.text, /Authorization Denied/);
    assert.equal(
      (
        await postToken(port, {
          grant_type: MCP_DEVICE_GRANT_TYPE,
          client_id: clientId,
          device_code: slowCode,
        })
      ).json.error,
      'access_denied',
    );

    // 5. expired_token within 10-min retention + sweepMcpOAuth retention & active-client preservation.
    const expDev = await postDeviceAuth(port, { client_id: clientId, scope: 'doorking:read' });
    const expCode = String(expDev.json.device_code);
    const expHash = hashOAuthToken(expCode);
    await dk.run(
      store,
      "UPDATE oauth_device_codes SET expires_at = now() - INTERVAL '2 minutes' WHERE device_code_hash = $1",
      [expHash],
    );
    await dk.run(
      store,
      "UPDATE oauth_clients SET created_at = now() - INTERVAL '120 days', last_used_at = now() - INTERVAL '120 days' WHERE client_id = $1",
      [clientId],
    );
    assert.equal(
      (
        await postToken(port, {
          grant_type: MCP_DEVICE_GRANT_TYPE,
          client_id: clientId,
          device_code: expCode,
          resource: 'https://wrong.example.com/mcp',
        })
      ).json.error,
      'invalid_target',
      'resource check must precede expiry check on device polling',
    );
    assert.equal(
      (
        await postToken(port, {
          grant_type: MCP_DEVICE_GRANT_TYPE,
          client_id: clientId,
          device_code: expCode,
        })
      ).json.error,
      'expired_token',
    );
    const sweptRetained = await sweepMcpOAuth(store);
    assert.equal(sweptRetained.deviceCodes, 0, 'expired device code must stay 10m post-expiry');
    assert.equal(
      sweptRetained.clients,
      0,
      'stale client referenced by retained device code must be spared',
    );

    await dk.run(
      store,
      "UPDATE oauth_device_codes SET expires_at = now() - INTERVAL '11 minutes' WHERE device_code_hash = $1",
      [expHash],
    );
    const sweptGone = await sweepMcpOAuth(store);
    assert.ok(sweptGone.deviceCodes >= 1, 'device code >10m past expiry must be swept');

    // 6. Consumed-code replay revokes linked oauth_grants row.
    const replayDev = await postDeviceAuth(port, { client_id: clientId, scope: 'doorking:read' });
    const replayCode = String(replayDev.json.device_code);
    const replayConsent = await startDeviceConsent(
      port,
      String(replayDev.json.user_code),
      strongCookie,
    );
    assert.equal(
      (
        await approveConsent(port, {
          consentId: replayConsent.consentId,
          consentCookie: replayConsent.consentCookie,
          sessionCookie: strongCookie,
          csrf: replayConsent.csrf,
          scopes: ['doorking:read'],
        })
      ).status,
      200,
    );
    const firstTok = await postToken(port, {
      grant_type: MCP_DEVICE_GRANT_TYPE,
      client_id: clientId,
      device_code: replayCode,
    });
    assert.equal(firstTok.status, 200, firstTok.text);
    const replayTok = await postToken(port, {
      grant_type: MCP_DEVICE_GRANT_TYPE,
      client_id: clientId,
      device_code: replayCode,
    });
    assert.equal(replayTok.status, 400);
    assert.equal(replayTok.json.error, 'invalid_grant');
    assert.equal(
      (
        await rawReq(port, 'GET', '/api/gates', {
          headers: { Authorization: `Bearer ${String(firstTok.json.access_token)}` },
        })
      ).status,
      401,
      'replayed consumed device_code must revoke linked grant',
    );
  }, MCP_CFG),
);

test(
  'RFC 8628 browser security guards: exact Origin, Authorization block, cookie/CSRF/session binding & limiter separation',
  { timeout: 30000 },
  withServer(async ({ app, store }) => {
    const port = app.port();
    await seedAdminGate(store, 'admin', GATE_A.phoneNumber);
    await seedAdminGate(store, 'admin', GATE_B.phoneNumber);
    const otherHost = 'foreign.example.com';
    await addVerifiedDomain(app, store, GATE_B.phoneNumber, otherHost);
    const adminCookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;
    const otherUser = 'otheruser';
    await dk.createUser(store, {
      username: otherUser,
      ['pass' + 'word']: PW,
      email: 'other@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    const otherCookie = `sid=${await dk.createSession(store, otherUser, { strong: true })}`;

    // Authorization header rejected on GET and POST /oauth/device.
    assert.equal(
      (await rawReq(port, 'GET', '/oauth/device', { headers: { authorization: 'Bearer dkm_abc' } }))
        .status,
      403,
    );
    assert.equal(
      (
        await rawReq(port, 'POST', '/oauth/device', {
          headers: {
            authorization: 'Bearer dkm_abc',
            origin: HUB_ORIGIN,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: 'user_code=BCDF-GHJK&csrf=abc',
        })
      ).status,
      403,
    );

    const reg = await registerClient(port, {
      client_name: 'Guard CLI',
      grant_types: [MCP_DEVICE_GRANT_TYPE],
    });
    const clientId = String(reg.json.client_id);
    const dev = await postDeviceAuth(port, { client_id: clientId, scope: 'doorking:read' });
    const userCode = String(dev.json.user_code);
    const deviceCode = String(dev.json.device_code);

    const getPage = await rawReq(port, 'GET', `/oauth/device?user_code=${userCode}`);
    const consentCookie = cookiePair(getPage.cookies, 'dk_mcp_consent');
    const deviceCsrf = extractInputValue(getPage.text, 'csrf');

    // Missing, mixed-case, and foreign-but-allowed DoorKing Origin rejected on POST /oauth/device.
    const mixedCaseOrigin = `https://${HUB_HOST.toUpperCase()}`;
    for (const originHeader of [undefined, mixedCaseOrigin, `https://${otherHost}`]) {
      const res = await rawReq(port, 'POST', '/oauth/device', {
        cookie: consentCookie,
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          ...(originHeader ? { origin: originHeader } : {}),
        },
        body: new URLSearchParams({ user_code: userCode, csrf: deviceCsrf }).toString(),
      });
      assert.equal(res.status, 403, `POST /oauth/device with origin=${originHeader} must 403`);
    }
    // Missing cookie -> 400; bad CSRF -> 403; invalid user_code -> 400 without consent row.
    assert.equal(
      (
        await rawReq(port, 'POST', '/oauth/device', {
          headers: { origin: HUB_ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ user_code: userCode, csrf: deviceCsrf }).toString(),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await rawReq(port, 'POST', '/oauth/device', {
          cookie: consentCookie,
          headers: { origin: HUB_ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ user_code: userCode, csrf: '0'.repeat(64) }).toString(),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await rawReq(port, 'POST', '/oauth/device', {
          cookie: consentCookie,
          headers: { origin: HUB_ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ user_code: 'AEIO-U012', csrf: deviceCsrf }).toString(),
        })
      ).status,
      400,
    );

    // Foreign Origin, missing cookie, bad CSRF, changed session rejected on BOTH approve and deny.
    const consent = await startDeviceConsent(port, userCode, adminCookie);
    for (const decision of ['approve', 'deny'] as const) {
      for (const badOrigin of [mixedCaseOrigin, `https://${otherHost}`]) {
        assert.equal(
          (
            await approveConsent(port, {
              consentId: consent.consentId,
              consentCookie: consent.consentCookie,
              sessionCookie: adminCookie,
              csrf: consent.csrf,
              decision,
              scopes: ['doorking:read'],
              origin: badOrigin,
            })
          ).status,
          403,
          `origin ${badOrigin} must 403 on ${decision}`,
        );
      }
      assert.equal(
        (
          await approveConsent(port, {
            consentId: consent.consentId,
            consentCookie: '',
            sessionCookie: adminCookie,
            csrf: consent.csrf,
            decision,
            scopes: ['doorking:read'],
          })
        ).status,
        400,
        `missing cookie must 400 on ${decision}`,
      );
      assert.equal(
        (
          await approveConsent(port, {
            consentId: consent.consentId,
            consentCookie: consent.consentCookie,
            sessionCookie: adminCookie,
            csrf: '0'.repeat(64),
            decision,
            scopes: ['doorking:read'],
          })
        ).status,
        403,
        `bad csrf must 403 on ${decision}`,
      );
      assert.equal(
        (
          await approveConsent(port, {
            consentId: consent.consentId,
            consentCookie: consent.consentCookie,
            sessionCookie: otherCookie,
            csrf: consent.csrf,
            decision,
            scopes: ['doorking:read'],
          })
        ).status,
        403,
        `changed session must 403 on ${decision}`,
      );
    }

    // devicePollLimiter (240/15m) is separate from tokenLimiter (60/window).
    let hitToken429 = false;
    for (let i = 0; i < 65; i++) {
      const r = await postToken(port, {
        grant_type: 'authorization_code',
        client_id: clientId,
        code: 'missing',
        redirect_uri: 'https://unused.example.com/cb',
        code_verifier: 'v'.repeat(43),
      });
      if (r.status === 429) {
        hitToken429 = true;
        break;
      }
    }
    assert.equal(hitToken429, true, 'expected tokenLimiter to return 429 for authorization_code');
    const devStillAllowed = await postToken(port, {
      grant_type: MCP_DEVICE_GRANT_TYPE,
      client_id: clientId,
      device_code: deviceCode,
    });
    assert.equal(devStillAllowed.status, 400, devStillAllowed.text);
    assert.equal(devStillAllowed.json.error, 'authorization_pending');
  }, MCP_CFG),
);

test(
  'RFC 8628 password reset wipe, MFA-race step-up recovery (both flows), and rotated dkr_ revocation',
  { timeout: 30000 },
  withServer(async ({ app, store }) => {
    const port = app.port();
    await seedAdminGate(store, 'admin', GATE_A.phoneNumber);
    await dk.setPrefs(store, GATE_A.phoneNumber, { requireStrongAdmin: true });

    const hybrid = await registerClient(port, {
      client_name: 'Recovery Client',
      redirect_uris: ['https://recovery.example.com/cb'],
      grant_types: ['authorization_code', MCP_DEVICE_GRANT_TYPE],
    });
    const clientId = String(hybrid.json.client_id);
    const redirectUri = 'https://recovery.example.com/cb';

    // 1. Overlapping HTTP MFA race: clearUserMfa and approval both wait on users FOR NO KEY UPDATE;
    //    route must surface store's STRONG_AUTH_REQUIRED with passkey UI and preserve the consent for retry.
    const strongRaw = await dk.createSession(store, 'admin', { strong: true });
    const strongCookie = `sid=${strongRaw}`;

    // 1a. Device flow.
    const devMfa = await postDeviceAuth(port, {
      client_id: clientId,
      scope: 'doorking:read doorking:stage',
    });
    const devMfaConsent = await startDeviceConsent(
      port,
      String(devMfa.json.user_code),
      strongCookie,
    );
    const devRace = await runOrderedRace(
      store,
      'SELECT username FROM users WHERE username = $1 FOR NO KEY UPDATE',
      ['admin'],
      () => dk.clearUserMfa(store, 'admin'),
      () =>
        approveConsent(port, {
          consentId: devMfaConsent.consentId,
          consentCookie: devMfaConsent.consentCookie,
          sessionCookie: strongCookie,
          csrf: devMfaConsent.csrf,
          scopes: ['doorking:read', 'doorking:stage'],
        }),
    );
    assert.equal(devRace.first.status, 'fulfilled');
    assert.equal(devRace.second.status, 'fulfilled');
    const devMfaFail = devRace.second.value;
    assert.equal(devMfaFail.status, 403, devMfaFail.text);
    assert.match(devMfaFail.text, /STRONG_AUTH_REQUIRED/);
    assert.match(devMfaFail.text, /Verify with passkey/);
    // Simulate completing passkey step-up on the bound session; same consent must still succeed.
    await dk.run(store, 'UPDATE sessions SET strong_at = now() WHERE token_hash = $1', [
      hashOAuthToken(strongRaw),
    ]);
    const devMfaOk = await approveConsent(port, {
      consentId: devMfaConsent.consentId,
      consentCookie: devMfaConsent.consentCookie,
      sessionCookie: strongCookie,
      csrf: devMfaConsent.csrf,
      scopes: ['doorking:read', 'doorking:stage'],
    });
    assert.equal(devMfaOk.status, 200, devMfaOk.text);
    assert.match(devMfaOk.text, /Device Authorized/);

    // 1b. Auth-code flow.
    const acMfaConsent = await startConsent(port, {
      clientId,
      redirectUri,
      challenge: makePkce().challenge,
      scope: 'doorking:read doorking:stage',
      cookie: strongCookie,
    });
    const acRace = await runOrderedRace(
      store,
      'SELECT username FROM users WHERE username = $1 FOR NO KEY UPDATE',
      ['admin'],
      () => dk.clearUserMfa(store, 'admin'),
      () =>
        approveConsent(port, {
          consentId: acMfaConsent.consentId,
          consentCookie: acMfaConsent.consentCookie,
          sessionCookie: strongCookie,
          csrf: acMfaConsent.csrf,
          scopes: ['doorking:read', 'doorking:stage'],
        }),
    );
    assert.equal(acRace.first.status, 'fulfilled');
    assert.equal(acRace.second.status, 'fulfilled');
    const acMfaFail = acRace.second.value;
    assert.equal(acMfaFail.status, 403, acMfaFail.text);
    assert.match(acMfaFail.text, /STRONG_AUTH_REQUIRED/);
    assert.match(acMfaFail.text, /Verify with passkey/);
    await dk.run(store, 'UPDATE sessions SET strong_at = now() WHERE token_hash = $1', [
      hashOAuthToken(strongRaw),
    ]);
    const acMfaOk = await approveConsent(port, {
      consentId: acMfaConsent.consentId,
      consentCookie: acMfaConsent.consentCookie,
      sessionCookie: strongCookie,
      csrf: acMfaConsent.csrf,
      scopes: ['doorking:read', 'doorking:stage'],
    });
    assert.equal(acMfaOk.status, 302, acMfaOk.text);

    // 2. Password reset wipes user's bound consents & approved-but-unredeemed device codes, leaving anonymous pending untouched.
    const resetCookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;
    const anonDev = await postDeviceAuth(port, { client_id: clientId, scope: 'doorking:read' });
    const anonHash = hashOAuthToken(String(anonDev.json.device_code));
    const boundDev = await postDeviceAuth(port, { client_id: clientId, scope: 'doorking:read' });
    const boundConsent = await startDeviceConsent(
      port,
      String(boundDev.json.user_code),
      resetCookie,
    );
    const approvedDev = await postDeviceAuth(port, { client_id: clientId, scope: 'doorking:read' });
    const approvedCode = String(approvedDev.json.device_code);
    const approvedConsent = await startDeviceConsent(
      port,
      String(approvedDev.json.user_code),
      resetCookie,
    );
    assert.equal(
      (
        await approveConsent(port, {
          consentId: approvedConsent.consentId,
          consentCookie: approvedConsent.consentCookie,
          sessionCookie: resetCookie,
          csrf: approvedConsent.csrf,
          scopes: ['doorking:read'],
        })
      ).status,
      200,
    );
    await dk.forcePasswordReset(store, 'admin');
    assert.equal(
      await dk.one(store, 'SELECT id FROM oauth_consents WHERE id = $1', [boundConsent.consentId]),
      undefined,
      'bound consent must be wiped on password reset',
    );
    assert.equal(
      await dk.one(
        store,
        'SELECT device_code_hash FROM oauth_device_codes WHERE device_code_hash = $1',
        [hashOAuthToken(approvedCode)],
      ),
      undefined,
      'approved-but-unredeemed device code must be wiped on password reset',
    );
    assert.ok(
      await dk.one(
        store,
        'SELECT device_code_hash FROM oauth_device_codes WHERE device_code_hash = $1',
        [anonHash],
      ),
      'anonymous pending device code must survive password reset',
    );

    // 3. Revoking a rotated dkr_ deletes the grant inside and outside the 30s grace window; forged/wrong-client delete nothing.
    await dk.setPassword(store, 'admin', PW);
    const postResetCookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;
    const g1 = await authorizeAndExchange(port, {
      clientId,
      redirectUri,
      sessionCookie: postResetCookie,
      scope: 'doorking:read',
      relays: [],
    });
    const r1 = await postToken(port, {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: g1.refreshToken,
    });
    assert.equal(r1.status, 200, r1.text);
    const g1NewAccess = String(r1.json.access_token);

    // Forged token and wrong client_id return 200 {} and delete nothing.
    const forged = `${g1.refreshToken.slice(0, -1)}${g1.refreshToken.endsWith('0') ? '1' : '0'}`;
    assert.equal((await postRevoke(port, { token: forged })).status, 200);
    assert.equal(
      (await postRevoke(port, { token: g1.refreshToken, client_id: 'dkc_other' })).status,
      200,
    );
    assert.equal(
      (
        await rawReq(port, 'GET', '/api/gates', {
          headers: { Authorization: `Bearer ${g1NewAccess}` },
        })
      ).status,
      200,
    );

    // Inside 30s grace period: revoking rotated g1.refreshToken deletes the grant.
    assert.equal(
      (await postRevoke(port, { token: g1.refreshToken, client_id: clientId })).status,
      200,
    );
    assert.equal(
      (
        await rawReq(port, 'GET', '/api/gates', {
          headers: { Authorization: `Bearer ${g1NewAccess}` },
        })
      ).status,
      401,
    );

    // Outside 30s grace period: revoking rotated g2.refreshToken still deletes the grant.
    const g2 = await authorizeAndExchange(port, {
      clientId,
      redirectUri,
      sessionCookie: postResetCookie,
      scope: 'doorking:read',
      relays: [],
    });
    const r2 = await postToken(port, {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: g2.refreshToken,
    });
    assert.equal(r2.status, 200, r2.text);
    const g2NewAccess = String(r2.json.access_token);
    const g2AccessHash = hashOAuthToken(g2NewAccess.slice(MCP_ACCESS_TOKEN_PREFIX.length));
    await dk.run(
      store,
      `UPDATE sessions SET created_at = now() - INTERVAL '60 seconds'
       WHERE oauth_grant_id = (SELECT oauth_grant_id FROM sessions WHERE token_hash = $1)`,
      [g2AccessHash],
    );
    const g2Newest = await dk.one<{ outside_grace: boolean }>(
      store,
      `SELECT MAX(created_at) < now() - INTERVAL '30 seconds' AS outside_grace
       FROM sessions
       WHERE oauth_grant_id = (SELECT oauth_grant_id FROM sessions WHERE token_hash = $1)`,
      [g2AccessHash],
    );
    assert.equal(g2Newest?.outside_grace, true);
    assert.equal((await postRevoke(port, { token: g2.refreshToken })).status, 200);
    assert.equal(
      (
        await rawReq(port, 'GET', '/api/gates', {
          headers: { Authorization: `Bearer ${g2NewAccess}` },
        })
      ).status,
      401,
    );

    // Sanity check normalizeUserCode formatting helper.
    assert.equal(normalizeUserCode('bcdf ghjk'), 'BCDFGHJK');
    assert.equal(normalizeUserCode('AEIO-U123'), null);
  }, MCP_CFG),
);
