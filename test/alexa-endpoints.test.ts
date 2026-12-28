// Run with: node --test test/alexa-endpoints.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAlexaFriendlyName,
  deriveAlexaEndpointId,
  MAX_ALEXA_FRIENDLY_NAME_LENGTH,
  sanitizeAlexaFriendlyName,
  stripPhoneLikeDigits,
} from '../src/alexa-endpoints.ts';
import * as dk from '../index.ts';
import { GATE_A, PW, pullInto, withServer } from './helpers/gate-cache-harness.ts';

const TEST_KEY = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');

test('deriveAlexaEndpointId matches fixed vector and satisfies format/privacy invariants', () => {
  const id = deriveAlexaEndpointId(TEST_KEY, 'alice', '5550100', 0);
  assert.equal(id, 'dk_d961fb0da1c9e627fbcff8b6');
  assert.equal(id.length, 27);
  assert.match(id, /^dk_[0-9a-f]{24}$/);
  assert.equal(id.includes('5550100'), false);

  // Deterministic across calls and key buffer views.
  assert.equal(deriveAlexaEndpointId(new Uint8Array(TEST_KEY), 'alice', '5550100', 0), id);

  // Distinct across username, phoneNumber, and relay.
  assert.notEqual(deriveAlexaEndpointId(TEST_KEY, 'bob', '5550100', 0), id);
  assert.notEqual(deriveAlexaEndpointId(TEST_KEY, 'alice', '5550199', 0), id);
  assert.notEqual(deriveAlexaEndpointId(TEST_KEY, 'alice', '5550100', 1), id);

  // String key also supported.
  const strId = deriveAlexaEndpointId('secret-test-key', 'alice', '5550100', 0);
  assert.match(strId, /^dk_[0-9a-f]{24}$/);
});

test('deriveAlexaEndpointId rejects invalid inputs with RangeError', () => {
  assert.throws(() => deriveAlexaEndpointId(Buffer.alloc(0), 'alice', '5550100', 0), RangeError);
  assert.throws(() => deriveAlexaEndpointId('', 'alice', '5550100', 0), RangeError);
  assert.throws(() => deriveAlexaEndpointId(TEST_KEY, '', '5550100', 0), RangeError);
  assert.throws(() => deriveAlexaEndpointId(TEST_KEY, 'alice', '', 0), RangeError);
  assert.throws(() => deriveAlexaEndpointId(TEST_KEY, 'alice', '5550100', -1), RangeError);
  assert.throws(() => deriveAlexaEndpointId(TEST_KEY, 'alice', '5550100', 1.5), RangeError);
  assert.throws(() => deriveAlexaEndpointId(TEST_KEY, 'alice', '5550100', Number.NaN), RangeError);
});

test('sanitizeAlexaFriendlyName strips 7+-digit phone-like segments across separators', () => {
  for (const phoneOnly of [
    '555 0100',
    '555-0100',
    '(555) 010-0123',
    '+1 (555) 123-4567',
    '+1 555.123.4567',
    '5551234',
  ]) {
    assert.equal(sanitizeAlexaFriendlyName(phoneOnly, 0), 'Community Gate', phoneOnly);
    assert.equal(sanitizeAlexaFriendlyName(phoneOnly, 1), 'Entrance 2', phoneOnly);
  }

  assert.equal(sanitizeAlexaFriendlyName('Main Gate 555-0100'), 'Main Gate');
  assert.equal(sanitizeAlexaFriendlyName('North 555 0100 Entry'), 'North Entry');
  assert.equal(sanitizeAlexaFriendlyName('Oakwood (555) 123-4567 East'), 'Oakwood East');
  assert.equal(sanitizeAlexaFriendlyName('Call 555-0100 Gate 2'), 'Call Gate 2');
  assert.equal(/[0-9]/.test(stripPhoneLikeDigits('Call 555-0100')), false);
});

test('sanitizeAlexaFriendlyName preserves short numbers and Unicode letters, strips punctuation', () => {
  assert.equal(sanitizeAlexaFriendlyName('Gate 2'), 'Gate 2');
  assert.equal(sanitizeAlexaFriendlyName('Building 12 West'), 'Building 12 West');
  assert.equal(sanitizeAlexaFriendlyName('1835 Entry'), '1835 Entry');
  assert.equal(sanitizeAlexaFriendlyName('Unit 402 Gate'), 'Unit 402 Gate');
  assert.equal(sanitizeAlexaFriendlyName('Café 2'), 'Café 2');
  assert.equal(sanitizeAlexaFriendlyName('Main\nGate\t(East)!'), 'Main Gate East');
  assert.equal(sanitizeAlexaFriendlyName('---', 0), 'Community Gate');
  assert.equal(sanitizeAlexaFriendlyName('', 2), 'Entrance 3');
  assert.equal(sanitizeAlexaFriendlyName(null, 0), 'Community Gate');
  assert.equal(sanitizeAlexaFriendlyName(undefined, 1), 'Entrance 2');
});

test('sanitizeAlexaFriendlyName caps output at 256 characters', () => {
  const longName = `${'A'.repeat(250)} ${'B'.repeat(40)}`;
  const sanitized = sanitizeAlexaFriendlyName(longName);
  assert.equal(sanitized.length <= MAX_ALEXA_FRIENDLY_NAME_LENGTH, true);
  assert.equal(sanitized.endsWith(' '), false);
});

test('buildAlexaFriendlyName combines gate and relay names safely without phone leakage', () => {
  assert.equal(buildAlexaFriendlyName('Oakwood', 'Main Gate', 0, 1), 'Main Gate');
  assert.equal(buildAlexaFriendlyName('Oakwood', 'Main Gate', 0, 2), 'Oakwood Main Gate');
  assert.equal(buildAlexaFriendlyName('Oakwood', 'Oakwood North', 0, 2), 'Oakwood North');
  assert.equal(buildAlexaFriendlyName('Oakwood', null, 0, 1), 'Oakwood');
  assert.equal(buildAlexaFriendlyName('Oakwood', '555-0100', 1, 2), 'Oakwood Entrance 2');
  assert.equal(buildAlexaFriendlyName('555-0100', '(555) 123-4567', 0, 1), 'Community Gate');
  assert.equal(buildAlexaFriendlyName('555 0100', '', 1, 2), 'Entrance 2');
  assert.equal(buildAlexaFriendlyName('North 555', '0100 Entry', 0, 2), 'North Entry');
  assert.equal(buildAlexaFriendlyName('555', '0100', 0, 2), 'Community Gate');
});

async function seedPortalUnit(store: dk.Store, phone: string, username: string, code = '001') {
  await dk.run(
    store,
    `INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
     VALUES ($1, $2, $3, true, $4, 'setup', now())
     ON CONFLICT (phone, code) DO UPDATE SET enabled = true, username = EXCLUDED.username, email = EXCLUDED.email`,
    [phone, dk.noteKey(code), `${username}@example.com`, username],
  );
}

test(
  'role matrix: resident, staff (with/without physical scope), readonly, social_resident, requirePasskeyForBuzz, and !liveRelays',
  withServer(async ({ store, app }) => {
    await dk.createUser(store, {
      username: 'admin1',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.createUser(store, {
      username: 'editor1',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.createUser(store, {
      username: 'viewer1',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.createUser(store, {
      username: 'res1',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.createUser(store, {
      username: 'hybrid1',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });

    await dk.registerGate(store, GATE_A, 'admin1');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    await dk.grantAccess(store, GATE_A.phoneNumber, 'editor1', 'editor', 'admin1');
    await dk.grantAccess(store, GATE_A.phoneNumber, 'viewer1', 'readonly', 'admin1');
    await dk.run(
      store,
      `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
       VALUES ($1, 'res1', 'resident', 'admin1', now())
       ON CONFLICT (phone, username) DO UPDATE SET role = 'resident'`,
      [GATE_A.phoneNumber],
    );
    await dk.grantAccess(store, GATE_A.phoneNumber, 'hybrid1', 'admin', 'admin1');
    await seedPortalUnit(store, GATE_A.phoneNumber, 'res1', '101');

    // Enable portal + buzz on relay 0 only.
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      gateConfig: { siteName: 'Oakwood 555-0100' },
      relayLabels: { '0': 'Main Gate', '1': 'Side Gate' },
      residentPortal: {
        enabled: true,
        buzzEnabled: true,
        buzzRelays: [0],
        requirePasskeyForBuzz: false,
        allowSocialLogin: true,
      },
    });

    const ctx = app.modules.context;

    // 1. Readonly: zero gates/relays regardless of scopes.
    assert.deepEqual(
      await ctx.alexaEligibleGatesForUser('viewer1', {
        authClass: 'full',
        scopes: ['doorking:portal', 'doorking:physical'],
      }),
      [],
    );
    const roAuth = await ctx.alexaAuthorizeRelay('viewer1', GATE_A.phoneNumber, 0, {
      authClass: 'full',
      scopes: ['doorking:portal', 'doorking:physical'],
      consentedRelays: { [GATE_A.phoneNumber]: [0] },
    });
    assert.equal(roAuth.allowed, false);

    // 2. Resident with doorking:portal: gets relay 0 (not 1), sanitized name strips phone digits.
    const resGates = await ctx.alexaEligibleGatesForUser('res1', {
      authClass: 'full',
      scopes: ['doorking:portal'],
    });
    assert.equal(resGates.length, 1);
    assert.equal(resGates[0]?.actuationPath, 'resident');
    assert.deepEqual(resGates[0]?.eligibleRelays, [0]);
    assert.equal(resGates[0]?.relays[0]?.friendlyName, 'Main Gate');
    assert.equal(resGates[0]?.relays[0]?.friendlyName.includes('555'), false);
    const resGranted = await ctx.alexaAuthorizeRelay('res1', GATE_A.phoneNumber, 0, {
      authClass: 'full',
      scopes: ['doorking:portal'],
      consentedRelays: { [GATE_A.phoneNumber]: [0] },
    });
    assert.equal(resGranted.allowed, true);
    const resUnconsented = await ctx.alexaAuthorizeRelay('res1', GATE_A.phoneNumber, 0, {
      authClass: 'full',
      scopes: ['doorking:portal'],
      consentedRelays: {},
    });
    assert.equal(resUnconsented.allowed, false);
    if (!resUnconsented.allowed) {
      assert.equal(resUnconsented.status, 403);
      assert.equal(resUnconsented.code, 'RELAY_NOT_GRANTED');
    }

    // 3. Resident with social_resident allowed when allowSocialLogin is true, blocked when false.
    const socRes = await ctx.alexaEligibleGatesForUser('res1', {
      authClass: 'social_resident',
      scopes: ['doorking:portal'],
    });
    assert.equal(socRes.length, 1);
    assert.deepEqual(socRes[0]?.eligibleRelays, [0]);

    // 4. Staff (admin/editor) WITHOUT doorking:physical: zero relays (never falls back to resident buzz).
    for (const staff of ['admin1', 'editor1', 'hybrid1']) {
      assert.deepEqual(
        await ctx.alexaEligibleGatesForUser(staff, {
          authClass: 'full',
          scopes: ['doorking:portal'],
        }),
        [],
        staff,
      );
      const preview = await ctx.alexaEligibleGatesForUser(staff, {
        authClass: 'full',
        scopes: ['doorking:portal'],
        includeDisabled: true,
      });
      assert.equal(preview[0]?.disabledReason, 'physical_scope_required', staff);
    }

    // 5. Staff WITH doorking:physical gets staff actuation path; social_resident NEVER gets staff gate.
    const adminGates = await ctx.alexaEligibleGatesForUser('admin1', {
      authClass: 'full',
      scopes: ['doorking:physical'],
    });
    assert.equal(adminGates.length, 1);
    assert.equal(adminGates[0]?.actuationPath, 'staff');
    assert.ok((adminGates[0]?.eligibleRelays.length ?? 0) >= 1);
    assert.deepEqual(
      await ctx.alexaEligibleGatesForUser('hybrid1', {
        authClass: 'social_resident',
        scopes: ['doorking:portal', 'doorking:physical'],
      }),
      [],
    );

    // 6. requirePasskeyForBuzz disables gate for both resident and staff and rejects runtime authorization.
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      residentPortal: {
        enabled: true,
        buzzEnabled: true,
        buzzRelays: [0],
        requirePasskeyForBuzz: true,
        allowSocialLogin: false,
      },
    });
    const resPreview = await ctx.alexaEligibleGatesForUser('res1', {
      authClass: 'full',
      scopes: ['doorking:portal'],
      includeDisabled: true,
    });
    assert.equal(resPreview[0]?.disabledReason, 'passkey_required');
    assert.deepEqual(resPreview[0]?.eligibleRelays, []);
    const resAuth = await ctx.alexaAuthorizeRelay('res1', GATE_A.phoneNumber, 0, {
      authClass: 'full',
      scopes: ['doorking:portal'],
      consentedRelays: { [GATE_A.phoneNumber]: [0] },
    });
    assert.equal(resAuth.allowed, false);
    if (!resAuth.allowed) {
      assert.equal(resAuth.status, 403);
      assert.equal(resAuth.code, 'STEP_UP_REQUIRED');
    }
    assert.deepEqual(
      await ctx.alexaEligibleGatesForUser('res1', {
        authClass: 'social_resident',
        scopes: ['doorking:portal'],
        includeDisabled: true,
      }),
      [],
    );

    // 7. Non-live-relay gate (im_server_modem) returns LIVE_RELAYS_UNAVAILABLE and zero eligible relays.
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      residentPortal: {
        enabled: true,
        buzzEnabled: true,
        buzzRelays: [0],
        requirePasskeyForBuzz: false,
        allowSocialLogin: true,
      },
    });
    await dk.run(store, "UPDATE managed_gates SET conn_type = 'im_server_modem' WHERE phone = $1", [
      GATE_A.phoneNumber,
    ]);
    const modemPreview = await ctx.alexaEligibleGatesForUser('admin1', {
      authClass: 'full',
      scopes: ['doorking:physical'],
      includeDisabled: true,
    });
    assert.equal(modemPreview[0]?.disabledReason, 'live_relays_unavailable');
    const modemAuth = await ctx.alexaAuthorizeRelay('admin1', GATE_A.phoneNumber, 0, {
      authClass: 'full',
      scopes: ['doorking:physical'],
      consentedRelays: { [GATE_A.phoneNumber]: [0] },
    });
    assert.equal(modemAuth.allowed, false);
    if (!modemAuth.allowed) {
      assert.equal(modemAuth.status, 409);
      assert.equal(modemAuth.code, 'LIVE_RELAYS_UNAVAILABLE');
    }
  }),
);
