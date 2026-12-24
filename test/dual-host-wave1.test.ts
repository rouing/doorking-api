// Run with: node --test test/dual-host-wave1.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import type { FastifyRequest } from 'fastify';
import * as dk from '../index.ts';
import { Application } from '../web/app.ts';
import { createAuth } from '../web/auth.ts';
import { createContext } from '../web/context.ts';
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

async function withStore(fn: (store: dk.Store, dir: string) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-wave1-'));
  const store = await dk.openStore({
    connection: TEST_DB,
    keyFile: path.join(dir, 'key'),
    schema: `t_${crypto.randomBytes(6).toString('hex')}`,
  });
  try {
    await fn(store, dir);
  } finally {
    await store.pool.query(`DROP SCHEMA ${store.schema} CASCADE`);
    await dk.closeStore(store);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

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

function httpJson(
  port: number,
  method: string,
  reqPath: string,
  opts: { host?: string; origin?: string; cookie?: string; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, unknown>; cookies: string[] }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? null : JSON.stringify(opts.body);
    const headers: Record<string, string | number> = {
      Host: opts.host || `127.0.0.1:${port}`,
      ...(opts.origin && { Origin: opts.origin }),
      ...(opts.cookie && { Cookie: opts.cookie }),
      ...(payload !== null && {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      }),
    };
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      let raw = '';
      res.on('data', (chunk) => {
        raw += chunk;
      });
      res.on('end', () => {
        let parsed: Record<string, unknown>;
        try {
          parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        } catch {
          parsed = { raw };
        }
        resolve({
          status: res.statusCode || 0,
          body: parsed,
          cookies: res.headers['set-cookie'] || [],
        });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test('config: apps defaults, env overrides, and strict HTTPS validation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-cfg-apps-'));
  try {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({}), { mode: 0o600 });

    const defaults = dk.loadConfig({ file, env: {}, args: [] });
    assert.equal(
      defaults.apps.androidPlayUrl,
      'https://play.google.com/store/apps/details?id=com.doorking.gate',
    );
    assert.equal(defaults.apps.windowsStoreUrl, '');
    assert.equal(
      defaults.apps.windowsDownloadUrl,
      'https://github.com/rouing/doorking-win/releases/latest',
    );

    const overridden = dk.loadConfig({
      file,
      env: {
        ANDROID_PLAY_URL: 'https://play.example.com/app',
        WINDOWS_STORE_URL: 'https://apps.microsoft.com/detail/example',
        WINDOWS_DOWNLOAD_URL: '',
      },
      args: [],
    });
    assert.equal(overridden.apps.androidPlayUrl, 'https://play.example.com/app');
    assert.equal(overridden.apps.windowsStoreUrl, 'https://apps.microsoft.com/detail/example');
    assert.equal(overridden.apps.windowsDownloadUrl, '');

    for (const [envKey, badUrl] of [
      ['ANDROID_PLAY_URL', 'http://play.example.com/insecure'],
      ['WINDOWS_STORE_URL', 'javascript:alert(1)'],
      ['WINDOWS_DOWNLOAD_URL', 'ftp://downloads.example.com/app.msix'],
    ] as const) {
      assert.throws(
        () => dk.loadConfig({ file, env: { [envKey]: badUrl }, args: [] }),
        /must be an https:\/\/ URL/,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('public-host auth: isAllowedHost, isAllowedOrigin, relyingParty, isPublic, and ssoRedirect accept configured publicHost', async () => {
  await withStore(async (store, dir) => {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        server: {
          port: 8765,
          publicHost: 'primary.example.com',
        },
        android: {
          sha256CertFingerprints: [
            'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
          ],
        },
        paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      }),
      { mode: 0o600 },
    );

    const config = dk.loadConfig({ file, env: {}, args: [] });
    const ctx = createContext({ config, store, cameras: dk.createCameraRunner({}), mailer: null });
    const auth = createAuth(ctx);

    assert.deepEqual(ctx.PUBLIC_HOSTS, ['primary.example.com']);
    assert.ok(auth.isAllowedHost('127.0.0.1:8765'));
    assert.ok(auth.isAllowedHost('localhost:8765'));
    assert.ok(auth.isAllowedHost('primary.example.com'));
    assert.equal(auth.isAllowedHost('evil.example.net'), false);

    assert.ok(auth.isAllowedOrigin('http://127.0.0.1:8765'));
    assert.ok(auth.isAllowedOrigin('http://localhost:8765'));
    assert.ok(auth.isAllowedOrigin('https://primary.example.com'));
    assert.equal(auth.isAllowedOrigin('https://evil.example.net'), false);

    const reqFor = (host: string) => ({ headers: { host } }) as unknown as FastifyRequest;
    const provider: dk.SsoProvider = {
      id: 'g-11112222',
      name: 'Google',
      issuer: 'https://accounts.google.com',
      clientId: 'client-id-123',
      clientSecret: 'test-client-secret',
      allowedDomains: [],
      autoCreate: false,
      passwords: true,
      maxAgeHours: 0,
      scopePhone: '5550100',
    };

    for (const host of ['primary.example.com', 'PRIMARY.example.com']) {
      const lc = host.toLowerCase();
      const rp = auth.relyingParty(reqFor(host));
      assert.ok(rp);
      assert.equal(rp.rpID, lc);
      assert.ok(Array.isArray(rp.origin));
      assert.equal(rp.origin[0], `https://${lc}`);
      assert.ok(must(rp.origin[1]).startsWith('android:apk-key-hash:'));
      assert.equal(auth.isPublic(reqFor(host)), true);
      assert.equal(
        auth.ssoRedirect(reqFor(host), provider),
        `https://${lc}/api/sso/${provider.id}/callback`,
      );
    }

    assert.equal(auth.isPublic(reqFor('localhost:8765')), false);
    assert.equal(
      auth.ssoRedirect(reqFor('localhost:8765'), provider),
      `http://localhost:8765/api/sso/${provider.id}/callback`,
    );
    assert.equal(auth.relyingParty(reqFor('unknown.example.net')), null);
    assert.equal(auth.isPublic(reqFor('unknown.example.net')), false);
    assert.equal(auth.ssoRedirect(reqFor('unknown.example.net'), provider), null);
  });
});

test('email encrypted body and body_html: roundtrip, plain-text only, and NULL scrubbing on sent and given-up', async () => {
  await withStore(async (store) => {
    const delivered: Array<{
      from: string;
      to: string;
      subject: string;
      text: string;
      html?: string;
    }> = [];
    const okMailer: dk.Mailer = {
      async sendMail(msg) {
        delivered.push(msg);
      },
    };

    // 1. Multipart email: both body and body_html encrypted in DB, delivered with text + html, then scrubbed to NULL.
    const mpId = await dk.queueEmail(store, {
      to: 'alice@example.com',
      subject: 'Multipart test',
      text: 'Secret token 12345',
      html: '<p>Secret token <strong>12345</strong></p>',
      kind: 'invite',
    });
    const rawBefore = await dk.one<{ body: string | null; body_html: string | null }>(
      store,
      'SELECT body, body_html FROM emails WHERE id = $1',
      [mpId],
    );
    assert.ok(
      rawBefore?.body && !rawBefore.body.includes('12345') && !rawBefore.body.includes('__dk_mime'),
    );
    assert.ok(rawBefore?.body_html && !rawBefore.body_html.includes('12345'));

    // 2. Plain-text-only row stores body_html as NULL and delivers without html key.
    const plainId = await dk.queueEmail(store, {
      to: 'legacy@example.com',
      subject: 'Legacy plain',
      text: 'Legacy body text',
      kind: 'verify',
    });
    const plainBefore = await dk.one<{ body_html: string | null }>(
      store,
      'SELECT body_html FROM emails WHERE id = $1',
      [plainId],
    );
    assert.equal(plainBefore?.body_html, null);

    const res = await dk.sendQueued(store, okMailer, 'noreply@example.com');
    assert.deepEqual(res, { sent: 2, failed: 0 });
    assert.equal(delivered.length, 2);

    const mpDelivered = must(delivered.find((m) => m.to === 'alice@example.com'));
    assert.equal(mpDelivered.text, 'Secret token 12345');
    assert.equal(mpDelivered.html, '<p>Secret token <strong>12345</strong></p>');

    const legacyDelivered = must(delivered.find((m) => m.to === 'legacy@example.com'));
    assert.equal(legacyDelivered.text, 'Legacy body text');
    assert.equal('html' in legacyDelivered, false);

    // Both sent rows must have body and body_html scrubbed to NULL.
    const scrubbedSent = await dk.all<{
      id: number;
      status: string;
      body: string | null;
      body_html: string | null;
    }>(store, 'SELECT id, status, body, body_html FROM emails WHERE id IN ($1, $2) ORDER BY id', [
      mpId,
      plainId,
    ]);
    for (const row of scrubbedSent) {
      assert.equal(row.status, 'sent');
      assert.equal(row.body, null);
      assert.equal(row.body_html, null);
    }

    // 3. Failing email: body and body_html stay encrypted during retries and become NULL once given up ('failed').
    const failId = await dk.queueEmail(store, {
      to: 'bounce@example.com',
      subject: 'Will fail',
      text: 'Private retry content',
      html: '<p>Private retry content</p>',
      kind: 'reset',
    });
    const failMailer: dk.Mailer = {
      async sendMail() {
        throw new Error('SMTP 550 rejected');
      },
    };
    for (let attempt = 0; attempt < 6; attempt++) {
      await dk.run(store, 'UPDATE emails SET next_try = now() WHERE id = $1', [failId]);
      await dk.sendQueued(store, failMailer, 'noreply@example.com');
      if (attempt < 5) {
        const mid = await dk.one<{ status: string; body: string | null; body_html: string | null }>(
          store,
          'SELECT status, body, body_html FROM emails WHERE id = $1',
          [failId],
        );
        assert.equal(mid?.status, 'queued');
        assert.ok(mid?.body && !mid.body.includes('Private retry content'));
        assert.ok(mid?.body_html && !mid.body_html.includes('Private retry content'));
      }
    }
    const afterGiveUp = await dk.one<{
      status: string;
      attempts: number;
      body: string | null;
      body_html: string | null;
      error: string;
    }>(store, 'SELECT status, attempts, body, body_html, error FROM emails WHERE id = $1', [
      failId,
    ]);
    assert.equal(afterGiveUp?.status, 'failed');
    assert.equal(afterGiveUp?.body, null);
    assert.equal(afterGiveUp?.body_html, null);
    assert.match(afterGiveUp?.error || '', /SMTP 550/);
  });
});

test('HTML email escaping, invite CTA buttons, and welcome template rendering', () => {
  const xss = '<script>alert("xss")</script>\' & <b>bold</b>';
  assert.equal(
    dk.escapeHtml(xss),
    '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&#39; &amp; &lt;b&gt;bold&lt;/b&gt;',
  );

  const app = 'https://gate.example.com';
  const templates = [
    dk.messages.verify(app, xss, 'tok-verify'),
    dk.messages.emailChanged(xss, 'new@example.com'),
    dk.messages.reset(app, xss, 'tok-reset'),
    dk.messages.invite(app, xss, xss, xss, 'tok-invite'),
    dk.messages.residentInvite(app, 'res@example.com', xss, '101', 'tok-res'),
    dk.messages.accessGranted(app, xss, xss, xss, 'admin'),
    dk.messages.roleChanged(app, xss, xss, xss, 'editor'),
    dk.messages.accessRemoved(xss, xss, xss),
    dk.messages.security(app, xss, xss),
    dk.messages.gateAlert(app, xss, xss, xss, xss),
    dk.messages.welcome(app, xss, xss, {
      androidPlayUrl: 'https://play.google.com/store/apps/details?id=com.doorking.gate',
      androidDownloadUrl: '/download',
      windowsStoreUrl: 'https://apps.microsoft.com/detail/example',
      windowsDownloadUrl: 'https://github.com/rouing/doorking-win/releases/latest',
    }),
  ];

  for (const msg of templates) {
    assert.ok(msg.subject.length > 0);
    assert.ok(msg.text.length > 0);
    assert.ok(msg.html.includes('#1F5E94'));
    assert.ok(msg.html.includes('#F8F9FB'));
    assert.ok(msg.html.includes('max-width:560px'));
    assert.equal(msg.html.includes('<script>'), false, `unescaped <script> in ${msg.subject}`);
    assert.ok(msg.html.includes('&lt;script&gt;'), `escaped text missing in ${msg.subject}`);
  }

  // Staff and resident invite emails include web + app launcher CTAs and doorking:// deep link.
  const staffInvite = dk.messages.invite(app, 'alice', 'bob', 'Oak Gate', 'tok123');
  assert.ok(staffInvite.html.includes('Set Up Account'));
  assert.ok(staffInvite.html.includes('Open in DoorKing App'));
  assert.ok(staffInvite.html.includes('https://gate.example.com/#invite=tok123'));
  assert.ok(staffInvite.html.includes('https://gate.example.com/open-app#invite=tok123'));
  assert.ok(staffInvite.text.includes('https://gate.example.com/open-app#invite=tok123'));
  assert.ok(
    staffInvite.text.includes(
      'doorking://invite?server=https%3A%2F%2Fgate.example.com&token=tok123',
    ),
  );

  const resInvite = dk.messages.residentInvite(app, 'res@example.com', 'Oak Gate', '101', 'tok456');
  assert.ok(resInvite.html.includes('Set Up Account'));
  assert.ok(resInvite.html.includes('Open in DoorKing App'));
  assert.ok(resInvite.html.includes('https://gate.example.com/open-app#invite=tok456'));
  assert.ok(
    resInvite.text.includes('doorking://invite?server=https%3A%2F%2Fgate.example.com&token=tok456'),
  );

  // Welcome message (staff & resident)
  const welcomeStaff = dk.messages.welcome(app, 'alice', 'Oak Gate', {
    androidPlayUrl: 'https://play.google.com/store/apps/details?id=com.doorking.gate',
    androidDownloadUrl: '/download',
    windowsStoreUrl: '',
    windowsDownloadUrl: 'https://github.com/rouing/doorking-win/releases/latest',
  });
  assert.equal(welcomeStaff.subject, 'Welcome to Oak Gate');
  assert.ok(welcomeStaff.html.includes('Open DoorKing App'));
  assert.ok(welcomeStaff.html.includes('Open Web App'));
  assert.ok(welcomeStaff.html.includes('https://gate.example.com/open-app'));
  assert.ok(welcomeStaff.html.includes('https://gate.example.com/download'));
  assert.ok(welcomeStaff.html.includes('https://github.com/rouing/doorking-win/releases/latest'));
  assert.equal(welcomeStaff.html.includes('Microsoft Store'), false);
  assert.ok(welcomeStaff.html.includes('Add to Home Screen'));
  assert.ok(welcomeStaff.text.includes('https://gate.example.com/download'));
  assert.ok(welcomeStaff.text.includes('Add to Home Screen'));

  const welcomeResident = dk.messages.welcome(
    app,
    'resident1',
    'Oak Gate',
    {},
    { isResident: true },
  );
  assert.equal(welcomeResident.subject, 'Welcome to Oak Gate Resident Portal');
  assert.ok(welcomeResident.text.includes('Resident Portal'));
  assert.ok(welcomeResident.html.includes('Add to Home Screen'));
});

test('encodeInviteData and parseInviteData fail closed on malformed or incomplete token payloads', () => {
  const staffJson = dk.encodeInviteData({
    email: 'Alice@Example.COM',
    phone: '(555) 010-0',
    kind: 'staff',
  });
  assert.deepEqual(dk.parseInviteData(staffJson), {
    email: 'alice@example.com',
    phone: '5550100',
    kind: 'staff',
  });

  const residentJson = dk.encodeInviteData({
    email: 'res@example.com',
    phone: '5550100',
    kind: 'resident',
  });
  assert.deepEqual(dk.parseInviteData(residentJson), {
    email: 'res@example.com',
    phone: '5550100',
    kind: 'resident',
  });

  assert.equal(dk.parseInviteData('plain@example.com'), null);
  assert.equal(dk.parseInviteData('{not-valid-json'), null);
  assert.equal(dk.parseInviteData('{"foo":"bar"}'), null);
  assert.equal(dk.parseInviteData('{"email":"a@example.com"}'), null);
  assert.equal(dk.parseInviteData('{"email":"a@example.com","kind":"admin"}'), null);
  assert.equal(dk.parseInviteData('{"email":"   ","kind":"staff"}'), null);
  assert.equal(dk.parseInviteData('[]'), null);
});

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

test('server E2E: /api/session apps info, invite acceptance sends welcome email, and resident invites work', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-wave1-srv-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const port = await freePort();
  const apkFile = path.join(dir, 'doorking.apk');
  fs.writeFileSync(apkFile, 'fake-apk');
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: {
        port,
        publicHost: 'gate1.example.com',
      },
      android: { apkPath: apkFile },
      apps: {
        androidPlayUrl: 'https://play.google.com/store/apps/details?id=com.doorking.gate',
        windowsStoreUrl: 'https://apps.microsoft.com/detail/doorking',
        windowsDownloadUrl: 'https://github.com/rouing/doorking-win/releases/latest',
      },
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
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
    storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
    mailer,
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
    // 1. Logged-out GET /api/session succeeds on publicHost and exposes `apps`.
    const expectedApps = {
      androidPlayUrl: 'https://play.google.com/store/apps/details?id=com.doorking.gate',
      androidDownloadUrl: '/download',
      windowsStoreUrl: 'https://apps.microsoft.com/detail/doorking',
      windowsDownloadUrl: 'https://github.com/rouing/doorking-win/releases/latest',
    };
    const res = await httpJson(port, 'GET', '/api/session', { host: 'gate1.example.com' });
    assert.equal(res.status, 200);
    assert.equal(res.body.loggedIn, false);
    assert.deepEqual(res.body.apps, expectedApps);

    // Unknown Host is rejected.
    const badHost = await httpJson(port, 'GET', '/api/session', { host: 'rogue.example.net' });
    assert.equal(badHost.status, 403);

    // Seed admin + gate so we can test staff invite -> welcome email and logged-in /api/session.
    await dk.createUser(store, {
      username: 'admin',
      password: 'correct horse battery',
      email: 'admin@example.com',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.confirmEmail(store, 'admin', 'admin@example.com');
    await dk.run(
      store,
      `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, verified, system_family)
       VALUES ('5550100', $1, 'dks', $2, 'admin', now(), true, 'series30')`,
      [dk.encrypt(store, '1234'), dk.encrypt(store, 'secret')],
    );
    await dk.grantAccess(store, '5550100', 'admin', 'admin', 'setup');
    await dk.setPrefs(store, '5550100', { gateConfig: { siteName: 'Cedar Entry' } });

    // Sign in on the public host with matching Origin -> gets Secure cookie + apps on logged-in session.
    const signIn = await httpJson(port, 'POST', '/api/session', {
      host: 'gate1.example.com',
      origin: 'https://gate1.example.com',
      body: { user: 'admin', password: 'correct horse battery' },
    });
    assert.equal(signIn.status, 200);
    const sidCookie = signIn.cookies.find((c) => c.startsWith('sid=')) || '';
    assert.ok(sidCookie.includes('Secure'), 'public host must set Secure cookie');

    const loggedInSession = await httpJson(port, 'GET', '/api/session', {
      host: 'gate1.example.com',
      cookie: sidCookie.split(';')[0],
    });
    assert.equal(loggedInSession.status, 200);
    assert.equal(loggedInSession.body.loggedIn, true);
    assert.deepEqual(loggedInSession.body.apps, expectedApps);

    // 2. Step-up + invite staff user via real API route -> multipart invite -> check -> accept -> welcome email.
    const stepUp = await httpJson(port, 'POST', '/api/me/step-up', {
      host: 'gate1.example.com',
      origin: 'https://gate1.example.com',
      cookie: sidCookie.split(';')[0],
      body: { password: 'correct horse battery' },
    });
    assert.equal(stepUp.status, 200);

    const inviteRes = await httpJson(port, 'POST', '/api/gates/5550100/users', {
      host: 'gate1.example.com',
      origin: 'https://gate1.example.com',
      cookie: sidCookie.split(';')[0],
      body: { username: 'alice', email: 'alice@example.com', role: 'readonly' },
    });
    assert.equal(inviteRes.status, 201);

    const inviteEmail = await waitFor(() =>
      sent.find((m) => m.to === 'alice@example.com' && /invited/i.test(m.subject)),
    );
    assert.ok(inviteEmail.html && inviteEmail.html.includes('Set Up Account'));
    assert.ok(inviteEmail.html.includes('Open in DoorKing App'));
    assert.ok(inviteEmail.html.includes('/open-app#invite='));
    const tokMatch = /#invite=([A-Za-z0-9_-]+)/.exec(inviteEmail.text);
    assert.ok(tokMatch, 'invite token should appear in invite email text');
    const staffTok = tokMatch[1];

    const check = await httpJson(port, 'POST', '/api/invite/check', {
      host: 'gate1.example.com',
      origin: 'https://gate1.example.com',
      body: { token: staffTok },
    });
    assert.equal(check.status, 200);
    assert.deepEqual(check.body, {
      username: 'alice',
      email: 'alice@example.com',
      isResident: false,
      allowSocialLogin: false,
    });

    const accept = await httpJson(port, 'POST', '/api/invite', {
      host: 'gate1.example.com',
      origin: 'https://gate1.example.com',
      body: { token: staffTok, password: 'my new secret pass' },
    });
    assert.equal(accept.status, 200);

    const welcome = await waitFor(() =>
      sent.find((m) => m.to === 'alice@example.com' && m.subject === 'Welcome to Cedar Entry'),
    );
    assert.ok(welcome.html && welcome.html.includes('Open DoorKing App'));
    assert.ok(welcome.html.includes('https://gate1.example.com/download'));
    assert.ok(welcome.html.includes('https://apps.microsoft.com/detail/doorking'));

    // 3. Resident invite token sets isResident=true and sends Resident Portal welcome email.
    await dk.createUser(store, {
      username: 'resuser',
      email: 'resident@example.com',
      createdBy: 'admin',
      invite: true,
    });
    await dk.grantAccess(store, '5550100', 'resuser', 'readonly', 'admin');
    const resTok = await dk.createToken(
      store,
      'invite',
      'resuser',
      dk.encodeInviteData({ email: 'resident@example.com', phone: '5550100', kind: 'resident' }),
    );
    const checkRes = await httpJson(port, 'POST', '/api/invite/check', {
      host: 'gate1.example.com',
      origin: 'https://gate1.example.com',
      body: { token: resTok },
    });
    assert.equal(checkRes.status, 200);
    assert.deepEqual(checkRes.body, {
      username: 'resuser',
      email: 'resident@example.com',
      isResident: true,
      allowSocialLogin: false,
    });

    const acceptRes = await httpJson(port, 'POST', '/api/invite', {
      host: 'gate1.example.com',
      origin: 'https://gate1.example.com',
      body: { token: resTok, password: 'resident pass phrase' },
    });
    assert.equal(acceptRes.status, 200);

    const resWelcome = await waitFor(() =>
      sent.find(
        (m) =>
          m.to === 'resident@example.com' && m.subject === 'Welcome to Cedar Entry Resident Portal',
      ),
    );
    assert.ok(resWelcome.html && resWelcome.html.includes('Resident Portal'));

    // 5. SSO invite completion parses JSON token data and returns invitePhone.
    await dk.createUser(store, {
      username: 'ssouser',
      email: 'sso@example.com',
      createdBy: 'admin',
      invite: true,
    });
    await dk.grantAccess(store, '5550100', 'ssouser', 'editor', 'admin');
    const ssoTok = await dk.createToken(
      store,
      'invite',
      'ssouser',
      dk.encodeInviteData({ email: 'sso@example.com', phone: '5550100', kind: 'staff' }),
    );
    const ssoDone = await dk.completeSso(
      store,
      {
        id: 'google',
        name: 'Google',
        issuer: 'https://accounts.google.com',
        clientId: 'cid',
        clientSecret: 'csec',
        allowedDomains: [],
        autoCreate: false,
        passwords: true,
        maxAgeHours: 0,
        scopePhone: '5550100',
      },
      {
        mode: 'invite',
        inviteToken: ssoTok,
        identity: {
          subject: 'sub-sso-1',
          email: 'sso@example.com',
          emailVerified: true,
          name: '',
          hd: '',
          groups: [],
          auth: { amr: [], acr: '', authTime: null },
        },
        strong: false,
        native: false,
      },
    );
    assert.deepEqual(ssoDone, {
      username: 'ssouser',
      outcome: 'invite-accepted',
      invitePhone: '5550100',
    });
    const ssoUserAfter = await dk.getUser(store, 'ssouser');
    assert.equal(ssoUserAfter?.email, 'sso@example.com');
    assert.equal(ssoUserAfter?.invited, false);

    // 6. Changing pending_email after invite issuance must NOT roll back account activation or lock out the user.
    await dk.createUser(store, {
      username: 'changedmail',
      email: 'old@example.com',
      createdBy: 'admin',
      invite: true,
    });
    const changedTok = await dk.createToken(
      store,
      'invite',
      'changedmail',
      dk.encodeInviteData({ email: 'old@example.com', phone: '5550100', kind: 'staff' }),
    );
    await dk.run(
      store,
      "UPDATE users SET pending_email = 'new@example.com' WHERE username = 'changedmail'",
    );
    const acceptChanged = await httpJson(port, 'POST', '/api/invite', {
      host: 'gate1.example.com',
      origin: 'https://gate1.example.com',
      body: { token: changedTok, password: 'a valid changed mail pass' },
    });
    assert.equal(acceptChanged.status, 200);
    const changedAfter = await dk.getUser(store, 'changedmail');
    assert.equal(changedAfter?.invited, false);
    assert.equal(changedAfter?.email, '');
    assert.equal(changedAfter?.pendingEmail, 'new@example.com');
  } finally {
    await app.stop();
    const client = new pg.Client(TEST_DB);
    await client.connect();
    try {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await client.end();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
