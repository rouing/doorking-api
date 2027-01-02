// Run with: node --test test/cloud-codec.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { compactTrace, expandTrace, type CompactTraceFile } from './helpers/step-trace-format.ts';
import { applyResidentEdit } from '../src/residents-edit.ts';
import { computeNonBinaryPending } from '../src/cloud-operations.ts';
import { appendTrackerPreviewRow } from '../web/jobs/helpers.ts';
import {
  BOARD_MANAGED_CHECK_PULL_KEYS,
  BOARD_MANAGED_ONLY_KEYS,
  CLOUD_SETTING_CODECS,
  PORTAL_NOT_COMPARED_FIELDS,
  PORTAL_POST_APPLY_EXCLUDED_FIELDS,
  applyStepToPortal,
  applyStepsToPortal,
  cannotHoldSetting,
  cannotWriteSetting,
  carryNotes,
  checkPortalConflicts,
  cloudPortalSendBlockers,
  cloudSendBlockers,
  compareSettingWithPortal,
  decodePortalSettings,
  diffDirectoryEntry,
  expectedPortalAfter,
  formatUnassignedCardBlockerMessage,
  inspectSettingWithPortal,
  mergeCardNotes,
  nextBeforeChainTracker,
  ownersNeedingCardNotes,
  ownersWithKnownCardNotes,
  planChangesTracker,
  planCloudSteps,
  projectPortalState,
  resolveTrackerTarget,
  validatePlannedSteps,
  verifyCloudSend,
  verifyPostApplyIntent,
  type OwnerCardNotes,
} from '../src/cloud-codec.ts';
import {
  MAX_PORTAL_SECURITY_LEVEL_LENGTH,
  PORTAL_LABELS,
  canonicalTrackerIntent,
  dayMaskToPortalDays,
  decodePortalAreaCodeLabel,
  decodePortalMemoryLabel,
  diffMultiset,
  formatPortalPhone,
  formatPortalTime12h,
  hasUnverifiedApbLabels,
  hasValidBlankSecurityLevel,
  isAccessTupleRepresentable,
  isRealSecurityLevelValue,
  normalizeCardNumber,
  normalizeDirectoryCode,
  normalizeElevatorRef,
  normalizePhoneDigits,
  normalizeSecurityLevel,
  parsePortalTime12h,
  portalDaysToDayMask,
  projectBoardToCloudState,
  projectPortalRow,
  sameMultiset,
  sameTrackerIntent,
  trackerIntentFromPrefs,
  type CloudState,
  type PortalVocabulary,
  type TrackerIntent,
} from '../src/cloud-state.ts';
import { portalProjectionSchema } from '../src/cloud-sidecar-client.ts';
import type {
  AppliedStepRecord,
  CarriedNotes,
  CloudStep,
  PlannedOwnerBefore,
  PortalContent,
  RelaysExpectedBefore,
} from '../src/cloud-wire.ts';
import { MASS_ENABLE, namesLayout } from '../src/board-files.ts';
import { GATE_SETTING_FIELDS } from '../src/gate-settings.ts';
import { series30Adapter, series4eAdapter } from '../src/families/index.ts';
import type { AreaCodeMode, BoardFiles, SendBlocker } from '../src/types.ts';
import {
  SYNTH_CAPTURED_APB_LABELS,
  SYNTH_CAPTURED_BLANK_SECURITY_LEVEL,
  SYNTH_CAPTURED_MEMORY_LABELS,
  applyBoardSettings,
  buffersToFiles,
  cloneBuffers,
  decodeBoard,
  makeEmptyBuffers,
  makeLivePortal,
  makeOrdinaryGateFixture,
  makePortalResident,
  makePortalVendor,
  writeDisplayLines,
  writeRawCard,
  writeRawSettingBytes,
  writeResidentEntry,
  writeUnassignedCard,
} from './helpers/cloud-fixtures.ts';

const CAPTURED_VOCAB: PortalVocabulary = {
  areaCodes: PORTAL_LABELS.areaCodes,
  memory: SYNTH_CAPTURED_MEMORY_LABELS,
  apbMode: SYNTH_CAPTURED_APB_LABELS.apbMode,
  apbCounterEvery: SYNTH_CAPTURED_APB_LABELS.apbCounterEvery,
  blankSecurityLevel: SYNTH_CAPTURED_BLANK_SECURITY_LEVEL,
};

const decodeS30 = (files: BoardFiles, mode: AreaCodeMode | null) =>
  series30Adapter.directory.decodeWorking(files, mode);

const hasCode = (blockers: readonly SendBlocker[], expected: string): boolean =>
  blockers.some((b) => b.code === expected);

const CODEC_BY_KEY = new Map(CLOUD_SETTING_CODECS.map((c) => [c.key, c]));

/** Strict test executor mirroring the sidecar's `expectedBefore` checks before delegating to `applyStepToPortal`. */
function assertAndApplySteps(initial: PortalContent, steps: readonly CloudStep[]): PortalContent {
  let current = structuredClone(initial);
  for (const step of steps) {
    if (step.kind === 'update_relays') {
      const actual: RelaysExpectedBefore = {
        ...current.relaysConfig,
        relays: current.relaysConfig.relays.map(({ index, header, description, time }) => ({
          index,
          header,
          description,
          time,
        })),
      };
      assert.deepEqual(actual, step.expectedBefore, step.stepId);
    } else if (step.kind === 'update_system_info') {
      assert.deepEqual(current.systemInfo, step.expectedBefore, step.stepId);
    } else if (step.kind === 'update_holidays') {
      assert.deepEqual(current.holidays, step.expectedBefore, step.stepId);
    } else if (step.kind === 'update_security_level') {
      const key = `${step.config.level}:${step.config.timeZone}`;
      const actual = structuredClone(current.securityLevels[key]);
      assert.ok(actual, `${step.stepId}: missing ${key}`);
      const expected = structuredClone(step.expectedBefore);
      if (expected.timeZoneLabel === undefined) delete actual.timeZoneLabel;
      if (expected.isHolidayMode === undefined) delete actual.isHolidayMode;
      assert.deepEqual(actual, expected, step.stepId);
    } else if (step.kind === 'update_hold_open') {
      assert.deepEqual(current.holdOpen, step.expectedBefore, step.stepId);
    } else if (step.kind === 'update_facility_codes') {
      assert.deepEqual(current.facilityCodes, step.expectedBefore, step.stepId);
    } else if (step.kind === 'update_elevator_references') {
      assert.deepEqual(current.elevatorReferences, step.expectedBefore, step.stepId);
    } else if (step.kind === 'update_relay_elevator') {
      assert.deepEqual(current.relayElevator, step.expectedBefore, step.stepId);
    } else if (step.kind === 'update_system_message') {
      assert.deepEqual(current.systemMessage, step.expectedBefore, step.stepId);
    } else if (step.kind === 'update_anti_pass_back') {
      assert.deepEqual(current.antiPassBack, step.expectedBefore, step.stepId);
    }
    current = applyStepToPortal(current, step);
  }
  return current;
}

function baseBoardAndPortal() {
  const bufs = makeEmptyBuffers(255);
  writeResidentEntry(bufs, 0, { code: '001', name: 'ALICE', phone: '5550100' });
  const base = projectBoardToCloudState(bufs, decodeBoard(bufs));
  const portal = makeLivePortal({
    overrides: {
      residents: [makePortalResident({ directoryCode: '001', phone: '555-0100', entryCode: '' })],
    },
  });
  return { bufs, base, portal };
}

// --- 1. Completeness & codec boundaries ---

test('completeness: every gate-settings.ts key is in CLOUD_SETTING_CODECS or BOARD_MANAGED_ONLY_KEYS', () => {
  const codecKeys = CLOUD_SETTING_CODECS.map((c) => c.key);
  const codecSet = new Set(codecKeys);
  assert.equal(codecKeys.length, codecSet.size);
  for (const key of BOARD_MANAGED_ONLY_KEYS) {
    assert.equal(codecSet.has(key), false, `${key} in both tables`);
  }
  for (const field of GATE_SETTING_FIELDS) {
    assert.equal(
      codecSet.has(field.key) || BOARD_MANAGED_ONLY_KEYS.has(field.key),
      true,
      field.key,
    );
  }
});

test('every portal field is compared or listed', () => {
  const portal = makeLivePortal({
    overrides: {
      residents: [makePortalResident()],
      vendors: [makePortalVendor()],
    },
  });
  const topKeys = Object.keys(portal);
  const comparedTop = new Set([
    'residents',
    'vendors',
    'systemInfo',
    'holdOpen',
    'securityLevels',
    'antiPassBack',
    'relaysConfig',
    'deviceAssociations',
    'facilityCodes',
    'holidays',
    'systemMessage',
    'relayElevator',
    'elevatorReferences',
  ]);
  for (const key of topKeys) {
    assert.equal(
      comparedTop.has(key) || Object.hasOwn(PORTAL_NOT_COMPARED_FIELDS, key),
      true,
      `unaccounted PortalContent field: ${key}`,
    );
  }
  const sysCompared = new Set([
    'talkTime',
    'dialFirst',
    'digitsInDirCode',
    'areaCodes',
    'trackerEnabled',
    'relays',
  ]);
  for (const key of Object.keys(portal.systemInfo)) {
    assert.equal(
      sysCompared.has(key) || Object.hasOwn(PORTAL_NOT_COMPARED_FIELDS, `systemInfo.${key}`),
      true,
      `unaccounted systemInfo field: ${key}`,
    );
  }
  const resCompared = new Set([
    'name',
    'hide',
    'areaCode',
    'phone',
    'directoryCode',
    'entryCode',
    'securityLevel',
    'floor',
    'elevatorRefno',
    'cards',
  ]);
  for (const key of Object.keys(portal.residents[0] ?? {})) {
    assert.equal(
      resCompared.has(key) || Object.hasOwn(PORTAL_NOT_COMPARED_FIELDS, `resident.${key}`),
      true,
      `unaccounted resident field: ${key}`,
    );
  }
  for (const key of Object.keys(portal.vendors[0] ?? {})) {
    assert.equal(
      resCompared.has(key) || Object.hasOwn(PORTAL_NOT_COMPARED_FIELDS, `vendor.${key}`),
      true,
      `unaccounted vendor field: ${key}`,
    );
  }
  const relaysCompared = new Set(['relays', 'tracker1Enabled', 'tracker2Enabled']);
  for (const key of Object.keys(portal.relaysConfig)) {
    assert.equal(
      relaysCompared.has(key) || Object.hasOwn(PORTAL_NOT_COMPARED_FIELDS, `relaysConfig.${key}`),
      true,
      `unaccounted relaysConfig field: ${key}`,
    );
  }
  for (const key of Object.keys(portal.relaysConfig.relays[0] ?? {})) {
    assert.equal(
      key === 'index' ||
        key === 'time' ||
        Object.hasOwn(PORTAL_NOT_COMPARED_FIELDS, `relay.${key}`),
      true,
      `unaccounted relay row field: ${key}`,
    );
  }
  // Nested sub-object completeness (N R-5).
  const checkExactKeys = (obj: object, allowed: readonly string[], label: string) => {
    const allowedSet = new Set(allowed);
    for (const key of Object.keys(obj)) {
      assert.equal(allowedSet.has(key), true, `unaccounted ${label} field: ${key}`);
    }
  };
  checkExactKeys(
    portal.systemInfo.relays[0] ?? {},
    [
      'relayIndex',
      'momentary',
      'hold',
      'release',
      'hold1Hr',
      'postal',
      'rotary',
      'entryCodeFrom',
      'entryCodeTo',
    ],
    'systemInfo.relays[0]',
  );
  checkExactKeys(
    portal.holdOpen[0] ?? {},
    ['slot', 'beginTime', 'endTime', 'days', 'relays'],
    'holdOpen[0]',
  );
  const secSample = portal.securityLevels['02:1'] ?? Object.values(portal.securityLevels)[0];
  assert.ok(secSample);
  checkExactKeys(
    secSample,
    [
      'level',
      'timeZone',
      'timeZoneLabel',
      'isHolidayMode',
      'description',
      'beginTime',
      'endTime',
      'days',
      'relays',
      'floors',
    ],
    'securityLevels[k]',
  );
  checkExactKeys(secSample.floors[1] ?? {}, ['label', 'enabled'], 'securityLevels[k].floors[1]');
  checkExactKeys(
    portal.antiPassBack,
    [
      'mode',
      'modeOptions',
      'recordFacilityCounterEvery',
      'recordFacilityCounterEveryOptions',
      'relaysIn',
      'relaysOut',
      'resyncAllDevices',
      'enableResyncList',
      'resyncList',
      'resetFacilityCounter',
      'facilityCounter',
      'enableScheduledResyncAll',
      'scheduledResyncDays',
      'scheduledResyncTime',
    ],
    'antiPassBack',
  );
  checkExactKeys(portal.facilityCodes, ['enabled', 'codes'], 'facilityCodes');
  checkExactKeys(portal.facilityCodes.codes[0] ?? {}, ['index', 'value'], 'facilityCodes.codes[0]');
  checkExactKeys(portal.holidays, ['holidaysForSecurityLevels', 'holidays'], 'holidays');
  checkExactKeys(
    portal.holidays.holidays[0] ?? {},
    ['seq', 'name', 'month', 'day'],
    'holidays.holidays[0]',
  );
  checkExactKeys(
    portal.systemMessage,
    [
      'mode',
      'singleLineMessage',
      'singleLineInstructions',
      'eightLineMessages',
      'eightLineInstructions',
    ],
    'systemMessage',
  );
  checkExactKeys(portal.relayElevator, ['matrix'], 'relayElevator');
  checkExactKeys(
    portal.elevatorReferences[0] ?? {},
    ['index', 'text', 'elevators'],
    'elevatorReferences[0]',
  );
  checkExactKeys(
    portal.deviceAssociations[0] ?? {},
    ['index', 'device', 'from', 'to'],
    'deviceAssociations[0]',
  );
  checkExactKeys(portal.residentSettings, ['residentHeader', 'vendorHeader'], 'residentSettings');
  assert.deepEqual(BOARD_MANAGED_CHECK_PULL_KEYS, [
    'masterCode',
    'dialType',
    'multipleSystems',
    'systemMemory',
    'memoryChips',
  ]);
  // Every not-compared entry carries a non-empty reason.
  for (const [field, reason] of Object.entries(PORTAL_NOT_COMPARED_FIELDS)) {
    assert.ok(reason.length > 0, `empty reason for ${field}`);
  }
});

test('codec boundaries: every setting group round-trips at limits', () => {
  const samples: Record<string, string[]> = {
    talkTime: ['', '0:00', '4:14'],
    outsideLineDigit: ['', '0', '9'],
    relay0Time: ['0', '99', '255'],
    relay1Time: ['0', '99', '255'],
    relay2Time: ['0', '99', '255'],
    relay0ToneMomentary: ['', '1', '9'],
    relay1ToneHold: ['', '1', '9'],
    relay2ToneRelease: ['', '1', '9'],
    relay0ToneHold1Hr: ['', '1', '9'],
    relayPostalSwitch: ['00000000', '11100000', '00011111'],
    relayRotaryDial9: ['00000000', '10100000', '00000001'],
    relay0EntryCodeRangeFrom: ['', '0000', '9999'],
    relay2EntryCodeRangeTo: ['', '0000', '9999'],
    systemMessage: ['', 'A'.repeat(27)],
    systemInstruction: ['', 'C'.repeat(52)],
    holiday1: ['', '1/1', '12/31'],
    holiday32: ['', '2/29', '7/4'],
    holidaysForSecurity: ['Yes', 'No'],
    facilityEnabled: ['Yes', 'No'],
    facilityCode1: ['', '0', '255'],
    facilityCode10: ['', '1', '255'],
    holdOpen1Begin: ['', '00:00', '12:00', '13:05', '23:59'],
    holdOpenHolEnd: ['', '00:00', '23:59'],
    holdOpen1Days: ['', '0000000', '1010101', '1111111'],
    holdOpenRelay0: ['00000000', '10000001', '11111111'],
    holdOpenRelay18: ['00000000', '01010101', '11111111'],
    elevator1Elevators: ['00000000', '10000001', '11111111'],
    elevator8Time: ['', '1', '254'],
    relay0Elevators: ['00000000', '11111111'],
    relay18Elevators: ['00000000', '10000001'],
    sec2tz1Begin: ['', '00:00', '23:59'],
    sec30tz4End: ['', '00:00', '23:59'],
    sec2tz1Days: ['', '0000000', '0101010', '1111111'],
    sec2tz1Relays: ['0'.repeat(19), `1${'0'.repeat(17)}1`],
    sec2tz1Floors: ['', '1,64'],
    apbMode: ['Off', 'Passive', 'Active', 'Trap'],
    apbCounterEvery: ['Off', '15 Mins', '30 Mins', 'Hour'],
    apbRelaysIn: ['', '0,18'],
    apbRelaysOut: ['', '1,2,10'],
    apbCounterReset: ['', '0', '65534'],
    apbResyncAll: ['Yes', 'No'],
    apbResyncList: ['', '1,2,3,4,5', ',123,,456,'],
    apbScheduleEnabled: ['Yes', 'No'],
    apbScheduleDays: ['0000000', '1010101', '1111111'],
    apbScheduleTime: ['', '00:00', '23:59'],
  };
  for (const [key, values] of Object.entries(samples)) {
    const codec = CODEC_BY_KEY.get(key);
    assert.ok(codec, `missing codec ${key}`);
    for (const value of values) {
      assert.equal(codec.decodeBoard(codec.encodeBoard(value)), value, `${key}="${value}"`);
    }
  }
  const msgCodec = CODEC_BY_KEY.get('systemMessage');
  assert.ok(msgCodec);
  assert.equal(msgCodec.decodeBoard(Buffer.from('B'.repeat(48), 'latin1')), 'B'.repeat(48));
  assert.equal(msgCodec.decodeBoard(msgCodec.encodeBoard('B'.repeat(48))), 'B'.repeat(48));
  assert.throws(() => msgCodec.encodeBoard('B'.repeat(49)));
});

test('portal time and scalar normalizers handle edge values', () => {
  for (const [t24, t12] of [
    ['', '00:00 AM'],
    ['00:00', '12:00 AM'],
    ['01:05', '01:05 AM'],
    ['12:00', '12:00 PM'],
    ['13:05', '01:05 PM'],
    ['23:59', '11:59 PM'],
  ] as const) {
    assert.equal(formatPortalTime12h(t24), t12);
    assert.equal(parsePortalTime12h(t12), t24);
  }
  assert.equal(parsePortalTime12h('1:05 AM'), '01:05');
  assert.equal(parsePortalTime12h('1:05 PM'), '13:05');
  assert.equal(parsePortalTime12h('8:00 AM'), '08:00');
  assert.equal(parsePortalTime12h('5:00 PM'), '17:00');
  assert.equal(parsePortalTime12h(''), '');
  assert.equal(parsePortalTime12h('00:00 PM'), null);
  assert.equal(parsePortalTime12h('00:01 AM'), null);
  assert.equal(parsePortalTime12h('25:00 PM'), null);
  assert.equal(parsePortalTime12h('bad'), null);
  assert.throws(() => formatPortalTime12h('24:00'));
  assert.equal(formatPortalPhone('5550100'), '555-0100');
  assert.equal(normalizePhoneDigits('(555) 010-0'), '5550100');
  assert.equal(normalizeCardNumber('42'), '00042');
  assert.equal(normalizeDirectoryCode('7', 4), '0007');
  assert.equal(normalizeSecurityLevel('00'), '0');
  assert.equal(normalizeSecurityLevel(''), '');
  assert.equal(normalizeSecurityLevel('01'), '1');
  const unverifiedVocab: PortalVocabulary = {
    ...PORTAL_LABELS,
    memory: { '1000': null, '2000': null, '3000': null },
    apbMode: { Off: null, Passive: null, Active: null, Trap: null },
    apbCounterEvery: { Off: null, '15 Mins': null, '30 Mins': null, Hour: null },
    blankSecurityLevel: null,
  };
  assert.equal(decodePortalMemoryLabel('3000 (Live)', CAPTURED_VOCAB), '3000');
  assert.equal(decodePortalMemoryLabel('3000', PORTAL_LABELS), '3000');
  assert.equal(decodePortalMemoryLabel('9999', PORTAL_LABELS), null);
  assert.equal(decodePortalMemoryLabel('3000', unverifiedVocab), null);
  assert.equal(decodePortalMemoryLabel('', CAPTURED_VOCAB), null);
  assert.equal(normalizeElevatorRef('03'), '3');
  assert.equal(decodePortalAreaCodeLabel('10 Area Codes'), 10);
  assert.equal(decodePortalAreaCodeLabel('Unknown'), null);
  assert.equal(portalDaysToDayMask(dayMaskToPortalDays('1010101')), '1010101');
  assert.equal(sameTrackerIntent(null, null), true);
  assert.equal(
    sameTrackerIntent(null, { enabled: false, tracker1: false, tracker2: false }),
    false,
  );
  assert.equal(hasUnverifiedApbLabels(PORTAL_LABELS), false);
  assert.equal(hasUnverifiedApbLabels(unverifiedVocab), true);
  assert.equal(hasUnverifiedApbLabels(CAPTURED_VOCAB), false);
});

test('decodePortalSettings tracks unknown values separately from absent values', () => {
  const portal = makeLivePortal();
  portal.systemInfo.dialFirst = '9';
  portal.holidays.holidays[0] = { seq: 1, name: 'H1', month: '01', day: '01' };
  const { settings, undecoded } = decodePortalSettings(portal, PORTAL_LABELS);
  assert.equal(settings.outsideLineDigit, '9');
  assert.equal(settings.holiday1, '1/1');
  // Uncaptured APB labels are unknown; displayLine1..8 are absent in Single Line mode.
  assert.equal(undecoded.includes('apbMode'), true);
  assert.equal(undecoded.includes('apbCounterEvery'), true);
  assert.equal(undecoded.includes('displayLine1'), false);

  const captured = decodePortalSettings(portal, CAPTURED_VOCAB);
  assert.equal(captured.settings.apbMode, 'Off');
  assert.equal(captured.settings.apbCounterEvery, 'Off');
  assert.deepEqual(captured.undecoded, []);
});

// --- 2. Item 3 required tests ---

test('vendor decoded from board bytes does not block an unrelated edit', () => {
  const baseBufs = makeEmptyBuffers(255);
  writeResidentEntry(baseBufs, 0, { code: '900', name: 'PLUMBER', vendor: true });
  const workBufs = applyBoardSettings(baseBufs, { talkTime: '2:00' });
  const base = projectBoardToCloudState(baseBufs, decodeBoard(baseBufs));
  const working = projectBoardToCloudState(workBufs, decodeBoard(workBufs));
  assert.equal(working.entries['900']?.tab, 'vendor');
  assert.equal(working.entries['900']?.hidden, false);

  const portal = makeLivePortal({
    overrides: {
      vendors: [makePortalVendor({ directoryCode: '900', name: 'PLUMBER' })],
    },
  });
  const plan = planCloudSteps(base, working, portal, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0]?.kind, 'update_system_info');
});

test('unknown portal content refuses the send, even with overwrite', () => {
  const baseBufs = makeEmptyBuffers(255);
  writeResidentEntry(baseBufs, 0, { code: '001', name: 'ALICE', phone: '5550100' });
  const base = projectBoardToCloudState(baseBufs, decodeBoard(baseBufs));

  const cases: Array<{
    name: string;
    base?: typeof base;
    working?: typeof base;
    portal: PortalContent;
  }> = [
    {
      name: 'invalid floor A in portal',
      portal: makeLivePortal({
        overrides: { residents: [makePortalResident({ directoryCode: '001', floor: 'A' })] },
      }),
    },
    {
      name: 'out-of-range floor 99 in portal',
      portal: makeLivePortal({
        overrides: { residents: [makePortalResident({ directoryCode: '001', floor: '99' })] },
      }),
    },
    {
      name: 'digitsInDirCode 4 vs 3',
      portal: makeLivePortal({
        digitsInDirCode: '4',
        overrides: { residents: [makePortalResident({ directoryCode: '001' })] },
      }),
    },
    {
      name: 'unreadable hold-open time',
      portal: (() => {
        const p = makeLivePortal({
          overrides: { residents: [makePortalResident({ directoryCode: '001' })] },
        });
        if (p.holdOpen[0]) p.holdOpen[0].beginTime = 'INVALID';
        return p;
      })(),
    },
    {
      name: '8 Line mode portal with text',
      portal: makeLivePortal({
        overrides: {
          residents: [makePortalResident({ directoryCode: '001' })],
          systemMessage: {
            mode: '8 Line',
            singleLineMessage: 'WELCOME',
            singleLineInstructions: 'ENTER CODE',
            eightLineMessages: ['OTHER TEXT', '', '', ''],
            eightLineInstructions: ['', '', '', ''],
          },
        },
      }),
    },
    {
      name: 'APB Active with unknown portal label',
      base: (() => {
        const b = applyBoardSettings(baseBufs, { apbMode: 'Active' });
        return projectBoardToCloudState(b, decodeBoard(b));
      })(),
      working: (() => {
        const b = applyBoardSettings(baseBufs, { apbMode: 'Active' });
        return projectBoardToCloudState(b, decodeBoard(b));
      })(),
      portal: makeLivePortal({
        apbModeLabel: 'MysteryLabel',
        apbModeOptions: ['MysteryLabel'],
        overrides: { residents: [makePortalResident({ directoryCode: '001' })] },
      }),
    },
    {
      name: 'absent sec2tz1 row with edit',
      working: (() => {
        const b = applyBoardSettings(baseBufs, { sec2tz1Begin: '08:00' });
        return projectBoardToCloudState(b, decodeBoard(b));
      })(),
      portal: (() => {
        const p = makeLivePortal({
          overrides: { residents: [makePortalResident({ directoryCode: '001' })] },
        });
        delete p.securityLevels['02:1'];
        return p;
      })(),
    },
    {
      name: 'absent holiday1 row with edit',
      working: (() => {
        const b = applyBoardSettings(baseBufs, { holiday1: '12/25' });
        return projectBoardToCloudState(b, decodeBoard(b));
      })(),
      portal: (() => {
        const p = makeLivePortal({
          overrides: { residents: [makePortalResident({ directoryCode: '001' })] },
        });
        p.holidays.holidays = p.holidays.holidays.filter((h) => h.seq !== 1);
        return p;
      })(),
    },
    {
      name: 'absent facilityCode1 row with edit',
      working: (() => {
        const b = applyBoardSettings(baseBufs, { facilityCode1: '7' });
        return projectBoardToCloudState(b, decodeBoard(b));
      })(),
      portal: (() => {
        const p = makeLivePortal({
          overrides: { residents: [makePortalResident({ directoryCode: '001' })] },
        });
        p.facilityCodes.codes = p.facilityCodes.codes.filter((c) => c.index !== 1);
        return p;
      })(),
    },
  ];

  for (const c of cases) {
    const b = c.base ?? base;
    const w = c.working ?? base;
    const plan = planCloudSteps(b, w, c.portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
    assert.ok(plan.blockers.length > 0, `${c.name}: expected blockers`);
    assert.equal(plan.steps.length, 0, `${c.name}: expected zero steps`);
    const conflict = checkPortalConflicts({
      base: b,
      working: w,
      portal: c.portal,
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    if (c.name.startsWith('absent ')) {
      // V-7: edited absent controls are reported by cloudPortalSendBlockers ("Undo this change"), not repair_in_portal.
      const editBlockers = cloudPortalSendBlockers(b, w, c.portal, CAPTURED_VOCAB);
      assert.ok(
        editBlockers.some((bl) => /Undo this change/.test(bl.message) && bl.change !== undefined),
        `${c.name}: expected edit blocker with change`,
      );
      assert.equal(conflict, null, `${c.name}: must not double-report as unknown portal field`);
    } else {
      assert.equal(conflict?.recovery, 'repair_in_portal', `${c.name}: expected repair_in_portal`);
    }
    const post = verifyPostApplyIntent(w, c.portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
    assert.equal(post.ok, false, `${c.name}: post-apply must reject unknown content`);
  }

  // Confirm an explicit vocabulary with uncaptured APB labels still refuses sends.
  const unverifiedApbVocab: PortalVocabulary = {
    ...PORTAL_LABELS,
    apbMode: { Off: null, Passive: null, Active: null, Trap: null },
    apbCounterEvery: { Off: null, '15 Mins': null, '30 Mins': null, Hour: null },
  };
  const unverifiedPlan = planCloudSteps(base, base, makeLivePortal(), {
    blankLevel: '1',
    vocab: unverifiedApbVocab,
  });
  assert.equal(hasCode(unverifiedPlan.blockers, 'CLOUD_APB_LABELS_UNVERIFIED'), true);
  // Default PORTAL_LABELS holds the captured APB labels and keeps blankSecurityLevel unset.
  assert.deepEqual(PORTAL_LABELS.apbMode, {
    Off: 'Off',
    Passive: 'Passive',
    Active: 'Active',
    Trap: 'Trap',
  });
  assert.deepEqual(PORTAL_LABELS.apbCounterEvery, {
    Off: 'Off',
    '15 Mins': '15 Mins',
    '30 Mins': '30 Mins',
    Hour: 'Hour',
  });
  assert.equal(PORTAL_LABELS.blankSecurityLevel, null);
});

test('out-of-range board floor and invalid portal floor refuse the send', () => {
  for (const badFloor of [0, 200]) {
    const bFloor = makeEmptyBuffers(255);
    writeResidentEntry(bFloor, 0, {
      code: '001',
      name: 'ALICE',
      phone: '5550100',
      floor: badFloor,
    });
    const base = projectBoardToCloudState(bFloor, decodeBoard(bFloor));
    const portal = makeLivePortal({
      overrides: { residents: [makePortalResident({ directoryCode: '001', phone: '555-0100' })] },
    });
    const plan = planCloudSteps(base, base, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
    assert.equal(
      hasCode(plan.blockers, 'CLOUD_FLOOR_UNSUPPORTED'),
      true,
      `board floor ${badFloor} must block`,
    );
    assert.equal(plan.steps.length, 0);
  }

  for (const badPortalFloor of ['A', '99']) {
    const bClean = makeEmptyBuffers(255);
    writeResidentEntry(bClean, 0, { code: '001', name: 'ALICE', phone: '5550100' });
    const clean = projectBoardToCloudState(bClean, decodeBoard(bClean));
    const portalFloor = makeLivePortal({
      overrides: {
        residents: [
          makePortalResident({ directoryCode: '001', phone: '555-0100', floor: badPortalFloor }),
        ],
      },
    });
    const portalPlan = planCloudSteps(clean, clean, portalFloor, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.equal(
      hasCode(portalPlan.blockers, 'CLOUD_PORTAL_UNKNOWN'),
      true,
      `portal floor ${badPortalFloor} must block`,
    );
  }
});

test('resident and vendor floors plan, replay, normalize, and verify on both surfaces', () => {
  // Add resident and vendor with floor.
  const baseBufs = makeEmptyBuffers(255);
  writeResidentEntry(baseBufs, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550100',
    floor: 5,
  });
  writeResidentEntry(baseBufs, 1, {
    code: '002',
    name: 'BOB',
    phone: '5550200',
  });
  const base = projectBoardToCloudState(baseBufs, decodeBoard(baseBufs));
  const portalBase = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'ALICE',
          phone: '555-0100',
          floor: ' 05 ',
        }),
        makePortalResident({ directoryCode: '002', name: 'BOB', phone: '555-0200' }),
      ],
    },
  });

  // Portal text " 05 " equals board 5; existing floor does not block unrelated send.
  const workUnrelatedBufs = cloneBuffers(baseBufs);
  writeResidentEntry(workUnrelatedBufs, 1, { code: '002', name: 'BOBBY', phone: '5550200' });
  const unrelatedPlan = planCloudSteps(
    base,
    projectBoardToCloudState(workUnrelatedBufs, decodeBoard(workUnrelatedBufs)),
    portalBase,
    { blankLevel: '1', vocab: CAPTURED_VOCAB },
  );
  assert.deepEqual(unrelatedPlan.blockers, []);
  assert.equal(unrelatedPlan.portalMatchesBase, true);

  // Add resident and vendor with floor; update sets, changes, clears floor.
  const workBufs = makeEmptyBuffers(255);
  writeResidentEntry(workBufs, 0, { code: '001', name: 'ALICE', phone: '5550100' }); // cleared
  writeResidentEntry(workBufs, 1, { code: '002', name: 'BOB', phone: '5550200', floor: 12 }); // set
  writeResidentEntry(workBufs, 2, { code: '003', name: 'CAROL', phone: '5550300', floor: 7 }); // add
  writeResidentEntry(workBufs, 3, { code: '900', name: 'ACME', vendor: true, floor: 3 }); // add vendor
  const work = projectBoardToCloudState(workBufs, decodeBoard(workBufs));
  const plan = planCloudSteps(base, work, portalBase, { blankLevel: '1', vocab: CAPTURED_VOCAB });
  assert.deepEqual(plan.blockers, []);
  const byStep = new Map(
    plan.steps.map((s) => {
      if (s.kind === 'add_resident' || s.kind === 'add_vendor') {
        return [`${s.kind}:${s.data.directoryCode}`, s.data.floor];
      }
      if (s.kind === 'update_resident' || s.kind === 'update_vendor') {
        return [`${s.kind}:${s.directoryCode}`, s.data.floor];
      }
      return [s.kind, undefined];
    }),
  );
  assert.equal(byStep.get('update_resident:001'), '');
  assert.equal(byStep.get('update_resident:002'), '12');
  assert.equal(byStep.get('add_resident:003'), '7');
  assert.equal(byStep.get('add_vendor:900'), '3');

  // Replay preserves floor when update omits data.floor and updates it when present.
  const replayed = applyStepsToPortal(portalBase, plan.steps);
  assert.equal(replayed.residents.find((r) => r.directoryCode === '001')?.floor, '');
  assert.equal(replayed.residents.find((r) => r.directoryCode === '002')?.floor, '12');
  assert.equal(replayed.residents.find((r) => r.directoryCode === '003')?.floor, '7');
  assert.equal(replayed.vendors.find((v) => v.directoryCode === '900')?.floor, '3');
  // Real name-only update plan omits floor when normalized board and portal floors match.
  const nameOnlyBufs = cloneBuffers(baseBufs);
  writeResidentEntry(nameOnlyBufs, 0, {
    code: '001',
    name: 'ALICE RENAMED',
    phone: '5550100',
    floor: 5,
  });
  const nameOnlyPlan = planCloudSteps(
    base,
    projectBoardToCloudState(nameOnlyBufs, decodeBoard(nameOnlyBufs)),
    portalBase,
    { blankLevel: '1', vocab: CAPTURED_VOCAB },
  );
  assert.deepEqual(nameOnlyPlan.blockers, []);
  const nameOnlyStep = nameOnlyPlan.steps.find(
    (s) => s.kind === 'update_resident' && s.directoryCode === '001',
  );
  assert.ok(nameOnlyStep && nameOnlyStep.kind === 'update_resident');
  assert.equal(Object.hasOwn(nameOnlyStep.data, 'floor'), false);
  const keepFloorReplay = applyStepsToPortal(portalBase, nameOnlyPlan.steps);
  assert.equal(keepFloorReplay.residents.find((r) => r.directoryCode === '001')?.floor, ' 05 ');

  // Website changed only floor -> post-apply conflict names field 'floor'.
  const portalFloorDrift = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({ directoryCode: '001', name: 'ALICE', phone: '555-0100', floor: '9' }),
        makePortalResident({ directoryCode: '002', name: 'BOB', phone: '555-0200', floor: '12' }),
        makePortalResident({ directoryCode: '003', name: 'CAROL', phone: '555-0300', floor: '7' }),
      ],
      vendors: [makePortalVendor({ directoryCode: '900', name: 'ACME', floor: '3' })],
    },
  });
  const postApply = verifyPostApplyIntent(work, portalFloorDrift, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(postApply.ok, false);
  assert.deepEqual(
    postApply.conflicts.map((c) => ({ code: c.directoryCode, fields: c.fields })),
    [{ code: '001', fields: ['floor'] }],
  );

  // Post-send board verification fails if only the floor differs.
  const pulledDriftBufs = cloneBuffers(workBufs);
  writeResidentEntry(pulledDriftBufs, 1, {
    code: '002',
    name: 'BOB',
    phone: '5550200',
    floor: 13,
  });
  const postSend = verifyCloudSend({
    pulledFiles: buffersToFiles(pulledDriftBufs),
    frozenWorkingFiles: buffersToFiles(workBufs),
    frozenWorkingMode: 255,
    decodeWorking: decodeS30,
    modeEvidence: () => 255,
    checkRoundTrip: () => ({ ok: true, problems: [] }),
  });
  assert.equal(postSend.ok, false);
  assert.deepEqual(
    postSend.conflicts.map((c) => ({ code: c.directoryCode, fields: c.fields })),
    [{ code: '002', fields: ['floor'] }],
  );
});

test('every written value passes cannotWrite', () => {
  const b = makeEmptyBuffers(255);
  const badBufs = applyBoardSettings(
    b,
    { elevator1Time: '0', relay0Time: '120' },
    { restore: true },
  );
  writeRawSettingBytes(badBufs, 0x58, [0x0a]); // relay0ToneMomentary = ? (0xa)
  const bad = projectBoardToCloudState(badBufs, decodeBoard(badBufs));
  const portal = makeLivePortal();

  // Base == working overwrite scenario must refuse forbidden values.
  const plan = planCloudSteps(bad, bad, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
  assert.ok(plan.blockers.length >= 3, JSON.stringify(plan.blockers));
  assert.equal(plan.steps.length, 0);

  assert.ok(cannotWriteSetting('elevator1Time', '0', portal, bad.settings, CAPTURED_VOCAB));
  assert.ok(cannotWriteSetting('relay0Time', '120', portal, bad.settings, CAPTURED_VOCAB));
  assert.ok(
    cannotWriteSetting('relay0ToneMomentary', '? (0xa)', portal, bad.settings, CAPTURED_VOCAB),
  );
  assert.equal(
    cannotWriteSetting('systemMessage', 'A'.repeat(48), portal, bad.settings, CAPTURED_VOCAB),
    null,
  );
  assert.ok(
    cannotWriteSetting('systemMessage', 'A'.repeat(49), portal, bad.settings, CAPTURED_VOCAB),
  );
  assert.ok(
    cannotWriteSetting(
      'apbScheduleDays',
      '? (01020304050607)',
      portal,
      bad.settings,
      CAPTURED_VOCAB,
    ),
  );
  assert.equal(cannotWriteSetting('relay0Time', '12', portal, {}, CAPTURED_VOCAB), null);

  // Absent sparse relay control fails cannotWrite and compareSettingWithPortal.
  const sparsePortal = makeLivePortal();
  delete sparsePortal.securityLevels['02:1']?.relays[15];
  const secRelayCodec = CODEC_BY_KEY.get('sec2tz1Relays');
  assert.ok(secRelayCodec);
  const mask15 = '0000000000000001000';
  assert.ok(cannotWriteSetting('sec2tz1Relays', mask15, sparsePortal, {}, CAPTURED_VOCAB));
  assert.equal(
    compareSettingWithPortal(secRelayCodec, mask15, sparsePortal, CAPTURED_VOCAB),
    'unknown',
  );
  assert.equal(
    compareSettingWithPortal(secRelayCodec, '0'.repeat(19), sparsePortal, CAPTURED_VOCAB),
    'same',
  );

  // Direct full-form step validation rejects invalid emitted values across every setting step kind.
  const clean = projectBoardToCloudState(b, decodeBoard(b));
  const badFacility = structuredClone(portal.facilityCodes);
  if (badFacility.codes[4]) badFacility.codes[4].value = '999';
  const badHoliday = structuredClone(portal.holidays);
  if (badHoliday.holidays[1]) {
    badHoliday.holidays[1].month = '99';
    badHoliday.holidays[1].day = '01';
  }
  const badHold = structuredClone(portal.holdOpen[0]);
  assert.ok(badHold);
  badHold.beginTime = '08:00 AM';
  const badSec = structuredClone(portal.securityLevels['02:1']);
  assert.ok(badSec);
  badSec.beginTime = '08:00 AM';
  const badElev = structuredClone(portal.elevatorReferences);
  if (badElev[0]) badElev[0].text = '0:00';
  const badApb = structuredClone(portal.antiPassBack);
  badApb.mode = 'NotAnOption';
  const { modeOptions: _mo, recordFacilityCounterEveryOptions: _ro, ...badApbCfg } = badApb;
  const badApbEx = structuredClone(portal.antiPassBack);
  badApbEx.resyncAllDevices = true;
  badApbEx.enableResyncList = true;
  badApbEx.resyncList = ['1', '', '', '', ''];
  const { modeOptions: _mo2, recordFacilityCounterEveryOptions: _ro2, ...badApbExCfg } = badApbEx;
  const sparseRelayElevPortal = makeLivePortal();
  delete sparseRelayElevPortal.relayElevator.matrix[3];
  const badRelayElev = structuredClone(sparseRelayElevPortal.relayElevator);
  badRelayElev.matrix[3] = { 1: true };

  const invalidStepCases: Array<[string, CloudStep, PortalContent]> = [
    [
      'update_facility_codes',
      {
        stepId: 's_fac',
        kind: 'update_facility_codes',
        config: badFacility,
        expectedBefore: portal.facilityCodes,
      },
      portal,
    ],
    [
      'update_holidays',
      {
        stepId: 's_hol',
        kind: 'update_holidays',
        config: badHoliday,
        expectedBefore: portal.holidays,
      },
      portal,
    ],
    [
      'update_hold_open',
      { stepId: 's_ho', kind: 'update_hold_open', slot: badHold, expectedBefore: portal.holdOpen },
      portal,
    ],
    [
      'update_security_level',
      {
        stepId: 's_sec',
        kind: 'update_security_level',
        config: badSec,
        expectedBefore: portal.securityLevels['02:1'] ?? badSec,
      },
      portal,
    ],
    [
      'update_system_info talkTime',
      {
        stepId: 's_si1',
        kind: 'update_system_info',
        data: { talkTime: '9:99' },
        expectedBefore: portal.systemInfo,
      },
      portal,
    ],
    [
      'update_system_info areaCodes',
      {
        stepId: 's_si2',
        kind: 'update_system_info',
        data: { areaCodes: 'No Such Mode' },
        expectedBefore: portal.systemInfo,
      },
      portal,
    ],
    [
      'update_system_info tone',
      {
        stepId: 's_si3',
        kind: 'update_system_info',
        data: { relays: [{ relayIndex: 0, momentary: 'X' }] },
        expectedBefore: portal.systemInfo,
      },
      portal,
    ],
    [
      'update_relays',
      {
        stepId: 's_rel',
        kind: 'update_relays',
        relays: [{ index: 0, time: '120' }],
        expectedBefore: portal.relaysConfig,
      },
      portal,
    ],
    [
      'update_relays unreadable',
      {
        stepId: 's_rel2',
        kind: 'update_relays',
        relays: [{ index: 0, time: 'abc' }],
        expectedBefore: portal.relaysConfig,
      },
      portal,
    ],
    [
      'update_elevator_references',
      {
        stepId: 's_elev',
        kind: 'update_elevator_references',
        references: badElev,
        expectedBefore: portal.elevatorReferences,
      },
      portal,
    ],
    [
      'update_relay_elevator',
      {
        stepId: 's_re',
        kind: 'update_relay_elevator',
        config: badRelayElev,
        expectedBefore: sparseRelayElevPortal.relayElevator,
      },
      sparseRelayElevPortal,
    ],
    [
      'update_system_message len',
      {
        stepId: 's_msg',
        kind: 'update_system_message',
        config: { mode: 'Single Line', singleLineMessage: 'A'.repeat(49) },
        expectedBefore: portal.systemMessage,
      },
      portal,
    ],
    [
      'update_system_message 8 Line',
      {
        stepId: 's_msg8',
        kind: 'update_system_message',
        config: { mode: '8 Line', eightLineMessages: ['A', '', '', ''] },
        expectedBefore: portal.systemMessage,
      },
      portal,
    ],
    [
      'update_anti_pass_back label',
      {
        stepId: 's_apb',
        kind: 'update_anti_pass_back',
        config: badApbCfg,
        expectedBefore: portal.antiPassBack,
      },
      portal,
    ],
    [
      'update_anti_pass_back exclusive',
      {
        stepId: 's_apb2',
        kind: 'update_anti_pass_back',
        config: badApbExCfg,
        expectedBefore: portal.antiPassBack,
      },
      portal,
    ],
  ];
  for (const [label, step, targetPortal] of invalidStepCases) {
    const errs = validatePlannedSteps([step], targetPortal, clean, CAPTURED_VOCAB);
    assert.ok(errs.length > 0, `${label}: expected validatePlannedSteps to refuse`);
  }
});

test('unset and no days match only on rows without times', () => {
  const bUnset = makeEmptyBuffers(255); // holdOpen1Days = 0xFF ('')
  const bNone = applyBoardSettings(bUnset, { holdOpen1Days: '0000000' });
  const unsetState = projectBoardToCloudState(bUnset, decodeBoard(bUnset));
  const noneState = projectBoardToCloudState(bNone, decodeBoard(bNone));
  const portal = makeLivePortal();

  // Check-pull treats 0xFF and 0x00 identically when begin/end times are both blank.
  const pullVerify = verifyCloudSend({
    pulledFiles: buffersToFiles(bNone),
    frozenWorkingFiles: buffersToFiles(bUnset),
    frozenWorkingMode: 255,
    decodeWorking: decodeS30,
    modeEvidence: () => 255,
    checkRoundTrip: () => ({ ok: true, problems: [] }),
  });
  assert.deepEqual(pullVerify, { ok: true, resolvedMode: 255, conflicts: [] });

  // Edit between unset (0xFF) and no days (0x00) is refused as an edit-level blocker.
  const editBlockers = cloudSendBlockers(unsetState, noneState, portal, CAPTURED_VOCAB);
  assert.equal(hasCode(editBlockers, 'SEND_UNSUPPORTED_DK_CLOUD'), true);

  // Timed row with unset (0xFF) or no days (0x00) is refused by cannotHold.
  const bTimedUnset = applyBoardSettings(bUnset, { holdOpen1Begin: '08:00' });
  assert.ok(cannotHoldSetting('holdOpen1Days', '', decodeBoard(bTimedUnset).settings));
  assert.ok(cannotHoldSetting('holdOpen1Days', '0000000', decodeBoard(bTimedUnset).settings));
  assert.equal(
    cannotHoldSetting('holdOpen1Days', '0111110', decodeBoard(bTimedUnset).settings),
    null,
  );

  const timedState = projectBoardToCloudState(bTimedUnset, decodeBoard(bTimedUnset));
  const timedBlockers = cloudSendBlockers(timedState, timedState, portal, CAPTURED_VOCAB);
  assert.equal(hasCode(timedBlockers, 'SEND_UNSUPPORTED_DK_CLOUD'), true);
});

test('check-pull reports a changed dial type', () => {
  const expectedBufs = makeEmptyBuffers(255);
  writeRawSettingBytes(expectedBufs, 0x0f, [0x0a]); // Tone
  const pulledBufs = cloneBuffers(expectedBufs);
  writeRawSettingBytes(pulledBufs, 0x0f, [0x01]); // Rotary
  // Changing download stamps must NOT fail check-pull.
  writeRawSettingBytes(pulledBufs, 0x15, [0x01, 0x02, 0x03, 0x65]);
  writeRawSettingBytes(pulledBufs, 0x19, [0x04, 0x05, 0x06, 0x65]);

  const result = verifyCloudSend({
    pulledFiles: buffersToFiles(pulledBufs),
    frozenWorkingFiles: buffersToFiles(expectedBufs),
    frozenWorkingMode: 255,
    decodeWorking: decodeS30,
    modeEvidence: () => 255,
    checkRoundTrip: () => ({ ok: true, problems: [] }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'state_mismatch');
  const fields = new Set(result.conflicts.flatMap((c) => c.fields));
  assert.equal(fields.has('dialType'), true);
  assert.equal(fields.has('downloadStamp1'), false);
  assert.equal(fields.has('downloadStamp2'), false);
});

test('access edit on a blank code is refused', () => {
  const b1 = makeEmptyBuffers(255);
  writeResidentEntry(b1, 0, { code: '001', name: '', sec: 1 });
  const b2 = makeEmptyBuffers(255);
  writeResidentEntry(b2, 0, { code: '001', name: '', sec: 5 });
  const base = projectBoardToCloudState(b1, decodeBoard(b1));
  const work = projectBoardToCloudState(b2, decodeBoard(b2));
  const blockers = cloudSendBlockers(base, work, makeLivePortal(), CAPTURED_VOCAB);
  assert.equal(hasCode(blockers, 'CLOUD_BLANK_ACCESS_EDIT'), true);
});

// --- 3. Item 4 required tests (replay & Tracker-last) ---

test('replay rejects an external facility code', () => {
  const { bufs, base, portal } = baseBoardAndPortal();
  const wBufs = applyBoardSettings(bufs, { facilityCode1: '10' });
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const plan = planCloudSteps(base, working, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
  assert.deepEqual(plan.blockers, []);
  const applied: AppliedStepRecord[] = plan.steps.map((s) => ({
    stepId: s.stepId,
    kind: s.kind,
    status: 'applied',
    at: '2026-12-30T00:00:00.000Z',
  }));
  // External portal operator changes facilityCode5 to 123.
  const drifted = structuredClone(portal);
  if (drifted.facilityCodes.codes[0]) drifted.facilityCodes.codes[0].value = '010';
  if (drifted.facilityCodes.codes[4]) drifted.facilityCodes.codes[4].value = '123';
  const conflict = checkPortalConflicts({
    base,
    working,
    portal: drifted,
    pendingReplay: {
      snapshot: portal,
      stepPlan: plan.steps,
      evidence: { evidenceComplete: true, appliedSteps: applied, applyCompleted: false },
    },
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.ok(conflict);
  assert.equal(conflict.recovery, 'overwrite');
  assert.ok(conflict.conflicts.some((c) => c.fields.includes('facilityCode5')));
});

test('replay accepts our own hold-open step and owner add after undo', () => {
  const { bufs, base, portal } = baseBoardAndPortal();
  const wBufs = applyBoardSettings(cloneBuffers(bufs), {
    holdOpen1Begin: '08:00',
    holdOpen1Days: '0111110',
  });
  writeResidentEntry(wBufs, 1, { code: '002', name: 'BOB', phone: '5550200' });
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const plan = planCloudSteps(base, working, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
  assert.deepEqual(plan.blockers, []);

  // All planned steps applied before user undid both edits back to base.
  const appliedPortal = assertAndApplySteps(portal, plan.steps);
  const applied: AppliedStepRecord[] = plan.steps.map((s) => ({
    stepId: s.stepId,
    kind: s.kind,
    status: 'applied',
    at: '2026-12-30T00:00:00.000Z',
  }));
  // User undoes edits: working == base, live portal == appliedPortal.
  const conflict = checkPortalConflicts({
    base,
    working: base,
    portal: appliedPortal,
    pendingReplay: {
      snapshot: portal,
      stepPlan: plan.steps,
      evidence: { evidenceComplete: true, appliedSteps: applied, applyCompleted: false },
    },
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(conflict, null);

  // Missing snapshot allows NO replay states, so the same drift becomes overwrite conflict.
  const withoutSnapshot = checkPortalConflicts({
    base,
    working: base,
    portal: appliedPortal,
    pendingReplay: null,
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(withoutSnapshot?.recovery, 'overwrite');
});

test('external entry code change is not hidden by a card step', () => {
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550100',
    entryCode: '1111',
    cards: [101],
  });
  const wBufs = makeEmptyBuffers(255);
  writeResidentEntry(wBufs, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550100',
    entryCode: '1111',
    cards: [202],
  });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const portal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          phone: '555-0100',
          entryCode: '1111',
          cards: [{ device: '00101', notes: '' }],
        }),
      ],
    },
  });
  const plan = planCloudSteps(base, working, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });

  // External change alters entryCode to 9999 alongside the card change.
  const drifted = structuredClone(portal);
  if (drifted.residents[0]) {
    drifted.residents[0].entryCode = '9999';
    drifted.residents[0].cards = [{ device: '00202', notes: '' }];
  }
  const conflict = checkPortalConflicts({
    base,
    working,
    portal: drifted,
    pendingReplay: {
      snapshot: portal,
      stepPlan: plan.steps,
      evidence: { evidenceComplete: false, appliedSteps: [], applyCompleted: false },
    },
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.ok(conflict);
  assert.equal(conflict.recovery, 'overwrite');
  assert.ok(
    conflict.conflicts.some((c) => c.directoryCode === '001' && c.fields.includes('entryCode')),
  );
});

test('Tracker on and off plan against hidden controls', () => {
  const bBufs = makeEmptyBuffers(255);
  const wBufs = applyBoardSettings(cloneBuffers(bBufs), {
    relay1Time: '12',
    relay2Time: '0',
    talkTime: '2:00',
  });

  // Turning Tracker master + Tracker 2 ON from hidden controls (tracker2Available: false).
  const baseOff = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
    tracker: { enabled: false, tracker1: false, tracker2: false },
  });
  const workOn = projectBoardToCloudState(wBufs, decodeBoard(wBufs), {
    tracker: { enabled: true, tracker1: false, tracker2: true },
  });
  const portalOff = makeLivePortal({ trackerEnabled: false });
  assert.equal(portalOff.relaysConfig.tracker2Available, false);
  assert.equal(portalOff.relaysConfig.relays.length, 3);

  const planOn = planCloudSteps(baseOff, workOn, portalOff, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(planOn.blockers, []);

  // Relay 1 time runs BEFORE sys_tracker and relays_tracker; talkTime runs first.
  const iTalk = planOn.steps.findIndex(
    (s) => s.kind === 'update_system_info' && s.data.talkTime === '2:00',
  );
  const iRelaysTime = planOn.steps.findIndex(
    (s) => s.kind === 'update_relays' && s.options === undefined,
  );
  const iSysTracker = planOn.steps.findIndex(
    (s) => s.kind === 'update_system_info' && s.data.trackerEnabled === true,
  );
  const iRelaysTracker = planOn.steps.findIndex(
    (s) => s.kind === 'update_relays' && s.options !== undefined,
  );
  assert.ok(iTalk < iRelaysTime && iRelaysTime < iSysTracker && iSysTracker < iRelaysTracker);

  // relays_tracker carries empty relays[] and full modelled expectedBefore (no tracker1Enabled).
  const trackerStep = planOn.steps[iRelaysTracker];
  assert.ok(trackerStep && trackerStep.kind === 'update_relays');
  assert.deepEqual(trackerStep.options, { tracker2Enabled: true });
  assert.deepEqual(trackerStep.relays, []);
  assert.equal(trackerStep.expectedBefore.tracker1Available, true);
  assert.equal(trackerStep.expectedBefore.tracker2Available, true);
  assert.equal(trackerStep.expectedBefore.tracker1Enabled, false);
  assert.equal(trackerStep.expectedBefore.tracker2Enabled, false);
  assert.deepEqual(
    trackerStep.expectedBefore.relays.map((r) => r.index),
    [0, 1, 2],
  );

  const afterOn = assertAndApplySteps(portalOff, planOn.steps);
  assert.equal(afterOn.systemInfo.trackerEnabled, true);
  assert.equal(afterOn.relaysConfig.tracker2Enabled, true);
  assert.equal(afterOn.relaysConfig.relays.find((r) => r.index === 1)?.time, '12');
  assert.equal(afterOn.relaysConfig.relays.find((r) => r.index === 2)?.time, '00');
  assert.deepEqual(
    verifyPostApplyIntent(workOn, afterOn, { blankLevel: '1', vocab: CAPTURED_VOCAB }),
    { ok: true, conflicts: [] },
  );

  // Turning Tracker master OFF skips the child checkbox step.
  const baseOn = projectBoardToCloudState(wBufs, decodeBoard(wBufs), {
    tracker: { enabled: true, tracker1: false, tracker2: true },
  });
  const workOff = projectBoardToCloudState(wBufs, decodeBoard(wBufs), {
    tracker: { enabled: false, tracker1: false, tracker2: false },
  });
  const planOff = planCloudSteps(baseOn, workOff, afterOn, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(planOff.blockers, []);
  assert.equal(
    planOff.steps.some((s) => s.kind === 'update_relays' && s.options !== undefined),
    false,
  );
  const afterOff = assertAndApplySteps(afterOn, planOff.steps);
  assert.equal(afterOff.systemInfo.trackerEnabled, false);
  assert.equal(afterOff.relaysConfig.tracker2Available, false);
  assert.equal(afterOff.relaysConfig.tracker2Enabled, false);
  assert.deepEqual(
    verifyPostApplyIntent(workOff, afterOff, { blankLevel: '1', vocab: CAPTURED_VOCAB }),
    { ok: true, conflicts: [] },
  );
});

test('Tracker off ignores stale child switches without altering saved prefs', () => {
  const bBufs = makeEmptyBuffers(255);
  const wBufs = makeEmptyBuffers(255);
  writeResidentEntry(wBufs, 0, { code: '001', name: 'ALICE', phone: '5550100' });

  const prefs = {
    tracker: { enabled: false, tracker1: false, tracker2: true, prevTime2: '1' },
  };
  const verifiedOff: TrackerIntent = { enabled: false, tracker1: false, tracker2: false };
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs), { tracker: verifiedOff });
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs), prefs);
  const portal = makeLivePortal({
    trackerEnabled: false,
    tracker1Enabled: false,
    tracker2Enabled: false,
  });
  assert.equal(portal.relaysConfig.tracker1Available, false);
  assert.equal(portal.relaysConfig.tracker2Available, false);

  assert.deepEqual(trackerIntentFromPrefs(prefs), verifiedOff);
  assert.deepEqual(prefs.tracker, {
    enabled: false,
    tracker1: false,
    tracker2: true,
    prevTime2: '1',
  });

  assert.equal(
    checkPortalConflicts({
      base,
      working,
      portal,
      lastVerifiedTracker: verifiedOff,
      trackerTarget: working.tracker,
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    }),
    null,
  );
  const plan = planCloudSteps(base, working, portal, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    lastVerifiedTracker: verifiedOff,
    trackerTarget: working.tracker,
  });
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(
    plan.steps.map((s) => s.kind),
    ['add_resident'],
  );
  const after = assertAndApplySteps(portal, plan.steps);
  assert.deepEqual(
    verifyPostApplyIntent(working, after, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      trackerTarget: working.tracker,
      preflightPortal: portal,
      stepPlan: plan.steps,
    }),
    { ok: true, conflicts: [] },
  );
  assert.equal(
    computeNonBinaryPending(working.tracker, null, {
      overlayEnabled: true,
      supportsTracker: true,
    }),
    false,
  );
  assert.equal(
    computeNonBinaryPending(working.tracker, verifiedOff, {
      overlayEnabled: true,
      supportsTracker: true,
    }),
    false,
  );
  assert.deepEqual(
    appendTrackerPreviewRow([], {
      nonBinaryPending: false,
      lastVerifiedTracker: null,
      savedTracker: prefs.tracker,
      latestWriterStatus: null,
    }),
    [],
  );
  assert.deepEqual(
    appendTrackerPreviewRow([], {
      nonBinaryPending: true,
      lastVerifiedTracker: null,
      savedTracker: prefs.tracker,
      latestWriterStatus: null,
    }),
    [
      {
        key: 'tracker',
        label: 'Tracker expansion switches',
        change: 'changed',
        fields: [{ field: 'Tracker', from: 'Not checked yet', to: 'Off' }],
      },
    ],
  );
  assert.deepEqual(
    appendTrackerPreviewRow([], {
      nonBinaryPending: true,
      lastVerifiedTracker: { enabled: true, tracker1: true, tracker2: false },
      savedTracker: prefs.tracker,
      latestWriterStatus: 'partial_apply',
    }),
    [
      {
        key: 'tracker',
        label: 'Tracker expansion switches',
        change: 'changed',
        fields: [{ field: 'Tracker', from: 'Not checked yet', to: 'Off' }],
      },
    ],
  );
  assert.deepEqual(
    appendTrackerPreviewRow([], {
      nonBinaryPending: true,
      lastVerifiedTracker: null,
      savedTracker: { enabled: true, tracker1: true, tracker2: false },
      latestWriterStatus: null,
    }),
    [
      {
        key: 'tracker',
        label: 'Tracker expansion switches',
        change: 'changed',
        fields: [
          {
            field: 'Tracker',
            from: 'Not checked yet',
            to: 'Enabled: On, Tracker 1: On, Tracker 2: Off',
          },
        ],
      },
    ],
  );
  assert.deepEqual(
    appendTrackerPreviewRow([], {
      nonBinaryPending: true,
      lastVerifiedTracker: { enabled: true, tracker1: true, tracker2: false },
      savedTracker: prefs.tracker,
      latestWriterStatus: 'verified',
    }),
    [
      {
        key: 'tracker',
        label: 'Tracker expansion switches',
        change: 'changed',
        fields: [
          {
            field: 'Tracker',
            from: 'Enabled: On, Tracker 1: On, Tracker 2: Off',
            to: 'Off',
          },
        ],
      },
    ],
  );

  // Exhaustive truth table for computeNonBinaryPending.
  const off: TrackerIntent = { enabled: false, tracker1: false, tracker2: false };
  const on: TrackerIntent = { enabled: true, tracker1: true, tracker2: false };
  const intents: ReadonlyArray<TrackerIntent | null> = [null, off, on];
  const flagPairs: ReadonlyArray<readonly [boolean, boolean]> = [
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ];
  for (const saved of intents) {
    for (const verified of intents) {
      for (const [trackerUnsent, hasTrackerHistory] of flagPairs) {
        for (const trackerRepairPending of [false, true]) {
          const expected =
            trackerRepairPending ||
            (saved !== null &&
              (verified !== null
                ? !sameTrackerIntent(saved, verified)
                : trackerUnsent || saved.enabled || hasTrackerHistory));
          assert.equal(
            computeNonBinaryPending(saved, verified, {
              overlayEnabled: true,
              supportsTracker: true,
              trackerUnsent,
              hasTrackerHistory,
              trackerRepairPending,
            }),
            expected,
            JSON.stringify({
              saved,
              verified,
              trackerUnsent,
              hasTrackerHistory,
              trackerRepairPending,
            }),
          );
        }
      }
    }
  }
  // Explicit hand-written edge assertions (independent of the loop formula).
  assert.equal(
    computeNonBinaryPending(null, null, {
      overlayEnabled: true,
      supportsTracker: true,
      trackerRepairPending: true,
    }),
    true,
  );
  assert.equal(
    computeNonBinaryPending(null, null, {
      overlayEnabled: true,
      supportsTracker: true,
      trackerRepairPending: false,
    }),
    false,
  );
  assert.equal(
    computeNonBinaryPending(off, off, {
      overlayEnabled: true,
      supportsTracker: true,
      trackerUnsent: true,
    }),
    false,
  );
  assert.equal(
    computeNonBinaryPending(on, null, { overlayEnabled: false, supportsTracker: true }),
    false,
  );
  assert.equal(
    computeNonBinaryPending(on, null, { overlayEnabled: true, supportsTracker: false }),
    false,
  );

  // Raw portal projection with master Off and stale child bits: ignored when both masters are Off.
  const rawPortal = makeLivePortal({ trackerEnabled: false });
  rawPortal.relaysConfig.tracker2Enabled = true;
  const rawPortalAfter = structuredClone(rawPortal);
  rawPortalAfter.relaysConfig.tracker2Enabled = false;
  assert.deepEqual(
    verifyPostApplyIntent(base, rawPortalAfter, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      trackerTarget: verifiedOff,
      preflightPortal: rawPortal,
      stepPlan: [],
    }),
    { ok: true, conflicts: [] },
  );
  // When one side has master On, child flag drift is still rejected by post-apply.
  const rawPortalOn = makeLivePortal({ trackerEnabled: true, tracker2Enabled: false });
  const rawPortalOnDrift = structuredClone(rawPortalOn);
  rawPortalOnDrift.relaysConfig.tracker2Enabled = true;
  assert.equal(
    verifyPostApplyIntent(
      projectBoardToCloudState(wBufs, decodeBoard(wBufs), {
        tracker: { enabled: true, tracker1: false, tracker2: false },
      }),
      rawPortalOnDrift,
      {
        blankLevel: '1',
        vocab: CAPTURED_VOCAB,
        trackerTarget: { enabled: true, tracker1: false, tracker2: false },
        preflightPortal: rawPortalOn,
        stepPlan: [],
      },
    ).ok,
    false,
  );

  // If portal actually has Tracker ON while saved is Off and nothing was verified yet, conflict check still catches it.
  const portalOn = makeLivePortal({ trackerEnabled: true });
  const drift = checkPortalConflicts({
    base: projectBoardToCloudState(bBufs, decodeBoard(bBufs)),
    working,
    portal: portalOn,
    lastVerifiedTracker: null,
    trackerTarget: working.tracker,
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(drift?.recovery, 'overwrite');
  assert.ok(drift?.conflicts.some((c) => c.kind === 'setting' && c.fields.includes('tracker')));
});

test('Tracker combinations: every overwrite resolves cleanly or refuses before writing', () => {
  const allRaw: TrackerIntent[] = [];
  for (const enabled of [false, true]) {
    for (const tracker1 of [false, true]) {
      for (const tracker2 of [false, true]) {
        allRaw.push({ enabled, tracker1, tracker2 });
      }
    }
  }
  const bBufs = makeEmptyBuffers(255);
  const wBufs = makeEmptyBuffers(255);

  for (const saved of allRaw) {
    for (const live of allRaw) {
      const label = `saved=${JSON.stringify(saved)} live=${JSON.stringify(live)}`;
      const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
      const workBufs =
        saved.enabled && saved.tracker2
          ? applyBoardSettings(cloneBuffers(wBufs), { relay2Time: '0' })
          : wBufs;
      const working = projectBoardToCloudState(workBufs, decodeBoard(workBufs), { tracker: saved });
      const portal = makeLivePortal({
        trackerEnabled: live.enabled,
        tracker1Enabled: live.tracker1,
        tracker2Enabled: live.tracker2,
      });
      if (live.enabled && live.tracker2 && portal.relaysConfig.relays[2]) {
        portal.relaysConfig.relays[2].time = '00';
      }
      const conflict = checkPortalConflicts({
        base,
        working,
        portal,
        trackerTarget: working.tracker,
        blankLevel: '1',
        vocab: CAPTURED_VOCAB,
      });
      if (sameTrackerIntent(saved, live)) {
        assert.equal(conflict, null, `${label}: expected no conflict`);
      } else {
        assert.equal(conflict?.recovery, 'overwrite', `${label}: expected overwrite conflict`);
        assert.ok(
          conflict?.conflicts.some((c) => c.kind === 'setting' && c.fields.includes('tracker')),
          `${label}: expected tracker field in conflict`,
        );
      }

      const csSaved = canonicalTrackerIntent(saved);
      const csLive = canonicalTrackerIntent(live);
      const plan = planCloudSteps(base, working, portal, {
        blankLevel: '1',
        vocab: CAPTURED_VOCAB,
        trackerTarget: working.tracker,
      });
      const expectT1Mismatch = csLive.tracker1 !== csSaved.tracker1;
      const expectSingleOff = csLive.tracker2 && csSaved.enabled && !csSaved.tracker2;
      if (expectT1Mismatch || expectSingleOff) {
        assert.ok(plan.blockers.length > 0, `${label}: expected refusal`);
        if (expectT1Mismatch) {
          assert.ok(
            plan.blockers.some(
              (b) =>
                b.message ===
                "Tracker 1 is set differently on DoorKing's website. DK Cloud cannot switch it. Correct it there, then send again.",
            ),
            `${label}: expected Tracker 1 mismatch refusal`,
          );
        }
        if (expectSingleOff) {
          assert.ok(
            plan.blockers.some(
              (b) => b.message === 'Turn Tracker off completely in Gate Config, then send again.',
            ),
            `${label}: expected single-board off refusal`,
          );
        }
        assert.deepEqual(plan.steps, [], `${label}: must not emit steps when refused`);
        continue;
      }
      assert.deepEqual(plan.blockers, [], `${label}: unexpected blockers`);
      if (sameTrackerIntent(saved, live)) {
        assert.deepEqual(plan.steps, [], `${label}: expected no steps when already equal`);
      }
      const after = assertAndApplySteps(portal, plan.steps);
      assert.deepEqual(
        verifyPostApplyIntent(working, after, {
          blankLevel: '1',
          vocab: CAPTURED_VOCAB,
          trackerTarget: working.tracker,
          preflightPortal: portal,
          stepPlan: plan.steps,
        }),
        { ok: true, conflicts: [] },
        `${label}: post-apply failed`,
      );
      assert.equal(
        checkPortalConflicts({
          base,
          working,
          portal: after,
          trackerTarget: working.tracker,
          blankLevel: '1',
          vocab: CAPTURED_VOCAB,
        }),
        null,
        `${label}: residual conflict after apply`,
      );
    }
  }

  // With master Tracker ON, either child switch being unavailable is refused with one clear
  // message before writing, for any target including an unchanged one.
  const boolPairs: ReadonlyArray<readonly [boolean, boolean]> = [
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ];
  for (const [t1Avail, t2Avail] of boolPairs) {
    for (const [live1, live2] of boolPairs) {
      for (const [want1, want2] of boolPairs) {
        const label = `avail=(${t1Avail},${t2Avail}) live=(${live1},${live2}) want=(${want1},${want2})`;
        const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
        const workBufs = want2
          ? applyBoardSettings(cloneBuffers(wBufs), { relay2Time: '0' })
          : wBufs;
        const working = projectBoardToCloudState(workBufs, decodeBoard(workBufs), {
          tracker: { enabled: true, tracker1: want1, tracker2: want2 },
        });
        const portal = makeLivePortal({
          trackerEnabled: true,
          tracker1Enabled: live1,
          tracker2Enabled: live2,
        });
        portal.relaysConfig.tracker1Available = t1Avail;
        portal.relaysConfig.tracker2Available = t2Avail;
        const missingBlocked = !t1Avail || !t2Avail;
        const t1Blocked = !missingBlocked && live1 !== want1;
        const singleOffBlocked = !missingBlocked && live2 && !want2;
        const blockers = cloudPortalSendBlockers(
          base,
          working,
          portal,
          CAPTURED_VOCAB,
          working.tracker,
        );
        const plan = planCloudSteps(base, working, portal, {
          blankLevel: '1',
          vocab: CAPTURED_VOCAB,
          trackerTarget: working.tracker,
        });
        if (missingBlocked) {
          assert.equal(blockers.length, 1, `${label}: expected single missing-controls blocker`);
          assert.match(blockers[0]?.message ?? '', /aren't available in DK Cloud/i, label);
          assert.deepEqual(plan.steps, [], `${label}: must not emit steps when blocked`);
        } else if (t1Blocked || singleOffBlocked) {
          assert.ok(blockers.length > 0, `${label}: expected refusal`);
          assert.deepEqual(plan.steps, [], `${label}: must not emit steps when refused`);
        } else {
          assert.deepEqual(blockers, [], `${label}: unexpected blocker`);
          const after = assertAndApplySteps(portal, plan.steps);
          assert.deepEqual(
            verifyPostApplyIntent(working, after, {
              blankLevel: '1',
              vocab: CAPTURED_VOCAB,
              trackerTarget: working.tracker,
              preflightPortal: portal,
              stepPlan: plan.steps,
            }),
            { ok: true, conflicts: [] },
            `${label}: post-apply failed`,
          );
        }
      }
    }
  }
});

// --- 4. Item 5 required tests (raw code, blank row, tab switch notes) ---

test('unpadded portal code is addressed exactly', () => {
  const bBufs = makeEmptyBuffers(255);
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const portal = makeLivePortal({
    overrides: {
      residents: [makePortalResident({ directoryCode: '1', name: 'ALICE', phone: '555-0100' })],
    },
  });
  const plan = planCloudSteps(base, base, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
  assert.deepEqual(plan.blockers, []);
  const del = plan.steps.find((s) => s.kind === 'delete_resident');
  assert.ok(del && del.kind === 'delete_resident');
  assert.equal(del.directoryCode, '1');
  const after = assertAndApplySteps(portal, plan.steps);
  assert.equal(after.residents.length, 0);
});

test('blank portal row is updated, not added', () => {
  const { base } = baseBoardAndPortal();
  const portal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: '',
          phone: '',
          entryCode: '',
          floor: '',
          cards: [],
        }),
      ],
    },
  });
  const plan = planCloudSteps(base, base, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
  assert.deepEqual(plan.blockers, []);
  assert.equal(
    plan.steps.some((s) => s.kind === 'add_resident'),
    false,
  );
  assert.equal(
    plan.steps.some((s) => s.kind === 'update_resident'),
    true,
  );
  const after = assertAndApplySteps(portal, plan.steps);
  assert.deepEqual(verifyPostApplyIntent(base, after, { blankLevel: '1', vocab: CAPTURED_VOCAB }), {
    ok: true,
    conflicts: [],
  });
});

test('tab switch keeps notes', () => {
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, { code: '001', name: 'ALICE', phone: '5550100' });
  const wBufs = makeEmptyBuffers(255);
  writeResidentEntry(wBufs, 0, { code: '001', name: 'ALICE', vendor: true });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const work = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const portal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({ directoryCode: '001', phone: '555-0100', notes: 'keep this note' }),
      ],
    },
  });
  const plan = planCloudSteps(base, work, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
  assert.deepEqual(plan.blockers, []);
  const addVen = plan.steps.find((s) => s.kind === 'add_vendor');
  assert.ok(addVen && addVen.kind === 'add_vendor');
  assert.equal(addVen.data.notes, 'keep this note');
  const after = assertAndApplySteps(portal, plan.steps);
  assert.equal(after.vendors[0]?.notes, 'keep this note');
});

// --- 5. Item 6 required test (base Tracker -> delta) ---

test('Tracker-only edit on a matching portal plans full', () => {
  const { bufs, portal } = baseBoardAndPortal();
  const base = projectBoardToCloudState(bufs, decodeBoard(bufs));
  const work = projectBoardToCloudState(bufs, decodeBoard(bufs), {
    tracker: { enabled: true, tracker1: false, tracker2: false },
  });
  const plan = planCloudSteps(base, work, portal, {
    latestWriterStatus: 'verified',
    lastVerifiedTracker: { enabled: false, tracker1: false, tracker2: false },
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.portalMatchesBase, true);
  assert.equal(plan.transferMode, 'full');
  // Master-only target from Master off emits only update_system_info { trackerEnabled: true }.
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0]?.kind, 'update_system_info');
  assert.equal(planChangesTracker(plan.steps), true);

  // If the portal already drifted away from lastVerifiedTracker, mode switches to full.
  const driftedPortal = makeLivePortal({
    trackerEnabled: true,
    overrides: portal.residents.length > 0 ? { residents: portal.residents } : undefined,
  });
  const driftedPlan = planCloudSteps(base, work, driftedPortal, {
    latestWriterStatus: 'verified',
    lastVerifiedTracker: { enabled: false, tracker1: false, tracker2: false },
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(driftedPlan.portalMatchesBase, false);
  assert.equal(driftedPlan.transferMode, 'full');
});

// --- 6. Additional refusal, verification, and duplicate-before-blank coverage ---

test('projection checks duplicate codes before blank skip and handles raw/unassigned cards', () => {
  const bufs = makeEmptyBuffers(255);
  writeResidentEntry(bufs, 0, { code: '001', name: '' }); // blank first
  writeResidentEntry(bufs, 1, { code: '001', name: 'ALICE', phone: '5550100', cards: [101, 101] });
  writeUnassignedCard(bufs, 300);
  writeRawCard(bufs, 301, 0xab, 0x02);
  const state = projectBoardToCloudState(bufs, decodeBoard(bufs));
  assert.deepEqual(state.directoryIssues, [
    { kind: 'duplicate_code', directoryCode: '001', tabs: ['resident'] },
  ]);
  assert.deepEqual(state.unassignedCards, ['00300']);
  assert.deepEqual(state.rawCards, [{ cardNumber: '00301', rawCode: 'ab02' }]);
  assert.equal(sameMultiset(['00101', '00101'], ['00101']), false);
  assert.deepEqual(diffMultiset(['00101', '00101', '00202'], ['00101', '00303']), {
    toRemove: ['00101', '00202'],
    toAdd: ['00303'],
  });
  assert.deepEqual(
    trackerIntentFromPrefs({
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '5', prevTime2: '8' },
    }),
    { enabled: true, tracker1: true, tracker2: false },
  );
});

test('refusal: systemMessage pass-through, postal/rotary bits 3-7, APB exclusivity, extra bytes, dirDigits', () => {
  const { bufs, base, portal } = baseBoardAndPortal();

  const b40 = cloneBuffers(bufs);
  b40.names.write('X'.repeat(40).padEnd(48, ' '), 0x114, 'latin1');
  const s40 = projectBoardToCloudState(b40, decodeBoard(b40));
  const p40 = structuredClone(portal);
  if (p40.systemMessage.mode === 'Single Line') {
    p40.systemMessage.singleLineMessage = 'X'.repeat(40);
  }
  assert.deepEqual(cloudSendBlockers(s40, s40, p40, CAPTURED_VOCAB), []);

  const wBits = applyBoardSettings(bufs, { relayPostalSwitch: '00010000' });
  assert.equal(
    hasCode(
      cloudSendBlockers(
        base,
        projectBoardToCloudState(wBits, decodeBoard(wBits)),
        portal,
        CAPTURED_VOCAB,
      ),
      'SEND_UNSUPPORTED_DK_CLOUD',
    ),
    true,
  );

  const wApb = applyBoardSettings(bufs, { apbResyncAll: 'Yes', apbResyncList: '12345,,,,' });
  assert.equal(
    hasCode(
      cloudSendBlockers(
        base,
        projectBoardToCloudState(wApb, decodeBoard(wApb)),
        portal,
        CAPTURED_VOCAB,
      ),
      'CLOUD_APB_EXCLUSIVE',
    ),
    true,
  );

  const wExtra = cloneBuffers(bufs);
  wExtra.names[0x37] = 0x01;
  assert.equal(
    hasCode(
      cloudSendBlockers(
        base,
        projectBoardToCloudState(wExtra, decodeBoard(wExtra)),
        portal,
        CAPTURED_VOCAB,
      ),
      'CLOUD_EXTRA_BYTES_CHANGED',
    ),
    true,
  );

  const wDir = cloneBuffers(bufs);
  wDir.names[0x40] = 4;
  assert.equal(
    hasCode(
      cloudSendBlockers(
        base,
        projectBoardToCloudState(wDir, decodeBoard(wDir)),
        portal,
        CAPTURED_VOCAB,
      ),
      'CLOUD_DIR_DIGITS_UNSUPPORTED',
    ),
    true,
  );
});

test('verifyPostApplyIntent checks trackerTarget when frozen intent is null (BB-13)', () => {
  const { bufs, portal } = baseBoardAndPortal();
  const frozenNull = projectBoardToCloudState(bufs, decodeBoard(bufs));
  const flipped = makeLivePortal({
    trackerEnabled: true,
    overrides: { residents: portal.residents },
  });
  const res = verifyPostApplyIntent(frozenNull, flipped, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    trackerTarget: { enabled: false, tracker1: false, tracker2: false },
  });
  assert.equal(res.ok, false);
  assert.ok(res.conflicts.some((c) => c.fields.includes('tracker')));
});

test('verifyCloudSend uses frozen intent only (no portalAfter needed)', () => {
  const bufs = makeEmptyBuffers(255);
  writeResidentEntry(bufs, 0, { code: '001', name: 'ALICE', phone: '5550100', entryCode: '1234' });
  const files = buffersToFiles(bufs);
  assert.deepEqual(
    verifyCloudSend({
      pulledFiles: files,
      frozenWorkingFiles: files,
      frozenWorkingMode: 255,
      decodeWorking: decodeS30,
      modeEvidence: () => null,
      checkRoundTrip: () => ({ ok: true, problems: [] }),
    }),
    { ok: true, resolvedMode: 255, conflicts: [] },
  );
  const mismatch = verifyCloudSend({
    pulledFiles: files,
    frozenWorkingFiles: files,
    frozenWorkingMode: 255,
    decodeWorking: decodeS30,
    modeEvidence: () => 10,
    checkRoundTrip: () => ({ ok: true, problems: [] }),
  });
  assert.equal(mismatch.reason, 'area_code_mode_mismatch');
  const rtFail = verifyCloudSend({
    pulledFiles: files,
    frozenWorkingFiles: files,
    frozenWorkingMode: 255,
    decodeWorking: decodeS30,
    modeEvidence: () => 255,
    checkRoundTrip: () => ({ ok: false, problems: ['bad'] }),
  });
  assert.equal(rtFail.reason, 'round_trip_failed');
});

// --- 7. Extended property test (clean round-trips + mandatory hazard refusal/conflict) ---

test('property: applying planned steps yields zero replan steps; hazards always refuse or conflict', () => {
  let seed = 0x5eed1234;
  const nextInt = (max: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  };
  const pick = <T>(items: readonly T[]): T => items[nextInt(items.length)] as T;
  const timedMask7 = () => {
    const m = Array.from({ length: 7 }, () => (nextInt(2) ? '1' : '0')).join('');
    return m === '0000000' ? '0100000' : m;
  };
  const mask8 = () => Array.from({ length: 8 }, () => (nextInt(2) ? '1' : '0')).join('');

  // Clean trials built strictly from encoded board bytes + independent live portal shapes.
  // Covers levels 00, 01, and none (0xFF on non-MemPLUS), default blanks, out-of-order cards, and 48-char messages.
  const trackerTransitions = new Set<string>();
  const trackerTargets: readonly TrackerIntent[] = [
    { enabled: false, tracker1: false, tracker2: false },
    { enabled: true, tracker1: false, tracker2: false },
    { enabled: true, tracker1: false, tracker2: true },
  ];
  for (let trial = 0; trial < 30; trial++) {
    const nonMemPlus = trial % 3 === 0;
    const blankLevel = nonMemPlus ? '0' : '1';
    const levelOptions = nonMemPlus ? (['00', '01', 'none'] as const) : (['00', '01'] as const);
    const baseBufs = makeEmptyBuffers(255);
    baseBufs.names[0xfb] = nonMemPlus ? 0x00 : 0x01;
    const levelChoice = pick(levelOptions);
    const longMsg = `LONG GATE MSG ${trial}`.padEnd(48, 'X');
    baseBufs.names.write(longMsg, 0x114, 'latin1');
    writeDisplayLines(baseBufs, ['LINE 1', 'LINE 2']);
    writeResidentEntry(baseBufs, 0, {
      code: '001',
      name: 'ALICE',
      phone: '5550100',
      sec: levelChoice === '00' ? 0 : 1,
      elev: 1,
      noLevel: levelChoice === 'none',
      cards: [500, 101],
    });
    // Default blank record matching board memory profile (0xFF on non-MemPLUS, 0x01 on MemPLUS).
    writeResidentEntry(baseBufs, 1, {
      code: '005',
      name: '',
      noLevel: nonMemPlus,
      sec: 1,
      elev: 1,
    });
    writeResidentEntry(baseBufs, 2, {
      code: '900',
      name: 'PLUMBER',
      vendor: true,
      sec: 1,
      elev: 1,
      cards: [202],
    });
    const portal = makeLivePortal({
      trackerEnabled: Math.floor(trial / 3) % 2 === 0,
      overrides: {
        residents: [
          makePortalResident({
            id: 'r-1',
            directoryCode: '001',
            name: 'ALICE',
            phone: '555-0100',
            securityLevel: levelChoice === 'none' ? '' : levelChoice,
            elevatorRefno: levelChoice === 'none' ? '' : '1',
            cards: [
              { device: '00500', notes: '' },
              { device: '00101', notes: '' },
            ],
          }),
        ],
        vendors: [
          makePortalVendor({
            id: 'v-1',
            directoryCode: '900',
            name: 'PLUMBER',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [{ device: '00202', notes: '' }],
          }),
        ],
        systemMessage: {
          mode: 'Single Line',
          singleLineMessage: nextInt(2) === 0 ? longMsg : 'OLD MSG',
          singleLineInstructions: 'ENTER CODE',
          eightLineMessages: ['', '', '', ''],
          eightLineInstructions: ['', '', '', ''],
        },
      },
    });

    const workBufs = makeEmptyBuffers(255);
    workBufs.names[0xfb] = nonMemPlus ? 0x00 : 0x01;
    const switchTab = nextInt(2) === 0;
    const nextLevel = pick(levelOptions);
    writeResidentEntry(workBufs, 0, {
      code: '001',
      name: switchTab ? 'ALICE' : 'ALICE2',
      vendor: switchTab,
      phone: switchTab ? undefined : '5550199',
      sec: nextLevel === '00' ? 0 : 1,
      elev: 1,
      noLevel: nextLevel === 'none',
      cards: switchTab ? [500, 101] : [303, 102],
    });
    if (nextInt(2) === 0) {
      writeResidentEntry(workBufs, 1, {
        code: '900',
        name: 'PLUMBER',
        vendor: true,
        sec: 1,
        elev: 1,
        cards: [202],
      });
    }
    if (nextInt(2) === 0) {
      writeResidentEntry(workBufs, 2, {
        code: '003',
        name: 'CAROL',
        phone: '5550300',
        sec: 0,
        elev: 1,
        cards: [404],
      });
    }
    writeDisplayLines(workBufs, ['LINE 1', 'LINE 2']);
    const editedWork = applyBoardSettings(workBufs, {
      talkTime: `${nextInt(4)}:${String(nextInt(60)).padStart(2, '0')}`,
      outsideLineDigit: pick(['', '0', '9'] as const),
      relay1Time: String(1 + nextInt(60)),
      relay2Time: String(1 + nextInt(60)),
      relayPostalSwitch: `${nextInt(2)}${nextInt(2)}${nextInt(2)}00000`,
      relayRotaryDial9: `${nextInt(2)}${nextInt(2)}${nextInt(2)}00000`,
      holidaysForSecurity: pick(['Yes', 'No'] as const),
      holiday1: pick(['', '1/1', '12/25'] as const),
      facilityEnabled: pick(['Yes', 'No'] as const),
      facilityCode1: pick(['', '7', '123'] as const),
      holdOpen1Begin: pick(['08:00', '13:30'] as const),
      holdOpen1End: pick(['17:00', '23:59'] as const),
      holdOpen1Days: timedMask7(),
      holdOpenRelay0: mask8(),
      sec2tz4Begin: pick(['06:00', '18:15'] as const),
      sec2tz4Days: timedMask7(),
      sec2tz1Floors: pick(['', '1', '1,5,64'] as const),
      elevator1Time: pick(['', '15', '120'] as const),
      elevator1Elevators: mask8(),
      relay0Elevators: mask8(),
      systemInstruction: `INSTR ${trial}`,
      apbScheduleEnabled: pick(['Yes', 'No'] as const),
      apbScheduleDays: timedMask7(),
      apbScheduleTime: pick(['', '03:00', '22:45'] as const),
    });
    // Preserve existing 48-char message in working copy (not a new edit over 27 chars).
    editedWork.names.write(longMsg, 0x114, 'latin1');

    const baseTracker = {
      enabled: portal.systemInfo.trackerEnabled,
      tracker1: portal.relaysConfig.tracker1Enabled,
      tracker2: portal.relaysConfig.tracker2Enabled,
    };
    const workTracker = trackerTargets[Math.floor(trial / 3) % trackerTargets.length];
    assert.ok(workTracker);
    trackerTransitions.add(JSON.stringify([baseTracker, workTracker]));
    const sentWork = workTracker.tracker2
      ? applyBoardSettings(editedWork, { relay2Time: '0' })
      : editedWork;
    const base = projectBoardToCloudState(baseBufs, decodeBoard(baseBufs), {
      tracker: baseTracker,
    });
    const working = projectBoardToCloudState(sentWork, decodeBoard(sentWork), {
      tracker: workTracker,
    });

    portal.systemInfo.antiPassBackEnabled = true;
    const plan = planCloudSteps(base, working, portal, {
      blankLevel,
      vocab: CAPTURED_VOCAB,
    });
    assert.deepEqual(plan.blockers, [], `trial ${trial} unexpected blockers`);

    const after = assertAndApplySteps(portal, plan.steps);
    assert.deepEqual(
      verifyPostApplyIntent(working, after, { blankLevel, vocab: CAPTURED_VOCAB }),
      { ok: true, conflicts: [] },
      `trial ${trial} post-apply mismatch`,
    );

    const replan = planCloudSteps(working, working, after, {
      blankLevel,
      vocab: CAPTURED_VOCAB,
    });
    assert.deepEqual(replan.blockers, [], `trial ${trial} replan blockers`);
    assert.deepEqual(replan.steps, [], `trial ${trial} replan steps`);
    assert.equal(replan.portalMatchesBase, true, `trial ${trial} replan portalMatchesBase`);
  }
  assert.equal(trackerTransitions.size, 6, 'every Master on/off start must meet every target');

  // Hazard trials: floors, unassigned cards, absent controls, unreadable values, drift,
  // and unset (0xFF) access on a MemPLUS board MUST produce a refusal or conflict.
  const hazards = [
    'floor',
    'unassigned',
    'absent_control',
    'unreadable',
    'drift',
    'memplus_unset',
  ] as const;
  for (let i = 0; i < 24; i++) {
    const hazard = hazards[i % hazards.length] ?? 'floor';
    const bBufs = makeEmptyBuffers(255);
    writeResidentEntry(bBufs, 0, {
      code: '001',
      name: 'ALICE',
      phone: '5550100',
      noLevel: hazard === 'memplus_unset',
      floor: hazard === 'floor' ? 4 : undefined,
    });
    writeResidentEntry(bBufs, 1, { code: '900', name: 'VEN', vendor: true });
    if (hazard === 'unassigned') writeUnassignedCard(bBufs, 500 + i);
    const wBufs =
      hazard === 'absent_control'
        ? applyBoardSettings(bBufs, { facilityCode1: String(1 + (i % 50)) })
        : cloneBuffers(bBufs);
    const portal = makeLivePortal({
      overrides: {
        residents: [
          makePortalResident({
            directoryCode: '001',
            phone: '555-0100',
            securityLevel: hazard === 'memplus_unset' ? '' : '01',
            elevatorRefno: hazard === 'memplus_unset' ? '' : '1',
          }),
        ],
        vendors: [makePortalVendor({ directoryCode: '900', name: 'VEN' })],
      },
    });
    if (hazard === 'absent_control') {
      portal.facilityCodes.codes = portal.facilityCodes.codes.filter((c) => c.index !== 1);
    } else if (hazard === 'unreadable') {
      if (portal.holdOpen[0]) portal.holdOpen[0].beginTime = 'BAD';
    } else if (hazard === 'drift') {
      if (portal.facilityCodes.codes[3]) portal.facilityCodes.codes[3].value = '099';
    }

    const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
    const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
    const plan = planCloudSteps(base, working, portal, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    const conflict = checkPortalConflicts({
      base,
      working,
      portal,
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.equal(
      plan.blockers.length > 0 || conflict !== null,
      true,
      `hazard ${hazard} (i=${i}) silently matched`,
    );
  }
});

// --- 8. Wave 3 Round 2 regression tests (Goal, U-1, U-2, U-3, U-5, U-8, U-9, U-11) ---

test('goal: ordinary DoorKing32 fixture completes edit -> preflight -> apply -> verify', () => {
  const fx = makeOrdinaryGateFixture();
  assert.deepEqual(fx.base.blankAccess, {});
  assert.equal(fx.base.entries['002']?.securityLevel, '0');
  assert.equal(fx.base.entries['002']?.elevatorRef, '1');
  assert.deepEqual(cloudSendBlockers(fx.base, fx.working, fx.portal, fx.vocab), []);
  assert.equal(
    checkPortalConflicts({
      base: fx.base,
      working: fx.working,
      portal: fx.portal,
      blankLevel: '1',
      vocab: fx.vocab,
    }),
    null,
  );
  const plan = planCloudSteps(fx.base, fx.working, fx.portal, {
    blankLevel: '1',
    vocab: fx.vocab,
  });
  assert.deepEqual(plan.blockers, []);
  assert.ok(plan.steps.length > 0);
  const after = assertAndApplySteps(fx.portal, plan.steps);
  assert.deepEqual(verifyPostApplyIntent(fx.working, after, { blankLevel: '1', vocab: fx.vocab }), {
    ok: true,
    conflicts: [],
  });
  // Evicted tenant 002 must stay at level 00 after applying edits.
  assert.equal(after.residents.find((r) => r.directoryCode === '002')?.securityLevel, '00');
  // Pulled image matching frozen working copy verifies clean.
  const verifyPull = verifyCloudSend({
    pulledFiles: buffersToFiles(fx.workingBufs),
    frozenWorkingFiles: buffersToFiles(fx.workingBufs),
    frozenWorkingMode: 255,
    decodeWorking: (files, mode) => series30Adapter.directory.decodeWorking(files, mode),
    modeEvidence: (files) => series30Adapter.directory.modeEvidence?.(files) ?? null,
    checkRoundTrip: () => ({ ok: true, problems: [] }),
  });
  assert.equal(verifyPull.ok, true);
  // A lost level-00 edit (pulled back as level 01) MUST fail check-pull.
  const lost00 = cloneBuffers(fx.workingBufs);
  lost00.phone[1 * 10 + 8] = 0x01;
  const badPull = verifyCloudSend({
    pulledFiles: buffersToFiles(lost00),
    frozenWorkingFiles: buffersToFiles(fx.workingBufs),
    frozenWorkingMode: 255,
    decodeWorking: (files, mode) => series30Adapter.directory.decodeWorking(files, mode),
    modeEvidence: (files) => series30Adapter.directory.modeEvidence?.(files) ?? null,
    checkRoundTrip: () => ({ ok: true, problems: [] }),
  });
  assert.equal(badPull.ok, false);
  assert.ok(
    badPull.conflicts.some((c) => c.directoryCode === '002' && c.fields.includes('securityLevel')),
  );
});

test('U-1: level 00 vs 01 vs no-level (0xFF) across both memory profiles', () => {
  for (const nonMemPlus of [false, true]) {
    const blankLevel = nonMemPlus ? '0' : '1';
    const bBufs = makeEmptyBuffers(255);
    bBufs.names[0xfb] = nonMemPlus ? 0x00 : 0x01;
    writeResidentEntry(bBufs, 0, { code: '001', name: 'ALICE', phone: '5550100', sec: 1, elev: 1 });
    writeResidentEntry(bBufs, 1, {
      code: '002',
      name: 'EVICTED',
      phone: '5550200',
      sec: 0,
      elev: 1,
    });

    // (a) Changing 01 -> 00 must emit an update writing '00' and reject level '01' on post-apply.
    const wEvict = cloneBuffers(bBufs);
    wEvict.phone[8] = 0x00;
    const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
    const evictWork = projectBoardToCloudState(wEvict, decodeBoard(wEvict));
    const portal01 = makeLivePortal({
      overrides: {
        residents: [
          makePortalResident({
            directoryCode: '001',
            name: 'ALICE',
            phone: '555-0100',
            securityLevel: '01',
            elevatorRefno: '1',
          }),
          makePortalResident({
            directoryCode: '002',
            name: 'EVICTED',
            phone: '555-0200',
            securityLevel: '00',
            elevatorRefno: '1',
          }),
        ],
      },
    });
    const evictPlan = planCloudSteps(base, evictWork, portal01, {
      blankLevel,
      vocab: CAPTURED_VOCAB,
    });
    assert.deepEqual(evictPlan.blockers, []);
    const evictStep = evictPlan.steps.find(
      (s) => s.kind === 'update_resident' && s.directoryCode === '001',
    );
    assert.ok(evictStep && evictStep.kind === 'update_resident');
    assert.equal(evictStep.data.securityLevel, '00');
    assert.equal(
      verifyPostApplyIntent(evictWork, portal01, { blankLevel, vocab: CAPTURED_VOCAB }).ok,
      false,
    );
    const stale01Pull = verifyCloudSend({
      pulledFiles: buffersToFiles(bBufs),
      frozenWorkingFiles: buffersToFiles(wEvict),
      frozenWorkingMode: 255,
      decodeWorking: (files, mode) => series30Adapter.directory.decodeWorking(files, mode),
      modeEvidence: (files) => series30Adapter.directory.modeEvidence?.(files) ?? null,
      checkRoundTrip: () => ({ ok: true, problems: [] }),
    });
    assert.equal(stale01Pull.ok, false);
    assert.ok(
      stale01Pull.conflicts.some(
        (c) => c.directoryCode === '001' && c.fields.includes('securityLevel'),
      ),
    );

    // (b) Renaming someone already at 00 must keep writing '00', never '01'.
    const wRename = cloneBuffers(bBufs);
    const dirStart = wRename.names.indexOf('EVICTED');
    wRename.names.write('EVICTED NEW'.padEnd(15, ' '), dirStart, 'latin1');
    const renameWork = projectBoardToCloudState(wRename, decodeBoard(wRename));
    const renamePlan = planCloudSteps(base, renameWork, portal01, {
      blankLevel,
      vocab: CAPTURED_VOCAB,
    });
    assert.deepEqual(renamePlan.blockers, []);
    const renameStep = renamePlan.steps.find(
      (s) => s.kind === 'update_resident' && s.directoryCode === '002',
    );
    assert.ok(renameStep && renameStep.kind === 'update_resident');
    assert.equal(renameStep.data.securityLevel, '00');

    // (c) Portal '00' against board '01' must count as a conflict, not equal.
    const portal00 = structuredClone(portal01);
    if (portal00.residents[0]) portal00.residents[0].securityLevel = '00';
    const cmp = checkPortalConflicts({
      base,
      working: base,
      portal: portal00,
      blankLevel,
      vocab: CAPTURED_VOCAB,
    });
    assert.equal(cmp?.recovery, 'overwrite');
    assert.ok(
      cmp?.conflicts.some((c) => c.directoryCode === '001' && c.fields.includes('securityLevel')),
    );
  }

  // Non-MemPLUS "no level" (byte 0xFF) must never be written as '00'.
  const pBufs = makeEmptyBuffers(255);
  pBufs.names[0xfb] = 0x00;
  writeResidentEntry(pBufs, 0, { code: '001', name: 'PLAIN', phone: '5550100', noLevel: true });
  const pBase = projectBoardToCloudState(pBufs, decodeBoard(pBufs));
  assert.equal(pBase.entries['001']?.securityLevel, '');
  const portalWith00 = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'PLAIN',
          phone: '555-0100',
          securityLevel: '00',
          elevatorRefno: '1',
        }),
      ],
    },
  });
  const plainPlan = planCloudSteps(pBase, pBase, portalWith00, {
    blankLevel: '0',
    vocab: CAPTURED_VOCAB,
  });
  const plainStep = plainPlan.steps.find(
    (s) => s.kind === 'update_resident' && s.directoryCode === '001',
  );
  assert.ok(plainStep && plainStep.kind === 'update_resident');
  assert.equal(plainStep.data.securityLevel, CAPTURED_VOCAB.blankSecurityLevel);
});

test('U-2: DeviceAssociation rows are not compared; board mass-enabled cards stay refused', () => {
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, { code: '001', name: 'ALICE', phone: '5550100' });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const portal = makeLivePortal({
    overrides: {
      residents: [makePortalResident({ directoryCode: '001', name: 'ALICE', phone: '555-0100' })],
      deviceAssociations: [{ index: 0, device: '00001', from: '00001', to: '65000' }],
    },
  });
  assert.deepEqual(cloudSendBlockers(base, base, portal, CAPTURED_VOCAB), []);
  assert.equal(
    checkPortalConflicts({ base, working: base, portal, blankLevel: '1', vocab: CAPTURED_VOCAB }),
    null,
  );

  const massBufs = cloneBuffers(bBufs);
  writeRawCard(massBufs, 999, 0xab, 0x01);
  const massState = projectBoardToCloudState(massBufs, decodeBoard(massBufs));
  assert.equal(
    hasCode(cloudSendBlockers(massState, massState, portal, CAPTURED_VOCAB), 'CLOUD_RAW_CARD'),
    true,
  );
});

test('U-3: inactive 8-line text allows blank or agreeing portal, refuses differing with one message', () => {
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, { code: '001', name: 'ALICE', phone: '5550100' });
  writeDisplayLines(bBufs, [
    'LINE 1',
    'LINE 2',
    'LINE 3',
    'LINE 4',
    'INS 1',
    'INS 2',
    'INS 3',
    'INS 4',
  ]);
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));

  const blankPortal = makeLivePortal({
    overrides: {
      residents: [makePortalResident({ directoryCode: '001', name: 'ALICE', phone: '555-0100' })],
    },
  });
  assert.deepEqual(cloudSendBlockers(base, base, blankPortal, CAPTURED_VOCAB), []);

  const agreePortal = makeLivePortal({
    overrides: {
      residents: [makePortalResident({ directoryCode: '001', name: 'ALICE', phone: '555-0100' })],
      systemMessage: {
        mode: 'Single Line',
        singleLineMessage: 'WELCOME',
        singleLineInstructions: 'ENTER CODE',
        eightLineMessages: ['LINE 1', 'LINE 2', 'LINE 3', 'LINE 4'],
        eightLineInstructions: ['INS 1', 'INS 2', 'INS 3', 'INS 4'],
      },
    },
  });
  assert.deepEqual(cloudSendBlockers(base, base, agreePortal, CAPTURED_VOCAB), []);

  const differPortal = makeLivePortal({
    overrides: {
      residents: [makePortalResident({ directoryCode: '001', name: 'ALICE', phone: '555-0100' })],
      systemMessage: {
        mode: 'Single Line',
        singleLineMessage: 'WELCOME',
        singleLineInstructions: 'ENTER CODE',
        eightLineMessages: ['DIFFERENT', '', '', ''],
        eightLineInstructions: ['', '', '', ''],
      },
    },
  });
  // Non-writable Single Line 8-line text difference refuses before any write as repair_in_portal.
  const differBlockers = cloudSendBlockers(base, base, differPortal, CAPTURED_VOCAB);
  assert.equal(
    differBlockers.some(
      (b) => b.code === 'SEND_UNSUPPORTED_DK_CLOUD' && /DoorKing website/i.test(b.message),
    ),
    true,
  );
  const differConflict = checkPortalConflicts({
    base,
    working: base,
    portal: differPortal,
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(differConflict?.recovery, 'repair_in_portal');
  assert.ok(differConflict?.conflicts.some((c) => c.fields.includes('displayLine1')));
});

test('U-5: default blank delete, refill, remove-code, and real access edits on both memory profiles', () => {
  for (const nonMemPlus of [false, true]) {
    const empty = makeEmptyBuffers(255);
    empty.names[0xfb] = nonMemPlus ? 0x00 : 0x01;
    const withDefaultBlank = cloneBuffers(empty);
    writeResidentEntry(withDefaultBlank, 0, {
      code: '005',
      name: '',
      noLevel: nonMemPlus,
      sec: 1,
      elev: 1,
    });
    const withPerson = cloneBuffers(empty);
    writeResidentEntry(withPerson, 0, {
      code: '005',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
    });
    const withEditedBlank = cloneBuffers(empty);
    writeResidentEntry(withEditedBlank, 0, { code: '005', name: '', sec: 5, elev: 1 });

    const sEmpty = projectBoardToCloudState(empty, decodeBoard(empty));
    const sBlank = projectBoardToCloudState(withDefaultBlank, decodeBoard(withDefaultBlank));
    const sPerson = projectBoardToCloudState(withPerson, decodeBoard(withPerson));
    const sEdited = projectBoardToCloudState(withEditedBlank, decodeBoard(withEditedBlank));
    const portal = makeLivePortal();

    assert.deepEqual(sBlank.blankAccess, {});
    assert.deepEqual(cloudSendBlockers(sPerson, sBlank, portal, CAPTURED_VOCAB), []);
    assert.deepEqual(cloudSendBlockers(sBlank, sPerson, portal, CAPTURED_VOCAB), []);
    assert.deepEqual(cloudSendBlockers(sBlank, sEmpty, portal, CAPTURED_VOCAB), []);
    assert.equal(
      hasCode(
        cloudSendBlockers(sBlank, sEdited, portal, CAPTURED_VOCAB),
        'CLOUD_BLANK_ACCESS_EDIT',
      ),
      true,
    );
    // Pre-existing non-default blank code is also refused at preview (O R-8).
    assert.equal(
      hasCode(
        cloudSendBlockers(sEdited, sEdited, portal, CAPTURED_VOCAB),
        'CLOUD_BLANK_ACCESS_EDIT',
      ),
      true,
    );
  }
});

test('U-8: turning Tracker off while relays 3-18 are in use is refused before writing', () => {
  const bBufs = applyBoardSettings(makeEmptyBuffers(255), { holdOpenRelay5: '10000000' });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
    tracker: { enabled: true, tracker1: false, tracker2: true },
  });
  const work = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
    tracker: { enabled: false, tracker1: false, tracker2: false },
  });
  const portal = makeLivePortal({
    trackerEnabled: true,
    tracker1Enabled: false,
    tracker2Enabled: true,
  });
  const blockers = cloudSendBlockers(base, work, portal, CAPTURED_VOCAB);
  assert.equal(hasCode(blockers, 'SEND_UNSUPPORTED_DK_CLOUD'), true);
  assert.ok(blockers.some((b) => /Turning Tracker 2 off/i.test(b.message)));

  const unused = makeEmptyBuffers(255);
  const uBase = projectBoardToCloudState(unused, decodeBoard(unused), {
    tracker: { enabled: true, tracker1: false, tracker2: true },
  });
  const uWork = projectBoardToCloudState(unused, decodeBoard(unused), {
    tracker: { enabled: false, tracker1: false, tracker2: false },
  });
  assert.deepEqual(cloudSendBlockers(uBase, uWork, portal, CAPTURED_VOCAB), []);
});

test('U-9: existing 48-char message differing from portal is overwrite conflict; new >27 edit refused', () => {
  const msg48 = 'M'.repeat(48);
  const bBufs = makeEmptyBuffers(255);
  bBufs.names.write(msg48, 0x114, 'latin1');
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const portal = makeLivePortal();
  const conflict = checkPortalConflicts({
    base,
    working: base,
    portal,
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(conflict?.recovery, 'overwrite');
  const plan = planCloudSteps(base, base, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
  assert.deepEqual(plan.blockers, []);
  const after = assertAndApplySteps(portal, plan.steps);
  assert.equal(after.systemMessage.singleLineMessage, msg48);

  const wBufs = cloneBuffers(bBufs);
  wBufs.names.write('N'.repeat(28).padEnd(48, ' '), 0x114, 'latin1');
  const work = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  assert.equal(
    hasCode(cloudSendBlockers(base, work, portal, CAPTURED_VOCAB), 'SEND_UNSUPPORTED_DK_CLOUD'),
    true,
  );
});

test('U-11: base-only owner hazards, blank portal row equality, deduped issues, empty replay, and preflight identity', () => {
  // Base-only out-of-range floor cleared in working must still be refused.
  const floorBase = makeEmptyBuffers(255);
  writeResidentEntry(floorBase, 0, { code: '001', name: 'ALICE', phone: '5550100', floor: 200 });
  const floorWork = makeEmptyBuffers(255);
  writeResidentEntry(floorWork, 0, { code: '001', name: 'ALICE', phone: '5550100' });
  const fb = projectBoardToCloudState(floorBase, decodeBoard(floorBase));
  const fw = projectBoardToCloudState(floorWork, decodeBoard(floorWork));
  assert.equal(
    hasCode(cloudSendBlockers(fb, fw, null, CAPTURED_VOCAB), 'CLOUD_FLOOR_UNSUPPORTED'),
    true,
  );

  // Deduplicated duplicate_code issues (N R-7).
  const dupBufs = makeEmptyBuffers(255);
  writeResidentEntry(dupBufs, 0, { code: '007', name: 'ONE', phone: '5550100' });
  writeResidentEntry(dupBufs, 1, { code: '007', name: 'TWO', phone: '5550200' });
  const dupState = projectBoardToCloudState(dupBufs, decodeBoard(dupBufs));
  assert.equal(
    dupState.directoryIssues.filter((i) => i.kind === 'duplicate_code' && i.directoryCode === '007')
      .length,
    1,
  );

  // Blank portal row equals absent board entry (O R-8).
  const emptyBufs = makeEmptyBuffers(255);
  const emptyState = projectBoardToCloudState(emptyBufs, decodeBoard(emptyBufs));
  const portalBlank = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '009',
          name: '',
          phone: '',
          entryCode: '',
          areaCode: '',
          floor: '',
          cards: [],
        }),
      ],
    },
  });
  assert.equal(
    checkPortalConflicts({
      base: emptyState,
      working: emptyState,
      portal: portalBlank,
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    }),
    null,
  );
  assert.deepEqual(
    planCloudSteps(emptyState, emptyState, portalBlank, { blankLevel: '1', vocab: CAPTURED_VOCAB })
      .steps,
    [],
  );

  // Empty plan with snapshot allows snapshot state (O R-6).
  assert.equal(
    checkPortalConflicts({
      base: emptyState,
      working: emptyState,
      portal: portalBlank,
      pendingReplay: {
        snapshot: portalBlank,
        stepPlan: [],
        evidence: { evidenceComplete: true, appliedSteps: [], applyCompleted: true },
      },
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    }),
    null,
  );

  // systemMemory / multipleSystems mismatch caught at preflight (O R-10).
  const idBufs = makeEmptyBuffers(255);
  idBufs.names[0x06] = 0x01; // multipleSystems = Yes
  Buffer.from('00f9e00182b0', 'hex').copy(idBufs.names, 0xbf); // 3000
  const idState = projectBoardToCloudState(idBufs, decodeBoard(idBufs));
  const idConflict = checkPortalConflicts({
    base: idState,
    working: idState,
    portal: makeLivePortal(),
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(idConflict?.recovery, 'repair_in_portal');
  assert.ok(idConflict?.conflicts.some((c) => c.fields.includes('multipleSystems')));
});

// --- 9. Wave 3 Round 3 regression tests (V-2, V-4, V-5, V-7, V-8, V-9, V-10, V-12) ---

test('V-2: interrupted Resident<->Vendor switch keeps portal notes on replan in both directions', () => {
  for (const direction of ['res_to_ven', 'ven_to_res'] as const) {
    const bBufs = makeEmptyBuffers(255);
    const wBufs = makeEmptyBuffers(255);
    const note = direction === 'res_to_ven' ? 'Gate dog on site' : 'Vendor callbox note';
    writeResidentEntry(bBufs, 0, {
      code: '010',
      name: 'PAT SWITCH',
      vendor: direction === 'ven_to_res',
      phone: direction === 'res_to_ven' ? '5550110' : undefined,
      sec: 1,
      elev: 1,
    });
    writeResidentEntry(wBufs, 0, {
      code: '010',
      name: 'PAT SWITCH',
      vendor: direction === 'res_to_ven',
      phone: direction === 'ven_to_res' ? '5550110' : undefined,
      sec: 1,
      elev: 1,
    });
    const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
    const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
    const portal = makeLivePortal({
      overrides:
        direction === 'res_to_ven'
          ? {
              residents: [
                makePortalResident({
                  directoryCode: '010',
                  name: 'PAT SWITCH',
                  phone: '555-0110',
                  notes: note,
                }),
              ],
            }
          : {
              vendors: [
                makePortalVendor({ directoryCode: '010', name: 'PAT SWITCH', notes: note }),
              ],
            },
    });
    const initialPlan = planCloudSteps(base, working, portal, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.deepEqual(initialPlan.blockers, []);
    const delStep = initialPlan.steps.find(
      (s) => s.kind === (direction === 'res_to_ven' ? 'delete_resident' : 'delete_vendor'),
    );
    assert.ok(delStep);
    const afterDelete = applyStepToPortal(portal, delStep);
    const carried = carryNotes(portal, null);
    assert.equal(carried.owners['010'], note);

    const retryPlan = planCloudSteps(base, working, afterDelete, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      carriedNotes: carried,
      cardNotesLoaded: true,
    });
    assert.deepEqual(retryPlan.blockers, []);
    const addStep = retryPlan.steps.find(
      (s) => s.kind === (direction === 'res_to_ven' ? 'add_vendor' : 'add_resident'),
    );
    assert.ok(addStep && (addStep.kind === 'add_vendor' || addStep.kind === 'add_resident'));
    assert.equal(addStep.data.notes, note);
    const completed = assertAndApplySteps(afterDelete, retryPlan.steps);
    const finalRow =
      direction === 'res_to_ven'
        ? completed.vendors.find((v) => v.directoryCode === '010')
        : completed.residents.find((r) => r.directoryCode === '010');
    assert.equal(finalRow?.notes, note);
  }
});

test('V-4: MemPLUS unset (0xFF) person refused naming them; blank portal level never reads as 01', () => {
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, { code: '004', name: 'UNSET PAT', phone: '5550104', noLevel: true });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const blockers = cloudSendBlockers(base, base, makeLivePortal(), CAPTURED_VOCAB);
  const unsetBlocker = blockers.find((b) => b.code === 'CLOUD_UNSET_ACCESS_UNSUPPORTED');
  assert.ok(unsetBlocker);
  assert.equal(unsetBlocker.message.includes('UNSET PAT'), false, 'AA-9: no name in blocker');
  assert.match(unsetBlocker.message, /004/, 'BB-10: directory code identifies the entry');
  assert.match(unsetBlocker.message, /unset access/i);

  assert.equal(isAccessTupleRepresentable({ securityLevel: '1', elevatorRef: '1' }, '', ''), false);
  assert.equal(isAccessTupleRepresentable({ securityLevel: '', elevatorRef: '' }, '', ''), true);
  assert.equal(
    isAccessTupleRepresentable({ securityLevel: '1', elevatorRef: '1' }, '0', '1'),
    true,
  );

  // Blank portal level stays '' (never '1') in projection and conflicts with board level '1'.
  const memBufs = makeEmptyBuffers(255);
  writeResidentEntry(memBufs, 0, { code: '001', name: 'ALICE', phone: '5550100', sec: 1, elev: 1 });
  const memState = projectBoardToCloudState(memBufs, decodeBoard(memBufs));
  const portalBlankLevel = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'ALICE',
          phone: '555-0100',
          securityLevel: '',
          elevatorRefno: '1',
        }),
      ],
    },
  });
  const cmp = checkPortalConflicts({
    base: memState,
    working: memState,
    portal: portalBlankLevel,
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(cmp?.recovery, 'overwrite');
  assert.ok(
    cmp?.conflicts.some((c) => c.directoryCode === '001' && c.fields.includes('securityLevel')),
  );
});

test('V-5: board-to-board check-pull catches changed vendor phone and area code bytes; portal surface ignores them', () => {
  const bBufs = makeEmptyBuffers(255);
  for (const field of GATE_SETTING_FIELDS) {
    if (/^sec\d+tz\d(Relays|Floors)$/.test(field.key)) {
      bBufs.names.fill(0, field.offset, field.offset + field.type.size);
    }
  }
  writeResidentEntry(bBufs, 0, { code: '001', name: 'ALICE', phone: '5550100', sec: 1, elev: 1 });
  writeResidentEntry(bBufs, 1, { code: '900', name: 'VENDOR ONE', vendor: true, sec: 1, elev: 1 });
  const areaOff = namesLayout(bBufs.names, 255).areaCodeOffset;
  Buffer.from('f212', 'hex').copy(bBufs.names, areaOff);
  const pulledBufs = cloneBuffers(bBufs);
  // Copy resident phone bytes and area code index 0 into vendor 900's phone record.
  pulledBufs.phone[1 * 10 + 2] = 0x00;
  pulledBufs.phone.copy(pulledBufs.phone, 1 * 10 + 3, 0 * 10 + 3, 0 * 10 + 6);
  const rt = series30Adapter.directory.checkRoundTrip(buffersToFiles(pulledBufs), 255);
  assert.equal(rt.ok, true, JSON.stringify(rt.problems));

  const pullRes = verifyCloudSend({
    pulledFiles: buffersToFiles(pulledBufs),
    frozenWorkingFiles: buffersToFiles(bBufs),
    frozenWorkingMode: 255,
    decodeWorking: decodeS30,
    modeEvidence: (files) => series30Adapter.directory.modeEvidence?.(files) ?? null,
    checkRoundTrip: (files, mode) => series30Adapter.directory.checkRoundTrip(files, mode),
  });
  assert.equal(pullRes.ok, false);
  assert.equal(pullRes.reason, 'state_mismatch');
  const venConflict = pullRes.conflicts.find((c) => c.directoryCode === '900');
  assert.ok(venConflict?.fields.includes('phone'));
  assert.ok(venConflict?.fields.includes('areaCode'));

  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const pulled = projectBoardToCloudState(pulledBufs, decodeBoard(pulledBufs));
  assert.deepEqual(
    diffDirectoryEntry(base.entries['900'], pulled.entries['900'], { surface: 'portal' }),
    [],
  );
});

test('V-7 and V-10: cloudPortalSendBlockers owns differing 8-line text and absent edits with change records', () => {
  const bBufs = makeEmptyBuffers(255);
  writeDisplayLines(bBufs, ['LINE 1', 'LINE 2']);
  const wBufs = applyBoardSettings(cloneBuffers(bBufs), { facilityCode1: '12' });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const work = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const portal = makeLivePortal({
    overrides: {
      systemMessage: {
        mode: 'Single Line',
        singleLineMessage: 'WELCOME',
        singleLineInstructions: 'ENTER CODE',
        eightLineMessages: ['OTHER TEXT', '', '', ''],
        eightLineInstructions: ['', '', '', ''],
      },
    },
  });
  portal.facilityCodes.codes = portal.facilityCodes.codes.filter((c) => c.index !== 1);

  const blockers = cloudPortalSendBlockers(base, work, portal, CAPTURED_VOCAB);
  const absent = blockers.find((b) => b.message.includes('facilityCode1'));
  assert.ok(absent);
  assert.match(absent.message, /Undo this change/);
  assert.equal(absent.change?.key, 'setting:facilityCode1');
  assert.equal(absent.change?.fields[0]?.to, 'set');
  // Differing Single Line 8-line text refuses before any write with a DoorKing website repair message.
  assert.equal(
    blockers.some((b) => /mapping is not confirmed/i.test(b.message)),
    false,
  );
  assert.equal(
    blockers.some(
      (b) => b.code === 'SEND_UNSUPPORTED_DK_CLOUD' && /DoorKing website/i.test(b.message),
    ),
    true,
  );
  const conflict = checkPortalConflicts({
    base,
    working: work,
    portal,
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(conflict?.recovery, 'repair_in_portal');
  assert.ok(conflict?.conflicts.some((c) => c.fields.includes('displayLine1')));
});

test('PORTAL_LABELS holds captured memory labels; empty, unknown, or unset memory labels are refused', () => {
  assert.deepEqual(PORTAL_LABELS.memory, {
    '25': '25',
    '75': '75',
    '125': '125',
    '250': '250',
    '500': '500',
    '1000': '1000',
    '2000': '2000',
    '3000': '3000',
  });
  const bBufs = makeEmptyBuffers(255);
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  for (const badMemory of ['', '3,000 Numbers', '9999']) {
    const portal = makeLivePortal({ memoryLabel: badMemory });
    const conflict = checkPortalConflicts({
      base,
      working: base,
      portal,
      blankLevel: '1',
      vocab: PORTAL_LABELS,
    });
    assert.equal(conflict?.recovery, 'repair_in_portal', `memory="${badMemory}"`);
    assert.ok(conflict?.conflicts.some((c) => c.fields.includes('systemMemory')));
  }
  const unsetMemoryVocab: PortalVocabulary = {
    ...PORTAL_LABELS,
    memory: { '1000': null, '2000': null, '3000': null },
  };
  const unsetConflict = checkPortalConflicts({
    base,
    working: base,
    portal: makeLivePortal({ memoryLabel: '3000' }),
    blankLevel: '1',
    vocab: unsetMemoryVocab,
  });
  assert.equal(unsetConflict?.recovery, 'repair_in_portal');
  assert.ok(unsetConflict?.conflicts.some((c) => c.fields.includes('systemMemory')));
});

test('V-9: relays 3-18 checked against target Tracker state; Tracker enables before relay writes', () => {
  // Using relay 5 while Tracker is already off MUST be refused.
  const usedBufs = applyBoardSettings(makeEmptyBuffers(255), { holdOpenRelay5: '10000000' });
  const usedOff = projectBoardToCloudState(usedBufs, decodeBoard(usedBufs), {
    tracker: { enabled: false, tracker1: false, tracker2: false },
  });
  const portalOff = makeLivePortal({ trackerEnabled: false });
  assert.equal(
    hasCode(
      cloudPortalSendBlockers(usedOff, usedOff, portalOff, CAPTURED_VOCAB),
      'SEND_UNSUPPORTED_DK_CLOUD',
    ),
    true,
  );

  // Clearing relay 5 AND turning Tracker off in one send succeeds (Tracker 2 alone).
  const clearedBufs = applyBoardSettings(makeEmptyBuffers(255), { holdOpenRelay5: '00000000' });
  const usedOn = projectBoardToCloudState(usedBufs, decodeBoard(usedBufs), {
    tracker: { enabled: true, tracker1: false, tracker2: true },
  });
  const clearedOff = projectBoardToCloudState(clearedBufs, decodeBoard(clearedBufs), {
    tracker: { enabled: false, tracker1: false, tracker2: false },
  });
  const portalOn = makeLivePortal({
    trackerEnabled: true,
    tracker1Enabled: false,
    tracker2Enabled: true,
  });
  if (portalOn.holdOpen[0]) portalOn.holdOpen[0].relays[5] = true;
  assert.deepEqual(cloudPortalSendBlockers(usedOn, clearedOff, portalOn, CAPTURED_VOCAB), []);

  // Turning Tracker ON while enabling relay 5 orders Tracker enable BEFORE holdOpen.
  const cleanOff = projectBoardToCloudState(clearedBufs, decodeBoard(clearedBufs), {
    tracker: { enabled: false, tracker1: false, tracker2: false },
  });
  const usedT2Bufs = applyBoardSettings(cloneBuffers(usedBufs), { relay2Time: '0' });
  const usedOnT2 = projectBoardToCloudState(usedT2Bufs, decodeBoard(usedT2Bufs), {
    tracker: { enabled: true, tracker1: false, tracker2: true },
  });
  const planOn = planCloudSteps(cleanOff, usedOnT2, portalOff, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(planOn.blockers, []);
  const iTracker = planOn.steps.findIndex(
    (s) => s.kind === 'update_relays' && s.options?.tracker2Enabled === true,
  );
  const iHold = planOn.steps.findIndex((s) => s.kind === 'update_hold_open');
  assert.ok(
    iTracker >= 0 && iHold >= 0 && iTracker < iHold,
    JSON.stringify(planOn.steps.map((s) => s.stepId)),
  );
});

test('V-12: blank names entry without phone record or 0xFF is absent; non-default blank portal row requires repair', () => {
  // Blank MemPLUS names entry with no phone record is absent (not blankAccess).
  const noPhoneBufs = makeEmptyBuffers(255);
  const dirStart = 0xf80;
  noPhoneBufs.names.write(' '.repeat(15), dirStart, 'latin1');
  noPhoneBufs.names[dirStart + 15] = 0x00;
  noPhoneBufs.names.write(' 003', dirStart + 16, 'latin1');
  const noPhoneState = projectBoardToCloudState(noPhoneBufs, decodeBoard(noPhoneBufs));
  assert.deepEqual(noPhoneState.blankAccess, {});
  assert.deepEqual(
    cloudPortalSendBlockers(noPhoneState, noPhoneState, makeLivePortal(), CAPTURED_VOCAB),
    [],
  );

  // Blank portal row with real non-default level 23 / elev 7 is refused with repair_in_portal.
  const portalNonDefault = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '009',
          name: '',
          areaCode: '',
          phone: '',
          entryCode: '',
          floor: '',
          securityLevel: '23',
          elevatorRefno: '7',
          cards: [],
        }),
      ],
    },
  });
  const conflict = checkPortalConflicts({
    base: noPhoneState,
    working: noPhoneState,
    portal: portalNonDefault,
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(conflict?.recovery, 'repair_in_portal');
  assert.ok(conflict?.conflicts.some((c) => c.fields.includes('blankAccess')));
});

// --- 10. Wave 3 Round 4 model tests (M-2, M-3, M-4) & X-9 ---

test('M-2 (Y-1, Y-2): seeded walk keeps owner and card notes across interruptions, target changes, tab switches, and card moves', () => {
  // Independent test-side directory simulator (does NOT call applyStepToPortal).
  interface SimOwner {
    tab: 'resident' | 'vendor';
    code: string;
    name: string;
    phone: string;
    notes: string;
    cards: Array<{ device: string; notes: string }>;
  }
  const simApply = (portal: PortalContent, steps: readonly CloudStep[]): PortalContent => {
    const owners = new Map<string, SimOwner>();
    for (const r of portal.residents) {
      owners.set(`resident:${r.directoryCode}`, {
        tab: 'resident',
        code: r.directoryCode,
        name: r.name,
        phone: r.phone,
        notes: r.notes,
        cards: r.cards.map((c) => ({ device: c.device, notes: c.notes ?? '' })),
      });
    }
    for (const v of portal.vendors) {
      owners.set(`vendor:${v.directoryCode}`, {
        tab: 'vendor',
        code: v.directoryCode,
        name: v.name,
        phone: '',
        notes: v.notes,
        cards: v.cards.map((c) => ({ device: c.device, notes: c.notes ?? '' })),
      });
    }
    const next = structuredClone(portal);
    for (const step of steps) {
      if (step.kind === 'delete_device') {
        const o = owners.get(`${step.tab}:${step.directoryCode}`);
        assert.ok(o, `sim missing owner ${step.directoryCode}`);
        const idx = o.cards.findIndex((c) => c.device === step.device);
        assert.ok(idx >= 0, `sim missing card ${step.device}`);
        o.cards.splice(idx, 1);
      } else if (step.kind === 'add_device') {
        const o = owners.get(`${step.tab}:${step.directoryCode}`);
        assert.ok(o, `sim missing owner ${step.directoryCode}`);
        o.cards.push({ device: step.data.device, notes: step.data.notes ?? '' });
      } else if (step.kind === 'delete_resident') {
        assert.ok(owners.delete(`resident:${step.directoryCode}`));
      } else if (step.kind === 'delete_vendor') {
        assert.ok(owners.delete(`vendor:${step.directoryCode}`));
      } else if (step.kind === 'add_resident') {
        const code = step.data.directoryCode ?? '';
        owners.set(`resident:${code}`, {
          tab: 'resident',
          code,
          name: step.data.name ?? '',
          phone: step.data.phone ?? '',
          notes: step.data.notes ?? '',
          cards: [],
        });
      } else if (step.kind === 'add_vendor') {
        const code = step.data.directoryCode ?? '';
        owners.set(`vendor:${code}`, {
          tab: 'vendor',
          code,
          name: step.data.name ?? '',
          phone: '',
          notes: step.data.notes ?? '',
          cards: [],
        });
      } else if (step.kind === 'update_resident') {
        const o = owners.get(`resident:${step.directoryCode}`);
        assert.ok(o);
        if (step.data.name !== undefined) o.name = step.data.name;
        if (step.data.phone !== undefined) o.phone = step.data.phone;
        if (step.data.notes !== undefined) o.notes = step.data.notes;
      } else if (step.kind === 'update_vendor') {
        const o = owners.get(`vendor:${step.directoryCode}`);
        assert.ok(o);
        if (step.data.name !== undefined) o.name = step.data.name;
        if (step.data.notes !== undefined) o.notes = step.data.notes;
      } else if (step.kind === 'update_system_info' && step.data.talkTime !== undefined) {
        next.systemInfo.talkTime = step.data.talkTime;
      }
    }
    next.residents = [];
    next.vendors = [];
    for (const o of owners.values()) {
      if (o.tab === 'resident') {
        next.residents.push(
          makePortalResident({
            directoryCode: o.code,
            name: o.name,
            phone: o.phone,
            notes: o.notes,
            cards: o.cards.map((c) => ({ device: c.device, notes: c.notes })),
          }),
        );
      } else {
        next.vendors.push(
          makePortalVendor({
            directoryCode: o.code,
            name: o.name,
            notes: o.notes,
            cards: o.cards.map((c) => ({ device: c.device, notes: c.notes })),
          }),
        );
      }
    }
    return next;
  };

  // Fixed-seed deterministic PRNG.
  let seed = 0x51a7beef;
  const rand = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed;
  };

  // Desired target configurations for owner 010 and owner 011 holding card 00110 and 00220.
  const OWNER_010_NOTE = 'Owner 010 gate note';
  const OWNER_011_NOTE = 'Owner 011 gate note';
  const CARD_110_NOTE = 'Card 110 fob note';
  const CARD_220_NOTE = 'Card 220 truck note';

  type TargetKind = 'res_010_with_110' | 'ven_010_with_110' | 'omit_010' | 'move_110_to_011';
  const TARGETS: readonly TargetKind[] = [
    'res_010_with_110',
    'ven_010_with_110',
    'omit_010',
    'move_110_to_011',
  ];
  const buildWorking = (kind: TargetKind, talkTime: string) => {
    const bufs = applyBoardSettings(makeEmptyBuffers(255), { talkTime });
    if (kind === 'res_010_with_110') {
      writeResidentEntry(bufs, 0, {
        code: '010',
        name: 'PAT TEN',
        phone: '5550110',
        cards: [110],
      });
      writeResidentEntry(bufs, 1, {
        code: '011',
        name: 'SAM ELEVEN',
        phone: '5550111',
        cards: [220],
      });
    } else if (kind === 'ven_010_with_110') {
      writeResidentEntry(bufs, 0, { code: '010', name: 'PAT TEN', vendor: true, cards: [110] });
      writeResidentEntry(bufs, 1, {
        code: '011',
        name: 'SAM ELEVEN',
        phone: '5550111',
        cards: [220],
      });
    } else if (kind === 'omit_010') {
      writeResidentEntry(bufs, 0, {
        code: '011',
        name: 'SAM ELEVEN',
        phone: '5550111',
        cards: [220],
      });
    } else {
      writeResidentEntry(bufs, 0, { code: '010', name: 'PAT TEN', phone: '5550110' });
      writeResidentEntry(bufs, 1, {
        code: '011',
        name: 'SAM ELEVEN',
        phone: '5550111',
        cards: [110, 220],
      });
    }
    return projectBoardToCloudState(bufs, decodeBoard(bufs));
  };

  for (let trial = 0; trial < 40; trial++) {
    const startPortal = makeLivePortal({
      overrides: {
        residents: [
          makePortalResident({
            directoryCode: '010',
            name: 'PAT TEN',
            phone: '555-0110',
            notes: OWNER_010_NOTE,
            cards: [{ device: '00110', notes: CARD_110_NOTE }],
          }),
          makePortalResident({
            directoryCode: '011',
            name: 'SAM ELEVEN',
            phone: '555-0111',
            notes: OWNER_011_NOTE,
            cards: [{ device: '00220', notes: CARD_220_NOTE }],
          }),
        ],
      },
    });
    const base = buildWorking('res_010_with_110', '1:00');
    let livePortal = startPortal;
    let carried: CarriedNotes | null = null;
    // Perform 1..3 interrupted attempts with changing targets, then finish.
    const interruptions = 1 + (rand() % 3);
    for (let step = 0; step < interruptions; step++) {
      const target = TARGETS[rand() % TARGETS.length] ?? 'ven_010_with_110';
      const working = buildWorking(target, step % 2 === 0 ? '2:00' : '1:00');
      carried = carryNotes(livePortal, carried);
      const plan = planCloudSteps(base, working, livePortal, {
        blankLevel: '1',
        vocab: CAPTURED_VOCAB,
        carriedNotes: carried,
        cardNotesLoaded: true,
      });
      assert.deepEqual(plan.blockers, [], `trial ${trial} step ${step} (${target})`);
      if (plan.steps.length === 0) continue;
      // Stop anywhere (0 .. length-1).
      const stopAt = rand() % plan.steps.length;
      livePortal = simApply(livePortal, plan.steps.slice(0, stopAt));
    }

    // Final send finishes cleanly to either ven_010_with_110 or move_110_to_011.
    const finalTarget: TargetKind = trial % 2 === 0 ? 'ven_010_with_110' : 'move_110_to_011';
    const finalWorking = buildWorking(finalTarget, '1:00');
    carried = carryNotes(livePortal, carried);
    // Also exercise removing the saved Tracker preference between sends (AA-7).
    const resolvedTracker = resolveTrackerTarget({
      saved: null,
      proven: base.tracker,
      beforeChain: { enabled: false, tracker1: false, tracker2: false },
      live: {
        enabled: livePortal.systemInfo.trackerEnabled,
        tracker1: livePortal.relaysConfig.tracker1Enabled,
        tracker2: livePortal.relaysConfig.tracker2Enabled,
      },
    });
    const finalPlan = planCloudSteps(base, finalWorking, livePortal, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      carriedNotes: carried,
      cardNotesLoaded: true,
      trackerTarget: resolvedTracker.value,
    });
    assert.deepEqual(finalPlan.blockers, [], `trial ${trial} final (${finalTarget})`);
    const finalPortal = simApply(livePortal, finalPlan.steps);

    const owner010 =
      finalTarget === 'ven_010_with_110'
        ? finalPortal.vendors.find((v) => v.directoryCode === '010')
        : finalPortal.residents.find((r) => r.directoryCode === '010');
    const owner011 = finalPortal.residents.find((r) => r.directoryCode === '011');
    assert.ok(owner010, `trial ${trial}: owner 010 missing`);
    assert.ok(owner011, `trial ${trial}: owner 011 missing`);
    assert.equal(owner010.notes, OWNER_010_NOTE, `trial ${trial}: owner 010 note lost`);
    assert.equal(owner011.notes, OWNER_011_NOTE, `trial ${trial}: owner 011 note lost`);
    const card110Owner = finalTarget === 'ven_010_with_110' ? owner010 : owner011;
    assert.equal(
      card110Owner.cards.find((c) => c.device === '00110')?.notes,
      CARD_110_NOTE,
      `trial ${trial}: card 110 note lost`,
    );
    assert.equal(
      owner011.cards.find((c) => c.device === '00220')?.notes,
      CARD_220_NOTE,
      `trial ${trial}: card 220 note lost`,
    );
  }

  // Live owner and live non-null card note always win over stale carried notes.
  const bBufs = makeEmptyBuffers(255);
  const wBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, { code: '010', name: 'OLD', vendor: true, sec: 1, elev: 1 });
  writeResidentEntry(wBufs, 0, { code: '010', name: 'NEW', vendor: true, sec: 1, elev: 1 });
  const livePortal = makeLivePortal({
    overrides: {
      vendors: [
        makePortalVendor({
          directoryCode: '010',
          name: 'OLD',
          notes: 'Live note wins',
          cards: [],
        }),
      ],
    },
  });
  const livePlan = planCloudSteps(
    projectBoardToCloudState(bBufs, decodeBoard(bBufs)),
    projectBoardToCloudState(wBufs, decodeBoard(wBufs)),
    livePortal,
    {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      carriedNotes: { owners: { '010': 'Stale note' }, devices: {} },
      cardNotesLoaded: true,
    },
  );
  const afterLive = assertAndApplySteps(livePortal, livePlan.steps);
  assert.equal(afterLive.vendors.find((v) => v.directoryCode === '010')?.notes, 'Live note wins');
});

// Independent test-side portal form simulator (does not call applyStepToPortal).
function simApplySteps(initial: PortalContent, steps: readonly CloudStep[]): PortalContent {
  let p = initial;
  for (const step of steps) {
    const digitsText = p.systemInfo.digitsInDirCode.trim();
    const pad = /^[1-4]$/.test(digitsText) ? Number(digitsText) : 3;
    const norm = (c: string) => normalizeDirectoryCode(c, pad);
    switch (step.kind) {
      case 'delete_resident':
        p = {
          ...p,
          residents: p.residents.filter((r) => norm(r.directoryCode) !== norm(step.directoryCode)),
        };
        break;
      case 'delete_vendor':
        p = {
          ...p,
          vendors: p.vendors.filter((v) => norm(v.directoryCode) !== norm(step.directoryCode)),
        };
        break;
      case 'add_resident':
        p = {
          ...p,
          residents: [
            ...p.residents,
            {
              id: `portal-${step.stepId}`,
              name: step.data.name ?? '',
              hide: step.data.hide ?? false,
              areaCode: step.data.areaCode ?? '',
              phone: step.data.phone ?? '',
              directoryCode: step.data.directoryCode ?? '',
              entryCode: step.data.entryCode ?? '',
              securityLevel: step.data.securityLevel ?? '01',
              deviceType: 'Card',
              device: '',
              multiDevice: '',
              floor: '',
              elevatorRefno: step.data.elevatorRefno ?? '',
              notes: step.data.notes ?? '',
              extraDevices: '',
              cards: [],
            },
          ],
        };
        break;
      case 'add_vendor':
        p = {
          ...p,
          vendors: [
            ...p.vendors,
            {
              id: `portal-${step.stepId}`,
              name: step.data.name ?? '',
              directoryCode: step.data.directoryCode ?? '',
              entryCode: step.data.entryCode ?? '',
              securityLevel: step.data.securityLevel ?? '01',
              deviceType: 'Card',
              device: '',
              multiDevice: '',
              floor: '',
              elevatorRefno: step.data.elevatorRefno ?? '',
              notes: step.data.notes ?? '',
              extraDevices: '',
              cards: [],
            },
          ],
        };
        break;
      case 'update_resident': {
        const t = norm(step.directoryCode);
        p = {
          ...p,
          residents: p.residents.map((r) =>
            norm(r.directoryCode) !== t
              ? r
              : {
                  ...r,
                  ...(step.data.name !== undefined ? { name: step.data.name } : {}),
                  ...(step.data.hide !== undefined ? { hide: step.data.hide } : {}),
                  ...(step.data.areaCode !== undefined ? { areaCode: step.data.areaCode } : {}),
                  ...(step.data.phone !== undefined ? { phone: step.data.phone } : {}),
                  ...(step.data.entryCode !== undefined ? { entryCode: step.data.entryCode } : {}),
                  ...(step.data.securityLevel !== undefined
                    ? { securityLevel: step.data.securityLevel }
                    : {}),
                  ...(step.data.elevatorRefno !== undefined
                    ? { elevatorRefno: step.data.elevatorRefno }
                    : {}),
                  ...(step.data.notes !== undefined ? { notes: step.data.notes } : {}),
                },
          ),
        };
        break;
      }
      case 'update_vendor': {
        const t = norm(step.directoryCode);
        p = {
          ...p,
          vendors: p.vendors.map((v) =>
            norm(v.directoryCode) !== t
              ? v
              : {
                  ...v,
                  ...(step.data.name !== undefined ? { name: step.data.name } : {}),
                  ...(step.data.entryCode !== undefined ? { entryCode: step.data.entryCode } : {}),
                  ...(step.data.securityLevel !== undefined
                    ? { securityLevel: step.data.securityLevel }
                    : {}),
                  ...(step.data.elevatorRefno !== undefined
                    ? { elevatorRefno: step.data.elevatorRefno }
                    : {}),
                  ...(step.data.notes !== undefined ? { notes: step.data.notes } : {}),
                },
          ),
        };
        break;
      }
      case 'delete_device': {
        const t = norm(step.directoryCode);
        const drop = (cards: PortalContent['residents'][number]['cards']) => {
          const idx = cards.findIndex((c) => c.device === step.device);
          return idx >= 0 ? cards.filter((_, i) => i !== idx) : cards;
        };
        p =
          step.tab === 'resident'
            ? {
                ...p,
                residents: p.residents.map((r) =>
                  norm(r.directoryCode) === t ? { ...r, cards: drop(r.cards) } : r,
                ),
              }
            : {
                ...p,
                vendors: p.vendors.map((v) =>
                  norm(v.directoryCode) === t ? { ...v, cards: drop(v.cards) } : v,
                ),
              };
        break;
      }
      case 'add_device': {
        const t = norm(step.directoryCode);
        const card = { device: step.data.device, notes: step.data.notes ?? '' };
        p =
          step.tab === 'resident'
            ? {
                ...p,
                residents: p.residents.map((r) =>
                  norm(r.directoryCode) === t ? { ...r, cards: [...r.cards, card] } : r,
                ),
              }
            : {
                ...p,
                vendors: p.vendors.map((v) =>
                  norm(v.directoryCode) === t ? { ...v, cards: [...v.cards, card] } : v,
                ),
              };
        break;
      }
      case 'update_system_info': {
        const { relays, ...scalars } = step.data;
        const nextRelays = p.systemInfo.relays.map((r) => {
          const patch = relays?.find((x) => x.relayIndex === r.relayIndex);
          return patch ? { ...r, ...patch } : r;
        });
        const nextSys = { ...p.systemInfo, ...scalars, relays: nextRelays };
        let nextRc = p.relaysConfig;
        if (!p.systemInfo.trackerEnabled && nextSys.trackerEnabled) {
          nextRc = { ...nextRc, tracker1Available: true, tracker2Available: true };
        } else if (p.systemInfo.trackerEnabled && !nextSys.trackerEnabled) {
          nextRc = {
            ...nextRc,
            tracker1Available: false,
            tracker2Available: false,
            tracker1Enabled: false,
            tracker2Enabled: false,
            relays: nextRc.relays.filter((r) => r.index <= 2),
          };
        }
        p = { ...p, systemInfo: nextSys, relaysConfig: nextRc };
        break;
      }
      case 'update_relays': {
        let relays = p.relaysConfig.relays.map((r) => ({ ...r }));
        let t1 = p.relaysConfig.tracker1Enabled;
        let t2 = p.relaysConfig.tracker2Enabled;
        const addRange = (start: number, end: number, desc: string) => {
          for (let i = start; i <= end; i++) {
            if (!relays.some((r) => r.index === i)) {
              relays.push({
                index: i,
                header: String(i),
                holdOpen: false,
                description: desc,
                time: '',
              });
            }
          }
          relays.sort((a, b) => a.index - b.index);
        };
        const toggleTracker = (
          next: boolean | undefined,
          prev: boolean,
          baseIdx: number,
          start: number,
          end: number,
          desc: string,
        ): boolean => {
          if (next === undefined) return prev;
          if (next && !prev) {
            const baseRelay = relays.find((r) => r.index === baseIdx);
            if (baseRelay) baseRelay.time = '00';
            addRange(start, end, desc);
          } else if (!next && prev) {
            relays = relays.filter((r) => r.index < start || r.index > end);
          }
          return next;
        };
        t1 = toggleTracker(step.options?.tracker1Enabled, t1, 1, 11, 18, 'Tracker 1 Relay');
        t2 = toggleTracker(step.options?.tracker2Enabled, t2, 2, 3, 10, 'Tracker 2 Relay');
        for (const patch of step.relays) {
          const row = relays.find((r) => r.index === patch.index);
          if (!row) throw new Error(`sim: relay ${patch.index} missing`);
          if (patch.time !== undefined) row.time = patch.time;
          if (patch.holdOpen !== undefined) row.holdOpen = patch.holdOpen;
          if (patch.description !== undefined) row.description = patch.description;
        }
        p = {
          ...p,
          relaysConfig: { ...p.relaysConfig, relays, tracker1Enabled: t1, tracker2Enabled: t2 },
        };
        break;
      }
      case 'update_holidays': {
        const flipped =
          p.holidays.holidaysForSecurityLevels !== step.config.holidaysForSecurityLevels;
        const isHol = step.config.holidaysForSecurityLevels;
        const securityLevels = flipped
          ? Object.fromEntries(
              Object.entries(p.securityLevels).map(([k, cfg]) => [
                k,
                cfg.timeZone === 4
                  ? { ...cfg, timeZoneLabel: isHol ? 'HOL' : 'TZ4', isHolidayMode: isHol }
                  : cfg,
              ]),
            )
          : p.securityLevels;
        p = { ...p, holidays: structuredClone(step.config), securityLevels };
        break;
      }
      case 'update_security_level': {
        const key = `${step.config.level}:${step.config.timeZone}`;
        const prev = p.securityLevels[key];
        if (!prev) throw new Error(`sim: sec ${key} missing`);
        p = {
          ...p,
          securityLevels: {
            ...p.securityLevels,
            [key]: {
              ...prev,
              description: step.config.description,
              beginTime: step.config.beginTime,
              endTime: step.config.endTime,
              days: structuredClone(step.config.days),
              relays: { ...step.config.relays },
              floors: structuredClone(step.config.floors),
            },
          },
        };
        break;
      }
      case 'update_hold_open':
        p = {
          ...p,
          holdOpen: p.holdOpen.map((s) =>
            s.slot === step.slot.slot ? structuredClone(step.slot) : s,
          ),
        };
        break;
      case 'update_facility_codes':
        p = { ...p, facilityCodes: structuredClone(step.config) };
        break;
      case 'update_elevator_references':
        p = { ...p, elevatorReferences: structuredClone(step.references) };
        break;
      case 'update_relay_elevator':
        p = { ...p, relayElevator: structuredClone(step.config) };
        break;
      case 'update_anti_pass_back':
        p = {
          ...p,
          antiPassBack: {
            ...structuredClone(step.config),
            modeOptions: [...p.antiPassBack.modeOptions],
            recordFacilityCounterEveryOptions: [
              ...p.antiPassBack.recordFacilityCounterEveryOptions,
            ],
          },
        };
        break;
      case 'update_system_message':
        p = {
          ...p,
          systemMessage: {
            ...p.systemMessage,
            ...(step.config.mode === 'Single Line'
              ? {
                  ...(step.config.singleLineMessage !== undefined
                    ? { singleLineMessage: step.config.singleLineMessage }
                    : {}),
                  ...(step.config.singleLineInstructions !== undefined
                    ? { singleLineInstructions: step.config.singleLineInstructions }
                    : {}),
                }
              : {
                  ...(step.config.eightLineMessages !== undefined
                    ? {
                        eightLineMessages: [...step.config.eightLineMessages] as [
                          string,
                          string,
                          string,
                          string,
                        ],
                      }
                    : {}),
                  ...(step.config.eightLineInstructions !== undefined
                    ? {
                        eightLineInstructions: [...step.config.eightLineInstructions] as [
                          string,
                          string,
                          string,
                          string,
                        ],
                      }
                    : {}),
                }),
          },
        };
        break;
    }
  }
  return p;
}

test('M-3 (X-4): every emitted step obeys active Tracker state over all on/off/swap combinations and relay screens', () => {
  // Independent test-side Tracker-state model (no production helpers).
  interface TState {
    master: boolean;
    t1: boolean;
    t2: boolean;
  }
  const ALL_STATES: readonly TState[] = [
    { master: false, t1: false, t2: false },
    { master: true, t1: false, t2: false },
    { master: true, t1: false, t2: true },
    { master: true, t1: true, t2: false },
    { master: true, t1: true, t2: true },
  ];
  const checkRelayMap = (map: Record<number, boolean>, state: TState, label: string): void => {
    for (const [k, on] of Object.entries(map)) {
      if (!on) continue;
      const r = Number(k);
      if (r >= 3 && r <= 10) {
        assert.equal(
          state.master && state.t2,
          true,
          `${label}: relay ${r} needs master+t2, got ${JSON.stringify(state)}`,
        );
      } else if (r >= 11 && r <= 18) {
        assert.equal(
          state.master && state.t1,
          true,
          `${label}: relay ${r} needs master+t1, got ${JSON.stringify(state)}`,
        );
      }
    }
  };
  const checkSteps = (steps: readonly CloudStep[], initial: TState, trace: string): void => {
    const state: TState = { ...initial };
    let seenTz4 = false;
    for (const step of steps) {
      const label = `${trace} [${step.stepId}]`;
      if (step.kind === 'update_system_info' && step.data.trackerEnabled !== undefined) {
        state.master = step.data.trackerEnabled;
        if (!state.master) {
          state.t1 = false;
          state.t2 = false;
        }
      } else if (step.kind === 'update_relays') {
        if (step.options) {
          assert.equal(
            step.options.tracker1Enabled,
            undefined,
            `${label}: api must never emit tracker1Enabled`,
          );
          assert.equal(
            step.options.tracker2Enabled,
            true,
            `${label}: api only emits tracker2Enabled: true`,
          );
          assert.deepEqual(step.relays, [], `${label}: tracker2 switch-on emits relays: []`);
          state.t2 = true;
        }
        // Relay 2 strike time must only be restored AFTER Tracker 2 is off.
        for (const r of step.relays) {
          if (r.time === undefined || Number(r.time) === 0) continue;
          if (r.index === 1) {
            assert.equal(state.master && state.t1, false, `${label}: relay 1 strike while t1 on`);
          } else if (r.index === 2) {
            assert.equal(state.master && state.t2, false, `${label}: relay 2 strike while t2 on`);
          }
        }
      } else if (step.kind === 'update_holidays') {
        assert.equal(seenTz4, false, `${label}: update_holidays ran after TZ4 security step`);
      } else if (step.kind === 'update_hold_open') {
        checkRelayMap(step.slot.relays, state, label);
      } else if (step.kind === 'update_security_level') {
        if (step.config.timeZone === 4) seenTz4 = true;
        checkRelayMap(step.config.relays, state, label);
      } else if (step.kind === 'update_relay_elevator') {
        for (const [relayStr, row] of Object.entries(step.config.matrix)) {
          if (!Object.values(row).some(Boolean)) continue;
          const r = Number(relayStr);
          if (r >= 3 && r <= 10) {
            assert.equal(state.master && state.t2, true, `${label}: relayElev ${r}`);
          } else if (r >= 11 && r <= 18) {
            assert.equal(state.master && state.t1, true, `${label}: relayElev ${r}`);
          }
        }
      } else if (step.kind === 'update_anti_pass_back') {
        checkRelayMap(step.config.relaysIn, state, label);
        checkRelayMap(step.config.relaysOut, state, label);
      }
    }
  };

  for (const from of ALL_STATES) {
    for (const to of ALL_STATES) {
      const bEdits: Record<string, string> = {};
      const wEdits: Record<string, string> = {};
      if (from.master && from.t2) {
        bEdits.relay2Time = '0';
        bEdits.holdOpenRelay5 = '10000000';
        bEdits.sec2tz1Relays = '0000010000000000000';
        bEdits.sec2tz4Relays = '0000010000000000000';
        bEdits.relay5Elevators = '10000000';
        bEdits.apbRelaysIn = '5';
      }
      if (from.master && from.t1) {
        bEdits.relay1Time = '0';
        bEdits.holdOpenRelay11 = '10000000';
        bEdits.sec2tz4Relays = from.t2 ? '0000010000010000000' : '0000000000010000000';
        bEdits.relay11Elevators = '10000000';
        bEdits.apbRelaysOut = '11';
      }
      if (to.master && to.t2) {
        wEdits.relay2Time = '0';
        wEdits.holdOpenRelay5 = '10000000';
        wEdits.sec2tz1Relays = '0000010000000000000';
        wEdits.sec2tz4Relays = '0000010000000000000';
        wEdits.relay5Elevators = '10000000';
        wEdits.apbRelaysIn = '5';
        wEdits.holidaysForSecurity = 'Yes';
      } else {
        wEdits.relay2Time = '6';
        wEdits.holdOpenRelay5 = '00000000';
        wEdits.sec2tz1Relays = '0000000000000000000';
        wEdits.sec2tz4Relays = '0000000000000000000';
        wEdits.relay5Elevators = '00000000';
        wEdits.apbRelaysIn = '';
      }
      if (to.master && to.t1) {
        wEdits.relay1Time = '0';
        wEdits.holdOpenRelay11 = '10000000';
        wEdits.sec2tz4Relays = to.t2 ? '0000010000010000000' : '0000000000010000000';
        wEdits.relay11Elevators = '10000000';
        wEdits.apbRelaysOut = '11';
      } else {
        wEdits.relay1Time = '5';
        wEdits.holdOpenRelay11 = '00000000';
        wEdits.relay11Elevators = '00000000';
        wEdits.apbRelaysOut = '';
      }
      const bBufs = applyBoardSettings(makeEmptyBuffers(255), bEdits);
      const wBufs = applyBoardSettings(makeEmptyBuffers(255), wEdits);
      const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
        tracker: { enabled: from.master, tracker1: from.t1, tracker2: from.t2 },
      });
      const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs), {
        tracker: { enabled: to.master, tracker1: to.t1, tracker2: to.t2 },
      });
      const portal = makeLivePortal({
        trackerEnabled: from.master,
        tracker1Enabled: from.t1,
        tracker2Enabled: from.t2,
      });
      portal.systemInfo.antiPassBackEnabled = true;
      for (const r of portal.relaysConfig.relays) {
        if (from.master && from.t1 && r.index === 1) r.time = '00';
        if (from.master && from.t2 && r.index === 2) r.time = '00';
      }
      if (from.master && from.t2) {
        if (portal.holdOpen[0]) portal.holdOpen[0].relays[5] = true;
        if (portal.securityLevels['02:1']) portal.securityLevels['02:1'].relays[5] = true;
        if (portal.securityLevels['02:4']) portal.securityLevels['02:4'].relays[5] = true;
        const r5 = portal.relayElevator.matrix[5];
        if (r5) r5[1] = true;
        portal.antiPassBack.relaysIn[5] = true;
      }
      if (from.master && from.t1) {
        if (portal.holdOpen[0]) portal.holdOpen[0].relays[11] = true;
        if (portal.securityLevels['02:4']) portal.securityLevels['02:4'].relays[11] = true;
        const r11 = portal.relayElevator.matrix[11];
        if (r11) r11[1] = true;
        portal.antiPassBack.relaysOut[11] = true;
      }

      const trace = `${JSON.stringify(from)} -> ${JSON.stringify(to)}`;
      const plan = planCloudSteps(base, working, portal, {
        blankLevel: '1',
        vocab: CAPTURED_VOCAB,
      });
      const refusals: string[] = [];
      if (from.t1 !== to.t1) {
        refusals.push(
          "Tracker 1 is set differently on DoorKing's website. DK Cloud cannot switch it. Correct it there, then send again.",
        );
      }
      if (from.t2 && to.master && !to.t2) {
        refusals.push('Turn Tracker off completely in Gate Config, then send again.');
      }
      if (refusals.length > 0) {
        const messages = plan.blockers.map((b) => b.message);
        for (const refusal of refusals) {
          assert.ok(messages.includes(refusal), `${trace}: expected "${refusal}"`);
        }
        assert.deepEqual(plan.steps, [], `${trace}: a refused switch must not plan steps`);
        continue;
      }
      assert.deepEqual(plan.blockers, [], `${trace}: unexpected blockers`);
      checkSteps(plan.steps, from, trace);
      assertAndApplySteps(portal, plan.steps);
      const after = simApplySteps(portal, plan.steps);
      assert.deepEqual(
        verifyPostApplyIntent(working, after, {
          blankLevel: '1',
          vocab: CAPTURED_VOCAB,
          preflightPortal: portal,
          stepPlan: plan.steps,
        }),
        { ok: true, conflicts: [] },
        `${trace}: post-apply mismatch`,
      );
    }
  }
});

test('M-4 (X-5): any display or setting difference preflight refuses is also refused by verifyPostApplyIntent', () => {
  const bBufs = makeEmptyBuffers(255);
  writeDisplayLines(bBufs, ['LINE 1', 'LINE 2']);
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const cases: Array<{ name: string; portal: PortalContent; working?: typeof base }> = [
    {
      name: '8 Line mode',
      portal: makeLivePortal({
        overrides: {
          systemMessage: {
            mode: '8 Line',
            singleLineMessage: 'WELCOME',
            singleLineInstructions: 'ENTER CODE',
            eightLineMessages: ['', '', '', ''],
            eightLineInstructions: ['', '', '', ''],
          },
        },
      }),
    },
    {
      name: 'empty memory label',
      portal: makeLivePortal({ memoryLabel: '' }),
    },
    {
      name: 'unknown memory label',
      portal: makeLivePortal({ memoryLabel: '3,000 Numbers' }),
    },
    {
      name: 'non-default blank portal row',
      portal: makeLivePortal({
        overrides: {
          residents: [
            makePortalResident({
              directoryCode: '009',
              name: '',
              areaCode: '',
              phone: '',
              entryCode: '',
              floor: '',
              securityLevel: '05',
              elevatorRefno: '1',
            }),
          ],
        },
      }),
    },
    {
      name: 'unreadable hold-open time',
      portal: (() => {
        const p = makeLivePortal();
        if (p.holdOpen[0]) p.holdOpen[0].beginTime = 'INVALID';
        return p;
      })(),
    },
    {
      name: 'digitsInDirCode mismatch',
      portal: makeLivePortal({ digitsInDirCode: '4' }),
    },
  ];
  for (const c of cases) {
    const w = c.working ?? base;
    const preflight = cloudSendBlockers(base, w, c.portal, CAPTURED_VOCAB);
    assert.ok(preflight.length > 0, `${c.name}: expected preflight refusal`);
    const post = verifyPostApplyIntent(w, c.portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
    assert.equal(
      post.ok,
      false,
      `${c.name}: verifyPostApplyIntent must refuse what preflight refuses`,
    );
  }

  // Differing Single Line 8-line text is a normal conflict and must also be refused post-apply.
  const driftPortal = makeLivePortal({
    overrides: {
      systemMessage: {
        mode: 'Single Line',
        singleLineMessage: 'WELCOME',
        singleLineInstructions: 'ENTER CODE',
        eightLineMessages: ['DRIFT', '', '', ''],
        eightLineInstructions: ['', '', '', ''],
      },
    },
  });
  const conflict = checkPortalConflicts({
    base,
    working: base,
    portal: driftPortal,
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.ok(conflict?.conflicts.some((c) => c.fields.includes('displayLine1')));
  const postDrift = verifyPostApplyIntent(base, driftPortal, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(postDrift.ok, false);
  assert.ok(postDrift.conflicts.some((c) => c.fields.includes('displayLine1')));
});

test('X-9: relays 3-18 already in use with Tracker already off is a gate-level blocker without change or Undo', () => {
  const bBufs = applyBoardSettings(makeEmptyBuffers(255), { holdOpenRelay5: '10000000' });
  const wBufs = applyBoardSettings(cloneBuffers(bBufs), { relay1Time: '9' });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
    tracker: { enabled: false, tracker1: false, tracker2: false },
  });
  const work = projectBoardToCloudState(wBufs, decodeBoard(wBufs), {
    tracker: { enabled: false, tracker1: false, tracker2: false },
  });
  const portal = makeLivePortal({ trackerEnabled: false });
  if (portal.holdOpen[0]) portal.holdOpen[0].relays[5] = true;

  const blockers = cloudPortalSendBlockers(base, work, portal, CAPTURED_VOCAB);
  const trackerBlocker = blockers.find((b) => /Tracker 2 relays/i.test(b.message));
  assert.ok(trackerBlocker, JSON.stringify(blockers));
  assert.equal(
    trackerBlocker.change,
    undefined,
    'unchanged Tracker must not invent a change record',
  );
  assert.equal(/Undo this change/i.test(trackerBlocker.message), false);

  // When a real edit turns Tracker off while relays 3-18 remain in use, keep change.
  const baseOn = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
    tracker: { enabled: true, tracker1: true, tracker2: true },
  });
  const portalOn = makeLivePortal({
    trackerEnabled: true,
    tracker1Enabled: true,
    tracker2Enabled: true,
  });
  if (portalOn.holdOpen[0]) portalOn.holdOpen[0].relays[5] = true;
  const editBlockers = cloudPortalSendBlockers(baseOn, work, portalOn, CAPTURED_VOCAB);
  const editTrackerBlocker = editBlockers.find((b) => /Turning Tracker 2 off/i.test(b.message));
  assert.ok(editTrackerBlocker?.change, 'real Tracker-off edit must keep change');
});

// --- 11. Wave 3 Round 5 tests (Y-1, Y-2, Y-3, Y-5, Y-8, Y-9, Y-10, Y-11, M-5, M-6) ---

test('Y-2: two-pass card-notes protocol (ownersNeedingCardNotes, mergeCardNotes, carryNotes null, unreadable refusal)', () => {
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, { code: '010', name: 'ALICE', phone: '5550110', cards: [110] });
  writeResidentEntry(bBufs, 1, { code: '011', name: 'BOB', phone: '5550111' });
  const wBufs = makeEmptyBuffers(255);
  writeResidentEntry(wBufs, 0, { code: '010', name: 'ALICE', phone: '5550110' });
  writeResidentEntry(wBufs, 1, { code: '011', name: 'BOB', phone: '5550111', cards: [110] });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));

  // Full projection starts with notes: null ("not read").
  const rawPortal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '010',
          name: 'ALICE',
          phone: '555-0110',
          notes: 'Alice note',
          cards: [{ device: '00110', notes: null }],
        }),
        makePortalResident({
          directoryCode: '011',
          name: 'BOB',
          phone: '555-0111',
          notes: 'Bob note',
          cards: [],
        }),
      ],
    },
  });

  // Pass 1 discovers owners without refusing null notes.
  const pass1 = planCloudSteps(base, working, rawPortal, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(pass1.blockers, []);
  assert.deepEqual(ownersNeedingCardNotes(pass1.steps, 3, pass1.owners), [
    { tab: 'resident', directoryCode: '010' },
  ]);
  assert.deepEqual(ownersWithKnownCardNotes(expectedPortalAfter(rawPortal, pass1.steps)), [
    { tab: 'resident', directoryCode: '011' },
  ]);

  // mergeCardNotes returns a conflict when the fetched card list differs.
  const mismatch = mergeCardNotes(rawPortal, [
    { tab: 'resident', directoryCode: '010', cards: [{ device: '99999', notes: 'wrong' }] },
  ]);
  assert.deepEqual(mismatch.conflict, {
    kind: 'resident',
    directoryCode: '010',
    fields: ['cards'],
  });

  // carryNotes ignores null so an unread live note never erases a previous carried note.
  const kept = carryNotes(rawPortal, {
    owners: {},
    devices: { '00110': 'Previous card note' },
  });
  assert.equal(kept.devices['00110'], 'Previous card note');

  // Pass 2 with unreadable note (still null) refuses delete naming the owner before any write.
  const refused = planCloudSteps(base, working, rawPortal, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    cardNotesLoaded: true,
  });
  assert.deepEqual(refused.steps, []);
  assert.equal(refused.blockers[0]?.code, 'CLOUD_CARD_NOTES_UNREADABLE');
  assert.equal(refused.blockers[0]?.message.includes('ALICE'), false, 'AA-9: no name');
  assert.equal(refused.blockers[0]?.message.includes('00110'), false, 'AA-9: no card');

  // Pass 2 with merged note passes the card note on add_device.
  const merged = mergeCardNotes(rawPortal, [
    { tab: 'resident', directoryCode: '010', cards: [{ device: '00110', notes: 'Move me note' }] },
  ]);
  assert.equal(merged.conflict, null);
  const pass2 = planCloudSteps(base, working, merged.portal, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    carriedNotes: carryNotes(merged.portal, null),
    cardNotesLoaded: true,
  });
  assert.deepEqual(pass2.blockers, []);
  const addDev = pass2.steps.find((s) => s.kind === 'add_device');
  assert.ok(addDev && addDev.kind === 'add_device');
  assert.equal(addDev.data.notes, 'Move me note');
});

test('Y-3 / M-5: post-apply refuses any single mutated projected field (excluding PORTAL_POST_APPLY_EXCLUDED_FIELDS) and enforces applied card notes', () => {
  assert.ok('fetchedAt' in PORTAL_POST_APPLY_EXCLUDED_FIELDS);
  const bBufs = applyBoardSettings(makeEmptyBuffers(255), { relay1Time: '7' });
  writeResidentEntry(bBufs, 0, { code: '001', name: 'ALICE', phone: '5550100', cards: [101] });
  writeResidentEntry(bBufs, 1, { code: '900', name: 'VENDOR', vendor: true, cards: [202] });
  writeDisplayLines(bBufs, ['WELCOME']);
  const wBufs = applyBoardSettings(cloneBuffers(bBufs), { relay1Time: '9' });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const preflight = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          phone: '555-0100',
          notes: 'Keep resident note',
          cards: [{ device: '00101', notes: null }],
        }),
      ],
      vendors: [
        makePortalVendor({
          directoryCode: '900',
          name: 'VENDOR',
          notes: 'Keep vendor note',
          cards: [{ device: '00202', notes: null }],
        }),
      ],
      systemMessage: {
        mode: 'Single Line',
        singleLineMessage: 'WELCOME',
        singleLineInstructions: 'ENTER CODE',
        eightLineMessages: ['WELCOME', '', '', ''],
        eightLineInstructions: ['', '', '', ''],
      },
    },
  });
  const plan = planCloudSteps(base, working, preflight, { blankLevel: '1', vocab: CAPTURED_VOCAB });
  assert.deepEqual(plan.blockers, []);
  const cleanAfter = simApplySteps(preflight, plan.steps);

  // Only fetchedAt changed -> passes (untouched null card notes are not compared).
  const fetchedOnly = structuredClone(cleanAfter);
  fetchedOnly.fetchedAt = '2099-01-01T00:00:00.000Z';
  assert.deepEqual(
    verifyPostApplyIntent(working, fetchedOnly, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      preflightPortal: preflight,
      stepPlan: plan.steps,
    }),
    { ok: true, conflicts: [] },
  );

  // Exhaustively enumerate and mutate every single leaf field path across PortalContent.
  // For large uniform maps/arrays (securityLevels, holidays, holdOpen, etc.) inspect representative entry [0] / '02:1' / '1'.
  const visitedPaths: string[] = [];
  const collectAndTest = (path: string, mutateValue: (root: PortalContent) => void): void => {
    visitedPaths.push(path);
    const mutated = structuredClone(cleanAfter);
    mutateValue(mutated);
    const res = verifyPostApplyIntent(working, mutated, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      preflightPortal: preflight,
      stepPlan: plan.steps,
    });
    assert.equal(
      res.ok,
      false,
      `M-5 leaf mutation "${path}" must be refused by verifyPostApplyIntent`,
    );
  };
  const flipLeaf = (val: unknown): unknown => {
    if (typeof val === 'boolean') return !val;
    if (typeof val === 'number') return val + 1;
    if (typeof val === 'string') return val === '' ? 'MUTATED' : `${val}!`;
    return 'MUTATED';
  };
  const walkObj = (
    sample: unknown,
    path: string,
    getParent: (root: PortalContent) => Record<string, unknown> | unknown[],
    key: string | number | null,
  ): void => {
    if (path === 'fetchedAt') return;
    if (
      (path === 'residents[0].cards[0].notes' || path === 'vendors[0].cards[0].notes') &&
      sample === null
    ) {
      return;
    }
    if (/^relaysConfig\.relays\[\d+\]\.holdOpen$/.test(path)) return;
    if (
      !cleanAfter.systemInfo.trackerEnabled &&
      (path === 'relaysConfig.tracker1Enabled' || path === 'relaysConfig.tracker2Enabled')
    ) {
      return;
    }
    if (typeof sample === 'string' || typeof sample === 'number' || typeof sample === 'boolean') {
      collectAndTest(path, (root) => {
        const parent = getParent(root);
        if (Array.isArray(parent) && typeof key === 'number') {
          parent[key] = flipLeaf(sample);
        } else if (!Array.isArray(parent) && typeof key === 'string') {
          parent[key] = flipLeaf(sample);
        }
      });
      return;
    }
    if (Array.isArray(sample)) {
      if (sample.length === 0) return;
      // Check every element of small message/option arrays, and index 0 of uniform record arrays.
      const limit = sample.length <= 8 ? sample.length : 1;
      for (let i = 0; i < limit; i++) {
        walkObj(
          sample[i],
          `${path}[${i}]`,
          (root) => {
            const parent = getParent(root);
            return (Array.isArray(parent) ? parent[Number(key)] : parent[String(key)]) as unknown[];
          },
          i,
        );
      }
      return;
    }
    if (sample && typeof sample === 'object') {
      const entries = Object.entries(sample);
      if (entries.length === 0) return;
      const isLargeMap =
        path === 'securityLevels' ||
        path.endsWith('.floors') ||
        path.endsWith('.relays') ||
        path.endsWith('.matrix') ||
        path.endsWith('.elevators') ||
        path.endsWith('.relaysIn') ||
        path.endsWith('.relaysOut');
      const subset = isLargeMap ? entries.slice(0, 1) : entries;
      for (const [childKey, childVal] of subset) {
        const nextPath = path === '' ? childKey : `${path}.${childKey}`;
        walkObj(
          childVal,
          nextPath,
          (root) => {
            if (path === '') return root as unknown as Record<string, unknown>;
            const parent = getParent(root);
            return (Array.isArray(parent) ? parent[Number(key)] : parent[String(key)]) as Record<
              string,
              unknown
            >;
          },
          childKey,
        );
      }
    }
  };
  walkObj(cleanAfter, '', (root) => root as unknown as Record<string, unknown>, null);
  assert.ok(
    visitedPaths.length >= 120,
    `expected exhaustive M-5 walk (>= 120 leaves), got ${visitedPaths.length}`,
  );
  // Also explicitly verify clearing inactive 8-line text to empty strings.
  collectAndTest('systemMessage.eightLineMessages=all_blank', (p) => {
    p.systemMessage.eightLineMessages = ['', '', '', ''];
  });
});

test('Y-3: applied owner card note must be non-null and match the planned note', () => {
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, { code: '010', name: 'ALICE', phone: '5550110' });
  const wBufs = makeEmptyBuffers(255);
  writeResidentEntry(wBufs, 0, { code: '010', name: 'ALICE', phone: '5550110', cards: [110] });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const preflight = makeLivePortal({
    overrides: {
      residents: [makePortalResident({ directoryCode: '010', name: 'ALICE', phone: '555-0110' })],
    },
  });
  const carried: CarriedNotes = { owners: {}, devices: { '00110': 'Kept fob note' } };
  const plan = planCloudSteps(base, working, preflight, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    carriedNotes: carried,
    cardNotesLoaded: true,
  });
  assert.deepEqual(plan.blockers, []);
  const afterOk = applyStepsToPortal(preflight, plan.steps);
  assert.equal(
    verifyPostApplyIntent(working, afterOk, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      preflightPortal: preflight,
      stepPlan: plan.steps,
    }).ok,
    true,
  );
  const afterNull = structuredClone(afterOk);
  if (afterNull.residents[0]?.cards[0]) afterNull.residents[0].cards[0].notes = null;
  assert.equal(
    verifyPostApplyIntent(working, afterNull, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      preflightPortal: preflight,
      stepPlan: plan.steps,
    }).ok,
    false,
  );
  const afterWrong = structuredClone(afterOk);
  if (afterWrong.residents[0]?.cards[0]) afterWrong.residents[0].cards[0].notes = 'Wrong';
  assert.equal(
    verifyPostApplyIntent(working, afterWrong, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      preflightPortal: preflight,
      stepPlan: plan.steps,
    }).ok,
    false,
  );
});

test('Y-5: setting only areaCode on a blank board code plans a change and is caught by verifyCloudSend', () => {
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, { code: '003', name: '', sec: 1, elev: 1 });
  const wBufs = cloneBuffers(bBufs);
  wBufs.phone[2] = 0;
  const acOff = namesLayout(wBufs.names, 255).areaCodeOffset;
  wBufs.names[acOff] = 0xf5;
  wBufs.names[acOff + 1] = 0x55;
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  assert.equal(working.entries['003']?.areaCode, '555');
  const portal = makeLivePortal();
  const plan = planCloudSteps(base, working, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
  assert.deepEqual(plan.blockers, []);
  const addStep = plan.steps.find((s) => s.kind === 'add_resident');
  assert.ok(addStep && addStep.kind === 'add_resident');
  assert.equal(addStep.data.directoryCode, '003');
  assert.equal(addStep.data.areaCode, '555');
  // verifyCloudSend must reject the unedited base board.
  const verify = verifyCloudSend({
    pulledFiles: buffersToFiles(bBufs),
    frozenWorkingFiles: buffersToFiles(wBufs),
    frozenWorkingMode: 255,
    decodeWorking: decodeS30,
    modeEvidence: () => 255,
    checkRoundTrip: () => ({ ok: true, problems: [] }),
  });
  assert.equal(verify.ok, false, 'unedited board without areaCode 555 must fail verifyCloudSend');
});

test('M-6 (Y-9): exhaustive coverage of every editable GATE_SETTING_FIELDS entry alone and with absent portal controls', () => {
  const allGateKeys = GATE_SETTING_FIELDS.map((f) => f.key);
  const coveredKeys = new Set([
    ...CLOUD_SETTING_CODECS.map((c) => c.key),
    ...BOARD_MANAGED_ONLY_KEYS,
  ]);
  for (const key of allGateKeys) {
    assert.equal(coveredKeys.has(key), true, `uncovered gate setting key: ${key}`);
  }

  const pickEdit = (key: string): Record<string, string> => {
    if (key === 'talkTime') return { [key]: '2:00' };
    if (key === 'outsideLineDigit') return { [key]: '9' };
    if (/^relay[0-2]Time$/.test(key)) return { [key]: '12' };
    if (/^relay[0-2]Tone/.test(key)) return { [key]: '5' };
    if (key === 'relayPostalSwitch' || key === 'relayRotaryDial9') return { [key]: '10000000' };
    const rangeMatch = /^relay([0-2])EntryCodeRange(From|To)$/.exec(key);
    if (rangeMatch) {
      const r = rangeMatch[1];
      return {
        [`relay${r}EntryCodeRangeFrom`]: '0100',
        [`relay${r}EntryCodeRangeTo`]: '0200',
      };
    }
    if (/^displayLine[1-8]$/.test(key)) return { [key]: 'DRIFT' };
    if (key === 'systemMessage') return { [key]: 'SHORT MSG' };
    if (key === 'systemInstruction') return { [key]: 'PRESS POUND' };
    if (key === 'holidaysForSecurity' || key === 'facilityEnabled') return { [key]: 'Yes' };
    if (key === 'apbResyncAll' || key === 'apbScheduleEnabled') return { [key]: 'Yes' };
    if (/^holiday\d+$/.test(key)) return { [key]: '12/25' };
    if (/^facilityCode\d+$/.test(key)) return { [key]: '42' };
    if (/^holdOpen.+Begin$/.test(key)) {
      const prefix = key.slice(0, -'Begin'.length);
      return { [key]: '08:00', [`${prefix}Days`]: '0111110' };
    }
    if (/^holdOpen.+End$/.test(key)) {
      const prefix = key.slice(0, -'End'.length);
      return { [key]: '17:00', [`${prefix}Days`]: '0111110' };
    }
    if (/^holdOpen.+Days$/.test(key)) return { [key]: '0111110' };
    if (/^holdOpenRelay\d+$/.test(key)) return { [key]: '10000000' };
    if (/^elevator[1-8]Elevators$/.test(key)) return { [key]: '10000000' };
    if (/^elevator[1-8]Time$/.test(key)) return { [key]: '30' };
    if (/^relay\d+Elevators$/.test(key)) return { [key]: '10000000' };
    if (/^sec\d+tz[1-4]Begin$/.test(key)) {
      const prefix = key.slice(0, -'Begin'.length);
      return { [key]: '07:00', [`${prefix}Days`]: '0111110' };
    }
    if (/^sec\d+tz[1-4]End$/.test(key)) {
      const prefix = key.slice(0, -'End'.length);
      return { [key]: '18:00', [`${prefix}Days`]: '0111110' };
    }
    if (/^sec\d+tz[1-4]Days$/.test(key)) return { [key]: '0111110' };
    if (/^sec\d+tz[1-4]Relays$/.test(key)) return { [key]: '1000000000000000000' };
    if (/^sec\d+tz[1-4]Floors$/.test(key)) return { [key]: '1,5' };
    if (key === 'apbMode') return { [key]: 'Passive' };
    if (key === 'apbRelaysIn' || key === 'apbRelaysOut') return { [key]: '0,1' };
    if (key === 'apbCounterEvery') return { [key]: '15 Mins' };
    if (key === 'apbCounterReset') return { [key]: '10' };
    if (key === 'apbResyncList') return { [key]: '001,002,,,' };
    if (key === 'apbScheduleDays') return { [key]: '0111110' };
    if (key === 'apbScheduleTime') return { [key]: '03:00' };
    throw new Error(`No M-6 edit generator for setting key "${key}"`);
  };

  // Deep-freeze shared base portal so any accidental mutation throws immediately.
  const deepFreeze = <T>(val: T): T => {
    if (val && typeof val === 'object' && !Object.isFrozen(val)) {
      Object.freeze(val);
      for (const child of Object.values(val)) deepFreeze(child);
    }
    return val;
  };

  // Structural-sharing omit: copy only the branch containing the omitted control.
  const omitControl = (key: string, portal: PortalContent): PortalContent | null => {
    const rTime = /^relay([0-2])Time$/.exec(key);
    if (rTime) {
      return {
        ...portal,
        relaysConfig: {
          ...portal.relaysConfig,
          relays: portal.relaysConfig.relays.filter((r) => r.index !== Number(rTime[1])),
        },
      };
    }
    const rSys = /^relay([0-2])(Tone|EntryCodeRange)/.exec(key);
    if (rSys) {
      return {
        ...portal,
        systemInfo: {
          ...portal.systemInfo,
          relays: portal.systemInfo.relays.filter((r) => r.relayIndex !== Number(rSys[1])),
        },
      };
    }
    if (key === 'relayPostalSwitch' || key === 'relayRotaryDial9') {
      return { ...portal, systemInfo: { ...portal.systemInfo, relays: [] } };
    }
    const hol = /^holiday(\d+)$/.exec(key);
    if (hol) {
      return {
        ...portal,
        holidays: {
          ...portal.holidays,
          holidays: portal.holidays.holidays.filter((h) => h.seq !== Number(hol[1])),
        },
      };
    }
    const fac = /^facilityCode(\d+)$/.exec(key);
    if (fac) {
      return {
        ...portal,
        facilityCodes: {
          ...portal.facilityCodes,
          codes: portal.facilityCodes.codes.filter((c) => c.index !== Number(fac[1])),
        },
      };
    }
    const holdField = /^holdOpen([1-7]|Hol)(Begin|End|Days)$/.exec(key);
    if (holdField) {
      const slot = holdField[1] === 'Hol' ? 999 : Number(holdField[1]);
      return { ...portal, holdOpen: portal.holdOpen.filter((s) => s.slot !== slot) };
    }
    const elevRef = /^elevator([1-8])(Elevators|Time)$/.exec(key);
    if (elevRef) {
      return {
        ...portal,
        elevatorReferences: portal.elevatorReferences.filter((r) => r.index !== Number(elevRef[1])),
      };
    }
    const relElev = /^relay(\d+)Elevators$/.exec(key);
    if (relElev) {
      const matrix = { ...portal.relayElevator.matrix };
      delete matrix[Number(relElev[1])];
      return { ...portal, relayElevator: { matrix } };
    }
    const sec = /^sec(\d+)tz([1-4])/.exec(key);
    if (sec) {
      const securityLevels = { ...portal.securityLevels };
      delete securityLevels[`${String(Number(sec[1])).padStart(2, '0')}:${sec[2]}`];
      return { ...portal, securityLevels };
    }
    return null;
  };

  const baseBufs = applyBoardSettings(makeEmptyBuffers(255), {
    relay0Time: '0',
    relay1Time: '0',
    relay2Time: '0',
  });
  const baseOn = projectBoardToCloudState(baseBufs, decodeBoard(baseBufs), {
    tracker: { enabled: true, tracker1: true, tracker2: true },
  });
  const mutableBasePortal = makeLivePortal({
    trackerEnabled: true,
    tracker1Enabled: true,
    tracker2Enabled: true,
  });
  mutableBasePortal.systemInfo.antiPassBackEnabled = true;
  for (const r of mutableBasePortal.relaysConfig.relays) {
    if (r.index <= 2) r.time = '00';
  }
  const basePortal = deepFreeze(mutableBasePortal);
  const unrelatedBufs = applyBoardSettings(cloneBuffers(baseBufs), { talkTime: '2:00' });
  const unrelatedWork = projectBoardToCloudState(unrelatedBufs, decodeBoard(unrelatedBufs), {
    tracker: { enabled: true, tracker1: true, tracker2: true },
  });

  const sparseRelayPortal = omitControl('relay0Time', basePortal);
  assert.ok(sparseRelayPortal);
  const relay0Codec = CODEC_BY_KEY.get('relay0Time');
  assert.ok(relay0Codec);
  assert.deepEqual(inspectSettingWithPortal(relay0Codec, '0', sparseRelayPortal, CAPTURED_VOCAB), {
    status: 'absent',
  });

  let omittedChecked = 0;
  for (const codec of CLOUD_SETTING_CODECS) {
    const key = codec.key;
    const editMap = pickEdit(key);
    const workBufs = applyBoardSettings(cloneBuffers(baseBufs), editMap);
    const working = projectBoardToCloudState(workBufs, decodeBoard(workBufs), {
      tracker: { enabled: true, tracker1: true, tracker2: true },
    });

    const plan = planCloudSteps(baseOn, working, basePortal, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    if (key.startsWith('displayLine')) {
      assert.equal(plan.steps.length, 0, `${key} must not plan`);
      assert.equal(plan.blockers[0]?.code, 'SEND_UNSUPPORTED_DK_CLOUD', `${key} blocker code`);
      assert.ok(plan.blockers[0]?.change, `${key} must include change`);
    } else if (key === 'relay2Time') {
      assert.equal(plan.steps.length, 0, 'relay2Time non-zero with Tracker 2 on must not plan');
      assert.deepEqual(plan.blockers, [
        {
          source: 'dk_cloud',
          code: 'SEND_UNSUPPORTED_DK_CLOUD',
          message: 'Turn Tracker 2 on in Gate Config, then send again.',
        },
      ]);
      continue;
    } else {
      assert.deepEqual(plan.blockers, [], `${key} unexpected blockers`);
      assert.ok(plan.steps.length > 0, `${key} must emit a step`);
      const after = simApplySteps(basePortal, plan.steps);
      assert.deepEqual(
        verifyPostApplyIntent(working, after, {
          blankLevel: '1',
          vocab: CAPTURED_VOCAB,
          preflightPortal: basePortal,
          stepPlan: plan.steps,
        }),
        { ok: true, conflicts: [] },
        `${key} post-apply verification failed`,
      );
    }

    const absentPortal = omitControl(key, basePortal);
    if (!absentPortal) continue;
    omittedChecked++;
    const absEdit = planCloudSteps(baseOn, working, absentPortal, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.equal(absEdit.steps.length, 0, `absent ${key} must not plan`);
    assert.equal(absEdit.blockers[0]?.code, 'SEND_UNSUPPORTED_DK_CLOUD', `absent ${key} code`);
    assert.ok(absEdit.blockers[0]?.change, `absent ${key} must include change`);
    assert.match(absEdit.blockers[0]?.message ?? '', /Undo this change/i, `absent ${key} Undo`);

    if (codec.isEmpty(baseOn.settings[key] ?? '')) {
      const unrelatedPlan = planCloudSteps(baseOn, unrelatedWork, absentPortal, {
        blankLevel: '1',
        vocab: CAPTURED_VOCAB,
      });
      if (/^relay[0-2](Tone|EntryCodeRange)/.test(key)) {
        // Removing one systemInfo.relays row leaves the 3-relay postal/rotary bitmasks incomplete.
        assert.equal(
          unrelatedPlan.blockers[0]?.code,
          'CLOUD_PORTAL_UNKNOWN',
          `incomplete systemInfo.relays for ${key} must refuse unknown bitmasks`,
        );
      } else {
        assert.deepEqual(
          unrelatedPlan.blockers,
          [],
          `absent ${key} (empty base) must not block unrelated talkTime edit`,
        );
        assert.ok(
          unrelatedPlan.steps.some(
            (s) => s.kind === 'update_system_info' && s.data.talkTime === '2:00',
          ),
          `unrelated talkTime step missing when ${key} absent`,
        );
      }
    }
  }
  assert.ok(omittedChecked > 500, `expected > 500 absent-control checks, got ${omittedChecked}`);
});

test('Y-10: working-only hazards are edit-level with change; other-board Tracker off stays gate-level; unverified Tracker advises turning on', () => {
  // Working-only out-of-range floor.
  const bClean = makeEmptyBuffers(255);
  writeResidentEntry(bClean, 0, { code: '001', name: 'ALICE', phone: '5550100' });
  const wFloor = cloneBuffers(bClean);
  writeResidentEntry(wFloor, 0, { code: '001', name: 'ALICE', phone: '5550100', floor: 200 });
  const floorBlocker = cloudPortalSendBlockers(
    projectBoardToCloudState(bClean, decodeBoard(bClean)),
    projectBoardToCloudState(wFloor, decodeBoard(wFloor)),
    makeLivePortal({
      overrides: {
        residents: [makePortalResident({ directoryCode: '001', phone: '555-0100' })],
      },
    }),
    CAPTURED_VOCAB,
  ).find((b) => b.code === 'CLOUD_FLOOR_UNSUPPORTED');
  assert.ok(floorBlocker?.change, 'working-only floor must be edit-level with change');
  assert.match(floorBlocker.message, /Undo this change/i);

  // Working-only unassigned card.
  const wUnassigned = cloneBuffers(bClean);
  writeUnassignedCard(wUnassigned, 777);
  const unassignedBlocker = cloudPortalSendBlockers(
    projectBoardToCloudState(bClean, decodeBoard(bClean)),
    projectBoardToCloudState(wUnassigned, decodeBoard(wUnassigned)),
    makeLivePortal({
      overrides: {
        residents: [makePortalResident({ directoryCode: '001', phone: '555-0100' })],
      },
    }),
    CAPTURED_VOCAB,
  ).find((b) => b.code === 'CLOUD_UNASSIGNED_CARD');
  assert.ok(unassignedBlocker?.change, 'working-only unassigned card must be edit-level');
  assert.match(unassignedBlocker.message, /assign .* assign and delete/i);
  assert.equal(unassignedBlocker.message.includes('00777'), false);
  assert.match(formatUnassignedCardBlockerMessage(['00777']), /00777/);

  // Working-only elevator time 0:00.
  const wElevZero = applyBoardSettings(cloneBuffers(bClean), { elevator1Time: '0' });
  const elevBlocker = cloudPortalSendBlockers(
    projectBoardToCloudState(bClean, decodeBoard(bClean)),
    projectBoardToCloudState(wElevZero, decodeBoard(wElevZero)),
    makeLivePortal({
      overrides: {
        residents: [makePortalResident({ directoryCode: '001', phone: '555-0100' })],
      },
    }),
    CAPTURED_VOCAB,
  ).find((b) => /elevator time 0:00/i.test(b.message));
  assert.ok(elevBlocker?.change, 'working-only elevator time 0:00 must be edit-level');
  assert.match(elevBlocker.message, /Undo this change/i);

  // Tracker 1 turning off while Tracker 2 was already off with relay 5 in use (R5-8).
  const bT2Off = applyBoardSettings(makeEmptyBuffers(255), { holdOpenRelay5: '10000000' });
  const baseT2Off = projectBoardToCloudState(bT2Off, decodeBoard(bT2Off), {
    tracker: { enabled: true, tracker1: true, tracker2: false },
  });
  const workT2Off = projectBoardToCloudState(bT2Off, decodeBoard(bT2Off), {
    tracker: { enabled: true, tracker1: false, tracker2: false },
  });
  const portalT2Off = makeLivePortal({
    trackerEnabled: true,
    tracker1Enabled: true,
    tracker2Enabled: false,
  });
  if (portalT2Off.holdOpen[0]) portalT2Off.holdOpen[0].relays[5] = true;
  const r5Blocker = cloudPortalSendBlockers(baseT2Off, workT2Off, portalT2Off, CAPTURED_VOCAB).find(
    (b) => /Tracker 2 relays/i.test(b.message),
  );
  assert.ok(r5Blocker);
  assert.equal(
    r5Blocker.change,
    undefined,
    'unrelated Tracker 1 edit must not be blamed for relay 5',
  );
  assert.equal(/Undo this change/i.test(r5Blocker.message), false);

  // No verified Tracker value says turning Tracker on resolves it.
  const bNoT = applyBoardSettings(makeEmptyBuffers(255), { holdOpenRelay5: '10000000' });
  const baseNoT = projectBoardToCloudState(bNoT, decodeBoard(bNoT));
  const portalOff = makeLivePortal({ trackerEnabled: false });
  if (portalOff.holdOpen[0]) portalOff.holdOpen[0].relays[5] = true;
  const noTBlocker = cloudPortalSendBlockers(baseNoT, baseNoT, portalOff, CAPTURED_VOCAB).find(
    (b) => /Tracker 2 relays/i.test(b.message),
  );
  assert.ok(noTBlocker);
  assert.match(noTBlocker.message, /Turn Tracker on/i);
});

test('Y-11: single-moving-state replay scales to 3,000 owners and 3,000 updates within memory and time budget', () => {
  const count = 3000;
  const residents = Array.from({ length: count }, (_, i) =>
    makePortalResident({
      id: `r-${i}`,
      directoryCode: String(i + 1).padStart(4, '0'),
      name: `RESIDENT ${i + 1}`,
      phone: '555-0100',
      notes: '',
      cards: [],
    }),
  );
  const snapshot = makeLivePortal({ digitsInDirCode: '4', overrides: { residents } });
  const stepPlan: CloudStep[] = residents.map((r, i) => ({
    stepId: `upd_${i}`,
    kind: 'update_resident',
    directoryCode: r.directoryCode,
    data: { name: `UPDATED ${i + 1}` },
  }));
  const live = structuredClone(snapshot);
  for (let i = 0; i < 1500; i++) {
    const row = live.residents[i];
    if (row) row.name = `UPDATED ${i + 1}`;
  }
  const baseBufs = makeEmptyBuffers(255);
  baseBufs.names[0x40] = 4;
  const base = projectBoardToCloudState(baseBufs, decodeBoard(baseBufs));
  const heapBefore = process.memoryUsage().heapUsed;
  const started = Date.now();
  const conflict = checkPortalConflicts({
    base,
    working: base,
    portal: live,
    pendingReplay: {
      snapshot,
      stepPlan,
      evidence: { evidenceComplete: false, appliedSteps: [], applyCompleted: false },
    },
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  const elapsedMs = Date.now() - started;
  const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);
  assert.equal(conflict, null, '1,500-step valid prefix on 3,000 owners must match');
  assert.ok(elapsedMs < 5000, `expected < 5000ms, got ${elapsedMs}ms`);
  assert.ok(heapDeltaMb < 80, `expected < 80 MiB heap growth, got ${heapDeltaMb.toFixed(1)} MiB`);
});

// --- 12. Wave 3 Round 6 tests (Z-2..Z-6, Z-9, Z-10, Z-12, Z-13, Z-14, Z-T) ---

test('Z-2: replay compares Tracker only at allowed indices (never pre-matches snapshot index 0)', () => {
  const bBufs = makeEmptyBuffers(255);
  const wBufs = applyBoardSettings(makeEmptyBuffers(255), { relay2Time: '0' });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
    tracker: { enabled: true, tracker1: false, tracker2: false },
  });
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs), {
    tracker: { enabled: true, tracker1: false, tracker2: true },
  });
  const snapshot = makeLivePortal({ trackerEnabled: false });
  const stepPlan = planCloudSteps(base, working, snapshot, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  }).steps;
  assert.ok(stepPlan.length >= 2);
  // External operator reverted live portal back to snapshot index 0 (Tracker OFF).
  const live = structuredClone(snapshot);

  for (const evidence of [
    { evidenceComplete: true, appliedSteps: [], applyCompleted: true },
    {
      evidenceComplete: true,
      appliedSteps: stepPlan.map((s) => ({
        stepId: s.stepId,
        kind: s.kind,
        status: 'applied' as const,
        at: '2026-12-30T00:00:00.000Z',
      })),
      applyCompleted: false,
    },
  ]) {
    const conflict = checkPortalConflicts({
      base,
      working,
      portal: live,
      pendingReplay: { snapshot, stepPlan, evidence },
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.ok(conflict, 'reverted Tracker at disallowed index 0 must conflict');
    assert.equal(conflict.recovery, 'overwrite');
    assert.ok(conflict.conflicts.some((c) => c.kind === 'setting' && c.fields.includes('tracker')));
  }
});

test('Z-3: holiday toggle + TZ4 edit builds security steps post-holiday without timeZoneLabel/isHolidayMode', () => {
  for (const [fromHol, toHol, expectLabel, expectFlag] of [
    [false, true, 'HOL', true],
    [true, false, 'TZ4', false],
  ] as const) {
    const bBufs = applyBoardSettings(makeEmptyBuffers(255), {
      holidaysForSecurity: fromHol ? 'Yes' : 'No',
    });
    const wBufs = applyBoardSettings(makeEmptyBuffers(255), {
      holidaysForSecurity: toHol ? 'Yes' : 'No',
      sec2tz4Relays: '1000000000000000000',
    });
    const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
    const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
    const preflight = makeLivePortal();
    preflight.holidays.holidaysForSecurityLevels = fromHol;
    for (const cfg of Object.values(preflight.securityLevels)) {
      if (cfg.timeZone === 4) {
        cfg.timeZoneLabel = fromHol ? 'HOL' : 'TZ4';
        cfg.isHolidayMode = fromHol;
      }
    }
    const plan = planCloudSteps(base, working, preflight, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.deepEqual(plan.blockers, []);
    const secStep = plan.steps.find(
      (s): s is Extract<CloudStep, { kind: 'update_security_level' }> =>
        s.kind === 'update_security_level' && s.config.timeZone === 4,
    );
    assert.ok(secStep, 'expected TZ4 security step');
    assert.equal(secStep.config.timeZoneLabel, undefined);
    assert.equal(secStep.config.isHolidayMode, undefined);
    assert.equal(secStep.expectedBefore.timeZoneLabel, undefined);
    assert.equal(secStep.expectedBefore.isHolidayMode, undefined);

    // Independent live-portal result retains the post-holiday button label and flag.
    const liveAfter = structuredClone(preflight);
    liveAfter.holidays.holidaysForSecurityLevels = toHol;
    for (const cfg of Object.values(liveAfter.securityLevels)) {
      if (cfg.timeZone === 4) {
        cfg.timeZoneLabel = expectLabel;
        cfg.isHolidayMode = expectFlag;
      }
    }
    if (liveAfter.securityLevels['02:4']) liveAfter.securityLevels['02:4'].relays[0] = true;

    const modelAfter = applyStepsToPortal(preflight, plan.steps);
    assert.equal(modelAfter.securityLevels['02:4']?.timeZoneLabel, expectLabel);
    assert.equal(modelAfter.securityLevels['02:4']?.isHolidayMode, expectFlag);
    assert.deepEqual(
      verifyPostApplyIntent(working, liveAfter, {
        blankLevel: '1',
        vocab: CAPTURED_VOCAB,
        preflightPortal: preflight,
        stepPlan: plan.steps,
      }),
      { ok: true, conflicts: [] },
    );
  }
});

test('Z-5: enabling Tracker accepts portal-owned header/description/holdOpen on revealed relays but rejects time/index drift', () => {
  const bBufs = applyBoardSettings(makeEmptyBuffers(255), { relay2Time: '0' });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
    tracker: { enabled: true, tracker1: false, tracker2: false },
  });
  const working = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
    tracker: { enabled: true, tracker1: false, tracker2: true },
  });
  const preflight = makeLivePortal({
    trackerEnabled: true,
    tracker1Enabled: false,
    tracker2Enabled: false,
  });
  const preR2 = preflight.relaysConfig.relays.find((r) => r.index === 2);
  if (preR2) preR2.time = '00';
  const plan = planCloudSteps(base, working, preflight, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(plan.blockers, []);

  // Build live post-apply portal with realistic DK Cloud metadata on revealed relays 3..10.
  const revealedAfter = structuredClone(preflight);
  revealedAfter.relaysConfig.tracker2Enabled = true;
  const r2 = revealedAfter.relaysConfig.relays.find((r) => r.index === 2);
  if (r2) r2.time = '00';
  for (let idx = 3; idx <= 10; idx++) {
    revealedAfter.relaysConfig.relays.push({
      index: idx,
      header: String(idx),
      description: 'Tracker 2 Relay',
      holdOpen: true,
      time: '',
    });
  }
  revealedAfter.relaysConfig.relays.sort((a, b) => a.index - b.index);
  assert.deepEqual(
    verifyPostApplyIntent(working, revealedAfter, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      preflightPortal: preflight,
      stepPlan: plan.steps,
    }),
    { ok: true, conflicts: [] },
  );

  // Mutating time on a revealed relay must still fail.
  const badTime = structuredClone(revealedAfter);
  const r3 = badTime.relaysConfig.relays.find((r) => r.index === 3);
  if (r3) r3.time = '05';
  assert.equal(
    verifyPostApplyIntent(working, badTime, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      preflightPortal: preflight,
      stepPlan: plan.steps,
    }).ok,
    false,
  );

  // Mutating header on a pre-existing relay (0..2) must still fail.
  const badExisting = structuredClone(revealedAfter);
  const r0 = badExisting.relaysConfig.relays.find((r) => r.index === 0);
  if (r0) r0.header = 'TAMPERED';
  assert.equal(
    verifyPostApplyIntent(working, badExisting, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      preflightPortal: preflight,
      stepPlan: plan.steps,
    }).ok,
    false,
  );
});

test('Z-6: owner updates omit directoryCode and step model/note reads/post-apply match by normalized code', () => {
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, { code: '001', name: 'OLD', phone: '5550101', cards: [] });
  const wBufs = makeEmptyBuffers(255);
  writeResidentEntry(wBufs, 0, { code: '001', name: 'NEW', phone: '5550101', cards: [123] });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const preflight = makeLivePortal({
    digitsInDirCode: '3',
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '1',
          name: 'OLD',
          phone: '555-0101',
          elevatorRefno: '1',
          cards: [],
        }),
      ],
    },
  });
  const plan = planCloudSteps(base, working, preflight, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(plan.blockers, []);
  const upd = plan.steps.find(
    (s): s is Extract<CloudStep, { kind: 'update_resident' }> => s.kind === 'update_resident',
  );
  assert.ok(upd);
  assert.equal('directoryCode' in upd.data, false, 'update_resident must omit directoryCode');

  // Post-apply portal still carries unpadded code '1' with string elevatorRefno '1' (Z-4 + Z-6).
  const liveAfter = structuredClone(preflight);
  if (liveAfter.residents[0]) {
    liveAfter.residents[0].name = 'NEW';
    liveAfter.residents[0].cards = [{ device: '00123', notes: '' }];
  }
  const merged = mergeCardNotes(liveAfter, [
    { tab: 'resident', directoryCode: '001', cards: [{ device: '00123', notes: '' }] },
  ]);
  assert.equal(merged.conflict, null);
  assert.deepEqual(
    verifyPostApplyIntent(working, merged.portal, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      preflightPortal: preflight,
      stepPlan: plan.steps,
    }),
    { ok: true, conflicts: [] },
  );
  // Step model matches normalized code across '1' and '001'.
  const modeled = applyStepsToPortal(preflight, plan.steps);
  assert.equal(modeled.residents[0]?.directoryCode, '1');
  assert.equal(modeled.residents[0]?.name, 'NEW');
  assert.equal(modeled.residents[0]?.cards.length, 1);
});

test('Z-9: portal-only duplicate card refuses before planning naming card and both owners', () => {
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, { code: '001', name: 'ALICE', phone: '5550101' });
  const wBufs = makeEmptyBuffers(255);
  writeResidentEntry(wBufs, 0, { code: '001', name: 'ALICE', phone: '5550101' });
  writeResidentEntry(wBufs, 1, { code: '002', name: 'CAROL', phone: '5550102', cards: [101] });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const portal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'ALICE',
          phone: '555-0101',
          cards: [{ device: '00101', notes: 'Alice note' }],
        }),
      ],
      vendors: [
        makePortalVendor({
          directoryCode: '900',
          name: 'BOB',
          cards: [{ device: '101', notes: 'Bob note' }],
        }),
      ],
    },
  });
  const conflict = checkPortalConflicts({
    base,
    working,
    portal,
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(conflict?.recovery, 'repair_in_portal');
  assert.deepEqual(conflict?.conflicts, [
    { kind: 'resident', directoryCode: '001', fields: ['cards'] },
    { kind: 'vendor', directoryCode: '900', fields: ['cards'] },
  ]);
  const conflictText = JSON.stringify(conflict?.conflicts ?? []);
  assert.equal(conflictText.includes('00101'), false, 'AA-9: no card number');
  assert.equal(conflictText.includes('ALICE'), false, 'AA-9: no resident name');
  assert.equal(conflictText.includes('BOB'), false, 'AA-9: no vendor name');

  const plan = planCloudSteps(base, working, portal, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(plan.steps, []);
  assert.equal(plan.blockers[0]?.code, 'CLOUD_PORTAL_UNKNOWN');
  assert.match(plan.blockers[0]?.message ?? '', /duplicate cards/i);
  assert.equal(plan.blockers[0]?.message.includes('00101'), false, 'AA-9: no card number');
  assert.equal(plan.blockers[0]?.message.includes('ALICE'), false, 'AA-9: no resident name');
  assert.equal(plan.blockers[0]?.message.includes('BOB'), false, 'AA-9: no vendor name');
});

test('Z-10: applied note reads include owners with surviving known card notes and post-apply rejects null', () => {
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, { code: '010', name: 'ALICE', phone: '5550110', cards: [101, 102] });
  writeResidentEntry(bBufs, 1, { code: '011', name: 'BOB', phone: '5550111' });
  const wBufs = makeEmptyBuffers(255);
  writeResidentEntry(wBufs, 0, { code: '010', name: 'ALICE', phone: '5550110', cards: [101] });
  writeResidentEntry(wBufs, 1, { code: '011', name: 'BOB', phone: '5550111', cards: [102] });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const preflight = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '010',
          name: 'ALICE',
          phone: '555-0110',
          cards: [
            { device: '00101', notes: 'Keep me' },
            { device: '00102', notes: 'Move me' },
          ],
        }),
        makePortalResident({
          directoryCode: '011',
          name: 'BOB',
          phone: '555-0111',
          cards: [],
        }),
      ],
    },
  });
  const plan = planCloudSteps(base, working, preflight, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    cardNotesLoaded: true,
  });
  assert.deepEqual(plan.blockers, []);
  const expected = expectedPortalAfter(preflight, plan.steps);
  assert.deepEqual(ownersWithKnownCardNotes(expected), [
    { tab: 'resident', directoryCode: '010' },
    { tab: 'resident', directoryCode: '011' },
  ]);

  const unreadSurvivor = structuredClone(applyStepsToPortal(preflight, plan.steps));
  if (unreadSurvivor.residents[0]?.cards[0]) {
    unreadSurvivor.residents[0].cards[0].notes = null;
  }
  const verify = verifyPostApplyIntent(working, unreadSurvivor, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    preflightPortal: preflight,
    stepPlan: plan.steps,
  });
  assert.equal(verify.ok, false);
  assert.equal(verify.reason, 'post_apply_unexpected_change');
  assert.deepEqual(verify.conflicts, [
    { kind: 'resident', directoryCode: '010', fields: ['cards'] },
  ]);
});

test('Z-12: base-first blocker classification offers Undo only when reverting fixes the problem', () => {
  // Base already has non-default blank code 005; editing 005 stays gate-level without Undo.
  const bBlank = makeEmptyBuffers(255);
  writeResidentEntry(bBlank, 0, { code: '005', name: '', sec: 2 });
  const wBlank = makeEmptyBuffers(255);
  writeResidentEntry(wBlank, 0, { code: '005', name: '', sec: 3 });
  const blankBlocker = cloudPortalSendBlockers(
    projectBoardToCloudState(bBlank, decodeBoard(bBlank)),
    projectBoardToCloudState(wBlank, decodeBoard(wBlank)),
    makeLivePortal(),
    CAPTURED_VOCAB,
  ).find((b) => b.code === 'CLOUD_BLANK_ACCESS_EDIT');
  assert.ok(blankBlocker);
  assert.equal(blankBlocker.change, undefined);
  assert.equal(/Undo this change/i.test(blankBlocker.message), false);

  // Base has Tracker 2 off and relay 5 used; adding relay 6 stays gate-level without Undo.
  const bR5 = applyBoardSettings(makeEmptyBuffers(255), { holdOpenRelay5: '10000000' });
  const wR56 = applyBoardSettings(makeEmptyBuffers(255), {
    holdOpenRelay5: '10000000',
    holdOpenRelay6: '10000000',
  });
  const portalT2Off = makeLivePortal({
    trackerEnabled: true,
    tracker1Enabled: true,
    tracker2Enabled: false,
  });
  if (portalT2Off.holdOpen[0]) portalT2Off.holdOpen[0].relays[5] = true;
  const r56Blocker = cloudPortalSendBlockers(
    projectBoardToCloudState(bR5, decodeBoard(bR5), {
      tracker: { enabled: true, tracker1: true, tracker2: false },
    }),
    projectBoardToCloudState(wR56, decodeBoard(wR56), {
      tracker: { enabled: true, tracker1: true, tracker2: false },
    }),
    portalT2Off,
    CAPTURED_VOCAB,
  ).find((b) => /Tracker 2 relays/i.test(b.message));
  assert.ok(r56Blocker);
  assert.equal(r56Blocker.change, undefined);
  assert.equal(/Undo this change/i.test(r56Blocker.message), false);

  // Unproven base.tracker === null with working.tracker saved off still advises turning Tracker on.
  const noProofBlocker = cloudPortalSendBlockers(
    projectBoardToCloudState(bR5, decodeBoard(bR5)),
    projectBoardToCloudState(bR5, decodeBoard(bR5), {
      tracker: { enabled: true, tracker1: true, tracker2: false },
    }),
    portalT2Off,
    CAPTURED_VOCAB,
  ).find((b) => /Tracker 2 relays/i.test(b.message));
  assert.ok(noProofBlocker);
  assert.match(noProofBlocker.message, /Turn Tracker on/i);

  // Base has unavailable areaCodeMode 255; keeping 255 is gate-level without Undo.
  const bArea = makeEmptyBuffers(255);
  const portalArea10 = makeLivePortal();
  portalArea10.systemInfo.areaCodes = 'No';
  portalArea10.systemInfo.areaCodesOptions = ['No'];
  const areaBlocker = cloudPortalSendBlockers(
    projectBoardToCloudState(bArea, decodeBoard(bArea)),
    projectBoardToCloudState(bArea, decodeBoard(bArea)),
    portalArea10,
    CAPTURED_VOCAB,
  ).find((b) => /areaCodeMode/i.test(b.message));
  assert.ok(areaBlocker);
  assert.equal(areaBlocker.change, undefined);
  assert.equal(/Undo this change/i.test(areaBlocker.message), false);
});

test('Z-13: projectPortalRow matches projectPortalToCloudState and exclusion list defines revealed relay fields', () => {
  const portal = makeLivePortal({
    overrides: {
      residents: [makePortalResident({ directoryCode: '1', name: 'ALICE', phone: '555-0100' })],
      vendors: [makePortalVendor({ directoryCode: '900', name: 'BOB' })],
    },
  });
  const state = projectPortalState(portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
  const res0 = portal.residents[0];
  const ven0 = portal.vendors[0];
  assert.ok(res0 && ven0);
  assert.deepEqual(projectPortalRow(res0, 'resident', 3), state.entries['001']);
  assert.deepEqual(projectPortalRow(ven0, 'vendor', 3), state.entries['900']);
  assert.deepEqual(PORTAL_POST_APPLY_EXCLUDED_FIELDS.revealedExpansionRelayMeta.fields, [
    'header',
    'description',
    'holdOpen',
  ]);
});

test('Z-14: validatePlannedSteps checks every duplicate card copy for unreadable notes', () => {
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, { code: '001', name: 'ALICE', phone: '5550101', cards: [101] });
  const working = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const portal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'ALICE',
          phone: '555-0101',
          cards: [
            { device: '00101', notes: 'Readable first copy' },
            { device: '00101', notes: null },
          ],
        }),
      ],
    },
  });
  const step: CloudStep = {
    stepId: 'del_dup',
    kind: 'delete_device',
    tab: 'resident',
    directoryCode: '001',
    device: '00101',
  };
  const blockers = validatePlannedSteps([step], portal, working, CAPTURED_VOCAB, {
    cardNotesLoaded: true,
  });
  assert.equal(blockers[0]?.code, 'CLOUD_CARD_NOTES_UNREADABLE');
  assert.equal(blockers[0]?.message.includes('00101'), false, 'AA-9: no card number');
  assert.equal(blockers[0]?.message.includes('ALICE'), false, 'AA-9: no name');
});

interface PlannerTraceSpec {
  boardEdits: Record<string, string>;
  nonMemPlus?: boolean;
  setup?: (bufs: ReturnType<typeof makeEmptyBuffers>) => void;
  trackerTarget?: TrackerIntent | null;
  baseTracker?: TrackerIntent | null;
}

const PLANNER_TRACE_SPECS = new Map<string, PlannerTraceSpec>([
  [
    'tracker-master-off-then-strike-times',
    {
      boardEdits: { relay1Time: '5', relay2Time: '6' },
      trackerTarget: { enabled: false, tracker1: false, tracker2: false },
      baseTracker: { enabled: true, tracker1: false, tracker2: true },
    },
  ],
  [
    'tracker-re-enable-after-master-off-child-hidden',
    {
      boardEdits: { relay1Time: '0', relay2Time: '0' },
      trackerTarget: { enabled: true, tracker1: false, tracker2: true },
      baseTracker: { enabled: false, tracker1: false, tracker2: false },
    },
  ],
  [
    'sysinfo-plus-tracker-on-plus-relay-time',
    {
      boardEdits: { talkTime: '2:00', relay0Time: '9', relay1Time: '0', relay2Time: '0' },
      trackerTarget: { enabled: true, tracker1: false, tracker2: true },
      baseTracker: { enabled: false, tracker1: false, tracker2: false },
    },
  ],
  [
    'hold-open-relay-with-strike-time',
    { boardEdits: { holdOpenRelay0: '10000000', relay0Time: '9' } },
  ],
  [
    'hold-open-multi-slot',
    {
      boardEdits: {
        holdOpen1Begin: '08:00',
        holdOpen1Days: '0111110',
        holdOpen2Begin: '09:00',
        holdOpen2Days: '0111110',
      },
    },
  ],
  [
    'card-swap-no-owner-update',
    {
      boardEdits: {},
      setup: (b) =>
        writeResidentEntry(b, 0, { code: '001', name: 'ALICE', phone: '5550100', cards: [202] }),
    },
  ],
  [
    'card-move-unpadded-codes',
    {
      boardEdits: {},
      setup: (b) => {
        writeResidentEntry(b, 0, { code: '001', name: 'ALICE', phone: '5550101', cards: [] });
        writeResidentEntry(b, 1, { code: '002', name: 'BOB', phone: '5550102', cards: [101] });
      },
    },
  ],
  [
    'card-add-with-owner-update-order',
    {
      boardEdits: {},
      setup: (b) => {
        writeResidentEntry(b, 0, {
          code: '001',
          name: 'ALICE',
          phone: '5550101',
          sec: 2,
          elev: 1,
          cards: [606],
        });
      },
    },
  ],
  [
    'blank-card-add-writes-label-first',
    {
      boardEdits: {},
      nonMemPlus: true,
      setup: (b) => {
        writeResidentEntry(b, 0, {
          code: '001',
          name: 'BLANK',
          phone: '5550101',
          noLevel: true,
          cards: [707],
        });
      },
    },
  ],
  [
    'entry-code-freed-by-update-before-add',
    {
      boardEdits: {},
      setup: (b) => {
        writeResidentEntry(b, 0, { code: '001', name: 'ALICE', phone: '5550101' });
        writeResidentEntry(b, 1, {
          code: '002',
          name: 'BOB',
          phone: '5550102',
          entryCode: '1234',
        });
      },
    },
  ],
  [
    'new-owner-with-card',
    {
      boardEdits: {},
      setup: (b) =>
        writeResidentEntry(b, 0, { code: '001', name: 'NEWBIE', phone: '5550199', cards: [303] }),
    },
  ],
  [
    'tab-switch-res-to-ven',
    {
      boardEdits: {},
      setup: (b) =>
        writeResidentEntry(b, 0, {
          code: '010',
          name: 'SWITCH',
          vendor: true,
          sec: 1,
          elev: 1,
          cards: [404],
        }),
    },
  ],
  [
    'tab-switch-ven-to-res-and-scalar-updates',
    {
      boardEdits: {},
      setup: (b) => {
        writeResidentEntry(b, 0, { code: '001', name: 'NEW RES', phone: '5550101' });
        writeResidentEntry(b, 1, { code: '900', name: 'NEW VEN', vendor: true, sec: 1, elev: 1 });
        writeResidentEntry(b, 2, { code: '901', name: 'DEL VEN', phone: '5550901', cards: [505] });
      },
    },
  ],
  [
    'holiday-toggle-on-with-tz4',
    { boardEdits: { holidaysForSecurity: 'Yes', sec2tz4Relays: '1000000000000000000' } },
  ],
  [
    'all-remaining-screens',
    {
      boardEdits: {
        facilityEnabled: 'Yes',
        facilityCode1: '42',
        elevator1Time: '30',
        relay0Elevators: '10000000',
        systemMessage: 'HELLO GATE',
        apbMode: 'Passive',
      },
    },
  ],
  [
    'tracker-on-with-4-relay-screens',
    {
      boardEdits: {
        relay1Time: '0',
        relay2Time: '0',
        holdOpenRelay0: '10000000',
        sec2tz4Relays: '1000000000000000000',
        apbMode: 'Passive',
        apbRelaysIn: '0',
        relay0Elevators: '10000000',
      },
      trackerTarget: { enabled: true, tracker1: false, tracker2: true },
      baseTracker: { enabled: false, tracker1: false, tracker2: false },
    },
  ],
  [
    'tracker-off-with-4-relay-screens',
    {
      boardEdits: {
        relay1Time: '5',
        relay2Time: '6',
        holdOpenRelay0: '10000000',
        sec2tz4Relays: '1000000000000000000',
        apbMode: 'Passive',
        apbRelaysIn: '0',
        relay0Elevators: '10000000',
      },
      trackerTarget: { enabled: false, tracker1: false, tracker2: false },
      baseTracker: { enabled: true, tracker1: false, tracker2: true },
    },
  ],
  [
    'tracker-seq-1-on-to-off-restore',
    {
      boardEdits: { relay1Time: '5', relay2Time: '6' },
      trackerTarget: { enabled: false, tracker1: false, tracker2: false },
      baseTracker: { enabled: true, tracker1: false, tracker2: true },
    },
  ],
  [
    'tracker-seq-2-off-to-on',
    {
      boardEdits: { relay1Time: '0', relay2Time: '0' },
      trackerTarget: { enabled: true, tracker1: false, tracker2: true },
      baseTracker: { enabled: false, tracker1: false, tracker2: false },
    },
  ],
]);

function makeNonMemPlusBuffers(): ReturnType<typeof makeEmptyBuffers> {
  const bufs = makeEmptyBuffers(255);
  bufs.names[0xfb] = 0x00;
  return bufs;
}

function buildBoardFromSpec(spec: PlannerTraceSpec): { base: CloudState; working: CloudState } {
  const bBufs = spec.nonMemPlus ? makeNonMemPlusBuffers() : makeEmptyBuffers(255);
  const wBufs = applyBoardSettings(cloneBuffers(bBufs), spec.boardEdits);
  spec.setup?.(wBufs);
  return {
    base: projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
      tracker: spec.baseTracker ?? undefined,
    }),
    working: projectBoardToCloudState(wBufs, decodeBoard(wBufs), {
      tracker: spec.trackerTarget ?? undefined,
    }),
  };
}

test('Z-T: recorded step-traces.json (all 18 step kinds) and hand-authored repro traces match step model and post-apply', () => {
  interface TraceEntry {
    name: string;
    source: 'planner' | 'manual';
    before: PortalContent;
    steps: CloudStep[];
    after: PortalContent;
    changedSecKeys: Set<string>;
    assumptions: string[];
  }
  const freezeDeep = <T>(val: T): T => {
    if (val && typeof val === 'object' && !Object.isFrozen(val)) {
      Object.freeze(val);
      for (const child of Object.values(val)) freezeDeep(child);
    }
    return val;
  };
  const cloneSet = (node: unknown, path: readonly (string | number)[], value: unknown): unknown => {
    if (Array.isArray(node)) {
      const items: unknown[] = node;
      const next = [...items];
      const seg = Number(path[0]);
      next[seg] = path.length === 1 ? value : cloneSet(items[seg], path.slice(1), value);
      return next;
    }
    const rec = node as Record<string, unknown>;
    const key = String(path[0]);
    return {
      ...rec,
      [key]: path.length === 1 ? value : cloneSet(rec[key], path.slice(1), value),
    };
  };
  // Parse every trace portal with the real sidecar client schema (no copied normalization rules).
  const parseTracePortal = (rawPortal: unknown, cardNotes?: OwnerCardNotes[]): PortalContent => {
    const parsed = portalProjectionSchema.parse(rawPortal);
    if (!cardNotes || cardNotes.length === 0) return parsed;
    const merged = mergeCardNotes(parsed, cardNotes);
    assert.equal(merged.conflict, null, 'trace cardNotes must merge cleanly');
    return merged.portal;
  };
  const compact = JSON.parse(
    fs.readFileSync(new URL('./fixtures/step-traces.json', import.meta.url), 'utf8'),
  ) as CompactTraceFile<unknown, PlannedOwnerBefore, CloudStep, OwnerCardNotes>;
  const raw = compact.cases.map((tc): TraceEntry => {
    const expanded = expandTrace(compact, tc);
    const changedSecKeys = new Set<string>(['02:4']);
    for (const ptr of Object.keys(tc.after)) {
      const m = /^\/securityLevels\/([^/]+)/.exec(ptr);
      if (m?.[1]) changedSecKeys.add(m[1].replaceAll('~1', '/').replaceAll('~0', '~'));
    }
    return {
      name: expanded.name,
      source: expanded.source,
      before: parseTracePortal(expanded.before, expanded.beforeCardNotes),
      after: freezeDeep(parseTracePortal(expanded.after, expanded.afterCardNotes)),
      steps: expanded.steps,
      changedSecKeys,
      assumptions: expanded.assumptions,
    };
  });

  const ALL_STEP_KINDS: ReadonlyArray<CloudStep['kind']> = [
    'add_device',
    'add_resident',
    'add_vendor',
    'delete_device',
    'delete_resident',
    'delete_vendor',
    'update_anti_pass_back',
    'update_elevator_references',
    'update_facility_codes',
    'update_hold_open',
    'update_holidays',
    'update_relay_elevator',
    'update_relays',
    'update_resident',
    'update_security_level',
    'update_system_info',
    'update_system_message',
    'update_vendor',
  ];
  assert.ok(raw.length > 0, 'api/test/fixtures/step-traces.json must be non-empty');
  const seenKinds = new Set<string>(raw.flatMap((t) => t.steps.map((s) => s.kind)));
  assert.deepEqual(
    [...seenKinds].sort(),
    ALL_STEP_KINDS,
    'step-traces.json must cover all 18 step kinds',
  );

  // Strict structural comparison honoring only PORTAL_POST_APPLY_EXCLUDED_FIELDS.
  const excludedTop = new Set<string>(PORTAL_POST_APPLY_EXCLUDED_FIELDS.fetchedAt.fields);
  const excludedAdded = new Set<string>(PORTAL_POST_APPLY_EXCLUDED_FIELDS.addedOwnerId.fields);
  const excludedSummary = new Set<string>(
    PORTAL_POST_APPLY_EXCLUDED_FIELDS.ownerCardSummary.fields,
  );
  const excludedRevealed = new Set<string>(
    PORTAL_POST_APPLY_EXCLUDED_FIELDS.revealedExpansionRelayMeta.fields,
  );
  const excludedRelayHoldOpen = new Set<string>(
    PORTAL_POST_APPLY_EXCLUDED_FIELDS.relayHoldOpenIndicator.fields,
  );

  const dirDigitsOf = (portal: PortalContent): number => {
    const digitsText = portal.systemInfo.digitsInDirCode.trim();
    return /^[1-4]$/.test(digitsText) ? Number(digitsText) : 3;
  };

  const diffValues = (a: unknown, b: unknown, path: string, out: string[]): void => {
    if (a === b || Object.is(a, b)) return;
    if (typeof a !== typeof b || a === null || b === null) {
      out.push(`${path}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
      return;
    }
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
        out.push(`${path}: len mismatch`);
        return;
      }
      for (let i = 0; i < a.length; i++) diffValues(a[i], b[i], `${path}[${i}]`, out);
      return;
    }
    if (typeof a === 'object') {
      const aObj = a as Record<string, unknown>;
      const bObj = b as Record<string, unknown>;
      for (const k of new Set([...Object.keys(aObj), ...Object.keys(bObj)])) {
        diffValues(aObj[k], bObj[k], path ? `${path}.${k}` : k, out);
      }
      return;
    }
    out.push(`${path}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
  };

  const diffOwnerRows = (
    name: string,
    label: 'residents' | 'vendors',
    mRows: ReadonlyArray<PortalContent['residents'][number] | PortalContent['vendors'][number]>,
    aRows: ReadonlyArray<PortalContent['residents'][number] | PortalContent['vendors'][number]>,
    addedCodes: ReadonlySet<string>,
    cardChangedCodes: ReadonlySet<string>,
    padWidth: number,
    diffs: string[],
  ): void => {
    assert.equal(mRows.length, aRows.length, `${name}: ${label} length mismatch`);
    for (let i = 0; i < mRows.length; i++) {
      const mr = mRows[i];
      const ar = aRows[i];
      assert.ok(mr && ar);
      const norm = normalizeDirectoryCode(mr.directoryCode, padWidth);
      const isAdded = addedCodes.has(norm);
      const cardsChanged = isAdded || cardChangedCodes.has(norm);
      const mRec = mr as unknown as Record<string, unknown>;
      const aRec = ar as unknown as Record<string, unknown>;
      for (const fk of new Set([...Object.keys(mRec), ...Object.keys(aRec)])) {
        if (isAdded && excludedAdded.has(fk)) continue;
        if (cardsChanged && excludedSummary.has(fk)) continue;
        diffValues(mRec[fk], aRec[fk], `${label}[${i}].${fk}`, diffs);
      }
    }
  };

  const diffRelays = (
    name: string,
    modeledCfg: PortalContent['relaysConfig'],
    afterCfg: PortalContent['relaysConfig'],
    revealed: ReadonlySet<number>,
    diffs: string[],
  ): void => {
    for (const flag of [
      'tracker1Available',
      'tracker1Enabled',
      'tracker2Available',
      'tracker2Enabled',
    ] as const) {
      diffValues(modeledCfg[flag], afterCfg[flag], `relaysConfig.${flag}`, diffs);
    }
    assert.equal(
      modeledCfg.relays.length,
      afterCfg.relays.length,
      `${name}: relays length mismatch`,
    );
    for (let i = 0; i < modeledCfg.relays.length; i++) {
      const mr = modeledCfg.relays[i];
      const ar = afterCfg.relays[i];
      assert.ok(mr && ar);
      const mrRec = mr as unknown as Record<string, unknown>;
      const arRec = ar as unknown as Record<string, unknown>;
      for (const rk of new Set([...Object.keys(mrRec), ...Object.keys(arRec)])) {
        if (excludedRelayHoldOpen.has(rk)) continue;
        if (revealed.has(mr.index) && excludedRevealed.has(rk)) continue;
        diffValues(mrRec[rk], arRec[rk], `relaysConfig.relays[${i}].${rk}`, diffs);
      }
    }
  };

  for (const t of raw) {
    const padWidth = dirDigitsOf(t.before);
    const modeled = applyStepsToPortal(t.before, t.steps);
    const addedCodes = new Set<string>();
    const cardChangedCodes = new Set<string>();
    const preRelays = new Set(t.before.relaysConfig.relays.map((r) => r.index));
    const t1Enabled = t.steps.some(
      (s) => s.kind === 'update_relays' && s.options?.tracker1Enabled === true,
    );
    const t2Enabled = t.steps.some(
      (s) => s.kind === 'update_relays' && s.options?.tracker2Enabled === true,
    );
    const revealed = new Set<number>();
    if (t2Enabled) {
      for (let i = 3; i <= 10; i++) if (!preRelays.has(i)) revealed.add(i);
    }
    if (t1Enabled) {
      for (let i = 11; i <= 18; i++) if (!preRelays.has(i)) revealed.add(i);
    }
    for (const s of t.steps) {
      if (s.kind === 'add_resident' || s.kind === 'add_vendor') {
        const code = normalizeDirectoryCode(s.data.directoryCode ?? '', padWidth);
        addedCodes.add(code);
        cardChangedCodes.add(code);
      } else if (s.kind === 'add_device' || s.kind === 'delete_device') {
        cardChangedCodes.add(normalizeDirectoryCode(s.directoryCode, padWidth));
      }
    }

    const diffs: string[] = [];
    const mRec = modeled as unknown as Record<string, unknown>;
    const aRec = t.after as unknown as Record<string, unknown>;
    for (const key of new Set([...Object.keys(mRec), ...Object.keys(aRec)])) {
      if (excludedTop.has(key)) continue;
      if (key === 'residents') {
        diffOwnerRows(
          t.name,
          'residents',
          modeled.residents,
          t.after.residents,
          addedCodes,
          cardChangedCodes,
          padWidth,
          diffs,
        );
        continue;
      }
      if (key === 'vendors') {
        diffOwnerRows(
          t.name,
          'vendors',
          modeled.vendors,
          t.after.vendors,
          addedCodes,
          cardChangedCodes,
          padWidth,
          diffs,
        );
        continue;
      }
      if (key === 'relaysConfig') {
        diffRelays(t.name, modeled.relaysConfig, t.after.relaysConfig, revealed, diffs);
        continue;
      }
      diffValues(mRec[key], aRec[key], key, diffs);
    }
    assert.deepEqual(diffs, [], `${t.name}: step model disagreed with recorded trace`);

    // BB-12: verify recorded after against the ORIGINAL working board state and resolved Tracker
    // target (never reconstructed from t.after).
    const spec = t.source === 'planner' ? PLANNER_TRACE_SPECS.get(t.name) : undefined;
    if (t.source === 'planner') assert.ok(spec, `Z-T: missing planner spec for ${t.name}`);
    const working = spec
      ? buildBoardFromSpec(spec).working
      : projectPortalState(t.after, { blankLevel: '1', vocab: CAPTURED_VOCAB });
    const resolvedTracker = resolveTrackerTarget({
      saved: spec?.trackerTarget ?? null,
      proven: null,
      beforeChain: null,
      live: {
        enabled: t.before.systemInfo.trackerEnabled,
        tracker1: t.before.relaysConfig.tracker1Enabled,
        tracker2: t.before.relaysConfig.tracker2Enabled,
      },
    });
    const exp = expectedPortalAfter(t.before, t.steps);
    assert.deepEqual(
      verifyPostApplyIntent(working, t.after, {
        blankLevel: spec?.nonMemPlus ? '' : '1',
        vocab: CAPTURED_VOCAB,
        trackerTarget: resolvedTracker.value,
        preflightPortal: t.before,
        stepPlan: t.steps,
        expectedPortal: exp,
      }),
      { ok: true, conflicts: [] },
      `${t.name}: verifyPostApplyIntent rejected recorded after`,
    );

    const flip = (v: unknown): unknown => {
      if (typeof v === 'boolean') return !v;
      if (typeof v === 'number') return v + 1;
      if (typeof v === 'string') return v === '' ? 'MUTATED' : `${v}!`;
      return 'MUTATED';
    };
    // Structural-sharing mutation check using t.after as expectedPortal (proven equal to
    // expectedPortalAfter above) so unchanged branches hit reference-equality fast paths.
    // Mutates every non-securityLevels leaf (every array element, zero caps) plus every
    // securityLevels record changed in this trace and 02:4 (all relays, days, and floors).
    const walkTrace = (
      sample: unknown,
      path: readonly (string | number)[],
      label: string,
      inRevealedRelay: boolean,
      inAddedOwner: boolean,
      inCardChangedOwner: boolean,
    ): void => {
      if (label === 'fetchedAt') return;
      const leafKey = path[path.length - 1];
      if (inAddedOwner && leafKey !== undefined && excludedAdded.has(String(leafKey))) return;
      if (inCardChangedOwner && leafKey !== undefined && excludedSummary.has(String(leafKey))) {
        return;
      }
      if (inRevealedRelay && leafKey !== undefined && excludedRevealed.has(String(leafKey))) {
        return;
      }
      if (/^relaysConfig\.relays\[\d+\]\.holdOpen$/.test(label)) return;
      if (
        !t.after.systemInfo.trackerEnabled &&
        (label === 'relaysConfig.tracker1Enabled' || label === 'relaysConfig.tracker2Enabled')
      ) {
        return;
      }
      if (sample === null) return;
      if (typeof sample !== 'object') {
        const bad = cloneSet(t.after, path, flip(sample)) as PortalContent;
        const res = verifyPostApplyIntent(working, bad, {
          blankLevel: '1',
          vocab: CAPTURED_VOCAB,
          trackerTarget: resolvedTracker.value,
          preflightPortal: t.before,
          stepPlan: t.steps,
          expectedPortal: t.after,
        });
        assert.equal(res.ok, false, `${t.name}: verifyPostApplyIntent accepted mutated ${label}`);
        return;
      }
      if (Array.isArray(sample)) {
        for (let i = 0; i < sample.length; i++) {
          const elem: unknown = sample[i];
          const isRel =
            label === 'relaysConfig.relays' &&
            typeof elem === 'object' &&
            elem !== null &&
            revealed.has(Number(Reflect.get(elem, 'index')));
          const elemNorm =
            (label === 'residents' || label === 'vendors') &&
            typeof elem === 'object' &&
            elem !== null
              ? normalizeDirectoryCode(String(Reflect.get(elem, 'directoryCode')), padWidth)
              : '';
          walkTrace(
            elem,
            [...path, i],
            `${label}[${i}]`,
            isRel,
            elemNorm !== '' && addedCodes.has(elemNorm),
            elemNorm !== '' && cardChangedCodes.has(elemNorm),
          );
        }
        return;
      }
      for (const [ck, cv] of Object.entries(sample)) {
        if (label === 'securityLevels' && !t.changedSecKeys.has(ck)) continue;
        walkTrace(
          cv,
          [...path, ck],
          label ? `${label}.${ck}` : ck,
          inRevealedRelay,
          inAddedOwner,
          inCardChangedOwner,
        );
      }
    };
    walkTrace(t.after, [], '', false, false, false);
  }

  // Hand-authored oracle trace with valid Series 30 formats for full verifyPostApplyIntent check.
  const holBefore = makeLivePortal();
  holBefore.holidays.holidaysForSecurityLevels = false;
  if (holBefore.securityLevels['02:4']) {
    holBefore.securityLevels['02:4'].timeZoneLabel = 'TZ4';
    holBefore.securityLevels['02:4'].isHolidayMode = false;
  }
  const holAfter = structuredClone(holBefore);
  holAfter.holidays.holidaysForSecurityLevels = true;
  for (const cfg of Object.values(holAfter.securityLevels)) {
    if (cfg.timeZone === 4) {
      cfg.timeZoneLabel = 'HOL';
      cfg.isHolidayMode = true;
    }
  }
  if (holAfter.securityLevels['02:4']) {
    holAfter.securityLevels['02:4'].relays[0] = true;
  }
  const holBufs = applyBoardSettings(makeEmptyBuffers(255), {
    holidaysForSecurity: 'Yes',
    sec2tz4Relays: '1000000000000000000',
  });
  const holWorking = projectBoardToCloudState(holBufs, decodeBoard(holBufs));
  const beforeSec = holBefore.securityLevels['02:4'];
  const afterSec = holAfter.securityLevels['02:4'];
  assert.ok(beforeSec && afterSec);
  const holSteps: CloudStep[] = [
    {
      stepId: 't_hol_1',
      kind: 'update_holidays',
      config: structuredClone(holAfter.holidays),
      expectedBefore: structuredClone(holBefore.holidays),
    },
    {
      stepId: 't_sec_2',
      kind: 'update_security_level',
      config: {
        level: '02',
        timeZone: 4,
        description: beforeSec.description,
        beginTime: beforeSec.beginTime,
        endTime: beforeSec.endTime,
        days: structuredClone(beforeSec.days),
        relays: { ...afterSec.relays },
        floors: structuredClone(beforeSec.floors),
      },
      expectedBefore: {
        level: '02',
        timeZone: 4,
        description: beforeSec.description,
        beginTime: beforeSec.beginTime,
        endTime: beforeSec.endTime,
        days: structuredClone(beforeSec.days),
        relays: { ...beforeSec.relays },
        floors: structuredClone(beforeSec.floors),
      },
    },
  ];

  assert.deepEqual(applyStepsToPortal(holBefore, holSteps), holAfter);
  assert.deepEqual(
    verifyPostApplyIntent(holWorking, holAfter, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      preflightPortal: holBefore,
      stepPlan: holSteps,
    }),
    { ok: true, conflicts: [] },
  );
  const mutatedHol = structuredClone(holAfter);
  mutatedHol.systemInfo.talkTime = '05:00';
  assert.equal(
    verifyPostApplyIntent(holWorking, mutatedHol, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      preflightPortal: holBefore,
      stepPlan: holSteps,
    }).ok,
    false,
  );
});

// --- 13. Wave 3 Round 7 tests (AA-4, AA-6, AA-7, AA-8, AA-9, AA-10, AA-11, AA-12, AA-14) ---

test('AA-4: owners carries each existing touched owner once; directory/device steps omit expectedBefore; 320x25 card switch fits 4 MiB', () => {
  const bBufs = makeEmptyBuffers(255);
  const wBufs = makeEmptyBuffers(255);
  const resRows = [];
  for (let i = 0; i < 320; i++) {
    const code = String(i + 1).padStart(3, '0');
    const cards = Array.from({ length: 25 }, (_, c) => i * 25 + c + 1);
    writeResidentEntry(bBufs, i, { code, name: `RES ${i}`, phone: '5550100', cards });
    writeResidentEntry(wBufs, i, { code, name: `RES ${i}`, vendor: true, sec: 1, elev: 1, cards });
    resRows.push(
      makePortalResident({
        id: `r-${i}`,
        directoryCode: code,
        name: `RES ${i}`,
        phone: '555-0100',
        notes: 'O'.repeat(80),
        cards: cards.map((n) => ({
          device: String(n).padStart(5, '0'),
          notes: 'N'.repeat(80),
        })),
      }),
    );
  }
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const portal = makeLivePortal({ overrides: { residents: resRows } });
  const plan = planCloudSteps(base, working, portal, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    carriedNotes: carryNotes(portal, null),
    cardNotesLoaded: true,
  });
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.owners.length, 320, 'each touched existing owner appears once');
  for (const s of plan.steps) {
    if (
      s.kind === 'delete_resident' ||
      s.kind === 'delete_vendor' ||
      s.kind === 'add_resident' ||
      s.kind === 'add_vendor' ||
      s.kind === 'update_resident' ||
      s.kind === 'update_vendor' ||
      s.kind === 'delete_device' ||
      s.kind === 'add_device'
    ) {
      assert.equal('expectedBefore' in s, false, `${s.kind} must omit expectedBefore`);
    }
  }
  const payloadBytes = Buffer.byteLength(
    JSON.stringify({ owners: plan.owners, steps: plan.steps }),
    'utf8',
  );
  assert.ok(payloadBytes < 4 * 1024 * 1024, `expected < 4 MiB, got ${payloadBytes} bytes`);
});

test('AA-6: Relays holdOpen indicator is omitted from expectedBefore and accepted when updated by Hold Open', () => {
  const bBufs = makeEmptyBuffers(255);
  const wBufs = applyBoardSettings(makeEmptyBuffers(255), {
    holdOpenRelay0: '10000000',
    relay0Time: '9',
  });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const preflight = makeLivePortal();
  const plan = planCloudSteps(base, working, preflight, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(plan.blockers, []);
  const relayStep = plan.steps.find(
    (s): s is Extract<CloudStep, { kind: 'update_relays' }> => s.kind === 'update_relays',
  );
  assert.ok(relayStep);
  for (const r of relayStep.expectedBefore.relays) {
    assert.equal('holdOpen' in r, false, 'update_relays expectedBefore must omit holdOpen');
  }
  const expected = expectedPortalAfter(preflight, plan.steps);
  const liveAfter = structuredClone(expected);
  const r0 = liveAfter.relaysConfig.relays.find((r) => r.index === 0);
  if (r0) r0.holdOpen = true;
  assert.deepEqual(
    verifyPostApplyIntent(working, liveAfter, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      expectedPortal: expected,
      preflightPortal: preflight,
      stepPlan: plan.steps,
    }),
    { ok: true, conflicts: [] },
  );
});

test('AA-7 / BB-4: resolveTrackerTarget returns { value, source } and nextBeforeChainTracker preserves chain origin', () => {
  const a = { enabled: true, tracker1: true, tracker2: false };
  const b = { enabled: true, tracker1: false, tracker2: true };
  const c = { enabled: false, tracker1: false, tracker2: false };
  const d = { enabled: true, tracker1: true, tracker2: true };
  assert.deepEqual(resolveTrackerTarget({ saved: a, proven: b, beforeChain: c, live: d }), {
    value: a,
    source: 'saved',
  });
  assert.deepEqual(resolveTrackerTarget({ saved: null, proven: b, beforeChain: c, live: d }), {
    value: b,
    source: 'proven',
  });
  assert.deepEqual(resolveTrackerTarget({ saved: null, proven: null, beforeChain: c, live: d }), {
    value: c,
    source: 'before_chain',
  });
  assert.deepEqual(
    resolveTrackerTarget({ saved: null, proven: null, beforeChain: null, live: d }),
    { value: d, source: 'live' },
  );
  assert.deepEqual(
    resolveTrackerTarget({ saved: null, proven: null, beforeChain: null, live: null }),
    { value: null, source: null },
  );
  assert.deepEqual(nextBeforeChainTracker(c, d), c);
  assert.deepEqual(nextBeforeChainTracker(null, d), d);
  assert.equal(nextBeforeChainTracker(null, null), null);

  // Reverted saved preference (working.tracker === null) uses resolved target (proven = Tracker 2 on, portal = off).
  const bBufs = applyBoardSettings(makeEmptyBuffers(255), { relay2Time: '0' });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const working = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const liveOff = makeLivePortal({ trackerEnabled: false });
  const resolved = resolveTrackerTarget({ saved: null, proven: b, beforeChain: null, live: c });
  const conflict = checkPortalConflicts({
    base,
    working,
    portal: liveOff,
    trackerTarget: resolved.value,
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(conflict?.recovery, 'overwrite');
  assert.ok(conflict?.conflicts.some((item) => item.fields.includes('tracker')));

  const plan = planCloudSteps(base, working, liveOff, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    trackerTarget: resolved.value,
  });
  assert.deepEqual(plan.blockers, []);
  const after = expectedPortalAfter(liveOff, plan.steps);
  assert.deepEqual(
    verifyPostApplyIntent(working, after, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      trackerTarget: resolved.value,
      expectedPortal: after,
      preflightPortal: liveOff,
      stepPlan: plan.steps,
    }),
    { ok: true, conflicts: [] },
  );
});

test('AA-8: verifyCloudSend rejects duplicate normalized directory codes on raw names.bin rows across both memory profiles', () => {
  for (const mode of [10, 255] as const) {
    const frozen = makeEmptyBuffers(mode);
    writeResidentEntry(frozen, 0, { code: '001', name: 'ALICE', phone: '5550101' });
    const pulled = makeEmptyBuffers(mode);
    writeResidentEntry(pulled, 0, { code: '1', name: 'SHADOW', hidden: true });
    writeResidentEntry(pulled, 1, { code: '001', name: 'ALICE', phone: '5550101' });
    const toFiles = (b: ReturnType<typeof makeEmptyBuffers>) => ({
      'names.bin': b.names,
      'phone.bin': b.phone,
      'cards.bin': b.cards,
    });
    const res = verifyCloudSend({
      pulledFiles: toFiles(pulled),
      frozenWorkingFiles: toFiles(frozen),
      frozenWorkingMode: mode,
      decodeWorking: (files, m) =>
        decodeBoard({
          names: files['names.bin'] ?? Buffer.alloc(0),
          phone: files['phone.bin'] ?? Buffer.alloc(0),
          cards: files['cards.bin'] ?? Buffer.alloc(0),
          areaCodeMode: m ?? mode,
        }),
      modeEvidence: () => mode,
      checkRoundTrip: () => ({ ok: true, problems: [] }),
    });
    assert.equal(res.ok, false, `mode ${mode}: duplicate raw rows must fail verifyCloudSend`);
    assert.equal(res.reason, 'directory_conflict');
    assert.deepEqual(res.conflicts, [
      { kind: 'resident', directoryCode: '001', fields: ['directoryCode'] },
    ]);

    // Base and working images also reject duplicate raw codes as blockers.
    const dupState = projectBoardToCloudState(pulled, decodeBoard(pulled));
    const cleanState = projectBoardToCloudState(frozen, decodeBoard(frozen));
    assert.ok(
      cloudPortalSendBlockers(cleanState, dupState, null, CAPTURED_VOCAB).some(
        (b) => b.code === 'CLOUD_DIRECTORY_CONFLICT',
      ),
    );
    assert.ok(
      cloudPortalSendBlockers(dupState, cleanState, null, CAPTURED_VOCAB).some(
        (b) => b.code === 'CLOUD_DIRECTORY_CONFLICT',
      ),
    );
  }
});

test('AA-9: no marker name, note, phone, card, or code leaks into blockers or conflicts outside directoryCode', () => {
  const MARKER_NAME_A = 'ZQXALICE';
  const MARKER_NAME_B = 'ZQXBOB';
  const MARKER_NOTE = 'ZQXSECRETNOTE';
  const MARKER_PHONE = '5559876';
  const MARKER_CARD = '49321';
  const MARKER_CODE_A = '731';
  const MARKER_CODE_B = '732';
  const MARKER_DISPLAY = 'ZQXDISPLAYMARKER';
  // BB-10: DK Cloud blockers may identify entries by directory code, never by name, note,
  // phone, card, or raw setting values (including apbResyncList codes).
  const MARKERS = [
    MARKER_NAME_A,
    MARKER_NAME_B,
    MARKER_NOTE,
    MARKER_PHONE,
    MARKER_CARD,
    MARKER_DISPLAY,
  ];

  const stripAllowedDirectoryCode = (value: unknown): string => {
    const scrub = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(scrub);
      if (v && typeof v === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, child] of Object.entries(v)) {
          if (k === 'directoryCode') continue;
          out[k] = scrub(child);
        }
        return out;
      }
      return v;
    };
    return JSON.stringify(scrub(value));
  };
  const assertClean = (label: string, payload: unknown): void => {
    const text = stripAllowedDirectoryCode(payload);
    for (const marker of MARKERS) {
      assert.equal(text.includes(marker), false, `AA-9 leak "${marker}" in ${label}: ${text}`);
    }
  };

  const bClean = makeEmptyBuffers(255);
  const wHazards = makeEmptyBuffers(255);
  writeResidentEntry(wHazards, 0, {
    code: MARKER_CODE_A,
    name: MARKER_NAME_A,
    phone: MARKER_PHONE,
    floor: 7,
    noLevel: true,
    cards: [Number(MARKER_CARD)],
  });
  writeResidentEntry(wHazards, 1, {
    code: MARKER_CODE_B,
    name: MARKER_NAME_B,
    vendor: true,
    phone: MARKER_PHONE,
    sec: 1,
    elev: 1,
    cards: [Number(MARKER_CARD)],
  });
  writeUnassignedCard(wHazards, Number(MARKER_CARD));
  const wApb = applyBoardSettings(cloneBuffers(wHazards), {
    apbResyncAll: 'Yes',
    apbResyncList: `${MARKER_CODE_A},${MARKER_CODE_B},,,`,
    displayLine1: MARKER_DISPLAY,
  });
  const dupPortal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: MARKER_CODE_A,
          name: MARKER_NAME_A,
          phone: MARKER_PHONE,
          notes: MARKER_NOTE,
          cards: [{ device: MARKER_CARD, notes: null }],
        }),
      ],
      vendors: [
        makePortalVendor({
          directoryCode: MARKER_CODE_B,
          name: MARKER_NAME_B,
          notes: MARKER_NOTE,
          cards: [{ device: MARKER_CARD, notes: null }],
        }),
      ],
    },
  });

  const base = projectBoardToCloudState(bClean, decodeBoard(bClean));
  const working = projectBoardToCloudState(wApb, decodeBoard(wApb));
  working.settings.systemMessage = `${MARKER_DISPLAY} OVER TWENTY SEVEN CHARS`;
  assertClean(
    'cloudPortalSendBlockers',
    cloudPortalSendBlockers(base, working, dupPortal, CAPTURED_VOCAB),
  );
  assertClean('cloudSendBlockers', cloudSendBlockers(base, working, dupPortal, CAPTURED_VOCAB));
  assertClean(
    'checkPortalConflicts',
    checkPortalConflicts({
      base,
      working,
      portal: dupPortal,
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    }),
  );
  assertClean(
    'validatePlannedSteps',
    validatePlannedSteps(
      [
        {
          stepId: 'd1',
          kind: 'delete_device',
          tab: 'resident',
          directoryCode: MARKER_CODE_A,
          device: MARKER_CARD,
        },
      ],
      dupPortal,
      working,
      CAPTURED_VOCAB,
      { cardNotesLoaded: true },
    ),
  );

  // Also verify post-apply owner diffs return structured { kind, directoryCode, fields }
  // instead of embedding owner codes inside a setting conflict's field paths.
  const expOwnerPortal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: MARKER_CODE_A,
          name: MARKER_NAME_A,
          phone: MARKER_PHONE,
          notes: MARKER_NOTE,
          cards: [{ device: MARKER_CARD, notes: MARKER_NOTE }],
        }),
      ],
    },
  });
  const driftedOwnerPortal = structuredClone(expOwnerPortal);
  if (driftedOwnerPortal.residents[0]) {
    driftedOwnerPortal.residents[0].phone = '555-0000';
  }
  const driftedWorking = projectPortalState(driftedOwnerPortal, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  const postApplyRes = verifyPostApplyIntent(driftedWorking, driftedOwnerPortal, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    preflightPortal: expOwnerPortal,
    expectedPortal: expOwnerPortal,
    stepPlan: [],
  });
  assert.equal(postApplyRes.ok, false);
  assert.equal(postApplyRes.reason, 'post_apply_unexpected_change');
  assert.deepEqual(postApplyRes.conflicts, [
    { kind: 'resident', directoryCode: MARKER_CODE_A, fields: ['phone'] },
  ]);
  assertClean('verifyPostApplyIntent', postApplyRes);

  // BB-10: two people with the same problem give two distinct blockers naming their directory codes.
  const twoFloorBufs = makeEmptyBuffers(255);
  writeResidentEntry(twoFloorBufs, 0, {
    code: MARKER_CODE_A,
    name: MARKER_NAME_A,
    phone: MARKER_PHONE,
    floor: 0,
  });
  writeResidentEntry(twoFloorBufs, 1, {
    code: MARKER_CODE_B,
    name: MARKER_NAME_B,
    phone: MARKER_PHONE,
    floor: 200,
  });
  const twoFloorBlockers = cloudPortalSendBlockers(
    base,
    projectBoardToCloudState(twoFloorBufs, decodeBoard(twoFloorBufs)),
    makeLivePortal(),
    CAPTURED_VOCAB,
  ).filter((b) => b.code === 'CLOUD_FLOOR_UNSUPPORTED');
  assert.equal(twoFloorBlockers.length, 2);
  assert.notEqual(twoFloorBlockers[0]?.change?.key, twoFloorBlockers[1]?.change?.key);
  assert.match(twoFloorBlockers[0]?.message ?? '', new RegExp(MARKER_CODE_A));
  assert.match(twoFloorBlockers[1]?.message ?? '', new RegExp(MARKER_CODE_B));

  // Verify dirDigits and areaCodeMode blockers carry metadata-only set/empty values and no mode labels.
  const singleModePortal = makeLivePortal({ areaCodesOptions: ['255 Area Codes'] });
  const baseDigits = { ...base, dirDigits: 3, areaCodeMode: 255 as const };
  const workDigits = { ...base, dirDigits: 4, areaCodeMode: 10 as const };
  const modeBlockers = cloudPortalSendBlockers(
    baseDigits,
    workDigits,
    singleModePortal,
    CAPTURED_VOCAB,
  );
  const dirBlocker = modeBlockers.find((b) => b.code === 'CLOUD_DIR_DIGITS_UNSUPPORTED');
  assert.ok(dirBlocker?.change);
  assert.equal(dirBlocker.change.fields[0]?.from, 'set');
  assert.equal(dirBlocker.change.fields[0]?.to, 'set');
  const areaBlocker = modeBlockers.find(
    (b) => b.code === 'SEND_UNSUPPORTED_DK_CLOUD' && b.change?.key === 'setting:areaCodeMode',
  );
  assert.ok(areaBlocker?.change, 'areaCodeMode blocker must fire when option is absent');
  assert.equal(areaBlocker.change.fields[0]?.from, 'set');
  assert.equal(areaBlocker.change.fields[0]?.to, 'set');
  assert.equal(areaBlocker.message.includes('10 Area Codes'), false);
  assert.equal(areaBlocker.message.includes('255 Area Codes'), false);

  // Verify APB exclusive blocker carries only set/empty (no Yes/No or combined slashes).
  const apbBlockers = cloudPortalSendBlockers(base, working, dupPortal, CAPTURED_VOCAB);
  const apbExclusive = apbBlockers.find((b) => b.code === 'CLOUD_APB_EXCLUSIVE');
  assert.ok(apbExclusive?.change);
  assert.deepEqual(apbExclusive.change.fields, [
    { field: 'APB Re-Sync All', from: 'empty', to: 'set' },
    { field: 'APB Re-Sync List', from: 'empty', to: 'set' },
  ]);
});

test('BB-5: Tracker 2 switch-on emits pre-switch relay 0/1 times, empty relays[] with full expectedBefore, and models relay 2 as 00', () => {
  const bBufs = applyBoardSettings(makeEmptyBuffers(255), {
    relay0Time: '5',
    relay1Time: '5',
    relay2Time: '8',
  });
  const wBufs = applyBoardSettings(cloneBuffers(bBufs), {
    relay0Time: '9',
    relay1Time: '7',
    relay2Time: '0',
  });
  const portal = makeLivePortal({ trackerEnabled: false });
  if (portal.relaysConfig.relays[0]) portal.relaysConfig.relays[0].time = '05';
  if (portal.relaysConfig.relays[1]) portal.relaysConfig.relays[1].time = '05';
  if (portal.relaysConfig.relays[2]) portal.relaysConfig.relays[2].time = '08';
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
    tracker: { enabled: false, tracker1: false, tracker2: false },
  });
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs), {
    tracker: { enabled: true, tracker1: false, tracker2: true },
  });
  const plan = planCloudSteps(base, working, portal, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    trackerTarget: { enabled: true, tracker1: false, tracker2: true },
  });
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(
    plan.steps.map((s) => s.kind),
    ['update_relays', 'update_system_info', 'update_relays'],
  );
  const preTime = plan.steps[0];
  assert.ok(preTime && preTime.kind === 'update_relays');
  assert.equal(preTime.options, undefined);
  assert.deepEqual(preTime.relays, [
    { index: 0, time: '09' },
    { index: 1, time: '07' },
  ]);
  assert.equal(preTime.expectedBefore.tracker1Available, false);
  assert.equal(preTime.expectedBefore.tracker2Available, false);
  assert.equal(preTime.expectedBefore.tracker1Enabled, false);
  assert.equal(preTime.expectedBefore.tracker2Enabled, false);
  const switchStep = plan.steps[2];
  assert.ok(switchStep && switchStep.kind === 'update_relays');
  assert.deepEqual(switchStep.options, { tracker2Enabled: true });
  assert.deepEqual(switchStep.relays, []);
  assert.equal(switchStep.expectedBefore.tracker1Available, true);
  assert.equal(switchStep.expectedBefore.tracker2Available, true);
  assert.equal(switchStep.expectedBefore.tracker1Enabled, false);
  assert.equal(switchStep.expectedBefore.tracker2Enabled, false);
  assert.equal(switchStep.expectedBefore.relays.find((r) => r.index === 0)?.time, '09');
  assert.equal(switchStep.expectedBefore.relays.find((r) => r.index === 1)?.time, '07');
  assert.equal(switchStep.expectedBefore.relays.find((r) => r.index === 2)?.time, '08');
  const after = expectedPortalAfter(portal, plan.steps);
  assert.equal(after.relaysConfig.relays.find((r) => r.index === 0)?.time, '09');
  assert.equal(after.relaysConfig.relays.find((r) => r.index === 1)?.time, '07');
  assert.equal(after.relaysConfig.relays.find((r) => r.index === 2)?.time, '00');
  assert.equal(after.relaysConfig.relays.length, 11);
});

test('BB-6: planChangesTracker detects master/child switches without toggledTrackerRanges on step 6 screens', () => {
  const bBufs = makeEmptyBuffers(255);
  const wOn = applyBoardSettings(cloneBuffers(bBufs), {
    relay1Time: '0',
    relay2Time: '0',
    holdOpenRelay0: '10000000',
    sec2tz4Relays: '1000000000000000000',
    apbMode: 'Passive',
    relay0Elevators: '10000000',
  });
  const baseOff = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
    tracker: { enabled: false, tracker1: false, tracker2: false },
  });
  const workOn = projectBoardToCloudState(wOn, decodeBoard(wOn), {
    tracker: { enabled: true, tracker1: false, tracker2: true },
  });
  const portalOff = makeLivePortal({ trackerEnabled: false });
  portalOff.systemInfo.antiPassBackEnabled = true;
  const onPlan = planCloudSteps(baseOff, workOn, portalOff, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    trackerTarget: { enabled: true, tracker1: false, tracker2: true },
  });
  assert.deepEqual(onPlan.blockers, []);
  assert.equal(planChangesTracker(onPlan.steps), true);
  for (const kind of [
    'update_hold_open',
    'update_security_level',
    'update_anti_pass_back',
    'update_relay_elevator',
  ] as const) {
    const step = onPlan.steps.find((s) => s.kind === kind);
    assert.ok(step && step.kind === kind, `missing ${kind}`);
    assert.equal(
      'toggledTrackerRanges' in step,
      false,
      `${kind} must not have toggledTrackerRanges`,
    );
  }

  // Master-only target from Master off counts as planChangesTracker.
  const workMasterOnly = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
    tracker: { enabled: true, tracker1: false, tracker2: false },
  });
  const masterPlan = planCloudSteps(baseOff, workMasterOnly, portalOff, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    trackerTarget: { enabled: true, tracker1: false, tracker2: false },
  });
  assert.deepEqual(masterPlan.blockers, []);
  assert.deepEqual(
    masterPlan.steps.map((s) => s.kind),
    ['update_system_info'],
  );
  assert.equal(planChangesTracker(masterPlan.steps), true);

  // Non-tracker setting plan returns false.
  const wRelay = applyBoardSettings(cloneBuffers(bBufs), { relay0Time: '9' });
  const workRelay = projectBoardToCloudState(wRelay, decodeBoard(wRelay));
  const relayPlan = planCloudSteps(baseOff, workRelay, portalOff, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(relayPlan.blockers, []);
  assert.equal(planChangesTracker(relayPlan.steps), false);
});

test('BB-9: PORTAL_LABELS.blankSecurityLevel is unset and blocks only steps saving a blank level', () => {
  assert.equal(PORTAL_LABELS.blankSecurityLevel, null);
  const bBufs = makeNonMemPlusBuffers();
  // Existing untouched resident with blank level (0xFF) on non-MemPLUS board.
  writeResidentEntry(bBufs, 0, { code: '001', name: 'KEEP', phone: '5550101', noLevel: true });
  const wTouch = cloneBuffers(bBufs);
  writeResidentEntry(wTouch, 1, { code: '002', name: 'NEWBIE', phone: '5550102', noLevel: true });
  const portal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'KEEP',
          phone: '555-0101',
          securityLevel: '',
          elevatorRefno: '',
        }),
      ],
    },
  });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const working = projectBoardToCloudState(wTouch, decodeBoard(wTouch));
  assert.deepEqual(base.defaultAccess, { securityLevel: '', elevatorRef: '' });
  const unverifiedVocab: PortalVocabulary = { ...CAPTURED_VOCAB, blankSecurityLevel: null };
  const refused = planCloudSteps(base, working, portal, {
    blankLevel: '',
    vocab: unverifiedVocab,
  });
  assert.equal(refused.blockers.length, 1);
  assert.equal(refused.blockers[0]?.code, 'CLOUD_BLANK_SECURITY_LEVEL_UNSUPPORTED');
  assert.match(refused.blockers[0]?.message ?? '', /002/);
  assert.match(refused.blockers[0]?.message ?? '', /Give this person a security level/);
  assert.match(refused.blockers[0]?.message ?? '', /undo this change/i);
  assert.equal(/Undoing edits won't help/i.test(refused.blockers[0]?.message ?? ''), false);
  assert.equal(refused.blockers[0]?.message.includes('001'), false);

  // Untouched blank-level person alone emits zero steps and zero blockers.
  const untouched = planCloudSteps(base, base, portal, {
    blankLevel: '',
    vocab: unverifiedVocab,
  });
  assert.deepEqual(untouched.blockers, []);
  assert.deepEqual(untouched.steps, []);

  // Captured vocabulary allows planning the blank-level add.
  const allowed = planCloudSteps(base, working, portal, {
    blankLevel: '',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(allowed.blockers, []);
  assert.equal(allowed.steps[0]?.kind, 'add_resident');
});

test('AA-10: turning Tracker 2 on sends full expectedBefore, relays: [], and rejects disappearing or changed relay boxes on all 4 relay screens', () => {
  const bBufs = applyBoardSettings(makeEmptyBuffers(255), { relay1Time: '0', relay2Time: '0' });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
    tracker: { enabled: false, tracker1: false, tracker2: false },
  });
  const working = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
    tracker: { enabled: true, tracker1: false, tracker2: true },
  });
  const preflight = makeLivePortal({ trackerEnabled: false });
  const preR1 = preflight.relaysConfig.relays.find((r) => r.index === 1);
  const preR2 = preflight.relaysConfig.relays.find((r) => r.index === 2);
  if (preR1) preR1.time = '00';
  if (preR2) preR2.time = '00';
  const plan = planCloudSteps(base, working, preflight, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    trackerTarget: working.tracker,
  });
  assert.deepEqual(plan.blockers, []);
  const tStep = plan.steps.find(
    (s): s is Extract<CloudStep, { kind: 'update_relays' }> =>
      s.kind === 'update_relays' && s.options !== undefined,
  );
  assert.ok(tStep);
  assert.deepEqual(tStep.options, { tracker2Enabled: true });
  assert.deepEqual(tStep.relays, []);
  assert.equal(tStep.expectedBefore.tracker1Enabled, false);
  assert.equal(tStep.expectedBefore.tracker2Enabled, false);
  assert.equal(tStep.expectedBefore.tracker1Available, true);
  assert.equal(tStep.expectedBefore.tracker2Available, true);

  const expected = expectedPortalAfter(preflight, plan.steps);
  assert.deepEqual(
    verifyPostApplyIntent(working, expected, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      trackerTarget: working.tracker,
      expectedPortal: expected,
      preflightPortal: preflight,
      stepPlan: plan.steps,
    }),
    { ok: true, conflicts: [] },
  );

  // Disappearing or changed relay box on each of the 4 relay-bearing screens must fail verification.
  // RelayElevator holds a row of elevator boxes per relay; the other screens hold one box.
  const screens: Array<
    [string, (p: PortalContent) => Record<number, boolean | Record<number, boolean>> | undefined]
  > = [
    ['HoldOpen', (p) => p.holdOpen[0]?.relays],
    ['Security', (p) => p.securityLevels['02:1']?.relays],
    ['AntiPass', (p) => p.antiPassBack.relaysIn],
    ['RelayElevator', (p) => p.relayElevator.matrix],
  ];
  for (const [label, relaysOf] of screens) {
    for (const change of ['disappearing', 'changed'] as const) {
      const drifted = structuredClone(expected);
      const relays = relaysOf(drifted);
      const relay5 = relays?.[5];
      assert.ok(relays && relay5 !== undefined, `${label}: fixture must expose relay 5`);
      assert.equal(
        typeof relay5 === 'object' ? relay5[1] : relay5,
        false,
        `${label}: relay 5 must start unticked`,
      );
      if (change === 'disappearing') delete relays[5];
      else if (typeof relay5 === 'object') relay5[1] = true;
      else relays[5] = true;
      const res = verifyPostApplyIntent(working, drifted, {
        blankLevel: '1',
        vocab: CAPTURED_VOCAB,
        trackerTarget: working.tracker,
        expectedPortal: expected,
        preflightPortal: preflight,
        stepPlan: plan.steps,
      });
      assert.equal(res.ok, false, `${label}: ${change} relay 5 must fail verifyPostApplyIntent`);
      assert.equal(res.reason, 'post_apply_unexpected_change', `${label}: ${change}`);
    }
  }
});

test('AA-11: no-portal preview treats pre-existing expansion relay use as gate-level without Undo', () => {
  const bR5 = applyBoardSettings(makeEmptyBuffers(255), { holdOpenRelay5: '10000000' });
  const baseNoProof = projectBoardToCloudState(bR5, decodeBoard(bR5));
  const workOff = projectBoardToCloudState(bR5, decodeBoard(bR5), {
    tracker: { enabled: true, tracker1: true, tracker2: false },
  });
  const blocker = cloudPortalSendBlockers(
    baseNoProof,
    workOff,
    null,
    CAPTURED_VOCAB,
    workOff.tracker,
  ).find((b) => /Tracker 2 relays/i.test(b.message));
  assert.ok(blocker);
  assert.equal(
    blocker.change,
    undefined,
    'pre-existing relay 5 must not offer Undo without portal',
  );
  assert.equal(/Undo this change/i.test(blocker.message), false);
  assert.match(blocker.message, /Turn Tracker on/i);
});

test('AA-12: card-only swap emits no owner update and reuses expectedPortalAfter', () => {
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, { code: '001', name: 'ALICE', phone: '5550100', cards: [101] });
  const wBufs = makeEmptyBuffers(255);
  writeResidentEntry(wBufs, 0, { code: '001', name: 'ALICE', phone: '5550100', cards: [202] });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const portal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'ALICE',
          phone: '555-0100',
          cards: [{ device: '00101', notes: 'Old card' }],
        }),
      ],
    },
  });
  const plan = planCloudSteps(base, working, portal, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    cardNotesLoaded: true,
  });
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(
    plan.steps.map((s) => s.kind),
    ['delete_device', 'add_device'],
  );
  assert.equal(plan.owners.length, 1);
  const expected = expectedPortalAfter(portal, plan.steps);
  assert.deepEqual(ownersWithKnownCardNotes(expected), [{ tab: 'resident', directoryCode: '001' }]);
  assert.deepEqual(
    verifyPostApplyIntent(working, expected, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      expectedPortal: expected,
      preflightPortal: portal,
      stepPlan: plan.steps,
    }),
    { ok: true, conflicts: [] },
  );
});

test('AA-14: compact step-traces.json planner cases match real planCloudSteps output (UPDATE_STEP_TRACES=1 rewrites)', () => {
  const fixturePath = new URL('./fixtures/step-traces.json', import.meta.url);
  const compact = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as CompactTraceFile<
    unknown,
    PlannedOwnerBefore,
    CloudStep,
    OwnerCardNotes
  >;
  const plannerCases = compact.cases.filter((tc) => tc.source === 'planner');
  assert.ok(plannerCases.length > 0, 'step-traces.json must include planner cases');

  const update = process.env['UPDATE_STEP_TRACES'] === '1';
  const nextCases = compact.cases.map((tc) => {
    if (tc.source !== 'planner') return tc;
    const spec = PLANNER_TRACE_SPECS.get(tc.name);
    assert.ok(spec, `AA-14: missing planner spec for ${tc.name}`);

    const expanded = expandTrace(compact, tc);
    let before = portalProjectionSchema.parse(expanded.before);
    if (expanded.beforeCardNotes && expanded.beforeCardNotes.length > 0) {
      const merged = mergeCardNotes(before, expanded.beforeCardNotes);
      assert.equal(merged.conflict, null, `${tc.name}: beforeCardNotes conflict`);
      before = merged.portal;
    }

    const { base, working } = buildBoardFromSpec(spec);
    const plan = planCloudSteps(base, working, before, {
      blankLevel: spec.nonMemPlus ? '' : '1',
      vocab: CAPTURED_VOCAB,
      trackerTarget: spec.trackerTarget ?? null,
      carriedNotes: carryNotes(before, null),
      cardNotesLoaded: true,
    });
    assert.deepEqual(plan.blockers, [], `${tc.name}: unexpected blockers`);
    assert.ok(plan.steps.length > 0, `${tc.name}: expected at least one step`);

    if (update) {
      return compactTrace(compact.base, {
        ...expanded,
        owners: plan.owners,
        steps: plan.steps,
      });
    }
    assert.deepEqual(
      plan.owners,
      tc.owners,
      `${tc.name}: owners drifted (UPDATE_STEP_TRACES=1 to rewrite)`,
    );
    assert.deepEqual(
      plan.steps,
      tc.steps,
      `${tc.name}: steps drifted (UPDATE_STEP_TRACES=1 to rewrite)`,
    );
    return tc;
  });

  for (const tc of nextCases) {
    assert.ok(
      tc.assumptions.some((a) => /paged/i.test(a) && /sorted/i.test(a)),
      `${tc.name}: CC-10 assumptions must record grid paging and sorting as unknown`,
    );
    assert.equal(
      tc.assumptions.some((a) => /without a reload/i.test(a)),
      false,
      `${tc.name}: CC-10 assumptions must not mention appearing without a reload`,
    );
    assert.equal(
      tc.assumptions.some((a) => /entry code another person still holds during updates\b/i.test(a)),
      false,
      `${tc.name}: DD-3 entry-code assumption must cover adds as well as updates`,
    );
  }

  const seenKinds = new Set<string>(nextCases.flatMap((c) => c.steps.map((s) => s.kind)));
  for (const required of [
    'add_device',
    'add_resident',
    'add_vendor',
    'delete_device',
    'delete_resident',
    'delete_vendor',
    'update_anti_pass_back',
    'update_elevator_references',
    'update_facility_codes',
    'update_hold_open',
    'update_holidays',
    'update_relay_elevator',
    'update_relays',
    'update_resident',
    'update_security_level',
    'update_system_info',
    'update_system_message',
    'update_vendor',
  ]) {
    assert.ok(seenKinds.has(required), `step-traces.json missing step kind ${required}`);
  }

  if (update) {
    const out: CompactTraceFile<unknown, PlannedOwnerBefore, CloudStep, OwnerCardNotes> = {
      base: compact.base,
      cases: nextCases,
    };
    fs.writeFileSync(fixturePath, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
  }
});

test('CC-3: ownerUpdates precede deviceAdds and add_device on a blank-level owner is refused before any write', () => {
  const unverifiedVocab: PortalVocabulary = { ...CAPTURED_VOCAB, blankSecurityLevel: null };

  // 1. Move card 00101 from level-01 owner 001 to blank-level owner 002: zero steps emitted.
  const bMove = makeNonMemPlusBuffers();
  writeResidentEntry(bMove, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550101',
    sec: 1,
    elev: 1,
    cards: [101],
  });
  writeResidentEntry(bMove, 1, { code: '002', name: 'BLANK', phone: '5550102', noLevel: true });
  const wMove = cloneBuffers(bMove);
  wMove.cards.fill(0xff);
  writeResidentEntry(wMove, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550101',
    sec: 1,
    elev: 1,
    cards: [],
  });
  writeResidentEntry(wMove, 1, {
    code: '002',
    name: 'BLANK',
    phone: '5550102',
    noLevel: true,
    cards: [101],
  });
  const movePortal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'ALICE',
          phone: '555-0101',
          securityLevel: '01',
          elevatorRefno: '1',
          cards: [{ device: '00101', notes: '' }],
        }),
        makePortalResident({
          directoryCode: '002',
          name: 'BLANK',
          phone: '555-0102',
          securityLevel: '',
          elevatorRefno: '',
        }),
      ],
    },
  });
  const baseMove = projectBoardToCloudState(bMove, decodeBoard(bMove));
  const workMove = projectBoardToCloudState(wMove, decodeBoard(wMove));
  const movePlan = planCloudSteps(baseMove, workMove, movePortal, {
    blankLevel: '',
    vocab: unverifiedVocab,
  });
  assert.deepEqual(movePlan.steps, []);
  assert.equal(movePlan.blockers.length, 1);
  assert.equal(movePlan.blockers[0]?.code, 'CLOUD_BLANK_SECURITY_LEVEL_UNSUPPORTED');
  assert.match(movePlan.blockers[0]?.message ?? '', /002/);
  // Direct validatePlannedSteps also refuses add_device targeting a blank-level owner.
  const directRefused = validatePlannedSteps(
    [
      {
        stepId: 'add_dev_1',
        kind: 'add_device',
        tab: 'resident',
        directoryCode: '002',
        data: { device: '00101' },
      },
    ],
    movePortal,
    workMove,
    unverifiedVocab,
  );
  assert.equal(directRefused.length, 1);
  assert.equal(directRefused[0]?.code, 'CLOUD_BLANK_SECURITY_LEVEL_UNSUPPORTED');

  // 2. Card add + level change on a portal-blank owner: update_resident runs before add_device.
  const bFix = makeEmptyBuffers(255);
  const wFix = cloneBuffers(bFix);
  writeResidentEntry(wFix, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550101',
    sec: 2,
    elev: 1,
    cards: [606],
  });
  const fixPortal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'ALICE',
          phone: '555-0101',
          securityLevel: '',
          elevatorRefno: '',
        }),
      ],
    },
  });
  const baseFix = projectBoardToCloudState(bFix, decodeBoard(bFix));
  const workFix = projectBoardToCloudState(wFix, decodeBoard(wFix));
  const fixPlan = planCloudSteps(baseFix, workFix, fixPortal, {
    blankLevel: '1',
    vocab: unverifiedVocab,
  });
  assert.deepEqual(fixPlan.blockers, []);
  assert.deepEqual(
    fixPlan.steps.map((s) => s.kind),
    ['update_resident', 'add_device'],
  );
  assert.deepEqual(validatePlannedSteps(fixPlan.steps, fixPortal, workFix, unverifiedVocab), []);

  // 3. Card delete on a blank-level owner is allowed.
  const bDel = makeNonMemPlusBuffers();
  writeResidentEntry(bDel, 0, {
    code: '002',
    name: 'BLANK',
    phone: '5550102',
    noLevel: true,
    cards: [202],
  });
  const wDel = cloneBuffers(bDel);
  wDel.cards.fill(0xff);
  writeResidentEntry(wDel, 0, {
    code: '002',
    name: 'BLANK',
    phone: '5550102',
    noLevel: true,
    cards: [],
  });
  const delPortal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '002',
          name: 'BLANK',
          phone: '555-0102',
          securityLevel: '',
          elevatorRefno: '',
          cards: [{ device: '00202', notes: '' }],
        }),
      ],
    },
  });
  const baseDel = projectBoardToCloudState(bDel, decodeBoard(bDel));
  const workDel = projectBoardToCloudState(wDel, decodeBoard(wDel));
  const delPlan = planCloudSteps(baseDel, workDel, delPortal, {
    blankLevel: '',
    vocab: unverifiedVocab,
  });
  assert.deepEqual(delPlan.blockers, []);
  assert.deepEqual(
    delPlan.steps.map((s) => s.kind),
    ['delete_device'],
  );
});

test('CC-4: blankSecurityLevel round-trips through vocab, rejects 00-31 collisions and >2-char labels, and blocks blank saves at preview', () => {
  const blankLabel = CAPTURED_VOCAB.blankSecurityLevel;
  assert.equal(blankLabel, 'NA');
  assert.ok(blankLabel !== null && blankLabel.length <= MAX_PORTAL_SECURITY_LEVEL_LENGTH);
  const blankVocab: PortalVocabulary = { ...CAPTURED_VOCAB, blankSecurityLevel: blankLabel };

  // Decode/encode round-trip through vocabulary in planning, projection, replay, and post-apply.
  assert.equal(normalizeSecurityLevel(blankLabel, blankVocab), '');
  assert.equal(normalizeSecurityLevel(blankLabel), blankLabel);
  assert.equal(hasValidBlankSecurityLevel(blankVocab), true);
  assert.equal(hasValidBlankSecurityLevel(PORTAL_LABELS), false);

  const bBufs = makeNonMemPlusBuffers();
  const wBufs = cloneBuffers(bBufs);
  writeResidentEntry(wBufs, 0, { code: '001', name: 'BLANKO', phone: '5550101', noLevel: true });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  assert.deepEqual(base.defaultAccess, { securityLevel: '', elevatorRef: '' });
  const emptyPortal = makeLivePortal();

  const plan = planCloudSteps(base, working, emptyPortal, { blankLevel: '', vocab: blankVocab });
  assert.deepEqual(plan.blockers, []);
  const addStep = plan.steps[0];
  assert.ok(addStep && addStep.kind === 'add_resident');
  assert.equal(addStep.data.securityLevel, blankLabel);

  const portalAfter = applyStepsToPortal(emptyPortal, plan.steps);
  assert.equal(portalAfter.residents[0]?.securityLevel, blankLabel);
  const projected = projectPortalState(portalAfter, { blankLevel: '', vocab: blankVocab });
  assert.equal(projected.entries['001']?.securityLevel, '');
  const res0 = portalAfter.residents[0];
  assert.ok(res0);
  assert.equal(projectPortalRow(res0, 'resident', 3, blankVocab).securityLevel, '');
  assert.deepEqual(
    verifyPostApplyIntent(working, portalAfter, {
      blankLevel: '',
      vocab: blankVocab,
      preflightPortal: emptyPortal,
      stepPlan: plan.steps,
    }),
    { ok: true, conflicts: [] },
  );
  // Replay recognizes the vocab-encoded blank level as matching working.
  assert.equal(
    checkPortalConflicts({
      base,
      working,
      portal: portalAfter,
      blankLevel: '',
      vocab: blankVocab,
      pendingReplay: {
        snapshot: emptyPortal,
        stepPlan: plan.steps,
        evidence: { evidenceComplete: true, appliedSteps: [], applyCompleted: true },
      },
    }),
    null,
  );

  // Refuse vocabulary values colliding with real security levels 00-31 or exceeding 2 characters (DD-4).
  for (const bad of ['0', '00', '01', '1', '31', ' 05 ', 'NONE', 'NONE (Live)', '   ']) {
    const badVocab: PortalVocabulary = { ...CAPTURED_VOCAB, blankSecurityLevel: bad };
    assert.equal(hasValidBlankSecurityLevel(badVocab), false, bad);
    if (isRealSecurityLevelValue(bad)) {
      assert.equal(normalizeSecurityLevel(bad, badVocab), String(Number(bad.trim())), bad);
    }
    assert.ok(
      cloudSendBlockers(base, working, null, badVocab).some(
        (b) => b.code === 'CLOUD_BLANK_SECURITY_LEVEL_INVALID',
      ),
      bad,
    );
    assert.ok(
      planCloudSteps(base, working, emptyPortal, { blankLevel: '', vocab: badVocab }).blockers.some(
        (b) => b.code === 'CLOUD_BLANK_SECURITY_LEVEL_INVALID',
      ),
      bad,
    );
    assert.ok(
      validatePlannedSteps(plan.steps, emptyPortal, working, badVocab).some(
        (b) => b.code === 'CLOUD_BLANK_SECURITY_LEVEL_INVALID',
      ),
      bad,
    );
  }

  // Preview blockers while blankSecurityLevel is null: no portal needed.
  const unverifiedVocab: PortalVocabulary = { ...CAPTURED_VOCAB, blankSecurityLevel: null };
  const previewAdd = cloudSendBlockers(base, working, null, unverifiedVocab);
  const addBlocker = previewAdd.find((b) => b.code === 'CLOUD_BLANK_SECURITY_LEVEL_UNSUPPORTED');
  assert.ok(addBlocker?.change);
  assert.deepEqual(addBlocker.change.fields, [
    { field: 'Security level', from: 'empty', to: 'empty' },
  ]);
  assert.match(addBlocker.message, /Give this person a security level/);
  assert.match(addBlocker.message, /undo this change/i);

  // Untouched blank-level owner stays unblocked at preview; editing name blocks it.
  const bKeep = makeNonMemPlusBuffers();
  writeResidentEntry(bKeep, 0, { code: '001', name: 'KEEP', phone: '5550101', noLevel: true });
  const wEdit = cloneBuffers(bKeep);
  writeResidentEntry(wEdit, 0, { code: '001', name: 'RENAMED', phone: '5550101', noLevel: true });
  const baseKeep = projectBoardToCloudState(bKeep, decodeBoard(bKeep));
  const workEdit = projectBoardToCloudState(wEdit, decodeBoard(wEdit));
  assert.deepEqual(cloudSendBlockers(baseKeep, baseKeep, null, unverifiedVocab), []);
  assert.ok(
    cloudSendBlockers(baseKeep, workEdit, null, unverifiedVocab).some(
      (b) => b.code === 'CLOUD_BLANK_SECURITY_LEVEL_UNSUPPORTED',
    ),
  );
});

test('DD-2: card add on blank working level writes label first only when raw portal value differs', () => {
  const label = CAPTURED_VOCAB.blankSecurityLevel;
  assert.equal(label, 'NA');

  // 1. Resident with raw portal '' (differs from 'NA'): emits update_resident then add_device.
  const bRes = makeNonMemPlusBuffers();
  writeResidentEntry(bRes, 0, { code: '001', name: 'BLANK', phone: '5550101', noLevel: true });
  const wRes = cloneBuffers(bRes);
  writeResidentEntry(wRes, 0, {
    code: '001',
    name: 'BLANK',
    phone: '5550101',
    noLevel: true,
    cards: [707],
  });
  const baseRes = projectBoardToCloudState(bRes, decodeBoard(bRes));
  const workRes = projectBoardToCloudState(wRes, decodeBoard(wRes));
  const rawEmptyPortal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'BLANK',
          phone: '555-0101',
          securityLevel: '',
          elevatorRefno: '',
        }),
      ],
    },
  });
  const resPlan = planCloudSteps(baseRes, workRes, rawEmptyPortal, {
    blankLevel: '',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(resPlan.blockers, []);
  assert.deepEqual(
    resPlan.steps.map((s) => s.kind),
    ['update_resident', 'add_device'],
  );
  const resUpd = resPlan.steps[0];
  assert.ok(resUpd && resUpd.kind === 'update_resident');
  assert.equal(resUpd.data.securityLevel, 'NA');
  assert.equal(resPlan.owners[0]?.before.fields.securityLevel, '');
  assert.deepEqual(
    validatePlannedSteps(resPlan.steps, rawEmptyPortal, workRes, CAPTURED_VOCAB),
    [],
  );
  const resAfter = applyStepsToPortal(rawEmptyPortal, resPlan.steps);
  assert.equal(resAfter.residents[0]?.securityLevel, 'NA');
  assert.deepEqual(
    verifyPostApplyIntent(workRes, resAfter, {
      blankLevel: '',
      vocab: CAPTURED_VOCAB,
      preflightPortal: rawEmptyPortal,
      stepPlan: resPlan.steps,
    }),
    { ok: true, conflicts: [] },
  );
  assert.equal(
    checkPortalConflicts({
      base: baseRes,
      working: workRes,
      portal: resAfter,
      blankLevel: '',
      vocab: CAPTURED_VOCAB,
      pendingReplay: {
        snapshot: rawEmptyPortal,
        stepPlan: resPlan.steps,
        evidence: { evidenceComplete: true, appliedSteps: [], applyCompleted: true },
      },
    }),
    null,
  );
  // Direct validatePlannedSteps rejects bare add_device when raw portal value differs from 'NA'.
  const bareAdd = validatePlannedSteps(
    [
      {
        stepId: 'add_dev_1',
        kind: 'add_device',
        tab: 'resident',
        directoryCode: '001',
        data: { device: '00707' },
      },
    ],
    rawEmptyPortal,
    workRes,
    CAPTURED_VOCAB,
  );
  assert.equal(bareAdd[0]?.code, 'CLOUD_BLANK_SECURITY_LEVEL_UNSUPPORTED');

  // 2. Raw portal ' NA' (normalized equal, raw differs from 'NA'): still emits update_resident first.
  const paddedPortal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'BLANK',
          phone: '555-0101',
          securityLevel: ' NA',
          elevatorRefno: '',
        }),
      ],
    },
  });
  const paddedPlan = planCloudSteps(baseRes, workRes, paddedPortal, {
    blankLevel: '',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(
    paddedPlan.steps.map((s) => s.kind),
    ['update_resident', 'add_device'],
  );

  // 3. Raw portal already 'NA': emits only add_device (no owner update).
  const matchedPortal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'BLANK',
          phone: '555-0101',
          securityLevel: 'NA',
          elevatorRefno: '',
        }),
      ],
    },
  });
  const matchedPlan = planCloudSteps(baseRes, workRes, matchedPortal, {
    blankLevel: '',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(matchedPlan.blockers, []);
  assert.deepEqual(
    matchedPlan.steps.map((s) => s.kind),
    ['add_device'],
  );

  // 4. Vendor with raw portal '' (differs from 'NA'): emits update_vendor then add_device.
  const bVen = makeNonMemPlusBuffers();
  writeResidentEntry(bVen, 0, { code: '900', name: 'VBLANK', vendor: true, noLevel: true });
  const wVen = cloneBuffers(bVen);
  writeResidentEntry(wVen, 0, {
    code: '900',
    name: 'VBLANK',
    vendor: true,
    noLevel: true,
    cards: [808],
  });
  const venPortal = makeLivePortal({
    overrides: {
      vendors: [
        makePortalVendor({
          directoryCode: '900',
          name: 'VBLANK',
          securityLevel: '',
          elevatorRefno: '',
        }),
      ],
    },
  });
  const venPlan = planCloudSteps(
    projectBoardToCloudState(bVen, decodeBoard(bVen)),
    projectBoardToCloudState(wVen, decodeBoard(wVen)),
    venPortal,
    { blankLevel: '', vocab: CAPTURED_VOCAB },
  );
  assert.deepEqual(venPlan.blockers, []);
  assert.deepEqual(
    venPlan.steps.map((s) => s.kind),
    ['update_vendor', 'add_device'],
  );
  assert.equal(
    venPlan.steps[0]?.kind === 'update_vendor' && venPlan.steps[0].data.securityLevel,
    'NA',
  );

  // 5. Card moved from blank owner 001 (raw '') to blank owner 002 (raw ''):
  // delete_device on 001 (no update for 001), update_resident on 002, add_device on 002.
  const bMove = makeNonMemPlusBuffers();
  writeResidentEntry(bMove, 0, {
    code: '001',
    name: 'FROM',
    phone: '5550101',
    noLevel: true,
    cards: [909],
  });
  writeResidentEntry(bMove, 1, { code: '002', name: 'TO', phone: '5550102', noLevel: true });
  const wMove = cloneBuffers(bMove);
  wMove.cards.fill(0xff);
  writeResidentEntry(wMove, 0, { code: '001', name: 'FROM', phone: '5550101', noLevel: true });
  writeResidentEntry(wMove, 1, {
    code: '002',
    name: 'TO',
    phone: '5550102',
    noLevel: true,
    cards: [909],
  });
  const movePortal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'FROM',
          phone: '555-0101',
          securityLevel: '',
          elevatorRefno: '',
          cards: [{ device: '00909', notes: '' }],
        }),
        makePortalResident({
          directoryCode: '002',
          name: 'TO',
          phone: '555-0102',
          securityLevel: '',
          elevatorRefno: '',
        }),
      ],
    },
  });
  const movePlan = planCloudSteps(
    projectBoardToCloudState(bMove, decodeBoard(bMove)),
    projectBoardToCloudState(wMove, decodeBoard(wMove)),
    movePortal,
    { blankLevel: '', vocab: CAPTURED_VOCAB },
  );
  assert.deepEqual(movePlan.blockers, []);
  assert.deepEqual(
    movePlan.steps.map((s) =>
      s.kind === 'update_resident' || s.kind === 'add_device' || s.kind === 'delete_device'
        ? `${s.kind}:${s.directoryCode}`
        : s.kind,
    ),
    ['delete_device:001', 'update_resident:002', 'add_device:002'],
  );
});

test('DD-3: ownerUpdates precede ownerAdds so an update can free an entry code for a new person', () => {
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550101',
    entryCode: '1234',
  });
  const wBufs = makeEmptyBuffers(255);
  writeResidentEntry(wBufs, 0, { code: '001', name: 'ALICE', phone: '5550101' });
  writeResidentEntry(wBufs, 1, {
    code: '002',
    name: 'BOB',
    phone: '5550102',
    entryCode: '1234',
  });
  const portal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'ALICE',
          phone: '555-0101',
          entryCode: '1234',
        }),
      ],
    },
  });
  const plan = planCloudSteps(
    projectBoardToCloudState(bBufs, decodeBoard(bBufs)),
    projectBoardToCloudState(wBufs, decodeBoard(wBufs)),
    portal,
    { blankLevel: '1', vocab: CAPTURED_VOCAB },
  );
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(
    plan.steps.map((s) => s.kind),
    ['update_resident', 'add_resident'],
  );
  assert.equal(plan.steps[0]?.kind === 'update_resident' && plan.steps[0].data.entryCode, '');
  assert.equal(plan.steps[1]?.kind === 'add_resident' && plan.steps[1].data.entryCode, '1234');
});

test('FF-1: replay prefix matrix across applyCompleted, evidenceComplete, and a skipped last step', () => {
  // 2-step plan: step 0 renames 001 (ALICE -> RENAMED); step 1 deletes card 00999 (already gone).
  // Keep base and working distinct from portal0/portal1/portal2 so only allowed replay prefixes match.
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, { code: '001', name: 'BASE', phone: '5550101', cards: [101] });
  writeResidentEntry(bBufs, 1, { code: '002', name: 'BASE BOB', phone: '5550102' });
  const wBufs = makeEmptyBuffers(255);
  writeResidentEntry(wBufs, 0, { code: '001', name: 'WORKING', phone: '5550101', cards: [101] });
  writeResidentEntry(wBufs, 1, { code: '002', name: 'WORKING BOB', phone: '5550102' });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const bSkipBufs = makeEmptyBuffers(255);
  writeResidentEntry(bSkipBufs, 0, { code: '001', name: 'BASE', phone: '5550101', cards: [101] });
  const wSkipBufs = makeEmptyBuffers(255);
  writeResidentEntry(wSkipBufs, 0, {
    code: '001',
    name: 'WORKING',
    phone: '5550101',
    cards: [101],
  });
  const baseSkip = projectBoardToCloudState(bSkipBufs, decodeBoard(bSkipBufs));
  const workSkip = projectBoardToCloudState(wSkipBufs, decodeBoard(wSkipBufs));
  const snapPortal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'ALICE',
          phone: '555-0101',
          cards: [{ device: '00101', notes: '' }],
        }),
        makePortalResident({
          directoryCode: '002',
          name: 'ALICE BOB',
          phone: '555-0102',
        }),
      ],
    },
  });
  const snapSkipPortal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'ALICE',
          phone: '555-0101',
          cards: [
            { device: '00101', notes: '' },
            { device: '00999', notes: '' },
          ],
        }),
      ],
    },
  });
  const step0: CloudStep = {
    stepId: 'upd_1',
    kind: 'update_resident',
    directoryCode: '001',
    data: {
      name: 'RENAMED',
      hide: false,
      areaCode: '',
      phone: '555-0101',
      entryCode: '',
      securityLevel: '01',
      elevatorRefno: '1',
    },
  };
  const step1: CloudStep = {
    stepId: 'upd_2',
    kind: 'update_resident',
    directoryCode: '002',
    data: {
      name: 'BOB',
      hide: false,
      areaCode: '',
      phone: '555-0102',
      entryCode: '',
      securityLevel: '01',
      elevatorRefno: '1',
    },
  };
  const skippedStep1: CloudStep = {
    stepId: 'del_2',
    kind: 'delete_device',
    tab: 'resident',
    directoryCode: '001',
    device: '00999',
  };
  const portal0 = snapPortal;
  const portal1 = applyStepsToPortal(snapPortal, [step0]);
  const portal2 = applyStepsToPortal(snapPortal, [step0, step1]);
  const stepPlan = [step0, step1];

  const rec = (step: CloudStep, status: 'applied' | 'indeterminate') => ({
    stepId: step.stepId,
    kind: step.kind,
    status,
    at: '2026-12-30T00:00:00.000Z',
  });
  const step0Applied = rec(step0, 'applied');
  const step1Ind = rec(step1, 'indeterminate');

  const accepts = (
    portal: typeof snapPortal,
    plan: readonly CloudStep[],
    evidence: {
      applyCompleted: boolean;
      evidenceComplete: boolean;
      appliedSteps: ReturnType<typeof rec>[];
    },
    opts?: { base?: CloudState; working?: CloudState; snapshot?: typeof snapPortal },
  ): boolean =>
    checkPortalConflicts({
      base: opts?.base ?? base,
      working: opts?.working ?? working,
      portal,
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      pendingReplay: { snapshot: opts?.snapshot ?? snapPortal, stepPlan: plan, evidence },
    }) === null;

  const cases: Array<{
    name: string;
    applyCompleted: boolean;
    evidenceComplete: boolean;
    appliedSteps: ReturnType<typeof rec>[];
    allow: [boolean, boolean, boolean];
  }> = [
    {
      name: 'applyCompleted=true, evidenceComplete=true, empty steps',
      applyCompleted: true,
      evidenceComplete: true,
      appliedSteps: [],
      allow: [false, false, true],
    },
    {
      name: 'applyCompleted=true, evidenceComplete=false, partial steps',
      applyCompleted: true,
      evidenceComplete: false,
      appliedSteps: [step0Applied],
      allow: [false, false, true],
    },
    {
      name: 'applyCompleted=false, evidenceComplete=true, empty steps',
      applyCompleted: false,
      evidenceComplete: true,
      appliedSteps: [],
      allow: [true, false, false],
    },
    {
      name: 'applyCompleted=false, evidenceComplete=true, step0 applied',
      applyCompleted: false,
      evidenceComplete: true,
      appliedSteps: [step0Applied],
      allow: [false, true, false],
    },
    {
      name: 'applyCompleted=false, evidenceComplete=true, step0 applied + step1 indeterminate',
      applyCompleted: false,
      evidenceComplete: true,
      appliedSteps: [step0Applied, step1Ind],
      allow: [false, true, true],
    },
    {
      name: 'applyCompleted=false, evidenceComplete=false, empty steps',
      applyCompleted: false,
      evidenceComplete: false,
      appliedSteps: [],
      allow: [true, true, true],
    },
    {
      name: 'applyCompleted=false, evidenceComplete=false, step0 applied',
      applyCompleted: false,
      evidenceComplete: false,
      appliedSteps: [step0Applied],
      allow: [false, true, true],
    },
  ];
  for (const tc of cases) {
    const evidence = {
      applyCompleted: tc.applyCompleted,
      evidenceComplete: tc.evidenceComplete,
      appliedSteps: tc.appliedSteps,
    };
    assert.equal(accepts(portal0, stepPlan, evidence), tc.allow[0], `${tc.name} @ prefix 0`);
    assert.equal(accepts(portal1, stepPlan, evidence), tc.allow[1], `${tc.name} @ prefix 1`);
    assert.equal(accepts(portal2, stepPlan, evidence), tc.allow[2], `${tc.name} @ prefix 2`);
  }

  // Skipped last step (delete_device present at preflight, already gone before click):
  // live portal equals final state (step 0 + step 1 applied), while appliedSteps holds only step 0.
  const skippedPlan = [step0, skippedStep1];
  const skipOpts = { base: baseSkip, working: workSkip, snapshot: snapSkipPortal };
  const skipPortalAfterBoth = applyStepsToPortal(snapSkipPortal, skippedPlan);
  for (const evidenceComplete of [true, false]) {
    assert.equal(
      accepts(
        skipPortalAfterBoth,
        skippedPlan,
        { applyCompleted: true, evidenceComplete, appliedSteps: [step0Applied] },
        skipOpts,
      ),
      true,
      `skipped last step accepted with applyCompleted=true, evidenceComplete=${evidenceComplete}`,
    );
    assert.equal(
      accepts(
        snapSkipPortal,
        skippedPlan,
        { applyCompleted: true, evidenceComplete, appliedSteps: [] },
        skipOpts,
      ),
      false,
      `skipped last step rejects prefix 0 with applyCompleted=true, evidenceComplete=${evidenceComplete}`,
    );
  }
  assert.equal(
    accepts(
      skipPortalAfterBoth,
      skippedPlan,
      { applyCompleted: false, evidenceComplete: true, appliedSteps: [step0Applied] },
      skipOpts,
    ),
    false,
    'skipped last step requires applyCompleted=true when evidenceComplete=true omits the skipped step',
  );
  assert.equal(
    accepts(
      skipPortalAfterBoth,
      skippedPlan,
      { applyCompleted: false, evidenceComplete: false, appliedSteps: [step0Applied] },
      skipOpts,
    ),
    true,
    'skipped last step accepted when evidenceComplete=false allows remaining suffix',
  );
});

test('CC-9: every DK Cloud blocker field marker is strictly set or empty', () => {
  const bBufs = makeEmptyBuffers(255);
  const wBufs = applyBoardSettings(cloneBuffers(bBufs), {
    apbResyncAll: 'Yes',
    apbResyncList: '1,,,,',
  });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const rawWorking = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const working: CloudState = {
    ...rawWorking,
    directoryIssues: [{ directoryCode: '001', kind: 'duplicate_code', tabs: ['resident'] }],
    blankAccess: { '002': { securityLevel: '2', elevatorRef: '1' } },
    unassignedCards: ['00999'],
    rawCards: [{ cardNumber: '00888', rawCode: 'FFFF' }],
    extra: { ...rawWorking.extra, 'names.bin:0': '2a' },
  };
  const dupWorking: CloudState = {
    ...working,
    entries: {
      '001': {
        directoryCode: '001',
        tab: 'resident',
        name: 'A',
        hidden: false,
        areaCode: '',
        phone: '5550101',
        entryCode: '',
        securityLevel: '1',
        elevatorRef: '1',
        floor: '200',
        cards: ['00111'],
      },
      '002': {
        directoryCode: '002',
        tab: 'resident',
        name: 'B',
        hidden: false,
        areaCode: '',
        phone: '5550102',
        entryCode: '',
        securityLevel: '1',
        elevatorRef: '1',
        floor: '',
        cards: ['00111'],
      },
    },
  };
  const blockers = cloudSendBlockers(base, dupWorking, null, CAPTURED_VOCAB);
  const expectedCodes = [
    'CLOUD_DIRECTORY_CONFLICT',
    'CLOUD_BLANK_ACCESS_EDIT',
    'CLOUD_UNASSIGNED_CARD',
    'CLOUD_RAW_CARD',
    'CLOUD_DUPLICATE_CARD',
    'CLOUD_EXTRA_BYTES_CHANGED',
    'CLOUD_APB_EXCLUSIVE',
    'CLOUD_FLOOR_UNSUPPORTED',
  ];
  for (const code of expectedCodes) {
    assert.ok(
      blockers.some((b) => b.code === code),
      `expected blocker ${code}`,
    );
  }
  const floorBlocker = blockers.find((b) => b.code === 'CLOUD_FLOOR_UNSUPPORTED');
  assert.ok(floorBlocker);
  assert.equal(floorBlocker.message.includes('200'), false);
  const allowed = new Set(['set', 'empty']);
  for (const blocker of blockers) {
    for (const f of blocker.change?.fields ?? []) {
      assert.ok(allowed.has(f.from), `${blocker.code} ${f.field} from=${f.from}`);
      assert.ok(allowed.has(f.to), `${blocker.code} ${f.field} to=${f.to}`);
    }
  }
});

test('assigning or deleting a base unassigned card allows a full send through DK Cloud', () => {
  const bBase = makeEmptyBuffers(255);
  writeResidentEntry(bBase, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550101',
    sec: 1,
    elev: 1,
    cards: [],
  });
  writeUnassignedCard(bBase, 777);
  const baseState = projectBoardToCloudState(bBase, decodeBoard(bBase));
  assert.deepEqual(baseState.unassignedCards, ['00777']);

  // Option 1: assign the unassigned card to an existing resident.
  const wAssigned = makeEmptyBuffers(255);
  writeResidentEntry(wAssigned, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550101',
    sec: 1,
    elev: 1,
    cards: [777],
  });
  const assignedState = projectBoardToCloudState(wAssigned, decodeBoard(wAssigned));
  assert.deepEqual(assignedState.unassignedCards, []);
  assert.deepEqual(
    cloudPortalSendBlockers(baseState, assignedState, makeLivePortal(), CAPTURED_VOCAB).filter(
      (b) => b.code === 'CLOUD_UNASSIGNED_CARD',
    ),
    [],
  );

  // Option 2: delete the unassigned card from the working copy.
  const wDeleted = makeEmptyBuffers(255);
  writeResidentEntry(wDeleted, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550101',
    sec: 1,
    elev: 1,
    cards: [],
  });
  const deletedState = projectBoardToCloudState(wDeleted, decodeBoard(wDeleted));
  assert.deepEqual(deletedState.unassignedCards, []);
  assert.deepEqual(
    cloudPortalSendBlockers(baseState, deletedState, makeLivePortal(), CAPTURED_VOCAB).filter(
      (b) => b.code === 'CLOUD_UNASSIGNED_CARD',
    ),
    [],
  );
});

test('applyResidentEdit adopts unassigned card records (0xFFFF) in place without duplicates and keeps raw/Mass-Enable refused', () => {
  const b = makeEmptyBuffers(255);
  writeResidentEntry(b, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550101',
    sec: 1,
    elev: 1,
    cards: [],
  });
  // Record 0: 0xFFFF owner bytes (empty BCD -> unassigned).
  b.cards.writeUInt16BE(777, 0);
  b.cards[2] = 0xff;
  b.cards[3] = 0xff;
  // Record 1: invalid BCD owner bytes (0xAA 0xAA -> null BCD -> raw card, stays refused).
  b.cards.writeUInt16BE(888, 4);
  b.cards[6] = 0xaa;
  b.cards[7] = 0xaa;
  // Record 2: Mass-Enable record (0xAB) must stay refused.
  b.cards.writeUInt16BE(999, 8);
  b.cards[10] = MASS_ENABLE;
  b.cards[11] = 2;

  const before = projectBoardToCloudState(b, decodeBoard(b));
  assert.deepEqual(before.unassignedCards, ['00777']);
  assert.ok(before.rawCards.some((c) => c.cardNumber === '00888'));

  // Without explicit opt-in, applyResidentEdit refuses unassigned card takeover (Series 4E safety).
  assert.throws(
    () => applyResidentEdit(b, { directoryCode: '001', cards: ['00777'] }),
    (err: unknown) =>
      typeof err === 'object' && err !== null && 'status' in err && err.status === 409,
  );

  // Assign unassigned card 00777 to resident 001 with explicit opt-in: slot 0 is reused.
  const assigned = applyResidentEdit(
    b,
    { directoryCode: '001', cards: ['00777'] },
    { adoptUnassignedCards: true },
  );
  const afterAssign = projectBoardToCloudState(assigned, decodeBoard(assigned));
  assert.deepEqual(afterAssign.unassignedCards, []);
  assert.deepEqual(afterAssign.entries['001']?.cards, ['00777']);

  // Verify slot 0 was overwritten rather than duplicated.
  const matching777 = [];
  for (let off = 0; off < assigned.cards.length; off += 4) {
    if (assigned.cards.readUInt16BE(off) === 777) matching777.push(off);
  }
  assert.deepEqual(matching777, [0]);

  // Removing it after assigning clears the record cleanly.
  const removed = applyResidentEdit(assigned, { directoryCode: '001', cards: [] });
  const afterRemove = projectBoardToCloudState(removed, decodeBoard(removed));
  assert.deepEqual(afterRemove.unassignedCards, []);
  assert.deepEqual(afterRemove.entries['001']?.cards, []);

  // Raw (invalid BCD) and Mass-Enable records stay refused (409) even with opt-in.
  for (const card of ['00888', '00999']) {
    assert.throws(
      () =>
        applyResidentEdit(
          b,
          { directoryCode: '001', cards: [card] },
          { adoptUnassignedCards: true },
        ),
      (err: unknown) =>
        typeof err === 'object' && err !== null && 'status' in err && err.status === 409,
    );
  }
});

test('realistic live-shaped portal projection passes full preflight with zero blockers and conflicts', () => {
  let bufs = makeEmptyBuffers(255);
  const settings: Record<string, string> = {
    displayLine1: '   Synth Line One',
    displayLine2: '    Synth Line Two',
    displayLine3: '  Synth Line Three',
    displayLine4: '   Synth Line Four',
    displayLine5: 'Instruction 1',
    displayLine6: 'Instruction 2',
    displayLine7: 'Instruction 3',
    displayLine8: 'Instruction 4',
    holdOpen1Begin: '08:00',
    holdOpen1End: '17:00',
    holdOpen1Days: '0111110',
    apbMode: 'Off',
    apbCounterEvery: 'Off',
    apbScheduleTime: '',
  };
  for (let lvl = 2; lvl <= 30; lvl++) {
    for (const tz of [1, 2, 3, 4] as const) {
      settings[`sec${lvl}tz${tz}Begin`] = '';
      settings[`sec${lvl}tz${tz}End`] = '';
      settings[`sec${lvl}tz${tz}Days`] = '0000000';
      settings[`sec${lvl}tz${tz}Relays`] = '0'.repeat(19);
      settings[`sec${lvl}tz${tz}Floors`] = '';
    }
  }
  bufs = applyBoardSettings(bufs, settings);
  writeResidentEntry(bufs, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550101',
    sec: 1,
    elev: 1,
    cards: [508],
  });
  writeResidentEntry(bufs, 1, {
    code: '900',
    name: 'PLUMBER',
    vendor: true,
    sec: 1,
    elev: 1,
    cards: [],
  });

  const base = projectBoardToCloudState(bufs, decodeBoard(bufs));
  const portal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'ALICE',
          phone: '555-0101',
          securityLevel: '01',
          elevatorRefno: '1',
          floor: '',
          cards: [{ device: '00508', notes: '' }],
        }),
      ],
      vendors: [
        makePortalVendor({
          directoryCode: '900',
          name: 'PLUMBER',
          securityLevel: '01',
          elevatorRefno: '1',
          floor: '',
          cards: [],
        }),
      ],
      systemInfo: {
        ...makeLivePortal().systemInfo,
        memory: '3000',
      },
      antiPassBack: {
        ...makeLivePortal().antiPassBack,
        mode: 'Off',
        recordFacilityCounterEvery: 'Off',
        enableScheduledResyncAll: false,
        scheduledResyncTime: '00:00 AM',
        relaysIn: Object.fromEntries(Array.from({ length: 19 }, (_, i) => [i, false])),
        relaysOut: Object.fromEntries(Array.from({ length: 19 }, (_, i) => [i, false])),
      },
      holdOpen: [1, 2, 3, 4, 5, 6, 7, 999].map((slot) => ({
        slot: slot as 1 | 2 | 3 | 4 | 5 | 6 | 7 | 999,
        beginTime: slot === 1 ? '08:00 AM' : '00:00 AM',
        endTime: slot === 1 ? '05:00 PM' : '00:00 AM',
        days: {
          sun: false,
          mon: slot === 1,
          tue: slot === 1,
          wed: slot === 1,
          thu: slot === 1,
          fri: slot === 1,
          sat: false,
        },
        relays: Object.fromEntries(Array.from({ length: 19 }, (_, i) => [i, false])),
      })),
      systemMessage: {
        mode: 'Single Line',
        singleLineMessage: base.settings.systemMessage ?? '',
        singleLineInstructions: base.settings.systemInstruction ?? '',
        eightLineMessages: [
          'Synth Line One',
          'Synth Line Two',
          'Synth Line Three',
          'Synth Line Four',
        ],
        eightLineInstructions: ['Instruction 1', 'Instruction 2', 'Instruction 3', 'Instruction 4'],
      },
      securityLevels: Object.fromEntries(
        Object.entries(makeLivePortal().securityLevels).map(([key, cfg]) => [
          key,
          { ...cfg, beginTime: '00:00 AM', endTime: '00:00 AM' },
        ]),
      ),
    },
  });

  // Verify board time decoding never confuses 0xFF 0xFF ('') with real midnight ('00:00').
  assert.equal(base.settings.holdOpen2Begin, '');
  assert.equal(base.settings.apbScheduleTime, '');
  assert.deepEqual(cloudPortalSendBlockers(base, base, portal, PORTAL_LABELS), []);
  assert.deepEqual(cloudSendBlockers(base, base, portal, PORTAL_LABELS), []);
  assert.equal(
    checkPortalConflicts({
      base,
      working: base,
      portal,
      blankLevel: base.defaultAccess?.securityLevel ?? '',
      vocab: PORTAL_LABELS,
    }),
    null,
  );
  const plan = planCloudSteps(base, base, portal, {
    blankLevel: base.defaultAccess?.securityLevel ?? '',
    vocab: PORTAL_LABELS,
  });
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(plan.steps, []);
});

test('partial-apply replay accepts every intermediate prefix between last applied and trailing indeterminate step', () => {
  // 1) Same person: update_resident saved + add_device missing (both indeterminate).
  const b1 = makeEmptyBuffers(255);
  writeResidentEntry(b1, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550101',
    sec: 1,
    elev: 1,
    cards: [],
  });
  const w1 = cloneBuffers(b1);
  writeResidentEntry(w1, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550101',
    sec: 2,
    elev: 1,
    cards: [606],
  });
  const portal1 = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '001',
          name: 'ALICE',
          phone: '555-0101',
          securityLevel: '01',
          elevatorRefno: '1',
        }),
      ],
    },
  });
  const base1 = projectBoardToCloudState(b1, decodeBoard(b1));
  const work1 = projectBoardToCloudState(w1, decodeBoard(w1));
  const plan1 = planCloudSteps(base1, work1, portal1, { blankLevel: '1', vocab: CAPTURED_VOCAB });
  assert.deepEqual(
    plan1.steps.map((s) => s.kind),
    ['update_resident', 'add_device'],
  );
  const onlyUpdateApplied = assertAndApplySteps(portal1, plan1.steps.slice(0, 1));
  const bothIndeterminate: AppliedStepRecord[] = plan1.steps.map((s) => ({
    stepId: s.stepId,
    kind: s.kind,
    status: 'indeterminate',
    at: '2026-12-31T00:00:00.000Z',
  }));
  assert.equal(
    checkPortalConflicts({
      base: base1,
      working: work1,
      portal: onlyUpdateApplied,
      pendingReplay: {
        snapshot: portal1,
        stepPlan: plan1.steps,
        evidence: {
          evidenceComplete: true,
          appliedSteps: bothIndeterminate,
          applyCompleted: false,
        },
      },
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    }),
    null,
  );

  // External drift the plan cannot produce still conflicts.
  const drifted1 = structuredClone(onlyUpdateApplied);
  if (drifted1.residents[0]) drifted1.residents[0].name = 'STRANGER';
  const driftConflict = checkPortalConflicts({
    base: base1,
    working: work1,
    portal: drifted1,
    pendingReplay: {
      snapshot: portal1,
      stepPlan: plan1.steps,
      evidence: {
        evidenceComplete: true,
        appliedSteps: bothIndeterminate,
        applyCompleted: false,
      },
    },
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.ok(driftConflict);
  assert.equal(driftConflict.recovery, 'overwrite');

  // 2) Cross-tab move: delete_resident saved + add_vendor missing (both indeterminate).
  const b2 = makeEmptyBuffers(255);
  writeResidentEntry(b2, 0, {
    code: '010',
    name: 'MOVER',
    phone: '5550110',
    sec: 2,
    elev: 1,
    cards: [],
  });
  const w2 = makeEmptyBuffers(255);
  writeResidentEntry(w2, 0, {
    code: '010',
    name: 'MOVER',
    vendor: true,
    sec: 2,
    elev: 1,
    cards: [],
  });
  const portal2 = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          directoryCode: '010',
          name: 'MOVER',
          phone: '555-0110',
          securityLevel: '02',
          elevatorRefno: '1',
        }),
      ],
      vendors: [],
    },
  });
  const base2 = projectBoardToCloudState(b2, decodeBoard(b2));
  const work2 = projectBoardToCloudState(w2, decodeBoard(w2));
  const plan2 = planCloudSteps(base2, work2, portal2, { blankLevel: '1', vocab: CAPTURED_VOCAB });
  assert.deepEqual(
    plan2.steps.map((s) => s.kind),
    ['delete_resident', 'add_vendor'],
  );
  const onlyDeleteApplied = assertAndApplySteps(portal2, plan2.steps.slice(0, 1));
  const moveIndeterminate: AppliedStepRecord[] = plan2.steps.map((s) => ({
    stepId: s.stepId,
    kind: s.kind,
    status: 'indeterminate',
    at: '2026-12-31T00:00:00.000Z',
  }));
  assert.equal(
    checkPortalConflicts({
      base: base2,
      working: work2,
      portal: onlyDeleteApplied,
      pendingReplay: {
        snapshot: portal2,
        stepPlan: plan2.steps,
        evidence: {
          evidenceComplete: true,
          appliedSteps: moveIndeterminate,
          applyCompleted: false,
        },
      },
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    }),
    null,
  );
});

test('non-writable Single Line displayLine diff refuses person edit before any write as repair_in_portal', () => {
  const bBufs = makeEmptyBuffers(255);
  writeResidentEntry(bBufs, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550101',
    sec: 1,
    elev: 1,
  });
  const wBufs = makeEmptyBuffers(255);
  writeResidentEntry(wBufs, 0, {
    code: '001',
    name: 'ALICE UPDATED',
    phone: '5550101',
    sec: 1,
    elev: 1,
  });
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const work = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
  const portal = makeLivePortal({
    overrides: {
      residents: [makePortalResident({ directoryCode: '001', name: 'ALICE', phone: '555-0101' })],
      systemMessage: {
        mode: 'Single Line',
        singleLineMessage: base.settings.systemMessage ?? '',
        singleLineInstructions: base.settings.systemInstruction ?? '',
        eightLineMessages: ['PORTAL LINE 1', '', '', ''],
        eightLineInstructions: ['', '', '', ''],
      },
    },
  });
  const conflict = checkPortalConflicts({
    base,
    working: work,
    portal,
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(conflict?.recovery, 'repair_in_portal');
  assert.ok(conflict?.conflicts.some((c) => c.fields.includes('displayLine1')));
  const plan = planCloudSteps(base, work, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
  assert.equal(plan.steps.length, 0);
  assert.ok(
    plan.blockers.some(
      (b) => b.code === 'SEND_UNSUPPORTED_DK_CLOUD' && /DoorKing website/i.test(b.message),
    ),
  );
});

test('invariant: single-setting overwrite conflict is really offered and planned steps resolve that field or refuse', () => {
  const bBufs = makeEmptyBuffers(255);
  const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
  const equalPortal = makeLivePortal({
    overrides: {
      systemMessage: {
        mode: 'Single Line',
        singleLineMessage: base.settings.systemMessage ?? '',
        singleLineInstructions: base.settings.systemInstruction ?? '',
        eightLineMessages: ['', '', '', ''],
        eightLineInstructions: ['', '', '', ''],
      },
    },
  });
  assert.equal(
    checkPortalConflicts({
      base,
      working: base,
      portal: equalPortal,
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    }),
    null,
  );

  const singleFieldCases: Array<[string, () => PortalContent]> = [
    [
      'systemMessage',
      () => {
        const p = structuredClone(equalPortal);
        p.systemMessage.singleLineMessage = 'OTHER MESSAGE';
        return p;
      },
    ],
    [
      'systemInstruction',
      () => {
        const p = structuredClone(equalPortal);
        p.systemMessage.singleLineInstructions = 'OTHER INSTRUCTION';
        return p;
      },
    ],
    [
      'holdOpen1Begin',
      () => {
        const p = structuredClone(equalPortal);
        if (p.holdOpen[0]) p.holdOpen[0].beginTime = '09:00 AM';
        return p;
      },
    ],
    [
      'holdOpen1End',
      () => {
        const p = structuredClone(equalPortal);
        if (p.holdOpen[0]) p.holdOpen[0].endTime = '04:00 PM';
        return p;
      },
    ],
    [
      'relay0Time',
      () => {
        const p = structuredClone(equalPortal);
        const r = p.relaysConfig.relays.find((row) => row.index === 0);
        if (r) r.time = '09';
        return p;
      },
    ],
    [
      'facilityCode1',
      () => {
        const p = structuredClone(equalPortal);
        const fc = p.facilityCodes.codes.find((c) => c.index === 1);
        if (fc) fc.value = '123';
        return p;
      },
    ],
    [
      'apbMode',
      () => {
        const p = structuredClone(equalPortal);
        p.antiPassBack.mode = CAPTURED_VOCAB.apbMode.Active ?? 'Active';
        return p;
      },
    ],
  ];

  for (const [key, makePortal] of singleFieldCases) {
    const portal = makePortal();
    const conflict = checkPortalConflicts({
      base,
      working: base,
      portal,
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.equal(conflict?.recovery, 'overwrite', `${key} must offer overwrite`);
    assert.ok(
      conflict?.conflicts.some((c) => c.fields.includes(key)),
      `${key} must appear in conflicts`,
    );
    const plan = planCloudSteps(base, base, portal, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    if (plan.blockers.length === 0) {
      assert.ok(plan.steps.length > 0, `${key} offered overwrite with neither blockers nor steps`);
      const after = assertAndApplySteps(portal, plan.steps);
      assert.equal(
        checkPortalConflicts({
          base,
          working: base,
          portal: after,
          blankLevel: '1',
          vocab: CAPTURED_VOCAB,
        }),
        null,
        `${key} conflict must be cleared by planned steps`,
      );
    } else {
      assert.equal(plan.steps.length, 0, `${key} refused plan must emit zero steps`);
    }
  }
});

test('portal 000 placeholder for unassigned base cards handles untouched, delete, assign, partial subset, and ambiguous rows', () => {
  const makeBaseWithCards = (cardNums: number[]) => {
    const bufs = makeEmptyBuffers(255);
    writeResidentEntry(bufs, 0, {
      code: '005',
      name: 'ALICE',
      phone: '5550105',
      sec: 1,
      elev: 1,
      cards: [],
    });
    cardNums.forEach((num, idx) => {
      bufs.cards.writeUInt16BE(num, idx * 4);
      bufs.cards[idx * 4 + 2] = 0xff;
      bufs.cards[idx * 4 + 3] = 0xff;
    });
    return bufs;
  };
  const makeZeroPlaceholder = (
    cards: string[],
    overrides?: Partial<ReturnType<typeof makePortalResident>>,
  ) =>
    makePortalResident({
      directoryCode: '000',
      name: '',
      areaCode: '',
      phone: '',
      entryCode: '',
      notes: '',
      floor: '',
      securityLevel: '01',
      elevatorRefno: '1',
      cards: cards.map((device) => ({ device, notes: '' })),
      ...overrides,
    });

  // 1) Untouched: zero conflict against base, still blocked by CLOUD_UNASSIGNED_CARD.
  const b1 = makeBaseWithCards([777]);
  const base1 = projectBoardToCloudState(b1, decodeBoard(b1));
  const portal1 = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({ directoryCode: '005', name: 'ALICE', phone: '555-0105' }),
        makeZeroPlaceholder(['00777']),
      ],
    },
  });
  assert.equal(
    checkPortalConflicts({
      base: base1,
      working: base1,
      portal: portal1,
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    }),
    null,
  );
  assert.ok(
    cloudSendBlockers(base1, base1, portal1, CAPTURED_VOCAB).some(
      (b) => b.code === 'CLOUD_UNASSIGNED_CARD',
    ),
  );

  // 2) Card deleted in working: no conflict, plans delete_resident 000, verifies clean after apply.
  const wDel = cloneBuffers(b1);
  wDel.cards.fill(0xff, 0, 4);
  const workDel = projectBoardToCloudState(wDel, decodeBoard(wDel));
  assert.equal(
    checkPortalConflicts({
      base: base1,
      working: workDel,
      portal: portal1,
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    }),
    null,
  );
  const delPlan = planCloudSteps(base1, workDel, portal1, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(delPlan.blockers, []);
  assert.deepEqual(
    delPlan.steps.map((s) => ({ kind: s.kind, code: 'directoryCode' in s ? s.directoryCode : '' })),
    [{ kind: 'delete_resident', code: '000' }],
  );
  const afterDel = assertAndApplySteps(portal1, delPlan.steps);
  assert.equal(
    verifyPostApplyIntent(workDel, afterDel, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      preflightPortal: portal1,
      stepPlan: delPlan.steps,
    }).ok,
    true,
  );

  // 3) Card assigned to resident 005: deletes 000 FIRST, then adds card to 005, verifies clean.
  const wAssign = applyResidentEdit(
    b1,
    { directoryCode: '005', cards: ['00777'] },
    { adoptUnassignedCards: true },
  );
  const workAssign = projectBoardToCloudState(wAssign, decodeBoard(wAssign));
  assert.equal(
    checkPortalConflicts({
      base: base1,
      working: workAssign,
      portal: portal1,
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    }),
    null,
  );
  const assignPlan = planCloudSteps(base1, workAssign, portal1, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(assignPlan.blockers, []);
  assert.deepEqual(
    assignPlan.steps.map((s) => ({
      kind: s.kind,
      code: 'directoryCode' in s ? s.directoryCode : '',
    })),
    [
      { kind: 'delete_resident', code: '000' },
      { kind: 'add_device', code: '005' },
    ],
  );
  const afterAssign = assertAndApplySteps(portal1, assignPlan.steps);
  assert.equal(
    verifyPostApplyIntent(workAssign, afterAssign, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      preflightPortal: portal1,
      stepPlan: assignPlan.steps,
    }).ok,
    true,
  );

  // 4) Ambiguous 000 row (name, notes, floor, extra card, or duplicate zero rows) -> repair_in_portal.
  for (const badResidents of [
    [
      makePortalResident({ directoryCode: '005', name: 'ALICE', phone: '555-0105' }),
      makeZeroPlaceholder(['00777'], { name: 'REAL PERSON' }),
    ],
    [
      makePortalResident({ directoryCode: '005', name: 'ALICE', phone: '555-0105' }),
      makeZeroPlaceholder(['00777'], { notes: 'KEEP NOTE' }),
    ],
    [
      makePortalResident({ directoryCode: '005', name: 'ALICE', phone: '555-0105' }),
      makeZeroPlaceholder(['00777'], { floor: '2' }),
    ],
    [
      makePortalResident({ directoryCode: '005', name: 'ALICE', phone: '555-0105' }),
      makeZeroPlaceholder(['00777', '00888']),
    ],
    [
      makePortalResident({ directoryCode: '005', name: 'ALICE', phone: '555-0105' }),
      makeZeroPlaceholder(['00777']),
      makeZeroPlaceholder([]),
    ],
  ]) {
    const badPortal = makeLivePortal({ overrides: { residents: badResidents } });
    const conflict = checkPortalConflicts({
      base: base1,
      working: workDel,
      portal: badPortal,
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.equal(conflict?.recovery, 'repair_in_portal');
    const plan = planCloudSteps(base1, workDel, badPortal, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.equal(plan.steps.length, 0);
    assert.ok(plan.blockers.length > 0);
  }

  // 5) Populated zero-code entry on working board holding a base unassigned card -> refused before first write.
  const wZero = cloneBuffers(b1);
  writeResidentEntry(wZero, 1, {
    code: '000',
    name: 'ZERO PERSON',
    phone: '5550199',
    sec: 1,
    elev: 1,
    cards: [],
  });
  wZero.cards.writeUInt16BE(777, 0);
  wZero.cards[2] = 0xf0;
  wZero.cards[3] = 0x00;
  const workZero = projectBoardToCloudState(wZero, decodeBoard(wZero));
  assert.ok(
    cloudSendBlockers(base1, workZero, null, CAPTURED_VOCAB).some(
      (b) => b.code === 'CLOUD_PORTAL_UNKNOWN',
    ),
  );
  const zeroWorkConflict = checkPortalConflicts({
    base: base1,
    working: workZero,
    portal: portal1,
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(zeroWorkConflict?.recovery, 'repair_in_portal');
  const zeroWorkPlan = planCloudSteps(base1, workZero, portal1, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.equal(zeroWorkPlan.steps.length, 0);
  assert.ok(zeroWorkPlan.blockers.length > 0);
});

test('Series 30 adopts unassigned cards for non-zero codes; CSV 000 refuses with 409 leaving bytes unchanged; Series 4E refuses 409', () => {
  const b = makeEmptyBuffers(10);
  writeResidentEntry(b, 0, {
    code: '001',
    name: 'ALICE',
    phone: '5550101',
    sec: 1,
    elev: 1,
    cards: [],
  });
  const ownCards = Array.from({ length: 24 }, (_, idx) => 100 + idx);
  writeResidentEntry(b, 1, {
    code: '000',
    name: 'EXISTING ZERO',
    phone: '5550100',
    sec: 1,
    elev: 1,
    cards: ownCards,
  });
  // Place ownerless card 00777 (0xFFFF) right after the 24 owned cards.
  const unassignedOff = ownCards.length * 4;
  b.cards.writeUInt16BE(777, unassignedOff);
  b.cards[unassignedOff + 2] = 0xff;
  b.cards[unassignedOff + 3] = 0xff;
  const originalCards = Buffer.from(b.cards);
  const files = { 'names.bin': b.names, 'phone.bin': b.phone, 'cards.bin': b.cards };

  // Series 30 updateResident on non-zero code 001 adopts 0xFFFF in place.
  const s30Res = series30Adapter.directory.updateResident(
    files,
    10,
    '001',
    { cards: ['00777'] },
    {},
  );
  const s30Card = s30Res.files['cards.bin'];
  assert.ok(s30Card);
  assert.equal(s30Card.readUInt16BE(unassignedOff), 777);
  assert.equal(s30Card[unassignedOff + 2], 0xf0);
  assert.equal(s30Card[unassignedOff + 3], 0x01);

  // Series 30 CSV import on populated 000 with 24 own cards claiming ownerless 00777 (within 25-card limit):
  // refused with honest 409 error and zero card bytes changed.
  const csvRes = series30Adapter.directory.importResidents(
    files,
    10,
    [
      {
        directoryCode: '000',
        name: 'EXISTING ZERO',
        cards: [...ownCards.map((c) => String(c).padStart(5, '0')), '00777'],
      },
    ],
    { editOpts: {} },
  );
  assert.equal(csvRes.errors.length, 1);
  assert.match(csvRes.errors[0]?.error ?? '', /has no owner.*non-zero/i);
  assert.ok(csvRes.files['cards.bin']?.equals(originalCards));

  // Series 4E updateResident refuses unassigned 0xFFFF card takeover with honest 409 message.
  assert.throws(
    () => series4eAdapter.directory.updateResident(files, 10, '001', { cards: ['00777'] }, {}),
    (err: unknown) =>
      typeof err === 'object' &&
      err !== null &&
      'status' in err &&
      err.status === 409 &&
      err instanceof Error &&
      /without an owner and can't be assigned here/.test(err.message),
  );
});

test('H-3 & B-4: strict 6-row table, APB Active<->Off on capable portal, false-flag refusal on all 10 apb* keys, and B-4 mismatch note', () => {
  const baseBufs = makeEmptyBuffers(255);
  const baseState = projectBoardToCloudState(baseBufs, decodeBoard(baseBufs), {
    tracker: { enabled: false, tracker1: false, tracker2: false },
  });

  // Tracker off, relay 3-18 controls absent, gate values zero -> allowed.
  const trackerOffPortal = makeLivePortal({ trackerEnabled: false });
  const cleanPlan = planCloudSteps(baseState, baseState, trackerOffPortal, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(cleanPlan.blockers, []);

  // Differing non-blank inactive display text -> refused naming 8-line display text.
  const diffDisplayPortal = makeLivePortal({
    trackerEnabled: false,
    overrides: {
      systemMessage: {
        mode: 'Single Line',
        singleLineMessage: 'MSG',
        singleLineInstructions: 'INSTR',
        eightLineMessages: ['DIFFERING TEXT', '', '', ''],
        eightLineInstructions: ['', '', '', ''],
      },
    },
  });
  const displayBlockers = cloudPortalSendBlockers(
    baseState,
    baseState,
    diffDisplayPortal,
    CAPTURED_VOCAB,
  );
  assert.ok(displayBlockers.some((b) => /8-line display text/i.test(b.message)));

  // Hidden non-zero expansion selection while Tracker off -> refused.
  const hiddenRelayWork = applyBoardSettings(cloneBuffers(baseBufs), {
    holdOpenRelay3: '10000000',
  });
  const hiddenRelayState = projectBoardToCloudState(hiddenRelayWork, decodeBoard(hiddenRelayWork), {
    tracker: { enabled: false, tracker1: false, tracker2: false },
  });
  const hiddenBlockers = cloudPortalSendBlockers(
    baseState,
    hiddenRelayState,
    trackerOffPortal,
    CAPTURED_VOCAB,
  );
  assert.ok(hiddenBlockers.length > 0);

  // B-4: Active <-> Off works in both directions when portal antiPassBackEnabled === true.
  const apbCapableOff = makeLivePortal({ trackerEnabled: false });
  apbCapableOff.systemInfo.antiPassBackEnabled = true;
  apbCapableOff.antiPassBack.mode = CAPTURED_VOCAB.apbMode.Off ?? 'Off';
  const apbActiveBufs = applyBoardSettings(cloneBuffers(baseBufs), { apbMode: 'Active' });
  const apbActiveState = projectBoardToCloudState(apbActiveBufs, decodeBoard(apbActiveBufs), {
    tracker: { enabled: false, tracker1: false, tracker2: false },
  });
  const toActivePlan = planCloudSteps(baseState, apbActiveState, apbCapableOff, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(toActivePlan.blockers, []);
  assert.ok(toActivePlan.steps.some((s) => s.kind === 'update_anti_pass_back'));

  const apbCapableOn = simApplySteps(apbCapableOff, toActivePlan.steps);
  const toOffPlan = planCloudSteps(apbActiveState, baseState, apbCapableOn, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(toOffPlan.blockers, []);
  assert.ok(toOffPlan.steps.some((s) => s.kind === 'update_anti_pass_back'));

  // B-4: antiPassBackEnabled === false refuses any difference across all 10 apb* keys.
  const apbDisabledPortal = makeLivePortal({ trackerEnabled: false });
  apbDisabledPortal.systemInfo.antiPassBackEnabled = false;
  const apbEdits: Array<[string, string]> = [
    ['apbMode', 'Active'],
    ['apbRelaysIn', '1'],
    ['apbRelaysOut', '2'],
    ['apbCounterEvery', '15 Mins'],
    ['apbCounterReset', '5'],
    ['apbResyncAll', 'Yes'],
    ['apbResyncList', '101,,,,'],
    ['apbScheduleEnabled', 'Yes'],
    ['apbScheduleDays', '1000000'],
    ['apbScheduleTime', '08:00'],
  ];
  for (const [key, val] of apbEdits) {
    const edited = applyBoardSettings(cloneBuffers(baseBufs), { [key]: val });
    const editedState = projectBoardToCloudState(edited, decodeBoard(edited), {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const blockers = cloudPortalSendBlockers(
      baseState,
      editedState,
      apbDisabledPortal,
      CAPTURED_VOCAB,
    );
    assert.ok(
      blockers.some(
        (b) =>
          b.code === 'SEND_UNSUPPORTED_DK_CLOUD' &&
          b.message.includes(key) &&
          /Anti-Pass Back is disabled/i.test(b.message),
      ),
      `expected B-4 refusal naming ${key}, got ${JSON.stringify(blockers)}`,
    );
  }
});

test('DK Cloud Tracker refusals, working-only blocker, custom relay names, recovery, and one-send switch-on', () => {
  const customNames = (p: PortalContent): PortalContent => ({
    ...p,
    relaysConfig: {
      ...p.relaysConfig,
      relays: p.relaysConfig.relays.map((r) => ({
        ...r,
        header: `Custom ${r.index}`,
        description: `Door ${r.index}`,
      })),
    },
  });

  // 1. Switch-on + relay 0 time change (default and custom relay names), no trailing relays_time.
  for (const [label, decorate] of [
    ['default', (p: PortalContent) => p],
    ['custom', customNames],
  ] as const) {
    const bBufs = applyBoardSettings(makeEmptyBuffers(255), { relay0Time: '5', relay2Time: '8' });
    const wBufs = applyBoardSettings(cloneBuffers(bBufs), { relay0Time: '9', relay2Time: '0' });
    const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs), {
      tracker: { enabled: true, tracker1: false, tracker2: true },
    });
    const portal = decorate(makeLivePortal({ trackerEnabled: false }));
    if (portal.relaysConfig.relays[0]) portal.relaysConfig.relays[0].time = '05';
    if (portal.relaysConfig.relays[2]) portal.relaysConfig.relays[2].time = '08';
    const plan = planCloudSteps(base, working, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
    assert.deepEqual(plan.blockers, [], label);
    assert.deepEqual(
      plan.steps.map((s) => s.kind),
      ['update_relays', 'update_system_info', 'update_relays'],
      label,
    );
    const after = assertAndApplySteps(portal, plan.steps);
    assert.equal(after.relaysConfig.relays.find((r) => r.index === 0)?.time, '09', label);
    assert.equal(after.relaysConfig.relays.find((r) => r.index === 2)?.time, '00', label);
    if (label === 'custom') {
      assert.equal(after.relaysConfig.relays.find((r) => r.index === 0)?.header, 'Custom 0');
      assert.equal(after.relaysConfig.relays.find((r) => r.index === 2)?.description, 'Door 2');
    }
    assert.deepEqual(
      verifyPostApplyIntent(working, after, {
        blankLevel: '1',
        vocab: CAPTURED_VOCAB,
        preflightPortal: portal,
        stepPlan: plan.steps,
      }),
      { ok: true, conflicts: [] },
      label,
    );
  }

  // 2. Master off with Tracker 1 control absent and a resident edit before it -> 0 writes.
  {
    const bBufs = makeEmptyBuffers(255);
    const wBufs = cloneBuffers(bBufs);
    writeResidentEntry(wBufs, 0, { code: '001', name: 'ALICE', phone: '5550101' });
    const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
      tracker: { enabled: true, tracker1: false, tracker2: true },
    });
    const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs), {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const portal = makeLivePortal({
      trackerEnabled: true,
      tracker1Enabled: false,
      tracker2Enabled: true,
    });
    portal.relaysConfig.tracker1Available = false;
    const plan = planCloudSteps(base, working, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
    assert.deepEqual(plan.steps, []);
    assert.equal(plan.blockers.length, 1);
    assert.match(plan.blockers[0]?.message ?? '', /aren't available in DK Cloud/i);
  }

  // 3. Tracker 1 website {true,true,true}/{true,true,false} -> off (with resident edit) & target Tracker 1 on -> 0 writes.
  for (const t2 of [true, false]) {
    const bBufs = makeEmptyBuffers(255);
    const wBufs = cloneBuffers(bBufs);
    writeResidentEntry(wBufs, 0, { code: '001', name: 'ALICE', phone: '5550101' });
    const portal = makeLivePortal({
      trackerEnabled: true,
      tracker1Enabled: true,
      tracker2Enabled: t2,
    });
    const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
      tracker: { enabled: true, tracker1: true, tracker2: t2 },
    });
    const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs), {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const plan = planCloudSteps(base, working, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
    assert.deepEqual(plan.steps, []);
    assert.equal(
      plan.blockers.some(
        (b) =>
          b.message ===
          "Tracker 1 is set differently on DoorKing's website. DK Cloud cannot switch it. Correct it there, then send again.",
      ),
      true,
    );
  }
  {
    const bBufs = makeEmptyBuffers(255);
    const portalOff = makeLivePortal({ trackerEnabled: false });
    const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const working = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
      tracker: { enabled: true, tracker1: true, tracker2: false },
    });
    const plan = planCloudSteps(base, working, portalOff, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.deepEqual(plan.steps, []);
    assert.equal(
      plan.blockers[0]?.message,
      "Tracker 1 is set differently on DoorKing's website. DK Cloud cannot switch it. Correct it there, then send again.",
    );
  }

  // 4. {true,false,true} -> {true,false,false} (default & custom names) -> 0 writes.
  for (const decorate of [(p: PortalContent) => p, customNames]) {
    const bBufs = makeEmptyBuffers(255);
    const portal = decorate(
      makeLivePortal({ trackerEnabled: true, tracker1Enabled: false, tracker2Enabled: true }),
    );
    const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
      tracker: { enabled: true, tracker1: false, tracker2: true },
    });
    const working = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
      tracker: { enabled: true, tracker1: false, tracker2: false },
    });
    const plan = planCloudSteps(base, working, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
    assert.deepEqual(plan.steps, []);
    assert.equal(
      plan.blockers[0]?.message,
      'Turn Tracker off completely in Gate Config, then send again.',
    );
  }

  // 5. Custom relay names survive Master off -> Master on -> Tracker 2 on.
  {
    const bBufs = applyBoardSettings(makeEmptyBuffers(255), { relay2Time: '0' });
    const wOffBufs = applyBoardSettings(cloneBuffers(bBufs), { relay2Time: '6' });
    const pOn = customNames(
      makeLivePortal({ trackerEnabled: true, tracker1Enabled: false, tracker2Enabled: true }),
    );
    if (pOn.relaysConfig.relays[2]) pOn.relaysConfig.relays[2].time = '00';
    const baseOn = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
      tracker: { enabled: true, tracker1: false, tracker2: true },
    });
    const workOff = projectBoardToCloudState(wOffBufs, decodeBoard(wOffBufs), {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const offPlan = planCloudSteps(baseOn, workOff, pOn, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.deepEqual(offPlan.blockers, []);
    const pOff = assertAndApplySteps(pOn, offPlan.steps);
    assert.equal(pOff.relaysConfig.relays.find((r) => r.index === 2)?.header, 'Custom 2');
    const onPlan = planCloudSteps(workOff, baseOn, pOff, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.deepEqual(onPlan.blockers, []);
    const relaySteps = [...offPlan.steps, ...onPlan.steps].filter(
      (s) => s.kind === 'update_relays',
    );
    assert.equal(
      relaySteps.some((s) => s.options?.tracker2Enabled === false),
      false,
      'unticking only Tracker 2 would reset the names of relays 3..10',
    );
    assert.equal(
      relaySteps.some((s) => s.relays.some((r) => r.description !== undefined)),
      false,
    );
    // The website kept the names of relays 3..10 while Master was off, so they return with Tracker 2.
    const pOnExpected = assertAndApplySteps(pOff, onPlan.steps);
    const pOnAgain = customNames(pOnExpected);
    assert.equal(pOnAgain.relaysConfig.relays.find((r) => r.index === 10)?.header, 'Custom 10');
    assert.notEqual(
      pOnExpected.relaysConfig.relays.find((r) => r.index === 10)?.header,
      'Custom 10',
    );
    assert.deepEqual(
      verifyPostApplyIntent(baseOn, pOnAgain, {
        blankLevel: '1',
        vocab: CAPTURED_VOCAB,
        trackerTarget: baseOn.tracker,
        expectedPortal: pOnExpected,
        preflightPortal: pOff,
        stepPlan: onPlan.steps,
      }),
      { ok: true, conflicts: [] },
    );
  }

  // 6. Tracker 2 already on, no saved switch, relay2Time '5' -> 0 writes.
  {
    const bBufs = applyBoardSettings(makeEmptyBuffers(255), { relay2Time: '5' });
    const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
    const working = projectBoardToCloudState(bBufs, decodeBoard(bBufs));
    const portal = makeLivePortal({
      trackerEnabled: true,
      tracker1Enabled: false,
      tracker2Enabled: true,
    });
    const plan = planCloudSteps(base, working, portal, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
      trackerTarget: { enabled: true, tracker1: false, tracker2: true },
    });
    assert.deepEqual(plan.steps, []);
    assert.equal(plan.blockers[0]?.message, 'Turn Tracker 2 on in Gate Config, then send again.');
  }

  // 7. Working-only expansion relay blocker & stopped switch-off recovery.
  {
    const usedBufs = applyBoardSettings(makeEmptyBuffers(255), { holdOpenRelay5: '10000000' });
    const clearedBufs = applyBoardSettings(makeEmptyBuffers(255), {
      holdOpenRelay5: '00000000',
      relay2Time: '6',
    });
    const baseUsed = projectBoardToCloudState(usedBufs, decodeBoard(usedBufs), {
      tracker: { enabled: true, tracker1: false, tracker2: true },
    });
    const workCleared = projectBoardToCloudState(clearedBufs, decodeBoard(clearedBufs), {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const pStart = makeLivePortal({
      trackerEnabled: true,
      tracker1Enabled: false,
      tracker2Enabled: true,
    });
    if (pStart.holdOpen[0]) pStart.holdOpen[0].relays[5] = true;
    // Working still uses relay 5 (with relay2Time='0' so M-3 does not mask it) -> refused for relay 5.
    const workStillUsedBufs = applyBoardSettings(cloneBuffers(usedBufs), { relay2Time: '0' });
    const workStillUsed = projectBoardToCloudState(
      workStillUsedBufs,
      decodeBoard(workStillUsedBufs),
      { tracker: { enabled: false, tracker1: false, tracker2: false } },
    );
    const stillUsedBlockers = cloudPortalSendBlockers(
      baseUsed,
      workStillUsed,
      makeLivePortal({ trackerEnabled: false }),
      CAPTURED_VOCAB,
    );
    assert.equal(
      stillUsedBlockers.some((b) => /Tracker 2 relays/i.test(b.message)),
      true,
      JSON.stringify(stillUsedBlockers),
    );
    // Gate copy uses relay 5, working cleared it -> allowed even when portal is already off!
    const pOff = makeLivePortal({ trackerEnabled: false });
    assert.deepEqual(cloudPortalSendBlockers(baseUsed, workCleared, pOff, CAPTURED_VOCAB), []);
    // Stop after clears, after master off, after time restore -> no conflict and only missing steps.
    const fullPlan = planCloudSteps(baseUsed, workCleared, pStart, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.deepEqual(fullPlan.blockers, []);
    const clearStep = fullPlan.steps[0];
    const masterOffStep = fullPlan.steps[1];
    assert.ok(clearStep && masterOffStep);
    const pendingAt = (appliedCount: number) => ({
      snapshot: pStart,
      stepPlan: fullPlan.steps,
      evidence: {
        evidenceComplete: true,
        applyCompleted: appliedCount === fullPlan.steps.length,
        appliedSteps: fullPlan.steps.slice(0, appliedCount).map((s) => ({
          stepId: s.stepId,
          kind: s.kind,
          status: 'applied' as const,
          at: '2027-01-02T00:00:00.000Z',
        })),
      },
    });
    const afterClear = applyStepToPortal(pStart, clearStep);
    assert.equal(
      checkPortalConflicts({
        base: baseUsed,
        working: workCleared,
        portal: afterClear,
        pendingReplay: pendingAt(1),
        blankLevel: '1',
        vocab: CAPTURED_VOCAB,
      }),
      null,
    );
    const afterClearPlan = planCloudSteps(baseUsed, workCleared, afterClear, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.deepEqual(afterClearPlan.blockers, []);
    assert.equal(afterClearPlan.steps.length, fullPlan.steps.length - 1);
    const afterMasterOff = applyStepToPortal(afterClear, masterOffStep);
    assert.equal(
      checkPortalConflicts({
        base: baseUsed,
        working: workCleared,
        portal: afterMasterOff,
        pendingReplay: pendingAt(2),
        blankLevel: '1',
        vocab: CAPTURED_VOCAB,
      }),
      null,
    );
    const afterMasterOffPlan = planCloudSteps(baseUsed, workCleared, afterMasterOff, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.deepEqual(afterMasterOffPlan.blockers, []);
    assert.equal(afterMasterOffPlan.steps.length, fullPlan.steps.length - 2);
    const afterRestore = assertAndApplySteps(pStart, fullPlan.steps);
    assert.equal(
      checkPortalConflicts({
        base: baseUsed,
        working: workCleared,
        portal: afterRestore,
        pendingReplay: pendingAt(fullPlan.steps.length),
        blankLevel: '1',
        vocab: CAPTURED_VOCAB,
      }),
      null,
    );
    const donePlan = planCloudSteps(baseUsed, workCleared, afterRestore, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.deepEqual(donePlan.blockers, []);
    assert.deepEqual(donePlan.steps, []);

    // Tracker switched off by hand on the website with relay 5 still ticked -> one send clears it.
    const manualOffTickLeft = makeLivePortal({ trackerEnabled: false });
    const tickedRow = manualOffTickLeft.holdOpen[0];
    assert.ok(tickedRow);
    tickedRow.relays[5] = true;
    assert.equal(
      checkPortalConflicts({
        base: baseUsed,
        working: workCleared,
        portal: manualOffTickLeft,
        blankLevel: '1',
        vocab: CAPTURED_VOCAB,
      }),
      null,
    );
    const manualOffPlan = planCloudSteps(baseUsed, workCleared, manualOffTickLeft, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.deepEqual(manualOffPlan.blockers, []);
    assert.deepEqual(
      manualOffPlan.steps.map((s) => s.kind),
      ['update_hold_open', 'update_relays'],
    );
    assert.equal(
      manualOffPlan.steps.some((s) => s.kind === 'update_relays' && s.options !== undefined),
      false,
    );
    const manualOffAfter = assertAndApplySteps(manualOffTickLeft, manualOffPlan.steps);
    assert.equal(manualOffAfter.holdOpen[0]?.relays[5], false);
    assert.deepEqual(
      verifyPostApplyIntent(workCleared, manualOffAfter, {
        blankLevel: '1',
        vocab: CAPTURED_VOCAB,
      }),
      { ok: true, conflicts: [] },
    );
  }

  // 8. One-send switch-on + relays 3..10. After it was applied, moving the tick to another row is a
  // website conflict unless the completed send explains the value found there.
  {
    const bBufs = makeEmptyBuffers(255);
    const wBufs = applyBoardSettings(cloneBuffers(bBufs), {
      relay2Time: '0',
      holdOpenRelay5: '10000000',
    });
    const base = projectBoardToCloudState(bBufs, decodeBoard(bBufs), {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs), {
      tracker: { enabled: true, tracker1: false, tracker2: true },
    });
    const portalOff = makeLivePortal({ trackerEnabled: false });
    const plan = planCloudSteps(base, working, portalOff, {
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    });
    assert.deepEqual(plan.blockers, []);
    assert.ok(
      plan.steps.some((s) => s.kind === 'update_relays' && s.options?.tracker2Enabled === true),
    );
    assert.ok(plan.steps.some((s) => s.kind === 'update_hold_open' && s.slot.relays[5] === true));
    const after = assertAndApplySteps(portalOff, plan.steps);
    assert.equal(after.relaysConfig.tracker2Enabled, true);
    assert.equal(after.holdOpen[0]?.relays[5], true);

    const laterBufs = applyBoardSettings(cloneBuffers(wBufs), { holdOpenRelay5: '01000000' });
    const conflictInput = {
      base,
      working: projectBoardToCloudState(laterBufs, decodeBoard(laterBufs), {
        tracker: working.tracker ?? undefined,
      }),
      portal: after,
      blankLevel: '1',
      vocab: CAPTURED_VOCAB,
    };
    assert.ok(checkPortalConflicts(conflictInput), 'unexplained website value must conflict');
    assert.equal(
      checkPortalConflicts({
        ...conflictInput,
        pendingReplay: {
          snapshot: portalOff,
          stepPlan: plan.steps,
          evidence: {
            evidenceComplete: true,
            applyCompleted: true,
            appliedSteps: plan.steps.map((s) => ({
              stepId: s.stepId,
              kind: s.kind,
              status: 'applied' as const,
              at: '2027-01-02T00:00:00.000Z',
            })),
          },
        },
      }),
      null,
    );
  }
});

test('DK Cloud midnight-crossing window blocker on Security Levels and Hold Open', () => {
  const portal = makeLivePortal();
  const empty = makeEmptyBuffers(255);
  const base = projectBoardToCloudState(empty, decodeBoard(empty));
  const NEUTRAL = 'DK Cloud cannot save a time window that crosses midnight.';

  // Refused when written on both Hold Open and Security Levels (22:00 -> 06:00 and 13:00 -> 00:00).
  for (const [label, edits] of [
    [
      'holdOpen 22->06',
      { holdOpen1Begin: '22:00', holdOpen1End: '06:00', holdOpen1Days: '0111110' },
    ],
    [
      'holdOpen 13->00',
      { holdOpen1Begin: '13:00', holdOpen1End: '00:00', holdOpen1Days: '0111110' },
    ],
    ['sec 22->06', { sec2tz1Begin: '22:00', sec2tz1End: '06:00', sec2tz1Days: '0111110' }],
    ['sec 13->00', { sec2tz1Begin: '13:00', sec2tz1End: '00:00', sec2tz1Days: '0111110' }],
  ] as const) {
    const wBufs = applyBoardSettings(cloneBuffers(empty), edits);
    const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
    // Without a website read nobody knows whether the row must be written, so nothing is refused.
    assert.deepEqual(
      cloudPortalSendBlockers(base, working, null, CAPTURED_VOCAB),
      [],
      `${label} without a website read`,
    );

    const plan = planCloudSteps(base, working, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
    assert.deepEqual(plan.steps, [], label);
    const planMatch = plan.blockers.find((b) => b.message.includes(NEUTRAL));
    assert.ok(planMatch, `${label} plan: expected neutral blocker`);
    assert.equal(
      /12:00\s*AM/i.test(planMatch.message),
      false,
      `${label}: must not suggest 12:00 AM`,
    );
  }

  // Allowed: equal times (08:00 -> 08:00) and unset ('' / 00:00 AM).
  for (const [label, edits] of [
    [
      'holdOpen equal',
      { holdOpen1Begin: '08:00', holdOpen1End: '08:00', holdOpen1Days: '0111110' },
    ],
    ['sec equal', { sec2tz1Begin: '08:00', sec2tz1End: '08:00', sec2tz1Days: '0111110' }],
    [
      'holdOpen unset begin',
      { holdOpen1Begin: '', holdOpen1End: '06:00', holdOpen1Days: '0111110' },
    ],
    ['sec unset end', { sec2tz1Begin: '22:00', sec2tz1End: '', sec2tz1Days: '0111110' }],
  ] as const) {
    const wBufs = applyBoardSettings(cloneBuffers(empty), edits);
    const working = projectBoardToCloudState(wBufs, decodeBoard(wBufs));
    const plan = planCloudSteps(base, working, portal, { blankLevel: '1', vocab: CAPTURED_VOCAB });
    assert.deepEqual(
      plan.blockers.filter((b) => b.message.includes(NEUTRAL)),
      [],
      `${label} plan`,
    );
  }

  // Allowed when untouched (already matches portal, not written).
  const portalMidnight = structuredClone(portal);
  if (portalMidnight.holdOpen[0]) {
    portalMidnight.holdOpen[0].beginTime = '10:00 PM';
    portalMidnight.holdOpen[0].endTime = '06:00 AM';
    portalMidnight.holdOpen[0].days = {
      sun: false,
      mon: true,
      tue: true,
      wed: true,
      thu: true,
      fri: true,
      sat: false,
    };
  }
  const untouchedBufs = applyBoardSettings(cloneBuffers(empty), {
    holdOpen1Begin: '22:00',
    holdOpen1End: '06:00',
    holdOpen1Days: '0111110',
    talkTime: '2:00',
  });
  const untouchedWork = projectBoardToCloudState(untouchedBufs, decodeBoard(untouchedBufs));
  const untouchedPlan = planCloudSteps(base, untouchedWork, portalMidnight, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
  });
  assert.deepEqual(
    untouchedPlan.blockers.filter((b) => b.message.includes(NEUTRAL)),
    [],
    'untouched midnight row matching portal must not block unrelated send',
  );
  assert.ok(
    untouchedPlan.steps.some((s) => s.kind === 'update_system_info'),
    'unrelated talkTime write still planned',
  );
});

test('DK Cloud refuses missing Tracker control even on unchanged target, and allows Tracker 2 switch-on while Tracker 1 is already on', () => {
  const empty = makeEmptyBuffers(255);
  const base = projectBoardToCloudState(empty, decodeBoard(empty));

  // Missing Tracker 1 control with unchanged target {true, false, true} must still refuse (unreadable != off).
  const portalMissingT1 = makeLivePortal();
  portalMissingT1.systemInfo.trackerEnabled = true;
  portalMissingT1.relaysConfig.tracker1Available = false;
  portalMissingT1.relaysConfig.tracker1Enabled = false;
  portalMissingT1.relaysConfig.tracker2Available = true;
  portalMissingT1.relaysConfig.tracker2Enabled = true;
  const resBufs = cloneBuffers(empty);
  const workWithRes = projectBoardToCloudState(resBufs, decodeBoard(resBufs), {
    tracker: { enabled: true, tracker1: false, tracker2: true },
  });
  workWithRes.entries['0101'] = {
    tab: 'resident',
    directoryCode: '0101',
    name: 'Missing Ctrl Resident',
    hidden: false,
    areaCode: '214',
    phone: '5550199',
    entryCode: '1234',
    securityLevel: '1',
    elevatorRef: '',
    floor: '',
    cards: [],
  };
  for (const target of [{ enabled: true, tracker1: false, tracker2: true }, null] as const) {
    const missingBlockers = cloudPortalSendBlockers(
      base,
      workWithRes,
      portalMissingT1,
      CAPTURED_VOCAB,
      target,
    );
    assert.ok(
      missingBlockers.some((b) => /Tracker switches aren't available/i.test(b.message)),
      `expected missing Tracker controls blocker for target=${JSON.stringify(target)}, got ${JSON.stringify(missingBlockers)}`,
    );
  }
  const missingPlan = planCloudSteps(base, workWithRes, portalMissingT1, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    trackerTarget: { enabled: true, tracker1: false, tracker2: true },
  });
  assert.deepEqual(missingPlan.steps, []);
  assert.ok(missingPlan.blockers.some((b) => /Tracker switches aren't available/i.test(b.message)));

  // Website already has Tracker 1 on ({true, true, false}) and target turns Tracker 2 on ({true, true, true}):
  // no T1 blocker, and emitted step sets ONLY tracker2Enabled: true.
  const portalT1On = makeLivePortal();
  portalT1On.systemInfo.trackerEnabled = true;
  portalT1On.relaysConfig.tracker1Available = true;
  portalT1On.relaysConfig.tracker1Enabled = true;
  portalT1On.relaysConfig.tracker2Available = true;
  portalT1On.relaysConfig.tracker2Enabled = false;
  const t1Base = projectBoardToCloudState(empty, decodeBoard(empty), {
    tracker: { enabled: true, tracker1: true, tracker2: false },
  });
  const t2Bufs = applyBoardSettings(cloneBuffers(empty), { relay2Time: '0' });
  const t1t2Work = projectBoardToCloudState(t2Bufs, decodeBoard(t2Bufs), {
    tracker: { enabled: true, tracker1: true, tracker2: true },
  });
  const t2Plan = planCloudSteps(t1Base, t1t2Work, portalT1On, {
    blankLevel: '1',
    vocab: CAPTURED_VOCAB,
    trackerTarget: { enabled: true, tracker1: true, tracker2: true },
  });
  assert.deepEqual(t2Plan.blockers, []);
  assert.equal(t2Plan.steps.length, 1);
  assert.equal(t2Plan.steps[0]?.kind, 'update_relays');
  if (t2Plan.steps[0]?.kind === 'update_relays') {
    assert.deepEqual(t2Plan.steps[0].options, { tracker2Enabled: true });
    assert.deepEqual(t2Plan.steps[0].relays, []);
  }
});
