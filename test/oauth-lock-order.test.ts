// Run with: node --test test/oauth-lock-order.test.ts
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import * as dk from '../index.ts';
import {
  bindOAuthConsentSession,
  consumeOAuthConsentAndIssueCode,
  createOAuthConsent,
  exchangeAlexaAuthCode,
  refreshAlexaGrant,
} from '../src/oauth-alexa.ts';
import {
  MCP_DEVICE_GRANT_TYPE,
  MAX_OAUTH_CLIENTS,
  bindMcpConsentSession,
  consumeMcpConsentAndIssueCode,
  createMcpConsent,
  createMcpDeviceAuthorization,
  createMcpDeviceConsent,
  decideMcpDeviceConsent,
  exchangeMcpAuthCode,
  hashOAuthToken,
  pollMcpDeviceCode,
  refreshMcpGrant,
  registerOAuthClient,
  revokeMcpToken,
  sweepMcpOAuth,
} from '../src/oauth-mcp.ts';
import { must } from './helpers/assert.ts';
import { GATE_A, PW, dropStore, testStore, withDir } from './helpers/gate-cache-harness.ts';
import { assertNoDeadlock, runOrderedRace, waitForLockWaiters } from './helpers/ordered-race.ts';

const ORIGIN = 'https://gate.example.com';
const RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT_URI = 'https://client.example.com/cb';
const ALEXA_REDIRECT_URI = 'https://pitangui.amazon.com/api/skill/link/SYNTHETICVENDOR';
const STEP_UP_MS = 180 * 60_000;

function makePkce(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function makeGrant(clientName = 'Test MCP'): dk.McpGrant {
  return {
    clientName,
    scopes: ['doorking:read'],
    relays: {},
    allowActivity: false,
  };
}

async function seedUser(store: dk.Store, username: string): Promise<void> {
  await dk.createUser(store, {
    username,
    password: PW,
    createdBy: 'test',
    mustChangePassword: false,
  });
}

async function seedStrongSession(store: dk.Store, username: string): Promise<string> {
  const raw = await dk.createSession(store, username);
  const hash = hashOAuthToken(raw);
  await dk.run(store, 'UPDATE sessions SET strong_at = now() WHERE token_hash = $1', [hash]);
  return hash;
}

async function registerHybridClient(store: dk.Store): Promise<string> {
  const res = await registerOAuthClient(
    store,
    {
      client_name: 'Hybrid MCP',
      redirect_uris: [REDIRECT_URI],
      grant_types: ['authorization_code', MCP_DEVICE_GRANT_TYPE, 'refresh_token'],
      response_types: ['code'],
    },
    ORIGIN,
  );
  if (!res.ok) throw new Error(res.errorDescription);
  return res.client.clientId;
}

async function issueAndApproveDevice(
  store: dk.Store,
  clientId: string,
  username: string,
  sessionHash: string,
): Promise<{ deviceCode: string }> {
  const browserHash = crypto.randomBytes(32).toString('hex');
  const dev = await createMcpDeviceAuthorization(store, {
    clientId,
    scope: 'doorking:read',
    resource: RESOURCE,
    origin: ORIGIN,
  });
  if (!dev.ok) throw new Error(dev.error);
  const consent = must(
    await createMcpDeviceConsent(store, { userCode: dev.userCode, origin: ORIGIN, browserHash }),
  );
  assert.equal(
    await bindMcpConsentSession(store, {
      consentId: consent.id,
      browserHash,
      username,
      sessionHash,
    }),
    true,
  );
  const decided = await decideMcpDeviceConsent(store, {
    consentId: consent.id,
    browserHash,
    username,
    sessionHash,
    decision: {
      approve: true,
      authClass: 'full',
      grantData: makeGrant(),
      requiredStepUp: 'none',
      stepUpMs: STEP_UP_MS,
    },
  });
  assert.deepEqual(decided, { ok: true, approved: true });
  return { deviceCode: dev.deviceCode };
}

test(
  'consumed device replay vs Settings revoke and vs /revoke never deadlock',
  withDir(async (dir) => {
    const store = await testStore(dir);
    try {
      await seedUser(store, 'alice');
      const sessionHash = await seedStrongSession(store, 'alice');
      const clientId = await registerHybridClient(store);

      // 1. Replay vs Settings revoke (revokeMcpSession)
      const dev1 = await issueAndApproveDevice(store, clientId, 'alice', sessionHash);
      const tok1 = await pollMcpDeviceCode(store, {
        deviceCode: dev1.deviceCode,
        clientId,
        origin: ORIGIN,
        resource: RESOURCE,
      });
      assert.equal(tok1.ok, true);
      const grant1 = must(
        await dk.one<{ grant_id: string }>(
          store,
          'SELECT grant_id FROM oauth_device_codes WHERE device_code_hash = $1',
          [hashOAuthToken(dev1.deviceCode)],
        ),
      ).grant_id;
      // Revoke first, replay second so a device-lock-before-grant-delete bug triggers 40P01.
      const race1 = await runOrderedRace(
        store,
        'SELECT 1 FROM oauth_grants WHERE id = $1 FOR UPDATE',
        [grant1],
        () => dk.revokeMcpSession(store, 'alice', grant1),
        () =>
          pollMcpDeviceCode(store, {
            deviceCode: dev1.deviceCode,
            clientId,
            origin: ORIGIN,
            resource: RESOURCE,
          }),
      );
      assert.equal(race1.first.status, 'fulfilled');
      assert.equal(race1.second.status, 'fulfilled');
      assert.deepEqual(race1.second.value, { ok: false, error: 'invalid_grant' });
      assert.equal(
        await dk.one(store, 'SELECT 1 FROM oauth_grants WHERE id = $1', [grant1]),
        undefined,
      );

      // 2. Replay vs /revoke (revokeMcpToken) — revoke first, replay second.
      const dev2 = await issueAndApproveDevice(store, clientId, 'alice', sessionHash);
      const tok2 = await pollMcpDeviceCode(store, {
        deviceCode: dev2.deviceCode,
        clientId,
        origin: ORIGIN,
        resource: RESOURCE,
      });
      assert.equal(tok2.ok, true);
      if (!tok2.ok) return;
      const grant2 = must(
        await dk.one<{ grant_id: string }>(
          store,
          'SELECT grant_id FROM oauth_device_codes WHERE device_code_hash = $1',
          [hashOAuthToken(dev2.deviceCode)],
        ),
      ).grant_id;
      const race2 = await runOrderedRace(
        store,
        'SELECT 1 FROM oauth_grants WHERE id = $1 FOR UPDATE',
        [grant2],
        () => revokeMcpToken(store, tok2.token.refreshToken, clientId),
        () =>
          pollMcpDeviceCode(store, {
            deviceCode: dev2.deviceCode,
            clientId,
            origin: ORIGIN,
            resource: RESOURCE,
          }),
      );
      assert.equal(race2.first.status, 'fulfilled');
      assert.equal(race2.second.status, 'fulfilled');
      assert.deepEqual(race2.second.value, { ok: false, error: 'invalid_grant' });
      assert.equal(
        await dk.one(store, 'SELECT 1 FROM oauth_grants WHERE id = $1', [grant2]),
        undefined,
      );
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'poll vs user deletion and refresh vs user deletion never deadlock',
  withDir(async (dir) => {
    const store = await testStore(dir);
    try {
      const clientId = await registerHybridClient(store);

      // Poll vs user deletion — deletion first, poll second, held FOR NO KEY UPDATE.
      await seedUser(store, 'delpoll');
      const sess1 = await seedStrongSession(store, 'delpoll');
      const dev = await issueAndApproveDevice(store, clientId, 'delpoll', sess1);
      const racePoll = await runOrderedRace(
        store,
        'SELECT 1 FROM users WHERE username = $1 FOR NO KEY UPDATE',
        ['delpoll'],
        () => dk.deleteUserCompletely(store, 'delpoll'),
        () =>
          pollMcpDeviceCode(store, {
            deviceCode: dev.deviceCode,
            clientId,
            origin: ORIGIN,
            resource: RESOURCE,
          }),
      );
      assert.equal(racePoll.first.status, 'fulfilled');
      assert.equal(racePoll.second.status, 'fulfilled');
      assert.deepEqual(racePoll.second.value, { ok: false, error: 'invalid_grant' });
      assert.equal(
        await dk.one(store, 'SELECT 1 FROM users WHERE username = $1', ['delpoll']),
        undefined,
      );
      assert.equal(
        await dk.one(store, 'SELECT 1 FROM oauth_grants WHERE username = $1', ['delpoll']),
        undefined,
      );

      // MCP refresh vs user deletion — deletion first, refresh second, held FOR NO KEY UPDATE.
      await seedUser(store, 'delref');
      const sess2 = await seedStrongSession(store, 'delref');
      const dev2 = await issueAndApproveDevice(store, clientId, 'delref', sess2);
      const minted = await pollMcpDeviceCode(store, {
        deviceCode: dev2.deviceCode,
        clientId,
        origin: ORIGIN,
        resource: RESOURCE,
      });
      assert.equal(minted.ok, true);
      if (!minted.ok) return;
      const raceRef = await runOrderedRace(
        store,
        'SELECT 1 FROM users WHERE username = $1 FOR NO KEY UPDATE',
        ['delref'],
        () => dk.deleteUserCompletely(store, 'delref'),
        () => refreshMcpGrant(store, { refreshToken: minted.token.refreshToken, clientId }),
      );
      assert.equal(raceRef.first.status, 'fulfilled');
      assert.equal(raceRef.second.status, 'fulfilled');
      assert.deepEqual(raceRef.second.value, { ok: false, error: 'invalid_grant' });
      assert.equal(
        await dk.one(store, 'SELECT 1 FROM users WHERE username = $1', ['delref']),
        undefined,
      );
      assert.equal(
        await dk.one(store, 'SELECT 1 FROM oauth_grants WHERE username = $1', ['delref']),
        undefined,
      );

      // Alexa refresh vs user deletion — deletion first, refresh second, held FOR NO KEY UPDATE.
      await seedUser(store, 'delalexaref');
      const sess3 = await seedStrongSession(store, 'delalexaref');
      const bh3 = crypto.randomBytes(32).toString('hex');
      const pkce3 = makePkce();
      const alexaC = await createOAuthConsent(store, {
        browserHash: bh3,
        clientId: 'dk-alexa',
        redirectUri: ALEXA_REDIRECT_URI,
        state: 's',
        scope: 'doorking:portal',
        codeChallenge: pkce3.challenge,
      });
      await bindOAuthConsentSession(store, {
        consentId: alexaC.id,
        browserHash: bh3,
        username: 'delalexaref',
        sessionHash: sess3,
      });
      const alexaIssued = must(
        await consumeOAuthConsentAndIssueCode(store, {
          consentId: alexaC.id,
          browserHash: bh3,
          username: 'delalexaref',
          sessionHash: sess3,
          authClass: 'full',
          stepUpMs: STEP_UP_MS,
          grantData: makeGrant('Amazon Alexa'),
        }),
      );
      const alexaEx = await exchangeAlexaAuthCode(store, {
        code: alexaIssued.code,
        clientId: 'dk-alexa',
        redirectUri: ALEXA_REDIRECT_URI,
        codeVerifier: pkce3.verifier,
      });
      assert.equal(alexaEx.ok, true);
      if (!alexaEx.ok) return;
      const raceAlexaRef = await runOrderedRace(
        store,
        'SELECT 1 FROM users WHERE username = $1 FOR NO KEY UPDATE',
        ['delalexaref'],
        () => dk.deleteUserCompletely(store, 'delalexaref'),
        () =>
          refreshAlexaGrant(store, {
            refreshToken: alexaEx.token.refreshToken,
            clientId: 'dk-alexa',
          }),
      );
      assert.equal(raceAlexaRef.first.status, 'fulfilled');
      assert.equal(raceAlexaRef.second.status, 'fulfilled');
      assert.deepEqual(raceAlexaRef.second.value, { ok: false, error: 'invalid_grant' });
      assert.equal(
        await dk.one(store, 'SELECT 1 FROM users WHERE username = $1', ['delalexaref']),
        undefined,
      );
      assert.equal(
        await dk.one(store, 'SELECT 1 FROM oauth_grants WHERE username = $1', ['delalexaref']),
        undefined,
      );
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'reset vs revoke, MFA clear vs revoke (including NULL strong_at and two sessions), and device approval vs reset',
  withDir(async (dir) => {
    const store = await testStore(dir);
    try {
      const clientId = await registerHybridClient(store);

      // Reset vs revoke: verify lock order and that no session, grant, code, device row, or consent survives
      await seedUser(store, 'resetter');
      const resetSess = await seedStrongSession(store, 'resetter');
      const devMcp = await issueAndApproveDevice(store, clientId, 'resetter', resetSess);
      const mintedMcp = await pollMcpDeviceCode(store, {
        deviceCode: devMcp.deviceCode,
        clientId,
        origin: ORIGIN,
        resource: RESOURCE,
      });
      assert.equal(mintedMcp.ok, true);
      const mcpGrantId = must(
        await dk.one<{ id: string }>(
          store,
          "SELECT id FROM oauth_grants WHERE username = 'resetter' AND client_type = 'mcp'",
        ),
      ).id;

      // Also seed an approved-but-unredeemed device code and an Alexa auth code
      await issueAndApproveDevice(store, clientId, 'resetter', resetSess);
      const anonDev = await createMcpDeviceAuthorization(store, {
        clientId,
        scope: 'doorking:read',
        resource: RESOURCE,
        origin: ORIGIN,
      });
      assert.equal(anonDev.ok, true);
      const alexaConsent = await createOAuthConsent(store, {
        browserHash: crypto.randomBytes(32).toString('hex'),
        clientId: 'dk-alexa',
        redirectUri: ALEXA_REDIRECT_URI,
        state: 's1',
        scope: 'doorking:portal',
        codeChallenge: makePkce().challenge,
      });
      await bindOAuthConsentSession(store, {
        consentId: alexaConsent.id,
        browserHash: alexaConsent.browserHash,
        username: 'resetter',
        sessionHash: resetSess,
      });
      await consumeOAuthConsentAndIssueCode(store, {
        consentId: alexaConsent.id,
        browserHash: alexaConsent.browserHash,
        username: 'resetter',
        sessionHash: resetSess,
        authClass: 'full',
        stepUpMs: STEP_UP_MS,
        grantData: makeGrant('Amazon Alexa'),
      });

      // Revoke first, reset second.
      const resetRace = await runOrderedRace(
        store,
        'SELECT 1 FROM oauth_grants WHERE id = $1 FOR UPDATE',
        [mcpGrantId],
        () => dk.revokeMcpSession(store, 'resetter', mcpGrantId),
        () => dk.forcePasswordReset(store, 'resetter'),
      );
      assert.equal(resetRace.first.status, 'fulfilled');
      assert.equal(resetRace.second.status, 'fulfilled');
      assert.equal(
        await dk.one(store, "SELECT 1 FROM sessions WHERE username = 'resetter'"),
        undefined,
      );
      assert.equal(
        await dk.one(store, "SELECT 1 FROM oauth_grants WHERE username = 'resetter'"),
        undefined,
      );
      assert.equal(
        await dk.one(store, "SELECT 1 FROM oauth_auth_codes WHERE username = 'resetter'"),
        undefined,
      );
      assert.equal(
        await dk.one(store, "SELECT 1 FROM oauth_device_codes WHERE username = 'resetter'"),
        undefined,
      );
      assert.equal(
        await dk.one(store, "SELECT 1 FROM oauth_consents WHERE username = 'resetter'"),
        undefined,
      );
      if (anonDev.ok) {
        assert.ok(
          await dk.one(store, 'SELECT 1 FROM oauth_device_codes WHERE device_code_hash = $1', [
            hashOAuthToken(anonDev.deviceCode),
          ]),
          'anonymous pending device row must survive password reset',
        );
      }

      // MFA clear vs revoke of a grant with strong_at NULL and two sessions
      await seedUser(store, 'mfauser');
      const mfaSess = await dk.createSession(store, 'mfauser');
      const mfaHash = hashOAuthToken(mfaSess);
      const devMfa = await issueAndApproveDevice(store, clientId, 'mfauser', mfaHash);
      const tokMfa = await pollMcpDeviceCode(store, {
        deviceCode: devMfa.deviceCode,
        clientId,
        origin: ORIGIN,
        resource: RESOURCE,
      });
      assert.equal(tokMfa.ok, true);
      if (!tokMfa.ok) return;
      await refreshMcpGrant(store, { refreshToken: tokMfa.token.refreshToken, clientId });
      const mfaGrant = must(
        await dk.one<{ id: string; strong_at: unknown }>(
          store,
          "SELECT id, strong_at FROM oauth_grants WHERE username = 'mfauser'",
        ),
      );
      assert.equal(mfaGrant.strong_at, null);
      const mfaSessCount = must(
        await dk.one<{ n: number }>(
          store,
          'SELECT COUNT(*)::int AS n FROM sessions WHERE oauth_grant_id = $1',
          [mfaGrant.id],
        ),
      ).n;
      assert.equal(mfaSessCount, 2);

      // Revoke first, MFA clear second.
      const mfaRace = await runOrderedRace(
        store,
        'SELECT 1 FROM oauth_grants WHERE id = $1 FOR UPDATE',
        [mfaGrant.id],
        () => dk.revokeMcpSession(store, 'mfauser', mfaGrant.id),
        () => dk.clearUserMfa(store, 'mfauser'),
      );
      assert.equal(mfaRace.first.status, 'fulfilled');
      assert.equal(mfaRace.second.status, 'fulfilled');
      assert.equal(
        await dk.one(store, 'SELECT 1 FROM oauth_grants WHERE id = $1', [mfaGrant.id]),
        undefined,
      );

      // Device approval vs reset — BOTH orders, held FOR NO KEY UPDATE.
      for (const order of ['approve-first', 'reset-first'] as const) {
        const uname = order === 'approve-first' ? 'apprst1' : 'apprst2';
        await seedUser(store, uname);
        const appSess = await seedStrongSession(store, uname);
        const browserHash = crypto.randomBytes(32).toString('hex');
        const pendingDev = await createMcpDeviceAuthorization(store, {
          clientId,
          scope: 'doorking:read',
          resource: RESOURCE,
          origin: ORIGIN,
        });
        assert.equal(pendingDev.ok, true);
        if (!pendingDev.ok) return;
        const pendingConsent = must(
          await createMcpDeviceConsent(store, {
            userCode: pendingDev.userCode,
            origin: ORIGIN,
            browserHash,
          }),
        );
        await bindMcpConsentSession(store, {
          consentId: pendingConsent.id,
          browserHash,
          username: uname,
          sessionHash: appSess,
        });
        const approveFn = () =>
          decideMcpDeviceConsent(store, {
            consentId: pendingConsent.id,
            browserHash,
            username: uname,
            sessionHash: appSess,
            decision: {
              approve: true,
              authClass: 'full',
              grantData: makeGrant(),
              requiredStepUp: 'none',
              stepUpMs: STEP_UP_MS,
            },
          });
        const resetFn = () => dk.forcePasswordReset(store, uname);
        if (order === 'approve-first') {
          const appRace = await runOrderedRace(
            store,
            'SELECT 1 FROM users WHERE username = $1 FOR NO KEY UPDATE',
            [uname],
            approveFn,
            resetFn,
          );
          assert.equal(appRace.first.status, 'fulfilled');
          assert.equal(appRace.second.status, 'fulfilled');
        } else {
          const appRace = await runOrderedRace(
            store,
            'SELECT 1 FROM users WHERE username = $1 FOR NO KEY UPDATE',
            [uname],
            resetFn,
            approveFn,
          );
          assert.equal(appRace.first.status, 'fulfilled');
          assert.equal(appRace.second.status, 'fulfilled');
          assert.deepEqual(appRace.second.value, { ok: false, error: 'expired' });
        }
        assert.equal(
          await dk.one(store, 'SELECT 1 FROM oauth_device_codes WHERE username = $1', [uname]),
          undefined,
        );
        assert.equal(
          await dk.one(store, 'SELECT 1 FROM oauth_consents WHERE username = $1', [uname]),
          undefined,
        );
      }
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'crossed device consents resets and switch-account binding vs deleteSelfAccount never deadlock',
  withDir(async (dir) => {
    const store = await testStore(dir);
    try {
      const clientId = await registerHybridClient(store);
      await seedUser(store, 'crossa');
      await seedUser(store, 'crossb');
      const sessA = await seedStrongSession(store, 'crossa');
      const sessB = await seedStrongSession(store, 'crossb');
      const bhA = crypto.randomBytes(32).toString('hex');
      const bhB = crypto.randomBytes(32).toString('hex');
      const devA = await createMcpDeviceAuthorization(store, {
        clientId,
        scope: 'doorking:read',
        resource: RESOURCE,
        origin: ORIGIN,
      });
      const devB = await createMcpDeviceAuthorization(store, {
        clientId,
        scope: 'doorking:read',
        resource: RESOURCE,
        origin: ORIGIN,
      });
      assert.ok(devA.ok && devB.ok);
      if (!devA.ok || !devB.ok) return;
      const cA = must(
        await createMcpDeviceConsent(store, {
          userCode: devB.userCode,
          origin: ORIGIN,
          browserHash: bhA,
        }),
      );
      const cB = must(
        await createMcpDeviceConsent(store, {
          userCode: devA.userCode,
          origin: ORIGIN,
          browserHash: bhB,
        }),
      );
      await bindMcpConsentSession(store, {
        consentId: cA.id,
        browserHash: bhA,
        username: 'crossa',
        sessionHash: sessA,
      });
      await bindMcpConsentSession(store, {
        consentId: cB.id,
        browserHash: bhB,
        username: 'crossb',
        sessionHash: sessB,
      });
      // Mark devices approved by the opposite users
      await dk.run(
        store,
        "UPDATE oauth_device_codes SET status = 'approved', username = 'crossa' WHERE device_code_hash = $1",
        [hashOAuthToken(devA.deviceCode)],
      );
      await dk.run(
        store,
        "UPDATE oauth_device_codes SET status = 'approved', username = 'crossb' WHERE device_code_hash = $1",
        [hashOAuthToken(devB.deviceCode)],
      );
      const crossed = await runOrderedRace(
        store,
        "SELECT username FROM users WHERE username IN ('crossa', 'crossb') ORDER BY username FOR NO KEY UPDATE",
        [],
        () => dk.forcePasswordReset(store, 'crossa'),
        () => dk.forcePasswordReset(store, 'crossb'),
      );
      assert.equal(crossed.first.status, 'fulfilled');
      assert.equal(crossed.second.status, 'fulfilled');
      assert.equal(
        await dk.one(store, "SELECT 1 FROM oauth_consents WHERE username IN ('crossa', 'crossb')"),
        undefined,
      );
      assert.equal(
        await dk.one(
          store,
          "SELECT 1 FROM oauth_device_codes WHERE username IN ('crossa', 'crossb')",
        ),
        undefined,
      );

      // Switch-account rebinding (from account A to account B) vs deleteSelfAccount for MCP and Alexa
      await seedUser(store, 'sw_old');
      const oldHash = await seedStrongSession(store, 'sw_old');
      for (const kind of ['mcp', 'alexa'] as const) {
        const uname = `sw_${kind}`;
        await seedUser(store, uname);
        const sHash = await seedStrongSession(store, uname);
        const bh = crypto.randomBytes(32).toString('hex');
        const consentId =
          kind === 'mcp'
            ? (
                await createMcpConsent(store, {
                  browserHash: bh,
                  clientId,
                  redirectUri: REDIRECT_URI,
                  state: 's',
                  scope: 'doorking:read',
                  codeChallenge: makePkce().challenge,
                  resource: RESOURCE,
                  origin: ORIGIN,
                })
              ).id
            : (
                await createOAuthConsent(store, {
                  browserHash: bh,
                  clientId: 'dk-alexa',
                  redirectUri: ALEXA_REDIRECT_URI,
                  state: 's',
                  scope: 'doorking:portal',
                  codeChallenge: makePkce().challenge,
                })
              ).id;
        // Start with the consent already bound to account A before switching to account B.
        const initialBind =
          kind === 'mcp'
            ? await bindMcpConsentSession(store, {
                consentId,
                browserHash: bh,
                username: 'sw_old',
                sessionHash: oldHash,
              })
            : await bindOAuthConsentSession(store, {
                consentId,
                browserHash: bh,
                username: 'sw_old',
                sessionHash: oldHash,
              });
        assert.equal(initialBind, true);

        // oauth_consents has no FK to users: rebind waits on consent row while deleteSelfAccount completes immediately.
        const holder = await store.pool.connect();
        let bindP: Promise<boolean> | undefined;
        try {
          await holder.query('BEGIN');
          const holderPid = Number(
            must((await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0])
              .pid,
          );
          await holder.query('SELECT 1 FROM oauth_consents WHERE id = $1 FOR UPDATE', [consentId]);
          bindP =
            kind === 'mcp'
              ? bindMcpConsentSession(store, {
                  consentId,
                  browserHash: bh,
                  username: uname,
                  sessionHash: sHash,
                })
              : bindOAuthConsentSession(store, {
                  consentId,
                  browserHash: bh,
                  username: uname,
                  sessionHash: sHash,
                });
          await waitForLockWaiters(store, holderPid, 1);
          await dk.deleteSelfAccount(store, uname);
          await holder.query('COMMIT');
          const [bindRes] = await Promise.allSettled([bindP]);
          assertNoDeadlock([bindRes]);
          assert.equal(bindRes.status, 'fulfilled');
          assert.equal(bindRes.value, true);
        } finally {
          await holder.query('ROLLBACK').catch(() => {});
          holder.release();
          if (bindP) await bindP.catch(() => {});
        }
        assert.equal(
          await dk.one(store, 'SELECT 1 FROM users WHERE username = $1', [uname]),
          undefined,
        );
        const finalConsent = await dk.one<{ username: string }>(
          store,
          'SELECT username FROM oauth_consents WHERE id = $1',
          [consentId],
        );
        assert.equal(finalConsent?.username, uname);
      }
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'Alexa enqueue races revokeAccess, reset with two grants, and paused refreshAlexaGrant',
  withDir(async (dir) => {
    const store = await testStore(dir);
    try {
      await seedUser(store, 'owner');
      await dk.registerGate(store, GATE_A, 'owner');
      await seedUser(store, 'alexa_u');
      await dk.run(
        store,
        "INSERT INTO gate_access (phone, username, role, granted_by, granted_at) VALUES ($1, 'alexa_u', 'resident', 'owner', now())",
        [GATE_A.phoneNumber],
      );
      const seedAlexaGrant = async (
        username: string,
      ): Promise<{ grantId: string; refreshToken: string }> => {
        const sHash = await seedStrongSession(store, username);
        const bh = crypto.randomBytes(32).toString('hex');
        const pkce = makePkce();
        const consent = await createOAuthConsent(store, {
          browserHash: bh,
          clientId: 'dk-alexa',
          redirectUri: ALEXA_REDIRECT_URI,
          state: 's',
          scope: 'doorking:portal',
          codeChallenge: pkce.challenge,
        });
        await bindOAuthConsentSession(store, {
          consentId: consent.id,
          browserHash: bh,
          username,
          sessionHash: sHash,
        });
        const issued = must(
          await consumeOAuthConsentAndIssueCode(store, {
            consentId: consent.id,
            browserHash: bh,
            username,
            sessionHash: sHash,
            authClass: 'full',
            stepUpMs: STEP_UP_MS,
            grantData: {
              clientName: 'Amazon Alexa',
              scopes: ['doorking:portal'],
              relays: { [GATE_A.phoneNumber]: [0] },
              allowActivity: false,
            },
          }),
        );
        const ex = await exchangeAlexaAuthCode(store, {
          code: issued.code,
          clientId: 'dk-alexa',
          redirectUri: ALEXA_REDIRECT_URI,
          codeVerifier: pkce.verifier,
        });
        if (!ex.ok) throw new Error(ex.error);
        const grantId = must(
          await dk.one<{ id: string }>(
            store,
            'SELECT id FROM oauth_grants WHERE refresh_token_hash = $1',
            [hashOAuthToken(ex.token.refreshToken)],
          ),
        ).id;
        await dk.run(
          store,
          `INSERT INTO alexa_event_grants (grant_id, region, lwa_access_token_enc, lwa_refresh_token_enc, lwa_expires_at)
         VALUES ($1, 'na', 'enc-a', 'enc-r', now() + INTERVAL '1 hour')`,
          [grantId],
        );
        return { grantId, refreshToken: ex.token.refreshToken };
      };

      const g1 = await seedAlexaGrant('alexa_u');
      const g2 = await seedAlexaGrant('alexa_u');

      // Enqueue while refreshAlexaGrant is paused after its UPDATE (holder holds LOCK TABLE sessions IN SHARE MODE)
      const holder = await store.pool.connect();
      let refreshP: Promise<{ ok: boolean }> | undefined;
      try {
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE sessions IN SHARE MODE');
        refreshP = refreshAlexaGrant(store, {
          refreshToken: g1.refreshToken,
          clientId: 'dk-alexa',
        });
        const holderPid = Number(
          must((await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]).pid,
        );
        await waitForLockWaiters(store, holderPid, 1);

        const enqueued = await dk.enqueueAlexaEventsForRelayChange(store, {
          phone: GATE_A.phoneNumber,
          relay: 0,
          payload: { lockState: 'LOCKED' },
        });
        assert.equal(enqueued, 2, 'enqueue must not skip grant locked only by plain UPDATE');
        await holder.query('COMMIT');
        const refreshRes = await refreshP;
        assert.equal(refreshRes.ok, true, 'paused refreshAlexaGrant must succeed after commit');
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        holder.release();
        if (refreshP) await refreshP.catch(() => {});
      }

      // Enqueue vs reset of user with two grants: enqueue uses SKIP LOCKED so it returns without blocking on locked grants.
      const resetHolder = await store.pool.connect();
      let resetP: Promise<{ sessionsRevoked: number }> | undefined;
      try {
        await resetHolder.query('BEGIN');
        const holderPid = Number(
          must((await resetHolder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0])
            .pid,
        );
        await resetHolder.query('SELECT 1 FROM oauth_grants WHERE id = $1 FOR UPDATE', [
          g1.grantId,
        ]);
        resetP = dk.forcePasswordReset(store, 'alexa_u');
        await waitForLockWaiters(store, holderPid, 1);
        const enqDuringReset = await dk.enqueueAlexaEventsForRelayChange(store, {
          phone: GATE_A.phoneNumber,
          relay: 0,
          payload: { lockState: 'UNLOCKED' },
        });
        assert.ok(enqDuringReset >= 0 && enqDuringReset <= 1);
        await resetHolder.query('COMMIT');
        const [resetRes] = await Promise.allSettled([resetP]);
        assertNoDeadlock([resetRes]);
        assert.equal(resetRes.status, 'fulfilled');
      } finally {
        await resetHolder.query('ROLLBACK').catch(() => {});
        resetHolder.release();
        if (resetP) await resetP.catch(() => {});
      }
      assert.equal(
        await dk.one(store, "SELECT 1 FROM oauth_grants WHERE username = 'alexa_u'"),
        undefined,
      );
      assert.ok(g2.grantId);

      // Enqueue vs revokeAccess
      await seedAlexaGrant('alexa_u');
      const revokeRace = await runOrderedRace(
        store,
        'SELECT 1 FROM managed_gates WHERE phone = $1 FOR UPDATE',
        [GATE_A.phoneNumber],
        () => dk.revokeAccess(store, GATE_A.phoneNumber, 'alexa_u', { actorIsServerAdmin: true }),
        () =>
          dk.enqueueAlexaEventsForRelayChange(store, {
            phone: GATE_A.phoneNumber,
            relay: 0,
            payload: { lockState: 'LOCKED' },
          }),
      );
      assert.equal(revokeRace.first.status, 'fulfilled');
      assert.equal(revokeRace.second.status, 'fulfilled');
      assert.equal(
        await dk.one(store, "SELECT 1 FROM users WHERE username = 'alexa_u'"),
        undefined,
      );
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'device expiring while poll waits for lock returns expired_token',
  withDir(async (dir) => {
    const store = await testStore(dir);
    try {
      await seedUser(store, 'expuser');
      const clientId = await registerHybridClient(store);
      const dev = await createMcpDeviceAuthorization(store, {
        clientId,
        scope: 'doorking:read',
        resource: RESOURCE,
        origin: ORIGIN,
      });
      assert.equal(dev.ok, true);
      if (!dev.ok) return;
      const hash = hashOAuthToken(dev.deviceCode);
      await dk.run(
        store,
        "UPDATE oauth_device_codes SET expires_at = now() + INTERVAL '250 milliseconds' WHERE device_code_hash = $1",
        [hash],
      );
      const holder = await store.pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(
          'SELECT 1 FROM oauth_device_codes WHERE device_code_hash = $1 FOR UPDATE',
          [hash],
        );
        const holderPid = Number(
          must((await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]).pid,
        );
        const pollP = pollMcpDeviceCode(store, {
          deviceCode: dev.deviceCode,
          clientId,
          origin: ORIGIN,
          resource: RESOURCE,
        });
        await waitForLockWaiters(store, holderPid, 1);
        await delay(350);
        await holder.query('COMMIT');
        assert.deepEqual(await pollP, { ok: false, error: 'expired_token' });
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        holder.release();
      }
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'revoking a rotated dkr_ works inside and outside 30s grace; forged and wrong-client tokens delete nothing',
  withDir(async (dir) => {
    const store = await testStore(dir);
    try {
      await seedUser(store, 'rotuser');
      const sHash = await seedStrongSession(store, 'rotuser');
      const clientId = await registerHybridClient(store);

      // Inside 30s grace
      const dev1 = await issueAndApproveDevice(store, clientId, 'rotuser', sHash);
      const first1 = await pollMcpDeviceCode(store, {
        deviceCode: dev1.deviceCode,
        clientId,
        origin: ORIGIN,
        resource: RESOURCE,
      });
      assert.equal(first1.ok, true);
      if (!first1.ok) return;
      const rotated1 = await refreshMcpGrant(store, {
        refreshToken: first1.token.refreshToken,
        clientId,
      });
      assert.equal(rotated1.ok, true);
      assert.equal(await revokeMcpToken(store, 'dkr_deadbeefdeadbeef_00_00'), false);
      assert.equal(await revokeMcpToken(store, first1.token.refreshToken, 'dkc_wrong'), false);
      assert.equal(
        (
          await dk.one<{ n: number }>(
            store,
            "SELECT COUNT(*)::int AS n FROM oauth_grants WHERE username = 'rotuser'",
          )
        )?.n,
        1,
      );
      assert.equal(await revokeMcpToken(store, first1.token.refreshToken, clientId), true);
      assert.equal(
        (
          await dk.one<{ n: number }>(
            store,
            "SELECT COUNT(*)::int AS n FROM oauth_grants WHERE username = 'rotuser'",
          )
        )?.n,
        0,
      );

      // Outside 30s grace
      const dev2 = await issueAndApproveDevice(store, clientId, 'rotuser', sHash);
      const first2 = await pollMcpDeviceCode(store, {
        deviceCode: dev2.deviceCode,
        clientId,
        origin: ORIGIN,
        resource: RESOURCE,
      });
      assert.equal(first2.ok, true);
      if (!first2.ok) return;
      const rotated2 = await refreshMcpGrant(store, {
        refreshToken: first2.token.refreshToken,
        clientId,
      });
      assert.equal(rotated2.ok, true);
      await dk.run(
        store,
        "UPDATE sessions SET created_at = now() - INTERVAL '60 seconds' WHERE username = 'rotuser' AND oauth_grant_id IS NOT NULL",
      );
      assert.equal(await revokeMcpToken(store, first2.token.refreshToken, clientId), true);
      assert.equal(
        (
          await dk.one<{ n: number }>(
            store,
            "SELECT COUNT(*)::int AS n FROM oauth_grants WHERE username = 'rotuser'",
          )
        )?.n,
        0,
      );
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'device issuance races client eviction at cap and sweep, always keeping client intact or returning invalid_client',
  withDir(async (dir) => {
    const store = await testStore(dir);
    try {
      const oldest = await registerOAuthClient(
        store,
        {
          client_name: 'Oldest Device Client',
          grant_types: [MCP_DEVICE_GRANT_TYPE],
        },
        ORIGIN,
      );
      assert.equal(oldest.ok, true);
      if (!oldest.ok) return;
      await dk.run(
        store,
        "UPDATE oauth_clients SET created_at = now() - INTERVAL '120 days', last_used_at = NULL WHERE client_id = $1",
        [oldest.client.clientId],
      );

      for (let i = 1; i < MAX_OAUTH_CLIENTS; i++) {
        const r = await registerOAuthClient(
          store,
          { client_name: `Fill ${i}`, grant_types: [MCP_DEVICE_GRANT_TYPE] },
          ORIGIN,
        );
        assert.equal(r.ok, true);
      }

      // Race 1: eviction at MAX_OAUTH_CLIENTS vs device issuance on oldest client (ordered via advisory lock).
      const evictRace = await runOrderedRace(
        store,
        "SELECT pg_advisory_xact_lock(hashtext(current_schema() || ':oauth_clients'))",
        [],
        () =>
          registerOAuthClient(
            store,
            { client_name: 'Overflow Client', grant_types: [MCP_DEVICE_GRANT_TYPE] },
            ORIGIN,
          ),
        () =>
          createMcpDeviceAuthorization(store, {
            clientId: oldest.client.clientId,
            scope: 'doorking:read',
            resource: RESOURCE,
            origin: ORIGIN,
          }),
      );
      assert.equal(evictRace.first.status, 'fulfilled');
      assert.equal(evictRace.second.status, 'fulfilled');
      assert.ok(evictRace.first.value.ok || evictRace.first.value.error === 'too_many_clients');
      if (evictRace.second.value.ok) {
        assert.ok(
          await dk.one(store, 'SELECT 1 FROM oauth_clients WHERE client_id = $1', [
            oldest.client.clientId,
          ]),
          'client with issued device code must remain intact after eviction race',
        );
      } else {
        assert.equal(evictRace.second.value.error, 'invalid_client');
      }

      // Race 2: sweepMcpOAuth vs device issuance on a stale client (ordered via advisory lock).
      const stale = await registerOAuthClient(
        store,
        { client_name: 'Stale Sweep Client', grant_types: [MCP_DEVICE_GRANT_TYPE] },
        ORIGIN,
      );
      assert.equal(stale.ok, true);
      if (!stale.ok) return;
      await dk.run(
        store,
        "UPDATE oauth_clients SET created_at = now() - INTERVAL '120 days', last_used_at = NULL WHERE client_id = $1",
        [stale.client.clientId],
      );
      const sweepRace = await runOrderedRace(
        store,
        "SELECT pg_advisory_xact_lock(hashtext(current_schema() || ':oauth_clients'))",
        [],
        () => sweepMcpOAuth(store),
        () =>
          createMcpDeviceAuthorization(store, {
            clientId: stale.client.clientId,
            scope: 'doorking:read',
            resource: RESOURCE,
            origin: ORIGIN,
          }),
      );
      assert.equal(sweepRace.first.status, 'fulfilled');
      assert.equal(sweepRace.second.status, 'fulfilled');
      if (sweepRace.second.value.ok) {
        assert.ok(
          await dk.one(store, 'SELECT 1 FROM oauth_clients WHERE client_id = $1', [
            stale.client.clientId,
          ]),
          'client with issued device code must remain intact after sweep race',
        );
      } else {
        assert.equal(sweepRace.second.value.error, 'invalid_client');
      }
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'approval recheck after MFA clear and deleted session preserves consent and drops strong_at',
  withDir(async (dir) => {
    const store = await testStore(dir);
    try {
      await seedUser(store, 'mfarace');
      const sHash = await seedStrongSession(store, 'mfarace');
      const clientId = await registerHybridClient(store);
      const bh = crypto.randomBytes(32).toString('hex');

      // Device flow: MFA cleared before consume -> STRONG_AUTH_REQUIRED, consent preserved, low-privilege approval stores strong_at NULL
      const dev = await createMcpDeviceAuthorization(store, {
        clientId,
        scope: 'doorking:read',
        resource: RESOURCE,
        origin: ORIGIN,
      });
      assert.equal(dev.ok, true);
      if (!dev.ok) return;
      const dConsent = must(
        await createMcpDeviceConsent(store, {
          userCode: dev.userCode,
          origin: ORIGIN,
          browserHash: bh,
        }),
      );
      await bindMcpConsentSession(store, {
        consentId: dConsent.id,
        browserHash: bh,
        username: 'mfarace',
        sessionHash: sHash,
      });
      const dMfaRace = await runOrderedRace(
        store,
        "SELECT 1 FROM users WHERE username = 'mfarace' FOR NO KEY UPDATE",
        [],
        () => dk.clearUserMfa(store, 'mfarace'),
        () =>
          decideMcpDeviceConsent(store, {
            consentId: dConsent.id,
            browserHash: bh,
            username: 'mfarace',
            sessionHash: sHash,
            decision: {
              approve: true,
              authClass: 'full',
              grantData: makeGrant(),
              requiredStepUp: 'strong',
              stepUpMs: STEP_UP_MS,
            },
          }),
      );
      assert.equal(dMfaRace.first.status, 'fulfilled');
      assert.equal(dMfaRace.second.status, 'fulfilled');
      assert.deepEqual(dMfaRace.second.value, { ok: false, error: 'STRONG_AUTH_REQUIRED' });
      assert.ok(await dk.one(store, 'SELECT 1 FROM oauth_consents WHERE id = $1', [dConsent.id]));
      const anyBlocked = await decideMcpDeviceConsent(store, {
        consentId: dConsent.id,
        browserHash: bh,
        username: 'mfarace',
        sessionHash: sHash,
        decision: {
          approve: true,
          authClass: 'full',
          grantData: makeGrant(),
          requiredStepUp: 'any',
          stepUpMs: STEP_UP_MS,
        },
      });
      assert.deepEqual(anyBlocked, { ok: false, error: 'STEP_UP_REQUIRED' });
      const lowOk = await decideMcpDeviceConsent(store, {
        consentId: dConsent.id,
        browserHash: bh,
        username: 'mfarace',
        sessionHash: sHash,
        decision: {
          approve: true,
          authClass: 'full',
          grantData: makeGrant(),
          requiredStepUp: 'none',
          stepUpMs: STEP_UP_MS,
        },
      });
      assert.deepEqual(lowOk, { ok: true, approved: true });
      assert.equal(
        (
          await dk.one<{ strong_at: unknown }>(
            store,
            'SELECT strong_at FROM oauth_device_codes WHERE device_code_hash = $1',
            [hashOAuthToken(dev.deviceCode)],
          )
        )?.strong_at,
        null,
      );

      // Auth-code flow: MFA cleared before consume -> STRONG_AUTH_REQUIRED, consent preserved, deleted session -> expired
      const aConsent = await createMcpConsent(store, {
        browserHash: bh,
        clientId,
        redirectUri: REDIRECT_URI,
        state: 'st',
        scope: 'doorking:read',
        codeChallenge: makePkce().challenge,
        resource: RESOURCE,
        origin: ORIGIN,
      });
      await bindMcpConsentSession(store, {
        consentId: aConsent.id,
        browserHash: bh,
        username: 'mfarace',
        sessionHash: sHash,
      });
      await dk.run(store, 'UPDATE sessions SET strong_at = now() WHERE token_hash = $1', [sHash]);
      const aMfaRace = await runOrderedRace(
        store,
        "SELECT 1 FROM users WHERE username = 'mfarace' FOR NO KEY UPDATE",
        [],
        () => dk.clearUserMfa(store, 'mfarace'),
        () =>
          consumeMcpConsentAndIssueCode(store, {
            consentId: aConsent.id,
            browserHash: bh,
            username: 'mfarace',
            sessionHash: sHash,
            authClass: 'full',
            grantData: makeGrant(),
            requiredStepUp: 'strong',
            stepUpMs: STEP_UP_MS,
          }),
      );
      assert.equal(aMfaRace.first.status, 'fulfilled');
      assert.equal(aMfaRace.second.status, 'fulfilled');
      assert.deepEqual(aMfaRace.second.value, { ok: false, error: 'STRONG_AUTH_REQUIRED' });
      assert.ok(await dk.one(store, 'SELECT 1 FROM oauth_consents WHERE id = $1', [aConsent.id]));

      await dk.run(store, 'DELETE FROM sessions WHERE token_hash = $1', [sHash]);
      const deletedRes = await consumeMcpConsentAndIssueCode(store, {
        consentId: aConsent.id,
        browserHash: bh,
        username: 'mfarace',
        sessionHash: sHash,
        authClass: 'full',
        grantData: makeGrant(),
        requiredStepUp: 'none',
        stepUpMs: STEP_UP_MS,
      });
      assert.deepEqual(deletedRes, { ok: false, error: 'expired' });
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'pollMcpDeviceCode enforces origin, slow_down 500ms tolerance, fragment rejection, and 10m sweep retention',
  withDir(async (dir) => {
    const store = await testStore(dir);
    try {
      const clientId = await registerHybridClient(store);
      const dev = await createMcpDeviceAuthorization(store, {
        clientId,
        scope: 'doorking:read',
        resource: RESOURCE,
        origin: ORIGIN,
      });
      assert.equal(dev.ok, true);
      if (!dev.ok) return;

      // Wrong origin without resource -> invalid_grant, no mutation
      assert.deepEqual(
        await pollMcpDeviceCode(store, {
          deviceCode: dev.deviceCode,
          clientId,
          origin: 'https://other.example.com',
        }),
        { ok: false, error: 'invalid_grant' },
      );
      assert.equal(
        (
          await dk.one<{ last_poll_at: unknown }>(
            store,
            'SELECT last_poll_at FROM oauth_device_codes WHERE device_code_hash = $1',
            [hashOAuthToken(dev.deviceCode)],
          )
        )?.last_poll_at,
        null,
      );

      // Fragment in resource -> invalid_target
      assert.deepEqual(
        await pollMcpDeviceCode(store, {
          deviceCode: dev.deviceCode,
          clientId,
          origin: ORIGIN,
          resource: `${RESOURCE}#frag`,
        }),
        { ok: false, error: 'invalid_target' },
      );

      // First poll -> authorization_pending; immediate second poll -> slow_down (+5s)
      assert.deepEqual(
        await pollMcpDeviceCode(store, { deviceCode: dev.deviceCode, clientId, origin: ORIGIN }),
        { ok: false, error: 'authorization_pending' },
      );
      assert.deepEqual(
        await pollMcpDeviceCode(store, { deviceCode: dev.deviceCode, clientId, origin: ORIGIN }),
        { ok: false, error: 'slow_down' },
      );
      assert.equal(
        (
          await dk.one<{ interval_seconds: number }>(
            store,
            'SELECT interval_seconds FROM oauth_device_codes WHERE device_code_hash = $1',
            [hashOAuthToken(dev.deviceCode)],
          )
        )?.interval_seconds,
        10,
      );

      // 500ms tolerance: set last_poll_at to 9.6s ago (interval 10s - 500ms = 9.5s) -> pending, not slow_down
      await dk.run(
        store,
        "UPDATE oauth_device_codes SET last_poll_at = now() - INTERVAL '9600 milliseconds' WHERE device_code_hash = $1",
        [hashOAuthToken(dev.deviceCode)],
      );
      assert.deepEqual(
        await pollMcpDeviceCode(store, { deviceCode: dev.deviceCode, clientId, origin: ORIGIN }),
        { ok: false, error: 'authorization_pending' },
      );

      // Sweep retains expired device code for 10m before pruning
      await dk.run(
        store,
        "UPDATE oauth_device_codes SET expires_at = now() - INTERVAL '5 minutes' WHERE device_code_hash = $1",
        [hashOAuthToken(dev.deviceCode)],
      );
      const sweptEarly = await sweepMcpOAuth(store);
      assert.equal(sweptEarly.deviceCodes, 0);
      assert.deepEqual(
        await pollMcpDeviceCode(store, { deviceCode: dev.deviceCode, clientId, origin: ORIGIN }),
        { ok: false, error: 'expired_token' },
      );

      await dk.run(
        store,
        "UPDATE oauth_device_codes SET expires_at = now() - INTERVAL '11 minutes' WHERE device_code_hash = $1",
        [hashOAuthToken(dev.deviceCode)],
      );
      const sweptLate = await sweepMcpOAuth(store);
      assert.equal(sweptLate.deviceCodes, 1);
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'reset before every MCP and Alexa issuer leaves no grant, code, or device row (FOR NO KEY UPDATE owner lock)',
  withDir(async (dir) => {
    const store = await testStore(dir);
    try {
      const clientId = await registerHybridClient(store);

      // 1a. Reset first, MCP auth-code approval second -> expired
      await seedUser(store, 'rst_mcp_app');
      const s1 = await seedStrongSession(store, 'rst_mcp_app');
      await issueAndApproveDevice(store, clientId, 'rst_mcp_app', s1);
      const bh1 = crypto.randomBytes(32).toString('hex');
      const pkce1 = makePkce();
      const c1 = await createMcpConsent(store, {
        browserHash: bh1,
        clientId,
        redirectUri: REDIRECT_URI,
        state: 's1',
        scope: 'doorking:read',
        codeChallenge: pkce1.challenge,
        resource: RESOURCE,
        origin: ORIGIN,
      });
      await bindMcpConsentSession(store, {
        consentId: c1.id,
        browserHash: bh1,
        username: 'rst_mcp_app',
        sessionHash: s1,
      });
      const r1 = await runOrderedRace(
        store,
        'SELECT 1 FROM users WHERE username = $1 FOR NO KEY UPDATE',
        ['rst_mcp_app'],
        () => dk.forcePasswordReset(store, 'rst_mcp_app'),
        () =>
          consumeMcpConsentAndIssueCode(store, {
            consentId: c1.id,
            browserHash: bh1,
            username: 'rst_mcp_app',
            sessionHash: s1,
            authClass: 'full',
            grantData: makeGrant(),
            requiredStepUp: 'none',
            stepUpMs: STEP_UP_MS,
          }),
      );
      assert.equal(r1.first.status, 'fulfilled');
      assert.equal(r1.second.status, 'fulfilled');
      assert.deepEqual(r1.second.value, { ok: false, error: 'expired' });
      assert.equal(
        await dk.one(store, "SELECT 1 FROM oauth_auth_codes WHERE username = 'rst_mcp_app'"),
        undefined,
      );
      assert.equal(
        await dk.one(store, "SELECT 1 FROM oauth_grants WHERE username = 'rst_mcp_app'"),
        undefined,
      );

      // 1b. Reset first, MCP auth-code exchange second -> invalid_grant
      await seedUser(store, 'rst_mcp_ex');
      const s2 = await seedStrongSession(store, 'rst_mcp_ex');
      await issueAndApproveDevice(store, clientId, 'rst_mcp_ex', s2);
      const bh2 = crypto.randomBytes(32).toString('hex');
      const pkce2 = makePkce();
      const c2 = await createMcpConsent(store, {
        browserHash: bh2,
        clientId,
        redirectUri: REDIRECT_URI,
        state: 's2',
        scope: 'doorking:read',
        codeChallenge: pkce2.challenge,
        resource: RESOURCE,
        origin: ORIGIN,
      });
      await bindMcpConsentSession(store, {
        consentId: c2.id,
        browserHash: bh2,
        username: 'rst_mcp_ex',
        sessionHash: s2,
      });
      const mcpIssued = await consumeMcpConsentAndIssueCode(store, {
        consentId: c2.id,
        browserHash: bh2,
        username: 'rst_mcp_ex',
        sessionHash: s2,
        authClass: 'full',
        grantData: makeGrant(),
        requiredStepUp: 'none',
        stepUpMs: STEP_UP_MS,
      });
      assert.equal(mcpIssued.ok, true);
      if (!mcpIssued.ok) return;
      const r2 = await runOrderedRace(
        store,
        'SELECT 1 FROM users WHERE username = $1 FOR NO KEY UPDATE',
        ['rst_mcp_ex'],
        () => dk.forcePasswordReset(store, 'rst_mcp_ex'),
        () =>
          exchangeMcpAuthCode(store, {
            code: mcpIssued.code,
            clientId,
            redirectUri: REDIRECT_URI,
            codeVerifier: pkce2.verifier,
            resource: RESOURCE,
          }),
      );
      assert.equal(r2.first.status, 'fulfilled');
      assert.equal(r2.second.status, 'fulfilled');
      assert.deepEqual(r2.second.value, { ok: false, error: 'invalid_grant' });
      assert.equal(
        await dk.one(store, "SELECT 1 FROM oauth_auth_codes WHERE username = 'rst_mcp_ex'"),
        undefined,
      );
      assert.equal(
        await dk.one(store, "SELECT 1 FROM oauth_grants WHERE username = 'rst_mcp_ex'"),
        undefined,
      );

      // 1c. Reset first, Alexa auth-code approval second -> null
      await seedUser(store, 'rst_alexa_app');
      const s3 = await seedStrongSession(store, 'rst_alexa_app');
      await issueAndApproveDevice(store, clientId, 'rst_alexa_app', s3);
      const bh3 = crypto.randomBytes(32).toString('hex');
      const c3 = await createOAuthConsent(store, {
        browserHash: bh3,
        clientId: 'dk-alexa',
        redirectUri: ALEXA_REDIRECT_URI,
        state: 's3',
        scope: 'doorking:portal',
        codeChallenge: makePkce().challenge,
      });
      await bindOAuthConsentSession(store, {
        consentId: c3.id,
        browserHash: bh3,
        username: 'rst_alexa_app',
        sessionHash: s3,
      });
      const r3 = await runOrderedRace(
        store,
        'SELECT 1 FROM users WHERE username = $1 FOR NO KEY UPDATE',
        ['rst_alexa_app'],
        () => dk.forcePasswordReset(store, 'rst_alexa_app'),
        () =>
          consumeOAuthConsentAndIssueCode(store, {
            consentId: c3.id,
            browserHash: bh3,
            username: 'rst_alexa_app',
            sessionHash: s3,
            authClass: 'full',
            stepUpMs: STEP_UP_MS,
            grantData: makeGrant('Amazon Alexa'),
          }),
      );
      assert.equal(r3.first.status, 'fulfilled');
      assert.equal(r3.second.status, 'fulfilled');
      assert.equal(r3.second.value, null);
      assert.equal(
        await dk.one(store, "SELECT 1 FROM oauth_auth_codes WHERE username = 'rst_alexa_app'"),
        undefined,
      );
      assert.equal(
        await dk.one(store, "SELECT 1 FROM oauth_grants WHERE username = 'rst_alexa_app'"),
        undefined,
      );

      // 1d. Reset first, Alexa auth-code exchange second -> invalid_grant
      await seedUser(store, 'rst_alexa_ex');
      const s4 = await seedStrongSession(store, 'rst_alexa_ex');
      await issueAndApproveDevice(store, clientId, 'rst_alexa_ex', s4);
      const bh4 = crypto.randomBytes(32).toString('hex');
      const pkce4 = makePkce();
      const c4 = await createOAuthConsent(store, {
        browserHash: bh4,
        clientId: 'dk-alexa',
        redirectUri: ALEXA_REDIRECT_URI,
        state: 's4',
        scope: 'doorking:portal',
        codeChallenge: pkce4.challenge,
      });
      await bindOAuthConsentSession(store, {
        consentId: c4.id,
        browserHash: bh4,
        username: 'rst_alexa_ex',
        sessionHash: s4,
      });
      const alexaIssued = must(
        await consumeOAuthConsentAndIssueCode(store, {
          consentId: c4.id,
          browserHash: bh4,
          username: 'rst_alexa_ex',
          sessionHash: s4,
          authClass: 'full',
          stepUpMs: STEP_UP_MS,
          grantData: makeGrant('Amazon Alexa'),
        }),
      );
      const r4 = await runOrderedRace(
        store,
        'SELECT 1 FROM users WHERE username = $1 FOR NO KEY UPDATE',
        ['rst_alexa_ex'],
        () => dk.forcePasswordReset(store, 'rst_alexa_ex'),
        () =>
          exchangeAlexaAuthCode(store, {
            code: alexaIssued.code,
            clientId: 'dk-alexa',
            redirectUri: ALEXA_REDIRECT_URI,
            codeVerifier: pkce4.verifier,
          }),
      );
      assert.equal(r4.first.status, 'fulfilled');
      assert.equal(r4.second.status, 'fulfilled');
      assert.deepEqual(r4.second.value, { ok: false, error: 'invalid_grant' });
      assert.equal(
        await dk.one(store, "SELECT 1 FROM oauth_auth_codes WHERE username = 'rst_alexa_ex'"),
        undefined,
      );
      assert.equal(
        await dk.one(store, "SELECT 1 FROM oauth_grants WHERE username = 'rst_alexa_ex'"),
        undefined,
      );
      assert.equal(
        await dk.one(
          store,
          "SELECT 1 FROM oauth_device_codes WHERE username IN ('rst_mcp_app', 'rst_mcp_ex', 'rst_alexa_app', 'rst_alexa_ex')",
        ),
        undefined,
      );
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'poll vs reset and poll vs clearUserMfa in both orders (FOR NO KEY UPDATE owner lock)',
  withDir(async (dir) => {
    const store = await testStore(dir);
    try {
      const clientId = await registerHybridClient(store);

      // 2. Poll vs reset — both orders
      for (const order of ['poll-first', 'reset-first'] as const) {
        const uname = order === 'poll-first' ? 'pr_pf' : 'pr_rf';
        await seedUser(store, uname);
        const sHash = await seedStrongSession(store, uname);
        const dev = await issueAndApproveDevice(store, clientId, uname, sHash);
        const pollFn = () =>
          pollMcpDeviceCode(store, {
            deviceCode: dev.deviceCode,
            clientId,
            origin: ORIGIN,
            resource: RESOURCE,
          });
        const resetFn = () => dk.forcePasswordReset(store, uname);
        if (order === 'poll-first') {
          const race = await runOrderedRace(
            store,
            'SELECT 1 FROM users WHERE username = $1 FOR NO KEY UPDATE',
            [uname],
            pollFn,
            resetFn,
          );
          assert.equal(race.first.status, 'fulfilled');
          assert.equal(race.second.status, 'fulfilled');
          assert.equal(race.first.value.ok, true);
          assert.equal(race.second.value.sessionsRevoked, 2);
        } else {
          const race = await runOrderedRace(
            store,
            'SELECT 1 FROM users WHERE username = $1 FOR NO KEY UPDATE',
            [uname],
            resetFn,
            pollFn,
          );
          assert.equal(race.first.status, 'fulfilled');
          assert.equal(race.second.status, 'fulfilled');
          assert.deepEqual(race.second.value, { ok: false, error: 'invalid_grant' });
        }
        assert.equal(
          await dk.one(store, 'SELECT 1 FROM oauth_grants WHERE username = $1', [uname]),
          undefined,
        );
        assert.equal(
          await dk.one(store, 'SELECT 1 FROM oauth_device_codes WHERE username = $1', [uname]),
          undefined,
        );
      }

      // Temp-password branch of forcePasswordReset counts both browser and delegated sessions
      {
        const uname = 'pr_temp';
        await seedUser(store, uname);
        const sHash = await seedStrongSession(store, uname);
        const dev = await issueAndApproveDevice(store, clientId, uname, sHash);
        const minted = await pollMcpDeviceCode(store, {
          deviceCode: dev.deviceCode,
          clientId,
          origin: ORIGIN,
          resource: RESOURCE,
        });
        assert.equal(minted.ok, true);
        const tempReset = await dk.forcePasswordReset(store, uname, 'TempPass!2027');
        assert.equal(tempReset.sessionsRevoked, 2);
        assert.equal(
          await dk.one(store, 'SELECT 1 FROM oauth_grants WHERE username = $1', [uname]),
          undefined,
        );
        assert.equal(
          await dk.one(store, 'SELECT 1 FROM sessions WHERE username = $1', [uname]),
          undefined,
        );
      }

      // 3. Poll vs clearUserMfa — both orders; grant and session must end with strong_at NULL
      for (const order of ['poll-first', 'clear-first'] as const) {
        const uname = order === 'poll-first' ? 'pm_pf' : 'pm_cf';
        await seedUser(store, uname);
        const sHash = await seedStrongSession(store, uname);
        const dev = await issueAndApproveDevice(store, clientId, uname, sHash);
        const pollFn = () =>
          pollMcpDeviceCode(store, {
            deviceCode: dev.deviceCode,
            clientId,
            origin: ORIGIN,
            resource: RESOURCE,
          });
        const clearFn = () => dk.clearUserMfa(store, uname);
        if (order === 'poll-first') {
          const race = await runOrderedRace(
            store,
            'SELECT 1 FROM users WHERE username = $1 FOR NO KEY UPDATE',
            [uname],
            pollFn,
            clearFn,
          );
          assert.equal(race.first.status, 'fulfilled');
          assert.equal(race.second.status, 'fulfilled');
          assert.equal(race.first.value.ok, true);
        } else {
          const race = await runOrderedRace(
            store,
            'SELECT 1 FROM users WHERE username = $1 FOR NO KEY UPDATE',
            [uname],
            clearFn,
            pollFn,
          );
          assert.equal(race.first.status, 'fulfilled');
          assert.equal(race.second.status, 'fulfilled');
          assert.equal(race.second.value.ok, true);
        }
        const grant = await dk.one<{ id: string; strong_at: unknown }>(
          store,
          'SELECT id, strong_at FROM oauth_grants WHERE username = $1',
          [uname],
        );
        assert.ok(grant, `${order}: grant should exist`);
        assert.equal(grant.strong_at, null, `${order}: grant.strong_at must be NULL`);
        const sess = await dk.one<{ strong_at: unknown }>(
          store,
          'SELECT strong_at FROM sessions WHERE oauth_grant_id = $1',
          [grant.id],
        );
        assert.ok(sess, `${order}: grant session should exist`);
        assert.equal(sess.strong_at, null, `${order}: session.strong_at must be NULL`);
      }
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'two users approving same device and two polls of one approved device serialize cleanly',
  withDir(async (dir) => {
    const store = await testStore(dir);
    try {
      const clientId = await registerHybridClient(store);

      // 4. Two users approve the same device through separate consents with the device row held
      await seedUser(store, 'dual_a');
      await seedUser(store, 'dual_b');
      const sA = await seedStrongSession(store, 'dual_a');
      const sB = await seedStrongSession(store, 'dual_b');
      const bhA = crypto.randomBytes(32).toString('hex');
      const bhB = crypto.randomBytes(32).toString('hex');
      const dev = await createMcpDeviceAuthorization(store, {
        clientId,
        scope: 'doorking:read',
        resource: RESOURCE,
        origin: ORIGIN,
      });
      assert.equal(dev.ok, true);
      if (!dev.ok) return;
      const cA = must(
        await createMcpDeviceConsent(store, {
          userCode: dev.userCode,
          origin: ORIGIN,
          browserHash: bhA,
        }),
      );
      const cB = must(
        await createMcpDeviceConsent(store, {
          userCode: dev.userCode,
          origin: ORIGIN,
          browserHash: bhB,
        }),
      );
      await bindMcpConsentSession(store, {
        consentId: cA.id,
        browserHash: bhA,
        username: 'dual_a',
        sessionHash: sA,
      });
      await bindMcpConsentSession(store, {
        consentId: cB.id,
        browserHash: bhB,
        username: 'dual_b',
        sessionHash: sB,
      });
      const dualApprove = await runOrderedRace(
        store,
        'SELECT 1 FROM oauth_device_codes WHERE device_code_hash = $1 FOR UPDATE',
        [hashOAuthToken(dev.deviceCode)],
        () =>
          decideMcpDeviceConsent(store, {
            consentId: cA.id,
            browserHash: bhA,
            username: 'dual_a',
            sessionHash: sA,
            decision: {
              approve: true,
              authClass: 'full',
              grantData: makeGrant(),
              requiredStepUp: 'none',
              stepUpMs: STEP_UP_MS,
            },
          }),
        () =>
          decideMcpDeviceConsent(store, {
            consentId: cB.id,
            browserHash: bhB,
            username: 'dual_b',
            sessionHash: sB,
            decision: {
              approve: true,
              authClass: 'full',
              grantData: makeGrant(),
              requiredStepUp: 'none',
              stepUpMs: STEP_UP_MS,
            },
          }),
      );
      assert.equal(dualApprove.first.status, 'fulfilled');
      assert.equal(dualApprove.second.status, 'fulfilled');
      assert.deepEqual(dualApprove.first.value, { ok: true, approved: true });
      assert.deepEqual(dualApprove.second.value, { ok: false, error: 'expired' });
      const owned = await dk.one<{ username: string; status: string }>(
        store,
        'SELECT username, status FROM oauth_device_codes WHERE device_code_hash = $1',
        [hashOAuthToken(dev.deviceCode)],
      );
      assert.deepEqual(owned, { username: 'dual_a', status: 'approved' });

      // 5. Two polls of one approved device: one gets ok, the other invalid_grant, and no grant remains (replay)
      await seedUser(store, 'twopoll');
      const sP = await seedStrongSession(store, 'twopoll');
      const dev2 = await issueAndApproveDevice(store, clientId, 'twopoll', sP);
      const twoPolls = await runOrderedRace(
        store,
        'SELECT 1 FROM oauth_device_codes WHERE device_code_hash = $1 FOR UPDATE',
        [hashOAuthToken(dev2.deviceCode)],
        () =>
          pollMcpDeviceCode(store, {
            deviceCode: dev2.deviceCode,
            clientId,
            origin: ORIGIN,
            resource: RESOURCE,
          }),
        () =>
          pollMcpDeviceCode(store, {
            deviceCode: dev2.deviceCode,
            clientId,
            origin: ORIGIN,
            resource: RESOURCE,
          }),
      );
      assert.equal(twoPolls.first.status, 'fulfilled');
      assert.equal(twoPolls.second.status, 'fulfilled');
      const oks = [twoPolls.first.value.ok, twoPolls.second.value.ok].filter(Boolean).length;
      const invalids = [twoPolls.first.value, twoPolls.second.value].filter(
        (v) => !v.ok && v.error === 'invalid_grant',
      ).length;
      assert.equal(oks, 1, 'exactly one concurrent poll must succeed');
      assert.equal(invalids, 1, 'the second concurrent poll must return invalid_grant');
      assert.equal(
        await dk.one(store, "SELECT 1 FROM oauth_grants WHERE username = 'twopoll'"),
        undefined,
        'no grant may remain after concurrent consumed-device replay',
      );
    } finally {
      await dropStore(store);
    }
  }),
);
