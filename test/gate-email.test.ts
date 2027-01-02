// Wave 4 tests: per-gate outbound email settings (platform default + Reply-To & per-gate BYO SMTP),
// SSRF/DNS-rebinding IP pinning, port allowlisting, anti-exfiltration password rules, outbox routing & isolation,
// and gate-admin / step-up / rate-limited HTTP routes.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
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

function makeDnsLookup(
  map: Record<string, Array<{ address: string; family: number }>>,
): dk.SmtpDnsLookupFn {
  return async (hostname) => {
    const recs = map[hostname.toLowerCase()];
    if (!recs) {
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
    }
    return recs;
  };
}

function withStore(fn: (store: dk.Store) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-email-store-'));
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

interface CapturedMail {
  from: string;
  replyTo?: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: dk.EmailAttachment[];
}

function withServer(
  opts: {
    mailer?: dk.Mailer | null;
    emailFrom?: string;
    gateEmailOptions?: dk.GateEmailOptions;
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-email-app-'));
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        server: { publicHost: 'hub.example.com' },
        email: { from: opts.emailFrom ?? 'DoorKing <noreply@platform.example.com>' },
        paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      }),
      { mode: 0o600 },
    );
    const config = dk.loadConfig({ file, env: {}, args: ['--port', '0'] });
    const app = new Application({
      config,
      cameras: dk.createCameraRunner({}),
      storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
      mailer: opts.mailer ?? null,
      ...(opts.gateEmailOptions ? { gateEmailOptions: opts.gateEmailOptions } : {}),
    });
    const origLog = console.log;
    console.log = () => {};
    try {
      await app.start();
    } finally {
      console.log = origLog;
    }
    const port = app.port();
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
      const cleanupStore = await dk.openStore({
        connection: TEST_DB,
        keyFile: path.join(dir, 'key'),
      });
      try {
        await cleanupStore.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await dk.closeStore(cleanupStore);
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

async function seedGates(store: dk.Store) {
  await dk.createUser(store, {
    username: 'admina',
    password: PW,
    email: 'admina@oakridge.org',
    createdBy: 'setup',
    mustChangePassword: false,
  });
  await dk.createUser(store, {
    username: 'adminnoemail',
    password: PW,
    createdBy: 'setup',
    mustChangePassword: false,
  });
  await dk.createUser(store, {
    username: 'editora',
    password: PW,
    email: 'editora@oakridge.org',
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
  await dk.registerGate(store, GATE_A, 'admina');
  await dk.registerGate(store, GATE_B, 'adminb');
  await dk.grantAccess(store, GATE_A.phoneNumber, 'adminnoemail', 'admin', 'admina');
  await dk.grantAccess(store, GATE_A.phoneNumber, 'editora', 'editor', 'admina');
  await dk.run(
    store,
    "UPDATE users SET email = 'admina@oakridge.org', pending_email = NULL WHERE username = 'admina'",
  );
  await dk.run(
    store,
    "UPDATE users SET email = 'editora@oakridge.org', pending_email = NULL WHERE username = 'editora'",
  );
  await dk.run(
    store,
    "UPDATE users SET email = 'adminb@pinecrest.org', pending_email = NULL WHERE username = 'adminb'",
  );
}

describe('gate-email helpers: extractEmailAddress & formatFromHeader', () => {
  test('extractEmailAddress parses angle-bracket and bare addresses and rejects unsafe input', () => {
    assert.strictEqual(
      dk.extractEmailAddress('"Oakridge HOA" <hoa@oakridge.org>'),
      'hoa@oakridge.org',
    );
    assert.strictEqual(dk.extractEmailAddress('Oakridge <gate@oakridge.org>'), 'gate@oakridge.org');
    assert.strictEqual(dk.extractEmailAddress('<bare@example.com>'), 'bare@example.com');
    assert.strictEqual(dk.extractEmailAddress('  plain@example.com  '), 'plain@example.com');
    assert.strictEqual(dk.extractEmailAddress(''), '');
    assert.strictEqual(dk.extractEmailAddress('not-an-email'), '');
    assert.strictEqual(dk.extractEmailAddress('a@example.com, b@example.com'), '');
    assert.strictEqual(dk.extractEmailAddress('"Name\r\nBcc: x@y.com" <a@example.com>'), '');
    assert.strictEqual(dk.extractEmailAddress('a@example.com\n'), '');
  });

  test('formatFromHeader quotes and escapes display name, handles empty name, and rejects CRLF/injection', () => {
    assert.strictEqual(
      dk.formatFromHeader('Oakridge HOA', 'gate@oakridge.org'),
      '"Oakridge HOA" <gate@oakridge.org>',
    );
    assert.strictEqual(
      dk.formatFromHeader('Oak "North" \\ Gate', 'gate@oakridge.org'),
      '"Oak \\"North\\" \\\\ Gate" <gate@oakridge.org>',
    );
    assert.strictEqual(dk.formatFromHeader('   ', 'gate@oakridge.org'), 'gate@oakridge.org');

    assert.throws(
      () => dk.formatFromHeader('Bad\r\nBcc: evil@x.com', 'gate@oakridge.org'),
      /control characters/i,
    );
    assert.throws(
      () => dk.formatFromHeader('Bad\nName', 'gate@oakridge.org'),
      /control characters/i,
    );
    assert.throws(
      () => dk.formatFromHeader('Bad\0Name', 'gate@oakridge.org'),
      /control characters/i,
    );
    assert.throws(
      () => dk.formatFromHeader('Name', 'gate@oakridge.org\r\nBcc: evil@x.com'),
      /control characters/i,
    );
    assert.throws(() => dk.formatFromHeader('Name', '<gate@oakridge.org>'), /Invalid From email/i);
    assert.throws(() => dk.formatFromHeader('Name', 'a@b.com,c@d.com'), /Invalid From email/i);
  });
});

describe('gate-email SSRF & DNS-rebinding defenses', () => {
  test('blocks single-label hostnames, reserved suffixes, schemes, ports, and private/loopback/metadata IPs', async () => {
    const dnsLookup = makeDnsLookup({
      'smtp.example.com': [{ address: '93.184.216.34', family: 4 }],
    });

    const blockedHosts = [
      '',
      '   ',
      'localhost',
      'db',
      'api',
      'mcp',
      'proxy',
      'redis',
      'mail.localhost',
      'smtp.local',
      'mail.internal',
      '1.0.0.127.in-addr.arpa',
      'smtp://smtp.example.com',
      'smtp.example.com:587',
      'user@smtp.example.com',
      'smtp.example.com/path',
      '127.0.0.1',
      '169.254.169.254',
      '10.0.0.1',
      '172.16.0.5',
      '192.168.1.10',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '[::1]',
      '::ffff:127.0.0.1',
      '[::ffff:169.254.169.254]',
      'fc00::1',
      'fe80::1',
      'smtp.example.com\r\n',
    ];

    for (const host of blockedHosts) {
      await assert.rejects(
        () => dk.resolveSafeSmtpHost(host, { dnsLookup }),
        (err: Error & { status?: number }) => err.status === 400,
        `expected host "${host}" to be rejected`,
      );
    }

    await assert.rejects(
      () => dk.resolveSafeSmtpHost(`${'a'.repeat(64)}.example.com`, { dnsLookup }),
      (err: Error & { status?: number }) => err.status === 400,
      'expected 64-character label to be rejected',
    );
  });

  test('accepts consecutive-hyphen and xn-- DNS labels for SMTP hosts', async () => {
    const dnsLookup = makeDnsLookup({
      'a--b.example.com': [{ address: '93.184.216.34', family: 4 }],
      'xn--bcher-kva.example.com': [{ address: '93.184.216.34', family: 4 }],
    });
    const doubleHyphen = await dk.resolveSafeSmtpHost('a--b.example.com', { dnsLookup });
    assert.strictEqual(doubleHyphen.originalHost, 'a--b.example.com');
    const puny = await dk.resolveSafeSmtpHost('xn--bcher-kva.example.com', { dnsLookup });
    assert.strictEqual(puny.originalHost, 'xn--bcher-kva.example.com');
  });

  test('blocks split-horizon DNS when ANY record is non-unicast and prefers IPv4 over IPv6 when pinning', async () => {
    const splitLookup = makeDnsLookup({
      'split.example.com': [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
      'split-meta.example.com': [
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
        { address: '169.254.169.254', family: 4 },
      ],
      'dualstack.example.com': [
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
        { address: '93.184.216.34', family: 4 },
      ],
      'v6only.example.com': [{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }],
    });

    await assert.rejects(
      () => dk.resolveSafeSmtpHost('split.example.com', { dnsLookup: splitLookup }),
      /private|loopback|reserved/i,
    );
    await assert.rejects(
      () => dk.resolveSafeSmtpHost('split-meta.example.com', { dnsLookup: splitLookup }),
      /private|loopback|reserved/i,
    );

    const dual = await dk.resolveSafeSmtpHost('DUALSTACK.example.com', { dnsLookup: splitLookup });
    assert.deepStrictEqual(dual, {
      originalHost: 'dualstack.example.com',
      pinnedIp: '93.184.216.34',
      family: 4,
      isLiteralIp: false,
    });

    const v6 = await dk.resolveSafeSmtpHost('v6only.example.com', { dnsLookup: splitLookup });
    assert.deepStrictEqual(v6, {
      originalHost: 'v6only.example.com',
      pinnedIp: '2606:2800:220:1:248:1893:25c8:1946',
      family: 6,
      isLiteralIp: false,
    });

    const lit = await dk.resolveSafeSmtpHost('93.184.216.34', { dnsLookup: splitLookup });
    assert.deepStrictEqual(lit, {
      originalHost: '93.184.216.34',
      pinnedIp: '93.184.216.34',
      family: 4,
      isLiteralIp: true,
    });
  });

  test('sendViaGateSmtp re-resolves DNS at send time (blocks DNS rebinding), pins IP + SNI, and always closes transport', async () => {
    let rebindPrivate = false;
    const dnsLookup: dk.SmtpDnsLookupFn = async (hostname) => {
      if (hostname === 'rebind.example.com') {
        return rebindPrivate
          ? [{ address: '127.0.0.1', family: 4 }]
          : [{ address: '93.184.216.34', family: 4 }];
      }
      return [{ address: '93.184.216.34', family: 4 }];
    };

    const transportOptsSeen: Record<string, unknown>[] = [];
    let closedCount = 0;
    let shouldFailSend = false;

    const fakeCreateTransport = ((opts: Record<string, unknown>) => {
      transportOptsSeen.push(opts);
      return {
        async sendMail() {
          if (shouldFailSend) {
            throw Object.assign(
              new Error('535 5.7.8 Authentication failed for super-secret-pass-999'),
              {
                code: 'EAUTH',
                responseCode: 535,
              },
            );
          }
          return { messageId: 'ok' };
        },
        close() {
          closedCount++;
        },
      };
    }) as unknown as typeof import('nodemailer').createTransport;

    const smtp: dk.GateSmtpRuntimeConfig = {
      host: 'rebind.example.com',
      port: 587,
      security: 'starttls',
      username: 'mailer@oakridge.org',
      password: 'super-secret-pass-999',
      fromAddress: 'gate@oakridge.org',
    };
    const msg: dk.GateSmtpMessage = {
      from: '"Oakridge" <gate@oakridge.org>',
      to: 'admin@oakridge.org',
      subject: 'Hello',
      text: 'Body',
    };

    await dk.sendViaGateSmtp(smtp, msg, { dnsLookup, createTransport: fakeCreateTransport });
    assert.strictEqual(transportOptsSeen.length, 1);
    const seen0 = must(transportOptsSeen[0]);
    assert.strictEqual(seen0.host, '93.184.216.34');
    assert.strictEqual(seen0.port, 587);
    assert.strictEqual(seen0.secure, false);
    assert.strictEqual(seen0.requireTLS, true);
    assert.strictEqual(seen0.servername, 'rebind.example.com');
    assert.deepStrictEqual(seen0.tls, { servername: 'rebind.example.com', minVersion: 'TLSv1.2' });
    assert.strictEqual(closedCount, 1);

    // On send failure, transport still closes and error is sanitized (never leaks raw password).
    shouldFailSend = true;
    await assert.rejects(
      () => dk.sendViaGateSmtp(smtp, msg, { dnsLookup, createTransport: fakeCreateTransport }),
      (err: Error) => {
        assert.match(err.message, /authentication failed/i);
        assert.ok(!err.message.includes('super-secret-pass-999'));
        return true;
      },
    );
    assert.strictEqual(closedCount, 2);

    // DNS rebinding at send time rejects BEFORE opening transport.
    shouldFailSend = false;
    rebindPrivate = true;
    await assert.rejects(
      () => dk.sendViaGateSmtp(smtp, msg, { dnsLookup, createTransport: fakeCreateTransport }),
      /private|loopback|reserved/i,
    );
    assert.strictEqual(
      transportOptsSeen.length,
      2,
      'transport must never be created for rebound private IP',
    );
  });

  test('sanitizeSmtpError maps common SMTP/TLS/network errors without leaking secrets or internal IPs', () => {
    assert.match(
      dk.sanitizeSmtpError(
        Object.assign(new Error('535 bad creds secretPW'), { code: 'EAUTH', responseCode: 535 }),
      ),
      /authentication failed/i,
    );
    assert.ok(
      !dk
        .sanitizeSmtpError(Object.assign(new Error('535 bad creds secretPW'), { code: 'EAUTH' }))
        .includes('secretPW'),
    );
    assert.match(
      dk.sanitizeSmtpError(
        Object.assign(new Error('connect ETIMEDOUT 10.0.0.5:587'), { code: 'ETIMEDOUT' }),
      ),
      /timed out/i,
    );
    assert.ok(
      !dk
        .sanitizeSmtpError(
          Object.assign(new Error('connect ETIMEDOUT 10.0.0.5:587'), { code: 'ETIMEDOUT' }),
        )
        .includes('10.0.0.5'),
    );
    assert.match(
      dk.sanitizeSmtpError(
        Object.assign(new Error('self signed certificate'), {
          code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
        }),
      ),
      /TLS\/SSL/i,
    );
    assert.match(
      dk.sanitizeSmtpError(
        Object.assign(new Error('getaddrinfo ENOTFOUND bad.example'), { code: 'ENOTFOUND' }),
      ),
      /resolve/i,
    );
    assert.match(
      dk.sanitizeSmtpError(
        Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:25'), { code: 'ECONNECTION' }),
      ),
      /Could not connect/i,
    );
  });
});

describe('gate-email CRUD, port allowlist & anti-exfiltration password rules', () => {
  const publicDns = makeDnsLookup({
    'smtp.oakridge.org': [{ address: '93.184.216.34', family: 4 }],
    'smtp.evil.example': [{ address: '1.1.1.1', family: 4 }],
  });
  const platformCtx: dk.PlatformEmailContext = {
    enabled: true,
    from: 'DoorKing <noreply@platform.example.com>',
  };

  test(
    'port allowlist accepts 25/465/587/2525 and rejects disallowed ports',
    withStore(async (store) => {
      await seedGates(store);

      for (const port of [25, 465, 587, 2525]) {
        const saved = await dk.upsertGateEmailSettings(
          store,
          GATE_A.phoneNumber,
          {
            mode: 'smtp',
            fromName: 'Oakridge HOA',
            replyTo: 'office@oakridge.org',
            smtp: {
              host: 'smtp.oakridge.org',
              port,
              security: port === 465 ? 'smtps' : 'starttls',
              username: '',
              fromAddress: 'gate@oakridge.org',
            },
          },
          'admina',
          platformCtx,
          { dnsLookup: publicDns },
        );
        assert.strictEqual(saved.smtp?.port, port);
      }

      for (const badPort of [22, 80, 443, 5432, 8080, 587.5]) {
        await assert.rejects(
          () =>
            dk.upsertGateEmailSettings(
              store,
              GATE_A.phoneNumber,
              {
                mode: 'smtp',
                smtp: {
                  host: 'smtp.oakridge.org',
                  port: badPort,
                  security: 'starttls',
                  username: '',
                  fromAddress: 'gate@oakridge.org',
                },
              },
              'admina',
              platformCtx,
              { dnsLookup: publicDns },
            ),
          (err: Error & { status?: number }) => err.status === 400 && /port/i.test(err.message),
          `expected port ${badPort} to be rejected`,
        );
      }
    }),
  );

  test(
    'anti-exfiltration password preservation, tested_at reset, unauthenticated relay, and switch back to default',
    withStore(async (store) => {
      await seedGates(store);

      // Initial default state when no row exists.
      const initial = await dk.getGateEmailSettings(store, GATE_A.phoneNumber, platformCtx);
      assert.strictEqual(initial.mode, 'default');
      assert.strictEqual(initial.smtp, null);
      assert.strictEqual(initial.platformEmailEnabled, true);
      assert.strictEqual(initial.platformFromAddress, 'noreply@platform.example.com');
      assert.strictEqual(await dk.hasGateSmtp(store, GATE_A.phoneNumber), false);
      assert.strictEqual(await dk.hasAnyGateSmtp(store), false);

      // Saving authenticated SMTP encrypts password at rest and hides it from public view.
      const saved = await dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        {
          mode: 'smtp',
          fromName: 'Oakridge Gate',
          replyTo: 'board@oakridge.org',
          smtp: {
            host: 'smtp.oakridge.org',
            port: 587,
            security: 'starttls',
            username: 'relay@oakridge.org',
            password: 'app-password-secret',
            fromAddress: 'noreply@oakridge.org',
          },
        },
        'admina',
        platformCtx,
        { dnsLookup: publicDns },
      );
      assert.strictEqual(saved.mode, 'smtp');
      assert.strictEqual(saved.smtp?.hasPassword, true);
      assert.strictEqual('password' in (saved.smtp ?? {}), false);
      assert.strictEqual(await dk.hasGateSmtp(store, GATE_A.phoneNumber), true);
      assert.strictEqual(await dk.hasAnyGateSmtp(store), true);

      const rawRow = await dk.one<{ smtp_password: string }>(
        store,
        'SELECT smtp_password FROM gate_email_settings WHERE phone = $1',
        [GATE_A.phoneNumber],
      );
      assert.ok(
        rawRow?.smtp_password && !rawRow.smtp_password.includes('app-password-secret'),
        'password must be encrypted at rest',
      );
      const rt = await dk.getGateEmailSettingsRuntime(store, GATE_A.phoneNumber);
      assert.strictEqual(rt?.smtp?.password, 'app-password-secret');

      // Stamp tested_at, then update only fromName & replyTo with omitted password:
      // both stored password AND testedAt must be preserved.
      const stamped = await dk.markGateEmailTested(store, GATE_A.phoneNumber);
      const updatedDisplay = await dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        {
          mode: 'smtp',
          fromName: 'Oakridge HOA Office',
          replyTo: 'help@oakridge.org',
          smtp: {
            host: 'SMTP.OAKRIDGE.ORG',
            port: 587,
            security: 'starttls',
            username: 'relay@oakridge.org',
            fromAddress: 'noreply@oakridge.org',
          },
        },
        'admina',
        platformCtx,
        { dnsLookup: publicDns },
      );
      assert.strictEqual(updatedDisplay.testedAt, stamped);
      assert.strictEqual(updatedDisplay.smtp?.hasPassword, true);
      assert.strictEqual(
        (await dk.getGateEmailSettingsRuntime(store, GATE_A.phoneNumber))?.smtp?.password,
        'app-password-secret',
      );

      // Anti-exfiltration: changing host with blank password MUST be rejected!
      await assert.rejects(
        () =>
          dk.upsertGateEmailSettings(
            store,
            GATE_A.phoneNumber,
            {
              mode: 'smtp',
              smtp: {
                host: 'smtp.evil.example',
                port: 587,
                security: 'starttls',
                username: 'relay@oakridge.org',
                password: '',
                fromAddress: 'noreply@oakridge.org',
              },
            },
            'admina',
            platformCtx,
            { dnsLookup: publicDns },
          ),
        (err: Error & { status?: number }) => err.status === 400 && /password/i.test(err.message),
      );

      // Anti-exfiltration: changing username with blank password MUST be rejected!
      await assert.rejects(
        () =>
          dk.upsertGateEmailSettings(
            store,
            GATE_A.phoneNumber,
            {
              mode: 'smtp',
              smtp: {
                host: 'smtp.oakridge.org',
                port: 587,
                security: 'starttls',
                username: 'other@oakridge.org',
                fromAddress: 'noreply@oakridge.org',
              },
            },
            'admina',
            platformCtx,
            { dnsLookup: publicDns },
          ),
        (err: Error & { status?: number }) => err.status === 400 && /password/i.test(err.message),
      );

      // Changing fromAddress alone (with host, port, security, and username identical) preserves the stored password
      // when password is omitted, while resetting testedAt because the sender address changed.
      const updatedFromAddress = await dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        {
          mode: 'smtp',
          fromName: 'Oakridge HOA Office',
          replyTo: 'help@oakridge.org',
          smtp: {
            host: 'smtp.oakridge.org',
            port: 587,
            security: 'starttls',
            username: 'relay@oakridge.org',
            fromAddress: 'gates@oakridge.org',
          },
        },
        'admina',
        platformCtx,
        { dnsLookup: publicDns },
      );
      assert.strictEqual(updatedFromAddress.testedAt, null);
      assert.strictEqual(updatedFromAddress.smtp?.fromAddress, 'gates@oakridge.org');
      assert.strictEqual(updatedFromAddress.smtp?.hasPassword, true);
      assert.strictEqual(
        (await dk.getGateEmailSettingsRuntime(store, GATE_A.phoneNumber))?.smtp?.password,
        'app-password-secret',
      );

      // Anti-exfiltration: downgrading security (starttls -> auto) without re-entering password MUST be rejected!
      await assert.rejects(
        () =>
          dk.upsertGateEmailSettings(
            store,
            GATE_A.phoneNumber,
            {
              mode: 'smtp',
              fromName: 'Oakridge HOA Office',
              replyTo: 'help@oakridge.org',
              smtp: {
                host: 'smtp.oakridge.org',
                port: 587,
                security: 'auto',
                username: 'relay@oakridge.org',
                fromAddress: 'gates@oakridge.org',
              },
            },
            'admina',
            platformCtx,
            { dnsLookup: publicDns },
          ),
        (err: Error & { status?: number }) =>
          err.status === 400 &&
          err.message ===
            'Enter the SMTP password when setting up or changing the SMTP host, port, security mode, or username.',
      );

      // Anti-exfiltration: changing port (587 -> 25) without re-entering password MUST be rejected!
      await assert.rejects(
        () =>
          dk.upsertGateEmailSettings(
            store,
            GATE_A.phoneNumber,
            {
              mode: 'smtp',
              fromName: 'Oakridge HOA Office',
              replyTo: 'help@oakridge.org',
              smtp: {
                host: 'smtp.oakridge.org',
                port: 25,
                security: 'starttls',
                username: 'relay@oakridge.org',
                fromAddress: 'gates@oakridge.org',
              },
            },
            'admina',
            platformCtx,
            { dnsLookup: publicDns },
          ),
        (err: Error & { status?: number }) =>
          err.status === 400 &&
          err.message ===
            'Enter the SMTP password when setting up or changing the SMTP host, port, security mode, or username.',
      );

      // Changing port + security succeeds when password is provided, and resets testedAt.
      await dk.markGateEmailTested(store, GATE_A.phoneNumber);
      const changedToSmtps = await dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        {
          mode: 'smtp',
          fromName: 'Oakridge HOA Office',
          replyTo: 'help@oakridge.org',
          smtp: {
            host: 'smtp.oakridge.org',
            port: 465,
            security: 'smtps',
            username: 'relay@oakridge.org',
            password: 'app-password-secret',
            fromAddress: 'noreply@oakridge.org',
          },
        },
        'admina',
        platformCtx,
        { dnsLookup: publicDns },
      );
      assert.strictEqual(changedToSmtps.testedAt, null);
      assert.strictEqual(changedToSmtps.smtp?.port, 465);
      assert.strictEqual(changedToSmtps.smtp?.security, 'smtps');
      assert.strictEqual(
        (await dk.getGateEmailSettingsRuntime(store, GATE_A.phoneNumber))?.smtp?.password,
        'app-password-secret',
      );

      // Anti-exfiltration: downgrading smtps -> auto OR changing port 465 -> 587 without password MUST be rejected!
      await assert.rejects(
        () =>
          dk.upsertGateEmailSettings(
            store,
            GATE_A.phoneNumber,
            {
              mode: 'smtp',
              smtp: {
                host: 'smtp.oakridge.org',
                port: 465,
                security: 'auto',
                username: 'relay@oakridge.org',
                fromAddress: 'noreply@oakridge.org',
              },
            },
            'admina',
            platformCtx,
            { dnsLookup: publicDns },
          ),
        (err: Error & { status?: number }) =>
          err.status === 400 && /port, security mode/i.test(err.message),
      );
      await assert.rejects(
        () =>
          dk.upsertGateEmailSettings(
            store,
            GATE_A.phoneNumber,
            {
              mode: 'smtp',
              smtp: {
                host: 'smtp.oakridge.org',
                port: 587,
                security: 'smtps',
                username: 'relay@oakridge.org',
                fromAddress: 'noreply@oakridge.org',
              },
            },
            'admina',
            platformCtx,
            { dnsLookup: publicDns },
          ),
        (err: Error & { status?: number }) =>
          err.status === 400 && /port, security mode/i.test(err.message),
      );

      // Changing port 465 -> 587 with password provided succeeds.
      const changedBackPort = await dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        {
          mode: 'smtp',
          smtp: {
            host: 'smtp.oakridge.org',
            port: 587,
            security: 'starttls',
            username: 'relay@oakridge.org',
            password: 'rotated-secret-password',
            fromAddress: 'noreply@oakridge.org',
          },
        },
        'admina',
        platformCtx,
        { dnsLookup: publicDns },
      );
      assert.strictEqual(changedBackPort.smtp?.port, 587);
      assert.strictEqual(changedBackPort.smtp?.security, 'starttls');
      assert.strictEqual(
        (await dk.getGateEmailSettingsRuntime(store, GATE_A.phoneNumber))?.smtp?.password,
        'rotated-secret-password',
      );

      // Clearing username (unauthenticated relay) clears stored password.
      const unauth = await dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        {
          mode: 'smtp',
          smtp: {
            host: 'smtp.oakridge.org',
            port: 25,
            security: 'auto',
            username: '',
            fromAddress: 'noreply@oakridge.org',
          },
        },
        'admina',
        platformCtx,
        { dnsLookup: publicDns },
      );
      assert.strictEqual(unauth.smtp?.hasPassword, false);
      assert.strictEqual(
        (await dk.getGateEmailSettingsRuntime(store, GATE_A.phoneNumber))?.smtp?.password,
        '',
      );

      // Switching back to default preserves SMTP columns (paused) and clears tested_at.
      await dk.markGateEmailTested(store, GATE_A.phoneNumber);
      const backDefault = await dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        { mode: 'default', fromName: 'Oakridge Default', replyTo: 'reply@oakridge.org' },
        'admina',
        platformCtx,
        { dnsLookup: publicDns },
      );
      assert.strictEqual(backDefault.mode, 'default');
      assert.deepStrictEqual(backDefault.smtp, {
        host: 'smtp.oakridge.org',
        port: 25,
        security: 'auto',
        username: '',
        hasPassword: false,
        fromAddress: 'noreply@oakridge.org',
      });
      assert.strictEqual(backDefault.testedAt, null);
      assert.deepStrictEqual(backDefault.notes, [
        {
          scope: 'email',
          code: 'MODE_INACTIVE',
          key: 'smtp',
          label: 'Custom SMTP',
          message:
            'Saved custom SMTP settings are paused while Platform default is active. Use Reset to remove them.',
        },
      ]);
      const preservedRow = await dk.one<Record<string, unknown>>(
        store,
        'SELECT smtp_host, smtp_port, smtp_security, smtp_user, smtp_password, from_address FROM gate_email_settings WHERE phone = $1',
        [GATE_A.phoneNumber],
      );
      assert.deepStrictEqual(preservedRow, {
        smtp_host: 'smtp.oakridge.org',
        smtp_port: 25,
        smtp_security: 'auto',
        smtp_user: '',
        smtp_password: '',
        from_address: 'noreply@oakridge.org',
      });

      // Rejects CRLF / NUL in all string fields.
      await assert.rejects(
        () =>
          dk.upsertGateEmailSettings(
            store,
            GATE_A.phoneNumber,
            { mode: 'default', fromName: 'Bad\r\nName' },
            'admina',
            platformCtx,
          ),
        /control characters/i,
      );
      await assert.rejects(
        () =>
          dk.upsertGateEmailSettings(
            store,
            GATE_A.phoneNumber,
            { mode: 'default', replyTo: 'a@b.com\n' },
            'admina',
            platformCtx,
          ),
        /control characters/i,
      );
      await assert.rejects(
        () =>
          dk.upsertGateEmailSettings(
            store,
            GATE_A.phoneNumber,
            {
              mode: 'smtp',
              smtp: {
                host: 'smtp.oakridge.org',
                port: 587,
                security: 'starttls',
                username: 'u@oakridge.org',
                password: 'pw\r\nInjected',
                fromAddress: 'noreply@oakridge.org',
              },
            },
            'admina',
            platformCtx,
            { dnsLookup: publicDns },
          ),
        /line break|null/i,
      );
    }),
  );
});

describe('R-13 paused SMTP preservation, parent-row locking & runtime isolation', () => {
  const publicDns = makeDnsLookup({
    'smtp.oakridge.org': [{ address: '93.184.216.34', family: 4 }],
    'smtp.other.org': [{ address: '8.8.8.8', family: 4 }],
  });
  const platformCtx: dk.PlatformEmailContext = {
    enabled: true,
    from: 'Platform <noreply@platform.example.com>',
  };

  /** Wraps `store` so the first `FOR UPDATE` parent lock pauses until `release()` is called. */
  function pauseAfterParentLock(store: dk.Store) {
    const locked = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let armed = true;
    const poolProxy = new Proxy(store.pool, {
      get(target, prop, receiver) {
        if (prop === 'connect') {
          return async () => {
            const client = await target.connect();
            const origQuery = client.query.bind(client) as (
              text: string,
              values?: unknown[],
            ) => Promise<unknown>;
            return new Proxy(client, {
              get(c, cProp, cReceiver) {
                if (cProp === 'query') {
                  return async (text: string, values?: unknown[]) => {
                    const res = await origQuery(text, values);
                    if (armed && typeof text === 'string' && text.includes('FOR UPDATE')) {
                      armed = false;
                      locked.resolve();
                      await gate.promise;
                    }
                    return res;
                  };
                }
                const val: unknown = Reflect.get(c, cProp, cReceiver);
                return typeof val === 'function' ? (val.bind(c) as unknown) : val;
              },
            });
          };
        }
        const val: unknown = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? (val.bind(target) as unknown) : val;
      },
    });
    const wrapped: dk.Store = { ...store, pool: poolProxy, db: poolProxy };
    return { store: wrapped, locked: locked.promise, release: gate.resolve };
  }

  async function waitForLockWaiter(store: dk.Store) {
    for (let i = 0; i < 100; i++) {
      const row = await dk.one<{ count: number }>(
        store,
        `SELECT COUNT(*)::int AS count FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND state = 'active'`,
      );
      if ((row?.count ?? 0) >= 1) return;
      // Postgres exposes cross-connection lock-wait state only via pg_stat_activity polling.
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('Timed out waiting for transaction to block on parent row lock');
  }

  test(
    'pause -> reactivate reuses encrypted password; changed host requires password; runtime stays isolated while paused',
    withStore(async (store) => {
      await seedGates(store);
      const saved = await dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        {
          mode: 'smtp',
          smtp: {
            host: 'smtp.oakridge.org',
            port: 465,
            security: 'smtps',
            username: 'relay@oakridge.org',
            password: 'paused-secret-password',
            fromAddress: 'noreply@oakridge.org',
          },
        },
        'admina',
        platformCtx,
        { dnsLookup: publicDns },
      );
      assert.strictEqual(saved.mode, 'smtp');
      assert.deepStrictEqual(saved.notes, []);

      // Pause on platform default: metadata stays visible with MODE_INACTIVE note, runtime SMTP stays off.
      const paused = await dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        { mode: 'default', fromName: 'Oakridge Default', replyTo: 'reply@oakridge.org' },
        'admina',
        platformCtx,
        { dnsLookup: publicDns },
      );
      assert.strictEqual(paused.mode, 'default');
      assert.deepStrictEqual(paused.smtp, {
        host: 'smtp.oakridge.org',
        port: 465,
        security: 'smtps',
        username: 'relay@oakridge.org',
        hasPassword: true,
        fromAddress: 'noreply@oakridge.org',
      });
      assert.strictEqual('password' in (paused.smtp ?? {}), false);
      assert.strictEqual(paused.notes?.[0]?.code, 'MODE_INACTIVE');
      assert.strictEqual(paused.notes?.[0]?.key, 'smtp');

      // Runtime isolation while mode === 'default'.
      const runtime = await dk.getGateEmailSettingsRuntime(store, GATE_A.phoneNumber);
      assert.strictEqual(runtime?.mode, 'default');
      assert.strictEqual(runtime?.smtp, null);
      assert.strictEqual(await dk.hasGateSmtp(store, GATE_A.phoneNumber), false);
      assert.strictEqual(await dk.hasAnyGateSmtp(store), false);

      // Changed host while paused with blank password is still refused (400).
      await assert.rejects(
        () =>
          dk.upsertGateEmailSettings(
            store,
            GATE_A.phoneNumber,
            {
              mode: 'smtp',
              smtp: {
                host: 'smtp.other.org',
                port: 465,
                security: 'smtps',
                username: 'relay@oakridge.org',
                fromAddress: 'noreply@oakridge.org',
              },
            },
            'admina',
            platformCtx,
            { dnsLookup: publicDns },
          ),
        (err: Error & { status?: number }) => err.status === 400,
      );

      // Reactivating with identical host/port/security/username and blank password reuses stored secret.
      const reactivated = await dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        {
          mode: 'smtp',
          smtp: {
            host: 'smtp.oakridge.org',
            port: 465,
            security: 'smtps',
            username: 'relay@oakridge.org',
            fromAddress: 'noreply@oakridge.org',
          },
        },
        'admina',
        platformCtx,
        { dnsLookup: publicDns },
      );
      assert.strictEqual(reactivated.mode, 'smtp');
      assert.strictEqual(reactivated.smtp?.hasPassword, true);
      assert.deepStrictEqual(reactivated.notes, []);
      assert.strictEqual(
        (await dk.getGateEmailSettingsRuntime(store, GATE_A.phoneNumber))?.smtp?.password,
        'paused-secret-password',
      );
      assert.strictEqual(await dk.hasGateSmtp(store, GATE_A.phoneNumber), true);

      // Missing gate returns 404 from upsertGateEmailSettings.
      await assert.rejects(
        () =>
          dk.upsertGateEmailSettings(store, '5559999', { mode: 'default' }, 'admina', platformCtx),
        (err: Error & { status?: number }) => err.status === 404,
      );
    }),
  );

  test(
    'concurrent first smtp and default saves work cleanly in both orders (fresh and after Reset)',
    withStore(async (store) => {
      await seedGates(store);
      const smtpBody = {
        mode: 'smtp' as const,
        smtp: {
          host: 'smtp.oakridge.org',
          port: 587,
          security: 'starttls' as const,
          username: 'relay@oakridge.org',
          password: 'race-password-1',
          fromAddress: 'noreply@oakridge.org',
        },
      };
      const defaultBody = { mode: 'default' as const, fromName: 'Oakridge Default' };

      for (const label of ['fresh', 'after-reset'] as const) {
        if (label === 'after-reset') {
          await dk.deleteGateEmailSettings(store, GATE_A.phoneNumber, platformCtx);
        }
        // Order 1: SMTP commits first, default waits on parent lock -> SMTP columns survive paused.
        const holdSmtp = pauseAfterParentLock(store);
        const smtpFirst = dk.upsertGateEmailSettings(
          holdSmtp.store,
          GATE_A.phoneNumber,
          smtpBody,
          'admina',
          platformCtx,
          { dnsLookup: publicDns },
        );
        await holdSmtp.locked;
        const defaultSecond = dk.upsertGateEmailSettings(
          store,
          GATE_A.phoneNumber,
          defaultBody,
          'admina',
          platformCtx,
        );
        await waitForLockWaiter(store);
        holdSmtp.release();
        await Promise.all([smtpFirst, defaultSecond]);

        const afterOrder1 = await dk.getGateEmailSettings(store, GATE_A.phoneNumber, platformCtx);
        assert.strictEqual(afterOrder1.mode, 'default', label);
        assert.strictEqual(afterOrder1.smtp?.host, 'smtp.oakridge.org', label);
        assert.strictEqual(afterOrder1.smtp?.hasPassword, true, label);
        assert.strictEqual(afterOrder1.notes?.[0]?.code, 'MODE_INACTIVE', label);
        assert.strictEqual(await dk.hasGateSmtp(store, GATE_A.phoneNumber), false, label);

        // Order 2: default commits first, SMTP waits on parent lock -> SMTP saves cleanly.
        await dk.deleteGateEmailSettings(store, GATE_A.phoneNumber, platformCtx);
        const holdDefault = pauseAfterParentLock(store);
        const defaultFirst = dk.upsertGateEmailSettings(
          holdDefault.store,
          GATE_A.phoneNumber,
          defaultBody,
          'admina',
          platformCtx,
        );
        await holdDefault.locked;
        const smtpSecond = dk.upsertGateEmailSettings(
          store,
          GATE_A.phoneNumber,
          smtpBody,
          'admina',
          platformCtx,
          { dnsLookup: publicDns },
        );
        await waitForLockWaiter(store);
        holdDefault.release();
        await Promise.all([defaultFirst, smtpSecond]);

        const afterOrder2 = await dk.getGateEmailSettings(store, GATE_A.phoneNumber, platformCtx);
        assert.strictEqual(afterOrder2.mode, 'smtp', label);
        assert.strictEqual(afterOrder2.smtp?.host, 'smtp.oakridge.org', label);
        assert.strictEqual(afterOrder2.smtp?.hasPassword, true, label);
        assert.strictEqual(
          (await dk.getGateEmailSettingsRuntime(store, GATE_A.phoneNumber))?.smtp?.password,
          'race-password-1',
          label,
        );
      }
    }),
  );

  test(
    'markGateEmailTested running alongside a first save preserves consistency in both orders',
    withStore(async (store) => {
      await seedGates(store);
      const smtpBody = {
        mode: 'smtp' as const,
        smtp: {
          host: 'smtp.oakridge.org',
          port: 587,
          security: 'starttls' as const,
          username: 'relay@oakridge.org',
          password: 'stamp-race-password',
          fromAddress: 'noreply@oakridge.org',
        },
      };

      // markGateEmailTested commits first, first smtp save waits -> SMTP saves cleanly (testedAt reset for new transport).
      const holdStamp = pauseAfterParentLock(store);
      const stampFirst = dk.markGateEmailTested(holdStamp.store, GATE_A.phoneNumber);
      await holdStamp.locked;
      const smtpAfter = dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        smtpBody,
        'admina',
        platformCtx,
        { dnsLookup: publicDns },
      );
      await waitForLockWaiter(store);
      holdStamp.release();
      const [stampedAt] = await Promise.all([stampFirst, smtpAfter]);
      assert.ok(stampedAt);
      const afterStampFirst = await dk.getGateEmailSettings(store, GATE_A.phoneNumber, platformCtx);
      assert.strictEqual(afterStampFirst.mode, 'smtp');
      assert.strictEqual(afterStampFirst.smtp?.hasPassword, true);
      assert.strictEqual(afterStampFirst.testedAt, null);

      // First smtp save commits first, markGateEmailTested waits -> SMTP columns survive and testedAt is stamped.
      await dk.deleteGateEmailSettings(store, GATE_A.phoneNumber, platformCtx);
      const holdSmtp = pauseAfterParentLock(store);
      const smtpFirst = dk.upsertGateEmailSettings(
        holdSmtp.store,
        GATE_A.phoneNumber,
        smtpBody,
        'admina',
        platformCtx,
        { dnsLookup: publicDns },
      );
      await holdSmtp.locked;
      const stampAfter = dk.markGateEmailTested(store, GATE_A.phoneNumber);
      await waitForLockWaiter(store);
      holdSmtp.release();
      await Promise.all([smtpFirst, stampAfter]);
      const afterSmtpFirst = await dk.getGateEmailSettings(store, GATE_A.phoneNumber, platformCtx);
      assert.strictEqual(afterSmtpFirst.mode, 'smtp');
      assert.strictEqual(afterSmtpFirst.smtp?.hasPassword, true);
      assert.ok(afterSmtpFirst.testedAt);
    }),
  );

  test(
    'concurrent DELETE Reset during default save stores no SMTP data; during blank-password smtp save returns 400',
    withStore(async (store) => {
      await seedGates(store);
      const seedSmtp = async () =>
        dk.upsertGateEmailSettings(
          store,
          GATE_A.phoneNumber,
          {
            mode: 'smtp',
            smtp: {
              host: 'smtp.oakridge.org',
              port: 587,
              security: 'starttls',
              username: 'relay@oakridge.org',
              password: 'reset-race-password',
              fromAddress: 'noreply@oakridge.org',
            },
          },
          'admina',
          platformCtx,
          { dnsLookup: publicDns },
        );

      // Reset commits first while default save waits -> stores NO SMTP data.
      await seedSmtp();
      const holdDel1 = pauseAfterParentLock(store);
      const del1 = dk.deleteGateEmailSettings(holdDel1.store, GATE_A.phoneNumber, platformCtx);
      await holdDel1.locked;
      const defSave = dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        { mode: 'default', fromName: 'After Reset' },
        'admina',
        platformCtx,
      );
      await waitForLockWaiter(store);
      holdDel1.release();
      const [delRes1, defRes] = await Promise.all([del1, defSave]);
      assert.strictEqual(delRes1.deleted, true);
      assert.strictEqual(defRes.mode, 'default');
      assert.strictEqual(defRes.smtp, null);
      assert.deepStrictEqual(defRes.notes, []);

      // Reset commits first while blank-password smtp save waits -> returns HTTP 400.
      await seedSmtp();
      const holdDel2 = pauseAfterParentLock(store);
      const del2 = dk.deleteGateEmailSettings(holdDel2.store, GATE_A.phoneNumber, platformCtx);
      await holdDel2.locked;
      const smtpBlankSave = dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        {
          mode: 'smtp',
          smtp: {
            host: 'smtp.oakridge.org',
            port: 587,
            security: 'starttls',
            username: 'relay@oakridge.org',
            fromAddress: 'noreply@oakridge.org',
          },
        },
        'admina',
        platformCtx,
        { dnsLookup: publicDns },
      );
      await waitForLockWaiter(store);
      holdDel2.release();
      const [delRes2] = await Promise.all([
        del2,
        assert.rejects(
          () => smtpBlankSave,
          (err: Error & { status?: number }) => err.status === 400,
        ),
      ]);
      assert.strictEqual(delRes2.deleted, true);
      assert.strictEqual(
        (await dk.getGateEmailSettings(store, GATE_A.phoneNumber, platformCtx)).smtp,
        null,
      );
    }),
  );

  test(
    'DNS lookup runs outside the database transaction so it does not hold the parent row lock',
    withStore(async (store) => {
      await seedGates(store);
      const dnsStarted = Promise.withResolvers<void>();
      const dnsRelease = Promise.withResolvers<void>();
      const blockingDns: dk.SmtpDnsLookupFn = async () => {
        dnsStarted.resolve();
        await dnsRelease.promise;
        return [{ address: '93.184.216.34', family: 4 }];
      };
      const smtpSave = dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        {
          mode: 'smtp',
          smtp: {
            host: 'smtp.oakridge.org',
            port: 587,
            security: 'starttls',
            username: 'relay@oakridge.org',
            password: 'dns-outside-tx-password',
            fromAddress: 'noreply@oakridge.org',
          },
        },
        'admina',
        platformCtx,
        { dnsLookup: blockingDns },
      );
      await dnsStarted.promise;
      // If DNS held the parent row lock, this default save would deadlock waiting on dnsRelease.
      const concurrentDefault = await dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        { mode: 'default', fromName: 'While DNS Blocked' },
        'admina',
        platformCtx,
      );
      assert.strictEqual(concurrentDefault.fromName, 'While DNS Blocked');
      dnsRelease.resolve();
      const savedSmtp = await smtpSave;
      assert.strictEqual(savedSmtp.mode, 'smtp');
      assert.strictEqual(savedSmtp.smtp?.hasPassword, true);
    }),
  );
});

describe('sendQueued outbox routing, inline logo, and per-row failure isolation', () => {
  const publicDns = makeDnsLookup({
    'smtp.gatea.org': [{ address: '93.184.216.34', family: 4 }],
    'smtp.gateb.org': [{ address: '8.8.8.8', family: 4 }],
  });

  test(
    'default mode uses fromName override / siteName fallback + replyTo; smtp mode routes with inline logo even when mailer is null',
    withStore(async (store) => {
      await seedGates(store);
      await dk.setPrefs(store, GATE_A.phoneNumber, {
        gateConfig: { siteName: 'Oakridge Estates' },
      });
      await dk.setPrefs(store, GATE_B.phoneNumber, {
        gateConfig: { siteName: 'Pinecrest Villas' },
      });
      await dk.upsertGateLogo(store, GATE_B.phoneNumber, {
        mime: 'image/png',
        bytes: VALID_PNG_1X1,
      });

      // Gate A in default mode with replyTo only (falls back to siteName for From display name).
      await dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        { mode: 'default', fromName: '', replyTo: 'hoa@oakridge.org' },
        'admina',
        { enabled: true, from: 'DoorKing <noreply@platform.example.com>' },
      );

      // Gate B in custom SMTP mode with explicit fromName + replyTo.
      await dk.upsertGateEmailSettings(
        store,
        GATE_B.phoneNumber,
        {
          mode: 'smtp',
          fromName: 'Pinecrest Gate Team',
          replyTo: 'support@pinecrest.org',
          smtp: {
            host: 'smtp.gateb.org',
            port: 587,
            security: 'starttls',
            username: 'relay@pinecrest.org',
            password: 'pine-secret',
            fromAddress: 'gate@pinecrest.org',
          },
        },
        'adminb',
        { enabled: true, from: 'DoorKing <noreply@platform.example.com>' },
        { dnsLookup: publicDns },
      );

      const htmlBody = dk.renderHtmlEmail({
        title: 'Gate notice',
        brandName: 'Pinecrest Villas',
        paragraphs: ['Hello resident!'],
      });

      await dk.queueEmail(store, {
        to: 'r1@oakridge.org',
        subject: 'Gate A default',
        text: 'Hello A',
        kind: 'alert',
        gatePhone: GATE_A.phoneNumber,
      });
      await dk.queueEmail(store, {
        to: 'r2@pinecrest.org',
        subject: 'Gate B smtp',
        text: 'Hello B',
        html: htmlBody,
        kind: 'alert',
        gatePhone: GATE_B.phoneNumber,
      });
      await dk.queueEmail(store, {
        to: 'global@example.org',
        subject: 'Platform security',
        text: 'Global notice',
        kind: 'security',
        gatePhone: null,
      });

      const platformSent: CapturedMail[] = [];
      const gateSmtpSent: Array<{ smtp: dk.GateSmtpRuntimeConfig; msg: dk.GateSmtpMessage }> = [];

      const res = await dk.sendQueued(
        store,
        {
          async sendMail(m) {
            platformSent.push(m);
          },
        },
        'DoorKing <noreply@platform.example.com>',
        () => {},
        {
          sendGateSmtp: async (smtp, msg) => {
            gateSmtpSent.push({ smtp, msg });
          },
        },
      );
      assert.deepStrictEqual(res, { sent: 3, failed: 0 });

      assert.strictEqual(platformSent.length, 2);
      const p0 = must(platformSent[0]);
      const p1 = must(platformSent[1]);
      assert.strictEqual(p0.from, '"Oakridge Estates" <noreply@platform.example.com>');
      assert.strictEqual(p0.replyTo, 'hoa@oakridge.org');
      assert.strictEqual(p1.from, 'DoorKing <noreply@platform.example.com>');
      assert.strictEqual(p1.replyTo, undefined);

      assert.strictEqual(gateSmtpSent.length, 1);
      const g0 = must(gateSmtpSent[0]);
      assert.strictEqual(g0.smtp.host, 'smtp.gateb.org');
      assert.strictEqual(g0.smtp.password, 'pine-secret');
      assert.strictEqual(g0.msg.from, '"Pinecrest Gate Team" <gate@pinecrest.org>');
      assert.strictEqual(g0.msg.replyTo, 'support@pinecrest.org');
      assert.strictEqual(g0.msg.attachments?.length, 1);
      assert.strictEqual(must(g0.msg.attachments?.[0]).cid, 'gate-logo');
      assert.ok(g0.msg.html?.includes('cid:gate-logo'));

      // Also verify fromName override in default mode takes precedence over siteName.
      await dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        { mode: 'default', fromName: 'Oakridge Management', replyTo: '' },
        'admina',
        { enabled: true, from: 'DoorKing <noreply@platform.example.com>' },
      );
      await dk.queueEmail(store, {
        to: 'r3@oakridge.org',
        subject: 'Override test',
        text: 'Hi',
        kind: 'alert',
        gatePhone: GATE_A.phoneNumber,
      });
      await dk.sendQueued(
        store,
        {
          async sendMail(m) {
            platformSent.push(m);
          },
        },
        'DoorKing <noreply@platform.example.com>',
      );
      const p2 = must(platformSent[2]);
      assert.strictEqual(p2.from, '"Oakridge Management" <noreply@platform.example.com>');
      assert.strictEqual(p2.replyTo, undefined);

      // When platform mailer is NULL, Gate B SMTP still delivers cleanly!
      await dk.queueEmail(store, {
        to: 'r4@pinecrest.org',
        subject: 'No platform mailer',
        text: 'Delivered via BYO SMTP',
        kind: 'alert',
        gatePhone: GATE_B.phoneNumber,
      });
      const resNoPlatform = await dk.sendQueued(store, null, '', () => {}, {
        sendGateSmtp: async (smtp, msg) => {
          gateSmtpSent.push({ smtp, msg });
        },
      });
      assert.deepStrictEqual(resNoPlatform, { sent: 1, failed: 0 });
      assert.strictEqual(gateSmtpSent.length, 2);
    }),
  );

  test(
    'per-row failure isolation: broken Gate A SMTP does not block Gate B SMTP or platform emails',
    withStore(async (store) => {
      await seedGates(store);

      await dk.upsertGateEmailSettings(
        store,
        GATE_A.phoneNumber,
        {
          mode: 'smtp',
          smtp: {
            host: 'smtp.gatea.org',
            port: 587,
            security: 'starttls',
            username: 'broken@gatea.org',
            password: 'wrong-password',
            fromAddress: 'gate@gatea.org',
          },
        },
        'admina',
        { enabled: true, from: 'noreply@platform.example.com' },
        { dnsLookup: publicDns },
      );
      await dk.upsertGateEmailSettings(
        store,
        GATE_B.phoneNumber,
        {
          mode: 'smtp',
          smtp: {
            host: 'smtp.gateb.org',
            port: 587,
            security: 'starttls',
            username: 'good@gateb.org',
            password: 'good-password',
            fromAddress: 'gate@gateb.org',
          },
        },
        'adminb',
        { enabled: true, from: 'noreply@platform.example.com' },
        { dnsLookup: publicDns },
      );

      const idA = await dk.queueEmail(store, {
        to: 'a@example.org',
        subject: 'A',
        text: 'A',
        kind: 'alert',
        gatePhone: GATE_A.phoneNumber,
      });
      const idB = await dk.queueEmail(store, {
        to: 'b@example.org',
        subject: 'B',
        text: 'B',
        kind: 'alert',
        gatePhone: GATE_B.phoneNumber,
      });
      const idPlatform = await dk.queueEmail(store, {
        to: 'p@example.org',
        subject: 'P',
        text: 'P',
        kind: 'security',
        gatePhone: null,
      });

      const delivered: string[] = [];
      const res = await dk.sendQueued(
        store,
        {
          async sendMail(m) {
            delivered.push(`platform:${m.to}`);
          },
        },
        'noreply@platform.example.com',
        () => {},
        {
          sendGateSmtp: async (smtp, msg) => {
            if (smtp.host === 'smtp.gatea.org') {
              throw new Error('SMTP authentication failed.');
            }
            delivered.push(`smtp:${smtp.host}:${msg.to}`);
          },
        },
      );

      assert.deepStrictEqual(res, { sent: 2, failed: 1 });
      assert.deepStrictEqual(delivered, [
        'smtp:smtp.gateb.org:b@example.org',
        'platform:p@example.org',
      ]);

      const rowA = await dk.one<{ status: string; attempts: number; error: string }>(
        store,
        'SELECT status, attempts, error FROM emails WHERE id = $1',
        [idA],
      );
      const rowB = await dk.one<{ status: string }>(
        store,
        'SELECT status FROM emails WHERE id = $1',
        [idB],
      );
      const rowP = await dk.one<{ status: string }>(
        store,
        'SELECT status FROM emails WHERE id = $1',
        [idPlatform],
      );
      assert.strictEqual(rowA?.status, 'queued');
      assert.strictEqual(rowA?.attempts, 1);
      assert.match(rowA?.error ?? '', /authentication failed/i);
      assert.strictEqual(rowB?.status, 'sent');
      assert.strictEqual(rowP?.status, 'sent');
    }),
  );

  test(
    'sendGateTestEmail attaches inline cid:gate-logo when gate has a PNG or JPEG logo configured',
    withStore(async (store) => {
      await seedGates(store);
      const jpegBytes = Buffer.from([
        0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00,
        0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x08, 0x00, 0x08, 0x01,
        0x01, 0x11, 0x00, 0xff, 0xd9,
      ]);

      // 1. Platform default mode with PNG logo (replace_name mode).
      await dk.upsertGateLogo(store, GATE_A.phoneNumber, {
        mime: 'image/png',
        bytes: VALID_PNG_1X1,
        logoMode: 'replace_name',
      });
      const platformSent: CapturedMail[] = [];
      const defaultRes = await dk.sendGateTestEmail(
        store,
        GATE_A.phoneNumber,
        'admina@oakridge.org',
        {
          mailer: {
            async sendMail(m) {
              platformSent.push(m);
            },
          },
          platformFrom: 'DoorKing <noreply@platform.example.com>',
          siteName: 'Oakridge Estates',
        },
      );
      assert.strictEqual(defaultRes.ok, true);
      assert.strictEqual(defaultRes.mode, 'default');
      assert.strictEqual(platformSent.length, 1);
      const logoP0 = must(platformSent[0]);
      assert.ok(logoP0.html?.includes('cid:gate-logo'));
      assert.ok(
        !logoP0.html?.includes('>Oakridge Estates</span>'),
        'replace_name hides text label next to inline logo',
      );
      assert.strictEqual(logoP0.attachments?.length, 1);
      assert.deepStrictEqual(logoP0.attachments?.[0], {
        filename: 'gate-logo.png',
        content: VALID_PNG_1X1,
        contentType: 'image/png',
        cid: 'gate-logo',
        contentDisposition: 'inline',
      });

      // 2. BYO SMTP mode with JPEG logo (with_name mode).
      await dk.upsertGateLogo(store, GATE_B.phoneNumber, {
        mime: 'image/jpeg',
        bytes: jpegBytes,
        logoMode: 'with_name',
      });
      await dk.upsertGateEmailSettings(
        store,
        GATE_B.phoneNumber,
        {
          mode: 'smtp',
          fromName: 'Pinecrest Villas',
          smtp: {
            host: 'smtp.gateb.org',
            port: 587,
            security: 'starttls',
            username: 'relay@pinecrest.org',
            password: 'pine-secret-password',
            fromAddress: 'gate@pinecrest.org',
          },
        },
        'adminb',
        { enabled: true, from: 'DoorKing <noreply@platform.example.com>' },
        { dnsLookup: publicDns },
      );
      const smtpSent: dk.GateSmtpMessage[] = [];
      const smtpRes = await dk.sendGateTestEmail(
        store,
        GATE_B.phoneNumber,
        'adminb@pinecrest.org',
        {
          mailer: null,
          platformFrom: '',
          siteName: 'Pinecrest Villas',
          sendGateSmtp: async (_smtp, msg) => {
            smtpSent.push(msg);
          },
        },
      );
      assert.strictEqual(smtpRes.ok, true);
      assert.strictEqual(smtpRes.mode, 'smtp');
      assert.strictEqual(smtpSent.length, 1);
      const logoS0 = must(smtpSent[0]);
      assert.ok(logoS0.html?.includes('cid:gate-logo'));
      assert.ok(
        logoS0.html?.includes('>Pinecrest Villas</span>'),
        'with_name renders brand label next to inline logo',
      );
      assert.strictEqual(logoS0.attachments?.length, 1);
      assert.deepStrictEqual(logoS0.attachments?.[0], {
        filename: 'gate-logo.jpg',
        content: jpegBytes,
        contentType: 'image/jpeg',
        cid: 'gate-logo',
        contentDisposition: 'inline',
      });
    }),
  );
});

describe('HTTP routes: GET/PUT/DELETE /api/gates/:phone/email and POST /api/gates/:phone/email/test', () => {
  const publicDns = makeDnsLookup({
    'smtp.oakridge.org': [{ address: '93.184.216.34', family: 4 }],
  });

  test('enforces gate-admin, step-up, audit events, verified admin email, sanitized test failure, and rate limits', async () => {
    const gateSent: Array<{ smtp: dk.GateSmtpRuntimeConfig; msg: dk.GateSmtpMessage }> = [];
    const platformSent: CapturedMail[] = [];
    let failGateSmtp = false;

    const runTest = withServer(
      {
        mailer: {
          async sendMail(m) {
            platformSent.push(m);
          },
        },
        gateEmailOptions: {
          dnsLookup: publicDns,
          sendGateSmtp: async (smtp, msg) => {
            if (failGateSmtp) {
              throw Object.assign(new Error('535 5.7.8 Authentication failed secret-pw-xyz'), {
                code: 'EAUTH',
                responseCode: 535,
              });
            }
            gateSent.push({ smtp, msg });
          },
        },
      },
      async ({ store, call, sessionCookieFor }) => {
        await seedGates(store);
        await dk.setPrefs(store, GATE_A.phoneNumber, { gateConfig: { siteName: 'Oakridge' } });

        const adminWeak = await sessionCookieFor('admina', { strong: false });
        const adminStrong = await sessionCookieFor('admina', { strong: true });
        const noEmailStrong = await sessionCookieFor('adminnoemail', { strong: true });
        const editorStrong = await sessionCookieFor('editora', { strong: true });

        // Unauthenticated -> 401; non-admin -> 403.
        assert.strictEqual(
          (await call('GET', `/api/gates/${GATE_A.phoneNumber}/email`)).status,
          401,
        );
        assert.strictEqual(
          (await call('GET', `/api/gates/${GATE_A.phoneNumber}/email`, { cookie: editorStrong }))
            .status,
          403,
        );
        assert.strictEqual(
          (
            await call('PUT', `/api/gates/${GATE_A.phoneNumber}/email`, {
              cookie: editorStrong,
              body: { mode: 'default' },
            })
          ).status,
          403,
        );

        // API key rejected (webOnly).
        const createdKey = await dk.createApiKey(
          store,
          GATE_A.phoneNumber,
          { name: 'Bot', role: 'admin', expiresDays: 30 },
          'admina',
        );
        assert.strictEqual(
          (
            await call('GET', `/api/gates/${GATE_A.phoneNumber}/email`, {
              headers: { Authorization: `Bearer ${createdKey.key}` },
            })
          ).status,
          403,
        );

        // GET succeeds without step-up.
        const getInitial = await call('GET', `/api/gates/${GATE_A.phoneNumber}/email`, {
          cookie: adminWeak,
        });
        assert.strictEqual(getInitial.status, 200);
        assert.strictEqual(getInitial.body.mode, 'default');
        assert.strictEqual(getInitial.body.platformEmailEnabled, true);
        assert.strictEqual(getInitial.body.platformFromAddress, 'noreply@platform.example.com');

        // Mutations and test require step-up (403 stepUp).
        const putWeak = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/email`, {
          cookie: adminWeak,
          body: { mode: 'default', fromName: 'Oakridge HOA' },
        });
        assert.strictEqual(putWeak.status, 403);
        assert.strictEqual(putWeak.body.stepUp, true);

        const delWeak = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/email`, {
          cookie: adminWeak,
        });
        assert.strictEqual(delWeak.status, 403);
        assert.strictEqual(delWeak.body.stepUp, true);

        const testWeak = await call('POST', `/api/gates/${GATE_A.phoneNumber}/email/test`, {
          cookie: adminWeak,
          body: {},
        });
        assert.strictEqual(testWeak.status, 403);
        assert.strictEqual(testWeak.body.stepUp, true);

        // PUT with strong session saves BYO SMTP and records audit event.
        const putSmtp = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/email`, {
          cookie: adminStrong,
          body: {
            mode: 'smtp',
            fromName: 'Oakridge HOA',
            replyTo: 'office@oakridge.org',
            smtp: {
              host: 'smtp.oakridge.org',
              port: 587,
              security: 'starttls',
              username: 'mailer@oakridge.org',
              password: 'secret-pw-xyz',
              fromAddress: 'gate@oakridge.org',
            },
          },
        });
        assert.strictEqual(putSmtp.status, 200);
        assert.strictEqual(putSmtp.body.mode, 'smtp');
        const smtpInfo = putSmtp.body.smtp as Record<string, unknown>;
        assert.strictEqual(smtpInfo.hasPassword, true);
        assert.strictEqual('password' in smtpInfo, false);

        const eventsAfterPut = await dk.listHistory(store, GATE_A.phoneNumber, 10);
        assert.ok(eventsAfterPut.some((e) => e.action === 'email.update' && e.user === 'admina'));

        // POST /email/test rejects admin without verified email with 400.
        const testNoEmail = await call('POST', `/api/gates/${GATE_A.phoneNumber}/email/test`, {
          cookie: noEmailStrong,
          body: {},
        });
        assert.strictEqual(testNoEmail.status, 400);

        // POST /email/test succeeds for admin with verified email and stamps testedAt.
        const testOk = await call('POST', `/api/gates/${GATE_A.phoneNumber}/email/test`, {
          cookie: adminStrong,
          body: {},
        });
        assert.strictEqual(testOk.status, 200);
        assert.strictEqual(testOk.body.ok, true);
        assert.strictEqual(testOk.body.mode, 'smtp');
        assert.strictEqual(testOk.body.sentTo, 'admina@oakridge.org');
        assert.ok(typeof testOk.body.testedAt === 'string');
        assert.strictEqual(gateSent.length, 1);
        const testMsg0 = must(gateSent[0]);
        assert.strictEqual(testMsg0.msg.to, 'admina@oakridge.org');
        assert.strictEqual(testMsg0.msg.replyTo, 'office@oakridge.org');

        const getAfterTest = await call('GET', `/api/gates/${GATE_A.phoneNumber}/email`, {
          cookie: adminWeak,
        });
        assert.strictEqual(getAfterTest.body.testedAt, testOk.body.testedAt);

        // Sanitized failure on SMTP auth error (returns 200 { ok: false, error } without leaking password).
        failGateSmtp = true;
        const testFail = await call('POST', `/api/gates/${GATE_A.phoneNumber}/email/test`, {
          cookie: adminStrong,
          body: {},
        });
        assert.strictEqual(testFail.status, 200);
        assert.strictEqual(testFail.body.ok, false);
        assert.strictEqual(testFail.body.mode, 'smtp');
        assert.match(String(testFail.body.error), /authentication failed/i);
        assert.ok(!String(testFail.body.error).includes('secret-pw-xyz'));
        failGateSmtp = false;

        // Rate limit: 3 tests already ran on gate A (noEmailStrong consumed 1 + testOk + testFail = 3).
        // Calls 4 and 5 succeed; call 6 returns 429.
        assert.strictEqual(
          (
            await call('POST', `/api/gates/${GATE_A.phoneNumber}/email/test`, {
              cookie: adminStrong,
              body: {},
            })
          ).status,
          200,
        );
        assert.strictEqual(
          (
            await call('POST', `/api/gates/${GATE_A.phoneNumber}/email/test`, {
              cookie: adminStrong,
              body: {},
            })
          ).status,
          200,
        );
        const testRateLimited = await call('POST', `/api/gates/${GATE_A.phoneNumber}/email/test`, {
          cookie: adminStrong,
          body: {},
        });
        assert.strictEqual(testRateLimited.status, 429);

        // DELETE resets settings to default and records email.delete audit event.
        const delRes = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/email`, {
          cookie: adminStrong,
        });
        assert.strictEqual(delRes.status, 200);
        assert.strictEqual(delRes.body.ok, true);
        assert.strictEqual((delRes.body.email as Record<string, unknown>).mode, 'default');
        const eventsAfterDel = await dk.listHistory(store, GATE_A.phoneNumber, 10);
        assert.ok(eventsAfterDel.some((e) => e.action === 'email.delete' && e.user === 'admina'));
      },
    );
    await runTest();
  });

  test('with global mailer === null, BYO SMTP enables gate emails/invites while self-service password reset stays 503', async () => {
    const gateSent: Array<{ smtp: dk.GateSmtpRuntimeConfig; msg: dk.GateSmtpMessage }> = [];

    const runTest = withServer(
      {
        mailer: null,
        emailFrom: '',
        gateEmailOptions: {
          dnsLookup: publicDns,
          sendGateSmtp: async (smtp, msg) => {
            gateSent.push({ smtp, msg });
          },
        },
      },
      async ({ store, call, sessionCookieFor }) => {
        await seedGates(store);
        const adminStrong = await sessionCookieFor('admina', { strong: true });

        // Before BYO SMTP: GET /emails reports emailEnabled = false.
        const emailsBefore = await call('GET', `/api/gates/${GATE_A.phoneNumber}/emails`, {
          cookie: adminStrong,
        });
        assert.strictEqual(emailsBefore.status, 200);
        assert.strictEqual(emailsBefore.body.emailEnabled, false);

        // Configure BYO SMTP on Gate A.
        const putRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/email`, {
          cookie: adminStrong,
          body: {
            mode: 'smtp',
            fromName: 'Oakridge',
            smtp: {
              host: 'smtp.oakridge.org',
              port: 587,
              security: 'starttls',
              username: 'relay@oakridge.org',
              password: 'byo-password',
              fromAddress: 'gate@oakridge.org',
            },
          },
        });
        assert.strictEqual(putRes.status, 200);
        assert.strictEqual(putRes.body.platformEmailEnabled, false);

        // Now GET /emails reports emailEnabled = true for Gate A, still false for Gate B!
        const emailsAfterA = await call('GET', `/api/gates/${GATE_A.phoneNumber}/emails`, {
          cookie: adminStrong,
        });
        assert.strictEqual(emailsAfterA.body.emailEnabled, true);

        const adminBStrong = await sessionCookieFor('adminb', { strong: true });
        const emailsAfterB = await call('GET', `/api/gates/${GATE_B.phoneNumber}/emails`, {
          cookie: adminBStrong,
        });
        assert.strictEqual(emailsAfterB.body.emailEnabled, false);

        // Creating a gate user with email & no password sends an invitation through Gate A's BYO SMTP!
        const inviteRes = await call('POST', `/api/gates/${GATE_A.phoneNumber}/users`, {
          cookie: adminStrong,
          body: { username: 'newmember', email: 'newmember@oakridge.org', role: 'readonly' },
        });
        assert.strictEqual(inviteRes.status, 201);
        assert.strictEqual(inviteRes.body.invited, true);

        // Wait briefly for the async outbox send to complete.
        for (
          let i = 0;
          i < 40 && !gateSent.some((s) => s.msg.to === 'newmember@oakridge.org');
          i++
        ) {
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.ok(
          gateSent.some(
            (s) => s.msg.to === 'newmember@oakridge.org' && s.smtp.host === 'smtp.oakridge.org',
          ),
        );

        // Self-service password reset remains strictly on global mailer -> 503.
        const resetRes = await call('POST', '/api/password-reset/request', {
          body: { identifier: 'admina@oakridge.org' },
        });
        assert.strictEqual(resetRes.status, 503);
      },
    );
    await runTest();
  });
});

describe('sendEmails outbox runner', () => {
  interface MailModule {
    mailTo: (to: string, msg: { subject: string; text: string }, kind: string) => Promise<boolean>;
    mailIdle: () => Promise<unknown>;
  }
  const mailOf = (app: Application) =>
    (app as unknown as { modules: { mail: MailModule } }).modules.mail;
  const within = (p: Promise<unknown>, ms: number): Promise<boolean> =>
    Promise.race([
      p.then(() => true),
      new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(false), ms).unref();
      }),
    ]);

  // A mailer that holds the first delivery of `subject` until the test releases it.
  function holdFirstDelivery(subject: string) {
    const sent: CapturedMail[] = [];
    let signalHeld!: () => void;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      signalHeld = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding = true;
    const mailer: dk.Mailer = {
      async sendMail(m) {
        if (holding && m.subject === subject) {
          holding = false;
          signalHeld();
          await released;
        }
        sent.push(m);
      },
    };
    return { mailer, sent, held, release };
  }

  test('an email queued while a batch is delivering goes out in a further batch straight after it, and mailIdle waits for that batch', async () => {
    const { mailer, sent, held, release } = holdFirstDelivery('First');
    await withServer({ mailer }, async ({ app }) => {
      const { mailTo, mailIdle } = mailOf(app);
      await mailIdle();
      assert.ok(await mailTo('one@oakridge.org', { subject: 'First', text: 'first' }, 'access'));
      assert.ok(await within(held, 6000), 'the first email was not picked up');
      assert.ok(await mailTo('two@oakridge.org', { subject: 'Second', text: 'second' }, 'access'));
      const idle = mailIdle();
      release();
      // Far below the 30-second timer that would otherwise be the next batch.
      assert.ok(await within(idle, 6000), 'the outbox did not settle');
      assert.deepEqual(
        sent.map((m) => m.subject),
        ['First', 'Second'],
      );
    })();
  });

  test('when the batch running fails, an email queued during it still goes out straight after, and the runner then stops', async () => {
    const { mailer, sent, held, release } = holdFirstDelivery('First');
    await withServer({ mailer }, async ({ app, store }) => {
      const { mailTo, mailIdle } = mailOf(app);
      await mailIdle();
      // Recording the first email as sent fails once, so the batch that delivered it throws.
      await store.pool.query('CREATE SEQUENCE fail_once');
      await store.pool.query(`CREATE FUNCTION fail_once() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.status = 'sent' AND NEW.subject = 'First' AND nextval('fail_once') = 1 THEN RAISE EXCEPTION 'outbox write failed'; END IF;
          RETURN NEW;
        END $$`);
      await store.pool.query(
        'CREATE TRIGGER fail_once BEFORE UPDATE ON emails FOR EACH ROW EXECUTE FUNCTION fail_once()',
      );
      assert.ok(await mailTo('one@oakridge.org', { subject: 'First', text: 'first' }, 'access'));
      assert.ok(await within(held, 6000), 'the first email was not picked up');
      assert.ok(await mailTo('two@oakridge.org', { subject: 'Second', text: 'second' }, 'access'));
      const idle = mailIdle();
      release();
      assert.ok(await within(idle, 6000), 'the outbox did not settle');
      // The first email is still queued after the failed batch, so the next batch delivers it again.
      assert.deepEqual(
        sent.map((m) => m.subject),
        ['First', 'First', 'Second'],
      );
      const rows = await dk.all<{ subject: string; status: string }>(
        store,
        'SELECT subject, status FROM emails ORDER BY id',
      );
      assert.deepEqual(
        rows.map((r) => [r.subject, r.status]),
        [
          ['First', 'sent'],
          ['Second', 'sent'],
        ],
      );
    })();
  });
});
