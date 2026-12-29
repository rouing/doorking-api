// Phase 1 tests: per-gate custom domain binding, DNS verification, internal endpoints,
// dynamic Host/Origin/WebAuthn/SSO scoping, host-based Sign-In branding, and per-gate email URLs.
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
const GATE_A = {
  phoneNumber: '5550100',
  masterCode: '1234',
  dksUser: 'DKS1',
  dksPassword: 'pw1',
  systemFamily: 'series30' as const,
};
const GATE_B = {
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

function dnsNotFound(code: 'ENODATA' | 'ENOTFOUND' = 'ENODATA'): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

interface MockDnsRecords {
  cname?: Record<string, string[]>;
  a?: Record<string, string[]>;
  aaaa?: Record<string, string[]>;
  txt?: Record<string, string[][]>;
}

function makeMockResolver(records: MockDnsRecords): dk.DomainDnsResolver {
  const norm = (h: string) => h.trim().toLowerCase().replace(/\.+$/, '');
  return {
    async resolveCname(hostname: string): Promise<string[]> {
      const hit = records.cname?.[norm(hostname)];
      if (!hit) throw dnsNotFound('ENODATA');
      return hit;
    },
    async resolve4(hostname: string): Promise<string[]> {
      const hit = records.a?.[norm(hostname)];
      if (!hit) throw dnsNotFound('ENODATA');
      return hit;
    },
    async resolve6(hostname: string): Promise<string[]> {
      const hit = records.aaaa?.[norm(hostname)];
      if (!hit) throw dnsNotFound('ENODATA');
      return hit;
    },
    async resolveTxt(hostname: string): Promise<string[][]> {
      const hit = records.txt?.[norm(hostname)];
      if (!hit) throw dnsNotFound('ENOTFOUND');
      return hit;
    },
  };
}

function withStore(fn: (store: dk.Store) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-dom-store-'));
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

async function seedTwoGates(store: dk.Store) {
  await dk.createUser(store, {
    username: 'admina',
    password: PW,
    email: 'admina@oakridge.org',
    createdBy: 'setup',
    mustChangePassword: false,
  });
  await dk.createUser(store, {
    username: 'adminb',
    password: PW,
    email: 'adminb@pinecrest.org',
    createdBy: 'setup',
    mustChangePassword: false,
  });
  await dk.createUser(store, {
    username: 'both',
    password: PW,
    email: 'both@example.org',
    createdBy: 'setup',
    mustChangePassword: false,
  });
  await dk.registerGate(store, GATE_A, 'admina');
  await dk.registerGate(store, GATE_B, 'adminb');
  await dk.grantAccess(store, GATE_A.phoneNumber, 'both', 'editor', 'admina');
  await dk.grantAccess(store, GATE_B.phoneNumber, 'both', 'editor', 'adminb');
  await dk.run(
    store,
    "UPDATE users SET email = 'admina@oakridge.org', pending_email = NULL WHERE username = 'admina'",
  );
  await dk.run(
    store,
    "UPDATE users SET email = 'adminb@pinecrest.org', pending_email = NULL WHERE username = 'adminb'",
  );
  await dk.run(
    store,
    "UPDATE users SET email = 'both@example.org', pending_email = NULL WHERE username = 'both'",
  );
}

function withServer(
  opts: {
    customDomains?: Partial<dk.CustomDomainsConfig>;
    internalHosts?: string[];
    domainResolver?: dk.DomainDnsResolver;
    sentEmails?: Array<{ to: string; subject: string; text: string; html?: string }>;
  },
  fn: (ctx: {
    app: Application;
    store: dk.Store;
    port: number;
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
    sessionCookieFor: (username: string, sOpts?: { strong?: boolean }) => Promise<string>;
  }) => Promise<void>,
) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-dom-app-'));
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const port = await freePort();
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        server: {
          port,
          publicHost: 'hub.example.com',
          internalHosts: opts.internalHosts ?? ['api:8080'],
          customDomains: {
            enabled: true,
            cnameTarget: 'hub.example.com',
            aTargets: ['203.0.113.10', '2001:db8::1'],
            requireTxt: true,
            ...opts.customDomains,
          },
        },
        paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      }),
      { mode: 0o600 },
    );
    const config = dk.loadConfig({ file, env: {}, args: [] });
    const mailer: dk.Mailer | null = opts.sentEmails
      ? {
          async sendMail(msg) {
            must(opts.sentEmails).push({
              to: msg.to,
              subject: msg.subject,
              text: msg.text,
              html: msg.html,
            });
          },
        }
      : null;
    const app = new Application({
      config,
      cameras: dk.createCameraRunner({}),
      storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
      mailer,
      ...(opts.domainResolver ? { domainResolver: opts.domainResolver } : {}),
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
          Host: 'hub.example.com',
          ...reqOpts.headers,
        };
        if (!('Origin' in headers) && !('origin' in headers) && method !== 'GET') {
          headers.Origin = `https://${String(headers.Host).replace(/:\d+$/, '')}`;
        }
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
      await fn({ app, store, port, call, sessionCookieFor });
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

describe('Phase 1: Per-Gate Custom Domains', () => {
  test('1. FQDN normalization, IDN/punycode rejection, IP literals, reserved suffixes, and reserved host + subdomain denylist', () => {
    const reserved = ['hub.example.org', 'legacy.example.net'];

    assert.strictEqual(
      dk.normalizeCustomDomain('  Gate.OakRidge.ORG.  ', reserved),
      'gate.oakridge.org',
    );
    assert.strictEqual(
      dk.normalizeCustomDomain('hoa-1.sub.community.co.uk', reserved),
      'hoa-1.sub.community.co.uk',
    );
    assert.strictEqual(dk.normalizeCustomDomain('a1.b2.com', reserved), 'a1.b2.com');
    assert.strictEqual(
      dk.normalizeCustomDomain('gate--east.example.org', reserved),
      'gate--east.example.org',
    );

    const invalidInputs: unknown[] = [
      '',
      '   ',
      null,
      123,
      'singlelabel',
      'https://gate.oakridge.org',
      'gate.oakridge.org/path',
      'gate.oakridge.org:443',
      'gate oakridge.org',
      '_bad.oakridge.org',
      '-bad.oakridge.org',
      'bad-.oakridge.org',
      'a..b.org',
      '192.0.2.10',
      '2001:db8::1',
      '[::1]',
      'gäte.oakridge.org',
      'xn--bcher-kva.org',
      'sub.xn--80ak6aa92e.com',
      `${'a'.repeat(64)}.example.org`,
      `${'a'.repeat(50)}.${'b'.repeat(50)}.${'c'.repeat(50)}.${'d'.repeat(50)}.${'e'.repeat(50)}.org`,
      // Reserved suffixes
      'localhost',
      'gate.localhost',
      'gate.local',
      'api.internal',
      '1.0.0.127.in-addr.arpa',
      'router.home.arpa',
      'site.example',
      'site.invalid',
      'site.test',
      // Reserved hosts & their subdomains
      'hub.example.org',
      'HUB.EXAMPLE.ORG.',
      'sub.hub.example.org',
      'deep.sub.hub.example.org',
      'legacy.example.net',
      'foo.legacy.example.net',
    ];

    for (const raw of invalidInputs) {
      assert.throws(
        () => dk.normalizeCustomDomain(raw, reserved),
        (err: Error & { status?: number }) => err.status === 400,
        `expected 400 for ${JSON.stringify(raw)}`,
      );
    }

    for (const punycode of ['xn--bcher-kva.org', 'sub.xn--80ak6aa92e.com']) {
      assert.throws(
        () => dk.normalizeCustomDomain(punycode, reserved),
        (err: Error & { status?: number }) =>
          err.status === 400 &&
          err.message === 'Punycode (xn--) internationalized domains are not allowed',
        `expected punycode error for ${punycode}`,
      );
    }
  });

  test(
    '2. Anti-squatting: competing pending claims, first-to-verify wins & cleans loser, verified domain rejects 409, expiry sweep',
    withStore(async (store) => {
      await seedTwoGates(store);
      const cfg: dk.CustomDomainsConfig = {
        enabled: true,
        cnameTarget: 'hub.example.com',
        aTargets: ['203.0.113.10'],
        requireTxt: true,
      };

      // Both Gate A and Gate B can stage the same pending domain without locking out the legitimate owner.
      const a1 = await dk.setGateDomain(
        store,
        GATE_A.phoneNumber,
        'gate.hoa.org',
        ['hub.example.com'],
        cfg,
      );
      assert.strictEqual(a1.domain?.status, 'pending');
      assert.strictEqual(a1.expected.txtName, '_doorking-verify.gate.hoa.org');
      assert.ok(a1.expected.txtValue?.startsWith('doorking-verify='));

      // Re-saving the SAME pending domain preserves its verification token.
      const a1Same = await dk.setGateDomain(
        store,
        GATE_A.phoneNumber,
        'GATE.HOA.ORG.',
        ['hub.example.com'],
        cfg,
      );
      assert.strictEqual(a1Same.expected.txtValue, a1.expected.txtValue);

      const b1 = await dk.setGateDomain(
        store,
        GATE_B.phoneNumber,
        'gate.hoa.org',
        ['hub.example.com'],
        cfg,
      );
      assert.strictEqual(b1.domain?.status, 'pending');
      assert.notStrictEqual(
        b1.expected.txtValue,
        a1.expected.txtValue,
        'distinct gates get distinct TXT tokens',
      );

      // Gate A verifies first (with Gate A's TXT token) -> promoted to verified, Gate B's pending claim is deleted!
      const resolver = makeMockResolver({
        cname: { 'gate.hoa.org': ['hub.example.com'] },
        txt: { '_doorking-verify.gate.hoa.org': [[must(a1.expected.txtValue)]] },
      });
      const verifiedA = await dk.verifyGateDomain(store, GATE_A.phoneNumber, cfg, resolver);
      assert.strictEqual(verifiedA.ok, true);
      assert.strictEqual(verifiedA.domain?.status, 'verified');
      assert.strictEqual(verifiedA.domain?.recordType, 'cname');
      assert.ok(verifiedA.domain?.verifiedAt);

      // F2: Re-saving the SAME already-verified domain is an idempotent no-op (keeps verified status, verifiedAt, token).
      const a1Idempotent = await dk.setGateDomain(
        store,
        GATE_A.phoneNumber,
        'GATE.HOA.ORG.',
        ['hub.example.com'],
        cfg,
      );
      assert.strictEqual(a1Idempotent.domain?.status, 'verified');
      assert.strictEqual(a1Idempotent.domain?.verifiedAt, verifiedA.domain?.verifiedAt);
      assert.strictEqual(a1Idempotent.domain?.recordType, 'cname');
      assert.strictEqual(a1Idempotent.expected.txtValue, a1.expected.txtValue);

      // Gate B's competing pending claim was evicted upon Gate A verification.
      const bAfter = await dk.getGateDomain(store, GATE_B.phoneNumber, cfg);
      assert.strictEqual(bAfter.domain, null);

      // Gate B trying to claim the verified domain now fails with 409.
      await assert.rejects(
        () => dk.setGateDomain(store, GATE_B.phoneNumber, 'gate.hoa.org', ['hub.example.com'], cfg),
        (err: Error & { status?: number }) => err.status === 409,
      );

      // Changing Gate A from verified to a new domain resets status to pending with a fresh TXT token.
      const a2 = await dk.setGateDomain(
        store,
        GATE_A.phoneNumber,
        'portal.hoa.org',
        ['hub.example.com'],
        cfg,
      );
      assert.strictEqual(a2.domain?.status, 'pending');
      assert.notStrictEqual(a2.expected.txtValue, a1.expected.txtValue);

      // Expired pending sweep removes stale pending domains (> 7 days based on created_at) while keeping fresh pending domains.
      await dk.setGateDomain(store, GATE_B.phoneNumber, 'stale.hoa.org', ['hub.example.com'], cfg);
      await dk.run(
        store,
        "UPDATE gate_domains SET created_at = now() - interval '8 days' WHERE phone = $1",
        [GATE_B.phoneNumber],
      );
      const swept = await dk.sweepExpiredPendingDomains(store);
      assert.strictEqual(swept, 1);
      assert.strictEqual((await dk.getGateDomain(store, GATE_B.phoneNumber, cfg)).domain, null);
      assert.strictEqual(
        (await dk.getGateDomain(store, GATE_A.phoneNumber, cfg)).domain?.domain,
        'portal.hoa.org',
      );
    }),
  );

  test(
    '3. DNS verification: CNAME chain, A/AAAA strict subset, stray AAAA & proxy diagnostics, chunked TXT, requireTxt on/off',
    withStore(async (store) => {
      await seedTwoGates(store);
      const cfgTxtOn: dk.CustomDomainsConfig = {
        enabled: true,
        cnameTarget: 'hub.example.com',
        aTargets: ['203.0.113.10', '2001:db8::1'],
        requireTxt: true,
      };
      const cfgTxtOff: dk.CustomDomainsConfig = { ...cfgTxtOn, requireTxt: false };

      const set = await dk.setGateDomain(
        store,
        GATE_A.phoneNumber,
        'gate.oakridge.org',
        ['hub.example.com'],
        cfgTxtOn,
      );
      const tok = must(set.expected.txtValue);

      // 3a. Multi-hop CNAME chain + chunked TXT record succeeds.
      const cnameRes = await dk.verifyGateDomain(
        store,
        GATE_A.phoneNumber,
        cfgTxtOn,
        makeMockResolver({
          cname: {
            'gate.oakridge.org': ['alias1.oakridge.org.'],
            'alias1.oakridge.org': ['HUB.EXAMPLE.COM.'],
          },
          txt: {
            '_doorking-verify.gate.oakridge.org': [[tok.slice(0, 16), tok.slice(16)]],
          },
        }),
      );
      assert.strictEqual(cnameRes.ok, true);
      assert.strictEqual(cnameRes.domain?.recordType, 'cname');

      // Reset to pending for A/AAAA tests.
      await dk.setGateDomain(
        store,
        GATE_A.phoneNumber,
        'apex.oakridge.org',
        ['hub.example.com'],
        cfgTxtOn,
      );
      const apexTok = must(
        (await dk.getGateDomain(store, GATE_A.phoneNumber, cfgTxtOn)).expected.txtValue,
      );

      // 3b. Missing TXT fails when requireTxt=true.
      const noTxt = await dk.verifyGateDomain(
        store,
        GATE_A.phoneNumber,
        cfgTxtOn,
        makeMockResolver({
          a: { 'apex.oakridge.org': ['203.0.113.10'] },
        }),
      );
      assert.strictEqual(noTxt.ok, false);
      assert.match(noTxt.error || '', /TXT record/i);
      assert.ok(noTxt.domain?.lastCheckedAt);
      assert.strictEqual(noTxt.domain?.status, 'pending');

      // 3c. Stray AAAA pointing elsewhere while A matches fails with explicit AAAA diagnostic!
      const strayAaaa = await dk.verifyGateDomain(
        store,
        GATE_A.phoneNumber,
        cfgTxtOff,
        makeMockResolver({
          a: { 'apex.oakridge.org': ['203.0.113.10'] },
          aaaa: { 'apex.oakridge.org': ['2606:4700::1111'] },
        }),
      );
      assert.strictEqual(strayAaaa.ok, false);
      assert.match(strayAaaa.error || '', /AAAA/i);
      assert.match(strayAaaa.error || '', /2606:4700::1111/);

      // 3d. Proxied / mismatched IPv4 produces Cloudflare DNS-only diagnostic.
      const proxied = await dk.verifyGateDomain(
        store,
        GATE_A.phoneNumber,
        cfgTxtOff,
        makeMockResolver({
          a: { 'apex.oakridge.org': ['104.21.55.12'] },
        }),
      );
      assert.strictEqual(proxied.ok, false);
      assert.match(proxied.error || '', /104\.21\.55\.12/);
      assert.match(proxied.error || '', /DNS only/i);

      // 3e. Matching A + IPv6 (uncompressed form normalized) with requireTxt=false succeeds without TXT!
      const aBoth = await dk.verifyGateDomain(
        store,
        GATE_A.phoneNumber,
        cfgTxtOff,
        makeMockResolver({
          a: { 'apex.oakridge.org': ['203.0.113.10'] },
          aaaa: { 'apex.oakridge.org': ['2001:0db8:0000:0000:0000:0000:0000:0001'] },
        }),
      );
      assert.strictEqual(aBoth.ok, true);
      assert.strictEqual(aBoth.domain?.recordType, 'a');
      assert.strictEqual(aBoth.domain?.status, 'verified');

      // 3f. With requireTxt=true and exact TXT token, A record also succeeds.
      await dk.setGateDomain(
        store,
        GATE_A.phoneNumber,
        'apex2.oakridge.org',
        ['hub.example.com'],
        cfgTxtOn,
      );
      const apex2Tok = must(
        (await dk.getGateDomain(store, GATE_A.phoneNumber, cfgTxtOn)).expected.txtValue,
      );
      const aWithTxt = await dk.verifyGateDomain(
        store,
        GATE_A.phoneNumber,
        cfgTxtOn,
        makeMockResolver({
          a: { 'apex2.oakridge.org': ['203.0.113.10'] },
          txt: { '_doorking-verify.apex2.oakridge.org': [[apex2Tok]] },
        }),
      );
      assert.strictEqual(aWithTxt.ok, true);
      assert.strictEqual(aWithTxt.domain?.recordType, 'a');
      assert.ok(apexTok.startsWith('doorking-verify='));
    }),
  );

  test('4. Full HTTP integration: CRUD, step-up, /internal/* guards, dynamic Host/Origin/RP/redirectUris, host-scoped branding & SSO, per-gate email URLs, delete eviction', async () => {
    const dnsState: MockDnsRecords = { cname: {}, a: {}, aaaa: {}, txt: {} };
    const sentEmails: Array<{ to: string; subject: string; text: string; html?: string }> = [];

    await withServer(
      {
        customDomains: {
          enabled: true,
          cnameTarget: 'hub.example.com',
          aTargets: ['203.0.113.10'],
          requireTxt: true,
        },
        internalHosts: ['api:8080'],
        domainResolver: makeMockResolver(dnsState),
        sentEmails,
      },
      async ({ store, port, call, sessionCookieFor }) => {
        await seedTwoGates(store);
        const adminACookie = await sessionCookieFor('admina', { strong: true });
        const adminBCookie = await sessionCookieFor('adminb', { strong: true });
        const weakACookie = await sessionCookieFor('admina', { strong: false });

        // Add passkey to admina so step-up enforcement triggers on weak sessions.
        await dk.run(
          store,
          `INSERT INTO passkeys (id, username, rp_id, name, public_key, counter, transports, device_type, backed_up, created_at)
           VALUES ('pk-dom', 'admina', 'hub.example.com', 'Key', $1, 0, '[]', 'singleDevice', false, now())`,
          [Buffer.from([1, 2, 3])],
        );

        // Upload branding + slug for Gate A; create SSO provider A (showOnLogin=false) on Gate A and SSO provider B (showOnLogin=true) on Gate B.
        const logoRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/logo`, {
          cookie: adminACookie,
          body: {
            data: VALID_PNG_1X1.toString('base64'),
            contentType: 'image/png',
            logoMode: 'with_name',
            slug: 'oak-ridge',
          },
        });
        assert.strictEqual(logoRes.status, 200);

        const ssoARes = await call('POST', `/api/gates/${GATE_A.phoneNumber}/sso`, {
          cookie: adminACookie,
          body: {
            name: 'Oak Ridge SSO',
            issuer: 'https://accounts.google.com',
            clientId: 'oak-cid.apps.googleusercontent.com',
            clientSecret: 'oak-secret',
            allowedDomains: ['oakridge.org'],
            showOnLogin: false,
            nativeGoogle: true,
          },
        });
        assert.strictEqual(ssoARes.status, 201);
        const provAId = String((ssoARes.body.provider as Record<string, unknown>).id);

        const ssoBRes = await call('POST', `/api/gates/${GATE_B.phoneNumber}/sso`, {
          cookie: adminBCookie,
          body: {
            name: 'Pine Crest SSO',
            issuer: 'https://accounts.google.com',
            clientId: 'pine-cid.apps.googleusercontent.com',
            clientSecret: 'pine-secret',
            allowedDomains: ['pinecrest.org'],
            showOnLogin: true,
            nativeGoogle: true,
          },
        });
        assert.strictEqual(ssoBRes.status, 201);
        const provBId = String((ssoBRes.body.provider as Record<string, unknown>).id);

        // Step-up check: GET /domain works with weak session; PUT /domain requires step-up.
        const getWeak = await call('GET', `/api/gates/${GATE_A.phoneNumber}/domain`, {
          cookie: weakACookie,
        });
        assert.strictEqual(getWeak.status, 200);
        assert.strictEqual(getWeak.body.enabled, true);
        assert.strictEqual(getWeak.body.domain, null);

        const putWeak = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/domain`, {
          cookie: weakACookie,
          body: { domain: 'gate.oakridge.org' },
        });
        assert.strictEqual(putWeak.status, 403);
        assert.strictEqual(putWeak.body.stepUp, true);

        // Set pending custom domain on Gate A.
        const setRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/domain`, {
          cookie: adminACookie,
          body: { domain: 'Gate.OakRidge.org.' },
        });
        assert.strictEqual(setRes.status, 200);
        const expected = setRes.body.expected as Record<string, unknown>;
        assert.strictEqual(
          (setRes.body.domain as Record<string, unknown>).domain,
          'gate.oakridge.org',
        );
        assert.strictEqual((setRes.body.domain as Record<string, unknown>).status, 'pending');

        // Before verification: custom domain Host is rejected (403) and /internal/caddy/ask rejects it (403).
        const preHost = await call('GET', '/api/session', {
          headers: { Host: 'gate.oakridge.org' },
        });
        assert.strictEqual(preHost.status, 403);

        const askPending = await call('GET', '/internal/caddy/ask?domain=gate.oakridge.org', {
          headers: { Host: `127.0.0.1:${port}` },
        });
        assert.strictEqual(askPending.status, 403);

        // /internal/caddy/ask allows static PUBLIC_HOST on internal Host (`api:8080`) and refuses spoofed X-Forwarded-For or public Host!
        const askHub = await call('GET', '/internal/caddy/ask?domain=HUB.EXAMPLE.COM.', {
          headers: { Host: 'api:8080' },
        });
        assert.strictEqual(askHub.status, 200);

        const askForwarded = await call('GET', '/internal/caddy/ask?domain=hub.example.com', {
          headers: { Host: 'api:8080', 'X-Forwarded-For': '1.2.3.4' },
        });
        assert.strictEqual(askForwarded.status, 403);

        const askPublicHost = await call('GET', '/internal/caddy/ask?domain=hub.example.com', {
          headers: { Host: 'hub.example.com' },
        });
        assert.strictEqual(askPublicHost.status, 403);

        // Populate mock DNS + TXT and verify Gate A's custom domain!
        must(dnsState.cname)['gate.oakridge.org'] = ['hub.example.com'];
        must(dnsState.txt)['_doorking-verify.gate.oakridge.org'] = [[dk.toText(expected.txtValue)]];

        const verRes = await call('POST', `/api/gates/${GATE_A.phoneNumber}/domain/verify`, {
          cookie: adminACookie,
          body: {},
        });
        assert.strictEqual(verRes.status, 200);
        assert.strictEqual(verRes.body.ok, true);
        assert.strictEqual((verRes.body.domain as Record<string, unknown>).status, 'verified');

        // Immediately after verify (zero restart!): /internal/caddy/ask & /internal/allowed-hosts reflect it!
        const askVerified = await call('GET', '/internal/caddy/ask?domain=gate.oakridge.org', {
          headers: { Host: 'api:8080' },
        });
        assert.strictEqual(askVerified.status, 200);

        const allowedRes = await call('GET', '/internal/allowed-hosts', {
          headers: { Host: 'api:8080' },
        });
        assert.strictEqual(allowedRes.status, 200);
        assert.ok((allowedRes.body.hosts as string[]).includes('hub.example.com'));
        assert.ok((allowedRes.body.hosts as string[]).includes('gate.oakridge.org'));
        assert.strictEqual(
          (allowedRes.body.hosts as string[]).includes('api:8080'),
          false,
          'internalHosts excluded from public hosts',
        );
        assert.deepStrictEqual(allowedRes.body.gateDomains, [
          {
            phone: GATE_A.phoneNumber,
            domain: 'gate.oakridge.org',
            slug: 'oak-ridge',
          },
        ]);

        // GET /api/gates/:phone/sso on Gate A returns BOTH custom domain and hub callback in redirectUris, and NO globalProviders!
        const ssoListA = await call('GET', `/api/gates/${GATE_A.phoneNumber}/sso`, {
          cookie: adminACookie,
        });
        assert.strictEqual(ssoListA.status, 200);
        assert.strictEqual('globalProviders' in ssoListA.body, false);
        const dtoA = must((ssoListA.body.providers as Array<Record<string, unknown>>)[0]);
        assert.deepStrictEqual(dtoA.redirectUris, [
          `https://gate.oakridge.org/api/sso/${provAId}/callback`,
          `https://hub.example.com/api/sso/${provAId}/callback`,
        ]);
        assert.strictEqual(
          dtoA.redirectUri,
          `https://gate.oakridge.org/api/sso/${provAId}/callback`,
        );

        // Host-based Sign-In auto-branding & strict custom-domain SSO isolation:
        // On bare hub.example.com: NEVER expose any gate's SSO buttons before email lookup, even when provB has showOnLogin=true.
        const hubSession = await call('GET', '/api/session', {
          headers: { Host: 'hub.example.com' },
        });
        assert.strictEqual(hubSession.status, 200);
        assert.deepStrictEqual(
          (hubSession.body.sso as Array<{ id: string }>).map((p) => p.id),
          [],
        );

        // On hub.example.com: email-first lookup with adminb@pinecrest.org dynamically reveals provB.
        const hubLookupB = await call('POST', '/api/auth/lookup', {
          headers: { Host: 'hub.example.com', Origin: 'https://hub.example.com' },
          body: { identifier: 'adminb@pinecrest.org' },
        });
        assert.strictEqual(hubLookupB.status, 200);
        assert.deepStrictEqual(
          (hubLookupB.body.providers as Array<{ id: string }>).map((p) => p.id),
          [provBId],
        );

        // On gate.oakridge.org: auto-brands as Gate A and exposes ONLY provA (NEVER provB)!
        const customSession = await call('GET', '/api/session', {
          headers: { Host: 'gate.oakridge.org' },
        });
        assert.strictEqual(customSession.status, 200);
        assert.strictEqual(
          (customSession.body.branding as Record<string, unknown>).slug,
          'oak-ridge',
        );
        assert.deepStrictEqual(
          (customSession.body.sso as Array<{ id: string }>).map((p) => p.id),
          [provAId],
        );

        // Via internal Host with ?domain=gate.oakridge.org (used by doorking-mcp): also resolves Gate A branding & provA only!
        const mcpDomainSession = await call('GET', '/api/session?domain=gate.oakridge.org', {
          headers: { Host: 'api:8080' },
        });
        assert.strictEqual(mcpDomainSession.status, 200);
        assert.strictEqual(
          (mcpDomainSession.body.branding as Record<string, unknown>).slug,
          'oak-ridge',
        );
        assert.deepStrictEqual(
          (mcpDomainSession.body.sso as Array<{ id: string }>).map((p) => p.id),
          [provAId],
        );

        // POST /api/auth/lookup & POST /api/sso/discover on gate.oakridge.org strictly filter to Gate A!
        const lookupOther = await call('POST', '/api/auth/lookup', {
          headers: { Host: 'gate.oakridge.org', Origin: 'https://gate.oakridge.org' },
          body: { identifier: 'adminb@pinecrest.org' },
        });
        assert.strictEqual(lookupOther.status, 200);
        assert.strictEqual(
          (lookupOther.body.branding as Record<string, unknown>).slug,
          'oak-ridge',
        );
        assert.deepStrictEqual(lookupOther.body.providers, []);

        const lookupOwn = await call('POST', '/api/auth/lookup', {
          headers: { Host: 'gate.oakridge.org', Origin: 'https://gate.oakridge.org' },
          body: { identifier: 'admina@oakridge.org' },
        });
        assert.strictEqual(lookupOwn.status, 200);
        assert.deepStrictEqual(
          (lookupOwn.body.providers as Array<{ id: string }>).map((p) => p.id),
          [provAId],
        );

        // POST /api/sso/start & /api/sso/google-nonce on gate.oakridge.org refuse Gate B's provider (403)!
        const crossNonce = await call('POST', '/api/sso/google-nonce', {
          headers: { Host: 'gate.oakridge.org', Origin: 'https://gate.oakridge.org' },
          body: { provider: provBId },
        });
        assert.strictEqual(crossNonce.status, 403);

        const ownNonce = await call('POST', '/api/sso/google-nonce', {
          headers: { Host: 'gate.oakridge.org', Origin: 'https://gate.oakridge.org' },
          body: { provider: provAId },
        });
        assert.strictEqual(ownNonce.status, 200);

        const crossStart = await call('POST', '/api/sso/start', {
          headers: { Host: 'gate.oakridge.org', Origin: 'https://gate.oakridge.org' },
          body: { provider: provBId },
        });
        assert.strictEqual(crossStart.status, 403);

        // Signing in on gate.oakridge.org pre-selects Gate A on the session for a multi-gate user!
        const signInCustom = await call('POST', '/api/session', {
          headers: { Host: 'gate.oakridge.org', Origin: 'https://gate.oakridge.org' },
          body: { user: 'both', password: PW },
        });
        assert.strictEqual(signInCustom.status, 200);
        const setCookie = signInCustom.headers['set-cookie'] || '';
        const sidPair = must(setCookie.split(';')[0]);
        assert.ok(sidPair.startsWith('sid='));
        const afterSignIn = await call('GET', '/api/session', {
          headers: { Host: 'gate.oakridge.org' },
          cookie: sidPair,
        });
        assert.strictEqual(afterSignIn.status, 200);
        assert.strictEqual(afterSignIn.body.loggedIn, true);
        assert.strictEqual(
          (afterSignIn.body.gate as Record<string, unknown>).phoneNumber,
          GATE_A.phoneNumber,
        );

        const waitForEmail = async (
          pred: (m: { to: string; subject: string; text: string; html?: string }) => boolean,
        ) => {
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline) {
            const hit = sentEmails.find(pred);
            if (hit) return hit;
            await new Promise((r) => setTimeout(r, 25));
          }
          return undefined;
        };

        // Per-gate email URLs use https://gate.oakridge.org for Gate A and https://hub.example.com for Gate B!
        sentEmails.length = 0;
        const shareA = await call('POST', `/api/gates/${GATE_A.phoneNumber}/users`, {
          cookie: adminACookie,
          body: {
            username: 'inviteea',
            email: 'inviteea@oakridge.org',
            role: 'editor',
            invite: true,
          },
        });
        assert.strictEqual(shareA.status, 201);
        const shareB = await call('POST', `/api/gates/${GATE_B.phoneNumber}/users`, {
          cookie: adminBCookie,
          body: {
            username: 'inviteeb',
            email: 'inviteeb@pinecrest.org',
            role: 'editor',
            invite: true,
          },
        });
        assert.strictEqual(shareB.status, 201);

        const emailA = await waitForEmail((m) => m.to === 'inviteea@oakridge.org');
        const emailB = await waitForEmail((m) => m.to === 'inviteeb@pinecrest.org');
        assert.ok(emailA, 'Gate A invite email delivered');
        assert.ok(emailB, 'Gate B invite email delivered');
        assert.ok(
          emailA.text.includes('https://gate.oakridge.org/'),
          'Gate A email uses verified custom domain',
        );
        assert.ok(
          emailB.text.includes('https://hub.example.com/'),
          'Gate B email falls back to hub domain',
        );

        // Password reset requested on gate.oakridge.org must still use canonical hub URL (H-07).
        sentEmails.length = 0;
        const resetRes = await call('POST', '/api/password-reset/request', {
          headers: { Host: 'gate.oakridge.org', Origin: 'https://gate.oakridge.org' },
          body: { identifier: 'admina@oakridge.org' },
        });
        assert.strictEqual(resetRes.status, 200);
        const resetEmail = await waitForEmail((m) => m.to === 'admina@oakridge.org');
        assert.ok(
          resetEmail?.text.includes('https://hub.example.com/'),
          'password reset uses canonical hub domain',
        );
        assert.ok(
          !resetEmail?.text.includes('https://gate.oakridge.org/'),
          'password reset must not use custom domain',
        );

        // DELETE /api/gates/:phone/domain immediately evicts the custom domain from Host allowlist and /internal/caddy/ask!
        const delRes = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/domain`, {
          cookie: adminACookie,
        });
        assert.strictEqual(delRes.status, 200);

        const afterDelHost = await call('GET', '/api/session', {
          headers: { Host: 'gate.oakridge.org' },
        });
        assert.strictEqual(afterDelHost.status, 403);
        const afterDelAsk = await call('GET', '/internal/caddy/ask?domain=gate.oakridge.org', {
          headers: { Host: 'api:8080' },
        });
        assert.strictEqual(afterDelAsk.status, 403);

        // Verify rate-limit (10 per 15m) triggers 429 on 11th verify attempt.
        const setAgain = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/domain`, {
          cookie: adminACookie,
          body: { domain: 'ratelimit.oakridge.org' },
        });
        assert.strictEqual(setAgain.status, 200);
        let saw429 = false;
        for (let i = 0; i < 11; i++) {
          const r = await call('POST', `/api/gates/${GATE_A.phoneNumber}/domain/verify`, {
            cookie: adminACookie,
            body: {},
          });
          if (r.status === 429) {
            saw429 = true;
            break;
          }
        }
        assert.strictEqual(saw429, true, 'verify endpoint must rate-limit at 10 per 15m');

        // Re-verify on Gate B, then delete Gate B data and confirm cached domain is evicted!
        const setB = await call('PUT', `/api/gates/${GATE_B.phoneNumber}/domain`, {
          cookie: adminBCookie,
          body: { domain: 'gate.pinecrest.org' },
        });
        assert.strictEqual(setB.status, 200);
        must(dnsState.cname)['gate.pinecrest.org'] = ['hub.example.com'];
        must(dnsState.txt)['_doorking-verify.gate.pinecrest.org'] = [
          [dk.toText((setB.body.expected as Record<string, unknown>).txtValue)],
        ];
        const verB = await call('POST', `/api/gates/${GATE_B.phoneNumber}/domain/verify`, {
          cookie: adminBCookie,
          body: {},
        });
        assert.strictEqual(verB.status, 200);
        assert.strictEqual(verB.body.ok, true);
        assert.strictEqual(
          (
            await call('GET', '/internal/caddy/ask?domain=gate.pinecrest.org', {
              headers: { Host: 'api:8080' },
            })
          ).status,
          200,
        );

        const delGateB = await call('POST', `/api/gates/${GATE_B.phoneNumber}/delete-data`, {
          cookie: adminBCookie,
          body: { confirm: true },
        });
        assert.strictEqual(delGateB.status, 200);
        assert.strictEqual(
          (
            await call('GET', '/internal/caddy/ask?domain=gate.pinecrest.org', {
              headers: { Host: 'api:8080' },
            })
          ).status,
          403,
        );
      },
    )();
  });

  test('5. F1: legacy config.json "sso" and "server.extraPublicHosts" are strictly rejected', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-cfg-f1-'));
    try {
      const file = path.join(dir, 'config.json');
      fs.writeFileSync(
        file,
        JSON.stringify({
          server: { publicHost: 'hub.example.com' },
          sso: { providers: [{ id: 'legacy', clientSecret: 'super-secret-legacy-value' }] },
        }),
        { mode: 0o600 },
      );
      assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), /unknown section "sso"/);

      fs.writeFileSync(
        file,
        JSON.stringify({
          server: { publicHost: 'hub.example.com', extraPublicHosts: ['alt.example.net'] },
        }),
        { mode: 0o600 },
      );
      assert.throws(
        () => dk.loadConfig({ file, env: {}, args: [] }),
        /unknown setting "server\.extraPublicHosts"/,
      );

      // Other unknown top-level sections remain strictly rejected.
      fs.writeFileSync(file, JSON.stringify({ unknownSection: {} }), { mode: 0o600 });
      assert.throws(
        () => dk.loadConfig({ file, env: {}, args: [] }),
        /unknown section "unknownSection"/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(
    '6. F7: verification failure and re-saving the same pending domain do not extend the 7-day expiry clock',
    withStore(async (store) => {
      await seedTwoGates(store);
      const cfg: dk.CustomDomainsConfig = {
        enabled: true,
        cnameTarget: 'hub.example.com',
        aTargets: ['203.0.113.10'],
        requireTxt: true,
      };

      const initial = await dk.setGateDomain(
        store,
        GATE_A.phoneNumber,
        'expiring.hoa.org',
        ['hub.example.com'],
        cfg,
      );
      await dk.run(
        store,
        "UPDATE gate_domains SET created_at = now() - interval '8 days', updated_at = now() - interval '8 days' WHERE phone = $1",
        [GATE_A.phoneNumber],
      );
      const beforeFail = await dk.one<{ created_at: Date | string; updated_at: Date | string }>(
        store,
        'SELECT created_at, updated_at FROM gate_domains WHERE phone = $1',
        [GATE_A.phoneNumber],
      );
      assert.ok(beforeFail);

      // Failed verification records last_checked_at & last_error without touching updated_at or created_at.
      const failed = await dk.verifyGateDomain(
        store,
        GATE_A.phoneNumber,
        cfg,
        makeMockResolver({}),
      );
      assert.strictEqual(failed.ok, false);
      assert.ok(failed.domain?.lastCheckedAt);
      assert.ok(failed.domain?.lastError);

      const afterFail = await dk.one<{ created_at: Date | string; updated_at: Date | string }>(
        store,
        'SELECT created_at, updated_at FROM gate_domains WHERE phone = $1',
        [GATE_A.phoneNumber],
      );
      const beforeRow = must(beforeFail);
      const afterRow = must(afterFail);
      assert.strictEqual(
        new Date(afterRow.created_at).getTime(),
        new Date(beforeRow.created_at).getTime(),
        'created_at unchanged after failed verify',
      );
      assert.strictEqual(
        new Date(afterRow.updated_at).getTime(),
        new Date(beforeRow.updated_at).getTime(),
        'updated_at unchanged after failed verify',
      );

      // Re-saving the same pending domain preserves verify_token and created_at (does not reset expiry clock).
      const resaved = await dk.setGateDomain(
        store,
        GATE_A.phoneNumber,
        'EXPIRING.HOA.ORG.',
        ['hub.example.com'],
        cfg,
      );
      assert.strictEqual(resaved.expected.txtValue, initial.expected.txtValue);
      const afterResave = await dk.one<{ created_at: Date | string }>(
        store,
        'SELECT created_at FROM gate_domains WHERE phone = $1',
        [GATE_A.phoneNumber],
      );
      assert.strictEqual(
        new Date(must(afterResave).created_at).getTime(),
        new Date(beforeRow.created_at).getTime(),
        'created_at preserved on same-domain pending re-save',
      );

      // Sweep expires it based on created_at < cutoff even after failed verify and same-domain re-save!
      const swept = await dk.sweepExpiredPendingDomains(store);
      assert.strictEqual(swept, 1);
      assert.strictEqual((await dk.getGateDomain(store, GATE_A.phoneNumber, cfg)).domain, null);

      // Changing a stale pending domain to a DIFFERENT domain starts a fresh created_at window.
      await dk.setGateDomain(store, GATE_B.phoneNumber, 'old.hoa.org', ['hub.example.com'], cfg);
      await dk.run(
        store,
        "UPDATE gate_domains SET created_at = now() - interval '8 days' WHERE phone = $1",
        [GATE_B.phoneNumber],
      );
      await dk.setGateDomain(store, GATE_B.phoneNumber, 'fresh.hoa.org', ['hub.example.com'], cfg);
      assert.strictEqual(await dk.sweepExpiredPendingDomains(store), 0);
      assert.strictEqual(
        (await dk.getGateDomain(store, GATE_B.phoneNumber, cfg)).domain?.domain,
        'fresh.hoa.org',
      );
    }),
  );

  test('7. F3: CUSTOM_DOMAINS_ENABLED=false acts as a true kill switch even when verified rows exist in DB', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-dom-killswitch-'));
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const keyFile = path.join(dir, 'key');
    const port = await freePort();
    try {
      // Pre-seed a verified custom domain row in DB BEFORE starting the server with customDomains.enabled=false.
      const seedStore = await dk.openStore({ connection: TEST_DB, keyFile, schema });
      try {
        await seedTwoGates(seedStore);
        await dk.run(
          seedStore,
          `INSERT INTO gate_domains (phone, domain, verify_token, record_type, status, verified_at, created_at, updated_at)
           VALUES ($1, 'killswitch.oakridge.org', '0123456789abcdef0123456789abcdef', 'cname', 'verified', now(), now(), now())`,
          [GATE_A.phoneNumber],
        );
      } finally {
        await dk.closeStore(seedStore);
      }

      const file = path.join(dir, 'config.json');
      fs.writeFileSync(
        file,
        JSON.stringify({
          server: {
            port,
            publicHost: 'hub.example.com',
            internalHosts: ['api:8080'],
            customDomains: {
              enabled: false,
              cnameTarget: 'hub.example.com',
              aTargets: ['203.0.113.10'],
              requireTxt: true,
            },
          },
          paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
        }),
        { mode: 0o600 },
      );
      const config = dk.loadConfig({ file, env: {}, args: [] });
      assert.strictEqual(config.server.customDomains.enabled, false);

      const app = new Application({
        config,
        cameras: dk.createCameraRunner({}),
        storeOptions: { connection: TEST_DB, keyFile, schema },
        mailer: null,
      });
      const origLog = console.log;
      console.log = () => {};
      try {
        await app.start();
      } finally {
        console.log = origLog;
      }

      const reqJson = (method: string, reqPath: string, headers: Record<string, string>) =>
        new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
          const req = http.request(
            { host: '127.0.0.1', port, method, path: reqPath, headers },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => {
                chunks.push(c);
              });
              res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                const isJson = String(res.headers['content-type'] || '').includes(
                  'application/json',
                );
                resolve({
                  status: res.statusCode || 0,
                  body: isJson && raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
                });
              });
            },
          );
          req.on('error', reject);
          req.end();
        });

      try {
        // Custom domain Host is refused (403) even though DB has a verified row.
        const customHostRes = await reqJson('GET', '/api/session', {
          Host: 'killswitch.oakridge.org',
        });
        assert.strictEqual(customHostRes.status, 403);

        // /internal/caddy/ask refuses custom domain (403) while still allowing hub.example.com (200).
        const askCustom = await reqJson(
          'GET',
          '/internal/caddy/ask?domain=killswitch.oakridge.org',
          { Host: 'api:8080' },
        );
        assert.strictEqual(askCustom.status, 403);
        const askHub = await reqJson('GET', '/internal/caddy/ask?domain=hub.example.com', {
          Host: 'api:8080',
        });
        assert.strictEqual(askHub.status, 200);

        // /internal/allowed-hosts returns hub-only hosts and empty gateDomains.
        const allowed = await reqJson('GET', '/internal/allowed-hosts', { Host: 'api:8080' });
        assert.strictEqual(allowed.status, 200);
        assert.deepStrictEqual(allowed.body.hosts, ['hub.example.com']);
        assert.deepStrictEqual(allowed.body.gateDomains, []);
      } finally {
        await app.stop('test');
      }
    } finally {
      const cleanup = new pg.Pool(TEST_DB);
      try {
        await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await cleanup.end();
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('8. F2 (HTTP idempotent + L3 cnameTarget reserved + L4 PUT rate-limit), F4 (?domain= internal vs public), F6 (mint-bearer origin), F8 (cross-gate redirectUris)', async () => {
    const dnsState: MockDnsRecords = { cname: {}, a: {}, aaaa: {}, txt: {} };
    const sentEmails: Array<{ to: string; subject: string; text: string; html?: string }> = [];

    await withServer(
      {
        customDomains: {
          enabled: true,
          cnameTarget: 'edge.example.com',
          aTargets: ['203.0.113.10'],
          requireTxt: true,
        },
        internalHosts: ['api:8080'],
        domainResolver: makeMockResolver(dnsState),
        sentEmails,
      },
      async ({ store, port, call, sessionCookieFor }) => {
        await seedTwoGates(store);
        // Make admina admin on Gate B as well so admina can browse Gate B's SSO settings from Gate A's custom domain.
        await dk.grantAccess(store, GATE_B.phoneNumber, 'admina', 'admin', 'adminb');
        // Enable adminAudit emails for admina so non-skipped domain updates would definitely send an email.
        await dk.updateUserSettings(store, 'admina', {
          alertPrefs: { adminAudit: { email: true, push: false } },
        });
        const adminACookie = await sessionCookieFor('admina', { strong: true });
        const adminBCookie = await sessionCookieFor('adminb', { strong: true });

        // Upload branding + slug for Gate A; create SSO provA (showOnLogin=false) on Gate A and provB (showOnLogin=true) on Gate B.
        assert.strictEqual(
          (
            await call('PUT', `/api/gates/${GATE_A.phoneNumber}/logo`, {
              cookie: adminACookie,
              body: {
                data: VALID_PNG_1X1.toString('base64'),
                contentType: 'image/png',
                logoMode: 'with_name',
                slug: 'oak-ridge',
              },
            })
          ).status,
          200,
        );

        const ssoA = await call('POST', `/api/gates/${GATE_A.phoneNumber}/sso`, {
          cookie: adminACookie,
          body: {
            name: 'Oak SSO',
            issuer: 'https://accounts.google.com',
            clientId: 'oak-cid.apps.googleusercontent.com',
            clientSecret: 'oak-secret-1234',
            allowedDomains: ['oakridge.org'],
            showOnLogin: false,
          },
        });
        assert.strictEqual(ssoA.status, 201);
        const provAId = String((ssoA.body.provider as Record<string, unknown>).id);

        const ssoB = await call('POST', `/api/gates/${GATE_B.phoneNumber}/sso`, {
          cookie: adminBCookie,
          body: {
            name: 'Pine SSO',
            issuer: 'https://accounts.google.com',
            clientId: 'pine-cid.apps.googleusercontent.com',
            clientSecret: 'pine-secret-5678',
            allowedDomains: ['pinecrest.org'],
            showOnLogin: true,
          },
        });
        assert.strictEqual(ssoB.status, 201);
        const provBId = String((ssoB.body.provider as Record<string, unknown>).id);

        // L3: cnameTarget (and its subdomains) are reserved even when different from PUBLIC_HOSTS.
        const cnameReserved = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/domain`, {
          cookie: adminACookie,
          body: { domain: 'edge.example.com' },
        });
        assert.strictEqual(cnameReserved.status, 400);
        const cnameSubReserved = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/domain`, {
          cookie: adminACookie,
          body: { domain: 'sub.edge.example.com' },
        });
        assert.strictEqual(cnameSubReserved.status, 400);

        // Set and verify gate.oakridge.org on Gate A (pointing CNAME -> edge.example.com).
        const setA = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/domain`, {
          cookie: adminACookie,
          body: { domain: 'gate.oakridge.org' },
        });
        assert.strictEqual(setA.status, 200);
        const txtVal = String((setA.body.expected as Record<string, unknown>).txtValue);
        must(dnsState.cname)['gate.oakridge.org'] = ['edge.example.com'];
        must(dnsState.txt)['_doorking-verify.gate.oakridge.org'] = [[txtVal]];

        const verA = await call('POST', `/api/gates/${GATE_A.phoneNumber}/domain/verify`, {
          cookie: adminACookie,
          body: {},
        });
        assert.strictEqual(verA.status, 200);
        assert.strictEqual(verA.body.ok, true);
        const verifiedAtBefore = (verA.body.domain as Record<string, unknown>).verifiedAt;

        // F2 (HTTP): Re-saving the same already-verified domain is a no-op with NO audit event and NO email alert.
        await new Promise((r) => setTimeout(r, 50));
        sentEmails.length = 0;
        const histBefore = (await dk.listHistory(store, GATE_A.phoneNumber, 50)).length;

        const resaveVerified = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/domain`, {
          cookie: adminACookie,
          body: { domain: 'GATE.OAKRIDGE.ORG.' },
        });
        assert.strictEqual(resaveVerified.status, 200);
        assert.strictEqual(
          (resaveVerified.body.domain as Record<string, unknown>).status,
          'verified',
        );
        assert.strictEqual(
          (resaveVerified.body.domain as Record<string, unknown>).verifiedAt,
          verifiedAtBefore,
        );
        assert.strictEqual(
          (resaveVerified.body.expected as Record<string, unknown>).txtValue,
          txtVal,
        );

        await new Promise((r) => setTimeout(r, 50));
        const histAfter = (await dk.listHistory(store, GATE_A.phoneNumber, 50)).length;
        assert.strictEqual(
          histAfter,
          histBefore,
          'idempotent PUT on verified domain must not add audit log',
        );
        assert.strictEqual(
          sentEmails.length,
          0,
          'idempotent PUT on verified domain must not send domain-changed email alert',
        );

        // F4: Public request to /api/session?domain=gate.oakridge.org on hub Host MUST ignore ?domain=.
        const publicQueryDomain = await call('GET', '/api/session?domain=gate.oakridge.org', {
          headers: { Host: 'hub.example.com' },
        });
        assert.strictEqual(publicQueryDomain.status, 200);
        assert.strictEqual(
          publicQueryDomain.body.branding,
          null,
          'public ?domain= must be ignored',
        );
        assert.deepStrictEqual(
          (publicQueryDomain.body.sso as Array<{ id: string }>).map((p) => p.id),
          [],
          'public ?domain= must not switch SSO list to Gate A or expose gate SSO on generic hub',
        );

        // F4: Request on internal Host WITH X-Forwarded-For is NOT internal -> ignores ?domain=.
        const proxiedQueryDomain = await call('GET', '/api/session?domain=gate.oakridge.org', {
          headers: { Host: 'api:8080', 'X-Forwarded-For': '203.0.113.5' },
        });
        assert.strictEqual(proxiedQueryDomain.status, 200);
        assert.strictEqual(
          proxiedQueryDomain.body.branding,
          null,
          'proxied ?domain= must be ignored',
        );
        assert.deepStrictEqual(
          (proxiedQueryDomain.body.sso as Array<{ id: string }>).map((p) => p.id),
          [],
        );

        // F4: Genuine internal request (Host: api:8080, no X-Forwarded-*, loopback remote) honors ?domain=.
        const internalQueryDomain = await call('GET', '/api/session?domain=gate.oakridge.org', {
          headers: { Host: 'api:8080' },
        });
        assert.strictEqual(internalQueryDomain.status, 200);
        assert.strictEqual(
          (internalQueryDomain.body.branding as Record<string, unknown>).slug,
          'oak-ridge',
        );
        assert.deepStrictEqual(
          (internalQueryDomain.body.sso as Array<{ id: string }>).map((p) => p.id),
          [provAId],
        );

        // F8: Browsing Gate B's SSO settings from Gate A's custom domain never leaks Gate A's origin into redirectUris.
        const crossGateSso = await call('GET', `/api/gates/${GATE_B.phoneNumber}/sso`, {
          cookie: adminACookie,
          headers: { Host: 'gate.oakridge.org' },
        });
        assert.strictEqual(crossGateSso.status, 200);
        const provBDto = must((crossGateSso.body.providers as Array<Record<string, unknown>>)[0]);
        assert.deepStrictEqual(provBDto.redirectUris, [
          `https://hub.example.com/api/sso/${provBId}/callback`,
        ]);
        assert.strictEqual(
          provBDto.redirectUris.some((u) => u.includes('gate.oakridge.org')),
          false,
          'cross-gate host must never leak into gateSsoRedirectUris',
        );

        // Browsing Gate A's own SSO settings from Gate A's custom domain DOES include Gate A's callback URI.
        const ownGateSso = await call('GET', `/api/gates/${GATE_A.phoneNumber}/sso`, {
          cookie: adminACookie,
          headers: { Host: 'gate.oakridge.org' },
        });
        assert.strictEqual(ownGateSso.status, 200);
        const provADto = must((ownGateSso.body.providers as Array<Record<string, unknown>>)[0]);
        assert.deepStrictEqual(provADto.redirectUris, [
          `https://gate.oakridge.org/api/sso/${provAId}/callback`,
          `https://hub.example.com/api/sso/${provAId}/callback`,
        ]);

        // F6: sanitizeMcpGrant validates/normalizes origin and POST /api/session/mint-bearer persists or rejects it.
        const sanValid = dk.sanitizeMcpGrant({
          clientName: 'SanBot',
          scopes: ['doorking:read'],
          relays: {},
          allowActivity: false,
          origin: 'https://GATE.OAKRIDGE.ORG:443/ignored',
        });
        assert.strictEqual(sanValid?.origin, 'https://gate.oakridge.org');
        const sanLocal = dk.sanitizeMcpGrant({ origin: `http://localhost:${port}/path` });
        assert.strictEqual(sanLocal?.origin, `http://localhost:${port}`);
        assert.strictEqual(
          dk.sanitizeMcpGrant({ origin: 'http://evil.example.org' })?.origin,
          undefined,
        );
        assert.strictEqual(
          dk.sanitizeMcpGrant({ origin: 'javascript:alert(1)' })?.origin,
          undefined,
        );
        assert.strictEqual(
          dk.sanitizeMcpGrant({ origin: `https://${'a'.repeat(250)}.com` })?.origin,
          undefined,
        );

        // Mint bearer via top-level body.origin with verified custom domain origin -> 200 & persisted on session!
        const mintCustom = await call('POST', '/api/session/mint-bearer', {
          cookie: adminACookie,
          body: {
            clientName: 'CustomDomainMcp',
            scopes: ['doorking:read'],
            origin: 'https://GATE.OAKRIDGE.ORG:443/',
          },
        });
        assert.strictEqual(mintCustom.status, 200);
        assert.strictEqual(
          (mintCustom.body.mcpGrant as Record<string, unknown>).origin,
          'https://gate.oakridge.org',
        );
        const mintedToken = String(mintCustom.body.token);

        // Persisted origin is returned by GET /api/session for that Bearer token (survives MCP restart).
        const sessionWithOrigin = await call('GET', '/api/session', {
          headers: { Authorization: `Bearer ${mintedToken}` },
        });
        assert.strictEqual(sessionWithOrigin.status, 200);
        assert.strictEqual(
          (sessionWithOrigin.body.mcpGrant as Record<string, unknown>).origin,
          'https://gate.oakridge.org',
        );

        // Mint bearer via top-level body.origin with hub origin -> 200 & persisted.
        const mintHub = await call('POST', '/api/session/mint-bearer', {
          cookie: adminACookie,
          body: {
            clientName: 'HubMcp',
            scopes: ['doorking:read'],
            origin: 'https://hub.example.com',
          },
        });
        assert.strictEqual(mintHub.status, 200);
        assert.strictEqual(
          (mintHub.body.mcpGrant as Record<string, unknown>).origin,
          'https://hub.example.com',
        );

        // Mint bearer rejects disallowed origin (400) and insecure/malformed origin (400).
        const mintDisallowed = await call('POST', '/api/session/mint-bearer', {
          cookie: adminACookie,
          body: {
            clientName: 'EvilMcp',
            scopes: ['doorking:read'],
            origin: 'https://evil.example.org',
          },
        });
        assert.strictEqual(mintDisallowed.status, 400);

        const mintBadScheme = await call('POST', '/api/session/mint-bearer', {
          cookie: adminACookie,
          body: {
            clientName: 'BadSchemeMcp',
            scopes: ['doorking:read'],
            origin: 'http://hub.example.com',
          },
        });
        assert.strictEqual(mintBadScheme.status, 400);

        const mintNotUrl = await call('POST', '/api/session/mint-bearer', {
          cookie: adminACookie,
          body: {
            clientName: 'NotUrlMcp',
            scopes: ['doorking:read'],
            origin: 'not-a-valid-origin',
          },
        });
        assert.strictEqual(mintNotUrl.status, 400);

        // L4: PUT /api/gates/:phone/domain rate-limits at 10 per window -> 429 on 11th call.
        let sawSet429 = false;
        for (let i = 0; i < 11; i++) {
          const r = await call('PUT', `/api/gates/${GATE_B.phoneNumber}/domain`, {
            cookie: adminBCookie,
            body: { domain: `rl-${i}.pinecrest.org` },
          });
          if (r.status === 429) {
            sawSet429 = true;
            break;
          }
        }
        assert.strictEqual(sawSet429, true, 'PUT /domain must rate-limit at 10 per window');
      },
    )();
  });
});
