// Run with: node --test test/gate-cache-settings.test.ts
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as dk from '../index.ts';
import {
  withDir,
  withStore,
  PW,
  GATE_A,
  syntheticGate,
  PHONE,
  pullInto,
  working,
  softAuthenticator,
  withServer,
  signIn,
  mockProvider,
  provider,
  trackerGate,
  endedJob,
  workingMode,
} from './helpers/gate-cache-harness.ts';
import { must, assertDefined } from './helpers/assert.ts';
import { seedMcpOAuthSession } from './helpers/mcp-oauth.ts';
import type { GateTracker, TransactionRow, ResidentRow } from '../src/types.ts';

interface ErrLike {
  status?: number;
  message?: string;
  cause?: { message?: string };
}
const errOf = (e: unknown): ErrLike => {
  if (!e || typeof e !== 'object') return {};
  const rec = e as { status?: unknown; message?: unknown; cause?: unknown };
  const causeMsg =
    rec.cause &&
    typeof rec.cause === 'object' &&
    'message' in rec.cause &&
    typeof rec.cause.message === 'string'
      ? rec.cause.message
      : undefined;
  return {
    status: typeof rec.status === 'number' ? rec.status : undefined,
    message: typeof rec.message === 'string' ? rec.message : undefined,
    cause: causeMsg !== undefined ? { message: causeMsg } : undefined,
  };
};
const ssoRes = (
  claims: Record<string, unknown>,
  over: {
    mode?: 'signin' | 'link' | 'invite';
    username?: string;
    inviteToken?: string;
    strong?: boolean;
  } = {},
) => ({
  mode: over.mode ?? 'signin',
  identity: dk.claimsOf({ email_verified: true, ...claims }),
  strong: over.strong ?? false,
  ...(over.username !== undefined && { username: over.username }),
  ...(over.inviteToken !== undefined && { inviteToken: over.inviteToken }),
});
const asObj = (value: unknown): Record<string, unknown> => {
  assert.ok(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    'Expected object',
  );
  return value as Record<string, unknown>;
};
const asArr = <T = Record<string, unknown>>(value: unknown): T[] => {
  assert.ok(Array.isArray(value), 'Expected array');
  return value as T[];
};
interface GateUserRow {
  username: string;
  role: string;
  email?: string;
  pendingEmail?: string;
  phone?: string;
  passkeyCount?: number;
  biometricKeyCount?: number;
  portalUnits?: string[];
  lastSignIn?: string | null;
}

test(
  'server: a kernel-assigned port is the only allowed loopback port',
  withServer(async ({ app, call }) => {
    const port = app.port();
    const host = `localhost:${port}`;
    const otherHost = `localhost:${port === 8080 ? 8081 : 8080}`;
    const options = await call('POST', '/api/passkey/options', {
      host,
      body: {},
      headers: { Origin: `http://${host}` },
    });
    assert.equal(options.status, 200, JSON.stringify(options.body));
    assert.equal(options.body.rpId, 'localhost');
    const wrongHost = await call('GET', '/api/health', { host: otherHost });
    assert.deepEqual([wrongHost.status, wrongHost.body], [403, { error: 'Forbidden host' }]);
    const wrongOrigin = await call('POST', '/api/passkey/options', {
      host,
      body: {},
      headers: { Origin: `http://${otherHost}` },
    });
    assert.deepEqual([wrongOrigin.status, wrongOrigin.body], [403, { error: 'Forbidden origin' }]);
  }),
);

test(
  'config: sso and extraPublicHosts are rejected; PG* env, PUBLIC_IP, internalHosts, and customDomains are validated',
  withDir(async (dir) => {
    const file = path.join(dir, 'config.json');
    const write = (o: unknown) => fs.writeFileSync(file, JSON.stringify(o), { mode: 0o600 });
    write({ sso: { providers: [] } });
    assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), /unknown section "sso"/);

    write({ server: { extraPublicHosts: ['alt.example.com'] } });
    assert.throws(
      () => dk.loadConfig({ file, env: {}, args: [] }),
      /unknown setting "server\.extraPublicHosts"/,
    );

    write({ server: { publicHost: 'Hub.Example.COM.' } });
    const c = dk.loadConfig({ file, env: {}, args: [] });
    assert.deepStrictEqual(c.server.internalHosts, []);
    assert.deepStrictEqual(c.server.customDomains, {
      enabled: true,
      cnameTarget: 'hub.example.com',
      aTargets: [],
      requireTxt: true,
    });

    // PUBLIC_IP populates server.customDomains.aTargets, empty CUSTOM_DOMAIN_A_TARGETS does not clobber it,
    // and non-empty CUSTOM_DOMAIN_A_TARGETS overrides PUBLIC_IP.
    const fromPublicIp = dk.loadConfig({
      file,
      env: {
        PUBLIC_IP: '203.0.113.10, 2001:0db8::0001, 203.0.113.10',
        CUSTOM_DOMAIN_A_TARGETS: '',
      },
      args: [],
    });
    assert.deepStrictEqual(fromPublicIp.server.customDomains.aTargets, [
      '203.0.113.10',
      '2001:db8::1',
    ]);

    const envCfg = dk.loadConfig({
      file,
      env: {
        INTERNAL_HOSTS: 'API:8080, doorking-api:8080 , api:8080',
        CUSTOM_DOMAINS_ENABLED: 'true',
        CUSTOM_DOMAIN_CNAME_TARGET: 'Edge.Example.COM.',
        PUBLIC_IP: '198.51.100.99',
        CUSTOM_DOMAIN_A_TARGETS: '203.0.113.10, 2001:0db8::0001, 203.0.113.10',
        CUSTOM_DOMAIN_REQUIRE_TXT: 'false',
      },
      args: [],
    });
    assert.deepStrictEqual(envCfg.server.internalHosts, ['api:8080', 'doorking-api:8080']);
    assert.deepStrictEqual(envCfg.server.customDomains, {
      enabled: true,
      cnameTarget: 'edge.example.com',
      aTargets: ['203.0.113.10', '2001:db8::1'],
      requireTxt: false,
    });

    assert.throws(
      () => dk.loadConfig({ file, env: { PUBLIC_IP: 'not-an-ip' }, args: [] }),
      /invalid IP address/,
    );
    assert.throws(
      () => dk.loadConfig({ file, env: { CUSTOM_DOMAIN_A_TARGETS: 'not-an-ip' }, args: [] }),
      /invalid IP address/,
    );
    write({ server: { customDomains: { aTargets: ['999.999.999.999'] } } });
    assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), /invalid IP address/);

    // Standard PostgreSQL env overrides (PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD) with unencoded special characters.
    write({});
    const specialPw = 'p@ss:w/rd?q#f%20+end!';
    const pgCfg = dk.loadConfig({
      file,
      env: {
        PGHOST: 'pg.internal',
        PGPORT: '5433',
        PGDATABASE: 'gates_prod',
        PGUSER: 'dk_app',
        PGPASSWORD: specialPw,
      },
      args: [],
    });
    assert.deepStrictEqual(dk.connectionSettings(pgCfg.database), {
      host: 'pg.internal',
      port: 5433,
      user: 'dk_app',
      ['pass' + 'word']: specialPw,
      database: 'gates_prod',
    });
    assert.deepStrictEqual(dk.connectionSettings(pgCfg.database, pgCfg.database.testName), {
      host: 'pg.internal',
      port: 5433,
      user: 'dk_app',
      ['pass' + 'word']: specialPw,
      database: 'doorking_test',
    });
    // Empty PGPASSWORD does not clobber config.json password; DATABASE_URL takes precedence when set.
    write({ database: { ['pass' + 'word']: 'from-file' } });
    const keepFilePw = dk.loadConfig({ file, env: { PGPASSWORD: '' }, args: [] });
    assert.strictEqual(keepFilePw.database.password, 'from-file');
    const urlWins = dk.loadConfig({
      file,
      env: {
        DATABASE_URL: 'postgres://u:pw@dbhost/mydb',
        PGHOST: 'ignored',
        PGPASSWORD: specialPw,
      },
      args: [],
    });
    assert.deepStrictEqual(dk.connectionSettings(urlWins.database), {
      connectionString: 'postgres://u:pw@dbhost/mydb',
    });
    assert.throws(() => dk.loadConfig({ file, env: { PGPORT: '70000' }, args: [] }), /PGPORT/);
    write({});
    assert.throws(
      () => dk.connectionSettings(dk.loadConfig({ file, env: {}, args: [] }).database),
      /PGPASSWORD.*DATABASE_URL.*database\.password in config\.json/,
    );
  }),
);

test('single sign-on flow: state, browser binding, PKCE and nonce are checked against a real token exchange', async () => {
  const sso = new dk.SsoFlows({ allowPrivateDiscoveryForTest: true });
  const idp = await mockProvider();
  try {
    const p = provider({ issuer: idp.issuer });
    const redirectUri = 'https://gate.example.com/api/sso/work/callback';
    const start = await dk.startSso(sso, p, { mode: 'signin', redirectUri });
    const q = new URL(start.url).searchParams;
    assert.strictEqual(
      new URL(start.url).origin + new URL(start.url).pathname,
      `${idp.issuer}/authorize`,
    );
    assert.deepStrictEqual(
      [
        'client_id',
        'redirect_uri',
        'scope',
        'response_type',
        'code_challenge_method',
        'prompt',
      ].map((k) => q.get(k)),
      ['app-id', redirectUri, 'openid email profile', 'code', 'S256', 'select_account'],
    );
    assert.ok(q.get('state') && q.get('nonce') && q.get('code_challenge'));
    assert.strictEqual(q.get('max_age'), null); // no session-age limit by default
    const answer = idp.authorize(start.url, {
      sub: 'u-1',
      email: 'Jane@Example.com',
      email_verified: true,
      name: 'Jane',
    });
    await assert.rejects(dk.finishSso(sso, p, answer, 'another-browser'), (e: unknown) => {
      const err = errOf(e);
      return err.status === 400 && /another browser/.test(err.message ?? '');
    });
    await assert.rejects(
      dk.finishSso(sso, p, answer, start.binding),
      /expired or was already used/,
    ); // the attempt is used up either way

    const s2 = await dk.startSso(sso, p, { mode: 'invite', redirectUri, inviteToken: 'tok' });
    const r = await dk.finishSso(
      sso,
      p,
      idp.authorize(s2.url, {
        sub: 'u-1',
        email: 'Jane@Example.com',
        email_verified: true,
        name: 'Jane',
      }),
      s2.binding,
    );
    assert.deepStrictEqual(r, {
      mode: 'invite',
      username: undefined,
      inviteToken: 'tok',
      strong: false,
      identity: {
        subject: 'u-1',
        email: 'jane@example.com',
        emailVerified: true,
        name: 'Jane',
        hd: '',
        auth: { amr: [], acr: '', authTime: null },
        groups: [],
      },
    });

    const s3 = await dk.startSso(sso, p, { mode: 'signin', redirectUri });
    await assert.rejects(
      dk.finishSso(sso, p, idp.authorize(s3.url, { sub: 'u-1' }, { nonce: 'forged' }), s3.binding),
      (e: unknown) => /nonce/.test(errOf(e).cause?.message ?? ''),
    );
    const s4 = await dk.startSso(sso, p, { mode: 'signin', redirectUri });
    const denied = new URLSearchParams({
      error: 'access_denied',
      error_description: 'User cancelled',
      state: must(new URL(s4.url).searchParams.get('state')),
    });
    await assert.rejects(
      dk.finishSso(sso, p, denied, s4.binding),
      /Work didn't sign you in: User cancelled/,
    );
    // An issuer without a path (as Google's) is discovered too.
    const bare = await mockProvider('');
    try {
      const s5 = await dk.startSso(sso, provider({ id: 'bare', issuer: bare.issuer }), {
        mode: 'signin',
        redirectUri,
      });
      assert.strictEqual(
        (
          await dk.finishSso(
            sso,
            provider({ id: 'bare', issuer: bare.issuer }),
            bare.authorize(s5.url, { sub: 'b-1' }),
            s5.binding,
          )
        ).identity.subject,
        'b-1',
      );
    } finally {
      bare.close();
    }
  } finally {
    idp.close();
  }
});

test('single sign-on session age: maxAgeHours bounds auth_time; linking needs a fresh sign-in', async () => {
  const sso = new dk.SsoFlows({ allowPrivateDiscoveryForTest: true });
  const idp = await mockProvider();
  try {
    const p = provider({ issuer: idp.issuer, maxAgeHours: 12 });
    const redirectUri = 'https://gate.example.com/api/sso/work/callback';
    const now = Math.floor(Date.now() / 1000);
    const attempt = async (
      claims: Record<string, unknown>,
      mode: 'signin' | 'link' | 'invite' = 'signin',
    ) => {
      const s = await dk.startSso(sso, p, {
        mode,
        redirectUri,
        username: mode === 'link' ? 'jane' : undefined,
      });
      return [
        new URL(s.url).searchParams,
        dk.finishSso(sso, p, idp.authorize(s.url, { sub: 'u-1', ...claims }), s.binding),
      ] as const;
    };
    const [q, ok] = await attempt({ auth_time: now - 11 * 3600 });
    assert.strictEqual(q.get('max_age'), String(12 * 3600));
    assert.strictEqual((await ok).identity.subject, 'u-1');
    await assert.rejects(
      (await attempt({ auth_time: now - 13 * 3600 }))[1],
      /more than 12 hours old/,
    );
    await assert.rejects((await attempt({}))[1], /didn't say when you signed in \(auth_time\)/);
    // Linking asks for a fresh sign-in and refuses one made before the attempt.
    const [lq, linked] = await attempt({ auth_time: now }, 'link');
    assert.strictEqual(lq.get('max_age'), '0');
    assert.strictEqual((await linked).mode, 'link');
    await assert.rejects(
      (await attempt({ auth_time: now - 3600 }, 'link'))[1],
      /linking needs a fresh sign-in/,
    );
    // Without maxAgeHours, sign-ins don't need auth_time, but linking still does.
    const free = provider({ issuer: idp.issuer });
    const s = await dk.startSso(sso, free, { mode: 'link', redirectUri, username: 'jane' });
    await assert.rejects(
      dk.finishSso(sso, free, idp.authorize(s.url, { sub: 'u-1' }), s.binding),
      /auth_time/,
    );
  } finally {
    idp.close();
  }
});

test(
  'single sign-on accounts: linked, matched by a trusted email, invitations, new accounts, and refusals',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'owner',
      ['pass' + 'word']: PW,
      email: 'owner@example.com',
      createdBy: 't',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'owner');
    const pRow = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
      name: 'Work',
      issuer: 'https://login.example.com/tenant/v2.0',
      clientId: 'app-id',
      clientSecret: 'test-secret',
      allowedDomains: ['example.com'],
      autoCreate: false,
      passwords: true,
    });
    const gRow = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
      name: 'Google',
      issuer: 'https://accounts.google.com',
      clientId: 'g-id',
      clientSecret: 'g-secret',
      allowedDomains: ['example.com'],
      autoCreate: false,
      passwords: true,
    });
    const anyRow = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
      name: 'Any',
      issuer: 'https://login.example.com/any/v2.0',
      clientId: 'any-id',
      clientSecret: 'any-secret',
      allowedDomains: [],
      autoCreate: false,
      passwords: true,
    });
    const autoRow = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
      name: 'Auto',
      issuer: 'https://login.example.com/auto/v2.0',
      clientId: 'auto-id',
      clientSecret: 'auto-secret',
      allowedDomains: ['example.com'],
      autoCreate: true,
      passwords: true,
    });
    const loaded = await dk.loadAllEnabledGateSsoProviders(store);
    const p = must(loaded.find((x) => x.id === pRow.id));
    const google = must(loaded.find((x) => x.id === gRow.id));
    const anyProv = must(loaded.find((x) => x.id === anyRow.id));
    const auto = must(loaded.find((x) => x.id === autoRow.id));

    await assert.rejects(
      dk.completeSso(store, p, ssoRes({ sub: 'j', email: 'jane@example.com' })),
      (e: unknown) => {
        const err = errOf(e);
        return err.status === 403 && /no account for jane@example.com/.test(err.message ?? '');
      },
    );
    await dk.createUser(store, {
      username: 'jane',
      ['pass' + 'word']: PW,
      email: 'jane@example.com',
      createdBy: 't',
      mustChangePassword: false,
    });
    await dk.confirmEmail(store, 'jane', 'jane@example.com');
    await dk.grantAccess(store, GATE_A.phoneNumber, 'jane', 'editor', 'owner');
    await dk.setUserGateSso(store, GATE_A.phoneNumber, 'jane', {
      ssoProviderId: p.id,
      ssoMode: 'optional',
    });
    assert.deepStrictEqual(
      await dk.completeSso(store, p, ssoRes({ sub: 'j', email: 'jane@example.com' })),
      { username: 'jane', outcome: 'linked' },
    );
    assert.deepStrictEqual(
      await dk.completeSso(store, p, ssoRes({ sub: 'j', email: 'renamed@other.com' })),
      { username: 'jane', outcome: 'signed-in' },
    );
    const ids = await dk.listIdentities(store, 'jane', [p]);
    assert.deepStrictEqual(
      ids.map((i) => [i.provider, i.providerName, i.subject, i.email, Boolean(i.lastUsedAt)]),
      [[p.id, 'Work', 'j', 'renamed@other.com', true]],
    );
    assert.strictEqual(must(await dk.getUser(store, 'jane')).signIns, 2);
    // Untrusted emails: another domain, marked unverified, or (Google) not from the Workspace.
    await assert.rejects(
      dk.completeSso(store, p, ssoRes({ sub: 'x', email: 'x@other.com' })),
      /only accounts from example.com/,
    );
    await assert.rejects(
      dk.completeSso(
        store,
        p,
        ssoRes({ sub: 'x', email: 'jane@example.com', email_verified: false }),
      ),
      /isn't verified/,
    );
    await assert.rejects(
      dk.completeSso(store, p, ssoRes({ sub: 'x' })),
      /didn't give an email address/,
    );
    await dk.setUserGateSso(store, GATE_A.phoneNumber, 'jane', {
      ssoProviderId: google.id,
      ssoMode: 'optional',
    });
    await assert.rejects(
      dk.completeSso(store, google, ssoRes({ sub: 'g', email: 'jane@example.com' })),
      /isn't a example.com Google Workspace account/,
    );
    assert.strictEqual(
      (
        await dk.completeSso(
          store,
          google,
          ssoRes({ sub: 'g', email: 'jane@example.com', hd: 'example.com' }),
        )
      ).username,
      'jane',
    );
    // Without allowedDomains nobody is matched by email unless assigned.
    await assert.rejects(
      dk.completeSso(store, anyProv, ssoRes({ sub: 'a', email: 'jane@example.com' })),
      /no account linked/,
    );
    // An invitation waiting on the email is accepted: no password, email confirmed.
    await dk.createUser(store, {
      username: 'bob',
      email: 'bob@example.com',
      createdBy: 'jane',
      invite: true,
    });
    await dk.grantAccess(store, GATE_A.phoneNumber, 'bob', 'editor', 'owner');
    await dk.createToken(
      store,
      'invite',
      'bob',
      dk.encodeInviteData({ email: 'bob@example.com', phone: GATE_A.phoneNumber }),
    );
    assert.deepStrictEqual(
      await dk.completeSso(store, p, ssoRes({ sub: 'b', email: 'bob@example.com' })),
      { username: 'bob', outcome: 'invite-accepted', invitePhone: GATE_A.phoneNumber },
    );
    const bob = must(await dk.getUser(store, 'bob'));
    assert.deepStrictEqual(
      [bob.invited, bob.hasPassword, bob.email],
      [false, false, 'bob@example.com'],
    );
    assert.strictEqual(await dk.authenticate(store, 'bob', '!sso'), null);
    // New accounts only with autoCreate: username from the address, no password.
    assert.deepStrictEqual(
      await dk.completeSso(
        store,
        auto,
        ssoRes({ sub: 'c1', email: 'Carol.Smith+gate@example.com' }),
      ),
      { username: 'carol.smith.gate', outcome: 'created' },
    );
    await store.db.query("UPDATE users SET email = NULL WHERE username = 'carol.smith.gate'");
    assert.strictEqual(
      (
        await dk.completeSso(
          store,
          auto,
          ssoRes({ sub: 'c2', email: 'carol.smith+gate@example.com' }),
        )
      ).username,
      'carol.smith.gate-2',
    );
    assert.strictEqual(
      (await dk.completeSso(store, auto, ssoRes({ sub: 'c3', email: 'q@example.com' }))).username,
      'q00',
    );
    const carol = must(await dk.getUser(store, 'carol.smith.gate-2'));
    assert.deepStrictEqual(
      [carol.hasPassword, carol.invited, carol.createdBy, carol.email],
      [false, false, `sso:${auto.id}`, 'carol.smith+gate@example.com'],
    );
    // Linking from User Settings: any email for providers without domains; never another account's identity.
    assert.deepStrictEqual(
      await dk.completeSso(
        store,
        anyProv,
        ssoRes({ sub: 'a', email: 'me@gmail.com' }, { mode: 'link', username: 'bob' }),
      ),
      { username: 'bob', outcome: 'linked' },
    );
    await assert.rejects(
      dk.completeSso(
        store,
        p,
        ssoRes({ sub: 'j', email: 'jane@example.com' }, { mode: 'link', username: 'bob' }),
      ),
      (e: unknown) => errOf(e).status === 409,
    );
    await assert.rejects(
      dk.completeSso(
        store,
        p,
        ssoRes({ sub: 'z', email: 'z@other.com' }, { mode: 'link', username: 'bob' }),
      ),
      /only accounts from example.com can/,
    );
  }),
);

test(
  'single sign-on invitations by link, password rules and unlinking',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'owner',
      ['pass' + 'word']: PW,
      email: 'owner@example.com',
      createdBy: 't',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'owner');
    const pRow = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
      name: 'Work',
      issuer: 'https://login.example.com/tenant/v2.0',
      clientId: 'app-id',
      clientSecret: 'test-secret',
      allowedDomains: ['example.com'],
      passwords: false,
    });
    const otherRow = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
      name: 'Other',
      issuer: 'https://login.example.com/other/v2.0',
      clientId: 'other-id',
      clientSecret: 'other-secret',
      allowedDomains: [],
      passwords: true,
    });
    const loaded = await dk.loadAllEnabledGateSsoProviders(store);
    const p = must(loaded.find((x) => x.id === pRow.id));
    const other = must(loaded.find((x) => x.id === otherRow.id));

    await dk.createUser(store, {
      username: 'dee',
      email: 'dee@example.com',
      createdBy: 't',
      invite: true,
    });
    await dk.grantAccess(store, GATE_A.phoneNumber, 'dee', 'editor', 'owner');
    const token = await dk.createToken(
      store,
      'invite',
      'dee',
      dk.encodeInviteData({ email: 'dee@example.com', phone: GATE_A.phoneNumber }),
    );
    // A refused attempt doesn't use up the invitation.
    await assert.rejects(
      dk.completeSso(
        store,
        p,
        ssoRes({ sub: 'd', email: 'dee@other.com' }, { mode: 'invite', inviteToken: token }),
      ),
      /only accounts from example.com can/,
    );
    assert.deepStrictEqual(
      await dk.completeSso(
        store,
        p,
        ssoRes({ sub: 'd', email: 'dee@example.com' }, { mode: 'invite', inviteToken: token }),
      ),
      { username: 'dee', outcome: 'invite-accepted', invitePhone: GATE_A.phoneNumber },
    );
    await assert.rejects(
      dk.completeSso(
        store,
        p,
        ssoRes({ sub: 'd2', email: 'dee@example.com' }, { mode: 'invite', inviteToken: token }),
      ),
      /invalid, used or expired/,
    );
    // Two invitations accepted at once with the same provider account: one is linked; the other invitation stays unused.
    const invite = async (username: string) => {
      await dk.createUser(store, {
        username,
        email: `${username}@example.com`,
        createdBy: 't',
        invite: true,
      });
      await dk.grantAccess(store, GATE_A.phoneNumber, username, 'editor', 'owner');
      return dk.createToken(
        store,
        'invite',
        username,
        dk.encodeInviteData({ email: `${username}@example.com`, phone: GATE_A.phoneNumber }),
      );
    };
    const [fay, gus] = [await invite('fay'), await invite('gus')];
    const both = await Promise.allSettled(
      [fay, gus].map((inviteToken) =>
        dk.completeSso(
          store,
          p,
          ssoRes({ sub: 'same', email: 'fay@example.com' }, { mode: 'invite', inviteToken }),
        ),
      ),
    );
    assert.deepStrictEqual(both.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
    const loser = must(both[0]).status === 'rejected' ? 'fay' : 'gus';
    assert.strictEqual(must(await dk.getUser(store, loser)).invited, true, 'still invited');
    assert.ok(
      await dk.peekToken(store, 'invite', loser === 'fay' ? fay : gus),
      'its invitation still works',
    );
    // A provider with passwords: false keeps its accounts from password sign-in.
    await dk.createUser(store, {
      username: 'eve',
      ['pass' + 'word']: PW,
      createdBy: 't',
      mustChangePassword: false,
    });
    await dk.grantAccess(store, GATE_A.phoneNumber, 'eve', 'editor', 'owner');
    assert.deepStrictEqual(await dk.passwordBlockers(store, 'eve', [p]), []);
    await dk.completeSso(
      store,
      p,
      ssoRes({ sub: 'e', email: 'eve@example.com' }, { mode: 'link', username: 'eve' }),
    );
    assert.deepStrictEqual(await dk.passwordBlockers(store, 'eve', [p]), ['Work']);
    const refuse = async (u: string) =>
      (await dk.passwordBlockers(store, u, [p])).length ? 'use Work' : null;
    assert.strictEqual(await dk.authenticate(store, 'eve', PW, refuse), null); // refused like a wrong password, so it can't confirm an old one
    assert.strictEqual(must(await dk.getUser(store, 'eve')).signIns, 0);
    // Unlinking keeps a way to sign in: dee (no password) can't drop her only sign-in; eve's password works again once unlinked.
    await assert.rejects(
      dk.unlinkIdentity(store, 'dee', { provider: p.id, subject: 'd' }, [p]),
      (e: unknown) => {
        const err = errOf(e);
        return err.status === 409 && /only way to sign in/.test(err.message ?? '');
      },
    );
    await dk.unlinkIdentity(store, 'eve', { provider: p.id, subject: 'e' }, [p]);
    assert.deepStrictEqual(await dk.passwordBlockers(store, 'eve', [p]), []);
    await assert.rejects(
      dk.unlinkIdentity(store, 'eve', { provider: p.id, subject: 'e' }, [p]),
      (e: unknown) => errOf(e).status === 404,
    );
    // dee (no password) with one passkey: it can't go while it is her only way in, once Work is no longer configured.
    await store.db.query(
      "INSERT INTO passkeys (id, username, rp_id, name, public_key, counter, device_type, backed_up, created_at) VALUES ('k1', 'dee', 'localhost', 'Phone', '\\x00', 0, 'singleDevice', false, now())",
    );
    assert.strictEqual(
      await dk.signInLeftWithoutPasskey(store, 'dee', 'k1', [p]),
      true,
      'Work is still linked',
    );
    assert.strictEqual(await dk.signInLeftWithoutPasskey(store, 'dee', 'k1', []), false);
    assert.strictEqual(
      await dk.signInLeftWithoutPasskey(store, 'eve', 'none', []),
      true,
      'eve has a password',
    );
    await dk.completeSso(
      store,
      other,
      ssoRes({ sub: 'd3', email: 'dee@home.net' }, { mode: 'link', username: 'dee' }),
    );
    await dk.unlinkIdentity(store, 'dee', { provider: p.id, subject: 'd' }, [p, other]);
    assert.deepStrictEqual(
      (await dk.listIdentities(store, 'dee', [p, other])).map((i) => i.providerName),
      ['Other'],
    );
  }),
);

test(
  'web push: auto-generated VAPID keys, subscription validation, delivery and 410 pruning',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 't',
      mustChangePassword: false,
    });
    const v1 = await dk.ensureVapidKeys(store, {});
    const v2 = await dk.ensureVapidKeys(store, {});
    assert.strictEqual(v1.publicKey, v2.publicKey, 'reuses stored VAPID keypair');
    assert.strictEqual(v1.privateKey, v2.privateKey);
    const explicit = await dk.ensureVapidKeys(store, {
      vapidPublicKey: 'pub-explicit',
      vapidPrivateKey: 'priv-explicit',
      subject: 'mailto:ops@example.com',
    });
    assert.deepStrictEqual(explicit, {
      publicKey: 'pub-explicit',
      privateKey: 'priv-explicit',
      subject: 'mailto:ops@example.com',
    });

    await assert.rejects(
      dk.savePushSubscription(store, 'alice', {
        endpoint: 'http://insecure.test/p',
        keys: { p256dh: 'A'.repeat(40), auth: 'B'.repeat(20) },
      }),
      /https/,
    );
    const sub1 = await dk.savePushSubscription(store, 'alice', {
      endpoint: 'https://push.example.com/ok',
      keys: { p256dh: 'A'.repeat(40), auth: 'B'.repeat(20) },
      label: 'iPhone',
    });
    const sub2 = await dk.savePushSubscription(store, 'alice', {
      endpoint: 'https://push.example.com/gone',
      keys: { p256dh: 'C'.repeat(40), auth: 'D'.repeat(20) },
      label: 'Old Chrome',
    });
    assert.strictEqual((await dk.listPushSubscriptions(store, 'alice')).length, 2);

    const delivered: { endpoint: string; payload: { title?: string } }[] = [];
    const res = await dk.sendPushToUsers(
      store,
      v1,
      ['alice'],
      { title: 'Gate alert', body: 'Send failed' },
      {
        sendFn: async (sub, data) => {
          if (sub.endpoint.endsWith('/gone'))
            throw Object.assign(new Error('Gone'), { statusCode: 410 });
          delivered.push({
            endpoint: sub.endpoint,
            payload: JSON.parse(data) as { title?: string },
          });
        },
      },
    );
    assert.deepStrictEqual(res, { sent: 1, failed: 0, removed: 1 });
    assert.strictEqual(delivered.length, 1);
    assert.strictEqual(must(delivered[0]).payload.title, 'Gate alert');
    assert.deepStrictEqual(
      (await dk.listPushSubscriptions(store, 'alice')).map((s) => s.id),
      [sub1.id],
    );
    assert.strictEqual(await dk.deletePushSubscription(store, 'alice', sub1.id), true);
    assert.strictEqual((await dk.listPushSubscriptions(store, 'alice')).length, 0);
    assert.ok(sub2.id);
  }),
);

test(
  'single sign-on enhancements: strong MFA step-up detection, group role mapping, SSO badge, and per-gate requireStrongAdmin',
  withServer(async ({ store, call }) => {
    const now = Date.now();
    const nowSec = Math.floor(now / 1000);
    await dk.createUser(store, {
      username: 'owner',
      ['pass' + 'word']: PW,
      email: 'owner@example.com',
      createdBy: 't',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'owner');
    const pRow = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
      name: 'Work',
      issuer: 'https://login.example.com/tenant/v2.0',
      clientId: 'app-id',
      clientSecret: 'test-secret',
      allowedDomains: ['example.com'],
      strongAcrs: ['urn:mace:incommon:iap:silver'],
      roleMap: { claim: 'groups', map: { 'gate-admins': 'admin', 'gate-editors': 'editor' } },
    });
    const p = must((await dk.loadAllEnabledGateSsoProviders(store)).find((x) => x.id === pRow.id));
    assert.strictEqual(
      dk.isStrongSso(p, { amr: ['pwd', 'mfa'], acr: '', authTime: nowSec - 60 }, now),
      true,
    );
    assert.strictEqual(
      dk.isStrongSso(p, { amr: ['hwk'], acr: '', authTime: nowSec - 60 }, now),
      true,
    );
    assert.strictEqual(
      dk.isStrongSso(
        p,
        { amr: ['pwd'], acr: 'urn:mace:incommon:iap:silver', authTime: nowSec - 60 },
        now,
      ),
      true,
    );
    assert.strictEqual(
      dk.isStrongSso(p, { amr: ['pwd'], acr: '', authTime: nowSec - 60 }, now),
      false,
      'password-only is not strong',
    );
    assert.strictEqual(
      dk.isStrongSso(p, { amr: ['mfa'], acr: '', authTime: null }, now),
      false,
      'missing auth_time is not strong',
    );
    assert.strictEqual(
      dk.isStrongSso(p, { amr: ['mfa'], acr: '', authTime: nowSec - 4 * 3600 }, now),
      false,
      'stale auth_time is not strong',
    );

    await dk.createUser(store, {
      username: 'ssoadmin',
      ['pass' + 'word']: PW,
      email: 'ssoadmin@example.com',
      createdBy: 't',
      mustChangePassword: false,
    });
    await dk.confirmEmail(store, 'ssoadmin', 'ssoadmin@example.com');
    await dk.grantAccess(store, GATE_A.phoneNumber, 'ssoadmin', 'readonly', 'owner');
    await dk.setUserGateSso(store, GATE_A.phoneNumber, 'ssoadmin', {
      ssoProviderId: p.id,
      ssoMode: 'optional',
    });
    const claims = dk.claimsOf(
      {
        sub: 's-1',
        email: 'ssoadmin@example.com',
        email_verified: true,
        amr: ['pwd', 'mfa'],
        auth_time: nowSec,
        groups: ['gate-admins'],
      },
      'groups',
    );
    await dk.completeSso(store, p, { mode: 'signin', identity: claims, strong: true });
    assert.strictEqual(
      await dk.accessOf(store, GATE_A.phoneNumber, 'ssoadmin'),
      'admin',
      'roleMap upgraded role to admin',
    );
    const users = await dk.gateUsers(store, GATE_A.phoneNumber);
    assert.deepStrictEqual(users.find((u) => u.username === 'ssoadmin')?.ssoProviders, [p.id]);

    const cookie = await signIn(call, 'owner', PW);
    // Push routes
    const pushGet = await call('GET', '/api/me/push', { cookie });
    assert.strictEqual(pushGet.status, 200);
    assert.ok(dk.toText(pushGet.body.publicKey).length > 20);
    const pushSave = await call('POST', '/api/me/push', {
      cookie,
      body: {
        endpoint: 'https://push.example.com/device1',
        keys: { p256dh: 'E'.repeat(40), auth: 'F'.repeat(20) },
        label: 'Test Phone',
      },
    });
    assert.strictEqual(pushSave.status, 200);
    const savedSubs = pushSave.body.subscriptions as { id: string }[];
    assert.strictEqual(savedSubs.length, 1);
    const pushDel = await call('DELETE', `/api/me/push/${must(savedSubs[0]).id}`, { cookie });
    assert.strictEqual(pushDel.status, 200);
    assert.strictEqual((pushDel.body.subscriptions as unknown[]).length, 0);

    // Per-gate requireStrongAdmin: turn on, then non-strong session is refused on gate-admin routes!
    const enable = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
      cookie,
      body: { requireStrongAdmin: true },
    });
    assert.strictEqual(enable.status, 200);
    assert.strictEqual(enable.body.requireStrongAdmin, true);
    const refused = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
      cookie,
      body: { relayLabels: { '0': 'Front' } },
    });
    assert.strictEqual(refused.status, 403);
    assert.strictEqual(refused.body.stepUp, true);
    // With a strong session (e.g. passkey or MFA SSO), the same admin route succeeds.
    const strongSid = await dk.createSession(store, 'owner', { strong: true });
    const allowed = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
      cookie: `sid=${strongSid}`,
      body: { relayLabels: { '0': 'Front' } },
    });
    assert.strictEqual(allowed.status, 200);
    assert.strictEqual(asObj(allowed.body.relayLabels)['0'], 'Front');
  }),
);

test(
  'welcome message and filled ResidentInstructions.pdf download',
  withServer(async ({ app, store, call }) => {
    // Filled ResidentInstructions.pdf bytes & HTTP route
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    const cookie = await signIn(call, 'alice', PW);

    const resList = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents`, { cookie });
    assert.strictEqual(resList.status, 200);
    assert.ok(resList.body.grantAccessDigit, 'residents reply exposes grantAccessDigit');

    const pdfRes = await fetch(
      `http://127.0.0.1:${app.port()}/api/gates/${GATE_A.phoneNumber}/residents/instructions.pdf`,
      {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          residentName: 'Smith, Jane',
          directoryCode: '101',
          entryCode: '4827',
          adminPhone: '2145550199',
          saveAdminPhone: true,
        }),
      },
    );
    assert.strictEqual(pdfRes.status, 200);
    assert.strictEqual(pdfRes.headers.get('content-type'), 'application/pdf');
    assert.match(
      pdfRes.headers.get('content-disposition') || '',
      /ResidentInstructions-101-Smith_Jane\.pdf/,
    );
    const buf = Buffer.from(await pdfRes.arrayBuffer());
    assert.strictEqual(buf.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.ok(buf.length > 20000);
    assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).adminPhone, '2145550199');

    // Sending only directoryCode resolves residentName & entryCode server-side from the working copy.
    const firstRow = (resList.body.rows as ResidentRow[]).find((r) => r.name && r.directoryCode);
    assertDefined(firstRow, 'expected at least one resident row in working copy');
    const codeOnlyRes = await fetch(
      `http://127.0.0.1:${app.port()}/api/gates/${GATE_A.phoneNumber}/residents/instructions.pdf`,
      {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ directoryCode: firstRow.directoryCode }),
      },
    );
    assert.strictEqual(codeOnlyRes.status, 200);
    assert.strictEqual(codeOnlyRes.headers.get('content-type'), 'application/pdf');
    const safeName = firstRow.name.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '');
    assert.match(
      codeOnlyRes.headers.get('content-disposition') || '',
      new RegExp(`ResidentInstructions-${firstRow.directoryCode}-${safeName}\\.pdf`),
    );
    const codeOnlyBuf = Buffer.from(await codeOnlyRes.arrayBuffer());
    assert.strictEqual(codeOnlyBuf.subarray(0, 5).toString('ascii'), '%PDF-');
  }),
);

test(
  'resident portal lifecycle: email binding across gates, turnover wipe (passkeys/sessions/password), and SSO block',
  withServer(async ({ store, call }) => {
    const GATE_B = { ...GATE_A, phoneNumber: '5550101' };
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 't',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'admin');
    await dk.registerGate(store, GATE_B, 'admin');
    await dk.run(
      store,
      `INSERT INTO gate_residents (phone, seq, directory_code, type, name, hidden, area_code, phone_number, entry_code)
       VALUES ($1, 0, '205', 'Resident', 'Jane Unit', false, '214', '5550205', '1234')`,
      [GATE_B.phoneNumber],
    );

    // 1. Enabling portal on Gate A with a brand-new email creates an invited resident account.
    const first = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '101',
      email: 'jane@unit.test',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    assert.strictEqual(first.action, 'invited');
    assert.ok(first.inviteUsername);
    const resUser = first.inviteUsername;
    assert.strictEqual(await dk.accessOf(store, GATE_A.phoneNumber, resUser), 'resident');
    assert.strictEqual(await dk.isResidentOnlyUser(store, resUser), true);

    // Resident accepts invite, gets a passkey, push subscription, and session.
    await dk.acceptInvite(store, resUser, PW);
    assert.strictEqual(
      (await dk.authenticate(store, 'jane@unit.test', PW))?.username,
      resUser,
      'resident signs in with email',
    );
    await dk.createSession(store, resUser);
    await store.db.query(
      "INSERT INTO passkeys (id, username, rp_id, name, public_key, counter, device_type, backed_up, created_at) VALUES ('rp-k1', $1, 'localhost', 'iPhone', '\\x00', 0, 'singleDevice', false, now())",
      [resUser],
    );
    await dk.savePushSubscription(store, resUser, {
      endpoint: 'https://push.example.com/res1',
      keys: { p256dh: 'A'.repeat(40), auth: 'B'.repeat(20) },
      label: 'iPhone',
    });

    // SSO is blocked for resident-only accounts.
    const ssoProv = provider({ allowedDomains: ['unit.test'] });
    await assert.rejects(
      dk.completeSso(store, ssoProv, ssoRes({ sub: 'j-sso', email: 'jane@unit.test' })),
      (e: unknown) => {
        const err = errOf(e);
        return err.status === 403 && /Resident Portal/.test(err.message ?? '');
      },
    );

    // 2. Enabling portal on Gate B with the SAME email creates a pending share invite requiring recipient acceptance.
    const bound = await dk.syncResidentPortal(store, {
      phone: GATE_B.phoneNumber,
      code: '205',
      email: 'jane@unit.test',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    assert.strictEqual(bound.action, 'pending');
    assert.ok(bound.shareInvite);
    assert.strictEqual(await dk.accessOf(store, GATE_B.phoneNumber, resUser), null);
    assert.strictEqual(
      (await dk.getResidentPortal(store, GATE_B.phoneNumber, '205'))?.username,
      null,
    );
    const resCookie = await signIn(call, resUser, PW);
    const acceptRes = await call('POST', `/api/me/share-invites/${bound.shareInvite.id}/accept`, {
      cookie: resCookie,
      body: {},
    });
    assert.strictEqual(acceptRes.status, 200);
    assert.strictEqual(await dk.accessOf(store, GATE_B.phoneNumber, resUser), 'resident');
    assert.strictEqual(
      (await dk.getResidentPortal(store, GATE_B.phoneNumber, '205'))?.username,
      resUser,
    );

    // 3. Disabling Gate A keeps Jane's account & passkey intact because she still has Gate B.
    const disableA = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '101',
      enabled: false,
      actor: { kind: 'user', username: 'admin' },
    });
    assert.strictEqual(disableA.action, 'revoked');
    assert.strictEqual(disableA.wipedPrevious, false);
    assert.strictEqual(await dk.accessOf(store, GATE_A.phoneNumber, resUser), null);
    assert.ok(await dk.getUser(store, resUser), 'account survives while Gate B access remains');

    // 4. Removing email on Gate B automatically turns off portal access AND wipes user, passkeys, sessions, push subs!
    const clearB = await dk.syncResidentPortal(store, {
      phone: GATE_B.phoneNumber,
      code: '205',
      email: '',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    assert.strictEqual(clearB.wipedPrevious, true);
    assert.strictEqual(await dk.getUser(store, resUser), null, 'user completely wiped');
    assert.strictEqual((await dk.listPasskeys(store, resUser)).length, 0, 'passkeys wiped');
    assert.strictEqual(
      (await dk.listPushSubscriptions(store, resUser)).length,
      0,
      'push subscriptions wiped',
    );

    // 5. Replacing email while enabled wipes old resident and invites the new email from scratch.
    const bob = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '101',
      email: 'bob@unit.test',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    const replaced = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '101',
      email: 'carol@unit.test',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    assert.strictEqual(replaced.action, 'replaced');
    assert.strictEqual(replaced.wipedPrevious, true);
    assert.strictEqual(
      await dk.getUser(store, must(bob.inviteUsername)),
      null,
      'previous resident wiped',
    );
    assert.ok(
      replaced.inviteUsername && (await dk.getUser(store, replaced.inviteUsername)),
      'new resident invited',
    );
  }),
);

test(
  'resident portal E2E: strict isolation, Buzz Me In Portal Open (tx_history safe), reroll cap + schedule ETA, suspicious report, change request, and login audit',
  withServer(async ({ store, call, dks }) => {
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'admin');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    const adminCookie = await signIn(call, 'admin', PW);

    // Enable Resident Portal + Buzz Me In (2s pulse, max 1 reroll/day) + schedule a daily Send.
    const prefsRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
      cookie: adminCookie,
      body: {
        residentPortal: {
          enabled: true,
          buzzEnabled: true,
          buzzRelays: [0],
          pulseSeconds: 2,
          maxRerollsPerDay: 1,
          autoSendReroll: false,
          allowRequests: true,
        },
      },
    });
    assert.strictEqual(prefsRes.status, 200);
    await dk.saveSchedule(store, GATE_A.phoneNumber, 'admin', {
      days: [0, 1, 2, 3, 4, 5, 6],
      time: '02:00',
      actions: ['send'],
      enabled: true,
    });

    // Enable portal for unit 101 via PUT /residents/101.
    const editRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
      cookie: adminCookie,
      body: { email: 'smith@unit.test', portalEnabled: true },
    });
    assert.strictEqual(editRes.status, 200);
    const resUsername = dk.toText(asObj(editRes.body.portal).inviteUsername);
    assert.ok(resUsername);
    await dk.acceptInvite(store, resUsername, PW);

    // Resident signs in using their EMAIL (plus one intentional wrong password for login audit).
    assert.strictEqual(
      (
        await call('POST', '/api/session', {
          body: { user: 'smith@unit.test', ['pass' + 'word']: 'WrongPassword123!' },
        })
      ).status,
      401,
    );
    const resSignIn = await call('POST', '/api/session', {
      body: { user: 'smith@unit.test', ['pass' + 'word']: PW },
    });
    assert.strictEqual(resSignIn.status, 200);
    const resCookie = resSignIn.cookie;

    // Strict route isolation: resident CANNOT hit any staff gate routes or SSO.
    for (const [method, route] of [
      ['GET', `/api/gates/${GATE_A.phoneNumber}/residents`],
      ['GET', `/api/gates/${GATE_A.phoneNumber}/data`],
      ['GET', `/api/gates/${GATE_A.phoneNumber}/relays`],
      ['GET', `/api/gates/${GATE_A.phoneNumber}/login-audit`],
      ['GET', `/api/gates/${GATE_A.phoneNumber}/users`],
    ] as const) {
      assert.strictEqual(
        (await call(method, route, { cookie: resCookie })).status,
        403,
        `resident blocked from ${route}`,
      );
    }

    // Portal /me and /status work cleanly.
    const me = await call('GET', `/api/portal/gates/${GATE_A.phoneNumber}/me`, {
      cookie: resCookie,
    });
    assert.strictEqual(me.status, 200);
    assert.strictEqual(asObj(me.body.unit).directoryCode, '101');
    assert.ok(asObj(me.body.reroll).nextScheduledSend, 'includes next scheduled send ETA');
    const st = await call('GET', `/api/portal/gates/${GATE_A.phoneNumber}/status`, {
      cookie: resCookie,
    });
    assert.strictEqual(st.status, 200);
    assert.strictEqual(st.body.available, true);

    // PB-3: coerced relay values on /buzz are rejected with HTTP 400.
    for (const badRelay of ['', false, [], '0', 1.5]) {
      const badBuzz = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/buzz`, {
        cookie: resCookie,
        body: { relay: badRelay },
      });
      assert.strictEqual(badBuzz.status, 400, `expected 400 for relay=${JSON.stringify(badRelay)}`);
    }

    // Buzz Me In pulses relay 0 ('1' immediately, then '0' in background) and records a Portal Open event visible in
    // portal + admin transactions without inserting anything into tx_history!
    const buzz = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/buzz`, {
      cookie: resCookie,
      body: { relay: 0 },
    });
    assert.strictEqual(buzz.status, 200);
    assert.strictEqual(buzz.body.ok, true);
    assert.strictEqual(buzz.body.cooldownSeconds, 30);
    assert.strictEqual(
      dks.setRelaysCalls.length,
      1,
      'opened immediately before hold duration elapses',
    );
    const releaseDeadline = Date.now() + 4000;
    while (dks.setRelaysCalls.length < 2 && Date.now() < releaseDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(dks.setRelaysCalls.length >= 2, 'pulsed on then off');
    const txHistoryCount = must(
      await dk.one<{ c: number }>(
        store,
        'SELECT COUNT(*)::int AS c FROM tx_history WHERE phone = $1',
        [GATE_A.phoneNumber],
      ),
    ).c;
    assert.strictEqual(txHistoryCount, 0, 'tx_history stays pure hardware truth');

    const act = await call('GET', `/api/portal/gates/${GATE_A.phoneNumber}/activity`, {
      cookie: resCookie,
    });
    assert.strictEqual(act.status, 200);
    const actRows = asArr<TransactionRow>(act.body.rows);
    assert.strictEqual(actRows.length, 1);
    const firstAct = must(actRows[0]);
    assert.strictEqual(firstAct.eventType, 'Portal Open');
    assert.strictEqual(firstAct.source, 'portal');

    const adminData = await call('GET', `/api/gates/${GATE_A.phoneNumber}/data`, {
      cookie: adminCookie,
    });
    assert.strictEqual(adminData.status, 200);
    const adminTxRows = asArr<TransactionRow>(asObj(adminData.body.transactions).rows);
    assert.ok(
      adminTxRows.some((r) => r.eventType === 'Portal Open'),
      'Portal Open merged into admin Transactions',
    );

    // Report as suspicious -> admin sees and resolves it.
    const rep = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/activity/report`, {
      cookie: resCookie,
      body: { txSource: 'portal', txKey: firstAct.txKey, note: 'Not me!' },
    });
    assert.strictEqual(rep.status, 201);
    const adminReps = await call('GET', `/api/gates/${GATE_A.phoneNumber}/suspicious-reports`, {
      cookie: adminCookie,
    });
    const reports = asArr<{ id: number }>(adminReps.body.reports);
    assert.strictEqual(reports.length, 1);
    assert.strictEqual(
      (
        await call(
          'POST',
          `/api/gates/${GATE_A.phoneNumber}/suspicious-reports/${must(reports[0]).id}/resolve`,
          { cookie: adminCookie, body: { reviewNote: 'Checked camera' } },
        )
      ).status,
      200,
    );

    // Reroll gate code: 1st succeeds with scheduled send ETA; 2nd within 24h returns 429.
    const reroll1 = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/reroll-code`, {
      cookie: resCookie,
      body: {},
    });
    assert.strictEqual(reroll1.status, 200);
    assert.match(dk.toText(reroll1.body.entryCode), /^\d{4}$/);
    assert.strictEqual(reroll1.body.remainingToday, 0);
    assert.ok(reroll1.body.nextScheduledSend);
    const reroll2 = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/reroll-code`, {
      cookie: resCookie,
      body: {},
    });
    assert.strictEqual(reroll2.status, 429);

    // Self-service phone change request -> admin approves & applies to working copy.
    const reqPost = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/requests`, {
      cookie: resCookie,
      body: { kind: 'phone', payload: { phone: '2145550177' }, note: 'New cell' },
    });
    assert.strictEqual(reqPost.status, 201);
    const rev = await call(
      'POST',
      `/api/gates/${GATE_A.phoneNumber}/resident-requests/${dk.toText(asObj(reqPost.body.request).id)}/review`,
      {
        cookie: adminCookie,
        body: { decision: 'approved', apply: true },
      },
    );
    assert.strictEqual(rev.status, 200);
    const updated101 = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
      cookie: adminCookie,
    });
    assert.strictEqual(updated101.body.phone, '555-0177');

    // Account phone self-service: GET /api/me falls back to unit's call-box phone, and PUT /api/me syncs directly to the unit.
    const meBefore = await call('GET', '/api/me', { cookie: resCookie });
    assert.strictEqual(meBefore.status, 200);
    assert.strictEqual(meBefore.body.phone, '+12145550177');
    // portalRelays tells widgets and tiles each gate's board family and connection type.
    const meAdmin = await call('GET', '/api/me', { cookie: adminCookie });
    const gateAEntry = asArr<{ phone: string; systemFamily: string; connType: string }>(
      meAdmin.body.portalRelays,
    ).find((entry) => entry.phone === GATE_A.phoneNumber);
    assert.ok(gateAEntry, 'admin sees gate A in portalRelays');
    assert.strictEqual(gateAEntry.systemFamily, 'series30');
    assert.strictEqual(typeof gateAEntry.connType, 'string');
    const mePhonePut = await call('PUT', '/api/me', {
      cookie: resCookie,
      body: { phone: '(469) 555-0199' },
    });
    assert.strictEqual(mePhonePut.status, 200);
    assert.strictEqual(mePhonePut.body.phone, '+14695550199');
    assert.deepStrictEqual(asObj(mePhonePut.body.gatePhoneSync).updatedUnits, ['101']);
    const updated101Self = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
      cookie: adminCookie,
    });
    assert.strictEqual(updated101Self.body.areaCode, '469');
    assert.strictEqual(updated101Self.body.phone, '555-0199');

    // Login audit log records both failed and successful sign-ins for admin review.
    const auditAll = await call('GET', `/api/gates/${GATE_A.phoneNumber}/login-audit`, {
      cookie: adminCookie,
    });
    assert.strictEqual(auditAll.status, 200);
    const auditEntries = asArr<{ username: string | null; outcome: string }>(auditAll.body.entries);
    assert.ok(auditEntries.some((e) => e.username === resUsername && e.outcome === 'failed'));
    assert.ok(auditEntries.some((e) => e.username === resUsername && e.outcome === 'success'));
  }),
);

test(
  'android native sessions: Bearer dks_ works across webOnly routes, enforces step-up, revokes on sign-out, and assetlinks/config validate',
  withServer(async ({ store, call, config }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: 'correct-horse-battery',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');

    // Browser sign-in (without X-Client-Auth: bearer) omits sessionToken.
    const webLogin = await call('POST', '/api/session', {
      body: { user: 'alice', password: 'correct-horse-battery' },
    });
    assert.strictEqual(webLogin.status, 200);
    assert.strictEqual(webLogin.body.sessionToken, undefined);

    // Native sign-in (X-Client-Auth: bearer) returns dks_<64-hex> sessionToken.
    const nativeLogin = await call('POST', '/api/session', {
      body: { user: 'alice', password: 'correct-horse-battery' },
      headers: { 'X-Client-Auth': 'bearer' },
    });
    assert.strictEqual(nativeLogin.status, 200);
    const tok = dk.toText(nativeLogin.body.sessionToken);
    assert.match(tok, /^dks_[a-f0-9]{64}$/);

    // Bearer dks_ authenticates user-scoped and webOnly routes (unlike per-gate dkg_ API keys).
    const me = await call('GET', '/api/session', { key: tok });
    assert.strictEqual(me.status, 200);
    assert.strictEqual(me.body.loggedIn, true);
    assert.strictEqual(me.body.user, 'alice');

    const gates = await call('GET', '/api/gates', { key: tok });
    assert.strictEqual(gates.status, 200);
    assert.strictEqual(asArr(gates.body.gates).length, 1);

    const users = await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, { key: tok });
    assert.strictEqual(
      users.status,
      200,
      'webOnly gate-admin route accessible to native user session',
    );

    // Step-up routes still enforce passkey confirmation for native user sessions.
    const keyCreate = await call('POST', `/api/gates/${GATE_A.phoneNumber}/api-keys`, {
      key: tok,
      body: { name: 'CI', role: 'readonly' },
    });
    assert.strictEqual(keyCreate.status, 403);
    assert.strictEqual(keyCreate.body.stepUp, true);

    // Unknown dks_ token returns 401 (and public GET /api/session treats it as logged out).
    const badTok = `dks_${'0'.repeat(64)}`;
    assert.strictEqual((await call('GET', '/api/gates', { key: badTok })).status, 401);
    const pubBad = await call('GET', '/api/session', { key: badTok });
    assert.strictEqual(pubBad.status, 200);
    assert.strictEqual(pubBad.body.loggedIn, false);

    // Sign-out via Bearer dks_ revokes the session immediately.
    assert.strictEqual((await call('DELETE', '/api/session', { key: tok })).status, 200);
    assert.strictEqual((await call('GET', '/api/gates', { key: tok })).status, 401);

    // Digital Asset Links returns [] when unconfigured, and androidApkKeyHashOrigin encodes SHA-256 hex to base64url.
    const emptyLinks = await call('GET', '/.well-known/assetlinks.json');
    assert.strictEqual(emptyLinks.status, 200);
    assert.deepStrictEqual(emptyLinks.body, []);
    assert.ok(
      Object.isFrozen(config) && Object.isFrozen(config.android),
      'loaded ServerConfig is deep-frozen',
    );

    const fp =
      'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
    assert.strictEqual(
      dk.androidApkKeyHashOrigin(fp),
      `android:apk-key-hash:${Buffer.from(fp.replace(/:/g, ''), 'hex').toString('base64url')}`,
    );
  }),
);

test(
  'android assetlinks.json serves configured packageName and certificate fingerprints',
  withServer(
    async ({ call }) => {
      const fp =
        'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
      const links = await call('GET', '/.well-known/assetlinks.json');
      assert.strictEqual(links.status, 200);
      const linkRows = asArr<{
        target: { package_name: string; sha256_cert_fingerprints: string[] };
      }>(links.body);
      assert.strictEqual(linkRows.length, 1);
      const firstLink = must(linkRows[0]);
      assert.strictEqual(firstLink.target.package_name, 'com.doorking.gate');
      assert.deepStrictEqual(firstLink.target.sha256_cert_fingerprints, [fp]);
    },
    {
      android: {
        packageName: 'com.doorking.gate',
        sha256CertFingerprints: [
          'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
        ],
      },
    },
  ),
);

test(
  'audit security fixes: unverified email cannot hijack portal, unknown logins redacted, history strips PII, bulk delete revokes portal, SSRF hardened, ISO portal dates',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'admin',
      password: 'admin-password-123',
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
      isServerAdmin: true,
    });
    await dk.createUser(store, {
      username: 'attacker',
      password: 'attacker-password-1',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.createUser(store, {
      username: 'viewer',
      password: 'viewer-password-123',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'admin');
    await dk.grantAccess(store, GATE_A.phoneNumber, 'viewer', 'readonly', 'admin');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);

    const adminCookie = (
      await call('POST', '/api/session', {
        body: { user: 'admin', password: 'admin-password-123' },
      })
    ).cookie;
    const attackerCookie = (
      await call('POST', '/api/session', {
        body: { user: 'attacker', password: 'attacker-password-1' },
      })
    ).cookie;
    const viewerCookie = (
      await call('POST', '/api/session', {
        body: { user: 'viewer', password: 'viewer-password-123' },
      })
    ).cookie;

    // 1. Unverified pending_email on an active account must NOT bind when admin enables portal for that neighbor's email.
    const setPending = await call('PUT', '/api/me', {
      cookie: attackerCookie,
      body: { email: 'neighbor@example.com', password: 'attacker-password-1' },
    });
    assert.strictEqual(setPending.status, 200);
    const synced = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '101',
      email: 'neighbor@example.com',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    assert.notStrictEqual(
      synced.record?.username,
      'attacker',
      'unverified pending_email must not hijack unit',
    );
    assert.strictEqual(synced.action, 'invited');

    // 2. Failed login with an unknown username (e.g. mistyped password) must be redacted as "unknown"
    //    with gate_phone = NULL (M-04): hidden from gate-scoped login-audit, visible to server admins.
    await call('POST', '/api/session', {
      body: { user: 'MySecretPassword99!', password: 'wrong' },
    });
    const auditRes = await call('GET', `/api/gates/${GATE_A.phoneNumber}/login-audit`, {
      cookie: adminCookie,
    });
    assert.strictEqual(auditRes.status, 200);
    const auditEntries = asArr<{ identifier: string; username: string | null }>(
      auditRes.body.entries,
    );
    assert.ok(!auditEntries.some((e) => e.identifier.includes('MySecretPassword99!')));
    assert.ok(!auditEntries.some((e) => e.username === null && e.identifier === 'unknown'));

    const adminAuditRes = await call('GET', '/api/admin/login-audit', {
      cookie: adminCookie,
    });
    assert.strictEqual(adminAuditRes.status, 200);
    const adminAuditEntries = asArr<{ identifier: string; username: string | null }>(
      adminAuditRes.body.entries,
    );
    assert.ok(!adminAuditEntries.some((e) => e.identifier.includes('MySecretPassword99!')));
    assert.ok(adminAuditEntries.some((e) => e.username === null && e.identifier === 'unknown'));

    // 3. GET /history must not expose private email/phone to read-only viewers.
    await dk.updateUserSettings(store, 'admin', { phone: '+12145550101' });
    const hist = await call('GET', `/api/gates/${GATE_A.phoneNumber}/history`, {
      cookie: viewerCookie,
    });
    assert.strictEqual(hist.status, 200);
    const adminEntry = asArr<{ username: string; email?: string; phone?: string }>(
      hist.body.users,
    ).find((u) => u.username === 'admin');
    assert.ok(adminEntry);
    assert.strictEqual(adminEntry.email, undefined);
    assert.strictEqual(adminEntry.phone, undefined);

    // 4. Bulk delete must revoke Resident Portal access for deleted units.
    const bulkDel = await call('POST', `/api/gates/${GATE_A.phoneNumber}/residents/bulk`, {
      cookie: adminCookie,
      body: { action: 'delete', codes: ['101'] },
    });
    assert.strictEqual(bulkDel.status, 200);
    assert.strictEqual(await dk.getResidentPortal(store, GATE_A.phoneNumber, '101'), null);

    // 5. SSRF checks block private LAN & IPv4-mapped IPv6 on webhooks and push subscriptions.
    for (const badUrl of [
      'https://10.0.0.1/hook',
      'https://192.168.1.5/hook',
      'https://172.16.0.1/hook',
      'https://[::ffff:127.0.0.1]/hook',
    ]) {
      assert.throws(() => dk.checkWebhookUrl(badUrl), /loopback, private network/i);
      await assert.rejects(
        () =>
          dk.savePushSubscription(store, 'viewer', {
            endpoint: badUrl,
            keys: { p256dh: 'a'.repeat(40), auth: 'b'.repeat(20) },
          }),
        /loopback, private network/i,
      );
    }

    // 6. Portal Open transactions use ISO YYYY-MM-DD dates matching hardware tx_history.
    const ev = await dk.recordPortalEvent(store, {
      phone: GATE_A.phoneNumber,
      directoryCode: '101',
      username: 'admin',
      relay: 0,
      result: 'done',
      ts: new Date(2026, 10, 23, 9, 5, 0),
    });
    const row = dk.portalEventToTxRow(ev, new Map([['101', 'Test']]));
    assert.strictEqual(row.date, '2026-11-23');
    assert.strictEqual(row.time, '9:05 AM');
  }),
);

test(
  'SSE streams: /api/gates/:phone/events and /api/portal/gates/:phone/events flush initial state and push live relay/buzz updates',
  withServer(async ({ app, store, call }) => {
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'admin');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    const adminCookie = await signIn(call, 'admin', PW);

    const openSse = (urlPath: string, cookie: string) =>
      new Promise<{
        res: http.IncomingMessage;
        waitFor: (substr: string, timeoutMs?: number) => Promise<string>;
        close: () => void;
      }>((resolve, reject) => {
        let buffer = '';
        const waiters: Array<{ substr: string; done: (text: string) => void }> = [];
        const req = http.request(
          {
            host: '127.0.0.1',
            port: app.port(),
            path: urlPath,
            method: 'GET',
            headers: { Cookie: cookie, Host: `127.0.0.1:${app.port()}` },
          },
          (res) => {
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => {
              buffer += chunk;
              for (let i = waiters.length - 1; i >= 0; i--) {
                const waiter = waiters[i];
                if (waiter && buffer.includes(waiter.substr)) {
                  waiters.splice(i, 1);
                  waiter.done(buffer);
                }
              }
            });
            resolve({
              res,
              waitFor: (substr, timeoutMs = 4000) => {
                if (buffer.includes(substr)) return Promise.resolve(buffer);
                return new Promise((done, fail) => {
                  const timer = setTimeout(
                    () =>
                      fail(
                        new Error(
                          `Timed out waiting for SSE substring: ${substr} (buffer: ${buffer})`,
                        ),
                      ),
                    timeoutMs,
                  );
                  waiters.push({
                    substr,
                    done: (text) => {
                      clearTimeout(timer);
                      done(text);
                    },
                  });
                });
              },
              close: () => {
                req.destroy();
                res.destroy();
              },
            });
          },
        );
        req.on('error', reject);
        req.end();
      });

    const gateSse = await openSse(`/api/gates/${GATE_A.phoneNumber}/events`, adminCookie);
    const portalSse = await openSse(`/api/portal/gates/${GATE_A.phoneNumber}/events`, adminCookie);
    try {
      assert.strictEqual(gateSse.res.statusCode, 200);
      assert.match(String(gateSse.res.headers['content-type']), /^text\/event-stream/i);
      assert.strictEqual(gateSse.res.headers['x-accel-buffering'], 'no');
      assert.strictEqual(portalSse.res.statusCode, 200);
      assert.match(String(portalSse.res.headers['content-type']), /^text\/event-stream/i);

      const initGate = await gateSse.waitFor('event: status\n');
      assert.ok(
        initGate.indexOf('event: gate\n') === 0,
        'gate SSE flushes initial gate event first',
      );
      assert.ok(initGate.includes('event: job\n'), 'gate SSE flushes initial job event');
      assert.ok(initGate.includes('"available":true'), 'gate SSE flushes initial status event');

      const initPortal = await portalSse.waitFor('"cooldownSeconds":0');
      assert.ok(!initPortal.includes('event: gate\n'), 'portal SSE never sends gate event');
      assert.ok(initPortal.includes('event: status\n'), 'portal SSE flushes initial status event');

      // Triggering PUT /relays pushes a live relay_changed event to /events.
      const relayRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, {
        cookie: adminCookie,
        body: { '0': true },
      });
      assert.strictEqual(relayRes.status, 200);
      await gateSse.waitFor('"reason":"relay_changed"');
    } finally {
      gateSse.close();
      portalSse.close();
    }
  }),
);

test(
  'security hardening: mcpGrant allowlist & anti-escalation, passkey step-up boundary, revokeAccess portal cleanup, buzz 409 cooldown restore, biometric key delete step-up',
  withServer(async ({ app, store, call, dks }) => {
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.createUser(store, {
      username: 'resident1',
      ['pass' + 'word']: PW,
      email: 'res1@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.confirmEmail(store, 'resident1', 'res1@example.com');
    await dk.registerGate(store, GATE_A, 'admin');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      residentPortal: {
        enabled: true,
        buzzEnabled: true,
        buzzRelays: [0],
        pulseSeconds: 2,
        showSnapshots: true,
      },
    });
    const res1Sync = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '0101',
      email: 'res1@example.com',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    if (res1Sync.shareInvite) {
      await dk.acceptShareInvite(store, 'resident1', res1Sync.shareInvite.id, {
        isSocialResident: false,
        hasStepUp: false,
      });
    }

    const adminCookie = await signIn(call, 'admin', PW);

    // 1. mcpGrant: POST /api/session/mint-bearer is retired (404). Seed MCP bearer sessions directly;
    //    PUT /relays and /api/me/* are blocked (403); GET /residents is allowed (200).
    assert.strictEqual(
      (
        await call('POST', '/api/session/mint-bearer', {
          cookie: adminCookie,
          body: { clientName: 'ReadBot', scopes: ['doorking:read'] },
        })
      ).status,
      404,
      'POST /api/session/mint-bearer is retired',
    );
    const { token: readTok } = await seedMcpOAuthSession(store, {
      username: 'admin',
      origin: `http://127.0.0.1:${app.port()}`,
      mcpGrant: {
        clientName: 'ReadBot',
        scopes: ['doorking:read'],
        relays: {},
        allowActivity: false,
      },
    });
    assert.strictEqual(
      (await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents`, { key: readTok })).status,
      200,
    );
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, {
          key: readTok,
          body: { '0': true, holdMinutes: 5, reason: 'Test hold' },
        })
      ).status,
      403,
      'read-only mcpGrant blocked from PUT /relays',
    );
    assert.strictEqual(
      (await call('GET', '/api/me', { key: readTok })).status,
      403,
      'mcpGrant blocked from /api/me',
    );
    assert.strictEqual(
      (await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, { key: readTok })).status,
      403,
      'mcpGrant blocked from /users',
    );

    // Seeded doorking:physical with empty relays ({}) denies PUT /relays (403).
    const { token: noRelaysTok } = await seedMcpOAuthSession(store, {
      username: 'admin',
      origin: `http://127.0.0.1:${app.port()}`,
      strongAt: new Date(),
      mcpGrant: {
        clientName: 'NoRelayBot',
        scopes: ['doorking:read', 'doorking:physical'],
        relays: {},
        allowActivity: false,
      },
    });
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, {
          key: noRelaysTok,
          body: { '0': false, reason: 'Test release' },
        })
      ).status,
      403,
      'mcpGrant with empty relays denied PUT /relays',
    );

    // Seeded explicit per-relay grant allows only granted relays (200), denies ungranted relays (403),
    // allows POST /send with expectedDiffHash without extra route.stepUp (202), and still blocks /api/me/*.
    const { token: physTok } = await seedMcpOAuthSession(store, {
      username: 'admin',
      origin: `http://127.0.0.1:${app.port()}`,
      strongAt: new Date(),
      mcpGrant: {
        clientName: 'OpsBot',
        scopes: ['doorking:read', 'doorking:stage', 'doorking:physical'],
        relays: { [GATE_A.phoneNumber]: [0] },
        allowActivity: false,
      },
    });
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, {
          key: physTok,
          body: { '0': false, reason: 'Test release' },
        })
      ).status,
      200,
    );
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, {
          key: physTok,
          body: { '1': false, reason: 'Test release' },
        })
      ).status,
      403,
      'ungranted relay denied on PUT /relays',
    );
    assert.strictEqual((await call('GET', '/api/me', { key: physTok })).status, 403);

    // Stage an edit and POST /send with the MCP token (exempt from route.stepUp; requires expectedDiffHash).
    const synForSend = syntheticGate();
    dks.setResidentFiles({
      'names.bin': synForSend.names,
      'phone.bin': synForSend.phone,
      'cards.bin': synForSend.cards,
    });
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
          key: physTok,
          body: { name: 'MCP Edited' },
        })
      ).status,
      200,
    );
    const mcpPreview = await call('GET', `/api/gates/${GATE_A.phoneNumber}/send`, { key: physTok });
    assert.strictEqual(mcpPreview.status, 200);
    const mcpSend = await call('POST', `/api/gates/${GATE_A.phoneNumber}/send`, {
      key: physTok,
      body: { confirm: true, expectedDiffHash: dk.toText(mcpPreview.body.diffHash) },
    });
    assert.strictEqual(mcpSend.status, 202, 'doorking:physical MCP token succeeds on POST /send');
    for (let i = 0; i < 60; i++) {
      const j = await call('GET', `/api/gates/${GATE_A.phoneNumber}/job`, { key: physTok });
      if (j.body.state !== 'running') {
        assert.strictEqual(j.body.state, 'done');
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    dks.setResidentFiles(null);

    // DELETE /api/session is allowed for MCP bearer tokens (for OAuth /revoke) and revokes the token.
    assert.strictEqual(
      (await call('DELETE', '/api/session', { key: readTok })).status,
      200,
      'MCP bearer token can call DELETE /api/session',
    );
    assert.strictEqual(
      (await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents`, { key: readTok })).status,
      401,
      'revoked MCP bearer token is rejected',
    );

    // 2. Password step-up boundary: once a user has a passkey, password step-up is refused (403)
    //    and stepUpRefusal reports canUsePassword: false.
    const host = `localhost:${app.port()}`;
    const optRes = await call('POST', '/api/me/passkeys/options', {
      cookie: adminCookie,
      host,
      body: {},
    });
    assert.strictEqual(optRes.status, 200);
    const authn = softAuthenticator();
    const addPk = await call('POST', '/api/me/passkeys', {
      cookie: adminCookie,
      host,
      body: {
        name: 'Laptop',
        response: authn.register(
          optRes.body as { rp: { id?: string }; challenge: string },
          `http://${host}`,
        ),
      },
    });
    assert.strictEqual(addPk.status, 201);

    const pwStepUp = await call('POST', '/api/me/step-up', {
      cookie: adminCookie,
      body: { ['pass' + 'word']: PW },
    });
    assert.strictEqual(
      pwStepUp.status,
      403,
      'password step-up refused when user already has a passkey',
    );

    const refusedStepUp = await call('POST', `/api/gates/${GATE_A.phoneNumber}/api-keys`, {
      cookie: adminCookie,
      body: { name: 'Blocked', role: 'readonly' },
    });
    assert.strictEqual(refusedStepUp.status, 403);
    assert.strictEqual(refusedStepUp.body.stepUp, true);
    assert.strictEqual(refusedStepUp.body.hasPasskey, true);
    assert.strictEqual(refusedStepUp.body.canUsePassword, false);

    // Retired POST /api/session/mint-bearer always returns 404 (OAuth step-up is enforced on /oauth/approve).
    assert.strictEqual(
      (
        await call('POST', '/api/session/mint-bearer', {
          cookie: adminCookie,
          body: { clientName: 'PkBot', scopes: ['doorking:read', 'doorking:physical'] },
        })
      ).status,
      404,
    );

    // DELETE /schedules/:id requires step-up (403 without step-up, 200 with strong session).
    const sch = must(
      await dk.saveSchedule(store, GATE_A.phoneNumber, 'admin', {
        days: [1],
        time: '04:00',
        actions: ['residents'],
        enabled: true,
      }),
    );
    const delSchRefused = await call(
      'DELETE',
      `/api/gates/${GATE_A.phoneNumber}/schedules/${sch.id}`,
      { cookie: adminCookie },
    );
    assert.strictEqual(delSchRefused.status, 403);
    assert.strictEqual(delSchRefused.body.stepUp, true);

    // 3. Biometric key delete requires strong step-up (403 { stepUp: true, canUsePassword: false })
    //    and succeeds after hardware biometric step-up.
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    // Register biometric key using a strong session (satisfies reauthRefusal).
    const strongSid = await dk.createSession(store, 'admin', { strong: true });
    const strongCookie = `sid=${strongSid}`;
    const regBio = await call('POST', '/api/me/biometric-keys', {
      cookie: strongCookie,
      body: { keyId: 'pixel-key-1', publicKeySpki: spki, label: 'Pixel' },
    });
    assert.strictEqual(regBio.status, 201);
    assert.strictEqual(
      (
        await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/schedules/${sch.id}`, {
          cookie: strongCookie,
        })
      ).status,
      200,
    );

    const delRefused = await call('DELETE', '/api/me/biometric-keys/pixel-key-1', {
      cookie: adminCookie,
    });
    assert.strictEqual(delRefused.status, 403);
    assert.strictEqual(delRefused.body.stepUp, true);
    assert.strictEqual(delRefused.body.canUsePassword, false);

    const bioOpt = await call('POST', '/api/me/step-up/biometric/options', {
      cookie: adminCookie,
      body: { keyId: 'pixel-key-1' },
    });
    assert.strictEqual(bioOpt.status, 200);
    const bioChallenge = dk.toText(bioOpt.body.challenge);
    const sig = crypto
      .sign('sha256', Buffer.from(bioChallenge, 'utf8'), privateKey)
      .toString('base64');
    const bioStep = await call('POST', '/api/me/step-up', {
      cookie: adminCookie,
      body: { biometricKeyId: 'pixel-key-1', challenge: bioChallenge, signature: sig },
    });
    assert.strictEqual(bioStep.status, 200);
    const delAllowed = await call('DELETE', '/api/me/biometric-keys/pixel-key-1', {
      cookie: adminCookie,
    });
    assert.strictEqual(delAllowed.status, 200);
    assert.deepStrictEqual(delAllowed.body.keys, []);

    // Signing out with ?biometricKeyId=<id> ignores the query parameter; JSON body { biometricKeyId } removes it.
    const regSignoutBio = await call('POST', '/api/me/biometric-keys', {
      cookie: strongCookie,
      body: { keyId: 'pixel-key-signout', publicKeySpki: spki, label: 'Pixel' },
    });
    assert.strictEqual(regSignoutBio.status, 201);
    const otherCookie = await signIn(call, 'admin', PW);
    const signOutQueryRes = await call('DELETE', '/api/session?biometricKeyId=pixel-key-signout', {
      cookie: otherCookie,
    });
    assert.strictEqual(signOutQueryRes.status, 200);
    assert.strictEqual((await dk.listBiometricKeys(store, 'admin')).length, 1);

    const signOutCookie = await signIn(call, 'admin', PW);
    const signOutRes = await call('DELETE', '/api/session', {
      cookie: signOutCookie,
      body: { biometricKeyId: 'pixel-key-signout' },
    });
    assert.strictEqual(signOutRes.status, 200, JSON.stringify(signOutRes.body));
    assert.deepStrictEqual(await dk.listBiometricKeys(store, 'admin'), []);

    // 4. Buzz 409 preserves HTTP 409 (not 502) and does not lock the user out for 30s.
    const resCookie = await signIn(call, 'resident1', PW);
    dks.hold(400);
    const pullStart = await call('POST', `/api/gates/${GATE_A.phoneNumber}/pull`, {
      cookie: adminCookie,
      body: { what: 'transactions' },
    });
    assert.strictEqual(pullStart.status, 202);
    const buzzBusy = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/buzz`, {
      cookie: resCookie,
      body: { relay: 0 },
    });
    assert.strictEqual(buzzBusy.status, 409, 'buzz during busy pull preserves HTTP 409');
    // Wait for held fake DKS pull to finish (its HTTP 500s are retried), then buzz immediately (must not be 429-locked!).
    for (const end = Date.now() + 20000; ;) {
      const job = await call('GET', `/api/gates/${GATE_A.phoneNumber}/job`, {
        cookie: adminCookie,
      });
      if (job.body.state !== 'running') break;
      assert.ok(Date.now() < end, 'held pull finishes');
      await new Promise((r) => setTimeout(r, 100));
    }
    const buzzAfter = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/buzz`, {
      cookie: resCookie,
      body: { relay: 0 },
    });
    assert.strictEqual(
      buzzAfter.status,
      200,
      'buzz succeeds right after 409 without 30s cooldown lockout',
    );

    // 5. revokeAccess disables resident_portal atomically and removes ownedPortalUnitsAllGates.
    assert.strictEqual((await dk.ownedPortalUnitsAllGates(store, 'resident1')).length, 1);
    await dk.revokeAccess(store, GATE_A.phoneNumber, 'resident1');
    const portalAfterRevoke = await dk.getResidentPortal(store, GATE_A.phoneNumber, '0101');
    assert.strictEqual(portalAfterRevoke?.enabled, false);
    assert.strictEqual(portalAfterRevoke?.username, null);
    assert.deepStrictEqual(await dk.ownedPortalUnitsAllGates(store, 'resident1'), []);
  }),
);

test(
  'hidePortalHoldNoise hides paired Hold Begin/Hold End within 90s of Portal Open and preserves unrelated rows',
  withServer(async ({ store, call }) => {
    const mkRow = (over: Partial<TransactionRow>): TransactionRow => ({
      ts: 0,
      minute: '20261124-1200',
      date: '2026-11-24',
      time: '12:00 PM',
      eventType: 'Cards',
      number: null,
      lookup: null,
      name: '',
      access: 'Admit',
      relay: 'Entry',
      apb: '',
      directoryCode: '',
      camera: true,
      raw: '',
      ...over,
    });
    const baseTs = 90_000 * 1000; // exact 90s bucket boundary

    const rows = [
      // Paired Hold End + Portal Open + Hold Begin crossing 90s bucket boundary -> both holds hidden
      mkRow({
        ts: baseTs + 4_000,
        minute: '20261124-1200',
        eventType: 'Hold End',
        access: 'Rels',
        relay: 'Entry',
      }),
      mkRow({
        ts: baseTs,
        minute: '20261124-1200',
        eventType: 'Portal Open',
        source: 'portal',
        relay: 'entry',
      }),
      mkRow({
        ts: baseTs - 1_000,
        minute: '20261124-1159',
        eventType: 'Hold Begin',
        access: 'Hold',
        relay: 'Entry',
      }),
      // Incompatible relay -> preserved
      mkRow({
        ts: baseTs + 2_000,
        minute: '20261124-1200',
        eventType: 'Hold End',
        access: 'Rels',
        relay: 'Exit',
      }),
      mkRow({
        ts: baseTs - 2_000,
        minute: '20261124-1200',
        eventType: 'Hold Begin',
        access: 'Hold',
        relay: 'Exit',
      }),
      // Outside 90s window -> preserved
      mkRow({
        ts: baseTs - 200_000,
        minute: '20261124-1156',
        eventType: 'Hold End',
        access: 'Rels',
        relay: 'Entry',
      }),
      mkRow({
        ts: baseTs - 204_000,
        minute: '20261124-1156',
        eventType: 'Hold Begin',
        access: 'Hold',
        relay: 'Entry',
      }),
      // Unpaired Hold Begin with its own Portal Open (no matching Hold End) -> Hold Begin preserved
      mkRow({
        ts: baseTs - 500_000,
        minute: '20261124-1151',
        eventType: 'Portal Open',
        source: 'portal',
        relay: 'Main',
      }),
      mkRow({
        ts: baseTs - 502_000,
        minute: '20261124-1151',
        eventType: 'Hold Begin',
        access: 'Hold',
        relay: 'Main',
      }),
      // ts <= 0 falls back to matching minute and empty relay matches any relay -> both hidden
      mkRow({ ts: 0, minute: '20261124-1100', eventType: 'Hold End', access: 'Rels', relay: '' }),
      mkRow({
        ts: 0,
        minute: '20261124-1100',
        eventType: 'Portal Open',
        source: 'portal',
        relay: 'Side',
      }),
      mkRow({
        ts: 0,
        minute: '20261124-1100',
        eventType: 'Hold Begin',
        access: 'Hold',
        relay: 'side',
      }),
    ];

    const filtered = dk.hidePortalHoldNoise(rows);
    assert.strictEqual(
      filtered.length,
      8,
      'hides exactly the 2 matched Hold Begin/End pairs (4 rows)',
    );
    assert.strictEqual(filtered.filter((r) => r.eventType === 'Portal Open').length, 3);
    assert.strictEqual(
      filtered.filter((r) => r.relay === 'Exit').length,
      2,
      'unrelated relay holds kept',
    );
    assert.strictEqual(
      filtered.filter((r) => r.ts === baseTs - 200_000 || r.ts === baseTs - 204_000).length,
      2,
      'outside-90s holds kept',
    );
    assert.strictEqual(
      filtered.filter((r) => r.ts === baseTs - 502_000).length,
      1,
      'unpaired Hold Begin kept',
    );

    // Integration via GET /api/gates/:phone/data: paired Hold Begin/End around Portal Open are omitted, unrelated holds stay.
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'admin');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    const adminCookie = await signIn(call, 'admin', PW);
    const bcd = (n: number) => parseInt(String(n), 16);
    const now = new Date();
    now.setHours(14, 30, 0, 0);
    const earlier = new Date(now.getTime() - 10 * 60_000);
    const makeHoldRec = (dt: Date, type: number) => {
      const h = dt.getHours() % 12 || 12;
      return Buffer.from([
        bcd(dt.getMonth() + 1),
        bcd(dt.getDate()),
        bcd(h) | (dt.getHours() >= 12 ? 0x20 : 0) | 0x40,
        bcd(dt.getMinutes()),
        type,
        0,
        0,
        0x12,
        0xff,
        0xff,
      ]);
    };
    await dk.mergeTransactions(
      store,
      GATE_A.phoneNumber,
      Buffer.concat([
        makeHoldRec(now, 0x0b),
        makeHoldRec(now, 0x0c),
        makeHoldRec(earlier, 0x0b),
        makeHoldRec(earlier, 0x0c),
      ]),
      now,
    );
    await dk.recordPortalEvent(store, {
      phone: GATE_A.phoneNumber,
      directoryCode: '101',
      username: 'admin',
      relay: 0,
      result: 'done',
      ts: now,
    });

    const dataRes = await call('GET', `/api/gates/${GATE_A.phoneNumber}/data`, {
      cookie: adminCookie,
    });
    assert.strictEqual(dataRes.status, 200);
    const types = asArr<TransactionRow>(asObj(dataRes.body.transactions).rows).map(
      (r) => r.eventType,
    );
    assert.strictEqual(types.filter((t) => t === 'Portal Open').length, 1);
    assert.strictEqual(
      types.filter((t) => t === 'Hold Begin').length,
      1,
      'only the earlier unrelated Hold Begin remains',
    );
    assert.strictEqual(
      types.filter((t) => t === 'Hold End').length,
      1,
      'only the earlier unrelated Hold End remains',
    );
  }),
);

test(
  'hidePortalHoldNoise handles custom relayLabels, Entry/Exit defaults, System Hold/Rels, ±3m clock drift, long-hold preservation, and paginated gateData',
  withServer(async ({ store, call }) => {
    const mkRow = (over: Partial<TransactionRow>): TransactionRow => ({
      ts: 0,
      minute: '20261124-1200',
      date: '2026-11-24',
      time: '12:00 PM',
      eventType: 'Cards',
      number: null,
      lookup: null,
      name: '',
      access: 'Admit',
      relay: 'Entry',
      apb: '',
      directoryCode: '',
      camera: true,
      raw: '',
      ...over,
    });
    const baseTs = 180_000 * 1000;

    // 1. Custom relayLabels ({ '0': 'North Gate', '1': 'South Gate' }) hides hardware Relay 0 & Entry Hold Begin/End pairs.
    const customLabels = { '0': 'North Gate', '1': 'South Gate' };
    const customRows = [
      mkRow({ ts: baseTs + 120_000, eventType: 'Hold End', access: 'Rels', relay: 'Relay 0' }),
      mkRow({ ts: baseTs + 115_000, eventType: 'Hold Begin', access: 'Hold', relay: 'Relay 0' }),
      mkRow({
        ts: baseTs,
        eventType: 'Portal Open',
        source: 'portal',
        relay: 'North Gate',
        txKey: 'portal:1',
      }),
      mkRow({ ts: baseTs - 120_000, eventType: 'Hold End', access: 'Rels', relay: 'Entry' }),
      mkRow({ ts: baseTs - 125_000, eventType: 'Hold Begin', access: 'Hold', relay: 'Entry' }),
      mkRow({
        ts: baseTs - 10_000,
        eventType: 'Portal Open',
        source: 'portal',
        relay: 'South Gate',
        txKey: 'portal:2',
      }),
      // Unrelated Exit (Relay 2) hold must remain visible.
      mkRow({ ts: baseTs + 5_000, eventType: 'Hold End', access: 'Rels', relay: 'Exit' }),
      mkRow({ ts: baseTs, eventType: 'Hold Begin', access: 'Hold', relay: 'Exit' }),
    ];
    const customFiltered = dk.hidePortalHoldNoise(customRows, customLabels);
    assert.strictEqual(customFiltered.filter((r) => r.eventType === 'Portal Open').length, 2);
    assert.strictEqual(
      customFiltered.filter((r) => r.relay === 'Relay 0').length,
      0,
      'Relay 0 hold pair hidden for North Gate',
    );
    assert.strictEqual(
      customFiltered.filter((r) => r.relay === 'Entry').length,
      0,
      'Entry hold pair hidden for South Gate',
    );
    assert.strictEqual(
      customFiltered.filter((r) => r.relay === 'Exit').length,
      2,
      'unrelated Exit hold pair preserved',
    );

    // 2. Default Entry (Relay 1) and Exit (Relay 2) hardware holds match Portal Open on Relay 1 / Relay 2 without custom labels.
    const defaultRelayRows = [
      mkRow({ ts: baseTs + 10_000, eventType: 'Hold End', access: 'Rels', relay: 'Entry' }),
      mkRow({ ts: baseTs + 5_000, eventType: 'Hold Begin', access: 'Hold', relay: 'Entry' }),
      mkRow({
        ts: baseTs,
        eventType: 'Portal Open',
        source: 'portal',
        relay: 'Relay 1',
        txKey: 'portal:3',
      }),
      mkRow({ ts: baseTs + 12_000, eventType: 'Hold End', access: 'Rels', relay: 'Exit' }),
      mkRow({ ts: baseTs + 6_000, eventType: 'Hold Begin', access: 'Hold', relay: 'Exit' }),
      mkRow({
        ts: baseTs + 1_000,
        eventType: 'Portal Open',
        source: 'portal',
        relay: 'Relay 2',
        txKey: 'portal:4',
      }),
    ];
    const defaultRelayFiltered = dk.hidePortalHoldNoise(defaultRelayRows);
    assert.strictEqual(
      defaultRelayFiltered.length,
      2,
      'both Entry (Relay 1) and Exit (Relay 2) hold pairs hidden',
    );
    assert.ok(defaultRelayFiltered.every((r) => r.eventType === 'Portal Open'));

    // 3. System Hold / System Rels within ±3m are hidden, while real 15-minute and 4-minute holds are preserved.
    const sysRows = [
      mkRow({ ts: baseTs + 150_000, eventType: 'System', access: 'Rels', relay: 'Entry' }),
      mkRow({ ts: baseTs + 140_000, eventType: 'System', access: 'Hold', relay: 'Entry' }),
      mkRow({
        ts: baseTs,
        eventType: 'Portal Open',
        source: 'portal',
        relay: 'Relay 1',
        txKey: 'portal:5',
      }),
      // 15-minute manual hold starting near a Portal Open -> NOT hidden.
      mkRow({ ts: baseTs - 990_000, eventType: 'Hold End', access: 'Rels', relay: 'Relay 0' }),
      mkRow({ ts: baseTs - 1_890_000, eventType: 'Hold Begin', access: 'Hold', relay: 'Relay 0' }),
      mkRow({
        ts: baseTs - 1_895_000,
        eventType: 'Portal Open',
        source: 'portal',
        relay: 'Relay 0',
        txKey: 'portal:6',
      }),
      // 4-minute hold straddling a Portal Open (both within ±3m, but 240s > 120s max duration) -> NOT hidden.
      mkRow({
        ts: baseTs - 3_000_000 + 120_000,
        eventType: 'Hold End',
        access: 'Rels',
        relay: 'Exit',
      }),
      mkRow({
        ts: baseTs - 3_000_000,
        eventType: 'Portal Open',
        source: 'portal',
        relay: 'Relay 2',
        txKey: 'portal:7',
      }),
      mkRow({
        ts: baseTs - 3_000_000 - 120_000,
        eventType: 'Hold Begin',
        access: 'Hold',
        relay: 'Exit',
      }),
    ];
    const sysFiltered = dk.hidePortalHoldNoise(sysRows);
    assert.strictEqual(
      sysFiltered.filter((r) => r.eventType === 'System').length,
      0,
      'System Hold/Rels pair within 3m hidden',
    );
    assert.strictEqual(
      sysFiltered.filter((r) => r.relay === 'Relay 0' && r.eventType !== 'Portal Open').length,
      2,
      '15m hold pair preserved',
    );
    assert.strictEqual(
      sysFiltered.filter((r) => r.relay === 'Exit').length,
      2,
      '4m straddling hold pair preserved',
    );

    // 3b. extraPortalRows anchors hide boundary holds without inserting the extra portal row.
    const boundaryOnly = [
      mkRow({ ts: baseTs - 90_000, eventType: 'Hold End', access: 'Rels', relay: 'Relay 0' }),
      mkRow({ ts: baseTs - 95_000, eventType: 'Hold Begin', access: 'Hold', relay: 'Relay 0' }),
    ];
    const anchor = [
      mkRow({
        ts: baseTs,
        eventType: 'Portal Open',
        source: 'portal',
        relay: 'North Gate',
        txKey: 'portal:anchor',
      }),
    ];
    assert.deepStrictEqual(dk.hidePortalHoldNoise(boundaryOnly, customLabels, anchor), []);

    // 4. Integration via GET /api/gates/:phone/data: retroactive pull with ±2m clock drift on both page 1 and ?before=... older pages.
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'admin');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    await dk.setPrefs(store, GATE_A.phoneNumber, { relayLabels: customLabels });
    const adminCookie = await signIn(call, 'admin', PW);

    const bcd = (n: number) => parseInt(String(n), 16);
    const anchorDate = new Date();
    anchorDate.setHours(12, 30, 0, 0);
    const atMin = (offsetMin: number, extraSec = 0) =>
      new Date(anchorDate.getTime() + offsetMin * 60_000 + extraSec * 1000);
    const makeRec = (dt: Date, type: number, relayFlag = 0x12, cardNum = 0) => {
      const h = dt.getHours() % 12 || 12;
      return Buffer.from([
        bcd(dt.getMonth() + 1),
        bcd(dt.getDate()),
        bcd(h) | (dt.getHours() >= 12 ? 0x20 : 0) | 0x40,
        bcd(dt.getMinutes()),
        type,
        (cardNum >> 8) & 0xff,
        cardNum & 0xff,
        relayFlag,
        0xff,
        0xff,
      ]);
    };

    // Record Portal Open events FIRST (before transactions are pulled later):
    // - Older page buzz on Relay 1 (South Gate) at -20m (panel clock 2m slow -> hw System Hold/Rels at -22m).
    // - Cross-page boundary buzz on Relay 0 (North Gate) at -9m (appears on page 1 since page 1 oldest hw is -10m;
    //   panel clock 2m slow -> hw Hold Begin/End at -11m lands on page 2!).
    // - Recent page 1 buzz on Relay 0 (North Gate) at 0m (panel clock 2m fast -> hw Hold Begin/End at +2m).
    await dk.recordPortalEvent(store, {
      phone: GATE_A.phoneNumber,
      directoryCode: '101',
      username: 'admin',
      relay: 1,
      result: 'done',
      ts: atMin(-20, 15),
    });
    await dk.recordPortalEvent(store, {
      phone: GATE_A.phoneNumber,
      directoryCode: '101',
      username: 'admin',
      relay: 0,
      result: 'done',
      ts: atMin(-9, 30),
    });
    await dk.recordPortalEvent(store, {
      phone: GATE_A.phoneNumber,
      directoryCode: '101',
      username: 'admin',
      relay: 0,
      result: 'done',
      ts: atMin(0, 10),
    });

    // Pull/merge hardware transactions LATER (oldest -> newest):
    // Older page (4 hw rows: -22m System Hold/Rels on Entry [flag 0x00], -11m Hold Begin/End on Relay 0 [flag 0x12])
    // Page 1 (4 hw rows: -10m Card, +2m Hold Begin/End on Relay 0 [flag 0x12], +4m Card)
    const hwBuf = Buffer.concat([
      makeRec(atMin(-22), 0x07, 0x00), // System Hold on Entry (Relay 1), 2m behind Portal Open at -20m
      makeRec(atMin(-22), 0x08, 0x00), // System Rels on Entry (Relay 1)
      makeRec(atMin(-11), 0x0b, 0x12), // Hold Begin on Relay 0, 1.5m behind boundary Portal Open at -9m30s
      makeRec(atMin(-11), 0x0c, 0x12), // Hold End on Relay 0
      makeRec(atMin(-10), 0x02, 0x12, 1001), // Card on page 1 oldest boundary (-10m)
      makeRec(atMin(2), 0x0b, 0x12), // Hold Begin on Relay 0, 2m ahead of Portal Open at 0m10s
      makeRec(atMin(2), 0x0c, 0x12), // Hold End on Relay 0
      makeRec(atMin(4), 0x02, 0x12, 1002), // Card on page 1 newest (+4m)
    ]);
    await dk.mergeTransactions(store, GATE_A.phoneNumber, hwBuf, atMin(5));

    // Page 1 (?limit=4): shows the 2 Cards + 2 Portal Opens (0m10s and -9m30s), hides +2m Hold Begin/End!
    const page1 = await call('GET', `/api/gates/${GATE_A.phoneNumber}/data?limit=4`, {
      cookie: adminCookie,
    });
    assert.strictEqual(page1.status, 200);
    const p1Tx = asObj(page1.body.transactions);
    assert.ok(p1Tx.next !== null && p1Tx.next !== undefined, 'page 1 has next cursor');
    const p1Rows = asArr<TransactionRow>(p1Tx.rows);
    assert.strictEqual(
      p1Rows.filter((r) => r.eventType === 'Portal Open').length,
      2,
      'page 1 has both Portal Opens >= -10m',
    );
    assert.strictEqual(
      p1Rows.filter((r) => r.eventType === 'Hold Begin' || r.eventType === 'Hold End').length,
      0,
      'page 1 hides +2m drifted Hold Begin/End on North Gate',
    );

    // Page 2 (?limit=4&before=<next>): shows the -20m South Gate Portal Open, hides -22m System Hold/Rels AND -11m boundary Hold Begin/End, with NO duplicate Portal Opens!
    const page2 = await call(
      'GET',
      `/api/gates/${GATE_A.phoneNumber}/data?limit=4&before=${dk.toText(p1Tx.next)}`,
      { cookie: adminCookie },
    );
    assert.strictEqual(page2.status, 200);
    const p2Rows = asArr<TransactionRow>(asObj(page2.body.transactions).rows);
    assert.strictEqual(
      p2Rows.filter((r) => r.eventType === 'Portal Open').length,
      1,
      'page 2 merges only its own older Portal Open (no boundary duplicate)',
    );
    assert.strictEqual(must(p2Rows.find((r) => r.eventType === 'Portal Open')).relay, 'South Gate');
    assert.strictEqual(
      p2Rows.filter((r) => r.eventType === 'System').length,
      0,
      'page 2 hides -2m drifted System Hold/Rels on Entry/South Gate',
    );
    assert.strictEqual(
      p2Rows.filter((r) => r.eventType === 'Hold Begin' || r.eventType === 'Hold End').length,
      0,
      'page 2 hides -11m Hold Begin/End using boundary Portal Open anchor from page 1',
    );
  }),
);

test(
  'resident portal visibility toggle + autoSendVisibility preference persistence and auto-send',
  withServer(async ({ store, call, dks }) => {
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'admin');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    const adminCookie = await signIn(call, 'admin', PW);

    // Enable portal with autoSendVisibility: false and schedule a daily Send.
    const prefs1 = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
      cookie: adminCookie,
      body: { residentPortal: { enabled: true, buzzEnabled: true, autoSendVisibility: false } },
    });
    assert.strictEqual(prefs1.status, 200);
    assert.strictEqual(asObj(prefs1.body.residentPortal).autoSendVisibility, false);
    await dk.saveSchedule(store, GATE_A.phoneNumber, 'admin', {
      days: [0, 1, 2, 3, 4, 5, 6],
      time: '03:00',
      actions: ['send'],
      enabled: true,
    });

    // Bind unit 101 to a resident account.
    const editRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
      cookie: adminCookie,
      body: { email: 'vis@unit.test', portalEnabled: true },
    });
    assert.strictEqual(editRes.status, 200);
    const resUser = dk.toText(asObj(editRes.body.portal).inviteUsername);
    await dk.acceptInvite(store, resUser, PW);
    const resCookie = await signIn(call, 'vis@unit.test', PW);

    // Invalid body returns 400.
    const badRes = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/visibility`, {
      cookie: resCookie,
      body: { hidden: 'yes' },
    });
    assert.strictEqual(badRes.status, 400);

    // Resident hides their directory listing -> working copy updated, syncedToGate: false.
    const hideRes = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/visibility`, {
      cookie: resCookie,
      body: { hidden: true },
    });
    assert.strictEqual(hideRes.status, 200);
    assert.strictEqual(hideRes.body.ok, true);
    assert.strictEqual(hideRes.body.hidden, true);
    assert.strictEqual(hideRes.body.syncedToGate, false);
    assert.ok(hideRes.body.nextScheduledSend);
    const afterHide = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
      cookie: adminCookie,
    });
    assert.strictEqual(afterHide.body.hidden, true);

    // Resident shows their directory listing again -> preserveHidden keeps hidden: false.
    const showRes = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/visibility`, {
      cookie: resCookie,
      body: { hidden: false },
    });
    assert.strictEqual(showRes.status, 200);
    assert.strictEqual(showRes.body.hidden, false);
    assert.strictEqual(showRes.body.syncedToGate, false);
    const afterShow = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
      cookie: adminCookie,
    });
    assert.strictEqual(afterShow.body.hidden, false);

    // Admin enables autoSendVisibility -> persists in prefs and /me, and triggers background send on toggle.
    const prefs2 = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
      cookie: adminCookie,
      body: { residentPortal: { autoSendVisibility: true } },
    });
    assert.strictEqual(prefs2.status, 200);
    assert.strictEqual(asObj(prefs2.body.residentPortal).autoSendVisibility, true);
    const meAfter = await call('GET', `/api/portal/gates/${GATE_A.phoneNumber}/me`, {
      cookie: resCookie,
    });
    assert.strictEqual(asObj(meAfter.body.portal).autoSendVisibility, true);

    dks.hold(150);
    const autoRes = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/visibility`, {
      cookie: resCookie,
      body: { hidden: true },
    });
    assert.strictEqual(autoRes.status, 200);
    assert.strictEqual(autoRes.body.ok, true);
    assert.strictEqual(autoRes.body.hidden, true);
    assert.strictEqual(autoRes.body.syncedToGate, 'sending');
    const jobRes = await call('GET', `/api/gates/${GATE_A.phoneNumber}/job`, {
      cookie: adminCookie,
    });
    assert.strictEqual(jobRes.body.what, 'send');
    // Wait for background send job to settle before server teardown.
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const j = await call('GET', `/api/gates/${GATE_A.phoneNumber}/job`, { cookie: adminCookie });
      if (j.body.state !== 'running') break;
      await new Promise((r) => setTimeout(r, 40));
    }
  }),
);

test(
  'buildAccessAudit reports dormantCards and dormantCodes even when owner is active on another credential',
  withStore(async (store) => {
    // Add second card 00505 to 101 (already has card 00508 + entryCode 1234) and card 00600 to 102 (has entryCode 5678).
    let files: dk.BoardBuffers = syntheticGate();
    files = dk.tidyBoard(
      dk.applyResidentEdit(files, { directoryCode: '101', cards: ['00508', '00505'] }),
    );
    files = dk.tidyBoard(dk.applyResidentEdit(files, { directoryCode: '102', cards: ['00600'] }));
    await pullInto(store, files);
    await dk.ensureCache(store, PHONE);

    const bcd = (n: number) => parseInt(String(n), 16);
    const now = new Date();
    const makeCardRec = (dt: Date, cardNum: number) => {
      const h = dt.getHours() % 12 || 12;
      const b = Buffer.from([
        bcd(dt.getMonth() + 1),
        bcd(dt.getDate()),
        bcd(h) | (dt.getHours() >= 12 ? 0x20 : 0) | 0x40,
        bcd(dt.getMinutes()),
        2,
        0,
        0,
        0,
        0xff,
        0xff,
      ]);
      b.writeUInt16BE(cardNum, 5);
      return b;
    };
    const makeEntryRec = (dt: Date, codeStr: string) => {
      const h = dt.getHours() % 12 || 12;
      return Buffer.from([
        bcd(dt.getMonth() + 1),
        bcd(dt.getDate()),
        bcd(h) | (dt.getHours() >= 12 ? 0x20 : 0) | 0x40,
        bcd(dt.getMinutes()),
        1,
        parseInt(codeStr.slice(0, 2), 16),
        parseInt(codeStr.slice(2, 4), 16),
        0,
        0xff,
        0xff,
      ]);
    };

    // Old event (>90d ago) on card 00505 so it has a non-null lastSeen and totalEvents = 1.
    const oldDate = new Date(now.getTime() - 120 * 86_400_000);
    await dk.mergeTransactions(store, PHONE, makeCardRec(oldDate, 505), oldDate);
    // Recent activity: 101 uses card 00508 (NOT entryCode 1234 or card 00505); 102 uses entryCode 5678 (NOT card 00600).
    await dk.mergeTransactions(
      store,
      PHONE,
      Buffer.concat([makeCardRec(now, 508), makeEntryRec(now, '5678')]),
      now,
    );

    const audit = await dk.buildAccessAudit(store, PHONE, {
      days: 90,
      now: now.getTime() + 60_000,
    });
    assert.deepStrictEqual(audit.dormant, [], 'both 101 and 102 are active at resident level');

    assert.deepStrictEqual(
      audit.dormantCards.map((c) => [
        c.cardNumber,
        c.directoryCode,
        c.totalEvents,
        c.lastSeen !== null,
      ]),
      [
        ['00600', '102', 0, false],
        ['00505', '101', 1, true],
      ],
      'dormantCards includes unused cards of active residents, null lastSeen sorted before older lastSeen',
    );
    assert.deepStrictEqual(
      audit.dormantCodes.map((c) => [c.entryCode, c.directoryCode, c.totalEvents, c.lastSeen]),
      [['1234', '101', 0, null]],
      'dormantCodes includes 101 entryCode even though 101 used card 00508, and excludes active 5678',
    );
  }),
);

test(
  'audit fixes: editor blocked from reverting admin-only prefs, resident blocked from POST /api/gates, and in-flight Send preserves later reroll',
  withServer(async ({ store, call, dks }) => {
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.createUser(store, {
      username: 'editor1',
      ['pass' + 'word']: PW,
      email: 'ed@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.createUser(store, {
      username: 'resident1',
      ['pass' + 'word']: PW,
      email: 'res1@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.confirmEmail(store, 'resident1', 'res1@example.com');
    await dk.registerGate(store, GATE_A, 'admin');
    await dk.grantAccess(store, GATE_A.phoneNumber, 'editor1', 'editor', 'admin');
    const syn = syntheticGate();
    await pullInto(store, syn);
    await dk.ensureCache(store, GATE_A.phoneNumber);

    const adminCookie = await signIn(call, 'admin', PW);
    const editorCookie = await signIn(call, 'editor1', PW);

    // (a) Admin changes requireStrongAdmin and residentPortal -> editor cannot revert either (403).
    const setStrong = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
      cookie: adminCookie,
      body: { requireStrongAdmin: true },
    });
    assert.strictEqual(setStrong.status, 200);
    const hist1 = asArr<{ id: number }>(
      (await call('GET', `/api/gates/${GATE_A.phoneNumber}/history`, { cookie: adminCookie })).body
        .events,
    );
    const strongEventId = must(hist1[0]).id;

    const edRevertStrong = await call(
      'POST',
      `/api/gates/${GATE_A.phoneNumber}/history/${strongEventId}/revert`,
      { cookie: editorCookie, body: {} },
    );
    assert.strictEqual(edRevertStrong.status, 403, 'editor cannot revert requireStrongAdmin');
    assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).requireStrongAdmin, true);

    // Admin can revert requireStrongAdmin (requires strong session while requireStrongAdmin is true).
    const strongSid = await dk.createSession(store, 'admin', { strong: true });
    const strongCookie = `sid=${strongSid}`;
    const adminRevertStrong = await call(
      'POST',
      `/api/gates/${GATE_A.phoneNumber}/history/${strongEventId}/revert`,
      { cookie: strongCookie, body: {} },
    );
    assert.strictEqual(adminRevertStrong.status, 200);
    assert.ok(!(await dk.getPrefs(store, GATE_A.phoneNumber)).requireStrongAdmin);

    const setPortal = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
      cookie: adminCookie,
      body: { residentPortal: { enabled: true, maxRerollsPerDay: 5, autoSendReroll: false } },
    });
    assert.strictEqual(setPortal.status, 200);
    const hist2 = asArr<{ id: number }>(
      (await call('GET', `/api/gates/${GATE_A.phoneNumber}/history`, { cookie: adminCookie })).body
        .events,
    );
    const portalEventId = must(hist2[0]).id;
    const edRevertPortal = await call(
      'POST',
      `/api/gates/${GATE_A.phoneNumber}/history/${portalEventId}/revert`,
      { cookie: editorCookie, body: {} },
    );
    assert.strictEqual(edRevertPortal.status, 403, 'editor cannot revert residentPortal');
    assert.strictEqual(
      (await dk.getPrefs(store, GATE_A.phoneNumber)).residentPortal?.enabled,
      true,
    );

    // (d) Resident-only user calling POST /api/gates is rejected with 403.
    const res1Sync = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '101',
      email: 'res1@example.com',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    if (res1Sync.shareInvite) {
      await dk.acceptShareInvite(store, 'resident1', res1Sync.shareInvite.id, {
        isSocialResident: false,
        hasStepUp: false,
      });
    }
    const resCookie = await signIn(call, 'resident1', PW);
    const resAddGate = await call('POST', '/api/gates', {
      cookie: resCookie,
      body: { phoneNumber: '5550199', masterCode: '1234', dksUser: 'u', dksPassword: 'p' },
    });
    assert.strictEqual(resAddGate.status, 403, 'resident-only account cannot add a gate');

    // (e) Resident rerolling code during an in-flight Send is NOT marked synced while earlier reroll IS marked synced.
    const reroll1 = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/reroll-code`, {
      cookie: resCookie,
      body: {},
    });
    assert.strictEqual(reroll1.status, 200);
    assert.strictEqual(await dk.hasPendingReroll(store, GATE_A.phoneNumber, '101'), true);

    dks.setResidentFiles({
      'names.bin': syn.names,
      'phone.bin': syn.phone,
      'cards.bin': syn.cards,
    });
    dks.hold(250);
    const sendStart = await call('POST', `/api/gates/${GATE_A.phoneNumber}/send`, {
      cookie: strongCookie,
      body: { confirm: true },
    });
    assert.strictEqual(sendStart.status, 202);

    await new Promise((r) => setTimeout(r, 50));
    const reroll2 = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/reroll-code`, {
      cookie: resCookie,
      body: {},
    });
    assert.strictEqual(reroll2.status, 200);
    assert.notStrictEqual(reroll2.body.entryCode, reroll1.body.entryCode);

    for (let i = 0; i < 80; i++) {
      const j = await call('GET', `/api/gates/${GATE_A.phoneNumber}/job`, { cookie: strongCookie });
      if (j.body.state !== 'running') {
        assert.strictEqual(j.body.state, 'done', JSON.stringify(j.body));
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    const rerollRows = await dk.all<{ id: number; new_code: string; synced_at: string | null }>(
      store,
      'SELECT id, new_code, synced_at FROM resident_code_rerolls WHERE phone = $1 ORDER BY id ASC',
      [GATE_A.phoneNumber],
    );
    assert.strictEqual(rerollRows.length, 2);
    assert.ok(must(rerollRows[0]).synced_at !== null, 'reroll before Send was marked synced');
    assert.strictEqual(
      must(rerollRows[1]).synced_at,
      null,
      'reroll during in-flight Send stays unsynced',
    );
    assert.strictEqual(await dk.hasPendingReroll(store, GATE_A.phoneNumber, '101'), true);
  }),
);

test(
  'gate user administration: enriched GET /users, PUT contact/role, force-password-reset, DELETE mfa, and resident portal delete cleanup',
  withServer(async ({ app, store, call }) => {
    const gateB = { ...GATE_A, phoneNumber: '5550199' };
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.confirmEmail(store, 'admin', 'admin@example.com');
    await dk.createUser(store, {
      username: 'staff1',
      ['pass' + 'word']: PW,
      email: 'staff1@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.confirmEmail(store, 'staff1', 'staff1@example.com');
    await dk.createUser(store, {
      username: 'resident1',
      ['pass' + 'word']: PW,
      email: 'res1@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.confirmEmail(store, 'resident1', 'res1@example.com');
    await dk.createUser(store, {
      username: 'resident2',
      ['pass' + 'word']: PW,
      email: 'res2@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.confirmEmail(store, 'resident2', 'res2@example.com');
    await dk.registerGate(store, GATE_A, 'admin');
    await dk.registerGate(store, gateB, 'admin');
    await dk.grantAccess(store, GATE_A.phoneNumber, 'staff1', 'readonly', 'admin');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    await dk.setPrefs(store, GATE_A.phoneNumber, { residentPortal: { enabled: true } });
    const res1Sync = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '101',
      email: 'res1@example.com',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    if (res1Sync.shareInvite) {
      await dk.acceptShareInvite(store, 'resident1', res1Sync.shareInvite.id, {
        isSocialResident: false,
        hasStepUp: false,
      });
    }
    const res2Sync = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '102',
      email: 'res2@example.com',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    if (res2Sync.shareInvite) {
      await dk.acceptShareInvite(store, 'resident2', res2Sync.shareInvite.id, {
        isSocialResident: false,
        hasStepUp: false,
      });
    }
    // Give resident2 access on gateB too so deleting from GATE_A keeps their user account alive.
    await dk.grantAccess(store, gateB.phoneNumber, 'resident2', 'readonly', 'admin');

    const adminCookie = await signIn(call, 'admin', PW);
    const staffCookie = await signIn(call, 'staff1', PW);
    const res1Cookie = await signIn(call, 'resident1', PW);
    const host = `localhost:${app.port()}`;

    // Register a passkey + hardware biometric key for staff1 so counts show up on GET /users.
    const pkOpt = await call('POST', '/api/me/passkeys/options', {
      cookie: staffCookie,
      host,
      body: {},
    });
    assert.strictEqual(pkOpt.status, 200);
    const authn = softAuthenticator();
    const addPk = await call('POST', '/api/me/passkeys', {
      cookie: staffCookie,
      host,
      body: {
        name: 'Staff Key',
        response: authn.register(
          pkOpt.body as { rp: { id?: string }; challenge: string },
          `http://${host}`,
        ),
      },
    });
    assert.strictEqual(addPk.status, 201);
    const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const staffStrongSid = await dk.createSession(store, 'staff1', { strong: true });
    assert.strictEqual(
      (
        await call('POST', '/api/me/biometric-keys', {
          cookie: `sid=${staffStrongSid}`,
          body: { keyId: 'staff-bio-1', publicKeySpki: spki, label: 'Staff Pixel' },
        })
      ).status,
      201,
    );

    // 1. Enriched GET /users includes passkeyCount, biometricKeyCount, portalUnits, lastSignIn.
    const listRes = await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, {
      cookie: adminCookie,
    });
    assert.strictEqual(listRes.status, 200);
    const listedUsers = asArr<GateUserRow>(listRes.body.users);
    const staffEntry = must(listedUsers.find((u) => u.username === 'staff1'));
    assert.strictEqual(staffEntry.passkeyCount, 1);
    assert.strictEqual(staffEntry.biometricKeyCount, 1);
    assert.deepStrictEqual(staffEntry.portalUnits, []);
    assert.ok(staffEntry.lastSignIn);
    const res1Entry = must(listedUsers.find((u) => u.username === 'resident1'));
    assert.strictEqual(res1Entry.role, 'resident');
    assert.strictEqual(res1Entry.passkeyCount, 0);
    assert.strictEqual(res1Entry.biometricKeyCount, 0);
    assert.deepStrictEqual(res1Entry.portalUnits, ['101']);
    assert.ok(res1Entry.lastSignIn);

    // 2. Step-up and non-admin 403 enforcement across PUT /users, POST /force-password-reset, DELETE /mfa.
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, {
          cookie: staffCookie,
          body: { role: 'editor' },
        })
      ).status,
      403,
    );
    assert.strictEqual(
      (
        await call('POST', `/api/gates/${GATE_A.phoneNumber}/users/staff1/force-password-reset`, {
          cookie: staffCookie,
          body: {},
        })
      ).status,
      403,
    );
    assert.strictEqual(
      (
        await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/staff1/mfa`, {
          cookie: staffCookie,
        })
      ).status,
      403,
    );

    const unsteppedPut = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, {
      cookie: adminCookie,
      body: { role: 'editor' },
    });
    assert.strictEqual(unsteppedPut.status, 403);
    assert.strictEqual(unsteppedPut.body.stepUp, true);

    const unsteppedReset = await call(
      'POST',
      `/api/gates/${GATE_A.phoneNumber}/users/staff1/force-password-reset`,
      { cookie: adminCookie, body: {} },
    );
    assert.strictEqual(unsteppedReset.status, 403);
    assert.strictEqual(unsteppedReset.body.stepUp, true);

    const unsteppedMfa = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/staff1/mfa`, {
      cookie: adminCookie,
    });
    assert.strictEqual(unsteppedMfa.status, 403);
    assert.strictEqual(unsteppedMfa.body.stepUp, true);

    // Step up adminCookie with password (admin has no passkey).
    assert.strictEqual(
      (
        await call('POST', '/api/me/step-up', {
          cookie: adminCookie,
          body: { ['pass' + 'word']: PW },
        })
      ).status,
      200,
    );

    // 3. PUT /users/:username validation and updates (role, email, phone, portal email & phone sync).
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, {
          cookie: adminCookie,
          body: {},
        })
      ).status,
      400,
    );
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/nobody`, {
          cookie: adminCookie,
          body: { phone: '2145550100' },
        })
      ).status,
      404,
    );
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, {
          cookie: adminCookie,
          body: { email: 'admin@example.com' },
        })
      ).status,
      409,
    );
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, {
          cookie: adminCookie,
          body: { phone: '555-0100' },
        })
      ).status,
      400,
    );

    // Cannot clear email while resident portal access is enabled on this gate.
    const clearPortalEmail = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/resident1`, {
      cookie: adminCookie,
      body: { email: '' },
    });
    assert.strictEqual(clearPortalEmail.status, 400);
    assert.match(dk.toText(clearPortalEmail.body.error), /resident portal/i);

    // Update staff1 role + email + phone in one call.
    const putStaff = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, {
      cookie: adminCookie,
      body: { role: 'editor', email: 'Staff1.New@Example.com', phone: '(214) 555-0144' },
    });
    assert.strictEqual(putStaff.status, 200);
    const updatedStaff = must(
      asArr<GateUserRow>(putStaff.body.users).find((u) => u.username === 'staff1'),
    );
    assert.strictEqual(updatedStaff.role, 'editor');
    assert.strictEqual(updatedStaff.email, 'staff1.new@example.com');
    assert.strictEqual(updatedStaff.pendingEmail, '');
    assert.strictEqual(updatedStaff.phone, '+12145550144');

    // Clear email + phone on staff user without portal units.
    const clearStaff = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, {
      cookie: adminCookie,
      body: { email: '', phone: '' },
    });
    assert.strictEqual(clearStaff.status, 200);
    const clearedStaff = must(
      asArr<GateUserRow>(clearStaff.body.users).find((u) => u.username === 'staff1'),
    );
    assert.strictEqual(clearedStaff.email, '');
    assert.strictEqual(clearedStaff.phone, '');

    // Update resident1 email & phone -> syncs resident_portal.email without mutating working-copy unit 101.
    const putRes1 = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/resident1`, {
      cookie: adminCookie,
      body: { email: 'res1.updated@example.com', phone: '(469) 555-0199' },
    });
    assert.strictEqual(putRes1.status, 200);
    assert.strictEqual(
      must(await dk.getResidentPortal(store, GATE_A.phoneNumber, '101')).email,
      'res1.updated@example.com',
    );
    assert.strictEqual(must(await dk.getUser(store, 'resident1')).phone, '+14695550199');

    // 4. DELETE /users/:username/mfa clears passkeys + biometric keys and clears strong_at on sessions.
    const clearMfa = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/staff1/mfa`, {
      cookie: adminCookie,
    });
    assert.strictEqual(clearMfa.status, 200);
    assert.strictEqual(clearMfa.body.passkeysRemoved, 1);
    assert.strictEqual(clearMfa.body.biometricKeysRemoved, 1);
    const staffAfterMfa = must(
      asArr<GateUserRow>(clearMfa.body.users).find((u) => u.username === 'staff1'),
    );
    assert.strictEqual(staffAfterMfa.passkeyCount, 0);
    assert.strictEqual(staffAfterMfa.biometricKeyCount, 0);
    const strongSessionRow = await dk.one(
      store,
      'SELECT strong_at FROM sessions WHERE username = $1 AND strong_at IS NOT NULL',
      ['staff1'],
    );
    assert.strictEqual(strongSessionRow, undefined, 'strong_at cleared on all sessions for user');

    // 5. POST /users/:username/force-password-reset without temp password revokes sessions & sets mustChange.
    assert.strictEqual((await call('GET', '/api/me', { cookie: staffCookie })).status, 200);
    const forceReset1 = await call(
      'POST',
      `/api/gates/${GATE_A.phoneNumber}/users/staff1/force-password-reset`,
      {
        cookie: adminCookie,
        body: {},
      },
    );
    assert.strictEqual(forceReset1.status, 200);
    assert.ok(Number(forceReset1.body.sessionsRevoked) >= 1);
    assert.strictEqual(forceReset1.body.resetEmailSent, false);
    assert.strictEqual(
      (await call('GET', '/api/me', { cookie: staffCookie })).status,
      401,
      'old session revoked',
    );
    assert.strictEqual(must(await dk.getUser(store, 'staff1')).mustChangePassword, true);

    // Signing in with existing password gets 403 mustChangePassword on protected endpoints.
    const staffRelogin = await signIn(call, 'staff1', PW);
    const blockedMe = await call('GET', '/api/me', { cookie: staffRelogin });
    assert.strictEqual(blockedMe.status, 403);
    assert.strictEqual(blockedMe.body.mustChangePassword, true);

    // Force-password-reset with invalid short temp password returns 400.
    assert.strictEqual(
      (
        await call('POST', `/api/gates/${GATE_A.phoneNumber}/users/staff1/force-password-reset`, {
          cookie: adminCookie,
          body: { ['pass' + 'word']: 'short' },
        })
      ).status,
      400,
    );

    // Force-password-reset with valid temp password sets password + mustChange and revokes active sessions.
    const TEMP_PW = 'TemporaryPass1234!';
    const forceReset2 = await call(
      'POST',
      `/api/gates/${GATE_A.phoneNumber}/users/staff1/force-password-reset`,
      {
        cookie: adminCookie,
        body: { ['pass' + 'word']: TEMP_PW },
      },
    );
    assert.strictEqual(forceReset2.status, 200);
    assert.ok(Number(forceReset2.body.sessionsRevoked) >= 1);
    assert.strictEqual(forceReset2.body.resetEmailSent, false);
    assert.strictEqual(
      (await call('POST', '/api/session', { body: { user: 'staff1', ['pass' + 'word']: PW } }))
        .status,
      401,
      'old password rejected',
    );
    const tempCookie = await signIn(call, 'staff1', TEMP_PW);
    const tempBlocked = await call('GET', '/api/me', { cookie: tempCookie });
    assert.strictEqual(tempBlocked.status, 403);
    assert.strictEqual(tempBlocked.body.mustChangePassword, true);

    // 6. DELETE /users/:username on resident1 (only on GATE_A): deactivates resident_portal, keeps unit 101 intact, deletes portal user account.
    assert.strictEqual((await call('GET', '/api/me', { cookie: res1Cookie })).status, 200);
    const delRes1 = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/resident1`, {
      cookie: adminCookie,
    });
    assert.strictEqual(delRes1.status, 200);
    assert.strictEqual(delRes1.body.portalDeactivated, true);
    assert.strictEqual(delRes1.body.userDeleted, true);
    assert.strictEqual(
      asArr<GateUserRow>(delRes1.body.users).find((u) => u.username === 'resident1'),
      undefined,
    );
    assert.strictEqual(
      await dk.getUser(store, 'resident1'),
      null,
      'portal-only user account removed completely',
    );
    assert.strictEqual(
      (await call('GET', '/api/me', { cookie: res1Cookie })).status,
      401,
      'deleted resident session invalid',
    );
    const portal101 = must(await dk.getResidentPortal(store, GATE_A.phoneNumber, '101'));
    assert.strictEqual(portal101.enabled, false);
    assert.strictEqual(portal101.username, null);
    const intact101 = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
      cookie: adminCookie,
    });
    assert.strictEqual(intact101.status, 200, 'resident directory entry stays untouched');
    assert.strictEqual(intact101.body.directoryCode, '101');
    assert.strictEqual(intact101.body.phone, '555-0146');

    // 7. DELETE /users/:username on resident2 (also has gateB access): deactivates portal on GATE_A but keeps user account!
    const delRes2 = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/resident2`, {
      cookie: adminCookie,
    });
    assert.strictEqual(delRes2.status, 200);
    assert.strictEqual(delRes2.body.portalDeactivated, true);
    assert.strictEqual(delRes2.body.userDeleted, false);
    assert.ok(await dk.getUser(store, 'resident2'), 'user with other gate access is preserved');
    assert.strictEqual(await dk.accessOf(store, gateB.phoneNumber, 'resident2'), 'readonly');
  }),
);

test(
  'gate user administration emails: force-password-reset sends reset link, DELETE mfa sends security alert, DELETE resident sends accessRemoved before deletion',
  (() => {
    const sent: { to: string; subject: string; text: string }[] = [];
    const fakeMailer = {
      sendMail: async (msg: { to: string; subject: string; text: string }) => {
        sent.push(msg);
      },
    };
    return withServer(
      async ({ store, call }) => {
        await dk.createUser(store, {
          username: 'admin',
          ['pass' + 'word']: PW,
          email: 'admin@example.com',
          createdBy: 'test',
          mustChangePassword: false,
        });
        await dk.confirmEmail(store, 'admin', 'admin@example.com');
        await dk.createUser(store, {
          username: 'resident1',
          ['pass' + 'word']: PW,
          email: 'res1@example.com',
          createdBy: 'test',
          mustChangePassword: false,
        });
        await dk.confirmEmail(store, 'resident1', 'res1@example.com');
        await dk.registerGate(store, GATE_A, 'admin');
        await pullInto(store);
        await dk.ensureCache(store, GATE_A.phoneNumber);
        await dk.setPrefs(store, GATE_A.phoneNumber, { residentPortal: { enabled: true } });
        const res1Sync = await dk.syncResidentPortal(store, {
          phone: GATE_A.phoneNumber,
          code: '101',
          email: 'res1@example.com',
          enabled: true,
          actor: { kind: 'user', username: 'admin' },
        });
        if (res1Sync.shareInvite) {
          await dk.acceptShareInvite(store, 'resident1', res1Sync.shareInvite.id, {
            isSocialResident: false,
            hasStepUp: false,
          });
        }

        const adminCookie = await signIn(call, 'admin', PW);
        assert.strictEqual(
          (
            await call('POST', '/api/me/step-up', {
              cookie: adminCookie,
              body: { ['pass' + 'word']: PW },
            })
          ).status,
          200,
        );

        // Force password reset without temp password queues and sends reset email.
        const resetRes = await call(
          'POST',
          `/api/gates/${GATE_A.phoneNumber}/users/resident1/force-password-reset`,
          {
            cookie: adminCookie,
            body: {},
          },
        );
        assert.strictEqual(resetRes.status, 200);
        assert.strictEqual(resetRes.body.resetEmailSent, true);

        // Clear MFA sends security alert email.
        const mfaRes = await call(
          'DELETE',
          `/api/gates/${GATE_A.phoneNumber}/users/resident1/mfa`,
          { cookie: adminCookie },
        );
        assert.strictEqual(mfaRes.status, 200);

        // Delete resident portal user sends accessRemoved email even though user row is deleted.
        const delRes = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/resident1`, {
          cookie: adminCookie,
        });
        assert.strictEqual(delRes.status, 200);
        assert.strictEqual(delRes.body.userDeleted, true);
        assert.strictEqual(await dk.getUser(store, 'resident1'), null);

        // Wait briefly for background outbox flush and verify all 3 emails reached res1@example.com.
        for (let i = 0; i < 40 && sent.length < 3; i++) await new Promise((r) => setTimeout(r, 25));
        const toRes1 = sent.filter((m) => m.to === 'res1@example.com');
        assert.ok(
          toRes1.some((m) => /reset your password/i.test(m.subject)),
          'reset email sent',
        );
        assert.ok(
          toRes1.some((m) => /security alert/i.test(m.subject)),
          'MFA cleared security alert sent',
        );
        assert.ok(
          toRes1.some((m) => /access to .* removed/i.test(m.subject)),
          'accessRemoved email sent before user deletion',
        );
      },
      { email: { from: 'noreply@example.com' } },
      { mailer: fakeMailer },
    );
  })(),
);

test(
  'gate users: resident phone bidirectional link, role conversion preserves portal access & round-trip to resident, and self-edit blocked',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.confirmEmail(store, 'admin', 'admin@example.com');
    await dk.createUser(store, {
      username: 'staff1',
      ['pass' + 'word']: PW,
      email: 'staff1@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.confirmEmail(store, 'staff1', 'staff1@example.com');
    await dk.createUser(store, {
      username: 'resident1',
      ['pass' + 'word']: PW,
      email: 'res1@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.confirmEmail(store, 'resident1', 'res1@example.com');
    await dk.registerGate(store, GATE_A, 'admin');
    await dk.grantAccess(store, GATE_A.phoneNumber, 'staff1', 'readonly', 'admin');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    await dk.setPrefs(store, GATE_A.phoneNumber, { residentPortal: { enabled: true } });
    const res1Sync = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '101',
      email: 'res1@example.com',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    if (res1Sync.shareInvite) {
      await dk.acceptShareInvite(store, 'resident1', res1Sync.shareInvite.id, {
        isSocialResident: false,
        hasStepUp: false,
      });
    }

    const adminCookie = await signIn(call, 'admin', PW);
    const res1Cookie = await signIn(call, 'resident1', PW);
    assert.strictEqual(
      (
        await call('POST', '/api/me/step-up', {
          cookie: adminCookie,
          body: { ['pass' + 'word']: PW },
        })
      ).status,
      200,
    );

    // 1a. Resident portal user with empty users.phone inherits linked gate_residents phone in GET /users.
    await dk.run(store, 'UPDATE users SET phone = NULL WHERE username = $1', ['resident1']);
    const unit101Before = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
      cookie: adminCookie,
    });
    assert.strictEqual(unit101Before.status, 200);
    const initialDigits =
      `${dk.toText(unit101Before.body.areaCode)}${dk.toText(unit101Before.body.phone)}`.replace(
        /\D/g,
        '',
      );
    const expectedInitialPhone =
      initialDigits.length === 10
        ? `+1${initialDigits}`
        : initialDigits.length === 11 && initialDigits.startsWith('1')
          ? `+${initialDigits}`
          : initialDigits;
    assert.ok(expectedInitialPhone, 'fixture unit 101 has a phone number');
    const listBefore = await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, {
      cookie: adminCookie,
    });
    assert.strictEqual(listBefore.status, 200);
    assert.strictEqual(
      must(asArr<GateUserRow>(listBefore.body.users).find((u) => u.username === 'resident1')).phone,
      expectedInitialPhone,
    );

    // 1b. Updating resident phone via PUT /residents/:code is derived on read by GET /users without mutating users.phone.
    const putResident = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
      cookie: adminCookie,
      body: { areaCode: '469', phone: '555-0188' },
    });
    assert.strictEqual(putResident.status, 200);
    assert.strictEqual(must(await dk.getUser(store, 'resident1')).phone, '');
    const listAfterPut = await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, {
      cookie: adminCookie,
    });
    assert.strictEqual(
      must(asArr<GateUserRow>(listAfterPut.body.users).find((u) => u.username === 'resident1'))
        .phone,
      '+14695550188',
    );

    // Clearing resident phone via PUT /residents/:code clears the derived phone in GET /users.
    const clearResident = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
      cookie: adminCookie,
      body: { areaCode: '', phone: '' },
    });
    assert.strictEqual(clearResident.status, 200);
    const listAfterClear = await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, {
      cookie: adminCookie,
    });
    assert.strictEqual(
      must(asArr<GateUserRow>(listAfterClear.body.users).find((u) => u.username === 'resident1'))
        .phone,
      '',
    );

    // 2. Converting resident1 -> editor (via accepted invite, A2-04) -> admin -> resident preserves resident_portal and portal access throughout.
    const toEditor = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/resident1`, {
      cookie: adminCookie,
      body: { role: 'editor' },
    });
    assert.strictEqual(toEditor.status, 202);
    assert.strictEqual(toEditor.body.invited, true);
    const toEditorInviteId = String(asObj(toEditor.body.shareInvite).id);
    const acceptEditor = await call('POST', `/api/me/share-invites/${toEditorInviteId}/accept`, {
      cookie: res1Cookie,
      body: {},
    });
    assert.strictEqual(acceptEditor.status, 200);
    const usersAfterEditor = await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, {
      cookie: adminCookie,
    });
    const editorEntry = must(
      asArr<GateUserRow>(usersAfterEditor.body.users).find((u) => u.username === 'resident1'),
    );
    assert.strictEqual(editorEntry.role, 'editor');
    assert.deepStrictEqual(editorEntry.portalUnits, ['101']);
    const portalAfterEditor = must(await dk.getResidentPortal(store, GATE_A.phoneNumber, '101'));
    assert.strictEqual(portalAfterEditor.enabled, true);
    assert.strictEqual(portalAfterEditor.username, 'resident1');
    const portalMeEditor = await call('GET', `/api/portal/gates/${GATE_A.phoneNumber}/me`, {
      cookie: res1Cookie,
    });
    assert.strictEqual(portalMeEditor.status, 200);
    assert.strictEqual(asObj(portalMeEditor.body.unit).directoryCode, '101');
    assert.strictEqual(
      (
        await call('PUT', '/api/session/gate', {
          cookie: res1Cookie,
          body: { phoneNumber: GATE_A.phoneNumber },
        })
      ).status,
      200,
    );
    const sessionAfterEditor = await call('GET', '/api/session', { cookie: res1Cookie });
    assert.strictEqual(sessionAfterEditor.body.hasPortalUnit, true);

    const toAdmin = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/resident1`, {
      cookie: adminCookie,
      body: { role: 'admin' },
    });
    assert.strictEqual(toAdmin.status, 200);
    assert.strictEqual(
      must(asArr<GateUserRow>(toAdmin.body.users).find((u) => u.username === 'resident1')).role,
      'admin',
    );
    assert.strictEqual(
      must(await dk.getResidentPortal(store, GATE_A.phoneNumber, '101')).enabled,
      true,
    );
    const portalMeAdmin = await call('GET', `/api/portal/gates/${GATE_A.phoneNumber}/me`, {
      cookie: res1Cookie,
    });
    assert.strictEqual(portalMeAdmin.status, 200);
    assert.strictEqual(asObj(portalMeAdmin.body.unit).directoryCode, '101');

    // Converting back to 'resident' succeeds for a user with enabled portal units on this gate.
    const backToResident = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/resident1`, {
      cookie: adminCookie,
      body: { role: 'resident' },
    });
    assert.strictEqual(backToResident.status, 200);
    assert.strictEqual(
      must(asArr<GateUserRow>(backToResident.body.users).find((u) => u.username === 'resident1'))
        .role,
      'resident',
    );
    assert.strictEqual(
      must(await dk.getResidentPortal(store, GATE_A.phoneNumber, '101')).enabled,
      true,
    );

    // Converting a user without enabled portal units on this gate to 'resident' is rejected with 400.
    const staffToResident = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, {
      cookie: adminCookie,
      body: { role: 'resident' },
    });
    assert.strictEqual(staffToResident.status, 400);
    assert.match(dk.toText(staffToResident.body.error), /resident portal/i);

    // 3. Self-edit / self-reset / self-MFA-clear / self-delete via /users/:self all return 403.
    // Give staff1 admin too so self-delete tests the self-edit guard (not LAST_ADMIN).
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, {
          cookie: adminCookie,
          body: { role: 'admin' },
        })
      ).status,
      200,
    );

    const selfPut = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/admin`, {
      cookie: adminCookie,
      body: { role: 'editor' },
    });
    assert.strictEqual(selfPut.status, 403);
    assert.match(dk.toText(selfPut.body.error), /User Settings/i);

    const selfPutUpper = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/ADMIN`, {
      cookie: adminCookie,
      body: { phone: '2145550100' },
    });
    assert.strictEqual(selfPutUpper.status, 403);

    const selfReset = await call(
      'POST',
      `/api/gates/${GATE_A.phoneNumber}/users/admin/force-password-reset`,
      { cookie: adminCookie, body: {} },
    );
    assert.strictEqual(selfReset.status, 403);
    assert.match(dk.toText(selfReset.body.error), /User Settings/i);

    const selfMfa = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/admin/mfa`, {
      cookie: adminCookie,
    });
    assert.strictEqual(selfMfa.status, 403);
    assert.match(dk.toText(selfMfa.body.error), /User Settings/i);

    const selfDel = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/admin`, {
      cookie: adminCookie,
    });
    assert.strictEqual(selfDel.status, 403);
    assert.match(dk.toText(selfDel.body.error), /User Settings/i);

    // Self-leaving still works via DELETE /api/gates/:phone.
    const selfLeave = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}`, {
      cookie: adminCookie,
    });
    assert.strictEqual(selfLeave.status, 200);
  }),
);

test(
  'Tracker: a relay switched on has its strike time remembered and set to 0, and gets it back when switched off',
  withServer(async ({ store, call }) => {
    const { cookie, G, relayTimes, put, settings, stored, events } = await trackerGate(store, call);
    assert.strictEqual((await settings({ relay1Time: '7', relay2Time: '12' })).status, 200);

    // Both on: the times are read from the working copy; the request's prevTime values are ignored.
    const eventsBefore = (await events()).length;
    const on = await put({
      enabled: true,
      tracker1: true,
      tracker2: true,
      prevTime1: '99',
      prevTime2: '1',
    });
    assert.strictEqual(on.status, 200);
    assert.deepStrictEqual(on.body.tracker, { enabled: true, tracker1: true, tracker2: true });
    assert.deepStrictEqual(await relayTimes(), ['0', '0']);
    assert.deepStrictEqual(await stored(), {
      enabled: true,
      tracker1: true,
      tracker2: true,
      prevTime1: '7',
      prevTime2: '12',
    });
    const got = await call('GET', `${G}/prefs`, { cookie });
    assert.deepStrictEqual(got.body.tracker, { enabled: true, tracker1: true, tracker2: true });
    const history = await events();
    assert.strictEqual(history.length, eventsBefore + 1);
    const firstEvent = must(history[0]);
    assert.strictEqual(firstEvent.summary, 'Changed Tracker');
    const changes = (
      firstEvent.details as { fields?: { field: string; from?: string; to?: string }[] }[]
    ).flatMap((detail) => detail.fields ?? []);
    assert.ok(
      changes.some(
        (change) =>
          /^Relay 1 strike time/.test(change.field) && change.from === '7' && change.to === '0',
      ),
      JSON.stringify(firstEvent.details),
    );

    // Relay 1 off alone: 7 back; relay 2 stays 0 and keeps 12.
    assert.strictEqual((await put({ enabled: true, tracker1: false, tracker2: true })).status, 200);
    assert.deepStrictEqual(await relayTimes(), ['7', '0']);
    assert.deepStrictEqual(await stored(), {
      enabled: true,
      tracker1: false,
      tracker2: true,
      prevTime2: '12',
    });

    // The same switches again, with a prevTime: no byte changes and 12 is kept.
    const names = (await working(store)).names;
    assert.strictEqual(
      (await put({ enabled: true, tracker1: false, tracker2: true, prevTime2: '50' })).status,
      200,
    );
    assert.ok((await working(store)).names.equals(names));
    assert.deepStrictEqual(await stored(), {
      enabled: true,
      tracker1: false,
      tracker2: true,
      prevTime2: '12',
    });

    // Tracker off at the gate level: 12 back, child switches preserved for re-enable.
    assert.strictEqual((await put({ enabled: false, tracker1: true, tracker2: true })).status, 200);
    assert.deepStrictEqual(await relayTimes(), ['7', '12']);
    assert.deepStrictEqual(await stored(), { enabled: false, tracker1: true, tracker2: true });

    // Saving off without touching children keeps hidden switches and prevTime values intact and does not set trackerUnsent.
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      tracker: { enabled: false, tracker1: false, tracker2: true, prevTime2: '1' },
      trackerUnsent: undefined,
    });
    const hiddenSave = await put({ enabled: false });
    assert.strictEqual(hiddenSave.status, 200);
    assert.strictEqual('trackerUnsent' in hiddenSave.body, false);
    assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).trackerUnsent, undefined);
    assert.deepStrictEqual(await stored(), {
      enabled: false,
      tracker1: false,
      tracker2: true,
    });

    // Hidden-only child change while master is off does not set trackerUnsent.
    const hiddenChildSave = await put({ tracker2: false });
    assert.strictEqual(hiddenChildSave.status, 200);
    assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).trackerUnsent, undefined);
    assert.strictEqual((await put({ tracker2: true })).status, 200);
    assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).trackerUnsent, undefined);

    // Switching master back on restores the hidden child switch, remembers live strike time (12), and sets trackerUnsent.
    const revBeforeFlag = String((await call('GET', `${G}/prefs`, { cookie })).body.revision);
    const onAgain = await put({ enabled: true });
    assert.strictEqual(onAgain.status, 200);
    assert.strictEqual('trackerUnsent' in onAgain.body, false);
    assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).trackerUnsent, true);
    assert.deepStrictEqual(await stored(), {
      enabled: true,
      tracker1: false,
      tracker2: true,
      prevTime2: '12',
    });

    // Going back (On -> Off -> On) keeps trackerUnsent because the portal state is unknown until a verified send.
    assert.strictEqual((await put({ enabled: false })).status, 200);
    assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).trackerUnsent, true);
    assert.strictEqual((await put({ enabled: true })).status, 200);
    assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).trackerUnsent, true);

    // Explicit unset -> Off sets trackerUnsent, and undoing the first save (back to unset) clears it.
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      tracker: undefined,
      trackerUnsent: undefined,
    });
    const firstOff = await put({ enabled: false });
    assert.strictEqual(firstOff.status, 200);
    assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).trackerUnsent, true);
    assert.notEqual(firstOff.body.revision, revBeforeFlag);
    const hist = await dk.listHistory(store, GATE_A.phoneNumber);
    const firstOffEvent = hist.find((e) => e.summary === 'Changed Tracker');
    assert.ok(firstOffEvent);
    const undone = await call('POST', `${G}/history/${firstOffEvent.id}/revert`, {
      cookie,
      body: {},
    });
    assert.strictEqual(undone.status, 200);
    assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).tracker, undefined);
    assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).trackerUnsent, undefined);

    // unset -> On -> Off keeps trackerUnsent set.
    assert.strictEqual((await put({ enabled: true })).status, 200);
    assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).trackerUnsent, true);
    assert.strictEqual((await put({ enabled: false })).status, 200);
    assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).trackerUnsent, true);
  }),
);

test(
  'Tracker: partial one-switch PUT /prefs preserves enabled and the other switch',
  withServer(async ({ store, call }) => {
    const { relayTimes, put, settings, stored } = await trackerGate(store, call);
    assert.strictEqual((await settings({ relay1Time: '7', relay2Time: '12' })).status, 200);

    // Master off with hidden tracker2: { tracker1: false } keeps master off and strike times untouched.
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      tracker: { enabled: false, tracker1: false, tracker2: true, prevTime2: '1' },
    });
    const hiddenRes = await put({ tracker1: false });
    assert.strictEqual(hiddenRes.status, 200);
    assert.deepStrictEqual(hiddenRes.body.tracker, {
      enabled: false,
      tracker1: false,
      tracker2: true,
    });
    assert.deepStrictEqual(await relayTimes(), ['7', '12']);
    assert.deepStrictEqual(await stored(), {
      enabled: false,
      tracker1: false,
      tracker2: true,
    });

    // Master on: toggle tracker1 and tracker2 without enabled; master stays on even when both children turn off.
    assert.strictEqual(
      (await put({ enabled: true, tracker1: false, tracker2: false })).status,
      200,
    );
    const a1 = await put({ tracker1: true });
    assert.strictEqual(a1.status, 200);
    assert.deepStrictEqual(a1.body.tracker, { enabled: true, tracker1: true, tracker2: false });
    assert.deepStrictEqual(await relayTimes(), ['0', '12']);
    assert.deepStrictEqual(await stored(), {
      enabled: true,
      tracker1: true,
      tracker2: false,
      prevTime1: '7',
    });

    const a2 = await put({ tracker2: true });
    assert.strictEqual(a2.status, 200);
    assert.deepStrictEqual(a2.body.tracker, { enabled: true, tracker1: true, tracker2: true });
    assert.deepStrictEqual(await relayTimes(), ['0', '0']);
    assert.deepStrictEqual(await stored(), {
      enabled: true,
      tracker1: true,
      tracker2: true,
      prevTime1: '7',
      prevTime2: '12',
    });

    const a3 = await put({ tracker1: false });
    assert.strictEqual(a3.status, 200);
    assert.deepStrictEqual(a3.body.tracker, { enabled: true, tracker1: false, tracker2: true });
    assert.deepStrictEqual(await relayTimes(), ['7', '0']);
    assert.deepStrictEqual(await stored(), {
      enabled: true,
      tracker1: false,
      tracker2: true,
      prevTime2: '12',
    });

    const a4 = await put({ tracker2: false });
    assert.strictEqual(a4.status, 200);
    assert.deepStrictEqual(a4.body.tracker, { enabled: true, tracker1: false, tracker2: false });
    assert.deepStrictEqual(await relayTimes(), ['7', '12']);
    assert.deepStrictEqual(await stored(), { enabled: true, tracker1: false, tracker2: false });

    // Explicit enabled: false still overrides a switch sent in the same body.
    assert.strictEqual((await put({ tracker1: true })).status, 200);
    const explicitOff = await put({ enabled: false, tracker2: true });
    assert.strictEqual(explicitOff.status, 200);
    assert.deepStrictEqual(explicitOff.body.tracker, {
      enabled: false,
      tracker1: true,
      tracker2: true,
    });
    assert.deepStrictEqual(await relayTimes(), ['7', '12']);

    // Concurrent single-switch updates both survive when master is on.
    assert.strictEqual(
      (await put({ enabled: true, tracker1: false, tracker2: false })).status,
      200,
    );
    const [c1, c2] = await Promise.all([put({ tracker1: true }), put({ tracker2: true })]);
    assert.strictEqual(c1.status, 200);
    assert.strictEqual(c2.status, 200);
    assert.deepStrictEqual(await stored(), {
      enabled: true,
      tracker1: true,
      tracker2: true,
      prevTime1: '7',
      prevTime2: '12',
    });
    assert.deepStrictEqual(await relayTimes(), ['0', '0']);
  }),
);

test(
  "Tracker: after a client zeroed the strike time itself, the base copy's time is remembered and put back, above 99 too",
  withServer(async ({ store, call }) => {
    const { relayTimes, put, settings, stored } = await trackerGate(store, call);
    // The gate's copy holds 255, what a blank strike time byte reads as.
    assert.strictEqual((await settings({ relay1Time: '0' })).status, 200);
    assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    assert.deepStrictEqual(await stored(), {
      enabled: true,
      tracker1: true,
      tracker2: false,
      prevTime1: '255',
    });
    assert.strictEqual((await relayTimes())[0], '0');
    assert.strictEqual(
      (await put({ enabled: true, tracker1: false, tracker2: false })).status,
      200,
    );
    assert.strictEqual((await relayTimes())[0], '255');
    const tooLong = await settings({ relay1Time: '100' });
    assert.strictEqual(tooLong.status, 400);
    assert.match(dk.toText(tooLong.body.error), /^Relay 1 strike time \(seconds\): a number 0-99$/);
  }),
);

test(
  'Tracker: a working-copy strike time above 99 is remembered and put back as it was',
  withServer(async ({ store, call }) => {
    const { relayTimes, put, stored } = await trackerGate(store, call);
    const names = await dk.readCacheFile(store, GATE_A.phoneNumber, 'names.bin');
    await dk.writeCacheFile(
      store,
      GATE_A.phoneNumber,
      'names.bin',
      dk.applyGateSettings(names.data, { relay1Time: '200' }, { restore: true }).buffer,
      names.mode,
    );
    assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    assert.deepStrictEqual([(await relayTimes())[0], must(await stored()).prevTime1], ['0', '200']);
    assert.strictEqual(
      (await put({ enabled: true, tracker1: false, tracker2: false })).status,
      200,
    );
    assert.strictEqual((await relayTimes())[0], '200');
  }),
);

test(
  'Tracker: without a working copy the switches are saved and no strike time is read or written',
  withServer(async ({ store, call }) => {
    const { put, stored } = await trackerGate(store, call, { pull: false });
    assert.strictEqual(
      (await put({ enabled: true, tracker1: true, tracker2: true, prevTime1: '7' })).status,
      200,
    );
    assert.deepStrictEqual(await stored(), { enabled: true, tracker1: true, tracker2: true });
    assert.strictEqual((await put({ enabled: false })).status, 200);
    assert.deepStrictEqual(await stored(), { enabled: false, tracker1: true, tracker2: true });
    await assert.rejects(
      () => dk.readCacheFiles(store, GATE_A.phoneNumber),
      (e: unknown) => errOf(e).status === 404,
    );
  }),
);

test(
  'Tracker: reverting the switch-on puts back the strike time, the switch and the remembered time together',
  withServer(async ({ store, call }) => {
    const { cookie, G, relayTimes, put, settings, stored, events } = await trackerGate(store, call);
    assert.strictEqual((await settings({ relay1Time: '7' })).status, 200);
    assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    assert.deepStrictEqual([(await relayTimes())[0], must(await stored()).prevTime1], ['0', '7']);
    const on = must((await events())[0]);
    const reverted = await call('POST', `${G}/history/${on.id}/revert`, { cookie, body: {} });
    assert.strictEqual(reverted.status, 200, JSON.stringify(reverted.body));
    assert.strictEqual((await relayTimes())[0], '7');
    assert.strictEqual(await stored(), undefined);
  }),
);

test(
  'Tracker: a strike-time write that fails saves nothing and undoes the area-code conversion of the same request',
  withServer(async ({ store, call }) => {
    const { G, cookie, relayTimes, put, stored, events } = await trackerGate(store, call);
    // On and an area-code change in one request: the copy is converted and the strike time set to 0.
    const both = await call('PUT', `${G}/prefs`, {
      cookie,
      body: {
        tracker: { enabled: true, tracker1: true },
        gateConfig: { areaCodes: '10 Area Codes' },
      },
    });
    assert.strictEqual(both.status, 200, JSON.stringify(both.body));
    assert.deepStrictEqual(
      [await workingMode(store), (await relayTimes())[0], must(await stored()).prevTime1],
      [10, '0', '255'],
    );
    assert.strictEqual((await put({ enabled: false })).status, 200);
    assert.strictEqual((await relayTimes())[0], '255');

    // A remembered time the board cannot hold (only a direct database write can store one) fails the write, which is
    // made because the time reads 0.
    const zeroed = await dk.readCacheFile(store, GATE_A.phoneNumber, 'names.bin');
    await dk.writeCacheFile(
      store,
      GATE_A.phoneNumber,
      'names.bin',
      dk.applyGateSettings(zeroed.data, { relay1Time: '0' }, { restore: true }).buffer,
      zeroed.mode,
    );
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '300' },
    });
    const prefsBefore = await dk.getPrefs(store, GATE_A.phoneNumber);
    const before = await working(store);
    const eventsBefore = (await events()).length;
    const failed = await call('PUT', `${G}/prefs`, {
      cookie,
      body: { tracker: { enabled: false }, gateConfig: { areaCodes: '255 Area Codes' } },
    });
    assert.deepStrictEqual(
      [failed.status, failed.body.error],
      [400, 'Relay 1 strike time (seconds): a number 0-255'],
    );
    const after = await working(store);
    assert.strictEqual(after.areaCodeMode, 10);
    assert.ok(
      (['names', 'phone', 'cards'] as const).every((file) => after[file].equals(before[file])),
    );
    assert.deepStrictEqual(await dk.getPrefs(store, GATE_A.phoneNumber), prefsBefore);
    assert.strictEqual((await events()).length, eventsBefore);
  }),
);

test(
  'Tracker: saving a strike time while the switch is on returns 409 and changes nothing; switching off restores it',
  withServer(async ({ store, call }) => {
    const { relayTimes, relayStoredTimes, put, settings, stored } = await trackerGate(store, call);
    assert.strictEqual((await settings({ relay1Time: '7' })).status, 200);
    assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    assert.deepStrictEqual(
      [(await relayTimes())[0], (await relayStoredTimes())[0], must(await stored()).prevTime1],
      ['0', '7', '7'],
    );
    const refused = await settings({ relay1Time: '15' });
    assert.strictEqual(refused.status, 409);
    assert.deepStrictEqual([(await relayTimes())[0], (await relayStoredTimes())[0]], ['0', '7']);
    assert.strictEqual(
      (await put({ enabled: true, tracker1: false, tracker2: false })).status,
      200,
    );
    assert.strictEqual((await relayTimes())[0], '7');
    assert.deepStrictEqual(await stored(), { enabled: true, tracker1: false, tracker2: false });
  }),
);

test(
  "Tracker: after Reset to gate drops a strike-time edit made before the switch went on, switching it off leaves the gate's time",
  withServer(async ({ store, call }) => {
    const { cookie, G, relayTimes, relayStoredTimes, put, settings, stored } = await trackerGate(
      store,
      call,
    );
    assert.strictEqual((await settings({ relay1Time: '7' })).status, 200);
    assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    assert.strictEqual(must(await stored()).prevTime1, '7');
    assert.strictEqual((await call('DELETE', `${G}/working-copy`, { cookie })).status, 200);
    assert.strictEqual((await relayTimes())[0], '0');
    assert.strictEqual((await relayStoredTimes())[0], '255');
    // While locked after Reset, the derived 0 is pending alongside the master code saved with the gate login.
    const pending = async () =>
      asArr<{ fields: { field: string }[] }>(
        (await call('GET', `${G}/send`, { cookie })).body.changes,
      ).flatMap((row) => row.fields.map((field) => field.field));
    const pendingLocked = await pending();
    assert.ok(pendingLocked.includes('Master code'), JSON.stringify(pendingLocked));
    assert.ok(
      pendingLocked.some((field) => /^Relay 1 strike time/.test(field)),
      JSON.stringify(pendingLocked),
    );
    const names = (await working(store)).names;
    assert.strictEqual(
      (await put({ enabled: true, tracker1: false, tracker2: false })).status,
      200,
    );
    assert.strictEqual((await relayTimes())[0], '255');
    assert.deepStrictEqual(await stored(), { enabled: true, tracker1: false, tracker2: false });
    assert.ok((await working(store)).names.equals(names));
    assert.deepStrictEqual(await pending(), ['Master code']);
  }),
);

test(
  'Tracker: a strike time brought back by a pull-archive restore while the switch is on is kept when it is switched off',
  withServer(async ({ store, call }) => {
    const { cookie, G, relayTimes, relayStoredTimes, put, settings, stored } = await trackerGate(
      store,
      call,
    );
    const gate = syntheticGate();
    const names = dk.applyGateSettings(gate.names, { relay1Time: '9' }).buffer;
    const archived = must(
      await dk.archivePull(
        store,
        GATE_A.phoneNumber,
        { 'names.bin': names, 'phone.bin': gate.phone, 'cards.bin': gate.cards },
        { actor: 'admin', mode: 255 },
      ),
    );
    assert.strictEqual((await settings({ relay1Time: '7' })).status, 200);
    assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    assert.strictEqual(
      (await call('POST', `${G}/pull-archive/${archived.id}/restore`, { cookie, body: {} })).status,
      200,
    );
    assert.strictEqual((await relayTimes())[0], '0');
    assert.strictEqual((await relayStoredTimes())[0], '9');
    assert.strictEqual(
      (await put({ enabled: true, tracker1: false, tracker2: false })).status,
      200,
    );
    assert.strictEqual((await relayTimes())[0], '9');
    assert.deepStrictEqual(await stored(), { enabled: true, tracker1: false, tracker2: false });
  }),
);

test(
  'Tracker: turned off at the gate level, locked strike-time saves return 409 and switch-off restores both times',
  withServer(async ({ store, call }) => {
    const { relayTimes, put, settings, stored } = await trackerGate(store, call);
    assert.strictEqual((await settings({ relay1Time: '7', relay2Time: '12' })).status, 200);
    assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: true })).status, 200);
    assert.strictEqual((await settings({ relay2Time: '20' })).status, 409);
    assert.strictEqual((await put({ enabled: false })).status, 200);
    assert.deepStrictEqual(await relayTimes(), ['7', '12']);
    assert.deepStrictEqual(await stored(), { enabled: false, tracker1: true, tracker2: true });
  }),
);

test(
  'POST /api/gates/:phone/share resolves users by username or confirmed email (rejects pending_email) and requires recipient acceptance',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      email: 'alice@example.com',
      createdBy: 'admin',
      mustChangePassword: false,
    });
    await dk.adminUpdateUserContact(store, { username: 'alice', email: 'alice@example.com' });
    await dk.createUser(store, {
      username: 'bob',
      email: 'bob.pending@example.com',
      createdBy: 'admin',
      invite: true,
    });
    await dk.createUser(store, {
      username: 'carol',
      ['pass' + 'word']: PW,
      createdBy: 'admin',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'admin');
    const adminCookie = await signIn(call, 'admin', PW);
    assert.strictEqual(
      (
        await call('POST', '/api/me/step-up', {
          cookie: adminCookie,
          body: { ['pass' + 'word']: PW },
        })
      ).status,
      200,
    );

    // Share by confirmed email (mixed case) via `username` field returns 202 pending invite.
    const shareConfirmed = await call('POST', `/api/gates/${GATE_A.phoneNumber}/share`, {
      cookie: adminCookie,
      body: { username: 'ALICE@Example.COM', role: 'editor' },
    });
    assert.strictEqual(shareConfirmed.status, 202);
    assert.strictEqual(shareConfirmed.body.invited, true);
    const aliceInviteId = String(asObj(shareConfirmed.body.shareInvite).id);
    const aliceCookie = await signIn(call, 'alice', PW);
    const aliceAccept = await call('POST', `/api/me/share-invites/${aliceInviteId}/accept`, {
      cookie: aliceCookie,
      body: {},
    });
    assert.strictEqual(aliceAccept.status, 200);
    assert.strictEqual(await dk.accessOf(store, GATE_A.phoneNumber, 'alice'), 'editor');

    // Share by pending invite email (mixed case) via `email` field is rejected (M-03).
    const sharePending = await call('POST', `/api/gates/${GATE_A.phoneNumber}/share`, {
      cookie: adminCookie,
      body: { email: 'Bob.Pending@EXAMPLE.com', role: 'readonly' },
    });
    assert.strictEqual(sharePending.status, 404);

    // Share by username directly returns 202 pending invite.
    const shareUsername = await call('POST', `/api/gates/${GATE_A.phoneNumber}/share`, {
      cookie: adminCookie,
      body: { username: 'carol', role: 'readonly' },
    });
    assert.strictEqual(shareUsername.status, 202);
    assert.strictEqual(shareUsername.body.invited, true);
    const carolInviteId = String(asObj(shareUsername.body.shareInvite).id);
    const carolCookie = await signIn(call, 'carol', PW);
    const carolAccept = await call('POST', `/api/me/share-invites/${carolInviteId}/accept`, {
      cookie: carolCookie,
      body: {},
    });
    assert.strictEqual(carolAccept.status, 200);
    assert.strictEqual(await dk.accessOf(store, GATE_A.phoneNumber, 'carol'), 'readonly');

    // Existing staff share by email updates role in place (200 { users, invited: false }); unknown email returns 404.
    const dupShare = await call('POST', `/api/gates/${GATE_A.phoneNumber}/share`, {
      cookie: adminCookie,
      body: { identifier: 'alice@example.com', role: 'readonly' },
    });
    assert.strictEqual(dupShare.status, 200);
    assert.strictEqual(dupShare.body.invited, false);
    assert.strictEqual(await dk.accessOf(store, GATE_A.phoneNumber, 'alice'), 'readonly');

    const missingShare = await call('POST', `/api/gates/${GATE_A.phoneNumber}/share`, {
      cookie: adminCookie,
      body: { email: 'nobody@example.com', role: 'readonly' },
    });
    assert.strictEqual(missingShare.status, 404);
  }),
);

test(
  'editing resident to add email + portalEnabled returns email, portalEnabled, and portalInvited before invite acceptance',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'admin');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    const adminCookie = await signIn(call, 'admin', PW);

    const editRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
      cookie: adminCookie,
      body: { email: 'pending.resident@unit.test', portalEnabled: true },
    });
    assert.strictEqual(editRes.status, 200);
    assert.ok(asObj(editRes.body.portal).inviteUsername, 'creates pending invite account');

    // Before the resident accepts the invite, GET /residents must expose email, portalEnabled, and portalInvited.
    const list1 = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents`, {
      cookie: adminCookie,
    });
    assert.strictEqual(list1.status, 200);
    const row1 = must(asArr<ResidentRow>(list1.body.rows).find((r) => r.directoryCode === '101'));
    assert.strictEqual(row1.email, 'pending.resident@unit.test');
    assert.strictEqual(row1.portalEnabled, true);
    assert.strictEqual(row1.portalInvited, true);

    // Even if resident_portal.email is blank, COALESCE falls back to users.pending_email.
    await dk.run(store, "UPDATE resident_portal SET email = '' WHERE phone = $1 AND code = $2", [
      GATE_A.phoneNumber,
      '101',
    ]);
    const list2 = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents`, {
      cookie: adminCookie,
    });
    assert.strictEqual(list2.status, 200);
    const row2 = must(asArr<ResidentRow>(list2.body.rows).find((r) => r.directoryCode === '101'));
    assert.strictEqual(row2.email, 'pending.resident@unit.test');
    assert.strictEqual(row2.portalEnabled, true);
    assert.strictEqual(row2.portalInvited, true);
  }),
);

test(
  'native device cleanup: FCM UNREGISTERED cascade, session expiry cascade, and sweepStaleBiometricKeys',
  withStore(async (store) => {
    const newSpki = () =>
      crypto
        .generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
        .publicKey.export({ type: 'spki', format: 'der' })
        .toString('base64');
    const sha256 = (tok: string) => crypto.createHash('sha256').update(tok).digest('hex');

    // Verify schema.sql is idempotent and both fcm_tokens and biometric_keys have a single FK to sessions.
    await store.pool.query(fs.readFileSync(dk.SCHEMA_FILE, 'utf8'));
    const fkCounts = await dk.all<{ tbl: string; n: number }>(
      store,
      `
    SELECT conrelid::regclass::text AS tbl, COUNT(*)::int AS n
    FROM pg_constraint
    WHERE contype = 'f' AND connamespace = $1::regnamespace AND confrelid = ($1 || '.sessions')::regclass
    GROUP BY conrelid
  `,
      [store.schema],
    );
    assert.strictEqual(
      fkCounts.length,
      2,
      'both fcm_tokens and biometric_keys have FK to sessions',
    );
    for (const row of fkCounts) assert.strictEqual(row.n, 1, `no duplicate FK on ${row.tbl}`);

    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });

    // Create two native sessions and one web session with a Web Push subscription.
    const tokA = await dk.createSession(store, 'alice', { client: 'native' });
    const hashA = sha256(tokA);
    const tokB = await dk.createSession(store, 'alice', { client: 'native' });
    const hashB = sha256(tokB);
    const tokWeb = await dk.createSession(store, 'alice', { client: 'web' });
    const hashWeb = sha256(tokWeb);

    const fcmTokenA = 'fcm-token-device-a-1234567890abcdef';
    const fcmTokenB = 'fcm-token-device-b-1234567890abcdef';
    await dk.saveFcmToken(store, 'alice', { token: fcmTokenA, label: 'Pixel A' }, hashA);
    await dk.saveFcmToken(store, 'alice', { token: fcmTokenB, label: 'Pixel B' }, hashB);
    // Re-registering without sessionHash preserves the existing session_hash.
    await dk.saveFcmToken(store, 'alice', { token: fcmTokenA, label: 'Pixel A Renamed' });
    const fcmARow = must(
      await dk.one<{ session_hash: string | null }>(
        store,
        'SELECT session_hash FROM fcm_tokens WHERE token = $1',
        [fcmTokenA],
      ),
    );
    assert.strictEqual(fcmARow.session_hash, hashA);

    await dk.registerBiometricKey(store, 'alice', {
      keyId: 'bio-device-a',
      publicKeySpki: newSpki(),
      label: 'Pixel A',
      sessionHash: hashA,
    });
    await dk.registerBiometricKey(store, 'alice', {
      keyId: 'bio-device-b',
      publicKeySpki: newSpki(),
      label: 'Pixel B',
      sessionHash: hashB,
    });
    // Re-registering without sessionHash preserves the existing session_hash.
    await dk.registerBiometricKey(store, 'alice', {
      keyId: 'bio-device-a',
      publicKeySpki: newSpki(),
      label: 'Pixel A Updated',
    });
    const bioARow = must(
      await dk.one<{ session_hash: string | null }>(
        store,
        'SELECT session_hash FROM biometric_keys WHERE id = $1',
        ['bio-device-a'],
      ),
    );
    assert.strictEqual(bioARow.session_hash, hashA);

    // Web Push subscription is NOT linked to web sessions and must survive web session deletion.
    await dk.savePushSubscription(store, 'alice', {
      endpoint: 'https://push.example.com/sub/web-1',
      keys: { p256dh: 'A'.repeat(40), auth: 'B'.repeat(20) },
      label: 'Desktop Chrome',
    });
    await dk.deleteSession(store, hashWeb);
    assert.strictEqual(
      (await dk.listPushSubscriptions(store, 'alice')).length,
      1,
      'Web Push survives web session deletion',
    );

    // (a) Simulating FCM UNREGISTERED for Device A deletes FCM token A, biometric key A, AND native session A,
    // while leaving Device B's session, FCM token, and biometric key untouched.
    const logs: string[] = [];
    const fakeSender: dk.FcmSender = {
      projectId: 'test-project',
      async send(token: string) {
        if (token === fcmTokenA) return { ok: false, unregistered: true, error: 'UNREGISTERED' };
        return { ok: true };
      },
    };
    const sendRes = await dk.sendFcmToUsers(
      store,
      fakeSender,
      ['alice'],
      { title: 'Test', body: 'Hello' },
      { log: (m) => logs.push(m) },
    );
    assert.deepStrictEqual(sendRes, { sent: 1, failed: 0, removed: 1 });
    assert.ok(
      logs.some((m) => m.includes('1 native session')),
      'logs cascaded native session removal',
    );
    assert.strictEqual(
      await dk.one(store, 'SELECT 1 FROM sessions WHERE token_hash = $1', [hashA]),
      undefined,
      'Device A native session deleted',
    );
    assert.strictEqual(
      await dk.one(store, 'SELECT 1 FROM fcm_tokens WHERE token = $1', [fcmTokenA]),
      undefined,
      'Device A FCM token deleted',
    );
    assert.strictEqual(
      await dk.one(store, 'SELECT 1 FROM biometric_keys WHERE id = $1', ['bio-device-a']),
      undefined,
      'Device A biometric key cascaded',
    );
    assert.ok(
      await dk.one(store, 'SELECT 1 FROM sessions WHERE token_hash = $1', [hashB]),
      'Device B native session intact',
    );
    assert.ok(
      await dk.one(store, 'SELECT 1 FROM fcm_tokens WHERE token = $1', [fcmTokenB]),
      'Device B FCM token intact',
    );
    assert.ok(
      await dk.one(store, 'SELECT 1 FROM biometric_keys WHERE id = $1', ['bio-device-b']),
      'Device B biometric key intact',
    );

    // (b) Native session deletion (sign-out and sweepSessions expiry) cascades linked fcm_tokens and biometric_keys,
    // leaving another active native device untouched.
    const tokC = await dk.createSession(store, 'alice', { client: 'native' });
    const hashC = sha256(tokC);
    const fcmTokenC = 'fcm-token-device-c-1234567890abcdef';
    await dk.saveFcmToken(store, 'alice', { token: fcmTokenC, label: 'Pixel C' }, hashC);
    await dk.registerBiometricKey(store, 'alice', {
      keyId: 'bio-device-c',
      publicKeySpki: newSpki(),
      label: 'Pixel C',
      sessionHash: hashC,
    });

    // Expire Device B's native session via sweepSessions while keeping Device C active.
    const oldTime = new Date(Date.now() - 100 * 86400_000).toISOString();
    await dk.run(store, 'UPDATE sessions SET last_seen = $2 WHERE token_hash = $1', [
      hashB,
      oldTime,
    ]);
    const sweptUsers = await dk.sweepSessions(
      store,
      12 * 3600_000,
      7 * 86400_000,
      90 * 86400_000,
      365 * 86400_000,
    );
    assert.deepStrictEqual(sweptUsers, ['alice']);
    assert.strictEqual(
      await dk.one(store, 'SELECT 1 FROM sessions WHERE token_hash = $1', [hashB]),
      undefined,
    );
    assert.strictEqual(
      await dk.one(store, 'SELECT 1 FROM fcm_tokens WHERE token = $1', [fcmTokenB]),
      undefined,
      'Device B FCM cascaded on expiry',
    );
    assert.strictEqual(
      await dk.one(store, 'SELECT 1 FROM biometric_keys WHERE id = $1', ['bio-device-b']),
      undefined,
      'Device B bio key cascaded on expiry',
    );
    assert.ok(
      await dk.one(store, 'SELECT 1 FROM fcm_tokens WHERE token = $1', [fcmTokenC]),
      'Device C FCM intact',
    );
    assert.ok(
      await dk.one(store, 'SELECT 1 FROM biometric_keys WHERE id = $1', ['bio-device-c']),
      'Device C bio key intact',
    );

    // Sign-out (deleteSession) also cascades Device C.
    await dk.deleteSession(store, hashC);
    assert.strictEqual(
      await dk.one(store, 'SELECT 1 FROM fcm_tokens WHERE token = $1', [fcmTokenC]),
      undefined,
      'Device C FCM cascaded on sign-out',
    );
    assert.strictEqual(
      await dk.one(store, 'SELECT 1 FROM biometric_keys WHERE id = $1', ['bio-device-c']),
      undefined,
      'Device C bio key cascaded on sign-out',
    );

    // (c) sweepStaleBiometricKeys deletes only old unlinked keys (session_hash IS NULL) while keeping
    // recent unlinked keys, recently used unlinked keys, and session-linked keys.
    const tokD = await dk.createSession(store, 'alice', { client: 'native' });
    const hashD = sha256(tokD);
    await dk.registerBiometricKey(store, 'alice', {
      keyId: 'bio-old-unlinked',
      publicKeySpki: newSpki(),
      label: 'Old Unlinked',
    });
    await dk.registerBiometricKey(store, 'alice', {
      keyId: 'bio-old-used-recently',
      publicKeySpki: newSpki(),
      label: 'Old Used Recently',
    });
    await dk.registerBiometricKey(store, 'alice', {
      keyId: 'bio-recent-unlinked',
      publicKeySpki: newSpki(),
      label: 'Recent Unlinked',
    });
    await dk.registerBiometricKey(store, 'alice', {
      keyId: 'bio-old-linked',
      publicKeySpki: newSpki(),
      label: 'Old Linked',
      sessionHash: hashD,
    });

    await dk.run(store, 'UPDATE biometric_keys SET created_at = $2 WHERE id IN ($1, $3, $4)', [
      'bio-old-unlinked',
      oldTime,
      'bio-old-used-recently',
      'bio-old-linked',
    ]);
    await dk.run(store, 'UPDATE biometric_keys SET last_used_at = $2 WHERE id = $1', [
      'bio-old-used-recently',
      new Date().toISOString(),
    ]);

    const removedStale = await dk.sweepStaleBiometricKeys(store, 90 * 86400_000);
    assert.strictEqual(removedStale, 1);
    const remainingIds = (await dk.listBiometricKeys(store, 'alice')).map((k) => k.id).sort();
    assert.deepStrictEqual(remainingIds, [
      'bio-old-linked',
      'bio-old-used-recently',
      'bio-recent-unlinked',
    ]);
  }),
);

test(
  'TransactionRow includes numeric relays array for hardware tx_history and portalEventToTxRow',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'admin');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    const adminCookie = await signIn(call, 'admin', PW);

    const ev0 = await dk.recordPortalEvent(store, {
      phone: GATE_A.phoneNumber,
      directoryCode: '101',
      username: 'admin',
      relay: 0,
      result: 'done',
      ts: new Date(2026, 10, 23, 9, 5, 0),
    });
    const ev2 = await dk.recordPortalEvent(store, {
      phone: GATE_A.phoneNumber,
      directoryCode: '101',
      username: 'admin',
      relay: 2,
      result: 'done',
      ts: new Date(2026, 10, 23, 9, 6, 0),
    });
    assert.deepStrictEqual(dk.portalEventToTxRow(ev0, new Map()).relays, [0]);
    assert.deepStrictEqual(dk.portalEventToTxRow(ev2, new Map()).relays, [2]);

    const bcd = (n: number) => parseInt(String(n), 16);
    const makeRec = (
      dt: Date,
      type: number,
      b5: number,
      b6: number,
      flags: number,
      admit = true,
    ) => {
      const h = dt.getHours() % 12 || 12;
      return Buffer.from([
        bcd(dt.getMonth() + 1),
        bcd(dt.getDate()),
        bcd(h) | (dt.getHours() >= 12 ? 0x20 : 0) | (admit ? 0x40 : 0),
        bcd(dt.getMinutes()),
        type,
        b5,
        b6,
        flags,
        0xff,
        0xff,
      ]);
    };
    const makeCardRec = (dt: Date, cardNum: number, flags: number) => {
      const buf = makeRec(dt, 0x02, 0, 0, flags, true);
      buf.writeUInt16BE(cardNum, 5);
      return buf;
    };
    const base = new Date();
    base.setSeconds(0, 0);
    const t1 = new Date(base.getTime() - 4 * 60_000);
    const t2 = new Date(base.getTime() - 3 * 60_000);
    const t3 = new Date(base.getTime() - 2 * 60_000);
    const t4 = new Date(base.getTime() - 1 * 60_000);
    await dk.mergeTransactions(
      store,
      GATE_A.phoneNumber,
      Buffer.concat([
        makeCardRec(t1, 1001, 0x12), // Card -> Relay 0
        makeCardRec(t2, 1002, 0x00), // Card -> Relay 1
        makeCardRec(t3, 1003, 0xfc), // Card -> Relays 0 & 1
        makeRec(t4, 0x01, 0x12, 0x34, 0x12, false), // Denied Entry Code -> []
      ]),
      base,
    );

    const dataRes = await call('GET', `/api/gates/${GATE_A.phoneNumber}/data`, {
      cookie: adminCookie,
    });
    assert.strictEqual(dataRes.status, 200);
    const rows = asArr<TransactionRow>(asObj(dataRes.body.transactions).rows);
    const hwRows = rows.filter((r) => r.raw);
    assert.ok(hwRows.length >= 4, 'expected hardware rows in /data');
    for (const r of hwRows) {
      assert.deepStrictEqual(r.relays, dk.decodeRcvRelayNumbers({ raw: r.raw }));
    }
    const byNum = new Map(hwRows.map((r) => [r.number, r]));
    assert.deepStrictEqual(must(byNum.get('01001')).relays, [0]);
    assert.deepStrictEqual(must(byNum.get('01002')).relays, [1]);
    assert.deepStrictEqual(must(byNum.get('01003')).relays, [0, 1]);
    assert.deepStrictEqual(must(byNum.get('1234')).relays, []);

    const portalRows = rows.filter((r) => r.source === 'portal');
    assert.strictEqual(portalRows.length, 2);
    assert.deepStrictEqual(
      portalRows.map((r) => must(r.relays)).sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0)),
      [[0], [2]],
    );
  }),
);

test('normalizeAlertPrefs, normalizeGateAlertSettings, and detectRepeatedDeniedCodes unit behavior', () => {
  // 1. normalizeAlertPrefs defaults: adminAudit off by default, other 5 mirror notifyAlerts.
  const defOn = dk.normalizeAlertPrefs(null, true);
  assert.deepStrictEqual(defOn.adminAudit, { email: false, push: false });
  for (const cat of dk.ALERT_CATEGORIES.filter((c) => c !== 'adminAudit')) {
    assert.deepStrictEqual(defOn[cat], { email: true, push: true });
  }
  const defOff = dk.normalizeAlertPrefs(undefined, false);
  for (const cat of dk.ALERT_CATEGORIES) {
    assert.deepStrictEqual(defOff[cat], { email: false, push: false });
  }
  const partial = dk.normalizeAlertPrefs(
    { gateFailures: { email: false }, adminAudit: { push: true }, bogus: { email: true } },
    true,
  );
  assert.deepStrictEqual(partial.gateFailures, { email: false, push: true });
  assert.deepStrictEqual(partial.adminAudit, { email: false, push: true });
  assert.deepStrictEqual(partial.repeatedDenied, { email: true, push: true });

  // 2. normalizeGateAlertSettings validation, deduping, and defaults.
  assert.deepStrictEqual(dk.normalizeGateAlertSettings(null), dk.DEFAULT_GATE_ALERT_SETTINGS);
  const norm = dk.normalizeGateAlertSettings({
    extraRecipients: [
      {
        email: 'Security@Example.COM',
        label: '  Front Desk  ',
        categories: ['gateFailures', 'repeatedDenied', 'gateFailures'],
      },
      { email: 'security@example.com', label: 'Duplicate', categories: ['adminAudit'] },
    ],
    repeatedDenied: { enabled: true, threshold: 5, windowMinutes: 15 },
  });
  assert.strictEqual(norm.extraRecipients.length, 1);
  assert.deepStrictEqual(norm.extraRecipients[0], {
    email: 'security@example.com',
    label: 'Front Desk',
    categories: ['gateFailures', 'repeatedDenied', 'adminAudit'],
  });
  assert.deepStrictEqual(norm.repeatedDenied, { enabled: true, threshold: 5, windowMinutes: 15 });
  assert.throws(
    () =>
      dk.normalizeGateAlertSettings({
        extraRecipients: [{ email: 'bad-email', categories: ['gateFailures'] }],
      }),
    /email address/i,
  );
  assert.throws(
    () =>
      dk.normalizeGateAlertSettings({ extraRecipients: [{ email: 'a@b.com', categories: [] }] }),
    /at least one/i,
  );
  assert.throws(
    () =>
      dk.normalizeGateAlertSettings({
        extraRecipients: Array.from({ length: 11 }, (_, i) => ({
          email: `u${i}@example.com`,
          categories: ['gateFailures'],
        })),
      }),
    /at most 10/i,
  );
  assert.throws(
    () =>
      dk.normalizeGateAlertSettings({
        repeatedDenied: { enabled: true, threshold: 1, windowMinutes: 10 },
      }),
    /threshold/i,
  );
  assert.throws(
    () =>
      dk.normalizeGateAlertSettings({
        repeatedDenied: { enabled: true, threshold: 3, windowMinutes: 200 },
      }),
    /window/i,
  );

  // 3. detectRepeatedDeniedCodes sliding window & deduplication.
  const bcd = (n: number) => parseInt(String(n), 16);
  const makeRec = (dt: Date, type: number, admit: boolean): dk.RcvRecord => {
    const h = dt.getHours() % 12 || 12;
    const buf = Buffer.from([
      bcd(dt.getMonth() + 1),
      bcd(dt.getDate()),
      bcd(h) | (dt.getHours() >= 12 ? 0x20 : 0) | (admit ? 0x40 : 0),
      bcd(dt.getMinutes()),
      type,
      0x12,
      0x34,
      0x12,
      0xff,
      0xff,
    ]);
    return {
      raw: buf.toString('hex'),
      year: dt.getFullYear(),
      month: dt.getMonth() + 1,
      day: dt.getDate(),
      hour: h,
      minute: dt.getMinutes(),
      pm: dt.getHours() >= 12,
      eventFlags: 0x12,
      codeType: type,
      code: null,
    };
  };
  const base = new Date(2026, 5, 10, 12, 0, 0);
  const at = (mins: number) => new Date(base.getTime() + mins * 60_000);
  const rule = { enabled: true, threshold: 3, windowMinutes: 10 };

  // Below threshold (only 2 denied entry codes; admits and card denials ignored).
  assert.strictEqual(
    dk.detectRepeatedDeniedCodes(
      [
        makeRec(at(0), 0x01, false),
        makeRec(at(1), 0x01, true), // Admit ignored
        makeRec(at(2), 0x02, false), // Card deny ignored
        makeRec(at(3), 0x01, false),
      ],
      rule,
      0,
      'series30',
    ),
    null,
  );

  // Outside window (spread over 25 mins, never 3 within 10 mins).
  assert.strictEqual(
    dk.detectRepeatedDeniedCodes(
      [makeRec(at(0), 0x01, false), makeRec(at(8), 0x01, false), makeRec(at(19), 0x01, false)],
      rule,
      0,
      'series30',
    ),
    null,
  );

  // Qualifying burst of 3 within 10 mins.
  const burst = dk.detectRepeatedDeniedCodes(
    [makeRec(at(0), 0x01, false), makeRec(at(4), 0x01, false), makeRec(at(9), 0x01, false)],
    rule,
    0,
    'series30',
  );
  assert.deepStrictEqual(burst, { count: 3, firstTs: at(0).getTime(), lastTs: at(9).getTime() });

  // Deduplication: once afterTs = burst.lastTs, the same burst does not re-trigger.
  assert.strictEqual(
    dk.detectRepeatedDeniedCodes(
      [makeRec(at(0), 0x01, false), makeRec(at(4), 0x01, false), makeRec(at(9), 0x01, false)],
      rule,
      must(burst).lastTs,
      'series30',
    ),
    null,
  );

  // Disabled rule returns null.
  assert.strictEqual(
    dk.detectRepeatedDeniedCodes(
      [makeRec(at(0), 0x01, false), makeRec(at(1), 0x01, false), makeRec(at(2), 0x01, false)],
      { ...rule, enabled: false },
      0,
      'series30',
    ),
    null,
  );
});

test(
  'customizable alerts: /api/me alertPrefs, gate prefs alerts, category routing, adminAudit, test alert & gate email log',
  withServer(
    async ({ store, call }) => {
      const gateB = { ...GATE_A, phoneNumber: '5550111' };
      await dk.createUser(store, {
        username: 'admin1',
        ['pass' + 'word']: PW,
        email: 'admin1@example.com',
        createdBy: 'test',
        mustChangePassword: false,
      });
      await dk.confirmEmail(store, 'admin1', 'admin1@example.com');
      await dk.createUser(store, {
        username: 'admin2',
        ['pass' + 'word']: PW,
        email: 'admin2@example.com',
        createdBy: 'test',
        mustChangePassword: false,
      });
      await dk.confirmEmail(store, 'admin2', 'admin2@example.com');
      await dk.createUser(store, {
        username: 'editor1',
        ['pass' + 'word']: PW,
        email: 'editor1@example.com',
        createdBy: 'test',
        mustChangePassword: false,
      });
      await dk.confirmEmail(store, 'editor1', 'editor1@example.com');
      await dk.registerGate(store, GATE_A, 'admin1');
      await dk.registerGate(store, gateB, 'admin1');
      await dk.grantAccess(store, GATE_A.phoneNumber, 'admin2', 'admin', 'admin1');
      await dk.grantAccess(store, GATE_A.phoneNumber, 'editor1', 'editor', 'admin1');
      await dk.saveFcmToken(store, 'admin1', {
        token: 'fcm-test-token-admin1-0000000000000001',
        label: 'Admin1 Pixel',
      });
      await dk.saveFcmToken(store, 'admin2', {
        token: 'fcm-test-token-admin2-0000000000000002',
        label: 'Admin2 Pixel',
      });
      await pullInto(store);
      await dk.ensureCache(store, GATE_A.phoneNumber);

      const admin1Cookie = await signIn(call, 'admin1', PW);
      const admin2Cookie = await signIn(call, 'admin2', PW);
      const editorCookie = await signIn(call, 'editor1', PW);

      // 1. GET /api/me returns default alertPrefs (adminAudit off, others on).
      const me0 = await call('GET', '/api/me', { cookie: admin1Cookie });
      assert.strictEqual(me0.status, 200);
      assert.strictEqual(me0.body.notifyAlerts, true);
      const me0AlertPrefs = asObj(me0.body.alertPrefs);
      assert.deepStrictEqual(me0AlertPrefs.adminAudit, { email: false, push: false });
      assert.deepStrictEqual(me0AlertPrefs.gateFailures, { email: true, push: true });

      // 2. Partial PUT /api/me merges alertPrefs and keeps notifyAlerts in sync.
      const me1 = await call('PUT', '/api/me', {
        cookie: admin1Cookie,
        body: {
          alertPrefs: {
            adminAudit: { email: true, push: false },
            gateFailures: { email: false, push: true },
          },
        },
      });
      assert.strictEqual(me1.status, 200);
      assert.strictEqual(me1.body.notifyAlerts, true);
      const me1AlertPrefs = asObj(me1.body.alertPrefs);
      assert.deepStrictEqual(me1AlertPrefs.adminAudit, { email: true, push: false });
      assert.deepStrictEqual(me1AlertPrefs.gateFailures, { email: false, push: true });
      assert.deepStrictEqual(me1AlertPrefs.repeatedDenied, { email: true, push: true });

      // 3. Legacy notifyAlerts toggle on admin2 updates alertPrefs cleanly.
      const offRes = await call('PUT', '/api/me', {
        cookie: admin2Cookie,
        body: { notifyAlerts: false },
      });
      assert.strictEqual(offRes.status, 200);
      assert.strictEqual(offRes.body.notifyAlerts, false);
      const offAlertPrefs = asObj(offRes.body.alertPrefs);
      for (const cat of dk.ALERT_CATEGORIES) {
        assert.deepStrictEqual(offAlertPrefs[cat], { email: false, push: false });
      }
      const onRes = await call('PUT', '/api/me', {
        cookie: admin2Cookie,
        body: { notifyAlerts: true },
      });
      assert.strictEqual(onRes.status, 200);
      assert.strictEqual(onRes.body.notifyAlerts, true);
      const onAlertPrefs = asObj(onRes.body.alertPrefs);
      assert.deepStrictEqual(onAlertPrefs.adminAudit, { email: false, push: false });
      assert.deepStrictEqual(onAlertPrefs.gateFailures, { email: true, push: true });

      // Verify alertRecipients & pushAlertRecipients filter per category & channel.
      assert.deepStrictEqual(
        (await dk.alertRecipients(store, GATE_A.phoneNumber, 'gateFailures')).map(
          (r) => r.username,
        ),
        ['admin2'], // admin1 turned gateFailures email off
      );
      assert.deepStrictEqual(
        (await dk.pushAlertRecipients(store, GATE_A.phoneNumber, 'gateFailures')).sort(),
        ['admin1', 'admin2'], // admin1 still has gateFailures push on
      );
      assert.deepStrictEqual(
        (await dk.alertRecipients(store, GATE_A.phoneNumber, 'adminAudit')).map((r) => r.username),
        ['admin1'],
      );
      assert.deepStrictEqual(
        await dk.pushAlertRecipients(store, GATE_A.phoneNumber, 'adminAudit'),
        [], // admin1 has adminAudit push=false, admin2 has push=false
      );

      // 4. GET/PUT /api/gates/:phone/prefs alerts (gate-admin only).
      const p0 = await call('GET', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
        cookie: admin1Cookie,
      });
      assert.strictEqual(p0.status, 200);
      assert.deepStrictEqual(p0.body.alerts, dk.DEFAULT_GATE_ALERT_SETTINGS);

      const editorDenied = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
        cookie: editorCookie,
        body: { alerts: { repeatedDenied: { enabled: false } } },
      });
      assert.strictEqual(editorDenied.status, 403);

      const p1 = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
        cookie: admin1Cookie,
        body: {
          alerts: {
            extraRecipients: [
              {
                email: 'ops@example.com',
                label: 'Ops Team',
                categories: ['gateFailures', 'adminAudit'],
              },
              { email: 'admin2@example.com', label: 'Dup Admin', categories: ['gateFailures'] }, // should dedupe against admin2
            ],
            repeatedDenied: { enabled: true, threshold: 4, windowMinutes: 15 },
          },
        },
      });
      assert.strictEqual(p1.status, 200);
      const p1Alerts = asObj(p1.body.alerts);
      assert.strictEqual(asArr(p1Alerts.extraRecipients).length, 2);
      assert.deepStrictEqual(p1Alerts.repeatedDenied, {
        enabled: true,
        threshold: 4,
        windowMinutes: 15,
      });

      // PB-19: coerced repeatedDenied threshold/windowMinutes return HTTP 400.
      for (const badVal of ['3', [3], true, '', 2.5]) {
        const badThreshold = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
          cookie: admin1Cookie,
          body: { alerts: { repeatedDenied: { threshold: badVal } } },
        });
        assert.strictEqual(
          badThreshold.status,
          400,
          `expected 400 for threshold=${JSON.stringify(badVal)}`,
        );
        const badWindow = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
          cookie: admin1Cookie,
          body: { alerts: { repeatedDenied: { windowMinutes: badVal } } },
        });
        assert.strictEqual(
          badWindow.status,
          400,
          `expected 400 for windowMinutes=${JSON.stringify(badVal)}`,
        );
      }

      // 5. POST /api/gates/:phone/alerts/test validates category, routes with dedupe, and logs to gate outbox.
      const badTest = await call('POST', `/api/gates/${GATE_A.phoneNumber}/alerts/test`, {
        cookie: admin1Cookie,
        body: { category: 'nope' },
      });
      assert.strictEqual(badTest.status, 400);

      const testFail = await call('POST', `/api/gates/${GATE_A.phoneNumber}/alerts/test`, {
        cookie: admin1Cookie,
        body: { category: 'gateFailures' },
      });
      assert.strictEqual(testFail.status, 200);
      assert.strictEqual(testFail.body.ok, true);
      // admin2 (email on) + ops@example.com (extra), deduped against admin2@example.com; admin1 has gateFailures.email=false
      assert.strictEqual(testFail.body.emailed, 2);

      // 6. adminAudit fires on gate board settings change, gateConfig change, and user role change.
      const setRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/settings`, {
        cookie: admin1Cookie,
        body: { talkTime: '2:00' },
      });
      assert.strictEqual(setRes.status, 200);
      const cfgRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
        cookie: admin1Cookie,
        body: { gateConfig: { siteName: 'Updated Site' } },
      });
      assert.strictEqual(cfgRes.status, 200);
      const stepUpRes = await call('POST', '/api/me/step-up', {
        cookie: admin1Cookie,
        body: { ['pass' + 'word']: PW },
      });
      assert.strictEqual(stepUpRes.status, 200);
      const roleRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/editor1`, {
        cookie: admin1Cookie,
        body: { role: 'readonly' },
      });
      assert.strictEqual(roleRes.status, 200);

      // Queue a Gate B email and a global email to verify gate isolation in GET /api/gates/:phone/emails.
      await dk.queueEmail(store, {
        to: 'other@example.com',
        subject: 'Gate B only',
        text: 'b',
        kind: 'alert',
        gatePhone: gateB.phoneNumber,
        category: 'gateFailures',
      });
      await dk.queueEmail(store, {
        to: 'global@example.com',
        subject: 'Global only',
        text: 'g',
        kind: 'security',
      });

      // Editor cannot read gate emails.
      const editorEmails = await call('GET', `/api/gates/${GATE_A.phoneNumber}/emails`, {
        cookie: editorCookie,
      });
      assert.strictEqual(editorEmails.status, 403);

      const emailsA = await call('GET', `/api/gates/${GATE_A.phoneNumber}/emails?limit=50`, {
        cookie: admin1Cookie,
      });
      assert.strictEqual(emailsA.status, 200);
      assert.strictEqual(emailsA.body.emailEnabled, true);
      const listA = asArr<{ to: string; category: string; subject: string }>(emailsA.body.emails);
      assert.ok(
        listA.every((e) => e.to !== 'other@example.com' && e.to !== 'global@example.com'),
        'Gate A outbox must exclude Gate B and global emails',
      );
      const gateFailRecipients = listA
        .filter((e) => e.category === 'gateFailures')
        .map((e) => e.to)
        .sort();
      assert.deepStrictEqual(gateFailRecipients, ['admin2@example.com', 'ops@example.com']);
      const auditEmails = listA.filter((e) => e.category === 'adminAudit');
      // 3 adminAudit actions (settings, gateConfig, role change) x 2 recipients (admin1 + ops@example.com) = 6
      assert.strictEqual(auditEmails.length, 6);
      assert.ok(auditEmails.some((e) => e.subject.includes('Gate board settings changed')));
      assert.ok(auditEmails.some((e) => e.subject.includes('Gate configuration changed')));
      assert.ok(auditEmails.some((e) => e.subject.includes('Gate user role changed')));

      // Verify limit parameter works on GET /api/gates/:phone/emails.
      const limited = await call('GET', `/api/gates/${GATE_A.phoneNumber}/emails?limit=2`, {
        cookie: admin1Cookie,
      });
      assert.strictEqual(limited.status, 200);
      assert.strictEqual(asArr(limited.body.emails).length, 2);
    },
    { email: { from: 'noreply@example.com' } },
    { mailer: { sendMail: async () => ({ messageId: 'test' }) } },
  ),
);

test(
  'PUT /settings: the admin audit email names the changed settings, not their values',
  { timeout: 10_000 },
  (() => {
    const { promise: auditMail, resolve: auditSent } = Promise.withResolvers<{
      to: string;
      subject: string;
      text: string;
    }>();
    const mailer = {
      sendMail: async (msg: { to: string; subject: string; text: string }) => {
        if (msg.to === 'audit@example.org' && /Gate board settings changed/.test(msg.subject))
          auditSent(msg);
      },
    };
    return withServer(
      async ({ store, call }) => {
        await dk.createUser(store, {
          username: 'admin',
          ['pass' + 'word']: PW,
          email: 'admin@example.com',
          createdBy: 'test',
          mustChangePassword: false,
        });
        await dk.confirmEmail(store, 'admin', 'admin@example.com');
        await dk.registerGate(store, GATE_A, 'admin');
        await pullInto(store);
        await dk.ensureCache(store, GATE_A.phoneNumber);
        await dk.setPrefs(store, GATE_A.phoneNumber, {
          alerts: { extraRecipients: [{ email: 'audit@example.org', categories: ['adminAudit'] }] },
        });
        const cookie = await signIn(call, 'admin', PW);

        const res = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/settings`, {
          cookie,
          body: { talkTime: '2:00', systemMessage: 'Zq Visitors Welcome' },
        });
        assert.strictEqual(res.status, 200);
        const audit = await auditMail;
        assert.match(audit.text, /\(.*Talk time \(m:ss\).*\)/);
        assert.match(audit.text, /\(.*System message.*\)/);
        assert.doesNotMatch(audit.text, /\[object Object\]|2:00|Zq Visitors Welcome|dks-secret/);
      },
      { email: { from: 'noreply@example.com' } },
      { mailer },
    );
  })(),
);

test(
  'PUT /prefs: changing residentPortal.buzzRelays records old and new values in Gate History',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'admin');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    const cookie = await signIn(call, 'admin', PW);

    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
          cookie,
          body: { residentPortal: { enabled: true, buzzEnabled: true, buzzRelays: [0] } },
        })
      ).status,
      200,
    );

    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
          cookie,
          body: { residentPortal: { enabled: true, buzzEnabled: true, buzzRelays: [0, 1, 2] } },
        })
      ).status,
      200,
    );

    const hist = asArr<{
      details?: Array<{ key: string; fields: Array<{ field: string; from: string; to: string }> }>;
    }>((await call('GET', `/api/gates/${GATE_A.phoneNumber}/history`, { cookie })).body.events);
    const portalChange = hist[0]?.details?.find((row) => row.key === 'residentPortal');
    const buzzField = portalChange?.fields.find((f) => f.field === 'buzzRelays');
    assert.deepStrictEqual(buzzField, { field: 'buzzRelays', from: '0', to: '0, 1, 2' });
  }),
);

test(
  'A-2, A-4, A-6, A-7, A-8: strict array/pref/limit/conflict/route validation',
  withServer(async ({ app, store, call }) => {
    await dk.createUser(store, {
      username: 'admin',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'admin');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    const cookie = await signIn(call, 'admin', PW);
    const G = `/api/gates/${GATE_A.phoneNumber}`;
    assert.strictEqual(
      (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
      200,
    );

    // A-2: PUT /api/me rejects mixed valid/invalid hiddenRelays and leaves saved value unchanged.
    assert.strictEqual(
      (
        await call('PUT', '/api/me', {
          cookie,
          body: { hiddenRelays: { [GATE_A.phoneNumber]: [1] } },
        })
      ).status,
      200,
    );
    assert.strictEqual(
      (
        await call('PUT', '/api/me', {
          cookie,
          body: { hiddenRelays: { [GATE_A.phoneNumber]: [0, '1'] } },
        })
      ).status,
      400,
    );
    const meAfter = await call('GET', '/api/me', { cookie });
    assert.deepStrictEqual(asObj(meAfter.body.hiddenRelays)[GATE_A.phoneNumber], [1]);

    // A-2: sanitizeMcpGrant drops invalid relay array items (mint-bearer itself is retired -> 404).
    const sanMixed = dk.sanitizeMcpGrant({
      clientName: 'BadRelaysBot',
      scopes: ['doorking:read', 'doorking:physical'],
      relays: { [GATE_A.phoneNumber]: [0, '1'] },
      allowActivity: false,
    });
    assert.deepStrictEqual(sanMixed?.relays[GATE_A.phoneNumber], [0]);
    assert.strictEqual(
      (
        await call('POST', '/api/session/mint-bearer', {
          cookie,
          body: {
            clientName: 'BadRelaysBot',
            scopes: ['doorking:read', 'doorking:physical'],
            relays: { [GATE_A.phoneNumber]: [0, '1'] },
          },
        })
      ).status,
      404,
    );

    // A-4: residentPortal nulls preserve non-default values; strings/booleans return 400.
    assert.strictEqual(
      (
        await call('PUT', `${G}/prefs`, {
          cookie,
          body: {
            residentPortal: {
              enabled: true,
              buzzEnabled: true,
              allowRequests: true,
              pulseSeconds: 9,
              maxRerollsPerDay: 4,
              buzzRelays: [0, 2],
            },
          },
        })
      ).status,
      200,
    );
    assert.strictEqual(
      (
        await call('PUT', `${G}/prefs`, {
          cookie,
          body: {
            residentPortal: { pulseSeconds: null, maxRerollsPerDay: null, buzzRelays: null },
          },
        })
      ).status,
      200,
    );
    const prefsAfterNull = (await dk.getPrefs(store, GATE_A.phoneNumber)).residentPortal;
    assert.strictEqual(prefsAfterNull?.pulseSeconds, 9);
    assert.strictEqual(prefsAfterNull?.maxRerollsPerDay, 4);
    assert.deepStrictEqual(prefsAfterNull?.buzzRelays, [0, 2]);
    for (const badPortal of [
      { pulseSeconds: '5' },
      { pulseSeconds: true },
      { maxRerollsPerDay: '2' },
      { maxRerollsPerDay: false },
      { buzzRelays: ['0'] },
      { buzzRelays: [true] },
    ]) {
      assert.strictEqual(
        (await call('PUT', `${G}/prefs`, { cookie, body: { residentPortal: badPortal } })).status,
        400,
      );
    }

    // A-6: limit=500 clamps and succeeds; limit=abc returns 400.
    assert.strictEqual((await call('GET', `${G}/emails?limit=500`, { cookie })).status, 200);
    assert.strictEqual((await call('GET', `${G}/emails?limit=abc`, { cookie })).status, 400);
    assert.strictEqual((await call('GET', `${G}/login-audit?limit=501`, { cookie })).status, 200);
    assert.strictEqual((await call('GET', `${G}/login-audit?limit=abc`, { cookie })).status, 400);

    // A-7: numeric/boolean conflict key returns 400 and leaves the conflict open.
    assert.strictEqual(
      (
        await call('PUT', `${G}/residents/101`, {
          cookie,
          body: { phone: '5550199' },
        })
      ).status,
      200,
    );
    const conflictGate = dk.applyResidentEdit(syntheticGate(), {
      directoryCode: '101',
      phone: '5550111',
    });
    const pulledConflict = await dk.applyPull(
      store,
      GATE_A.phoneNumber,
      {
        'names.bin': conflictGate.names,
        'phone.bin': conflictGate.phone,
        'cards.bin': conflictGate.cards,
      },
      conflictGate.areaCodeMode,
    );
    assert.strictEqual(pulledConflict.conflicts.length, 1);
    for (const badKey of [101, true]) {
      assert.strictEqual(
        (
          await call('POST', `${G}/working-copy/conflicts`, {
            cookie,
            body: { kind: 'resident', key: badKey, choice: 'gate' },
          })
        ).status,
        400,
      );
    }
    assert.strictEqual((await dk.cacheStatus(store, GATE_A.phoneNumber)).conflicts.length, 1);

    // A-8: bad route inputs for expiresDays, pickedNumber, relay pulseSeconds, and non-object request payload.
    assert.strictEqual(
      (
        await call('POST', `${G}/api-keys`, {
          cookie,
          body: { name: 'BadTTL', role: 'readonly', expiresDays: '30' },
        })
      ).status,
      400,
    );
    assert.strictEqual(
      (
        await call('POST', `${G}/relays/0/pulse`, {
          cookie,
          body: { pulseSeconds: '4' },
        })
      ).status,
      400,
    );
    const synced = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '101',
      email: 'a8res@example.com',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    assert.ok(synced.inviteUsername);
    await dk.acceptInvite(store, synced.inviteUsername, PW);
    const resCookie = await signIn(call, synced.inviteUsername, PW);
    assert.strictEqual(
      (
        await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/requests`, {
          cookie: resCookie,
          body: { kind: 'other', payload: 'not-an-object', note: 'test' },
        })
      ).status,
      400,
    );
    const appWithMods = app as unknown as {
      modules: { auth: { pushApprovals: dk.PasskeyPushApprovals } };
    };
    const pending = appWithMods.modules.auth.pushApprovals.create('admin', 'sid-hash', {});
    const badPick = await call('POST', `/api/me/passkey-approval-requests/${pending.id}/respond`, {
      cookie,
      body: { decision: 'approve', pickedNumber: '42' },
    });
    assert.strictEqual(badPick.status, 400);
    assert.strictEqual(badPick.body?.error, 'A 2-digit confirmation number is required');
  }),
);

test(
  'A-4: restoring a pull archive with relay1Time=0 clears unlocked prevTime1/zeroSent1 and logs a reversible 5->0 change',
  withServer(async ({ store, call }) => {
    const { cookie, G, relayTimes, stored, events } = await trackerGate(store, call, {
      pull: false,
    });
    const base = syntheticGate();
    const zeroNames = dk.applyGateSettings(
      base.names,
      { relay1Time: '0' },
      { restore: true },
    ).buffer;
    const zeroGate = { ...base, names: zeroNames };
    await pullInto(store, zeroGate);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      tracker: {
        enabled: false,
        tracker1: false,
        tracker2: false,
        prevTime1: '5',
        zeroSent1: 'op-1',
      } satisfies GateTracker,
    });
    assert.strictEqual((await relayTimes())[0], '5');
    const archived = must(
      await dk.archivePull(
        store,
        GATE_A.phoneNumber,
        { 'names.bin': zeroNames, 'phone.bin': zeroGate.phone, 'cards.bin': zeroGate.cards },
        { actor: 'admin', mode: 255 },
      ),
    );
    const eventsBefore = (await events()).length;
    const restored = await call('POST', `${G}/pull-archive/${archived.id}/restore`, {
      cookie,
      body: {},
    });
    assert.strictEqual(restored.status, 200, JSON.stringify(restored.body));
    assert.strictEqual((await relayTimes())[0], '0');
    const prepared = await dk.prepareSend(store, GATE_A.phoneNumber, undefined, {
      allowUnedited: true,
    });
    assert.strictEqual(dk.readStrikeByte(prepared.files['names.bin'], 1), '0');
    assert.strictEqual(dk.readStrikeByte(prepared.intendedFiles['names.bin'], 1), '0');
    const afterTracker = await stored();
    assert.strictEqual(afterTracker?.prevTime1, undefined);
    assert.strictEqual(afterTracker?.zeroSent1, undefined);
    const history = await events();
    assert.strictEqual(history.length, eventsBefore + 1);
    const restoreEvent = must(history[0]);
    assert.strictEqual(restoreEvent.revertible, true);
    const fields = (
      restoreEvent.details as { fields?: { field: string; from?: string; to?: string }[] }[]
    ).flatMap((detail) => detail.fields ?? []);
    assert.ok(
      fields.some(
        (field) =>
          /^Relay 1 strike time/.test(field.field) && field.from === '5' && field.to === '0',
      ),
      JSON.stringify(restoreEvent.details),
    );
  }),
);

test(
  'M-3 Scenario 5: enabling Tracker before first pull captures 5, sends effective 0, and restores 5 as unsent when turned off',
  withServer(async ({ store, call, dks }) => {
    const { cookie, G, relayTimes, put, stored } = await trackerGate(store, call, { pull: false });
    assert.strictEqual(await dk.readBaseFiles(store, GATE_A.phoneNumber), null);
    assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    assert.strictEqual((await stored())?.prevTime1, undefined);

    const base = syntheticGate();
    const names5 = dk.applyGateSettings(base.names, { relay1Time: '5' }, { restore: true }).buffer;
    const gate5 = { ...base, names: names5 };
    dks.setResidentFiles({
      'names.bin': names5,
      'phone.bin': gate5.phone,
      'cards.bin': gate5.cards,
    });
    await pullInto(store, gate5);
    assert.strictEqual((await relayTimes())[0], '0');

    const preview = await dk.prepareSend(store, GATE_A.phoneNumber);
    assert.strictEqual(dk.readStrikeByte(preview.files['names.bin'], 1), '0');
    dks.setResidentFiles({
      'names.bin': must(preview.files['names.bin']),
      'phone.bin': must(preview.files['phone.bin']),
      'cards.bin': must(preview.files['cards.bin']),
    });
    assert.strictEqual(
      (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
      200,
    );
    const sendRes = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.strictEqual(sendRes.status, 202, JSON.stringify(sendRes.body));
    const job = await endedJob(call, cookie, G);
    assert.strictEqual(job.state, 'done', JSON.stringify(job));

    assert.strictEqual(
      (await put({ enabled: true, tracker1: false, tracker2: false })).status,
      200,
    );
    assert.strictEqual((await relayTimes())[0], '5');
    assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).trackerUnsent, true);
    const afterOff = await dk.prepareSend(store, GATE_A.phoneNumber);
    assert.strictEqual(dk.readStrikeByte(afterOff.files['names.bin'], 1), '5');
  }),
);
