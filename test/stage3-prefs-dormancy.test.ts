// Targeted Stage 3 tests for 2-Prefs: dormancy vectors & key-registry parity, Wave 1 1812 emailDisabled,
// GET /send notes[] & diffHash invariance, M-3 Scenarios 8/9/12, M-5 buzzRelays preservation, and delegated PUT /prefs.
import assert from 'node:assert/strict';
import test from 'node:test';
import dormancyVectors from '@rouing/doorking-protocol/vectors/dormancy.json' with { type: 'json' };
import * as dk from '../index.ts';
import {
  blankData1812,
  DATA1812_FILE,
  EMAIL_DSBL_OFFSET,
  encodeMasterCode1812,
} from '../src/board-1812.ts';
import { trackerIntentFromPrefs } from '../src/cloud-state.ts';
import { GATE_SETTING_FIELDS } from '../src/gate-settings.ts';
import { decodeSettings1812, settingFields1812 } from '../src/settings-1812.ts';
import { collectSendDormancyNotes, computeSendDiffHash } from '../web/jobs/helpers.ts';
import { must } from './helpers/assert.ts';
import {
  endedJob,
  GATE_A,
  pullInto,
  PW,
  signIn,
  syntheticGate,
  trackerGate,
  waitForAppIdle,
  withServer,
} from './helpers/gate-cache-harness.ts';
import { seedMcpOAuthSession } from './helpers/mcp-oauth.ts';

interface DormancyNoteShape {
  scope?: string;
  code?: string;
  key?: string;
  keys?: string[];
}

interface DormancyVector {
  id: string;
  description: string;
  key: string;
  context: dk.SettingDormancyContext;
  expected: {
    code: dk.DormantReasonCode;
    extent: 'whole' | 'partial';
    controlledBy: string;
    dormantRelays?: number[];
    storedValue?: string;
  } | null;
}

const S30_KEYS = new Set(GATE_SETTING_FIELDS.map((field) => field.key));
const S1812_KEYS = new Set(settingFields1812().map((field) => field.key));

test('M-6: @rouing/doorking-protocol/vectors/dormancy.json passes and keys match API registries', () => {
  assert.equal(dormancyVectors.contractVersion, '1.7.0');
  // JSON import infers union objects with optional undefined keys across heterogeneous vectors.
  const vectors = dormancyVectors.vectors as unknown as DormancyVector[];
  assert.ok(vectors.length > 0);
  for (const vec of vectors) {
    const registry = vec.context.systemFamily === 'series1812' ? S1812_KEYS : S30_KEYS;
    if (vec.id !== 'relay0-mode-nonexistent-key-ignored') {
      assert.ok(registry.has(vec.key), `vector ${vec.id}: unknown setting key "${vec.key}"`);
    }
    const actual = dk.settingDormancy(vec.key, vec.context);
    if (vec.expected === null) {
      assert.equal(actual, null, `vector ${vec.id}: expected null, got ${JSON.stringify(actual)}`);
      continue;
    }
    assert.ok(actual, `vector ${vec.id}: expected dormancy metadata, got null`);
    assert.equal(actual.code, vec.expected.code, `vector ${vec.id}: code`);
    assert.equal(actual.extent, vec.expected.extent, `vector ${vec.id}: extent`);
    assert.equal(actual.controlledBy, vec.expected.controlledBy, `vector ${vec.id}: controlledBy`);
    assert.deepEqual(
      actual.dormantRelays,
      vec.expected.dormantRelays,
      `vector ${vec.id}: dormantRelays`,
    );
    assert.deepEqual(actual.storedValue, vec.expected.storedValue, `vector ${vec.id}: storedValue`);
  }
});

test('M-6: every setting key and expanded range referenced by settingDormancy exists in API registries', () => {
  const s30Expected: string[] = [
    'relay1Time',
    'relay2Time',
    'outsideLineDigit',
    'holidaysForSecurity',
    'facilityEnabled',
    'relayPostalSwitch',
    'relayRotaryDial9',
    'relay0Time',
    'relay0ToneMomentary',
    'relay0ToneHold',
    'relay0ToneRelease',
    'relay0ToneHold1Hr',
    'relay0EntryCodeRangeFrom',
    'relay0EntryCodeRangeTo',
    'apbMode',
    'apbRelaysIn',
    'apbRelaysOut',
    'apbCounterEvery',
    'apbCounterReset',
    'apbResyncAll',
    'apbResyncList',
    'apbScheduleEnabled',
    'apbScheduleDays',
    'apbScheduleTime',
    ...Array.from({ length: 10 }, (_, i) => `facilityCode${i + 1}`),
    ...Array.from({ length: 32 }, (_, i) => `holiday${i + 1}`),
    ...['1', '2', '3', '4', '5', '6', '7', 'Hol'].flatMap((label) =>
      ['Begin', 'End', 'Days'].map((field) => `holdOpen${label}${field}`),
    ),
    ...Array.from({ length: 19 }, (_, r) => `holdOpenRelay${r}`),
    ...Array.from({ length: 8 }, (_, i) => [
      `elevator${i + 1}Time`,
      `elevator${i + 1}Elevators`,
    ]).flat(),
    ...Array.from({ length: 19 }, (_, r) => `relay${r}Elevators`),
    ...Array.from({ length: 29 }, (_, li) =>
      [1, 2, 3, 4].flatMap((tz) =>
        ['Begin', 'End', 'Days', 'Relays', 'Floors'].map((field) => `sec${li + 2}tz${tz}${field}`),
      ),
    ).flat(),
  ];
  const s1812Expected: string[] = [
    'emailDisabled',
    'callForwardMode',
    'dndEnabled',
    'emailName',
    'emailOtherInfo',
    'emailAddress',
    'emailSmtp',
    'emailDns1',
    'emailSmtpPort',
    'emailGmtOffset',
    'emailAuthEnabled',
    'dslUserId',
    'callForwardName',
    'callForwardNumber',
    'callForwardTime',
    'callForwardDays',
    'callForwardHoliday',
    'dndTime',
    'dndDays',
    'dndHoliday',
    ...[1, 2, 3, 4].flatMap((n) =>
      ['Active', 'Time', 'Days', 'Holiday', 'Relays'].map((field) => `timeZone${n}${field}`),
    ),
    ...[1, 2, 3, 4].flatMap((n) =>
      ['Active', 'Time', 'Days', 'Holiday', 'Relays'].map((field) => `holdOpen${n}${field}`),
    ),
    ...Array.from({ length: 0x35 }, (_, i) => `notifyTx${i.toString(16).padStart(2, '0')}`),
    ...Array.from({ length: 20 }, (_, i) => `devNotify${i + 1}`),
  ];
  const missingS30 = s30Expected.filter((key) => !S30_KEYS.has(key));
  const missingS1812 = s1812Expected.filter((key) => !S1812_KEYS.has(key));
  assert.deepEqual(missingS30, [], `missing Series 30/4E keys: ${missingS30.join(', ')}`);
  assert.deepEqual(missingS1812, [], `missing Series 1812 keys: ${missingS1812.join(', ')}`);
});

test(
  'Wave 1 Note #1: 1812 raw 0xFF at emailDisabled stays "? (0xff)" while marking email children dormant',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    const gate = {
      phoneNumber: '3035550112',
      name: '1812 Gate',
      systemFamily: 'series1812' as const,
      connType: 'network_tcp' as const,
      netHost: '198.51.100.12',
      netPort: 9000,
      masterCode: '1234',
      dksUser: 'u',
      dksPassword: 'p',
    };
    await dk.registerGate(store, gate, 'admin');
    const buf = blankData1812();
    encodeMasterCode1812(buf, '1234');
    buf[EMAIL_DSBL_OFFSET] = 0xff;
    const decoded = decodeSettings1812({ [DATA1812_FILE]: buf });
    const emailField = must(decoded.find((f) => f.key === 'emailAddress'));
    buf.write('ops@example.com', emailField.offset, 'ascii');
    await dk.applyPull(store, gate.phoneNumber, { [DATA1812_FILE]: buf }, null);
    await dk.ensureCache(store, gate.phoneNumber);

    const cookie = await signIn(call, 'admin', PW);
    const got = await call('GET', `/api/gates/${gate.phoneNumber}/settings`, { cookie });
    assert.equal(got.status, 200, JSON.stringify(got.body));
    const fields = got.body.fields as {
      key: string;
      value: string;
      dormant?: { code: string; controlledBy: string };
    }[];
    const disabledField = must(fields.find((f) => f.key === 'emailDisabled'));
    assert.equal(disabledField.value, '? (0xff)');
    const addrField = must(fields.find((f) => f.key === 'emailAddress'));
    assert.equal(addrField.dormant?.code, 'PARENT_DISABLED');
    assert.equal(addrField.dormant?.controlledBy, 'emailDisabled');
    const notes = got.body.notes as DormancyNoteShape[];
    assert.ok(
      notes.some((n) => n.key === 'boardEmail' && n.code === 'PARENT_DISABLED'),
      JSON.stringify(notes),
    );

    assert.equal(
      (
        await call('PUT', `/api/gates/${gate.phoneNumber}/settings`, {
          cookie,
          body: { emailName: 'Ops' },
        })
      ).status,
      200,
    );
    const sendPreview = await call('GET', `/api/gates/${gate.phoneNumber}/send`, { cookie });
    assert.equal(sendPreview.status, 200, JSON.stringify(sendPreview.body));
    const sendNotes = sendPreview.body.notes as DormancyNoteShape[];
    assert.ok(
      sendNotes.some((n) => n.key === 'boardEmail' && n.code === 'PARENT_DISABLED'),
      JSON.stringify(sendNotes),
    );

    const gateRecord = must(await dk.getGate(store, gate.phoneNumber));
    const adapter = dk.getFamilyAdapter(gateRecord.systemFamily);
    const caps = dk.capabilitiesFor(gateRecord, { enable1812Writes: false });
    const historySourceNotes = collectSendDormancyNotes({
      systemFamily: gateRecord.systemFamily,
      adapter,
      intendedFiles: { [DATA1812_FILE]: buf },
      baseFiles: { [DATA1812_FILE]: buf },
      caps,
      prefs: await dk.getPrefs(store, gate.phoneNumber),
    });
    assert.ok(
      historySourceNotes.some((n) => n.key === 'boardEmail' && n.code === 'PARENT_DISABLED'),
      JSON.stringify(historySourceNotes),
    );
    assert.deepEqual(
      historySourceNotes.find((n) => n.key === 'boardEmail'),
      sendNotes.find((n) => n.key === 'boardEmail'),
    );
  }),
);

test(
  'Hidden Tracker child switch (enabled: false, tracker2: true) produces identical note across GET /prefs, GET /send, and History',
  withServer(async ({ app, store, call, dks }) => {
    const { cookie, G, put, settings, events } = await trackerGate(store, call);
    assert.equal((await settings({ relay1Time: '9' })).status, 200);
    assert.equal((await put({ enabled: false, tracker1: false, tracker2: true })).status, 200);
    const prefsNote = must(
      (await call('GET', `${G}/prefs`, { cookie })).body.notes as DormancyNoteShape[],
    ).find((n) => n.scope === 'tracker');
    assert.equal(prefsNote?.code, 'TRACKER_OFF');
    assert.deepEqual(prefsNote?.keys, ['tracker2']);

    const sendNote = must(
      (await call('GET', `${G}/send`, { cookie })).body.notes as DormancyNoteShape[],
    ).find((n) => n.scope === 'tracker');
    assert.deepEqual(sendNote, prefsNote);

    const baseFiles = must(await dk.readBaseFiles(store, GATE_A.phoneNumber)).files;
    dks.setResidentFiles({
      'names.bin': Buffer.from(must(baseFiles['names.bin'])),
      'phone.bin': Buffer.from(must(baseFiles['phone.bin'])),
      'cards.bin': Buffer.from(must(baseFiles['cards.bin'])),
    });
    assert.equal(
      (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
      200,
    );
    const sendRes = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.equal(sendRes.status, 202, JSON.stringify(sendRes.body));
    const job = await endedJob(call, cookie, G);
    assert.equal(job.state, 'done', JSON.stringify(job));
    await waitForAppIdle(app.modules);
    const sendEvent = must(
      (await events()).find((e) => e.action === 'send' && e.result === 'done'),
    );
    const historyNote = sendEvent.notes?.find((n) => n.scope === 'tracker');
    assert.deepEqual(historyNote, prefsNote);
  }),
);

test(
  'GET /send notes[] includes dormant Tracker switches and computeSendDiffHash is invariant to notes[]',
  withServer(async ({ store, call }) => {
    const { cookie, G, put } = await trackerGate(store, call);
    assert.equal((await put({ enabled: false, tracker1: true, tracker2: false })).status, 200);
    const prefsGot = await call('GET', `${G}/prefs`, { cookie });
    assert.equal(prefsGot.status, 200);
    assert.ok(
      (prefsGot.body.notes as DormancyNoteShape[]).some(
        (n) => n.scope === 'tracker' && n.code === 'TRACKER_OFF' && n.keys?.includes('tracker1'),
      ),
      JSON.stringify(prefsGot.body.notes),
    );
    const send1 = await call('GET', `${G}/send`, { cookie });
    assert.equal(send1.status, 200);
    assert.ok(
      (send1.body.notes as DormancyNoteShape[]).some(
        (n) => n.scope === 'tracker' && n.code === 'TRACKER_OFF',
      ),
      JSON.stringify(send1.body.notes),
    );

    const gate = syntheticGate();
    const gateRec = must(await dk.getGate(store, GATE_A.phoneNumber));
    const baseInput = {
      files: { 'names.bin': gate.names, 'phone.bin': gate.phone, 'cards.bin': gate.cards },
      baseFiles: { 'names.bin': gate.names, 'phone.bin': gate.phone, 'cards.bin': gate.cards },
      mode: 255 as const,
      baseMode: 255 as const,
      gate: gateRec,
      sessionConfig: {
        siteName: '',
        memorySize: '128',
        areaCodes: '255 Area Codes',
        antiPassBack: 'N',
        interface1816: 'N',
        dialDelay: '0',
        modelNumber: '1835',
        memPlus: 'Y' as const,
      },
    };
    const hashA = computeSendDiffHash(store.key, baseInput);
    const hashB = computeSendDiffHash(store.key, {
      ...baseInput,
      ...({
        notes: [
          {
            scope: 'tracker',
            code: 'TRACKER_OFF',
            key: 'tracker',
            label: 'Tracker',
            message: 'Off',
          },
        ],
      } as object),
    });
    assert.equal(hashA, hashB);
  }),
);

test(
  'M-3 Scenario 8: revert from no Tracker pref, revert switch-off after check pull, and locked strike-time revert 409 / non-zero restore',
  withServer(async ({ store, call, dks }) => {
    const { cookie, G, relayTimes, relayStoredTimes, put, settings, stored, events } =
      await trackerGate(store, call);
    assert.equal((await settings({ relay1Time: '5' })).status, 200);
    assert.equal(await stored(), undefined);

    // Subcase 8a: no Tracker pref -> enable over 5 -> verified send -> revert switch-on.
    assert.equal((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    const onEvent = must((await events()).find((e) => e.summary === 'Changed Tracker'));
    const preview = await call('GET', `${G}/send`, { cookie });
    assert.equal(preview.status, 200);
    const baseFiles = must(await dk.readBaseFiles(store, GATE_A.phoneNumber)).files;
    const effective = dk.deriveEffectiveBoardFiles(
      baseFiles,
      { supportsTracker: true },
      await stored(),
    ).files;
    const sentNames = dk.applyGateSettings(
      must(effective['names.bin']),
      { relay1Time: '0' },
      { restore: true },
    ).buffer;
    dks.setResidentFiles({
      'names.bin': sentNames,
      'phone.bin': must(baseFiles['phone.bin']),
      'cards.bin': must(baseFiles['cards.bin']),
    });
    assert.equal(
      (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
      200,
    );
    const sendRes = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.equal(sendRes.status, 202, JSON.stringify(sendRes.body));
    const job = await endedJob(call, cookie, G);
    assert.equal(job.state, 'done', JSON.stringify(job));

    const reverted = await call('POST', `${G}/history/${onEvent.id}/revert`, { cookie, body: {} });
    assert.equal(reverted.status, 200, JSON.stringify(reverted.body));
    assert.equal((await relayTimes())[0], '5');
    const prefsAfterRevert = await call('GET', `${G}/prefs`, { cookie });
    assert.equal('tracker' in prefsAfterRevert.body, false, JSON.stringify(prefsAfterRevert.body));
    const fullPrefs = await dk.getPrefs(store, GATE_A.phoneNumber);
    assert.equal(trackerIntentFromPrefs(fullPrefs), null);
    assert.equal(fullPrefs.trackerUnsent, undefined);

    // Subcase 8b: revert switch-off after check pull keeps remembered time and zeroSent marker.
    assert.equal((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    assert.equal((await put({ enabled: true, tracker1: false, tracker2: false })).status, 200);
    const offEvent = must((await events()).find((e) => e.summary === 'Changed Tracker'));
    const revertOff = await call('POST', `${G}/history/${offEvent.id}/revert`, {
      cookie,
      body: {},
    });
    assert.equal(revertOff.status, 200, JSON.stringify(revertOff.body));
    assert.equal((await relayTimes())[0], '0');
    assert.equal((await relayStoredTimes())[0], '5');
    assert.equal(must(await stored()).prevTime1, '5');

    // Subcase 8c: reverting relay1Time to '0' while locked with intended '5' returns 409; non-zero restore updates intended.
    await dk.addEvent(store, GATE_A.phoneNumber, {
      user: 'admin',
      action: 'change',
      summary: 'Test 0 to 5',
      details: [],
      values: { settings: { relay1Time: ['0', '5'] } },
    });
    const zeroToFive = must((await events()).find((e) => e.summary === 'Test 0 to 5'));
    const lockedZeroRevert = await call('POST', `${G}/history/${zeroToFive.id}/revert`, {
      cookie,
      body: {},
    });
    assert.equal(lockedZeroRevert.status, 409);
    assert.match(String(lockedZeroRevert.body.error), /Turn Tracker 1 off first/i);
    assert.equal((await relayStoredTimes())[0], '5');

    await dk.addEvent(store, GATE_A.phoneNumber, {
      user: 'admin',
      action: 'change',
      summary: 'Test 9 to 5',
      details: [],
      values: { settings: { relay1Time: ['9', '5'] } },
    });
    const nineToFive = must((await events()).find((e) => e.summary === 'Test 9 to 5'));
    const lockedNonZeroRevert = await call('POST', `${G}/history/${nineToFive.id}/revert`, {
      cookie,
      body: {},
    });
    assert.equal(lockedNonZeroRevert.status, 200, JSON.stringify(lockedNonZeroRevert.body));
    assert.equal((await relayTimes())[0], '0');
    assert.equal((await relayStoredTimes())[0], '9');
  }),
);

test(
  'M-3 Scenario 9: unlocked 0 over remembered 7 saves, rejects stale concurrent save 409, and reverts',
  withServer(async ({ store, call }) => {
    const { cookie, G, relayTimes, settings, stored, events } = await trackerGate(store, call);
    const cache = await dk.readCacheFile(store, GATE_A.phoneNumber, 'names.bin');
    await dk.writeCacheFile(
      store,
      GATE_A.phoneNumber,
      'names.bin',
      dk.applyGateSettings(cache.data, { relay1Time: '0' }, { restore: true }).buffer,
      cache.mode,
    );
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      tracker: {
        enabled: false,
        tracker1: false,
        tracker2: false,
        prevTime1: '7',
        zeroSent1: 'base',
      },
    });
    const initial = await call('GET', `${G}/settings`, { cookie });
    assert.equal(initial.status, 200);
    const rev = String(initial.body.revision);
    assert.equal((await relayTimes())[0], '7');

    const saveZero = await settings({ relay1Time: '0', expectedRevision: rev });
    assert.equal(saveZero.status, 200, JSON.stringify(saveZero.body));
    assert.equal((await relayTimes())[0], '0');
    assert.deepStrictEqual(await stored(), {
      enabled: false,
      tracker1: false,
      tracker2: false,
    });

    const stale = await settings({ relay1Time: '5', expectedRevision: rev });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'SETTINGS_CHANGED');

    const ev = must((await events()).find((e) => e.summary === 'Changed gate settings'));
    const reverted = await call('POST', `${G}/history/${ev.id}/revert`, { cookie, body: {} });
    assert.equal(reverted.status, 200, JSON.stringify(reverted.body));
    assert.equal((await relayTimes())[0], '7');
  }),
);

test(
  'M-3 Scenario 12: pre-upgrade copy with raw 0 over non-zero base remembers base time on enable and restores on disable',
  withServer(async ({ store, call }) => {
    const { relayTimes, relayStoredTimes, put, settings, stored } = await trackerGate(store, call);
    const gate = syntheticGate();
    const baseNames = dk.applyGateSettings(gate.names, { relay1Time: '5' }).buffer;
    await pullInto(store, { names: baseNames, phone: gate.phone, cards: gate.cards });
    await settings({ relay1Time: '0' });
    assert.equal((await relayTimes())[0], '0');
    assert.equal((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    assert.equal(must(await stored()).prevTime1, '5');
    assert.equal((await relayTimes())[0], '0');
    assert.equal((await relayStoredTimes())[0], '5');
    assert.equal((await put({ enabled: false })).status, 200);
    assert.equal((await relayTimes())[0], '5');
  }),
);

test(
  'M-5: buzzRelays preserves non-openable relays on save and emits RELAY_NOT_OPENABLE on GET /prefs & GET /send',
  withServer(async ({ store, call }) => {
    const { cookie, G } = await trackerGate(store, call);
    await dk.setGateBoardProfile(store, GATE_A.phoneNumber, {
      boardModel: '1834',
      boardRevision: null,
      memPlus: null,
    });
    const saved = await call('PUT', `${G}/prefs`, {
      cookie,
      body: { residentPortal: { buzzRelays: [0, 1] } },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual((saved.body.residentPortal as { buzzRelays: number[] }).buzzRelays, [0, 1]);
    assert.ok(
      (saved.body.notes as DormancyNoteShape[]).some(
        (n) => n.scope === 'portal' && n.code === 'RELAY_NOT_OPENABLE' && n.key === 'buzzRelays',
      ),
      JSON.stringify(saved.body.notes),
    );
    const preview = await call('GET', `${G}/send`, { cookie });
    assert.equal(preview.status, 200);
    assert.ok(
      (preview.body.notes as DormancyNoteShape[]).some(
        (n) => n.scope === 'portal' && n.code === 'RELAY_NOT_OPENABLE' && n.key === 'buzzRelays',
      ),
      JSON.stringify(preview.body.notes),
    );
  }),
);

test(
  'Delegated PUT /prefs enforces 4-field + expectedRevision allowlist while leaving cookie and gate-key behavior unchanged',
  withServer(async ({ app, store, call }) => {
    const { cookie, G } = await trackerGate(store, call);
    const origin = `http://127.0.0.1:${app.port()}`;
    const stageSession = await seedMcpOAuthSession(store, {
      username: 'admin',
      origin,
      strongAt: new Date(),
      mcpGrant: {
        clientName: 'Stage AI',
        scopes: ['doorking:read', 'doorking:stage'],
        relays: { [GATE_A.phoneNumber]: [0, 1] },
        allowActivity: false,
      },
    });
    const readOnlySession = await seedMcpOAuthSession(store, {
      username: 'admin',
      origin,
      strongAt: new Date(),
      mcpGrant: {
        clientName: 'Read AI',
        scopes: ['doorking:read'],
        relays: { [GATE_A.phoneNumber]: [0, 1] },
        allowActivity: false,
      },
    });
    const socialSession = await seedMcpOAuthSession(store, {
      username: 'admin',
      origin,
      authClass: 'social_resident',
      mcpGrant: {
        clientName: 'Social AI',
        scopes: ['doorking:read', 'doorking:stage'],
        relays: { [GATE_A.phoneNumber]: [0, 1] },
        allowActivity: false,
      },
    });
    const mcpCall = (token: string, body: unknown) =>
      call('PUT', `${G}/prefs`, {
        key: token,
        body,
      });

    const rev0 = String((await call('GET', `${G}/prefs`, { cookie })).body.revision);

    // 1. Missing scope -> 403.
    assert.equal(
      (
        await mcpCall(readOnlySession.token, {
          features: { floors: false },
          expectedRevision: rev0,
        })
      ).status,
      403,
    );
    // 2. social_resident -> 403.
    assert.equal(
      (
        await mcpCall(socialSession.token, {
          features: { floors: false },
          expectedRevision: rev0,
        })
      ).status,
      403,
    );
    // 3. Refused immediate-effect field -> 403, nothing saved.
    assert.equal(
      (await mcpCall(stageSession.token, { adminPhone: '5550199', expectedRevision: rev0 })).status,
      403,
    );
    assert.equal((await dk.getPrefs(store, GATE_A.phoneNumber)).adminPhone, undefined);
    // 4. Mixed allowed + refused -> 403, nothing saved.
    assert.equal(
      (
        await mcpCall(stageSession.token, {
          relayLabels: { '0': 'Nope' },
          adminPhone: '5550199',
          expectedRevision: rev0,
        })
      ).status,
      403,
    );
    assert.equal((await dk.getPrefs(store, GATE_A.phoneNumber)).relayLabels, undefined);
    // 5. No allowed field -> 400.
    assert.equal((await mcpCall(stageSession.token, { expectedRevision: rev0 })).status, 400);
    // 6. Missing expectedRevision -> 400.
    assert.equal((await mcpCall(stageSession.token, { relayLabels: { '0': 'Gate' } })).status, 400);
    // 7. Malformed expectedRevision -> 400.
    assert.equal(
      (await mcpCall(stageSession.token, { relayLabels: { '0': 'Gate' }, expectedRevision: 'bad' }))
        .status,
      400,
    );
    // 8. Allowed patch with current revision -> 200.
    const ok = await mcpCall(stageSession.token, {
      relayLabels: { '0': 'Main' },
      features: { floors: false },
      expectedRevision: rev0,
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((ok.body.relayLabels as Record<string, string>)['0'], 'Main');
    // 9. Stale expectedRevision -> 409 SETTINGS_CHANGED.
    const stale = await mcpCall(stageSession.token, {
      relayLabels: { '0': 'Stale' },
      expectedRevision: rev0,
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'SETTINGS_CHANGED');

    // Cookie session keeps expectedRevision optional and immediate-effect fields allowed.
    const cookieOk = await call('PUT', `${G}/prefs`, {
      cookie,
      body: { adminPhone: '5550123' },
    });
    assert.equal(cookieOk.status, 200);
    assert.equal(cookieOk.body.adminPhone, '5550123');

    // Gate API key keeps expectedRevision optional and settings:write behavior unchanged.
    const { key } = await dk.createApiKey(
      store,
      GATE_A.phoneNumber,
      {
        name: 'Prefs key',
        role: 'editor',
        scopes: ['settings:read', 'settings:write'],
      },
      'admin',
    );
    const keyOk = await call('PUT', `${G}/prefs`, {
      key,
      body: { relayLabels: { '0': 'Key Main' } },
    });
    assert.equal(keyOk.status, 200);
    assert.equal((keyOk.body.relayLabels as Record<string, string>)['0'], 'Key Main');
  }),
);

test(
  'B-2: reverting a strike-time edit while Tracker is on preserves reverted time on switch off and pull 0',
  withServer(async ({ store, call }) => {
    const { cookie, G, relayTimes, put, settings, events } = await trackerGate(store, call);
    const base = syntheticGate();
    const base5 = dk.applyGateSettings(base.names, { relay1Time: '5' }).buffer;
    await pullInto(store, { names: base5, phone: base.phone, cards: base.cards });

    assert.equal((await settings({ relay1Time: '8' })).status, 200);
    const strikeEvent = must((await events()).find((e) => e.summary === 'Changed gate settings'));
    assert.equal((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    await dk.markTrackerZeroSent(store, GATE_A.phoneNumber, [1], 'op-b2');

    const reverted = await call('POST', `${G}/history/${strikeEvent.id}/revert`, {
      cookie,
      body: {},
    });
    assert.equal(reverted.status, 200, JSON.stringify(reverted.body));

    assert.equal((await put({ enabled: false })).status, 200);
    const zeroNames = dk.applyGateSettings(
      base.names,
      { relay1Time: '0' },
      { restore: true },
    ).buffer;
    await pullInto(store, { names: zeroNames, phone: base.phone, cards: base.cards });

    assert.equal((await relayTimes())[0], '5');
    const prepared = await dk.prepareSend(store, GATE_A.phoneNumber, undefined, {
      allowUnedited: true,
    });
    assert.equal(dk.readStrikeByte(prepared.files['names.bin'], 1), '5');
  }),
);

test(
  'B-5: PUT /settings with 0 over a remembered 5 reports changedBlocks [0] for raw 5 and raw 0',
  withServer(async ({ store, call }) => {
    const { settings, stored } = await trackerGate(store, call);
    const base = syntheticGate();
    base.names.set([1, 2, 3, 4]); // The gate's master code, so only the strike time can change block 0.
    const base5 = dk.applyGateSettings(base.names, { relay1Time: '5' }).buffer;
    const switchesOff = { enabled: false, tracker1: false, tracker2: false };

    const namesBlocks = async () => {
      const status = await dk.cacheStatus(store, GATE_A.phoneNumber);
      const names = must(status.files.find((f) => f.name === 'names.bin'));
      assert.ok(names.cached);
      return names.changedBlocks;
    };
    const assertZeroMatches = async () => {
      await dk.setPrefs(store, GATE_A.phoneNumber, {
        tracker: { ...switchesOff, prevTime1: '5', zeroSent1: 'op-b5' },
      });
      assert.deepEqual(await namesBlocks(), []);
      const saved = await settings({ relay1Time: '0' });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.deepEqual(saved.body.changedBlocks, [0]);
      assert.deepEqual(await stored(), switchesOff);
      assert.deepEqual(await namesBlocks(), [0]);
      const prepared = await dk.prepareSend(store, GATE_A.phoneNumber, undefined, {
        allowUnedited: true,
      });
      assert.deepEqual(prepared.changedBlocks['names.bin'], [0]);
      assert.equal(dk.readStrikeByte(prepared.files['names.bin'], 1), '0');
    };

    await pullInto(store, { names: base5, phone: base.phone, cards: base.cards });
    await assertZeroMatches(); // Raw 5 -> 0.
    await assertZeroMatches(); // Raw already 0.
  }),
);

for (const step of ['settings save', 'pull'] as const) {
  test(
    `C-1: an unrelated ${step} on a board without Tracker keeps the time that switch-off restores`,
    withServer(async ({ store, call }) => {
      const { put, settings, stored } = await trackerGate(store, call);
      const base = syntheticGate();
      base.names[dk.TRACKER_STRIKE_OFFSETS[1]] = 7;
      const pulled = { names: base.names, phone: base.phone, cards: base.cards };
      await pullInto(store, pulled);
      assert.equal((await settings({ relay1Time: '0' })).status, 200);
      await dk.setGateBoardProfile(store, GATE_A.phoneNumber, {
        boardModel: '1834',
        boardRevision: null,
        memPlus: null,
      });
      const tracker = { enabled: true, tracker1: true, tracker2: false, prevTime1: '7' };
      await dk.setPrefs(store, GATE_A.phoneNumber, { tracker });

      if (step === 'pull') await pullInto(store, pulled);
      else assert.equal((await settings({ relay2Time: '9' })).status, 200);
      assert.deepEqual(await stored(), tracker);

      const off = await put({ enabled: false, tracker1: false, tracker2: false });
      assert.equal(off.status, 200);
      const names = must((await dk.readCacheFiles(store, GATE_A.phoneNumber))['names.bin']);
      assert.equal(dk.readStrikeByte(names.data, 1), '7');
    }),
  );
}

test(
  'B-7: saving relayLabels drops stale prevTime1 without switch/marker, keeps marked or active, and logs no Tracker change',
  withServer(async ({ store, call }) => {
    const { cookie, G, stored, events } = await trackerGate(store, call);
    const saveLabel = async (label: string) => {
      const res = await call('PUT', `${G}/prefs`, {
        cookie,
        body: { relayLabels: { '0': label } },
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    };

    // 1. Stale prevTime1 with switch off and no marker -> removed, no Tracker History change.
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      tracker: { enabled: false, tracker1: false, tracker2: false, prevTime1: '6' },
    });
    await saveLabel('Gate One');
    assert.deepEqual(await stored(), { enabled: false, tracker1: false, tracker2: false });
    const ev1 = must((await events())[0]);
    assert.equal(ev1.summary, 'Changed Relay names');

    // 2. prevTime1 with zeroSent1 marker -> kept.
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      tracker: {
        enabled: false,
        tracker1: false,
        tracker2: false,
        prevTime1: '6',
        zeroSent1: 'op-b7',
      },
    });
    await saveLabel('Gate Two');
    assert.deepEqual(await stored(), {
      enabled: false,
      tracker1: false,
      tracker2: false,
      prevTime1: '6',
      zeroSent1: 'op-b7',
    });

    // 3. prevTime1 with switch on (even on a board lacking Tracker) -> kept.
    await dk.setGateBoardProfile(store, GATE_A.phoneNumber, {
      boardModel: '1834',
      boardRevision: null,
      memPlus: null,
    });
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '6' },
    });
    await saveLabel('Gate Three');
    assert.deepEqual(await stored(), {
      enabled: true,
      tracker1: true,
      tracker2: false,
      prevTime1: '6',
    });
    const ev3 = must((await events())[0]);
    assert.equal(ev3.summary, 'Changed Relay names');
  }),
);
