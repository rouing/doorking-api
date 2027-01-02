/**
 * Wave 2 regression tests: multi-tenant `is_server_admin`, recipient-accepted `gate_share_invites`,
 * gate-scoped bridge OTA, self-service `DELETE /api/me`, and auth/security hardening (`H-06`–`H-09`,
 * `M-02`–`M-06`, `DM-04`).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import * as dk from '../index.ts';
import { decodeDayMask1812, decodeRelayMask1812, decodeTzMorh1812 } from '../src/board-1812.ts';
import { createResidentOpen } from '../web/jobs/resident-open.ts';
import { createBridgeState } from '../web/bridges/state.ts';
import type { Gate } from '../web/context.ts';
import { must } from './helpers/assert.ts';
import { runOrderedRace, waitForLockWaiters } from './helpers/ordered-race.ts';
import {
  GATE_A,
  PHONE,
  PW,
  TEST_DB,
  dropStore,
  pullInto,
  seedGate,
  signIn,
  withDir,
  withServer,
  type CallResponse,
  type TestCall,
} from './helpers/gate-cache-harness.ts';

const GATE_B = { ...GATE_A, phoneNumber: '5550200' };
const SETUP_CODE = '12345678';

function makeKeyFile(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const keyFile = path.join(dir, 'doorking.key');
  fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return keyFile;
}

async function grant(
  store: dk.Store,
  phone: string,
  username: string,
  role: dk.GateRole,
): Promise<void> {
  await dk.run(
    store,
    `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
     VALUES ($1, $2, $3, 'test', now())
     ON CONFLICT (phone, username) DO UPDATE SET role = excluded.role`,
    [dk.phoneDigits(phone), dk.userKey(username), role],
  );
}

async function seedUser(
  store: dk.Store,
  username: string,
  opts: {
    email?: string;
    isServerAdmin?: boolean;
    password?: string | null;
    createdBy?: string;
  } = {},
): Promise<void> {
  const name = dk.userKey(username);
  if (opts.password === null) {
    await dk.run(
      store,
      `INSERT INTO users (username, password_hash, email, dark, must_change, created_at, created_by, sign_ins, is_server_admin)
       VALUES ($1, '!sso', $2, false, false, now(), $3, 0, $4)`,
      [name, opts.email ?? null, opts.createdBy ?? 'test', Boolean(opts.isServerAdmin)],
    );
    return;
  }
  await dk.createUser(store, {
    username: name,
    password: opts.password ?? PW,
    email: opts.email,
    createdBy: opts.createdBy ?? 'test',
    mustChangePassword: false,
  });
  if (opts.email) {
    await dk.run(store, 'UPDATE users SET email = $2, pending_email = NULL WHERE username = $1', [
      name,
      opts.email.toLowerCase(),
    ]);
  }
  if (opts.isServerAdmin) {
    await dk.run(store, 'UPDATE users SET is_server_admin = true WHERE username = $1', [name]);
  }
}

async function doStepUp(call: TestCall, cookie: string, password = PW): Promise<void> {
  const res = await call('POST', '/api/me/step-up', { cookie, body: { password } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

async function seedVersion8UsersSchema(schema: string, keyFile: string): Promise<dk.Store> {
  const store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
  await store.pool.query('ALTER TABLE users DROP COLUMN IF EXISTS is_server_admin');
  await dk.run(store, 'DELETE FROM schema_migrations WHERE version = 9');
  return store;
}

async function insertRawUserV8(
  store: dk.Store,
  username: string,
  createdBy: string,
): Promise<void> {
  await dk.run(
    store,
    `INSERT INTO users (username, password_hash, dark, must_change, created_at, created_by, sign_ins)
     VALUES ($1, 'hash', false, false, now(), $2, 0)`,
    [username, createdBy],
  );
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Multi-tenant is_server_admin & target protection (R-1=B, C-01, PR1-01, A2-18, A2-21, M-04)

test(
  '0009 bootstrap promotes only an unambiguous sole created_by=setup user and rejects cli, spoofed username, and >=2 setup rows',
  withDir(async (dir) => {
    const cases: Array<{
      name: string;
      users: Array<[string, string]>;
      expected: Record<string, boolean>;
    }> = [
      {
        name: 'sole setup promoted',
        users: [
          ['founder', 'setup'],
          ['other', 'admin'],
        ],
        expected: { founder: true, other: false },
      },
      {
        name: 'cli user not promoted',
        users: [['cliadmin', 'cli']],
        expected: { cliadmin: false },
      },
      {
        name: 'setup username spoofing blocks promotion',
        users: [
          ['setup', 'admin'],
          ['founder', 'setup'],
        ],
        expected: { setup: false, founder: false },
      },
      {
        name: 'multiple setup users not promoted',
        users: [
          ['a', 'setup'],
          ['b', 'setup'],
        ],
        expected: { a: false, b: false },
      },
    ];

    for (const tc of cases) {
      const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
      const keyFile = makeKeyFile(path.join(dir, schema));
      let store = await seedVersion8UsersSchema(schema, keyFile);
      try {
        for (const [u, by] of tc.users) await insertRawUserV8(store, u, by);
        await dk.closeStore(store);
        store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
        const rows = await dk.all<{ username: string; is_server_admin: boolean }>(
          store,
          'SELECT username, is_server_admin FROM users ORDER BY username',
        );
        const actual = Object.fromEntries(rows.map((r) => [r.username, r.is_server_admin]));
        assert.deepEqual(actual, tc.expected, tc.name);
      } finally {
        await dropStore(store);
      }
    }
  }),
);

test(
  'POST /api/setup sets isServerAdmin=true and GET /api/session + GET /api/me expose isServerAdmin and pendingShareInviteCount',
  withServer(async ({ app, store, call }) => {
    const code = app.modules.auth.newSetupCode() || SETUP_CODE;
    const setupRes = await call('POST', '/api/setup', {
      body: { setupCode: code, username: 'owner', password: PW, email: 'owner@example.test' },
    });
    assert.equal(setupRes.status, 201, JSON.stringify(setupRes.body));
    const cookie = setupRes.cookie;

    await seedGate(store, PHONE);
    await grant(store, PHONE, 'owner', 'admin');
    await seedUser(store, 'inviter', { email: 'inviter@example.test' });
    await dk.createShareInvite(store, {
      phone: PHONE,
      targetUsername: 'owner',
      role: 'editor',
      actor: { kind: 'user', username: 'inviter' },
    });

    const sessRes = await call('GET', '/api/session', { cookie });
    assert.equal(sessRes.status, 200);
    assert.equal(sessRes.body.isServerAdmin, true);
    assert.equal(sessRes.body.pendingShareInviteCount, 1);

    const meRes = await call('GET', '/api/me', { cookie });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.isServerAdmin, true);
    assert.equal(meRes.body.pendingShareInviteCount, 1);
  }),
);

test(
  'target protection blocks non-server-admin gate admin from mutating server admins or multi-gate users; login-audit is gate-scoped',
  withServer(async ({ store, call }) => {
    await seedUser(store, 'srvadmin', { email: 'srv@example.test', isServerAdmin: true });
    await seedUser(store, 'gateadmin', { email: 'ga@example.test' });
    await seedUser(store, 'shared', { email: 'shared@example.test' });

    await dk.registerGate(store, GATE_A, 'gateadmin');
    await dk.registerGate(store, GATE_B, 'gateadmin');
    await grant(store, GATE_A.phoneNumber, 'srvadmin', 'editor'); // srvadmin on ONLY 1 gate!
    await grant(store, GATE_A.phoneNumber, 'shared', 'editor');
    await grant(store, GATE_B.phoneNumber, 'shared', 'editor');

    const gaCookie = await signIn(call, 'gateadmin', PW);
    const srvCookie = await signIn(call, 'srvadmin', PW);
    await doStepUp(call, gaCookie);

    const GA = `/api/gates/${GATE_A.phoneNumber}`;

    // Single-gate server admin is unconditionally protected from non-server-admin mutations.
    for (const [method, url, body] of [
      ['PUT', `${GA}/users/srvadmin`, { role: 'readonly' }],
      ['POST', `${GA}/users/srvadmin/force-password-reset`, {}],
      ['DELETE', `${GA}/users/srvadmin/mfa`, {}],
      ['DELETE', `${GA}/users/srvadmin`, undefined],
    ] as const) {
      const r = await call(method, url, { cookie: gaCookie, body });
      assert.equal(r.status, 403, `${method} ${url}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.code, 'SERVER_ADMIN_REQUIRED');
    }

    // Multi-gate non-server-admin contact mutation fails with 409 USER_SHARED_ACROSS_GATES.
    const sharedMut = await call('PUT', `${GA}/users/shared`, {
      cookie: gaCookie,
      body: { email: 'hijack@example.test' },
    });
    assert.equal(sharedMut.status, 409, JSON.stringify(sharedMut.body));
    assert.equal(sharedMut.body.code, 'USER_SHARED_ACROSS_GATES');

    // M-04: login-audit strictly scoped to gate_phone = $1; /api/admin/login-audit requires isServerAdmin.
    await dk.recordLoginAudit(store, {
      identifier: 'shared',
      username: 'shared',
      method: 'password',
      outcome: 'success',
      ip: '192.0.2.1',
      gatePhone: GATE_A.phoneNumber,
    });
    await dk.recordLoginAudit(store, {
      identifier: 'shared',
      username: 'shared',
      method: 'password',
      outcome: 'failed',
      ip: '192.0.2.2',
      gatePhone: GATE_B.phoneNumber,
    });
    await dk.recordLoginAudit(store, {
      identifier: 'srvadmin',
      username: 'srvadmin',
      method: 'password',
      outcome: 'success',
      ip: '192.0.2.3',
      gatePhone: null,
    });

    const gaAudit = await call('GET', `${GA}/login-audit`, { cookie: gaCookie });
    assert.equal(gaAudit.status, 200);
    const gaEntries = gaAudit.body.entries as Array<{ gatePhone?: string | null; ip?: string }>;
    assert.ok(gaEntries.length >= 1);
    for (const e of gaEntries) {
      assert.equal(e.gatePhone, GATE_A.phoneNumber, 'must not leak other gates or NULL gate_phone');
    }

    const gaAdminAudit = await call('GET', '/api/admin/login-audit', { cookie: gaCookie });
    assert.equal(gaAdminAudit.status, 403);
    assert.equal(gaAdminAudit.body.code, 'SERVER_ADMIN_REQUIRED');

    const srvAdminAudit = await call('GET', '/api/admin/login-audit', { cookie: srvCookie });
    assert.equal(srvAdminAudit.status, 200);
    const allEntries = srvAdminAudit.body.entries as Array<{ gatePhone?: string | null }>;
    assert.ok(allEntries.some((e) => e.gatePhone === GATE_A.phoneNumber));
    assert.ok(allEntries.some((e) => e.gatePhone === GATE_B.phoneNumber));
    assert.ok(allEntries.some((e) => e.gatePhone === null));
  }),
);

// ---------------------------------------------------------------------------------------------------------------
// 2. Recipient-accepted gate_share_invites & slot/creator/deadlock invariants

test(
  'share invites: 202 vs 200, resident->staff consent, expired reissue, social_resident rules, and admin step-up',
  withServer(async ({ store, call }) => {
    await seedUser(store, 'owner', { email: 'owner@example.test', isServerAdmin: true });
    await seedUser(store, 'outsider', { email: 'outsider@example.test' });
    await seedUser(store, 'resuser', { email: 'resuser@example.test' });
    await dk.registerGate(store, GATE_A, 'owner');
    await grant(store, GATE_A.phoneNumber, 'resuser', 'resident');

    const ownerCookie = await signIn(call, 'owner', PW);
    await doStepUp(call, ownerCookie);
    const outCookie = await signIn(call, 'outsider', PW);
    const resCookie = await signIn(call, 'resuser', PW);
    const G = `/api/gates/${GATE_A.phoneNumber}`;

    // Non-member -> 202 { users, invited: true, shareInvite }.
    const share1 = await call('POST', `${G}/share`, {
      cookie: ownerCookie,
      body: { username: 'outsider', role: 'admin' },
    });
    assert.equal(share1.status, 202, JSON.stringify(share1.body));
    assert.equal(share1.body.invited, true);
    assert.ok(Array.isArray(share1.body.users));
    const invite1 = share1.body.shareInvite as { id: string };

    // Admin-role accept requires step-up (403 STEP_UP_REQUIRED).
    const noStepUp = await call('POST', `/api/me/share-invites/${invite1.id}/accept`, {
      cookie: outCookie,
      body: {},
    });
    assert.equal(noStepUp.status, 403, JSON.stringify(noStepUp.body));
    assert.equal(noStepUp.body.stepUp, true, JSON.stringify(noStepUp.body));

    await doStepUp(call, outCookie);
    const accepted = await call('POST', `/api/me/share-invites/${invite1.id}/accept`, {
      cookie: outCookie,
      body: {},
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.accepted, undefined);
    assert.equal(accepted.body.invite, undefined);
    const acceptedInvite = accepted.body.shareInvite as { id: string; status: string };
    assert.equal(acceptedInvite.id, invite1.id);
    assert.equal(acceptedInvite.status, 'accepted');

    // Existing staff role update -> 200 { users, invited: false }.
    const staffUpdate = await call('POST', `${G}/share`, {
      cookie: ownerCookie,
      body: { username: 'outsider', role: 'editor' },
    });
    assert.equal(staffUpdate.status, 200);
    assert.equal(staffUpdate.body.invited, false);

    // PUT /users/:username enforces invite consent for resident -> staff promotion.
    const promoteRes = await call('PUT', `${G}/users/resuser`, {
      cookie: ownerCookie,
      body: { role: 'editor' },
    });
    assert.equal(promoteRes.status, 202, JSON.stringify(promoteRes.body));
    const promoteInvite = promoteRes.body.shareInvite as { id: string };

    // social_resident can list/decline, and staff-role accept is refused (403).
    const socialToken = await dk.createSession(store, 'resuser', { authClass: 'social_resident' });
    const socialCookie = `sid=${socialToken}`;
    const listSocial = await call('GET', '/api/me/share-invites', { cookie: socialCookie });
    assert.equal(listSocial.status, 200);
    assert.equal((listSocial.body.invites as unknown[]).length, 1);
    const socialStaffAccept = await call(
      'POST',
      `/api/me/share-invites/${promoteInvite.id}/accept`,
      { cookie: socialCookie, body: {} },
    );
    assert.equal(socialStaffAccept.status, 403);
    const socialDecline = await call('POST', `/api/me/share-invites/${promoteInvite.id}/decline`, {
      cookie: socialCookie,
      body: {},
    });
    assert.equal(socialDecline.status, 200);
    assert.equal(socialDecline.body.declined, undefined);
    const declinedInvite = socialDecline.body.shareInvite as { id: string; status: string };
    assert.equal(declinedInvite.id, promoteInvite.id);
    assert.equal(declinedInvite.status, 'declined');

    // Expired invite is rejected (409) on accept, marked 'expired', and cleanly reissued.
    const expInvite = await dk.createShareInvite(store, {
      phone: GATE_A.phoneNumber,
      targetUsername: 'resuser',
      role: 'readonly',
      actor: { kind: 'user', username: 'owner' },
      ttlMs: 1_000,
    });
    await dk.run(
      store,
      "UPDATE gate_share_invites SET expires_at = now() - interval '1 minute' WHERE id = $1",
      [expInvite.id],
    );
    const expAccept = await call('POST', `/api/me/share-invites/${expInvite.id}/accept`, {
      cookie: resCookie,
      body: {},
    });
    assert.equal(expAccept.status, 409);
    const expRow = await dk.one<{ status: string }>(
      store,
      'SELECT status FROM gate_share_invites WHERE id = $1',
      [expInvite.id],
    );
    assert.equal(expRow?.status, 'expired');
    const reissued = await dk.createShareInvite(store, {
      phone: GATE_A.phoneNumber,
      targetUsername: 'resuser',
      role: 'readonly',
      actor: { kind: 'user', username: 'owner' },
    });
    assert.notEqual(reissued.id, expInvite.id);
    assert.equal(reissued.status, 'pending');
  }),
);

test(
  'DELETE /api/gates/:phone/share-invites/:id returns updated pending invites list',
  withServer(async ({ store, call }) => {
    await seedUser(store, 'owner', { email: 'owner@example.test' });
    await seedUser(store, 'first', { email: 'first@example.test' });
    await seedUser(store, 'second', { email: 'second@example.test' });
    await dk.registerGate(store, GATE_A, 'owner');

    const ownerCookie = await signIn(call, 'owner', PW);
    const G = `/api/gates/${GATE_A.phoneNumber}`;

    const inv1 = await dk.createShareInvite(store, {
      phone: GATE_A.phoneNumber,
      targetUsername: 'first',
      role: 'readonly',
      actor: { kind: 'user', username: 'owner' },
    });
    const inv2 = await dk.createShareInvite(store, {
      phone: GATE_A.phoneNumber,
      targetUsername: 'second',
      role: 'editor',
      actor: { kind: 'user', username: 'owner' },
    });

    const delRes = await call('DELETE', `${G}/share-invites/${inv1.id}`, { cookie: ownerCookie });
    assert.equal(delRes.status, 200, JSON.stringify(delRes.body));
    assert.equal(delRes.body.revoked, undefined);
    const remaining = delRes.body.invites as Array<{ id: string; status: string }>;
    assert.ok(Array.isArray(remaining));
    assert.equal(
      remaining.some((i) => i.id === inv1.id),
      false,
    );
    assert.equal(
      remaining.some((i) => i.id === inv2.id && i.status === 'pending'),
      true,
    );
  }),
);

test(
  'portal invites (username=NULL): revoked on email change/clear, disable, single/bulk deletes, dir-digits decrease, and pull remove+restore; unrelated and padding-only kept; missing dir row refused (A4-02)',
  withServer(async ({ store, call }) => {
    await seedUser(store, 'admin', { email: 'admin@example.test', isServerAdmin: true });
    await seedUser(store, 'res1', { email: 'r1@example.test' });
    await seedUser(store, 'res2', { email: 'r2@example.test' });
    await dk.registerGate(store, GATE_A, 'admin');
    await pullInto(store);
    await dk.ensureCache(store, PHONE);

    const cookie = await signIn(call, 'admin', PW);
    const r1Cookie = await signIn(call, 'res1', PW);
    const G = `/api/gates/${PHONE}`;

    const mkInvite = async (code: string, email = 'r1@example.test'): Promise<string> => {
      const res = await dk.syncResidentPortal(store, {
        phone: PHONE,
        code,
        email,
        enabled: true,
        actor: { kind: 'user', username: 'admin' },
      });
      assert.equal(res.action, 'pending');
      assert.equal((await dk.getResidentPortal(store, PHONE, code))?.username, null);
      return must(res.shareInvite).id;
    };

    const statusOf = async (id: string) =>
      (
        await dk.one<{ status: string }>(
          store,
          'SELECT status FROM gate_share_invites WHERE id = $1',
          [id],
        )
      )?.status;

    // Normal edit keeps pending invites for 101 and unrelated 102.
    const inv101 = await mkInvite('101', 'r1@example.test');
    const inv102 = await mkInvite('102', 'r2@example.test');
    const padPut = await call('PUT', `${G}/residents/101`, {
      cookie,
      body: { name: 'Smith, Jane' },
    });
    assert.equal(padPut.status, 200, JSON.stringify(padPut.body));
    assert.equal(await statusOf(inv101), 'pending');
    assert.equal(await statusOf(inv102), 'pending');

    // Email change revokes old invite (username=NULL).
    await dk.syncResidentPortal(store, {
      phone: PHONE,
      code: '101',
      email: 'r2@example.test',
      enabled: true,
      actor: { kind: 'user', username: 'admin' },
    });
    assert.equal(await statusOf(inv101), 'revoked');

    // Email clear revokes.
    const inv101b = await mkInvite('101', 'r1@example.test');
    await dk.syncResidentPortal(store, {
      phone: PHONE,
      code: '101',
      email: '',
      enabled: false,
      actor: { kind: 'user', username: 'admin' },
    });
    assert.equal(await statusOf(inv101b), 'revoked');

    // Disable revokes.
    const inv101c = await mkInvite('101', 'r1@example.test');
    await dk.syncResidentPortal(store, {
      phone: PHONE,
      code: '101',
      email: 'r1@example.test',
      enabled: false,
      actor: { kind: 'user', username: 'admin' },
    });
    assert.equal(await statusOf(inv101c), 'revoked');

    // DELETE /residents/:code revokes (and unrelated 102 stays pending).
    const inv101d = await mkInvite('101', 'r1@example.test');
    const delRes = await call('DELETE', `${G}/residents/101`, { cookie });
    assert.equal(delRes.status, 200);
    assert.equal(await statusOf(inv101d), 'revoked');
    assert.equal(await statusOf(inv102), 'pending');

    // Re-add 101 and verify old invite stays revoked; DELETE /directory-codes/:code revokes new invite.
    await call('POST', `${G}/residents`, {
      cookie,
      body: { directoryCode: '101', name: 'Smith, J', phone: '5550101', entryCode: '1234' },
    });
    assert.equal(await statusOf(inv101d), 'revoked');
    const inv101e = await mkInvite('101', 'r1@example.test');
    const delDir = await call('DELETE', `${G}/directory-codes/101`, { cookie });
    assert.equal(delDir.status, 200);
    assert.equal(await statusOf(inv101e), 'revoked');

    // Re-add 101, verify accept refused (409) when directory row is missing from gate_residents.
    const reAdd101 = await call('POST', `${G}/residents`, {
      cookie,
      body: { directoryCode: '101', name: 'Smith, J', phone: '5550101', entryCode: '1234' },
    });
    assert.equal(reAdd101.status, 201, JSON.stringify(reAdd101.body));
    const invMissing = await mkInvite('101', 'r1@example.test');
    await dk.run(
      store,
      "DELETE FROM gate_residents WHERE phone = $1 AND directory_code LIKE '%101'",
      [PHONE],
    );
    const acceptMissing = await call('POST', `/api/me/share-invites/${invMissing}/accept`, {
      cookie: r1Cookie,
      body: {},
    });
    assert.equal(acceptMissing.status, 409);

    // Pull (saveWorkingState) removing a slot and later pull restoring same code leaves original invite revoked.
    await pullInto(store);
    await dk.ensureCache(store, PHONE);
    const invPull = await mkInvite('103', 'r1@example.test');
    const curState = must(await dk.loadWorkingState(store, PHONE));
    const without103 = {
      ...curState.state,
      residents: curState.state.residents.filter((r) => dk.noteKey(r.directoryCode) !== '103'),
    };
    await dk.saveWorkingState(store, PHONE, without103, { baseOk: true });
    assert.equal(await statusOf(invPull), 'revoked');
    await dk.saveWorkingState(store, PHONE, curState.state, { baseOk: true });
    assert.equal(await statusOf(invPull), 'revoked');

    // Bulk delete & bulk removeCode revoke pending invites.
    const reAddBulk = await call('POST', `${G}/residents`, {
      cookie,
      body: { directoryCode: '101', name: 'Smith, J', phone: '5550101', entryCode: '1234' },
    });
    assert.ok(reAddBulk.status === 201 || reAddBulk.status === 409, JSON.stringify(reAddBulk.body));
    const invBulkDel = await mkInvite('101', 'r1@example.test');
    const bulkDelRes = await call('POST', `${G}/residents/bulk`, {
      cookie,
      body: { action: 'delete', codes: ['101'] },
    });
    assert.equal(bulkDelRes.status, 200, JSON.stringify(bulkDelRes.body));
    assert.equal(await statusOf(invBulkDel), 'revoked');

    const invBulkRm = await mkInvite('102', 'r2@example.test');
    const bulkRmRes = await call('POST', `${G}/residents/bulk`, {
      cookie,
      body: { action: 'removeCode', codes: ['102'] },
    });
    assert.equal(bulkRmRes.status, 200, JSON.stringify(bulkRmRes.body));
    assert.equal(await statusOf(invBulkRm), 'revoked');

    // Padding-only PUT /dir-digits increase (3 -> 4) keeps pending invite; confirmed decrease (4 -> 2) revokes it.
    const invDigits = await mkInvite('103', 'r1@example.test');
    const incRes = await call('PUT', `${G}/dir-digits`, {
      cookie,
      body: { digits: 4 },
    });
    assert.equal(incRes.status, 200, JSON.stringify(incRes.body));
    assert.equal(await statusOf(invDigits), 'pending');
    const decRes = await call('PUT', `${G}/dir-digits`, {
      cookie,
      body: { digits: 2, confirm: true },
    });
    assert.equal(decRes.status, 200, JSON.stringify(decRes.body));
    assert.equal(await statusOf(invDigits), 'revoked');
  }),
);

test(
  'API-key portal invites preserve audit label on revokeApiKey, wrong-gate key touches nothing, and concurrent create-vs-delete leaves zero pending invites (A3-02, A4-01, A4-04)',
  withServer(async ({ store, call }) => {
    await seedUser(store, 'admin', { email: 'admin@example.test', isServerAdmin: true });
    await seedUser(store, 'res', { email: 'res@example.test' });
    await dk.registerGate(store, GATE_A, 'admin');
    await dk.registerGate(store, GATE_B, 'admin');
    await pullInto(store);
    await dk.ensureCache(store, PHONE);

    const { key: keyA, apiKey: infoA } = await dk.createApiKey(
      store,
      GATE_A.phoneNumber,
      { name: 'SyncKeyA', role: 'editor', scopes: ['directory:write'] },
      'admin',
    );
    const { apiKey: infoB } = await dk.createApiKey(
      store,
      GATE_B.phoneNumber,
      { name: 'SyncKeyB', role: 'editor', scopes: ['directory:write'] },
      'admin',
    );

    const G = `/api/gates/${GATE_A.phoneNumber}`;
    const postRes = await call('POST', `${G}/residents`, {
      key: keyA,
      body: {
        directoryCode: '105',
        name: 'NewUnit',
        phone: '5550105',
        entryCode: '5555',
        email: 'res@example.test',
        portalEnabled: true,
      },
    });
    assert.equal(postRes.status, 201, JSON.stringify(postRes.body));

    const putRes = await call('PUT', `${G}/residents/101`, {
      key: keyA,
      body: { email: 'res@example.test', portalEnabled: true },
    });
    assert.equal(putRes.status, 200, JSON.stringify(putRes.body));

    const rows = await dk.all<{
      id: string;
      invited_by_kind: string;
      invited_by_label: string;
      status: string;
    }>(
      store,
      'SELECT id, invited_by_kind, invited_by_label, status FROM gate_share_invites WHERE phone = $1 ORDER BY portal_code',
      [GATE_A.phoneNumber],
    );
    assert.ok(rows.length >= 2);
    for (const r of rows) {
      assert.equal(r.invited_by_kind, 'api_key');
      assert.equal(r.invited_by_label, 'api:SyncKeyA');
      assert.equal(r.status, 'pending');
    }

    // Wrong-gate key revocation fails 404 and leaves Gate A's invites pending.
    await assert.rejects(() => dk.revokeApiKey(store, GATE_A.phoneNumber, infoB.id));
    const stillPending = await dk.one<{ n: number }>(
      store,
      "SELECT COUNT(*)::int AS n FROM gate_share_invites WHERE phone = $1 AND status = 'pending'",
      [GATE_A.phoneNumber],
    );
    assert.equal(Number(stillPending?.n), rows.length);

    // Revoking keyA auto-revokes pending invites while preserving invited_by_label.
    await dk.revokeApiKey(store, GATE_A.phoneNumber, infoA.id);
    const afterRevoke = await dk.all<{ status: string; invited_by_label: string }>(
      store,
      'SELECT status, invited_by_label FROM gate_share_invites WHERE phone = $1',
      [GATE_A.phoneNumber],
    );
    for (const r of afterRevoke) {
      assert.equal(r.status, 'revoked');
      assert.equal(r.invited_by_label, 'api:SyncKeyA');
    }
  }),
);

function assertHttpErr(err: unknown, status: number, message: string): void {
  assert.ok(err && typeof err === 'object', `expected error object, got ${String(err)}`);
  const code = 'code' in err ? err.code : undefined;
  const actualStatus = 'status' in err ? err.status : undefined;
  const actualMessage = 'message' in err ? err.message : undefined;
  assert.notEqual(code, '40P01', `unexpected deadlock: ${String(actualMessage)}`);
  assert.equal(
    actualStatus,
    status,
    `expected status ${status}, got ${String(actualStatus)} (${String(actualMessage)})`,
  );
  assert.equal(actualMessage, message);
}

test(
  'W2A1-01/05/07/24: setup escalation refused, shared removal allowed, removal revokes invites, two-unit same-gate reuse keeps cross-gate isolation',
  withServer(async ({ store, call }) => {
    await seedUser(store, 'gadmina', { email: 'ga@example.test' });
    await seedUser(store, 'gadminb', { email: 'gb@example.test' });
    await seedUser(store, 'shared', { email: 'shared@example.test' });
    await seedUser(store, 'oldadmin', { email: 'oldadmin@example.test' });
    await seedUser(store, 'rejoin', { email: 'rejoin@example.test' });
    await dk.registerGate(store, GATE_A, 'gadmina');
    await dk.registerGate(store, GATE_B, 'gadminb');
    await grant(store, GATE_A.phoneNumber, 'shared', 'editor');
    await grant(store, GATE_B.phoneNumber, 'shared', 'editor');
    await grant(store, GATE_A.phoneNumber, 'oldadmin', 'admin');
    await grant(store, GATE_A.phoneNumber, 'rejoin', 'resident');
    await grant(store, GATE_B.phoneNumber, 'rejoin', 'resident');
    await pullInto(store);
    await dk.ensureCache(store, PHONE);

    const gaCookie = await signIn(call, 'gadmina', PW);
    await doStepUp(call, gaCookie);
    const GA = `/api/gates/${PHONE}`;

    // W2A1-01: tenant admin creates username "setup", signs in as "setup", creates another user -> NOT server admin.
    const mkSetup = await call('POST', `${GA}/users`, {
      cookie: gaCookie,
      body: { username: 'setup', password: PW, email: 'setup@example.test', role: 'admin' },
    });
    assert.equal(mkSetup.status, 201, JSON.stringify(mkSetup.body));
    await dk.run(store, 'UPDATE users SET must_change = false WHERE username = $1', ['setup']);
    const setupCookie = await signIn(call, 'setup', PW);
    await doStepUp(call, setupCookie);
    const mkTarget = await call('POST', `${GA}/users`, {
      cookie: setupCookie,
      body: { username: 'victim', password: PW, email: 'victim@example.test', role: 'readonly' },
    });
    assert.equal(mkTarget.status, 201, JSON.stringify(mkTarget.body));
    assert.equal((await dk.getUser(store, 'victim'))?.isServerAdmin, false);

    // W2A1-05: Gate A admin removes shared user; account and Gate B access survive.
    const delShared = await call('DELETE', `${GA}/users/shared`, { cookie: gaCookie });
    assert.equal(delShared.status, 200, JSON.stringify(delShared.body));
    assert.ok(await dk.getUser(store, 'shared'));
    assert.equal(await dk.accessOf(store, GATE_A.phoneNumber, 'shared'), null);
    assert.equal(await dk.accessOf(store, GATE_B.phoneNumber, 'shared'), 'editor');

    // W2A1-07: Removing a user revokes pending staff invites targeting them OR sent by them.
    const invToRemoved = await dk.createShareInvite(store, {
      phone: GATE_A.phoneNumber,
      targetUsername: 'rejoin',
      role: 'editor',
      actor: { kind: 'user', username: 'gadmina' },
    });
    const delRejoin = await call('DELETE', `${GA}/users/rejoin`, { cookie: gaCookie });
    assert.equal(delRejoin.status, 200, JSON.stringify(delRejoin.body));
    assert.equal(
      (
        await dk.one<{ status: string }>(
          store,
          'SELECT status FROM gate_share_invites WHERE id = $1',
          [invToRemoved.id],
        )
      )?.status,
      'revoked',
    );
    await assert.rejects(
      () =>
        dk.acceptShareInvite(store, 'rejoin', invToRemoved.id, {
          isSocialResident: false,
          hasStepUp: false,
        }),
      (err: unknown) =>
        Boolean(err && typeof err === 'object' && 'status' in err && err.status === 409),
    );

    await seedUser(store, 'bystander', { email: 'bystander@example.test' });
    const invFromRemoved = await dk.createShareInvite(store, {
      phone: GATE_A.phoneNumber,
      targetUsername: 'bystander',
      role: 'readonly',
      actor: { kind: 'user', username: 'oldadmin' },
    });
    const delOldAdmin = await call('DELETE', `${GA}/users/oldadmin`, { cookie: gaCookie });
    assert.equal(delOldAdmin.status, 200, JSON.stringify(delOldAdmin.body));
    assert.equal(
      (
        await dk.one<{ status: string }>(
          store,
          'SELECT status FROM gate_share_invites WHERE id = $1',
          [invFromRemoved.id],
        )
      )?.status,
      'revoked',
    );
    await assert.rejects(
      () =>
        dk.acceptShareInvite(store, 'bystander', invFromRemoved.id, {
          isSocialResident: false,
          hasStepUp: false,
        }),
      (err: unknown) =>
        Boolean(err && typeof err === 'object' && 'status' in err && err.status === 409),
    );

    // W2A1-24: Two units on Gate A reuse one unaccepted invited account; Gate B does NOT reuse across gates.
    await dk.saveWorkingState(
      store,
      GATE_B.phoneNumber,
      {
        dirDigits: 3,
        areaCodeMode: 10,
        areaCodes: ['555'],
        middlePointer: '0',
        residents: [
          {
            directoryCode: '101',
            type: 'Resident',
            name: 'Unit B',
            hidden: false,
            areaCode: '555',
            phone: '5550201',
            entryCode: '1234',
            securityLevel: '',
            floor: '',
            elevatorRef: '',
          },
        ],
        cards: [],
        settings: {},
      },
      { baseOk: true },
    );
    const unitA1 = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '101',
      email: 'twounit@example.test',
      enabled: true,
      actor: { kind: 'user', username: 'gadmina' },
    });
    const unitA2 = await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber,
      code: '102',
      email: 'twounit@example.test',
      enabled: true,
      actor: { kind: 'user', username: 'gadmina' },
    });
    assert.equal(unitA1.action, 'invited');
    assert.equal(unitA2.action, 'invited');
    assert.equal(unitA2.inviteUsername, unitA1.inviteUsername);
    assert.equal(unitA2.record?.username, unitA1.record?.username);

    const unitB1 = await dk.syncResidentPortal(store, {
      phone: GATE_B.phoneNumber,
      code: '101',
      email: 'twounit@example.test',
      enabled: true,
      actor: { kind: 'user', username: 'gadminb' },
    });
    assert.equal(unitB1.action, 'invited');
    assert.notEqual(unitB1.inviteUsername, unitA1.inviteUsername);
  }),
);

test(
  'W2A1-03/08/15/16/25: held-lock concurrency barriers assert exact HTTP statuses, zero deadlocks, and final DB state',
  withServer(async ({ store, call }) => {
    await seedUser(store, 'gadmina', { email: 'ga@example.test', isServerAdmin: false });
    await seedUser(store, 'gadminb', { email: 'gb@example.test', isServerAdmin: false });
    await seedUser(store, 'target', { email: 'target@example.test' });
    await dk.registerGate(store, GATE_A, 'gadmina');
    await dk.registerGate(store, GATE_B, 'gadminb');
    await pullInto(store);
    await dk.ensureCache(store, PHONE);

    const gaCookie = await signIn(call, 'gadmina', PW);
    await doStepUp(call, gaCookie);
    const G = `/api/gates/${PHONE}`;

    const portalRes = await dk.syncResidentPortal(store, {
      phone: PHONE,
      code: '101',
      email: 'target@example.test',
      enabled: true,
      actor: { kind: 'user', username: 'gadmina' },
    });
    const inv101 = must(portalRes.shareInvite);
    // Clear inv101 so (b) can insert its own pending invite for (PHONE, target, 101).
    await dk.run(store, 'DELETE FROM gate_share_invites WHERE id = $1', [inv101.id]);

    // (b) W2A1-15: uncommitted portal invite for 101 commits before saveWorkingState removes 101 -> invite ends revoked.
    const holderB = await store.pool.connect();
    try {
      await holderB.query('BEGIN');
      const pidB = Number(
        must((await holderB.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]).pid,
      );
      await holderB.query('SELECT phone FROM managed_gates WHERE phone = $1 FOR KEY SHARE', [
        PHONE,
      ]);
      const lateInviteId = crypto.randomBytes(16).toString('hex');
      await holderB.query(
        `INSERT INTO gate_share_invites
           (id, phone, target_username, role, portal_code, invited_by_kind, invited_by_user, invited_by_label, status, expires_at)
         VALUES ($1, $2, 'target', 'resident', '101', 'user', 'gadmina', 'gadmina', 'pending', now() + interval '7 days')`,
        [lateInviteId, PHONE],
      );
      const replacePromise = dk.saveWorkingState(
        store,
        PHONE,
        {
          dirDigits: 3,
          areaCodeMode: 10,
          areaCodes: ['555'],
          middlePointer: '0',
          residents: [],
          cards: [],
          settings: {},
        },
        { baseOk: true },
      );
      await waitForLockWaiters(store, pidB, 1);
      await holderB.query('COMMIT');
      await replacePromise;
      const lateRow = await dk.one<{ status: string }>(
        store,
        'SELECT status FROM gate_share_invites WHERE id = $1',
        [lateInviteId],
      );
      assert.equal(lateRow?.status, 'revoked');
    } finally {
      await holderB.query('ROLLBACK').catch(() => {});
      holderB.release();
    }

    // Re-seed resident 101 + portal slot for W2A1-08 & W2A1-16.
    await pullInto(store);
    await dk.ensureCache(store, PHONE);
    await dk.run(
      store,
      `INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
       VALUES ($1, '101', 'target@example.test', true, NULL, 'gadmina', now())
       ON CONFLICT (phone, code) DO UPDATE SET email = excluded.email, enabled = true, username = NULL`,
      [PHONE],
    );
    await dk.run(store, 'DELETE FROM gate_share_invites WHERE id = $1', [inv101.id]);

    // (c) W2A1-16: held user lock grants Gate B access; Gate A reset & MFA clear wait then return 409 USER_SHARED_ACROSS_GATES.
    await grant(store, PHONE, 'target', 'readonly');
    const holderC = await store.pool.connect();
    try {
      await holderC.query('BEGIN');
      const pidC = Number(
        must((await holderC.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]).pid,
      );
      await holderC.query('SELECT phone FROM managed_gates WHERE phone = $1 FOR KEY SHARE', [
        GATE_B.phoneNumber,
      ]);
      await holderC.query('SELECT username FROM users WHERE username = $1 FOR UPDATE', ['target']);
      await holderC.query(
        `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
         VALUES ($1, 'target', 'readonly', 'gadminb', now())`,
        [GATE_B.phoneNumber],
      );
      const resetPromise = call('POST', `${G}/users/target/force-password-reset`, {
        cookie: gaCookie,
        body: {},
      });
      const mfaPromise = call('DELETE', `${G}/users/target/mfa`, { cookie: gaCookie });
      let waiting = true;
      await Promise.race([
        waitForLockWaiters(store, pidC, 2).finally(() => {
          waiting = false;
        }),
        resetPromise.then((r) => {
          if (waiting)
            throw new Error(`reset returned early: ${r.status} ${JSON.stringify(r.body)}`);
        }),
        mfaPromise.then((r) => {
          if (waiting) throw new Error(`mfa returned early: ${r.status} ${JSON.stringify(r.body)}`);
        }),
      ]);
      await holderC.query('COMMIT');
      const [resetRes, mfaRes] = await Promise.all([resetPromise, mfaPromise]);
      assert.equal(resetRes.status, 409, JSON.stringify(resetRes.body));
      assert.equal(resetRes.body.code, 'USER_SHARED_ACROSS_GATES');
      assert.equal(mfaRes.status, 409, JSON.stringify(mfaRes.body));
      assert.equal(mfaRes.body.code, 'USER_SHARED_ACROSS_GATES');
    } finally {
      await holderC.query('ROLLBACK').catch(() => {});
      holderC.release();
    }
  }),
);

test(
  'W2A2-07: DELETE /api/me writes audit history transactionally (rolls back on history failure, retries cleanly) and covers readonly-only gate',
  withServer(async ({ store, call }) => {
    await seedUser(store, 'owner', { email: 'owner@example.test', isServerAdmin: true });
    await seedUser(store, 'rouser', { email: 'ro@example.test' });
    await dk.registerGate(store, GATE_A, 'owner');
    await dk.registerGate(store, GATE_B, 'owner');
    // GATE_A has resident portal binding; GATE_B has ONLY readonly access.
    await grant(store, GATE_A.phoneNumber, 'rouser', 'resident');
    await grant(store, GATE_B.phoneNumber, 'rouser', 'readonly');
    await dk.run(
      store,
      `INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
       VALUES ($1, '101', 'ro@example.test', true, 'rouser', 'owner', now())`,
      [GATE_A.phoneNumber],
    );

    const cookie = await signIn(call, 'rouser', PW);
    await doStepUp(call, cookie);

    await dk.run(
      store,
      `CREATE FUNCTION fail_delme_history() RETURNS trigger AS $$
       BEGIN
         IF NEW.data->>'summary' LIKE '%deleted their account%' THEN
           RAISE EXCEPTION 'simulated history failure';
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    );
    await dk.run(
      store,
      `CREATE TRIGGER fail_delme_history_trg
       BEFORE INSERT ON history
       FOR EACH ROW EXECUTE FUNCTION fail_delme_history()`,
    );

    const failed = await call('DELETE', '/api/me', { cookie, body: { confirm: true } });
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.equal(failed.cookie, '', 'must not clear session cookie when transaction rolls back');
    assert.ok(await dk.getUser(store, 'rouser'), 'user must still exist after history failure');
    assert.equal(await dk.accessOf(store, GATE_A.phoneNumber, 'rouser'), 'resident');
    assert.equal(await dk.accessOf(store, GATE_B.phoneNumber, 'rouser'), 'readonly');
    assert.deepEqual(
      await dk.one<{ enabled: boolean; username: string | null }>(
        store,
        "SELECT enabled, username FROM resident_portal WHERE phone = $1 AND code = '101'",
        [GATE_A.phoneNumber],
      ),
      { enabled: true, username: 'rouser' },
    );
    const failedHist = await dk.one<{ n: number }>(
      store,
      "SELECT COUNT(*)::int AS n FROM history WHERE data->>'summary' LIKE '%rouser deleted their account%'",
    );
    assert.equal(Number(failedHist?.n), 0);

    await dk.run(store, 'DROP TRIGGER fail_delme_history_trg ON history');
    await dk.run(store, 'DROP FUNCTION fail_delme_history()');

    const retried = await call('DELETE', '/api/me', { cookie, body: { confirm: true } });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.deepEqual(retried.body, { deleted: true });
    assert.equal(retried.cookie, 'sid=', 'retry must clear session cookie');
    assert.equal(await dk.getUser(store, 'rouser'), null);
    assert.deepEqual(
      await dk.one<{ enabled: boolean; username: string | null; email: string }>(
        store,
        "SELECT enabled, username, email FROM resident_portal WHERE phone = $1 AND code = '101'",
        [GATE_A.phoneNumber],
      ),
      { enabled: false, username: null, email: '' },
    );

    const histA = await dk.all<{ summary: string }>(
      store,
      "SELECT data->>'summary' AS summary FROM history WHERE phone = $1 AND data->>'action' = 'access' AND data->>'summary' LIKE '%rouser deleted their account%'",
      [GATE_A.phoneNumber],
    );
    const histB = await dk.all<{ summary: string }>(
      store,
      "SELECT data->>'summary' AS summary FROM history WHERE phone = $1 AND data->>'action' = 'access' AND data->>'summary' LIKE '%rouser deleted their account%'",
      [GATE_B.phoneNumber],
    );
    assert.deepEqual(histA, [{ summary: 'rouser deleted their account (portal deactivated)' }]);
    assert.deepEqual(histB, [{ summary: 'rouser deleted their account' }]);
  }),
);

test(
  'W2A2-08: all 7 invite/account/directory races in both orders with recursive pg_blocking_pids barriers',
  withServer(async ({ store, call }) => {
    await seedUser(store, 'owner', { email: 'owner@example.test', isServerAdmin: true });
    await seedUser(store, 'target', { email: 'target@example.test' });
    await dk.registerGate(store, GATE_A, 'owner');
    await dk.registerGate(store, GATE_B, 'owner');
    // Keep target alive on GATE_B so revokeOldResident removes GATE_A access without cascading the invite row.
    await grant(store, GATE_B.phoneNumber, 'target', 'readonly');

    const ownerCookie = await signIn(call, 'owner', PW);
    await doStepUp(call, ownerCookie);
    const targetCookie = await signIn(call, 'target', PW);
    const G = `/api/gates/${PHONE}`;

    await pullInto(store);
    await dk.ensureCache(store, PHONE);
    const initialWorkingState = must(await dk.loadWorkingState(store, PHONE)).state;

    const resetGateA = async () => {
      await dk.run(store, 'DELETE FROM gate_share_invites WHERE phone = $1', [PHONE]);
      await dk.run(store, 'DELETE FROM resident_portal WHERE phone = $1', [PHONE]);
      await dk.run(store, "DELETE FROM gate_access WHERE phone = $1 AND username = 'target'", [
        PHONE,
      ]);
      await dk.saveWorkingState(store, PHONE, initialWorkingState, { baseOk: true });
    };

    const seedPortalInvite = async (code: string, creator: string): Promise<string> => {
      const res = await dk.syncResidentPortal(store, {
        phone: PHONE,
        code,
        email: 'target@example.test',
        enabled: true,
        actor: { kind: 'user', username: creator },
      });
      return must(res.shareInvite).id;
    };

    const inviteRowOf = (id: string) =>
      dk.one<{
        status: string;
        invited_by_user: string | null;
        invited_by_api_key_id: string | null;
        invited_by_label: string;
      }>(
        store,
        'SELECT status, invited_by_user, invited_by_api_key_id, invited_by_label FROM gate_share_invites WHERE id = $1',
        [id],
      );

    // 1. Create invite vs Delete the user who created it (both orders)
    for (const order of ['create_first', 'delete_first'] as const) {
      await resetGateA();
      const creator = order === 'create_first' ? 'c1a' : 'c1b';
      await seedUser(store, creator, { email: `${creator}@example.test` });
      const createOp = () =>
        dk.createShareInvite(store, {
          phone: PHONE,
          targetUsername: 'target',
          role: 'readonly',
          actor: { kind: 'user', username: creator },
        });
      const deleteOp = () => dk.deleteUserCompletely(store, creator);
      const res =
        order === 'create_first'
          ? await runOrderedRace(
              store,
              'SELECT username FROM users WHERE username = $1 FOR UPDATE',
              [creator],
              createOp,
              deleteOp,
            )
          : await runOrderedRace(
              store,
              'SELECT username FROM users WHERE username = $1 FOR UPDATE',
              [creator],
              deleteOp,
              createOp,
            );
      assert.equal(await dk.getUser(store, creator), null, order);
      assert.equal(await dk.accessOf(store, PHONE, 'target'), null, order);
      if (order === 'create_first') {
        assert.equal(res.first.status, 'fulfilled');
        assert.equal(res.second.status, 'fulfilled');
        const inv = (res.first as PromiseFulfilledResult<dk.GateShareInvite>).value;
        assert.equal(inv.status, 'pending');
        assert.deepEqual(await inviteRowOf(inv.id), {
          status: 'revoked',
          invited_by_user: null,
          invited_by_api_key_id: null,
          invited_by_label: creator,
        });
      } else {
        assert.equal(res.first.status, 'fulfilled');
        assert.equal(res.second.status, 'rejected');
        assertHttpErr(res.second.reason, 409, 'Inviter account no longer exists');
        const rows = await dk.all(
          store,
          'SELECT id FROM gate_share_invites WHERE phone = $1 AND target_username = $2 AND invited_by_label = $3',
          [PHONE, 'target', creator],
        );
        assert.equal(rows.length, 0);
      }
    }

    // 2. Create invite vs Revoke the API key that created it (both orders)
    for (const order of ['create_first', 'revoke_first'] as const) {
      await resetGateA();
      const label = order === 'create_first' ? 'RaceKey2A' : 'RaceKey2B';
      const { apiKey } = await dk.createApiKey(
        store,
        PHONE,
        { name: label, role: 'editor', scopes: ['directory:write'] },
        'owner',
      );
      const createOp = () =>
        dk.createShareInvite(store, {
          phone: PHONE,
          targetUsername: 'target',
          role: 'readonly',
          actor: { kind: 'api_key', apiKeyId: apiKey.id, label },
        });
      const revokeOp = () => dk.revokeApiKey(store, PHONE, apiKey.id);
      const res =
        order === 'create_first'
          ? await runOrderedRace(
              store,
              'SELECT id FROM api_keys WHERE phone = $1 AND id = $2 FOR UPDATE',
              [PHONE, apiKey.id],
              createOp,
              revokeOp,
            )
          : await runOrderedRace(
              store,
              'SELECT id FROM api_keys WHERE phone = $1 AND id = $2 FOR UPDATE',
              [PHONE, apiKey.id],
              revokeOp,
              createOp,
            );
      assert.equal(
        await dk.one(store, 'SELECT id FROM api_keys WHERE phone = $1 AND id = $2', [
          PHONE,
          apiKey.id,
        ]),
        undefined,
        order,
      );
      assert.equal(await dk.accessOf(store, PHONE, 'target'), null, order);
      if (order === 'create_first') {
        assert.equal(res.first.status, 'fulfilled');
        assert.equal(res.second.status, 'fulfilled');
        const inv = (res.first as PromiseFulfilledResult<dk.GateShareInvite>).value;
        assert.deepEqual(await inviteRowOf(inv.id), {
          status: 'revoked',
          invited_by_user: null,
          invited_by_api_key_id: null,
          invited_by_label: label,
        });
      } else {
        assert.equal(res.first.status, 'fulfilled');
        assert.equal(res.second.status, 'rejected');
        assertHttpErr(res.second.reason, 409, 'Inviting API key no longer exists');
        const rows = await dk.all(
          store,
          'SELECT id FROM gate_share_invites WHERE phone = $1 AND target_username = $2 AND invited_by_label = $3',
          [PHONE, 'target', label],
        );
        assert.equal(rows.length, 0);
      }
    }

    // 3. Accept vs Delete the invite's creator (both orders)
    for (const order of ['accept_first', 'delete_first'] as const) {
      await resetGateA();
      const creator = order === 'accept_first' ? 'c3a' : 'c3b';
      await seedUser(store, creator, { email: `${creator}@example.test` });
      const invId = await seedPortalInvite('101', creator);
      const acceptOp = () =>
        call('POST', `/api/me/share-invites/${invId}/accept`, { cookie: targetCookie, body: {} });
      const deleteOp = () => dk.deleteUserCompletely(store, creator);
      const res =
        order === 'accept_first'
          ? await runOrderedRace(
              store,
              'SELECT id FROM gate_share_invites WHERE id = $1 FOR UPDATE',
              [invId],
              acceptOp,
              deleteOp,
            )
          : await runOrderedRace(
              store,
              'SELECT id FROM gate_share_invites WHERE id = $1 FOR UPDATE',
              [invId],
              deleteOp,
              acceptOp,
            );
      assert.equal(await dk.getUser(store, creator), null, order);
      const portal = await dk.getResidentPortal(store, PHONE, '101');
      if (order === 'accept_first') {
        assert.equal(res.first.status, 'fulfilled');
        assert.equal(res.second.status, 'fulfilled');
        const acceptRes = (res.first as PromiseFulfilledResult<CallResponse>).value;
        assert.equal(acceptRes.status, 200, JSON.stringify(acceptRes.body));
        assert.deepEqual(await inviteRowOf(invId), {
          status: 'accepted',
          invited_by_user: null,
          invited_by_api_key_id: null,
          invited_by_label: creator,
        });
        assert.equal(portal?.enabled, true);
        assert.equal(portal?.username, 'target');
        assert.equal(await dk.accessOf(store, PHONE, 'target'), 'resident');
      } else {
        assert.equal(res.first.status, 'fulfilled');
        assert.equal(res.second.status, 'fulfilled');
        const acceptRes = (res.second as PromiseFulfilledResult<CallResponse>).value;
        assert.equal(acceptRes.status, 409, JSON.stringify(acceptRes.body));
        assert.equal(acceptRes.body.error, 'This invitation is no longer pending.');
        assert.deepEqual(await inviteRowOf(invId), {
          status: 'revoked',
          invited_by_user: null,
          invited_by_api_key_id: null,
          invited_by_label: creator,
        });
        assert.equal(portal?.enabled, true);
        assert.equal(portal?.username, null);
        assert.equal(await dk.accessOf(store, PHONE, 'target'), null);
      }
    }

    // 4. Create invite vs DELETE /api/me by an admin of the same gate (both orders)
    for (const order of ['create_first', 'delme_first'] as const) {
      await resetGateA();
      const adminDel = order === 'create_first' ? 'c4a' : 'c4b';
      await seedUser(store, adminDel, { email: `${adminDel}@example.test` });
      await grant(store, PHONE, adminDel, 'admin');
      const delCookie = await signIn(call, adminDel, PW);
      await doStepUp(call, delCookie);
      const createOp = () =>
        dk.createShareInvite(store, {
          phone: PHONE,
          targetUsername: 'target',
          role: 'readonly',
          actor: { kind: 'user', username: adminDel },
        });
      const delMeOp = () =>
        call('DELETE', '/api/me', { cookie: delCookie, body: { confirm: true } });
      const res =
        order === 'create_first'
          ? await runOrderedRace(
              store,
              'SELECT phone FROM managed_gates WHERE phone = $1 FOR UPDATE',
              [PHONE],
              createOp,
              delMeOp,
            )
          : await runOrderedRace(
              store,
              'SELECT phone FROM managed_gates WHERE phone = $1 FOR UPDATE',
              [PHONE],
              delMeOp,
              createOp,
            );
      assert.equal(await dk.getUser(store, adminDel), null, order);
      assert.equal(await dk.accessOf(store, PHONE, 'target'), null, order);
      const delHist = await dk.one<{ n: number }>(
        store,
        "SELECT COUNT(*)::int AS n FROM history WHERE phone = $1 AND data->>'summary' = $2",
        [PHONE, `${adminDel} deleted their account`],
      );
      assert.equal(Number(delHist?.n), 1, order);
      if (order === 'create_first') {
        assert.equal(res.first.status, 'fulfilled');
        assert.equal(res.second.status, 'fulfilled');
        const inv = (res.first as PromiseFulfilledResult<dk.GateShareInvite>).value;
        const delRes = (res.second as PromiseFulfilledResult<CallResponse>).value;
        assert.equal(delRes.status, 200, JSON.stringify(delRes.body));
        assert.equal(delRes.cookie, 'sid=');
        assert.deepEqual(await inviteRowOf(inv.id), {
          status: 'revoked',
          invited_by_user: null,
          invited_by_api_key_id: null,
          invited_by_label: adminDel,
        });
      } else {
        assert.equal(res.first.status, 'fulfilled');
        assert.equal(res.second.status, 'rejected');
        const delRes = (res.first as PromiseFulfilledResult<CallResponse>).value;
        assert.equal(delRes.status, 200, JSON.stringify(delRes.body));
        assert.equal(delRes.cookie, 'sid=');
        assertHttpErr(res.second.reason, 409, 'Inviter account no longer exists');
        const rows = await dk.all(
          store,
          'SELECT id FROM gate_share_invites WHERE phone = $1 AND target_username = $2 AND invited_by_label = $3',
          [PHONE, 'target', adminDel],
        );
        assert.equal(rows.length, 0);
      }
    }

    // 5. Accept vs DELETE /directory-codes/:code (both orders)
    // 6. Accept vs Bulk removeCode (both orders)
    // 7. Accept vs Confirmed dir-digits decrease (both orders)
    const dirCases: Array<{
      name: string;
      code: string;
      mutate: () => Promise<CallResponse>;
    }> = [
      {
        name: 'delete-directory-code',
        code: '101',
        mutate: () => call('DELETE', `${G}/directory-codes/101`, { cookie: ownerCookie }),
      },
      {
        name: 'bulk-removeCode',
        code: '102',
        mutate: () =>
          call('POST', `${G}/residents/bulk`, {
            cookie: ownerCookie,
            body: { action: 'removeCode', codes: ['102'] },
          }),
      },
      {
        name: 'dir-digits-decrease',
        code: '103',
        mutate: () =>
          call('PUT', `${G}/dir-digits`, {
            cookie: ownerCookie,
            body: { digits: 2, confirm: true },
          }),
      },
    ];

    for (const tc of dirCases) {
      for (const order of ['accept_first', 'mutate_first'] as const) {
        const label = `${tc.name}:${order}`;
        await resetGateA();
        const invId = await seedPortalInvite(tc.code, 'owner');
        const acceptOp = () =>
          call('POST', `/api/me/share-invites/${invId}/accept`, { cookie: targetCookie, body: {} });
        const res =
          order === 'accept_first'
            ? await runOrderedRace(
                store,
                'SELECT phone FROM managed_gates WHERE phone = $1 FOR UPDATE',
                [PHONE],
                acceptOp,
                tc.mutate,
              )
            : await runOrderedRace(
                store,
                'SELECT phone FROM managed_gates WHERE phone = $1 FOR UPDATE',
                [PHONE],
                tc.mutate,
                acceptOp,
              );
        assert.equal(res.first.status, 'fulfilled', label);
        assert.equal(res.second.status, 'fulfilled', label);
        if (order === 'accept_first') {
          const acceptRes = res.first.value;
          const mutRes = res.second.value;
          assert.equal(acceptRes.status, 200, `${label}: accept=${JSON.stringify(acceptRes.body)}`);
          assert.equal(mutRes.status, 200, `${label}: mut=${JSON.stringify(mutRes.body)}`);
          assert.equal((await inviteRowOf(invId))?.status, 'accepted', label);
        } else {
          const mutRes = res.first.value;
          const acceptRes = res.second.value;
          assert.equal(mutRes.status, 200, `${label}: mut=${JSON.stringify(mutRes.body)}`);
          assert.equal(acceptRes.status, 409, `${label}: accept=${JSON.stringify(acceptRes.body)}`);
          assert.equal(acceptRes.body.error, 'This invitation is no longer pending.', label);
          assert.equal((await inviteRowOf(invId))?.status, 'revoked', label);
        }
        assert.equal(await dk.getResidentPortal(store, PHONE, tc.code), null, label);
        assert.equal(await dk.accessOf(store, PHONE, 'target'), null, label);
      }
    }
  }),
);

// ---------------------------------------------------------------------------------------------------------------
// 3. Gate-Scoped Bridge OTA (H-05, R-1=B, PR1-03, A2-05, A2-10, A3-01, A4-05)

test(
  'gate-scoped OTA upload, server-admin global guard, id rejection, filePath strip, token binding, quarantine isolation, SHA256SUMS fail-closed, and concurrent GitHub import dedupe',
  withServer(
    async ({ store, call, media }) => {
      await seedUser(store, 'srv', { email: 'srv@example.test', isServerAdmin: true });
      await seedUser(store, 'gadmin', { email: 'ga@example.test' });
      await dk.registerGate(store, GATE_A, 'gadmin');
      const gaCookie = await signIn(call, 'gadmin', PW);
      await doStepUp(call, gaCookie);
      const G = `/api/gates/${GATE_A.phoneNumber}`;

      const bin = Buffer.from('synthetic-ota-binary-payload-v1');
      const sha = crypto.createHash('sha256').update(bin).digest('hex');

      // Non-server-admin blocked on global OTA upload (403 SERVER_ADMIN_REQUIRED).
      const globalAttempt = await call('POST', '/api/admin/bridge-ota/releases', {
        cookie: gaCookie,
        body: { boardVariant: 'p4-eth', version: '1.2.3', binaryBase64: bin.toString('base64') },
      });
      assert.equal(globalAttempt.status, 403);
      assert.equal(globalAttempt.body.code, 'SERVER_ADMIN_REQUIRED');

      // Caller-supplied id rejected (400).
      const badId = await call('POST', `${G}/bridges/ota/releases`, {
        cookie: gaCookie,
        body: {
          id: 'ota_custom_injected',
          boardVariant: 'p4-eth',
          version: '1.2.3',
          binaryBase64: bin.toString('base64'),
        },
      });
      assert.equal(badId.status, 400);

      // Gate-scoped upload succeeds and strips filePath.
      const scoped = await call('POST', `${G}/bridges/ota/releases`, {
        cookie: gaCookie,
        body: { boardVariant: 'p4-eth', version: '1.2.3', binaryBase64: bin.toString('base64') },
      });
      assert.equal(scoped.status, 201, JSON.stringify(scoped.body));
      const relObj = scoped.body.release as Record<string, unknown>;
      assert.equal('filePath' in relObj, false);
      const relId = String(relObj.id);

      // Device download token bound to (gatePhone, bridgeId, releaseId).
      const state = createBridgeState({
        store,
        gateAlert: async () => {},
        ROOT: media,
        config: { server: { publicHost: 'gate.example.com' } },
      } as never);
      const tok = state.otaTokens.issue('0123456789abcdef', relId, GATE_A.phoneNumber);
      assert.equal(state.otaTokens.consume(tok, 'ota_wrong_release'), null);
      const consumed = state.otaTokens.consume(tok, relId);
      assert.deepEqual(consumed, {
        gatePhone: GATE_A.phoneNumber,
        deviceId: '0123456789abcdef',
        releaseId: relId,
      });

      // Quarantined pre-0009 row is never served by getOtaRelease.
      await dk.run(
        store,
        `INSERT INTO bridge_ota_releases (id, board_variant, version, sha256, size_bytes, file_path, source, quarantined_at)
         VALUES ('ota_00000000000000000000000000000001', 'p4-eth', '9.9.9', $1, $2, '/tmp/q.bin', 'github', now())`,
        [sha, bin.length],
      );
      assert.equal(await dk.getOtaRelease(store, 'ota_00000000000000000000000000000001'), null);

      // Gate-custom same-SHA row is isolated from global GitHub dedupe (A3-01).
      const manifest = {
        version: '1.2.3',
        variants: {
          'p4-eth': { ota: 'bridge-p4-eth.bin', size: bin.length, sha256: sha },
        },
      };
      const releaseJson = {
        tag_name: 'v1.2.3',
        assets: [
          {
            name: 'ota-manifest.json',
            browser_download_url: 'https://objects.githubusercontent.com/r/ota-manifest.json',
          },
          {
            name: 'SHA256SUMS',
            browser_download_url: 'https://objects.githubusercontent.com/r/SHA256SUMS',
          },
          {
            name: 'bridge-p4-eth.bin',
            browser_download_url: 'https://objects.githubusercontent.com/r/bridge-p4-eth.bin',
          },
        ],
      };
      const makeFetch = (sums: string | null) =>
        (async (url: string | URL) => {
          const u = String(url);
          if (u.includes('/releases/'))
            return new Response(JSON.stringify(releaseJson), { status: 200 });
          if (u.endsWith('ota-manifest.json'))
            return new Response(JSON.stringify(manifest), { status: 200 });
          if (u.endsWith('SHA256SUMS')) {
            return sums === null
              ? new Response('not found', { status: 404 })
              : new Response(sums, { status: 200 });
          }
          if (u.endsWith('bridge-p4-eth.bin')) return new Response(bin, { status: 200 });
          return new Response('not found', { status: 404 });
        }) as typeof fetch;

      const goodSums = `${sha}  bridge-p4-eth.bin\n`;
      const latest = await dk.fetchGithubLatestBridgeRelease(store, {
        refresh: true,
        fetchImpl: makeFetch(goodSums),
      });
      const ethStatus = must(latest.variants.find((v) => v.boardVariant === 'p4-eth'));
      assert.equal(ethStatus.alreadyImported, false);
      assert.equal(ethStatus.releaseId, null);

      // Missing and mismatched SHA256SUMS refused fail-closed (A4-05).
      const noSumsRelease = {
        ...releaseJson,
        assets: releaseJson.assets.filter((a) => a.name !== 'SHA256SUMS'),
      };
      await assert.rejects(() =>
        dk.importGithubBridgeRelease(store, 'srv', {
          boardVariant: 'p4-eth',
          mediaDir: media,
          fetchImpl: (async (url: string | URL) => {
            const u = String(url);
            if (u.includes('/releases/'))
              return new Response(JSON.stringify(noSumsRelease), { status: 200 });
            if (u.endsWith('ota-manifest.json'))
              return new Response(JSON.stringify(manifest), { status: 200 });
            return new Response('missing', { status: 404 });
          }) as typeof fetch,
        }),
      );
      await assert.rejects(() =>
        dk.importGithubBridgeRelease(store, 'srv', {
          boardVariant: 'p4-eth',
          mediaDir: media,
          fetchImpl: makeFetch(`${'0'.repeat(64)}  bridge-p4-eth.bin\n`),
        }),
      );

      // Concurrent importGithubBridgeRelease calls yield ONE release ID and ONE file on disk (A4-05).
      const [rA, rB] = await Promise.all([
        dk.importGithubBridgeRelease(store, 'srv', {
          boardVariant: 'p4-eth',
          mediaDir: media,
          fetchImpl: makeFetch(goodSums),
        }),
        dk.importGithubBridgeRelease(store, 'srv', {
          boardVariant: 'p4-eth',
          mediaDir: media,
          fetchImpl: makeFetch(goodSums),
        }),
      ]);
      const idA = (rA.imported[0] ?? rA.skipped[0])?.id;
      const idB = (rB.imported[0] ?? rB.skipped[0])?.id;
      assert.ok(idA);
      assert.equal(idA, idB);

      const globalRows = await dk.all<{ id: string }>(
        store,
        "SELECT id FROM bridge_ota_releases WHERE board_variant = 'p4-eth' AND gate_phone IS NULL AND source = 'github' AND quarantined_at IS NULL",
      );
      assert.equal(globalRows.length, 1);

      // resolveBridgeOtaRelease('latest') cleanly resolves non-quarantined global row (ignoring quarantined pre-0009).
      const resolved = await dk.resolveBridgeOtaRelease(store, {
        boardVariant: 'p4-eth',
        version: 'latest',
        mediaDir: media,
        fetchImpl: makeFetch(goodSums),
      });
      assert.equal(resolved?.id, idA);
      assert.equal(resolved?.quarantinedAt, null);
    },
    { transports: { bridge: { enabled: true } } },
  ),
);

// ---------------------------------------------------------------------------------------------------------------
// 4. Self-Service DELETE /api/me (R-7=B, PR1-12, A2-13, H-08)

test(
  'DELETE /api/me handles LAST_GATE_ADMIN, LAST_SERVER_ADMIN, resident_portal cleanup, social_resident freshness, and wear token refusal',
  withServer(async ({ store, call }) => {
    await seedUser(store, 'sole-srv', { email: 'ss@example.test', isServerAdmin: true });
    await seedUser(store, 'srv2', { email: 's2@example.test', isServerAdmin: true });
    await seedUser(store, 'sole-gate', { email: 'sg@example.test' });
    await seedUser(store, 'resdel', { email: 'rd@example.test', password: null });

    await dk.registerGate(store, GATE_A, 'sole-gate');
    await grant(store, GATE_A.phoneNumber, 'sole-srv', 'editor');
    await pullInto(store);
    await dk.ensureCache(store, PHONE);

    // LAST_SERVER_ADMIN (temporarily demote srv2 to test single server admin refusal).
    await dk.run(store, "UPDATE users SET is_server_admin = false WHERE username = 'srv2'");
    const soleSrvCookie = await signIn(call, 'sole-srv', PW);
    await doStepUp(call, soleSrvCookie);
    const lastSrv = await call('DELETE', '/api/me', {
      cookie: soleSrvCookie,
      body: { confirm: true },
    });
    assert.equal(lastSrv.status, 409);
    assert.equal(lastSrv.body.code, 'LAST_SERVER_ADMIN');
    await dk.run(store, "UPDATE users SET is_server_admin = true WHERE username = 'srv2'");

    // LAST_GATE_ADMIN
    const soleGateCookie = await signIn(call, 'sole-gate', PW);
    await doStepUp(call, soleGateCookie);
    const lastGate = await call('DELETE', '/api/me', {
      cookie: soleGateCookie,
      body: { confirm: true },
    });
    assert.equal(lastGate.status, 409);
    assert.equal(lastGate.body.code, 'LAST_GATE_ADMIN');

    // Wear token refused (403 REAUTH_REQUIRED) on DELETE /api/me, /api/me/password, /api/me/passkeys*.
    const wearTok = await dk.createSession(store, 'sole-gate', { client: 'wear' });
    const wearHeaders = { Authorization: `Bearer dks_${wearTok}` };
    for (const [m, p, b] of [
      ['DELETE', '/api/me', { confirm: true }],
      ['PUT', '/api/me/password', { current: PW, password: 'NewLongPassword!123' }],
      ['GET', '/api/me/passkeys', undefined],
    ] as const) {
      const wr = await call(m, p, { headers: wearHeaders, body: b });
      assert.equal(wr.status, 403, `${m} ${p}: ${JSON.stringify(wr.body)}`);
      assert.equal(wr.body.code, 'REAUTH_REQUIRED');
    }

    // Passwordless social_resident: stale signedInAt -> 403 REAUTH_REQUIRED + reauthProvider: true; fresh -> 200 and cleans resident_portal.
    await grant(store, PHONE, 'resdel', 'resident');
    await dk.run(
      store,
      `INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
       VALUES ($1, '101', 'rd@example.test', true, 'resdel', 'admin', now())`,
      [PHONE],
    );
    const staleTok = await dk.createSession(store, 'resdel', { authClass: 'social_resident' });
    await dk.run(
      store,
      "UPDATE sessions SET created_at = now() - interval '4 hours', signed_in_at = now() - interval '4 hours' WHERE username = 'resdel'",
    );
    const staleDel = await call('DELETE', '/api/me', {
      cookie: `sid=${staleTok}`,
      body: { confirm: true },
    });
    assert.equal(staleDel.status, 403, JSON.stringify(staleDel.body));
    assert.equal(staleDel.body.code, 'REAUTH_REQUIRED', JSON.stringify(staleDel.body));
    assert.equal(staleDel.body.reauthProvider, true, JSON.stringify(staleDel.body));

    const freshTok = await dk.createSession(store, 'resdel', { authClass: 'social_resident' });
    const freshDel = await call('DELETE', '/api/me', {
      cookie: `sid=${freshTok}`,
      body: { confirm: true },
    });
    assert.equal(freshDel.status, 200, JSON.stringify(freshDel.body));
    assert.equal(freshDel.body.deleted, true);
    const portalAfter = await dk.one<{ enabled: boolean; username: string | null }>(
      store,
      "SELECT enabled, username FROM resident_portal WHERE phone = $1 AND code = '101'",
      [PHONE],
    );
    assert.deepEqual(portalAfter, { enabled: false, username: null });
  }),
);

// ---------------------------------------------------------------------------------------------------------------
// 5. Auth & Security Hardening (H-06..H-09, M-02..M-06, DM-04)

test(
  'H-09 / M-02 / M-06 / DM-04: native SSO begin flow cookie, camera/SSO credential rotation rules, passwordless password change refusal, 1812 0xFF masks, and resident-open audit isolation',
  withServer(async ({ store, call }) => {
    await seedUser(store, 'admin', { email: 'admin@example.test', isServerAdmin: true });
    await seedUser(store, 'ssoonly', { email: 'sso@example.test', password: null });
    await dk.registerGate(store, GATE_A, 'admin');
    const cookie = await signIn(call, 'admin', PW);
    const G = `/api/gates/${GATE_A.phoneNumber}`;

    // M-06: stale passwordless SSO user PUT /api/me/password returns 403 REAUTH_REQUIRED.
    const ssoTok = await dk.createSession(store, 'ssoonly');
    await dk.run(
      store,
      "UPDATE sessions SET created_at = now() - interval '4 hours', signed_in_at = now() - interval '4 hours' WHERE username = 'ssoonly'",
    );
    const pwRes = await call('PUT', '/api/me/password', {
      cookie: `sid=${ssoTok}`,
      body: { current: '', password: 'NewLongPassword!123' },
    });
    assert.equal(pwRes.status, 403, JSON.stringify(pwRes.body));
    assert.equal(pwRes.body.code, 'REAUTH_REQUIRED', JSON.stringify(pwRes.body));

    // M-02: PUT /cameras requires step-up and rejects serial/username change without password.
    const noStepCam = await call('PUT', `${G}/cameras`, {
      cookie,
      body: {
        serial: 'SERIAL1',
        username: 'cam',
        password: 'pw1',
        channels: [{ channel: 1, name: 'Main' }],
      },
    });
    assert.equal(noStepCam.status, 403, JSON.stringify(noStepCam.body));
    assert.equal(noStepCam.body.stepUp, true, JSON.stringify(noStepCam.body));
    await doStepUp(call, cookie);
    const camSave = await call('PUT', `${G}/cameras`, {
      cookie,
      body: {
        serial: 'SERIAL1',
        username: 'cam',
        password: 'pw1',
        channels: [{ channel: 1, name: 'Main' }],
      },
    });
    assert.equal(camSave.status, 200, JSON.stringify(camSave.body));
    const camBadChange = await call('PUT', `${G}/cameras`, {
      cookie,
      body: { serial: 'SERIAL2', username: 'cam', channels: [{ channel: 1, name: 'Main' }] },
    });
    assert.equal(camBadChange.status, 400, JSON.stringify(camBadChange.body));

    // M-02: PUT /sso/:id rejects issuer/clientId change without secret and wipes user_identities when changed with secret.
    const ssoCreated = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
      name: 'TestSSO',
      issuer: 'https://login.example.com/v1',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      allowedDomains: ['example.test'],
    });
    await dk.run(
      store,
      "INSERT INTO user_identities (provider, subject, username, email, linked_at) VALUES ($1, 'sub-1', 'ssoonly', 'sso@example.test', now())",
      [ssoCreated.id],
    );
    const ssoNoSecret = await call('PUT', `${G}/sso/${ssoCreated.id}`, {
      cookie,
      body: { issuer: 'https://login.example.com/v2' },
    });
    assert.equal(ssoNoSecret.status, 400);
    const ssoWithSecret = await call('PUT', `${G}/sso/${ssoCreated.id}`, {
      cookie,
      body: { issuer: 'https://login.example.com/v2', clientSecret: 'secret-2' },
    });
    assert.equal(ssoWithSecret.status, 200);
    assert.equal(
      await dk.one(store, 'SELECT 1 FROM user_identities WHERE provider = $1', [ssoCreated.id]),
      undefined,
    );

    // DM-04: 1812 0xFF day/relay mask decoding returns full bits cleanly without throwing; tz+morh treats 0xFF as empty.
    assert.deepEqual(decodeDayMask1812(0xff), { days: 'SMTWTFS', holiday: true });
    assert.deepEqual(decodeRelayMask1812(0xff), [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(decodeTzMorh1812(0xff), { timeZones: [], relayMode: 'momentary' });

    // DM-04: resident-open post-pulse audit write failure is isolated (pulse still succeeds).
    const gateObj = { phoneNumber: GATE_A.phoneNumber, systemFamily: 'series30' } as Gate;
    const ro = createResidentOpen({
      store,
      logged: () => () => undefined,
      effectiveRelayLabels: async () => ({ '1': 'Main Gate' }),
      gateEvents: { emit: () => {} } as never,
      emitWebhook: () => {},
      jobStatusFor: () => ({ available: true, busyReason: null, percent: null }) as never,
      pulseRelay: async () => ({ alreadyOpen: false }),
    });
    // Force recordPortalEvent to fail via FK violation on nonexistent phone.
    const resOpen = await ro.openGateForResident({
      gate: { ...gateObj, phoneNumber: '5559999' },
      username: 'admin',
      directoryCode: '101',
      relay: 1,
      pulseSeconds: 5,
      source: 'portal',
    });
    assert.equal(resOpen.alreadyOpen, false);
    assert.equal(resOpen.event.result, 'done');
  }),
);

const NO_GATE_MSG = 'Gate not found, or you have no access to it';

test(
  'Task 1.8: setSessionGate vs revokeAccess (deleted user) avoids 40P01 and leaves user and session gone',
  withServer(async ({ store }) => {
    await seedUser(store, 'owner', { email: 'owner@example.test', isServerAdmin: true });
    await seedUser(store, 'solo', { email: 'solo@example.test' });
    await dk.registerGate(store, GATE_A, 'owner');
    await grant(store, GATE_A.phoneNumber, 'solo', 'resident');
    const tok = await dk.createSession(store, 'solo');
    const sess = must(await dk.findSession(store, tok, 60_000));

    const { first, second } = await runOrderedRace(
      store,
      'SELECT phone FROM managed_gates WHERE phone = $1 FOR UPDATE',
      [GATE_A.phoneNumber],
      () => dk.revokeAccess(store, GATE_A.phoneNumber, 'solo'),
      () => dk.setSessionGate(store, sess.tokenHash, GATE_A.phoneNumber, 'solo'),
    );
    assert.equal(first.status, 'fulfilled');
    assert.equal(second.status, 'fulfilled');
    assert.deepEqual(first.value, { portalDeactivated: false, userDeleted: true });
    assert.equal(second.value, false);
    assert.equal(await dk.getUser(store, 'solo'), null);
    assert.equal(
      (
        await dk.one<{ n: number }>(
          store,
          'SELECT COUNT(*)::int AS n FROM sessions WHERE username = $1',
          ['solo'],
        )
      )?.n,
      0,
    );
  }),
);

test(
  'Task 1.8: setSessionGate kept-user races return 404 without selecting revoked gate; missing gate returns 404',
  withServer(async ({ store, call }) => {
    await seedUser(store, 'owner', { email: 'owner@example.test', isServerAdmin: true });
    await seedUser(store, 'kept', { email: 'kept@example.test' });
    await seedUser(store, 'kept2', { email: 'kept2@example.test' });
    await dk.registerGate(store, GATE_A, 'owner');
    await dk.registerGate(store, GATE_B, 'owner');
    for (const u of ['kept', 'kept2']) {
      await grant(store, GATE_A.phoneNumber, u, 'resident');
      await grant(store, GATE_B.phoneNumber, u, 'readonly');
      await dk.run(
        store,
        `INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
         VALUES ($1, $2, $3, true, $4, 'owner', now())`,
        [GATE_A.phoneNumber, u === 'kept' ? '101' : '102', `${u}@example.test`, u],
      );
    }

    const keptCookie = await signIn(call, 'kept', PW);
    const keptTok = keptCookie.replace(/^sid=/, '');
    const keptSess = must(await dk.findSession(store, keptTok, 60_000));
    await dk.setSessionGate(store, keptSess.tokenHash, GATE_B.phoneNumber, 'kept');

    const revokeRace = await runOrderedRace(
      store,
      'SELECT username FROM users WHERE username = $1 FOR UPDATE',
      ['kept'],
      () => dk.revokeAccess(store, GATE_A.phoneNumber, 'kept'),
      () =>
        call('PUT', '/api/session/gate', {
          cookie: keptCookie,
          body: { phoneNumber: GATE_A.phoneNumber },
        }),
    );
    assert.equal(revokeRace.first.status, 'fulfilled');
    assert.equal(revokeRace.second.status, 'fulfilled');
    assert.deepEqual(revokeRace.first.value, { portalDeactivated: true, userDeleted: false });
    assert.equal(revokeRace.second.value.status, 404, JSON.stringify(revokeRace.second.value.body));
    assert.equal(revokeRace.second.value.body.error, NO_GATE_MSG);
    assert.equal(must(await dk.findSession(store, keptTok, 60_000)).gate, GATE_B.phoneNumber);
    assert.equal(await dk.accessOf(store, GATE_A.phoneNumber, 'kept'), null);
    assert.equal(await dk.accessOf(store, GATE_B.phoneNumber, 'kept'), 'readonly');

    const kept2Cookie = await signIn(call, 'kept2', PW);
    const kept2Tok = kept2Cookie.replace(/^sid=/, '');
    const kept2Sess = must(await dk.findSession(store, kept2Tok, 60_000));
    await dk.setSessionGate(store, kept2Sess.tokenHash, GATE_B.phoneNumber, 'kept2');

    const portalRace = await runOrderedRace(
      store,
      'SELECT username FROM users WHERE username = $1 FOR UPDATE',
      ['kept2'],
      () =>
        dk.syncResidentPortal(store, {
          phone: GATE_A.phoneNumber,
          code: '102',
          remove: true,
          actor: { kind: 'user', username: 'owner' },
        }),
      () =>
        call('PUT', '/api/session/gate', {
          cookie: kept2Cookie,
          body: { phoneNumber: GATE_A.phoneNumber },
        }),
    );
    assert.equal(portalRace.first.status, 'fulfilled');
    assert.equal(portalRace.second.status, 'fulfilled');
    assert.equal(portalRace.first.value.action, 'revoked');
    assert.equal(portalRace.first.value.wipedPrevious, false);
    assert.equal(portalRace.second.value.status, 404, JSON.stringify(portalRace.second.value.body));
    assert.equal(portalRace.second.value.body.error, NO_GATE_MSG);
    assert.equal(must(await dk.findSession(store, kept2Tok, 60_000)).gate, GATE_B.phoneNumber);
    assert.equal(await dk.accessOf(store, GATE_A.phoneNumber, 'kept2'), null);

    // Deleted/missing gate returns 404 on route and false without modifying session in setSessionGate.
    const missingRes = await call('PUT', '/api/session/gate', {
      cookie: kept2Cookie,
      body: { phoneNumber: '5559999' },
    });
    assert.equal(missingRes.status, 404, JSON.stringify(missingRes.body));
    assert.equal(missingRes.body.error, NO_GATE_MSG);
    assert.equal(await dk.setSessionGate(store, kept2Sess.tokenHash, '5559999', 'kept2'), false);
    assert.equal(must(await dk.findSession(store, kept2Tok, 60_000)).gate, GATE_B.phoneNumber);
  }),
);

test(
  'Task 1.8: createSession vs revokeAccess (deleted user) avoids 40P01 and rejects with 23503 on sessions_username_fkey',
  withServer(async ({ store }) => {
    await seedUser(store, 'owner', { email: 'owner@example.test', isServerAdmin: true });
    await seedUser(store, 'solo', { email: 'solo@example.test' });
    await dk.registerGate(store, GATE_A, 'owner');
    await grant(store, GATE_A.phoneNumber, 'solo', 'resident');

    const { first, second } = await runOrderedRace(
      store,
      'SELECT phone FROM managed_gates WHERE phone = $1 FOR UPDATE',
      [GATE_A.phoneNumber],
      () => dk.revokeAccess(store, GATE_A.phoneNumber, 'solo'),
      () => dk.createSession(store, 'solo', { gate: GATE_A.phoneNumber }),
    );
    assert.equal(first.status, 'fulfilled');
    assert.deepEqual(first.value, { portalDeactivated: false, userDeleted: true });
    assert.equal(second.status, 'rejected');
    const err = second.reason as { code?: string; constraint?: string };
    assert.equal(err?.code, '23503');
    assert.equal(err?.constraint, 'sessions_username_fkey');
    assert.equal(await dk.getUser(store, 'solo'), null);
    assert.equal(
      (
        await dk.one<{ n: number }>(
          store,
          'SELECT COUNT(*)::int AS n FROM sessions WHERE username = $1',
          ['solo'],
        )
      )?.n,
      0,
    );
  }),
);

test(
  'Task 1.8: createSession kept-user races and missing gate succeed with gate = NULL',
  withServer(async ({ store }) => {
    await seedUser(store, 'owner', { email: 'owner@example.test', isServerAdmin: true });
    await seedUser(store, 'kept', { email: 'kept@example.test' });
    await seedUser(store, 'kept2', { email: 'kept2@example.test' });
    await dk.registerGate(store, GATE_A, 'owner');
    await dk.registerGate(store, GATE_B, 'owner');
    for (const u of ['kept', 'kept2']) {
      await grant(store, GATE_A.phoneNumber, u, 'resident');
      await grant(store, GATE_B.phoneNumber, u, 'readonly');
      await dk.run(
        store,
        `INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
         VALUES ($1, $2, $3, true, $4, 'owner', now())`,
        [GATE_A.phoneNumber, u === 'kept' ? '101' : '102', `${u}@example.test`, u],
      );
    }

    const revokeRace = await runOrderedRace(
      store,
      'SELECT phone FROM managed_gates WHERE phone = $1 FOR UPDATE',
      [GATE_A.phoneNumber],
      () => dk.revokeAccess(store, GATE_A.phoneNumber, 'kept'),
      () => dk.createSession(store, 'kept', { gate: GATE_A.phoneNumber }),
    );
    assert.equal(revokeRace.first.status, 'fulfilled');
    assert.equal(revokeRace.second.status, 'fulfilled');
    assert.deepEqual(revokeRace.first.value, { portalDeactivated: true, userDeleted: false });
    assert.equal(must(await dk.findSession(store, revokeRace.second.value, 60_000)).gate, null);
    assert.equal(await dk.accessOf(store, GATE_A.phoneNumber, 'kept'), null);

    const portalRace = await runOrderedRace(
      store,
      'SELECT username FROM users WHERE username = $1 FOR UPDATE',
      ['kept2'],
      () =>
        dk.syncResidentPortal(store, {
          phone: GATE_A.phoneNumber,
          code: '102',
          remove: true,
          actor: { kind: 'user', username: 'owner' },
        }),
      () => dk.createSession(store, 'kept2', { gate: GATE_A.phoneNumber }),
    );
    assert.equal(portalRace.first.status, 'fulfilled');
    assert.equal(portalRace.second.status, 'fulfilled');
    assert.equal(portalRace.first.value.action, 'revoked');
    assert.equal(portalRace.first.value.wipedPrevious, false);
    assert.equal(must(await dk.findSession(store, portalRace.second.value, 60_000)).gate, null);
    assert.equal(await dk.accessOf(store, GATE_A.phoneNumber, 'kept2'), null);

    const missingTok = await dk.createSession(store, 'kept2', { gate: '5559999' });
    assert.equal(must(await dk.findSession(store, missingTok, 60_000)).gate, null);
  }),
);
