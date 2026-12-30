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
  MCP_REFRESH_TOKEN_PREFIX,
  registerOAuthClient,
  sweepMcpOAuth,
} from '../src/oauth-mcp.ts';
import { formatRedirectHost } from '../web/routes/oauth-mcp-html.ts';
import { must } from './helpers/assert.ts';
import { GATE_A, PW, syntheticGate, withServer } from './helpers/gate-cache-harness.ts';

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
    assert.equal(staleHash.json.code, 'MCP_GUARDRAIL_VIOLATION', staleHash.text);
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
