// Run with: node --test test/stage3-m3-cache.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as dk from '../index.ts';
import type { GateTracker } from '../src/types.ts';
import { computePrefsRevision, normalizeSessionConfig } from '../web/jobs/helpers.ts';
import {
  endedJob,
  GATE_A,
  PHONE,
  pullInto,
  PW,
  saveWorking,
  seedGate,
  signIn,
  syntheticGate,
  trackerGate,
  withServer,
  withStore,
  working,
} from './helpers/gate-cache-harness.ts';

const S30_CAPS = dk.capabilitiesFor(
  { connType: 'dks_data_ip', systemFamily: 'series30' },
  { enable1812Writes: false },
);
const NO_APB_CAPS = { supportsApb: false };
const NO_TRACKER_CAPS = { supportsTracker: false };

function gateFilesWithTimes(
  relay1: number,
  relay2: number,
): { 'names.bin': Buffer; 'phone.bin': Buffer; 'cards.bin': Buffer } {
  const g = syntheticGate();
  g.names[0x04] = relay1;
  g.names[0x05] = relay2;
  return { 'names.bin': g.names, 'phone.bin': g.phone, 'cards.bin': g.cards };
}

test('M-3 pure helpers: locked, intended, effective, and non-mutating BoardFiles derivation', () => {
  const locked1: GateTracker = {
    enabled: true,
    tracker1: true,
    tracker2: false,
    prevTime1: '7',
  };
  assert.equal(dk.isTrackerRelayLocked(1, S30_CAPS, locked1), true);
  assert.equal(dk.isTrackerRelayLocked(2, S30_CAPS, locked1), false);
  assert.equal(dk.isTrackerRelayLocked(1, NO_TRACKER_CAPS, locked1), false);

  assert.equal(dk.intendedRelayStrikeTime(1, '0', S30_CAPS, locked1), '7');
  assert.equal(dk.effectiveRelayStrikeTime(1, '0', S30_CAPS, locked1), '0');
  assert.equal(dk.intendedRelayStrikeTime(1, '12', S30_CAPS, locked1), '12');
  assert.equal(dk.effectiveRelayStrikeTime(1, '12', S30_CAPS, locked1), '0');

  // Stale prevTime without zeroSent while unlocked is ignored at read time.
  const stale: GateTracker = { enabled: false, tracker1: false, prevTime1: '9' };
  assert.equal(dk.intendedRelayStrikeTime(1, '0', S30_CAPS, stale), '0');
  assert.equal(dk.effectiveRelayStrikeTime(1, '0', S30_CAPS, stale), '0');

  // Remembered time counts while zeroSent is set even after switch-off.
  const unsent: GateTracker = { prevTime1: '9', zeroSent1: 'attempt-1' };
  assert.equal(dk.intendedRelayStrikeTime(1, '0', S30_CAPS, unsent), '9');
  assert.equal(dk.effectiveRelayStrikeTime(1, '0', S30_CAPS, unsent), '9');

  assert.deepEqual(dk.TRACKER_STRIKE_OFFSETS, { 1: 0x04, 2: 0x05 });
  assert.equal(dk.readStrikeByte(gateFilesWithTimes(7, 12)['names.bin'], 1), '7');
  assert.equal(dk.readStrikeByte(gateFilesWithTimes(7, 12)['names.bin'], 2), '12');

  const input = gateFilesWithTimes(7, 12);
  const origNames = Buffer.from(input['names.bin']);
  const eff = dk.deriveEffectiveBoardFiles(input, S30_CAPS, locked1);
  assert.deepEqual(eff.maskedRelays, [1]);
  assert.equal(eff.files['names.bin']?.[0x04], 0);
  assert.equal(eff.files['names.bin']?.[0x05], 12);
  assert.deepEqual(input['names.bin'], origNames);

  const rawZero = gateFilesWithTimes(0, 12);
  const origZero = Buffer.from(rawZero['names.bin']);
  const intended = dk.deriveIntendedBoardFiles(rawZero, S30_CAPS, unsent);
  assert.equal(intended.files['names.bin']?.[0x04], 9);
  assert.equal(intended.files['names.bin']?.[0x05], 12);
  assert.deepEqual(rawZero['names.bin'], origZero);
});

test(
  'M-3 markTrackerZeroSent & retireTrackerZeroSent: recomputes current intended time and respects marker ownership',
  withStore(async (store) => {
    await seedGate(store);
    await dk.applyPull(store, PHONE, gateFilesWithTimes(7, 12), 255);
    await dk.setPrefs(store, PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '5' },
    });

    // Current raw working time is 7, so marking records 7 (not stale 5) and sets attempt id.
    await dk.markTrackerZeroSent(store, PHONE, [1], 'op-1');
    assert.deepEqual((await dk.getPrefs(store, PHONE)).tracker, {
      enabled: true,
      tracker1: true,
      tracker2: false,
      prevTime1: '7',
      zeroSent1: 'op-1',
    });

    // A second attempt keeps op-1 as the owning zeroSent1 id while refreshing prevTime1 if changed.
    const w = await working(store);
    const updated = Buffer.from(w.names);
    updated[0x04] = 15;
    await saveWorking(store, { ...w, names: updated });
    await dk.markTrackerZeroSent(store, PHONE, [1], 'op-2');
    assert.deepEqual((await dk.getPrefs(store, PHONE)).tracker, {
      enabled: true,
      tracker1: true,
      tracker2: false,
      prevTime1: '15',
      zeroSent1: 'op-1',
    });

    // Retiring a non-owning id leaves op-1 intact.
    await dk.retireTrackerZeroSent(store, PHONE, 'op-other');
    assert.equal((await dk.getPrefs(store, PHONE)).tracker?.zeroSent1, 'op-1');

    // Switch off while op-1 is set keeps both markers.
    const off = await dk.reconcileTrackerOnSwitch(
      store,
      PHONE,
      { enabled: false, tracker1: false, tracker2: false },
      S30_CAPS,
    );
    assert.deepEqual(off.tracker, {
      enabled: false,
      tracker1: false,
      tracker2: false,
      prevTime1: '15',
      zeroSent1: 'op-1',
    });
    await dk.setPrefs(store, PHONE, { tracker: off.tracker });

    // Retiring op-1 when base is non-zero (7) drops both markers.
    await dk.retireTrackerZeroSent(store, PHONE, 'op-1');
    assert.deepEqual((await dk.getPrefs(store, PHONE)).tracker, {
      enabled: false,
      tracker1: false,
      tracker2: false,
    });

    // Retiring op-zero when base is '0' keeps prevTime1 and sets zeroSent1 = 'base'.
    await dk.applyPull(store, PHONE, gateFilesWithTimes(0, 12), 255);
    await dk.setPrefs(store, PHONE, {
      tracker: { prevTime1: '11', zeroSent1: 'op-zero' },
    });
    await dk.retireTrackerZeroSent(store, PHONE, 'op-zero');
    assert.deepEqual((await dk.getPrefs(store, PHONE)).tracker, {
      prevTime1: '11',
      zeroSent1: 'base',
    });
  }),
);

test(
  'M-3 switch rules, pre-upgrade raw restore, Rule 6 write, explicit save, and resetCache',
  withStore(async (store) => {
    await seedGate(store);
    await dk.applyPull(store, PHONE, gateFilesWithTimes(7, 12), 255);

    // Switch on captures base/raw time 7 into prevTime1.
    const on = await dk.reconcileTrackerOnSwitch(
      store,
      PHONE,
      { enabled: true, tracker1: true, tracker2: false },
      S30_CAPS,
    );
    assert.deepEqual(on.tracker, {
      enabled: true,
      tracker1: true,
      tracker2: false,
      prevTime1: '7',
    });
    await dk.setPrefs(store, PHONE, { tracker: on.tracker });

    // Rule 6: writing '0' to raw working while locked saves intended time to prevTime1.
    const w = await working(store);
    const zeroed = Buffer.from(w.names);
    zeroed[0x04] = 0;
    await dk.writeCacheFiles(store, PHONE, { 'names.bin': zeroed }, 255);
    assert.equal((await dk.getPrefs(store, PHONE)).tracker?.prevTime1, '7');

    // Switch off never-sent with pre-upgrade raw '0' over non-zero base restores raw to 7 and drops markers.
    const off = await dk.reconcileTrackerOnSwitch(store, PHONE, undefined, S30_CAPS);
    assert.equal(off.rawModified, true);
    assert.equal(off.tracker, undefined);
    assert.equal((await working(store)).names[0x04], 7);

    // Switch off with base '0' keeps prevTime1 and sets zeroSent1 = 'base'.
    await dk.applyPull(store, PHONE, gateFilesWithTimes(0, 12), 255);
    await dk.setPrefs(store, PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '8' },
    });
    const offBase = await dk.reconcileTrackerOnSwitch(store, PHONE, undefined, S30_CAPS);
    assert.deepEqual(offBase.tracker, { prevTime1: '8', zeroSent1: 'base' });
    await dk.setPrefs(store, PHONE, { tracker: offBase.tracker });

    // Explicit save while unlocked drops both markers even when raw bytes did not change.
    const wUnchanged = await working(store);
    await dk.writeCacheFiles(store, PHONE, { 'names.bin': wUnchanged.names }, 255, {
      explicitRelays: [1],
    });
    assert.equal((await dk.getPrefs(store, PHONE)).tracker, undefined);

    // resetCache keeps prevTime1 and zeroSent1.
    await dk.setPrefs(store, PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '25', zeroSent1: 'x' },
    });
    await dk.resetCache(store, PHONE);
    assert.deepEqual((await dk.getPrefs(store, PHONE)).tracker, {
      enabled: true,
      tracker1: true,
      tracker2: false,
      prevTime1: '25',
      zeroSent1: 'x',
    });

    // Rule 6 regression: base '0', locked prevTime1='7', raw working='15' -> resetCache and
    // changed unrelated pull ('refreshed') both preserve intended '15' instead of reverting to '7'.
    await dk.setPrefs(store, PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '7' },
    });
    const wLocked = await working(store);
    const restored15 = Buffer.from(wLocked.names);
    restored15[0x04] = 15;
    await saveWorking(store, { ...wLocked, names: restored15 });
    await dk.resetCache(store, PHONE);
    assert.equal((await dk.getPrefs(store, PHONE)).tracker?.prevTime1, '15');

    await dk.setPrefs(store, PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '7' },
    });
    await saveWorking(store, { ...wLocked, names: restored15 });
    const unrelatedPull = gateFilesWithTimes(0, 12);
    unrelatedPull['names.bin'][0x05] = 14; // unrelated relay2Time change
    const rebased = await dk.applyPull(store, PHONE, unrelatedPull, 255);
    assert.equal(rebased.outcome, 'rebased');
    assert.equal((await working(store)).names[0x04], 15);
    assert.equal(
      dk.intendedRelayStrikeTime(
        1,
        String((await working(store)).names[0x04]),
        S30_CAPS,
        (await dk.getPrefs(store, PHONE)).tracker,
      ),
      '15',
    );

    // Rebase Rule 6 regression: locked prevTime1='5', base/raw='7', ordinary pull '0' ->
    // refresh shortcut compares intended ('7') to base ('7'), still capturing '7' into prevTime1.
    await dk.replaceBase(store, PHONE, gateFilesWithTimes(7, 12), 255);
    await dk.setPrefs(store, PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '5' },
    });
    const rebasedPull = gateFilesWithTimes(0, 12);
    rebasedPull['names.bin'][0x05] = 15;
    const rebaseRes = await dk.applyPull(store, PHONE, rebasedPull, 255);
    assert.equal(rebaseRes.outcome, 'refreshed');
    assert.equal((await working(store)).names[0x04], 0);
    assert.equal((await dk.getPrefs(store, PHONE)).tracker?.prevTime1, '7');
    const offAfterRebase = await dk.reconcileTrackerOnSwitch(
      store,
      PHONE,
      { enabled: false, tracker1: false, tracker2: false },
      S30_CAPS,
    );
    assert.equal(offAfterRebase.tracker?.prevTime1, '7');
    assert.equal(offAfterRebase.tracker?.zeroSent1, 'base');

    // Rebase keeping a non-zero raw edit does NOT overwrite prevTime1.
    await dk.applyPull(store, PHONE, gateFilesWithTimes(5, 12), 255);
    await dk.setPrefs(store, PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '5' },
    });
    const wEdit = await working(store);
    const edited8 = Buffer.from(wEdit.names);
    edited8[0x04] = 8;
    await saveWorking(store, { ...wEdit, names: edited8 });
    const pull0Keep = await dk.applyPull(store, PHONE, gateFilesWithTimes(0, 12), 255);
    assert.equal(pull0Keep.outcome, 'rebased');
    assert.deepEqual(pull0Keep.conflicts, []);
    assert.equal((await working(store)).names[0x04], 8);
    assert.equal((await dk.getPrefs(store, PHONE)).tracker?.prevTime1, '5');
  }),
);

test(
  'M-3 supportsTracker: false pre-upgrade switch-off restores raw strike time over non-zero base',
  withStore(async (store) => {
    await seedGate(store);
    await dk.applyPull(store, PHONE, gateFilesWithTimes(7, 12), 255);
    const w = await working(store);
    const zeroed = Buffer.from(w.names);
    zeroed[0x04] = 0;
    await saveWorking(store, { ...w, names: zeroed });
    await dk.setPrefs(store, PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '7' },
    });
    const off = await dk.reconcileTrackerOnSwitch(
      store,
      PHONE,
      { enabled: false, tracker1: false, tracker2: false },
      NO_TRACKER_CAPS,
    );
    assert.equal(off.rawModified, true);
    assert.deepEqual(off.tracker, { enabled: false, tracker1: false, tracker2: false });
    assert.equal((await working(store)).names[0x04], 7);
  }),
);

test(
  'M-3 prepareSend, acceptSentPull, pull merge, and unchanged-shortcut rules',
  withStore(async (store) => {
    await seedGate(store);
    await dk.applyPull(store, PHONE, gateFilesWithTimes(7, 12), 255);
    await dk.setPrefs(store, PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '7' },
    });

    // Tracker toggle alone makes cache edited and prepareSend derives effective '0' + maskedRelays [1].
    assert.equal((await dk.cacheStatus(store, PHONE)).edited, true);
    const prepared = await dk.prepareSend(store, PHONE);
    assert.deepEqual(prepared.maskedRelays, [1]);
    assert.equal(prepared.files['names.bin']?.[0x04], 0);
    assert.equal(prepared.storedFiles['names.bin']?.[0x04], 0);
    assert.equal((await working(store)).names[0x04], 7); // raw working untouched

    // While send is in flight, a non-zero raw revert (15) still matches effective '0' on check pull,
    // and acceptSentPull saves 15 into prevTime1 instead of losing it.
    await dk.markTrackerZeroSent(store, PHONE, prepared.maskedRelays, 'send-1');
    const w = await working(store);
    const reverted = Buffer.from(w.names);
    reverted[0x04] = 15;
    await saveWorking(store, { ...w, names: reverted });
    const pulledZero = gateFilesWithTimes(0, 12);
    const later = await dk.acceptSentPull(
      store,
      PHONE,
      pulledZero,
      255,
      prepared.storedFiles,
      prepared.mode,
      { maskedRelays: prepared.maskedRelays },
    );
    assert.equal(later, null);
    assert.deepEqual((await dk.getPrefs(store, PHONE)).tracker, {
      enabled: true,
      tracker1: true,
      tracker2: false,
      prevTime1: '15',
      zeroSent1: 'send-1',
    });

    // Pull reading '0' while unlocked with zeroSent1 keeps both markers.
    await dk.setPrefs(store, PHONE, {
      tracker: {
        enabled: false,
        tracker1: false,
        tracker2: false,
        prevTime1: '15',
        zeroSent1: 'send-1',
      },
    });
    await dk.applyPull(store, PHONE, gateFilesWithTimes(0, 12), 255);
    assert.deepEqual((await dk.getPrefs(store, PHONE)).tracker, {
      enabled: false,
      tracker1: false,
      tracker2: false,
      prevTime1: '15',
      zeroSent1: 'send-1',
    });

    // Ordinary pull with base '0' and raw '0' treats relay as unedited; non-zero pull clears both markers when unlocked.
    const pull12 = await dk.applyPull(store, PHONE, gateFilesWithTimes(12, 12), 255);
    assert.equal(pull12.conflicts.length, 0);
    assert.deepEqual((await dk.getPrefs(store, PHONE)).tracker, {
      enabled: false,
      tracker1: false,
      tracker2: false,
    });
    assert.equal((await working(store)).names[0x04], 12);

    // Unchanged shortcut is skipped when raw is '0' over non-zero base with counting remembered time.
    const w2 = await working(store);
    const raw0 = Buffer.from(w2.names);
    raw0[0x04] = 0;
    await saveWorking(store, { ...w2, names: raw0 });
    await dk.setPrefs(store, PHONE, {
      tracker: { prevTime1: '12', zeroSent1: 'old' },
    });
    const skippedUnchanged = await dk.applyPull(store, PHONE, gateFilesWithTimes(12, 12), 255);
    assert.notEqual(skippedUnchanged.outcome, 'unchanged');
    assert.equal((await dk.getPrefs(store, PHONE)).tracker, undefined);

    // Verified send whose sent copy had relay 1 unlocked drops both markers even when time is '0'.
    await dk.applyPull(store, PHONE, gateFilesWithTimes(0, 12), 255);
    await dk.setPrefs(store, PHONE, {
      tracker: { prevTime1: '12', zeroSent1: 'old' },
    });
    const unlockedSent = await dk.prepareSend(store, PHONE, undefined, { allowUnedited: true });
    assert.deepEqual(unlockedSent.maskedRelays, []);
    await dk.acceptSentPull(
      store,
      PHONE,
      gateFilesWithTimes(0, 12),
      255,
      unlockedSent.storedFiles,
      unlockedSent.mode,
      { maskedRelays: unlockedSent.maskedRelays },
    );
    assert.equal((await dk.getPrefs(store, PHONE)).tracker, undefined);
  }),
);

test(
  'audit listHistory strips legacy private Tracker fields without rewriting DB rows and handles notes[]',
  withStore(async (store) => {
    await seedGate(store);
    await pullInto(store);
    const legacy = await dk.addEvent(store, PHONE, {
      user: 'admin',
      action: 'prefs',
      summary: 'Updated tracker',
      details: [
        {
          key: 'tracker',
          label: 'Tracker',
          change: 'changed',
          fields: [
            { field: 'enabled', from: 'false', to: 'true' },
            { field: 'prevTime1', from: '', to: '7' },
            { field: 'zeroSent1', from: '', to: 'op-1' },
          ],
        },
      ],
    });
    const privateOnly = await dk.addEvent(store, PHONE, {
      user: 'admin',
      action: 'prefs',
      summary: 'Private tracker only',
      details: [
        {
          key: 'tracker',
          label: 'Tracker',
          change: 'changed',
          fields: [
            { field: 'prevTime2', from: '', to: '12' },
            { field: 'zeroSent2', from: '', to: 'base' },
          ],
        },
      ],
    });
    const note: dk.DormantNote = {
      scope: 'gateConfig',
      code: 'CAPABILITY_UNSUPPORTED',
      key: 'antiPassBack',
      label: 'Anti-Pass Back',
      message: 'Anti-Pass Back is saved as enabled, but this gate profile does not support it.',
    };
    const withNote = await dk.addEvent(store, PHONE, {
      user: 'admin',
      action: 'send',
      summary: 'Sent',
      notes: [note],
    });

    const events = await dk.listHistory(store, PHONE);
    const legacyView = events.find((e) => e.id === legacy.id);
    assert.deepEqual(legacyView?.details?.[0]?.fields, [
      { field: 'enabled', from: 'false', to: 'true' },
    ]);
    assert.equal(legacyView?.notes, undefined);

    const privateOnlyView = events.find((e) => e.id === privateOnly.id);
    assert.equal(privateOnlyView?.details, undefined);

    const withNoteView = events.find((e) => e.id === withNote.id);
    assert.deepEqual(withNoteView?.notes, [note]);

    // Verify stored DB row was NOT rewritten.
    const rawRow = await dk.one<{ data: { details: { fields: { field: string }[] }[] } }>(
      store,
      'SELECT data FROM history WHERE id = $1',
      [legacy.id],
    );
    assert.deepEqual(
      rawRow?.data.details[0]?.fields.map((f) => f.field),
      ['enabled', 'prevTime1', 'zeroSent1'],
    );
  }),
);

test('B-2 normalizeSessionConfig filters antiPassBack and computePrefsRevision ignores marker-only tracker', () => {
  const gate = { connType: 'dks_data_ip' as const, boardModel: null, memPlus: null };
  assert.equal(
    normalizeSessionConfig(
      gate,
      { gateConfig: { antiPassBack: 'Y' } },
      dk.GATE_DEFAULTS,
      NO_APB_CAPS,
    ).antiPassBack,
    'N',
  );
  assert.equal(
    normalizeSessionConfig(gate, { gateConfig: { antiPassBack: 'Y' } }, dk.GATE_DEFAULTS, {
      supportsApb: true,
    }).antiPassBack,
    'Y',
  );

  const key = crypto.randomBytes(32);
  const baseRev = computePrefsRevision(key, {});
  assert.equal(
    computePrefsRevision(key, { tracker: { prevTime1: '7', zeroSent1: 'op-1' } }),
    baseRev,
  );
  const withSwitches = computePrefsRevision(key, {
    tracker: { enabled: true, tracker1: true, tracker2: false },
  });
  assert.equal(
    computePrefsRevision(key, {
      tracker: {
        enabled: true,
        tracker1: true,
        tracker2: false,
        prevTime1: '7',
        zeroSent1: 'op-1',
      },
    }),
    withSwitches,
  );
  assert.notEqual(withSwitches, baseRev);
});

test(
  'M-3 Scenario #2 over real SOAP: on -> send -> off -> send -> later gate 0 -> no unsent change',
  withServer(async ({ store, call, dks }) => {
    const { cookie, G, put, stored } = await trackerGate(store, call);
    const initNames = Buffer.from(syntheticGate().names);
    Buffer.from([1, 2, 3, 4]).copy(initNames, 0);
    initNames[0x04] = 5;
    initNames[0x05] = 12;
    const initBoard = {
      'names.bin': initNames,
      'phone.bin': syntheticGate().phone,
      'cards.bin': syntheticGate().cards,
    };
    await dk.applyPull(store, GATE_A.phoneNumber, initBoard, 255);
    const baseFiles = (await dk.readBaseFiles(store, GATE_A.phoneNumber))?.files;
    assert.ok(baseFiles?.['names.bin'] && baseFiles['phone.bin'] && baseFiles['cards.bin']);
    dks.setResidentFiles({
      'names.bin': Buffer.from(baseFiles['names.bin']),
      'phone.bin': Buffer.from(baseFiles['phone.bin']),
      'cards.bin': Buffer.from(baseFiles['cards.bin']),
    });
    assert.equal(
      (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
      200,
    );

    // 1. Switch on -> send masked 0.
    assert.equal((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    const send1 = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.equal(send1.status, 202, JSON.stringify(send1.body));
    assert.equal((await endedJob(call, cookie, G)).state, 'done');
    assert.ok((await stored())?.zeroSent1);

    // 2. Switch off (keeps prevTime1='5' + zeroSent1) -> send restored 5.
    assert.equal((await put({ enabled: false, tracker1: false, tracker2: false })).status, 200);
    const send2 = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.equal(send2.status, 202, JSON.stringify(send2.body));
    assert.equal((await endedJob(call, cookie, G)).state, 'done');
    assert.equal((await stored())?.prevTime1, undefined);
    assert.equal((await stored())?.zeroSent1, undefined);

    // 3. Later gate reads 0 -> no unsent change.
    const board0Names = Buffer.from(baseFiles['names.bin']);
    board0Names[0x04] = 0;
    const pull0 = await dk.applyPull(
      store,
      GATE_A.phoneNumber,
      {
        'names.bin': board0Names,
        'phone.bin': baseFiles['phone.bin'],
        'cards.bin': baseFiles['cards.bin'],
      },
      255,
    );
    assert.equal(pull0.outcome, 'refreshed');
    assert.equal((await dk.cacheStatus(store, GATE_A.phoneNumber)).edited, false);
  }),
);

test(
  'M-3 Scenario #2 over real Web Serial: on -> send -> off -> send -> later gate 0 + success/failure History notes[]',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'admin',
      ['pass' + 'word']: PW,
      email: 'admin@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    const init = gateFilesWithTimes(5, 12);
    Buffer.from([1, 2, 3, 4]).copy(init['names.bin'], 0);
    const initialImage = dk.packFullHttpBin(init);
    const cookie = await signIn(call, 'admin', PW);
    assert.equal(
      (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
      200,
    );
    const added = await call('POST', '/api/gates/local-serial', {
      cookie,
      body: {
        masterCode: '1234',
        systemFamily: 'series30',
        serialBaud: 19200,
        gateConfig: {},
        initialImageB64: initialImage.toString('base64'),
      },
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const phone = String(added.body.phoneNumber);
    const G = `/api/gates/${phone}`;

    const previewHash = async () =>
      String((await call('GET', `${G}/send`, { cookie })).body.diffHash);

    // Turn Tracker on (tracker1), then off with hidden child tracker2=true so notes[] has TRACKER_OFF on both success and failure.
    assert.equal(
      (
        await call('PUT', `${G}/prefs`, {
          cookie,
          body: { tracker: { enabled: true, tracker1: true, tracker2: false } },
        })
      ).status,
      200,
    );
    const b1 = await call('POST', `${G}/local-sync/begin`, {
      cookie,
      body: { what: 'send', expectedDiffHash: await previewHash() },
    });
    assert.equal(b1.status, 200, JSON.stringify(b1.body));
    const img1 = Buffer.from(String(b1.body.sendImageB64), 'base64');
    const c1 = await call('POST', `${G}/local-sync/${String(b1.body.leaseId)}/complete`, {
      cookie,
      body: { sendOutcome: 'sent', firmware: 0x32, verifiedImageB64: img1.toString('base64') },
    });
    assert.equal(c1.status, 200, JSON.stringify(c1.body));
    assert.ok((await dk.getPrefs(store, phone)).tracker?.zeroSent1);

    // Switch off while keeping hidden child switch tracker2=true to verify History notes[] on success and failure.
    assert.equal(
      (
        await call('PUT', `${G}/prefs`, {
          cookie,
          body: { tracker: { enabled: false, tracker1: false, tracker2: true } },
        })
      ).status,
      200,
    );
    // Failure (verification mismatch) records History notes[].
    const bFail = await call('POST', `${G}/local-sync/begin`, {
      cookie,
      body: { what: 'send', expectedDiffHash: await previewHash() },
    });
    assert.equal(bFail.status, 200, JSON.stringify(bFail.body));
    const cFail = await call('POST', `${G}/local-sync/${String(bFail.body.leaseId)}/complete`, {
      cookie,
      body: { sendOutcome: 'sent', firmware: 0x32, verifiedImageB64: img1.toString('base64') },
    });
    assert.equal(cFail.status, 409, JSON.stringify(cFail.body));

    // Success records History notes[] and clears prevTime1/zeroSent1.
    const b2 = await call('POST', `${G}/local-sync/begin`, {
      cookie,
      body: { what: 'send', expectedDiffHash: await previewHash() },
    });
    assert.equal(b2.status, 200, JSON.stringify(b2.body));
    const img2 = Buffer.from(String(b2.body.sendImageB64), 'base64');
    const c2 = await call('POST', `${G}/local-sync/${String(b2.body.leaseId)}/complete`, {
      cookie,
      body: { sendOutcome: 'sent', firmware: 0x32, verifiedImageB64: img2.toString('base64') },
    });
    assert.equal(c2.status, 200, JSON.stringify(c2.body));
    assert.equal((await dk.getPrefs(store, phone)).tracker?.prevTime1, undefined);
    assert.equal((await dk.getPrefs(store, phone)).tracker?.zeroSent1, undefined);

    const history = await dk.listHistory(store, phone);
    const failedSend = history.find((e) => e.action === 'send' && e.result === 'failed');
    const okSend = history.find(
      (e) => e.action === 'send' && e.result === 'done' && e.notes?.length,
    );
    assert.ok(
      failedSend?.notes?.some(
        (n) => n.scope === 'tracker' && n.code === 'TRACKER_OFF' && n.keys?.includes('tracker2'),
      ),
      JSON.stringify(failedSend),
    );
    assert.ok(
      okSend?.notes?.some(
        (n) => n.scope === 'tracker' && n.code === 'TRACKER_OFF' && n.keys?.includes('tracker2'),
      ),
      JSON.stringify(okSend),
    );

    // Later gate reads 0 -> no unsent change.
    const pull0Files = gateFilesWithTimes(0, 12);
    Buffer.from([1, 2, 3, 4]).copy(pull0Files['names.bin'], 0);
    const pull0 = await dk.applyPull(store, phone, pull0Files, 255);
    assert.equal(pull0.outcome, 'refreshed');
    assert.equal((await dk.cacheStatus(store, phone)).edited, false);
  }),
);

test(
  'M-3 Scenario #7 over real SOAP: upload lands on board, check pull fails -> switch off -> pull 0 keeps remembered time',
  withServer(async ({ store, call, dks }) => {
    const { cookie, G, put, settings, stored } = await trackerGate(store, call);
    assert.equal((await settings({ relay1Time: '5' })).status, 200);
    const baseFiles = (await dk.readBaseFiles(store, GATE_A.phoneNumber))?.files;
    assert.ok(baseFiles?.['names.bin'] && baseFiles['phone.bin'] && baseFiles['cards.bin']);
    const liveBoard: Record<string, Buffer> = {
      'names.bin': Buffer.from(baseFiles['names.bin']),
      'phone.bin': Buffer.from(baseFiles['phone.bin']),
      'cards.bin': Buffer.from(baseFiles['cards.bin']),
    };
    dks.setResidentFiles(liveBoard);
    dks.onUpload(() => {
      // Upload already mutated liveBoard in place; fail the subsequent check pull.
      dks.setResidentFiles(null);
    });
    assert.equal(
      (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
      200,
    );

    assert.equal((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    const sendRes = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.equal(sendRes.status, 202, JSON.stringify(sendRes.body));
    const job = await endedJob(call, cookie, G);
    assert.equal(job.state, 'failed', JSON.stringify(job));
    assert.equal(liveBoard['names.bin']?.[0x04], 0);
    assert.equal((await stored())?.prevTime1, '5');
    assert.ok((await stored())?.zeroSent1);

    // Switch off while check pull is still missing -> keeps remembered time and marker.
    assert.equal((await put({ enabled: false, tracker1: false, tracker2: false })).status, 200);
    assert.equal((await stored())?.prevTime1, '5');
    assert.ok((await stored())?.zeroSent1);

    // Subsequent pull reads 0 from the board -> remembered time stays intact.
    await dk.applyPull(store, GATE_A.phoneNumber, liveBoard, 255);
    assert.equal((await stored())?.prevTime1, '5');
    assert.ok((await stored())?.zeroSent1);
  }),
);

test(
  'A-1 ordinary pull 5/7/0 (locked and switched off with zeroSent1) has no conflict and prepareSend succeeds',
  withStore(async (store) => {
    await seedGate(store);
    for (const tracker of [
      { enabled: true, tracker1: true, tracker2: false, prevTime1: '5' },
      { enabled: false, tracker1: false, tracker2: false, prevTime1: '5', zeroSent1: 'op-1' },
    ] satisfies GateTracker[]) {
      await dk.applyPull(store, PHONE, gateFilesWithTimes(5, 12), 255);
      await dk.setPrefs(store, PHONE, { tracker });
      const w = await working(store);
      const edited7 = Buffer.from(w.names);
      edited7[0x04] = 7;
      await dk.writeCacheFiles(store, PHONE, { 'names.bin': edited7 }, 255);
      const pulled = await dk.applyPull(store, PHONE, gateFilesWithTimes(0, 12), 255);
      assert.deepEqual(pulled.conflicts, []);
      assert.equal(
        dk.intendedRelayStrikeTime(
          1,
          String((await working(store)).names[0x04]),
          S30_CAPS,
          (await dk.getPrefs(store, PHONE)).tracker,
        ),
        '7',
      );
      const locked = tracker.enabled;
      const prepared = await dk.prepareSend(
        store,
        PHONE,
        undefined,
        locked ? { allowUnedited: true } : undefined,
      );
      assert.equal(prepared.intendedFiles['names.bin']?.[0x04], 7);
      if (!locked) assert.equal(prepared.files['names.bin']?.[0x04], 7);
    }
  }),
);

test(
  'A-1 failed check pull: 7/5, 5/7, 7/0 have no conflict; 7/9 conflicts; mid-send off + explicit 5 with gate 0 stays unsent',
  withStore(async (store) => {
    await seedGate(store);
    const runCase = async (mineTime: number, gateTime: number) => {
      await dk.replaceBase(store, PHONE, gateFilesWithTimes(5, 12), 255);
      await dk.setPrefs(store, PHONE, {
        tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '5' },
      });
      const prepared = await dk.prepareSend(store, PHONE);
      assert.deepEqual(prepared.maskedRelays, [1]);
      const w = await working(store);
      const mineNames = Buffer.from(w.names);
      mineNames[0x04] = mineTime;
      await dk.writeCacheFiles(store, PHONE, { 'names.bin': mineNames }, 255);
      // Distinct relay2 bypasses the `unchanged` shortcut when gateTime equals the base (e.g. 7/5).
      return dk.applyPull(store, PHONE, gateFilesWithTimes(gateTime, 13), 255, new Date(), {
        files: prepared.storedFiles,
        mode: prepared.mode,
        verified: false,
        maskedRelays: prepared.maskedRelays,
      });
    };

    const c75 = await runCase(7, 5);
    assert.equal(c75.outcome, 'rebased');
    assert.deepEqual(c75.conflicts, []);
    assert.equal((await working(store)).names[0x04], 7);

    const c57 = await runCase(5, 7);
    assert.deepEqual(c57.conflicts, []);
    assert.equal((await working(store)).names[0x04], 7);

    const c70 = await runCase(7, 0);
    assert.deepEqual(c70.conflicts, []);
    assert.equal((await working(store)).names[0x04], 7);

    const c79 = await runCase(7, 9);
    assert.equal(c79.conflicts.length, 1);
    assert.equal(c79.conflicts[0]?.key, 'relay1Time');

    // Mid-send switch-off plus explicit save 5 with gate at 0 keeps 5 unsent.
    await dk.replaceBase(store, PHONE, gateFilesWithTimes(5, 12), 255);
    await dk.setPrefs(store, PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '5' },
    });
    const prepared = await dk.prepareSend(store, PHONE);
    await dk.setPrefs(store, PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const w = await working(store);
    await dk.writeCacheFiles(store, PHONE, { 'names.bin': w.names }, 255, { explicitRelays: [1] });
    const pullMid = await dk.applyPull(store, PHONE, gateFilesWithTimes(0, 12), 255, new Date(), {
      files: prepared.storedFiles,
      mode: prepared.mode,
      verified: false,
      maskedRelays: prepared.maskedRelays,
    });
    assert.deepEqual(pullMid.conflicts, []);
    assert.equal((await working(store)).names[0x04], 5);
    assert.equal((await dk.cacheStatus(store, PHONE)).edited, true);
  }),
);

test(
  'A-2 base 0, locked, raw 15, pull 7 conflicts; mine gives 15 after switch-off and gate gives 7',
  withStore(async (store) => {
    await seedGate(store);
    for (const choice of ['mine', 'gate'] as const) {
      await dk.applyPull(store, PHONE, gateFilesWithTimes(0, 12), 255);
      await dk.setPrefs(store, PHONE, {
        tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '7' },
      });
      const w = await working(store);
      const raw15 = Buffer.from(w.names);
      raw15[0x04] = 15;
      await dk.writeCacheFiles(store, PHONE, { 'names.bin': raw15 }, 255);

      const pulled = await dk.applyPull(store, PHONE, gateFilesWithTimes(7, 12), 255);
      assert.equal(pulled.conflicts.length, 1);
      assert.equal(pulled.conflicts[0]?.key, 'relay1Time');
      await dk.resolveConflict(store, PHONE, { kind: 'setting', key: 'relay1Time', choice });
      const off = await dk.reconcileTrackerOnSwitch(
        store,
        PHONE,
        { enabled: false, tracker1: false, tracker2: false },
        S30_CAPS,
      );
      await dk.setPrefs(store, PHONE, { tracker: off.tracker });
      assert.equal((await working(store)).names[0x04], choice === 'mine' ? 15 : 7);
    }
  }),
);

test(
  'A-3 pending restore downgraded to 1834 agrees across cacheStatus, Settings, and prepareSend',
  withServer(async ({ store, call, dks }) => {
    const { cookie, G, put, relayTimes, stored } = await trackerGate(store, call);
    const init = gateFilesWithTimes(5, 12);
    Buffer.from([1, 2, 3, 4]).copy(init['names.bin'], 0);
    await dk.applyPull(store, GATE_A.phoneNumber, init, 255);
    const baseFiles = (await dk.readBaseFiles(store, GATE_A.phoneNumber))?.files;
    assert.ok(baseFiles?.['names.bin'] && baseFiles['phone.bin'] && baseFiles['cards.bin']);
    dks.setResidentFiles({
      'names.bin': Buffer.from(baseFiles['names.bin']),
      'phone.bin': Buffer.from(baseFiles['phone.bin']),
      'cards.bin': Buffer.from(baseFiles['cards.bin']),
    });
    assert.equal(
      (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
      200,
    );

    assert.equal((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    assert.equal(
      (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
      202,
    );
    assert.equal((await endedJob(call, cookie, G)).state, 'done');
    assert.ok((await stored())?.zeroSent1);
    assert.equal((await put({ enabled: false, tracker1: false, tracker2: false })).status, 200);

    // Downgrade to 1834 (supportsTracker: false) while zeroSent1 restore is pending.
    await dk.run(store, "UPDATE managed_gates SET board_model = '1834' WHERE phone = $1", [
      dk.phoneDigits(GATE_A.phoneNumber),
    ]);
    assert.equal((await dk.cacheStatus(store, GATE_A.phoneNumber)).edited, true);
    assert.equal((await relayTimes())[0], '5');
    const prepared = await dk.prepareSend(store, GATE_A.phoneNumber);
    assert.equal(prepared.files['names.bin']?.[0x04], 5);
  }),
);

test(
  'A-4 explicit 0 via whole-board write and resolveConflict(gate) leaves effective 0 with no markers',
  withStore(async (store) => {
    await seedGate(store);
    // 1. Whole-board write with explicitRelays: [1].
    await dk.applyPull(store, PHONE, gateFilesWithTimes(0, 12), 255);
    await dk.setPrefs(store, PHONE, {
      tracker: {
        enabled: false,
        tracker1: false,
        tracker2: false,
        prevTime1: '5',
        zeroSent1: 'op-1',
      },
    });
    const w1 = await working(store);
    const whole = {
      'names.bin': Buffer.from(w1.names),
      'phone.bin': Buffer.from(w1.phone),
      'cards.bin': Buffer.from(w1.cards),
    };
    whole['names.bin'][0x04] = 0;
    await dk.writeCacheFiles(store, PHONE, whole, 255, { explicitRelays: [1] });
    const afterWhole = await dk.getPrefs(store, PHONE);
    assert.equal(afterWhole.tracker?.prevTime1, undefined);
    assert.equal(afterWhole.tracker?.zeroSent1, undefined);
    assert.equal((await dk.cacheStatus(store, PHONE)).edited, false);
    assert.equal((await dk.cacheFileData(store, PHONE, 'names.bin'))?.[0x04], 0);

    // 2. resolveConflict(..., 'gate') on relay1Time clears markers and keeps effective 0.
    await dk.applyPull(store, PHONE, gateFilesWithTimes(5, 12), 255);
    await dk.setPrefs(store, PHONE, {
      tracker: {
        enabled: false,
        tracker1: false,
        tracker2: false,
        prevTime1: '9',
        zeroSent1: 'op-3',
      },
    });
    const w2 = await working(store);
    const edited9 = Buffer.from(w2.names);
    edited9[0x04] = 9;
    await dk.writeCacheFiles(store, PHONE, { 'names.bin': edited9 }, 255);
    await dk.applyPull(store, PHONE, gateFilesWithTimes(0, 12), 255);
    await dk.setConflicts(store, PHONE, [
      { kind: 'setting', key: 'relay1Time', label: 'Relay 1 strike time' },
    ]);
    await dk.resolveConflict(store, PHONE, { kind: 'setting', key: 'relay1Time', choice: 'gate' });
    const afterResolve = await dk.getPrefs(store, PHONE);
    assert.equal(afterResolve.tracker?.prevTime1, undefined);
    assert.equal(afterResolve.tracker?.zeroSent1, undefined);
    assert.equal((await working(store)).names[0x04], 0);
    assert.equal((await dk.cacheFileData(store, PHONE, 'names.bin'))?.[0x04], 0);
  }),
);

test(
  'A-8 cacheFileData .bin and .map agree for both masking and restoring while raw working stays untouched',
  withStore(async (store) => {
    await seedGate(store);
    // Masking: base/raw 5, locked -> .bin has 0, .map marks block 0 changed, raw stays 5.
    await dk.applyPull(store, PHONE, gateFilesWithTimes(5, 12), 255);
    await dk.setPrefs(store, PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '5' },
    });
    const maskedBin = await dk.cacheFileData(store, PHONE, 'names.bin');
    const maskedMap = await dk.cacheFileData(store, PHONE, 'names.map');
    assert.equal(maskedBin?.[0x04], 0);
    assert.equal(maskedMap?.[0], 1);
    assert.equal((await working(store)).names[0x04], 5);

    // Restoring: base/raw 0, unlocked with remembered 5 -> .bin has 5, .map marks block 0 changed, raw stays 0.
    await dk.applyPull(store, PHONE, gateFilesWithTimes(0, 12), 255);
    await dk.setPrefs(store, PHONE, {
      tracker: {
        enabled: false,
        tracker1: false,
        tracker2: false,
        prevTime1: '5',
        zeroSent1: 'op-1',
      },
    });
    const restoredBin = await dk.cacheFileData(store, PHONE, 'names.bin');
    const restoredMap = await dk.cacheFileData(store, PHONE, 'names.map');
    assert.equal(restoredBin?.[0x04], 5);
    assert.equal(restoredMap?.[0], 1);
    assert.equal((await working(store)).names[0x04], 0);
  }),
);

test(
  'M-3 Scenario #6 over real SOAP: locked pull 07 over remembered 05 -> send -> off -> 07',
  withServer(async ({ store, call, dks }) => {
    const { cookie, G, put, relayTimes, stored } = await trackerGate(store, call);
    const init = gateFilesWithTimes(5, 12);
    Buffer.from([1, 2, 3, 4]).copy(init['names.bin'], 0);
    await dk.applyPull(store, GATE_A.phoneNumber, init, 255);
    const baseFiles = (await dk.readBaseFiles(store, GATE_A.phoneNumber))?.files;
    assert.ok(baseFiles?.['names.bin'] && baseFiles['phone.bin'] && baseFiles['cards.bin']);
    dks.setResidentFiles({
      'names.bin': Buffer.from(baseFiles['names.bin']),
      'phone.bin': Buffer.from(baseFiles['phone.bin']),
      'cards.bin': Buffer.from(baseFiles['cards.bin']),
    });
    assert.equal(
      (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
      200,
    );

    assert.equal((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    assert.equal((await stored())?.prevTime1, '5');

    // Locked pull reads 07 from the board.
    const pull07 = gateFilesWithTimes(7, 12);
    Buffer.from([1, 2, 3, 4]).copy(pull07['names.bin'], 0);
    const pullRes = await dk.applyPull(store, GATE_A.phoneNumber, pull07, 255);
    assert.deepEqual(pullRes.conflicts, []);
    dks.setResidentFiles(pull07);

    // Send masked 0, then switch off -> restores 07.
    assert.equal(
      (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
      202,
    );
    assert.equal((await endedJob(call, cookie, G)).state, 'done');
    assert.equal((await put({ enabled: false, tracker1: false, tracker2: false })).status, 200);
    assert.equal((await relayTimes())[0], '7');
    assert.equal((await dk.cacheFileData(store, GATE_A.phoneNumber, 'names.bin'))?.[0x04], 7);
    assert.equal((await dk.prepareSend(store, GATE_A.phoneNumber)).files['names.bin']?.[0x04], 7);
  }),
);
