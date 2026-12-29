// Adversarial security & integration tests for Wave 3: Per-Gate OAuth / OIDC SSO (Staff/Admin Only).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import * as dk from '../index.ts';
import { Application } from '../web/app.ts';
import { must } from './helpers/assert.ts';

interface SsoClaims {
  subject: string;
  email: string;
  emailVerified: boolean | null;
  name: string;
  hd: string;
  auth: { amr: string[]; acr: string; authTime: number | null };
  groups: string[];
}
interface SsoResult {
  mode: 'signin' | 'link' | 'invite';
  username?: string;
  inviteToken?: string;
  identity: SsoClaims;
  strong: boolean;
  native?: boolean;
  nativeVerifierHash?: Buffer;
}
const urlText = (url: string | URL | Request): string =>
  typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;

function testConnection() {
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

const TEST_DB = testConnection();
const GATE_P = {
  phoneNumber: '5550100',
  masterCode: '1234',
  dksUser: 'DKS1',
  dksPassword: 'pw1',
  systemFamily: 'series30' as const,
};
const GATE_Q = {
  phoneNumber: '5550200',
  masterCode: '5678',
  dksUser: 'DKS2',
  dksPassword: 'pw2',
  systemFamily: 'series30' as const,
};
const PW = 'StrongPass!1234';
const VALID_PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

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

function withStore(fn: (store: dk.Store) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-wave3-store-'));
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const store = await dk.openStore({
      connection: TEST_DB,
      keyFile: path.join(dir, 'key'),
      schema,
    });
    try {
      await fn(store);
    } finally {
      await store.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await dk.closeStore(store);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function withServer(
  opts: { ssoFlowsOptions?: dk.SsoFlowsOptions },
  fn: (ctx: {
    store: dk.Store;
    call: (
      method: string,
      url: string,
      reqOpts?: {
        body?: Record<string, unknown>;
        cookie?: string;
        headers?: Record<string, string>;
      },
    ) => Promise<{
      status: number;
      body: Record<string, unknown>;
      raw: Buffer;
      headers: Record<string, string>;
    }>;
    sessionCookieFor: (username: string, opts?: { strong?: boolean }) => Promise<string>;
  }) => Promise<void>,
) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-wave3-app-'));
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const port = await freePort();
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        server: { port, publicHost: 'gate.example.com' },
        paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      }),
      { mode: 0o600 },
    );
    const config = dk.loadConfig({ file, env: {}, args: [] });
    const app = new Application({
      config,
      cameras: dk.createCameraRunner({}),
      storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
      mailer: null,
      ...(opts.ssoFlowsOptions ? { ssoFlowsOptions: opts.ssoFlowsOptions } : {}),
    });
    const origLog = console.log;
    console.log = () => {};
    try {
      await app.start();
    } finally {
      console.log = origLog;
    }
    const store = app.db();

    const call = (
      method: string,
      reqUrl: string,
      reqOpts: {
        body?: Record<string, unknown>;
        cookie?: string;
        headers?: Record<string, string>;
      } = {},
    ): Promise<{
      status: number;
      body: Record<string, unknown>;
      raw: Buffer;
      headers: Record<string, string>;
    }> =>
      new Promise((resolve, reject) => {
        const payload = reqOpts.body === undefined ? null : JSON.stringify(reqOpts.body);
        const headers: Record<string, string | number> = {
          Host: 'gate.example.com',
          Origin: 'https://gate.example.com',
          ...reqOpts.headers,
        };
        if (reqOpts.cookie) headers.Cookie = reqOpts.cookie;
        if (payload !== null) {
          headers['Content-Type'] = 'application/json';
          headers['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = http.request(
          { host: '127.0.0.1', port, method, path: reqUrl, headers },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => {
              chunks.push(chunk);
            });
            res.on('end', () => {
              const raw = Buffer.concat(chunks);
              const resHeaders: Record<string, string> = {};
              for (const [k, v] of Object.entries(res.headers)) {
                resHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
              }
              let parsed: Record<string, unknown> = {};
              if (
                (resHeaders['content-type'] || '').includes('application/json') &&
                raw.length > 0
              ) {
                parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
              }
              resolve({ status: res.statusCode || 0, body: parsed, raw, headers: resHeaders });
            });
          },
        );
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
      });

    const sessionCookieFor = async (
      username: string,
      sOpts: { strong?: boolean } = {},
    ): Promise<string> => {
      const token = await dk.createSession(store, username, { strong: Boolean(sOpts.strong) });
      return `sid=${token}`;
    };

    try {
      await fn({ store, call, sessionCookieFor });
    } finally {
      await app.stop('test');
      const cleanup = new pg.Pool(TEST_DB);
      try {
        await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await cleanup.end();
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function makeClaims(overrides: Partial<SsoClaims> = {}): SsoClaims {
  return {
    subject: 'sub-1',
    email: 'staff@acme.com',
    emailVerified: true,
    name: '',
    hd: 'acme.com',
    groups: [],
    auth: { acr: '', amr: [], authTime: Math.floor(Date.now() / 1000) },
    ...overrides,
  };
}

function makeSigninResult(claims: Partial<SsoClaims> = {}): SsoResult {
  return {
    mode: 'signin',
    username: '',
    inviteToken: '',
    strong: false,
    native: false,
    identity: makeClaims(claims),
  };
}

async function seedTwoGates(store: dk.Store) {
  await dk.createUser(store, {
    username: 'adminp',
    password: PW,
    email: 'adminp@acme.com',
    createdBy: 'setup',
    mustChangePassword: false,
  });
  await dk.createUser(store, {
    username: 'adminq',
    password: PW,
    email: 'adminq@other.com',
    createdBy: 'setup',
    mustChangePassword: false,
  });
  await dk.registerGate(store, GATE_P, 'adminp');
  await dk.registerGate(store, GATE_Q, 'adminq');
  await dk.run(
    store,
    "UPDATE users SET email = 'adminp@acme.com', pending_email = NULL WHERE username = 'adminp'",
  );
  await dk.run(
    store,
    "UPDATE users SET email = 'adminq@other.com', pending_email = NULL WHERE username = 'adminq'",
  );
}

async function grantResidentRole(store: dk.Store, phone: string, username: string) {
  await dk.run(
    store,
    `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
     VALUES ($1, $2, 'resident', 'adminp', now())
     ON CONFLICT (phone, username) DO UPDATE SET role = 'resident', sso_provider_id = NULL, sso_mode = 'off'`,
    [phone, username],
  );
}

describe('Wave 3: Per-Gate OAuth / OIDC SSO (Staff/Admin Only)', () => {
  test(
    '1. SSRF, DNS-rebinding, redirect-SSRF, 512KB cap, and tenantless Microsoft Entra blocking',
    withStore(async (store) => {
      await seedTwoGates(store);

      const blockedIssuers = [
        'http://localhost:8080',
        'http://127.0.0.1:9000',
        'https://127.0.0.1',
        'https://169.254.169.254',
        'https://10.0.0.1',
        'https://172.16.0.5',
        'https://192.168.1.1',
        'https://[::1]',
        'https://[fe80::1]',
        'https://idp.localhost',
        'https://idp.local',
        'https://idp.internal',
        'https://user:pass@idp.example.com',
        'https://idp.example.com?foo=bar',
        'https://idp.example.com#frag',
        'https://login.microsoftonline.com/common/v2.0',
        'https://login.microsoftonline.com/Common/v2.0',
        'https://login.microsoftonline.com/organizations/v2.0',
        'https://login.microsoftonline.com/consumers/v2.0',
      ];

      for (const issuer of blockedIssuers) {
        assert.throws(
          () => dk.validateOidcIssuerUrl(issuer, { allowLocal: false }),
          (e: Error & { status?: number }) => e.status === 400,
          `validateOidcIssuerUrl must reject ${issuer}`,
        );
        await assert.rejects(
          () =>
            dk.createGateSsoProvider(store, GATE_P.phoneNumber, {
              name: 'Bad IdP',
              issuer,
              clientId: 'cid',
              clientSecret: 'sec',
            }),
          (e: Error & { status?: number }) => e.status === 400,
          `createGateSsoProvider must reject ${issuer}`,
        );
      }

      // Tenant-specific Entra issuer is accepted.
      const entraIssuer = dk.validateOidcIssuerUrl(
        'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0/',
      );
      assert.strictEqual(
        entraIssuer,
        'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0',
      );

      // DNS-rebinding guard blocks private/link-local/CGNAT/ULA resolutions.
      for (const badIp of [
        '127.0.0.1',
        '169.254.169.254',
        '10.0.0.5',
        '100.64.0.1',
        '::1',
        'fe80::1',
        'fc00::1',
        '::ffff:127.0.0.1',
      ]) {
        await assert.rejects(
          () =>
            dk.assertSafeOidcUrl('https://idp.example.com/.well-known/openid-configuration', {
              dnsLookup: async () => [{ address: badIp, family: badIp.includes(':') ? 6 : 4 }],
            }),
          (e: Error & { status?: number }) => e.status === 400,
          `DNS resolution to ${badIp} must be blocked`,
        );
      }

      // Redirect hop targeting metadata IP is blocked before fetching the redirect target.
      const provider: dk.SsoProvider = {
        id: 'g-11111111',
        name: 'Redirect IdP',
        issuer: 'https://idp.example.com',
        clientId: 'cid',
        clientSecret: 'sec',
        allowedDomains: ['acme.com'],
        autoCreate: false,
        passwords: true,
        maxAgeHours: 0,
        scopePhone: GATE_P.phoneNumber,
      };
      const publicDns: dk.DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];
      let touchedMetadata = false;
      const redirectFetch = (async (url: string | URL | Request) => {
        const href = urlText(url);
        if (href.includes('169.254.169.254')) {
          touchedMetadata = true;
          return new Response('secret', { status: 200 });
        }
        return new Response(null, {
          status: 302,
          headers: { location: 'https://169.254.169.254/latest/meta-data/' },
        });
      }) as typeof fetch;

      await assert.rejects(
        () =>
          dk.testGateSsoDiscovery(provider, { customFetch: redirectFetch, dnsLookup: publicDns }),
        (e: Error & { status?: number }) => e.status === 400,
      );
      assert.strictEqual(
        touchedMetadata,
        false,
        'redirect target on metadata IP must never be fetched',
      );

      // Response exceeding 512 KB cap is rejected.
      const oversizedFetch = (async () =>
        new Response('x'.repeat(600 * 1024), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;
      await assert.rejects(
        () =>
          dk.testGateSsoDiscovery(provider, { customFetch: oversizedFetch, dnsLookup: publicDns }),
        (e: Error & { status?: number }) => e.status === 502 && /512 KB/.test(e.message),
      );

      // Valid discovery + JWKS fetch succeeds and returns diagnostics.
      const goodFetch = (async (url: string | URL | Request) => {
        const href = urlText(url);
        if (href.endsWith('/.well-known/openid-configuration')) {
          return new Response(
            JSON.stringify({
              issuer: 'https://idp.example.com',
              authorization_endpoint: 'https://idp.example.com/authorize',
              token_endpoint: 'https://idp.example.com/token',
              jwks_uri: 'https://idp.example.com/jwks.json',
              claims_supported: ['sub', 'email', 'auth_time'],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (href === 'https://idp.example.com/jwks.json') {
          return new Response(
            JSON.stringify({
              keys: [
                { kty: 'RSA', kid: 'k1' },
                { kty: 'RSA', kid: 'k2' },
              ],
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch;
      const diag = await dk.testGateSsoDiscovery(provider, {
        customFetch: goodFetch,
        dnsLookup: publicDns,
      });
      assert.strictEqual(diag.ok, true);
      assert.strictEqual(diag.jwksCount, 2);
      assert.strictEqual(diag.supportsAuthTime, true);
    }),
  );

  test(
    '2. B6 Cross-gate account takeover blocked: email hijack, cross-gate invites, resident invites, and multi-gate managers',
    withStore(async (store) => {
      await seedTwoGates(store);

      // Create gate P SSO provider (allowedDomains includes other.com to simulate malicious/misconfigured IdP targeting Gate Q admin!).
      const pDto = await dk.createGateSsoProvider(store, GATE_P.phoneNumber, {
        name: 'Gate P Okta',
        issuer: 'https://idp-p.example.com',
        clientId: 'cid-p',
        clientSecret: 'sec-p',
        allowedDomains: ['acme.com', 'other.com'],
        autoCreate: false,
      });
      const provP = must((await dk.loadAllEnabledGateSsoProviders(store))[0]);
      assert.strictEqual(provP.id, pDto.id);

      // 2a. Gate P provider CANNOT auto-link by email to admin of Gate Q!
      await assert.rejects(
        () =>
          dk.completeSso(
            store,
            provP,
            makeSigninResult({ subject: 'evil-sub', email: 'adminq@other.com', hd: 'other.com' }),
          ),
        (e: Error & { status?: number }) => e.status === 403,
      );
      assert.strictEqual(
        await dk.one(store, 'SELECT 1 FROM user_identities WHERE provider = $1', [provP.id]),
        undefined,
        'must not link identity to Gate Q admin',
      );

      // Even with autoCreate=true, Gate P provider CANNOT silently take over existing Gate Q admin email (409).
      await dk.updateGateSsoProvider(store, GATE_P.phoneNumber, pDto.id, { autoCreate: true });
      const provPAuto = must((await dk.loadAllEnabledGateSsoProviders(store))[0]);
      await assert.rejects(
        () =>
          dk.completeSso(
            store,
            provPAuto,
            makeSigninResult({ subject: 'evil-sub2', email: 'adminq@other.com', hd: 'other.com' }),
          ),
        (e: Error & { status?: number }) => e.status === 409 && /Account Settings/.test(e.message),
      );
      await dk.updateGateSsoProvider(store, GATE_P.phoneNumber, pDto.id, { autoCreate: false });
      const provPNoAuto = must((await dk.loadAllEnabledGateSsoProviders(store))[0]);

      // 2b. Gate P provider CANNOT redeem an invite issued for Gate Q (neither via signin email match nor via invite token)!
      await dk.createUser(store, {
        username: 'inviteq',
        email: 'inviteq@other.com',
        createdBy: 'adminq',
        invite: true,
      });
      await dk.grantAccess(store, GATE_Q.phoneNumber, 'inviteq', 'editor', 'adminq');
      const tokQ = await dk.createToken(
        store,
        'invite',
        'inviteq',
        JSON.stringify({ email: 'inviteq@other.com', phone: GATE_Q.phoneNumber, kind: 'staff' }),
      );
      await assert.rejects(
        () =>
          dk.completeSso(
            store,
            provPNoAuto,
            makeSigninResult({ subject: 'sub-invq', email: 'inviteq@other.com', hd: 'other.com' }),
          ),
        (e: Error & { status?: number }) => e.status === 403,
      );
      await assert.rejects(
        () =>
          dk.completeSso(store, provPNoAuto, {
            mode: 'invite',
            username: '',
            inviteToken: tokQ,
            strong: false,
            native: false,
            identity: makeClaims({
              subject: 'sub-invq2',
              email: 'inviteq@other.com',
              hd: 'other.com',
            }),
          }),
        (e: Error & { status?: number }) => e.status === 403 && /different gate/.test(e.message),
      );

      // 2c. Gate P provider CANNOT redeem a resident invite on Gate P!
      await dk.createUser(store, {
        username: 'resinv',
        email: 'resinv@acme.com',
        createdBy: 'adminp',
        invite: true,
      });
      await grantResidentRole(store, GATE_P.phoneNumber, 'resinv');
      const tokRes = await dk.createToken(
        store,
        'invite',
        'resinv',
        JSON.stringify({ email: 'resinv@acme.com', phone: GATE_P.phoneNumber, kind: 'resident' }),
      );
      await assert.rejects(
        () =>
          dk.completeSso(
            store,
            provPNoAuto,
            makeSigninResult({ subject: 'sub-res', email: 'resinv@acme.com', hd: 'acme.com' }),
          ),
        (e: Error & { status?: number }) => e.status === 403,
      );
      await assert.rejects(
        () =>
          dk.completeSso(store, provPNoAuto, {
            mode: 'invite',
            username: '',
            inviteToken: tokRes,
            strong: false,
            native: false,
            identity: makeClaims({ subject: 'sub-res2', email: 'resinv@acme.com', hd: 'acme.com' }),
          }),
        (e: Error & { status?: number }) => e.status === 403 && /Resident Portal/.test(e.message),
      );

      // 2d. Gate P provider CAN redeem a Gate P staff invite!
      await dk.createUser(store, {
        username: 'invitep',
        email: 'invitep@acme.com',
        createdBy: 'adminp',
        invite: true,
      });
      await dk.grantAccess(store, GATE_P.phoneNumber, 'invitep', 'editor', 'adminp');
      await dk.createToken(
        store,
        'invite',
        'invitep',
        JSON.stringify({ email: 'invitep@acme.com', phone: GATE_P.phoneNumber, kind: 'staff' }),
      );
      const invDone = await dk.completeSso(
        store,
        provPNoAuto,
        makeSigninResult({ subject: 'sub-invp', email: 'invitep@acme.com', hd: 'acme.com' }),
      );
      assert.strictEqual(invDone.username, 'invitep');
      assert.strictEqual(invDone.outcome, 'invite-accepted');

      // 2e. Single-gate staff exclusive to Gate P with admin-assigned sso_provider_id auto-links & signs in!
      await dk.createUser(store, {
        username: 'solostaff',
        password: PW,
        email: 'solo@acme.com',
        createdBy: 'adminp',
        mustChangePassword: false,
      });
      await dk.run(
        store,
        "UPDATE users SET email = 'solo@acme.com', pending_email = NULL WHERE username = 'solostaff'",
      );
      await dk.grantAccess(store, GATE_P.phoneNumber, 'solostaff', 'editor', 'adminp');
      await dk.setUserGateSso(store, GATE_P.phoneNumber, 'solostaff', {
        ssoMode: 'optional',
        ssoProviderId: provPNoAuto.id,
      });
      const soloDone = await dk.completeSso(
        store,
        provPNoAuto,
        makeSigninResult({ subject: 'sub-solo', email: 'solo@acme.com', hd: 'acme.com' }),
      );
      assert.strictEqual(soloDone.username, 'solostaff');
      assert.strictEqual(soloDone.outcome, 'linked');

      // 2f. CRITICAL B6: Shared property manager on Gate P AND Gate Q is BLOCKED (409) from silent auto-link even with sso_provider_id assigned!
      await dk.createUser(store, {
        username: 'sharedmgr',
        password: PW,
        email: 'shared@acme.com',
        createdBy: 'adminp',
        mustChangePassword: false,
      });
      await dk.run(
        store,
        "UPDATE users SET email = 'shared@acme.com', pending_email = NULL WHERE username = 'sharedmgr'",
      );
      await dk.grantAccess(store, GATE_P.phoneNumber, 'sharedmgr', 'admin', 'adminp');
      await dk.grantAccess(store, GATE_Q.phoneNumber, 'sharedmgr', 'editor', 'adminq');
      await dk.setUserGateSso(store, GATE_P.phoneNumber, 'sharedmgr', {
        ssoMode: 'optional',
        ssoProviderId: provPNoAuto.id,
      });
      await assert.rejects(
        () =>
          dk.completeSso(
            store,
            provPNoAuto,
            makeSigninResult({ subject: 'sub-shared', email: 'shared@acme.com', hd: 'acme.com' }),
          ),
        (e: Error & { status?: number }) => e.status === 409 && /multiple gates/i.test(e.message),
      );
      // Explicit authenticated link from Account Settings succeeds for sharedmgr (since they are staff on Gate P), then signin works!
      const linked = await dk.completeSso(store, provPNoAuto, {
        mode: 'link',
        username: 'sharedmgr',
        inviteToken: '',
        strong: false,
        native: false,
        identity: makeClaims({ subject: 'sub-shared', email: 'shared@acme.com', hd: 'acme.com' }),
      });
      assert.strictEqual(linked.outcome, 'linked');
      const signedIn = await dk.completeSso(
        store,
        provPNoAuto,
        makeSigninResult({ subject: 'sub-shared', email: 'shared@acme.com', hd: 'acme.com' }),
      );
      assert.strictEqual(signedIn.outcome, 'signed-in');

      // Revoking sharedmgr from Gate P immediately blocks sign-in via Gate P's provider (403) even though they remain staff on Gate Q!
      await dk.revokeAccess(store, GATE_P.phoneNumber, 'sharedmgr');
      await assert.rejects(
        () =>
          dk.completeSso(
            store,
            provPNoAuto,
            makeSigninResult({ subject: 'sub-shared', email: 'shared@acme.com', hd: 'acme.com' }),
          ),
        (e: Error & { status?: number }) => e.status === 403,
      );

      // 2g. Non-member (adminq) cannot link Gate P's provider via completeLink!
      await assert.rejects(
        () =>
          dk.completeSso(store, provPNoAuto, {
            mode: 'link',
            username: 'adminq',
            inviteToken: '',
            strong: false,
            native: false,
            identity: makeClaims({
              subject: 'sub-adminq',
              email: 'adminq@other.com',
              hd: 'other.com',
            }),
          }),
        (e: Error & { status?: number }) => e.status === 403,
      );

      // 2h. auto_create=true creates a brand-new staff user ONLY on Gate P with sso_provider_id set!
      await dk.updateGateSsoProvider(store, GATE_P.phoneNumber, pDto.id, {
        autoCreate: true,
        allowedDomains: ['acme.com'],
        roleMap: { claim: 'groups', map: { editors: 'editor' } },
      });
      const provPCreate = must((await dk.loadAllEnabledGateSsoProviders(store))[0]);
      const created = await dk.completeSso(
        store,
        provPCreate,
        makeSigninResult({
          subject: 'sub-newbie',
          email: 'newbie@acme.com',
          hd: 'acme.com',
          groups: ['editors'],
        }),
      );
      assert.strictEqual(created.outcome, 'created');
      assert.strictEqual(await dk.accessOf(store, GATE_P.phoneNumber, created.username), 'editor');
      assert.strictEqual(await dk.accessOf(store, GATE_Q.phoneNumber, created.username), null);
      const gaNew = await dk.one<{ sso_provider_id: string | null; sso_mode: string }>(
        store,
        'SELECT sso_provider_id, sso_mode FROM gate_access WHERE phone = $1 AND username = $2',
        [GATE_P.phoneNumber, created.username],
      );
      assert.deepStrictEqual(gaNew, { sso_provider_id: provPCreate.id, sso_mode: 'optional' });
    }),
  );

  test(
    '3. B7 Role-map isolation: schema rejects "*", "resident", nested maps; syncSsoGateRoles only mutates scopePhone',
    withStore(async (store) => {
      await seedTwoGates(store);

      // Schema rejects wildcard '*', 'resident', and nested phone objects.
      await assert.rejects(
        () =>
          dk.createGateSsoProvider(store, GATE_P.phoneNumber, {
            name: 'Wildcard',
            issuer: 'https://idp.example.com',
            clientId: 'c',
            clientSecret: 's',
            roleMap: { map: { '*': 'admin' } },
          }),
        (e: Error & { status?: number }) => e.status === 400,
      );
      await assert.rejects(
        () =>
          dk.createGateSsoProvider(store, GATE_P.phoneNumber, {
            name: 'ResidentRole',
            issuer: 'https://idp.example.com',
            clientId: 'c',
            clientSecret: 's',
            roleMap: { map: { tenants: 'resident' } },
          }),
        (e: Error & { status?: number }) => e.status === 400,
      );
      await assert.rejects(
        () =>
          dk.createGateSsoProvider(store, GATE_P.phoneNumber, {
            name: 'NestedPhone',
            issuer: 'https://idp.example.com',
            clientId: 'c',
            clientSecret: 's',
            roleMap: { map: { admins: { [GATE_Q.phoneNumber]: 'admin' } } },
          }),
        (e: Error & { status?: number }) => e.status === 400,
      );

      // Even if a runtime gate-scoped SsoProvider somehow had a nested map or '*' injected, syncSsoGateRoles ONLY operates on scopePhone!
      await dk.createUser(store, {
        username: 'bob',
        password: PW,
        email: 'bob@acme.com',
        createdBy: 'adminp',
        mustChangePassword: false,
      });
      await dk.grantAccess(store, GATE_P.phoneNumber, 'bob', 'readonly', 'adminp');
      const maliciousProvider: dk.SsoProvider = {
        id: 'g-22222222',
        name: 'Gate P IdP',
        issuer: 'https://idp.example.com',
        clientId: 'c',
        clientSecret: 's',
        allowedDomains: ['acme.com'],
        autoCreate: false,
        passwords: true,
        maxAgeHours: 0,
        scopePhone: GATE_P.phoneNumber,
        roleMap: {
          claim: 'groups',
          map: {
            editors: 'editor',
            '*': 'admin',
            crossGate: {
              [GATE_Q.phoneNumber]: 'admin',
              '*': 'admin',
            } as unknown as dk.StaffGateRole,
          },
        },
      };
      await dk.syncSsoGateRoles(store, maliciousProvider, 'bob', ['editors', '*', 'crossGate']);
      assert.strictEqual(
        await dk.accessOf(store, GATE_P.phoneNumber, 'bob'),
        'editor',
        'valid flat group upgraded bob on Gate P only',
      );
      assert.strictEqual(
        await dk.accessOf(store, GATE_Q.phoneNumber, 'bob'),
        null,
        'Gate P provider MUST NEVER touch Gate Q',
      );
    }),
  );

  test(
    '4. B8 Multi-gate passwordBlockers() isolation & resident exemption',
    withStore(async (store) => {
      await seedTwoGates(store);

      const pDto = await dk.createGateSsoProvider(store, GATE_P.phoneNumber, {
        name: 'Acme P SSO',
        issuer: 'https://idp-p.example.com',
        clientId: 'cp',
        clientSecret: 'sp',
        passwords: false,
      });
      const qDto = await dk.createGateSsoProvider(store, GATE_Q.phoneNumber, {
        name: 'Beta Q SSO',
        issuer: 'https://idp-q.example.com',
        clientId: 'cq',
        clientSecret: 'sq',
        passwords: true,
      });

      // Single-gate staff on Gate P with sso_mode='required' -> password blocked!
      await dk.createUser(store, {
        username: 'onlyp',
        password: PW,
        email: 'onlyp@acme.com',
        createdBy: 'adminp',
        mustChangePassword: false,
      });
      await dk.grantAccess(store, GATE_P.phoneNumber, 'onlyp', 'editor', 'adminp');
      await dk.setUserGateSso(store, GATE_P.phoneNumber, 'onlyp', {
        ssoMode: 'required',
        ssoProviderId: pDto.id,
      });
      let providers = await dk.loadAllEnabledGateSsoProviders(store);
      assert.deepStrictEqual(await dk.passwordBlockers(store, 'onlyp', providers), ['Acme P SSO']);

      // Disabling Gate P provider immediately restores password login!
      await dk.updateGateSsoProvider(store, GATE_P.phoneNumber, pDto.id, { enabled: false });
      providers = await dk.loadAllEnabledGateSsoProviders(store);
      assert.deepStrictEqual(await dk.passwordBlockers(store, 'onlyp', providers), []);
      await dk.updateGateSsoProvider(store, GATE_P.phoneNumber, pDto.id, { enabled: true });
      providers = await dk.loadAllEnabledGateSsoProviders(store);

      // Shared manager on Gate P (sso_mode='required' + linked passwords:false) AND Gate Q (sso_mode='off') -> password NOT blocked!
      await dk.createUser(store, {
        username: 'mgr',
        password: PW,
        email: 'mgr@acme.com',
        createdBy: 'adminp',
        mustChangePassword: false,
      });
      await dk.grantAccess(store, GATE_P.phoneNumber, 'mgr', 'admin', 'adminp');
      await dk.grantAccess(store, GATE_Q.phoneNumber, 'mgr', 'editor', 'adminq');
      await dk.setUserGateSso(store, GATE_P.phoneNumber, 'mgr', {
        ssoMode: 'required',
        ssoProviderId: pDto.id,
      });
      await dk.run(
        store,
        'INSERT INTO user_identities (provider, subject, username, email, linked_at) VALUES ($1, $2, $3, $4, $5)',
        [pDto.id, 'sub-mgr', 'mgr', 'mgr@acme.com', new Date().toISOString()],
      );
      assert.deepStrictEqual(
        await dk.passwordBlockers(store, 'mgr', providers),
        [],
        'Gate Q still allows passwords, so Gate P cannot lock out shared manager',
      );

      // Once Gate Q ALSO requires SSO -> EVERY staff gate requires SSO -> password IS blocked!
      await dk.setUserGateSso(store, GATE_Q.phoneNumber, 'mgr', {
        ssoMode: 'required',
        ssoProviderId: qDto.id,
      });
      const both = await dk.passwordBlockers(store, 'mgr', providers);
      assert.deepStrictEqual(both.sort(), ['Acme P SSO', 'Beta Q SSO']);

      // Resident-only account ALWAYS returns []!
      await dk.createUser(store, {
        username: 'resonly',
        password: PW,
        email: 'res@acme.com',
        createdBy: 'adminp',
        mustChangePassword: false,
      });
      await grantResidentRole(store, GATE_P.phoneNumber, 'resonly');
      assert.deepStrictEqual(await dk.passwordBlockers(store, 'resonly', providers), []);
    }),
  );

  test(
    '5. DB CHECK constraint, cache invalidation, deleteGateData identity cleanup, and lockout-safe DELETE',
    withStore(async (store) => {
      await seedTwoGates(store);

      const pDto = await dk.createGateSsoProvider(store, GATE_P.phoneNumber, {
        name: 'Corp Okta',
        issuer: 'https://okta.example.com',
        clientId: 'cid-okta',
        clientSecret: 'super-secret-value',
      });

      // client_secret must be encrypted at rest in PostgreSQL (never plaintext).
      const rawRow = await dk.one<{ client_secret: string }>(
        store,
        'SELECT client_secret FROM gate_sso_providers WHERE id = $1',
        [pDto.id],
      );
      assert.ok(
        rawRow &&
          rawRow.client_secret !== 'super-secret-value' &&
          !rawRow.client_secret.includes('super-secret-value'),
      );
      assert.strictEqual(dk.decrypt(store, rawRow.client_secret), 'super-secret-value');
      assert.strictEqual(pDto.hasClientSecret, true);
      assert.strictEqual('clientSecret' in pDto, false);

      // DB CHECK constraint rejects resident SSO rows directly at the PostgreSQL layer!
      await dk.createUser(store, {
        username: 'tenant1',
        password: PW,
        email: 't1@acme.com',
        createdBy: 'adminp',
        mustChangePassword: false,
      });
      await grantResidentRole(store, GATE_P.phoneNumber, 'tenant1');
      await assert.rejects(
        () =>
          store.db.query(
            "UPDATE gate_access SET sso_mode = 'optional', sso_provider_id = $1 WHERE phone = $2 AND username = 'tenant1'",
            [pDto.id, GATE_P.phoneNumber],
          ),
        (e: { code?: string }) => e.code === '23514',
        'gate_access_staff_sso_check must block resident SSO at DB level',
      );
      await assert.rejects(
        () =>
          dk.setUserGateSso(store, GATE_P.phoneNumber, 'tenant1', {
            ssoMode: 'optional',
            ssoProviderId: pDto.id,
          }),
        (e: Error & { status?: number }) => e.status === 400 && /staff and admin/i.test(e.message),
      );

      // SsoFlows.invalidate() purges pending nonces and cached entries for providerId only.
      const flows = new dk.SsoFlows();
      const n1 = flows.issueGoogleNonce(pDto.id);
      const n2 = flows.issueGoogleNonce('g-99999999');
      flows.invalidate(pDto.id);
      assert.strictEqual(
        flows.consumeGoogleNonce(n1, pDto.id),
        false,
        'invalidated provider nonce must be purged',
      );
      assert.strictEqual(
        flows.consumeGoogleNonce(n2, 'g-99999999'),
        true,
        'other provider nonce must remain intact',
      );

      // Lockout-safe DELETE refuses if a linked user has no password, no passkey, and no other SSO provider!
      const ssoOnly = await dk.createSsoUser(store, {
        email: 'ssoonly@acme.com',
        createdBy: `sso:${pDto.id}`,
      });
      await dk.grantAccess(store, GATE_P.phoneNumber, ssoOnly.username, 'editor', 'adminp');
      await dk.setUserGateSso(store, GATE_P.phoneNumber, ssoOnly.username, {
        ssoMode: 'required',
        ssoProviderId: pDto.id,
      });
      await dk.run(
        store,
        'INSERT INTO user_identities (provider, subject, username, email, linked_at) VALUES ($1, $2, $3, $4, $5)',
        [pDto.id, 'sub-ssoonly', ssoOnly.username, 'ssoonly@acme.com', new Date().toISOString()],
      );
      const allProvs = await dk.loadAllEnabledGateSsoProviders(store);
      await assert.rejects(
        () => dk.deleteGateSsoProvider(store, GATE_P.phoneNumber, pDto.id, allProvs),
        (e: Error & { status?: number }) =>
          e.status === 409 && /no remaining sign-in method/i.test(e.message),
      );

      // Once user sets a password, DELETE succeeds, resets gate_access, and deletes user_identities!
      await dk.setPassword(store, ssoOnly.username, PW);
      const delRes = await dk.deleteGateSsoProvider(store, GATE_P.phoneNumber, pDto.id, allProvs);
      assert.strictEqual(delRes.name, 'Corp Okta');
      assert.strictEqual(
        await dk.one(store, 'SELECT 1 FROM gate_sso_providers WHERE id = $1', [pDto.id]),
        undefined,
      );
      assert.strictEqual(
        await dk.one(store, 'SELECT 1 FROM user_identities WHERE provider = $1', [pDto.id]),
        undefined,
      );
      const gaAfter = await dk.one<{ sso_mode: string; sso_provider_id: string | null }>(
        store,
        'SELECT sso_mode, sso_provider_id FROM gate_access WHERE phone = $1 AND username = $2',
        [GATE_P.phoneNumber, ssoOnly.username],
      );
      assert.deepStrictEqual(gaAfter, { sso_mode: 'off', sso_provider_id: null });

      // deleteGateData cleans up user_identities belonging to that gate's gate_sso_providers!
      const pDto2 = await dk.createGateSsoProvider(store, GATE_P.phoneNumber, {
        name: 'Cleanup IdP',
        issuer: 'https://cleanup.example.com',
        clientId: 'cid',
        clientSecret: 'sec',
      });
      await dk.run(
        store,
        'INSERT INTO user_identities (provider, subject, username, email, linked_at) VALUES ($1, $2, $3, $4, $5)',
        [pDto2.id, 'sub-clean', 'adminp', 'adminp@acme.com', new Date().toISOString()],
      );
      const removed = await dk.deleteGateData(store, GATE_P.phoneNumber);
      assert.strictEqual(removed.userIdentities, 1);
      assert.strictEqual(removed.managedGates, 1);
      assert.strictEqual(
        await dk.one(store, 'SELECT 1 FROM gate_sso_providers WHERE id = $1', [pDto2.id]),
        undefined,
      );
      assert.strictEqual(
        await dk.one(store, 'SELECT 1 FROM user_identities WHERE provider = $1', [pDto2.id]),
        undefined,
      );
    }),
  );

  test(
    '6. Full HTTP API: CRUD, apply-all guardrails, nativeGoogle default=false, staff-only lookup/discover, ?gate=<slug>, defaultForNew',
    withServer({}, async ({ store, call, sessionCookieFor }) => {
      await seedTwoGates(store);
      const adminCookie = await sessionCookieFor('adminp', { strong: true });

      // Upload logo + slug for Gate P so ?gate=oak-ridge resolves Gate P.
      const logoRes = await call('PUT', `/api/gates/${GATE_P.phoneNumber}/logo`, {
        cookie: adminCookie,
        body: {
          data: VALID_PNG_1X1.toString('base64'),
          contentType: 'image/png',
          logoMode: 'with_name',
          slug: 'oak-ridge',
        },
      });
      assert.strictEqual(logoRes.status, 200);

      // Step-up is enforced on POST /api/gates/:phone/sso when session has a passkey without fresh strong confirmation.
      const weakCookie = await sessionCookieFor('adminp', { strong: false });
      await dk.run(
        store,
        `INSERT INTO passkeys (id, username, rp_id, name, public_key, counter, transports, device_type, backed_up, created_at)
         VALUES ('pk-1', 'adminp', 'gate.example.com', 'Key', $1, 0, '[]', 'singleDevice', false, now())`,
        [Buffer.from([1, 2, 3])],
      );
      const stepUpBlocked = await call('POST', `/api/gates/${GATE_P.phoneNumber}/sso`, {
        cookie: weakCookie,
        body: {
          name: 'Gate Google',
          issuer: 'https://accounts.google.com',
          clientId: 'gate-google-cid',
          clientSecret: 'gate-sec',
        },
      });
      assert.strictEqual(stepUpBlocked.status, 403);
      assert.strictEqual(stepUpBlocked.body.stepUp, true);

      // Create a per-gate Google SSO provider (defaults: showOnLogin=false, nativeGoogle=false, defaultForNew=true).
      const createRes = await call('POST', `/api/gates/${GATE_P.phoneNumber}/sso`, {
        cookie: adminCookie,
        body: {
          name: 'Oak Ridge Google',
          issuer: 'https://accounts.google.com',
          clientId: 'gate-google-cid.apps.googleusercontent.com',
          clientSecret: 'super-secret-gate-google',
          allowedDomains: ['oakridge.example.com'],
          defaultForNew: true,
        },
      });
      assert.strictEqual(createRes.status, 201);
      const created = createRes.body.provider as Record<string, unknown>;
      assert.match(String(created.id), /^g-[0-9a-f]{8}$/);
      assert.strictEqual(created.hasClientSecret, true);
      assert.strictEqual('clientSecret' in created, false);
      assert.strictEqual(created.showOnLogin, false);
      assert.strictEqual(created.nativeGoogle, false);
      const createdId = dk.toText(created.id);
      assert.strictEqual(
        created.redirectUri,
        `https://gate.example.com/api/sso/${createdId}/callback`,
      );
      assert.deepStrictEqual(created.redirectUris, [
        `https://gate.example.com/api/sso/${createdId}/callback`,
      ]);

      // GET /api/gates/:phone/sso lists sanitized DTOs (no clientSecret, no globalProviders) and callbackBaseUrl.
      const listRes = await call('GET', `/api/gates/${GATE_P.phoneNumber}/sso`, {
        cookie: adminCookie,
      });
      assert.strictEqual(listRes.status, 200);
      assert.strictEqual((listRes.body.providers as unknown[]).length, 1);
      assert.strictEqual(listRes.body.callbackBaseUrl, 'https://gate.example.com/api/sso');
      assert.strictEqual('globalProviders' in listRes.body, false);

      // PUT preserving blank clientSecret keeps existing secret and updates name without clearing testedAt.
      await dk.markGateSsoTested(store, GATE_P.phoneNumber, String(created.id));
      const putKeep = await call('PUT', `/api/gates/${GATE_P.phoneNumber}/sso/${createdId}`, {
        cookie: adminCookie,
        body: { name: 'Oak Ridge Workspace', clientSecret: '' },
      });
      assert.strictEqual(putKeep.status, 200);
      assert.ok(
        (putKeep.body.provider as Record<string, unknown>).testedAt,
        'testedAt preserved when issuer/clientId unchanged',
      );
      const runtimeAfterKeep = await dk.getGateSsoProviderRuntime(
        store,
        GATE_P.phoneNumber,
        String(created.id),
      );
      assert.strictEqual(runtimeAfterKeep?.clientSecret, 'super-secret-gate-google');

      // PUT changing clientId without a new clientSecret is rejected (M-02).
      const putMissingSecret = await call(
        'PUT',
        `/api/gates/${GATE_P.phoneNumber}/sso/${createdId}`,
        {
          cookie: adminCookie,
          body: { clientId: 'gate-google-cid-2.apps.googleusercontent.com' },
        },
      );
      assert.strictEqual(putMissingSecret.status, 400);

      // PUT changing clientId with a new clientSecret succeeds and resets testedAt = null.
      const putReset = await call('PUT', `/api/gates/${GATE_P.phoneNumber}/sso/${createdId}`, {
        cookie: adminCookie,
        body: {
          clientId: 'gate-google-cid-2.apps.googleusercontent.com',
          clientSecret: 'super-secret-gate-google-2',
        },
      });
      assert.strictEqual(putReset.status, 200);
      assert.strictEqual((putReset.body.provider as Record<string, unknown>).testedAt, null);

      // GET /api/session unauthenticated WITHOUT ?gate= returns [] when showOnLogin=false.
      const sessGenericHidden = await call('GET', '/api/session');
      assert.strictEqual(sessGenericHidden.status, 200);
      assert.deepStrictEqual(sessGenericHidden.body.sso, []);

      // GET /api/session?gate=oak-ridge ALSO hides Gate P provider when showOnLogin=false.
      const sessSlugHidden = await call('GET', '/api/session?gate=oak-ridge');
      assert.strictEqual(sessSlugHidden.status, 200);
      assert.deepStrictEqual(
        sessSlugHidden.body.sso,
        [],
        'gate provider must be hidden on ?gate=<slug> when showOnLogin=false',
      );

      // Enable showOnLogin=true: bare GET /api/session STILL returns [] (generic hub is always email-first),
      // while ?gate=oak-ridge shows Gate P provider WITHOUT googleClientId (nativeGoogle=false)!
      const putShowOnLogin = await call(
        'PUT',
        `/api/gates/${GATE_P.phoneNumber}/sso/${createdId}`,
        {
          cookie: adminCookie,
          body: { showOnLogin: true },
        },
      );
      assert.strictEqual(putShowOnLogin.status, 200);
      assert.strictEqual(
        (putShowOnLogin.body.provider as Record<string, unknown>).showOnLogin,
        true,
      );

      const sessGenericVisible = await call('GET', '/api/session');
      assert.strictEqual(sessGenericVisible.status, 200);
      assert.deepStrictEqual(
        sessGenericVisible.body.sso,
        [],
        'bare generic hub GET /api/session must always return [] even when showOnLogin=true',
      );

      const sessSlug = await call('GET', '/api/session?gate=oak-ridge');
      assert.strictEqual(sessSlug.status, 200);
      const ssoSlug = sessSlug.body.sso as Array<Record<string, unknown>>;
      const gateBtn = ssoSlug.find((p) => p.id === created.id);
      assert.ok(gateBtn, 'gate provider shown when ?gate=<slug> matches and showOnLogin=true');
      assert.strictEqual(
        'googleClientId' in gateBtn,
        false,
        'nativeGoogle=false must omit googleClientId',
      );

      // Turn showOnLogin back to false: ?gate=oak-ridge hides it again.
      const putHideAgain = await call('PUT', `/api/gates/${GATE_P.phoneNumber}/sso/${createdId}`, {
        cookie: adminCookie,
        body: { showOnLogin: false },
      });
      assert.strictEqual(putHideAgain.status, 200);
      const sessSlugHiddenAgain = await call('GET', '/api/session?gate=oak-ridge');
      assert.strictEqual(sessSlugHiddenAgain.status, 200);
      assert.deepStrictEqual(sessSlugHiddenAgain.body.sso, []);

      // POST /api/sso/google-nonce and /api/sso/google-id-token reject gate Google provider when nativeGoogle=false!
      const nonceDenied = await call('POST', '/api/sso/google-nonce', {
        body: { provider: created.id },
      });
      assert.strictEqual(nonceDenied.status, 400);
      const idTokDenied = await call('POST', '/api/sso/google-id-token', {
        body: { provider: created.id, idToken: 'x', nonce: 'y' },
      });
      assert.strictEqual(idTokDenied.status, 400);

      // POST /api/gates/:phone/users auto-assigns defaultForNew provider (ssoMode='optional') to new staff!
      const newUserRes = await call('POST', `/api/gates/${GATE_P.phoneNumber}/users`, {
        cookie: adminCookie,
        body: {
          username: 'staff1',
          password: PW,
          email: 'staff1@oakridge.example.com',
          role: 'editor',
        },
      });
      assert.strictEqual(newUserRes.status, 201);
      await dk.run(
        store,
        "UPDATE users SET email = 'staff1@oakridge.example.com', pending_email = NULL WHERE username = 'staff1'",
      );
      const staff1Row = must(
        (newUserRes.body.users as Array<Record<string, unknown>>).find(
          (u) => u.username === 'staff1',
        ),
      );
      assert.strictEqual(staff1Row.ssoMode, 'optional');
      assert.strictEqual(staff1Row.ssoProviderId, created.id);

      // POST /api/auth/lookup & POST /api/sso/discover for staff1 return gate provider (no googleClientId) & ssoRequired=false.
      const lookupStaff = await call('POST', '/api/auth/lookup', {
        body: { identifier: 'staff1@oakridge.example.com' },
      });
      assert.strictEqual(lookupStaff.status, 200);
      assert.strictEqual(lookupStaff.body.ssoRequired, false);
      const lookupProvs = lookupStaff.body.providers as Array<Record<string, unknown>>;
      assert.strictEqual(lookupProvs.length, 1);
      const lookupProv0 = must(lookupProvs[0]);
      assert.strictEqual(lookupProv0.id, created.id);
      assert.strictEqual('googleClientId' in lookupProv0, false);

      // Resident-only user with SAME email domain (@oakridge.example.com) gets providers: [], ssoRequired: false on BOTH lookup and discover!
      await dk.createUser(store, {
        username: 'res1',
        password: PW,
        email: 'res1@oakridge.example.com',
        createdBy: 'adminp',
        mustChangePassword: false,
      });
      await dk.run(
        store,
        "UPDATE users SET email = 'res1@oakridge.example.com', pending_email = NULL WHERE username = 'res1'",
      );
      await grantResidentRole(store, GATE_P.phoneNumber, 'res1');
      const lookupRes = await call('POST', '/api/auth/lookup', {
        body: { identifier: 'res1@oakridge.example.com' },
      });
      assert.strictEqual(lookupRes.status, 200);
      assert.deepStrictEqual(lookupRes.body.providers, []);
      assert.strictEqual(lookupRes.body.ssoRequired, false);
      const discoverRes = await call('POST', '/api/sso/discover', { body: { identifier: 'res1' } });
      assert.strictEqual(discoverRes.status, 200);
      assert.deepStrictEqual(discoverRes.body, { providers: [], ssoRequired: false });

      // PUT /api/gates/:phone/users/:username rejects setting SSO on a resident (400)!
      const putResSso = await call('PUT', `/api/gates/${GATE_P.phoneNumber}/users/res1`, {
        cookie: adminCookie,
        body: { ssoMode: 'optional', ssoProviderId: created.id },
      });
      assert.strictEqual(putResSso.status, 400);

      // apply-all rejects legacy { mode } payload (400), refuses before testedAt (409), refuses without linked admin (409), then succeeds with { ssoMode } and returns users!
      const applyBadField = await call(
        'POST',
        `/api/gates/${GATE_P.phoneNumber}/sso/${createdId}/apply-all`,
        {
          cookie: adminCookie,
          body: { mode: 'required' },
        },
      );
      assert.strictEqual(applyBadField.status, 400);

      const applyBeforeTest = await call(
        'POST',
        `/api/gates/${GATE_P.phoneNumber}/sso/${createdId}/apply-all`,
        {
          cookie: adminCookie,
          body: { ssoMode: 'required' },
        },
      );
      assert.strictEqual(applyBeforeTest.status, 409);
      assert.match(String(applyBeforeTest.body.error), /Test Discovery/i);

      await dk.markGateSsoTested(store, GATE_P.phoneNumber, String(created.id));
      const applyNoAdmin = await call(
        'POST',
        `/api/gates/${GATE_P.phoneNumber}/sso/${createdId}/apply-all`,
        {
          cookie: adminCookie,
          body: { ssoMode: 'required' },
        },
      );
      assert.strictEqual(applyNoAdmin.status, 409);
      assert.match(String(applyNoAdmin.body.error), /gate admin must link/i);

      // Link adminp to provider, then apply-all(required) updates ONLY staff rows (adminp + staff1 = 2), leaving res1 untouched!
      await dk.run(
        store,
        'INSERT INTO user_identities (provider, subject, username, email, linked_at) VALUES ($1, $2, $3, $4, $5)',
        [created.id, 'sub-adminp', 'adminp', 'adminp@acme.com', new Date().toISOString()],
      );
      const applyOk = await call(
        'POST',
        `/api/gates/${GATE_P.phoneNumber}/sso/${createdId}/apply-all`,
        {
          cookie: adminCookie,
          body: { ssoMode: 'required' },
        },
      );
      assert.strictEqual(applyOk.status, 200);
      assert.strictEqual(applyOk.body.ok, true);
      assert.strictEqual(applyOk.body.updatedCount, 2);
      const appliedUsers = applyOk.body.users as Array<Record<string, unknown>>;
      assert.ok(Array.isArray(appliedUsers));
      assert.strictEqual(appliedUsers.find((u) => u.username === 'adminp')?.ssoMode, 'required');
      assert.strictEqual(appliedUsers.find((u) => u.username === 'staff1')?.ssoMode, 'required');
      assert.strictEqual(appliedUsers.find((u) => u.username === 'res1')?.ssoMode, 'off');

      // Now POST /api/sso/discover for staff1 returns ssoRequired: true!
      const discoverReq = await call('POST', '/api/sso/discover', {
        body: { identifier: 'staff1' },
      });
      assert.strictEqual(discoverReq.status, 200);
      assert.strictEqual(discoverReq.body.ssoRequired, true);

      // Downgrading staff1 to role='resident' automatically clears sso_mode='off' and sso_provider_id=NULL!
      await dk.run(
        store,
        `INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
         VALUES ($1, '101', 'staff1@oakridge.example.com', TRUE, 'staff1', 'adminp', now())`,
        [GATE_P.phoneNumber],
      );
      const downgrade = await call('PUT', `/api/gates/${GATE_P.phoneNumber}/users/staff1`, {
        cookie: adminCookie,
        body: { role: 'resident' },
      });
      assert.strictEqual(downgrade.status, 200);
      const downgradedUser = must(
        (downgrade.body.users as Array<Record<string, unknown>>).find(
          (u) => u.username === 'staff1',
        ),
      );
      assert.strictEqual(downgradedUser.role, 'resident');
      assert.strictEqual(downgradedUser.ssoMode, 'off');
      assert.strictEqual(downgradedUser.ssoProviderId, null);

      // Enabling nativeGoogle=true exposes googleClientId on discovery & allows google-nonce!
      const putNative = await call('PUT', `/api/gates/${GATE_P.phoneNumber}/sso/${createdId}`, {
        cookie: adminCookie,
        body: { nativeGoogle: true },
      });
      assert.strictEqual(putNative.status, 200);
      const discoverUnknownCorp = await call('POST', '/api/sso/discover', {
        body: { identifier: 'newperson@oakridge.example.com' },
      });
      assert.strictEqual(discoverUnknownCorp.status, 200);
      assert.strictEqual(discoverUnknownCorp.body.ssoRequired, false);
      const corpProvs = discoverUnknownCorp.body.providers as Array<Record<string, unknown>>;
      assert.strictEqual(corpProvs.length, 1);
      const corpProv0 = must(corpProvs[0]);
      assert.strictEqual(corpProv0.googleClientId, 'gate-google-cid-2.apps.googleusercontent.com');
      assert.strictEqual(corpProv0.hostedDomain, 'oakridge.example.com');
      const nonceOk = await call('POST', '/api/sso/google-nonce', {
        body: { provider: created.id },
      });
      assert.strictEqual(nonceOk.status, 200);

      // DELETE provider succeeds cleanly (adminp has password + passkey) and removes it from live registry!
      const delRes = await call('DELETE', `/api/gates/${GATE_P.phoneNumber}/sso/${createdId}`, {
        cookie: adminCookie,
      });
      assert.strictEqual(delRes.status, 200);
      assert.strictEqual(delRes.body.ok, true);
      const discoverAfterDel = await call('POST', '/api/sso/discover', {
        body: { identifier: 'newperson@oakridge.example.com' },
      });
      assert.deepStrictEqual(discoverAfterDel.body, { providers: [], ssoRequired: false });
    }),
  );

  test(
    '7. Review fixes: disable lockout guard (409), strict email_verified on gate SSO, integer maxAgeHours, disabled setUserGateSso (409), DNS-pinned fetch',
    withStore(async (store) => {
      await seedTwoGates(store);

      // 7a. maxAgeHours must be an integer (fractional float rejected with 400 on create and update).
      await assert.rejects(
        () =>
          dk.createGateSsoProvider(store, GATE_P.phoneNumber, {
            name: 'Float Age',
            issuer: 'https://idp.example.com',
            clientId: 'cid',
            clientSecret: 'sec',
            maxAgeHours: 0.5,
          }),
        (e: Error & { status?: number }) => e.status === 400,
      );
      const pDto = await dk.createGateSsoProvider(store, GATE_P.phoneNumber, {
        name: 'Acme Okta',
        issuer: 'https://idp-p.example.com',
        clientId: 'cid',
        clientSecret: 'sec',
        allowedDomains: ['acme.com'],
        maxAgeHours: 8,
      });
      await assert.rejects(
        () => dk.updateGateSsoProvider(store, GATE_P.phoneNumber, pDto.id, { maxAgeHours: 0.5 }),
        (e: Error & { status?: number }) => e.status === 400,
      );

      // 7b. email_verified: null (omitted claim) is REJECTED (403) on gate-scoped providers, while global providers stay backward-compatible.
      await dk.createUser(store, {
        username: 'unverif',
        password: PW,
        email: 'unverif@acme.com',
        createdBy: 'adminp',
        mustChangePassword: false,
      });
      await dk.run(
        store,
        "UPDATE users SET email = 'unverif@acme.com', pending_email = NULL WHERE username = 'unverif'",
      );
      await dk.grantAccess(store, GATE_P.phoneNumber, 'unverif', 'editor', 'adminp');
      await dk.setUserGateSso(store, GATE_P.phoneNumber, 'unverif', {
        ssoMode: 'optional',
        ssoProviderId: pDto.id,
      });
      const gateProv = must((await dk.loadAllEnabledGateSsoProviders(store))[0]);

      await assert.rejects(
        () =>
          dk.completeSso(
            store,
            gateProv,
            makeSigninResult({
              subject: 'sub-null-ev',
              email: 'unverif@acme.com',
              emailVerified: null,
            }),
          ),
        (e: Error & { status?: number }) => e.status === 403 && /email_verified/i.test(e.message),
        'gate-scoped provider must strictly require emailVerified === true',
      );
      // All SSO providers are gate-scoped; emailVerified === true is always required.

      // 7c. PUT disabling (enabled: false) refuses lockout (409) naming the affected user when they have zero other sign-in methods.
      const ssoOnly = await dk.createSsoUser(store, {
        email: 'lockout@acme.com',
        createdBy: `sso:${pDto.id}`,
      });
      await dk.grantAccess(store, GATE_P.phoneNumber, ssoOnly.username, 'editor', 'adminp');
      await dk.setUserGateSso(store, GATE_P.phoneNumber, ssoOnly.username, {
        ssoMode: 'required',
        ssoProviderId: pDto.id,
      });
      await dk.run(
        store,
        'INSERT INTO user_identities (provider, subject, username, email, linked_at) VALUES ($1, $2, $3, $4, $5)',
        [pDto.id, 'sub-lockout', ssoOnly.username, 'lockout@acme.com', new Date().toISOString()],
      );

      await assert.rejects(
        () => dk.updateGateSsoProvider(store, GATE_P.phoneNumber, pDto.id, { enabled: false }),
        (e: Error & { status?: number }) =>
          e.status === 409 &&
          e.message.includes(ssoOnly.username) &&
          /no remaining sign-in method/i.test(e.message),
        'disabling provider must refuse locking out SSO-only user',
      );
      // Once user sets a password, disabling succeeds.
      await dk.setPassword(store, ssoOnly.username, PW);
      const disabled = await dk.updateGateSsoProvider(store, GATE_P.phoneNumber, pDto.id, {
        enabled: false,
      });
      assert.strictEqual(disabled.enabled, false);

      // 7d. setUserGateSso rejects assigning a disabled provider (409), while clearing to 'off' still succeeds.
      await assert.rejects(
        () =>
          dk.setUserGateSso(store, GATE_P.phoneNumber, 'unverif', {
            ssoMode: 'optional',
            ssoProviderId: pDto.id,
          }),
        (e: Error & { status?: number }) =>
          e.status === 409 &&
          e.message === 'Enable this SSO provider before assigning it to staff.',
      );
      await dk.setUserGateSso(store, GATE_P.phoneNumber, 'unverif', {
        ssoMode: 'off',
        ssoProviderId: null,
      });

      // 7e. createSafeOidcFetch pins resolved IP in Node http/https lookup callback (no second DNS lookup / TOCTOU) and preserves Host header.
      let receivedHost = '';
      const mockSrv = http.createServer((req, res) => {
        receivedHost = String(req.headers.host || '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      const mockPort = await new Promise<number>((resolve) => {
        mockSrv.listen(0, '127.0.0.1', () => resolve((mockSrv.address() as net.AddressInfo).port));
      });
      try {
        let lookups = 0;
        const singleLookup: dk.DnsLookupFn = async () => {
          lookups++;
          if (lookups > 1) throw new Error('unexpected second DNS lookup');
          return [{ address: '127.0.0.1', family: 4 }];
        };
        const pinnedFetch = dk.createSafeOidcFetch({ allowLocal: true, dnsLookup: singleLookup });
        const res = await pinnedFetch(`http://localhost:${mockPort}/check`);
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(await res.json(), { ok: true });
        assert.strictEqual(
          lookups,
          1,
          'DNS lookup must run exactly once and pin IP into socket lookup',
        );
        assert.strictEqual(
          receivedHost,
          `localhost:${mockPort}`,
          'Host header must preserve original hostname:port',
        );
      } finally {
        await new Promise<void>((resolve) => mockSrv.close(() => resolve()));
      }
    }),
  );

  test('8. HTTP POST /api/gates/:phone/sso/:id/test returns 200 on pass & fail, 400 on bad ID, 404 on missing provider; HTTP PUT lockout guard', async () => {
    let failDiscovery = false;
    const mockFetch = (async (url: string | URL | Request) => {
      const href = urlText(url);
      if (failDiscovery) return new Response('upstream failure', { status: 503 });
      if (href.endsWith('/.well-known/openid-configuration')) {
        return new Response(
          JSON.stringify({
            issuer: 'https://oidc-test.example.com',
            authorization_endpoint: 'https://oidc-test.example.com/authorize',
            token_endpoint: 'https://oidc-test.example.com/token',
            jwks_uri: 'https://oidc-test.example.com/jwks.json',
            claims_supported: ['sub', 'email', 'auth_time'],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (href === 'https://oidc-test.example.com/jwks.json') {
        return new Response(
          JSON.stringify({
            keys: [
              { kty: 'RSA', kid: 'k1' },
              { kty: 'RSA', kid: 'k2' },
            ],
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    await withServer(
      {
        ssoFlowsOptions: {
          customFetch: mockFetch,
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        },
      },
      async ({ store, call, sessionCookieFor }) => {
        await seedTwoGates(store);
        const adminCookie = await sessionCookieFor('adminp', { strong: true });

        // Bad ID returns 400; valid format missing ID returns 404.
        const badIdRes = await call('POST', `/api/gates/${GATE_P.phoneNumber}/sso/not-an-id/test`, {
          cookie: adminCookie,
          body: {},
        });
        assert.strictEqual(badIdRes.status, 400);
        const missingRes = await call(
          'POST',
          `/api/gates/${GATE_P.phoneNumber}/sso/g-00000000/test`,
          { cookie: adminCookie, body: {} },
        );
        assert.strictEqual(missingRes.status, 404);

        // Create provider (also verify maxAgeHours float rejected over HTTP with 400).
        const badFloat = await call('POST', `/api/gates/${GATE_P.phoneNumber}/sso`, {
          cookie: adminCookie,
          body: {
            name: 'Float',
            issuer: 'https://oidc-test.example.com',
            clientId: 'cid',
            clientSecret: 'sec',
            maxAgeHours: 0.5,
          },
        });
        assert.strictEqual(badFloat.status, 400);

        const createdRes = await call('POST', `/api/gates/${GATE_P.phoneNumber}/sso`, {
          cookie: adminCookie,
          body: {
            name: 'Test IdP',
            issuer: 'https://oidc-test.example.com',
            clientId: 'cid',
            clientSecret: 'sec',
          },
        });
        assert.strictEqual(createdRes.status, 201);
        const provId = String((createdRes.body.provider as Record<string, unknown>).id);

        // Discovery failure returns 200 { ok: false, error } and leaves testedAt null.
        failDiscovery = true;
        const failRes = await call('POST', `/api/gates/${GATE_P.phoneNumber}/sso/${provId}/test`, {
          cookie: adminCookie,
          body: {},
        });
        assert.strictEqual(failRes.status, 200);
        assert.strictEqual(failRes.body.ok, false);
        assert.match(String(failRes.body.error), /503/);
        const afterFail = await dk.getGateSsoProvider(store, GATE_P.phoneNumber, provId);
        assert.strictEqual(afterFail?.testedAt, null);

        // Discovery pass returns 200 { ok: true, issuerMatch: true, jwksCount: 2, ..., testedAt }.
        failDiscovery = false;
        const passRes = await call('POST', `/api/gates/${GATE_P.phoneNumber}/sso/${provId}/test`, {
          cookie: adminCookie,
          body: {},
        });
        assert.strictEqual(passRes.status, 200);
        assert.strictEqual(passRes.body.ok, true);
        assert.strictEqual(passRes.body.issuerMatch, true);
        assert.strictEqual(passRes.body.issuer, 'https://oidc-test.example.com');
        assert.strictEqual(
          passRes.body.authorizationEndpoint,
          'https://oidc-test.example.com/authorize',
        );
        assert.strictEqual(passRes.body.tokenEndpoint, 'https://oidc-test.example.com/token');
        assert.strictEqual(passRes.body.jwksUri, 'https://oidc-test.example.com/jwks.json');
        assert.strictEqual(passRes.body.jwksCount, 2);
        assert.strictEqual(passRes.body.supportsAuthTime, true);
        assert.ok(typeof passRes.body.testedAt === 'string' && passRes.body.testedAt.length > 0);

        // HTTP PUT disabling provider refuses lockout (409) when SSO-only user has no other sign-in method.
        const ssoUser = await dk.createSsoUser(store, {
          email: 'http-sso-only@acme.com',
          createdBy: `sso:${provId}`,
        });
        await dk.grantAccess(store, GATE_P.phoneNumber, ssoUser.username, 'editor', 'adminp');
        await dk.run(
          store,
          'INSERT INTO user_identities (provider, subject, username, email, linked_at) VALUES ($1, $2, $3, $4, $5)',
          [
            provId,
            'sub-http-sso',
            ssoUser.username,
            'http-sso-only@acme.com',
            new Date().toISOString(),
          ],
        );
        const disableRefused = await call('PUT', `/api/gates/${GATE_P.phoneNumber}/sso/${provId}`, {
          cookie: adminCookie,
          body: { enabled: false },
        });
        assert.strictEqual(disableRefused.status, 409);
        assert.ok(String(disableRefused.body.error).includes(ssoUser.username));
      },
    )();
  });

  test(
    '9. discoverStaffSso step 1c matches empty allowedDomains for gate staff only, never unknown identifiers or residents',
    withStore(async (store) => {
      await seedTwoGates(store);

      // Gate P has an unrestricted-domain provider (allowedDomains: []) and a restricted-domain provider.
      const openProv = await dk.createGateSsoProvider(store, GATE_P.phoneNumber, {
        name: 'Oak Ridge Open OIDC',
        issuer: 'https://open-oidc.example.com',
        clientId: 'open-cid',
        clientSecret: 'open-sec',
        allowedDomains: [],
        defaultForNew: false,
      });
      const restrictedProv = await dk.createGateSsoProvider(store, GATE_P.phoneNumber, {
        name: 'Oak Ridge Restricted OIDC',
        issuer: 'https://restricted-oidc.example.com',
        clientId: 'res-cid',
        clientSecret: 'res-sec',
        allowedDomains: ['corp.oakridge.example'],
        defaultForNew: false,
      });

      // Staff on Gate P with NO confirmed email and NO explicit gate_access.sso_provider_id.
      await dk.createUser(store, {
        username: 'staffnoemail',
        password: 'Password1234!',
        createdBy: 'adminp',
        mustChangePassword: false,
      });
      await dk.grantAccess(store, GATE_P.phoneNumber, 'staffnoemail', 'editor', 'adminp');

      // Staff on Gate P with a non-matching email domain (gmail.example) and no explicit SSO assignment.
      await dk.createUser(store, {
        username: 'staffgmail',
        password: 'Password1234!',
        email: 'staffgmail@gmail.example',
        createdBy: 'adminp',
        mustChangePassword: false,
      });
      await dk.run(
        store,
        "UPDATE users SET email = 'staffgmail@gmail.example', pending_email = NULL WHERE username = 'staffgmail'",
      );
      await dk.grantAccess(store, GATE_P.phoneNumber, 'staffgmail', 'editor', 'adminp');

      // Staff on Gate P with a matching restricted email domain.
      await dk.createUser(store, {
        username: 'staffcorp',
        password: 'Password1234!',
        email: 'staffcorp@corp.oakridge.example',
        createdBy: 'adminp',
        mustChangePassword: false,
      });
      await dk.run(
        store,
        "UPDATE users SET email = 'staffcorp@corp.oakridge.example', pending_email = NULL WHERE username = 'staffcorp'",
      );
      await dk.grantAccess(store, GATE_P.phoneNumber, 'staffcorp', 'editor', 'adminp');

      // Resident-only user on Gate P.
      await dk.createUser(store, {
        username: 'resonly',
        password: 'Password1234!',
        email: 'resonly@corp.oakridge.example',
        createdBy: 'adminp',
        mustChangePassword: false,
      });
      await dk.run(
        store,
        "UPDATE users SET email = 'resonly@corp.oakridge.example', pending_email = NULL WHERE username = 'resonly'",
      );
      await grantResidentRole(store, GATE_P.phoneNumber, 'resonly');

      const allProviders = await dk.loadAllEnabledGateSsoProviders(store);

      // Matched staff without email discovers the open (allowedDomains: []) provider on their gate, not the restricted one.
      const noEmailRes = await dk.discoverStaffSso(store, 'staffnoemail', allProviders);
      assert.deepStrictEqual(
        noEmailRes.providers.map((p) => p.id),
        [openProv.id],
      );
      assert.strictEqual(noEmailRes.ssoRequired, false);

      // Matched staff with unrelated email domain discovers the open provider on their gate, not the restricted one.
      const gmailRes = await dk.discoverStaffSso(store, 'staffgmail@gmail.example', allProviders);
      assert.deepStrictEqual(
        gmailRes.providers.map((p) => p.id),
        [openProv.id],
      );
      assert.strictEqual(gmailRes.ssoRequired, false);

      // Matched staff with matching corporate domain discovers BOTH the open and restricted providers on their gate.
      const corpRes = await dk.discoverStaffSso(
        store,
        'staffcorp@corp.oakridge.example',
        allProviders,
      );
      assert.deepStrictEqual(
        new Set(corpRes.providers.map((p) => p.id)),
        new Set([openProv.id, restrictedProv.id]),
      );

      // Staff on Gate Q (different gate) NEVER discovers Gate P's open or restricted providers.
      const otherGateRes = await dk.discoverStaffSso(store, 'adminq', allProviders);
      assert.deepStrictEqual(otherGateRes, { providers: [], ssoRequired: false });

      // Resident-only user on Gate P ALWAYS gets empty providers.
      const residentRes = await dk.discoverStaffSso(
        store,
        'resonly@corp.oakridge.example',
        allProviders,
      );
      assert.deepStrictEqual(residentRes, { providers: [], ssoRequired: false });

      // Unknown email identifier NEVER matches an allowedDomains: [] provider (step 2 stays strictly allowedDomains.includes(domain)).
      const unknownOther = await dk.discoverStaffSso(
        store,
        'stranger@somewhere.example',
        allProviders,
      );
      assert.deepStrictEqual(unknownOther, { providers: [], ssoRequired: false });

      // Unknown email matching restrictedProv.allowedDomains ONLY matches restrictedProv (not openProv).
      const unknownCorp = await dk.discoverStaffSso(
        store,
        'stranger@corp.oakridge.example',
        allProviders,
      );
      assert.deepStrictEqual(
        unknownCorp.providers.map((p) => p.id),
        [restrictedProv.id],
      );
      assert.strictEqual(unknownCorp.ssoRequired, false);
    }),
  );

  test(
    '10. allowedDomains accepts consecutive-hyphen and xn-- DNS labels',
    withStore(async (store) => {
      await seedTwoGates(store);
      const created = await dk.createGateSsoProvider(store, GATE_P.phoneNumber, {
        name: 'IDN OIDC',
        issuer: 'https://idn-oidc.example.com',
        clientId: 'idn-cid',
        clientSecret: 'idn-sec',
        allowedDomains: ['a--b.example.com', 'xn--bcher-kva.example.com'],
        defaultForNew: false,
      });
      assert.deepStrictEqual(created.allowedDomains, [
        'a--b.example.com',
        'xn--bcher-kva.example.com',
      ]);
    }),
  );
});
