// Run with: node --test test/board-profiles.test.ts
// Board profiles: the model, board revision and MemPLUS rules, which input removes a capability, and the two SOAP flags
// derived from the profile.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as dk from '../index.ts';
import { must } from './helpers/assert.ts';

const SERIES30_MODELS = ['1833', '1834', '1835', '1837', '1838'] as const;
const SERIES4E_MODELS = ['1803PC', '1815', '1817', '1818'] as const;
const REVISIONS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('') as dk.BoardRevision[];
const MEMPLUS = [null, 'Y', 'N'] as const;
const SIX = [
  'supportsRelay0',
  'supportsCards',
  'supportsSecurityLevels',
  'supportsApb',
  'supportsElevators',
  'supportsTracker',
] as const;

// The base capabilities of a family on a connection type with live relays, with the fields a profile may lower.
function baseOf(systemFamily: 'series30' | 'series4e'): dk.GateCapabilities {
  const caps = dk.capabilitiesFor(
    { connType: 'dks_cellular', systemFamily: 'series30' },
    { enable1812Writes: false },
  );
  return {
    ...caps,
    systemFamily,
    supportsApb: systemFamily === 'series30',
    supportsRelay0: true,
    supportsCards: true,
    supportsSecurityLevels: true,
    localRelays: systemFamily === 'series30',
    areaCodeModes: systemFamily === 'series30' ? [10, 255] : [10],
    serialBauds: [9600, 19200],
  };
}

function profiled(
  systemFamily: 'series30' | 'series4e',
  inputs: Partial<dk.ProfileInputs>,
): Record<string, unknown> {
  const full: dk.ProfileInputs = {
    boardModel: null,
    boardRevision: null,
    memPlus: null,
    ...inputs,
  };
  return dk.applyBoardProfile(
    baseOf(systemFamily),
    dk.profileRules(systemFamily, full.boardModel),
    full,
  ) as unknown as Record<string, unknown>;
}

const visible = (caps: Record<string, unknown>) =>
  Object.fromEntries(SIX.map((field) => [field, caps[field]]));
const allVisible = (apb: boolean) => ({
  supportsRelay0: true,
  supportsCards: true,
  supportsSecurityLevels: true,
  supportsApb: apb,
  supportsElevators: true,
  supportsTracker: true,
});

test('model rules on Series 30: only the 1834 hides the six features, for every revision choice', () => {
  for (const boardRevision of [null, ...REVISIONS]) {
    assert.deepEqual(
      visible(profiled('series30', { boardRevision })),
      allVisible(true),
      `Not set, rev ${boardRevision}`,
    );
    for (const boardModel of SERIES30_MODELS) {
      const caps = profiled('series30', { boardModel, boardRevision });
      if (boardModel === '1834') {
        assert.deepEqual(
          visible(caps),
          {
            supportsRelay0: false,
            supportsCards: false,
            supportsSecurityLevels: false,
            supportsApb: false,
            supportsElevators: false,
            supportsTracker: false,
          },
          `1834 rev ${boardRevision}`,
        );
        assert.equal(caps.maxRelays, 3);
        assert.equal(caps.builtInRelays, 3);
      } else {
        assert.deepEqual(visible(caps), allVisible(true), `${boardModel} rev ${boardRevision}`);
        assert.equal(caps.maxRelays, 19);
      }
    }
  }
});

test('Series 4E: the 1818 hides Relay 0; MemPLUS Off hides cards, security levels, elevators and Tracker, model Not set included', () => {
  for (const boardRevision of [null, 'A', 'Z'] as const) {
    for (const boardModel of [null, ...SERIES4E_MODELS]) {
      for (const memPlus of MEMPLUS) {
        const caps = profiled('series4e', { boardModel, boardRevision, memPlus });
        const off = memPlus === 'N';
        const label = `${boardModel ?? 'Not set'} MemPLUS ${memPlus ?? 'Not set'} rev ${boardRevision ?? 'Unknown'}`;
        assert.deepEqual(
          visible(caps),
          {
            supportsRelay0: boardModel !== '1818',
            supportsCards: !off,
            supportsSecurityLevels: !off,
            supportsApb: false,
            supportsElevators: !off,
            supportsTracker: !off,
          },
          label,
        );
        assert.equal(caps.maxRelays, off ? 3 : 19, label);
        assert.equal(caps.liveRelays, true, label);
        assert.equal(caps.localRelays, false, label);
        assert.deepEqual(caps.areaCodeModes, [10], label);
        assert.deepEqual(
          caps.serialBauds,
          [9600, 19200],
          `${label}: Series 4E has no revision rule`,
        );
      }
    }
  }
});

test('revision rules on Series 30: 255 area codes below E, 19200 baud below M (L on the 1838), live and local relays below Y', () => {
  for (const boardModel of SERIES30_MODELS) {
    const bauds = boardModel === '1838' ? 'L' : 'M';
    for (const boardRevision of REVISIONS) {
      const caps = profiled('series30', { boardModel, boardRevision });
      const label = `${boardModel} rev ${boardRevision}`;
      assert.deepEqual(caps.areaCodeModes, boardRevision < 'E' ? [10] : [10, 255], label);
      assert.deepEqual(caps.serialBauds, boardRevision < bauds ? [9600] : [9600, 19200], label);
      assert.equal(caps.liveRelays, boardRevision >= 'Y', label);
      assert.equal(caps.localRelays, boardRevision >= 'Y', label);
    }
    // Rev X is the last letter R-4 matches, Rev Y the first it does not.
    assert.equal(
      profiled('series30', { boardModel, boardRevision: 'X' }).liveRelays,
      false,
      `${boardModel} rev X`,
    );
    assert.equal(
      profiled('series30', { boardModel, boardRevision: 'Y' }).liveRelays,
      true,
      `${boardModel} rev Y`,
    );
    const unknown = profiled('series30', { boardModel });
    assert.deepEqual(
      [unknown.areaCodeModes, unknown.serialBauds, unknown.liveRelays, unknown.localRelays],
      [[10, 255], [9600, 19200], true, true],
      `${boardModel} rev Unknown`,
    );
  }
  // Without a model there are no revision rules.
  assert.equal(profiled('series30', { boardRevision: 'A' }).liveRelays, true);
});

// `lower` takes nothing above `upper`: a boolean only true -> false, a list a subset, maxRelays not above; the rest equal.
function assertNoMore(lower: dk.GateCapabilities, upper: dk.GateCapabilities, label: string) {
  for (const [field, value] of Object.entries(upper)) {
    if (field === 'liveRelaysReason' || field === 'liveRelaysMessage') continue;
    const got = (lower as unknown as Record<string, unknown>)[field];
    if (typeof value === 'boolean') assert.ok(value || got === false, `${label}: ${field}`);
    else if (Array.isArray(value))
      assert.ok(
        Array.isArray(got) && got.every((item) => value.includes(item)),
        `${label}: ${field}`,
      );
    else if (field === 'maxRelays')
      assert.ok(typeof got === 'number' && got <= value, `${label}: ${field}`);
    else assert.deepEqual(got, value, `${label}: ${field}`);
  }
}

test('laws through capabilitiesFor over every family, connection type, model, revision and MemPLUS: never more than the base, Not set never hides, all Not set is the base, no list emptied', () => {
  const wOff = { enable1812Writes: false };
  const models = [null, ...SERIES30_MODELS, ...SERIES4E_MODELS] as const;
  const checkInputs = (
    systemFamily: (typeof dk.SYSTEM_FAMILIES)[number],
    connType: (typeof dk.CONN_TYPES)[number],
    base: dk.GateCapabilities,
    caps: (inputs: dk.ProfileInputs) => dk.GateCapabilities,
    inputs: dk.ProfileInputs,
  ) => {
    const label = `${systemFamily} ${connType} ${inputs.boardModel} ${inputs.boardRevision} ${inputs.memPlus}`;
    const result = caps(inputs);
    assertNoMore(result, base, `L1 ${label}`);
    for (const key of ['boardModel', 'boardRevision', 'memPlus'] as const) {
      if (inputs[key] !== null)
        assertNoMore(result, caps({ ...inputs, [key]: null }), `L2 ${key} ${label}`);
    }
    // L4
    if (base.areaCodeModes.length)
      assert.ok(result.areaCodeModes.length > 0, `L4 areaCodeModes ${label}`);
    if (base.serialBauds.length)
      assert.ok(result.serialBauds.length > 0, `L4 serialBauds ${label}`);
    assert.equal(
      result.maxRelays,
      base.supportsTracker && !result.supportsTracker ? base.builtInRelays : base.maxRelays,
      `maxRelays ${label}`,
    );
    assert.equal(result.builtInRelays, base.builtInRelays, `builtInRelays ${label}`);
  };
  const checkModel = (
    systemFamily: (typeof dk.SYSTEM_FAMILIES)[number],
    connType: (typeof dk.CONN_TYPES)[number],
    base: dk.GateCapabilities,
    caps: (inputs: dk.ProfileInputs) => dk.GateCapabilities,
    boardModel: (typeof models)[number],
  ) => {
    for (const boardRevision of [null, ...REVISIONS]) {
      for (const memPlus of MEMPLUS) {
        checkInputs(systemFamily, connType, base, caps, { boardModel, boardRevision, memPlus });
      }
    }
  };
  for (const systemFamily of dk.SYSTEM_FAMILIES) {
    for (const connType of dk.CONN_TYPES) {
      const base = dk.capabilitiesFor({ connType, systemFamily }, wOff);
      const caps = (inputs: dk.ProfileInputs) =>
        dk.capabilitiesFor({ connType, systemFamily, ...inputs }, wOff);
      // L3
      assert.deepEqual(
        caps({ boardModel: null, boardRevision: null, memPlus: null }),
        base,
        `${systemFamily} ${connType}`,
      );
      for (const boardModel of models) checkModel(systemFamily, connType, base, caps, boardModel);
    }
  }
});

test('liveRelaysReason: only when live relays are off; connection, family or board revision', () => {
  const wOff = { enable1812Writes: false };
  const reason = (gate: Parameters<typeof dk.capabilitiesFor>[0]) => {
    const caps = dk.capabilitiesFor(gate, wOff);
    assert.equal('liveRelaysReason' in caps, !caps.liveRelays, JSON.stringify(gate));
    return caps.liveRelaysReason;
  };
  assert.equal(reason({ connType: 'dks_cellular', systemFamily: 'series30' }), undefined);
  assert.equal(reason({ connType: 'im_server_modem', systemFamily: 'series30' }), 'connection');
  assert.equal(reason({ connType: 'local_serial', systemFamily: 'series30' }), 'connection');
  assert.equal(
    reason({ connType: 'rs232', systemFamily: 'series30', boardModel: '1833', boardRevision: 'X' }),
    'boardRevision',
  );
  assert.equal(
    reason({ connType: 'rs232', systemFamily: 'series30', boardModel: '1833', boardRevision: 'Y' }),
    undefined,
  );
  // A connection type without live relays keeps its own reason below Rev Y.
  assert.equal(
    reason({
      connType: 'im_server_modem',
      systemFamily: 'series30',
      boardModel: '1833',
      boardRevision: 'A',
    }),
    'connection',
  );
  for (const connType of dk.SERIES4E_CONN_TYPES) {
    assert.equal(reason({ connType, systemFamily: 'series4e' }), 'family', connType);
  }
  assert.equal(reason({ connType: 'network_tcp', systemFamily: 'series1812' }), undefined);
  assert.equal(reason({ connType: 'rs232', systemFamily: 'series1812' }), 'connection');
});

test("profileRules: family rules first, then the model's; a model of another family adds none; every rule has evidence", () => {
  assert.deepEqual(dk.profileRules('series4e', null), dk.SERIES4E_FAMILY_RULES);
  assert.equal(dk.profileRules('series4e', '1818').length, 2);
  assert.equal(dk.profileRules('series4e', '1818')[0], dk.SERIES4E_FAMILY_RULES[0]);
  assert.deepEqual(dk.profileRules('series30', null), []);
  assert.deepEqual(dk.profileRules('series30', '1818'), []);
  assert.deepEqual(dk.profileRules('series1812', '1833'), []);
  assert.deepEqual(
    dk.SERIES30_MODELS.map((m) => m.model),
    [...SERIES30_MODELS],
  );
  assert.deepEqual(
    dk.SERIES4E_MODELS.map((m) => m.model),
    [...SERIES4E_MODELS],
  );
  assert.equal(dk.SERIES4E_FAMILY_RULES.length, 1);
  assert.equal(must(dk.SERIES4E_FAMILY_RULES[0]).whenMemPlus, 'N');
  const rules = [
    ...dk.SERIES4E_FAMILY_RULES,
    ...dk.SERIES30_MODELS.flatMap((m) => m.rules),
    ...dk.SERIES4E_MODELS.flatMap((m) => m.rules),
  ];
  for (const rule of rules)
    assert.ok(rule.evidence.trim().length > 0, JSON.stringify(rule.removes));
});

test('removedBy names the input that takes a capability away, or null', () => {
  const inputs = (over: Partial<dk.ProfileInputs>): dk.ProfileInputs => ({
    boardModel: null,
    boardRevision: null,
    memPlus: null,
    ...over,
  });
  assert.equal(dk.removedBy('series30', inputs({ boardModel: '1834' }), 'supportsCards'), 'model');
  assert.equal(dk.removedBy('series30', inputs({ boardModel: '1833' }), 'supportsCards'), null);
  assert.equal(
    dk.removedBy('series30', inputs({ boardModel: '1833', boardRevision: 'X' }), 'liveRelays'),
    'boardRevision',
  );
  assert.equal(
    dk.removedBy('series30', inputs({ boardModel: '1833', boardRevision: 'X' }), 'localRelays'),
    'boardRevision',
  );
  assert.equal(
    dk.removedBy('series30', inputs({ boardModel: '1833', boardRevision: 'Y' }), 'liveRelays'),
    null,
  );
  assert.equal(
    dk.removedBy('series30', inputs({ boardModel: '1838', boardRevision: 'K' }), 'serialBauds'),
    'boardRevision',
  );
  assert.equal(
    dk.removedBy('series30', inputs({ boardModel: '1838', boardRevision: 'L' }), 'serialBauds'),
    null,
  );
  assert.equal(
    dk.removedBy('series30', inputs({ boardModel: '1835', boardRevision: 'D' }), 'areaCodeModes'),
    'boardRevision',
  );
  assert.equal(dk.removedBy('series30', inputs({ boardRevision: 'A' }), 'liveRelays'), null);
  assert.equal(dk.removedBy('series4e', inputs({ memPlus: 'N' }), 'supportsCards'), 'memPlus');
  assert.equal(dk.removedBy('series4e', inputs({ memPlus: 'Y' }), 'supportsCards'), null);
  assert.equal(dk.removedBy('series4e', inputs({ boardModel: '1818' }), 'supportsRelay0'), 'model');
  assert.equal(
    dk.removedBy('series4e', inputs({ boardModel: '1818', memPlus: 'N' }), 'supportsTracker'),
    'memPlus',
  );
  assert.equal(
    dk.removedBy('series4e', inputs({ boardModel: '1818', boardRevision: 'A' }), 'liveRelays'),
    null,
  );
  assert.equal(
    dk.removedBy('series4e', inputs({}), 'supportsApb'),
    null,
    'a family-level lack is no profile input',
  );
  assert.equal(dk.removedBy('series1812', inputs({}), 'supportsTracker'), null);
});

test('soapModelNumber and soapMemPlus', () => {
  assert.equal(dk.soapModelNumber('1834'), '1834');
  for (const model of ['1833', '1835', '1837', '1838'] as const)
    assert.equal(dk.soapModelNumber(model), '1833/1835/1837/1838');
  for (const model of [null, undefined, ...SERIES4E_MODELS])
    assert.equal(dk.soapModelNumber(model), undefined, String(model));
  assert.equal(dk.soapMemPlus('N'), 'N');
  assert.equal(dk.soapMemPlus('Y'), 'Y');
  assert.equal(dk.soapMemPlus(null), 'Y');
  assert.equal(dk.soapMemPlus(undefined), 'Y');
});

test('profileUnsupportedMessage names the profile input and points to Gate login, or names the family', () => {
  const series30 = { systemFamily: 'series30' as const };
  assert.equal(
    dk.profileUnsupportedMessage({ ...series30, boardModel: '1834' }, 'supportsCards'),
    'The 1834 does not have cards. If the model is wrong, change it in Gate login.',
  );
  assert.equal(
    dk.profileUnsupportedMessage(
      { systemFamily: 'series4e', boardModel: '1817', memPlus: 'N' },
      'supportsCards',
    ),
    'Cards need MemPLUS, and MemPLUS is set to Off for this gate. If that is wrong, change it in Gate login.',
  );
  assert.equal(
    dk.profileUnsupportedMessage(
      { ...series30, boardModel: '1838', boardRevision: 'K' },
      'serialBauds',
    ),
    "19200 baud needs board revision L or later, and this gate's board revision is set to K. If that is wrong, change it in Gate login.",
  );
  // No profile input removed it: the family is named, as in the two existing Series 1812 texts.
  assert.equal(
    dk.profileUnsupportedMessage({ systemFamily: 'series1812' }, 'supportsTracker'),
    'Tracker expansion is not supported on Series 1812 gates',
  );
  assert.equal(
    dk.profileUnsupportedMessage({ systemFamily: 'series1812' }, 'supportsAreaCodes'),
    'Area-code table is not supported on Series 1812 gates',
  );
  assert.equal(
    dk.profileUnsupportedMessage(
      { systemFamily: 'series4e', boardModel: '1817' },
      'supportsOutsideLineDigit',
    ),
    'The outside-line digit is not supported on Series 4E gates',
  );
  assert.equal(
    dk.profileUnsupportedMessage(
      { ...series30, boardModel: '1833', boardRevision: 'Y' },
      'liveRelays',
    ),
    'Live relay control is not supported on Series 30 gates',
  );
});

test('profileUnsupportedMessage names the hidden-directory and directory-digits capabilities in plain English', () => {
  const gate = { systemFamily: 'series1812' as const };
  const hidden = dk.profileUnsupportedMessage(gate, 'supportsHiddenDirectory');
  const digits = dk.profileUnsupportedMessage(gate, 'supportsDirDigits');
  assert.equal(hidden, 'Hiding directory listings is not supported on Series 1812 gates');
  assert.equal(digits, 'Changing the directory code length is not supported on Series 1812 gates');
  for (const text of [hidden, digits]) assert.doesNotMatch(text, /supports[A-Z]/);

  const cloudGate = {
    systemFamily: 'series30' as const,
    connType: 'dks_data_ip' as const,
    dkCloudEnabled: true,
  };
  assert.equal(
    dk.profileUnsupportedMessage(cloudGate, 'supportsDirDigits'),
    'Changing the directory code length is not supported while DK Cloud is enabled for this gate.',
  );
  assert.equal(
    dk.profileUnsupportedMessage(cloudGate, 'supportsLocalSerialSend'),
    'Web Serial send is not supported while DK Cloud is enabled for this gate.',
  );
  assert.equal(
    dk.profileUnsupportedMessage(
      { systemFamily: 'series30' as const, connType: 'network_tcp' as const, dkCloudEnabled: true },
      'supportsDirDigits',
    ),
    'Changing the directory code length is not supported on Series 30 gates',
  );
});

test('Series 1812 capabilities: one credential per slot and no security levels, device types stay on', () => {
  const caps = dk.capabilitiesFor(
    { connType: 'dks_cellular', systemFamily: 'series1812' },
    { enable1812Writes: false },
  );
  assert.equal(caps.supportsCards, false);
  assert.equal(caps.supportsSecurityLevels, false);
  assert.equal(caps.supportsDeviceTypes, true);
  assert.equal(caps.supportsRelay0, true);
});

test('relay refusal texts: the board revision when it removed relays, otherwise the family and connection text', () => {
  const below = {
    connType: 'dks_cellular' as const,
    systemFamily: 'series30' as const,
    boardModel: '1835' as const,
    boardRevision: 'X' as const,
  };
  const caps = dk.capabilitiesFor(below, { enable1812Writes: false });
  const revision =
    "Live relay control needs board revision Y or later, and this gate's board revision is set to X. If that is wrong, change it in Gate login.";
  assert.equal(dk.liveRelaysRefusal(below, caps), revision);
  assert.equal(dk.localRelaysRefusal(below), revision);
  const modem = { ...below, connType: 'im_server_modem' as const };
  assert.equal(
    dk.liveRelaysRefusal(modem, dk.capabilitiesFor(modem, { enable1812Writes: false })),
    dk.LIVE_RELAYS_UNSUPPORTED,
  );
  for (const connType of dk.SERIES4E_CONN_TYPES) {
    const gate = { connType, systemFamily: 'series4e' as const };
    assert.equal(
      dk.liveRelaysRefusal(gate, dk.capabilitiesFor(gate, { enable1812Writes: false })),
      'Live relay control is not supported on Series 4E gates.',
    );
    assert.equal(
      dk.liveRelaysUnsupportedMessage(connType, 'series4e'),
      'Live relay control is not supported on Series 4E gates.',
    );
  }
  assert.equal(
    dk.localRelaysRefusal({ systemFamily: 'series4e' }),
    'Local serial relay control is not supported on Series 4E gates.',
  );
  assert.equal(
    dk.localRelaysRefusal({ systemFamily: 'series1812' }),
    'Local serial relay control is not supported on Series 1812 gates.',
  );
});

test('settingRequires: one table of keys and groups, key rules first; the decoded settings carry the first as requires', () => {
  assert.deepEqual(dk.settingRequires('outsideLineDigit', 'System'), ['supportsOutsideLineDigit']);
  assert.deepEqual(dk.settingRequires('relay0Time', 'Relays'), ['supportsRelay0']);
  assert.deepEqual(dk.settingRequires('holdOpenRelay0', 'Hold Open'), ['supportsRelay0']);
  assert.deepEqual(dk.settingRequires('relay0Elevators', 'Relay Elevator'), [
    'supportsRelay0',
    'supportsElevators',
  ]);
  assert.deepEqual(dk.settingRequires('relay1Elevators', 'Relay Elevator'), ['supportsElevators']);
  assert.deepEqual(dk.settingRequires('elevator1Time', 'Elevator'), ['supportsElevators']);
  assert.deepEqual(dk.settingRequires('sec2tz1Begin', 'Security'), ['supportsSecurityLevels']);
  assert.deepEqual(dk.settingRequires('holidaysForSecurity', 'Holidays'), [
    'supportsSecurityLevels',
  ]);
  assert.deepEqual(dk.settingRequires('apbMode', 'Anti-Pass Back'), ['supportsApb']);
  for (const [key, group] of [
    ['relay1Time', 'Relays'],
    ['holdOpenRelay1', 'Hold Open'],
    ['talkTime', 'System'],
    ['holiday1', 'Holidays'],
  ] as const) {
    assert.deepEqual(dk.settingRequires(key, group), [], key);
  }
});

test('sendBlockers: changes that add or alter data for a removed capability; removals, clears and the new-record byte are not', () => {
  const series30 = dk.capabilitiesFor(
    { connType: 'dks_cellular', systemFamily: 'series30' },
    { enable1812Writes: false },
  );
  const caps1834 = dk.capabilitiesFor(
    { connType: 'dks_cellular', systemFamily: 'series30', boardModel: '1834' },
    { enable1812Writes: false },
  );
  const fourE = dk.capabilitiesFor(
    { connType: 'im_server_modem', systemFamily: 'series4e' },
    { enable1812Writes: false },
  );
  // The entry-field labels are those change lists use.
  for (const [field, { label }] of Object.entries(dk.ENTRY_FIELD_REQUIRES))
    assert.equal(label, dk.RESIDENT_FIELD_LABELS[field], field);
  const entry = (
    change: 'added' | 'changed' | 'removed',
    fields: [string, string, string][],
  ): dk.RecordChange => ({
    key: '101',
    label: 'Resident 101 (Smith, J)',
    change,
    fields: fields.map(([field, from, to]) => ({ field, from, to })),
  });
  const setting = (key: string, group: string): dk.RecordChange => ({
    key,
    label: `${dk.GATE_SETTING_CHANGE_LABEL}${group}`,
    change: 'changed',
    fields: [{ field: key, from: '', to: '5' }],
  });
  const blocking = [
    entry('changed', [['Cards', '00504', '00504, 00777']]),
    entry('changed', [['Security', '1', '5']]),
    entry('added', [
      ['Name', '', 'New'],
      ['Security', '', '4'],
    ]),
    entry('changed', [['Elevator', '1', '3']]),
    entry('changed', [['Floor', '', '7']]),
    setting('relay0Time', 'Relays'),
    setting('apbCounterReset', 'Anti-Pass Back'),
    setting('sec2tz1Begin', 'Security'),
  ];
  const passing = [
    entry('changed', [['Cards', '00504, 00777', '00504']]),
    entry('changed', [['Cards', '00504', '']]),
    entry('changed', [['Security', '5', '0']]),
    entry('changed', [['Elevator', '3', '1']]),
    entry('changed', [['Elevator', '3', '0']]),
    entry('changed', [['Floor', '7', '']]),
    entry('removed', [
      ['Name', 'Smith, J', ''],
      ['Security', '5', ''],
      ['Floor', '7', ''],
      ['Cards', '00504', ''],
    ]),
    // The phone record the server writes for a new entry, or for an existing entry's first one.
    entry('added', [
      ['Name', '', 'New'],
      ['Security', '', '1'],
      ['Elevator', '', '1'],
    ]),
    entry('changed', [
      ['Phone', '', '5550101'],
      ['Security', '', '1'],
      ['Elevator', '', '1'],
    ]),
    entry('changed', [['Name', 'Smith, J', 'Smith, Jo']]),
    setting('relay1Time', 'Relays'),
    {
      key: 'names',
      label: 'names.bin',
      change: 'changed' as const,
      fields: [{ field: 'Other data', from: '', to: '3 bytes changed' }],
    },
  ];
  const gate1834 = { systemFamily: 'series30' as const, boardModel: '1834' as const };
  const gate4e = { systemFamily: 'series4e' as const };
  // On an image whose blank record holds security level 1 (byte 8 = 0x01).
  assert.deepEqual(
    dk.sendBlockers(
      { systemFamily: 'series30' },
      [...blocking, ...passing],
      series30,
      '1',
      new Set(),
    ),
    [],
    'a gate with every capability has no blockers',
  );
  const added = entry('added', [['Security', '', '4']]);
  const blockedResult = dk.sendBlockers(
    gate1834,
    [...blocking, ...passing],
    caps1834,
    '1',
    new Set(),
  );
  assert.deepEqual(
    blockedResult.map((blocker) => blocker.change),
    blocking.map((change, i) => (i === 2 ? added : change)),
  );
  for (const blocker of blockedResult) {
    assert.equal(blocker.source, 'board_profile');
    assert.equal(blocker.code, 'SEND_BLOCKED_PROFILE');
    assert.match(blocker.message, /^The 1834 does not have /);
  }
  // A blocker keeps only its blocking fields.
  assert.deepEqual(
    dk
      .sendBlockers(
        gate1834,
        [
          entry('changed', [
            ['Name', 'A', 'B'],
            ['Floor', '', '7'],
          ]),
        ],
        caps1834,
        '1',
        new Set(),
      )
      .map((blocker) => blocker.change),
    [entry('changed', [['Floor', '', '7']])],
  );
  // A capability the family lacks is a blocker too: the outside-line digit on Series 4E.
  assert.deepEqual(
    dk.sendBlockers(
      gate4e,
      [setting('outsideLineDigit', 'System'), setting('relay0Time', 'Relays')],
      fourE,
      '1',
      new Set(),
    ),
    [
      {
        source: 'board_profile',
        code: 'SEND_BLOCKED_PROFILE',
        change: setting('outsideLineDigit', 'System'),
        message: 'The outside-line digit is not supported on Series 4E gates',
      },
    ],
  );
  // The refusal text names the capability of the first blocker.
  assert.equal(
    dk.profileChangeRefusal(
      { systemFamily: 'series30', boardModel: '1834' },
      passing,
      caps1834,
      '1',
      new Set(),
    ),
    null,
  );
  assert.equal(
    dk.profileChangeRefusal(
      { systemFamily: 'series30', boardModel: '1834' },
      [must(passing[0]), must(blocking[4])],
      caps1834,
      '1',
      new Set(),
    ),
    'The 1834 does not have elevator control. If the model is wrong, change it in Gate login.',
  );
  assert.equal(
    dk.profileChangeRefusal(
      { systemFamily: 'series4e' },
      [setting('outsideLineDigit', 'System')],
      fourE,
      '1',
      new Set(),
    ),
    'The outside-line digit is not supported on Series 4E gates',
  );
});

test('sendBlockers: the blank record the server writes for a deletion or a new record never blocks; a deleted entry is known by what is left of it', () => {
  const caps1834 = dk.capabilitiesFor(
    { connType: 'dks_cellular', systemFamily: 'series30', boardModel: '1834' },
    { enable1812Writes: false },
  );
  const caps4eOff = dk.capabilitiesFor(
    { connType: 'im_server_modem', systemFamily: 'series4e', memPlus: 'N' },
    { enable1812Writes: false },
  );
  const profiles = [
    {
      gate: { systemFamily: 'series30', boardModel: '1834' },
      caps: caps1834,
      text: 'The 1834 does not have security levels. If the model is wrong, change it in Gate login.',
    },
    {
      gate: { systemFamily: 'series4e', memPlus: 'N' },
      caps: caps4eOff,
      text: 'Security levels need MemPLUS, and MemPLUS is set to Off for this gate. If that is wrong, change it in Gate login.',
    },
  ] as const;
  // Resident 701 (`name`, flag byte `flag`) on an image whose Memory chips byte (names.bin 0xFB) is `chip`; its phone
  // record holds a number and an entry code, and byte 8 is `access`, or there is no phone record when null.
  const ENTRY = 0x1084;
  const RECORD = 0x3ac;
  const image = (
    chip: number,
    access: number | null,
    name = 'Doe, Jane',
    flag = 0x20,
  ): dk.BoardBuffers => {
    const names = Buffer.alloc(64000, 0xff);
    for (let o = 0xf80; o < ENTRY; o += 20) {
      names.fill(0x20, o, o + 17);
      names[o + 15] = 0x00;
      names.write('000', o + 17, 3, 'latin1');
    }
    names.write(name.padEnd(15, ' '), ENTRY, 15, 'latin1');
    names[ENTRY + 15] = flag;
    names[ENTRY + 16] = 0x20;
    names.write('701', ENTRY + 17, 3, 'latin1');
    names[0xfb] = chip;
    const phone = Buffer.alloc(30080, 0xff);
    if (access !== null)
      Buffer.from([0xf7, 0x01, 0x02, 0x54, 0xb0, 0x3e, 0x48, 0x21, access, 0xff]).copy(
        phone,
        RECORD,
      );
    return { names, phone, cards: Buffer.alloc(32000, 0xff), areaCodeMode: 255 };
  };
  // The copy with byte 8 of 701's phone record set to `access`.
  const withAccess = (b: dk.BoardBuffers, access: number): dk.BoardBuffers => {
    const phone = Buffer.from(b.phone);
    phone[RECORD + 8] = access;
    return { ...b, phone };
  };
  const files = (b: dk.BoardBuffers) => ({
    'names.bin': b.names,
    'phone.bin': b.phone,
    'cards.bin': b.cards,
  });
  const changes = (before: dk.BoardBuffers, after: dk.BoardBuffers) =>
    dk.series30Adapter.directory.changeDetails(
      files(before),
      before.areaCodeMode,
      files(after),
      after.areaCodeMode,
      { allRows: true },
    );
  const blockers = (
    gate: {
      systemFamily: dk.SystemFamily;
      boardModel?: dk.BoardModel | null;
      memPlus?: dk.MemPlus | null;
    },
    before: dk.BoardBuffers,
    after: dk.BoardBuffers,
    caps: dk.GateCapabilities,
  ) =>
    dk.sendBlockers(
      gate,
      changes(before, after),
      caps,
      dk.blankSecurityLevel(after.names),
      dk.blankEntryCodes(after),
    );
  const securityOfChanges = (list: dk.RecordChange[]) =>
    list.flatMap((change) => change.fields.filter((field) => field.field === 'Security'));
  const securityOf = (list: dk.SendBlocker[]) =>
    list.flatMap((blocker) =>
      (blocker.change?.fields ?? []).filter((field) => field.field === 'Security'),
    );

  for (const { gate, caps, text } of profiles) {
    const label = gate.systemFamily;
    // A deletion, whatever level the resident held, on both kinds of image.
    for (const [chip, access] of [
      [0x00, 0xff],
      [0x00, 0x05],
      [0x01, 0x05],
      [0x01, 0x01],
      [0x01, 0x00],
      [0xff, 0x05],
    ] as const) {
      const before = image(chip, access);
      assert.deepEqual(
        blockers(gate, before, dk.deleteResident(before, '701'), caps),
        [],
        `${label}: delete, chip ${chip}, byte 8 ${access}`,
      );
    }
    // On an image without MemPLUS a deletion leaves level 0, so nothing about the level is pending at all.
    const noMemPlus = image(0x00, 0xff);
    assert.deepEqual(
      securityOfChanges(changes(noMemPlus, dk.deleteResident(noMemPlus, '701'))),
      [],
    );

    for (const chip of [0x00, 0x01]) {
      const before = image(chip, 0x01);
      // A new entry without the field, and an existing entry's first phone record.
      const added = dk.addEntry(before, { directoryCode: '702', name: 'New, One' });
      assert.deepEqual(
        blockers(gate, before, added, caps),
        [],
        `${label}: new entry, chip ${chip}`,
      );
      const bare = image(chip, null);
      const first = dk.applyResidentEdit(bare, { directoryCode: '701', phone: '5550101' });
      assert.equal(
        securityOfChanges(changes(bare, first)).length,
        1,
        'the first phone record is listed',
      );
      assert.deepEqual(
        blockers(gate, bare, first, caps),
        [],
        `${label}: first phone record, chip ${chip}`,
      );
      // A kept entry changed from 5 to 1 is a user's level, even where 1 is the blank record's.
      const five = image(chip, 0x05);
      const one = dk.applyResidentEdit(five, { directoryCode: '701', securityLevel: 1 });
      assert.deepEqual(
        securityOf(blockers(gate, five, one, caps)),
        [{ field: 'Security', fieldKey: 'securityLevel', from: '5', to: '1' }],
        `${label}: 5 to 1, chip ${chip}`,
      );
    }

    // An explicit level 1 on a new entry is set by a user where the blank record holds level 0.
    const before = image(0x00, 0xff);
    const added = dk.applyResidentEdit(
      dk.addEntry(before, { directoryCode: '702', name: 'New, One' }),
      { directoryCode: '702', securityLevel: 1 },
    );
    const list = changes(before, added);
    assert.deepEqual(
      securityOf(
        dk.sendBlockers(
          gate,
          list,
          caps,
          dk.blankSecurityLevel(added.names),
          dk.blankEntryCodes(added),
        ),
      ),
      [{ field: 'Security', fieldKey: 'securityLevel', from: '', to: '1' }],
    );
    assert.equal(
      dk.profileChangeRefusal(
        gate,
        list,
        caps,
        dk.blankSecurityLevel(added.names),
        dk.blankEntryCodes(added),
      ),
      text,
    );
    const one = image(0x01, 0x01);
    const addedOne = dk.applyResidentEdit(
      dk.addEntry(one, { directoryCode: '702', name: 'New, One' }),
      { directoryCode: '702', securityLevel: 1 },
    );
    assert.deepEqual(
      blockers(gate, one, addedOne, caps),
      [],
      `${label}: explicit level 1 where the blank record holds it`,
    );

    // An entry whose name was already blank, with a number, an entry code and level 5, shown or hidden.
    for (const flag of [0x00, 0x20]) {
      const before = image(0x01, 0x05, '', flag);
      assert.deepEqual(securityOfChanges(changes(before, dk.deleteResident(before, '701'))), [
        { field: 'Security', fieldKey: 'securityLevel', from: '5', to: '1' },
      ]);
      assert.deepEqual(
        blockers(gate, before, dk.deleteResident(before, '701'), caps),
        [],
        `${label}: delete blank-named entry, flag ${flag}`,
      );
    }
    // A deletion saved by an older version, which wrote byte 8 = 0x01 where the blank record is 0xFF; and after tidyBoard.
    for (const name of ['Doe, Jane', '']) {
      const before = image(0x00, 0xff, name, name ? 0x20 : 0x00);
      const legacy = withAccess(dk.deleteResident(before, '701'), 0x01);
      assert.deepEqual(securityOfChanges(changes(before, legacy)), [
        { field: 'Security', fieldKey: 'securityLevel', from: '0', to: '1' },
      ]);
      assert.deepEqual(
        blockers(gate, before, legacy, caps),
        [],
        `${label}: older deletion of ${JSON.stringify(name)}`,
      );
      assert.deepEqual(
        blockers(gate, before, dk.tidyBoard(legacy), caps),
        [],
        `${label}: older deletion of ${JSON.stringify(name)}, tidied`,
      );
    }

    // Still blockers: a kept entry whose entry code is cleared and whose level goes 0 to 1, a kept entry going 0 to 5,
    // an entry blanked by a deletion whose byte is then set to level 5, and a new entry with level 5.
    const zero = image(0x00, 0xff);
    const cleared = dk.applyResidentEdit(zero, {
      directoryCode: '701',
      entryCode: '',
      securityLevel: 1,
    });
    assert.equal(
      dk.residentRows(cleared).rows.find((row) => row.directoryCode === '701')?.entryCode,
      '',
    );
    assert.deepEqual(
      securityOf(blockers(gate, zero, cleared, caps)),
      [{ field: 'Security', fieldKey: 'securityLevel', from: '0', to: '1' }],
      `${label}: kept, code cleared`,
    );
    assert.deepEqual(
      securityOf(
        blockers(
          gate,
          zero,
          dk.applyResidentEdit(zero, { directoryCode: '701', securityLevel: 5 }),
          caps,
        ),
      ),
      [{ field: 'Security', fieldKey: 'securityLevel', from: '0', to: '5' }],
      `${label}: kept, 0 to 5`,
    );
    const deletedAtFive = withAccess(dk.deleteResident(zero, '701'), 0x05);
    assert.deepEqual(
      securityOf(blockers(gate, zero, deletedAtFive, caps)),
      [{ field: 'Security', fieldKey: 'securityLevel', from: '0', to: '5' }],
      `${label}: deleted at 5`,
    );
    assert.notEqual(
      dk.profileChangeRefusal(
        gate,
        changes(zero, deletedAtFive),
        caps,
        '0',
        dk.blankEntryCodes(deletedAtFive),
      ),
      null,
    );
    // An entry whose name is cleared but which keeps one other field is not blank, so its 0 to 1 is a user's level.
    for (const [kept, edit] of [
      ['a phone number', { name: '', entryCode: '' }],
      ['an entry code', { name: '', phone: '' }],
      ['a floor', { name: '', phone: '', entryCode: '', floor: 5 }],
      ['cards', { name: '', phone: '', entryCode: '', cards: ['00777'] }],
    ] as const) {
      const after = dk.applyResidentEdit(zero, { directoryCode: '701', ...edit, securityLevel: 1 });
      assert.deepEqual(
        securityOf(blockers(gate, zero, after, caps)),
        [{ field: 'Security', fieldKey: 'securityLevel', from: '0', to: '1' }],
        `${label}: blank name, keeps ${kept}`,
      );
    }
    for (const chip of [0x00, 0x01]) {
      const base = image(chip, chip ? 0x01 : 0xff);
      const five = dk.applyResidentEdit(
        dk.addEntry(base, { directoryCode: '702', name: 'New, One' }),
        { directoryCode: '702', securityLevel: 5 },
      );
      assert.deepEqual(
        securityOf(blockers(gate, base, five, caps)),
        [{ field: 'Security', fieldKey: 'securityLevel', from: '', to: '5' }],
        `${label}: new at 5, chip ${chip}`,
      );
    }
  }
});

test('profileCheck: the Memory chips byte of the base against the Series 30 model or the Series 4E MemPLUS input', () => {
  const chipsOffset = must(
    dk.GATE_SETTING_FIELDS.find((field) => field.key === 'memoryChips'),
  ).offset;
  const names = (chip: number) => {
    const buf = Buffer.alloc(chipsOffset + 1, 0xff);
    buf[chipsOffset] = chip;
    return buf;
  };
  const memPlusModels = ['1833', '1835', '1837', '1838'] as const;
  assert.deepEqual(dk.profileCheck({ systemFamily: 'series30', boardModel: '1834' }, names(0x00)), {
    state: 'ok',
    chip: 0x00,
  });
  assert.deepEqual(dk.profileCheck({ systemFamily: 'series30', boardModel: '1834' }, names(0x01)), {
    state: 'mismatch',
    chip: 0x01,
  });
  for (const boardModel of memPlusModels) {
    assert.deepEqual(
      dk.profileCheck({ systemFamily: 'series30', boardModel }, names(0x01)),
      { state: 'ok', chip: 0x01 },
      boardModel,
    );
    assert.deepEqual(
      dk.profileCheck({ systemFamily: 'series30', boardModel }, names(0x00)),
      { state: 'mismatch', chip: 0x00 },
      boardModel,
    );
  }
  // Any other chip value, no base or a base too short to hold the byte decides nothing; the revision takes no part.
  for (const boardModel of ['1834', ...memPlusModels] as const) {
    for (const chip of [0x05, 0x02, 0xff]) {
      assert.deepEqual(
        dk.profileCheck({ systemFamily: 'series30', boardModel }, names(chip)),
        { state: 'unknown', chip },
        `${boardModel} ${chip}`,
      );
    }
    assert.deepEqual(dk.profileCheck({ systemFamily: 'series30', boardModel }, null), {
      state: 'unknown',
      chip: null,
    });
    assert.deepEqual(
      dk.profileCheck({ systemFamily: 'series30', boardModel }, Buffer.alloc(chipsOffset, 0)),
      { state: 'unknown', chip: null },
    );
  }
  // The model Not set decides nothing, whatever MemPLUS says.
  assert.deepEqual(dk.profileCheck({ systemFamily: 'series30' }, names(0x01)), {
    state: 'unknown',
    chip: 0x01,
  });
  assert.deepEqual(
    dk.profileCheck({ systemFamily: 'series30', boardModel: null, memPlus: 'N' }, names(0x00)),
    { state: 'unknown', chip: 0x00 },
  );

  // Series 4E: MemPLUS decides; the model takes no part.
  for (const boardModel of [null, '1803PC', '1815', '1817', '1818'] as const) {
    assert.deepEqual(
      dk.profileCheck({ systemFamily: 'series4e', boardModel, memPlus: 'N' }, names(0x00)),
      { state: 'ok', chip: 0x00 },
    );
    assert.deepEqual(
      dk.profileCheck({ systemFamily: 'series4e', boardModel, memPlus: 'Y' }, names(0x01)),
      { state: 'ok', chip: 0x01 },
    );
    assert.deepEqual(
      dk.profileCheck({ systemFamily: 'series4e', boardModel, memPlus: 'Y' }, names(0x05)),
      { state: 'ok', chip: 0x05 },
    );
    assert.deepEqual(
      dk.profileCheck({ systemFamily: 'series4e', boardModel, memPlus: 'N' }, names(0x01)),
      { state: 'mismatch', chip: 0x01 },
    );
    assert.deepEqual(
      dk.profileCheck({ systemFamily: 'series4e', boardModel, memPlus: 'Y' }, names(0x00)),
      { state: 'mismatch', chip: 0x00 },
    );
    assert.deepEqual(
      dk.profileCheck({ systemFamily: 'series4e', boardModel, memPlus: null }, names(0x01)),
      { state: 'unknown', chip: 0x01 },
    );
    assert.deepEqual(
      dk.profileCheck({ systemFamily: 'series4e', boardModel, memPlus: 'Y' }, null),
      { state: 'unknown', chip: null },
    );
  }

  // Series 1812 has no such byte.
  assert.deepEqual(dk.profileCheck({ systemFamily: 'series1812' }, names(0x01)), {
    state: 'unknown',
    chip: null,
  });
});

test('profileMismatchNotice: what the last pull reports, the input it does not match, and that nothing was blocked', () => {
  assert.equal(
    dk.profileMismatchNotice({ systemFamily: 'series30', boardModel: '1834' }, 0x01, 'MemPLUS'),
    'The last pull reports Memory chips "MemPLUS" (0x01), which does not match the board model set for this gate (1834). Nothing was blocked or changed.',
  );
  assert.equal(
    dk.profileMismatchNotice(
      { systemFamily: 'series4e', boardModel: '1815', memPlus: 'Y' },
      0x00,
      'Standard',
    ),
    'The last pull reports Memory chips "Standard" (0x00), which does not match MemPLUS, which is set to On for this gate. Nothing was blocked or changed.',
  );
  assert.equal(
    dk.profileMismatchNotice({ systemFamily: 'series4e', memPlus: 'N' }, 0xff, ''),
    'The last pull reports Memory chips blank (0xff), which does not match MemPLUS, which is set to Off for this gate. Nothing was blocked or changed.',
  );
});
